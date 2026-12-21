/**
 * @file src/mobile/store.js
 * @role P56-R3 手机网关存储层（**Node-only**）：`<数据根>/mobile/` 布局、服务端身份
 *       （DPAPI/plain-acl 回退）、devices.json、audit.jsonl、uploads/outbox/tmp 保留与路径守门。
 * @exports createMobileStore, sanitizeAuditEvent, isInsideRoot, safeJoin, AUDIT_MAX_BYTES,
 *          MAX_ACTIVE_DEVICES, MAX_PENDING_DEVICES, RETENTION_DAYS
 * @depends node:fs, node:path, ../secret-codec.js, ../state-acl.mjs, ../config-lock.js,
 *          ../security-events.js, ./crypto.js, ./pairing.js, ./protocol.js
 * @note 这个文件**不能** import 到浏览器（/m/shared 只挂 crypto/protocol/pairing）。
 *       服务端身份 seed 只在进程内存里；任何返回/错误/日志都不带 seed、密文、完整路径。
 *       真实 ACL（icacls）只在插件装配时由这里调用；测试注入 mock，不依赖真实 DPAPI/ACL。
 * @ai 改这里前：① 设备记录绝不能新增 IP/UA 原文字段；② 撤销是墓碑（revokedAt + 删公钥），
 *     不要物理删除；③ 所有写盘都走 tmp → rename；④ 任何对外错误只给 code/error/hint，
 *     不把 fs 异常（含绝对路径）原样抛出去；⑤ 删除只允许 mobile/ 内、且拒绝符号链接。
 */

import fs from 'node:fs';
import path from 'node:path';
import { b64uDecode, b64uEncode, ed25519KeygenFromSeed, randomBytes } from './crypto.js';
import { deviceRecordShape, fingerprintOf, normalizeDeviceName } from './pairing.js';
import { errorOf } from './protocol.js';
import { decodeSecret, encodeSecret, isSecretEnvelope } from '../secret-codec.js';
import {
  hardenDir as realHardenDir,
  hardenFile as realHardenFile,
  isHardened as realIsHardened,
} from '../state-acl.mjs';
import { withConfigLock } from '../config-lock.js';
import { sanitizeEventMeta, sanitizeEventNote } from '../security-events.js';

export const AUDIT_MAX_BYTES = 512 * 1024;
export const MAX_ACTIVE_DEVICES = 8;
export const MAX_PENDING_DEVICES = 3;
export const RETENTION_DAYS = Object.freeze({ uploads: 30, outbox: 7, audit: 90 });

const DAY_MS = 24 * 60 * 60 * 1000;
const SERVER_KEYS_FILE = 'server-keys.json';
const DEVICES_FILE = 'devices.json';
const AUDIT_FILE = 'audit.jsonl';
const IMAGE_EXTS = Object.freeze(['jpg', 'png', 'webp', 'gif']);
/** P65-R8：手机发文件白名单（与网关/服务层同一份；txt/md 无魔数，靠服务层首字节校验）。 */
export const FILE_EXTS = Object.freeze([
  'pdf', 'txt', 'md', 'zip', 'docx', 'xlsx', 'pptx',
  'jpg', 'png', 'webp', 'gif', 'mp4', 'webm', 'mp3', 'wav', 'm4a',
]);
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MIME_BY_EXT = Object.freeze({
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
});
const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function fail(code, error, hint, extra = {}) {
  return { ...errorOf(code, { error, hint }), ...extra };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function nowMsOf(now) {
  const value = Number(typeof now === 'function' ? now() : now);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

function isoOf(ms) {
  return new Date(Number(ms) || Date.now()).toISOString();
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** `target` 是否在 `root` 内（含 root 本身；Windows 大小写不敏感）。 */
export function isInsideRoot(root, target) {
  const base = path.resolve(String(root ?? ''));
  const full = path.resolve(String(target ?? ''));
  if (!base || !full) return false;
  const left = process.platform === 'win32' ? base.toLowerCase() : base;
  const right = process.platform === 'win32' ? full.toLowerCase() : full;
  const relative = path.relative(left, right);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function denyPath() {
  return fail('MOBILE_PATH_DENIED', '路径不允许', '');
}

/**
 * 把相对路径安全拼到 root 下：拒绝绝对路径/盘符/UNC/`..`/尾随点或空格/符号链接，
 * 并校验最近存在祖先的 realpath 仍在 root 内。`target` 是绝对路径；调用方仍需自己
 * 决定是否允许 target === root（删除时不允许）。
 */
export function safeJoin(root, relative, { allowMissing = true } = {}) {
  const base = path.resolve(String(root ?? ''));
  const raw = String(relative ?? '').trim();
  if (!base || !raw || raw.includes('\u0000')) return denyPath();
  if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('\\\\')) return denyPath();
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return denyPath();
  for (const part of parts) {
    if (part === '.' || part === '..') return denyPath();
    if (/[. ]$/.test(part)) return denyPath();
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) return denyPath();
  }
  const target = path.resolve(base, ...parts);
  if (!isInsideRoot(base, target) || target === base) return denyPath();
  // 逐段检查已有组件；符号链接一律拒绝（Windows 上用 lstat，不做 realpath 猜测）。
  let current = base;
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); } catch {
      if (allowMissing) break;
      return denyPath();
    }
    if (stat.isSymbolicLink()) return denyPath();
  }
  // 最近存在祖先的 realpath 也必须落在 base 内（防 8.3/短名/挂载点绕过）。
  let probe = target;
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const realBase = fs.realpathSync(base);
    const realProbe = fs.realpathSync(probe);
    if (!isInsideRoot(realBase, realProbe)) return denyPath();
  } catch {
    // base 还不存在时允许（调用方会先 mkdir）；存在但 realpath 失败则保守放行给后续 IO。
  }
  return { ok: true, path: target };
}

