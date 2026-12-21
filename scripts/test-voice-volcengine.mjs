// 火山引擎「声音复刻 2.0」直连的纯逻辑/落盘回归（2026-11-12 R3）。
//
// 前代用 280MB 云端包（Python voxd）代理火山；本代桥接直接调 HTTP。
// 协议来自前代包内已生产使用的 voxd/engine/cloud.py，这条测试钉：
//   1) 请求 URL/头/体正确（AccessKey 只进请求头，不进 body）；
//   2) 多行 JSON + base64 分片能拼成 PCM，跳过流式 WAV 头，错误码可读；
//   3) PCM → 标准 WAV（时长可算）；
//   4) 落盘/缓存：第二次命中缓存不再请求；错误信息里不出现 AccessKey。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_RESOURCE,
  OK_CODES,
  VOLC_TTS_URL,
  buildVolcRequest,
  parseVolcStream,
  pcmToWav,
  synthesizeVolcToFile,
} from '../src/voice-volcengine.js';
import { wavDurationMs } from '../src/voice-tts.js';

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

// 造一段 24000Hz/16bit/单声道 PCM（0.25 秒 = 12000 字节）
const sampleRate = 24000;
const pcmA = Buffer.alloc(6000, 0x11);
const pcmB = Buffer.alloc(6000, 0x22);
const fullPcm = Buffer.concat([pcmA, pcmB]);

function fakeWavHeader() {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(0xFFFFFFFF, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(0xFFFFFFFF, 40);
  return h;
}

const stream = [
  { code: 0, data: Buffer.concat([fakeWavHeader(), pcmA]).toString('base64') },
  { code: 0, data: pcmB.toString('base64') },
  { code: 20000000, data: null },
].map((row) => JSON.stringify(row)).join('\n');

console.log('## 1. 请求形状');
{
  const req = buildVolcRequest({ text: '你好', appId: 'app-1', accessKey: 'AK-secret-123456', speaker: 'S_test' });
  ok(req.url === VOLC_TTS_URL, 'URL 固定为火山 unidirectional 接口');
  ok(req.headers['X-Api-App-Key'] === 'app-1', 'AppID 在请求头');
  ok(req.headers['X-Api-Access-Key'] === 'AK-secret-123456', 'AccessKey 在请求头');
  ok(req.headers['X-Api-Resource-Id'] === DEFAULT_RESOURCE, '资源 id 默认 seed-icl-2.0');
  ok(req.body.req_params.text === '你好' && req.body.req_params.speaker === 'S_test', '文本/音色进 req_params');
  ok(!JSON.stringify(req.body).includes('AK-secret-123456'), 'AccessKey 不进 body');
  ok(typeof req.headers['X-Api-Request-Id'] === 'string' && req.headers['X-Api-Request-Id'].length > 0, '有 request id');
  assert.throws(() => buildVolcRequest({ text: '你好' }), /缺 AppID/);
  assert.throws(() => buildVolcRequest({ text: '你好', appId: 'a' }), /缺 AccessKey/);
  assert.throws(() => buildVolcRequest({ text: '你好', appId: 'a', accessKey: 'k' }), /缺音色 ID/);
  ok(OK_CODES.includes(0) && OK_CODES.includes(20000000), '成功码包含 0 / 20000000');
}

console.log('## 2. 流式分片解析');
{
  const pcm = parseVolcStream(Buffer.from(stream, 'utf8'));
  ok(pcm.length === fullPcm.length, `PCM 长度正确（${pcm.length}）`);
  ok(pcm.equals(fullPcm), 'PCM 字节完全一致（跳过首片 RIFF 头、不拼接错误）');
  assert.throws(() => parseVolcStream(Buffer.from(JSON.stringify({ code: 45000001, message: 'invalid access key' }), 'utf8')), /云端返回错误 45000001/);
  ok(parseVolcStream(Buffer.from('', 'utf8')).length === 0, '空响应返回空 PCM（由调用方报错）');
}

console.log('## 3. PCM → WAV');
{
  const wav = pcmToWav(fullPcm, { sampleRate });
  ok(wav.subarray(0, 4).toString() === 'RIFF' && wav.subarray(8, 12).toString() === 'WAVE', '标准 RIFF/WAVE 头');
  ok(wav.readUInt32LE(24) === sampleRate, '采样率写入');
  ok(wav.readUInt32LE(40) === fullPcm.length, 'data 长度写入');
  const ms = wavDurationMs(wav);
  ok(Math.abs(ms - 250) <= 2, `时长约 250ms（实得 ${ms}）`);
}

console.log('## 4. 落盘 + 缓存 + 错误不带密钥');
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'volc-engine-'));
  try {
    let calls = 0;
    let seen = null;
    const fetchImpl = async (url, init) => {
      calls += 1;
      seen = { url, init };
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return Buffer.from(stream, 'utf8'); },
        async text() { return ''; },
      };
    };
    const first = await synthesizeVolcToFile({
      text: '你好', appId: 'app-1', accessKey: 'AK-secret-123456', speaker: 'S_test',
      outDir: temp, fetchImpl,
    });
    ok(calls === 1 && seen.url === VOLC_TTS_URL, '第一次请求火山接口');
    ok(fs.existsSync(first.path) && fs.statSync(first.path).size > 44, '落成 WAV 文件');
    ok(Math.abs(first.durationMs - 250) <= 2, `返回时长约 250ms（实得 ${first.durationMs}）`);
    const second = await synthesizeVolcToFile({
      text: '你好', appId: 'app-1', accessKey: 'AK-secret-123456', speaker: 'S_test',
      outDir: temp, fetchImpl,
    });
    ok(calls === 1 && second.cached === true, '相同文本/音色第二次命中缓存，不再请求');
    ok(!JSON.stringify(second).includes('AK-secret-123456'), '返回结果不含 AccessKey');

    const badFetch = async () => ({ ok: false, status: 403, async text() { return 'invalid access key'; }, async arrayBuffer() { return Buffer.alloc(0); } });
    await assert.rejects(
      () => synthesizeVolcToFile({ text: '另一句', appId: 'app-1', accessKey: 'AK-secret-123456', speaker: 'S_test', outDir: temp, fetchImpl: badFetch }),
      (error) => {
        const msg = String(error?.message || error);
        ok(/云端合成失败 403/.test(msg), '上游 403 转成可读错误');
        ok(!msg.includes('AK-secret-123456'), '错误信息不含 AccessKey');
        return true;
      },
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? '\n✅ 火山引擎直连回归通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
