/**
 * @file lib/game-adapters/index.js
 * @role 游戏适配器工厂与统一出口：按 `GENZAI_GAME` 选 MC / Mindustry / fake，给 MCP server 与 game-runtime 共用。
 * @exports GAME_ACTION_WHITELISTS, actionWhitelistFor, GAME_ADAPTER_CODES, isFakeMode,
 *          createGameAdapter, createMockGameAdapter, summarizeGameData, GAME_SUMMARY_MAX_CHARS
 * @depends ./mc.js, ./mindustry.js, ./fake.js, ./common.js
 * @note 真实适配器只在第一次调用时连游戏；构造零副作用。`GENZAI_GAME_FAKE=1` 时走内存假服务。
 *       这里不读 data/、不写 config、不启动任何外部程序。
 * @ai 新增游戏时：① catalog/registry 先登记；② 这里加分支与动作白名单；③ src/mcp-game-server.js 的
 *     GAME_KINDS/mcp 工具面同步；④ test-game-adapters 加 mock HTTP 夹具。
 */
import { GAME_ACTION_WHITELISTS, actionWhitelistFor, limitText } from './common.js';
import { createFakeGameClient } from './fake.js';
import { createMcAdapter, MC_ACTION_TOOL_CANDIDATES, MC_BUILD_LIMITS, MC_DEFAULT_URL, MC_DENY_TOOL_RE, MC_READ_ONLY_TOOL_RE, buildToolArgs, resolveNumenToken } from './mc.js';
import {
  MINDUSTRY_BUILD_BLOCKS, MINDUSTRY_CALL_TOOLS, MINDUSTRY_DEFAULT_TOKEN_FILE, MINDUSTRY_DEFAULT_URL,
  MINDUSTRY_MODE_MAP, createMindustryAdapter, resolveMindustryToken,
} from './mindustry.js';

export {
  GAME_ACTION_WHITELISTS, actionWhitelistFor,
  MC_ACTION_TOOL_CANDIDATES, MC_BUILD_LIMITS, MC_DEFAULT_URL, MC_DENY_TOOL_RE, MC_READ_ONLY_TOOL_RE,
  MINDUSTRY_BUILD_BLOCKS, MINDUSTRY_CALL_TOOLS, MINDUSTRY_DEFAULT_TOKEN_FILE, MINDUSTRY_DEFAULT_URL,
  MINDUSTRY_MODE_MAP,
  createFakeGameClient, createMcAdapter, createMindustryAdapter,
  buildToolArgs, resolveNumenToken, resolveMindustryToken,
};

/** 适配器可能回的 code（页面/日志/测试按它分类；不含 token/内部路径）。 */
export const GAME_ADAPTER_CODES = Object.freeze([
  'GAME_TOKEN_MISSING',
  'GAME_MC_TOKEN_MISSING',
  'GAME_MC_TOKEN_REJECTED',
  'GAME_MC_UNAVAILABLE',
  'GAME_MC_RATE_LIMITED',
  'GAME_MC_SESSION_EXPIRED',
  'GAME_MC_TOOL_ERROR',
  'GAME_MC_FAILED',
  'GAME_MINDUSTRY_TOKEN_MISSING',
  'GAME_MINDUSTRY_TOKEN_REJECTED',
  'GAME_MINDUSTRY_UNAVAILABLE',
  'GAME_MINDUSTRY_FAILED',
  'GAME_NOT_RUNNING',
  'GAME_DISCONNECTED',
  'GAME_TIMEOUT',
  'GAME_CANCELLED',
  'GAME_MODE',
  'GAME_MODE_ADVISOR',
  'GAME_MODE_SPECTATOR',
  'GAME_MODE_TEAMMATE_REQUIRED',
  'GAME_ACTION_REJECTED',
  'GAME_ACTION_UNSUPPORTED',
  'GAME_ACTION_ARGS',
  'GAME_ACTION_FAILED',
  'GAME_CALL_DENIED',
  'GAME_CALL_UNKNOWN',
  'GAME_CALL_ARGS',
  'GAME_CALL_UNSUPPORTED',
  'GAME_BRIEF_UNSUPPORTED',
  'GAME_EVENTS_UNSUPPORTED',
  'GAME_SAY_EMPTY',
  'GAME_SAY_UNSUPPORTED',
  'GAME_SAY_FAILED',
  'GAME_SCREENSHOT_UNAVAILABLE',
  'GAME_SECTION',
  'GAME_RECAP_NOT_IMPLEMENTED',
  'GAME_RECAP_FAILED',
  'GAME_MODE_FAILED',
]);

