// P39-R4：画画状态默认摘要契约。
import assert from 'node:assert/strict';
import { compactPaintStatus } from '../src/paint-status-view.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const workflows = Array.from({ length: 42 }, (_, i) => ({
  id: `wf-${i}`,
  name: `工作流 ${i} ${'长名字'.repeat(10)}`,
  type: i < 2 ? 'image' : i < 4 ? 'edit' : i < 6 ? 'upscale' : 'other',
  category: 'x',
  description: '这段描述不该进摘要'.repeat(20),
  available: i < 8,
  problems: i < 8 ? [] : ['缺少模型：' + '很长的原因'.repeat(10)],
  variants: ['default', 'fast', 'hq'],
}));
const full = {
  ok: true,
  service: {
    gateway: {
      ok: true, url: 'http://127.0.0.1:8190', latencyMs: 12, version: '1.0',
      workflows: { count: 42 }, setup: { huge: 'x'.repeat(5000) },
      raw: { nested: 'y'.repeat(20000) },
    },
    comfy: { ok: true, url: 'http://127.0.0.1:8188' },
    workflows: { total: 42, available: 8, items: workflows },
  },
  config: { launcherDir: '<本机路径>', outputDir: '<本机路径>', autoStart: true },
  queue: { running: { id: 'job-1', kind: 'image', enqueuedAt: 1, startedAt: 2 }, pending: 1, maxQueue: 3 },
  usage: { date: '2026-11-29', total: { jobs: 2, ok: 2, failed: 0, ms: 12345 }, byKind: { image: { jobs: 2 } } },
  outputs: Array.from({ length: 10 }, (_, i) => ({ path: `D:\\out\\${i}.png`, name: `${i}.png`, bytes: 1000, at: '2026-11-29T00:00:00Z', model: 'qwen' })),
  references: Array.from({ length: 10 }, (_, i) => ({ path: `D:\\ref\\${i}.png`, name: `${i}.png`, source: 'QQ', character: 'c', at: '2026-11-29T00:00:00Z', bytes: 1000, width: 512, height: 512, caption: 'x'.repeat(200) })),
  checkedAt: '2026-11-29T00:00:00Z',
};

const compact = compactPaintStatus(full);
const text = JSON.stringify(compact);
ok(text.length <= 3500, `compact ≤3500（实际 ${text.length}）`);
ok(compact.service.gateway.raw === undefined && compact.service.gateway.setup === undefined, '去掉 health.raw/setup');
ok(compact.config === undefined, '去掉整份 config');
ok(compact.service.workflows.total === 42 && compact.service.workflows.available === 8, '保留总数/可用数');
ok(compact.service.workflows.items.length === 8, '只列可用工作流');
ok(compact.service.workflows.items.every((item) => item.id && item.problems.length === 0), '可用项不带缺模型原因');
ok(compact.outputs.length === 5 && compact.references.length === 5, '成片/参考图最多 5 条');
ok(compact.queue.pending === 1 && compact.usage.total.ok === 2, '队列/今日用量保留');
ok(full.service.workflows.items.length === 42 && full.service.gateway.raw, '不改原对象');

// 现场失败也要能读：网关不可用、字段缺失。
const down = compactPaintStatus({
  ok: false,
  service: { gateway: { ok: false, code: 'PAINT_GATEWAY_DOWN', error: '连不上网关', hint: '打开工作台' }, comfy: { ok: false } },
});
ok(down.ok === false && down.service.gateway.code === 'PAINT_GATEWAY_DOWN', '失败状态保留 code');
ok(down.service.workflows.items.length === 0 && JSON.stringify(down).length < 1000, '空状态安全且小');

const empty = compactPaintStatus();
ok(empty.ok === true && empty.service.workflows.items.length === 0, '空入参安全');

if (failures) {
  console.error(`\n❌ test-paint-status 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-paint-status 通过');
