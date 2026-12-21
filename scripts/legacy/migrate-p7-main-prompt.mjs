#!/usr/bin/env node
/**
 * @file scripts/migrate-p7-main-prompt.mjs
 * @role P7-R5 迁移：把当前角色的主循环布局/正文切到最新版式（R2 瘦身 + R5 框架/工具格式）。
 * @usage node scripts/migrate-p7-main-prompt.mjs                 # dry-run（默认）
 *        node scripts/migrate-p7-main-prompt.mjs --apply         # 备份后写入
 *        node scripts/migrate-p7-main-prompt.mjs --character=char-xxx --apply
 * @note 先备份到工作区 _work/p7-backup-<时间戳>/；不做 dry-run 之外的手工改文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_LAYOUTS, DEFAULT_MODULE_BODIES, PROMPT_SEGMENTS,
  saveSegment, reorderSegments,
} from './prompt-modules-v38.mjs';
import { resetPresetPlatform } from '../../src/preset-overrides.js';
import { characterDir, readCurrentCharacter } from '../../src/character-persona.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.resolve(ROOT, '..');
const PRESET_ID = 'genzai-main';

/** 这些主循环段要写入最新正文；其余段（时间/令牌/指针）保持出厂或现有覆盖。 */
export const REWRITE_IDS = Object.freeze([
  'main-head', 'main-framework', 'main-tools', 'main-pointer', 'main-tick-head', 'main-status',
  'main-bootstrap-steps', 'main-tick-steps', 'main-expression', 'main-boundary',
]);

/** 迁移时一并把标题/引导词标准化；主循环工具的 guide 目前是空的。 */
export const NEW_MAIN_META = Object.freeze({
  'main-head': { title: '主循环身份' },
  'main-framework': { title: '项目框架', guide: '项目地图；概念不确定先看这里。' },
  'main-pointer': { title: '思维循环' },
  'main-tools': {
    title: '主循环工具速查',
    guide: '先按中文名找工具；拿不准先 list/status/read 再写；不凭记忆编参数；失败先看 code/hint。',
  },
  'main-tick-head': { title: '醒来原因' },
  'main-status': { title: '状态' },
  'main-bootstrap-steps': { title: '第一次启动' },
  'main-tick-steps': { title: '这次醒来怎么做' },
  'main-expression': { title: '内心与规划' },
  'main-boundary': { title: '安全与边界' },
});

function bodyOf(id) {
  const def = PROMPT_SEGMENTS.find((item) => item.id === id);
  if (!def) throw new Error(`注册表缺少段：${id}`);
  const body = def.defaultKey
    ? String(DEFAULT_MODULE_BODIES[def.defaultKey] ?? '')
    : String(def.factoryBody ?? '');
  if (!body) throw new Error(`段 ${id} 没有出厂正文`);
  return body;
}

export const NEW_MAIN_BODIES = Object.freeze(Object.fromEntries(
  REWRITE_IDS.map((id) => [id, bodyOf(id)]),
));

export function planMainPromptMigration(store = {}) {
  const current = Array.isArray(store?.layout?.main) ? store.layout.main : [];
  return {
    presetId: PRESET_ID,
    current,
    next: [...DEFAULT_LAYOUTS.main],
    bodies: { ...NEW_MAIN_BODIES },
    meta: { ...NEW_MAIN_META },
  };
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function backup(dir, backupRoot = path.join(WORKSPACE, '_work')) {
  const dest = path.join(backupRoot, `p7-backup-${stamp()}`);
  fs.mkdirSync(dest, { recursive: true });
  const files = ['prompt-modules.json', 'preset-overrides.json'];
  const copied = [];
  for (const name of files) {
    const src = path.join(dir, name);
    if (!fs.existsSync(src)) continue;
    fs.copyFileSync(src, path.join(dest, name));
    copied.push(name);
  }
  fs.writeFileSync(path.join(dest, 'MANIFEST.txt'), [
    `source: ${dir}`,
    `time: ${new Date().toISOString()}`,
    `files: ${copied.join(', ') || '(none)'}`,
    'restore: copy prompt-modules.json / preset-overrides.json back, then restart DSH',
  ].join('\n') + '\n', 'utf8');
  return { dest, copied };
}

export function applyMainPromptMigration(dir, { backupRoot } = {}) {
  const backupInfo = backup(dir, backupRoot);
  const results = [];
  for (const [id, body] of Object.entries(NEW_MAIN_BODIES)) {
    const saved = saveSegment(dir, { platform: 'main', id, body, ...(NEW_MAIN_META[id] || {}) });
    if (!saved.ok) throw new Error(`写入 ${id} 失败：${saved.code || ''} ${saved.error || ''}`.trim());
    results.push(id);
  }
  const reordered = reorderSegments(dir, { platform: 'main', ids: [...DEFAULT_LAYOUTS.main] });
  if (!reordered.ok) throw new Error(`重排 main 布局失败：${reordered.code || ''} ${reordered.error || ''}`.trim());
  const preset = resetPresetPlatform(dir, { presetId: PRESET_ID });
  if (!preset.ok) throw new Error(`移除 ${PRESET_ID} 预设覆盖失败：${preset.code || ''} ${preset.error || ''}`.trim());
  return { ok: true, backup: backupInfo.dest, copied: backupInfo.copied, written: results, presetReset: preset.removed === true };
}

function arg(name) {
  const hit = process.argv.find((item) => item === `--${name}` || item.startsWith(`--${name}=`));
  if (!hit) return '';
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : 'yes';
}

function main() {
  const apply = arg('apply') !== '';
  const current = readCurrentCharacter();
  const id = String(arg('character') || current?.id || '').trim();
  if (!id) {
    console.error('找不到当前角色；请传 --character=<id>');
    process.exitCode = 1;
    return;
  }
  const dir = characterDir(id);
  if (!fs.existsSync(dir)) {
    console.error(`角色目录不存在：${dir}`);
    process.exitCode = 1;
    return;
  }
  const storePath = path.join(dir, 'prompt-modules.json');
  let store = {};
  try { store = JSON.parse(fs.readFileSync(storePath, 'utf8')); } catch {}
  const plan = planMainPromptMigration(store);
  console.log(`角色：${id}`);
  console.log(`目录：${dir}`);
  console.log(`当前 main 布局：${plan.current.join(', ') || '(空)'}`);
  console.log(`目标 main 布局：${plan.next.join(', ')}`);
  console.log(`将写入正文：${Object.keys(plan.bodies).join(', ')}`);
  console.log(`将移除预设覆盖：${PRESET_ID}`);
  if (!apply) {
    console.log('\n[dry-run] 未写任何文件。确认后加 --apply。');
    return;
  }
  const result = applyMainPromptMigration(dir);
  console.log(`\n✅ 已备份到：${result.backup}`);
  console.log(`   备份文件：${result.copied.join(', ') || '(none)'}`);
  console.log(`   写入段：${result.written.join(', ')}`);
  console.log(`   预设覆盖已移除：${result.presetReset ? '是' : '否（本来没有）'}`);
  console.log('   接下来：完全重启 DSH，再目视注入卡/最终预览。');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
