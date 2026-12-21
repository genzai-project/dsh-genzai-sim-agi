/**
 * @file lib/pet-api.js
 * @role 桌宠本地 API：独立前缀 + 自己的令牌校验
 * @exports createPetApiService
 * @depends http-guard.js
 * @note 桌宠进程没有 DSH 会话 Cookie，所以不能复用设置页鉴权。
 * @ai 改这个文件前：① 先看上面的 @role 判断该不该改在这里；② 改完跑 `npm test`（插件目录）；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息。
 */
/**
 * GENZAI · 桌宠 ↔ 插件 的本地接口（pet-api）
 *
 * 桌宠是独立 Electron 进程，不能带 DSH 的会话 Cookie，所以不能走设置页那套
 * `/dsh-genzai-sim-agi/api/*`（由 DSH WebServer 的 auth:'required' 把关，会 401）。
 * 这里单独注册一个前缀 `/dsh-genzai-sim-agi/pet-api`，并在 webServer.register 时显式
 * `auth:'anonymous'`（DSH 0.2.2-rc.2 起默认 required；不写会连令牌正确也 401，P71-S1 实测）：
 *   · 只接受 127.0.0.1 / localhost / ::1；
 *   · 写操作必须 application/json + 同源或没有 Origin；
 *   · 必须带 `x-pet-token`（或音频用 ?token=），令牌落在
 *     <数据目录>/pet/host-token，只有本机当前用户读得到。
 *
 * 桌宠从 <数据目录>/pet/host.json 发现 baseUrl + token；DSH 端口漂移时
 * 插件会重写这个文件（每 2 分钟一次），桌宠重连时会重新读。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isLoopbackReq, json, readBody, sameOrigin, safeEqual } from './http-guard.js';
import { innerForPetState } from './pet-inner.js';
import { settingsFile } from './pet-config.js';
import { normalizeAutonomyState } from './pet-state.js';
import { parseComputerTaskCommand } from '../../../src/computer-task.js';

const API_PREFIX = '/dsh-genzai-sim-agi/pet-api';
const HOST_FILE_VERSION = 1;
/** 桌宠的请求体都是短消息；比设置页 API（512KB）收得更紧。 */
const PET_BODY_LIMIT = 256 * 1024;
/** P66-S4：试拍回传的是打码后的 PNG（6MB 图 → base64 约 8MB）；只对这一条放宽。 */
const PET_SHOT_BODY_LIMIT = 9 * 1024 * 1024;
/** P67-S4：自拍只截她自己的 300×340 窗口；2MB 内的 PNG 才回主循环。 */
const PET_SELFIE_BODY_LIMIT = 4 * 1024 * 1024;
const MAX_SELFIE_BYTES = 2 * 1024 * 1024;
const SELFIE_TIMEOUT_MS = 15000;
/** BE-45（P69-S2）：请求体超限的结构化错误码（分类不再依赖 http-guard 的中文文案）。 */
const PAYLOAD_TOO_LARGE = 'PAYLOAD_TOO_LARGE';

/**
 * BE-45 / P75-R7 D4-R05：按 Content-Length 或结构化 code 判断“请求体超限”，不再依赖中文文案。
 * http-guard 的 readBody 超限时抛 `{ code:'PAYLOAD_TOO_LARGE', status:413 }`（分块无 Content-Length 也一样）；
 * 本函数在进入流读取前先按声明长度挡掉，二者都走同一结构化错误。
 */
function readBodyChecked(req, limit) {
  const declared = Number(req?.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    const error = new Error('请求体过大');
    error.code = PAYLOAD_TOO_LARGE;
    error.status = 413;
    return Promise.reject(error);
  }
  return readBody(req, limit).catch((error) => {
    if (isBodyTooLarge(error)) {
      const wrapped = new Error('请求体过大');
      wrapped.code = PAYLOAD_TOO_LARGE;
      wrapped.status = 413;
      throw wrapped;
    }
    throw error;
  });
}

function isBodyTooLarge(error) {
  const code = String(error?.code || '');
  return Number(error?.status) === 413 || code === PAYLOAD_TOO_LARGE || code === 'BODY_TOO_LARGE';
}

/**
 * P66-S3：9 相位（thinking/tool/waiting/asking/helper/queued/done/failed/idle）。
 * S3 由页面调试端点写入，S6 换真 supervisor；`caught` 只是“被抓包”事件，不算相位。
 */
const PET_PHASES = Object.freeze([
  'thinking', 'tool', 'waiting', 'asking', 'helper', 'queued', 'done', 'failed', 'idle',
]);
const PET_PHASE_SET = new Set(PET_PHASES);
const PET_DEBUG_EVENTS = new Set(['caught', 'peek']);
/** 页面调试相位 2 分钟没更新就回落 idle，避免调试完卡在“出错/完成”姿势。 */
const PET_PHASE_TTL_MS = 120000;

/** P72 动态时长：只读摘要白名单（rate / wallMs / loops / holdMs / 是否 active；不含 seed/情绪数值/路径）。 */
function sanitizeTempoSummary(raw) {
  const t = raw && typeof raw === 'object' ? raw : null;
  if (!t) return null;
  const shortId = (value) => (/^[a-z][a-z0-9-]{0,31}$/.test(String(value == null ? '' : value)) ? String(value) : '');
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const bool = (value) => value === true;
  const edgeSrc = t.edge && typeof t.edge === 'object' ? t.edge : null;
  const poseSrc = t.pose && typeof t.pose === 'object' ? t.pose : null;
  return {
    enabled: bool(t.enabled), active: bool(t.active), reducedMotion: bool(t.reducedMotion), moodAvailable: bool(t.moodAvailable),
    edge: edgeSrc ? {
      edgeId: shortId(edgeSrc.edgeId), visit: Math.max(0, Math.round(num(edgeSrc.visit))), playbackRate: num(edgeSrc.playbackRate),
      clipMs: Math.max(0, num(edgeSrc.clipMs)), wallMs: Math.max(0, num(edgeSrc.wallMs)), endedConfirmed: bool(edgeSrc.endedConfirmed),
    } : null,
    pose: poseSrc ? {
      poseId: shortId(poseSrc.poseId), loopId: shortId(poseSrc.loopId), visit: Math.max(0, Math.round(num(poseSrc.visit))), isCycle: bool(poseSrc.isCycle),
      loops: Math.max(0, Math.round(num(poseSrc.loops))), holdMs: Math.max(0, num(poseSrc.holdMs)), playbackRate: num(poseSrc.playbackRate),
      cycleMs: Math.max(0, num(poseSrc.cycleMs)), loopsConfirmed: bool(poseSrc.loopsConfirmed),
    } : null,
  };
}

/**
 * P72-S2：动作图上报的白名单归一（只收固定字符集的短 id/名字/数值；页面动作链卡只读）。
 * 未知字段一律丢弃；绝不收路径/URL/正文/token。
 */
