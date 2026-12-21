/**
 * @file lib/video-config.js
 * @role P53-R5「视频」页配置：video.* 默认值 / 归一（非法给 code/error/hint）/ 公开配置（不返回密钥）
 * @exports DEFAULT_VIDEO, VIDEO_ASR_PROVIDERS, VIDEO_DEMUCS_MODES, VIDEO_LANGUAGES,
 *          VIDEO_LANGUAGE_LABELS, normalizeVideoSettings, mergeVideoSettings,
 *          readVideoConfig, readVideoConfigFromDisk, publicVideoConfig, videoEnv, keyRefs
 * @note 配置只落在 unified 的 `video` 键；云端 key 只存**引用名**（环境变量名），
 *       公开配置只给「已配置/未配置」，值永远不出宿主。
 *       `video.preferNew=false` 映射到 R4 的 `GENZAI_VIDEO_LEGACY=1`（同一套 videoRootMode），
 *       不另写一份路径判断。
 */
import fs from 'node:fs';
import { dataPaths, resolveDataHome } from '../../../src/data-home.js';

/** 识别的 ASR provider 白名单（与计划 §3.5 一致）。 */
export const VIDEO_ASR_PROVIDERS = Object.freeze(['auto', 'local-sensevoice', 'local-qwen', 'cloud-dashscope']);
/** Demucs 开关：off / 按需 / 总是。 */
export const VIDEO_DEMUCS_MODES = Object.freeze(['off', 'on-demand', 'always']);
/** 识别语言；auto = 让 provider 自己判断。P54-R11 扩 ko/yue。 */
export const VIDEO_LANGUAGES = Object.freeze(['zh', 'en', 'ja', 'ko', 'yue', 'auto']);

export const VIDEO_LANGUAGE_LABELS = Object.freeze({
  zh: '中文',
  en: '英文',
  ja: '日文',
  ko: '韩语',
  yue: '粤语',
  auto: '自动判断',
});

/** 默认配置（页面「恢复默认」与 readVideoConfig 的基线）。 */
export const DEFAULT_VIDEO = Object.freeze({
  enabled: true,
  // R4 的回退位：false → GENZAI_VIDEO_LEGACY=1 → 读写全回旧根。
  preferNew: true,
  asr: {
    provider: 'auto',
    cloud: false,
    language: 'zh',
    // P53-R8：无字幕自动听（默认开）；超过 autoMaxSec 自动跳过，显式 --asr 可覆盖。
    enabled: true,
    auto: true,
    autoMaxSec: 1800,
  },
  music: { tags: true, clap: false, acoustid: false, demucs: 'on-demand' },
  gpu: { lease: true },
  sidecar: { port: 8765, idleMinutes: 10 },
});

/** 云端 key 只给引用名；值由环境/凭据 seam 提供，本模块永不读取值。 */
export const KEY_REFS = Object.freeze({
  asrCloud: 'GENZAI_ASR_KEY',
  acoustid: 'GENZAI_ACOUSTID_KEY',
});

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

function asInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(n);
}

function invalid(code, error, hint) {
  return { ok: false, code, error, hint };
}

/**
 * 把补丁合并进当前配置（只认已知分组，未知键丢弃；不写盘）。
 * 之所以单独一层：页面会回传公开配置（带 keys/callers），不能原样塞进配置文件。
 */
export function mergeVideoSettings(base, patch) {
  const current = isPlainObject(base) ? base : DEFAULT_VIDEO;
  const input = isPlainObject(patch) ? patch : {};
  const group = (name) => ({
    ...clone(current[name] ?? DEFAULT_VIDEO[name] ?? {}),
    ...(isPlainObject(input[name]) ? input[name] : {}),
  });
  const out = {
    enabled: input.enabled === undefined ? current.enabled !== false : input.enabled !== false,
    preferNew: input.preferNew === undefined ? current.preferNew !== false : input.preferNew !== false,
    asr: group('asr'),
    music: group('music'),
    gpu: group('gpu'),
    sidecar: group('sidecar'),
  };
  return out;
}

/**
 * 归一 + 校验（纯函数）。
 * @param {object} input 合并后的完整配置
 * @returns {{ok:true, config:object}|{ok:false, code:string, error:string, hint:string}}
 */
