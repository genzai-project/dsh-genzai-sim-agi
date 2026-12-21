#!/usr/bin/env node
/**
 * P13-R2：把三个群工具的用法补进 QQ 工具速查（只加一行，幂等）。
 *
 * 用法：
 *   node scripts/migrate-p13-qq-tools.mjs            # 预览
 *   node scripts/migrate-p13-qq-tools.mjs --apply    # 写前备份到 _work/p13-backup-<时间戳>/
 *   node scripts/migrate-p13-qq-tools.mjs --check    # 有改动 exit 1
 *   node scripts/migrate-p13-qq-tools.mjs --characters-dir <dir>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const TOOLS_ANCHOR = 'qq_get_forward_msg：';
export const TOOLS_LINE = '  qq_get_group_members / qq_get_group_history / qq_list_groups：查群成员/群历史/群列表；key + token，成员和历史要 groupId；只在白名单群可用；历史可能不支持。';

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/** 在 qq-tools 正文里插入一行；已经有就不动。 */
export function migrateStore(store) {
  if (!isPlainObject(store)) return { changed: false };
  const targets = [];
  const direct = store.segments?.['qq-tools']?.body;
  if (typeof direct === 'string') targets.push(store.segments['qq-tools']);
  const legacy = store.platforms?.qq?.modules?.['qq-tools']?.body;
  if (typeof legacy === 'string') targets.push(store.platforms.qq.modules['qq-tools']);
  const byPlatform = store.segments?.['qq-tools']?.byPlatform?.qq?.body;
  if (typeof byPlatform === 'string') targets.push(store.segments['qq-tools'].byPlatform.qq);

  let changed = false;
  for (const target of targets) {
    let body = String(target.body ?? '');
    if (!body.includes('qq_get_group_members')) {
      const lines = body.split('\n');
      const index = lines.findIndex((line) => line.includes(TOOLS_ANCHOR));
      if (index < 0) continue; // 找不到锚点就跳过，不猜位置
      lines.splice(index + 1, 0, TOOLS_LINE);
      body = lines.join('\n');
      changed = true;
    }
    target.body = body;
  }
  return { changed };
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

export function migrateFile(file, { apply = false, backupDir = '' } = {}) {
  let store;
  try { store = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { return { ok: false, code: 'PROMPT_JSON', error: `${file} 不是合法 JSON：${String(error?.message ?? error).slice(0, 120)}` }; }
  const { changed } = migrateStore(store);
  if (!changed) return { ok: true, changed: false, file, backup: '' };
  if (!apply) return { ok: true, changed: true, file, backup: '' };
  let backup = '';
  if (backupDir) {
    const rel = path.relative(path.join(os.homedir(), '.dsh', 'surfcore', 'characters'), file);
    const target = path.join(backupDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
    backup = target;
  }
  writeJsonAtomic(file, store);
  return { ok: true, changed: true, file, backup };
}

function runCli() {
  const args = process.argv.slice(2);
  const has = (flag) => args.includes(flag);
  const valueOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? String(args[i + 1] ?? '') : '';
  };
  if (has('--help') || has('-h')) {
    console.log('用法：node scripts/migrate-p13-qq-tools.mjs [--apply|--check] [--characters-dir <dir>]');
    return 0;
  }
  const apply = has('--apply');
  const check = has('--check');
  const root = valueOf('--characters-dir') || path.join(os.homedir(), '.dsh', 'surfcore', 'characters');
  let files = [];
  try {
    files = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(root, e.name, 'prompt-modules.json'))
      .filter((file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('qq-tools'));
  } catch { files = []; }
  if (!files.length) { console.log(`没有找到含 qq-tools 的角色配置：${root}`); return check ? 1 : 0; }
  const backupDir = apply ? path.join('..', '_work', `p13-backup-${stamp()}`) : '';
  let pending = 0;
  for (const file of files) {
    const result = migrateFile(file, { apply, backupDir });
    if (!result.ok) { console.error(`❌ ${result.error}`); return 1; }
    if (!result.changed) { console.log(`— 无改动：${file}`); continue; }
    pending += 1;
    if (apply) console.log(`✅ 已补群工具速查：${file}${result.backup ? `\n   备份：${result.backup}` : ''}`);
    else console.log(`⚠️ 待补：${file}`);
  }
  if (check) return pending && !apply ? 1 : 0;
  if (!apply && pending) console.log(`\n共 ${pending} 个角色待补；确认后加 --apply。`);
  return 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) process.exit(runCli());
