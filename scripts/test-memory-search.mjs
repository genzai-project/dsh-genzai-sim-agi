#!/usr/bin/env node
/** test-memory-search.mjs —— P52-R9 检索做减法：停用词/时间词/别名/打分/同事件合并/接入。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  STOP_BIGRAMS, FIELD_WEIGHTS, ALIAS_GROUPS, tokenizeQuery, parseTimeQuery,
  scoreEntry, mergeSameEvent, searchEntries, recencyFactor,
} from '../src/memory-search.js';
import { appendLongMemory, appendKeyMemory } from '../src/memory-write-service.js';
import { searchLongTerm, searchCritical, searchShortTermRounds } from '../src/memory-v2.js';

let count = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  count += 1;
  if (cond) return;
  failures += 1;
  console.error(`✗ ${label}${extra ? `：${extra}` : ''}`);
}
function eq(actual, expected, label) {
  count += 1;
  if (Object.is(actual, expected)) return;
  failures += 1;
  console.error(`✗ ${label}：期望 ${String(expected)}，实际 ${String(actual)}`);
}

const now = new Date(2026, 11, 5, 12, 0, 0).getTime(); // 2026-12-05 周五 12:00（本地）
const iso = (value) => new Date(value).toISOString();

// ── 1. 停用词 / 单字 / 英文数字 ─────────────────────────────────────────────
{
  ok(STOP_BIGRAMS.has('这个'), '停用词表含「这个」');
  ok(STOP_BIGRAMS.has('记得'), '停用词表含「记得」');
  eq(tokenizeQuery('这个').size, 0, '纯停用词→空');
  eq(tokenizeQuery('这个 那个').size, 0, '两个停用词→空');
  eq(tokenizeQuery('看').size, 0, '单字→空');
  eq(tokenizeQuery('我').size, 0, '单个中文→空');
  const en = tokenizeQuery('BV12345 和 2026');
  ok(en.has('bv12345'), '英文数字整词保留');
  ok(en.has('2026'), '数字整词保留');
  eq(tokenizeQuery('a b').size, 0, '单字母/单数字丢弃');
  const mixed = tokenizeQuery('B站 的视频');
  ok(mixed.has('b站'), 'B站 别名归一');
  ok(mixed.has('视频'), '中文 bigram 保留');
  ok(!mixed.has('的视'), '单字「的」不进入 token');
}

// ── 2. 别名 ─────────────────────────────────────────────────────────────────
{
  ok(ALIAS_GROUPS.some((g) => g.includes('大肥鱼') && g[0] === '小鲸鱼'), '别名组：大肥鱼→小鲸鱼');
  ok(ALIAS_GROUPS.some((g) => g.includes('看片') && g[0] === '看视频'), '别名组：看片→看视频');
  ok(ALIAS_GROUPS.some((g) => g.includes('周结') && g[0] === '周总结'), '别名组：周结→周总结');
  ok(ALIAS_GROUPS.some((g) => g.includes('记性') && g[0] === '记忆'), '别名组：记性→记忆');
  ok(tokenizeQuery('大肥鱼').has('小鲸鱼'), '查询 大肥鱼 归一到小鲸鱼');
  ok(tokenizeQuery('理安').has('小鲸鱼'), '查询 理安 归一到小鲸鱼');
  ok(tokenizeQuery('看片').has('看视频'), '查询 看片 归一到看视频');
  ok(tokenizeQuery('周结').has('周总结'), '查询 周结 归一到周总结');
  ok(tokenizeQuery('记性').has('记忆'), '查询 记性 归一到记忆');
}

// ── 3. 时间词 → 日期范围 ─────────────────────────────────────────────────────
{
  const today = parseTimeQuery('今天', now);
  eq(today.label, '今天', '今天 label');
  eq(new Date(today.fromMs).getDate(), 5, '今天 from 是 5 号');
  eq(new Date(today.toMs).getDate(), 5, '今天 to 仍是 5 号');
  eq(new Date(today.fromMs).getHours(), 0, '今天从 0 点开始');

  const yesterday = parseTimeQuery('昨天看了什么', now);
  eq(yesterday.label, '昨天', '昨天 label');
  eq(new Date(yesterday.fromMs).getDate(), 4, '昨天是 4 号');
  ok(yesterday.rest.includes('看了什么'), '昨天从查询里剥掉');

  const before = parseTimeQuery('前天', now);
  eq(before.label, '前天', '前天 label');
  eq(new Date(before.fromMs).getDate(), 3, '前天是 3 号');

  const week = parseTimeQuery('本周', now);
  eq(week.label, '本周', '本周 label');
  eq(new Date(week.fromMs).getDay(), 1, '本周从周一算');
  const lastWeek = parseTimeQuery('上周', now);
  eq(lastWeek.label, '上周', '上周 label');
  eq(new Date(lastWeek.toMs).getDay(), 0, '上周到周日结束');

  const wed = parseTimeQuery('周三', now);
  eq(wed.label, '周三', '周三 label');
  eq(new Date(wed.fromMs).getDay(), 3, '周三落在星期三');
  const lastWed = parseTimeQuery('上周三', now);
  eq(lastWed.label, '上周三', '上周三 label');
  eq(new Date(lastWed.fromMs).getDay(), 3, '上周三也在星期三');
  ok(lastWed.fromMs < wed.fromMs, '上周三早于本周三');

  const md = parseTimeQuery('12-3', now);
  eq(md.label, '12-03', '12-3 label');
  eq(new Date(md.fromMs).getMonth(), 11, '12-3 是 12 月');
  eq(new Date(md.fromMs).getDate(), 3, '12-3 是 3 号');
  const mdCn = parseTimeQuery('12月3日', now);
  eq(mdCn.label, '12-03', '12月3日 label');
  eq(mdCn.fromMs, md.fromMs, '12-3 与 12月3日 同一天');

  const full = parseTimeQuery('2026-12-03', now);
  eq(full.label, '2026-12-03', '完整日期 label');
  eq(new Date(full.fromMs).getFullYear(), 2026, '完整日期年份');
  const futureMd = parseTimeQuery('1-2', new Date(2026, 0, 1, 10, 0, 0).getTime());
  eq(new Date(futureMd.fromMs).getFullYear(), 2025, '未来月日自动落到去年');

  const last7 = parseTimeQuery('最近7天', now);
  eq(last7.label, '最近7天', '最近7天 label');
  eq(Math.round((now - last7.fromMs) / 86400000), 7, '最近7天跨度 7 天');
  eq(parseTimeQuery('没有时间词', now), null, '无时间词返回 null');
  eq(parseTimeQuery('', now), null, '空查询返回 null');
}

// ── 4. 打分：字段权重 / 密度 / 新近度 ───────────────────────────────────────
{
  eq(FIELD_WEIGHTS.title, 6, '标题权重 6');
  eq(FIELD_WEIGHTS.people, 4, '人物权重 4');
  eq(FIELD_WEIGHTS.place, 3, '地点权重 3');
  eq(FIELD_WEIGHTS.tags, 3, '标签权重 3');
  eq(FIELD_WEIGHTS.text, 1, '正文权重 1');

  const tokens = tokenizeQuery('看海');
  const titleHit = scoreEntry({ title: '看海', review: '', people: [], place: [], tags: [], at: iso(now) }, tokens, { now });
  const textHit = scoreEntry({ title: '别的', review: '那天看海', people: [], place: [], tags: [], at: iso(now) }, tokens, { now });
  ok(titleHit.score > textHit.score, '标题命中高于正文命中', `${titleHit.score} vs ${textHit.score}`);
  const peopleHit = scoreEntry({ title: '别的', review: '', people: ['看海'], place: [], tags: [], at: iso(now) }, tokens, { now });
  ok(peopleHit.score > textHit.score, '人物命中高于正文命中');

  const doubleTokens = tokenizeQuery('看海 鲸鱼');
  const twoHits = scoreEntry({ title: '看海 鲸鱼', review: '', people: [], place: [], tags: [], at: iso(now) }, doubleTokens, { now });
  const oneHit = scoreEntry({ title: '看海', review: '', people: [], place: [], tags: [], at: iso(now) }, doubleTokens, { now });
  ok(twoHits.score > oneHit.score, '多词命中密度更高');
  ok(twoHits.coverage > oneHit.coverage, '多词命中覆盖率更高');

  const fresh = recencyFactor(iso(now), now);
  const old = recencyFactor(iso(now - 365 * 86400000), now);
  ok(fresh > old, '新近度：新条目更高', `${fresh} vs ${old}`);
  ok(fresh > 1.4 && fresh < 1.6, '新近度上限约 1.5');
  eq(scoreEntry({ title: '无关', review: '', people: [], place: [], tags: [] }, tokens, { now }).score, 0, '无命中=0 分');
}

// ── 5. 同事件合并 ───────────────────────────────────────────────────────────
{
  const dup = mergeSameEvent([
    { id: 'new', title: '海边', at: new Date(2026, 11, 4, 21, 0, 0).toISOString() },
    { id: 'old', title: '海边', at: new Date(2026, 11, 4, 9, 0, 0).toISOString() },
    { id: 'other', title: '别的事', at: new Date(2026, 11, 4, 9, 0, 0).toISOString() },
  ]);
  eq(dup.length, 2, '同标题同日只留一条');
  eq(dup[0].id, 'new', '留最新那条');
  eq(dup[0].similarCount, 1, '附相似条数');
  ok(dup.some((item) => item.id === 'other'), '同日不同标题保留');

  const chain = mergeSameEvent([
    { id: 'a2', title: '新判断', at: '2026-12-03T00:00:00.000Z', revises: 'a1' },
    { id: 'a1', title: '旧判断', at: '2026-11-01T00:00:00.000Z' },
  ]);
  eq(chain.length, 1, 'revises 链只留最新');
  eq(chain[0].id, 'a2', 'revises 保留纠正条');
  eq(chain[0].similarCount, 1, 'revises 计入 similarCount');

  const legacy = mergeSameEvent([
    { id: 'b2', title: '合并后', at: '2026-12-02T00:00:00.000Z', legacyOf: ['b1', 'b0'] },
    { id: 'b1', title: '旧一', at: '2026-11-02T00:00:00.000Z' },
    { id: 'b0', title: '旧零', at: '2026-10-02T00:00:00.000Z' },
  ]);
  eq(legacy.length, 1, 'legacyOf 链只留最新');
  eq(legacy[0].id, 'b2', 'legacyOf 保留新条');
  eq(legacy[0].similarCount, 2, 'legacyOf 两条都计入');
  eq(mergeSameEvent([{ id: 'x', title: '唯一', at: '2026-12-01T00:00:00.000Z' }])[0].similarCount, 0, '没有相似条 similarCount=0');
}

// ── 6. 10 个固定查询（固定夹具） ───────────────────────────────────────────
const day = (d, h = 21) => new Date(2026, 11, d, h, 0, 0).toISOString();
const fixture = [
  {
    id: 'lt-yesterday', at: day(4), title: '昨天和主人看海', review: '风很大，海很蓝。',
    people: ['主人'], place: ['海边'], tags: ['高光'],
  },
  {
    id: 'lt-wed', at: day(2), title: '周三的约定', review: '说好下周三再看一次。',
    people: ['主人'], place: [], tags: ['约定'],
  },
  {
    id: 'lt-wed-old', at: new Date(2026, 10, 25, 20, 0, 0).toISOString(), title: '上周三的雨', review: '那天下雨。',
    people: [], place: [], tags: [],
  },
  {
    id: 'lt-1203', at: day(3), title: '十二月的海', review: '记性不好，只记得冷。',
    people: [], place: ['海边'], tags: [],
  },
  {
    id: 'lt-bili', at: day(4, 22), title: '在B站看了《你惹错鲸了！》', review: '和小鲸鱼一起看片，看视频很开心。',
    people: ['大肥鱼'], place: [], tags: ['B站'],
  },
  {
    id: 'lt-week', at: new Date(2026, 10, 30, 22, 0, 0).toISOString(), title: '周总结：这一周',
    review: '每周总结和记忆整理。', people: [], place: [], tags: [],
  },
  {
    id: 'lt-dup-new', at: day(4, 23), title: '重复的标题', review: '新的那条。',
    people: [], place: [], tags: [],
  },
  {
    id: 'lt-dup-old', at: day(4, 8), title: '重复的标题', review: '旧的那条。',
    people: [], place: [], tags: [],
  },
  {
    id: 'lt-correction', at: day(1), title: '新判断：她其实怕冷', review: '我改主意了。',
    people: [], place: [], tags: [], revises: 'lt-old-judgment',
  },
  {
    id: 'lt-old-judgment', at: new Date(2026, 9, 1, 12, 0, 0).toISOString(), title: '旧判断：她不怕冷', review: '旧判断。',
    people: [], place: [], tags: [],
  },
];

const relevance = {
  昨天: ['lt-yesterday'],
  周三: ['lt-wed'],
  '12-3': ['lt-1203'],
  '大肥鱼 看视频': ['lt-bili'],
  小鲸鱼: ['lt-bili'],
  周结: ['lt-week'],
  记忆: ['lt-week', 'lt-1203'],
  看片: ['lt-bili'],
  理安: ['lt-bili'],
  最近7天: ['lt-yesterday', 'lt-wed', 'lt-bili', 'lt-1203', 'lt-dup-new', 'lt-correction'],
};
let hit = 0;
for (const [query, expected] of Object.entries(relevance)) {
  const results = searchEntries(fixture, query, { now, limit: 10 });
  const top3 = results.slice(0, 3).map((item) => item.id);
  const isHit = top3.some((id) => expected.includes(id));
  if (isHit) hit += 1;
  ok(results.length > 0, `固定查询「${query}」有结果`);
  ok(isHit, `固定查询「${query}」前 3 条相关`, `实际 ${top3.join(',')}`);
}
ok(hit / Object.keys(relevance).length >= 0.8, '10 个固定查询前 3 条相关率 ≥80%', `${hit}/10`);

// 排序/合并接入
{
  const dupResults = searchEntries(fixture, '重复的标题', { now, limit: 10 });
  eq(dupResults.length, 1, '搜索结果里同标题同日只一条');
  eq(dupResults[0].id, 'lt-dup-new', '合并保留新条');
  eq(dupResults[0].similarCount, 1, '搜索结果附 similarCount');
  ok(typeof dupResults[0].score === 'number' && dupResults[0].score > 0, '搜索结果附 score');
  const mergedOff = searchEntries(fixture, '重复的标题', { now, limit: 10, merge: false });
  eq(mergedOff.length, 2, 'merge:false 可关合并');
  const chainResults = searchEntries(fixture, '判断', { now, limit: 10 });
  eq(chainResults.filter((item) => item.id === 'lt-old-judgment').length, 0, '搜索不回旧判断');
  const timeOnly = searchEntries(fixture, '昨天', { now, limit: 10 });
  eq(timeOnly.length, 3, '纯时间词只按日期过滤（12-04 四条，同标题合并后 3 条）');
  const explicit = searchEntries(fixture, '', { now, limit: 10, from: iso(day(3)), to: iso(day(4)) });
  ok(explicit.every((item) => Date.parse(item.at) >= Date.parse(day(3))), '显式 from/to 生效');
  eq(searchEntries(fixture, '', { now, limit: 10, merge: false }).length, fixture.length, '空查询返回全部');
  eq(searchEntries([], '看海', { now }).length, 0, '空列表不崩');
}

// ── 7. 接 searchLongTerm / searchCritical ───────────────────────────────────
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-search-'));
try {
  // 夹具日期钉死在 2026-12-05（见文件顶部 now）。searchLongTerm 的 now 默认是
  // Date.now()：真实时钟跨过这一天后，「昨天/最近 7 天」会按今天解析、搜不到夹具，
  // 断言 1 失败。这里统一传 pinned now，保证测试与真实日期无关。
  const longSearch = (options = {}) => searchLongTerm(root, Object.assign({}, options, { now }));
  for (const item of fixture) {
    appendLongMemory(root, {
      id: item.id, title: item.title, review: item.review, thought: '', people: item.people,
      place: item.place, tags: item.tags, scope: 'private:1', at: item.at,
      revises: item.revises, legacyOf: item.legacyOf,
    }, { now });
  }
  const yesterday = await longSearch({ q: '昨天', key: 'private:1', limit: 10 });
  ok(yesterday.length >= 1, 'searchLongTerm 昨天有结果');
  ok(yesterday.some((item) => item.id === 'lt-yesterday'), 'searchLongTerm 昨天命中标题');
  ok(yesterday.every((item) => Date.parse(item.at) >= new Date(2026, 11, 4, 0, 0, 0).getTime()), 'searchLongTerm 昨天不串别的日期');
  ok(yesterday[0].score > 0, 'searchLongTerm 响应新增 score');
  const wed = await longSearch({ q: '周三', key: 'private:1', limit: 10 });
  eq(wed[0].title, '周三的约定', 'searchLongTerm 周三归一到最近周三');
  const md = await longSearch({ q: '12-3', key: 'private:1', limit: 10 });
  eq(md[0].title, '十二月的海', 'searchLongTerm 12-3');
  const alias = await longSearch({ q: '大肥鱼 看视频', key: 'private:1', limit: 10 });
  eq(alias[0].id, 'lt-bili', 'searchLongTerm 别名+看视频');
  const week = await longSearch({ q: '周结', key: 'private:1', limit: 10 });
  eq(week[0].title, '周总结：这一周', 'searchLongTerm 周结→周总结');
  const memory = await longSearch({ q: '记性', key: 'private:1', limit: 10 });
  ok(memory.some((item) => item.id === 'lt-1203'), 'searchLongTerm 记性→记忆');
  const merged = await longSearch({ q: '重复的标题', key: 'private:1', limit: 10 });
  eq(merged.length, 1, 'searchLongTerm 同事件合并');
  const mergedOff = await longSearch({ q: '重复的标题', key: 'private:1', limit: 10, merge: false });
  eq(mergedOff.length, 2, 'searchLongTerm merge:false');
  const scoped = await longSearch({ q: '昨天', key: 'group:1', limit: 10 });
  eq(scoped.length, 0, 'searchLongTerm 不跨 scope');
  const emptyFallback = await longSearch({ q: '海', key: 'private:1', limit: 10 });
  ok(emptyFallback.length >= 1, 'searchLongTerm 子串回退仍能搜到');

  appendKeyMemory(root, {
    category: 'moved', title: '一次看海', summary: '和主人看海', story: '风很大', scope: 'private:1', time: ['2026-12-04'],
  }, { now });
  appendKeyMemory(root, {
    category: 'moved', title: '一次搬家', summary: '搬家', story: '下雨', scope: 'private:1', time: ['2026-11-20'],
  }, { now });
  const keyHit = await searchCritical(root, { q: '看海', key: 'private:1', limit: 10, now });
  eq(keyHit.length, 1, 'searchCritical 命中 1 条');
  eq(keyHit[0].title, '一次看海', 'searchCritical 标题');
  ok(keyHit[0].categoryLabel === '感动时刻', 'searchCritical 保留 categoryLabel');
  const keyTime = await searchCritical(root, { q: '昨天', key: 'private:1', limit: 10, now });
  eq(keyTime.length, 1, 'searchCritical 支持时间词');
  const keyAlias = await searchCritical(root, { q: '小鲸鱼', key: 'private:1', limit: 10, now });
  eq(keyAlias.length, 0, 'searchCritical 无命中返回空');
  const keyGroup = await searchCritical(root, { q: '看海', key: 'group:1', limit: 10, now });
  eq(keyGroup.length, 0, 'searchCritical 不跨 scope');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// ── 8. 短时 q（复用 searchShortTermRounds） ─────────────────────────────────
{
  const rounds = [
    { id: 'r1', title: '第一次看海', scene: 'QQ私聊', participants: ['主人'], messages: [{ text: '海很蓝' }] },
    { id: 'r2', title: '', scene: 'B站', participants: [], messages: [{ text: '在B站看了《鲸鱼》' }] },
  ];
  eq(searchShortTermRounds(rounds, '').length, 2, '短时空 q 返回全部');
  eq(searchShortTermRounds(rounds, '看海')[0].id, 'r1', '短时按标题搜');
  eq(searchShortTermRounds(rounds, '鲸鱼')[0].id, 'r2', '短时按正文搜');
  eq(searchShortTermRounds(rounds, '主人')[0].id, 'r1', '短时按参与人搜');
  eq(searchShortTermRounds(rounds, '不存在').length, 0, '短时无命中');
}

// ── 9. 10k 条内存排序性能（非门禁计时，仅记录） ─────────────────────────────
{
  const big = Array.from({ length: 10_000 }, (_, i) => ({
    id: `perf-${i}`,
    at: new Date(now - i * 3_600_000).toISOString(),
    title: i % 7 === 0 ? `看海 ${i}` : `普通 ${i}`,
    review: i % 11 === 0 ? '记性不好' : '别的事',
    people: i % 13 === 0 ? ['大肥鱼'] : [],
    place: [], tags: [],
  }));
  const started = performance.now();
  const results = searchEntries(big, '大肥鱼 看视频', { now, limit: 50 });
  const elapsed = performance.now() - started;
  eq(results.length > 0, true, '10k 条能搜到结果');
  ok(elapsed < 100, '10k 条打分排序 <100ms', `${elapsed.toFixed(1)}ms`);
  console.log(`  · 10k 条搜索耗时 ${elapsed.toFixed(1)}ms（${results.length} 条结果）`);
}

if (failures) {
  console.error(`\n✗ test-memory-search 失败 ${failures}/${count} 项`);
  process.exit(1);
}
console.log(`\n✅ test-memory-search 通过（${count} 项断言，10 个固定查询）`);
