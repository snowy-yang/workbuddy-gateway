// 代码包根目录与用户数据目录分离：包可随时删旧换新升级，登录态/密钥/保活配置不随包目录丢失。

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const PKG_ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.resolve(
  process.env.WB_GATEWAY_DATA_DIR && process.env.WB_GATEWAY_DATA_DIR.trim()
    ? process.env.WB_GATEWAY_DATA_DIR.trim()
    : path.join(os.homedir(), '.workbuddy-gateway'),
);
export const STATE_DIR = path.join(DATA_DIR, 'state');
export const RUNTIME_ROOT = path.join(DATA_DIR, 'runtime');
export const DOWNLOAD_DIR = path.join(DATA_DIR, 'downloads');

function copyThenRemove(src: string, dst: string): void {
  fs.cpSync(src, dst, { recursive: true, errorOnExist: true, force: false });
  fs.rmSync(src, { recursive: true, force: true });
}

function movePathNoOverwrite(src: string, dst: string): boolean {
  if (fs.existsSync(dst)) return false;
  try {
    fs.renameSync(src, dst);
    return true;
  } catch {
    copyThenRemove(src, dst);
    return true;
  }
}

function migrateLegacySubdir(name: string): void {
  const src = path.join(PKG_ROOT, name);
  const dst = path.join(DATA_DIR, name);
  if (src === dst || !fs.existsSync(src)) return;
  try {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      movePathNoOverwrite(path.join(src, entry), path.join(dst, entry));
    }
    // 清掉已搬空的目录；若仍有目标已存在而留下的同名文件则保留原目录并提示，绝不强删
    if (fs.readdirSync(src).length === 0) {
      fs.rmdirSync(src);
    } else {
      process.stderr.write(`[migrate] 部分旧文件因目标已存在而保留在 ${src}，请手动核对后清理\n`);
    }
  } catch (e) {
    process.stderr.write(`[migrate] 迁移旧 ${name}/ 时出错（原文件保留）: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

function findFileNamed(root: string, name: string): string | null {
  if (!fs.existsSync(root)) return null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === name.toLowerCase()) return full;
    if (entry.isDirectory()) {
      const found = findFileNamed(full, name);
      if (found) return found;
    }
  }
  return null;
}

function rebindCurrentAfterRuntimeMove(): void {
  const curFile = path.join(RUNTIME_ROOT, 'current.json');
  if (!fs.existsSync(curFile)) return;
  try {
    const cur = JSON.parse(fs.readFileSync(curFile, 'utf8'));
    if (cur.exe && fs.existsSync(cur.exe)) return;
    const exe = findFileNamed(RUNTIME_ROOT, 'WorkBuddy-app.exe');
    if (!exe) return;
    const runtimeDir = path.dirname(exe);
    const next = {
      ...cur,
      runtimeDir,
      exe,
      turingModule: path.join(runtimeDir, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk', 'build', 'Release', 'turing_sdk.node'),
    };
    fs.writeFileSync(curFile, JSON.stringify(next, null, 2), 'utf8');
  } catch {}
}

let migrated = false;
export function migrateLegacyData(): void {
  if (migrated) return;
  migrated = true;
  if (process.env.WB_GATEWAY_DISABLE_MIGRATION === '1') return;
  const hadLegacy = fs.existsSync(path.join(PKG_ROOT, 'state')) || fs.existsSync(path.join(PKG_ROOT, 'runtime'));
  migrateLegacySubdir('state');
  migrateLegacySubdir('runtime');
  migrateLegacySubdir('downloads');
  if (hadLegacy) {
    rebindCurrentAfterRuntimeMove();
    // 清理指向旧绝对路径或旧已停进程的缓存文件，让其按新数据目录重新生成
    for (const name of ['client-profile.json', 'endpoint.json']) {
      try { fs.rmSync(path.join(STATE_DIR, name), { force: true }); } catch {}
    }
  }
}

migrateLegacyData();
