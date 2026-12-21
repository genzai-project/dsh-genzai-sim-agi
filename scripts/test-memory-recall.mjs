#!/usr/bin/env node
// @domain main,character
/**
 * test-memory-recall.mjs —— 主动回忆纯逻辑门禁（P62-R8）。
 *
 * 钉住的事：
 *  1. 无命中不出现：空焦点 / 全是停用词 / 只命中正文 都返回空数组，不硬塞；
 *  2. 命中只给 1–3 行指针：日期 + 标题 + id + 一句为什么相关；不含正文/路径/令牌；
 *  3. 预算截断：合计 ≤ budgetChars，放不下就少给，不截断半行；
 *  4. 去重 + 同事件合并（复用 memory-search.mergeSameEvent）：同 id 去重、同标题同日留最新；
 *  5. 向量 mock：只重排词法前 N（默认 20），成功时 mode='vector'；
 *  6. 向量超时 / 报错 / 形状不对 → 自动退词法，mode 仍是 'lexical'，主流程不瘫；
 *  7. 隐私 scope：传 key 时只认 canSeeScope（含 allowedGroups），不绕开；
 *  8. 纯逻辑：不读盘、不联网（源码级检查）。
 *
 * 不读 data/、不联网、不依赖运行中的 DSH。失败信息带 code / error / hint。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planRecall, RECALL_DEFAULTS } from '../src/memory-recall.js';
import { buildMainBootstrapPrompt, buildMainTickPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';
import { appendKeyMemory, appendLongMemory, appendShortMemory } from '../src/memory-write-service.js';
import { writeShortTermTitle } from '../src/memory-v2.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOW = new Date(2026, 11, 10, 12, 0, 0).getTime();

let failures = 0;
let checks = 0;
function ok(cond, { code, error, hint, label }) {
  checks += 1;
  if (cond) {
    console.log(`✅ ${label}`);
    return;
  }
  failures += 1;
  console.error(`❌ ${label}`);
  console.error(`   code: ${code}`);
  console.error(`   error: ${error}`);
  console.error(`   hint: ${hint}`);
}

/** 夹具：只给索引元数据 + 一段“正文”，用来证明正文永远进不了输出。 */
const SENTINEL_BODY = 'SENTINEL_BODY_SHOULD_NEVER_APPEAR';
function entry(id, title, at, extra = {}) {
  return {
    id, title, at, scope: '', people: [], place: [], tags: [],
    review: SENTINEL_BODY, thought: SENTINEL_BODY, ...extra,
  };
}

// ── 1. 无命中不出现 ─────────────────────────────────────────────────────────
{
  const entries = [entry('lt-1', '看海的那天', '2026-11-20')];
  const emptyFocus = planRecall({ focusText: '', entries, now: NOW });
  ok(emptyFocus.lines.length === 0 && emptyFocus.ids.length === 0 && emptyFocus.usedChars === 0,
    {
      label: '空焦点 → 空数组（无命中不出现）',
      code: 'RECALL_EMPTY_FOCUS',
      error: JSON.stringify(emptyFocus),
      hint: 'planRecall 在 focusText 为空时必须直接返回空结果，不能拿全量目录硬塞。',
    });
  const noEntries = planRecall({ focusText: '看海', entries: [], now: NOW });
  ok(noEntries.lines.length === 0,
    {
      label: '没有条目 → 空数组',
      code: 'RECALL_NO_ENTRIES',
      error: JSON.stringify(noEntries),
      hint: 'entries 为空时直接返回空结果。',
    });
  const stopOnly = planRecall({ focusText: '什么 怎么 这个', entries, now: NOW });
  ok(stopOnly.lines.length === 0,
    {
      label: '焦点全是停用词 → 空数组（不靠功能词硬命中）',
      code: 'RECALL_STOP_TOKENS',
      error: JSON.stringify(stopOnly),
      hint: 'memory-search.tokenizeQuery 会剔掉停用 bigram；token 为空就返回空。',
    });
  const unrelated = planRecall({ focusText: '今晚吃什么', entries, now: NOW });
  ok(unrelated.lines.length === 0,
    {
      label: '焦点与条目无关 → 空数组',
      code: 'RECALL_UNRELATED',
      error: JSON.stringify(unrelated),
      hint: 'scoreLongRecall 低于 minScore 的条目不能出现。',
    });
  // 只命中正文（review/thought）：主动回忆只看索引元数据。
  const bodyOnly = planRecall({
    focusText: '看海',
    entries: [entry('lt-body', '完全无关的标题', '2026-11-20', { review: '其实去看了海', thought: '海很蓝' })],
    now: NOW,
  });
  ok(bodyOnly.lines.length === 0,
    {
      label: '只命中正文不命中索引 → 空数组（不读正文）',
      code: 'RECALL_BODY_ONLY',
      error: JSON.stringify(bodyOnly),
      hint: '打分只看 title/people/place/tags；review/thought 不参与。',
    });
}

