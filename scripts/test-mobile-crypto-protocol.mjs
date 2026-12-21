// P56-R2：手机协议 v1 的纯模块测试（加密/协议/配对）。
//
// 证明什么：
//   · X-Wing 与 draft-connolly-cfrg-xwing-kem-10 Appendix C 向量 1 逐字节一致（公钥/密文/共享密钥）；
//   · Ed25519 / SHA-256 / HKDF（RFC 5869 A.1）/ XChaCha20-Poly1305 的往返、篡改、边界；
//   · transcript/密钥派生/信封/计数器窗口/换钥的确定性（冻结向量）；
//   · 握手状态机的成功与非成功分支（含 pending/撤销/重放/错签名/流内换钥）；
//   · pairCode 与撤销通知的**两套编码**（前者原始字节 LP，后者 deviceId 字符串）各有冻结向量。
// 不证明什么：真机行为、网关 HTTP 层、存储/限流（R3/R4 的测试）；也不证明 noble 实现本身无漏洞。
//
// 运行：node scripts/test-mobile-crypto-protocol.mjs
import {
  LENGTHS, aeadDecrypt, aeadEncrypt, b64uDecode, b64uEncode, ed25519KeygenFromSeed,
  ed25519Sign, ed25519Verify, equalBytes, fromHex, hkdfSha256, hex, sha256, utf8,
  xwingDecapsulate, xwingEncapsulate, xwingKeygen,
} from '../src/mobile/crypto.js';
import {
  CLOCK_SKEW_MS, ERRORS, buildRevokeNotice, buildTranscriptDone, buildTranscriptFinish,
  buildTranscriptHello, canonicalHead, createHandshakeClient, createHandshakeServer, createReplayWindow,
  deriveSessionKeys, envelopeNonce, errorOf, openEnvelope, receiveEnvelope, sealEnvelope, shouldRekey,
  verifyRevokeNotice,
} from '../src/mobile/protocol.js';
import {
  PAIR_VERSION, decodePairPayload, deviceRecordShape, encodePairPayload, fingerprintOf,
  normalizeDeviceName, pairCodeOf, pairSecretMatches, sanitizeUa, verifyFingerprint,
} from '../src/mobile/pairing.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqErr = (result, code, label) => ok(result?.ok === false && result.code === code, label, `实际 ${result?.code}`);
const fill = (n, value) => new Uint8Array(n).fill(value);
const seq = (start, n) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);
const b64 = (bytes) => b64uEncode(bytes);
const NOW = 1700000000000;

// ── 实测长度（draft 与 noble 一致；文档 1216/1120/64 以此为准）────────────────
eq(LENGTHS.xwingPublicKey, 1216, '实测：X-Wing 公钥 1216B');
eq(LENGTHS.xwingCipherText, 1120, '实测：X-Wing 密文 1120B');
eq(LENGTHS.xwingSecretKey, 32, '实测：X-Wing 私钥 = 32B seed（noble 口径）');
eq(LENGTHS.sharedSecret, 32, '实测：X-Wing 共享密钥 32B');
eq(LENGTHS.ed25519PublicKey, 32, '实测：Ed25519 公钥 32B');
eq(LENGTHS.ed25519Signature, 64, '实测：Ed25519 签名 64B');
{
  const pair = xwingKeygen(fill(32, 7));
  eq(pair.publicKey.length, 1216, 'xwingKeygen 公钥长度实测');
  eq(pair.secretKey.length, 32, 'xwingKeygen 私钥长度实测');
  const enc = xwingEncapsulate(pair.publicKey, fill(64, 3));
  eq(enc.cipherText.length, 1120, 'xwingEncapsulate 密文长度实测');
  const sig = ed25519Sign(fill(32, 1), fill(32, 9));
  eq(sig.length, 64, 'ed25519Sign 签名长度实测');
  eq(sha256(fill(3, 1)).length, 32, 'sha256 输出 32B');
  eq(hkdfSha256(fill(32, 1), fill(32, 2), utf8('x'), 64).length, 64, 'hkdf 输出 64B');
  eq(aeadEncrypt(fill(32, 1), fill(24, 2), utf8('a'), utf8('hello')).length, 5 + 16, 'AEAD 长度 = 明文 + 16');
}

