// P59-R3：角色「对外资料」+ 头像（纯逻辑 / 磁盘仓 / 桌面 HTTP 路由）。
//
// 覆盖：默认值、校验与裁剪、局部更新、B站 归属唯一（含抢过来）、原子写与写前备份、
// 坏 JSON 回落、头像文件名/魔数/大小、覆盖时删旧扩展名、ETag/304/Cache-Control、
// 未知角色/路径穿越/无头像、头像原始字节上传、响应不泄露路径。
// 全部用 os.tmpdir() 下的 genzai-* 夹具，不写 data/、不发网络请求（除本机临时 HTTP）。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  AVATAR_FILE_RE,
  AVATAR_MIMES,
  BILI_CONTROL_TAKEN,
  PROFILE_AVATAR_NOT_FOUND,
  PROFILE_AVATAR_TOO_LARGE,
  PROFILE_AVATAR_TYPE,
  PROFILE_ERRORS,
  PROFILE_INVALID,
  PROFILE_LIMITS,
  PROFILE_NOT_FOUND,
  QQ_ACCOUNT_INVALID,
  WECHAT_ACCOUNT_INVALID,
  avatarFileMime,
  avatarFileName,
  avatarMobilePath,
  avatarVersionOf,
  defaultProfile,
  isAllowedAvatarMime,
  magicMatches,
  mergeProfile,
  normalizeProfile,
  profilePublicSummary,
} from '../../../src/character-profile.js';
import { createCharacterProfileStore } from '../lib/character-profile-store.js';
import { createCharacterProfileHandlers } from '../lib/routes/character-profile.js';
import { json as sendJson, readBody } from '../lib/http-guard.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0x00, 0x00, 0x00]), Buffer.from('WEBPVP8 '), Buffer.from([0, 0, 0, 0])]);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-profile-'));
const charsDir = path.join(tmpRoot, 'characters');
const dirA = path.join(charsDir, 'char-a');
const dirB = path.join(charsDir, 'char-b');
for (const [dir, id, name] of [[dirA, 'char-a', '小鲸鱼'], [dirB, 'char-b', '大肥鱼']]) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'character.json'), JSON.stringify({ id, name }));
}
const characters = [
  { id: 'char-a', name: '小鲸鱼', dir: dirA },
  { id: 'char-b', name: '大肥鱼', dir: dirB },
];
const readJsonStub = (file, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};
const store = createCharacterProfileStore({
  listCharacters: () => characters,
  characterPaths: (id) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(String(id ?? ''))) throw new Error(`非法角色 id：${id}`);
    return { dir: path.join(charsDir, id) };
  },
  readJson: readJsonStub,
  log: () => {},
});

