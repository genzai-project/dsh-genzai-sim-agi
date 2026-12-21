#!/usr/bin/env node
// @domain bridge
// @fast
/**
 * test-bridge-audit-once.mjs —— P75-R6 / D5-BE-L6：审计节流闸门有界 LRU，60s 语义不变。
 * 纯逻辑 + 源码接线断言；不读写真实 data/、不联网。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createAuditOnce, AUDIT_ONCE_MAX_ENTRIES } from '../src/bridge/audit-once.js';

// 1) 默认 60s 节流语义
{
  let clock = 1_000_000;
  const gate = createAuditOnce({ now: () => clock });
  assert.equal(gate('question-deny', 'group:1'), true, '首次放行');
  assert.equal(gate('question-deny', 'group:1'), false, '窗口内拦截');
  clock += 59_999;
  assert.equal(gate('question-deny', 'group:1'), false, '59.999s 仍在窗口内');
  clock += 1;
  assert.equal(gate('question-deny', 'group:1'), true, '满 60s 再次放行');
  assert.equal(gate('question-deny', 'group:2'), true, '不同 key 独立');
  assert.equal(gate('fish-bypass', 'group:1'), true, '不同 scope 独立');
  assert.equal(gate('secret-inbound', 'private:1', 3_600_000), true, '自定义窗口首次放行');
  clock += 3_599_999;
  assert.equal(gate('secret-inbound', 'private:1', 3_600_000), false, '自定义窗口内拦截');
  clock += 1;
  assert.equal(gate('secret-inbound', 'private:1', 3_600_000), true, '自定义窗口到期放行');
  assert.equal(gate.size(), 4, '只记不同 scope|key');
}

// 2) 超上限淘汰最久未放行的键（LRU），size 有界；未淘汰的键语义不变
{
  let clock = 0;
  const gate = createAuditOnce({ maxEntries: 3, now: () => clock });
  assert.equal(gate('audit', 'a', 60_000), true);
  assert.equal(gate('audit', 'b', 1_000_000), true);
  assert.equal(gate('audit', 'c', 1_000_000), true);
  assert.equal(gate.size(), 3);
  clock = 61_000;
  assert.equal(gate('audit', 'a', 60_000), true, 'a 到期，重新放行并移到最新');
  assert.equal(gate.size(), 3, '更新已有键不增加 size');
  clock = 61_001;
  assert.equal(gate('audit', 'd', 60_000), true, '插入第 4 个键');
  assert.equal(gate.size(), 3, '超限后仍为 3');
  assert.equal(gate.has('audit', 'b'), false, '最久未放行的 b 被淘汰');
  assert.equal(gate.has('audit', 'a') && gate.has('audit', 'c') && gate.has('audit', 'd'), true, '最近放行的 a/c/d 保留');
  assert.equal(gate('audit', 'c', 1_000_000), false, '仍被记录的 c 在窗口内继续拦截');
  assert.equal(gate('audit', 'b', 1_000_000), true, '被淘汰的 b 再次出现会重新放行一次');
  clock = 61_002;
  assert.equal(gate.has('audit', 'c'), false, '补插 b 时淘汰最久未放行的 c');
  assert.equal(gate.has('audit', 'a'), true, '最近重新放行的 a 仍在表内');
  assert.equal(gate('audit', 'a', 1_000_000), false, '仍在窗口内的 a 继续被拦截');
  assert.equal(gate.size(), 3);
}

// 3) 默认上限下灌入远超额度的键，内存规模保持常数级
{
  let clock = 0;
  const gate = createAuditOnce({ now: () => clock });
  for (let i = 0; i < AUDIT_ONCE_MAX_ENTRIES * 3 + 17; i += 1) {
    clock += 1;
    gate('secret-inbound', `private:${i}`, 60_000);
  }
  assert.equal(gate.size(), AUDIT_ONCE_MAX_ENTRIES, `size 不超过默认上限 ${AUDIT_ONCE_MAX_ENTRIES}`);
  assert.equal(AUDIT_ONCE_MAX_ENTRIES, 1000, '默认上限明确为 1000');
  assert.equal(gate.has('secret-inbound', 'private:0'), false, '最旧的键被淘汰');
  assert.equal(gate.has('secret-inbound', `private:${AUDIT_ONCE_MAX_ENTRIES * 3 + 16}`), true, '最新的键保留');
}

// 4) 接线：bridge.js 用有界 helper，不再自持只增 Map
{
  const bridge = fs.readFileSync('src/bridge.js', 'utf8');
  assert.ok(bridge.includes("import { createAuditOnce } from './bridge/audit-once.js'"), 'bridge.js 导入有界节流 helper');
  assert.ok(bridge.includes('const auditOnce = createAuditOnce()'), 'bridge.js 使用 createAuditOnce');
  assert.ok(!bridge.includes('auditOnceAt'), 'bridge.js 不再保留只增的 auditOnceAt Map');
  const harness = fs.readFileSync('scripts/audit-bridge-harness.mjs', 'utf8');
  assert.ok(harness.includes("import { createAuditOnce } from '../src/bridge/audit-once.js'") && harness.includes('createAuditOnce,'), 'VM 桥接夹具注入真 createAuditOnce');
}

console.log('✓ test-bridge-audit-once');
