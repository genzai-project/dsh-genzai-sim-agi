/**
 * @file lib/game-adapters/mindustry.js
 * @role Mindustry 适配器：伴生模组（dsh-mindustry-companion v0.4.5）本机 HTTP 网关客户端，
 *       收敛成 `observe / speak / act / status`；只用协议文档里的 `/v1/*`，不模拟键鼠、不控制玩家单位。
 * @exports MINDUSTRY_DEFAULT_URL, MINDUSTRY_DEFAULT_TOKEN_FILE, MINDUSTRY_BUILD_BLOCKS,
 *          MINDUSTRY_CALL_TOOLS, MINDUSTRY_MODE_MAP, resolveMindustryToken, createMindustryAdapter
 * @depends ./common.js（仅标准库 fetch；测试注入 fetch，零外网）
 * @note 协议事实来自 `<本机路径>`（端点/动作/错误码/截图 501）。
 *       token 读取顺序：显式参数 → GENZAI_MINDUSTRY_TOKEN → COMPANION_TOKEN → 本机配置 → token 文件
 *       （默认 `<本机路径>`，可用 GENZAI_MINDUSTRY_TOKEN_FILE 覆盖；
 *       显式传 tokenFile:'' 或 useDefaultTokenFile:false 可完全关掉文件读取，测试用）。
 *       动作白名单：送资源 / 建造小结构 / 维修 / 停止；不接管（takeover）、不改模式以外的世界状态。
 * @ai 日志/错误/结果都不打印 token；`/v1/takeover`、`/v1/resume` 永不由本适配器调用（会抢主人操作）。
 */
import fs from 'node:fs';
import {
  ERROR_HINTS, actionArgsError, actionWhitelistFor, adapterError, asResult, createAbortHub, errorResult,
  isFiniteNumber, isPlainObject, limitText, modeGate, normalizeGameMode, parseJsonSafe, pickSafeArgs,
  withAbortable,
} from './common.js';

/** 伴生模组网关（仅回环）。 */
export const MINDUSTRY_DEFAULT_URL = 'http://127.0.0.1:17800';

/** token 文件默认位置（P80-S1 实读存在，32 B；不打印内容）。 */
export const MINDUSTRY_DEFAULT_TOKEN_FILE = '<本机路径>';

/** “建造小结构”允许的方块（只放生产/物流/小型防御/维修；不含核心、处理器、发射器、大型炮台）。 */
export const MINDUSTRY_BUILD_BLOCKS = Object.freeze([
  'conveyor', 'titanium-conveyor', 'armored-conveyor',
  'router', 'junction', 'sorter', 'gate', 'overflow-gate', 'underflow-gate',
  'mechanical-drill', 'pneumatic-drill', 'laser-drill', 'blast-drill',
  'copper-wall', 'copper-wall-large', 'titanium-wall', 'titanium-wall-large',
  'battery', 'battery-large', 'solar-panel', 'solar-panel-large',
  'combustion-generator', 'steam-generator', 'differential-generator',
  'graphite-press', 'silicon-smelter', 'kiln', 'mender', 'repair-point',
]);

/** `game_call` 允许的只读原始调用（名字 → 路径；不复用 takeover/resume/action）。 */
export const MINDUSTRY_CALL_TOOLS = Object.freeze([
  'health', 'state', 'brief', 'detail', 'recap', 'catalog', 'events', 'screenshot',
]);

/** DSH 档位 → 网关档位（Mindustry 用 spectate）。 */
export const MINDUSTRY_MODE_MAP = Object.freeze({ teammate: 'teammate', advisor: 'advisor', spectator: 'spectate' });

/** 动作错误码 → 统一 code（保留原 gameCode 便于排障）。 */
const GAME_ERROR_CODES = Object.freeze({
  mode_not_teammate: 'GAME_MODE_TEAMMATE_REQUIRED',
  game_not_loaded: 'GAME_NOT_RUNNING',
  screenshot_unavailable: 'GAME_SCREENSHOT_UNAVAILABLE',
  unknown_section: 'GAME_SECTION',
  game_thread_timeout: 'GAME_TIMEOUT',
  queue_full: 'GAME_ACTION_REJECTED',
  no_resources: 'GAME_ACTION_REJECTED',
  no_core: 'GAME_ACTION_REJECTED',
  companion_unavailable: 'GAME_ACTION_REJECTED',
  units_busy_by_player: 'GAME_ACTION_REJECTED',
  no_commandable_units: 'GAME_ACTION_REJECTED',
  cannot_deconstruct: 'GAME_ACTION_REJECTED',
  blueprint_failed: 'GAME_ACTION_REJECTED',
  script_running: 'GAME_ACTION_REJECTED',
});