function sanitizeMotionReport(raw) {
  const src = raw && typeof raw === 'object' ? raw : null;
  if (!src) return null;
  const str = (value, max) => String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').slice(0, max);
  const shortId = (value) => (/^[a-z][a-z0-9-]{0,31}$/.test(String(value == null ? '' : value)) ? String(value) : '');
  const token = (value) => (/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(String(value == null ? '' : value)) ? String(value) : '');
  const reason = (value) => (/^[A-Za-z0-9][A-Za-z0-9:_ -]{0,39}$/.test(String(value == null ? '' : value)) ? String(value) : '');
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const tagsOf = (value) => (Array.isArray(value) ? value : []).slice(0, 12).map((t) => shortId(t)).filter(Boolean);
  const idsOf = (value, max = 64) => (Array.isArray(value) ? value : []).slice(0, max).map((t) => shortId(t)).filter(Boolean);
  const bool = (value) => value === true;
  const removed = { poses: [], loops: [], edges: [], routes: [] };
  const removedSrc = src.removed && typeof src.removed === 'object' ? src.removed : {};
  for (const key of Object.keys(removed)) removed[key] = idsOf(removedSrc[key], 32);
  let catalog = null;
  const cat = src.catalog && typeof src.catalog === 'object' ? src.catalog : null;
  if (cat) {
    const capsSrc = cat.capabilities && typeof cat.capabilities === 'object' ? cat.capabilities : {};
    const caps = {};
    for (const form of ['flash', 'pro', 'whale']) {
      const c = capsSrc[form] && typeof capsSrc[form] === 'object' ? capsSrc[form] : {};
      caps[form] = { poses: idsOf(c.poses), edges: idsOf(c.edges, 128), routes: idsOf(c.routes) };
    }
    const legacySrc = cat.legacy && typeof cat.legacy === 'object' ? cat.legacy : {};
    const aliases = {};
    const aliasSrc = legacySrc.chainAliases && typeof legacySrc.chainAliases === 'object' ? legacySrc.chainAliases : {};
    for (const key of Object.keys(aliasSrc).slice(0, 32)) aliases[String(key).slice(0, 32)] = shortId(aliasSrc[key]);
    const unsupported = {};
    const unsupportedSrc = legacySrc.unsupportedChains && typeof legacySrc.unsupportedChains === 'object' ? legacySrc.unsupportedChains : {};
    for (const key of Object.keys(unsupportedSrc).slice(0, 32)) unsupported[String(key).slice(0, 32)] = str(unsupportedSrc[key], 80);
    catalog = {
      graphId: token(cat.graphId),
      graphRev: str(cat.graphRev, 64),
      safetyPose: shortId(cat.safetyPose),
      poses: (Array.isArray(cat.poses) ? cat.poses : []).slice(0, 64).map((p) => ({
        id: shortId(p && p.id), label: str(p && p.label, 24), role: str(p && p.role, 12), direction: str(p && p.direction, 16),
        tags: tagsOf(p && p.tags), defaultLoop: shortId(p && p.defaultLoop),
        loops: (Array.isArray(p && p.loops) ? p.loops : []).slice(0, 8).map((l) => ({ id: shortId(l && l.id), kind: str(l && l.kind, 8), durationMs: Math.max(0, num(l && l.durationMs)) })),
      })).filter((p) => p.id),
      edges: (Array.isArray(cat.edges) ? cat.edges : []).slice(0, 128).map((e) => ({
        id: shortId(e && e.id), label: str(e && e.label, 24), from: shortId(e && e.from), to: shortId(e && e.to),
        weight: Math.max(0, num(e && e.weight)), priority: num(e && e.priority), cooldownMs: Math.max(0, num(e && e.cooldownMs)),
        durationMs: Math.max(0, num(e && e.durationMs)), tags: tagsOf(e && e.tags),
      })).filter((e) => e.id),
      routes: (Array.isArray(cat.routes) ? cat.routes : []).slice(0, 64).map((r) => ({
        id: shortId(r && r.id), label: str(r && r.label, 24), entryPose: shortId(r && r.entryPose), endPose: shortId(r && r.endPose),
        repeat: Math.max(1, Math.min(99, Math.round(num(r && r.repeat)) || 1)), tags: tagsOf(r && r.tags),
        steps: (Array.isArray(r && r.steps) ? r.steps : []).slice(0, 64).map((s) => ({
          kind: s && s.kind === 'edge' ? 'edge' : 'pose', pose: shortId(s && s.pose), loop: shortId(s && s.loop),
          holdMs: Math.max(0, num(s && s.holdMs)), loops: Math.max(0, Math.round(num(s && s.loops))), edge: shortId(s && s.edge),
        })),
      })).filter((r) => r.id),
      capabilities: caps,
      legacy: { chainAliases: aliases, unsupportedChains: unsupported },
    };
  }
  const capabilities = {};
  const capsSrc = src.capabilities && typeof src.capabilities === 'object' ? src.capabilities : {};
  for (const form of ['flash', 'pro', 'whale']) {
    const c = capsSrc[form] && typeof capsSrc[form] === 'object' ? capsSrc[form] : null;
    capabilities[form] = c ? { available: bool(c.available), poses: idsOf(c.poses), loops: idsOf(c.loops, 96), edges: idsOf(c.edges, 128), routes: idsOf(c.routes) } : { available: false, poses: [], loops: [], edges: [], routes: [] };
  }
  const interruptSrc = src.lastInterrupt && typeof src.lastInterrupt === 'object' ? src.lastInterrupt : null;
  const resumableSrc = src.resumable && typeof src.resumable === 'object' ? src.resumable : null;
  return {
    enabled: bool(src.enabled),
    reason: reason(src.reason), packId: token(src.packId), graphId: token(src.graphId), graphRev: str(src.graphRev, 64),
    form: ['pro', 'flash', 'whale'].includes(String(src.form)) ? String(src.form) : '',
    available: bool(src.available), mode: ['pose', 'edge', 'unavailable'].includes(String(src.mode)) ? String(src.mode) : 'unavailable',
    safetyPose: shortId(src.safetyPose), poseId: shortId(src.poseId), loopId: shortId(src.loopId), loopKind: ['cycle', 'static'].includes(String(src.loopKind)) ? String(src.loopKind) : '',
    edgeId: shortId(src.edgeId), edgeFrom: shortId(src.edgeFrom), edgeTo: shortId(src.edgeTo),
    routeId: shortId(src.routeId), routeStepIndex: Math.max(-1, Math.min(999, Math.round(num(src.routeStepIndex)))), routeStepKind: ['pose', 'edge'].includes(String(src.routeStepKind)) ? String(src.routeStepKind) : '',
    goalPoseId: shortId(src.goalPoseId), overlay: bool(src.overlay), paused: bool(src.paused), auto: bool(src.auto),
    autoRequested: bool(src.autoRequested), autoAllowed: bool(src.autoAllowed), blocked: shortId(src.blocked),
    capability: ['flash-full', 'pro-subset', 'none', 'other'].includes(String(src.capability)) ? String(src.capability) : '',
    capabilityReady: bool(src.capabilityReady), degraded: bool(src.degraded), packDegraded: bool(src.packDegraded), generation: Math.max(0, Math.round(num(src.generation))),
    revision: Math.max(0, Math.round(num(src.revision))), dead: bool(src.dead), runtimeReason: reason(src.runtimeReason),
    autoOverride: ['on', 'off'].includes(String(src.autoOverride)) ? String(src.autoOverride) : '',
    legacySceneYield: token(src.legacySceneYield), lastProAction: shortId(src.lastProAction), lastError: reason(src.lastError),
    removed, lastInterrupt: interruptSrc ? { reason: token(interruptSrc.reason), hard: bool(interruptSrc.hard), at: Math.max(0, num(interruptSrc.at)), code: token(interruptSrc.code) } : null,
    resumable: resumableSrc ? { routeId: shortId(resumableSrc.routeId), stepIndex: Math.max(0, Math.round(num(resumableSrc.stepIndex))), repeatIndex: Math.max(0, Math.round(num(resumableSrc.repeatIndex))), reason: token(resumableSrc.reason) } : null,
    // P72：动态时长只读摘要（rate/wallMs/loops/holdMs/是否已确认；只影响「现在播到哪」，不含 seed/情绪数值）。
    tempo: sanitizeTempoSummary(src.tempo),
    catalog, capabilities,
  };
}

/**
 * @param {object} opts
 * @param {object} opts.chat                  pet-chat 服务
 * @param {object} opts.petRuntime            桌宠宿主运行时（拿 running/installed）
 * @param {string} opts.stateDir              ~/.dsh/surfcore
 * @param {() => string} opts.currentDshUrl   DSH 当前 Web 地址
 * @param {(msg:string, ...args:any[])=>void} [opts.pluginLog]
 */
