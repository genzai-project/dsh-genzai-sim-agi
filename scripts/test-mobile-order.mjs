#!/usr/bin/env node
/**
 * P65-R4：首页混排顺序纯逻辑门禁（`mobile/order.js`）。
 *
 * 钉住：房间 key 规则（c:<角色id> / g:<房间id>）、本机顺序覆盖、缺省项按最后活动时间补位、
 * 失效/重复项收敛、重复房间去重、空列表/空顺序、群私聊混合、不改入参、上限。
 * 只读源码模块，不连网关、不写 data/。
 *
 * 运行：node scripts/test-mobile-order.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile', 'order.js')).href);
const {
  ROOM_ORDER_LIMIT, roomKeyOf, normalizeRoomOrder, activityOf, mergeRoomOrder,
} = mod;

const at = (iso) => new Date(iso).getTime();
const priv = (id, iso) => ({ kind: 'private', id, characterId: id, name: id, lastMessage: iso ? { at: iso, text: 'x' } : null });
const group = (id, iso) => ({ kind: 'group', id, name: id, lastMessage: iso ? { at: iso, text: 'x' } : null });

// ── key 规则 ─────────────────────────────────────────────────────────────
assert.equal(roomKeyOf(priv('char-a')), 'c:char-a');
assert.equal(roomKeyOf(group('room-home')), 'g:room-home');
assert.equal(roomKeyOf({ kind: 'private', characterId: 'char-a', id: 'other' }), 'c:char-a', '私聊优先 characterId');
assert.equal(roomKeyOf({ kind: 'group' }), '', '没 id 没有 key');
assert.equal(roomKeyOf(null), '', 'null 安全');
assert.equal(roomKeyOf({ kind: 'private', id: '  x  ' }), 'c:x', 'trim');
assert.equal(roomKeyOf({ id: 'legacy' }), 'c:legacy', '缺 kind 当私聊');

// ── activity ─────────────────────────────────────────────────────────────
assert.equal(activityOf({ lastMessage: { at: '2026-12-09T10:00:00.000Z' } }), at('2026-12-09T10:00:00.000Z'));
assert.equal(activityOf({ updatedAt: '2026-12-08T10:00:00.000Z' }), at('2026-12-08T10:00:00.000Z'), '没有最后一句用 updatedAt');
assert.equal(activityOf({}), 0);
assert.equal(activityOf({ lastMessage: { at: 'not-a-date' } }), 0, '坏时间算 0');

// ── 收敛 ─────────────────────────────────────────────────────────────────
const valid = new Set(['c:a', 'c:b', 'g:g1']);
assert.deepEqual(normalizeRoomOrder(['c:b', 'c:a', 'c:b', 'c:gone', '', 'c:a'], valid), ['c:b', 'c:a'],
  '去重 + 丢弃失效项，保留第一次出现');
assert.deepEqual(normalizeRoomOrder(['c:a'], new Set()), [], '没有合法项就空');
assert.deepEqual(normalizeRoomOrder(null, valid), [], '非数组顺序安全');
assert.deepEqual(normalizeRoomOrder(['c:a', 7, null], new Set(['c:a', 'c:7'])), ['c:a'], '非字符串 key 丢弃');
assert.equal(normalizeRoomOrder(Array.from({ length: 300 }, (_, i) => `c:${i}`), new Set(Array.from({ length: 300 }, (_, i) => `c:${i}`))).length,
  ROOM_ORDER_LIMIT, `顺序上限 ${ROOM_ORDER_LIMIT}`);

// ── 空列表 / 空顺序 ──────────────────────────────────────────────────────
assert.deepEqual(mergeRoomOrder([], []), [], '空列表空顺序');
assert.deepEqual(mergeRoomOrder(null, ['c:a']), [], '非数组房间安全');
const single = mergeRoomOrder([priv('a')], []);
assert.equal(single.length, 1);
assert.equal(roomKeyOf(single[0]), 'c:a');

// ── 缺省按最后活动倒序补位 ───────────────────────────────────────────────
const rooms = [
  priv('old', '2026-12-01T10:00:00.000Z'),
  priv('new', '2026-12-09T10:00:00.000Z'),
  group('g-mid', '2026-12-05T10:00:00.000Z'),
];
assert.deepEqual(mergeRoomOrder(rooms, []).map(roomKeyOf), ['c:new', 'g:g-mid', 'c:old'],
  '默认按最后活动倒序（私聊 + 群聊混排）');
assert.deepEqual(rooms.map(roomKeyOf), ['c:old', 'c:new', 'g:g-mid'], '不改入参数组');

// ── 本机顺序覆盖 ─────────────────────────────────────────────────────────
assert.deepEqual(mergeRoomOrder(rooms, ['c:old', 'g:g-mid', 'c:new']).map(roomKeyOf),
  ['c:old', 'g:g-mid', 'c:new'], '本机顺序优先于时间');
assert.deepEqual(mergeRoomOrder(rooms, ['g:g-mid']).map(roomKeyOf), ['g:g-mid', 'c:new', 'c:old'],
  '顺序只给一项：其余按时间补在后面');
assert.deepEqual(mergeRoomOrder(rooms, ['c:gone', 'c:old']).map(roomKeyOf), ['c:old', 'c:new', 'g:g-mid'],
  '失效项自动收敛');

// ── 重复 id / 重复顺序 ───────────────────────────────────────────────────
assert.deepEqual(mergeRoomOrder([priv('a'), priv('a', '2026-12-09T10:00:00.000Z')], []).length, 1,
  '同一角色只留第一次出现（不出现两张卡）');
assert.deepEqual(mergeRoomOrder(rooms, ['c:old', 'c:old', 'c:new']).map(roomKeyOf), ['c:old', 'c:new', 'g:g-mid'],
  '顺序里重复项收敛成一次');

// ── 群私聊混合 / 时间相同稳定 ─────────────────────────────────────────────
const mixed = [group('g1', '2026-12-09T10:00:00.000Z'), priv('a', '2026-12-09T10:00:00.000Z'), group('g2', '2026-12-09T10:00:00.000Z')];
assert.deepEqual(mergeRoomOrder(mixed, []).map(roomKeyOf), ['c:a', 'g:g1', 'g:g2'],
  '时间相同按 key 稳定排序（不会随机跳）');
assert.deepEqual(mergeRoomOrder(mixed, ['g:g2', 'g:g1']).map(roomKeyOf), ['g:g2', 'g:g1', 'c:a'],
  '群聊可整体排在私聊前面');

// ── 纯函数：重复调用结果一致 ──────────────────────────────────────────────
const order = ['g:g-mid', 'c:new'];
assert.deepEqual(
  mergeRoomOrder(rooms, order).map(roomKeyOf),
  mergeRoomOrder(rooms, order).map(roomKeyOf),
  '同一输入重复调用结果一致',
);

console.log('✓ test-mobile-order：key/收敛/覆盖/补位/去重/空列表/群私聊混排');
