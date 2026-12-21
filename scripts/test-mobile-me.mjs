#!/usr/bin/env node
/**
 * P65-R6：「我的」三入口（相册/收藏/文件）+ 主人资料 + 本机存储键门禁。
 *
 * 钉住：资料校验（昵称 20 / 签名 60 压换行 / 头像只认本机 data URL）；
 * 收藏去重/上限/排序/取消；相册按角色分组与空态；下载记录上限；作品媒体归一；
 * 清缓存（clearMessages）不碰 settings（主人资料/收藏/排序/主题都保留）。
 * 只读源码，不连网关、不写 data/。
 *
 * 运行：node scripts/test-mobile-me.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const read = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');
const owner = await import(pathToFileURL(path.join(MOBILE, 'owner.js')).href);
const meData = await import(pathToFileURL(path.join(MOBILE, 'me-data.js')).href);
// P65-R15：连接方式页的纯逻辑（五项检测 / 3 步排查 / 连接方式人话）。
const connectionPage = await import(pathToFileURL(path.join(MOBILE, 'pages', 'connection.js')).href);

// ── 主人资料校验 ─────────────────────────────────────────────────────────
const empty = owner.validateOwnerProfile({});
assert.equal(empty.ok, true, '空资料合法');
assert.equal(empty.profile.nickname, '');
assert.equal(empty.profile.signature, '');
assert.equal(empty.profile.avatar, '');

const long = owner.validateOwnerProfile({ nickname: '名'.repeat(30), signature: '签'.repeat(90) });
assert.equal(Array.from(long.profile.nickname).length, 20, '昵称最多 20 字');
assert.equal(Array.from(long.profile.signature).length, 60, '签名最多 60 字');
const multiline = owner.validateOwnerProfile({ signature: '第一行\r\n第二行\n第三行' });
assert.equal(multiline.profile.signature, '第一行 第二行 第三行', '签名压换行成单行');
const controls = owner.validateOwnerProfile({ nickname: '主\u0000人\u001f', signature: 'a\u007fb' });
assert.equal(controls.profile.nickname, '主 人');
assert.equal(controls.profile.signature, 'a b');

assert.equal(owner.validateOwnerProfile({ avatar: 'http://example.com/a.jpg' }).ok, false, '外链头像拒绝');
assert.equal(owner.validateOwnerProfile({ avatar: 'javascript:alert(1)' }).ok, false, '脚本头像拒绝');
assert.equal(owner.validateOwnerProfile({ avatar: 'data:text/plain;base64,AAAA' }).ok, false, '非图片 data URL 拒绝');
const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lQ==';
assert.equal(owner.validateOwnerProfile({ avatar: tinyPng }).ok, true, '本机 JPEG/PNG/WebP data URL 接受');
assert.equal(owner.validateOwnerProfile({ avatar: 'data:image/jpeg;base64,' + 'A'.repeat(4 * 1024 * 1024) }).ok, false, '头像超过 2MB 拒绝');

// ── 收藏：去重 / 排序 / 上限 / 取消 ───────────────────────────────────────
assert.equal(meData.favoriteKeyOf({ kind: 'message', id: 'm1' }), 'message:m1');
assert.equal(meData.favoriteKeyOf({ kind: 'work', id: 'w1' }), 'work:w1');
assert.equal(meData.favoriteKeyOf({ kind: 'x', id: 'a' }), '');
assert.equal(meData.normalizeFavorite({ kind: 'work', id: 'w1', title: '海边', at: '2026-12-01T00:00:00Z' }).title, '海边');
assert.equal(meData.normalizeFavorite({ kind: 'message', id: '' }), null);

const favorites = meData.normalizeFavorites([
  { kind: 'message', id: 'm1', characterId: 'c1', text: '第一句', at: '2026-12-01T10:00:00Z' },
  { kind: 'message', id: 'm1', characterId: 'c1', text: '重复', at: '2026-12-02T10:00:00Z' },
  { kind: 'work', id: 'w1', title: '画', at: '2026-12-03T10:00:00Z' },
  { kind: 'message', id: 'm2', text: '第二句', at: 'bad' },
]);
assert.equal(favorites.length, 3, '同 kind+id 去重');
assert.equal(favorites[0].kind, 'work', '按时间倒序（最新在前）');
assert.equal(favorites[0].title, '画');
assert.equal(favorites[2].id, 'm2', '坏时间排最后');
const many = Array.from({ length: 600 }, (_, i) => ({
  kind: 'message', id: `m${i}`, text: `第 ${i} 条`, at: new Date(1_800_000_000_000 + i * 1000).toISOString(),
}));
const capped = meData.normalizeFavorites(many);
assert.equal(capped.length, meData.FAVORITES_MAX, `收藏上限 ${meData.FAVORITES_MAX}`);
const added = meData.addFavorite(favorites, { kind: 'message', id: 'm3', text: '新收藏', at: '2026-12-09T10:00:00Z' });
assert.equal(added[0].id, 'm3', '新收藏排最前');
assert.equal(meData.addFavorite(added, { kind: 'message', id: 'm3', text: '改了', at: '2026-12-10T10:00:00Z' })[0].text, '改了', '同 key 覆盖');
const removed = meData.removeFavorite(added, { kind: 'message', id: 'm3' });
assert.equal(removed.some((row) => row.id === 'm3'), false, '取消收藏移除');

// ── 相册分组 ─────────────────────────────────────────────────────────────
assert.deepEqual(meData.albumGroups([]), []);
assert.deepEqual(meData.albumGroups(null), []);
const groups = meData.albumGroups([
  { characterId: 'c1', characterName: '小鲸鱼', messageId: 'm1', at: '2026-12-01T10:00:00Z', url: 'blob:1' },
  { characterId: 'c1', characterName: '小鲸鱼', messageId: 'm2', at: '2026-12-03T10:00:00Z', url: 'blob:2' },
  { characterId: 'g1', characterName: '她的家', kind: 'group', messageId: 'g1', at: '2026-12-02T10:00:00Z', url: 'blob:3' },
  { characterId: '', messageId: 'bad', at: '2026-12-04T10:00:00Z' },
  { characterId: 'c2', messageId: '' },
]);
assert.equal(groups.length, 2, '按角色/群分组，坏行丢弃');
assert.equal(groups[0].characterId, 'c1', '组间按最新一张倒序');
assert.deepEqual(groups[0].items.map((row) => row.messageId), ['m2', 'm1'], '组内按时间倒序');
assert.equal(groups[0].name, '小鲸鱼');
assert.equal(groups[0].count, 2);
assert.equal(groups[1].kind, 'group');

// ── 下载记录 / 作品媒体 ───────────────────────────────────────────────────
assert.deepEqual(meData.normalizeDownloads(null), []);
const downloads = meData.normalizeDownloads([
  { id: 'd1', name: 'a.png', bytes: 100, at: '2026-12-01T10:00:00Z' },
  { id: 'd1', name: '重复', at: '2026-12-02T10:00:00Z' },
  { id: 'd2', name: 'b.mp4', type: 'video', at: '2026-12-03T10:00:00Z' },
]);
assert.equal(downloads.length, 2, '下载记录按 id 去重');
assert.equal(downloads[0].id, 'd2', '新的在前');
const manyDownloads = Array.from({ length: 260 }, (_, i) => ({ id: `d${i}`, name: `f${i}`, at: 1_800_000_000_000 + i }));
assert.equal(meData.normalizeDownloads(manyDownloads).length, meData.DOWNLOADS_MAX, `下载记录上限 ${meData.DOWNLOADS_MAX}`);

const files = meData.filesOfWorks([
  { id: 'p1', type: 'image', title: '海边', at: '2026-12-01T10:00:00Z', size: 2048 },
  { id: 'v1', type: 'video', title: '晚霞', at: '2026-12-03T10:00:00Z' },
  { id: 'm1', type: 'music', title: '夜曲', at: '2026-12-02T10:00:00Z' },
  { id: '', type: 'image' },
]);
assert.equal(files.length, 3);
assert.deepEqual(files.map((row) => row.id), ['v1', 'm1', 'p1'], '作品媒体按时间倒序');
assert.equal(files[2].bytes, 2048);

// ── P65-R15：连接方式五项检测 / 3 步排查 ─────────────────────────────────
const healthy = {
  connection: 'online', connectionMode: 'remote', onTailnet: true,
  sessionEncrypted: true, hasDevice: true, tailnetUrl: 'http://100.101.102.103:3199/m/', lastCode: '',
};
const healthyRows = connectionPage.connectionRowsOf(healthy);
assert.deepEqual(healthyRows.map((row) => row.key), [...connectionPage.CONNECTION_ROW_KEYS], '检测五项齐全且顺序固定');
assert.ok(healthyRows.every((row) => row.tone === 'ok'), '健康时五项全绿');
assert.equal(connectionPage.connectionFixesOf(healthyRows).length, 0, '全绿时不给排查步骤');
assert.equal(connectionPage.connectionModeText(healthy), '出门（Tailscale）', 'tailnet 打开=出门');
assert.equal(connectionPage.connectionModeText({ connection: 'online' }), '在家（局域网）', '局域网打开=在家');
assert.equal(connectionPage.connectionModeText({ connection: 'offline', connectionMode: 'off' }), '未开', '网关关=未开');
const offlineRows = connectionPage.connectionRowsOf({
  connection: 'offline', connectionMode: 'off', onTailnet: false, sessionEncrypted: false, hasDevice: true, lastCode: 'MOBILE_OFFLINE_READONLY',
});
assert.equal(offlineRows[0].tone, 'warn', '离线：网关红');
assert.equal(offlineRows[1].tone, '', '离线：加密项中性（连上再校验）');
assert.equal(offlineRows[4].tone, 'warn', '有错误码：最近错误红');
const offlineFixes = connectionPage.connectionFixesOf(offlineRows);
assert.equal(offlineFixes.length, 3, '有红项给 3 步排查');
assert.ok(offlineFixes.every((step) => typeof step === 'string' && step.length >= 8), '排查步骤是人话');
assert.ok(connectionPage.errorTextOf('MOBILE_OFFLINE_READONLY').includes('电脑没开'), '错误码翻人话');
assert.ok(connectionPage.errorTextOf('SOMETHING_NEW').includes('SOMETHING_NEW'), '未收录的码原样保留');
const noDeviceRows = connectionPage.connectionRowsOf({ connection: 'online', sessionEncrypted: true });
assert.equal(noDeviceRows[3].tone, 'warn', '没配对：本机记住=红');
assert.equal(connectionPage.connectionFixesOf(noDeviceRows).length, 3, '没配对给 3 步排查');

// ── 静态：我的入口 / 空态 / 本机存储键 / 清缓存不碰资料 ────────────────────
const index = read('index.html');
const app = read('app.js');
const detail = read('pages/detail.js');
const db = read('db.js');
const ownerSource = read('owner.js');

for (const key of ['album', 'favorites', 'files', 'connection', 'settings', 'about', 'tools']) {
  assert.ok(index.includes(`data-detail="${key}"`), `我的入口：${key}`);
}
assert.ok(index.includes('id="me-entries"'));
assert.ok(!index.includes('id="me-pages"') && !index.includes('页面（R6 前先放这里）'), '旧临时入口卡已删');
for (const key of ['还没有照片', '还没有收藏', '还没下载过', '还没有可用的角色']) {
  assert.ok(detail.includes(key) || read('group-create.js').includes(key), `空态文案：${key}`);
}
assert.ok(detail.includes('还没有作品媒体') && detail.includes('还没下载过'), '文件页两个空态：作品媒体 / 本机下载');
for (const key of ['ownerProfile', 'favorites', 'downloads', 'roomOrder', 'sortHintShown']) {
  assert.ok(app.includes(`settings`) && (app.includes(key) || ownerSource.includes(key)), `本机存储键：${key}`);
}
assert.ok(app.includes('clearMessageCache') && app.includes('db.clearMessages'), '清缓存走 db.clearMessages');
const clearFn = db.match(/export async function clearMessages\([\s\S]*?\n\}/)?.[0] || '';
assert.ok(clearFn.includes('STORE_MESSAGES') && clearFn.includes('STORE_MEDIA'), '清缓存只清消息/媒体');
assert.ok(!clearFn.includes('STORE_SETTINGS') && !clearFn.includes('STORE_DEVICE'), '清缓存不动设置/设备钥匙/主人资料');
assert.ok(app.includes('removeLocalFavorite') && app.includes('addFavorite'), '收藏可加可取消（长按入口 R7/R11 再接）');
assert.ok(!/成员/.test(app + detail + ownerSource + read('me-data.js')), '手机端仍无「成员」字样');

// ── P68-R3：换头像先圆形裁剪（只存 256×256，不存原图）────────────────────
assert.equal(typeof owner.cropOwnerAvatar, 'function', '导出圆形裁剪入口 cropOwnerAvatar');
assert.equal(owner.AVATAR_CROP_SIZE, 256, '裁剪产出固定 256×256');
assert.equal(typeof owner.planCrop, 'function', '裁剪几何是纯函数（可单测）');
assert.ok(app.includes('cropOwnerAvatar'), '「我的」换头像走裁剪入口');
assert.ok(app.includes('result.canceled === true'), '取消裁剪不弹错误');
assert.ok(ownerSource.includes("imageOrientation: 'from-image'"), '裁剪前按 EXIF 摆正');
assert.ok(!/readAsDataURL\(\s*file\s*\)/.test(ownerSource), '原图不被读成 data URL（不存原图）');
assert.ok(!/pickOwnerAvatar[\s\S]{0,400}compressOwnerAvatar/.test(app), '换头像不再直接压原图');

console.log('✓ test-mobile-me：资料校验/收藏去重上限/相册分组/下载/空态/本机键/清缓存不动资料');
