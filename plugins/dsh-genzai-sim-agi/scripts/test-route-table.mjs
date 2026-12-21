#!/usr/bin/env node
/** 表驱动路由：exact 优先、prefix 最长优先、未知返回 null。 */
import assert from 'node:assert/strict';
import { createRouteTable } from '../lib/routes/table.js';

const table = createRouteTable([
  { path: '/api/persona', handler: () => 'persona' },
  { path: '/api/persona/layers', handler: () => 'layers' },
  { path: '/api/example', exact: false, handler: () => 'example' },
  { path: '/api/bili/', exact: false, handler: () => 'bili' },
]);

assert.equal(table.match('/api/persona').handler(), 'persona');
assert.equal(table.match('/api/persona/layers').handler(), 'layers');
assert.equal(table.match('/api/persona/layers').handler(), 'layers');
assert.equal(table.match('/api/example/today').handler(), 'example');
assert.equal(table.match('/api/bili/x').handler(), 'bili');
assert.equal(table.match('/api/unknown'), null);
assert.throws(() => createRouteTable([{ handler: () => {} }]), /缺少 path/);
assert.throws(() => createRouteTable([{ path: '/x' }]), /缺少 handler/);

console.log('✓ test-route-table');
