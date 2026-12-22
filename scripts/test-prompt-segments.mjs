// @domain main,prompt
// P2-R3：提示词段 v3——注册表、布局、覆盖/恢复、自定义、初始化、复制、v2 迁移、门禁。
// P62-R4：新增 100 段等价快照（拆分前后逐段字段/顺序/正文 sha256/长度全等）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  PLATFORMS, PROMPT_SEGMENTS, DEFAULT_LAYOUTS,
  REGISTRY_VERSION, SPINE_SEGMENTS, SPINE_LAYOUTS, SPINE_SECTION_ORDER, SPINE_SECTION_IDS, TURN_OVERRIDES,
  listPromptSegments, listPromptModules, saveSegment, savePromptModule, resetPromptModule,
  resetSegmentFactory, setSegmentDefault, reorderSegments, addCustomSegment, removeCustomSegment,
  initPromptModules, copyPromptModules, readPromptModules, promptModuleBody, promptModuleExtra,
  pointerGuide, savePromptGates, readPromptGates, promptModulesVersion, findSegmentDef,
} from '../src/prompt-modules.js';

const SNAPSHOT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'prompt-segments-100.json');
const SNAPSHOT_FIELDS = [
  'id', 'title', 'scope', 'group', 'kind', 'variants', 'variantsByPlatform', 'byPlatform',
  'events', 'eventsByPlatform', 'turn', 'inject', 'type', 'typeLabel', 'pointer', 'pointerHandled',
  'primaryVar', 'guide', 'description', 'safety', 'moduleIndex', 'templateable', 'trimTier',
  'sampleVars', 'referenceBody', 'defaultKey',
];
const sha256 = (value) => crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');

/** fixture 里的段形状：所有字段原样，只有很长的 factoryBody 换成 sha256 + 长度。 */
function snapshotOf(item) {
  const out = {};
  for (const field of SNAPSHOT_FIELDS) out[field] = item[field] === undefined ? null : item[field];
  out.factoryBodySha256 = sha256(item.factoryBody);
  out.factoryBodyLength = String(item.factoryBody ?? '').length;
  return out;
}

function drift(message, code = 'PROMPT_SEGMENTS_DRIFT') {
  const err = new Error(message);
  err.code = code;
  err.error = message;
  err.hint = '这是「只搬不改」门禁：段正文/顺序/description/guide/variants/events/inject/turn 等任一变化都会红；'
    + '确需改段内容时先更新 scripts/fixtures/prompt-segments-100.json 并说明理由（R4 不允许）。';
  return err;
}

function diffSegments(expected, actual) {
  if (expected.length !== actual.length) {
    return `PROMPT_SEGMENTS.length 快照=${expected.length} 当前=${actual.length}`;
  }
  const clip = (value) => {
    const text = String(value ?? '');
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
  };
  for (let index = 0; index < expected.length; index += 1) {
    const expectedSeg = expected[index];
    const actualSeg = actual[index];
    const keys = [...new Set([...Object.keys(expectedSeg), ...Object.keys(actualSeg)])];
    for (const key of keys) {
      const expectedText = JSON.stringify(expectedSeg[key]);
      const actualText = JSON.stringify(actualSeg[key]);
      if (expectedText === actualText) continue;
      const id = expectedSeg.id ?? actualSeg.id ?? `#${index}`;
      const extra = key === 'factoryBodySha256'
        ? `（长度 快照=${expectedSeg.factoryBodyLength} 当前=${actualSeg.factoryBodyLength}）`
        : '';
      return `segments[${index}]（${id}）字段 ${key} 不一致${extra}：快照=${clip(expectedText)} 当前=${clip(actualText)}`;
    }
  }
  return null;
}

