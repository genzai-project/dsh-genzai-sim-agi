// P45-R9：registry 29 → 30 迁移测试。
// 覆盖：五面九节重排、5 个 spine 段补进非空布局、11 个退役段撤出布局但定义/覆盖保留、
//       旧出厂 spine 覆盖按 hash 清理、6 段自定义逐字保留、空布局不补、备份、dry-run、幂等。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION, RETIRED_SEGMENT_IDS,
  SPINE_LAYOUTS, SPINE_SEGMENTS, findSegmentDef, migratePromptModules, readPromptModules,
} from './prompt-modules-v38.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const CUSTOM = {
  'main-head': '【主循环身份】我是自定义的主循环头；测试逐字保留。',
  'main-pointer': '【思维循环】自定义地址簿正文；退役后仍留在 store，不静默丢。',
  'qq-tools': '【QQ 工具速查】3506 字详细版底稿；测试保留。',
  'bili-materials': '【资料】角色卡 home://character-card｜技巧 home://skills/index。',
  // 含 P26 标记行，确认迁移不会重复追加；正文逐字不变。
  'qq-checklist': '【必读清单】\n1) 留意我的主循环给我的信。\n2) 不猜。\n8) 别处记忆读不到是隔离；想读先 home_command(ask)。',
  'main-checklist': '【必读清单】\n1) 内心至少动两项。\n2) 目标 payload 全字段保留。\n8) 跨会话申请：home_memory_access(create→ask-owner→resolve)。',
};

