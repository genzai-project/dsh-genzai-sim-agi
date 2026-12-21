#!/usr/bin/env node
/**
 * P59-R15：群聊数据/权限/设置（纯逻辑 + 宿主存储 + 桌面/手机接口形状）。
 *
 * 钉住：默认房间「她的家」= 主人 + 已启用角色；禁用=暂离不踢；设置默认值/夹取；
 * 发言/投递/互聊链闸门；消息白名单 10 字段；512KB 轮转、90 天保留、原子写、备份 ≤10、
 * 审计只记动作/拒因/条数；`data/mobile/groups*` 首次写入才创建。
 * 临时目录夹具，不读真实 data/，不发 QQ。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_GROUP_SETTINGS,
  DEFAULT_ROOM_ID,
  DEFAULT_ROOM_NAME,
  GROUP_MAX_MEMBERS,
  GROUP_VERSION,
  buildDefaultRoom,
  evaluateChain,
  evaluateDispatch,
  evaluateSpeech,
  isMember,
  memberRows,
  messageShape,
  normalizeRoomId,
  normalizeRoomSettings,
  noteDispatch,
  noteSpeech,
  publicRoom,
  sanitizeRoomName,
} from '../src/mobile/groups.js';
import {
  GROUPS_BACKUP_KEEP,
  GROUPS_MAX_ROOMS,
  MESSAGE_ROTATE_BYTES,
  createMobileGroupsService,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-groups.js';
import { createMobileGroupsHandlers } from '../plugins/dsh-genzai-sim-agi/lib/routes/mobile-groups.js';

const roots = [];
const BASE = 1_800_000_000_000;
let clock = BASE;
const nowFn = () => clock;

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-groups-'));
  roots.push(dir);
  return dir;
}

function character(id, name, enabled = true) {
  return { id, name, enabled };
}

function setup({ enabledB = false, dir = tempRoot() } = {}) {
  const characters = [];
  const made = [
    { id: 'char-a', name: '小A', dir: path.join(dir, 'characters', 'char-a'), enabled: true },
    { id: 'char-b', name: '小B', dir: path.join(dir, 'characters', 'char-b'), enabled: enabledB },
    { id: 'char-c', name: '小C', dir: path.join(dir, 'characters', 'char-c'), enabled: false },
  ];
  characters.push(...made);
  const service = createMobileGroupsService({
    dataRoot: dir,
    listCharacters: () => characters,
    characterPaths: (id) => ({ dir: path.join(dir, 'characters', id) }),
    fleetSnapshot: () => ({ characters }),
    now: nowFn,
    profiles: { summary: (id) => ({ avatarVersion: id === 'char-a' ? 'av-a' : '' }) },
  });
  return { dir, service, characters };
}

const settingsOf = (service) => service.list().rooms[0].settings;
const roomKey = (room) => room.id;

try {
  // ── 常量与设置默认值 ────────────────────────────────────────────────────
  assert.equal(GROUP_VERSION, 1);
  assert.equal(DEFAULT_ROOM_ID, 'room-home');
  assert.equal(DEFAULT_ROOM_NAME, 'ta 的家');
  assert.deepEqual({ ...DEFAULT_GROUP_SETTINGS }, {
    maxRepliesPerMinute: 6,
    maxPerHour: 60,
    cooldownMs: 8000,
    maxChars: 500,
    allowCharacterToCharacter: true,
    maxChainDepth: 2,
    maxDispatchesPerHour: 20,
    maxDispatchesPerMinute: 3,
  });

  // ── normalizeRoomSettings：缺项补默认 / 夹取 / 布尔严格 ─────────────────
  assert.deepEqual(normalizeRoomSettings(null), { ...DEFAULT_GROUP_SETTINGS });
  const clamped = normalizeRoomSettings({
    maxRepliesPerMinute: 0,
    maxPerHour: 9999,
    cooldownMs: -5,
    maxChars: 1,
    allowCharacterToCharacter: 'yes',
    maxChainDepth: 99,
    maxDispatchesPerHour: 0,
    maxDispatchesPerMinute: 999,
  });
  assert.equal(clamped.maxRepliesPerMinute, 1);
  assert.equal(clamped.maxPerHour, 600);
  assert.equal(clamped.cooldownMs, 0);
  assert.equal(clamped.maxChars, 20);
  assert.equal(clamped.allowCharacterToCharacter, true, '非布尔回落默认 true');
  assert.equal(clamped.maxChainDepth, 10);
  assert.equal(clamped.maxDispatchesPerHour, 1);
  assert.equal(clamped.maxDispatchesPerMinute, 30);
  assert.equal(normalizeRoomSettings({ allowCharacterToCharacter: false }).allowCharacterToCharacter, false);
  assert.equal('bogus' in normalizeRoomSettings({ bogus: 1 }), false, '不认识的键不进设置');

  // ── 房间名 / id ─────────────────────────────────────────────────────────
  assert.equal(sanitizeRoomName('  她 的 家  '), '她 的 家');
  assert.equal(sanitizeRoomName('a\nb\tc'), 'a b c');
  assert.equal(Array.from(sanitizeRoomName('名'.repeat(40))).length, 30);
  assert.equal(sanitizeRoomName(123), '123');
  assert.equal(sanitizeRoomName('   '), '');
  assert.equal(normalizeRoomId('room-home'), 'room-home');
  assert.equal(normalizeRoomId('../etc'), '');
  assert.equal(normalizeRoomId('a b'), '');
  assert.equal(normalizeRoomId('中'.repeat(2)), '');
  assert.equal(normalizeRoomId('x'.repeat(65)), '');

  // ── 默认房间 / 成员 ────────────────────────────────────────────────────
  const built = buildDefaultRoom({
    ownerId: 'owner',
    characters: [character('a', 'A', true), character('b', 'B', false), character('c', 'C')],
    now: BASE,
  });
  assert.equal(built.id, DEFAULT_ROOM_ID);
  assert.equal(built.name, DEFAULT_ROOM_NAME);
  assert.deepEqual(built.members, ['a', 'c'], '只加已启用角色（缺 enabled 视为启用）');
  assert.equal(built.createdAt, new Date(BASE).toISOString());
  assert.equal(built.updatedAt, built.createdAt);
  assert.deepEqual(built.settings, { ...DEFAULT_GROUP_SETTINGS });
  assert.equal(isMember(built, 'a'), true);
  assert.equal(isMember(built, 'b'), false);
  assert.equal(isMember(built, ''), false);
  const rows = memberRows(
    { members: ['a', 'b', 'missing', 'a'] },
    [character('a', 'A', true), character('b', 'B', false)],
  );
  assert.equal(rows.length, 3, '成员去重');
  assert.deepEqual(rows[0], { id: 'a', name: 'A', enabled: true, away: false });
  assert.equal(rows[1].away, true);
  assert.equal(rows[1].enabled, false);
  assert.equal(rows[2].missing, true);
  assert.equal(rows[2].away, true);
  const publicOne = publicRoom(built, { characters: [character('a', 'A', true), character('c', 'C', true)], now: BASE });
  assert.equal(publicOne.memberCount, 2);
  assert.equal(publicOne.enabledCount, 2);
  assert.equal(publicOne.awayCount, 0);
  assert.equal(JSON.stringify(publicOne).includes('characters'), false, '公开房间不含角色目录');

  // ── evaluateSpeech：房间/开关/成员/长度/速率/冷却 ───────────────────────
  const room = buildDefaultRoom({ characters: [character('a', 'A', true), character('b', 'B', true)], now: BASE });
  assert.equal(evaluateSpeech({ room, characterId: 'a', text: '你好', now: BASE }).ok, true);
  assert.equal(evaluateSpeech({ room: null, characterId: 'a', text: '你好' }).code, 'GROUP_ROOM_NOT_FOUND');
  assert.equal(evaluateSpeech({ room: { ...room, enabled: false }, characterId: 'a', text: '你好' }).code, 'GROUP_DISABLED');
  assert.equal(evaluateSpeech({ room, characterId: 'zzz', text: '你好' }).code, 'GROUP_NOT_MEMBER');
  assert.equal(evaluateSpeech({ room, characterId: 'a', text: '   ' }).code, 'GROUP_MESSAGE_INVALID');
  assert.equal(evaluateSpeech({ room, characterId: 'a', text: '字'.repeat(501) }).code, 'GROUP_TOO_LONG');
  assert.equal(evaluateSpeech({ room, characterId: 'a', text: '字'.repeat(500) }).ok, true);
  const inMinute = [BASE - 5000, BASE - 4000, BASE - 3000, BASE - 2000, BASE - 1000, BASE - 500];
  const rateMinute = evaluateSpeech({ room, characterId: 'a', text: '再说', now: BASE, state: { replies: inMinute } });
  assert.equal(rateMinute.code, 'GROUP_RATE_LIMIT');
  assert.equal(rateMinute.until, BASE - 5000 + 60_000);
  const inHour = Array.from({ length: 60 }, (_, i) => BASE - (i * 60_000) - 30_000);
  const rateHour = evaluateSpeech({ room, characterId: 'a', text: '再说', now: BASE, state: { replies: inHour } });
  assert.equal(rateHour.code, 'GROUP_RATE_LIMIT');
  assert.ok(rateHour.until > BASE);
  const cold = evaluateSpeech({ room, characterId: 'a', text: '再说', now: BASE, state: { replies: [BASE - 1000] } });
  assert.equal(cold.code, 'GROUP_CHARACTER_SILENT');
  assert.equal(cold.until, BASE - 1000 + 8000);
  assert.equal(
    evaluateSpeech({ room, characterId: 'a', text: '再说', now: BASE, state: { replies: [BASE - 9000] } }).ok,
    true,
    '冷却过了可以再说',
  );
  const shortRoom = { ...room, settings: { ...room.settings, maxChars: 20 } };
  assert.equal(evaluateSpeech({ room: shortRoom, characterId: 'a', text: '字'.repeat(21) }).code, 'GROUP_TOO_LONG');

  // ── noteSpeech：追加/有界/不改入参 ──────────────────────────────────────
  const speechState = { replies: [1, 2, 3] };
  const noted = noteSpeech(speechState, 4, { keep: 3 });
  assert.deepEqual(noted.replies, [2, 3, 4]);
  assert.deepEqual(speechState.replies, [1, 2, 3], '不改入参');
  assert.equal(noteSpeech(null, 9).replies.length, 1);

  // ── evaluateDispatch：每分钟 3 / 每小时 20 ──────────────────────────────
  const dispatchRoom = buildDefaultRoom({ characters: [character('a', 'A', true)], now: BASE });
  assert.equal(evaluateDispatch({ room: dispatchRoom, characterId: 'a', now: BASE }).ok, true);
  assert.equal(evaluateDispatch({ room: dispatchRoom, characterId: 'z', now: BASE }).code, 'GROUP_NOT_MEMBER');
  const d3 = [BASE - 3000, BASE - 2000, BASE - 1000];
  assert.equal(evaluateDispatch({ room: dispatchRoom, characterId: 'a', now: BASE, state: { dispatches: d3 } }).code, 'GROUP_RATE_LIMIT');
  const dHour = Array.from({ length: 20 }, (_, i) => BASE - (i * 120_000) - 30_000);
  assert.equal(evaluateDispatch({ room: dispatchRoom, characterId: 'a', now: BASE, state: { dispatches: dHour } }).code, 'GROUP_RATE_LIMIT');
  assert.deepEqual(noteDispatch({ dispatches: [1] }, 2, { keep: 2 }).dispatches, [1, 2]);

  // ── evaluateChain：互聊开关 / 链深 ──────────────────────────────────────
  assert.equal(evaluateChain({ room, depth: 0 }).ok, true);
  assert.equal(evaluateChain({ room, depth: 2 }).ok, true);
  assert.equal(evaluateChain({ room, depth: 3 }).code, 'GROUP_CHARACTER_SILENT');
  const noInter = { ...room, settings: { ...room.settings, allowCharacterToCharacter: false } };
  assert.equal(evaluateChain({ room: noInter, depth: 1 }).code, 'GROUP_CHARACTER_SILENT');
  assert.equal(evaluateChain({ room: { ...room, enabled: false }, depth: 0 }).code, 'GROUP_DISABLED');

  // ── messageShape：10 字段白名单 ─────────────────────────────────────────
  const shaped = messageShape({
    id: 'gm-1', at: BASE, roomId: 'room-home', role: 'character', characterId: 'char-a',
    name: '小A', avatarVersion: 'av-a', text: '你好\r\n世界', replyTo: 'gm-0', chainDepth: 6,
    dir: 'D:/secret', token: 'tok-123',
  }, { now: BASE });
  assert.equal(shaped.ok, true);
  assert.deepEqual(Object.keys(shaped.message).sort(), [
    'at', 'avatarVersion', 'chainDepth', 'characterId', 'id', 'name', 'replyTo', 'role', 'roomId', 'text',
  ]);
  assert.equal(shaped.message.text, '你好\n世界');
  assert.equal(shaped.message.dir, undefined);
  assert.equal(shaped.message.token, undefined);
  assert.equal(shaped.message.chainDepth, 6);
  const ownerShaped = messageShape({ id: 'gm-2', at: BASE, roomId: 'room-home', role: 'owner', text: '主人在' });
  assert.equal(ownerShaped.message.characterId, '');
  assert.equal(ownerShaped.message.name, '主人');
  assert.equal(messageShape({ id: '', roomId: 'room-home', role: 'owner', text: 'x' }).code, 'GROUP_MESSAGE_INVALID');
  assert.equal(messageShape({ id: 'gm-3', roomId: 'room-home', role: 'system', text: 'x' }).code, 'GROUP_MESSAGE_INVALID');
  assert.equal(messageShape({ id: 'gm-4', roomId: '', role: 'owner', text: 'x' }).code, 'GROUP_ROOM_NOT_FOUND');
  assert.equal(messageShape({ id: 'gm-5', roomId: 'room-home', role: 'character', text: 'x' }).code, 'GROUP_MESSAGE_INVALID');
  assert.equal(messageShape({ id: 'gm-6', roomId: 'room-home', role: 'owner', text: '   ' }).code, 'GROUP_MESSAGE_INVALID');
  assert.equal(messageShape({ id: 'gm-7', roomId: 'room-home', role: 'owner', text: '字'.repeat(4100) }).message.text.length, 4000);
  assert.equal(messageShape({ id: 'gm-8', roomId: 'room-home', role: 'owner', text: 'x', chainDepth: 99 }).message.chainDepth, 20);

  // ── 宿主：构造不建目录；首次 list 才落盘 ────────────────────────────────
  {
    const { dir, service } = setup();
    assert.equal(fs.existsSync(path.join(dir, 'mobile')), false, '构造不创建 data/mobile');
    assert.equal(fs.existsSync(path.join(dir, 'backups')), false, '构造不创建 backups');
    const listed = service.list();
    assert.equal(listed.ok, true);
    assert.equal(listed.roomCount, 1);
    assert.equal(listed.rooms[0].id, DEFAULT_ROOM_ID);
    assert.equal(listed.rooms[0].name, DEFAULT_ROOM_NAME);
    assert.deepEqual(listed.rooms[0].members.map((row) => row.id), ['char-a']);
    assert.equal(fs.existsSync(path.join(dir, 'mobile', 'groups.json')), true);
    const audit1 = service.auditTail({ limit: 10 }).entries;
    assert.equal(audit1.filter((item) => item.action === 'room-create').length, 1);
    const again = service.list();
    assert.equal(again.ok, true);
    assert.equal(service.ensureDefaultRoom().changed, false, '默认房间幂等');
    assert.equal(service.auditTail({ limit: 10 }).entries.filter((item) => item.action === 'room-create').length, 1, '不重复建');
  }

  // ── 成员随名册：启用加入；禁用保留成员但标 away ─────────────────────────
  {
    const { service, characters } = setup();
    service.list();
    characters[1].enabled = true;
    const listed = service.list();
    assert.deepEqual(listed.rooms[0].members.map((row) => row.id), ['char-a', 'char-b']);
    assert.equal(listed.rooms[0].members[1].enabled, true);
    characters[1].enabled = false;
    const after = service.list();
    assert.deepEqual(after.rooms[0].members.map((row) => row.id), ['char-a', 'char-b'], '禁用不踢人');
    const b = after.rooms[0].members.find((row) => row.id === 'char-b');
    assert.equal(b.enabled, false);
    assert.equal(b.away, true);
    assert.equal(after.rooms[0].awayCount, 1);
  }

  // ── 主人发言 / sync / 消息文件 ─────────────────────────────────────────
  {
    const { dir, service } = setup();
    service.list();
    clock = BASE + 1000;
    const sent = service.sendOwner({ text: '大家晚上好' });
    assert.equal(sent.ok, true);
    assert.equal(sent.message.role, 'owner');
    assert.equal(sent.message.name, '主人');
    assert.equal(sent.message.text, '大家晚上好');
    assert.equal(sent.message.roomId, DEFAULT_ROOM_ID);
    const file = path.join(dir, 'mobile', 'groups', DEFAULT_ROOM_ID, 'messages.jsonl');
    assert.equal(fs.existsSync(file), true);
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
    const synced = service.sync({});
    assert.equal(synced.ok, true);
    assert.equal(synced.count, 1);
    assert.equal(synced.messages[0].id, sent.message.id);
    assert.equal(synced.lastMessageId, sent.message.id);
    assert.equal(JSON.stringify(synced).includes(dir), false, '接口不回数据根路径');
    assert.equal(service.sendOwner({ text: '   ' }).code, 'GROUP_MESSAGE_INVALID');
    assert.equal(service.sendOwner({ text: '字'.repeat(4001) }).code, 'GROUP_TOO_LONG');
    clock = BASE + 2000;
    const second = service.sendOwner({ text: '第二句' });
    const cursor = service.sync({}).messages[0].id;
    const delta = service.sync({ since: cursor });
    assert.equal(delta.count, 1);
    assert.equal(delta.messages[0].id, second.message.id);
    assert.equal(delta.sinceFound, true);
    const limited = service.sync({ limit: 1 });
    assert.equal(limited.count, 1);
    assert.equal(limited.hasMore, true);
  }

  // ── 角色发言 / 拒绝码 / 审计 ───────────────────────────────────────────
  {
    const { dir, service } = setup();
    service.list();
    clock = BASE + 1000;
    const ownerMsg = service.sendOwner({ text: '在吗' }).message;
    const said = service.appendCharacterMessage({
      characterId: 'char-a', name: '小A', text: '在的', replyTo: ownerMsg.id,
    });
    assert.equal(said.ok, true);
    assert.equal(said.message.role, 'character');
    assert.equal(said.message.characterId, 'char-a');
    assert.equal(said.message.name, '小A');
    assert.equal(said.message.avatarVersion, 'av-a');
    assert.equal(said.message.replyTo, ownerMsg.id);
    assert.equal(said.message.chainDepth, 0, '回主人 = 链深 0');
    assert.equal(service.appendCharacterMessage({ characterId: 'char-b', name: '小B', text: '我进不来' }).code, 'GROUP_NOT_MEMBER');
    assert.equal(service.appendCharacterMessage({ characterId: 'char-a', text: '字'.repeat(501) }).code, 'GROUP_TOO_LONG');
    clock = BASE + 1500;
    assert.equal(service.appendCharacterMessage({ characterId: 'char-a', text: '又一句' }).code, 'GROUP_CHARACTER_SILENT');
    clock = BASE + 9000;
    assert.equal(service.appendCharacterMessage({ characterId: 'char-a', text: '冷却好了' }).ok, true);
    const audit = service.auditTail({ limit: 100 }).entries;
    assert.equal(audit.some((item) => item.action === 'speech'), true);
    const rejected = audit.filter((item) => item.action === 'speech-rejected');
    assert.equal(rejected.length, 3);
    assert.deepEqual(rejected.map((item) => item.code).sort(), ['GROUP_CHARACTER_SILENT', 'GROUP_NOT_MEMBER', 'GROUP_TOO_LONG']);
    const auditText = fs.readFileSync(path.join(dir, 'mobile', 'groups', 'audit.jsonl'), 'utf8');
    assert.equal(auditText.includes(dir), false, '审计不含数据根路径');
    assert.equal(auditText.includes('在的'), false, '审计不含正文');
    assert.equal(auditText.includes('又一句'), false);
  }

  // ── 速率上限（自定义设置）──────────────────────────────────────────────
  {
    const { service } = setup();
    service.list();
    service.settings({ settings: { maxRepliesPerMinute: 2, cooldownMs: 0 } });
    clock = BASE + 1000;
    assert.equal(service.appendCharacterMessage({ characterId: 'char-a', text: '一' }).ok, true);
    clock = BASE + 2000;
    assert.equal(service.appendCharacterMessage({ characterId: 'char-a', text: '二' }).ok, true);
    clock = BASE + 3000;
    assert.equal(service.appendCharacterMessage({ characterId: 'char-a', text: '三' }).code, 'GROUP_RATE_LIMIT');
  }

  // ── 房间管理：建/改名/成员/设置/删 ─────────────────────────────────────
  {
    const { service } = setup();
    service.list();
    const created = service.create({ name: '  测试 群  ' });
    assert.equal(created.ok, true);
    assert.match(created.room.id, /^room-[0-9a-f]{8}$/);
    assert.equal(created.room.name, '测试 群');
    assert.deepEqual(created.room.members, []);
    assert.deepEqual(created.room.settings, { ...DEFAULT_GROUP_SETTINGS });
    assert.equal(service.create({ name: '   ' }).code, 'GROUP_ROOM_INVALID');
    const renamed = service.rename({ roomId: created.room.id, name: '改个名' });
    assert.equal(renamed.room.name, '改个名');
    assert.equal(service.rename({ roomId: created.room.id, name: '' }).code, 'GROUP_ROOM_INVALID');
    const added = service.setMembers({ roomId: created.room.id, add: ['char-a', 'nope'] });
    assert.deepEqual(added.room.members.map((row) => row.id), ['char-a']);
    const removed = service.setMembers({ roomId: created.room.id, remove: ['char-a'] });
    assert.deepEqual(removed.room.members, []);
    const changed = service.settings({ roomId: created.room.id, settings: { maxChars: 120 } });
    assert.equal(changed.room.settings.maxChars, 120);
    assert.equal(changed.room.settings.maxRepliesPerMinute, 6, '没传的项保持原值');
    assert.equal(service.settings({ roomId: created.room.id, settings: { nope: 1 } }).code, 'GROUP_SETTINGS');
    assert.equal(service.remove({ roomId: DEFAULT_ROOM_ID }).code, 'GROUP_ROOM_INVALID', '默认房间不能删');
    assert.equal(service.remove({ roomId: created.room.id }).removed, true);
    assert.equal(service.list().rooms.some((item) => item.id === created.room.id), false);
    assert.equal(service.remove({ roomId: 'room-nope' }).code, 'GROUP_ROOM_NOT_FOUND');
  }

  // ── P65-R5：手机建群（group.create 真建）────────────────────────────────
  {
    const { dir, service } = setup();
    service.list();
    const created = service.create({ name: '三个人的群', members: ['char-a', 'char-c', 'char-a', 'nope'] });
    assert.equal(created.ok, true);
    assert.deepEqual(created.room.members.map((row) => row.id), ['char-a', 'char-c'], '只留名册里有的、去重');
    assert.equal(created.room.memberCount, 2);
    assert.equal(created.room.name, '三个人的群');
    assert.equal(JSON.stringify(created.room).includes(dir), false, '建群响应不带数据根路径');
    assert.equal(service.create({ name: '空群', members: [] }).code, 'GROUP_ROOM_INVALID', '一个角色都不选拒绝');
    assert.equal(service.create({ name: '陌生人', members: ['nope'] }).code, 'GROUP_ROOM_INVALID', '只给不存在的角色拒绝');
    assert.equal(service.create({ name: '   ', members: ['char-a'] }).code, 'GROUP_ROOM_INVALID', '空群名拒绝');
    const audits = service.auditTail({ limit: 50 }).entries.filter((item) => item.action === 'room-create');
    assert.equal(audits.some((item) => item.roomId === created.room.id && item.count === 2), true, '建群审计一条（带人数）');
    assert.equal(JSON.stringify(audits).includes('三个人的群'), false, '审计不含群名/正文');
    // 群名按 30 字截断（与桌面同一套 sanitizeRoomName）。
    const longName = service.create({ name: '名'.repeat(40), members: ['char-a'] });
    assert.equal(longName.ok, true);
    assert.equal(Array.from(longName.room.name).length, 30);
    assert.equal(service.remove({ roomId: created.room.id }).removed, true);
  }

  // ── P65-R5：房间上限 / 成员上限 ──────────────────────────────────────────
  {
    const { service } = setup();
    service.list();
    for (let i = 0; i < GROUPS_MAX_ROOMS - 1; i += 1) {
      const made = service.create({ name: `群${i}`, members: ['char-a'] });
      assert.equal(made.ok, true, `第 ${i + 2} 个群能建`);
    }
    assert.equal(service.list().roomCount, GROUPS_MAX_ROOMS);
    const over = service.create({ name: '多一个', members: ['char-a'] });
    assert.equal(over.code, 'GROUP_LIMIT', '房间数上限拒绝');
    assert.ok(over.hint.length > 0);
  }
  {
    const { service } = setup();
    service.list();
    const many = Array.from({ length: GROUP_MAX_MEMBERS + 1 }, (_, i) => `char-${i}`);
    const over = service.mobileAction({ action: 'group.create', payload: { name: '人太多', members: many } });
    assert.equal(over.code, 'GROUP_LIMIT', '成员数上限拒绝');
  }

  // ── P65-R5：手机动作 group.create + 旧后端降级 ──────────────────────────
  {
    const { dir, service } = setup();
    const listed = service.mobileAction({ action: 'group.list' });
    assert.equal(listed.ok, true);
    const made = service.mobileAction({
      action: 'group.create',
      payload: { name: '手机建的群', members: ['char-a', 'char-b'] },
      session: { deviceId: 'dev-1' },
    });
    assert.equal(made.ok, true);
    assert.equal(made.payload.action, 'group.result');
    assert.equal(made.payload.room.name, '手机建的群');
    assert.deepEqual(made.payload.room.members.map((row) => row.id), ['char-a', 'char-b']);
    assert.equal(JSON.stringify(made.payload).includes(dir), false, '手机建群响应不带路径');
    assert.equal(service.list().roomCount, 2, '建完列表里能看到');
    assert.equal(service.mobileAction({ action: 'group.create', payload: { name: 'x' } }).code, 'GROUP_ROOM_INVALID', '缺成员拒绝');
    assert.equal(service.mobileAction({ action: 'group.create', payload: { members: ['char-a'] } }).code, 'GROUP_ROOM_INVALID', '缺群名拒绝');
    assert.equal(service.mobileAction({ action: 'group.create', payload: { name: 'x', members: ['nope'] } }).code, 'GROUP_ROOM_INVALID', '未知角色拒绝');
    // 不越权：把别的群 id 塞进 payload 也不会被当成成员/动作。
    const injected = service.mobileAction({
      action: 'group.create',
      payload: { name: '越权测试', members: ['char-a'], roomId: 'room-home', role: 'owner' },
    });
    assert.equal(injected.ok, true);
    assert.deepEqual(injected.payload.room.members.map((row) => row.id), ['char-a']);
    assert.equal(service.remote, undefined, '不暴露内部对象');
  }

  // ── P65-R5：桌面路由坏 JSON fail-closed ─────────────────────────────────
  {
    const { service } = setup();
    const responses = [];
    const handlers = createMobileGroupsHandlers({
      json: (res, status, body) => responses.push({ status, body }),
      readBody: async () => { throw new Error('坏 JSON'); },
      groups: service,
    });
    await handlers.mobileGroups({ method: 'POST' }, {}, null);
    assert.equal(responses.length, 1);
    assert.equal(responses[0].status, 400);
    assert.equal(responses[0].body.code, 'GROUP_JSON');
    assert.equal(responses[0].body.ok, false);
    assert.equal(service.list().roomCount, 1, '坏 JSON 不写盘');
  }


  {
    const { dir, service } = setup();
    service.list();
    clock = BASE + 1000;
    service.sendOwner({ text: '第一句' });
    service.sendOwner({ text: '第二句' });
    const cleared = service.clear({});
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared, 2);
    assert.equal(service.sync({}).count, 0);
    const backups = fs.readdirSync(path.join(dir, 'backups')).filter((name) => name.startsWith('mobile-groups-msgs-'));
    assert.equal(backups.length, 1, '清空前备份一份');
    assert.ok(service.auditTail({ limit: 20 }).entries.some((item) => item.action === 'room-clear'));
  }

  // ── groups.json 备份 ≤10；原子写不留 .tmp ───────────────────────────────
  {
    const { dir, service } = setup();
    service.list();
    for (let i = 0; i < 12; i += 1) {
      clock = BASE + i * 1000;
      assert.equal(service.settings({ settings: { maxChars: 100 + i } }).ok, true);
    }
    const files = fs.readdirSync(path.join(dir, 'backups')).filter((name) => name.startsWith('mobile-groups-') && name.endsWith('.json') && !name.startsWith('mobile-groups-msgs-'));
    assert.ok(files.length <= GROUPS_BACKUP_KEEP, `备份 ≤ ${GROUPS_BACKUP_KEEP}（实际 ${files.length}）`);
    assert.ok(files.length >= 1);
    const leftovers = [];
    const walk = (target) => {
      for (const name of fs.readdirSync(target, { withFileTypes: true })) {
        const full = path.join(target, name.name);
        if (name.isDirectory()) walk(full);
        else if (name.name.endsWith('.tmp')) leftovers.push(full);
      }
    };
    walk(path.join(dir, 'mobile'));
    assert.deepEqual(leftovers, [], '原子写结束后不留临时文件');
  }

  // ── 坏 groups.json：fail-closed 且不改原文件 ───────────────────────────
  {
    const { dir, service } = setup();
    const file = path.join(dir, 'mobile', 'groups.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken json');
    const listed = service.list();
    assert.equal(listed.ok, false);
    assert.equal(listed.code, 'GROUP_DATA');
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken json', '坏文件不被覆盖/删除');
  }

  // ── 90 天保留：旧行在下次追加时清掉 ────────────────────────────────────
  {
    const { dir, service } = setup();
    service.list();
    const file = path.join(dir, 'mobile', 'groups', DEFAULT_ROOM_ID, 'messages.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const oldAt = new Date(BASE - 100 * 24 * 3600 * 1000).toISOString();
    fs.appendFileSync(file, `${JSON.stringify({
      id: 'gm-old', at: oldAt, roomId: DEFAULT_ROOM_ID, role: 'owner', characterId: '', name: '主人',
      avatarVersion: '', text: '很久以前', replyTo: '', chainDepth: 0,
    })}\n`);
    clock = BASE + 1000;
    service.sendOwner({ text: '新的' });
    const messages = service.sync({}).messages;
    assert.equal(messages.some((item) => item.id === 'gm-old'), false, '90 天前的不再返回');
    assert.equal(messages.some((item) => item.text === '新的'), true);
  }

  // ── 512KB 轮转出 .1 ────────────────────────────────────────────────────
  {
    const { dir, service } = setup();
    service.list();
    const file = path.join(dir, 'mobile', 'groups', DEFAULT_ROOM_ID, 'messages.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const filler = '字'.repeat(2000);
    const lines = [];
    for (let i = 0; i < 300; i += 1) {
      lines.push(JSON.stringify({
        id: `gm-big-${i}`, at: new Date(BASE + i).toISOString(), roomId: DEFAULT_ROOM_ID,
        role: 'owner', characterId: '', name: '主人', avatarVersion: '', text: filler, replyTo: '', chainDepth: 0,
      }));
    }
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    assert.ok(fs.statSync(file).size > MESSAGE_ROTATE_BYTES);
    clock = BASE + 5000;
    service.sendOwner({ text: '轮转后的新消息' });
    assert.equal(fs.existsSync(`${file}.1`), true, '超 512KB 轮转到 .1');
    assert.ok(fs.statSync(file).size < MESSAGE_ROTATE_BYTES);
    const synced = service.sync({ limit: 200 });
    assert.equal(synced.messages[synced.messages.length - 1].text, '轮转后的新消息');
    assert.ok(synced.messages.length > 1, 'sync 同时读 .1 与当前文件');
  }

  // ── 手机 gateway 动作（只给白名单字段）──────────────────────────────────
  {
    const { dir, service } = setup();
    const listed = service.mobileAction({ action: 'group.list' });
    assert.equal(listed.ok, true);
    assert.equal(listed.payload.action, 'group.list');
    assert.equal(Array.isArray(listed.payload.rooms), true);
    assert.equal(JSON.stringify(listed.payload).includes(dir), false);
    const status = service.mobileAction({ action: 'group.status' });
    assert.equal(status.ok, true);
    assert.equal(status.payload.roomCount, 1);
    clock = BASE + 1000;
    const sent = service.mobileAction({ action: 'group.send', payload: { text: '手机来的' }, session: { deviceId: 'dev-1' } });
    assert.equal(sent.ok, true);
    assert.equal(sent.payload.action, 'group.result');
    assert.equal(sent.payload.message.text, '手机来的');
    assert.equal(sent.payload.deviceId, 'dev-1');
    const synced = service.mobileAction({ action: 'group.sync', payload: { limit: 5 } });
    assert.equal(synced.ok, true);
    assert.equal(synced.payload.count, 1);
    assert.equal(service.mobileAction({ action: 'group.nope' }).code, 'GROUP_ACTION');
    assert.equal(service.mobileAction({ action: 'group.send', payload: { text: '' } }).code, 'GROUP_MESSAGE_INVALID');

    // P59-R17：群卡要最后一句（带说话人/正文/时间），且不泄露路径。
    const listedAgain = service.mobileAction({ action: 'group.list' });
    assert.equal(listedAgain.payload.rooms[0].lastMessage.text, '手机来的');
    assert.equal(listedAgain.payload.rooms[0].lastMessage.role, 'owner');
    assert.equal(JSON.stringify(listedAgain.payload).includes(dir), false);
  }

  // ── P59-R17：手机 group.send 的 clientId 幂等（device+clientId，10 分钟窗口） ─
  {
    const { service } = setup();
    clock = BASE + 1000;
    const first = service.mobileAction({
      action: 'group.send', payload: { text: '同一条', clientId: 'cid-1' }, session: { deviceId: 'dev-1' },
    });
    assert.equal(first.ok, true);
    assert.equal(first.payload.clientId, 'cid-1');
    const messageId = first.payload.message.id;
    const second = service.mobileAction({
      action: 'group.send', payload: { text: '同一条', clientId: 'cid-1' }, session: { deviceId: 'dev-1' },
    });
    assert.equal(second.ok, true);
    assert.equal(second.payload.duplicate, true, '同设备同 clientId：标重复');
    assert.equal(second.payload.message.id, messageId, '重复返回第一次结果');
    assert.equal(service.sync({}).messages.filter((item) => item.text === '同一条').length, 1, '只落一条');
    // 另一台设备用同一 clientId：不互相吞。
    clock = BASE + 2000;
    const otherDevice = service.mobileAction({
      action: 'group.send', payload: { text: '同一条', clientId: 'cid-1' }, session: { deviceId: 'dev-2' },
    });
    assert.equal(otherDevice.ok, true);
    assert.notEqual(otherDevice.payload.message.id, messageId, '不同设备同 clientId 各自落盘');
    // 不带 clientId：每次都落（旧行为）。
    clock = BASE + 3000;
    const a = service.mobileAction({ action: 'group.send', payload: { text: '无 id' }, session: { deviceId: 'dev-1' } });
    clock = BASE + 4000;
    const b = service.mobileAction({ action: 'group.send', payload: { text: '无 id' }, session: { deviceId: 'dev-1' } });
    assert.notEqual(a.payload.message.id, b.payload.message.id, '不带 clientId 不幂等');
    // 10 分钟窗口外：同 clientId 再发算新消息。
    clock = BASE + 1000 + 10 * 60 * 1000 + 1;
    const later = service.mobileAction({
      action: 'group.send', payload: { text: '同一条', clientId: 'cid-1' }, session: { deviceId: 'dev-1' },
    });
    assert.equal(later.ok, true);
    assert.notEqual(later.payload.duplicate, true, '窗口外不判重复');
  }

  // ── P65-R9：群消息可选 image/file（只有元数据、无路径）──────────────────
  {
    const { dir, service } = setup();
    const roomId = service.list().rooms[0].id;
    const imageId = 'A'.repeat(22);
    const fileId = 'B'.repeat(22);
    const imageMsg = service.sendOwner({
      roomId,
      text: '',
      image: { id: imageId, mime: 'image/png', bytes: 1234 },
    });
    assert.equal(imageMsg.ok, true, '群发图片成功');
    assert.equal(imageMsg.message.image.id, imageId, '群图片消息带 id');
    assert.equal(imageMsg.message.image.mime, 'image/png', '群图片消息带 mime');
    assert.equal(imageMsg.message.image.bytes, 1234, '群图片消息带 bytes');
    assert.equal(imageMsg.message.image.path, undefined, '群图片消息无路径');
    assert.equal(imageMsg.message.text, '（图片）', '图片可以不带正文（补一句说明）');
    const fileMsg = service.sendOwner({
      roomId,
      text: '文件在下面',
      file: { id: fileId, mime: 'application/pdf', bytes: 2048, name: '说明.pdf' },
    });
    assert.equal(fileMsg.ok, true, '群发文件成功');
    assert.equal(fileMsg.message.file.name, '说明.pdf', '群文件消息带名字');
    assert.equal(Object.keys(fileMsg.message.file).sort().join(','), 'bytes,id,mime,name', '群文件只有 4 个白名单字段');
    const jsonl = fs.readFileSync(
      path.join(dir, 'mobile', 'groups', roomId, 'messages.jsonl'), 'utf8',
    );
    assert.ok(!jsonl.includes('D:') && !jsonl.includes('uploads') && !jsonl.includes('files/'),
      '群消息落盘不含宿主路径');
    // 坏附件元数据：白名单外 mime / 带路径 id / 超大 → 整条不写附件（消息照收）。
    const badMime = service.sendOwner({ roomId, text: 'x', file: { id: fileId, mime: 'application/x-msdownload', bytes: 10, name: 'a.exe' } });
    assert.equal(badMime.message.file, undefined, '白名单外附件 mime 不落盘');
    const badId = service.sendOwner({ roomId, text: 'x', image: { id: '../etc/passwd', mime: 'image/png', bytes: 10 } });
    assert.equal(badId.message.image, undefined, '带路径的附件 id 不落盘');
    const tooBig = service.sendOwner({ roomId, text: 'x', file: { id: fileId, mime: 'application/pdf', bytes: 21 * 1024 * 1024, name: '大.pdf' } });
    assert.equal(tooBig.message.file, undefined, '超过 20MB 的附件不落盘');
    // group.send 动作：只认 uploads 里的 opaque id（宿主注入解析器）；坏 id 直接拒。
    const withResolver = createMobileGroupsService({
      dataRoot: dir,
      listCharacters: () => [character('char-a', '小A')],
      characterPaths: () => ({ dir: path.join(dir, 'characters', 'char-a') }),
      now: nowFn,
      resolveUpload: (id) => (id === fileId
        ? { ok: true, file: 'C:/secret/x', mime: 'application/pdf', bytes: 2048 }
        : { ok: false, code: 'MOBILE_DOWNLOAD_NOT_FOUND' }),
    });
    const sentFile = withResolver.mobileAction({
      action: 'group.send',
      payload: { roomId: DEFAULT_ROOM_ID, text: '发个文件', clientId: 'cid-media-1', file: { uploadId: fileId, name: '说明.pdf' } },
      session: { deviceId: 'dev-1' },
    });
    assert.equal(sentFile.ok, true, 'group.send 带文件成功');
    assert.equal(sentFile.payload.message.file.id, fileId, 'group.send 文件消息带 id');
    assert.equal(JSON.stringify(sentFile.payload).includes('C:/secret'), false, 'group.send 响应不含宿主路径');
    const badUpload = withResolver.mobileAction({
      action: 'group.send',
      payload: { roomId: DEFAULT_ROOM_ID, text: 'x', clientId: 'cid-media-2', file: { uploadId: 'C'.repeat(22), name: 'x.pdf' } },
      session: { deviceId: 'dev-1' },
    });
    assert.equal(badUpload.ok, false, 'group.send 找不到附件 → 失败');
    assert.equal(badUpload.code, 'GROUP_MESSAGE_INVALID', 'group.send 附件错误码');
    // P65-R10：群设置动作的接口形状（room 回执 + 字段名）。
    const aliasAction = withResolver.mobileAction({
      action: 'group.alias', payload: { roomId: DEFAULT_ROOM_ID, value: '阿主' }, session: { deviceId: 'dev-1' },
    });
    assert.equal(aliasAction.ok, true, 'group.alias 可调');
    assert.equal(aliasAction.payload.action, 'group.result', 'group.alias 回 group.result');
    assert.equal(aliasAction.payload.room.myAlias, '阿主', 'group.alias 回 myAlias');
    const remarkAction = withResolver.mobileAction({
      action: 'group.remark', payload: { roomId: DEFAULT_ROOM_ID, value: '备注' }, session: { deviceId: 'dev-1' },
    });
    assert.equal(remarkAction.payload.room.remark, '备注', 'group.remark 回 remark');
    const topicAction = withResolver.mobileAction({
      action: 'group.topic', payload: { roomId: DEFAULT_ROOM_ID, text: '群公告' }, session: { deviceId: 'dev-1' },
    });
    assert.equal(topicAction.payload.room.topic.text, '群公告', 'group.topic 回 topic.text');
    const renameAction = withResolver.mobileAction({
      action: 'group.rename', payload: { roomId: DEFAULT_ROOM_ID, name: '新群名' }, session: { deviceId: 'dev-1' },
    });
    assert.equal(renameAction.payload.room.name, '新群名', 'group.rename 回 name');
    const clearAction = withResolver.mobileAction({
      action: 'group.clear', payload: { roomId: DEFAULT_ROOM_ID }, session: { deviceId: 'dev-1' },
    });
    assert.equal(clearAction.code, 'GROUP_CONFIRM_REQUIRED', 'group.clear 需强确认');
    // P65-R18-fix7：群头像（data URL → 固定文件；类型/魔数/大小/移除/审计）。
    const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const avatarSave = withResolver.mobileAction({ action: 'group.avatar', payload: { roomId: DEFAULT_ROOM_ID, image: PNG_1PX }, session: { deviceId: 'dev-1' } });
    assert.equal(avatarSave.ok, true, 'group.avatar 可调');
    assert.equal(avatarSave.payload.action, 'group.result', 'group.avatar 回 group.result');
    assert.equal(avatarSave.payload.room.hasAvatar, true, 'group.avatar 回 hasAvatar');
    assert.ok(avatarSave.payload.room.avatarVersion, 'group.avatar 回 avatarVersion');
    const avatarFile = path.join(withResolver.paths.mobileDir, 'groups', DEFAULT_ROOM_ID, 'avatar.png');
    assert.equal(fs.existsSync(avatarFile), true, '群头像文件落盘');
    const avatarRead = withResolver.readAvatar(DEFAULT_ROOM_ID);
    assert.equal(avatarRead.ok, true, 'readAvatar 可读');
    assert.equal(avatarRead.mime, 'image/png', 'readAvatar mime');
    assert.equal(avatarRead.size > 0, true, 'readAvatar size');
    const badAvatar = withResolver.mobileAction({ action: 'group.avatar', payload: { roomId: DEFAULT_ROOM_ID, image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, session: { deviceId: 'dev-1' } });
    assert.equal(badAvatar.code, 'GROUP_AVATAR_TYPE', '非 jpg/png/webp 被拒');
    const hugePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1024 * 1024 + 64, 0)]);
    const hugeAvatar = withResolver.mobileAction({ action: 'group.avatar', payload: { roomId: DEFAULT_ROOM_ID, image: `data:image/png;base64,${hugePng.toString('base64')}` }, session: { deviceId: 'dev-1' } });
    assert.equal(hugeAvatar.code, 'GROUP_AVATAR_TOO_LARGE', '超过 1MB 被拒');
    const avatarRemove = withResolver.mobileAction({ action: 'group.avatar-remove', payload: { roomId: DEFAULT_ROOM_ID }, session: { deviceId: 'dev-1' } });
    assert.equal(avatarRemove.ok, true, 'group.avatar-remove 可调');
    assert.equal(avatarRemove.payload.room.hasAvatar, false, '移除后 hasAvatar=false');
    assert.equal(fs.existsSync(avatarFile), false, '移除后文件删除');
    const auditText = fs.readFileSync(withResolver.paths.auditFile, 'utf8');
    assert.equal(auditText.includes('room-avatar'), true, '群头像写审计');
  }

  console.log('✓ test-mobile-groups：默认房/成员/设置/拒绝码/轮转/90天/备份/审计/接口形状');
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
