#!/usr/bin/env node
/**
 * P65-R7：聊天时间分段门禁（纯逻辑，正负样本）。
 *
 * 钉住 `mobile/time-divider.js`：
 * 1. 间隔 ≥5 分钟显示时刻；<5 分钟不显示；同一分钟不重复；
 * 2. 跨天显示「今天 / 昨天 / M 月 D 日」+ 时刻（本地时区，不按 UTC 跨错）；
 * 3. 第一条消息显示日期 + 时刻；坏时间/缺字段不炸；
 * 4. 同人连发（同一天、<5 分钟）判定为 grouped；换人/跨天/超 5 分钟不 grouped。
 *
 * 运行：node scripts/test-mobile-time-divider.mjs
 * @domain mobile
 */
import {
  DIVIDER_GAP_MS, dayKeyOf, dayTextOf, clockOf, dividerFor, isSameSender, isGrouped, timeOf,
} from '../plugins/dsh-genzai-sim-agi/mobile/time-divider.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${actual}，实际 ${expected}`);

const NOW = new Date(2026, 11, 12, 20, 10, 0).getTime();
const at = (h, m, day = 12) => new Date(2026, 11, day, h, m, 0).toISOString();

// ── 1. 刻度与基础格式化 ─────────────────────────────────────────────────
eq(DIVIDER_GAP_MS, 5 * 60 * 1000, '间隔阈值 = 5 分钟');
eq(timeOf(''), 0, '空时间 → 0');
eq(timeOf('not-a-date'), 0, '坏时间 → 0');
eq(dayKeyOf(at(20, 4)), '2026-12-12', '日期键用本地日期');
eq(dayTextOf(at(20, 4), NOW), '今天', '今天');
eq(dayTextOf(at(20, 4, 11), NOW), '昨天', '昨天');
eq(dayTextOf(at(20, 4, 9), NOW), '12 月 9 日', '更早显示 M 月 D 日');
eq(clockOf(at(9, 5)), '09:05', '时刻补零');

// ── 2. 第一条消息：日期 + 时刻 ──────────────────────────────────────────
const first = dividerFor(null, { at: at(9, 5) }, NOW);
ok(first.show === true && first.kind === 'day', '第一条：显示日期段');
eq(first.text, '今天 09:05', '第一条：今天 + 时刻');

// ── 3. 正负样本：≥5 分钟才出现时刻 ──────────────────────────────────────
const fourMin = dividerFor({ at: at(9, 5) }, { at: at(9, 9) }, NOW);
eq(fourMin.show, false, '负样本：间隔 4 分钟不显示时刻');
const fiveMin = dividerFor({ at: at(9, 5) }, { at: at(9, 10) }, NOW);
eq(fiveMin.show, true, '正样本：间隔 5 分钟显示时刻');
eq(fiveMin.kind, 'time', '同一天只显示时刻');
eq(fiveMin.text, '09:10', '同一天时刻不带「今天」');
const sameMinute = dividerFor({ at: at(9, 5, 12) }, { at: at(9, 5, 12) }, NOW);
eq(sameMinute.show, false, '负样本：同一分钟不重复');
const irregular = dividerFor({ at: new Date(2026, 11, 12, 9, 5, 0, 123).toISOString() },
  { at: new Date(2026, 11, 12, 9, 10, 0, 900).toISOString() }, NOW);
ok(irregular.show === true && irregular.text.length === 5, '毫秒时间也能算出 HH:MM');

// ── 4. 跨天：日期 + 时刻 ────────────────────────────────────────────────
const crossDay = dividerFor({ at: at(23, 58, 11) }, { at: at(0, 3, 12) }, NOW);
ok(crossDay.show === true && crossDay.kind === 'day', '跨天：显示日期段');
eq(crossDay.text, '今天 00:03', '跨天：今天 + 时刻');
const crossDay2 = dividerFor({ at: at(22, 0, 10) }, { at: at(9, 0, 11) }, NOW);
eq(crossDay2.text, '昨天 09:00', '跨天：昨天 + 时刻');
const backwards = dividerFor({ at: at(9, 0) }, { at: at(8, 0) }, NOW);
ok(backwards.show === true && backwards.crossDay === true, '时间倒退（乱序缓存）也分段，不静默并在一起');

// ── 5. 坏数据不炸 ───────────────────────────────────────────────────────
const bad = dividerFor({ at: 'bad' }, { at: 'bad' }, NOW);
eq(bad.show, false, '当前消息时间坏 → 不分段');
const noAt = dividerFor({ at: at(9, 0) }, {}, NOW);
eq(noAt.show, false, '当前消息缺 at → 不分段');

// ── 6. 同人连发收紧间距 ─────────────────────────────────────────────────
const her1 = { at: at(9, 0), role: 'assistant', characterId: 'char-a' };
const her2 = { at: at(9, 2), role: 'assistant', characterId: 'char-a' };
const her3 = { at: at(9, 20), role: 'assistant', characterId: 'char-a' };
const other = { at: at(9, 2), role: 'assistant', characterId: 'char-b' };
ok(isSameSender(her1, her2), '同角色算同一人');
eq(isSameSender(her1, other), false, '不同角色不算同一人');
eq(isGrouped(her1, her2), true, '同人 2 分钟内：间距收紧');
eq(isGrouped(her2, her3), false, '同人但隔 18 分钟：不收紧');
eq(isGrouped(her1, other), false, '换人：不收紧');
eq(isGrouped(null, her1), false, '第一条：不收紧');
eq(isGrouped(her1, { at: at(9, 2), role: 'owner' }), false, '我和她之间不收紧');
eq(isGrouped({ at: at(23, 50, 11), role: 'assistant', characterId: 'char-a' },
  { at: at(0, 5, 12), role: 'assistant', characterId: 'char-a' }), false, '跨天不收紧');

console.log(`✓ test-mobile-time-divider（${passed} 断言）`);
