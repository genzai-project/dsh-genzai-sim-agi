/**
 * @file src/mcp-game-server.js
 * @role 游戏子系统 MCP server（stdio）：给游戏会话一个受控的「看-说-动」入口。
 * @exports GAME_KINDS, GAME_TOOL_SHORT_NAMES, GAME_ACTION_TYPES, GAME_MODES, resolveGameKind,
 *          gameToolNames, dispatchGameAction, createGameServer, fakeGameClient
 * @depends @modelcontextprotocol/sdk, zod, ../plugins/dsh-genzai-sim-agi/lib/game-adapters/
 * @note `GENZAI_GAME=mc|mindustry` 决定这一面玩哪个游戏；真实适配器在
 *       `plugins/dsh-genzai-sim-agi/lib/game-adapters/`（MC=Numen MCP、Mindustry=伴生模组网关）。
 *       `GENZAI_GAME_FAKE=1` 走内存假游戏；缺 token/服务时回明确 code+hint，不假成功。
 *       **不启动任何游戏/服务、不读存档、不模拟键鼠、不在日志/结果里出现 token。**
 * @ai 改这个文件前：① 工具名必须先在 src/tool-scope.js 的 GAME_TOOL_NAMES 登记（test-mcp-tool-naming 兜底）；
 *     ② 动作只加白名单类，别加任何“替主人操作”的能力；③ 失败一律 code/hint，不假成功、不写原始事件流。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  createFakeGameClient, createGameAdapter, isFakeMode, summarizeGameData,
} from '../plugins/dsh-genzai-sim-agi/lib/game-adapters/index.js';

/** 这一版支持的游戏（与 src/subsystems/catalog.js 的 game.games / registry 的 gameId 一致）。 */
export const GAME_KINDS = Object.freeze(['mc', 'mindustry']);

/** 10 个游戏面工具的短名（全名 = mcp__game__<短名>，见 src/tool-scope.js 的 GAME_TOOL_NAMES）。 */
export const GAME_TOOL_SHORT_NAMES = Object.freeze([
  'game_status',
  'game_brief',
  'game_state',
  'game_events',
  'game_say',
  'game_look',
  'game_action',
  'game_mode',
  'game_recap',
  'game_call',
]);

/** 游戏面全名（mcp__game__*；测试与注册期过滤共用）。 */
export function gameToolNames(prefix = 'mcp__game__') {
  return GAME_TOOL_SHORT_NAMES.map((name) => `${prefix}${name}`);
}

/**
 * 统一动作词表（tool schema 的枚举；各游戏在适配器里再收窄成白名单）。
 * 绝不包含：操作玩家本体、PvP、开关存档、改世界设置、装模组、模拟键鼠。
 * - mc：follow / gather / transfer / build / stop
 * - mindustry：transfer / build / repair / stop
 */
export const GAME_ACTION_TYPES = Object.freeze([
  'follow', 'stop', 'come', 'move', 'gather', 'build', 'defend', 'mark', 'ping', 'transfer', 'repair',
]);

/** 三档身份（默认队友）。 */
export const GAME_MODES = Object.freeze(['teammate', 'advisor', 'spectator']);
const DEFAULT_GAME_MODE = 'teammate';

/**
 * 解析 GENZAI_GAME：只认 mc / mindustry（大小写不敏感）。
 * 缺省/非法返回 `{ ok:false, code:'GAME_NOT_CONFIGURED' }`——不猜一个游戏接着玩。
 */
export function resolveGameKind(env = {}) {
  const raw = String(env?.GENZAI_GAME ?? '').trim().toLowerCase();
  if (!raw) {
    return {
      ok: false,
      code: 'GAME_NOT_CONFIGURED',
      error: '没有设置 GENZAI_GAME（只支持 mc / mindustry）',
      hint: '由 preset 的 mcp-game 行注入 GENZAI_GAME=mc 或 =mindustry；主人页面启动会话时会带',
    };
  }
  if (!GAME_KINDS.includes(raw)) {
    return {
      ok: false,
      code: 'GAME_UNKNOWN',
      error: `GENZAI_GAME=${raw} 不是支持的游戏（只支持 ${GAME_KINDS.join(' / ')}）`,
      hint: '检查 agent preset 的 mcp-game 行，或主人页面选的游戏',
    };
  }
  return { ok: true, game: raw };
}

const GAME_LABELS = Object.freeze({ mc: 'Minecraft', mindustry: 'Mindustry' });

function gameLabelOf(game) {
  return GAME_LABELS[String(game ?? '')] ?? String(game ?? '');
}

/** 统一错误形状：`{ ok:false, code, error, hint }`（与 paint/capability 同风格）。 */
function gameError(code, error, hint = '') {
  return { ok: false, code, error: String(error ?? '').slice(0, 800), ...(hint ? { hint: String(hint).slice(0, 500) } : {}) };
}

/** 没有适配器客户端时的旧路径（P80-S6 兼容：不假成功，也不假装“已接真机”）。 */
function notImplemented(game, action) {
  return gameError(
    'GAME_NOT_IMPLEMENTED',
    `${gameLabelOf(game)} 的适配器没接上（没有 client）`,
    `当前做不了 ${action}；真实客户端由 lib/game-adapters 建（缺 token/服务会给具体 code）`,
  );
}

