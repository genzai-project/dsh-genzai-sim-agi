#!/usr/bin/env node
/**
 * 工作区版安装清单（没有 git 时的兜底）
 *
 * 正式发布仍应使用 `scripts/release-manifest.mjs`（从 git HEAD 的 blob 生成，
 * 避免 Windows CRLF 与归档 LF 不一致）。本脚本只用于：
 *   - 本机没有 git、但需要让 release/install-manifest.json 与当前目录一致的场景；
 *   - 生成 .installed-manifest.json 作为本机安装证据。
 *
 * 用法：
 *   node scripts/legacy/release-manifest-workspace.mjs
 *   node scripts/legacy/release-manifest-workspace.mjs --out .installed-manifest.json
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : 'release/install-manifest.json';
const OUT = path.resolve(ROOT, outArg);

const EXCLUDE_DIRS = new Set([
  '.git', 'node_modules', '_work', '_backups', 'backups', 'state', 'logs', 'staging',
  'dist', 'release', 'roles', 'assets', 'examples', 'audio', 'video', 'pet', 'characters',
  'voice-packs', 'tmp-update', '.npm-cache',
]);
const EXCLUDE_FILES = new Set([
  'config.json', 'bili.config.json', 'updates-pending.json',
  '.installed-meta.json', '.installed-manifest.json', 'obs-diag.json',
]);

function walk(dir, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.gitignore' && entry.name !== '.npmrc') continue;
    const abs = path.join(dir, entry.name);
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (EXCLUDE_DIRS.has(entry.name)) continue;
      out.push(...walk(abs, relPath));
    } else if (entry.isFile()) {
      if (EXCLUDE_FILES.has(entry.name)) continue;
      if (relPath === 'release/install-manifest.json') continue;
      out.push(relPath);
    }
  }
  return out;
}

const files = walk(ROOT).sort();
const hashes = {};
for (const rel of files) {
  hashes[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
}
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const manifest = {
  schemaVersion: 1,
  version: pkg.version,
  source: 'workspace (no git)',
  generatedAt: new Date().toISOString(),
  files: hashes,
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`install-manifest: ${files.length} files, version ${pkg.version} -> ${OUT}`);
