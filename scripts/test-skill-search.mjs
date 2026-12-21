// P27-R2：技巧搜索——中文/标签/拼音全拼/首字母/书号/读者过滤。
import assert from 'node:assert/strict';
import { searchSkills, scoreSkillEntry, matchesSkillText } from '../src/skill-search.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

const entries = [
  { no: 1, id: 'lang-min-owner', title: '语言模式 · 极简（主人）', summary: '能短则短，省 token', tags: ['功能:语言模式', '模式:极简', '对象:主人'], readers: ['qq-private'] },
  { no: 2, id: 'lang-sim-owner', title: '语言模式 · 仿真（主人）', summary: '像真人聊天', tags: ['功能:语言模式', '模式:仿真', '对象:主人'], readers: ['qq-private'] },
  { no: 3, id: 'group-talk', title: '群聊接话', summary: '先看气氛再开口', tags: ['场景:群聊', '接话'], readers: ['qq-group'] },
  { no: 4, id: 'bili-check', title: '验证器先自检', summary: '拿已知样本对照', tags: ['验证', '排错'], readers: ['bili'] },
  { no: 5, id: 'main-only', title: '只有主循环能读', summary: '空白读者', tags: [], readers: [] },
];

function ids(list) { return list.map((item) => item.id); }

ok(ids(searchSkills(entries, { q: '群聊', channel: '*' })).includes('group-talk'), '中文标题命中');
ok(ids(searchSkills(entries, { q: '接话', channel: '*' })).includes('group-talk'), '标签/标题中文命中');
ok(ids(searchSkills(entries, { q: 'jijian', channel: '*' })).includes('lang-min-owner'), '全拼命中极简');
ok(ids(searchSkills(entries, { q: 'jj', channel: '*' })).includes('lang-min-owner'), '首字母命中极简');
ok(ids(searchSkills(entries, { q: 'fangzhen', channel: '*' })).includes('lang-sim-owner'), '全拼命中仿真');
ok(ids(searchSkills(entries, { q: '#003', channel: '*' }))[0] === 'group-talk', '按书号命中');
ok(ids(searchSkills(entries, { q: 'zizhen', channel: '*' })).length === 0, '拼错不强行命中');
ok(ids(searchSkills(entries, { q: 'zijian', channel: '*' })).includes('bili-check'), '中文标题全拼命中');

ok(searchSkills(entries, { q: '群聊', channel: 'bili' }).length === 0, 'B站看不到 QQ 群技巧');
ok(ids(searchSkills(entries, { q: '群聊', channel: 'qq-group' })).includes('group-talk'), 'QQ 群能看到');
ok(searchSkills(entries, { q: '', channel: 'qq-group' }).every((item) => item.readers.includes('qq-group')), '空搜索也按读者过滤');
ok(ids(searchSkills(entries, { channel: '*' })).includes('main-only'), '星号能看到空白读者条目');
ok(searchSkills(entries, { channel: 'qq-group' }).every((item) => item.id !== 'main-only'), '空白读者不进 QQ');

ok(ids(searchSkills(entries, { tags: ['场景:群聊'], channel: '*' })).join(',') === 'group-talk', '标签筛选');
ok(searchSkills(entries, { tags: ['场景:群聊', '排错'], channel: '*' }).length === 0, '多标签 AND');
ok(ids(searchSkills(entries, { tags: '接话', channel: '*' })).includes('group-talk'), '字符串标签也能筛');
ok(searchSkills(entries, { q: '群聊', channel: '*', limit: 1 }).length === 1, 'limit 生效');

ok(scoreSkillEntry(entries[0], '极简') > scoreSkillEntry(entries[0], '能短'), '标题命中分数高于摘要');
ok(scoreSkillEntry(entries[0], '不存在') === 0, '不匹配为 0');
ok(matchesSkillText(entries[2], '接话') === true, '旧 list 子串匹配');
ok(matchesSkillText(entries[0], 'jijian') === false, '旧 list 不做拼音（避免行为漂移）');

if (process.exitCode) console.error('\n❌ test-skill-search 失败');
else console.log(`\n✅ test-skill-search 通过（${passed} 项）`);