// ── C1：X-Wing 官方 KAT（draft-connolly-cfrg-xwing-kem-10, Appendix C, 向量 1）──
// 来源：https://www.ietf.org/archive/id/draft-connolly-cfrg-xwing-kem-10.txt
const KAT_SEED = '7f9c2ba4e88f827d616045507605853ed73b8093f6efbc88eb1a6eacfa66ef26';
const KAT_ESEED = '3cb1eea988004b93103cfb0aeefd2a686e01fa4a58e8a3639ca8a1e3f9ae57e235b8cc873c23dc62b8d260169afa2f75ab916a58d974918835d25e6a435085b2';
const KAT_SS = 'd2df0522128f09dd8e2c92b1e905c793d8f57a54c3da25861f10bf4ca613e384';
const KAT_PK = 'e2236b35a8c24b39b10aa1323a96a919a2ced88400633a7b07131713fc14b2b5b19cfc3da5fa1a92c49f25513e0fd30d6b1611c9ab9635d7086727a4b7d21d34244e66969cf15b3b2a785329f61b096b277ea037383479a6b556de7231fe4b7fa9c9ac24c0699a0018a5253401bacfa905ca816573e56a2d2e067e9b7287533ba13a937dedb31fa44baced40769923610034ae31e619a170245199b3c5c39864859fe1b4c9717a07c30495bdfb98a0a002ccf56c1286cef5041dede3c44cf16bf562c7448518026b3d8b9940680abd38a1575fd27b58da063bfac32c39c30869374c05c1aeb1898b6b303cc68be455346ee0af699636224a148ca2aea10463111c709f69b69c70ce8538746698c4c60a9aef0030c7924ceec42a5d36816f545eae13293460b3acb37ea0e13d70e4aa78686da398a8397c08eaf96882113fe4f7bad4da40b0501e1c753efe73053c87014e8661c33099afe8bede414a5b1aa27d8392b3e131e9a70c1055878240cad0f40d5fe3cdf85236ead97e2a97448363b2808caafd516cd25052c5c362543c2517e4acd0e60ec07163009b6425fc32277acee71c24bab53ed9f29e74c66a0a3564955998d76b96a9a8b50d1635a4d7a67eb42df5644d330457293a8042f53cc7a69288f17ed55827e82b28e82665a86a14fbd96645eca8172c044f83bc0d8c0b4c8626985631ca87af829068f1358963cb333664ca482763ba3b3bb208577f9ba6ac62c25f76592743b64be519317714cb4102cb7b2f9a25b2b4f0615de31decd9ca55026d6da0b65111b16fe52feed8a487e144462a6dba93728f500b6ffc49e515569ef25fed17aff520507368253525860f58be3be61c964604a6ac814e6935596402a520a4670b3d284318866593d15a4bb01c35e3e587ee0c67d2880d6f2407fb7a70712b838deb96c5d7bf2b44bcf6038ccbe33fbcf51a54a584fe90083c91c7a6d43d4fb15f48c60c2fd66e0a8aad4ad64e5c42bb8877c0ebec2b5e387c8a988fdc23beb9e16c8757781e0a1499c61e138c21f216c29d076979871caa6942bafc090544bee99b54b16cb9a9a364d6246d9f42cce53c66b59c45c8f9ae9299a75d15180c3c952151a91b7a10772429dc4cbae6fcc622fa8018c63439f890630b9928db6bb7f9438ae4065ed34d73d486f3f52f90f0807dc88dfdd8c728e954f1ac35c06c000ce41a0582580e3bb57b672972890ac5e7988e7850657116f1b57d0809aaedec0bede1ae148148311c6f7e317346e5189fb8cd635b986f8c0bdd27641c584b778b3a911a80be1c9692ab8e1bbb12839573cce19df183b45835bbb55052f9fc66a1678ef2a36dea78411e6c8d60501b4e60592d13698a943b509185db912e2ea10be06171236b327c71716094c964a68b03377f513a05bcd99c1f346583bb052977a10a12adfc758034e5617da4c1276585e5774e1f3b9978b09d0e9c44d3bc86151c43aad185712717340223ac381d21150a04294e97bb13bbda21b5a182b6da969e19a7fd072737fa8e880a53c2428e3d049b7d2197405296ddb361912a7bcf4827ced611d0c7a7da104dde4322095339f64a61d5bb108ff0bf4d780cae509fb22c256914193ff7349042581237d522828824ee3bdfd07fb03f1f942d2ea179fe722f06cc03de5b69859edb06eff389b27dce59844570216223593d4ba32d9abac8cd049040ef6534';
const KAT_CT = 'b83aa828d4d62b9a83ceffe1d3d3bb1ef31264643c070c5798927e41fb07914a273f8f96e7826cd5375a283d7da885304c5de0516a0f0654243dc5b97f8bfeb831f68251219aabdd723bc6512041acbaef8af44265524942b902e68ffd23221cda70b1b55d776a92d1143ea3a0c475f63ee6890157c7116dae3f62bf72f60acd2bb8cc31ce2ba0de364f52b8ed38c79d719715963a5dd3842d8e8b43ab704e4759b5327bf027c63c8fa857c4908d5a8a7b88ac7f2be394d93c3706ddd4e698cc6ce370101f4d0213254238b4a2e8821b6e414a1cf20f6c1244b699046f5a01caa0a1a55516300b40d2048c77cc73afba79afeea9d2c0118bdf2adb8870dc328c5516cc45b1a2058141039e2c90a110a9e16b318dfb53bd49a126d6b73f215787517b8917cc01cabd107d06859854ee8b4f9861c226d3764c87339ab16c3667d2f49384e55456dd40414b70a6af841585f4c90c68725d57704ee8ee7ce6e2f9be582dbee985e038ffc346ebfb4e22158b6c84374a9ab4a44e1f91de5aac5197f89bc5e5442f51f9a5937b102ba3beaebf6e1c58380a4a5fedce4a4e5026f88f528f59ffd2db41752b3a3d90efabe463899b7d40870c530c8841e8712b733668ed033adbfafb2d49d37a44d4064e5863eb0af0a08d47b3cc888373bc05f7a33b841bc2587c57eb69554e8a3767b7506917b6b70498727f16eac1a36ec8d8cfaf751549f2277db277e8a55a9a5106b23a0206b4721fa9b3048552c5bd5b594d6e247f38c18c591aea7f56249c72ce7b117afcc3a8621582f9cf71787e183dee09367976e98409ad9217a497df888042384d7707a6b78f5f7fb8409e3b535175373461b776002d799cbad62860be70573ecbe13b246e0da7e93a52168e0fb6a9756b895ef7f0147a0dc81bfa644b088a9228160c0f9acf1379a2941cd28c06ebc80e44e17aa2f8177010afd78a97ce0868d1629ebb294c5151812c583daeb88685220f4da9118112e07041fcc24d5564a99fdbde28869fe0722387d7a9a4d16e1cc8555917e09944aa5ebaaaec2cf62693afad42a3f518fce67d273cc6c9fb5472b380e8573ec7de06a3ba2fd5f931d725b493026cb0acbd3fe62d00e4c790d965d7a03a3c0b4222ba8c2a9a16e2ac658f572ae0e746eafc4feba023576f08942278a041fb82a70a595d5bacbf297ce2029898a71e5c3b0d1c6228b485b1ade509b35fbca7eca97b2132e7cb6bc465375146b7dceac969308ac0c2ac89e7863eb8943015b24314cafb9c7c0e85fe543d56658c213632599efabfc1ec49dd8c88547bb2cc40c9d38cbd3099b4547840560531d0188cd1e9c23a0ebee0a03d5577d66b1d2bcb4baaf21cc7fef1e03806ca96299df0dfbc56e1b2b43e4fc20c37f834c4af62127e7dae86c3c25a2f696ac8b589dec71d595bfbe94b5ed4bc07d800b330796fda89edb77be0294136139354eb8cd37591578f9c600dd9be8ec6219fdd507adf3397ed4d68707b8d13b24ce4cd8fb22851bfe9d632407f31ed6f7cb1600de56f17576740ce2a32fc5145030145cfb97e63e0e41d354274a079d3e6fb2e15';
{
  const kat = xwingKeygen(fromHex(KAT_SEED));
  eq(hex(kat.publicKey), KAT_PK, 'C1 keygen(seed).publicKey 与 draft 逐字节一致');
  eq(kat.secretKey.length, 32, 'C1 keygen(seed).secretKey = 32B seed');
  const enc = xwingEncapsulate(kat.publicKey, fromHex(KAT_ESEED));
  eq(hex(enc.cipherText), KAT_CT, 'C1 encapsulate(seed) 密文与 draft 逐字节一致');
  eq(hex(enc.sharedSecret), KAT_SS, 'C1 encapsulate(seed) 共享密钥与 draft 一致');
  eq(hex(xwingDecapsulate(fromHex(KAT_CT), kat.secretKey)), KAT_SS, 'C1 decapsulate 与 draft 一致');
  eq(hex(xwingDecapsulate(enc.cipherText, kat.secretKey)), KAT_SS, 'C1 自封装→解封装一致');
}

