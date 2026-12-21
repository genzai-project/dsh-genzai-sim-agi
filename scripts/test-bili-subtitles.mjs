// P47-R4：字幕源/逐格对齐/文字清单/硬字幕粗判。
// 纯函数 + 临时目录文件（sidecar / --subtitle-file 解析），不联网；B站 抓取只用假 fetch 测失败路径。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseTimestamp, parseSrt, parseAss, parseVtt, parseTaggedText, parseSubtitleJson,
  parseSubtitleContent, loadSubtitleFile, loadSidecar,
  truncateAtSentence, alignLinesToCells, formatIndex, timecode, clockText,
  biliMixin, biliWbiQuery, pickBiliSubtitle, normalizeBiliSubtitleBody, fetchBiliSubtitleLines,
  hardSubScore, likelyHardSubs, MAX_INDEX_CHARS,
  dedupeSubtitleLines, pickStripLines, stripTimesFromLines,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/subtitle-source.mjs';

// P62-R2：临时字幕夹具放系统临时目录（不再写项目内 _work/P47；文件末尾清）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-subtitles-'));
let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label} ${extra}`);
  process.exit(1);
}
const solid = (w, h, rgb) => {
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < buf.length; i += 3) { buf[i] = rgb[0]; buf[i + 1] = rgb[1]; buf[i + 2] = rgb[2]; }
  return buf;
};

// ── 时间戳 ──
ok(parseTimestamp('00:00:01,500') === 1.5 && parseTimestamp('00:01:02.250') === 62.25, 'SRT/VTT 时间戳');
ok(parseTimestamp('1:02:03.000') === 3723 && parseTimestamp('bad') !== parseTimestamp('bad'), '坏时间戳 NaN');
ok(clockText(31) === '00:31' && clockText(3723) === '1:02:03', '时长格式');
ok(timecode(0) === '00:00.00' && timecode(65.5) === '01:05.50' && timecode(59.999) === '01:00.00', '清单时间码 0.01 秒');

// ── SRT ──
const srt = [
  '1', '00:00:01,000 --> 00:00:03,500', '第一句。', '',
  '2', '00:00:04,000 --> 00:00:06,000', '<i>第二句</i>', '换行也要合起来', '',
].join('\r\n');
const srtLines = parseSrt(srt);
ok(srtLines.length === 2, 'SRT 两段', String(srtLines.length));
ok(srtLines[0].from === 1 && srtLines[0].to === 3.5 && srtLines[0].text === '第一句。', 'SRT 第一段');
ok(srtLines[1].text === '第二句 换行也要合起来', 'SRT 去标签 + 多行合并');
ok(parseSrt('00:00:05,000 --> 00:00:06,000\n没有序号也认').length === 1, 'SRT 缺序号');
ok(parseSrt('').length === 0 && parseSrt('随便写点').length === 0, 'SRT 空/垃圾返回空');

// ── ASS ──
const ass = [
  '[Script Info]', 'Title: t', '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\pos(10,20)}第一句，带逗号',
  'Dialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,第二句\\N换行',
  '',
].join('\n');
const assLines = parseAss(ass);
ok(assLines.length === 2, 'ASS 两句');
ok(assLines[0].from === 1 && assLines[0].to === 3 && assLines[0].text === '第一句，带逗号', 'ASS 字段顺序 + 文本里的逗号', JSON.stringify(assLines[0]));
ok(assLines[1].text === '第二句 换行', 'ASS \\N 转换');
ok(parseAss('[Script Info]\nTitle: t').length === 0, 'ASS 没有 Events 返回空');

// ── VTT ──
const vtt = [
  'WEBVTT', 'Kind: captions', '',
  'cue-1', '00:00:01.000 --> 00:00:03.000 align:middle', '第一句', '',
  '00:00:05.000 --> 00:00:06.500', '<c>第二句</c>', '',
].join('\n');
const vttLines = parseVtt(vtt);
ok(vttLines.length === 2 && vttLines[0].from === 1 && vttLines[1].to === 6.5, 'VTT 两段（cue id/设置）');
ok(vttLines[1].text === '第二句', 'VTT 去 <c> 标签');

// ── JSON / 纯文本 ──
const biliBody = JSON.stringify({ body: [{ from: 1.2, to: 3.4, content: '你好' }, { from: 5, to: 6, content: '世界' }] });
const jsonLines = parseSubtitleJson(biliBody);
ok(jsonLines.length === 2 && jsonLines[0].text === '你好' && jsonLines[1].from === 5, 'B站 body JSON');
ok(parseSubtitleJson([{ start: 2, end: 3, text: '数组' }])[0].text === '数组', 'JSON 数组 + start/end');
ok(parseSubtitleJson({ lines: [{ from: 1, text: '没 to' }] })[0].to === 4, 'JSON 缺 to 兜底 +3 秒');
ok(parseSubtitleJson('not json').length === 0, '坏 JSON 返回空');
const tagged = parseTaggedText('[00:05]第一句\n[00:10]第二句\n随便一行');
ok(tagged.length === 2 && tagged[0].from === 5 && tagged[0].to === 10 && tagged[1].to === 13, 'debrief txt 对齐到下一句');
ok(parseTaggedText('[1:02:03]带小时').length === 1, 'debrief txt 支持 h:mm:ss');
ok(parseSubtitleContent(srt).format === 'srt' && parseSubtitleContent(ass).format === 'ass'
  && parseSubtitleContent(vtt).format === 'vtt' && parseSubtitleContent(biliBody).format === 'json'
  && parseSubtitleContent('[00:01]标') .format === 'tagged', '按内容自动判格式');
ok(parseSubtitleContent('').format === 'empty' && parseSubtitleContent('胡说八道').format === 'empty', '空/未知格式');

// ── sidecar / 字幕文件 ──
const video = path.join(TMP, 'clip.mp4');
fs.writeFileSync(video, '');
fs.writeFileSync(path.join(TMP, 'clip.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n只有 vtt\n');
const sideVtt = loadSidecar(video);
ok(sideVtt.ok && sideVtt.source === 'sidecar-vtt' && sideVtt.lines.length === 1, 'sidecar 找到 .vtt');
fs.writeFileSync(path.join(TMP, 'clip.srt'), '1\n00:00:01,000 --> 00:00:02,000\nsrt 优先\n');
const sideSrt = loadSidecar(video);
ok(sideSrt.ok && sideSrt.source === 'sidecar-srt' && sideSrt.lines[0].text === 'srt 优先', 'sidecar 优先级 srt→ass→vtt');
fs.writeFileSync(path.join(TMP, 'clip.ass'), '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,ass 次优先\n');
ok(loadSidecar(video).source === 'sidecar-srt', '有 srt 时不选 ass');
fs.rmSync(path.join(TMP, 'clip.srt'));
ok(loadSidecar(video).source === 'sidecar-ass', '没有 srt 时选 ass');
const noSide = loadSidecar(path.join(TMP, 'nothing.mp4'));
ok(noSide.ok === false && noSide.lines.length === 0 && noSide.error.includes('没有同名'), '没有 sidecar 给原因');
ok(loadSubtitleFile(path.join(TMP, 'missing.srt')).ok === false, '字幕文件不存在给失败');
const jsonFile = path.join(TMP, 'subs.json');
fs.writeFileSync(jsonFile, JSON.stringify({ lines: [{ from: 2, to: 3, text: 'JSON 文件' }] }));
ok(loadSubtitleFile(jsonFile).lines[0].text === 'JSON 文件', '--subtitle-file JSON');
ok(loadSubtitleFile(path.join(TMP, 'clip.vtt')).lines[0].text === '只有 vtt', '--subtitle-file vtt');
// P47-R5：显式空 JSON = 上层明确"没有字幕"，不要回退抓 B站。
const emptyJson = path.join(TMP, 'empty-lines.json');
fs.writeFileSync(emptyJson, JSON.stringify({ source: 'bili-ai-zh', lines: [] }), 'utf8');
const emptyLoaded = loadSubtitleFile(emptyJson);
ok(emptyLoaded.ok === true && emptyLoaded.empty === true && emptyLoaded.lines.length === 0, '空 JSON 返回 ok+empty');
ok(emptyLoaded.source.includes('bili-ai-zh'), '空 JSON 保留原始字幕源标记');
const emptyBody = path.join(TMP, 'empty-body.json');
fs.writeFileSync(emptyBody, JSON.stringify({ body: [] }), 'utf8');
ok(loadSubtitleFile(emptyBody).ok === true && loadSubtitleFile(emptyBody).empty === true, 'B站 原样空 body 也认');
const badJson = path.join(TMP, 'bad.json');
fs.writeFileSync(badJson, JSON.stringify({ hello: 'world' }), 'utf8');
ok(loadSubtitleFile(badJson).ok === false, '没有句子标记的 JSON 仍算读失败');
const metaJson = path.join(TMP, 'meta.json');
fs.writeFileSync(metaJson, JSON.stringify({ source: 'bili-ai-zh', lines: [{ from: 0, to: 1, text: '带源' }] }), 'utf8');
const metaLoaded = loadSubtitleFile(metaJson);
ok(metaLoaded.ok && metaLoaded.lines[0].text === '带源' && metaLoaded.source.includes('bili-ai-zh'), 'JSON 带 source 时保留来源');

// ── B站 选轨/签名（纯函数，不联网） ──
const nav = { data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } };
const mixin = biliMixin(nav);
ok(mixin.length === 32 && /^[0-9a-f]+$/.test(mixin), 'WBI mixin 32 位', mixin);
ok(biliMixin({}) === '', '没有 wbi_img → 空 mixin');
const q1 = biliWbiQuery({ bvid: 'BV1xx411c7mD', cid: 123 }, mixin, { now: 1700000000000 });
const q2 = biliWbiQuery({ bvid: 'BV1xx411c7mD', cid: 123 }, mixin, { now: 1700000000000 });
ok(q1 === q2 && q1.startsWith('bvid=BV1xx411c7mD&cid=123&wts=1700000000&w_rid='), 'WBI 查询串确定/排序', q1);
ok(biliWbiQuery({ a: "x!y" }, mixin, { now: 0 }).includes('a=xy'), 'WBI 过滤非法字符');
const subs = [{ lan: 'zh-CN', subtitle_url: '//a' }, { lan: 'ai-zh', subtitle_url: '//b' }];
ok(pickBiliSubtitle(subs).lan === 'ai-zh', '优先 ai-zh');
ok(pickBiliSubtitle([{ lan: 'en', subtitle_url: '//c' }]).lan === 'en', '没有中文用第一条');
ok(pickBiliSubtitle([]) === null && pickBiliSubtitle(undefined) === null, '空字幕轨 null');
const norm = normalizeBiliSubtitleBody([{ from: 5, content: ' 后 ' }, { from: 1, to: 2, content: '先' }, { from: 3, content: '' }]);
ok(norm.length === 2 && norm[0].text === '先' && norm[1].to === 8, 'B站 字幕体归一（排序/丢空/兜底 to）');

// 失败路径：不抛，返回 ok:false + 原因
const offline = await fetchBiliSubtitleLines('BV1xx411c7mD', { fetchImpl: async () => { throw new Error('offline') } });
ok(offline.ok === false && offline.lines.length === 0 && offline.error.includes('offline'), 'B站 抓取失败返回空+原因', offline.error);
const noWbi = await fetchBiliSubtitleLines('BV1xx411c7mD', { fetchImpl: async () => ({ json: async () => ({ data: {} }) }) });
ok(noWbi.ok === false && noWbi.error.includes('WBI'), 'nav 没 wbi_img 报 WBI');
ok((await fetchBiliSubtitleLines('', {})).ok === false, '缺 BV 号失败');

// ── 对齐 ──
const cells = [
  { index: 1, row: 1, col: 1, from: 0, to: 10, frameAt: 5, cutCount: 0 },
  { index: 2, row: 1, col: 2, from: 10, to: 20, frameAt: 15, cutCount: 1 },
  { index: 3, row: 2, col: 1, from: 20, to: 30, frameAt: 25, cutCount: 1 },
];
const lines = [
  { from: 2, to: 4, text: '第一句。' },
  { from: 9, to: 12, text: '跨格句子。' },
  { from: 21, to: 22, text: '第三格。' },
];
const aligned = alignLinesToCells(cells, lines, { maxCharsPerCell: 120 });
ok(aligned.length === 3, '对齐后格数不变');
ok(aligned[0].lines.length === 2 && aligned[1].lines.length === 1 && aligned[2].lines.length === 1, '按时间重叠贴', JSON.stringify(aligned.map((c) => c.lines.length)));
ok(aligned[0].text.includes('跨格句子') && aligned[1].text.includes('跨格句子'), '跨格两边都留');
ok(aligned[2].lines[0].text === '第三格。', '不串格');
ok(aligned.every((c) => c.chars === c.text.length), 'chars 与 text 一致');
const empty = alignLinesToCells(cells, []);
ok(empty.every((c) => c.lines.length === 0 && c.text === ''), '空字幕 → 每格空');
const dup = alignLinesToCells([{ from: 0, to: 10 }], [
  { from: 1, to: 2, text: '重复' }, { from: 3, to: 4, text: '重复' }, { from: 5, to: 6, text: '不同' },
]);
ok(dup[0].lines.length === 2, '相邻重复句子折叠');
const longText = '甲'.repeat(80) + '。' + '乙'.repeat(80) + '。';
const truncated = alignLinesToCells([{ from: 0, to: 10 }], [{ from: 0, to: 10, text: longText }], { maxCharsPerCell: 50 });
ok(truncated[0].text.length <= 50 && truncated[0].text.endsWith('…'), '超长截断加省略号', String(truncated[0].text.length));
ok(truncated[0].text === `${'甲'.repeat(80)}。…`.slice(0, 49) + '…', '截断落在句末', truncated[0].text);
ok(truncateAtSentence('短句', 10) === '短句', '没超限原样返回');
ok(truncateAtSentence('没有句号的一句话', 6).endsWith('…'), '找不到句号硬切');
ok(truncateAtSentence('', 10) === '' && truncateAtSentence('x', 0) === 'x', '空串/无预算不炸');

// ── 清单格式 ──
const idx = formatIndex({
  input: 'BV1xx411c7mD', duration: 31, width: 798, height: 672, cells: aligned,
  lines: aligned.flatMap((c) => c.lines), source: 'bili-ai-zh', tokens: 322,
});
ok(idx.startsWith('# 分镜清单\n'), '清单标题');
ok(idx.includes('输入: BV1xx411c7mD · 时长 00:31 · 画布 798x672 · 3 格 · 估算 322 token · 字幕 bili-ai-zh 4 句'), '清单头行', idx.split('\n')[1]);
ok(idx.includes('cell 1 (r1c1, image 1) = 00:00.00–00:10.00, frame@00:05.00, cuts 0; "'), 'cell 行格式', idx.split('\n')[2]);
ok(idx.includes('[00:09]跨格句子。'), '多句时逐句标时间', idx.split('\n')[2]);
ok(formatIndex({ cells: aligned, input: 'X' }).includes('· 无字幕'), '没有字幕源标无字幕');
ok(formatIndex({ cells: [], input: 'X' }).split('\n')[1].includes('0 格'), '空格清单');
const windowed = formatIndex({
  input: 'BV1xx411c7mD', duration: 180, width: 798, height: 447,
  cells: [{ index: 1, row: 1, col: 1, from: 0, to: 21.5, frameAt: 10.75, cutCount: 0, lines: [], text: '' }],
  offset: 300, windowLabel: '05:00–08:00',
});
ok(windowed.includes('输入: BV1xx411c7mD · 窗口 05:00–08:00 · 时长 03:00'), '窗口标注', windowed.split('\n')[1]);
ok(windowed.includes('= 05:00.00–05:21.50, frame@05:10.75'), '窗口内格时间补回绝对时间', windowed.split('\n')[2]);
const manyCells = Array.from({ length: 80 }, (_, i) => ({
  index: i + 1, row: 1, col: i + 1, from: i, to: i + 1, frameAt: i + 0.5, cutCount: 0, lines: [], text: '',
}));
const capped = formatIndex({ input: 'X', duration: 80, width: 798, height: 672, cells: manyCells, maxChars: 400 });
ok(capped.length <= 400 + 80, '总清单封顶', String(capped.length));
ok(capped.includes('已截断') && capped.includes('--from/--to 分段'), '截断写明分段方式');
ok(MAX_INDEX_CHARS === 8000, 'MCP 文本预算口径 8000（P49-R3）');

// ── P49-R3：每格 240 字 / 共 N 句 / 接上格 / 0 句 ──
const longCell = alignLinesToCells([{ from: 0, to: 10 }],
  Array.from({ length: 10 }, (_, i) => ({ from: i, to: i + 1, text: `第${i + 1}句` })),
  { maxCharsPerCell: 240 });
ok(longCell[0].totalLines === 10 && longCell[0].text.length <= 240, '每格 240 字上限');
ok(longCell[0].carry.every((x) => x === false), '同格内的句子不标接上格');
const denseLines = Array.from({ length: 10 }, (_, i) => ({
  from: i, to: i + 1, text: `句子${i + 1}内容内容内容内容内容内容`,
}));
const denseCell = alignLinesToCells([{ from: 0, to: 10 }], denseLines, { maxCharsPerCell: 240 });
const denseIdx = formatIndex({ input: 'X', duration: 10, width: 798, height: 672, cells: denseCell, maxCellChars: 60 });
ok(/共 10 句，\+\d+ 句/.test(denseIdx), '截断显示「共 N 句，+M 句」', denseIdx.split('\n')[2]);
const carryCells = alignLinesToCells(
  [{ from: 0, to: 5 }, { from: 5, to: 10 }],
  [{ from: 4, to: 7, text: '跨格句子。' }],
  { maxCharsPerCell: 240, markCarryOver: true },
);
ok(carryCells[1].carry[0] === true && carryCells[0].carry[0] === false, 'carry 只标第二格');
const carryIdx = formatIndex({ input: 'X', duration: 10, width: 798, height: 672, cells: carryCells });
ok(carryIdx.split('\n')[3].includes('（接上格）跨格句子。'), '第二格文本带（接上格）', carryIdx.split('\n')[3]);
ok(!carryIdx.split('\n')[2].includes('接上格'), '第一格不带（接上格）');
ok(!carryIdx.includes('（接上格）（接上格）'), '接上格标记不重复（R3-fix1）');
const zeroCell = alignLinesToCells([{ from: 0, to: 5 }], [], { maxCharsPerCell: 240 });
ok(zeroCell[0].totalLines === 0 && zeroCell[0].text === '', '0 句格：totalLines=0/text 空');
ok(formatIndex({ cells: zeroCell, input: 'X', duration: 5 }).includes('cuts 0'), '0 句格清单不报错');

// ── R7 SUBS 取样：按字幕行中点，去重连续同文本 / 最多 24 行 ──
const dupLines = [
  { from: 1, to: 2, text: '同一句' },
  { from: 2, to: 3, text: '同一句' },
  { from: 5, to: 6, text: '下一句' },
  { from: 20, to: 21, text: '同一句' },
];
const deduped = dedupeSubtitleLines(dupLines);
ok(deduped.length === 3, '连续相同文本合并成一条', JSON.stringify(deduped));
ok(deduped[0].from === 1 && deduped[0].to === 3 && deduped[0].repeat === 2, '合并保留首尾/重复次数');
ok(deduped[2].from === 20, '间隔远的同名台词不合并');
ok(dedupeSubtitleLines([{ from: 0, to: 1, text: '  ' }, { from: 1, to: 2, text: '' }]).length === 0, '空文本丢掉');
const manyLines = Array.from({ length: 60 }, (_, i) => ({
  from: i * 2, to: i * 2 + 1.5, text: `台词 ${i}`,
}));
const picked = pickStripLines(manyLines, { maxRows: 24 });
ok(picked.length === 24, '最多 24 行', String(picked.length));
ok(picked[0].from === 0 && picked.at(-1).from === 118, '等距抽样保留首尾', `${picked[0].from}/${picked.at(-1).from}`);
ok(pickStripLines([{ from: 1, to: 2, text: 'a' }], { maxRows: 24 }).length === 1, '少量行原样保留');
const stripTimes = stripTimesFromLines([
  { from: 1, to: 3, text: '第一句' },
  { from: 5, to: 7, text: '第二句' },
  { from: 5.2, to: 7.2, text: '第二句' },
], { offset: 300 });
ok(stripTimes.join(',') === '302,306.1', '取行中点并加窗口偏移（重复句合并后取首尾中点）', stripTimes.join(','));
ok(stripTimesFromLines([], { offset: 300 }).length === 0, '没有字幕行返回空（回退格中点）');
ok(stripTimesFromLines([{ from: 0, to: 4, text: '长句' }], { offset: 0 }).join(',') === '2', '中点计算');

// ── 硬字幕粗判 ──
const plain = solid(320, 180, [30, 30, 30]);
ok(hardSubScore(plain, 320, 180) === 0, '纯深色画面没有硬字幕');
const bright = solid(320, 180, [250, 250, 250]);
ok(hardSubScore(bright, 320, 180) === 0, '纯亮画面（没有暗底）不算字幕');
const withSubs = solid(320, 180, [20, 20, 20]);
for (let y = 158; y < 168; y += 1) {
  for (let x = 20; x < 300; x += 6) {
    const i = (y * 320 + x) * 3;
    withSubs[i] = 245; withSubs[i + 1] = 245; withSubs[i + 2] = 245;
  }
}
const score = hardSubScore(withSubs, 320, 180);
ok(score > 0.002, '白字+暗底能算出来', String(score));
ok(likelyHardSubs([score, score, score]) === true, '三帧都高 → 判有硬字幕');
ok(likelyHardSubs([0, 0, 0]) === false && likelyHardSubs([]) === false, '全 0/空 → 无硬字幕');
ok(likelyHardSubs([0, 0.0001, 0.0002]) === false, '零星亮点不误判');

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
console.log(`✅ test-bili-subtitles: ${passed} 项断言通过`);
