// 独立登录态存储（AES-256-GCM 加密落盘）与浏览器 SSO 登录、Token 刷新。
// 安全原则：网关自己登录的会话独立刷新 refreshToken；从桌面导入的会话默认 autoRefresh=false，避免与桌面互踩 RT。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { STATE_DIR, CURRENT_FILE } from './core';
import { httpsFetch, upstreamFetch, shouldRouteViaOfficialHost } from './transport';
import { getClientProfile, getCliUserAgent } from './profile';

export interface StoredSession {
  uid: string;
  nickname: string;
  enterpriseId?: string;
  domain: string;
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  expiresAt: number;
  refreshExpiresAt: number;
  lastRefreshTime: number;
  source: 'login' | 'import';
  autoRefresh: boolean;
  deviceId: string;
  deviceName: string;
  savedAt: number;
}

export interface PublicAccountInfo {
  uid: string;
  nickname: string;
  enterpriseId?: string;
  domain: string;
  source: 'login' | 'import';
  autoRefresh: boolean;
  expiresAt: number;
  refreshExpiresAt: number;
  savedAt: number;
}

const SESSION_DIR = path.join(STATE_DIR, 'sessions');
const KEY_FILE = path.join(STATE_DIR, '.master-key');
const ENDPOINT_PRODUCT = 'https://www.workbuddy.cn';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function getMasterKey(): Buffer {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  if (fs.existsSync(KEY_FILE)) {
    return Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, key.toString('hex'), { mode: 0o600 });
  return key;
}

function formatNickname(n: unknown): string {
  if (typeof n === 'string') return n.includes('$wbEncrypted') ? '' : n;
  if (n && typeof n === 'object') {
    const o = n as Record<string, unknown>;
    for (const k of ['zh', 'zh_CN', 'cn', 'text', 'name', 'value']) {
      if (typeof o[k] === 'string' && o[k]) return o[k] as string;
    }
    return JSON.stringify(n);
  }
  return n == null ? '' : String(n);
}

function safeUid(uid: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(uid)) throw new Error(`非法 uid: ${uid}`);
  return uid;
}

function sessionFile(uid: string): string {
  return path.join(SESSION_DIR, `${safeUid(uid)}.json`);
}

export function saveSession(session: StoredSession): void {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
  const key = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(session), 'utf8'), cipher.final()]);
  const envelope = { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: enc.toString('base64') };
  const file = sessionFile(session.uid);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(envelope, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  session.savedAt = Date.now();
}

export function loadSession(uid: string): StoredSession | null {
  const file = sessionFile(uid);
  if (!fs.existsSync(file)) return null;
  try {
    const env = JSON.parse(fs.readFileSync(file, 'utf8'));
    const key = getMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    const dec = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]).toString('utf8');
    return JSON.parse(dec) as StoredSession;
  } catch {
    return null;
  }
}

export function listSessions(): StoredSession[] {
  if (!fs.existsSync(SESSION_DIR)) return [];
  const out: StoredSession[] = [];
  for (const name of fs.readdirSync(SESSION_DIR)) {
    if (!name.endsWith('.json')) continue;
    const s = loadSession(name.slice(0, -5));
    if (s) out.push(s);
  }
  return out.sort((a, b) => a.uid.localeCompare(b.uid));
}

export function deleteSession(uid: string): boolean {
  const file = sessionFile(uid);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  return true;
}

export function toPublicAccount(s: StoredSession): PublicAccountInfo {
  return {
    uid: s.uid,
    nickname: s.nickname,
    enterpriseId: s.enterpriseId,
    domain: s.domain,
    source: s.source,
    autoRefresh: s.autoRefresh,
    expiresAt: s.expiresAt,
    refreshExpiresAt: s.refreshExpiresAt,
    savedAt: s.savedAt,
  };
}

function makeDeviceFields(): { deviceId: string; deviceName: string } {
  let deviceId = '';
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.workbuddy', 'device-id'), 'utf8').trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) deviceId = raw;
  } catch {}
  return {
    deviceId: deviceId || crypto.randomUUID(),
    deviceName: encodeURIComponent(Array.from(os.hostname()).slice(0, 64).join('')),
  };
}

