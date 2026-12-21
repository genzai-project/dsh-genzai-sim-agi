/**
 * @file lib/mobile-pet.js
 * @role P71-S10 R39–R41 手机网关的桌宠动作桥：
 *       `pet.status`（只读快照/增量）、`pet.assets`（素材包公开清单）、
 *       `pet.action` / `pet.expression`（手机 → 桌面桌宠，经 pet-brain.homePet，同冷却/安静/专注/全屏/工作/忙/离线校验）、
 *       `pet.task`（手机派电脑任务，经 pet-brain.dispatchComputerTask → 现有 console-inbox/主循环 + 电脑租约/任务服务）。
 *       P72-S7：`pet.status.motion` 只增字段（统一动作图当前姿势/循环/边/路线/图修订/自动/降级；白名单，无路径/正文）；
 *       `pet.action` 的 motion 兼容 S2 的高层写法 `pose:<id>` / `route:<id>` / `chain:<旧别名>`（仍走 homePet 同一闸门/冷却），
 *       回执只增 `graphMotion/requested`（是否真的走到由下一次 pet.status.motion 回显，不假装已播）。
 *       聊天仍走现有 `send`（同一条主循环/同角色/同记忆）；本模块**不新建对话/记忆/AI 额度**。
 * @exports createMobilePetBridge, PET_COMMAND_CLIENT_ID_RE, PET_COMMAND_TTL_MS
 * @depends ../../../src/mobile/pet-sync.js, ../../../src/computer-task.js, ./pet-brain.js（只取动作/表情白名单常量）
 * @note 所有动作经现有加密信封/设备会话/网关限流；这里只做参数白名单、幂等缓存与审计（只事件/短 id）。
 *       `pet.status` 不审计（约 5 秒一次的只读轮询）；命令成功/失败、素材清单与下载才记事件。
 *       `pet.action` 走 `homePet({action:'pose'})`（覆盖动作链 `chain:<id>` 与全部 pose 动作）；
 *       `pet.expression` 走 `homePet({action:'expression'})`（未知/当前皮肤不支持会原样回 PET_* 错误）。
 *       `pet.task` 由主循环/租约强制安全门禁：无租约回 `PET_COMPUTER_NO_LEASE`，不写收件箱/不执行。
 * @ai 改这里前：① 不要把 `directive`（内部指令对象）回给手机；② 不要把 homePet 的入参/任务正文写进审计；
 *     ③ 失败一律 `{ok:false, code, error, hint}`，成功 `{ok:true, payload}`（网关封成 s2c 信封）；
 *     ④ 不绕过 homePet/租约/任务服务：手机只是又一个入口。
 */
import { COMPUTER_TASK_LIMITS, parseComputerTaskCommand } from '../../../src/computer-task.js';
import {
  PET_SYNC_MIN_POLL_MS,
  PET_SYNC_SCHEMA,
  buildPetSnapshot,
  sanitizePetTaskView,
} from '../../../src/mobile/pet-sync.js';
import { EXPRESSIONS, POSE_MOTIONS } from './pet-brain.js';