// ── C2：确定性握手（同一随机源 → 两端密钥/会话完全一致）──────────────────────
const IDENTITY_SEED = fill(32, 0x01);
const DEVICE_SEED = fill(32, 0x02);
const DEVICE_ID = b64(seq(0x03, 16));
const DEVICE_PUB = b64(ed25519KeygenFromSeed(DEVICE_SEED).publicKey);
const SERVER_PUB = ed25519KeygenFromSeed(IDENTITY_SEED).publicKey;
function mkRandom(seedByte) {
  let call = 0;
  return (n) => { call += 1; return fill(n, (seedByte + call) & 0xff); };
}
function setup({ device = { id: DEVICE_ID, name: '测试手机', ed25519Pub: DEVICE_PUB, state: 'active', revokedAt: 0 } } = {}) {
  const server = createHandshakeServer({
    identitySeed: IDENTITY_SEED, getDevice: () => device, now: () => NOW, random: mkRandom(0x60),
  });
  const client = createHandshakeClient({
    deviceId: DEVICE_ID, deviceEd25519Seed: DEVICE_SEED, serverEd25519PublicKey: SERVER_PUB,
    now: () => NOW, random: mkRandom(0x40),
  });
  return { server, client };
}
function runHandshake() {
  const { server, client } = setup();
  const hello = client.start();
  ok(hello.ok, 'C2 client.start() 成功');
  const helloReply = server.handleHello(hello.message);
  ok(helloReply.ok, 'C2 server.handleHello 成功', JSON.stringify(helloReply));
  const finish = client.handleServerHello(helloReply.reply);
  ok(finish.ok, 'C2 client.handleServerHello 成功', JSON.stringify(finish));
  const finishReply = server.handleFinish(finish.message);
  ok(finishReply.ok, 'C2 server.handleFinish 成功', JSON.stringify(finishReply));
  const opened = client.handleSessionOpen(finishReply.reply);
  ok(opened.ok, 'C2 client.handleSessionOpen 成功', JSON.stringify(opened));
  return { hello: hello.message, helloReply: helloReply.reply, finish: finish.message, finishReply: finishReply.reply, opened, server };
}
{
  const a = runHandshake();
  const b = runHandshake();
  eq(a.hello.deviceId, DEVICE_ID, 'C2 hello.deviceId');
  eq(a.hello.clientNonce, b64(fill(32, 0x41)), 'C2 注入随机源 → clientNonce 固定');
  eq(a.hello.ts, NOW, 'C2 hello.ts 来自注入时钟');
  eq(b64uDecode(a.helloReply.serverXWingPub).length, 1216, 'C2 server_hello 公钥 1216B');
  eq(b64uDecode(a.helloReply.serverSig).length, 64, 'C2 server_hello 签名 64B');
  eq(a.finishReply.sid, b.finishReply.sid, 'C2 同一随机源 → sid 一致');
  ok(equalBytes(a.opened.keys.c2sKey, b.opened.keys.c2sKey), 'C2 两次握手 c2s 密钥一致');
  ok(equalBytes(a.opened.keys.s2cKey, b.opened.keys.s2cKey), 'C2 两次握手 s2c 密钥一致');
  eq(hex(a.opened.keys.c2sKey), '03d61374d6d81f1830d25e35829c45d7497572f65978a008cff09614f35af096', 'C2 c2s 冻结向量');
  eq(hex(a.opened.keys.s2cKey), 'b4d7e699714b53a13ffb96ade0a401caa948ea56ab3151aaf82832999711a2b6', 'C2 s2c 冻结向量');
  eq(a.opened.sid, a.finishReply.sid, 'C2 客户端 sid 与服务端一致');
  eq(a.opened.streamToken, a.finishReply.streamToken, 'C2 streamToken 一致');
  eq(a.helloReply.handshakeId, b64(fill(16, 0x61)), 'C2 handshakeId 冻结');
  eq(a.opened.sid, b64(fill(16, 0x64)), 'C2 sid 冻结');
  eq(a.opened.streamToken, b64(fill(32, 0x65)), 'C2 streamToken 冻结');
  eq(a.helloReply.serverSig.slice(0, 16), 'S1O7Btrhgz0goauk', 'C2 serverSig 前缀冻结');
  eq(a.finishReply.serverDoneSig.slice(0, 16), 'qhiBl3IyVgaqJEnX', 'C2 serverDoneSig 前缀冻结');
  // 信封跨端：服务端 c2s、客户端 c2s 同一把钥 → 互相解
  const env = sealEnvelope({ sid: a.opened.sid, dir: 's2c', ctr: 1, ts: NOW, key: a.opened.keys.s2cKey, payload: { action: 'status' } });
  eq(env.ct, 'P_2NAb7beGwNDD4wjH8Wd1mlXTRFRdrieQQeZJrz53io99w', 'C2 信封密文冻结向量');
  const back = openEnvelope(env, { key: a.opened.keys.s2cKey, sid: a.opened.sid, dir: 's2c', now: NOW });
  ok(back.ok && back.payload.action === 'status', 'C2 信封往返');
  // finishReply 里没有 keys（协议不对手机暴露服务端 key）；用 server 内部 session 间接验：
  const server2 = createHandshakeServer({ identitySeed: IDENTITY_SEED, getDevice: () => ({ id: DEVICE_ID, ed25519Pub: DEVICE_PUB, state: 'active', revokedAt: 0 }), now: () => NOW, random: mkRandom(0x60) });
  const c2 = createHandshakeClient({ deviceId: DEVICE_ID, deviceEd25519Seed: DEVICE_SEED, serverEd25519PublicKey: SERVER_PUB, now: () => NOW, random: mkRandom(0x40) });
  const h2 = c2.start();
  const hr2 = server2.handleHello(h2.message);
  const f2 = c2.handleServerHello(hr2.reply);
  const fr2 = server2.handleFinish(f2.message);
  ok(fr2.ok && equalBytes(fr2.session.keys.c2sKey, a.opened.keys.c2sKey) && equalBytes(fr2.session.keys.s2cKey, a.opened.keys.s2cKey), 'C2 服务端 session.keys 与客户端派生一致');
}

// ── C3：Ed25519 ─────────────────────────────────────────────────────────
{
  const kp = ed25519KeygenFromSeed(fill(32, 5));
  eq(kp.publicKey.length, 32, 'C3 公钥 32B');
  const msg = utf8('hello genzai');
  const sig = ed25519Sign(msg, kp.secretKey);
  eq(sig.length, 64, 'C3 签名 64B');
  ok(ed25519Verify(sig, msg, kp.publicKey), 'C3 正确签名通过');
  ok(!ed25519Verify(sig, utf8('hello genzai!'), kp.publicKey), 'C3 改消息 → false');
  ok(!ed25519Verify(sig, msg, ed25519KeygenFromSeed(fill(32, 6)).publicKey), 'C3 换公钥 → false');
  ok(!ed25519Verify(sig.slice(0, 63), msg, kp.publicKey), 'C3 截断签名 → false');
  ok(!ed25519Verify(fill(64, 0), msg, kp.publicKey), 'C3 全零签名 → false');
}

