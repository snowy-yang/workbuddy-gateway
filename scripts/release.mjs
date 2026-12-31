// Codeberg Woodpecker 发版脚本（仅使用 Node 内置能力与 npm pack，无额外依赖）。
// 流程：校验 SemVer 标签 -> 校验与 package.json version 一致 -> npm pack 打包 dist -> 创建 Release 并上传资产。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SEMVER_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const tag = process.env.CI_COMMIT_TAG || '';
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

const token = process.env.CODEBERG_TOKEN;
if (!token) {
  console.error('缺少 CODEBERG_TOKEN secret（请在 Woodpecker 仓库 Secrets 中配置 codeberg_token）');
  process.exit(1);
}

// 仓库名从 Woodpecker 环境变量读取（fallback 当前仓库）
const repoFullName = process.env.CI_REPO || process.env.DRONE_REPO || 'hhhge/WorkBuddySinger';
const apiBase = 'https://codeberg.org/api/v1';
const headers = { Authorization: `token ${token}` };

console.log('执行 npm pack 构建并打包 dist ...');
execFileSync('npm', ['pack'], { stdio: 'inherit' });
const tarball = `wb-signer-${pkg.version}.tgz`;
if (!fs.existsSync(tarball)) {
  console.error(`npm pack 未生成预期文件: ${tarball}`);
  process.exit(1);
}

async function api(method, apiPath, body, extraHeaders = {}) {
  const res = await fetch(`${apiBase}${apiPath}`, { method, headers: { ...headers, ...extraHeaders }, body });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, ok: res.ok, body: json };
}

let releaseRes = await api('GET', `/repos/${repoFullName}/releases/tags/${encodeURIComponent(tag)}`);
let release;
if (releaseRes.status === 200) {
  release = releaseRes.body;
  console.log(`复用已存在的 Release #${release.id}`);
} else {
  console.log(`创建 Release ${tag} ...`);
  releaseRes = await api('POST', `/repos/${repoFullName}/releases`, JSON.stringify({
    tag_name: tag,
    target: 'main',
    name: `wb-signer ${tag}`,
    body: `由 Codeberg CI 自动构建发布的版本 ${tag}。\n\n附件 \`${tarball}\` 内含编译好的 \`dist/\`、package.json 与 README，解压后执行 \`npm ci --omit=dev\` 即可运行（运行依赖仅 7zip-bin）。`,
    draft: false,
    prerelease: tag.includes('-'),
  }), { 'Content-Type': 'application/json' });
  if (!releaseRes.ok) {
    console.error('创建 Release 失败:', releaseRes.status, JSON.stringify(releaseRes.body));
    process.exit(1);
  }
  release = releaseRes.body;
}

// 若同名资产已存在则先删除，保证幂等
const assets = release.assets || [];
const existing = assets.find((a) => a.name === tarball);
if (existing) {
  await api('DELETE', `/repos/${repoFullName}/releases/${release.id}/assets/${existing.id}`);
}

const fileBytes = fs.readFileSync(tarball);
const form = new FormData();
form.append('attachment', new Blob([fileBytes], { type: 'application/octet-stream' }), tarball);

console.log(`上传 Release 资产: ${tarball} (${fileBytes.length} bytes) ...`);
const up = await api('POST', `/repos/${repoFullName}/releases/${release.id}/assets?name=${encodeURIComponent(tarball)}`, form);
if (!up.ok) {
  console.error('上传资产失败:', up.status, JSON.stringify(up.body));
  process.exit(1);
}

// 清理工作目录生成的 tgz
fs.rmSync(tarball, { force: true });
console.log(`发版成功: https://codeberg.org/${repoFullName}/releases/tag/${tag}`);
