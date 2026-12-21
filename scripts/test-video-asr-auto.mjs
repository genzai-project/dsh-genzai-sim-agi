// P53-R8：无字幕自动 ASR 决策 + auto 引擎/云端兜底（纯 mock；不联网、不加载模型）。
// 钉：无字幕→跑 / 有字幕→不跑 / --no-asr / 长片跳过 / 显式 --asr 覆盖 / cloud off 0 出网 / cloud on 才兜底 / 失败不静默。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-asr-auto-'));
assert.ok(TMP.startsWith(path.join(os.tmpdir(), 'genzai-video-asr-auto-')));
process.env.GENZAI_DATA_HOME = path.join(TMP, 'data');
delete process.env.GENZAI_ASR_KEY;

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
function makeWav(seconds = 4, rate = 16000) {
  const n = Math.round(seconds * rate);
  const body = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) body.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(36 + body.length, 4); header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii'); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii'); header.writeUInt32LE(body.length, 40);
  return Buffer.concat([header, body]);
}

const asr = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr.mjs');
const config = await import('../plugins/dsh-genzai-sim-agi/lib/video-config.js');
const { parseWatchArgs } = await import('../plugins/dsh-genzai-sim-agi/tools/lib/frame-plan.mjs');

const wav4 = path.join(TMP, '4s.wav');
fs.writeFileSync(wav4, makeWav(4));
const usageFile = path.join(TMP, 'usage.json');
const cacheDir = path.join(TMP, 'cache');

function failSense() {
  const calls = [];
  return {
    calls,
    handle: { ok: true, async transcribe() { calls.push(1); return { ok: false, code: 'ASR_UNAVAILABLE', error: 'down' }; } },
  };
}
function fakeCloud(result) {
  const calls = [];
  return {
    calls,
    api: {
      async transcribe(opts) {
        calls.push(opts);
        return result || { ok: true, provider: 'cloud-dashscope', model: 'qwen3-asr-flash', text: '云端台词', segments: [{ from: 0, to: opts.durationSec, text: '云端台词' }], lang: 'zh', ms: 5, cost: { seconds: opts.durationSec, cny: 0.00088, pricePerSec: 0.00022 } };
      },
    },
  };
}

