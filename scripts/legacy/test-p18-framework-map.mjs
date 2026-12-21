// P18-R3：四份框架 + 共享 project-map + 边界前置 + registry 24 迁移。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION,
  findSegmentDef, listPromptSegments, promptModulesPath, readPromptModules,
} from './prompt-modules-v38.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p18-framework-'));
try {
  ok(REGISTRY_VERSION >= 30, 'registry 30', String(REGISTRY_VERSION));
  ok(PROMPT_SEGMENTS.length === 111, '注册表 111 段', String(PROMPT_SEGMENTS.length));
  const map = findSegmentDef('project-map');
  ok(map && map.scope === 'global' && map.group === 'framework', 'project-map 是 global/framework 段');
  ok(String(map?.factoryBody ?? '').length >= 500, 'project-map 正文 ≥500 字', String(String(map?.factoryBody ?? '').length));

  // ── 1. 布局：registry 30 起五面走九节；project-map 只在 B站 布局保留 ──
  const expected = { main: 19, qq: 28, bili: 42, work: 23, paint: 17 };
  for (const [platform, count] of Object.entries(expected)) {
    const layout = DEFAULT_LAYOUTS[platform];
    ok(layout.length === count, `${platform} 默认布局 ${count} 段`, String(layout.length));
    if (platform === 'bili') {
      ok(layout.filter((id) => id === 'project-map').length === 1, 'bili 项目地图只出现一次');
    } else {
      ok(!layout.includes('project-map') && layout.includes('spine-address-book'),
        `${platform} 地图并入地址簿（project-map 不进默认布局）`);
    }
    const boundary = `${platform}-boundary`;
    const checklist = `${platform}-checklist`;
    ok(layout.indexOf(boundary) >= 0 && layout.indexOf(boundary) < layout.indexOf(checklist),
      `${platform} 边界在清单前`);
    const listed = listPromptSegments(tmp, platform);
    ok(listed.ok === true, `${platform} 列表 ok`);
    ok(listed.layout.filter((id) => id === 'project-map').length === (platform === 'bili' ? 1 : 0),
      `${platform} 列表项目地图数量正确`);
  }

  // ── 2. 四份框架 + 地图总长：不缩水 ────────────────────────────────────
  const mapLen = String(map?.factoryBody ?? '').length;
  for (const [id, min] of [['main-framework', 900], ['qq-framework', 1068], ['bili-framework', 1686], ['work-framework', 900]]) {
    const len = String(findSegmentDef(id)?.factoryBody ?? '').length;
    ok(len + mapLen >= min, `${id} + 地图 ≥${min}`, `${len}+${mapLen}=${len + mapLen}`);
  }
  ok(String(findSegmentDef('work-framework')?.factoryBody ?? '').length <= 900, '工作框架 ≤900');
  ok(mapLen >= 1000, '项目地图 ≥1000（含角色之家/三记忆）', String(mapLen));

  // ── 3. project-map 按板块阶段注入 ────────────────────────────────────
  const mainMap = listPromptSegments(tmp, 'main').segments.find((item) => item.id === 'project-map');
  const qqMap = listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'project-map');
  const biliMap = listPromptSegments(tmp, 'bili').segments.find((item) => item.id === 'project-map');
  const workMap = listPromptSegments(tmp, 'work').segments.find((item) => item.id === 'project-map');
  ok(JSON.stringify(mainMap.variants) === JSON.stringify(['bootstrap']), '主循环只首轮注入地图');
  ok(JSON.stringify(qqMap.variants) === JSON.stringify(['wake']) && JSON.stringify(qqMap.events) === JSON.stringify(['qq:reason:bootstrap']),
    'QQ 只首轮引导注入地图');
  ok(JSON.stringify(biliMap.variants) === JSON.stringify(['wake', 'event']), 'B站 唤醒/事件注入地图');
  ok(workMap.variants === null, '工作全阶段注入地图');

  // ── 4. 旧 store 20→21 迁移：补地图、挪边界/清单、保留自定义段 ────────
  fs.writeFileSync(promptModulesPath(tmp), JSON.stringify({
    version: 4,
    registryVersion: 20,
    layout: {
      main: ['main-time', 'main-head', 'main-token', 'main-checklist', 'main-framework', 'main-tools', 'main-boundary', 'custom-x'],
      qq: ['qq-time', 'qq-head', 'qq-token', 'qq-checklist', 'qq-framework', 'qq-boundary'],
    },
    segments: {
      'custom-x': { title: '我的自定义', scope: 'main', body: '自定义正文', inject: 'inline' },
      'qq-framework': { body: '我的自定义 QQ 框架，不覆盖。' },
    },
    defaults: {},
  }, null, 2), 'utf8');
  const migrated = readPromptModules(tmp);
  ok(migrated.registryVersion >= 30, '旧 store 读成 registry 30', String(migrated.registryVersion));
  const mainLayout = migrated.layout.main;
  ok(mainLayout.indexOf('main-boundary') < mainLayout.indexOf('main-checklist')
    && mainLayout.indexOf('main-checklist') < mainLayout.indexOf('main-time'), '边界 → 清单 → 本轮事实（九节顺序）');
  ok(!mainLayout.includes('project-map') && mainLayout.at(-2) === 'spine-address-book', '旧地图撤出、地址簿收尾');
  ok(mainLayout.includes('custom-x'), '自定义段保留');
  ok(migrated.segments['qq-framework']?.body === '我的自定义 QQ 框架，不覆盖。', '自定义框架正文保留');
  const qqLayout = migrated.layout.qq;
  ok(qqLayout.indexOf('qq-boundary') < qqLayout.indexOf('qq-checklist'), 'QQ 边界在清单前');
  ok(!qqLayout.includes('project-map') && qqLayout.includes('qq-checklist') && qqLayout.includes('spine-address-book'),
    'QQ 走九节（地图地址进地址簿）');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p18-framework-map 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p18-framework-map 通过');
