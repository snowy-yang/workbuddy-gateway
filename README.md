# WorkBuddySinger

基于 WorkBuddy 官方签名模块（`turing_sdk.node`）的独立签名（`x-device-token`）导出器。

- 用官方 `WorkBuddy-app.exe`（`ELECTRON_RUN_AS_NODE=1`）独立拉起签名服务，**不弹桌面窗口、不打开虚拟机、不注入第三方模块、不改系统安装目录**。
- 自动查询官方最新版 → 下载官方 `.zip` 归档 → 用 7z 解压（支持选择性/全量）→ **解包完成后自动删除 zip**。
- 本地缓存 4.5 分钟 + 并发单飞去重；服务只监听 `127.0.0.1` 随机端口，带随机口令鉴权并拒绝网页跨站请求。

## 环境要求

- Windows x64
- Node.js ≥ 20（以及 npm）

## 安装与编译

仓库**不提交 `dist/`**，通过编译或 CI 发版生成 `dist/`。克隆仓库后执行：

```bash
npm ci
# prepare 脚本会在 npm ci 时自动执行 npm run build 生成 dist/
# 修改 src/ 后可随时手动重新编译：
npm run build
```

> 如果想直接使用预编译好的 `dist/`，可到 Codeberg 仓库的 Releases 页面下载 CI 自动发布的 `wb-signer-<版本>.tgz` 附件（内含 `dist/`、`package.json`、`README.md` 与 `LICENSE`），解压后在包目录运行 `npm ci --omit=dev` 即可。

## 如何运行（命令行）

所有命令都不需要 ts-node，直接用 Node 跑编译后的 JS：

```bash
# 1. 下载并解包最新版运行组件（默认选择性解包，自动删除 zip）
node dist/cli.js setup

# 2. 启动常驻导出服务（未 setup 会自动先 setup）
node dist/cli.js start

# 3. 输出一个签名（stdout 为纯签名串，进度日志在 stderr）
node dist/cli.js token

# 其他子命令
node dist/cli.js token --fresh    # 强制向官方 SDK 要一张新票（默认走缓存）
node dist/cli.js token --json     # 以 JSON 输出签名和缓存元信息
node dist/cli.js status           # 查看运行版本、PID、端口和缓存状态
node dist/cli.js stop             # 停止导出服务
```

也可以使用 npm 快捷脚本：

```bash
npm run setup
npm start
npm run token
npm run status
npm run stop
```

## 选择全量解包还是选择性解包（环境变量）

通过环境变量 **`WB_SIGNER_FULL_EXTRACT`** 控制解包方式：

- **默认（不设或为 `0`/`false`）**：**选择性解包**，只从 zip 中解出运行签名必需的组件（约 260MB）；
- **`1` 或 `true`**：**全量解包**整个 zip（约 1.4GB，包含完整 `app.asar` 等全部资源）。

在 `setup` 时生效（切换模式会自动重新下载/解包；重解压前会自动停止旧服务、完成后自动重启）：

PowerShell：
```powershell
# 选择性（默认）
node dist/cli.js setup --force

# 全量
$env:WB_SIGNER_FULL_EXTRACT="1"
node dist/cli.js setup --force
Remove-Item Env:WB_SIGNER_FULL_EXTRACT
```

Bash / Git Bash：
```bash
# 选择性（默认）
node dist/cli.js setup --force

# 全量
WB_SIGNER_FULL_EXTRACT=1 node dist/cli.js setup --force
```

> 说明：每次解包成功后程序都会自动删除 `downloads/` 下对应的 zip 安装包，以节省磁盘空间。

## 在你的代码里调用（JS / TS 库方式）

直接 require 项目根目录（`package.json` 的 `main` 指向 `dist/core.js`）：

```js
const { getToken } = require('./dist/core');

(async () => {
  const { signature } = await getToken();        // 未启动会自动启动服务，并返回缓存票
  console.log(signature);                        // v3:... 开头的真实签名
})();
```

命令行管道方式（stdout 只有纯签名）：
```bash
SIG="$(node dist/cli.js token)"
```

## 直接调用本地 HTTP 接口

服务启动后连接信息写入 `state/endpoint.json`（含 `port` 和本地随机口令 `token`，**不要外发**）：

```bash
# 取签名（?fresh=1 可强制新票）
curl -H "Authorization: Bearer $(node -e "console.log(require('./state/endpoint.json').token)")" \
  "http://127.0.0.1:$(node -e "console.log(require('./state/endpoint.json').port)")/sign"

# 健康检查
curl -H "Authorization: Bearer $(node -e "console.log(require('./state/endpoint.json').token)")" \
  "http://127.0.0.1:$(node -e "console.log(require('./state/endpoint.json').port)")/health"
```

接口约定：
- `GET /sign`（或 `/token`）→ `{ ok: true, signature, cached, ageMs }`
- `GET /health` → `{ ok: true, pid, channelId, productVersion, ... }`
- `POST /shutdown` → 停止服务
- 无口令返回 `401`；带 `Origin` 头返回 `403`。

## 使用注意

- 导出的签名只包含本机设备画像，**不包含你的 WorkBuddy 账号 token**。
- 将签名用于请求 `workbuddy.cn` 时，请匹配 `109144` 对应的 Windows 桌面身份头（含 `content-encoding: gzip`），与供票进程保持**同一公网出口 IP**，并避免同一设备画像给多个账号并发共用。

## 语义化版本发版与 Codeberg CI

仓库使用 Codeberg 官方 CI（Woodpecker，工作流位于 `.woodpecker/`）和严格的语义化版本控制（SemVer `vMAJOR.MINOR.PATCH`）：

- `.woodpecker/ci.yaml`：每次 push 或 Pull Request 触发，只做 `npm ci` 与编译检查，**不接触发版密钥**。
- `.woodpecker/release.yaml`：仅打标签（tag）推送时触发，执行 `scripts/release.mjs`：
  1. 校验标签是否为合法 SemVer（非 SemVer 标签自动跳过）；
  2. 强制校验标签与 `package.json` 的 `version` 完全一致（不一致则报错拒绝发版）；
  3. `npm pack`（自动 `prepack` 编译最新 `dist`）打出发布包；
  4. 在 Codeberg 创建对应 Release 并上传 `wb-signer-<版本>.tgz` 资产。

### 首次启用 CI（维护者一次性配置）

1. 登录 Codeberg 的 Woodpecker 服务 https://ci.codeberg.org ，在仓库列表中为 `hhhge/WorkBuddySinger` 打开激活开关（会自动挂好 Codeberg webhook）。
2. 在 Woodpecker 中进入该仓库的 **Settings → Secrets**，添加名为 **`codeberg_token`** 的 Secret，值为一个 Codeberg Personal Access Token（只需勾选 `write:repository` 权限）。Woodpecker 建议同时限制该 secret 仅在 tag/受信事件可用（本工作流只在 `event: tag` 中引用它）。

### 日常发版步骤

确保本地工作区干净且已提交，按改动类型选择语义化递增级别：

```bash
# 修复 bug：1.0.0 -> 1.0.1；新功能向后兼容：1.0.0 -> 1.1.0；不兼容变更：1.0.0 -> 2.0.0
npm version patch        # 或 minor / major（会自动更新 package.json、提交 commit 并打 vX.Y.Z 注解标签）

git push origin main --follow-tags   # 推送 main 和 SemVer 标签，自动触发发版工作流
```

推送 SemVer 标签后，Codeberg 的 Releases 页面会自动出现该版本及编译好的 `dist` 发布包。
