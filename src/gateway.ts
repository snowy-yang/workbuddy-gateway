// 统一本地 HTTP 网关：签名导出 + 账号登录/导入/刷新 + 签到/保活 + OpenAI 兼容模型接口。
// 只监听 127.0.0.1，随机端口，随机 Bearer 口令鉴权，拒绝网页 Origin 与非法 Host。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ROOT, STATE_DIR, getToken } from './core';
import {
  toPublicAccount,
  listSessions,
  loadSession,
  deleteSession,
  createLoginTask,
  getLoginTask,
  importDesktopSession,
  refreshSession,
  setAutoRefresh,
} from './session';
import {
  listModels,
  getQuota,
  getCheckinStatus,
  keepAlive,
  chatUpstream,
} from './account';
import { resolveConversation } from './conversation';

export const GATEWAY_ENDPOINT_FILE = path.join(STATE_DIR, 'gateway.json');
export const GATEWAY_CLIENT_FILE = path.join(STATE_DIR, 'gateway-client.json');

export interface GatewayInfo {
  pid: number;
  port: number;
  token: string;
  endpoint: string;
  startedAt: number;
}

interface GatewayRuntime {
  server: http.Server;
  info: GatewayInfo;
  close: () => Promise<void>;
}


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

function sendOpenAIError(res: http.ServerResponse, status: number, message: string, type = 'gateway_error'): void {
  sendJson(res, status, { error: { message, type, code: status } });
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) throw new Error('request body too large');
    chunks.push(b);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

function resolveUid(preferred?: unknown): string | null {
  const sessions = listSessions();
  if (sessions.length === 0) return null;
  if (typeof preferred === 'string' && preferred.trim()) {
    const found = sessions.find((s) => s.uid === preferred.trim());
    return found ? found.uid : null;
  }
  if (sessions.length === 1) return sessions[0].uid;
  const loginOne = sessions.find((s) => s.source === 'login');
  return (loginOne || sessions[0]).uid;
}

/** 把上游 OpenAI SSE 流聚合成标准非流式 chat.completion JSON */
export function aggregateSseToChatCompletion(sseText: string, fallbackModel: string): Record<string, any> {
  let id = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  let created = Math.floor(Date.now() / 1000);
  let model = fallbackModel;
  let content = '';
  let reasoning = '';
  let finishReason: string | null = null;
  let usage: any = null;
  const toolCalls = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>();
  let upstreamError: string | null = null;

  for (const line of sseText.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let obj: any;
    try { obj = JSON.parse(data); } catch { continue; }
    if (obj.error) {
      upstreamError = typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error);
      continue;
    }
    if (obj.id) id = obj.id;
    if (typeof obj.created === 'number') created = obj.created;
    if (obj.model) model = obj.model;
    if (obj.usage) usage = obj.usage;
    const choice = Array.isArray(obj.choices) ? obj.choices[0] : undefined;
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string') content += delta.content;
    const rc = delta.reasoning_content ?? delta.reasoning;
    if (typeof rc === 'string') reasoning += rc;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        const prev = toolCalls.get(idx) || { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
        if (tc.id) prev.id = tc.id;
        if (tc.function?.name) prev.function.name += tc.function.name;
        if (tc.function?.arguments) prev.function.arguments += tc.function.arguments;
        toolCalls.set(idx, prev);
      }
    }
  }

  if (upstreamError) throw new Error(upstreamError);

  const message: Record<string, any> = { role: 'assistant', content };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.size > 0) {
    message.tool_calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  }

  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason || (message.tool_calls ? 'tool_calls' : 'stop') }],
    ...(usage ? { usage } : {}),
  };
}

