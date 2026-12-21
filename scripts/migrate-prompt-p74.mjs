#!/usr/bin/env node
/**
 * P74-S7 R21：旧角色提示词迁移（registry 39/40 → 41；当前角色 6 段自定义逐段拆核心/个人补充）。
 *
 * 用法（只读预演默认）：
 *   node scripts/migrate-prompt-p74.mjs --role-dir <角色目录> [--backup-dir <目录>] [--apply] [--json]
 *
 * 规则：
 * - 先备份（角色内 backups/prompt-p74-s7/ + 可选外部 backup-dir）再写；写前原有 prompt-modules.v<旧>.bak 也保留。
 * - 核心规则覆盖（main-head/qq-tools/qq-checklist/main-checklist/spine-address-book/bili-materials）换新默认。
 * - 个人补充**原样**移到非核心自定义指针段（只注入标题+home_prompt 地址，不重复占上下文，不与新核心冲突）：
 *     qq-checklist 的“我留意我的主循环给我的信”一行 → p74-keep-qq-mailbox
 *     main-checklist 的 JSON 参数提醒一行 → p74-keep-main-json-args
 *     spine-address-book 的【思维循环】整段 → p74-keep-thought-loop（全局，追加到各面末尾）
 * - 新增 wechat 默认布局；不清其它自定义/不重开已关段；不改聊天/记忆正文。
 * - 幂等：迁移完成写备份目录里的 migration.json 标记；再次运行返回 alreadyCurrent。
 * - 不打印任何提示词正文/令牌；报告只含 id、动作、长度、备份文件名。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORMS, REGISTRY_VERSION, promptModulesPath, readPromptModules } from '../src/prompt-modules.js';
import { writeStore } from '../src/prompt-modules-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LEGACY_IDS = ['main-head', 'qq-tools', 'qq-checklist', 'main-checklist', 'spine-address-book', 'bili-materials'];

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) return '';
  return String(process.argv[i + 1] ?? '');
}
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}
function safeCopy(src, destDir, baseName) {
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, baseName);
  fs.copyFileSync(src, dest);
  return dest;
}

export function planCustomMigration(store, raw, { now = Date.now() } = {}) {
  const entries = [];
  const customBodies = new Map();
  const rawSegs = raw?.segments && typeof raw.segments === 'object' ? raw.segments : {};
  for (const id of LEGACY_IDS) {
    const legacy = rawSegs[id];
    if (!legacy || typeof legacy !== 'object') continue;
    const oldBody = String(legacy.body ?? '');
    if (!oldBody.trim()) continue;
    const entry = { id, action: 'replace-with-new-default', oldLength: oldBody.length, kept: [] };
    if (id === 'qq-checklist') {
      const line = oldBody.match(/^\s*4\)\s*我留意我的主循环给我的信。?\s*$/m)?.[0]?.trim() ?? '';
      if (line) {
        customBodies.set('p74-keep-qq-mailbox', {
          title: '个人补充 · QQ 留意主循环来信', scope: 'qq', body: line,
          guide: '旧版个人补充（非核心）：留意主循环来的信。', inject: 'pointer',
        });
        entry.kept.push({ segmentId: 'p74-keep-qq-mailbox', scope: 'qq', length: line.length });
      }
    } else if (id === 'main-checklist') {
      const line = oldBody.match(/^\s*10\)[^\n]*$/m)?.[0]?.trim() ?? '';
      if (line) {
        customBodies.set('p74-keep-main-json-args', {
          title: '个人补充 · 工具参数 JSON 提醒', scope: 'main', body: line,
          guide: '旧版个人补充（非核心）：调用工具参数用合法 JSON，长中文先简化。', inject: 'pointer',
        });
        entry.kept.push({ segmentId: 'p74-keep-main-json-args', scope: 'main', length: line.length });
      }
    } else if (id === 'spine-address-book') {
      const at = oldBody.indexOf('【思维循环】');
      if (at >= 0) {
        const body = oldBody.slice(at).trim();
        if (body) {
          customBodies.set('p74-keep-thought-loop', {
            title: '个人补充 · 思维循环', scope: 'global', body,
            guide: '旧版个人补充（非核心）：我的思维循环阅读顺序；含旧变量占位，按原文保留、按需读。', inject: 'pointer',
          });
          entry.kept.push({ segmentId: 'p74-keep-thought-loop', scope: 'global', length: body.length });
        }
      }
    }
    entries.push(entry);
  }
  return { entries, customBodies };
}

export function migrateRolePrompt({ roleDir, backupDir = '', apply = false, now = Date.now() } = {}) {
  const dir = path.resolve(String(roleDir || ''));
  const file = promptModulesPath(dir);
  if (!roleDir || !fs.existsSync(file)) return { ok: false, code: 'PROMPT_MODULES_MISSING', error: '角色目录里没有 prompt-modules.json' };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rawVersion = Number(raw?.registryVersion) || 0;
  const backupRoot = path.join(dir, 'backups', 'prompt-p74-s7');
  const markerFile = path.join(backupRoot, 'migration.json');
  if (fs.existsSync(markerFile) && rawVersion >= REGISTRY_VERSION) {
    return { ok: true, alreadyCurrent: true, from: rawVersion, to: REGISTRY_VERSION, registryUpgraded: false, entries: [], backups: {} };
  }
  if (rawVersion < 30) return { ok: false, code: 'PROMPT_UPGRADE_REQUIRED', error: 'registry < 30：先走 scripts/upgrade-prompt-modules.mjs 离线升级' };

  const store = readPromptModules(dir);
  const plan = planCustomMigration(store, raw, { now });
  const changedEntries = plan.entries.filter((e) => e.oldLength > 0);
  // 自定义补充段（不存在才创建；已存在则保留原内容，保证幂等/不覆盖主人后续修改）。
  for (const [id, spec] of plan.customBodies) {
    if (!store.segments[id]) {
      store.segments[id] = {
        title: spec.title, scope: spec.scope, body: spec.body, guide: spec.guide,
        inject: spec.inject, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
      };
    }
    const targets = spec.scope === 'global' ? PLATFORMS : [spec.scope];
    for (const platform of targets) {
      if (!Array.isArray(store.layout[platform])) store.layout[platform] = [];
      if (!store.layout[platform].includes(id)) store.layout[platform].push(id);
    }
  }
  // 核心覆盖换新默认。
  const replaced = [];
  for (const entry of changedEntries) {
    if (store.segments[entry.id]) {
      delete store.segments[entry.id];
      replaced.push(entry.id);
    }
    if (store.defaults && Object.prototype.hasOwnProperty.call(store.defaults, entry.id)) delete store.defaults[entry.id];
  }
  // 39/40 旧角色补微信布局（readPromptModules 对 <41 已做 39→40 的 wechat 补齐；这里兜底空布局）。
  let wechatAdded = false;
  if (!Array.isArray(store.layout.wechat) || store.layout.wechat.length === 0) {
    const { defaultLayoutFor } = awaitImportLayouts();
    store.layout.wechat = defaultLayoutFor('wechat');
    wechatAdded = true;
  }
  const summary = {
    ok: true, dryRun: apply !== true, from: rawVersion, to: REGISTRY_VERSION, registryUpgraded: rawVersion < REGISTRY_VERSION,
    entries: changedEntries.map((e) => ({ id: e.id, action: e.action, oldLength: e.oldLength, kept: e.kept })),
    replaced, wechatLayoutAdded: wechatAdded || rawVersion < 40 && Array.isArray(store.layout.wechat) && store.layout.wechat.length > 0,
    layouts: Object.fromEntries(PLATFORMS.map((p) => [p, (store.layout[p] ?? []).length])),
    backups: {},
  };
  if (!apply) return summary;

  try {
    const ts = stamp();
    summary.backups.roleBackup = safeCopy(file, backupRoot, `prompt-modules.pre-r21-${ts}.json`);
    if (backupDir) summary.backups.externalBackup = safeCopy(file, path.resolve(backupDir), `prompt-modules.pre-r21-${ts}.json`);
    // writeStore 内部还会按旧 registryVersion 留 prompt-modules.v<from>.bak。
    writeStore(dir, store);
    fs.writeFileSync(markerFile, `${JSON.stringify({
      version: 1, at: new Date(now).toISOString(), from: rawVersion, to: REGISTRY_VERSION,
      replaced: summary.replaced, kept: summary.entries.flatMap((e) => e.kept),
    }, null, 2)}\n`, 'utf8');
    return { ...summary, dryRun: false };
  } catch (error) {
    return { ok: false, code: 'PROMPT_MIGRATE', error: String(error?.message ?? error) };
  }
}

import * as layoutsModule from '../src/prompt-segments/layouts.js';
function awaitImportLayouts() { return layoutsModule; }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const roleDir = arg('--role-dir') || process.env.GENZAI_ROLE_DIR || '';
  const backupDir = arg('--backup-dir') || '';
  const apply = process.argv.includes('--apply');
  const result = migrateRolePrompt({ roleDir, backupDir, apply });
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    if (!result.ok) console.error(`❌ ${result.code || 'MIGRATE'}: ${result.error || ''}`);
    else if (result.alreadyCurrent) console.log('✅ 已是当前提示词注册版本（幂等，无需改动）');
    else {
      console.log(`${result.dryRun ? '预演（未写盘）' : '已迁移'}：registry ${result.from} → ${result.to}`);
      console.log(`布局段数：${JSON.stringify(result.layouts)}；微信布局补充：${result.wechatLayoutAdded ? '是' : '否'}`);
      for (const e of result.entries) console.log(`- ${e.id}：核心替换为新默认（旧 ${e.oldLength} 字）；保留非核心 ${e.kept.map((k) => `${k.segmentId}(${k.length}字)`).join('、') || '无'}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
