// P14-R2：main-tools 迁移（补 handoff 用法）——只改旧句、幂等、自定义不动。
import assert from 'node:assert/strict';
import { migrateStore } from './migrate-p14-r2-main-tools.mjs';

const OLD = '- 子系统：home_subsystem，四子系统的开关/等待/心跳/启停/请求；用法 status / wait（≤600000ms）/ set-heartbeat 60～1800 秒 / start/stop / list-requests / resolve-request；wait 是常驻，不烧 token。';

const base = () => ({
  segments: {
    'main-tools': { body: `【主循环工具速查】\n${OLD}\n- 记忆：home_memory_deep` },
    'main-framework': { body: '不动我' },
  },
});

const first = base();
const r1 = migrateStore(first);
assert.equal(r1.changed, true);
assert.equal(r1.hits, 1);
assert.ok(first.segments['main-tools'].body.includes('handoff（写交接并换新会话）'));
assert.equal(first.segments['main-framework'].body, '不动我');

const second = migrateStore(first);
assert.equal(second.changed, false, '第二次不再改（幂等）');

const custom = { segments: { 'main-tools': { body: '我自己写的工具表，没有旧句' } } };
assert.equal(migrateStore(custom).changed, false, '自定义正文不动');

const byPlatform = { segments: { 'main-tools': { body: OLD, byPlatform: { main: { body: OLD } } } } };
const r3 = migrateStore(byPlatform);
assert.equal(r3.hits, 2, '共享正文与板块覆盖都替换');

const legacy = { platforms: { main: { modules: { 'main-tools': { body: OLD } } } } };
assert.equal(migrateStore(legacy).hits, 1, '旧结构也替换');

console.log('✓ test-p14-main-tools-migration 通过');
