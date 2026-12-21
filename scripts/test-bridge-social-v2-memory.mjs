#!/usr/bin/env node
/** 第二十九刀：socialV2 轻量记忆端点已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2MemoryRoutes } from '../src/bridge/routes/social-v2-memory.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource() + '\n' + fs.readFileSync(path.join(here, '..', 'src', 'bridge', 'route-assembly.js'), 'utf8');
for (const endpoint of ['memory-append', 'memory-update', 'memory-remove', 'memory-clear']) {
  assert.ok(!bridge.includes(`url.pathname === '/api/socialV2/${endpoint}'`), `bridge.js 仍内联 ${endpoint}`);
  assert.ok(bridge.includes(`path: '/api/socialV2/${endpoint}'`), `bridge.js 路由表缺少 ${endpoint}`);
}
assert.ok(!bridge.includes("url.pathname === '/api/socialV2/memory'"), 'bridge.js 仍内联 GET memory');
assert.ok(bridge.includes("path: '/api/socialV2/memory'"), 'bridge.js 路由表缺少 GET memory');
assert.ok(bridge.includes('createSocialV2MemoryRoutes'), 'bridge.js 未装配 createSocialV2MemoryRoutes');

function make(overrides = {}) {
  const responses = [];
  const calls = [];
  const state = {
    tokenOk: true,
    sessionOk: true,
    toolOk: true,
    saved: 0,
    st: {
      activeTopics: [
        { text: '话题A', participants: ['甲'], pendingQuestion: '然后呢' },
        { text: '话题B', participants: [], pendingQuestion: '' },
      ],
      pendingThoughts: [
        { text: '想法A', motivation: '好奇', expiresAt: Date.now() + 100000 },
        { text: '想法B', motivation: '', expiresAt: Date.now() + 100000 },
      ],
      memberImpressions: {
        '群友A': { traits: ['友善'], interactionCount: 1, lastSeenAt: 1 },
        '群友B': { traits: ['幽默'], interactionCount: 2, lastSeenAt: 2 },
      },
    },
  };
  const routes = createSocialV2MemoryRoutes({
    readBody: async (req) => req.body,
    agentTokenOk: () => state.tokenOk,
    v2SessionAllowed: () => state.sessionOk,
    v2ToolEnabled: () => state.toolOk,
    getSocialV2State: () => state.st,
    appendMemoryV2: (st, category, content, extra) => calls.push(['append', category, content, extra]),
    formatMemoryV2: (st) => { calls.push(['format']); return 'MEM'; },
    saveSocialV2State: () => { state.saved += 1; },
    redactKnownTokensOnly: (value) => String(value ?? '').replace(/SECRET/g, '***'),
    ...overrides,
  });
  const sendJson = (body, status = 200) => { responses.push({ body, status }); };
  const last = () => responses[responses.length - 1];
  return { state, calls, routes, sendJson, last };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
const req = (method = 'POST', body = {}, headers = {}) => ({ method, body, headers });
const agent = { 'x-agent-token': 't' };

assert.throws(() => createSocialV2MemoryRoutes({}), /缺少依赖/);

// append
{
  const m = make();
  await m.routes.append(req('POST', {}), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.append(req('POST', { key: 'group:1', category: 'bad', content: 'x' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.append(req('POST', { key: 'group:1', category: 'memberImpression', content: 'x' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  m.state.tokenOk = false;
  await m.routes.append(req('POST', { key: 'group:1', category: 'activeTopic', content: 'x' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403, 'token 无效必须 403');
  m.state.tokenOk = true;
  m.state.sessionOk = false;
  await m.routes.append(req('POST', { key: 'group:1', category: 'activeTopic', content: 'x' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.sessionOk = true;
  m.state.toolOk = false;
  await m.routes.append(req('POST', { key: 'group:1', category: 'activeTopic', content: 'x' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.toolOk = true;
  await m.routes.append(req('POST', {
    key: 'group:1', category: 'memberImpression', content: '友善', extra: { target: '群友A' },
  }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 200);
  assert.deepEqual(m.calls.find((c) => c[0] === 'append'), ['append', 'memberImpression', '友善', { target: '群友A' }]);
  assert.equal(m.last().body.memory, 'MEM');
}

// update：校验 + activeTopic / pendingThought / memberImpression
{
  const m = make();
  await m.routes.update(req('POST', {}), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.update(req('POST', { key: 'group:1', category: 'bad' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.update(req('POST', { key: 'group:1', category: 'memberImpression' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.update(req('POST', { key: 'group:1', category: 'activeTopic' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  m.state.tokenOk = false;
  await m.routes.update(req('POST', { key: 'group:1', category: 'activeTopic', oldContent: '话题A' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.tokenOk = true;
  m.state.sessionOk = false;
  await m.routes.update(req('POST', { key: 'group:1', category: 'activeTopic', oldContent: '话题A' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.sessionOk = true;
  m.state.toolOk = false;
  await m.routes.update(req('POST', { key: 'group:1', category: 'activeTopic', oldContent: '话题A' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.toolOk = true;

  await m.routes.update(req('POST', {
    key: 'group:1', category: 'activeTopic', oldContent: '话题A', newContent: '话题A改',
    newExtra: { pendingQuestion: 'SECRET问题', participants: ['甲', 'SECRET乙'] },
  }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 200);
  assert.equal(m.state.st.activeTopics[0].text, '话题A改');
  assert.equal(m.state.st.activeTopics[0].pendingQuestion, '***问题');
  assert.deepEqual(m.state.st.activeTopics[0].participants, ['甲', '***乙']);
  assert.equal(m.state.saved, 1);

  await m.routes.update(req('POST', {
    key: 'group:1', category: 'pendingThought', oldContent: '想法A', newContent: '想法A改',
    newExtra: { motivation: 'SECRET动机', expiresAtMs: 1000 },
  }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 200);
  assert.equal(m.state.st.pendingThoughts[0].text, '想法A改');
  assert.equal(m.state.st.pendingThoughts[0].motivation, '***动机');

  const missing = make();
  await missing.routes.update(req('POST', { key: 'group:1', category: 'activeTopic', oldContent: '不存在' }, agent), {}, url(), missing.sendJson);
  assert.equal(missing.last().status, 404);
  await missing.routes.update(req('POST', { key: 'group:1', category: 'pendingThought', oldContent: '不存在' }, agent), {}, url(), missing.sendJson);
  assert.equal(missing.last().status, 404);

  await m.routes.update(req('POST', {
    key: 'group:1', category: 'memberImpression', target: '群友A', newContent: '幽默，爱接梗',
  }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 200);
  assert.deepEqual(m.state.st.memberImpressions['群友A'].traits, ['幽默', '爱接梗']);

  await m.routes.update(req('POST', { key: 'group:1', category: 'memberImpression', target: 'toString', newContent: 'x' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 404, '继承属性不得当成已有条目');
  await m.routes.update(req('POST', { key: 'group:1', category: 'memberImpression', target: '__proto__', newContent: 'x' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
}

// update：50 条上限按 lastSeenAt 淘汰最旧
{
  const m = make();
  m.state.st.memberImpressions = {};
  for (let i = 0; i < 51; i += 1) m.state.st.memberImpressions[`k${i}`] = { traits: ['x'], interactionCount: 1, lastSeenAt: i };
  await m.routes.update(req('POST', { key: 'group:1', category: 'memberImpression', target: 'k50', newContent: 'y' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 200);
  assert.equal(Object.keys(m.state.st.memberImpressions).length, 50);
  assert.equal(m.state.st.memberImpressions.k0, undefined, '最旧条目必须被淘汰');
  assert.ok(m.state.st.memberImpressions.k50);
}

// query
{
  const m = make();
  await m.routes.query(req('GET', {}, {}), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  m.state.tokenOk = false;
  await m.routes.query(req('GET', {}, agent), {}, url('key=group:1'), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.tokenOk = true;
  m.state.sessionOk = false;
  await m.routes.query(req('GET', {}, agent), {}, url('key=group:1'), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.sessionOk = true;
  m.state.toolOk = false;
  await m.routes.query(req('GET', {}, agent), {}, url('key=group:1'), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.toolOk = true;

  await m.routes.query(req('GET', {}, agent), {}, url('key=group:1'), m.sendJson);
  assert.equal(m.last().status, 200);
  assert.equal(m.last().body.category, '');
  assert.equal(m.last().body.raw.activeTopics.length, 2);

  await m.routes.query(req('GET', {}, agent), {}, url('key=group:1&category=activeTopic'), m.sendJson);
  assert.equal(m.last().body.raw.pendingThoughts.length, 0);
  assert.deepEqual(m.last().body.raw.memberImpressions, {});
  assert.equal(m.last().body.formatted, 'MEM');
}

// remove
{
  const m = make();
  await m.routes.remove(req('POST', {}), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.remove(req('POST', { key: 'group:1', category: 'bad' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.remove(req('POST', { key: 'group:1', category: 'memberImpression' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.remove(req('POST', { key: 'group:1', category: 'memberImpression', target: '__proto__' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.remove(req('POST', { key: 'group:1', category: 'activeTopic' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  m.state.tokenOk = false;
  await m.routes.remove(req('POST', { key: 'group:1', category: 'activeTopic', content: '话题A' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.tokenOk = true;
  m.state.sessionOk = false;
  await m.routes.remove(req('POST', { key: 'group:1', category: 'activeTopic', content: '话题A' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.sessionOk = true;
  m.state.toolOk = false;
  await m.routes.remove(req('POST', { key: 'group:1', category: 'activeTopic', content: '话题A' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.toolOk = true;

  await m.routes.remove(req('POST', { key: 'group:1', category: 'activeTopic', content: '话题A' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 200);
  assert.deepEqual(m.state.st.activeTopics.map((t) => t.text), ['话题B']);
  await m.routes.remove(req('POST', { key: 'group:1', category: 'memberImpression', target: '群友A' }, agent), {}, url(), m.sendJson);
  assert.equal(m.state.st.memberImpressions['群友A'], undefined);
  assert.equal(m.state.saved, 2);
}

// clear
{
  const m = make();
  await m.routes.clear(req('POST', {}), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  await m.routes.clear(req('POST', { key: 'group:1', category: 'bad' }), {}, url(), m.sendJson);
  assert.equal(m.last().status, 400);
  m.state.tokenOk = false;
  await m.routes.clear(req('POST', { key: 'group:1' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.tokenOk = true;
  m.state.sessionOk = false;
  await m.routes.clear(req('POST', { key: 'group:1' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.sessionOk = true;
  m.state.toolOk = false;
  await m.routes.clear(req('POST', { key: 'group:1' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 403);
  m.state.toolOk = true;

  await m.routes.clear(req('POST', { key: 'group:1', category: 'activeTopic' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 200);
  assert.deepEqual(m.state.st.activeTopics, []);
  assert.equal(m.state.st.pendingThoughts.length, 2);

  await m.routes.clear(req('POST', { key: 'group:1' }, agent), {}, url(), m.sendJson);
  assert.equal(m.last().status, 200);
  assert.equal(m.last().body.category, 'all');
  assert.deepEqual(m.state.st.pendingThoughts, []);
  assert.deepEqual(m.state.st.memberImpressions, {});
  assert.equal(m.state.saved, 2);
}

console.log('✓ test-bridge-social-v2-memory');