function nonEmpty(value) {
  return String(value ?? '').trim();
}

function gameConfigOf(config) {
  const cfg = typeof config === 'function' ? (() => { try { return config() ?? {}; } catch { return {}; } })() : (config ?? {});
  const game = cfg?.subsystems?.game;
  return game && typeof game === 'object' ? game : {};
}

function readTokenFile(file) {
  return nonEmpty(fs.readFileSync(file, 'utf8'));
}

/**
 * 解析 Mindustry token（顺序：显式 → env → 配置 → token 文件）。
 * @param {{env?:object, config?:object|Function, token?:string, tokenFile?:string,
 *          useDefaultTokenFile?:boolean, readFile?:Function}} [options]
 * @returns {{ok:true, token:string, source:string}|{ok:false, code:string, error:string, hint:string}}
 */
export function resolveMindustryToken({
  env = {}, config = {}, token = '', tokenFile = '', useDefaultTokenFile = true, readFile = readTokenFile,
} = {}) {
  const direct = nonEmpty(token);
  if (direct) return { ok: true, token: direct, source: 'option' };
  const envToken = nonEmpty(env?.GENZAI_MINDUSTRY_TOKEN) || nonEmpty(env?.COMPANION_TOKEN);
  if (envToken) return { ok: true, token: envToken, source: 'env' };
  const cfg = gameConfigOf(config);
  for (const key of ['mindustryToken', 'companionToken']) {
    const value = nonEmpty(cfg?.[key]);
    if (value) return { ok: true, token: value, source: `config:subsystems.game.${key}` };
  }
  let file = nonEmpty(tokenFile);
  if (!file && useDefaultTokenFile !== false) file = nonEmpty(env?.GENZAI_MINDUSTRY_TOKEN_FILE) || MINDUSTRY_DEFAULT_TOKEN_FILE;
  if (file) {
    try {
      const content = nonEmpty(readFile(file));
      if (content) return { ok: true, token: content, source: 'file' };
      return { ok: false, code: 'GAME_MINDUSTRY_TOKEN_MISSING', error: `token 文件是空的：${file}`, hint: ERROR_HINTS.GAME_MINDUSTRY_TOKEN_MISSING };
    } catch (error) {
      return {
        ok: false,
        code: 'GAME_MINDUSTRY_TOKEN_MISSING',
        error: `token 文件读不到：${String(error?.message ?? error).slice(0, 120)}`,
        hint: ERROR_HINTS.GAME_MINDUSTRY_TOKEN_MISSING,
      };
    }
  }
  return {
    ok: false,
    code: 'GAME_MINDUSTRY_TOKEN_MISSING',
    error: '没有 Mindustry 伴生 token（GENZAI_MINDUSTRY_TOKEN / COMPANION_TOKEN 都为空，也未提供 token 文件）',
    hint: ERROR_HINTS.GAME_MINDUSTRY_TOKEN_MISSING,
  };
}

function tokenRejected() {
  return adapterError('GAME_MINDUSTRY_TOKEN_REJECTED', 'Mindustry 伴生网关拒绝了 token（401/403）', ERROR_HINTS.GAME_MINDUSTRY_TOKEN_REJECTED);
}

function mapNetworkError(error) {
  if (error?.name === 'AbortError') return error;
  const code = String(error?.code || error?.cause?.code || '');
  return adapterError('GAME_MINDUSTRY_UNAVAILABLE',
    `连不上 Mindustry 伴生网关（${code || String(error?.message ?? error).slice(0, 100)}）`,
    ERROR_HINTS.GAME_MINDUSTRY_UNAVAILABLE, { causeCode: code });
}

function mapGameError(body, { status = 0 } = {}) {
  const raw = isPlainObject(body) ? body : {};
  const gameCode = nonEmpty(raw.code);
  const message = nonEmpty(raw.message) || gameCode || `HTTP ${status}`;
  const hint = nonEmpty(raw.hint) || ERROR_HINTS[GAME_ERROR_CODES[gameCode]] || '';
  const code = GAME_ERROR_CODES[gameCode] || (status === 501 ? 'GAME_SCREENSHOT_UNAVAILABLE' : 'GAME_ACTION_REJECTED');
  return adapterError(code, message, hint, { status, gameCode });
}

