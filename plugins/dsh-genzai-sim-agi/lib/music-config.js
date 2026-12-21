/**
 * @file lib/music-config.js
 * @role P54-R8「音乐」页配置：music.* 默认值 / 归一（默认值 + 钳制 + 白名单）/ 旧 video.music.* 只读回退 /
 *       数据根解析（music.dataRoot / music.preferLegacy）/ 公开配置（只回已配置/未配置，不含 key 值）。
 * @exports DEFAULT_MUSIC, MUSIC_LANGUAGES, MUSIC_LANGUAGE_LABELS, MUSIC_DEMUCS_MODES,
 *          normalizeMusicSettings, mergeMusicSettings, readMusicConfig, readMusicConfigFromDisk,
 *          publicMusicConfig, musicRootInfo, musicRootFor
 * @note 纯函数为主：除了 readMusicConfigFromDisk 读一次 config.json，其余不碰磁盘。
 *       旧 `video.music.{tags,clap,acoustid,demucs}` 只在 `music.*` 对应键缺失时回退；
 *       第一次保存写新键，**不删旧键**；旧键兼容不写回。
 *       密钥只存引用名（环境变量名），公开配置只给布尔。
 */
import fs from 'node:fs';
import path from 'node:path';
import { dataPaths, resolveDataHome } from '../../../src/data-home.js';

/** 识别语言白名单（R11 会扩到 SenseVoice/Qwen/云端三路）。 */
export const MUSIC_LANGUAGES = Object.freeze(['auto', 'zh', 'en', 'ja', 'ko', 'yue']);
export const MUSIC_LANGUAGE_LABELS = Object.freeze({
  auto: '自动判断',
  zh: '中文',
  en: '英文',
  ja: '日文',
  ko: '韩语',
  yue: '粤语',
});
/** Demucs 开关：不分 / 按需 / 总是。 */
export const MUSIC_DEMUCS_MODES = Object.freeze(['off', 'on-demand', 'always']);

/** 默认值（设计 §3.2；readDefaults().unified.music 必须是同一份）。 */
export const DEFAULT_MUSIC = Object.freeze({
  enabled: true,
  // 空 = <数据根>/music；非空 = 绝对路径或相对数据根的路径。
  dataRoot: '',
  // true = 数据根回退到旧 data/video/music（迁移后仍可回退，不删旧根）。
  preferLegacy: false,
  tags: Object.freeze({ enabled: true, emotion: true, instruments: true, genre: true, scene: true }),
  clap: Object.freeze({ enabled: false }),
  identify: Object.freeze({ enabled: false, acoustidKeyRef: 'GENZAI_ACOUSTID_KEY' }),
  demucs: 'on-demand',
  speakers: Object.freeze({ enabled: false, maxSpeakers: 0 }),
  stream: Object.freeze({ enabled: false }),
  language: 'auto',
  // P54-R10 实测：4bit 权重 + 音频编码器约 6.1GiB；max_memory=6 会把模块挤到 CPU 直接失败，
  // 8151MiB 卡上默认 7GiB 才装得下（仍留约 1GiB 给推理激活）。
  // P54-R14：默认开，但只“按需加载”：没有 deep-* / home_music deep 调用时 0 进程 / 0 显存。
  // 页面开关仍可关；关掉后角色调用会明确 QWEN_AUDIO_OFF。
  deepListen: Object.freeze({ enabled: true, port: 8767, idleMs: 600000, maxMemoryGiB: 7 }),
  // TTS 同样默认开、只在 speak 时请求 8765；服务没起回 MUSIC_TTS_DOWN，不常驻。
  tts: Object.freeze({ enabled: true, maxChars: 500 }),
});

