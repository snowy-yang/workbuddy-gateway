// 签名导出宿主：由官方 WorkBuddy-app.exe（ELECTRON_RUN_AS_NODE=1）以纯 Node 方式运行。
// 只调用官方 turing_sdk.node 导出接口，零注入、零 Hook、零第三方依赖。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import * as https from 'node:https';
import * as zlib from 'node:zlib';
import * as crypto from 'node:crypto';

interface HostArgs {
  endpointFile: string;
  productVersion: string;
  cacheTtlMs: number;
  turingModule?: string;
}

interface SignResult {
  token: string;
  cached: boolean;
  ageMs: number;
  fetchMs?: number;
}

function parseArgs(argv: string[]): HostArgs {
  const map: Record<string, string> = {};
  for (let i = 2; i < argv.length; i += 2) {
    map[argv[i].replace(/^--/, '')] = argv[i + 1];
  }
  return {
    endpointFile: map['endpoint-file'],
    productVersion: map['product-version'] || '5.13.2',
    cacheTtlMs: Number(map['cache-ttl-ms'] || 4.5 * 60 * 1000),
    turingModule: map['turing-module'],
  };
}

const args = parseArgs(process.argv);
if (!args.endpointFile) {
  process.stderr.write('missing --endpoint-file\n');
  process.exit(1);
}

// 官方 exe 在 ELECTRON_RUN_AS_NODE=1 下带有 process.versions.electron；普通 node.exe 没有
const hostMode: 'official' | 'standalone' = process.versions.electron ? 'official' : 'standalone';
const runtimeDir = path.dirname(process.execPath);
const turingModulePath = args.turingModule || path.join(
  runtimeDir,
  'resources',
  'app.asar.unpacked',
  'native',
  'turing-sdk',
  'build',
  'Release',
  'turing_sdk.node',
);

let channelId = 109144;
try {
  const pj = JSON.parse(
    fs.readFileSync(path.join(runtimeDir, 'resources', 'app.asar.unpacked', 'cli', 'product.json'), 'utf8'),
  );
  if (Number.isInteger(pj?.config?.turingSdk?.channelId)) {
    channelId = pj.config.turingSdk.channelId;
  }
} catch {
  // 用默认 109144
}

const turing = require(turingModulePath);
turing.configure(channelId, 'WorkBuddy', args.productVersion);

let cached: { token: string | null; at: number } = { token: null, at: 0 };
let inflight: Promise<string> | null = null;

async function getSignature(force: boolean): Promise<SignResult> {
  const now = Date.now();
  if (!force && cached.token && now - cached.at < args.cacheTtlMs) {
    return { token: cached.token, cached: true, ageMs: now - cached.at };
  }
  if (inflight) {
    const token = await inflight;
    return { token, cached: true, ageMs: Date.now() - cached.at };
  }
  inflight = (async () => {
    const token: string = await turing.fetchDeviceToken({
      usingCachedMessage: true,
      includesDeviceInfo: true,
      timeoutMs: 20000,
    });
    cached = { token, at: Date.now() };
    return token;
  })().finally(() => {
    inflight = null;
  });
  const token = await inflight;
  return { token, cached: false, ageMs: 0, fetchMs: Date.now() - now };
}

const authToken = crypto.randomBytes(32).toString('base64url');

function sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
  if (res.writableEnded || res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  res.end(body);
}

const upstreamAgent = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 16, timeout: 60_000 });