function checkSegmentsSnapshot() {
  let fixture;
  try {
    fixture = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  } catch (err) {
    throw drift(`读不到等价快照 ${SNAPSHOT_FILE}：${err.message}`, 'PROMPT_SEGMENTS_FIXTURE');
  }
  const checks = [
    ['length', fixture.length, PROMPT_SEGMENTS.length],
    ['registryVersion', fixture.registryVersion, REGISTRY_VERSION],
    ['spineSegmentIds', fixture.spineSegmentIds, SPINE_SEGMENTS.map((item) => item.id)],
    ['spineSectionOrder', fixture.spineSectionOrder, SPINE_SECTION_ORDER],
    ['spineSectionIds', fixture.spineSectionIds, SPINE_SECTION_IDS],
    ['spineLayouts', fixture.spineLayouts, SPINE_LAYOUTS],
    ['turnOverrides', fixture.turnOverrides, TURN_OVERRIDES],
  ];
  for (const [field, expected, actual] of checks) {
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      throw drift(`${field} 与快照不一致：快照=${JSON.stringify(expected).slice(0, 200)} 当前=${JSON.stringify(actual).slice(0, 200)}`);
    }
  }
  const diff = diffSegments(fixture.segments ?? [], PROMPT_SEGMENTS.map(snapshotOf));
  if (diff) throw drift(diff);
}

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// P62-R4：先过等价门禁；失败直接退出（这是「只搬不改」的硬底线）。
try {
  checkSegmentsSnapshot();
  ok(true, `P62-R4 100 段等价快照（顺序/字段/正文 sha256/长度；registry=${REGISTRY_VERSION}）`);
} catch (err) {
  console.error(`❌ P62-R4 100 段等价快照 code=${err.code ?? 'PROMPT_SEGMENTS_DRIFT'}`);
  console.error(`   error: ${err.error ?? err.message}`);
  console.error(`   hint: ${err.hint ?? '见 scripts/fixtures/prompt-segments-100.json'}`);
  process.exit(1);
}


const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-seg-'));
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-seg2-'));

