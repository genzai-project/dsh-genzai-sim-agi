/**
 * @file lib/store.js
 * @role 配置存储层：三份配置的读写、原子写、备份、脱敏、默认值
 * @exports MASK, DEFAULT_UNIFIED, SECRET_PATHS, clone, isPlainObject, deepMerge, getPath, setPath, readJson, writeTextAtomic, writeJsonAtomic, backupGroupOf …
 * @depends paths.js, fish-guard.mjs, limits.mjs, kinds.mjs, fish-guard.js, admin-identity.js, memory-card.js?rev=20261025-pet-memory2, share-mode.js, time-window.mjs
 * @note `SECRET_PATHS` 决定哪些键显示为 ********；新增密钥字段必须加进去，否则会明文进 UI。
 * @note `platforms.start.{qq,bili,pet,voice,voicePack}` 是「自动启动」开关：默认全 false，
 *       只控制插件加载时是否拉起，不影响手动启停；旧 `bridge.autoStart` 只迁移到 qq。
 * @ai 改这个文件前：① 先看上面的 @role 判断该不该改在这里；② 改完跑 `npm test`（插件目录）；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息。
 */
/**
 * 统一配置存储层。
 *
 * 设计原则（很重要）：
 *   · **不搬家**：QQ 读数据目录的 `bridge.json`，B站工具链读
 *     数据目录的 `bili.config.json`。合体插件只是把它们装进同一个窗口，
 *     不制造第二份真相。
 *   · **跨域设置**单独放数据目录的 `config.json`（记忆同步、身份对齐、
 *     扩展与平台接入）。
 *   · 每次写入前自动备份；写入是原子的（临时文件 + rename）。
 *   · 读给 UI 的配置会脱敏；保存时 `********` 表示“保持原值”。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  BACKUP_DIR, BILI_CONFIG, DATA_HOME, DATA_HOME_INFO, DSH_HOME, HOME, PLUGIN_ROOT, QQBOT_ROOT, QQ_CONFIG,
  QQ_CONFIG_EXAMPLE, QQ_STATE_DIR, UNIFIED_FILE, ensureDirs,
} from './paths.js';
import { DEFAULT_BILI_FISH_GUARD, normalizeBiliFishGuard } from '../tools/lib/fish-guard.mjs';
import { DEFAULT_LIMITS, normalizeLimits } from '../tools/lib/limits.mjs';
import { dynamicDefaults, normalizeDynamics } from '../tools/lib/kinds.mjs';
import { DEFAULT_QQ_FISH_GUARD, normalizeQqFishGuard } from '../../../src/fish-guard.js';
import { adminFromSources, normalizeAdmin } from '../../../src/admin-identity.js';
import { DEFAULT_MEMORY_CARD_CONFIG, normalizeMemoryCardConfig } from '../../../src/memory-card.js?rev=20261025-pet-memory2';
import { encodeConfigSecrets } from '../../../src/config-secrets.js';
import { invalidateConfigCache, readConfigFile } from '../../../src/config-cache.js';
import { withConfigLock } from '../../../src/config-lock.js';
import { fileStamp, isStale } from '../../../src/config-stamps.js';
import { normalizeCardMode } from '../../../src/share-mode.js';
import { normalizeSubsystemsConfig } from '../../../src/subsystems/config.js';
// P73-S7：wechat 块保存前走 S1 同一份归一（默认值/范围只认真源 src/wechat/config.js，不在 UI 再写一份）。
import { normalizeWechatConfig } from '../../../src/wechat/config.js';
import { normalizeClockText, normalizeWindow } from '../tools/lib/time-window.mjs';
import { normalizeWatchConfig } from '../tools/lib/config.mjs';
import { DEFAULT_LOCAL_TEXT } from './local-text.js';
// P54-R8：music.* 默认值单独一份（纯函数模块），参数中心/页面/readDefaults 共用。
import { DEFAULT_MUSIC } from './music-config.js';
// P56-R3：手机网关 mobile.* 默认值单独一份；读配置时仍由 lib/mobile-config.js 归一。
import { DEFAULT_MOBILE } from './mobile-config.js';
// P60-R3：看护探针 health.* 默认值与纯逻辑同源（src/health-watch.js，无副作用、无 import）。
import { DEFAULT_HEALTH } from '../../../src/health-watch.js';
// P77-S8：B站名单（access.dmWhitelist / access.blacklist）归一、保存校验与运行时判定唯一真源。
import { normalizeBiliAccess, validateBiliAccessForSave } from '../../../src/bili-lists.js';

export const MASK = '********';

const BIDI_DEFAULTS = {
  owner: { mid: '', name: '' },
  self: { mid: '', name: '' },
  persona: { name: '', ownerTitle: '主人', selfClaim: '我' },
  night: {
    windows: [{ start: '20:00', end: '24:00', wakes: 1 }],
    skipChance: 0.3,
    maxVideos: 5,
    maxWakesPerDay: 1,
    minGapMin: 20,
  },
  preferences: {
    like: ['DSH/AI 工具与插件', '鬼畜与怀旧向剪辑', '猫咪', 'Live2D/模型', 'B站生态八卦'],
    dislike: ['带货', '擦边', '标题党', '纯搬运'],
    keywords: [],
    // 每个偏好关键词的权重（0~5；0 = 停用，1 = 默认）。没有的键按 1 算。
    // 2026-10-23：用户反馈「只会看某一个偏好」——权重决定 feed 每轮给该词分几条。
    weights: {},
  },
  quota: { shareDaily: 3 },
  // 四本账的硬闸门（2026-10-22 可编辑）：默认值与 tools/lib/limits.mjs 同源。
  limits: { ...DEFAULT_LIMITS },
  // 四类动态（2026-10-22 可编辑）：默认值与 tools/lib/kinds.mjs 的 DEFAULT_KINDS 同源。
  dynamics: dynamicDefaults(),
  diary: { push: true, enabled: true },
  notify: { type: 'none', url: '', template: 'text', cmd: '', args: [], timeoutMutes: [] },
  interact: { enabled: true, maxCommentAgeDays: 14 },
  // P77-S8：B站名单（数字 MID；默认空＝私信只回主人/管理员；黑名单全渠道忽略该账号）。
  // 本地闸门，不改 B站 站内设置；判定见 src/bili-lists.js。
  access: { dmWhitelist: [], blacklist: [] },
  listen: {
    comment: true, commentIntervalSec: 300, scope: 'both', oncePerPerson: false,
    allDay: false, dm: false, dmScope: 'owner', live: false, liveRoom: '', liveScope: 'owner',
  },
  share: { enabled: true, via: 'dynamic', minScore: 13, silentAfterDays: 3, decayPerDay: 1 },
  fishGuard: DEFAULT_BILI_FISH_GUARD,
  toolsPath: '',
  shots: { dir: '', retentionDays: 7, maxMB: 0 },
  // P49-R5：看视频 v3（默认 720p；0 = 自动档位）。
  watch: { hd: false, budget: 0, maxCells: 0 },
};

export const DEFAULT_UNIFIED = {
  version: 1,
  qqbotRoot: QQBOT_ROOT,
  bridge: {
    autoStart: false,
    startupNotify: true,
    consoleBase: 'http://127.0.0.1:3100',
    startScript: 'start.bat',
  },
  persona: {
    // 留空 = 自动取 roles/ 下第一张 .md；新用户不需要改代码，也不需要叫某个固定名字。
    file: '',
    injectInBili: true,
    compactChars: 2200,
  },
  // 管理员身份（QQ ⇄ B站 同一个人）：唯一真相在合体层，保存时投影到
  // QQ config.json 的 ownerQQ 与 B站 bili.config.json 的 owner.mid/name。
  // 默认先留空：升级后 readAll() 会用旧字段推导，不需要用户重填。
  admin: {
    qq: '',
    biliMid: '',
    biliName: '',
    displayName: '',
    gentle: false,
  },
  memory: {
    qqToBili: {
      enabled: false,
      lookbackDays: 7,
      maxMessages: 300,
      maxChars: 6000,
      intervalMs: 1800000,
      includeOwner: false,
      includeAgentReplies: false,
      useNicknames: true,
      includeGroups: [],
    },
    biliToQq: {
      // 真正的开关是 qq.biliBridge.memory.enabled（默认 true，保持原行为）。
      previewOnly: false,
    },
    privacy: {
      blockPrivateMessages: true,
      blockSecrets: true,
      blockPii: true,
      blockContact: true,
      dropUnsafeLines: true,
      audit: true,
      maxAuditEntries: 500,
    },
  },
  alignment: {
    enabled: true,
    priority: 'override-sync',
    injectInQQ: true,
    injectInBili: true,
    autoDetect: true,
    requireApproval: true,
    maxEntries: 200,
  },
  // 记忆卡（角色的长期记忆）：和角色卡分开——角色卡基本不变，记忆卡每天变。
  // 默认值与 src/memory-card.js 的 DEFAULT_MEMORY_CARD_CONFIG 保持同一份，避免两处漂移。
  memoryCard: {
    ...DEFAULT_MEMORY_CARD_CONFIG,
    injectMaxChars: { ...DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars },
  },
  platforms: {
    enabled: ['qq', 'bili'],
    planned: ['tieba'],
    // 自动启动开关（2026-11-07 用户要求：每一项单独配置，默认关闭）。
    // 只控制「插件随 DSH 加载时是否自动拉起」；不影响手动启停，也不在保存时停掉正在跑的平台。
    // QQ 的旧开关 bridge.autoStart 只用于升级迁移，保存时会镜像回 qq 这一项。
    // 桌宠是第三方模块，不再有自动启动开关（启停只在技巧库的模块卡里）。
    start: { qq: false, bili: false, voice: false, voicePack: 'voice-local' },
  },
  // P37：本地文字模型（Ollama）。roles 在 QQ 配置（socialV2.localText.roles），这里不放。
  localText: {
    enabled: DEFAULT_LOCAL_TEXT.enabled,
    baseUrl: DEFAULT_LOCAL_TEXT.baseUrl,
    ollamaExe: DEFAULT_LOCAL_TEXT.ollamaExe,
    modelsDir: DEFAULT_LOCAL_TEXT.modelsDir,
    defaultModel: DEFAULT_LOCAL_TEXT.defaultModel,
    autoStartService: DEFAULT_LOCAL_TEXT.autoStartService,
    timeoutMs: DEFAULT_LOCAL_TEXT.timeoutMs,
    lowTimeoutMs: DEFAULT_LOCAL_TEXT.lowTimeoutMs,
    queueWaitMs: DEFAULT_LOCAL_TEXT.queueWaitMs,
    fallbackToCloud: DEFAULT_LOCAL_TEXT.fallbackToCloud,
    tasks: { ...DEFAULT_LOCAL_TEXT.tasks },
    limits: { ...DEFAULT_LOCAL_TEXT.limits },
  },
  ui: { activeTab: 'overview', showAdvanced: false },
  // P54-R8：音乐独立页（曲库/识曲/标签/深度听懂）；旧 video.music.* 只读兼容。
  music: clone(DEFAULT_MUSIC),
  // 组件更新（2026-10-26）：检查 GENZAI 本体 / 语音包 / 未来登记的扩展。
  // 只做 git 快进；`components` 里可以自己加 `{id,name,dir,branch}` 把别的仓库纳入检查。
  updates: {
    enabled: true,
    // NF-11：更新链历史上指向旧仓库、镜像自引用校验未改（切割专项未启动）。
    // 过渡期默认**不**在启动时自动检查更新：新装环境不会在用户不知情时去拉旧版本 Release。
    // 显式 `true` 仍被尊重（老用户配置不强制迁移）；手动检查不受影响。
    checkOnStart: false,
    startDelayMs: 20000,
    intervalMs: 21600000,
    components: [],
    // P77-S2：官方发行版发布源（https://…/update-manifest.json 或 github:owner/repo）。
    // P78-S2（2.0.0）：固定指向官方仓库的 GitHub Release 清单资产；这是唯一真源，
    // config.example.json/界面只读取这里（不要在别处再写一份地址）。
    // 发布前该 Release 不存在时，检查更新会如实报错（不伪装成「已是最新」），
    // 也不会自动开始更新；开发工作区永远拒绝自动覆盖。
    releaseSource: 'github:genzai-project/dsh-genzai-sim-agi',
    voice: { localVersionUrl: '', cloudVersionUrl: '' },
  },
};

export const SECRET_PATHS = new Set([
  'dsh.authToken',
  'snowluma.accessToken',
  'webSearch.apiKey',
  'consoleToken',
  // H-5：更新用的 GitHub token 也是凭据；漏加会让它经 GET /config 明文回显。
  'updates.githubToken',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 深度合并：对象递归，数组/标量直接替换；拒绝原型污染键。 */