// ── C4：HKDF（RFC 5869 A.1 固定向量）────────────────────────────────────
{
  const okm = hkdfSha256(fill(22, 0x0b), fromHex('000102030405060708090a0b0c'), fromHex('f0f1f2f3f4f5f6f7f8f9'), 42);
  eq(hex(okm), '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865', 'C4 RFC 5869 A.1 OKM');
  const other = hkdfSha256(fill(22, 0x0c), fromHex('000102030405060708090a0b0c'), fromHex('f0f1f2f3f4f5f6f7f8f9'), 42);
  ok(hex(other) !== hex(okm), 'C4 改 ikm → 全变');
}

// ── C5：XChaCha20-Poly1305 ──────────────────────────────────────────────
{
  const key = seq(0, 32);
  const nonce = seq(0x40, 24);
  const aad = utf8('aad');
  const ct = aeadEncrypt(key, nonce, aad, utf8('hello'));
  eq(hex(ct), 'bc5c691cbf546baa0c8972b8a65c349555c7981cbc', 'C5 固定向量密文');
  eq(new TextDecoder().decode(aeadDecrypt(key, nonce, aad, ct)), 'hello', 'C5 往返');
  const tampered = ct.slice(); tampered[0] ^= 0x01;
  let threw = false;
  try { aeadDecrypt(key, nonce, aad, tampered); } catch { threw = true; }
  ok(threw, 'C5 改密文 → 解密抛错');
  threw = false;
  try { aeadDecrypt(key, nonce, utf8('aad2'), ct); } catch { threw = true; }
  ok(threw, 'C5 改 AAD → 解密抛错');
  threw = false;
  try { aeadDecrypt(key, seq(0x41, 24), aad, ct); } catch { threw = true; }
  ok(threw, 'C5 改 nonce → 解密抛错');
}

