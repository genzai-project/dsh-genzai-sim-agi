#!/usr/bin/env node
/**
 * @file scripts/migrate-p23-relay.mjs
 * @role P23：把当前角色的 qq-wake-steps / qq-reminder / qq-tools 三段补成“传声筒”口径。
 * @usage node scripts/migrate-p23-relay.mjs [--dry-run|--apply|--check]
 * @note 默认 dry-run；--apply 先备份到 <workspace>/_work/P23-backup-<ts>/prompt-modules.json；
 *       只替换已知旧文本/缺新句；自定义内容不覆盖，只报告跳过。幂等。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCurrentCharacter } from '../src/character-persona.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const WORKSPACE = path.resolve(ROOT, '..');

const WAKE_OLD = '2) 有人刚说/提问/没答完 → 先回；不确定 → qq_wait_for_messages(purpose="reply")，不 close。你刚发完 → 有人回就接，没人回再判断。';
const WAKE_NEW = '2) 主人私聊：先按【主人私聊 · 接管与分流】判断直接回还是问主循环。群聊/普通私聊：有人刚说/提问/没答完 → 先回；不确定 → qq_wait_for_messages(purpose="reply")，不 close。你刚发完 → 有人回就接，没人回再判断。';
const REMINDER_OLD = '你还没收尾。还在聊就回；';
const REMINDER_NEW = '你还没收尾。还在聊就回；还在等主循环时先别 close；';
const TOOLS_MARK = 'takeover=true/false';
const TOOLS_OLD = '不新建命令、不改别人的命令。';
const TOOLS_NEW = '不新建命令、不改别人的命令；主人私聊 answer 可带 takeover=true/false（false=后面自己来）。';

/** 纯变换：给测试与 CLI 共用；只改已知旧文本/缺新句。 */
export function migrateRelayStore(store) {
  const changes = [];
  const skipped = [];
  if (!store || typeof store !== 'object' || !store.segments || typeof store.segments !== 'object' || Array.isArray(store.segments)) {
    return { changes, skipped: ['segments 不是对象，拒绝改'] };
  }

  const wake = store.segments['qq-wake-steps']?.body;
  if (typeof wake === 'string') {
    if (wake.includes('主人私聊：先按【主人私聊 · 接管与分流】')) {
      skipped.push('qq-wake-steps 已是新口径');
    } else if (wake.includes(WAKE_OLD)) {
      store.segments['qq-wake-steps'].body = wake.replace(WAKE_OLD, WAKE_NEW);
      changes.push('qq-wake-steps 第 2 条 → 主人私聊先分流');
    } else {
      skipped.push('qq-wake-steps 正文是自定义/格式不同，未改');
    }
  } else {
    skipped.push('qq-wake-steps 没有正文覆盖');
  }

  const reminder = store.segments['qq-reminder']?.body;
  if (typeof reminder === 'string') {
    if (reminder.includes('还在等主循环时先别 close')) {
      skipped.push('qq-reminder 已含“等主循环别 close”');
    } else if (reminder.includes(REMINDER_OLD)) {
      store.segments['qq-reminder'].body = reminder.replace(REMINDER_OLD, REMINDER_NEW);
      changes.push('qq-reminder 补“等主循环时先别 close”');
    } else {
      skipped.push('qq-reminder 正文是自定义/格式不同，未改');
    }
  } else {
    skipped.push('qq-reminder 没有正文覆盖');
  }

  const tools = store.segments['qq-tools']?.body;
  if (typeof tools === 'string') {
    if (tools.includes(TOOLS_MARK)) {
      skipped.push('qq-tools 已含 takeover');
    } else if (tools.includes(TOOLS_OLD)) {
      store.segments['qq-tools'].body = tools.replace(TOOLS_OLD, TOOLS_NEW);
      changes.push('qq-tools 的 home_command 行补 takeover');
    } else {
      skipped.push('qq-tools 没有找到已知 home_command 句，未改');
    }
  } else {
    skipped.push('qq-tools 没有正文覆盖');
  }
  return { changes, skipped };
}

export function relayStoreMissing(store) {
  const missing = [];
  if (!String(store?.segments?.['qq-wake-steps']?.body ?? '').includes('主人私聊：先按【主人私聊 · 接管与分流】')) missing.push('qq-wake-steps');
  if (!String(store?.segments?.['qq-reminder']?.body ?? '').includes('还在等主循环时先别 close')) missing.push('qq-reminder');
  if (!String(store?.segments?.['qq-tools']?.body ?? '').includes(TOOLS_MARK)) missing.push('qq-tools');
  return missing;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function main() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const check = args.has('--check');
  const dryRun = !apply && !check;
  const character = readCurrentCharacter();
  if (!character?.dir) {
    console.error('❌ 没有当前角色，无法迁移');
    process.exit(1);
  }
  const file = path.join(character.dir, 'prompt-modules.json');
  if (!fs.existsSync(file)) {
    console.error(`❌ 角色没有 prompt-modules.json：${file}`);
    process.exit(1);
  }
  const store = readJson(file);
  if (!store.segments || typeof store.segments !== 'object' || Array.isArray(store.segments)) {
    console.error('❌ prompt-modules.json 的 segments 不是对象，拒绝改');
    process.exit(1);
  }

  const { changes, skipped } = migrateRelayStore(store);

  console.log(`角色：${character.id}（${character.name}）`);
  console.log(`文件：${file}`);
  console.log(`模式：${check ? 'check' : apply ? 'apply' : 'dry-run'}`);
  console.log(`计划改动 ${changes.length} 项：`);
  for (const item of changes) console.log(`  · ${item}`);
  if (skipped.length) {
    console.log(`跳过/已是最新 ${skipped.length} 项：`);
    for (const item of skipped) console.log(`  - ${item}`);
  }

  if (check) {
    const missing = relayStoreMissing(store);
    if (missing.length) {
      console.error(`❌ check 未通过：${missing.join('、')} 还没到新口径`);
      process.exit(1);
    }
    console.log('✅ check 通过');
    return;
  }

  if (!changes.length) {
    console.log('✅ 没有需要改的（已是最新或自定义跳过）');
    return;
  }
  if (dryRun) {
    console.log('（dry-run，未写文件；确认后加 --apply）');
    return;
  }

  const backupDir = path.join(WORKSPACE, '_work', `P23-backup-${stamp()}`);
  fs.mkdirSync(backupDir, { recursive: true });
  const backup = path.join(backupDir, 'prompt-modules.json');
  fs.copyFileSync(file, backup);
  store.updatedAt = new Date().toISOString();
  writeJson(file, store);
  console.log(`✅ 已写入；备份：${backup}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
