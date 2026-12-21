#!/usr/bin/env node
/**
 * @file scripts/migrate-p11-work-prompt.mjs
 * @role P11-R3 迁移：把当前角色的工作布局/正文切到 16 段定稿（registry 18）。
 * @usage node scripts/migrate-p11-work-prompt.mjs                 # dry-run（默认）
 *        node scripts/migrate-p11-work-prompt.mjs --apply         # 备份后写入
 *        node scripts/migrate-p11-work-prompt.mjs --character=char-xxx --apply
 * @note 先备份到工作区 _work/p11-backup-<时间戳>/；不改其它板块、不删用户覆盖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION,
  saveSegment, reorderSegments,
} from './prompt-modules-v38.mjs';
import { resetPresetPlatform } from '../../src/preset-overrides.js';
import { characterDir, readCurrentCharacter } from '../../src/character-persona.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.resolve(ROOT, '..');
const PRESET_IDS = Object.freeze(['genzai-work', 'genzai-work-safe', 'genzai-work-danger']);

/** 这 7 段写定稿正文；work-head 保留用户覆盖，不在此列。 */
export const REWRITE_IDS = Object.freeze([
  'work-framework', 'work-token', 'work-task', 'work-plan',
  'work-dirs', 'work-writeback', 'work-boundary',
]);

function defOf(id) {
  const def = PROMPT_SEGMENTS.find((item) => item.id === id);
  if (!def) throw new Error(`注册表缺少段：${id}`);
  return def;
}

export const NEW_BODIES = Object.freeze(Object.fromEntries(
  REWRITE_IDS.map((id) => [id, String(defOf(id).factoryBody ?? '')]),
));

export const NEW_META = Object.freeze(Object.fromEntries(
  REWRITE_IDS.map((id) => {
    const def = defOf(id);
    return [id, { title: def.title, guide: def.guide || '' }];
  }),
));

const REGISTRY_IDS = new Set(PROMPT_SEGMENTS.map((item) => item.id));

/**
 * 计算目标：工作 16 段全开；自定义段（不在注册表里的）保留在末尾；空布局不补。
 * @param {object} store 原始 prompt-modules.json（未归一）
 */
export function planWorkPromptMigration(store = {}, { presetOverrides = [] } = {}) {
  const current = Array.isArray(store?.layout?.work) ? store.layout.work : [];
  const empty = current.length === 0;
  const next = empty ? [] : [...DEFAULT_LAYOUTS.work];
  if (!empty) {
    for (const id of current) {
      if (next.includes(id)) continue;
      if (REGISTRY_IDS.has(id)) continue;
      next.push(id);
    }
  }
  const bodiesMatch = Object.entries(NEW_BODIES).every(([id, body]) => {
    const entry = store?.segments?.[id];
    if (!entry) return true;
    return String(entry.body ?? '').trim() === String(body ?? '').trim();
  });
  const presets = Array.isArray(presetOverrides) ? presetOverrides : [];
  const alreadyNew = !empty
    && Number(store?.registryVersion) >= REGISTRY_VERSION
    && current.length === next.length
    && current.every((id, index) => id === next[index])
    && bodiesMatch
    && presets.length === 0;
  return {
    empty,
    current,
    next,
    bodies: { ...NEW_BODIES },
    meta: { ...NEW_META },
    presetIds: [...PRESET_IDS],
    alreadyNew,
  };
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function backup(dir, backupRoot = path.join(WORKSPACE, '_work')) {
  const dest = path.join(backupRoot, `p11-backup-${stamp()}`);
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
    'restore: copy prompt-modules.json / preset-overrides.json back, then completely restart DSH',
  ].join('\n') + '\n', 'utf8');
  return { dest, copied };
}

export function applyWorkPromptMigration(dir, { backupRoot, plan } = {}) {
  const target = plan || (() => {
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(path.join(dir, 'prompt-modules.json'), 'utf8')); } catch {}
    return planWorkPromptMigration(raw);
  })();
  if (target.empty) {
    return { ok: true, skipped: 'empty-layout', backup: '', copied: [], written: [], presetReset: [] };
  }
  const backupInfo = backup(dir, backupRoot);
  const written = [];
  for (const [id, body] of Object.entries(target.bodies)) {
    const saved = saveSegment(dir, { platform: 'work', id, body, ...(target.meta[id] || {}) });
    if (!saved.ok) throw new Error(`写入 ${id} 失败：${saved.code || ''} ${saved.error || ''}`.trim());
    written.push(id);
  }
  const reordered = reorderSegments(dir, { platform: 'work', ids: target.next });
  if (!reordered.ok) throw new Error(`重排 work 布局失败：${reordered.code || ''} ${reordered.error || ''}`.trim());
  const presetReset = [];
  for (const presetId of target.presetIds) {
    const preset = resetPresetPlatform(dir, { presetId });
    if (!preset.ok) throw new Error(`移除 ${presetId} 预设覆盖失败：${preset.code || ''} ${preset.error || ''}`.trim());
    if (preset.removed === true) presetReset.push(presetId);
  }
  return {
    ok: true,
    backup: backupInfo.dest,
    copied: backupInfo.copied,
    written,
    presetReset,
  };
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
  let presetOverrides = {};
  try { presetOverrides = JSON.parse(fs.readFileSync(path.join(dir, 'preset-overrides.json'), 'utf8')); } catch {}
  const plan = planWorkPromptMigration(store, { presetOverrides: Object.keys(presetOverrides.presets ?? {}) });
  console.log(`角色：${id}`);
  console.log(`目录：${dir}`);
  console.log(`当前 work 布局（${plan.current.length}）：${plan.current.join(', ') || '(空)'}`);
  console.log(`目标 work 布局（${plan.next.length}）：${plan.next.join(', ') || '(空，跳过)'}`);
  console.log(`将写入正文：${Object.keys(plan.bodies).join(', ')}`);
  console.log(`将移除预设覆盖：${plan.presetIds.join(', ')}`);
  if (plan.empty) {
    console.log('\n空布局：按定稿规则不补段，跳过。');
    return;
  }
  if (plan.alreadyNew) {
    console.log('\n已经是 P11 新版布局；跳过（不备份、不写文件）。');
    return;
  }
  if (!apply) {
    console.log('\n[dry-run] 未写任何文件。确认后加 --apply。');
    return;
  }
  const result = applyWorkPromptMigration(dir, { plan });
  console.log(`\n✅ 已备份到：${result.backup}`);
  console.log(`   备份文件：${result.copied.join(', ') || '(none)'}`);
  console.log(`   写入段：${result.written.join(', ')}`);
  console.log(`   预设覆盖已移除：${result.presetReset.join(', ') || '否（本来没有）'}`);
  console.log('   接下来：完全重启 DSH，再目视工作注入卡/最终预览。');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
