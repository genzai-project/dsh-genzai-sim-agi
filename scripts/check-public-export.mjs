#!/usr/bin/env node
/**
 * check-public-export.mjs — 公开导出前只读检查（P77-FIX2 / D-111）。
 *
 * 背景：主人已拍板「公开仓库暂时不要带 assets/」；本机保留、不删不改原图，发行 zip 继续排除。
 * 但手机端 `GET /m/avatar.png` 以前直读 `assets/deepseek娘.png`，干净安装会 404。
 * 本脚本只读，检查「没有 assets/ 的公开导出仍然自洽」：
 *
 *   ① `git ls-files assets` 在公开导出仓库里必须为空（默认模拟模式只报告，不算失败）；
 *   ② `git archive` 导出的树里没有顶层 `assets/`；
 *   ③ 发行 zip 里没有任何 `assets/` 目录（release-excludes 口径）；
 *   ④ 缺 `assets/` 时 `/m/avatar.png` 会退到随包的 `mobile/icons/icon-192.png`（真跑一次 HTTP，
 *      200 + image/png + cache-control；两级都缺时是结构化 404，不是 500）；
 *   ⑤ 兜底图本身随包（release-excludes 允许、git tracked、zip 里有）。
 *
 * 用法：
 *   node scripts/check-public-export.mjs
 *       # 默认模拟：对当前仓库检查「若移除 assets/ 后是否仍自洽」；本机 tracked assets 只告警。
 *   node scripts/check-public-export.mjs --public
 *       # 对外公开的导出仓库：顶层 assets/ 必须为 0（tracked / archive 都算失败）。
 *   node scripts/check-public-export.mjs --repo <目录> --public --zip <发行zip>
 *       # 对任意目录跑（只读）；--zip 建议指向即将上传的发行包。
 *   node scripts/check-public-export.mjs --all-assets
 *       # 更严：任意层名为 assets 的目录（android/vendor/pet-app…）也不许有。
 *   node scripts/check-public-export.mjs --json
 *
 * 退出码：0 = 无失败；1 = 有失败项；2 = 用法/环境错误。
 * 只读：除 `git` 只读命令与 `os.tmpdir()` 下 genzai-* 临时目录（跑完删除）外不写任何东西。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { inspectZip } from '../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs';
import { isReleasePathAllowed } from './release-excludes.mjs';

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FALLBACK_REL = 'plugins/dsh-genzai-sim-agi/mobile/icons/icon-192.png';
const GATEWAY_REL = 'plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
const ZIP_FALLBACK_REL = 'plugins/dsh-genzai-sim-agi/mobile/icons/icon-192.png';

function usage() {
  return [
    '用法：node scripts/check-public-export.mjs [选项]',
    '  --repo <目录>   要检查的仓库/导出目录（默认本脚本所在仓库）',
    '  --public        公开导出模式：顶层 assets/ 必须为 0，否则失败',
    '  --all-assets    更严：任意层 assets/ 目录都不许有',
    '  --zip <文件>    发行 zip（缺省自动找 ../_work/P77/release/*/*.zip；找不到只跳过）',
    '  --json          输出 JSON（给发布脚本/门禁用）',
    '  --help          显示本说明',
  ].join('\n');
}

function parseArgs(argv) {
  const options = { repo: SCRIPT_ROOT, publicMode: false, allAssets: false, zip: '', json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--public') options.publicMode = true;
    else if (arg === '--all-assets') options.allAssets = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--repo' || arg === '--zip') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 需要一个路径`);
      if (arg === '--repo') options.repo = path.resolve(value);
      else options.zip = path.resolve(value);
      index += 1;
    } else {
      throw new Error(`不认识的参数：${arg}`);
    }
  }
  return options;
}

const checks = [];
function add(id, title, status, detail) {
  checks.push({ id, title, status, detail: String(detail ?? '') });
}

let repo = '';
function git(args, { binary = false } = {}) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: binary ? null : 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error) throw result.error;
  return result;
}
function gitOk(args) {
  const result = git(args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${String(result.stderr ?? '').trim()}`);
  return result.stdout;
}

function resolveRepo(input) {
  if (!fs.existsSync(input) || !fs.statSync(input).isDirectory()) throw new Error(`目录不存在：${input}`);
  const top = gitOkAt(input, ['rev-parse', '--show-toplevel']).trim();
  if (!top) throw new Error(`不是 git 仓库：${input}`);
  return path.resolve(top);
}
function gitOkAt(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${String(result.stderr ?? '').trim()}`);
  return result.stdout;
}

