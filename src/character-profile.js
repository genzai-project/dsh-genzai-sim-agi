/**
 * @file src/character-profile.js
 * @role P59-R3：角色「对外资料」纯逻辑（默认值 / 校验 / 裁剪 / 局部更新 / 头像文件名 / 魔数 / 错误码）。
 *       没有 fs、没有网络、没有时间依赖（`updatedAt` 由调用方传入），网关与桌面都能用。
 * @exports PROFILE_VERSION, PROFILE_LIMITS, PROFILE_ERRORS, PROFILE_NOT_FOUND, PROFILE_INVALID,
 *          PROFILE_AVATAR_TYPE, PROFILE_AVATAR_TOO_LARGE, PROFILE_AVATAR_NOT_FOUND,
 *          BILI_CONTROL_TAKEN, QQ_ACCOUNT_INVALID,
 *          defaultProfile, normalizeProfile, mergeProfile, avatarFileName, avatarFileMime,
 *          isAllowedAvatarMime, magicMatches, avatarVersionOf, avatarApiPath, avatarMobilePath,
 *          profilePublicSummary
 * @depends 无（纯 JS；不 import node:*，浏览器侧/测试都能直接引）。
 * @ai 改这里前：① 这是**唯一**的资料字段口径，路由/桌面/手机都从它取，别在别处再写一份校验；
 *     ② 签名只留一行、昵称 ≤20 字、QQ 号 5–12 位数字（空=不挂），`bili.accountControl` 是否唯一
 *        由宿主跨角色扫描（本文件不知道有哪些角色）；
 *     ③ 头像只认 png/jpg/webp + 魔数，文件名固定 `avatar.<ext>`，绝不接受调用方给路径；
 *     ④ 失败一律 `{ok:false, code, error, hint}`，文案中文、说清下一步。
 */

/** 资料 schema 版本（以后加字段先升它，读旧文件按缺省补）。 */
export const PROFILE_VERSION = 1;

/** 字段上限：与计划 §2.4 / §5.1 一致。 */
export const PROFILE_LIMITS = Object.freeze({
  displayNameChars: 20,
  signatureChars: 60,
  qqAccountMin: 5,
  qqAccountMax: 12,
  avatarBytes: 2 * 1024 * 1024,
  profileFileBytes: 64 * 1024,
  backups: 20,
});

/** 非 2xx 的错误码（统一 `{ok:false, code, error, hint}` 里的 code）。 */
export const PROFILE_NOT_FOUND = 'PROFILE_NOT_FOUND';
export const PROFILE_INVALID = 'PROFILE_INVALID';
export const PROFILE_AVATAR_TYPE = 'PROFILE_AVATAR_TYPE';
export const PROFILE_AVATAR_TOO_LARGE = 'PROFILE_AVATAR_TOO_LARGE';
export const PROFILE_AVATAR_NOT_FOUND = 'PROFILE_AVATAR_NOT_FOUND';
export const BILI_CONTROL_TAKEN = 'BILI_CONTROL_TAKEN';
export const QQ_ACCOUNT_INVALID = 'QQ_ACCOUNT_INVALID';
// P73-S5：角色绑定她自己的微信小号（profile.wechat.account）；与 src/wechat/key.js 的段规则同源。
export const WECHAT_ACCOUNT_INVALID = 'WECHAT_ACCOUNT_INVALID';

export const PROFILE_ERRORS = Object.freeze({
  NOT_FOUND: PROFILE_NOT_FOUND,
  INVALID: PROFILE_INVALID,
  AVATAR_TYPE: PROFILE_AVATAR_TYPE,
  AVATAR_TOO_LARGE: PROFILE_AVATAR_TOO_LARGE,
  AVATAR_NOT_FOUND: PROFILE_AVATAR_NOT_FOUND,
  BILI_TAKEN: BILI_CONTROL_TAKEN,
  QQ_INVALID: QQ_ACCOUNT_INVALID,
  WECHAT_INVALID: WECHAT_ACCOUNT_INVALID,
});