function writeAtomic(file, text, { mode = 0o600, tmpDir = '' } = {}) {
  const dir = tmpDir || path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${b64uEncode(randomBytes(6))}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, mode); } catch {}
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function readJsonFile(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, exists: false, value: null };
    return fail('MOBILE_INTERNAL', `读取 ${label} 失败`, '稍后重试；如果一直失败请检查数据目录权限');
  }
  try {
    return { ok: true, exists: true, value: JSON.parse(text) };
  } catch {
    return fail('MOBILE_INTERNAL', `${label} 内容坏了`, '不要手工修改；需要时从备份恢复');
  }
}

// ── 审计清洗（字段白名单；不含正文/IP/路径）──────────────────────────────────

/**
 * 审计事件形状：`{at, action, ok, code, deviceId, note, meta}`。
 * action/code/deviceId 只留 ASCII 安全字符；note 压单行 ≤200；meta ≤8 键且值 ≤120。
 */
export function sanitizeAuditEvent(event, at = Date.now()) {
  const src = isPlainObject(event) ? event : {};
  const time = Number(src.at);
  const stamp = Number.isFinite(time) && time > 0 ? time : Number(at) || Date.now();
  const action = String(src.action ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40) || 'unknown';
  const deviceId = String(src.deviceId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  const code = String(src.code ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40);
  const meta = sanitizeEventMeta(src.meta);
  // 审计是证据不是正文仓库：IP/UA/正文/路径/令牌这类键即使调用方误传也丢掉。
  for (const key of Object.keys(meta)) {
    if (/^(?:ip|addr|address|ua|useragent|text|body|content|path|file|url|token|secret|pairsecret|pendingtoken)$/i.test(key)) {
      delete meta[key];
    }
  }
  return {
    at: isoOf(stamp),
    action,
    ok: src.ok === true,
    code,
    deviceId,
    note: sanitizeEventNote(src.note, 200),
    meta,
  };
}

/**
 * 创建手机存储。所有 IO 都在 mobileRoot 下；`root` = 数据根（`<数据根>/mobile/`）。
 * 测试注入 `dpapi:{protect,unprotect}`、`hardenFile/hardenDir/isHardened`、`now/random`。
 */
export function createMobileStore(options = {}) {
  const rootInput = options.root ?? options.dataRoot;
  if (!String(rootInput ?? '').trim()) throw new TypeError('createMobileStore 需要 root（数据根）');
  const dataRoot = path.resolve(String(rootInput));
  const mobileRoot = path.resolve(String(options.mobileRoot ?? path.join(dataRoot, 'mobile')));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const random = typeof options.random === 'function' ? options.random : undefined;
  const dpapi = isPlainObject(options.dpapi) ? options.dpapi : {};
  const hardenFile = typeof options.hardenFile === 'function' ? options.hardenFile : realHardenFile;
  const hardenDirFn = typeof options.hardenDir === 'function' ? options.hardenDir : realHardenDir;
  const isHardenedFn = typeof options.isHardened === 'function' ? options.isHardened : realIsHardened;
  const lock = typeof options.lock === 'function' ? options.lock : withConfigLock;
  const lockOptions = isPlainObject(options.lockOptions) ? options.lockOptions : {};
  const maxActive = clampInt(options.maxActiveDevices, MAX_ACTIVE_DEVICES, 1, 32);
  const maxPending = clampInt(options.maxPendingDevices, MAX_PENDING_DEVICES, 1, 3);
  // P57-R12：明文图片默认 20MB、硬顶 24MB（与 policy/store 归一同一口径）。
  const maxImageBytes = clampInt(options.maxImageBytes, 20 * 1024 * 1024, 64 * 1024, 24 * 1024 * 1024);

  const paths = Object.freeze({
    root: dataRoot,
    mobile: mobileRoot,
    serverKeys: path.join(mobileRoot, SERVER_KEYS_FILE),
    devices: path.join(mobileRoot, DEVICES_FILE),
    audit: path.join(mobileRoot, AUDIT_FILE),
    auditRotated: path.join(mobileRoot, `${AUDIT_FILE}.1`),
    uploads: path.join(mobileRoot, 'uploads'),
    outbox: path.join(mobileRoot, 'outbox'),
    tmp: path.join(mobileRoot, 'tmp'),
  });

  let identityPublicCache = null;
  let identitySeedCache = null;

  function ensureLayout() {
    try {
      for (const dir of [mobileRoot, paths.uploads, paths.outbox, paths.tmp]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      return { ok: true };
    } catch {
      return fail('MOBILE_INTERNAL', '无法建立手机数据目录', '检查数据目录权限后重试');
    }
  }

  function ensureDirInside(base, dir) {
    const checked = safeJoin(base, path.relative(base, dir), { allowMissing: true });
    if (!checked.ok) return checked;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return denyPath();
      return { ok: true, path: dir };
    } catch {
      return fail('MOBILE_INTERNAL', '无法建立目录', '稍后重试');
    }
  }

  function lockDevices(fn) {
    try {
      return lock(paths.devices, fn, lockOptions);
    } catch {
      return fail('MOBILE_INTERNAL', '设备列表忙，稍后重试', '等一秒再试');
    }
  }

  // ── 服务端身份 ──────────────────────────────────────────────────────────

  function cacheIdentity(seed, publicValue) {
    identitySeedCache = new Uint8Array(seed);
    identityPublicCache = publicValue;
  }

  function createIdentity() {
    const seed = randomBytes(32, random);
    const pair = ed25519KeygenFromSeed(seed);
    const publicKey = b64uEncode(pair.publicKey);
    const fingerprint = fingerprintOf(pair.publicKey);
    const createdAt = isoOf(nowMsOf(now));
    let seedText = b64uEncode(seed);
    let storage = 'plain-acl';
    let dpapiFailed = false;
    try {
      const encoded = dpapi.protect
        ? encodeSecret(b64uEncode(seed), { protect: dpapi.protect })
        : encodeSecret(b64uEncode(seed));
      if (typeof encoded === 'string' && isSecretEnvelope(encoded)) {
        seedText = encoded;
        storage = 'dpapi';
      } else {
        dpapiFailed = true;
      }
    } catch {
      dpapiFailed = true;
    }
    if (dpapiFailed) {
      seedText = b64uEncode(seed);
      storage = 'plain-acl';
    }
    const fileValue = {
      version: 1,
      alg: 'ed25519',
      seed: seedText,
      storage,
      publicKey,
      fingerprint,
      createdAt,
    };
    try {
      writeAtomic(paths.serverKeys, `${JSON.stringify(fileValue, null, 2)}\n`, { tmpDir: paths.tmp });
    } catch {
      return fail('MOBILE_INTERNAL', '保存服务端身份失败', '检查数据目录权限后重试');
    }
    let hardened = storage === 'dpapi';
    if (storage === 'plain-acl') {
      const fileResult = (() => { try { return hardenFile(paths.serverKeys); } catch { return { ok: false }; } })();
      const dirResult = (() => { try { return hardenDirFn(mobileRoot); } catch { return { ok: false }; } })();
      hardened = fileResult?.ok === true && dirResult?.ok === true;
    }
    const identity = {
      publicKey,
      fingerprint,
      storage,
      createdAt,
      hardened,
      encrypted: storage === 'dpapi',
      created: true,
    };
    cacheIdentity(seed, { ...identity, created: false });
    return { ok: true, identity: clone(identity), created: true };
  }

  function loadServerIdentity({ create = true } = {}) {
    if (identityPublicCache && identitySeedCache) {
      return { ok: true, identity: clone(identityPublicCache), created: false };
    }
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    const read = readJsonFile(paths.serverKeys, SERVER_KEYS_FILE);
    if (!read.ok) return read;
    if (!read.exists) {
      if (!create) {
        return fail('MOBILE_INTERNAL', '服务端身份还没生成', '在电脑端打开「系统 → 手机端」生成一次');
      }
      return createIdentity();
    }
    const value = read.value;
    if (!isPlainObject(value) || value.version !== 1 || value.alg !== 'ed25519') {
      return fail('MOBILE_INTERNAL', '服务端身份文件格式不对', '不要手工修改；需要时从备份恢复');
    }
    const seedText = typeof value.seed === 'string' ? value.seed : '';
    if (!seedText) return fail('MOBILE_INTERNAL', '服务端身份文件缺少种子', '需要时从备份恢复');
    let storage = value.storage === 'dpapi' ? 'dpapi' : 'plain-acl';
    let plain;
    if (isSecretEnvelope(seedText)) {
      try {
        plain = dpapi.unprotect
          ? decodeSecret(seedText, { unprotect: dpapi.unprotect, cache: false })
          : decodeSecret(seedText);
      } catch {
        return fail('MOBILE_INTERNAL', '服务端身份解不开', '确认是同一 Windows 用户；不要换用户/重装后再读');
      }
      storage = 'dpapi';
    } else {
      if (value.storage === 'dpapi') {
        return fail('MOBILE_INTERNAL', '服务端身份文件和加密标记不一致', '需要时从备份恢复');
      }
      plain = seedText;
      storage = 'plain-acl';
    }
    let seed;
    try {
      seed = b64uDecode(String(plain));
    } catch {
      return fail('MOBILE_INTERNAL', '服务端身份种子格式不对', '需要时从备份恢复');
    }
    if (seed.length !== 32) return fail('MOBILE_INTERNAL', '服务端身份种子长度不对', '需要时从备份恢复');
    let pair;
    try { pair = ed25519KeygenFromSeed(seed); } catch {
      return fail('MOBILE_INTERNAL', '服务端身份种子不可用', '需要时从备份恢复');
    }
    const publicKey = b64uEncode(pair.publicKey);
    if (value.publicKey && String(value.publicKey) !== publicKey) {
      return fail('MOBILE_INTERNAL', '服务端身份文件被改过', '需要时从备份恢复');
    }
    const fingerprint = fingerprintOf(pair.publicKey);
    if (value.fingerprint && String(value.fingerprint) !== fingerprint) {
      return fail('MOBILE_INTERNAL', '服务端身份指纹对不上', '需要时从备份恢复');
    }
    let hardened = storage === 'dpapi';
    if (!hardened) {
      try { hardened = isHardenedFn(mobileRoot) === true; } catch { hardened = false; }
    }
    const identity = {
      publicKey,
      fingerprint,
      storage,
      createdAt: String(value.createdAt ?? isoOf(nowMsOf(now))),
      hardened,
      encrypted: storage === 'dpapi',
      created: false,
    };
    cacheIdentity(seed, identity);
    return { ok: true, identity: clone(identity), created: false };
  }

  /** 仅供网关握手装配：返回 32B seed 的副本。不要写日志/响应/URL。 */
  function identitySeed() {
    if (!identitySeedCache) {
      const loaded = loadServerIdentity();
      if (!loaded.ok) {
        const error = new Error(loaded.error);
        error.code = loaded.code;
        throw error;
      }
    }
    return new Uint8Array(identitySeedCache);
  }

  // ── devices.json ────────────────────────────────────────────────────────

  function normalizeDevicesValue(value) {
    const list = Array.isArray(value) ? value : (isPlainObject(value) && Array.isArray(value.devices) ? value.devices : null);
    if (!list) return fail('MOBILE_INTERNAL', '设备文件格式不对', '不要手工修改；需要时从备份恢复');
    const out = [];
    const seen = new Set();
    for (const item of list) {
      const shaped = deviceRecordShape(item);
      if (!shaped.ok) return fail('MOBILE_INTERNAL', '设备记录损坏', '不要手工修改；需要时从备份恢复');
      if (seen.has(shaped.record.id)) continue;
      seen.add(shaped.record.id);
      out.push(shaped.record);
    }
    return { ok: true, devices: out };
  }

  function readDevicesUnlocked() {
    const read = readJsonFile(paths.devices, DEVICES_FILE);
    if (!read.ok) return read;
    if (!read.exists) return { ok: true, devices: [], exists: false };
    const normalized = normalizeDevicesValue(read.value);
    if (!normalized.ok) return normalized;
    return { ok: true, devices: normalized.devices, exists: true };
  }

  function writeDevicesUnlocked(devices) {
    try {
      writeAtomic(paths.devices, `${JSON.stringify({
        version: 1,
        updatedAt: isoOf(nowMsOf(now)),
        devices: Array.isArray(devices) ? devices : [],
      }, null, 2)}\n`, { tmpDir: paths.tmp });
      return { ok: true };
    } catch {
      return fail('MOBILE_INTERNAL', '保存设备列表失败', '稍后重试；如果一直失败请检查数据目录权限');
    }
  }

  function pruneExpiredPending(devices, at) {
    const removed = [];
    const kept = [];
    for (const device of devices) {
      const expired = device.state === 'pending'
        && !device.revokedAt
        && Number(device.pendingUntil) > 0
        && Number(device.pendingUntil) <= at;
      if (expired) removed.push(device.id);
      else kept.push(device);
    }
    return { devices: kept, removed };
  }

  function deviceCounts(devices) {
    const active = devices.filter((device) => device.state === 'active' && !device.revokedAt).length;
    const pending = devices.filter((device) => device.state === 'pending' && !device.revokedAt).length;
    return { active, pending };
  }

  function readDevices() {
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    const read = readDevicesUnlocked();
    if (!read.ok) return read;
    return { ok: true, devices: read.devices, counts: deviceCounts(read.devices) };
  }

  function saveDevices(devices) {
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    if (!Array.isArray(devices)) return fail('MOBILE_INTERNAL', '设备列表格式不对', '');
    const normalized = normalizeDevicesValue(devices);
    if (!normalized.ok) return normalized;
    return lockDevices(() => {
      const written = writeDevicesUnlocked(normalized.devices);
      if (!written.ok) return written;
      return { ok: true, devices: normalized.devices, counts: deviceCounts(normalized.devices) };
    });
  }

  function addDevice(input = {}, opts = {}) {
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    const at = nowMsOf(now);
    const shaped = deviceRecordShape({
      ...input,
      state: input?.state === 'active' ? 'active' : 'pending',
      revokedAt: 0,
      createdAt: input?.createdAt || isoOf(at),
    });
    if (!shaped.ok) return shaped;
    const limitActive = clampInt(opts.maxDevices ?? opts.maxActiveDevices, maxActive, 1, 32);
    const limitPending = clampInt(opts.maxPending ?? opts.maxPendingDevices, maxPending, 1, 3);
    return lockDevices(() => {
      const read = readDevicesUnlocked();
      if (!read.ok) return read;
      const pruned = pruneExpiredPending(read.devices, at);
      let devices = pruned.devices;
      const existing = devices.find((device) => device.id === shaped.record.id);
      if (existing) {
        if (existing.revokedAt) {
          return fail('MOBILE_STATE_CONFLICT', '这台设备已经撤销了', '重新配对请换一台新设备');
        }
        if (existing.state === 'active') {
          return fail('MOBILE_PAIR_USED', '这个设备已经配对过', '换一台设备，或先在电脑端踢掉旧的');
        }
        const updated = {
          ...existing,
          ...shaped.record,
          state: 'pending',
          createdAt: existing.createdAt || shaped.record.createdAt || isoOf(at),
          // 幂等重试可能不重发 pairId/pendingUntil；缺失时保留旧票信息，避免把 pending 变孤儿。
          pairId: input.pairId !== undefined ? shaped.record.pairId : existing.pairId,
          pendingUntil: input.pendingUntil !== undefined ? shaped.record.pendingUntil : existing.pendingUntil,
          confirmedAt: 0,
          revokedAt: 0,
        };
        devices = devices.map((device) => (device.id === updated.id ? updated : device));
        const written = writeDevicesUnlocked(devices);
        if (!written.ok) return written;
        return { ok: true, device: clone(updated), idempotent: true, counts: deviceCounts(devices), removedExpired: pruned.removed };
      }
      const counts = deviceCounts(devices);
      if (shaped.record.state === 'active') {
        if (counts.active >= limitActive) {
          return fail('MOBILE_MAX_DEVICES', '设备已满', '先在电脑端踢掉一台不用的设备');
        }
      } else if (counts.pending >= limitPending) {
        return fail('MOBILE_PAIR_PENDING_FULL', '电脑上还有没处理的配对', '等一会儿再试');
      }
      const created = { ...shaped.record, createdAt: shaped.record.createdAt || isoOf(at) };
      devices = [...devices, created];
      const written = writeDevicesUnlocked(devices);
      if (!written.ok) return written;
      return { ok: true, device: clone(created), idempotent: false, counts: deviceCounts(devices), removedExpired: pruned.removed };
    });
  }

  function confirmDevice(deviceId, opts = {}) {
    const id = String(deviceId ?? '').trim();
    if (!id) return fail('MOBILE_PAIR_NOT_FOUND', '配对不存在', '在电脑上重新生成一个');
    const at = nowMsOf(opts.now ?? now);
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    return lockDevices(() => {
      const read = readDevicesUnlocked();
      if (!read.ok) return read;
      const index = read.devices.findIndex((device) => device.id === id);
      if (index < 0) return fail('MOBILE_PAIR_NOT_FOUND', '配对不存在', '在电脑上重新生成一个');
      const device = read.devices[index];
      if (device.revokedAt) return fail('MOBILE_STATE_CONFLICT', '这台设备已经撤销了', '重新配对请换一台新设备');
      if (device.state === 'active') {
        return { ok: true, already: true, device: clone(device), counts: deviceCounts(read.devices) };
      }
      if (Number(device.pendingUntil) > 0 && Number(device.pendingUntil) <= at) {
        const devices = read.devices.filter((item) => item.id !== id);
        const written = writeDevicesUnlocked(devices);
        if (!written.ok) return written;
        return fail('MOBILE_PAIR_EXPIRED', '配对码过期了', '让电脑重新生成');
      }
      // P56-R11：pending → active 也要受 maxDevices 约束（否则可先 confirm 新设备再踢旧的，
      // 或连续配对把 active 数量顶过配置上限）。与 addDevice 的 active 分支同一口径。
      if (deviceCounts(read.devices).active >= maxActive) {
        return fail('MOBILE_MAX_DEVICES', '设备已满', '先在电脑端踢掉一台不用的设备');
      }
      const updated = {
        ...device,
        state: 'active',
        confirmedAt: at,
        pendingUntil: 0,
        pairId: '',
        lastSeenAt: device.lastSeenAt || '',
      };
      const devices = read.devices.map((item) => (item.id === id ? updated : item));
      const written = writeDevicesUnlocked(devices);
      if (!written.ok) return written;
      return { ok: true, already: false, device: clone(updated), counts: deviceCounts(devices) };
    });
  }

  function cancelPending(deviceId) {
    const id = String(deviceId ?? '').trim();
    if (!id) return fail('MOBILE_PAIR_NOT_FOUND', '配对不存在', '在电脑上重新生成一个');
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    return lockDevices(() => {
      const read = readDevicesUnlocked();
      if (!read.ok) return read;
      const device = read.devices.find((item) => item.id === id);
      if (!device) return fail('MOBILE_PAIR_NOT_FOUND', '配对不存在', '在电脑上重新生成一个');
      if (device.revokedAt) return fail('MOBILE_STATE_CONFLICT', '这台设备已经撤销了', '刷新设备列表');
      if (device.state !== 'pending') return fail('MOBILE_STATE_CONFLICT', '只能取消待确认的配对', '刷新设备列表');
      const devices = read.devices.filter((item) => item.id !== id);
      const written = writeDevicesUnlocked(devices);
      if (!written.ok) return written;
      return { ok: true, removed: id, counts: deviceCounts(devices) };
    });
  }

  /**
   * P57-R15：只改设备的显示名（不动公钥/状态/最后在线）。
   * 命名规则与配对时同一份 `normalizeDeviceName`（去控制字符、≤40 字）。
   */
  function renameDevice(deviceId, name, opts = {}) {
    const id = String(deviceId ?? '').trim();
    if (!id) return fail('MOBILE_PAIR_NOT_FOUND', '设备不存在', '刷新设备列表');
    const normalizedName = normalizeDeviceName(name);
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    return lockDevices(() => {
      const read = readDevicesUnlocked();
      if (!read.ok) return read;
      const device = read.devices.find((item) => item.id === id);
      if (!device) return fail('MOBILE_PAIR_NOT_FOUND', '设备不存在', '刷新设备列表');
      if (device.name === normalizedName) return { ok: true, already: true, device: clone(device) };
      const updated = { ...device, name: normalizedName };
      const devices = read.devices.map((item) => (item.id === id ? updated : item));
      const written = writeDevicesUnlocked(devices);
      if (!written.ok) return written;
      return { ok: true, already: false, device: clone(updated), counts: deviceCounts(devices) };
    });
  }

  function revokeDevice(deviceId, opts = {}) {
    const id = String(deviceId ?? '').trim();
    if (!id) return fail('MOBILE_PAIR_NOT_FOUND', '设备不存在', '刷新设备列表');
    const at = nowMsOf(opts.now ?? now);
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    return lockDevices(() => {
      const read = readDevicesUnlocked();
      if (!read.ok) return read;
      const device = read.devices.find((item) => item.id === id);
      if (!device) return fail('MOBILE_PAIR_NOT_FOUND', '设备不存在', '刷新设备列表');
      if (device.revokedAt) return { ok: true, already: true, device: clone(device) };
      const updated = {
        ...device,
        revokedAt: at,
        pairId: '',
        pendingUntil: 0,
      };
      delete updated.ed25519Pub;
      const devices = read.devices.map((item) => (item.id === id ? updated : item));
      const written = writeDevicesUnlocked(devices);
      if (!written.ok) return written;
      return { ok: true, already: false, device: clone(updated), counts: deviceCounts(devices) };
    });
  }

  function revokeAll(opts = {}) {
    const at = nowMsOf(opts.now ?? now);
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    return lockDevices(() => {
      const read = readDevicesUnlocked();
      if (!read.ok) return read;
      const removed = [];
      const devices = read.devices.map((device) => {
        if (device.revokedAt) return device;
        removed.push(device.id);
        const updated = { ...device, revokedAt: at, pairId: '', pendingUntil: 0 };
        delete updated.ed25519Pub;
        return updated;
      });
      if (!removed.length) return { ok: true, removed, counts: deviceCounts(devices) };
      const written = writeDevicesUnlocked(devices);
      if (!written.ok) return written;
      return { ok: true, removed, counts: deviceCounts(devices) };
    });
  }

  /**
   * P60-R3（P3-1：失效设备无法彻底清除）：删掉一台**已撤销**设备的墓碑行。
   *
   * 规则：只允许 `revokedAt > 0` 的行；active/pending 一律拒绝（先「撤销」，再「彻底移除」）。
   * 写前把整份设备列表备份到 `<数据根>/backups/devices-<时间戳>.json`——备份失败就不删。
   * 名额算法不变：撤销行本来就不占 active/pending 名额，删除只是清掉列表噪音。
   */
  function removeDevice(deviceId, opts = {}) {
    const id = String(deviceId ?? '').trim();
    if (!id) return fail('MOBILE_PAIR_NOT_FOUND', '设备不存在', '刷新设备列表');
    const at = nowMsOf(opts.now ?? now);
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    const backupDir = path.join(dataRoot, 'backups');
    return lockDevices(() => {
      const read = readDevicesUnlocked();
      if (!read.ok) return read;
      const device = read.devices.find((item) => item.id === id);
      if (!device) return fail('MOBILE_PAIR_NOT_FOUND', '设备不存在', '刷新设备列表');
      if (!(Number(device.revokedAt) > 0)) {
        return fail('MOBILE_STATE_CONFLICT', '这台设备还没撤销', '先点「撤销」，再从「已撤销」里彻底移除');
      }
      let backupName = '';
      try {
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        backupName = `devices-${isoOf(at).replace(/[:.]/g, '-')}.json`;
        writeAtomic(path.join(backupDir, backupName), `${JSON.stringify({
          version: 1,
          at: isoOf(at),
          reason: 'remove-device',
          deviceId: id,
          devices: read.devices,
        }, null, 2)}\n`, { tmpDir: paths.tmp });
      } catch {
        return fail('MOBILE_INTERNAL', '备份设备列表失败', '检查数据目录权限后重试（没有备份就不删除）');
      }
      const devices = read.devices.filter((item) => item.id !== id);
      const written = writeDevicesUnlocked(devices);
      if (!written.ok) return written;
      return { ok: true, removed: id, backup: backupName, counts: deviceCounts(devices) };
    });
  }

  function touchDevice(deviceId, opts = {}) {
    const id = String(deviceId ?? '').trim();
    if (!id) return fail('MOBILE_DEVICE_UNKNOWN', '设备不存在', '重新配对');
    const at = nowMsOf(opts.now ?? now);
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    return lockDevices(() => {
      const read = readDevicesUnlocked();
      if (!read.ok) return read;
      const device = read.devices.find((item) => item.id === id);
      if (!device) return fail('MOBILE_DEVICE_UNKNOWN', '设备不存在', '重新配对');
      if (device.revokedAt) return fail('MOBILE_DEVICE_REVOKED', '这台设备已被移出', '在电脑上重新配对');
      if (device.state === 'pending') return fail('MOBILE_PAIR_PENDING', '还在等电脑确认', '在电脑上点「确认配对」');
      const updated = { ...device, lastSeenAt: isoOf(at) };
      const devices = read.devices.map((item) => (item.id === id ? updated : item));
      const written = writeDevicesUnlocked(devices);
      if (!written.ok) return written;
      return { ok: true, device: clone(updated) };
    });
  }

  /**
   * 清理没有内存配对票的孤儿 pending（DSH 重启后必做）。
   * @param {{hasTicket?:(device:object)=>boolean, at?:number}} opts
   *   hasTicket 省略时清掉所有 pending（调用方确认没有票）。
   */
  function pruneOrphanPending(opts = {}) {
    const at = nowMsOf(opts.at ?? now);
    const hasTicket = typeof opts.hasTicket === 'function' ? opts.hasTicket : null;
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    return lockDevices(() => {
      const read = readDevicesUnlocked();
      if (!read.ok) return read;
      const removed = [];
      const devices = read.devices.filter((device) => {
        if (device.state !== 'pending' || device.revokedAt) return true;
        const expired = Number(device.pendingUntil) > 0 && Number(device.pendingUntil) <= at;
        let has = false;
        if (hasTicket) {
          try { has = hasTicket(device) === true; } catch { has = false; }
        }
        if (expired || !has) {
          removed.push(device.id);
          return false;
        }
        return true;
      });
      if (!removed.length) return { ok: true, removed, devices: clone(devices) };
      const written = writeDevicesUnlocked(devices);
      if (!written.ok) return written;
      return { ok: true, removed, devices: clone(devices) };
    });
  }

  // ── audit.jsonl ────────────────────────────────────────────────────────

  function rotateAudit() {
    try {
      const stat = fs.statSync(paths.audit);
      if (stat.size <= AUDIT_MAX_BYTES) return;
      try { fs.rmSync(paths.auditRotated, { force: true }); } catch {}
      try { fs.renameSync(paths.audit, paths.auditRotated); } catch {}
    } catch {}
  }

  /** 追加一条审计；失败返回 false（不抛、不拖垮主流程）。 */
  function audit(event) {
    const line = JSON.stringify(sanitizeAuditEvent(event, nowMsOf(now)));
    try {
      const layout = ensureLayout();
      if (!layout.ok) return false;
      rotateAudit();
      fs.appendFileSync(paths.audit, `${line}\n`, 'utf8');
      try { fs.chmodSync(paths.audit, 0o600); } catch {}
      return true;
    } catch {
      return false;
    }
  }

  function readAudit(limit = 50) {
    const want = clampInt(limit, 50, 1, 200);
    try {
      const text = fs.readFileSync(paths.audit, 'utf8');
      return text.split(/\r?\n/).filter(Boolean).slice(-want).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  // ── uploads / outbox / tmp ─────────────────────────────────────────────

  function normalizeExt(ext, { kind = 'image' } = {}) {
    const value = String(ext ?? '').trim().toLowerCase().replace(/^\./, '');
    const normalized = value === 'jpeg' ? 'jpg' : value;
    const allowed = kind === 'file' ? FILE_EXTS : IMAGE_EXTS;
    return allowed.includes(normalized) ? normalized : '';
  }

  function normalizeImageId(imageId) {
    const text = String(imageId ?? '').trim();
    if (!text) return '';
    try {
      const bytes = b64uDecode(text);
      if (bytes.length !== 16) return '';
      if (b64uEncode(bytes) !== text) return '';
      return text;
    } catch {
      return '';
    }
  }

  function dateDirOf(at) {
    return isoOf(at).slice(0, 10);
  }

  function writeUpload({ imageId, ext, bytes, at = nowMsOf(now), kind = 'image' } = {}) {
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    const id = normalizeImageId(imageId);
    if (!id) return fail('MOBILE_ENVELOPE_MALFORMED', '图片 id 不合法', '重新发一次');
    const isFile = kind === 'file';
    const normalizedExt = normalizeExt(ext, { kind: isFile ? 'file' : 'image' });
    if (!normalizedExt) {
      return isFile
        ? fail('MOBILE_UPLOAD_TYPE', '文件类型不支持', '只支持 pdf/txt/md/zip/office 文档/图片/音视频')
        : fail('MOBILE_UPLOAD_TYPE', '图片类型不支持', '只支持 jpg/png/webp/gif');
    }
    if (!(bytes instanceof Uint8Array) || bytes.length <= 0) {
      return fail('MOBILE_UPLOAD_TOO_LARGE', '文件是空的', '重新选一个');
    }
    const limit = isFile ? MAX_FILE_BYTES : maxImageBytes;
    if (bytes.length > limit) {
      return fail('MOBILE_UPLOAD_TOO_LARGE', isFile ? '文件太大' : '图片太大', isFile ? '最多 20MB' : '换一张小一点的图片');
    }
    const date = dateDirOf(at);
    if (!DATE_DIR_RE.test(date)) return fail('MOBILE_INTERNAL', '日期不对', '稍后重试');
    // P65-R8：文件落 uploads/<date>/files/；图片仍在 uploads/<date>/（旧路径不变）。
    const dir = isFile ? path.join(paths.uploads, date, 'files') : path.join(paths.uploads, date);
    const ensured = ensureDirInside(paths.uploads, dir);
    if (!ensured.ok) return ensured;
    const relativePath = isFile ? `${date}/files/${id}.${normalizedExt}` : `${date}/${id}.${normalizedExt}`;
    const target = path.join(paths.uploads, relativePath.split('/').join(path.sep));
    const checked = safeJoin(paths.uploads, relativePath, { allowMissing: true });
    if (!checked.ok) return checked;
    try {
      const tmp = path.join(paths.tmp, `.upload.${id}.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, bytes, { mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch {}
      fs.renameSync(tmp, target);
      try { fs.chmodSync(target, 0o600); } catch {}
    } catch {
      return fail('MOBILE_INTERNAL', '保存文件失败', '稍后重试；如果一直失败请检查磁盘空间');
    }
    const meta = { id, mime: MIME_BY_EXT[normalizedExt], bytes: bytes.length, ext: normalizedExt };
    return { ok: true, image: meta, file: target, relative: path.relative(mobileRoot, target).split(path.sep).join('/') };
  }

  function createOutboxDir(id, opts = {}) {
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    const safeId = String(id ?? '').trim();
    if (!SAFE_ID_RE.test(safeId)) return fail('MOBILE_PATH_DENIED', '路径不允许', '');
    const dir = path.join(paths.outbox, safeId);
    const checked = safeJoin(paths.outbox, safeId, { allowMissing: true });
    if (!checked.ok) return checked;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return denyPath();
    } catch {
      return fail('MOBILE_INTERNAL', '无法建立发件目录', '稍后重试');
    }
    return { ok: true, dir, relative: path.relative(mobileRoot, dir).split(path.sep).join('/'), at: nowMsOf(opts.at ?? now) };
  }

  function matchImageInDir(dir, id, root) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    const extPattern = FILE_EXTS.join('|');
    const matchRe = new RegExp(`^(.+)\\.(${extPattern})$`, 'i');
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = matchRe.exec(entry.name);
      if (!match || match[1] !== id) continue;
      const ext = match[2].toLowerCase();
      const file = path.join(dir, entry.name);
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        const real = fs.realpathSync(file);
        if (!isInsideRoot(root, real)) continue;
        const kind = root === paths.outbox ? 'outbox' : IMAGE_EXTS.includes(ext) ? 'uploads' : 'file';
        return { ok: true, file: real, mime: MIME_BY_EXT[ext], bytes: stat.size, kind, ext };
      } catch {
        continue;
      }
    }
    return null;
  }

  /** 按 id 在 uploads/outbox 里找文件（拒绝符号链接/越界）；找不到统一 404。 */
  function findImage(imageId, { scope = 'any' } = {}) {
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    const id = normalizeImageId(imageId);
    if (!id) return fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件不在了', '');
    const roots = scope === 'uploads' || scope === 'files'
      ? [paths.uploads] : scope === 'outbox' ? [paths.outbox] : [paths.uploads, paths.outbox];
    for (const root of roots) {
      if (root === paths.uploads) {
        let dates;
        try { dates = fs.readdirSync(root, { withFileTypes: true }); } catch { dates = []; }
        for (const entry of dates) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || !DATE_DIR_RE.test(entry.name)) continue;
          const found = matchImageInDir(path.join(root, entry.name), id, root);
          if (found) return found;
          // 文件在 <date>/files/ 子目录（scope:'uploads' 与 'any' 都要能找到）。
          const inFiles = matchImageInDir(path.join(root, entry.name, 'files'), id, root);
          if (inFiles) return inFiles;
        }
      } else {
        let dirs;
        try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { dirs = []; }
        for (const entry of dirs) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          const found = matchImageInDir(path.join(root, entry.name), id, root);
          if (found) return found;
        }
      }
    }
    return fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件不在了', '');
  }

  function removeInside(base, target) {
    if (!isInsideRoot(base, target) || path.resolve(base) === path.resolve(target)) return false;
    let stat;
    try { stat = fs.lstatSync(target); } catch { return false; }
    if (stat.isSymbolicLink()) return false;
    try {
      const realBase = fs.realpathSync(base);
      const realTarget = fs.realpathSync(target);
      if (!isInsideRoot(realBase, realTarget) || realBase === realTarget) return false;
    } catch {
      return false;
    }
    try {
      fs.rmSync(target, { recursive: stat.isDirectory(), force: true });
      return true;
    } catch {
      return false;
    }
  }

  function dateDirEndMs(name) {
    const date = new Date(`${name}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime())) return NaN;
    return date.getTime() + DAY_MS - 1;
  }

  /**
   * 清理过期图片。uploads 按日期目录（默认 30 天），outbox 按条目 mtime（默认 7 天）；
   * 只删 mobile/ 内、非符号链接、且 realpath 仍在对应根里的东西。
   */
  function pruneRetention(opts = {}) {
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    const at = nowMsOf(opts.at ?? now);
    const uploadDays = clampInt(opts.uploadRetentionDays, RETENTION_DAYS.uploads, 1, 3650);
    const outboxDays = clampInt(opts.outboxRetentionDays, RETENTION_DAYS.outbox, 1, 3650);
    const uploadCutoff = at - uploadDays * DAY_MS;
    const outboxCutoff = at - outboxDays * DAY_MS;
    const removed = { uploads: [], outbox: [] };
    const errors = [];
    let uploadEntries = [];
    try { uploadEntries = fs.readdirSync(paths.uploads, { withFileTypes: true }); } catch {}
    for (const entry of uploadEntries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !DATE_DIR_RE.test(entry.name)) continue;
      const end = dateDirEndMs(entry.name);
      if (!Number.isFinite(end) || end >= uploadCutoff) continue;
      if (removeInside(paths.uploads, path.join(paths.uploads, entry.name))) removed.uploads.push(entry.name);
      else errors.push({ scope: 'uploads', name: entry.name });
    }
    let outboxEntries = [];
    try { outboxEntries = fs.readdirSync(paths.outbox, { withFileTypes: true }); } catch {}
    for (const entry of outboxEntries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(paths.outbox, entry.name);
      let stat;
      try { stat = fs.lstatSync(full); } catch { continue; }
      if (stat.mtimeMs >= outboxCutoff) continue;
      if (removeInside(paths.outbox, full)) removed.outbox.push(entry.name);
      else errors.push({ scope: 'outbox', name: entry.name });
    }
    return { ok: true, removed, errors };
  }

  /** 启动清理 tmp/（只删 tmp 内的普通文件和目录，拒绝符号链接）。 */
  function cleanupTmp() {
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    let removed = 0;
    let entries = [];
    try { entries = fs.readdirSync(paths.tmp, { withFileTypes: true }); } catch { return { ok: true, removed: 0 }; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (removeInside(paths.tmp, path.join(paths.tmp, entry.name))) removed += 1;
    }
    return { ok: true, removed };
  }

  function startup() {
    const layout = ensureLayout();
    if (!layout.ok) return layout;
    const tmp = cleanupTmp();
    if (!tmp.ok) return tmp;
    return { ok: true, removedTmp: tmp.removed };
  }

  return {
    paths,
    ensureLayout,
    startup,
    loadServerIdentity,
    identitySeed,
    publicIdentity: () => (identityPublicCache ? clone(identityPublicCache) : null),
    readDevices,
    saveDevices,
    addDevice,
    confirmDevice,
    cancelPending,
    renameDevice,
    revokeDevice,
    revokeAll,
    removeDevice,
    touchDevice,
    pruneOrphanPending,
    audit,
    readAudit,
    sanitizeAuditEvent,
    writeUpload,
    createOutboxDir,
    findImage,
    pruneRetention,
    cleanupTmp,
    // 仅测试/装配需要的只读参数（不含秘密）
    options: Object.freeze({ maxActive, maxPending, maxImageBytes }),
  };
}
