#!/usr/bin/env node
// @domain mobile
/**
 * P62-R10：群聊话题层（纯逻辑 + 宿主注入/落盘 + 手机/电脑 UI 静态契约）。
 *
 * 钉住：
 * 1. `src/mobile/groups.js` 纯逻辑：空/非法 → 无话题；首条定话题；TTL 内合并（保留首句、
 *    只更新 at/messageId、并入 mentioned）；过期/换话题重开；@名字/成员名提取、排除发言者、
 *    最多 5 个；80 字截断；topicOf 过期返回 null；topicLine 文本；publicRoom 只带白名单。
 * 2. `lib/mobile-groups.js` 宿主：有话题时投递块是「当前话题 + 最近 3 条 + checklist 指针」，
 *    无话题时保留最近 5 条兜底；群消息仍写每个角色短时 `mobile:group:<roomId>`（P74-R3 内围命名空间）；
 *    话题落 groups.json（原子写/备份沿用），重启后还在；审计只有动作/code/条数，不含正文。
 * 3. UI 静态契约：手机群页顶部话题条（有话题才显示）+ 电脑端房间 chip/群视图话题胶囊；
 *    只用 token、无 `height:100%`、不改消息气泡/输入区。
 *
 * 临时目录夹具，不读真实 data/，不启动 DSH/桥接，不发 QQ。
 * 运行：node scripts/test-group-topic.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_ROOM_ID,
  GROUP_TOPIC_MAX_CHARS,
  GROUP_TOPIC_MAX_MENTIONED,
  GROUP_TOPIC_TTL_MS,
  normalizeTopic,
  noteTopic,
  publicRoom,
  topicLine,
  topicOf,
} from '../src/mobile/groups.js';
import {
  TOPIC_SAVE_MS,
  createMobileGroupsService,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-groups.js';
import { appendConsoleMessage, markConsoleConsumed } from '../src/subsystems/console-inbox.js';
import { appendShortTerm, readShortTerm } from '../src/memory-v2.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const contains = (text, marker, label) => ok(String(text).includes(marker), label, `缺少 ${marker}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const roots = [];
const BASE = 1_800_200_000_000;
let clock = BASE;
const nowFn = () => clock;
const iso = (at) => new Date(at).toISOString();
const chars = (text) => Array.from(String(text ?? '')).length;

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-group-topic-'));
  if (!dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  return dir;
}

function setup() {
  const root = tempRoot();
  const characters = [
    { id: 'char-a', name: '小A', dir: path.join(root, 'characters', 'char-a'), enabled: true },
    { id: 'char-b', name: '小B', dir: path.join(root, 'characters', 'char-b'), enabled: true },
  ];
  const deliveries = [];
  const broadcasts = [];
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
    onGroupRecord: (record, meta) => broadcasts.push({ record, meta }),
    now: nowFn,
  });
  service.list();
  service.settings({ settings: { maxDispatchesPerMinute: 30, maxDispatchesPerHour: 200 } });
  return { root, characters, deliveries, broadcasts, service };
}

function speechOf(root, characterId) {
  return readShortTerm(path.join(root, 'characters', characterId), {
    key: `mobile:group:${DEFAULT_ROOM_ID}`, hours: 24 * 365, maxEvents: 1000,
  });
}

function contextLinesOf(block) {
  const lines = String(block ?? '').split('\n');
  const start = lines.findIndex((line) => /^最近 [35] 条群消息：$/.test(line));
  if (start < 0) return { header: '', lines: [] };
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('（') || lines[i].startsWith('要翻更早')) break;
    out.push(lines[i]);
  }
  return { header: lines[start], lines: out };
}

try {
  // ── 1. 常量与形状 ──────────────────────────────────────────────────────
  eq(GROUP_TOPIC_TTL_MS, 30 * 60_000, '话题 TTL 默认 30 分钟');
  eq(GROUP_TOPIC_MAX_CHARS, 80, '话题正文最多 80 字');
  eq(GROUP_TOPIC_MAX_MENTIONED, 5, '最多记 5 个被提到的人');
  eq(TOPIC_SAVE_MS, 30_000, '同话题合并落盘节流 30 秒');
  eq(normalizeTopic(null), null, '空话题 → null');
  eq(normalizeTopic({}), null, '缺正文 → null');
  eq(normalizeTopic({ text: '   ', at: BASE }), null, '纯空白 → null');
  eq(normalizeTopic({ text: '今晚吃什么', at: 'not-a-time' }), null, '非法时间 → null');
  const invalidName = normalizeTopic({ text: ' 今晚  吃什么 ', by: '   ', messageId: 'bad id', at: BASE });
  eq(invalidName.text, '今晚 吃什么', '正文折叠空白');
  eq(invalidName.by, '群成员', '缺发言者回群成员');
  eq(invalidName.messageId, '', '非法 messageId 丢掉');
  eq(normalizeTopic({ text: '在', mentioned: ['a', 'a', 'b', 'c', 'd', 'e', 'f'], at: BASE }).mentioned.length, 5, 'mentioned 去重后最多 5');
  ok(!JSON.stringify(normalizeTopic({ text: 'x', at: BASE })).includes('dir'), '话题白名单不含目录');

  // ── 2. 定话题 / 合并 / 换话题 / 过期 ───────────────────────────────────
  const first = noteTopic(null, { id: 'gm-1', role: 'owner', text: '今晚吃什么？' }, { now: BASE });
  eq(first.text, '今晚吃什么', '首条取短句（去句末问号）');
  eq(first.by, '主人', '主人发言 by=主人');
  eq(first.messageId, 'gm-1', '记消息 id');
  eq(first.at, iso(BASE), '记消息时间');
  assert.deepEqual(first.mentioned, [], '没提到人就是空数组');
  eq(noteTopic(null, { id: 'gm-x', role: 'owner', text: '   ' }, { now: BASE }), null, '空文本 → 无话题');
  eq(noteTopic(null, { id: 'gm-6', role: 'owner', text: '第一句。第二句' }, { now: BASE }).text, '第一句', '只取首句');

  const merged = noteTopic(first, { id: 'gm-2', role: 'owner', text: '今晚吃什么好呢' }, { now: BASE + 5000 });
  eq(merged.text, first.text, '同话题保留首条短句');
  eq(merged.messageId, 'gm-2', '同话题更新 messageId');
  eq(merged.at, iso(BASE + 5000), '同话题更新 at');
  eq(merged.by, '主人', '同话题不换 by');

  const switched = noteTopic(first, { id: 'gm-3', role: 'owner', text: '明天去公园吧' }, { now: BASE + 6000 });
  eq(switched.text, '明天去公园吧', '无明显重叠 → 换话题');
  eq(switched.messageId, 'gm-3', '换话题记新消息');
  const expired = noteTopic(first, { id: 'gm-4', role: 'owner', text: '今晚吃什么好呢' },
    { now: BASE + GROUP_TOPIC_TTL_MS + 1 });
  eq(expired.text, '今晚吃什么好呢', '超过 TTL → 以新消息重开');
  eq(noteTopic(null, { id: 'gm-5', text: '字'.repeat(120) }, { now: BASE, maxChars: 80 }).text.length, 80, '超长截到 80 字');
  ok(noteTopic(null, { id: 'gm-5b', text: '字'.repeat(120) }, { now: BASE, maxChars: 80 }).text.endsWith('…'), '截断补省略号');

  // ── 3. mentioned：@名字 / 成员名 / 排除自己 / 上限 ──────────────────────
  const mention = noteTopic(null, {
    id: 'gm-10', role: 'owner', text: '小A 和小B 都来，@小C 也来，@不在群里',
  }, { now: BASE, members: ['小A', '小B', '小C'] });
  assert.deepEqual(mention.mentioned, ['小A', '小B', '小C', '不在群里'], '按出现顺序提取 @ + 成员名');
  const selfMention = noteTopic(null, { id: 'gm-11', role: 'character', name: '小A', text: '小A 说一句' },
    { now: BASE, members: ['小A', '小B'] });
  assert.deepEqual(selfMention.mentioned, [], '不把发言者自己算成提到');
  eq(selfMention.by, '小A', '角色发言 by=角色名');
  const capMention = noteTopic(null, {
    id: 'gm-12', role: 'owner', text: '小A 小B 小C 小D 小E 小F',
  }, { now: BASE, members: ['小A', '小B', '小C', '小D', '小E', '小F'] });
  eq(capMention.mentioned.length, 5, '最多 5 个名字');
  assert.deepEqual(capMention.mentioned, ['小A', '小B', '小C', '小D', '小E'], '从前往后取前 5 个');

  // ── 4. topicOf / topicLine / publicRoom ─────────────────────────────────
  eq(topicOf({}, { now: BASE }), null, '房间没 topic → null');
  assert.deepEqual(topicOf({ topic: first }, { now: BASE + 1000 }), first, 'TTL 内返回话题');
  eq(topicOf({ topic: first }, { now: BASE + GROUP_TOPIC_TTL_MS + 1 }), null, '过期 → null');
  eq(topicLine(null), '', '无话题不出现话题行');
  eq(topicLine(first), '当前话题：今晚吃什么（主人提起）', 'topicLine 单人格式');
  eq(topicLine({ ...first, mentioned: ['小A', '小B'] }),
    '当前话题：今晚吃什么（主人提起；提到 小A、小B）', 'topicLine 带被提到的人');
  const pub = publicRoom({ id: DEFAULT_ROOM_ID, name: 'ta 的家', members: [], topic: first }, { now: BASE + 1000 });
  assert.deepEqual(pub.topic, first, 'publicRoom 带话题白名单');
  assert.deepEqual(Object.keys(pub.topic).sort(), ['at', 'by', 'mentioned', 'messageId', 'text'], '话题只有 5 个字段');
  eq(publicRoom({ id: DEFAULT_ROOM_ID, name: 'ta 的家', topic: first }, { now: BASE + GROUP_TOPIC_TTL_MS + 1 }).topic, null,
    'publicRoom 不广播过期话题');

  // ── 5. 宿主：投递块（有话题 3 条 / 无话题 5 条兜底）─────────────────────
  {
    const { root, deliveries, broadcasts, service } = setup();
    const texts = ['今晚吃什么', '今晚我想吃面', '今晚要不要加个菜', '小B 你也来吗', '今晚我请客', '今晚几点吃'];
    for (const text of texts) {
      clock += 40_000;
      const sent = service.sendOwner({ text });
      eq(sent.ok, true, `主人发群消息成功：${text}`);
    }
    eq(deliveries.length, texts.length * 2, '两个成员每条消息都投递');
    const block = deliveries[deliveries.length - 1].text;
    contains(block, '群聊「ta 的家」里主人说：', 'block 写群名与发言者');
    contains(block, '当前话题：', '有话题时先给当前话题');
    contains(block, '主人提起', '话题标明谁提起');
    const ctx = contextLinesOf(block);
    eq(ctx.header, '最近 3 条群消息：', '有话题时标题写最近 3 条');
    eq(ctx.lines.length, 3, '有话题时最多列 3 条');
    contains(block, 'home_memory_deep(layer="checklist")', '末尾指针用合法 layer=checklist');
    contains(block, '「群聊 · ta 的家」', '指针写「群聊 · 房间名」');
    contains(block, 'roundId', '指针写明按 roundId 读正文');
    eq(block.includes('layer="short", key='), false, '不写没验证过的 key= 参数');
    eq(block.includes('layer="long|key"'), false, '不写非法 layer');

    // 群消息仍写每个角色短时 `group:<roomId>`（不能因话题少写/漏写）。
    eq(speechOf(root, 'char-a').length, texts.length, 'A 的群短时每条都在');
    eq(speechOf(root, 'char-b').length, texts.length, 'B 的群短时每条都在');
  eq(speechOf(root, 'char-a')[0].key, `mobile:group:${DEFAULT_ROOM_ID}`, '记忆键 mobile:group:<roomId>（内围手机房间命名空间）');

    // 无话题时保留最近 5 条兜底（测试入口只读，不写盘）。
    const latest = service.sync({}).messages.slice(-1)[0];
    const fallback = service._test.groupBlock({ id: DEFAULT_ROOM_ID, name: 'ta 的家' }, latest);
    eq(fallback.includes('当前话题：'), false, '无话题不注入当前话题');
    eq(contextLinesOf(fallback).header, '最近 5 条群消息：', '无话题时保留最近 5 条');
    eq(contextLinesOf(fallback).lines.length, 5, '无话题时最多列 5 条');

    // 提到成员：主人一句带名字，话题行要写出来。
    clock += 40_000;
    service.sendOwner({ text: '小B 你也来吗' });
    const last = deliveries[deliveries.length - 1].text;
    contains(last, '提到 小B', '话题行写被提到的成员');

    // 广播附带同一份话题；SSE 老形状（record）不变。
    const lastBroadcast = broadcasts[broadcasts.length - 1];
    ok(Boolean(lastBroadcast?.record?.id), '广播仍只带消息白名单 record');
    eq(lastBroadcast.meta?.topic?.text, '小B 你也来吗', '广播 meta 带当前话题');
  }

  // ── 6. 宿主：groups.json 落盘 + 重启还在 + 审计不含正文 ──────────────────
  {
    const { root, characters, service } = setup();
    clock += 1000;
    service.sendOwner({ text: '晚饭吃什么' });
    const listed = service.list().rooms[0];
    eq(listed.topic.text, '晚饭吃什么', 'group.list 带房间话题');
    const file = path.join(root, 'mobile', 'groups.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq(saved.rooms[0].topic.text, '晚饭吃什么', '话题落 groups.json');
    eq(saved.rooms[0].topic.messageId, listed.topic.messageId, '落盘 messageId 与接口一致');
    const restart = createMobileGroupsService({
      dataRoot: root,
      listCharacters: () => characters,
      fleetSnapshot: () => ({ characters }),
      now: nowFn,
    });
    eq(restart.list().rooms[0].topic.text, '晚饭吃什么', '重启后话题还在');
    const synced = service.sync({ roomId: DEFAULT_ROOM_ID });
    eq(synced.room.topic.text, '晚饭吃什么', 'group.sync 的 room 也带话题');
    const mobileList = service.mobileAction({ action: 'group.list' });
    eq(mobileList.payload.rooms[0].topic.text, '晚饭吃什么', '手机 group.list 带话题');
    clock += 1000;
    const mobileSend = service.mobileAction({ action: 'group.send', payload: { text: '今天下雨了' } });
    eq(mobileSend.payload.topic?.text, '今天下雨了', '手机 group.send 回同一份话题');
    const auditText = fs.readFileSync(path.join(root, 'mobile', 'groups', 'audit.jsonl'), 'utf8');
    contains(auditText, 'group-topic-update', '审计记 group-topic-update');
    eq(auditText.includes('晚饭吃什么'), false, '审计不含话题正文');

    // TTL 过期：下一次发言写 group-topic-expire。
    clock += GROUP_TOPIC_TTL_MS + 1;
    service.sendOwner({ text: '该睡了' });
    const audit = service.auditTail({ limit: 50 }).entries;
    ok(audit.some((item) => item.action === 'group-topic-expire' && item.code === 'ttl'), '过期写 group-topic-expire');
    ok(audit.filter((item) => item.action === 'group-topic-update').length >= 2, '新话题继续写 update');

    // 清空群记录 → 话题一起清掉。
    service.clear({});
    eq(service.list().rooms[0].topic, null, '清空群记录后没有话题');
    ok(service.auditTail({ limit: 20 }).entries.some((item) => item.action === 'group-topic-expire' && item.code === 'clear'),
      '清空写 group-topic-expire（clear）');
  }

  // ── 7. UI 静态契约：手机话题条 + 电脑话题胶囊 ───────────────────────────
  {
    const indexHtml = readSrc('plugins/dsh-genzai-sim-agi/mobile/index.html');
    const groupJs = readSrc('plugins/dsh-genzai-sim-agi/mobile/pages/group.js');
    const mobileCss = readSrc('plugins/dsh-genzai-sim-agi/mobile/mobile.css');
    const appJs = readSrc('plugins/dsh-genzai-sim-agi/mobile/app.js');
    const consoleChat = readSrc('plugins/dsh-genzai-sim-agi/src-ui/11c-console-chat.js');
    const consoleCss = readSrc('plugins/dsh-genzai-sim-agi/src-ui/console.css');
    const groupsLib = readSrc('plugins/dsh-genzai-sim-agi/lib/mobile-groups.js');

    contains(indexHtml, 'id="group-topic"', '手机群页有话题条容器');
    contains(indexHtml, 'id="group-topic-text"', '话题条有文本节点');
    contains(groupJs, 'function setTopic', '手机群页 setTopic');
    contains(groupJs, 'setTopic(nextRoom?.topic)', '打开房间用房间话题');
    contains(groupJs, 'topicBar.hidden = true', '无话题隐藏话题条');
    contains(groupJs, 'topicBar.hidden = false', '有话题才显示话题条');
    contains(mobileCss, '.group-topic', '手机 CSS 有话话题条样式');
    contains(mobileCss, 'var(--m-', '手机话题条用 token');
    // P65-R18-fix7：原先从 `.group-topic` 切到文件末尾，后面的群头像规则（height:100%）会误报；
    // 只取话题条规则附近的窗口，保留「话题条本身不写 height:100%」的原意。
    const topicStart = mobileCss.indexOf('.group-topic');
    const topicCss = mobileCss.slice(topicStart, topicStart + 800);
    ok(!/height:\s*100%/.test(topicCss), '手机话题条不写 height:100%');
    contains(appJs, 'groupPage?.setTopic(payload.topic)', '手机发群消息后刷新话题');
    contains(appJs, 'groupPage?.setTopic(state.activeGroup.topic)', 'group.sync 后刷新话题');
    contains(appJs, 'payload?.topic', '手机接 group-record 话题');

    contains(consoleChat, 'function groupTopicOf', '电脑端有话题读法');
    contains(consoleChat, 'qbw-room-chip-topic', '房间 chip 显示话题小字');
    contains(consoleChat, 'qbw-group-topic', '群视图头部显示话题胶囊');
    contains(consoleChat, 'groupTopicOf(item.room)', '有话题才渲染（条件）');
    contains(consoleCss, '.qbw-room-chip-topic', '电脑 CSS 有房间 chip 话题');
    contains(consoleCss, '.qbw-group-topic', '电脑 CSS 有群话题胶囊');

    contains(groupsLib, 'noteRoomTopic', '宿主按消息更新话题');
    contains(groupsLib, 'TOPIC_SAVE_MS', '同话题合并落盘节流');
    contains(groupsLib, 'group-topic-update', '审计 group-topic-update');
    contains(groupsLib, 'group-topic-expire', '审计 group-topic-expire');
    contains(groupsLib, '要翻更早的群消息', '投递块末尾有翻旧消息指针');
  }
} finally {
  for (const dir of roots) {
    if (dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

console.log(`✓ test-group-topic（${passed} 断言）`);