// ── 2. 命中 1–3 条、排序、只给指针 ─────────────────────────────────────────
{
  const entries = [
    entry('lt-1', '看海的那天', '2026-11-20', { people: ['主人'] }),
    entry('lt-2', '看海计划', '2026-11-22'),
    entry('lt-3', '看海约定', '2026-11-21'),
    entry('lt-4', '看海照片', '2026-11-19'),
  ];
  const out = planRecall({ focusText: '看海', entries, now: NOW });
  ok(out.mode === 'lexical',
    {
      label: '默认词法、默认不启用向量',
      code: 'RECALL_DEFAULT_MODE',
      error: `mode=${out.mode}`,
      hint: '不传 embedding 时 mode 必须是 lexical（向量默认关）。',
    });
  ok(out.lines.length === 3 && out.ids.length === 3,
    {
      label: `命中 4 条只给 3 条（实际 ${out.lines.length}）`,
      code: 'RECALL_MAX_ITEMS',
      error: JSON.stringify(out.ids),
      hint: 'maxItems 默认 3；多出来的相关旧事只留在目录里。',
    });
  ok(JSON.stringify(out.ids) === JSON.stringify(['lt-2', 'lt-3', 'lt-1']),
    {
      label: '同分按时间倒序（最新在前）',
      code: 'RECALL_ORDER',
      error: JSON.stringify(out.ids),
      hint: '排序 = 分数降序 → 时间倒序 → id；同分不能乱。',
    });
  ok(out.lines.every((line) => line.startsWith('- ') && line.includes('｜id=') && line.includes('因为你提到')),
    {
      label: '每行 = 日期 + 标题 + id + 一句为什么相关',
      code: 'RECALL_LINE_SHAPE',
      error: out.lines.join(' / '),
      hint: '行格式固定为「- 日期｜标题｜id=…｜因为你提到「…」」。',
    });
  ok(!out.lines.join('').includes(SENTINEL_BODY),
    {
      label: '不注入正文（review/thought 不出现）',
      code: 'RECALL_BODY_LEAK',
      error: '输出里出现正文哨兵',
      hint: 'indexEntryOf 只复制元数据；line 里不能拼 review/thought。',
    });
  ok(out.ids.every((id) => entries.some((item) => item.id === id)),
    {
      label: '指针 id 都来自真实条目',
      code: 'RECALL_FAKE_ID',
      error: JSON.stringify(out.ids),
      hint: 'id 必须原样来自 entries，不能编。',
    });
  ok(out.usedChars === out.lines.join('\n').length && out.usedChars <= RECALL_DEFAULTS.budgetChars,
    {
      label: 'usedChars 与行文本一致且不超默认预算',
      code: 'RECALL_USED_CHARS',
      error: `usedChars=${out.usedChars} lines=${out.lines.join('\n').length}`,
      hint: 'usedChars 只算行文本（不含行间换行以外的额外开销），预算默认 300。',
    });
}

