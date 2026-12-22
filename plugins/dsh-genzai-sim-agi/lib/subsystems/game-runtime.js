/**
 * @file lib/subsystems/game-runtime.js
 * @role 游戏子系统（第七面）运行时：探活 / 起停 / 切换 / 归档 / 适配器入库 / 事实复盘（P80-S7）。
 * @exports GAME_SESSION_PREFIX, GAME_DEFAULT_PORTS, GAME_RECAP_SUBDIR, GAME_RECAP_MEMORY_HINT, gameSessionId,
 *          probeGamePorts, detectGames, createGameRuntime, mountGameReconcile
 * @depends node:net（只读探活）、node:fs/node:path（复盘落盘）、../game-adapters/、
 *          ../../../../src/subsystems/{config,registry,state}.js
 * @note 真实适配器在 `lib/game-adapters/`（MC=Numen MCP、Mindustry=伴生模组网关；构造不连网）。
 *       本模块不启动游戏进程、不在 status 里暴露 token、不模拟键鼠；`GENZAI_GAME_FAKE=1` 时走内存假服务。
 *       复盘只用适配器返回的事实（事件/动作/聊天/战报）生成，不调用 LLM；没有事实就如实
 *       `GAME_RECAP_NOT_IMPLEMENTED`（路由 501）。落盘只写摘要/计数/高光/问题，不写原始事件流。
 *       会话复用 src/subsystems/sessions.js 的 createSubsystemSessionManager（ensureSession/prompt/cancel/archive），
 *       不另写一套会话管理。
 * @ai 接线由 lead 在 lib/index.js + lib/subsystems/supervisor/game.js 里完成（见 _work/P80/s7/WIRING.md）；
 *     同一个游戏一个常驻会话（genzai-game-<角色>-<gameId>），同一时间只活跃一个；enabled=false 一律不启。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { GAME_IDS } from '../../../../src/subsystems/catalog.js';
import { subsystemsConfig } from '../../../../src/subsystems/config.js';
import { subsystemWorkspacePath, sessionKeyFor, formatSessionTitle } from '../../../../src/subsystems/registry.js';
import { readSubsystemState, patchSubsystemState, appendSubsystemAudit } from '../../../../src/subsystems/state.js';
import { createGameAdapter } from '../game-adapters/index.js';

/** DSH 会话 id 前缀（页面/诊断按它找会话）。 */
export const GAME_SESSION_PREFIX = 'genzai-game';

/** 只读探活的默认端口（MC=Numen 8765、Mindustry 伴生 17800）；可被 config/env 覆盖。 */
export const GAME_DEFAULT_PORTS = Object.freeze({ mc: 8765, mindustry: 17800 });

export const GAME_MODES = Object.freeze(['teammate', 'advisor', 'spectator']);

/** 复盘文件名/历史目录（相对角色目录；与计划 S7 §6 一致）。 */
export const GAME_RECAP_SUBDIR = Object.freeze(['subsystems', 'game']);

/** 给游戏会话的 kickoff / 复盘记忆提示（不调用 LLM，只是把事实交给会话自己写）。 */
export const GAME_RECAP_MEMORY_HINT = '把这局复盘写进长期记忆（home_memory_deep）：只存摘要/分数/高光/问题，不存原始事件流。';

