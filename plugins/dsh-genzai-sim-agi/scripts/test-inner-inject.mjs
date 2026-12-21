#!/usr/bin/env node
/**
 * test-inner-inject.mjs —— P58-R3：内心「按变化发」纯逻辑 + 接线。
 *
 * 钉住：
 *   · bootstrap：焦点 3 条（重要度降序、同分到期早的优先）+ 置顶心念 ≤2 + 情绪一行，≤450 字；
 *   · tick/resume：指纹没变 → 空串（连续 20 次都不发）；变了 → 只给变化项，≤250 字；
 *   · 指纹确定性：同一份 state 两次相等；对象键顺序不同但内容相同 → 相等；
 *   · 不越权：规划备注/心念流水里的敏感串不会被带进提示词；
 *   · 接线：buildMainBootstrapPrompt 带焦点 3 条；连续两次 tick 的 prompt 不含内心内容且总长 ≤2400。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  emptyInnerState, normalizeInnerState, addPlan, updatePlan, addThought, setEmotion, setFeeling,
} from '../../../src/inner-state.js';
import {
  buildInnerBlock, innerSig, innerFingerprint, focusPlans, INNER_INJECT,
} from '../../../src/inner-inject.js';
import { buildMainBootstrapPrompt, buildMainTickPrompt } from '../lib/subsystems/main-runtime.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const T0 = Date.parse('2026-12-08T02:00:00Z');
const clone = (value) => JSON.parse(JSON.stringify(value));

function seed() {
  let state = normalizeInnerState(emptyInnerState(T0), T0);
  state = addPlan(state, { layer: 'short', text: '浇花', importance: 8 }, T0);
  state = addPlan(state, { layer: 'short', text: '回主人消息', importance: 9 }, T0 + 1);
  state = addPlan(state, { layer: 'medium', text: '整理这个月的记忆', importance: 6 }, T0 + 2);
  state = addPlan(state, { layer: 'long', text: '学会自己检查日志', importance: 6, dueAt: '2026-12-30' }, T0 + 3);
  state = addPlan(state, { layer: 'long', text: '远期的事', importance: 6, dueAt: '2027-06-30' }, T0 + 4);
  state = addPlan(state, { layer: 'short', text: '不该出现在焦点里的低优先级', importance: 1 }, T0 + 5);
  state = addThought(state, { text: '还没想好怎么开口', pin: true }, T0 + 6);
  state = addThought(state, { text: '这条也是置顶', pin: true }, T0 + 7);
  state = addThought(state, { text: '这是流水，不该进提示词', pin: false }, T0 + 8);
  return state;
}

const state = seed();
const focus = focusPlans(state);
const focusIds = focus.map((plan) => String(plan.id));

// ── 1. bootstrap 块 ────────────────────────────────────────────────────────
const boot = buildInnerBlock({ state, mode: 'bootstrap', now: T0 });
ok(boot.text.length > 0 && boot.text.length <= INNER_INJECT.bootstrapMaxChars, `bootstrap ≤ ${INNER_INJECT.bootstrapMaxChars} 字`, String(boot.text.length));
ok(boot.text.includes('【内心】'), 'bootstrap 有【内心】块');
ok(boot.text.includes('焦点：'), 'bootstrap 有焦点');
ok(focus.length === 3, '焦点取 3 条', String(focus.length));
for (const plan of focus) ok(boot.text.includes(String(plan.text)), `bootstrap 焦点含「${plan.text}」`);
ok(!boot.text.includes('不该出现在焦点里的低优先级'), 'bootstrap 焦点不含低优先级规划');
ok((boot.text.match(/重要度/g) ?? []).length === 3, 'bootstrap 焦点 3 条都带重要度');
ok((boot.text.match(/心念：/) ?? []).length === 1 && boot.text.includes('还没想好怎么开口') && boot.text.includes('这条也是置顶'), 'bootstrap 带 2 条置顶心念');
ok(!boot.text.includes('这是流水，不该进提示词'), 'bootstrap 不带心念流水');
ok(boot.text.includes('情绪：') && boot.text.includes('快乐') && boot.text.includes('较低'), 'bootstrap 情绪一行用七档刻度文案');
ok(!boot.text.includes('/1000') && !boot.text.includes('scale'), '情绪行不自造词');

// 焦点排序：重要度降序 → 同分到期早的优先。
ok(focusIds[0] === String(state.plans.short.find((item) => item.text === '回主人消息').id), '最高重要度排第一');
// 第三条是重要度 6 的三条里到期最早的那条（没有 dueAt 的排在有 dueAt 的后面）。
ok(focus[2].text === '学会自己检查日志', '同重要度按到期早的优先', JSON.stringify(focus.map((plan) => [plan.text, plan.dueAt])));

// ── 2. 连续 20 次 tick、state 不变 → 20 次都空 ──────────────────────────────
{
  let sig = boot.sig;
  let injected = 0;
  let chars = 0;
  for (let i = 0; i < 20; i += 1) {
    const block = buildInnerBlock({ state, mode: 'tick', lastSig: sig, now: T0 + i * 60000 });
    sig = block.sig;
    if (block.text) { injected += 1; chars += block.chars; }
    ok(block.changed === false, `第 ${i + 1} 次 tick changed=false`);
  }
  ok(injected === 0, '连续 20 次 tick 状态不变 → 0 次注入', `${injected}`);
  console.log(`ℹ️  20 次 tick 实际注入 ${injected} 次、共 ${chars} 字`);
}

// 没有基线（升级/重启后旧会话继承）：发一次「焦点 + 情绪」压缩快照，之后靠指纹去重。
{
  const block = buildInnerBlock({ state, mode: 'tick', lastSig: '', now: T0 });
  ok(block.text.length > 0 && block.chars <= INNER_INJECT.tickMaxChars, '没有指纹时给一次压缩快照（≤tickMaxChars）', String(block.chars));
  ok(block.text.includes('焦点') && block.text.includes('情绪'), '压缩快照含焦点与情绪', block.text.slice(0, 80));
  ok(!block.text.includes('心念'), '压缩快照不带心念（避免长文）');
  ok(block.sig === boot.sig, '压缩快照同时给出指纹');
  const again = buildInnerBlock({ state, mode: 'tick', lastSig: block.sig, now: T0 + 1 });
  ok(again.text === '', '拿到指纹后立刻沉默（不会连续发）');
}

// ── 3. 改一条规划的重要度 → 只出现那一条 ───────────────────────────────────
{
  const target = state.plans.short.find((item) => item.text === '浇花');
  const changed = updatePlan(clone(state), target.id, { importance: 10, importanceLocked: true, force: true }, T0 + 100);
  const block = buildInnerBlock({ state: changed, mode: 'tick', lastSig: boot.sig, now: T0 + 100 });
  ok(block.changed && block.changed.length === 1, '改重要度只报 1 条变化', JSON.stringify(block.changed));
  ok(block.text.includes('浇花') && block.text.includes('重要度') && block.text.includes('8→10'), '变化项写明重要度 8→10', block.text);
  ok(!block.text.includes('回主人消息') && !block.text.includes('整理这个月的记忆'), '变化项不带无关规划');
  ok(block.chars <= INNER_INJECT.tickMaxChars, `tick ≤ ${INNER_INJECT.tickMaxChars} 字`, String(block.chars));
}

// ── 4. 新增一条规划 → 只出现新增 ───────────────────────────────────────────
{
  const changed = addPlan(clone(state), { layer: 'short', text: '买牛奶', importance: 7 }, T0 + 200);
  const block = buildInnerBlock({ state: changed, mode: 'tick', lastSig: boot.sig, now: T0 + 200 });
  ok(block.changed && block.changed.length === 1, '新增规划只报 1 条变化', JSON.stringify(block.changed));
  ok(block.text.includes('新增') && block.text.includes('买牛奶'), '变化项写「新增」+ 正文', block.text);
  ok(!block.text.includes('浇花'), '新增变化不重发已有规划');
}

// ── 5. 完成一条 → 只出现「完成 X」 ─────────────────────────────────────────
{
  const target = state.plans.short.find((item) => item.text === '浇花');
  const changed = updatePlan(clone(state), target.id, { status: 'done' }, T0 + 300);
  const block = buildInnerBlock({ state: changed, mode: 'tick', lastSig: boot.sig, now: T0 + 300 });
  ok(block.changed && block.changed.length === 1, '完成规划只报 1 条变化', JSON.stringify(block.changed));
  ok(block.text.includes('完成「浇花」'), '变化项写「完成 X」', block.text);
  ok(!block.text.includes('新增') && !block.text.includes('重要度'), '完成变化不夹带别的类型');
}

// ── 6. 新增置顶心念 → 只出现新心念 ─────────────────────────────────────────
{
  const changed = addThought(clone(state), { text: '突然想到一件小事', pin: true }, T0 + 400);
  const block = buildInnerBlock({ state: changed, mode: 'tick', lastSig: boot.sig, now: T0 + 400 });
  ok(block.changed && block.changed.length === 1, '新置顶心念只报 1 条变化', JSON.stringify(block.changed));
  ok(block.text.includes('新心念') && block.text.includes('突然想到一件小事'), '变化项写新心念正文', block.text);
  ok(!block.text.includes('还没想好怎么开口'), '新心念不重发旧置顶');
}

// ── 7. 情绪改一个值 → 只出现情绪变化 ───────────────────────────────────────
{
  const changed = setEmotion(clone(state), 'happiness', { value: 700 }, T0 + 500);
  const block = buildInnerBlock({ state: changed, mode: 'tick', lastSig: boot.sig, now: T0 + 500 });
  ok(block.changed && block.changed.length === 1, '情绪变动只报 1 条变化', JSON.stringify(block.changed));
  ok(block.text.includes('情绪') && block.text.includes('快乐') && block.text.includes('300→700'), '变化项写情绪 300→700', block.text);
  ok(block.text.includes('较高'), '情绪变化带七档文案（700→较高）', block.text);
}

// 情感变动不进提示词（只进页面）：指纹不变 → 不发。
{
  const changed = setFeeling(clone(state), 'justice', 5, T0 + 600);
  const block = buildInnerBlock({ state: changed, mode: 'tick', lastSig: boot.sig, now: T0 + 600 });
  ok(block.text === '' && block.changed === false, '情感变动只进页面、不进提示词');
}

// ── 8. 极限预算：长文本也要守住 450 / 250 ──────────────────────────────────
{
  let long = normalizeInnerState(emptyInnerState(T0), T0);
  for (let i = 0; i < 6; i += 1) {
    long = addPlan(long, { layer: 'short', text: `规划${i}：${'很长的正文'.repeat(40)}`, importance: 9 - i }, T0 + i);
  }
  long = addThought(long, { text: '心念一：'.repeat(80), pin: true }, T0 + 10);
  long = addThought(long, { text: '心念二：'.repeat(80), pin: true }, T0 + 11);
  const bootLong = buildInnerBlock({ state: long, mode: 'bootstrap', now: T0 });
  ok(bootLong.text.length <= 450, '长文本 bootstrap 仍 ≤450 字', String(bootLong.text.length));
  ok(bootLong.text.includes('情绪：'), '长文本 bootstrap 仍保留情绪行');
  const huge = addPlan(clone(long), { layer: 'short', text: '又一条'.repeat(200), importance: 10 }, T0 + 20);
  const tickLong = buildInnerBlock({ state: huge, mode: 'tick', lastSig: bootLong.sig, now: T0 + 20 });
  ok(tickLong.text.length <= 250, '长文本 tick 仍 ≤250 字', String(tickLong.text.length));
  ok(tickLong.text.endsWith('…') || tickLong.text.length <= 250, '超预算按预算截断');
}

// ── 9. 指纹确定性 ──────────────────────────────────────────────────────────
{
  ok(innerSig(state) === innerSig(clone(state)), '同一份 state 两次算出的 sig 相等');
  const reordered = clone(state);
  const reorderedTop = {
    thoughts: reordered.thoughts,
    feelings: reordered.feelings,
    emotions: reordered.emotions,
    plans: reordered.plans,
    updatedAt: reordered.updatedAt,
    version: reordered.version,
  };
  reorderedTop.plans = { long: reorderedTop.plans.long, medium: reorderedTop.plans.medium, short: reorderedTop.plans.short };
  reorderedTop.plans.short = reorderedTop.plans.short.map((plan) => ({
    importance: plan.importance, id: plan.id, status: plan.status, text: plan.text, layer: plan.layer,
  }));
  ok(innerSig(reorderedTop) === innerSig(state), '对象键顺序不同但内容相同 → sig 相等');
  ok(innerFingerprint(state) === innerFingerprint(clone(state)), '稳定序列化可复现');
  ok(innerSig(state).split('|')[0].length === 10, 'sig 前半段是 10 位哈希');
  // 追加一个流水心念（不进提示词）→ 指纹不变（置顶 id 集合没变）。
  const withStream = addThought(clone(state), { text: '流水果', pin: false }, T0 + 700);
  ok(innerSig(withStream) === innerSig(state), '流水心念不影响指纹');
}

// ── 10. 隐私：正文/备注/流水里的敏感串不出现在提示词里 ────────────────────
{
  let secret = clone(state);
  // 直接改文件/旧数据里可能已经有密钥：进提示词前还要再扫一次。
  secret.plans.short[0].text = 'sk-secret-1234567890 这是规划正文';
  secret.plans.short[0].note = 'note: sk-secret-1234567890';
  secret.thoughts.pinned[0].text = 'sk-secret-1234567890 这是置顶心念';
  secret.thoughts.stream[0].text = 'sk-secret-1234567890 这是流水';
  const bootSecret = buildInnerBlock({ state: secret, mode: 'bootstrap', now: T0 });
  ok(!bootSecret.text.includes('sk-secret-1234567890'), 'bootstrap 不原样带出密钥（规划正文/置顶心念也不行）');
  ok(bootSecret.text.includes('（含隐私内容，已跳过）'), '命中隐私的条目换成占位符而不是整块丢');
  const changedSecret = updatePlan(clone(secret), secret.plans.short[0].id, { importance: 10 }, T0 + 800);
  const tickSecret = buildInnerBlock({ state: changedSecret, mode: 'tick', lastSig: bootSecret.sig, now: T0 + 800 });
  ok(!tickSecret.text.includes('sk-secret-1234567890'), 'tick 变化项也不带敏感串');
}

// ── 11. 接线：bootstrap 带焦点 3 条；连续两次 tick 不含内心 ─────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-inner-inject-'));
try {
  const bootBlock = buildInnerBlock({ state, mode: 'bootstrap', now: T0 });
  const bootstrapPrompt = buildMainBootstrapPrompt({
    characterName: '小测', owner: '主人', characterId: 'c-test',
    characterDir: tmp, token: 'tok-test', config: {}, now: T0,
    innerBlock: bootBlock.text,
  });
  ok(bootstrapPrompt.includes('【内心】') && bootstrapPrompt.includes('焦点：'), 'bootstrap 提示词带内心块');
  for (const plan of focus) ok(bootstrapPrompt.includes(String(plan.text)), `bootstrap 提示词含焦点「${plan.text}」`);
  ok(bootstrapPrompt.includes('【会话令牌】') && bootstrapPrompt.includes('tok-test'), 'bootstrap 仍有令牌');
  ok(bootstrapPrompt.includes('【内心】') && bootstrapPrompt.indexOf('【内心】') > bootstrapPrompt.indexOf('tok-test'), '内心块在令牌/指针之后');
  const composedChars = bootstrapPrompt.length - bootBlock.text.length - 2;
  // P73-S2：六面一体/地址簿加入微信这一面后共用文案小幅增长（精简后 +74 字）；上限随结构性增长 3.6k→3.7k。
  ok(composedChars <= 3700, 'bootstrap 框架本体仍 ≤3.7k（P73-S2 六面共用文案）', String(composedChars));
  console.log(`ℹ️  bootstrap：框架 ${composedChars} 字 + 内心 ${bootBlock.chars} 字 = ${bootstrapPrompt.length} 字`);

  // 第一次 tick：有变化 → 带内心变化；第二次 tick：没变化 → 不含内心内容。
  const changedState = addPlan(clone(state), { layer: 'short', text: '去倒垃圾', importance: 7 }, T0 + 900);
  const tick1Inner = buildInnerBlock({ state: changedState, mode: 'tick', lastSig: bootBlock.sig, now: T0 + 900 });
  const tick1 = buildMainTickPrompt({
    reason: 'tick', detail: '定时想一次', characterName: '小测', owner: '主人',
    characterDir: tmp, token: 'tok-test', config: {}, commands: [],
    revision: 0, previousRevision: 0, innerSummary: tick1Inner.text, now: T0 + 900,
  });
  const tick2Inner = buildInnerBlock({ state: changedState, mode: 'tick', lastSig: tick1Inner.sig, now: T0 + 960 });
  const tick2 = buildMainTickPrompt({
    reason: 'tick', detail: '定时想一次', characterName: '小测', owner: '主人',
    characterDir: tmp, token: 'tok-test', config: {}, commands: [],
    revision: 0, previousRevision: 0, innerSummary: tick2Inner.text, now: T0 + 960,
  });
  ok(tick1.includes('变化：') && tick1.includes('去倒垃圾'), '有变化的那次 tick 带变化项');
  ok(tick1.length <= 2400, 'tick 总长 ≤2400', String(tick1.length));
  ok(!tick2.includes('变化：') && !tick2.includes('去倒垃圾'), '连续第二次 tick 不含内心内容');
  ok(tick2.includes('内心：（无变化）'), '第二次 tick 状态行显示「（无变化）」');
  ok(tick2.length <= 2400, '第二次 tick 总长 ≤2400', String(tick2.length));

  // resume 模式同样按变化发。
  const resumeInner = buildInnerBlock({ state: changedState, mode: 'resume', lastSig: tick2Inner.sig, now: T0 + 1020 });
  ok(resumeInner.text === '', 'resume 没变化 → 空串');
  const resumeChanged = buildInnerBlock({ state: changedState, mode: 'resume', lastSig: bootBlock.sig, now: T0 + 1080 });
  ok(resumeChanged.text.includes('变化：') && resumeChanged.chars <= 250, 'resume 有变化 → 只给变化项（≤250）');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-inner-inject 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-inner-inject 通过');