try {
  // ── 1. 决策：字幕优先 / 自动 / 关 / 长片 / 强制 ─────────────────────────
  const base = { enabled: true, auto: true, autoMaxSec: 1800, force: false, noAsr: false };
  let d = asr.asrDecision(base, { ok: false }, { durationSec: 60 });
  ok(d.run === true && d.reason === 'auto', '无字幕 + auto + 短片 → 跑');
  d = asr.asrDecision(base, { ok: true }, { durationSec: 60 });
  ok(d.run === false && d.reason === 'subtitle', '有字幕 → 不跑（字幕优先）');
  d = asr.asrDecision({ ...base, noAsr: true }, { ok: false }, { durationSec: 60 });
  ok(d.run === false && d.reason === 'disabled', '--no-asr → 不跑');
  d = asr.asrDecision({ ...base, enabled: false }, { ok: false }, { durationSec: 60 });
  ok(d.run === false && d.reason === 'disabled', 'enabled=false → 不跑');
  d = asr.asrDecision({ ...base, auto: false }, { ok: false }, { durationSec: 60 });
  ok(d.run === false && d.reason === 'auto-off', 'auto=false → 不跑');
  d = asr.asrDecision(base, { ok: false }, { durationSec: 1801 });
  ok(d.run === false && d.reason === 'too-long', '> autoMaxSec → 自动跳过');
  d = asr.asrDecision({ ...base, force: true }, { ok: true }, { durationSec: 10 });
  ok(d.run === false && d.reason === 'subtitle', '显式 --asr 也不覆盖字幕');
  d = asr.asrDecision({ ...base, force: true }, { ok: false }, { durationSec: 2400 });
  ok(d.run === true && d.reason === 'forced', '显式 --asr 可越过 autoMaxSec');
  ok(asr.shouldRunAsr(base, { ok: false }, { durationSec: 60 }) === true, 'shouldRunAsr 兼容旧签名');
  ok(asr.shouldRunAsr(base, { ok: false }, { durationSec: 2000 }) === false, 'shouldRunAsr 认长片');

  // ── 2. provider 链 ────────────────────────────────────────────────────
  assert.deepEqual(asr.chooseProviders({ provider: 'auto', contentKind: 'speech', qwenReady: false, cloud: false }), ['local-sensevoice', 'local-qwen']);
  assert.deepEqual(asr.chooseProviders({ provider: 'auto', contentKind: 'speech', qwenReady: false, cloud: true }), ['local-sensevoice', 'local-qwen', 'cloud-dashscope']);
  assert.deepEqual(asr.chooseProviders({ provider: 'auto', contentKind: 'music', qwenReady: true, cloud: true }), ['local-qwen', 'local-sensevoice', 'cloud-dashscope']);
  assert.deepEqual(asr.chooseProviders({ provider: 'auto', contentKind: 'music', durationSec: 700, qwenReady: true, cloud: false }), ['local-sensevoice']);

  // ── 3. 自动跑：本地成功不碰云端 ───────────────────────────────────────
  const svOk = { ok: true, transcribe: async () => ({ ok: true, text: '本地台词', lang: 'zh', timestamps: [0.2, 1.2] }) };
  const cloudA = fakeCloud();
  const localOk = await asr.transcribe({
    wavPath: wav4, durationSec: 4, provider: 'auto', contentKind: 'speech',
    cache: false, cacheDir, cloud: true, cloudUsageFile: usageFile,
    deps: { sensevoice: svOk, qwenReady: false, cloud: cloudA.api },
  });
  ok(localOk.ok === true && localOk.provider === 'local-sensevoice', 'auto 说话 → SenseVoice');
  ok(cloudA.calls.length === 0, '本地成功时 0 出网（云端未调用）');
  ok(fs.existsSync(usageFile) === false, '本地成功不记云端账');

  // ── 4. cloud off：本地失败也不出网 ────────────────────────────────────
  const cloudOff = fakeCloud();
  const off = await asr.transcribe({
    wavPath: wav4, durationSec: 4, provider: 'auto', contentKind: 'speech',
    cache: false, cacheDir, cloud: false, cloudUsageFile: usageFile,
    deps: { sensevoice: failSense().handle, qwenReady: false, cloud: cloudOff.api },
  });
  ok(off.ok === false && off.code === 'ASR_LOCAL_FAILED', 'cloud=false 本地失败 → ASR_LOCAL_FAILED');
  ok(cloudOff.calls.length === 0, 'cloud=false 时云端一次都没调');
  ok(fs.existsSync(usageFile) === false, 'cloud=false 不写云端账');

  // ── 5. cloud on：本地失败才兜底 + 记账 ────────────────────────────────
  const cloudOn = fakeCloud();
  const on = await asr.transcribe({
    wavPath: wav4, durationSec: 4, provider: 'auto', contentKind: 'speech',
    cache: false, cacheDir, cloud: true, cloudUsageFile: usageFile,
    deps: { sensevoice: failSense().handle, qwenReady: false, cloud: cloudOn.api },
  });
  ok(on.ok === true && on.provider === 'cloud-dashscope' && on.text === '云端台词', 'cloud=true 本地失败 → 云端兜底');
  ok(cloudOn.calls.length === 1 && cloudOn.calls[0].durationSec === 4, '云端只调一次且带窗口时长');
  const usage = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
  ok(usage.total.calls === 1 && usage.total.seconds === 4 && usage.total.cny === 0.00088, '云端按秒记账');
  ok(!JSON.stringify(usage).includes('云端台词'), 'usage.json 不写识别文本');

  // ── 6. 云端也失败：不静默、attempts 带两段 ────────────────────────────
  const cloudBad = fakeCloud({ ok: false, code: 'ASR_CLOUD_HTTP', error: 'HTTP 429', hint: '额度' });
  const allFail = await asr.transcribe({
    wavPath: wav4, durationSec: 4, provider: 'auto', contentKind: 'speech',
    cache: false, cacheDir, cloud: true, cloudUsageFile: usageFile,
    deps: { sensevoice: failSense().handle, qwenReady: false, cloud: cloudBad.api },
  });
  ok(allFail.ok === false && allFail.code === 'ASR_ALL_FAILED', '本地+云端都失败 → ASR_ALL_FAILED（不静默）');
  ok(allFail.attempts.some((a) => a.provider === 'cloud-dashscope'), '失败 attempts 带云端');

  // ── 7. 配置默认/归一 ─────────────────────────────────────────────────
  const defaults = config.normalizeVideoSettings(config.DEFAULT_VIDEO);
  ok(defaults.ok && defaults.config.asr.enabled === true && defaults.config.asr.auto === true && defaults.config.asr.autoMaxSec === 1800, '配置默认自动听开/1800s');
  const oldConfig = config.readVideoConfig({ video: { asr: { provider: 'auto', cloud: false, language: 'zh' } } });
  ok(oldConfig.valid && oldConfig.config.asr.auto === true, '旧配置迁移默认自动听');
  const badMax = config.normalizeVideoSettings({ ...config.DEFAULT_VIDEO, asr: { ...config.DEFAULT_VIDEO.asr, autoMaxSec: 30 } });
  ok(badMax.ok === false && badMax.code === 'VIDEO_ASR_AUTO_MAX', 'autoMaxSec 越界 code');
  const publicCfg = config.publicVideoConfig(config.DEFAULT_VIDEO);
  ok(publicCfg.asr.auto === true && publicCfg.asr.enabled === true, '公开配置带 auto/enabled');

  // ── 8. CLI 参数接线（静态 + 纯解析） ─────────────────────────────────
  const watch = parseWatchArgs(['BV1xx411c7mD', '--no-asr', '--kind', 'music']);
  ok(watch.noAsr === true && watch.kind === 'music', 'watch 解析 --no-asr/--kind');
  ok(parseWatchArgs(['BV1', '--kind', 'bad']).unknown.includes('kind'), '--kind 非法进 unknown');
  const watchCli = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/tools/lib/video/watch-cli.mjs', import.meta.url), 'utf8');
  ok(watchCli.includes('readVideoConfigFromDisk') && watchCli.includes('autoMaxSec') && watchCli.includes('contentKind'), 'watch-cli 读配置并传 autoMaxSec/kind');
  const pipeline = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/tools/lib/video/pipeline.mjs', import.meta.url), 'utf8');
  ok(pipeline.includes('asrDecision') && pipeline.includes('台词来源') && pipeline.includes('autoMaxSec'), 'pipeline 接自动决策/来源/长片');
  const cloudSrc = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr-cloud.mjs', import.meta.url), 'utf8');
  ok(cloudSrc.includes('GENZAI_ASR_KEY') && cloudSrc.includes('qwen3-asr-flash'), '云端 key 引用/模型');
} finally {
  console.log(`将删除：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-asr-auto: ${passed} 项断言通过`);
