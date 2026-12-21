// @domain voice-pet
// @fast
// P66-S6/R20：桌宠台词模板（不调模型、变量/seed/30s 不重复、9 相位动作映射）。
import assert from 'node:assert/strict';
import {
  DEFAULT_PET_LINES, LINE_KEYS, PHASE_LINE_KEYS, LINE_LIMITS,
  STATUS_BUBBLE_KEYS, AUTONOMY_LINE_KEYS,
  normalizeLinesDoc, linesFor, renderLine, pickLine, createLinePicker, phaseAction,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-lines.js';
import { PET_PHASES } from '../plugins/dsh-genzai-sim-agi/lib/pet-state.js';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

// ── 1. 默认台词：9 相位 + peek，每組 2–4 句、≤60 字 ──────────────────────
{
  for (const phase of PET_PHASES) {
    const list = DEFAULT_PET_LINES.phases[phase] || [];
    ok(list.length >= 2 && list.length <= 4, `${phase} 有 2–4 句（${list.length}）`);
    ok(list.every((line) => Array.from(line).length <= LINE_LIMITS.maxLineChars), `${phase} 每句 ≤60 字`);
  }
  ok((DEFAULT_PET_LINES.phases.peek || []).length >= 2, 'peek 也有台词');
  for (const key of ['click', 'pat', 'drag', 'shot', 'caught']) {
    const list = DEFAULT_PET_LINES.events[key] || [];
    ok(list.length >= 2 && list.length <= 5, `${key} 有 2–5 句（${list.length}）`);
  }
  ok((DEFAULT_PET_LINES.chatFallback || []).length >= 2, '聊天失败有模板兜底');
  ok(PHASE_LINE_KEYS.includes('peek') && LINE_KEYS.includes('chatFallback'), '台词分组含 peek/chatFallback');
  // P67-S4：状态气泡 + 自主开口各 2–5 句。
  for (const key of STATUS_BUBBLE_KEYS) {
    const list = DEFAULT_PET_LINES.status[key] || [];
    ok(list.length >= 2 && list.length <= 5, `status.${key} 有 2–5 句（${list.length}）`);
  }
  for (const key of AUTONOMY_LINE_KEYS) {
    const list = DEFAULT_PET_LINES.autonomy[key] || [];
    ok(list.length >= 2 && list.length <= 5, `autonomy.${key} 有 2–5 句（${list.length}）`);
  }
  ok(LINE_KEYS.includes('status.thinking') && LINE_KEYS.includes('autonomy.morning'), 'LINE_KEYS 含状态气泡/自主组');
}

// ── 2. 归一化：截断/缺省/多余键 ───────────────────────────────────────────
{
  const doc = normalizeLinesDoc({
    phases: {
      idle: ['一'.repeat(120), '短句'],
      thinking: [],
      unknown: ['x'],
    },
    events: { click: ['戳'.repeat(80)] },
    chatFallback: ['我在。'],
  });
  ok(doc.version === 1 && doc.phases.unknown === undefined, '未知键被丢掉');
  ok(Array.from(doc.phases.idle[0]).length === 60, '超长台词截到 60 字');
  ok(doc.phases.thinking.length >= 2, '空组回默认');
  ok(doc.events.click.length === 1 && Array.from(doc.events.click[0]).length === 60, '事件台词同样截断');
  ok(doc.phases.peek.length >= 2, '缺 peek 自动补默认');
  const tooMany = normalizeLinesDoc({ phases: { idle: ['1', '2', '3', '4', '5', '6'] } });
  ok(tooMany.phases.idle.length === LINE_LIMITS.maxLinesPerKey, '每组最多 5 句');
  const statusDoc = normalizeLinesDoc({ status: { thinking: ['想'.repeat(80)], waiting: [] }, autonomy: { morning: ['早'.repeat(80)] } });
  ok(Array.from(statusDoc.status.thinking[0]).length === 60, '状态气泡同样截到 60 字');
  ok(statusDoc.status.waiting.length >= 2, '空的状态组回默认');
  ok(Array.from(statusDoc.autonomy.morning[0]).length === 60, '自主台词同样截断');
  ok(linesFor(statusDoc, 'status.thinking').length === 1 && linesFor(statusDoc, 'autonomy.morning').length === 1, '点号 key 取子组');
  ok(linesFor(statusDoc, 'status.wat').length === 0 && linesFor(statusDoc, 'autonomy.wat').length === 0, '未知子组回空');
}

// ── 3. 变量 / seed / 30 秒不重复 ─────────────────────────────────────────
{
  ok(renderLine('{name}在做{work}', { name: '小鲸鱼', work: '画画' }) === '小鲸鱼在做画画', '变量只在 {name}/{work} 内替换');
  ok(renderLine('{name}{evil}', { name: 'A' }) === 'A{evil}', '不执行其它表达式');
  const a = pickLine(DEFAULT_PET_LINES, 'idle', { seed: 7, name: '小鲸鱼' });
  const b = pickLine(DEFAULT_PET_LINES, 'idle', { seed: 7, name: '小鲸鱼' });
  ok(a === b && a.length > 0, '同 seed 可复现');
  const different = pickLine(DEFAULT_PET_LINES, 'idle', { seed: 8, name: '小鲸鱼' });
  ok(typeof different === 'string', '不同 seed 也返回台词');

  const picker = createLinePicker({ doc: DEFAULT_PET_LINES, seed: 3, now: () => 0 });
  const first = picker.pick('thinking', { at: 1000 });
  const second = picker.pick('thinking', { at: 2000 });
  ok(first && second && first !== second, '30 秒内换一句，不重复');
  const third = picker.pick('thinking', { at: 35000 });
  ok(typeof third === 'string' && third.length > 0, '30 秒后可以再选');
  ok(picker.getStats().picks === 3, 'picker 记次数');
  ok(linesFor(DEFAULT_PET_LINES, 'no-such').length === 0, '未知 key 返回空');
}

// ── 4. 9 相位动作映射 ────────────────────────────────────────────────────
{
  const expected = {
    idle: 'idle', thinking: 'work', tool: 'work', waiting: 'idle', asking: 'click',
    helper: 'work', queued: 'idle', done: 'done', failed: 'scared', peek: 'scared',
  };
  for (const [phase, action] of Object.entries(expected)) ok(phaseAction(phase) === action, `${phase} → ${action}`, phaseAction(phase));
  ok(phaseAction('') === 'idle' && phaseAction('wat') === 'idle', '未知相位回 idle');
}

if (failures) {
  console.error(`\n❌ test-pet-lines 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-lines 通过');
