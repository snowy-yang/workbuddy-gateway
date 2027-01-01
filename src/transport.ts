// 上游传输层：
// - httpsFetch：基于 node:https 直连（standalone 模式或回退路径），避免 undici 的默认额外头，支持响应解压。
// - upstreamFetch：official 模式下把 *.workbuddy.cn 请求交给官方 WorkBuddy-app.exe 宿主的 /upstream，
//   由官方进程 BoringSSL https 栈发出并由宿主在本地注入原生 x-device-token；standalone 模式走 httpsFetch。

import * as http from 'node:http';
import * as https from 'node:https';
import * as zlib from 'node:zlib';
import { Readable } from 'node:stream';

export const upstreamAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 32,
  timeout: 60_000,
});

const localLoopbackAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 32,
});

export interface HttpsRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  timeoutMs?: number;
  agent?: https.Agent;
}

function wrapIncoming(res: http.IncomingMessage): Response {
  const enc = String(res.headers['content-encoding'] || '').trim().toLowerCase();
  let stream: Readable = res;
  if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
  else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
  else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
  stream.on('error', (err) => res.destroy(err));

  const headers = new Headers();
  for (let i = 0; i < res.rawHeaders.length; i += 2) {
    const k = res.rawHeaders[i];
    const kl = k.toLowerCase();
    if (kl === 'content-encoding' || kl === 'content-length' || kl === 'transfer-encoding') continue;
    headers.append(k, res.rawHeaders[i + 1]);
  }

  const status = res.statusCode || 200;
  const noBody = status === 204 || status === 205 || status === 304;
  const body = noBody ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>);
  return new Response(body, { status, statusText: res.statusMessage || '', headers });
}

export function httpsFetch(url: string, opts: HttpsRequestOptions = {}): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const body = opts.body !== undefined ? (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body)) : undefined;
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(body.length);
    }

    const req = https.request(url, {
      method: opts.method || 'GET',
      headers,
      agent: opts.agent || upstreamAgent,
      timeout: timeoutMs,
    }, (res) => {
      try {
        resolve(wrapIncoming(res));
      } catch (e) {
        res.destroy();
        reject(e);
      }
    });

    req.on('timeout', () => {
      req.destroy(new Error(`上游请求超时 (${timeoutMs}ms): ${url}`));
    });
    req.on('error', (err) => reject(err));

    if (body) req.write(body);
    req.end();
  });
}

export function isStandaloneSigner(): boolean {
  return String(process.env.WB_SIGNER_MODE || '').trim().toLowerCase() === 'standalone';
}

export function shouldRouteViaOfficialHost(url: string): boolean {
  if (isStandaloneSigner()) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && (u.hostname === 'www.workbuddy.cn' || u.hostname.endsWith('.workbuddy.cn'));
  } catch {
    return false;
  }
}

function postViaOfficialHost(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  timeoutMs: number,
): Promise<Response> {
  const { startService } = require('./core') as { startService: (force?: boolean) => Promise<{ endpoint: string; token: string }> };

  return startService(false).then((svc) => new Promise<Response>((resolve, reject) => {
    const cleanH: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers || {})) {
      if (v == null || k.toLowerCase() === 'content-length') continue;
      cleanH[k] = String(v);
    }
    const payload = Buffer.from(JSON.stringify({
      url,
      method,
      headers: cleanH,
      ...(body ? { bodyBase64: body.toString('base64') } : {}),
    }), 'utf8');

    const req = http.request(`${svc.endpoint}/upstream`, {
      method: 'POST',
      agent: localLoopbackAgent,
      timeout: timeoutMs,
      headers: {
        'content-type': 'application/json',
        'content-length': String(payload.length),
        authorization: `Bearer ${svc.token}`,
      },
    }, (res) => {
      try {
        resolve(wrapIncoming(res));
      } catch (e) {
        res.destroy();
        reject(e);
      }
    });
    req.on('timeout', () => req.destroy(new Error(`宿主 /upstream 空闲超时 (${timeoutMs}ms)`)));
    req.on('error', reject);
    req.write(payload);
    req.end();
  }));
}

export function upstreamFetch(url: string, opts: HttpsRequestOptions = {}): Promise<Response> {
  const method = opts.method || (opts.body !== undefined ? 'POST' : 'GET');
  const body = opts.body !== undefined ? (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body)) : undefined;
  if (shouldRouteViaOfficialHost(url)) {
    return postViaOfficialHost(url, method, opts.headers || {}, body, opts.timeoutMs ?? 60_000);
  }
  return httpsFetch(url, { ...opts, method, body, headers: opts.headers });
}

export async function readResponseJson(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
