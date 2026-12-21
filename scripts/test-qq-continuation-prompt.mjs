#!/usr/bin/env node
/** test-qq-continuation-prompt.mjs —— 同会话后续唤醒只发短续聊块，不重发完整框架。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createWakeService } from '../src/bridge/wake.js';
import { shouldUseContinuationPrompt } from '../src/bridge/prompt.js';
import { renderRecentMemorySections } from '../src/memory-digest.js';

const baseSt = () => ({
  agentToken: 'tok-1', unread: [{ seq: 1 }], recentMessages: [], lastUnreadSeq: 1,
  wakeConfig: {}, preSleepWaitSatisfiedAt: 0, preSleepWaitObservedAt: 0, preSleepWaitAccumMs: 0,
});
function makeSvc(key, cfg) {
  return createWakeService({
    getCfg: () => cfg,
    getState: () => ({ sessions: { [key]: 'sid-1' } }),
    getSocialV2State: () => baseSt(),
    getCurrentMode: () => 'reserved2',
    getSelfNickname: () => '小鲸鱼', getSelfDisplayName: () => '小鲸鱼', getSelfUserId: () => '10001',
    readRoleState: () => ({ role: '小鲸鱼' }), readCurrentCharacter: () => ({ id: 'c1', dir: '', name: '小鲸鱼' }),
    adminPromptLine: () => '', personaSceneFromKey: () => '', groupProfile: () => ({ name: '测试群' }),
    setLastWakePromptMeta: () => {}, compactModelMessage: (m) => m,
    deliverPrompt: async () => ({ ok: true }), saveSocialV2State: () => {}, log: () => {}, logThrottled: () => {},
  });
}
const groupCfg = { socialV2: { wake: { preSleepWaitMs: 300000 } }, timezone: 'Asia/Shanghai' };
const svc = makeSvc('group:1', groupCfg);
const text = svc.buildContinuationPromptV2('group:1', 'question', { snapshotBlock: '【本次消息快照】SNAP' });
assert.match(text, /【继续 · 同一段对话】/);
assert.match(text, /SNAP/);
assert.match(text, /【会话令牌】tok-1/);
assert.match(text, /purpose="messages"/);
assert.doesNotMatch(text, /consecutive-wait-limit/, 'P74-S5：不再用连续等待次数上限催收尾');
assert.match(text, /5 分钟没有新消息会自动静默结束/, 'P74-S5：续聊说明 5 分钟连续静默自动结束');
assert.match(text, /【语言模式】当前 \S+（对外人）/, '续聊要带当前语言模式');
assert.doesNotMatch(text, /【必读清单】/, 'P55-R9：续聊不重发必读清单（仅首次）');
assert.match(text, /【QQ 表达】/, '续聊要带表达锚点');
assert.doesNotMatch(text, /最多再等一次/, 'P74-S5：不再限制一个回合只能等一次');
assert.match(text, /不需要 set_wake_config 或 close/, 'P74-S5：正常继续聊不需要收尾工具');
assert.match(text, /像聊天，不像汇报/, '续聊要明确聊天口吻');
assert.doesNotMatch(text, /秒热窗口/, '群聊不读主人热窗口');
assert.doesNotMatch(text, /【工具速查】|【角色卡】|【记忆 · 必读清单】/, '续聊块不应重发完整框架/记忆清单');
assert.ok(text.length < 3000, `续聊块应短，实际 ${text.length}`);
assert.ok(text.length < 2800, `续聊块应 ≤2800（P74-R21：每轮安全边界+快照），实际 ${text.length}`);

// P52-R3：continuing 判断抽成纯函数（跨 DSH/桥接重启：priorSessionId 保留 → 续聊）
assert.equal(shouldUseContinuationPrompt({
  wakeReason: 'private', priorSessionId: 'sid-1', sessionId: 'sid-1',
}), true, '同 session 续聊');
assert.equal(shouldUseContinuationPrompt({
  wakeReason: 'private', priorSessionId: 'sid-1', sessionId: 'sid-2',
}), false, '新 session 首轮完整');
assert.equal(shouldUseContinuationPrompt({
  wakeReason: '', priorSessionId: 'sid-1', sessionId: 'sid-1',
}), false, '没有唤醒原因不走续聊');
assert.equal(shouldUseContinuationPrompt({
  wakeReason: 'private', priorSessionId: 'sid-1', sessionId: 'sid-1', continuationPrompt: false,
}), false, 'continuationPrompt=false 回完整');
assert.equal(shouldUseContinuationPrompt({
  wakeReason: 'private', priorSessionId: 'sid-1', sessionId: 'sid-1', hasPendingAccess: true,
}), false, '有待读授权强制完整');
assert.equal(shouldUseContinuationPrompt({
  wakeReason: 'private', priorSessionId: 'sid-1', sessionId: 'sid-1', hasPendingOwner: true,
}), false, '有待主人审批强制完整');

// P74-S5：主人私聊与普通私聊/群统一为连续 5 分钟静默；不再有「主人热窗口/最多再等一次」的长短之分。
// （ownerHotWindowMs 旧配置仍在但不参与正常等待收尾与提示词。）
const ownerCfg = { ...groupCfg, ownerQQ: '10001', socialV2: { wake: { preSleepWaitMs: 300000, ownerHotWindowMs: 180000 } } };
const owner = makeSvc('private:10001', ownerCfg).buildContinuationPromptV2('private:10001', 'private', { snapshotBlock: '【本次消息快照】SNAP' });
assert.match(owner, /5 分钟没有新消息会自动静默结束/);
assert.match(owner, /followUpAfterMs/);
assert.doesNotMatch(owner, /热窗口/);
assert.doesNotMatch(owner, /最多再等一次/);
assert.doesNotMatch(owner, /【必读清单】/);
assert.match(owner, /【QQ 表达】/);
assert.ok(owner.length < 3000, `owner 续聊块应短，实际 ${owner.length}`);
assert.ok(owner.length < 2800, `owner 续聊块应 ≤2800（P74-R21：每轮安全边界+快照），实际 ${owner.length}`);

// 旧热窗口配置改了也不再改变主人私聊的等待口径（主人/普通统一 5 分钟静默）。
const wideCfg = { ...ownerCfg, socialV2: { wake: { preSleepWaitMs: 300000, ownerHotWindowMs: 300000 } } };
const wide = makeSvc('private:10001', wideCfg).buildContinuationPromptV2('private:10001', 'private', {});
assert.match(wide, /followUpAfterMs/);
assert.doesNotMatch(wide, /300 秒热窗口/);

// P52-R4：主人私聊续聊带最近记忆块；最终 continuation ≤2800（P74-R21：每轮安全边界+快照）。
// P58-R7：QQ 面改用「窄」窗（默认 300 字 / 6 轮），不再写死 500。
const RECENT_BLOCK = [
  '【最近记忆】',
  '- 12-04 22:00｜QQ私聊（主人）｜R4_RECENT_MARKER 看海｜id=st-fixture',
  '要全文用 home_memory_deep(layer="short", roundId="…")，不要凭旧上下文。',
].join('\n');
const ownerSvc = makeSvc('private:10001', ownerCfg);
const ownerBase = ownerSvc.buildContinuationPromptV2('private:10001', 'private', { snapshotBlock: '【本次消息快照】SNAP' });
const ownerRecent = ownerSvc.buildContinuationPromptV2('private:10001', 'private', {
  snapshotBlock: '【本次消息快照】SNAP', recentBlock: RECENT_BLOCK,
});
assert.match(ownerRecent, /【最近记忆】/, 'owner 续聊带最近记忆头');
assert.match(ownerRecent, /R4_RECENT_MARKER/, 'owner 续聊带最近记忆内容');
assert.ok(ownerRecent.length <= 2800, `owner 续聊 + recent 仍 ≤2800（P74-R21：每轮安全边界+快照）（实际 ${ownerRecent.length}）`);
assert.ok(ownerRecent.length > ownerBase.length, 'recent 块确实加进去了');
assert.doesNotMatch(ownerRecent, /【必读清单】/);
assert.match(ownerRecent, /【QQ 表达】/);

const hugeRecent = `【最近记忆】\n${'- 12-04 22:00｜QQ私聊（主人）｜长'.repeat(60)}\n要全文用工具。`;
const ownerHuge = ownerSvc.buildContinuationPromptV2('private:10001', 'private', { recentBlock: hugeRecent });
assert.ok(ownerHuge.length <= 2800, `超大 recent 也截到 ≤2800（P74-R21：每轮安全边界+快照）（实际 ${ownerHuge.length}）`);
assert.doesNotMatch(ownerHuge, /【必读清单】/, '截 recent 也不重发必读清单');
assert.match(ownerHuge, /【QQ 表达】/, '截 recent 不牺牲表达段');

// 群聊/普通私聊：没有 recent 块（默认也不带）。
const groupText = svc.buildContinuationPromptV2('group:1', 'question', {
  snapshotBlock: '【本次消息快照】SNAP', recentBlock: '',
});
assert.doesNotMatch(groupText, /【最近记忆】/, '群聊续聊不带最近记忆');
const promptSrc = fs.readFileSync(new URL('../src/bridge/prompt.js', import.meta.url), 'utf8');
assert.match(promptSrc, /if \(!continuing \|\| !ownerPrivate\) return '';/, 'recentBlock 只给 owner private 续聊');
assert.match(promptSrc, /normalizeRecentWindowConfig\(cfgNow\)/, 'QQ recent 走统一窗口配置');
assert.match(promptSrc, /limitChars: narrow\.narrowLimitChars, maxRounds: narrow\.narrowMaxRounds/, 'QQ recent 用窄窗（300/6）');
assert.doesNotMatch(promptSrc, /limitChars: 500/, 'QQ recent 不再写死 500');

// P52-F2：真实角色只读抽样——owner recent 已含 B站公开活动，最终 continuation 仍 ≤2800（P74-R21：每轮安全边界+快照）。
{
  const dataRoot = path.resolve('data', 'characters');
  const charDir = (() => {
    try {
      return fs.readdirSync(dataRoot)
        .map((id) => path.join(dataRoot, id))
        .find((dir) => fs.existsSync(path.join(dir, 'memory-v2', 'short-term.jsonl'))) || '';
    } catch { return ''; }
  })();
  if (charDir) {
    const shortFile = path.join(charDir, 'memory-v2', 'short-term.jsonl');
    const raw = fs.readFileSync(shortFile, 'utf8');
    const ownerQQ = (raw.match(/"key":"private:(\d+)"/) ?? [])[1] || '';
    const recent = renderRecentMemorySections(charDir, { mode: 'owner', ownerQQ, limitChars: 300, maxRounds: 6 });
    const realCfg = { ...ownerCfg, ownerQQ };
    const realPrompt = makeSvc(`private:${ownerQQ}`, realCfg).buildContinuationPromptV2(`private:${ownerQQ}`, 'private', {
      snapshotBlock: '【本次消息快照】SNAP', recentBlock: recent.text,
    });
    assert.ok(recent.chars <= 300, `真实角色 owner recent 窄窗 ≤300（${recent.chars}）`);
    assert.ok(realPrompt.length <= 2800, `真实角色 continuation ≤2800（P74-R21：每轮安全边界+快照）（${realPrompt.length}）`);
    if (recent.text.includes('B站')) assert.match(realPrompt, /【最近记忆】/, '真实角色 recent 含 B站 且已进 continuation');
    console.log(`ℹ 真实角色 ${path.basename(charDir)}：recent ${recent.chars} 字（${recent.rounds} 轮），continuation ${realPrompt.length} 字`);
  } else {
    console.log('ℹ 没有 data/characters 夹具，跳过真实角色抽样');
  }
}

console.log('✅ test-qq-continuation-prompt: 全部通过');