/** key 引用名只接受环境变量形状；不接受值。 */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const DATA_ROOT_MAX = 260;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function asBool(value, fallback) {
  if (value === true || value === false) return value;
  return fallback;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function invalid(code, error, hint) {
  return { ok: false, code, error, hint };
}

function group(base, patch, name) {
  const current = isPlainObject(base?.[name]) ? base[name] : (isPlainObject(DEFAULT_MUSIC[name]) ? DEFAULT_MUSIC[name] : {});
  const incoming = isPlainObject(patch?.[name]) ? patch[name] : {};
  return { ...clone(current), ...clone(incoming) };
}

/**
 * 把补丁合并进当前配置（只认已知分组，未知键丢弃；不写盘）。
 * 页面回传的公开配置带 `keys`/`callers`，不能原样塞回配置文件。
 */
export function mergeMusicSettings(base, patch) {
  const current = isPlainObject(base) ? base : DEFAULT_MUSIC;
  const input = isPlainObject(patch) ? patch : {};
  const pick = (key) => (input[key] === undefined ? current[key] : input[key]);
  return {
    enabled: pick('enabled'),
    dataRoot: pick('dataRoot'),
    preferLegacy: pick('preferLegacy'),
    tags: group(current, input, 'tags'),
    clap: group(current, input, 'clap'),
    identify: group(current, input, 'identify'),
    demucs: pick('demucs'),
    speakers: group(current, input, 'speakers'),
    stream: group(current, input, 'stream'),
    language: pick('language'),
    deepListen: group(current, input, 'deepListen'),
    tts: group(current, input, 'tts'),
  };
}

/**
 * 归一 + 校验（纯函数）：默认值兜底、数字钳制、白名单拒绝、未知键丢弃。
 * @param {object} input 合并后的完整配置
 * @returns {{ok:true, config:object}|{ok:false, code:string, error:string, hint:string}}
 */
export function normalizeMusicSettings(input) {
  const raw = isPlainObject(input) ? input : {};
  const dataRoot = String(raw.dataRoot ?? '').trim();
  if (dataRoot.length > DATA_ROOT_MAX) {
    return invalid('MUSIC_DATA_ROOT', `音乐数据目录 ${dataRoot.length} 字，超过 ${DATA_ROOT_MAX}`,
      '留空 = <数据根>/music；也可以填相对数据根的路径或绝对路径');
  }
  if (dataRoot.includes('\u0000')) {
    return invalid('MUSIC_DATA_ROOT', '音乐数据目录里有非法字符', '留空 = <数据根>/music');
  }
  const language = String(raw.language ?? '').trim();
  if (!MUSIC_LANGUAGES.includes(language)) {
    return invalid('MUSIC_LANGUAGE', `音乐语言只能是 ${MUSIC_LANGUAGES.join(' / ')}`,
      '默认 auto；本地 Fun-ASR-Nano 在调用未指定语言时使用它（只支持 auto/zh/en/ja）');
  }
  const demucs = String(raw.demucs ?? '').trim();
  if (!MUSIC_DEMUCS_MODES.includes(demucs)) {
    return invalid('MUSIC_DEMUCS', `Demucs 只能是 ${MUSIC_DEMUCS_MODES.join(' / ')}`,
      'off = 不分；on-demand = 音乐类需要歌词才分；always = 每次都分');
  }
  const legacyKeyRef = String(DEFAULT_MUSIC.identify.acoustidKeyRef);
  const keyRefRaw = String(raw.identify?.acoustidKeyRef ?? '').trim();
  const acoustidKeyRef = ENV_NAME_RE.test(keyRefRaw) ? keyRefRaw : legacyKeyRef;

  const tags = isPlainObject(raw.tags) ? raw.tags : {};
  const clap = isPlainObject(raw.clap) ? raw.clap : {};
  const identify = isPlainObject(raw.identify) ? raw.identify : {};
  const speakers = isPlainObject(raw.speakers) ? raw.speakers : {};
  const stream = isPlainObject(raw.stream) ? raw.stream : {};
  const deepListen = isPlainObject(raw.deepListen) ? raw.deepListen : {};
  const tts = isPlainObject(raw.tts) ? raw.tts : {};

  return {
    ok: true,
    config: {
      enabled: asBool(raw.enabled, DEFAULT_MUSIC.enabled),
      dataRoot,
      preferLegacy: asBool(raw.preferLegacy, DEFAULT_MUSIC.preferLegacy),
      tags: {
        enabled: asBool(tags.enabled, DEFAULT_MUSIC.tags.enabled),
        emotion: asBool(tags.emotion, DEFAULT_MUSIC.tags.emotion),
        instruments: asBool(tags.instruments, DEFAULT_MUSIC.tags.instruments),
        genre: asBool(tags.genre, DEFAULT_MUSIC.tags.genre),
        scene: asBool(tags.scene, DEFAULT_MUSIC.tags.scene),
      },
      clap: { enabled: asBool(clap.enabled, DEFAULT_MUSIC.clap.enabled) },
      identify: {
        enabled: asBool(identify.enabled, DEFAULT_MUSIC.identify.enabled),
        acoustidKeyRef,
      },
      demucs,
      speakers: {
        enabled: asBool(speakers.enabled, DEFAULT_MUSIC.speakers.enabled),
        maxSpeakers: clampInt(speakers.maxSpeakers, DEFAULT_MUSIC.speakers.maxSpeakers, 0, 8),
      },
      stream: { enabled: asBool(stream.enabled, DEFAULT_MUSIC.stream.enabled) },
      language,
      deepListen: {
        enabled: asBool(deepListen.enabled, DEFAULT_MUSIC.deepListen.enabled),
        port: clampInt(deepListen.port, DEFAULT_MUSIC.deepListen.port, 1024, 65535),
        idleMs: clampInt(deepListen.idleMs, DEFAULT_MUSIC.deepListen.idleMs, 60_000, 7_200_000),
        maxMemoryGiB: clampInt(deepListen.maxMemoryGiB, DEFAULT_MUSIC.deepListen.maxMemoryGiB, 1, 24),
      },
      tts: {
        enabled: asBool(tts.enabled, DEFAULT_MUSIC.tts.enabled),
        maxChars: clampInt(tts.maxChars, DEFAULT_MUSIC.tts.maxChars, 1, 500),
      },
    },
  };
}

/** 旧 `video.music.*` → 新键路径（只读回退）。 */
const LEGACY_MAP = Object.freeze([
  ['tags.enabled', (legacy) => legacy.tags],
  ['clap.enabled', (legacy) => legacy.clap],
  ['identify.enabled', (legacy) => legacy.acoustid],
  ['demucs', (legacy) => legacy.demucs],
]);

function hasPath(object, keyPath) {
  const parts = String(keyPath).split('.');
  let cur = object;
  for (const part of parts) {
    if (!isPlainObject(cur) || !Object.prototype.hasOwnProperty.call(cur, part)) return false;
    cur = cur[part];
  }
  return cur !== undefined;
}

function setPath(object, keyPath, value) {
  const parts = String(keyPath).split('.');
  let cur = object;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!isPlainObject(cur[part])) cur[part] = {};
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
}

