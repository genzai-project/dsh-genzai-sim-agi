#!/usr/bin/env node
/**
 * P56-R4：把手机端浏览器要用的 @noble/* 固化进插件（不打包、不改源码）。
 *
 * 复制范围：
 *   · @noble/post-quantum、@noble/hashes、@noble/ciphers 的根目录 .js；
 *   · @noble/curves 的根目录 .js + abstract/*.js（hybrid/ed25519 的传递依赖）；
 *   · 每个包的 LICENSE。
 * 生成：
 *   · plugins/.../mobile/vendor/noble/importmap.json（浏览器 import map，prefix 映射）；
 *   · plugins/.../mobile/vendor/noble/manifest.json（版本 + 每个文件的 sha256）。
 *
 * 用法：
 *   node scripts/build-mobile-vendor.mjs           # 生成/覆盖 vendor
 *   node scripts/build-mobile-vendor.mjs --check   # 校验版本/哈希/import map（不写盘，门禁用）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const VENDOR = path.join(PLUGIN, 'mobile', 'vendor', 'noble');

/** 与 package.json 锁定的精确版本；改版本必须同时改 package.json/lock 与这里。 */
export const PACKAGE_VERSIONS = Object.freeze({
  'post-quantum': '0.7.1',
  curves: '2.4.0',
  hashes: '2.4.0',
  ciphers: '2.4.0',
});

const PACKAGES = Object.freeze([
  { name: 'post-quantum', npm: '@noble/post-quantum', dirs: [''], js: true, license: true },
  { name: 'curves', npm: '@noble/curves', dirs: [''], js: true, license: true, extraDirs: ['abstract'] },
  { name: 'hashes', npm: '@noble/hashes', dirs: [''], js: true, license: true },
  { name: 'ciphers', npm: '@noble/ciphers', dirs: [''], js: true, license: true },
]);

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function packageRoot(npm) {
  return path.join(ROOT, 'node_modules', ...npm.split('/'));
}

function sourceFiles(pkg) {
  const root = packageRoot(pkg.npm);
  const out = [];
  const pushDir = (relative) => {
    const dir = path.join(root, relative);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      out.push({
        rel: path.posix.join(pkg.name, relative ? `${relative}/${entry.name}` : entry.name),
        file: path.join(dir, entry.name),
      });
    }
  };
  for (const relative of pkg.dirs) pushDir(relative);
  for (const relative of pkg.extraDirs ?? []) pushDir(relative);
  if (pkg.license) {
    const license = path.join(root, 'LICENSE');
    if (fs.existsSync(license)) out.push({ rel: path.posix.join(pkg.name, 'LICENSE'), file: license });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** 期望产物（相对 vendor/noble 的路径 → Buffer）。 */
export function expectedVendor() {
  const files = new Map();
  const versions = {};
  for (const pkg of PACKAGES) {
    const root = packageRoot(pkg.npm);
    const meta = readJson(path.join(root, 'package.json'));
    const expected = PACKAGE_VERSIONS[pkg.name];
    if (meta.version !== expected) {
      throw new Error(`${pkg.npm} 版本 ${meta.version} 与锁定 ${expected} 不一致`);
    }
    versions[pkg.name] = meta.version;
    for (const item of sourceFiles(pkg)) files.set(item.rel, fs.readFileSync(item.file));
  }
  return { files, versions };
}

export function importMap() {
  const imports = {};
  for (const pkg of Object.keys(PACKAGE_VERSIONS)) {
    imports[`@noble/${pkg}/`] = `/m/vendor/noble/${pkg}/`;
  }
  return { imports };
}

function manifestFor(files, versions) {
  const hashes = {};
  for (const rel of [...files.keys()].sort()) hashes[rel] = sha256(files.get(rel));
  return { version: 1, packages: versions, files: hashes };
}

function writeFile(rel, buffer) {
  const target = path.join(VENDOR, ...rel.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, buffer, { mode: 0o644 });
}

/** 生成/覆盖 vendor；只动 plugins/.../mobile/vendor/noble。 */
export function writeVendor() {
  const { files, versions } = expectedVendor();
  if (!VENDOR.startsWith(path.join(PLUGIN, 'mobile'))) throw new Error('vendor 路径越界');
  fs.rmSync(VENDOR, { recursive: true, force: true });
  fs.mkdirSync(VENDOR, { recursive: true });
  for (const [rel, buffer] of files) writeFile(rel, buffer);
  writeFile('importmap.json', Buffer.from(`${JSON.stringify(importMap(), null, 2)}\n`, 'utf8'));
  writeFile('manifest.json', Buffer.from(`${JSON.stringify(manifestFor(files, versions), null, 2)}\n`, 'utf8'));
  return { ok: true, files: files.size + 2, versions };
}

/** 校验 vendor 与 node_modules/版本/import map 完全一致；返回问题列表。 */
export function checkVendor() {
  const issues = [];
  let expected;
  try {
    expected = expectedVendor();
  } catch (error) {
    return { ok: false, issues: [String(error?.message ?? error)] };
  }
  if (!fs.existsSync(VENDOR)) return { ok: false, issues: ['vendor 目录不存在'] };
  const actual = new Map();
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile()) actual.set(rel, fs.readFileSync(path.join(dir, entry.name)));
    }
  };
  walk(VENDOR);
  for (const [rel, buffer] of expected.files) {
    const got = actual.get(rel);
    if (!got) { issues.push(`缺少文件：${rel}`); continue; }
    if (sha256(got) !== sha256(buffer)) issues.push(`哈希不一致：${rel}`);
  }
  for (const rel of actual.keys()) {
    if (rel === 'importmap.json' || rel === 'manifest.json') continue;
    if (!expected.files.has(rel)) issues.push(`多出文件：${rel}`);
  }
  let gotMap;
  try { gotMap = readJson(path.join(VENDOR, 'importmap.json')); } catch { issues.push('importmap.json 不可读'); }
  if (gotMap && JSON.stringify(gotMap) !== JSON.stringify(importMap())) issues.push('importmap.json 与生成结果不一致');
  let gotManifest;
  try { gotManifest = readJson(path.join(VENDOR, 'manifest.json')); } catch { issues.push('manifest.json 不可读'); }
  if (gotManifest) {
    const want = manifestFor(expected.files, expected.versions);
    if (JSON.stringify(gotManifest.packages) !== JSON.stringify(want.packages)) issues.push('manifest.json 版本不一致');
    if (JSON.stringify(gotManifest.files) !== JSON.stringify(want.files)) issues.push('manifest.json 文件哈希不一致');
  }
  return { ok: issues.length === 0, issues, files: expected.files.size, versions: expected.versions };
}

function main() {
  if (process.argv.includes('--check')) {
    const report = checkVendor();
    if (!report.ok) {
      console.error(`❌ mobile vendor 不一致（${report.issues.length} 项）：`);
      for (const issue of report.issues.slice(0, 20)) console.error(`   - ${issue}`);
      process.exit(1);
    }
    console.log(`✓ mobile vendor 一致：${report.files} 个文件，版本 ${Object.entries(report.versions).map(([k, v]) => `${k}@${v}`).join(' / ')}`);
    return;
  }
  const report = writeVendor();
  console.log(`✓ mobile vendor 已生成：${report.files} 个文件（${VENDOR}）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
