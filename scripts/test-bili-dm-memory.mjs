#!/usr/bin/env node
/** test-bili-dm-memory.mjs —— P26：B站私信进 bili-dm 短时桶，主人标记/幂等/QQ 不可见。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordBiliDmEvents } from '../src/bili-dm-memory.js';
import { readShortTerm } from '../src/memory-v2.js';
import { renderMemoryChecklist } from '../src/memory-digest.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-dm-'));
const t0 = new Date(2026, 10, 24, 20, 0, 0).getTime();
let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failures += 1; console.error(`  ✗ ${name}\n    ${error.message}`); }
}

console.log('test-bili-dm-memory');

try {
  // P77-S8：入站私信必须带可识别数字 MID；白名单只约束「可回复这个账号的私信」。
  const items = [
    { mid: '10001', name: '主人', text: 'B站主人私信：看看这个', ts: Math.floor(t0 / 1000) },
    { mid: '20002', name: '白名单路人', text: 'B站白名单私信：你好', ts: Math.floor((t0 + 60_000) / 1000) },
    { mid: '20002', name: '白名单路人', text: '/command', ts: Math.floor((t0 + 120_000) / 1000) },
    // 陌生人不在白名单 → 即便绕过 dm-await 直接喂给记忆函数也不落盘（函数内再守卫）。
    { mid: '30003', name: '陌生人', text: 'B站陌生人私信：不应写入', ts: Math.floor((t0 + 180_000) / 1000) },
  ];
  const access = { dmWhitelist: ['20002'], blacklist: ['40004'] };

  check('写入 bili-dm，主人标记正确', () => {
    const r = recordBiliDmEvents(root, items, { ownerMid: '10001', now: t0, access });
    assert.equal(r.ok, true);
    assert.equal(r.recorded, 2);
    assert.equal(r.skipped, 2, '/command 1 条 + 陌生人 1 条');
    assert.equal(r.blocked, 1, '陌生人被名单拦下');
    const records = readShortTerm(root, { key: 'bili-dm', hours: 24 * 365, maxEvents: 100, now: t0 + 10 * 60_000 });
    assert.equal(records.length, 2);
    assert.equal(records[0].key, 'bili-dm');
    assert.equal(records[0].kind, 'bili');
    assert.equal(records[0].source, 'inbound');
    assert.equal(records[0].isOwner, true);
    assert.equal(records[1].isOwner, false);
  });

  check('同一条私信幂等', () => {
    const r = recordBiliDmEvents(root, items.slice(0, 2), { ownerMid: '10001', now: t0 + 60_000, access });
    assert.equal(r.recorded, 0);
    assert.equal(r.duplicates, 2);
    assert.equal(readShortTerm(root, { key: 'bili-dm', hours: 24 * 365, maxEvents: 100, now: t0 + 10 * 60_000 }).length, 2);
  });

  check('B站清单能看到 bili-dm；QQ 清单看不到', () => {
    const bili = renderMemoryChecklist(root, {
      mode: 'bili', key: 'bili', platform: 'bili', now: t0 + 10 * 60_000,
      budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
    });
    assert.match(bili, /B站私信/);
    assert.match(bili, /2条/);
    const qq = renderMemoryChecklist(root, {
      mode: 'qq', key: 'private:owner-mid', platform: 'qq', now: t0 + 10 * 60_000,
      budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
    });
    assert.equal(qq, '', 'QQ 会话不应看到 B站私信');
  });

  check('黑名单 / 非白名单 / 非数字 MID 都不落盘；没配置 ownerMid 时白名单成员不是主人', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-dm2-'));
    try {
      const rr = recordBiliDmEvents(dir, [
        { mid: '40004', name: '黑名单', text: '黑名单私信不应落盘', ts: t0 },
        { mid: 'x', name: '某人', text: '非数字 MID 不落盘', ts: t0 },
        { mid: '50005', name: '白名单', text: 'hi', ts: t0 },
        { mid: '60006', name: '陌生人', text: '陌生人也不落盘', ts: t0 },
      ], { ownerMid: '', now: t0, access: { dmWhitelist: ['50005'], blacklist: ['40004'] } });
      assert.equal(rr.recorded, 1);
      assert.equal(rr.blocked, 3);
      const records = readShortTerm(dir, { key: 'bili-dm', hours: 24 * 365, maxEvents: 10, now: t0 + 60_000 });
      assert.equal(records.length, 1);
      assert.equal(records[0].isOwner, false);
      assert.equal(records[0].speakerId, '50005');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-bili-dm-memory 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bili-dm-memory 通过');
