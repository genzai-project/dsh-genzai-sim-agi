// 火山引擎「声音复刻 2.0」直连（2026-11-12）。
//
// 代际背景：早期版本用一个 280MB 的「云端语音包」（Python voxd）代理火山；当前版本不再装包，
// 由桥接直接调用火山 HTTP 接口。协议来自早期包内已生产使用的
// `voxd/engine/cloud.py`（2026-10 实测）：
//   POST https://openspeech.bytedance.com/api/v3/tts/unidirectional
//   Headers: X-Api-App-Key / X-Api-Access-Key / X-Api-Resource-Id: seed-icl-2.0
//   Body: { user:{uid}, req_params:{ text, speaker, audio_params:{format:'wav',sample_rate} } }
//   返回：多行 JSON，每行 data 是 base64 音频分片；首片带 RIFF 头（长度 0xFFFFFFFF），
//        结束帧 code=20000000、data=null；成功码 0 / 20000000。
//
// 安全：URL 固定、不接受用户输入；错误里绝不回显 AppID/AccessKey/请求头。
import fs from 'node:fs';
import path from 'node:path';
import { pruneCache, ttsKey, wavDurationMs } from './voice-tts.js';

export const VOLC_TTS_URL = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
export const DEFAULT_RESOURCE = 'seed-icl-2.0';
export const OK_CODES = Object.freeze([0, 20000000]);
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

function sayText(value, maxChars = 1000) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error('要合成的内容是空的');
  if (text.length > maxChars) throw new Error(`云端单次最多 ${maxChars} 字（收到 ${text.length}）`);
  return text;
}

/**
 * 构造请求。只做纯数据，便于测试；没有网络副作用。
 * @returns {{url:string, headers:Record<string,string>, body:object}}
 */
export function buildVolcRequest({
  text,
  appId,
  accessKey,
  speaker,
  resource = DEFAULT_RESOURCE,
  sampleRate = 24000,
  requestId = '',
} = {}) {
  const say = sayText(text);
  if (!String(appId ?? '').trim()) throw new Error('云端语音未配置：缺 AppID');
  if (!String(accessKey ?? '').trim()) throw new Error('云端语音未配置：缺 AccessKey');
  if (!String(speaker ?? '').trim()) throw new Error('云端语音未配置：缺音色 ID');
  const rate = Math.max(8000, Math.min(48000, Number(sampleRate) || 24000));
  return {
    url: VOLC_TTS_URL,
    headers: {
      'content-type': 'application/json',
      'X-Api-App-Key': String(appId).trim(),
      'X-Api-Access-Key': String(accessKey).trim(),
      'X-Api-Resource-Id': String(resource || DEFAULT_RESOURCE).trim(),
      'X-Api-Request-Id': String(requestId || `genzai-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`),
    },
    body: {
      user: { uid: 'genzai' },
      req_params: {
        text: say,
        speaker: String(speaker).trim(),
        audio_params: { format: 'wav', sample_rate: rate },
      },
    },
  };
}

/**
 * 把多行 JSON 的 base64 分片拼成 PCM（跳过流式 WAV 头）。
 * 与 voxd 的 _extract_pcm 等价：首片含 RIFF 头且长度字段是 0xFFFFFFFF，
 * 直接找 `data` 标记后取 8 字节作为 PCM 起点；没有头时按 44 字节跳过。
 */
export function parseVolcStream(raw) {
  const blob = Buffer.isBuffer(raw) ? raw : Buffer.from(raw ?? '');
  const chunks = [];
  for (const line of blob.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const code = obj?.code;
    if (code != null && !OK_CODES.includes(Number(code))) {
      const message = String(obj?.message ?? obj?.msg ?? '').slice(0, 200);
      throw new Error(`云端返回错误 ${code}${message ? `：${message}` : ''}`);
    }
    const data = obj?.data;
    if (typeof data === 'string' && data) {
      try { chunks.push(Buffer.from(data, 'base64')); } catch {}
    }
  }
  const joined = Buffer.concat(chunks);
  if (!joined.length) return Buffer.alloc(0);
  const idx = joined.indexOf(Buffer.from('data', 'ascii'));
  const pcm = idx >= 0 ? joined.subarray(idx + 8) : joined.subarray(44);
  return pcm.length % 2 === 0 ? pcm : pcm.subarray(0, pcm.length - 1);
}

/** PCM（16-bit 小端、单声道）→ 标准 44 字节 WAV。 */
export function pcmToWav(pcm, { sampleRate = 24000, channels = 1, bits = 16 } = {}) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm ?? []);
  const sr = Math.max(8000, Math.min(48000, Number(sampleRate) || 24000));
  const ch = channels === 2 ? 2 : 1;
  const byteRate = sr * ch * (bits / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(ch, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(ch * (bits / 8), 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/**
 * 合成并落盘（缓存按文本/音色/资源 id 寻址；缓存 key 不含 AccessKey）。
 * @returns {Promise<{path:string,durationMs:number,cached:boolean,chars:number,route:'cloud'}>}
 */
export async function synthesizeVolcToFile({
  text,
  appId,
  accessKey,
  speaker,
  resource = DEFAULT_RESOURCE,
  outDir,
  timeoutMs = 60000,
  cacheVersion = null,
  fetchImpl = fetch,
} = {}) {
  const say = sayText(text);
  if (!outDir) throw new Error('缺少 outDir（TTS 缓存目录）');
  const req = buildVolcRequest({ text: say, appId, accessKey, speaker, resource });
  fs.mkdirSync(outDir, { recursive: true });

  const speakerKey = String(speaker).trim();
  const resourceKey = String(resource || DEFAULT_RESOURCE).trim();
  const cacheKey = ttsKey({
    baseUrl: VOLC_TTS_URL,
    text: say,
    character: '',
    voice: speakerKey,
    style: { resource: resourceKey, provider: 'volcengine' },
    cacheVersion,
  });
  const file = path.join(outDir, `${cacheKey}.wav`);
  try {
    const st = fs.statSync(file);
    if (st.size > 44) return { path: file, durationMs: wavDurationMs(fs.readFileSync(file)), cached: true, chars: say.length, route: 'cloud' };
  } catch {}

  let res;
  try {
    res = await fetchImpl(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(Math.max(3000, Number(timeoutMs) || 60000)),
    });
  } catch (error) {
    const hint = error?.name === 'TimeoutError' ? '云端合成超时' : '云端合成失败（网络？）';
    throw new Error(`${hint}：${String(error?.message ?? error).slice(0, 160)}`);
  }
  if (!res.ok) {
    let detail = '';
    try { detail = String(await res.text()).slice(0, 300); } catch {}
    throw new Error(`云端合成失败 ${res.status}${detail ? `：${detail}` : ''}`);
  }
  const raw = Buffer.from(await res.arrayBuffer());
  if (raw.length > MAX_RESPONSE_BYTES) throw new Error('云端返回音频过大（超过 20MB）');
  const pcm = parseVolcStream(raw);
  if (!pcm.length) throw new Error('云端返回里没有音频数据');
  const wav = pcmToWav(pcm, { sampleRate: 24000 });

  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, wav);
  fs.renameSync(tmp, file);
  pruneCache(outDir);
  return { path: file, durationMs: wavDurationMs(wav), cached: false, chars: say.length, route: 'cloud' };
}
