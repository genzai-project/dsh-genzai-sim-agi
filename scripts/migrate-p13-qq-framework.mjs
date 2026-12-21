#!/usr/bin/env node
/**
 * P13：把 QQ 框架里两处自相矛盾的文案换成统一说法。
 *
 * 为什么要脚本：正文是**角色数据**（~/.dsh/surfcore/characters/<角色>/prompt-modules.json），
 * 不在仓库里；只改工厂默认值救不了已经在用的角色。
 *
 * 用法：
 *   node scripts/migrate-p13-qq-framework.mjs            # 预览（默认，不写）
 *   node scripts/migrate-p13-qq-framework.mjs --apply    # 写前备份到 _work/p13-backup-<时间戳>/
 *   node scripts/migrate-p13-qq-framework.mjs --check    # 只检查：有改动 exit 1
 *   node scripts/migrate-p13-qq-framework.mjs --characters-dir <dir>
 *
 * 幂等：已经是新文案就 0 改动；只动 qq-framework 的 body，不碰布局/其他段。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const P13_REPLACEMENTS = Object.freeze([
  {
    old: 'B站 只走 bili_cli',
    new: 'B站由 B站子系统经 bili_cli 执行，QQ 不碰',
  },
  {
    old: '心念=内心流水，醒着尽量一分钟一条，没想好的先置顶；QQ 只能读，改走 request。',
    new: '心念=内心流水（主循环醒着尽量一分钟一条，没想好的先置顶）；QQ 只读、不能写，有想说的走 request。',
  },
]);

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/** 原子写 JSON（不引插件 store，避免脚本依赖宿主模块）。 */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 对一份 store 做替换；返回 {changed, hits}（hits 是每个替换命中次数）。 */
export function migrateStore(store) {
  const hits = P13_REPLACEMENTS.map(() => 0);
  if (!isPlainObject(store)) return { changed: false, hits };
  const targets = [];
  const direct = store.segments?.['qq-framework']?.body;
  if (typeof direct === 'string') targets.push(store.segments['qq-framework']);
  const legacy = store.platforms?.qq?.modules?.['qq-framework']?.body;
  if (typeof legacy === 'string') targets.push(store.platforms.qq.modules['qq-framework']);
  const byPlatform = store.segments?.['qq-framework']?.byPlatform?.qq?.body;
  if (typeof byPlatform === 'string') targets.push(store.segments['qq-framework'].byPlatform.qq);

  for (const target of targets) {
    let body = String(target.body ?? '');
    P13_REPLACEMENTS.forEach((item, index) => {
      if (!body.includes(item.old)) return;
      hits[index] += body.split(item.old).length - 1;
      body = body.split(item.old).join(item.new);
    });
    target.body = body;
  }
  return { changed: hits.some((n) => n > 0), hits };
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

/** 迁移单个 prompt-modules.json。 */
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

function charactersDirDefault() {
  return path.join(os.homedir(), '.dsh', 'surfcore', 'characters');
}

function listCharacterFiles(root) {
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

function runCli() {
  const args = process.argv.slice(2);
  const has = (flag) => args.includes(flag);
  const valueOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? String(args[i + 1] ?? '') : '';
  };
  if (has('--help') || has('-h')) {
    console.log('用法：node scripts/migrate-p13-qq-framework.mjs [--apply|--check] [--characters-dir <dir>]');
    return 0;
  }
  const apply = has('--apply');
  const check = has('--check');
  const root = valueOf('--characters-dir') || charactersDirDefault();
  const files = listCharacterFiles(root);
  if (!files.length) {
    console.log(`没有找到角色 prompt-modules.json：${root}`);
    return check ? 1 : 0;
  }
  const backupDir = apply ? path.join('..', '_work', `p13-backup-${stamp()}`) : '';
  let pending = 0;
  let applied = 0;
  for (const file of files) {
    const result = migrateFile(file, { apply, backupDir });
    if (!result.ok) { console.error(`❌ ${result.error}`); return 1; }
    if (!result.changed) { console.log(`— 无改动：${file}`); continue; }
    pending += 1;
    const hitText = P13_REPLACEMENTS.map((item, i) => `${item.old.slice(0, 18)}…×${result.hits[i]}`).join('；');
    if (apply) {
      applied += 1;
      console.log(`✅ 已迁移：${file}（${hitText}）${result.backup ? `\n   备份：${result.backup}` : ''}`);
    } else {
      console.log(`⚠️ 待迁移：${file}（${hitText}）`);
    }
  }
  if (check) return pending && !apply ? 1 : 0;
  if (!apply && pending) console.log(`\n共 ${pending} 个角色待迁移；确认后加 --apply。`);
  if (apply) console.log(`\n共 ${applied} 个角色已迁移。重启桥接后下一次唤醒生效。`);
  return 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) process.exit(runCli());
