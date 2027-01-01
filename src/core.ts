// 核心库：自动查询/下载官方最新 zip、用 7z 解压、管理服务启停与签名获取。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface RuntimeInfo {
  version: string;
  productVersion: string;
  runtimeDir: string;
  exe: string;
  turingModule: string;
  zipUrl: string;
  setupAt: number;
  extractMode?: 'selective' | 'full';
}

export type SignerMode = 'official' | 'standalone';

export interface EndpointInfo {
  pid: number;
  port: number;
  token: string;
  endpoint: string;
  productVersion: string;
  mode?: SignerMode;
}

export function getSignerMode(): SignerMode {
  return String(process.env.WB_SIGNER_MODE || '').trim().toLowerCase() === 'standalone' ? 'standalone' : 'official';
}

export const ROOT = path.resolve(__dirname, '..');
export const RUNTIME_ROOT = path.join(ROOT, 'runtime');
export const DOWNLOAD_DIR = path.join(ROOT, 'downloads');
export const STATE_DIR = path.join(ROOT, 'state');
export const ENDPOINT_FILE = path.join(STATE_DIR, 'endpoint.json');
export const CURRENT_FILE = path.join(RUNTIME_ROOT, 'current.json');
export const HOST_JS = path.join(__dirname, 'host.js');

const UPDATE_API = 'https://www.workbuddy.cn/v2/update?platform=workbuddy-win32-x64-user';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function fetchLatestMeta(): Promise<{ version: string; url: string }> {
  const res = await fetch(UPDATE_API, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`查询最新版本失败 HTTP ${res.status}`);
  const j: any = await res.json();
  const url = j.url || j.data?.url;
  const version = j.version || j.data?.version;
  if (!url || !version) throw new Error(`下载接口字段异常: ${JSON.stringify(j).slice(0, 200)}`);
  return { version, url };
}

async function headSize(url: string): Promise<number | null> {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30000) });
    if (!res.ok) return null;
    const len = res.headers.get('content-length');
    return len ? Number(len) : null;
  } catch {
    return null;
  }
}

async function downloadZip(zipUrl: string, dst: string): Promise<string> {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const expected = await headSize(zipUrl);
  if (fs.existsSync(dst) && expected && fs.statSync(dst).size === expected) {
    console.error(`[setup] 本地缓存 zip 完整，跳过下载: ${path.basename(dst)}`);
    return dst;
  }
  const tmp = dst + '.part';
  console.error(`[setup] 下载官方 zip: ${zipUrl}`);
  const t0 = Date.now();
  const res = await fetch(zipUrl, { signal: AbortSignal.timeout(15 * 60 * 1000) });
  if (!res.ok || !res.body) throw new Error(`下载 zip 失败 HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(tmp));
  const size = fs.statSync(tmp).size;
  if (expected && size !== expected) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`下载大小不匹配 ${size} != ${expected}`);
  }
  fs.renameSync(tmp, dst);
  console.error(`[setup] 下载完成 ${(size / 1048576).toFixed(0)} MB，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return dst;
}

function findFileUpwardsLimited(root: string, fileName: string): string | null {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name === fileName) return full;
    if (entry.isDirectory()) {
      const found = findFileUpwardsLimited(full, fileName);
      if (found) return found;
    }
  }
  return null;
}