// ── 3. minScore 门槛 ────────────────────────────────────────────────────────
{
  const entries = [entry('lt-tag', '只是标签命中', '2026-11-20', { tags: ['看海'] })];
  const strict = planRecall({ focusText: '看海', entries, now: NOW });
  ok(strict.lines.length === 0,
    {
      label: '只命中标签 = 3 分，低于默认 minScore 4 → 不出现',
      code: 'RECALL_MIN_SCORE_DEFAULT',
      error: JSON.stringify(strict),
      hint: '默认门槛 4（人物 4 / 标题 6）；只命中标签（3）算弱相关。',
    });
  const loose = planRecall({ focusText: '看海', entries, minScore: 3, now: NOW });
  ok(loose.lines.length === 1 && loose.ids[0] === 'lt-tag',
    {
      label: '把 minScore 调到 3 后标签命中可出现',
      code: 'RECALL_MIN_SCORE_OVERRIDE',
      error: JSON.stringify(loose),
      hint: 'minScore 是参数，调用方可按配置调低/调高。',
    });
  const people = planRecall({
    focusText: '主人',
    entries: [entry('lt-people', '某天的事', '2026-11-20', { people: ['主人'] })],
    now: NOW,
  });
  ok(people.lines.length === 1,
    {
      label: '人物命中（4 分）够默认门槛',
      code: 'RECALL_PEOPLE_SCORE',
      error: JSON.stringify(people),
      hint: 'scoreLongRecall 的人物权重是 4；默认门槛 4 应能命中。',
    });
}

// ── 4. 预算截断：放不下就少给 ──────────────────────────────────────────────
{
  const entries = [
    entry('lt-a', '一个很长很长很长的旧事标题甲', '2026-11-22'),
    entry('lt-b', '一个很长很长很长的旧事标题乙', '2026-11-21'),
    entry('lt-c', '一个很长很长很长的旧事标题丙', '2026-11-20'),
  ];
  const tight = planRecall({ focusText: '旧事', entries, budgetChars: 40, maxItems: 3, now: NOW });
  ok(tight.lines.length < 3 && tight.usedChars <= 40,
    {
      label: `预算 40 字 → 少给（${tight.lines.length} 行 / ${tight.usedChars} 字）`,
      code: 'RECALL_BUDGET_TRUNCATE',
      error: JSON.stringify(tight),
      hint: '预算内放不下就停，不截断半行、不超预算。',
    });
  const wide = planRecall({ focusText: '旧事', entries, budgetChars: 300, now: NOW });
  ok(wide.lines.length === 3,
    {
      label: '预算充足时三条都能给',
      code: 'RECALL_BUDGET_WIDE',
      error: JSON.stringify(wide.ids),
      hint: '300 字预算下 3 条短指针应放得下。',
    });
  const oneChar = planRecall({ focusText: '旧事', entries, budgetChars: 1, now: NOW });
  ok(oneChar.lines.length === 0 && oneChar.usedChars === 0,
    {
      label: '预算 1 字 → 宁可不提',
      code: 'RECALL_BUDGET_TINY',
      error: JSON.stringify(oneChar),
      hint: '一行都放不下就返回空数组，不硬塞。',
    });
}