/** 与手机聊天 `send` 同口径的请求编号（重复提交只回同一结果）。 */
export const PET_COMMAND_CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 命令幂等窗口（内存，重启清零；不落盘）。 */
export const PET_COMMAND_TTL_MS = 120_000;
const COMMAND_CACHE_MAX = 256;
const REPORT_FRESH_MS = 120_000;
const REPORT_RESPONSIVE_MS = 60_000;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function safeGet(fn, fallback = null) {
  try {
    const value = fn();
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

function fail(code, error, hint = '') {
  return { ok: false, code, error: String(error ?? '').slice(0, 200), hint: String(hint ?? '').slice(0, 200) };
}

function safeTaskId(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
}

/**
 * @param {{getBrain?:Function, getPetApi?:Function, getComputer?:Function, getRuntime?:Function,
 *   getCurrentCharacter?:Function, assets?:object, audit?:Function, log?:Function, now?:Function}} [options]
 */
export function createMobilePetBridge(options = {}) {
  const getBrain = typeof options.getBrain === 'function' ? options.getBrain : () => null;
  const getPetApi = typeof options.getPetApi === 'function' ? options.getPetApi : () => null;
  const getComputer = typeof options.getComputer === 'function' ? options.getComputer : () => null;
  const getRuntime = typeof options.getRuntime === 'function' ? options.getRuntime : () => null;
  const getCurrentCharacter = typeof options.getCurrentCharacter === 'function' ? options.getCurrentCharacter : () => null;
  const assets = options.assets ?? null;
  const auditFn = typeof options.audit === 'function' ? options.audit : () => {};
  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  /** device+kind+clientId → {at, payload}（只缓存成功结果）。 */
  const commandCache = new Map();

  function nowMs() {
    const n = Number(now());
    return Number.isFinite(n) && n > 0 ? Math.round(n) : Date.now();
  }

  function audit(event) {
    try { auditFn(event); } catch {}
  }

  function cacheGet(key) {
    const hit = commandCache.get(key);
    if (!hit) return null;
    if (nowMs() - hit.at > PET_COMMAND_TTL_MS) { commandCache.delete(key); return null; }
    return hit.payload;
  }

  function cacheSet(key, payload) {
    if (!key) return;
    commandCache.set(key, { at: nowMs(), payload });
    while (commandCache.size > COMMAND_CACHE_MAX) commandCache.delete(commandCache.keys().next().value);
  }

  function validateClientId(value) {
    if (value === undefined || value === null || value === '') return { ok: true, clientId: '' };
    const clientId = String(value).trim();
    if (!PET_COMMAND_CLIENT_ID_RE.test(clientId)) return { ok: false, clientId: '' };
    return { ok: true, clientId };
  }

  function clientKey(deviceId, kind, clientId) {
    return clientId ? `${String(deviceId ?? '')}\u0000${kind}\u0000${clientId}` : '';
  }

  /** 只读快照（含 serverTime/reportAgeMs；rev 不含这两个）。 */
  function snapshot() {
    const brain = safeGet(() => getBrain(), null);
    const petApi = safeGet(() => getPetApi(), null);
    const runtime = safeGet(() => getRuntime(), null);
    const computer = safeGet(() => getComputer(), null);
    const at = nowMs();
    const page = asObject(safeGet(() => brain?.stateForPage?.(), {})) ?? {};
    const report = asObject(safeGet(() => petApi?.menuReport?.(), {})) ?? {};
    const status = asObject(safeGet(() => computer?.status?.(), null));
    const runtimeStatus = asObject(safeGet(() => runtime?.status?.(), {})) ?? {};
    const character = asObject(safeGet(() => (typeof getCurrentCharacter === 'function' ? getCurrentCharacter() : null), null)) ?? {};
    const reportAt = Number(report.at) || 0;
    const reportAgeMs = reportAt > 0 ? Math.max(0, at - reportAt) : null;
    const online = runtimeStatus.running === true;
    const reportFresh = reportAgeMs !== null && reportAgeMs <= REPORT_FRESH_MS;
    const responsive = online && reportAgeMs !== null && reportAgeMs <= REPORT_RESPONSIVE_MS;
    let assetSummary = { available: false, code: 'PET_ASSETS_MISSING' };
    try {
      const got = assets?.summary?.();
      if (got && typeof got === 'object') assetSummary = got;
    } catch {}
    const raw = {
      online,
      responsive,
      character: { id: character.id, name: character.name },
      // 桌宠 >2 分钟没上报就不把旧的形态/动作当现状（服务端只当“离线前最后一次”）。
      report: reportFresh ? report : {},
      lastAck: page.lastAck,
      state: page.state,
      inner: page.inner,
      life: page.life,
      curiosity: page.curiosity,
      computer: status ? { leaseActive: status.active === true, task: status.task } : null,
      assets: assetSummary,
      commands: { actions: POSE_MOTIONS, expressions: EXPRESSIONS },
      cooldowns: page.cooldowns,
      mutedUntil: page.mutedUntil,
      rate: page.rate,
      // P72-S7：桌宠进程上报的统一动作图状态（pet-api 已做白名单归一；这里只取新鲜上报）。
      motion: reportFresh && report.motion && typeof report.motion === 'object' ? report.motion : null,
    };
    const built = buildPetSnapshot(raw);
    return { ...built, serverTime: at, reportAgeMs };
  }

  function handleStatus(payload) {
    const snap = snapshot();
    const since = String(payload?.since ?? '').trim().slice(0, 80);
    if (since && since === snap.rev) {
      return {
        ok: true,
        payload: {
          action: 'pet.status',
          schema: PET_SYNC_SCHEMA,
          rev: snap.rev,
          unchanged: true,
          serverTime: snap.serverTime,
          reportAgeMs: snap.reportAgeMs,
          minPollMs: PET_SYNC_MIN_POLL_MS,
        },
      };
    }
    return { ok: true, payload: { action: 'pet.status', ...snap } };
  }

  function handleAssets(payload, session) {
    let got = null;
    try { got = assets?.publicManifest?.(); } catch { got = null; }
    if (!got || got.ok !== true || !got.manifest) {
      return fail(
        String(got?.code || 'PET_ASSETS_MISSING').slice(0, 40),
        String(got?.error || '电脑上的手机素材包还没生成'),
        String(got?.hint || '在电脑上重新生成手机素材包后再试'),
      );
    }
    const manifest = got.manifest;
    audit({
      action: 'pet-assets', ok: true, deviceId: session?.deviceId,
      meta: { version: manifest.version, count: manifest.count, bytes: manifest.totalBytes },
    });
    return { ok: true, payload: { action: 'pet.assets', ...manifest } };
  }

  function handleAction(payload, session) {
    const brain = safeGet(() => getBrain(), null);
    if (typeof brain?.homePet !== 'function') {
      return fail('PET_NOT_READY', '桌宠大脑还没接好', '重启 DSH 后再试');
    }
    const motion = String(payload?.motion ?? '').trim().toLowerCase().slice(0, 40);
    if (!motion) {
      return fail('PET_MOTION', '动作不对或为空', '可用动作见 pet.status 的 commands.actions');
    }
    // P72-S7：动作图高层写法只接受 S1/S2 约定的三种前缀；其余含冒号的写法明确拒绝（不交给 homePet 猜）。
    const graphMotion = /^(?:pose|route|chain):/.test(motion);
    if (motion.includes(':') && !/^(?:pose|route|chain):[a-z][a-z0-9-]{0,31}$/.test(motion)) {
      return fail('PET_MOTION', '动作/姿势写法不合法', '用 pose:<姿势>、route:<小剧场> 或现有的动作名');
    }
    const checked = validateClientId(payload?.clientId);
    if (!checked.ok) return fail('MOBILE_ENVELOPE_MALFORMED', '请求编号不对', '刷新页面再试');
    const deviceId = String(session?.deviceId ?? '').trim();
    if (!deviceId) return fail('MOBILE_DEVICE_UNKNOWN', '设备不认识', '重新配对后再试');
    const key = clientKey(deviceId, 'action', checked.clientId);
    if (key) {
      const hit = cacheGet(key);
      if (hit) return { ok: true, payload: { ...hit, duplicate: true } };
    }
    const seconds = Number(payload?.seconds) > 0 ? Number(payload.seconds) : 0;
    let result = null;
    try {
      result = brain.homePet({
        action: 'pose', motion, ...(seconds > 0 ? { seconds } : {}), source: 'mobile',
      });
    } catch { result = null; }
    if (!result || result.ok !== true) {
      const code = String(result?.code || 'PET_ACTION_REJECTED').slice(0, 40);
      audit({ action: 'pet-action', ok: false, code, deviceId, meta: { op: 'action', motion } });
      return fail(code, String(result?.error || '动作没做成').slice(0, 160), String(result?.hint || '').slice(0, 160));
    }
    const out = { action: 'pet.result', kind: 'action', ok: true, motion, at: nowMs() };
    if (graphMotion) {
      out.graphMotion = true;
      // 已请电脑上的她去走动作图；真正到没到看下一次 pet.status.motion 回显（不在这里谎报已播）。
      out.requested = true;
    }
    if (result.backend) out.backend = String(result.backend).slice(0, 16);
    if (result.mode) out.mode = String(result.mode).slice(0, 24);
    out.degraded = result.degraded === true;
    if (Number.isFinite(Number(result.remaining))) out.remaining = Number(result.remaining);
    if (key) cacheSet(key, out);
    audit({ action: 'pet-action', ok: true, deviceId, meta: { op: 'action', motion } });
    return { ok: true, payload: out };
  }

  function handleExpression(payload, session) {
    const brain = safeGet(() => getBrain(), null);
    if (typeof brain?.homePet !== 'function') {
      return fail('PET_NOT_READY', '桌宠大脑还没接好', '重启 DSH 后再试');
    }
    const expression = String(payload?.expression ?? '').trim().slice(0, 40);
    if (!expression) {
      return fail('PET_EXPRESSION', '表情不对或为空', '可用表情见 pet.status 的 commands.expressions');
    }
    const checked = validateClientId(payload?.clientId);
    if (!checked.ok) return fail('MOBILE_ENVELOPE_MALFORMED', '请求编号不对', '刷新页面再试');
    const deviceId = String(session?.deviceId ?? '').trim();
    if (!deviceId) return fail('MOBILE_DEVICE_UNKNOWN', '设备不认识', '重新配对后再试');
    const key = clientKey(deviceId, 'expression', checked.clientId);
    if (key) {
      const hit = cacheGet(key);
      if (hit) return { ok: true, payload: { ...hit, duplicate: true } };
    }
    const seconds = Number(payload?.seconds) > 0 ? Number(payload.seconds) : 0;
    let result = null;
    try {
      result = brain.homePet({
        action: 'expression', expression, ...(seconds > 0 ? { seconds } : {}), source: 'mobile',
      });
    } catch { result = null; }
    if (!result || result.ok !== true) {
      const code = String(result?.code || 'PET_EXPRESSION_UNSUPPORTED').slice(0, 40);
      audit({ action: 'pet-expression', ok: false, code, deviceId, meta: { op: 'expression', expression } });
      return fail(code, String(result?.error || '表情没做成').slice(0, 160), String(result?.hint || '').slice(0, 160));
    }
    const out = {
      action: 'pet.result',
      kind: 'expression',
      ok: true,
      expression: String(result.expression || expression).slice(0, 40),
      at: nowMs(),
    };
    if (result.fx) out.fx = String(result.fx).slice(0, 24);
    if (result.backend) out.backend = String(result.backend).slice(0, 16);
    if (result.mode) out.mode = String(result.mode).slice(0, 24);
    out.degraded = result.degraded === true;
    if (Number.isFinite(Number(result.remaining))) out.remaining = Number(result.remaining);
    if (key) cacheSet(key, out);
    audit({ action: 'pet-expression', ok: true, deviceId, meta: { op: 'expression', expression: out.expression } });
    return { ok: true, payload: out };
  }

  function sanitizeDelivery(raw) {
    const src = asObject(raw);
    if (!src) return null;
    const mode = String(src.mode ?? '');
    return {
      mode: /^[a-z][a-z0-9-]{0,23}$/.test(mode) ? mode : '',
      deferred: src.deferred === true,
      mainOff: src.mainOff === true,
    };
  }

  /** 手机端回执文案（不出现桌面专用的“右键急停”提示；任务号拼进文案）。 */
  function receiptOf({ taskId = '', duplicate = false, delivery = null } = {}) {
    const id = safeTaskId(taskId);
    if (duplicate) return `这个电脑任务刚刚已经交给主循环了（任务号 ${id}），不会重复执行。`;
    const mode = String(delivery?.mode || '');
    if (mode === 'steer' || mode === 'queue' || mode === 'wait') {
      return `已收到电脑任务（任务号 ${id}），已交给主循环；进度会同步到这里。`;
    }
    if (delivery?.mainOff === true) {
      return `已收到电脑任务（任务号 ${id}）；主循环现在没在运行，已放进收件箱，打开后会处理。`;
    }
    return `已收到电脑任务（任务号 ${id}），已放进主循环收件箱；ta 醒来就会处理。`;
  }

  async function handleTask(payload, session) {
    const brain = safeGet(() => getBrain(), null);
    const rawText = String(payload?.text ?? '').trim();
    if (!rawText) {
      return fail('PET_COMPUTER_TASK_EMPTY', '电脑任务内容呢？', '例：打开记事本，输入 hello');
    }
    if (Array.from(rawText).length > COMPUTER_TASK_LIMITS.textMax) {
      return fail('PET_COMPUTER_TASK_TOO_LONG', `电脑任务最多 ${COMPUTER_TASK_LIMITS.textMax} 个字`, '把任务拆小一点，分两次派');
    }
    const checked = validateClientId(payload?.clientId);
    if (!checked.ok) return fail('MOBILE_ENVELOPE_MALFORMED', '请求编号不对', '刷新页面再试');
    const deviceId = String(session?.deviceId ?? '').trim();
    if (!deviceId) return fail('MOBILE_DEVICE_UNKNOWN', '设备不认识', '重新配对后再试');
    if (typeof brain?.dispatchComputerTask !== 'function') {
      return fail('PET_COMPUTER_TASK_NOT_READY', '电脑任务入口还没接好', '重启 DSH 后再试');
    }
    const key = clientKey(deviceId, 'task', checked.clientId);
    if (key) {
      const hit = cacheGet(key);
      if (hit) return { ok: true, payload: { ...hit, duplicate: true } };
    }
    // 手机「派任务」是显式入口：没写前缀/不是任务句 → 由服务端补「电脑任务：」前缀（聊天走 `send`，不经过这里）。
    const parsed = parseComputerTaskCommand(rawText);
    const dispatchText = parsed.isTask ? rawText : `电脑任务：${rawText}`;
    let result = null;
    try {
      result = await brain.dispatchComputerTask({
        text: dispatchText, source: 'mobile', clientId: checked.clientId,
      });
    } catch { result = null; }
    if (!result || result.ok !== true) {
      const code = String(result?.code || 'PET_COMPUTER_TASK_REJECTED').slice(0, 48);
      audit({ action: 'pet-task', ok: false, code, deviceId, meta: { op: 'task' } });
      return fail(code, String(result?.error || '电脑任务没发出去').slice(0, 200), String(result?.hint || '').slice(0, 200));
    }
    const duplicate = result.duplicate === true;
    const task = sanitizePetTaskView(result.task);
    const taskId = safeTaskId(result.taskId || task?.id);
    const delivery = sanitizeDelivery(result.delivery);
    const out = {
      action: 'pet.task',
      ok: true,
      kind: 'computer-task',
      taskId,
      duplicate,
      task,
      delivery,
      receipt: receiptOf({ taskId, duplicate, delivery }),
      at: nowMs(),
      ...(checked.clientId ? { clientId: checked.clientId } : {}),
    };
    if (!duplicate && key) cacheSet(key, out);
    audit({ action: 'pet-task', ok: true, deviceId, meta: { op: 'task', taskId, duplicate } });
    return { ok: true, payload: out };
  }

  async function onAction({ action, payload, session } = {}) {
    try {
      const name = String(action ?? '');
      if (name === 'pet.status') return handleStatus(payload);
      if (name === 'pet.assets') return handleAssets(payload, session);
      if (name === 'pet.action') return handleAction(payload, session);
      if (name === 'pet.expression') return handleExpression(payload, session);
      if (name === 'pet.task') return await handleTask(payload, session);
      return fail('MOBILE_ACTION_UNKNOWN', '不认识的操作', '');
    } catch (error) {
      try { log(`[mobile-pet] 动作失败：${String(error?.message ?? error).slice(0, 120)}`); } catch {}
      return fail('MOBILE_INTERNAL', '这个操作没做成', '稍后重试');
    }
  }

  return {
    onAction,
    snapshot,
  };
}

export default { createMobilePetBridge, PET_COMMAND_CLIENT_ID_RE, PET_COMMAND_TTL_MS };
