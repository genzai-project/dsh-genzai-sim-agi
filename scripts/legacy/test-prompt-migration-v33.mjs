#!/usr/bin/env node
/**
 * P52-R12：registry 32 → 33 迁移。
 *
 * 钉住：只在 qq-expression 加去八股提醒；只清逐字等于 v32 出厂的 qq-expression 覆盖，
 *       用户改过的正文逐字保留；不动 B站 bili-tools、不动退役段；布局只防御性去重；
 *       写前留 prompt-modules.v32.bak；dry-run 不写；再次迁移 alreadyCurrent。
 * 运行：node scripts/test-prompt-migration-v33.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  REGISTRY_VERSION, findSegmentDef, migratePromptModules, readPromptModules,
} from './prompt-modules-v38.mjs';
import { LEGACY_V32_BODY_HASHES } from './prompt-legacy-v32.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const factoryBody = (id) => String(findSegmentDef(id)?.factoryBody ?? '');
const newExpression = factoryBody('qq-expression');
const NEW_LINE = '- 少说“这个我记下了/稳稳接住/收到”这类八股，直接说事；不要为了温柔而套话。';
const oldExpression = newExpression.replace(`\n${NEW_LINE}`, '');
const sha = (body) => crypto.createHash('sha256').update(String(body ?? '')).digest('hex');

ok(REGISTRY_VERSION >= 33, 'registry 33+', String(REGISTRY_VERSION));
ok(newExpression.includes(NEW_LINE), 'qq-expression 出厂正文有去八股提醒');
ok(newExpression.includes('直接说事') && newExpression.includes('不要为了温柔而套话'),
  '提醒直接说事/不套话');
ok(oldExpression !== newExpression && oldExpression.length < newExpression.length, '能反推 v32 出厂正文');
ok(sha(oldExpression) === LEGACY_V32_BODY_HASHES['qq-expression'], 'qq-expression v32 hash 对得上');

const MAIN_LAYOUT = ['self-who', 'self-unity', 'main-checklist'];
const QQ_LAYOUT = ['qq-expression', 'qq-expression', 'custom-qq'];
const BILI_TOOLS_CUSTOM = '【B站 工具速查】主人手改过，迁移不许动。';
const CUSTOM_QQ = '【自定义 QQ 段】保留';
const store = {
  version: 4,
  registryVersion: 32,
  updatedAt: '2026-12-05T00:00:00.000Z',
  layout: { main: [...MAIN_LAYOUT], qq: [...QQ_LAYOUT], bili: ['bili-tools'], work: [], paint: [] },
  segments: {
    // 逐字等于 v32 出厂 → 应删，让 v33 新正文生效。
    'qq-expression': { body: oldExpression, updatedAt: '2026-12-05T00:00:00.000Z' },
    // B站 段不在本次迁移范围 → 逐字保留。
    'bili-tools': { body: BILI_TOOLS_CUSTOM, updatedAt: '2026-12-05T00:00:00.000Z' },
    'custom-qq': { title: '自定义 QQ 段', scope: 'qq', body: CUSTOM_QQ, inject: 'inline' },
  },
  defaults: {},
  languageMode: { qq: 'scene', bili: 'sim' },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p52-v33-'));
const file = path.join(tmp, 'prompt-modules.json');
const originalText = `${JSON.stringify(store, null, 2)}\n`;
fs.writeFileSync(file, originalText);

// 第二个夹具：主人改过 qq-expression 的覆盖，迁移后逐字保留。
const tmpEdited = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p52-v33-edited-'));
const editedStore = JSON.parse(JSON.stringify(store));
editedStore.segments['qq-expression'] = {
  body: `${oldExpression}\n（主人自己加的一句）`, updatedAt: '2026-12-05T00:00:00.000Z',
};
const editedFile = path.join(tmpEdited, 'prompt-modules.json');
fs.writeFileSync(editedFile, `${JSON.stringify(editedStore, null, 2)}\n`);

try {
  // 1) dry-run：只算不写
  {
    const r = migratePromptModules(tmp, { dryRun: true });
    ok(r.ok === true && r.dryRun === true, 'dry-run ok');
    ok(r.from === 32 && r.to === REGISTRY_VERSION, 'dry-run 32→当前', `${r.from}->${r.to}`);
    ok(r.removedOverrides.includes('qq-expression'), 'dry-run 识别 v32 出厂 qq-expression 覆盖');
    ok(r.keptOverrides.includes('bili-tools') && r.keptOverrides.includes('custom-qq'),
      'dry-run 不动 B站 bili-tools 与自定义段');
    ok(fs.readFileSync(file, 'utf8') === originalText, 'dry-run 不写盘');
    ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v32.bak')), 'dry-run 不写备份');
  }

  // 2) 真迁移
  {
    const r = migratePromptModules(tmp);
    ok(r.ok === true && r.from === 32 && r.to === REGISTRY_VERSION, 'migrate 32→当前');
    ok(fs.existsSync(path.join(tmp, 'prompt-modules.v32.bak')), '迁移前留 v32 备份');
    const backup = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.v32.bak'), 'utf8'));
    ok(backup.registryVersion === 32 && JSON.stringify(backup) === JSON.stringify(store),
      '备份是迁移前原样');

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok(raw.registryVersion === REGISTRY_VERSION, '写回当前 registry', String(raw.registryVersion));
    ok(!('qq-expression' in raw.segments), 'v32 出厂的 qq-expression 覆盖已清');
    ok(raw.segments['bili-tools']?.body === BILI_TOOLS_CUSTOM, 'B站 bili-tools 逐字保留');
    ok(raw.segments['custom-qq']?.body === CUSTOM_QQ, '自定义段逐字保留');
    ok(raw.layout.main.join(',') === MAIN_LAYOUT.join(','), 'main 布局保序不变', raw.layout.main.join(','));
    ok(raw.layout.qq.join(',') === ['qq-expression', 'custom-qq'].join(','),
      'qq 布局只去重保序', raw.layout.qq.join(','));
    ok(raw.layout.bili.join(',') === 'bili-tools', 'bili 布局未动');
    ok(raw.layout.work.length === 0 && raw.layout.paint.length === 0, '空布局仍空');
    ok(raw.languageMode?.qq === 'scene' && raw.languageMode?.bili === 'sim', 'languageMode 保留');
    ok(raw.updatedAt && raw.updatedAt !== store.updatedAt, 'updatedAt 已更新');
  }

  // 3) 再读：新出厂正文生效；退役段没被复活
  {
    const read = readPromptModules(tmp);
    ok(read.registryVersion === REGISTRY_VERSION, '再读当前 registry');
    const expr = String(findSegmentDef('qq-expression')?.factoryBody ?? '');
    ok(expr.includes(NEW_LINE), '新 qq-expression 正文含去八股提醒');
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

  // 5) 主人改过的 qq-expression 不被清
  {
    const r = migratePromptModules(tmpEdited);
    ok(r.ok === true && r.from === 32 && r.to === REGISTRY_VERSION, 'edited migrate 32→当前');
    const raw = JSON.parse(fs.readFileSync(editedFile, 'utf8'));
    ok(raw.segments['qq-expression']?.body === editedStore.segments['qq-expression'].body,
      '用户改过的 qq-expression 逐字保留');
    ok(!r.removedOverrides.includes('qq-expression'), '用户改过的 qq-expression 不记为删除');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmpEdited, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-migration-v33 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-migration-v33 通过');