export function deepMerge(base, patch) {
  const out = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(patch)) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (isPlainObject(value)) out[key] = deepMerge(out[key], value);
    else out[key] = clone(value);
  }
  return out;
}

export function getPath(object, parts) {
  let cur = object;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setPath(object, parts, value) {
  let cur = object;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (!isPlainObject(cur[key])) cur[key] = {};
    cur = cur[key];
  }
  cur[parts[parts.length - 1]] = value;
}

export function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function writeTextAtomic(file, text, { mode = 0o600 } = {}) {
  ensureDirs();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, file);
    // 本进程刚写过：下一次读必须重新解析/解密，不能拿旧缓存。
    invalidateConfigCache(file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function writeJsonAtomic(file, value, options) {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, options);
}

/**
 * 从备份文件名解析“来源标签”。
 *
 * 写文件时是：`${label}-${ISO时间戳去冒号点}${ext}`
 * 例：`memory-card-2026-10-31T10-01-25-880Z.json`
 * 注意时间戳内部也有 `-`，所以不能再用 `[^-]+`；扩展名也必须先剥掉。
 * 无法识别的文件返回 null，避免把用户放进 backups 的无关文件当备份删掉。
 */
export function backupGroupOf(name) {
  const base = path.basename(String(name ?? ''));
  const stem = base.slice(0, base.length - path.extname(base).length);
  const match = stem.match(/^(.*)-(\d{4}-\d{2}-\d{2}T[\d-]+Z)$/);
  return match ? match[1] : null;
}