// ── 5. 去重 + 同事件合并 ────────────────────────────────────────────────────
{
  const e = entry('lt-dup', '看海的那天', '2026-11-20');
  const dup = planRecall({ focusText: '看海', entries: [e, { ...e, review: '副本' }], now: NOW });
  ok(dup.lines.length === 1 && dup.ids[0] === 'lt-dup',
    {
      label: '同 id 重复条目去重成一条',
      code: 'RECALL_DEDUPE_ID',
      error: JSON.stringify(dup.ids),
      hint: 'dedupeEntries 按 id 去重（长时/关键索引合并时可能重复）。',
    });
  const merged = planRecall({
    focusText: '看海',
    entries: [
      entry('lt-old', '看海的那天', '2026-11-20T09:00:00'),
      entry('lt-new', '看海的那天', '2026-11-20T18:00:00'),
    ],
    now: NOW,
  });
  ok(merged.lines.length === 1 && merged.ids[0] === 'lt-new',
    {
      label: '同标题同日合并，只留最新一条',
      code: 'RECALL_MERGE_SAME_EVENT',
      error: JSON.stringify(merged.ids),
      hint: '复用 memory-search.mergeSameEvent；同事件不能给两行。',
    });
  ok(!merged.lines.join('').includes('id=lt-old'),
    {
      label: '被合并的旧 id 不出现（避免重复指针）',
      code: 'RECALL_MERGE_OLD_HIDDEN',
      error: merged.lines.join(' / '),
      hint: '只留保留条的 id；similarCount 不展示。',
    });
}

// ── 6. 向量 mock：精排 + 只重排前 N ─────────────────────────────────────────
{
  const entries = [
    entry('lt-newer', '看海计划A', '2026-11-22'),
    entry('lt-older', '看海计划B', '2026-11-20'),
  ];
  const focus = '看海';
  const embedding = {
    timeoutMs: 100,
    embed(texts) {
      return texts.map((text) => (text === focus || text.includes('计划B') ? [1, 0] : [0, 1]));
    },
  };
  const vector = await planRecall({ focusText: focus, entries, embedding, now: NOW });
  ok(vector.mode === 'vector',
    {
      label: '传 embedding 且成功 → mode=vector',
      code: 'RECALL_VECTOR_MODE',
      error: `mode=${vector.mode}`,
      hint: '向量精排成功后 mode 必须是 vector。',
    });
  ok(vector.ids[0] === 'lt-older',
    {
      label: '向量精排改了顺序（B 排到 A 前）',
      code: 'RECALL_VECTOR_RERANK',
      error: JSON.stringify(vector.ids),
      hint: '余弦相似度高者在前；同分才回到词法/时间顺序。',
    });
  const seen = { texts: 0 };
  const topN = await planRecall({
    focusText: focus,
    entries: Array.from({ length: 25 }, (_, i) => entry(`lt-${i}`, `看海计划${i}`, '2026-11-20')),
    embedding: { embed: (texts) => { seen.texts = texts.length; return texts.map(() => [1, 0]); } },
    now: NOW,
  });
  ok(seen.texts === 1 + 20,
    {
      label: `只对词法前 20 条算向量（实际 ${seen.texts - 1} 条）`,
      code: 'RECALL_VECTOR_TOP_N',
      error: `embed 收到 ${seen.texts} 段文本（焦点 + N）`,
      hint: '向量精排只重排词法前 N（默认 20），不是全量。',
    });
  ok(topN.mode === 'vector' && topN.ids.length === 3,
    {
      label: '向量精排后仍只给 3 条指针',
      code: 'RECALL_VECTOR_MAX_ITEMS',
      error: JSON.stringify(topN),
      hint: 'maxItems 在精排后仍然生效。',
    });
}

