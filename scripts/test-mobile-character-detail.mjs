#!/usr/bin/env node
/**
 * P65-R13：角色页只读契约门禁 — `profile.detail` 白名单 / 上限 / secret 标注 / 降级。
 *
 * 覆盖：
 * ① 纯整形模块 `src/mobile/character-detail.js` 的键白名单（出现未知键即红）、四块形状、
 *    六维 6 组、情绪 4 基础 + 自定义、情感 8 基础 + 自定义、心念置顶 top3、技巧 top20、
 *    短时 20 / 长时 10 / 关键 10 与三类计数；
 * ② 限量：单值 ≤160（截断带「…」）、每组 ≤20 字段、卡 ≤8KB、整体 ≤64KB；
 * ③ 路径/token/目录负样本：服务快照里塞 paths/dir/token，回包里一律不出现；
 * ④ secret 字段 `injected:false`，普通字段 `injected:true`；
 * ⑤ 缺服务/坏服务/坏数据 → 空结构 + ok:true，不抛错；
 * ⑥ 桥接接线：`profile.detail` 只读动作、未知角色 MOBILE_STATE_CONFLICT、新宿主注入四服务。
 *
 * 只读源码/构造快照，不连网关、不写 data/。运行：node scripts/test-mobile-character-detail.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const MODULE = path.join(ROOT, 'src', 'mobile', 'character-detail.js');

let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); } else { failures += 1; console.error(`❌ ${label}${extra ? `：${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const {
  DETAIL_LIMITS, DETAIL_KEYS, CHARACTER_KEYS, CARD_KEYS, CARD_GROUP_KEYS, CARD_FIELD_KEYS,
  INNER_KEYS, PLAN_KEYS, PLAN_ITEM_KEYS, MOOD_KEYS, MOOD_ITEM_KEYS, THOUGHTS_KEYS, THOUGHT_ITEM_KEYS,
  SKILL_KEYS, MEMORY_KEYS, MEMORY_COUNT_KEYS, SHORT_ITEM_KEYS, LONG_ITEM_KEYS, CRITICAL_ITEM_KEYS,
  buildProfileDetail, oneLineOf,
} = await import(pathToFileURL(MODULE).href);
const { normalizeCharacterCard, schemaForCard, cardStats } = await import(
  pathToFileURL(path.join(ROOT, 'src', 'character-card.js')).href
);
const { normalizeInnerState } = await import(pathToFileURL(path.join(ROOT, 'src', 'inner-state.js')).href);
const { createMobileChatBridge } = await import(
  pathToFileURL(path.join(PLUGIN, 'lib', 'mobile-chat.js')).href
);

const json = (value) => JSON.stringify(value);
const bytesOf = (value) => Buffer.byteLength(json(value), 'utf8');
function eqKeys(obj, expected, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { ok(false, `${label} 是对象`); return; }
  const actual = Object.keys(obj).sort();
  const want = [...expected].sort();
  const extra = actual.filter((key) => !want.includes(key));
  const missing = want.filter((key) => !actual.includes(key));
  ok(extra.length === 0, `${label} 没有未知键`, extra.join(','));
  ok(missing.length === 0, `${label} 键齐全`, missing.join(','));
}

// ── 夹具：用真服务的数据形状（角色卡/内心用真 normalize，记忆/技巧按服务快照形状）────
function makeCardSnapshot() {
  const card = normalizeCharacterCard({}, { name: '小鲸鱼', characterId: 'char-a' });
  card.values.ji.identity.realName = '鲸鲸';
  card.values.ji.identity.idNumber = '110101199001011234';
  card.values.shen.personality.character = '温柔但很认真';
  card.values.xing.basic.gender = '女';
  card.values.xi.food.favoriteFood = '白米饭';
  return {
    ok: true,
    card,
    schema: schemaForCard(card),
    stats: cardStats(card),
    paths: { dir: 'D:/x/char-a', persona: 'D:/x/char-a/persona.md' },
    token: 'sk-should-never-leak',
  };
}

function makeInnerSnapshot() {
  const state = normalizeInnerState({
    version: 4,
    plans: {
      short: [
        { id: 'pl-1', text: '把今天的事做完', status: 'doing', importance: 8, importanceLocked: true, createdAt: '2026-12-07T08:00:00.000Z' },
        { id: 'pl-2', text: '已经做完的事', status: 'done', importance: 10 },
      ],
      medium: [{ id: 'pl-3', text: '学一门手艺', status: 'open', importance: 6 }],
      long: [{ id: 'pl-4', text: '去看看海', status: 'open', importance: 9 }],
    },
    emotions: { base: { happiness: { value: 820 } }, custom: [{ label: '期待', value: 640 }] },
    feelings: { base: { love: 7 }, custom: [{ label: '亲切', value: 5 }] },
    thoughts: {
      pinned: [
        { id: 'th-1', text: '有件事还没想好', createdAt: '2026-12-07T09:00:00.000Z' },
        { id: 'th-2', text: '第二件', createdAt: '2026-12-07T09:01:00.000Z' },
        { id: 'th-3', text: '第三件', createdAt: '2026-12-07T09:02:00.000Z' },
        { id: 'th-4', text: '第四件（只计数，不返回）', createdAt: '2026-12-07T09:03:00.000Z' },
      ],
      stream: [{ id: 'th-5', text: '流水一条' }, { id: 'th-6', text: '流水两条' }],
    },
  });
  return { ok: true, state, paths: { state: 'D:/x/char-a/inner-state.json' }, token: 'sk-inner' };
}

function makeSkillsSnapshot() {
  return {
    ok: true,
    entries: Array.from({ length: 25 }, (_, index) => ({
      no: index + 1,
      id: `skill-${index + 1}`,
      title: `技巧${index + 1}`,
      summary: `第 ${index + 1} 条技巧的摘要`.repeat(12),
      tags: ['沟通', '表达', '共同话题', '边界', '总结', '解释', '多余标签'],
      permissions: index % 4,
      enabled: index % 2 === 0,
      app: null,
      text: index % 2 === 1,
      // 下面这些都不许出现在手机回包里：
      source: 'owner',
      inputExample: '{"a":1}',
    })),
    paths: { dir: 'D:/x/char-a/skills' },
    token: 'sk-skills',
  };
}

function makeMemorySnapshots() {
  const at = (i) => new Date(Date.parse('2026-12-07T10:00:00.000Z') - i * 60_000).toISOString();
  const rounds = Array.from({ length: 30 }, (_, i) => ({
    id: `round-${i}`,
    key: 'console',
    kind: 'console',
    scene: '主循环',
    participants: ['主人', '她'],
    // 服务端返回按时间升序（旧→新）；手机端取最近 20 条后倒序展示。
    startedAt: at(29 - i + 1),
    endedAt: at(29 - i),
    title: i % 3 === 0 ? `第 ${i} 轮的话题` : '',
    messages: [{ text: `这一轮最后一句正文要截断` .repeat(30) }],
  }));
  const short = {
    ok: true,
    stats: { short: 120, long: 30, critical: 7 },
    rounds,
    paths: { dir: 'D:/x/char-a/memory-v2', short: 'D:/x/char-a/memory-v2/short-term.jsonl' },
    token: 'sk-memory',
  };
  const records = Array.from({ length: 15 }, (_, i) => ({
    id: `long-${i}`,
    at: at(i),
    title: `长时记忆 ${i}`,
    review: `长时记忆摘要正文`.repeat(20),
    thought: '内心想法',
    tags: ['日常'],
    scope: 'private:10001',
  }));
  const long = { ok: true, stats: short.stats, records, paths: { dir: 'D:/x/char-a/memory-v2/long-term' } };
  const critical = {
    ok: true,
    stats: short.stats,
    records: Array.from({ length: 15 }, (_, i) => ({
      id: `key-${i}`,
      category: 'family',
      categoryLabel: '家人',
      title: `关键记忆 ${i}`,
      summary: `关键记忆摘要正文`.repeat(20),
      time: [at(i)],
    })),
    paths: { dir: 'D:/x/char-a/memory-v2/critical' },
  };
  return { short, long, critical };
}

const cardSnap = makeCardSnapshot();
const innerSnap = makeInnerSnapshot();
const skillsSnap = makeSkillsSnapshot();
const memorySnaps = makeMemorySnapshots();
const fullInput = {
  character: { id: 'char-a', name: '小鲸鱼' },
  card: cardSnap,
  inner: innerSnap,
  skills: skillsSnap,
  memory: memorySnaps,
};
const detail = buildProfileDetail(fullInput);

// ── 1. 顶层与四块形状 ──────────────────────────────────────────────────────
eqKeys(detail, DETAIL_KEYS, '回包顶层');
eq(detail.action, 'profile.detail', '回包 action 是 profile.detail');
eq(detail.version, 1, '回包 version=1');
ok(detail.ok === true, '回包 ok:true');
eqKeys(detail.character, CHARACTER_KEYS, 'character');
eq(detail.character.id, 'char-a', 'character.id 原样');
eq(detail.character.name, '小鲸鱼', 'character.name 原样');
eqKeys(detail.card, CARD_KEYS, 'card');
eq(detail.card.groups.length, 6, '六维正好 6 组');
eq(detail.card.groups.map((group) => group.key).join(','), 'ji,xing,xi,shi,ye,shen', '六维顺序：际形喜识业神');
eq(detail.card.percent, detail.card.total ? Math.round((detail.card.filled / detail.card.total) * 100) : 0, 'percent 与已填/总数一致');
eqKeys(detail.inner, INNER_KEYS, 'inner');
eqKeys(detail.inner.plans, PLAN_KEYS, 'inner.plans');
eqKeys(detail.inner.thoughts, THOUGHTS_KEYS, 'inner.thoughts');
eqKeys(detail.inner.emotions, MOOD_KEYS, 'inner.emotions');
eqKeys(detail.inner.feelings, MOOD_KEYS, 'inner.feelings');
ok(Array.isArray(detail.skills), 'skills 是数组');
ok(Array.isArray(detail.memory.short) && Array.isArray(detail.memory.long) && Array.isArray(detail.memory.critical), 'memory 三类都是数组');
eqKeys(detail.memory, MEMORY_KEYS, 'memory');
eqKeys(detail.memory.counts, MEMORY_COUNT_KEYS, 'memory.counts');

for (const group of detail.card.groups) {
  eqKeys(group, CARD_GROUP_KEYS, `card.groups[${group.key}]`);
  ok(group.filled <= group.total, `${group.key} 已填 ≤ 总数`);
  for (const field of group.fields) eqKeys(field, CARD_FIELD_KEYS, `字段 ${group.key}/${field.label}`);
}
for (const item of detail.inner.plans.items) eqKeys(item, PLAN_ITEM_KEYS, `规划 ${item.layer}`);
for (const item of [...detail.inner.emotions.base, ...detail.inner.emotions.custom]) eqKeys(item, MOOD_ITEM_KEYS, `情绪 ${item.label}`);
for (const item of [...detail.inner.feelings.base, ...detail.inner.feelings.custom]) eqKeys(item, MOOD_ITEM_KEYS, `情感 ${item.label}`);
for (const item of detail.inner.thoughts.pinned) eqKeys(item, THOUGHT_ITEM_KEYS, `心念置顶 ${item.text}`);
for (const item of detail.skills) eqKeys(item, SKILL_KEYS, `技巧 ${item.name}`);
for (const item of detail.memory.short) eqKeys(item, SHORT_ITEM_KEYS, '短时条目');
for (const item of detail.memory.long) eqKeys(item, LONG_ITEM_KEYS, '长时条目');
for (const item of detail.memory.critical) eqKeys(item, CRITICAL_ITEM_KEYS, '关键条目');

// ── 2. 白名单之外的真源字段不出现（source/app/text/正文全量等）──────────────
ok(!json(detail).includes('inputExample'), '回包不含技巧示例入参');
ok(!json(detail).includes('"source"'), '回包不含 source 字段');
ok(!json(detail).includes('"app"'), '回包不含 app 字段');
ok(!json(detail).includes('persona.md'), '回包不含 persona 路径');
ok(!json(detail).includes('.jsonl'), '回包不含记忆文件路径');
ok(!json(detail.skills).includes('内容正文'), '技巧不回正文（summary 之外无 body）');

// ── 3. 路径 / token / 目录负样本 ───────────────────────────────────────────
ok(!json(detail).includes('D:/x'), '回包不含 Windows 目录');
ok(!json(detail).includes('sk-should-never-leak'), '回包不含 token');
ok(!json(detail).includes('sk-inner') && !json(detail).includes('sk-memory') && !json(detail).includes('sk-skills'), '回包不含任何服务 token');
ok(!json(detail).includes('"paths"'), '回包不含 paths 键');
ok(!json(detail).includes('"dir"'), '回包不含 dir 键');

// ── 4. 六维：已填/总数、secret 标「不注入」、普通字段注入 ────────────────────
const allFields = detail.card.groups.flatMap((group) => group.fields);
const secret = allFields.find((field) => field.label === '身份证号');
ok(Boolean(secret), 'secret 字段（身份证号）照常给主人看');
ok(secret && secret.injected === false, 'secret 字段 injected:false（不注入）');
const publicField = allFields.find((field) => field.label === '本名');
ok(publicField && publicField.injected === true, '普通字段 injected:true');
ok(publicField?.value === '鲸鲸', '普通字段值原样');
for (const group of detail.card.groups) ok(group.fields.every((field) => field.value.length > 0), `${group.key} 字段只列已填（无空值）`);

// ── 5. 内心：规划 top5 / 情绪 4+自定义 / 情感 8+自定义 / 心念置顶 top3 ────────
eq(detail.inner.plans.active, 3, '规划进行中计数=3（done 不算）');
eq(detail.inner.plans.items.length, 3, '规划列表 ≤5 条');
ok(detail.inner.plans.items.every((item) => item.layerLabel), '规划带层级标签');
ok(detail.inner.plans.items[0].importance >= detail.inner.plans.items[1].importance, '规划按重要度降序');
ok(detail.inner.plans.items.some((item) => item.locked === true), '规划带锁定标记');
ok(!detail.inner.plans.items.some((item) => item.text.includes('做完的事')), '已完成规划不返回');
eq(detail.inner.emotions.base.length, 4, '基础情绪 4 项');
eq(detail.inner.emotions.base.map((item) => item.label).join(','), '快乐,愤怒,悲伤,恐惧', '基础情绪标签');
eq(detail.inner.emotions.custom.length, 1, '自定义情绪 1 项');
eq(detail.inner.emotions.custom[0].label, '期待', '自定义情绪标签原样');
eq(detail.inner.emotions.custom[0].band, '较高', '情绪档位按七档算');
eq(detail.inner.feelings.base.length, 8, '基础情感 8 项');
eq(detail.inner.feelings.custom.length, 1, '自定义情感 1 项');
ok(detail.inner.feelings.base.every((item) => item.band), '情感每项带档位');
eq(detail.inner.thoughts.pinned.length, 3, '心念置顶只给 top3');
eq(detail.inner.thoughts.pinnedCount, 4, '心念置顶计数=4');
eq(detail.inner.thoughts.streamCount, 2, '心念流水计数=2');

// ── 6. 技巧：top20、名称/标签/层级/摘要/启用，无命令/路径 ────────────────────
eq(detail.skills.length, 20, '技巧只给 top20');
eq(detail.skills[0].name, '技巧1', '技巧按 no 排序（第一条）');
ok(detail.skills.every((item) => item.name && item.summary.length > 0), '技巧都有名称/摘要');
ok(detail.skills.every((item) => item.tags.length <= DETAIL_LIMITS.tagMax), '技巧标签 ≤6 个');
ok(detail.skills.every((item) => Number.isInteger(item.level) && item.level >= 0 && item.level <= 3), '技巧层级 0–3');
ok(detail.skills.some((item) => item.enabled === true) && detail.skills.some((item) => item.enabled === false), '技巧启用状态透传');
eq(detail.skills[0].tags.length, 6, '技巧标签去重并截到 6 个');

// ── 7. 记忆：三类计数 + 短时 20（最新在前）/ 长时 10 / 关键 10 ───────────────
eq(detail.memory.counts.short, 120, '短时计数来自 stats');
eq(detail.memory.counts.long, 30, '长时计数来自 stats');
eq(detail.memory.counts.critical, 7, '关键计数来自 stats');
eq(detail.memory.short.length, 20, '短时最近 20 条');
eq(detail.memory.long.length, 10, '长时最近 10 条');
eq(detail.memory.critical.length, 10, '关键最近 10 条');
ok(String(detail.memory.short[0].at) >= String(detail.memory.short[19].at), '短时按时间新→旧');
ok(detail.memory.short[0].speaker.includes('主人'), '短时带说话人');
ok(detail.memory.short[0].summary.length <= DETAIL_LIMITS.itemChars, '短时摘要 ≤120 字');
ok(detail.memory.short[0].summary.endsWith('…'), '超长短时摘要截断带「…」');
ok(detail.memory.long[0].summary.length <= DETAIL_LIMITS.itemChars, '长时摘要 ≤120 字');
eq(detail.memory.long[0].title, '长时记忆 0', '长时标题原样');
eq(detail.memory.critical[0].category, '家人', '关键记忆分类用中文标签');
eq(detail.memory.critical[0].title, '关键记忆 0', '关键记忆标题原样');
ok(detail.memory.critical[0].summary.length <= DETAIL_LIMITS.itemChars, '关键摘要 ≤120 字');

// ── 8. 截断与上限（单值 160 / 每组 20 / 卡 8KB / 整体 64KB）─────────────────
ok(DETAIL_LIMITS.fieldChars === 160 && DETAIL_LIMITS.groupFields === 20 && DETAIL_LIMITS.cardBytes === 8192 && DETAIL_LIMITS.totalBytes === 65536,
  '上限常量：160/20/8KB/64KB');
eq(oneLineOf('x'.repeat(1000), 160).length, 160, '单值截断到 160 字（含「…」）');
ok(oneLineOf('x'.repeat(1000), 160).endsWith('…'), '单值截断带「…」');
eq(oneLineOf('  前  后  ', 160), '前 后', '单值压空白');
eq(oneLineOf('', 160), '', '空值给空串');
eq(oneLineOf('短', 160), '短', '短值不截断');

const bigCard = { ok: true, card: { values: {} }, stats: { filled: 180, total: 180 } };
bigCard.schema = {
  dimensions: ['ji', 'xing', 'xi', 'shi', 'ye', 'shen'].map((key, dimensionIndex) => {
    bigCard.card.values[key] = { g: {} };
    return {
      id: key,
      label: key,
      groups: [{
        id: 'g',
        label: '组',
        fields: Array.from({ length: 30 }, (_, fieldIndex) => {
          bigCard.card.values[key].g[`f${fieldIndex}`] = `维度${dimensionIndex}字段${fieldIndex}` + '很长'.repeat(200);
          return { id: `f${fieldIndex}`, label: `字段${fieldIndex}`, path: `${key}.g.f${fieldIndex}`, visibility: 'public' };
        }),
      }],
    };
  }),
};
const bigDetail = buildProfileDetail({ character: { id: 'char-big', name: '大卡' }, card: bigCard });
ok(bigDetail.card.groups.every((group) => group.fields.length <= DETAIL_LIMITS.groupFields), '每组字段 ≤20');
ok(bytesOf(bigDetail.card) <= DETAIL_LIMITS.cardBytes, `六维卡 ≤8KB（实际 ${bytesOf(bigDetail.card)}B）`);
ok(bytesOf(bigDetail) <= DETAIL_LIMITS.totalBytes, `整体 ≤64KB（实际 ${bytesOf(bigDetail)}B）`);
ok(bigDetail.card.filled === 180 && bigDetail.card.total === 180, '大卡计数不受截断影响');
ok(bigDetail.card.filled >= bigDetail.card.groups.reduce((sum, group) => sum + group.fields.length, 0), '已填计数 ≥ 实际字段条目数');

// ── 9. 缺服务 / 坏数据降级：空结构 + ok:true，不抛错 ────────────────────────
let empty = null;
try { empty = buildProfileDetail(); } catch (error) { ok(false, '无参调用不抛错', String(error)); }
ok(empty?.ok === true, '无参调用 ok:true');
eq(empty?.card.groups.length, 0, '缺卡服务 → 0 组（不编 6 组）');
eq(empty?.card.filled, 0, '缺卡服务 → 已填 0');
eq(empty?.inner.emotions.base.length, 4, '缺内心服务 → 基础情绪仍 4 项（定义是常量）');
eq(empty?.inner.feelings.base.length, 8, '缺内心服务 → 基础情感仍 8 项');
eq(empty?.inner.plans.active, 0, '缺内心服务 → 规划 0');
eq(empty?.skills.length, 0, '缺技巧服务 → 0 条');
eq(empty?.memory.counts.short, 0, '缺记忆服务 → 计数 0');
eq(empty?.memory.short.length, 0, '缺记忆服务 → 短时 0');

const bad = buildProfileDetail({
  character: { id: 'char-x', name: '坏' },
  card: { ok: false, code: 'NO_CHARACTER', paths: { dir: 'D:/x' } },
  inner: { ok: false, state: 'not-an-object' },
  skills: { ok: false, entries: 'nope' },
  memory: { short: { ok: false, rounds: null }, long: 'bad', critical: { records: [null, 42] } },
});
ok(bad.ok === true, '坏数据仍 ok:true');
eq(bad.card.groups.length, 0, '坏卡 → 空组');
eq(bad.inner.plans.items.length, 0, '坏内心 → 空规划');
eq(bad.skills.length, 0, '坏技巧 → 空列表');
eq(bad.memory.short.length, 0, '坏记忆 → 空短时');
eq(bad.memory.critical.length, 0, '坏记忆条目被过滤');

// ── 10. 桥接接线：profile.detail 只读动作 ──────────────────────────────────
function makeBridge(overrides = {}) {
  return createMobileChatBridge({
    consoleChat: { sendOwner: async () => ({ ok: true }) },
    supervisor: { consoleState: () => ({ running: true }) },
    store: { readDevices: () => ({ ok: true, devices: [] }) },
    service: { status: () => null, onlineDevices: () => [], broadcast: async () => ({ ok: true }) },
    readCurrentCharacter: () => ({ id: 'char-a', name: '小鲸鱼', dir: 'D:/x/char-a' }),
    characterPaths: (id) => ({ dir: `D:/x/${id}` }),
    listCharacters: () => [
      { id: 'char-a', name: '小鲸鱼', dir: 'D:/x/char-a' },
      { id: 'char-b', name: '大肥鱼', dir: 'D:/x/char-b' },
    ],
    fleetSnapshot: () => ({ foregroundId: 'char-a', characters: [{ id: 'char-a', enabled: true }, { id: 'char-b', enabled: true }] }),
    readConsoleLog: () => ({ messages: [] }),
    ...overrides,
  });
}
const fullServices = {
  characterCard: { snapshot: (id) => (id === 'char-a' ? cardSnap : { ok: false, code: 'NO_CHARACTER' }) },
  inner: { snapshot: () => innerSnap },
  skills: { snapshot: () => skillsSnap },
  memoryV2: {
    snapshot: async (id, query = {}) => {
      if (query.layer === 'short') return memorySnaps.short;
      if (query.layer === 'long') return memorySnaps.long;
      return memorySnaps.critical;
    },
  },
};
{
  const bridge = makeBridge(fullServices);
  const reply = await bridge.onAction({ action: 'profile.detail', payload: { characterId: 'char-a' }, session: { deviceId: 'dev-1' } });
  ok(reply.ok === true, 'profile.detail 动作成功');
  eq(reply.payload.action, 'profile.detail', '桥接回 action=profile.detail');
  eq(reply.payload.character.id, 'char-a', '桥接解析目标角色');
  eq(reply.payload.card.groups.length, 6, '桥接回六维 6 组');
  eq(reply.payload.memory.counts.short, 120, '桥接合并了三类记忆快照');
  ok(!json(reply.payload).includes('D:/x'), '桥接回包不含角色目录');
  ok(!json(reply.payload).includes('sk-should-never-leak'), '桥接回包不含 token');
  ok(bytesOf(reply.payload) <= DETAIL_LIMITS.totalBytes, '桥接回包 ≤64KB');
}
{
  const bridge = makeBridge(fullServices);
  const reply = await bridge.onAction({ action: 'profile.detail', payload: { characterId: 'ghost' }, session: {} });
  ok(reply.ok === false, '未知角色 → 失败');
  eq(reply.code, 'MOBILE_STATE_CONFLICT', '未知角色 → MOBILE_STATE_CONFLICT');
  ok(!json(reply).includes('D:/x'), '未知角色回包不含目录');
}
{
  const bridge = makeBridge(fullServices);
  const reply = await bridge.onAction({ action: 'profile.detail', payload: { characterId: 'char-b' }, session: {} });
  ok(reply.ok === true && reply.payload.card.groups.length === 0, '另一个角色卡服务取不到 → 空结构不报错');
}
{
  const bridge = makeBridge(); // 旧宿主：没有注入四个服务
  const reply = await bridge.onAction({ action: 'profile.detail', payload: { characterId: 'char-a' }, session: {} });
  ok(reply.ok === true, '旧宿主缺四服务 → profile.detail 仍降级成功');
  eq(reply.payload.card.groups.length, 0, '缺服务 → 六维空');
  eq(reply.payload.memory.counts.short, 0, '缺记忆服务 → 计数 0');
}
{
  const bridge = makeBridge({
    characterCard: { snapshot: () => { throw new Error('坏卡'); } },
    inner: { snapshot: () => { throw new Error('坏内心'); } },
    skills: { snapshot: () => { throw new Error('坏技巧'); } },
    memoryV2: { snapshot: async () => { throw new Error('坏记忆'); } },
  });
  const reply = await bridge.onAction({ action: 'profile.detail', payload: { characterId: 'char-a' }, session: {} });
  ok(reply.ok === true, '服务抛错 → 不把异常带给手机');
  eq(reply.payload.card.groups.length, 0, '服务抛错 → 六维空');
  eq(reply.payload.memory.short.length, 0, '服务抛错 → 空记忆');
  ok(!json(reply).includes('坏卡'), '服务异常原文不进回包');
}
{
  const bridge = makeBridge();
  const reply = await bridge.onAction({ action: 'profile.detailx', payload: {}, session: {} });
  eq(reply.code, 'MOBILE_ACTION_UNKNOWN', '其它未知动作仍是 MOBILE_ACTION_UNKNOWN');
}

// ── 11. 静态接线 ──────────────────────────────────────────────────────────
const moduleSource = fs.readFileSync(MODULE, 'utf8');
const chatSource = fs.readFileSync(path.join(PLUGIN, 'lib', 'mobile-chat.js'), 'utf8');
const indexSource = fs.readFileSync(path.join(PLUGIN, 'lib', 'index.js'), 'utf8');
ok(!/from ['"]node:fs/.test(moduleSource) && !/from ['"]node:path/.test(moduleSource), '整形模块不读盘（无 fs/path）');
ok(!/process\.env/.test(moduleSource), '整形模块不读环境变量');
ok(!/innerHTML|document\./.test(moduleSource), '整形模块不碰 DOM');
ok(chatSource.includes("import { buildProfileDetail } from '../../../src/mobile/character-detail.js'"), 'mobile-chat 引入整形模块');
ok(chatSource.includes("name === 'profile.detail'"), 'mobile-chat 分发 profile.detail');
ok(chatSource.includes('characterCard') && chatSource.includes('memoryV2'), 'mobile-chat 接四服务参数');
ok(indexSource.includes('characterCard: characterCardService'), 'index.js 注入角色卡服务');
ok(indexSource.includes('inner: innerStateService'), 'index.js 注入内心服务');
ok(indexSource.includes('skills: skillsService'), 'index.js 注入技巧服务');
ok(indexSource.includes('memoryV2: memoryV2Service'), 'index.js 注入记忆服务');
ok(!/D:[\\/]/.test(moduleSource), '整形模块源码不含本机绝对路径');

if (failures) {
  console.error(`\n❌ test-mobile-character-detail 失败 ${failures} 项（通过 ${passed}）`);
  process.exit(1);
}
console.log(`\n✅ test-mobile-character-detail 通过（${passed} 断言）`);