/** 头像：只认这三种 MIME；文件名固定 `avatar.<ext>`（同目录，不再拼任何子路径）。 */
export const AVATAR_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
const AVATAR_EXT_BY_MIME = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
});
const AVATAR_MIME_BY_EXT = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
});
/** `avatar.<png|jpg|webp>`：唯一允许出现在角色目录里的头像文件名。 */
export const AVATAR_FILE_RE = /^avatar\.(png|jpg|webp)$/;
export const QQ_ACCOUNT_RE = /^\d{5,12}$/;
/** 微信小号 id：与 src/wechat/key.js 的段规则一致（1–128 位，字母/数字/下划线开头，可含 . @ + -）。 */
export const WECHAT_ACCOUNT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** 去掉控制字符/零宽字符；签名还要把换行压成空格（手机列表只有一行）。 */
function cleanText(value, max, { oneLine = false } = {}) {
  let text = String(value ?? '');
  if (oneLine) text = text.replace(/[\r\n\t\f\v\u2028\u2029]+/g, ' ');
  text = text
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(text);
  if (chars.length > max) return chars.slice(0, max).join('');
  return text;
}

function errorOf(code, error, hint) {
  return { ok: false, code, error, hint };
}

/** 默认资料（没有任何 profile.json 时手机/桌面看到的就是它）。 */
export function defaultProfile() {
  return {
    version: PROFILE_VERSION,
    displayName: '',
    signature: '',
    avatar: null,
    qq: { account: '' },
    wechat: { account: '' },
    bili: { accountControl: false },
    updatedAt: '',
  };
}

/** 头像对象归一：文件必须是 `avatar.<ext>`、MIME 与扩展名一致、大小/sha256 合法；否则 null。 */
function normalizeAvatar(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const file = String(raw.file ?? '').trim();
  if (!AVATAR_FILE_RE.test(file)) return null;
  const ext = file.slice('avatar.'.length);
  const mime = String(raw.mime ?? '').trim().toLowerCase();
  if (AVATAR_MIME_BY_EXT[ext] !== mime) return null;
  const bytes = Number(raw.bytes);
  if (!Number.isInteger(bytes) || bytes <= 0 || bytes > PROFILE_LIMITS.avatarBytes) return null;
  const sha256 = String(raw.sha256 ?? '').trim().toLowerCase();
  if (!SHA256_RE.test(sha256)) return null;
  const at = String(raw.at ?? '').trim().slice(0, 40);
  return { file, mime, bytes, sha256, at };
}

function normalizeQq(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { account: '' };
  return { account: String(raw.account ?? '').trim() };
}

/** 微信小号绑定：只读 account 字符串（空=不挂微信）；校验在 normalizeProfile 里做。 */
function normalizeWechat(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { account: '' };
  return { account: String(raw.account ?? '').trim() };
}

function normalizeBili(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { accountControl: false };
  return { accountControl: raw.accountControl === true || raw.accountControl === 'true' };
}

/**
 * 校验 + 裁剪。
 * @param {object} raw 读盘/请求里的资料
 * @param {{strict?:boolean, now?:string, avatar?:object|null}} [options]
 *   `strict:true`（写请求）遇到非法 QQ 号/类型错误 → 返回 `{ok:false, code, error, hint}`；
 *   `strict:false`（读盘/旧文件）一律尽量救回来：非法字段回落默认值，绝不让读资料失败。
 * @returns {{ok:true, profile:object, dropped:string[]}|{ok:false, code:string, error:string, hint:string}}
 */
