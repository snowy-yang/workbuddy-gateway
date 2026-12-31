// 签名导出宿主：由官方 WorkBuddy-app.exe（ELECTRON_RUN_AS_NODE=1）以纯 Node 方式运行。
// 只调用官方 turing_sdk.node 导出接口，零注入、零 Hook、零第三方依赖。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import * as crypto from 'node:crypto';

interface HostArgs {
  endpointFile: string;
  productVersion: string;
  cacheTtlMs: number;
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
  };
}

const args = parseArgs(process.argv);
if (!args.endpointFile) {
  process.stderr.write('missing --endpoint-file\n');
  process.exit(1);
}

const runtimeDir = path.dirname(process.execPath);
const turingModulePath = path.join(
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
    channelId,
    productVersion: args.productVersion,
    startedAt: Date.now(),
  };
  const tmp = args.endpointFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, args.endpointFile);
  getSignature(false).catch((e) => {
    process.stderr.write(`initial token fetch failed: ${String(e)}\n`);
  });
});
