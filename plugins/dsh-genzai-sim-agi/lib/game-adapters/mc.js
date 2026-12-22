/**
 * @file lib/game-adapters/mc.js
 * @role Minecraft 适配器：极简 MCP Streamable HTTP 客户端（JSON-RPC over POST /mcp），
 *       把 Numen 的外接大脑工具收敛成 `observe / speak / act / status` 四个动作。
 * @exports MC_DEFAULT_URL, MC_PROTOCOL_VERSION, MC_CLIENT_INFO, MC_ACTION_TOOL_CANDIDATES,
 *          MC_READ_ONLY_TOOL_RE, MC_DENY_TOOL_RE, MC_BUILD_LIMITS,
 *          resolveNumenToken, createMcAdapter
 * @depends ./common.js（仅标准库 fetch；测试注入 fetch，零外网）
 * @note 协议事实来自 P80-S1 只读复核：`http://127.0.0.1:8765/mcp`、BRAIN token、`initialize`→`tools/list`→
 *       `tools/call`、`Mcp-Session-Id`、`call_timeout_seconds:300`、`get_events` 会挂到 ~50s。
 *       **磁盘上的 mcp_tokens.json 只有 hash，绝不读它**；token 只从 GENZAI_NUMEN_BRAIN_TOKEN /
 *       显式 token 文件 / 本机配置读，缺失就如实回 GAME_MC_TOKEN_MISSING。
 *       不启动 MC、不碰存档、不模拟键鼠；动作只走白名单（跟随/采集/送到箱子/建造小结构/停止）。
 * @ai 工具名不硬编码成“唯一答案”：先 `tools/list` 拿真实工具与 inputSchema，再按候选名/语义参数映射；
 *     真实 15 个工具名未验（S1 C5），别把猜测写成“已接通”。令牌不进日志/错误/结果。
 */
import fs from 'node:fs';
import {
  ERROR_HINTS, actionArgsError, actionWhitelistFor, adapterError, asResult, clipText, errorResult, isFiniteNumber,
  isPlainObject, limitText, modeGate, normalizeGameMode, parseJsonSafe, pickSafeArgs, withAbortable,
  createAbortHub,
} from './common.js';

/** Numen 外接大脑 MCP 端点（P80-S1 实读 mcp_server.json：host 127.0.0.1 / port 8765）。 */
export const MC_DEFAULT_URL = 'http://127.0.0.1:8765/mcp';

/** 账本实测过的 MCP 协议版本（2025-03-26）。 */
export const MC_PROTOCOL_VERSION = '2025-03-26';

/** 客户端标识（Numen 审计里能看到是谁；不带机器名/用户名）。 */
export const MC_CLIENT_INFO = Object.freeze({ name: 'genzai-game', version: '0.2.0-p80' });

/**
 * 统一动作 → Numen 工具候选名（按顺序取第一个 tools/list 里真实存在的）。
 * 名字来自账本已知 + 常见命名；**没出现的就如实 GAME_ACTION_UNSUPPORTED，不猜着调**。
 */
export const MC_ACTION_TOOL_CANDIDATES = Object.freeze({
  follow: Object.freeze(['follow_player', 'follow', 'follow_owner', 'set_follow', 'start_follow']),
  gather: Object.freeze(['gather_items', 'gather', 'collect_items', 'collect', 'mine', 'harvest']),
  transfer: Object.freeze(['store_in_chest', 'store_items', 'deposit', 'transfer', 'give_to_player', 'put_in_chest']),
  build: Object.freeze(['place_block', 'build', 'place', 'place_blocks', 'construct']),
  stop: Object.freeze(['halt', 'stop', 'stop_moving', 'idle', 'cancel_task']),
  guide: Object.freeze(['guide', 'get_guide', 'help', 'companion_guide']),
  events: Object.freeze(['get_events', 'events', 'poll_events', 'get_event', 'subscribe_events']),
  say: Object.freeze(['say', 'chat', 'send_message', 'speak', 'talk']),
  companions: Object.freeze(['list_companions', 'get_companions', 'companions', 'list_companion']),
  look: Object.freeze(['screenshot', 'take_screenshot', 'capture_screenshot', 'look', 'look_at', 'view']),
  inventory: Object.freeze(['inventory', 'get_inventory', 'items', 'get_items', 'backpack']),
  entities: Object.freeze(['get_entities', 'entities', 'list_entities', 'get_players', 'list_players', 'get_mobs', 'mobs']),
  blocks: Object.freeze(['get_blocks', 'blocks', 'scan_blocks', 'get_block', 'get_nearby_blocks', 'world']),
  chat: Object.freeze(['get_chat', 'chat', 'get_messages', 'messages', 'list_messages', 'get_log']),
});

/** `game_call` 只放的只读/低危原始工具（未匹配到就拒绝）。 */
export const MC_READ_ONLY_TOOL_RE = /^(list_companions|get_companions|companions|list_companion|get_companion|guide|get_guide|help|companion_guide|get_events|events|poll_events|get_event|status|get_status|get_state|state|inventory|get_inventory|items|get_items|backpack|look|look_at|screenshot|take_screenshot|capture_screenshot|view|get_world|world|list_players|get_players|get_position|position|blocks|get_block|entities|get_entities|memory|recall|search_memory)$/i;

/** 危险工具：即使名字像只读也一律拒绝（创建/删除同伴、Lua、改世界、发物品、开关服…）。 */
export const MC_DENY_TOOL_RE = /(create|delete|remove|spawn|kill|\bop\b|gamemode|teleport|\btp\b|set_|give|summon|lua|eval|execute|script|shutdown|stop_server|restart|reload|save_world|load_world|\bquit\b|ban|kick)/i;

/** 建造小结构的参数边界（MC 侧只放单块/少量方块，坐标必须是有限数）。 */
export const MC_BUILD_LIMITS = Object.freeze({ maxBlocks: 4, maxCoordinate: 30000000, maxRadius: 32 });

const MAX_TOOL_PAYLOAD = 6000;