try {
  // ── 1. 注册表结构 ──────────────────────────────────────────────────────
  {
    const ids = new Set();
    for (const item of PROMPT_SEGMENTS) {
      assert.ok(item.id && item.title && item.scope, `段缺字段：${JSON.stringify(item)}`);
      assert.ok(!ids.has(item.id), `段 id 重复：${item.id}`);
      ids.add(item.id);
      assert.ok(PLATFORMS.includes(item.scope) || item.scope === 'global', `段 scope 非法：${item.id}`);
    }
    // P73-S2：追加微信面 18 段（100 → 118）；P80-S6：追加游戏面 12 段（118 → 130）。
    // 既有段的字段/正文/顺序仍由上面的等价快照逐段钉死（游戏段只追加在末尾）。
    ok(PROMPT_SEGMENTS.length === 130, `段数量 130（${PROMPT_SEGMENTS.length}）`);
    ok(PROMPT_SEGMENTS.every((item) => ['first', 'continue', 'both'].includes(item.turn)), '每段都有 turn（first/continue/both）');
    ok(PROMPT_SEGMENTS.find((item) => item.id === 'spine-continue')?.turn === 'continue', 'spine-continue 仅续接');
    ok(PROMPT_SEGMENTS.find((item) => item.id === 'qq-framework')?.turn === 'first', '框架段仅首次');
    // P55-R6：本会话技巧段只在 QQ、只在唤醒阶段，位置在 qq-status 后 / qq-time 前。
    const qqNotes = PROMPT_SEGMENTS.find((item) => item.id === 'qq-notes');
    ok(Boolean(qqNotes) && qqNotes.scope === 'qq' && qqNotes.type === 3, 'qq-notes 是 QQ 类型 3 模板段');
    ok(Array.isArray(qqNotes?.variants) && qqNotes.variants.includes('wake') && qqNotes.events == null,
      'qq-notes 只在唤醒阶段、不跟事件变化');
    ok(DEFAULT_LAYOUTS.qq.includes('qq-notes')
      && DEFAULT_LAYOUTS.qq.indexOf('qq-notes') > DEFAULT_LAYOUTS.qq.indexOf('qq-status')
      && DEFAULT_LAYOUTS.qq.indexOf('qq-notes') < DEFAULT_LAYOUTS.qq.indexOf('qq-time'),
      'qq-notes 在 qq-status 之后、qq-time 之前');
    for (const platform of PLATFORMS) {
      const layout = DEFAULT_LAYOUTS[platform];
      ok(Array.isArray(layout) && layout.length > 10, `${platform} 有默认布局`);
      const bad = layout.filter((id) => {
        const def = findSegmentDef(id, platform);
        return !def;
      });
      ok(bad.length === 0, `${platform} 默认布局 id 都存在`, bad.join(','));
      if (platform === 'work') {
        ok(!['identity', 'safety', 'tool-protocol', 'pointer-address', 'source', 'admin', 'memory-rules', 'token-usage', 'global-style']
          .some((id) => layout.includes(id)), '工作布局不再内联 9 个全局段');
        ok(layout.includes('work-framework') && layout.includes('work-boundary'), '工作布局含框架/边界');
      }
      if (platform === 'bili') {
        ok(!['identity', 'safety', 'tool-protocol', 'pointer-address', 'source', 'admin', 'memory-rules', 'token-usage', 'global-style']
          .some((id) => layout.includes(id)), 'B站 布局不再内联 9 个全局段');
      }
    }
    ok(DEFAULT_LAYOUTS.main.includes('main-head') && DEFAULT_LAYOUTS.main.includes('main-framework')
      && DEFAULT_LAYOUTS.main.includes('main-tools'), '主循环布局改用身份/框架/工具速查');
    ok(!DEFAULT_LAYOUTS.main.includes('identity') && !DEFAULT_LAYOUTS.main.includes('safety'),
      '主循环不再内联全局七段');
    ok(DEFAULT_LAYOUTS.qq.includes('qq-framework') && DEFAULT_LAYOUTS.qq.includes('qq-tools')
      && DEFAULT_LAYOUTS.qq.includes('qq-wake-steps') && DEFAULT_LAYOUTS.qq.includes('spine-loop'),
      'QQ 默认布局改用框架/工具/步骤/循环');
    ok(!DEFAULT_LAYOUTS.qq.includes('qq-reminder'), 'qq-reminder 退役不进默认布局');
    ok(!DEFAULT_LAYOUTS.qq.includes('identity') && !DEFAULT_LAYOUTS.qq.includes('safety')
      && !DEFAULT_LAYOUTS.qq.includes('qq-rules-pointer'), 'QQ 不再内联全局七段/规则指针');
  }

  // ── 2. 默认列表 / 旧列表 ────────────────────────────────────────────────
  {
    const listed = listPromptSegments(tmp, 'qq');
    ok(listed.ok === true, 'QQ 段列表');
    ok(listed.segments.length >= 20, `QQ 段数（${listed.segments.length}）`);
    ok(listed.segments.filter((item) => item.enabled).length === listed.layout.length, '启用数 = 布局长度');
    ok(listed.segments.every((item) => item.order >= 0), '每段都有顺序');
    const boundary = listed.segments.find((item) => item.id === 'qq-boundary');
    ok(boundary.kind === 'module' && boundary.locked === false && boundary.safety === true, 'QQ 边界是普通可改段/安全相关');
    ok(boundary.readable === undefined, '不再有“按需读”标记');
    ok(boundary.body.includes('QQ 边界') && boundary.chars > 20, '边界段默认就是出厂全文');
    ok(boundary.addendum === undefined, '不再有“补充”字段');
    const pointer = listPromptSegments(tmp, 'main').segments.find((item) => item.id === 'main-pointer');
    ok(pointer === undefined, 'main-pointer 定义已删除（不再出现在段清单）');
    const legacy = listPromptModules(tmp, 'qq');
    ok(legacy.modules.length >= 20, `旧 QQ 列表返回内建段（实际 ${legacy.modules.length}）`);
    ok(legacy.modules.find((item) => item.id === 'qq-boundary').body.includes('QQ 边界'), '旧列表返回模块默认正文');
  }

  // ── 3. 保存覆盖 / 恢复 / 设为默认 ───────────────────────────────────────
  {
    const before = promptModulesVersion(tmp, 'qq');
    const saved = saveSegment(tmp, { platform: 'qq', id: 'qq-expression', body: '【QQ 表达】自定义版本' });
    ok(saved.ok === true && saved.saved === true, '保存模块正文');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-expression').body === '【QQ 表达】自定义版本', '覆盖生效');
    ok(promptModulesVersion(tmp, 'qq') !== before, '版本随内容变化');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-expression').isDefault === false, 'isDefault=false');

    const boundaryBefore = listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary');
    const ruleBody = `${boundaryBefore.body}\n另外：不要替群友做决定。`;
    const ruleSave = saveSegment(tmp, { platform: 'qq', id: 'qq-boundary', body: ruleBody });
    ok(ruleSave.ok === true, '边界段正文可以改');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary').body.includes('不要替群友做决定'), '改后的全文进列表');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary').isDefault === false, '改后 isDefault=false');
    ok(promptModuleExtra(tmp, 'qq', 'qq-boundary') === '', 'inline 段不走 append 注入');
    ok(promptModuleBody(tmp, 'qq', 'qq-boundary', 'fallback') === 'fallback', 'inline 段不走 replace');
    // 清空正文 = 删掉覆盖，回到出厂（和普通可改段一致）。
    ok(saveSegment(tmp, { platform: 'qq', id: 'qq-boundary', body: '   ' }).ok === true, '清空正文按恢复出厂处理');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary').body === boundaryBefore.factoryBody, '清空后回到出厂全文');

    // 模块名可改；改完仍是同一个段，不会多出“自定义副本”。
    const factoryTitle = boundaryBefore.title;
    ok(saveSegment(tmp, { platform: 'qq', id: 'qq-boundary', title: '我的边界规则' }).ok === true, '模块名可保存');
    const renamed = listPromptSegments(tmp, 'qq').segments.filter((item) => item.id === 'qq-boundary');
    ok(renamed.length === 1 && renamed[0].title === '我的边界规则', '模块名生效且不重复');
    saveSegment(tmp, { platform: 'qq', id: 'qq-boundary', title: '我的默认名' });
    setSegmentDefault(tmp, { platform: 'qq', id: 'qq-boundary' });
    saveSegment(tmp, { platform: 'qq', id: 'qq-boundary', title: '临时名' });
    resetPromptModule(tmp, { platform: 'qq', id: 'qq-boundary' });
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary').title === '我的默认名', 'reset 回我的默认名');
    resetSegmentFactory(tmp, { platform: 'qq', id: 'qq-boundary' });
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-boundary').title === factoryTitle, '恢复出厂回原名');

    saveSegment(tmp, { platform: 'qq', id: 'qq-expression', body: '【QQ 表达】我的默认' });
    ok(setSegmentDefault(tmp, { platform: 'qq', id: 'qq-expression' }).ok === true, '设为我的默认');
    saveSegment(tmp, { platform: 'qq', id: 'qq-expression', body: '【QQ 表达】临时版本' });
    resetPromptModule(tmp, { platform: 'qq', id: 'qq-expression' });
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-expression').body === '【QQ 表达】我的默认', 'reset 回到我的默认');
    resetSegmentFactory(tmp, { platform: 'qq', id: 'qq-expression' });
    ok(promptModuleBody(tmp, 'qq', 'qq-expression', 'fallback') === 'fallback', '恢复出厂回到 fallback');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-expression').isDefault === true, '恢复出厂后 isDefault=true');
  }

  // ── 4. 动态段模板 / 指引可改 / 启停 ───────────────────────────────────
  {
    const templated = saveSegment(tmp, { platform: 'qq', id: 'qq-time', body: '【时间】{{text}}' });
    ok(templated.ok === true, '动态段可写 {{text}} 模板');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-time').body.includes('{{text}}'), '模板已保存');
    resetSegmentFactory(tmp, { platform: 'qq', id: 'qq-time' });
    const guide = saveSegment(tmp, { platform: 'qq', id: 'qq-time', guide: '先看时间再说话' });
    ok(guide.ok === true && pointerGuide(tmp, 'qq', 'qq-time') === '先看时间再说话', '动态段指引可改');

    saveSegment(tmp, { platform: 'qq', id: 'qq-expression', enabled: false });
    ok(!listPromptSegments(tmp, 'qq').layout.includes('qq-expression'), '关闭后移出布局');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === 'qq-expression').enabled === false, '列表标记未启用');
    saveSegment(tmp, { platform: 'qq', id: 'qq-expression', enabled: true });
    ok(listPromptSegments(tmp, 'qq').layout.includes('qq-expression'), '重新打开回到布局');
  }

  // ── 5. 排序 ──────────────────────────────────────────────────────────────
  {
    const before = listPromptSegments(tmp, 'qq').layout;
    const next = [...before];
    [next[0], next[1]] = [next[1], next[0]];
    const reordered = reorderSegments(tmp, { platform: 'qq', ids: next });
    ok(reordered.ok === true, '排序保存');
    const after = listPromptSegments(tmp, 'qq').layout;
    ok(after[0] === next[0] && after[1] === next[1], '排序读回一致');
    ok(reorderSegments(tmp, { platform: 'qq', ids: 'nope' }).ok === false, '非法 ids 拒绝');
  }

  // ── 6. 自定义段：指针 / 内联 / 上限 / 删除 ──────────────────────────────
  {
    const added = addCustomSegment(tmp, { platform: 'qq', title: '群规补充', body: '本群不聊政治。', guide: '先看群规', inject: 'pointer', scope: 'global' });
    ok(added.ok === true && added.id, '新建全局自定义段');
    const seg = listPromptSegments(tmp, 'qq').segments.find((item) => item.id === added.id);
    ok(seg && seg.kind === 'custom' && seg.inject === 'pointer', '自定义段默认指针');
    for (const platform of PLATFORMS) {
      ok(listPromptSegments(tmp, platform).layout.includes(added.id), `${platform} 布局含全局自定义段`);
    }
    const inline = addCustomSegment(tmp, { platform: 'qq', title: '固定开场', body: '先说一句你好。', inject: 'inline' });
    ok(inline.ok === true, '新建内联自定义段');
    ok(listPromptSegments(tmp, 'qq').segments.find((item) => item.id === inline.id).inject === 'inline', '内联标记');
    ok(addCustomSegment(tmp, { platform: 'qq', title: '' }).ok === false, '自定义段必须有名字');
    const varCustom = addCustomSegment(tmp, { platform: 'qq', title: '变量段', body: '主人是 {{owner}}' });
    ok(varCustom.ok === false && varCustom.code === 'PROMPT_CUSTOM_VARIABLE', '页面自定义段拒绝变量');
    const plainCustom = addCustomSegment(tmp, { platform: 'qq', title: '纯文本段', body: '先说你好。' });
    ok(plainCustom.ok === true, '纯文本自定义段仍可建');
    const varSave = saveSegment(tmp, { platform: 'qq', id: plainCustom.id, body: '改成 {{owner}}' });
    ok(varSave.ok === false && varSave.code === 'PROMPT_CUSTOM_VARIABLE', '已建自定义段也拒绝改成变量');

    const removed = removeCustomSegment(tmp, { platform: 'qq', id: inline.id });
    ok(removed.ok === true && !listPromptSegments(tmp, 'qq').segments.some((item) => item.id === inline.id), '删除自定义段');
    ok(!listPromptSegments(tmp, 'main').layout.includes(inline.id), '删除后从所有布局移除');

    // 上限：再建 19 个（已有 1 个全局），第 20 个应被拒绝。
    let last = null;
    for (let i = 0; i < 21; i += 1) {
      last = addCustomSegment(tmp, { platform: 'qq', title: `批量 ${i}` });
      if (!last.ok) break;
    }
    ok(last && last.ok === false && last.code === 'PROMPT_CUSTOM_LIMIT', '自定义段上限 20');
  }

  // ── 7. 一键初始化 ───────────────────────────────────────────────────────
  {
    saveSegment(tmp, { platform: 'qq', id: 'qq-expression', body: '【QQ 表达】会残留' });
    const inited = initPromptModules(tmp, { platform: 'qq' });
    ok(inited.ok === true, '一键初始化');
    const listed = listPromptSegments(tmp, 'qq');
    ok(listed.layout.length === DEFAULT_LAYOUTS.qq.length, '布局回默认');
    ok(!listed.segments.some((item) => item.id === 'qq-expression' && item.body.includes('会残留')), '覆盖被清');
    ok(!listed.layout.some((id) => listed.segments.find((item) => item.id === id)?.kind === 'custom'), '本板块布局里没有自定义段');
    const gate = savePromptGates(tmp, 'qq', { requiredReads: ['qq-framework'], enforceAt: 'close' });
    ok(gate.ok === true, '门禁仍可保存（初始化不清门禁）');
  }

  // ── 8. 门禁校验 ─────────────────────────────────────────────────────────
  {
    const bad = savePromptGates(tmp, 'qq', { requiredReads: ['no-such-segment'] });
    ok(bad.ok === false && bad.code === 'PROMPT_GATE_ID', '门禁拒绝未知 id');
    const off = savePromptGates(tmp, 'qq', { requiredReads: [], requiredTools: [], enforceAt: 'off' });
    ok(off.ok === true && readPromptGates(tmp, 'qq').enforceAt === 'off', '门禁可关');
  }

  // ── 9. 复制到其他角色 ───────────────────────────────────────────────────
  {
    addCustomSegment(tmp, { platform: 'qq', title: '复制测试', body: 'x' });
    saveSegment(tmp, { platform: 'qq', id: 'qq-expression', body: '【QQ 表达】复制源' });
    const copied = copyPromptModules(tmp, tmp2);
    ok(copied.ok === true, '复制到其他角色');
    ok(listPromptSegments(tmp2, 'qq').segments.find((item) => item.id === 'qq-expression').body === '【QQ 表达】复制源', '目标角色拿到覆盖');
    ok(listPromptSegments(tmp2, 'qq').segments.some((item) => item.title === '复制测试'), '目标角色拿到自定义段');
    ok(copyPromptModules(tmp, tmp).ok === false, '不能复制给自己');
  }

  // ── 10. v2 迁移 ─────────────────────────────────────────────────────────
  {
    const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-seg-v2-'));
    fs.writeFileSync(path.join(legacy, 'prompt-modules.json'), JSON.stringify({
      version: 2,
      platforms: {
        qq: {
          modules: {
            'qq-expression': { body: '【QQ 表达】旧版覆盖', enabled: true },
            'qq-scene': { body: '旧场景', enabled: false },
          },
          gates: { requiredReads: ['pointer-address'], enforceAt: 'close' },
        },
      },
      global: { modules: { 'global-style': { body: '旧语气' } } },
    }), 'utf8');
    const migrated = readPromptModules(legacy);
    ok(migrated.version === 4, 'v2 读成 v4 安全形状');
    ok(migrated.upgradeRequired === true, 'v2 store 标 upgradeRequired（运行时不静默迁移）');
    ok(listPromptSegments(legacy, 'qq').upgradeRequired === true, 'v2 列表也带 upgradeRequired');
    const blocked = saveSegment(legacy, { platform: 'qq', id: 'qq-expression', body: '【QQ 表达】新版' });
    ok(blocked.ok === false && blocked.code === 'PROMPT_UPGRADE_REQUIRED', 'v2 保存被 PROMPT_UPGRADE_REQUIRED 拒绝');
    ok(!fs.existsSync(path.join(legacy, 'prompt-modules.v2.bak')), '拒绝保存时不写备份/不改原文件');
    ok(JSON.parse(fs.readFileSync(path.join(legacy, 'prompt-modules.json'), 'utf8')).version === 2, '原文件保持 v2');
    fs.rmSync(legacy, { recursive: true, force: true });
  }

  // ── 11. 旧入口兼容 ──────────────────────────────────────────────────────
  {
    const saved = savePromptModule(tmp, { platform: 'qq', id: 'qq-wake-tail', body: '【醒来】这里是测试群' });
    ok(saved.ok === true && Array.isArray(saved.modules), 'savePromptModule 仍返回 modules');
    ok(promptModuleExtra(tmp, 'qq', 'qq-wake-tail').includes('测试群'), '旧 append 入口生效');
  }

  // ── 12. P62-R5：store 归一/迁移等价快照（默认/v1/v2/v3/v4 → readPromptModules 输出）──
  {
    const storeFixture = JSON.parse(fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'prompt-modules-store-migration.json'), 'utf8',
    ));
    for (const item of storeFixture.cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-store-'));
      try {
        if (item.store !== null) {
          fs.writeFileSync(path.join(dir, 'prompt-modules.json'), `${JSON.stringify(item.store, null, 2)}\n`, 'utf8');
        }
        const actual = readPromptModules(dir);
        assert.deepStrictEqual(actual, item.expected, `store 迁移快照 ${item.name}`);
        ok(true, `P62-R5 store 迁移快照 ${item.name}（${item.note}）`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    // 备份文件名模式：写 registry 30 的 store 前留 prompt-modules.v30.bak（原样文件，只留第一次）。
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-store-bak-'));
    try {
      fs.writeFileSync(path.join(backupDir, 'prompt-modules.json'),
        JSON.stringify({ version: 4, registryVersion: 30, layout: { qq: ['qq-framework'] }, segments: {} }), 'utf8');
      const before = fs.readFileSync(path.join(backupDir, 'prompt-modules.json'), 'utf8');
      const saved = saveSegment(backupDir, { platform: 'qq', id: 'qq-framework', body: '【QQ 框架】备份测试' });
      ok(saved.ok === true, 'registry 30 store 可保存（30 是运行时迁移边界）');
      ok(fs.existsSync(path.join(backupDir, 'prompt-modules.v30.bak')), '写盘前留 prompt-modules.v30.bak');
      ok(fs.readFileSync(path.join(backupDir, 'prompt-modules.v30.bak'), 'utf8') === before, '备份是写盘前原文件');
      ok(JSON.parse(fs.readFileSync(path.join(backupDir, 'prompt-modules.json'), 'utf8')).registryVersion === REGISTRY_VERSION,
        `写回 registry ${REGISTRY_VERSION}`);
    } finally {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmp2, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-segments 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-segments 通过');
