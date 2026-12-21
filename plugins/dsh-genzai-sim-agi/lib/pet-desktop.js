/**
 * @file lib/pet-desktop.js
 * @role 桌宠「眼睛」的宿主侧状态：前台摘要、试拍请求/回传、打码图内存、审计
 * @exports createPetDesktopService, normalizeDesktopSettings
 * @depends pet-app/src/desktop.js（纯规则，避免宿主与 pet-app 两套正则）
 * @note 只放内存 + 可选打码图；默认不落盘。审计只有 {at, action, masked, sent, model, ok}，
 *       不记标题/进程名/OCR 原文/图片。
 * @ai 改前端/端点前先读 _work/P66/BRIEF-S4.md 与 docs/PET.md「眼睛与隐私」。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import desktopRules from '../pet-app/src/desktop.js';
import { petRoot } from './pet-config.js';
import { VISION_BASE64_MAX } from '../../../src/vision-image.js';

const { normalizeEyes } = desktopRules;

/** 单张打码 PNG 上限；超过就明确失败，不降质发原图。 */
export const MAX_SHOT_BYTES = 6 * 1024 * 1024;
/** 1/30 秒的看图限。 */
export const VISION_COOLDOWN_MS = 30000;
/** P67-S3：`home_eye` 的小时限额（工具调用；页面试拍不算）。 */
export const EYE_LIMITS = Object.freeze({
  windowMs: 60 * 60 * 1000,
  summaryPerHour: 30,
  shotPerHour: 6,
  visionCooldownMs: VISION_COOLDOWN_MS,
});
/** 保留打码图最多 20 张（只有 keepShots=true 才会写）。 */
export const MAX_KEEP_SHOTS = 20;
const PENDING_TTL_MS = 30000;
const MAX_OCR_SUMMARY = 1600;

function nowIso(now) {
  return new Date(now).toISOString();
}

function randomId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function clip(value, max) {
  return String(value === undefined || value === null ? '' : value).slice(0, max);
}

function intOr(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function normalizeCategories(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const key of desktopRules.MASK_KEYS) {
    const value = intOr(src[key], 0);
    if (value > 0) out[key] = Math.min(9999, value);
  }
  return out;
}

/** 页面的设置归一（和 pet-app 共用一份）。 */
export function normalizeDesktopSettings(raw = {}) {
  return normalizeEyes(raw);
}

/** 摘要最多 3 行（主循环 `home_eye summary` 与页面共用）。 */
export const DESKTOP_BRIEF_MAX_LINES = 3;

