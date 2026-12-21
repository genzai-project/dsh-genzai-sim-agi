#!/usr/bin/env node
/** 第三十一刀：misc 路由（默认值/偏好扫描/插件体检/闸门事件/隐私解释）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMiscHandlers } from '../lib/routes/misc.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-misc-'));
fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '1.0.0' }), 'utf8');

function make(overrides = {}) {
  const calls = [];
  const state = { report: null, scanError: null };
  const handlers = createMiscHandlers({
    json: (res, status, body) => { calls.push({ status, body }); res.statusCode = status; res.body = body; },
    readBody: async (req) => req.body ?? '',
    readDefaults: () => ({ a: 1 }),
    preferenceScan: async (req, res, url) => { calls.push({ preferenceScan: url.searchParams.get('q') }); res.end?.(); },
    scanPluginCompatibility: () => { if (state.scanError) throw state.scanError; return state.report ?? { ok: true, issues: [] }; },
    gateEvents: {
      record: (event) => calls.push({ record: event }),
      list: (opts) => { calls.push({ list: opts }); return { events: [], total: 0 }; },
      ack: (ids, all) => { calls.push({ ack: ids, all }); return { acked: ids.length }; },
    },
    QQBOT_ROOT: tmp,
    fs, path,
    explainText: (text) => ({ text, hits: [] }),
    ...overrides,
  });
  return { handlers, calls, state };
}
const res = () => ({ statusCode: 200, body: null, end() {} });
const url = (search = '') => ({ searchParams: new URLSearchParams(search) });

// config defaults
{
  const { handlers, calls } = make();
  const r = res();
  await handlers.configDefaults({ method: 'GET' }, r, url());
  assert.deepEqual(calls[0].body, { ok: true, a: 1 });
}

// preferences scan
{
  const { handlers, calls } = make();
  const r = res();
  await handlers.preferencesScan({ method: 'GET' }, r, url('q=x'));
  assert.equal(calls[0].preferenceScan, 'x');
  calls.length = 0;
  await handlers.preferencesScan({ method: 'POST' }, r, url());
  assert.equal(calls[0].status, 405);
}

// compat scan：成功 + blocker 入闸门
{
  const { handlers, calls, state } = make();
  state.report = {
    ok: true,
    profile: { name: 'desktop' },
    issues: [
      { severity: 'blocker', code: 'X', title: '坏', evidence: { bundle: 'b' }, impact: 'i', recommendation: 'r', confidence: 'high' },
      { severity: 'info', code: 'Y', title: '提示', evidence: {}, impact: '', recommendation: '', confidence: 'low' },
    ],
  };
  const r = res();
  await handlers.compatScan({ method: 'GET' }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(calls.filter((c) => c.record).length, 1);
  assert.equal(calls.find((c) => c.record).record.dedupeKey, 'compat:X:b');
  calls.length = 0;
  state.scanError = new Error('boom');
  await handlers.compatScan({ method: 'GET' }, r);
  assert.equal(r.statusCode, 500);
  assert.equal(calls[0].body.code, 'COMPAT_SCAN_FAILED');
}

// gate events
{
  const { handlers, calls } = make();
  const r = res();
  await handlers.gateEvents({ method: 'GET' }, r, url('limit=10&level=error&includeAcked=0'));
  assert.equal(calls[0].list.limit, 10);
  assert.equal(calls[0].list.level, 'error');
  assert.equal(calls[0].list.includeAcked, false);
  calls.length = 0;
  await handlers.gateEvents({ method: 'POST', body: JSON.stringify({ ids: ['a'], action: 'ack-all' }) }, r, url());
  assert.deepEqual(calls[0].ack, ['a']);
  assert.equal(calls[0].all, true);
  calls.length = 0;
  await handlers.gateEvents({ method: 'DELETE' }, r, url());
  assert.equal(calls[0].status, 405);
}

// privacy explain GET / POST
{
  const { handlers, calls } = make();
  const r = res();
  await handlers.privacyExplain({ method: 'GET' }, r, url('text=hello'));
  assert.equal(calls[0].body.text, 'hello');
  calls.length = 0;
  await handlers.privacyExplain({ method: 'POST', body: JSON.stringify({ text: 'world' }) }, r, url());
  assert.equal(calls[0].body.text, 'world');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-misc-routes');
