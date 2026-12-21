#!/usr/bin/env node
/**
 * P52-R8：registry 31 → 32 迁移。
 *
 * 钉住：只在 bili-tools 补“看完写一句”；只清逐字等于 v31 出厂的 bili-tools 覆盖，
 *       用户改过的正文逐字保留；布局只防御性去重；写前留 prompt-modules.v31.bak；
 *       dry-run 不写；再次迁移 alreadyCurrent。
 * 运行：node scripts/test-prompt-migration-v32.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  REGISTRY_VERSION, findSegmentDef, migratePromptModules, readPromptModules,
} from './prompt-modules-v38.mjs';
import { LEGACY_V31_BODY_HASHES } from './prompt-legacy-v31.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const factoryBody = (id) => String(findSegmentDef(id)?.factoryBody ?? '');
const newBiliTools = factoryBody('bili-tools');
const NEW_BULLET = '\n- 看完写一句：深看后如果这片刻进我了，用 `home_memory_deep(add-long)` 写一条（标题/经过/想法，scope 自动 bili）；不写路径/令牌。';
// P53-R10（registry 36）在 bili-tools 追加的音乐材料行；反推 v31 时一并去掉。
const R10_BULLET = '\n- 音乐材料：video_cli(command="music", args=["--materials","BV…"]) 拿标题/简介/标签/字幕或 Demucs 歌词；听懂 ≤500 字写回短时（--note），不编歌名/歌手、没听清直说。';
const oldBiliTools = newBiliTools.replace(NEW_BULLET, '').replace(R10_BULLET, '');

ok(REGISTRY_VERSION >= 32, 'registry >= 32', String(REGISTRY_VERSION));
ok(newBiliTools.includes('看完写一句') && newBiliTools.includes('home_memory_deep(add-long)'), 'bili-tools 出厂正文含“看完写一句”');
ok(newBiliTools.includes('不写路径/令牌'), 'bili-tools 提醒不写路径/令牌');
ok(oldBiliTools !== newBiliTools && oldBiliTools.length + NEW_BULLET.length + R10_BULLET.length === newBiliTools.length, '能反推 v31 出厂正文');

const sha = (body) => crypto.createHash('sha256').update(String(body ?? '')).digest('hex');
ok(sha(oldBiliTools) === LEGACY_V31_BODY_HASHES['bili-tools'], 'bili-tools v31 hash 对得上');

const MAIN_LAYOUT = ['self-who', 'self-unity', 'main-checklist'];
const BILI_LAYOUT = ['self-who', 'bili-tools', 'bili-framework', 'bili-tools', 'custom-bili'];
const CUSTOM_FRAMEWORK = '【B站 框架】主人改过的框架，迁移不许动。';
const CUSTOM_BILLI_TOOLS = `${oldBiliTools}\n（主人自己加的一句）`;
const store = {
  version: 4,
  registryVersion: 31,
  updatedAt: '2026-12-05T00:00:00.000Z',
  layout: { main: [...MAIN_LAYOUT], qq: [], bili: [...BILI_LAYOUT], work: [], paint: [] },
  segments: {
    // 逐字等于 v31 出厂 → 应删，让 v32 新正文生效。
    'bili-tools': { body: oldBiliTools, updatedAt: '2026-12-05T00:00:00.000Z' },
    // 主人改过 → 逐字保留。
    'bili-framework': { body: CUSTOM_FRAMEWORK, updatedAt: '2026-12-05T00:00:00.000Z' },
    'custom-bili': { title: '自定义段', scope: 'bili', body: '【自定义】保留', inject: 'inline' },
  },
  defaults: {},
  languageMode: { qq: 'scene', bili: 'sim' },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p52-v32-'));
const file = path.join(tmp, 'prompt-modules.json');
const originalText = `${JSON.stringify(store, null, 2)}\n`;
fs.writeFileSync(file, originalText);

// 第二个夹具：主人改过 bili-tools 的覆盖，迁移后逐字保留。
const tmpEdited = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p52-v32-edited-'));
const editedStore = JSON.parse(JSON.stringify(store));
editedStore.segments['bili-tools'] = { body: CUSTOM_BILLI_TOOLS, updatedAt: '2026-12-05T00:00:00.000Z' };
const editedFile = path.join(tmpEdited, 'prompt-modules.json');
fs.writeFileSync(editedFile, `${JSON.stringify(editedStore, null, 2)}\n`);

try {
  // 1) dry-run：只算不写
  {
    const r = migratePromptModules(tmp, { dryRun: true });
    ok(r.ok === true && r.dryRun === true, 'dry-run ok');
    ok(r.from === 31 && r.to === REGISTRY_VERSION, 'dry-run 31→当前', `${r.from}->${r.to}`);
    ok(r.removedOverrides.includes('bili-tools'), 'dry-run 识别 v31 出厂 bili-tools 覆盖');
    ok(r.keptOverrides.includes('bili-framework') && r.keptOverrides.includes('custom-bili'), 'dry-run 保留用户改过的正文');
    ok(fs.readFileSync(file, 'utf8') === originalText, 'dry-run 不写盘');
    ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v31.bak')), 'dry-run 不写备份');
  }

  // 2) 真迁移
  {
    const r = migratePromptModules(tmp);
    ok(r.ok === true && r.from === 31 && r.to === REGISTRY_VERSION, 'migrate 31→当前');
    ok(fs.existsSync(path.join(tmp, 'prompt-modules.v31.bak')), '迁移前留 v31 备份');
    const backup = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.v31.bak'), 'utf8'));
    ok(backup.registryVersion === 31 && JSON.stringify(backup) === JSON.stringify(store), '备份是迁移前原样');

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok(raw.registryVersion === REGISTRY_VERSION, '写回当前 registry', String(raw.registryVersion));
    ok(!('bili-tools' in raw.segments), 'v31 出厂的 bili-tools 覆盖已清');
    ok(raw.segments['bili-framework']?.body === CUSTOM_FRAMEWORK, '用户改过的 bili-framework 逐字保留');
    ok(raw.segments['custom-bili']?.body === '【自定义】保留', '自定义段逐字保留');
    ok(raw.layout.main.join(',') === MAIN_LAYOUT.join(','), 'main 布局保序不变', raw.layout.main.join(','));
    ok(raw.layout.bili.join(',') === ['self-who', 'bili-tools', 'bili-framework', 'custom-bili'].join(','),
      'bili 布局只去重保序', raw.layout.bili.join(','));
    ok(raw.layout.qq.length === 0 && raw.layout.work.length === 0, '空布局仍空');
    ok(raw.languageMode?.qq === 'scene' && raw.languageMode?.bili === 'sim', 'languageMode 保留');
    ok(raw.updatedAt && raw.updatedAt !== store.updatedAt, 'updatedAt 已更新');
  }

  // 3) 再读：新出厂正文生效；改过的段仍是自定义
  {
    const read = readPromptModules(tmp);
    ok(read.registryVersion === REGISTRY_VERSION, '再读当前 registry');
    const biliTools = String(findSegmentDef('bili-tools')?.factoryBody ?? '');
    ok(biliTools.includes('看完写一句'), '新 bili-tools 正文含“看完写一句”');
    ok(read.segments['bili-framework']?.body === CUSTOM_FRAMEWORK, '再读用户框架仍保留');
  }

  // 4) 幂等
  {
    const before = fs.readFileSync(file, 'utf8');
    const again = migratePromptModules(tmp);
    ok(again.ok === true && again.alreadyCurrent === true, '再次迁移 alreadyCurrent');
    ok(fs.readFileSync(file, 'utf8') === before, '幂等：文件不再变化');
  }

  // 5) 主人改过的 bili-tools 不被清
  {
    const r = migratePromptModules(tmpEdited);
    ok(r.ok === true && r.from === 31 && r.to === REGISTRY_VERSION, 'edited migrate 31→当前');
    const raw = JSON.parse(fs.readFileSync(editedFile, 'utf8'));
    ok(raw.segments['bili-tools']?.body === CUSTOM_BILLI_TOOLS, '用户改过的 bili-tools 逐字保留');
    ok(!r.removedOverrides.includes('bili-tools'), '用户改过的 bili-tools 不记为删除');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmpEdited, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-migration-v32 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-migration-v32 通过');
