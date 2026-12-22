#!/usr/bin/env node
// P55-R10：registry 30 → 39 一次性迁移（段/布局/覆盖/空布局/幂等/离线脚本）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  REGISTRY_VERSION, migratePromptModules, promptModulesPath, readPromptModules,
} from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const MAIN_17 = ['self-who', 'self-unity', 'main-head', 'spine-loop', 'spine-recovery', 'spine-task-ledger',
  'main-framework', 'main-tools', 'main-boundary', 'main-checklist', 'main-expression', 'memory-digest',
  'main-time', 'main-token', 'main-tick-head', 'spine-heartbeat', 'spine-address-book'];
const QQ_28 = ['self-who', 'self-unity', 'qq-head', 'qq-expression', 'qq-language-mode', 'spine-loop',
  'spine-recovery', 'qq-takeover', 'qq-wake-steps', 'qq-framework', 'qq-tools', 'qq-boundary', 'qq-checklist',
  'qq-alignment', 'memory-digest', 'qq-status', 'qq-time', 'qq-token', 'qq-initial-prompt',
  'qq-reason-bootstrap', 'qq-reason-timeout', 'qq-reason-reply-check', 'qq-reason-proactive',
  'qq-reason-history', 'qq-reason-backlog', 'qq-reason-poke', 'qq-wake-tail', 'spine-address-book'];
const BILI_39 = ['self-who', 'self-unity', 'project-map', 'bili-wake-head', 'bili-language-mode', 'spine-loop',
  'spine-recovery', 'bili-framework', 'bili-steps', 'bili-silent-mode', 'bili-takeover', 'bili-diary-push',
  'bili-tools', 'bili-command-table', 'bili-boundary', 'bili-attack', 'bili-checklist', 'bili-alignment',
  'memory-digest', 'bili-time', 'bili-token', 'bili-self', 'bili-admin', 'bili-orchestrator', 'bili-status',
  'bili-event-skip-slot', 'bili-event-skip-night', 'bili-event-dm', 'bili-event-listen', 'bili-event-live',
  'bili-event-dynamic-slot', 'bili-event-dynamic-catchup', 'bili-event-attack', 'bili-event-ta',
  'bili-command-prompt', 'bili-command-content', 'bili-command-guide', 'bili-materials', 'spine-address-book'];
const WORK_22 = ['self-who', 'self-unity', 'work-head', 'spine-loop', 'spine-recovery', 'work-framework',
  'work-tools', 'work-boundary', 'work-checklist', 'work-time', 'work-token', 'work-task', 'work-plan',
  'work-dirs', 'work-code', 'work-outside-code', 'work-now', 'work-now-review', 'work-now-plan',
  'work-now-code', 'work-now-waiting', 'spine-address-book'];
const PAINT_15 = ['self-who', 'self-unity', 'paint-head', 'spine-loop', 'spine-recovery', 'paint-framework',
  'paint-tools', 'paint-boundary', 'paint-checklist', 'paint-time', 'paint-token', 'paint-task',
  'paint-inbox', 'paint-now', 'spine-address-book'];

