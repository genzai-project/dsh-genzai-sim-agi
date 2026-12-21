/**
 * @file lib/security-state.js
 * @role 安全模式的落盘与审计：开发者模式、临时放行、安全事件
 * @exports MODE_FILE, EVENTS_FILE, modePathMasked, eventsPathMasked, readMode, writeMode,
 *          setDeveloperMode, setExposureAck, recordEvent, eventsTail, resetSecurityStateCache
 * @depends paths.js, ../../../src/security-policy.js, ../../../src/security-events.js
 * @note 文件都在项目 `state/`（发布清单已排除），**不进 config.json**：
 *       那边有 DPAPI 密文与并发合并，安全开关不该挤进去给自己找麻烦。
 *       事件写入统一走 `src/security-events.js`——桥接进程写的是同一种格式，
 *       否则「安全与隐私」页会一半读得到、一半读不到。
 * @ai 改这里前：① 事件里永远不许出现令牌/聊天原文；② 写盘必须原子 + 读缓存按 mtime；
 *     ③ `security-events.jsonl` 是审计，不允许被「删除我的数据」清掉（见 src/data-inventory.js）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { QQ_STATE_DIR, maskPath } from './paths.js';
import {
  defaultMode, nextDevMode, nextExposureAck, normalizeMode,
} from '../../../src/security-policy.js';
import {
  appendSecurityEvent, readSecurityEvents, securityEventsPath,
} from '../../../src/security-events.js';

export const MODE_FILE = path.join(QQ_STATE_DIR, 'security-mode.json');
export const EVENTS_FILE = securityEventsPath(QQ_STATE_DIR);

/** 事件条数上限（读尾巴时用）。 */
const EVENTS_TAIL_DEFAULT = 20;

export function modePathMasked() {
  return maskPath(MODE_FILE);
}

export function eventsPathMasked() {
  return maskPath(EVENTS_FILE);
}

let modeCache = null; // { key, value }
let modeMissingCache = null; // { key, value }（文件不存在也要缓存，避免每次 stat）

function statKey(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function ensureStateDir() {
  try { fs.mkdirSync(QQ_STATE_DIR, { recursive: true }); } catch {}
}

/** 原子写：同目录临时文件 + rename；Windows 上 rename 覆盖失败时退回 copy+unlink。 */
function writeFileAtomic(file, text) {
  ensureStateDir();
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
    return;
  } catch {
    // 目标被占用/杀软扫描时 rename 可能 EPERM：退回直接覆盖，最后清掉临时文件。
    try { fs.copyFileSync(tmp, file); } finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
  }
}

/**
 * 读安全模式（带 mtime 缓存）。
 * 文件不存在/读坏/格式不对 → 返回默认值，并让上层据此显示「默认关」而不是报错。
 */
export function readMode({ fresh = false } = {}) {
  const key = statKey(MODE_FILE);
  if (!fresh) {
    if (modeCache && modeCache.key === key) return modeCache.value;
    if (modeMissingCache && modeMissingCache.key === key) return modeMissingCache.value;
  }
  if (key === 'missing') {
    const value = defaultMode();
    modeMissingCache = { key, value };
    modeCache = { key, value };
    return value;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(MODE_FILE, 'utf8'));
    const value = normalizeMode(raw);
    modeCache = { key, value };
    return value;
  } catch {
    const value = defaultMode();
    modeCache = { key, value };
    return value;
  }
}

/** 写安全模式（传完整对象；调用方用 set* 系列更安全）。 */
export function writeMode(next) {
  const value = normalizeMode(next);
  writeFileAtomic(MODE_FILE, `${JSON.stringify(value, null, 2)}\n`);
  modeCache = { key: statKey(MODE_FILE), value };
  return value;
}

/**
 * 追加一条安全事件（格式由 src/security-events.js 统一，桥接也写这一份）。
 * @param {{action:string, note?:string, meta?:object, at?:number}} input
 */
export function recordEvent({ action, note = '', meta = {}, at = Date.now() } = {}) {
  return appendSecurityEvent(QQ_STATE_DIR, { action, note, meta, at });
}

/**
 * 读最近 N 条事件（新的在后）。
 * @param {number} limit
 */
export function eventsTail(limit = EVENTS_TAIL_DEFAULT) {
  return readSecurityEvents(QQ_STATE_DIR, limit);
}

/** 开/关开发者模式（校验 + 落盘 + 审计一步完成）。 */
export function setDeveloperMode({ enabled, note, at = Date.now() } = {}) {
  const clean = nextDevMode({ enabled, note });
  const current = readMode({ fresh: true });
  const next = {
    ...current,
    developerMode: {
      enabled: clean.enabled,
      enabledAt: clean.enabled ? new Date(Number(at) || Date.now()).toISOString() : null,
      note: clean.note || current.developerMode.note,
    },
  };
  const saved = writeMode(next);
  recordEvent({
    action: clean.enabled ? 'dev-mode-on' : 'dev-mode-off',
    note: clean.note,
    meta: { source: 'gui' },
    at,
  });
  return saved;
}

/** 临时放行外网可达（到期自动失效）。 */
export function setExposureAck({ hours, note, at = Date.now() } = {}) {
  const clean = nextExposureAck({ hours, note });
  const current = readMode({ fresh: true });
  const until = (Number(at) || Date.now()) + clean.hours * 60 * 60 * 1000;
  const saved = writeMode({
    ...current,
    exposureAck: { until, hours: clean.hours, note: clean.note },
  });
  recordEvent({
    action: 'exposure-ack',
    note: clean.note,
    meta: { hours: clean.hours, until: new Date(until).toISOString() },
    at,
  });
  return saved;
}

/** 测试用：清掉读缓存。 */
export function resetSecurityStateCache() {
  modeCache = null;
  modeMissingCache = null;
}
