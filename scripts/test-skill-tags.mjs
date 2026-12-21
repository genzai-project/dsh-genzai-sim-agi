// P27-R2：标签归一、系统功能标签锁定、标签筛选。
import assert from 'node:assert/strict';
import {
  FUNCTION_TAG_PREFIX, normalizeTag, normalizeTags, isSystemTag, functionTagsFor,
  applyLockedTags, tagFilterMatches, tagPool, TAG_PRESET,
} from '../src/skill-tags.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

ok(normalizeTag('  群聊，接话\t ') === '群聊 接话', '去空白/去中文逗号');
ok(normalizeTag('x'.repeat(40)).length === 20, '单标签截断 20 字');
ok(normalizeTags(['b', 'a', 'b']).join(',') === 'b,a', '去重保序');
ok(normalizeTags(['功能:x', 'a']).join(',') === '功能:x,a', '系统标签排前');
ok(normalizeTags(Array.from({ length: 12 }, (_, i) => `t${i}`)).length === 8, '最多 8 个');
ok(isSystemTag('功能:语言模式') && !isSystemTag('语言模式'), '功能: 前缀才算系统标签');

const lang = functionTagsFor({ id: 'lang-min-owner', readers: ['qq-private'] });
ok(lang.includes('功能:语言模式') && lang.includes('模式:极简') && lang.includes('对象:主人'), '语言模式功能标签');
ok(!functionTagsFor({ id: 'lang-min-owner', readers: ['pet'] }).includes('功能:桌宠'), '语言模式不因读者含 pet 被标桌宠');
ok(functionTagsFor({ id: 'pet-rule', readers: ['pet'] }).includes('功能:桌宠'), '只给 pet 的技巧挂功能:桌宠');
ok(!functionTagsFor({ id: 'global-rule', readers: ['qq-group', 'qq-private', 'bili', 'pet'] }).includes('功能:桌宠'), '全读者不自动挂桌宠');
ok(functionTagsFor({ id: 'x', readers: [], scope: 'pet' }).includes('功能:桌宠'), '旧 scope pet 仍能识别');

const locked = applyLockedTags(['功能:假标签', '自己的标签'], [], { id: 'lang-sim-owner', readers: ['qq-private'] });
ok(locked.includes('功能:语言模式') && !locked.includes('功能:假标签') && locked.includes('自己的标签'), '功能标签只由系统生成，自由标签保留');
const kept = applyLockedTags(['自己的标签'], ['功能:语言模式', '老标签'], { id: 'lang-sim-owner', readers: ['qq-private'] });
ok(kept.includes('功能:语言模式'), '已有功能标签不能删');

ok(tagFilterMatches(['场景:群聊', '接话'], ['场景:群聊']), '单标签命中');
ok(tagFilterMatches(['场景:群聊', '接话'], ['场景:群聊', '接话']), '多标签 AND');
ok(!tagFilterMatches(['场景:群聊'], ['接话']), '缺一个就不命中');
ok(tagFilterMatches(['场景:群聊'], []), '空筛选恒真');

const pool = tagPool([{ tags: ['自定义词'] }]);
ok(pool.includes('自定义词') && pool.length > TAG_PRESET.length, '标签池合并预置与已用');
ok(pool.includes('场景:群聊'), '预置词表在池里');
ok(FUNCTION_TAG_PREFIX === '功能:', '前缀常量为 功能:');

if (process.exitCode) console.error('\n❌ test-skill-tags 失败');
else console.log(`\n✅ test-skill-tags 通过（${passed} 项）`);
