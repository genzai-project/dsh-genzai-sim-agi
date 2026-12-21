// 记忆唯一写入服务：两个子进程并发写长时/关键/评论/短时，不丢数据；
// 幂等键重复不重复写；revision 递增。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureMemoryV2Dirs, readLongTerm, readLongTermIndex, readCriticalIndex, readShortTerm, readCriticalComments } from '../src/memory-v2.js';
import {
  appendLongMemory, appendKeyMemory, appendCommentMemory, appendShortMemory,
  readMemoryRevision, readWriteJournal, migrateMemory,
} from '../src/memory-write-service.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const child = path.join(here, 'fixtures', 'memory-write-child.mjs');

function runChild(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [child, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => { out += chunk; });
    proc.stderr.on('data', (chunk) => { err += chunk; });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) reject(new Error(`child exit ${code}: ${err.slice(-300)}`));
      else {
        try { resolve(JSON.parse(out)); } catch (error) { reject(new Error(`child output not JSON: ${out.slice(-200)} ${error.message}`)); }
      }
    });
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-write-'));
try {
  ensureMemoryV2Dirs(tmp);

  // 1) 两个进程并发写长时：60 + 60
  {
    const [a, b] = await Promise.all([
      runChild([tmp, 'long', '60', 'a']),
      runChild([tmp, 'long', '60', 'b']),
    ]);
    ok(a.ok === 60 && b.ok === 60, '两个进程各写 60 条长时都成功', JSON.stringify({ a, b }));
    const records = readLongTerm(tmp, { limit: 500 });
    ok(records.length === 120, `长时共 120 条（实际 ${records.length}）`);
    const index = readLongTermIndex(tmp);
    ok(index.entries.length === 120, `长时索引 120 条（实际 ${index.entries.length}）`);
    const ids = new Set(records.map((item) => item.id));
    ok(ids.size === 120, '长时 id 不重复');
    const rev = readMemoryRevision(tmp);
    ok(rev.rev >= 120, `revision 递增（实际 ${rev.rev}）`);
    ok(readWriteJournal(tmp).length >= 120, '幂等日志有记录');
  }

  // 2) 两个进程并发写关键 + 评论：各 20 关键，再各 40 评论
  {
    const key = appendKeyMemory(tmp, {
      category: 'highlights', title: '并发评论目标', summary: '目标', story: '目标正文',
    }, { source: 'main', idempotencyKey: 'target-key' });
    ok(key.ok === true && key.entry?.id, '关键目标写入');
    const [a, b] = await Promise.all([
      runChild([tmp, 'key', '20', 'ka']),
      runChild([tmp, 'key', '20', 'kb']),
    ]);
    ok(a.ok === 20 && b.ok === 20, '两个进程各写 20 条关键都成功');
    const keyIndex = readLongTermIndex(tmp); // 关键索引另有 readCriticalIndex；这里只验证长时未受影响
    ok(keyIndex.entries.length === 120, '写关键不污染长时索引');
    const criticalIndex = readCriticalIndex(tmp);
    ok(criticalIndex.entries.length === 41, `关键索引 41 条（实际 ${criticalIndex.entries.length}）`);
    const [ca, cb] = await Promise.all([
      runChild([tmp, 'comment', '40', 'ca', key.entry.id]),
      runChild([tmp, 'comment', '40', 'cb', key.entry.id]),
    ]);
    ok(ca.ok === 40 && cb.ok === 40, '两个进程各写 40 条评论都成功');
    const comments = readCriticalComments(tmp, key.entry.id);
    ok(comments.length === 80, `评论共 80 条（实际 ${comments.length}）`);
    const texts = new Set(comments.map((item) => item.text));
    ok(texts.size === 80, '评论不丢/不串');
  }

  // 3) 两个进程并发写短时：50 + 50
  {
    const [a, b] = await Promise.all([
      runChild([tmp, 'short', '50', 'sa']),
      runChild([tmp, 'short', '50', 'sb']),
    ]);
    ok(a.ok === 50 && b.ok === 50, '两个进程各写 50 条短时都成功');
    const short = readShortTerm(tmp, { hours: 24, maxEvents: 500, key: 'group:1' });
    ok(short.length === 100, `短时共 100 条（实际 ${short.length}）`);
  }

  // 4) 幂等：同一个 key 写两次只落一条
  {
    const before = readLongTerm(tmp, { limit: 500 }).length;
    const first = appendLongMemory(tmp, { title: '幂等', review: '只写一次' }, { source: 'work', idempotencyKey: 'same-key' });
    const second = appendLongMemory(tmp, { title: '幂等', review: '只写一次' }, { source: 'work', idempotencyKey: 'same-key' });
    const after = readLongTerm(tmp, { limit: 500 }).length;
    ok(first.ok === true && first.duplicate !== true, '第一次写入');
    ok(second.ok === true && second.duplicate === true, '第二次返回 duplicate');
    ok(after === before + 1, `只落一条（${before} -> ${after}）`);
  }

  // 5) 评论幂等
  {
    const keyId = appendKeyMemory(tmp, { category: 'highlights', title: '评论幂等', summary: 'x' }, { source: 'main' }).entry.id;
    const before = readCriticalComments(tmp, keyId).length;
    appendCommentMemory(tmp, { id: keyId, text: '同一句', author: '测试', authorType: 'model' }, { source: 'work', idempotencyKey: 'comment-same' });
    const second = appendCommentMemory(tmp, { id: keyId, text: '同一句', author: '测试', authorType: 'model' }, { source: 'work', idempotencyKey: 'comment-same' });
    const after = readCriticalComments(tmp, keyId).length;
    ok(second.duplicate === true && after === before + 1, '评论幂等只落一条');
  }

  // 6) 无显式幂等键时不去重（避免误判）
  {
    const before = readShortTerm(tmp, { hours: 24, maxEvents: 500, key: 'group:2' }).length;
    appendShortMemory(tmp, { key: 'group:2', kind: 'group', text: '没键 1' }, { source: 'qq' });
    appendShortMemory(tmp, { key: 'group:2', kind: 'group', text: '没键 1' }, { source: 'qq' });
    const after = readShortTerm(tmp, { hours: 24, maxEvents: 500, key: 'group:2' }).length;
    ok(after === before + 2, '无幂等键的短时不误去重');
  }
  // 7) migrateMemory 兼容旧的“传对象”调用，不能生成 [object Object] 目录
  {
    const dir = path.join(tmp, 'migrate-object');
    fs.mkdirSync(dir, { recursive: true });
    await migrateMemory({ characterDir: dir, memoryJson: path.join(dir, 'missing.json'), memoryFullJsonl: path.join(dir, 'missing.jsonl') });
    ok(fs.existsSync(path.join(dir, 'memory-v2', 'migration.json')), 'migrateMemory 对象参数落到真实角色目录');
    ok(!fs.existsSync(path.join(process.cwd(), '[object Object]')), '没有生成 [object Object] 目录');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-memory-write-lock 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-memory-write-lock 通过');
