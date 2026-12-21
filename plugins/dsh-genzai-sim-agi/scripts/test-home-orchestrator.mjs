#!/usr/bin/env node
/**
 * test-home-orchestrator.mjs —— 角色之家主编排的纯逻辑契约。
 *
 * 钉住：
 *   · 四步顺序/标题是唯一契约；
 *   · 三个平台适配器的 mode/audience；
 *   · B站/桌宠内联块包含卡/内心/技巧，B站不含 private/secret，桌宠含 private 不含 secret；
 *   · 总开关缺省开、显式 false 才关；
 *   · QQ 指针仍只给地址/工具，不注入正文。
 */
import assert from 'node:assert/strict';
import {
  HOME_LOOP_STEPS, HOME_PLATFORM_ADAPTERS, HOME_INLINE_LIMITS,
  orchestratorEnabled, platformAdapter, buildInlineBlock,
} from '../../../src/home-orchestrator.js';
import { emptyCharacterCard } from '../../../src/character-card.js';
import { emptyInnerState } from '../../../src/inner-state.js';
import { renderHomePointer } from '../../../src/character-home-pointer.js';

assert.deepEqual(HOME_LOOP_STEPS.map((step) => step.id), ['read', 'inner', 'act', 'remember']);
assert.deepEqual(HOME_LOOP_STEPS.map((step) => step.order), [1, 2, 3, 4]);
for (const step of HOME_LOOP_STEPS) {
  assert.ok(step.title && step.detail, `步骤 ${step.id} 缺少标题/说明`);
}

assert.deepEqual(HOME_PLATFORM_ADAPTERS.map((item) => item.id), ['qq', 'bili', 'pet']);
assert.equal(platformAdapter('qq')?.mode, 'tools');
assert.equal(platformAdapter('bili')?.mode, 'inline');
assert.equal(platformAdapter('pet')?.mode, 'inline');
assert.equal(platformAdapter('bili')?.audience, 'bili');
assert.equal(platformAdapter('pet')?.audience, 'pet');
assert.equal(platformAdapter('unknown'), null);
assert.equal(HOME_INLINE_LIMITS.bili.card, 900);
assert.equal(HOME_INLINE_LIMITS.pet.card, 700);

assert.equal(orchestratorEnabled({}), true);
assert.equal(orchestratorEnabled({ characterHome: {} }), true);
assert.equal(orchestratorEnabled({ characterHome: { enabled: false } }), false);

const card = emptyCharacterCard({ name: '小测', characterId: 'char-orch' });
card.values.ji.identity.realName = '小测';
card.values.ji.identity.idNumber = '110101199001011234';
card.values.ji.romance.firstLove = '只给私聊';

const inner = emptyInnerState();
const skills = '【技巧索引】\n- [B站] 先看评论区（id=s1）\n';

const bili = buildInlineBlock({ platform: 'bili', card, innerState: inner, skillsIndex: skills });
assert.match(bili, /角色之家 · 主编排（B站生物钟专属对话框）/);
for (const step of HOME_LOOP_STEPS) assert.ok(bili.includes(step.title), `B站块缺步骤：${step.title}`);
assert.match(bili, /【角色卡 · B站可见】/);
assert.ok(bili.includes('小测'));
assert.ok(!bili.includes('110101199001011234'), 'B站块不得含 secret');
assert.ok(!bili.includes('只给私聊'), 'B站块不得含 private');
assert.match(bili, /【内心活动 · 此刻】/);
assert.match(bili, /【技巧索引】/);
assert.match(bili, /【专属对话框】B站生物钟/);

const pet = buildInlineBlock({ platform: 'pet', card, innerState: inner, skillsIndex: skills });
assert.match(pet, /角色之家 · 主编排（桌宠专属对话框）/);
assert.match(pet, /【角色卡 · 桌宠可见】/);
assert.ok(pet.includes('只给私聊'), '桌宠块应含 private');
assert.ok(!pet.includes('110101199001011234'), '桌宠块不得含 secret');

assert.equal(buildInlineBlock({ platform: 'qq', card, innerState: inner }), '', 'QQ 不是 inline 模式');
assert.equal(buildInlineBlock({ platform: 'unknown', card }), '', '未知平台应返回空串');

const empty = buildInlineBlock({ platform: 'bili', card: emptyCharacterCard({ name: '空' }), innerState: emptyInnerState(), skillsIndex: '' });
assert.ok(!empty.includes('【角色卡 · B站可见】') || empty.includes('空'), '空卡不应产生垃圾正文');
assert.ok(!empty.includes('【技巧索引】'), '空技巧不应产生空段落');

const pointer = renderHomePointer({ name: '小测', owner: '主人', scene: 'qq-group', characterId: 'char-orch' });
for (const step of HOME_LOOP_STEPS) assert.ok(pointer.includes(step.title), `QQ 指针缺步骤：${step.title}`);
assert.match(pointer, /home:\/\/character-card/);
assert.match(pointer, /home_inner_state\(update\)/);
assert.ok(!pointer.includes('本名：'), '指针不应含角色卡正文');
assert.ok(pointer.length < 2200, `指针太长：${pointer.length}`);

console.log('✓ test-home-orchestrator');