function describeEvent(item) {
  if (!isPlainObject(item)) return limitText(item, 200);
  const type = nonEmpty(item.type);
  const data = isPlainObject(item.data) ? item.data : {};
  if (type === 'wave') return `第 ${data.wave ?? '?'} 波开始`;
  if (type === 'wave_soon') return `下一波 ${data.seconds ?? '?'} 秒后到（第 ${data.wave ?? '?'} 波）`;
  if (type === 'companion_say') return limitText(data.text ?? data.display_text ?? '', 200);
  if (type === 'player_say') return `主人：${limitText(data.text ?? '', 180)}`;
  if (type === 'task_done') return `任务完成：${data.task ?? ''}${data.why ? `（${data.why}）` : ''}`;
  if (type === 'enemy_near') return `附近有敌人：${data.type ?? '?'}（${data.dist_tiles ?? '?'} 格）`;
  if (type === 'core_damaged') return `核心受击：${data.hp ?? '?'}/${data.max_hp ?? '?'}`;
  if (type === 'game_over') return `本局结束：${data.winner ?? '?'}`;
  if (type === 'companion_dead') return '伴生单位阵亡（会在核心旁重生）';
  if (type === 'world_load') return `世界加载：${data.map ?? '?'}`;
  const summary = limitText(JSON.stringify(data), 160);
  return summary ? `${type || 'event'}：${summary}` : (type || 'event');
}

/**
 * 创建 Mindustry 适配器（构造不联网；token 文件按需读）。
 * @param {{
 *   config?:object|Function, env?:object, fetch?:Function, token?:string, tokenFile?:string,
 *   useDefaultTokenFile?:boolean, baseUrl?:string, mode?:string, timeoutMs?:number,
 *   pollMs?:number, now?:Function, readFile?:Function,
 * }} [options]
 */
