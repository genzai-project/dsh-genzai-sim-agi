#!/usr/bin/env node
/**
 * @file scripts/migrate-p8-qq-prompt.mjs
 * @role P8-R3 迁移：把当前角色的 QQ 布局/正文切到 23 段新版（预设 2 节、去指针模式）。
 * @usage node scripts/migrate-p8-qq-prompt.mjs                 # dry-run（默认）
 *        node scripts/migrate-p8-qq-prompt.mjs --apply         # 备份后写入
 *        node scripts/migrate-p8-qq-prompt.mjs --character=char-xxx --apply
 * @note 先备份到工作区 _work/p8-backup-<时间戳>/；不改其他板块、不删用户覆盖。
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
const PRESET_ID = 'qq-chat-v2';

/** 这些 QQ 段要写入最新正文；时间/令牌/场景/初始提示词保持现有正文或出厂。 */
export const REWRITE_IDS = Object.freeze([
  'qq-head', 'qq-framework', 'qq-tools', 'qq-status', 'qq-wake-steps',
  'qq-expression', 'qq-boundary', 'qq-reminder',
  'qq-alignment',
  'qq-reason-bootstrap', 'qq-reason-called', 'qq-reason-timer', 'qq-reason-catchup', 'qq-wake-tail',
]);

/** 旧布局里存在的保留段：旧布局没有的保持关闭，不强行打开。 */
const OLD_KEPT = Object.freeze(new Set([
  'qq-time', 'qq-token', 'qq-initial-prompt', 'qq-alignment',
  'qq-status', 'qq-wake-tail',
  'qq-reason-bootstrap', 'qq-reason-called', 'qq-reason-timer', 'qq-reason-catchup',
]));

/** P55-R8 删掉的旧事件段：旧 store 里还有，但不再当自定义段搬回布局。 */
const REMOVED_REASON_IDS = Object.freeze(new Set([
  'qq-reason-timeout', 'qq-reason-reply-check', 'qq-reason-proactive',
  'qq-reason-history', 'qq-reason-backlog', 'qq-reason-poke',
]));

export const NEW_META = Object.freeze({
  'qq-head': { title: 'QQ 身份', guide: '先认场景，再开口。' },
  'qq-framework': { title: 'QQ 框架', guide: '项目地图；概念不确定先看这里。' },
  'qq-tools': { title: 'QQ 工具速查', guide: '先按中文名找工具；拿不准先 list/status/read 再写；失败先看 code/hint。' },
  'qq-status': { title: '状态' },
  'qq-wake-steps': { title: '这次醒来怎么做', guide: '先判断，再决定 wait 还是 close。' },
  'qq-expression': { title: 'QQ 表达', guide: '别像客服；能接再插话。' },
  'qq-boundary': { title: 'QQ 边界', guide: '越界就停；拿不准先问。' },
  'qq-reminder': { title: '回合提醒' },
  'qq-alignment': { title: '身份对齐' },
  'qq-reason-bootstrap': { title: '引导唤醒' },
  'qq-reason-called': { title: '被叫醒来' },
  'qq-reason-timer': { title: '定时醒来' },
  'qq-reason-catchup': { title: '补历史醒来' },
  'qq-wake-tail': { title: '唤醒尾巴（兜底）' },
});

export const NEW_BODIES = Object.freeze(Object.fromEntries(
  REWRITE_IDS.map((id) => [id, bodyOfSync(id)]),
));

function bodyOfSync(id) {
  const def = PROMPT_SEGMENTS.find((item) => item.id === id);
  if (!def) throw new Error(`注册表缺少段：${id}`);
  const body = String(def.factoryBody ?? '');
  if (!body) throw new Error(`段 ${id} 没有出厂正文`);
  return body;
}

export function planQqPromptMigration(store = {}) {
  const current = Array.isArray(store?.layout?.qq) ? store.layout.qq : [];
  const old = new Set(current);
  const next = DEFAULT_LAYOUTS.qq.filter((id) => {
    if (id === 'qq-reminder') return true;
    if (!OLD_KEPT.has(id)) return true;
    return old.has(id);
  });
  for (const id of current) {
    if (next.includes(id) || REMOVED_REASON_IDS.has(id) || PROMPT_SEGMENTS.some((item) => item.id === id)) continue;
    next.push(id);
  }
  const bodiesMatch = Object.entries(NEW_BODIES).every(([id, body]) => {
    const entry = store?.segments?.[id];
    if (!entry) return true;
    const currentBody = String(entry.body ?? '').trim();
    return !currentBody || currentBody === String(body ?? '').trim();
  });
  return {
    presetId: PRESET_ID,
    current,
    next,
    bodies: { ...NEW_BODIES },
    meta: { ...NEW_META },
    alreadyNew: Number(store?.registryVersion) >= REGISTRY_VERSION
      && current.length === next.length
      && current.every((id, index) => id === next[index])
      && bodiesMatch,
  };
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function backup(dir, backupRoot = path.join(WORKSPACE, '_work')) {
  const dest = path.join(backupRoot, `p8-backup-${stamp()}`);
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

export function applyQqPromptMigration(dir, { backupRoot, plan } = {}) {
  const backupInfo = backup(dir, backupRoot);
  const target = plan || (() => {
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(path.join(dir, 'prompt-modules.json'), 'utf8')); } catch {}
    return planQqPromptMigration(raw);
  })();
  const results = [];
  for (const [id, body] of Object.entries(target.bodies)) {
    const saved = saveSegment(dir, { platform: 'qq', id, body, ...(target.meta[id] || {}) });
    if (!saved.ok) throw new Error(`写入 ${id} 失败：${saved.code || ''} ${saved.error || ''}`.trim());
    results.push(id);
  }
  const reordered = reorderSegments(dir, { platform: 'qq', ids: target.next });
  if (!reordered.ok) throw new Error(`重排 qq 布局失败：${reordered.code || ''} ${reordered.error || ''}`.trim());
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
  const plan = planQqPromptMigration(store);
  console.log(`角色：${id}`);
  console.log(`目录：${dir}`);
  console.log(`当前 qq 布局：${plan.current.join(', ') || '(空)'}`);
  console.log(`目标 qq 布局：${plan.next.join(', ')}`);
  console.log(`将写入正文：${Object.keys(plan.bodies).join(', ')}`);
  console.log(`将移除预设覆盖：${PRESET_ID}`);
  if (plan.alreadyNew) {
    console.log('\n已经是 P8 新版布局；跳过（不备份、不写文件）。');
    return;
  }
  if (!apply) {
    console.log('\n[dry-run] 未写任何文件。确认后加 --apply。');
    return;
  }
  const result = applyQqPromptMigration(dir, { plan });
  console.log(`\n✅ 已备份到：${result.backup}`);
  console.log(`   备份文件：${result.copied.join(', ') || '(none)'}`);
  console.log(`   写入段：${result.written.join(', ')}`);
  console.log(`   预设覆盖已移除：${result.presetReset ? '是' : '否（本来没有）'}`);
  console.log('   接下来：完全重启 DSH，再目视注入卡/最终预览。');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
