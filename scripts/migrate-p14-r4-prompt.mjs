#!/usr/bin/env node
/**
 * P14-R4：提示层落地——四板块必读清单 + QQ 语言模式段 + 两处旧说法。
 *
 *   node scripts/migrate-p14-r4-prompt.mjs            # 预览
 *   node scripts/migrate-p14-r4-prompt.mjs --apply    # 写前备份到 _work/p14-r4-backup-<时间戳>/
 *   node scripts/migrate-p14-r4-prompt.mjs --file <prompt-modules.json> [--apply]
 *
 * 只改“逐字等于旧出厂文案”的正文；自定义正文不动。布局只补缺失，不重排；空布局不补。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LAYOUT_SPECS = {
  main: [{ after: 'main-token', id: 'main-checklist' }],
  qq: [
    { after: 'qq-token', id: 'qq-checklist' },
    { after: 'qq-checklist', id: 'qq-language-mode' },
  ],
  bili: [{ after: 'bili-self', id: 'bili-checklist' }],
  work: [{ after: 'work-head', id: 'work-checklist' }],
};

const BODY_REPLACEMENTS = [
  {
    id: 'main-expression',
    old: '【内心与规划】只写第一人称内心，不对主人喊话；需要主人知道写心念/规划/命令；每个事件至少更新一项内心/规划，不重复读。',
    new: '【内心与规划】只写第一人称内心，不对主人喊话；需要主人知道写心念/规划/命令；每个事件至少更新两项内心/规划，不重复读。',
  },
  {
    id: 'main-bootstrap-steps',
    old: '2) 读完后更新一次内心/规划（可以只改一个情绪/趋势/规划）。',
    new: '2) 读完后至少动两项内心/规划（最久没动的优先）。',
  },
  {
    id: 'main-framework',
    old: '每个事件至少更新一项内心/规划。',
    new: '每个事件至少更新两项内心/规划。',
  },
  {
    id: 'qq-expression',
    old: '\n- 语言模式用 home_language_mode 读。',
    new: '',
  },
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

function insertLayout(layout, specs) {
  if (!Array.isArray(layout) || !layout.length) return { layout, changed: false };
  let next = [...layout];
  let changed = false;
  for (const spec of specs) {
    if (next.includes(spec.id)) continue;
    const anchor = next.indexOf(spec.after);
    next.splice(anchor >= 0 ? anchor + 1 : next.length, 0, spec.id);
    changed = true;
  }
  return { layout: next, changed };
}

export function migrateStore(store) {
  if (!isPlainObject(store)) return { changed: false, bodies: 0, layouts: 0 };
  let bodies = 0;
  let layouts = 0;
  const targets = [];
  for (const item of BODY_REPLACEMENTS) {
    const seg = store.segments?.[item.id];
    if (isPlainObject(seg)) {
      if (typeof seg.body === 'string') targets.push({ item, holder: seg });
      if (isPlainObject(seg.byPlatform)) {
        for (const variant of Object.values(seg.byPlatform)) {
          if (isPlainObject(variant) && typeof variant.body === 'string') targets.push({ item, holder: variant });
        }
      }
    }
    const legacy = store.platforms?.main?.modules?.[item.id] || store.platforms?.qq?.modules?.[item.id];
    if (isPlainObject(legacy) && typeof legacy.body === 'string') targets.push({ item, holder: legacy });
  }
  for (const { item, holder } of targets) {
    if (!holder.body.includes(item.old)) continue;
    holder.body = holder.body.split(item.old).join(item.new);
    bodies += 1;
  }

  if (isPlainObject(store.layout)) {
    for (const [platform, specs] of Object.entries(LAYOUT_SPECS)) {
      const result = insertLayout(store.layout[platform], specs);
      if (result.changed) {
        store.layout[platform] = result.layout;
        layouts += 1;
      }
    }
  }
  const changed = bodies > 0 || layouts > 0;
  if (changed || Number(store.registryVersion) < 19) store.registryVersion = 19;
  return { changed, bodies, layouts };
}

export function migrateFile(file, { apply = false, backupDir = '' } = {}) {
  const raw = fs.readFileSync(file, 'utf8');
  let store;
  try { store = JSON.parse(raw); } catch (error) {
    return { ok: false, code: 'PROMPT_JSON', error: `${file} 不是合法 JSON：${String(error?.message ?? error).slice(0, 120)}` };
  }
  const result = migrateStore(store);
  if (!result.changed && Number(store.registryVersion) >= 19) {
    return { ok: true, ...result, file, backup: '' };
  }
  if (!apply) return { ok: true, ...result, file, backup: '' };
  let backup = '';
  if (backupDir) {
    const rel = path.relative(path.join(os.homedir(), '.dsh', 'surfcore', 'characters'), file);
    const target = path.join(backupDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
    backup = target;
  }
  writeJsonAtomic(file, store);
  return { ok: true, ...result, file, backup };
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
  const backupDir = apply ? path.join('..', '_work', `p14-r4-backup-${stamp()}`) : '';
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
    console.log(`${apply ? '✅ 已迁移' : '预览（加 --apply 才写）'}：${file}（正文 ${result.bodies} 处 / 布局 ${result.layouts} 个）${result.backup ? `\n   备份：${result.backup}` : ''}`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  process.exit(main());
}
