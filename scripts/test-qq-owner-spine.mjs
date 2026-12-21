#!/usr/bin/env node
/**
 * P45-R4/R9：QQ 29 段九节脊梁（mapping 27 + D1 qq-wake-tail + P55 qq-notes）。
 * registry 30 起 DEFAULT_LAYOUTS.qq 就是脊梁，群聊也走同一份；仍保留“关掉的段不硬塞”。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, SPINE_LAYOUTS, SPINE_SEGMENTS,
  addCustomSegment, saveSegment, spineQqLayout,
} from '../src/prompt-modules.js';
import { createWakeService } from '../src/bridge/wake.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function makeWake(dir, overrides = {}) {
  const st = {
    unread: [{ seq: 1, text: '在吗', at: 1 }], recentMessages: [], lastUnreadSeq: 1,
    agentToken: 'tok', wakeConfig: {},
  };
  const cfg = {
    ownerQQ: '10001',
    kernel: { spinePrompt: true, spinePlatforms: ['main', 'qq'] },
    socialV2: { context: { wakeMessageLimit: 2, wakeRecentLimit: 0 }, wake: { preSleepWaitMs: 300000, ownerHotWindowMs: 180000 } },
    timezone: 'Asia/Shanghai',
  };
  const deps = {
    getCfg: () => overrides.cfg ?? cfg,
    getCurrentMode: () => 'reserved2',
    getSelfNickname: () => '小鲸鱼',
    getSelfDisplayName: () => '小鲸鱼',
    getSelfUserId: () => '10001',
    getStickerEntries: () => [],
    getState: () => ({ sessions: {} }),
    setLastWakePromptMeta: () => {},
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
    readCurrentCharacter: () => ({ id: 'char-x', dir }),
    adminPromptLine: () => '',
    memoryCardPromptBlock: () => '',
    buildStickerContext: () => '',
    buildStickerStrategyHint: () => '',
    stickerMatchFor: () => '',
    characterHomeInnerBlock: () => '',
    characterHomeMemoryBlock: () => '',
    characterHomeSkillsBlock: () => '',
    characterHomeMemoryDigest: () => '',
    formatMemoryV2: () => '',
    formatParticipationV2: () => '',
    formatInitialPromptV2: () => '',
    closurePromptLineV2: () => '',
    fishGuardPromptLineFor: () => '',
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
    deliverPrompt: async () => ({ ok: true }),
    log: () => {},
    logThrottled: () => {},
    ...overrides.deps,
  };
  return { wake: createWakeService(deps), st };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-qq-spine-'));
try {
  // 1) 段数与顺序：27 (mapping §4.2) + D1 qq-wake-tail + P55 qq-notes = 29
  ok(SPINE_LAYOUTS.qq.length === 28, 'SPINE_LAYOUTS.qq 28 段（R9 + spine-continue）', String(SPINE_LAYOUTS.qq.length));
  ok(SPINE_LAYOUTS.qq[0] === 'self-who' && SPINE_LAYOUTS.qq.at(-1) === 'spine-address-book', 'QQ 脊梁从身份到地址簿');
  for (const id of ['spine-loop', 'spine-recovery', 'spine-address-book', 'qq-takeover', 'qq-wake-steps', 'qq-wake-tail']) {
    ok(SPINE_LAYOUTS.qq.includes(id), `QQ 脊梁含 ${id}`);
  }
  ok(!SPINE_LAYOUTS.qq.includes('qq-reminder'), 'qq-reminder 已退役不进脊梁');
  const layout = spineQqLayout(dir);
  ok(layout.length === 28, 'spineQqLayout 默认 28 段', String(layout.length));
  ok(layout.slice(0, 5).join(',') === 'self-who,self-unity,qq-head,qq-expression,qq-language-mode', 'QQ 前三节顺序');
  ok(layout.at(-1) === 'spine-address-book', '地址簿收尾');

  // 2) 主人私聊实际唤醒：走脊梁
  const owner = makeWake(dir).wake.buildWakePromptV2('private:10001', 'private');
  ok(owner.includes('【我的循环】'), 'owner 唤醒有 spine-loop');
  ok(owner.includes('【恢复与交接】'), 'owner 唤醒有 spine-recovery');
  ok(owner.includes('【地址簿】'), 'owner 唤醒有 spine-address-book');
  ok(owner.includes('【主人私聊 · 接管与分流】'), 'owner 唤醒保留 qq-takeover');
  ok(!owner.includes('【QQ 工具速查】'), 'qq-tools 仍按地址注入，不整段内联');
  ok(owner.includes('home_prompt(action="list"|"read")'), 'P74-R21：必读清单给按需读框架/工具指针');
  // 事件段只注入当前 reason，不把 7 个 reason 全塞进来
  ok((owner.match(/【醒来/g) ?? []).length <= 1, '只注入当前 reason 段');
  ok(!owner.includes('群成员'), 'owner 私聊不注入群聊 alignment 段');

  // 3) 群聊也用 registry 30 默认九节布局
  const group = makeWake(dir).wake.buildWakePromptV2('group:123', 'atMention');
  ok(group.includes('【我的循环】') && group.includes('【地址簿】'), '群聊默认走九节脊梁');
  ok(group.length > 0, '群聊唤醒仍有正文');
  ok(DEFAULT_LAYOUTS.qq.length === 28 && DEFAULT_LAYOUTS.qq.includes('spine-loop'), 'DEFAULT_LAYOUTS.qq 切 27 段脊梁（P55-R8 QQ 7→4）');

  // 4) 主人关掉的段不硬塞；未知自定义段追加
  saveSegment(dir, { platform: 'qq', id: 'qq-expression', enabled: false });
  addCustomSegment(dir, { platform: 'qq', title: '自定义 QQ 段', body: '【自定义QQ段】追加', inject: 'inline' });
  const layout2 = spineQqLayout(dir);
  ok(!layout2.includes('qq-expression'), '关掉的 qq-expression 不进脊梁');
  ok(layout2.includes('自定义QQ段') || layout2.some((id) => id.startsWith('custom-')), '未知自定义段追加进脊梁');
  const owner2 = makeWake(dir).wake.buildWakePromptV2('private:10001', 'private');
  ok(!owner2.includes('【QQ 表达】'), '关掉的表达段不再注入');
  ok(owner2.includes('【自定义QQ段】'), '自定义段进入 owner 唤醒');
  saveSegment(dir, { platform: 'qq', id: 'qq-expression', enabled: true, body: '【QQ 表达】\n- 像聊天。' });

  // 5) 主人自定义 8 条清单保留（含“留意主循环的信”）
  saveSegment(dir, {
    platform: 'qq', id: 'qq-checklist', title: '必读清单',
    body: '【必读清单】\n1) 我先看【语言模式】。\n2) 没读过的先读再回。\n3) 收尾前确认对方没在等。\n4) 我留意我的主循环给我的信。\n5) 项目全貌 home://prompt/project-map。\n6) QQ 框架 home://prompt/qq-framework。\n7) 工具速查 home://prompt/qq-tools。\n8) 别处记忆先 home_command(ask)。',
  });
  const owner3 = makeWake(dir).wake.buildWakePromptV2('private:10001', 'private');
  ok(owner3.includes('我留意我的主循环给我的信'), '8 条自定义清单保留');
  ok(/7\)/.test(owner3) && /8\)/.test(owner3), '8 条编号完整');

  // 6) home_prompt(read) 对 owner private 用同一份脊梁；群聊旧布局
  let body = { action: 'read', id: 'spine-address-book' };
  const deps = new Proxy({
    readBody: async () => body,
    currentCharacterDir: () => dir,
    readCurrentCharacter: () => ({ id: 'char-x', dir }),
    principalFor: (_key, token) => (token === 'owner' ? { id: 'qq', kind: 'qq', key: 'private:10001' } : token === 'group' ? { id: 'qq', kind: 'qq', key: 'group:123' } : null),
    getCfg: () => ({ ownerQQ: '10001', kernel: { spinePrompt: true, spinePlatforms: ['main', 'qq'] } }),
    notePromptRead: () => {},
  }, { get(target, prop) { return prop in target ? target[prop] : () => {}; } });
  const routes = createSocialV2HomeToolRoutes(deps);
  const call = async (url, token) => {
    let out = null;
    await routes.prompt({ headers: { 'x-agent-token': token } }, {}, new URL(url), (data) => { out = data; });
    return out;
  };
  const readOwner = await call('http://x/api/socialV2/prompt?key=private:10001', 'owner');
  ok(readOwner?.ok === true && String(readOwner.body || '').includes('home://character-card'), 'owner home_prompt(read) 读到 spine-address-book');
  const readGroup = await call('http://x/api/socialV2/prompt?key=group:123', 'group');
  ok(readGroup?.ok === true && String(readGroup.body || '').includes('home://character-card'), '群聊 home_prompt 也读到 spine-address-book');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-qq-owner-spine 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-owner-spine 通过');
