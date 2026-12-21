/**
 * @file src/mobile/protocol.js
 * @role P56 手机协议 v1 状态机：transcript/密钥派生/信封/计数器窗口/握手/撤销通知/错误码
 * @exports VERSION, REKEY_AFTER_MS, MAX_MESSAGES, CLOCK_SKEW_MS, MAX_CTR_JUMP, ERRORS, errorOf,
 *          canonicalHead, envelopeAad, envelopeNonce, sealEnvelope, openEnvelope, receiveEnvelope,
 *          buildTranscriptHello, buildTranscriptFinish, buildTranscriptDone, deriveSessionKeys,
 *          createReplayWindow, createHandshakeClient, createHandshakeServer, shouldRekey,
 *          buildRevokeNotice, verifyRevokeNotice, newSid, newStreamToken, newHandshakeId
 * @depends ./crypto.js
 * @note 与 protocol.md（`_work/P56/protocol.md`）逐条对应；浏览器/Node 同构，禁止 import 'node:*'。
 * @ai 改这里前：① 字节约定（LP/十进制整数/域标签）改动 = 协议不兼容，必须同步 protocol.md
 *     与测试向量；② 任何校验失败都用 MOBILE_* code，不把异常原文抛给对端；
 *     ③ 计数器只在解密成功后 commit（见 receiveEnvelope）。
 */

import {
  LENGTHS, aeadDecrypt, aeadEncrypt, b64uDecode, b64uEncode, concatBytes, constantTimeEqual,
  ed25519KeygenFromSeed, ed25519Sign, ed25519Verify, equalBytes, fromUtf8, hkdfSha256,
  randomBytes, sha256, u32be, u64be, utf8, xwingDecapsulate, xwingEncapsulate, xwingKeygen,
} from './crypto.js';

export const VERSION = 1;
export const REKEY_AFTER_MS = 15 * 60 * 1000;
export const MAX_MESSAGES = 2000;
export const CLOCK_SKEW_MS = 120 * 1000;
export const MAX_CTR_JUMP = 1024;
export const HANDSHAKE_TTL_MS = 30 * 1000;
export const MAX_HANDSHAKES = 64;

const ENV_LABEL = 'genzai-mobile/v1 env\n';
const SALT_LABEL = 'genzai-mobile/v1 salt';
const KEY_INFO = 'genzai-mobile/v1 keys';
const PAIR_CODE_LABEL = 'genzai-mobile/v1 pair-code';
const REVOKE_LABEL = 'genzai-mobile/v1 revoke';

/**
 * 错误码 → HTTP 状态 + 默认中文文案。客户端侧错误 status = 0。
 * 与 protocol.md §12 一致；新增 code 必须同时加这里和文档。
 */
