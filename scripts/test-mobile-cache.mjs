#!/usr/bin/env node
/**
 * P59-R6：手机本地存储 v2（IndexedDB 加密缓存）。
 *
 * 钉住：
 * 1. cache-crypto：HKDF-SHA256 派生（与 Node crypto.hkdfSync 对照）、XChaCha20-Poly1305
 *    seal/open 往返、随机 24B nonce、篡改/错 key/错 AAD 返回 null、坏格式跳过；
 * 2. mobile/db.js v2：device/messages/media/meta/settings 五个 store；
 *    saveMessage 必须有 characterId、幂等覆盖、正文/思考加密、字段白名单；
 *    每角色 1000 条 / 50 张（头像不计入）写入即淘汰、order 稳定排序；
 *    clearCharacter 只清一个角色、clearMessages 保留头像、deleteAll 全清；
 * 3. v1 → v2 迁移：成功逐条加密、缺 characterId 归当时角色并记 legacyCharacterId；
 *    没钥匙 → MOBILE_CACHE_KEY_MISSING 且旧库保留、明文只读可看；
 *    单条失败 → MOBILE_CACHE_MIGRATE 且不删旧记录、下次可重试；
 * 4. meta 敏感值（名册/最后一句）另走加密 saveMetaEncrypted/loadMetaEncrypted。
 *
 * 不连网关、不写 data/；IndexedDB 用 scripts/lib/fake-idb.mjs 内存垫片。
 * 运行：node scripts/test-mobile-cache.mjs
 */
import crypto from 'node:crypto';

import { createFakeIndexedDB } from './lib/fake-idb.mjs';
import * as cache from '../src/mobile/cache-crypto.js';
import { b64uDecode } from '../src/mobile/crypto.js';
import * as db from '../plugins/dsh-genzai-sim-agi/mobile/db.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const b64len = (text) => b64uDecode(String(text)).length;
const now = Date.parse('2026-12-08T12:00:00.000Z');
const iso = (offset) => new Date(now + offset).toISOString();
const SEED = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);

// ── 1. 密钥派生 ─────────────────────────────────────────────────────────
{
  const seed = new Uint8Array(32).fill(1);
  const salt = 'salt-vector';
  const key = cache.deriveCacheKey(seed, salt);
  const expected = new Uint8Array(crypto.hkdfSync('sha256', seed, Buffer.from(salt, 'utf8'), Buffer.from(cache.CACHE_INFO, 'utf8'), 32));
  ok(key instanceof Uint8Array && key.length === 32, 'deriveCacheKey 输出 32B');
  ok(Buffer.from(key).equals(Buffer.from(expected)), 'HKDF 与 Node crypto.hkdfSync 逐字节一致');
  const again = cache.deriveCacheKey(seed, salt);
  ok(Buffer.from(again).equals(Buffer.from(key)), '同一 seed/salt 派生稳定');
  const otherSalt = cache.deriveCacheKey(seed, 'salt-other');
  ok(!Buffer.from(otherSalt).equals(Buffer.from(key)), '换 salt → 换钥匙');
  const otherSeed = cache.deriveCacheKey(new Uint8Array(32).fill(2), salt);
  ok(!Buffer.from(otherSeed).equals(Buffer.from(key)), '换 seed → 换钥匙');
  ok(cache.deriveCacheKey(seed).length === 32, '省略 salt 用默认盐');
  eq(cache.CACHE_INFO, 'genzai-mobile-cache-v1', 'HKDF info 固定 genzai-mobile-cache-v1');
  eq(cache.CACHE_AAD, 'genzai-cache', 'AAD 固定 genzai-cache');
  let threw = false;
  try { cache.deriveCacheKey(new Uint8Array(31)); } catch { threw = true; }
  ok(threw, 'seed 不是 32B → 抛错');
  threw = false;
  try { cache.deriveCacheKey(seed, salt); cache.openBytes(new Uint8Array(31), { v: 1, nonce: 'AA', ct: 'AA' }); } catch { threw = true; }
  ok(threw, '钥匙不是 32B → 抛错');
}

