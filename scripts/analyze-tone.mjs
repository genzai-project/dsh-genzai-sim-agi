#!/usr/bin/env node
/**
 * @file scripts/analyze-tone.mjs
 * @role P52-R12 非门禁语气体检：扫 `memory-v2/console-log.jsonl` + `short-term.jsonl` 的 self 文本，
 *       统计八股短语的“百句出现次数”、top 词、按日分布，写项目外 `_work/P52/tone/<label>.md`。
 * @exports TONE_PHRASES, TONE_EN_STOP, TONE_CN_STOP, splitSentences, countOccurrences,
 *          parseJsonLines, readJsonLines, normalizeToneText, extractSelfTexts,
 *          countPhrases, topWords, groupByDay, analyzeTone, renderToneReport,
 *          resolveToneSources, runAnalyzeTone
 * @depends node:fs, node:os, node:path, node:url, ../src/data-home.js
 * @note 只统计她自己的文本（console 的 assistant / short-term 的 isSelf），不统计主人/群友/入站消息。
 *       不调用模型、不改写任何原文；报告只写聚合数字与词频，不贴整句。默认写 `_work`（项目外）。
 * @ai 改这里前：① 仍然不写 data/；② 不把私信整句写进报告；③ 短语表可配但默认口径要稳定；
 *     ④ 百句 = 出现次数 ÷ 句子数 × 100；句子按。！？!?…和换行切。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataHome } from '../src/data-home.js';

const PROGRAM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT_DIR = path.resolve(PROGRAM_ROOT, '..', '_work', 'P52', 'tone');

/** 默认八股短语（可 --phrases 覆盖）；最长匹配不互相抵扣，各自计数。 */
export const TONE_PHRASES = Object.freeze([
  '这个我记下了',
  '稳稳接住',
  '收到',
  '我来看',
  '好呀',
  '嗯嗯',
  '我在呢',
  '别急',
  '抱抱',
  '听你的',
  '我懂',
  '你说得对',
  '马上来',
  '辛苦啦',
]);
export const TONE_CN_STOP = Object.freeze([
  '这个', '那个', '就是', '什么', '没有', '一个', '我们', '你们', '他们', '自己',
  '现在', '今天', '可以', '不是', '还是', '已经', '因为', '所以', '但是', '然后',
  '如果', '时候', '一下', '这样', '那样', '觉得', '知道', '真的', '有点', '东西',
  '事情', '地方', '其实', '应该', '怎么', '这么', '那么', '只是', '看到', '感觉',
  '一条', '一句', '我这', '这边', '是我', '我不', '那边', '的是', '那条', '我一',
  '一次', '出来', '这条', '第一', '了一', '我自', '我的', '你这', '不是', '你那边',
]);
export const TONE_EN_STOP = Object.freeze(['the', 'and', 'you', 'for', 'are', 'was', 'that', 'this', 'with', 'but', 'have', 'not', 'nope', 'ok', 'okay']);

function pad2(value) {
  return String(value).padStart(2, '0');
}