export function createMindustryAdapter(options = {}) {
  const env = options.env && typeof options.env === 'object' ? options.env : {};
  const clock = typeof options.now === 'function' ? options.now : Date.now;
  const fetchImpl = typeof options.fetch === 'function' ? options.fetch : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const baseUrl = (nonEmpty(options.baseUrl) || nonEmpty(env?.GENZAI_MINDUSTRY_URL) || MINDUSTRY_DEFAULT_URL).replace(/\/+$/, '');
  const defaultTimeoutMs = Math.max(1000, Number(options.timeoutMs) || 12000);
  const pollMs = Math.max(100, Number(options.pollMs) || 800);
  const hub = createAbortHub();
  const state = {
    game: 'mindustry',
    kind: 'mindustry',
    fake: false,
    connected: false,
    mode: normalizeGameMode(options.mode) || 'teammate',
    world: '',
    loaded: false,
    playing: false,
    headless: null,
    lastEventId: '',
    events: [],
    said: [],
    actions: [],
    errors: [],
    lastOkAt: 0,
    disposed: false,
  };
  let tokenCache = null;

  function tokenNow() {
    if (!tokenCache) {
      tokenCache = resolveMindustryToken({
        env,
        config: options.config ?? {},
        token: options.token,
        tokenFile: options.tokenFile,
        useDefaultTokenFile: options.useDefaultTokenFile,
        readFile: options.readFile,
      });
    }
    return tokenCache;
  }

  function configuredError() {
    const info = tokenNow();
    return errorResult(info.code, info.error, info.hint, { game: 'mindustry', configured: false });
  }

  function fail(error, fallback = 'GAME_MINDUSTRY_FAILED') {
    const out = asResult(error, fallback);
    state.errors.push({ at: Number(clock()) || Date.now(), code: out.code, error: limitText(out.error, 160) });
    if (state.errors.length > 20) state.errors.splice(0, state.errors.length - 20);
    state.connected = false;
    return out;
  }

  function headers() {
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${tokenNow().token}`,
    };
  }

  async function request(method, pathName, { body = null, timeoutMs = defaultTimeoutMs, signal = null } = {}) {
    const info = tokenNow();
    if (!info.ok) throw adapterError(info.code, info.error, info.hint);
    if (!fetchImpl) throw adapterError('GAME_MINDUSTRY_UNAVAILABLE', '当前运行环境没有 fetch', ERROR_HINTS.GAME_MINDUSTRY_UNAVAILABLE);
    return withAbortable(async (abortSignal) => {
      let res;
      try {
        res = await fetchImpl(`${baseUrl}${pathName}`, {
          method,
          headers: headers(),
          ...(body !== null ? { body: JSON.stringify(body) } : {}),
          signal: abortSignal,
        });
      } catch (error) {
        throw mapNetworkError(error);
      }
      const text = await res.text();
      const data = parseJsonSafe(text);
      if (res.status === 401 || res.status === 403) throw tokenRejected();
      if (!res.ok) {
        const errorBody = isPlainObject(data) && isPlainObject(data.error) ? data.error : (isPlainObject(data) ? data : { message: limitText(text, 200) });
        throw mapGameError(errorBody, { status: res.status });
      }
      if (isPlainObject(data) && data.ok === false) throw mapGameError(isPlainObject(data.error) ? data.error : data, { status: res.status });
      state.lastOkAt = Number(clock()) || Date.now();
      state.connected = true;
      return data === undefined ? text : data;
    }, { timeoutMs, signal, hub, timeoutLabel: `Mindustry ${method} ${pathName.split('?')[0]}` });
  }

  function updateFromState(data) {
    const game = isPlainObject(data?.game) ? data.game : {};
    if (game.map?.name) state.world = String(game.map.name);
    state.loaded = game.loaded === true;
    state.playing = game.playing === true;
    state.headless = game.headless === true || game.headless === false ? game.headless : state.headless;
    if (isPlainObject(data) && data.mode) {
      const normalized = normalizeGameMode(data.mode === 'spectate' ? 'spectator' : data.mode);
      if (normalized) state.mode = normalized;
    }
  }

  async function readState() {
    const data = await request('GET', '/v1/state');
    updateFromState(data);
    return data;
  }

  function normalizeEventList(data) {
    const list = Array.isArray(data) ? data : (Array.isArray(data?.events) ? data.events : []);
    return list.slice(-50).map((item) => ({
      id: nonEmpty(item?.id),
      at: item?.ts ?? null,
      type: nonEmpty(item?.type),
      text: describeEvent(item),
    })).filter((item) => item.type || item.text);
  }

  function rememberEvents(list) {
    for (const item of list) {
      const key = item.id || `${item.at}:${item.text}`;
      if (!state.events.some((existing) => (existing.id || `${existing.at}:${existing.text}`) === key)) state.events.push(item);
    }
    if (state.events.length > 50) state.events.splice(0, state.events.length - 50);
    const last = list[list.length - 1];
    if (last?.id) state.lastEventId = String(last.id);
  }

  async function recentEvents({ since = '', limit = 10 } = {}) {
    const query = new URLSearchParams();
    const from = nonEmpty(since);
    if (from) query.set('since', from);
    query.set('limit', String(Math.max(1, Math.min(50, Number(limit) || 10))));
    const data = await request('GET', `/v1/events/recent?${query.toString()}`);
    const list = normalizeEventList(data);
    rememberEvents(list);
    return list;
  }

  async function status() {
    if (!tokenNow().ok) return configuredError();
    try {
      const health = await request('GET', '/v1/health', { timeoutMs: defaultTimeoutMs });
      let snapshot = null;
      try { snapshot = await readState(); } catch { snapshot = null; }
      const companion = isPlainObject(snapshot?.companion) ? snapshot.companion : null;
      const player = isPlainObject(snapshot?.player) ? snapshot.player : null;
      return {
        ok: true, fake: false, game: 'mindustry', label: 'Mindustry', connected: true,
        server: baseUrl,
        version: nonEmpty(health?.version),
        world: state.world || null,
        loaded: state.loaded,
        playing: state.playing,
        paused: snapshot?.game?.paused === true,
        headless: state.headless,
        mode: state.mode,
        task: nonEmpty(snapshot?.task) || nonEmpty(health?.task),
        wave: Number(snapshot?.game?.wave) || 0,
        waveInSeconds: Number(snapshot?.game?.wave_in_seconds) || 0,
        player: player ? { name: limitText(player.name, 80), team: limitText(player.team, 40) } : null,
        self: companion ? {
          id: companion.id ?? null, type: limitText(companion.type, 40), alive: companion.alive !== false,
          hp: companion.hp ?? null, maxHp: companion.max_hp ?? null,
          task: limitText(companion.task, 40), distanceToPlayerTiles: companion.distance_to_player_tiles ?? null,
        } : null,
        events: state.events.length,
        actions: state.actions.length,
        said: state.said.length,
        uptimeMs: state.lastOkAt ? Math.max(0, Number(clock()) - state.lastOkAt) : 0,
      };
    } catch (error) {
      return fail(error);
    }
  }

  async function brief() {
    if (!tokenNow().ok) return configuredError();
    try {
      const data = await request('GET', '/v1/brief?delta=1', { timeoutMs: defaultTimeoutMs });
      const text = String(data?.brief ?? data?.text ?? '').trim();
      return {
        ok: true, fake: false, game: 'mindustry', label: 'Mindustry', mode: state.mode,
        brief: text, length: Number(data?.length) || text.length, limit: Number(data?.limit) || 250,
        delta: String(data?.delta ?? '').trim(),
        summary: limitText(text, 240),
      };
    } catch (error) {
      return fail(error);
    }
  }

  async function detail(section = '') {
    if (!tokenNow().ok) return configuredError();
    const wanted = nonEmpty(section);
    try {
      if (!wanted || wanted === 'self') {
        const data = await readState();
        const companion = isPlainObject(data?.companion) ? data.companion : null;
        return {
          ok: true, fake: false, game: 'mindustry', section: 'self', self: companion,
          available: Boolean(companion),
          ...(companion ? {} : { reason: '状态里没有伴生单位（可能还没生成/已死亡）' }),
        };
      }
      if (wanted === 'players') {
        const data = await readState();
        return {
          ok: true, fake: false, game: 'mindustry', section: 'players',
          player: isPlainObject(data?.player) ? data.player : null,
          units: isPlainObject(data?.units) ? data.units : null,
        };
      }
      if (wanted === 'resources') {
        const data = await readState();
        return {
          ok: true, fake: false, game: 'mindustry', section: 'resources',
          core: isPlainObject(data?.core) ? data.core : null,
          ores: isPlainObject(data?.ores) ? data.ores : null,
          resources: Array.isArray(data?.core?.items) ? data.core.items : [],
        };
      }
      if (wanted === 'events') {
        const list = await recentEvents({ limit: 10 });
        return { ok: true, fake: false, game: 'mindustry', section: 'events', events: list };
      }
      if (wanted === 'entities') {
        const data = await request('GET', '/v1/detail?section=units');
        return { ok: true, fake: false, game: 'mindustry', section: 'entities', units: data?.units ?? null, enemies: data?.enemies ?? null };
      }
      if (wanted === 'blocks') {
        const data = await request('GET', '/v1/detail?section=buildings');
        return { ok: true, fake: false, game: 'mindustry', section: 'blocks', buildings: data?.buildings ?? null };
      }
      if (wanted === 'chat') {
        const data = await readState();
        const chat = Array.isArray(data?.chat) ? data.chat : [];
        return {
          ok: true, fake: false, game: 'mindustry', section: 'chat',
          chat: chat.slice(-8).map((item) => ({
            at: item?.ts ?? null,
            role: nonEmpty(item?.role) || 'unknown',
            text: limitText(item?.text ?? '', 200),
            priority: nonEmpty(item?.priority),
            shown: item?.shown !== false,
          })),
        };
      }
      return errorResult('GAME_SECTION', `没有这个 section：${wanted}`, '可用：self / players / resources / events / entities / blocks / chat', { game: 'mindustry' });
    } catch (error) {
      return fail(error);
    }
  }

  async function events({ since = '', limit = 10, waitMs = 0, signal = null } = {}) {
    if (!tokenNow().ok) return configuredError();
    const wait = Math.max(0, Math.min(50000, Number(waitMs) || 0));
    const started = Number(clock());
    try {
      const from = nonEmpty(since) || state.lastEventId;
      let list = await recentEvents({ since: from, limit });
      if (list.length || wait <= 0) {
        // 第一次长轮询时把“已有历史事件”当基线：只建立 lastEventId，不让旧事件冒充“刚发生”。
        if (wait > 0 && !from && list.length) {
          return { ok: true, fake: false, game: 'mindustry', events: [], count: 0, waited: true, waitedMs: Math.max(0, Number(clock()) - started), baseline: true };
        }
        return { ok: true, fake: false, game: 'mindustry', events: list, count: list.length, waited: wait > 0, waitedMs: Math.max(0, Number(clock()) - started) };
      }
      const deadline = started + wait;
      while (Number(clock()) < deadline) {
        if (signal?.aborted) {
          return errorResult('GAME_CANCELLED', 'long-poll 被取消', ERROR_HINTS.GAME_CANCELLED, { game: 'mindustry' });
        }
        const remaining = deadline - Number(clock());
        await new Promise((resolve) => setTimeout(resolve, Math.max(20, Math.min(pollMs, remaining))));
        list = await recentEvents({ since: from, limit });
        if (list.length) break;
      }
      return { ok: true, fake: false, game: 'mindustry', events: list, count: list.length, waited: true, waitedMs: Math.max(0, Number(clock()) - started) };
    } catch (error) {
      return fail(error);
    }
  }

  async function say(text) {
    if (!tokenNow().ok) return configuredError();
    const message = nonEmpty(text).slice(0, 160);
    if (!message) return errorResult('GAME_SAY_EMPTY', '要说的话是空的', '说一句短的、口语的（≤160 字）', { game: 'mindustry' });
    try {
      const data = await request('POST', '/v1/action', { body: { type: 'say', text: message, priority: 'p1' } });
      state.said.push({ at: Number(clock()) || Date.now(), text: message });
      if (state.said.length > 30) state.said.splice(0, state.said.length - 30);
      return {
        ok: true, fake: false, game: 'mindustry', said: message,
        shown: data?.shown !== false,
        suppressed: data?.suppressed === true,
        reason: nonEmpty(data?.reason) || nonEmpty(data?.suppressed_reason),
        message: nonEmpty(data?.message),
      };
    } catch (error) {
      return fail(error, 'GAME_SAY_FAILED');
    }
  }

  async function look({ note = '', frames = 1 } = {}) {
    if (!tokenNow().ok) return configuredError();
    try {
      const query = note ? `?reason=${encodeURIComponent(limitText(note, 120))}` : '';
      const data = await request('POST', `/v1/screenshot${query}`, { timeoutMs: 20000 });
      return {
        ok: true, fake: false, game: 'mindustry', available: true, frames: Math.max(1, Math.min(3, Number(frames) || 1)),
        media: { kind: 'image', path: nonEmpty(data?.path), name: nonEmpty(data?.name) },
        width: Number(data?.width) || null, height: Number(data?.height) || null,
        note: limitText(note, 200),
      };
    } catch (error) {
      if (error?.status === 501 || error?.gameCode === 'screenshot_unavailable') {
        return {
          ok: true, fake: false, game: 'mindustry', available: false,
          reason: '无头服务器没有画面（/v1/screenshot 回 501）',
          hint: '看不了画面就说看不了；用 game_brief / game_state 的字段代替',
        };
      }
      return fail(error);
    }
  }

  function validateAction(type, args) {
    const kind = nonEmpty(type).toLowerCase();
    const allowed = actionWhitelistFor('mindustry');
    if (!allowed.includes(kind)) {
      return errorResult('GAME_ACTION_REJECTED', `动作不在 Mindustry 白名单：${kind || '(空)'}`, `可用：${allowed.join(' / ')}；不控制玩家单位、不接管（takeover）`, { game: 'mindustry' });
    }
    const clean = pickSafeArgs(args);
    if (kind === 'build') {
      const block = nonEmpty(clean.block).toLowerCase();
      if (!block) return actionArgsError('build 需要 block（方块内部名）', `例如 block="conveyor"、x=124、y=44；可用小结构：${MINDUSTRY_BUILD_BLOCKS.slice(0, 8).join(' / ')}…`);
      if (!MINDUSTRY_BUILD_BLOCKS.includes(block)) {
        return actionArgsError(`不允许建造这个方块：${block}`, '只放小结构（传送带/路由器/钻机/墙/电池/太阳能板/维修点…）；核心与大型武器不放');
      }
      if (!isFiniteNumber(clean.x) || !isFiniteNumber(clean.y)) {
        return actionArgsError('build 需要有限数字格子坐标 x / y', 'Mindustry 用格坐标（1 tile = 8 像素）');
      }
      return {
        ok: true,
        body: {
          type: 'build', block, x: Number(clean.x), y: Number(clean.y),
          ...(clean.rotation !== undefined ? { rotation: Math.max(0, Math.min(3, Math.round(Number(clean.rotation)) || 0)) } : {}),
        },
      };
    }
    if (kind === 'repair') {
      const radius = Number(clean.radius);
      return { ok: true, body: { type: 'repair_buildings', ...(Number.isFinite(radius) ? { radius_tiles: Math.max(1, Math.min(20, radius)) } : {}) } };
    }
    if (kind === 'transfer') return { ok: true, body: { type: 'deposit' } };
    return { ok: true, body: { type: 'hold' } };
  }

  async function action({ type = '', args = {} } = {}) {
    if (!tokenNow().ok) return configuredError();
    const gate = modeGate(state.mode);
    if (gate.ok !== true) return { ...gate, game: 'mindustry' };
    const validated = validateAction(type, args);
    if (validated.ok !== true) return validated;
    const kind = nonEmpty(type).toLowerCase();
    try {
      const data = await request('POST', '/v1/action', { body: validated.body, timeoutMs: defaultTimeoutMs });
      const entry = { at: Number(clock()) || Date.now(), type: kind, body: validated.body };
      state.actions.push(entry);
      if (state.actions.length > 30) state.actions.splice(0, state.actions.length - 30);
      return {
        ok: true, fake: false, game: 'mindustry', accepted: true, settled: false,
        action: entry,
        result: isPlainObject(data) ? {
          type: data.type, accepted: data.accepted !== false, task: nonEmpty(data.task), message: nonEmpty(data.message),
        } : limitText(data, 200),
        note: '“已接受”不等于“做完了”：等 task_done / state 结算再发下一个',
      };
    } catch (error) {
      return fail(error, 'GAME_ACTION_FAILED');
    }
  }

  async function setMode(mode) {
    if (!tokenNow().ok) return configuredError();
    const wanted = normalizeGameMode(mode);
    if (!wanted) return errorResult('GAME_MODE', `没有这个档位：${nonEmpty(mode) || '(空)'}`, '可用：teammate / advisor / spectator', { game: 'mindustry' });
    try {
      const data = await request('POST', '/v1/mode', { body: { mode: MINDUSTRY_MODE_MAP[wanted] } });
      state.mode = normalizeGameMode(data?.mode === 'spectate' ? 'spectator' : data?.mode) || wanted;
      return { ok: true, fake: false, game: 'mindustry', mode: state.mode, aliased: data?.aliased === true };
    } catch (error) {
      return fail(error, 'GAME_MODE_FAILED');
    }
  }

  async function recap({ save = false, note = '' } = {}) {
    if (!tokenNow().ok) return configuredError();
    try {
      const data = await request('GET', '/v1/recap', { timeoutMs: defaultTimeoutMs });
      const card = isPlainObject(data?.card) ? data.card : null;
      const stats = isPlainObject(data?.stats) ? data.stats : null;
      const eventCounts = isPlainObject(data?.event_counts) ? data.event_counts : null;
      const meaningful = (value) => Boolean(value) && Object.values(value).some((item) => (
        (typeof item === 'number' && item > 0)
        || (Array.isArray(item) && item.length > 0)
        || (item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length > 0)
        || (typeof item === 'string' && item.trim() !== '')
      ));
      const cardHasFacts = Boolean(card) && (
        nonEmpty(card.summary) !== '' || nonEmpty(card.verdict_text) !== '' || Number(card.score) > 0
        || (Array.isArray(card.highlights) && card.highlights.length > 0)
      );
      const factCount = (cardHasFacts ? 1 : 0) + (meaningful(stats) ? 1 : 0) + (meaningful(eventCounts) ? 1 : 0)
        + state.events.length + state.actions.length + state.said.length;
      if (factCount === 0) {
        return errorResult('GAME_RECAP_NOT_IMPLEMENTED', '这一局还没有可复盘的事实（统计/事件/动作都为空）', ERROR_HINTS.GAME_RECAP_NOT_IMPLEMENTED, { game: 'mindustry' });
      }
      const metrics = isPlainObject(card?.metrics) ? card.metrics : {};
      const metricKeys = Object.keys(metrics).slice(0, 8);
      return {
        ok: true, fake: false, game: 'mindustry', saved: false,
        saveHint: '落盘由宿主运行时在停会话时写 data/characters/<id>/subsystems/game/；MCP 进程没有角色目录',
        recap: {
          at: new Date(Number(clock()) || Date.now()).toISOString(),
          game: 'mindustry', label: 'Mindustry', world: state.world || null, mode: state.mode,
          source: 'mindustry:/v1/recap',
          result: nonEmpty(card?.verdict_text) || nonEmpty(card?.verdict) || '本局进行中',
          score: Number.isFinite(Number(card?.score)) ? Number(card.score) : null,
          grade: nonEmpty(card?.grade),
          summary: limitText(card?.summary ?? card?.text ?? '', 300),
          did: state.actions.slice(-5).map((item) => item.type),
          highlights: (Array.isArray(card?.highlights) ? card.highlights : []).slice(0, 3).map((item) => limitText(typeof item === 'string' ? item : JSON.stringify(item), 160)),
          issues: (Array.isArray(card?.issues) ? card.issues : []).slice(0, 3).map((item) => limitText(typeof item === 'string' ? item : JSON.stringify(item), 160)),
          metrics: Object.fromEntries(metricKeys.map((key) => [key, metrics[key]])),
          eventCounts,
          facts: {
            stats: stats ? Object.keys(stats).length : 0,
            eventCounts: eventCounts ? Object.keys(eventCounts).length : 0,
            localEvents: state.events.length,
            localActions: state.actions.length,
            localSaid: state.said.length,
          },
          note: limitText(note, 300),
        },
      };
    } catch (error) {
      return fail(error, 'GAME_RECAP_FAILED');
    }
  }

  async function call({ tool = '', args = {} } = {}) {
    if (!tokenNow().ok) return configuredError();
    const name = nonEmpty(tool).toLowerCase();
    if (!MINDUSTRY_CALL_TOOLS.includes(name)) {
      return errorResult('GAME_CALL_DENIED', `不在 Mindustry 只读白名单：${name || '(空)'}`, `可用：${MINDUSTRY_CALL_TOOLS.join(' / ')}；takeover/resume/action 不给原始调用`, { game: 'mindustry' });
    }
    const safe = pickSafeArgs(args);
    try {
      if (name === 'health') return { ok: true, fake: false, game: 'mindustry', tool: name, data: await request('GET', '/v1/health') };
      if (name === 'state') {
        const data = await readState();
        return { ok: true, fake: false, game: 'mindustry', tool: name, data };
      }
      if (name === 'brief') {
        return { ok: true, fake: false, game: 'mindustry', tool: name, data: await request('GET', '/v1/brief?delta=1') };
      }
      if (name === 'detail') {
        const section = nonEmpty(safe.section) || 'all';
        return { ok: true, fake: false, game: 'mindustry', tool: name, data: await request('GET', `/v1/detail?section=${encodeURIComponent(section)}`) };
      }
      if (name === 'catalog') return { ok: true, fake: false, game: 'mindustry', tool: name, data: await request('GET', '/v1/catalog') };
      if (name === 'recap') return { ok: true, fake: false, game: 'mindustry', tool: name, data: await request('GET', '/v1/recap') };
      if (name === 'events') {
        const list = await recentEvents({ since: nonEmpty(safe.since), limit: Number(safe.limit) || 10 });
        return { ok: true, fake: false, game: 'mindustry', tool: name, events: list };
      }
      const query = nonEmpty(safe.reason) ? `?reason=${encodeURIComponent(limitText(safe.reason, 120))}` : '';
      const data = await request('GET', `/v1/screenshot${query}`, { timeoutMs: 20000 });
      return { ok: true, fake: false, game: 'mindustry', tool: name, data };
    } catch (error) {
      return fail(error);
    }
  }

  return {
    game: 'mindustry',
    kind: 'mindustry',
    fake: false,
    state,
    baseUrl,
    get tokenConfigured() { return tokenNow().ok === true; },
    get tokenSource() { const info = tokenNow(); return info.ok === true ? info.source : ''; },
    mode: state.mode,
    isAvailable() { return tokenNow().ok === true; },
    cancel() { const cancelled = hub.cancel(); return { ok: true, cancelled }; },
    dispose() {
      state.disposed = true;
      const cancelled = hub.cancel();
      return { ok: true, disposed: true, cancelled };
    },
    status, brief, detail, events, say, look, action, setMode, recap, call,
  };
}