export async function startGateway(options: { port?: number; token?: string } = {}): Promise<GatewayRuntime> {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  let savedClient: { port?: number; token?: string } = {};
  try { savedClient = JSON.parse(fs.readFileSync(GATEWAY_CLIENT_FILE, 'utf8')); } catch {}
  // 本地口令默认跨重启复用，保证下游 OpenAI 客户端配置的 apiKey 不失效
  const authToken = options.token
    || (process.env.WB_GATEWAY_TOKEN || '').trim()
    || savedClient.token
    || crypto.randomBytes(32).toString('base64url');

  let pkgVersion = '0.0.0';
  try { pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || pkgVersion; } catch {}

  keepAlive.start();
  // 把配置文件中已启用的账号纳入调度运行态
  for (const s of listSessions()) {
    const cfg = keepAlive.getConfig(s.uid);
    if (cfg.enabled) keepAlive.updateConfig(s.uid, cfg);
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
      const parts = u.pathname.split('/').filter(Boolean); // 如 ['accounts', '<uid>', 'checkin']

      // ---- 健康与签名导出 ----
      if (req.method === 'GET' && u.pathname === '/health') {
        sendJson(res, 200, { ok: true, service: 'workbuddy-gateway', version: pkgVersion, pid: process.pid, accounts: listSessions().length });
        return;
      }
      if (req.method === 'GET' && (u.pathname === '/sign' || u.pathname === '/token')) {
        const fresh = u.searchParams.get('fresh') === '1';
        const r = await getToken(fresh);
        sendJson(res, 200, { ok: true, signature: r.signature, cached: r.meta.cached, ageMs: r.meta.ageMs });
        return;
      }

      // ---- 账号登录与导入 ----
      if (parts[0] === 'accounts') {
        if (req.method === 'POST' && parts[1] === 'login' && parts.length === 2) {
          const body = await readJsonBody(req);
          const task = await createLoginTask({ openBrowser: body.openBrowser === true });
          sendJson(res, 200, { ok: true, loginId: task.loginId, authUrl: task.authUrl, status: task.status, expiresInSec: 300 });
          return;
        }
        if (req.method === 'GET' && parts[1] === 'login' && parts.length === 3) {
          const task = getLoginTask(parts[2]);
          if (!task) { sendJson(res, 404, { ok: false, error: 'login_task_not_found' }); return; }
          sendJson(res, 200, { ok: true, loginId: task.loginId, authUrl: task.authUrl, status: task.status, account: task.account, error: task.error });
          return;
        }
        if (req.method === 'POST' && parts[1] === 'import' && parts.length === 2) {
          const s = await importDesktopSession();
          sendJson(res, 200, { ok: true, account: toPublicAccount(s), note: '导入自官方桌面登录态，默认 autoRefresh=false（不与桌面互踩 refreshToken）' });
          return;
        }
        if (req.method === 'GET' && parts.length === 1) {
          const accounts = listSessions().map((s) => ({ ...toPublicAccount(s), keepAlive: keepAlive.getConfig(s.uid) }));
          sendJson(res, 200, { ok: true, accounts });
          return;
        }

        const uid = parts[1] ? decodeURIComponent(parts[1]) : '';
        const sub = parts[2] || '';

        if (req.method === 'DELETE' && parts.length === 2) {
          keepAlive.updateConfig(uid, { enabled: false });
          const removed = deleteSession(uid);
          sendJson(res, removed ? 200 : 404, { ok: removed });
          return;
        }

        if (sub === 'refresh' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const s = loadSession(uid);
          if (!s) { sendJson(res, 404, { ok: false, error: 'account_not_found' }); return; }
          if (!s.autoRefresh && body.allowSharedSession !== true) {
            sendJson(res, 409, { ok: false, error: 'shared_rt_protected', message: '该会话是从桌面导入且未开启 autoRefresh，强行刷新会轮换 refreshToken 导致桌面端旧 RT 失效。如需开启请先调用 auto-refresh 接口确认，或使用 login 独立登录。' });
            return;
          }
          const next = await refreshSession(uid, { force: body.force === true });
          sendJson(res, 200, { ok: true, account: toPublicAccount(next) });
          return;
        }

        if (sub === 'auto-refresh' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const next = setAutoRefresh(uid, body.enabled === true);
          sendJson(res, 200, { ok: true, account: toPublicAccount(next) });
          return;
        }

        if (sub === 'quota' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, quota: await getQuota(uid) });
          return;
        }
        if (sub === 'models' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, models: await listModels(uid) });
          return;
        }
        if (sub === 'checkin' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, checkin: await getCheckinStatus(uid) });
          return;
        }
        if (sub === 'checkin' && req.method === 'POST') {
          sendJson(res, 200, { ok: true, result: await keepAlive.runNowCheckin(uid) });
          return;
        }
        if (sub === 'keepalive' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, keepAlive: keepAlive.getStatus(uid) });
          return;
        }
        if (sub === 'keepalive' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const cfg = keepAlive.updateConfig(uid, {
            enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
            heartbeat: typeof body.heartbeat === 'boolean' ? body.heartbeat : undefined,
            autoCheckin: typeof body.autoCheckin === 'boolean' ? body.autoCheckin : undefined,
            checkinHour: typeof body.checkinHour === 'number' ? body.checkinHour : undefined,
          });
          sendJson(res, 200, { ok: true, keepAlive: keepAlive.getStatus(uid) });
          return;
        }
      }

      // ---- OpenAI 兼容接口 ----
      if (u.pathname === '/v1/models' && req.method === 'GET') {
        const uid = resolveUid(u.searchParams.get('account'));
        if (!uid) { sendOpenAIError(res, 400, '未找到可用账号，请先登录或导入账号。', 'invalid_request_error'); return; }
        const models = await listModels(uid);
        sendJson(res, 200, {
          object: 'list',
          data: models.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'workbuddy' })),
        });
        return;
      }

      if (u.pathname === '/v1/chat/completions' && req.method === 'POST') {
        const body = await readJsonBody(req, 64 * 1024 * 1024);
        if (!Array.isArray(body.messages)) {
          sendOpenAIError(res, 400, '请求体缺少 messages 数组。', 'invalid_request_error');
          return;
        }
        const uid = resolveUid(
          u.searchParams.get('account') || req.headers['x-account-id'] || body.account || body.account_id,
        );
        if (!uid) {
          sendOpenAIError(res, 400, '未找到可用账号（可通过 ?account=<uid>、body.account 或 x-account-id 指定）。', 'invalid_request_error');
          return;
        }

        const wantStream = body.stream === true;
        const explicitConvHeader = typeof req.headers['x-conversation-id'] === 'string' ? String(req.headers['x-conversation-id']) : undefined;
        const explicitConvBody = typeof body.conversation_id === 'string' ? body.conversation_id : (typeof body.conversationId === 'string' ? body.conversationId : undefined);
        const conv = resolveConversation({
          uid,
          messages: body.messages,
          explicitConversationId: explicitConvHeader || explicitConvBody,
        });

        const upstreamPayload: Record<string, any> = { ...body, model: body.model || 'auto', stream: true, stream_options: { include_usage: true } };
        delete upstreamPayload.account;
        delete upstreamPayload.account_id;
        delete upstreamPayload.conversation_id;
        delete upstreamPayload.conversationId;

        const upstream = await chatUpstream(uid, upstreamPayload, {
          conversationId: conv.conversationId,
          conversationRequestId: conv.conversationRequestId,
          rootRequestId: conv.rootRequestId,
        });
        if (upstream.status !== 200 || !upstream.body) {
          const text = await upstream.text();
          let outBody = text;
          try {
            const parsed = JSON.parse(text);
            if (parsed && !parsed.error && (parsed.msg || parsed.message)) {
              outBody = JSON.stringify({ error: { message: String(parsed.msg || parsed.message), type: 'upstream_error', code: parsed.code ?? upstream.status } });
            }
          } catch {}
          res.writeHead(upstream.status || 502, { 'content-type': 'application/json; charset=utf-8' });
          res.end(outBody);
          return;
        }

        if (wantStream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });
          await pipeline(Readable.fromWeb(upstream.body as any), res);
        } else {
          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          let sseText = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            sseText += decoder.decode(value, { stream: true });
          }
          sseText += decoder.decode();
          try {
            const completion = aggregateSseToChatCompletion(sseText, String(upstreamPayload.model));
            sendJson(res, 200, completion);
          } catch (e) {
            sendOpenAIError(res, 502, e instanceof Error ? e.message : String(e), 'upstream_error');
          }
        }
        return;
      }

      if (req.method === 'POST' && u.pathname === '/admin/shutdown') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          keepAlive.stop();
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 1000).unref();
        }, 100).unref();
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const pathname = String(req.url || '').split('?')[0];
      if (pathname.startsWith('/v1/')) sendOpenAIError(res, 502, msg, 'upstream_error');
      else sendJson(res, 500, { ok: false, error: msg });
    }
  });

  const desiredPort = options.port ?? Number(process.env.WB_GATEWAY_PORT || savedClient.port || 17893);
  const tryListen = (p: number): Promise<void> => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(p, '127.0.0.1', () => resolve());
  });
  try {
    await tryListen(desiredPort);
  } catch (e: any) {
    if (e?.code !== 'EADDRINUSE' || desiredPort === 0) throw e;
    // 上次端口被别的程序占用时退回随机端口，并写回配置
    await tryListen(0);
  }

  const actualPort = (server.address() as { port: number }).port;
  const info: GatewayInfo = {
    pid: process.pid,
    port: actualPort,
    token: authToken,
    endpoint: `http://127.0.0.1:${actualPort}`,
    startedAt: Date.now(),
  };
  const tmp = GATEWAY_ENDPOINT_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, GATEWAY_ENDPOINT_FILE);
  fs.writeFileSync(GATEWAY_CLIENT_FILE, JSON.stringify({ port: actualPort, token: authToken }, null, 2), { mode: 0o600 });

  return {
    server,
    info,
    close: () =>
      new Promise<void>((resolve) => {
        keepAlive.stop();
        server.close(() => resolve());
      }),
  };
}

// 直接作为脚本运行：node dist/gateway.js（供后台常驻网关进程使用）
if (require.main === module) {
  startGateway()
    .then((rt) => {
      process.stderr.write(`[gateway] listening at ${rt.info.endpoint} (pid=${process.pid})\n`);
      const shutdown = () => {
        void rt.close().then(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((e) => {
      process.stderr.write(`gateway failed: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    });
}
