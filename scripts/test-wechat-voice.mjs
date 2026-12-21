// @domain config-security,bridge
// P73-S6 R18：微信语音（ASR 转写 / TTS 回复）——默认关、缺配置/缺密钥如实拒绝、stub 供应商/本机回环假服务成功、失败不编造；
// 全程只连 127.0.0.1 stub fetch（不访问外网、不花钱、不碰真微信/真实 data/）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockHelper } from './fixtures/wechat/mock-helper.mjs';
import { createWechatToolService } from '../src/bridge/wechat/tool-service.js';
import { normalizeErrorResponse } from '../src/wechat/protocol.js';
import { resolveVoiceKey, transcribeWithAsr, synthesizeWithTts } from '../src/wechat/voice.js';

const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const GROUP = '10001@chatroom';
const KEY_OWNER = `wechat:${ACCOUNT}:private:${OWNER}`;

let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `（${extra}）` : ''}`); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };
const fails = (result, code, label) => {
  checks += 1;
  assert.equal(result.ok, false, `${label}: ok 应为 false`);
  assert.equal(result.code, code, `${label}: code`);
  assert.equal(typeof result.error, 'string', `${label}: error 应为字符串`);
  assert.equal(typeof result.hint, 'string', `${label}: hint 应为字符串`);
  assert.equal(normalizeErrorResponse(result).ok, true, `${label}: 失败对象符合协议`);
};

const tempDirs = [];
const helpers = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s6-voice-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
function writeHelperState(dir, helper) {
  const wechatDir = path.join(dir, 'wechat');
  fs.mkdirSync(wechatDir, { recursive: true });
  fs.writeFileSync(path.join(wechatDir, 'helper.json'), JSON.stringify({
    host: '127.0.0.1', port: helper.port, token: helper.token, pid: process.pid,
    version: '0.1.0-mock', protocolVersion: 1, startedAt: new Date().toISOString(), adapter: 'mock', simulated: true,
  }, null, 2), { mode: 0o600 });
}
async function makeEnv(prefix = 'env') {
  const dir = tempDir(prefix);
  const helper = await createMockHelper({ expectedAccount: ACCOUNT, mediaDir: path.join(dir, 'wechat', 'media') });
  helpers.push(helper);
  writeHelperState(dir, helper);
  // 一条「可识别 WAV」的语音消息（mock 媒体字节 + mime/ext 可脚本化），供 ASR 成功路径使用
  const wav = makeWav();
  helper.pushMessage(OWNER, {
    msgId: 'wxmsg-voice-wav-1', chatId: OWNER, chatType: 'private', senderId: OWNER, senderName: '主人', text: '',
    timestamp: 1800000060000, mentionedMe: false, quote: null, quotedMe: false,
    media: [{ mediaId: 'media-wav-0001', type: 'voice', mime: 'audio/wav', sizeBytes: wav.length, durationMs: 1200, width: 0, height: 0 }],
  });
  helper.state.mediaBytes.set('wxmsg-voice-wav-1|media-wav-0001', { bytes: wav, mime: 'audio/wav', ext: 'wav' });
  helper.pushMessage(OWNER, {
    msgId: 'wxmsg-voice-wav-2', chatId: OWNER, chatType: 'private', senderId: OWNER, senderName: '主人', text: '',
    timestamp: 1800000061000, mentionedMe: false, quote: null, quotedMe: false,
    media: [{ mediaId: 'media-wav-0002', type: 'voice', mime: 'audio/wav', sizeBytes: wav.length, durationMs: 900, width: 0, height: 0 }],
  });
  helper.state.mediaBytes.set('wxmsg-voice-wav-2|media-wav-0002', { bytes: wav, mime: 'audio/wav', ext: 'wav' });
  // 3..6 号：未成功转写过的语音，用于「失败不编造、失败不写缓存」的各种供应商响应
  for (const n of [3, 4, 5, 6]) {
    helper.pushMessage(OWNER, {
      msgId: `wxmsg-voice-wav-${n}`, chatId: OWNER, chatType: 'private', senderId: OWNER, senderName: '主人', text: '',
      timestamp: 1800000060000 + n * 1000, mentionedMe: false, quote: null, quotedMe: false,
      media: [{ mediaId: `media-wav-000${n}`, type: 'voice', mime: 'audio/wav', sizeBytes: wav.length, durationMs: 800, width: 0, height: 0 }],
    });
    helper.state.mediaBytes.set(`wxmsg-voice-wav-${n}|media-wav-000${n}`, { bytes: wav, mime: 'audio/wav', ext: 'wav' });
  }
  return { dir, helper, wav };
}
function makeWav() {
  const buf = Buffer.alloc(220);
  buf.write('RIFF', 0, 'ascii'); buf.writeUInt32LE(212, 4); buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(8000, 28); buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34);
  buf.write('data', 36, 'ascii'); buf.writeUInt32LE(176, 40);
  return buf;
}
function makeConfig(voice = {}, send = {}) {
  return {
    admin: [OWNER],
    allow: { private: [FRIEND], groups: [GROUP] },
    deny: { users: [] },
    send: {
      splitReplies: true, maxBubbles: 4, maxCharsPerBubble: 180, minIntervalMs: 0, maxIntervalMs: 0,
      perChatPerMinute: send.perChatPerMinute ?? 20, globalPerMinute: send.globalPerMinute ?? 50,
      outbox: { maxAttempts: 3, retryBaseMs: 100, maxAgeMs: 60000 },
    },
    voice: { asr: voice.asr || {}, tts: voice.tts || {} },
  };
}
function makeStub() {
  const calls = [];
  let respond = async () => ({ ok: false, status: 500, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    return respond(String(url), init);
  };
  return { calls, fetchImpl, setRespond(fn) { respond = fn; } };
}
function makeService(dir, config, stub, extra = {}) {
  let now = 1_900_000_000_000;
  const clock = { get now() { return now; }, advance(ms) { now += ms; } };
  const service = createWechatToolService({
    dataRoot: dir, getWechatConfig: () => config, now: () => now, sleep: async () => {}, random: () => 0.5,
    helperOptions: { healthTimeoutMs: 500, timeoutMs: 2000, sendTimeoutMs: 4000 },
    voiceOptions: { fetchImpl: stub.fetchImpl, env: extra.env || {}, dshHome: extra.dshHome || '', credentials: extra.credentials || null, asrBaseUrl: 'http://127.0.0.1:18101/v1', ttsBaseUrl: 'http://127.0.0.1:18102', asrTimeoutMs: 3000, ttsTimeoutMs: 3000 },
    ...(extra.voiceDailyMax ? { voiceDailyMax: extra.voiceDailyMax } : {}),
  });
  return { service, clock };
}
function wavResponse(durationMs = 1234) {
  const wav = makeWav();
  return { ok: true, status: 200, headers: { get: (k) => (String(k).toLowerCase() === 'x-duration-ms' ? String(durationMs) : (String(k).toLowerCase() === 'content-type' ? 'audio/wav' : null)) }, arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength), json: async () => ({}) };
}
const SECRET = 'sk-voice-test-secret-0123456789abcdef';

try {
  // ── 1. 默认关：不转写、不合成、不发请求、不写缓存 ───────────────────────────
  {
    const env = await makeEnv('default');
    const stub = makeStub();
    const { service } = makeService(env.dir, makeConfig({ asr: { enabled: false, provider: 'dashscope', model: 'qwen3-asr-flash', keyRef: 'K' }, tts: { enabled: false, provider: 'voxd', voice: 'x' } }), stub, { env: { K: SECRET } });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const asr = await service.callTool({ name: 'wx_transcribe_voice', token, args: { msgId: 'wxmsg-voice-wav-1', mediaId: 'media-wav-0001' } });
    fails(asr, 'WECHAT_VOICE_ASR_DISABLED', 'ASR 默认关 → 明确拒绝');
    ok(asr.hint.includes('默认关闭') || asr.error.includes('默认关闭'), 'ASR 关闭提示写清默认关闭');
    const tts = await service.callTool({ name: 'wx_send_voice', token, args: { text: '晚安呀' } });
    fails(tts, 'WECHAT_VOICE_TTS_DISABLED', 'TTS 默认关 → 明确拒绝');
    ok(tts.hint.includes('开启') || tts.hint.includes('默认'), 'TTS 关闭提示可照做');
    eq(stub.calls.length, 0, '默认关时不发出任何网络请求');
    eq(env.helper.getSent().length, 0, '默认关时不发送任何消息');
    ok(!fs.existsSync(path.join(env.dir, 'wechat', 'voice-transcripts.json')), '默认关时不写转写缓存');
    const audit = fs.readFileSync(path.join(env.dir, 'wechat', 'audit.jsonl'), 'utf8');
    ok(audit.includes('WECHAT_VOICE_ASR_DISABLED') && audit.includes('WECHAT_VOICE_TTS_DISABLED') && !audit.includes(SECRET), '审计记关闭错误码且不含密钥');
    // 用真配置的默认归一（不传 voice 覆盖）也应默认关
    const { service: svcDef } = makeService(env.dir, makeConfig(), stub, { env: { K: SECRET } });
    const tokenDef = svcDef.issueWechatSessionToken({ key: KEY_OWNER }).token;
    fails(await svcDef.callTool({ name: 'wx_send_voice', token: tokenDef, args: { text: '在吗' } }), 'WECHAT_VOICE_TTS_DISABLED', '未写 voice 块时 S1 默认值关闭 TTS');
    fails(await svcDef.callTool({ name: 'wx_transcribe_voice', token: tokenDef, args: { msgId: 'wxmsg-voice-wav-1', mediaId: 'media-wav-0001' } }), 'WECHAT_VOICE_ASR_DISABLED', '未写 voice 块时 S1 默认值关闭 ASR');
    eq(stub.calls.length, 0, '默认配置仍零外部请求');
  }

  // ── 2. ASR 开启但未配置 / 缺密钥 / 音频不支持：不猜内容、不请求 ──────────────
  {
    const env = await makeEnv('asr-config');
    const stub = makeStub();
    const tokenFor = (service) => service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    // provider 空
    {
      const { service } = makeService(env.dir, makeConfig({ asr: { enabled: true, provider: '', model: '', keyRef: '' } }), stub, { env: {} });
      const token = tokenFor(service);
      const r = await service.callTool({ name: 'wx_transcribe_voice', token, args: { msgId: 'wxmsg-voice-wav-1', mediaId: 'media-wav-0001' } });
      fails(r, 'WECHAT_VOICE_NOT_CONFIGURED', 'ASR 开启但 provider 空 → NOT_CONFIGURED');
    }
    // 不支持的 provider
    {
      const { service } = makeService(env.dir, makeConfig({ asr: { enabled: true, provider: 'some-bogus', model: 'm', keyRef: 'K' } }), stub, { env: { K: SECRET } });
      const r = await service.callTool({ name: 'wx_transcribe_voice', token: tokenFor(service), args: { msgId: 'wxmsg-voice-wav-1', mediaId: 'media-wav-0001' } });
      fails(r, 'WECHAT_VOICE_NOT_CONFIGURED', '未知 provider → NOT_CONFIGURED');
    }
    // openai 但没 key
    {
      const { service } = makeService(env.dir, makeConfig({ asr: { enabled: true, provider: 'openai', model: '', keyRef: 'OPENAI_ASR_MISSING' } }), stub, { env: {} });
      const r = await service.callTool({ name: 'wx_transcribe_voice', token: tokenFor(service), args: { msgId: 'wxmsg-voice-wav-1', mediaId: 'media-wav-0001' } });
      fails(r, 'WECHAT_VOICE_KEY_MISSING', 'ASR 没密钥 → KEY_MISSING');
      ok(r.hint.includes('keyRef') || r.hint.includes('密钥'), '缺密钥提示指出 keyRef/配置位置');
    }
    eq(stub.calls.length, 0, '未配置/缺密钥时不发任何外部请求');
    // 原生 .silk 语音：即使开了 ASR 且配了 key 也不能假装识别
    {
      const { service } = makeService(env.dir, makeConfig({ asr: { enabled: true, provider: 'openai', model: '', keyRef: 'K' } }), stub, { env: { K: SECRET } });
      const r = await service.callTool({ name: 'wx_transcribe_voice', token: tokenFor(service), args: { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0002' } });
      fails(r, 'WECHAT_VOICE_UNSUPPORTED_AUDIO', '原生 .silk 暂不支持 → 如实拒绝（不猜）');
      ok(r.hint.includes('S8') || r.hint.includes('转码'), '音频不支持提示指向 S8 真机转码');
      eq(stub.calls.length, 0, '音频不支持时不调用 ASR 服务');
      // 图片 mediaId 当语音转写 → 明确类型错误
      const wrongType = await service.callTool({ name: 'wx_transcribe_voice', token: tokenFor(service), args: { msgId: 'wxmsg-fixture-0006', mediaId: 'media-fixture-0001' } });
      fails(wrongType, 'WECHAT_MEDIA_UNSUPPORTED', '图片 mediaId 不能当语音转写');
      // 缺参数/令牌
      fails(await service.callTool({ name: 'wx_transcribe_voice', token: tokenFor(service), args: { msgId: 'wxmsg-voice-wav-1' } }), 'WECHAT_INVALID_REQUEST', '缺 mediaId → INVALID_REQUEST');
      fails(await service.callTool({ name: 'wx_transcribe_voice', token: 'wxs_invalid_token_00000000000000000000000000000000', args: { msgId: 'wxmsg-voice-wav-1', mediaId: 'media-wav-0001' } }), 'WECHAT_TOKEN_INVALID', '错令牌 → TOKEN_INVALID');
    }
  }

  // ── 3. ASR stub 成功（dashscope 兼容 / openai）、缓存、失败不编造、密钥不泄露 ──
  {
    const env = await makeEnv('asr-ok');
    const stub = makeStub();
    // dashscope
    stub.setRespond(async (url, init) => {
      ok(url === 'http://127.0.0.1:18101/v1/chat/completions', 'dashscope ASR URL 走注入的回环 baseUrl', url);
      const body = JSON.parse(String(init.body));
      eq(body.model, 'qwen3-asr-flash', 'dashscope 默认模型 qwen3-asr-flash');
      eq(body.messages[0].content[0].type, 'input_audio', 'dashscope 用 input_audio 内容块');
      eq(body.messages[0].content[0].input_audio.format, 'wav', 'input_audio.format=wav');
      eq(Buffer.from(body.messages[0].content[0].input_audio.data, 'base64').equals(env.wav), true, '音频以 base64 传给 stub（字节一致）');
      eq(init.headers.authorization, `Bearer ${SECRET}`, '密钥只走 Authorization 头');
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '你好呀，今天过得怎么样' } }] }) };
    });
    const { service } = makeService(env.dir, makeConfig({ asr: { enabled: true, provider: 'dashscope', model: '', keyRef: 'DS_ASR_KEY' } }), stub, { env: { DS_ASR_KEY: SECRET } });
    const token = service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const r1 = await service.callTool({ name: 'wx_transcribe_voice', token, args: { msgId: 'wxmsg-voice-wav-1', mediaId: 'media-wav-0001' } });
    ok(r1.ok === true && r1.transcript === '你好呀，今天过得怎么样' && r1.provider === 'dashscope' && r1.model === 'qwen3-asr-flash' && r1.cached === false, 'dashscope stub 转写成功并返回 transcript');
    eq(stub.calls.length, 1, '首次转写调用一次 stub');
    const r1b = await service.callTool({ name: 'wx_transcribe_voice', token, args: { msgId: 'wxmsg-voice-wav-1', mediaId: 'media-wav-0001' } });
    ok(r1b.ok === true && r1b.cached === true && r1b.transcript === r1.transcript, '同一语音二次转写命中缓存（不再请求/不再花钱）');
    eq(stub.calls.length, 1, '缓存命中不增加外部请求');
    const cacheFile = path.join(env.dir, 'wechat', 'voice-transcripts.json');
    ok(fs.existsSync(cacheFile) && JSON.parse(fs.readFileSync(cacheFile, 'utf8')).items && Object.keys(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).items).length === 1, '转写缓存落 dataRoot/wechat/voice-transcripts.json（受管，不在日志）');
    ok(!JSON.stringify(r1).includes(SECRET) && !JSON.stringify(r1b).includes(SECRET), '转写响应不含密钥');
    // openai（multipart /audio/transcriptions）
    stub.setRespond(async (url, init) => {
      eq(url, 'http://127.0.0.1:18101/v1/audio/transcriptions', 'openai ASR URL = /audio/transcriptions');
      ok(init.body instanceof FormData, 'openai ASR 以 multipart FormData 上传');
      eq(init.body.get('model'), 'whisper-1', 'openai 默认模型 whisper-1');
      eq(init.headers.authorization, `Bearer ${SECRET}`, 'openai 密钥只走 Authorization 头');
      return { ok: true, status: 200, json: async () => ({ text: '  早上好呀  ' }) };
    });
    const { service: svcO } = makeService(env.dir, makeConfig({ asr: { enabled: true, provider: 'openai', model: '', keyRef: 'OA_ASR_KEY' } }), stub, { env: { OA_ASR_KEY: SECRET } });
    const tokenO = svcO.issueWechatSessionToken({ key: KEY_OWNER }).token;
    const r2 = await svcO.callTool({ name: 'wx_transcribe_voice', token: tokenO, args: { msgId: 'wxmsg-voice-wav-2', mediaId: 'media-wav-0002' } });
    ok(r2.ok === true && r2.transcript === '早上好呀' && r2.provider === 'openai' && r2.model === 'whisper-1', 'openai stub 转写成功（trim 后 transcript）');
    // 失败路径：401 / 500 / 空结果 / 网络异常 —— 不编造内容
    const lastCalls = stub.calls.length;
    const failCases = [
      [{ ok: false, status: 401, json: async () => ({ error: 'bad key' }) }, 'WECHAT_VOICE_KEY_REJECTED', 'stub 401 → KEY_REJECTED'],
      [{ ok: false, status: 500, json: async () => ({}) }, 'WECHAT_VOICE_ASR_FAILED', 'stub 500 → ASR_FAILED'],
      [{ ok: true, status: 200, json: async () => ({ text: '   ' }) }, 'WECHAT_VOICE_ASR_FAILED', 'stub 空文本 → ASR_FAILED（不编造）'],
      [{ ok: true, status: 200, json: async () => ({}) }, 'WECHAT_VOICE_ASR_FAILED', 'stub 无法解析 → ASR_FAILED'],
    ];
    for (const [resp, code, label] of failCases) {
      stub.setRespond(async () => resp);
      const rr = await svcO.callTool({ name: 'wx_transcribe_voice', token: tokenO, args: { msgId: 'wxmsg-voice-wav-3', mediaId: 'media-wav-0003' } });
      fails(rr, code, label);
      ok(!('transcript' in rr), `${label}: 失败结果不带 transcript`);
    }
    stub.setRespond(async () => { const e = new Error('connect ECONNREFUSED'); throw e; });
    const netFail = await svcO.callTool({ name: 'wx_transcribe_voice', token: tokenO, args: { msgId: 'wxmsg-voice-wav-3', mediaId: 'media-wav-0003' } });
    fails(netFail, 'WECHAT_VOICE_ASR_FAILED', '网络失败 → ASR_FAILED');
    ok(!('transcript' in netFail), '网络失败不带 transcript');
    const auditText = fs.readFileSync(path.join(env.dir, 'wechat', 'audit.jsonl'), 'utf8');
    ok(!auditText.includes(SECRET) && !auditText.includes('你好呀，今天过得怎么样') && !auditText.includes('早上好呀'), '审计不含密钥与转写正文');
    ok(!fs.readFileSync(cacheFile, 'utf8').includes(SECRET), '转写缓存文件不含密钥');
    ok(stub.calls.length > lastCalls, '失败路径确实调用了 stub 而不是提前伪造成功');
  }

  // ── 4. resolveVoiceKey：环境变量 / DSH 凭据引用 / .credentials.yaml / model-keys.json（不泄露）───
  {
    const home = tempDir('dsh-home');
    fs.writeFileSync(path.join(home, '.credentials.yaml'), 'MY_YAML_REF: sk-from-yaml-file\nOTHER: should-not-be-read\n', { mode: 0o600 });
    const k1 = await resolveVoiceKey({ keyRef: 'MY_YAML_REF', provider: 'dashscope', env: {}, dshHome: home });
    ok(k1.configured === true && k1.key === 'sk-from-yaml-file' && k1.source === 'dsh.credentials', 'keyRef 从 ~/.dsh/.credentials.yaml 单行解析');
    const k2 = await resolveVoiceKey({ keyRef: 'MY_ENV_REF', provider: 'openai', env: { MY_ENV_REF: 'sk-env-value' }, dshHome: '' });
    ok(k2.configured === true && k2.key === 'sk-env-value' && k2.source === 'env.MY_ENV_REF', 'keyRef 从环境变量解析');
    const k3 = await resolveVoiceKey({ keyRef: '', provider: 'openai', env: { OPENAI_API_KEY: 'sk-openai-env' } });
    ok(k3.configured === true && k3.key === 'sk-openai-env', 'keyRef 留空时跟随供应商默认环境变量 OPENAI_API_KEY');
    const creds = { resolve: async (ref) => (ref === 'CRED_REF' ? { value: 'sk-from-credentials' } : null) };
    const k4 = await resolveVoiceKey({ keyRef: 'CRED_REF', provider: 'openai', env: { CRED_REF: 'sk-env-lower-priority' }, credentials: creds });
    ok(k4.configured === true && k4.key === 'sk-from-credentials' && k4.source === 'credentials.CRED_REF', '注入的 credentials.resolve 优先（DSH 凭据 seam）');
    const k5 = await resolveVoiceKey({ keyRef: 'NOPE_REF', provider: 'openai', env: {}, dshHome: home });
    ok(k5.configured === false && k5.code === 'WECHAT_VOICE_KEY_MISSING' && !JSON.stringify(k5).includes('sk-'), '缺密钥返回 MISSING 且不回显任何密钥');
    ok(!JSON.stringify(k1).match(/sk-from-yaml-file[\s\S]*sk-from-yaml-file/) && k1.key === 'sk-from-yaml-file', '解析结果只含单个 key 字段');
    // 直接调 transcribeWithAsr: 不支持的格式、缺 fetch
    const bad = await transcribeWithAsr({ asrConfig: { enabled: true, provider: 'openai', model: '', keyRef: 'X' }, audioPath: path.join(home, 'voice.silk'), buffer: Buffer.from('x'), mime: 'audio/silk', env: { X: 'k' }, fetchImpl: async () => { throw new Error('should not fetch'); } });
    fails(bad, 'WECHAT_VOICE_UNSUPPORTED_AUDIO', 'transcribeWithAsr 直接调用也拒绝 .silk');
    const bad2 = await transcribeWithAsr({ asrConfig: { enabled: true, provider: 'openai', model: '', keyRef: 'X' }, audioPath: path.join(home, 'voice.wav'), buffer: Buffer.alloc(0), mime: 'audio/wav', env: { X: 'k' }, fetchImpl: async () => { throw new Error('should not fetch'); } });
    fails(bad2, 'WECHAT_VOICE_ASR_FAILED', '空音频不转写');
  }

  // ── 5. TTS：默认关已测；开启后本机 voxd 复用 / 云端兼容 / 失败 / 上限 / 敏感拦截 ──
  {
    const env = await makeEnv('tts');
    const stub = makeStub();
    const tokenFor = (service) => service.issueWechatSessionToken({ key: KEY_OWNER }).token;
    // 5.1 本机 voxd（复用 voice-tts.js synthesizeToFile）成功 + 发送
    stub.setRespond(async (url, init) => {
      eq(url, 'http://127.0.0.1:18102/v1/speak/file', '本地 TTS 走现有 voxd /v1/speak/file（注入回环地址）');
      const body = JSON.parse(String(init.body));
      if (body.text === '晚安呀，做个好梦') {
        eq(body.text, '晚安呀，做个好梦', '合成文本透传');
        eq(body.format, 'wav', '请求 format=wav');
        eq(body.voice, 'xiaoyu', '配置的音色透传');
      }
      ok(!JSON.stringify(init.headers).includes(SECRET), '本地 voxd 请求不带供应商密钥');
      return wavResponse(1234);
    });
    const ttsCfg = { enabled: true, provider: 'voxd', model: '', voice: 'xiaoyu', keyRef: '' };
    const { service } = makeService(env.dir, makeConfig({ tts: ttsCfg }), stub, { voiceDailyMax: 3 });
    const token = tokenFor(service);
    const sent = await service.callTool({ name: 'wx_send_voice', token, args: { text: '晚安呀，做个好梦' } });
    ok(sent.ok === true && sent.sent === 1 && sent.channel === 'bg-window' && sent.voice && sent.voice.provider === 'voxd' && sent.voice.durationMs === 1234, 'TTS(voxd stub) 合成成功并走发送链发出语音');
    ok(!JSON.stringify(sent).includes(path.join('voice-out')) && !JSON.stringify(sent).includes('.wav'), '语音发送结果不暴露受管文件路径');
    const sentEntry = env.helper.getSent().at(-1);
    eq(sentEntry.kind, 'voice', 'helper 收到 kind=voice');
    eq(sentEntry.durationMs, 1234, 'voice durationMs 透传合成时长');
    ok(fs.realpathSync(sentEntry.filePath).startsWith(fs.realpathSync(path.join(env.dir, 'wechat', 'media', 'voice-out')) + path.sep), '发给 helper 的语音文件位于受管 voice-out 目录');
    ok(fs.existsSync(sentEntry.filePath) && path.extname(sentEntry.filePath) === '.wav', '合成音频是受管目录里的真实 .wav 文件');
    // 5.2 敏感内容 / 过长 / 空 → 在合成前被拒（不调用 stub）
    const callsBefore = stub.calls.length;
  fails(await service.callTool({ name: 'wx_send_voice', token, args: { text: 'C:\\Users\\user\\secret.txt 发你看看' } }), 'WECHAT_SENSITIVE_BLOCKED', '语音文本含本机路径 → SENSITIVE_BLOCKED');
    fails(await service.callTool({ name: 'wx_send_voice', token, args: { text: '啊'.repeat(501) } }), 'WECHAT_VOICE_TEXT_TOO_LONG', '超过 500 字 → TEXT_TOO_LONG');
    fails(await service.callTool({ name: 'wx_send_voice', token, args: { text: '   ' } }), 'WECHAT_INVALID_REQUEST', '空文本 → INVALID_REQUEST');
  fails(await service.callTool({ name: 'wx_send_voice', token, args: { text: '正常文本', filePath: 'C:\\Users\\user\\x.wav' } }), 'WECHAT_INVALID_REQUEST', 'wx_send_voice 不接受 filePath');
    eq(stub.calls.length, callsBefore, '被拒的语音文本不会触发合成');
    // 5.3 helper 明确拒绝语音发送 → 不谎报
    env.helper.queueSend({ ok: false, code: 'WECHAT_FEATURE_DISABLED', error: '真实通道语音发送未开放', hint: '如实告知' });
    const denied = await service.callTool({ name: 'wx_send_voice', token, args: { text: '第二条语音' } });
    ok(denied.ok === false && denied.code === 'WECHAT_FEATURE_DISABLED' && denied.failed === 1 && denied.results[0].status === 'failed', 'helper 拒绝语音 → 如实失败（不谎报已发）', JSON.stringify(denied).slice(0, 300));
    // 5.4 helper 结果未知 → unknown，不重发
    env.helper.queueSend('fail-send-unknown');
    const unknown = await service.callTool({ name: 'wx_send_voice', token, args: { text: '第三条语音' } });
    ok(unknown.ok === false && unknown.code === 'WECHAT_SEND_UNKNOWN' && unknown.results[0].status === 'unknown', 'helper SEND_UNKNOWN → unknown');
    const sentCount = env.helper.getSent().length;
    let nowClock = 5000; // advance enough for outbox retry timing? unknown 永不重发，不需要等
    await service.processWechatOutbox();
    eq(env.helper.getSent().length, sentCount, 'unknown 语音条目不会被 outbox 自动重发');
    // 5.5 每日上限（voiceDailyMax=3，已尝试 3 次：sent/denied/unknown）
    const limited = await service.callTool({ name: 'wx_send_voice', token, args: { text: '第四条语音' } });
    fails(limited, 'WECHAT_DAILY_LIMIT', '语音回复达到每日上限 → DAILY_LIMIT');
    // 5.6 TTS 失败（vendored synthesizeToFile 抛错）→ WECHAT_VOICE_TTS_FAILED，不发空音频
    {
      const stub2 = makeStub();
      stub2.setRespond(async () => ({ ok: false, status: 503, json: async () => ({ detail: 'voxd down' }), headers: { get: () => null } }));
      const { service: svcF } = makeService(env.dir, makeConfig({ tts: ttsCfg }), stub2, {});
      const tokenF = tokenFor(svcF);
      const before = env.helper.getSent().length;
      const failed = await svcF.callTool({ name: 'wx_send_voice', token: tokenF, args: { text: '合成会失败' } });
      fails(failed, 'WECHAT_VOICE_TTS_FAILED', 'voxd 503 → TTS_FAILED');
      eq(env.helper.getSent().length, before, '合成失败时不发送任何语音');
      ok(String(failed.error).includes('503') || String(failed.error).includes('TTS'), 'TTS 失败原因如实转述');
    }
    // 5.7 云端兼容 /audio/speech（需 keyRef）：缺密钥 → MISSING 且不请求；有密钥 → stub 成功
    {
      const stub3 = makeStub();
      stub3.setRespond(async () => wavResponse(777));
      const cfgNoKey = makeConfig({ tts: { enabled: true, provider: 'openai', model: '', voice: 'alloy', keyRef: 'TTS_KEY_MISSING' } });
      const { service: svcNoKey } = makeService(env.dir, cfgNoKey, stub3, { env: {} });
      const r = await svcNoKey.callTool({ name: 'wx_send_voice', token: tokenFor(svcNoKey), args: { text: '云端缺密钥' } });
      fails(r, 'WECHAT_VOICE_KEY_MISSING', '云端 TTS 缺密钥 → KEY_MISSING');
      eq(stub3.calls.length, 0, '缺密钥时不请求云端 TTS');
      const cfgKey = makeConfig({ tts: { enabled: true, provider: 'openai', model: 'tts-1', voice: 'alloy', keyRef: 'TTS_KEY_OK' } });
      const { service: svcKey } = makeService(env.dir, cfgKey, stub3, { env: { TTS_KEY_OK: SECRET } });
      const tokenK = tokenFor(svcKey);
      let captured = null;
      stub3.setRespond(async (url, init) => {
        captured = { url, init };
        return wavResponse(777);
      });
      // 确保服务实例的 voiceOptions 用的是这个 stub3：makeService 创建时传入了 stub3
      const okr = await svcKey.callTool({ name: 'wx_send_voice', token: tokenK, args: { text: '云端合成成功' } });
      ok(okr.ok === true && okr.sent === 1 && okr.voice.provider === 'openai' && okr.voice.durationMs > 0, '云端兼容 /audio/speech stub 合成并发送成功（含从 WAV 解析时长）', JSON.stringify(okr).slice(0, 300));
      ok(captured && captured.url === 'http://127.0.0.1:18102/audio/speech', '云端 TTS URL = 注入 baseUrl + /audio/speech');
      const cb = JSON.parse(String(captured.init.body));
      ok(cb.model === 'tts-1' && cb.voice === 'alloy' && cb.input === '云端合成成功' && cb.response_format === 'wav', '云端 TTS 请求体 model/voice/input/format 正确');
      eq(captured.init.headers.authorization, `Bearer ${SECRET}`, '云端 TTS 密钥只走 Authorization 头');
      ok(!JSON.stringify(okr).includes(SECRET) && !JSON.stringify(okr).includes('.wav'), '云端 TTS 结果不含密钥/路径');
      const last = env.helper.getSent().at(-1);
      eq(last.kind, 'voice', '云端合成后同样经 helper 发送 voice');
      ok(fs.realpathSync(last.filePath).startsWith(fs.realpathSync(path.join(env.dir, 'wechat', 'media', 'voice-out')) + path.sep), '云端合成音频写入受管 voice-out 后再发');
      // 401 拒绝 → KEY_REJECTED（不泄露 key）
      stub3.setRespond(async () => ({ ok: false, status: 401, json: async () => ({ error: 'invalid api key' }) }));
      const rej = await svcKey.callTool({ name: 'wx_send_voice', token: tokenK, args: { text: '会被拒绝' } });
      fails(rej, 'WECHAT_VOICE_KEY_REJECTED', '云端 TTS 401 → KEY_REJECTED');
      ok(!JSON.stringify(rej).includes(SECRET), '被拒结果不含密钥');
    }
    // 5.8 发送限频仍生效（perChatPerMinute=1）
    {
      const stub4 = makeStub();
      stub4.setRespond(async () => wavResponse(500));
      const { service: svcR } = makeService(env.dir, makeConfig({ tts: { enabled: true, provider: 'voxd', voice: 'v' } }, { perChatPerMinute: 1, globalPerMinute: 100 }), stub4, {});
      const tokenR = tokenFor(svcR);
      // 该 dataRoot 共享 limiter 是新实例（每 service 一份）；先清掉前面已用的额度：直接新建一个独立目录更干净
      const envR = await makeEnv('ratelimit');
      const { service: svcR2 } = makeService(envR.dir, makeConfig({ tts: { enabled: true, provider: 'voxd', voice: 'v' } }, { perChatPerMinute: 1, globalPerMinute: 100 }), stub4, {});
      const tokenR2 = svcR2.issueWechatSessionToken({ key: KEY_OWNER }).token;
      const first = await svcR2.callTool({ name: 'wx_send_voice', token: tokenR2, args: { text: '第一条' } });
      ok(first.ok === true && first.sent === 1, '限频测试第一条语音发出');
      const second = await svcR2.callTool({ name: 'wx_send_voice', token: tokenR2, args: { text: '第二条' } });
      fails(second, 'WECHAT_RATE_LIMITED', '同一会话每分钟 1 条：第二条语音被限频');
    }
    // 审计不含密钥/正文
    const auditAll = fs.readFileSync(path.join(env.dir, 'wechat', 'audit.jsonl'), 'utf8');
    ok(!auditAll.includes(SECRET) && !auditAll.includes('晚安呀，做个好梦') && !auditAll.includes('云端合成成功'), '语音审计不含密钥/正文');
  }

  // ── 6. 总审计再扫一遍：全目录文本日志类文件不含测试密钥 ─────────────────────
  {
    const keyText = 'sk-voice-test-secret';
    const hits = [];
    for (const dir of tempDirs) {
      const walk = (d) => {
        for (const name of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, name.name);
          if (name.isDirectory()) { walk(p); continue; }
          if (!/\.(jsonl|json|log|txt)$/i.test(name.name) && name.name !== 'helper.json') continue;
          try { if (name.name === 'helper.json') continue; const text = fs.readFileSync(p, 'utf8'); if (text.includes(keyText)) hits.push(p); } catch { /* ignore */ }
        }
      };
      walk(dir);
    }
    eq(hits.map((p) => path.basename(p)), [], '临时数据目录的审计/缓存/outbox 文件都不含明文密钥');
  }

  console.log(`✅ test-wechat-voice 通过（${checks} 项断言）`);
} finally {
  for (const h of helpers) { try { await h.stop(); } catch { /* ignore */ } }
  const base = fs.realpathSync(os.tmpdir());
  for (const dir of tempDirs) {
    const real = fs.realpathSync(dir);
    if (path.dirname(real) === base && path.basename(real).startsWith('genzai-s6-voice-')) fs.rmSync(real, { recursive: true, force: true });
  }
}
