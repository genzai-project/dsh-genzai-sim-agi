// P39-R5：交接日志与近 7 天会话寿命汇总。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendContextHandoff, readContextHandoffs, summarizeContextLifetime, contextHandoffFile,
} from '../src/context-handoffs.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-context-handoff-'));
try {
  const now = Date.parse('2026-11-29T12:00:00Z');
  ok(appendContextHandoff(dir, { category: 'main', sessionId: 's1', reason: 'auto', at: now - 1000 }, { source: 'plugin', now }), '写插件交接日志');
  ok(appendContextHandoff(dir, { category: 'qq', sessionId: 's2', reason: 'requested', at: now - 2000 }, { source: 'bridge', now }), '写桥接交接日志');
  ok(appendContextHandoff(dir, { category: 'qq', sessionId: 's3', reason: 'old', at: now - 8 * 86400000 }, { source: 'bridge', now }), '写 8 天前旧日志');
  ok(fs.existsSync(contextHandoffFile(dir, 'plugin')) && fs.existsSync(contextHandoffFile(dir, 'bridge')), '两个进程各一份文件');

  const recent = readContextHandoffs(dir, { days: 7, now });
  ok(recent.length === 2, `7 天内只读 2 条（实际 ${recent.length}）`);
  ok(recent.every((row) => row.at >= now - 7 * 86400000), '过滤旧记录');
  ok(recent.some((row) => row.category === 'qq' && row.sessionId === 's2'), '保留类别/会话');

  const summary = summarizeContextLifetime({
    now,
    days: 7,
    sessions: {
      'genzai-main-1': { category: 'main', createdAt: now - 3 * 3600000, lastSeenAt: now - 600000, turns: 4, lastContextTokens: 120000, lastContextAt: now - 600000 },
      'genzai-main-2': { category: 'main', createdAt: now - 5 * 3600000, lastSeenAt: now - 1200000, turns: 2, lastContextTokens: 80000, lastContextAt: now - 1200000 },
      'qq-1': { category: 'qq', createdAt: now - 2 * 3600000, lastSeenAt: now - 300000, turns: 6, lastContextTokens: 99000, lastContextAt: now - 300000 },
      'old-session': { category: 'qq', createdAt: now - 10 * 86400000, lastSeenAt: now - 10 * 86400000, turns: 99 },
    },
    handoffs: [
      { at: now - 1000, category: 'main' },
      { at: now - 2000, category: 'qq' },
    ],
  });
  const main = summary.categories.main;
  ok(main.sessions === 2, '主循环近 7 天 2 个会话');
  ok(main.avgTurns === 3, `主循环平均 3 轮（实际 ${main.avgTurns}）`);
  ok(main.handoffs === 1 && main.currentTokens === 120000, '主循环交接/最近上下文');
  ok(summary.categories.qq.sessions === 1, '旧会话不计入近 7 天');
  ok(summary.categories.qq.avgTurns === 6, 'QQ 平均轮数');
  ok(summary.categories.bili.sessions === 0, '没有 B站 会话时归零');
  ok(summary.categories.qq.avgAgeHours > 1 && summary.categories.qq.avgAgeHours < 2.1, 'QQ 平均存活约 1.7 小时');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-context-lifetime 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-context-lifetime 通过');
