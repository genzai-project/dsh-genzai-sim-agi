// P56-R9：手机 PWA 纯逻辑/加密互操作测试（不需要 DOM，不启动网关）。
//
// 证明什么：
//   · client-core.uploadAad 与服务端 mobile-service.js 的 AAD 逐字节一致；nonce/AEAD 往返、篡改失败；
//   · client-core 计数器 + 共享 sealEnvelope/openEnvelope/重放窗口的配合；
//   · pairCode/指纹核对（R2 冻结向量）；指纹不符 → MOBILE_FINGERPRINT，不会静默接受；
//   · 错误分类/重试策略/退避/诊断信息（不含 seed/token/路径）。
// 不证明什么：浏览器 IndexedDB / 真机 / SSE（由 test-mobile-gateway 与重启后的 R13 验）。
//
// 运行：node scripts/test-mobile-pwa-crypto.mjs
import {
  aeadDecrypt, aeadEncrypt, b64uEncode, utf8,
} from '../src/mobile/crypto.js';
import {
  VERSION, createReplayWindow, envelopeNonce, openEnvelope, sealEnvelope,
} from '../src/mobile/protocol.js';
import {
  decodePairPayload, encodePairPayload, fingerprintOf, pairCodeOf, verifyFingerprint,
} from '../src/mobile/pairing.js';
import {
  APP_VERSION, MESSAGE_MAX_CHARS, PAIR_POLL_MS, UPLOAD_MIMES,
  backoffDelay, classifyErrorBody, createCounter, downloadAad, formatDiagnostics, isStrongCode,
  retryDecisionFor, uploadAad, verifyPairActive, verifyPairReply,
} from '../plugins/dsh-genzai-sim-agi/mobile/client-core.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqCode = (value, code, label) => ok(value?.code === code, label, `实际 ${value?.code}`);
const throws = (fn, label) => {
  let threw = false;
  try { fn(); } catch { threw = true; }
  ok(threw, label);
};
const b64 = (bytes) => b64uEncode(bytes);
const seq = (start, length) => Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);

const NOW = 1_700_000_000_000;
const SID = b64(seq(0x11, 16));
const C2S_KEY = new Uint8Array(32).fill(0x21);
const S2C_KEY = new Uint8Array(32).fill(0x22);

// ── 1. 上传 AAD（与服务端 mobile-service.js uploadAad 同构）──────────────
{
  const aad = uploadAad({ v: 1, sid: SID, ctr: 7, ts: NOW, mime: 'image/png', bytes: 1234 });
  eq(aad, `genzai-mobile/v1 upload\n1\n${SID}\n7\n${NOW}\nimage/png\n1234`, 'upload AAD 逐字节向量');
  const download = downloadAad({ v: 1, sid: SID, ctr: 9, ts: NOW, mime: 'image/jpeg', bytes: 99 });
  eq(download, `genzai-mobile/v1 download\n1\n${SID}\n9\n${NOW}\nimage/jpeg\n99`, 'download AAD 逐字节向量');
  throws(() => uploadAad({ v: 1, sid: SID, ctr: 0, ts: NOW, mime: 'image/png', bytes: 1 }), 'AAD 拒绝 ctr=0');
  throws(() => uploadAad({ v: 1, sid: SID, ctr: 1, ts: NOW, mime: '', bytes: 1 }), 'AAD 拒绝空 mime');
  throws(() => uploadAad({ v: 1, sid: SID, ctr: 1, ts: NOW, mime: 'image/png', bytes: 0 }), 'AAD 拒绝 bytes=0');
  throws(() => uploadAad({ v: 1, sid: '', ctr: 1, ts: NOW, mime: 'image/png', bytes: 1 }), 'AAD 拒绝空 sid');
  eq(MESSAGE_MAX_CHARS, 4000, '正文上限 4000');
  eq(PAIR_POLL_MS, 1500, '配对轮询 1.5s');
  ok(UPLOAD_MIMES.includes('image/jpeg') && UPLOAD_MIMES.includes('image/png')
    && UPLOAD_MIMES.includes('image/webp') && UPLOAD_MIMES.includes('image/gif'), '上传类型白名单四种');
  eq(APP_VERSION, '1.0.0', 'PWA 版本常量');
}

