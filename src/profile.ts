// 动态客户端版本画像：跟随已解包的官方运行时读取真实版本，避免版本号硬编码过期。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface ClientProfile {
  productVersion: string;
  cliVersion: string;
  runtimeVersion: string;
  electronVersion: string;
  chromeVersion: string;
  sourceVersion: string;
}

const FALLBACK: ClientProfile = {
  productVersion: '5.13.2',
  cliVersion: '2.185.0',
  runtimeVersion: 'v22.21.1',
  electronVersion: '37.10.3',
  chromeVersion: '138.0.7204.251',
  sourceVersion: 'fallback',
};

function resolveRoot(): string {
  return path.resolve(__dirname, '..');
}

function loadProfileCachePath(): string {
  return path.join(resolveRoot(), 'state', 'client-profile.json');
}

let memCache: { sourceVersion: string; profile: ClientProfile } | null = null;

export function getClientProfile(): ClientProfile {
  const root = resolveRoot();
  const currentFile = path.join(root, 'runtime', 'current.json');
  let cur: any = null;
  try { cur = JSON.parse(fs.readFileSync(currentFile, 'utf8')); } catch {}

  const sourceVersion = cur?.version && cur?.exe ? `${cur.version}|${cur.exe}` : 'no-runtime';
  if (memCache && memCache.sourceVersion === sourceVersion) return memCache.profile;

  if (sourceVersion === 'no-runtime') {
    memCache = { sourceVersion, profile: { ...FALLBACK } };
    return FALLBACK;
  }

  const cacheFile = loadProfileCachePath();
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (cached?.profile?.sourceVersion === sourceVersion) {
      memCache = { sourceVersion, profile: cached.profile };
      return cached.profile;
    }
  } catch {}

  const profile: ClientProfile = {
    ...FALLBACK,
    productVersion: cur.productVersion || FALLBACK.productVersion,
    sourceVersion,
  };

  try {
    const cliPkgPath = path.join(cur.runtimeDir, 'resources', 'app.asar.unpacked', 'cli', 'package.json');
    const cliPkg = JSON.parse(fs.readFileSync(cliPkgPath, 'utf8'));
    if (typeof cliPkg?.version === 'string' && cliPkg.version && cliPkg.version !== '0.0.0') {
      profile.cliVersion = cliPkg.version;
    }
  } catch {}

  try {
    const out = execFileSync(
      cur.exe,
      ['-e', 'process.stdout.write(JSON.stringify({node:process.version,electron:process.versions.electron,chrome:process.versions.chrome}))'],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
        timeout: 20_000,
        windowsHide: true,
      },
    );
    const v = JSON.parse(out.trim());
    if (v.node) profile.runtimeVersion = String(v.node);
    if (v.electron) profile.electronVersion = String(v.electron);
    if (v.chrome) profile.chromeVersion = String(v.chrome);
  } catch {}

  memCache = { sourceVersion, profile };
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ profile }, null, 2), 'utf8');
  } catch {}

  return profile;
}

export function getCliUserAgent(p?: ClientProfile): string {
  const prof = p || getClientProfile();
  return `WorkBuddy/${prof.productVersion} WorkBuddy/${prof.productVersion} CLI/${prof.cliVersion}`;
}

export function getElectronUserAgent(p?: ClientProfile): string {
  const prof = p || getClientProfile();
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/${prof.productVersion} Chrome/${prof.chromeVersion} Electron/${prof.electronVersion} Safari/537.36`;
}