function localDate(at) {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function localStamp(now) {
  const d = new Date(Number(now) || Date.now());
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function round1(value) {
  return Math.round((Number(value) || 0) * 10) / 10;
}

/** 统一换行/去首尾空白；空文本返回 ''。 */
export function normalizeToneText(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

/** 句子按句末标点和换行切；保留逗号，短语能留在同一句里。 */
export function splitSentences(text) {
  return normalizeToneText(text)
    .split(/[。！？!?…]+|\n+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function countOccurrences(text, phrase) {
  const needle = String(phrase ?? '');
  if (!needle) return 0;
  return String(text ?? '').split(needle).length - 1;
}

/** 容忍坏行：坏 JSON 跳过，不抛。 */
export function parseJsonLines(text) {
  const rows = [];
  let bad = 0;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === 'object' && !Array.isArray(value)) rows.push(value);
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  return { rows, bad };
}

export function readJsonLines(file) {
  try { return parseJsonLines(fs.readFileSync(file, 'utf8')); } catch { return { rows: [], bad: 0, missing: true }; }
}

/**
 * 只取“她自己说的”文本：
 * - console-log：role === 'assistant'（主人/系统的不算）；
 * - short-term：isSelf === true 或 source === 'self'。
 */
export function extractSelfTexts({ consoleRows = [], shortRows = [] } = {}) {
  const out = [];
  for (const row of Array.isArray(consoleRows) ? consoleRows : []) {
    if (String(row?.role ?? '') !== 'assistant') continue;
    const text = normalizeToneText(row?.text);
    if (!text) continue;
    out.push({ id: String(row?.id ?? ''), at: String(row?.at ?? ''), source: 'console', text });
  }
  for (const row of Array.isArray(shortRows) ? shortRows : []) {
    const self = row?.isSelf === true || String(row?.source ?? '') === 'self';
    if (!self) continue;
    const text = normalizeToneText(row?.text);
    if (!text) continue;
    out.push({ id: String(row?.id ?? ''), at: String(row?.at ?? ''), source: 'short', text });
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/** 八股统计：出现次数 / 命中句数 / 句数 / 每百句（出现次数与命中句各一份）。 */
export function countPhrases(texts, phrases = TONE_PHRASES) {
  const list = Array.isArray(phrases) ? phrases.map((item) => String(item ?? '').trim()).filter(Boolean) : [];
  const sentenceList = (Array.isArray(texts) ? texts : []).flatMap((item) => splitSentences(item?.text));
  const sentences = sentenceList.length;
  const rows = [];
  let totalHits = 0;
  for (const phrase of list) {
    let count = 0;
    let hitSentences = 0;
    for (const sentence of sentenceList) {
      const hits = countOccurrences(sentence, phrase);
      if (hits > 0) {
        count += hits;
        hitSentences += 1;
      }
    }
    totalHits += count;
    rows.push({
      phrase,
      count,
      hitSentences,
      per100: sentences ? round1((count * 100) / sentences) : 0,
      hitPer100: sentences ? round1((hitSentences * 100) / sentences) : 0,
    });
  }
  const anyHitSentences = sentenceList.filter((sentence) => list.some((phrase) => sentence.includes(phrase))).length;
  return {
    sentences,
    hits: totalHits,
    hitSentences: anyHitSentences,
    per100: sentences ? round1((totalHits * 100) / sentences) : 0,
    hitPer100: sentences ? round1((anyHitSentences * 100) / sentences) : 0,
    rows,
  };
}

/** top 词：中文 bigram + 英文/数字整词；只输出词和次数，不贴原句。 */
export function topWords(texts, { limit = 20 } = {}) {
  const counts = new Map();
  const bump = (word) => {
    if (!word) return;
    counts.set(word, (counts.get(word) || 0) + 1);
  };
  const cnStop = new Set(TONE_CN_STOP);
  const enStop = new Set(TONE_EN_STOP);
  for (const item of Array.isArray(texts) ? texts : []) {
    const text = String(item?.text ?? '');
    for (const match of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
      const run = match[0];
      for (let i = 0; i + 1 < run.length; i += 1) {
        const bigram = run.slice(i, i + 2);
        if (cnStop.has(bigram)) continue;
        bump(bigram);
      }
    }
    for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,}/g)) {
      const word = match[0].toLowerCase();
      if (enStop.has(word) || word.length < 2) continue;
      bump(word);
    }
  }
  return [...counts.entries()]
    .map(([word, count]) => ({ word, count }))
    .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word))
    .slice(0, Math.max(1, Math.round(Number(limit) || 20)));
}

/** 按本地日聚合：消息/句子/命中句/每百句。 */
export function groupByDay(texts, phrases = TONE_PHRASES) {
  const buckets = new Map();
  for (const item of Array.isArray(texts) ? texts : []) {
    const day = localDate(item?.at);
    if (!day) continue;
    if (!buckets.has(day)) buckets.set(day, []);
    buckets.get(day).push(item);
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, items]) => {
      const stats = countPhrases(items, phrases);
      return {
        day,
        messages: items.length,
        sentences: stats.sentences,
        hits: stats.hits,
        hitSentences: stats.hitSentences,
        hitPer100: stats.hitPer100,
      };
    });
}

/** 纯计算：输入行/短语，输出可直接渲染的报告对象。 */
export function analyzeTone({
  consoleRows = [], shortRows = [], phrases = TONE_PHRASES, topLimit = 20,
  label = 'after', now = Date.now(), character = '', characterId = '', dataHome = '',
} = {}) {
  const phraseList = Array.isArray(phrases) && phrases.length ? phrases : TONE_PHRASES;
  const texts = extractSelfTexts({ consoleRows, shortRows });
  const phraseStats = countPhrases(texts, phraseList);
  const days = groupByDay(texts, phraseList);
  return {
    label: String(label || 'after'),
    generatedAt: localStamp(now),
    generatedAtIso: new Date(Number(now) || Date.now()).toISOString(),
    character: String(character || ''),
    characterId: String(characterId || ''),
    dataHome: String(dataHome || ''),
    counts: {
      consoleRows: Array.isArray(consoleRows) ? consoleRows.length : 0,
      shortRows: Array.isArray(shortRows) ? shortRows.length : 0,
      selfMessages: texts.length,
      days: days.length,
    },
    sentences: phraseStats.sentences,
    phrases: phraseStats.rows,
    hits: phraseStats.hits,
    hitSentences: phraseStats.hitSentences,
    per100: phraseStats.per100,
    hitPer100: phraseStats.hitPer100,
    topWords: topWords(texts, { limit: topLimit }),
    days,
  };
}