const splitLines = (text) => String(text ?? '').split(/\r?\n/).filter(Boolean);
const assetSegments = (name) => String(name).replace(/\\/g, '/').split('/').filter(Boolean);
const hasAssetDir = (name) => assetSegments(name).includes('assets');
const isTopAsset = (name) => String(name).replace(/\\/g, '/').startsWith('assets/');

function detectZip(target) {
  const roots = [
    path.join(target, '..', '_work', 'P77', 'release'),
    path.join(target, '_work', 'P77', 'release'),
  ];
  const found = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const walk = (dir, depth) => {
      if (depth > 3) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else if (/^genzai-.*-win-x64\.zip$/i.test(entry.name)) {
          try { found.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs }); } catch {}
        }
      }
    };
    walk(root, 0);
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0]?.file ?? '';
}

function readZipNames(file) {
  const buffer = fs.readFileSync(file);
  const info = inspectZip(buffer, {
    maxZipBytes: 1024 * 1024 * 1024,
    maxEntries: 60000,
    maxEntryBytes: 512 * 1024 * 1024,
    maxTotalBytes: 2 * 1024 * 1024 * 1024,
  });
  return info.files.map((entry) => String(entry.name).replace(/\\/g, '/'));
}

function requestServer(server, method, pathname) {
  const port = server.address().port;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(15_000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function checkAvatarFallback(target, publicMode) {
  const gatewayFile = path.join(target, GATEWAY_REL);
  const fallbackFile = path.join(target, FALLBACK_REL);
  if (!fs.existsSync(gatewayFile) || !fs.existsSync(fallbackFile)) {
    add('avatar-fallback', '缺 assets/ 时手机头像兜底', publicMode ? 'warn' : 'skip',
      '目标目录没有插件网关/兜底图（不是完整 GENZAI 仓库），本次跳过；真实公开导出必须带这两份');
    return;
  }
  const fallbackBytes = fs.readFileSync(fallbackFile);
  if (!fallbackBytes.length || fallbackBytes[0] !== 0x89 || fallbackBytes[1] !== 0x50) {
    add('avatar-fallback', '缺 assets/ 时手机头像兜底', 'fail', '兜底图不是有效 PNG');
    return;
  }
  const trackedFallback = gitOk(['ls-files', '--', FALLBACK_REL]).trim();
  add('fallback-tracked', '兜底图随仓库/随包', trackedFallback ? 'ok' : (publicMode ? 'fail' : 'warn'),
    trackedFallback ? FALLBACK_REL : '兜底图存在但未 tracked；公开导出/发行 zip 不会带上它');
  if (!trackedFallback && publicMode) return;

  let gateway;
  try {
    gateway = await import(pathToFileURL(gatewayFile).href);
  } catch (error) {
    add('avatar-fallback', '缺 assets/ 时手机头像兜底', 'fail', `导入网关失败：${error.message}`);
    return;
  }
  if (typeof gateway.sendLegacyAvatar !== 'function') {
    add('avatar-fallback', '缺 assets/ 时手机头像兜底', 'fail', '网关没有导出 sendLegacyAvatar（旧版本代码）');
    return;
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-public-export-'));
  if (!temp.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
    add('avatar-fallback', '缺 assets/ 时手机头像兜底', 'fail', `临时目录越界：${temp}`);
    return;
  }
  let primaryServer = null;
  let missingServer = null;
  try {
    primaryServer = http.createServer((req, res) => gateway.sendLegacyAvatar(req, res, {
      assetFile: path.join(temp, 'assets', 'deepseek娘.png'),
      fallbackFile,
    }));
    await new Promise((resolve, reject) => {
      primaryServer.once('error', reject);
      primaryServer.listen(0, '127.0.0.1', resolve);
    });
    const response = await requestServer(primaryServer, 'GET', '/m/avatar.png');
    const okStatus = response.status === 200;
    const okType = response.headers['content-type'] === 'image/png';
    const okBytes = response.body.equals(fallbackBytes);
    const okSource = response.headers['x-genzai-avatar-source'] === 'bundled';
    const okCache = /max-age=300/.test(String(response.headers['cache-control'] ?? ''));
    add('avatar-fallback', '缺 assets/ 时手机头像兜底', okStatus && okType && okBytes && okSource && okCache ? 'ok' : 'fail',
      `GET /m/avatar.png（原图缺失）→ ${response.status} ${String(response.headers['content-type'] ?? '')}`
      + `；字节=${okBytes ? '兜底图' : '不一致'}；标记=${okSource ? 'bundled' : '缺失'}；缓存=${okCache ? '有' : '缺失'}`);

    missingServer = http.createServer((req, res) => gateway.sendLegacyAvatar(req, res, {
      assetFile: path.join(temp, 'none', 'a.png'),
      fallbackFile: path.join(temp, 'none', 'b.png'),
    }));
    await new Promise((resolve, reject) => {
      missingServer.once('error', reject);
      missingServer.listen(0, '127.0.0.1', resolve);
    });
    const dead = await requestServer(missingServer, 'GET', '/m/avatar.png');
    let code = '';
    try { code = JSON.parse(dead.body.toString('utf8'))?.code ?? ''; } catch {}
    add('avatar-fallback-404', '原图+兜底都缺时结构化 404', dead.status === 404 && code === 'MOBILE_AVATAR_NOT_FOUND' ? 'ok' : 'fail',
      `${dead.status} ${code || '(无 JSON)'}；不允许 500/裸错误`);
  } catch (error) {
    add('avatar-fallback', '缺 assets/ 时手机头像兜底', 'fail', `运行兜底检查失败：${error.message}`);
  } finally {
    for (const server of [primaryServer, missingServer]) {
      if (server) await new Promise((resolve) => server.close(() => resolve()));
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`❌ ${error.message}\n\n${usage()}`);
    process.exit(2);
  }
  if (options.help) { console.log(usage()); return; }

  try {
    repo = resolveRepo(options.repo);
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(2);
  }
  const publicMode = options.publicMode;
  const modeLabel = publicMode ? '公开导出模式' : '模拟模式（本机仓库，若移除 assets/ 后是否自洽）';

  // ① 顶层 assets/ 的 tracked 文件
  const trackedAssets = splitLines(gitOk(['ls-files', '--', 'assets']));
  add('tracked-assets', 'git ls-files assets（顶层）', trackedAssets.length === 0 ? 'ok' : (publicMode ? 'fail' : 'warn'),
    trackedAssets.length === 0
      ? '0 个；公开导出仓库满足要求'
      : `${trackedAssets.length} 个仍被本机 git 跟踪（本机保留、不删）；公开导出仓库必须为 0`);

  // ② 其它层的 assets 目录（android 构建输入 / vendor / pet-app 等）——单独报告，不混进顶层口径
  const allTracked = splitLines(gitOk(['ls-files', '-z']).replace(/\0/g, '\n'));
  const nested = new Map();
  for (const rel of allTracked) {
    if (isTopAsset(rel)) continue;
    if (!hasAssetDir(rel)) continue;
    const parts = assetSegments(rel);
    const index = parts.indexOf('assets');
    const owner = parts.slice(0, index + 1).join('/');
    nested.set(owner, (nested.get(owner) ?? 0) + 1);
  }
  const nestedList = [...nested.entries()].map(([owner, count]) => `${owner}/（${count}）`).join('、');
  if (nested.size === 0) {
    add('tracked-assets-nested', '其它层的 assets/ 目录（android/vendor/pet-app…）', 'ok', '没有');
  } else {
    add('tracked-assets-nested', '其它层的 assets/ 目录（android/vendor/pet-app…）',
      options.allAssets ? (publicMode ? 'fail' : 'warn') : 'info',
      `${nestedList}；D-111 的硬性口径是仓库根 assets/；--all-assets 时这些也算失败`
      + (nested.has('plugins/dsh-genzai-sim-agi/pet-app/assets') ? '（pet-app/assets 仍属 D-06 权利待确认项，需另行决定）' : ''));
  }

  // ③ 发行排除表：assets 排除、兜底图与网关保留
  const excludeIssues = [];
  for (const rel of ['assets/deepseek娘.png', 'assets/pet-character/v4/NOTES.md', 'plugins/dsh-genzai-sim-agi/pet-app/assets/models/placeholder/fish.png']) {
    if (isReleasePathAllowed(rel) !== false) excludeIssues.push(`应排除却允许：${rel}`);
  }
  for (const rel of [FALLBACK_REL, GATEWAY_REL, 'docs/RELEASE.md']) {
    if (isReleasePathAllowed(rel) !== true) excludeIssues.push(`应保留却排除：${rel}`);
  }
  add('release-excludes', 'release-excludes 口径（assets 排除、网关/兜底图保留）', excludeIssues.length ? 'fail' : 'ok',
    excludeIssues.length ? excludeIssues.join('；') : 'assets/** 继续排除；mobile-gateway.js 与 icon-192.png 保留');

  // ④ git archive 导出的树
  try {
    const archive = git(['archive', '--format=zip', 'HEAD'], { binary: true });
    if (archive.status !== 0) throw new Error(String(archive.stderr ?? '').trim() || `exit ${archive.status}`);
    const names = readZipNamesFromBuffer(archive.stdout);
    const topAssets = names.filter(isTopAsset);
    add('archive-assets', 'git archive 导出树无顶层 assets/', topAssets.length === 0 ? 'ok' : (publicMode ? 'fail' : 'warn'),
      topAssets.length === 0
        ? `共 ${names.length} 条，0 条顶层 assets/`
        : `共 ${names.length} 条，其中 ${topAssets.length} 条顶层 assets/；当前是本机仓库，公开导出要从不含 assets 的提交/导出树执行`);
    if (options.allAssets) {
      const anyAssets = names.filter(hasAssetDir);
      add('archive-assets-nested', 'git archive 导出树无任意层 assets/', anyAssets.length === 0 ? 'ok' : (publicMode ? 'fail' : 'warn'),
        anyAssets.length ? `${anyAssets.length} 条含 assets 目录（--all-assets 口径）` : '0 条');
    }
  } catch (error) {
    add('archive-assets', 'git archive 导出树无顶层 assets/', 'fail', `git archive 失败：${error.message}`);
  }

  // ⑤ 缺素材时手机头像兜底（真跑 HTTP）
  await checkAvatarFallback(repo, publicMode);

  // ⑥ 发行 zip（可指定；缺省自动找最新候选）
  const zipFile = options.zip || detectZip(repo);
  if (!zipFile) {
    add('release-zip', '发行 zip 无 assets/ 且带兜底图', 'skip', '没有 --zip，也没找到 ../_work/P77/release/*/*.zip；发布前用 --zip 指定');
  } else if (!fs.existsSync(zipFile)) {
    add('release-zip', '发行 zip 无 assets/ 且带兜底图', 'fail', `zip 不存在：${zipFile}`);
  } else {
    try {
      const names = readZipNames(zipFile);
      const withAssets = names.filter(hasAssetDir);
      const hasFallback = names.includes(ZIP_FALLBACK_REL);
      const okZip = withAssets.length === 0 && hasFallback;
      add('release-zip', '发行 zip 无 assets/ 且带兜底图', okZip ? 'ok' : 'fail',
        `${path.basename(zipFile)}：${names.length} 条；assets 目录 ${withAssets.length} 条；兜底图 ${hasFallback ? '在' : '缺失'}`);
    } catch (error) {
      add('release-zip', '发行 zip 无 assets/ 且带兜底图', 'fail', `读取 zip 失败：${error.message}`);
    }
  }

  const summary = {
    ok: checks.filter((item) => item.status === 'ok').length,
    warn: checks.filter((item) => item.status === 'warn').length,
    info: checks.filter((item) => item.status === 'info').length,
    skip: checks.filter((item) => item.status === 'skip').length,
    fail: checks.filter((item) => item.status === 'fail').length,
  };

  if (options.json) {
    console.log(JSON.stringify({
      ok: summary.fail === 0,
      mode: publicMode ? 'public' : 'simulate',
      repo,
      zip: zipFile || null,
      checks,
      summary,
    }, null, 2));
  } else {
    console.log(`公开导出检查 · ${modeLabel}`);
    console.log(`仓库：${repo}`);
    console.log(`zip：${zipFile || '（未提供/未找到）'}\n`);
    const icon = { ok: '✅', warn: '⚠️', info: 'ℹ️', skip: '⏭️', fail: '❌' };
    for (const item of checks) console.log(`${icon[item.status]} ${item.title}：${item.detail}`);
    console.log(`\n结果：通过 ${summary.ok} / 警告 ${summary.warn} / 提示 ${summary.info} / 跳过 ${summary.skip} / 失败 ${summary.fail}`);
    if (summary.fail) console.log('❌ 公开导出检查未通过');
    else console.log('✅ 公开导出检查通过（警告项按发布口径人工确认）');
  }
  if (summary.fail) process.exit(1);
}

function readZipNamesFromBuffer(buffer) {
  const info = inspectZip(buffer, {
    maxZipBytes: 512 * 1024 * 1024,
    maxEntries: 60000,
    maxEntryBytes: 512 * 1024 * 1024,
    maxTotalBytes: 2 * 1024 * 1024 * 1024,
  });
  return info.files.map((entry) => String(entry.name).replace(/\\/g, '/'));
}

main().catch((error) => {
  console.error(`❌ ${error?.stack || error?.message || error}`);
  process.exit(1);
});