// ── 2. 上传 AEAD：nonce/AAD/篡改 ────────────────────────────────────────
{
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33, 0x44]);
  const aadText = uploadAad({ v: VERSION, sid: SID, ctr: 3, ts: NOW, mime: 'image/png', bytes: bytes.length });
  const nonce = envelopeNonce('c2s', 3);
  const cipher = aeadEncrypt(C2S_KEY, nonce, utf8(aadText), bytes);
  ok(cipher.length === bytes.length + 16, 'AEAD 密文 = 明文 + 16B tag');
  const plain = aeadDecrypt(C2S_KEY, nonce, utf8(aadText), cipher);
  ok(Buffer.from(plain).equals(Buffer.from(bytes)), '上传密文解密逐字节一致');
  const tampered = Uint8Array.from(cipher);
  tampered[tampered.length - 1] ^= 1;
  throws(() => aeadDecrypt(C2S_KEY, nonce, utf8(aadText), tampered), '改 tag → 解密失败');
  throws(() => aeadDecrypt(C2S_KEY, envelopeNonce('c2s', 4), utf8(aadText), cipher), '改 nonce ctr → 解密失败');
  throws(() => aeadDecrypt(C2S_KEY, nonce, utf8(`${aadText}x`), cipher), '改 AAD → 解密失败');
}

// ── 3. 计数器 + 信封 + 重放窗口 ──────────────────────────────────────────
{
  const counter = createCounter();
  eq(counter.next(), 1, '客户端 ctr 从 1');
  eq(counter.next(), 2, '客户端 ctr 递增');
  eq(counter.value(), 2, '客户端 ctr value');
  counter.reset();
  eq(counter.next(), 1, '计数器可重置');

  const first = createCounter();
  const env1 = sealEnvelope({
    sid: SID, dir: 'c2s', ctr: first.next(), ts: NOW, key: C2S_KEY,
    payload: { action: 'send', text: '你好', clientId: b64(seq(0x40, 16)) },
  });
  eq(env1.ctr, 1, '信封 ctr=1');
  eq(env1.dir, 'c2s', '信封方向 c2s');
  const opened = openEnvelope(env1, { key: C2S_KEY, sid: SID, dir: 'c2s', now: NOW });
  ok(opened.ok === true, '信封能打开');
  eq(opened.payload.text, '你好', '信封 payload 一致');
  eq(opened.payload.clientId, b64(seq(0x40, 16)), '信封 clientId 一致');
  const withWrongKey = openEnvelope(env1, { key: S2C_KEY, sid: SID, dir: 'c2s', now: NOW });
  eqCode(withWrongKey, 'MOBILE_DECRYPT_FAILED', '错密钥 → 解密失败');

  const window = createReplayWindow();
  ok(window.check(1).ok === true, '窗口接受 ctr=1');
  window.commit(1);
  eqCode(window.check(1), 'MOBILE_REPLAY', '重复 ctr → MOBILE_REPLAY');
  ok(window.check(2).ok === true, '窗口接受 ctr=2');
  window.commit(2);
  eqCode(window.check(2 + 1025), 'MOBILE_CTR_JUMP', '跳太远 → MOBILE_CTR_JUMP');
  ok(window.check(2 + 64).ok === true, '窗口 64 内接受');
}

