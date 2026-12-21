/**
 * @file src/integrity.js
 * @role 本体文件指纹：只读扫描 + 与基线/发布清单比对。
 * @exports INTEGRITY_SCOPES, normalizeRelPath, listIntegrityFiles, sha256File,
 *          buildIntegrityBaseline, compareIntegrity, manifestBaseline, integrityReport
 *
 * 只返回相对路径与计数，不返回文件内容；调用方负责把它放进安全报告。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 只扫真正会影响运行的代码/预设/启动器；docs/scripts 不算“本体”。 */
export const INTEGRITY_SCOPES = Object.freeze([
  'src/',
  'plugins/dsh-genzai-sim-agi/lib/',
  'dsh/',
  'start.bat',
  'start-with-dsh-port.bat',
  'restart.bat',
  'package.json',
]);

const MAX_FILES = 5000;
const MAX_LIST = 50;

export function normalizeRelPath(file) {
  return String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function inScopes(rel) {
  const p = normalizeRelPath(rel);
  return INTEGRITY_SCOPES.some((scope) => (scope.endsWith('/') ? p.startsWith(scope) : p === scope));
}

/** 遍历 scopes，返回相对路径数组（排序）。 */
export function listIntegrityFiles(root, scopes = INTEGRITY_SCOPES) {
  const out = [];
  const walk = (dir, relBase) => {
    if (out.length >= MAX_FILES) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) return;
      if (['node_modules', '.git', 'data', '_work'].includes(entry.name)) continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (inScopes(`${rel}/`)) walk(abs, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!inScopes(rel)) continue;
      out.push(normalizeRelPath(rel));
    }
  };
  for (const scope of scopes) {
    if (scope.endsWith('/')) walk(path.join(root, scope.replace(/\/$/, '')), scope.replace(/\/$/, ''));
    else {
      const abs = path.join(root, scope);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) out.push(normalizeRelPath(scope));
    }
  }
  return [...new Set(out)].sort();
}

export function sha256File(root, rel) {
  try {
    const buf = fs.readFileSync(path.join(root, rel));
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return '';
  }
}

/**
 * 生成基线对象（不落盘）。
 * @returns {{version:number, createdAt:string, source:string, versionTag:string, files:Record<string,string>}}
 */
export function buildIntegrityBaseline(root, { versionTag = '', source = 'local-baseline', now = new Date() } = {}) {
  const files = {};
  for (const rel of listIntegrityFiles(root)) {
    const hash = sha256File(root, rel);
    if (hash) files[rel] = hash;
  }
  return {
    version: 1,
    createdAt: now.toISOString(),
    source,
    versionTag: String(versionTag || ''),
    files,
  };
}

/**
 * 与基线比对。
 * @param {string} root
 * @param {{files?:Record<string,string>}|null} baseline
 */
export function compareIntegrity(root, baseline, { maxList = MAX_LIST } = {}) {
  const expected = baseline && baseline.files && typeof baseline.files === 'object' ? baseline.files : null;
  if (!expected) return { status: 'unknown', total: 0, changed: [], added: [], removed: [], truncated: false };
  const current = new Map();
  for (const rel of listIntegrityFiles(root)) {
    const hash = sha256File(root, rel);
    if (hash) current.set(rel, hash);
  }
  const changed = [];
  const removed = [];
  let total = 0;
  for (const [rel, hash] of Object.entries(expected)) {
    if (!inScopes(rel)) continue;
    total += 1;
    if (!current.has(rel)) { removed.push({ path: rel }); continue; }
    if (current.get(rel) !== hash) changed.push({ path: rel });
  }
  const added = [];
  for (const rel of current.keys()) {
    if (!(rel in expected)) added.push({ path: rel });
  }
  const all = [...changed, ...added, ...removed];
  return {
    status: all.length ? 'drift' : 'ok',
    total,
    changed: changed.slice(0, maxList),
    added: added.slice(0, maxList),
    removed: removed.slice(0, maxList),
    counts: { changed: changed.length, added: added.length, removed: removed.length },
    truncated: changed.length + added.length + removed.length > maxList,
  };
}

/** 从发布清单（release/install-manifest.json）取同一范围的基线。 */
export function manifestBaseline(root, manifest, { maxFiles = MAX_FILES } = {}) {
  if (!manifest || !manifest.files || typeof manifest.files !== 'object') return null;
  const files = {};
  let count = 0;
  for (const [rel, hash] of Object.entries(manifest.files)) {
    if (!inScopes(rel)) continue;
    if (count >= maxFiles) break;
    if (typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash)) { files[normalizeRelPath(rel)] = hash; count += 1; }
  }
  if (!Object.keys(files).length) return null;
  return {
    version: 1,
    createdAt: String(manifest.generatedAt ?? ''),
    source: 'release-manifest',
    versionTag: String(manifest.version ?? ''),
    files,
  };
}

/**
 * 统一报告：本地基线优先，其次发布清单；都没有就是 unknown。
 * @param {{root:string, stateDir:string, manifest?:object|null, versionTag?:string, now?:Date}} opts
 */
export function integrityReport({ root, stateDir, manifest = null, versionTag = '', now = new Date() } = {}) {
  const baselineFile = path.join(String(stateDir || ''), 'integrity-baseline.json');
  let baseline = null;
  let source = 'none';
  try {
    const parsed = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
    if (parsed && parsed.files && typeof parsed.files === 'object') { baseline = parsed; source = 'local-baseline'; }
  } catch {}
  if (!baseline) {
    baseline = manifestBaseline(root, manifest);
    if (baseline) source = 'release-manifest';
  }
  const comparison = compareIntegrity(root, baseline);
  return {
    ...comparison,
    source,
    baselineAt: baseline?.createdAt ?? '',
    baselineVersion: baseline?.versionTag ?? '',
    currentVersion: String(versionTag || ''),
    checkedAt: now.toISOString(),
  };
}
