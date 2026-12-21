#!/usr/bin/env node
/**
 * P59-R18：群记忆收口。
 *
 * 钉住：
 * 1. 群发言只进各角色短时 `key=mobile:group:<roomId>`（P74-R3 内围手机房间命名空间，旧 group:<roomId> 读兼容）、
 *    `innerScope='inner.mobile-room'`、`scene='群聊'`、`speaker` 为主人或角色名、
 *    自己说的 `isSelf=true`；**不写**私聊 `console` 短时/`console-log.jsonl`；
 * 2. 轮次分组保留 `groupName`（房间名），记忆页「群聊 · ta 的家」来源标签有数据；
 * 3. 投递 block 有话题时给「当前话题 + 最近 3 条」、无话题时保留「最近 5 条」：
 *    每条整行 ≤60 字、总 ≤400 字、最多 3/5 条；末尾给合法 home_memory_deep 指针；
 *    没有更早记录时只给当前一句（不重复、不加空段）；
 * 4. 长正文压缩成一行带省略号；空白折叠；
 * 5. 静态契约：记忆页群标签、群记忆键、90 天/轮转不动、私聊路径不出现群消息。
 *
 * 临时目录夹具，不启动 DSH/桥接，不发 QQ。
 * 运行：node scripts/test-group-memory.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMobileGroupsService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-groups.js';
import { appendConsoleMessage, markConsoleConsumed } from '../src/subsystems/console-inbox.js';
import { appendShortTerm, groupShortTermRounds, readShortTerm } from '../src/memory-v2.js';
import { DEFAULT_ROOM_ID } from '../src/mobile/groups.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const contains = (text, marker, label) => ok(String(text).includes(marker), label, `缺少 ${marker}`);
const chars = (text) => Array.from(String(text ?? '')).length;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const roots = [];
const BASE = 1_800_100_000_000;
let clock = BASE;
function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-group-memory-'));
  if (!dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  return dir;
}

function make() {
  const root = tempRoot();
  const characters = [
    { id: 'char-a', name: '小A', dir: path.join(root, 'characters', 'char-a'), enabled: true },
    { id: 'char-b', name: '小B', dir: path.join(root, 'characters', 'char-b'), enabled: true },
  ];
  const deliveries = [];
  const service = createMobileGroupsService({
    dataRoot: root,
    listCharacters: () => characters,
    characterPaths: (id) => ({ dir: path.join(root, 'characters', id) }),
    fleetSnapshot: () => ({ characters }),
    appendShortTerm,
    appendConsoleMessage,
    markConsoleConsumed,
    deliverConsole: (text, opts) => {
      deliveries.push({ text, ...opts });
      return { ok: true, mode: 'wait' };
    },
    isCharacterOnline: () => true,
    onGroupRecord: () => {},
    now: () => clock,
  });
  service.list();
  // 投递节流放大，避免本轮测上下文时被每分钟 3 次拦下（节流本身在 R16 已测）。
  service.settings({ settings: { maxDispatchesPerMinute: 30, maxDispatchesPerHour: 200 } });
  return { root, characters, deliveries, service };
}

function speechOf(root, characterId) {
  return readShortTerm(path.join(root, 'characters', characterId), {
    key: `mobile:group:${DEFAULT_ROOM_ID}`, hours: 24 * 365, maxEvents: 1000,
  });
}

function contextLinesOf(block) {
  const lines = String(block ?? '').split('\n');
  const start = lines.findIndex((line) => /^最近 [35] 条群消息：$/.test(line));
  if (start < 0) return null;
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('（') || lines[i].startsWith('要翻更早')) break;
    out.push(lines[i]);
  }
  return out;
}

try {
  const { root, deliveries, service } = make();

  // ── 1. 第一条：只给当前一句 + 群记忆落点 ───────────────────────────────
  clock = BASE + 1000;
  const sent = service.sendOwner({ text: '大家晚上好' });
  eq(sent.ok, true, '主人发群消息成功');
  eq(deliveries.length, 2, '两个角色都投递');
  const firstBlock = deliveries[0].text;
  contains(firstBlock, '群聊「ta 的家」里主人说：', 'block 写群名与发言者');
  contains(firstBlock, '大家晚上好', 'block 带当前一句');
  contains(firstBlock, 'home_console_say(room="room-home")', 'block 写明怎么回');
  contains(firstBlock, '当前话题：大家晚上好', '首条就形成话题（P62-R10）');
  contains(firstBlock, 'home_memory_deep(layer="checklist")', '末尾是合法记忆指针');
  eq(firstBlock.includes('最近 5 条群消息：'), false, '没有更早记录：只给当前一句');
  eq(firstBlock.includes('最近 3 条群消息：'), false, '没有更早记录：不加空段');
  const firstA = speechOf(root, 'char-a');
  eq(firstA.length, 1, 'A 的群短时一条');
  eq(firstA[0].key, `mobile:group:${DEFAULT_ROOM_ID}`, '记忆键 mobile:group:<roomId>（不与外部 QQ 群同形）');
  eq(firstA[0].innerScope, 'inner.mobile-room', '带内围归属标记 inner.mobile-room');
  eq(firstA[0].channel, 'mobile', '带 channel=mobile');
  eq(firstA[0].mobileRoom, true, '带 mobileRoom=true');
  eq(firstA[0].scene, '群聊', 'scene=群聊');
  eq(firstA[0].speaker, '主人', 'speaker=主人');
  eq(firstA[0].isOwner, true, 'isOwner=true');
  eq(firstA[0].isSelf, false, '不是自己说的');
  eq(firstA[0].source, 'inbound', 'source=inbound');
  eq(firstA[0].groupName, 'ta 的家', '群记忆带房间名');
  eq(speechOf(root, 'char-b').length, 1, 'B 也有群短时');
  eq(speechOf(root, 'char-a').some((row) => row.key === 'console'), false, '不进私聊 console 短时');
  const consoleLogA = path.join(root, 'characters', 'char-a', 'memory-v2', 'console-log.jsonl');
  eq(fs.existsSync(consoleLogA), false, '不写私聊 console-log.jsonl');
  const roundsA = groupShortTermRounds(speechOf(root, 'char-a'), { gapMinutes: 30 });
  eq(roundsA[0].scene, '群聊', '轮次场景=群聊');
  eq(roundsA[0].groupName, 'ta 的家', '轮次保留房间名（记忆页来源标签用）');
  eq(roundsA[0].innerScope, 'inner.mobile-room', '轮次保留内围归属标记');

  // ── 2. 第二条：block 附最近 5 条（这里是 1 条历史）─────────────────────
  clock = BASE + 2000;
  service.sendOwner({ text: '在吗' });
  const secondBlock = deliveries[deliveries.length - 1].text;
  contains(secondBlock, '最近 3 条群消息：', '有话题时加最近 3 条');
  contains(secondBlock, '当前话题：在吗', '换话题后注入新话题');
  contains(secondBlock, '主人：大家晚上好', '历史带说话人');
  const ctx = contextLinesOf(secondBlock);
  ok(Array.isArray(ctx) && ctx.length === 1, '历史只有 1 条时只列 1 条');
  ok(ctx.every((line) => chars(line) <= 60), '每条 ≤60 字');
  ok(ctx.reduce((sum, line) => sum + chars(line), 0) <= 400, '总计 ≤400 字');

  // ── 3. 连发 6 条：最多列 5 条，长正文压成一行 ─────────────────────────
  for (let i = 0; i < 6; i += 1) {
    clock = BASE + 3000 + i * 1000;
    service.sendOwner({ text: i === 5 ? `长${'字'.repeat(200)}` : `第 ${i + 1} 句` });
  }
  clock = BASE + 11_000;
  service.sendOwner({ text: '收尾' });
  const lastBlock = deliveries[deliveries.length - 1].text;
  const many = contextLinesOf(lastBlock);
  ok(Array.isArray(many) && many.length === 3, '有话题时最多列 3 条');
  ok(many.every((line) => chars(line) <= 60), '3 条每行都 ≤60 字');
  ok(many.some((line) => line.endsWith('…')), '长正文压成一行带省略号');
  ok(many.some((line) => line.startsWith('主人：第 5 句')), '保留最近的历史');
  ok(!many.some((line) => line.startsWith('主人：第 1 句')), '太旧的被挤出 3 条');
  ok(many.reduce((sum, line) => sum + chars(line), 0) <= 400, '3 条总计 ≤400 字');
  contains(lastBlock, '当前话题：', 'block 顶部有当前话题');

  // ── 4. 角色发言：自己 isSelf、别人 inbound；仍不写私聊 ────────────────
  clock = BASE + 20_000;
  const said = service.appendCharacterMessage({ roomId: DEFAULT_ROOM_ID, characterId: 'char-a', text: '我来', callId: 'call-1' });
  eq(said.ok, true, '角色群发言成功');
  const selfRow = speechOf(root, 'char-a').find((row) => row.isSelf === true);
  ok(Boolean(selfRow), 'A 自己说的 isSelf=true');
  eq(selfRow.speaker, '小A', '自己说的 speaker=角色名');
  eq(selfRow.scene, '群聊', '自己说的 scene=群聊');
  const otherRow = speechOf(root, 'char-b').find((row) => row.speaker === '小A');
  ok(Boolean(otherRow), 'B 收到 A 的群记忆');
  eq(otherRow.isSelf, false, 'B 那边 isSelf=false');
  eq(otherRow.source, 'inbound', 'B 那边 source=inbound');
  eq(speechOf(root, 'char-b').some((row) => row.key === 'console'), false, 'B 也不写私聊短时');
  eq(fs.existsSync(path.join(root, 'characters', 'char-b', 'memory-v2', 'console-log.jsonl')), false, 'B 不写私聊 console-log');
  const blockToB = deliveries.filter((item) => item.characterId === 'char-b').pop();
  ok(Boolean(blockToB), '互聊继续投递给 B');
  contains(blockToB.text, '群聊「ta 的家」里小A说：', '互聊 block 写角色名');

  // ── 5. 静态契约 ───────────────────────────────────────────────────────
  const memoryUi = readSrc('plugins/dsh-genzai-sim-agi/lib/memory-v2.js');
  const groupsLib = readSrc('plugins/dsh-genzai-sim-agi/lib/mobile-groups.js');
  const memoryCore = readSrc('src/memory-v2.js');
  contains(memoryUi, "key.startsWith('mobile:group:')", '记忆页识别 mobile:group: 内围键');
  contains(memoryUi, '群聊 · ${round.groupName}', '记忆页「群聊 · 房间名」来源标签');
  contains(memoryCore, 'groupName: String(record.groupName', '轮次保留 groupName');
  contains(groupsLib, "key: `mobile:group:${roomId}`", '群记忆键在 mobile-groups（内围命名空间）');
  contains(groupsLib, "innerScope: 'inner.mobile-room'", '群记忆写归属标记');
  contains(groupsLib, "scene: MEMORY_SCENE", '群记忆 scene=群聊');
  contains(groupsLib, 'recentGroupLines', 'block 用最近群消息');
  contains(groupsLib, 'maxItems = 5', '最多 5 条');
  contains(groupsLib, 'maxPerItem = 60', '每条 ≤60');
  contains(groupsLib, 'maxTotal = 400', '总 ≤400');
  ok(!/appendConsoleRecord|console-log\.jsonl/.test(groupsLib), '群服务不写私聊 console-log');
} finally {
  for (const dir of roots) {
    if (dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

console.log(`✓ test-group-memory（${passed} 断言）`);
