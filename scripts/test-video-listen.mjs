// P53-R7：`video listen` 参数/输出/错误码（假取源 + 假 ASR；不联网、不跑 ffmpeg）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-listen-'));
assert.ok(TMP.startsWith(path.join(os.tmpdir(), 'genzai-video-listen-')));
process.env.GENZAI_DATA_HOME = TMP;

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const listen = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/listen.mjs');
const here = path.dirname(fileURLToPath(import.meta.url));
const videoCli = path.join(here, '..', 'plugins', 'dsh-genzai-sim-agi', 'tools', 'video.mjs');

const fakeSrc = {
  id: 'BV1xx411c7mD', kind: 'bili', title: '测试片', owner: 'UP主', duration: 96,
  video: { kind: 'url', url: 'https://example.invalid/a.mp4', headers: '' },
  meta: { bvid: 'BV1xx411c7mD', cid: 1 },
  subtitles: async () => ({ ok: false, lines: [], source: '' }),
};

try {
  // ── 参数 ──────────────────────────────────────────────────────────────
  ok(listen.parseListenArgs(['BV1']).ok === true, 'BV 可解析');
  ok(listen.parseListenArgs(['--local', 'a.mp4']).local === 'a.mp4', '--local 可解析');
  ok(listen.parseListenArgs([]).ok === false, '没有片源报错');
  ok(listen.parseListenArgs(['BV1', '--local', 'a.mp4']).ok === false, 'BV 与 --local 互斥');
  ok(listen.parseListenArgs(['BV1', '--wat']).ok === false, '未知参数报错');
  ok(listen.parseListenArgs(['BV1', '--from']).ok === false, '缺值报错');
  ok(listen.parseListenArgs(['BV1', '--from', 'xx']).ok === false, '--from 非法');
  ok(listen.parseListenArgs(['BV1', '--to', '1:2:3:4']).ok === false, '--to 非法');
  ok(listen.parseListenArgs(['BV1', '--provider', 'bad']).ok === false, 'provider 非法');
  ok(listen.parseListenArgs(['BV1', '--provider', 'sensevoice']).provider === 'local-sensevoice', 'provider 短名归一');
  ok(listen.parseListenArgs(['BV1', '--language', 'en']).language === 'en', 'language 可改');
  ok(listen.parseListenArgs(['BV1', '--language', 'fr']).ok === false, 'language 非法');
  const parsed = listen.parseListenArgs(['BV1', '--from', '0:40', '--to', '1:50', '--json', '--no-cache']);
  ok(parsed.ok && parsed.from === '0:40' && parsed.to === '1:50' && parsed.json === true && parsed.noCache === true, '组合参数');
  ok(parsed.kind === 'speech', '--kind 默认 speech');
  ok(listen.parseListenArgs(['BV1', '--kind', 'music']).kind === 'music', '--kind music');
  ok(listen.parseListenArgs(['BV1', '--kind', 'bad']).ok === false, '--kind 非法');

  // ── 成功：时间轴加回窗口 ──────────────────────────────────────────────
  let captured = null;
  const okRun = await listen.runListen({
    argv: ['BV1xx411c7mD', '--from', '00:05', '--to', '00:15'],
    deps: {
      requireFfmpeg: () => 'ffmpeg',
      resolveSource: async () => ({ ok: true, src: fakeSrc }),
      transcribe: async (opts) => {
        captured = opts;
        return {
          ok: true, provider: 'local-sensevoice', model: 'SenseVoiceSmall-int8', text: '你好世界',
          segments: [{ from: 0.5, to: 2, text: '你好' }, { from: 3, to: 4.5, text: '世界' }],
          lang: 'zh', ms: 1200, cached: false,
        };
      },
    },
  });
  const all = okRun.text.join('\n');
  ok(okRun.ok === true && okRun.exitCode === 0, 'listen 成功 exit 0');
  ok(all.includes('标题: 测试片') && all.includes('窗口: 0:05.0–0:15.0'), '输出标题/窗口');
  ok(all.includes('台词来源: SenseVoice（本地） · SenseVoiceSmall-int8') && all.includes('1.2s'), '输出 provider/ms');
  ok(all.includes('台词: 你好世界'), '输出整段台词');
  ok(all.includes('[0:05.5–0:07.0] 你好') && all.includes('[0:08.0–0:09.5] 世界'), '时间轴是源绝对时间');
  ok(captured.from === 5 && captured.to === 15 && captured.provider === 'auto' && captured.cache === true, 'transcribe 收到窗口/缓存参数');
  ok(captured.contentKind === 'speech', 'listen 默认把 kind=speech 传给 auto');
  ok(okRun.json.segments[0].from === 5.5 && okRun.json.window.to === 15, 'JSON 段/窗口');

  // ── --json 只输出 JSON ───────────────────────────────────────────────
  const jsonRun = await listen.runListen({
    argv: ['BV1xx411c7mD', '--json', '--bogus'],
    deps: { requireFfmpeg: () => 'ffmpeg', resolveSource: async () => ({ ok: true, src: fakeSrc }) },
  });
  ok(jsonRun.ok === false && jsonRun.exitCode === 2, '未知参数在取源前拒绝');
  const jsonRun2 = await listen.runListen({
    argv: ['BV1xx411c7mD', '--json', '--no-cache'],
    deps: {
      requireFfmpeg: () => 'ffmpeg',
      resolveSource: async () => ({ ok: true, src: fakeSrc }),
      transcribe: async () => ({ ok: true, provider: 'local-qwen', model: 'Qwen3-ASR-0.6B', text: '甲', segments: [{ from: 0, to: 96, text: '甲' }], lang: 'zh', ms: 30, cached: true }),
    },
  });
  ok(jsonRun2.ok === true && jsonRun2.text.length === 1, '--json 只输出一行 JSON');
  const payload = JSON.parse(jsonRun2.text[0]);
  ok(payload.ok === true && payload.provider === 'local-qwen' && payload.cached === true && payload.segments[0].to === 96, 'JSON 形状/provider/cached');

  // ── 失败：源 / ASR / 参数 ───────────────────────────────────────────
  const srcFail = await listen.runListen({
    argv: ['BV1bad'],
    deps: { requireFfmpeg: () => 'ffmpeg', resolveSource: async () => ({ ok: false, code: 'BILI_VIEW_FAILED', error: '没有这个视频' }) },
  });
  ok(srcFail.ok === false && srcFail.exitCode === 3 && /BILI_VIEW_FAILED/.test(srcFail.errors.join(' ')), '取源失败 exit 3');
  const asrFail = await listen.runListen({
    argv: ['BV1'],
    deps: {
      requireFfmpeg: () => 'ffmpeg',
      resolveSource: async () => ({ ok: true, src: fakeSrc }),
      transcribe: async () => ({ ok: false, code: 'ASR_LOCAL_FAILED', error: 'SenseVoice 没起', hint: '先看环境' }),
    },
  });
  ok(asrFail.ok === false && asrFail.exitCode === 4, 'ASR 失败 exit 4');
  ok(asrFail.errors.join(' ').includes('ASR_LOCAL_FAILED') && asrFail.errors.join(' ').includes('先看环境'), '失败带 code/hint');
  const noFfmpeg = await listen.runListen({
    argv: ['BV1'],
    deps: { requireFfmpeg: () => { throw new Error('没有 ffmpeg'); } },
  });
  ok(noFfmpeg.ok === false && noFfmpeg.exitCode === 2 && /没有 ffmpeg/.test(noFfmpeg.errors.join(' ')), '缺 ffmpeg exit 2');
  const emptyWin = await listen.runListen({
    argv: ['BV1', '--from', '00:20', '--to', '00:10'],
    deps: { requireFfmpeg: () => 'ffmpeg', resolveSource: async () => ({ ok: true, src: fakeSrc }) },
  });
  ok(emptyWin.ok === false && emptyWin.exitCode === 2 && /窗口为空/.test(emptyWin.errors.join(' ')), '空窗口 exit 2');
  const badLocal = await listen.runListen({
    argv: ['--local', 'x.mp4'],
    deps: { requireFfmpeg: () => 'ffmpeg', resolveSource: async () => ({ ok: false, code: 'LOCAL_VIDEO_NOT_FOUND', error: '没有这个本地视频' }) },
  });
  ok(badLocal.exitCode === 3, '本地片不存在 exit 3');

  // ── 真实 CLI：用法/未知参数（不联网） ────────────────────────────────
  const usage = spawnSync(process.execPath, [videoCli, 'listen'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  ok(usage.status === 2 && /用法: node video.mjs listen/.test(usage.stderr), 'video listen 空参数 exit 2 + 用法');
  const badProvider = spawnSync(process.execPath, [videoCli, 'listen', 'BV1', '--provider', 'bad'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  ok(badProvider.status === 2 && /ASR_PROVIDER_INVALID/.test(badProvider.stderr), 'video listen provider 非法 exit 2');
  const help = spawnSync(process.execPath, [videoCli, 'help'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  ok(help.status === 0 && /listen/.test(help.stdout) && /music/.test(help.stdout) && /identify/.test(help.stdout) && !/VIDEO_NOT_READY/.test(help.stdout), 'help 列出 listen/music/identify（R9 已接入）');
} finally {
  console.log(`将删除：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-listen: ${passed} 项断言通过`);
