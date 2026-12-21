/**
 * @file lib/mobile-control.js
 * @role P56-R7 手机控制面：只读快照（给手机开关页）+ 白名单写动作（五子系统开关 / QQ 桥接启停重启）+ 审计
 * @exports createMobileControl, CONTROL_ACTIONS
 * @depends ../../../src/mobile/protocol.js（errorOf）、../../../src/mobile/policy.js
 *          （SUBSYSTEM_IDS / checkAction / createRateLimiter / STRONG_CONFIRM）、
 *          ../../../src/security-events.js（appendSecurityEvent）、./paths.js（STATE_DIR）
 * @note 手机端是**第二个窗口**，不是第二个控制台：第一代只开「五子系统开关 + QQ 桥接启停/重启」，
 *       其余一律拒绝；不新建 HTTP 路由（R8 把 `onAction` 注入 `createMobileService`）。
 *       读快照只给白名单字段：不含路径、密钥、原始配置、IP、UA、角色名/错误原文。
 *       写动作顺序与 `lib/routes/subsystems.js` 的 apply 分支一致：校验 switches/current/currentModes
 *       → policy.checkAction 确认（关主循环必须 STOP_MAIN）→ planSubsystemApply → saveQqConfig
 *       → supervisor.recordSwitchApply → supervisor.reconcile()（后台，不阻塞回执）。
 *       每次写动作（含被拒）写一条安全事件 `action:'mobile-control'`，meta 只含
 *       `{deviceId, action, ok, code, changed?}`；正文/IP/路径一律不写。
 * @ai 改这里前：① 动作白名单只许 protocol.md §3.6 的这几条，别把 `gateway.disable`/服务/模型动作加进来；
 *     ② 强确认串由 policy 逐字比较，不得改名/放宽；③ 拒绝时返回 `{ok:false, code, error, hint}`，
 *     不得把异常原文、路径、`bridge.start` 的错误回显给手机；④ 新增字段先加进 snapshot 白名单，
 *     字符串字段一律不进快照（只留 boolean/枚举/端口/时间）；⑤ 不要绕开 saveQqConfig 直接写 config。
 */
import { errorOf } from '../../../src/mobile/protocol.js';
import { SUBSYSTEM_IDS, checkAction, createRateLimiter } from '../../../src/mobile/policy.js';
import { appendSecurityEvent } from '../../../src/security-events.js';
import { STATE_DIR } from './paths.js';

/** 手机端第一代动作白名单（协议 §3.6）；其余动作一律 MOBILE_ACTION_UNKNOWN。 */
export const CONTROL_ACTIONS = Object.freeze([
  'control.status',
  'subsystems.apply',
  'bridge.start',
  'bridge.stop',
  'bridge.restart',
]);

const WRITE_ACTIONS = new Set(['subsystems.apply', 'bridge.start', 'bridge.stop', 'bridge.restart']);
const SUBSYSTEM_MODES = Object.freeze(['off', 'ondemand', 'always']);
const WRITE_PER_MIN = 10;
const DEVICE_ID_MAX = 64;
const ACTION_TOKEN_MAX = 40;
const NOTE_MAX = 200;
const LOG_MAX = 160;

function fail(code, error, hint, extra = {}) {
  return { ...errorOf(code, { error, hint }), ...extra };
}

