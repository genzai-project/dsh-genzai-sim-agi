// @domain config-security,bridge
// P73-S5 R13–R16：微信运行时全链路（mock helper + 假 DSH）：私聊/群聊/三名单/静默/去抖合并/忙时排队/续接短提示/
// 上下文提醒与强制交接/预设指纹退役/看门狗/关停恢复/重启续拉/令牌轮换吊销/主循环派单/小助手托管(假 spawn)/概览脱敏。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createMockHelper } from './fixtures/wechat/mock-helper.mjs';
import { createWechatToolService } from '../src/bridge/wechat/tool-service.js';
import {
  createWechatRuntime, WECHAT_DEBOUNCE_MS, emptyWechatRuntimeState, normalizeWechatRuntimeState,
} from '../src/bridge/wechat/runtime.js';
import {
  buildWechatWakePrompt, buildWechatContinuationPrompt, buildWechatSnapshotText, wechatSceneForWake, buildWechatHandoffSummary,
} from '../src/bridge/wechat/prompt.js';
import {
  createWechatHelperSupervisor, buildHelperSpawnPlan, helperBackoffMs, maskWechatAccount,
  HELPER_TIMEOUT_STRIKES, HELPER_UNREACHABLE_STRIKES, HELPER_TRANSIENT_GRACE_MS,
} from '../src/bridge/wechat/helper-supervisor.js';
import { createWechatOverviewRoutes } from '../src/bridge/wechat/overview-routes.js';
import { appendWechatNote } from '../src/wechat-notes.js';
import { patchDesiredHandoff, readDesiredHandoff } from '../src/subsystems/state.js';
import { appendContextHandoff } from '../src/context-handoffs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const STRANGER = 'wxid_stranger_fixture';
const BAD = 'wxid_bad_fixture';
const GROUP = '10001@chatroom';
const GROUP2 = '20002@chatroom';
const KEY_OWNER = `wechat:${ACCOUNT}:private:${OWNER}`;
const KEY_GROUP = `wechat:${ACCOUNT}:group:${GROUP}`;
const T0 = 1_800_000_000_000;

let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };
const includes = (text, part, label) => { checks += 1; assert.ok(String(text).includes(part), `${label}：应包含 ${JSON.stringify(part)}`); };
const notIncludes = (text, part, label) => { checks += 1; assert.ok(!String(text).includes(part), `${label}：不应包含 ${JSON.stringify(part)}`); };

