/**
 * @file src/paint-config.js
 * @role 画画配置归一（供 subsystems.paint 与宿主/工具共用）
 * @exports DEFAULT_PAINT_CONFIG, normalizePaintConfig, paintConfigFrom, isLoopbackPaintUrl
 * @note 纯逻辑；地址只接受本机回环，目录只接受绝对路径（不是盘符根）。
 */
import path from 'node:path';
import {
  DEFAULT_PAINT_COMFY_URL, DEFAULT_PAINT_GATEWAY_URL, DEFAULT_PAINT_INBOX_DIR,
  DEFAULT_PAINT_LAUNCHER_DIR, DEFAULT_PAINT_MODELS, DEFAULT_PAINT_OUTPUT_DIR,
} from './paint-defaults.js';

export const DEFAULT_PAINT_CONFIG = Object.freeze({
  enabled: false,
  model: '',
  effort: '',
  preset: 'genzai-paint',
  workspaceTitle: 'GENZAI-画画',
  gatewayUrl: DEFAULT_PAINT_GATEWAY_URL,
  comfyUrl: DEFAULT_PAINT_COMFY_URL,
  launcherDir: DEFAULT_PAINT_LAUNCHER_DIR,
  outputDir: DEFAULT_PAINT_OUTPUT_DIR,
  inboxDir: DEFAULT_PAINT_INBOX_DIR,
  autoStart: true,
  timeoutMs: 600000,
  queueWaitMs: 120000,
  maxQueue: 3,
  maxReferenceImages: 4,
  maxImageSide: 1024,
  autoRetry: true,
  retryMaxSide: 768,
  qqAutoSave: true,
  // P43-R5：视频/音乐/自动放大/资产库。默认值见 PLAN §4.4；页面在 R7 接。
  videoEnabled: true,
  // P80-S8：视频引擎（auto|comfyui|tela）。auto = 空闲的本地引擎优先；
  // 缺省时 paint-service 也按 auto 处理，这里补上是为了页面能读写同一个键。
  videoEngine: 'auto',
  videoMaxSeconds: 3,
  videoMaxSide: 480,
  videoTimeoutMs: 900000,
  musicEnabled: true,
  musicMaxSeconds: 120,
  musicDefaultInstrumental: true,
  musicTimeoutMs: 900000,
  autoUpscaleDefault: false,
  libraryPageSize: 40,
  storageWarnBytes: 20 * 1024 * 1024 * 1024,
  defaultModels: DEFAULT_PAINT_MODELS,
});

function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function text(value, fallback = '') {
  const s = String(value ?? '').trim();
  return s || fallback;
}

function effort(value) {
  const s = String(value ?? '').trim();
  return ['low', 'high', 'max'].includes(s) ? s : '';
}

/** P80-S8：视频引擎只认 auto / comfyui / tela；别的值回默认（auto）。 */
function videoEngine(value, fallback) {
  const s = String(value ?? '').trim().toLowerCase();
  return ['auto', 'comfyui', 'tela'].includes(s) ? s : fallback;
}

/** 只接受本机回环 URL；不合法回退默认。 */
export function isLoopbackPaintUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function loopbackUrl(value, fallback) {
  const raw = String(value ?? '').trim().replace(/\/+$/, '');
  return isLoopbackPaintUrl(raw) ? raw : fallback;
}

function safeDir(value, fallback) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  try {
    const resolved = path.resolve(raw);
    if (resolved === path.parse(resolved).root) return fallback;
    return resolved.replace(/\\+$/, '');
  } catch {
    return fallback;
  }
}

function models(raw, fallback) {
  const input = plain(raw);
  return {
    image: text(input.image, fallback.image),
    edit: text(input.edit, fallback.edit),
    upscale: text(input.upscale, fallback.upscale),
  };
}

/** 任意输入 → 可安全落盘/使用的画画配置。 */
export function normalizePaintConfig(raw = {}) {
  const input = plain(raw);
  const d = DEFAULT_PAINT_CONFIG;
  return {
    enabled: bool(input.enabled, d.enabled),
    model: text(input.model, ''),
    effort: effort(input.effort),
    preset: text(input.preset, d.preset),
    workspaceTitle: text(input.workspaceTitle, d.workspaceTitle),
    gatewayUrl: loopbackUrl(input.gatewayUrl, d.gatewayUrl),
    comfyUrl: loopbackUrl(input.comfyUrl, d.comfyUrl),
    launcherDir: safeDir(input.launcherDir, d.launcherDir),
    outputDir: safeDir(input.outputDir, d.outputDir),
    inboxDir: safeDir(input.inboxDir, d.inboxDir),
    autoStart: bool(input.autoStart, d.autoStart),
    timeoutMs: num(input.timeoutMs, d.timeoutMs, 60000, 900000),
    queueWaitMs: num(input.queueWaitMs, d.queueWaitMs, 10000, 300000),
    maxQueue: num(input.maxQueue, d.maxQueue, 1, 10),
    maxReferenceImages: num(input.maxReferenceImages, d.maxReferenceImages, 1, 8),
    maxImageSide: num(input.maxImageSide, d.maxImageSide, 512, 2048),
    autoRetry: bool(input.autoRetry, d.autoRetry),
    retryMaxSide: num(input.retryMaxSide, d.retryMaxSide, 512, 1536),
    qqAutoSave: bool(input.qqAutoSave, d.qqAutoSave),
    videoEnabled: bool(input.videoEnabled, d.videoEnabled),
    videoEngine: videoEngine(input.videoEngine, d.videoEngine),
    videoMaxSeconds: num(input.videoMaxSeconds, d.videoMaxSeconds, 2, 5),
    videoMaxSide: num(input.videoMaxSide, d.videoMaxSide, 360, 720),
    videoTimeoutMs: num(input.videoTimeoutMs, d.videoTimeoutMs, 60000, 1800000),
    musicEnabled: bool(input.musicEnabled, d.musicEnabled),
    musicMaxSeconds: num(input.musicMaxSeconds, d.musicMaxSeconds, 30, 300),
    musicDefaultInstrumental: bool(input.musicDefaultInstrumental, d.musicDefaultInstrumental),
    musicTimeoutMs: num(input.musicTimeoutMs, d.musicTimeoutMs, 60000, 1800000),
    autoUpscaleDefault: bool(input.autoUpscaleDefault, d.autoUpscaleDefault),
    libraryPageSize: num(input.libraryPageSize, d.libraryPageSize, 12, 100),
    storageWarnBytes: num(input.storageWarnBytes, d.storageWarnBytes, 1024 * 1024 * 1024, 1024 * 1024 * 1024 * 1024),
    defaultModels: models(input.defaultModels, d.defaultModels),
  };
}

/** 从整份 config.json 或直接 paint 块取配置。 */
export function paintConfigFrom(config = {}) {
  if (config && typeof config === 'object' && config.subsystems?.paint) {
    return normalizePaintConfig(config.subsystems.paint);
  }
  if (config && typeof config === 'object' && config.paint && typeof config.paint === 'object') {
    return normalizePaintConfig(config.paint);
  }
  return normalizePaintConfig(config);
}
