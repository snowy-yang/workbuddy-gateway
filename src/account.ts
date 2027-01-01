// WorkBuddy 业务 API 客户端（含 401 分类、签到、在线心跳、OpenAI 对话转发与保活调度器）。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { buildHeaders, HeaderKind } from './headers';
import { getToken, STATE_DIR } from './core';
import { upstreamFetch, shouldRouteViaOfficialHost, isStandaloneSigner } from './transport';
import { getElectronUserAgent } from './profile';
import { loadSession, listSessions, refreshSession, StoredSession } from './session';

export interface ApiCallOptions {
  method: 'GET' | 'POST';
  apiPath: string;
  body?: unknown;
  kind?: HeaderKind;
  gzip?: boolean;
  extraHeaders?: Record<string, string>;
}

export interface ApiCallResult {
  status: number;
  ok: boolean;
  kind: 'ok' | 'gateway_401' | 'auth_failed' | 'http_error';
  json?: any;
  text?: string;
}

export interface ChatConversationContext {
  conversationId?: string;
  conversationRequestId?: string;
  rootRequestId?: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sleepBetweenAccounts = () => sleep(800 + Math.floor(Math.random() * 600));

export async function getDeviceTokenRequired(): Promise<string> {
  const { signature } = await getToken(false);
  if (typeof signature !== 'string' || !signature.startsWith('v3:') || signature.length < 50) {
    throw new Error('签名服务未返回有效的 x-device-token（v3:...），拒绝发送裸设备指纹请求');
  }
  return signature;
}

function inferHeaderKind(apiPath: string): HeaderKind {
  if (apiPath === '/v2/chat/completions') return 'chat';
  if (apiPath.startsWith('/v2/billing/meter/checkin')) return 'checkin';
  if (apiPath.startsWith('/billing/') || apiPath.startsWith('/v2/billing/')) return 'billing';
  return 'rest';
}

function buildAccountHeaders(
  session: StoredSession,
  deviceToken: string,
  kind: HeaderKind,
  gzip: boolean,
  hasBody: boolean,
  extraHeaders?: Record<string, string>,
) {
  const h = buildHeaders({
    kind,
    accessToken: session.accessToken,
    userId: session.uid,
    enterpriseId: session.enterpriseId,
    deviceToken,
    domain: session.domain || 'www.workbuddy.cn',
    gzip,
    hasBody,
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v != null) h[k.toLowerCase()] = String(v);
    }
  }
  return h;
}

function isAuthInvalidCode(code: unknown, text: string): boolean {
  return code === 401 || code === 12153 || text.includes('invalid_token');
}

export async function callAccountApi(uid: string, opts: ApiCallOptions): Promise<ApiCallResult> {
  const payload = opts.body !== undefined ? opts.body : (opts.method === 'POST' ? {} : undefined);
  const kind = opts.kind || inferHeaderKind(opts.apiPath);
  const useGzip = opts.gzip ?? kind === 'chat';

  for (let attempt = 0; attempt < 2; attempt++) {
    const session = loadSession(uid);
    if (!session) throw new Error(`账号会话不存在: ${uid}`);
    const url = `https://${session.domain || 'www.workbuddy.cn'}${opts.apiPath}`;
    const viaHost = shouldRouteViaOfficialHost(url);
    const deviceToken = viaHost ? undefined : await getDeviceTokenRequired();

    const h = buildAccountHeaders(session, deviceToken || '', kind, useGzip, payload !== undefined, opts.extraHeaders);
    if (deviceToken) h['x-device-token'] = deviceToken;
    const bodyBuf = payload !== undefined ? (useGzip ? zlib.gzipSync(Buffer.from(JSON.stringify(payload))) : Buffer.from(JSON.stringify(payload))) : undefined;

    const isChat = opts.apiPath === '/v2/chat/completions';
    const res = await upstreamFetch(url, {
      method: opts.method,
      headers: h,
      body: bodyBuf,
      timeoutMs: isChat ? 300_000 : 30_000,
    });

    const text = await res.text();
    const contentType = res.headers.get('content-type') || '';

    if (res.status === 401) {
      // APISIX HTML 裸 401：边缘网关拦截，绝不花一次性 refreshToken 换票
      if (!text.trim().startsWith('{')) {
        return { status: 401, ok: false, kind: 'gateway_401', text: text.slice(0, 300) };
      }
    }

    let json: any = null;
    try { json = JSON.parse(text); } catch {}

    const is401Json = res.status === 401 && text.trim().startsWith('{');
    if (is401Json || isAuthInvalidCode(json?.code, json ? text : '')) {
      if (attempt === 0 && session.autoRefresh) {
        try {
          await refreshSession(uid, { force: true });
          continue;
        } catch (e) {
          return { status: res.status, ok: false, kind: 'auth_failed', text: `refresh failed: ${e instanceof Error ? e.message : String(e)}` };
        }
      }
      return { status: res.status, ok: false, kind: 'auth_failed', json: json ? { code: json.code, msg: json.msg || json.message } : undefined, text: text.slice(0, 300) };
    }

    if (isChat || contentType.includes('text/event-stream')) {
      return { status: res.status, ok: res.ok, kind: res.ok ? 'ok' : 'http_error', text };
    }
    if (json) {
      const bizOk = json.code === undefined || json.code === 0;
      const ok = res.ok && bizOk;
      return { status: res.status, ok, kind: ok ? 'ok' : 'http_error', json, text };
    }
    return { status: res.status, ok: res.ok, kind: res.ok ? 'ok' : 'http_error', text };
  }
  throw new Error('unreachable');
}

