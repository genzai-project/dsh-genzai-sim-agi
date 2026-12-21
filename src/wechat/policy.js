/**
 * @file src/wechat/policy.js
 * @role P73-S1：三名单准入、群聊触发判定、@/名字/引用识别（纯函数；rng/now/state 可注入）
 * @exports normalizeMentionText, findMentionedName, isMentioned, evaluateWechatAccess,
 *          evaluateWechatSendTarget, evaluateWechatTrigger, evaluateWechatInbound
 * @note 三名单优先级（主人拍板 #2/#3）：黑名单 > 管理员 > 白名单 > 拒。
 *       · 黑名单最先生效：发消息的人或会话对象命中 deny.users 一律拒，管理员也不例外；
 *       · 管理员不受私聊白名单限制（主人私聊始终允许）；
 *       · 群聊以「群」为白名单单位：allow.groups 里的群才处理；管理员身份不会把未授权群变成授权群，
 *         但群里某个被拉黑的人发言照样被拒。发送侧调用 evaluateWechatSendTarget/evaluateWechatAccess
 *         用同一套名单：私聊对象是管理员或在 allow.private；群必须在 allow.groups。
 * @note 群聊触发默认只被直接点名才醒：@ 她（helper 的 mentionedMe）> 叫到名字/别名 > 引用她的消息。
 *       都没命中时：freeChat.enabled=false（默认）不醒；打开后先过冷却与每分钟上限，再按 chance 掷骰。
 *       冷却/上限状态放在调用方传入的每个会话的 state 对象里（{lastFreeChatAt, freeChatTimes}，
 *       形状与 limits.js 的内存记录一致），命中并唤醒时才写入；不传 state 时按空历史评估、不落记录。
 * @note 未进白名单的群消息永远不醒，但 S5 仍可把它记入近期上下文（本模块只决定醒不醒）。
 */
import { normalizeWechatConfig, DEFAULT_WECHAT_CONFIG } from './config.js';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 名字匹配的归一：NFKC、去全部空白与零宽字符、转小写。 */
export function normalizeMentionText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\s\u200b-\u200d\ufeff]+/g, '')
    .toLowerCase();
}

/**
 * 找出文本里命中的她的名字/别名（按配置顺序返回第一个命中项）；没命中返回 ''。
 * 纯文本兜底：真实微信 native @ 以 helper 的 mentionedMe 为准；这里处理「叫名字」与
 * helper 没识别出 @ 时的文本兜底。去空白/零宽、全半角归一、大小写不敏感、忽略名字前导 @。
 * msg 可以是字符串，也可以是带 text 字段的消息对象。
 */
export function findMentionedName(msg, names) {
  const text = normalizeMentionText(isPlainObject(msg) ? msg.text : msg);
  if (!text) return '';
  const list = Array.isArray(names) ? names : (typeof names === 'string' || typeof names === 'number' ? [names] : []);
  for (const raw of list) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    let name = normalizeMentionText(raw);
    while (name.startsWith('@')) name = name.slice(1);
    if (!name) continue;
    if (text.includes(name)) return String(raw);
  }
  return '';
}

export function isMentioned(msg, names) {
  return findMentionedName(msg, names) !== '';
}

/**
 * 三名单准入判定（入站/发送同源）。返回：
 *   { allowed:boolean, reason:'admin'|'whitelist_private'|'whitelist_group'|'blacklisted'|'not_whitelisted'|'invalid_chat', code:string }
 * code 在拒绝时是 WECHAT_* 机器码，允许时为空串。
 * 入站传 senderId（发消息的人）+ chatId（会话对象）；发送侧只传 chatId（无需 senderId）。
 */