// ── 2. seal/open 往返 + 篡改 ─────────────────────────────────────────────
{
  const key = cache.deriveCacheKey(SEED);
  const value = { text: '你好，缓存', thinking: '想一想', n: 3, list: [1, 2, 3] };
  const sealed = cache.sealJson(key, value);
  eq(sealed.v, 1, '密文 v=1');
  eq(b64len(sealed.nonce), 24, 'nonce 24B');
  ok(b64len(sealed.ct) >= 16, '密文至少含 16B tag');
  const opened = cache.openJson(key, sealed);
  eq(opened.text, '你好，缓存', 'sealJson/openJson 正文一致');
  eq(opened.thinking, '想一想', 'sealJson/openJson 思考一致');
  eq(opened.n, 3, 'sealJson/openJson 数字一致');
  ok(cache.isSealed(sealed), 'isSealed 认本模块密文');
  ok(!cache.isSealed({ v: 2, nonce: 'a', ct: 'b' }), 'isSealed 拒绝别的版本');
  ok(!cache.isSealed(null), 'isSealed 拒绝 null');

  // 随机 nonce：同明文两次密文不同。
  const first = cache.sealJson(key, value);
  const second = cache.sealJson(key, value);
  ok(first.nonce !== second.nonce, '每条密文 nonce 不同');
  ok(first.ct !== second.ct, '每条密文内容不同');

  // 字节 + 注入随机源（固定 nonce 便于向量）。
  const fixedRandom = (n) => new Uint8Array(n).fill(0x5a);
  const bytes = cache.sealBytes(key, Uint8Array.from([9, 8, 7]), { random: fixedRandom });
  eq(b64len(bytes.nonce), 24, 'sealBytes 固定 nonce 24B');
  const fixedAgain = cache.sealBytes(key, Uint8Array.from([9, 8, 7]), { random: fixedRandom });
  eq(bytes.ct, fixedAgain.ct, '固定 nonce 时密文稳定');
  const openedBytes = cache.openBytes(key, bytes);
  ok(Buffer.from(openedBytes).equals(Buffer.from([9, 8, 7])), 'sealBytes/openBytes 逐字节一致');

  // 篡改 → safeOpen null。
  const tampered = { ...sealed, ct: `${sealed.ct.slice(0, -2)}AA` };
  eq(cache.safeOpenJson(key, tampered), null, '篡改 ct → safeOpenJson null');
  eq(cache.safeOpenJson(cache.deriveCacheKey(new Uint8Array(32).fill(9)), sealed), null, '错 key → null');
  eq(cache.safeOpenJson(key, { v: 1, nonce: sealed.nonce, ct: sealed.ct }, { aad: 'other-aad' }), null, '错 AAD → null');
  eq(cache.safeOpenJson(key, { v: 1, nonce: 'bad', ct: sealed.ct }), null, '坏 nonce → null');
  eq(cache.safeOpenJson(key, null), null, 'null 密文 → null');
  eq(cache.safeOpenJson(key, { v: 2, nonce: sealed.nonce, ct: sealed.ct }), null, '错版本 → null');
  ok(cache.fingerprintCacheKey(key).length === 16 && /^[0-9a-f]+$/.test(cache.fingerprintCacheKey(key)), '钥匙指纹 16 位 hex');
}

// ── 3. IndexedDB v2 基础 ─────────────────────────────────────────────────
async function fresh({ device = true, seed = SEED } = {}) {
  db.resetForTests();
  const fake = createFakeIndexedDB();
  globalThis.indexedDB = fake.indexedDB;
  db.configureCacheCrypto(cache);
  if (device) await db.saveDevice({ deviceId: 'dev-1', seed, serverEd25519Pub: new Uint8Array(32), pairedAt: now });
  return fake;
}