/** 角色 id → 会话 id 片段（与 paint 的同款清洗；空角色回落到 `default`）。 */
function sessionSlug(characterId) {
  const slug = String(characterId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  return slug || 'default';
}

/**
 * 游戏会话 id：`genzai-game-<角色>-<gameId>[:<epoch>]`。
 * 同一游戏默认一直复用同一个会话（常驻）；换段/重开才带 epoch。
 */
export function gameSessionId(characterId, gameId, epoch = '') {
  const id = String(gameId ?? '').trim().toLowerCase();
  if (!GAME_IDS.includes(id)) return '';
  const base = `${GAME_SESSION_PREFIX}-${sessionSlug(characterId)}-${id}`;
  const tag = String(epoch ?? '').trim();
  return tag ? `${base}-${tag}` : base;
}

/**
 * 只读端口探活（TCP connect，不做任何协议握手；**不启动**服务）。
 * @param {{host?:string, ports?:object, timeoutMs?:number, connect?:Function}} [options]
 * @returns {Promise<Record<string, {port:number, listening:boolean, error:string}>>}
 */
export async function probeGamePorts({ host = '127.0.0.1', ports = GAME_DEFAULT_PORTS, timeoutMs = 400, connect = null } = {}) {
  const target = String(host ?? '127.0.0.1').trim() || '127.0.0.1';
  const map = ports && typeof ports === 'object' ? ports : GAME_DEFAULT_PORTS;
  const out = {};
  const jobs = Object.entries(map).map(([gameId, port]) => new Promise((resolve) => {
    const number = Number(port) || 0;
    if (!number) {
      out[gameId] = { port: 0, listening: false, error: '端口未配置' };
      resolve();
      return;
    }
    if (typeof connect === 'function') {
      Promise.resolve(connect({ host: target, port: number, timeoutMs }))
        .then((listening) => { out[gameId] = { port: number, listening: listening === true, error: '' }; })
        .catch((error) => { out[gameId] = { port: number, listening: false, error: String(error?.message ?? error).slice(0, 120) }; })
        .finally(resolve);
      return;
    }
    let done = false;
    const finish = (listening, error = '') => {
      if (done) return;
      done = true;
      out[gameId] = { port: number, listening, error: String(error).slice(0, 120) };
      resolve();
    };
    const socket = net.connect({ host: target, port: number });
    const timer = setTimeout(() => { try { socket.destroy(); } catch {} finish(false, 'timeout'); }, Math.max(50, Number(timeoutMs) || 400));
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); finish(true); });
    socket.once('error', (error) => { clearTimeout(timer); finish(false, error?.code || 'error'); });
  }));
  await Promise.all(jobs);
  return out;
}

/**
 * 探活 + 配置过滤（纯读取；不启动任何东西）。
 * @param {{config?:object, env?:object, fake?:boolean, probe?:Function, ports?:object}} [options]
 * @returns {Promise<{ok:true, fake:boolean, games:Record<string,{id,label,port,listening,allowed,detected,reason}>}>}
 */
export async function detectGames({ config = {}, env = process.env, fake = false, probe = null, ports = null } = {}) {
  const cfg = subsystemsConfig(config).game;
  const useFake = fake === true || String(env?.GENZAI_GAME_FAKE ?? '').trim() === '1';
  const targets = ports && typeof ports === 'object' ? ports : GAME_DEFAULT_PORTS;
  const probeImpl = typeof probe === 'function' ? probe : null;
  const probed = probeImpl
    ? await probeImpl({ ports: targets, fake: useFake, env })
    : (useFake
      ? { mc: { port: targets.mc, listening: true, error: '' }, mindustry: { port: targets.mindustry, listening: false, error: 'fake: 未开' } }
      : await probeGamePorts({ ports: targets }));
  const games = {};
  for (const gameId of GAME_IDS) {
    const item = probed?.[gameId] ?? { port: Number(targets[gameId]) || 0, listening: false, error: '未探活' };
    const allowed = cfg.allowedGames.includes(gameId);
    games[gameId] = {
      id: gameId,
      label: gameId === 'mc' ? 'Minecraft' : 'Mindustry',
      port: Number(item.port) || 0,
      listening: item.listening === true,
      allowed,
      detected: allowed && item.listening === true,
      reason: allowed
        ? (item.listening === true ? '' : `端口 ${Number(item.port) || 0} 没有监听（游戏/模组没开）`)
        : '主人没在 allowedGames 里打开这个游戏',
    };
  }
  return { ok: true, fake: useFake, games };
}

/**
 * 运行时实例（内存态 + 注入依赖；不自己起定时器）。
 * @param {{
 *   getConfig?:Function, sessions?:object, character?:object|Function, characterDir?:string,
 *   pluginLog?:Function, probe?:Function, env?:object, now?:Function, fake?:boolean,
 *   projectRoot?:string, mode?:string, recap?:Function, workspacePath?:string,
 * }} [deps]
 */
