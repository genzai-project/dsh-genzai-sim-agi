/**
 * @file lib/game-adapters/fake.js
 * @role 内存假游戏（`GENZAI_GAME_FAKE=1` 与测试用）：不联网、不读写 data/、不落地任何真实事件。
 * @exports FAKE_ACTION_WHITELIST, FAKE_FAIL_MODES, createFakeGameClient
 * @depends ./common.js
 * @note 接口与真实适配器同形（status/brief/detail/events/say/look/action/setMode/recap/call + cancel/dispose）。
 *       除 `events({waitMs>0})` 会异步等待外，其余方法**同步返回**——这样 `dispatchGameAction` 在假服务下
 *       仍是同步的（P80-S6 的既有断言不回归），真实适配器则返回 Promise，由 MCP 工具 await。
 *       假服务只演练接口形状：没有画面就如实说没有；没有原始工具就如实拒绝；不假装真机通过。
 * @ai 假数据只用于离线演练/测试；不要在这里加任何会连网、读 token、写磁盘的分支。
 */
import {
  ERROR_HINTS, errorResult, limitText, modeGate, normalizeGameMode, parseJsonSafe, REASON_CANCELLED,
} from './common.js';

/** 每个游戏允许的假动作（与真实适配器的白名单保持同形；越界一律 GAME_ACTION_REJECTED）。 */
export const FAKE_ACTION_WHITELIST = Object.freeze({
  mc: Object.freeze(['follow', 'gather', 'transfer', 'build', 'stop']),
  mindustry: Object.freeze(['transfer', 'build', 'repair', 'stop']),
});

/** 假服务可注入的失败模式（测试超时/取消/断线/错误映射用；默认 null）。 */
export const FAKE_FAIL_MODES = Object.freeze(['timeout', 'unavailable', 'token', 'disconnect']);

const GAME_LABELS = Object.freeze({ mc: 'Minecraft', mindustry: 'Mindustry' });

function labelOf(game) {
  return GAME_LABELS[String(game ?? '')] ?? String(game ?? '');
}

function fakeError(game, code, error, hint = '') {
  return errorResult(code, error, hint, { fake: true, game });
}

/**
 * @param {{
 *   game?:string, now?:Function, mode?:string, latencyMs?:number,
 *   fail?: {mode?:string, methods?:string[]}|null,
 * }} [options]
 */