export function isFullExtract(): boolean {
  const v = String(process.env.WB_SIGNER_FULL_EXTRACT || '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

function listZipMembers(zipPath: string): string[] {
  const out = execFileSync(get7zaPath(), ['l', zipPath, '-slt'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const sepIdx = out.indexOf('----------');
  const body = sepIdx >= 0 ? out.slice(sepIdx) : out;
  return body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('Path = '))
    .map((line) => line.slice('Path = '.length).trim());
}

function get7zaPath(): string {
  const { path7za } = require('7zip-bin') as { path7za: string };
  return path7za;
}

export async function extractZipWith7z(zipPath: string, destDir: string, full = false): Promise<string> {
  const tmpDir = path.join(path.dirname(destDir), '.tmp-' + path.basename(destDir));
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const args = ['x', zipPath, `-o${tmpDir}`, '-y'];
  if (full) {
    console.error('[setup] 使用 7z 全量解压 zip ...');
  } else {
    const members = listZipMembers(zipPath);
    const exeMembers = members.filter((n) => {
      const norm = n.replace(/\\/g, '/');
      return norm === 'WorkBuddy-app.exe' || norm.endsWith('/WorkBuddy-app.exe');
    });
    if (exeMembers.length === 0) throw new Error('zip 列表中找不到 WorkBuddy-app.exe');
    const exeMember = exeMembers.sort((a, b) => a.length - b.length)[0];
    const normExe = exeMember.replace(/\\/g, '/');
    const prefix = normExe.slice(0, normExe.length - 'WorkBuddy-app.exe'.length);
    const exactRoot = new Set([
      'WorkBuddy-app.exe', 'icudtl.dat', 'snapshot_blob.bin', 'v8_context_snapshot.bin',
      'resources.pak', 'chrome_100_percent.pak', 'chrome_200_percent.pak', 'version',
    ]);
    const selected = members.filter((n) => {
      const norm = n.replace(/\\/g, '/');
      if (!norm.startsWith(prefix) || norm.endsWith('/')) return false;
      const rel = norm.slice(prefix.length);
      return (
        exactRoot.has(rel)
        || (!rel.includes('/') && rel.endsWith('.dll'))
        || rel.startsWith('resources/app.asar.unpacked/native/turing-sdk/')
        || rel === 'resources/app.asar.unpacked/cli/product.json'
        || rel === 'resources/app.asar.unpacked/cli/package.json'
      );
    });
    console.error(`[setup] 使用 7z 选择性解压 ${selected.length} 个必需文件 ...`);
    args.push(...selected);
  }

  execFileSync(get7zaPath(), args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15 * 60 * 1000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });

  const exeInTmp = findFileUpwardsLimited(tmpDir, 'WorkBuddy-app.exe');
  if (!exeInTmp) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('7z 解压后找不到 WorkBuddy-app.exe');
  }
  const relExe = path.relative(tmpDir, exeInTmp);

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.renameSync(tmpDir, destDir);

  const runtimeDir = path.join(destDir, path.dirname(relExe));
  const exe = path.join(destDir, relExe);
  const turingModule = path.join(runtimeDir, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk', 'build', 'Release', 'turing_sdk.node');
  if (!fs.existsSync(turingModule)) throw new Error(`解压后缺少 Turing 模块: ${turingModule}`);
  return exe;
}

export async function setupRuntime(force = false): Promise<RuntimeInfo> {
  const meta = await fetchLatestMeta();
  const productVersion = meta.version.split('.').slice(0, 3).join('.');
  const zipUrl = meta.url.endsWith('.exe') ? meta.url.slice(0, -4) + '.zip' : meta.url;
  if (!zipUrl.endsWith('.zip')) throw new Error(`官方接口未提供 zip 归档: ${meta.url}`);
  const mode: 'selective' | 'full' = isFullExtract() ? 'full' : 'selective';

  if (!force && fs.existsSync(CURRENT_FILE)) {
    const cur: RuntimeInfo = JSON.parse(fs.readFileSync(CURRENT_FILE, 'utf8'));
    const curMode = cur.extractMode || 'selective';
    if (cur.version === meta.version && curMode === mode && fs.existsSync(cur.exe) && fs.existsSync(cur.turingModule)) {
      console.error(`[setup] 已是最新版本 ${cur.version}（${mode} 模式），无需重新下载。`);
      return cur;
    }
  }

  const wasRunning = Boolean(await getRunningInfo());
  if (wasRunning) await stopService();

  fs.mkdirSync(RUNTIME_ROOT, { recursive: true });
  const zipPath = await downloadZip(zipUrl, path.join(DOWNLOAD_DIR, `WorkBuddy-${meta.version}.zip`));
  const destDir = path.join(RUNTIME_ROOT, meta.version);
  const exe = await extractZipWith7z(zipPath, destDir, mode === 'full');
  const runtimeDir = path.dirname(exe);

  const cur: RuntimeInfo = {
    version: meta.version,
    productVersion,
    runtimeDir,
    exe,
    turingModule: path.join(runtimeDir, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk', 'build', 'Release', 'turing_sdk.node'),
    zipUrl,
    setupAt: Math.floor(Date.now() / 1000),
    extractMode: mode,
  };
  fs.writeFileSync(CURRENT_FILE, JSON.stringify(cur, null, 2), 'utf8');

  // 解包成功后删除已下载的 zip，释放磁盘空间
  fs.rmSync(zipPath, { force: true });
  console.error(`[setup] 就绪（${mode} 模式）: 版本 ${meta.version} -> ${runtimeDir}，已删除 zip 压缩包`);

  for (const entry of fs.readdirSync(RUNTIME_ROOT, { withFileTypes: true })) {
    if (entry.isDirectory() && path.join(RUNTIME_ROOT, entry.name) !== destDir) {
      try {
        fs.rmSync(path.join(RUNTIME_ROOT, entry.name), { recursive: true, force: true });
      } catch {
        // 目录被占用时忽略
      }
    }
  }

  if (wasRunning) await startService(true);
  return cur;
}

function pidAliveAndOurs(pid: number): boolean {
  if (pid <= 0 || process.platform !== 'win32') return false;
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    }).toLowerCase();
    // 具体进程身份由后续携带随机 Bearer 口令的 /health 校验确认
    return out.includes('workbuddy-app.exe') || out.includes('node.exe');
  } catch {
    return false;
  }
}

