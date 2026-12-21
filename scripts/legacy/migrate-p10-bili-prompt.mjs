#!/usr/bin/env node
/**
 * @file scripts/migrate-p10-bili-prompt.mjs
 * @role P10-R3 迁移：把当前角色的 B站 布局/正文切到 36 段新布局（registry 17）。
 * @usage node scripts/migrate-p10-bili-prompt.mjs                 # dry-run（默认）
 *        node scripts/migrate-p10-bili-prompt.mjs --apply         # 备份后写入
 *        node scripts/migrate-p10-bili-prompt.mjs --character=char-xxx --apply
 * @note 先备份到工作区 _work/p10-backup-<时间戳>/；不改其他板块、不删用户覆盖。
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
const PRESET_ID = 'genzai-bili';

/** 这 9 段要写入最新正文（5 新 + 4 改写）；其余保持现有正文/出厂。 */
export const REWRITE_IDS = Object.freeze([
  'bili-framework', 'bili-steps', 'bili-status', 'bili-boundary', 'bili-materials',
  'bili-tools', 'bili-share-via', 'bili-attack', 'bili-command-guide',
]);

export const NEW_META = Object.freeze({
  'bili-framework': { title: 'B站 框架', guide: '项目地图；概念不确定先看这里。' },
  'bili-steps': { title: '这次醒来怎么做', guide: '按流程走，别跳步；没内容就轻醒收工。' },
  'bili-status': { title: '状态' },
  'bili-boundary': { title: 'B站 边界', guide: '越界就停；拿不准先问。' },
  'bili-materials': { title: '资料按需读', guide: '先索引后细节；拿不准重读。' },
  'bili-tools': { title: 'B站 工具', guide: '先按用途找命令；参数不确定先 help。' },
  'bili-share-via': { title: '分享方式' },
  'bili-attack': { title: '攻击待审' },
  'bili-command-guide': { title: '命令执行指引' },
});

function bodyOfSync(id) {
  const def = PROMPT_SEGMENTS.find((item) => item.id === id);
  if (!def) throw new Error(`注册表缺少段：${id}`);
  const body = String(def.factoryBody ?? '');
  if (!body) throw new Error(`段 ${id} 没有出厂正文`);
  return body;
}

export const NEW_BODIES = Object.freeze(Object.fromEntries(
  REWRITE_IDS.map((id) => [id, bodyOfSync(id)]),
));

/**
 * 计算目标：B站 36 段全开；自定义段（不在注册表里的）保留在末尾。
 * @param {object} store 原始 prompt-modules.json（未归一）
 */
export function planBiliPromptMigration(store = {}) {
  const current = Array.isArray(store?.layout?.bili) ? store.layout.bili : [];
  const next = [...DEFAULT_LAYOUTS.bili];
  for (const id of current) {
    if (next.includes(id)) continue;
    if (PROMPT_SEGMENTS.some((item) => item.id === id)) continue;
    next.push(id);
  }
  const bodiesMatch = Object.entries(NEW_BODIES).every(([id, body]) => {
    const entry = store?.segments?.[id];
    if (!entry) return true;
    const currentBody = String(entry.body ?? '').trim();
    return !currentBody || currentBody === String(body ?? '').trim();
  });
  const alreadyNew = Number(store?.registryVersion) >= REGISTRY_VERSION
    && current.length === next.length
    && current.every((id, index) => id === next[index])
    && bodiesMatch;
  return {
    presetId: PRESET_ID,
    current,
    next,
    bodies: { ...NEW_BODIES },
    meta: { ...NEW_META },
    alreadyNew,
  };
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function backup(dir, backupRoot = path.join(WORKSPACE, '_work')) {
  const dest = path.join(backupRoot, `p10-backup-${stamp()}`);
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

export function applyBiliPromptMigration(dir, { backupRoot, plan } = {}) {
  const backupInfo = backup(dir, backupRoot);
  const target = plan || (() => {
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(path.join(dir, 'prompt-modules.json'), 'utf8')); } catch {}
    return planBiliPromptMigration(raw);
  })();
  const results = [];
  for (const [id, body] of Object.entries(target.bodies)) {
    const saved = saveSegment(dir, { platform: 'bili', id, body, ...(target.meta[id] || {}) });
    if (!saved.ok) throw new Error(`写入 ${id} 失败：${saved.code || ''} ${saved.error || ''}`.trim());
    results.push(id);
  }
  const reordered = reorderSegments(dir, { platform: 'bili', ids: target.next });
  if (!reordered.ok) throw new Error(`重排 bili 布局失败：${reordered.code || ''} ${reordered.error || ''}`.trim());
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
  const plan = planBiliPromptMigration(store);
  console.log(`角色：${id}`);
  console.log(`目录：${dir}`);
  console.log(`当前 bili 布局（${plan.current.length}）：${plan.current.join(', ') || '(空)'}`);
  console.log(`目标 bili 布局（${plan.next.length}）：${plan.next.join(', ')}`);
  console.log(`将写入正文：${Object.keys(plan.bodies).join(', ')}`);
  console.log(`将移除预设覆盖：${PRESET_ID}`);
  if (plan.alreadyNew) {
    console.log('\n已经是 P10 新版布局；跳过（不备份、不写文件）。');
    return;
  }
  if (!apply) {
    console.log('\n[dry-run] 未写任何文件。确认后加 --apply。');
    return;
  }
  const result = applyBiliPromptMigration(dir, { plan });
  console.log(`\n✅ 已备份到：${result.backup}`);
  console.log(`   备份文件：${result.copied.join(', ') || '(none)'}`);
  console.log(`   写入段：${result.written.join(', ')}`);
  console.log(`   预设覆盖已移除：${result.presetReset ? '是' : '否（本来没有）'}`);
  console.log('   接下来：完全重启 DSH，再目视注入卡/最终预览。');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