export const ERRORS = Object.freeze({
  MOBILE_VERSION: { status: 400, message: '版本不对，刷新页面再试', hint: '页面太旧或服务端太新' },
  MOBILE_NOT_PRIVATE_PEER: { status: 403, message: '只能在家里 Wi-Fi 用', hint: '换回主网络，别用访客网络' },
  MOBILE_ORIGIN: { status: 403, message: '跨站请求被拒绝', hint: '从手机端页面重新打开' },
  MOBILE_METHOD: { status: 405, message: '方法不支持', hint: '' },
  MOBILE_BODY_TOO_LARGE: { status: 413, message: '内容太大', hint: '压缩一下或换张小图' },
  MOBILE_RATE_LIMITED: { status: 429, message: '试太快了', hint: '等一分钟再试' },
  MOBILE_LOCKED: { status: 429, message: '失败太多次，暂时锁住', hint: '等 10 分钟再试' },
  MOBILE_PAIR_NOT_FOUND: { status: 404, message: '配对码不对', hint: '在电脑上重新生成一个' },
  MOBILE_PAIR_EXPIRED: { status: 410, message: '配对码过期了', hint: '让电脑重新生成' },
  MOBILE_PAIR_USED: { status: 409, message: '这个码用过了', hint: '重新生成一个' },
  MOBILE_PAIR_SECRET: { status: 401, message: '扫码内容不完整', hint: '重新扫一次' },
  MOBILE_PAIR_PENDING: { status: 409, message: '还在等电脑确认', hint: '在电脑上点「确认配对」后会自动继续' },
  MOBILE_PAIR_TOKEN: { status: 401, message: '配对凭据不对', hint: '重新扫码配对' },
  MOBILE_PAIR_CANCELLED: { status: 410, message: '电脑上取消了配对', hint: '重新生成一个码' },
  MOBILE_PAIR_PENDING_FULL: { status: 429, message: '电脑上还有没处理的配对', hint: '等一会儿再试' },
  MOBILE_DEVICE_NAME: { status: 400, message: '设备名不合法', hint: '换个短一点的名称' },
  MOBILE_MAX_DEVICES: { status: 409, message: '设备已满', hint: '先在电脑端踢掉一台不用的设备' },
  MOBILE_DEVICE_UNKNOWN: { status: 401, message: '这台设备没配对', hint: '重新扫码配对' },
  MOBILE_DEVICE_REVOKED: { status: 401, message: '这台设备已被移出', hint: '在电脑上重新配对' },
  MOBILE_CLOCK_SKEW: { status: 400, message: '手机时间差太多', hint: '把手机时间调成自动' },
  MOBILE_HANDSHAKE_EXPIRED: { status: 410, message: '连接超时了', hint: '重试一次' },
  MOBILE_BAD_CLIENT_SIG: { status: 401, message: '设备签名不对', hint: '重新配对' },
  MOBILE_BAD_SERVER_SIG: { status: 0, message: '电脑身份校验失败', hint: '可能有人在中间；换回主网络重试' },
  MOBILE_FINGERPRINT: { status: 0, message: '电脑指纹对不上', hint: '可能有人在中间；换回主网络重试' },
  MOBILE_REVOKE_UNVERIFIED: { status: 0, message: '无法确认撤销，稍后重试', hint: '数据先保留；联网后会再确认' },
  MOBILE_DECAP_FAILED: { status: 401, message: '密钥协商失败', hint: '重试一次' },
  MOBILE_BUSY: { status: 503, message: '现在连的人太多', hint: '稍后再试' },
  MOBILE_SID_UNKNOWN: { status: 401, message: '会话已过期', hint: '会自动重连' },
  MOBILE_ENVELOPE_MALFORMED: { status: 400, message: '消息格式不对', hint: '重连一次' },
  MOBILE_REPLAY: { status: 409, message: '重复/过期的消息', hint: '重连一次' },
  MOBILE_CTR_JUMP: { status: 409, message: '消息序号跳太多', hint: '重连一次' },
  MOBILE_DECRYPT_FAILED: { status: 400, message: '解密失败', hint: '重连一次' },
  MOBILE_UPLOAD_TYPE: { status: 415, message: '图片类型不支持', hint: '只支持 jpg/png/webp/gif' },
  MOBILE_UPLOAD_TOO_LARGE: { status: 413, message: '图片太大', hint: '换张小一点的图' },
  MOBILE_UPLOAD_MAGIC: { status: 415, message: '图片内容不对', hint: '换一张图' },
  MOBILE_PATH_DENIED: { status: 403, message: '路径不允许', hint: '' },
  MOBILE_DOWNLOAD_NOT_FOUND: { status: 404, message: '文件不在了', hint: '' },
  MOBILE_GATEWAY_OFF: { status: 0, message: '电脑上的手机网关没开', hint: '去电脑「系统 → 手机端」打开' },
  MOBILE_MAIN_OFF: { status: 409, message: 'ta 不在', hint: '去「开关」页把主循环打开' },
  MOBILE_MAIN_STARTING: { status: 503, message: 'ta 正在启动', hint: '几秒后再发' },
  MOBILE_CONFIRM_REQUIRED: { status: 409, message: '这个操作要再确认一次', hint: '在手机上点二次确认' },
  MOBILE_STATE_CONFLICT: { status: 409, message: '现在状态不对', hint: '刷新状态再试' },
  // P59-R15/R16：群聊（发言被拒时工具调用直接失败；手机上显示同一套可读原因）。
  GROUP_DISABLED: { status: 403, message: '群聊现在是关着的', hint: '在电脑端打开群聊' },
  GROUP_NOT_MEMBER: { status: 403, message: '这个角色不在群里', hint: '让主人在群管理里把它加进来' },
  GROUP_RATE_LIMIT: { status: 429, message: '群里说得太频繁了', hint: '等一会儿再说' },
  GROUP_CHARACTER_SILENT: { status: 409, message: '现在先别说话', hint: '刚说过话/角色互聊关着/接话链到顶了' },
  GROUP_TOO_LONG: { status: 400, message: '这一句太长了', hint: '按群设置的字数上限拆短' },
  GROUP_ROOM_NOT_FOUND: { status: 404, message: '这个群不在了', hint: '刷新群列表再试' },
  GROUP_DATA: { status: 500, message: '群聊数据读不出来', hint: '到电脑端打开一次群聊后再试' },
  GROUP_MESSAGE_INVALID: { status: 400, message: '群消息格式不对', hint: '至少说一句话再发' },
  GROUP_ROOM_INVALID: { status: 400, message: '群名或房间号不合法', hint: '刷新页面再试' },
  GROUP_SETTINGS: { status: 400, message: '群设置项不合法', hint: '只改认识的几项' },
  GROUP_WRITE: { status: 500, message: '群记录没写下来', hint: '检查磁盘空间后再试' },
  GROUP_LIMIT: { status: 409, message: '群数量/成员到上限了', hint: '先删掉不用的群或移出成员' },
  GROUP_ACTION: { status: 400, message: '不认识的群操作', hint: '' },
  // P59-R6/R7：手机本地缓存与离线只读（status=0 的都是本机侧，不发请求）。
  MOBILE_OFFLINE_READONLY: { status: 0, message: '电脑没开，暂时只能看', hint: '等电脑开着、网关连上后再发' },
  MOBILE_CACHE_KEY_MISSING: { status: 0, message: '本机缓存钥匙不可用', hint: '重新配对这台手机后再看缓存；旧记录不会被删' },
  MOBILE_CACHE_MIGRATE: { status: 0, message: '旧缓存还没迁完', hint: '旧记录仍然保留；下次打开会再试' },
  MOBILE_ACTION_UNKNOWN: { status: 400, message: '不认识的操作', hint: '' },
  // P71-S10：手机 ↔ 桌宠互通（pet.* 动作/素材包）。只增码，不改握手/信封/计数器。
  PET_NOT_READY: { status: 503, message: '桌宠还没接好', hint: '重启 DSH 后再试' },
  PET_OFFLINE: { status: 409, message: '桌宠没在运行', hint: '在电脑端「技能 → 桌宠」启动 ta 后再试' },
  PET_ACTION_COOLDOWN: { status: 429, message: '这个动作刚做过', hint: '等几秒再试' },
  PET_RATE_LIMIT: { status: 429, message: '说话额度用完了', hint: '等一会儿再试' },
  PET_QUIET: { status: 409, message: 'ta 现在想安静一会儿', hint: '等一会儿再试' },
  PET_FOCUS: { status: 409, message: '专注模式开着', hint: '把专注关掉再试' },
  PET_FULLSCREEN: { status: 409, message: '你在全屏', hint: '退出全屏再试' },
  PET_WORKING: { status: 409, message: '工作/画画正在跑', hint: '等这一单收尾再试' },
  PET_BUSY: { status: 409, message: 'ta 正在想/干活', hint: '完事再说' },
  PET_ACTION: { status: 400, message: '动作不对', hint: '可用动作见 pet.status 的 commands.actions' },
  PET_MOTION: { status: 400, message: '动作不对', hint: '动作名不在可用列表里' },
  PET_EXPRESSION: { status: 400, message: '表情不对', hint: '可用表情见 pet.status 的 commands.expressions' },
  PET_EXPRESSION_UNSUPPORTED: { status: 409, message: '当前皮肤没有这个表情', hint: '换一个表情，或让电脑端切回 pro' },
  PET_ASSETS_MISSING: { status: 404, message: '电脑上的手机素材包还没生成', hint: '在电脑上重新生成手机素材包后再试' },
  PET_ASSETS_CORRUPT: { status: 409, message: '电脑上的手机素材包坏了', hint: '在电脑上重新生成手机素材包后再试' },
  PET_ASSET_NOT_FOUND: { status: 404, message: '素材不存在', hint: '刷新素材包后再试' },
  PET_ASSET_MISSING: { status: 404, message: '素材文件不在了', hint: '在电脑上重新生成手机素材包后再试' },
  PET_ASSET_CORRUPT: { status: 409, message: '素材校验没通过', hint: '在电脑上重新生成手机素材包后再试' },
  MOBILE_INTERNAL: { status: 500, message: '服务端出错了', hint: '重试一次' },
});