function deviceReportHeaders(dev: { deviceId: string; deviceName: string }): Record<string, string> {
  return {
    'X-Device-Id': dev.deviceId,
    'X-Channel-Device-Id': dev.deviceId,
    'X-Device-Name': dev.deviceName,
  };
}

// ---------------- 浏览器 SSO 登录 ----------------

export interface LoginTask {
  loginId: string;
  state: string;
  authUrl: string;
  status: 'pending' | 'done' | 'error';
  startedAt: number;
  account?: PublicAccountInfo;
  error?: string;
}

const loginTasks = new Map<string, LoginTask>();

function openUrlInBrowser(url: string): void {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return;
  if (process.platform !== 'win32') return;
  spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

async function fetchAuthState(dev: { deviceId: string; deviceName: string }): Promise<{ state: string; authUrl: string }> {
  const prof = getClientProfile();
  const res = await httpsFetch(`${ENDPOINT_PRODUCT}/v2/plugin/auth/state?platform=workbuddy`, {
    method: 'POST',
    timeoutMs: 20000,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/plain, */*',
      'x-domain': 'www.workbuddy.cn',
      'x-no-authorization': 'true',
      'x-no-user-id': 'true',
      'x-no-enterprise-id': 'true',
      'x-no-tenant-id': 'true',
      'x-no-department-info': 'true',
      'x-client-version': prof.productVersion,
      'x-client-platform': 'windows',
      'x-client-product': 'WorkBuddy',
      'user-agent': getCliUserAgent(prof),
      ...deviceReportHeaders(dev),
    },
    body: '{}',
  });
  const j: any = await res.json().catch(() => null);
  if (!j || j?.code !== 0 || !j.data?.state || !j.data?.authUrl) {
    throw new Error(`创建登录 state 失败: HTTP ${res.status} ${JSON.stringify(j).slice(0, 200)}`);
  }
  return j.data;
}

async function runLoginFlow(task: LoginTask, openBrowser: boolean, dev: { deviceId: string; deviceName: string }): Promise<StoredSession> {
  if (openBrowser) openUrlInBrowser(task.authUrl);
  const deadline = task.startedAt + 300_000;
  let auth: any = null;

  while (Date.now() < deadline) {
    await sleep(1000);
    const res = await httpsFetch(`${ENDPOINT_PRODUCT}/v2/plugin/auth/token?state=${encodeURIComponent(task.state)}`, {
      timeoutMs: 15000,
      headers: {
        accept: 'application/json, text/plain, */*',
        'x-domain': 'www.workbuddy.cn',
        'x-no-authorization': 'true',
        'x-no-user-id': 'true',
        'x-no-enterprise-id': 'true',
        'x-no-department-info': 'true',
        'user-agent': getCliUserAgent(),
      },
    });
    const j: any = await res.json().catch(() => null);
    if (j?.code === 11217) continue;
    if (j?.data?.accessToken) {
      auth = j.data;
      break;
    }
    if (!res.ok || (j && j.code !== 0)) {
      throw new Error(`轮询 token 失败: HTTP ${res.status} code=${j?.code} msg=${j?.msg}`);
    }
  }
  if (!auth) throw new Error('登录轮询超时（5 分钟），请重新发起登录');

  // 拉取账号信息（登录轮询阶段专用接口 /login/account?state=...）
  let accountData: any = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(1000);
    const res = await httpsFetch(`${ENDPOINT_PRODUCT}/v2/plugin/login/account?state=${encodeURIComponent(task.state)}`, {
      timeoutMs: 15000,
      headers: {
        accept: 'application/json, text/plain, */*',
        authorization: `Bearer ${auth.accessToken}`,
        'x-domain': 'www.workbuddy.cn',
        'x-no-user-id': 'true',
        'x-no-enterprise-id': 'true',
        'x-no-department-info': 'true',
        'user-agent': getCliUserAgent(),
      },
    });
    const j: any = await res.json().catch(() => null);
    if (j?.data && j.code === 0) { accountData = j.data; break; }
    if (j?.code === 12151 || res.status === 401 || res.status === 403) continue;
    throw new Error(`获取账号信息失败: HTTP ${res.status} code=${j?.code} msg=${j?.msg}`);
  }
  if (!accountData?.uid) throw new Error('未能在超时内获取账号信息');

  const now = Date.now();
  const expiresIn = Number(auth.expiresIn) || 2419200;
  const refreshExpiresIn = Number(auth.refreshExpiresIn) || 2591999;
  const nick = formatNickname(accountData.nickname);

  const session: StoredSession = {
    uid: String(accountData.uid),
    nickname: nick,
    enterpriseId: accountData.enterpriseId || accountData.enterprise_id || undefined,
    domain: String(auth.domain || 'www.workbuddy.cn'),
    accessToken: String(auth.accessToken),
    refreshToken: String(auth.refreshToken || ''),
    tokenType: String(auth.tokenType || 'Bearer'),
    expiresAt: Number(auth.expiresAt) || now + expiresIn * 1000,
    refreshExpiresAt: Number(auth.refreshExpiresAt) || now + refreshExpiresIn * 1000,
    lastRefreshTime: now,
    source: 'login',
    autoRefresh: true,
    deviceId: dev.deviceId,
    deviceName: dev.deviceName,
    savedAt: now,
  };
  saveSession(session);
  return session;
}

