/**
 * @file lib/routes/game.js
 * @role P80-S6 游戏页 API（主人控制面）：/api/game 状态 / 探活 / 起停 / 切换 / 设置 / 复盘。
 * @exports createGameHandler, GAME_ROUTE_ACTIONS
 * @note 挂在既有 DSH 鉴权的 API 前缀下（回环 + 同源 + DSH connection 鉴权由 register.js 的 route 包装负责）。
 *       本 handler 再挡一层：带角色/渠道令牌的请求（x-agent-token 等）只能做**只读**（GET 状态、detect、recap 列表）；
 *       start/stop/switch/settings 一律 403 GAME_OWNER_ONLY（起停与改配置只认主人控制台）。
 *       只写 config.json 的 subsystems.game；不启动任何游戏/服务、不写 data/（运行态在 game-runtime 内存里）。
 *       错误一律带 code/error/hint，人话优先。
 */
import { isOwnerRequest } from '../capabilities/routes.js';
import { subsystemsConfig, GAME_IDS } from '../../../../src/subsystems/config.js';

/** 这个 handler 认的动作（页面按钮用；未知动作 400 并列出可用值）。 */
export const GAME_ROUTE_ACTIONS = Object.freeze(['detect', 'start', 'stop', 'switch', 'settings', 'recap']);

/** 只读动作：带角色/渠道令牌也可以（主循环的 home_game 会用到 detect/status）。 */
const READ_ONLY_ACTIONS = Object.freeze(['detect', 'recap-list']);

/** 需要主人身份的动作（改配置 / 起停 / 切换 / 写复盘）。 */
const OWNER_ONLY_ACTIONS = Object.freeze(['start', 'stop', 'switch', 'settings', 'recap']);

function parseBody(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw || '{}')); } catch { return null; }
}

function fail(json, res, status, code, error, hint) {
  json(res, status, {
    ok: false, code, error: String(error || code).slice(0, 300),
    ...(hint ? { hint: String(hint).slice(0, 300) } : {}),
  });
}

/** 运行时没接（lead 还没在 lib/index.js 注入）时的统一人话。 */
function notWired(json, res) {
  fail(json, res, 503, 'GAME_NOT_WIRED',
    '游戏运行时还没接到宿主（现在只有骨架）',
    '在 lib/index.js 里装配 createGameRuntime 并注册本路由后可用；接线步骤见工作区外的 _work 里对应阶段的 WIRING.md');
}

function gameBlock(config) {
  return config?.subsystems?.game && typeof config.subsystems.game === 'object' ? config.subsystems.game : {};
}

function normalizeGameId(value) {
  const id = String(value ?? '').trim().toLowerCase();
  return GAME_IDS.includes(id) ? id : '';
}

/**
 * @param {{
 *   json:Function, readBody:Function, readQqConfig?:Function, saveQqConfig?:Function,
 *   gameRuntime?:object|null, apiPrefix?:string, pluginLog?:Function, fileStamp?:Function, isStale?:Function,
 * }} deps
 */