function fixture(overrides = {}) {
  return {
    version: 4,
    registryVersion: 30,
    updatedAt: '2026-12-05T00:00:00.000Z',
    layout: { main: [...MAIN_17], qq: [...QQ_28], bili: [...BILI_39], work: [...WORK_22], paint: [...PAINT_15] },
    segments: {
      'main-head': { title: '主循环身份', body: '【主循环身份】自定义 HEAD', guide: '', updatedAt: '2026-12-01T00:00:00.000Z' },
      'main-pointer': { title: '思维循环', body: '【思维循环】旧的 pointer 正文', guide: '', updatedAt: '2026-12-01T00:00:00.000Z' },
      'qq-tools': { title: 'QQ 工具速查', body: '【QQ 工具速查】自定义工具', guide: '', updatedAt: '2026-12-01T00:00:00.000Z' },
      'bili-materials': { title: '资料按需读', body: '【资料】自定义', guide: '', updatedAt: '2026-12-01T00:00:00.000Z' },
      'qq-checklist': { title: '必读清单', body: '【必读清单】自定义', guide: '', updatedAt: '2026-12-01T00:00:00.000Z' },
      'main-checklist': { title: '必读清单', body: '【必读清单】主循环自定义', guide: '', updatedAt: '2026-12-01T00:00:00.000Z' },
    },
    defaults: {},
    languageMode: { qq: 'scene', bili: 'sim' },
    ...overrides,
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r10-p55-'));
const file = promptModulesPath(tmp);

try {
  // P80-S6：registry 42（加游戏面）；下面的 30 → 最新 一次性迁移仍要成立。
  ok(REGISTRY_VERSION === 42, 'REGISTRY_VERSION 42');
  fs.writeFileSync(file, `${JSON.stringify(fixture(), null, 2)}\n`, 'utf8');
  const beforeText = fs.readFileSync(file, 'utf8');

  // ── 1. dry-run ─────────────────────────────────────────────────────────
  const dry = migratePromptModules(tmp, { dryRun: true });
  ok(dry.ok === true && dry.from === 30 && dry.to === REGISTRY_VERSION, 'dry-run 30→最新');
  ok(dry.removedOverrides.includes('main-pointer'), 'dry-run 识别 main-pointer 退役覆盖');
  for (const id of ['main-head', 'qq-tools', 'bili-materials', 'qq-checklist', 'main-checklist']) {
    ok(dry.keptOverrides.includes(id), `dry-run 保留活覆盖 ${id}`);
  }
  ok(fs.readFileSync(file, 'utf8') === beforeText, 'dry-run 不写盘');
  ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v30.bak')), 'dry-run 不写备份');

  // ── 2. apply ───────────────────────────────────────────────────────────
  const applied = migratePromptModules(tmp);
  ok(applied.ok === true && applied.from === 30 && applied.to === REGISTRY_VERSION, 'apply 30→最新');
  ok(fs.existsSync(path.join(tmp, 'prompt-modules.v30.bak')), '迁移前留 v30 备份');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(raw.registryVersion === REGISTRY_VERSION, '写回 registryVersion 最新');
  ok(raw.updatedAt !== '2026-12-05T00:00:00.000Z', 'updatedAt 已更新');

  // main：backend 在 boundary 后；continue 在地址簿前
  const main = raw.layout.main;
  ok(main.indexOf('backend-capabilities') === main.indexOf('main-boundary') + 1, 'main backend 紧跟 main-boundary');
  ok(main.indexOf('spine-continue') === main.indexOf('spine-address-book') - 1, 'main spine-continue 在地址簿前');
  ok(main.length === MAIN_17.length + 2, 'main 17→19', String(main.length));
  ok(main.indexOf('main-checklist') < main.indexOf('main-time'), 'main 原有段顺序不变');

  // qq：notes 在 status 后；backend 在 boundary 后；continue 在地址簿前；7→4
  const qq = raw.layout.qq;
  ok(qq.indexOf('qq-notes') === qq.indexOf('qq-status') + 1, 'QQ qq-notes 紧跟 qq-status');
  ok(qq.indexOf('backend-capabilities') === qq.indexOf('qq-boundary') + 1, 'QQ backend 紧跟 qq-boundary');
  ok(qq.indexOf('spine-continue') === qq.indexOf('spine-address-book') - 1, 'QQ spine-continue 在地址簿前');
  ok(qq.filter((id) => id.startsWith('qq-reason-')).join(',') === 'qq-reason-bootstrap,qq-reason-called,qq-reason-timer,qq-reason-catchup',
    'QQ 7→4 且顺序 bootstrap/called/timer/catchup');
  ok(qq.indexOf('qq-reason-bootstrap') === qq.indexOf('qq-initial-prompt') + 1, 'QQ 4 个新 reason 取第一个旧 reason 的位置');
  ok(!qq.some((id) => ['qq-reason-timeout', 'qq-reason-reply-check', 'qq-reason-proactive', 'qq-reason-history', 'qq-reason-backlog', 'qq-reason-poke'].includes(id)),
    'QQ 旧 6 reason 不再在布局');
  ok(qq.length === 28, 'QQ 28 段（−6+3 +notes+backend+continue）', String(qq.length));

  // bili/work/paint
  const bili = raw.layout.bili;
  ok(bili.indexOf('backend-capabilities') === bili.indexOf('bili-boundary') + 1, 'B站 backend 紧跟 bili-boundary');
  ok(bili.indexOf('spine-continue') === bili.indexOf('spine-address-book') - 1, 'B站 spine-continue 在地址簿前');
  const work = raw.layout.work;
  ok(work.indexOf('backend-capabilities') === work.indexOf('work-boundary') + 1, '工作 backend 紧跟 work-boundary');
  ok(!work.includes('spine-continue'), '工作不加 spine-continue');
  const paint = raw.layout.paint;
  ok(paint.indexOf('backend-capabilities') === paint.indexOf('paint-boundary') + 1, '画画 backend 紧跟 paint-boundary');
  ok(paint.indexOf('spine-continue') === paint.indexOf('spine-address-book') - 1, '画画 spine-continue 在地址簿前');

  // 覆盖：main-pointer 归档进地址簿；其余 5 个原样
  ok(!('main-pointer' in raw.segments), 'main-pointer 覆盖已删');
  const address = String(raw.segments['spine-address-book']?.body ?? '');
  // P64-R13：迁移仍发生（正文进地址簿），但「【迁移自 main-pointer】」标记不再写进正文。
  ok(address.includes('旧的 pointer 正文') && !address.includes('【迁移自 main-pointer】'), 'main-pointer 正文迁到地址簿且不带标记');
  for (const id of ['main-head', 'qq-tools', 'bili-materials', 'qq-checklist', 'main-checklist']) {
    ok(String(raw.segments[id]?.body ?? '').includes('自定义'), `${id} 用户覆盖保留`);
  }

  // 空布局尊重用户
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r10-empty-'));
  try {
    const emptyStore = fixture({ layout: { main: [], qq: [], bili: [], work: [], paint: [] }, segments: {} });
    fs.writeFileSync(promptModulesPath(emptyDir), `${JSON.stringify(emptyStore, null, 2)}\n`, 'utf8');
    const empty = migratePromptModules(emptyDir);
    const emptyRaw = JSON.parse(fs.readFileSync(promptModulesPath(emptyDir), 'utf8'));
    ok(empty.ok === true && emptyRaw.registryVersion === REGISTRY_VERSION, '空布局也能升到最新');
    ok(emptyRaw.layout.main.length === 0 && emptyRaw.layout.qq.length === 0, '空布局保持空');
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  // 幂等
  const again = migratePromptModules(tmp);
  ok(again.ok === true && again.alreadyCurrent === true, '第二次迁移 alreadyCurrent');
  ok(JSON.parse(fs.readFileSync(file, 'utf8')).registryVersion === REGISTRY_VERSION, '幂等不降版本');

  // 离线脚本 --verify / .pre-p55.bak
  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r10-script-'));
  try {
    fs.writeFileSync(promptModulesPath(scriptDir), `${JSON.stringify(fixture(), null, 2)}\n`, 'utf8');
    const verify = spawnSync(process.execPath, ['scripts/upgrade-prompt-modules.mjs', '--dir', scriptDir, '--verify'], { encoding: 'utf8' });
    ok(verify.status === 0 && verify.stdout.includes('"from": 30') && verify.stdout.includes('upgradable'), '离线脚本 --verify 识别 v30 可升级');
    const apply = spawnSync(process.execPath, ['scripts/upgrade-prompt-modules.mjs', '--dir', scriptDir, '--apply'], { encoding: 'utf8' });
    ok(apply.status === 0, '离线脚本 --apply 退出 0', apply.stderr);
    ok(fs.existsSync(`${promptModulesPath(scriptDir)}.pre-p55.bak`), '离线脚本写 pre-p55.bak');
    ok(JSON.parse(fs.readFileSync(promptModulesPath(scriptDir), 'utf8')).registryVersion === REGISTRY_VERSION, '离线脚本写 registry 最新');
    const verify39 = spawnSync(process.execPath, ['scripts/upgrade-prompt-modules.mjs', '--dir', scriptDir, '--verify'], { encoding: 'utf8' });
    ok(verify39.status === 0 && verify39.stdout.includes('already'), '离线脚本 --verify 识别已是 39');
  } finally {
    fs.rmSync(scriptDir, { recursive: true, force: true });
  }

  // 旧 store v6/v29：离线脚本先走 scripts/legacy 旧链，再 30→40。
  for (const version of [6, 29]) {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-r10c-v${version}-`));
    try {
      const legacyStore = {
        version: 4, registryVersion: version,
        layout: { qq: ['qq-time', 'qq-head', 'qq-token', 'qq-status', 'qq-framework'] },
        segments: { 'qq-framework': { body: '【QQ 框架】旧版' } }, defaults: {},
      };
      fs.writeFileSync(promptModulesPath(legacyDir), `${JSON.stringify(legacyStore, null, 2)}\n`, 'utf8');
      const beforeLegacy = fs.readFileSync(promptModulesPath(legacyDir), 'utf8');
      const verifyLegacy = spawnSync(process.execPath, ['scripts/upgrade-prompt-modules.mjs', '--dir', legacyDir, '--verify'], { encoding: 'utf8' });
      ok(verifyLegacy.status === 0 && verifyLegacy.stdout.includes('legacy-upgradable'), `v${version} --verify 识别 legacy-upgradable`);
      const dryLegacy = spawnSync(process.execPath, ['scripts/upgrade-prompt-modules.mjs', '--dir', legacyDir, '--dry-run'], { encoding: 'utf8' });
      ok(dryLegacy.status === 0 && dryLegacy.stdout.includes('"legacy": true'), `v${version} --dry-run 走 legacy`);
      ok(fs.readFileSync(promptModulesPath(legacyDir), 'utf8') === beforeLegacy, `v${version} dry-run 不改原文件`);
      const applyLegacy = spawnSync(process.execPath, ['scripts/upgrade-prompt-modules.mjs', '--dir', legacyDir, '--apply'], { encoding: 'utf8' });
      ok(applyLegacy.status === 0, `v${version} --apply 退出 0`, applyLegacy.stderr);
      ok(fs.existsSync(`${promptModulesPath(legacyDir)}.pre-p55.bak`), `v${version} --apply 写 pre-p55.bak`);
      const upgraded = JSON.parse(fs.readFileSync(promptModulesPath(legacyDir), 'utf8'));
      ok(upgraded.registryVersion === REGISTRY_VERSION && upgraded.layout.qq.length > 5, `v${version} 离线升到最新（qq ${upgraded.layout.qq.length} 段）`);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  }

  // 坏 JSON：脚本退出非 0，原文件不变。
  {
    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r10c-bad-'));
    try {
      fs.writeFileSync(promptModulesPath(badDir), '{bad json', 'utf8');
      const bad = spawnSync(process.execPath, ['scripts/upgrade-prompt-modules.mjs', '--dir', badDir, '--apply'], { encoding: 'utf8' });
      ok(bad.status !== 0, '坏 JSON 脚本退出非 0');
      ok(fs.readFileSync(promptModulesPath(badDir), 'utf8') === '{bad json', '坏 JSON 不改原文件');
    } finally {
      fs.rmSync(badDir, { recursive: true, force: true });
    }
  }

  // 只读：读 39 store 不再改
  const read = readPromptModules(tmp);
  ok(read.registryVersion === REGISTRY_VERSION && read.layout.qq.includes('qq-notes'), '读回 registry 最新 + qq-notes');
  assert.ok(main.length > 0 && qq.length > 0 && bili.length > 0 && work.length > 0 && paint.length > 0);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-migration-p55 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-migration-p55 通过');