function configOf(value) {
  if (typeof value === 'function') {
    try { return value() ?? {}; } catch { return {}; }
  }
  return value && typeof value === 'object' ? value : {};
}

function gameConfigOf(config) {
  const cfg = configOf(config);
  const game = cfg?.subsystems?.game;
  return game && typeof game === 'object' ? game : {};
}

function nonEmpty(value) {
  return String(value ?? '').trim();
}

function readTokenFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return nonEmpty(raw);
}

/**
 * 解析 Numen BRAIN token：显式参数 → 环境变量 → 显式 token 文件 → 本机配置。
 * **不读 mcp_tokens.json**（那里只有 hash，读不到明文也不该读）。
 * @param {{env?:object, config?:object|Function, token?:string, tokenFile?:string, readFile?:Function}} [options]
 * @returns {{ok:true, token:string, source:string}|{ok:false, code:string, error:string, hint:string}}
 */
export function resolveNumenToken({ env = {}, config = {}, token = '', tokenFile = '', readFile = readTokenFile } = {}) {
  const direct = nonEmpty(token);
  if (direct) return { ok: true, token: direct, source: 'option' };
  const fromEnv = nonEmpty(env?.GENZAI_NUMEN_BRAIN_TOKEN);
  if (fromEnv) return { ok: true, token: fromEnv, source: 'env' };
  const file = nonEmpty(tokenFile) || nonEmpty(env?.GENZAI_NUMEN_BRAIN_TOKEN_FILE);
  if (file) {
    try {
      const content = nonEmpty(readFile(file));
      if (content) return { ok: true, token: content, source: 'file' };
      return {
        ok: false,
        code: 'GAME_MC_TOKEN_MISSING',
        error: `token 文件是空的：${file}`,
        hint: ERROR_HINTS.GAME_MC_TOKEN_MISSING,
      };
    } catch (error) {
      return {
        ok: false,
        code: 'GAME_MC_TOKEN_MISSING',
        error: `token 文件读不到：${String(error?.message ?? error).slice(0, 120)}`,
        hint: ERROR_HINTS.GAME_MC_TOKEN_MISSING,
      };
    }
  }
  const cfg = gameConfigOf(config);
  for (const key of ['numenToken', 'mcToken', 'brainToken']) {
    const value = nonEmpty(cfg?.[key]);
    if (value) return { ok: true, token: value, source: `config:subsystems.game.${key}` };
  }
  return {
    ok: false,
    code: 'GAME_MC_TOKEN_MISSING',
    error: '没有 Numen BRAIN token（GENZAI_NUMEN_BRAIN_TOKEN / 配置 subsystems.game.numenToken 都为空）',
    hint: ERROR_HINTS.GAME_MC_TOKEN_MISSING,
  };
}

function tokenRejected(message) {
  return adapterError('GAME_MC_TOKEN_REJECTED', message || 'Numen 拒绝了 BRAIN token（401/403）', ERROR_HINTS.GAME_MC_TOKEN_REJECTED);
}

function mapNetworkError(error) {
  const code = String(error?.code || error?.cause?.code || '');
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ETIMEDOUT') {
    return adapterError('GAME_MC_UNAVAILABLE', `连不上 Numen MCP（${code}）`, ERROR_HINTS.GAME_MC_UNAVAILABLE, { causeCode: code });
  }
  if (error?.name === 'AbortError') return error; // withAbortable 会按 timeout/cancel 归一
  return adapterError('GAME_MC_UNAVAILABLE', `Numen MCP 请求失败：${String(error?.message ?? error).slice(0, 200)}`, ERROR_HINTS.GAME_MC_UNAVAILABLE);
}

function mapRpcError(error, fallbackCode = 'GAME_MC_FAILED') {
  const message = String(error?.message ?? error ?? '').slice(0, 300);
  const rpcCode = Number(error?.code);
  if (rpcCode === 401 || /unauthor|forbidden|token/i.test(message)) return tokenRejected(message);
  if (rpcCode === -32601 || /unknown tool|tool.*not found|method not found/i.test(message)) {
    return adapterError('GAME_CALL_UNKNOWN', message || 'Numen 没有这个工具', '先 game_call 只调只读工具；工具名以 tools/list 为准');
  }
  if (/invalid (params|arguments)|missing (required|argument)|schema|required property/i.test(message)) {
    return adapterError('GAME_CALL_ARGS', message || '工具参数不对', '参数由 tools/list 的 inputSchema 决定；缺坐标/物品就先 game_state');
  }
  return adapterError(fallbackCode, message || 'Numen MCP 报错');
}

function mapToolErrorCode(code, message) {
  const raw = String(code ?? '').trim().toUpperCase();
  if (/TOKEN|AUTH|UNAUTHOR/.test(raw) || /unauthor|token/i.test(message)) return 'GAME_MC_TOKEN_REJECTED';
  if (/MODE|TEAMMATE/.test(raw) || /mode|teammate/i.test(message)) return 'GAME_MODE_TEAMMATE_REQUIRED';
  if (/NOT_FOUND|UNKNOWN_TOOL/.test(raw)) return 'GAME_CALL_UNKNOWN';
  if (/INVALID|MISSING|ARGS|PARAMS/.test(raw)) return 'GAME_CALL_ARGS';
  if (/COMPANION/.test(raw)) return 'GAME_ACTION_REJECTED';
  return 'GAME_MC_TOOL_ERROR';
}

function contentText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content
    .filter((item) => item && item.type === 'text')
    .map((item) => String(item.text ?? ''))
    .join('\n')
    .trim();
}