/** 生成统一错误对象；未知 code 落 MOBILE_INTERNAL。 */
export function errorOf(code, extra = {}) {
  const meta = ERRORS[code] ?? ERRORS.MOBILE_INTERNAL;
  return {
    ok: false,
    code: ERRORS[code] ? String(code) : 'MOBILE_INTERNAL',
    status: meta.status,
    error: extra.error !== undefined ? String(extra.error) : meta.message,
    hint: extra.hint !== undefined ? String(extra.hint) : (meta.hint ?? ''),
  };
}

// ── 编码约定（与 protocol.md §1 一致）────────────────────────────────────

function intBytes(value, label) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`${label} 必须是非负安全整数`);
  return utf8(String(n));
}

function lp(bytes) {
  const value = bytes instanceof Uint8Array ? bytes : utf8(bytes);
  return concatBytes(u32be(value.length), value);
}

function tryDecodeBytes(text, length, label) {
  const bytes = b64uDecode(text);
  if (length !== undefined && bytes.length !== length) throw new RangeError(`${label} 长度不对`);
  return bytes;
}

/** 规范化信封头部（AAD 与哈希都用它）：`genzai-mobile/v1 env\n` + `v\ndir...`。 */
export function canonicalHead({ v = VERSION, sid, dir, ctr, ts } = {}) {
  return `${ENV_LABEL}${v}\n${sid}\n${dir}\n${ctr}\n${ts}`;
}

/** 信封 AAD = 头部整串（label 已经在头部里，不再重复拼）。 */
export function envelopeAad(head) {
  return utf8(String(head));
}

/** 24B nonce = 4B dirTag || 8B ctr(BE) || 12B 0。 */
export function envelopeNonce(dir, ctr) {
  const tag = dir === 'c2s' ? 1 : dir === 's2c' ? 2 : 0;
  if (!tag) throw new RangeError('dir 只能是 c2s/s2c');
  return concatBytes(new Uint8Array([tag, 0, 0, 0]), u64be(ctr), new Uint8Array(12));
}

