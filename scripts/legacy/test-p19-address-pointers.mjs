// P19-R1：项目地图/框架/工具地址化——内容、运行时跳过、预览展开、清单地址、迁移。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION, findSegmentDef, listPromptSegments, promptModulesPath, readPromptModules,
} from './prompt-modules-v38.mjs';
import { TYPE_SPECS, normalizePromptRef, promptAddress } from './prompt-types-v38.mjs';
import { composePrompt } from './prompt-compose-v38.mjs';
import { planFor } from './prompt-plan-v38.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const ADDRESSES = {
  'project-map': 'home://prompt/project-map',
  'main-framework': 'home://prompt/main-framework',
  'main-tools': 'home://prompt/main-tools',
  'qq-framework': 'home://prompt/qq-framework',
  'qq-tools': 'home://prompt/qq-tools',
  'bili-framework': 'home://prompt/bili-framework',
  'bili-tools': 'home://prompt/bili-tools',
  'work-framework': 'home://prompt/work-framework',
  'work-tools': 'home://prompt/work-tools',
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p19-address-'));
try {
  ok(REGISTRY_VERSION >= 30, 'registry 30', String(REGISTRY_VERSION));
  ok(PROMPT_SEGMENTS.length === 111, '注册表 111 段', String(PROMPT_SEGMENTS.length));
  ok(DEFAULT_LAYOUTS.work.includes('work-tools') && DEFAULT_LAYOUTS.work.length === 23, '工作布局 23 段含 work-tools');
  ok(TYPE_SPECS['work-tools']?.type === 1, 'work-tools 是类型 1');

  for (const [id, address] of Object.entries(ADDRESSES)) {
    const def = findSegmentDef(id);
    ok(def?.inject === 'address', `${id} inject=address`, String(def?.inject));
    ok(promptAddress(id) === address, `${id} 地址 ${address}`);
  }
  const map = String(findSegmentDef('project-map')?.factoryBody ?? '');
  for (const text of ['角色卡', '内心', '技巧', '语言模式', '信箱', '短时', '长时', '关键', '怎么选', '索引只是目录']) {
    ok(map.includes(text), `项目地图含 ${text}`);
  }
  for (const id of ['main-checklist', 'qq-checklist', 'bili-checklist', 'work-checklist']) {
    const body = String(findSegmentDef(id)?.factoryBody ?? '');
    ok(body.includes('home://prompt/project-map'), `${id} 含项目地图地址`);
    ok(body.includes(`home://prompt/${id.replace('-checklist', '')}-framework`), `${id} 含本板块框架地址`);
  }

  const runtime = composePrompt({
    characterDir: tmp, scope: 'main', variant: 'bootstrap',
    providers: {}, ids: Object.keys(ADDRESSES), layout: Object.keys(ADDRESSES),
  });
  ok(runtime.ok === true && !runtime.text.includes('【项目地图】') && !runtime.text.includes('【主循环框架】'),
    '运行时不含地址段正文');
  const preview = composePrompt({
    characterDir: tmp, scope: 'main', variant: 'bootstrap', preview: true, includeText: true,
    providers: {}, ids: Object.keys(ADDRESSES), layout: Object.keys(ADDRESSES),
  });
  ok(preview.ok === true && preview.text.includes('【项目地图】') && preview.text.includes('角色卡'),
    '预览展开地址段全文');
  let addressParts = 0;
  for (const [scope, variant, ids] of [
    ['main', 'bootstrap', ['project-map', 'main-framework', 'main-tools']],
    ['qq', 'wake', ['project-map', 'qq-framework', 'qq-tools']],
    ['bili', 'wake', ['project-map', 'bili-framework', 'bili-tools']],
    ['work', 'execute', ['project-map', 'work-framework', 'work-tools']],
  ]) {
    const pv = composePrompt({
      characterDir: tmp, scope, variant, preview: true, includeText: true, providers: {}, ids, layout: ids,
    });
    addressParts += pv.parts.filter((part) => part.address === true).length;
  }
  ok(addressParts === 12, '四个板块预览共 12 段标 address（地图共享 4 次）');

  ok(normalizePromptRef('home://prompt/project-map') === 'project-map', '地址归一');
  ok(normalizePromptRef('project-map') === 'project-map', '裸 id 归一');
  const plan = planFor({ characterDir: tmp, platform: 'main', stage: 'bootstrap' });
  ok(plan.ok === true && plan.ids.includes('main-tools') && plan.ids.includes('spine-address-book'), '计划仍含工具/地址簿段');

  // 迁移：自定义 QQ checklist 追加地址，不丢原句。
  fs.writeFileSync(promptModulesPath(tmp), JSON.stringify({
    version: 4,
    registryVersion: 23,
    layout: {
      main: ['main-time'],
      qq: ['qq-time'],
      bili: ['bili-time'],
      work: ['work-time', 'work-framework'],
    },
    segments: {
      'qq-checklist': { body: '【必读清单】\n1) 我的自定义清单。', updatedAt: '2026-01-01T00:00:00.000Z' },
    },
    defaults: {},
  }, null, 2), 'utf8');
  const migrated = readPromptModules(tmp);
  ok(migrated.registryVersion >= 30, '旧 store 迁移到 30', String(migrated.registryVersion));
  const qqChecklist = String(migrated.segments?.['qq-checklist']?.body ?? '');
  ok(qqChecklist.includes('我的自定义清单') && qqChecklist.includes('home://prompt/qq-tools'), '自定义清单保留并追加地址');
  ok(migrated.layout.work.includes('work-tools'), '迁移补 work-tools');
  const listed = listPromptSegments(tmp, 'qq');
  ok(listed.segments.find((item) => item.id === 'qq-tools')?.address === 'home://prompt/qq-tools', '列表返回地址');

  const ui = fs.readFileSync('plugins/dsh-genzai-sim-agi/src-ui/08c-prompt-inject.js', 'utf8');
  const client = fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/client.js', 'utf8');
  for (const text of ['按需读', '实际按指针注入', 'home://prompt/']) {
    ok(ui.includes(text), `UI 源码含 ${text}`);
    ok(client.includes(text), `构建产物含 ${text}`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p19-address-pointers 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p19-address-pointers 通过');