function parseToolResult(result) {
  const text = contentText(result);
  const structured = result?.structuredContent ?? result?.structured_content;
  const data = structured !== undefined ? structured : parseJsonSafe(text);
  if (result?.isError || (isPlainObject(data) && data.ok === false)) {
    const errorBody = isPlainObject(data) ? data : (parseJsonSafe(text) ?? {});
    const detail = errorBody.error;
    const message = String(
      (isPlainObject(detail) ? (detail.message || detail.error) : detail) || errorBody.message || text || 'Numen 工具报错',
    ).slice(0, 300);
    const code = String((isPlainObject(detail) ? detail.code : errorBody.code) ?? '').trim();
    throw adapterError(mapToolErrorCode(code, message), message, String(errorBody.hint ?? (isPlainObject(detail) ? detail.hint : '') ?? ''));
  }
  return { data: data === undefined ? text : data, text };
}

/** tools/list 里的 inputSchema → 属性表。 */
function propsOf(tool) {
  const schema = tool?.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : {};
  const properties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) ? schema.properties : {};
  return { schema, properties };
}

function requiredOf(tool) {
  const { schema } = propsOf(tool);
  return Array.isArray(schema.required) ? schema.required.map((item) => String(item)).filter(Boolean) : [];
}

const ARG_PATTERNS = Object.freeze({
  companion: [/companion/i, /agent/i, /character/i, /^name$/i, /^id$/i],
  text: [/^text$/i, /message/i, /content/i, /^say$/i, /chat/i],
  waitMs: [/wait/i, /timeout/i, /deadline/i, /seconds/i],
  since: [/since/i, /after/i, /last_?event/i, /^from$/i],
  limit: [/^limit$/i, /^count$/i, /^max$/i, /max_?events?/i],
  x: [/^x$/i, /pos_?x/i, /x_?tile/i, /coord_?x/i],
  y: [/^y$/i, /pos_?y/i, /y_?tile/i, /coord_?y/i],
  z: [/^z$/i, /pos_?z/i, /z_?tile/i, /coord_?z/i],
  radius: [/radius/i, /range/i, /distance/i],
  block: [/block/i, /material/i],
  item: [/^item$/i, /resource/i, /^ore$/i],
  count: [/amount/i, /quantity/i, /^num/i],
  rotation: [/rotation/i, /facing/i, /direction/i],
  reason: [/reason/i],
  note: [/note/i, /comment/i],
  frames: [/frames?/i],
});

function findPropFor(properties, key) {
  if (Object.prototype.hasOwnProperty.call(properties, key)) return key;
  const patterns = ARG_PATTERNS[key];
  if (!patterns) return '';
  for (const [name] of Object.entries(properties)) {
    if (patterns.some((pattern) => pattern.test(name))) return name;
  }
  return '';
}

function timeoutUnit(propName, spec) {
  const text = `${propName} ${String(spec?.description ?? '')}`.toLowerCase();
  if (/millisecond|毫秒|\bms\b/.test(text)) return 'ms';
  if (/second|秒|\bsec\b/.test(text)) return 's';
  if (/minute|分钟/.test(text)) return 'min';
  return 'ms';
}

function coerceValue(key, propName, spec, value) {
  if (key === 'waitMs') {
    const ms = Math.max(0, Math.min(60000, Number(value) || 0));
    const unit = timeoutUnit(propName, spec);
    if (unit === 's') return Math.max(0, Math.round(ms / 1000));
    if (unit === 'min') return Math.max(0, Math.round(ms / 60000));
    return ms;
  }
  const type = String(spec?.type ?? '');
  if (type === 'number' || type === 'integer') {
    const number = Number(value);
    return Number.isFinite(number) ? (type === 'integer' ? Math.round(number) : number) : value;
  }
  if (type === 'boolean') return value === true || value === 'true';
  if (type === 'string') return String(value).slice(0, 300);
  if (type === 'array' || Array.isArray(value)) return value;
  return value;
}

/**
 * 按 tool.inputSchema 造参数：只放 schema 认的键；缺 required 就本地报错，不让 JSON-RPC 去猜。
 * @returns {{ok:true, args:object, dropped:string[]}|{ok:false, code:string, error:string, hint:string}}
 */
export function buildToolArgs(tool, provided = {}, { companion = '' } = {}) {
  const { properties } = propsOf(tool);
  const values = { ...pickSafeArgs(provided) };
  if (companion && !values.companion) values.companion = companion;
  const args = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null || value === '') continue;
    if (key === 'companion' && !companion && !Object.keys(properties).some((name) => /companion|agent|character|^name$/i.test(name))) continue;
    const prop = findPropFor(properties, key);
    if (!prop) continue;
    args[prop] = coerceValue(key, prop, properties[prop], value);
  }
  // 必填项按语义补齐（例如工具要 companion/name，我们已经有同伴 id）。
  for (const name of requiredOf(tool)) {
    if (args[name] !== undefined) continue;
    if (/companion|agent|character|^name$|^id$/i.test(name) && companion) args[name] = companion;
  }
  const missing = requiredOf(tool).filter((name) => args[name] === undefined);
  if (missing.length) {
    return {
      ok: false,
      code: 'GAME_CALL_ARGS',
      error: `工具 ${tool?.name || '?'} 缺必填参数：${missing.join(' / ')}`,
      hint: '参数按 Numen 的 inputSchema 走；缺坐标/物品时先 game_state 看局面，别硬填',
    };
  }
  const dropped = Object.keys(values).filter((key) => !findPropFor(properties, key));
  return { ok: true, args, dropped };
}

/**
 * 创建 MC 适配器（无网络副作用：构造时不连、不握手；第一次调用才连）。
 * @param {{
 *   config?:object|Function, env?:object, fetch?:Function, token?:string, tokenFile?:string,
 *   url?:string, mode?:string, companion?:string, timeoutMs?:number, eventsTimeoutMs?:number,
 *   now?:Function, readFile?:Function,
 * }} [options]
 */