// ── 7. 向量超时 / 报错 / 形状不对 → 退词法 ─────────────────────────────────
{
  const entries = [entry('lt-1', '看海的那天', '2026-11-20')];
  const started = Date.now();
  const timedOut = await planRecall({
    focusText: '看海', entries, now: NOW,
    embedding: { timeoutMs: 30, embed: () => new Promise(() => {}) },
  });
  ok(timedOut.mode === 'lexical' && timedOut.lines.length === 1 && Date.now() - started < 2000,
    {
      label: '向量超时 → 退词法，主流程不卡死',
      code: 'RECALL_VECTOR_TIMEOUT',
      error: `mode=${timedOut.mode} elapsed=${Date.now() - started}ms`,
      hint: 'withTimeout 到点 reject，planRecall 捕获后返回词法结果。',
    });
  const errored = await planRecall({
    focusText: '看海', entries, now: NOW,
    embedding: { timeoutMs: 50, embed: () => { throw new Error('no provider'); } },
  });
  ok(errored.mode === 'lexical' && errored.lines.length === 1,
    {
      label: '向量报错（同步 throw）→ 退词法',
      code: 'RECALL_VECTOR_THROW',
      error: JSON.stringify(errored),
      hint: 'embed 抛错必须被捕获，不能把主循环带崩。',
    });
  const rejected = await planRecall({
    focusText: '看海', entries, now: NOW,
    embedding: { timeoutMs: 50, embed: () => Promise.reject(new Error('rejected')) },
  });
  ok(rejected.mode === 'lexical' && rejected.lines.length === 1,
    {
      label: '向量报错（Promise reject）→ 退词法',
      code: 'RECALL_VECTOR_REJECT',
      error: JSON.stringify(rejected),
      hint: 'reject 也要退词法。',
    });
  const badShape = await planRecall({
    focusText: '看海', entries, now: NOW,
    embedding: { embed: () => 'not-vectors' },
  });
  ok(badShape.mode === 'lexical' && badShape.lines.length === 1,
    {
      label: '向量形状不对 → 退词法',
      code: 'RECALL_VECTOR_SHAPE',
      error: JSON.stringify(badShape),
      hint: '返回不是数组 / 长度不符 / 不是数值数组时按不可用处理。',
    });
  const syncResult = planRecall({ focusText: '看海', entries, now: NOW });
  ok(typeof syncResult.then !== 'function',
    {
      label: '不传 embedding 时同步返回（主循环可直接用）',
      code: 'RECALL_SYNC_RETURN',
      error: '不传 embedding 却返回了 Promise',
      hint: '只有传 embedding 才返回 Promise；默认词法必须同步，否则主循环构建器要改成 async。',
    });
}

// ── 8. 隐私 scope（canSeeScope / allowedGroups） ────────────────────────────
{
  const entries = [
    entry('lt-mine', '看海的那天', '2026-11-20', { scope: 'private:1' }),
    entry('lt-peer', '看海的别人的事', '2026-11-21', { scope: 'private:2' }),
    entry('lt-shared', '看海的公开活动', '2026-11-22', { scope: 'shared' }),
    entry('lt-group2', '看海的群事', '2026-11-23', { scope: 'group:2' }),
    entry('lt-open', '看海的没标范围', '2026-11-24', { scope: '' }),
  ];
  const mine = planRecall({ focusText: '看海', entries, key: 'private:1', now: NOW });
  ok(JSON.stringify(mine.ids) === JSON.stringify(['lt-mine']),
    {
      label: '私聊 key 只看到自己的（别人私聊/群/shared 过滤）',
      code: 'RECALL_SCOPE_PRIVATE',
      error: JSON.stringify(mine.ids),
      hint: '传 key 时必须走 canSeeScope；私聊只能看同 key。',
    });
  const main = planRecall({ focusText: '看海', entries, key: '', now: NOW });
  ok(main.ids.length > mine.ids.length,
    {
      label: '主循环空 key 可见全部范围（不是绕过 scope，而是全权读）',
      code: 'RECALL_SCOPE_MAIN',
      error: JSON.stringify(main.ids),
      hint: 'canSeeScope("", …) 对主循环/工作是全权；这是既有规则。',
    });
  const groupAllowed = planRecall({
    focusText: '看海', entries, key: 'group:2', allowedGroups: ['2'], now: NOW,
  });
  ok(groupAllowed.ids.includes('lt-group2'),
    {
      label: '群聊 key + allowedGroups 可见本群记忆',
      code: 'RECALL_SCOPE_ALLOWED_GROUPS',
      error: JSON.stringify(groupAllowed.ids),
      hint: 'allowedGroups 按 canSeeScope 的现有规则传给 scope 过滤。',
    });
  const groupDenied = planRecall({ focusText: '看海', entries, key: 'group:1', now: NOW });
  ok(!groupDenied.ids.includes('lt-group2'),
    {
      label: '不在 allowedGroups 的群过滤掉',
      code: 'RECALL_SCOPE_GROUP_DENY',
      error: JSON.stringify(groupDenied.ids),
      hint: '群聊默认只看本群；跨群必须显式 allowedGroups。',
    });
  const sharedHidden = planRecall({ focusText: '看海', entries, key: 'private:1', now: NOW });
  ok(!sharedHidden.ids.includes('lt-shared') && !sharedHidden.ids.includes('lt-open'),
    {
      label: 'shared / 空 scope 不给普通私聊',
      code: 'RECALL_SCOPE_SHARED',
      error: JSON.stringify(sharedHidden.ids),
      hint: 'canSeeScope 的既有口径：shared/空 scope 只给主循环/工作。',
    });
}

