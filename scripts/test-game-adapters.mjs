// @domain main
// P80-S7 游戏适配器门禁（全离线：0 外网、0 游戏进程、0 存档）：
//   1) fake：MC/Mindustry 全链路（observe/speak/act/白名单/越界/观赏档/长轮询/复盘事实）；
//   2) MC：mock MCP Streamable HTTP（JSON + SSE、initialize/tools/list/tools/call、session 过期重连、
//      401/超时/取消/断连/错误映射、schema 驱动参数、只读 game_call、token 不进结果）；
//   3) Mindustry：mock /v1/*（brief/state/detail/events/say/look 501/action/mode/recap、409/401/501/断连/超时/取消）；
//   4) game-runtime：适配器入会话、先停后归档再复盘、事实落盘（临时角色目录）、无事实 501 不编造；
//   5) mcp-game-server：假服务路由同步、未知动作拒绝、摘要 ≤250 字、无键鼠/无 hash token 读取。
// 真实客户端全部注入 mock fetch；本文件不启动 MC/Mindustry、不连 8765/17800、不写 data/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GAME_ACTION_WHITELISTS, actionWhitelistFor, createFakeGameClient, createGameAdapter, isFakeMode,
  summarizeGameData, GAME_SUMMARY_MAX_CHARS, createMcAdapter, createMindustryAdapter,
  resolveNumenToken, resolveMindustryToken, buildToolArgs, MC_ACTION_TOOL_CANDIDATES,
  MINDUSTRY_CALL_TOOLS, MINDUSTRY_BUILD_BLOCKS,
} from '../plugins/dsh-genzai-sim-agi/lib/game-adapters/index.js';
import {
  GAME_TOOL_SHORT_NAMES, GAME_ACTION_TYPES, createGameServer, dispatchGameAction,
} from '../src/mcp-game-server.js';
import {
  createGameRuntime, GAME_RECAP_SUBDIR, GAME_RECAP_MEMORY_HINT,
} from '../plugins/dsh-genzai-sim-agi/lib/subsystems/game-runtime.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const ADAPTER_DIR = path.join(PLUGIN, 'lib', 'game-adapters');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const J = (value) => JSON.stringify(value);
const tmpDirs = [];
function tmpDir(tag = 'game') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-p80-s7-${tag}-`));
  tmpDirs.push(dir);
  return dir;
}

// ── mock HTTP helpers（零外网） ───────────────────────────────────────────────
const jsonResponse = (body, { status = 200, headers = {} } = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers },
});
const sseResponse = (body, { headers = {} } = {}) => new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
  status: 200, headers: { 'content-type': 'text/event-stream', ...headers },
});
const emptyAccepted = () => new Response(null, { status: 202 });
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
function hangUntilAbort(signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 1. 白名单 / 导出面 ──────────────────────────────────────────────────────
{
  ok(J(GAME_ACTION_WHITELISTS.mc) === J(['follow', 'gather', 'transfer', 'build', 'stop']), 'MC 动作白名单：跟随/采集/送到箱子/建造小结构/停止');
  ok(J(GAME_ACTION_WHITELISTS.mindustry) === J(['transfer', 'build', 'repair', 'stop']), 'Mindustry 动作白名单：送资源/建造小结构/维修/停止');
  ok(!actionWhitelistFor('mc').includes('come') && !actionWhitelistFor('mc').includes('ping'), '统一词表里的 come/ping 不会被适配器放行');
  ok(GAME_ACTION_TYPES.includes('repair') && GAME_ACTION_TYPES.includes('transfer'), 'MCP 词表补 repair、保留 transfer');
  ok(GAME_TOOL_SHORT_NAMES.length === 10, '仍是 10 个 game_* 工具');
  ok(isFakeMode({ GENZAI_GAME_FAKE: '1' }) === true && isFakeMode({ GENZAI_GAME_FAKE: 'true' }) === false, '只有 GENZAI_GAME_FAKE=1 算假服务');
  ok(createFakeGameClient({ game: 'mc' }).kind === 'fake' && createFakeGameClient({ game: 'mindustry' }).game === 'mindustry', '假服务工厂认两个游戏');
  const builtFake = createGameAdapter({ game: 'mc', env: { GENZAI_GAME_FAKE: '1' } });
  ok(builtFake.kind === 'fake' && builtFake.fake === true, 'createGameAdapter 在 fake 环境走内存假服务');
  ok(MINDUSTRY_BUILD_BLOCKS.includes('conveyor') && !MINDUSTRY_BUILD_BLOCKS.includes('core-shard'), 'Mindustry 小结构白名单不含核心');
  ok(MINDUSTRY_CALL_TOOLS.includes('state') && !MINDUSTRY_CALL_TOOLS.includes('takeover'), 'Mindustry game_call 不含 takeover');
}

// ── 2. 假服务全链路（同步，S6 兼容） ────────────────────────────────────────
{
  const fake = createFakeGameClient({ game: 'mc' });
  const status = dispatchGameAction({ action: 'status', game: 'mc', fake: true, client: fake });
  ok(status && status.ok === true && status.connected === true, '假 MC status 同步连着');
  const brief = dispatchGameAction({ action: 'brief', game: 'mc', fake: true, client: fake });
  ok(brief.ok === true && Boolean(brief.objective), '假 MC brief 有目标');
  const stateOut = dispatchGameAction({ action: 'state', game: 'mc', fake: true, client: fake, args: { section: 'resources' } });
  ok(stateOut.ok === true && Boolean(stateOut.resources), '假 MC state 按 section 取');
  const fakeEntities = fake.detail('entities');
  ok(fakeEntities.ok === true && Array.isArray(fakeEntities.entities), '假 MC observe entities');
  const fakeChat = fake.detail('chat');
  ok(fakeChat.ok === true && Array.isArray(fakeChat.chat), '假 MC observe chat');
  const said = dispatchGameAction({ action: 'say', game: 'mc', fake: true, client: fake, args: { text: '我到了' } });
  ok(said.ok === true && fake.state.said.length === 1, '假 MC say 记下来');
  const looked = dispatchGameAction({ action: 'look', game: 'mc', fake: true, client: fake });
  ok(looked.ok === true && looked.available === false && Boolean(looked.reason), '假 MC look 如实说没有画面');
  const followed = dispatchGameAction({ action: 'action', game: 'mc', fake: true, client: fake, args: { type: 'follow' } });
  ok(followed.ok === true && followed.accepted === true && followed.settled === false, '假 MC follow 已接受但未结算');
  const bad = dispatchGameAction({ action: 'action', game: 'mc', fake: true, client: fake, args: { type: 'pvp' } });
  ok(bad.ok === false && bad.code === 'GAME_ACTION_REJECTED', '假 MC 白名单外动作拒绝');
  const mind = createFakeGameClient({ game: 'mindustry' });
  const repaired = dispatchGameAction({ action: 'action', game: 'mindustry', fake: true, client: mind, args: { type: 'repair' } });
  ok(repaired.ok === true && repaired.accepted === true, '假 Mindustry repair 在它的白名单里');
  const mcRepair = dispatchGameAction({ action: 'action', game: 'mc', fake: true, client: fake, args: { type: 'repair' } });
  ok(mcRepair.ok === false && mcRepair.code === 'GAME_ACTION_REJECTED', 'MC 不接受 repair（白名单按游戏收窄）');
  dispatchGameAction({ action: 'mode', game: 'mc', fake: true, client: fake, args: { mode: 'advisor' } });
  const advisorAct = dispatchGameAction({ action: 'action', game: 'mc', fake: true, client: fake, args: { type: 'follow' } });
  ok(advisorAct.ok === false && advisorAct.code === 'GAME_MODE_ADVISOR', '假服务参谋档只看只说');
  dispatchGameAction({ action: 'mode', game: 'mc', fake: true, client: fake, args: { mode: 'spectator' } });
  const spectatorAct = dispatchGameAction({ action: 'action', game: 'mc', fake: true, client: fake, args: { type: 'follow' } });
  ok(spectatorAct.ok === false && spectatorAct.code === 'GAME_MODE_SPECTATOR', '假服务观赏档不能动');
  const waited = await fake.events({ waitMs: 40 });
  ok(waited.ok === true && waited.waited === true && Array.isArray(waited.events), '假服务长轮询等到上限后如实回（不产生假事件）');
  const recap = await fake.recap({ save: true, note: '练习' });
  ok(recap.ok === true && recap.saved === true && recap.recap.facts.events >= 1, '假服务复盘带事实计数');
  const cancelled = fake.cancel();
  ok(cancelled.ok === true && cancelled.cancelled >= 1, '假服务 cancel 有返回值');
  const failTimeout = createFakeGameClient({ game: 'mc', fail: { mode: 'timeout', methods: ['events'] } });
  const timeoutOut = await failTimeout.events({ waitMs: 10 });
  ok(timeoutOut.ok === false && timeoutOut.code === 'GAME_TIMEOUT', '假服务可注入超时（错误映射）');
  const failToken = createFakeGameClient({ game: 'mc', fail: { mode: 'token' } });
  const tokenOut = failToken.status();
  ok(tokenOut.ok === false && tokenOut.code === 'GAME_MC_TOKEN_MISSING', '假服务可注入 token 缺失');
  const failDisconnect = createFakeGameClient({ game: 'mindustry', fail: { mode: 'disconnect' } });
  const disconnectOut = failDisconnect.status();
  ok(disconnectOut.ok === false && disconnectOut.code === 'GAME_DISCONNECTED', '假服务可注入断线');
  const fakeWait = createFakeGameClient({ game: 'mc' });
  const fakeWaitPromise = fakeWait.events({ waitMs: 5000, since: String(Date.now() + 100000) });
  await sleep(20);
  fakeWait.dispose();
  const fakeCancelled = await fakeWaitPromise;
  ok(fakeCancelled.ok === false && fakeCancelled.code === 'GAME_CANCELLED', '假服务长轮询在 dispose 后取消');
}

// ── 3. MC mock MCP Streamable HTTP ──────────────────────────────────────────
const MC_TOOLS = [
  { name: 'list_companions', description: '列出同伴', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'guide',
    description: '行动指南',
    inputSchema: { type: 'object', properties: { companion: { type: 'string', description: '同伴名' } }, required: ['companion'] },
  },
  {
    name: 'get_events',
    description: '最近事件',
    inputSchema: {
      type: 'object',
      properties: { wait_ms: { type: 'integer', description: '等待毫秒' }, since: { type: 'string' }, limit: { type: 'integer' } },
    },
  },
  {
    name: 'say',
    description: '游戏内说话',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, companion: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'follow_player',
    description: '跟随玩家',
    inputSchema: { type: 'object', properties: { radius: { type: 'number' }, companion: { type: 'string' } } },
  },
  {
    name: 'gather_items',
    description: '采集',
    inputSchema: { type: 'object', properties: { item: { type: 'string' }, companion: { type: 'string' } } },
  },
  {
    name: 'store_in_chest',
    description: '把东西送到箱子',
    inputSchema: {
      type: 'object',
      properties: { item: { type: 'string' }, count: { type: 'integer' }, x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' }, companion: { type: 'string' } },
      required: ['item', 'count'],
    },
  },
  {
    name: 'place_block',
    description: '放一块方块',
    inputSchema: {
      type: 'object',
      properties: { block: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' }, rotation: { type: 'integer' } },
      required: ['block', 'x', 'y', 'z'],
    },
  },
  { name: 'halt', description: '停下', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_chat', description: '最近聊天', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_entities', description: '附近实体', inputSchema: { type: 'object', properties: {} } },
  { name: 'Lua', description: '危险：执行 Lua', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } },
  { name: 'create_companion', description: '危险：创建同伴', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } },
];

function createMcMock({
  token = 'brain-test-token-123', mode = 'json', tools = MC_TOOLS, hangTool = '', expireOnce = false, unauthorized = false,
} = {}) {
  const calls = [];
  const state = { said: [], actions: [], events: [], expired: false };
  let session = '';
  const respond = (message, extraHeaders = {}) => (mode === 'sse'
    ? sseResponse(message, { headers: extraHeaders })
    : jsonResponse(message, { headers: extraHeaders }));
  const toolResult = (name, args) => {
    if (name === 'list_companions') return { ok: true, companions: [{ name: 'dfy', id: 'c1', type: 'companion', state: 'idle' }] };
    if (name === 'guide') {
      if (!args.companion) return { __error: { code: 'invalid_params', message: 'companion required' } };
      return `指南(${args.companion})：先安顿，天亮再出门。`.repeat(40);
    }
    if (name === 'get_events') {
      state.events.push({ id: `e${state.events.length + 1}`, ts: Date.now(), type: 'task_done', text: '挖到 3 个木头' });
      return { ok: true, events: state.events.slice(-5) };
    }
    if (name === 'say') {
      state.said.push(args.text);
      return { ok: true, said: args.text, companion: args.companion || '' };
    }
    if (name === 'follow_player') { state.actions.push({ type: 'follow', args }); return { ok: true, accepted: true, task: 'follow' }; }
    if (name === 'gather_items') { state.actions.push({ type: 'gather', args }); return { ok: true, accepted: true, task: 'gather' }; }
    if (name === 'store_in_chest') { state.actions.push({ type: 'transfer', args }); return { ok: true, accepted: true }; }
    if (name === 'place_block') { state.actions.push({ type: 'build', args }); return { ok: true, accepted: true }; }
    if (name === 'halt') { state.actions.push({ type: 'stop', args }); return { ok: true, accepted: true }; }
    if (name === 'get_chat') return { ok: true, messages: [{ from: '主人', text: '来挖矿' }] };
    if (name === 'get_entities') return { ok: true, entities: [{ type: 'zombie', distance: 12 }] };
    return { __error: { code: 'unknown_tool', message: `unknown tool ${name}` } };
  };
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    calls.push({ method: body.method, body, headers: init.headers || {}, url });
    if (unauthorized) return jsonResponse({ jsonrpc: '2.0', id: body.id, error: { code: -32001, message: 'unauthorized' } }, { status: 401 });
    if (body.method === 'initialize') {
      session = `sess-${calls.length}`;
      return respond({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'numen-mock' } } }, { 'mcp-session-id': session });
    }
    if (body.method === 'notifications/initialized') return emptyAccepted();
    if (expireOnce && body.method === 'tools/call' && !state.expired) {
      state.expired = true;
      return jsonResponse({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'session not found' } }, { status: 404 });
    }
    if (body.method === 'tools/list') return respond({ jsonrpc: '2.0', id: body.id, result: { tools } });
    if (body.method === 'tools/call') {
      const name = String(body.params?.name || '');
      if (hangTool && name === hangTool) return hangUntilAbort(init.signal);
      const args = body.params?.arguments && typeof body.params.arguments === 'object' ? body.params.arguments : {};
      const result = toolResult(name, args);
      if (result?.__error) {
        return respond({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify(result.__error) }] } });
      }
      const text = typeof result === 'string' ? JSON.stringify(result) : JSON.stringify(result);
      return respond({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }] } });
    }
    return respond({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } });
  };
  return { fetch: fetchImpl, calls, state };
}

{
  // token 缺失：不猜、不读 hash、一次 fetch 都不发。
  let called = 0;
  const noToken = createMcAdapter({
    env: {}, config: {}, token: '', tokenFile: '',
    fetch: async () => { called += 1; throw new Error('不应联网'); },
  });
  const noTokenStatus = await noToken.status();
  ok(noTokenStatus.ok === false && noTokenStatus.code === 'GAME_MC_TOKEN_MISSING', 'MC 缺 token → GAME_MC_TOKEN_MISSING');
  ok(called === 0, 'MC 缺 token 时零请求');
  const resolvedByEnv = resolveNumenToken({ env: { GENZAI_NUMEN_BRAIN_TOKEN: 'x' }, config: {} });
  ok(resolvedByEnv.ok === true && resolvedByEnv.source === 'env', 'token 从 GENZAI_NUMEN_BRAIN_TOKEN 读');
  const resolvedByConfig = resolveNumenToken({ env: {}, config: { subsystems: { game: { numenToken: 'y' } } } });
  ok(resolvedByConfig.ok === true && resolvedByConfig.source.includes('config'), 'token 从配置读');
  const resolvedByFile = resolveNumenToken({ env: {}, config: {}, tokenFile: 'X:\\fake.token', readFile: () => 'z' });
  ok(resolvedByFile.ok === true && resolvedByFile.source === 'file', 'token 从显式文件读');
  const mcSource = fs.readFileSync(path.join(ADAPTER_DIR, 'mc.js'), 'utf8');
  ok(!/readFileSync\([^)]*mcp_tokens\.json/.test(mcSource), 'MC 适配器不读 mcp_tokens.json（只有 hash）');

  // 正常 JSON：握手 → tools/list → 看/说/动。
  const mock = createMcMock();
  const mc = createMcAdapter({ env: { GENZAI_NUMEN_BRAIN_TOKEN: 'brain-test-token-123' }, config: {}, url: 'http://mock/mcp', fetch: mock.fetch });
  const st = await mc.status();
  ok(st.ok === true && st.connected === true && st.companions.length === 1, 'MC status 连上并拿到同伴');
  ok(st.mode === 'teammate' && st.label === 'Minecraft', 'MC status 默认队友档');
  const initCall = mock.calls.find((item) => item.method === 'initialize');
  ok(initCall?.headers?.authorization === 'Bearer brain-test-token-123', 'MC initialize 带 Authorization: Bearer（不打印）');
  ok(initCall?.headers?.accept?.includes('text/event-stream'), 'MC 接受 JSON/SSE 两种响应');
  ok(mock.calls.some((item) => item.method === 'tools/list'), 'MC 调了 tools/list');
  const brief = await mc.brief();
  ok(brief.ok === true && brief.guideLength > 100 && brief.companion === 'dfy', 'MC brief 用 guide(companion) 返回长指南');
  ok(brief.summary.length <= 240, 'MC brief summary ≤240 字');
  const eventsOut = await mc.events({ limit: 5 });
  ok(eventsOut.ok === true && eventsOut.events.length >= 1 && eventsOut.events[0].text.includes('木头'), 'MC events 归一事件文本');
  const sayOut = await mc.say('我在这儿');
  ok(sayOut.ok === true && mock.state.said.includes('我在这儿'), 'MC say 进了游戏');
  const emptySay = await mc.say('   ');
  ok(emptySay.ok === false && emptySay.code === 'GAME_SAY_EMPTY', 'MC 空话被拒');
  const self = await mc.detail('self');
  ok(self.ok === true && self.self?.name === 'dfy', 'MC state section=self');
  const resources = await mc.detail('resources');
  ok(resources.ok === true && resources.available === false, 'MC 没有背包工具时如实说 resources 不可用');
  const entities = await mc.detail('entities');
  ok(entities.ok === true && entities.available === true && entities.data?.entities?.length === 1, 'MC observe entities（附近实体）');
  const chat = await mc.detail('chat');
  ok(chat.ok === true && chat.available === true && chat.data?.messages?.[0]?.text === '来挖矿', 'MC observe chat（游戏内聊天）');
  const blocks = await mc.detail('blocks');
  ok(blocks.ok === true && blocks.available === false && String(blocks.hint).includes('game_call'), 'MC 缺方块工具时如实说不可用并给 game_call 提示');
  const badSection = await mc.detail('nope');
  ok(badSection.ok === false && badSection.code === 'GAME_SECTION', 'MC 未知 section 拒绝');
  const follow = await mc.action({ type: 'follow', args: { radius: 4 } });
  ok(follow.ok === true && follow.accepted === true && mock.state.actions.some((item) => item.type === 'follow'), 'MC follow 走 follow_player');
  const transfer = await mc.action({ type: 'transfer', args: { item: 'oak_log', count: 8 } });
  ok(transfer.ok === true && mock.state.actions.some((item) => item.type === 'transfer' && item.args.item === 'oak_log'), 'MC transfer 走 store_in_chest（item/count 按 schema）');
  const build = await mc.action({ type: 'build', args: { block: 'oak_planks', x: 10, y: 64, z: -3 } });
  ok(build.ok === true && build.action.tool === 'place_block', 'MC build 走 place_block');
  const buildMissing = await mc.action({ type: 'build', args: { block: 'oak_planks' } });
  ok(buildMissing.ok === false && buildMissing.code === 'GAME_ACTION_ARGS', 'MC build 缺坐标 → GAME_ACTION_ARGS');
  const stopOut = await mc.action({ type: 'stop' });
  ok(stopOut.ok === true && stopOut.action.tool === 'halt', 'MC stop 走 halt');
  const outOfWhitelist = await mc.action({ type: 'pvp' });
  ok(outOfWhitelist.ok === false && outOfWhitelist.code === 'GAME_ACTION_REJECTED', 'MC 白名单外动作拒绝');
  const lookNoTool = await mc.look({ note: '门口' });
  ok(lookNoTool.ok === true && lookNoTool.available === false && Boolean(lookNoTool.reason), 'MC 没有截图工具时如实说没有画面');
  const callList = await mc.call({ tool: 'list_companions' });
  ok(callList.ok === true && Array.isArray(callList.data?.companions), 'MC game_call 放行只读工具');
  const callDanger = await mc.call({ tool: 'Lua' });
  ok(callDanger.ok === false && callDanger.code === 'GAME_CALL_DENIED', 'MC game_call 拒绝 Lua');
  const callCreate = await mc.call({ tool: 'create_companion' });
  ok(callCreate.ok === false && callCreate.code === 'GAME_CALL_DENIED', 'MC game_call 拒绝创建同伴');
  const callUnknown = await mc.call({ tool: 'get_position' });
  ok(callUnknown.ok === false && callUnknown.code === 'GAME_CALL_UNKNOWN', 'MC game_call 对 tools/list 没有的名字如实 GAME_CALL_UNKNOWN');
  const recap = await mc.recap({ note: '测试局' });
  ok(recap.ok === true && recap.recap.highlights.length >= 1 && recap.recap.facts.actions >= 4, 'MC 复盘用事件/动作事实（不调 LLM）');
  ok(recap.saved === false && Boolean(recap.saveHint), 'MC 会话内复盘不自己落盘（交宿主运行时）');
  const quietMock = createMcMock({ tools: MC_TOOLS.filter((tool) => tool.name !== 'get_events') });
  const mcQuiet = createMcAdapter({ env: { GENZAI_NUMEN_BRAIN_TOKEN: 'brain-test-token-123' }, config: {}, url: 'http://mock/mcp', fetch: quietMock.fetch });
  const quietRecap = await mcQuiet.recap({});
  ok(quietRecap.ok === false && quietRecap.code === 'GAME_RECAP_NOT_IMPLEMENTED', 'MC 连上但没事件/动作/说话 → 复盘如实未实现');
  await mc.setMode('spectator');
  const spectator = await mc.action({ type: 'follow' });
  ok(spectator.ok === false && spectator.code === 'GAME_MODE_SPECTATOR', 'MC 观赏档不能动');
  await mc.setMode('teammate');
  const leak = J([st, brief, eventsOut, sayOut, follow, recap, callList]);
  ok(!leak.includes('brain-test-token-123'), 'MC 所有结果里都没有 token');
  ok(!mcSource.includes('child_process') && !/robotjs|nut-js|iohook/.test(mcSource), 'MC 适配器不引入进程/键鼠模拟');

  // SSE 响应
  const sseMock = createMcMock({ mode: 'sse' });
  const mcSse = createMcAdapter({ env: { GENZAI_NUMEN_BRAIN_TOKEN: 'brain-test-token-123' }, config: {}, url: 'http://mock/mcp', fetch: sseMock.fetch });
  const sseStatus = await mcSse.status();
  ok(sseStatus.ok === true && sseStatus.companions.length === 1, 'MC 支持 SSE 帧响应（initialize/tools/list/tools/call）');

  // 401 / 断连 / 超时
  const unauthorizedMock = createMcMock({ unauthorized: true });
  const mc401 = createMcAdapter({ env: { GENZAI_NUMEN_BRAIN_TOKEN: 'bad-token' }, config: {}, url: 'http://mock/mcp', fetch: unauthorizedMock.fetch });
  const rejected = await mc401.status();
  ok(rejected.ok === false && rejected.code === 'GAME_MC_TOKEN_REJECTED', 'MC 401 → GAME_MC_TOKEN_REJECTED（不重试同 token）');
  const refused = createMcAdapter({
    env: { GENZAI_NUMEN_BRAIN_TOKEN: 't' }, config: {}, url: 'http://mock/mcp',
    fetch: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); },
  });
  const unavailable = await refused.status();
  ok(unavailable.ok === false && unavailable.code === 'GAME_MC_UNAVAILABLE', 'MC 端口闭 → GAME_MC_UNAVAILABLE');
  const hangMock = createMcMock({ hangTool: 'get_events' });
  const mcHang = createMcAdapter({
    env: { GENZAI_NUMEN_BRAIN_TOKEN: 'brain-test-token-123' }, config: {}, url: 'http://mock/mcp',
    fetch: hangMock.fetch, eventsTimeoutMs: 250,
  });
  const timedOut = await mcHang.events({ waitMs: 0 });
  ok(timedOut.ok === false && timedOut.code === 'GAME_TIMEOUT', 'MC get_events 超时 → GAME_TIMEOUT');

  // 取消：events 长轮询被 cancel 打断
  const cancelMock = createMcMock({ hangTool: 'get_events' });
  const mcCancel = createMcAdapter({
    env: { GENZAI_NUMEN_BRAIN_TOKEN: 'brain-test-token-123' }, config: {}, url: 'http://mock/mcp',
    fetch: cancelMock.fetch, eventsTimeoutMs: 20000,
  });
  const pending = mcCancel.events({ waitMs: 5000 });
  await sleep(30);
  mcCancel.cancel();
  const cancelledOut = await pending;
  ok(cancelledOut.ok === false && cancelledOut.code === 'GAME_CANCELLED', 'MC events 长轮询可取消 → GAME_CANCELLED');

  // session 过期：404 → 重新 initialize + 重试一次
  const expireMock = createMcMock({ expireOnce: true });
  const mcExpire = createMcAdapter({ env: { GENZAI_NUMEN_BRAIN_TOKEN: 'brain-test-token-123' }, config: {}, url: 'http://mock/mcp', fetch: expireMock.fetch });
  const afterExpire = await mcExpire.say('重连后还在');
  ok(afterExpire.ok === true && expireMock.calls.filter((item) => item.method === 'initialize').length === 2, 'MC session 过期 → 自动重新 initialize 并重试一次');
}

// ── 4. buildToolArgs：schema 驱动 + 单位换算 ───────────────────────────────
{
  const eventsTool = MC_TOOLS.find((tool) => tool.name === 'get_events');
  const msArgs = buildToolArgs(eventsTool, { waitMs: 1500, since: 'e1', limit: 5 }, {});
  ok(msArgs.ok === true && msArgs.args.wait_ms === 1500 && msArgs.args.since === 'e1', 'schema 驱动：waitMs→wait_ms（毫秒）');
  const secondsTool = { name: 'g', inputSchema: { type: 'object', properties: { timeout_seconds: { type: 'integer', description: '等待秒数' } } } };
  const secondsArgs = buildToolArgs(secondsTool, { waitMs: 3000 }, {});
  ok(secondsArgs.ok === true && secondsArgs.args.timeout_seconds === 3, 'schema 驱动：秒参数自动换算');
  const requiredMissing = buildToolArgs(MC_TOOLS.find((tool) => tool.name === 'place_block'), { block: 'stone' }, {});
  ok(requiredMissing.ok === false && requiredMissing.code === 'GAME_CALL_ARGS', 'schema 必填缺失本地拒绝（不去猜）');
  const companionFilled = buildToolArgs(MC_TOOLS.find((tool) => tool.name === 'guide'), {}, { companion: 'dfy' });
  ok(companionFilled.ok === true && companionFilled.args.companion === 'dfy', 'companion 按语义补进必填');
  ok(MC_ACTION_TOOL_CANDIDATES.follow.includes('follow_player'), '动作候选名含 follow_player');
}

// ── 5. Mindustry mock /v1/* ────────────────────────────────────────────────
function createMindMock({
  token = 'mindustry-test-token-456', screenshot = '501', recapEmpty = false, eventAfterCalls = 0,
  mode409 = false, hangPath = '', unauthorized = false, seedEvents = false,
} = {}) {
  const calls = [];
  const state = {
    said: [], actions: [], mode: 'teammate', recentCalls: 0,
    events: seedEvents ? [{ id: 12, ts: Date.now(), type: 'wave', data: { wave: 2 } }] : [],
  };
  const snapshot = () => ({
    ok: true, ts: Date.now(),
    game: { loaded: true, playing: true, paused: false, headless: true, wave: 3, wave_in_seconds: 42.1, map: { name: 'Ancient Caldera', width: 256, height: 256 }, rules: { waves: true } },
    mode: state.mode, task: 'follow',
    player: { present: true, name: '主人', team: 'sharded', unit: { type: 'alpha', hp: 150, max_hp: 150 } },
    companion: { exists: true, alive: true, id: 211, type: 'alpha', x_tile: 131, y_tile: 41, hp: 150, max_hp: 150, task: 'follow', distance_to_player_tiles: 1.8 },
    core: { exists: true, x_tile: 130, y_tile: 32, hp: 1100, max_hp: 1100, items: [{ item: 'copper', amount: 200 }] },
    ores: { radius_tiles: 30, nearest: [{ item: 'copper', x_tile: 129.5, y_tile: 33.5, dist_tiles: 1.5 }] },
    units: { commandable_count: 1, commandable: [{ id: 212, type: 'mono', hp: 180 }] },
    chat: [{ ts: Date.now(), role: 'companion', text: '收到，我去挖铜', priority: 'p1', shown: true }],
    events: [{ id: 12, ts: Date.now(), type: 'wave', data: { wave: 3 } }],
  });
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const pathname = parsed.pathname;
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, pathname, search: parsed.search, body, headers: init.headers || {} });
    if (unauthorized) return jsonResponse({ ok: false, error: { code: 'unauthorized', message: 'token' } }, { status: 401 });
    if (hangPath && pathname === hangPath) return hangUntilAbort(init.signal);
    if (!String(init.headers?.authorization || '').startsWith('Bearer ')) {
      return jsonResponse({ ok: false, error: { code: 'unauthorized', message: 'token' } }, { status: 401 });
    }
    if (pathname === '/v1/health') return jsonResponse({ ok: true, version: '0.4.5', loaded: true, playing: true, headless: true, mode: state.mode, task: 'follow' });
    if (pathname === '/v1/state') return jsonResponse(snapshot());
    if (pathname === '/v1/brief') return jsonResponse({ ok: true, brief: '第 3 波 42 秒后到；铜 200，够修墙。', length: 24, limit: 250, delta: '首次基线已建立' });
    if (pathname === '/v1/detail') {
      const section = parsed.searchParams.get('section') || 'all';
      return jsonResponse({
        ok: true,
        section,
        buildings: { count: 2, buildings: [{ block: 'conveyor', x_tile: 124, y_tile: 44, hp: 40, max_hp: 40 }] },
        units: { commandable_count: 1, commandable: [{ id: 212, type: 'mono', hp: 180 }] },
        enemies: { enemy_count_within_25_tiles: 0, enemies: [] },
        power: { produced: 10 },
        wave: { wave: 3 },
      });
    }
    if (pathname === '/v1/events/recent') {
      state.recentCalls += 1;
      if (eventAfterCalls && state.recentCalls >= eventAfterCalls) {
        state.events.push({ id: 13, ts: Date.now(), type: 'companion_say', data: { text: '修好了' } });
      }
      return jsonResponse({ ok: true, events: state.events });
    }
    if (pathname === '/v1/action' && method === 'POST') {
      if (body?.type === 'say') {
        state.said.push(body.text);
        return jsonResponse({ ok: true, type: 'say', accepted: true, shown: true, suppressed: false });
      }
      if (mode409) return jsonResponse({ ok: false, error: { code: 'mode_not_teammate', message: '需要队友档', hint: '先切队友档' } }, { status: 409 });
      state.actions.push(body);
      return jsonResponse({ ok: true, type: body?.type, accepted: true, task: 'follow', message: '已接受' });
    }
    if (pathname === '/v1/mode' && method === 'POST') {
      state.mode = String(body?.mode || 'teammate');
      return jsonResponse({ ok: true, mode: state.mode });
    }
    if (pathname === '/v1/recap') {
      return jsonResponse(recapEmpty
        ? { ok: true, stats: { waves: 0, built: 0 }, event_counts: { wave: 0 } }
        : {
            ok: true,
            card: {
              version: 2, title: 'Ancient Caldera', verdict: 'win', verdict_text: '守住了', score: 88, grade: 'A',
              summary: '第 3 波守住，铜差点断。', highlights: ['修好 3 面墙', '补了传送带'], issues: ['铜库存偏低'],
              metrics: { copper: 200, wave: 3 }, timeline: [{ t: 0, text: '开局' }],
            },
            stats: { waves: 3, built: 5 }, event_counts: { wave: 3, build_done: 5 },
          });
    }
    if (pathname === '/v1/screenshot') {
      if (screenshot === 'ok') return jsonResponse({ ok: true, path: '<本机路径>', name: 'x.png', width: 800, height: 600 });
      return jsonResponse({ ok: false, error: { code: 'screenshot_unavailable', message: 'headless 无画面' } }, { status: 501 });
    }
    if (pathname === '/v1/catalog') return jsonResponse({ ok: true, modes: ['teammate', 'advisor', 'spectate'], actions: [] });
    return jsonResponse({ ok: false, error: { code: 'not_found', message: pathname } }, { status: 404 });
  };
  return { fetch: fetchImpl, calls, state };
}

{
  let called = 0;
  const noToken = createMindustryAdapter({
    env: {}, config: {}, tokenFile: '', useDefaultTokenFile: false,
    fetch: async () => { called += 1; throw new Error('不应联网'); },
  });
  const noTokenStatus = await noToken.status();
  ok(noTokenStatus.ok === false && noTokenStatus.code === 'GAME_MINDUSTRY_TOKEN_MISSING', 'Mindustry 缺 token → GAME_MINDUSTRY_TOKEN_MISSING');
  ok(called === 0, 'Mindustry 缺 token 时零请求');
  const fileToken = resolveMindustryToken({ env: {}, config: {}, tokenFile: 'X:\\mind.token', readFile: () => 'abc' });
  ok(fileToken.ok === true && fileToken.source === 'file', 'Mindustry token 从显式文件读');
  const envToken = resolveMindustryToken({ env: { COMPANION_TOKEN: 'envt' }, config: {} });
  ok(envToken.ok === true && envToken.source === 'env', 'Mindustry token 认 COMPANION_TOKEN');

  const mock = createMindMock();
  const mind = createMindustryAdapter({ env: { GENZAI_MINDUSTRY_TOKEN: 'mindustry-test-token-456' }, config: {}, fetch: mock.fetch, pollMs: 20 });
  const st = await mind.status();
  ok(st.ok === true && st.connected === true && st.world === 'Ancient Caldera', 'Mindustry status 读到地图/世界');
  ok(st.self?.task === 'follow' && st.wave === 3 && st.headless === true, 'Mindustry status 带伴生单位/波次/无头标记');
  const authCall = mock.calls[0];
  ok(authCall?.headers?.authorization === 'Bearer mindustry-test-token-456', 'Mindustry 请求带 Bearer token');
  const brief = await mind.brief();
  ok(brief.ok === true && brief.brief.includes('第 3 波') && brief.delta.includes('基线'), 'Mindustry brief 读 /v1/brief?delta=1');
  const self = await mind.detail('self');
  ok(self.ok === true && self.self?.id === 211, 'Mindustry state section=self');
  const resources = await mind.detail('resources');
  ok(resources.ok === true && resources.resources[0].item === 'copper', 'Mindustry state section=resources（核心库存）');
  const players = await mind.detail('players');
  ok(players.ok === true && players.player?.name === '主人', 'Mindustry state section=players');
  const entities = await mind.detail('entities');
  ok(entities.ok === true && entities.units?.commandable?.length === 1, 'Mindustry observe entities（可指挥单位）');
  const blocks = await mind.detail('blocks');
  ok(blocks.ok === true && blocks.buildings?.buildings?.[0]?.block === 'conveyor', 'Mindustry observe blocks（建筑）');
  const chat = await mind.detail('chat');
  ok(chat.ok === true && chat.chat?.[0]?.text === '收到，我去挖铜', 'Mindustry observe chat（game 聊天层）');
  const badSection = await mind.detail('nope');
  ok(badSection.ok === false && badSection.code === 'GAME_SECTION', 'Mindustry 未知 section 拒绝');
  const said = await mind.say('收到，我去挖铜');
  ok(said.ok === true && mock.state.said.includes('收到，我去挖铜'), 'Mindustry say 走 /v1/action say');
  const longSay = await mind.say('x'.repeat(300));
  ok(longSay.ok === true && mock.state.said.at(-1).length === 160, 'Mindustry 发言截到 160 字（协议上限）');
  const looked = await mind.look({ note: '门口' });
  ok(looked.ok === true && looked.available === false && looked.reason.includes('无头'), 'Mindustry 无头 look 如实 501 → available:false');
  const transfer = await mind.action({ type: 'transfer' });
  ok(transfer.ok === true && mock.state.actions.at(-1).type === 'deposit', 'Mindustry transfer → deposit（送资源）');
  const build = await mind.action({ type: 'build', args: { block: 'conveyor', x: 124, y: 44 } });
  ok(build.ok === true && mock.state.actions.at(-1).type === 'build' && mock.state.actions.at(-1).block === 'conveyor', 'Mindustry build 小结构');
  const buildCore = await mind.action({ type: 'build', args: { block: 'core-shard', x: 124, y: 44 } });
  ok(buildCore.ok === false && buildCore.code === 'GAME_ACTION_ARGS', 'Mindustry 不允许建核心/大型建筑');
  const buildBadCoord = await mind.action({ type: 'build', args: { block: 'conveyor', x: '124', y: 44 } });
  ok(buildBadCoord.ok === false && buildBadCoord.code === 'GAME_ACTION_ARGS', 'Mindustry 坐标必须是数字');
  const repair = await mind.action({ type: 'repair', args: { radius: 12 } });
  ok(repair.ok === true && mock.state.actions.at(-1).type === 'repair_buildings', 'Mindustry repair → repair_buildings');
  const stopOut = await mind.action({ type: 'stop' });
  ok(stopOut.ok === true && mock.state.actions.at(-1).type === 'hold', 'Mindustry stop → hold');
  const followOut = await mind.action({ type: 'follow' });
  ok(followOut.ok === false && followOut.code === 'GAME_ACTION_REJECTED', 'Mindustry 不接受 follow（不控制玩家单位）');
  const modeOut = await mind.setMode('spectator');
  ok(modeOut.ok === true && mock.state.mode === 'spectate' && modeOut.mode === 'spectator', 'Mindustry mode 映射 spectator→spectate');
  const spectatorAction = await mind.action({ type: 'stop' });
  ok(spectatorAction.ok === false && spectatorAction.code === 'GAME_MODE_SPECTATOR', 'Mindustry 观赏档不能动');
  await mind.setMode('teammate');
  const callDetail = await mind.call({ tool: 'detail', args: { section: 'buildings' } });
  ok(callDetail.ok === true && callDetail.data.section === 'buildings', 'Mindustry game_call 放行 detail');
  const callTakeover = await mind.call({ tool: 'takeover' });
  ok(callTakeover.ok === false && callTakeover.code === 'GAME_CALL_DENIED', 'Mindustry game_call 拒绝 takeover');
  const recap = await mind.recap({ note: '第三波' });
  ok(recap.ok === true && recap.recap.score === 88 && recap.recap.highlights.length === 2, 'Mindustry 复盘读 /v1/recap 的 card（不存 timeline）');
  ok(!Object.prototype.hasOwnProperty.call(recap.recap, 'timeline'), 'Mindustry 复盘不带原始时间线');
  const leak = J([st, brief, self, resources, said, looked, transfer, build, repair, recap, callDetail]);
  ok(!leak.includes('mindustry-test-token-456'), 'Mindustry 所有结果里都没有 token');
  const mindSource = fs.readFileSync(path.join(ADAPTER_DIR, 'mindustry.js'), 'utf8');
  ok(!/request\(\s*['"][A-Z]+['"]\s*,\s*['"]\/v1\/(takeover|resume)/.test(mindSource), 'Mindustry 适配器永不调用 takeover/resume');
  ok(!/robotjs|nut-js|iohook|child_process/.test(mindSource), 'Mindustry 适配器不引入键鼠/进程模拟');

  // 409 mode_not_teammate
  const mode409Mock = createMindMock({ mode409: true });
  const mindMode409 = createMindustryAdapter({ env: { GENZAI_MINDUSTRY_TOKEN: 'mindustry-test-token-456' }, config: {}, fetch: mode409Mock.fetch });
  const mode409 = await mindMode409.action({ type: 'stop' });
  ok(mode409.ok === false && mode409.code === 'GAME_MODE_TEAMMATE_REQUIRED' && mode409.gameCode === 'mode_not_teammate', 'Mindustry 409 mode_not_teammate → GAME_MODE_TEAMMATE_REQUIRED');

  // 401 / 断连 / 超时 / 取消
  const unauthorizedMock = createMindMock({ unauthorized: true });
  const mind401 = createMindustryAdapter({ env: { GENZAI_MINDUSTRY_TOKEN: 'bad' }, config: {}, fetch: unauthorizedMock.fetch });
  const rejected = await mind401.status();
  ok(rejected.ok === false && rejected.code === 'GAME_MINDUSTRY_TOKEN_REJECTED', 'Mindustry 401 → GAME_MINDUSTRY_TOKEN_REJECTED');
  const refused = createMindustryAdapter({
    env: { GENZAI_MINDUSTRY_TOKEN: 't' }, config: {},
    fetch: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); },
  });
  const unavailable = await refused.status();
  ok(unavailable.ok === false && unavailable.code === 'GAME_MINDUSTRY_UNAVAILABLE', 'Mindustry 端口闭 → GAME_MINDUSTRY_UNAVAILABLE');
  const hangMock = createMindMock({ hangPath: '/v1/recap' });
  const mindHang = createMindustryAdapter({ env: { GENZAI_MINDUSTRY_TOKEN: 'mindustry-test-token-456' }, config: {}, fetch: hangMock.fetch, timeoutMs: 250 });
  const timedOut = await mindHang.recap({});
  ok(timedOut.ok === false && timedOut.code === 'GAME_TIMEOUT', 'Mindustry 请求超时 → GAME_TIMEOUT');

  const cancelMock = createMindMock({ eventAfterCalls: 999 });
  const mindCancel = createMindustryAdapter({ env: { GENZAI_MINDUSTRY_TOKEN: 'mindustry-test-token-456' }, config: {}, fetch: cancelMock.fetch, pollMs: 20 });
  const controller = new AbortController();
  const pending = mindCancel.events({ waitMs: 5000, signal: controller.signal });
  await sleep(30);
  controller.abort();
  const cancelledOut = await pending;
  ok(cancelledOut.ok === false && cancelledOut.code === 'GAME_CANCELLED', 'Mindustry events 长轮询可取消 → GAME_CANCELLED');

  // 长轮询：第二次轮询拿到新事件
  const eventMock = createMindMock({ eventAfterCalls: 2 });
  const mindWait = createMindustryAdapter({ env: { GENZAI_MINDUSTRY_TOKEN: 'mindustry-test-token-456' }, config: {}, fetch: eventMock.fetch, pollMs: 20 });
  const waited = await mindWait.events({ waitMs: 2000 });
  ok(waited.ok === true && waited.count === 1 && waited.events[0].text.includes('修好了'), 'Mindustry events waitMs 轮询到新事件');
  ok(eventMock.calls.filter((item) => item.pathname === '/v1/events/recent').length >= 2, 'Mindustry 长轮询确实重复取 /v1/events/recent');

  const baselineMock = createMindMock({ seedEvents: true, eventAfterCalls: 999 });
  const mindBaseline = createMindustryAdapter({ env: { GENZAI_MINDUSTRY_TOKEN: 'mindustry-test-token-456' }, config: {}, fetch: baselineMock.fetch, pollMs: 20 });
  const baseline = await mindBaseline.events({ waitMs: 60 });
  ok(baseline.ok === true && baseline.baseline === true && baseline.events.length === 0, 'Mindustry 首次长轮询把历史事件当基线（不冒充“刚发生”）');

  // 复盘无事实：如实未实现，不编造
  const emptyRecapMock = createMindMock({ recapEmpty: true });
  const mindEmpty = createMindustryAdapter({ env: { GENZAI_MINDUSTRY_TOKEN: 'mindustry-test-token-456' }, config: {}, fetch: emptyRecapMock.fetch });
  const emptyRecap = await mindEmpty.recap({});
  ok(emptyRecap.ok === false && emptyRecap.code === 'GAME_RECAP_NOT_IMPLEMENTED', 'Mindustry 复盘无事实 → GAME_RECAP_NOT_IMPLEMENTED');

  // 截图成功路径
  const shotMock = createMindMock({ screenshot: 'ok' });
  const mindShot = createMindustryAdapter({ env: { GENZAI_MINDUSTRY_TOKEN: 'mindustry-test-token-456' }, config: {}, fetch: shotMock.fetch });
  const shot = await mindShot.look({ note: '核心' });
  ok(shot.ok === true && shot.available === true && shot.media.path.endsWith('.png'), 'Mindustry 桌面模式 look 返回截图路径（不读文件）');
}

// ── 6. game-runtime：适配器入会话 / 先停后归档再复盘 / 事实落盘 ─────────────
{
  const chDir = tmpDir('char');
  const workspace = tmpDir('workspace');
  const configOn = {
    subsystems: {
      game: { enabled: true, autoStartOnDetect: true, maxSessionMinutes: 180, idleStopMinutes: 10, recapOnClose: true },
    },
  };
  const configOff = { subsystems: { game: { enabled: false } } };
  const calls = [];
  const fakeSessions = {
    async ensureSession(opts) { calls.push(['ensure', opts.sessionId]); return { ok: true, sessionId: opts.sessionId, created: true }; },
    async prompt(id, text) { calls.push(['prompt', id, text]); return { ok: true }; },
    async cancel(id) { calls.push(['cancel', id]); return { ok: true }; },
    async archive(id) { calls.push(['archive', id]); return { ok: true }; },
  };
  let adapterPayloads = [];
  const makeRuntime = (config = configOn, extra = {}) => createGameRuntime({
    getConfig: () => config,
    sessions: fakeSessions,
    character: () => ({ id: 'c1', name: '角色' }),
    characterDir: chDir,
    pluginLog: () => {},
    projectRoot: workspace,
    workspacePath: workspace,
    env: { GENZAI_GAME_FAKE: '1' },
    probe: async () => ({ mc: { port: 8765, listening: true, error: '' }, mindustry: { port: 17800, listening: false, error: '' } }),
    createAdapter: (payload) => { adapterPayloads.push(payload); return createFakeGameClient({ game: payload.game }); },
    ...extra,
  });

  const off = makeRuntime(configOff);
  const denied = await off.startSession('mc');
  ok(denied.ok === false && denied.code === 'GAME_DISABLED', 'runtime：enabled=false 不启动');
  ok(adapterPayloads.length === 0, 'runtime：关闭时连适配器都不建');

  adapterPayloads = [];
  const rt = makeRuntime();
  const started = await rt.startSession('mc', { kickoff: true });
  ok(started.ok === true && started.adapter?.kind === 'fake', 'runtime：起会话后带上适配器（fake 注入）');
  ok(rt.runtime.session?.adapter?.kind === 'fake' && rt.status().adapter?.kind === 'fake', 'runtime：适配器实例放进 runtime.session 与 status');
  ok(adapterPayloads[0]?.game === 'mc' && adapterPayloads[0]?.fake === true, 'runtime：适配器工厂收到 game/fake');
  const fakeAdapter = rt.runtime.session.adapter;
  const before = fakeAdapter.state.events.length;
  await sleep(60);
  ok(calls.some((item) => item[0] === 'prompt' && item[2].includes('游戏简报')), 'runtime：kickoff 用 brief 摘要发给游戏会话');
  ok(rt.status().lastBrief?.summary?.length > 0, 'runtime：status 记录 lastBrief（事实摘要）');
  ok(fakeAdapter.state.events.length >= before, 'runtime：kickoff 不伪造事件');

  const stopped = await rt.stop({ reason: 'owner' });
  ok(stopped.ok === true && rt.status().activeGame === '', 'runtime：stop 归零活跃态');
  const cancelIndex = calls.findIndex((item) => item[0] === 'cancel');
  const archiveIndex = calls.findIndex((item) => item[0] === 'archive');
  ok(cancelIndex >= 0 && archiveIndex > cancelIndex, 'runtime：先停会话（cancel）再归档（archive）');
  ok(stopped.recap?.ok === true && stopped.recap.saved === true, 'runtime：stop 用事实生成复盘并落盘');
  ok(stopped.recap.recap?.facts && stopped.recap.recap.facts.events >= 1, 'runtime：复盘带事实计数');
  ok(stopped.recap.memoryHint === GAME_RECAP_MEMORY_HINT, 'runtime：复盘带“写进长期记忆”的提示（不调 LLM）');
  const recapDir = path.join(chDir, ...GAME_RECAP_SUBDIR);
  const recapFiles = fs.readdirSync(recapDir).filter((name) => name.startsWith('recap-') && name.endsWith('.json'));
  ok(recapFiles.length === 1, 'runtime：复盘落 data/characters/<id>/subsystems/game/recap-*.json（临时目录）');
  const saved = JSON.parse(fs.readFileSync(path.join(recapDir, recapFiles[0]), 'utf8'));
  ok(saved.characterId === 'c1' && saved.game === 'mc' && saved.memoryHint === GAME_RECAP_MEMORY_HINT, 'runtime：复盘文件带角色/游戏/记忆提示');
  ok(!J(saved).includes('"rawEvents"') && !J(saved.recap).includes('world-join'), 'runtime：复盘文件不存原始事件流');
  ok(fs.existsSync(path.join(recapDir, 'history.jsonl')), 'runtime：复盘追加 history.jsonl');
  const historyLine = JSON.parse(fs.readFileSync(path.join(recapDir, 'history.jsonl'), 'utf8').trim().split('\n').at(-1));
  ok(historyLine.game === 'mc' && historyLine.result === '练习局（假服务）', 'runtime：history 只存摘要/结果');

  // 无事实：不编造、不落盘（换一个空临时目录）
  const emptyCharDir = tmpDir('char-empty');
  const noFactsPayloads = [];
  const rtNoFacts = createGameRuntime({
    getConfig: () => configOn,
    sessions: fakeSessions,
    character: () => ({ id: 'c2', name: '角色' }),
    characterDir: emptyCharDir,
    pluginLog: () => {},
    projectRoot: workspace,
    workspacePath: workspace,
    env: {},
    createAdapter: (payload) => {
      noFactsPayloads.push(payload);
      return {
        game: payload.game, kind: 'stub', fake: false,
        status: () => ({ ok: true, connected: true }),
        brief: () => ({ ok: false, code: 'GAME_UNAVAILABLE', error: '测试桩：不可用' }),
        recap: () => ({ ok: false, code: 'GAME_RECAP_NOT_IMPLEMENTED', error: '没有事实' }),
        dispose: () => {},
      };
    },
  });
  await rtNoFacts.startSession('mc', { kickoff: false });
  const noFacts = await rtNoFacts.recap({ game: 'mc' });
  ok(noFacts.ok === false && noFacts.code === 'GAME_RECAP_NOT_IMPLEMENTED', 'runtime：没有事实 → GAME_RECAP_NOT_IMPLEMENTED（501）');
  const noFactsStop = await rtNoFacts.stop({ reason: 'owner' });
  ok(noFactsStop.recap?.ok === false && noFactsStop.recap.code === 'GAME_RECAP_NOT_IMPLEMENTED', 'runtime：关会话也不编造复盘');
  const emptyDir = path.join(emptyCharDir, ...GAME_RECAP_SUBDIR);
  ok(!fs.existsSync(emptyDir) || fs.readdirSync(emptyDir).length === 0, 'runtime：无事实时不落任何复盘文件');

  // 同一时间只活跃一个 + 切换时适配器随之替换
  const rtSwitch = makeRuntime();
  await rtSwitch.startSession('mc');
  const mcAdapter = rtSwitch.runtime.session.adapter;
  await rtSwitch.switchTo('mindustry');
  ok(rtSwitch.status().activeGame === 'mindustry' && rtSwitch.runtime.session.adapter.game === 'mindustry', 'runtime：切换游戏替换适配器');
  ok(rtSwitch.runtime.session.adapter !== mcAdapter, 'runtime：旧适配器已释放、新会话用新实例');
  await rtSwitch.stop({ reason: 'owner' });
}

// ── 7. mcp-game-server 接线 ────────────────────────────────────────────────
{
  const fakeServer = createGameServer({ game: 'mc', fake: true });
  ok(fakeServer.game === 'mc' && fakeServer.fake === true && fakeServer.client.kind === 'fake', 'MCP：fake 模式客户端是假服务');
  const status = fakeServer.client.status();
  ok(status.ok === true && status.fake === true, 'MCP：假服务 status 同步返回');
  const realEnv = createGameServer({ game: 'mc', env: {} });
  ok(realEnv.client.kind === 'mc' && realEnv.client.fake === false, 'MCP：无 fake 环境建真实 MC 客户端（不连网）');
  const noToken = await realEnv.client.status();
  ok(noToken.code === 'GAME_MC_TOKEN_MISSING', 'MCP：真实客户端缺 token 给明确 code');
  ok(typeof realEnv.cancel === 'function' && typeof realEnv.dispose === 'function', 'MCP：暴露 cancel/dispose');
  const unknown = dispatchGameAction({ action: 'dance', game: 'mc', fake: true });
  ok(unknown.ok === false && unknown.code === 'GAME_ACTION', 'MCP：未知工具动作仍拒绝');
  const legacy = dispatchGameAction({ action: 'status', game: 'mc', fake: false });
  ok(legacy.ok === false && legacy.code === 'GAME_NOT_IMPLEMENTED', 'MCP：没有 client 的旧路径不假成功');
  const summary = summarizeGameData({ ok: true, game: 'mindustry', connected: true, world: 'Ancient Caldera', mode: 'teammate', brief: '第 3 波 42 秒后到；铜 200' });
  ok(summary.length <= GAME_SUMMARY_MAX_CHARS && summary.includes('Ancient Caldera'), 'MCP：摘要 ≤250 字且带事实');
  const failSummary = summarizeGameData({ ok: false, code: 'GAME_MC_TOKEN_MISSING', error: '没有 token', hint: '让主人重发' });
  ok(failSummary.includes('GAME_MC_TOKEN_MISSING') && failSummary.length <= GAME_SUMMARY_MAX_CHARS, 'MCP：失败摘要带 code');
  const serverSource = fs.readFileSync(path.join(ROOT, 'src', 'mcp-game-server.js'), 'utf8');
  ok(!/robotjs|nut-js|iohook|child_process/.test(serverSource), 'MCP：不引入键鼠/进程模拟');
  ok(serverSource.includes('game-adapters') && serverSource.includes('dispatchGameAction'), 'MCP：真实路由接到 game-adapters');
}

// ── 8. 适配器目录静态边界 ──────────────────────────────────────────────────
{
  const files = fs.readdirSync(ADAPTER_DIR).filter((name) => name.endsWith('.js')).sort();
  ok(J(files) === J(['common.js', 'fake.js', 'index.js', 'mc.js', 'mindustry.js']), '适配器目录只有预期文件', files.join(','));
  const allSource = files.map((name) => fs.readFileSync(path.join(ADAPTER_DIR, name), 'utf8')).join('\n');
  ok(!/child_process|execFile|spawnSync/.test(allSource), '适配器不 spawn 任何进程');
  ok(!/sendInputEvent|robotjs|nut-js|iohook/.test(allSource), '适配器不模拟键鼠');
  ok(!/readFileSync\([^)]*mcp_tokens\.json/.test(allSource), '适配器不读只有 hash 的 mcp_tokens.json');
  ok(!/dpapi|windows-dpapi/i.test(allSource), '适配器不碰 DPAPI/本机密钥库');
  ok(allSource.includes('GENZAI_NUMEN_BRAIN_TOKEN') && allSource.includes('GENZAI_MINDUSTRY_TOKEN'), 'token 只从环境/显式配置读');
  ok(!/console\.log|console\.error/.test(allSource), '适配器不在主路径打日志（token 不进 stdout）');
}

for (const dir of tmpDirs) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-game-adapters 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-game-adapters 通过（全离线：mock HTTP/WS，零外网、零游戏进程、零存档）');
