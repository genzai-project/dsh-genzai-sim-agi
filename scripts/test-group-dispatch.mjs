#!/usr/bin/env node
/**
 * P59-R16：群聊投递 / 发言 / 互聊链 / 记忆 / 广播 / 桥接同步闸门。
 *
 * 钉住：
 *  - 主人发言 → 写群记录 → 投递给每个在线成员（禁用暂离不投、离线跳过、失败只审计）；
 *  - 每角色每分钟 3 次 / 每小时 20 次投递节流；
 *  - 角色发言过成员/长度/速率/冷却闸门；被拒返回 GROUP_* 让工具失败；
 *  - 互聊：allowCharacterToCharacter 开关、maxChainDepth、replyTo 自动指向最近投递；
 *  - 群消息进短时 `mobile:group:<roomId>`（P74-R3 手机内围命名空间；scene=群聊、speaker=发言者、自己 isSelf）；
 *  - 群记录只走 10 字段广播白名单；不写私聊 console-log；
 *  - 桥接 groupSpeechGate：groups.json 读不到 fail-closed，成员/限频/冷却/长度同步拒绝。
 * 临时目录夹具，不启动 DSH/桥接，不发 QQ。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMobileGroupsService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-groups.js';
import { createGroupSpeechGate } from '../src/bridge/group-speech-gate.js';
import { appendConsoleMessage, readConsoleInbox, markConsoleConsumed } from '../src/subsystems/console-inbox.js';
import { appendShortTerm, groupShortTermRounds, readShortTerm } from '../src/memory-v2.js';
import { DEFAULT_ROOM_ID, DEFAULT_GROUP_SETTINGS } from '../src/mobile/groups.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const roots = [];
const BASE = 1_800_000_000_000;
let clock = BASE;
const nowFn = () => clock;
const MESSAGE_FIELDS = [
  'at', 'avatarVersion', 'chainDepth', 'characterId', 'id', 'name', 'replyTo', 'role', 'roomId', 'text',
];

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-dispatch-'));
  roots.push(dir);
  return dir;
}

function make({ enabled = { a: true, b: true, c: false }, settings = {} } = {}) {
  const dir = tempRoot();
  const characters = ['a', 'b', 'c'].map((id) => ({
    id: `char-${id}`,
    name: `小${id.toUpperCase()}`,
    dir: path.join(dir, 'characters', `char-${id}`),
    enabled: enabled[id] !== false,
  }));
  const offline = new Set();
  const deliveries = [];
  const broadcasts = [];
  const service = createMobileGroupsService({
    dataRoot: dir,
    listCharacters: () => characters,
    characterPaths: (id) => ({ dir: path.join(dir, 'characters', id) }),
    fleetSnapshot: () => ({ characters }),
    profiles: { summary: (id) => ({ avatarVersion: `av-${id}` }) },
    appendShortTerm,
    appendConsoleMessage,
    markConsoleConsumed,
    deliverConsole: (text, opts) => {
      deliveries.push({ text, ...opts });
      return { ok: true, mode: 'wait' };
    },
    isCharacterOnline: (id) => !offline.has(id),
    onGroupRecord: (record) => broadcasts.push(record),
    now: nowFn,
  });
  service.list();
  if (Object.keys(settings).length) service.settings({ settings });
  return { dir, service, characters, offline, deliveries, broadcasts };
}

function speechOf(dir, characterId) {
  return readShortTerm(path.join(dir, 'characters', characterId), {
    key: `mobile:group:${DEFAULT_ROOM_ID}`, hours: 24 * 365, maxEvents: 1000,
  });
}

function shortRoundsOf(dir, characterId) {
  return groupShortTermRounds(speechOf(dir, characterId), { gapMinutes: 30 });
}

try {
  // ── 主人发言：投递 + 收件箱 + 记忆 + 广播 ──────────────────────────────
  {
    const { dir, service, deliveries, broadcasts, offline } = make({ enabled: { a: true, b: true, c: true } });
    clock = BASE + 1000;
    const sent = service.sendOwner({ text: '大家晚上好' });
    assert.equal(sent.ok, true);
    assert.equal(sent.dispatch.delivered, 3, '三个在线成员都投递');
    assert.equal(deliveries.length, 3, 'deliverConsole 调三次');
    for (const item of deliveries) {
      assert.match(item.text, /群聊「ta 的家」/, 'block 写群名');
      assert.match(item.text, /大家晚上好/);
      assert.match(item.text, /home_console_say\(room="room-home"\)/, 'block 写明怎么回');
      assert.match(item.text, /home_subsystem\(wait\)/, 'block 写明不想说就 wait');
      assert.equal(typeof item.characterId, 'string');
      assert.ok(item.inboxId, '投递带收件箱 id');
    }
    const targetIds = deliveries.map((item) => item.characterId).sort();
    assert.deepEqual(targetIds, ['char-a', 'char-b', 'char-c']);
    const inboxA = readConsoleInbox(path.join(dir, 'characters', 'char-a'));
    assert.equal(inboxA.items.length, 1, 'A 的收件箱有一条');
    assert.match(inboxA.items[0].text, /大家晚上好/);
    assert.equal(broadcasts.length, 1, '群记录广播一次');
    assert.deepEqual(Object.keys(broadcasts[0]).sort(), MESSAGE_FIELDS, '广播白名单 10 字段');
    assert.equal(broadcasts[0].role, 'owner');
    assert.equal(broadcasts[0].text, '大家晚上好');

    for (const id of ['char-a', 'char-b', 'char-c']) {
      const short = speechOf(dir, id);
      assert.equal(short.length, 1, `${id} 记忆一条`);
  assert.equal(short[0].key, `mobile:group:${DEFAULT_ROOM_ID}`);
      assert.equal(short[0].scene, '群聊');
      assert.equal(short[0].speaker, '主人');
      assert.equal(short[0].isOwner, true);
      assert.equal(short[0].source, 'inbound');
      const rounds = shortRoundsOf(dir, id);
      assert.equal(rounds[0].scene, '群聊');
    }
    assert.equal(fs.existsSync(path.join(dir, 'characters', 'char-a', 'memory-v2', 'console-log.jsonl')), false, '不写私聊 console-log');

    // 离线成员：跳过但记忆照留。
    offline.add('char-b');
    clock = BASE + 2000;
    const sent2 = service.sendOwner({ text: '在吗' });
    assert.equal(sent2.ok, true, '投递失败不影响主人消息落盘');
    assert.equal(sent2.dispatch.results.find((item) => item.characterId === 'char-b').code, 'CONSOLE_MAIN_OFF');
    assert.equal(speechOf(dir, 'char-b').length, 2, '离线也记群消息');
  }

  // ── 禁用=暂离：不投递，但保留成员与记忆 ────────────────────────────────
  {
    const { dir, service, characters, deliveries } = make({ enabled: { a: true, b: true, c: true } });
    characters[2].enabled = false;
    service.list();
    clock = BASE + 1000;
    const sent = service.sendOwner({ text: '暂离测试' });
    assert.equal(sent.ok, true);
    assert.equal(deliveries.some((item) => item.characterId === 'char-c'), false, '暂离不投递');
    assert.equal(sent.dispatch.results.find((item) => item.characterId === 'char-c').code, 'GROUP_CHARACTER_SILENT');
    const listed = service.list();
    assert.ok(listed.rooms[0].members.some((row) => row.id === 'char-c'), '成员还在');
    assert.equal(listed.rooms[0].members.find((row) => row.id === 'char-c').away, true);
    assert.equal(speechOf(dir, 'char-c').length, 1, '暂离也留一条群记忆');
  }

  // ── 投递节流：每分钟 3 次 / 每小时 20 次 ───────────────────────────────
  {
    const { service } = make({ enabled: { a: true, b: false, c: false } });
    const sent = [];
    for (let i = 0; i < 4; i += 1) {
      clock = BASE + 1000 + i;
      sent.push(service.sendOwner({ text: `第 ${i + 1} 句` }));
    }
    assert.equal(sent[0].dispatch.delivered, 1);
    assert.equal(sent[1].dispatch.delivered, 1);
    assert.equal(sent[2].dispatch.delivered, 1);
    assert.equal(sent[3].dispatch.delivered, 0, '第 4 句被每分钟 3 次拦下');
    assert.equal(sent[3].dispatch.results[0].code, 'GROUP_RATE_LIMIT');
    clock = BASE + 62_000;
    assert.equal(service.sendOwner({ text: '等一分钟' }).dispatch.delivered, 1, '过一分钟恢复');
    const audit = service.auditTail({ limit: 100 }).entries;
    assert.ok(audit.some((item) => item.action === 'dispatch-skipped' && item.code === 'GROUP_RATE_LIMIT'));
  }

  // 每小时 20 次（每分钟 30 的上限下，21 条间隔 61 秒 → 第 21 条在 1 小时内被拦）
  {
    const { service } = make({ enabled: { a: true, b: false, c: false } });
    service.settings({ settings: { maxDispatchesPerMinute: 30, maxDispatchesPerHour: 20 } });
    let delivered = 0;
    let rejected = 0;
    for (let i = 0; i < 21; i += 1) {
      clock = BASE + 1000 + i * 61_000;
      const sent = service.sendOwner({ text: `小时 ${i + 1}` });
      if (sent.dispatch.delivered === 1) delivered += 1;
      else if (sent.dispatch.results[0]?.code === 'GROUP_RATE_LIMIT') rejected += 1;
    }
    assert.equal(delivered, 20, '一小时内成功 20 次');
    assert.equal(rejected, 1, '第 21 次被每小时上限拦');
  }

  // ── 角色发言：自动 replyTo / 记忆 / 只投递给其他成员 / 广播 ─────────────
  {
    const { dir, service, deliveries, broadcasts } = make({ enabled: { a: true, b: true, c: true } });
    service.settings({ settings: { cooldownMs: 0 } });
    clock = BASE + 1000;
    const ownerMsg = service.sendOwner({ text: '谁来聊聊' }).message;
    const before = deliveries.length;
    clock = BASE + 2000;
    const said = service.appendCharacterMessage({ characterId: 'char-a', name: '小A', text: '我来' });
    assert.equal(said.ok, true);
    assert.equal(said.message.role, 'character');
    assert.equal(said.message.characterId, 'char-a');
    assert.equal(said.message.replyTo, ownerMsg.id, '自动回最近投递的主人气话');
    assert.equal(said.message.chainDepth, 0, '回主人链深 0');
    assert.equal(said.dispatch.delivered, 2, '投递给 B/C，不投给自己');
    assert.equal(deliveries.length - before, 2);
    const newDeliveries = deliveries.slice(before);
    assert.equal(newDeliveries.every((item) => item.characterId !== 'char-a'), true, '不投给自己');
    assert.match(newDeliveries[0].text, /小A说：/);
    assert.match(newDeliveries[0].text, /home_console_say\(room="room-home"\)/);
    const selfShort = speechOf(dir, 'char-a');
    assert.equal(selfShort.length, 2, 'A 的群记忆：主人一句 + 自己一句');
    const mine = selfShort.find((item) => item.text === '我来');
    assert.equal(mine.isSelf, true);
    assert.equal(mine.speaker, '小A');
    assert.equal(mine.source, 'self');
    const bShort = speechOf(dir, 'char-b');
    assert.equal(bShort.some((item) => item.text === '我来' && item.speaker === '小A' && item.isSelf === false), true, 'B 记忆里是 A 说的');
    assert.equal(broadcasts.filter((item) => item.role === 'character').length, 1);
    assert.deepEqual(Object.keys(broadcasts[broadcasts.length - 1]).sort(), MESSAGE_FIELDS);
    assert.equal(fs.existsSync(path.join(dir, 'characters', 'char-a', 'memory-v2', 'console-log.jsonl')), false);
    assert.equal(readShortTerm(path.join(dir, 'characters', 'char-a'), { key: 'console', hours: 48 }).length, 0, '不写私聊短时');
  }

  // ── 互聊开关：关掉后只能回应主人 ───────────────────────────────────────
  {
    const { service } = make({ enabled: { a: true, b: true, c: true } });
    service.settings({ settings: { cooldownMs: 0, allowCharacterToCharacter: false } });
    clock = BASE + 1000;
    const ownerMsg = service.sendOwner({ text: '开始' }).message;
    clock = BASE + 2000;
    const a = service.appendCharacterMessage({ characterId: 'char-a', text: '回主人', replyTo: ownerMsg.id });
    assert.equal(a.ok, true, '回主人仍然可以');
    assert.equal(a.dispatch.skipped, true, '互聊关着不继续投递');
    clock = BASE + 3000;
    const b = service.appendCharacterMessage({ characterId: 'char-b', text: '接 A 的话', replyTo: a.message.id });
    assert.equal(b.ok, false);
    assert.equal(b.code, 'GROUP_CHARACTER_SILENT');
    assert.match(b.error, /互聊/);
  }

  // ── 链深：回主人 0 → 接话 1 / 2，第 4 层拒绝 ───────────────────────────
  {
    const { service } = make({ enabled: { a: true, b: true, c: true } });
    service.settings({ settings: { cooldownMs: 0, allowCharacterToCharacter: true, maxChainDepth: 2 } });
    clock = BASE + 1000;
    const ownerMsg = service.sendOwner({ text: '聊起来' }).message;
    clock = BASE + 2000;
    const a = service.appendCharacterMessage({ characterId: 'char-a', text: 'A 回主人' });
    assert.equal(a.ok, true);
    assert.equal(a.message.chainDepth, 0);
    assert.equal(a.message.replyTo, ownerMsg.id);
    clock = BASE + 3000;
    const b = service.appendCharacterMessage({ characterId: 'char-b', text: 'B 接 A' });
    assert.equal(b.ok, true);
    assert.equal(b.message.chainDepth, 1);
    assert.equal(b.message.replyTo, a.message.id);
    clock = BASE + 4000;
    const c = service.appendCharacterMessage({ characterId: 'char-c', text: 'C 接 B' });
    assert.equal(c.ok, true);
    assert.equal(c.message.chainDepth, 2);
    assert.equal(c.message.replyTo, b.message.id);
    assert.equal(c.dispatch.skipped, true, 'C 再往下投会超链深');
    // A 现在回 C（C 的链深 2 → A 会是 3）→ 拒绝。
    clock = BASE + 5000;
    const a2 = service.appendCharacterMessage({ characterId: 'char-a', text: 'A 再接 C', replyTo: c.message.id });
    assert.equal(a2.ok, false);
    assert.equal(a2.code, 'GROUP_CHARACTER_SILENT');
    assert.match(a2.error, /链/);
    const audit = service.auditTail({ limit: 50 }).entries;
    assert.ok(audit.some((item) => item.action === 'dispatch-skipped' && /链/.test(item.reason)));
  }

  // ── 工具调用幂等 + 消息白名单 ──────────────────────────────────────────
  {
    const { dir, service } = make({ enabled: { a: true, b: false, c: false } });
    service.settings({ settings: { cooldownMs: 0 } });
    clock = BASE + 1000;
    service.sendOwner({ text: '幂等' });
    clock = BASE + 2000;
    const first = service.appendCharacterMessage({ characterId: 'char-a', text: '只写一次', callId: 'call-x' });
    assert.equal(first.ok, true);
    const again = service.appendCharacterMessage({ characterId: 'char-a', text: '只写一次', callId: 'call-x' });
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true, '同 callId 只落一次');
    assert.equal(again.message, null);
    const messages = service.sync({ limit: 100 }).messages;
    assert.equal(messages.filter((item) => item.text === '只写一次').length, 1);
    for (const message of messages) {
      assert.deepEqual(Object.keys(message).sort(), MESSAGE_FIELDS, '落盘也是 10 字段');
      assert.equal(JSON.stringify(message).includes(dir), false, '消息不含路径');
    }
    assert.equal(service.sync({ roomId: 'room-nope' }).code, 'GROUP_ROOM_NOT_FOUND');
  }

  // ── 桥接同步闸门：fail-closed / 成员 / 长度 / 冷却 / 限频 ──────────────
  {
    const root = tempRoot();
    const gate = createGroupSpeechGate({ dataRoot: root, now: nowFn });
    const missing = gate.check({ characterId: 'char-a', roomId: 'room-home', text: '在吗' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'GROUP_DATA', '没有 groups.json fail-closed');
    assert.equal(missing.status, 500);

    const file = path.join(root, 'mobile', 'groups.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken');
    assert.equal(gate.check({ characterId: 'char-a', roomId: 'room-home', text: '在吗' }).code, 'GROUP_DATA');
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken', '坏文件不被覆盖');

    const roomHome = {
      id: DEFAULT_ROOM_ID, name: 'ta 的家', members: ['char-a'],
      settings: { ...DEFAULT_GROUP_SETTINGS, cooldownMs: 8000 },
    };
    fs.writeFileSync(file, JSON.stringify({
      version: 1, enabled: true, rooms: [roomHome],
    }));
    assert.equal(gate.check({ characterId: 'char-b', roomId: 'room-home', text: '在吗' }).code, 'GROUP_NOT_MEMBER');
    assert.equal(gate.check({ characterId: '', roomId: 'room-home', text: '在吗' }).code, 'GROUP_NOT_MEMBER');
    assert.equal(gate.check({ characterId: 'char-a', roomId: 'room-nope', text: '在吗' }).code, 'GROUP_ROOM_NOT_FOUND');
    assert.equal(gate.check({ characterId: 'char-a', roomId: roomHome.id, text: '字'.repeat(501) }).code, 'GROUP_TOO_LONG');
    const ok = gate.check({ characterId: 'char-a', roomId: roomHome.id, text: '第一句' });
    assert.equal(ok.ok, true);
    const cold = gate.check({ characterId: 'char-a', roomId: roomHome.id, text: '第二句' });
    assert.equal(cold.code, 'GROUP_CHARACTER_SILENT');
    assert.ok(cold.until > BASE);
    clock += 9000;
    assert.equal(gate.check({ characterId: 'char-a', roomId: roomHome.id, text: '冷却后' }).ok, true);

    // 关群 / 限频（把冷却调 0、每分钟 2 条）。
    fs.writeFileSync(file, JSON.stringify({
      version: 1, enabled: false, rooms: [roomHome],
    }));
    assert.equal(gate.check({ characterId: 'char-a', roomId: roomHome.id, text: '关群' }).code, 'GROUP_DISABLED');
    const rateFile = JSON.stringify({
      version: 1, enabled: true,
      rooms: [{ ...roomHome, settings: { ...roomHome.settings, cooldownMs: 0, maxRepliesPerMinute: 2 } }],
    });
    fs.writeFileSync(file, rateFile);
    gate.reset();
    assert.equal(gate.check({ characterId: 'char-a', roomId: roomHome.id, text: '一' }).ok, true);
    assert.equal(gate.check({ characterId: 'char-a', roomId: roomHome.id, text: '二' }).ok, true);
    assert.equal(gate.check({ characterId: 'char-a', roomId: roomHome.id, text: '三' }).code, 'GROUP_RATE_LIMIT');
    clock += 61_000;
    assert.equal(gate.check({ characterId: 'char-a', roomId: roomHome.id, text: '一分钟之后' }).ok, true);
  }

  // ── MCP 工具错误面：被拒时模型看到 code + 可读原因 ─────────────────────
  {
    const mcp = fs.readFileSync(path.join('src', 'mcp-snowluma-safe.js'), 'utf8');
    const tool = mcp.slice(mcp.indexOf("'home_console_say'"), mcp.indexOf("'home_prompt'"));
    assert.match(tool, /room: z\.string\(\)\.max\(64\)/);
    assert.match(tool, /控制台发言失败\$\{codeSuffix\(error\)\}/, '被拒时回 isError + code');
    assert.match(tool, /\.\.\.\(room \? \{ room \} : \{\}\)/);
    const bridge = readBridgeSource();
    assert.match(bridge, /createGroupSpeechGate\(/, '桥接装配了群闸门');
    assert.match(bridge, /groupSpeechGate: \(args\) => groupSpeechGate\.check\(args\)/);
  }

  console.log('✓ test-group-dispatch：投递节流/成员过滤/拒绝码/记忆键/互聊链/广播白名单/桥接闸门');
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
