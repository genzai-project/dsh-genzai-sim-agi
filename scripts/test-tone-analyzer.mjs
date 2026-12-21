#!/usr/bin/env node
// @domain character
/** test-tone-analyzer.mjs —— P52-R12 非门禁语气体检：self 过滤/百句/top 词/按日/报告/写盘/缺文件。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TONE_PHRASES, TONE_EN_STOP, splitSentences, countOccurrences, parseJsonLines,
  extractSelfTexts, countPhrases, topWords, groupByDay, analyzeTone, renderToneReport,
  runAnalyzeTone,
} from './analyze-tone.mjs';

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-tone-'));
const consoleFile = path.join(root, 'console-log.jsonl');
const shortFile = path.join(root, 'short-term.jsonl');
const consoleRows = [
  { id: 'c1', at: '2026-12-04T10:00:00.000Z', role: 'assistant', text: '收到，这个我记下了。别急，我在呢。' },
  { id: 'c2', at: '2026-12-04T11:00:00.000Z', role: 'assistant', text: '好呀。嗯嗯。' },
  { id: 'c3', at: '2026-12-05T01:00:00.000Z', role: 'owner', text: '收到，这个我记下了。' },
];
const shortRows = [
  { id: 's1', at: '2026-12-05T02:00:00.000Z', key: 'private:1', isSelf: true, source: 'self', text: '这个我记下了，稳稳接住。' },
  { id: 's2', at: '2026-12-05T02:01:00.000Z', key: 'private:1', isSelf: false, source: 'inbound', text: '收到' },
  { id: 's3', at: '2026-12-05T02:02:00.000Z', key: 'bili', isSelf: true, source: 'self', text: '听你的。抱抱。' },
];
fs.writeFileSync(consoleFile, `${consoleRows.map((row) => JSON.stringify(row)).join('\n')}\n{not json\n`, 'utf8');
fs.writeFileSync(shortFile, `${shortRows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

try {
  // 1. JSONL 容错
  {
    const parsed = parseJsonLines(`${JSON.stringify(consoleRows[0])}\n坏行\n\n${JSON.stringify(consoleRows[1])}\n`);
    eq(parsed.rows.length, 2, '坏行跳过、空行忽略');
    eq(parsed.bad, 1, '坏行计数 1');
    eq(parseJsonLines('').rows.length, 0, '空文本 0 行');
  }

  // 2. self 过滤
  const texts = extractSelfTexts({ consoleRows, shortRows });
  eq(texts.length, 4, '只取她的 4 条 self 文本');
  eq(texts.filter((item) => item.source === 'console').length, 2, 'console 只取 assistant');
  eq(texts.filter((item) => item.source === 'short').length, 2, 'short 只取 isSelf');
  ok(!texts.some((item) => item.id === 'c3'), 'owner 的 console 文本不算');
  ok(!texts.some((item) => item.id === 's2'), '入站消息不算');
  ok(texts[0].at <= texts[texts.length - 1].at, 'self 文本按时间升序');
  eq(texts.find((item) => item.id === 'c1').text, '收到，这个我记下了。别急，我在呢。', '保留原文（报告才聚合）');

  // 3. 句子/短语
  eq(splitSentences('收到，这个我记下了。别急，我在呢。').length, 2, '按句号切 2 句');
  eq(splitSentences('好呀！嗯嗯？').length, 2, '感叹/问号也切');
  eq(splitSentences('   ').length, 0, '空白 0 句');
  eq(countOccurrences('收到收到收到', '收到'), 3, '同一句重合出现计 3 次');
  eq(countOccurrences('收到', '不在'), 0, '未出现 0 次');
  const stats = countPhrases(texts);
  eq(stats.sentences, 7, '总句数 7');
  eq(stats.hits, 10, '八股总出现 10 次');
  eq(stats.hitSentences, 7, '命中句 7 句');
  eq(stats.per100, 142.9, '每百句出现 142.9 次');
  eq(stats.hitPer100, 100, '每百句命中 100 句');
  const received = stats.rows.find((item) => item.phrase === '收到');
  eq(received.count, 1, '“收到” 1 次');
  eq(received.per100, 14.3, '“收到”每百句 14.3 次');
  eq(stats.rows.find((item) => item.phrase === '这个我记下了').count, 2, '“这个我记下了” 2 次');
  eq(stats.rows.reduce((sum, item) => sum + item.count, 0), stats.hits, '分项次数之和 = 总次数');
  const onlyReceived = countPhrases(texts, ['收到']);
  eq(onlyReceived.hits, 1, '自定义短语表只数收到');

  // 4. top 词
  {
    const words = topWords([{ text: '主人主人说 bili 和 bili，the 不算' }, { text: '主人好' }]);
    eq(words.find((item) => item.word === '主人')?.count, 3, '中文 bigram“主人” 3 次');
    eq(words.find((item) => item.word === 'bili')?.count, 2, '英文词 bili 2 次');
    eq(words.find((item) => item.word === 'the'), undefined, '英文停用词不统计');
    ok(TONE_PHRASES.includes('这个我记下了') && TONE_PHRASES.includes('稳稳接住'), '默认短语表含八股');
    ok(TONE_EN_STOP.includes('the'), '英文停用表可用');
  }

  // 5. 按日
  {
    const days = groupByDay(texts);
    eq(days.length, 2, '按本地日聚成 2 天');
    eq(days[0].day, '2026-12-04', '第一天日期（+08:00）');
    eq(days[0].messages, 2, '第一天 2 条');
    eq(days[1].messages, 2, '第二天 2 条');
    eq(days[0].sentences, 4, '第一天 4 句');
    eq(days[0].hits, 6, '第一天命中 6 次');
  }

  // 6. 报告对象/渲染
  const report = analyzeTone({
    consoleRows, shortRows, label: 'baseline', now: new Date('2026-12-05T03:00:00+08:00').getTime(),
    character: '小鲸鱼', characterId: 'char-1',
  });
  eq(report.label, 'baseline', '报告 label');
  eq(report.counts.consoleRows, 3, '报告 console 行数');
  eq(report.counts.shortRows, 3, '报告 short 行数');
  eq(report.counts.selfMessages, 4, '报告 self 条数');
  eq(report.sentences, 7, '报告句数');
  eq(report.days.length, 2, '报告天数');
  const md = renderToneReport(report);
  ok(md.startsWith('# 语气体检 · baseline'), '报告标题');
  ok(md.includes('## 1. 总览') && md.includes('## 2. 短语表'), '报告有总览/短语表');
  ok(md.includes('## 3. top 词') && md.includes('## 4. 按日'), '报告有 top 词/按日');
  ok(md.includes('142.9'), '报告写百句次数');
  ok(md.includes('| 收到 | 1 | 1 | 14.3 |'), '短语表有收到行');
  ok(!md.includes('别急，我在呢'), '报告不贴整句（隐私）');
  ok(md.includes('_work/P52/tone/<label>.md'), '报告写输出位置');

  // 7. 写盘：baseline.md / after.md
  {
    const outDir = path.join(root, 'tone');
    const base = runAnalyzeTone({
      consoleLogPath: consoleFile, shortTermPath: shortFile, outDir, label: 'baseline',
      now: new Date('2026-12-05T03:00:00+08:00').getTime(), character: '小鲸鱼',
    });
    ok(base.ok, 'runAnalyzeTone baseline 成功', JSON.stringify(base));
    ok(fs.existsSync(path.join(outDir, 'baseline.md')), '写 baseline.md');
    const baseText = fs.readFileSync(path.join(outDir, 'baseline.md'), 'utf8');
    ok(baseText.includes('语气体检 · baseline') && baseText.includes('八股出现'), 'baseline.md 内容完整');
    const after = runAnalyzeTone({
      consoleLogPath: consoleFile, shortTermPath: shortFile, outDir, label: 'after',
      now: new Date('2026-12-05T03:00:00+08:00').getTime(),
    });
    ok(after.ok && fs.existsSync(path.join(outDir, 'after.md')), '写 after.md（可复跑）');
    const noWrite = runAnalyzeTone({
      consoleLogPath: consoleFile, shortTermPath: shortFile, outDir, label: 'after', write: false,
    });
    ok(noWrite.ok && noWrite.path === '', 'write:false 不写盘');
  }

  // 8. 缺文件/坏数据不崩
  {
    const missing = runAnalyzeTone({
      consoleLogPath: path.join(root, 'nope.jsonl'), shortTermPath: path.join(root, 'nope2.jsonl'),
      outDir: path.join(root, 'tone'), label: 'baseline', write: false,
    });
    ok(missing.ok && missing.report.counts.selfMessages === 0, '缺文件返回 0 条不崩');
    eq(missing.report.sentences, 0, '缺文件 0 句');
    eq(missing.report.per100, 0, '缺文件每百句 0');
    const bad = parseJsonLines('{oops}\n[]\n"str"\n');
    eq(bad.rows.length, 0, '非对象/坏 JSON 全跳过');
    eq(bad.bad, 3, '坏行计数 3');
    const label = runAnalyzeTone({
      consoleLogPath: consoleFile, shortTermPath: shortFile, outDir: path.join(root, 'tone'),
      label: '../evil', write: false,
    });
    ok(label.ok && label.report.label === 'after', '非法 label 回退 after');
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n✗ test-tone-analyzer 失败 ${failures}/${count} 项`);
  process.exit(1);
}
console.log(`\n✅ test-tone-analyzer 通过（${count} 项断言）`);
