#!/usr/bin/env node
/**
 * P52-R5：registry 30 → 31 迁移。
 *
 * 钉住：只清逐字等于 v30 出厂的覆盖（self-unity/main-checklist/qq-checklist），
 *       用户改过的正文逐字保留；布局不变（只防御性去重）；写前留 prompt-modules.v30.bak；
 *       dry-run 不写；再次迁移 alreadyCurrent。
 * 运行：node scripts/test-prompt-migration-v31.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  REGISTRY_VERSION, findSegmentDef, migratePromptModules, readPromptModules,
} from './prompt-modules-v38.mjs';
import { LEGACY_V30_BODY_HASHES } from './prompt-legacy-v30.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const factoryBody = (id) => String(findSegmentDef(id)?.factoryBody ?? '');
const newSelfUnity = factoryBody('self-unity');
const newMainChecklist = factoryBody('main-checklist');
const newQqChecklist = factoryBody('qq-checklist');
// 从当前出厂正文反推 v30：先还原 v34 改掉的“看不到/申请”旧句，再剥掉 v31（输出纪律/先看 recent）
// 与 v35/v36/v37/v38 追加的行（当前最后 5 行：8)9)10)11)12)）。
const NEW_UNITY = '短时记忆按场合分开存，但最近动静会自动带给我；要看全文用工具；不要说自己看不到，也不要为读另一面去申请。';
const OLD_UNITY = '短时记忆按会话分开，是因为场合不同，不是分成五个人；要读另一边，走 home_memory_access / 信箱 / 命令，不假装自己亲眼看过。';
const NEW_ITEM = '别处最近动静会自动带；要看全文用工具；只有写/权限/跨面操作才问我的主循环，不说不看。';
const OLD_QQ_ITEM = '别处记忆读不到是隔离；我想读先 home_command(ask) 问我的主循环，不自己越界。';
const v31SelfUnity = newSelfUnity.replace(NEW_UNITY, OLD_UNITY);
const v31QqChecklist = newQqChecklist.replace(NEW_ITEM, OLD_QQ_ITEM);
const oldSelfUnity = v31SelfUnity.replace(/\n我的正文主人看不到[^\n]*$/, '');
const oldMainChecklist = newMainChecklist.split('\n').slice(0, -5).join('\n');
const oldQqChecklist = v31QqChecklist.split('\n').slice(0, -1).join('\n');

ok(REGISTRY_VERSION >= 31, 'registry >= 31', String(REGISTRY_VERSION));
ok(oldSelfUnity !== newSelfUnity && newSelfUnity.includes('我的正文主人看不到'), 'self-unity 出厂正文含输出纪律');
ok(newMainChecklist.includes('醒来先看【最近记忆】') && newMainChecklist.includes('不要只看“记忆有更新（+N）”'), 'main-checklist 含先看 recent');
ok(newQqChecklist.includes('我的正文主人看不到'), 'qq-checklist 含输出纪律');

// 反推正文必须与 v30 出厂 hash 表一致，否则迁移清不掉旧覆盖。
const sha = (body) => crypto.createHash('sha256').update(String(body)).digest('hex');
ok(sha(oldSelfUnity) === LEGACY_V30_BODY_HASHES['self-unity'], 'self-unity v30 hash 对得上');
ok(sha(oldMainChecklist) === LEGACY_V30_BODY_HASHES['main-checklist'], 'main-checklist v30 hash 对得上');
ok(sha(oldQqChecklist) === LEGACY_V30_BODY_HASHES['qq-checklist'], 'qq-checklist v30 hash 对得上');

const MAIN_LAYOUT = ['self-who', 'self-unity', 'main-time', 'main-head', 'main-checklist', 'custom-main'];
const QQ_LAYOUT = ['self-who', 'self-unity', 'qq-head', 'qq-checklist'];
const CUSTOM_MAIN_CHECKLIST = '【必读清单】\n1) 我自己改的清单，迁移不许动。\n8) 跨会话申请：自定义保留。';
const store = {
  version: 4,
  registryVersion: 30,
  updatedAt: '2026-12-04T00:00:00.000Z',
  layout: { main: [...MAIN_LAYOUT], qq: [...QQ_LAYOUT], bili: [], work: [], paint: [] },
  segments: {
    // 逐字等于 v30 出厂 → 应删，让 v31 新正文生效。
    'self-unity': { body: oldSelfUnity, updatedAt: '2026-12-04T00:00:00.000Z' },
    'qq-checklist': { body: oldQqChecklist, updatedAt: '2026-12-04T00:00:00.000Z' },
    // 主人改过 → 逐字保留。
    'main-checklist': { body: CUSTOM_MAIN_CHECKLIST, updatedAt: '2026-12-04T00:00:00.000Z' },
    'custom-main': { title: '自定义段', scope: 'main', body: '【自定义】保留', inject: 'inline' },
  },
  defaults: {},
  languageMode: { qq: 'scene', bili: 'sim' },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p52-v31-'));
const file = path.join(tmp, 'prompt-modules.json');
const originalText = `${JSON.stringify(store, null, 2)}\n`;
fs.writeFileSync(file, originalText);

try {
  // 1) dry-run：只算不写
  {
    const r = migratePromptModules(tmp, { dryRun: true });
    ok(r.ok === true && r.dryRun === true, 'dry-run ok');
    ok(r.from === 30 && r.to === REGISTRY_VERSION, 'dry-run 30→当前', `${r.from}->${r.to}`);
    ok(r.removedOverrides.includes('self-unity') && r.removedOverrides.includes('qq-checklist'), 'dry-run 识别旧出厂覆盖');
    ok(r.keptOverrides.includes('main-checklist') && r.keptOverrides.includes('custom-main'), 'dry-run 保留用户改过的正文');
    ok(fs.readFileSync(file, 'utf8') === originalText, 'dry-run 不写盘');
    ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v30.bak')), 'dry-run 不写备份');
  }

  // 2) 真迁移
  {
    const r = migratePromptModules(tmp);
    ok(r.ok === true && r.from === 30 && r.to === REGISTRY_VERSION, 'migrate 30→当前');
    ok(fs.existsSync(path.join(tmp, 'prompt-modules.v30.bak')), '迁移前留 v30 备份');
    const backup = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.v30.bak'), 'utf8'));
    ok(backup.registryVersion === 30 && JSON.stringify(backup) === JSON.stringify(store), '备份是迁移前原样');

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok(raw.registryVersion === REGISTRY_VERSION, '写回当前 registry', String(raw.registryVersion));
    ok(!('self-unity' in raw.segments), 'v30 出厂的 self-unity 覆盖已清');
    ok(!('qq-checklist' in raw.segments), 'v30 出厂的 qq-checklist 覆盖已清');
    ok(raw.segments['main-checklist']?.body === CUSTOM_MAIN_CHECKLIST, '用户改过的 main-checklist 逐字保留');
    ok(raw.segments['custom-main']?.body === '【自定义】保留', '自定义段逐字保留');
    ok(raw.layout.main.join(',') === MAIN_LAYOUT.join(','), 'main 布局保序不变', raw.layout.main.join(','));
    ok(raw.layout.qq.join(',') === QQ_LAYOUT.join(','), 'qq 布局保序不变', raw.layout.qq.join(','));
    ok(raw.layout.bili.length === 0 && raw.layout.work.length === 0, '空布局仍空');
    ok(raw.languageMode?.qq === 'scene' && raw.languageMode?.bili === 'sim', 'languageMode 保留');
    ok(raw.updatedAt && raw.updatedAt !== store.updatedAt, 'updatedAt 已更新');
  }

  // 3) 再读：新出厂正文生效；改过的清单仍是自定义
  {
    const read = readPromptModules(tmp);
    ok(read.registryVersion === REGISTRY_VERSION, '再读当前 registry');
    const selfUnity = String(findSegmentDef('self-unity')?.factoryBody ?? '');
    ok(selfUnity.includes('我的正文主人看不到'), '新 self-unity 正文含输出纪律');
    ok(read.layout.main[0] === 'self-who' && read.layout.main.includes('main-checklist'), '再读 main 布局仍在');
    ok(read.segments['main-checklist']?.body === CUSTOM_MAIN_CHECKLIST, '再读用户清单仍保留');
  }

  // 4) 幂等
  {
    const before = fs.readFileSync(file, 'utf8');
    const again = migratePromptModules(tmp);
    ok(again.ok === true && again.alreadyCurrent === true, '再次迁移 alreadyCurrent');
    ok(fs.readFileSync(file, 'utf8') === before, '幂等：文件不再变化');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-migration-v31 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-migration-v31 通过');
