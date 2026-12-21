#!/usr/bin/env node
/** 桥接路由表：method + exact pathname / 正则参数；未知/方法不匹配返回 null。 */
import assert from 'node:assert/strict';
import { createBridgeRouteTable } from '../src/bridge/route-table.js';

const handler = () => 'ok';
const table = createBridgeRouteTable([
  { method: 'GET', path: '/api/bili/status', handler },
  { method: 'POST', path: '/api/bili/share-now', handler: () => 'share' },
]);
assert.equal(table.match('GET', '/api/bili/status').handler(), 'ok');
assert.equal(table.match('post', '/api/bili/share-now').handler(), 'share');
assert.equal(table.match('POST', '/api/bili/status'), null);
assert.equal(table.match('GET', '/api/bili/unknown'), null);
assert.throws(() => createBridgeRouteTable([{ path: '/x', handler }]), /method\/path/);
assert.throws(() => createBridgeRouteTable([{ method: 'GET', path: '/x' }]), /handler/);

// 第十五刀：动态路径参数；exact 先命中，pattern 只兜动态。
const seen = [];
const dynamic = createBridgeRouteTable([
  { method: 'POST', path: '/api/slang/extract', handler: (req, res, url, send, params) => seen.push(['exact', params]) },
  { method: 'PATCH', pattern: /^\/api\/slang\/([^/]+)$/, handler: (req, res, url, send, params) => seen.push(['patch', params]) },
  { method: 'POST', pattern: /^\/api\/slang\/([^/]+)\/confirm$/, handler: (req, res, url, send, params) => seen.push(['confirm', params]) },
]);

const exactHit = dynamic.match('POST', '/api/slang/extract');
assert.equal(exactHit.params, null, 'exact 条目不应产生正则参数');
exactHit.handler(null, null, null, null, exactHit.params);
assert.deepEqual(seen.pop(), ['exact', null]);

const patchHit = dynamic.match('PATCH', '/api/slang/abc');
assert.equal(patchHit.params[0], '/api/slang/abc');
assert.equal(patchHit.params[1], 'abc', 'PATCH /api/slang/:id 必须带出 id');
patchHit.handler(null, null, null, null, patchHit.params);
assert.equal(seen.pop()[1][1], 'abc');

const confirmHit = dynamic.match('POST', '/api/slang/abc/confirm');
assert.equal(confirmHit.params[0], '/api/slang/abc/confirm');
assert.equal(confirmHit.params[1], 'abc');
confirmHit.handler(null, null, null, null, confirmHit.params);
assert.equal(seen.pop()[1][1], 'abc');

assert.equal(dynamic.match('DELETE', '/api/slang/abc'), null, '未注册的方法不能命中');
assert.equal(dynamic.match('PATCH', '/api/slang/a/b'), null, '带斜杠的 id 不能命中');
assert.equal(dynamic.match('POST', '/api/slang/abc'), null, 'exact 与 method 双重约束');
assert.throws(() => createBridgeRouteTable([{ method: 'GET', pattern: 'x', handler }]), /method\/path/);

// 第十六刀：method '*' 通配；精确方法/路径优先，通配只兜旧 handler 自己判 405/404 的入口。
const wildcard = createBridgeRouteTable([
  { method: 'GET', path: '/api/voice/packs', handler: () => 'packs-get' },
  { method: '*', path: '/api/voice/rules', handler: () => 'rules-any' },
  { method: '*', pattern: /^\/api\/voice\/packs(?:\/.*)?$/, handler: () => 'packs-any' },
]);
assert.equal(wildcard.match('PUT', '/api/voice/rules').handler(), 'rules-any', '通配方法命中任意 method');
assert.equal(wildcard.match('DELETE', '/api/voice/packs/remove').handler(), 'packs-any', '通配 pattern 命中子路径');
assert.equal(wildcard.match('GET', '/api/voice/packs').handler(), 'packs-get', '精确方法条目优先于通配');
assert.equal(wildcard.match('GET', '/api/voice/packsx'), null, 'pattern 必须锚定，不能前缀误伤');
assert.equal(wildcard.match('GET', '/api/voice/rulesx'), null);

console.log('✅ bridge route-table（含动态参数/通配方法）通过');
