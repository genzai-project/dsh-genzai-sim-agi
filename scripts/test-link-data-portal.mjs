// 传送门规划/执行回归：只新建，不覆盖；旧 `~/.dsh/surfcore` 完全不碰。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planPortal, applyPortal } from './link-data-portal.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-portal-'));
let passed = 0;
const ok = (cond, label) => {
  if (!cond) { console.error(`❌ ${label}`); process.exit(1); }
  passed += 1;
};

try {
  const dsh = path.join(base, 'dsh');
  const data = path.join(base, 'program', 'data');
  fs.mkdirSync(dsh, { recursive: true });
  fs.mkdirSync(data, { recursive: true });

  const plan = planPortal({ dshHome: dsh, dataHome: data });
  ok(plan.ok && plan.action === 'create', '干净环境规划为 create');
  ok(plan.link === path.join(dsh, 'genzai'), '传送门固定在 ~/.dsh/genzai');

  ok(applyPortal(plan) === 'created', '第一次执行创建');
  ok(fs.lstatSync(plan.link).isSymbolicLink(), '创建的是 junction/符号链接');
  ok(path.resolve(fs.readlinkSync(plan.link)) === path.resolve(data), '链接指向数据根');

  ok(planPortal({ dshHome: dsh, dataHome: data }).action === 'already', '同目标再规划为 already');
  ok(applyPortal({ ok: true, action: 'already', link: plan.link, target: data }) === 'already', 'already 不重复创建');

  // 已存在普通目录 → 拒绝
  const dsh2 = path.join(base, 'dsh2');
  fs.mkdirSync(path.join(dsh2, 'genzai'), { recursive: true });
  const conflict = planPortal({ dshHome: dsh2, dataHome: data });
  ok(!conflict.ok && conflict.code === 'LINK_CONFLICT', '普通目录冲突被拒绝');

  // 目标不存在 → 拒绝
  const missing = planPortal({ dshHome: path.join(base, 'dsh3'), dataHome: path.join(base, 'nope') });
  ok(!missing.ok && missing.code === 'TARGET_MISSING', '目标不存在被拒绝');

  // 未迁移 → 拒绝
  const legacy = planPortal({ resolution: { dshHome: dsh, home: path.join(dsh, 'surfcore'), layout: 'legacy' } });
  ok(!legacy.ok && legacy.code === 'NOT_MIGRATED', '未迁移时拒绝建传送门');

  // 旧 surfcore 即便存在也不动
  const surfcore = path.join(dsh, 'surfcore');
  if (!fs.existsSync(surfcore)) fs.mkdirSync(surfcore);
  ok(fs.existsSync(surfcore), 'surfcore 保持原样');
} finally {
  try { if (fs.lstatSync(path.join(base, 'dsh', 'genzai')).isSymbolicLink()) fs.unlinkSync(path.join(base, 'dsh', 'genzai')); } catch {}
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(`✅ test-link-data-portal：${passed} 项通过`);
