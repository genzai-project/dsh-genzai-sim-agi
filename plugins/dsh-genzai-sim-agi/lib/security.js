/**
 * @file lib/security.js
 * @role 安全中心数据源：受保护文件清单、真实权限状态、外网可达、日志体检、加固动作；**永不返回密钥值**
 * @exports SECRET_FILES, ACL_TARGETS, securityReport, hardenSecrets
 * @depends paths.js, store.js, privacy.js, security-runtime.js, ../../src/state-acl.mjs
 * @note 新增受保护文件加进 `SECRET_FILES`；新增检查项 push 到 `buildChecks()`。
 * @ai 改这个文件前：① 先看上面的 @role 判断该不该改在这里；② 改完跑 `npm test`（插件目录）；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息。
 */
/**
 * security.js —— 安全中心的数据源（只读报告 + 一个显式的「加固」动作）。
 *
 * 为什么单独一个模块：
 *   · 设置页需要一个「我现在到底安全不安全」的单一结论，而不是散落在十几个文件里的
 *     隐含行为。本模块把它收敛成 checks[]（每项 ok/level/detail/hint/action）。
 *   · 报告**永远不返回密钥值**：只返回 configured 布尔、文件大小、权限位、以及
 *     日志/记忆里命中规则的**计数与标签**（不返回原文、不返回偏移）。
 *
 * 2026-11-21（P15-R1）改了三个「名不副实」的地方：
 *   1. Windows 上原来用 chmod 判断/加固，实际只影响只读位，页面会一直显示「仅本人」。
 *      现在用 `src/state-acl.mjs` 的 isHardened / hardenDir / hardenFile（icacls），
 *      查得到就如实报，查不到就报「无法判断」，不再假装安全。
 *   2. 新增「外网可达」结论（来自 security-runtime 的探测缓存）+ 开发者模式 + 安全事件。
 *   3. 加固动作逐项返回 before/after；失败就是失败，并附手工恢复命令。
 *
 * 依赖：只读 store.js / paths.js / privacy.js / security-runtime.js；不 import index.js（避免循环）。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  BACKUP_DIR, BILI_CONFIG, BILI_CRED, BILI_DIR, DSH_HOME, MEMORY_DIR, OWNER_BILI_CRED,
  PLUGIN_LOG, PLUGIN_ROOT, QQBOT_ROOT, QQ_CONFIG, QQ_STATE_DIR, STATE_DIR, UNIFIED_FILE,
  ensureDirs, maskPath,
} from './paths.js';
import { MASK, SECRET_PATHS } from './store.js';
import { PRIVACY_POLICY_VERSION, scanText } from './privacy.js';
import { isHardened, hardenDir, hardenFile, manualDirCommand } from '../../../src/state-acl.mjs';
import { memoryAccessSummary } from '../../../src/memory-access.js';
import { readSkillReports } from '../../../src/skill-reports.js';
import { characterPaths, readCurrentCharacter } from '../../../src/character-persona.js';
import {
  exposurePeek, securityGate, recentEvents, recordEvent,
} from './security-runtime.js';
import { readMode } from './security-state.js';
import { buildIntegrityBaseline, integrityReport } from '../../../src/integrity.js';

const APP_ROOT = QQBOT_ROOT;
const MANIFEST_FILE = path.join(APP_ROOT, 'release', 'install-manifest.json');
const INTEGRITY_BASELINE = path.join(QQ_STATE_DIR, 'integrity-baseline.json');

function readManifestSafe() {
  try { return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')); } catch { return null; }
}

function appVersionSafe() {
  try { return String(JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version ?? ''); } catch { return ''; }
}

/** 受保护文件清单：id 稳定（前端用它做 key），label 给人看，kind 决定展示措辞。 */
export const SECRET_FILES = [
  { id: 'qq-config', label: 'QQ 配置（SnowLuma token / 白名单）', file: () => QQ_CONFIG, kind: 'json' },
  { id: 'unified', label: '合体配置（跨域设置）', file: () => UNIFIED_FILE, kind: 'json' },
  { id: 'bili-config', label: 'B站 配置（cookie 引用 / 行为账本）', file: () => BILI_CONFIG, kind: 'json' },
  { id: 'bili-cred', label: 'B站 账号凭据（SESSDATA 等）', file: () => BILI_CRED, kind: 'json' },
  { id: 'owner-bili-cred', label: '主人 B站 只读凭据', file: () => OWNER_BILI_CRED, kind: 'json' },
];