/**
 * P80-S6 的假服务工厂（保持原导出；实现已迁到 lib/game-adapters/fake.js）。
 * @deprecated 新代码用 `createFakeGameClient`（同物）；保留是为了 S6 测试与旧 import 不炸。
 */
export function fakeGameClient({ game = 'mc', now = Date.now } = {}) {
  return createFakeGameClient({ game, now, mode: DEFAULT_GAME_MODE });
}

/**
 * 动作分派：把 10 个工具名映射到适配器同形方法。
 * client 为假服务时返回**同步**结果（S6 兼容）；真实适配器返回 Promise（MCP handler await）。
 * @param {{action:string, args:object, game:string, fake?:boolean, client?:object|null,
 *          signal?:AbortSignal|null}} input
 */
export function dispatchGameAction({ action, args = {}, game, fake = false, client = null, signal = null } = {}) {
  const name = String(action ?? '').trim();
  let target = client;
  if (!target && fake) target = fakeGameClient({ game });
  if (!target) return notImplemented(game, name || '这个工具');
  switch (name) {
    case 'status': return target.status();
    case 'brief': return target.brief();
    case 'state': return target.detail(args?.section ?? '');
    case 'events': return target.events({ since: args?.since ?? '', limit: args?.limit ?? 10, waitMs: args?.waitMs ?? 0, ...(signal ? { signal } : {}) });
    case 'say': return target.say(args?.text ?? '');
    case 'look': return target.look({ note: args?.note ?? '', frames: args?.frames ?? 1 });
    case 'action': return target.action({ type: args?.type ?? '', args: (args?.args && typeof args.args === 'object') ? args.args : {} });
    case 'mode': return target.setMode(args?.mode ?? '');
    case 'recap': return target.recap({ save: args?.save === true, note: args?.note ?? '' });
    case 'call': return target.call({ tool: args?.tool ?? '', args: (args?.args && typeof args.args === 'object') ? args.args : {} });
    default: return gameError('GAME_ACTION', `没有这个游戏动作：${name || '(空)'}`);
  }
}

/** MCP 工具结果：结构化 JSON + 一句 ≤250 字摘要（不编造；失败也带 code/hint）。 */
const okResult = (data) => {
  const withSummary = data && typeof data === 'object' && !Array.isArray(data)
    ? { ...data, summary: data.summary || summarizeGameData(data) }
    : data;
  return {
    content: [{ type: 'text', text: JSON.stringify(withSummary, null, 2) }],
    ...(withSummary?.ok === false ? { isError: true } : {}),
  };
};

/**
 * 构造 MCP server（不连接；调用方拿 connect()）。
 * @param {{
 *   env?:object, game?:string, fake?:boolean, log?:Function, config?:object,
 *   client?:object, adapter?:object, latencyMs?:number, fail?:object,
 * }} [options]
 */