function validateEnvelope(env, sid, dir) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return errorOf('MOBILE_ENVELOPE_MALFORMED');
  if (env.v !== VERSION) return errorOf('MOBILE_VERSION');
  if (String(env.sid ?? '') !== String(sid ?? '')) return errorOf('MOBILE_SID_UNKNOWN');
  if (String(env.dir ?? '') !== dir) return errorOf('MOBILE_ENVELOPE_MALFORMED');
  const ctr = Number(env.ctr);
  const ts = Number(env.ts);
  if (!Number.isSafeInteger(ctr) || ctr < 1 || ctr > Number.MAX_SAFE_INTEGER) return errorOf('MOBILE_ENVELOPE_MALFORMED');
  if (!Number.isSafeInteger(ts) || ts <= 0) return errorOf('MOBILE_ENVELOPE_MALFORMED');
  let ct;
  try { ct = b64uDecode(env.ct); } catch { return errorOf('MOBILE_ENVELOPE_MALFORMED'); }
  if (ct.length < LENGTHS.aeadTag) return errorOf('MOBILE_ENVELOPE_MALFORMED');
  return { ok: true, ctr, ts, ct };
}

/**
 * 加密并生成信封。
 * @param {{sid:string,dir:'c2s'|'s2c',ctr:number,ts:number,key:Uint8Array,payload:object}} input
 */
export function sealEnvelope({ sid, dir, ctr, ts, key, payload } = {}) {
  if (String(dir) !== 'c2s' && String(dir) !== 's2c') throw new RangeError('dir 只能是 c2s/s2c');
  if (!Number.isSafeInteger(Number(ctr)) || Number(ctr) < 1) throw new RangeError('ctr 非法');
  if (!Number.isSafeInteger(Number(ts)) || Number(ts) <= 0) throw new RangeError('ts 非法');
  const head = canonicalHead({ v: VERSION, sid, dir, ctr: Number(ctr), ts: Number(ts) });
  const nonce = envelopeNonce(dir, Number(ctr));
  const plaintext = utf8(JSON.stringify(payload ?? {}));
  const ct = aeadEncrypt(key, nonce, envelopeAad(head), plaintext);
  return {
    v: VERSION, sid: String(sid), dir: String(dir), ctr: Number(ctr), ts: Number(ts), ct: b64uEncode(ct),
  };
}

/**
 * 打开信封（不碰重放窗口；调用方按需先 receiveEnvelope）。
 * @param {object} env
 * @param {{key:Uint8Array,sid:string,dir:'c2s'|'s2c',now?:number,maxSkewMs?:number}} options
 */
