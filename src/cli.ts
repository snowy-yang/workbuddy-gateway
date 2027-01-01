#!/usr/bin/env node
// workbuddy-gateway 命令行入口（纯编译后 JS 运行，无需 ts-node）。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setupRuntime, startService, stopService, getToken, status, STATE_DIR, DATA_DIR } from './core';
import {
  loadSession,
  listSessions,
  toPublicAccount,
  loginInteractive,
  importDesktopSession,
  refreshSession,
} from './session';
import { getQuota, listModels, getCheckinStatus, dailyCheckin, keepAlive } from './account';
import { startGateway, GATEWAY_ENDPOINT_FILE, GATEWAY_CLIENT_FILE } from './gateway';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

async function callGateway(endpointFile: string, method: string, apiPath: string, body?: unknown): Promise<any> {
  const info = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
  const res = await fetch(`${info.endpoint}${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${info.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  return res.json();
}

async function gatewayRunning(): Promise<boolean> {
  if (!fs.existsSync(GATEWAY_ENDPOINT_FILE)) return false;
  try {
    const h = await callGateway(GATEWAY_ENDPOINT_FILE, 'GET', '/health');
    return h?.ok === true;
  } catch {
    return false;
  }
}

function resolveCliUids(argv: string[]): string[] {
  const allSessions = listSessions();
  if (allSessions.length === 0) throw new Error('还没有任何账号会话。请先运行 login 或 import。');
  if (argv.includes('--all')) return allSessions.map((s) => s.uid);
  const specific = flagValue(argv, '--uid');
  if (specific) {
    if (!allSessions.some((s) => s.uid === specific)) throw new Error(`账号不存在: ${specific}`);
    return [specific];
  }
  return [allSessions[0].uid];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : '';

  switch (cmd) {
    // ---------- 签名导出 ----------
    case 'setup':
      await setupRuntime(flags.has('--force'));
      break;
    case 'start':
      await startService(true);
      break;
    case 'token': {
      const { signature, meta } = await getToken(flags.has('--fresh'));
      if (flags.has('--json')) console.log(JSON.stringify(meta, null, 2));
      else console.log(signature);
      break;
    }
    case 'stop':
      await stopService();
      break;
    case 'status':
      await status();
      break;

    // ---------- 登录态管理 ----------
    case 'login': {
      const s = await loginInteractive({ openBrowser: !flags.has('--no-open') });
      console.log(JSON.stringify(toPublicAccount(s), null, 2));
      break;
    }
    case 'import': {
      const s = await importDesktopSession();
      console.log(JSON.stringify({ account: toPublicAccount(s), note: '默认 autoRefresh=false，不会自动刷新共享 refreshToken，保护桌面端登录态' }, null, 2));
      break;
    }
    case 'accounts':
      console.log(JSON.stringify(listSessions().map((s) => ({ ...toPublicAccount(s), keepAlive: keepAlive.getConfig(s.uid) })), null, 2));
      break;
    case 'refresh': {
      const uids = resolveCliUids(argv);
      for (const uid of uids) {
        const s = loadSession(uid)!;
        if (!s.autoRefresh && !flags.has('--allow-shared')) {
          console.error(`拒绝刷新账号 ${uid}：这是桌面导入会话（autoRefresh=false），强刷会轮换共享 RT。确需手动刷可加 --allow-shared，或使用 login 独立登录。`);
          process.exitCode = 2;
          continue;
        }
        const next = await refreshSession(uid, { force: flags.has('--force') });
        console.log(JSON.stringify(toPublicAccount(next), null, 2));
      }
      break;
    }

    // ---------- 签到 / 积分 / 模型 ----------
    case 'checkin': {
      const uids = resolveCliUids(argv);
      const out: any[] = [];
      for (const uid of uids) {
        const statusBefore = await getCheckinStatus(uid);
        if (flags.has('--status-only')) {
          out.push({ uid, checkin: statusBefore });
        } else {
          const result = await dailyCheckin(uid);
          out.push({ uid, beforeTodayCheckedIn: statusBefore.todayCheckedIn, result });
        }
        if (uids.length > 1) await sleep(1500);
      }
      console.log(JSON.stringify(uids.length === 1 && !flags.has('--status-only') ? out[0].result : out, null, 2));
      break;
    }
    case 'quota': {
      for (const uid of resolveCliUids(argv)) {
        console.log(JSON.stringify({ uid, quota: await getQuota(uid) }, null, 2));
        await sleep(800);
      }
      break;
    }
    case 'models': {
      const uid = resolveCliUids(argv)[0];
      console.log(JSON.stringify(await listModels(uid), null, 2));
      break;
    }

    // ---------- 保活配置 ----------
    case 'keepalive': {
      const action = argv[1];
      if (action !== 'on' && action !== 'off') throw new Error('用法: keepalive on|off [--uid <uid>] [--hour 9] [--no-checkin] [--no-heartbeat]');
      const uids = resolveCliUids(argv);
      for (const uid of uids) {
        const patch: any = { enabled: action === 'on' };
        if (flags.has('--hour')) patch.checkinHour = Number(flagValue(argv, '--hour'));
        if (flags.has('--no-checkin')) patch.autoCheckin = false;
        if (flags.has('--no-heartbeat')) patch.heartbeat = false;
        if (flags.has('--checkin')) patch.autoCheckin = true;
        const cfg = keepAlive.updateConfig(uid, patch);
        if (await gatewayRunning()) {
          await callGateway(GATEWAY_ENDPOINT_FILE, 'POST', `/accounts/${uid}/keepalive`, cfg).catch(() => null);
        }
        console.log(JSON.stringify({ uid, keepAlive: cfg, syncedToRunningGateway: await gatewayRunning() }));
      }
      break;
    }

    // ---------- 网关 HTTP 服务 ----------
    case 'serve':
      await startGateway();
      console.error('[gateway] 前台网关已启动，Ctrl+C 退出');
      break;

    case 'gateway-start': {
      if (await gatewayRunning()) {
        const info = JSON.parse(fs.readFileSync(GATEWAY_ENDPOINT_FILE, 'utf8'));
        console.log(`网关已在运行: http://127.0.0.1:${info.port} (PID=${info.pid})`);
        return;
      }
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.rmSync(GATEWAY_ENDPOINT_FILE, { force: true });
      if (flags.has('--rotate-token')) fs.rmSync(GATEWAY_CLIENT_FILE, { force: true });
      const logPath = path.join(STATE_DIR, 'gateway.log');
      const logFd = fs.openSync(logPath, 'a');
      const child = spawn(process.execPath, [path.join(__dirname, 'gateway.js')], {
        cwd: DATA_DIR,
        env: { ...process.env },
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
      });
      child.unref();
      fs.closeSync(logFd);

      const t0 = Date.now();
      while (Date.now() - t0 < 25_000) {
        if (await gatewayRunning()) {
          const info = JSON.parse(fs.readFileSync(GATEWAY_ENDPOINT_FILE, 'utf8'));
          console.log(`网关已启动: http://127.0.0.1:${info.port} (PID=${info.pid})`);
          return;
        }
        await sleep(300);
      }
      throw new Error(`网关启动超时，日志见 ${logPath}`);
    }

    case 'gateway-stop': {
      if (await gatewayRunning()) {
        await callGateway(GATEWAY_ENDPOINT_FILE, 'POST', '/admin/shutdown').catch(() => null);
        await sleep(1000);
      }
      if (fs.existsSync(GATEWAY_ENDPOINT_FILE)) {
        const info = JSON.parse(fs.readFileSync(GATEWAY_ENDPOINT_FILE, 'utf8'));
        try {
          const tl = execFileSync('tasklist', ['/FI', `PID eq ${info.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
          if (tl.toLowerCase().includes('node.exe')) {
            execFileSync('taskkill', ['/PID', String(info.pid), '/F'], { stdio: 'ignore', windowsHide: true });
          }
        } catch {}
      }
      fs.rmSync(GATEWAY_ENDPOINT_FILE, { force: true });
      console.log('网关已停止');
      break;
    }

    case 'gateway-status':
      await status();
      if (await gatewayRunning()) {
        const info = JSON.parse(fs.readFileSync(GATEWAY_ENDPOINT_FILE, 'utf8'));
        const accs = await callGateway(GATEWAY_ENDPOINT_FILE, 'GET', '/accounts').catch(() => null);
        console.log(`统一网关: 运行中 PID=${info.pid} 地址=http://127.0.0.1:${info.port} 账号数=${accs?.accounts?.length ?? '?'}`);
      } else {
        console.log('统一网关: 未运行（可用 gateway-start 启动）');
      }
      break;

    default:
      console.log(`workbuddy-gateway - WorkBuddy 网关（签名导出 / 登录态 / 签到保活 / OpenAI 兼容接口）

【签名导出】
  setup [--force]          下载最新官方 zip 并 7z 解包（默认选择性；WB_SIGNER_FULL_EXTRACT=1 全量；解包后自动删 zip）
  start | stop | status    启停签名服务 / 查看签名模式与运行状态（WB_SIGNER_MODE=official|standalone）
  token [--fresh|--json]   输出一个 x-device-token 签名

【账号登录与保活】
  login [--no-open]        浏览器 SSO 登录网关独立会话（自动刷新 RT，推荐多开独立使用）
  import                   导入当前桌面 WorkBuddy 登录态（默认 autoRefresh=false 保护桌面登录）
  accounts                 查看已保存账号（不含明文 token）
  refresh [--uid U]        手动刷新 accessToken（导入会话需 --allow-shared 确认）
  checkin [--uid U|--all] [--status-only]   查询或执行每日签到
  quota | models [--uid U] 查询积分 / 模型列表
  keepalive on|off [--uid U] [--hour 9] [--no-checkin] [--no-heartbeat]   开关定时保活

【统一 HTTP 网关】
  serve                    前台运行网关（适合 Docker/调试）
  gateway-start [--rotate-token] | gateway-stop | gateway-status   后台启停与状态查看（端口与口令跨重启保持）
  网关接口：/sign、/accounts/*、/v1/models、/v1/chat/completions（均走 127.0.0.1 + Bearer 口令）`);
  }
}

main().catch((e) => {
  console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