/** 工具结果摘要上限（计划：结构化摘要 ≤250 字）。 */
export const GAME_SUMMARY_MAX_CHARS = 250;

/** `GENZAI_GAME_FAKE=1` 才算假服务（不是任意真值）。 */
export function isFakeMode(env = {}) {
  return String(env?.GENZAI_GAME_FAKE ?? '').trim() === '1';
}

/**
 * 建适配器。真实游戏只建对象、不连；fake 走内存。
 * @param {{game:string, fake?:boolean, config?:object|Function, env?:object, [key:string]:any}} options
 */
export function createGameAdapter(options = {}) {
  const game = String(options.game ?? '').trim().toLowerCase();
  const env = options.env && typeof options.env === 'object' ? options.env : {};
  const fake = options.fake === undefined ? isFakeMode(env) : options.fake === true;
  if (fake) return createFakeGameClient({ game, now: options.now, mode: options.mode, latencyMs: options.latencyMs, fail: options.fail });
  if (game === 'mc') return createMcAdapter(options);
  if (game === 'mindustry') return createMindustryAdapter(options);
  throw Object.assign(new Error(`未知游戏适配器：${game || '(空)'}（只支持 mc / mindustry）`), { code: 'GAME_UNKNOWN' });
}

/**
 * 测试/宿主可注入的“假 HTTP”适配器：只用于离线测试真实客户端的解析/错误映射，
 * 不参与生产路径（生产用 createGameAdapter）。
 */
export function createMockGameAdapter(client) {
  return client && typeof client === 'object' ? client : null;
}

/**
 * 把适配器结果压成一句人话（MCP 工具结果里 `summary` 字段；≤250 字）。
 * 不编造：只从结果里已有字段取词；失败优先 code + error。
 * @param {object} data
 */
export function summarizeGameData(data) {
  if (!data || typeof data !== 'object') return limitText(String(data ?? ''), GAME_SUMMARY_MAX_CHARS);
  if (data.ok === false) {
    return limitText(`${data.code || 'GAME_FAILED'}：${data.error || ''}${data.hint ? `（${data.hint}）` : ''}`, GAME_SUMMARY_MAX_CHARS);
  }
  const parts = [];
  const label = data.label || (data.game === 'mindustry' ? 'Mindustry' : (data.game === 'mc' ? 'Minecraft' : '游戏'));
  if (data.connected !== undefined) parts.push(`${label}${data.connected ? '已连接' : '未连接'}`);
  if (data.world) parts.push(`世界「${limitText(data.world, 40)}」`);
  if (data.mode) parts.push(`档位 ${data.mode}`);
  if (data.available === false) parts.push(`画面不可用：${limitText(data.reason || '', 60)}`);
  if (data.available === true) parts.push('已取到画面');
  if (data.brief) parts.push(limitText(data.brief, 110));
  else if (data.summary && !data.recap) parts.push(limitText(data.summary, 110));
  if (data.events !== undefined && Array.isArray(data.events)) {
    parts.push(data.events.length ? `${data.events.length} 条事件：${limitText(data.events[0]?.text || '', 80)}` : '没有新事件');
  } else if (Array.isArray(data.highlights) && data.highlights.length) {
    parts.push(`高光：${limitText(data.highlights[0], 60)}`);
  }
  if (data.said) parts.push(`说了「${limitText(data.said, 60)}」`);
  if (data.action && data.accepted !== undefined) parts.push(`${data.accepted ? '已接受' : '未接受'} ${data.action.type || ''} ${data.settled ? '（已结算）' : '（等结算）'}`);
  if (data.recap) {
    const recap = data.recap;
    parts.push(`复盘：${limitText(recap.result || recap.summary || '', 80)}`);
    if (recap.score !== undefined && recap.score !== null) parts.push(`分数 ${recap.score}`);
    if (Array.isArray(recap.highlights) && recap.highlights.length) parts.push(`高光：${limitText(recap.highlights[0], 50)}`);
  }
  if (data.tool) parts.push(`工具 ${data.tool}`);
  if (!parts.length) {
    return limitText(JSON.stringify(data).replace(/[{}"]/g, ''), GAME_SUMMARY_MAX_CHARS);
  }
  return limitText(parts.join(' · '), GAME_SUMMARY_MAX_CHARS);
}