export function createGameRuntime(deps = {}) {
  const {
    getConfig = () => ({}),
    sessions = null,
    character = null,
    characterDir = '',
    pluginLog = () => {},
    probe = null,
    env = process.env,
    now = Date.now,
    projectRoot = '',
    recap = null,
    createAdapter = null,
    // 真实适配器默认不在这里“偷偷”建：由宿主注入 createAdapter（见 _work/P80/s7/WIRING.md）。
    // 理由：构造虽无网络，但任何一次 brief/recap 都会连本机游戏；测试/无游戏的机器不该被隐式连。
    // GENZAI_GAME_FAKE=1 时自动用内存假服务（零网络），方便离线演练。
    kickoffOnStart = false,
    workspacePath = '',
  } = deps;
  const fakeEnv = String(env?.GENZAI_GAME_FAKE ?? '').trim() === '1';
  const runtime = {
    activeGame: '',
    sessionId: '',
    mode: String(deps.mode ?? '') || 'teammate',
    startedAt: 0,
    lastActiveAt: 0,
    lastError: '',
    lastDetect: null,
    lastDetectAt: 0,
    lastRecapAt: 0,
    fake: deps.fake === undefined ? fakeEnv : deps.fake === true,
    /** 当前会话绑定的游戏适配器（真实 MC/Mindustry 或 fake）；不放 token。 */
    adapter: null,
    /** 当前游戏会话的摘要（停会话后清空）。 */
    session: null,
    lastBrief: null,
    kickoffAt: 0,
    games: Object.fromEntries(GAME_IDS.map((id) => [id, { id, listening: false, detected: false, reason: '', port: GAME_DEFAULT_PORTS[id] || 0, sessionId: '', startedAt: 0 }])),
  };

  function cfgNow() {
    try { return subsystemsConfig(getConfig()).game; } catch { return subsystemsConfig({}).game; }
  }
  function characterNow() {
    try {
      const value = typeof character === 'function' ? character() : character;
      return value && typeof value === 'object' ? value : null;
    } catch { return null; }
  }
  function chDirNow() {
    const current = characterNow();
    return String(characterDir || current?.dir || '').trim();
  }
  function workspaceNow() {
    return String(workspacePath || '').trim() || subsystemWorkspacePath(projectRoot, 'game');
  }
  function enabledNow() {
    return cfgNow().enabled === true;
  }

  function status() {
    const cfg = cfgNow();
    const current = characterNow();
    const startedAt = Number(runtime.startedAt) || 0;
    return {
      ok: true,
      enabled: enabledNow(),
      fake: runtime.fake,
      activeGame: runtime.activeGame,
      sessionId: runtime.sessionId,
      sessionKey: runtime.activeGame ? sessionKeyFor('game', runtime.activeGame) : sessionKeyFor('game'),
      mode: runtime.mode,
      character: current ? { id: String(current.id ?? ''), name: String(current.name ?? '') } : null,
      startedAt,
      uptimeMs: startedAt ? Math.max(0, now() - startedAt) : 0,
      idleMs: runtime.lastActiveAt ? Math.max(0, now() - runtime.lastActiveAt) : 0,
      limits: {
        maxSessionMinutes: cfg.maxSessionMinutes,
        idleStopMinutes: cfg.idleStopMinutes,
        autoStartOnDetect: cfg.autoStartOnDetect,
        recapOnClose: cfg.recapOnClose,
      },
      allowedGames: [...cfg.allowedGames],
      activePriority: [...cfg.activePriority],
      games: GAME_IDS.map((id) => ({ ...runtime.games[id] })),
      // 适配器只报类型/连接态；不报 token、不报本机路径。
      adapter: runtime.adapter ? {
        game: runtime.adapter.game,
        kind: runtime.adapter.kind,
        fake: runtime.adapter.fake === true,
        connected: runtime.adapter.state?.connected === true,
      } : null,
      session: runtime.session ? {
        game: runtime.session.game,
        sessionId: runtime.session.sessionId,
        preset: runtime.session.preset,
        startedAt: runtime.session.startedAt,
        adapterKind: runtime.session.adapter?.kind || '',
      } : null,
      lastBrief: runtime.lastBrief,
      lastDetectAt: runtime.lastDetectAt,
      lastRecapAt: runtime.lastRecapAt,
      error: runtime.lastError,
    };
  }

  async function detect(options = {}) {
    const result = await detectGames({
      config: getConfig(), env, fake: runtime.fake, probe, ports: options.ports ?? null,
    });
    runtime.lastDetect = result;
    runtime.lastDetectAt = now();
    for (const gameId of GAME_IDS) {
      const item = result.games[gameId];
      const slot = runtime.games[gameId];
      slot.port = item.port;
      slot.listening = item.listening;
      slot.detected = item.detected;
      slot.reason = item.reason;
    }
    return { ok: true, fake: result.fake, at: runtime.lastDetectAt, games: GAME_IDS.map((id) => ({ ...runtime.games[id] })) };
  }

  async function stopSession({ reason = 'stopped', gameId = '', cancel = true, recap: wantRecap = null } = {}) {
    const target = String(gameId || runtime.activeGame || '').trim();
    const sessionId = String(runtime.sessionId || '').trim();
    const sessionSnapshot = runtime.session && runtime.session.game === target
      ? { ...runtime.session }
      : (target ? { game: target, sessionId, preset: '', startedAt: runtime.startedAt, mode: runtime.mode, adapter: runtime.adapter } : null);
    let archived = false;
    let cancelled = false;
    if (target && GAME_IDS.includes(target)) {
      const slot = runtime.games[target];
      if (sessionId && sessions) {
        // 先停会话（取消在跑的一轮），再归档；复盘放在归档之后、用适配器里的事实。
        if (cancel && typeof sessions.cancel === 'function') {
          try { const r = await sessions.cancel(sessionId); cancelled = r?.ok !== false; } catch {}
        }
        if (typeof sessions.archive === 'function') {
          try { const r = await sessions.archive(sessionId); archived = r?.ok !== false; } catch {}
        }
      }
      slot.sessionId = '';
      slot.startedAt = 0;
      slot.adapter = null;
    }
    if (target && runtime.activeGame === target) {
      runtime.activeGame = '';
      runtime.sessionId = '';
      runtime.startedAt = 0;
      runtime.lastActiveAt = 0;
    }
    if (runtime.session && (!target || runtime.session.game === target)) runtime.session = null;
    const chDir = chDirNow();
    if (chDir && target) {
      try {
        patchSubsystemState(chDir, characterNow()?.id ?? '', (state) => {
          state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
          // 只清“刚停的这个会话”的槽；切游戏时新会话会随即写回自己的 id。
          if (!sessionId || state.sessions.game === sessionId) delete state.sessions.game;
          return state;
        });
      } catch {}
      try {
        appendSubsystemAudit(chDir, { action: 'game-stop', by: 'supervisor', game: target, sessionId, reason, archived });
      } catch {}
    }
    // 复盘：默认用适配器的事实生成（不调 LLM）；没有事实就如实 GAME_RECAP_NOT_IMPLEMENTED。
    let recapResult = { ok: true, skipped: true, reason: 'not-requested' };
    const cfg = cfgNow();
    if (cfg.recapOnClose === true && wantRecap !== false) {
      recapResult = await recapNow({
        game: target,
        reason,
        sessionId,
        save: true,
        character: characterNow(),
        adapter: sessionSnapshot?.adapter ?? runtime.adapter,
        session: sessionSnapshot,
      });
    } else {
      recapResult = { ok: true, skipped: true, reason: cfg.recapOnClose === true ? 'not-requested' : 'recapOnClose=false' };
    }
    // 适配器只属于这一局：复盘之后再 dispose（中断在飞的长轮询）。
    const closingAdapter = sessionSnapshot?.adapter ?? runtime.adapter;
    if (closingAdapter && typeof closingAdapter.dispose === 'function') {
      try { closingAdapter.dispose(); } catch {}
    }
    if (!runtime.activeGame) runtime.adapter = null;
    if (target) pluginLog(`[game] 停止 ${target}（${reason}）session=${sessionId || '（无）'} archived=${archived}`);
    return { ok: true, game: target, sessionId, cancelled, archived, recap: recapResult };
  }

  /**
   * 启动（或复用）某个游戏的常驻会话。
   * 同一时间只活跃一个：换游戏前先停旧（取消 + 归档），保留摘要由 S7 的 recap 负责。
   */
  async function startSession(gameId, options = {}) {
    const target = String(gameId ?? '').trim().toLowerCase();
    const cfg = cfgNow();
    if (!GAME_IDS.includes(target)) {
      return { ok: false, code: 'GAME_UNKNOWN', error: `未知游戏：${gameId || '(空)'}`, hint: `只支持 ${GAME_IDS.join(' / ')}` };
    }
    if (!cfg.allowedGames.includes(target)) {
      return { ok: false, code: 'GAME_NOT_ALLOWED', error: `主人没在 allowedGames 里打开 ${target}`, hint: '在游戏页/参数中心打开这个游戏' };
    }
    // enabled=false 一律不启动（与 subsystemStartDecision 同源；这里再兜一层，避免绕过闸）。
    if (cfg.enabled !== true) {
      return { ok: false, code: 'GAME_DISABLED', error: '游戏子系统没打开（subsystems.game.enabled=false）', hint: '先在游戏页打开总开关；关闭时不会启动任何游戏/会话' };
    }
    if (!sessions || typeof sessions.ensureSession !== 'function') {
      return { ok: false, code: 'GAME_NO_SESSIONS', error: '宿主没有注入会话管理器', hint: 'lead 在 lib/index.js 里接 createGameRuntime({ sessions })' };
    }
    const current = characterNow();
    if (!current?.id) {
      return { ok: false, code: 'GAME_NO_CHARACTER', error: '还没有当前角色，不能起游戏会话', hint: '先生成/选择角色' };
    }
    if (runtime.activeGame && runtime.activeGame !== target) {
      await stopSession({ gameId: runtime.activeGame, reason: 'switch' });
    }
    const stateNow = (() => {
      try { return readSubsystemState(chDirNow(), current.id); } catch { return null; }
    })();
    const epoch = String(stateNow?.gameSessionEpoch || '');
    let sessionId = String(options.sessionId || '').trim() || gameSessionId(current.id, target, options.fresh === true ? Date.now().toString(36) : epoch);
    const inherited = String(stateNow?.sessions?.game || '') === sessionId;
    const preset = String(options.preset || cfg.presetByGame?.[target] || cfg.preset || '').trim();
    const created = await sessions.ensureSession({
      sessionId,
      workspacePath: workspaceNow(),
      title: 'GENZAI-游戏',
      sessionTitle: formatSessionTitle(`${current.name ?? '角色'} · 游戏（${target}）`, now()),
      preset,
      inherited,
    });
    if (!created?.ok) {
      runtime.lastError = String(created?.error || '游戏会话创建失败').slice(0, 300);
      return { ok: false, code: created?.code || 'GAME_SESSION', error: runtime.lastError };
    }
    sessionId = String(created.sessionId || sessionId);
    runtime.activeGame = target;
    runtime.sessionId = sessionId;
    runtime.startedAt = now();
    runtime.lastActiveAt = now();
    runtime.lastError = '';
    runtime.mode = GAME_MODES.includes(String(options.mode ?? '')) ? String(options.mode) : (GAME_MODES.includes(runtime.mode) ? runtime.mode : 'teammate');
    runtime.games[target].sessionId = sessionId;
    runtime.games[target].startedAt = runtime.startedAt;
    // 把这一局的游戏适配器实例放进会话（真实 MC/Mindustry 或 fake）；构造零副作用、不连网。
    const adapter = buildAdapter(target);
    runtime.adapter = adapter;
    runtime.session = {
      game: target, sessionId, preset, startedAt: runtime.startedAt, mode: runtime.mode, adapter,
    };
    runtime.games[target].adapter = adapter
      ? { game: adapter.game, kind: adapter.kind, fake: adapter.fake === true }
      : null;
    runtime.lastBrief = null;
    try {
      patchSubsystemState(chDirNow(), current.id, (state) => {
        state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
        state.sessions.game = sessionId;
        state.gameSessionEpoch = epoch;
        state.gameActive = target;
        return state;
      });
    } catch {}
    try {
      appendSubsystemAudit(chDirNow(), { action: 'game-start', by: options.by || 'supervisor', game: target, sessionId, preset });
    } catch {}
    pluginLog(`[game] 启动 ${target}：session=${sessionId} preset=${preset || '（默认）'}`);
    // 首条 kickoff（guide 摘要 / brief）交给会话自己决定要不要接；失败不挡启动、不假成功。
    if (adapter && (options.kickoff === true || kickoffOnStart === true)) scheduleKickoff(target, sessionId);
    return {
      ok: true, game: target, sessionId, preset, created: created.created === true, inherited, mode: runtime.mode,
      adapter: adapter ? { game: adapter.game, kind: adapter.kind, fake: adapter.fake === true } : null,
    };
  }

  /** 切换游戏：先停旧（归档 + 可选复盘），再起新。 */
  async function switchTo(gameId, options = {}) {
    const target = String(gameId ?? '').trim().toLowerCase();
    if (!GAME_IDS.includes(target)) {
      return { ok: false, code: 'GAME_UNKNOWN', error: `未知游戏：${gameId || '(空)'}` };
    }
    if (runtime.activeGame === target) {
      return { ok: true, game: target, sessionId: runtime.sessionId, unchanged: true };
    }
    const previous = runtime.activeGame;
    const stopped = previous ? await stopSession({ gameId: previous, reason: 'switch' }) : null;
    const started = await startSession(target, { ...options, by: options.by || 'owner' });
    return { ...started, previousGame: previous, previous: stopped };
  }

  /** 主人/宿主需要的“带摘要的停”：S6 只回现状，摘要由 S7 的 recap 填。 */
  async function stop(options = {}) {
    if (!runtime.activeGame && !runtime.sessionId) return { ok: true, stopped: false, reason: 'not-running' };
    return stopSession({ reason: options.reason || 'requested', ...options });
  }

  /**
   * 节拍（由 supervisor 的 reconcile/tick 调用；不自己起定时器）：
   * - enabled=false → 停（取消 + 归档）；
   * - 空闲超 idleStopMinutes / 单局超 maxSessionMinutes → 停；
   * - autoStartOnDetect && 没在跑 && 恰好有一个游戏被探到 → 起它（只在 enabled=true 时）。
   */
  async function tick(options = {}) {
    const cfg = cfgNow();
    if (cfg.enabled !== true) {
      if (runtime.activeGame || runtime.sessionId) return { ok: true, action: 'stop', reason: 'disabled', result: await stopSession({ reason: 'disabled' }) };
      return { ok: true, action: 'none', reason: 'disabled' };
    }
    if (runtime.activeGame) {
      const uptime = runtime.startedAt ? now() - runtime.startedAt : 0;
      const idle = runtime.lastActiveAt ? now() - runtime.lastActiveAt : uptime;
      if (cfg.maxSessionMinutes > 0 && uptime > cfg.maxSessionMinutes * 60000) {
        return { ok: true, action: 'stop', reason: 'max-session', result: await stopSession({ reason: 'max-session' }) };
      }
      if (cfg.idleStopMinutes > 0 && idle > cfg.idleStopMinutes * 60000) {
        return { ok: true, action: 'stop', reason: 'idle', result: await stopSession({ reason: 'idle' }) };
      }
      return { ok: true, action: 'none', reason: 'running' };
    }
    const detected = options.detected || (await detect());
    const candidates = GAME_IDS.filter((id) => detected.games?.find?.((item) => item.id === id)?.detected === true);
    if (cfg.autoStartOnDetect === true && candidates.length === 1) {
      const result = await startSession(candidates[0], { by: 'detect' });
      return { ok: result.ok !== false, action: 'start', game: candidates[0], result };
    }
    return { ok: true, action: 'none', reason: candidates.length > 1 ? 'multiple-detected' : 'not-detected' };
  }

  /** 记一次“有活动”（事件/说话/动作都算，用来算空闲）。 */
  function touch(at = now()) {
    runtime.lastActiveAt = Number(at) || now();
    return runtime.lastActiveAt;
  }

  /** 懒建适配器：测试/宿主可注入 createAdapter；默认用 lib/game-adapters 的工厂（构造不连网）。 */
  function buildAdapter(gameId) {
    try {
      const payload = {
        game: gameId,
        fake: runtime.fake,
        env,
        mode: runtime.mode,
        config: typeof getConfig === 'function' ? getConfig() : {},
        now,
      };
      if (typeof createAdapter === 'function') return createAdapter(payload) ?? null;
      // 真机适配器必须由宿主注入（WIRING）；只有 fake 模式允许自动建（零网络）。
      if (runtime.fake === true) return createGameAdapter({ ...payload, fake: true });
      return null;
    } catch (error) {
      runtime.lastError = `适配器创建失败：${String(error?.message ?? error).slice(0, 160)}`;
      pluginLog(`[game] ${runtime.lastError}`);
      return null;
    }
  }

  /** 首条 kickoff：把 guide 摘要 / brief 交给这一局的会话（失败只记日志，不挡启动）。 */
  async function kickoff({ game = '', sessionId = '', reason = 'start' } = {}) {
    const target = String(game || runtime.activeGame || '').trim();
    const targetSession = String(sessionId || runtime.sessionId || '').trim();
    if (target !== runtime.activeGame || targetSession !== runtime.sessionId) {
      return { ok: false, code: 'GAME_SESSION_CHANGED', error: 'kickoff 过时（会话已切换/停止），跳过' };
    }
    const adapter = runtime.adapter;
    if (!target || !adapter) return { ok: false, code: 'GAME_NO_ADAPTER', error: '没有适配器，跳过 kickoff' };
    if (!targetSession || !sessions || typeof sessions.prompt !== 'function') {
      return { ok: false, code: 'GAME_NO_SESSION', error: '没有可用的游戏会话，跳过 kickoff' };
    }
    try {
      const brief = await adapter.brief();
      if (!brief || brief.ok === false) {
        runtime.lastError = String(brief?.error || '简报不可用').slice(0, 200);
        return { ok: false, code: brief?.code || 'GAME_BRIEF_FAILED', error: runtime.lastError };
      }
      const summary = String(
        brief.summary || brief.brief || brief.objective || (Array.isArray(brief.hints) ? brief.hints[0] : '') || '',
      ).trim().slice(0, 500);
      if (!summary) return { ok: false, code: 'GAME_BRIEF_EMPTY', error: '简报为空，跳过 kickoff' };
      const text = [
        `【游戏简报·${target === 'mindustry' ? 'Mindustry' : 'Minecraft'}】${summary}`,
        '先看 game_status / game_brief；只做队友/参谋/观赏该做的事，不代打、不操控主人本体。',
        '有事件就 game_events（≤50 秒），没有就如实说没有。',
      ].join('\n');
      await sessions.prompt(targetSession, text, { mode: 'queue' });
      runtime.lastBrief = { at: now(), game: target, summary, reason };
      runtime.kickoffAt = now();
      pluginLog(`[game] kickoff 已发给 ${targetSession}（${summary.length} 字摘要）`);
      return { ok: true, game: target, sessionId: targetSession, summary };
    } catch (error) {
      runtime.lastError = `kickoff 失败：${String(error?.message ?? error).slice(0, 160)}`;
      pluginLog(`[game] ${runtime.lastError}`);
      return { ok: false, code: error?.code || 'GAME_KICKOFF_FAILED', error: runtime.lastError };
    }
  }

  /** 不挡 startSession：后台跑，失败只记日志（会话已起，主人能看见状态）。 */
  function scheduleKickoff(game, sessionId) {
    Promise.resolve()
      .then(() => kickoff({ game, sessionId, reason: 'start' }))
      .catch((error) => {
        runtime.lastError = `kickoff 失败：${String(error?.message ?? error).slice(0, 160)}`;
      });
  }

  function recapDir() {
    const dir = chDirNow();
    if (!dir) return '';
    return path.join(dir, ...GAME_RECAP_SUBDIR);
  }

  function recapStamp(date) {
    const d = date instanceof Date ? date : new Date(Number(date) || Date.now());
    const pad = (value) => String(value).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  }

  /** 落盘只写摘要/计数/高光/问题，不写原始事件流。 */
  function writeRecapFile(payload) {
    const dir = recapDir();
    if (!dir) return { ok: false, code: 'GAME_NO_CHARACTER_DIR', error: '没有角色目录，复盘没落盘' };
    try {
      fs.mkdirSync(dir, { recursive: true });
      const base = `recap-${recapStamp(payload.atMs || now())}`;
      let file = path.join(dir, `${base}.json`);
      let index = 2;
      while (fs.existsSync(file)) {
        file = path.join(dir, `${base}-${index}.json`);
        index += 1;
        if (index > 99) break;
      }
      fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      const historyFile = path.join(dir, 'history.jsonl');
      const historyLine = {
        at: payload.at,
        game: payload.game,
        label: payload.label,
        sessionId: payload.sessionId,
        result: payload.recap?.result ?? '',
        score: payload.recap?.score ?? null,
        durationMs: payload.durationMs,
        highlights: Array.isArray(payload.recap?.highlights) ? payload.recap.highlights.slice(0, 3) : [],
        issues: Array.isArray(payload.recap?.issues) ? payload.recap.issues.slice(0, 3) : [],
        facts: payload.recap?.facts ?? null,
      };
      fs.appendFileSync(historyFile, `${JSON.stringify(historyLine)}\n`, 'utf8');
      return { ok: true, file, historyFile };
    } catch (error) {
      return { ok: false, code: 'GAME_RECAP_WRITE', error: String(error?.message ?? error).slice(0, 200) };
    }
  }

  /**
   * 默认复盘：只用适配器返回的**事实**（事件/动作/聊天/游戏战报），不调用 LLM、不编造。
   * 没有事实 / 适配器不可用 → GAME_RECAP_NOT_IMPLEMENTED（路由回 501）。
   */
  async function defaultRecap(options = {}) {
    const target = String(options.game || runtime.activeGame || runtime.session?.game || '').trim();
    const adapter = options.adapter || runtime.adapter;
    const session = options.session || runtime.session;
    const note = String(options.note ?? '').slice(0, 300);
    const startedAt = Number(session?.startedAt || runtime.startedAt || 0);
    if (!adapter || typeof adapter.recap !== 'function') {
      return {
        ok: false,
        code: 'GAME_RECAP_NOT_IMPLEMENTED',
        error: '这一局没有游戏适配器，拿不到事实，不能复盘',
        hint: '先在游戏页启动会话并进游戏；没有事实就不编复盘',
      };
    }
    let facts = null;
    try {
      facts = await adapter.recap({ save: false, note });
    } catch (error) {
      facts = { ok: false, code: error?.code || 'GAME_RECAP_FAILED', error: String(error?.message ?? error).slice(0, 200) };
    }
    if (!facts || facts.ok === false || !facts.recap) {
      const cause = facts?.code || 'GAME_RECAP_FAILED';
      return {
        ok: false,
        code: 'GAME_RECAP_NOT_IMPLEMENTED',
        error: `这一局没有可复盘的事实（${facts?.error || '适配器不可用'}）`,
        hint: '先玩一会儿（有事件/动作/聊天）再复盘；不编造',
        cause,
      };
    }
    const card = facts.recap;
    const atMs = Number(now()) || Date.now();
    const payload = {
      version: 1,
      at: new Date(atMs).toISOString(),
      atMs,
      game: target,
      label: card.label || '',
      characterId: String(characterNow()?.id ?? ''),
      sessionId: String(options.sessionId || session?.sessionId || runtime.sessionId || ''),
      preset: String(session?.preset || ''),
      mode: String(card.mode || runtime.mode || ''),
      reason: String(options.reason || 'requested'),
      durationMs: Number(card.durationMs) || (startedAt ? Math.max(0, atMs - startedAt) : 0),
      recap: card,
      memoryHint: GAME_RECAP_MEMORY_HINT,
    };
    const shouldSave = options.save !== false;
    let saved = false;
    let file = '';
    let writeError = '';
    if (shouldSave) {
      const written = writeRecapFile(payload);
      saved = written.ok === true;
      file = written.ok ? written.file : '';
      writeError = written.ok ? '' : written.error;
      if (!written.ok) pluginLog(`[game] 复盘没落盘：${written.error}`);
    }
    return {
      ok: true,
      game: target,
      saved,
      path: file,
      ...(writeError ? { writeError } : {}),
      recap: card,
      memoryHint: GAME_RECAP_MEMORY_HINT,
      source: card.source || '',
    };
  }

  /**
   * 复盘入口：注入 `recap` 时用注入的（兼容旧测试/宿主），否则用适配器事实生成。
   */
  async function recapNow(options = {}) {
    try {
      const payload = { ...options, game: options.game || runtime.activeGame, character: characterNow() };
      const result = typeof recap === 'function' ? await recap(payload) : await defaultRecap(payload);
      if (result?.ok !== false) runtime.lastRecapAt = now();
      return result;
    } catch (error) {
      return { ok: false, code: 'GAME_RECAP_FAILED', error: String(error?.message ?? error).slice(0, 200) };
    }
  }

  return {
    runtime, status, detect, startSession, stopSession, switchTo, stop, tick, touch,
    recap: recapNow, kickoff, defaultRecap, cfgNow,
  };
}

/**
 * supervisor 挂钩用的 reconciler：把运行时挂到既有 supervisor 的节拍上（lead 在 supervisor/game.js 里调用）。
 * 只做“每拍调用一次 tick”，不建定时器、不抢别的子系统。
 * @param {{gameRuntime?:object, pluginLog?:Function}} ctx
 */
export function mountGameReconcile(ctx = {}) {
  const { gameRuntime = null, pluginLog = () => {} } = ctx;
  if (!gameRuntime || typeof gameRuntime.tick !== 'function') {
    pluginLog('[game] 没有注入 gameRuntime，跳过游戏节拍');
    return { ok: false, code: 'GAME_RUNTIME_MISSING' };
  }
  return {
    ok: true,
    async reconcile() {
      try { return await gameRuntime.tick(); } catch (error) {
        pluginLog(`[game] 节拍失败：${String(error?.message ?? error).slice(0, 200)}`);
        return { ok: false, code: 'GAME_TICK', error: String(error?.message ?? error).slice(0, 200) };
      }
    },
  };
}