/**
 * 从 unified 配置读 `music.*`；缺的键回退旧 `video.music.*`。
 * 非法值 → 默认值 + warning（页面仍能打开，保存时再校正）。
 * @returns {{config:object, valid:boolean, warnings:string[], legacy:boolean, source:'music'|'legacy'|'default'}}
 */
export function readMusicConfig(unifiedConfig) {
  const rawMusic = isPlainObject(unifiedConfig?.music) ? unifiedConfig.music : null;
  const legacy = isPlainObject(unifiedConfig?.video?.music) ? unifiedConfig.video.music : null;
  const base = clone(DEFAULT_MUSIC);
  const legacyKeys = [];
  if (legacy) {
    for (const [keyPath, read] of LEGACY_MAP) {
      const value = read(legacy);
      if (value === undefined) continue;
      // 只在新键缺失时回退；新键存在（哪怕是 false）就以新键为准。
      if (rawMusic && hasPath(rawMusic, keyPath)) continue;
      setPath(base, keyPath, value);
      legacyKeys.push(keyPath);
    }
  }
  const merged = mergeMusicSettings(base, rawMusic ?? {});
  const result = normalizeMusicSettings(merged);
  const legacyUsed = legacyKeys.length > 0;
  const source = legacyUsed ? 'legacy' : (rawMusic ? 'music' : 'default');
  if (result.ok) {
    return { config: result.config, valid: true, warnings: [], legacy: legacyUsed, source };
  }
  return {
    config: clone(DEFAULT_MUSIC),
    valid: false,
    warnings: [`配置里的 music.* 不合法，已按默认值显示：${result.error}`],
    legacy: legacyUsed,
    source: 'default',
  };
}

/**
 * 从磁盘读 unified 的 `music.*`（CLI/工具路径用；读失败按默认值，不抛）。
 * @param {{env?:object}} [opts]
 */
export function readMusicConfigFromDisk({ env = process.env } = {}) {
  let unified = {};
  try {
    const file = dataPaths(resolveDataHome({ env })).pluginConfig;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    unified = isPlainObject(parsed) ? parsed : {};
  } catch {}
  return readMusicConfig(unified);
}

/**
 * 数据根解析（纯函数）：
 *   preferLegacy=true → <home>/video/music；
 *   dataRoot 空 → <home>/music；
 *   dataRoot 非空且落在数据根内 → 用它；越界 → 回退 <home>/music 并标记 outside。
 * @returns {{root:string, mode:'legacy'|'default'|'custom', outside:boolean}}
 */
export function musicRootInfo(config, { home = '' } = {}) {
  const homePath = path.resolve(String(home || '.'));
  if (config?.preferLegacy === true) {
    return { root: path.join(homePath, 'video', 'music'), mode: 'legacy', outside: false };
  }
  const custom = String(config?.dataRoot ?? '').trim();
  if (!custom) return { root: path.join(homePath, 'music'), mode: 'default', outside: false };
  const resolved = path.isAbsolute(custom) ? path.resolve(custom) : path.resolve(homePath, custom);
  const relative = path.relative(homePath, resolved);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (outside) return { root: path.join(homePath, 'music'), mode: 'default', outside: true };
  return { root: resolved, mode: 'custom', outside: false };
}

/** 只要路径字符串（store.mjs 用）。 */
export function musicRootFor(config, opts = {}) {
  return musicRootInfo(config, opts).root;
}

/**
 * 公开配置：给页面/路由用，只含「已配置/未配置」，不含任何 key 值。
 * @param {object} config 归一后的配置
 * @param {{env?:object, acoustidConfigured?:boolean}} [opts]
 */
export function publicMusicConfig(config, { env = process.env, acoustidConfigured = false } = {}) {
  const base = normalizeMusicSettings(isPlainObject(config) ? config : DEFAULT_MUSIC);
  const value = base.ok ? base.config : clone(DEFAULT_MUSIC);
  const keyRef = value.identify.acoustidKeyRef;
  return {
    ...value,
    keys: {
      acoustid: {
        ref: keyRef,
        configured: Boolean(env?.[keyRef]) || acoustidConfigured === true,
      },
    },
  };
}
