// P54-R9：说话人分离（CLI 两种输出解析/归一顺序/重叠分配/缓存/错误码/人数参数）。
// 纯函数 + 临时根；不碰真实 data/、不下载模型。真实双人样片只在模型存在且给了 DIARIZE_SAMPLE 时跑。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const {
  DIARIZE_VERSION, DIARIZE_CACHE_TTL_MS,
  parseDiarizationOutput, normalizeDiarizationSegments, speakerSpans, speakersLine,
  assignSpeakers, diarizeCacheKey, readDiarizeCache, writeDiarizeCache,
  diarizeCacheDir, ensureDiarizeCacheDir, diarizeModelPaths, diarizeBin, diarizeWav,
} = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/diarize.mjs');
const { parseListenArgs, runListen } = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/listen.mjs');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-diarize-'));
function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

try {
  // ── 1) 两种 CLI 输出格式 + 噪声 ───────────────────────────────────────────
  const a = parseDiarizationOutput('1.583 -- 3.406 speaker_00\n4.402 -- 6.460 speaker_00\n9.346 -- 11.472 speaker_01');
  ok(a.ok === true && a.segments.length === 3, 'speaker_NN / start -- end 解析 3 段');
  ok(a.segments[0].start === 1.583 && a.segments[0].end === 3.406 && a.segments[0].rawSpeaker === '00', 'start/end/rawSpeaker 正确');
  const b = parseDiarizationOutput('0.000-1.500 spk0\n1.500 - 2.000 spk1');
  ok(b.ok === true && b.segments.length === 2 && b.segments[1].rawSpeaker === '01', 'spk0 / start-end 解析');
  const noise = parseDiarizationOutput([
    'OfflineSpeakerDiarizationConfig(...)',
    'progress 10%',
    'Duration : 16.000 s',
    '1.0 -- 2.0 speaker_00',
    'Elapsed seconds: 1.2 s',
  ].join('\n'));
  ok(noise.ok === true && noise.segments.length === 1, '忽略 config/progress/Duration 噪声');
  const reversed = parseDiarizationOutput('2.0 -- 3.0 speaker_01\n1.0 -- 2.0 speaker_00');
  ok(reversed.ok === true && reversed.segments[0].start === 1, '解析后按 start 排序');
  const empty = parseDiarizationOutput('Started\nprogress 100%');
  ok(empty.ok === false && empty.code === 'DIARIZE_EMPTY', '没有段 → DIARIZE_EMPTY');
  const unparseable = parseDiarizationOutput('speaker_00 but no valid times');
  ok(unparseable.ok === false && unparseable.code === 'DIARIZE_PARSE', '有 speaker 但无合法时间 → DIARIZE_PARSE');
  const badTime = parseDiarizationOutput('5.0 -- 3.0 speaker_00');
  ok(badTime.ok === false && badTime.code === 'DIARIZE_PARSE', 'end<=start 被丢弃 → DIARIZE_PARSE');

  // ── 2) 归一顺序 / 跨度 / 一行 ─────────────────────────────────────────────
  const raw = [
    { start: 0, end: 2, rawSpeaker: '01' },
    { start: 2, end: 4, rawSpeaker: '00' },
    { start: 4, end: 6, rawSpeaker: '01' },
  ];
  const norm = normalizeDiarizationSegments(raw);
  ok(norm.ok === true && norm.speakers.length === 2, '归一两个说话人');
  ok(norm.segments[0].speaker === '说话人1' && norm.segments[0].rawSpeaker === '01', '按首次出现归一（01→说话人1）');
  ok(norm.segments[1].speaker === '说话人2' && norm.segments[2].speaker === '说话人1', '同一 raw 保持同一编号');
  const spans = speakerSpans(norm.segments);
  ok(spans.length === 2 && spans[0].speaker === '说话人1' && spans[0].start === 0 && spans[0].end === 6, 'speakerSpans 合并跨度');
  ok(speakersLine(norm.segments) === '说话人1 0:00.0–0:06.0 / 说话人2 0:02.0–0:04.0', 'speakersLine 字形', speakersLine(norm.segments));
  ok(DIARIZE_VERSION === 1 && DIARIZE_CACHE_TTL_MS === 7 * 24 * 60 * 60 * 1000, '缓存版本/7 天 TTL');

  // ── 3) assignSpeakers：重叠最大 / 最后一行 +3s / <0.15s 空 / 并列保持上一个 ──
  const lines = [{ from: 0, to: 2, text: '甲' }, { from: 2, to: 4, text: '乙' }];
  const segments = [
    { start: 0, end: 2, speaker: '说话人1' },
    { start: 2, end: 4, speaker: '说话人2' },
  ];
  const assigned = assignSpeakers(lines, segments);
  ok(assigned[0].speaker === '说话人1' && assigned[1].speaker === '说话人2', '按重叠最大分配');
  ok(assigned[0].text === '甲' && assigned[1].text === '乙', '保留原文/时间字段');
  const tail = assignSpeakers([{ from: 10, to: 11, text: '尾' }], [{ start: 12, end: 14, speaker: '说话人1' }]);
  ok(tail[0].speaker === '说话人1', '最后一行按 +3s 尾巴命中');
  const tooShort = assignSpeakers([{ from: 0, to: 1, text: '短' }], [{ start: 0, end: 0.1, speaker: '说话人1' }]);
  ok(tooShort[0].speaker === '', '重叠 <0.15s → 空');
  const tie = assignSpeakers(
    [{ from: 0, to: 10, text: '甲' }, { from: 10, to: 20, text: '乙' }, { from: 20, to: 21, text: '丙' }],
    [
      { start: 0, end: 10, speaker: '说话人1' },
      { start: 10, end: 15, speaker: '说话人2' },
      { start: 15, end: 20, speaker: '说话人1' },
    ],
  );
  ok(tie[0].speaker === '说话人1' && tie[1].speaker === '说话人1', '并列保持上一行 speaker');
  const noSegments = assignSpeakers([{ from: 0, to: 100, text: 'x' }], []);
  ok(noSegments[0].speaker === '', '没有分离段 → 空 speaker');

  // ── 4) listen 参数：默认跟随配置 / --speakers 强开 / --no-speakers 强关 ─────
  const pDefault = parseListenArgs(['BV1xx411c7mD']);
  ok(pDefault.ok === true && pDefault.speakers === null, '--speakers 默认 null（跟随配置）');
  ok(parseListenArgs(['BV1xx411c7mD', '--speakers']).speakers === true, '--speakers 强开');
  ok(parseListenArgs(['BV1xx411c7mD', '--no-speakers']).speakers === false, '--no-speakers 强关');
  ok(parseListenArgs(['BV1xx411c7mD', '--speakers', '--no-speakers']).speakers === false, '后给的关优先');
  ok(parseListenArgs(['BV1xx411c7mD', '--no-speakers', '--speakers']).speakers === true, '后给的开优先');
  ok(parseListenArgs(['BV1xx411c7mD', '--speakers=x']).ok === false, '--speakers 不接受值');

  // ── 4) 缓存目录/命中/损坏/过期 ────────────────────────────────────────────
  process.env.GENZAI_DATA_HOME = TMP;
  ok(diarizeCacheDir() === path.join(TMP, 'video', 'asr', 'speakers'), '默认缓存 <数据根>/video/asr/speakers');
  const cacheDir = path.join(TMP, 'speakers');
  ensureDiarizeCacheDir(cacheDir);
  const wavA = write(path.join(TMP, 'a.wav'), 'wav-bytes-a');
  const wavB = write(path.join(TMP, 'b.wav'), 'wav-bytes-b');
  const modelA = write(path.join(TMP, 'model-a.onnx'), 'm');
  const modelB = write(path.join(TMP, 'model-b.onnx'), 'm2');
  const old = new Date(Date.now() - 10_000);
  const fresh = new Date(Date.now() - 5_000);
  fs.utimesSync(modelA, old, old);
  fs.utimesSync(modelB, fresh, fresh);
  const k1 = diarizeCacheKey({ wav: wavA, model: modelA, embedding: modelA, numSpeakers: 0 });
  const k2 = diarizeCacheKey({ wav: wavA, model: modelA, embedding: modelA, numSpeakers: 2 });
  const k3 = diarizeCacheKey({ wav: wavB, model: modelA, embedding: modelA, numSpeakers: 0 });
  ok(/^[0-9a-f]{40}$/.test(k1) && k1 !== k2, '缓存 key 随人数变化');
  ok(k1 !== k3, '缓存 key 随 wav 变化');
  const k4 = diarizeCacheKey({ wav: wavA, model: modelB, embedding: modelA, numSpeakers: 0 });
  ok(k1 !== k4, '缓存 key 随模型 mtime 变化');
  const t0 = () => Date.parse('2026-12-06T03:00:00Z');
  const wrote = writeDiarizeCache(k1, { segments: norm.segments, ms: 12, model: 'm' }, { dir: cacheDir, now: t0 });
  ok(wrote.ok === true, '写缓存');
  const hit = readDiarizeCache(k1, { dir: cacheDir, now: () => t0() + 1000 });
  ok(hit.hit === true && hit.entry.segments.length === 3 && hit.entry.ms === 12, '缓存命中/字段完整');
  const expired = readDiarizeCache(k1, { dir: cacheDir, now: () => t0() + DIARIZE_CACHE_TTL_MS + 1 });
  ok(expired.hit === false && expired.expired === true, '超过 7 天 → 过期 miss');
  write(path.join(cacheDir, `${k1}.json`), '{broken');
  const corrupt = readDiarizeCache(k1, { dir: cacheDir, now: t0 });
  ok(corrupt.hit === false && corrupt.corrupt === true, '损坏缓存 → miss');
  const badKey = readDiarizeCache('not-a-sha1', { dir: cacheDir });
  ok(badKey.hit === false && /sha1/.test(badKey.error), '非 sha1 key 拒绝');

  // ── 5) diarizeWav：参数/错误码/缓存（假 CLI）────────────────────────────
  const fakeRoot = path.join(TMP, 'video-root');
  const bin = diarizeBin({ root: fakeRoot });
  const paths = diarizeModelPaths({ root: fakeRoot });
  write(bin, 'fake-exe');
  write(paths.segmentation, 'seg');
  write(paths.embedding, 'emb');
  const calls = [];
  const spawnOk = (binArg, argsArg) => {
    calls.push(argsArg);
    return {
      status: 0,
      stdout: '1.0 -- 2.0 speaker_00\n2.5 -- 3.5 speaker_01\n',
      stderr: 'progress 100%',
    };
  };
  const first = diarizeWav({ wav: wavA, root: fakeRoot, numSpeakers: 2, cache: true, cacheDir, spawnSyncImpl: spawnOk, now: t0 });
  ok(first.ok === true && first.segments.length === 2 && first.speakers.length === 2, '假 CLI 成功解析 2 段/2 人');
  ok(calls[0].some((arg) => arg === '--clustering.num-clusters=2') && !calls[0].some((arg) => arg.includes('cluster-threshold')), '已知人数用 num-clusters');
  ok(calls[0].some((arg) => arg.includes('--segmentation.pyannote-model=')) && calls[0].some((arg) => arg.includes('--embedding.model=')), '传分割/嵌入模型路径');
  const second = diarizeWav({ wav: wavA, root: fakeRoot, numSpeakers: 2, cache: true, cacheDir, spawnSyncImpl: () => { throw new Error('不应再调用'); }, now: () => t0() + 5000 });
  ok(second.ok === true && second.cached === true, '第二次命中缓存不再跑 CLI');
  const auto = diarizeWav({ wav: wavB, root: fakeRoot, numSpeakers: 0, cache: false, cacheDir, spawnSyncImpl: spawnOk, now: t0 });
  ok(auto.ok === true && calls[1].some((arg) => arg === '--clustering.cluster-threshold=0.9'), '未知人数用 threshold=0.9');

  const noWav = diarizeWav({ wav: path.join(TMP, 'nope.wav'), root: fakeRoot, cache: false });
  ok(noWav.ok === false && noWav.code === 'DIARIZE_MODEL', '缺 wav → DIARIZE_MODEL');
  const noBin = diarizeWav({ wav: wavA, root: path.join(TMP, 'no-root'), cache: false });
  ok(noBin.ok === false && noBin.code === 'DIARIZE_MODEL' && /install-video-env/.test(noBin.hint), '缺 CLI/模型 → DIARIZE_MODEL + hint');
  const runFail = diarizeWav({
    wav: wavA, root: fakeRoot, cache: false, spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: 'boom\n' }),
  });
  ok(runFail.ok === false && runFail.code === 'DIARIZE_RUN', 'CLI 退出非 0 → DIARIZE_RUN');
  const parseFail = diarizeWav({
    wav: wavA, root: fakeRoot, cache: false, spawnSyncImpl: () => ({ status: 0, stdout: 'speaker_00 without times', stderr: '' }),
  });
  ok(parseFail.ok === false && parseFail.code === 'DIARIZE_PARSE', '无法解析 → DIARIZE_PARSE');

  // ── 6) listen 接入：SPEAKERS 行 / 时间轴前缀 / JSON speaker / 失败不阻断 ──
  {
    const tempDir = path.join(TMP, 'listen-temp');
    fs.mkdirSync(tempDir, { recursive: true });
    const fakeSrc = {
      kind: 'file', id: 'x', title: '双人样片', owner: '本地', duration: 20,
      video: { kind: 'file', file: 'x.mp4' }, meta: {},
    };
    const diarSegments = [
      { start: 0, end: 10, speaker: '说话人1' },
      { start: 10, end: 20, speaker: '说话人2' },
    ];
    const baseDeps = {
      requireFfmpeg: () => 'ffmpeg',
      resolveSource: async () => ({ ok: true, src: fakeSrc }),
      transcribe: async () => ({
        ok: true, provider: 'local-sensevoice', model: 'SenseVoiceSmall-int8', text: '甲乙',
        segments: [{ from: 0, to: 9, text: '甲' }, { from: 10, to: 19, text: '乙' }], lang: 'zh', ms: 100,
      }),
      readMusicConfig: () => ({ config: { speakers: { enabled: false, maxSpeakers: 2 } } }),
      extractWav: ({ outPath }) => ({ ok: true, outPath, bytes: 100 }),
      diarize: async () => ({ ok: true, segments: diarSegments, speakers: ['说话人1', '说话人2'], ms: 5, cached: false }),
      makeTempDir: () => tempDir,
      cleanupTempDir: () => ({ ok: true }),
    };
    const human = await runListen({ argv: ['--local', 'x.mp4', '--speakers'], deps: baseDeps });
    const all = human.text.join('\n');
    ok(human.ok === true && human.exitCode === 0, 'listen --speakers 不失败');
    ok(all.includes('SPEAKERS: 说话人1 0:00.0–0:10.0 / 说话人2 0:10.0–0:20.0'), '输出 SPEAKERS 行', all);
    ok(all.includes('[说话人1] 甲') && all.includes('[说话人2] 乙'), '时间轴行加说话人前缀');
    const jsonRun = await runListen({ argv: ['--local', 'x.mp4', '--speakers', '--json'], deps: baseDeps });
    const payload = JSON.parse(jsonRun.text[0]);
    ok(payload.segments[0].speaker === '说话人1' && payload.segments[1].speaker === '说话人2', 'JSON 行带 speaker');
    ok(payload.speakers.ok === true && payload.speakers.speakers.length === 2, 'JSON speakers 状态');
    const offRun = await runListen({ argv: ['--local', 'x.mp4', '--no-speakers', '--json'], deps: baseDeps });
    ok(!('speakers' in JSON.parse(offRun.text[0])), '--no-speakers 不输出 speakers');
    const configOnDeps = { ...baseDeps, readMusicConfig: () => ({ config: { speakers: { enabled: true, maxSpeakers: 0 } } }) };
    const configOn = await runListen({ argv: ['--local', 'x.mp4', '--json'], deps: configOnDeps });
    ok(JSON.parse(configOn.text[0]).speakers?.ok === true, '未给 flag 时跟随 music.speakers.enabled');
    const failDeps = { ...baseDeps, diarize: async () => ({ ok: false, code: 'DIARIZE_EMPTY', error: '没有段', hint: '换一段' }) };
    const failRun = await runListen({ argv: ['--local', 'x.mp4', '--speakers'], deps: failDeps });
    ok(failRun.ok === true && failRun.exitCode === 0, '分离失败不阻断 listen');
    ok(failRun.text.join('\n').includes('SPEAKERS: 分离失败（DIARIZE_EMPTY：没有段）；台词照常'), '分离失败给中性 SPEAKERS 文案');
    ok(failRun.errors.some((line) => /DIARIZE_EMPTY/.test(line)), '分离失败留可读错误');
  }

  // ── 6) 真实双人样片（模型存在且给 DIARIZE_SAMPLE 才跑；不写真实 data/）────
  const realRoot = process.env.GENZAI_VIDEO_ROOT || '<本机路径>';
  const realPaths = diarizeModelPaths({ root: realRoot });
  const sample = String(process.env.DIARIZE_SAMPLE || '');
  if (sample && fs.existsSync(sample) && fs.existsSync(realPaths.segmentation) && fs.existsSync(realPaths.embedding)) {
    const real = diarizeWav({ wav: sample, root: realRoot, numSpeakers: 2, cache: false });
    ok(real.ok === true && real.segments.length >= 1, `真实样片分离成功（${real.segments?.length || 0} 段）`, JSON.stringify(real));
    ok(real.speakers.length >= 1, `真实样片说话人数（${real.speakers?.length || 0}）`);
    console.log(`  真实样片：${real.speakers.length} 人 / ${real.segments.length} 段 / ${real.ms}ms`);
  } else {
    console.log('  （跳过真实样片：未设 DIARIZE_SAMPLE 或模型未安装）');
  }
} finally {
  console.log(`将删除临时目录：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-diarize: ${passed} 项断言通过`);