/** 直接造 v1 库（v1 schema：device/messages/keyPath id + order 索引/meta）。 */
async function makeV1(fake, { device = true, messages = [], settings = null } = {}) {
  await new Promise((resolve, reject) => {
    const req = fake.indexedDB.open('genzai-mobile', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('device');
      const stores = d.createObjectStore('messages', { keyPath: 'id' });
      stores.createIndex('order', 'order', { unique: false });
      d.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const d = req.result;
      const tx = d.transaction(['device', 'messages', 'meta'], 'readwrite');
      if (device) tx.objectStore('device').put({ deviceId: 'dev-legacy', seed: SEED }, 'current');
      for (const row of messages) tx.objectStore('messages').put(row);
      if (settings) tx.objectStore('meta').put({ key: 'settings', value: settings });
      tx.oncomplete = () => { d.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

async function rawRows(fake, version = 2) {
  return new Promise((resolve, reject) => {
    const req = fake.indexedDB.open('genzai-mobile', version);
    req.onsuccess = () => {
      const d = req.result;
      const tx = d.transaction('messages', 'readonly');
      const q = tx.objectStore('messages').getAll();
      q.onsuccess = () => { resolve(q.result); d.close(); };
      q.onerror = () => reject(q.error);
    };
    req.onerror = () => reject(req.error);
  });
}

{
  const fake = await fresh();
  eq(db.DB_NAME, 'genzai-mobile', 'DB 名');
  eq(db.DB_VERSION, 2, 'DB 版本 = 2');
  eq(db.MESSAGE_LIMIT_PER_CHARACTER, 1000, '每角色消息上限 1000');
  eq(db.MEDIA_LIMIT_PER_CHARACTER, 50, '每角色媒体上限 50');
  const device = await db.loadDevice();
  eq(device?.deviceId, 'dev-1', '设备记录可读');
  await db.saveSettings({ theme: 'dark', font: 'large' });
  eq((await db.loadSettings()).theme, 'dark', '设置存独立 store');
  await db.saveMeta('cursors', { 'char-a': 'm1' });
  eq((await db.loadMeta('cursors'))['char-a'], 'm1', 'meta 按 key 存');
  eq(await db.loadMeta('missing'), null, 'meta 缺 key 返回 null');
  eq(await db.saveMeta('', 1), false, 'meta 空 key 拒绝');

  // 消息往返 + 白名单
  const okWrite = await db.saveMessage({
    id: 'm1', characterId: 'char-a', role: 'assistant', at: iso(1000),
    text: '正文一', thinking: '思考一', thinkingMs: 1200, asThought: false,
    source: 'console', image: { id: 'img-1', mime: 'image/jpeg', bytes: 1234, path: '/secret/path' },
  });
  ok(okWrite === true, 'saveMessage 成功');
  const rows = await db.loadMessages({ characterId: 'char-a' });
  eq(rows.length, 1, '按角色读回 1 条');
  eq(rows[0].text, '正文一', '正文解密一致');
  eq(rows[0].thinking, '思考一', '思考解密一致');
  eq(rows[0].thinkingMs, 1200, 'thinkingMs 保留');
  eq(rows[0].role, 'assistant', 'role 明文保留');
  eq(rows[0].characterId, 'char-a', 'characterId 明文保留');
  ok(Buffer.from(rows[0].at).equals(Buffer.from(iso(1000))), 'at 明文保留');
  eq(rows[0].image?.id, 'img-1', '图片元数据保留');
  ok(rows[0].image && !('path' in rows[0].image), '图片 path 不落盘');
  eq((await db.loadMessages({ characterId: 'char-b' })).length, 0, '别的角色读不到');
  eq((await db.loadMessages({ characterId: '' })).length, 0, '空角色返回空');

  // 原始记录里没有明文正文
  const stored = (await rawRows(fake))[0];
  ok(stored && stored.v === 2 && stored.payload && typeof stored.payload.ct === 'string', '库里的正文是密文');
  ok(!JSON.stringify(stored).includes('正文一'), '明文正文不在 IndexedDB');
  ok(!JSON.stringify(stored).includes('思考一'), '明文思考不在 IndexedDB');
  ok(!JSON.stringify(stored).includes('/secret/path'), '图片路径不在 IndexedDB');
  eq(await db.saveMessage({ id: 'm2', text: '没有角色' }), false, '缺 characterId 拒绝写入');
  eq(await db.saveMessage({ characterId: 'char-a', text: '缺 id' }), false, '缺 id 拒绝写入');
}

// ── 4. 幂等 / 排序 / 淘汰 ───────────────────────────────────────────────
{
  await fresh();
  await db.saveMessage({ id: 'same', characterId: 'char-a', role: 'owner', at: iso(1), text: '第一次' });
  await db.saveMessage({ id: 'same', characterId: 'char-a', role: 'owner', at: iso(1), text: '第二次' });
  const rows = await db.loadMessages({ characterId: 'char-a' });
  eq(rows.length, 1, '同 id 覆盖（幂等）');
  eq(rows[0].text, '第二次', '同 id 覆盖为最新内容');

  // order 排序（乱序写入）
  await fresh();
  const shuffled = [
    { id: 's3', characterId: 'char-a', role: 'owner', at: iso(3000), order: 3000, text: '三' },
    { id: 's1', characterId: 'char-a', role: 'owner', at: iso(1000), order: 1000, text: '一' },
    { id: 's2', characterId: 'char-a', role: 'owner', at: iso(2000), order: 2000, text: '二' },
  ];
  await db.saveMessages(shuffled);
  eq((await db.loadMessages({ characterId: 'char-a' })).map((r) => r.text).join(','), '一,二,三', 'order 升序稳定');
  eq((await db.loadMessages({ characterId: 'char-a', limit: 2 })).map((r) => r.text).join(','), '二,三', 'limit 取最后 N 条');

  // 1000 条上限
  await fresh();
  const many = [];
  for (let i = 0; i < 1005; i += 1) {
    many.push({ id: `bulk-${String(i).padStart(4, '0')}`, characterId: 'char-a', role: 'assistant', at: iso(i * 1000), order: i + 1, text: `第 ${i} 条` });
  }
  eq(await db.saveMessages(many), 1005, '批量写入 1005 条');
  eq(await db.countMessages('char-a'), 1000, '每角色只留 1000 条');
  const kept = await db.loadMessages({ characterId: 'char-a' });
  eq(kept.length, 1000, '读回 1000 条');
  eq(kept[0].text, '第 5 条', '最旧 5 条被淘汰');
  eq(kept[kept.length - 1].text, '第 1004 条', '最新一条保留');
  eq(await db.countMessages('char-b'), 0, '别的角色不受影响');
  await db.saveMessage({ id: 'another', characterId: 'char-b', role: 'owner', at: iso(9), text: '另一角色' });
  eq(await db.countMessages('char-a'), 1000, '另一角色写入不挤占本角色');

  // 50 张媒体上限（头像不计入）
  await fresh();
  for (let i = 0; i < 55; i += 1) {
    await db.saveMedia({
      characterId: 'char-a', messageId: `m-${String(i).padStart(2, '0')}`,
      mime: 'image/jpeg', data: Uint8Array.from([i & 0xff, 1, 2]), at: now + i * 1000,
    });
  }
  eq(await db.countMedia('char-a'), 50, '每角色只留 50 张缩略图');
  eq(await db.loadMedia('char-a:m-00'), null, '最旧缩略图被淘汰');
  const newest = await db.loadMedia('char-a:m-54');
  ok(newest && newest.data.length === 3 && newest.mime === 'image/jpeg', '最新缩略图可读');
  eq(await db.saveMedia({ characterId: 'char-a', kind: 'avatar', mime: 'image/png', data: Uint8Array.from([1, 2, 3]) }), true, '头像可缓存');
  eq(await db.countMedia('char-a'), 51, '头像不占 50 张名额');
  await db.saveMedia({ characterId: 'char-a', messageId: 'm-99', mime: 'image/jpeg', data: Uint8Array.from([7]) });
  ok((await db.loadMedia('avatar:char-a')) !== null, '淘汰消息图不动头像');
  eq((await db.loadMedia('avatar:char-a'))?.kind, 'avatar', '头像 kind 正确');
  eq(await db.loadMedia('char-a:不存在'), null, '没缓存返回 null');
  eq(await db.saveMedia({ characterId: '', messageId: 'x', mime: 'image/jpeg', data: Uint8Array.from([1]) }), false, '缺角色不存图');
  eq(await db.saveMedia({ characterId: 'char-a', messageId: 'x', mime: 'image/jpeg', data: new Uint8Array(0) }), false, '空图不存');
}

// ── 5. 清理语义 ─────────────────────────────────────────────────────────
{
  await fresh();
  for (const ch of ['char-a', 'char-b']) {
    await db.saveMessage({ id: `${ch}-m1`, characterId: ch, role: 'owner', at: iso(1), text: ch });
    await db.saveMedia({ characterId: ch, messageId: `${ch}-m1`, mime: 'image/jpeg', data: Uint8Array.from([1]) });
    await db.saveMedia({ characterId: ch, kind: 'avatar', mime: 'image/png', data: Uint8Array.from([2]) });
  }
  await db.saveMetaEncrypted('roster', [{ id: 'char-a' }, { id: 'char-b' }]);
  await db.saveMeta('cursors', { 'char-a': 'a1', 'char-b': 'b1' });
  const cleared = await db.clearCharacter('char-a');
  eq(cleared.ok, true, 'clearCharacter 成功');
  eq(cleared.deletedMessages, 1, 'clearCharacter 删 1 条消息');
  eq(cleared.deletedMedia, 2, 'clearCharacter 删消息图 + 头像');
  eq((await db.loadMessages({ characterId: 'char-a' })).length, 0, '被清角色消息为空');
  eq((await db.loadMessages({ characterId: 'char-b' })).length, 1, '另一个角色消息还在');
  ok((await db.loadMedia('avatar:char-b')) !== null, '另一个角色头像还在');
  eq((await db.loadMeta('cursors'))['char-a'], undefined, 'cursors 里清掉目标角色');
  eq((await db.loadMeta('cursors'))['char-b'], 'b1', 'cursors 里保留别的角色');
  eq((await db.loadMetaEncrypted('roster')).length, 1, 'roster 里清掉目标角色');

  await db.clearMessages();
  eq(await db.countMessages('char-b'), 0, 'clearMessages 清所有消息');
  ok((await db.loadMedia('avatar:char-b')) !== null, 'clearMessages 保留头像');
  eq(await db.loadMedia('char-b:char-b-m1'), null, 'clearMessages 清消息图');

  await db.deleteAll();
  eq(await db.loadDevice(), null, 'deleteAll 清设备钥匙');
  eq(await db.countMessages('char-b'), 0, 'deleteAll 清消息');
  eq(await db.loadMedia('avatar:char-b'), null, 'deleteAll 清媒体');
  eq(await db.loadMeta('cursors'), null, 'deleteAll 清 meta');
  eq((await db.loadSettings()).theme, undefined, 'deleteAll 清设置（调用方会补存）');
}

// ── 6. 坏记录跳过 ───────────────────────────────────────────────────────
{
  const fake = await fresh();
  await db.saveMessage({ id: 'good', characterId: 'char-a', role: 'owner', at: iso(1), text: '好记录' });
  // 直接塞一条坏密文（模拟磁盘损坏/换钥匙）。
  await new Promise((resolve, reject) => {
    const req = fake.indexedDB.open('genzai-mobile', 2);
    req.onsuccess = () => {
      const d = req.result;
      const tx = d.transaction('messages', 'readwrite');
      tx.objectStore('messages').put({
        id: 'bad', characterId: 'char-a', role: 'assistant', at: iso(2), order: 2, v: 2,
        payload: { v: 1, nonce: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', ct: 'AAAA' },
      });
      tx.oncomplete = () => { d.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
  const rows = await db.loadMessages({ characterId: 'char-a' });
  eq(rows.length, 1, '坏记录被跳过，好记录还在');
  eq(rows[0].text, '好记录', '好记录内容正确');
  await db.saveMessage({ id: 'after', characterId: 'char-a', role: 'owner', at: iso(3), text: '之后' });
  eq((await db.loadMessages({ characterId: 'char-a' })).length, 2, '坏记录不影响后续写入');
}

// ── 7. 加密 meta ────────────────────────────────────────────────────────
{
  await fresh();
  const roster = [{ id: 'char-a', name: '小鲸鱼', signature: '今天也在' }];
  eq(await db.saveMetaEncrypted('roster', roster), true, 'saveMetaEncrypted 成功');
  const stored = await db.loadMeta('roster');
  ok(stored && stored.sealed && !JSON.stringify(stored).includes('小鲸鱼'), '名册在 meta 里是密文');
  eq((await db.loadMetaEncrypted('roster'))[0].signature, '今天也在', '加密名册可读回');
  eq(await db.loadMetaEncrypted('missing'), null, '缺加密 meta 返回 null');

  // 没有钥匙：不写明文、读回 null。
  db.resetForTests();
  const fake2 = createFakeIndexedDB();
  globalThis.indexedDB = fake2.indexedDB;
  db.configureCacheCrypto(cache);
  eq(await db.saveMetaEncrypted('roster', roster), false, '没钥匙拒绝写加密 meta');
  eq(await db.saveMessage({ id: 'x', characterId: 'char-a', text: '明文' }), false, '没钥匙拒绝写消息');
  eq(await db.saveMedia({ characterId: 'char-a', kind: 'avatar', mime: 'image/png', data: Uint8Array.from([1]) }), false, '没钥匙拒绝写图');
}

// ── 8. v1 → v2 迁移 ─────────────────────────────────────────────────────
{
  // 8a) 成功：缺 characterId 的归参数角色，并记 legacyCharacterId；设置也搬过去。
  db.resetForTests();
  const fake = createFakeIndexedDB();
  globalThis.indexedDB = fake.indexedDB;
  await makeV1(fake, {
    messages: [
      { id: 'old-1', role: 'owner', at: iso(1), order: 1, text: '旧明文一' },
      { id: 'old-2', role: 'assistant', at: iso(2), order: 2, text: '旧明文二', characterId: 'char-b' },
    ],
    settings: { theme: 'dark', font: 'small' },
  });
  db.configureCacheCrypto(cache);
  eq((await db.loadSettings()).theme, 'dark', 'v1 设置复制到独立 store');
  eq((await db.getCacheStatus()).legacyRows, 2, '迁移前统计 2 条明文');
  const res = await db.migrateLegacy({ characterId: 'char-a' });
  eq(res.ok, true, '迁移成功');
  eq(res.migrated, 2, '迁移 2 条');
  eq(res.failed, 0, '迁移 0 失败');
  eq(await db.loadMeta('cacheVersion'), 2, 'cacheVersion=2');
  eq(await db.loadMeta('legacyCharacterId'), 'char-a', '缺角色归当时当前角色');
  eq((await db.loadMessages({ characterId: 'char-a' })).map((r) => r.text).join(','), '旧明文一', '旧记录归到当前角色');
  eq((await db.loadMessages({ characterId: 'char-b' })).map((r) => r.text).join(','), '旧明文二', '原有 characterId 保留');
  const raw = await rawRows(fake);
  ok(raw.every((row) => row.v === 2 && row.payload), '迁移后库内全部为 v2 密文');
  ok(!JSON.stringify(raw).includes('旧明文'), '迁移后没有明文正文');
  const again = await db.migrateLegacy({ characterId: 'char-a' });
  eq(again.migrated, 0, '重复迁移幂等（没有可迁的）');

  // 8b) 没钥匙：不删旧库、明文只读可看、报 MOBILE_CACHE_KEY_MISSING。
  db.resetForTests();
  const fakeNoKey = createFakeIndexedDB();
  globalThis.indexedDB = fakeNoKey.indexedDB;
  await makeV1(fakeNoKey, {
    device: false,
    messages: [{ id: 'plain-1', role: 'assistant', at: iso(1), order: 1, text: '没钥匙也能看', characterId: 'char-a' }],
  });
  db.configureCacheCrypto(cache);
  const noKey = await db.migrateLegacy({ characterId: 'char-a' });
  eq(noKey.ok, false, '没钥匙迁移失败');
  eq(noKey.code, 'MOBILE_CACHE_KEY_MISSING', '错误码 MOBILE_CACHE_KEY_MISSING');
  eq(noKey.kept, true, '旧库保留');
  eq((await db.loadMessages({ characterId: 'char-a' })).map((r) => r.text).join(','), '没钥匙也能看', '没有钥匙时明文只读降级');
  eq((await rawRows(fakeNoKey))[0].v, undefined, '旧库没有被删/改写');
  eq((await db.getCacheStatus()).keyAvailable, false, '状态显示钥匙不可用');

  // 8c) 单条失败：保留旧记录、报 MOBILE_CACHE_MIGRATE、修好后可重试。
  db.resetForTests();
  const fakeFail = createFakeIndexedDB();
  globalThis.indexedDB = fakeFail.indexedDB;
  await makeV1(fakeFail, {
    messages: [
      { id: 'ok-1', role: 'owner', at: iso(1), order: 1, text: '能迁', characterId: 'char-a' },
      { id: 'bad-1', role: 'owner', at: iso(2), order: 2, text: '坏', characterId: 'char-a' },
    ],
  });
  const flaky = {
    ...cache,
    sealJson: (key, value) => {
      if (value?.text === '坏') throw new Error('模拟加密失败');
      return cache.sealJson(key, value);
    },
  };
  db.configureCacheCrypto(flaky);
  const failed = await db.migrateLegacy({ characterId: 'char-a' });
  eq(failed.ok, false, '单条失败 → 迁移未完成');
  eq(failed.code, 'MOBILE_CACHE_MIGRATE', '错误码 MOBILE_CACHE_MIGRATE');
  eq(failed.migrated, 1, '成功 1 条');
  eq(failed.failed, 1, '失败 1 条');
  eq(await db.loadMeta('cacheVersion'), null, '失败时不写 cacheVersion=2');
  const rawFail = await rawRows(fakeFail);
  ok(rawFail.some((row) => row.id === 'bad-1' && row.v !== 2), '失败记录保留旧明文（不删库）');
  eq((await db.loadMessages({ characterId: 'char-a' })).map((r) => r.text).sort().join(','), '坏,能迁', '失败后旧记录仍可只读');
  db.configureCacheCrypto(cache);
  const retried = await db.migrateLegacy({ characterId: 'char-a' });
  eq(retried.ok, true, '修好后重试成功');
  eq(retried.migrated, 1, '只补迁剩下的 1 条');
  eq(await db.loadMeta('cacheVersion'), 2, '重试成功后 cacheVersion=2');
}

console.log(`✅ test-mobile-cache（${passed} 断言）`);
