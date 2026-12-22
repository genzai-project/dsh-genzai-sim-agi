/**
 * @file lib/game-adapters/common.js
 * @role 游戏适配器共用的小工具：统一错误形状、档位归一、可取消/超时包装、文本截断、JSON 安全解析。
 * @exports GAME_MODE_ALIASES, GAME_ACTION_WHITELISTS, actionWhitelistFor, normalizeGameMode, modeGate,
 *          errorResult, adapterError, toResult,
 *          withAbortable, createAbortHub, limitText, clipText, parseJsonSafe, isPlainObject, isFiniteNumber,
 *          actionArgsError, ERROR_HINTS, REASON_CANCELLED, REASON_TIMEOUT
 * @depends (仅标准库；不读 token/不联网)
 * @note 只做纯函数与 AbortController 包装；错误一律 `{ ok:false, code, error, hint }`，
 *       不把请求头/令牌/原始事件流拼进错误文本。
 * @ai 新增错误码时同步 index.js 的 GAME_ADAPTER_CODES 与本文件 ERROR_HINTS；不要在这里读环境变量。
 */

/** 三档身份里常见别名 → 内部值（Mindustry 用 spectate，DSH 用 spectator）。 */
export const GAME_MODE_ALIASES = Object.freeze({
  teammate: 'teammate',
  autopilot: 'teammate',
  advisor: 'advisor',
  adviser: 'advisor',
  spectator: 'spectator',
  spectate: 'spectator',
  watch: 'spectator',
});

/** 取消/超时原因（AbortController 的 reason 字符串；测试也按它断言）。 */
export const REASON_CANCELLED = 'genzai-game-cancelled';
export const REASON_TIMEOUT = 'genzai-game-timeout';

/**
 * 每个游戏真正放行的动作（按主人拍板）：
 * - MC：跟随 / 采集 / 送到箱子 / 建造小结构 / 停止；不操控玩家本体、不 PvP、不破坏主人建筑。
 * - Mindustry：送资源 / 建造小结构 / 维修 / 停止；不控制玩家单位。
 * 统一动作词表见 `src/mcp-game-server.js` 的 GAME_ACTION_TYPES；这里只收窄，不扩大。
 */
export const GAME_ACTION_WHITELISTS = Object.freeze({
  mc: Object.freeze(['follow', 'gather', 'transfer', 'build', 'stop']),
  mindustry: Object.freeze(['transfer', 'build', 'repair', 'stop']),
});

/** 取某个游戏的动作白名单（未知游戏按 MC 的最保守集合）。 */
export function actionWhitelistFor(game) {
  return GAME_ACTION_WHITELISTS[String(game ?? '')] ?? GAME_ACTION_WHITELISTS.mc;
}

