/**
 * @file lib/privacy-data.js
 * @role 「我的数据」服务：清单 / 导出（脱敏）/ 归档删除（可恢复）/ 恢复 / 日志内容开关
 * @exports createPrivacyDataService
 * @depends paths.js, ../src 的 data-inventory / security-events / log-content-policy / privacy
 * @note 三条硬约束：
 *   1. 导出**永不含密钥值**：配置 JSON 按 SECRET_PATHS 换成 `<已配置>`；文本命中严重隐私规则就按位脱敏。
 *   2. 「删除」永远是**归档**：移到 `trash/<时间戳>/` + manifest，可恢复；`security` 组不允许动。
 *   3. 角色/记忆/会话/日志在桥接运行时不允许归档（409），避免边写边搬。
 * @ai 改这里前：① 任何新动作都要写安全事件；② 恢复不能覆盖现有文件；③ 单文件/总量上限别取消。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  BACKUP_DIR, DATA_HOME, MEMORY_DIR, QQBOT_ROOT, QQ_STATE_DIR, STATE_DIR, maskPath,
} from './paths.js';
import { SECRET_PATHS } from './store.js';
import { scanText } from './privacy.js';
import {
  DATA_GROUPS, buildInventory, collectGroupFiles, summarizeFiles,
} from '../../../src/data-inventory.js';
import { appendSecurityEvent } from '../../../src/security-events.js';
import {
  normalizeLogContentMode, readLogContentMode, writeLogContentMode, logContentLabel,
} from '../../../src/log-content-policy.js';

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
/** 这些组在桥接运行时不许归档：边写边搬会丢数据。 */
const NEEDS_BRIDGE_STOPPED = new Set(['characters', 'memory', 'conversations', 'logs', 'backups']);

function stamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function isTextFile(file) {
  return /\.(?:md|txt|json|jsonl|log|yml|yaml|csv|ini|conf)$/i.test(file);
}

function pathsOf() {
  return {
    data: DATA_HOME,
    state: QQ_STATE_DIR,
    program: QQBOT_ROOT,
  };
}

function rootKeyOf(base, roots) {
  const resolved = path.resolve(String(base ?? ''));
  for (const [key, value] of Object.entries(roots)) {
    if (value && path.resolve(value) === resolved) return key;
  }
  return '';
}

function safeRel(rel) {
  const text = String(rel ?? '').split(path.sep).join('/');
  if (!text || text.startsWith('/') || text.includes('..')) return '';
  return text;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function bridgeRunning() {
  try { return fs.existsSync(path.join(QQ_STATE_DIR, 'bridge.lock')); } catch { return false; }
}

/** 配置 JSON 的密钥字段脱敏（只换值，不动结构）。 */
function maskConfigJson(raw) {
  try {
    const data = JSON.parse(raw);
    let masked = 0;
    const walk = (node, prefix) => {
      if (!node || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node)) {
        const next = prefix ? `${prefix}.${key}` : key;
        if (value && typeof value === 'object') { walk(value, next); continue; }
        if (SECRET_PATHS.has(next) && value !== '' && value !== null && value !== undefined) {
          node[key] = '<已配置>';
          masked += 1;
        }
      }
    };
    walk(data, '');
    return { text: `${JSON.stringify(data, null, 2)}\n`, masked };
  } catch {
    return { text: '[配置文件不是合法 JSON，未导出内容]\n', masked: 0 };
  }
}

/** 文本按隐私规则按位脱敏（严重命中才处理）。 */
function redactTextForExport(raw) {
  const scan = scanText(raw);
  const severe = (scan.hits ?? []).filter((hit) => hit.severe && Number.isInteger(hit.index) && hit.raw);
  if (!severe.length) return { text: raw, masked: 0 };
  let text = raw;
  for (const hit of [...severe].sort((a, b) => b.index - a.index)) {
    text = `${text.slice(0, hit.index)}[已脱敏:${hit.label}]${text.slice(hit.index + hit.raw.length)}`;
  }
  return { text, masked: severe.length };
}

/**
 * @param {{ readUnified?:Function, pluginLog?:Function }} deps
 */