// ── 9. 不注入路径 / 令牌 ────────────────────────────────────────────────────
{
  const entries = [entry('lt-path', '看海 C:\\Users\\alice\\secret-file.txt', '2026-11-20', {
    review: 'token=sk-should-not-leak',
    tags: ['海'],
  })];
  const out = planRecall({ focusText: '看海', entries, now: NOW });
  const text = out.lines.join('\n');
  ok(!text.includes('C:\\Users') && !text.includes('sk-should-not-leak'),
    {
      label: '标题里的本机路径 / 令牌被打码，不注入',
      code: 'RECALL_LEAK_PATH_TOKEN',
      error: text,
      hint: 'cleanMeta 走 redact：Windows 路径 → …，token/secret/password → ***。',
    });
  ok(text.includes('看海') && text.includes('id=lt-path'),
    {
      label: '打码后仍可读（标题/ id 保留）',
      code: 'RECALL_REDACT_KEEP_TITLE',
      error: text,
      hint: '只替换敏感段，标题主体和 id 要保留。',
    });
  const missingId = planRecall({ focusText: '看海', entries: [{ title: '看海的那天', at: '2026-11-20' }], now: NOW });
  ok(missingId.lines.length === 0,
    {
      label: '没有可读 id 的条目跳过（指针必须能查）',
      code: 'RECALL_MISSING_ID',
      error: JSON.stringify(missingId),
      hint: 'id 是 home_memory_deep 的钥匙；没有合法 id 就不提。',
    });
}

