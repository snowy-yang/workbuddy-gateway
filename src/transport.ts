// 基于 node:https 的上游传输层：对齐官方 stack="https" 请求栈，避免 undici 自动注入
// sec-fetch-mode / accept-language: * / 默认 accept-encoding 等指纹，并统一处理响应解压。

import * as https from 'node:https';
import * as zlib from 'node:zlib';
import { Readable } from 'node:stream';

export const upstreamAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 32,
  timeout: 60_000,
});

export interface HttpsRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  timeoutMs?: number;
  agent?: https.Agent;
}

function wrapIncoming(res: import('node:http').IncomingMessage): Response {
  const enc = String(res.headers['content-encoding'] || '').trim().toLowerCase();
  let stream: Readable = res;
  if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
  else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
  else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());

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

export async function readResponseJson(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