/** 渲染 Markdown；只写聚合数字/词频，不贴原句。 */
export function renderToneReport(report) {
  const r = report && typeof report === 'object' ? report : {};
  const label = String(r.label || 'after');
  const lines = [
    `# 语气体检 · ${label}`,
    '',
    `- 生成：${r.generatedAt || ''}（本地）`,
    `- 角色：${r.character || r.characterId || '（未指定）'}${r.characterId && r.character ? `（${r.characterId}）` : ''}`,
    `- 数据：console-log ${r.counts?.consoleRows ?? 0} 条 + short-term ${r.counts?.shortRows ?? 0} 条 → 她的 self 文本 ${r.counts?.selfMessages ?? 0} 条 / ${r.counts?.days ?? 0} 天`,
    '- 口径：非门禁；只统计她自己的文本（console assistant / short-term isSelf）；不调用模型、不改写原文；报告不贴整句。',
    '',
    '## 1. 总览',
    '',
    `- self 句子：**${r.sentences ?? 0}** 句`,
    `- 八股出现：**${r.hits ?? 0}** 次（每百句 **${r.per100 ?? 0}** 次）`,
    `- 命中句：**${r.hitSentences ?? 0}** 句（每百句 **${r.hitPer100 ?? 0}** 句）`,
    '',
    '## 2. 短语表（按出现次数）',
    '',
    '| 短语 | 出现次数 | 命中句 | 每百句次数 |',
    '| --- | --- | --- | --- |',
  ];
  const rows = Array.isArray(r.phrases) ? r.phrases.slice().sort((a, b) => b.count - a.count) : [];
  if (!rows.length || rows.every((item) => !item.count)) {
    lines.push('| （无命中） | 0 | 0 | 0 |');
  } else {
    for (const item of rows) {
      if (!item.count) continue;
      lines.push(`| ${item.phrase} | ${item.count} | ${item.hitSentences} | ${item.per100} |`);
    }
  }
  lines.push('', '## 3. top 词（中文 bigram / 英文词）', '', '| 词 | 次数 |', '| --- | --- |');
  const words = Array.isArray(r.topWords) ? r.topWords : [];
  if (!words.length) lines.push('| （无） | 0 |');
  else for (const item of words) lines.push(`| ${item.word} | ${item.count} |`);
  lines.push('', '## 4. 按日', '', '| 日期 | 消息 | 句子 | 命中句 | 每百句 |', '| --- | --- | --- | --- | --- |');
  const days = Array.isArray(r.days) ? r.days : [];
  if (!days.length) lines.push('| （无） | 0 | 0 | 0 | 0 |');
  else for (const item of days) lines.push(`| ${item.day} | ${item.messages} | ${item.sentences} | ${item.hitSentences} | ${item.hitPer100} |`);
  lines.push(
    '',
    '## 5. 复跑',
    '',
    '```powershell',
    'node scripts/analyze-tone.mjs --label after',
    'node scripts/analyze-tone.mjs --label baseline',
    '```',
    '',
    `> 默认输出 \`_work/P52/tone/<label>.md\`（项目外）；可用 \`--out\` 指定。提示词生效后用 \`--label after\` 复跑对比。`,
    '',
  );
  return lines.join('\n');
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function listCharacterDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isDirectory() && !item.name.startsWith('.'))
      .map((item) => item.name);
  } catch {
    return [];
  }
}

/** 解析数据根/角色目录（只读）。显式给了数据根/角色就按它，否则走 data-home 解析。 */
export function resolveToneSources({ dataHome = '', character = '' } = {}) {
  const home = String(dataHome || '').trim()
    ? path.resolve(String(dataHome))
    : resolveDataHome({ programRoot: PROGRAM_ROOT }).home;
  let id = String(character || '').trim();
  let name = '';
  const current = readJsonSafe(path.join(home, 'characters', 'current.json'));
  if (!id) id = String(current?.id ?? '').trim();
  if (current && String(current.id ?? '') === id) name = String(current.name ?? '');
  if (!id) {
    const dirs = listCharacterDirs(path.join(home, 'characters'));
    if (dirs.length === 1) id = dirs[0];
  }
  const characterDir = id ? path.join(home, 'characters', id) : '';
  const memoryDir = characterDir ? path.join(characterDir, 'memory-v2') : '';
  return {
    dataHome: home,
    character: id,
    name,
    characterDir,
    memoryDir,
    consoleLogPath: memoryDir ? path.join(memoryDir, 'console-log.jsonl') : '',
    shortTermPath: memoryDir ? path.join(memoryDir, 'short-term.jsonl') : '',
  };
}

