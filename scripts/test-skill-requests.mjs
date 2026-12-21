// P27-R2：技巧申请 payload（纯逻辑）——字段归一/必填/8KB 上限/命令识别/结果行。
import assert from 'node:assert/strict';
import {
  SKILL_REQUEST_KIND, SKILL_REQUEST_MAX_BYTES, buildSkillRequestPayload,
  validateSkillRequestPayload, skillRequestOfCommand, pendingSkillRequests, skillRequestResultLine,
} from '../src/skill-requests.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

const good = buildSkillRequestPayload({
  title: '  群聊接话  ', summary: '先看气氛', tags: ['场景:群聊', '接话', '接话'],
  body: '先看最近几条', readers: ['qq-group', 'bili', 'bili'], reason: '群里老冷场',
}, { requester: 'qq', requesterKey: 'group:123' });
ok(good.ok === true, '合法申请', JSON.stringify(good));
ok(good.payload.kind === SKILL_REQUEST_KIND, 'kind 标记');
ok(good.payload.title === '群聊接话', '标题去空白');
ok(good.payload.tags.join(',') === '场景:群聊,接话', '标签去重');
ok(good.payload.readers.join(',') === 'qq-group,bili', '读者去重');
ok(good.payload.requester === 'qq' && good.payload.requesterKey === 'group:123', '申请人/会话 key');

ok(buildSkillRequestPayload({ title: '', body: 'x' }, { requester: 'qq' }).ok === false, '缺标题拒绝');
ok(buildSkillRequestPayload({ title: 'x' }, { requester: 'qq' }).ok === false, '正文和程序都空拒绝');
ok(buildSkillRequestPayload({ title: 'x', body: 'y'.repeat(SKILL_REQUEST_MAX_BYTES + 10) }, { requester: 'qq' }).code === 'SKILL_REQUEST_TOO_LARGE', '超 8KB 拒绝');
ok(buildSkillRequestPayload({ title: 'x', code: 'module.exports=()=>1', readers: ['pet'] }, { requester: 'work' }).ok === true, '只有程序也能申请');
ok(validateSkillRequestPayload({ kind: 'other', title: 'x', body: 'y' }).ok === false, '非技巧申请拒绝');

const ask = { id: 'cmd-1', kind: 'ask', state: 'planned', payload: good.payload };
ok(skillRequestOfCommand(ask)?.title === '群聊接话', '命令识别为申请');
ok(pendingSkillRequests([ask]).length === 1, 'planned ask 计入待审');
ok(pendingSkillRequests([{ ...ask, state: 'done' }]).length === 0, 'done 不再待审');
ok(pendingSkillRequests([{ ...ask, payload: { kind: 'takeover' } }]).length === 0, '非技巧 ask 不计入');

ok(skillRequestResultLine({ ...ask, state: 'done', answer: '已收进 #012', skillNo: '#012' }).includes('#012'), '通过结果行带书号');
ok(skillRequestResultLine({ ...ask, state: 'failed', answer: '和现有技巧重复' }).includes('未通过'), '拒绝结果行');
ok(skillRequestResultLine(ask) === '', '未处理不出结果行');

if (process.exitCode) console.error('\n❌ test-skill-requests 失败');
else console.log(`\n✅ test-skill-requests 通过（${passed} 项）`);