function loadEndpoint(): EndpointInfo | null {
  if (!fs.existsSync(ENDPOINT_FILE)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(ENDPOINT_FILE, 'utf8'));
    return info?.port && info?.token ? (info as EndpointInfo) : null;
  } catch {
    return null;
  }
}

export async function callService(info: EndpointInfo, method: string, apiPath: string, timeoutMs = 30000): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${info.port}${apiPath}`, {
    method,
    headers: { Authorization: `Bearer ${info.token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.json();
}

async function getRunningInfo(timeoutMs = 2000): Promise<EndpointInfo | null> {
  const info = loadEndpoint();
  if (!info || !pidAliveAndOurs(info.pid)) return null;
  try {
    const h = await callService(info, 'GET', '/health', timeoutMs);
    return h?.ok ? info : null;
  } catch {
    return null;
  }
}

function findStandaloneTuring(): { modulePath: string; productVersion: string } | null {
  const verFromPath = (p: string): string | null => p.replace(/\\/g, '/').match(/versions\/([^/]+)\//)?.[1] || null;
  const prodFromVer = (v: string | null): string => (v || '').split('.').slice(0, 3).join('.') || '5.13.2';

  if (process.env.WB_TURING_MODULE && fs.existsSync(process.env.WB_TURING_MODULE)) {
    const mp = path.resolve(process.env.WB_TURING_MODULE);
    const v = verFromPath(mp);
    return { modulePath: mp, productVersion: prodFromVer(v) };
  }

  if (fs.existsSync(CURRENT_FILE)) {
    try {
      const cur: RuntimeInfo = JSON.parse(fs.readFileSync(CURRENT_FILE, 'utf8'));
      if (cur.turingModule && fs.existsSync(cur.turingModule)) {
        return { modulePath: cur.turingModule, productVersion: cur.productVersion };
      }
    } catch {}
  }

  const roots: Array<{ versionsDir: string }> = [];
  for (const base of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], 'C:\\Program Files']) {
    if (base) roots.push({ versionsDir: path.join(base, 'WorkBuddy', 'versions') });
  }
  if (process.env.LOCALAPPDATA) {
    roots.push({ versionsDir: path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy', 'versions') });
    roots.push({ versionsDir: path.join(process.env.LOCALAPPDATA, 'WorkBuddy', 'versions') });
  }

  const relTuring = path.join('resources', 'app.asar.unpacked', 'native', 'turing-sdk', 'build', 'Release', 'turing_sdk.node');
  const candidates: Array<{ v: string; modulePath: string }> = [];
  for (const { versionsDir } of roots) {
    if (!fs.existsSync(versionsDir)) continue;
    try {
      for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const mp = path.join(versionsDir, entry.name, relTuring);
        if (fs.existsSync(mp)) candidates.push({ v: entry.name, modulePath: mp });
      }
    } catch {}
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const pa = a.v.split('.').map((x) => parseInt(x, 10) || 0);
    const pb = b.v.split('.').map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
    }
    return 0;
  });
  return { modulePath: candidates[0].modulePath, productVersion: prodFromVer(candidates[0].v) };
}

