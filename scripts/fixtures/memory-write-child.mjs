// 并发写记忆的测试子进程：不是测试本身，不被 test-audit 当成 gate。
// 用法：node scripts/fixtures/memory-write-child.mjs <characterDir> <kind> <count> <prefix> [keyId]
import {
  appendShortMemory, appendLongMemory, appendKeyMemory, appendCommentMemory,
} from '../../src/memory-write-service.js';

const [characterDir, kind, countRaw, prefix = 'x', keyId = ''] = process.argv.slice(2);
const count = Math.max(0, Math.round(Number(countRaw) || 0));
let ok = 0;
let failed = 0;
const errors = [];

for (let i = 0; i < count; i += 1) {
  const id = `${prefix}-${i}`;
  let result;
  if (kind === 'short') {
    result = appendShortMemory(characterDir, { key: 'group:1', kind: 'group', text: `短时 ${id}`, source: 'inbound' }, { source: 'qq' });
  } else if (kind === 'long') {
    result = appendLongMemory(characterDir, { title: id, review: `长时 ${id}`, thought: '并发测试' }, { source: 'work', idempotencyKey: id });
  } else if (kind === 'key') {
    result = appendKeyMemory(characterDir, { category: 'highlights', title: id, summary: `关键 ${id}`, story: '并发测试' }, { source: 'work', idempotencyKey: id });
  } else if (kind === 'comment') {
    result = appendCommentMemory(characterDir, { id: keyId, text: `评论 ${id}`, author: '测试', authorType: 'model' }, { source: 'work', idempotencyKey: id });
  } else {
    throw new Error(`未知 kind：${kind}`);
  }
  if (result?.ok) ok += 1;
  else { failed += 1; errors.push(result?.code || result?.error || 'unknown'); }
}

process.stdout.write(JSON.stringify({ ok, failed, errors: errors.slice(0, 5) }));