export function backupFile(file, label) {
  try {
    if (!fs.existsSync(file)) return null;
    ensureDirs();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safe = String(label || path.basename(file)).replace(/[^A-Za-z0-9_.\-\u4e00-\u9fa5]/g, '_');
    const dest = path.join(BACKUP_DIR, `${safe}-${stamp}${path.extname(file) || '.json'}`);
    fs.copyFileSync(file, dest);
    pruneBackups();
    return dest;
  } catch (error) {
    // 备份失败不能静默：调用方可能继续写主文件，用户需要知道没有恢复点。
    console.error(`[genzai] 备份失败 ${path.basename(file)}: ${error?.message ?? error}`);
    return null;
  }
}

/** 每类时间戳备份留最近几份（P35 起；带标签/目录不自动删）。 */
export const BACKUP_KEEP_PER_LABEL = 10;
/** 这些标签是“有意义的备份”，不参与轮转。 */
export const BACKUP_PRESERVE_LABEL = /^(?:P\d+-|manual-|keep-)/;

/**
 * 只规划、不动文件：按标签分组，每类留最近 keep 份。
 * 目录、无法识别文件名、命中 preserve 的标签一律保留。
 * @returns {{keep:string[], remove:string[], preserved:string[], limit:number}}
 */
export function planBackupPrune(dir = BACKUP_DIR, { keep = BACKUP_KEEP_PER_LABEL, preserve = BACKUP_PRESERVE_LABEL } = {}) {
  const groups = new Map();
  const keepList = [];
  const preserved = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isDirectory()) continue; // 整包备份/角色存档：不自动动
    const label = backupGroupOf(name);
    if (!label) continue; // 非本模块生成的备份，不擅自删除
    if (preserve && preserve.test(label)) { preserved.push(full); continue; }
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push({ full, mtime: st.mtimeMs });
  }
  const limit = Math.max(1, Math.floor(Number(keep) || BACKUP_KEEP_PER_LABEL));
  const remove = [];
  for (const list of groups.values()) {
    list.sort((a, b) => b.mtime - a.mtime);
    for (const item of list.slice(0, limit)) keepList.push(item.full);
    for (const item of list.slice(limit)) remove.push(item.full);
  }
  return { keep: keepList, remove, preserved, limit };
}