try {
  // ── 一、纯逻辑：默认值 / 校验 / 裁剪 ─────────────────────────────────────
  {
    const base = defaultProfile();
    ok(base.version === 1, '默认资料 version=1');
    ok(base.displayName === '' && base.signature === '', '默认昵称/签名为空（空昵称=用角色名）');
    ok(base.avatar === null, '默认没有头像（页面回退首字色块）');
    ok(base.qq.account === '' && base.bili.accountControl === false, '默认不挂 QQ、不占 B站 归属');
    ok(JSON.stringify(defaultProfile()) === JSON.stringify(defaultProfile()), 'defaultProfile 每次返回新对象且内容一致');

    const trimmed = normalizeProfile({ displayName: '  小  鲸  鱼  ' });
    ok(trimmed.ok === true && trimmed.profile.displayName === '小 鲸 鱼', '昵称去首尾空白/压连续空白');

    const ctrl = normalizeProfile({ displayName: '小\u0000鲸\u200b鱼' });
    ok(ctrl.ok === true && ctrl.profile.displayName === '小 鲸 鱼', '昵称去控制字符/零宽字符');

    const longName = normalizeProfile({ displayName: '名'.repeat(30) });
    eq(Array.from(longName.profile.displayName).length, PROFILE_LIMITS.displayNameChars, '昵称超过 20 字被裁剪到 20');

    const sig = normalizeProfile({ signature: '第一行\n第二行\r\n第三行\t尾巴' });
    ok(sig.ok === true && !/[\r\n\t]/.test(sig.profile.signature), '签名压成一行（不留换行/制表符）');
    ok(sig.profile.signature.includes('第一行 第二行 第三行 尾巴'), '签名换行变空格、内容不丢', sig.profile.signature);

    const longSig = normalizeProfile({ signature: '签'.repeat(100) });
    eq(Array.from(longSig.profile.signature).length, PROFILE_LIMITS.signatureChars, '签名超过 60 字被裁剪到 60');

    const qqOk = normalizeProfile({ qq: { account: '12345' } });
    ok(qqOk.ok === true && qqOk.profile.qq.account === '12345', 'QQ 号 5 位合法');
    const qqMax = normalizeProfile({ qq: { account: '123456789012' } });
    ok(qqMax.ok === true && qqMax.profile.qq.account === '123456789012', 'QQ 号 12 位合法');
    const qqShort = normalizeProfile({ qq: { account: '1234' } }, { strict: true });
    ok(qqShort.ok === false && qqShort.code === QQ_ACCOUNT_INVALID, 'QQ 号 4 位被拒（QQ_ACCOUNT_INVALID）', JSON.stringify(qqShort));
    ok(typeof qqShort.hint === 'string' && qqShort.hint.length > 0, 'QQ 号错误带可操作 hint');
    const qqLetters = normalizeProfile({ qq: { account: 'abcde' } }, { strict: true });
    ok(qqLetters.ok === false && qqLetters.code === QQ_ACCOUNT_INVALID, 'QQ 号带字母被拒');
    const qqLong = normalizeProfile({ qq: { account: '1234567890123' } }, { strict: true });
    ok(qqLong.ok === false && qqLong.code === QQ_ACCOUNT_INVALID, 'QQ 号 13 位被拒');
    const qqEmpty = normalizeProfile({ qq: { account: '' } }, { strict: true });
    ok(qqEmpty.ok === true && qqEmpty.profile.qq.account === '', 'QQ 号留空合法（不挂 QQ）');
    const qqBadLenient = normalizeProfile({ qq: { account: 'x1' } }, { strict: false });
    ok(qqBadLenient.ok === true && qqBadLenient.profile.qq.account === '', '读盘时非法 QQ 号静默回落空（不挡读取）');

    // P73-S5/S9：角色绑定微信小号（profile.wechat.account）——空=不绑定，合法 wxid 保留，脏值写请求报错。
    ok(base.wechat && base.wechat.account === '', '默认不绑定微信小号（wechat.account 为空）');
    const wechatOk = normalizeProfile({ qq: { account: '12345' }, wechat: { account: 'wxid_her_small_01' } }, { strict: true });
    ok(wechatOk.ok === true && wechatOk.profile.wechat.account === 'wxid_her_small_01', '合法微信小号 wxid 保存成功');
    const wechatEmpty = normalizeProfile({ wechat: { account: '' } }, { strict: true });
    ok(wechatEmpty.ok === true && wechatEmpty.profile.wechat.account === '', '微信小号留空合法（= 未绑定）');
    const wechatBad = normalizeProfile({ wechat: { account: ' wxid bad ' } }, { strict: true });
    ok(wechatBad.ok === false && wechatBad.code === WECHAT_ACCOUNT_INVALID, '非法微信小号被拒（WECHAT_ACCOUNT_INVALID）', JSON.stringify(wechatBad));
    ok(typeof wechatBad.hint === 'string' && wechatBad.hint.length > 0, '微信小号错误带可操作 hint');
    const wechatLong = normalizeProfile({ wechat: { account: 'w'.repeat(129) } }, { strict: true });
    ok(wechatLong.ok === false && wechatLong.code === WECHAT_ACCOUNT_INVALID, '微信小号超过 128 位被拒');
    const mergedWechat = mergeProfile(
      { ...defaultProfile(), qq: { account: '12345' }, bili: { accountControl: true }, wechat: { account: 'wxid_keep_me' } },
      { signature: '只改签名' },
      { strict: true },
    );
    ok(mergedWechat.ok === true && mergedWechat.profile.wechat.account === 'wxid_keep_me'
      && mergedWechat.profile.qq.account === '12345' && mergedWechat.profile.bili.accountControl === true,
    '局部更新不传 wechat 时保留绑定，也不动 QQ/B站 字段');
    const clearedWechat = mergeProfile(mergedWechat.profile, { wechat: { account: '' } }, { strict: true });
    ok(clearedWechat.ok === true && clearedWechat.profile.wechat.account === ''
      && clearedWechat.profile.qq.account === '12345' && clearedWechat.profile.bili.accountControl === true,
    '清空微信小号=解除绑定，QQ/B站 字段不受影响');

    const biliTrue = normalizeProfile({ bili: { accountControl: true } });
    ok(biliTrue.ok === true && biliTrue.profile.bili.accountControl === true, 'B站 归属 true 保留');
    const biliBad = normalizeProfile({ bili: { accountControl: 'yes' } }, { strict: true });
    ok(biliBad.ok === false && biliBad.code === PROFILE_INVALID, 'B站 归属非布尔被拒（PROFILE_INVALID）');

    const badType = normalizeProfile({ displayName: { text: 'x' } }, { strict: true });
    ok(badType.ok === false && badType.code === PROFILE_INVALID, '昵称不是文字被拒');
    const notObject = normalizeProfile('oops', { strict: true });
    ok(notObject.ok === false && notObject.code === PROFILE_INVALID, '资料不是对象被拒');
    const lenientNotObject = normalizeProfile('oops', { strict: false });
    ok(lenientNotObject.ok === true && lenientNotObject.profile.displayName === '', '读盘时非对象回落默认值');

    const validAvatar = { file: 'avatar.png', mime: 'image/png', bytes: 16, sha256: 'a'.repeat(64), at: '2026-12-08T00:00:00.000Z' };
    const withAvatar = normalizeProfile({ avatar: validAvatar });
    ok(withAvatar.ok === true && withAvatar.profile.avatar && withAvatar.profile.avatar.file === 'avatar.png', '合法头像元数据保留');
    const badAvatarFile = normalizeProfile({ avatar: { ...validAvatar, file: '../avatar.png' } });
    ok(badAvatarFile.ok === true && badAvatarFile.profile.avatar === null, '头像文件名带路径被当无头像');
    const badAvatarMime = normalizeProfile({ avatar: { ...validAvatar, mime: 'image/gif' } });
    ok(badAvatarMime.ok === true && badAvatarMime.profile.avatar === null, '头像 MIME 不接受 GIF');
    const badAvatarSha = normalizeProfile({ avatar: { ...validAvatar, sha256: 'xyz' } });
    ok(badAvatarSha.ok === true && badAvatarSha.profile.avatar === null, '头像 sha256 非法被当无头像');

    const merged = mergeProfile({ ...defaultProfile(), displayName: '旧昵称' }, { signature: '新签名' }, { strict: true });
    ok(merged.ok === true && merged.profile.displayName === '旧昵称' && merged.profile.signature === '新签名', '局部更新只改传了的字段');
    const mergedQq = mergeProfile(merged.profile, { qq: { account: '98765' } }, { strict: true });
    ok(mergedQq.ok === true && mergedQq.profile.qq.account === '98765' && mergedQq.profile.signature === '新签名', '局部更新 qq 不动其它字段');
    const mergedEmpty = mergeProfile(merged.profile, {}, { strict: true });
    ok(mergedEmpty.ok === true, '空 patch 合法（等于不改）');
    const mergedBad = mergeProfile(merged.profile, { qq: { account: '12' } }, { strict: true });
    ok(mergedBad.ok === false && mergedBad.code === QQ_ACCOUNT_INVALID, '局部更新里的非法 QQ 号被拒');

    eq(avatarFileName('image/png'), 'avatar.png', 'PNG → avatar.png');
    eq(avatarFileName('image/jpeg'), 'avatar.jpg', 'JPEG → avatar.jpg');
    eq(avatarFileName('image/webp'), 'avatar.webp', 'WebP → avatar.webp');
    eq(avatarFileName('image/gif'), '', 'GIF 没有头像文件名');
    eq(avatarFileMime('avatar.webp'), 'image/webp', 'avatar.webp → image/webp');
    eq(avatarFileMime('avatar.gif'), '', 'avatar.gif 不认');
    eq(avatarFileMime('photo.png'), '', '只认 avatar.* 固定文件名');
    ok(AVATAR_FILE_RE.test('avatar.jpg') && !AVATAR_FILE_RE.test('avatar.jpeg'), '头像扩展名只有 png/jpg/webp（没有 jpeg）');
    ok(isAllowedAvatarMime('image/png') && isAllowedAvatarMime('IMAGE/JPEG') === true && !isAllowedAvatarMime('image/svg+xml'), '头像 MIME 白名单');
    ok(AVATAR_MIMES.length === 3, '头像 MIME 白名单正好三种');

    ok(magicMatches('image/png', PNG), 'PNG 魔数匹配');
    ok(magicMatches('image/jpeg', JPEG), 'JPEG 魔数匹配');
    ok(magicMatches('image/webp', WEBP), 'WebP 魔数匹配');
    ok(!magicMatches('image/png', JPEG), 'PNG 声明 + JPEG 字节不匹配');
    ok(!magicMatches('image/jpeg', PNG), 'JPEG 声明 + PNG 字节不匹配');
    ok(!magicMatches('image/png', Buffer.from([0x89, 0x50])), '字节太短不匹配');
    ok(!magicMatches('image/gif', Buffer.from('GIF89a')), '不支持的类型一律不匹配');
    ok(!magicMatches('image/png', null), '没有字节一律不匹配');

    const version = avatarVersionOf({ avatar: validAvatar });
    eq(version, 'a'.repeat(12), '头像版本号取 sha256 前 12 位');
    eq(avatarVersionOf(null), '', '没有资料没有版本号');
    ok(avatarMobilePath('char-a', { avatar: validAvatar }) === `/m/avatar/char-a?v=${'a'.repeat(12)}`, '手机头像地址带版本号');
    ok(avatarMobilePath('char-a', defaultProfile()) === '/m/avatar/char-a', '没有头像时手机地址不带 v');

    const summary = profilePublicSummary({ displayName: '对外名', signature: '签名', avatar: validAvatar }, '角色名');
    ok(summary.displayName === '对外名' && summary.signature === '签名' && summary.hasAvatar === true, '公开摘要给昵称/签名/有没有头像');
    const summaryFallback = profilePublicSummary(defaultProfile(), '角色名');
    ok(summaryFallback.displayName === '角色名', '对外昵称为空时摘要用角色名');
    ok(!('qq' in summary) && !('bili' in summary), '公开摘要不含 QQ/B站（手机只读字段白名单）');
    ok(PROFILE_ERRORS.NOT_FOUND === PROFILE_NOT_FOUND && PROFILE_ERRORS.BILI_TAKEN === BILI_CONTROL_TAKEN, '错误码常量表与具名常量一致');
  }

  // ── 二、磁盘仓：默认值 / 读写 / 备份 / 原子写 ────────────────────────────
  {
    const first = store.read('char-a');
    ok(first.ok === true && first.profile.displayName === '', '没有 profile.json 时返回默认资料');
    ok(!fs.existsSync(path.join(dirA, 'profile.json')), '只读不创建 profile.json（data/ 不为默认值写文件）');
    ok(first.hasAvatar === false && first.avatarUrl === '', '没有头像时 hasAvatar=false、avatarUrl 为空');

    const before = fs.readdirSync(dirA);
    const saved = store.save('char-a', { displayName: '对外昵称', signature: '第一句签名', qq: { account: '12345' } });
    ok(saved.ok === true, '保存资料成功', JSON.stringify(saved));
    ok(fs.existsSync(path.join(dirA, 'profile.json')), '保存后 profile.json 落盘');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dirA, 'profile.json'), 'utf8'));
    ok(onDisk.displayName === '对外昵称' && onDisk.qq.account === '12345', '磁盘上的字段正确');
    ok(typeof onDisk.updatedAt === 'string' && onDisk.updatedAt.length >= 10, '保存写 updatedAt');
    ok(!fs.readdirSync(dirA).some((name) => name.endsWith('.tmp')), '原子写没留 .tmp 临时文件（首次写）');
    ok(fs.readdirSync(dirA).length > before.length, '首次保存新增文件');

    const second = store.save('char-a', { signature: '改过的签名' });
    ok(second.ok === true && second.profile.signature === '改过的签名' && second.profile.displayName === '对外昵称', '第二次保存是局部更新（昵称没丢）');
    const listed = store.list();
    ok(Array.isArray(listed) && listed.length === 2, 'store.list 列出名册里全部角色');
    const listedA = listed.find((item) => item.id === 'char-a');
    ok(listedA && listedA.displayName === '对外昵称' && listedA.hasAvatar === false, '列表摘要带对外昵称/有没有头像');
    ok(typeof listedA.avatarUrl === 'string' && listedA.biliAccountControl === false, '列表摘要带 avatarUrl/B站 归属');
    const backupDir = path.join(dirA, 'backups');
    ok(fs.existsSync(backupDir), '写前备份目录 backups/ 存在');
    const profileBackups = fs.readdirSync(backupDir).filter((name) => name.startsWith('profile-'));
    ok(profileBackups.length >= 1, '覆盖前备份了旧 profile.json');
    const backupJson = JSON.parse(fs.readFileSync(path.join(backupDir, profileBackups[0]), 'utf8'));
    ok(backupJson.signature === '第一句签名', '备份里是覆盖前的内容');
    ok(!fs.readdirSync(dirA).some((name) => name.endsWith('.tmp')), '第二次保存也没留 .tmp');

    fs.writeFileSync(path.join(dirB, 'profile.json'), '{ 这不是 JSON');
    const corrupt = store.read('char-b');
    ok(corrupt.ok === true && corrupt.corrupt === true && corrupt.profile.displayName === '', '坏 JSON 当默认资料读，并标 corrupt（不抛 500）');
    const healed = store.save('char-b', { displayName: '修好了' });
    ok(healed.ok === true && JSON.parse(fs.readFileSync(path.join(dirB, 'profile.json'), 'utf8')).displayName === '修好了', '坏文件保存后被重写成合法 JSON');
  }

  // ── 三、B站 归属唯一 ─────────────────────────────────────────────────────
  {
    const a = store.save('char-a', { bili: { accountControl: true } });
    ok(a.ok === true && a.profile.bili.accountControl === true, 'A 设 B站 归属成功（没人占）');
    const b = store.save('char-b', { bili: { accountControl: true } });
    ok(b.ok === false && b.code === BILI_CONTROL_TAKEN, 'B 再设同一个 B站 归属被拒（BILI_CONTROL_TAKEN）', JSON.stringify(b));
    ok(b.status === 409, 'B站 冲突状态码 409');
    ok(b.owner && b.owner.id === 'char-a' && b.owner.name === '小鲸鱼', '冲突回执带占用者 id/名字');
    ok(typeof b.error === 'string' && b.error.includes('小鲸鱼'), '冲突 error 里写清是谁管着（不用点页面也知道）');
    const bFalse = store.save('char-b', { bili: { accountControl: false } });
    ok(bFalse.ok === true, 'B站 归属设 false 不报错');
    const bNoBili = store.save('char-b', { displayName: '不改归属' });
    ok(bNoBili.ok === true && bNoBili.profile.bili.accountControl === false, '只改昵称不触发 B站 冲突');
    const takeover = store.save('char-b', { bili: { accountControl: true } }, { takeover: true });
    ok(takeover.ok === true && takeover.profile.bili.accountControl === true, '二次确认 takeover:true 后能抢过来');
    // P59-R13：抢过来时旧主人必须被取消勾选，保证「唯一操控权」不是靠页面不显示。
    ok(store.read('char-a').profile.bili.accountControl === false, '抢走后 A 的 B站 归属被自动取消（唯一）');
    const aAgain = store.save('char-a', { bili: { accountControl: true } });
    ok(aAgain.ok === false && aAgain.code === BILI_CONTROL_TAKEN && aAgain.owner.id === 'char-b', '抢走后原角色再设被拒（归属已换手）');
    store.save('char-a', { bili: { accountControl: false } });
    store.save('char-b', { bili: { accountControl: false } });
    ok(store.read('char-a').profile.bili.accountControl === false && store.read('char-b').profile.bili.accountControl === false, '两个角色都能设回 false（回滚路径）');
  }

  // ── 四、头像写入 / 读取 / 覆盖删旧扩展名 ─────────────────────────────────
  {
    const noAvatar = store.readAvatar('char-a');
    ok(noAvatar.ok === false && noAvatar.code === PROFILE_AVATAR_NOT_FOUND, '没有头像时 readAvatar 回 PROFILE_AVATAR_NOT_FOUND');

    const wrongType = store.writeAvatar('char-a', { bytes: PNG, mime: 'image/gif' });
    ok(wrongType.ok === false && wrongType.code === PROFILE_AVATAR_TYPE && wrongType.status === 415, '写头像：MIME 不在白名单被拒 415');
    const wrongMagic = store.writeAvatar('char-a', { bytes: JPEG, mime: 'image/png' });
    ok(wrongMagic.ok === false && wrongMagic.code === PROFILE_AVATAR_TYPE, '写头像：魔数与 content-type 不一致被拒');
    const empty = store.writeAvatar('char-a', { bytes: Buffer.alloc(0), mime: 'image/png' });
    ok(empty.ok === false && empty.code === PROFILE_AVATAR_TYPE, '写头像：空文件被拒');
    const tooBig = store.writeAvatar('char-a', { bytes: Buffer.concat([PNG, Buffer.alloc(PROFILE_LIMITS.avatarBytes)]), mime: 'image/png' });
    ok(tooBig.ok === false && tooBig.code === PROFILE_AVATAR_TOO_LARGE && tooBig.status === 413, '写头像：超过 2MB 被拒 413');

    const written = store.writeAvatar('char-a', { bytes: PNG, mime: 'image/png' });
    ok(written.ok === true && written.avatar?.file === 'avatar.png', '写头像成功（固定文件名 avatar.png）', JSON.stringify(written));
    ok(written.avatar.bytes === PNG.length && /^[0-9a-f]{64}$/.test(written.avatar.sha256), '头像元数据带字节数与 sha256');
    ok(written.avatar.sha256 === crypto.createHash('sha256').update(PNG).digest('hex'), 'sha256 与字节一致');
    ok(fs.readFileSync(path.join(dirA, 'avatar.png')).equals(PNG), '头像字节落盘逐字节一致');
    const profileAfter = JSON.parse(fs.readFileSync(path.join(dirA, 'profile.json'), 'utf8'));
    ok(profileAfter.avatar && profileAfter.avatar.file === 'avatar.png' && profileAfter.avatar.mime === 'image/png', 'profile.json 记了头像元数据');
    ok(store.read('char-a').hasAvatar === true, '读资料 hasAvatar=true');
    ok(store.read('char-a').avatarUrl.includes('/character-avatar?id=char-a'), '桌面头像地址指向 character-avatar');

    const read = store.readAvatar('char-a');
    ok(read.ok === true && read.mime === 'image/png' && read.size === PNG.length, 'readAvatar 回头像 MIME/大小');
    ok(read.etag === `"${written.avatar.sha256}"`, 'ETag 就是 sha256（带引号）');
    ok(fs.readFileSync(read.file).equals(PNG), 'readAvatar 的文件就是刚上传的那张');

    const replaced = store.writeAvatar('char-a', { bytes: WEBP, mime: 'image/webp' });
    ok(replaced.ok === true && replaced.avatar.file === 'avatar.webp', '换成 WebP 成功');
    ok(!fs.existsSync(path.join(dirA, 'avatar.png')), '覆盖时删掉了旧扩展名 avatar.png');
    ok(store.readAvatar('char-a').mime === 'image/webp', '读到的头像变成 WebP');
    const avatarBackups = fs.readdirSync(path.join(dirA, 'backups')).filter((name) => name.startsWith('avatar-'));
    ok(avatarBackups.some((name) => name.endsWith('.png')), '覆盖前备份了旧头像（backups/avatar-*.png）');

    const unknown = store.writeAvatar('char-zz', { bytes: PNG, mime: 'image/png' });
    ok(unknown.ok === false && unknown.code === PROFILE_NOT_FOUND, '未知角色写头像回 PROFILE_NOT_FOUND');
    const traversal = store.read('../../etc/passwd');
    ok(traversal.ok === false && traversal.code === PROFILE_NOT_FOUND, '路径穿越 id 被当未知角色');
    const traversalAvatar = store.readAvatar('..\\..\\secret');
    ok(traversalAvatar.ok === false && traversalAvatar.code === PROFILE_NOT_FOUND, '头像 id 带反斜杠/上跳被拒');

    // profile 指着目录外 / 不存在的文件 → 当没有头像。
    fs.writeFileSync(path.join(dirA, 'profile.json'), JSON.stringify({ ...profileAfter, avatar: { ...profileAfter.avatar, file: 'avatar.png' } }));
    fs.rmSync(path.join(dirA, 'avatar.webp'), { force: true });
    const gone = store.readAvatar('char-a');
    ok(gone.ok === false && gone.code === PROFILE_AVATAR_NOT_FOUND, '头像文件被删后 readAvatar 回 NOT_FOUND');
    const profileOutside = JSON.parse(fs.readFileSync(path.join(dirA, 'profile.json'), 'utf8'));
    profileOutside.avatar = { file: '../evil.png', mime: 'image/png', bytes: 10, sha256: 'a'.repeat(64), at: '' };
    fs.writeFileSync(path.join(dirA, 'profile.json'), JSON.stringify(profileOutside));
    ok(store.read('char-a').profile.avatar === null, 'profile 里指向目录外的头像被当无头像');

    // 重新放一张，供 HTTP 段用。
    store.writeAvatar('char-a', { bytes: PNG, mime: 'image/png' });
    const removed = store.removeAvatar('char-a');
    ok(removed.ok === true && removed.hasAvatar === false, '移除头像后 hasAvatar=false');
    ok(!fs.existsSync(path.join(dirA, 'avatar.png')), '移除头像删掉了文件');
    ok(store.removeAvatar('char-a').ok === true, '重复移除头像幂等（不报错）');
  }

  // ── 五、桌面 HTTP 路由 ───────────────────────────────────────────────────
  {
    const handlers = createCharacterProfileHandlers({ store, json: sendJson, readBody, pluginLog: () => {} });
    const handleRequest = (req, res) => {
      let url;
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); } catch { res.statusCode = 400; res.end('{}'); return; }
      const pathname = url.pathname;
      if (pathname === '/character-profile') { void handlers.profile(req, res, url); return; }
      if (pathname === '/character-avatar') { void handlers.avatar(req, res, url); return; }
      res.statusCode = 404;
      res.end('{}');
    };
    // 用固定候选端口（避开 undici 的 blocked port，例如 Windows 动态端口从 6000 起时 listen(0) 会踩到）。
    let server = null;
    for (let port = 47831; port <= 47860 && !server; port += 1) {
      const candidate = http.createServer(handleRequest);
      const okListen = await new Promise((resolve) => {
        candidate.once('error', () => resolve(false));
        candidate.listen(port, '127.0.0.1', () => resolve(true));
      });
      if (okListen) server = candidate;
      else { try { candidate.close(); } catch {} }
    }
    if (!server) throw new Error('测试用本机端口都被占了（47831–47860）');
    const base = `http://127.0.0.1:${server.address().port}`;
    const getJson = async (suffix) => {
      const response = await fetch(`${base}${suffix}`);
      let body = null;
      try { body = await response.json(); } catch {}
      return { status: response.status, body, text: JSON.stringify(body ?? '') };
    };
    const postJson = async (suffix, body) => {
      const response = await fetch(`${base}${suffix}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      let parsed = null;
      try { parsed = await response.json(); } catch {}
      return { status: response.status, body: parsed, text: JSON.stringify(parsed ?? '') };
    };

    try {
      store.save('char-a', { displayName: '', signature: '', qq: { account: '' }, bili: { accountControl: false } });
      const get = await getJson('/character-profile?id=char-a');
      ok(get.status === 200 && get.body.ok === true, 'GET 资料 200');
      ok(get.body.id === 'char-a' && get.body.name === '小鲸鱼', 'GET 资料带角色 id/名字');
      ok(get.body.profile && typeof get.body.profile === 'object' && get.body.profile.version === 1, 'GET 资料回 profile 对象');
      ok(!get.text.includes(tmpRoot) && !get.text.includes('characters'), 'GET 资料不回绝对路径/目录名');

      const all = await getJson('/character-profile?all=1');
      ok(all.status === 200 && Array.isArray(all.body.characters) && all.body.characters.length === 2, 'GET ?all=1 列出全部角色摘要');
      ok(all.body.characters.every((row) => typeof row.avatarUrl === 'string' && typeof row.hasAvatar === 'boolean'), '?all=1 每行都有 avatarUrl/hasAvatar');
      ok(!all.text.includes(tmpRoot), '?all=1 不回绝对路径');

      const unknown = await getJson('/character-profile?id=nope-1');
      ok(unknown.status === 404 && unknown.body.code === PROFILE_NOT_FOUND, 'GET 未知角色 404 PROFILE_NOT_FOUND');
      const noId = await getJson('/character-profile');
      ok(noId.status === 404 && noId.body.code === PROFILE_NOT_FOUND, 'GET 不带 id 也是 404（不列举）');

      const saved = await postJson('/character-profile', { action: 'save', id: 'char-a', patch: { displayName: '手机里看到的名字', signature: '签名一句', qq: { account: '12345' } } });
      ok(saved.status === 200 && saved.body.ok === true, 'POST save 200', saved.text);
      ok(saved.body.profile.displayName === '手机里看到的名字' && saved.body.profile.qq.account === '12345', 'POST save 落盘并回新资料');
      ok(typeof saved.body.avatarUrl === 'string', 'POST save 回 avatarUrl（没有头像时为空串）');

      const badQq = await postJson('/character-profile', { action: 'save', id: 'char-a', patch: { qq: { account: '12' } } });
      ok(badQq.status === 400 && badQq.body.code === QQ_ACCOUNT_INVALID, 'POST save 非法 QQ 号 400 QQ_ACCOUNT_INVALID');
      const badAction = await postJson('/character-profile', { action: 'drop', id: 'char-a' });
      ok(badAction.status === 400 && badAction.body.code === 'PROFILE_ACTION', 'POST 未知 action 400');
      const noTarget = await postJson('/character-profile', { action: 'save', patch: { displayName: 'x' } });
      ok(noTarget.status === 400 && noTarget.body.code === PROFILE_INVALID, 'POST 缺 id 400');
      const method = await fetch(`${base}/character-profile`, { method: 'DELETE' });
      ok(method.status === 405, 'GET/POST 之外的方法 405');

      const conflictA = await postJson('/character-profile', { action: 'save', id: 'char-a', patch: { bili: { accountControl: true } } });
      ok(conflictA.status === 200, 'A 设 B站 归属 200');
      const conflictB = await postJson('/character-profile', { action: 'save', id: 'char-b', patch: { bili: { accountControl: true } } });
      ok(conflictB.status === 409 && conflictB.body.code === BILI_CONTROL_TAKEN, 'B 抢同一个 B站 归属 409');
      ok(conflictB.body.owner?.name === '小鲸鱼', '409 回执带占用者名字');
      const takeover = await postJson('/character-profile', { action: 'save', id: 'char-b', patch: { bili: { accountControl: true } }, takeover: true });
      ok(takeover.status === 200 && takeover.body.profile.bili.accountControl === true, 'takeover:true 后 200');
      await postJson('/character-profile', { action: 'save', id: 'char-a', patch: { bili: { accountControl: false } } });
      await postJson('/character-profile', { action: 'save', id: 'char-b', patch: { bili: { accountControl: false } } });

      const noAvatar = await getJson('/character-avatar?id=char-a');
      ok(noAvatar.status === 404 && noAvatar.body.code === PROFILE_AVATAR_NOT_FOUND, '没有头像时 GET 头像 404');

      const wrongType = await fetch(`${base}/character-avatar?id=char-a`, {
        method: 'POST', headers: { 'content-type': 'image/gif' }, body: PNG,
      });
      ok(wrongType.status === 415, 'POST 头像：content-type 不是三种图之一 → 415');
      const wrongMagicRes = await fetch(`${base}/character-avatar?id=char-a`, {
        method: 'POST', headers: { 'content-type': 'image/png' }, body: JPEG,
      });
      ok(wrongMagicRes.status === 415, 'POST 头像：字节魔数不匹配 → 415');
      const tooBigRes = await fetch(`${base}/character-avatar?id=char-a`, {
        method: 'POST', headers: { 'content-type': 'image/png' }, body: Buffer.concat([PNG, Buffer.alloc(PROFILE_LIMITS.avatarBytes)]),
      });
      ok(tooBigRes.status === 413, 'POST 头像：超过 2MB → 413');
      const bigBody = await tooBigRes.json();
      ok(bigBody.code === PROFILE_AVATAR_TOO_LARGE, '413 回 PROFILE_AVATAR_TOO_LARGE');

      const upload = await fetch(`${base}/character-avatar?id=char-a`, {
        method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG,
      });
      const uploadBody = await upload.json();
      ok(upload.status === 200 && uploadBody.ok === true, 'POST 头像成功 200', JSON.stringify(uploadBody));
      ok(uploadBody.avatar.file === 'avatar.png' && uploadBody.avatar.mime === 'image/png', '上传回执带头像文件名/MIME');
      ok(uploadBody.avatarUrl.includes('/character-avatar?id=char-a'), '上传回执带桌面头像地址');

      const avatarRes = await fetch(`${base}/character-avatar?id=char-a`);
      const avatarBytes = Buffer.from(await avatarRes.arrayBuffer());
      ok(avatarRes.status === 200 && avatarBytes.equals(PNG), 'GET 头像 200 且字节一致');
      ok(String(avatarRes.headers.get('content-type')).startsWith('image/png'), '头像 Content-Type 按 profile.mime');
      eq(avatarRes.headers.get('cache-control'), 'private, max-age=300', '头像 Cache-Control：private, max-age=300');
      const etag = avatarRes.headers.get('etag');
      ok(/^"[0-9a-f]{64}"$/.test(String(etag)), '头像 ETag 是 "sha256"');
      const cached = await fetch(`${base}/character-avatar?id=char-a`, { headers: { 'if-none-match': String(etag) } });
      ok(cached.status === 304 && (await cached.text()) === '', 'If-None-Match 命中 → 304 无 body');
      const headRes = await fetch(`${base}/character-avatar?id=char-a`, { method: 'HEAD' });
      ok(headRes.status === 200 && Number(headRes.headers.get('content-length')) === PNG.length, 'HEAD 头像有 Content-Length、无 body');
      ok((await headRes.text()) === '', 'HEAD 响应体为空');

      const avatarUnknown = await getJson('/character-avatar?id=nope-2');
      ok(avatarUnknown.status === 404 && avatarUnknown.body.code === PROFILE_AVATAR_NOT_FOUND, 'GET 未知角色头像 404');
      const avatarTraversal = await getJson('/character-avatar?id=' + encodeURIComponent('../char-a/avatar'));
      ok(avatarTraversal.status === 404, 'GET 头像路径穿越 404');
      const avatarMethod = await fetch(`${base}/character-avatar?id=char-a`, { method: 'PUT' });
      ok(avatarMethod.status === 405, '头像只收 GET/HEAD/POST（PUT 405）');

      const removedHttp = await postJson('/character-profile', { action: 'remove-avatar', id: 'char-a' });
      ok(removedHttp.status === 200 && removedHttp.body.ok === true && removedHttp.body.hasAvatar === false, 'POST remove-avatar 200 且 hasAvatar=false');
      ok(!fs.existsSync(path.join(dirA, 'avatar.png')), 'remove-avatar 真的删掉了文件');
      ok((await getJson('/character-avatar?id=char-a')).status === 404, '移除后头像 404（页面回退首字）');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-character-profile 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-character-profile 通过');
