// P36-R4：首屏单请求 /bootstrap——四块齐全、单块失败不拖垮、refresh 清缓存。
import assert from 'node:assert/strict';
import { createBootstrapHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/bootstrap.js';

let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };

function makeHandler({ fail = '' } = {}) {
  const calls = [];
  const invalidated = [];
  let responses = [];
  const handler = createBootstrapHandler({
    json: (res, status, payload) => responses.push({ status, payload }),
    overview: async (opts) => { calls.push(['overview', opts]); if (fail === 'overview') throw new Error('overview boom'); return { ok: true, version: 'x' }; },
    configSnapshot: async () => { calls.push(['config']); if (fail === 'config') throw new Error('config boom'); return { ok: true, qq: {}, bili: {}, unified: {} }; },
    budgetSnapshot: async (opts) => { calls.push(['budget', opts]); if (fail === 'budget') throw new Error('budget boom'); return { ok: true, official: { ok: true } }; },
    processesStatus: async (opts) => { calls.push(['processes', opts]); if (fail === 'processes') throw new Error('processes boom'); return { ok: true, rows: {} }; },
    statusCache: { invalidate: (prefix) => invalidated.push(prefix ?? '') },
  });
  return {
    handler,
    get responses() { return responses; },
    reset() { responses = []; },
    calls,
    invalidated,
  };
}

{
  const m = makeHandler();
  await m.handler({ method: 'GET', url: '/dsh-genzai-sim-agi/api/bootstrap' }, {});
  const r = m.responses[0];
  ok(r.status === 200 && r.payload.ok === true, 'bootstrap 200');
  ok(r.payload.overview?.ok === true && r.payload.config?.ok === true, 'overview/config 都在');
  ok(r.payload.budget?.official?.ok === true && r.payload.processes?.rows, 'budget/processes 都在');
  ok(Array.isArray(r.payload.errors) && r.payload.errors.length === 0, '无错误');
  ok(m.calls.length === 4, '四块都构建了');
  pass += 5;

  m.reset();
  await m.handler({ method: 'GET', url: '/bootstrap?refresh=1' }, {});
  ok(m.invalidated.length === 1 && m.invalidated[0] === '', 'refresh 先清状态缓存');
  ok(m.calls.filter(([name]) => name === 'overview')[1][1].force === true, 'overview 收到 force');
  ok(m.calls.filter(([name]) => name === 'budget')[1][1].force === true, 'budget 收到 force');
  pass += 3;

  m.reset();
  await m.handler({ method: 'GET', url: '/bootstrap?timings=1' }, {});
  ok(m.calls.filter(([name]) => name === 'overview')[2][1].timings === true, 'overview 收到 timings');
  ok(typeof m.responses[0].payload.bootstrapMs === 'number', 'timings 返回总耗时');
  pass += 2;

  const method = await m.handler({ method: 'POST', url: '/bootstrap' }, {});
  ok(m.responses[m.responses.length - 1].status === 405, 'POST 405');
  pass += 1;
}

{
  const m = makeHandler({ fail: 'config' });
  await m.handler({ method: 'GET', url: '/bootstrap' }, {});
  const r = m.responses[0];
  ok(r.status === 200, '单块失败仍然 200');
  ok(r.payload.config === null && r.payload.errors.some((e) => e.section === 'config'), 'config 错误进 errors');
  ok(r.payload.overview?.ok === true, '其他块不受影响');
  pass += 3;
}

console.log(`✅ test-bootstrap-route：${pass} 项通过`);
