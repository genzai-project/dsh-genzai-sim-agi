#!/usr/bin/env node
/**
 * @file scripts/link-data-portal.mjs
 * @role 建 `~/.dsh/genzai` 传送门（junction → 数据根）；默认只预演。
 * @exports planPortal, applyPortal
 * @note 只新建/复用；不覆盖普通目录，不改 `~/.dsh/surfcore`（历史传送门保留只读兼容）。
 * @ai 改这个文件前：① 目标必须是已迁移的 data 根；② 已存在同目标 junction 只报 already；
 *     ③ 别在这里递归建数据目录，也别碰 `data/` 里的内容。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDataHome, maskDataHome } from '../src/data-home.js';

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const isLink = (p) => {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
};

/**
 * 规划传送门动作。
 * @param {{dshHome?:string, dataHome?:string, resolution?:object}} [opts]
 * @returns {{ok:boolean, action:'create'|'already'|'blocked', link:string, target:string,
 *            code?:string, reason?:string}}
 */
export function planPortal({ dshHome = '', dataHome = '', resolution = null } = {}) {
  const r = resolution ?? resolveDataHome();
  const dsh = path.resolve(dshHome || r.dshHome);
  const target = path.resolve(dataHome || r.home);
  const link = path.join(dsh, 'genzai');
  const base = { ok: true, action: 'create', link, target };

  if (!dshHome && !dataHome && r.layout !== 'data') {
    return { ...base, ok: false, action: 'blocked', code: 'NOT_MIGRATED', reason: '数据还没迁到 data/：先跑 migrate-data-home，再建传送门' };
  }
  if (!fs.existsSync(target)) {
    return { ...base, ok: false, action: 'blocked', code: 'TARGET_MISSING', reason: '数据根不存在' };
  }
  if (fs.existsSync(link) || isLink(link)) {
    if (isLink(link)) {
      let real = '';
      try { real = fs.readlinkSync(link); } catch {}
      const abs = path.isAbsolute(real) ? real : path.resolve(dsh, real);
      if (samePath(abs, target)) return { ...base, action: 'already' };
      return { ...base, ok: false, action: 'blocked', code: 'LINK_CONFLICT', reason: `已存在且指向别处：${maskDataHome(abs)}` };
    }
    return { ...base, ok: false, action: 'blocked', code: 'LINK_CONFLICT', reason: '已存在且不是 junction' };
  }
  return base;
}

/** 执行 plan（只创建；不删除、不覆盖）。 */
export function applyPortal(plan) {
  if (!plan?.ok) throw new Error(plan?.reason || 'planPortal 未通过');
  if (plan.action === 'already') return 'already';
  if (plan.action !== 'create') throw new Error(`未知动作：${plan.action}`);
  fs.mkdirSync(path.dirname(plan.link), { recursive: true });
  fs.symlinkSync(plan.target, plan.link, 'junction');
  return 'created';
}

function main() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const plan = planPortal();
  const show = (p) => maskDataHome(String(p ?? ''));
  console.log(`传送门：${show(plan.link)}`);
  console.log(`目标：  ${show(plan.target)}`);
  console.log(`动作：  ${plan.action}${plan.ok ? '' : `（${plan.code}: ${plan.reason}）`}`);
  if (!plan.ok) process.exit(1);
  if (!apply) {
    console.log('预演模式：没有改动。确认后加 --apply 执行。');
    return;
  }
  console.log(`结果：${applyPortal(plan)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { main(); } catch (error) {
    console.error(`❌ ${error?.message ?? error}`);
    process.exit(1);
  }
}