function formatClock(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * 把宿主已收到的前台摘要归一成“她心里知道的桌面”。纯函数，不读文件/不抓屏。
 * 标题**原样保留在内存对象里**；对外（页面 / 工具）必须过 `publicDesktopBrief()`。
 *
 * @param {{summary?:object|null, focus?:boolean, locked?:boolean, at?:number}} input
 * @returns {{ok:true, at:number, atText:string, app:string, title:string, fullscreen:boolean,
 *            focus:boolean, locked:boolean}|{ok:false, code:string, error:string, hint:string}}
 */
export function buildDesktopBrief({ summary = null, focus = false, locked = false, at = 0 } = {}) {
  if (!summary || (!summary.process && !summary.title && !summary.pid)) {
    return {
      ok: false,
      code: 'PET_FOREGROUND_EMPTY',
      error: '还没读到前台窗口',
      hint: '等 ta 下一次读前台，或到「桌宠」页点「测前台」',
    };
  }
  const stamp = Number(at) > 0 ? Number(at) : (Date.parse(String(summary.at || '')) || 0);
  return {
    ok: true,
    at: stamp,
    atText: formatClock(stamp),
    app: clip(summary.process, 40) || '（未知应用）',
    title: clip(summary.title, 80),
    fullscreen: summary.fullscreen === true,
    focus: focus === true,
    locked: locked === true,
  };
}

/** 1–3 行人类可读摘要；标题只在 showTitle=true 时出现（她心里知道≠当众念）。 */
export function formatDesktopBriefLines(brief, { showTitle = false } = {}) {
  if (!brief || brief.ok !== true) return [];
  const flags = [
    brief.fullscreen ? '全屏' : '',
    brief.focus ? '专注' : '',
    brief.locked ? '锁屏' : '',
  ].filter(Boolean);
  const lines = [
    `桌面：${brief.app}${flags.length ? `（${flags.join('、')}）` : ''}${brief.atText ? ` · ${brief.atText}` : ''}`,
  ];
  if (showTitle && brief.title) lines.push(`标题：${brief.title}`);
  return lines.slice(0, DESKTOP_BRIEF_MAX_LINES);
}

/** 对外快照：标题按 showTitle 脱敏；页面/工具都走这里，避免两处规则漂移。 */
export function publicDesktopBrief(brief, { showTitle = false } = {}) {
  if (!brief) return null;
  if (brief.ok !== true) return { ...brief, lines: [] };
  return {
    ...brief,
    title: showTitle ? brief.title : '',
    titleAvailable: Boolean(brief.title),
    lines: formatDesktopBriefLines(brief, { showTitle }),
  };
}

/**
 * 后台状态。所有方法都不抛：调用方是 HTTP 路由，失败必须带 code/hint。
 *
 * @param {object} opts
 * @param {string} opts.stateDir
 * @param {object} opts.petRuntime
 * @param {() => boolean} [opts.getFocus]
 * @param {(msg:string, ...args:any[])=>void} [opts.pluginLog]
 * @param {() => number} [opts.now]
 */
export function createPetDesktopService({
  stateDir,
  petRuntime = null,
  getFocus = () => false,
  pluginLog = () => {},
  now = () => Date.now(),
} = {}) {
  const root = petRoot(stateDir);
  const shotsDir = path.join(root, 'shots');
  const auditFile = path.join(root, 'audit.jsonl');

  /** @type {null | {summary:object, checkedAt:number, changedAt:number}} */
  let last = null;
  let lastCheckedAt = 0;
  let lastError = '';
  let locked = false;
  let forceForegroundSeq = 0;
  /** P67-S3：`home_eye` 限额（只存时间戳，不存内容）。 */
  let summaryHits = [];
  let shotHits = [];
  let lastEyeSummaryAt = 0;
  let lastEyeShotAt = 0;
  /** @type {null | {id:string, kind:string, at:number}} */
  let pending = null;
  let pendingTimer = null;
  /** @type {null | {id:string, png:Buffer, at:number, width:number, height:number, maskedCount:number, categories:object, ocrText:string, kept:boolean}} */
  let shot = null;
  /** @type {null | {at:number, ok:boolean, mode:string, degraded:boolean, text:string, code:string, error:string, hint:string, model:string}} */
  let vision = null;
  let lastVisionAt = 0;
  const waiters = new Map();

  function settings() {
    try {
      const all = petRuntime?.settings ? petRuntime.settings() : {};
      return normalizeEyes(all?.eyes || {});
    } catch {
      return normalizeEyes({});
    }
  }

  function petRunning() {
    try { return petRuntime?.status ? petRuntime.status().running === true : false; } catch { return false; }
  }

  function audit({ action = 'shot', masked, sent, model, ok }) {
    const event = {
      at: nowIso(now()),
      action: clip(action, 24) || 'shot',
      masked: masked === true,
      sent: sent === true,
      model: clip(model, 80),
      ok: ok === true,
    };
    try {
      fs.mkdirSync(root, { recursive: true });
      fs.appendFileSync(auditFile, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      pluginLog('[pet-desktop] 写审计失败：', clip(error?.message ?? error, 160));
    }
    return event;
  }

  function stateForPet() {
    const eyes = settings();
    return {
      ok: true,
      intervalMs: eyes.intervalMs,
      summaryIntervalMs: eyes.summaryIntervalMs,
      fullscreen: eyes.fullscreen,
      peek: eyes.peek,
      showTitle: eyes.showTitle,
      mask: eyes.mask,
      keepShots: eyes.keepShots,
      focus: getFocus() === true,
      locked,
      forceForeground: forceForegroundSeq,
      request: pending ? { id: pending.id, kind: pending.kind, source: pending.source || 'page', at: pending.at } : null,
      checkedAt: lastCheckedAt,
    };
  }

  /**
   * 当前桌面的内部快照（**带标题**，只给宿主 brain 采样用）；页面/工具用 `stateForPage().desktopBrief`。
   * 不抓屏、不落盘，纯读 `last` 内存。
   */
  function desktopBriefSnapshot() {
    return buildDesktopBrief({
      summary: last?.summary || null,
      focus: getFocus() === true,
      locked,
      at: last?.checkedAt || 0,
    });
  }

  function stateForPage() {
    const eyes = settings();
    const focus = getFocus() === true;
    const runtime = petRuntime?.status ? petRuntime.status() : {};
    const brief = desktopBriefSnapshot();
    const lastPublic = last ? {
      at: nowIso(last.checkedAt),
      changedAt: nowIso(last.changedAt),
      app: last.summary.process || '（未知）',
      pid: last.summary.pid,
      fullscreen: last.summary.fullscreen === true,
      ...(eyes.showTitle ? { title: last.summary.title } : {}),
    } : null;
    return {
      ok: true,
      settings: eyes,
      focus,
      locked,
      running: runtime.running === true,
      last: lastPublic,
      desktopBrief: publicDesktopBrief(brief, { showTitle: eyes.showTitle }),
      summaryIntervalMs: eyes.summaryIntervalMs,
      // P67-S3：home_eye 的剩余额度（页面眼睛卡/审计用；不含标题/图片）。
      eye: eyeLimits(),
      lastCheckedAt,
      lastError,
      request: pending ? { id: pending.id, kind: pending.kind, source: pending.source || 'page', at: pending.at } : null,
      shot: shot ? {
        id: shot.id,
        at: nowIso(shot.at),
        width: shot.width,
        height: shot.height,
        maskedCount: shot.maskedCount,
        categories: { ...shot.categories },
        kept: shot.kept === true,
      } : null,
      vision: vision ? { ...vision } : null,
      visionCooldownMs: VISION_COOLDOWN_MS,
      canVisionAt: lastVisionAt ? lastVisionAt + VISION_COOLDOWN_MS : 0,
      serverTime: now(),
    };
  }

  /**
   * pet-app 上报前台摘要。`changed:false` 只当心跳，不覆盖标题。
   */
  function ingestForeground(body = {}) {
    const checkedAt = Number(body.checkedAt) > 0 ? Number(body.checkedAt) : now();
    lastCheckedAt = checkedAt;
    if (body.locked !== undefined) locked = body.locked === true;
    if (body.ok === false) {
      lastError = clip(body.code || 'PET_FOREGROUND_FAILED', 40);
      return { ok: true, changed: false, failed: true, code: lastError };
    }
    if (body.changed === false && last) {
      lastError = '';
      if (body.fullscreen !== undefined) last.summary.fullscreen = body.fullscreen === true;
      return { ok: true, changed: false };
    }
    // P67-S3-hotfix：心跳带完整摘要但宿主还没存过 last（宿主刚重启/首包 ack 丢失）→ 按首次摘要建 last。
    // 空心跳（没有 process/title/pid）仍然只当心跳，不制造空摘要。
    const hasDigest = Boolean(body.process || body.title || body.pid);
    if (body.changed === false && !hasDigest) {
      lastError = '';
      return { ok: true, changed: false };
    }
    lastError = '';
    const summary = {
      title: clip(body.title, 80),
      process: clip(body.process, 40),
      pid: Math.max(0, intOr(body.pid, 0)),
      hwnd: Math.max(0, intOr(body.hwnd, 0)),
      fullscreen: body.fullscreen === true,
      at: clip(body.at, 40) || nowIso(checkedAt),
    };
    if (!summary.process && !summary.title && !summary.pid) {
      return { ok: false, code: 'PET_FOREGROUND_EMPTY', error: '前台摘要为空', hint: '确认 helper 能读到前台窗口；不会读取窗口内容' };
    }
    const changed = !last
      || last.summary.process !== summary.process
      || last.summary.pid !== summary.pid
      || last.summary.title !== summary.title
      || last.summary.fullscreen !== summary.fullscreen;
    last = { summary, checkedAt, changedAt: changed ? checkedAt : (last?.changedAt || checkedAt) };
    return { ok: true, changed, ...(body.changed === false ? { recovered: true } : {}) };
  }

  function requestForeground() {
    forceForegroundSeq += 1;
    return { ok: true, forceForeground: forceForegroundSeq };
  }

  function clearPending() {
    pending = null;
    if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
  }

  function requestShot({ source = 'page' } = {}) {
    if (!petRunning()) {
      return { ok: false, code: 'PET_OFFLINE', error: '桌宠没在运行，拍不了', hint: '先到「桌宠」页启动 ta，再点试拍' };
    }
    if (pending) return { ok: true, request: pending, reused: true };
    // P67-S3：source 只用来决定 keepShots（页面试拍可留、home_eye 工具不留），不进审计。
    pending = { id: randomId('s'), kind: 'shot', source: source === 'eye' ? 'eye' : 'page', at: now() };
    pendingTimer = setTimeout(() => {
      if (pending && pending.kind === 'shot') {
        const id = pending.id;
        clearPending();
        const waiter = waiters.get(id);
        if (waiter) waiter({ ok: false, code: 'PET_SHOT_TIMEOUT', error: '桌宠没在 30 秒内回传截图', hint: '确认桌宠在跑；试拍只在本机处理' });
      }
    }, PENDING_TTL_MS);
    pendingTimer.unref?.();
    return { ok: true, request: pending };
  }

  function waitShot(id, timeoutMs = 15000) {
    if (!id) return Promise.resolve({ ok: false, code: 'PET_SHOT_BAD_ID' });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        resolve({ ok: false, code: 'PET_SHOT_TIMEOUT', error: '桌宠没在 15 秒内回传截图', hint: '确认桌宠在跑；试拍只在本机处理' });
      }, Math.max(1000, Math.min(60000, timeoutMs)));
      timer.unref?.();
      waiters.set(id, (value) => {
        clearTimeout(timer);
        waiters.delete(id);
        resolve(value);
      });
    });
  }

  function resolveWaiter(id, value) {
    const waiter = waiters.get(id);
    if (waiter) waiter(value);
  }

  function saveShotFile(id, png) {
    try {
      fs.mkdirSync(shotsDir, { recursive: true });
      const file = path.join(shotsDir, `${id.replace(/[^A-Za-z0-9_-]/g, '')}.png`);
      if (!file.startsWith(`${shotsDir}${path.sep}`)) return false;
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, png, { mode: 0o600 });
      fs.renameSync(tmp, file);
      pruneShots();
      return true;
    } catch (error) {
      pluginLog('[pet-desktop] 保存打码图失败：', clip(error?.message ?? error, 160));
      return false;
    }
  }

  function pruneShots() {
    try {
      const files = fs.readdirSync(shotsDir)
        .filter((name) => /^shot-[A-Za-z0-9_-]+\.png$/.test(name))
        .map((name) => {
          const file = path.join(shotsDir, name);
          let mtime = 0;
          try { mtime = fs.statSync(file).mtimeMs; } catch {}
          return { file, mtime };
        })
        .sort((a, b) => a.mtime - b.mtime);
      while (files.length > MAX_KEEP_SHOTS) {
        const item = files.shift();
        try { fs.unlinkSync(item.file); } catch {}
      }
    } catch {}
  }

  function clearShots() {
    shot = null;
    let removed = 0;
    try {
      if (fs.existsSync(shotsDir)) {
        for (const name of fs.readdirSync(shotsDir)) {
          if (!/^shot-[A-Za-z0-9_-]+\.png$/.test(name)) continue;
          try { fs.unlinkSync(path.join(shotsDir, name)); removed += 1; } catch {}
        }
      }
    } catch {}
    return { ok: true, removed };
  }

  function failShot({ requestId, code, error, hint }) {
    const id = String(requestId || (pending && pending.id) || '');
    const result = {
      ok: false,
      code: clip(code || 'PET_SHOT_FAILED', 40),
      error: clip(error || '这次没拍成', 160),
      hint: clip(hint || '重试一次；原图不会上传，也不会发给模型', 200),
    };
    audit({ masked: false, sent: false, model: '', ok: false });
    if (pending && (!id || pending.id === id)) clearPending();
    if (id) resolveWaiter(id, result);
    return result;
  }

  function ingestShot(body = {}) {
    if (body.ok === false) {
      return failShot({ requestId: body.requestId, code: body.code || 'PET_SHOT_FAILED' });
    }
    if (body.masked !== true) {
      return failShot({
        requestId: body.requestId,
        code: 'PET_SHOT_UNMASKED',
        error: '收到未打码的截图，已拒绝',
        hint: '任何情况下都不把原图发给模型；请重拍',
      });
    }
    const requestId = clip(body.requestId, 64);
    if (pending && requestId && pending.id !== requestId) {
      return failShot({
        requestId,
        code: 'PET_SHOT_STALE',
        error: '这张截图对应的请求已经过期',
        hint: '重新点「试拍」',
      });
    }
    const base64 = String(body.png || '');
    if (!base64 || base64.length > Math.ceil(MAX_SHOT_BYTES * 4 / 3) + 16) {
      return failShot({ requestId, code: 'PET_SHOT_TOO_BIG', error: '截图太大或为空', hint: '重拍一次；超过 6MB 的图不会接收' });
    }
    let png = null;
    try { png = Buffer.from(base64, 'base64'); } catch { png = null; }
    if (!png || !png.length || png.length > MAX_SHOT_BYTES) {
      return failShot({ requestId, code: 'PET_SHOT_TOO_BIG', error: '截图太大或为空', hint: '重拍一次；超过 6MB 的图不会接收' });
    }
    if (!(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47)) {
      return failShot({ requestId, code: 'PET_SHOT_BAD_IMAGE', error: '收到的不是 PNG', hint: '重拍一次' });
    }
    const width = Math.max(0, intOr(body.width, 0));
    const height = Math.max(0, intOr(body.height, 0));
    if (!width || !height || width > 10000 || height > 10000) {
      return failShot({ requestId, code: 'PET_SHOT_BAD_IMAGE', error: '截图尺寸不合法', hint: '重拍一次' });
    }
    const id = requestId || randomId('shot');
    const requestSource = pending && requestId && pending.id === requestId && pending.source === 'eye' ? 'eye' : 'page';
    shot = {
      id: id.startsWith('shot-') ? id : `shot-${id.replace(/^s-/, '')}`,
      png,
      at: now(),
      width,
      height,
      maskedCount: Math.max(0, Math.min(9999, intOr(body.maskedCount, 0))),
      categories: normalizeCategories(body.categories),
      ocrText: clip(body.ocrSummary, MAX_OCR_SUMMARY),
      source: requestSource,
      kept: false,
    };
    const eyes = settings();
    // P67-S3：keepShots 只影响**页面试拍**；home_eye 工具看完就丢，不落盘。
    if (eyes.keepShots && requestSource !== 'eye') shot.kept = saveShotFile(shot.id, png);
    audit({ masked: true, sent: false, model: '', ok: true });
    if (pending && (!requestId || pending.id === requestId)) clearPending();
    const meta = {
      id: shot.id, at: nowIso(shot.at), width, height,
      maskedCount: shot.maskedCount, categories: { ...shot.categories }, kept: shot.kept === true,
      source: requestSource,
    };
    if (requestId) resolveWaiter(requestId, { ok: true, shot: meta });
    return { ok: true, shot: meta };
  }

  function currentShot() {
    if (!shot) return null;
    return {
      id: shot.id, png: shot.png, width: shot.width, height: shot.height,
      maskedCount: shot.maskedCount, categories: { ...shot.categories },
      ocrText: shot.ocrText, source: shot.source || 'page', at: shot.at,
    };
  }

  function shotMeta() {
    return shot ? {
      id: shot.id, at: nowIso(shot.at), width: shot.width, height: shot.height,
      maskedCount: shot.maskedCount, categories: { ...shot.categories }, kept: shot.kept === true,
      source: shot.source || 'page',
    } : null;
  }

  function shotPng() {
    return shot ? { id: shot.id, png: shot.png } : null;
  }

  function visionAllowed() {
    const elapsed = now() - lastVisionAt;
    if (!lastVisionAt || elapsed >= VISION_COOLDOWN_MS) return { ok: true };
    return {
      ok: false,
      code: 'PET_VISION_RATE',
      error: `刚看过一次，再等 ${Math.ceil((VISION_COOLDOWN_MS - elapsed) / 1000)} 秒`,
      hint: '1/30 秒限；不是故障',
      retryAt: lastVisionAt + VISION_COOLDOWN_MS,
    };
  }

  function noteVisionStart() {
    lastVisionAt = now();
  }

  function recordVision(result = {}) {
    vision = {
      at: now(),
      ok: result.ok === true,
      mode: clip(result.mode || '', 16),
      degraded: result.degraded === true,
      text: clip(result.text || '', 240),
      code: clip(result.code || '', 40),
      error: clip(result.error || '', 160),
      hint: clip(result.hint || '', 200),
      model: clip(result.model || '', 80),
    };
    audit({
      masked: true,
      sent: result.sent === true,
      model: vision.model,
      ok: vision.ok,
    });
    return { ...vision };
  }

  // ── P67-S3：home_eye（summary / shot）的限额与摘要 ─────────────────────────

  function hourHits(list, stamp) {
    return list.filter((at) => stamp - at < EYE_LIMITS.windowMs);
  }

  function eyeLimits(stamp = now()) {
    summaryHits = hourHits(summaryHits, stamp);
    shotHits = hourHits(shotHits, stamp);
    return {
      windowMs: EYE_LIMITS.windowMs,
      summary: {
        used: summaryHits.length,
        perHour: EYE_LIMITS.summaryPerHour,
        remaining: Math.max(0, EYE_LIMITS.summaryPerHour - summaryHits.length),
        retryAt: summaryHits.length ? summaryHits[0] + EYE_LIMITS.windowMs : 0,
      },
      shot: {
        used: shotHits.length,
        perHour: EYE_LIMITS.shotPerHour,
        remaining: Math.max(0, EYE_LIMITS.shotPerHour - shotHits.length),
        retryAt: shotHits.length ? shotHits[0] + EYE_LIMITS.windowMs : 0,
      },
      vision: { cooldownMs: VISION_COOLDOWN_MS, canAt: lastVisionAt ? lastVisionAt + VISION_COOLDOWN_MS : 0 },
      lastSummaryAt: lastEyeSummaryAt,
      lastShotAt: lastEyeShotAt,
    };
  }

  function eyeRateError(action, limits) {
    const cap = action === 'shot' ? EYE_LIMITS.shotPerHour : EYE_LIMITS.summaryPerHour;
    const label = action === 'shot' ? '截图' : '桌面摘要';
    return {
      ok: false,
      action,
      code: 'PET_EYE_RATE_LIMIT',
      error: `${label}一小时最多 ${cap} 次，已经用完了`,
      hint: action === 'shot' ? 'ta 心里有桌面摘要；不急的话过一会儿再让 ta 看' : '等一会儿再问；15 分钟摘要仍在内存里',
      retryAt: limits[action].retryAt,
      remaining: 0,
      limits,
    };
  }

  /** 工具调用前的闸：summary 30/h、shot 6/h + 视觉 1/30 秒。 */
  function eyeGate(action) {
    const name = action === 'shot' ? 'shot' : 'summary';
    const limits = eyeLimits();
    if (limits[name].used >= limits[name].perHour) return eyeRateError(name, limits);
    if (name === 'shot') {
      const rate = visionAllowed();
      if (!rate.ok) {
        return {
          ok: false,
          action: 'shot',
          code: 'PET_EYE_RATE_LIMIT',
          error: rate.error,
          hint: '视觉 1/30 秒限；不是故障',
          retryAt: rate.retryAt,
          remaining: limits.shot.remaining,
          limits,
        };
      }
    }
    return { ok: true, action: name, remaining: limits[name].remaining, limits };
  }

  function noteEyeAction(action) {
    const stamp = now();
    if (action === 'shot') { shotHits.push(stamp); lastEyeShotAt = stamp; }
    else { summaryHits.push(stamp); lastEyeSummaryAt = stamp; }
  }

  /**
   * `home_eye summary`：1–3 行桌面摘要；不截图、不回原图；标题按 showTitle 脱敏。
   * @returns {{ok:true, action:'summary', text:string, lines:string[], remaining:number, limits:object, intervalMs:number}|
   *           {ok:false, action:'summary', code:string, error:string, hint:string, remaining?:number, limits?:object}}
   */
  function eyeSummary() {
    const gate = eyeGate('summary');
    if (!gate.ok) return gate;
    const eyes = settings();
    const brief = desktopBriefSnapshot();
    if (!brief.ok) {
      return {
        ok: false,
        action: 'summary',
        code: 'PET_EYE_NO_DESKTOP',
        error: brief.error,
        hint: brief.hint,
        remaining: gate.remaining,
        limits: gate.limits,
      };
    }
    const lines = formatDesktopBriefLines(brief, { showTitle: eyes.showTitle === true });
    noteEyeAction('summary');
    audit({ action: 'summary', masked: false, sent: false, model: '', ok: true });
    return {
      ok: true,
      action: 'summary',
      text: lines.join('\n'),
      lines,
      app: brief.app,
      at: brief.at,
      atText: brief.atText,
      fullscreen: brief.fullscreen,
      focus: brief.focus,
      locked: brief.locked,
      showTitle: eyes.showTitle === true,
      titleAvailable: Boolean(brief.title),
      intervalMs: eyes.summaryIntervalMs,
      remaining: eyeLimits().summary.remaining,
      limits: eyeLimits(),
    };
  }

  /** 打码图（仅在 base64 ≤ DSH MCP 图片准入上限时给；太大只回文字，不缩图不落盘）。 */
  function eyeShotImage() {
    if (!shot || !Buffer.isBuffer(shot.png) || !shot.png.length) return null;
    const data = shot.png.toString('base64');
    if (data.length > VISION_BASE64_MAX) return null;
    return { mimeType: 'image/png', data, bytes: shot.png.length, width: shot.width, height: shot.height };
  }

  function resetForTest() {
    last = null; lastCheckedAt = 0; forceForegroundSeq = 0; shot = null; vision = null;
    lastVisionAt = 0; clearPending();
    summaryHits = []; shotHits = []; lastEyeSummaryAt = 0; lastEyeShotAt = 0;
  }

  return {
    settings,
    stateForPet,
    stateForPage,
    desktopBriefSnapshot,
    ingestForeground,
    requestForeground,
    requestShot,
    waitShot,
    ingestShot,
    failShot,
    currentShot,
    shotMeta,
    shotPng,
    clearShots,
    visionAllowed,
    noteVisionStart,
    recordVision,
    eyeLimits,
    eyeGate,
    noteEyeAction,
    eyeSummary,
    eyeShotImage,
    audit,
    resetForTest,
    paths: { root, shotsDir, auditFile },
  };
}
