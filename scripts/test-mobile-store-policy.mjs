// P56-R3：手机端存储 / 策略 / 房间 / SSE framing / 配置归一测试。
//
// 证明什么：
//   · 私网判定（IPv4/IPv6/IPv4-mapped/回环/链路本地/ULA）与公网 fail-closed；
//   · 滑动窗口限流、连续失败锁定、retryAfterMs；方法/Origin/体量/Content-Type；
//   · 写动作白名单 + 普通/强确认串；端口/窗口/保留天数归一；
//   · store：DPAPI 成功 / 失败回退 plain-acl + harden、原子写、devices 上限/墓碑/孤儿、
//     audit 轮转/字段白名单、uploads/outbox 保留、tmp 清理、路径守门（拒绝 ../ 与符号链接）；
//   · rooms：按角色房间 id、成员/在线/每设备游标、消息形状、记录 id + clientId 去重；
//   · frames：SSE event/id/data 多行、换行注入拒绝、心跳/空闲。
// 不证明什么：真实 DPAPI/ACL（注入 mock）、真实 HTTP/SSE 网关（R4）、真机（R13）。
//
// 临时根只从 os.tmpdir() 派生并断言 `genzai-` 前缀；结束前删除，不写项目 data/。
// 运行：node scripts/test-mobile-store-policy.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BODY_LIMIT, MOBILE_ACTIONS, STRONG_CONFIRM, checkAction, checkBodySize, checkContentType,
  checkMethod, checkOrigin, checkPrivatePeer, checkRequest, createLockout,
  createRateLimiter, describeAction, isPrivatePeer, isSameOrigin, normalizeImageMaxBytes,
  normalizeMessagePerMin, normalizePairingWindowSec, normalizePort, normalizeReplyWindowMs,
  normalizeRetentionDays,
  parseIPv4, parsePeerAddress, requiredConfirmFor,
} from '../src/mobile/policy.js';
import {
  createMobileStore, isInsideRoot, safeJoin,
} from '../src/mobile/store.js';
import {
  buildRoom, createMessageIndex, cursorFor, messageShape, roomIdFor, roomSummary, setCursor,
} from '../src/mobile/rooms.js';
import {
  SSE_HEADERS, envelopeFrame, expiredFrame, formatSseEvent, heartbeatFrame, isHeartbeatDue,
  isSseStale, readyFrame, revokedFrame,
} from '../src/mobile/frames.js';
import { b64uEncode } from '../src/mobile/crypto.js';
import {
  DEFAULT_MOBILE, MOBILE_CONFIG_KEYS, normalizeMobileConfig, publicMobileConfig, readMobileConfig,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-config.js';
import { readDefaults } from '../plugins/dsh-genzai-sim-agi/lib/store.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqErr = (result, code, label) => ok(result?.ok === false && result.code === code, label, `实际 ${result?.code}`);
const noPath = (result, root, label) => ok(!JSON.stringify(result).includes(root), label, '错误/结果里泄漏了临时根路径');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-r3-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
let clock = 1_700_000_000_000;
const now = () => clock;
let randomCall = 0;
function seededRandom(size) {
  randomCall += 1;
  return Uint8Array.from({ length: size }, (_, i) => (randomCall * 31 + i) & 0xff);
}
const b64 = (bytes) => b64uEncode(bytes);
const id16 = (fill) => b64(new Uint8Array(16).fill(fill));
const pub32 = (fill) => b64(new Uint8Array(32).fill(fill));

const dpapiOk = {
  protect: (plain) => `mock:${Buffer.from(String(plain), 'utf8').toString('base64')}`,
  unprotect: (blob) => {
    const text = String(blob);
    if (!text.startsWith('mock:')) throw Object.assign(new Error('bad mock'), { code: 'DPAPI_FAILED' });
    return Buffer.from(text.slice(5), 'base64').toString('utf8');
  },
};
const dpapiFail = {
  protect: () => { throw Object.assign(new Error('unsupported'), { code: 'DPAPI_UNSUPPORTED' }); },
  unprotect: () => { throw Object.assign(new Error('unsupported'), { code: 'DPAPI_UNSUPPORTED' }); },
};

function makeStore(root, extra = {}) {
  const harden = { file: 0, dir: 0 };
  const store = createMobileStore({
    root,
    now,
    random: seededRandom,
    dpapi: dpapiOk,
    hardenFile: () => { harden.file += 1; return { ok: true }; },
    hardenDir: () => { harden.dir += 1; return { ok: true }; },
    isHardened: () => true,
    maxImageBytes: 64 * 1024,
    ...extra,
  });
  return { store, harden };
}

try {
  // ── A. policy：私网判定 ────────────────────────────────────────────────
  for (const address of ['10.0.0.1', '172.16.5.4', '172.31.255.255', '192.168.1.2', '169.254.10.1', '127.0.0.1', '::1', 'fe80::1%12', 'fd12::1', 'fc00::1', '::ffff:192.168.1.9', '[::1]:443', '192.168.1.5:5555']) {
    ok(isPrivatePeer(address), `私网通过：${address}`);
    ok(checkPrivatePeer(address).ok === true, `checkPrivatePeer.ok：${address}`);
  }
  for (const address of ['8.8.8.8', '172.32.0.1', '192.169.1.1', '0.0.0.0', '2001:db8::1', '::', '', 'foo', '[::1', '1.2.3.4.5']) {
    ok(!isPrivatePeer(address), `公网/非法拒绝：${address}`);
    eqErr(checkPrivatePeer(address), 'MOBILE_NOT_PRIVATE_PEER', `checkPrivatePeer 带 code：${address}`);
  }
  eq(parseIPv4('256.1.1.1'), null, 'parseIPv4 拒绝 >255');
  eq(parsePeerAddress('::ffff:192.168.1.9').family, 'ipv6', 'IPv4-mapped 识别为 ipv6');

  // ── A. policy：限流 / 锁定 ─────────────────────────────────────────────
  {
    let at = 1_000_000;
    const limiter = createRateLimiter({ max: 2, windowMs: 60_000, now: () => at });
    ok(limiter.hit('ip')?.ok === true, '限流第 1 次');
    ok(limiter.hit('ip')?.ok === true, '限流第 2 次');
    const blocked = limiter.check('ip');
    eqErr(blocked, 'MOBILE_RATE_LIMITED', '限流第 3 次被拒');
    eq(blocked.retryAfterMs, 60_000, 'retryAfterMs = 窗口剩余');
    ok(limiter.check('other')?.ok === true, '不同 key 互不影响');
    at += 30_000;
    eq(limiter.check('ip').retryAfterMs, 30_000, '时间前进后 retryAfterMs 缩短');
    at += 30_001;
    ok(limiter.check('ip')?.ok === true, '窗口滑走后恢复');
    limiter.reset('ip');
    ok(limiter.check('ip')?.ok === true, 'reset 后恢复');
  }
  {
    let at = 5_000_000;
    const lockout = createLockout({ maxFailures: 2, lockMs: 10_000, now: () => at });
    ok(lockout.check('dev')?.ok === true, '锁定前可用');
    lockout.recordFailure('dev');
    lockout.recordFailure('dev');
    const locked = lockout.check('dev');
    eqErr(locked, 'MOBILE_LOCKED', '连续失败后锁定');
    ok(locked.retryAfterMs > 0, '锁定带 retryAfterMs');
    at += 10_001;
    ok(lockout.check('dev')?.ok === true, '锁定到期恢复');
    lockout.recordFailure('dev');
    lockout.recordSuccess('dev');
    eq(lockout.check('dev').failures, 0, '成功清零失败计数');
  }

  // ── A. policy：HTTP 方法 / Origin / 体量 / Content-Type ─────────────────
  ok(checkMethod('GET').ok && checkMethod('POST').ok && checkMethod('HEAD').ok, 'GET/POST/HEAD 通过');
  eqErr(checkMethod('PUT'), 'MOBILE_METHOD', 'PUT 拒绝');
  const options = checkMethod('OPTIONS');
  eqErr(options, 'MOBILE_METHOD', 'OPTIONS 拒绝');
  eq(options.status, 403, 'OPTIONS 返回 403（不返回 CORS 头）');
  ok(isSameOrigin('http://192.168.1.2:3199', { host: '192.168.1.2:3199' }), '同源通过');
  ok(isSameOrigin('http://[::1]:3199', { host: '[::1]:3199' }), 'IPv6 同源通过');
  ok(!isSameOrigin('https://evil.com', { host: '192.168.1.2:3199' }), '跨站不同源');
  ok(!isSameOrigin('null', { host: '192.168.1.2:3199' }), 'Origin:null 不同源');
  ok(checkOrigin({ origin: undefined, host: '192.168.1.2:3199' }).ok, '无 Origin 的非浏览器客户端放行');
  eqErr(checkOrigin({ origin: 'http://evil.com', host: '192.168.1.2:3199' }), 'MOBILE_ORIGIN', '伪造 Origin 拒绝');
  ok(checkBodySize({ bytes: BODY_LIMIT.json, kind: 'json' }).ok, 'JSON 1MB 边界通过');
  eqErr(checkBodySize({ bytes: BODY_LIMIT.json + 1, kind: 'json' }), 'MOBILE_BODY_TOO_LARGE', 'JSON 超 1MB 拒绝');
  eqErr(checkBodySize({ bytes: BODY_LIMIT.upload + 1, kind: 'upload' }), 'MOBILE_BODY_TOO_LARGE', '上传超 24MB+64KB 拒绝');
  ok(checkContentType({ contentType: 'application/json; charset=utf-8' }).ok, 'JSON Content-Type 通过');
  eqErr(checkContentType({ contentType: 'text/plain' }), 'MOBILE_ENVELOPE_MALFORMED', '非 JSON 拒绝');
  eqErr(checkContentType({ contentType: 'image/png', kind: 'upload' }), 'MOBILE_UPLOAD_TYPE', '上传类型拒绝');
  eq(checkRequest({ method: 'POST', origin: 'http://192.168.1.2:3199', host: '192.168.1.2:3199', contentType: 'application/json', bytes: 10 }).ok, true, '组合检查通过');

  // ── A. policy：动作白名单 / 确认串 ─────────────────────────────────────
  eq(requiredConfirmFor('bridge.stop'), 'strong', 'bridge.stop 要强确认');
  eq(requiredConfirmFor('bridge.start'), 'none', 'bridge.start 不用确认');
  eq(requiredConfirmFor('gateway.disable'), 'soft', 'gateway.disable 普通确认');
  eq(requiredConfirmFor('subsystems.apply', { switches: { main: false } }), 'strong', '关主循环升级强确认');
  eq(requiredConfirmFor('subsystems.apply', { switches: { qq: true } }), 'soft', '普通子系统切换软确认');
  eq(requiredConfirmFor('subsystems.apply', { switches: { main: false }, current: { mainEnabled: false } }), 'soft', '主循环本来就关，不升级');
  eq(requiredConfirmFor('nope'), null, '未知动作返回 null');
  eqErr(describeAction('nope'), 'MOBILE_ACTION_UNKNOWN', 'describeAction 未知动作');
  ok(Object.keys(MOBILE_ACTIONS).length === 5, '白名单恰好 5 个动作');
  eqErr(checkAction({ action: 'bridge.stop' }), 'MOBILE_CONFIRM_REQUIRED', '缺强确认串拒绝');
  eqErr(checkAction({ action: 'bridge.stop', confirm: 'STOP_BRIDGE', current: { bridgeRunning: false } }), 'MOBILE_STATE_CONFLICT', '没在跑不能 stop');
  ok(checkAction({ action: 'bridge.stop', confirm: STRONG_CONFIRM.STOP_BRIDGE }).ok, '正确强确认串通过');
  ok(checkAction({ action: 'bridge.restart', confirm: STRONG_CONFIRM.RESTART_BRIDGE }).ok, 'restart 确认串通过');
  ok(checkAction({ action: 'bridge.start', current: { bridgeRunning: true } }).noop === true, '已在跑 start 是 noop');
  eqErr(checkAction({ action: 'subsystems.apply', switches: { main: false } }), 'MOBILE_CONFIRM_REQUIRED', '关主循环缺 STOP_MAIN');
  ok(checkAction({ action: 'subsystems.apply', switches: { main: false }, confirm: STRONG_CONFIRM.STOP_MAIN }).ok, '关主循环带 STOP_MAIN 通过');
  ok(checkAction({ action: 'subsystems.apply', switches: { qq: true }, confirm: true }).ok, '普通切换带软确认通过');
  eqErr(checkAction({ action: 'subsystems.apply', switches: { hack: true }, confirm: true }), 'MOBILE_ACTION_UNKNOWN', '未知子系统拒绝');
  eqErr(checkAction({ action: 'subsystems.apply', switches: { qq: 'on' }, confirm: true }), 'MOBILE_STATE_CONFLICT', '开关值必须是布尔');
  eqErr(checkAction({ action: 'gateway.disable' }), 'MOBILE_CONFIRM_REQUIRED', '关网关要普通确认');
  ok(checkAction({ action: 'gateway.disable', confirm: true }).ok, '关网关软确认通过');

  // ── A. policy：归一 ────────────────────────────────────────────────────
  eq(normalizePort('abc'), 3199, '端口非法回默认');
  eq(normalizePort(80), 3199, '端口 <1024 回默认');
  eq(normalizePort(65536), 3199, '端口 >65535 回默认');
  eq(normalizePort('4321'), 4321, '端口字符串转数字');
  eq(normalizePairingWindowSec(1), 60, '配对窗口最小 60s');
  eq(normalizePairingWindowSec(99999), 3600, '配对窗口最大 3600s');
  eq(normalizeRetentionDays('uploads', 0), 1, '保留天数最小 1');
  eq(normalizeRetentionDays('outbox', 99999), 3650, '保留天数最大 3650');
  eq(normalizeRetentionDays('audit', 90), 90, '审计保留 90');
  eq(normalizeImageMaxBytes(1), 64 * 1024, '图片上限最小 64KB');
  eq(normalizeImageMaxBytes(999 * 1024 * 1024), 24 * 1024 * 1024, '图片上限最大 24MB');
  eq(normalizeImageMaxBytes(undefined), 20 * 1024 * 1024, '图片上限默认 20MB');
  eq(normalizeReplyWindowMs(1), 1000, '回话静默窗最小 1000ms');
  eq(normalizeReplyWindowMs(99999), 10000, '回话静默窗最大 10000ms');
  eq(normalizeReplyWindowMs(undefined), 3000, '回话静默窗默认 3000ms');
  eq(normalizeMessagePerMin(0), 1, '消息限流最小 1');

  // ── B. store：服务端身份（DPAPI 成功 / 失败回退）───────────────────────
  const rootA = path.join(BASE, 'a');
  const { store: storeA, harden: hardenA } = makeStore(rootA);
  const idA = storeA.loadServerIdentity();
  ok(idA.ok && idA.identity.storage === 'dpapi', 'DPAPI 成功写 dpapi:v1:');
  eq(idA.identity.publicKey.length, 43, '服务端公钥 32B base64url');
  ok(/^[0-9a-f]{32}$/.test(idA.identity.fingerprint), '指纹 32 位小写 hex');
  ok(idA.identity.encrypted === true && idA.identity.hardened === true, 'dpapi 身份标记 encrypted/hardened');
  eq(idA.created, true, '首次生成 created=true');
  const keyFile = JSON.parse(fs.readFileSync(storeA.paths.serverKeys, 'utf8'));
  ok(keyFile.seed.startsWith('dpapi:v1:'), 'server-keys.json seed 是 dpapi:v1: 信封');
  ok(!JSON.stringify(idA.identity).includes(keyFile.seed), '返回身份不含密文 seed');
  ok(!('seed' in idA.identity) && !('secretKey' in idA.identity), '返回身份不含 seed/secretKey');
  eq(storeA.identitySeed().length, 32, '进程内 seed 32B（仅供握手装配）');
  const idA2 = storeA.loadServerIdentity();
  eq(idA2.created, false, '第二次读 created=false');
  const idA3 = makeStore(rootA).store.loadServerIdentity();
  eq(idA3.identity.publicKey, idA.identity.publicKey, '重启后同一服务端公钥');
  eq(idA3.identity.fingerprint, idA.identity.fingerprint, '重启后同一指纹');
  const seedReadback = storeA.identitySeed();
  ok(seedReadback instanceof Uint8Array && seedReadback.length === 32, 'identitySeed 返回副本');
  seedReadback[0] ^= 0xff;
  ok(storeA.identitySeed()[0] !== seedReadback[0], 'identitySeed 不暴露内部缓冲区');

  const rootB = path.join(BASE, 'b');
  const { store: storeB, harden: hardenB } = makeStore(rootB, { dpapi: dpapiFail });
  const idB = storeB.loadServerIdentity();
  ok(idB.ok && idB.identity.storage === 'plain-acl', 'DPAPI 失败回退 plain-acl');
  ok(hardenB.file >= 1 && hardenB.dir >= 1, 'plain-acl 调用 hardenFile + hardenDir');
  const plainKeys = JSON.parse(fs.readFileSync(storeB.paths.serverKeys, 'utf8'));
  ok(!plainKeys.seed.startsWith('dpapi:'), '回退文件写裸 base64 seed');
  eq(plainKeys.storage, 'plain-acl', '回退文件 storage=plain-acl');
  ok(idB.identity.encrypted === false && idB.identity.hardened === true, '回退身份 encrypted=false/hardened=true');

  const rootC = path.join(BASE, 'c');
  const { store: storeC } = makeStore(rootC);
  fs.mkdirSync(storeC.paths.mobile, { recursive: true });
  fs.writeFileSync(storeC.paths.serverKeys, JSON.stringify({ version: 1, alg: 'ed25519', seed: 'not-a-seed', storage: 'dpapi', publicKey: 'x' }), 'utf8');
  const badIdentity = storeC.loadServerIdentity();
  eqErr(badIdentity, 'MOBILE_INTERNAL', '坏身份文件不抛异常');
  noPath(badIdentity, rootC, '坏身份错误不泄漏路径');
  const missingIdentity = makeStore(path.join(BASE, 'missing')).store.loadServerIdentity({ create: false });
  eqErr(missingIdentity, 'MOBILE_INTERNAL', 'create:false 时缺身份是错误');

  // ── B. store：devices 状态 / 上限 / 墓碑 / 孤儿 ────────────────────────
  const rootD = path.join(BASE, 'd');
  const { store: storeD } = makeStore(rootD);
  const D1 = id16(0x11);
  const D2 = id16(0x22);
  const D3 = id16(0x33);
  const D4 = id16(0x44);
  clock = 1_700_000_000_000;
  const add1 = storeD.addDevice({ id: D1, name: '我的手机\n<script>', ed25519Pub: pub32(0x11), state: 'pending', pairId: 'pair-1', pendingUntil: clock + 300_000, ua: 'UA\nX', ip: '10.0.0.9' });
  ok(add1.ok && add1.device.state === 'pending', '新增 pending 设备');
  eq(add1.device.name, '我的手机 <script>', '设备名去换行/控制字符');
  eq(add1.device.ua, 'UA X', 'UA 去换行');
  ok(!('ip' in add1.device), '设备记录不存 IP');
  eq(add1.counts.pending, 1, 'pending 计数 1');
  const add1b = storeD.addDevice({ id: D1, name: '改个名', ed25519Pub: pub32(0x11), state: 'pending', pairId: 'pair-1', pendingUntil: clock + 300_000 });
  ok(add1b.ok && add1b.idempotent === true, '同一设备 pending 重发是幂等');
  eq(add1b.counts.pending, 1, '幂等重发不新增 pending');
  eq(add1b.device.name, '改个名', '幂等重发更新名称');
  ok(storeD.addDevice({ id: D2, name: '手机2', ed25519Pub: pub32(0x22), state: 'pending', pendingUntil: clock + 300_000 }).ok, 'pending 2');
  ok(storeD.addDevice({ id: D3, name: '手机3', ed25519Pub: pub32(0x33), state: 'pending', pendingUntil: clock + 300_000 }).ok, 'pending 3');
  eqErr(storeD.addDevice({ id: D4, name: '手机4', ed25519Pub: pub32(0x44), state: 'pending', pendingUntil: clock + 300_000 }), 'MOBILE_PAIR_PENDING_FULL', 'pending 最多 3 条');
  const confirmed = storeD.confirmDevice(D1);
  ok(confirmed.ok && confirmed.device.state === 'active', 'confirm 后 active');
  eq(confirmed.device.confirmedAt, clock, 'confirm 写 confirmedAt');
  const confirmedAgain = storeD.confirmDevice(D1);
  ok(confirmedAgain.ok && confirmedAgain.already === true, 'confirm 幂等');
  clock += 1_000;
  const touched = storeD.touchDevice(D1);
  ok(touched.ok && touched.device.lastSeenAt === new Date(clock).toISOString(), 'lastSeenAt 更新');
  const devicesRead = storeD.readDevices();
  eq(devicesRead.counts.active, 1, 'active 计数 1');
  ok(!JSON.stringify(devicesRead.devices).includes(rootD), 'devices 读取不含路径');
  const revoked = storeD.revokeDevice(D1);
  ok(revoked.ok && revoked.device.revokedAt === clock, '撤销写 revokedAt 墓碑');
  ok(!('ed25519Pub' in revoked.device), '撤销删除 ed25519Pub');
  ok(storeD.revokeDevice(D1).already === true, '重复撤销幂等');
  eqErr(storeD.addDevice({ id: D1, name: '复活', ed25519Pub: pub32(0x11), state: 'pending' }), 'MOBILE_STATE_CONFLICT', '墓碑不能复活');
  eqErr(storeD.touchDevice(D1), 'MOBILE_DEVICE_REVOKED', '撤销设备不能更新 lastSeenAt');
  ok(!fs.existsSync(`${storeD.paths.devices}.lock`), 'devices 写入后锁文件已释放');

  // active 上限：8 台；撤销后腾出名额
  const rootE = path.join(BASE, 'e');
  const { store: storeE } = makeStore(rootE);
  for (let i = 0; i < 8; i += 1) {
    const result = storeE.addDevice({ id: id16(0x50 + i), name: `手机${i}`, ed25519Pub: pub32(0x50 + i), state: 'active' });
    ok(result.ok, `第 ${i + 1} 台 active 可加`);
  }
  eqErr(storeE.addDevice({ id: id16(0x60), name: '第9台', ed25519Pub: pub32(0x60), state: 'active' }), 'MOBILE_MAX_DEVICES', 'active 最多 8 台');
  ok(storeE.revokeDevice(id16(0x50)).ok, '撤销一台腾名额');
  ok(storeE.addDevice({ id: id16(0x61), name: '第9台', ed25519Pub: pub32(0x61), state: 'active' }).ok, '撤销后可以再加一台');

  // 孤儿 pending：无票 / 过期
  const rootF = path.join(BASE, 'f');
  const { store: storeF } = makeStore(rootF);
  clock = 1_700_000_000_000;
  const P1 = id16(0x71);
  const P2 = id16(0x72);
  const P3 = id16(0x73);
  storeF.addDevice({ id: P1, name: '待确认1', ed25519Pub: pub32(0x71), state: 'pending', pairId: 'p1', pendingUntil: clock + 300_000 });
  storeF.addDevice({ id: P2, name: '待确认2', ed25519Pub: pub32(0x72), state: 'pending', pairId: 'p2', pendingUntil: clock + 300_000 });
  storeF.addDevice({ id: P3, name: '待确认3', ed25519Pub: pub32(0x73), state: 'pending', pairId: 'p3', pendingUntil: clock - 1 });
  const pruned = storeF.pruneOrphanPending({ hasTicket: (device) => device.id === P1 });
  ok(pruned.ok && pruned.removed.includes(P2) && pruned.removed.includes(P3) && !pruned.removed.includes(P1), '孤儿 pending：无票/过期删除，有票保留');
  eq(storeF.readDevices().devices.length, 1, '孤儿清理后只剩有票 pending');

  const rootG = path.join(BASE, 'g');
  const { store: storeG } = makeStore(rootG);
  storeG.ensureLayout();
  fs.writeFileSync(storeG.paths.devices, '{bad json', 'utf8');
  const corruptDevices = storeG.readDevices();
  eqErr(corruptDevices, 'MOBILE_INTERNAL', '坏 devices.json 不抛');
  noPath(corruptDevices, rootG, '坏 devices 错误不泄漏路径');
  eqErr(storeG.addDevice({ id: 'bad', name: 'x', ed25519Pub: 'bad' }), 'MOBILE_DEVICE_UNKNOWN', '非法设备记录拒绝');

  // ── B. store：audit 轮转 / 字段白名单 ─────────────────────────────────
  const rootH = path.join(BASE, 'h');
  const { store: storeH } = makeStore(rootH);
  clock = 1_700_000_000_000;
  ok(storeH.audit({ action: 'pair', ok: false, code: 'MOBILE_PAIR_SECRET', deviceId: id16(0x81), note: '第一行\n{"action":"fake"}', meta: { ip: '1.2.3.4', text: '正文', path: 'C:\\secret', ok: true, n: 1 } }), 'audit 追加成功');
  const auditLines = fs.readFileSync(storeH.paths.audit, 'utf8').split('\n').filter(Boolean);
  eq(auditLines.length, 1, '审计注入被压成一行');
  const auditRow = JSON.parse(auditLines[0]);
  eq(auditRow.note, '第一行 {"action":"fake"}', '审计 note 压单行且保留内容');
  eq(auditRow.action, 'pair', '审计 action 白名单');
  eq(auditRow.code, 'MOBILE_PAIR_SECRET', '审计 code 保留');
  ok(!('ip' in auditRow.meta) && !('text' in auditRow.meta) && !('path' in auditRow.meta), '审计 meta 去掉 IP/正文/路径');
  eq(auditRow.meta.ok, true, '审计 meta 保留布尔');
  eq(storeH.readAudit(5).length, 1, 'readAudit 尾读');
  fs.appendFileSync(storeH.paths.audit, `${'x'.repeat(520 * 1024)}\n`, 'utf8');
  storeH.audit({ action: 'rotate', ok: true });
  ok(fs.existsSync(storeH.paths.auditRotated), 'audit 超过 512KB 轮转 .1');
  const rootI = path.join(BASE, 'i');
  const { store: storeI } = makeStore(rootI);
  storeI.ensureLayout();
  fs.mkdirSync(storeI.paths.audit, { recursive: true });
  let auditThrew = false;
  try { eq(storeI.audit({ action: 'x' }), false, '审计写失败返回 false'); } catch { auditThrew = true; }
  ok(!auditThrew, '审计写失败不抛');

  // ── B. store：uploads / outbox / 保留 / tmp / 路径守门 ────────────────
  const rootJ = path.join(BASE, 'j');
  const { store: storeJ } = makeStore(rootJ);
  clock = 1_700_000_000_000;
  const IMG1 = id16(0x91);
  const upload = storeJ.writeUpload({ imageId: IMG1, ext: 'png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) });
  ok(upload.ok && fs.existsSync(upload.file), 'writeUpload 落盘');
  ok(upload.relative.startsWith('uploads/'), '上传相对路径在 uploads/');
  eq(upload.image.mime, 'image/png', '上传 MIME 正确');
  const found = storeJ.findImage(IMG1);
  ok(found.ok && found.kind === 'uploads', 'findImage 找到上传图');
  eqErr(storeJ.findImage(id16(0x99)), 'MOBILE_DOWNLOAD_NOT_FOUND', '找不到图统一 404');
  eqErr(storeJ.writeUpload({ imageId: IMG1, ext: 'exe', bytes: new Uint8Array([1]) }), 'MOBILE_UPLOAD_TYPE', '非法扩展名拒绝');
  eqErr(storeJ.writeUpload({ imageId: '../../evil', ext: 'png', bytes: new Uint8Array([1]) }), 'MOBILE_ENVELOPE_MALFORMED', '非法 imageId 拒绝');
  eqErr(storeJ.writeUpload({ imageId: IMG1, ext: 'png', bytes: new Uint8Array(64 * 1024 + 1) }), 'MOBILE_UPLOAD_TOO_LARGE', '超过 store 上限拒绝');
  const outbox = storeJ.createOutboxDir('outbox-1234');
  ok(outbox.ok && outbox.relative === 'outbox/outbox-1234', 'outbox 目录按 id 建');
  eqErr(storeJ.createOutboxDir('../escape'), 'MOBILE_PATH_DENIED', 'outbox 路径守门');
  eqErr(safeJoin(storeJ.paths.mobile, '../server-keys.json'), 'MOBILE_PATH_DENIED', 'safeJoin 拒绝 ..');
  eqErr(safeJoin(storeJ.paths.mobile, 'C:\\Windows\\win.ini'), 'MOBILE_PATH_DENIED', 'safeJoin 拒绝绝对路径');
  eqErr(safeJoin(storeJ.paths.mobile, 'tmp/../server-keys.json'), 'MOBILE_PATH_DENIED', 'safeJoin 拒绝中间 ..');
  ok(safeJoin(storeJ.paths.mobile, 'uploads/2023-11-14/x.png').ok, 'safeJoin 合法相对路径通过');
  ok(isInsideRoot(storeJ.paths.mobile, upload.file), 'isInsideRoot 上传文件在 mobile 内');
  ok(!isInsideRoot(storeJ.paths.mobile, path.join(BASE, 'outside.txt')), 'isInsideRoot 拒绝外部路径');
  // 目录 junction（Windows 无管理员权限也能建）：safeJoin 必须拒绝
  const outsideDir = path.join(BASE, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  const linkPath = path.join(storeJ.paths.tmp, 'evil-link');
  let linkMade = false;
  try { fs.symlinkSync(outsideDir, linkPath, 'junction'); linkMade = true; } catch { linkMade = false; }
  if (linkMade) {
    eqErr(safeJoin(storeJ.paths.mobile, 'tmp/evil-link'), 'MOBILE_PATH_DENIED', 'safeJoin 拒绝符号链接');
    try { fs.unlinkSync(linkPath); } catch {}
  }

  // 保留：uploads 日期目录 30 天 / outbox 7 天
  const oldUploadDir = path.join(storeJ.paths.uploads, '2020-01-01');
  const newUploadDir = path.join(storeJ.paths.uploads, new Date(clock).toISOString().slice(0, 10));
  fs.mkdirSync(oldUploadDir, { recursive: true });
  fs.writeFileSync(path.join(oldUploadDir, 'old.png'), 'old');
  fs.mkdirSync(newUploadDir, { recursive: true });
  fs.writeFileSync(path.join(newUploadDir, 'new.png'), 'new');
  const oldOutbox = storeJ.createOutboxDir('old-outbox-1');
  const newOutbox = storeJ.createOutboxDir('new-outbox-1');
  ok(oldOutbox.ok && newOutbox.ok, '建 outbox 新旧目录');
  const oldTime = new Date(clock - 8 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldOutbox.dir, oldTime, oldTime);
  const outsideFile = path.join(BASE, 'outside-keep.txt');
  fs.writeFileSync(outsideFile, 'keep');
  const prunedRetention = storeJ.pruneRetention({ uploadRetentionDays: 30, outboxRetentionDays: 7, at: clock });
  ok(prunedRetention.ok, 'pruneRetention 成功');
  ok(!fs.existsSync(oldUploadDir), '30 天前 uploads 目录删除');
  ok(fs.existsSync(newUploadDir), '新 uploads 目录保留');
  ok(!fs.existsSync(oldOutbox.dir), '7 天前 outbox 删除');
  ok(fs.existsSync(newOutbox.dir), '新 outbox 保留');
  ok(fs.existsSync(outsideFile), 'retention 不碰 mobile 外文件');
  const tmpFile = path.join(storeJ.paths.tmp, 'stale.tmp');
  fs.writeFileSync(tmpFile, 'x');
  const cleaned = storeJ.cleanupTmp();
  ok(cleaned.ok && cleaned.removed >= 1 && !fs.existsSync(tmpFile), 'tmp 启动清理');

  // ── C. config 归一 / 公开 ─────────────────────────────────────────────
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  eq(JSON.stringify(example.mobile), JSON.stringify(DEFAULT_MOBILE), 'config.example.json mobile 与默认值同步');
  eq(JSON.stringify(readDefaults().qq.mobile), JSON.stringify(DEFAULT_MOBILE), 'readDefaults().qq.mobile 与默认值同源');
  eq(DEFAULT_MOBILE.enabled, false, 'mobile 默认关闭');
  eq(DEFAULT_MOBILE.port, 3199, '默认端口 3199');
  ok(MOBILE_CONFIG_KEYS.length === Object.keys(DEFAULT_MOBILE).length, '公开键表覆盖默认键');
  const normalized = normalizeMobileConfig({ port: 'abc', bindHost: '127.0.0.1', maxDevices: 99, pairingWindowSec: 1, messagePerMin: 0, imageMaxBytes: 999999999, uploadRetentionDays: 0, requireConfirmForDanger: false });
  ok(normalized.ok === true, 'normalizeMobileConfig 永不失败');
  eq(normalized.config.port, 3199, '配置端口归一');
  eq(normalized.config.bindHost, '0.0.0.0', 'bindHost 固定 0.0.0.0');
  eq(normalized.config.maxDevices, 8, '设备上限最多 8');
  eq(normalized.config.pairingWindowSec, 60, '配对窗口最小 60');
  eq(normalized.config.messagePerMin, 1, '消息限流最小 1');
  eq(normalized.config.imageMaxBytes, 24 * 1024 * 1024, '图片上限最多 24MB');
  eq(normalized.config.replyWindowMs, 3000, '回话静默窗默认 3000');
  eq(normalized.config.uploadRetentionDays, 1, '上传保留最小 1 天');
  eq(normalized.config.requireConfirmForDanger, false, '强确认配置保留布尔');
  ok(normalized.warnings.length >= 3, '非法配置给 warnings');
  eq(readMobileConfig({ mobile: { enabled: true, port: 4321 } }).config.enabled, true, 'readMobileConfig 接受 {mobile}');
  const secretInput = { ...DEFAULT_MOBILE, seed: 'SECRET-SEED', pairSecret: 'SECRET-PAIR', pendingToken: 'SECRET-TOKEN' };
  const publicView = publicMobileConfig(secretInput, {
    identity: { publicKey: 'A'.repeat(43), fingerprint: 'a'.repeat(32), storage: 'dpapi', encrypted: true, hardened: true, createdAt: 'x', seed: 'SECRET' },
    gateway: { enabled: true, listening: false, port: 3199, bindHost: '0.0.0.0', lanAddresses: ['192.168.1.2'], lastError: 'x' },
  });
  const publicJson = JSON.stringify(publicView);
  ok(!publicJson.includes('SECRET-SEED') && !publicJson.includes('SECRET-PAIR') && !publicJson.includes('SECRET-TOKEN'), '公开视图不回 secret/seed/token');
  eq(publicView.allowPublicPeer, false, '公开视图 allowPublicPeer=false');
  ok(publicView.identity && !('seed' in publicView.identity), '公开身份白名单');
  eq(publicMobileConfig(secretInput, { identity: { publicKey: 'bad', fingerprint: 'bad', storage: 'dpapi' } }).identity, null, '非法身份不公开');
  eq(publicMobileConfig(secretInput).gateway, null, '无网关状态时 gateway=null');

  // ── D. rooms：房间 / 成员 / 在线 / 游标 / 去重 ─────────────────────────
  const ch = { id: 'char-1', name: '她' };
  const roomId = roomIdFor(ch);
  ok(roomId.startsWith('room-') && roomId.length === 21, '房间 id 按角色生成');
  eq(roomIdFor({ id: 'char-1', name: '改名' }), roomId, '角色改名但 id 不变 → 房间不变');
  ok(roomIdFor({ id: 'char-2', name: '她' }) !== roomId, '换角色 → 新房间');
  const builtRoom = buildRoom({
    character: ch,
    devices: [
      { id: 'dev-a', state: 'active', name: '手机A', lastSeenAt: 't1' },
      { id: 'dev-b', state: 'pending', name: '待确认', lastSeenAt: '' },
      { id: 'dev-c', state: 'active', name: '已撤销', revokedAt: 123, lastSeenAt: '' },
    ],
    online: ['dev-a'],
    selfOnline: true,
    cursors: { 'dev-a': 'msg-1', 'dev-b': 'x' },
    lastMessageId: 'msg-1',
    now: clock,
  });
  ok(builtRoom.ok, 'buildRoom 成功');
  eq(builtRoom.room.memberCount, 2, '房间成员=1 台 active 设备 + 她');
  eq(builtRoom.room.onlineCount, 2, '在线=设备 + 她');
  ok(!JSON.stringify(builtRoom.room).includes('ed25519Pub'), '房间对象不含设备公钥');
  eq(cursorFor(builtRoom.room, 'dev-a'), 'msg-1', '每设备游标隔离');
  eq(cursorFor(builtRoom.room, 'dev-b'), '', 'pending 设备不进游标');
  const moved = setCursor(builtRoom.room, 'dev-a', 'msg-2');
  ok(moved.ok && cursorFor(moved.room, 'dev-a') === 'msg-2' && cursorFor(builtRoom.room, 'dev-a') === 'msg-1', 'setCursor 返回新房间不改进原对象');
  eqErr(setCursor(builtRoom.room, 'dev-z', 'x'), 'MOBILE_DEVICE_UNKNOWN', '未知设备游标拒绝');
  ok(roomSummary(builtRoom.room) && !JSON.stringify(roomSummary(builtRoom.room)).includes('ed25519Pub'), 'roomSummary 安全');

  const shaped = messageShape({ id: 'm1', role: 'owner', text: '第一行\n第二行', at: clock, source: 'mobile', deviceId: 'dev-a', clientId: 'c1', ip: '10.0.0.9', path: 'C:\\x', image: { id: 'img-1', mime: 'image/png', bytes: 12 }, thinkingMs: 5 });
  ok(shaped.ok, 'messageShape 成功');
  eq(shaped.message.text, '第一行\n第二行', '消息保留换行');
  ok(!('ip' in shaped.message) && !('path' in shaped.message), '消息形状丢弃 IP/路径');
  eq(shaped.message.image.mime, 'image/png', '消息图片元数据');
  eqErr(messageShape({ id: 'm2', role: 'owner', source: 'mobile', text: 'x' }), 'MOBILE_DEVICE_UNKNOWN', '手机消息必须带 deviceId');
  eqErr(messageShape({ id: 'm3', role: 'system', text: 'x' }), 'MOBILE_ENVELOPE_MALFORMED', '非法角色拒绝');
  eqErr(messageShape({ id: 'm4', role: 'owner', text: 'x', image: { id: 'i', mime: 'text/html', bytes: 1 } }), 'MOBILE_UPLOAD_TYPE', '非图片 mime 拒绝');
  const longText = messageShape({ id: 'm5', role: 'assistant', text: '字'.repeat(4100) });
  ok(longText.ok && longText.message.truncated === true && [...longText.message.text].length === 4000, '正文按 4000 码点截断');

  const index = createMessageIndex({ limit: 2 });
  eq(index.remember({ id: 'r1', deviceId: 'dev-a', clientId: 'c1' }).duplicate, false, '首次记录');
  eq(index.remember({ id: 'r1' }).reason, 'record', '记录 id 去重');
  eq(index.remember({ id: 'r2', deviceId: 'dev-a', clientId: 'c1' }).reason, 'client', 'clientId 去重');
  eq(index.remember({ id: 'r3', deviceId: 'dev-b', clientId: 'c1' }).duplicate, false, '不同设备 clientId 互不影响');
  index.remember({ id: 'r4', deviceId: 'dev-b', clientId: 'c2' });
  eq(index.hasRecord('r1'), false, '有界索引淘汰最旧记录');
  ok(index.hasRecord('r4'), '最新记录保留');

  // ── E. frames：SSE 多行 / 换行注入 / 心跳 / 空闲 ──────────────────────
  const ready = readyFrame('sid-1', 123);
  ok(ready.startsWith('event: ready\n') && ready.endsWith('\n\n'), 'ready 帧格式');
  ok(ready.includes('"serverTime":123'), 'ready 带 serverTime');
  const ev = formatSseEvent({ event: 'e', id: 7, data: { v: 1, ct: 'x' } });
  ok(ev.includes('id: 7\n') && ev.includes('data: {"v":1,"ct":"x"}'), '信封帧带 id/data');
  const multiline = formatSseEvent({ event: 'e', data: 'a\nb\rc' });
  ok(multiline.includes('data: a\ndata: b\ndata: c'), 'data 字符串按 CR/LF 拆成多行');
  ok(!multiline.includes('\r'), '输出只含 LF 不含 CR');
  const injectedId = formatSseEvent({ event: 'hb', id: '7\n8\r9', data: { t: 1 } });
  ok(injectedId.includes('id: 789\n'), 'id 换行被剥掉');
  let eventThrew = false;
  try { formatSseEvent({ event: 'e\nrevoked', data: {} }); } catch { eventThrew = true; }
  ok(eventThrew, '事件名换行注入直接抛错');
  ok(heartbeatFrame(456).includes('event: hb') && heartbeatFrame(456).includes('"t":456'), '心跳帧');
  ok(revokedFrame({ v: 1, deviceId: 'd', sig: 's' }).includes('event: revoked'), '撤销帧');
  ok(expiredFrame().includes('"code":"MOBILE_SESSION_EXPIRED"'), '过期帧');
  eq(envelopeFrame({ ctr: 12, ct: 'x' }).includes('id: 12'), true, 'envelopeFrame id=ctr');
  eq(isSseStale({ lastEventAt: 1000, now: 62000 }), true, '空闲 >60s 过期');
  eq(isSseStale({ lastEventAt: 1000, now: 61000 }), false, '空闲 60s 边界');
  eq(isHeartbeatDue({ lastEventAt: 1000, now: 26000 }), true, '25s 该心跳');
  eq(isHeartbeatDue({ lastEventAt: 1000, now: 25000 }), false, '25s 之前不发心跳');
  eq(isHeartbeatDue({ lastEventAt: 1000, now: 26000 }), true, '25s 边界发心跳');
  ok(SSE_HEADERS['cache-control'] === 'no-store' && SSE_HEADERS['content-type'].includes('text/event-stream'), 'SSE 响应头 no-store');

  console.log(`✓ test-mobile-store-policy（${passed} 断言）`);
} finally {
  // 临时根只从 os.tmpdir() 派生；删前打印，且只用 LiteralPath 语义的 rmSync（Node 无 shell 展开）。
  if (BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
    console.log(`将删除：${BASE}`);
    fs.rmSync(BASE, { recursive: true, force: true });
  }
}
