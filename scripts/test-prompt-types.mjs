// P18-R2：提示词类型表覆盖/契约（90 段，registry 20）。
// 只校验 src/prompt-types.js 与 PROMPT_SEGMENTS 一致；退役定义已删，不再保留类型。
import assert from 'node:assert/strict';
import {
  PROMPT_TYPE, TYPE_DESCRIPTIONS, TYPE_LABELS, TYPE_SPECS,
  buildPointerIndex, isPointerType, typeLabelOf, typeSpecFor,
} from '../src/prompt-types.js';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION, REMOVED_SEGMENT_IDS,
} from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const segments = Array.isArray(PROMPT_SEGMENTS) ? PROMPT_SEGMENTS : [];
const ids = new Set(segments.map((item) => item.id));
const specIds = new Set(Object.keys(TYPE_SPECS));

// ── 1. 覆盖：90 段一段不多、一段不少 ────────────────────────────────────
{
  ok(REGISTRY_VERSION >= 30, 'registry 30', String(REGISTRY_VERSION));
  ok(segments.length === 130, '注册表 130 段（P73-S2 微信 18 + P80-S6 游戏 12）', `实际 ${segments.length}`);
  ok(specIds.size === ids.size, '类型表段数与注册表一致', `${specIds.size} vs ${ids.size}`);
  const missing = [...ids].filter((id) => !specIds.has(id));
  const extra = [...specIds].filter((id) => !ids.has(id));
  ok(missing.length === 0, '没有未登记类型的段', missing.join(', '));
  ok(extra.length === 0, '没有多余的类型登记', extra.join(', '));
  const removedLeft = segments.filter((item) => REMOVED_SEGMENT_IDS.has(item.id)).map((item) => item.id);
  ok(removedLeft.length === 0, '已删定义不再出现在注册表', removedLeft.join(', '));
  ok(segments.every((item) => item.retired !== true), '退役段已从注册表删除');
  for (const id of ['main-pointer', 'main-status', 'qq-reminder', 'work-writeback', 'paint-writeback']) {
    ok(!specIds.has(id), `退役段类型已删：${id}`);
  }
  ok(!Object.values(DEFAULT_LAYOUTS).some((ids) => ids.includes('main-pointer')), '退役段不在任何默认布局');
}

// ── 2. 类型合法，计数定稿（P18-R2） ─────────────────────────────────────
{
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const item of segments) {
    const spec = TYPE_SPECS[item.id];
    ok(Boolean(spec), `段 ${item.id} 有类型`);
    if (!spec) continue;
    ok([1, 2, 3, 4, 5].includes(spec.type), `段 ${item.id} 类型 1–5`, String(spec.type));
    if ([1, 2, 3, 4, 5].includes(spec.type)) counts[spec.type] += 1;
  }
  // P80-S6：游戏面 5 全文（boundary/framework/tools/recap/memory）+ 5 模板（head/mode/status/events/now）+ 2 值（time/token）。
  ok(counts[1] === 47 && counts[2] === 2 && counts[3] === 55 && counts[4] === 21 && counts[5] === 5,
    '类型计数 47/2/55/21/5（P80-S6：游戏 5 全文 + 5 模板 + 2 值）', JSON.stringify(counts));
}

// ── 3. 类型 2：line / book 二选一 ────────────────────────────────────────
{
  const pointerSegs = segments.filter((item) => TYPE_SPECS[item.id]?.type === PROMPT_TYPE.POINTER);
  ok(pointerSegs.length > 0, '至少一段类型 2');
  for (const item of pointerSegs) {
    const mode = TYPE_SPECS[item.id]?.pointer?.mode;
    ok(mode === 'line' || mode === 'book', `类型 2 段 ${item.id} 有 pointer.mode`, String(mode));
  }
  ok(TYPE_SPECS['bili-materials']?.pointer?.mode === 'book', 'bili-materials 是地址簿 book');
  ok(!TYPE_SPECS['qq-materials'], 'qq-materials 已删除');
  ok(!TYPE_SPECS['pointer-address'], 'pointer-address 已删除');
}