/** config 并发冲突：沿用电脑端 `/subsystems` 的 CONFIG_STALE（409），不让手机端静默覆盖。 */
function configStale() {
  return {
    ok: false,
    code: 'CONFIG_STALE',
    status: 409,
    error: '配置已被别处修改，本次开关没有写入',
    hint: '刷新状态后再点一次',
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 单行安全 token：去控制字符、限长；不合法的 deviceId 直接当空。 */
function safeToken(value, max) {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

/** 审计里的动作名只留 ASCII 安全字符（设备端可能传任意字符串）。 */
function actionToken(value) {
  const text = String(value ?? '').trim();
  return /^[A-Za-z0-9._-]{1,40}$/.test(text) ? text : 'unknown';
}

function nowMs(now) {
  const value = Number(typeof now === 'function' ? now() : now);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

/**
 * 创建手机控制面。
 *
 * @param {{
 *   readQqConfig: Function, saveQqConfig: Function,
 *   subsystemsConfig: Function, planSubsystemApply: Function,
 *   supervisor: object,
 *   bridge?: {status?:Function, start?:Function, stop?:Function, restart?:Function},
 *   getSchedulerStatus?: Function,
 *   audit?: Function, log?: Function, now?: Function,
 *   stateDir?: string,
 * }} options
 *   `bridge` 的 start/stop/restart 都是**无参**函数：R8 装配时自己绑定当前 DSH 地址
 *   （例如 `start: () => startBridge({ dshWebUrl: currentDshUrl() })`），本模块不拼参数。
 *   `audit` 是可选**额外**审计出口（R8 传 `mobileStore.audit`）；安全事件主出口固定是
 *   `appendSecurityEvent(stateDir ?? STATE_DIR, ...)`。`stateDir` 只为测试注入（默认 STATE_DIR）。
 * @returns {{onAction:Function, snapshot:Function}}
 */
export function createMobileControl(options = {}) {
  const readQqConfig = options.readQqConfig;
  const saveQqConfig = options.saveQqConfig;
  const subsystemsConfig = options.subsystemsConfig;
  const planSubsystemApply = options.planSubsystemApply;
  const supervisor = options.supervisor;
  if (typeof readQqConfig !== 'function') throw new TypeError('createMobileControl 需要 readQqConfig');
  if (typeof saveQqConfig !== 'function') throw new TypeError('createMobileControl 需要 saveQqConfig');
  if (typeof subsystemsConfig !== 'function') throw new TypeError('createMobileControl 需要 subsystemsConfig');
  if (typeof planSubsystemApply !== 'function') throw new TypeError('createMobileControl 需要 planSubsystemApply');
  if (!supervisor || typeof supervisor !== 'object') throw new TypeError('createMobileControl 需要 supervisor');

  const bridge = isPlainObject(options.bridge) ? options.bridge : {};
  const getSchedulerStatus = typeof options.getSchedulerStatus === 'function'
    ? options.getSchedulerStatus : () => ({ running: false });
  const externalAudit = typeof options.audit === 'function' ? options.audit : null;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const stateDir = String(options.stateDir ?? STATE_DIR).trim() || STATE_DIR;
  /** 写动作限流：10/分钟/设备（网关对 `/e` 是 30/分钟，写动作在模块层再收紧）。 */
  const writeLimit = createRateLimiter({ max: WRITE_PER_MIN, windowMs: 60_000, now });

  const at = () => nowMs(now);

  function writeLog(message) {
    try { log(String(message ?? '').slice(0, LOG_MAX)); } catch {}
  }

  // ── 读快照（只读、白名单字段；任何依赖抛错都退化成安全默认值）──────────────

  function loadConfig() {
    try {
      const result = readQqConfig();
      if (isPlainObject(result) && result.ok === false) return { ok: false, config: {} };
      const config = isPlainObject(result?.config) ? result.config : {};
      return { ok: true, config };
    } catch {
      return { ok: false, config: {} };
    }
  }

  function normalizedSubsystems(config) {
    try {
      const value = subsystemsConfig(config);
      return isPlainObject(value) ? value : {};
    } catch {
      return {};
    }
  }

  /** `subsystems`：只有 {enabled, mode}（mode 收敛到 off/ondemand/always）。 */
  function subsystemSnapshot() {
    const loaded = loadConfig();
    const subs = normalizedSubsystems(loaded.config);
    const out = {};
    for (const id of SUBSYSTEM_IDS) {
      const item = isPlainObject(subs[id]) ? subs[id] : {};
      const enabled = item.enabled === true;
      const rawMode = String(item.mode ?? '').trim();
      const mode = SUBSYSTEM_MODES.includes(rawMode) ? rawMode : (enabled ? 'always' : 'off');
      out[id] = { enabled, mode };
    }
    return out;
  }

  /** `bridge` 原始读数：只认 running/port/dshReady；其它字段（root/path/token/日志）全部丢掉。 */
  async function readBridge() {
    if (typeof bridge.status !== 'function') return { ok: false, running: false };
    let result;
    try {
      result = await bridge.status();
    } catch {
      return { ok: false, running: false };
    }
    if (!isPlainObject(result)) return { ok: false, running: false };
    const out = { ok: result.ok !== false, running: result.running === true };
    const port = Number(result.port);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) out.port = port;
    if (typeof result.dshReady === 'boolean') out.dshReady = result.dshReady;
    return out;
  }

  /** `services`：只读摘要，**只有布尔**（不抄 status 里的错误/路径/角色名/模型名）。 */
  function serviceSummary() {
    let status = null;
    try {
      status = typeof supervisor.status === 'function' ? supervisor.status() : null;
    } catch {
      status = null;
    }
    const flag = (value) => value === true;
    return {
      ready: flag(status?.ready),
      main: {
        running: flag(status?.main?.running),
        waiting: flag(status?.main?.waiting),
        starting: flag(status?.main?.starting),
      },
      work: { running: flag(status?.work?.running) },
      bili: { running: flag(status?.bili?.running) },
      paint: { running: flag(status?.paint?.running) },
    };
  }

  /**
   * 手机开关页的只读快照。
   * @returns {Promise<{ok:true, subsystems:object, bridge:object, scheduler:{running:boolean},
   *   services:object, serverTime:number}>}
   */
  async function snapshot() {
    const bridgeRaw = await readBridge();
    // running 只认端口在读到的结果：即使状态接口被拒（ok:false），端口在跑就是在跑。
    const bridgeView = { running: bridgeRaw.running === true };
    if (bridgeRaw.port !== undefined) bridgeView.port = bridgeRaw.port;
    if (bridgeRaw.dshReady !== undefined) bridgeView.dshReady = bridgeRaw.dshReady;
    let scheduler = { running: false };
    try {
      const value = getSchedulerStatus();
      scheduler = { running: value?.running === true };
    } catch {
      scheduler = { running: false };
    }
    return {
      ok: true,
      subsystems: subsystemSnapshot(),
      bridge: bridgeView,
      scheduler,
      services: serviceSummary(),
      serverTime: at(),
    };
  }

  // ── 审计（安全事件主出口 + 可选 store.audit；失败一律吞掉）─────────────────

  /**
   * @param {{deviceId?:string, action?:string, ok?:boolean, code?:string, note?:string,
   *   changed?:string[]|string}} event
   */
  function auditControl(event = {}) {
    const changed = Array.isArray(event.changed) ? event.changed.join(',') : String(event.changed ?? '');
    const meta = {
      deviceId: safeToken(event.deviceId, DEVICE_ID_MAX),
      action: actionToken(event.action),
      ok: event.ok === true,
    };
    const code = safeToken(event.code, ACTION_TOKEN_MAX);
    if (code) meta.code = code;
    const changedText = safeToken(changed, 120);
    if (changedText) meta.changed = changedText;
    const payload = {
      action: 'mobile-control',
      note: safeToken(event.note, NOTE_MAX),
      meta,
      at: at(),
    };
    try { appendSecurityEvent(stateDir, payload); } catch {}
    if (externalAudit) {
      // 给 `store.audit` 的形状：顶层 ok/code/deviceId 是它认的字段（meta 里也留一份便于排查）。
      try {
        externalAudit({ ...payload, ok: meta.ok, code: meta.code ?? '', deviceId: meta.deviceId });
      } catch {}
    }
  }

  /** 拒绝动作：先留审计，再把原错误对象交回网关（code/error/hint 已在里面）。 */
  function deny(action, deviceId, error) {
    const code = safeToken(error?.code, ACTION_TOKEN_MAX) || 'MOBILE_INTERNAL';
    auditControl({
      deviceId,
      action,
      ok: false,
      code,
      note: `手机控制被拒：${actionToken(action)}`,
    });
    return error;
  }

  // ── 写动作：五子系统开关 ──────────────────────────────────────────────

  async function handleSubsystemsApply(payload, session) {
    const action = 'subsystems.apply';
    const deviceId = safeToken(session?.deviceId, DEVICE_ID_MAX);
    const loaded = loadConfig();
    if (!loaded.ok) {
      return deny(action, deviceId, fail('MOBILE_INTERNAL', '读不到配置', '稍后重试'));
    }
    const subs = normalizedSubsystems(loaded.config);
    const current = {};
    const currentModes = {};
    for (const id of SUBSYSTEM_IDS) {
      const item = isPlainObject(subs[id]) ? subs[id] : {};
      current[id] = item.enabled === true;
      currentModes[id] = String(item.mode ?? '').trim();
    }
    const checked = checkAction({
      action,
      switches: payload?.switches,
      confirm: payload?.confirm,
      current: { mainEnabled: current.main },
    });
    if (!checked.ok) return deny(action, deviceId, checked);
    // policy 对「没有 confirmToken 的 soft 动作」会把缺省 confirm 当成通过；手机端这里补一道
    // fail-closed（普通确认必须显式带 confirm:true / "CONFIRM"），不改 policy 本体。
    if (checked.confirm === 'soft' && payload?.confirm !== true && payload?.confirm !== 'CONFIRM') {
      return deny(action, deviceId, fail('MOBILE_CONFIRM_REQUIRED'));
    }
    const plan = planSubsystemApply({ current, target: checked.switches, currentModes });
    if (!plan.ok) {
      return deny(action, deviceId, fail('MOBILE_STATE_CONFLICT', plan.error, plan.hint));
    }
    const result = {
      action: 'control',
      ok: true,
      changed: [...plan.changed],
      saved: false,
      switches: { ...plan.switches },
      autoEnabled: [...plan.autoEnabled],
    };
    if (plan.changed.length) {
      let saved;
      try {
        saved = saveQqConfig({ subsystems: plan.patch });
      } catch {
        // 只记事实，不带异常原文（异常里可能含程序路径/端口）。
        writeLog('开关写入失败');
        return deny(action, deviceId, fail('MOBILE_INTERNAL', '开关没写进去', '稍后重试'));
      }
      if (saved?.conflict) return deny(action, deviceId, configStale());
      if (saved && saved.ok === false) {
        return deny(action, deviceId, fail('MOBILE_INTERNAL', '开关没写进去', '稍后重试'));
      }
      result.saved = true;
      try {
        supervisor.recordSwitchApply?.({
          switches: plan.switches, changed: plan.changed, autoEnabled: plan.autoEnabled,
        });
      } catch {
        writeLog('开关审计写入失败');
      }
      // 建会话/起桥接在后台跑，回执立即返回（与电脑端 apply 分支同一语义）。
      try {
        const run = supervisor.reconcile?.();
        if (run && typeof run.catch === 'function') run.catch(() => {});
      } catch {
        writeLog('开关对账失败');
      }
    }
    auditControl({
      deviceId,
      action,
      ok: true,
      changed: plan.changed,
      note: plan.changed.length ? `手机改开关（${plan.changed.length} 项）` : '手机改开关（无变化）',
    });
    return { ok: true, payload: result };
  }

  // ── 写动作：QQ 桥接启停/重启 ──────────────────────────────────────────

  async function handleBridge(action, payload, session) {
    const deviceId = safeToken(session?.deviceId, DEVICE_ID_MAX);
    const verb = action.slice('bridge.'.length);
    const status = await readBridge();
    const checked = checkAction({
      action,
      confirm: payload?.confirm,
      current: { bridgeRunning: status.running === true },
    });
    if (!checked.ok) return deny(action, deviceId, checked);
    if (checked.noop) {
      auditControl({ deviceId, action, ok: true, note: '手机启动桥接（已在跑）' });
      return {
        ok: true,
        payload: { action: 'control', ok: true, bridge: { action: verb, already: true, running: true } },
      };
    }
    const run = bridge[verb];
    if (typeof run !== 'function') {
      return deny(action, deviceId, fail('MOBILE_INTERNAL', '桥接控制没有接好', '重启 DSH 后再试'));
    }
    let result;
    try {
      result = await run();
    } catch {
      writeLog(`桥接 ${verb} 失败`);
      return deny(action, deviceId, fail('MOBILE_INTERNAL', '桥接没响应', '稍后重试'));
    }
    if (!isPlainObject(result) || result.ok !== true) {
      // 不回显 result.error（可能含程序路径/端口细节）；详情只看电脑端桥接日志。
      writeLog(`桥接 ${verb} 未成功`);
      return deny(action, deviceId, fail(
        'MOBILE_INTERNAL',
        verb === 'start' ? '桥接没起来' : '桥接没停掉',
        '到电脑端「系统 → 手机端」看桥接日志',
      ));
    }
    const running = verb !== 'stop';
    auditControl({
      deviceId,
      action,
      ok: true,
      note: verb === 'start' ? '手机启动 QQ 桥接' : verb === 'stop' ? '手机停止 QQ 桥接' : '手机重启 QQ 桥接',
    });
    return {
      ok: true,
      payload: {
        action: 'control',
        ok: true,
        bridge: { action: verb, already: result.already === true, running },
      },
    };
  }

  // ── 动作分发 ──────────────────────────────────────────────────────────

  /**
   * 网关动作入口（`createMobileService({onAction})` 注入）。
   * 返回 `{ok:true, payload}` 或 `{ok:false, code, error, hint}`。
   */
  async function onAction({ action, payload, session } = {}) {
    try {
      const name = String(action ?? '').trim();
      if (name === 'control.status') {
        const snap = await snapshot();
        return { ok: true, payload: { action: 'control', ...snap } };
      }
      if (WRITE_ACTIONS.has(name)) {
        const deviceId = safeToken(session?.deviceId, DEVICE_ID_MAX);
        if (!deviceId) return errorOf('MOBILE_DEVICE_UNKNOWN');
        const limited = writeLimit.hit(deviceId);
        if (!limited.ok) return limited;
        if (name === 'subsystems.apply') return await handleSubsystemsApply(payload, session);
        return await handleBridge(name, payload, session);
      }
      // 未知/不属于手机控制面的动作（send/sync/status 归 R5 的桥）：拒绝并留一条审计。
      const deviceId = safeToken(session?.deviceId, DEVICE_ID_MAX);
      auditControl({
        deviceId,
        action: name,
        ok: false,
        code: 'MOBILE_ACTION_UNKNOWN',
        note: '手机控制：不认识的动作',
      });
      return errorOf('MOBILE_ACTION_UNKNOWN');
    } catch {
      writeLog('控制动作失败');
      return errorOf('MOBILE_INTERNAL', { error: '这个操作没做成', hint: '稍后重试' });
    }
  }

  return { onAction, snapshot };
}