/** 常用人话（失败时给主人/角色看的下一步）。 */
export const ERROR_HINTS = Object.freeze({
  GAME_TIMEOUT: '等太久了：先 game_status 看连没连上，再重试一次；连续超时就停下问主人',
  GAME_CANCELLED: '这次调用被取消了（主人停会话/进程退出）；不要重放同一个动作，先看状态',
  GAME_MC_TOKEN_MISSING: '缺 Numen BRAIN token：让主人在游戏里执行 /numen token create brain 重发，写进 GENZAI_NUMEN_BRAIN_TOKEN（不写进 git/配置示例）',
  GAME_MC_TOKEN_REJECTED: 'Numen 不认这个 token（可能被吊销/换过）：让主人重发一次；不要重试同一个 token',
  GAME_MC_UNAVAILABLE: 'Numen MCP 连不上（127.0.0.1:8765）：先确认游戏已进世界且 Numen 的 MCP 已开启',
  GAME_MINDUSTRY_TOKEN_MISSING: '缺 Mindustry 伴生 token：设 COMPANION_TOKEN / GENZAI_MINDUSTRY_TOKEN，或让游戏生成 companion-token.txt',
  GAME_MINDUSTRY_TOKEN_REJECTED: 'Mindustry 伴生网关不认这个 token：核对 companion-token.txt 与 COMPANION_TOKEN 是否一致',
  GAME_MINDUSTRY_UNAVAILABLE: 'Mindustry 伴生网关连不上（127.0.0.1:17800）：先确认游戏已进地图且 dsh-companion 模组已加载',
  GAME_NOT_RUNNING: '游戏还没进世界/地图：让主人先进去，再 game_status',
  GAME_MODE_TEAMMATE_REQUIRED: '伴生单位只在队友档接动作：先 game_mode(mode="teammate")',
  GAME_MODE_ADVISOR: '参谋档只看只说：要动手先 game_mode(mode="teammate")',
  GAME_MODE_SPECTATOR: '观赏档只看：要动手先 game_mode(mode="teammate")',
  GAME_ACTION_REJECTED: '游戏拒绝了这条动作：按返回的原因改，别换写法硬撞同一个',
  GAME_ACTION_UNSUPPORTED: '这个游戏没有对应的白名单工具：先 game_brief/game_state，或告诉主人缺什么',
  GAME_CALL_DENIED: '原始工具不在只读/低危白名单：拿不准就用具名工具，别绕',
  GAME_RECAP_NOT_IMPLEMENTED: '还没有可复盘的事实（没连上/没事件/没动作）：先玩一会儿再复盘',
});