// ── 4. 配对：二维码/冻结 pairCode/指纹/确认 ─────────────────────────────
{
  const args = {
    pairId: b64(seq(0, 16)),
    pairSecret: b64(seq(0x10, 32)),
    serverEd25519Pub: b64(seq(0x30, 32)),
    deviceId: b64(seq(0xa0, 16)),
    deviceEd25519Pub: b64(seq(0x50, 32)),
  };
  const fingerprint = fingerprintOf(seq(0x30, 32));
  eq(fingerprint, 'd9c2e699586b948f4022c7994ffe14c6', '服务端指纹冻结向量');
  ok(verifyFingerprint(fingerprint.toUpperCase(), fingerprint), '指纹大小写不敏感');
  ok(!verifyFingerprint(fingerprint, 'd9c2e699586b948f4022c7994ffe14c7'), '指纹不同 → false');

  const pairCode = pairCodeOf(args);
  eq(pairCode, '081503', 'pairCode 冻结向量 A');
  eq(pairCodeOf({ ...args, deviceEd25519Pub: b64(seq(0x38, 32)) }), '034353', 'pairCode 前导 0 保留');
  eq(pairCodeOf({ ...args, deviceEd25519Pub: b64(seq(0x51, 32)) }), '800697', '换设备公钥 → 码不同');

  const payloadText = encodePairPayload({
    url: 'http://192.168.1.23:3199/m/', pairId: args.pairId, secret: args.pairSecret,
    fingerprint, name: '测试手机',
  });
  const decoded = decodePairPayload(`http://192.168.1.23:3199/m/#pair=${payloadText}`);
  ok(decoded.ok === true, '完整 URL（#pair=）能解析');
  eq(decoded.payload.pairId, args.pairId, '二维码 pairId');
  eq(decoded.payload.secret, args.pairSecret, '二维码 secret');
  eq(decoded.payload.fingerprint, fingerprint, '二维码指纹');
  const bare = decodePairPayload(payloadText);
  ok(bare.ok === true, '纯 payload 也能解析');

  const pendingToken = b64(seq(0x60, 32));
  const reply = {
    v: VERSION, ok: true, pending: true, pairCode, pendingToken,
    pairExpiresAt: new Date(NOW + 300_000).toISOString(), serverTime: NOW,
    deviceId: args.deviceId, serverEd25519Pub: args.serverEd25519Pub,
    fingerprint, gatewayName: 'GENZAI', maxImageBytes: 8 * 1024 * 1024, pollAfterMs: 1500,
  };
  const verified = verifyPairReply({ payload: decoded.payload, reply, fingerprintOf });
  ok(verified.ok === true, '配对响应核对通过');
  eq(verified.pairCode, pairCode, '核对后的 pairCode');
  eq(verified.pendingToken, pendingToken, '核对后的 pendingToken');
  eq(verified.serverEd25519Pub, args.serverEd25519Pub, '核对后的服务端公钥');
  eq(verified.expiresAt, NOW + 300_000, '核对后的过期时间');
  eq(verified.maxImageBytes, 8 * 1024 * 1024, '核对后的图片上限');

  eqCode(verifyPairReply({ payload: decoded.payload, reply: { ...reply, fingerprint: '0'.repeat(32) }, fingerprintOf }), 'MOBILE_FINGERPRINT', '响应指纹与二维码不一致');
  eqCode(verifyPairReply({ payload: decoded.payload, reply: { ...reply, serverEd25519Pub: b64(seq(0x31, 32)) }, fingerprintOf }), 'MOBILE_FINGERPRINT', '公钥与指纹不一致（防换钥）');
  eqCode(verifyPairReply({ payload: decoded.payload, reply: { ...reply, pendingToken: 'x' }, fingerprintOf }), 'MOBILE_PAIR_TOKEN', 'pendingToken 不完整');
  eqCode(verifyPairReply({ payload: decoded.payload, reply: { ...reply, pairCode: '12' }, fingerprintOf }), 'MOBILE_PAIR_SECRET', 'pairCode 不完整');
  eqCode(verifyPairReply({ payload: decoded.payload, reply: { ...reply, ok: false, code: 'MOBILE_PAIR_CANCELLED' }, fingerprintOf }), 'MOBILE_PAIR_CANCELLED', '电脑取消原样透传');
  eqCode(verifyPairReply({ payload: decoded.payload, reply: { ...reply, v: 2 }, fingerprintOf }), 'MOBILE_VERSION', '版本不符');

  const activeReply = {
    v: VERSION, ok: true, state: 'active', confirmed: true,
    device: { id: args.deviceId, name: '测试手机' },
    serverEd25519Pub: args.serverEd25519Pub, fingerprint, serverTime: NOW,
  };
  const active = verifyPairActive({ payload: decoded.payload, reply: activeReply, fingerprintOf });
  ok(active.ok === true, 'active 响应核对通过');
  eq(active.deviceName, '测试手机', 'active 返回设备名');
  eqCode(verifyPairActive({ payload: decoded.payload, reply: { ...activeReply, state: 'pending', confirmed: false }, fingerprintOf }), 'MOBILE_PAIR_PENDING', '未确认 → pending');
  eqCode(verifyPairActive({ payload: decoded.payload, reply: { ...activeReply, fingerprint: '1'.repeat(32) }, fingerprintOf }), 'MOBILE_FINGERPRINT', 'active 指纹不一致');
}