// ── C6：base64url ──────────────────────────────────────────────────────
{
  eq(b64uEncode(new Uint8Array(0)), '', 'C6 空串编码为空');
  eq(b64uEncode(new Uint8Array([0xff])), '_w', 'C6 1B 冻结');
  eq(b64uEncode(new Uint8Array([0xff, 0xfe])), '__4', 'C6 2B 冻结');
  eq(b64uEncode(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-', 'C6 3B 冻结');
  for (const size of [0, 1, 2, 3, 4, 31, 32, 64, 65, 1024]) {
    const bytes = seq(size & 0xff, size);
    ok(equalBytes(b64uDecode(b64uEncode(bytes)), bytes), `C6 ${size}B 往返`);
  }
  ok(!b64uEncode(new Uint8Array([0xff])).includes('='), 'C6 无 padding');
  for (const bad of ['A', 'abc=', 'a b', 'a+b', 'a/b', '@@@@']) {
    let threw = false;
    try { b64uDecode(bad); } catch { threw = true; }
    ok(threw, `C6 拒绝非法 base64url：${JSON.stringify(bad)}`);
  }
  // 非 ASCII：字面量被当成表外字符（charCode >= 128），必须抛错而不是静默解出
  for (const bad of ['中中', '中A', 'A中']) {
    let threw = false;
    try { b64uDecode(bad); } catch { threw = true; }
    ok(threw, `C6 拒绝非 ASCII base64url：${JSON.stringify(bad)}`);
  }
  // canonical：末块未用 bit 必须为 0；'AA'→[0]、'AAA'→[0,0] 是规范串
  for (const bad of ['AB', 'AAB']) {
    let threw = false;
    try { b64uDecode(bad); } catch { threw = true; }
    ok(threw, `C6 拒绝非规范末块：${JSON.stringify(bad)}`);
  }
  ok(equalBytes(b64uDecode('AA'), new Uint8Array([0])), "C6 'AA' → [0]");
  ok(equalBytes(b64uDecode('AAA'), new Uint8Array([0, 0])), "C6 'AAA' → [0,0]");
}

// ── C7：transcript 结构（LP/域标签/顺序）────────────────────────────────
{
  const base = {
    v: 1, deviceId: DEVICE_ID, clientNonce: b64(fill(32, 0x41)), ts: NOW,
    serverXWingPub: b64(fill(1216, 0x42)), serverNonce: b64(fill(32, 0x43)),
  };
  const hello = buildTranscriptHello(base);
  eq(hello.length, 1343, 'C7 T_hello 长度 = 4+5 + 4+1 + 4+16 + 4+32 + 4+13 + 4+1216 + 4+32');
  eq(hello.slice(0, 9).length, 9, 'C7 以 LP("hello") 开头');
  eq(hex(hello.slice(0, 4)), '00000005', 'C7 域标签长度前缀 5');
  eq(hex(hello.slice(4, 9)), hex(utf8('hello')), 'C7 域标签字节');
  ok(equalBytes(buildTranscriptHello(base), hello), 'C7 同输入 → 同字节');
  const changed = buildTranscriptHello({ ...base, ts: NOW + 1 });
  ok(hex(sha256(changed)) !== hex(sha256(hello)), 'C7 改 ts → 哈希不同');
  const changed2 = buildTranscriptHello({ ...base, serverNonce: b64(fill(32, 0x44)) });
  ok(hex(sha256(changed2)) !== hex(sha256(hello)), 'C7 改 serverNonce → 哈希不同');
  const finish = buildTranscriptFinish({ tHelloHash: sha256(hello), cipherText: b64(fill(1120, 0x45)), handshakeId: b64(fill(16, 0x61)) });
  eq(finish.length, 1190, 'C7 T_finish 长度 = 4+6 + 4+32 + 4+1120 + 4+16');
  const done = buildTranscriptDone({ tHelloHash: sha256(hello), tFinishHash: sha256(finish), sid: b64(fill(16, 0x64)) });
  eq(done.length, 100, 'C7 T_done 长度 = 4+4 + 4+32 + 4+32 + 4+16');
  let threw = false;
  try { buildTranscriptHello({ ...base, deviceId: 'short' }); } catch { threw = true; }
  ok(threw, 'C7 字段长度不对 → 抛错');
}

// ── C8：信封 ───────────────────────────────────────────────────────────
{
  const key = fill(32, 0x11);
  const sid = b64(fill(16, 0x12));
  const env = sealEnvelope({ sid, dir: 'c2s', ctr: 7, ts: NOW, key, payload: { action: 'send', text: '你好' } });
  eq(env.v, 1, 'C8 信封 v=1');
  eq(env.dir, 'c2s', 'C8 dir');
  eq(env.ctr, 7, 'C8 ctr');
  ok(!env.nonce, 'C8 不传输 nonce（派生）');
  const back = openEnvelope(env, { key, sid, dir: 'c2s', now: NOW });
  ok(back.ok && back.payload.text === '你好', 'C8 往返（中文）');
  eqErr(openEnvelope({ ...env, v: 2 }, { key, sid, dir: 'c2s', now: NOW }), 'MOBILE_VERSION', 'C8 v=2 → 版本');
  eqErr(openEnvelope({ ...env, sid: b64(fill(16, 0x13)) }, { key, sid, dir: 'c2s', now: NOW }), 'MOBILE_SID_UNKNOWN', 'C8 sid 不符 → SID');
  eqErr(openEnvelope({ ...env, dir: 's2c' }, { key, sid, dir: 'c2s', now: NOW }), 'MOBILE_ENVELOPE_MALFORMED', 'C8 dir 不符 → 格式');
  eqErr(openEnvelope({ ...env, ctr: 8 }, { key, sid, dir: 'c2s', now: NOW }), 'MOBILE_DECRYPT_FAILED', 'C8 改 ctr → 解密失败');
  eqErr(openEnvelope({ ...env, ts: NOW + 1000 }, { key, sid, dir: 'c2s', now: NOW }), 'MOBILE_DECRYPT_FAILED', 'C8 改 ts（AAD）→ 解密失败');
  const badCt = b64uDecode(env.ct); badCt[badCt.length - 1] ^= 1;
  eqErr(openEnvelope({ ...env, ct: b64uEncode(badCt) }, { key, sid, dir: 'c2s', now: NOW }), 'MOBILE_DECRYPT_FAILED', 'C8 改密文 → 解密失败');
  eqErr(openEnvelope({ ...env, ct: 'not base64!' }, { key, sid, dir: 'c2s', now: NOW }), 'MOBILE_ENVELOPE_MALFORMED', 'C8 坏 ct → 格式');
  eqErr(openEnvelope({ ...env, ctr: 0 }, { key, sid, dir: 'c2s', now: NOW }), 'MOBILE_ENVELOPE_MALFORMED', 'C8 ctr=0 → 格式');
  eqErr(openEnvelope({ ...env, dir: 'x2s' }, { key, sid, dir: 'c2s', now: NOW }), 'MOBILE_ENVELOPE_MALFORMED', 'C8 未知 dir → 格式');
  // canonical head / nonce 结构
  ok(canonicalHead({ sid, dir: 'c2s', ctr: 1, ts: NOW }).startsWith('genzai-mobile/v1 env\n1\n'), 'C8 head 前缀');
  const nonce = envelopeNonce('c2s', 7);
  eq(hex(nonce.slice(0, 4)), '01000000', 'C8 nonce dirTag c2s');
  eq(hex(nonce.slice(4, 12)), '0000000000000007', 'C8 nonce ctr 大端');
  eq(hex(nonce.slice(12)), '000000000000000000000000', 'C8 nonce 尾部 12B 0');
}

// ── C9：重放窗口 ───────────────────────────────────────────────────────
{
  const w = createReplayWindow();
  eqErr(w.check(0), 'MOBILE_ENVELOPE_MALFORMED', 'C9 ctr=0 非法');
  ok(w.check(1).ok, 'C9 1 可收');
  w.commit(1);
  eqErr(w.check(1), 'MOBILE_REPLAY', 'C9 1 重复');
  ok(w.check(2).ok, 'C9 2 可收'); w.commit(2);
  for (const c of [63, 64, 65]) { ok(w.check(c).ok, `C9 ${c} 可收`); w.commit(c); }
  eqErr(w.check(1), 'MOBILE_REPLAY', 'C9 窗口外旧值');
  eqErr(w.check(2), 'MOBILE_REPLAY', 'C9 diff=63 且在 bitmap');
  ok(w.check(6).ok, 'C9 6 未见过（diff<64）可收');
  eqErr(w.check(65 + 1025), 'MOBILE_CTR_JUMP', 'C9 跳 1025 拒绝');
  ok(w.check(65 + 1024).ok, 'C9 跳 1024 允许');
  const w2 = createReplayWindow();
  w2.commit(1);
  eqErr(w2.check(1), 'MOBILE_REPLAY', 'C9 新窗口重复 1');
  ok(w2.lastCtr() === 1, 'C9 lastCtr 记录');
  w2.reset();
  eq(w2.lastCtr(), 0, 'C9 reset');
  // receiveEnvelope：解密成功才推进窗口
  const key = fill(32, 0x31); const sid = b64(fill(16, 0x32));
  const w3 = createReplayWindow();
  const env = sealEnvelope({ sid, dir: 'c2s', ctr: 1, ts: NOW, key, payload: { a: 1 } });
  ok(receiveEnvelope(env, { key, sid, dir: 'c2s', window: w3, now: NOW }).ok, 'C9 receiveEnvelope 首次成功');
  eqErr(receiveEnvelope(env, { key, sid, dir: 'c2s', window: w3, now: NOW }), 'MOBILE_REPLAY', 'C9 receiveEnvelope 重放');
  const envBad = sealEnvelope({ sid, dir: 'c2s', ctr: 2, ts: NOW, key, payload: { a: 2 } });
  const tamperedBad = { ...envBad, ct: b64uEncode(b64uDecode(envBad.ct).map((b, i) => (i === 0 ? b ^ 1 : b))) };
  eqErr(receiveEnvelope(tamperedBad, { key, sid, dir: 'c2s', window: w3, now: NOW }), 'MOBILE_DECRYPT_FAILED', 'C9 解密失败不推进窗口');
  ok(receiveEnvelope(envBad, { key, sid, dir: 'c2s', window: w3, now: NOW }).ok, 'C9 坏包没顶掉窗口，正常包仍可收');
}

// ── C10：时间容差 ──────────────────────────────────────────────────────
{
  const key = fill(32, 0x21); const sid = b64(fill(16, 0x22));
  const mk = (ts) => sealEnvelope({ sid, dir: 's2c', ctr: 1, ts, key, payload: { a: 1 } });
  ok(openEnvelope(mk(NOW), { key, sid, dir: 's2c', now: NOW }).ok, 'C10 同刻通过');
  ok(openEnvelope(mk(NOW - CLOCK_SKEW_MS), { key, sid, dir: 's2c', now: NOW }).ok, 'C10 -120s 边界通过');
  ok(openEnvelope(mk(NOW + CLOCK_SKEW_MS), { key, sid, dir: 's2c', now: NOW }).ok, 'C10 +120s 边界通过');
  eqErr(openEnvelope(mk(NOW - CLOCK_SKEW_MS - 1), { key, sid, dir: 's2c', now: NOW }), 'MOBILE_CLOCK_SKEW', 'C10 -120001 拒绝');
  eqErr(openEnvelope(mk(NOW + CLOCK_SKEW_MS + 1), { key, sid, dir: 's2c', now: NOW }), 'MOBILE_CLOCK_SKEW', 'C10 +120001 拒绝');
}

// ── C11：换钥 ──────────────────────────────────────────────────────────
{
  const session = { expiresAt: NOW + 1000, maxMessages: 3 };
  eq(shouldRekey({ session, now: NOW, s2cCount: 0, c2sCount: 0 }), false, 'C11 刚建立不换');
  eq(shouldRekey({ session, now: NOW + 1000, s2cCount: 0, c2sCount: 0 }), true, 'C11 到 15 分钟换');
  eq(shouldRekey({ session, now: NOW, s2cCount: 3, c2sCount: 0 }), true, 'C11 2000 条（这里 3 条）换');
  eq(shouldRekey({ session: null }), true, 'C11 无会话 → 换');
}

// ── C12：握手状态机分支 ────────────────────────────────────────────────
{
  // pending 设备不能握手
  let s = setup({ device: { id: DEVICE_ID, ed25519Pub: DEVICE_PUB, state: 'pending', revokedAt: 0 } });
  let hello = s.client.start();
  eqErr(s.server.handleHello(hello.message), 'MOBILE_PAIR_PENDING', 'C12 pending → 409');
  // 已撤销
  s = setup({ device: { id: DEVICE_ID, ed25519Pub: '', state: 'active', revokedAt: 1 } });
  hello = s.client.start();
  eqErr(s.server.handleHello(hello.message), 'MOBILE_DEVICE_REVOKED', 'C12 撤销 → 401');
  // 未知设备
  s = setup({ device: null });
  hello = s.client.start();
  eqErr(s.server.handleHello(hello.message), 'MOBILE_DEVICE_UNKNOWN', 'C12 未知设备');
  // 时间偏差
  s = setup();
  hello = s.client.start();
  const skewed = { ...hello.message, ts: NOW - CLOCK_SKEW_MS - 1 };
  eqErr(s.server.handleHello(skewed), 'MOBILE_CLOCK_SKEW', 'C12 hello ts 偏差');
  // 坏 serverSig → 客户端中止
  s = setup();
  hello = s.client.start();
  const hr = s.server.handleHello(hello.message);
  const badSigBytes = b64uDecode(hr.reply.serverSig); badSigBytes[0] ^= 1;
  eqErr(s.client.handleServerHello({ ...hr.reply, serverSig: b64uEncode(badSigBytes) }), 'MOBILE_BAD_SERVER_SIG', 'C12 换服务端签名 → 拒绝');
  // 坏 clientSig
  s = setup();
  hello = s.client.start();
  const hr2 = s.server.handleHello(hello.message);
  const fin = s.client.handleServerHello(hr2.reply);
  const badClientSigBytes = b64uDecode(fin.message.clientSig); badClientSigBytes[0] ^= 1;
  eqErr(s.server.handleFinish({ ...fin.message, clientSig: b64uEncode(badClientSigBytes) }), 'MOBILE_BAD_CLIENT_SIG', 'C12 换设备签名 → 拒绝');
  // 重放 finish
  s = setup();
  hello = s.client.start();
  const hr3 = s.server.handleHello(hello.message);
  const fin3 = s.client.handleServerHello(hr3.reply);
  ok(s.server.handleFinish(fin3.message).ok, 'C12 首次 finish 成功');
  eqErr(s.server.handleFinish(fin3.message), 'MOBILE_HANDSHAKE_EXPIRED', 'C12 重放 finish → 410');
  // 合法签名 + 被改过的密文 → 解封装失败
  s = setup();
  hello = s.client.start();
  const hr4 = s.server.handleHello(hello.message);
  const fin4 = s.client.handleServerHello(hr4.reply);
  ok(fin4.ok, 'C12 准备合法 finish');
  const th = sha256(buildTranscriptHello({
    v: 1, deviceId: hello.message.deviceId, clientNonce: hello.message.clientNonce, ts: hello.message.ts,
    serverXWingPub: hr4.reply.serverXWingPub, serverNonce: hr4.reply.serverNonce,
  }));
  const ctBytes = b64uDecode(fin4.message.cipherText);
  ctBytes[0] ^= 1;
  const mutatedCt = b64uEncode(ctBytes);
  const tf = sha256(buildTranscriptFinish({ tHelloHash: th, cipherText: mutatedCt, handshakeId: hr4.reply.handshakeId }));
  const forged = {
    v: 1, handshakeId: hr4.reply.handshakeId, cipherText: mutatedCt,
    clientSig: b64uEncode(ed25519Sign(tf, DEVICE_SEED)),
  };
  // 合法签名 + 被改过的密文：X-Wing 是 KEM，长度合法时解封装不报错（隐式拒绝）；
  // 但服务端算出的 tFinishHash 与客户端不同 → session_open 的 serverDoneSig 验签失败，握手不会完成。
  const forgedReply = s.server.handleFinish(forged);
  ok(forgedReply.ok, 'C12 合法签名 + 改过的密文：KEM 不报错（隐式拒绝）');
  eqErr(s.client.handleSessionOpen(forgedReply.reply), 'MOBILE_BAD_SERVER_SIG', 'C12 篡改密文 → session_open 签名不匹配，客户端中止');
  // 对照：诚实握手的密钥与伪造会话不同
  const honest = setup();
  const honestHello = honest.client.start();
  const honestHelloReply = honest.server.handleHello(honestHello.message);
  const honestFinish = honest.client.handleServerHello(honestHelloReply.reply);
  const honestFinishReply = honest.server.handleFinish(honestFinish.message);
  ok(honestFinishReply.ok, 'C12 诚实握手完成');
  ok(!equalBytes(honestFinishReply.session.keys.c2sKey, forgedReply.session.keys.c2sKey), 'C12 篡改密文 → 服务端会话密钥与诚实值不同');
  // session_open 坏签名
  s = setup();
  hello = s.client.start();
  const hr5 = s.server.handleHello(hello.message);
  const fin5 = s.client.handleServerHello(hr5.reply);
  const fr5 = s.server.handleFinish(fin5.message);
  const badDoneBytes = b64uDecode(fr5.reply.serverDoneSig); badDoneBytes[0] ^= 1;
  eqErr(s.client.handleSessionOpen({ ...fr5.reply, serverDoneSig: b64uEncode(badDoneBytes) }), 'MOBILE_BAD_SERVER_SIG', 'C12 session_open 坏签名');
  // 状态顺序错误
  const fresh = createHandshakeClient({ deviceId: DEVICE_ID, deviceEd25519Seed: DEVICE_SEED, serverEd25519PublicKey: SERVER_PUB, now: () => NOW, random: mkRandom(0x40) });
  eqErr(fresh.handleServerHello({}), 'MOBILE_STATE_CONFLICT', 'C12 未 start 就 handleServerHello');
}

// ── C13：二维码 payload ────────────────────────────────────────────────
{
  const pairId = b64(seq(0x70, 16));
  const secret = b64(seq(0x90, 32));
  const fp = fingerprintOf(SERVER_PUB);
  const encoded = encodePairPayload({ url: 'http://192.168.1.23:3199/m/', pairId, secret, fingerprint: fp, name: '主人的手机' });
  ok(!encoded.includes('=') && !encoded.includes('+') && !encoded.includes('/'), 'C13 payload 是 base64url');
  const decoded = decodePairPayload(encoded);
  ok(decoded.ok, 'C13 解码成功');
  eq(decoded.payload.v, PAIR_VERSION, 'C13 v=1');
  eq(decoded.payload.pairId, pairId, 'C13 pairId 还原');
  eq(decoded.payload.name, '主人的手机', 'C13 名称还原');
  const fromUrl = decodePairPayload(`http://192.168.1.23:3199/m/#pair=${encoded}`);
  ok(fromUrl.ok && fromUrl.payload.pairId === pairId, 'C13 从完整 URL 解码');
  eqErr(decodePairPayload(''), 'MOBILE_PAIR_SECRET', 'C13 空内容');
  eqErr(decodePairPayload('not-a-payload'), 'MOBILE_PAIR_SECRET', 'C13 坏内容');
  const badVersion = b64(utf8(JSON.stringify({ v: 2, url: 'http://x/m/', pairId, secret, fingerprint: fp, name: 'x' })));
  eqErr(decodePairPayload(badVersion), 'MOBILE_VERSION', 'C13 版本错');
  const badSecret = b64(utf8(JSON.stringify({ v: 1, url: 'http://x/m/', pairId, secret: 'short', fingerprint: fp, name: 'x' })));
  eqErr(decodePairPayload(badSecret), 'MOBILE_PAIR_SECRET', 'C13 secret 长度不对');
  const badFp = b64(utf8(JSON.stringify({ v: 1, url: 'http://x/m/', pairId, secret, fingerprint: 'zz', name: 'x' })));
  eqErr(decodePairPayload(badFp), 'MOBILE_PAIR_SECRET', 'C13 指纹格式不对');
}

// ── C14：pairCode / 指纹 / 名称 / secret ───────────────────────────────
{
  const args = {
    pairId: b64(seq(0, 16)), pairSecret: b64(seq(0x10, 32)), serverEd25519Pub: b64(seq(0x30, 32)),
    deviceId: b64(seq(0xa0, 16)), deviceEd25519Pub: b64(seq(0x50, 32)),
  };
  eq(pairCodeOf(args), '081503', 'C14 pairCode 冻结向量 A');
  // 前导 0：devicePub 用冻结向量（seq(0x38,32)）
  eq(pairCodeOf({ ...args, deviceEd25519Pub: b64(seq(0x38, 32)) }), '034353', 'C14 前导 0 保留（034353）');
  eq(pairCodeOf({ ...args, deviceEd25519Pub: b64(seq(0x51, 32)) }), '800697', 'C14 换设备公钥 → 码不同');
  ok(/^\d{6}$/.test(pairCodeOf(args)), 'C14 恒为 6 位十进制');
  eq(fingerprintOf(seq(0x30, 32)), 'd9c2e699586b948f4022c7994ffe14c6', 'C14 指纹冻结向量');
  ok(verifyFingerprint('D9C2E699586B948F4022C7994FFE14C6', 'd9c2e699586b948f4022c7994ffe14c6'), 'C14 指纹大小写不敏感');
  ok(!verifyFingerprint('d9c2e699586b948f4022c7994ffe14c6', 'd9c2e699586b948f4022c7994ffe14c7'), 'C14 指纹不同 → false');
  ok(!verifyFingerprint('short', 'short'), 'C14 指纹格式不对 → false');
  ok(pairSecretMatches(b64(seq(0x10, 32)), b64(seq(0x10, 32))), 'C14 secret 相等');
  ok(!pairSecretMatches(b64(seq(0x10, 32)), b64(seq(0x11, 32))), 'C14 secret 不等');
  ok(!pairSecretMatches('', ''), 'C14 空 secret 永不通过');
  ok(!pairSecretMatches('short', 'short'), 'C14 长度不对 → false');
  eq(normalizeDeviceName('  主人\n\t手机\u0000  '), '主人 手机', 'C14 名称去控制字符/压单行');
  eq(normalizeDeviceName(''), '手机', 'C14 空名称兜底');
  eq(Array.from(normalizeDeviceName('😀'.repeat(50))).length, 40, 'C14 按码点截 40');
  ok(sanitizeUa('\u0000Mozilla/5.0\nAndroid').startsWith('Mozilla/5.0'), 'C14 UA 清洗');
  ok(sanitizeUa('x'.repeat(200)).length <= 80, 'C14 UA 截断');
  const record = deviceRecordShape({ id: DEVICE_ID, name: '我的手机<script>', ed25519Pub: DEVICE_PUB, state: 'pending', ua: 'UA', pendingUntil: 123 });
  ok(record.ok && record.record.state === 'pending' && record.record.pendingUntil === 123, 'C14 设备记录形状');
  eq(record.record.name.includes('\n'), false, 'C14 记录名称无换行');
  eqErr(deviceRecordShape({ id: 'short', ed25519Pub: DEVICE_PUB }), 'MOBILE_DEVICE_UNKNOWN', 'C14 设备 id 非法');
  eqErr(deviceRecordShape({ id: DEVICE_ID, ed25519Pub: 'short' }), 'MOBILE_DEVICE_UNKNOWN', 'C14 设备公钥非法');
}

// ── 撤销通知（deviceId 用字符串编码，与 pairCode 不同）────────────────────
{
  const notice = buildRevokeNotice({ identitySeed: IDENTITY_SEED, deviceId: DEVICE_ID, revokedAt: 1700000123456, ts: 1700000200000 });
  eq(notice.v, 1, '撤销通知 v=1');
  eq(notice.deviceId, DEVICE_ID, '撤销通知 deviceId');
  eq(notice.sig, '52Pd371LeG5U278hD4XilR-miPKtUHKpY_U0gPihh5bEahyblJBvf9t5aUIoXvkWMQNRtGCn0N6Gd_bjQrtDDw', '撤销通知签名冻结向量');
  ok(verifyRevokeNotice({ notice, serverEd25519PublicKey: SERVER_PUB, expectedDeviceId: DEVICE_ID }).ok, '撤销通知验签通过');
  eqErr(verifyRevokeNotice({ notice: { ...notice, deviceId: b64(seq(0x04, 16)) }, serverEd25519PublicKey: SERVER_PUB }), 'MOBILE_REVOKE_UNVERIFIED', '改 deviceId → 拒绝');
  eqErr(verifyRevokeNotice({ notice: { ...notice, revokedAt: 1700000123457 }, serverEd25519PublicKey: SERVER_PUB, expectedDeviceId: DEVICE_ID }), 'MOBILE_REVOKE_UNVERIFIED', '改 revokedAt → 拒绝');
  eqErr(verifyRevokeNotice({ notice: { ...notice, ts: 1700000200001 }, serverEd25519PublicKey: SERVER_PUB, expectedDeviceId: DEVICE_ID }), 'MOBILE_REVOKE_UNVERIFIED', '改 ts → 拒绝');
  eqErr(verifyRevokeNotice({ notice: { ...notice, sig: 'AAAA' }, serverEd25519PublicKey: SERVER_PUB, expectedDeviceId: DEVICE_ID }), 'MOBILE_REVOKE_UNVERIFIED', '坏签名 → 拒绝');
  eqErr(verifyRevokeNotice({ notice, serverEd25519PublicKey: ed25519KeygenFromSeed(fill(32, 9)).publicKey, expectedDeviceId: DEVICE_ID }), 'MOBILE_REVOKE_UNVERIFIED', '换服务端公钥 → 拒绝');
  eqErr(verifyRevokeNotice({ notice, serverEd25519PublicKey: SERVER_PUB, expectedDeviceId: b64(seq(0x04, 16)) }), 'MOBILE_REVOKE_UNVERIFIED', 'deviceId 不是本机 → 拒绝');
  ok(verifyRevokeNotice({ notice, serverEd25519PublicKey: SERVER_PUB, expectedDeviceId: DEVICE_ID }).ok, '重放同一通知 → 仍通过（幂等）');
  eqErr(verifyRevokeNotice({ notice: null, serverEd25519PublicKey: SERVER_PUB }), 'MOBILE_REVOKE_UNVERIFIED', '空通知 → 拒绝');
}

// ── 派生函数单独冻结（与握手无关的公开派生）──────────────────────────────
{
  const keys = deriveSessionKeys({ sharedSecret: seq(0, 32), tHelloHash: seq(0x20, 32), tFinishHash: seq(0x40, 32) });
  eq(hex(keys.c2sKey), 'dbeb29f5550e1ff8788e23e682ba75d6976f8a749d95289207a8d48c91d69951', '派生 c2s 冻结向量');
  eq(hex(keys.s2cKey), '5c42a884132d2bc8f8b5ecf1677766721d71b59c4745c921ef93a4d85aaa9e6b', '派生 s2c 冻结向量');
  eq(keys.c2sKey.length, 32, '派生 c2s 32B');
  eq(keys.s2cKey.length, 32, '派生 s2c 32B');
  ok(hex(keys.c2sKey) !== hex(keys.s2cKey), '派生两方向密钥不同');
}

// ── C15：错误码表 ──────────────────────────────────────────────────────
{
  const expected = [
    'MOBILE_VERSION', 'MOBILE_NOT_PRIVATE_PEER', 'MOBILE_ORIGIN', 'MOBILE_METHOD', 'MOBILE_BODY_TOO_LARGE',
    'MOBILE_RATE_LIMITED', 'MOBILE_LOCKED', 'MOBILE_PAIR_NOT_FOUND', 'MOBILE_PAIR_EXPIRED', 'MOBILE_PAIR_USED',
    'MOBILE_PAIR_SECRET', 'MOBILE_PAIR_PENDING', 'MOBILE_PAIR_TOKEN', 'MOBILE_PAIR_CANCELLED',
    'MOBILE_PAIR_PENDING_FULL', 'MOBILE_DEVICE_NAME', 'MOBILE_MAX_DEVICES', 'MOBILE_DEVICE_UNKNOWN',
    'MOBILE_DEVICE_REVOKED', 'MOBILE_CLOCK_SKEW', 'MOBILE_HANDSHAKE_EXPIRED', 'MOBILE_BAD_CLIENT_SIG',
    'MOBILE_BAD_SERVER_SIG', 'MOBILE_FINGERPRINT', 'MOBILE_REVOKE_UNVERIFIED', 'MOBILE_DECAP_FAILED',
    'MOBILE_BUSY', 'MOBILE_SID_UNKNOWN', 'MOBILE_ENVELOPE_MALFORMED', 'MOBILE_REPLAY', 'MOBILE_CTR_JUMP',
    'MOBILE_DECRYPT_FAILED', 'MOBILE_UPLOAD_TYPE', 'MOBILE_UPLOAD_TOO_LARGE', 'MOBILE_UPLOAD_MAGIC',
    'MOBILE_PATH_DENIED', 'MOBILE_DOWNLOAD_NOT_FOUND', 'MOBILE_GATEWAY_OFF', 'MOBILE_MAIN_OFF',
    'MOBILE_MAIN_STARTING', 'MOBILE_CONFIRM_REQUIRED', 'MOBILE_STATE_CONFLICT', 'MOBILE_ACTION_UNKNOWN',
    'MOBILE_INTERNAL',
  ];
  for (const code of expected) {
    const meta = ERRORS[code];
    ok(meta && typeof meta.status === 'number' && typeof meta.message === 'string' && meta.message.length > 0, `C15 错误码完整：${code}`);
  }
  eq(ERRORS.MOBILE_PAIR_EXPIRED.status, 410, 'C15 410 状态');
  eq(ERRORS.MOBILE_REPLAY.status, 409, 'C15 409 状态');
  eq(ERRORS.MOBILE_NOT_PRIVATE_PEER.status, 403, 'C15 403 状态');
  const unknown = errorOf('NOPE');
  eq(unknown.code, 'MOBILE_INTERNAL', 'C15 未知 code → INTERNAL');
  ok(typeof unknown.error === 'string' && typeof unknown.hint === 'string', 'C15 错误对象带 error/hint');
  const custom = errorOf('MOBILE_MAIN_OFF', { error: '自定义', hint: '去开关页' });
  eq(custom.error, '自定义', 'C15 可覆盖文案');
  eq(custom.status, 409, 'C15 保留状态');
}

console.log(`✅ test-mobile-crypto-protocol：${passed} 个断言全部通过`);