const store = {
  version: 4,
  registryVersion: 29,
  updatedAt: '2026-12-01T00:00:00.000Z',
  layout: {
    main: [
      'self-who', 'self-unity', 'main-time', 'main-head', 'project-map',
      'main-pointer', 'main-status', 'main-paint', 'main-bootstrap-steps', 'main-tick-steps',
      'main-checklist', 'custom-main-a',
    ],
    qq: [],
    bili: [
      'self-who', 'self-unity', 'bili-time', 'bili-wake-head', 'bili-boundary',
      'bili-selftest', 'bili-comment-digest', 'bili-share-via', 'bili-materials', 'custom-bili-a',
    ],
    work: ['self-who', 'self-unity', 'work-head', 'work-writeback', 'work-task', 'work-now'],
    paint: ['self-who', 'self-unity', 'paint-head', 'paint-writeback', 'paint-task', 'paint-now'],
  },
  segments: {
    ...Object.fromEntries(Object.entries(CUSTOM).map(([id, body]) => [id, { body, updatedAt: '2026-12-01T00:00:00.000Z' }])),
    // 草案期残留的逐字出厂覆盖 → 应删
    'spine-loop': { body: SPINE_SEGMENTS.find((item) => item.id === 'spine-loop').factoryBody },
    'custom-main-a': { title: '主循环自定义段', scope: 'main', body: '【自定义】A', inject: 'inline' },
    'custom-bili-a': { title: 'B站自定义段', scope: 'bili', body: '【自定义】B', inject: 'inline' },
  },
  defaults: {},
  languageMode: { qq: 'scene', bili: 'sim' },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p45-v30-'));
const file = path.join(tmp, 'prompt-modules.json');
const originalText = `${JSON.stringify(store, null, 2)}\n`;
fs.writeFileSync(file, originalText);

try {
  // 0) 注册表/默认布局定稿
  ok(REGISTRY_VERSION >= 31, 'registry >= 31', String(REGISTRY_VERSION));
  ok(PROMPT_SEGMENTS.length === 111, '注册表 111 段', String(PROMPT_SEGMENTS.length));
  ok(SPINE_SEGMENTS.length === 6, '6 个 spine 段（R9 加 spine-continue）');
  ok(RETIRED_SEGMENT_IDS.length === 11, '11 个退役段', String(RETIRED_SEGMENT_IDS.length));
  ok(PROMPT_SEGMENTS.filter((item) => item.retired).length === 11, '退役元数据只标 11 段');
  ok(JSON.stringify(Object.fromEntries(Object.entries(DEFAULT_LAYOUTS).map(([k, v]) => [k, v.length])))
    === JSON.stringify({ main: 19, qq: 28, bili: 42, work: 23, paint: 17 }), '默认布局 19/28/42/23/17',
  JSON.stringify(Object.fromEntries(Object.entries(DEFAULT_LAYOUTS).map(([k, v]) => [k, v.length]))));
  for (const platform of Object.keys(SPINE_LAYOUTS)) {
    ok(DEFAULT_LAYOUTS[platform] === SPINE_LAYOUTS[platform], `${platform} 默认布局就是九节布局`);
    ok(!DEFAULT_LAYOUTS[platform].some((id) => RETIRED_SEGMENT_IDS.includes(id)), `${platform} 默认布局不含退役段`);
    ok(DEFAULT_LAYOUTS[platform].every((id) => Boolean(findSegmentDef(id, platform))), `${platform} 默认布局 id 都有定义`);
  }
  for (const id of RETIRED_SEGMENT_IDS) {
    ok(Boolean(findSegmentDef(id)), `退役段 ${id} 定义仍保留`);
  }

  // 1) dry-run：只算不写
  {
    const r = migratePromptModules(tmp, { dryRun: true });
    ok(r.ok === true && r.dryRun === true, 'dry-run ok');
    ok(r.from === 29 && r.to === REGISTRY_VERSION, 'dry-run 29→当前', `${r.from}->${r.to}`);
    ok(r.layoutAdded.main.includes('spine-loop') && r.layoutAdded.main.includes('spine-address-book'), 'dry-run main 补新段');
    ok(r.layoutRemoved.main.includes('main-pointer') && r.layoutRemoved.main.includes('main-status'), 'dry-run main 撤退役段');
    ok(r.layoutAdded.qq.length === 0 && r.layoutRemoved.qq.length === 0, 'dry-run 空布局不补');
    ok(r.removedOverrides.includes('spine-loop'), 'dry-run 识别旧出厂 spine 覆盖');
    ok(r.keptOverrides.includes('main-pointer') && r.keptOverrides.includes('main-head'), 'dry-run 保留退役段/自定义覆盖');
    ok(fs.readFileSync(file, 'utf8') === originalText, 'dry-run 不写盘');
    ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v29.bak')), 'dry-run 不写备份');
  }

  // 2) 真迁移
  {
    const r = migratePromptModules(tmp);
    ok(r.ok === true && r.from === 29 && r.to === REGISTRY_VERSION, 'migrate 29→当前');
    ok(fs.existsSync(path.join(tmp, 'prompt-modules.v29.bak')), '迁移前留 v29 备份');
    const backup = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.v29.bak'), 'utf8'));
    ok(backup.registryVersion === 29 && JSON.stringify(backup) === JSON.stringify(store), '备份是迁移前原样');

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok(raw.registryVersion === REGISTRY_VERSION, '写回 registry 31', String(raw.registryVersion));
    ok(raw.layout.qq.length === 0, 'qq 空布局仍空');
    ok(raw.layout.main.join(',') === [
      'self-who', 'self-unity', 'main-head', 'spine-loop', 'spine-recovery', 'spine-task-ledger',
      'main-checklist', 'main-time', 'spine-heartbeat', 'spine-continue', 'spine-address-book', 'custom-main-a',
    ].join(','), 'main 九节重排 + 自定义段留末尾', raw.layout.main.join(','));
    ok(raw.layout.bili.join(',') === [
      'self-who', 'self-unity', 'bili-wake-head', 'spine-loop', 'spine-recovery',
      'bili-boundary', 'bili-time', 'spine-continue', 'bili-materials', 'spine-address-book', 'custom-bili-a',
    ].join(','), 'bili 九节重排 + 自定义段留末尾', raw.layout.bili.join(','));
    ok(!raw.layout.bili.includes('project-map') && !raw.layout.bili.includes('bili-selftest'), '退役段/旧地图撤出 bili 布局');
    ok(raw.layout.work.join(',') === [
      'self-who', 'self-unity', 'work-head', 'spine-loop', 'spine-recovery',
      'work-task', 'work-now', 'spine-address-book',
    ].join(','), 'work 九节重排', raw.layout.work.join(','));
    ok(raw.layout.paint.join(',') === [
      'self-who', 'self-unity', 'paint-head', 'spine-loop', 'spine-recovery',
      'paint-task', 'paint-now', 'spine-continue', 'spine-address-book',
    ].join(','), 'paint 九节重排', raw.layout.paint.join(','));

    // 6 段自定义逐字保留；main-pointer 虽退役，数据仍在。
    for (const [id, body] of Object.entries(CUSTOM)) {
      ok(raw.segments[id]?.body === body, `${id} 自定义正文逐字保留`);
    }
    ok(!raw.layout.main.includes('main-pointer'), 'main-pointer 不再进布局');
    ok(raw.segments['main-pointer']?.body.includes('不静默丢'), 'main-pointer 正文留在 store（地址簿/附录来源）');

    // 旧出厂覆盖按 hash 清理；用户改过的不动。
    ok(!('spine-loop' in raw.segments), '旧出厂 spine-loop 覆盖已清');
    ok(raw.segments['bili-materials']?.body === CUSTOM['bili-materials'], '用户改过的 bili-materials 未清');
    ok(raw.languageMode?.qq === 'scene' && raw.languageMode?.bili === 'sim', 'languageMode 保留');
    ok(raw.updatedAt && raw.updatedAt !== store.updatedAt, 'updatedAt 已更新');
  }

  // 3) 再读/再迁：幂等
  {
    const before = fs.readFileSync(file, 'utf8');
    const read = readPromptModules(tmp);
    ok(read.registryVersion === REGISTRY_VERSION, '再读 registry 31');
    ok(read.layout.main[0] === 'self-who' && read.layout.main.includes('spine-address-book'), '再读 main 脊梁仍在');
    ok(read.segments['main-head']?.body === CUSTOM['main-head'], '再读自定义仍在');
    const again = migratePromptModules(tmp);
    ok(again.ok === true && again.alreadyCurrent === true, '再次迁移 alreadyCurrent');
    ok(fs.readFileSync(file, 'utf8') === before, '幂等：文件不再变化');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-migration-v30 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-migration-v30 通过');