/** 执行轮转（运行时用；一次性清理请用 scripts/prune-data-backups.mjs 走回收站）。 */
export function pruneBackups(keep = BACKUP_KEEP_PER_LABEL, dir = BACKUP_DIR, opts = {}) {
  const removed = [];
  const errors = [];
  let plan;
  try {
    plan = planBackupPrune(dir, { keep, ...opts });
  } catch (error) {
    errors.push({ file: dir, error: error?.message ?? String(error) });
    return { removed, errors, preserved: 0 };
  }
  for (const full of plan.remove) {
    try {
      fs.unlinkSync(full);
      removed.push(full);
    } catch (error) {
      errors.push({ file: full, error: error?.message ?? String(error) });
    }
  }
  if (errors.length) {
    console.warn(`[genzai] 备份轮转有 ${errors.length} 个文件清理失败：${errors[0].error}`);
  }
  return { removed, errors, preserved: plan.preserved.length };
}

export function listBackups(limit = 30) {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .map((name) => {
        const full = path.join(BACKUP_DIR, name);
        const stat = fs.statSync(full);
        return { name, bytes: stat.size, mtime: stat.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit);
  } catch {
    return [];
  }
}

function exampleDefaults() {
  return readJson(QQ_CONFIG_EXAMPLE, {}) ?? {};
}

/** QQ 配置：模板默认值 + 用户文件。只用于展示/合并，不改文件。 */
export function readQqConfig() {
  const defaults = exampleDefaults();
  let raw = {};
  let user = {};
  try {
    const read = readConfigFile(QQ_CONFIG);
    raw = read.raw ?? {};
    user = read.config ?? {};
  } catch (error) {
    // 文件缺失/不是合法 JSON：沿用旧行为，只用模板默认值。
    // 解密失败不能吞：那会把“token 读不出来”伪装成“没配置 token”。
    if (error?.code !== 'CONFIG_FILE_ERROR') {
      throw new Error(`QQ 配置读取失败：${error?.message ?? error}`);
    }
    raw = {};
    user = {};
  }
  const merged = deepMerge(defaults, user);
  // 四子系统开关：缺省补默认、非法值收敛；旧 config.json 没有这个块也能直接用。
  merged.subsystems = normalizeSubsystemsConfig(merged.subsystems);
  return { config: merged, hasUserFile: Object.keys(raw).length > 0 };
}

export function readBiliConfig() {
  const user = readJson(BILI_CONFIG, {}) ?? {};
  const merged = deepMerge(BIDI_DEFAULTS, user);
  // 旧文件没有 access 也能直接用；非法项在读取时按空名单/丢弃处理（不写回用户文件）。
  const access = normalizeBiliAccess(merged.access);
  merged.access = { dmWhitelist: access.dmWhitelist, blacklist: access.blacklist };
  return { config: merged, hasUserFile: Object.keys(user).length > 0 };
}

/**
 * 默认值快照（只读）：给设置页做「默认：X」提示与「恢复默认」。
 *
 * 为什么要单独一个函数：用户配置是「模板默认 + 用户文件」合并后的结果，界面拿不到
 * 「哪些键是默认、默认是多少」。参数中心需要这个基线才能说清「你改过什么」。
 * 注意：这里返回的是**默认值**，不是当前值；调用方不要把两者混用。
 */
export function readDefaults() {
  return {
    // P56-R3：模板默认 + mobile 兜底深合并，保证参数中心/手机页拿到同一份默认值
    // （即使旧模板里还没有 mobile 块，也不会把「默认关闭」显示成「未配置」）。
    // P60-R3：health.* 同理——模板里没有这个块，但看护必须有明确默认值。
    qq: deepMerge(exampleDefaults(), { mobile: clone(DEFAULT_MOBILE), health: clone(DEFAULT_HEALTH) }),
    bili: BIDI_DEFAULTS,
    unified: DEFAULT_UNIFIED,
  };
}

/**
 * 自动启动开关的归一/迁移（纯函数，给单测与 readUnified 共用）。
 *
 * 2026-11-07 起 `platforms.start` 的含义改为「插件随 DSH 加载时是否自动拉起」：
 *   · 四项（qq / bili / pet / voice）默认全部关闭；显式 true 才开；
 *   · 只影响自动加载，不影响手动启停；保存配置时也不再停掉正在跑的平台；
 *   · `voicePack` 记录语音自动启动用哪个分支，只接受 voice-local / voice-cloud。
 *
 * 迁移：旧 `bridge.autoStart`（只对 QQ）仍作为 QQ 的显式来源；B站 不再默认跟随插件启动。
 */
export function platformStartsFrom(user = {}) {
  const explicit = isPlainObject(user?.platforms?.start) ? user.platforms.start : {};
  const legacyAutoStart = isPlainObject(user?.bridge) && typeof user.bridge.autoStart === 'boolean'
    ? user.bridge.autoStart
    : null;
  return {
    qq: typeof explicit.qq === 'boolean'
      ? explicit.qq
      : (legacyAutoStart === true),
    bili: explicit.bili === true,
    voice: explicit.voice === true,
    voicePack: explicit.voicePack === 'voice-cloud' ? 'voice-cloud' : 'voice-local',
  };
}

export function readUnified() {
  const user = readJson(UNIFIED_FILE, {}) ?? {};
  const config = deepMerge(DEFAULT_UNIFIED, user);
  config.platforms = isPlainObject(config.platforms) ? config.platforms : {};
  config.platforms.start = platformStartsFrom(user);
  return {
    config,
    hasUserFile: Object.keys(user).length > 0,
    // 用户文件里是否**明确写过** admin。决定「空值」是显式清空还是还没配置：
    // readUnified() 会合并 DEFAULT_UNIFIED，合并结果里 admin 永远存在（默认空串），
    // 只看合并值会把升级后的旧字段（ownerQQ / owner.mid）永远当不存在。
    hasAdmin: isPlainObject(user.admin),
  };
}

export function normalizeIdList(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\s,，;；]+/);
  return [...new Set(list.map((item) => String(item ?? '').trim()).filter((item) => /^\d{4,15}$/.test(item)))];
}

