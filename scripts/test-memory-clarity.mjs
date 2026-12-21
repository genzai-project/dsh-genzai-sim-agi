#!/usr/bin/env node
/** test-memory-clarity.mjs —— 清晰度纯逻辑：1 天/7 天、读 +1、同日不重复、封顶、0 分。 */
import assert from 'node:assert/strict';
import {
  CLARITY_MAX, clampClarity, localDayKey, daysBetweenLocal,
  normalizeClarityEntry, decayEntry, applyReadBonus, effectiveClarity,
  clarityValueFor, initialShortClarity, initialLongClarity,
} from '../src/memory-clarity.js';

const t0 = new Date(2026, 10, 1, 12, 0, 0).getTime();
const day = 24 * 3600_000;

assert.equal(localDayKey(t0), '2026-11-01');
assert.equal(daysBetweenLocal(t0, t0 + day), 1);
assert.equal(clampClarity(11), 10);
assert.equal(clampClarity(-1), 0);
assert.equal(clampClarity('x'), 10);

const base = { value: 10, decayedAt: new Date(t0).toISOString(), lastReadDay: '' };

// 短时：1 天 −1；同一天读只 +1 一次。
const shortDay1 = decayEntry(base, { now: t0 + day, periodDays: 1 });
assert.equal(shortDay1.value, 9);
const shortRead = applyReadBonus(shortDay1, { now: t0 + day, periodDays: 1 });
assert.equal(shortRead.value, 10);
const shortReadAgain = applyReadBonus(shortRead, { now: t0 + day + 2 * 3600_000, periodDays: 1 });
assert.equal(shortReadAgain.value, 10, '同一天重复读不应再加');

// 长时：7 天 −1；6 天不扣。
const long6 = decayEntry(base, { now: t0 + 6 * day, periodDays: 7 });
assert.equal(long6.value, 10);
const long7 = decayEntry(base, { now: t0 + 7 * day, periodDays: 7 });
assert.equal(long7.value, 9);
const long14 = decayEntry(base, { now: t0 + 14 * day, periodDays: 7 });
assert.equal(long14.value, 8);

// 0 分不会被读到负数；读 +1 封顶 10。
assert.equal(decayEntry({ value: 1, decayedAt: base.decayedAt }, { now: t0 + 3 * day, periodDays: 1 }).value, 0);
assert.equal(applyReadBonus({ value: 10, decayedAt: base.decayedAt }, { now: t0 + day }).value, 10);

// 没有 clarity 记录时按 since 倒推。
assert.equal(clarityValueFor(null, { since: t0, now: t0 + 3 * day, periodDays: 1 }), 7);
assert.equal(clarityValueFor(null, { since: t0, now: t0 + 14 * day, periodDays: 7 }), 8);

// 旧数据迁移公式。
assert.equal(initialShortClarity(t0, t0 + 3 * day), 7);
assert.equal(initialLongClarity(t0, t0 + 14 * day), 8);
assert.equal(initialShortClarity(t0, t0 + 20 * day), 0);

// 坏数据不崩。
assert.equal(normalizeClarityEntry({ value: 'bad', decayedAt: 'bad' }, { now: t0 }).value, 10);
assert.equal(effectiveClarity(null, { now: t0 }), 10);
assert.equal(CLARITY_MAX, 10);

console.log('✅ test-memory-clarity: 全部通过');
