#!/usr/bin/env node
/** test-bili-watch-memory.mjs —— B站看视频/评分写入当前角色短时记忆（key=bili）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-memory-'));
process.env.GENZAI_DATA_HOME = root;
const characters = path.join(root, 'characters');
const charDir = path.join(characters, 'char-test');
fs.mkdirSync(path.join(charDir, 'bili'), { recursive: true });
fs.writeFileSync(path.join(charDir, 'character.json'), JSON.stringify({ id: 'char-test', name: '小测' }));
fs.writeFileSync(path.join(characters, 'current.json'), JSON.stringify({ id: 'char-test', name: '小测' }));

const [{ appendWatch, readWatchHistory, normalizeWatchEntry }, memoryRecord, memory, videoHistory] = await Promise.all([
  import('../plugins/dsh-genzai-sim-agi/tools/lib/watch-history.mjs'),
  import('../plugins/dsh-genzai-sim-agi/tools/lib/memory-record.mjs'),
  import('../src/memory-v2.js'),
  import('../plugins/dsh-genzai-sim-agi/tools/lib/video/history.mjs'),
]);
const at = new Date(2026, 10, 20, 12, 0, 0).toISOString();
// P52-R7：看点只读 shots/subs 的文本缓存；这里放一份带时间码/格号/本机路径的行，验证会被清掉。
const subsDir = path.join(root, 'shots', 'subs');
fs.mkdirSync(subsDir, { recursive: true });
fs.writeFileSync(path.join(subsDir, 'BV1xx411c7mD-lines.json'), JSON.stringify({
  source: 'bili-ai-zh',
  lines: [
    { from: 0, to: 2, text: '[00:01] 第 3 格 开头一句 D:\\data\\shots\\video\\x-board.jpg' },
    { from: 2, to: 4, text: '第二句：这里真的很好看' },
    { from: 4, to: 6, text: '第三句也够长' },
    { from: 6, to: 8, text: '第四句不该出现' },
  ],
}));
try {
  const first = appendWatch({ at, bvid: 'BV1xx411c7mD', title: '测试视频', up: '测试UP', duration: 120, mode: 'full', source: 'debrief' });
  assert.equal(first.ok, true, JSON.stringify(first));
  let records = memory.readShortTerm(charDir, { key: 'bili', hours: 24 * 365, maxEvents: 100 });
  assert.equal(records.length, 1, '第一次观看应写一条短时');
  assert.match(records[0].text, /看了《测试视频》/);
  assert.match(records[0].text, /深看/);
  // P52-R7：BV/UP/时长/分类/看点；去格号/时间码/路径；≤300；是她做的事。
  assert.match(records[0].text, /^在 B站 看了《测试视频》（UP 测试UP）· 2 分钟 · 深看｜BV1xx411c7mD｜分类：未分类｜看点：/);
  assert.match(records[0].text, /开头一句/);
  assert.match(records[0].text, /第二句：这里真的很好看/);
  assert.doesNotMatch(records[0].text, /第四句不该出现/, '最多抽 3 行');
  assert.doesNotMatch(records[0].text, /第\s*3\s*格|00:01/, '格号/时间码应去掉');
  assert.doesNotMatch(records[0].text, /[A-Za-z]:\\|shots[\\/]/, '看点不写本机路径');
  assert.ok(records[0].text.length <= 300, `记录 ≤300 字（实际 ${records[0].text.length}）`);
  assert.equal(records[0].isSelf, true, '观看是她做的事');
  assert.equal(records[0].speaker, '她');
  assert.equal(records[0].source, 'self');

  // P47-R5：分镜记录字段 + 短时记忆仍算「深看」。
  const board = appendWatch({
    at: new Date(Date.parse(at) + 3 * 60_000).toISOString(),
    bvid: 'BV1ab411T7i8', title: '分镜视频', up: '测试UP', duration: 47, tname: '动画', mode: 'storyboard', frames: true,
    sheet: 'D:\\data\\shots\\video\\x-board.jpg', subs: '', board: 'D:\\data\\shots\\video\\x-board.jpg',
    cells: 7, cellCount: 7, imageBytes: 123456, hasLines: true, local: false, tokenEstimate: 258,
  });
  assert.equal(board.ok, true, JSON.stringify(board));
  const history = readWatchHistory({ file: path.join(charDir, 'bili', 'watch-history.jsonl') });
  const entry = history.items.find((x) => x.bvid === 'BV1ab411T7i8');
  assert.ok(entry, '分镜记录写进观看历史');
  assert.equal(entry.mode, 'storyboard');
  assert.equal(entry.cellCount, 7);
  assert.equal(entry.imageBytes, 123456);
  assert.equal(entry.hasLines, true);
  assert.equal(entry.local, false);
  assert.equal(entry.tokenEstimate, 258);
  assert.match(entry.board, /x-board\.jpg/);
  assert.equal(entry.index, '', 'P49-R3：旧/未传 index 落空串');
  assert.equal(entry.aborted, false, 'P49-R3：正常记录 aborted=false');
  assert.equal(history.stats.storyboard, 1, '统计卡能数分镜条数');
  records = memory.readShortTerm(charDir, { key: 'bili', hours: 24 * 365, maxEvents: 100 });
  assert.equal(records.length, 2, '分镜观看也写一条短时');
  assert.ok(records.some((r) => /深看/.test(r.text)), '分镜在短时记忆里算深看');
  // 没有字幕缓存 → 画面 N 格分镜；分类用 entry.tname。
  const boardRecord = records.find((r) => r.text.includes('分镜视频'));
  assert.ok(boardRecord, '分镜视频有短时记录');
  assert.match(boardRecord.text, /｜分类：动画/);
  assert.match(boardRecord.text, /｜看点：画面 7 格分镜/, boardRecord.text);
  assert.ok(boardRecord.text.length <= 300);

  // 旧记录（没有新字段）仍能读，字段落回 0/false；数组 cells 归一成数量。
  const legacy = normalizeWatchEntry({ at, bvid: 'BV1xx411c7mD', title: '旧', mode: 'frames', frames: true });
  assert.equal(legacy.cellCount, 0);
  assert.equal(legacy.imageBytes, 0);
  assert.equal(legacy.hasLines, false);
  assert.equal(legacy.local, false);
  const arrayCells = normalizeWatchEntry({ at, bvid: 'BV1xx411c7mD', title: '旧', mode: 'storyboard', cells: [{ from: 0, to: 2 }, { from: 2, to: 4 }] });
  assert.equal(arrayCells.cellCount, 2, 'cells 数组归一成格数');
  assert.equal(arrayCells.cells.length, 2);

  const dup = appendWatch({ at, bvid: 'BV1xx411c7mD', title: '测试视频', up: '测试UP', duration: 120, mode: 'full', source: 'debrief' });
  assert.equal(dup.ok, false);
  records = memory.readShortTerm(charDir, { key: 'bili', hours: 24 * 365, maxEvents: 100 });
  assert.equal(records.length, 2, '30 分钟内重复观看不应重复写');

  const score = memoryRecord.recordBiliScoreMemory({ bv: 'BV1xx411c7mD', score: 16, reason: '讲得清楚', title: '测试视频', at: new Date(Date.parse(at) + 60_000).toISOString() });
  assert.equal(score.ok, true, JSON.stringify(score));
  records = memory.readShortTerm(charDir, { key: 'bili', hours: 24 * 365, maxEvents: 100 });
  assert.equal(records.length, 3, '评分应再写一条短时');
  assert.ok(records.some((r) => /评分 16\/20：讲得清楚/.test(r.text)));
  const rounds = memory.groupShortTermRounds(records, { gapMinutes: 30 });
  assert.equal(rounds.length, 1, '观看+评分 30 分钟内应聚成同一轮');
  assert.equal(rounds[0].messages.length, 3);

  // P49-R3：index 路径持久化 + 285s 回退（frames:false, aborted:true）。
  const aborted = appendWatch({
    at: new Date(Date.parse(at) + 6 * 60_000).toISOString(),
    bvid: 'BV1ab411T7i9', title: '回退视频', up: '测试UP', duration: 252, mode: 'storyboard', frames: false,
    sheet: '', subs: '', board: '', cells: 0, cellCount: 0, imageBytes: 0, hasLines: true, tokenEstimate: 302,
    index: 'D:\\data\\shots\\video\\x-index.txt', aborted: true,
  });
  assert.equal(aborted.ok, true, JSON.stringify(aborted));
  const history2 = readWatchHistory({ file: path.join(charDir, 'bili', 'watch-history.jsonl') });
  const fallback = history2.items.find((x) => x.bvid === 'BV1ab411T7i9');
  assert.ok(fallback, '回退记录写进观看历史');
  assert.equal(fallback.mode, 'storyboard');
  assert.equal(fallback.frames, false, '回退记录没有图');
  assert.equal(fallback.aborted, true, '回退记录带 aborted');
  assert.match(fallback.index, /x-index\.txt/, '回退记录保留 index 路径');
  assert.equal(fallback.cellCount, 0);

  // P53-R3：观看历史写入口统一到 video/history（旧路径/旧形状/30 分钟去重/环境开关都不变）。
  {
    const expectedFile = path.join(charDir, 'bili', 'watch-history.jsonl');
    assert.equal(videoHistory.watchHistoryFile(), expectedFile, 'history 路径仍是角色 bili/watch-history.jsonl');
    assert.equal(videoHistory.historyEnabled({ noHistory: true }), false, '--no-history 不写');
    assert.equal(videoHistory.historyEnabled({ env: { SURFCORE_WATCH_PARENT: '1' } }), false, '父命令在跑不写');
    assert.equal(videoHistory.historySource({ SURFCORE_WATCH_SOURCE: 'debrief' }), 'debrief', '来源透传');
    assert.equal(videoHistory.historySource({}), 'watch', '来源默认 watch');
    const atWrap = new Date(Date.parse(at) + 9 * 60_000).toISOString();
    const wrapped = videoHistory.appendWatchSafe({ at: atWrap, bvid: 'BV1wrap00001', title: '封装历史', up: '测试UP', duration: 60, mode: 'full' });
    assert.equal(wrapped.ok, true, JSON.stringify(wrapped));
    assert.match(wrapped.item.title, /封装历史/);
    const dupWrap = videoHistory.appendWatchSafe({ at: atWrap, bvid: 'BV1wrap00001', title: '封装历史', up: '测试UP', duration: 60, mode: 'full' });
    assert.equal(dupWrap.ok, false);
    assert.equal(dupWrap.reason, 'duplicate', '30 分钟内同模式仍去重');
    const off = videoHistory.appendWatchSafe({ at: atWrap, bvid: 'BV1wrap00002', title: '不该写', mode: 'full' }, { noHistory: true });
    assert.equal(off.ok, false);
    assert.equal(off.skipped, 'disabled');
  }

  // 没有当前角色：静默，不抛。
  fs.rmSync(path.join(characters, 'current.json'), { force: true });
  const noChar = memoryRecord.recordBiliScoreMemory({ bv: 'BV1xx411c7mD', score: 10, reason: 'x', title: '测试视频' });
  assert.equal(noChar.ok, false);
  assert.equal(noChar.skipped, 'no-character');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('✅ test-bili-watch-memory: 全部通过');
