#!/usr/bin/env node
/**
 * P14-R3：把工作 `work-writeback` 的“结束”那句改成强契约（done 必须 result.summary）。
 *
 *   node scripts/migrate-p14-r3-work-writeback.mjs            # 预览
 *   node scripts/migrate-p14-r3-work-writeback.mjs --apply    # 写前备份到 _work/p14-r3-backup-<时间戳>/
 *   node scripts/migrate-p14-r3-work-writeback.mjs --file <prompt-modules.json> [--apply]
 *
 * 只替换完全匹配的旧句；自定义正文不动；重复执行不再改。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NEW = '- 结束：done 必须 result.summary+artifacts（空着拒）；failed 必须 result.error；失败不重开。';
// 第一版 R3 迁移写过的长句，也收敛到同一句（避免再跑一次又把字数顶上去）。
const PAIRS = [
  { old: '- 结束：done 带 summary/artifacts；failed 带 error；不要自己改成 main_approved/owner_approved。', new: NEW },
  { old: '- 结束：done 必须带 result.summary + artifacts（空着会被拒）；failed 必须带 result.error；不要自己改成 main_approved/owner_approved；失败不要自己重开新单。', new: NEW },
];

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

export function migrateStore(store) {
  if (!isPlainObject(store)) return { changed: false, hits: 0 };
  const targets = [];
  const direct = store.segments?.['work-writeback'];
  if (isPlainObject(direct)) {
    if (typeof direct.body === 'string') targets.push(direct);
    const byWork = direct.byPlatform?.work;
    if (isPlainObject(byWork) && typeof byWork.body === 'string') targets.push(byWork);
  }
  const legacy = store.platforms?.work?.modules?.['work-writeback'];
  if (isPlainObject(legacy) && typeof legacy.body === 'string') targets.push(legacy);

  let hits = 0;
  for (const target of targets) {
    let body = String(target.body ?? '');
    for (const pair of PAIRS) {
      if (!body.includes(pair.old)) continue;
      hits += body.split(pair.old).length - 1;
      body = body.split(pair.old).join(pair.new);
    }
    target.body = body;
  }
  return { changed: hits > 0, hits };
}

export function migrateFile(file, { apply = false, backupDir = '' } = {}) {
  const raw = fs.readFileSync(file, 'utf8');
  let store;
  try { store = JSON.parse(raw); } catch (error) {
    return { ok: false, code: 'PROMPT_JSON', error: `${file} 不是合法 JSON：${String(error?.message ?? error).slice(0, 120)}` };
  }
  const { changed, hits } = migrateStore(store);
  if (!changed) return { ok: true, changed: false, hits, file, backup: '' };
  if (!apply) return { ok: true, changed: true, hits, file, backup: '' };
  let backup = '';
  if (backupDir) {
    const rel = path.relative(path.join(os.homedir(), '.dsh', 'surfcore', 'characters'), file);
    const target = path.join(backupDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
    backup = target;
  }
  writeJsonAtomic(file, store);
  return { ok: true, changed: true, hits, file, backup };
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function characterFiles(root) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
  catch { return out; }
  for (const name of names) {
    const file = path.join(root, name, 'prompt-modules.json');
    if (fs.existsSync(file)) out.push(file);
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const fileIdx = args.indexOf('--file');
  const explicit = fileIdx >= 0 ? args[fileIdx + 1] : '';
  const root = path.join(os.homedir(), '.dsh', 'surfcore', 'characters');
  const files = explicit ? [path.resolve(explicit)] : characterFiles(root);
  if (!files.length) {
    console.log('没有找到 prompt-modules.json');
    return 0;
  }
  const backupDir = apply ? path.join('..', '_work', `p14-r3-backup-${stamp()}`) : '';
  let failed = 0;
  for (const file of files) {
    const result = migrateFile(file, { apply, backupDir });
    if (result.ok === false) {
      failed += 1;
      console.error(`✗ ${file}：${result.error}`);
      continue;
    }
    if (!result.changed) {
      console.log(`= 无需改：${file}`);
      continue;
    }
    console.log(`${apply ? '✅ 已迁移' : '预览（加 --apply 才写）'}：${file}（命中 ${result.hits} 处）${result.backup ? `\n   备份：${result.backup}` : ''}`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  process.exit(main());
}