function finiteNumber(value, fallback, min, max, { integer = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.round(clamped) : clamped;
}

function normalizeTimes(value, fallback) {
  const source = Array.isArray(value) ? value : String(value ?? '').split(/[\s,，;；]+/);
  const out = [];
  for (const item of source) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(item ?? '').trim());
    if (!match) continue;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 23 || minute > 59) continue;
    out.push(`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`);
  }
  return out.length ? [...new Set(out)].sort() : fallback;
}

/** 保存前的 QQ 侧收敛：只做安全范围/类型校正，不认识的键原样保留。 */
export function normalizeQqConfig(input) {
  const cfg = clone(input ?? {});
  cfg.allow = isPlainObject(cfg.allow) ? cfg.allow : {};
  cfg.deny = isPlainObject(cfg.deny) ? cfg.deny : {};
  cfg.allow.private = normalizeIdList(cfg.allow.private);
  cfg.allow.groups = normalizeIdList(cfg.allow.groups);
  // deny.users = 人的黑名单（无论什么群/私聊都不响应）。保存前收敛成纯数字串数组，
  // 与桥接侧 senderBlocked() 的比较口径一致（否则 " 123 " / 123 这种写法会静默失效）。
  cfg.deny.users = normalizeIdList(cfg.deny.users);
  cfg.deny.private = normalizeIdList(cfg.deny.private);
  cfg.deny.groups = normalizeIdList(cfg.deny.groups);
  cfg.allowAllWhenEmpty = cfg.allowAllWhenEmpty === true;
  cfg.ownerQQ = cfg.ownerQQ == null || cfg.ownerQQ === '' ? null : normalizeIdList([cfg.ownerQQ])[0] ?? null;
  cfg.consolePort = finiteNumber(cfg.consolePort, 3100, 1024, 65535, { integer: true });
  cfg.sendDelayMs = finiteNumber(cfg.sendDelayMs, 300, 0, 60_000, { integer: true });
  cfg.questionTimeoutMs = finiteNumber(cfg.questionTimeoutMs, 300_000, 10_000, 3_600_000, { integer: true });
  cfg.fishGuard = normalizeQqFishGuard(cfg.fishGuard ?? DEFAULT_QQ_FISH_GUARD);
  cfg.role = isPlainObject(cfg.role) ? cfg.role : {};
  cfg.role.maxInjectChars = finiteNumber(cfg.role.maxInjectChars, 6000, 1000, 20_000, { integer: true });
  // 四子系统开关：保存前收敛，避免 UI 传字符串/越界值落盘。
  cfg.subsystems = normalizeSubsystemsConfig(cfg.subsystems);
  // P73-S7：微信配置块（三名单/群聊/发送/朋友圈/语音/表情）保存前沿用 S1 的 normalizeWechatConfig；
  // 形状固定、越界夹紧、未知键丢弃。页面只改 wechat.* 里的键，不会碰 QQ 老路径。
  cfg.wechat = normalizeWechatConfig(cfg.wechat ?? {});

  cfg.biliBridge = isPlainObject(cfg.biliBridge) ? cfg.biliBridge : {};
  cfg.biliBridge.enabled = cfg.biliBridge.enabled !== false;
  cfg.biliBridge.memory = isPlainObject(cfg.biliBridge.memory) ? cfg.biliBridge.memory : {};
  cfg.biliBridge.memory.enabled = cfg.biliBridge.memory.enabled !== false;
  cfg.biliBridge.memory.refreshIntervalMs = finiteNumber(cfg.biliBridge.memory.refreshIntervalMs, 600_000, 60_000, 3_600_000, { integer: true });
  cfg.biliBridge.dynamics = isPlainObject(cfg.biliBridge.dynamics) ? cfg.biliBridge.dynamics : {};
  cfg.biliBridge.dynamics.enabled = cfg.biliBridge.dynamics.enabled !== false;
  cfg.biliBridge.dynamics.pollIntervalMs = finiteNumber(cfg.biliBridge.dynamics.pollIntervalMs, 180_000, 60_000, 3_600_000, { integer: true });
  cfg.biliBridge.dynamics.groups = normalizeIdList(cfg.biliBridge.dynamics.groups);
  cfg.biliBridge.share = isPlainObject(cfg.biliBridge.share) ? cfg.biliBridge.share : {};
  cfg.biliBridge.share.enabled = cfg.biliBridge.share.enabled !== false;
  cfg.biliBridge.share.times = normalizeTimes(cfg.biliBridge.share.times, ['07:00', '11:00', '13:00', '15:00', '17:00', '19:00', '21:00', '23:00']);
  cfg.biliBridge.share.groups = normalizeIdList(cfg.biliBridge.share.groups);
  cfg.biliBridge.share.gapMs = finiteNumber(cfg.biliBridge.share.gapMs, 4000, 0, 60_000, { integer: true });
  // 卡片样式：link（默认）/ miniapp（B站小程序已下架，opt-in）/ off。
  // `card` 保留成派生值，旧代码/旧配置读它不会错；UI 只暴露 cardMode 一个开关。
  cfg.biliBridge.share.cardMode = normalizeCardMode(cfg.biliBridge.share);
  cfg.biliBridge.share.card = cfg.biliBridge.share.cardMode !== 'off';

  if (isPlainObject(cfg.socialV2)) {
    cfg.socialV2.initialPromptMaxChars = finiteNumber(cfg.socialV2.initialPromptMaxChars, 2000, 100, 8000, { integer: true });
    if (isPlainObject(cfg.socialV2.media)) {
      cfg.socialV2.media.maxBytes = finiteNumber(cfg.socialV2.media.maxBytes, 8 * 1024 * 1024, 1024 * 1024, 64 * 1024 * 1024, { integer: true });
      cfg.socialV2.media.maxPixels = finiteNumber(cfg.socialV2.media.maxPixels, 64_000_000, 1_000_000, 256_000_000, { integer: true });
      cfg.socialV2.media.maxCount = finiteNumber(cfg.socialV2.media.maxCount, 5, 1, 20, { integer: true });
    }
    if (isPlainObject(cfg.socialV2.tools)) {
      for (const [key, value] of Object.entries(cfg.socialV2.tools)) cfg.socialV2.tools[key] = value === true;
    }
  }
  // 旧默认名迁移；用户自定义的其他标题保留。
  if (!cfg.workspaceTitle || cfg.workspaceTitle === 'QQ 聊天') cfg.workspaceTitle = 'GENZAI-QQ';
  return cfg;
}

