// P53-R8：云端升级位（DashScope qwen3-asr-flash）——key 缺失/请求形状/成本/脱敏/失败可读。
// 纯 mock：不联网、不打印 key。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-asr-cloud-'));
assert.ok(TMP.startsWith(path.join(os.tmpdir(), 'genzai-video-asr-cloud-')));
process.env.GENZAI_DATA_HOME = path.join(TMP, 'data');
const OLD_KEY = process.env.GENZAI_ASR_KEY;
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

const cloud = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr-cloud.mjs');
const wav4 = path.join(TMP, '4s.wav');
fs.writeFileSync(wav4, makeWav(4));
const usageFile = path.join(TMP, 'usage.json');
const KEY = 'sk-test-secret-should-not-leak';

try {
  // ── 1. key / 请求形状 / 回包解析 ─────────────────────────────────────
  ok(cloud.cloudKey({}) === '' && cloud.cloudKey({ GENZAI_ASR_KEY: KEY }) === KEY, 'key 只从 GENZAI_ASR_KEY 读');
  ok(cloud.cloudBaseUrl({}) === 'https://dashscope.aliyuncs.com/compatible-mode/v1', '默认北京 base');
  ok(cloud.cloudPrice({}) === 0.00022 && cloud.cloudPrice({ GENZAI_ASR_PRICE_CNY_PER_SEC: '0.0001' }) === 0.0001, '单价可覆盖');
  const req = cloud.buildCloudRequest({ wavBuffer: makeWav(1), language: 'zh' });
  ok(req.model === 'qwen3-asr-flash' && req.stream === false, '请求模型/非流式');
  ok(req.messages[0].role === 'user' && req.messages[0].content[0].type === 'input_audio', 'input_audio 消息');
  ok(req.messages[0].content[0].input_audio.data.startsWith('data:audio/wav;base64,'), '音频是 base64 Data URI');
  ok(req.asr_options.language === 'zh' && req.asr_options.enable_itn === false, 'asr_options 语言/ITN');
  ok(cloud.buildCloudRequest({ wavBuffer: makeWav(1), language: 'auto' }).asr_options.language === undefined, 'auto 不指定语言');

  const parsed = cloud.parseCloudReply({
    choices: [{ message: { content: '你好世界', annotations: [{ type: 'audio_info', language: 'zh' }] } }],
    usage: { seconds: 4 },
  }, { durationSec: 4, ms: 12 });
  ok(parsed.ok && parsed.text === '你好世界' && parsed.lang === 'zh', '回包文本/语种');
  ok(parsed.segments[0].from === 0 && parsed.segments[0].to === 4, '云端无时间戳 → [0, 窗口]');
  ok(parsed.cost.seconds === 4 && parsed.cost.cny === 0.00088, '成本 = 4s × 0.00022');
  ok(cloud.parseCloudReply({ error: { message: 'boom' } }).code === 'ASR_CLOUD_API', '云端 error 回包');

  // ── 2. key 缺失：不发请求 ────────────────────────────────────────────
  let fetchCalls = 0;
  const neverFetch = async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => ({}) }; };
  const missing = await cloud.transcribeCloud({ wavPath: wav4, durationSec: 4, fetchImpl: neverFetch, usageFile });
  ok(missing.ok === false && missing.code === 'ASR_CLOUD_KEY_MISSING', '缺 key → ASR_CLOUD_KEY_MISSING');
  ok(fetchCalls === 0 && /GENZAI_ASR_KEY/.test(missing.hint), '缺 key 不发请求且 hint 给引用名');
  ok(!JSON.stringify(missing).includes(KEY), '错误里没有 key');

  // ── 3. 成功：请求头/请求体/成本/usage ────────────────────────────────
  let captured = null;
  const okFetch = async (url, opts) => {
    captured = { url, opts, body: JSON.parse(opts.body) };
    return {
      ok: true, status: 200,
      json: async () => ({
        choices: [{ message: { content: '云端转写结果', annotations: [{ type: 'audio_info', language: 'zh' }] } }],
        usage: { seconds: 4 },
      }),
    };
  };
  const result = await cloud.transcribeCloud({
    wavPath: wav4, durationSec: 4, key: KEY, fetchImpl: okFetch, usageFile, sourceId: 'BV-test',
  });
  ok(result.ok && result.text === '云端转写结果' && result.provider === 'cloud-dashscope', '云端成功结果');
  ok(String(captured.url).endsWith('/chat/completions'), '请求 URL 是 OpenAI 兼容 chat/completions');
  ok(captured.opts.headers.authorization === `Bearer ${KEY}`, 'Authorization 头带 key');
  ok(captured.body.model === 'qwen3-asr-flash' && captured.body.messages[0].content[0].type === 'input_audio', '请求体形状');
  ok(!JSON.stringify(result).includes(KEY), '结果里没有 key');
  const usage = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
  ok(usage.total.calls === 1 && usage.total.seconds === 4 && usage.total.cny === 0.00088, 'usage 按秒/元记账');
  ok(!JSON.stringify(usage).includes(KEY) && !JSON.stringify(usage).includes('云端转写结果'), 'usage 无 key/文本');
  const snap = cloud.cloudUsageSnapshot({ file: usageFile });
  ok(snap.calls === 1 && snap.cnyLabel === '¥0.0009' || snap.cnyLabel === '¥0.0008' || snap.cnyLabel === '¥0.00088', '快照给页面');
  ok(snap.last && snap.last.ok === true && snap.last.sourceId === 'BV-test', '快照最近一次');

  // ── 4. 失败：401 / HTTP / 超时 / 太大（都可读、不抛） ────────────────
  const auth = await cloud.transcribeCloud({ wavPath: wav4, durationSec: 4, key: KEY, usageFile, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'invalid key' } }) }) });
  ok(auth.ok === false && auth.code === 'ASR_CLOUD_AUTH', '401 → ASR_CLOUD_AUTH');
  const http = await cloud.transcribeCloud({ wavPath: wav4, durationSec: 4, key: KEY, usageFile, fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'rate limited' } }) }) });
  ok(http.ok === false && http.code === 'ASR_CLOUD_HTTP' && /rate limited/.test(http.error), 'HTTP 错误可读');
  const timeout = await cloud.transcribeCloud({
    wavPath: wav4, durationSec: 4, key: KEY, usageFile, timeoutMs: 1000,
    fetchImpl: async () => { throw Object.assign(new Error('timed out'), { name: 'AbortError' }); },
  });
  ok(timeout.ok === false && timeout.code === 'ASR_CLOUD_TIMEOUT', '超时 → ASR_CLOUD_TIMEOUT');
  const big = path.join(TMP, 'big.wav');
  fs.writeFileSync(big, Buffer.alloc(11 * 1024 * 1024));
  const tooBig = await cloud.transcribeCloud({ wavPath: big, durationSec: 600, key: KEY, usageFile, fetchImpl: okFetch });
  ok(tooBig.ok === false && tooBig.code === 'ASR_CLOUD_AUDIO_TOO_LARGE', '>10MB → 可读上限错误');

  // ── 5. 脱敏 / usage 坏 JSON / cloudUsage 不暴露 key ──────────────────
  const redacted = cloud.redactCloud(`api_key=${KEY} Authorization: Bearer ${KEY}`, KEY);
  ok(!redacted.includes(KEY) && /api_key=\*\*\*/.test(redacted), 'redactCloud 抹 key');
  fs.writeFileSync(usageFile, '{bad json');
  const badUsage = cloud.readCloudUsage({ file: usageFile });
  ok(badUsage.ok === false && badUsage.usage.total.calls === 0, '坏 usage JSON 当空账本');
  const snapAfter = cloud.cloudUsageSnapshot({ file: usageFile });
  ok(!JSON.stringify(snapAfter).includes(KEY), '快照不含 key');
} finally {
  if (OLD_KEY === undefined) delete process.env.GENZAI_ASR_KEY;
  else process.env.GENZAI_ASR_KEY = OLD_KEY;
  console.log(`将删除：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-asr-cloud: ${passed} 项断言通过`);
