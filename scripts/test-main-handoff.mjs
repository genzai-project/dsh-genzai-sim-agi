// P14-R2：交接读写 / 自动摘要 / 触发条件 / 提示块。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HANDOFF_MAX_CHARS, normalizeHandoff, readHandoff, writeHandoff, clearHandoff,
  shouldHandoff, buildAutoHandoff, renderHandoffBlock, handoffPath, handoffNeedsInjection,
} from '../src/subsystems/handoff.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const now = 1_800_000_000_000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-handoff-'));
try {
  // 归一化
  const n = normalizeHandoff({ summary: '  上一段在查 A；卡在 B；下一步 C  ', by: '', at: 'bad' }, { now });
  ok(n.summary === '上一段在查 A；卡在 B；下一步 C', 'summary 去首尾空白');
  ok(n.by === 'main', 'by 缺省 main');
  ok(n.at === new Date(now).toISOString(), 'at 坏值回退 now');
  ok(n.tokens === 0, 'tokens 缺省 0');
  ok(normalizeHandoff({ summary: 'x'.repeat(HANDOFF_MAX_CHARS + 50) }).summary.length === HANDOFF_MAX_CHARS, 'summary 截到 1200');

  // 读写
  ok(readHandoff(tmp) === null, '没文件时返回 null');
  const bad = writeHandoff(tmp, { summary: '   ' });
  ok(bad.ok === false && bad.code === 'HANDOFF_EMPTY', '空交接拒绝写');
  const saved = writeHandoff(tmp, {
    summary: '上一段在做 A；卡在 B；下一步 C', by: 'main', fromSession: 's-old', tokens: 310000, at: new Date(now).toISOString(),
  });
  ok(saved.ok === true && saved.handoff.summary.includes('A'), '写入成功');
  ok(fs.existsSync(handoffPath(tmp)), 'handoff.json 落盘');
  const read = readHandoff(tmp);
  ok(read && read.fromSession === 's-old' && read.tokens === 310000, '读回 fromSession/tokens');
  writeHandoff(tmp, { summary: '第二段交接', at: new Date(now + 1000).toISOString() });
  ok(fs.existsSync(`${handoffPath(tmp)}.bak`), '第二次写入前留 .bak');
  ok(readHandoff(tmp).summary === '第二段交接', '读到最后一次');
  clearHandoff(tmp);
  ok(readHandoff(tmp) === null, 'clear 后没有交接');

  // 触发条件
  ok(shouldHandoff({ tokens: 300000, budget: 300000 }) === true, '等于预算也触发');
  ok(shouldHandoff({ tokens: 299999, budget: 300000 }) === false, '低于预算不触发');
  ok(shouldHandoff({ tokens: 0, budget: 300000 }) === false, '没有 token 不触发');
  ok(shouldHandoff({ tokens: 10, budget: 0 }) === false, '没有预算不触发');

  // 自动摘要
  const auto = buildAutoHandoff({
    commands: [
      { id: 'cmd-1', state: 'running', goal: '把 A 写进 _work' },
      { id: 'cmd-2', state: 'done', goal: '旧单' },
      { id: 'cmd-3', state: 'planned', goal: '等 6 位码' },
    ],
    inner: {
      plans: {
        short: [{ text: '收尾 P14-R2', status: 'open' }, { text: '已完成', status: 'done' }],
        medium: [],
        long: [],
      },
    },
    lastThought: '这次先别急着换段',
    now,
  });
  ok(auto.includes('cmd-1') && auto.includes('cmd-3'), '自动摘要带未完成命令');
  ok(!auto.includes('cmd-2'), '自动摘要不带已完成命令');
  ok(auto.includes('收尾 P14-R2') && !auto.includes('已完成\n'), '自动摘要带进行中规划');
  ok(auto.includes('这次先别急着换段'), '自动摘要带最后一条心念');
  ok(auto.length <= HANDOFF_MAX_CHARS, '自动摘要不超过上限');
  const empty = buildAutoHandoff({ commands: [], inner: null, now });
  ok(empty.includes('没有未完成命令'), '空状态也说明没有未完成命令');

  // 提示块
  const block = renderHandoffBlock({
    summary: '上一段在查 A', fromSession: 's-old', at: new Date(now).toISOString(), by: 'main',
  });
  ok(block.includes('【上一段交接】') && block.includes('s-old') && block.includes('接续'), '交接块含来源与“接续”');
  ok(block.includes('上一段在查 A'), '交接块含正文');
  ok(renderHandoffBlock({ summary: '' }) === '', '空交接不生成块');
  ok(handoffNeedsInjection(read, '') === true, '未消费的交接应注入一次');
  ok(handoffNeedsInjection(read, read.at) === false, '已消费的同 at 交接不重复注入');
  ok(handoffNeedsInjection(read, '2020-01-01T00:00:00.000Z') === true, '新交接应注入');
  ok(handoffNeedsInjection(null, '') === false, '没有交接不注入');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-main-handoff 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-main-handoff 通过');