export function openEnvelope(env, { key, sid, dir, now = Date.now(), maxSkewMs = CLOCK_SKEW_MS } = {}) {
  const checked = validateEnvelope(env, sid, dir);
  if (!checked.ok) return checked;
  if (Math.abs(Number(now) - checked.ts) > Number(maxSkewMs)) return errorOf('MOBILE_CLOCK_SKEW');
  const head = canonicalHead({ v: VERSION, sid, dir, ctr: checked.ctr, ts: checked.ts });
  try {
    const plaintext = aeadDecrypt(key, envelopeNonce(dir, checked.ctr), envelopeAad(head), checked.ct);
    let payload;
    try { payload = JSON.parse(fromUtf8(plaintext)); } catch { return errorOf('MOBILE_ENVELOPE_MALFORMED'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return errorOf('MOBILE_ENVELOPE_MALFORMED');
    return { ok: true, payload, ctr: checked.ctr, ts: checked.ts };
  } catch {
    return errorOf('MOBILE_DECRYPT_FAILED');
  }
}

/**
 * 完整接收流程：格式 → sid → ts → 窗口预检 → 解密 → commit。
 * @param {object} env
 * @param {{key:Uint8Array,sid:string,dir:'c2s'|'s2c',window:object,now?:number,maxSkewMs?:number}} options
 */
export function receiveEnvelope(env, { key, sid, dir, window, now = Date.now(), maxSkewMs = CLOCK_SKEW_MS } = {}) {
  if (!window || typeof window.check !== 'function' || typeof window.commit !== 'function') {
    return errorOf('MOBILE_INTERNAL', { error: '缺少重放窗口' });
  }
  const checked = validateEnvelope(env, sid, dir);
  if (!checked.ok) return checked;
  if (Math.abs(Number(now) - checked.ts) > Number(maxSkewMs)) return errorOf('MOBILE_CLOCK_SKEW');
  const pre = window.check(checked.ctr);
  if (!pre.ok) return errorOf(pre.code);
  const opened = openEnvelope(env, { key, sid, dir, now, maxSkewMs });
  if (!opened.ok) return opened;
  window.commit(checked.ctr);
  return opened;
}

// ── 重放窗口 ────────────────────────────────────────────────────────────

/**
 * 每方向一个窗口：64 位 bitmap + lastCtr。
 * check() 只判；commit() 在解密成功后推进（避免坏包把窗口顶走）。
 */
export function createReplayWindow() {
  let lastCtr = 0;
  let bitmap = 0n;
  function check(raw) {
    const ctr = Number(raw);
    if (!Number.isSafeInteger(ctr) || ctr < 1) return errorOf('MOBILE_ENVELOPE_MALFORMED');
    if (ctr > lastCtr + MAX_CTR_JUMP) return errorOf('MOBILE_CTR_JUMP');
    if (ctr > lastCtr) return { ok: true };
    const diff = lastCtr - ctr;
    if (diff >= 64) return errorOf('MOBILE_REPLAY');
    if (((bitmap >> BigInt(diff)) & 1n) === 1n) return errorOf('MOBILE_REPLAY');
    return { ok: true };
  }
  function commit(raw) {
    const ctr = Number(raw);
    if (!Number.isSafeInteger(ctr) || ctr < 1) throw new RangeError('ctr 非法');
    if (ctr > lastCtr) {
      const shift = ctr - lastCtr;
      bitmap = shift >= 64 ? 0n : bitmap << BigInt(shift);
      bitmap |= 1n;
      lastCtr = ctr;
    } else {
      const diff = lastCtr - ctr;
      if (diff >= 64) throw new RangeError('窗口外的 ctr 不能提交');
      bitmap |= 1n << BigInt(diff);
    }
    return lastCtr;
  }
  return {
    check, commit,
    lastCtr: () => lastCtr,
    reset: () => { lastCtr = 0; bitmap = 0n; },
    snapshot: () => ({ lastCtr, bitmap: bitmap.toString(16) }),
  };
}

// ── 握手 transcript 与密钥派生 ──────────────────────────────────────────

/**
 * T_hello = LP("hello") || LP(v) || LP(deviceId) || LP(clientNonce) || LP(ts)
 *           || LP(serverXWingPub) || LP(serverNonce)
 * 非字符串参数一律 base64url 字符串（握手层与线上字段同名）。
 */
export function buildTranscriptHello({ v = VERSION, deviceId, clientNonce, ts, serverXWingPub, serverNonce } = {}) {
  return concatBytes(
    lp('hello'), lp(intBytes(v, 'v')), lp(tryDecodeBytes(deviceId, 16, 'deviceId')),
    lp(tryDecodeBytes(clientNonce, 32, 'clientNonce')), lp(intBytes(ts, 'ts')),
    lp(tryDecodeBytes(serverXWingPub, LENGTHS.xwingPublicKey, 'serverXWingPub')),
    lp(tryDecodeBytes(serverNonce, 32, 'serverNonce')),
  );
}

/** T_finish = LP("finish") || LP(SHA256(T_hello)) || LP(ct) || LP(handshakeId)。 */
export function buildTranscriptFinish({ tHelloHash, cipherText, handshakeId } = {}) {
  return concatBytes(
    lp('finish'), lp(tHelloHash), lp(tryDecodeBytes(cipherText, LENGTHS.xwingCipherText, 'cipherText')),
    lp(tryDecodeBytes(handshakeId, 16, 'handshakeId')),
  );
}

/** T_done = LP("done") || LP(SHA256(T_hello)) || LP(SHA256(T_finish)) || LP(sid)。 */
export function buildTranscriptDone({ tHelloHash, tFinishHash, sid } = {}) {
  return concatBytes(
    lp('done'), lp(tHelloHash), lp(tFinishHash), lp(tryDecodeBytes(sid, 16, 'sid')),
  );
}

/** salt = SHA256("genzai-mobile/v1 salt" || th || tf)；HKDF(info="genzai-mobile/v1 keys", L=64)。 */
export function deriveSessionKeys({ sharedSecret, tHelloHash, tFinishHash } = {}) {
  const ss = sharedSecret instanceof Uint8Array ? sharedSecret : b64uDecode(sharedSecret);
  const th = tHelloHash instanceof Uint8Array ? tHelloHash : b64uDecode(tHelloHash);
  const tf = tFinishHash instanceof Uint8Array ? tFinishHash : b64uDecode(tFinishHash);
  if (ss.length !== 32 || th.length !== 32 || tf.length !== 32) throw new RangeError('派生参数长度不对');
  const salt = sha256(concatBytes(utf8(SALT_LABEL), th, tf));
  const okm = hkdfSha256(ss, salt, utf8(KEY_INFO), 64);
  return { salt, okm, c2sKey: okm.slice(0, 32), s2cKey: okm.slice(32, 64) };
}

/** 会话是否需要换钥（15 分钟或 2000 条，取先到者）。 */
export function shouldRekey({ session, now = Date.now(), s2cCount = 0, c2sCount = 0 } = {}) {
  if (!session) return true;
  if (Number(now) >= Number(session.expiresAt ?? 0)) return true;
  const sent = Math.max(Number(s2cCount) || 0, Number(c2sCount) || 0);
  return sent >= Number(session.maxMessages ?? MAX_MESSAGES);
}

// ── 握手：手机端 ────────────────────────────────────────────────────────

/**
 * 创建客户端握手状态机。
 * @param {{deviceId:string, deviceEd25519Seed:Uint8Array, serverEd25519PublicKey:Uint8Array,
 *   now?:()=>number, random?:(n:number)=>Uint8Array}} options
 */
export function createHandshakeClient({
  deviceId, deviceEd25519Seed, serverEd25519PublicKey, now = () => Date.now(), random,
} = {}) {
  try {
    if (tryDecodeBytes(deviceId, 16, 'deviceId').length !== 16) throw new Error('deviceId');
    if (!(deviceEd25519Seed instanceof Uint8Array) || deviceEd25519Seed.length !== 32) throw new Error('seed');
    if (!(serverEd25519PublicKey instanceof Uint8Array) || serverEd25519PublicKey.length !== 32) throw new Error('serverPub');
  } catch {
    throw new TypeError('createHandshakeClient 参数不合法');
  }
  const getRandom = (n) => randomBytes(n, random);
  let state = null;
  let helloMessage = null;

  function start() {
    const clientNonce = getRandom(32);
    const ts = Number(now());
    helloMessage = { v: VERSION, deviceId, clientNonce: b64uEncode(clientNonce), ts };
    state = { clientNonce, ts };
    return { ok: true, message: helloMessage };
  }

  function handleServerHello(message) {
    if (!state) return errorOf('MOBILE_STATE_CONFLICT', { error: '先调 start()' });
    if (!message || typeof message !== 'object') return errorOf('MOBILE_ENVELOPE_MALFORMED');
    if (message.v !== VERSION) return errorOf('MOBILE_VERSION');
    let handshakeId; let serverXWingPub; let serverNonce; let serverSig;
    try {
      handshakeId = tryDecodeBytes(message.handshakeId, 16, 'handshakeId');
      serverXWingPub = tryDecodeBytes(message.serverXWingPub, LENGTHS.xwingPublicKey, 'serverXWingPub');
      serverNonce = tryDecodeBytes(message.serverNonce, 32, 'serverNonce');
      serverSig = tryDecodeBytes(message.serverSig, LENGTHS.ed25519Signature, 'serverSig');
    } catch {
      return errorOf('MOBILE_ENVELOPE_MALFORMED');
    }
    let tHello;
    try {
      tHello = buildTranscriptHello({
        v: VERSION, deviceId, clientNonce: b64uEncode(state.clientNonce), ts: state.ts,
        serverXWingPub: message.serverXWingPub, serverNonce: message.serverNonce,
      });
    } catch {
      return errorOf('MOBILE_ENVELOPE_MALFORMED');
    }
    const tHelloHash = sha256(tHello);
    if (!ed25519Verify(serverSig, tHelloHash, serverEd25519PublicKey)) return errorOf('MOBILE_BAD_SERVER_SIG');
    let sharedSecret; let cipherText;
    try {
      const enc = xwingEncapsulate(serverXWingPub, getRandom(64));
      sharedSecret = enc.sharedSecret;
      cipherText = enc.cipherText;
    } catch {
      return errorOf('MOBILE_DECAP_FAILED');
    }
    let tFinishHash;
    try {
      tFinishHash = sha256(buildTranscriptFinish({
        tHelloHash, cipherText: b64uEncode(cipherText), handshakeId: message.handshakeId,
      }));
    } catch {
      return errorOf('MOBILE_ENVELOPE_MALFORMED');
    }
    const clientSig = ed25519Sign(tFinishHash, deviceEd25519Seed);
    state = { ...state, handshakeId, tHelloHash, tFinishHash, sharedSecret };
    return {
      ok: true,
      message: {
        v: VERSION,
        handshakeId: message.handshakeId,
        cipherText: b64uEncode(cipherText),
        clientSig: b64uEncode(clientSig),
      },
    };
  }

  function handleSessionOpen(message) {
    if (!state?.tHelloHash || !state?.tFinishHash) return errorOf('MOBILE_STATE_CONFLICT', { error: '先完成 finish' });
    if (!message || typeof message !== 'object' || message.v !== VERSION) return errorOf('MOBILE_ENVELOPE_MALFORMED');
    let sid; let streamToken; let serverDoneSig;
    try {
      sid = tryDecodeBytes(message.sid, 16, 'sid');
      streamToken = tryDecodeBytes(message.streamToken, 32, 'streamToken');
      serverDoneSig = tryDecodeBytes(message.serverDoneSig, LENGTHS.ed25519Signature, 'serverDoneSig');
    } catch {
      return errorOf('MOBILE_ENVELOPE_MALFORMED');
    }
    let tDoneHash;
    try {
      tDoneHash = sha256(buildTranscriptDone({
        tHelloHash: state.tHelloHash, tFinishHash: state.tFinishHash, sid: message.sid,
      }));
    } catch {
      return errorOf('MOBILE_ENVELOPE_MALFORMED');
    }
    if (!ed25519Verify(serverDoneSig, tDoneHash, serverEd25519PublicKey)) return errorOf('MOBILE_BAD_SERVER_SIG');
    const keys = deriveSessionKeys({
      sharedSecret: state.sharedSecret, tHelloHash: state.tHelloHash, tFinishHash: state.tFinishHash,
    });
    return {
      ok: true,
      sid: message.sid,
      streamToken: message.streamToken,
      deviceId,
      keys,
    };
  }

  return { start, handleServerHello, handleSessionOpen };
}

// ── 握手：电脑端 ────────────────────────────────────────────────────────

/**
 * 创建服务端握手状态机（内存暂存，TTL 30s，最多 64 条）。
 * @param {{identitySeed:Uint8Array, getDevice:(deviceId:string)=>object|null,
 *   now?:()=>number, random?:(n:number)=>Uint8Array,
 *   ttlMs?:number, maxHandshakes?:number, clockSkewMs?:number}} options
 */
export function createHandshakeServer({
  identitySeed, getDevice, now = () => Date.now(), random,
  ttlMs = HANDSHAKE_TTL_MS, maxHandshakes = MAX_HANDSHAKES, clockSkewMs = CLOCK_SKEW_MS,
} = {}) {
  if (!(identitySeed instanceof Uint8Array) || identitySeed.length !== 32) throw new TypeError('identitySeed 必须是 32B');
  if (typeof getDevice !== 'function') throw new TypeError('getDevice 必须是函数');
  const identity = ed25519KeygenFromSeed(identitySeed);
  const getRandom = (n) => randomBytes(n, random);
  const tickets = new Map();

  function cleanup(at = Number(now())) {
    let removed = 0;
    for (const [id, ticket] of tickets) {
      if (ticket.expiresAt <= at) { tickets.delete(id); removed += 1; }
    }
    return removed;
  }

  function handleHello(message) {
    if (!message || typeof message !== 'object') return errorOf('MOBILE_ENVELOPE_MALFORMED');
    if (message.v !== VERSION) return errorOf('MOBILE_VERSION');
    let deviceId;
    try { deviceId = String(message.deviceId ?? ''); tryDecodeBytes(deviceId, 16, 'deviceId'); } catch { return errorOf('MOBILE_ENVELOPE_MALFORMED'); }
    let clientNonce; let ts;
    try {
      clientNonce = tryDecodeBytes(message.clientNonce, 32, 'clientNonce');
      ts = Number(message.ts);
      if (!Number.isSafeInteger(ts) || ts <= 0) throw new RangeError('ts');
    } catch { return errorOf('MOBILE_ENVELOPE_MALFORMED'); }
    const at = Number(now());
    if (Math.abs(at - ts) > clockSkewMs) return errorOf('MOBILE_CLOCK_SKEW');
    let device = null;
    try { device = getDevice(deviceId); } catch { device = null; }
    if (!device) return errorOf('MOBILE_DEVICE_UNKNOWN');
    if (Number(device.revokedAt) > 0) return errorOf('MOBILE_DEVICE_REVOKED');
    if (String(device.state ?? 'active') === 'pending') return errorOf('MOBILE_PAIR_PENDING');
    let devicePublicKey;
    try { devicePublicKey = tryDecodeBytes(device.ed25519Pub, 32, 'device.ed25519Pub'); } catch { return errorOf('MOBILE_DEVICE_UNKNOWN'); }
    cleanup(at);
    if (tickets.size >= maxHandshakes) return errorOf('MOBILE_BUSY');
    const handshakeId = getRandom(16);
    const ephemeral = xwingKeygen(getRandom(32));
    const serverNonce = getRandom(32);
    let tHelloHash;
    try {
      tHelloHash = sha256(buildTranscriptHello({
        v: VERSION, deviceId, clientNonce: b64uEncode(clientNonce), ts,
        serverXWingPub: b64uEncode(ephemeral.publicKey), serverNonce: b64uEncode(serverNonce),
      }));
    } catch {
      return errorOf('MOBILE_INTERNAL');
    }
    const serverSig = ed25519Sign(tHelloHash, identitySeed);
    tickets.set(b64uEncode(handshakeId), {
      deviceId, devicePublicKey, secretKey: ephemeral.secretKey, tHelloHash,
      expiresAt: at + Number(ttlMs), handshakeId: b64uEncode(handshakeId),
    });
    return {
      ok: true,
      handshakeId: b64uEncode(handshakeId),
      reply: {
        v: VERSION,
        handshakeId: b64uEncode(handshakeId),
        serverXWingPub: b64uEncode(ephemeral.publicKey),
        serverNonce: b64uEncode(serverNonce),
        serverSig: b64uEncode(serverSig),
        serverTime: at,
      },
    };
  }

  function handleFinish(message) {
    if (!message || typeof message !== 'object') return errorOf('MOBILE_ENVELOPE_MALFORMED');
    if (message.v !== VERSION) return errorOf('MOBILE_VERSION');
    const handshakeId = String(message.handshakeId ?? '');
    const at = Number(now());
    cleanup(at);
    const ticket = tickets.get(handshakeId);
    if (!ticket) return errorOf('MOBILE_HANDSHAKE_EXPIRED');
    tickets.delete(handshakeId);
    let cipherText; let clientSig;
    try {
      cipherText = tryDecodeBytes(message.cipherText, LENGTHS.xwingCipherText, 'cipherText');
      clientSig = tryDecodeBytes(message.clientSig, LENGTHS.ed25519Signature, 'clientSig');
    } catch {
      return errorOf('MOBILE_ENVELOPE_MALFORMED');
    }
    let tFinishHash;
    try {
      tFinishHash = sha256(buildTranscriptFinish({
        tHelloHash: ticket.tHelloHash, cipherText: message.cipherText, handshakeId,
      }));
    } catch {
      return errorOf('MOBILE_ENVELOPE_MALFORMED');
    }
    if (!ed25519Verify(clientSig, tFinishHash, ticket.devicePublicKey)) return errorOf('MOBILE_BAD_CLIENT_SIG');
    let sharedSecret;
    try {
      sharedSecret = xwingDecapsulate(cipherText, ticket.secretKey);
    } catch {
      return errorOf('MOBILE_DECAP_FAILED');
    }
    const keys = deriveSessionKeys({ sharedSecret, tHelloHash: ticket.tHelloHash, tFinishHash });
    const sid = b64uEncode(getRandom(16));
    const streamToken = b64uEncode(getRandom(32));
    let tDoneHash;
    try {
      tDoneHash = sha256(buildTranscriptDone({ tHelloHash: ticket.tHelloHash, tFinishHash, sid }));
    } catch {
      return errorOf('MOBILE_INTERNAL');
    }
    const serverDoneSig = ed25519Sign(tDoneHash, identitySeed);
    const session = {
      sid, streamToken, deviceId: ticket.deviceId, keys,
      tHelloHash: ticket.tHelloHash, tFinishHash, tDoneHash,
      createdAt: at, expiresAt: at + REKEY_AFTER_MS, maxMessages: MAX_MESSAGES,
    };
    return {
      ok: true,
      reply: {
        v: VERSION,
        sid,
        streamToken,
        serverDoneSig: b64uEncode(serverDoneSig),
        rekeyAfterMs: REKEY_AFTER_MS,
        maxMessages: MAX_MESSAGES,
        serverTime: at,
        device: { id: ticket.deviceId },
      },
      session,
    };
  }

  return { handleHello, handleFinish, cleanup, pendingCount: () => tickets.size };
}

// ── 撤销通知（签名）─────────────────────────────────────────────────────

/**
 * 生成撤销通知；`deviceId` 是 base64url 字符串（与 protocol.md §3.5 一致，不解码）。
 * @param {{identitySeed:Uint8Array, deviceId:string, revokedAt:number, ts?:number}} input
 */
export function buildRevokeNotice({ identitySeed, deviceId, revokedAt, ts = Date.now() } = {}) {
  if (!(identitySeed instanceof Uint8Array) || identitySeed.length !== 32) throw new TypeError('identitySeed 必须是 32B');
  const id = String(deviceId ?? '');
  try { tryDecodeBytes(id, 16, 'deviceId'); } catch { throw new TypeError('deviceId 不合法'); }
  const revoked = Number(revokedAt);
  const at = Number(ts);
  if (!Number.isSafeInteger(revoked) || revoked <= 0) throw new RangeError('revokedAt 非法');
  if (!Number.isSafeInteger(at) || at <= 0) throw new RangeError('ts 非法');
  const message = utf8(`${REVOKE_LABEL}\n${id}\n${revoked}\n${at}`);
  const sig = ed25519Sign(sha256(message), identitySeed);
  return { v: VERSION, deviceId: id, revokedAt: revoked, ts: at, sig: b64uEncode(sig) };
}

/**
 * 验撤销通知：v=1、deviceId 匹配、签名用 pin 的公钥验过 → 才允许清缓存。
 * @param {{notice:object, serverEd25519PublicKey:Uint8Array, expectedDeviceId?:string}} input
 */
export function verifyRevokeNotice({ notice, serverEd25519PublicKey, expectedDeviceId } = {}) {
  if (!notice || typeof notice !== 'object' || notice.v !== VERSION) return errorOf('MOBILE_REVOKE_UNVERIFIED');
  const id = String(notice.deviceId ?? '');
  if (expectedDeviceId !== undefined && !constantTimeEqual(id, String(expectedDeviceId ?? ''))) {
    return errorOf('MOBILE_REVOKE_UNVERIFIED', { error: '撤销通知不是给这台设备的' });
  }
  const revoked = Number(notice.revokedAt);
  const at = Number(notice.ts);
  if (!Number.isSafeInteger(revoked) || revoked <= 0 || !Number.isSafeInteger(at) || at <= 0) {
    return errorOf('MOBILE_REVOKE_UNVERIFIED');
  }
  let sig; let pub;
  try {
    sig = tryDecodeBytes(notice.sig, LENGTHS.ed25519Signature, 'sig');
    pub = serverEd25519PublicKey instanceof Uint8Array ? serverEd25519PublicKey : b64uDecode(serverEd25519PublicKey);
  } catch {
    return errorOf('MOBILE_REVOKE_UNVERIFIED');
  }
  if (pub.length !== LENGTHS.ed25519PublicKey) return errorOf('MOBILE_REVOKE_UNVERIFIED');
  const message = utf8(`${REVOKE_LABEL}\n${id}\n${revoked}\n${at}`);
  if (!ed25519Verify(sig, sha256(message), pub)) return errorOf('MOBILE_REVOKE_UNVERIFIED');
  return { ok: true, notice: { v: VERSION, deviceId: id, revokedAt: revoked, ts: at, sig: notice.sig } };
}

// ── 随机 id ─────────────────────────────────────────────────────────────

export function newHandshakeId(random) { return b64uEncode(randomBytes(16, random)); }
export function newSid(random) { return b64uEncode(randomBytes(16, random)); }
export function newStreamToken(random) { return b64uEncode(randomBytes(32, random)); }

/** 与 equalBytes 同源的辅助（供上层比较固定长度串）。 */
export { equalBytes };
