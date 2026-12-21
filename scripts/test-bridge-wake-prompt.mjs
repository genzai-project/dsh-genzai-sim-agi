#!/usr/bin/env node
/** 第三十六刀：wake 快照/身份/提示词（纯构建）。 */
import assert from 'node:assert/strict';
import { createWakeService } from '../src/bridge/wake.js';

function make(overrides = {}) {
  const st = {
    unread: [
      { seq: 1, text: 'old1', at: 1 },
      { seq: 2, text: 'old2', at: 2 },
      { seq: 3, text: 'new3', at: 3 },
    ],
    recentMessages: [],
    lastReadThroughSeq: 0,
    lastUnreadSeq: 3,
    agentToken: 'tok',
    wakeConfig: {},
  };
  const calls = [];
  const deps = {
    getCfg: () => ({
      socialV2: { context: { wakeMessageLimit: 2, wakeRecentLimit: 0 }, wake: { preSleepWaitMs: 1000 } },
      characterHome: { pointerMode: false },
    }),
    getCurrentMode: () => 'reserved2',
    getSelfNickname: () => '小鲸鱼',
    getSelfDisplayName: () => '小鲸鱼',
    getSelfUserId: () => '10001',
    getStickerEntries: () => [],
    getState: () => ({ sessions: {} }),
    setLastWakePromptMeta: (v) => { st.lastMeta = v; },
    v2ToolEnabled: () => true,
    compactModelMessage: (m) => ({ seq: m.seq, text: m.text }),
    getSocialV2State: () => st,
    groupProfile: () => ({ name: '测试群' }),
    readThroughSeqV2: () => 0,
    readRoleState: () => ({ role: null, mode: 'active' }),
    roleHintForMode: () => '',
    currentRoleHintV2: () => '',
    personaSceneFromKey: () => '',
    composePersonaLayers: () => '',
    readCurrentCharacter: () => null,
    adminPromptLine: () => '',
    memoryCardPromptBlock: () => '',
    buildStickerContext: () => '',
    buildStickerStrategyHint: () => '',
    stickerMatchFor: () => '',
    characterHomeInnerBlock: () => '',
    characterHomeMemoryBlock: () => '',
    characterHomeSkillsBlock: () => '',
    formatMemoryV2: () => '',
    formatParticipationV2: () => '',
    formatInitialPromptV2: () => '',
    closurePromptLineV2: () => '',
    voiceStatusLine: () => '',
    buildSelfIdentityBlock: () => '',
    buildProvenanceBlock: () => '',
    selfIdentityPath: () => '',
    biliMemory: {},
    tokenGuardCfg: () => ({ enabled: false }),
    tokenGuardWakeBlock: () => null,
    isConversationBusyV2: () => false,
    suggestQuietMsV2: () => 0,
    saveSocialV2State: () => {},
    // NF-12 fail-fast 需要：本文件只测提示词构建，不真正投递。
    deliverPrompt: async () => ({ ok: true }),
    log: () => {},
    logThrottled: () => {},
    ...overrides,
  };
  return { wake: createWakeService(deps), deps, st, calls };
}

// 折叠 + snapshot
{
  const { wake, st } = make();
  assert.equal(wake.wakeFoldedNoticeV2({ count: 0 }), '');
  assert.match(wake.wakeFoldedNoticeV2({ count: 2, fromSeq: 1, toSeq: 2 }), /更早的未读已折叠/);
  const snap = wake.buildWakeSnapshotV2('group:1');
  assert.equal(snap.messages.length, 2);
  assert.equal(snap.folded.count, 1);
  assert.equal(snap.messages[1].seq, 3);
  assert.equal(st.unread.length, 3, '取快照不得修改 st.unread（投递失败不能丢消息）');
}

// 身份与 persona
{
  const { wake } = make();
  const identity = wake.selfIdentityTextV2();
  assert.match(identity, /小鲸鱼/);
  assert.match(identity, /10001/);
  assert.equal(typeof wake.personaWakeBlockV2('group:1'), 'string');
}