// ── 4. 类型 5：工具必须存在、板块必须能调用；回读不点工具 ───────────────
{
  const allowed = {
    bili: ['home_token', 'home_command', 'home_character_card', 'home_language_mode', 'home_memory_deep', 'home_inner_state', 'home_skill', 'home_prompt'],
  };
  const toolSegs = segments.filter((item) => TYPE_SPECS[item.id]?.type === PROMPT_TYPE.TOOL);
  ok(toolSegs.length === 5, '类型 5 段 5 个', String(toolSegs.length));
  for (const item of toolSegs) {
    const spec = TYPE_SPECS[item.id];
    const pointer = spec?.pointer;
    ok(pointer?.mode === 'tool' || pointer?.mode === 'readback',
      `类型 5 段 ${item.id} 有 tool/readback`, String(pointer?.mode));
    if (pointer?.mode === 'tool') {
      ok(typeof pointer.tool === 'string' && pointer.tool.length > 0,
        `类型 5 段 ${item.id} 有工具名`, String(pointer.tool));
      ok(typeof pointer.args === 'string',
        `类型 5 段 ${item.id} 有参数串`, String(pointer.args));
      const list = allowed[item.scope] ?? [];
      ok(list.includes(pointer.tool),
        `类型 5 段 ${item.id} 的工具在 ${item.scope} 可用`, `${pointer.tool} 不在 ${list.join('/')}`);
    }
    if (pointer?.mode === 'readback') {
      ok(!Object.prototype.hasOwnProperty.call(pointer, 'tool'),
        `类型 5 回读段 ${item.id} 不点工具`);
    }
    ok(Array.isArray(pointer?.summaryVars), `类型 5 段 ${item.id} summaryVars 是数组`);
  }
}

// ── 5. 类型 4：必须有主变量（旧 {{text}} 兼容） ─────────────────────────
{
  const valueSegs = segments.filter((item) => TYPE_SPECS[item.id]?.type === PROMPT_TYPE.VALUE);
  ok(valueSegs.length === 21, '类型 4 段 21 个（P80-S6 游戏 +2）', String(valueSegs.length));
  for (const item of valueSegs) {
    const primary = TYPE_SPECS[item.id]?.primaryVar;
    ok(typeof primary === 'string' && primary.length > 0,
      `类型 4 段 ${item.id} 有 primaryVar`, String(primary));
  }
}

// ── 6. 指针代讲：P8 起 QQ 不再代讲 ──────────────────────────────────────
{
  const handled = segments.filter((item) => TYPE_SPECS[item.id]?.pointerHandled);
  ok(handled.length === 0, '不再有指针代讲段', String(handled.length));
  ok(!TYPE_SPECS['qq-rules-pointer'], '旧 qq-rules-pointer 类型已删除');
}

// ── 7. 辅助函数 ─────────────────────────────────────────────────────────
{
  ok(typeLabelOf(1) === '全文' && typeLabelOf(5) === '工具', 'typeLabelOf');
  ok(typeSpecFor('qq-bili-memory') === null, 'typeSpecFor(qq-bili-memory) 已删除');
  ok(typeSpecFor('nope') === null, 'typeSpecFor 未知返回 null');
  ok(isPointerType(2) && isPointerType(5) && !isPointerType(1), 'isPointerType');
  ok(Object.keys(TYPE_LABELS).length === 5 && Object.keys(TYPE_DESCRIPTIONS).length === 5,
    '类型标签/说明各 5 条');
  const index = buildPointerIndex([
    { id: 'legacy-a', title: '旧 A', guide: '别像客服', enabled: true, pointerHandled: 'qq-rules-pointer' },
    { id: 'legacy-b', title: '旧 B', enabled: false, pointerHandled: 'qq-rules-pointer' },
    { id: 'qq-time', title: '现在时间', enabled: true },
  ]);
  ok(index.includes('旧 A') && index.includes('legacy-a'), 'buildPointerIndex 列启用段');
  ok(!index.includes('旧 B'), 'buildPointerIndex 不列关闭段');
  ok(!index.includes('现在时间'), 'buildPointerIndex 不列未代讲段');
}

// ── 8. 旧内容已清 / 动态段不再有 {{text}} ───────────────────────────────
{
  ok(!TYPE_SPECS['bili-workflow'], 'bili-workflow 类型已删除');
  const textOnly = PROMPT_SEGMENTS.filter((item) => item.kind === 'dynamic'
    && String(item.factoryBody ?? '').trim() === '{{text}}');
  ok(textOnly.length === 0, '所有动态段不再有 8 个字 {{text}}', textOnly.map((item) => item.id).join(', '));
  ok(!PROMPT_SEGMENTS.find((item) => item.id === 'qq-snapshot'), 'qq-snapshot 定义已删除');
  ok(REMOVED_SEGMENT_IDS.size === 72, '删除白名单 72 个（68 定义 + 4 幽灵覆盖）', String(REMOVED_SEGMENT_IDS.size));
}

if (failures) {
  console.error(`\n❌ test-prompt-types: ${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ test-prompt-types: 全部通过');