/** 关键词列表：去空、去重（大小写不敏感）、限长；不认识的类型当空列表。 */
function normalizeKeywordList(value) {
  const source = Array.isArray(value) ? value : String(value ?? '').split(/[,，、\n]/);
  const out = [];
  const seen = new Set();
  for (const raw of source) {
    const label = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label.slice(0, 40));
    if (out.length >= 40) break;
  }
  return out;
}

/**
 * 偏好权重：只保留当前 like / keywords 里存在的词；0~5，保留两位小数。
 * 删掉关键词后它的权重也一起清掉，避免配置里越积越多的孤儿键。
 */
function normalizePreferenceWeights(value, labels) {
  if (!isPlainObject(value)) return {};
  const known = new Map(labels.map((label) => [label.toLowerCase(), label]));
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const label = known.get(String(rawKey ?? '').trim().toLowerCase());
    if (!label) continue;
    if (rawValue === '' || rawValue == null) continue;
    out[label] = Math.round(finiteNumber(rawValue, 1, 0, 5) * 100) / 100;
  }
  return out;
}

/**
 * B站作息窗口归一化：
 * - 全角冒号/数字 → 半角；
 * - 非法窗口丢弃并返回 warnings，不再静默变成 0 点；
 * - 保留用户原来的 6:00 / 06:00 写法，不强行补零。
 */
export function normalizeBiliWindowList(windows) {
  const out = [];
  const warnings = [];
  for (const raw of Array.isArray(windows) ? windows : []) {
    const start = normalizeClockText(raw?.start);
    const end = normalizeClockText(raw?.end);
    const normalized = normalizeWindow({ start, end, wakes: raw?.wakes });
    if (!normalized.ok) {
      warnings.push(`作息窗口已忽略：${normalized.error}（${start || '空'} – ${end || '空'}）`);
      continue;
    }
    out.push({ start, end, wakes: normalized.wakes });
  }
  if (!out.length) out.push({ start: '20:00', end: '24:00', wakes: 1 });
  return { windows: out, warnings };
}