/** 流式模型上游调用：official 走官方进程 BoringSSL 栈 + 原生票，standalone 走 https 直连；返回 SSE Response */
export async function chatUpstream(uid: string, upstreamBody: Record<string, unknown>, conv?: ChatConversationContext): Promise<Response> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const session = loadSession(uid);
    if (!session) throw new Error(`账号会话不存在: ${uid}`);
    const url = `https://${session.domain || 'www.workbuddy.cn'}/v2/chat/completions`;
    const viaHost = shouldRouteViaOfficialHost(url);
    const deviceToken = viaHost ? '' : await getDeviceTokenRequired();
    const h = buildHeaders({
      kind: 'chat',
      accessToken: session.accessToken,
      userId: session.uid,
      enterpriseId: session.enterpriseId,
      deviceToken: deviceToken || undefined,
      domain: session.domain || 'www.workbuddy.cn',
      gzip: true,
      hasBody: true,
      conversationId: conv?.conversationId,
      conversationRequestId: conv?.conversationRequestId,
      rootRequestId: conv?.rootRequestId,
    });
    const bodyBuf = zlib.gzipSync(Buffer.from(JSON.stringify(upstreamBody)));

    const res = await upstreamFetch(url, {
      method: 'POST',
      headers: h,
      body: bodyBuf,
      timeoutMs: 600_000,
    });

    if (res.status === 401) {
      const text = await res.text();
      if (!text.trim().startsWith('{')) {
        return new Response(text, { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      let code: any = null;
      try { code = JSON.parse(text).code; } catch {}
      if (attempt === 0 && session.autoRefresh && isAuthInvalidCode(code, text)) {
        await refreshSession(uid, { force: true }).catch(() => null);
        continue;
      }
      return new Response(text, { status: 401, headers: { 'content-type': 'application/json; charset=utf-8' } });
    }

    const ct = res.headers.get('content-type') || '';
    if (res.status !== 200 || ct.includes('application/json')) {
      const text = await res.text();
      try {
        const j = JSON.parse(text);
        if (attempt === 0 && session.autoRefresh && isAuthInvalidCode(j?.code, '')) {
          await refreshSession(uid, { force: true }).catch(() => null);
          continue;
        }
      } catch {}
      return new Response(text, { status: res.status === 200 ? 502 : res.status, headers: { 'content-type': ct.includes('application/json') ? ct : 'application/json; charset=utf-8' } });
    }
    return res;
  }
  throw new Error('unreachable');
}


// ---------------- 模型与额度 ----------------

export async function listModels(uid: string): Promise<any[]> {
  const s = loadSession(uid);
  if (!s) throw new Error(`账号会话不存在: ${uid}`);
  const ent = s.enterpriseId || 'personal';
  const r = await callAccountApi(uid, { method: 'GET', apiPath: `/console/enterprises/${ent}/models` });
  if (r.status !== 200 || !r.json) throw new Error(`拉取模型列表失败: HTTP ${r.status} ${r.text || JSON.stringify(r.json).slice(0, 150)}`);
  const body = r.json.models ? r.json : r.json.data;
  const models: any[] = body?.models || [];
  const cliIds: string[] = (body?.agents || []).find((a: any) => a.name === 'cli')?.models || [];
  const filtered = cliIds.length ? models.filter((m) => cliIds.includes(m.id)) : models;
  return filtered.map((m: any) => ({ id: m.id, name: m.name || m.id, credits: m.credits, description: m.description }));
}

export async function getQuota(uid: string): Promise<any> {
  const r = await callAccountApi(uid, { method: 'POST', apiPath: '/billing/meter/get-user-resource-summary', body: {} });
  if (r.status !== 200 || !r.json || (r.json.code !== undefined && r.json.code !== 0)) {
    throw new Error(`查询积分失败: HTTP ${r.status} ${r.text || JSON.stringify(r.json).slice(0, 150)}`);
  }
  const d = r.json.data || r.json;
  return {
    totalCredits: d.TotalCredits,
    subscriptionPackageName: d.SubscriptionPackageName,
    isPaidUser: d.IsPaidUser,
    packages: (d.Packages || []).map((p: any) => ({
      packageCode: p.PackageCode,
      cycleTotal: p.CycleTotalCapacity,
      cycleRemain: p.CycleRemainCapacity,
      unit: p.CapacityUnit,
    })),
  };
}

// ---------------- 签到（对齐官方 checkinStatus / checkin） ----------------

export interface CheckinStatusResult {
  httpStatus: number;
  active: boolean;
  todayCheckedIn: boolean;
  streakDays: number;
  dailyCredit: number;
  todayCredit: number;
  claimButtonText?: string;
  rawData?: any;
}

export function getCheckinUserAgent(): string {
  return getElectronUserAgent();
}

export async function getCheckinStatus(uid: string): Promise<CheckinStatusResult> {
  const r = await callAccountApi(uid, { method: 'POST', apiPath: '/v2/billing/meter/checkin-activity-status', kind: 'checkin', body: {} });
  if (r.status !== 200 || !r.json || r.json.code !== 0) {
    throw new Error(`查询签到状态失败: HTTP ${r.status} kind=${r.kind} msg=${r.json?.msg || ''}`);
  }
  const t = r.json.data || {};
  return {
    httpStatus: r.status,
    active: t.active ?? true,
    todayCheckedIn: Boolean(t.today_checked_in),
    streakDays: t.streak_days ?? 0,
    dailyCredit: t.daily_credit ?? 0,
    todayCredit: t.today_credit ?? 0,
    claimButtonText: t.claim_button_text,
    rawData: t.milestones ? { milestones: t.milestones } : undefined,
  };
}

export type CheckinClaimStatus = 'claimed' | 'already_claimed' | 'not_eligible' | 'event_ended' | 'unknown_biz_error';

export interface CheckinClaimResult {
  httpStatus: number;
  status: CheckinClaimStatus;
  code?: number;
  credit?: number;
  dailyCredit?: number;
  bonusCredit?: number;
  streakDays?: number;
  message: string;
}

export async function dailyCheckin(uid: string): Promise<CheckinClaimResult> {
  const r = await callAccountApi(uid, {
    method: 'POST',
    apiPath: '/v2/billing/meter/daily-checkin',
    kind: 'checkin',
    body: {},
  });

  // 官方后端在已签到等业务拒绝时返回 HTTP 400 + JSON {code,msg}，只要有 JSON code 就按业务码处理
  const e = r.json;
  if (!e || typeof e.code !== 'number') {
    throw new Error(`签到请求异常响应: HTTP ${r.status} kind=${r.kind} body=${(r.text || '').slice(0, 200)}`);
  }
  const code = e.code;
  const data = e.data || e;
  if (code === 0) {
    return {
      httpStatus: r.status,
      status: 'claimed',
      code: 0,
      credit: data.credit ?? 0,
      dailyCredit: data.daily_credit,
      bonusCredit: data.bonus_credit,
      streakDays: data.streak_days ?? 0,
      message: e.message || e.msg || '签到成功',
    };
  }
  const status: CheckinClaimStatus =
    code === 1001 || code === 10001 ? 'already_claimed'
      : code === 1002 ? 'not_eligible'
        : code === 1003 ? 'event_ended'
          : 'unknown_biz_error';
  return {
    httpStatus: r.status,
    status,
    code,
    message: e.msg || e.message || `checkin failed (code=${code})`,
  };
}

// ---------------- 在线心跳与设备上报 ----------------

const REPORT_MARKERS_FILE = path.join(STATE_DIR, 'device-report.json');

function loadReportMarkers(): Record<string, number> {
  try { return JSON.parse(fs.readFileSync(REPORT_MARKERS_FILE, 'utf8')); } catch { return {}; }
}

function markDeviceReported(fp: string): void {
  try {
    const all = loadReportMarkers();
    all[fp] = Date.now();
    fs.mkdirSync(path.dirname(REPORT_MARKERS_FILE), { recursive: true });
    fs.writeFileSync(REPORT_MARKERS_FILE, JSON.stringify(all, null, 2), { mode: 0o600 });
  } catch {}
}

function presenceFingerprint(s: StoredSession): string {
  return crypto.createHash('sha256')
    .update([s.deviceId || '', s.deviceName || '', s.uid, s.enterpriseId || ''].join(''), 'utf8')
    .digest('hex')
    .slice(0, 32);
}

function encodeDeviceName(raw: string): string {
  let plain = raw || '';
  try { if (plain.includes('%')) plain = decodeURIComponent(plain); } catch {}
  return encodeURIComponent(Array.from(plain.trim()).slice(0, 64).join(''));
}

async function pluginPost(s: StoredSession, apiPath: string, timeoutMs = 15000, isReport = false): Promise<Response> {
  const url = `https://${s.domain || 'www.workbuddy.cn'}${apiPath}`;
  const viaHost = shouldRouteViaOfficialHost(url);
  const deviceToken = viaHost ? '' : await getDeviceTokenRequired();
  const headers = buildHeaders({
    kind: 'rest',
    accessToken: s.accessToken,
    userId: s.uid,
    deviceToken: deviceToken || undefined,
    domain: s.domain || 'www.workbuddy.cn',
    enterpriseId: s.enterpriseId,
    hasBody: true,
  });
  if (isReport) {
    headers['X-Device-Id'] = s.deviceId;
    headers['X-Channel-Device-Id'] = s.deviceId;
    headers['X-Device-Name'] = encodeDeviceName(s.deviceName || '');
  }
  return upstreamFetch(url, {
    method: 'POST',
    headers,
    body: '{}',
    timeoutMs,
  });
}

export async function reportDevicePresence(s: StoredSession): Promise<boolean> {
  const fp = presenceFingerprint(s);
  if (loadReportMarkers()[fp]) return true;
  try {
    const res = await pluginPost(s, '/v2/plugin/auth/sessions/report', 15000, true);
    const j: any = await res.json().catch(() => null);
    if (res.ok && (j?.code === undefined || j?.code === 0)) {
      markDeviceReported(fp);
      return true;
    }
  } catch {
    // 在线状态上报失败不阻断业务，下轮心跳再试
  }
  return false;
}

export async function presenceHeartbeat(s: StoredSession): Promise<{ status: number; nextSeconds: number | null }> {
  let res: Response;
  try {
    res = await pluginPost(s, '/v2/plugin/auth/sessions/heartbeat');
  } catch {
    return { status: 0, nextSeconds: null };
  }

  let nextSeconds: number | null = null;
  try {
    const j: any = await res.json();
    const raw = j?.next_heartbeat_seconds ?? j?.data?.next_heartbeat_seconds;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      nextSeconds = Math.min(3600, Math.max(10, Math.floor(raw)));
    }
  } catch {}

  return { status: res.status, nextSeconds };
}