export function normalizeVideoSettings(input) {
  const raw = isPlainObject(input) ? input : {};
  const asr = isPlainObject(raw.asr) ? raw.asr : {};
  const music = isPlainObject(raw.music) ? raw.music : {};
  const gpu = isPlainObject(raw.gpu) ? raw.gpu : {};
  const sidecar = isPlainObject(raw.sidecar) ? raw.sidecar : {};

  const provider = String(asr.provider ?? '').trim();
  if (!VIDEO_ASR_PROVIDERS.includes(provider)) {
    return invalid('VIDEO_ASR_PROVIDER', `ASR 引擎只能是 ${VIDEO_ASR_PROVIDERS.join(' / ')}`,
      'auto = 说话走 SenseVoice、音乐/歌词走 Qwen；默认 auto');
  }
  const language = String(asr.language ?? '').trim();
  if (!VIDEO_LANGUAGES.includes(language)) {
    return invalid('VIDEO_ASR_LANGUAGE', `识别语言只能是 ${VIDEO_LANGUAGES.join(' / ')}`,
      '默认中文；auto 让引擎自己判断');
  }
  const autoMaxSec = asInt(asr.autoMaxSec ?? DEFAULT_VIDEO.asr.autoMaxSec, NaN);
  if (!Number.isFinite(autoMaxSec) || autoMaxSec < 60 || autoMaxSec > 7200) {
    return invalid('VIDEO_ASR_AUTO_MAX', '自动识别上限必须是 60–7200 秒的整数',
      '默认 1800（30 分钟）；超过就跳过自动识别，显式 --asr 可覆盖');
  }
  const demucs = String(music.demucs ?? '').trim();
  if (!VIDEO_DEMUCS_MODES.includes(demucs)) {
    return invalid('VIDEO_DEMUCS_MODE', `Demucs 只能是 ${VIDEO_DEMUCS_MODES.join(' / ')}`,
      'off = 不用；on-demand = 音乐类且要歌词才开；always = 每次都分');
  }
  const port = asInt(sidecar.port, NaN);
  if (!Number.isFinite(port) || port < 1024 || port > 65535) {
    return invalid('VIDEO_SIDECAR_PORT', '边车端口必须是 1024–65535 的整数',
      '默认 8765；只绑 127.0.0.1，不会对外开放');
  }
  const idleMinutes = asInt(sidecar.idleMinutes, NaN);
  if (!Number.isFinite(idleMinutes) || idleMinutes < 1 || idleMinutes > 120) {
    return invalid('VIDEO_SIDECAR_IDLE', '空闲自动停必须是 1–120 分钟',
      '默认 10 分钟；到点自动停边车，下次用时再启动');
  }

  return {
    ok: true,
    config: {
      enabled: asBool(raw.enabled, DEFAULT_VIDEO.enabled),
      preferNew: asBool(raw.preferNew, DEFAULT_VIDEO.preferNew),
      asr: {
        provider,
        cloud: asBool(asr.cloud, DEFAULT_VIDEO.asr.cloud),
        language,
        enabled: asBool(asr.enabled, DEFAULT_VIDEO.asr.enabled),
        auto: asBool(asr.auto, DEFAULT_VIDEO.asr.auto),
        autoMaxSec,
      },
      music: {
        tags: asBool(music.tags, DEFAULT_VIDEO.music.tags),
        clap: asBool(music.clap, DEFAULT_VIDEO.music.clap),
        acoustid: asBool(music.acoustid, DEFAULT_VIDEO.music.acoustid),
        demucs,
      },
      gpu: { lease: asBool(gpu.lease, DEFAULT_VIDEO.gpu.lease) },
      sidecar: { port, idleMinutes },
    },
  };
}

/**
 * 从 unified 配置读 video.*（非法值回默认，并带一条可读 warning；不抛）。
 * @returns {{config:object, valid:boolean, warnings:string[]}}
 */
export function readVideoConfig(unifiedConfig) {
  const raw = isPlainObject(unifiedConfig?.video) ? unifiedConfig.video : {};
  const merged = mergeVideoSettings(DEFAULT_VIDEO, raw);
  const result = normalizeVideoSettings(merged);
  if (result.ok) return { config: result.config, valid: true, warnings: [] };
  // 手改配置写坏了：页面仍要能打开，用默认值 + 一条 warning，保存时再校正。
  return {
    config: clone(DEFAULT_VIDEO),
    valid: false,
    warnings: [`配置里的 video.* 不合法，已按默认值显示：${result.error}`],
  };
}

/**
 * 从磁盘读 unified 的 `video.*`（CLI 用；读失败按默认值，不抛）。
 * @param {{env?:object}} [opts]
 */
export function readVideoConfigFromDisk({ env = process.env } = {}) {
  let unified = {};
  try {
    const file = dataPaths(resolveDataHome()).pluginConfig;
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    unified = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {}
  return readVideoConfig(unified);
}

/**
 * 公开配置：给页面/路由用，**只含已配置/未配置**，不含任何 key/token 值。
 * @param {object} config 归一后的配置
 * @param {{env?:object, acoustidConfigured?:boolean}} [opts]
 */
export function publicVideoConfig(config, { env = process.env, acoustidConfigured = false } = {}) {
  const base = normalizeVideoSettings(isPlainObject(config) ? config : DEFAULT_VIDEO);
  const value = base.ok ? base.config : clone(DEFAULT_VIDEO);
  return {
    ...value,
    // 只读徽标：video_cli 只给 B站 与主循环（R3 工具面已落地）。
    callers: ['bili', 'main'],
    keys: {
      asrCloud: { env: KEY_REFS.asrCloud, configured: Boolean(env?.[KEY_REFS.asrCloud]) },
      // R9：key 也可能来自 `<视频根>/server/acoustid.key`（宿主读文件后只传布尔）。
      acoustid: { env: KEY_REFS.acoustid, configured: Boolean(env?.[KEY_REFS.acoustid]) || acoustidConfigured === true },
    },
  };
}

/**
 * 映射到 R4 的环境变量语义：preferNew=false → GENZAI_VIDEO_LEGACY=1。
 * 其它情况不改环境（保留外部显式设置）。
 * @param {object} [env]
 * @param {object} [config]
 */
export function videoEnv(env = process.env, config = DEFAULT_VIDEO) {
  const out = { ...(env ?? {}) };
  if (config?.preferNew === false) out.GENZAI_VIDEO_LEGACY = '1';
  return out;
}

/** 兼容旧名（路由/测试里可能用 keyRefs）。 */
export const keyRefs = KEY_REFS;
