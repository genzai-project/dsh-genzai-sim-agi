// P54-R4：视频问答证据包 + 宿主回答 + FRAME 回图。
// 全部在临时数据根里跑，不碰真实 data/；ffmpeg 用注入的 extractFrame，不联网。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPromptSource } from './lib/prompt-source.mjs';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-qa-'));
const TMP_GUARD = path.join(os.tmpdir(), 'genzai-video-qa-');
if (!DATA.startsWith(TMP_GUARD)) throw new Error(`临时目录越界：${DATA}`);
process.env.GENZAI_DATA_HOME = DATA;
const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const CHAR_ID = 'char-qa';
const HISTORY = path.join(DATA, 'characters', CHAR_ID, 'video', 'watch-history.jsonl');
const SUB_DIR = path.join(DATA, 'video', 'subs');
const INDEX_DIR = path.join(DATA, 'video', 'shots');
const VIDEO_DIR = path.join(DATA, 'video', 'videos');

fs.mkdirSync(path.join(DATA, 'characters', CHAR_ID, 'video'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'characters', 'current.json'), JSON.stringify({ id: CHAR_ID, name: 'QA' }));
fs.writeFileSync(path.join(DATA, 'characters', CHAR_ID, 'character.json'), '{}');
fs.mkdirSync(SUB_DIR, { recursive: true });
fs.mkdirSync(INDEX_DIR, { recursive: true });
fs.mkdirSync(VIDEO_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA, 'video', 'shots', 'subs'), { recursive: true });

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
  else { passed += 1; }
}
const fakeJpeg = (pad = 64) => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]),
  Buffer.alloc(pad, 0x20),
  Buffer.from([0xff, 0xd9]),
]);
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};
const writeHistory = (rows) => {
  fs.mkdirSync(path.dirname(HISTORY), { recursive: true });
  fs.writeFileSync(HISTORY, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
};

const {
  buildQaEvidence, parseQuestionWindow, extractKeywords, filterQaLines, pickFrameTimes,
  parseIndexText, parseLinesJson, formatTimecode, formatQaEvidence, qaEvidenceKey,
  qaRoot, qaCacheFile, isInsideQaRoot, VIDEO_QA_SYSTEM, QA_MAX_LINES,
  extractQaCitations, sanitizeQaAnswer,
} = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/qa.mjs');
const { createVideoService } = await import('../plugins/dsh-genzai-sim-agi/lib/video-service.js');
const { createVideoHandler } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/video.js');
const { parseAskArgs, formatAskHuman } = await import('../plugins/dsh-genzai-sim-agi/tools/commands/video-ask.mjs');
const { parseImageLines, collectWatchImages } = await import('../src/bili-cli-images.js');
const { VIDEO_CLI_COMMANDS, VIDEO_CLI_TIMEOUTS, resolveVideoShotsRoots } = await import('../src/video-cli.js');

try {
  // ── 1) 时间窗解析 ──
  {
    const minute = parseQuestionWindow('第2分钟发生了什么', 600);
    ok(minute && minute.from === 120 && minute.to === 180 && minute.kind === 'minute', '第X分钟 → 120–180');
    const cn = parseQuestionWindow('第三分钟为什么笑', 600);
    ok(cn && cn.from === 180 && cn.to === 240, '中文数字「第三分钟」');
    const minsec = parseQuestionWindow('2分30秒那里', 600);
    ok(minsec && minsec.from === 120 && minsec.to === 180 && minsec.center === 150, 'X分Y秒 → 中心 150');
    const clock = parseQuestionWindow('看到 02:30 了吗', 600);
    ok(clock && clock.from === 120 && clock.to === 180, 'mm:ss → 中心 150');
    const hms = parseQuestionWindow('1:02:03', 10000);
    ok(hms && hms.center === 3723, 'h:mm:ss → 3723s');
    ok(parseQuestionWindow('哪里好笑', 600) === null, '没有时间 → null');
    const clamped = parseQuestionWindow('第99分钟', 25);
    ok(clamped && clamped.from === 0 && clamped.to === 25 && clamped.adjusted === true, '时间超出片长 → 夹到片尾并标 adjusted');
    ok(formatTimecode(0) === '00:00' && formatTimecode(65) === '01:05' && formatTimecode(3661) === '1:01:01', '时间码格式');
  }

  // ── 2) 关键词 ──
  {
    const kw = extractKeywords('这里为什么好笑');
    ok(kw.includes('好笑'), '疑问词去掉后保留「好笑」', JSON.stringify(kw));
    ok(!kw.includes('为什么') && !kw.includes('这里'), '疑问词不进关键词');
    ok(extractKeywords('AI 和真人').includes('ai'), '英文关键词小写');
    ok(!extractKeywords('第2分钟发生了什么').some((w) => /分钟|发生|什么/.test(w)), '时间词/疑问词不进关键词');
  }

  // ── 3) 纯筛选 / 清单解析 ──
  {
    const lines = [
      { t: 0, to: 5, text: '开场' },
      { t: 10, to: 15, text: '钢琴响起来' },
      { t: 20, to: 25, text: '大家笑了' },
    ];
    const filtered = filterQaLines(lines, { from: 0, to: 30, keywords: ['钢琴'], max: 3 });
    ok(filtered.lines.length === 3 && filtered.hits.length === 1, '窗口内保留全部行、命中单独标出');
    const capped = filterQaLines(lines, { from: 0, to: 30, keywords: ['钢琴'], max: 2 });
    ok(capped.capped === true && capped.lines.length === 2, '超过上限截到 max');
    ok(capped.lines.some((line) => line.text.includes('钢琴')), '命中行优先保留');
    const outside = filterQaLines(lines, { from: 16, to: 30, keywords: [] });
    ok(outside.lines.length === 1 && outside.lines[0].text.includes('笑'), '窗口外行被过滤');

    const index = parseIndexText([
      '# 分镜清单',
      '输入: BV1 · 时长 00:30 · 3 格 · 字幕 asr 3 句',
      'cell 1 (r1c1, image 1) = 00:00.00–00:10.00, frame@00:05.00, cuts 0; "开场白"',
      'cell 2 (r1c2, image 1) = 00:10.00–00:20.00, frame@00:15.00, cuts 2; "这里为什么好笑 哈哈哈"',
      '[00:25] 纯文本行',
    ].join('\n'));
    ok(index.cells.length === 2 && index.lines.length === 3, 'INDEX 解析出 2 格 + 3 句');
    ok(index.cells[1].cutCount === 2 && Math.abs(index.cells[1].frameAt - 15) < 0.01, 'INDEX 格子时间/cuts');
    ok(index.lines[1].text.includes('好笑'), 'INDEX 台词去掉「接上格」前缀');
    const parsedLines = parseLinesJson({ lines: [{ from: 1.5, to: 3, text: 'a', speaker: '说话人1' }, { from: 4, to: 5, text: '' }] });
    ok(parsedLines.length === 1 && parsedLines[0].speaker === '说话人1', 'LINES JSON 解析 + speaker');
    ok(parseLinesJson('not json').length === 0, '坏 LINES JSON 不抛');

    const times = pickFrameTimes({ window: { from: 0, to: 30 }, hits: [{ t: 10 }], count: 2 });
    ok(times.length === 2 && times[0] === 10 && times[1] === 20, '关键帧：命中 + 均匀补齐', JSON.stringify(times));
    ok(pickFrameTimes({ window: { from: 0, to: 30 }, count: 0 }).length === 0, 'frames=0 不出帧');
    ok(pickFrameTimes({ window: { from: 0, to: 30 }, count: 9 }).length <= 2, '关键帧最多 2 张');
  }

  // ── 4) 夹具 ──
  const board = write(path.join(INDEX_DIR, 'demo-board.jpg'), fakeJpeg(400));
  const indexA = write(path.join(INDEX_DIR, 'demo-a1-index.txt'), [
    '# 分镜清单',
    'cell 1 (r1c1, image 1) = 00:00.00–00:10.00, frame@00:05.00, cuts 0; "开场白"',
    'cell 2 (r1c2, image 1) = 00:10.00–00:20.00, frame@00:15.00, cuts 1; "这里为什么好笑 哈哈哈"',
    'cell 3 (r2c1, image 1) = 00:20.00–00:30.00, frame@00:25.00, cuts 2; "钢琴独奏"',
  ].join('\n'));
  write(path.join(SUB_DIR, 'demo-a1-lines.json'), JSON.stringify({
    source: 'asr-sensevoice',
    lines: [
      { from: 0, to: 10, text: '开场白' },
      { from: 10, to: 20, text: '这里为什么好笑 哈哈哈' },
      { from: 20, to: 30, text: '钢琴独奏' },
    ],
  }));
  const indexB = write(path.join(INDEX_DIR, 'demo-b1-index.txt'), [
    '# 分镜清单',
    'cell 1 (r1c1, image 1) = 00:00.00–00:15.00, frame@00:07.50, cuts 0; "最新记录的内容"',
  ].join('\n'));
  const localVideo = write(path.join(VIDEO_DIR, 'demo.mp4'), Buffer.from('fake video bytes for local resolve'));
  const recLocal = {
    at: '2026-12-06T01:00:00.000Z', bvid: '', title: 'demo', up: '本地', duration: 30,
    mode: 'storyboard', local: true, frames: true, index: indexA, board, sheet: board,
    subs: '', cells: 3, cellCount: 3, hasLines: true, imageBytes: 400,
  };
  const recBiliOld = {
    at: '2026-12-06T00:00:00.000Z', bvid: 'BV1oldoldold', title: '旧记录', duration: 30,
    mode: 'storyboard', local: false, index: indexA, board, cells: 3, cellCount: 3, hasLines: true,
  };
  const recBiliNew = {
    at: '2026-12-06T02:00:00.000Z', bvid: 'BV1YheXzrEAw', title: '最新那条', duration: 15,
    mode: 'storyboard', local: false, index: indexB, board, cells: 1, cellCount: 1, hasLines: true,
  };
  const recNoMaterial = {
    at: '2026-12-06T03:00:00.000Z', bvid: 'BV1nomateria', title: '空片', duration: 30,
    mode: 'meta', local: false, cells: 0, cellCount: 0, hasLines: false,
  };
  const recLong = {
    at: '2026-12-06T04:00:00.000Z', bvid: 'BV1longlongl', title: '长片', duration: 1800,
    mode: 'storyboard', local: false, cells: 2, cellCount: 2, hasLines: true,
    index: write(path.join(INDEX_DIR, 'long-c1-index.txt'), [
      '# 分镜清单',
      'cell 1 (r1c1, image 1) = 00:00.00–02:00.00, frame@01:00.00, cuts 0; "片头讲主题"',
      'cell 2 (r1c2, image 1) = 25:00.00–26:00.00, frame@25:30.00, cuts 0; "很晚才出现的内容"',
    ].join('\n')),
    board: write(path.join(INDEX_DIR, 'long-board.jpg'), fakeJpeg(500)),
  };

  const extractFrame = ({ at, out }) => {
    write(out, fakeJpeg(300 + Math.round(at)));
    return { ok: true };
  };

  // ── 5) 观看历史：没有 / 本地 / 最近一条 ──
  {
    writeHistory([recLocal]);
    const missing = await buildQaEvidence({ source: 'BV1zzzzzzzzz', question: '第1分钟', frames: 0 });
    ok(missing.ok === false && missing.code === 'QA_NO_HISTORY', '没有观看记录 → QA_NO_HISTORY');
    ok(/video watch/.test(missing.hint), '无历史 hint 引导先看一遍');

    const local = await buildQaEvidence({ source: 'demo.mp4', question: '这里为什么好笑', frames: 2, deps: { extractFrame } });
    ok(local.ok === true && local.source.kind === 'local' && local.source.name === 'demo.mp4', '本地文件按文件名匹配历史');
    ok(local.lines.length === 3 && local.scenes.length === 3, '证据含台词与场景切点');
    ok(local.window.from === 0 && local.window.to === 30, '关键词命中后窗口覆盖 0–30');
    ok(local.frames.length === 2 && local.frames.every((frame) => isInsideQaRoot(frame.path)), '本地片抽 2 帧且都在 qa 根内');
    ok(local.frames.some((frame) => /frame-00-10\.jpg$/.test(frame.path)), '帧文件名带时间码');
    ok(local.stats.material.hasFrames && local.stats.material.hasLines, 'material 标记有帧/有行');
    ok(local.hints.some((hint) => /关键词命中收窄/.test(hint)), '提示按关键词收窄');
    ok(fs.existsSync(qaCacheFile()), '证据缓存已写 cache.json');

    writeHistory([recBiliOld, recBiliNew]);
    const newest = await buildQaEvidence({ source: 'BV1YheXzrEAw', question: '最新记录说了什么', frames: 0 });
    ok(newest.ok === true && newest.title === '最新那条', '取同一片源最近一条记录');
    ok(newest.lines.some((line) => line.text.includes('最新记录')), '最近记录的行被选中');

    // 两条不同本地片在 30 分钟内：展示去重会把它们并成一条，问答必须按原始记录匹配。
    writeHistory([recLocal, { ...recLocal, at: '2026-12-06T01:10:00.000Z', title: 'other', duration: 10, index: indexB, cellCount: 1, cells: 1 }]);
    const otherLocal = await buildQaEvidence({ source: 'other.mp4', question: '讲了什么', frames: 0, noCache: true });
    ok(otherLocal.ok === true && otherLocal.title === 'other', '多个本地片按文件名匹配到正确记录');
    ok(otherLocal.lines.some((line) => line.text.includes('最新记录')), '本地片取它自己的清单');

    writeHistory([recLocal]);

    writeHistory([recLocal]);
    const byBvid = await buildQaEvidence({ source: 'BV1YheXzrEAw', question: 'x', frames: 0 });
    ok(byBvid.ok === false && byBvid.code === 'QA_NO_HISTORY', 'B站 片没有记录 → QA_NO_HISTORY');
  }

  // ── 6) 窗口 / 关键词 / 坏时间 / 无材料 ──
  {
    writeHistory([recLocal]);
    const explicit = await buildQaEvidence({ source: 'demo.mp4', question: '讲讲', from: '00:00', to: '00:15', frames: 0 });
    ok(explicit.ok === true && explicit.lines.length === 2, '--from/--to 收窄到 2 句', String(explicit.lines.length));
    ok(explicit.window.from === 0 && explicit.window.to === 15, '--from/--to 进窗口');

    const keyword = await buildQaEvidence({ source: 'demo.mp4', question: '钢琴', frames: 0 });
    ok(keyword.ok === true && keyword.lines.some((line) => line.text.includes('钢琴')), '关键词命中「钢琴」');
    ok(!keyword.lines.some((line) => line.text.includes('开场白')), '关键词窗口外的开场白被排除');

    const bad = await buildQaEvidence({ source: 'demo.mp4', question: '看看', from: 'abc', frames: 0 });
    ok(bad.ok === false && bad.code === 'QA_BAD_TIME', '坏 --from → QA_BAD_TIME');

    const emptyQuestion = await buildQaEvidence({ source: 'demo.mp4', question: '  ', frames: 0 });
    ok(emptyQuestion.ok === false && emptyQuestion.code === 'QA_QUESTION', '空问题 → QA_QUESTION');

    writeHistory([recNoMaterial]);
    const noMaterial = await buildQaEvidence({ source: 'BV1nomateria', question: '讲什么', frames: 0 });
    ok(noMaterial.ok === true && noMaterial.lines.length === 0 && noMaterial.scenes.length === 0 && noMaterial.frames.length === 0,
      '无材料仍回 ok 证据包（由宿主判 QA_NO_MATERIALS）');
    writeHistory([recLocal]);
  }

  // ── 7) 长片默认前 20 分钟 ──
  {
    writeHistory([recLong]);
    const long = await buildQaEvidence({ source: 'BV1longlongl', question: '整体讲讲', frames: 0 });
    ok(long.ok === true && long.window.from === 0 && long.window.to === 1200, '长片无关键词 → 前 20 分钟');
    ok(long.lines.some((line) => line.text.includes('片头')), '长片片头行在证据里');
    ok(!long.lines.some((line) => line.text.includes('很晚')), '长片 25 分钟后的行不在默认窗口');
    ok(long.hints.some((hint) => /前 20 分钟/.test(hint)), '长片提示可 --from/--to');
    ok(long.lines.length <= QA_MAX_LINES && long.scenes.length <= 200, '行/切点不爆');
  }

  // ── 8) 分镜图兜底（没有本地片）──
  {
    writeHistory([recBiliOld]);
    const sheet = await buildQaEvidence({ source: 'BV1oldoldold', question: '分镜图兜底A', frames: 2, noCache: true });
    ok(sheet.ok === true && sheet.frames.length === 1, '没有本地片 → 分镜图只回 1 张');
    ok(sheet.frames[0].kind === 'sheet' && isInsideQaRoot(sheet.frames[0].path), '分镜图复制进 qa 根');
    ok(sheet.hints.some((hint) => /分镜图，不是单帧/.test(hint)), '提示这是分镜图不是单帧');

    writeHistory([{ ...recBiliOld, board: '', sheet: '' }]);
    const none = await buildQaEvidence({ source: 'BV1oldoldold', question: '分镜图兜底B', frames: 2, noCache: true });
    ok(none.ok === true && none.frames.length === 0, '没有片/图 → 0 帧');
    ok(none.hints.some((hint) => /抽不了关键帧/.test(hint)), '0 帧给原因');
    writeHistory([recLocal]);
  }

  // ── 9) 证据缓存 / 7 天 / no-cache ──
  {
    writeHistory([recLocal]);
    const args = { source: 'demo.mp4', question: '缓存命中测试', frames: 0 };
    const first = await buildQaEvidence(args);
    const second = await buildQaEvidence(args);
    ok(first.ok && second.ok && second.cached === true, '第二次命中证据缓存');
    ok(JSON.stringify(first.lines) === JSON.stringify(second.lines), '缓存命中行一致');
    const cacheRaw = fs.readFileSync(qaCacheFile(), 'utf8');
    ok(cacheRaw.length < 20000 && !cacheRaw.includes('base64') && !/"data"\s*:/.test(cacheRaw), '缓存只存摘要不存大图');

    const expired = await buildQaEvidence({ ...args, now: () => Date.now() + 8 * 24 * 3600 * 1000 });
    ok(expired.ok === true && expired.cached === false, '缓存 7 天过期');
    const noCache = await buildQaEvidence({ ...args, noCache: true });
    ok(noCache.ok === true && noCache.cached === false, '--no-cache 不读缓存');

    const sameKey = qaEvidenceKey({ source: 'demo.mp4', question: 'q', from: 0, to: 10, frames: 2 });
    const sameKey2 = qaEvidenceKey({ source: 'demo.mp4', question: 'q', from: 0, to: 10, frames: 2 });
    const otherKey = qaEvidenceKey({ source: 'demo.mp4', question: 'q', from: 0, to: 10, frames: 1 });
    ok(sameKey === sameKey2 && sameKey !== otherKey, '证据 key = source+question+from+to+frames');
  }

  // ── 10) FRAME 回图规则 ──
  {
    const frameA = write(path.join(qaRoot(), 'test', 'frame-00-10.jpg'), fakeJpeg(500));
    const frameB = write(path.join(qaRoot(), 'test', 'frame-00-20.jpg'), fakeJpeg(600));
    const frameC = write(path.join(qaRoot(), 'test', 'frame-00-30.jpg'), fakeJpeg(700));
    const outside = write(path.join(DATA, 'outside-frame.jpg'), fakeJpeg(100));
    const lines = parseImageLines([`FRAME: ${frameA}`, `SUBS: ${frameB}`, `FRAME: ${frameA}`].join('\n'));
    ok(lines.length === 2 && lines[0].kind === 'FRAME', 'FRAME 行被识别（重复路径只留一次）');
    const out = collectWatchImages({
      stdout: [`FRAME: ${frameA}`, `FRAME: ${frameB}`, `FRAME: ${frameC}`, `FRAME: ${outside}`].join('\n'),
      roots: [qaRoot()],
      limits: { maxImages: 2, maxBytes: 1024 * 1024 },
    });
    ok(out.images.length === 2 && out.images.every((image) => image.kind === 'FRAME'), 'FRAME 最多 2 张');
    ok(out.images[0].mimeType === 'image/jpeg', 'FRAME 魔数校验');
    ok(out.notes.some((note) => /最多 2 张/.test(note)), '第 3 张给说明');
    const blocked = collectWatchImages({ stdout: `FRAME: ${outside}`, roots: [qaRoot()] });
    ok(blocked.rejected.some((item) => /缓存根/.test(item.reason)), 'qa 根外的 FRAME 拒绝');
    const roots = await resolveVideoShotsRoots();
    ok(roots.some((root) => /[\\/]video[\\/]qa$/.test(root)), '回图根包含 video/qa');
    ok(VIDEO_CLI_COMMANDS.includes('ask'), 'video_cli 白名单含 ask');
    ok(VIDEO_CLI_TIMEOUTS.ask === 180000 && VIDEO_CLI_TIMEOUTS.max === 420000, 'ask 超时 180s / 上限 420s');
  }

  // ── 11) CLI 参数 / 人话输出 ──
  {
    const bili = parseAskArgs(['BV1YheXzrEAw', '第3分钟为什么笑']);
    ok(bili.ok === true && bili.kind === 'bili' && bili.question === '第3分钟为什么笑' && bili.frames === 2, 'CLI 解析 BV + 问题');
    const local = parseAskArgs(['--local', 'demo.mp4', '这里为什么好笑', '--from', '00:00', '--to', '00:20', '--frames', '1', '--json', '--no-cache']);
    ok(local.ok === true && local.kind === 'local' && local.from === '00:00' && local.to === '00:20'
      && local.frames === 1 && local.json === true && local.noCache === true, 'CLI 解析 --local/--from/--to/--frames/--json/--no-cache');
    const capped = parseAskArgs(['BV1YheXzrEAw', 'q', '--frames', '9']);
    ok(capped.ok === true && capped.frames === 2 && capped.framesCapped === true, '--frames 超过 2 夹到 2');
    const noQuestion = parseAskArgs(['BV1YheXzrEAw']);
    ok(noQuestion.ok === false && noQuestion.code === 'QA_ARGS', '缺问题 → QA_ARGS');
    const badTime = parseAskArgs(['BV1YheXzrEAw', 'q', '--from', 'abc']);
    ok(badTime.ok === false && badTime.code === 'QA_BAD_TIME', 'CLI 坏时间 → QA_BAD_TIME');
    const plainFile = parseAskArgs(['demo.mp4', 'q']);
    ok(plainFile.ok === false && plainFile.code === 'QA_ARGS', '本地文件名必须加 --local');

    writeHistory([recLocal]);
    const human = await buildQaEvidence({ source: 'demo.mp4', question: '这里为什么好笑', frames: 1, deps: { extractFrame } });
    const text = formatAskHuman(human);
    ok(/找到 \d+ 句 \/ \d+ 个切点 \/ 1 张图/.test(text), '人话输出首行摘要');
    ok(text.includes('LINES:') && text.includes('[00:10]'), '人话输出 LINES 与时间码');
    ok(/FRAME: .+\.jpg/.test(text) && text.includes('STATS: chars='), '人话输出 FRAME/STATS');
    ok(!/答案：|ANSWER/.test(text), 'CLI 不输出答案');
  }

  // ── 12) 宿主回答（mock modelComplete）──
  const sidecarStub = {
    localStatus: () => ({}),
    health: async () => ({ ok: false }),
    start: async () => ({ ok: false }),
    stop: async () => ({ ok: true }),
    post: async () => ({ ok: false }),
  };
  function makeService({ modelComplete = null } = {}) {
    return createVideoService({
      stateDir: path.join(DATA, 'state'),
      QQBOT_ROOT: ROOT,
      readUnified: () => ({ config: {} }),
      saveUnified: () => ({}),
      fileStamp: () => null,
      isStale: () => false,
      execFile: () => {},
      fetchImpl: async () => { throw new Error('no network in test'); },
      sidecar: sidecarStub,
      modelComplete,
      now: () => Date.now(),
    });
  }
  {
    writeHistory([recLocal]);
    const calls = [];
    const modelComplete = {
      complete: async (opts) => {
        calls.push(opts);
        return '结论：她在第 10 秒笑了一下 [00:10]；材料里没有更多。';
      },
      resolveModel: () => ({ provider: 'mock', model: 'mock-video' }),
    };
    const service = makeService({ modelComplete });
    const answer = await service.ask({ source: 'demo.mp4', question: '这里为什么好笑', frames: 0 });
    ok(answer.ok === true && answer.answer.includes('[00:10]'), '宿主 ask 返回答案');
    ok(answer.citations.includes('00:10') && answer.usedFrames === 0, '答案引用 [00:10]；页面不把帧塞给模型');
    ok(answer.model === 'mock-video', '答案带模型名');
    ok(calls.length === 1, '正常只调一次模型');
    const call = calls[0];
    ok(call.system === VIDEO_QA_SYSTEM, '宿主用同一套 VIDEO_QA_SYSTEM');
    ok(call.maxTokens === 800 && call.temperature === 0.2 && call.task === 'videoQa', '宿主参数 maxTokens=800 / temp=0.2 / task=videoQa');
    ok(call.user.includes('[00:10]') && call.user.includes('这里为什么好笑'), 'user 证据带时间码与台词');
    ok(!call.user.includes('FRAME:') && !call.user.includes(DATA) && !call.user.includes(':\\\\'), 'user 证据不塞帧路径');
    ok(call.system.includes('材料里没有') && call.system.includes('[mm:ss]') && call.system.includes('不猜') && call.system.includes('400'), 'system 写死只依据材料/带时间码/不编/≤400 字');

    const cached = await service.ask({ source: 'demo.mp4', question: '这里为什么好笑', frames: 0 });
    ok(cached.ok === true && cached.cached === true && calls.length === 1, '答案缓存命中不再烧模型');
    const fresh = await service.ask({ source: 'demo.mp4', question: '这里为什么好笑', frames: 0, noCache: true });
    ok(fresh.ok === true && calls.length === 2, '--no-cache 重新调模型');

    const unavailable = await makeService({ modelComplete: null }).ask({ source: 'demo.mp4', question: '模型不可用测试', frames: 0 });
    ok(unavailable.ok === false && unavailable.code === 'VIDEO_QA_MODEL' && unavailable.hint, '模型不可用 → VIDEO_QA_MODEL + hint');

    const budget = await makeService({
      modelComplete: {
        complete: async () => { throw Object.assign(new Error('额度到顶'), { code: 'MODEL_BUDGET', hint: '调高额度' }); },
      },
    }).ask({ source: 'demo.mp4', question: '预算测试', frames: 0 });
    ok(budget.ok === false && budget.code === 'VIDEO_QA_BUDGET' && /额度/.test(budget.hint), '预算不足 → VIDEO_QA_BUDGET');

    const empty = await makeService({ modelComplete: { complete: async () => '' } })
      .ask({ source: 'demo.mp4', question: '空返回测试', frames: 0 });
    ok(empty.ok === false && empty.code === 'VIDEO_QA_EMPTY', '空返回 → VIDEO_QA_EMPTY');

    const sanitized = await makeService({
      modelComplete: { complete: async () => '路径 D:\\secret\\a.mp4 不该出现 [00:10]' },
    }).ask({ source: 'demo.mp4', question: '脱敏测试', frames: 0 });
    ok(sanitized.ok === true && !sanitized.answer.includes('D:\\secret'), '答案里的本机路径被脱敏');
    ok(sanitizeQaAnswer('x'.repeat(500)).length <= 400, '答案截到 ≤400 字');

    writeHistory([recNoMaterial]);
    let noMaterialCalls = 0;
    const noMaterial = await makeService({
      modelComplete: { complete: async () => { noMaterialCalls += 1; return '不该调用'; } },
    }).ask({ source: 'BV1nomateria', question: '讲什么', frames: 0 });
    ok(noMaterial.ok === false && noMaterial.code === 'QA_NO_MATERIALS', '无材料 → QA_NO_MATERIALS');
    ok(noMaterialCalls === 0, '无材料不调模型');
    writeHistory([recLocal]);

    ok(extractQaCitations('a [00:10] b [01:05] c [00:10]').join(',') === '00:10,01:05', '引用正则去重');
    ok(fs.existsSync(path.join(DATA, 'video', 'qa', 'answers.json')), '答案缓存文件已写');
  }

  // ── 13) 路由校验 + 静态接线 ──
  {
    const routeCalls = [];
    const post = async (body) => {
      routeCalls.length = 0;
      const h = createVideoHandler({
        json: (res, status, payload) => routeCalls.push({ status, body: payload }),
        readBody: async () => body,
        video: { status: async () => ({ ok: true }), ask: async (args) => ({ ok: true, answer: 'x', args }) },
      });
      await h({ method: 'POST' }, {}, { searchParams: new URLSearchParams() });
      return routeCalls[0];
    };
    const missing = await post({ action: 'ask', question: 'q' });
    ok(missing.status === 400 && missing.body.code === 'VIDEO_QA_SOURCE', '路由缺 source → 400 VIDEO_QA_SOURCE');
    const longSource = await post({ action: 'ask', source: 'x'.repeat(201), question: 'q' });
    ok(longSource.status === 400 && longSource.body.code === 'VIDEO_QA_SOURCE', '路由 source >200 → 400');
    const noQuestion = await post({ action: 'ask', source: 'demo.mp4' });
    ok(noQuestion.status === 400 && noQuestion.body.code === 'VIDEO_QA_QUESTION', '路由缺 question → 400');
    const longQuestion = await post({ action: 'ask', source: 'demo.mp4', question: 'q'.repeat(501) });
    ok(longQuestion.status === 400 && longQuestion.body.code === 'VIDEO_QA_QUESTION', '路由 question >500 → 400');
    const good = await post({ action: 'ask', source: 'demo.mp4', question: 'q' });
    ok(good.status === 200 && good.body.ok === true && good.body.answer === 'x', '路由正常 ask 透传');
    ok(!JSON.stringify(routeCalls).includes('token') && !JSON.stringify(routeCalls).includes('key='), '路由响应不含 token/key');

    const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
    ok(/command === 'watch' \|\| command === 'ask'/.test(mcp), 'MCP ask 走回图分支');
    ok(/command === 'ask' \? 180000/.test(mcp), 'MCP ask 默认 180s');
    ok(mcp.includes('已在上下文里，不用 read_image'), 'MCP 回图后注明不用 read_image');

    const videoMjs = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'video.mjs'), 'utf8');
    ok(/ask: \['commands\/video-ask\.mjs'/.test(videoMjs), 'video.mjs map 含 ask');
    ok(videoMjs.includes('不生成答案'), 'video.mjs help 写清只产证据');

    const prompts = readPromptSource();
    ok((prompts.match(/video_cli ask/g) ?? []).length >= 2, '主循环/B站 清单都加 video_cli ask');

    const { findSegmentDef } = await import('../src/prompt-modules.js');
    ok(String(findSegmentDef('main-checklist')?.factoryBody).includes('video_cli ask'), 'main-checklist 出厂含 ask');
    ok(String(findSegmentDef('bili-checklist')?.factoryBody).includes('video_cli ask'), 'bili-checklist 出厂含 ask');
  }
} finally {
  console.log(`临时数据根：${DATA}`);
  if (DATA.startsWith(TMP_GUARD)) {
    fs.rmSync(DATA, { recursive: true, force: true });
  } else {
    console.error(`拒绝删除越界临时目录：${DATA}`);
  }
}

if (process.exitCode) {
  console.error(`\n❌ test-video-qa 失败（通过 ${passed} 项）`);
} else {
  console.log(`\n✅ test-video-qa: ${passed} 项断言通过`);
}