// ── 5. 错误分类/重试/退避/强确认/诊断 ──────────────────────────────────
{
  const body = classifyErrorBody({ ok: false, code: 'MOBILE_MAIN_OFF', error: '她不在', hint: '去开关页', notice: { v: 1 }, retryAfterMs: 3000 }, 409);
  eq(body.code, 'MOBILE_MAIN_OFF', '错误体 code');
  eq(body.error, '她不在', '错误体 error');
  eq(body.hint, '去开关页', '错误体 hint');
  ok(body.notice && body.retryAfterMs === 3000, '错误体保留 notice/retryAfterMs');
  const transport = classifyErrorBody(null, 0);
  eq(transport.code, 'MOBILE_INTERNAL', '无响应按内部错误');
  eq(transport.hint.includes('Wi-Fi'), true, '无响应给 Wi-Fi 提示');
  const bad = classifyErrorBody(null, 400);
  eq(bad.code, 'MOBILE_ENVELOPE_MALFORMED', '4xx 无 JSON → 格式错');

  eq(retryDecisionFor('MOBILE_INTERNAL', { transport: true }), 'same', '网络失败同 clientId 重试');
  eq(retryDecisionFor('MOBILE_MAIN_OFF'), 'same', '她不在可同 id 重试');
  eq(retryDecisionFor('MOBILE_RATE_LIMITED'), 'same', '限流可同 id 重试');
  eq(retryDecisionFor('MOBILE_DEVICE_REVOKED'), 'new', '被移出换新 id');
  eq(retryDecisionFor('MOBILE_CONFIRM_REQUIRED'), 'new', '需要确认换新 id');
  eq(retryDecisionFor('MOBILE_ACTION_UNKNOWN'), 'new', '未知动作换新 id');

  eq(backoffDelay(1), 1000, '退避 1s');
  eq(backoffDelay(2), 2000, '退避 2s');
  eq(backoffDelay(3), 4000, '退避 4s');
  eq(backoffDelay(10), 30000, '退避封顶 30s');

  ok(isStrongCode('STOP_MAIN') && isStrongCode('STOP_BRIDGE') && isStrongCode('RESTART_BRIDGE'), '强确认三码');
  ok(!isStrongCode('CONFIRM'), '普通确认不是强确认');

  const diag = formatDiagnostics({
    version: APP_VERSION, deviceId: b64(seq(0xa0, 16)), name: '我的手机',
    fingerprint: 'd9c2e699586b948f4022c7994ffe14c6', connected: true,
    lastSyncAt: NOW, lastCode: 'MOBILE_MAIN_OFF', userAgent: 'Mozilla/5.0 Android',
  });
  ok(diag.includes('GENZAI 手机端'), '诊断含版本行');
  ok(diag.includes('d9c2e699586b948f4022c7994ffe14c6'), '诊断含公开指纹');
  ok(diag.includes('已连接'), '诊断含连接状态');
  ok(!/seed|pairSecret|pendingToken|server-keys|data\/mobile|C:\\\\/i.test(diag), '诊断不含 seed/secret/token/路径');
  ok(!diag.includes('\u0000'), '诊断无控制字符');
}

console.log(`✓ test-mobile-pwa-crypto（${passed} 断言）`);
