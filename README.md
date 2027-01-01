# workbuddy-gateway

基于 WorkBuddy 官方签名模块（`turing_sdk.node`）与官方协议实现的本地网关，提供：

- **真实签名导出（`x-device-token`）**：独立进程加载官方 SDK 出票，不弹桌面窗口、不跑虚拟机、零注入。
- **登录态管理**：浏览器 SSO 独立登录、桌面登录态安全导入、AES-256-GCM 本地加密落盘、单飞 + 冷却刷新 token。
- **签到与保活**：每日签到查询/领取（兼容 HTTP 400 业务拒绝码）、在线会话心跳（按服务端 `next_heartbeat_seconds` 自适应间隔）、定时自动签到（账号错峰分钟）。
- **OpenAI 兼容接口**：`/v1/chat/completions`（SSE 流式透传 + 非流式聚合，支持 tools）、`/v1/models`，内部自动补齐全套官方请求头与真实设备签名。
- **上游请求栈对齐**：普通业务 REST 走 `node:https`（不带 undici 的 `sec-fetch-mode` 等默认头），自动解压 gzip/br/deflate 响应，拿不到有效 Turing 票时拒绝发裸请求。
- **模型请求由官方进程发出**：`chat` 对话流量经本地宿主 `/upstream` 路由，由官方 `WorkBuddy-app.exe`（`ELECTRON_RUN_AS_NODE=1`，内嵌 Node `v22.21.1` + 官方 `https` 栈）直接发往 `www.workbuddy.cn`，SSE 流式管道回传；`x-device-token` 在宿主进程内原生调 `turing_sdk.node` 现取并注入（不是自动带，而是同进程原生调 SDK），`x-stainless-runtime-version` 强制对齐进程真实 `process.version`。宿主 `/upstream` 仅允许官方 `*.workbuddy.cn` HTTPS 目标，且需本地随机口令鉴权。
- **请求头画像与版本跟随**：客户端版本、CLI 版本、Electron/Chrome/Node 版本自动读取已解包官方运行时（不用硬编码版本号）；`buildHeaders` 支持 `chat`（官方 44 头同序）、`rest`（CLI 头）、`billing`（`axios/1.16.1` 头）、`checkin`（Electron UA 头）四种画像。
- **多轮会话连续性**：对 OpenAI 多轮请求按“非 system 消息前缀哈希链”识别同一对话（跳过每轮易变的系统提示词），保持 `x-conversation-id` 跨轮不变；同一轮工具循环复用 `x-conversation-request-id`，新用户提问更换，`x-conversation-message-id` 每次调用更新。也可显式传请求头 `X-Conversation-Id: <uuid>` 固定会话。

## 环境要求

- Windows x64
- Node.js ≥ 20（及 npm）

## 安装与构建

从源码构建（`dist/` 不提交进 git）：

```bash
git clone https://github.com/snowy-yang/workbuddy-gateway.git
cd workbuddy-gateway
npm ci
npm run build
```

或者直接安装 GitHub Releases 的预编译包（包含编译好的 `dist/`，**无需安装 TypeScript**）：

```bash
npm install -g workbuddy-gateway-<版本号>.tgz
# 全局可用 workbuddy-gateway 命令（或 wb-signer 别名）
workbuddy-gateway --help
```

解压预编译包本地使用也可以：解压后执行 `npm install --omit=dev`，然后 `node dist/cli.js <命令>`。

## 快速开始

### 1. 准备账号登录态（二选一）

```bash
# 方式 A：网关独立浏览器登录（推荐长期使用：独立会话，网关自己刷新 token，不与桌面互相影响）
node dist/cli.js login
# 自动打开浏览器授权链接；如无浏览器环境用 node dist/cli.js login --no-open 手动复制链接

# 方式 B：导入当前官方桌面 WorkBuddy 已登录的会话（免扫码立即可用）
node dist/cli.js import
# 安全保护：import 的会话默认 autoRefresh=false（防止和桌面端同时刷同一个 refreshToken 导致互踩吊销）。
# 它只适合直接用当前 accessToken 调用；accessToken 有效期约 28 天。
```

### 2. 签到、积分与保活

