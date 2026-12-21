#!/usr/bin/env node
// @domain config-security,bridge
/**
 * @file scripts/test-p77-s5-wechat-same-protection.mjs
 * @role P77-S5 后端门禁：微信群同类保护（纯函数 + 配置归一 + 运行时接线 + fake runtime 集成）。
 *   全部夹具在 os.tmpdir()/genzai-s5-* 临时目录；不发真实微信消息、不跑真实 helper、不写真实 data/config。
 *   覆盖：默认关闭零行为变化（同输入同 now/rng 落盘逐字节相同）/触发各路径（自由插话、group_open、
 *   online 批次、主动开话题、tick onWake）/冷却/到期恢复/群隔离/窗口过期/senderId 缺失/显式名单/豁免/
 *   鱼窝收紧/管理员主人私聊/被点名、叫名/别名、引用放行/关闭即时恢复/持久化重启/日志与只读接口脱敏。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_WECHAT_FISH_GUARD, normalizeWechatFishGuard, normalizeWechatName, isSameKindName,
  classifyWechatSender, assessWechatSameKind, cooldownActive, triggerCooldown,
  appendWechatFishGuardTrigger, sanitizeWechatFishGuardRecord, maskWechatGroupId,
  normalizeWechatSameProtectionState, sameProtectionConfigSummary, sameProtectionReasonText,
  viewWechatSameProtection, wechatLocalDayKey,
} from '../src/wechat/same-protection.js';
import { normalizeFishName, matchesFishName } from '../src/fish-name.js';
import { isFishName, normalizeQqFishGuard } from '../src/fish-guard.js';
import { DEFAULT_WECHAT_CONFIG, normalizeWechatConfig } from '../src/wechat/config.js';
import { createWechatToolService } from '../src/bridge/wechat/tool-service.js';
import { createWechatRuntime } from '../src/bridge/wechat/runtime.js';
import { createChatPolicyRuntime } from '../src/conversation/chat-policy-runtime.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };
const includes = (text, part, label) => { checks += 1; assert.ok(String(text).includes(part), `${label}：应包含 ${JSON.stringify(part)}`); };
const notIncludes = (text, part, label) => { checks += 1; assert.ok(!String(text).includes(part), `${label}：不应包含 ${JSON.stringify(part)}`); };

const T0 = 1_800_000_000_000; // 2027-01-15 16:00 Asia/Shanghai（非安静时段）
const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const GROUP = '10001@chatroom';
const GROUP2 = '20002@chatroom';
const KEY_GROUP = `wechat:${ACCOUNT}:group:${GROUP}`;
const KEY_GROUP2 = `wechat:${ACCOUNT}:group:${GROUP2}`;
const GKEY = maskWechatGroupId(KEY_GROUP);
const GKEY2 = maskWechatGroupId(KEY_GROUP2);
const FISH = [
  { senderId: 'wxid_fish_a_secret', senderName: '肥鱼甲' },
  { senderId: 'wxid_fish_b_secret', senderName: '大肥鱼' },
  { senderId: 'wxid_fish_c_secret', senderName: '摸鱼' },
  { senderId: 'wxid_fish_d_secret', senderName: '肥鱼丁' },
  { senderId: 'wxid_fish_e_secret', senderName: '肥鱼戊' },
  { senderId: 'wxid_fish_f_secret', senderName: '肥鱼己' },
  { senderId: 'wxid_fish_g_secret', senderName: '肥鱼庚' },
  { senderId: 'wxid_fish_h_secret', senderName: '肥鱼辛' },
];
const HUMAN = { senderId: 'wxid_human_secret', senderName: '普通朋友' };

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s5-${prefix}-`));
  assert.ok(dir.startsWith(os.tmpdir()) && path.basename(dir).startsWith('genzai-s5-'), '临时目录必须从 TEMP 派生');
  tempDirs.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of tempDirs) {
    try {
      assert.ok(dir.startsWith(os.tmpdir()) && path.basename(dir).startsWith('genzai-s5-'), '只删自己的临时目录');
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function baseConfig(patch = {}) {
  const cfg = {
    timezone: 'Asia/Shanghai',
    ownerQQ: '10001',
    dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
    characterHome: { enabled: true, memoryEnabled: true },
    subsystems: {
      main: { enabled: true },
      wechat: { enabled: true, mode: 'ondemand', model: '', effort: '', preset: 'genzai-wechat', contextBudgetTokens: 300000, forceAtTokens: 350000, handoffEnabled: true, maxWakeChars: 60000 },
    },
    wechat: {
      admin: [OWNER], allow: { private: [FRIEND], groups: [GROUP, GROUP2] }, deny: { users: [] },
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
  const calls = { create: [], prompt: [] };
  const state = { seq: 0 };
  const api = {
    workspace: { archiveSession: async () => ({ result: { ok: true, value: {} } }) },
    sessions: {
      create: async (arg) => { calls.create.push(arg); state.seq += 1; return { result: { ok: true, value: { sessionId: `sess-s5-${state.seq}` } } }; },
      rename: async () => ({ result: { ok: true, value: {} } }),
      selectModel: async () => ({ result: { ok: true, value: { selected: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'default' } } } }),
      prompt: async (arg) => { calls.prompt.push(arg); return { result: { ok: true, value: {} } }; },
      list: async () => ({ result: { ok: true, value: { items: [] } } }),
    },
    events: { follow: () => {}, forget: () => {}, mux: null },
  };
  return { api, calls };
}

/** 全内存 fake helper（没有端口/进程/网络）：只实现 runtime 轮询用到的 health/listChats/getMessages。 */
function makeFakeHelper() {
  const chats = new Map();
  const messages = new Map();
  let cursorSeq = 0;
  return {
    addChat(chatId, chatType, name) { chats.set(chatId, { chatId, chatType, name }); if (!messages.has(chatId)) messages.set(chatId, []); },
    push(chatId, msg) { if (!messages.has(chatId)) messages.set(chatId, []); messages.get(chatId).push(msg); },
    async health() { return { ok: true, health: { loggedIn: true, account: { id: ACCOUNT, name: '小号夹具' } } }; },
    async listChats() { return { ok: true, chats: [...chats.values()] }; },
    async getMessages(chatId, query) {
      const list = messages.get(chatId) || [];
      let out = list;
      if (query && query.since) {
        const since = String(query.since);
        if (since.startsWith('c:')) { const idx = Number(since.slice(2)) || 0; out = list.slice(idx); }
      }
      const next = `c:${list.length}`;
      return { ok: true, messages: out.map((m) => ({ ...m })), nextCursor: next, hasMore: false };
    },
  };
}