export async function createLoginTask(opts: { openBrowser?: boolean } = {}): Promise<LoginTask> {
  const dev = makeDeviceFields();
  const { state, authUrl } = await fetchAuthState(dev);
  const task: LoginTask = {
    loginId: crypto.randomBytes(12).toString('hex'),
    state,
    authUrl,
    status: 'pending',
    startedAt: Date.now(),
  };
  loginTasks.set(task.loginId, task);

  runLoginFlow(task, opts.openBrowser ?? false, dev)
    .then((session) => {
      task.status = 'done';
      task.account = toPublicAccount(session);
    })
    .catch((e) => {
      task.status = 'error';
      task.error = e instanceof Error ? e.message : String(e);
    });

  return task;
}

export function getLoginTask(loginId: string): LoginTask | undefined {
  return loginTasks.get(loginId);
}

export async function loginInteractive(opts: { openBrowser?: boolean } = {}): Promise<StoredSession> {
  const task = await createLoginTask({ openBrowser: opts.openBrowser ?? true });
  process.stderr.write(`[login] 请在浏览器完成扫码/登录授权:\n${task.authUrl}\n`);
  const t0 = Date.now();
  while (Date.now() - t0 < 310_000) {
    await sleep(1000);
    const cur = getLoginTask(task.loginId);
    if (cur?.status === 'done') {
      const s = loadSession(cur.account!.uid);
      if (s) return s;
    }
    if (cur?.status === 'error') throw new Error(cur.error || '登录失败');
  }
  throw new Error('登录超时');
}

// ---------------- 桌面会话导入（只读加密复制，不触碰桌面原文件） ----------------