/**
 * 需要收紧权限的目录：插件数据根 + 三个子目录 + 桥接状态目录。
 * 为什么不收紧项目根：那里有 .git / node_modules，动 ACL 会连带影响 git 与构建。
 */
export const ACL_TARGETS = [
  { id: 'data-root', label: '插件数据根（角色/记忆/配置）', dir: () => STATE_DIR },
  { id: 'memory', label: '记忆目录', dir: () => MEMORY_DIR },
  { id: 'bili', label: 'B站 数据目录', dir: () => BILI_DIR },
  { id: 'backups', label: '备份目录', dir: () => BACKUP_DIR },
  { id: 'bridge-state', label: '桥接状态目录（会话/日志/令牌）', dir: () => QQ_STATE_DIR },
];

const LOG_SCAN_BYTES = 256 * 1024;
const MAX_LOG_ARCHIVE_BYTES = 20 * 1024 * 1024;
/** ACL 结论缓存：一次 icacls 约几十毫秒，但页面轮询不该反复跑。 */
const ACL_CACHE_MS = 60_000;
let aclCache = { at: 0, value: null };

function statSafe(file) {
  try {
    const st = fs.statSync(file);
    return { exists: true, bytes: st.size, mode: st.mode & 0o777, mtime: st.mtime.toISOString() };
  } catch {
    return { exists: false, bytes: 0, mode: 0, mtime: null };
  }
}

/** 只回答「里面有没有密钥字段」，不读值。 */
function secretFieldCount(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(text);
    let hits = 0;
    const walk = (node, prefix) => {
      if (!node || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node)) {
        const next = prefix ? `${prefix}.${key}` : key;
        if (value && typeof value === 'object') { walk(value, next); continue; }
        if (SECRET_PATHS.has(next)) hits += 1;
      }
    };
    walk(data, '');
    return hits;
  } catch {
    return 0;
  }
}

/** 权限位：非 Windows 才有意义；Windows 交给 ACL 结论，不在这里编。 */
function permissionText(mode) {
  if (!mode) return '未知';
  const bits = (mode & 0o077) === 0 ? '仅本人' : '同组/其他用户可读';
  return `${bits}（${mode.toString(8).padStart(3, '0')}）`;
}

function readLogTail() {
  try {
    const st = fs.statSync(PLUGIN_LOG);
    const start = Math.max(0, st.size - LOG_SCAN_BYTES);
    const fd = fs.openSync(PLUGIN_LOG, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(LOG_SCAN_BYTES, st.size));
      fs.readSync(fd, buffer, 0, buffer.length, start);
      return buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function countMemoryFiles() {
  let files = 0;
  let bytes = 0;
  try {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        const st = statSafe(full);
        files += 1;
        bytes += st.bytes;
      }
    };
    walk(MEMORY_DIR);
  } catch {}
  return { files, bytes };
}

function trashStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * 把当前 plugin.log 归档到 `data/trash/<时间戳>/logs/data/plugin.log`，并让日志从空开始。
 * 归档格式与 privacy-data 的 restore 兼容：manifest.files[0] = {group:'logs', root:'data', rel:'plugin.log'}。
 * 失败时绝不清空原日志；成功/失败都写安全事件（recordEvent 由调用方容错）。
 * @returns {{ok:boolean, skipped?:string, id?:string, bytes?:number, path?:string, code?:string, error?:string, hint?:string}}
 */