/** 保存前的 B 站侧收敛（沿用旧 bili-whale 设置页的边界）。 */
export function normalizeBiliConfig(input) {
  const cfg = deepMerge(BIDI_DEFAULTS, clone(input ?? {}));
  cfg.night = isPlainObject(cfg.night) ? cfg.night : {};
  cfg.night.windows = normalizeBiliWindowList(cfg.night.windows).windows;
  cfg.night.maxWakesPerDay = finiteNumber(
    cfg.night.maxWakesPerDay,
    cfg.night.windows.reduce((sum, w) => sum + (Number(w.wakes) || 1), 0),
    0, 12, { integer: true },
  );
  cfg.night.skipChance = finiteNumber(cfg.night.skipChance, 0.3, 0, 0.95);
  cfg.night.maxVideos = finiteNumber(cfg.night.maxVideos, 5, 1, 20, { integer: true });
  cfg.night.minGapMin = finiteNumber(cfg.night.minGapMin, 20, 0, 120, { integer: true });
  cfg.quota = isPlainObject(cfg.quota) ? cfg.quota : {};
  cfg.quota.shareDaily = finiteNumber(cfg.quota.shareDaily, 3, 0, 20, { integer: true });
  // 四本账额度：越界值收敛回 [min,max]；不认识的键丢弃（只认 LIMIT_RULES 里的九个）。
  cfg.limits = normalizeLimits(cfg.limits);
  // 四类动态：只保留可编辑字段（enabled/slot/minLen/maxLen/prefix），其他键丢掉。
  cfg.dynamics = normalizeDynamics(cfg.dynamics);
  cfg.share = isPlainObject(cfg.share) ? cfg.share : {};
  // 2026-10-23 用户定：默认发自己的动态（视频卡片），不再默认去评论区 @ 主人。
  cfg.share.via = ['dynamic', 'comment', 'dm'].includes(cfg.share.via) ? cfg.share.via : 'dynamic';
  cfg.share.minScore = finiteNumber(cfg.share.minScore, 13, 0, 20, { integer: true });
  cfg.share.silentAfterDays = finiteNumber(cfg.share.silentAfterDays, 3, 0, 60, { integer: true });
  cfg.share.decayPerDay = finiteNumber(cfg.share.decayPerDay, 1, 0, 10, { integer: true });
  cfg.listen = isPlainObject(cfg.listen) ? cfg.listen : {};
  cfg.listen.commentIntervalSec = finiteNumber(cfg.listen.commentIntervalSec, 300, 60, 86_400, { integer: true });
  cfg.listen.dmScope = cfg.listen.dmScope === 'all' ? 'all' : 'owner';
  cfg.listen.liveScope = cfg.listen.liveScope === 'mention' ? 'mention' : 'owner';
  // 口味：统一在这里收敛，避免 UI 里逗号分隔/大小写变体把权重表弄脏。
  cfg.preferences = isPlainObject(cfg.preferences) ? cfg.preferences : {};
  cfg.preferences.like = normalizeKeywordList(cfg.preferences.like);
  cfg.preferences.keywords = normalizeKeywordList(cfg.preferences.keywords);
  cfg.preferences.dislike = normalizeKeywordList(cfg.preferences.dislike);
  // 同一个词同时出现在「爱看」和「额外关键词」→ 以爱看为准，避免两处各算一次。
  const likeKeys = new Set(cfg.preferences.like.map((label) => label.toLowerCase()));
  cfg.preferences.keywords = cfg.preferences.keywords.filter((label) => !likeKeys.has(label.toLowerCase()));
  cfg.preferences.weights = normalizePreferenceWeights(
    cfg.preferences.weights,
    [...cfg.preferences.like, ...cfg.preferences.keywords],
  );
  cfg.fishGuard = normalizeBiliFishGuard(cfg.fishGuard ?? DEFAULT_BILI_FISH_GUARD);
  cfg.notify = isPlainObject(cfg.notify) ? cfg.notify : {};
  cfg.notify.type = ['none', 'desktop', 'qq', 'dm', 'webhook', 'command'].includes(cfg.notify.type) ? cfg.notify.type : 'none';
  cfg.notify.template = cfg.notify.template === 'markdown' ? 'markdown' : 'text';
  cfg.notify.args = Array.isArray(cfg.notify.args) ? cfg.notify.args.map(String) : [];
  cfg.notify.timeoutMutes = Array.isArray(cfg.notify.timeoutMutes)
    ? [...new Set(cfg.notify.timeoutMutes.map(String).filter((x) => /^[A-Z0-9_]{3,80}$/.test(x)))].slice(0, 50)
    : [];
  cfg.interact = isPlainObject(cfg.interact) ? cfg.interact : {};
  cfg.interact.enabled = cfg.interact.enabled !== false;
  cfg.interact.maxCommentAgeDays = finiteNumber(cfg.interact.maxCommentAgeDays, 14, 0, 365, { integer: true });
  cfg.diary = isPlainObject(cfg.diary) ? cfg.diary : {};
  cfg.diary.enabled = true;
  cfg.diary.push = cfg.diary.push !== false;
  cfg.toolsPath = String(cfg.toolsPath ?? '');
  cfg.shots = isPlainObject(cfg.shots) ? cfg.shots : {};
  cfg.shots.dir = String(cfg.shots.dir ?? '').trim().slice(0, 1024);
  cfg.shots.retentionDays = finiteNumber(cfg.shots.retentionDays, 7, 0, 365, { integer: true });
  cfg.shots.maxMB = finiteNumber(cfg.shots.maxMB, 0, 0, 1_000_000);
  // P49-R5：watch.*（hd 布尔；budget 0–1.4M；maxCells 0–24；0 = 自动）。
  cfg.watch = normalizeWatchConfig(cfg.watch);
  // P77-S8：B站名单归一（数字 MID、去重、保序；非法项丢弃并由保存入口回报 warning）。
  const access = normalizeBiliAccess(cfg.access);
  cfg.access = { dmWhitelist: access.dmWhitelist, blacklist: access.blacklist };
  return cfg;
}

/** 读给 UI：把秘密替换为 ********。 */
export function redactForUi(value, prefix = '') {
  if (Array.isArray(value)) return value.map((item, index) => redactForUi(item, `${prefix}[${index}]`));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const next = prefix ? `${prefix}.${key}` : key;
      out[key] = SECRET_PATHS.has(next) && item ? MASK : redactForUi(item, next);
    }
    return out;
  }
  return value;
}

/** 保存时把 ******** 还原成旧值；空串表示用户明确要清空。 */
export function restoreMaskedSecrets(incoming, current, prefix = '') {
  if (!isPlainObject(incoming)) return clone(incoming);
  const out = {};
  for (const [key, value] of Object.entries(incoming)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (SECRET_PATHS.has(next) && value === MASK) {
      out[key] = getPath(current, next.split('.'));
      continue;
    }
    out[key] = isPlainObject(value) ? restoreMaskedSecrets(value, current, next) : clone(value);
  }
  return out;
}

/**
 * 「显式 null = 删除键」（M-3）。
 *
 * 背景：`deepMerge` 只会合并，删不掉键；`clear-token` 路由先 `delete next.updates.githubToken`
 * 再 saveUnified，合并时旧值又被保留，界面显示“已清除”但文件里还在。
 * 这里只在**保存 unified 的补丁**上应用：patch 里值为 null 的键从目标对象删除。
 * 数组/标量语义不变（null 删除只作用于普通对象）。
 */
export function applyNullDeletes(target, patch) {
  if (!isPlainObject(target) || !isPlainObject(patch)) return target;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete target[key];
      continue;
    }
    if (isPlainObject(value) && isPlainObject(target[key])) applyNullDeletes(target[key], value);
  }
  return target;
}

export function readAll() {
  const qq = readQqConfig();
  const bili = readBiliConfig();
  const unified = readUnified();
  // 管理员只有一个真相入口：合体层还没写 admin 时，用旧字段（ownerQQ / owner.mid）
  // 推导出来给 UI 看；用户下一次保存就会把它落到合体层。
  const admin = adminFromSources({
    unified: unified.hasAdmin ? unified.config : { ...unified.config, admin: undefined },
    qq: qq.config,
    bili: bili.config,
  });
  const unifiedWithAdmin = { ...unified.config, admin: normalizeAdmin(admin) };
  return {
    qq: redactForUi(qq.config),
    bili: redactForUi(bili.config),
    // 合体层也有秘密字段（dsh/snowluma/consoleToken/updates.githubToken）：以前这里没脱敏，
    // GET /config 会把 GitHub token 原样回显给任何能调控制台的客户端（H-5）。
    unified: redactForUi(unifiedWithAdmin),
    hasUserFile: { qq: qq.hasUserFile, bili: bili.hasUserFile, unified: unified.hasUserFile },
  };
}