// 普通唤醒 vs bootstrap
{
  const { wake } = make();
  const timeout = wake.buildWakePromptV2('group:1', 'timeout');
  assert.match(timeout, /【醒来 · 定时】/, 'timeout 归「定时醒来」');
  assert.doesNotMatch(timeout, /【醒来 · 引导】/);
  const boot = wake.buildWakePromptV2('group:1', 'bootstrap');
  assert.match(boot, /【醒来 · 引导】/);
assert.match(wake.buildWakeReminderPromptV2('group:1'), /【聊天提醒】/);
  const poke = wake.buildWakePromptV2('group:1', 'poke');
  assert.match(poke, /【醒来 · 被叫】/);
  assert.match(poke, /有人叫我\/点名\/拍我/, 'poke 归「被叫醒」');
  const history = wake.buildWakePromptV2('group:1', 'history');
  assert.match(history, /【醒来 · 补历史】/, 'history 归「补历史」');
  const backlog = wake.buildWakePromptV2('group:1', 'backlog');
  assert.match(backlog, /【醒来 · 补历史】/, 'backlog 归「补历史」');
  const question = wake.buildWakePromptV2('group:1', 'question');
  assert.match(question, /【醒来 · 被叫】/, 'question/私聊/@ 等普通唤醒都归「被叫醒」');
  // P55-R7：同类账号是纯代码硬闸，不再作为「【鱼群保护】」状态行进 QQ 提示词。
  const groupWake = wake.buildWakePromptV2('group:1', 'timeout');
  assert.doesNotMatch(groupWake, /【鱼群保护】/, 'QQ 提示词不再有鱼群保护行');
  assert.doesNotMatch(groupWake, /保护期内不要主动发言/, 'QQ 提示词不再有保护期发言规则');
}

// evaluateWakeTriggerV2 基本：@ 自己
{
  const { wake } = make({
    atInfo: () => ({ atSelf: true, atOther: false }),
    groupProfile: () => ({ name: '测试群', large: false }),
    cfg: undefined,
  });
  const trigger = wake.evaluateWakeTriggerV2('group:1', { wakeConfig: { triggers: { atMention: true } } }, { self_id: 10001, message: [] }, 'group', '', '', false);
  assert.equal(trigger, 'atMention');
}

// R5：提示词模块覆盖 + QQ 预算
{
  const { wake, st } = make({
    getCfg: () => ({
      socialV2: { context: { wakeMessageLimit: 2, wakeRecentLimit: 0 }, wake: { preSleepWaitMs: 1000 } },
      characterHome: { pointerMode: true },
      subsystems: { qq: { maxWakeChars: 4000 } },
    }),
  });
  const prompt = wake.buildWakePromptV2('group:1', 'timeout');
  assert.match(prompt, /【QQ 边界】/, '后续唤醒有边界段');
  assert.match(prompt, /【现在】\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \+08:00/, '唤醒必须带本地时间 +08:00');
  assert.match(prompt, /【这次醒来怎么做】/, '后续唤醒有步骤段');
  assert.doesNotMatch(prompt, /【QQ 框架】/, '后续唤醒不内联框架');
  assert.ok(prompt.length < 5000, `QQ 唤醒应小于 5KB，实际 ${prompt.length}`);
  assert.doesNotMatch(prompt, /【规则指针】/, '不再有旧规则指针');
  assert.equal(st.lastMeta.budget.maxWakeChars, 4000, '预算读 subsystems.qq.maxWakeChars');
  assert.equal(st.lastMeta.pointerMode, false, 'telemetry 记录已取消指针模式');
  assert.ok(st.lastMeta.budget.baseChars <= st.lastMeta.budget.baseBudget, `base 不应超过预算（${st.lastMeta.budget.baseChars} > ${st.lastMeta.budget.baseBudget}）`);

  const replyCheck = wake.buildWakePromptV2('group:1', 'replyCheck');
  assert.match(replyCheck, /【醒来 · 定时】/, 'replyCheck 归「定时醒来」');
  assert.doesNotMatch(replyCheck, /没有就 qq_close_conversation/, '回复检查不能默认推收尾');
}

console.log('✓ test-bridge-wake-prompt');