export async function startService(forceNew = false): Promise<EndpointInfo> {
  const mode = getSignerMode();
  fs.mkdirSync(STATE_DIR, { recursive: true });

  let exeToRun = process.execPath;
  let modulePath = '';
  let productVersion = '5.13.2';
  let cwd = process.cwd();

  if (mode === 'official') {
    let cur: RuntimeInfo | null = fs.existsSync(CURRENT_FILE)
      ? JSON.parse(fs.readFileSync(CURRENT_FILE, 'utf8'))
      : null;
    if (!cur || !fs.existsSync(cur.exe)) cur = await setupRuntime();
    exeToRun = cur.exe;
    modulePath = cur.turingModule;
    productVersion = cur.productVersion;
    cwd = cur.runtimeDir;
  } else {
    const found = findStandaloneTuring();
    if (found) {
      modulePath = found.modulePath;
      productVersion = found.productVersion;
      cwd = path.dirname(modulePath);
    } else {
      // 本机找不到现成原生模块时回退官方 zip 解包获取
      const cur = await setupRuntime();
      modulePath = cur.turingModule;
      productVersion = cur.productVersion;
      cwd = path.dirname(modulePath);
    }
  }

  if (!forceNew) {
    const running = await getRunningInfo();
    if (running && running.mode === mode && (mode === 'standalone' || running.productVersion === productVersion)) {
      return running;
    }
    if (running) await stopService();
  } else {
    const running = await getRunningInfo();
    if (running) await stopService();
  }
  fs.rmSync(ENDPOINT_FILE, { force: true });
  const logPath = path.join(STATE_DIR, 'host.log');
  const logFd = fs.openSync(logPath, 'a');
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_OPTIONS;
  if (mode === 'official') env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(
    exeToRun,
    [
      HOST_JS,
      '--endpoint-file', ENDPOINT_FILE,
      '--product-version', productVersion,
      '--cache-ttl-ms', String(Math.floor(4.5 * 60 * 1000)),
      '--turing-module', modulePath,
    ],
    {
      env,
      cwd,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
    },
  );
  child.unref();
  fs.closeSync(logFd);

  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    if (child.exitCode !== null) {
      throw new Error(`宿主进程提前退出 code=${child.exitCode}，日志见 ${logPath}`);
    }
    const info = await getRunningInfo(1000);
    if (info && info.mode === mode) {
      console.error(`[start] 服务已启动（${mode}）PID=${info.pid} 地址=http://127.0.0.1:${info.port} 版本=${info.productVersion}`);
      return info;
    }
    await sleep(300);
  }
  throw new Error(`等待服务就绪超时，日志见 ${logPath}`);
}

export async function stopService(): Promise<void> {
  const info = loadEndpoint();
  let stopped = false;
  if (info) {
    try {
      await callService(info, 'POST', '/shutdown', 5000);
      stopped = true;
    } catch {
      // 忽略网络异常，下面兜底强杀
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 3000) {
      if (!pidAliveAndOurs(info.pid)) break;
      await sleep(200);
    }
    if (pidAliveAndOurs(info.pid) && process.platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(info.pid), '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
    }
  }
  fs.rmSync(ENDPOINT_FILE, { force: true });
  console.error(stopped ? '[stop] 已停止导出服务' : '[stop] 没有正在运行的服务（已清理状态）');
}

export async function getToken(forceFresh = false): Promise<{ signature: string; meta: any }> {
  const info = await startService(false);
  const r = await callService(info, 'GET', '/sign' + (forceFresh ? '?fresh=1' : ''), 40000);
  if (!r?.ok) throw new Error(`签名接口错误: ${JSON.stringify(r)}`);
  return { signature: r.signature, meta: r };
}

export async function status(): Promise<void> {
  const desiredMode = getSignerMode();
  if (fs.existsSync(CURRENT_FILE)) {
    const cur: RuntimeInfo = JSON.parse(fs.readFileSync(CURRENT_FILE, 'utf8'));
    console.log(`运行环境版本: ${cur.version} (目录: ${cur.runtimeDir})`);
  } else {
    console.log('运行环境未初始化（official 模式执行 token 或 start 会自动 setup）');
  }
  const info = await getRunningInfo();
  console.log(`期望签名模式: ${desiredMode}`);
  if (!info) {
    console.log('导出服务: 未运行');
  } else {
    const h = await callService(info, 'GET', '/health', 5000);
    console.log(`导出服务: 运行中 模式=${h.mode || info.mode || 'unknown'} PID=${info.pid} 地址=http://127.0.0.1:${info.port} Node=${h.nodeVersion || ''} 缓存票年龄=${h.cacheAgeMs}ms`);
  }
}


export { buildHeaders, uuidV7Hex } from './headers';
export type { HeaderOptions } from './headers';
export { getClientProfile, getCliUserAgent, getElectronUserAgent } from './profile';
export type { ClientProfile } from './profile';
export { httpsFetch } from './transport';
export { resolveConversation } from './conversation';
export type { ResolvedConversation } from './conversation';
export {
  loadSession,
  listSessions,
  saveSession,
  deleteSession,
  toPublicAccount,
  createLoginTask,
  getLoginTask,
  loginInteractive,
  importDesktopSession,
  refreshSession,
  setAutoRefresh,
} from './session';
export type { StoredSession, PublicAccountInfo, LoginTask } from './session';
export {
  listModels,
  getQuota,
  getCheckinStatus,
  dailyCheckin,
  keepAlive,
  chatUpstream,
} from './account';
export { startGateway, aggregateSseToChatCompletion, GATEWAY_ENDPOINT_FILE } from './gateway';
