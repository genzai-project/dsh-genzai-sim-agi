#!/usr/bin/env node
/**
 * 标签：gate（纯函数 + mock 引擎；不启动边车/不联网/不写真实 data/）
 *
 * P54-R11：ASR 多语言（auto|zh|en|ja|ko|yue）。
 * 钉住：白名单/展示名、SenseVoice/Qwen 全支持、云端只 zh/en、不支持直接 ASR_LANGUAGE、
 *       显式 provider 不静默降级、auto 把不支持的云端从候选链去掉、listen/video/music 配置白名单。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-asr-language-'));
if (!TMP.startsWith(path.join(os.tmpdir(), 'genzai-asr-language-'))) throw new Error(`临时目录越界：${TMP}`);
process.env.GENZAI_DATA_HOME = TMP;
process.env.GENZAI_VIDEO_ROOT = path.join(TMP, 'video-root');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const lang = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr-language.mjs');
const asr = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr.mjs');
const listen = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/listen.mjs');
const qwen = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr-qwen.mjs');
const videoConfig = await import('../plugins/dsh-genzai-sim-agi/lib/video-config.js');
const musicConfig = await import('../plugins/dsh-genzai-sim-agi/lib/music-config.js');

try {
  // ── 1) 白名单 / 展示名 ──────────────────────────────────────────────────
  ok(lang.ASR_LANGUAGES.join(',') === 'auto,zh,en,ja,ko,yue', '语言白名单 6 项');
  ok(lang.ASR_LANGUAGE_LABELS.ko === '韩语' && lang.ASR_LANGUAGE_LABELS.yue === '粤语', '中文展示名（韩语/粤语）');
  ok(lang.ASR_LANGUAGE_OPTIONS.length === 6 && lang.ASR_LANGUAGE_OPTIONS[0][0] === 'auto', '下拉选项顺序');
  const norm = lang.normalizeLanguage(' KO ');
  ok(norm.ok === true && norm.language === 'ko' && norm.engineCode === 'ko', '规范化大小写/空白');
  ok(lang.normalizeLanguage('').language === 'auto', '空 → auto');
  ok(lang.normalizeLanguage('fr').ok === false && lang.normalizeLanguage('fr').code === 'ASR_LANGUAGE', '非法语言 → ASR_LANGUAGE');

  // ── 2) 支持矩阵 ─────────────────────────────────────────────────────────
  for (const code of ['auto', 'zh', 'en', 'ja', 'ko', 'yue']) {
    ok(lang.languageSupport('local-sensevoice', code).ok === true, `SenseVoice 支持 ${code}`);
    ok(lang.languageSupport('local-qwen', code).ok === true, `Qwen 支持 ${code}`);
  }
  ok(lang.languageSupport('local-sensevoice', 'auto').engineCode === 'auto', 'SenseVoice auto 传 auto');
  ok(lang.languageSupport('local-qwen', 'auto').engineCode === '', 'Qwen auto 省略 language');
  ok(lang.languageSupport('cloud-dashscope', 'zh').ok === true && lang.languageSupport('cloud-dashscope', 'en').ok === true, '云端支持中/英');
  for (const code of ['ja', 'ko', 'yue']) {
    const sup = lang.languageSupport('cloud-dashscope', code);
    ok(sup.ok === false && sup.code === 'ASR_LANGUAGE' && /云端/.test(sup.hint), `云端不支持 ${code}（不静默降级）`);
  }
  ok(lang.languageSupport('local-qwen', 'ko').engineCode === 'ko', 'Qwen ko 引擎码');
  ok(qwen.qwenLanguage('ko') === 'Korean' && qwen.qwenLanguage('yue') === 'Cantonese' && qwen.qwenLanguage('auto') === '', 'Qwen3-ASR 语言名映射');

  // ── 3) transcribe：显式 provider 不支持 → 直接失败，不调引擎 ─────────────
  let calls = 0;
  const deps = {
    qwen: { health: async () => ({ ok: true, ready: true }), transcribe: async () => { calls += 1; return { ok: true, text: 'x', segments: [] }; } },
    cloud: { transcribe: async () => { calls += 1; return { ok: true, text: 'x', segments: [] }; } },
    sensevoice: { ok: true, transcribe: async () => { calls += 1; return { ok: true, text: 'x', segments: [] }; } },
  };
  const wav = path.join(TMP, 'in.wav');
  fs.writeFileSync(wav, 'RIFF0000WAVEfmt ');
  const badCloud = await asr.transcribe({ wavPath: wav, provider: 'cloud-dashscope', language: 'yue', deps });
  ok(badCloud.ok === false && badCloud.code === 'ASR_LANGUAGE' && calls === 0, '云端 + 粤语 → ASR_LANGUAGE，0 调用');
  const badVideo = videoConfig.normalizeVideoSettings({ ...videoConfig.DEFAULT_VIDEO, asr: { ...videoConfig.DEFAULT_VIDEO.asr, language: 'fr' } });
  ok(badVideo.ok === false && badVideo.code === 'VIDEO_ASR_LANGUAGE', 'video.* 非法语言 → VIDEO_ASR_LANGUAGE');
  for (const code of ['ko', 'yue']) {
    const okCfg = videoConfig.normalizeVideoSettings({ ...videoConfig.DEFAULT_VIDEO, asr: { ...videoConfig.DEFAULT_VIDEO.asr, language: code } });
    ok(okCfg.ok === true && okCfg.config.asr.language === code, `video.* 接受 ${code}`);
  }
  ok(videoConfig.VIDEO_LANGUAGES.includes('ko') && videoConfig.VIDEO_LANGUAGES.includes('yue'), 'video 白名单扩 ko/yue');
  ok(musicConfig.DEFAULT_MUSIC.language === 'auto' && musicConfig.MUSIC_LANGUAGES.includes('ko') && musicConfig.MUSIC_LANGUAGES.includes('yue'), 'music 白名单含 ko/yue');

  // ── 4) listen / watch 参数 ─────────────────────────────────────────────
  for (const code of ['auto', 'zh', 'en', 'ja', 'ko', 'yue']) {
    ok(listen.parseListenArgs(['BV1', '--language', code]).ok === true, `listen 接受 ${code}`);
  }
  ok(listen.parseListenArgs(['BV1', '--language', 'fr']).code === 'ASR_LANGUAGE', 'listen 拒绝 fr');
  const watchCli = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/watch-cli.mjs');
  const watchResult = await watchCli.runWatchCli({
    argv: ['BV1x', '--language', 'fr'],
    deps: undefined,
  });
  ok(watchResult.ok === false && watchResult.errors.some((line) => /ASR_LANGUAGE/.test(line)), 'watch --language 非法 → ASR_LANGUAGE');
} finally {
  if (TMP.startsWith(path.join(os.tmpdir(), 'genzai-asr-language-'))) fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-asr-language: ${passed} 项断言通过`);