export function archivePluginLog({ reason = '' } = {}) {
  const st = statSafe(PLUGIN_LOG);
  if (!st.exists) return { ok: true, skipped: 'missing', bytes: 0, hint: '还没有 plugin.log，不用归档' };
  if (st.bytes === 0) return { ok: true, skipped: 'empty', bytes: 0, hint: '日志已经是空的' };
  if (st.bytes > MAX_LOG_ARCHIVE_BYTES) {
    return {
      ok: false, code: 'LOG_ARCHIVE_TOO_LARGE',
      error: `日志 ${(st.bytes / 1024 / 1024).toFixed(1)}MB，超过 ${MAX_LOG_ARCHIVE_BYTES / 1024 / 1024}MB 上限`,
      hint: '先手动处理，或关掉 DSH 后再归档；本轮不会动原文件',
    };
  }
  const at = new Date();
  const id = trashStamp(at);
  const dir = path.join(STATE_DIR, 'trash', id);
  const dest = path.join(dir, 'logs', 'data', 'plugin.log');
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let bytes = 0;
    let moved = false;
    try {
      fs.renameSync(PLUGIN_LOG, dest);
      moved = true;
      bytes = statSafe(dest).bytes;
      // 迁移成功后新建空文件；下一次 pluginLog 写入会正常 append。
      try { fs.writeFileSync(PLUGIN_LOG, '', { mode: 0o600 }); } catch {}
    } catch {
      // 文件被占用时 rename 会失败：复制后截断，保留原路径。
      fs.copyFileSync(PLUGIN_LOG, dest);
      bytes = statSafe(dest).bytes;
      try { fs.truncateSync(PLUGIN_LOG, 0); } catch (error) {
        return {
          ok: false, code: 'LOG_ARCHIVE_TRUNCATE',
          error: '旧日志已备份到归档，但当前日志没清空',
          hint: `关掉 DSH 后再试；归档在「我的数据 → 归档」（${maskPath(dest)}）`,
        };
      }
    }
    const manifest = {
      version: 1,
      createdAt: at.toISOString(),
      groups: ['logs'],
      bytes,
      files: [{ group: 'logs', root: 'data', rel: 'plugin.log', bytes }],
      note: '日志归档，不是真删；可在「我的数据 → 归档」恢复。',
    };
    try {
      fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    } catch (error) {
      return {
        ok: false, code: 'LOG_ARCHIVE_MANIFEST',
        error: '日志已归档，但归档清单没写成，恢复列表可能看不到它',
        hint: '文件在 data/trash 下；下次重试会重新生成清单',
      };
    }
    try {
      recordEvent({ action: 'log-archive', note: `归档 plugin.log ${bytes} 字节${reason ? `（${reason}）` : ''}`, meta: { id, bytes, moved } });
    } catch {}
    return {
      ok: true, id, bytes, moved,
      path: maskPath(dest),
      hint: '旧日志已移到「我的数据 → 归档」，可恢复；新的 plugin.log 从空开始。',
    };
  } catch (error) {
    return {
      ok: false, code: 'LOG_ARCHIVE_FAILED',
      error: `归档日志失败：${String(error?.message ?? error)}`,
      hint: '没有清空原日志；检查文件是否被占用，或关掉 DSH 后重试。',
    };
  }
}

function aclAvailable() {
  if (process.platform !== 'win32') return false;
  try {
    const root = String(process.env.SystemRoot ?? '').trim();
    // 没有 SystemRoot（极少见）时不在这里判死：交给 isHardened 自己失败成 null。
    if (!root) return true;
    return fs.existsSync(path.join(root, 'System32', 'icacls.exe'));
  } catch {
    return false;
  }
}

/**
 * 每个目录的真实权限结论。
 * - Windows：isHardened（icacls；没有继承 ACE 且没有宽松主体）
 * - 其他平台：mode & 0o077
 * - 目录不存在：状态 'missing'（中性，不是风险）
 * @returns {Array<{id:string,label:string,path:string,exists:boolean,hardened:boolean|null,detail:string}>}
 */
export function aclStatus({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && aclCache.value && now - aclCache.at < ACL_CACHE_MS) return aclCache.value;
  const value = ACL_TARGETS.map((item) => {
    const dir = item.dir();
    const st = statSafe(dir);
    if (!st.exists) {
      return { id: item.id, label: item.label, path: maskPath(dir), exists: false, hardened: null, detail: '目录还没创建' };
    }
    if (process.platform !== 'win32') {
      const hardened = (st.mode & 0o077) === 0;
      return { id: item.id, label: item.label, path: maskPath(dir), exists: true, hardened, detail: hardened ? 'chmod 仅本人' : '同组/其他用户可读' };
    }
    if (!aclAvailable()) {
      return { id: item.id, label: item.label, path: maskPath(dir), exists: true, hardened: null, detail: 'icacls 不可用，无法判断' };
    }
    const hardened = isHardened(dir) === true;
    return {
      id: item.id, label: item.label, path: maskPath(dir), exists: true, hardened,
      detail: hardened ? 'Windows ACL：仅本人/SYSTEM/管理员' : 'Windows ACL：其他账号可能可读',
    };
  });
  aclCache = { at: now, value };
  return value;
}