// ── 10. 纯逻辑 + 常量 ──────────────────────────────────────────────────────
{
  ok(RECALL_DEFAULTS.budgetChars === 300 && RECALL_DEFAULTS.maxItems === 3
    && RECALL_DEFAULTS.minScore === 4 && RECALL_DEFAULTS.vectorTopN === 20
    && RECALL_DEFAULTS.vectorTimeoutMs === 800,
  {
    label: '默认值：300 字 / 3 条 / 门槛 4 / 向量前 20 / 超时 800ms',
    code: 'RECALL_DEFAULTS_DRIFT',
    error: JSON.stringify(RECALL_DEFAULTS),
    hint: '默认值是配置与门禁的共同口径，改之前先确认计划。',
  });
  const source = fs.readFileSync(path.join(HERE, '..', 'src', 'memory-recall.js'), 'utf8');
  ok(!/from 'node:fs'|require\('fs'\)|readFileSync|writeFileSync/.test(source),
    {
      label: '纯逻辑：不读盘 / 不写盘',
      code: 'RECALL_NOT_PURE_FS',
      error: 'memory-recall.js 里出现文件读写',
      hint: '索引由调用方传入；本模块只做打分/排序。',
    });
  ok(!/fetch\(|node:http|node:https/.test(source),
    {
      label: '纯逻辑：不联网（向量由调用方注入）',
      code: 'RECALL_NOT_PURE_NET',
      error: 'memory-recall.js 里出现网络请求',
      hint: 'embedding 是注入的 provider；本模块不直接发请求。',
    });
}

// ── 11. 主循环接线（R9）：只在有由头且命中时出现，整块 ≤300 字 ───────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-recall-wire-'));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-recall-empty-'));
  try {
    const long = appendLongMemory(dir, {
      title: '看海的那天', review: 'SENTINEL_LONG_BODY', thought: 'SENTINEL_LONG_THOUGHT',
      // P74-R3：主循环提示词默认只注入内围（inner:inner-life）；普通会话 scope 的条目只按需/经批准可达。
      scope: 'inner:inner-life', people: ['主人'], at: new Date(NOW - 86400000).toISOString(),
    }, { now: NOW });
    const key = appendKeyMemory(dir, {
      category: 'moved', title: '一次搬家看海', summary: 'SENTINEL_KEY_SUMMARY',
      scope: 'inner:inner-life', time: [new Date(NOW - 2 * 86400000).toISOString().slice(0, 10)],
    }, { now: NOW });
    const short = appendShortMemory(dir, {
      // P74-R3：主循环默认最近记忆只含内围；用控制台（内围）短时作为 bootstrap 的由头。
      key: 'console', kind: 'console', text: '最近聊到看海', at: new Date(NOW - 3600000).toISOString(),
    }, { now: NOW });
    writeShortTermTitle(dir, short.entry.id, '看海的下午', { by: 'model' });
    const config = { kernel: { spinePrompt: true, spinePlatforms: ['main'] }, ownerQQ: '1' };
    const base = {
      characterName: '小鲸鱼', owner: '主人', characterDir: dir, token: 'fixture-token', config, now: NOW,
    };
    const tick = buildMainTickPrompt({
      ...base, reason: 'tick', detail: '想聊聊看海', commands: [],
      recentLimitChars: 300, recentMaxRounds: 6, maxChars: 1200,
    });
    ok(tick.includes('【相关旧事】'),
      {
        label: 'R9：tick 有由头 + 命中 → 出现【相关旧事】',
        code: 'RECALL_WIRE_TICK_HIT',
        error: 'tick prompt 里没有【相关旧事】',
        hint: 'memoryDigestFor 要在 focusText 命中时把指针块追加到 memory-digest 末尾。',
      });
    ok(tick.includes(`id=${long.entry.id}`) && tick.includes(`id=${key.entry.id}`),
      {
        label: 'R9：长时/关键指针 id 都是真实 id',
        code: 'RECALL_WIRE_TICK_IDS',
        error: `long=${long.entry.id} key=${key.entry.id}`,
        hint: '指针 id 必须来自 readLongTermIndex/readCriticalIndex。',
      });
    const start = tick.indexOf('【相关旧事】');
    const end = tick.indexOf('\n\n', start);
    const block = tick.slice(start, end < 0 ? tick.length : end);
    ok(block.length <= 300,
      {
        label: `R9：整块 ≤300 字（实际 ${block.length}）`,
        code: 'RECALL_WIRE_BUDGET',
        error: block.slice(0, 120),
        hint: '标题 + 尾注 + 1–3 行都要算进预算。',
      });
    const pointerLines = block.split('\n').filter((line) => line.startsWith('- '));
    ok(pointerLines.length >= 1 && pointerLines.length <= 3,
      {
        label: `R9：只给 1–3 行指针（${pointerLines.length} 行）`,
        code: 'RECALL_WIRE_LINES',
        error: block,
        hint: 'maxItems 默认 3。',
      });
    ok(block.includes('home_memory_deep(layer="long" 或 "key", id=…'),
      {
        label: 'R9：尾注指向 home_memory_deep（不注入正文）',
        code: 'RECALL_WIRE_TAIL',
        error: block,
        hint: '尾注固定：要全文用 home_memory_deep(layer="long" 或 "key", id=…)。',
      });
    // P62-R9-fix2：home_memory_deep 的 layer 枚举是 short/long/key，`long|key` 不是合法值；
    // long/key 用 id（roundId 只给 short）。tail 不能教她传非法 layer。
    ok(!block.includes('long|key') && block.includes('layer="long"') && block.includes('或 "key"')
      && block.includes('id=…') && !block.includes('roundId'),
    {
      label: 'R9：tail 的 layer 写法合法（long 或 key，不用 long|key/roundId）',
      code: 'RECALL_WIRE_TAIL_LAYER',
      error: block,
      hint: 'home_memory_deep 只认 layer="short"|"long"|"key"；long/key 用 id，roundId 只给 short。',
    });
    ok(!block.includes('SENTINEL_LONG_BODY') && !block.includes('SENTINEL_LONG_THOUGHT')
      && !block.includes('SENTINEL_KEY_SUMMARY'),
    {
      label: 'R9：不注入长时/关键正文',
      code: 'RECALL_WIRE_BODY_LEAK',
      error: block,
      hint: 'memoryDigestFor 只传索引元数据；正文永远不进提示词。',
    });
    const boot = buildMainBootstrapPrompt({ ...base, characterId: 'char-fixture' });
    ok(boot.includes('【相关旧事】'),
      {
        label: 'R9：bootstrap 有最近记忆 → 也能想起旧事',
        code: 'RECALL_WIRE_BOOT_HIT',
        error: 'bootstrap prompt 里没有【相关旧事】',
        hint: 'bootstrap 的 focusText 来自最近记忆行（没有就不出现）。',
      });
    ok(!boot.includes('SENTINEL_LONG_BODY') && !boot.includes('SENTINEL_KEY_SUMMARY'),
      {
        label: 'R9：bootstrap 同样不注入正文',
        code: 'RECALL_WIRE_BOOT_LEAK',
        error: 'bootstrap 出现正文哨兵',
        hint: 'bootstrap 与 tick 共用同一个指针块函数。',
      });
    const emptyTick = buildMainTickPrompt({
      ...base, characterDir: emptyDir, reason: 'tick', detail: '完全无关的事情', commands: [],
      recentLimitChars: 300, recentMaxRounds: 6, maxChars: 1200,
    });
    const emptyBoot = buildMainBootstrapPrompt({
      ...base, characterDir: emptyDir, characterId: 'char-empty',
    });
    ok(!emptyTick.includes('【相关旧事】') && !emptyBoot.includes('【相关旧事】'),
      {
        label: 'R9：无记忆/无命中 → 不出现（不硬塞）',
        code: 'RECALL_WIRE_EMPTY',
        error: `tick=${emptyTick.includes('【相关旧事】')} boot=${emptyBoot.includes('【相关旧事】')}`,
        hint: '无命中时 memoryDigestFor 只返回原来的记忆入口，不追加空块。',
      });
    const off = { ...config, characterHome: { memory: { recall: { enabled: false } } } };
    const offTick = buildMainTickPrompt({
      ...base, config: off, reason: 'tick', detail: '想聊聊看海', commands: [],
      recentLimitChars: 300, recentMaxRounds: 6, maxChars: 1200,
    });
    ok(!offTick.includes('【相关旧事】'),
      {
        label: 'R9：recall.enabled=false 时完全不出现',
        code: 'RECALL_WIRE_DISABLED',
        error: '关掉开关仍有【相关旧事】',
        hint: 'memory.recall.enabled 默认开；显式 false 必须彻底关闭。',
      });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
}

if (failures) {
  console.error(`\n❌ test-memory-recall 失败 ${failures}/${checks} 项（code/error/hint 见上）`);
  process.exit(1);
}
console.log(`\n✅ test-memory-recall 通过（${checks} 项；词法默认 / 向量可选 / 失败退词法）`);