function readRequestBody(req: http.IncomingMessage, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleUpstream(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const raw = await readRequestBody(req);
  let spec: { url?: string; method?: string; headers?: Record<string, unknown>; bodyBase64?: string };
  try { spec = JSON.parse(raw.toString('utf8')); } catch {
    sendJson(res, 400, { ok: false, error: 'invalid_json' });
    return;
  }

  let target: URL;
  try { target = new URL(String(spec.url || '')); } catch {
    sendJson(res, 400, { ok: false, error: 'invalid_url' });
    return;
  }
  // 严格限制只允许 https 的官方域名，防本机被滥用做任意代理
  const allowedHost = target.protocol === 'https:'
    && (target.hostname === 'www.workbuddy.cn' || target.hostname.endsWith('.workbuddy.cn'))
    && !target.port;
  if (!allowedHost) {
    sendJson(res, 403, { ok: false, error: 'forbidden_upstream_url' });
    return;
  }

  let deviceToken: string;
  try {
    const sig = await getSignature(false);
    if (!sig.token || !sig.token.startsWith('v3:')) throw new Error('invalid device token format');
    deviceToken = sig.token;
  } catch (e) {
    sendJson(res, 503, { ok: false, error: `device_token_unavailable: ${e instanceof Error ? e.message : String(e)}` });
    return;
  }

  const cleanHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec.headers || {})) {
    if (v == null) continue;
    const kl = k.toLowerCase();
    if (['host', 'connection', 'keep-alive', 'content-length', 'transfer-encoding', 'x-device-token'].includes(kl)) continue;
    cleanHeaders[k] = String(v);
  }
  // 原生在同进程内出票并注入，保证 token 来源进程与发请求进程一致
  cleanHeaders['x-device-token'] = deviceToken;
  if (hostMode === 'official' && cleanHeaders['x-stainless-runtime-version']) {
    cleanHeaders['x-stainless-runtime-version'] = process.version;
  }

  const bodyBuf = spec.bodyBase64 ? Buffer.from(spec.bodyBase64, 'base64') : undefined;
  if (bodyBuf) cleanHeaders['content-length'] = String(bodyBuf.length);

  const upstreamReq = https.request(target, {
    method: spec.method || 'POST',
    headers: cleanHeaders,
    agent: upstreamAgent,
    timeout: 600_000,
  }, (upRes) => {
    const enc = String(upRes.headers['content-encoding'] || '').toLowerCase().trim();
    let stream: import('node:stream').Readable = upRes;
    if (enc === 'gzip' || enc === 'x-gzip') stream = upRes.pipe(zlib.createGunzip());
    else if (enc === 'deflate') stream = upRes.pipe(zlib.createInflate());
    else if (enc === 'br') stream = upRes.pipe(zlib.createBrotliDecompress());

    const outHeaders: Record<string, string | string[]> = {};
    for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
      const k = upRes.rawHeaders[i];
      const kl = k.toLowerCase();
      if (['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length', 'upgrade'].includes(kl)) continue;
      outHeaders[k] = upRes.rawHeaders[i + 1];
    }

    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    upRes.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    res.writeHead(upRes.statusCode || 200, outHeaders);
    stream.pipe(res);
  });

  upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('upstream socket idle timeout')));
  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { ok: false, error: `upstream error: ${err.message}` });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });

  if (bodyBuf) upstreamReq.write(bodyBuf);
  upstreamReq.end();
}

const server = http.createServer(async (req, res) => {
  try {
    const host = String(req.headers.host || '').toLowerCase();
    if (!host.startsWith('127.0.0.1:') && !host.startsWith('localhost:')) {
      sendJson(res, 403, { ok: false, error: 'forbidden_host' });
      return;
    }
    if (req.headers.origin) {
      sendJson(res, 403, { ok: false, error: 'forbidden_origin' });
      return;
    }
    if (req.headers.authorization !== `Bearer ${authToken}`) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        mode: hostMode,
        nodeVersion: process.version,
        channelId,
        productVersion: args.productVersion,
        hasCachedToken: Boolean(cached.token),
        cacheAgeMs: cached.token ? Date.now() - cached.at : null,
      });
      return;
    }

    if (req.method === 'GET' && (u.pathname === '/sign' || u.pathname === '/token')) {
      const force = u.searchParams.get('fresh') === '1';
      const r = await getSignature(force);
      sendJson(res, 200, { ok: true, signature: r.token, token: r.token, cached: r.cached, ageMs: r.ageMs, fetchMs: r.fetchMs });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/upstream') {
      await handleUpstream(req, res);
      return;
    }

    if (req.method === 'POST' && u.pathname === '/shutdown') {
      sendJson(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 100).unref();
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

server.on('error', (err) => {
  process.stderr.write(`server error: ${err.message}\n`);
  process.exit(1);
});

server.listen(0, '127.0.0.1', () => {
  const port = (server.address() as { port: number }).port;
  const info = {
    pid: process.pid,
    port,
    token: authToken,
    endpoint: `http://127.0.0.1:${port}`,
    mode: hostMode,
    nodeVersion: process.version,
    channelId,
    productVersion: args.productVersion,
    turingModule: turingModulePath,
    startedAt: Date.now(),
  };
  const tmp = args.endpointFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, args.endpointFile);
  getSignature(false).catch((e) => {
    process.stderr.write(`initial token fetch failed: ${String(e)}\n`);
  });
});