export function normalizeProfile(raw, options = {}) {
  const strict = options.strict === true;
  const dropped = [];
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) return errorOf(PROFILE_INVALID, '资料格式不对：应该是一个对象', '刷新页面后重试；持续失败看插件日志');
    return { ok: true, profile: defaultProfile(), dropped: ['*'] };
  }

  const rawName = raw.displayName;
  const rawSignature = raw.signature;
  for (const [field, value] of [['displayName', rawName], ['signature', rawSignature]]) {
    if (value !== undefined && value !== null && typeof value !== 'string' && typeof value !== 'number') {
      dropped.push(field);
      if (strict) return errorOf(PROFILE_INVALID, `${field === 'displayName' ? '对外昵称' : '签名'}必须是文字`, '改成一句话再保存');
    }
  }
  const displayName = cleanText(rawName, PROFILE_LIMITS.displayNameChars);
  const signature = cleanText(rawSignature, PROFILE_LIMITS.signatureChars, { oneLine: true });

  const rawQq = normalizeQq(raw.qq);
  let account = rawQq.account;
  if (account && !QQ_ACCOUNT_RE.test(account)) {
    if (strict) {
      return errorOf(
        QQ_ACCOUNT_INVALID,
        `QQ 号要 5–12 位数字（现在是「${Array.from(account).slice(0, 20).join('')}」）`,
        '只填数字；这个角色暂时不挂 QQ 就留空',
      );
    }
    dropped.push('qq.account');
    account = '';
  }
  if (!account) account = '';

  // P73-S5：微信小号绑定（空=不挂微信；非法值读盘静默回落空，写请求报 WECHAT_ACCOUNT_INVALID）。
  const rawWechat = normalizeWechat(raw.wechat);
  let wechatAccount = rawWechat.account;
  if (wechatAccount && !WECHAT_ACCOUNT_RE.test(wechatAccount)) {
    if (strict) {
      return errorOf(
        WECHAT_ACCOUNT_INVALID,
        `微信小号 id 要 1–128 位（字母/数字/下划线开头，可含 . @ + -）；现在是「${Array.from(wechatAccount).slice(0, 20).join('')}」`,
        '填 ta 自己的微信小号 wxid；这个角色暂时不挂微信就留空',
      );
    }
    dropped.push('wechat.account');
    wechatAccount = '';
  }
  if (!wechatAccount) wechatAccount = '';

  const bili = normalizeBili(raw.bili);
  if (raw.bili !== undefined && raw.bili !== null
    && (typeof raw.bili !== 'object' || Array.isArray(raw.bili)
      || (raw.bili.accountControl !== undefined && typeof raw.bili.accountControl !== 'boolean'))) {
    dropped.push('bili.accountControl');
    if (strict) return errorOf(PROFILE_INVALID, 'B站 归属标记必须是勾选状态', '刷新页面后重新勾选');
  }

  const avatar = normalizeAvatar(raw.avatar);
  if (raw.avatar !== undefined && raw.avatar !== null && !avatar) dropped.push('avatar');

  const updatedAt = raw.updatedAt === undefined
    ? String(options.now ?? '')
    : String(raw.updatedAt ?? '').slice(0, 40);

  return {
    ok: true,
    dropped,
    profile: {
      version: PROFILE_VERSION,
      displayName,
      signature,
      avatar,
      qq: { account },
      wechat: { account: wechatAccount },
      bili,
      updatedAt,
    },
  };
}

/**
 * 局部更新：只覆盖 patch 里出现的字段（`qq`/`bili` 内部按键合并，其它字段整体替换）。
 * avatar 不走这里（只能通过头像上传接口写）；保留 current.avatar。
 * @returns 同 normalizeProfile（失败 `{ok:false,...}`）。
 */
export function mergeProfile(current, patch, options = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return errorOf(PROFILE_INVALID, '要保存的内容为空', '改一处再点保存');
  }
  const base = normalizeProfile(current, { strict: false, now: options.now });
  if (base.ok !== true) return base;
  const next = { ...base.profile };
  if (patch.displayName !== undefined) next.displayName = patch.displayName;
  if (patch.signature !== undefined) next.signature = patch.signature;
  if (patch.qq !== undefined) {
    if (!patch.qq || typeof patch.qq !== 'object' || Array.isArray(patch.qq)) {
      return errorOf(PROFILE_INVALID, 'QQ 号格式不对', '只填数字；不挂 QQ 就留空');
    }
    next.qq = { ...next.qq, ...(patch.qq.account === undefined ? {} : { account: patch.qq.account }) };
  }
  if (patch.wechat !== undefined) {
    if (!patch.wechat || typeof patch.wechat !== 'object' || Array.isArray(patch.wechat)) {
      return errorOf(PROFILE_INVALID, '微信小号格式不对', '只填 ta 的小号 wxid；不挂微信就留空');
    }
    next.wechat = { ...next.wechat, ...(patch.wechat.account === undefined ? {} : { account: patch.wechat.account }) };
  }
  if (patch.bili !== undefined) {
    if (!patch.bili || typeof patch.bili !== 'object' || Array.isArray(patch.bili)) {
      return errorOf(PROFILE_INVALID, 'B站 归属格式不对', '刷新页面后重新勾选');
    }
    next.bili = { ...next.bili, ...(patch.bili.accountControl === undefined ? {} : { accountControl: patch.bili.accountControl }) };
  }
  return normalizeProfile(next, { strict: options.strict !== false, now: options.now });
}