export async function importDesktopSession(opts: { dev?: { deviceId: string; deviceName: string } } = {}): Promise<StoredSession> {
  const currentFile = CURRENT_FILE;
  let wbExe = '';
  if (fs.existsSync(currentFile)) {
    const cur = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
    if (cur.exe && fs.existsSync(cur.exe)) wbExe = cur.exe;
  }

  const helper = `
    const fs=require('fs'),os=require('os'),path=require('path'),crypto=require('crypto');
    const lp=s=>{const b=Buffer.from(s,'utf8');const l=Buffer.alloc(4);l.writeUInt32BE(b.length);return Buffer.concat([l,b]);};
    const key=crypto.createHash('sha256').update(JSON.parse(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet()).atRestSecretKey,'utf8').digest();
    const dec=w=>{if(typeof w==='string')return w;const e=JSON.parse(Buffer.from(w.envelope,'base64').toString('utf8'));const u=Buffer.alloc(4);u.writeUInt32BE(e.suite);const aad=Buffer.concat([Buffer.from('WB-AAD\\0'),Buffer.from([1]),lp('WBEV1'),lp('sym-v1'),u,lp(e.keyId),Buffer.from([2,0,0])]);const d=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(e.nonce,'base64'),{authTagLength:16});d.setAAD(aad);d.setAuthTag(Buffer.from(e.authTag,'base64'));return Buffer.concat([d.update(Buffer.from(e.ciphertext,'base64')),d.final()]).toString('utf8');};
    const info=JSON.parse(fs.readFileSync(path.join(os.homedir(),'.workbuddy','auth','workbuddy-desktop.info'),'utf8'));
    let nick=info.account.nickname;try{let n1=dec(nick);try{const j=JSON.parse(n1);nick=j&&j.envelope?dec(j):n1;}catch{nick=n1;}}catch{}process.stdout.write(JSON.stringify({uid:info.account.uid,nickname:nick,enterpriseId:info.account.enterpriseId||null,domain:info.auth.domain||'www.workbuddy.cn',accessToken:dec(info.auth.accessToken),refreshToken:dec(info.auth.refreshToken),tokenType:info.auth.tokenType||'Bearer',expiresAt:info.auth.expiresAt,refreshExpiresAt:info.auth.refreshExpiresAt||0,lastRefreshTime:info.auth.lastRefreshTime||Date.now()}));
    process.exit(0);
  `;

  if (!wbExe || !fs.existsSync(wbExe)) {
    const { startService } = require('./core') as { startService: () => Promise<unknown> };
    await startService();
    if (fs.existsSync(currentFile)) {
      const cur = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
      if (cur.exe && fs.existsSync(cur.exe)) wbExe = cur.exe;
    }
  }
  if (!wbExe || !fs.existsSync(wbExe)) throw new Error('找不到官方 WorkBuddy-app.exe，请先运行 setup 或安装桌面版');

  const out = execFileSync(wbExe, ['-e', helper], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  const raw = JSON.parse(out.trim());
  const now = Date.now();
  const session: StoredSession = {
    uid: String(raw.uid),
    nickname: formatNickname(raw.nickname),
    enterpriseId: raw.enterpriseId || undefined,
    domain: String(raw.domain || 'www.workbuddy.cn'),
    accessToken: String(raw.accessToken),
    refreshToken: String(raw.refreshToken),
    tokenType: String(raw.tokenType || 'Bearer'),
    expiresAt: Number(raw.expiresAt),
    refreshExpiresAt: Number(raw.refreshExpiresAt) || 0,
    lastRefreshTime: Number(raw.lastRefreshTime) || now,
    source: 'import',
    autoRefresh: false, // 防止与官方桌面端同时刷新同一个 refreshToken 导致互踩吊销
    ...(opts.dev || makeDeviceFields()),
    savedAt: now,
  };
  saveSession(session);
  return session;
}

// ---------------- Token 刷新（单飞 + 冷却 + 原子回写加密文件） ----------------

const refreshInflight = new Map<string, Promise<StoredSession>>();
const lastRefreshSuccess = new Map<string, number>();
const REFRESH_COOLDOWN_MS = 30_000;

async function withCrossProcessLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 20_000;
  let fd: number | null = null;

  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      break;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 60_000) {
          fs.unlinkSync(lockPath); // 清理异常退出留下的超时锁
          continue;
        }
      } catch {}
      await sleep(150 + Math.floor(Math.random() * 150));
    }
  }
  if (fd === null) throw new Error('获取 token 刷新文件锁超时');
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

