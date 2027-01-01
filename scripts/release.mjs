// GitHub Actions 发版脚本（仅使用 Node 内置能力与 npm pack，无额外依赖）。
// 流程：校验 SemVer 标签 -> 校验与 package.json version 一致 -> npm pack 打包 dist -> 创建 GitHub Release 并上传资产。

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const SEMVER_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const tag = process.env.GITHUB_REF_NAME || process.env.RELEASE_TAG || '';
if (!SEMVER_TAG_RE.test(tag)) {
  console.log(`非语义化版本标签 (${tag || '<empty>'})，跳过发版。SemVer 格式示例: v1.0.0, v1.2.3-beta.1`);
  process.exit(0);
}

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const expectedTag = `v${pkg.version}`;
if (tag !== expectedTag) {
  console.error(`标签 ${tag} 与 package.json 的 version (${expectedTag}) 不一致，拒绝发版。请先执行 npm version 同步。`);
  process.exit(1);
}

const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.error('缺少 GITHUB_TOKEN（请在 release workflow 中注入 secrets.GITHUB_TOKEN）');
  process.exit(1);
}

const repo = process.env.GITHUB_REPOSITORY || 'snowy-yang/workbuddy-gateway';
const apiBase = 'https://api.github.com';
const authHeaders = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'wb-signer-release-script',
};

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
console.log('执行 npm pack 构建并打包 dist ...');
execFileSync(npmCmd, ['pack'], { stdio: 'inherit' });
const tarball = `${pkg.name}-${pkg.version}.tgz`;
if (!fs.existsSync(tarball)) {
  console.error(`npm pack 未生成预期文件: ${tarball}`);
  process.exit(1);
}

async function api(url, method, body, extraHeaders = {}) {
  const res = await fetch(url, { method, headers: { ...authHeaders, ...extraHeaders }, body });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, ok: res.ok, body: json };
}

let releaseRes = await api(`${apiBase}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, 'GET');
let release;
if (releaseRes.status === 200) {
  release = releaseRes.body;
  console.log(`复用已存在的 Release #${release.id}`);
} else {
  console.log(`创建 GitHub Release ${tag} ...`);
  releaseRes = await api(`${apiBase}/repos/${repo}/releases`, 'POST', JSON.stringify({
    tag_name: tag,
    name: `${pkg.name} ${tag}`,
    body: `由 GitHub Actions 自动构建并测试发布的网关服务版本 ${tag}。\n\n部署方式：在目标目录解压 \`${tarball}\`（\`tar -xzf ${tarball}\`），进入 \`package/\` 执行 \`npm install --omit=dev\`（运行依赖仅 7zip-bin），然后用 \`node dist/cli.js gateway-start\` 启动本地网关。\n\n数据（登录态、密钥、运行时、端口口令）独立存放在 \`~/.workbuddy-gateway\`（可用环境变量 \`WB_GATEWAY_DATA_DIR\` 指定），更换代码包不会丢失登录态。`,
    draft: false,
    prerelease: tag.includes('-'),
  }), { 'Content-Type': 'application/json' });
  if (!releaseRes.ok) {
    console.error('创建 Release 失败:', releaseRes.status, JSON.stringify(releaseRes.body));
    process.exit(1);
  }
  release = releaseRes.body;
}

const assetsList = await api(`${apiBase}/repos/${repo}/releases/${release.id}/assets`, 'GET');
if (Array.isArray(assetsList.body)) {
  for (const a of assetsList.body) {
    if (a.name === tarball) {
      await api(`${apiBase}/repos/${repo}/releases/assets/${a.id}`, 'DELETE');
    }
  }
}

const fileBytes = fs.readFileSync(tarball);
console.log(`上传 Release 资产: ${tarball} (${fileBytes.length} bytes) ...`);
const up = await api(
  `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(tarball)}`,
  'POST',
  fileBytes,
  { 'Content-Type': 'application/octet-stream' },
);
if (!up.ok) {
  console.error('上传资产失败:', up.status, JSON.stringify(up.body));
  process.exit(1);
}

fs.rmSync(tarball, { force: true });
console.log(`发版成功: ${up.body.html_url || release.html_url}`);