function buildChecks({ secrets, logHits, state, acl, exposure, gate, mode }) {
  const checks = [];
  const configured = secrets.filter((s) => s.configured);
  const loose = secrets.filter((s) => s.configured && s.permissive);
  const unhardenedDirs = acl.filter((item) => item.exists && item.hardened === false);
  const unknownDirs = acl.filter((item) => item.exists && item.hardened === null);

  checks.push({
    id: 'exposure',
    level: exposure.status === 'exposed' ? 'high' : exposure.status === 'unknown' ? 'low' : 'info',
    title: '外网可达',
    ok: exposure.status !== 'exposed',
    detail: exposure.status === 'exposed'
      ? gate.reason || `有本机地址能连到端口 ${exposure.port}`
      : exposure.status === 'unknown'
        ? '还没确认（拿不到端口或探测失败）；这不等于安全'
        : `只对本机开放${exposure.port ? `（端口 ${exposure.port}）` : ''}`,
    hint: exposure.status === 'exposed'
      ? gate.hint
      : exposure.status === 'unknown'
        ? '确认 DSH 正常运行后点「重新检测」；仍无法确认时，请看 DSH 自己的监听设置。'
        : '',
    action: '',
  });

  checks.push({
    id: 'acl',
    level: unhardenedDirs.length ? 'high' : 'info',
    title: '文件权限',
    ok: unhardenedDirs.length === 0,
    detail: unhardenedDirs.length
      ? `${unhardenedDirs.length} 个目录其他账号可能可读：${unhardenedDirs.map((item) => item.label).join('、')}`
      : unknownDirs.length
        ? `${acl.length - unknownDirs.length} 个目录已收紧；${unknownDirs.length} 个无法判断（${unknownDirs.map((item) => item.label).join('、')}）`
        : `${acl.length} 个目录都是仅本人可读写`,
    hint: unhardenedDirs.length ? '点「立即加固」用系统权限收紧到仅本人；不会改任何文件内容。' : '',
    action: unhardenedDirs.length ? 'harden' : '',
  });

  checks.push({
    id: 'secret-files',
    level: loose.length ? 'high' : 'info',
    title: '配置里的密钥',
    ok: loose.length === 0,
    detail: loose.length
      ? `${loose.length} 个文件除本人外还可读：${loose.map((s) => s.label).join('、')}`
      : configured.length
        ? `${configured.length} 个文件保存了密钥，权限仅本人（或平台不支持权限位）`
        : '还没有保存任何密钥',
    hint: loose.length ? '点「立即加固」把权限收紧到仅本人可读写。' : '',
    action: loose.length ? 'harden' : '',
  });

  const severeLogHits = logHits.filter((hit) => hit.severe);
  checks.push({
    id: 'log-leak',
    level: severeLogHits.length ? 'high' : logHits.length ? 'low' : 'info',
    title: '日志里的敏感信息',
    ok: logHits.length === 0,
    detail: severeLogHits.length
      ? `plugin.log 最近 ${Math.round(LOG_SCAN_BYTES / 1024)}KB 命中 ${severeLogHits.length} 处严重项：${[...new Set(severeLogHits.map((h) => h.label))].join('、')}`
      : logHits.length
        ? `plugin.log 最近 ${Math.round(LOG_SCAN_BYTES / 1024)}KB 有 ${logHits.length} 处隐私痕迹（${[...new Set(logHits.map((h) => h.label))].join('、')}），未命中密钥/证件/住址`
        : '最近日志里没有命中隐私规则',
    hint: severeLogHits.length
      ? '不要直接分享 plugin.log；点「归档日志」把旧日志移到可恢复的归档，或到「我的数据」把旧日志归档。'
      : logHits.length
        ? 'IP/账号这类痕迹不等于泄漏；点「归档日志」可把旧日志移到可恢复的归档，分享日志前先搜一下。'
        : '',
    action: logHits.length ? 'archive-log' : '',
  });

  checks.push({
    id: 'developer-mode',
    level: mode.developerMode.enabled ? 'medium' : 'info',
    title: '开发调试放行',
    ok: !mode.developerMode.enabled,
    detail: mode.developerMode.enabled
      ? `已开启（${mode.developerMode.enabledAt ?? '时间未知'}）${mode.developerMode.note ? `：${mode.developerMode.note}` : ''}`
      : '关闭（推荐保持关闭）',
    hint: mode.developerMode.enabled
      ? '只放行「外网可达」这条检查；不等于给 AI 开发权限，开发完记得关掉。'
      : '只有在这台开发机上、需要放行外网可达做调试时才开；开了会有全站红色横幅，但不等于给 AI 开发权限。',
    action: '',
  });

  checks.push({
    id: 'state-dir',
    level: state.exists ? 'info' : 'low',
    title: '运行时数据目录',
    ok: state.exists,
    detail: state.exists
      ? `${state.files} 个文件 · ${(state.bytes / 1024 / 1024).toFixed(1)} MB · 备份 ${state.backups} 份`
      : '状态目录还没创建（首次启动才建）',
    hint: '备份目录只保留最近若干份；要长期留存请自己复制出去。',
    action: '',
  });

  return checks;
}