export function createPrivacyDataService({ pluginLog = () => {} } = {}) {
  function roots() {
    return pathsOf();
  }

  function record(event) {
    try { appendSecurityEvent(QQ_STATE_DIR, event); } catch {}
  }

  function exportDir() { return path.join(STATE_DIR, 'exports'); }
  function trashDir() { return path.join(STATE_DIR, 'trash'); }

  function listExports() {
    try {
      return fs.readdirSync(exportDir(), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && STAMP_RE.test(entry.name))
        .sort((a, b) => b.name.localeCompare(a.name))
        .slice(0, 10)
        .map((entry) => {
          const dir = path.join(exportDir(), entry.name);
          let manifest = null;
          try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'export.json'), 'utf8')); } catch {}
          return {
            id: entry.name,
            path: maskPath(dir),
            at: manifest?.createdAt ?? '',
            groups: Array.isArray(manifest?.groups) ? manifest.groups : [],
            files: Number(manifest?.files?.length ?? 0),
            bytes: Number(manifest?.bytes ?? 0),
            masked: Number(manifest?.masked ?? 0),
          };
        });
    } catch { return []; }
  }

  function listTrash() {
    try {
      return fs.readdirSync(trashDir(), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && STAMP_RE.test(entry.name))
        .sort((a, b) => b.name.localeCompare(a.name))
        .slice(0, 20)
        .map((entry) => {
          const dir = path.join(trashDir(), entry.name);
          let manifest = null;
          try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch {}
          return {
            id: entry.name,
            path: maskPath(dir),
            at: manifest?.createdAt ?? '',
            groups: Array.isArray(manifest?.groups) ? manifest.groups : [],
            files: Number(manifest?.files?.length ?? 0),
            bytes: Number(manifest?.bytes ?? 0),
          };
        });
    } catch { return []; }
  }

  function status() {
    const mode = readLogContentMode(QQ_STATE_DIR);
    return {
      ok: true,
      ...buildInventory({ roots: roots(), maskPath }),
      logContent: { mode, label: logContentLabel(mode) },
      trash: listTrash(),
      exports: listExports(),
      bridgeRunning: bridgeRunning(),
      limits: { maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES },
    };
  }

  function selectedGroups(ids) {
    const wanted = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
    return DATA_GROUPS.filter((group) => (wanted ? wanted.has(group.id) : true));
  }

  function runExport(groupIds) {
    const groups = selectedGroups(groupIds);
    const at = new Date();
    const id = stamp(at);
    const dir = path.join(exportDir(), id);
    ensureDir(dir);
    const files = [];
    const skipped = [];
    let bytes = 0;
    let masked = 0;
    const rootsMap = roots();
    for (const group of groups) {
      for (const file of collectGroupFiles(group.id, rootsMap)) {
        if (file.bytes > MAX_FILE_BYTES) { skipped.push({ group: group.id, rel: file.rel, reason: '单文件超过 50MB' }); continue; }
        if (bytes + file.bytes > MAX_TOTAL_BYTES) { skipped.push({ group: group.id, rel: file.rel, reason: '总量超过 200MB' }); continue; }
        const dest = path.join(dir, group.id, rootKeyOf(file.base, rootsMap), ...file.rel.split('/'));
        try {
          ensureDir(path.dirname(dest));
          if (isTextFile(file.path)) {
            const raw = fs.readFileSync(file.path, 'utf8');
            let text = raw;
            if (group.id === 'config' && /\.json$/i.test(file.path)) {
              const result = maskConfigJson(raw);
              text = result.text;
              masked += result.masked;
            } else {
              const result = redactTextForExport(raw);
              text = result.text;
              masked += result.masked;
            }
            fs.writeFileSync(dest, text, 'utf8');
          } else {
            fs.copyFileSync(file.path, dest);
          }
          bytes += file.bytes;
          files.push({ group: group.id, root: rootKeyOf(file.base, rootsMap), rel: file.rel, bytes: file.bytes });
        } catch (error) {
          skipped.push({ group: group.id, rel: file.rel, reason: String(error?.message ?? error).slice(0, 120) });
        }
      }
    }
    const manifest = {
      version: 1,
      createdAt: at.toISOString(),
      groups: groups.map((group) => group.id),
      files,
      skipped,
      bytes,
      masked,
      note: '导出不含密钥值；命中的隐私文本按位替换为 [已脱敏:标签]。',
    };
    fs.writeFileSync(path.join(dir, 'export.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    record({
      action: 'data-export',
      note: `导出 ${files.length} 个文件（脱敏 ${masked} 处）`,
      meta: { groups: manifest.groups.join(','), files: files.length, bytes, masked },
    });
    return { ok: true, id, path: maskPath(dir), files: files.length, bytes, masked, skipped: skipped.slice(0, 20), totalSkipped: skipped.length };
  }

  function runArchive(groupIds, { confirm } = {}) {
    if (confirm !== true) return { ok: false, status: 400, code: 'DATA_CONFIRM', error: '归档删除需要 confirm:true', hint: '这是"移到 trash 并保留清单"，不是真删；确认后再调用。', };
    const groups = selectedGroups(groupIds);
    const protectedGroups = groups.filter((group) => group.protected);
    if (protectedGroups.length) {
      return { ok: false, status: 400, code: 'DATA_PROTECTED', error: `这些分组不能归档：${protectedGroups.map((g) => g.label).join('、')}`, hint: '安全模式与审计要留着，才能在页面里解释"当时谁动过什么"。' };
    }
    if (bridgeRunning() && groups.some((group) => NEEDS_BRIDGE_STOPPED.has(group.id))) {
      return { ok: false, status: 409, code: 'BRIDGE_RUNNING', error: '桥接正在运行，不能归档这些分组', hint: '先停掉桥接再归档（日志/角色/记忆会被持续写入）；缓存可在运行时归档。' };
    }
    const at = new Date();
    const id = stamp(at);
    const dir = path.join(trashDir(), id);
    ensureDir(dir);
    const rootsMap = roots();
    const moved = [];
    let bytes = 0;
    for (const group of groups) {
      for (const file of collectGroupFiles(group.id, rootsMap)) {
        const rel = safeRel(file.rel);
        if (!rel) continue;
        const rootKey = rootKeyOf(file.base, rootsMap);
        if (!rootKey) continue;
        const dest = path.join(dir, group.id, rootKey, ...rel.split('/'));
        try {
          ensureDir(path.dirname(dest));
          try {
            fs.renameSync(file.path, dest);
          } catch {
            fs.copyFileSync(file.path, dest);
            fs.rmSync(file.path, { force: true });
          }
          bytes += file.bytes;
          moved.push({ group: group.id, root: rootKey, rel, bytes: file.bytes });
        } catch (error) {
          pluginLog('[privacy-data] 归档失败：', String(error?.message ?? error));
        }
      }
      // 尽力清掉空目录（只在源根内，失败无所谓）。
      for (const item of group.items) {
        if (item.kind !== 'dir') continue;
        const base = rootsMap[item.root];
        if (!base) continue;
        pruneEmptyDirs(path.join(base, item.path));
      }
    }
    const manifest = {
      version: 1,
      createdAt: at.toISOString(),
      groups: groups.map((group) => group.id),
      files: moved,
      bytes,
      note: '这是归档，不是真删；restore 可以把文件搬回原位（目标已存在时写成 .restored-时间）。',
    };
    fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    record({
      action: 'data-archive',
      note: `归档 ${moved.length} 个文件`,
      meta: { groups: manifest.groups.join(','), files: moved.length, bytes },
    });
    return { ok: true, id, path: maskPath(dir), groups: manifest.groups, files: moved.length, bytes };
  }

  function pruneEmptyDirs(dir) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    let empty = true;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!pruneEmptyDirs(path.join(dir, entry.name))) empty = false;
      } else {
        empty = false;
      }
    }
    if (empty) { try { fs.rmdirSync(dir); return true; } catch { return false; } }
    return false;
  }

  function runRestore(id) {
    const key = String(id ?? '').trim();
    if (!STAMP_RE.test(key)) return { ok: false, status: 400, code: 'TRASH_ID', error: '归档 id 不合法', hint: '从列表里选一个归档。' };
    const dir = path.join(trashDir(), key);
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch {}
    if (!manifest || !Array.isArray(manifest.files)) {
      return { ok: false, status: 404, code: 'TRASH_NOT_FOUND', error: '找不到这个归档', hint: '刷新列表后重试。' };
    }
    const rootsMap = roots();
    const at = stamp(new Date());
    let restored = 0;
    const conflicts = [];
    const missing = [];
    for (const entry of manifest.files) {
      const group = DATA_GROUPS.find((item) => item.id === entry.group);
      if (!group) continue;
      const item = group.items.find((candidate) => String(entry.rel).startsWith(`${candidate.path}/`) || entry.rel === candidate.path);
      if (!item) { missing.push(entry.rel); continue; }
      const base = rootsMap[entry.root || item.root];
      if (!base) { missing.push(entry.rel); continue; }
      const rel = safeRel(entry.rel);
      if (!rel) continue;
      const src = path.join(dir, entry.group, String(entry.root || item.root), ...rel.split('/'));
      let dest = path.join(base, ...rel.split('/'));
      if (!path.resolve(dest).startsWith(path.resolve(base))) { missing.push(entry.rel); continue; }
      if (fs.existsSync(dest)) {
        dest = `${dest}.restored-${at}`;
        conflicts.push(entry.rel);
      }
      try {
        ensureDir(path.dirname(dest));
        fs.copyFileSync(src, dest);
        restored += 1;
      } catch (error) {
        missing.push(entry.rel);
        pluginLog('[privacy-data] 恢复失败：', String(error?.message ?? error));
      }
    }
    record({
      action: 'data-restore',
      note: `恢复 ${restored} 个文件`,
      meta: { id: key, restored, conflicts: conflicts.length },
    });
    return { ok: true, id: key, restored, conflicts: conflicts.slice(0, 10), currentConflicts: conflicts.length, failed: missing.slice(0, 10) };
  }

  function setLogContent(mode) {
    const value = writeLogContentMode(QQ_STATE_DIR, normalizeLogContentMode(mode));
    record({ action: 'log-content-set', note: logContentLabel(value), meta: { mode: value } });
    return { ok: true, logContent: { mode: value, label: logContentLabel(value) } };
  }

  return { status, exportData: runExport, archiveData: runArchive, restoreData: runRestore, setLogContent, listTrash, listExports };
}