```bash
node dist/cli.js accounts                  # 查看已保存账号（不输出任何明文 token）
node dist/cli.js checkin --status-only     # 查询今天是否已签到（对齐官方 today_checked_in）
node dist/cli.js checkin                   # 执行每日签到领取积分（已签到自动识别为 already_claimed，不报错）
node dist/cli.js checkin --all             # 所有账号轮流签到（自动间隔限流）
node dist/cli.js quota                     # 查询剩余积分
node dist/cli.js models                    # 查询可用模型列表

# 开启后台保活（默认开启在线心跳，可加 --checkin 开启每日自动签到，--hour 指定小时）
node dist/cli.js keepalive on --checkin --hour 9
```

签到业务码处理：对齐服务端真实响应——`0` 领取成功、`1001`/`10001` 今天已签到、`1002` 不符合资格、`1003` 活动已结束（已签到时服务端会返回 HTTP 400 + `code:10001`，网关会正常解析为 `already_claimed`）。

### 3. 签名导出服务（供票）

签名服务会在需要时自动拉起，也可以手动管理：

```bash
node dist/cli.js start      # 启动官方签名宿主（预热首票）
node dist/cli.js token      # 输出一个纯 x-device-token 签名（stdout 纯字符串）
node dist/cli.js token --fresh  # 强制新出一张
node dist/cli.js stop       # 停止签名宿主
node dist/cli.js status     # 查看状态
```

环境变量 `WB_SIGNER_FULL_EXTRACT` 控制 zip 解包方式：
- 默认（不设）：**选择性解包**（7z 只抽必需文件，约 264MB）；
- `1` 或 `true`：**全量解包**（约 1.4GB）。
- 解包成功后**自动删除下载的 zip**；切换模式会自动重解压并重启签名服务。

PowerShell 切全量示例：`$env:WB_SIGNER_FULL_EXTRACT="1"; node dist/cli.js setup --force`

#### 签名宿主模式：`WB_SIGNER_MODE`（`official` 默认 / `standalone` 极简）

两种模式共用同一个宿主 HTTP 接口（`/sign`、`/token`、`/health`、`/upstream`），切换模式时启动新宿主会自动停掉旧宿主：

- **`official`（默认）**：用官方 `WorkBuddy-app.exe`（`ELECTRON_RUN_AS_NODE=1`，内嵌 Node `v22.21.1` + Electron BoringSSL）启动签名宿主。聊天 `/v1/chat/completions` 的上游请求也由该官方进程发出，宿主内原生调 `turing_sdk.node` 填 `x-device-token`，TLS 栈与 `x-stainless-runtime-version` 与官方完全一致。
- **`standalone`（极简轻量）**：用普通 `node.exe` 直接通过 N-API 加载 `turing_sdk.node`（无需拉起 Electron 二进制进程，宿主常驻内存约 60~70MB）。
  - 原生模块查找顺序：环境变量 `WB_TURING_MODULE` 指定路径 → 已解包 `runtime/current.json` 中的 `turingModule` → 本机已安装官方桌面版目录（如 `C:\Program Files\WorkBuddy\versions\<版本>\...` 自动挑最新版）→ 都没有则自动下载官方 zip 解包。
  - 适合只想出签名、或不需要下载 264MB 解包目录（本机已装桌面版时）的轻量场景。standalone 下 `/upstream` 由普通 Node `https` 发出（TLS 栈为系统 Node，但 `x-stainless-runtime-version` 仍保留官方画像版本号）。
  - **注意**：网关内部也会按 `WB_SIGNER_MODE` 对齐宿主模式，所以用 `gateway-start` / `serve` 启动网关时请带同一个环境变量（PowerShell 示例）：

```powershell
# 在已装桌面版的前提下，纯极简模式启动宿主与网关（不下载解包）
$env:WB_SIGNER_MODE="standalone"
node dist/cli.js start
node dist/cli.js gateway-start
node dist/cli.js status     # 查看当前宿主模式、PID、Node 版本

# 指定桌面版原生模块路径（可选，路径含空格也可）
$env:WB_TURING_MODULE="C:\Program Files\WorkBuddy\versions\5.13.2\resources\app.asar.unpacked\native\turing-sdk\build\Release\turing_sdk.node"
```

  - 切回默认官方模式：清掉环境变量（`Remove-Item Env:WB_SIGNER_MODE`）后执行 `node dist/cli.js start`（如网关开着也请不带该变量重启网关）。

