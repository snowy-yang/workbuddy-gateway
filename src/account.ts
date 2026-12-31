// WorkBuddy 业务 API 客户端（含 401 分类、签到、在线心跳、OpenAI 对话转发与保活调度器）。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { buildHeaders } from './headers';
import { getToken, ROOT } from './core';
import { loadSession, listSessions, refreshSession, StoredSession } from './session';

export interface ApiCallOptions {
  method: 'GET' | 'POST';
  apiPath: string;
  body?: unknown;
  kind?: 'chat' | 'rest';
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sleepBetweenAccounts = () => sleep(800 + Math.floor(Math.random() * 600));

async function getDeviceTokenSafe(): Promise<string> {
  try {
    const { signature } = await getToken(false);
    return signature || '';
  } catch {
    return '';
  }
}

function buildAccountHeaders(session: StoredSession, deviceToken: string, kind: 'chat' | 'rest', gzip: boolean, extra?: Record<string, string>) {
  return buildHeaders({
    kind,
    accessToken: session.accessToken,
    userId: session.uid,
    enterpriseId: session.enterpriseId,
    deviceToken,
    domain: session.domain || 'www.workbuddy.cn',
    gzip,
    ...(extra || {}),
  });
}

export async function callAccountApi(uid: string, opts: ApiCallOptions): Promise<ApiCallResult> {
  const payload = opts.body !== undefined ? opts.body : (opts.method === 'POST' ? {} : undefined);
  const useGzip = opts.gzip ?? false;
  const kind = opts.kind || (opts.apiPath === '/v2/chat/completions' ? 'chat' : 'rest');
  const deviceToken = await getDeviceTokenSafe();

  for (let attempt = 0; attempt < 2; attempt++) {
    const session = loadSession(uid);
    if (!session) throw new Error(`账号会话不存在: ${uid}`);

    const h = buildAccountHeaders(session, deviceToken, kind, useGzip, opts.extraHeaders);
    const bodyBuf = payload !== undefined ? (useGzip ? zlib.gzipSync(Buffer.from(JSON.stringify(payload))) : Buffer.from(JSON.stringify(payload))) : undefined;
    if (bodyBuf) h['content-length'] = String(bodyBuf.length);

    const isChat = opts.apiPath === '/v2/chat/completions';
    const res = await fetch(`https://${session.domain || 'www.workbuddy.cn'}${opts.apiPath}`, {
      method: opts.method,
      headers: h,
      body: bodyBuf as any,
      signal: AbortSignal.timeout(isChat ? 300_000 : 30_000),
    });

    if (res.status === 401) {
      const text = await res.text();
      // APISIX HTML 裸 401：边缘网关拦截，绝不花一次性 refreshToken 换票
      if (!text.trim().startsWith('{')) {
        return { status: 401, ok: false, kind: 'gateway_401', text: text.slice(0, 300) };
      }
      let code: any = null;
      let msg = '';
      try { const j = JSON.parse(text); code = j.code; msg = String(j.msg || j.message || ''); } catch {}
      if (attempt === 0 && session.autoRefresh && (code === 401 || text.includes('invalid_token'))) {
        try {
          await refreshSession(uid, { force: true });
          continue; // 刷新成功后重试一次
        } catch (e) {
          return { status: 401, ok: false, kind: 'auth_failed', text: `refresh failed: ${e instanceof Error ? e.message : String(e)}` };
        }
      }
      return { status: 401, ok: false, kind: 'auth_failed', json: code !== null ? { code, msg } : undefined, text: text.slice(0, 300) };
    }

    const text = await res.text();
    const contentType = res.headers.get('content-type') || '';
    if (isChat || contentType.includes('text/event-stream')) {
      return { status: res.status, ok: res.ok, kind: res.ok ? 'ok' : 'http_error', text };
    }
    try {
      const json = JSON.parse(text);
      return { status: res.status, ok: res.ok && (json.code === undefined || json.code === 0), kind: res.ok ? 'ok' : 'http_error', json, text };
    } catch {
      return { status: res.status, ok: res.ok, kind: res.ok ? 'ok' : 'http_error', text };
    }
  }
  throw new Error('unreachable');
}

/** 流式模型上游调用：返回原始 fetch Response（body 流未消费，可直接透传给下游 SSE） */
export async function chatUpstream(uid: string, upstreamBody: Record<string, unknown>): Promise<Response> {
  const deviceToken = await getDeviceTokenSafe();

  for (let attempt = 0; attempt < 2; attempt++) {
    const session = loadSession(uid);
    if (!session) throw new Error(`账号会话不存在: ${uid}`);
    const h = buildAccountHeaders(session, deviceToken, 'chat', true, undefined);
    const bodyBuf = zlib.gzipSync(Buffer.from(JSON.stringify(upstreamBody)));
    h['content-length'] = String(bodyBuf.length);

    const res = await fetch(`https://${session.domain || 'www.workbuddy.cn'}/v2/chat/completions`, {
      method: 'POST',
      headers: h,
      body: bodyBuf,
      signal: AbortSignal.timeout(600_000),
    });

    if (res.status === 401) {
      const text = await res.text();
      if (!text.trim().startsWith('{')) {
        return new Response(text, { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      let code: any = null;
      try { code = JSON.parse(text).code; } catch {}
      if (attempt === 0 && session.autoRefresh && (code === 401 || text.includes('invalid_token'))) {
        await refreshSession(uid, { force: true }).catch(() => null);
        continue;
      }
      return new Response(text, { status: 401, headers: { 'content-type': 'application/json; charset=utf-8' } });
    }

    // 上游有时 HTTP 200 但返回 JSON 错误体
    const ct = res.headers.get('content-type') || '';
    if (res.status !== 200 || ct.includes('application/json')) {
      const text = await res.text();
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

export const CHECKIN_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/5.13.2 Chrome/138.0.7204.251 Electron/37.10.3 Safari/537.36';

export async function getCheckinStatus(uid: string): Promise<CheckinStatusResult> {
  const r = await callAccountApi(uid, { method: 'POST', apiPath: '/v2/billing/meter/checkin-activity-status', body: {}, extraHeaders: { 'user-agent': CHECKIN_USER_AGENT } });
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
    body: {},
    extraHeaders: { 'user-agent': CHECKIN_USER_AGENT },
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

export async function reportDevicePresence(s: StoredSession): Promise<void> {
  try {
    await fetch(`https://${s.domain || 'www.workbuddy.cn'}/v2/plugin/auth/sessions/report`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${s.accessToken}`,
        'x-domain': s.domain || 'www.workbuddy.cn',
        'x-device-id': s.deviceId,
        'x-channel-device-id': s.deviceId,
        'x-device-name': s.deviceName,
        'x-product': 'SaaS',
        'x-client-version': '5.13.2',
        'x-client-platform': 'windows',
        'x-client-product': 'WorkBuddy',
      },
      body: '{}',
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    // 在线状态上报失败不阻断业务
  }
}

export async function presenceHeartbeat(s: StoredSession): Promise<{ status: number; nextSeconds: number | null }> {
  let res: Response;
  try {
    res = await fetch(`https://${s.domain || 'www.workbuddy.cn'}/v2/plugin/auth/sessions/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${s.accessToken}`,
        'x-domain': s.domain || 'www.workbuddy.cn',
        'x-product': 'SaaS',
        'x-client-version': '5.13.2',
        'x-client-platform': 'windows',
        'x-client-product': 'WorkBuddy',
      },
      body: '{}',
      signal: AbortSignal.timeout(15000),
    });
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
  lastHeartbeatAt?: number;
  lastHeartbeatStatus?: number;
  lastHeartbeatNextSec?: number | null;
  lastTokenCheckAt: number;
  lastAutoCheckinAttempt: number;
  lastCheckinDate?: string;
  lastCheckinResult?: string;
}

const KA_FILE = path.join(ROOT, 'state', 'keepalive.json');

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

        // 2) 在线心跳（按服务端 next_heartbeat_seconds 排下次）
        if (cfg.heartbeat && now >= rt.nextHeartbeatAt) {
          const cur = loadSession(s.uid);
          if (cur) {
            if (!rt.presenceReported) {
              await reportDevicePresence(cur);
              rt.presenceReported = true;
            }
            const hb = await presenceHeartbeat(cur);
            rt.lastHeartbeatAt = Date.now();
            rt.lastHeartbeatStatus = hb.status;
            rt.lastHeartbeatNextSec = hb.nextSeconds;
            if (hb.status === 404 || hb.status === 501) {
              rt.nextHeartbeatAt = now + 30 * 60_000;
            } else if (hb.status === 200 || hb.status === 204) {
              rt.nextHeartbeatAt = now + (hb.nextSeconds || 30) * 1000;
            } else {
              rt.nextHeartbeatAt = now + 5 * 60_000;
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
