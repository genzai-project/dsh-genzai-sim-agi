#!/usr/bin/env node
/**
 * P54-R4：registry 36 → 37 迁移。
 *
 * 钉住：只在 main-checklist / bili-checklist 各加一句「追问用 video_cli ask 取证据+关键帧」；
 *       只清逐字等于 v36 出厂的这 2 段覆盖，用户改过的正文逐字保留；
 *       不动布局（只防御性去重）；写前留 prompt-modules.v36.bak；dry-run 不写；再次迁移 alreadyCurrent。
 * 运行：node scripts/test-prompt-migration-v36.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  REGISTRY_VERSION, findSegmentDef, migratePromptModules, readPromptModules,
} from './prompt-modules-v38.mjs';
import { LEGACY_V36_BODY_HASHES } from './prompt-legacy-v36.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const factoryBody = (id) => String(findSegmentDef(id)?.factoryBody ?? '');
const sha = (body) => crypto.createHash('sha256').update(String(body ?? '')).digest('hex');

const V37_MAIN_ITEM = '11) 想追问某分钟/为什么笑/两版对比，用 video_cli ask 取证据+关键帧，自己回答；不编画面里没有的。';
const V37_BILI_ITEM = '7) 想追问某分钟/为什么笑/两版对比，用 video_cli ask 取证据+关键帧，自己回答；不编画面里没有的。';
// P54-R14（registry 38）又在两份清单各加了一句 home_music；反推 v36 时先去掉。
const V38_MAIN_ITEM = '12) 深度听音乐/念笔记用 home_music；第一次会等约 43 秒，用完自动卸。';
const V38_BILI_ITEM = '8) 深度听音乐/念笔记用 home_music；第一次会等约 43 秒，用完自动卸。';

const newMainChecklist = factoryBody('main-checklist');
const newBiliChecklist = factoryBody('bili-checklist');
const v37MainChecklist = newMainChecklist.replace(`\n${V38_MAIN_ITEM}`, '');
const v37BiliChecklist = newBiliChecklist.replace(`\n${V38_BILI_ITEM}`, '');
const oldMainChecklist = v37MainChecklist.replace(`\n${V37_MAIN_ITEM}`, '');
const oldBiliChecklist = v37BiliChecklist.replace(`\n${V37_BILI_ITEM}`, '');

ok(REGISTRY_VERSION >= 37, 'registry >= 37', String(REGISTRY_VERSION));
ok(newMainChecklist.includes(V37_MAIN_ITEM), 'main-checklist 出厂含 video_cli ask');
ok(newBiliChecklist.includes(V37_BILI_ITEM), 'bili-checklist 出厂含 video_cli ask');
ok(oldMainChecklist !== newMainChecklist && oldBiliChecklist !== newBiliChecklist, '能反推 v36 正文');
ok(sha(oldMainChecklist) === LEGACY_V36_BODY_HASHES['main-checklist'], 'main-checklist v36 hash 对得上');
ok(sha(oldBiliChecklist) === LEGACY_V36_BODY_HASHES['bili-checklist'], 'bili-checklist v36 hash 对得上');

const store = {
  version: 4,
  registryVersion: 36,
  updatedAt: '2026-12-05T00:00:00.000Z',
  layout: {
    main: ['self-who', 'main-checklist', 'main-checklist', 'custom-main'],
    qq: ['qq-checklist'],
    bili: ['bili-checklist', 'bili-tools'],
    work: [],
    paint: [],
  },
  segments: {
    // 逐字等于 v36 出厂 → 应删，让 v37 新正文生效。
    'main-checklist': { body: oldMainChecklist, updatedAt: '2026-12-05T00:00:00.000Z' },
    'bili-checklist': { body: oldBiliChecklist, updatedAt: '2026-12-05T00:00:00.000Z' },
    // 不在本次范围 → 逐字保留。
    'bili-tools': { body: '【B站 工具速查】主人手改过，迁移不许动。', updatedAt: '2026-12-05T00:00:00.000Z' },
    'custom-main': { title: '自定义主循环段', scope: 'main', body: '【自定义】保留', inject: 'inline' },
  },
  defaults: {},
  languageMode: { qq: 'scene', bili: 'sim' },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p54-v36-'));
const file = path.join(tmp, 'prompt-modules.json');
const originalText = `${JSON.stringify(store, null, 2)}\n`;
fs.writeFileSync(file, originalText);

const tmpEdited = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p54-v36-edited-'));
const editedStore = JSON.parse(JSON.stringify(store));
editedStore.segments['main-checklist'] = {
  body: `${oldMainChecklist}\n（主人自己加的一句）`, updatedAt: '2026-12-05T00:00:00.000Z',
};
const editedFile = path.join(tmpEdited, 'prompt-modules.json');
fs.writeFileSync(editedFile, `${JSON.stringify(editedStore, null, 2)}\n`);

try {
  // 1) dry-run：只算不写
  {
    const r = migratePromptModules(tmp, { dryRun: true });
    ok(r.ok === true && r.dryRun === true, 'dry-run ok');
    ok(r.from === 36 && r.to === REGISTRY_VERSION, 'dry-run 36→当前', `${r.from}->${r.to}`);
    for (const id of ['main-checklist', 'bili-checklist']) {
      ok(r.removedOverrides.includes(id), `dry-run 识别 v36 出厂覆盖 ${id}`);
    }
    ok(r.keptOverrides.includes('bili-tools') && r.keptOverrides.includes('custom-main'),
      'dry-run 不动 bili-tools 与自定义段');
    ok(fs.readFileSync(file, 'utf8') === originalText, 'dry-run 不写盘');
    ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v36.bak')), 'dry-run 不写备份');
  }

  // 2) 真迁移
  {
    const r = migratePromptModules(tmp);
    ok(r.ok === true && r.from === 36 && r.to === REGISTRY_VERSION, 'migrate 36→当前');
    ok(fs.existsSync(path.join(tmp, 'prompt-modules.v36.bak')), '迁移前留 v36 备份');
    const backup = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.v36.bak'), 'utf8'));
    ok(backup.registryVersion === 36 && JSON.stringify(backup) === JSON.stringify(store),
      '备份是迁移前原样');

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok(raw.registryVersion === REGISTRY_VERSION, '写回当前 registry', String(raw.registryVersion));
    for (const id of ['main-checklist', 'bili-checklist']) {
      ok(!(id in raw.segments), `v36 出厂覆盖已清 ${id}`);
    }
    ok(raw.segments['bili-tools']?.body === store.segments['bili-tools'].body, 'B站 bili-tools 逐字保留');
    ok(raw.segments['custom-main']?.body === store.segments['custom-main'].body, '自定义段逐字保留');
    ok(raw.layout.main.join(',') === ['self-who', 'main-checklist', 'custom-main'].join(','),
      'main 布局只去重保序', raw.layout.main.join(','));
    ok(raw.layout.bili.join(',') === 'bili-checklist,bili-tools', 'bili 布局未动');
    ok(raw.layout.work.length === 0 && raw.layout.paint.length === 0, '空布局仍空');
    ok(raw.languageMode?.qq === 'scene' && raw.languageMode?.bili === 'sim', 'languageMode 保留');
    ok(raw.updatedAt && raw.updatedAt !== store.updatedAt, 'updatedAt 已更新');
  }

  // 3) 再读：新出厂正文生效
  {
    const read = readPromptModules(tmp);
    ok(read.registryVersion === REGISTRY_VERSION, '再读当前 registry');
    ok(String(findSegmentDef('main-checklist')?.factoryBody ?? '').includes(V37_MAIN_ITEM), '新 main-checklist 生效（含 ask）');
    ok(String(findSegmentDef('bili-checklist')?.factoryBody ?? '').includes(V37_BILI_ITEM), '新 bili-checklist 生效（含 ask）');
    ok(read.segments['bili-tools']?.body === store.segments['bili-tools'].body, '再读 B站 覆盖仍保留');
  }

  // 4) 幂等
  {
    const before = fs.readFileSync(file, 'utf8');
    const again = migratePromptModules(tmp);
    ok(again.ok === true && again.alreadyCurrent === true, '再次迁移 alreadyCurrent');
    ok(fs.readFileSync(file, 'utf8') === before, '幂等：文件不再变化');
  }

  // 5) 主人改过的 main-checklist 不被清
  {
    const r = migratePromptModules(tmpEdited);
    ok(r.ok === true && r.from === 36 && r.to === REGISTRY_VERSION, 'edited migrate 36→当前');
    const raw = JSON.parse(fs.readFileSync(editedFile, 'utf8'));
    ok(String(raw.segments['main-checklist']?.body ?? '').includes('（主人自己加的一句）'),
      '用户改过的 main-checklist 保留用户追加句');
    ok(!r.removedOverrides.includes('main-checklist'), '用户改过的 main-checklist 不记为删除');
    ok(r.removedOverrides.includes('bili-checklist'), '其余 v36 出厂覆盖照常清');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmpEdited, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-migration-v36 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-migration-v36 通过');