export function createFakeGameClient({ game = 'mc', now = Date.now, mode = 'teammate', latencyMs = 0, fail = null } = {}) {
  const id = game === 'mindustry' ? 'mindustry' : 'mc';
  const clock = typeof now === 'function' ? now : Date.now;
  const failMode = FAKE_FAIL_MODES.includes(String(fail?.mode ?? '')) ? String(fail.mode) : '';
  const failMethods = Array.isArray(fail?.methods) ? fail.methods.map((item) => String(item)) : null;
  let disposed = false;
  const state = {
    game: id,
    label: labelOf(id),
    world: id === 'mindustry' ? '测试地图（沙盒）' : '测试存档（新建）',
    server: '127.0.0.1（假服务）',
    connected: failMode !== 'unavailable' && failMode !== 'disconnect',
    fake: true,
    startedAt: Number(clock()) || Date.now(),
    mode: normalizeGameMode(mode) || 'teammate',
    players: [{ name: '主人', role: 'owner', online: true }],
    self: { name: 'ta', kind: id === 'mindustry' ? 'unit' : 'companion', state: 'idle', position: { x: 0, y: 64, z: 0 } },
    resources: id === 'mindustry' ? { copper: 320, lead: 180, silicon: 40 } : { wood: 12, stone: 8, food: 6 },
    events: [{ at: Number(clock()) || Date.now(), kind: 'world-join', text: '进了测试世界（假服务）', seq: 1 }],
    said: [],
    actions: [],
    recaps: [],
    errors: [],
  };
  let seq = 1;
  const push = (kind, text, extra = {}) => {
    seq += 1;
    state.events.push({ at: Number(clock()) || Date.now(), kind, text, seq, ...extra });
    if (state.events.length > 50) state.events.splice(0, state.events.length - 50);
  };
  /** 失败注入：返回错误结果或 null（同步；events 的等待路径单独处理）。 */
  const failFor = (method) => {
    if (!failMode || (failMethods && !failMethods.includes(method))) return null;
    if (failMode === 'token') {
      return fakeError(id, id === 'mc' ? 'GAME_MC_TOKEN_MISSING' : 'GAME_MINDUSTRY_TOKEN_MISSING',
        '假服务：token 未配置', id === 'mc' ? ERROR_HINTS.GAME_MC_TOKEN_MISSING : ERROR_HINTS.GAME_MINDUSTRY_TOKEN_MISSING);
    }
    if (failMode === 'unavailable') {
      return fakeError(id, id === 'mc' ? 'GAME_MC_UNAVAILABLE' : 'GAME_MINDUSTRY_UNAVAILABLE', '假服务：连不上（注入）', '');
    }
    if (failMode === 'disconnect') {
      return fakeError(id, 'GAME_DISCONNECTED', '假服务：注入断线', '假服务演示断线；真实适配器会重连一次');
    }
    // timeout 由 events 的等待路径异步给出；同步方法按超时错误返回。
    return fakeError(id, 'GAME_TIMEOUT', '假服务：注入超时', ERROR_HINTS.GAME_TIMEOUT);
  };

  const allowed = FAKE_ACTION_WHITELIST[id] ?? FAKE_ACTION_WHITELIST.mc;

  const client = {
    game: id,
    kind: 'fake',
    fake: true,
    state,

    /** 适配器同形方法：假服务永远“已配置”。 */
    isAvailable() { return state.connected; },
    cancel() {
      const cancelled = state.events.length >= 0 ? 1 : 0;
      return { ok: true, cancelled, reason: REASON_CANCELLED };
    },
    dispose() { disposed = true; return { ok: true, disposed: true }; },

    status() {
      const failed = failFor('status');
      if (failed) return failed;
      return {
        ok: true, fake: true, game: id, label: state.label, connected: state.connected, world: state.world,
        server: state.server, mode: state.mode, uptimeMs: Math.max(0, clock() - state.startedAt),
        players: state.players.length, self: { ...state.self }, events: state.events.length,
        actions: state.actions.length, said: state.said.length,
      };
    },

    brief() {
      const failed = failFor('brief');
      if (failed) return failed;
      return {
        ok: true, fake: true, game: id, label: state.label, world: state.world, mode: state.mode,
        objective: id === 'mindustry' ? '守住第一条防线，别断铜' : '先安顿下来，天亮再出门',
        risk: '低', players: state.players.map((player) => player.name),
        hints: ['假数据：真实简报还没接（等真实适配器）'],
      };
    },

    detail(section = '') {
      const failed = failFor('state');
      if (failed) return failed;
      const wanted = String(section ?? '').trim();
      const all = {
        self: { ...state.self },
        players: [...state.players],
        resources: { ...state.resources },
        events: state.events.slice(-10),
        entities: [...state.players],
        blocks: [],
        chat: state.events.filter((item) => item.kind === 'say').slice(-8),
      };
      if (!wanted) return { ok: true, fake: true, game: id, ...all };
      if (!Object.prototype.hasOwnProperty.call(all, wanted)) {
        return fakeError(id, 'GAME_SECTION', `没有这个 section：${wanted}`, `可用：${Object.keys(all).join(' / ')}`);
      }
      return { ok: true, fake: true, game: id, [wanted]: all[wanted] };
    },

    events({ since = '', limit = 10, waitMs = 0 } = {}) {
      const failed = failFor('events');
      if (failed) {
        if (String(failMode) !== 'timeout') return failed;
        return sleepThen(Math.min(2000, Math.max(5, Number(waitMs) || 5)), failed);
      }
      const start = Number(clock());
      const wait = Math.max(0, Math.min(50000, Number(waitMs) || 0));
      const from = String(since ?? '').trim();
      const collect = () => {
        const list = from ? state.events.filter((item) => String(item.at) >= from) : state.events;
        return list.slice(-Math.max(1, Math.min(50, Number(limit) || 10)));
      };
      const pack = (list) => ({
        ok: true, fake: true, game: id, events: list, count: list.length,
        waitedMs: Math.max(0, Number(clock()) - start), waited: wait > 0,
      });
      let list = collect();
      if (wait <= 0 || list.length > 0) return pack(list);
      // 长轮询：等到 waitMs 或 dispose（假服务不产生假事件，只如实说“没有”）。
      const deadline = start + wait;
      return (async () => {
        while (!disposed && Number(clock()) < deadline) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(20, Math.max(1, deadline - Number(clock())))));
          list = collect();
          if (list.length) return pack(list);
        }
        if (disposed) return fakeError(id, 'GAME_CANCELLED', '假服务：会话已停止', ERROR_HINTS.GAME_CANCELLED);
        return pack(list);
      })();
    },

    say(text) {
      const failed = failFor('say');
      if (failed) return failed;
      const message = String(text ?? '').trim().slice(0, 400);
      if (!message) return fakeError(id, 'GAME_SAY_EMPTY', '要说的话是空的', '说一句短的、口语的');
      state.said.push({ at: Number(clock()) || Date.now(), text: message });
      push('say', message);
      return { ok: true, fake: true, game: id, said: message, count: state.said.length };
    },

    look({ note = '', frames = 1 } = {}) {
      const failed = failFor('look');
      if (failed) return failed;
      return {
        ok: true, fake: true, game: id, available: false, frames: Math.max(1, Math.min(4, Number(frames) || 1)),
        reason: '假服务没有画面（真实 MC/Mindustry 无头服务器也可能没有）',
        note: limitText(note, 200),
      };
    },

    action({ type = '', args = {} } = {}) {
      const failed = failFor('action');
      if (failed) return failed;
      const kind = String(type ?? '').trim().toLowerCase();
      if (!allowed.includes(kind)) {
        return fakeError(id, 'GAME_ACTION_REJECTED', `假服务不接受这个动作：${kind || '(空)'}`, `可用：${allowed.join(' / ')}`);
      }
      const gate = modeGate(state.mode);
      if (gate.ok !== true) return { ...gate, fake: true, game: id };
      const entry = { at: Number(clock()) || Date.now(), type: kind, args: args && typeof args === 'object' ? args : {} };
      state.actions.push(entry);
      push('action', `${kind} 已接受（假服务）`);
      return { ok: true, fake: true, game: id, accepted: true, settled: false, action: entry, actions: state.actions.length };
    },

    setMode(mode) {
      const failed = failFor('mode');
      if (failed) return failed;
      const wanted = normalizeGameMode(mode);
      if (!wanted) return fakeError(id, 'GAME_MODE', `没有这个档位：${String(mode ?? '').trim() || '(空)'}`, '可用：teammate / advisor / spectator');
      state.mode = wanted;
      push('mode', `切到 ${wanted}`);
      return { ok: true, fake: true, game: id, mode: wanted };
    },

    recap({ save = false, note = '' } = {}) {
      const failed = failFor('recap');
      if (failed) return failed;
      const card = {
        at: new Date(Number(clock()) || Date.now()).toISOString(),
        game: id,
        label: state.label,
        world: state.world,
        mode: state.mode,
        source: 'fake',
        result: '练习局（假服务）',
        did: state.actions.slice(-5).map((item) => item.type),
        highlights: state.events.slice(-3).map((item) => limitText(item.text, 120)).filter(Boolean),
        issues: state.errors.slice(-2).map((item) => limitText(item, 120)),
        facts: { events: state.events.length, actions: state.actions.length, said: state.said.length },
        note: limitText(note, 300),
      };
      if (save) state.recaps.push(card);
      return { ok: true, fake: true, game: id, saved: save === true, recap: card };
    },

    call({ tool = '', args = {} } = {}) {
      const failed = failFor('call');
      if (failed) return failed;
      return fakeError(
        id,
        'GAME_CALL_UNSUPPORTED',
        `假服务没有原始游戏工具：${String(tool ?? '').trim() || '(空)'}`,
        'game_call 只放行只读/低危原始工具；接真实适配器后再用',
      );
    },
  };

  // 供测试/宿主观察假服务内部状态（不是适配器接口的一部分）。
  client.peek = (value) => parseJsonSafe(JSON.stringify(value));
  return client;
}

function sleepThen(ms, value) {
  return new Promise((resolve) => setTimeout(() => resolve(value), Math.max(1, Number(ms) || 1)));
}