export function evaluateWechatAccess(config, input = {}) {
  const cfg = normalizeWechatConfig(config);
  const chatType = isPlainObject(input) ? input.chatType : '';
  const chatId = String(isPlainObject(input) ? input.chatId ?? '' : '').trim();
  const senderId = String(isPlainObject(input) ? input.senderId ?? '' : '').trim();
  if (chatType !== 'private' && chatType !== 'group') {
    return { allowed: false, reason: 'invalid_chat', code: 'WECHAT_INVALID_CHAT' };
  }
  if (!chatId) return { allowed: false, reason: 'invalid_chat', code: 'WECHAT_INVALID_CHAT' };

  // 黑名单最先生效：发消息的人或会话对象任一命中就拒（管理员也在这一步被拦）。
  const subjects = [senderId, chatId];
  if (subjects.some((id) => id && cfg.deny.users.includes(id))) {
    return { allowed: false, reason: 'blacklisted', code: 'WECHAT_BLACKLISTED' };
  }
  if (chatType === 'private') {
    if (cfg.admin.includes(chatId)) return { allowed: true, reason: 'admin', code: '' };
    if (cfg.allow.private.includes(chatId)) return { allowed: true, reason: 'whitelist_private', code: '' };
    return { allowed: false, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' };
  }
  // 群聊：群白名单是群级门槛，管理员身份不绕过（管理员私聊另有上面的 admin 分支）。
  if (cfg.allow.groups.includes(chatId)) return { allowed: true, reason: 'whitelist_group', code: '' };
  return { allowed: false, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' };
}

/** 发送侧目标校验：与 evaluateWechatAccess 同一套名单（私聊对象在管理员/allow.private，群在 allow.groups，黑名单最先）。 */
export function evaluateWechatSendTarget(config, input = {}) {
  return evaluateWechatAccess(config, {
    chatType: isPlainObject(input) ? input.chatType : '',
    chatId: isPlainObject(input) ? input.chatId : '',
  });
}

function finiteNow(value) {
  const n = typeof value === 'number' ? value : (value instanceof Date ? value.getTime() : Number(value));
  return Number.isFinite(n) ? n : Date.now();
}

function includeText(value) {
  if (typeof value === 'string') return value;
  if (!value) return '';
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string').join('\n');
  if (isPlainObject(value) && typeof value.text === 'string') return value.text;
  return '';
}

/**
 * 群聊/私聊触发判定（纯函数；可注入 rng/now/state）。
 * 输入（都按布尔 true 才生效，缺省 false）：
 *   { chatType:'private'|'group', denied, isAdmin, isWhitelisted,
 *     mentionedMe, mentionedName, quotedMe, text? }
 * 选项：
 *   { group?: {requireAt, names, aliases, freeChat}, requireAt?, freeChat?, names?, text?,
 *     rng?: () => number, now?: number, state?: {lastFreeChatAt?, freeChatTimes?: number[]} }
 * 判定顺序：denied → 私聊(管理员/白名单) | 群(必须白名单 → @ → 名字 → 引用 → requireAt=false → freeChat)。
 * 返回 { wake, reason, code, chatType, ... }；reason 是可审计原因码：
 *   唤醒：admin / private_whitelisted / mention_at / mention_name / mention_quote / group_open / free_chat
 *   不醒：denied / not_whitelisted / invalid_chat / free_chat_disabled / free_chat_missed /
 *         free_chat_cooldown / free_chat_rate_limited
 */
export function evaluateWechatTrigger(input = {}, options = {}) {
  const src = isPlainObject(input) ? input : {};
  const opt = isPlainObject(options) ? options : {};
  const D = DEFAULT_WECHAT_CONFIG.group;
  const groupIn = isPlainObject(opt.group) ? opt.group : {};
  const fcBase = isPlainObject(groupIn.freeChat) ? groupIn.freeChat : {};
  const fcIn = isPlainObject(opt.freeChat) ? opt.freeChat : {};
  const fc = { ...D.freeChat, ...fcBase, ...fcIn };
  const requireAt = opt.requireAt !== undefined
    ? opt.requireAt !== false
    : (groupIn.requireAt !== undefined ? groupIn.requireAt !== false : D.requireAt);
  const chanceRaw = Number(fc.chance);
  const chance = Number.isFinite(chanceRaw) ? Math.min(1, Math.max(0, chanceRaw)) : D.freeChat.chance;
  const cooldownRaw = Number(fc.cooldownSec);
  const cooldownMs = Number.isFinite(cooldownRaw) && cooldownRaw > 0 ? Math.round(cooldownRaw * 1000) : 0;
  const limitRaw = Number(fc.maxRepliesPerMinute);
  const maxRepliesPerMinute = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.floor(limitRaw) : D.freeChat.maxRepliesPerMinute;
  const freeEnabled = fc.enabled === true;
  const now = finiteNow(opt.now);
  const rng = typeof opt.rng === 'function' ? opt.rng : Math.random;
  const chatType = src.chatType === 'private' || src.chatType === 'group' ? src.chatType : '';
  const base = { wake: false, reason: '', code: '', chatType };
  if (!chatType) return { ...base, reason: 'invalid_chat', code: 'WECHAT_INVALID_CHAT' };

  const denied = src.denied === true || src.isDenied === true || src.blacklisted === true;
  const isAdmin = src.isAdmin === true || src.admin === true;
  const isWhitelisted = src.isWhitelisted === true || src.whitelisted === true;
  if (denied) return { ...base, reason: 'denied', code: 'WECHAT_BLACKLISTED' };

  if (chatType === 'private') {
    if (isAdmin) return { ...base, wake: true, reason: 'admin' };
    if (isWhitelisted) return { ...base, wake: true, reason: 'private_whitelisted' };
    return { ...base, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' };
  }

  // 群聊：不在白名单的群永远不醒（管理员发言也不绕过群白名单）。
  if (!isWhitelisted) return { ...base, reason: 'not_whitelisted', code: 'WECHAT_NOT_WHITELISTED' };

  const mentionByFlag = src.mentionedMe === true || src.isAtMe === true || src.atMe === true || src.mentioned === true;
  const names = [
    ...(Array.isArray(groupIn.names) ? groupIn.names : []),
    ...(Array.isArray(groupIn.aliases) ? groupIn.aliases : []),
    ...(Array.isArray(opt.names) ? opt.names : []),
  ];
  const text = includeText(opt.text) || includeText(src.text);
  const mentionByName = src.mentionedName === true || src.calledName === true || src.nameMentioned === true
    || (text ? isMentioned(text, names) : false);
  const mentionByQuote = src.quotedMe === true || src.quotedHer === true || src.quoted === true;
  if (mentionByFlag) return { ...base, wake: true, reason: 'mention_at' };
  if (mentionByName) return { ...base, wake: true, reason: 'mention_name' };
  if (mentionByQuote) return { ...base, wake: true, reason: 'mention_quote' };
  if (!requireAt) return { ...base, wake: true, reason: 'group_open' };

  if (!freeEnabled) {
    return {
      ...base, reason: 'free_chat_disabled', code: 'WECHAT_NOT_ADDRESSED',
      freeChat: { enabled: false, chance, cooldownMs, maxRepliesPerMinute },
    };
  }

  const state = isPlainObject(opt.state) ? opt.state : null;
  const lastFreeChatAt = state && typeof state.lastFreeChatAt === 'number' && Number.isFinite(state.lastFreeChatAt)
    ? state.lastFreeChatAt : null;
  const history = state && Array.isArray(state.freeChatTimes) ? state.freeChatTimes : [];
  const freeInfo = { enabled: true, chance, cooldownMs, maxRepliesPerMinute };

  // 先过确定的闸（冷却、每分钟上限），都通过后才掷骰：被限流时不消耗随机数。
  if (cooldownMs > 0 && lastFreeChatAt !== null) {
    const remain = lastFreeChatAt + cooldownMs - now;
    if (remain > 0) {
      return {
        ...base, reason: 'free_chat_cooldown', code: 'WECHAT_FREE_CHAT_COOLDOWN',
        retryAfterMs: Math.ceil(remain), freeChat: freeInfo,
      };
    }
  }
  const active = history.filter((t) => typeof t === 'number' && Number.isFinite(t) && t > now - 60000 && t <= now);
  if (active.length >= maxRepliesPerMinute) {
    const oldest = Math.min(...active);
    return {
      ...base, reason: 'free_chat_rate_limited', code: 'WECHAT_RATE_LIMITED',
      retryAfterMs: Math.max(0, Math.ceil(oldest + 60000 - now)), freeChat: freeInfo,
    };
  }
  let roll = Number(rng());
  // rng 返回 NaN/越界（比如 1）时按「不中」处理：自由插话是加分项，失败方向必须是安静。
  if (!Number.isFinite(roll) || roll < 0 || roll >= 1) roll = 1;
  if (!(roll < chance)) {
    return { ...base, reason: 'free_chat_missed', code: 'WECHAT_NOT_ADDRESSED', freeChat: { ...freeInfo, roll } };
  }
  if (state) {
    state.lastFreeChatAt = now;
    state.freeChatTimes = [...active, now];
  }
  return { ...base, wake: true, reason: 'free_chat', freeChat: { ...freeInfo, roll } };
}

/**
 * 入站一步到位：名单准入 → 文本叫名字兜底 → 触发判定。S5 可直接用这个（或拆开用上面两个）。
 * msg 至少含 { chatType, chatId, senderId, text, mentionedMe, quotedMe, quote? }。
 * options 透传 rng/now/state 给 evaluateWechatTrigger；names/mentions 用归一后的 group 配置。
 * 返回触发结论 + access（名单判定）+ mentionedMe/mentionedName/quotedMe 审计字段。
 */
export function evaluateWechatInbound(config, message, options = {}) {
  const cfg = normalizeWechatConfig(config);
  const msg = isPlainObject(message) ? message : {};
  const opt = isPlainObject(options) ? options : {};
  const access = evaluateWechatAccess(cfg, { chatType: msg.chatType, chatId: msg.chatId, senderId: msg.senderId });
  const mentionedMe = msg.mentionedMe === true;
  const names = [...cfg.group.names, ...cfg.group.aliases];
  const mentionedName = typeof msg.text === 'string' && isMentioned(msg.text, names);
  const quotedMe = msg.quotedMe === true || (isPlainObject(msg.quote) && msg.quote.quotedMe === true);
  const audit = { mentionedMe, mentionedName, quotedMe };
  if (!access.allowed) {
    const reason = access.reason === 'blacklisted' ? 'denied'
      : (access.reason === 'invalid_chat' ? 'invalid_chat' : 'not_whitelisted');
    return { wake: false, reason, code: access.code, chatType: typeof msg.chatType === 'string' ? msg.chatType : '', access, ...audit };
  }
  const trigger = evaluateWechatTrigger({
    chatType: msg.chatType,
    denied: false,
    isAdmin: access.reason === 'admin',
    isWhitelisted: true,
    mentionedMe,
    mentionedName,
    quotedMe,
  }, {
    rng: opt.rng,
    now: opt.now,
    state: opt.state,
    freeChat: opt.freeChat,
    requireAt: opt.requireAt,
    group: cfg.group,
  });
  return { ...trigger, access, ...audit };
}