const tempDirs = [];
const helpers = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s5-runtime-${prefix}-`));
  assert.ok(dir.startsWith(os.tmpdir()) && path.basename(dir).startsWith('genzai-s5-runtime-'), '临时目录必须从 TEMP 派生');
  tempDirs.push(dir);
  return dir;
}
function writeHelperState(dir, helper) {
  const wechatDir = path.join(dir, 'wechat');
  fs.mkdirSync(wechatDir, { recursive: true });
  fs.writeFileSync(path.join(wechatDir, 'helper.json'), JSON.stringify({
    host: '127.0.0.1', port: helper.port, token: helper.token, pid: process.pid,
    version: '0.1.0-mock', protocolVersion: 1, startedAt: new Date().toISOString(), adapter: 'mock', simulated: true,
  }, null, 2), { mode: 0o600 });
}
function cleanup() {
  for (const h of helpers) { try { void h.stop(); } catch {} }
  for (const dir of tempDirs) {
    try {
      assert.ok(dir.startsWith(os.tmpdir()) && path.basename(dir).startsWith('genzai-s5-runtime-'), '只删自己的临时目录');
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function baseConfig(patch = {}) {
  const cfg = {
    ownerQQ: '10001',
    dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
    characterHome: { enabled: true, memoryEnabled: true },
    subsystems: { wechat: { enabled: true, mode: 'ondemand', model: '', effort: '', preset: 'genzai-wechat', contextBudgetTokens: 300000, forceAtTokens: 350000, handoffEnabled: true, maxWakeChars: 60000 } },
    wechat: {
      admin: [OWNER], allow: { private: [FRIEND], groups: [GROUP] }, deny: { users: [] },
      group: { requireAt: true, names: ['小助手'], aliases: ['小助'] },
      helper: { autoStart: true, pythonPath: 'python', startTimeoutMs: 15000, healthIntervalMs: 10000, healthTimeoutMs: 1500, restartBackoffMs: 3000, maxRestarts: 3 },
    },
  };
  const merge = (target, src) => {
    for (const [k, v] of Object.entries(src || {})) {
      if (v && typeof v === 'object' && !Array.isArray(v)) { target[k] = merge({ ...(target[k] || {}) }, v); }
      else target[k] = v;
    }
    return target;
  };
  merge(cfg, patch);
  return cfg;
}

function makeFakeDsh() {
  const calls = { create: [], rename: [], selectModel: [], prompt: [], archive: [], follow: [], forget: [], list: [] };
  // live = 当前 DSH 实例里仍存在的会话 id（模拟 DSH 重启后旧会话消失：清空/删除即可）。
  const state = { seq: 0, notFoundOnce: false, live: new Set(), listFails: false };
  const api = {
    workspace: {
      archiveSession: async (arg) => { calls.archive.push(arg); return { result: { ok: true, value: {} } }; },
    },
    sessions: {
      create: async (arg) => {
        calls.create.push(arg);
        state.seq += 1;
        const sessionId = `sess-wx-${state.seq}`;
        state.live.add(sessionId);
        return { result: { ok: true, value: { sessionId } } };
      },
      rename: async (arg) => { calls.rename.push(arg); return { result: { ok: true, value: {} } }; },
      selectModel: async (arg) => {
        calls.selectModel.push(arg);
        if (state.notFoundOnce) { state.notFoundOnce = false; return { result: { ok: false, error: { code: 'session/not-found', message: 'session not found' } } }; }
        return { result: { ok: true, value: { selected: { provider: arg.provider, model: arg.model, reasoningEffort: arg.reasoningEffort || 'default' } } } };
      },
      prompt: async (arg) => { calls.prompt.push(arg); return { result: { ok: true, value: {} } }; },
      list: async (arg) => {
        calls.list.push(arg ?? {});
        if (state.listFails) throw new Error('sessions.list unavailable (fake)');
        return { result: { ok: true, value: { items: [...state.live].map((sessionId) => ({ sessionId, agentPreset: 'genzai-wechat' })) } } };
      },
    },
    events: { follow: (id) => calls.follow.push(id), forget: (id) => calls.forget.push(id), mux: null },
  };
  return { api, calls, dshState: state };
}

async function makeWorld({ patch = {}, helperOptions = {}, debounceMs = 1000, turnTimeoutMs = 60000, random = () => 0.5, fingerprint = 'fp-1', extraDeps = {} } = {}) {
  const tmp = tempDir('world');
  const cfg = baseConfig(patch);
  const charDir = path.join(tmp, 'characters', 'char-a');
  fs.mkdirSync(charDir, { recursive: true });
  fs.writeFileSync(path.join(charDir, 'profile.json'), JSON.stringify({ version: 1, displayName: '小A', qq: { account: '' }, wechat: { account: ACCOUNT }, bili: { accountControl: false } }), 'utf8');
  const chars = [{ id: 'char-a', name: '小A', dir: charDir }];
  const listCharacters = () => chars;
  const readProfile = (arg) => { const dir = typeof arg === 'string' ? arg : arg?.dir; try { return JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')); } catch { return null; } };
  const helper = await createMockHelper({ expectedAccount: ACCOUNT, includeFixtureMessages: false, ...helperOptions });
  helpers.push(helper);
  writeHelperState(tmp, helper);
  const svc = createWechatToolService({ dataRoot: tmp, getWechatConfig: () => cfg.wechat });
  const { api, calls, dshState } = makeFakeDsh();
  const clock = { t: T0 };
  const fp = { value: fingerprint };
  const rng = { value: typeof random === 'function' ? random() : 0.5 };
  const makeRuntime = (overrides = {}) => createWechatRuntime({
    dataRoot: tmp, stateDir: path.join(tmp, 'state'), getConfig: () => cfg, svc, api,
    listCharacters, readProfile, now: () => clock.t, random: () => rng.value,
    debounceMs, turnTimeoutMs, readFingerprints: () => ({ wechat: fp.value }),
    ensureWorkspaceFn: async () => 'ws-wechat-1', helperSupervisor: null, log: () => {}, ...overrides,
  });
  const runtime = makeRuntime(extraDeps);
  const push = (chatId, over = {}) => {
    const msg = {
      msgId: over.msgId || `m-${chatId}-${Math.random().toString(36).slice(2, 8)}`,
      chatId, chatType: chatId.endsWith('@chatroom') ? 'group' : 'private',
      senderId: over.senderId || (chatId.endsWith('@chatroom') ? FRIEND : chatId),
      senderName: over.senderName || '朋友', text: over.text || '在吗', timestamp: over.timestamp ?? clock.t,
      mentionedMe: over.mentionedMe === true, quotedMe: over.quotedMe === true, quote: over.quote ?? null, media: over.media ?? [],
      ...over,
    };
    helper.pushMessage(chatId, msg);
    return msg;
  };
  const tick = async () => runtime.tick();
  const advance = (ms) => { clock.t += ms; };
  const promptTexts = () => calls.prompt.map((item) => item.content?.[0]?.text || '');
  const lastPrompt = () => promptTexts().at(-1) || '';
  const tokenOf = (text) => (/【会话令牌】(wxs_[A-Za-z0-9_-]+)/.exec(String(text || '')) || [])[1] || '';
  const endTurn = (sessionId, text, usage) => {
    runtime.handleSessionEvent(sessionId, { type: 'turn/start', data: { turn: 't' } });
    if (text || usage) runtime.handleSessionEvent(sessionId, { type: 'assistant/message', data: { turn: 't', message: { content: [{ type: 'text', text: text || '好的' }] }, usage: usage || { cacheMiss: 1000, output: 20 } } });
    runtime.handleSessionEvent(sessionId, { type: 'turn/end', data: { turn: 't', reason: 'complete' } });
  };
  return { tmp, cfg, charDir, svc, api, calls, dshState, clock, fp, rng, runtime, makeRuntime, helper, push, tick, advance, promptTexts, lastPrompt, tokenOf, endTurn, readProfile, listCharacters };
}

try {
  // ══ 0. 纯函数：状态归一 / prompt 场景 / 快照 / 手写交接摘要 / 小助手计划 ══════════
  {
    const empty = emptyWechatRuntimeState();
    ok(empty.version === 1 && empty.chats && empty.dedupe && empty.counters.woke === 0, '空运行态形状');
    const norm = normalizeWechatRuntimeState({ chats: { bad: {}, [KEY_OWNER]: { name: '主人', history: [{ msgId: 'x' }], turn: { sessionId: 's', batch: [{ msgId: 'b' }] } } }, dedupe: { a: 5, b: 'x' } });
    ok(Boolean(norm.chats[KEY_OWNER]) && !norm.chats.bad && norm.chats[KEY_OWNER].history.length === 1 && norm.chats[KEY_OWNER].turn.sessionId === 's', '归一保留合法会话、丢弃非法 key');
    eq(Object.keys(norm.dedupe), ['a'], '去重表只留数字时间');
    const now = T0;
    const snap = buildWechatSnapshotText({
      key: KEY_GROUP, chatName: '测试群', chatType: 'group', reason: 'mention_at',
      batch: [{ msgId: 'g2', senderId: FRIEND, senderName: '朋友', text: '@小助手 看这个', timestamp: now, mentionedMe: true }],
      recent: [{ msgId: 'g1', senderId: FRIEND, senderName: '朋友', text: '前情', timestamp: now - 1000 }, { msgId: 'g2', senderId: FRIEND, senderName: '朋友', text: 'dup', timestamp: now }],
    });
    includes(snap, 'g2', '快照含 msgId'); includes(snap, '朋友', '快照含发言人名'); includes(snap, '@小助手 看这个', '快照含正文');
    includes(snap, '【近期上下文】', '快照含近期上下文'); includes(snap, '前情', '近期上下文含前文'); notIncludes(snap, 'dup', '近期上下文去重本次消息');
    includes(snap, '唤醒原因：mention_at', '快照含 reason');
    ok(wechatSceneForWake('mention_at') === 'called' && wechatSceneForWake('mention_at', { first: true }) === 'first' && wechatSceneForWake('command') === 'command' && wechatSceneForWake('catchup') === 'catchup' && wechatSceneForWake('continue:new') === 'continue', '原因码 → 场景映射');
    const hs = buildWechatHandoffSummary({ lastUser: '周末去哪玩', lastAssistant: '我查一下天气', next: '' });
    ok(hs.includes('上一段最后听到') && hs.includes('周末去哪玩') && hs.includes('上一段最后说') && hs.includes('下一步'), '兜底交接摘要含最后听到/最后说/下一步');
    const plan = buildHelperSpawnPlan({ pythonPath: 'D:/py/python.exe', repoRoot: 'R', dataRoot: 'D', expectedAccount: ACCOUNT, env: {} });
    eq(plan.command, 'D:/py/python.exe', 'spawn 命令 = pythonPath');
    ok(plan.args[0] === path.join('R', 'wechat-helper', 'server.py') && plan.args.includes('--adapter') && plan.args.includes('vendor') && plan.args.includes('--expected-account') && plan.args[plan.args.indexOf('--expected-account') + 1] === ACCOUNT && plan.args[plan.args.indexOf('--data-dir') + 1] === path.join(path.resolve('D'), 'wechat') && plan.args[plan.args.indexOf('--log-file') + 1] === path.join(path.resolve('D'), 'wechat', 'logs', 'helper.log'), 'README §7 参数齐全（vendor/data-dir/expected-account/log-file）');
    ok(plan.options.shell === false && plan.options.windowsHide === true && plan.options.stdio[0] === 'ignore' && plan.options.env.PYTHONUNBUFFERED === '1', 'spawn 不经 shell、隐藏窗口、只开管道');
    ok(helperBackoffMs(3000, 1) === 3000 && helperBackoffMs(3000, 2) === 6000 && helperBackoffMs(3000, 3) === 12000 && helperBackoffMs(3000, 99) === 600000, '指数退避封顶 10 分钟');
    ok(maskWechatAccount('wxid_abcdef') === 'wxid***ef' && maskWechatAccount('abc') === 'a***c' && maskWechatAccount('') === '', '账号打码');
  }

  // ══ 1. 私聊管理员：入站→去抖→首次唤醒→prompt 内容→回复回流→事件/用量→续接→轮换令牌→概览 ══
  {
    const w = await makeWorld({ turnTimeoutMs: 120000 });
    const note = appendWechatNote(w.charDir, KEY_OWNER, { term: '约饭', meaning: '一起吃饭', section: 'word', confirmed: true });
    ok(note.ok === true, '预置小抄');
    w.push(OWNER, { msgId: 'm1', senderId: OWNER, senderName: '主人', text: '在吗？今晚吃什么呀', timestamp: w.clock.t });
    let r = await w.tick();
    ok(r.ok === true && r.enabled === true && r.polled === 1 && r.woke.length === 0, '首 tick 只轮询不去抖唤醒');
    eq(w.calls.prompt.length, 0, '去抖窗口内不投递');
    const dbg1 = w.runtime._debug();
    ok(dbg1.state.chats[KEY_OWNER].wake.dueAt === w.clock.t + 1000, '唤醒排期 = now + debounceMs（1000）');
    w.advance(500); await w.tick();
    eq(w.calls.prompt.length, 0, '窗口未到不投递');
    w.advance(600); r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].scene === 'first' && r.woke[0].continuing === false, '去抖到点 → 首次完整唤醒');
    eq(w.calls.prompt.length, 1, '只投递一次');
    const p1 = w.lastPrompt();
    for (const part of ['【微信】', '我是小A的微信面', '【本次消息快照】', 'm1', '主人', '在吗？今晚吃什么呀', '【会话令牌】wxs_', '【角色令牌】', '【本会话小抄】', '约饭=一起吃饭', '【醒来 · 首次】', '本次要处理的新消息 1 条']) includes(p1, part, '首次唤醒提示');
    notIncludes(p1, 'ROLE卡', '无模板占位残留');
    eq(w.calls.create.length, 1, '创建一个 DSH 会话');
    eq(w.calls.create[0], { workspaceId: 'ws-wechat-1', agentPreset: 'genzai-wechat' }, 'sessions.create 形状 workspaceId+agentPreset:genzai-wechat');
    ok(w.calls.rename[0].sessionId === 'sess-wx-1' && w.calls.rename[0].title.includes('小A'), '会话标题含角色名');
    ok(w.calls.follow.includes('sess-wx-1'), 'follow 新会话');
    ok(w.calls.selectModel.some((c) => c.sessionId === 'sess-wx-1' && c.provider === 'deepseek-official' && c.model === 'deepseek-flash'), '应用默认模型（空配置走现状默认）');
    ok(w.calls.prompt[0].sessionId === 'sess-wx-1' && w.calls.prompt[0].mode === 'queue' && w.calls.prompt[0].content[0].type === 'text', 'sessions.prompt 形状');
    const sf = JSON.parse(fs.readFileSync(path.join(w.tmp, 'state', 'wechat-sessions.json'), 'utf8'));
    ok(sf.sessions[KEY_OWNER].sessionId === 'sess-wx-1' && sf.sessions[KEY_OWNER].preset === 'genzai-wechat' && sf.sessions[KEY_OWNER].fingerprint === 'fp-1', '独立会话映射文件落盘（preset/指纹）');
    const rf = JSON.parse(fs.readFileSync(path.join(w.tmp, 'state', 'wechat-runtime.json'), 'utf8'));
    ok(rf.chats[KEY_OWNER].history.length === 1 && rf.chats[KEY_OWNER].unread.length === 0 && rf.chats[KEY_OWNER].history[0].msgId === 'm1' && rf.chats[KEY_OWNER].cursor !== undefined, '独立运行态：历史/游标落盘、未读已清');
    ok(rf.chats[KEY_OWNER].turn && rf.chats[KEY_OWNER].turn.sessionId === 'sess-wx-1', '在途回合落盘（重启恢复用）');
    const token1 = w.tokenOf(p1);
    ok(/^wxs_/.test(token1), 'prompt 里能取出会话令牌');
    const v1 = w.svc.verifyWechatSessionToken(token1, { touch: false });
    ok(v1.ok === true && v1.record.key === KEY_OWNER && v1.record.characterId === 'char-a', '会话令牌只绑定当前 key+角色');
    // 模型通过 wx_reply（S4 发送链）回复 → mock helper 收到
    const rep = await w.svc.sendReply({ token: token1, text: '好呀，吃面' });
    ok(rep.ok === true && rep.sent === 1, 'wx 发送链回复成功');
    eq(w.helper.state.sent.length, 1, 'mock helper 收到发送请求');
    ok(w.helper.state.sent[0].chatId === OWNER && w.helper.state.sent[0].text === '好呀，吃面' && w.helper.state.sent[0].kind === 'text', '发送目标/正文/类型正确');
    // 事件：回合完成 + usage 累计
    w.runtime.handleSessionEvent('sess-wx-1', { type: 'turn/start', data: { turn: 't1' } });
    w.runtime.handleSessionEvent('sess-wx-1', { type: 'assistant/message', data: { turn: 't1', message: { content: [{ type: 'text', text: '好呀，吃面' }] }, usage: { cacheMiss: 1000, output: 50 } } });
    r = w.runtime.handleSessionEvent('sess-wx-1', { type: 'turn/end', data: { turn: 't1', reason: 'complete' } });
    ok(r.ok === true && r.reason === 'complete', 'turn/end 完成');
    const dbg2 = w.runtime._debug().state.chats[KEY_OWNER];
    ok(dbg2.turn === null && dbg2.turns === 1 && dbg2.turnUsage === 1050 && dbg2.lastAssistantText === '好呀，吃面', '回合结束：清在途、累计 turns/用量/最后助手文本');
    ok(w.runtime._debug().state.counters.turnsCompleted === 1, '计数 turnsCompleted');
    // 续接：新消息 → 短提示（同会话续聊） + 令牌轮换
    w.advance(2000);
    w.push(OWNER, { msgId: 'm2', senderId: OWNER, senderName: '主人', text: '那吃拉面吧', timestamp: w.clock.t });
    await w.tick(); w.advance(1100); r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].continuing === true && r.woke[0].sessionId === 'sess-wx-1', '同一会话续接、不新建会话', JSON.stringify(r.woke));
    const p2 = w.lastPrompt();
    includes(p2, '【续接纪律】', '续接短提示纪律');
  includes(p2, '【精简开场】', 'spine-continue 段');
    includes(p2, 'm2', '续接快照含新消息'); includes(p2, '【会话令牌】wxs_', '续接仍带令牌');
  includes(p2, '【微信边界】', 'P74-R20：续接仍带安全边界（不重读框架/工具）');
    notIncludes(p2, '【这次醒来怎么做】', '续接不重读醒来步骤');
    includes(p2, '【本会话小抄】', '续接保留一行小抄摘要（运行必需）');
    eq(w.calls.create.length, 1, '续接不新建 DSH 会话');
    const token2 = w.tokenOf(p2);
    ok(token2 && token2 !== token1, '续接重签新令牌');
    ok(w.svc.verifyWechatSessionToken(token1, { touch: false }).ok === false, '旧令牌轮换后失效');
    ok(w.svc.verifyWechatSessionToken(token2, { touch: false }).ok === true, '新令牌有效');
    w.endTurn('sess-wx-1', '好，拉面', { cacheMiss: 900, output: 30 });
    // 群聊：普通消息不醒但入历史；@ 后醒且带前文；不泄私聊
    w.advance(2000);
    w.push(GROUP, { msgId: 'g1', senderId: FRIEND, senderName: '朋友', text: '今天中午吃什么', timestamp: w.clock.t });
    await w.tick(); w.advance(1100); r = await w.tick();
    eq(w.calls.prompt.length, 2, '群普通消息不唤醒（默认自由插话关）');
    let gchat = w.runtime._debug().state.chats[KEY_GROUP];
    ok(gchat.history.length === 1 && gchat.unread.length === 1 && gchat.wake === null, '群普通消息入历史/未读但不排唤醒');
    ok(w.runtime._debug().state.counters.notAddressed === 1, 'notAddressed 计数');
    w.push(GROUP, { msgId: 'g2', senderId: FRIEND, senderName: '朋友', text: '@小助手 帮我看看', mentionedMe: true, timestamp: w.clock.t });
    await w.tick(); w.advance(1100); r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].key === KEY_GROUP && r.woke[0].scene === 'called' && r.woke[0].continuing === false, '@ 群消息 → 被叫唤醒', JSON.stringify(r.woke) + ' chats=' + Object.keys(w.runtime._debug().state.chats).join(','));
    const pg = w.lastPrompt();
    includes(pg, 'g2', '群唤醒快照含 @ 消息'); includes(pg, 'g1', '群唤醒快照含前文普通消息'); includes(pg, '【醒来 · 被叫】', '场景段：被叫');
    includes(pg, '10001@chatroom', '群会话 key 写进状态');
    notIncludes(pg, '今晚吃什么呀', '群提示不泄私聊正文'); notIncludes(pg, '[m1]', '群提示不泄私聊 msgId'); notIncludes(pg, '约饭', '群提示不泄私聊小抄');
    ok(w.calls.create.length === 2 && w.calls.rename[1].title.includes('小A'), '群聊独立 DSH 会话');
    w.endTurn('sess-wx-2', '我看看', { cacheMiss: 500, output: 10 });
    // 概览脱敏
    const ov = w.runtime.overview();
    ok(ov.ok === true && ov.enabled === true && ov.account.bound === true && ov.binding.characterId === 'char-a', 'overview 基本形状');
    ok(ov.account.masked === 'wxid***re' && ov.binding.accountMasked === 'wxid***re', 'overview 账号打码');
    ok(ov.runtime.sessions === 2 && ov.runtime.chats >= 2 && ov.runtime.unread === 0 && ov.runtime.activeTurns === 0, 'overview 会话/聊天/未读/在途计数');
    ok(ov.runtime.counters.woke >= 3 && ov.runtime.counters.turnsCompleted === 3, 'overview 计数');
    ok(ov.lastChannel && ov.lastChannel.channel === 'bg-window' && ov.lastChannel.foregroundTouched === false && ov.foregroundTouched.last === false && ov.foregroundTouched.count === 0, 'overview 最近发送通道与 foregroundTouched（来自审计）');
    const ovJson = JSON.stringify(ov);
    notIncludes(ovJson, token1, 'overview 不含会话令牌1'); notIncludes(ovJson, token2, 'overview 不含会话令牌2'); notIncludes(ovJson, 'wxs_', 'overview 不含 wxs_ 令牌');
    notIncludes(ovJson, '今晚吃什么呀', 'overview 不含正文'); notIncludes(ovJson, OWNER, 'overview 不含完整 wxid'); notIncludes(ovJson, '拉面', 'overview 不含回复正文');
    const auditText = fs.readFileSync(path.join(w.tmp, 'wechat', 'audit.jsonl'), 'utf8');
    notIncludes(auditText, token1, '审计不含令牌'); notIncludes(auditText, '好呀，吃面', '审计不含发送正文'); notIncludes(auditText, '今晚吃什么呀', '审计不含入站正文'); notIncludes(auditText, OWNER, '审计不含完整 wxid');
    includes(auditText, '"action":"wake"', '审计记录了唤醒动作（无正文/令牌）');
  }

  // ══ 2. 三名单/触发/自由插话状态 ══════════════════════════════════════════════════
  {
    const w = await makeWorld({ patch: { wechat: { deny: { users: [BAD] }, group: { freeChat: { enabled: false, chance: 1, cooldownSec: 30, maxRepliesPerMinute: 2 } } } }, random: () => 0.01 });
    // 2.1 普通群消息：不醒、入历史
    w.push(GROUP, { msgId: 'p1', text: '普通消息', senderId: FRIEND, senderName: '朋友' });
    await w.tick(); w.advance(1100); let r = await w.tick();
    eq(r.woke.length, 0, '自由插话默认关：普通群消息不唤醒');
    eq(w.runtime._debug().state.chats[KEY_GROUP].history.length, 1, '普通群消息入历史');
    // 2.2 黑名单成员在群里 @ 也不醒、不进历史；只记计数/审计
    w.push(GROUP, { msgId: 'b1', text: '@小助手 黑名单', senderId: BAD, senderName: '坏人', mentionedMe: true });
    await w.tick(); w.advance(1100); r = await w.tick();
    eq(r.woke.length, 0, '黑名单成员 @ 不唤醒');
    const g = w.runtime._debug().state.chats[KEY_GROUP];
    ok(g.history.length === 1 && !g.history.some((m) => m.msgId === 'b1'), '黑名单消息不进历史/模型');
    eq(w.runtime._debug().state.counters.denied, 1, 'denied 计数');
    const audit = fs.readFileSync(path.join(w.tmp, 'wechat', 'audit.jsonl'), 'utf8');
    includes(audit, 'WECHAT_BLACKLISTED', '黑名单审计记码'); notIncludes(audit, '黑名单', '黑名单审计不记正文'); notIncludes(audit, BAD, '审计不含完整 wxid');
    // 2.3 @ / 叫名字 / 引用 三种触发
    w.advance(2000);
    w.push(GROUP, { msgId: 'at1', text: '@小助手 看看', mentionedMe: true, senderId: FRIEND });
    await w.tick(); w.advance(1100); r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].key === KEY_GROUP && r.woke[0].continuing === false, '@ → 醒');
    includes(w.lastPrompt(), '【醒来 · 首次】', '这个微信面的第一次唤醒走首次场景（bootstrap）'); w.endTurn('sess-wx-1', '嗯', { cacheMiss: 100, output: 5 });
    w.advance(2000);
    w.push(GROUP, { msgId: 'name1', text: '小助手在吗', senderId: FRIEND });
    await w.tick(); w.advance(1100); r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].continuing === true, '叫名字 → 醒（同会话续接）');
    includes(w.lastPrompt(), 'name1', '名字唤醒快照');
    w.endTurn('sess-wx-1', '在', { cacheMiss: 100, output: 5 });
    w.advance(2000);
    w.push(GROUP, { msgId: 'q1', text: '这个说得对', quotedMe: true, quote: { msgId: 'at1', senderId: ACCOUNT, senderName: '小助手', text: '我看看', quotedMe: true }, senderId: FRIEND });
    await w.tick(); w.advance(1100); r = await w.tick();
    ok(r.woke.length === 1, '引用她 → 醒');
    includes(w.lastPrompt(), 'q1', '引用唤醒快照'); includes(w.lastPrompt(), '（引用', '快照带引用信息');
    w.endTurn('sess-wx-1', '嗯', { cacheMiss: 100, output: 5 });
    // 2.4 自由插话开：概率命中 → 醒；冷却中不醒；再之后限频
    w.cfg.wechat.group.freeChat.enabled = true;
    w.advance(2000);
    w.push(GROUP, { msgId: 'f1', text: '随便聊聊一', senderId: FRIEND });
    await w.tick();
    ok(w.runtime._debug().state.chats[KEY_GROUP].wake?.reason === 'free_chat', '自由插话 rng 命中 → 排唤醒 free_chat');
    w.advance(1100); r = await w.tick();
    ok(r.woke.length === 1, '自由插话命中 → 唤醒');
    const hitAt = w.clock.t;
    let fc = w.runtime._debug().state.chats[KEY_GROUP].freeChat;
    ok(fc.lastFreeChatAt === hitAt - 1100 + 0 || typeof fc.lastFreeChatAt === 'number', '自由插话 state.lastFreeChatAt 写入');
    ok(fc.freeChatTimes.length === 1, 'freeChatTimes 写入');
    w.endTurn('sess-wx-1', '接一句', { cacheMiss: 100, output: 5 });
    w.advance(1000);
    w.push(GROUP, { msgId: 'f2', text: '冷却期内', senderId: FRIEND });
    await w.tick(); w.advance(1100); r = await w.tick();
    eq(r.woke.length, 0, '冷却期内自由插话不再醒');
    eq(w.runtime._debug().state.chats[KEY_GROUP].history.filter((m) => m.msgId === 'f2').length, 1, '冷却期消息仍入历史');
    const persisted = JSON.parse(fs.readFileSync(path.join(w.tmp, 'state', 'wechat-runtime.json'), 'utf8')).chats[KEY_GROUP].freeChat;
    ok(Array.isArray(persisted.freeChatTimes) && persisted.freeChatTimes.length === 1 && persisted.lastFreeChatAt === fc.lastFreeChatAt, '自由插话状态持久化到运行态文件');
    w.cfg.wechat.group.freeChat.cooldownSec = 0;
    w.cfg.wechat.group.freeChat.maxRepliesPerMinute = 1;
    w.advance(61000); // 让第一条超出 60s 窗口，同时冷却=0
    w.push(GROUP, { msgId: 'f3', text: '限频测试', senderId: FRIEND });
    await w.tick(); w.advance(1100); r = await w.tick();
    ok(r.woke.length === 1, '冷却过后命中一次');
    w.endTurn('sess-wx-1', '嗯', { cacheMiss: 100, output: 5 });
    w.push(GROUP, { msgId: 'f4', text: '马上又被限频', senderId: FRIEND });
    await w.tick(); w.advance(1100); r = await w.tick();
    eq(r.woke.length, 0, '每分钟上限 1：一分钟内第二条不醒');
    ok(w.runtime._debug().state.chats[KEY_GROUP].wake === null, '限频不排唤醒');
    ok(w.runtime._debug().state.chats[KEY_GROUP].unread.some((m) => m.msgId === 'f4'), '限频消息仍入未读/历史');
    eq(w.runtime._debug().state.chats[KEY_GROUP].freeChat.freeChatTimes.length, 1, '限频时不再写 freeChatTimes');
    // 2.5 非白名单私聊：不拉不醒不记
    w.advance(2000);
    w.push(STRANGER, { msgId: 's1', text: '你好陌生人', senderId: STRANGER });
    const beforeSkip = w.runtime._debug().state.counters.skippedChats;
    await w.tick(); w.advance(1100); r = await w.tick();
    ok(w.runtime._debug().state.counters.skippedChats > beforeSkip, '非白名单私聊整段跳过（skippedChats 计数）');
    ok(!w.runtime._debug().state.chats[`wechat:${ACCOUNT}:private:${STRANGER}`], '非白名单会话不进运行态');
    eq(r.woke.length, 0, '非白名单私聊不唤醒');
    // 2.6 管理员私聊豁免白名单
    w.push(OWNER, { msgId: 'admin1', text: '管理员私聊', senderId: OWNER, senderName: '主人' });
    await w.tick(); w.advance(1100); r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].key === KEY_OWNER, '管理员私聊豁免白名单 → 醒');
    w.endTurn('sess-wx-2', '收到', { cacheMiss: 100, output: 5 });
    // 2.7 管理员不绕过群白名单：不在白名单的群整段跳过
    w.advance(2000);
    w.push(GROUP2, { msgId: 'g2-1', text: '@小助手 管理员在非白名单群', senderId: OWNER, senderName: '主人', mentionedMe: true });
    const beforeSkip2 = w.runtime._debug().state.counters.skippedChats;
    await w.tick(); w.advance(1100); r = await w.tick();
    ok(w.runtime._debug().state.counters.skippedChats > beforeSkip2, '非白名单群整段跳过');
    ok(!w.runtime._debug().state.chats[`wechat:${ACCOUNT}:group:${GROUP2}`], '非白名单群不进运行态/不唤醒（管理员不绕过）');
    eq(r.woke.length, 0, '非白名单群不唤醒');
  }

  // ══ 3. 连续多条合并一次唤醒 / 忙时排队 / 回合结束再处理（同会话串行）══════════════
  {
    const w = await makeWorld();
    w.push(OWNER, { msgId: 'c1', text: '第一条', senderId: OWNER, senderName: '主人' });
    await w.tick();
    w.advance(400); w.push(OWNER, { msgId: 'c2', text: '第二条', senderId: OWNER, senderName: '主人' }); await w.tick();
    w.advance(400); w.push(OWNER, { msgId: 'c3', text: '第三条', senderId: OWNER, senderName: '主人' }); await w.tick();
    w.advance(900); let r = await w.tick();
    eq(w.calls.prompt.length, 0, '每来一条都顺延去抖窗口（c3 后窗口未到）');
    w.advance(300); r = await w.tick();
    ok(r.woke.length === 1, '多条并成一次唤醒');
    eq(w.calls.prompt.length, 1, '只投递一个 prompt');
    const p = w.lastPrompt();
    includes(p, '本次要处理的新消息 3 条', '快照合并 3 条'); includes(p, 'c1', '含 c1'); includes(p, 'c2', '含 c2'); includes(p, 'c3', '含 c3');
    // 忙时新消息排队：不并发投递
    w.push(OWNER, { msgId: 'c4', text: '忙时插话', senderId: OWNER, senderName: '主人' });
    await w.tick(); w.advance(1500); r = await w.tick();
    eq(w.calls.prompt.length, 1, '回合进行中不投递第二个回合');
    let chat = w.runtime._debug().state.chats[KEY_OWNER];
    ok(chat.turn && chat.turn.sessionId === 'sess-wx-1' && chat.unread.length === 1 && chat.wake?.dueAt > 0, '忙时新消息在未读里排队、排了唤醒');
    ok(w.calls.prompt.length === 1, '同会话绝不并发两个回合');
    // 回合结束后下一批 → 续接短提示
    w.endTurn('sess-wx-1', '前三条回好了', { cacheMiss: 800, output: 30 });
    r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].continuing === true, '回合结束 → 立刻处理排队批次（续接）');
    eq(w.calls.prompt.length, 2, '第二个 prompt 投递');
    const p2 = w.lastPrompt();
    includes(p2, '本次要处理的新消息 1 条', '续接只带新一批'); includes(p2, 'c4', '含排队消息'); includes(p2, '【近期上下文】', '旧消息只作近期上下文背景（不算本次要回的新消息）');
    ok((p2.match(/1\. \[c4\]/g) || []).length === 1, '新批次 c4 只作为新消息出现一次（近期上下文去重）');
    eq(w.calls.prompt[1].sessionId, 'sess-wx-1', '续接同一 DSH 会话');
    w.endTurn('sess-wx-1', '好了', {});
    r = await w.tick();
    ok(r.woke.length === 0 && w.calls.prompt.length === 2, '没有新消息不再投递');
  }

  // ══ 4. 上下文预算：提醒线 nudges；强制线自动交接 + 摘要 + 新会话带上；请求交接；handoffEnabled=false ══
  {
    const w = await makeWorld({ patch: { subsystems: { wechat: { contextBudgetTokens: 20000, forceAtTokens: 30000, handoffEnabled: true, singleSession: false } } } });
    const run = async (msg, usage) => {
      w.push(OWNER, { msgId: msg.msgId, text: msg.text, senderId: OWNER, senderName: '主人' });
      await w.tick(); w.advance(1100); const res = await w.tick();
      return res;
    };
    let r = await run({ msgId: 'b1', text: '第一段开始' });
    ok(r.woke.length === 1, '第一段唤醒'); const sid1 = r.woke[0].sessionId || 'sess-wx-1';
    w.endTurn(sid1, '第一段做完了', { cacheMiss: 25000, output: 100 });
    ok(w.runtime._debug().state.chats[KEY_OWNER].turnUsage === 25100, '回合用量累计到 turnUsage（25000 ≥ 20000 提醒线）');
    w.advance(2000);
    r = await run({ msgId: 'b2', text: '第二段' });
    ok(r.woke.length === 1 && r.woke[0].continuing === true, '过提醒线但未到强制线：仍在同一会话续接');
    includes(w.lastPrompt(), '【上下文提醒】', '提醒线注入提醒（请写交接/收尾）'); includes(w.lastPrompt(), 'home_subsystem(action="handoff"', '提醒给出已有 handoff 机制');
    const sid2 = r.woke[0].sessionId;
    w.endTurn(sid2, '第二段做到一半', { cacheMiss: 6000, output: 100 });
    ok(w.runtime._debug().state.chats[KEY_OWNER].turnUsage >= 30000, '累计用量过强制线（30000+）');
    w.advance(2000);
    r = await run({ msgId: 'b3', text: '第三段' });
    ok(r.woke.length === 1 && r.woke[0].continuing === false, '强制线：退役旧会话 → 新会话完整唤醒');
    ok(w.calls.archive.some((c) => c.sessionId === sid1), '旧会话已 archiveSession');
    ok(w.runtime._debug().sessions.retired.some((x) => x.sessionId === sid1 && x.reason === 'auto-context'), '退役记录 reason=auto-context');
    const p3 = w.lastPrompt();
    includes(p3, '【上一段交接】', '新会话提示携带上一段交接块');
    includes(p3, '第二段做到一半', '交接摘要含上一段最后的助手文本');
    includes(p3, '【微信】', '交接后是完整唤醒（不是续接）');
    notIncludes(p3, '【续接纪律】', '交接后不走短续接');
    ok(r.woke[0].sessionId !== sid1 && w.calls.create.length === 2, '新 DSH 会话 sess-wx-2');
    eq(w.runtime._debug().state.chats[KEY_OWNER].turnUsage, 0, '交接后回合用量归零');
    const handoffLog = path.join(w.tmp, 'state', 'context-handoffs-bridge.jsonl');
    ok(fs.existsSync(handoffLog) && fs.readFileSync(handoffLog, 'utf8').includes('"category":"wechat"'), 'appendContextHandoff 记录 wechat 交接（无正文）');
    notIncludes(fs.readFileSync(handoffLog, 'utf8'), '第二段做到一半', '交接日志不记正文');
    w.endTurn(r.woke[0].sessionId, '第三段好了', { cacheMiss: 100, output: 10 });
    // 请求交接（home_subsystem(action=handoff) 同款 slot: wechat|key）
    const sid3 = r.woke[0].sessionId;
    patchDesiredHandoff(w.charDir, { target: 'wechat', key: KEY_OWNER, summary: '上一段在聊周末计划，下一步记得问她几点出发', by: 'wechat' });
    ok(readDesiredHandoff(w.charDir, { target: 'wechat', key: KEY_OWNER })?.summary.includes('周末计划'), 'desired handoff 写入 wechat|<key> 槽位');
    w.advance(2000);
    r = await run({ msgId: 'b4', text: '第四段' });
    ok(r.woke.length === 1 && r.woke[0].continuing === false, '请求交接：下次唤醒换新会话');
    includes(w.lastPrompt(), '上一段在聊周末计划', '新会话提示携带模型自写交接'); includes(w.lastPrompt(), '【上一段交接】', '交接块');
    ok(w.runtime._debug().sessions.retired.some((x) => x.sessionId === sid3 && x.reason === 'requested'), '退役 reason=requested');
    ok(readDesiredHandoff(w.charDir, { target: 'wechat', key: KEY_OWNER }) === null, '消费后清掉 desired handoff');
    w.endTurn(r.woke[0].sessionId, '好', { cacheMiss: 100, output: 10 });
    // handoffEnabled=false：过强制线也不交接
    w.cfg.subsystems.wechat.handoffEnabled = false;
    w.endTurn(r.woke[0].sessionId, '大用量但关交接', { cacheMiss: 40000, output: 10 });
    w.advance(2000);
    const createsBefore = w.calls.create.length;
    r = await run({ msgId: 'b5', text: '第五段' });
    ok(r.woke.length === 1 && r.woke[0].continuing === true && w.calls.create.length === createsBefore, 'handoffEnabled=false：不换会话、仍续接');
    notIncludes(w.lastPrompt(), '【上一段交接】', '关闭交接不带交接块');
  }

  // ══ 5. 预设指纹退役重建 / 回合看门狗 / DSH 侧会话不存在重建 ══════════════════════════
  {
    const w = await makeWorld({ debounceMs: 500, turnTimeoutMs: 10000 });
    const run = async (msg) => { w.push(OWNER, { msgId: msg.msgId, text: msg.text, senderId: OWNER, senderName: '主人' }); await w.tick(); w.advance(700); return w.tick(); };
    let r = await run({ msgId: 'f-1', text: '你好' });
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-1', '首次会话 sess-wx-1');
    includes(w.lastPrompt(), '【醒来 · 首次】', '首次场景');
    w.endTurn('sess-wx-1', '嗯', { cacheMiss: 500, output: 10 });
    // 指纹变化 → 退役重建
    w.fp.value = 'fp-2'; w.advance(2000);
    r = await run({ msgId: 'f-2', text: '指纹变了' });
    ok(r.woke.length === 1 && r.woke[0].continuing === false && r.woke[0].sessionId === 'sess-wx-2', '指纹变化 → 退役旧会话并重建');
    ok(w.calls.archive.some((c) => c.sessionId === 'sess-wx-1'), '旧会话归档');
    ok(w.runtime._debug().sessions.retired.some((x) => x.reason === 'preset-fingerprint'), '退役原因 preset-fingerprint');
    includes(w.lastPrompt(), '【醒来 · 被叫】', '重建后走完整被叫场景');
    eq(w.runtime._debug().sessions.sessions[KEY_OWNER].fingerprint, 'fp-2', '新会话记录新指纹');
    w.endTurn('sess-wx-2', '新会话收到', { cacheMiss: 100, output: 5 });
    // P74 R30 修复后的看门狗：异步空闲超时兜底（此用例无 chatRuntime 注入、无引擎租约/等待且 11s>turnTimeoutMs 无真实活动）
    // → 只清理在途 turn、批次退回未读、重排唤醒；**不 retire/归档健康会话**，下一拍复用同一个 sess-wx-2（不新建 DSH 会话）。
    w.advance(2000);
    r = await run({ msgId: 'f-3', text: '超时前' });
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-2', 'sess-wx-2 在途');
    w.advance(11000);
    r = await w.tick();
    const st = w.runtime._debug().state;
    ok(st.counters.turnsTimeout === 1, '看门狗记 turnsTimeout（真正孤立且长期无活动）');
    ok(st.chats[KEY_OWNER].turn === null && st.chats[KEY_OWNER].wake && st.chats[KEY_OWNER].unread.some((m) => m.msgId === 'f-3'), '空闲兜底：清在途、批次退回未读、重排唤醒');
    ok(w.runtime._debug().sessions.sessions[KEY_OWNER]?.sessionId === 'sess-wx-2', 'R30：空闲兜底不 retire 会话映射（仍保留 sess-wx-2）');
    ok(!w.runtime._debug().sessions.retired.some((x) => x.sessionId === 'sess-wx-2' && x.reason === 'turn-timeout'), 'R30：不再产生 turn-timeout 退役记录');
    ok(w.calls.archive.length === 1, '没有新的归档（只有此前 fingerprint 那一次）');
    ok(w.runtime._debug().state.chats[KEY_OWNER].lastErrorCode === 'WECHAT_TURN_IDLE_TIMEOUT', '新的空闲兜底错误码（区分于旧固定超时）');
    const createsBeforeRequeue = w.calls.create.length;
    w.advance(700);
    r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-2' && r.woke[0].continuing === true && w.lastPrompt().includes('f-3'), 'R30：续接收尾保留同一会话 sess-wx-2（不新建）');
    eq(w.calls.create.length, createsBeforeRequeue, 'R30：空闲兜底后没有新建 DSH 会话');
    w.endTurn('sess-wx-2', '补上了', { cacheMiss: 100, output: 5 });
    // DSH 侧会话不存在 → selectModel not-found → 退役重建（真正需要退役的路径保留）
    w.dshState.notFoundOnce = true; w.advance(2000);
    const rt5 = w.makeRuntime();
    w.push(OWNER, { msgId: 'f-4', text: 'DSH 会话没了', senderId: OWNER, senderName: '主人' });
    await rt5.tick(); w.advance(700); r = await rt5.tick();
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-3' && w.calls.create.length === 3, 'selectModel not-found → 退役重建 sess-wx-3', JSON.stringify(r.woke) + ' creates=' + w.calls.create.length);
    ok(r.woke[0].continuing === false, 'DSH 会话不存在重建后走完整唤醒（不短续接）');
    includes(w.lastPrompt(), '【微信】', '重建后完整提示含身份骨架');
    ok(rt5._debug().sessions.retired.some((x) => x.sessionId === 'sess-wx-2' && x.reason === 'session-not-found'), '退役原因 session-not-found（真实缺会话照旧退役）');
  }

  // ══ 6. 子系统关停/恢复 + 重启续拉不重复 + 在途恢复 + 游标失效回退 ══════════════════════
  {
    const w = await makeWorld({ debounceMs: 500 });
    const run = async (rt, msg, extra = 700) => { w.push(OWNER, { msgId: msg.msgId, text: msg.text, senderId: OWNER, senderName: '主人' }); await rt.tick(); w.advance(extra); return rt.tick(); };
    let r = await run(w.runtime, { msgId: 'r-1', text: '第一条' });
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-1', '首次会话');
    const token1 = w.tokenOf(w.lastPrompt());
    w.endTurn('sess-wx-1', '回一', { cacheMiss: 100, output: 5 });
    // 关停：不轮询/不唤醒/不发送；吊销会话令牌；保留会话与历史
    w.cfg.subsystems.wechat.enabled = false;
    r = await w.tick();
    ok(r.ok === true && r.enabled === false && r.skipped === 'disabled', '关闭后 tick 跳过');
    ok(w.svc.verifyWechatSessionToken(token1, { touch: false }).ok === false || token1 === '', '关闭后旧会话令牌被吊销（或未签发过）');
    w.push(OWNER, { msgId: 'r-off', text: '关着时来的消息', senderId: OWNER, senderName: '主人' });
    await w.tick(); w.advance(1500); r = await w.tick();
    eq(w.calls.prompt.length, 1, '关闭期间不轮询不唤醒');
    ok(w.runtime._debug().state.chats[KEY_OWNER].history.length === 1, '关闭期间不拉取新消息（消息留在 helper）');
    ok(w.runtime._debug().sessions.sessions[KEY_OWNER].sessionId === 'sess-wx-1', '关闭保留会话映射');
    ok(w.runtime.overview().enabled === false, 'overview 反映关闭');
    // 重开：恢复轮询（拉到关着时的消息 + 新消息）；沿用旧会话续接
    w.cfg.subsystems.wechat.enabled = true;
    await w.tick(); w.advance(700); r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].continuing === true && w.runtime._debug().state.chats[KEY_OWNER].history.length === 2, '重开恢复：续接旧会话并拉到关闭期间的消息');
    ok(w.calls.create.length === 1, '重开不新建会话');
    w.endTurn('sess-wx-1', '回二', { cacheMiss: 100, output: 5 });
    // 桥接重启：新 runtime 实例读同一运行态 → 游标续拉不重复、复用会话
    w.advance(2000);
    const rt2 = w.makeRuntime();
    r = await run(rt2, { msgId: 'r-2', text: '重启后的新消息' });
    ok(r.woke.length === 1 && r.woke[0].continuing === true && r.woke[0].sessionId === 'sess-wx-1', '重启后：游标续拉、复用会话续接');
    ok(rt2._debug().state.chats[KEY_OWNER].history.length === 3 && rt2._debug().state.chats[KEY_OWNER].history.filter((m) => m.msgId === 'r-1').length === 1, '重启续拉不重复（历史无重复 msgId）');
    ok(w.calls.create.length === 1, '重启后不重建会话');
    // 在途回合时重启：批次退回未读并重投
    const rt3 = w.makeRuntime();
    const d3 = rt3._debug();
    ok(d3.state.chats[KEY_OWNER].turn === null && d3.state.chats[KEY_OWNER].unread.some((m) => m.msgId === 'r-2') && d3.state.chats[KEY_OWNER].wake?.reason === 'continue', '重启恢复在途回合：批次退回未读并排续接');
    ok(d3.state.counters.turnsInterrupted >= 1, 'turnsInterrupted 计数');
    w.advance(700); r = await rt3.tick();
    ok(r.woke.length === 1 && r.woke[0].continuing === true && w.lastPrompt().includes('r-2'), '在途批次重启后重投一次');
    rt3.handleSessionEvent('sess-wx-1', { type: 'turn/end', data: { turn: 't', reason: 'complete' } });
    // 游标失效（helper 重启）→ 回退无 since 拉取，靠 msgId 去重
    w.advance(2000);
    const rt4 = w.makeRuntime();
    rt4._debug().state.chats[KEY_OWNER].cursor = '99999';
    r = await run(rt4, { msgId: 'r-3', text: '游标失效后的新消息' });
    ok(r.ok === true && r.woke.length === 1, '游标失效：回退首次拉取后仍能唤醒');
    const hist = rt4._debug().state.chats[KEY_OWNER].history;
    ok(hist.length === 4 && new Set(hist.map((m) => m.msgId)).size === 4, '游标失效回退后不重复历史（msgId 去重）');
    ok(rt4._debug().state.counters.deduped > 0, 'deduped 计数 > 0');
    ok(w.lastPrompt().includes('r-3') && w.lastPrompt().includes('本次要处理的新消息 1 条') && w.lastPrompt().includes('【近期上下文】'), '回退后只把新消息当本次批次（旧消息仅近期上下文，去重不重复入历史）');
  }

  // ══ 7. 主循环派单 target=wechat → command 场景唤醒 → 可发送 ═══════════════════════════
  {
    const w = await makeWorld();
    const commands = { 'cmd-wx-1': { id: 'cmd-wx-1', target: 'wechat', goal: '通知主人八点吃饭', constraints: '只发文字', payload: { key: KEY_OWNER, text: '晚上八点提醒我吃饭' } } };
    const rt = w.makeRuntime({ findCommand: (dir, id) => commands[id] || null });
    let d = await rt.dispatchCommand(commands['cmd-wx-1'], w.charDir);
    ok(d.ok === true && d.queued === true && d.key === KEY_OWNER, '派单入队（command 唤醒）');
    await rt.tick(); w.advance(1100); let r = await rt.tick();
    ok(r.woke.length === 1 && r.woke[0].scene === 'command', '派单 → command 场景唤醒');
    const p = w.lastPrompt();
    for (const part of ['【醒来 · 派单】', '【主循环派给微信的任务】cmd-wx-1', '【目标会话】' + KEY_OWNER, '通知主人八点吃饭', '只发文字', '晚上八点提醒我吃饭', 'wx_send_message', 'home_command(action="update"', 'home_command(action="ask")'.slice(0, 0) || '【回写】']) includes(p, part, '派单提示');
    includes(p, 'state:"done"', '派单提示含回写 done/failed 规矩');
    // 用 prompt 里的令牌经 wx_send_message 发给白名单目标 → mock helper 收到
    const token = w.tokenOf(p);
    const sent = await w.svc.sendMessage({ token, chatKey: KEY_OWNER, text: '晚上八点提醒我吃饭' });
    ok(sent.ok === true && sent.sent === 1, '派单后 wx_send_message 可用');
    ok(w.helper.state.sent.at(-1).chatId === OWNER && w.helper.state.sent.at(-1).text === '晚上八点提醒我吃饭', 'mock helper 收到派单发送');
    // 负例：非白名单目标 / 非法 key / 账号不符 / 角色不符
    d = await rt.dispatchCommand({ id: 'c2', payload: { key: `wechat:${ACCOUNT}:private:${STRANGER}` }, goal: 'x' }, w.charDir);
    ok(d.ok === false && d.code === 'WECHAT_COMMAND_TARGET', '派单非白名单目标被拒');
    d = await rt.dispatchCommand({ id: 'c3', payload: { key: 'group:10001' }, goal: 'x' }, w.charDir);
    ok(d.ok === false && d.code === 'WECHAT_COMMAND_KEY', '派单缺合法微信 key 被拒');
    d = await rt.dispatchCommand({ id: 'c4', payload: { key: `wechat:wxid_other_bot:private:${OWNER}` }, goal: 'x' }, w.charDir);
    ok(d.ok === false && d.code === 'WECHAT_COMMAND_ACCOUNT', '派单账号与登录小号不符被拒');
    d = await rt.dispatchCommand(commands['cmd-wx-1'], path.join(w.tmp, 'other-char'));
    ok(d.ok === false && d.code === 'WECHAT_COMMAND_CHARACTER', '派单角色与绑定角色不符被拒');
  }

  // ══ 8. 小助手托管（假 spawn + 假探活）与概览路由 ═════════════════════════════════════
  {
    const tmp = tempDir('sup');
    const cfg = baseConfig();
    const clock = { t: T0 };
    const spawned = [];
    const timers = [];
    class FakeChild extends EventEmitter {
      constructor() { super(); this.pid = 4242; this.signals = []; this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); }
      kill(sig) { this.signals.push(sig); return true; }
    }
    const spawnImpl = (command, args, options) => { const c = new FakeChild(); spawned.push({ command, args, options, child: c }); return c; };
    const probe = { next: { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING' }, calls: 0 };
    const sup = createWechatHelperSupervisor({
      dataRoot: tmp, repoRoot: ROOT, getConfig: () => cfg, resolveExpectedAccount: () => ACCOUNT,
      spawnImpl, probeHealth: async () => { probe.calls += 1; return probe.next; },
      now: () => clock.t, setTimeoutImpl: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h; }, clearTimeoutImpl: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
      killGraceMs: 1000, log: () => {},
    });
    await sup.tick();
    eq(spawned.length, 1, 'autoStart：helper 不可用 → spawn 一次');
    const sp = spawned[0];
    ok(sp.command === 'python' && sp.args[0] === path.join(ROOT, 'wechat-helper', 'server.py') && sp.options.shell === false && sp.options.cwd === ROOT, 'spawn 参数：python server.py / cwd=仓库根 / shell=false');
    ok(sp.args.includes('--data-dir') && sp.args.includes('--expected-account') && sp.args[sp.args.indexOf('--expected-account') + 1] === ACCOUNT && sp.args.includes('--log-file'), 'spawn 参数含 data-dir/expected-account/log-file');
    // 启动宽限期内探活 NOT_RUNNING：不杀不重启
    clock.t += 400; await sup.tick(); clock.t += 1000; await sup.tick();
    eq(spawned.length, 1, '启动宽限期内不重复 spawn'); eq(sp.child.signals.length, 0, '启动宽限期内不杀子进程');
    // 就绪
    probe.next = { ok: true, health: { loggedIn: true, windowFound: true, wechatVersion: '4.2.0.53', supportedVersion: '4.2.0.53', account: { id: ACCOUNT, name: '小助手' } }, meta: { adapter: 'vendor', simulated: false } };
    clock.t += 10200; await sup.tick(); // t = T0+11600：到了 healthIntervalMs 探活点，且 < startTimeoutMs(15000) → 探测到就绪
    let st = sup.status();
    ok(st.running === true && st.childAlive === true && st.health.loggedIn === true && st.health.accountMasked === 'wxid***re', '就绪后 status：running/childAlive/loggedIn/账号打码', JSON.stringify(st));
    notIncludes(JSON.stringify(st), ACCOUNT, '托管状态不含完整 wxid'); notIncludes(JSON.stringify(st), 'token', '托管状态不含 token');
    // 明确状态失败（版本不符/未登录）：不重启
    probe.next = { ok: false, code: 'WECHAT_VERSION_UNSUPPORTED', error: '版本不符' };
    clock.t += 20000; await sup.tick();
    st = sup.status();
    ok(st.running === false && st.lastErrorCode === 'WECHAT_VERSION_UNSUPPORTED' && spawned.length === 1 && sp.child.signals.length === 0, '版本不符：只报告不重启不杀');
    // 子进程退出 → 退避后重启
    probe.next = { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING' };
    sp.child.emit('exit', 1);
    clock.t += 1000; await sup.tick();
    eq(spawned.length, 1, '退出后退避未到不立即重启');
    clock.t += 2500; await sup.tick(); // 过 restartBackoffMs=3000
    eq(spawned.length, 2, '退避到点 → 重启一次');
    ok(sup.status().restarts === 1, 'restarts 计数 1');
    probe.next = { ok: true, health: { loggedIn: true, windowFound: true, wechatVersion: '4.2.0.53', account: { id: ACCOUNT, name: '小助手' } }, meta: { adapter: 'vendor', simulated: false } };
    clock.t += 20000; await sup.tick();
    ok(sup.status().running === true && sup.status().restarts === 0, '恢复健康后 restarts 归零');
    // 关闭开关 → 停止子进程（SIGTERM 后 SIGKILL 兜底）
    const healthyChild = spawned.at(-1).child;
    const beforeSpawn = spawned.length;
    cfg.subsystems.wechat.enabled = false;
    await sup.tick();
    ok(healthyChild.signals.includes('SIGTERM'), '关闭开关 → SIGTERM');
    ok(timers.length > 0, '强杀兜底计时器已排');
    timers[0].fn();
    ok(healthyChild.signals.includes('SIGKILL'), '宽限期后 SIGKILL 兜底');
    eq(spawned.length, beforeSpawn, '关闭后不再 spawn');
    ok(sup.status().childAlive === false && sup.status().running === false, '关闭后托管状态：不在运行');
    // 连续退出到上限：最多 1+maxRestarts 次 spawn（新实例，伪探活一直 NOT_RUNNING）
    const cfgEx = baseConfig(); cfgEx.wechat.helper.maxRestarts = 2; cfgEx.wechat.helper.restartBackoffMs = 500;
    const exSpawned = [];
    const supEx = createWechatHelperSupervisor({
      dataRoot: tmp, repoRoot: ROOT, getConfig: () => cfgEx, resolveExpectedAccount: () => ACCOUNT,
      spawnImpl: (c, a, o) => { const ch = new FakeChild(); exSpawned.push(ch); return ch; },
      probeHealth: async () => ({ ok: false, code: 'WECHAT_HELPER_NOT_RUNNING' }),
      now: () => clock.t, setTimeoutImpl: (fn) => { const h = { fn, unref() {} }; timers.push(h); return h; }, clearTimeoutImpl: () => {}, log: () => {},
    });
    await supEx.tick();
    eq(exSpawned.length, 1, '上限测试：首次 spawn');
    for (let i = 0; i < 8; i += 1) {
      exSpawned.at(-1).emit('exit', 1);
      clock.t += 600000; await supEx.tick(); // 大退避后到点
      clock.t += 100; await supEx.tick();
    }
    ok(exSpawned.length === 1 + 2, '有上限的退避重启（首次 + maxRestarts=2）', `spawned=${exSpawned.length}`);
    ok(supEx.status().lastErrorCode === 'WECHAT_HELPER_RESTART_EXHAUSTED' || supEx.status().restarts > 2, '达到上限后停止自动重启', JSON.stringify(supEx.status()));
    eq(supEx.status().running, false, '上限后不健康');
    // autoStart=false：不 spawn，只探活报告
    cfg.subsystems.wechat.enabled = true; cfg.wechat.helper.autoStart = false;
    probe.next = { ok: true, health: { loggedIn: true, windowFound: true, wechatVersion: '4.2.0.53', account: { id: ACCOUNT, name: '小助手' } }, meta: { adapter: 'vendor', simulated: false } };
    clock.t += 60000; await sup.tick();
    eq(spawned.length, beforeSpawn, 'autoStart=false 不拉起子进程');
    ok(sup.status().running === true, 'autoStart=false 仍探活报告外部小助手状态');
    // 无绑定账号：不 spawn，报 NO_ACCOUNT
    cfg.wechat.helper.autoStart = true;
    const sup2 = createWechatHelperSupervisor({ dataRoot: tmp, repoRoot: ROOT, getConfig: () => cfg, resolveExpectedAccount: () => '', spawnImpl, probeHealth: async () => ({ ok: false, code: 'WECHAT_HELPER_NOT_RUNNING' }), now: () => clock.t, log: () => {} });
    await sup2.tick();
    ok(sup2.status().lastErrorCode === 'WECHAT_HELPER_NO_ACCOUNT', '没有绑定小号：不自动启动，报 NO_ACCOUNT');
    // 概览路由
    const routes = createWechatOverviewRoutes({ runtime: { overview: () => ({ ok: true, enabled: true, helper: { running: true }, account: { masked: 'wxid***re' } }) } });
    let out = null;
    await routes.overview({ method: 'GET' }, {}, new URL('http://127.0.0.1/api/wechat/overview'), (data, status) => { out = { data, status }; });
    ok(out.status === 200 && out.data.ok === true && out.data.account.masked === 'wxid***re', 'GET /api/wechat/overview handler 200');
    await routes.overview({ method: 'POST' }, {}, new URL('http://127.0.0.1/api/wechat/overview'), (data, status) => { out = { data, status }; });
    ok(out.status === 405 && out.data.ok === false, 'overview 非 GET → 405');
  }

  // ══ 8b. S8 真机缺陷 B：已健康过的小助手短暂 WECHAT_TIMEOUT 视为忙不 kill；连续多次 + 宽限才杀/重启 ══
  {
    const tmp = tempDir('sup-busy');
    const cfg = baseConfig();
    const clock = { t: T0 };
    const spawned = [];
    const timers = [];
    const logs = [];
    class FakeChild extends EventEmitter {
      constructor(pid) { super(); this.pid = pid; this.signals = []; this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); }
      kill(sig) { this.signals.push(sig); return true; }
    }
    let nextPid = 7000;
    const spawnImpl = () => { const c = new FakeChild(++nextPid); spawned.push(c); return c; };
    const healthyProbe = () => ({ ok: true, health: { loggedIn: true, windowFound: true, wechatVersion: '4.2.0.53', supportedVersion: '4.2.0.53', account: { id: ACCOUNT, name: '小助手' } }, meta: { adapter: 'vendor', simulated: false } });
    const timeoutProbe = { ok: false, code: 'WECHAT_TIMEOUT', error: '小助手请求超时' };
    const probe = { next: timeoutProbe, calls: 0 };
    const sup = createWechatHelperSupervisor({
      dataRoot: tmp, repoRoot: ROOT, getConfig: () => cfg, resolveExpectedAccount: () => ACCOUNT,
      spawnImpl, probeHealth: async () => { probe.calls += 1; return probe.next; },
      now: () => clock.t,
      setTimeoutImpl: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h; },
      clearTimeoutImpl: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
      killGraceMs: 1000, log: (m) => logs.push(String(m)),
    });
    eq(HELPER_TIMEOUT_STRIKES, 3, '默认连续超时阈值 3 次');
    eq(HELPER_UNREACHABLE_STRIKES, 3, '默认连续不可达/异常阈值 3 次');
    eq(HELPER_TRANSIENT_GRACE_MS, 30000, '默认失联宽限 30s');
    await sup.tick(); // 没有 child：首次探活超时 → 直接 spawn
    eq(spawned.length, 1, '首次拉起小助手');
    const ch1 = spawned[0];
    probe.next = healthyProbe();
    clock.t += 400; await sup.tick();
    ok(sup.status().running === true && sup.status().health.loggedIn === true, '小助手就绪（探活成功）');
    // 单次 WECHAT_TIMEOUT：视为忙，不杀不重启
    probe.next = timeoutProbe;
    clock.t += 10100; await sup.tick();
    let st = sup.status();
    ok(ch1.signals.length === 0 && spawned.length === 1 && st.childAlive === true, '已健康过的子进程单次 WECHAT_TIMEOUT：不 kill、不重启（旧实现会立刻杀）');
    ok(st.lastErrorCode === 'WECHAT_TIMEOUT' && /连续超时 1\/3/.test(st.lastError) && /暂不重启/.test(st.lastError), '状态如实显示超时并说明视为忙暂不重启', JSON.stringify(st));
    ok(logs.some((l) => l.includes('视为忙')), '日志写明单次超时视为忙、暂不 kill');
    // 健康成功一次：全部连续失败计数清零、清错
    probe.next = healthyProbe();
    clock.t += 10100; await sup.tick();
    ok(sup.status().running === true && sup.status().lastError === '' && sup.status().lastErrorCode === '', '恢复健康：状态清错、计数清零');
    probe.next = timeoutProbe;
    clock.t += 10100; await sup.tick();
    ok(/连续超时 1\/3/.test(sup.status().lastError), '健康成功一次后超时计数重新从 1/3 起算');
    clock.t += 10100; await sup.tick(); // 连续 2 次
    ok(ch1.signals.length === 0 && /连续超时 2\/3/.test(sup.status().lastError), '连续 2 次超时仍不杀');
    clock.t += 10100; await sup.tick(); // 连续 3 次，但距第一次仅 ~20.2s < 30s 宽限
    ok(ch1.signals.length === 0 && /连续超时 3\/3/.test(sup.status().lastError), '连续 3 次超时但未满 30s 失联宽限：仍不杀（防一次长发送被误杀）');
    clock.t += 10100; await sup.tick(); // 第 4 次，已过 30s 宽限 → 杀 + 退避重启
    st = sup.status();
    ok(ch1.signals.includes('SIGTERM') && st.childAlive === false && st.lastAction === 'stop:timeout-streak', '连续超时达到阈值且过宽限：SIGTERM 终止并进入退避', JSON.stringify(st));
    ok(logs.some((l) => l.includes('退避重启')), '日志写明连续失联的终止+退避重启');
    eq(spawned.length, 1, '退避期间不立即 spawn');
    probe.next = timeoutProbe;
    clock.t += 3100; await sup.tick(); // 过 restartBackoffMs=3000
    eq(spawned.length, 2, '退避到点：重启一次');
    const ch2 = spawned[1];
    probe.next = healthyProbe();
    clock.t += 400; await sup.tick();
    ok(sup.status().running === true && sup.status().restarts === 0, '重启后恢复健康：restarts 归零');
    // 单次 HELPER_ERROR：同样只当短暂失联，不立刻杀；健康一次清零
    probe.next = { ok: false, code: 'WECHAT_HELPER_ERROR', error: '读取小助手响应失败' };
    clock.t += 10100; await sup.tick();
    ok(ch2.signals.length === 0 && /连续 1\/3/.test(sup.status().lastError), '单次 WECHAT_HELPER_ERROR：不 kill，连续计数 1/3');
    probe.next = healthyProbe();
    clock.t += 10100; await sup.tick();
    ok(sup.status().running === true && sup.status().lastError === '', '单次 HELPER_ERROR 后健康恢复并清零');
    // 连续 WECHAT_HELPER_NOT_RUNNING：3 次未满宽限不杀；第 4 次（过 30s）才杀 + 退避重启
    probe.next = { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING', error: '微信小助手未启动或无法连接' };
    for (let i = 0; i < 3; i += 1) { clock.t += 10100; await sup.tick(); }
    ok(ch2.signals.length === 0 && /连续 3\/3/.test(sup.status().lastError), '连续 3 次 NOT_RUNNING 但未满宽限：仍不杀');
    clock.t += 10100; await sup.tick();
    ok(ch2.signals.includes('SIGTERM') && sup.status().lastAction === 'stop:unreachable-streak', '连续 NOT_RUNNING 达到阈值且过宽限：杀 + 退避');
    probe.next = { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING', error: '微信小助手未启动或无法连接' };
    clock.t += 3100; await sup.tick();
    eq(spawned.length, 3, 'NOT_RUNNING 失联退避到点：重启一次');
    const ch3 = spawned[2];
    probe.next = healthyProbe();
    clock.t += 400; await sup.tick();
    ok(sup.status().running === true, '第三个小助手就绪');
    // 负例：子进程真的退出（exit 事件）仍立即退避重启，不等连续探测阈值
    probe.next = { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING' };
    ch3.emit('exit', 1);
    clock.t += 1000; await sup.tick();
    eq(spawned.length, 3, 'exit 后先退避、不立即重启');
    clock.t += 2500; await sup.tick();
    eq(spawned.length, 4, 'exit 后退避到点即重启（真死不等探测阈值）');
  }

  // ══ 8c. S8 阶段2B：DSH 重启/桥接重启后的事件订阅与旧会话核对（真机 18:06:31 回合白等 180s）══
  {
    // (1) 桥接重启（同一 DSH 进程，旧会话仍有效）：新 runtime 实例首次 tick 必须对持久化会话重新 follow
    const w = await makeWorld({ debounceMs: 500, turnTimeoutMs: 60000 });
    w.push(OWNER, { msgId: 'rs-1', text: '重启前第一回合', senderId: OWNER, senderName: '主人' });
    await w.tick(); w.advance(700); let r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-1', '桥接重启用例：先创建并唤醒 sess-wx-1');
    w.endTurn('sess-wx-1', '第一回合回复', { cacheMiss: 100, output: 5 });
    ok(w.runtime._debug().state.chats[KEY_OWNER].turn === null, '桥接重启用例：第一回合正常完成');
    w.calls.follow.length = 0; // 模拟新 DSH 客户端实例（_desiredFollows 为空）
    const rt2 = w.makeRuntime();
    r = await rt2.tick();
    ok(w.calls.follow.includes('sess-wx-1'), '桥接重启后首次 tick 对持久化旧会话重新 follow（不再静默失联）');
    w.advance(2000);
    w.push(OWNER, { msgId: 'rs-2', text: '重启后的消息', senderId: OWNER, senderName: '主人' });
    await rt2.tick(); w.advance(700); r = await rt2.tick();
    ok(r.woke.length === 1 && r.woke[0].continuing === true && r.woke[0].sessionId === 'sess-wx-1', '桥接重启后复用旧会话续接（不重建）');
    ok(w.calls.prompt.at(-1).sessionId === 'sess-wx-1' && rt2._debug().state.chats[KEY_OWNER].turn?.sessionId === 'sess-wx-1', 'prompt 发到已重新 follow 的旧会话并记为在途');
    const doneBefore = rt2._debug().state.counters.turnsCompleted;
    rt2.handleSessionEvent('sess-wx-1', { type: 'turn/start', data: { turn: 't-rs-2' } });
    rt2.handleSessionEvent('sess-wx-1', { type: 'assistant/message', data: { turn: 't-rs-2', message: { content: [{ type: 'text', text: '收到' }] } } });
    const endEv = rt2.handleSessionEvent('sess-wx-1', { type: 'turn/end', data: { turn: 't-rs-2', reason: 'complete' } });
    ok(endEv.ok === true && rt2._debug().state.chats[KEY_OWNER].turn === null && rt2._debug().state.counters.turnsCompleted === doneBefore + 1, '重新 follow 后收到 turn/end：回合正常完成（不再白等看门狗）');
  }
  {
    // (2) DSH 重启：旧 session 已不在新 DSH 的会话清单 → 首次 tick 退役本地映射，下次唤醒完整重建
    const w = await makeWorld({ debounceMs: 500, turnTimeoutMs: 60000 });
    w.push(OWNER, { msgId: 'ds-1', text: 'DSH 重启前', senderId: OWNER, senderName: '主人' });
    await w.tick(); w.advance(700); let r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-1', 'DSH 重启用例：先有 sess-wx-1');
    w.endTurn('sess-wx-1', '好', { cacheMiss: 100, output: 5 });
    const fresh = makeFakeDsh();
    fresh.dshState.seq = 10; // 新 DSH 实例里没有旧会话；新 id 从 sess-wx-11 起，避免撞名
    w.calls.follow.length = 0;
    const rt2 = w.makeRuntime({ api: fresh.api });
    r = await rt2.tick();
    const d = rt2._debug();
    ok(r.ok === true && !d.sessions.sessions[KEY_OWNER], 'DSH 重启后首次 tick：旧 sess-wx-1 不在新 DSH 清单 → 本地映射退役');
    ok(d.sessions.retired.some((x) => x.sessionId === 'sess-wx-1' && x.reason === 'dsh-session-missing'), '退役原因 dsh-session-missing');
    ok(!fresh.calls.follow.includes('sess-wx-1'), '不再 follow 已消失的旧会话');
    w.advance(2000);
    w.push(OWNER, { msgId: 'ds-2', text: 'DSH 重启后的消息', senderId: OWNER, senderName: '主人' });
    await rt2.tick(); w.advance(700); r = await rt2.tick();
    ok(r.woke.length === 1 && r.woke[0].continuing === false && r.woke[0].sessionId === 'sess-wx-11', '旧会话失效后重建 sess-wx-11，走完整唤醒（不短续接旧会话）');
    ok(fresh.calls.create.length === 1 && fresh.calls.prompt.at(-1).sessionId === 'sess-wx-11' && fresh.calls.follow.includes('sess-wx-11'), '新会话已创建、follow、prompt 发到新会话');
    rt2.handleSessionEvent('sess-wx-11', { type: 'turn/start', data: { turn: 't-ds-2' } });
    const ev = rt2.handleSessionEvent('sess-wx-11', { type: 'turn/end', data: { turn: 't-ds-2', reason: 'complete' } });
    ok(ev.ok === true && rt2._debug().state.chats[KEY_OWNER].turn === null, '新会话 turn/end 正常完成');
  }
  {
    // (3) DSH 在两次 tick 之间重启（没有早先的核对）；selectModel 对旧 id 仍返回成功，但会话清单里已没有 → 复用前退役重建
    const w = await makeWorld({ debounceMs: 500, turnTimeoutMs: 60000 });
    w.push(OWNER, { msgId: 'sl-1', text: '第一条', senderId: OWNER, senderName: '主人' });
    await w.tick(); w.advance(700); let r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-1', '复用核对用例：先有 sess-wx-1');
    w.endTurn('sess-wx-1', '好', { cacheMiss: 100, output: 5 });
    w.advance(2000);
    w.dshState.live.delete('sess-wx-1'); // 会话清单里已无旧会话，但 selectModel 仍会被 fake 视为成功
    w.push(OWNER, { msgId: 'sl-2', text: '旧会话已不是活的', senderId: OWNER, senderName: '主人' });
    await w.tick(); w.advance(700); r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-2' && r.woke[0].continuing === false, '复用前核对清单缺失 → 退役旧会话并在本次重建 sess-wx-2（不向消失会话投递）');
    ok(w.calls.prompt.at(-1).sessionId === 'sess-wx-2' && w.runtime._debug().sessions.retired.some((x) => x.sessionId === 'sess-wx-1' && x.reason === 'dsh-session-missing'), 'prompt 发到重建的新会话；旧会话退役原因正确');
    ok(w.calls.follow.includes('sess-wx-2'), '新会话已 follow');
  }
  {
    // (4) 真机复刻：本回合已成功发出 2 条气泡（outbox sent），回合却没收尾（超时）→ 不把已回过的第 1 条退回未读重投；排队的第 2 条照常处理
    const w = await makeWorld({ debounceMs: 500, turnTimeoutMs: 10000 });
    w.push(OWNER, { msgId: 'to-1', text: '第一条', senderId: OWNER, senderName: '主人' });
    await w.tick(); w.advance(700); let r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-1', '超时不重投用例：第一回合在途 sess-wx-1');
    const enq = w.svc.outbox.enqueueBatch({ batchId: 'b-to-1', chatKey: KEY_OWNER, chatId: OWNER, chatType: 'private', account: ACCOUNT,
      items: [{ clientMsgId: 'cm-to-0001', text: '回复一' }, { clientMsgId: 'cm-to-0002', text: '回复二' }], now: w.clock.t });
    ok(enq.ok === true, '超时不重投用例：预置本回合 outbox 批次');
    ok(Boolean(w.svc.outbox.markSent('cm-to-0001', { messageId: 'mid-1', channel: 'uia', foregroundTouched: true }, w.clock.t)), '第一条气泡已发送入账');
    ok(Boolean(w.svc.outbox.markSent('cm-to-0002', { messageId: 'mid-2', channel: 'uia', foregroundTouched: true }, w.clock.t)), '第二条气泡已发送入账');
    w.advance(1000);
    w.push(OWNER, { msgId: 'to-2', text: '第二条', senderId: OWNER, senderName: '主人' });
    await w.tick();
    ok(w.runtime._debug().state.chats[KEY_OWNER].unread.some((m) => m.msgId === 'to-2') && w.calls.prompt.length === 1, '回合在途时第 2 条入站排队未投递');
    w.advance(11000);
    r = await w.tick();
    const st = w.runtime._debug().state;
    ok(st.counters.turnsTimeout === 1 && st.chats[KEY_OWNER].turn === null, '空闲兜底：记 turnsTimeout、清在途');
    ok(!st.chats[KEY_OWNER].unread.some((m) => m.msgId === 'to-1'), '已成功回复过的第 1 条不再退回未读（不会让模型重复回复）');
    ok(st.chats[KEY_OWNER].unread.some((m) => m.msgId === 'to-2') && st.chats[KEY_OWNER].wake?.reason === 'continue', '排队中的第 2 条仍在未读并排续接');
    ok(w.runtime._debug().sessions.sessions[KEY_OWNER]?.sessionId === 'sess-wx-1' && !w.runtime._debug().sessions.retired.some((x) => x.reason === 'turn-timeout'), 'R30：空闲兜底不 retire 会话（sess-wx-1 保留）');
    ok(w.calls.archive.length === 0, 'R30：没有产生任何归档');
    w.advance(700);
    r = await w.tick();
    ok(r.woke.length === 1 && r.woke[0].sessionId === 'sess-wx-1' && r.woke[0].continuing === true, 'R30：续接收尾复用同一会话 sess-wx-1（不新建、不从头交接）');
    const turn2 = w.runtime._debug().state.chats[KEY_OWNER].turn;
    ok(turn2 && turn2.batch.length === 1 && turn2.batch[0].msgId === 'to-2', '续接本次批次只有第 2 条（第 1 条不重投）');
    const sent = w.svc.outboxSnapshot().filter((e) => e.chatKey === KEY_OWNER && e.status === 'sent');
    ok(sent.length === 2 && sent.every((e) => ['mid-1', 'mid-2'].includes(e.messageId)), '已成功气泡保持 sent，空闲兜底续接未自动重发/重复入队');
    eq(w.calls.prompt.filter((c) => c.sessionId === 'sess-wx-1').length, 2, '同一会话 sess-wx-1 收到续接 prompt（初始 1 + 续接 1），没有新建会话');
  }
  {
    // (5) 桥接重启时回合仍在途且已有成功回复：不把已回复批次退回未读/不重复排唤醒
    const w = await makeWorld({ debounceMs: 500, turnTimeoutMs: 60000 });
    w.push(OWNER, { msgId: 'rl-1', text: '重启恢复用', senderId: OWNER, senderName: '主人' });
    await w.tick(); w.advance(700); const r = await w.tick();
    ok(r.woke.length === 1 && Boolean(w.runtime._debug().state.chats[KEY_OWNER].turn), '桥接重启在途用例：回合在途');
    const enq = w.svc.outbox.enqueueBatch({ batchId: 'b-rl-1', chatKey: KEY_OWNER, chatId: OWNER, chatType: 'private', account: ACCOUNT,
      items: [{ clientMsgId: 'cm-rl-0001', text: '已发出的回复' }], now: w.clock.t });
    ok(enq.ok === true && Boolean(w.svc.outbox.markSent('cm-rl-0001', { messageId: 'mid-rl-1', channel: 'uia', foregroundTouched: true }, w.clock.t)), '桥接重启在途用例：本回合已有成功回复入账');
    const rtReload = w.makeRuntime();
    const d = rtReload._debug();
    ok(d.state.chats[KEY_OWNER].turn === null && d.state.counters.turnsInterrupted >= 1, '桥接重启恢复：清在途回合、记 interrupted');
    ok(!d.state.chats[KEY_OWNER].unread.some((m) => m.msgId === 'rl-1') && !d.state.chats[KEY_OWNER].wake, '本回合已有成功发送：重启后不把已回复批次退回未读、不重复排唤醒（不会重复回复）');
  }

  // ══ 9. prompt 组装纯函数单独回归：场景段/初始提示/记忆/交接块/兜底 ═══════════════════════
  {
    const tmp = tempDir('prompt');
    const charDir = path.join(tmp, 'char-a'); fs.mkdirSync(charDir, { recursive: true });
    const base = {
      characterDir: charDir, wakeKey: KEY_OWNER, characterName: '小A', headText: '我的微信小号：x；当前是私聊：主人。',
      statusText: '未读 1 条；唤醒原因：called。', notesLine: '这个会话还没有小抄记录。', tokenLine: '【会话令牌】wxs_TESTONLY', timeLine: '【现在】2027-01-15 16:00:00 +08:00（Asia/Shanghai）',
      snapshotText: '【本次消息快照】...m9...', memoryDigest: '【记忆 · 入口】MEMORY_MARKER', initialPrompt: 'INITIAL_MARKER', reason: 'mention_at',
    };
    const called = buildWechatWakePrompt({ ...base, scene: 'called' });
    ok(called.ok === true && called.scene === 'called', 'called 场景组装 ok');
    includes(called.text, '我是小A的微信面', 'called 身份'); includes(called.text, '【醒来 · 被叫】', 'called 事件段'); notIncludes(called.text, 'INITIAL_MARKER', '非首次不注入初始提示');
    includes(called.text, 'MEMORY_MARKER', '记忆摘要注入'); includes(called.text, 'm9', '快照块附加'); includes(called.text, 'wxs_TESTONLY', '令牌注入');
    const first = buildWechatWakePrompt({ ...base, scene: 'first', reason: 'bootstrap' });
    includes(first.text, 'INITIAL_MARKER', '首次注入初始提示'); includes(first.text, '【醒来 · 首次】', '首次事件段');
    const command = buildWechatWakePrompt({ ...base, scene: 'command', reason: 'command' });
    includes(command.text, '【醒来 · 派单】', 'command 事件段'); includes(command.text, 'wx_send_message', '派单提示可发送工具');
    const catchup = buildWechatWakePrompt({ ...base, scene: 'catchup', reason: 'catchup' });
    includes(catchup.text, '【醒来 · 补历史】', 'catchup 事件段');
    const withHandoff = buildWechatWakePrompt({ ...base, scene: 'called', handoffBlock: '【上一段交接】\nHANDOFF_MARKER' });
    ok(withHandoff.text.startsWith('【上一段交接】'), '交接块在最前'); includes(withHandoff.text, 'HANDOFF_MARKER', '交接内容');
    const cont = buildWechatContinuationPrompt({ ...base, reason: 'continue' });
  includes(cont.text, '【续接纪律】', '续接纪律'); includes(cont.text, 'm9', '续接快照'); includes(cont.text, 'wxs_TESTONLY', '续接令牌'); includes(cont.text, '【精简开场】', 'spine-continue');
  includes(cont.text, '【微信边界】', 'P74-R20：续接仍带安全边界段'); notIncludes(cont.text, '【这次醒来怎么做】', '续接不含醒来步骤'); includes(cont.text, '【状态】', '续接补运行必需的状态块'); includes(cont.text, '【本会话小抄】', '续接补一行小抄摘要');
    const fallback = buildWechatWakePrompt({ ...base, characterDir: path.join(tmp, 'no-such-dir'), scene: 'called' });
    ok(typeof fallback.text === 'string' && fallback.text.includes('wxs_TESTONLY'), '角色目录异常时仍有兜底提示');
    ok(WECHAT_DEBOUNCE_MS === 1500 && WECHAT_DEBOUNCE_MS > 0, '去抖窗口常量默认 1.5s');
  }

  console.log(`test-wechat-runtime: ${checks} 项断言通过`);
} finally {
  cleanup();
}
