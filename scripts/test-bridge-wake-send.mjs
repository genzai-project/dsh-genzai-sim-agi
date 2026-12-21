#!/usr/bin/env node
/** 第三十六刀：sendWakePromptV2 闸门、投递与回滚。 */
import assert from 'node:assert/strict';
import { createWakeService } from '../src/bridge/wake.js';

function make(overrides = {}) {
  const st = {
    unread: [{ seq: 1, text: 'hi', at: 1 }],
    recentMessages: [],
    wakeTimes: [],
    wakeBudgetTimes: [],
    wakeConfig: { sleepUntil: null, infinite: true },
    agentToken: 'tok',
    lastUnreadSeq: 1,
  };
  const calls = [];
  const state = {
    enabled: true,
    channelOk: true,
    allowed: true,
    busy: false,
    fishBlocked: false,
    tokenBlock: null,
    deliver: { ok: true },
  };
  const deps = {
    getCfg: () => ({
      socialV2: {
        enabled: state.enabled,
        context: {},
        wake: { maxWakePerMinute: 0, maxWakePerHour: 0 },
      },
      characterHome: { pointerMode: false },
    }),
    getSocialV2: () => ({ paused: false }),
    getCurrentMode: () => 'reserved2',
    getSelfNickname: () => '小鲸鱼',
    getSelfDisplayName: () => '小鲸鱼',
    getSelfUserId: () => '10001',
    getStickerEntries: () => [],
    getState: () => ({ sessions: {} }),
    setLastWakePromptMeta: () => {},
    v2ToolEnabled: () => true,
    compactModelMessage: (m) => m,
    getSocialV2State: () => st,
    groupProfile: () => ({ name: '', large: false }),
    readThroughSeqV2: () => 0,
    readRoleState: () => ({ role: null, mode: 'active' }),
    roleHintForMode: () => '', currentRoleHintV2: () => '', personaSceneFromKey: () => '',
    composePersonaLayers: () => '', readCurrentCharacter: () => null, adminPromptLine: () => '',
    memoryCardPromptBlock: () => '', buildStickerContext: () => '', buildStickerStrategyHint: () => '',
    stickerMatchFor: () => '', characterHomeInnerBlock: () => '', characterHomeMemoryBlock: () => '',
    characterHomeSkillsBlock: () => '', formatMemoryV2: () => '', formatParticipationV2: () => '',
    formatInitialPromptV2: () => '', closurePromptLineV2: () => '', fishGuardPromptLineFor: () => '',
    voiceStatusLine: () => '', buildSelfIdentityBlock: () => '', buildProvenanceBlock: () => '',
    selfIdentityPath: () => '', biliMemory: {},
    saveSocialV2State: () => calls.push(['save']),
    qqSendChannelStatus: () => state.channelOk ? { ok: true } : { ok: false, reason: 'QQ 离线' },
    isSessionAllowedInCurrentMode: () => state.allowed,
    evaluateConversationFishGuard: () => state.fishBlocked ? { blocked: true } : { blocked: false },
    fishGuardReasonText: () => '保护中',
    tokenGuardWakeBlock: () => state.tokenBlock,
    isConversationBusyV2: () => state.busy,
    busyReasonV2: () => 'busy',
    deliverPrompt: async (key, text, opts) => { calls.push(['deliver', key, opts.reason]); return state.deliver; },
    armPendingWakeLease: () => {}, disarmPendingWakeLease: () => {},
    cancelReplyCheckV2: () => {}, setupSleepTimerV2: () => {},
    tokenGuardCfg: () => ({ enabled: false }),
    resetTokenTurn: () => {}, isFreeWakeReason: () => true,
    isTimerWakeReason: () => true, isHardDirectWakeReason: () => false,
    hasStrictDirectUnread: () => false, isSmallGroupDirectWake: () => false,
    fishGuardDirectUnread: () => false, fishGuardOwnerUnread: () => false,
    atInfo: () => ({ atSelf: false, atOther: false }), isDirectedAtAi: () => false,
    looksLikeUnfinished: () => false, suggestQuietMsV2: () => 0,
    log: (...a) => calls.push(['log', ...a]), logThrottled: () => {},
    pendingWakeKeys: new Set(), sessionWakeIds: new Map(), sessionCharacterIds: new Map(),
    socialV2: { paused: false },
    ...overrides,
  };
  return { wake: createWakeService(deps), deps, st, state, calls };
}

// disabled
{
  const m = make();
  m.state.enabled = false;
  await m.wake.sendWakePromptV2('group:1', 'question');
  assert.equal(m.calls.some((c) => c[0] === 'deliver'), false);
}
// channel bad
{
  const m = make();
  m.state.channelOk = false;
  await m.wake.sendWakePromptV2('group:1', 'question');
  assert.equal(m.calls.some((c) => c[0] === 'deliver'), false);
  assert.equal(m.st.channelGateLoggedAt > 0, true);
}
// allowlist
{
  const m = make();
  m.state.allowed = false;
  await m.wake.sendWakePromptV2('group:1', 'question');
  assert.equal(m.calls.some((c) => c[0] === 'deliver'), false);
}
// busy 暂存
{
  const m = make();
  m.state.busy = true;
  await m.wake.sendWakePromptV2('group:1', 'question');
  assert.equal(m.st.pendingWakeReasons.length, 1);
  assert.equal(m.st.pendingWakeReasons[0].reason, 'question');
}
// token guard
{
  const m = make();
  m.state.tokenBlock = { error: '额度用完', reason: 'day' };
  await m.wake.sendWakePromptV2('group:1', 'question');
  assert.equal(m.calls.some((c) => c[0] === 'deliver'), false);
  assert.equal(m.st.lastWakeBlock.error, '额度用完');
}
// 成功
{
  const m = make();
  await m.wake.sendWakePromptV2('group:1', 'question');
  assert.equal(m.calls.some((c) => c[0] === 'deliver'), true);
  assert.equal(m.st.wakeTimes.length, 1);
  assert.equal(m.calls.some((c) => c[0] === 'save'), true);
}
// 投递失败回滚
{
  const m = make();
  m.state.deliver = { ok: false, error: 'rejected' };
  await m.wake.sendWakePromptV2('group:1', 'question');
  assert.equal(m.st.wakeTimes.length, 0);
  assert.equal(m.calls.some((c) => c[0] === 'deliver'), true);
}

console.log('✓ test-bridge-wake-send');