### 4. 启动统一网关服务（对外提供本地 HTTP API）

```bash
node dist/cli.js gateway-start    # 后台常驻启动（随机 127.0.0.1 端口 + 随机口令）
node dist/cli.js gateway-status   # 查看网关与签名服务状态
node dist/cli.js gateway-stop     # 停止网关
# 或前台运行（适合调试 / Docker）：
node dist/cli.js serve
```

网关监听信息写在 `state/gateway.json`（含 `port` 与本地口令 `token`，文件权限收紧，**勿外发**）。所有接口要求 `Authorization: Bearer <token>`，拒绝网页 `Origin` 与非本机 Host。

## 网关 HTTP 接口一览

| 接口 | 说明 |
|---|---|
| `GET /health` | 网关健康检查 |
| `GET /sign`（或 `/token`） | 输出签名 `{ ok, signature, cached }`（`?fresh=1` 强制新票） |
| `POST /accounts/login` | 发起 SSO 登录，返回 `{ loginId, authUrl }`（body `{"openBrowser":true}` 自动开浏览器） |
| `GET /accounts/login/:loginId` | 查询登录进度（`pending` / `done` / `error`） |
| `POST /accounts/import` | 导入桌面 WorkBuddy 登录态 |
| `GET /accounts` | 列出已保存账号元数据与保活配置（不含 token） |
| `POST /accounts/:uid/refresh` | 手动刷新 token（导入共享会话有保护确认） |
| `POST /accounts/:uid/auto-refresh` | 开启/关闭该会话自动刷新 token（body `{"enabled":true}`） |
| `POST /accounts/:uid/checkin`（或 GET） | 领取签到 / 查询签到状态 |
| `POST /accounts/:uid/keepalive`（或 GET） | 设置/查询保活（`enabled`, `heartbeat`, `autoCheckin`, `checkinHour`） |
| `GET /accounts/:uid/quota` | 查询账号积分 |
| `GET /v1/models` | OpenAI 格式模型列表（`?account=<uid>` 可选指定账号） |
| `POST /v1/chat/completions` | OpenAI 兼容对话（支持 `stream: true` 与 `stream: false`，支持 `tools`） |

指定账号方式：`?account=<uid>`、请求头 `x-account-id: <uid>` 或请求体 `"account": "<uid>"`；只有一个账号时自动选用。指定对话会话可传请求头 `X-Conversation-Id: <uuid>`（不传则按消息历史前缀自动归并）。

### 用 OpenAI SDK / 兼容客户端接入示例

```js
import OpenAI from 'openai';
import fs from 'node:fs';

const info = JSON.parse(fs.readFileSync('state/gateway.json', 'utf8'));
const client = new OpenAI({ baseURL: `${info.endpoint}/v1`, apiKey: info.token });

const resp = await client.chat.completions.create({
  model: 'deepseek-v4.1-flash',
  messages: [{ role: 'user', content: '你好' }],
});
console.log(resp.choices[0].message.content);
```

## 库调用

```js
const {
  getToken, buildHeaders,
  loginInteractive, importDesktopSession, refreshSession,
  dailyCheckin, getCheckinStatus, keepAlive, startGateway,
} = require('./dist/core');
```

## 安全与使用边界

- 登录态使用本地随机 AES-256-GCM 密钥加密存储在 `state/sessions/<uid>.json`，密钥在 `state/.master-key`，两者均在 `state/` 下且被 `.gitignore` 忽略（不入库）。
- 同一台物理硬件导出的设备画像对应同一套硬件标识，避免一张设备票同时供多个不相关账号高并发调用。
- 业务请求请控制频率与并发；网关遇到 APISIX HTML 裸 401 时不会盲刷 refreshToken。

## 语义化版本发版与 GitHub Actions

- `.github/workflows/ci.yml`：push / PR 自动编译检查与打包检查。
- `.github/workflows/release.yml`：推送 `v*.*.*` 标签触发，用 GitHub 内置 `GITHUB_TOKEN` 自动编译 `dist`、`npm pack` 并创建 Release 上传 `workbuddy-gateway-<版本>.tgz`。

发版命令：

```bash
npm version patch   # 或 minor / major
git push origin main --follow-tags
```
