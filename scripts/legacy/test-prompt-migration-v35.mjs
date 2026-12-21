#!/usr/bin/env node
/**
 * P53-R6：registry 34 → 35 迁移。
 *
 * 钉住：只在 main-checklist / bili-checklist 各加一句 video_cli 与 bili_cli 的分工；
 *       只清逐字等于 v34 出厂的这 2 段覆盖，用户改过的正文逐字保留；
 *       不动 bili-tools、不动退役段、不改布局（只防御性去重）；
 *       写前留 prompt-modules.v34.bak；dry-run 不写；再次迁移 alreadyCurrent。
 * 运行：node scripts/test-prompt-migration-v35.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  REGISTRY_VERSION, findSegmentDef, migratePromptModules, readPromptModules,
} from './prompt-modules-v38.mjs';
import { LEGACY_V34_BODY_HASHES } from './prompt-legacy-v34.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const factoryBody = (id) => String(findSegmentDef(id)?.factoryBody ?? '');
const sha = (body) => crypto.createHash('sha256').update(String(body ?? '')).digest('hex');

const NEW_MAIN_ITEM = '10) 看/听/识曲可用 video_cli；B站 互动仍走 bili_cli。';
const NEW_BILI_ITEM = '5) 听音频/识曲/音乐材料用 video_cli；B站 操作仍走 bili_cli，不混用。';
// P54-R4（registry 37）又在两份清单各加了一句追问；反推 v36 时先去掉。
const V37_MAIN_ITEM = '11) 想追问某分钟/为什么笑/两版对比，用 video_cli ask 取证据+关键帧，自己回答；不编画面里没有的。';
const V37_BILI_ITEM = '7) 想追问某分钟/为什么笑/两版对比，用 video_cli ask 取证据+关键帧，自己回答；不编画面里没有的。';
// P54-R14（registry 38）又加了一句 home_music；反推 v34 时先去掉。
const V38_MAIN_ITEM = '12) 深度听音乐/念笔记用 home_music；第一次会等约 43 秒，用完自动卸。';
const V38_BILI_ITEM = '8) 深度听音乐/念笔记用 home_music；第一次会等约 43 秒，用完自动卸。';
// R10 把出厂正文又加了一句；这里先把 v37 反推回 v36，再把 v36 反推回 v35，得到 v34 夹具。
const V36_MAIN_ITEM = '10) 看/听/识曲/音乐材料用 video_cli（音乐材料用 music --materials）；B站 互动仍走 bili_cli；听懂 ≤500 字只引材料、不编。';
const V36_BILI_ITEM5 = '5) 听音频/识曲/音乐材料用 video_cli（music --materials）；B站 操作仍走 bili_cli，不混用。';
const V36_BILI_ITEM6 = '6) 有 AI 歌材料时写 ≤500 字“听懂了什么”：只引材料、没听清直说、不编歌名/歌手；深看再 home_memory_deep(add-long)。';

const factoryMainV37 = factoryBody('main-checklist').replace(`\n${V38_MAIN_ITEM}`, '');
const factoryBiliV37 = factoryBody('bili-checklist').replace(`\n${V38_BILI_ITEM}`, '');
const newMainChecklist = factoryMainV37.replace(`\n${V37_MAIN_ITEM}`, '');
const newBiliChecklist = factoryBiliV37.replace(`\n${V37_BILI_ITEM}`, '');
const v35MainChecklist = newMainChecklist.replace(V36_MAIN_ITEM, NEW_MAIN_ITEM);
const v35BiliChecklist = newBiliChecklist.replace(V36_BILI_ITEM5, NEW_BILI_ITEM).replace(`\n${V36_BILI_ITEM6}`, '');
const oldMainChecklist = v35MainChecklist.replace(`\n${NEW_MAIN_ITEM}`, '');
const oldBiliChecklist = v35BiliChecklist.replace(`\n${NEW_BILI_ITEM}`, '');

ok(REGISTRY_VERSION >= 35, 'registry >= 35', String(REGISTRY_VERSION));
ok(v35MainChecklist.includes(NEW_MAIN_ITEM), 'main-checklist 出厂含 video_cli 分工');
ok(v35BiliChecklist.includes(NEW_BILI_ITEM), 'bili-checklist 出厂含 video_cli 分工');
ok(oldMainChecklist !== newMainChecklist && oldBiliChecklist !== newBiliChecklist, '能反推 v34 正文');
ok(sha(oldMainChecklist) === LEGACY_V34_BODY_HASHES['main-checklist'], 'main-checklist v34 hash 对得上');
ok(sha(oldBiliChecklist) === LEGACY_V34_BODY_HASHES['bili-checklist'], 'bili-checklist v34 hash 对得上');

const MAIN_LAYOUT = ['self-who', 'main-checklist', 'main-checklist', 'custom-main'];
const BILI_LAYOUT = ['bili-checklist', 'bili-tools'];
const BILI_TOOLS_CUSTOM = '【B站 工具速查】主人手改过，迁移不许动。';
const CUSTOM_MAIN = '【自定义主循环段】保留';
const store = {
  version: 4,
  registryVersion: 34,
  updatedAt: '2026-12-05T00:00:00.000Z',
  layout: {
    main: [...MAIN_LAYOUT],
    qq: ['qq-checklist'],
    bili: [...BILI_LAYOUT],
    work: [],
    paint: [],
  },
  segments: {
    // 逐字等于 v34 出厂 → 应删，让 v35 新正文生效。
    'main-checklist': { body: oldMainChecklist, updatedAt: '2026-12-05T00:00:00.000Z' },
    'bili-checklist': { body: oldBiliChecklist, updatedAt: '2026-12-05T00:00:00.000Z' },
    // 不在本次范围 → 逐字保留。
    'bili-tools': { body: BILI_TOOLS_CUSTOM, updatedAt: '2026-12-05T00:00:00.000Z' },
    'custom-main': { title: '自定义主循环段', scope: 'main', body: CUSTOM_MAIN, inject: 'inline' },
  },
  defaults: {},
  languageMode: { qq: 'scene', bili: 'sim' },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p53-v35-'));
const file = path.join(tmp, 'prompt-modules.json');
const originalText = `${JSON.stringify(store, null, 2)}\n`;
fs.writeFileSync(file, originalText);

// 第二个夹具：主人改过 main-checklist，迁移后逐字保留。
const tmpEdited = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p53-v35-edited-'));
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
    ok(r.from === 34 && r.to === REGISTRY_VERSION, 'dry-run 34→当前', `${r.from}->${r.to}`);
    for (const id of ['main-checklist', 'bili-checklist']) {
      ok(r.removedOverrides.includes(id), `dry-run 识别 v34 出厂覆盖 ${id}`);
    }
    ok(r.keptOverrides.includes('bili-tools') && r.keptOverrides.includes('custom-main'),
      'dry-run 不动 bili-tools 与自定义段');
    ok(fs.readFileSync(file, 'utf8') === originalText, 'dry-run 不写盘');
    ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v34.bak')), 'dry-run 不写备份');
  }

  // 2) 真迁移
  {
    const r = migratePromptModules(tmp);
    ok(r.ok === true && r.from === 34 && r.to === REGISTRY_VERSION, 'migrate 34→当前');
    ok(fs.existsSync(path.join(tmp, 'prompt-modules.v34.bak')), '迁移前留 v34 备份');
    const backup = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.v34.bak'), 'utf8'));
    ok(backup.registryVersion === 34 && JSON.stringify(backup) === JSON.stringify(store),
      '备份是迁移前原样');

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok(raw.registryVersion === REGISTRY_VERSION, '写回当前 registry', String(raw.registryVersion));
    for (const id of ['main-checklist', 'bili-checklist']) {
      ok(!(id in raw.segments), `v34 出厂覆盖已清 ${id}`);
    }
    ok(raw.segments['bili-tools']?.body === BILI_TOOLS_CUSTOM, 'B站 bili-tools 逐字保留');
    ok(raw.segments['custom-main']?.body === CUSTOM_MAIN, '自定义段逐字保留');
    ok(raw.layout.main.join(',') === ['self-who', 'main-checklist', 'custom-main'].join(','),
      'main 布局只去重保序', raw.layout.main.join(','));
    ok(raw.layout.bili.join(',') === 'bili-checklist,bili-tools', 'bili 布局未动');
    ok(raw.layout.work.length === 0 && raw.layout.paint.length === 0, '空布局仍空');
    ok(raw.languageMode?.qq === 'scene' && raw.languageMode?.bili === 'sim', 'languageMode 保留');
    ok(raw.updatedAt && raw.updatedAt !== store.updatedAt, 'updatedAt 已更新');
  }

  // 3) 再读：新出厂正文生效；退役段没被复活
  {
    const read = readPromptModules(tmp);
    ok(read.registryVersion === REGISTRY_VERSION, '再读当前 registry');
    const factoryMain = String(findSegmentDef('main-checklist')?.factoryBody ?? '');
    const factoryBili = String(findSegmentDef('bili-checklist')?.factoryBody ?? '');
    ok(factoryMain.includes(V36_MAIN_ITEM), '新 main-checklist 生效（含 R10 音乐材料）');
    ok(factoryBili.includes(V36_BILI_ITEM5) && factoryBili.includes(V36_BILI_ITEM6), '新 bili-checklist 生效（含 R10 音乐材料）');
    ok(read.segments['bili-tools']?.body === BILI_TOOLS_CUSTOM, '再读 B站 覆盖仍保留');
    ok(findSegmentDef('main-tick-steps')?.retired === true, '退役段仍是 retired（没被复活）');
  }

  // 4) 幂等
  {
    const before = fs.readFileSync(file, 'utf8');
    const again = migratePromptModules(tmp);
    ok(again.ok === true && again.alreadyCurrent === true, '再次迁移 alreadyCurrent');
    ok(fs.readFileSync(file, 'utf8') === before, '幂等：文件不再变化');
  }

  // 5) 主人改过的 main-checklist 不被清（旧 P26 修复可能顺手重编号，但用户追加句必须留）
  {
    const r = migratePromptModules(tmpEdited);
    ok(r.ok === true && r.from === 34 && r.to === REGISTRY_VERSION, 'edited migrate 34→当前');
    const raw = JSON.parse(fs.readFileSync(editedFile, 'utf8'));
    ok(String(raw.segments['main-checklist']?.body ?? '').includes('（主人自己加的一句）'),
      '用户改过的 main-checklist 保留用户追加句');
    ok(!r.removedOverrides.includes('main-checklist'), '用户改过的 main-checklist 不记为删除');
    ok(r.removedOverrides.includes('bili-checklist'), '其余 v34 出厂覆盖照常清');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmpEdited, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-migration-v35 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-migration-v35 通过');
