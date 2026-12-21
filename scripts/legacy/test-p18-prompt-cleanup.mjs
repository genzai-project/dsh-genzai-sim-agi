// P18-R2：注册表 20 清理回归——90 段、无退役、无死段、旧 store 15 条死覆盖被清洗、自定义段保留。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROMPT_SEGMENTS, REGISTRY_VERSION, REMOVED_SEGMENT_IDS,
  findSegmentDef, listPromptSegments, promptModulesPath, readPromptModules, saveSegment,
} from './prompt-modules-v38.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p18-cleanup-'));
try {
  // ── 1. 注册表 90 / registry 20 / 无 retired ────────────────────────────
  ok(REGISTRY_VERSION >= 30, 'registry 30', String(REGISTRY_VERSION));
  ok(PROMPT_SEGMENTS.length === 111, '注册表 111 段', String(PROMPT_SEGMENTS.length));
  ok(REMOVED_SEGMENT_IDS.size === 72, '删除白名单 72（68 定义 + 4 幽灵覆盖）', String(REMOVED_SEGMENT_IDS.size));
  ok(PROMPT_SEGMENTS.filter((item) => item.retired).length === 11, '11 个退役段带元数据');
  const leftInRegistry = PROMPT_SEGMENTS.filter((item) => REMOVED_SEGMENT_IDS.has(item.id)).map((item) => item.id);
  ok(leftInRegistry.length === 0, '删除白名单不在注册表', leftInRegistry.join(','));
  ok(findSegmentDef('safety') === null, 'safety 定义已删');
  ok(findSegmentDef('qq-framework', 'qq') !== null, 'qq-framework 仍在');

  // ── 2. 旧 store：15 条死覆盖 + 1 条自定义 + 1 条活覆盖 ────────────────
  const legacyLayout = ['qq-time', 'safety', 'qq-scene', 'qq-framework', 'custom-keep'];
  const legacyStore = {
    version: 4,
    registryVersion: 19,
    layout: { qq: legacyLayout },
    segments: {
      safety: { body: '旧全局安全', updatedAt: '2026-01-01' },
      'qq-scene': { body: '旧场景', updatedAt: '2026-01-01' },
      'qq-rules-pointer': { body: '旧指针', updatedAt: '2026-01-01' },
      'main-thoughts': { title: '旧心念', scope: 'main', body: '旧心念正文', inject: 'inline' },
      'qq-framework': { body: '【QQ 框架】旧覆盖', updatedAt: '2026-01-01' },
      'custom-keep': { title: '我的自定义', scope: 'qq', body: '自定义正文', inject: 'inline', updatedAt: '2026-01-01' },
    },
    defaults: { 'token-usage': { body: '旧默认' } },
    gates: { qq: { requiredReads: ['safety', 'qq-framework'], requiredTools: [], enforceAt: 'close' } },
  };
  fs.writeFileSync(promptModulesPath(tmp), `${JSON.stringify(legacyStore, null, 2)}\n`, 'utf8');

  const migrated = readPromptModules(tmp);
  ok(migrated.registryVersion >= 30, '旧 store 读成 registry 30', String(migrated.registryVersion));
  ok(!migrated.segments.safety, 'safety 死覆盖被清');
  ok(!migrated.segments['qq-scene'], 'qq-scene 死覆盖被清');
  ok(!migrated.segments['qq-rules-pointer'], 'qq-rules-pointer 死覆盖被清');
  ok(!migrated.segments['main-thoughts'], 'main-thoughts 幽灵覆盖被清');
  ok(migrated.segments['custom-keep']?.body === '自定义正文', '自定义段保留');
  ok(migrated.segments['qq-framework']?.body === '【QQ 框架】旧覆盖', '活覆盖保留');
  ok(!migrated.layout.qq.includes('safety') && !migrated.layout.qq.includes('qq-scene'), '布局里的死段被清');
  ok(migrated.layout.qq.includes('custom-keep'), '自定义段仍在布局');
  ok(migrated.layout.qq.includes('qq-framework'), '活段仍在布局');
  ok(!migrated.defaults['token-usage'], '死段默认被清');
  ok(!migrated.gates.qq.requiredReads.includes('safety'), '门禁里的死段引用被清');
  ok(migrated.gates.qq.requiredReads.includes('qq-framework'), '门禁里的活段保留');

  // ── 3. 列表 / 布局不出现死段；写回后 registry 20 ──────────────────────
  const listed = listPromptSegments(tmp, 'qq');
  ok(listed.ok === true, 'QQ 列表 ok');
  ok(!listed.segments.some((item) => REMOVED_SEGMENT_IDS.has(item.id)), '列表不含任何死段');
  ok(listed.segments.some((item) => item.id === 'custom-keep' && item.kind === 'custom'), '自定义段仍在列表');
  ok(!listed.layout.includes('safety') && !listed.layout.includes('qq-scene'), '布局里的死段被清');
  ok(listed.layout.includes('qq-boundary') && listed.layout.includes('qq-checklist') && listed.layout.includes('spine-address-book'),
    'registry 30 布局含边界/清单/地址簿');

  const save = saveSegment(tmp, { platform: 'qq', id: 'qq-framework', body: '【QQ 框架】写回' });
  ok(save.ok === true, '写回成功');
  const written = JSON.parse(fs.readFileSync(promptModulesPath(tmp), 'utf8'));
  ok(written.registryVersion >= 30, '写回 registry 30');
  ok(!written.segments.safety, '写回后 safety 仍不存在');
  ok(written.segments['custom-keep']?.body === '自定义正文', '写回后自定义段仍在');

  // ── 4. 幂等：连续读两次结果一致 ───────────────────────────────────────
  const once = readPromptModules(tmp);
  const twice = readPromptModules(tmp);
  ok(JSON.stringify(once.segments) === JSON.stringify(twice.segments), '连续读幂等');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p18-prompt-cleanup 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p18-prompt-cleanup 通过');