/**
 * 生成安全中心报告。
 * P76-S8：旧扩展系统退场，不再有「扩展的权限」检查项/字段；能力适配器标准由独立校验器与能力页状态负责。
 * @param {{ freshAcl?: boolean }} options
 */
export function securityReport({ freshAcl = false } = {}) {
  const acl = aclStatus({ fresh: freshAcl });
  const mode = readMode();
  const exposure = exposurePeek();
  const gate = securityGate();
  const events = recentEvents(10);
  const allEvents = recentEvents(200);
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const withinDay = allEvents.filter((item) => {
    const at = Date.parse(String(item.at ?? ''));
    return Number.isFinite(at) && at >= dayAgo;
  });
  const lockouts = withinDay.filter((item) => item.action === 'auth-throttled');
  const lastOf = (action) => allEvents.filter((item) => item.action === action).at(-1)?.at ?? '';
  const attack = {
    lockouts24h: lockouts.length,
    lastLockoutAt: lockouts.at(-1)?.at ?? '',
    lastHardenAt: lastOf('harden'),
    lastBaselineAt: lastOf('integrity-baseline'),
    devModeOnAt: lastOf('dev-mode-on'),
    suspicious: lockouts.length > 0,
  };
  const integrity = integrityReport({
    root: APP_ROOT,
    stateDir: QQ_STATE_DIR,
    manifest: readManifestSafe(),
    versionTag: appVersionSafe(),
  });

  const secrets = SECRET_FILES.map((item) => {
    const file = item.file();
    const st = statSafe(file);
    const fields = st.exists && item.kind === 'json' ? secretFieldCount(file) : 0;
    // Windows 上文件权限跟着目录 ACL 走；项目根的 config.json 由「立即加固」单独 hardenFile。
    const perm = process.platform === 'win32'
      ? (st.exists ? 'ACL（见文件权限）' : '无文件')
      : permissionText(st.mode);
    return {
      id: item.id,
      label: item.label,
      kind: item.kind,
      // 路径一律脱敏：只给 $DSH_HOME / %USERPROFILE% 形式，避免截图泄露真实目录。
      path: maskPath(file),
      configured: st.exists && (item.kind === 'json' ? fields > 0 : st.bytes > 0),
      secretFields: fields,
      bytes: st.bytes,
      mode: st.mode,
      permission: perm,
      permissive: process.platform !== 'win32' && st.exists && (st.mode & 0o077) !== 0,
      updatedAt: st.mtime,
    };
  });

  const logText = readLogTail();
  const logScan = scanText(logText);
  const logHits = logScan.hits.map((hit) => ({ kind: hit.kind, label: hit.label, severe: hit.severe !== false }));

  const stateStat = statSafe(STATE_DIR);
  let stateFiles = 0;
  let stateBytes = 0;
  let backups = 0;
  try {
    for (const entry of fs.readdirSync(STATE_DIR, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === 'backups') { try { backups = fs.readdirSync(path.join(STATE_DIR, entry.name)).length; } catch {} }
        continue;
      }
      const st = statSafe(path.join(STATE_DIR, entry.name));
      stateFiles += 1;
      stateBytes += st.bytes;
    }
  } catch {}

  const memory = countMemoryFiles();
  const state = { exists: stateStat.exists, files: stateFiles, bytes: stateBytes, backups };
  const checks = buildChecks({ secrets, logHits, state, acl, exposure, gate, mode });
  const integrityCheck = (() => {
    if (integrity.status === 'ok') {
      return {
        id: 'integrity', level: 'ok', title: '本体文件', ok: true,
        detail: `与${integrity.source === 'release-manifest' ? '发布清单' : '本地基线'}一致（${integrity.total} 个文件）`,
        hint: '代码/预设/启动器没有被改过；本地基线可在高级里重建。', action: '',
      };
    }
    if (integrity.status === 'drift') {
      const c = integrity.counts ?? {};
      return {
        id: 'integrity', level: 'warn', title: '本体文件', ok: false,
        detail: `与基线不同：改 ${c.changed ?? 0} · 新增 ${c.added ?? 0} · 删除 ${c.removed ?? 0}`,
        hint: '如果这是你自己升级/改代码，属正常；点「重建基线」把当前状态记为新的基线。',
        action: 'rebaseline',
      };
    }
    return {
      id: 'integrity', level: 'low', title: '本体文件', ok: false,
      detail: '无法确认：还没有本地基线，也没有可用的发布清单',
      hint: '第一次使用先「重建基线」；以后就能发现代码被改。', action: 'rebaseline',
    };
  })();
  checks.unshift(integrityCheck);
  const memoryAccess = (() => {
    try {
      const cur = readCurrentCharacter();
      const dir = cur?.dir || (cur?.id ? characterPaths(cur.id).dir : '');
      return memoryAccessSummary(dir);
    } catch {
      return memoryAccessSummary('');
    }
  })();
  const skillReports = (() => {
    try {
      const cur = readCurrentCharacter();
      const dir = cur?.dir || (cur?.id ? characterPaths(cur.id).dir : '');
      return readSkillReports(dir).entries.slice(-10).reverse();
    } catch {
      return [];
    }
  })();

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    privacyPolicyVersion: PRIVACY_POLICY_VERSION,
    // 三条硬规则（与 privacy.js 文件头一一对应；改规则必须同时改两处 + bump 版本号）。
    rules: [
      { id: 'no-private', title: '私信永不跨平台', detail: '跨平台记忆只读 group:* 公开群会话；dm/private 一律不搬运。' },
      { id: 'no-secrets', title: '密钥不落记忆', detail: '令牌、cookie、密码、验证码、银行卡、身份证、住址命中即整行丢弃。' },
      { id: 'no-identities', title: '身份号不进正文', detail: 'QQ 号 / 群号 / mid 只走身份对齐表，不写进记忆正文。' },
    ],
    checks,
    secrets,
    acl,
    memoryAccess,
    skillReports,
    log: { scannedBytes: Math.min(LOG_SCAN_BYTES, logText.length), hits: logHits },
    memory,
    state,
    // 2026-11-21 新增：真实权限能力、开发者模式、外网可达、硬闸结论、最近事件。
    platformCapabilities: {
      acl: process.platform === 'win32' ? aclAvailable() : false,
      chmod: process.platform !== 'win32',
    },
    developerMode: { ...mode.developerMode },
    exposure,
    gate,
    integrity,
    attack,
    events,
    securityFiles: {
      mode: maskPath(path.join(QQ_STATE_DIR, 'security-mode.json')),
      events: maskPath(path.join(QQ_STATE_DIR, 'security-events.jsonl')),
    },
    paths: {
      stateDir: maskPath(STATE_DIR),
      backupDir: maskPath(BACKUP_DIR),
      memoryDir: maskPath(MEMORY_DIR),
      pluginRoot: maskPath(PLUGIN_ROOT),
      qqbotRoot: maskPath(QQBOT_ROOT),
      dshHome: maskPath(DSH_HOME),
    },
    // 让界面能解释「为什么这里显示 ********」：脱敏占位符本身就是契约。
    maskPlaceholder: MASK,
  };
}