/** MIME → 头像文件名（不认识的 MIME 返回 ''）。 */
export function avatarFileName(mime) {
  const ext = AVATAR_EXT_BY_MIME[String(mime ?? '').trim().toLowerCase()];
  return ext ? `avatar.${ext}` : '';
}

/** 头像文件名 → MIME（不认识的扩展名/非 avatar.* 返回 ''）。 */
export function avatarFileMime(file) {
  const name = String(file ?? '').trim();
  if (!AVATAR_FILE_RE.test(name)) return '';
  return AVATAR_MIME_BY_EXT[name.slice('avatar.'.length)] || '';
}

export function isAllowedAvatarMime(mime) {
  return AVATAR_MIMES.includes(String(mime ?? '').trim().toLowerCase());
}

/**
 * 魔数校验：content-type 说是图片不够，字节也必须真的是它。
 * PNG: 89 50 4E 47 0D 0A 1A 0A；JPEG: FF D8 FF；WEBP: RIFF....WEBP。
 * @param {string} mime
 * @param {Uint8Array|Buffer} bytes
 */
export function magicMatches(mime, bytes) {
  if (!bytes || typeof bytes.length !== 'number') return false;
  const type = String(mime ?? '').trim().toLowerCase();
  const b = bytes;
  const at = (i) => (i < b.length ? b[i] : -1);
  if (type === 'image/png') {
    return b.length >= 8
      && at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47
      && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a;
  }
  if (type === 'image/jpeg') {
    return b.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff;
  }
  if (type === 'image/webp') {
    return b.length >= 12
      && at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46
      && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50;
  }
  return false;
}

/** 手机/桌面缓存破版号：头像变了版本就变（只取 sha 前 12 位，够用且不暴露整份摘要）。 */
export function avatarVersionOf(profile) {
  const avatar = profile && typeof profile === 'object' ? profile.avatar : null;
  if (!avatar || !SHA256_RE.test(String(avatar.sha256 ?? ''))) return '';
  return String(avatar.sha256).slice(0, 12);
}

/** 桌面媒体地址（同源 API；`?v=` 让头像换掉后不吃旧缓存）。 */
export function avatarApiPath(id, profile) {
  const key = String(id ?? '').trim();
  if (!key) return '';
  const version = avatarVersionOf(profile);
  return `/dsh-genzai-sim-agi/api/character-avatar?id=${encodeURIComponent(key)}${version ? `&v=${version}` : ''}`;
}

/** 手机头像地址（`/m/avatar/<id>`，无需配对；R5 列表/资料页用）。 */
export function avatarMobilePath(id, profile) {
  const key = String(id ?? '').trim();
  if (!key) return '';
  const version = avatarVersionOf(profile);
  return `/m/avatar/${encodeURIComponent(key)}${version ? `?v=${version}` : ''}`;
}

/**
 * 对外可公开的资料摘要（手机 status/资料页用）：**只含**昵称/签名/有没有头像/版本号。
 * 不含 QQ 号、B站 归属、目录、文件名——手机端只读且不显示这些。
 */
export function profilePublicSummary(profile, fallbackName = '') {
  const normalized = normalizeProfile(profile, { strict: false });
  const value = normalized.ok === true ? normalized.profile : defaultProfile();
  const name = String(fallbackName ?? '').trim();
  const displayName = value.displayName || name;
  return {
    displayName,
    signature: value.signature,
    hasAvatar: Boolean(value.avatar),
    avatarVersion: avatarVersionOf(value),
  };
}