/**
 * 读文件 → 计算 → 写报告。测试可直接传 consoleLogPath/shortTermPath（可不存在的文件）。
 * @returns {{ok:boolean, path?:string, report?:object, code?:string, error?:string}}
 */
export function runAnalyzeTone({
  dataHome = '', character = '', consoleLogPath = '', shortTermPath = '',
  outDir = DEFAULT_OUT_DIR, label = 'after', phrases = TONE_PHRASES, topLimit = 20,
  now = Date.now(), write = true,
} = {}) {
  const sources = (consoleLogPath || shortTermPath)
    ? {
      dataHome: String(dataHome || ''),
      character: String(character || ''),
      name: '',
      characterDir: '',
      consoleLogPath: String(consoleLogPath || ''),
      shortTermPath: String(shortTermPath || ''),
    }
    : resolveToneSources({ dataHome, character });
  if (!sources.consoleLogPath && !sources.shortTermPath) {
    return { ok: false, code: 'TONE_NO_CHARACTER', error: '没有角色/数据根；用 --character 或 --data-home 指定' };
  }
  const consoleRead = sources.consoleLogPath ? readJsonLines(sources.consoleLogPath) : { rows: [], bad: 0 };
  const shortRead = sources.shortTermPath ? readJsonLines(sources.shortTermPath) : { rows: [], bad: 0 };
  const safeLabel = /^[a-z0-9_-]+$/i.test(String(label)) ? String(label) : 'after';
  const report = analyzeTone({
    consoleRows: consoleRead.rows,
    shortRows: shortRead.rows,
    phrases,
    topLimit,
    label: safeLabel,
    now,
    character: sources.name || sources.character,
    characterId: sources.character,
    dataHome: sources.dataHome,
  });
  report.badLines = (consoleRead.bad || 0) + (shortRead.bad || 0);
  if (!write) return { ok: true, report, path: '' };
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `${safeLabel}.md`);
    fs.writeFileSync(file, renderToneReport(report), 'utf8');
    return { ok: true, path: file, report };
  } catch (error) {
    return { ok: false, code: 'TONE_WRITE', error: `报告写入失败：${String(error?.message ?? error).slice(0, 120)}` };
  }
}

function parseArgs(argv) {
  const out = {
    dataHome: '', character: '', consoleLogPath: '', shortTermPath: '',
    outDir: DEFAULT_OUT_DIR, label: 'after', phrases: TONE_PHRASES, topLimit: 20, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    const take = () => String(argv[i + 1] ?? '');
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--data-home') { out.dataHome = take(); i += 1; }
    else if (arg === '--character') { out.character = take(); i += 1; }
    else if (arg === '--console-log') { out.consoleLogPath = take(); i += 1; }
    else if (arg === '--short-term') { out.shortTermPath = take(); i += 1; }
    else if (arg === '--out') { out.outDir = path.resolve(take()); i += 1; }
    else if (arg === '--label') { out.label = take(); i += 1; }
    else if (arg === '--top') { out.topLimit = Math.max(1, Math.round(Number(take()) || 20)); i += 1; }
    else if (arg === '--phrases') {
      out.phrases = take().split(/[,，]/).map((item) => item.trim()).filter(Boolean);
      i += 1;
    } else if (arg === '--no-write') { out.noWrite = true; }
  }
  return out;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log([
      '用法：node scripts/analyze-tone.mjs [--label baseline|after] [--character <id>] [--data-home <dir>]',
      '      [--out <dir>] [--phrases "这个我记下了,稳稳接住,收到"] [--top 20] [--no-write]',
      '默认读当前角色 memory-v2/console-log.jsonl + short-term.jsonl；写项目外 _work/P52/tone/<label>.md。',
    ].join('\n'));
    return;
  }
  const result = runAnalyzeTone({
    dataHome: args.dataHome,
    character: args.character,
    consoleLogPath: args.consoleLogPath,
    shortTermPath: args.shortTermPath,
    outDir: args.outDir,
    label: args.label,
    phrases: args.phrases,
    topLimit: args.topLimit,
    write: args.noWrite !== true,
  });
  if (!result.ok) {
    console.error(`[analyze-tone] ${result.code || 'FAILED'}：${result.error || ''}`);
    process.exitCode = 1;
    return;
  }
  const r = result.report;
  console.log(`[analyze-tone] ${r.label}：self ${r.counts.selfMessages} 条 / ${r.sentences} 句；`
    + `八股 ${r.hits} 次（每百句 ${r.per100}）；${result.path ? `写入 ${result.path}` : '未写盘'}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main(process.argv.slice(2));

export { DEFAULT_OUT_DIR, PROGRAM_ROOT, localDate, localStamp };