/**
 * 重建本体文件基线（显式动作）。只写相对路径 + sha256，不写文件内容。
 * @returns {{ok:boolean, files:number, createdAt:string, version:string}}
 */
export function rebaselineIntegrity() {
  ensureDirs();
  fs.mkdirSync(QQ_STATE_DIR, { recursive: true });
  const version = appVersionSafe();
  const baseline = buildIntegrityBaseline(APP_ROOT, { versionTag: version, source: 'local-baseline' });
  const files = Object.keys(baseline.files).length;
  const tmp = `${INTEGRITY_BASELINE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(baseline, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, INTEGRITY_BASELINE);
  recordEvent({
    action: 'integrity-baseline',
    note: `重建本体文件基线：${files} 个文件`,
    meta: { files, version },
  });
  return { ok: true, files, createdAt: baseline.createdAt, version };
}

/**
 * 加固：把数据目录与受保护文件收紧到仅本人可读写，并逐项回读。
 *
 * 诚实说明平台差异：
 *   · Windows：走 `src/state-acl.mjs`（icacls）。目录用 hardenDir（整棵子树），
 *     项目根的 config.json 用 hardenFile（只动这一个文件，不动项目根）。
 *   · 其他平台：chmod 0600 / 0700。
 *
 * 这个动作**只在用户点按钮时**执行，绝不在启动时自动跑（历史上自动重跑过一次破坏性命令）。
 *
 * @returns {{ ok:boolean, applied:Array<object>, platform:string, note:string, manual:string }}
 */
export function hardenSecrets() {
  ensureDirs();
  const applied = [];
  const beforeList = aclStatus({ fresh: true });
  const dirs = ACL_TARGETS.map((item) => ({ ...item, target: item.dir() }));

  for (const item of dirs) {
    const before = beforeList.find((row) => row.id === item.id) ?? null;
    let result = { ok: true, detail: 'already' };
    try {
      if (!fs.existsSync(item.target)) {
        applied.push({ id: item.id, kind: 'dir', target: maskPath(item.target), ok: true, skipped: 'missing', before });
        continue;
      }
      result = hardenDir(item.target);
    } catch (error) {
      result = { ok: false, detail: String(error?.message ?? error) };
    }
    applied.push({
      id: item.id,
      kind: 'dir',
      target: maskPath(item.target),
      ok: result.ok === true,
      before,
      detail: result.detail,
      ...(result.ok === true ? {} : { error: result.detail }),
    });
  }
  // 逐项回读一次即可：每个目录都 fresh 查一次会让一次加固跑 25 次 icacls。
  const afterList = aclStatus({ fresh: true });
  for (const row of applied) {
    if (row.kind !== 'dir' || row.skipped) continue;
    const after = afterList.find((item) => item.id === row.id) ?? null;
    row.after = after;
    if (row.ok && after && after.hardened === false) {
      row.ok = false;
      row.error = '收紧后回读仍是宽松权限（可能被组策略/继承覆盖）';
    }
  }

  // 项目根的 config.json 不在任何被收紧目录里：单独收紧这个文件。
  for (const item of SECRET_FILES) {
    const file = item.file();
    if (!fs.existsSync(file)) {
      applied.push({ id: item.id, kind: 'file', target: maskPath(file), ok: true, skipped: 'missing' });
      continue;
    }
    if (process.platform !== 'win32') {
      try { fs.chmodSync(file, 0o600); applied.push({ id: item.id, kind: 'file', target: maskPath(file), ok: true }); }
      catch (error) { applied.push({ id: item.id, kind: 'file', target: maskPath(file), ok: false, error: String(error?.message ?? error) }); }
      continue;
    }
    const res = hardenFile(file);
    applied.push({
      id: item.id, kind: 'file', target: maskPath(file), ok: res.ok === true,
      detail: res.detail, ...(res.ok === true ? {} : { error: res.detail }),
    });
  }

  const failed = applied.filter((row) => !row.ok);
  const note = process.platform === 'win32'
    ? '已用 Windows 自带权限（icacls）收紧：数据目录整棵子树 + 受保护文件；系统/管理员仍可访问，这是系统的边界。'
    : '已把配置/凭据文件设为 0600、数据目录设为 0700。';
  recordEvent({
    action: 'harden',
    note: failed.length ? `加固完成，${failed.length} 项失败` : '加固完成',
    meta: { total: applied.length, failed: failed.length, platform: process.platform },
  });
  return {
    ok: failed.length === 0,
    platform: process.platform,
    applied,
    note,
    // 失败时给一条可复制的手工命令，别让用户卡在「加固失败」四个字上。
    manual: failed.length ? `icacls 手工收紧（按目标目录执行）：\n${manualDirCommand(STATE_DIR)}` : '',
    hint: failed.length ? '有项目加固失败：检查目标是否被占用/是否有管理员权限；上面的手工命令可复制到管理员 PowerShell 里执行。' : '',
  };
}
