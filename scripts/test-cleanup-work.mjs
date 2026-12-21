// _work 清理：保留清单生效、预演不动、apply 进回收站、purge 只认回收站。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planCleanup, applyCleanup, purgeTrash } from './cleanup-work.mjs';

let passed = 0;
const ok = (cond, label) => {
  if (!cond) { console.error(`❌ ${label}`); process.exit(1); }
  passed += 1;
};

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-cleanup-work-'));
const work = path.join(base, '_work');
const trash = path.join(work, '_trash-2026-11-28');
const mk = (rel, text = 'x') => {
  const full = path.join(work, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
};

try {
  for (const keep of ['README.md', 'archive-2026-11-25/a.md', 'archive-2026-11-28/b.md', 'P33/r1.md', 'P34/r1.md', 'P35/baseline.md', 'P32-diag/x.md', 'dsh-ui/1.png']) mk(keep);
  mk('tools/check-links.mjs');
  mk('tools/old.mjs');
  mk('whale_girl/src/big.js', 'x'.repeat(2048));
  mk('prev-session.jsonl', 'x'.repeat(1024));
  mk('P28/old.md');
  fs.mkdirSync(path.join(work, '_trash-old'), { recursive: true });

  const plan = planCleanup(work);
  ok(plan.keep.some((i) => i.rel === 'tools/check-links.mjs'), 'tools 只保留 check-links');
  ok(plan.move.some((i) => i.rel === 'whale_girl'), '旧应用进待回收');
  ok(plan.move.some((i) => i.rel === 'tools/old.mjs'), 'tools 其他脚本进待回收');
  ok(!plan.move.some((i) => i.rel.startsWith('_trash-')), '回收站本身跳过');
  ok(plan.totals.moveFiles >= 4, '统计待回收文件数');
  ok(fs.existsSync(path.join(work, 'whale_girl', 'src', 'big.js')), '预演不移动');

  const result = applyCleanup(plan, trash);
  ok(result.errors.length === 0, '移动无错误');
  ok(!fs.existsSync(path.join(work, 'whale_girl')), '旧应用已离开 _work');
  ok(fs.existsSync(path.join(trash, 'whale_girl', 'src', 'big.js')), '回收站保留原结构');
  ok(fs.existsSync(path.join(work, 'P33', 'r1.md')), 'P33 仍在');
  ok(fs.existsSync(path.join(work, 'tools', 'check-links.mjs')), 'check-links 仍在');

  // 非 _work 目录拒绝
  let refused = false;
  try { planCleanup(base); } catch { refused = true; }
  ok(refused, '非 _work 目录被拒绝');

  purgeTrash(trash);
  ok(!fs.existsSync(trash), 'purge 清空回收站');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(`✅ test-cleanup-work：${passed} 项通过`);