export async function refreshSession(uid: string, opts: { force?: boolean } = {}): Promise<StoredSession> {
  const session = loadSession(uid);
  if (!session) throw new Error(`账号会话不存在: ${uid}`);
  if (!session.refreshToken) throw new Error('会话缺少 refreshToken，请重新登录');

  const last = lastRefreshSuccess.get(uid) || 0;
  if (!opts.force && Date.now() - last < REFRESH_COOLDOWN_MS) {
    return session;
  }

  const inflight = refreshInflight.get(uid);
  if (inflight) return inflight;

  const p = (async () => withCrossProcessLock(path.join(SESSION_DIR, `${safeUid(uid)}.refresh.lock`), async () => {
    // 进锁后重新读盘：若其他进程刚刷新过（accessToken 已变且有效期充足），直接复用，绝不重花一次性 RT
    const fresh = loadSession(uid) || session;
    if (fresh.accessToken !== session.accessToken && fresh.expiresAt - Date.now() > 60_000) {
      lastRefreshSuccess.set(uid, Date.now());
      return fresh;
    }
    if (!opts.force && Date.now() - (fresh.lastRefreshTime || 0) < REFRESH_COOLDOWN_MS) {
      return fresh;
    }

    const url = `${ENDPOINT_PRODUCT}/v2/plugin/auth/token/refresh`;
    const viaHost = shouldRouteViaOfficialHost(url);
    const prof = getClientProfile();
    const headers: Record<string, string> = {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      'x-domain': fresh.domain,
      'x-refresh-token': fresh.refreshToken,
      'x-auth-refresh-source': 'plugin',
      'x-request-id': crypto.randomBytes(16).toString('hex'),
      'x-client-version': prof.productVersion,
      'x-client-platform': 'windows',
      'x-client-product': 'WorkBuddy',
      'user-agent': getCliUserAgent(prof),
      'x-product': 'SaaS',
      authorization: `Bearer ${fresh.accessToken}`,
      'x-user-id': fresh.uid,
    };

    if (!viaHost) {
      // standalone / 直连模式必须自带有效 Turing 票；official 模式由宿主 /upstream 原生注入
      const { getToken } = require('./core') as { getToken: (force?: boolean) => Promise<{ signature: string }> };
      const deviceToken = (await getToken()).signature;
      if (typeof deviceToken !== 'string' || !deviceToken.startsWith('v3:') || deviceToken.length < 50) {
        throw new Error('签名服务未返回有效 x-device-token，已取消本次刷新');
      }
      headers['x-device-token'] = deviceToken;
    }

    const res = await upstreamFetch(url, {
      method: 'POST',
      headers,
      body: '{}',
      timeoutMs: 20_000,
    });
    const text = await res.text();
    let j: any = null;
    try { j = JSON.parse(text); } catch {}

    const d = j?.data || (j && j.accessToken ? j : null);
    if (res.status !== 200 || (j && j.code !== undefined && j.code !== 0) || !d?.accessToken) {
      throw new Error(`刷新 token 被拒绝: HTTP ${res.status} code=${j?.code} msg=${String(j?.msg || text.slice(0, 160))}`);
    }

    const latest = loadSession(uid) || fresh;
    const now = Date.now();
    const expiresIn = Number(d.expiresIn) || 2419200;
    const refreshExpiresIn = Number(d.refreshExpiresIn) || 2591999;
    const next: StoredSession = {
      ...latest,
      accessToken: String(d.accessToken),
      refreshToken: d.refreshToken ? String(d.refreshToken) : latest.refreshToken,
      tokenType: String(d.tokenType || latest.tokenType || 'Bearer'),
      expiresAt: now + expiresIn * 1000,
      refreshExpiresAt: now + refreshExpiresIn * 1000,
      lastRefreshTime: now,
      savedAt: now,
    };
    saveSession(next);
    lastRefreshSuccess.set(uid, now);
    return next;
  }))().finally(() => {
    refreshInflight.delete(uid);
  });

  refreshInflight.set(uid, p);
  return p;
}

export function setAutoRefresh(uid: string, enabled: boolean): StoredSession {
  const s = loadSession(uid);
  if (!s) throw new Error(`账号会话不存在: ${uid}`);
  s.autoRefresh = enabled;
  saveSession(s);
  return s;
}
