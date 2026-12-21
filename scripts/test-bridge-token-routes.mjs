#!/usr/bin/env node
/** 第十七刀：Token 账本诊断已迁出 bridge；agent token 403、裁剪、404 语义不变。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTokenHandler } from '../src/bridge/routes/tokens.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
assert.ok(!bridge.includes("url.pathname === '/api/tokens/summary'"), 'bridge.js 仍内联 tokens');
assert.ok(bridge.includes('createTokenHandler'), 'bridge.js 未装配 createTokenHandler');

function make() {
  const state = {
    responses: [],
    calls: [],
    summaryDetail: null,
    conversation: { ok: true, key: 'group:1' },
  };
  const tokenLedger = {
    summary: (opts) => { state.calls.push(['summary', opts]); return { totals: { qq: 1 } }; },
    stats: () => ({ lines: 2 }),
    series: (opts) => { state.calls.push(['series', opts]); return { ok: true, buckets: [] }; },
    conversation: (key, opts) => { state.calls.push(['conversation', key, opts]); return state.conversation; },
    recent: (limit) => { state.calls.push(['recent', limit]); return [{ id: 1 }]; },
    reset: () => { state.calls.push(['reset']); },
  };
  const handler = createTokenHandler({
    tokenLedger,
    priceTable: { symbol: '¥' },
    bridgeDailyUsage: () => ({ qq: 1, total: 2 }),
    bridgeBudgetLimits: () => ({ qq: 10, total: 20 }),
    evaluateBudget: () => ({ blocked: true, hits: [{ scope: 'qq' }] }),
    localDayStart: () => 123456,
    log: (line) => { state.calls.push(['log', line]); },
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, handler, sendJson, last };
}

const url = (pathname, search = '') => ({ pathname, searchParams: new URLSearchParams(search) });
const req = (pathname, method = 'GET', headers = {}) => ({ method, headers, url: url(pathname) });

// agent token 一律 403，早于方法判断
{
  const { handler, sendJson, last, state } = make();
  await handler(req('/api/tokens/reset', 'POST', { 'x-agent-token': 't' }), {}, url('/api/tokens/reset'), sendJson);
  assert.equal(last().status, 403);
  assert.equal(state.calls.length, 0);
}

// summary：limit 裁剪 + ledger 字段
{
  const { handler, sendJson, last, state } = make();
  await handler(req('/api/tokens/summary'), {}, url('/api/tokens/summary', 'limit=9999'), sendJson);
  assert.deepEqual(state.calls[0], ['summary', { limit: 500 }]);
  assert.deepEqual(last().body.totals, { qq: 1 });
  assert.deepEqual(last().body.ledger, { lines: 2 });
}

// daily：usage/limits/gate/cutoff
{
  const { handler, sendJson, last } = make();
  await handler(req('/api/tokens/daily'), {}, url('/api/tokens/daily'), sendJson);
  assert.deepEqual(last().body.usage, { qq: 1, total: 2 });
  assert.deepEqual(last().body.limits, { qq: 10, total: 20 });
  assert.equal(last().body.gate.blocked, true);
  assert.equal(last().body.cutoff, 123456);
}

// series：hours/buckets 裁剪
{
  const { handler, sendJson, state } = make();
  await handler(req('/api/tokens/series'), {}, url('/api/tokens/series', 'hours=9999&buckets=1'), sendJson);
  assert.deepEqual(state.calls[0], ['series', { hours: 24 * 90, maxBuckets: 6 }]);
}

// turns：404 / 成功
{
  const { handler, sendJson, last, state } = make();
  state.conversation = null;
  await handler(req('/api/tokens/turns'), {}, url('/api/tokens/turns', 'key=group:1&limit=9999'), sendJson);
  assert.equal(last().status, 404);
  state.conversation = { ok: true, key: 'group:1' };
  await handler(req('/api/tokens/turns'), {}, url('/api/tokens/turns', 'key=group:1'), sendJson);
  assert.equal(last().body.key, 'group:1');
  assert.deepEqual(state.calls.find((c) => c[0] === 'conversation')[2], { turnLimit: 1000 });
}

// recent：symbol + limit 裁剪
{
  const { handler, sendJson, last, state } = make();
  await handler(req('/api/tokens/recent'), {}, url('/api/tokens/recent', 'limit=9999'), sendJson);
  assert.equal(last().body.symbol, '¥');
  assert.equal(last().body.entries.length, 1);
  assert.deepEqual(state.calls.find((c) => c[0] === 'recent'), ['recent', 500]);
}

// reset：调 ledger.reset 并 log
{
  const { handler, sendJson, last, state } = make();
  await handler(req('/api/tokens/reset', 'POST'), {}, url('/api/tokens/reset'), sendJson);
  assert.equal(last().body.ok, true);
  assert.equal(state.calls.some((c) => c[0] === 'reset'), true);
  assert.equal(state.calls.some((c) => c[0] === 'log' && /已重置/.test(c[1])), true);
}

// 未知子路径 / 非 GET-POST → 404 not found
{
  const { handler, sendJson, last } = make();
  await handler(req('/api/tokens/unknown'), {}, url('/api/tokens/unknown'), sendJson);
  assert.equal(last().status, 404);
  assert.equal(last().body.error, 'not found');
  await handler(req('/api/tokens/summary', 'PUT'), {}, url('/api/tokens/summary'), sendJson);
  assert.equal(last().status, 404);
}

assert.throws(() => createTokenHandler({}), /缺少依赖/);

console.log('✓ test-bridge-token-routes');