export function createPetApiService({ chat, petRuntime = null, petService = null, stateDir, currentDshUrl, pluginLog = () => {}, version = '', desktop = null, vision = null, brain = null, computer = null }) {
  const runtime = petRuntime || petService || null;
  const root = path.join(stateDir, 'pet');
  const hostFile = path.join(root, 'host.json');
  let lastHostWrite = 0;
  /**
   * P77-FIX2：设置文件修订号（mtimeMs）。桌宠 1.5 秒一次的 /state 轮询带上它，
   * 页面写完设置后桌宠能在下一拍发现并立刻重读——形态切换不用重启进程/DSH。
   */
  function settingsRevision() {
    try { return Math.round(fs.statSync(settingsFile(stateDir)).mtimeMs); } catch { return 0; }
  }
  // S3：相位只在内存里；不落盘、不含用户内容。revision 变大=要求桌宠重播。
  let phaseState = { phase: 'idle', source: 'boot', revision: 0, updatedAt: 0 };
  // P66-S6：pet-brain 聚合后的完整状态（心情/安静/允许/角色）；只读下发，不落盘。
  let petState = null;
  // P66-S5：桌宠每 15 秒上报一次后端/FPS/内存（只数值，不含用户内容），S7 页面诊断用。
  let menuReportState = {
    at: 0, backend: '', fps: 0, frames: 0, memMB: 0, memTotalMB: 0, rendererMB: 0,
    phase: '', action: '', menuOpen: false, focus: false, idleMs: 0,
    // P67-S5：皮肤/后端/脚底（页面“形象与动作”只读展示）。
    skinId: '', skinBackend: '', live2dMotion: '', live2dExpression: '', feetOffset: 0, feetSource: '',
    // P70-S5 phase 2：请求皮肤 vs 实际皮肤/回退（差异只来自桌宠上报，不读文件）。
    requestedSkinId: '', activeSkinId: '', activeSkinName: '', skinFallback: false, skinFallbackReason: '',
    // P70-S5/P70-S7：实际帧包/混合层/运行中失败回退诊断（页面只读；全部来自脱敏白名单）。
    packId: '', packFallback: false, packFallbackReason: '',
    hybridActiveLayer: '', hybridFading: false, hybridFallbackReason: '',
    // P71-S5：形态/大小/窗口（pro/flash/whale）。
    form: '', bodyForm: '', formMode: '', formModeFallbackReason: '', formFlashAvailable: false, formFlashReason: '',
    formSizes: { pro: 0.9, flash: 1, whale: 1 }, formSize: 0.9,
    windowWidth: 0, windowHeight: 0,
    // P71-S7：自主行为判定用的桌宠侧信号（只布尔/短 id；不接收标题/正文）。
    cursorNear: false, dragging: false, chain: '', chainActive: false, flying: false, visible: true,
    runtime: null,
    // P72-S2：统一动作图状态（姿势/循环/边/路线/图修订/自动/回退；白名单归一）。
    motion: null,
  };

  /** 只收白名单数值/短字符串，防止桌宠上报被当成任意状态通道。 */
  function setMenuReport(input) {
    const src = input && typeof input === 'object' ? input : {};
    const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const str = (value, max) => String(value == null ? '' : value).slice(0, max);
    // P70-S7：运行诊断只收固定字符集（事件码/层/动作/原因），不接收任何正文/路径/URL/token。
    const code = (value) => (/^[a-z][a-z0-9-]{0,31}$/.test(String(value == null ? '' : value)) ? String(value) : '');
    const action = (value) => (/^[A-Za-z0-9][A-Za-z0-9#_-]{0,31}$/.test(String(value == null ? '' : value)) ? String(value).slice(0, 32) : '');
    const layer = (value) => (/^(frame|live2d|hybrid|mesh|whale|placeholder|renderer|main)$/.test(String(value == null ? '' : value)) ? String(value) : '');
    const stamp = (value) => Math.max(0, Math.min(9999999999999, num(value)));
    const failureOf = (item) => {
      if (!item || typeof item !== 'object') return null;
      const itemCode = code(item.code);
      if (!itemCode) return null;
      return {
        code: itemCode,
        layer: layer(item.layer),
        action: action(item.action),
        reason: code(item.reason),
        at: Math.round(stamp(item.at)),
      };
    };
    const fallbackOf = (item) => {
      if (!item || typeof item !== 'object') return null;
      const from = layer(item.from);
      const to = layer(item.to);
      if (!from && !to) return null;
      return { from, to, reason: code(item.reason), action: action(item.action), code: code(item.code), at: Math.round(stamp(item.at)) };
    };
    let runtime = null;
    if (src.runtime && typeof src.runtime === 'object') {
      const rtSrc = src.runtime;
      runtime = {
        failureCount: Math.max(0, Math.min(1e9, num(rtSrc.failureCount))),
        fallbackCount: Math.max(0, Math.min(1e9, num(rtSrc.fallbackCount))),
        duplicates: Math.max(0, Math.min(1e9, num(rtSrc.duplicates))),
        throttled: Math.max(0, Math.min(1e9, num(rtSrc.throttled))),
        trimmed: Math.max(0, Math.min(1e9, num(rtSrc.trimmed))),
        lastFailure: failureOf(rtSrc.lastFailure),
        lastFallback: fallbackOf(rtSrc.lastFallback),
        recent: Array.isArray(rtSrc.recent) ? rtSrc.recent.slice(-6).map(failureOf).filter(Boolean) : [],
      };
    }
    menuReportState = {
      at: Date.now(),
      backend: str(src.backend, 12),
      fps: Math.max(0, Math.min(240, num(src.fps))),
      frames: Math.max(0, num(src.frames)),
      memMB: Math.max(0, num(src.memMB)),
      memTotalMB: Math.max(0, num(src.memTotalMB)),
      rendererMB: Math.max(0, num(src.rendererMB)),
      phase: str(src.phase, 24),
      action: str(src.action, 24),
      menuOpen: src.menuOpen === true,
      focus: src.focus === true,
      // P67-S4：系统键鼠空闲毫秒（只数值），pet-brain 用来判断“久坐/离开”。
      idleMs: Math.max(0, Math.min(24 * 60 * 60 * 1000, num(src.idleMs))),
      // P67-S5：皮肤后端/动作/表情/脚底量测（名字与数值，不含素材内容）。
      skinId: str(src.skinId, 32),
      skinBackend: ['auto', 'frame', 'live2d', 'hybrid'].includes(String(src.skinBackend)) ? String(src.skinBackend) : '',
      requestedSkinId: str(src.requestedSkinId, 32).replace(/[^a-z0-9-]/g, ''),
      activeSkinId: str(src.activeSkinId, 32).replace(/[^a-z0-9-]/g, ''),
      activeSkinName: str(src.activeSkinName, 60).replace(/[\r\n\t]/g, ' ').trim(),
      skinFallback: src.skinFallback === true,
      skinFallbackReason: code(src.skinFallbackReason),
      live2dMotion: str(src.live2dMotion, 24),
      live2dExpression: str(src.live2dExpression, 24),
      feetOffset: Math.max(0, Math.min(10000, num(src.feetOffset))),
      feetSource: str(src.feetSource, 24),
      // P70-S5/P70-S7：实际帧包/混合层/运行诊断。
      packId: str(src.packId, 32).replace(/[^a-zA-Z0-9_-]/g, ''),
      packFallback: src.packFallback === true,
      packFallbackReason: code(src.packFallbackReason),
      hybridActiveLayer: layer(src.hybridActiveLayer) || (/^(frame|live2d)$/.test(String(src.hybridActiveLayer)) ? String(src.hybridActiveLayer) : ''),
      hybridFading: src.hybridFading === true,
      hybridFallbackReason: code(src.hybridFallbackReason),
      // P71-S5：形态/大小/窗口（名字/数值白名单；不含用户内容）。
      form: ['pro', 'flash', 'whale'].includes(String(src.form)) ? String(src.form) : '',
      bodyForm: ['pro', 'flash'].includes(String(src.bodyForm)) ? String(src.bodyForm) : '',
      formMode: ['auto', 'pro', 'flash'].includes(String(src.formMode)) ? String(src.formMode) : '',
      formModeFallbackReason: code(src.formModeFallbackReason),
      formFlashAvailable: src.formFlashAvailable === true,
      formFlashReason: code(src.formFlashReason),
      formSizes: {
        pro: Math.round(Math.max(0.3, Math.min(3, num(src.formSizes?.pro) || 0.9)) * 100) / 100,
        flash: Math.round(Math.max(0.3, Math.min(3, num(src.formSizes?.flash) || 1)) * 100) / 100,
        whale: Math.round(Math.max(0.3, Math.min(3, num(src.formSizes?.whale) || 1)) * 100) / 100,
      },
      formSize: Math.round(Math.max(0.3, Math.min(3, num(src.formSize) || 0.9)) * 100) / 100,
      windowWidth: Math.max(0, Math.min(10000, num(src.windowWidth))),
      windowHeight: Math.max(0, Math.min(10000, num(src.windowHeight))),
      // P71-S7：光标是否靠近她/拖拽中/动作链/飞行/可见——只布尔与链 id，用来做自主行为闸门。
      cursorNear: src.cursorNear === true,
      dragging: src.dragging === true,
      chain: str(src.chain, 32).replace(/[^a-z0-9-]/g, ''),
      chainActive: src.chainActive === true,
      flying: src.flying === true,
      visible: src.visible !== false,
      runtime,
      motion: sanitizeMotionReport(src.motion),
    };
    return { ok: true, ...menuReportState };
  }

  function menuReport() {
    const stale = menuReportState.at > 0 && Date.now() - menuReportState.at > 120000;
    return { ...menuReportState, stale, hint: stale ? '桌宠超过 2 分钟没上报（可能没运行）' : '' };
  }

  /** P72-S2：动作图只读状态（桌宠上报的 motion 段；2 分钟没上报标 stale）。 */
  function motionStatusSnapshot() {
    const stale = menuReportState.at > 0 && Date.now() - menuReportState.at > 120000;
    const motion = menuReportState.motion || null;
    return {
      ok: true,
      reported: Boolean(motion),
      stale,
      hint: stale ? '桌宠超过 2 分钟没上报（可能没运行）' : (motion ? '' : '动作图未启用或桌宠还没上报'),
      ...(motion || {}),
    };
  }

  /**
   * 写一个调试/状态相位（页面 /pet/debug-state、GET /state?phase=、S6 supervisor 共用）。
   * 未知相位一律拒绝；`caught` 作为事件放行。
   */
  function setPhase(next, source = 'debug') {
    const phase = String(next === undefined || next === null ? '' : next).trim().toLowerCase();
    if (!PET_PHASE_SET.has(phase) && !PET_DEBUG_EVENTS.has(phase)) {
      return { ok: false, code: 'PET_PHASE_UNKNOWN', error: `未知相位：${String(next || '').slice(0, 40)}`, hint: PET_PHASES.join('/') };
    }
    phaseState = {
      phase,
      source: String(source || 'debug').slice(0, 24),
      revision: phaseState.revision + 1,
      updatedAt: Date.now(),
    };
    return { ok: true, ...phaseState };
  }

  function phaseSnapshot() {
    const stale = phaseState.phase !== 'idle'
      && (phaseState.source === 'page' || phaseState.source === 'query')
      && Date.now() - phaseState.updatedAt > PET_PHASE_TTL_MS;
    if (stale) setPhase('idle', 'ttl');
    const mood = petState && petState.phase === phaseState.phase ? petState.mood : phaseState.phase;
    return { ...phaseState, mood };
  }

  /** S6：pet-brain 每 2 秒推一次完整状态；只存内存，不发日志。 */
  function setPetState(next) {
    if (!next || typeof next !== 'object') return null;
    // P71-S6：只收 lib/pet-inner.js 归一过的只读心情摘要（4 情绪/8 情感的数值不在这里下发）。
    const inner = innerForPetState(next.inner);
    petState = {
      phase: String(next.phase || 'idle').slice(0, 24),
      mood: String(next.mood || 'calm').slice(0, 24),
      inner,
      // P71-S7：桌面自主的紧凑状态（好奇相位/生活相位；只白名单名字）。
      autonomy: normalizeAutonomyState(next.autonomy),
      character: { id: String(next.character?.id || '').slice(0, 64), name: String(next.character?.name || '').slice(0, 64) },
      quiet: next.quiet === true,
      allowed: next.allowed === true,
      hints: Array.isArray(next.hints) ? next.hints.slice(0, 8).map((item) => String(item).slice(0, 24)) : [],
      lastEvent: next.lastEvent ? { kind: String(next.lastEvent.kind || '').slice(0, 24), at: Number(next.lastEvent.at) || 0 } : null,
      updatedAt: Number(next.updatedAt) || 0,
    };
    return { ...petState };
  }

  function petStateSnapshot() {
    if (!petState) return null;
    const inner = innerForPetState(petState.inner);
    return {
      ...petState,
      hints: [...petState.hints],
      character: { ...petState.character },
      inner: { ...inner, reactions: { ...inner.reactions }, labels: { ...inner.labels } },
      autonomy: normalizeAutonomyState(petState.autonomy),
    };
  }

  function token() {
    return chat.token();
  }

  function hostPayload() {
    return {
      version: HOST_FILE_VERSION,
      baseUrl: String(currentDshUrl() || '').replace(/\/+$/, ''),
      token: token(),
      api: API_PREFIX,
      pluginVersion: String(version || ''),
      updatedAt: new Date().toISOString(),
    };
  }

  function writeHostFile(force = false) {
    const now = Date.now();
    if (!force && now - lastHostWrite < 5000) return;
    lastHostWrite = now;
    try {
      fs.mkdirSync(root, { recursive: true });
      const tmp = `${hostFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(hostPayload(), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, hostFile);
      try { fs.chmodSync(hostFile, 0o600); } catch {}
    } catch (error) {
      pluginLog('[pet-api] 写 host.json 失败：', String(error?.message ?? error));
    }
  }

  function audioUrlFor(key) {
    const safe = String(key ?? '').replace(/[^a-f0-9]/gi, '');
    if (!safe) return '';
    return `${API_PREFIX}/audio/${safe}.wav?token=${encodeURIComponent(token())}`;
  }

  /** P67-S4：自拍等待器（同一时间只等一张；超时明确报错，不伪造图片）。 */
  let selfieWaiter = null;

  function waitSelfie(id, timeoutMs = SELFIE_TIMEOUT_MS) {
    if (!id) return Promise.resolve({ ok: false, code: 'PET_SELFIE_BAD_ID', error: '自拍请求没有 id' });
    if (selfieWaiter) {
      const previous = selfieWaiter;
      selfieWaiter = null;
      try { clearTimeout(previous.timer); } catch {}
      try { previous.resolve({ ok: false, code: 'PET_SELFIE_BUSY', error: '上一张自拍还没回来' }); } catch {}
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        selfieWaiter = null;
        resolve({
          ok: false,
          code: 'PET_SELFIE_TIMEOUT',
          error: 'ta 没在 15 秒内回来自拍',
          hint: '确认桌宠在跑、没被隐藏；自拍只截 ta 自己的窗口',
        });
      }, Math.max(1000, Math.min(60000, timeoutMs)));
      timer.unref?.();
      selfieWaiter = {
        id: String(id),
        timer,
        resolve: (value) => { selfieWaiter = null; resolve(value); },
      };
    });
  }

  /** 桌宠回传自拍：只接受 PNG，只在她自己的窗口里截图；图片只在内存。 */
  function ingestSelfie(body = {}) {
    const id = String(body?.id ?? '');
    const finish = (value) => {
      if (!selfieWaiter) return false;
      if (id && selfieWaiter.id !== id) return false;
      const waiter = selfieWaiter;
      selfieWaiter = null;
      try { clearTimeout(waiter.timer); } catch {}
      try { waiter.resolve(value); } catch {}
      return true;
    };
    if (body?.ok === false) {
      const failed = {
        ok: false,
        code: String(body.code || 'PET_SELFIE_FAILED').slice(0, 40),
        error: String(body.error || '这次没拍成').slice(0, 160),
        hint: 'ta 自己的窗口没截到；原图不出本机，也不会落盘',
      };
      return { ok: true, resolved: finish(failed), ...failed };
    }
    const base64 = String(body?.png || '');
    if (!base64 || base64.length > Math.ceil(MAX_SELFIE_BYTES * 4 / 3) + 16) {
      return { ok: false, code: 'PET_SELFIE_TOO_BIG', error: '自拍图太大或为空', hint: '只截 ta 自己的窗口，不重试大图' };
    }
    let png = null;
    try { png = Buffer.from(base64, 'base64'); } catch {}
    if (!png || !png.length || png.length > MAX_SELFIE_BYTES) {
      return { ok: false, code: 'PET_SELFIE_TOO_BIG', error: '自拍图太大或为空', hint: '只截 ta 自己的窗口，不重试大图' };
    }
    if (!(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47)) {
      return { ok: false, code: 'PET_SELFIE_BAD_IMAGE', error: '收到的不是 PNG', hint: '重拍一次' };
    }
    const width = Math.max(0, Math.min(10000, Math.round(Number(body.width) || 0)));
    const height = Math.max(0, Math.min(10000, Math.round(Number(body.height) || 0)));
    if (!width || !height) {
      return { ok: false, code: 'PET_SELFIE_BAD_IMAGE', error: '自拍尺寸不合法', hint: '重拍一次' };
    }
    const image = { mimeType: 'image/png', data: base64 };
    const resolved = finish({ ok: true, image, width, height, bytes: png.length });
    return { ok: true, resolved, image, width, height, bytes: png.length };
  }

  /** P67-S4：home_pet 新动作的统一回包（去掉内部 directive，只回公开字段）。 */
  function sendHomePet(res, result, fallbackAction = '') {
    const { directive: _directive, ...pub } = result || {};
    const action = String(pub.action || fallbackAction);
    const code = pub.ok === true
      ? 200
      : (pub.code === 'PET_RATE_LIMIT' || pub.code === 'PET_ACTION_COOLDOWN' ? 429 : 409);
    json(res, code, { ...pub, action });
    return pub;
  }

  function authOk(req, url, { allowQueryToken = false } = {}) {    const header = String(req.headers['x-pet-token'] ?? '');
    const expected = token();
    if (!expected) return false;
    if (header && safeEqual(header, expected)) return true;
    // S4：query token 只留给 /audio/*（媒体元素没法带自定义头）；其它端点必须用 header，
    // 避免令牌进 URL/历史/日志。
    if (allowQueryToken) {
      const query = String(url?.searchParams?.get('token') ?? '');
      if (query && safeEqual(query, expected)) return true;
    }
    return false;
  }

  function statusForPet() {
    const base = runtime?.status ? runtime.status() : {};
    const chatStatus = chat.status();
    return {
      ok: true,
      pet: {
        installed: Boolean(base.installed),
        running: Boolean(base.running),
        dir: base.appDir || base.dir || '',
        model: base.model || null,
        position: base.position || null,
      },
      chat: chatStatus.chat,
      role: chatStatus.role,
      proactive: chatStatus.proactive,
      presence: chatStatus.presence,
      voice: chatStatus.voice,
      llm: chatStatus.llm,
      focus: chatStatus.focus,
      events: chatStatus.events,
      lastError: chatStatus.lastError,
      serverTime: Date.now(),
      // P66-S5：桌宠每 5s 轮询 /status，把归一后的设置带回去做热应用（不含密钥）。
      settings: runtime?.settings ? runtime.settings() : {},
      // P71-S8：电脑权限租约快照（只给状态/倒计时；不含 key/签名）。桌宠菜单靠它显示「已授权 · 剩余 xx:xx」。
      computer: computer?.status ? computer.status() : null,
      // P72-S2：统一动作图状态（只读；姿势/循环/边/路线/图修订/自动/回退）。
      motion: motionStatusSnapshot(),
    };
  }

  async function handle(req, res, url) {
    if (!isLoopbackReq(req)) { json(res, 403, { ok: false, error: '只接受本机回环访问' }); return; }
    if (req.method !== 'GET' && !sameOrigin(req)) { json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
    if (req.method !== 'GET' && !String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
      json(res, 415, { ok: false, error: '写操作必须是 application/json' });
      return;
    }
    // S4：先算 suffix，只有 /audio/* 允许 query token（媒体元素不能带自定义头）。
    const pathname = url.pathname;
    const suffix = pathname.slice(API_PREFIX.length) || '/';
    if (!authOk(req, url, { allowQueryToken: suffix.startsWith('/audio/') })) {
      // 令牌不对时只给一个最小提示，别透露主机配置。
      json(res, 401, { ok: false, error: '桌宠令牌无效或还没生成（重启 DSH 后会自动重写 host.json）' });
      return;
    }

    if (req.method === 'GET' && suffix === '/health') {
      json(res, 200, { ok: true, name: 'surfcore-pet', version: String(version || ''), serverTime: Date.now() });
      return;
    }
    if (req.method === 'GET' && suffix === '/status') {
      // P71-S8：桌宠轮询 /status 时顺带报系统空闲毫秒（主人在用键鼠 → 新 CUA 调用先等）。
      if (computer?.noteUserIdle && url.searchParams.has('idleMs')) {
        try { computer.noteUserIdle(Number(url.searchParams.get('idleMs'))); } catch {}
      }
      json(res, 200, statusForPet());
      return;
    }
    if (req.method === 'GET' && suffix === '/config') {
      json(res, 200, { ok: true, ...chat.publicConfig(), serverTime: Date.now() });
      return;
    }
    // ── P72-S2：统一动作图（只读状态 / 控制 / 高层意图请求）──────────────────────
    // GET  → 当前动作图状态（pet.status.motion 同源）。
    // POST → {op:'auto'|'auto-follow'|'interrupt'|'resume'|'pause'|'resume-pause'|'context'} 运行时控制；
    //         {op:'pose'|'route', id} 或 {op:'motion', motion:'pose:<id>'|'route:<id>'|'chain:<旧别名>'} → homePet（同闸门/冷却）。
    if (suffix === '/motion' && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'GET') { json(res, 200, motionStatusSnapshot()); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, code: 'PET_BAD_JSON', error: '请求体不是合法 JSON' }); return; }
      const op = String(body?.op || '').trim().toLowerCase();
      const source = String(body?.source || 'host').slice(0, 24);
      if (op === 'status') { json(res, 200, motionStatusSnapshot()); return; }
      if (op === 'pose' || op === 'route' || op === 'motion') {
        if (!brain?.homePet) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
        let motionText = '';
        if (op === 'motion') motionText = String(body?.motion || '').trim().toLowerCase();
        else {
          const id = String(body?.id || '').trim().toLowerCase();
          if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) { json(res, 400, { ok: false, code: 'PET_MOTION_BAD_ID', error: '姿势/路线 id 不合法', hint: '形如 [a-z][a-z0-9-]' }); return; }
          motionText = `${op}:${id}`;
        }
        if (!/^(?:pose|route|chain):[a-z][a-z0-9-]{0,31}$/.test(motionText)) {
          json(res, 400, { ok: false, code: 'PET_MOTION_BAD_MOTION', error: 'motion 写法不合法', hint: 'pose:<id> / route:<id> / chain:<旧链id>' });
          return;
        }
        const result = brain.homePet({ action: 'pose', motion: motionText, seconds: body?.seconds, source });
        const { directive: _directive, ...pub } = result || {};
        json(res, pub.ok === true ? 200 : 409, { ...pub, action: 'pose', motion: motionText });
        return;
      }
      if (['auto', 'auto-follow', 'interrupt', 'resume', 'pause', 'resume-pause', 'context'].includes(op)) {
        if (!brain?.requestMotion) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
        const result = brain.requestMotion(op, { value: body?.value, reason: body?.reason, tags: body?.tags, source });
        const { directive: _directive, ...pub } = result || {};
        json(res, pub.ok === true ? 200 : 409, pub);
        return;
      }
      json(res, 400, { ok: false, code: 'PET_MOTION_BAD_OP', error: `未知动作图操作：${op || '（空）'}`, hint: 'GET=查状态；POST op=pose/route/motion/auto/auto-follow/interrupt/resume/pause/resume-pause/context/status' });
      return;
    }
    // P66-R2：新桌宠的最小状态契约；S3 起带 9 相位（页面调试 / S6 supervisor）。
    if (req.method === 'GET' && suffix === '/state') {
      // 测试/排障：GET /state?phase=thinking 直接写一次（仍要回环 + 令牌）。S6 会换成
      // supervisor 主动 setPhase，不靠 query。
      const queryPhase = url.searchParams.get('phase');
      if (queryPhase !== null && String(queryPhase) !== '') {
        const written = setPhase(queryPhase, 'query');
        if (!written.ok) { json(res, 400, written); return; }
      }
      const base = runtime?.status ? runtime.status() : {};
      const chatStatus = chat.status();
      json(res, 200, {
        ok: true,
        ...phaseSnapshot(),
        running: Boolean(base.running),
        character: String(chatStatus?.role?.name || chatStatus?.role?.id || ''),
        model: base.model || null,
        position: base.position || null,
        // P66-S6：完整聚合状态（心情/安静/允许/角色）与一条待执行指令（说话/动作/安静/偷看）。
        petState: petStateSnapshot(),
        directive: brain?.pendingDirective ? brain.pendingDirective() : null,
        peekLine: brain?.stateForPage?.().peekLine || '',
        // P67-S4：主循环长任务状态气泡（只有文字/相位；页面可关）。
        statusBubble: brain?.statusBubble ? brain.statusBubble() : null,
        // P66-S4：眼睛命令/设置（前台间隔、试拍请求、打码类别）；不含标题/图片。
        desktop: desktop?.stateForPet ? desktop.stateForPet() : null,
        // P71-S8：电脑权限租约（有效/倒计时/待确认步骤）。
        computer: computer?.status ? computer.status() : null,
        // P77-FIX2：设置文件修订号；桌宠据此在页面保存后 1.5 秒内热应用（不重启进程）。
        settingsRev: settingsRevision(),
        serverTime: Date.now(),
      });
      return;
    }
    if (req.method === 'GET' && suffix === '/settings') {
      let settings = {};
      try { settings = runtime?.settings ? runtime.settings() : {}; } catch {}
      json(res, 200, { ok: true, settings });
      return;
    }
    // P66-S5：桌宠诊断上报（只数值；菜单/诊断卡用）。
    if (req.method === 'GET' && suffix === '/menu/report') {
      json(res, 200, { ok: true, report: menuReport() });
      return;
    }
    if (req.method === 'POST' && suffix === '/menu/report') {
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return; }
      if (computer?.noteUserIdle && body && Number.isFinite(Number(body.idleMs))) {
        try { computer.noteUserIdle(Number(body.idleMs)); } catch {}
      }
      json(res, 200, { ok: true, report: setMenuReport(body) });
      return;
    }
    // ── P71-S8：电脑权限（租约授权/续期/立即收回/先问确认）────────────────────
    // 只给桌宠主进程（x-pet-token + 回环 + 同源）；页面走 /pet/*（会话鉴权），两边共用同一份租约文件。
    if (req.method === 'GET' && suffix === '/computer') {
      if (!computer?.status) { json(res, 501, { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '电脑权限服务未就绪', hint: '重启 DSH 后再试' }); return; }
      json(res, 200, computer.status());
      return;
    }
    if (req.method === 'POST' && suffix === '/computer/lease') {
      if (!computer?.grant || !computer?.renew) { json(res, 501, { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '电脑权限服务未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, code: 'PET_BAD_JSON', error: '请求体不是合法 JSON' }); return; }
      const action = String(body?.action || 'grant');
      const result = action === 'renew' ? computer.renew({ source: String(body?.source || 'pet') }) : computer.grant({ source: String(body?.source || 'pet') });
      json(res, result.ok === false ? 409 : 200, { ...result, action });
      return;
    }
    if (req.method === 'POST' && suffix === '/computer/revoke') {
      if (!computer?.revoke) { json(res, 501, { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '电脑权限服务未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const result = computer.revoke({ reason: String(body?.reason || 'manual'), source: String(body?.source || 'pet') });
      json(res, 200, { ...result, action: 'revoke' });
      return;
    }
    if (req.method === 'POST' && suffix === '/computer/approval') {
      if (!computer?.decideApproval) { json(res, 501, { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '电脑权限服务未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const result = computer.decideApproval(String(body?.decision || ''));
      json(res, result.ok ? 200 : 409, result);
      return;
    }
    // ── P71-S9：电脑任务（暂停/继续/取消）与主循环任务进度报告 ───────────────────
    if (req.method === 'POST' && suffix === '/computer/task') {
      if (!computer) { json(res, 501, { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '电脑权限服务未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const action = String(body?.action || '');
      const source = String(body?.source || 'pet').slice(0, 24);
      let result;
      if (action === 'pause') result = computer.pauseTask ? computer.pauseTask({ source }) : null;
      else if (action === 'resume') result = computer.resumeTask ? await computer.resumeTask({ source }) : null;
      else if (action === 'cancel') result = computer.cancelTask ? computer.cancelTask({ source }) : null;
      else { json(res, 400, { ok: false, code: 'PET_COMPUTER_BAD_ACTION', error: '电脑任务动作只能是 pause / resume / cancel', hint: '' }); return; }
      if (!result) { json(res, 501, { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '电脑任务服务未就绪', hint: '重启 DSH 后再试' }); return; }
      json(res, result.ok === false ? 409 : 200, { ...result, action });
      return;
    }
    if (req.method === 'POST' && suffix === '/computer/report') {
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, code: 'PET_BAD_JSON', error: '请求体不是合法 JSON' }); return; }
      if (!brain?.homePet) { json(res, 501, { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
      // 主循环 home_pet(action=computer) 走这里：真正的校验在 brain.homePet → 宿主电脑服务（租约/任务/暂停）。
      const result = brain.homePet({
        action: 'computer', taskState: body?.taskState, totalSteps: body?.totalSteps, text: body?.text, source: 'main',
      });
      const { directive: _directive, ...pub } = result || {};
      json(res, result?.ok ? 200 : 409, pub);
      return;
    }
    if (req.method === 'POST' && suffix === '/settings') {
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return; }
      if (!runtime?.configure) { json(res, 501, { ok: false, error: '桌宠运行时未就绪' }); return; }
      const patch = body && typeof body === 'object' ? body.settings || body : {};
      json(res, 200, { ok: true, settings: runtime.configure(patch) });
      return;
    }
    // ── P66-S4：眼睛（前台摘要 / 试拍回传 / 看图）──────────────────────────
    // 这些端点只给桌宠主进程用（x-pet-token + 回环），页面走 /pet/*（会话鉴权）。
    if (req.method === 'GET' && suffix === '/desktop') {
      if (!desktop?.stateForPet) { json(res, 501, { ok: false, code: 'PET_EYES_NOT_READY', error: '眼睛服务未就绪', hint: '重启 DSH 后再试' }); return; }
      json(res, 200, desktop.stateForPet());
      return;
    }
    if (req.method === 'POST' && suffix === '/desktop') {
      if (!desktop?.ingestForeground) { json(res, 501, { ok: false, code: 'PET_EYES_NOT_READY', error: '眼睛服务未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, code: 'PET_BAD_JSON', error: '请求体不是合法 JSON' }); return; }
      const result = desktop.ingestForeground(body);
      json(res, result.ok ? 200 : 400, result);
      return;
    }
    // ── P67-S3：home_eye（只给主循环；桌面摘要 / 打码截图）────────────────────
    if (req.method === 'POST' && suffix === '/eye/summary') {
      if (!desktop?.eyeSummary) { json(res, 501, { ok: false, code: 'PET_EYE_NOT_READY', error: '眼睛服务未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      void body;
      const result = desktop.eyeSummary();
      json(res, result.ok ? 200 : (result.code === 'PET_EYE_RATE_LIMIT' ? 429 : 409), result);
      return;
    }
    if (req.method === 'POST' && suffix === '/eye/shot') {
      if (!desktop?.requestShot || !desktop?.waitShot || !desktop?.eyeGate || !vision?.run) {
        json(res, 501, { ok: false, code: 'PET_EYE_NOT_READY', error: '眼睛服务未就绪', hint: '重启 DSH 后再试' });
        return;
      }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      void body;
      const gate = desktop.eyeGate('shot');
      if (!gate.ok) { json(res, 429, gate); return; }
      const requested = desktop.requestShot({ source: 'eye' });
      if (!requested.ok) { json(res, 409, { ...requested, action: 'shot' }); return; }
      const waited = await desktop.waitShot(requested.request.id, 15000);
      if (!waited.ok) {
        json(res, waited.code === 'PET_SHOT_TIMEOUT' ? 504 : 400, { ...waited, action: 'shot' });
        return;
      }
      // 拍到了就计入 6/h（即使模型失败也计，避免连续重试刷额度）。
      desktop.noteEyeAction?.('shot');
      const meta = waited.shot || {};
      const result = await vision.run({ source: 'eye-tool' });
      const remaining = desktop.eyeLimits?.().shot?.remaining ?? 0;
      if (!result.ok) {
        json(res, result.status || 503, {
          ok: false,
          action: 'shot',
          code: 'PET_EYE_NO_VISION',
          error: result.error || '这次没看成',
          hint: result.hint || '先看页面上的打码预览；原图不会上传，也不会发给模型',
          detailCode: result.code || '',
          mode: result.mode || '',
          degraded: result.degraded === true,
          maskedCount: Math.max(0, Number(meta.maskedCount) || 0),
          categories: meta.categories && typeof meta.categories === 'object' ? meta.categories : {},
          width: Math.max(0, Number(meta.width) || 0),
          height: Math.max(0, Number(meta.height) || 0),
          remaining,
          limits: desktop.eyeLimits?.(),
        });
        return;
      }
      // 模型确认能看图时才把**打码图**作为图片块回给主循环；否则只回 OCR 文字。
      const image = result.mode === 'image' ? desktop.eyeShotImage?.() || null : null;
      json(res, 200, {
        ok: true,
        action: 'shot',
        mode: result.mode || '',
        degraded: result.degraded === true,
        text: result.text || '',
        maskedCount: Math.max(0, Number(meta.maskedCount) || 0),
        categories: meta.categories && typeof meta.categories === 'object' ? meta.categories : {},
        width: Math.max(0, Number(meta.width) || 0),
        height: Math.max(0, Number(meta.height) || 0),
        image,
        imageNote: image ? '' : (result.mode === 'image' ? '图较大，只回了文字（原图/打码图都不落盘）' : '这次只看了 OCR 文字'),
        remaining,
        limits: desktop.eyeLimits?.(),
      });
      return;
    }
    // ── P67-S4：home_pet 新动作（移动/表演/表情/自拍/报状态）─────────────────
    if (req.method === 'POST' && (suffix === '/move' || suffix === '/pose' || suffix === '/expression' || suffix === '/status' || suffix === '/selfie')) {
      if (!brain?.homePet) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, code: 'PET_BAD_JSON', error: '请求体不是合法 JSON' }); return; }
      const source = String(body?.source || 'main').slice(0, 24);
      if (suffix === '/status') {
        sendHomePet(res, brain.homePet({ action: 'status', source }), 'status');
        return;
      }
      if (suffix === '/move') {
        const to = String(body?.to || '').trim().toLowerCase();
        if (!['come', 'back', 'stand', 'hide', 'show', 'follow'].includes(to)) {
          json(res, 400, { ok: false, action: 'move', code: 'PET_MOVE_ACTION', error: `未知移动：${to || '（空）'}`, hint: 'come/back/stand/hide/show/follow' });
          return;
        }
        sendHomePet(res, brain.homePet({ action: to, seconds: body?.seconds, source }), to);
        return;
      }
      if (suffix === '/pose') {
        sendHomePet(res, brain.homePet({ action: 'pose', motion: body?.motion, seconds: body?.seconds, source }), 'pose');
        return;
      }
      if (suffix === '/expression') {
        sendHomePet(res, brain.homePet({ action: 'expression', expression: body?.expression, seconds: body?.seconds, source }), 'expression');
        return;
      }
      // 自拍：先下指令，再等桌宠把她自己窗口的 PNG 回传到 /selfie/shot（15 秒）。
      const requested = brain.homePet({ action: 'selfie', source });
      if (requested?.ok !== true || !requested?.directive?.id) {
        sendHomePet(res, requested, 'selfie');
        return;
      }
      const waited = await waitSelfie(requested.directive.id, SELFIE_TIMEOUT_MS);
      if (!waited.ok) {
        brain.auditEvent?.('selfie', waited.code || 'failed');
        json(res, waited.code === 'PET_SELFIE_TIMEOUT' ? 504 : 409, { ...waited, action: 'selfie' });
        return;
      }
      json(res, 200, {
        ok: true,
        action: 'selfie',
        text: 'ta 拍了拍自己（只截 ta 自己的窗口，不含你的桌面）。',
        image: waited.image,
        width: waited.width,
        height: waited.height,
        bytes: waited.bytes,
        backend: requested.backend,
        mode: requested.mode,
        degraded: requested.degraded === true,
        note: '图只在内存；没有截你的屏幕，也不会落盘',
      });
      return;
    }
    if (req.method === 'POST' && suffix === '/selfie/shot') {
      if (!brain?.homePet) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪' }); return; }
      let body = {};
      try {
        body = JSON.parse((await readBodyChecked(req, PET_SELFIE_BODY_LIMIT)) || '{}');
      } catch (error) {
        json(res, 400, {
          ok: false, code: 'PET_SELFIE_BAD_BODY',
          error: isBodyTooLarge(error) ? '自拍图超过 2MB，已拒绝' : '请求体不是合法 JSON',
        });
        return;
      }
      const result = ingestSelfie(body);
      if (result.ok === false) { json(res, 400, result); return; }
      if (result.resolved !== true) {
        json(res, 409, { ok: false, code: 'PET_SELFIE_STALE', error: '这张自拍对应的请求已经过期' });
        return;
      }
      json(res, 200, { ok: true, resolved: true, width: result.width, height: result.height, bytes: result.bytes });
      return;
    }
    if (req.method === 'GET' && suffix === '/shot') {
      json(res, 200, { ok: true, shot: desktop?.shotMeta ? desktop.shotMeta() : null });
      return;
    }
    if (req.method === 'POST' && suffix === '/shot') {
      if (!desktop?.ingestShot) { json(res, 501, { ok: false, code: 'PET_EYES_NOT_READY', error: '眼睛服务未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try {
        body = JSON.parse((await readBodyChecked(req, PET_SHOT_BODY_LIMIT)) || '{}');
      } catch (error) {
        json(res, 400, {
          ok: false, code: 'PET_SHOT_BAD_BODY',
          error: isBodyTooLarge(error) ? '截图超过 6MB，已拒绝' : '请求体不是合法 JSON',
          hint: '重拍一次；原图不会上传，也不会发给模型',
        });
        return;
      }
      const result = desktop.ingestShot(body);
      json(res, result.ok ? 200 : 400, result);
      return;
    }
    if (req.method === 'GET' && suffix === '/vision') {
      json(res, 200, { ok: true, vision: desktop?.stateForPage ? desktop.stateForPage().vision : null });
      return;
    }
    if (req.method === 'POST' && suffix === '/vision') {
      if (!vision?.run) { json(res, 501, { ok: false, code: 'PET_VISION_NOT_READY', error: '看图服务未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const result = await vision.run({ source: 'pet-api', ...(body && typeof body === 'object' ? body : {}) });
      json(res, result.ok ? 200 : (result.status || 400), result);
      return;
    }
    // ── P66-S6：桌宠大脑（说/做/安静/偷看 + 指令回执）──────────────────────
    // 桌宠自己的点击/摸头经 /action 报到宿主，用来把相位短时切到 asking。
    if (req.method === 'POST' && suffix === '/action') {
      if (!brain?.noteAsking) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const action = String(body?.action || body?.name || '').slice(0, 24);
      // P71-S6/R24：互动事件交给她自己——只记录最小事件/批处理，稍后进主循环收件箱；
      // 不读正文、不写 inner-state.json；主循环自己决定要不要用 home_inner_state 更新数值。
      if (typeof brain.noteInteraction === 'function') {
        const noted = brain.noteInteraction(action, { source: String(body?.source || '').slice(0, 24) });
        json(res, 200, {
          ok: true,
          action: String(noted?.action || action),
          interaction: noted?.interaction === true,
          queued: noted?.queued === true,
        });
        return;
      }
      const interaction = ['click', 'pat', 'poke', 'patted', 'tap'].includes(action);
      if (interaction) brain.noteAsking(action || 'click');
      json(res, 200, { ok: true, action, interaction });
      return;
    }
    if (req.method === 'POST' && (suffix === '/say' || suffix === '/act' || suffix === '/quiet' || suffix === '/look')) {
      if (!brain?.homePet) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, code: 'PET_BAD_JSON', error: '请求体不是合法 JSON' }); return; }
      const action = suffix.slice(1);
      const result = brain.homePet({
        action,
        text: body?.text,
        motion: body?.motion,
        seconds: body?.seconds,
        // P71-S5：home_pet action=form 的形态参数（pro/flash/whale/human）。
        form: body?.form,
        source: String(body?.source || 'pet-api').slice(0, 24),
      });
      const { directive: _directive, ...pub } = result || {};
      json(res, result?.ok ? 200 : (result?.code === 'PET_RATE_LIMIT' ? 429 : 409), pub);
      return;
    }
    // P72：home_pet(action='form') 的客户端（src/pet-tool.js）走 /form；此前只有 /act /pose 等，
    // 主循环主动切 flash 会得到 404「未知桌宠接口：/form」。这里接到同一个 brain.homePet form 分支（display-only）。
    if (req.method === 'POST' && suffix === '/form') {
      if (!brain?.homePet) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, code: 'PET_BAD_JSON', error: '请求体不是合法 JSON' }); return; }
      const result = brain.homePet({ action: 'form', form: body?.form ?? body?.mode, source: String(body?.source || 'pet-api').slice(0, 24) });
      const { directive: _directive, ...pub } = result || {};
      json(res, result?.ok ? 200 : 409, pub);
      return;
    }
    if (req.method === 'POST' && suffix === '/directive/ack') {
      if (!brain?.ackDirective) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY' }); return; }
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      json(res, 200, brain.ackDirective(body?.id, body));
      return;
    }
    if (req.method === 'GET' && suffix === '/history') {
      const limit = Number(url.searchParams.get('limit')) || 60;
      json(res, 200, chat.history(limit));
      return;
    }
    if (req.method === 'POST' && suffix === '/chat') {
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch { json(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return; }
      // P71-S9/R36：桌宠气泡的电脑任务入口（显式前缀/保守自然语言）→ 现有主循环投递通道（console-inbox）；
      // 普通闲聊仍走 pet-chat，不误触发、不新建对话/不占 AI 额度。
      const taskCmd = parseComputerTaskCommand(body?.text);
      if (taskCmd.isTask) {
        if (taskCmd.error) { json(res, 400, { ok: false, kind: 'computer-task', ...taskCmd.error }); return; }
        if (typeof brain?.dispatchComputerTask !== 'function') {
          json(res, 501, { ok: false, kind: 'computer-task', code: 'PET_COMPUTER_TASK_NOT_READY', error: '电脑任务入口未就绪', hint: '重启 DSH 后再试' });
          return;
        }
        let dispatched = null;
        try { dispatched = await brain.dispatchComputerTask({ text: body.text, source: 'pet_bubble', clientId: String(body?.clientId || '').slice(0, 64) }); } catch { dispatched = null; }
        if (!dispatched || dispatched.ok !== true) {
          json(res, 409, {
            ok: false, kind: 'computer-task',
            code: String(dispatched?.code || 'PET_COMPUTER_TASK_REJECTED').slice(0, 48),
            error: String(dispatched?.error || '电脑任务没发出去').slice(0, 200),
            hint: String(dispatched?.hint || '').slice(0, 200),
          });
          return;
        }
        json(res, 200, {
          ok: true, kind: 'computer-task',
          duplicate: dispatched.duplicate === true,
          taskId: String(dispatched.taskId || ''),
          task: dispatched.task || null,
          delivery: dispatched.delivery || null,
          // 复用气泡 reply 渲染：回执显示在现有气泡里（不新增视图/不调用模型）。
          reply: { id: String(dispatched.taskId || ''), text: String(dispatched.receipt || '已收到电脑任务'), modality: 'text', at: Date.now() },
        });
        return;
      }
      const result = await chat.chat({ text: body.text, modality: body.modality });
      json(res, result.ok ? 200 : 400, result);
      return;
    }
    if (req.method === 'POST' && suffix === '/focus') {
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const state = chat.setFocus(body.enabled === true, body.source || 'pet');
      json(res, 200, { ok: true, focus: state });
      return;
    }
    if (req.method === 'POST' && suffix === '/chat/test') {
      // 设置页/排障用：让桌宠那边也弹一次气泡（结果通过事件推给所有连着的主进程）。
      let body = {};
      try { body = JSON.parse((await readBody(req, PET_BODY_LIMIT)) || '{}'); } catch {}
      const result = await chat.chat({ text: body.text || '在吗', modality: body.modality === 'voice' ? 'voice' : 'text' });
      if (result.ok && result.reply) {
        chat.emit({
          type: 'reply',
          text: result.reply.text,
          modality: result.reply.modality,
          audioKey: result.reply.audio?.key || '',
          messageId: result.reply.id,
        });
      }
      json(res, result.ok ? 200 : 400, result);
      return;
    }
    if (req.method === 'GET' && suffix === '/events') {
      const rawSince = url.searchParams.get('since');
      const since = rawSince === null || rawSince === '' ? null : Number(rawSince);
      const wait = Number(url.searchParams.get('wait'));
      const client = String(url.searchParams.get('client') || 'pet').slice(0, 40);
      const result = await chat.poll({
        since: Number.isFinite(since) ? since : null,
        waitMs: Number.isFinite(wait) ? wait : 0,
        clientId: client,
      });
      json(res, 200, result);
      return;
    }
    if (req.method === 'GET' && suffix.startsWith('/audio/')) {
      const key = suffix.slice('/audio/'.length).replace(/\.wav$/i, '');
      const audio = chat.readAudio(key);
      if (!audio) { json(res, 404, { ok: false, error: '音频不存在或已过期' }); return; }
      try {
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': String(audio.bytes.length),
          'Cache-Control': 'private, max-age=86400',
        });
        res.end(audio.bytes);
      } catch {}
      return;
    }
    json(res, 404, { ok: false, error: `未知桌宠接口：${suffix}` });
  }

  return {
    prefix: API_PREFIX,
    handle,
    writeHostFile,
    audioUrlFor,
    hostFile,
    status: statusForPet,
    token,
    /** S3：相位读写（routes/pet.js 调试端点与 S6 supervisor 用；纯内存，不含用户内容）。 */
    setPhase,
    phase: phaseSnapshot,
    PHASES: PET_PHASES,
    /** S6：pet-brain 推来的完整状态。 */
    setPetState,
    petState: petStateSnapshot,
    /** S6：延迟回填 brain（index 先建 pet-api 再建 brain）。 */
    setBrain: (next) => { brain = next; return brain; },
    getBrain: () => brain,
    /** S4：眼睛服务（页面路由也走这里，避免 register 再传一层）。 */
    desktop,
    vision,
    /** P71-S8：电脑权限租约服务（页面路由/测试也走这里）。 */
    computer,
    /** S5：桌宠诊断（后端/FPS/内存；只数值，2 分钟没上报标 stale）。 */
    menuReport,
    setMenuReport,
    /** P72-S2：动作图只读状态（/pet/status、/pet-api/status、/pet/motion 共用）。 */
    motionStatus: motionStatusSnapshot,
  };
}
