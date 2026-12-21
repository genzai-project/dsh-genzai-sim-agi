// P14-R3：work-writeback 迁移（done 必须 result.summary）——只改旧句、幂等、自定义不动。
import assert from 'node:assert/strict';
import { migrateStore } from './migrate-p14-r3-work-writeback.mjs';

const OLD = '- 结束：done 带 summary/artifacts；failed 带 error；不要自己改成 main_approved/owner_approved。';

const base = () => ({
  segments: {
    'work-writeback': { body: `【怎么回写】\n${OLD}\n- 关键节点：...` },
    'work-task': { body: '不动我' },
  },
});

const first = base();
const r1 = migrateStore(first);
assert.equal(r1.changed, true);
assert.equal(r1.hits, 1);
assert.ok(first.segments['work-writeback'].body.includes('result.summary'));
assert.ok(first.segments['work-writeback'].body.includes('失败不重开'));
assert.equal(first.segments['work-task'].body, '不动我');

assert.equal(migrateStore(first).changed, false, '幂等');
assert.equal(migrateStore({ segments: { 'work-writeback': { body: '自定义' } } }).changed, false, '自定义不动');

// 第一版 R3 写过的长句也收敛到短句
const longBody = { segments: { 'work-writeback': { body: '- 结束：done 必须带 result.summary + artifacts（空着会被拒）；failed 必须带 result.error；不要自己改成 main_approved/owner_approved；失败不要自己重开新单。' } } };
assert.equal(migrateStore(longBody).changed, true);
assert.ok(longBody.segments['work-writeback'].body.includes('失败不重开'));

const byPlatform = { segments: { 'work-writeback': { body: OLD, byPlatform: { work: { body: OLD } } } } };
assert.equal(migrateStore(byPlatform).hits, 2, '共享与板块覆盖都替换');

console.log('✓ test-p14-work-writeback-migration 通过');