// ---------------- 保活与定时签到调度器 ----------------

export interface KeepAliveConfig {
  enabled: boolean;
  heartbeat: boolean;
  autoCheckin: boolean;
  checkinHour: number;
}

interface RuntimeState {
  nextHeartbeatAt: number;
  presenceReported: boolean;
  failures?: number;
  needsReauth?: boolean;
  authFailedToken?: string;
  lastHeartbeatAt?: number;
  lastHeartbeatStatus?: number;
  lastHeartbeatNextSec?: number | null;
  lastTokenCheckAt: number;
  lastAutoCheckinAttempt: number;
  lastCheckinDate?: string;
  lastCheckinResult?: string;
}

const KA_FILE = path.join(STATE_DIR, 'keepalive.json');

function loadKaConfigs(): Record<string, KeepAliveConfig> {
  if (!fs.existsSync(KA_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(KA_FILE, 'utf8')); } catch { return {}; }
}

function saveKaConfigs(cfg: Record<string, KeepAliveConfig>): void {
  fs.mkdirSync(path.dirname(KA_FILE), { recursive: true });
  fs.writeFileSync(KA_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

class KeepAliveScheduler {
  private configs: Record<string, KeepAliveConfig> = loadKaConfigs();
  private runtimes = new Map<string, RuntimeState>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private nextRuntimeUpdateCheckAt = Date.now() + 10 * 60_000;
  private runtimeUpdateRunning = false;

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 15_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getConfig(uid: string): KeepAliveConfig {
    return this.configs[uid] || { enabled: false, heartbeat: true, autoCheckin: false, checkinHour: 9 };
  }

  getStatus(uid: string): any {
    const cfg = this.getConfig(uid);
    const rt = this.runtimes.get(uid);
    return {
      config: cfg,
      runtime: rt ? {
        nextHeartbeatAt: rt.nextHeartbeatAt,
        lastHeartbeatAt: rt.lastHeartbeatAt || null,
        lastHeartbeatStatus: rt.lastHeartbeatStatus ?? null,
        lastHeartbeatNextSec: rt.lastHeartbeatNextSec ?? null,
        lastCheckinDate: rt.lastCheckinDate || null,
        lastCheckinResult: rt.lastCheckinResult || null,
        needsReauth: Boolean(rt.needsReauth),
      } : null,
    };
  }

  updateConfig(uid: string, patch: Partial<KeepAliveConfig>): KeepAliveConfig {
    const cur = this.getConfig(uid);
    const next: KeepAliveConfig = {
      enabled: patch.enabled ?? cur.enabled,
      heartbeat: patch.heartbeat ?? cur.heartbeat,
      autoCheckin: patch.autoCheckin ?? cur.autoCheckin,
      checkinHour: typeof patch.checkinHour === 'number' ? Math.min(23, Math.max(0, Math.floor(patch.checkinHour))) : cur.checkinHour,
    };
    this.configs[uid] = next;
    saveKaConfigs(this.configs);
    if (next.enabled) {
      const rt = this.runtimes.get(uid) || { nextHeartbeatAt: 0, presenceReported: false, lastTokenCheckAt: 0, lastAutoCheckinAttempt: 0 };
      this.runtimes.set(uid, rt);
      this.start();
    }
    return next;
  }

  private localDateStr(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  private minuteOffsetFor(uid: string): number {
    let h = 0;
    for (let i = 0; i < uid.length; i++) h = (h * 31 + uid.charCodeAt(i)) >>> 0;
    return h % 50;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const sessions = listSessions();
      const now = Date.now();
      for (const s of sessions) {
        const cfg = this.getConfig(s.uid);
        if (!cfg.enabled) continue;
        const rt = this.runtimes.get(s.uid) || { nextHeartbeatAt: 0, presenceReported: false, lastTokenCheckAt: 0, lastAutoCheckinAttempt: 0 };
        this.runtimes.set(s.uid, rt);

        // 1) Token 自动刷新（仅开启 autoRefresh 的会话，临期 24h 内刷新；内部有 30s 冷却与单飞）
        if (s.autoRefresh && now - rt.lastTokenCheckAt >= 5 * 60_000) {
          rt.lastTokenCheckAt = now;
          if (s.expiresAt - now < 24 * 3600_000) {
            try { await refreshSession(s.uid); } catch { /* 下一轮重试 */ }
          }
        }

        // 2) 在线心跳（401 标记 needsReauth 并长退避，不再高频刷无效 token；重新登录/换 token 后自动恢复）
        if (cfg.heartbeat) {
          const cur0 = loadSession(s.uid);
          if (cur0 && rt.needsReauth && rt.authFailedToken && cur0.accessToken !== rt.authFailedToken) {
            rt.needsReauth = false;
            rt.authFailedToken = undefined;
            rt.failures = 0;
            rt.nextHeartbeatAt = now;
          }
        }
        if (cfg.heartbeat && now >= rt.nextHeartbeatAt) {
          const cur = loadSession(s.uid);
          if (cur) {
            if (!rt.presenceReported) {
              rt.presenceReported = await reportDevicePresence(cur);
            }
            const hb = await presenceHeartbeat(cur);
            rt.lastHeartbeatAt = Date.now();
            rt.lastHeartbeatStatus = hb.status;
            rt.lastHeartbeatNextSec = hb.nextSeconds;
            if (hb.status === 401) {
              rt.needsReauth = true;
              rt.authFailedToken = cur.accessToken;
              let recovered = false;
              if (cur.autoRefresh) {
                await refreshSession(s.uid, { force: false }).catch(() => null);
                const after = loadSession(s.uid);
                if (after && after.accessToken !== cur.accessToken) {
                  recovered = true;
                  rt.needsReauth = false;
                  rt.authFailedToken = undefined;
                  rt.failures = 0;
                  rt.nextHeartbeatAt = Date.now() + 15_000;
                }
              }
              if (!recovered) {
                // 不反复打无效 401：6 小时后再探测一次（若 token 变更上面已立即恢复）
                rt.nextHeartbeatAt = Date.now() + 6 * 3600_000;
              }
            } else if (hb.status === 404 || hb.status === 501) {
              rt.failures = 0;
              rt.nextHeartbeatAt = now + 30 * 60_000;
            } else if (hb.status === 200 || hb.status === 204) {
              rt.failures = 0;
              rt.needsReauth = false;
              rt.nextHeartbeatAt = now + (hb.nextSeconds || 30) * 1000;
            } else {
              rt.failures = (rt.failures || 0) + 1;
              const backoff = Math.min(300_000, 30_000 * 2 ** Math.min(rt.failures - 1, 4));
              rt.nextHeartbeatAt = now + backoff + Math.floor(Math.random() * 2000);
            }
            await sleepBetweenAccounts();
          }
        }

        // 3) 每日自动签到（本地时间超过 checkinHour + 每号错峰分钟，每天一次）
        if (cfg.autoCheckin) {
          const d = new Date(now);
          const today = this.localDateStr(d);
          const minutesNow = d.getHours() * 60 + d.getMinutes();
          const targetMin = cfg.checkinHour * 60 + this.minuteOffsetFor(s.uid);
          if (minutesNow >= targetMin && rt.lastCheckinDate !== today && now - rt.lastAutoCheckinAttempt >= 30 * 60_000) {
            rt.lastAutoCheckinAttempt = now;
            try {
              const st = await getCheckinStatus(s.uid);
              if (!st.active || st.todayCheckedIn) {
                rt.lastCheckinDate = today;
                rt.lastCheckinResult = st.todayCheckedIn ? '今日已签到（跳过）' : '活动未开启（跳过）';
              } else {
                await sleepBetweenAccounts();
                const claim = await dailyCheckin(s.uid);
                rt.lastCheckinResult = `${claim.status}: ${claim.message}`;
                if (claim.status === 'claimed' || claim.status === 'already_claimed') {
                  rt.lastCheckinDate = today;
                }
              }
            } catch (e) {
              rt.lastCheckinResult = `签到异常: ${e instanceof Error ? e.message : String(e)}`;
            }
          }
        }
      }

      // 4) 每日低频检查官方运行时版本（仅 official 模式）：发现新版自动解包并重启签名宿主
      if (
        !isStandaloneSigner()
        && process.env.WB_AUTO_UPDATE_RUNTIME !== '0'
        && now >= this.nextRuntimeUpdateCheckAt
        && !this.runtimeUpdateRunning
      ) {
        this.runtimeUpdateRunning = true;
        try {
          const { fetchLatestMeta, setupRuntime, CURRENT_FILE } = require('./core') as any;
          const meta = await fetchLatestMeta();
          const cur = fs.existsSync(CURRENT_FILE) ? JSON.parse(fs.readFileSync(CURRENT_FILE, 'utf8')) : null;
          this.nextRuntimeUpdateCheckAt = Date.now() + (22 + Math.random() * 4) * 3600_000;
          if (!cur || cur.version !== meta.version) {
            process.stderr.write(`[update] 检测到官方新版本 ${meta.version}（本地 ${cur?.version || '无'}），自动解包更新...\n`);
            await setupRuntime(false);
            process.stderr.write(`[update] 官方运行时更新完成: ${meta.version}\n`);
          }
        } catch (e) {
          this.nextRuntimeUpdateCheckAt = Date.now() + 6 * 3600_000;
          process.stderr.write(`[update] 检查官方新版本失败: ${e instanceof Error ? e.message : String(e)}\n`);
        } finally {
          this.runtimeUpdateRunning = false;
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  async runNowCheckin(uid: string): Promise<CheckinClaimResult> {
    const r = await dailyCheckin(uid);
    let rt = this.runtimes.get(uid);
    if (!rt) {
      rt = { nextHeartbeatAt: Date.now() + 30_000, presenceReported: true, lastTokenCheckAt: 0, lastAutoCheckinAttempt: 0 };
      this.runtimes.set(uid, rt);
    }
    rt.lastCheckinResult = `${r.status}: ${r.message}`;
    if (r.status === 'claimed' || r.status === 'already_claimed') {
      rt.lastCheckinDate = this.localDateStr(new Date());
    }
    return r;
  }
}

export const keepAlive = new KeepAliveScheduler();