export function saveQqConfig(incoming, { baseStamp } = {}) {
  // M-2：跨进程锁内重读，避免桥接/MCP 刚写的 token/白名单被插件的旧快照覆盖。
  // M-16：带了 baseStamp 就先做乐观并发检查（与 /config 路由同一语义，直接调用者也能受益）。
  return withConfigLock(QQ_CONFIG, () => {
    if (baseStamp && isStale(baseStamp, fileStamp(QQ_CONFIG))) {
      return { conflict: true, stamp: fileStamp(QQ_CONFIG) };
    }
    const current = readQqConfig().config;
    const restored = restoreMaskedSecrets(incoming, current);
    const next = normalizeQqConfig(deepMerge(current, restored));
    const backup = backupFile(QQ_CONFIG, 'qq-config');
    writeJsonAtomic(QQ_CONFIG, encodeConfigSecrets(next));
    return { config: redactForUi(next), backup };
  });
}

export function saveBiliConfig(incoming, { baseStamp } = {}) {
  return withConfigLock(BILI_CONFIG, () => {
    if (baseStamp && isStale(baseStamp, fileStamp(BILI_CONFIG))) {
      return { conflict: true, stamp: fileStamp(BILI_CONFIG) };
    }
    const current = readBiliConfig().config;
    const restored = restoreMaskedSecrets(incoming, current);
    const merged = deepMerge(current, restored);
    const windowCheck = normalizeBiliWindowList(merged.night?.windows);
    merged.night = isPlainObject(merged.night) ? merged.night : {};
    merged.night.windows = windowCheck.windows;
    const next = normalizeBiliConfig(merged);
    // P77-S8：保存校验 —— 黑名单含管理员/主人 → 明确拒绝，不静默丢弃、不备份、不写坏配置。
    // 有效管理员 = 合体层 unified.admin.biliMid（adminFromSources 口径）∪ bili.owner.mid。
    const accessCheck = validateBiliAccessForSave(merged.access, {
      ownerMid: next.owner?.mid ?? '',
      adminMids: (() => {
        try {
          const u = readUnified();
          const admin = adminFromSources({
            unified: u.hasAdmin ? u.config : { ...u.config, admin: undefined },
            bili: next,
          });
          return [admin.biliMid];
        } catch { return []; }
      })(),
    });
    if (!accessCheck.ok) {
      return { ok: false, code: accessCheck.code, error: accessCheck.error, hint: accessCheck.hint, conflicts: accessCheck.conflicts };
    }
    const accessWarnings = accessCheck.warnings.map((w) => w.message);
    const backup = backupFile(BILI_CONFIG, 'bili-config');
    writeJsonAtomic(BILI_CONFIG, next);
    return { ok: true, config: redactForUi(next), backup, warnings: [...windowCheck.warnings, ...accessWarnings] };
  });
}

export function saveUnified(incoming, { baseStamp } = {}) {
  return withConfigLock(UNIFIED_FILE, () => {
    if (baseStamp && isStale(baseStamp, fileStamp(UNIFIED_FILE))) {
      return { conflict: true, stamp: fileStamp(UNIFIED_FILE) };
    }
    const current = readUnified().config;
    // 与 saveQqConfig 一致（H-5）：UI 回传的 ******** 还原成旧值，空串才是显式清空；
    // 写盘前 encodeConfigSecrets 把三个主 token 加密，响应里的 config 再脱敏一遍。
    const restored = restoreMaskedSecrets(incoming, current);
    const next = deepMerge(current, restored);
    // M-3：显式 null = 删除键（clear-token 依赖它；deepMerge 自己删不掉键）。
    applyNullDeletes(next, restored);
    next.version = 1;
    // 记忆卡上限必须按引擎的边界收敛：否则输入 999999 会原样落盘，界面显示 999999、
    // 实际注入/容量按 100000 算，用户会以为「改了没生效」。
    next.memoryCard = normalizeMemoryCardConfig(next.memoryCard);
    // 自动启动开关：只收布尔，缺省 false；voicePack 只认两个分支。
    // 旧字段 bridge.autoStart 同步镜像 QQ，让「降级回旧版」的人看到同一份选择。
    next.platforms = isPlainObject(next.platforms) ? next.platforms : {};
    const start = isPlainObject(next.platforms.start) ? next.platforms.start : {};
    next.platforms.start = {
      qq: start.qq === true,
      bili: start.bili === true,
      voice: start.voice === true,
      voicePack: start.voicePack === 'voice-cloud' ? 'voice-cloud' : 'voice-local',
    };
    next.bridge = isPlainObject(next.bridge) ? next.bridge : {};
    next.bridge.autoStart = next.platforms.start.qq;
    const backup = backupFile(UNIFIED_FILE, 'unified-config');
    writeJsonAtomic(UNIFIED_FILE, encodeConfigSecrets(next));
    return { config: redactForUi(next), backup };
  });
}

export function pathSummary() {
  return {
    pluginRoot: PLUGIN_ROOT,
    qqbotRoot: QQBOT_ROOT,
    qqConfig: QQ_CONFIG,
    biliConfig: BILI_CONFIG,
    unifiedConfig: UNIFIED_FILE,
    dataRoot: DATA_HOME,
    dataRoot: DATA_HOME,
    dataLayout: DATA_HOME_INFO.layout,
    dataSource: DATA_HOME_INFO.source,
    bridgeStateDir: QQ_STATE_DIR,
    dshHome: DSH_HOME,
    home: HOME,
  };
}