/** 统一错误对象（throw 用；带 code/hint/status）。 */
export function adapterError(code, error, hint = '', extra = {}) {
  const err = new Error(String(error ?? code).slice(0, 500));
  err.name = 'GameAdapterError';
  err.code = String(code || 'GAME_FAILED');
  err.hint = String(hint || ERROR_HINTS[err.code] || '').slice(0, 500);
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

/** 统一失败结果（不 throw 的路径用）。 */
export function errorResult(code, error, hint = '', extra = {}) {
  const out = {
    ok: false,
    code: String(code || 'GAME_FAILED'),
    error: String(error ?? code ?? '').slice(0, 800),
    ...(hint ? { hint: String(hint).slice(0, 500) } : {}),
  };
  if (extra && typeof extra === 'object') Object.assign(out, extra);
  return out;
}

/** 把 throw 的适配器错误转成结果；已经是结果对象就原样返回。 */
export function asResult(error, fallbackCode = 'GAME_FAILED') {
  if (error && typeof error === 'object' && error.ok === false && error.code) return error;
  const code = String(error?.code || fallbackCode);
  const hint = String(error?.hint || ERROR_HINTS[code] || '');
  const extra = {};
  if (error?.status) extra.status = error.status;
  if (error?.gameCode) extra.gameCode = error.gameCode;
  if (error?.causeCode) extra.causeCode = error.causeCode;
  return errorResult(code, error?.message ?? error, hint, extra);
}

/** 包一层：同步值/异步值都转成结果，异常不冒泡（MCP 工具永远回结构化 JSON）。 */
export async function toResult(run, fallbackCode = 'GAME_FAILED') {
  try {
    const value = await run();
    if (value && typeof value === 'object' && value.ok === false) return value;
    return value;
  } catch (error) {
    return asResult(error, fallbackCode);
  }
}

/** 档位归一；认不出返回 ''（调用方决定是否拒绝）。 */
export function normalizeGameMode(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  return GAME_MODE_ALIASES[raw] ?? '';
}

/** 动作闸：队友档放行；参谋/观赏档给出各自的 code。 */
export function modeGate(mode) {
  const normalized = normalizeGameMode(mode) || 'teammate';
  if (normalized === 'advisor') {
    return errorResult('GAME_MODE_ADVISOR', '参谋档只看只说，不能动手', ERROR_HINTS.GAME_MODE_ADVISOR);
  }
  if (normalized === 'spectator') {
    return errorResult('GAME_MODE_SPECTATOR', '观赏档只看，不能动手', ERROR_HINTS.GAME_MODE_SPECTATOR);
  }
  return { ok: true, mode: normalized };
}

/**
 * 可取消 + 超时：fn(signal) 里用这个 signal；超时/取消会 abort 并把错误码归一到 GAME_TIMEOUT/GAME_CANCELLED。
 * @template T
 * @param {(signal:AbortSignal)=>Promise<T>} fn
 * @param {{timeoutMs?:number, signal?:AbortSignal|null, hub?:{add:Function,delete:Function}|null, timeoutLabel?:string}} [options]
 * @returns {Promise<T>}
 */
export async function withAbortable(fn, { timeoutMs = 10000, signal = null, hub = null, timeoutLabel = '' } = {}) {
  const controller = new AbortController();
  let reason = '';
  if (hub && typeof hub.add === 'function') hub.add(controller);
  let timer = null;
  if (Number(timeoutMs) > 0) {
    timer = setTimeout(() => {
      reason = REASON_TIMEOUT;
      try { controller.abort(REASON_TIMEOUT); } catch {}
    }, Math.max(1, Number(timeoutMs)));
  }
  const onAbort = () => {
    reason = REASON_CANCELLED;
    try { controller.abort(REASON_CANCELLED); } catch {}
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fn(controller.signal);
  } catch (error) {
    if (reason === REASON_TIMEOUT) {
      throw adapterError('GAME_TIMEOUT', `${timeoutLabel || '游戏请求'}超时（${Math.max(1, Number(timeoutMs))}ms）`, ERROR_HINTS.GAME_TIMEOUT);
    }
    if (reason === REASON_CANCELLED || controller.signal.aborted || (signal && signal.aborted)) {
      throw adapterError('GAME_CANCELLED', `${timeoutLabel || '游戏请求'}被取消`, ERROR_HINTS.GAME_CANCELLED);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) { try { signal.removeEventListener('abort', onAbort); } catch {} }
    if (hub && typeof hub.delete === 'function') hub.delete(controller);
  }
}

/** 记录在飞请求，供 cancel()/dispose() 中断（宿主停会话、MCP 进程退出）。 */
export function createAbortHub() {
  const controllers = new Set();
  return {
    add(controller) { controllers.add(controller); },
    delete(controller) { controllers.delete(controller); },
    /** @returns {number} 被取消的请求数 */
    cancel() {
      let count = 0;
      for (const controller of [...controllers]) {
        try { controller.abort(REASON_CANCELLED); count += 1; } catch {}
      }
      controllers.clear();
      return count;
    },
    get size() { return controllers.size; },
  };
}

/** 文本截断（保留结尾省略号）。 */
export function limitText(value, max = 240) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const limit = Math.max(8, Number(max) || 240);
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** 保留换行的截断（给 guide 这类文档；limitText 会把换行压平）。 */
export function clipText(value, max = 4000) {
  const text = String(value ?? '');
  const limit = Math.max(16, Number(max) || 4000);
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** 安全 JSON 解析（失败返回 undefined，不抛）。 */
export function parseJsonSafe(text) {
  if (text && typeof text === 'object') return text;
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 只保留白名单键里的原始值（防模型塞奇怪字段/对象）。 */
export function pickSafeArgs(args, allowedKeys = null) {
  if (!isPlainObject(args)) return {};
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    if (allowedKeys && !allowedKeys.includes(key)) continue;
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) out[key] = value;
    else if (Array.isArray(value) && value.every((item) => ['string', 'number', 'boolean'].includes(typeof item))) out[key] = value;
  }
  return out;
}

/** 动作参数校验失败的统一结果。 */
export function actionArgsError(message, hint = '') {
  return errorResult('GAME_ACTION_ARGS', message, hint || '按白名单动作的参数说明重发；拿不准先看 game_brief');
}
