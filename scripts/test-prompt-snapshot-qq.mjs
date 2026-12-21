// P8-R3：QQ 唤醒按段合成——首轮框架/工具、后续精简、状态条件行、提醒四段。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWakeService } from '../src/bridge/wake.js';
import { addCustomSegment, saveSegment } from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-wake-'));

function make({ maxWakeChars = 12000, participationText = '【参与度】一般' } = {}) {
  const st = {
    unread: [{ seq: 1, text: '你好', at: 1 }],
    recentMessages: [{ seq: 1, text: '你好', sender: '主人', isSelf: false, time: 1 }],
    lastReadThroughSeq: 0,
    lastUnreadSeq: 1,
    agentToken: 'TOKEN_ABC',
    wakeConfig: {},
  };
  const deps = {
    getCfg: () => ({
      socialV2: { context: { wakeMessageLimit: 2, wakeRecentLimit: 0 }, wake: { preSleepWaitMs: 1000 } },
      characterHome: { pointerMode: true },
      subsystems: { qq: { maxWakeChars } },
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
    groupProfile: () => ({ name: '测试群', memberCount: 42 }),
    readRoleState: () => ({ role: '小鲸鱼', mode: 'active' }),
    roleHintForMode: () => '',
    currentRoleHintV2: () => '【角色指针】测试指针',
    personaSceneFromKey: () => 'qq-group',
    composePersonaLayers: () => '',
    readCurrentCharacter: () => ({ id: 'c1', dir: tmp, name: '小鲸鱼' }),
    adminPromptLine: () => '',
    memoryCardPromptBlock: () => '',
    buildStickerContext: () => '【表情库】#01',
    buildStickerStrategyHint: () => '【表情策略】少而准',
    stickerMatchFor: () => '',
    characterHomeInnerBlock: () => '',
    characterHomeMemoryBlock: () => '',
    characterHomeSkillsBlock: () => '',
    formatMemoryV2: () => '【记忆状态】短时 1 条',
    formatParticipationV2: () => participationText,
    formatInitialPromptV2: () => '',
    closurePromptLineV2: () => '【对话收尾判断】还没说完',
    fishGuardPromptLineFor: () => '',
    voiceStatusLine: () => '',
    buildSelfIdentityBlock: () => '',
    buildProvenanceBlock: () => '',
    selfIdentityPath: () => '',
    biliMemory: {},
    tokenGuardCfg: () => ({ enabled: true, maxOutboundPerTurn: 8 }),
    tokenGuardWakeBlock: () => null,
    isConversationBusyV2: () => false,
    looksLikeUnfinished: () => false,
    suggestQuietMsV2: () => 0,
    saveSocialV2State: () => {},
    deliverPrompt: async () => ({ ok: true }),
    getSlangEntries: () => [],
    buildSlangContext: () => '',
    alignmentBriefBlock: () => '',
    log: () => {},
    logThrottled: () => {},
  };
  return { wake: createWakeService(deps), st };
}

try {
  // ── 1. 首轮：框架/工具/资料/状态/步骤/表达/边界都在 ───────────────────
  {
    const { wake } = make();
    const prompt = wake.buildWakePromptV2('group:1', 'bootstrap');
    const times = prompt.match(/【现在】/g) ?? [];
    ok(times.length === 1, `时间只出现一次（${times.length}）`);
    for (const text of ['【状态】', '【这次醒来怎么做】', '【QQ 表达】', '【QQ 边界】', '【醒来 · 引导】']) {
      ok(prompt.includes(text), `首轮包含 ${text}`);
    }
    ok(prompt.includes('home_prompt(action="list"|"read")') && prompt.includes('<面>-framework / <面>-tools'),
      'P74-R21：首轮含按需读框架/工具的地址指针');
    ok(!prompt.includes('【QQ 框架】') && !prompt.includes('【QQ 工具速查】'), '首轮不内联框架/工具全文');
    for (const text of ['【规则指针】', '【反AI味】', '【表情策略】', '【安全规则】', '【决策树】']) {
      ok(!prompt.includes(text), `首轮不再出现 ${text}`);
    }
    ok(prompt.includes('@/叫名字/引用我的消息'), '身份块说明 @/引用指自己');
    ok(prompt.includes('群聊「测试群」｜成员 42'), '群聊场景行');
    ok(prompt.includes('qq_get_context_snapshot'), '资料/读取入口由工具表提供');
  }

  // ── 2. 后续：不再内联框架/工具，保留状态/步骤/表达/边界 ───────────────
  {
    const { wake } = make();
    const prompt = wake.buildWakePromptV2('group:1', 'timeout');
    ok(!prompt.includes('【QQ 框架】'), '后续不含框架');
    ok(!prompt.includes('【QQ 工具速查】'), '后续不含完整工具表');
    for (const text of ['【状态】', '【这次醒来怎么做】', '【QQ 表达】', '【QQ 边界】', '【醒来 · 定时】']) {
      ok(prompt.includes(text), `后续包含 ${text}`);
    }
    ok((prompt.match(/【现在】/g) ?? []).length === 1, '后续时间只一次');
    ok(prompt.includes('少说“这个我记下了/稳稳接住/收到”这类八股'), '后续带 P52-R12 去八股提醒');
    ok(prompt.includes('不要为了温柔而套话'), '去八股提醒写明不要套话');
  }

  // ── 2.5 QQ 事件收 4 类：被叫/定时/补历史/首次，各有中文段 ───────────────
  {
    const { wake } = make();
    const called = wake.buildWakePromptV2('group:1', 'atMention');
    ok(called.includes('【醒来 · 被叫】'), '@ 唤醒走「被叫醒」段');
    ok(!called.includes('【醒来 · 定时】') && !called.includes('【醒来 · 补历史】'), '被叫不混入其他事件段');
    const catchup = wake.buildWakePromptV2('group:1', 'history');
    ok(catchup.includes('【醒来 · 补历史】'), 'history 唤醒走「补历史」段');
    const first = wake.buildWakePromptV2('group:1', 'bootstrap');
    ok(first.includes('【醒来 · 引导】'), 'bootstrap 仍是首次唤醒段');
    const unknown = wake.buildWakePromptV2('group:1', 'futureReasonX');
    ok(unknown.includes('【醒来 · 被叫】'), '未知 reason 兜底到「被叫醒」');
  }

  // ── 3. qq-scene 已退役：不再注入 ──────────────────────────────────────
  {
    const { wake } = make();
    ok(!wake.buildWakePromptV2('group:1', 'timeout').includes('【场景】测试场景'), 'qq-scene 退役后不注入');
  }

  // ── 4. 状态里的折叠/历史，顺序在步骤之前 ──────────────────────────────
  {
    const { wake } = make();
    const prompt = wake.buildWakePromptV2('group:1', 'question', {
      foldedBlock: '【折叠】更早的未读已折叠',
      historyBlock: '其中 history=true HISTORY',
    });
    const statusIdx = prompt.indexOf('【状态】');
    const foldIdx = prompt.indexOf('【折叠】更早的未读已折叠');
    const histIdx = prompt.indexOf('history=true HISTORY');
    const stepsIdx = prompt.indexOf('【这次醒来怎么做】');
    ok(statusIdx > 0 && foldIdx > statusIdx && histIdx > foldIdx, '状态→折叠→历史顺序正确');
    ok(stepsIdx > 0 && stepsIdx < statusIdx, '循环步骤在本轮事实之前（九节顺序）');
    ok(!prompt.includes('【消息快照】'), '不再单独出现消息快照段');
  }

  // ── 5. 预算：先裁 tier>0，框架/边界仍在 ───────────────────────────────
  {
    addCustomSegment(tmp, { platform: 'qq', title: '测试大段', body: '字'.repeat(2500), inject: 'inline' });
    // P44：身份/一体性两段常驻（约 546 字）；P55-R7 backend 再 +456，预算抬到 6600。
    const { wake, st } = make({ maxWakeChars: 7200, participationText: `【参与度】${'字'.repeat(700)}` });
    const prompt = wake.buildWakePromptV2('group:1', 'question');
    ok(st.lastMeta.budget.maxWakeChars === 7200, '预算读配置');
    ok(st.lastMeta.budget.trimmed.length > 0, '有段被裁');
    ok(prompt.includes('【QQ 边界】'), '裁完仍保留边界（tier 0）');
    ok(prompt.includes('【后端能力索引】'), '裁完仍保留后端能力索引（safety）');
    ok(prompt.length <= 7200, `正文不超预算（${prompt.length}）`);
    ok(Array.isArray(st.lastMeta.parts) && st.lastMeta.parts.length > 5, 'telemetry 带段表');
  }

  // ── 6. 令牌只出现一次 ───────────────────────────────────────────────
  {
    const { wake } = make();
    const prompt = wake.buildWakePromptV2('group:1', 'timeout');
    ok((prompt.match(/TOKEN_ABC/g) ?? []).length === 1, '令牌只出现一次');
  }

  // ── 7. 提醒：四段，只有短提醒，不重发规则 ────────────────────────────
  {
    const { wake } = make();
    const reminder = wake.buildWakeReminderPromptV2('group:1');
    ok(reminder.includes('【聊天提醒】') && reminder.includes('连续 5 分钟'), 'P74-R21：提醒正文在（随 spine-loop QQ 变体）');
    ok(reminder.includes('followUpAfterMs') && reminder.includes('最多补发 2 次'), 'P74-R21：提醒带补发≤2 与静默结束口径');
    ok((reminder.match(/TOKEN_ABC/g) ?? []).length === 1, '提醒令牌只出现一次');
    ok((reminder.match(/【现在】/g) ?? []).length === 1, '提醒时间只出现一次');
    ok(!reminder.includes('【QQ 框架】'), '提醒不含框架');
    ok(!reminder.includes('【安全规则】'), '提醒不再重发安全规则');
    ok(!reminder.includes('【QQ 工具速查】'), '提醒不含工具表');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-snapshot-qq 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-snapshot-qq 通过');