export function createGameServer({
  env = process.env, game: forcedGame = '', fake: forcedFake, log = () => {},
  config = {}, client: injectedClient = null, adapter = null, latencyMs = 0, fail = null,
} = {}) {
  const resolved = parseGameOrThrow({ env, game: forcedGame });
  const game = resolved.game;
  const fake = forcedFake === undefined ? isFakeMode(env) : forcedFake === true;
  const client = adapter || injectedClient || createGameAdapter({
    game, fake, config, env, latencyMs, fail, mode: DEFAULT_GAME_MODE,
  });
  const run = (action, args, options2 = {}) => dispatchGameAction({ action, args, game, fake, client, signal: options2.signal ?? null });
  const server = new McpServer({ name: 'game', version: '0.2.0-p80' });

  const guarded = (action) => async (args = {}, extra = {}) => {
    try {
      const data = await run(action, args, { signal: extra?.signal ?? null });
      log(`[game] ${action} ok=${data?.ok !== false}${fake ? ' (fake)' : ''}${data?.code ? ` code=${data.code}` : ''}`);
      return okResult(data);
    } catch (error) {
      return okResult(gameError(error?.code || 'GAME_FAILED', String(error?.message ?? error), String(error?.hint ?? '')));
    }
  };

  server.tool(
    'game_status',
    `只读游戏状态：${gameLabelOf(game)} 连没连上（服务/端口/世界/进程）、这一局多久、身份档位、我自己的状态。先看这个。`,
    { detail: z.boolean().optional().describe('true=回原始全量（排障用）') },
    guarded('status'),
  );

  server.tool(
    'game_brief',
    '当前简报：该做什么、危险、目标、主人和我的位置。每次醒来先看它；不要在没看简报时乱动。',
    { detail: z.boolean().optional().describe('true=回原始全量') },
    guarded('brief'),
  );

  server.tool(
    'game_state',
    '局面细节：self/players/resources/events/entities/blocks/chat；不传就回一份摘要。只读。',
    { section: z.enum(['self', 'players', 'resources', 'events', 'entities', 'blocks', 'chat']).optional().describe('只取一段；不传回摘要') },
    guarded('state'),
  );

  server.tool(
    'game_events',
    '等下一件真事（长轮询，最多 waitMs 毫秒，≤50000）：来了就回事件列表；没有事件就如实说没有，不硬找话说。',
    {
      waitMs: z.number().int().min(0).max(50000).optional().describe('等待上限；0=只看已有事件'),
      since: z.string().optional().describe('从这个事件 id / 时间戳之后开始（缺省=最近的事件）'),
      limit: z.number().int().min(1).max(50).optional().describe('最多几条，默认 10'),
    },
    guarded('events'),
  );

  server.tool(
    'game_say',
    '把一句话说进游戏里（短、口语、一次一句）。不代主人说话、不承诺主人做不到的事。',
    { text: z.string().min(1).max(400).describe('要说的话（≤400 字）') },
    guarded('say'),
  );

  server.tool(
    'game_look',
    '看画面/截图。无头服务器可能没有画面——没有就如实说没有，不编造看到的东西。',
    {
      note: z.string().max(300).optional().describe('想看什么（例如“门口有没有怪”）'),
      frames: z.number().int().min(1).max(4).optional().describe('要几张，默认 1'),
    },
    guarded('look'),
  );

  server.tool(
    'game_action',
    `在允许范围内动我自己的东西：${GAME_ACTION_TYPES.join(' / ')}（各游戏只放行自己那一小撮）。一次只发一个，等结算再发下一个；不操作主人本体、不碰存档。`,
    {
      type: z.enum(GAME_ACTION_TYPES).describe('动作类型（白名单；各游戏再收窄）'),
      args: z.record(z.string(), z.any()).optional().describe('动作参数（目标/坐标/物品等，按 inputSchema 白名单）'),
    },
    guarded('action'),
  );

  server.tool(
    'game_mode',
    '切我的身份档位：teammate 队友（能看能说能动，默认）/ advisor 参谋（只看只说）/ spectator 观赏（只看，被问才开口）。',
    { mode: z.enum(GAME_MODES).describe('目标档位') },
    guarded('mode'),
  );

  server.tool(
    'game_recap',
    '出一局的复盘摘要（结果/我做了什么/一个高光/一个可改进）；save=true 时由宿主运行时代为落盘。复盘只存摘要，不存原始事件流。',
    {
      save: z.boolean().optional().describe('true=落盘（宿主运行时写 data/characters/<id>/subsystems/game/）'),
      note: z.string().max(300).optional().describe('补充一句（例如“这局卡在没铁”）'),
    },
    guarded('recap'),
  );

  server.tool(
    'game_call',
    '只读/低危的原始游戏工具（白名单；MC 走 Numen 只读工具，Mindustry 走 /v1 只读端点）。拿不准时优先用具名工具，别乱调原始接口。',
    {
      tool: z.string().min(1).describe('原始工具名（白名单内）'),
      args: z.record(z.string(), z.any()).optional().describe('原始参数'),
    },
    guarded('call'),
  );

  return {
    server, game, fake, client,
    /** 宿主/测试用：中断在飞的 game_events 长轮询等。 */
    cancel: () => (typeof client?.cancel === 'function' ? client.cancel() : { ok: false, code: 'GAME_CANCEL_UNSUPPORTED' }),
    dispose: () => {
      try { return typeof client?.dispose === 'function' ? client.dispose() : { ok: true }; } catch { return { ok: true }; }
    },
  };
}

function parseGameOrThrow({ env = process.env, game = '' } = {}) {
  const forced = String(game ?? '').trim().toLowerCase();
  if (forced) {
    if (!GAME_KINDS.includes(forced)) {
      throw Object.assign(new Error(`game=${forced} 不是支持的游戏`), { code: 'GAME_UNKNOWN' });
    }
    return { ok: true, game: forced };
  }
  const resolved = resolveGameKind(env);
  if (!resolved.ok) throw Object.assign(new Error(resolved.error), { code: resolved.code, hint: resolved.hint });
  return resolved;
}

/**
 * 启动入口：只有被 `node src/mcp-game-server.js` 直接拉起时才连 stdio（测试可以安全 import）。
 */
async function main() {
  const resolved = resolveGameKind(process.env);
  if (!resolved.ok) {
    // 不静默挑一个游戏：把原因打到 stderr，让 preset/日志能看见（MCP 客户端会看到进程退出）。
    console.error(`[game] ${resolved.code}: ${resolved.error}（${resolved.hint}）`);
    process.exit(1);
  }
  const { server } = createGameServer({ env: process.env });
  await server.connect(new StdioServerTransport());
  console.error(`[game] mcp-game server started: game=${resolved.game}${isFakeMode(process.env) ? ' (fake)' : ''}`);
}

const isMain = (() => {
  try {
    const entry = String(process.argv[1] ?? '');
    if (!entry) return false;
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((error) => {
    console.error(`[game] MCP startup failed: ${error?.name || 'Error'} ${String(error?.message ?? '').slice(0, 200)}`);
    process.exit(1);
  });
}
