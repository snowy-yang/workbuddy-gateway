"use strict";
// 核心库：自动查询/下载官方最新 zip、用 7z 解压、管理服务启停与签名获取。
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.HOST_JS = exports.CURRENT_FILE = exports.ENDPOINT_FILE = exports.STATE_DIR = exports.DOWNLOAD_DIR = exports.RUNTIME_ROOT = exports.ROOT = void 0;
exports.fetchLatestMeta = fetchLatestMeta;
exports.extractZipWith7z = extractZipWith7z;
exports.setupRuntime = setupRuntime;
exports.callService = callService;
exports.startService = startService;
exports.stopService = stopService;
exports.getToken = getToken;
exports.status = status;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const node_child_process_1 = require("node:child_process");
const node_stream_1 = require("node:stream");
const promises_1 = require("node:stream/promises");
const _7zip_bin_1 = require("7zip-bin");
exports.ROOT = path.resolve(__dirname, '..');
exports.RUNTIME_ROOT = path.join(exports.ROOT, 'runtime');
exports.DOWNLOAD_DIR = path.join(exports.ROOT, 'downloads');
exports.STATE_DIR = path.join(exports.ROOT, 'state');
exports.ENDPOINT_FILE = path.join(exports.STATE_DIR, 'endpoint.json');
exports.CURRENT_FILE = path.join(exports.RUNTIME_ROOT, 'current.json');
exports.HOST_JS = path.join(__dirname, 'host.js');
const UPDATE_API = 'https://www.workbuddy.cn/v2/update?platform=workbuddy-win32-x64-user';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchLatestMeta() {
    const res = await fetch(UPDATE_API, { signal: AbortSignal.timeout(30000) });
    if (!res.ok)
        throw new Error(`查询最新版本失败 HTTP ${res.status}`);
    const j = await res.json();
    const url = j.url || j.data?.url;
    const version = j.version || j.data?.version;
    if (!url || !version)
        throw new Error(`下载接口字段异常: ${JSON.stringify(j).slice(0, 200)}`);
    return { version, url };
}
async function headSize(url) {
    try {
        const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30000) });
        if (!res.ok)
            return null;
        const len = res.headers.get('content-length');
        return len ? Number(len) : null;
    }
    catch {
        return null;
    }
}
async function downloadZip(zipUrl, dst) {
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
    if (!res.ok || !res.body)
        throw new Error(`下载 zip 失败 HTTP ${res.status}`);
    await (0, promises_1.pipeline)(node_stream_1.Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    const size = fs.statSync(tmp).size;
    if (expected && size !== expected) {
        fs.rmSync(tmp, { force: true });
        throw new Error(`下载大小不匹配 ${size} != ${expected}`);
    }
    fs.renameSync(tmp, dst);
    console.error(`[setup] 下载完成 ${(size / 1048576).toFixed(0)} MB，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return dst;
}
function findFileUpwardsLimited(root, fileName) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const full = path.join(root, entry.name);
        if (entry.isFile() && entry.name === fileName)
            return full;
        if (entry.isDirectory()) {
            const found = findFileUpwardsLimited(full, fileName);
            if (found)
                return found;
        }
    }
    return null;
}
async function extractZipWith7z(zipPath, destDir) {
    const tmpDir = path.join(path.dirname(destDir), '.tmp-' + path.basename(destDir));
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    console.error('[setup] 使用 7z 完整解压 zip ...');
    (0, node_child_process_1.execFileSync)(_7zip_bin_1.path7za, ['x', zipPath, `-o${tmpDir}`, '-y'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15 * 60 * 1000,
        windowsHide: true,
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
    if (!fs.existsSync(turingModule))
        throw new Error(`解压后缺少 Turing 模块: ${turingModule}`);
    return exe;
}
async function setupRuntime(force = false) {
    const meta = await fetchLatestMeta();
    const productVersion = meta.version.split('.').slice(0, 3).join('.');
    const zipUrl = meta.url.endsWith('.exe') ? meta.url.slice(0, -4) + '.zip' : meta.url;
    if (!zipUrl.endsWith('.zip'))
        throw new Error(`官方接口未提供 zip 归档: ${meta.url}`);
    if (!force && fs.existsSync(exports.CURRENT_FILE)) {
        const cur = JSON.parse(fs.readFileSync(exports.CURRENT_FILE, 'utf8'));
        if (cur.version === meta.version && fs.existsSync(cur.exe) && fs.existsSync(cur.turingModule)) {
            console.error(`[setup] 已是最新版本 ${cur.version}，无需重新下载。`);
            return cur;
        }
    }
    fs.mkdirSync(exports.RUNTIME_ROOT, { recursive: true });
    const zipPath = await downloadZip(zipUrl, path.join(exports.DOWNLOAD_DIR, `WorkBuddy-${meta.version}.zip`));
    const destDir = path.join(exports.RUNTIME_ROOT, meta.version);
    const exe = await extractZipWith7z(zipPath, destDir);
    const runtimeDir = path.dirname(exe);
    const cur = {
        version: meta.version,
        productVersion,
        runtimeDir,
        exe,
        turingModule: path.join(runtimeDir, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk', 'build', 'Release', 'turing_sdk.node'),
        zipUrl,
        setupAt: Math.floor(Date.now() / 1000),
    };
    fs.writeFileSync(exports.CURRENT_FILE, JSON.stringify(cur, null, 2), 'utf8');
    console.error(`[setup] 就绪: 版本 ${meta.version} -> ${runtimeDir}`);
    for (const entry of fs.readdirSync(exports.RUNTIME_ROOT, { withFileTypes: true })) {
        if (entry.isDirectory() && path.join(exports.RUNTIME_ROOT, entry.name) !== destDir) {
            try {
                fs.rmSync(path.join(exports.RUNTIME_ROOT, entry.name), { recursive: true, force: true });
            }
            catch {
                // 目录被占用时忽略
            }
        }
    }
    return cur;
}
function pidAliveAndOurs(pid) {
    if (pid <= 0 || process.platform !== 'win32')
        return false;
    try {
        const out = (0, node_child_process_1.execFileSync)('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
            encoding: 'utf8',
            windowsHide: true,
        });
        return out.toLowerCase().includes('workbuddy-app.exe');
    }
    catch {
        return false;
    }
}
function loadEndpoint() {
    if (!fs.existsSync(exports.ENDPOINT_FILE))
        return null;
    try {
        const info = JSON.parse(fs.readFileSync(exports.ENDPOINT_FILE, 'utf8'));
        return info?.port && info?.token ? info : null;
    }
    catch {
        return null;
    }
}
async function callService(info, method, apiPath, timeoutMs = 30000) {
    const res = await fetch(`http://127.0.0.1:${info.port}${apiPath}`, {
        method,
        headers: { Authorization: `Bearer ${info.token}` },
        signal: AbortSignal.timeout(timeoutMs),
    });
    return res.json();
}
async function getRunningInfo(timeoutMs = 2000) {
    const info = loadEndpoint();
    if (!info || !pidAliveAndOurs(info.pid))
        return null;
    try {
        const h = await callService(info, 'GET', '/health', timeoutMs);
        return h?.ok ? info : null;
    }
    catch {
        return null;
    }
}
async function startService(forceNew = false) {
    let cur = fs.existsSync(exports.CURRENT_FILE)
        ? JSON.parse(fs.readFileSync(exports.CURRENT_FILE, 'utf8'))
        : null;
    if (!cur || !fs.existsSync(cur.exe))
        cur = await setupRuntime();
    fs.mkdirSync(exports.STATE_DIR, { recursive: true });
    if (!forceNew) {
        const running = await getRunningInfo();
        if (running && running.productVersion === cur.productVersion)
            return running;
        if (running)
            await stopService();
    }
    fs.rmSync(exports.ENDPOINT_FILE, { force: true });
    const logPath = path.join(exports.STATE_DIR, 'host.log');
    const logFd = fs.openSync(logPath, 'a');
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS;
    const child = (0, node_child_process_1.spawn)(cur.exe, [exports.HOST_JS, '--endpoint-file', exports.ENDPOINT_FILE, '--product-version', cur.productVersion, '--cache-ttl-ms', String(Math.floor(4.5 * 60 * 1000))], {
        env,
        cwd: cur.runtimeDir,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
    });
    child.unref();
    fs.closeSync(logFd);
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
        if (child.exitCode !== null) {
            throw new Error(`宿主进程提前退出 code=${child.exitCode}，日志见 ${logPath}`);
        }
        const info = await getRunningInfo(1000);
        if (info) {
            console.error(`[start] 服务已启动 PID=${info.pid} 地址=http://127.0.0.1:${info.port} 版本=${info.productVersion}`);
            return info;
        }
        await sleep(300);
    }
    throw new Error(`等待服务就绪超时，日志见 ${logPath}`);
}
async function stopService() {
    const info = loadEndpoint();
    let stopped = false;
    if (info) {
        try {
            await callService(info, 'POST', '/shutdown', 5000);
            stopped = true;
        }
        catch {
            // 忽略网络异常，下面兜底强杀
        }
        const t0 = Date.now();
        while (Date.now() - t0 < 3000) {
            if (!pidAliveAndOurs(info.pid))
                break;
            await sleep(200);
        }
        if (pidAliveAndOurs(info.pid) && process.platform === 'win32') {
            try {
                (0, node_child_process_1.execFileSync)('taskkill', ['/PID', String(info.pid), '/F'], { stdio: 'ignore', windowsHide: true });
            }
            catch { }
        }
    }
    fs.rmSync(exports.ENDPOINT_FILE, { force: true });
    console.error(stopped ? '[stop] 已停止导出服务' : '[stop] 没有正在运行的服务（已清理状态）');
}
async function getToken(forceFresh = false) {
    const info = await startService(false);
    const r = await callService(info, 'GET', '/sign' + (forceFresh ? '?fresh=1' : ''), 40000);
    if (!r?.ok)
        throw new Error(`签名接口错误: ${JSON.stringify(r)}`);
    return { signature: r.signature, meta: r };
}
async function status() {
    if (fs.existsSync(exports.CURRENT_FILE)) {
        const cur = JSON.parse(fs.readFileSync(exports.CURRENT_FILE, 'utf8'));
        console.log(`运行环境版本: ${cur.version} (目录: ${cur.runtimeDir})`);
    }
    else {
        console.log('运行环境未初始化（执行 token 或 start 会自动 setup）');
    }
    const info = await getRunningInfo();
    if (!info) {
        console.log('导出服务: 未运行');
    }
    else {
        const h = await callService(info, 'GET', '/health', 5000);
        console.log(`导出服务: 运行中 PID=${info.pid} 地址=http://127.0.0.1:${info.port} 缓存票年龄=${h.cacheAgeMs}ms`);
    }
}