export function createGameHandler(deps = {}) {
  const {
    json, readBody, readQqConfig = null, saveQqConfig = null,
    gameRuntime = null, pluginLog = () => {}, trusted = false,
  } = deps;
  if (typeof json !== 'function') throw new Error('createGameHandler: 缺少 json');
  if (typeof readBody !== 'function') throw new Error('createGameHandler: 缺少 readBody');

  function runtimeStatus() {
    if (!gameRuntime || typeof gameRuntime.status !== 'function') {
      return { available: false, code: 'GAME_NOT_WIRED', error: '游戏运行时还没接到宿主' };
    }
    try { return { available: true, ...gameRuntime.status() }; } catch (error) {
      return { available: false, code: 'GAME_STATUS', error: String(error?.message ?? error).slice(0, 200) };
    }
  }

  function settingsView() {
    const config = readQqConfig?.().config ?? {};
    const cfg = subsystemsConfig(config).game;
    return {
      enabled: cfg.enabled === true,
      autoStartOnDetect: cfg.autoStartOnDetect === true,
      activePriority: [...cfg.activePriority],
      allowedGames: [...cfg.allowedGames],
      maxSessionMinutes: cfg.maxSessionMinutes,
      idleStopMinutes: cfg.idleStopMinutes,
      recapOnClose: cfg.recapOnClose === true,
      preset: cfg.preset,
      presetByGame: { ...cfg.presetByGame },
      model: cfg.model,
      effort: cfg.effort,
    };
  }

  async function getView(res) {
    const status = runtimeStatus();
    json(res, 200, {
      ok: true,
      ...status,
      // 页面（S9）读 body.status；同时保留扁平字段给简单消费者。
      status,
      settings: settingsView(),
      defaults: { allowedGames: [...GAME_IDS] },
      actions: [...GAME_ROUTE_ACTIONS],
      // 手机端不加入口（计划 §2.1）：这里只给电脑控制台用。
      phone: { entry: false },
    });
  }

  async function saveSettings(body, res) {
    if (typeof readQqConfig !== 'function' || typeof saveQqConfig !== 'function') {
      fail(json, res, 503, 'GAME_NO_CONFIG', '宿主没有接配置读写', '重启 DSH 后再试');
      return;
    }
    const incoming = body?.settings && typeof body.settings === 'object' ? body.settings : body;
    const cfg = subsystemsConfig(readQqConfig().config ?? {}).game;
    const next = { ...cfg };
    if (incoming?.enabled !== undefined) next.enabled = incoming.enabled === true;
    if (incoming?.autoStartOnDetect !== undefined) next.autoStartOnDetect = incoming.autoStartOnDetect === true;
    if (incoming?.recapOnClose !== undefined) next.recapOnClose = incoming.recapOnClose === true;
    if (incoming?.allowedGames !== undefined) next.allowedGames = incoming.allowedGames;
    if (incoming?.activePriority !== undefined) next.activePriority = incoming.activePriority;
    if (incoming?.maxSessionMinutes !== undefined) next.maxSessionMinutes = incoming.maxSessionMinutes;
    if (incoming?.idleStopMinutes !== undefined) next.idleStopMinutes = incoming.idleStopMinutes;
    // 归一化交给 config.js 的 normalizeSubsystemsConfig（范围/枚举/非法值一律回落默认）。
    const normalized = subsystemsConfig({ subsystems: { game: next } }).game;
    const saved = saveQqConfig({ subsystems: { game: normalized } });
    if (saved?.conflict) {
      fail(json, res, 409, 'CONFIG_STALE', '配置已被别处修改', '点「重新读取」后再改');
      return;
    }
    pluginLog(`[game] 主人保存设置：enabled=${normalized.enabled} allowed=${normalized.allowedGames.join(',')}`);
    json(res, 200, { ok: true, settings: settingsView(), status: runtimeStatus() });
  }

  return async function gameHandler(req, res, url) {
    // trusted=true 只给 game-api 的令牌回环（MCP 子进程没有 DSH Cookie）；页面路由仍走 isOwnerRequest。
    const owner = trusted === true || isOwnerRequest(req);
    try {
      if (req.method === 'GET') {
        await getView(res);
        return;
      }
      if (req.method !== 'POST') {
        fail(json, res, 405, 'GAME_METHOD', '只支持 GET/POST');
        return;
      }
      let raw;
      try { raw = await readBody(req, 64 * 1024); } catch {
        fail(json, res, 400, 'GAME_BODY', '请求体过大或读取失败');
        return;
      }
      const body = parseBody(raw);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        fail(json, res, 400, 'GAME_BODY', '请求体不是合法 JSON 对象');
        return;
      }
      const action = String(body.action ?? '').trim().toLowerCase();
      if (!GAME_ROUTE_ACTIONS.includes(action)) {
        fail(json, res, 400, 'GAME_ACTION', `未知操作：${action || '(空)'}`, `支持 ${GAME_ROUTE_ACTIONS.join(' / ')}`);
        return;
      }
      if (!owner && OWNER_ONLY_ACTIONS.includes(action)) {
        fail(json, res, 403, 'GAME_OWNER_ONLY',
          `只有主人控制台能做 ${action}（角色/渠道令牌只读）`,
          '游戏起停/切换/改设置请在电脑端游戏页操作；角色只能读状态与探活');
        return;
      }
      if (!owner && !READ_ONLY_ACTIONS.includes(action)) {
        fail(json, res, 403, 'GAME_OWNER_ONLY', `只有主人控制台能做 ${action}`);
        return;
      }

      if (action === 'settings') {
        await saveSettings(body, res);
        return;
      }

      if (action === 'detect') {
        if (!gameRuntime || typeof gameRuntime.detect !== 'function') { notWired(json, res); return; }
        const detected = await gameRuntime.detect({ ports: body.ports ?? null });
        json(res, 200, { ok: true, ...detected, status: runtimeStatus() });
        return;
      }

      if (action === 'start' || action === 'switch') {
        if (!gameRuntime || typeof gameRuntime.startSession !== 'function') { notWired(json, res); return; }
        const gameId = normalizeGameId(body.game ?? body.gameId);
        if (!gameId) {
          fail(json, res, 400, 'GAME_UNKNOWN', '要指定玩哪个游戏（mc / mindustry）', `可用：${GAME_IDS.join(' / ')}`);
          return;
        }
        if (!settingsView().enabled) {
          fail(json, res, 403, 'GAME_DISABLED', '游戏子系统还关着', '先在设置卡里打开总开关；默认关，关闭时不会启动任何游戏');
          return;
        }
        const result = action === 'switch'
          ? await gameRuntime.switchTo(gameId, { by: 'owner', mode: body.mode })
          : await gameRuntime.startSession(gameId, { by: 'owner', mode: body.mode });
        json(res, result.ok === false ? 400 : 200, { ...result, status: runtimeStatus() });
        return;
      }

      if (action === 'stop') {
        if (!gameRuntime || typeof gameRuntime.stop !== 'function') { notWired(json, res); return; }
        const result = await gameRuntime.stop({ reason: 'owner', gameId: normalizeGameId(body.game ?? body.gameId) });
        json(res, 200, { ...result, status: runtimeStatus() });
        return;
      }

      if (action === 'recap') {
        if (!gameRuntime || typeof gameRuntime.recap !== 'function') {
          fail(json, res, 503, 'GAME_RECAP_NOT_IMPLEMENTED',
            '复盘还没接（现在只有骨架，真实复盘/记忆还没接）',
            '现在可以在游戏页看事件流；复盘落盘还没接');
          return;
        }
        const result = await gameRuntime.recap({
          game: normalizeGameId(body.game ?? body.gameId) || undefined,
          save: body.save === true,
          note: String(body.note ?? '').slice(0, 300),
        });
        // S6 还没实现复盘：501 比 400 更准确（不是参数错，是能力未接）。
        const status = result.ok !== false ? 200 : (result.code === 'GAME_RECAP_NOT_IMPLEMENTED' ? 501 : 400);
        json(res, status, result);
        return;
      }

      fail(json, res, 400, 'GAME_ACTION', `未知操作：${action || '(空)'}`);
    } catch (error) {
      pluginLog(`[game] 路由失败：${String(error?.code || 'GAME_FAILED')} ${String(error?.message ?? error).slice(0, 160)}`);
      fail(json, res, 200, error?.code || 'GAME_FAILED', String(error?.message ?? error).slice(0, 300), error?.hint);
    }
  };
}
