// R19：每发送方 5 条 pending、重复合并、处理后可继续提交。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addInnerRequest, readInnerRequests, resolveInnerRequest, MAX_PENDING_PER_SENDER,
} from '../src/subsystems/requests.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-request-queue-'));
const chDir = path.join(tmp, 'character');
fs.mkdirSync(chDir, { recursive: true });

try {
  for (let i = 0; i < MAX_PENDING_PER_SENDER; i += 1) {
    const r = addInnerRequest(chDir, {
      from: 'qq', kind: 'inner', changes: { emotions: { happiness: { value: 600 + i } } }, reason: `第 ${i} 条`,
    });
    assert.equal(r.ok, true, r.error);
  }
  const full = addInnerRequest(chDir, { from: 'qq', kind: 'inner', changes: { emotions: { happiness: { value: 999 } } }, reason: '第 6 条' });
  ok(full.ok === false && full.code === 'REQUEST_QUEUE_FULL', 'QQ 第 6 条被拒绝');
  ok(readInnerRequests(chDir, { status: 'pending' }).items.length === 5, 'QQ pending 保持 5 条');

  // 重复内容合并，不占新名额
  const dup = addInnerRequest(chDir, {
    from: 'qq', kind: 'inner', changes: { emotions: { happiness: { value: 600 } } }, reason: '重复但理由更新',
  });
  ok(dup.ok === true && dup.merged === true, '重复请求合并');
  ok(readInnerRequests(chDir, { status: 'pending' }).items.length === 5, '合并后仍 5 条');
  const merged = readInnerRequests(chDir, { status: 'pending' }).items.find((item) => item.requestHash);
  ok(merged?.mergedCount >= 1 && merged?.reason === '重复但理由更新', 'mergedCount/理由更新');

  // 不同发送方不受 QQ 的名额影响
  const bili = addInnerRequest(chDir, { from: 'bili', kind: 'inner', changes: { emotions: {} }, reason: 'B站 一条' });
  ok(bili.ok === true, '不同发送方独立计数');

  // 处理一条后 QQ 可以再提交
  const first = readInnerRequests(chDir, { status: 'pending' }).items.find((item) => item.from === 'qq');
  const resolved = resolveInnerRequest(chDir, first.id, { status: 'applied', by: 'main', note: 'ok' });
  ok(resolved.ok === true, '处理一条');
  const after = addInnerRequest(chDir, { from: 'qq', kind: 'inner', changes: { emotions: { happiness: { value: 888 } } }, reason: '处理后再提' });
  ok(after.ok === true, '处理后可再提交');

  // 非对象 changes 仍拒绝
  const bad = addInnerRequest(chDir, { from: 'qq', kind: 'inner', changes: 'x' });
  ok(bad.ok === false && bad.code === 'REQUEST_CHANGES', '非法 changes 拒绝');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-request-queue 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-request-queue 通过');
