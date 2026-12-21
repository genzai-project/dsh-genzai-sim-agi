#!/usr/bin/env node
/**
 * P14-R2：把当前角色 `main-tools` 里的 home_subsystem 用法补上 handoff。
 *
 *   node scripts/migrate-p14-r2-main-tools.mjs            # 只预览
 *   node scripts/migrate-p14-r2-main-tools.mjs --apply    # 写前备份到 _work/p14-r2-backup-<时间戳>/
 *   node scripts/migrate-p14-r2-main-tools.mjs --file <prompt-modules.json> [--apply]
 *
 * 只替换完全匹配的旧句子；自定义正文/其它段不动；重复执行不再改。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OLD = '- 子系统：home_subsystem，四子系统的开关/等待/心跳/启停/请求；用法 status / wait（≤600000ms）/ set-heartbeat 60～1800 秒 / start/stop / list-requests / resolve-request；wait 是常驻，不烧 token。';
const NEW = '- 子系统：home_subsystem，四子系统的开关/等待/心跳/启停/请求/交接；用法 status / wait（≤600000ms）/ set-heartbeat 60～1800 秒 / start/stop / list-requests / resolve-request / handoff（写交接并换新会话）；wait 是常驻，不烧 token。';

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
  const direct = store.segments?.['main-tools'];
  if (isPlainObject(direct)) {
    if (typeof direct.body === 'string') targets.push(direct);
    const byMain = direct.byPlatform?.main;
    if (isPlainObject(byMain) && typeof byMain.body === 'string') targets.push(byMain);
  }
  const legacy = store.platforms?.main?.modules?.['main-tools'];
  if (isPlainObject(legacy) && typeof legacy.body === 'string') targets.push(legacy);

  let hits = 0;
  for (const target of targets) {
    const body = String(target.body ?? '');
    if (!body.includes(OLD)) continue;
    hits += body.split(OLD).length - 1;
    target.body = body.split(OLD).join(NEW);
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
  const backupDir = apply ? path.join('..', '_work', `p14-r2-backup-${stamp()}`) : '';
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