export function createMcAdapter(options = {}) {
  const env = options.env && typeof options.env === 'object' ? options.env : {};
  const clock = typeof options.now === 'function' ? options.now : Date.now;
  const fetchImpl = typeof options.fetch === 'function' ? options.fetch : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const configProvider = options.config ?? {};
  const tokenInfo = resolveNumenToken({
    env,
    config: configProvider,
    token: options.token,
    tokenFile: options.tokenFile,
    readFile: options.readFile,
  });
  const url = nonEmpty(options.url) || nonEmpty(env?.GENZAI_NUMEN_URL) || nonEmpty(options.configUrl) || MC_DEFAULT_URL;
  const defaultTimeoutMs = Math.max(1000, Number(options.timeoutMs) || 15000);
  const eventsTimeoutMs = Math.max(2000, Number(options.eventsTimeoutMs) || 60000);
  const hub = createAbortHub();
  const state = {
    game: 'mc',
    kind: 'mc',
    fake: false,
    initialized: false,
    connected: false,
    sessionId: '',
    protocolVersion: '',
    serverInfo: null,
    tools: null,
    companions: null,
    companionId: nonEmpty(options.companion) || nonEmpty(env?.GENZAI_MC_COMPANION),
    mode: normalizeGameMode(options.mode) || 'teammate',
    events: [],
    said: [],
    actions: [],
    errors: [],
    lastOkAt: 0,
    lastEventAt: 0,
    nextId: 1,
    disposed: false,
  };

  function tokenNow() {
    return tokenInfo;
  }

  function configuredError() {
    return errorResult(tokenInfo.code, tokenInfo.error, tokenInfo.hint, { game: 'mc', configured: false });
  }

  function fail(error, fallback = 'GAME_MC_FAILED') {
    const out = asResult(error, fallback);
    state.errors.push({ at: Number(clock()) || Date.now(), code: out.code, error: limitText(out.error, 160) });
    if (state.errors.length > 20) state.errors.splice(0, state.errors.length - 20);
    state.connected = false;
    return out;
  }

  function headers() {
    const base = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${tokenInfo.token}`,
    };
    if (state.sessionId) base['mcp-session-id'] = state.sessionId;
    return base;
  }

  async function readRpcMessage(res, expectedId) {
    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType.includes('text/event-stream')) return readSseMessage(res, expectedId);
    if (res.status === 202 || res.status === 204) return null;
    const text = await res.text();
    if (!text.trim()) return null;
    const parsed = parseJsonSafe(text);
    if (Array.isArray(parsed)) {
      return parsed.find((item) => item && item.id === expectedId) ?? parsed.find((item) => item && (item.result !== undefined || item.error !== undefined)) ?? null;
    }
    return parsed && typeof parsed === 'object' ? parsed : null;
  }

  async function readSseMessage(res, expectedId) {
    if (!res.body || typeof res.body.getReader !== 'function') {
      const text = await res.text();
      return parseSseText(text, expectedId);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
        let index = buffer.indexOf('\n\n');
        while (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const message = parseSseFrame(frame, expectedId);
          if (message) return message;
          index = buffer.indexOf('\n\n');
        }
      }
    } finally {
      try { await reader.cancel(); } catch {}
    }
    return parseSseText(buffer, expectedId);
  }

  function parseSseFrame(frame, expectedId) {
    const dataLines = String(frame)
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (!dataLines.length) return null;
    const message = parseJsonSafe(dataLines.join('\n'));
    if (!message || typeof message !== 'object') return null;
    if (message.id === expectedId) return message;
    if (message.id === undefined && (message.result !== undefined || message.error !== undefined)) return message;
    return null;
  }

  function parseSseText(text, expectedId) {
    const frames = String(text ?? '').replace(/\r\n/g, '\n').split('\n\n');
    for (const frame of frames) {
      const message = parseSseFrame(frame, expectedId);
      if (message) return message;
    }
    return null;
  }

  async function postRpc(method, params, { id = null, notify = false, timeoutMs = defaultTimeoutMs, signal = null } = {}) {
    if (!fetchImpl) throw adapterError('GAME_MC_UNAVAILABLE', '当前运行环境没有 fetch', ERROR_HINTS.GAME_MC_UNAVAILABLE);
    const payload = notify
      ? { jsonrpc: '2.0', method, params: params ?? {} }
      : { jsonrpc: '2.0', id, method, params: params ?? {} };
    return withAbortable(async (abortSignal) => {
      let res;
      try {
        res = await fetchImpl(url, { method: 'POST', headers: headers(), body: JSON.stringify(payload), signal: abortSignal });
      } catch (error) {
        throw mapNetworkError(error);
      }
      if (res.status === 401 || res.status === 403) throw tokenRejected();
      if (res.status === 429) throw adapterError('GAME_MC_RATE_LIMITED', 'Numen 限流（429）', '等几秒再试；别连发');
      if (res.status === 404 && state.initialized && !notify) {
        throw adapterError('GAME_MC_SESSION_EXPIRED', 'Numen MCP 会话过期（404）', '会自动重新 initialize 并重试一次', { status: 404 });
      }
      if (!res.ok) {
        let text = '';
        try { text = await res.text(); } catch {}
        const parsed = parseJsonSafe(text);
        if (parsed?.error) throw mapRpcError(parsed.error);
        throw adapterError('GAME_MC_UNAVAILABLE', `Numen MCP 回 HTTP ${res.status}：${limitText(text, 160)}`, ERROR_HINTS.GAME_MC_UNAVAILABLE, { status: res.status });
      }
      const sid = res.headers?.get?.('mcp-session-id');
      if (sid) state.sessionId = String(sid);
      if (notify) {
        try { await res.text(); } catch {}
        return null;
      }
      const message = await readRpcMessage(res, id);
      if (!message) return null;
      if (message.error) throw mapRpcError(message.error, 'GAME_MC_TOOL_ERROR');
      state.lastOkAt = Number(clock()) || Date.now();
      state.connected = true;
      return message.result;
    }, { timeoutMs, signal, hub, timeoutLabel: `Numen ${method}` });
  }

  function resetSession() {
    state.initialized = false;
    state.sessionId = '';
    state.tools = null;
    state.companions = null;
  }

  async function initialize() {
    if (!tokenNow().ok) throw adapterError(tokenNow().code, tokenNow().error, tokenNow().hint);
    if (state.initialized) return;
    const id = state.nextId;
    state.nextId += 1;
    const result = await postRpc('initialize', {
      protocolVersion: MC_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { ...MC_CLIENT_INFO },
    }, { id });
    state.initialized = true;
    state.connected = true;
    state.protocolVersion = String(result?.protocolVersion ?? MC_PROTOCOL_VERSION);
    state.serverInfo = isPlainObject(result?.serverInfo) ? result.serverInfo : null;
    try {
      await postRpc('notifications/initialized', {}, { notify: true, timeoutMs: 5000 });
    } catch {
      // 通知失败不影响后续 tools/list（有些实现不回 202）。
    }
    await loadTools();
  }

  async function loadTools() {
    if (Array.isArray(state.tools)) return state.tools;
    const id = state.nextId;
    state.nextId += 1;
    const result = await postRpc('tools/list', {}, { id });
    const list = Array.isArray(result?.tools) ? result.tools : [];
    state.tools = list
      .map((tool) => ({
        name: nonEmpty(tool?.name),
        description: limitText(tool?.description ?? '', 200),
        inputSchema: tool?.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : {},
      }))
      .filter((tool) => tool.name);
    return state.tools;
  }

  async function rpcWithSession(method, params, options2 = {}) {
    await initialize();
    const id = state.nextId;
    state.nextId += 1;
    try {
      return await postRpc(method, params, { ...options2, id });
    } catch (error) {
      if (error?.code === 'GAME_MC_SESSION_EXPIRED' && options2.retried !== true) {
        resetSession();
        await initialize();
        const retryId = state.nextId;
        state.nextId += 1;
        return postRpc(method, params, { ...options2, id: retryId, retried: true });
      }
      throw error;
    }
  }

  function toolNamed(candidates) {
    if (!Array.isArray(state.tools)) return null;
    for (const candidate of candidates) {
      const hit = state.tools.find((tool) => tool.name === candidate);
      if (hit) return hit;
    }
    for (const candidate of candidates) {
      const hit = state.tools.find((tool) => tool.name.toLowerCase() === candidate.toLowerCase());
      if (hit) return hit;
    }
    return null;
  }

  async function callTool(toolOrName, provided = {}, options2 = {}) {
    const tool = typeof toolOrName === 'string'
      ? (state.tools ?? []).find((item) => item.name === toolOrName)
      : toolOrName;
    if (!tool) throw adapterError('GAME_CALL_UNKNOWN', `Numen 没有这个工具：${typeof toolOrName === 'string' ? toolOrName : '?'}`, '工具名以 tools/list 为准');
    const built = buildToolArgs(tool, provided, { companion: state.companionId });
    if (built.ok !== true) throw adapterError(built.code, built.error, built.hint);
    const result = await rpcWithSession('tools/call', { name: tool.name, arguments: built.args }, {
      timeoutMs: options2.timeoutMs ?? defaultTimeoutMs,
      signal: options2.signal ?? null,
    });
    return parseToolResult(result);
  }

  function normalizeCompanions(data) {
    const list = Array.isArray(data)
      ? data
      : (Array.isArray(data?.companions) ? data.companions : (Array.isArray(data?.items) ? data.items : (data?.companion ? [data.companion] : [])));
    return list.slice(0, 20).map((item) => {
      if (typeof item === 'string') return { name: limitText(item, 80), id: '' };
      if (!isPlainObject(item)) return null;
      const name = nonEmpty(item.name) || nonEmpty(item.id) || nonEmpty(item.companion);
      return {
        name: limitText(name, 80),
        id: limitText(nonEmpty(item.id), 80),
        type: limitText(nonEmpty(item.type) || nonEmpty(item.kind), 40),
        state: limitText(nonEmpty(item.state) || nonEmpty(item.task), 40),
        online: item.online !== false,
      };
    }).filter(Boolean);
  }

  async function companionsNow({ refresh = false } = {}) {
    if (!refresh && Array.isArray(state.companions)) return state.companions;
    const tool = toolNamed(MC_ACTION_TOOL_CANDIDATES.companions);
    if (!tool) {
      state.companions = [];
      return state.companions;
    }
    const call = await callTool(tool, {}, { timeoutMs: defaultTimeoutMs });
    state.companions = normalizeCompanions(call.data);
    if (!state.companionId) {
      state.companionId = state.companions[0]?.name || state.companions[0]?.id || '';
    }
    return state.companions;
  }

  function normalizeEvents(data) {
    const list = Array.isArray(data)
      ? data
      : (Array.isArray(data?.events) ? data.events : (Array.isArray(data?.items) ? data.items : []));
    return list.slice(-50).map((item) => {
      if (typeof item === 'string') return { id: '', at: null, type: 'event', text: limitText(item, 300) };
      if (!isPlainObject(item)) return null;
      return {
        id: nonEmpty(item.id ?? item.seq ?? item.event_id),
        at: item.ts ?? item.at ?? item.time ?? item.created_at ?? null,
        type: limitText(nonEmpty(item.type) || nonEmpty(item.kind) || nonEmpty(item.event), 40),
        text: limitText(item.text ?? item.message ?? item.summary ?? item.detail ?? '', 300),
      };
    }).filter(Boolean);
  }

  function rememberEvents(events) {
    for (const event of events) {
      const key = event.id || `${event.at}:${event.text}`;
      const exists = state.events.some((item) => (item.id || `${item.at}:${item.text}`) === key);
      if (!exists) state.events.push(event);
    }
    if (state.events.length > 50) state.events.splice(0, state.events.length - 50);
    const last = state.events[state.events.length - 1];
    if (last) state.lastEventAt = Number(last.at) || state.lastEventAt;
  }

  function toolNames() {
    return Array.isArray(state.tools) ? state.tools.map((tool) => tool.name) : [];
  }

  async function status() {
    if (!tokenNow().ok) return configuredError();
    try {
      await initialize();
      const companions = await companionsNow();
      return {
        ok: true, fake: false, game: 'mc', label: 'Minecraft', connected: state.connected,
        server: url, mode: state.mode, world: null,
        companions, companion: state.companionId, tools: toolNames(),
        protocolVersion: state.protocolVersion,
        events: state.events.length, actions: state.actions.length, said: state.said.length,
        uptimeMs: state.lastOkAt ? Math.max(0, Number(clock()) - state.lastOkAt) : 0,
        note: '世界/坐标/背包等细节由 game_brief / game_state / game_call 按 Numen 工具返回；不在这里编造',
      };
    } catch (error) {
      return fail(error);
    }
  }

  async function brief() {
    if (!tokenNow().ok) return configuredError();
    try {
      await initialize();
      await companionsNow();
      const tool = toolNamed(MC_ACTION_TOOL_CANDIDATES.guide);
      if (!tool) {
        return errorResult('GAME_BRIEF_UNSUPPORTED', 'Numen 没有 guide 类工具，拿不到行动指南', '先 game_status 看 tools；退用 game_state / game_events', { fake: false, game: 'mc', tools: toolNames() });
      }
      const call = await callTool(tool, { companion: state.companionId }, { timeoutMs: 30000 });
      const guide = typeof call.data === 'string'
        ? call.data
        : String(call.data?.guide ?? call.data?.text ?? call.data?.content ?? call.text ?? '');
      return {
        ok: true, fake: false, game: 'mc', label: 'Minecraft', mode: state.mode,
        companion: state.companionId, tool: tool.name,
        guide: clipText(guide, 4000), guideLength: guide.length, truncated: guide.length > 4000,
        summary: limitText(guide, 240),
        players: (state.companions ?? []).map((item) => item.name).filter(Boolean),
      };
    } catch (error) {
      return fail(error);
    }
  }

  async function detail(section = '') {
    if (!tokenNow().ok) return configuredError();
    const wanted = nonEmpty(section);
    try {
      await initialize();
      if (!wanted || wanted === 'self') {
        await companionsNow();
        const self = (state.companions ?? []).find((item) => item.name === state.companionId) ?? (state.companions ?? [])[0] ?? null;
        return {
          ok: true, fake: false, game: 'mc', section: 'self',
          self, available: Boolean(self),
          ...(self ? {} : { reason: 'Numen 还没返回同伴（list_companions 为空或没有这个工具）' }),
        };
      }
      if (wanted === 'players') {
        const players = await companionsNow();
        return { ok: true, fake: false, game: 'mc', section: 'players', players, count: players.length };
      }
      if (wanted === 'resources') {
        const tool = toolNamed(MC_ACTION_TOOL_CANDIDATES.inventory);
        if (!tool) {
          return {
            ok: true, fake: false, game: 'mc', section: 'resources', available: false,
            reason: 'Numen 没有背包/资源类工具（tools/list 未见）', tools: toolNames(),
          };
        }
        const call = await callTool(tool, { companion: state.companionId }, { timeoutMs: defaultTimeoutMs });
        return { ok: true, fake: false, game: 'mc', section: 'resources', available: true, tool: tool.name, resources: capPayload(call.data) };
      }
      if (wanted === 'events') {
        const result = await events({ limit: 10 });
        if (result.ok !== true) return result;
        return { ok: true, fake: false, game: 'mc', section: 'events', events: result.events };
      }
      if (wanted === 'entities' || wanted === 'blocks' || wanted === 'chat') {
        const tool = toolNamed(MC_ACTION_TOOL_CANDIDATES[wanted] ?? []);
        if (!tool) {
          return {
            ok: true, fake: false, game: 'mc', section: wanted, available: false,
            reason: `Numen 没有 ${wanted} 类只读工具（tools/list 未见）`,
            ...(wanted === 'blocks' ? { hint: '方块查询要坐标：用 game_call(tool="…", args={x,y,z,radius})' } : {}),
            tools: toolNames(),
          };
        }
        try {
          const call = await callTool(tool, { companion: state.companionId }, { timeoutMs: defaultTimeoutMs });
          return { ok: true, fake: false, game: 'mc', section: wanted, available: true, tool: tool.name, data: capPayload(call.data) };
        } catch (error) {
          return {
            ok: true, fake: false, game: 'mc', section: wanted, available: false,
            reason: String(error?.message ?? error).slice(0, 200),
            ...(wanted === 'blocks' ? { hint: '方块查询要坐标：用 game_call(tool="…", args={x,y,z,radius})' } : {}),
          };
        }
      }
      return errorResult('GAME_SECTION', `没有这个 section：${wanted}`, '可用：self / players / resources / events / entities / blocks / chat', { game: 'mc' });
    } catch (error) {
      return fail(error);
    }
  }

  async function events({ since = '', limit = 10, waitMs = 0 } = {}) {
    if (!tokenNow().ok) return configuredError();
    const wait = Math.max(0, Math.min(50000, Number(waitMs) || 0));
    const started = Number(clock());
    try {
      await initialize();
      const tool = toolNamed(MC_ACTION_TOOL_CANDIDATES.events);
      if (!tool) {
        return errorResult('GAME_EVENTS_UNSUPPORTED', 'Numen 没有事件类工具（get_events 未在 tools/list）', '先 game_status 看 tools；退用 game_look/game_call 的只读工具', { game: 'mc', tools: toolNames() });
      }
      const { properties } = propsOf(tool);
      const hasWaitProp = Object.keys(properties).some((name) => /wait|timeout|seconds/i.test(name));
      const provided = { since, limit };
      if (hasWaitProp) provided.waitMs = wait;
      const call = await callTool(tool, provided, { timeoutMs: Math.max(500, eventsTimeoutMs) + wait });
      const list = normalizeEvents(call.data);
      rememberEvents(list);
      return {
        ok: true, fake: false, game: 'mc', events: list, count: list.length,
        waited: wait > 0, waitedMs: Math.max(0, Number(clock()) - started), tool: tool.name,
      };
    } catch (error) {
      return fail(error);
    }
  }

  async function say(text) {
    if (!tokenNow().ok) return configuredError();
    const message = nonEmpty(text).slice(0, 400);
    if (!message) return errorResult('GAME_SAY_EMPTY', '要说的话是空的', '说一句短的、口语的', { game: 'mc' });
    try {
      await initialize();
      await companionsNow();
      const tool = toolNamed(MC_ACTION_TOOL_CANDIDATES.say);
      if (!tool) return errorResult('GAME_SAY_UNSUPPORTED', 'Numen 没有聊天/说话类工具', '先 game_status 看 tools', { game: 'mc', tools: toolNames() });
      const call = await callTool(tool, { text: message, companion: state.companionId }, { timeoutMs: defaultTimeoutMs });
      state.said.push({ at: Number(clock()) || Date.now(), text: message });
      if (state.said.length > 30) state.said.splice(0, state.said.length - 30);
      return { ok: true, fake: false, game: 'mc', said: message, tool: tool.name, echo: capPayload(call.data) };
    } catch (error) {
      return fail(error);
    }
  }

  async function look({ note = '', frames = 1 } = {}) {
    if (!tokenNow().ok) return configuredError();
    try {
      await initialize();
      const tool = toolNamed(MC_ACTION_TOOL_CANDIDATES.look);
      if (!tool) {
        return {
          ok: true, fake: false, game: 'mc', available: false,
          reason: 'Numen 没有截图/看点类工具（MCP 未开放或无头）',
          hint: '没有画面就如实说没有；用 game_state/game_events 代替',
        };
      }
      const call = await callTool(tool, { reason: note, note, frames: Math.max(1, Math.min(4, Number(frames) || 1)) }, { timeoutMs: 20000 });
      const data = call.data;
      const path = nonEmpty(isPlainObject(data) ? (data.path ?? data.file ?? data.imagePath ?? data.image_path ?? data.screenshot?.path ?? '') : '');
      const inline = Boolean(isPlainObject(data) && (data.base64 || data.image || data.data));
      if (!path && !inline) {
        return { ok: true, fake: false, game: 'mc', available: false, reason: 'Numen 工具回了，但没有给图片路径', tool: tool.name };
      }
      return {
        ok: true, fake: false, game: 'mc', available: true, tool: tool.name,
        media: path ? { kind: 'image', path } : null,
        inline,
        ...(inline ? { note: '工具返回了内联图像；MCP 不回传大图，只报有图' } : {}),
      };
    } catch (error) {
      return fail(error);
    }
  }

  function validateAction(type, args) {
    const kind = nonEmpty(type).toLowerCase();
    const allowed = actionWhitelistFor('mc');
    if (!allowed.includes(kind)) {
      return errorResult('GAME_ACTION_REJECTED', `动作不在 MC 白名单：${kind || '(空)'}`, `可用：${allowed.join(' / ')}；不操控玩家本体、不 PvP、不破坏主人建筑`, { game: 'mc' });
    }
    const clean = pickSafeArgs(args);
    if (kind === 'build') {
      const block = nonEmpty(clean.block).slice(0, 64);
      if (!block) return actionArgsError('build 需要 block（方块 id）', '例如 block="oak_planks"、x=10、y=64、z=-3');
      if (!isFiniteNumber(clean.x) || !isFiniteNumber(clean.y) || !isFiniteNumber(clean.z)) {
        return actionArgsError('build 需要有限数字坐标 x / y / z', '坐标用世界坐标数字；不要用字符串或省略');
      }
      return {
        ok: true,
        args: {
          block,
          x: clampCoord(clean.x), y: clampCoord(clean.y), z: clampCoord(clean.z),
          ...(clean.rotation !== undefined ? { rotation: Math.round(Number(clean.rotation)) || 0 } : {}),
        },
      };
    }
    if (kind === 'follow') {
      const radius = Number(clean.radius);
      return { ok: true, args: { ...(Number.isFinite(radius) ? { radius: Math.max(1, Math.min(MC_BUILD_LIMITS.maxRadius, radius)) } : {}) } };
    }
    if (kind === 'gather') {
      return { ok: true, args: { ...(nonEmpty(clean.item) ? { item: nonEmpty(clean.item).slice(0, 64) } : {}) } };
    }
    if (kind === 'transfer') {
      const count = Number(clean.count);
      return {
        ok: true,
        args: {
          ...(nonEmpty(clean.item) ? { item: nonEmpty(clean.item).slice(0, 64) } : {}),
          ...(Number.isFinite(count) ? { count: Math.max(1, Math.min(9999, Math.round(count))) } : {}),
          ...(['x', 'y', 'z'].every((key) => isFiniteNumber(clean[key])) ? { x: clean.x, y: clean.y, z: clean.z } : {}),
        },
      };
    }
    return { ok: true, args: {} };
  }

  async function action({ type = '', args = {} } = {}) {
    if (!tokenNow().ok) return configuredError();
    const gate = modeGate(state.mode);
    if (gate.ok !== true) return { ...gate, game: 'mc' };
    const validated = validateAction(type, args);
    if (validated.ok !== true) return validated;
    const kind = nonEmpty(type).toLowerCase();
    try {
      await initialize();
      await companionsNow();
      const tool = toolNamed(MC_ACTION_TOOL_CANDIDATES[kind] ?? []);
      if (!tool) {
        return errorResult('GAME_ACTION_UNSUPPORTED',
          `Numen 没有 ${kind} 对应的白名单工具（候选：${(MC_ACTION_TOOL_CANDIDATES[kind] ?? []).join(' / ')}）`,
          '先 game_status 看 tools/list；缺工具就如实告诉主人，不要换成危险工具硬做',
          { game: 'mc', tools: toolNames() });
      }
      const call = await callTool(tool, { ...validated.args, companion: state.companionId }, { timeoutMs: defaultTimeoutMs });
      const entry = { at: Number(clock()) || Date.now(), type: kind, tool: tool.name, args: validated.args };
      state.actions.push(entry);
      if (state.actions.length > 30) state.actions.splice(0, state.actions.length - 30);
      return {
        ok: true, fake: false, game: 'mc', accepted: true, settled: false,
        action: entry, tool: tool.name, result: capPayload(call.data),
        note: '“已接受”不等于“做完了”：等 get_events 的 task_done/相应事件再发下一个',
      };
    } catch (error) {
      return fail(error);
    }
  }

  async function setMode(mode) {
    const wanted = normalizeGameMode(mode);
    if (!wanted) return errorResult('GAME_MODE', `没有这个档位：${nonEmpty(mode) || '(空)'}`, '可用：teammate / advisor / spectator', { game: 'mc' });
    state.mode = wanted;
    return { ok: true, fake: false, game: 'mc', mode: wanted, local: true };
  }

  async function recap({ save = false, note = '' } = {}) {
    if (!tokenNow().ok) return configuredError();
    try {
      await initialize();
      // 复盘要事实：先抓一次最近事件（不等）；失败不伪造“已复盘”。
      if (!state.events.length) {
        const tool = toolNamed(MC_ACTION_TOOL_CANDIDATES.events);
        if (tool) {
          try {
            const call = await callTool(tool, { limit: 10 }, { timeoutMs: defaultTimeoutMs });
            rememberEvents(normalizeEvents(call.data));
          } catch {
            // 事件抓不到就只用手头事实；没有事实时下面如实拒绝。
          }
        }
      }
      const actions = state.actions.slice(-5);
      const said = state.said.slice(-3);
      const events = state.events.slice(-5);
      const facts = {
        events: state.events.length,
        actions: state.actions.length,
        said: state.said.length,
        companions: (state.companions ?? []).length,
      };
      // “连上但什么都没发生”不算可复盘的事实（同伴列表只是连接态）。
      if (!facts.events && !facts.actions && !facts.said) {
        return errorResult('GAME_RECAP_NOT_IMPLEMENTED', '这一局还没有可复盘的事实（没事件/没动作/没说话）', ERROR_HINTS.GAME_RECAP_NOT_IMPLEMENTED, { game: 'mc' });
      }
      const firstAt = Number(events[0]?.at) || 0;
      return {
        ok: true, fake: false, game: 'mc', saved: false, saveHint: '落盘由宿主运行时在停会话时写 data/characters/<id>/subsystems/game/；MCP 进程没有角色目录',
        recap: {
          at: new Date(Number(clock()) || Date.now()).toISOString(),
          game: 'mc', label: 'Minecraft', world: null, mode: state.mode,
          source: 'mc:events+actions',
          result: '进行中',
          durationMs: firstAt ? Math.max(0, Number(clock()) - firstAt) : 0,
          companion: state.companionId,
          did: actions.map((item) => item.type),
          highlights: events.map((item) => item.text).filter(Boolean).slice(-3),
          issues: state.errors.slice(-2).map((item) => item.error).filter(Boolean),
          said: said.map((item) => limitText(item.text, 80)),
          facts,
          note: limitText(note, 300),
        },
      };
    } catch (error) {
      return fail(error, 'GAME_RECAP_FAILED');
    }
  }

  async function call({ tool = '', args = {} } = {}) {
    if (!tokenNow().ok) return configuredError();
    const name = nonEmpty(tool);
    if (!name) return errorResult('GAME_CALL_UNKNOWN', 'game_call 需要 tool 名', '先用 game_status 看 tools/list');
    if (MC_DENY_TOOL_RE.test(name)) {
      return errorResult('GAME_CALL_DENIED', `拒绝危险原始工具：${name}`, '原始工具只放只读/低危；创建/删除同伴、Lua、改世界一律不给', { game: 'mc' });
    }
    if (!MC_READ_ONLY_TOOL_RE.test(name)) {
      return errorResult('GAME_CALL_DENIED', `不在只读白名单：${name}`, '优先用具名工具（game_brief/state/events/look/action）；game_call 只放只读查询', { game: 'mc' });
    }
    try {
      await initialize();
      const found = (state.tools ?? []).find((item) => item.name === name) || (state.tools ?? []).find((item) => item.name.toLowerCase() === name.toLowerCase());
      if (!found) return errorResult('GAME_CALL_UNKNOWN', `Numen 没有这个工具：${name}`, `可用：${toolNames().join(' / ') || '（tools/list 为空）'}`, { game: 'mc' });
      const callOut = await callTool(found, pickSafeArgs(args), { timeoutMs: defaultTimeoutMs });
      const data = capPayload(callOut.data);
      return { ok: true, fake: false, game: 'mc', tool: found.name, data, truncated: Boolean(data && data.truncated) };
    } catch (error) {
      return fail(error);
    }
  }

  function capPayload(data) {
    if (data === undefined || data === null) return data;
    if (typeof data === 'string') {
      return data.length > MAX_TOOL_PAYLOAD
        ? { text: clipText(data, MAX_TOOL_PAYLOAD), truncated: true, length: data.length }
        : data;
    }
    const text = JSON.stringify(data);
    if (text && text.length > MAX_TOOL_PAYLOAD) {
      return { data: clipText(text, MAX_TOOL_PAYLOAD), truncated: true, length: text.length };
    }
    return data;
  }

  return {
    game: 'mc',
    kind: 'mc',
    fake: false,
    state,
    url,
    tokenConfigured: tokenInfo.ok === true,
    tokenSource: tokenInfo.ok === true ? tokenInfo.source : '',
    mode: state.mode,
    isAvailable() { return tokenNow().ok === true; },
    cancel() { const cancelled = hub.cancel(); return { ok: true, cancelled }; },
    dispose() {
      state.disposed = true;
      const cancelled = hub.cancel();
      resetSession();
      return { ok: true, disposed: true, cancelled };
    },
    status, brief, detail, events, say, look, action, setMode, recap, call,
    toolNames,
    buildToolArgs: (tool, provided) => buildToolArgs(tool, provided, { companion: state.companionId }),
  };
}

function clampCoord(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(-MC_BUILD_LIMITS.maxCoordinate, Math.min(MC_BUILD_LIMITS.maxCoordinate, number));
}