function makeWorld({ patch = {}, debounceMs = 10_000_000, nowValue = T0 } = {}) {
  const tmp = tempDir('world');
  const cfg = baseConfig(patch);
  const charDir = path.join(tmp, 'characters', 'char-a');
  fs.mkdirSync(charDir, { recursive: true });
  fs.writeFileSync(path.join(charDir, 'profile.json'), JSON.stringify({ version: 1, displayName: '小A', wechat: { account: ACCOUNT } }), 'utf8');
  const chars = [{ id: 'char-a', name: '小A', dir: charDir }];
  const listCharacters = () => chars;
  const readProfile = (arg) => { const dir = typeof arg === 'string' ? arg : arg?.dir; try { return JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')); } catch { return null; } };
  const helper = makeFakeHelper();
  const svc = createWechatToolService({ dataRoot: tmp, getWechatConfig: () => cfg.wechat });
  const { api, calls } = makeFakeDsh();
  const clock = { t: nowValue };
  const rngState = { values: [0], index: 0, calls: 0 };
  const rng = () => { rngState.calls += 1; const v = rngState.values[rngState.index % rngState.values.length]; rngState.index += 1; return v; };
  const memory = [];
  const chatPolicyRuntime = createChatPolicyRuntime({ now: () => clock.t });
  let seq = 0;
  const runtime = createWechatRuntime({
    dataRoot: tmp, stateDir: path.join(tmp, 'state'), getConfig: () => cfg, svc, api, helper,
    listCharacters, readProfile, now: () => clock.t, random: rng,
    debounceMs, turnTimeoutMs: 60000, readFingerprints: () => ({ wechat: 'fp-s5' }),
    ensureWorkspaceFn: async () => 'ws-wechat-s5', helperSupervisor: null, log: () => {},
    isSleepingAt: () => false, appendMemory: (dir, event) => { memory.push(event); return { ok: true, duplicate: false }; },
    chatPolicyRuntime,
  });
  const push = (chatId, over = {}) => {
    seq += 1;
    const msg = {
      msgId: over.msgId || `m-${seq}`, chatId, chatType: chatId.endsWith('@chatroom') ? 'group' : 'private',
      senderId: over.senderId ?? FRIEND, senderName: over.senderName ?? '朋友', text: over.text ?? '在吗',
      timestamp: over.timestamp ?? clock.t, mentionedMe: over.mentionedMe === true, quotedMe: over.quotedMe === true,
      quote: over.quote ?? null, media: over.media ?? [], ...over,
    };
    helper.push(chatId, msg);
    return msg;
  };
  helper.addChat(GROUP, 'group', '摸鱼测试群');
  helper.addChat(GROUP2, 'group', '第二测试群');
  helper.addChat(FRIEND, 'private', '朋友');
  const debug = () => runtime._debug().state;
  const persisted = () => JSON.parse(fs.readFileSync(path.join(tmp, 'state', 'wechat-runtime.json'), 'utf8'));
  return { tmp, cfg, charDir, svc, api, calls, clock, rngState, memory, chatPolicyRuntime, runtime, helper, push, debug, persisted };
}

try {
  // ══ 1. 默认值与归一 ═══════════════════════════════════════════════════════════
  {
    eq({ ...DEFAULT_WECHAT_FISH_GUARD }, {
      enabled: false, windowMs: 600000, cooldownMs: 600000, maxSameSenders: 3, maxSameMessages: 8,
      maxSameRatio: 0.6, minSample: 8, singleSameMaxConsecutive: 5, maxConsecutiveSame: 5,
      namePrefixes: [], nameContains: ['肥鱼'], nameSuffixes: ['肥鱼', 'fish', '鱼'],
      groupNameContains: ['肥鱼', 'fish'], groupNestMaxSameSenders: 2,
      sameIds: [], exemptIds: [], exemptNames: [], bypassDirectAddress: true, blockWakes: true,
    }, '微信同类保护默认值与契约 §2.4 一致（enabled=false）');
    ok(Object.isFrozen(DEFAULT_WECHAT_FISH_GUARD) && Object.isFrozen(DEFAULT_WECHAT_FISH_GUARD.nameContains), '默认值对象与数组冻结');
    eq(DEFAULT_WECHAT_CONFIG.fishGuard, DEFAULT_WECHAT_FISH_GUARD, 'DEFAULT_WECHAT_CONFIG.fishGuard 引用同一真源');
    const normDefault = normalizeWechatConfig({});
    eq(normDefault.fishGuard, DEFAULT_WECHAT_FISH_GUARD, 'normalizeWechatConfig({}).fishGuard = 默认值（默认关闭）');
    ok(normDefault.fishGuard.enabled === false, '归一后默认关闭');
    for (const dirty of [undefined, null, 0, 'wechat', [], true]) eq(normalizeWechatFishGuard(dirty), DEFAULT_WECHAT_FISH_GUARD, `脏输入回默认：${String(dirty)}`);
    const n = normalizeWechatFishGuard({
      enabled: 'true', windowMs: 1, cooldownMs: 1e12, maxSameSenders: 0, maxSameMessages: 1, maxSameRatio: 5,
      minSample: 1, singleSameMaxConsecutive: 1, maxConsecutiveSame: 99, groupNestMaxSameSenders: 1,
      nameContains: ['肥鱼', ' 肥鱼 ', '', 'Fish', 'fish'], nameSuffixes: '鱼, fish，鱼',
      sameIds: [' a ', 'a', '', 'b'], exemptIds: ' x, y ,x', exemptNames: [' 肥 鱼 ', '肥鱼', '路人'], bypassDirectAddress: false, blockWakes: 'no',
      customKeep: { any: 1 },
    });
    ok(n.enabled === false, '布尔只认真布尔：字符串 true 不启用');
    eq(n.windowMs, 60000, 'windowMs 下限 60000');
    eq(n.cooldownMs, 86400000, 'cooldownMs 上限 86400000');
    eq([n.maxSameSenders, n.maxSameMessages, n.minSample, n.singleSameMaxConsecutive, n.maxConsecutiveSame, n.groupNestMaxSameSenders],
      [2, 2, 2, 2, 30, 2], '整数阈值夹取');
    eq(n.maxSameRatio, 1, 'maxSameRatio 夹到 1');
    eq(n.nameContains, ['肥鱼', 'Fish'], '识别词按归一 key 去重、保留原写法（Fish/fish 同 key）');
    eq(n.nameSuffixes, ['鱼', 'fish'], '字符串名单支持逗号/中文逗号分隔并去重');
    eq(n.sameIds, ['a', 'b'], 'sameIds 去空白去重');
    eq(n.exemptIds, ['x', 'y'], 'exemptIds 去空白去重');
    eq(n.exemptNames, ['肥 鱼', '路人'], 'exemptNames 按归一 key 去重');
    ok(n.bypassDirectAddress === true, 'bypassDirectAddress 本版固定 true（传 false 也不放开关成拦）');
    ok(n.blockWakes === true, 'blockWakes 非布尔回默认 true');
    eq(normalizeWechatFishGuard({ blockWakes: false }).blockWakes, false, 'blockWakes 可显式关（只记录不硬拦）');
    eq(n.customKeep, { any: 1 }, 'normalizeWechatFishGuard 保留未知键');
    const many = normalizeWechatFishGuard({
      nameContains: Array.from({ length: 60 }, (_, i) => `关键${String.fromCharCode(0x4e00 + i)}`),
      sameIds: Array.from({ length: 240 }, (_, i) => `id_${i}`),
      exemptNames: Array.from({ length: 240 }, (_, i) => `豁免${String.fromCharCode(0x4e00 + i)}`),
    });
    eq([many.nameContains.length, many.sameIds.length, many.exemptNames.length], [50, 200, 200], '名单上限 50/200/200');
    const idem = normalizeWechatFishGuard(n);
    ok(JSON.stringify(normalizeWechatFishGuard(idem)) === JSON.stringify(idem), '归一幂等');
    eq(normalizeWechatConfig({ fishGuard: { enabled: true, maxSameSenders: 4 } }).fishGuard.enabled, true, 'wechat.fishGuard 经 normalizeWechatConfig 透传');
  }

  // ══ 2. 同类昵称归一与 QQ 同口径（共享 src/fish-name.js）═════════════════════════
  {
    const samples = ['肥鱼', '大肥鱼研究员', '摸鱼', 'Fish', 'fish_2', 'fish02', '鱼✨', '🐟fish', 'ＦＩＳＨ', '肥 鱼\u200b', '普通路人', '', null, 'Fish—', '小鱼干'];
    for (const s of samples) eq(normalizeWechatName(s), normalizeFishName(s), `微信/QQ 昵称归一一致：${JSON.stringify(s)}`);
    const wCfg = normalizeWechatFishGuard({});
    const qCfg = normalizeQqFishGuard({ namePrefixes: wCfg.namePrefixes, nameContains: wCfg.nameContains, nameSuffixes: wCfg.nameSuffixes, exemptNames: wCfg.exemptNames, groupNameSuffixes: wCfg.groupNameContains });
    for (const s of samples) eq(isSameKindName(s, wCfg), isFishName(s, qCfg), `微信/QQ 同类判定一致：${JSON.stringify(s)}`);
    eq(isSameKindName('摸鱼', { ...wCfg, exemptNames: ['摸 鱼'] }), false, '豁免昵称优先于命中');
    eq(matchesFishName('DSH摸鱼', { namePrefixes: ['dsh'] }), true, '前缀词命中');
    ok(isSameKindName('肥鱼', wCfg) && !isSameKindName('普通路人', wCfg), '默认识别词：肥鱼命中、路人不算');
  }

  // ══ 3. classifyWechatSender ═══════════════════════════════════════════════════
  {
    const cfg = normalizeWechatFishGuard({ sameIds: ['wxid_manual_same'], exemptIds: ['wxid_exempt'], exemptNames: ['豁免鱼'] });
    const mk = (over) => ({ senderId: 'wxid_a', senderName: '肥鱼甲', ...over });
    eq(classifyWechatSender(mk({ isSelf: true }), cfg), false, 'isSelf → false');
    eq(classifyWechatSender(mk({}), cfg, 'wxid_a'), false, 'senderId=自身 → false');
    eq(classifyWechatSender(mk({ kind: 'poke', senderName: '肥鱼' }), cfg), false, 'poke 非文本事件不计数');
    eq(classifyWechatSender(mk({ senderId: 'wxid_exempt' }), cfg), false, 'exemptIds → false');
    eq(classifyWechatSender(mk({ senderName: '豁免 鱼' }), cfg), false, 'exemptNames（归一后精确）→ false');
    eq(classifyWechatSender(mk({ senderId: 'wxid_manual_same', senderName: '普通路人' }), cfg), true, 'sameIds 命中 → true（不看昵称）');
    eq(classifyWechatSender(mk({ senderId: 'wxid_manual_same', senderName: '豁免鱼' }), cfg), false, '豁免昵称优先于 sameIds');
    eq(classifyWechatSender(mk({ senderId: 'wxid_other', senderName: '路人' }), cfg), false, '非同类 → false');
    eq(classifyWechatSender(mk({ senderId: '', senderName: '肥鱼甲' }), cfg), false, 'senderId 空：昵称命中也不计数');
    eq(classifyWechatSender(mk({ senderId: '   ', senderName: '肥鱼甲' }), cfg), false, 'senderId 纯空白：不计数');
    eq(classifyWechatSender(mk({ senderId: 'wxid_other', senderName: '大肥鱼' }), { ...cfg, enabled: false }), true, 'classify 不受 enabled 影响（由 assess 先判开关）');
    eq(classifyWechatSender(null, cfg), false, '非对象 → false');
  }

  // ══ 4. assessWechatSameKind：原因/阈值/窗口/群隔离/豁免/鱼窝 ═══════════════════
  {
    const disabled = assessWechatSameKind([{ ...FISH[0], timestamp: T0 }], { now: T0, cfg: { enabled: false } });
    ok(disabled.blocked === false && disabled.reason === '' && disabled.sameSenders === 0 && disabled.enabled === false, '关闭：永不判定触发');
    const mkMsg = (who, t, over = {}) => ({ senderId: who.senderId, senderName: who.senderName, timestamp: t, ...over });
    const ON = { enabled: true };
    // same-count：默认阈值 3
    const count = assessWechatSameKind([mkMsg(FISH[0], T0 - 3000), mkMsg(FISH[1], T0 - 2000), mkMsg(FISH[2], T0 - 1000)], { now: T0, cfg: ON });
    ok(count.blocked && count.reason === 'same-count' && count.sameSenders === 3 && count.sameMessages === 3 && count.totalMessages === 3 && count.ratio === 1, '不同同类发送者达到 3 → same-count');
    ok(count.namesPreview.includes('肥鱼甲') && count.namesPreview.length === 3, 'assessment.namesPreview 仅内存预览');
    // same-streak：至少 2 个发送者
    const streakCfg = { enabled: true, maxSameSenders: 20, maxConsecutiveSame: 3, singleSameMaxConsecutive: 10, minSample: 200 };
    const streak = assessWechatSameKind([mkMsg(HUMAN, T0 - 4000), mkMsg(FISH[0], T0 - 3000), mkMsg(FISH[1], T0 - 2000), mkMsg(FISH[1], T0 - 1000)], { now: T0, cfg: streakCfg });
    ok(streak.blocked && streak.reason === 'same-streak' && streak.consecutiveSame === 3 && streak.consecutiveSameSenders === 2, '连续同类 ≥ maxConsecutiveSame 且 ≥2 发送者 → same-streak');
    // same-streak-single
    const single = assessWechatSameKind([mkMsg(HUMAN, T0 - 5000), mkMsg(FISH[0], T0 - 4000), mkMsg(FISH[0], T0 - 3000), mkMsg(FISH[0], T0 - 2000), mkMsg(FISH[0], T0 - 1000)], { now: T0, cfg: { ...streakCfg, singleSameMaxConsecutive: 3 } });
    ok(single.blocked && single.reason === 'same-streak-single' && single.consecutiveSame === 4 && single.consecutiveSameSenders === 1, '单只同类连续 ≥ singleSameMaxConsecutive → same-streak-single');
    // same-ratio
    const ratioCfg = { enabled: true, maxSameSenders: 20, maxConsecutiveSame: 30, singleSameMaxConsecutive: 50, minSample: 4, maxSameMessages: 2, maxSameRatio: 0.5 };
    const ratio = assessWechatSameKind([mkMsg(FISH[0], T0 - 5000), mkMsg(HUMAN, T0 - 4000), mkMsg(FISH[1], T0 - 3000), mkMsg(HUMAN, T0 - 2000)], { now: T0, cfg: ratioCfg });
    ok(ratio.blocked && ratio.reason === 'same-ratio' && ratio.sameMessages === 2 && ratio.totalMessages === 4 && ratio.ratio === 0.5 && ratio.sameSenders === 2, '样本 ≥ minSample、条数 ≥ maxSameMessages、占比 ≥ maxSameRatio 且 ≥2 发送者 → same-ratio');
    const ratioFew = assessWechatSameKind([mkMsg(FISH[0], T0 - 5000), mkMsg(HUMAN, T0 - 4000), mkMsg(HUMAN, T0 - 3000), mkMsg(HUMAN, T0 - 2000)], { now: T0, cfg: ratioCfg });
    ok(ratioFew.blocked === false, '低于阈值不触发');
    // 窗口过期（严格 > now-windowMs）
    const winMsgs = [mkMsg(FISH[0], T0 - 600001), mkMsg(FISH[1], T0 - 600000), mkMsg(FISH[2], T0 - 599999)];
    const win = assessWechatSameKind(winMsgs, { now: T0, cfg: ON });
    ok(win.sameSenders === 1 && win.totalMessages === 1 && win.blocked === false, '窗口：time ≤ now-windowMs 的消息不计（严格大于）');
    // 群隔离
    const mixed = [
      mkMsg(FISH[0], T0 - 3000, { groupId: GROUP }), mkMsg(FISH[1], T0 - 2000, { groupId: GROUP2 }), mkMsg(FISH[2], T0 - 1000, { groupId: GROUP }),
    ];
    const g1 = assessWechatSameKind(mixed, { now: T0, cfg: ON, groupId: GROUP, groupName: '摸鱼测试群' });
    ok(g1.sameSenders === 2 && g1.totalMessages === 2 && g1.blocked === false, '群隔离：别群带 groupId 的消息不计入本群');
    const g2 = assessWechatSameKind(mixed, { now: T0, cfg: ON, groupId: GROUP2, groupName: '第二测试群' });
    ok(g2.sameSenders === 1 && g2.totalMessages === 1, '群隔离：本群只算本群消息');
    // 自身 / 非文本 / senderId 缺失 / 白名单外消息不传进来
    const odd = [
      mkMsg(FISH[0], T0 - 5000, { isSelf: true }), mkMsg(FISH[1], T0 - 4000, { kind: 'poke' }),
      mkMsg({ senderId: '', senderName: '肥鱼无号' }, T0 - 3000), mkMsg({ senderId: '  ', senderName: '肥鱼空白' }, T0 - 2000),
      mkMsg(HUMAN, T0 - 1000),
    ];
    const oddA = assessWechatSameKind(odd, { now: T0, cfg: ON });
    ok(oddA.sameMessages === 0 && oddA.sameSenders === 0 && oddA.blocked === false, '自身 / poke / senderId 缺失：都不计入同类');
    ok(oddA.totalMessages === 3, 'senderId 缺失的普通消息只算非自身样本、不算同类（不豁免整群）');
    // 显式名单与豁免
    const listCfg = { enabled: true, maxSameSenders: 2, exemptNames: ['肥鱼甲'], sameIds: ['wxid_plain_same'] };
    const listMsgs = [mkMsg({ senderId: 'wxid_plain_same', senderName: '普通路人' }, T0 - 3000), mkMsg(FISH[0], T0 - 2000), mkMsg(FISH[1], T0 - 1000)];
    const listed = assessWechatSameKind(listMsgs, { now: T0, cfg: listCfg });
    ok(listed.sameSenders === 2 && listed.sameMessages === 2 && listed.reason === 'same-count', 'sameIds 直接认定 + exemptNames 排除（路人 sameId + 大鱼不算）');
    // 鱼窝收紧
    const nest = assessWechatSameKind([mkMsg(FISH[0], T0 - 2000), mkMsg(FISH[1], T0 - 1000)], { now: T0, cfg: ON, groupName: '摸鱼肥鱼窝' });
    ok(nest.blocked && nest.reason === 'same-count' && nest.groupIsNest && nest.effectiveMaxSameSenders === 2 && nest.sameSenders === 2, '群名像鱼窝（含“肥鱼/fish”）→ 阈值收紧到 min(maxSameSenders, groupNestMaxSameSenders)=2');
    const noNest = assessWechatSameKind([mkMsg(FISH[0], T0 - 2000), mkMsg(FISH[1], T0 - 1000)], { now: T0, cfg: ON, groupName: '普通聊天群' });
    ok(!noNest.blocked && !noNest.groupIsNest && noNest.effectiveMaxSameSenders === 3, '普通群名不收紧');
    const customNest = assessWechatSameKind([mkMsg(FISH[0], T0 - 2000), mkMsg(FISH[1], T0 - 1000)], { now: T0, cfg: { enabled: true, maxSameSenders: 5, groupNestMaxSameSenders: 4 }, groupName: '普通群' });
    ok(!customNest.blocked, '自定义阈值生效（maxSameSenders=5 时 2 人不触发）');
  }

  // ══ 5. 冷却纯函数 / 追加记录 / 脱敏 / 只读视图 ═════════════════════════════════
  {
    ok(cooldownActive(T0 + 1, T0) && !cooldownActive(T0, T0) && !cooldownActive(T0 - 1, T0) && !cooldownActive('x', T0) && !cooldownActive(undefined, T0), '冷却到期自动失效');
    eq(triggerCooldown(0, T0, 600000), T0 + 600000, '新触发 until = now + cooldownMs');
    eq(triggerCooldown(T0 + 700000, T0, 600000), T0 + 700000, '新触发取 max(现 until, now+cooldownMs)');
    eq(triggerCooldown(T0 - 100, T0, 600000), T0 + 600000, '旧 until 已过期：取 now+cooldownMs');
    const assessment = { reason: 'same-count', sameSenders: 3, sameMessages: 6, totalMessages: 8, ratio: 0.75, consecutiveSame: 2, namesPreview: ['肥鱼甲', '大肥鱼'] };
    const state = { until: 0, log: [] };
    appendWechatFishGuardTrigger(state, { groupId: GROUP, groupName: '摸鱼测试群', until: T0 + 600000, now: T0, assessment });
    ok(state.until === T0 + 600000 && state.log.length === 1, 'append 写入冷却与日志');
    eq(Object.keys(state.log[0]).sort(), ['at', 'consecutiveSame', 'groupId', 'groupName', 'reason', 'sameMessages', 'sameRatio', 'sameSenders', 'totalMessages', 'until'].sort(), '日志字段严格白名单（无正文、无昵称列表）');
    ok(/^g-[0-9a-f]{8}$/.test(state.log[0].groupId), '日志 groupId 是短哈希标签，不是原始群 id');
    notIncludes(JSON.stringify(state.log[0]), GROUP, '日志不含完整群 id');
    notIncludes(JSON.stringify(state.log[0]), '肥鱼甲', '日志不含发送者昵称');
    notIncludes(JSON.stringify(state), 'namesPreview', '日志不落 namesPreview');
    for (let i = 1; i < 35; i += 1) appendWechatFishGuardTrigger(state, { groupId: GROUP, groupName: '摸鱼测试群', until: T0 + 600000 + i, now: T0 + i, assessment });
    ok(state.log.length === 30 && state.log[29].at === T0 + 34 && state.log[0].at === T0 + 5, '每群最多 30 条，保留最新');
    ok(state.until === T0 + 600000 + 34, 'append 只把 until 往大取');
    const dirtyLog = [{ at: T0, groupId: GROUP, groupName: 'wxid_leak_group 10001@chatroom', reason: 'same-ratio', sameSenders: 2, sameMessages: 2, totalMessages: 3, sameRatio: 0.66, consecutiveSame: 1, until: T0 + 1, text: '机密正文', senderNames: ['肥鱼甲'], token: 'secret' }];
    const normalizedState = normalizeWechatSameProtectionState({ groups: { [GKEY]: { until: T0 + 1, log: dirtyLog }, bad: { log: dirtyLog }, [GKEY2]: { until: 'x', log: [] } } });
    eq(Object.keys(normalizedState.groups), [GKEY], '运行态归一：只留合法微信群 key，空状态丢弃');
    const cleanRec = normalizedState.groups[GKEY].log[0];
    ok(/^g-[0-9a-f]{8}$/.test(cleanRec.groupId) && !JSON.stringify(cleanRec).includes('wxid_leak') && !JSON.stringify(cleanRec).includes('10001@chatroom') && !JSON.stringify(cleanRec).includes('机密正文') && !JSON.stringify(cleanRec).includes('senderNames'), '持久化/读回时再次清洗：raw id 重哈希、群名脱敏、未知键丢弃');
    eq(sanitizeWechatFishGuardRecord({ reason: 'arbitrary', groupId: '', at: -5 }), { at: 0, groupId: '', groupName: '', reason: '', sameSenders: 0, sameMessages: 0, totalMessages: 0, sameRatio: 0, consecutiveSame: 0, until: 0 }, 'sanitize 非法 reason 清空、负数归零');
    eq(sanitizeWechatFishGuardRecord(null), null, 'sanitize 非对象 → null');
    eq(maskWechatGroupId(GROUP), maskWechatGroupId(GROUP), '群短标签稳定');
    ok(maskWechatGroupId(GROUP) !== maskWechatGroupId(GROUP2), '不同群不同短标签');
    // 只读视图
    const groupLogState = {
      groups: {
        [GKEY]: { until: T0 + 5000, log: [
          { at: T0 - 1000, groupId: maskWechatGroupId(GROUP), groupName: '摸鱼测试群', reason: 'same-count', sameSenders: 3, sameMessages: 5, totalMessages: 6, sameRatio: 0.83, consecutiveSame: 2, until: T0 + 5000 },
          { at: T0 - 200000, groupId: maskWechatGroupId(GROUP), groupName: '摸鱼测试群', reason: 'same-streak', sameSenders: 2, sameMessages: 4, totalMessages: 4, sameRatio: 1, consecutiveSame: 4, until: T0 - 100000 },
        ] },
        [GKEY2]: { until: T0 - 1, log: [
          { at: T0 - 60000, groupId: maskWechatGroupId(GROUP2), groupName: '第二测试群', reason: 'same-ratio', sameSenders: 2, sameMessages: 3, totalMessages: 4, sameRatio: 0.75, consecutiveSame: 1, until: T0 - 1 },
        ] },
      },
    };
    const onView = viewWechatSameProtection(groupLogState, { cfg: { enabled: true }, now: T0, timeZone: 'Asia/Shanghai' });
    ok(onView.enabled === true && onView.activeGroups.length === 1 && /^g-[0-9a-f]{8}$/.test(onView.activeGroups[0].group), '视图 activeGroups 只给短标签 + until');
    ok(onView.activeGroups[0].until === T0 + 5000, '视图 activeGroups 只含未到期冷却');
    eq(onView.records.map((r) => r.at), [T0 - 1000, T0 - 60000, T0 - 200000], '视图记录按 at 倒序合并多群');
    ok(onView.records[0].active === true && onView.records[1].active === false && onView.records[2].active === false, '记录 active 按冷却截止判断');
    ok(onView.records.every((r) => typeof r.reasonText === 'string' && r.reasonText.length > 0), '记录带中文 reasonText');
    eq(onView.todayCount, onView.records.filter((r) => wechatLocalDayKey(r.at, 'Asia/Shanghai') === wechatLocalDayKey(T0, 'Asia/Shanghai')).length, 'todayCount 按注入时区的自然日统计');
    const cfgSum = sameProtectionConfigSummary({ enabled: true, sameIds: ['wxid_secret_same'], exemptIds: ['wxid_secret_ex'], exemptNames: ['秘密豁免'], maxSameSenders: 4 });
    ok(cfgSum.sameIdCount === 1 && cfgSum.exemptIdCount === 1 && cfgSum.exemptNameCount === 1 && !JSON.stringify(cfgSum).includes('wxid_secret') && !JSON.stringify(cfgSum).includes('秘密豁免'), '配置摘要只给名单条数，不给原始 id/昵称');
    ok(!Object.prototype.hasOwnProperty.call(cfgSum, 'sameIds') && !Object.prototype.hasOwnProperty.call(cfgSum, 'exemptIds') && !Object.prototype.hasOwnProperty.call(cfgSum, 'exemptNames'), '配置摘要无原始名单键');
    const offView = viewWechatSameProtection(groupLogState, { cfg: { enabled: false }, now: T0 });
    ok(offView.enabled === false && offView.activeGroups.length === 0 && offView.records.every((r) => r.active === false) && offView.records.length === 3, '关闭后视图不再显示生效中的冷却/记录状态，但历史脱敏记录保留可读');
    notIncludes(JSON.stringify(onView), 'wxid_fish', '只读视图不含任何完整 wxid');
    notIncludes(JSON.stringify(onView), GROUP, '只读视图不含完整群 id');
    eq(sameProtectionReasonText('same-streak-single'), '同一同类账号连发', '原因码中文说明');
    eq(sameProtectionReasonText('cooldown'), '保护冷却中', 'cooldown 中文说明');
  }

  // ══ 6. fake runtime：默认关闭零行为变化（同输入同 now/rng 落盘逐字节相同）══════════
  {
    const mk = (fishGuard) => makeWorld({
      patch: {
        wechat: {
          group: { requireAt: true, names: ['小助手'], aliases: ['小助'], freeChat: { enabled: true, chance: 1, cooldownSec: 0, maxRepliesPerMinute: 100 } },
          ...(fishGuard === undefined ? {} : { fishGuard }),
        },
        subsystems: { main: { enabled: true, quietHours: [], quietStart: '', quietEnd: '', rhythm: { quietHours: [] } }, wechat: { enabled: true } },
      },
    });
    const feed = (w) => {
      w.rngState.values = [0.01, 0.5, 0.01, 0.99, 0.01];
      w.push(GROUP, { ...FISH[0], msgId: 'd1', text: '普通消息一', timestamp: T0 });
      w.push(GROUP, { ...FISH[1], msgId: 'd2', text: '普通消息二', timestamp: T0 + 1000 });
      w.push(GROUP, { ...FISH[2], msgId: 'd3', text: '普通消息三', timestamp: T0 + 2000, mentionedMe: true });
      w.push(GROUP, { ...FISH[3], msgId: 'd4', text: '普通消息四', timestamp: T0 + 3000 });
      w.push(GROUP, { ...FISH[4], msgId: 'd5', text: '普通消息五', timestamp: T0 + 4000 });
    };
    const a = mk(undefined); const b = mk({ enabled: false });
    feed(a);
    feed(b);
    // 两个 world 的助手队列相同、rng 序列相同；tick 前重置 rng 游标各自摄入全部 5 条
    const run = async (w) => {
      w.rngState.values = [0.01, 0.5, 0.01, 0.99, 0.01]; w.rngState.index = 0; w.rngState.calls = 0;
      await w.runtime.tick();
      return w.rngState.calls;
    };
    // 重置两个 world 的助手队列（feed 已灌入），直接 tick 一次摄入全部
    const callsA = await run(a); const callsB = await run(b);
    ok(callsA === callsB && callsA === 4, `关闭时 rng 消耗与旧行为一致（4 条非点名普通消息各掷一次；@ 消息不掷）`, `${callsA}/${callsB}`);
    const pa = JSON.stringify(a.persisted()); const pb = JSON.stringify(b.persisted());
    ok(pa === pb, '关闭（缺省 vs 显式 enabled:false）落盘运行态逐字节相同');
    const parsed = JSON.parse(pa);
    ok(!Object.prototype.hasOwnProperty.call(parsed, 'sameProtection'), '关闭时运行态没有新增 sameProtection 键（旧形状不变）');
    ok(parsed.counters.wakeScheduled === 5 && parsed.chats[KEY_GROUP].wake && parsed.chats[KEY_GROUP].wake.reason === 'free_chat', '关闭时同类扎堆（5 个同类发送者）仍按旧逻辑自由插话唤醒');
    ok(parsed.chats[KEY_GROUP].freeChat.lastFreeChatAt === T0, '关闭时 freeChat 状态按旧逻辑更新');
    ok(parsed.chats[KEY_GROUP].history.length === 5, '关闭时历史照常入档');
    const ov = a.runtime.overview();
    ok(ov.sameProtection && ov.sameProtection.enabled === false && ov.sameProtection.records.length === 0 && ov.sameProtection.todayCount === 0 && ov.sameProtection.activeGroups.length === 0, '默认关闭 overview.sameProtection 为关、空记录、0 计数');
    ok(ov.sameProtection.config.enabled === false, 'overview.sameProtection.config 摘要来自归一真源');
  }

  // ══ 7. fake runtime：旧 freeChat 路径被拦截 / 冷却 / 点名/叫名/引用/管理员放行 / 不改历史记忆 / 冷却不延长 ══
  {
    const patch = {
      wechat: {
        admin: [OWNER], allow: { private: [FRIEND], groups: [GROUP, GROUP2] }, deny: { users: [] },
        group: { requireAt: true, names: ['小助手'], aliases: ['小助'], freeChat: { enabled: true, chance: 1, cooldownSec: 0, maxRepliesPerMinute: 100 } },
        fishGuard: {
          enabled: true, windowMs: 600000, cooldownMs: 600000, maxSameSenders: 2, maxSameMessages: 100, maxSameRatio: 1,
          minSample: 200, singleSameMaxConsecutive: 50, maxConsecutiveSame: 30,
        },
      },
      subsystems: { main: { enabled: true, quietHours: [], quietStart: '', quietEnd: '', rhythm: { quietHours: [] } } },
    };
    const w = makeWorld({ patch });
    w.rngState.values = [0.01];
    w.push(GROUP, { ...FISH[0], msgId: 'f1', text: '普通聊天一', timestamp: T0 });
    await w.runtime.tick();
    let st = w.debug();
    ok(st.counters.wakeScheduled === 1 && st.chats[KEY_GROUP].wake.reason === 'free_chat' && st.chats[KEY_GROUP].freeChat.lastFreeChatAt === T0, '第一位同类：不触发，自由插话照常排唤醒并写 freeChat 状态');
    ok(st.sameProtection === undefined, '未触发时不写 sameProtection 状态');
    const historyAfter1 = st.chats[KEY_GROUP].history.length;
    const memoryAfter1 = w.memory.length;
    ok(historyAfter1 === 1 && memoryAfter1 === 1, '历史/短时记忆照常记录第一条');

    w.clock.t = T0 + 1000; w.push(GROUP, { ...FISH[1], msgId: 'f2', text: '普通聊天二', timestamp: T0 + 1000 });
    await w.runtime.tick();
    st = w.debug();
    ok(st.counters.wakeScheduled === 1 && st.chats[KEY_GROUP].wake.lastAt === T0, '第二位同类达到阈值：不排新唤醒（旧 wake 不被刷新）');
    ok(st.chats[KEY_GROUP].freeChat.lastFreeChatAt === T0, '被接住的自由插话不消耗 freeChat.lastFreeChatAt（不冒充插话发生）');
    ok(st.sameProtection && st.sameProtection.groups[GKEY].until === T0 + 1000 + 600000 && st.sameProtection.groups[GKEY].log.length === 1, '触发写入冷却 until = now + cooldownMs 与一条日志');
    const rec1 = st.sameProtection.groups[GKEY].log[0];
    ok(rec1.reason === 'same-count' && rec1.sameSenders === 2 && rec1.sameMessages === 2 && rec1.totalMessages === 2 && rec1.sameRatio === 1 && rec1.consecutiveSame === 2, '日志含原因/同类人数/条数/占比/连续数', JSON.stringify(rec1));
    ok(st.chats[KEY_GROUP].history.length === 2 && w.memory.length === 2, '保护不删/不拦历史和短时记忆（两条都在）');
    notIncludes(JSON.stringify(st.sameProtection), '普通聊天', '运行态触发日志不存消息正文');
    notIncludes(JSON.stringify(st.sameProtection), 'wxid_fish', '运行态触发日志不存发送者 wxid');
    notIncludes(JSON.stringify(st.sameProtection), GROUP, '运行态触发日志不存完整群 id');

    // 冷却期内：自动路径继续不醒，不新增日志、不延长 until、不消耗 freeChat
    w.clock.t = T0 + 2000; w.push(GROUP, { ...FISH[2], msgId: 'f3', text: '普通聊天三', timestamp: T0 + 2000 });
    await w.runtime.tick();
    st = w.debug();
    const untilAfterTrigger = st.sameProtection.groups[GKEY].until;
    ok(st.counters.wakeScheduled === 1 && st.sameProtection.groups[GKEY].log.length === 1, '冷却期内自动路径（free_chat）不排唤醒、不刷日志');
    ok(st.sameProtection.groups[GKEY].until === untilAfterTrigger && st.chats[KEY_GROUP].freeChat.lastFreeChatAt === T0, '冷却期内不延长 until、不消耗 freeChat 状态');

    // 冷却期内直接找 ta：@ / 叫名+别名 / 引用 / 管理员在群里 都照常唤醒，且不延长冷却、不加日志
    const directCases = [
      { who: FISH[3], over: { msgId: 'f4', text: '@小助手 来一下', mentionedMe: true }, label: '被 @' },
      { who: FISH[4], over: { msgId: 'f5', text: '小助 你在吗' }, label: '叫到别名（文本兜底）' },
      { who: FISH[5], over: { msgId: 'f6', text: '回复你', quotedMe: true }, label: '引用 ta 的消息' },
      { who: { senderId: OWNER, senderName: '主人' }, over: { msgId: 'f7', text: '普通指令（管理员在群里）' }, label: '管理员在群里的发言' },
    ];
    let expectedWakes = 1;
    for (const item of directCases) {
      w.clock.t += 1000;
      w.push(GROUP, { ...item.who, ...item.over, timestamp: w.clock.t });
      await w.runtime.tick();
      st = w.debug();
      expectedWakes += 1;
      ok(st.counters.wakeScheduled === expectedWakes, `${item.label}：冷却期内照常排唤醒`);
      ok(st.sameProtection.groups[GKEY].until === untilAfterTrigger && st.sameProtection.groups[GKEY].log.length === 1, `${item.label}：不延长冷却、不新增触发记录`);
    }
    eq(st.chats[KEY_GROUP].wake.reason, 'free_chat', '管理员普通群消息走 free_chat 自动路径也被放行（旧 wake 保留）');
    ok(st.chats[KEY_GROUP].history.length === 7 && w.memory.length === 7, '直接找 ta 的消息同样照常入历史与短时记忆');
    const freeBefore = st.chats[KEY_GROUP].freeChat.lastFreeChatAt;
    ok(freeBefore === w.clock.t, '放行的自动路径提交 freeChat 状态（管理员那条 normal 消息）');

    // 持久化 + 重启：冷却与记录仍在（模拟重启：_reload 后从盘读回）
    const ovBefore = w.runtime.overview();
    ok(ovBefore.sameProtection.enabled === true && ovBefore.sameProtection.activeGroups.length === 1 && ovBefore.sameProtection.records.length === 1 && /^g-[0-9a-f]{8}$/.test(ovBefore.sameProtection.activeGroups[0].group), 'overview.sameProtection：启用/活跃冷却短标签/记录 1 条');
    ok(ovBefore.sameProtection.activeGroups[0].group === maskWechatGroupId(KEY_GROUP), 'activeGroups.group 是群的短哈希标签（与只读日志同一标签）');
    const viewJson = JSON.stringify(ovBefore.sameProtection);
    for (const secret of ['wxid_fish', 'wxid_owner', 'wxid_friend', '10001@chatroom', '20002@chatroom', '普通聊天', '@小助手', '小助 你在吗', '肥鱼甲', '大肥鱼', '主人']) {
      notIncludes(viewJson, secret, `overview.sameProtection 脱敏：不含「${secret}」`);
    }
    ok(ovBefore.sameProtection.config.maxSameSenders === 2 && ovBefore.sameProtection.config.enabled === true, 'overview 配置摘要来自实际配置');
    w.runtime._reload();
    const ovAfter = w.runtime.overview();
    ok(ovAfter.sameProtection.records.length === 1 && ovAfter.sameProtection.records[0].reason === 'same-count' && ovAfter.sameProtection.activeGroups.length === 1, '重启后冷却/记录保留');
    w.clock.t += 1000; w.push(GROUP, { ...FISH[6], msgId: 'f8', text: '普通聊天八', timestamp: w.clock.t });
    await w.runtime.tick();
    st = w.debug();
    ok(st.counters.wakeScheduled === expectedWakes && st.sameProtection.groups[GKEY].log.length === 1 && st.sameProtection.groups[GKEY].until === untilAfterTrigger, '重启后冷却仍拦自动路径，不刷日志不续期');

    // 关闭 = 立即恢复旧行为（不重启、不等冷却到期）
    w.cfg.wechat.fishGuard.enabled = false;
    w.clock.t += 1000; w.push(GROUP, { ...FISH[7], msgId: 'f9', text: '普通聊天九', timestamp: w.clock.t });
    await w.runtime.tick();
    st = w.debug();
    ok(st.counters.wakeScheduled === expectedWakes + 1, '关闭同类保护后下一条自动消息立刻恢复旧行为（立即排唤醒）');
    ok(st.chats[KEY_GROUP].freeChat.lastFreeChatAt === w.clock.t, '关闭后 freeChat 状态照旧提交');
    const ovOff = w.runtime.overview();
    ok(ovOff.sameProtection.enabled === false && ovOff.sameProtection.activeGroups.length === 0 && ovOff.sameProtection.records.length === 1, '关闭后 overview 反映 enabled=false、无生效冷却，历史记录仅作脱敏查阅');
  }

  // ══ 8. fake runtime：requireAt=false（group_open）也算自动参与；群隔离；温度冷却到期恢复 ══
  {
    const patch = {
      wechat: {
        admin: [OWNER], allow: { private: [], groups: [GROUP, GROUP2] }, deny: { users: [] },
        group: { requireAt: false, names: ['小助手'], aliases: [], freeChat: { enabled: false, chance: 0.06, cooldownSec: 30, maxRepliesPerMinute: 10 } },
        fishGuard: { enabled: true, windowMs: 600000, cooldownMs: 600000, maxSameSenders: 2, maxSameMessages: 100, maxSameRatio: 1, minSample: 200, singleSameMaxConsecutive: 50, maxConsecutiveSame: 30 },
      },
      subsystems: { main: { enabled: true, quietHours: [], quietStart: '', quietEnd: '', rhythm: { quietHours: [] } } },
    };
    const w = makeWorld({ patch });
    w.push(GROUP, { ...FISH[0], msgId: 'g1', text: '群开一', timestamp: T0 });
    await w.runtime.tick();
    let st = w.debug();
    ok(st.counters.wakeScheduled === 1 && st.chats[KEY_GROUP].wake.reason === 'group_open', 'group_open（requireAt=false）第一条正常放行并排唤醒');
    w.clock.t = T0 + 1000; w.push(GROUP, { ...FISH[1], msgId: 'g2', text: '群开二', timestamp: T0 + 1000 });
    await w.runtime.tick();
    st = w.debug();
    ok(st.counters.wakeScheduled === 1 && st.chats[KEY_GROUP].wake.lastAt === T0, 'group_open 第二条达标：同类保护拦截（不排新唤醒）');
    ok(st.sameProtection.groups[GKEY].log.length === 1 && st.sameProtection.groups[GKEY].log[0].reason === 'same-count', 'group_open 触发写日志');
    // 群隔离：另一白名单群只有 1 个同类 → 不受 G1 冷却影响，正常 group_open 唤醒
    w.clock.t = T0 + 2000; w.push(GROUP2, { ...FISH[2], msgId: 'g3', text: '二群一', timestamp: T0 + 2000 });
    await w.runtime.tick();
    st = w.debug();
    ok(st.counters.wakeScheduled === 2 && st.chats[KEY_GROUP2].wake && st.chats[KEY_GROUP2].wake.reason === 'group_open', '群隔离：G1 冷却不拦 G2 的自动唤醒');
    ok(st.sameProtection.groups[GKEY2] === undefined && st.sameProtection.groups[GKEY].log.length === 1, '群隔离：G2 不继承 G1 冷却、无触发日志');
    // 冷却到期 + 窗口过期 → G1 恢复自动参与并真正投递（不再被同类保护拦）
    w.clock.t = T0 + 2000 + 600000 + 600000 + 10000;
    const beforeExpire = st.counters.wakeScheduled;
    w.push(GROUP, { ...HUMAN, msgId: 'g4', text: '时间过去很久', timestamp: w.clock.t });
    const r = await w.runtime.tick();
    st = w.debug();
    ok(r.ok === true && st.counters.wakeScheduled === beforeExpire + 1 && st.chats[KEY_GROUP].wake && st.chats[KEY_GROUP].wake.lastAt === w.clock.t, '冷却到期且窗口过期后：group_open 自动唤醒恢复排程（wake 重新排到当前时间）');
    ok(st.sameProtection.groups[GKEY].log.length === 1, '到期恢复不新增触发记录');
    ok(st.sameProtection.groups[GKEY].until === T0 + 1000 + 600000, '到期后 until 保持旧值，不再延长');
    // 到期后若同类密度仍在窗口内，再次自动请求 → 新一轮触发（新冷却+新日志）
    const fresh = makeWorld({ patch });
    fresh.push(GROUP, { ...FISH[0], msgId: 'h1', text: '一', timestamp: T0 });
    await fresh.runtime.tick();
    fresh.clock.t = T0 + 610000; // 已过旧冷却但仍在 10 分钟窗口内？600000 窗口：T0 的消息在 now= T0+610000 恰好 windowMs+10000 → 已过期。
    // 用 cooldownMs < windowMs 的配置验证“冷却到期但窗口仍扎堆 → 新触发续上保护”
    const w2 = makeWorld({ patch: { ...patch, wechat: { ...patch.wechat, fishGuard: { ...patch.wechat.fishGuard, cooldownMs: 60000, windowMs: 600000 } } } });
    w2.push(GROUP, { ...FISH[0], msgId: 'k1', text: '一', timestamp: T0 });
    await w2.runtime.tick();
    w2.clock.t = T0 + 60000 + 1000; // 冷却已过，但 FISH[0] 仍在窗口内；FISH[1] 此刻到达 → 2 个同类 → 新触发
    w2.push(GROUP, { ...FISH[1], msgId: 'k2', text: '二', timestamp: w2.clock.t });
    await w2.runtime.tick();
    const st2 = w2.debug();
    ok(st2.sameProtection.groups[GKEY].log.length === 1 && st2.sameProtection.groups[GKEY].until === w2.clock.t + 60000, '冷却短于窗口：冷却到期后同类仍在窗口 → 再次触发并延长保护（新一轮日志）');
    // 第二次新触发冷却到期后，等窗口也过期 + 新普通消息 → 恢复
    w2.clock.t += 601000;
    w2.push(GROUP, { ...HUMAN, msgId: 'k3', text: '很久以后', timestamp: w2.clock.t });
    const r2 = await w2.runtime.tick();
    ok(r2.ok === true && w2.debug().counters.wakeScheduled >= 2 && w2.debug().chats[KEY_GROUP].wake && w2.debug().chats[KEY_GROUP].wake.lastAt === w2.clock.t, '窗口与冷却都过期后自动参与恢复排程');
    ok(w2.debug().sameProtection.groups[GKEY].log.length === 1, '到期恢复不额外写日志');
  }

  // ══ 9. fake runtime：chat-policy online 批次（processInbound 直达）被拦截且不扣额度/pending 保留 ══
  {
    const patch = {
      wechat: {
        admin: [OWNER], allow: { private: [], groups: [GROUP] }, deny: { users: [] },
        group: { requireAt: true, names: ['小助手'], aliases: ['小助'], freeChat: { enabled: true, chance: 1, cooldownSec: 0, maxRepliesPerMinute: 100 } },
        fishGuard: { enabled: true, windowMs: 600000, cooldownMs: 600000, maxSameSenders: 2, maxSameMessages: 100, maxSameRatio: 1, minSample: 200, singleSameMaxConsecutive: 50, maxConsecutiveSame: 30 },
      },
      subsystems: { main: { enabled: true, quietHours: [], quietStart: '', quietEnd: '', rhythm: { quietHours: [] } } },
    };
    const w = makeWorld({ patch });
    const set = w.chatPolicyRuntime.setPolicy(w.charDir, KEY_GROUP, { mode: 'online', enabled: true, online: { windowMs: 5000, afterMessages: 2, cooldownMs: 0, dailyMax: 10 }, aliases: [], codewords: [], proactive: { enabled: false, windows: [], dailyMax: 3, cooldownMs: 1800000 } });
    ok(set.ok === true, '夹具：写入微信群 online 批处理策略');
    w.push(GROUP, { ...FISH[0], msgId: 'p1', text: '在线批一', timestamp: T0 });
    await w.runtime.tick();
    let st = w.debug();
    ok(st.counters.wakeScheduled === 0 && w.rngState.calls === 0, 'policyOn：普通消息不掷 freeChat；首条只累计不唤醒');
    w.clock.t = T0 + 1000; w.push(GROUP, { ...FISH[1], msgId: 'p2', text: '在线批二', timestamp: T0 + 1000 });
    await w.runtime.tick();
    st = w.debug();
    ok(st.counters.wakeScheduled === 0 && !st.chats[KEY_GROUP].wake, 'online 批次被同类保护拦截：不排唤醒');
    ok(w.rngState.calls === 0, 'policyOn 路径不消耗 freeChat 随机数（旧 freeChat 参数保留原义但不叠加）');
    ok(st.sameProtection.groups[GKEY].log.length === 1 && st.sameProtection.groups[GKEY].log[0].reason === 'same-count', 'online 批次触发写日志');
    const pstate = w.chatPolicyRuntime.getState(w.charDir, 'wechat').data.groups[KEY_GROUP];
    ok(pstate && pstate.online.pendingCount === 1 && pstate.online.dailyCount === 0 && !pstate.online.lastWakeAt, '被保护的批次不扣每日额度、不清 pending（回滚策略状态）');
    ok(st.chats[KEY_GROUP].history.length === 2 && w.memory.length === 2, 'online 普通消息照常入历史/短时记忆');

    // 冷却内：called 的 @ 即时醒一律透传（另起一个干净世界避免 wake 占用）
    const wd = makeWorld({ patch });
    wd.chatPolicyRuntime.setPolicy(wd.charDir, KEY_GROUP, { mode: 'online', enabled: true, online: { windowMs: 5000, afterMessages: 2, cooldownMs: 0, dailyMax: 10 } });
    wd.push(GROUP, { ...FISH[0], msgId: 'q1', text: '在吗', timestamp: T0 });
    await wd.runtime.tick();
    wd.clock.t = T0 + 1000; wd.push(GROUP, { ...FISH[1], msgId: 'q2', text: '在吗2', timestamp: T0 + 1000 });
    await wd.runtime.tick();
    ok(wd.debug().sameProtection.groups[GKEY].log.length === 1 && wd.debug().counters.wakeScheduled === 0, '夹具：wd 已进入冷却');
    const untilBefore = wd.debug().sameProtection.groups[GKEY].until;
    wd.clock.t = T0 + 2000; wd.push(GROUP, { ...FISH[2], msgId: 'q3', text: '@小助手 点名', timestamp: T0 + 2000, mentionedMe: true });
    await wd.runtime.tick();
    const sdd = wd.debug();
    ok(sdd.counters.wakeScheduled === 1 && sdd.chats[KEY_GROUP].wake && sdd.chats[KEY_GROUP].wake.reason === 'mention_at', 'online 模式下 @ 即时唤醒（mention_at）在冷却期照常排唤醒');
    ok(sdd.sameProtection.groups[GKEY].until === untilBefore && sdd.sameProtection.groups[GKEY].log.length === 1, '点名放行不延长冷却、不新增触发记录');
    ok(sdd.chats[KEY_GROUP].history.length === 3, '点名消息照常入历史');

    // 主动开话题（proactive）：tick onWake 过闸 → 拒绝时不扣候选；到期+窗口过期后恢复
    const wp = makeWorld({ patch });
    wp.chatPolicyRuntime.setPolicy(wp.charDir, KEY_GROUP, { mode: 'called', enabled: true, online: { windowMs: 5000, afterMessages: 10, cooldownMs: 0, dailyMax: null }, proactive: { enabled: false, windows: [], dailyMax: 3, cooldownMs: 60000 } });
    wp.push(GROUP, { ...FISH[0], msgId: 'pr1', text: '闲一', timestamp: T0 });
    await wp.runtime.tick();
    wp.clock.t = T0 + 1000; wp.push(GROUP, { ...FISH[1], msgId: 'pr2', text: '闲二', timestamp: T0 + 1000 });
    await wp.runtime.tick();
    let pst = wp.debug();
    ok(pst.counters.wakeScheduled === 0 && !pst.chats[KEY_GROUP].wake && pst.sameProtection === undefined, 'called 模式普通消息不自动醒、不触发保护（无自动参与请求）');
    const enablePro = wp.chatPolicyRuntime.setPolicy(wp.charDir, KEY_GROUP, { proactive: { enabled: true, windows: [{ start: '00:00', end: '23:59' }], dailyMax: 3, cooldownMs: 60000 } });
    ok(enablePro.ok === true, '夹具：给已积累 2 个同类消息的 called 群打开主动开话题');
    // 下一拍 tick 产生主动话题候选 → onWake 过闸（历史 2 个同类仍在新窗口）→ 拦截
    wp.clock.t = T0 + 2000;
    const rt1 = await wp.runtime.tick();
    pst = wp.debug();
    ok(!pst.chats[KEY_GROUP].wake && rt1.policyWakes === undefined && pst.counters.wakeScheduled === 0, '主动开话题候选在 onWake 被同类保护拒绝：不排唤醒');
    ok(pst.sameProtection && pst.sameProtection.groups[GKEY].log.length === 1 && pst.sameProtection.groups[GKEY].until === wp.clock.t + 600000, 'tick onWake 触发写日志与冷却');
    let policyState = wp.chatPolicyRuntime.getState(wp.charDir, 'wechat').data.groups[KEY_GROUP];
    ok(policyState.proactive.count === 0 && !policyState.proactive.pendingEventId && policyState.proactive.firedIds.length === 0, 'onWake 返回 false：主动候选不确认、不扣次、不记 firedIds（下一拍同一候选重试）');
    // 冷却+窗口都过期后：pending 主动候选恢复 → 过闸 → 投递
    wp.clock.t += 600000 + 600000 + 10000;
    const rt2 = await wp.runtime.tick();
    pst = wp.debug();
    ok(rt2.ok === true && Array.isArray(rt2.policyWakes) && rt2.policyWakes.some((x) => x.reason === 'proactive') && pst.chats[KEY_GROUP].wake && pst.chats[KEY_GROUP].wake.reason === 'proactive' && pst.chats[KEY_GROUP].wake.lastAt === wp.clock.t, '冷却+窗口过期后：主动开话题候选恢复唤醒并排程');
    policyState = wp.chatPolicyRuntime.getState(wp.charDir, 'wechat').data.groups[KEY_GROUP];
    ok(!policyState.proactive.pendingEventId && policyState.proactive.count === 1 && policyState.proactive.firedIds.length === 1, '恢复后候选被确认（计一次尝试，保留历史 firedIds）');
    ok(pst.sameProtection.groups[GKEY].log.length === 1, '恢复投递不写第二条触发记录');

    // tick onWake 的 online 批次（窗口到点）：同样过闸
    const wt = makeWorld({ patch });
    wt.chatPolicyRuntime.setPolicy(wt.charDir, KEY_GROUP, { mode: 'online', enabled: true, online: { windowMs: 5000, afterMessages: 100, cooldownMs: 0, dailyMax: 10 }, proactive: { enabled: false, windows: [], dailyMax: 3, cooldownMs: 1800000 } });
    wt.push(GROUP, { ...FISH[0], msgId: 't1', text: '计时一', timestamp: T0 });
    await wt.runtime.tick();
    wt.clock.t = T0 + 1000; wt.push(GROUP, { ...FISH[1], msgId: 't2', text: '计时二', timestamp: T0 + 1000 });
    await wt.runtime.tick();
    ok(wt.debug().sameProtection === undefined && wt.debug().counters.wakeScheduled === 0, 'online 批次未到点/未到条数：不触发保护、不唤醒');
    wt.clock.t = T0 + 6000; // 窗口到点 → tick evaluatePolicyTick 产生 online_batch → onWake 过闸（历史仍 2 个同类在保护窗口内）→ 拦截
    const tr1 = await wt.runtime.tick();
    const tst = wt.debug();
    ok(!tst.chats[KEY_GROUP].wake && tr1.policyWakes === undefined && tst.sameProtection && tst.sameProtection.groups[GKEY].log.length === 1, 'tick 到点的 online 批次 onWake 被同类保护拒绝：不排唤醒、pending 保留');
    const tps = wt.chatPolicyRuntime.getState(wt.charDir, 'wechat').data.groups[KEY_GROUP];
    ok(tps.online.pendingCount === 2 && tps.online.dailyCount === 0, 'tick 拦截不扣额度、不清 pending（pendingCount 保持 2）');
    wt.clock.t += 600000 + 600000 + 10000;
    const tr2 = await wt.runtime.tick();
    ok(tr2.ok === true && Array.isArray(tr2.policyWakes) && tr2.policyWakes.some((x) => x.reason === 'online_batch') && wt.debug().chats[KEY_GROUP].wake && wt.debug().chats[KEY_GROUP].wake.reason === 'online_batch' && wt.debug().chats[KEY_GROUP].wake.lastAt === wt.clock.t, '冷却+窗口过期后：到点的 online 批次恢复唤醒并排程');
    ok(wt.debug().sameProtection.groups[GKEY].log.length === 1, '恢复投递不重复计触发');
  }

  // ══ 10. 白名单/黑名单/未授权群不计入统计；群白名单外整段不拉（名单仍最先生效）═══════════
  {
    const patch = {
      wechat: {
        admin: [OWNER], allow: { private: [], groups: [GROUP] }, deny: { users: ['wxid_denied_user'] },
        group: { requireAt: false, names: ['小助手'], aliases: [], freeChat: { enabled: false, chance: 0.06, cooldownSec: 30, maxRepliesPerMinute: 10 } },
        fishGuard: { enabled: true, maxSameSenders: 2, maxSameMessages: 100, maxSameRatio: 1, minSample: 200, singleSameMaxConsecutive: 50, maxConsecutiveSame: 30 },
      },
      subsystems: { main: { enabled: true, quietHours: [], quietStart: '', quietEnd: '', rhythm: { quietHours: [] } } },
    };
    const w = makeWorld({ patch });
    // 未被授权的 GROUP2 里有 3 个同类：pollOnce 不该拉取/入历史/计数
    w.push(GROUP2, { ...FISH[0], msgId: 'u1', text: '未授权群一', timestamp: T0 });
    w.push(GROUP2, { ...FISH[1], msgId: 'u2', text: '未授权群二', timestamp: T0 });
    w.push(GROUP2, { ...FISH[2], msgId: 'u3', text: '未授权群三', timestamp: T0 });
    // 授权群里的黑名单用户 + 一位同类：黑名单用户被准入丢弃，不计数不唤醒
    w.push(GROUP, { senderId: 'wxid_denied_user', senderName: '被拉黑的肥鱼', msgId: 'u4', text: '黑名单', timestamp: T0 });
    w.push(GROUP, { ...FISH[0], msgId: 'u5', text: '授权群一', timestamp: T0 });
    await w.runtime.tick();
    const st = w.debug();
    ok(st.chats[KEY_GROUP2] === undefined, '未授权群整段不拉、不建会话（名单优先）');
    ok(st.chats[KEY_GROUP].history.length === 1 && st.chats[KEY_GROUP].history[0].msgId === 'u5', '黑名单用户消息在准入处丢弃、不进历史');
    ok(st.sameProtection === undefined && st.counters.wakeScheduled === 1 && st.counters.denied === 1, '未授权群/黑名单用户不参与同类统计（只有 1 个同类 → 未触发）');
    w.clock.t += 1000; w.push(GROUP, { ...FISH[1], msgId: 'u6', text: '授权群二', timestamp: w.clock.t });
    await w.runtime.tick();
    const st2 = w.debug();
    ok(st2.sameProtection && st2.sameProtection.groups[GKEY].log.length === 1, '只有授权群内 2 个合法同类才触发');
    notIncludes(JSON.stringify(st2.sameProtection), '未授权', '未授权群内容未进入统计/记录');
  }

  // ══ 11. 显式 sameIds / exemptIds / exemptNames / 自定义识别词在运行时生效 ═══════════
  {
    const patch = {
      wechat: {
        admin: [OWNER], allow: { private: [], groups: [GROUP] }, deny: { users: [] },
        group: { requireAt: false, names: ['小助手'], aliases: [], freeChat: { enabled: false, chance: 0.06, cooldownSec: 30, maxRepliesPerMinute: 10 } },
        fishGuard: {
          enabled: true, maxSameSenders: 2, maxSameMessages: 100, maxSameRatio: 1, minSample: 200, singleSameMaxConsecutive: 50, maxConsecutiveSame: 30,
          sameIds: ['wxid_manual_1'], exemptIds: ['wxid_exempt_fish'], exemptNames: ['豁免鱼'], nameContains: ['摸鱼'], nameSuffixes: [],
        },
      },
      subsystems: { main: { enabled: true, quietHours: [], quietStart: '', quietEnd: '', rhythm: { quietHours: [] } } },
    };
    const w = makeWorld({ patch });
    w.push(GROUP, { senderId: 'wxid_manual_1', senderName: '路人甲', msgId: 'e1', text: '显式名单一', timestamp: T0 });
    w.push(GROUP, { senderId: 'wxid_exempt_fish', senderName: '摸鱼王者', msgId: 'e2', text: '豁免 id', timestamp: T0 });
    w.push(GROUP, { senderId: 'wxid_exempt_name', senderName: '豁免鱼', msgId: 'e3', text: '豁免昵称', timestamp: T0 });
    w.push(GROUP, { senderId: 'wxid_normal_fish', senderName: '普通名字', msgId: 'e4', text: '普通名字不算', timestamp: T0 });
    await w.runtime.tick();
    let st = w.debug();
    ok(st.sameProtection === undefined && st.counters.wakeScheduled === 4, '豁免 id/昵称/非名单普通人均不计数：5 条消息只算 1 个同类 → 不触发');
    w.clock.t += 1000; w.push(GROUP, { senderId: 'wxid_auto_fish', senderName: '今天摸鱼', msgId: 'e5', text: '自定义识别词命中', timestamp: w.clock.t });
    await w.runtime.tick();
    st = w.debug();
    ok(st.sameProtection && st.sameProtection.groups[GKEY].log.length === 1 && st.counters.wakeScheduled === 4, '显式 sameIds（路人甲）+ 自定义词“摸鱼”命中达 2 人 → 触发；触发消息不再排唤醒');
  }

  console.log(`\n✅ test-p77-s5-wechat-same-protection 通过（${checks} 项断言）`);
} finally {
  cleanup();
}
