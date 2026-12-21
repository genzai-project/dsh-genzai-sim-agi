/**
 * @file src/bili-lists.js
 * @role B站名单（私信回复白名单 / 黑名单）的纯逻辑真源：归一、判定、出站守卫、保存校验
 * @exports BILI_MID_RE, BILI_ACCESS_CODES, normalizeBiliMid, normalizeBiliAccess,
 *          validateBiliAccessForSave, createBiliAccessPolicy, createBiliAccessPolicyFromConfigs
 * @depends 无（纯函数：不读文件、不联网、不写日志）
 *
 * P77-S8 契约（_work/P77/CONTRACT.md §4）：
 *   · 配置位置：data/bili.config.json 的 access.dmWhitelist / access.blacklist（数字 MID 字符串数组）。
 *   · 白名单只约束「是否回复这个账号的私信」：空 = 只有主人/管理员；非空 = 主人/管理员 ∪ 白名单。
 *   · 黑名单 = GENZAI 本地闸门：所有可得 MID 的 B站渠道都不进入模型/记忆/唤醒，也不对其出站；
 *     从加入起生效，旧历史不删；不调用、不修改 B站站内设置。
 *   · 管理员/主人始终可用：保存时拒绝把管理员/主人写进黑名单（BILI_LIST_ADMIN_BLACKLISTED）；
 *     即使配置被手改，运行时判定同样豁免。
 *   · 缺失/非数字 MID：入站按「不可识别」边界处理（黑名单只能过滤可识别项）；出站目标缺失一律拒绝。
 *
 * 给 S9/S11/S13：本模块是唯一判定；插件宿主 / 工具子进程 / 记忆模块都从这里取结论。
 * 不要在前端或别处再写一套 includes 判定。
 */

/** 合法 B站 MID：1~20 位纯数字、无前导 0（字符串或安全正整数）。 */
export const BILI_MID_RE = /^[1-9]\d{0,19}$/;

export const BILI_ACCESS_CODES = Object.freeze({
  ADMIN_BLACKLISTED: 'BILI_LIST_ADMIN_BLACKLISTED',
  BLACKLISTED_TARGET: 'BILI_BLACKLISTED_TARGET',
  DM_NOT_ALLOWED: 'BILI_DM_NOT_ALLOWED',
  TARGET_UNKNOWN: 'BILI_TARGET_UNKNOWN',
  MENTION_UNRESOLVED: 'BILI_MENTION_UNRESOLVED',
  BAD_MID: 'BILI_LIST_BAD_MID',
  BAD_SHAPE: 'BILI_LIST_BAD_SHAPE',
});

/** 名单列表里允许的书写方式：数组（元素为数字/字符串）或逗号/换行/空白分隔的字符串。 */
const LIST_SPLIT_RE = /[\s,，;；、]+/u;
/** @ 提及后面允许出现的边界字符（昵称到此结束）。 */
const MENTION_BOUNDARY_RE = /[\s,，.。:：;；!！?？、)）\]】}>》」』"'”’@＠]/u;

/** 动作名是否属于「私信回复」（白名单只约束它）。 */
export function isBiliDmAction(action) {
  const a = String(action ?? '').trim().toLowerCase();
  return a === 'dm' || a === '私信' || /^dm(?:[-_:]|$)/.test(a);
}

/** 把单个值归成合法 MID 字符串；非法返回 ''。数字只接受安全正整数。 */
export function normalizeBiliMid(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return '';
    return String(value);
  }
  if (typeof value === 'bigint') {
    if (value <= 0n) return '';
    const s = value.toString();
    return BILI_MID_RE.test(s) ? s : '';
  }
  if (typeof value !== 'string') return '';
  const s = value.trim();
  return BILI_MID_RE.test(s) ? s : '';
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value == null || value === '') return [];
  return [value];
}

/** 把一份名单（数组或分隔字符串）拆成 token；不认识的整体形态记 badShape。 */
function tokensOf(raw) {
  if (raw == null) return { tokens: [], badShape: false };
  if (Array.isArray(raw)) {
    const tokens = [];
    for (const item of raw) {
      if (Array.isArray(item)) { tokens.push(...item); continue; }
      if (typeof item === 'string') { tokens.push(...item.split(LIST_SPLIT_RE).filter((x) => x !== '')); continue; }
      tokens.push(item);
    }
    return { tokens, badShape: false };
  }
  if (typeof raw === 'string') return { tokens: raw.split(LIST_SPLIT_RE).filter((x) => x !== ''), badShape: false };
  if (typeof raw === 'number' || typeof raw === 'bigint') return { tokens: [raw], badShape: false };
  return { tokens: [], badShape: true };
}

function normalizeList(raw, key, label, warnings) {
  const { tokens, badShape } = tokensOf(raw);
  if (badShape) {
    warnings.push({ code: BILI_ACCESS_CODES.BAD_SHAPE, list: key, message: `access.${key}（${label}）不是数组或分隔字符串，已按空名单处理` });
    return [];
  }
  const out = [];
  const seen = new Set();
  const warned = new Set();
  for (const token of tokens) {
    const mid = normalizeBiliMid(token);
    if (mid) {
      if (!seen.has(mid)) { seen.add(mid); out.push(mid); }
      continue;
    }
    const shown = String(token ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
    const dedupeKey = `${key}|${shown}`;
    if (warned.has(dedupeKey)) continue;
    warned.add(dedupeKey);
    warnings.push({
      code: BILI_ACCESS_CODES.BAD_MID,
      list: key,
      message: `${label}里的「${shown || '空'}」不是有效的 B站数字 MID（1~20 位纯数字、无前导 0），已丢弃`,
    });
  }
  return out;
}

/**
 * 归一 access：trim → 校验 → 去重（保序）。非法项丢弃并回报 warning；不静默吞掉。
 * 注意：这里不会把管理员/主人从黑名单里悄悄删掉 —— 那是保存校验（validateBiliAccessForSave）的事。
 * @param {unknown} raw { dmWhitelist?: string[]|string, blacklist?: string[]|string }
 * @returns {{dmWhitelist:string[], blacklist:string[], warnings:Array<{code:string,message:string,list?:string}>}}
 */
export function normalizeBiliAccess(raw) {
  const warnings = [];
  let source = raw;
  let badShape = false;
  if (typeof source === 'string') {
    try { source = JSON.parse(source); } catch { source = null; badShape = true; }
  }
  if (source == null) source = {};
  if (badShape || typeof source !== 'object' || Array.isArray(source)) {
    warnings.push({ code: BILI_ACCESS_CODES.BAD_SHAPE, message: 'access 配置不是对象，已按空名单处理' });
    source = {};
  }
  return {
    dmWhitelist: normalizeList(source.dmWhitelist, 'dmWhitelist', '私信回复白名单', warnings),
    blacklist: normalizeList(source.blacklist, 'blacklist', '黑名单', warnings),
    warnings,
  };
}

function adminSetOf(ownerMid, adminMids) {
  const set = new Set();
  const owner = normalizeBiliMid(ownerMid);
  if (owner) set.add(owner);
  const raw = adminMids instanceof Set ? [...adminMids] : toArray(adminMids);
  for (const item of raw) {
    for (const token of String(item ?? '').split(LIST_SPLIT_RE)) {
      const mid = normalizeBiliMid(token);
      if (mid) set.add(mid);
    }
  }
  return { owner, admins: set };
}

/**
 * 保存校验（纯函数）：黑名单里出现管理员/主人的 MID → 拒绝保存，不静默丢弃、不写坏配置。
 * @param {unknown} rawAccess 即将保存的 access
 * @param {{ownerMid?: string|number, adminMids?: Array<string|number>|string}} [options]
 *   ownerMid = bili.owner.mid；adminMids = 合体层 unified.admin.biliMid 等（内部会并入 ownerMid）。
 * @returns {{ok:true, access:{dmWhitelist:string[],blacklist:string[]}, warnings:Array}|{ok:false, code:string, error:string, hint:string, conflicts:string[], access?:object, warnings?:Array}}
 */
export function validateBiliAccessForSave(rawAccess, { ownerMid = '', adminMids = [] } = {}) {
  const normalized = normalizeBiliAccess(rawAccess);
  const access = { dmWhitelist: normalized.dmWhitelist, blacklist: normalized.blacklist };
  const { admins } = adminSetOf(ownerMid, adminMids);
  const conflicts = normalized.blacklist.filter((mid) => admins.has(mid));
  if (conflicts.length) {
    return {
      ok: false,
      code: BILI_ACCESS_CODES.ADMIN_BLACKLISTED,
      error: '不能把管理员/主人加入黑名单',
      hint: '管理员/主人始终可用，不能拉黑。请先从黑名单里移除该 MID 再保存；如果它已经不是管理员了，请先在管理员设置里改掉。',
      conflicts,
      access,
      warnings: normalized.warnings,
    };
  }
  return { ok: true, access, warnings: normalized.warnings };
}

function deny(code, error, hint, extra = {}) {
  return { ok: false, code, error, hint, ...extra };
}

function defaultMidOf(item) {
  if (item == null) return '';
  if (typeof item !== 'object') return item;
  return item.mid ?? item.user?.mid ?? item.member?.mid ?? item.author?.mid ?? item.uid ?? '';
}

/**
 * 创建名单判定策略。纯函数：可传任意 mid 集合，不读写任何文件。
 *
 * 优先级：黑名单 > 管理员/主人 > 白名单 > 默认拒绝（只对私信回复）。
 *   · isAdmin 含主人（管理员集合 = owner ∪ adminMids，契约 adminFromSources 口径）。
 *   · canInteractWith / isBlacklisted 只对「合法 MID」判定；缺失/非数字的入站项无法识别（边界），
 *     不会被黑名单命中；出站必须走 assertTarget —— 缺失/非法 MID 一律 fail-closed。
 *   · 黑名单里即使手写了管理员/主人，运行时也一律豁免。
 *
 * @param {{access?: unknown, ownerMid?: string|number, adminMids?: Array<string|number>|Set<any>|string}} [options]
 */
export function createBiliAccessPolicy({ access, ownerMid = '', adminMids = [] } = {}) {
  const normalized = normalizeBiliAccess(access);
  const dmWhitelist = Object.freeze([...normalized.dmWhitelist]);
  const blacklist = Object.freeze([...normalized.blacklist]);
  const { owner, admins } = adminSetOf(ownerMid, adminMids);
  const adminList = Object.freeze([...admins]);
  const whitelistSet = new Set(dmWhitelist);
  const effectiveBlacklist = new Set(blacklist.filter((mid) => !admins.has(mid)));
  const allBlacklist = new Set(blacklist);

  const midOf = (value) => normalizeBiliMid(value);

  function isOwner(mid) {
    const m = midOf(mid);
    return Boolean(m && owner && m === owner);
  }

  /** 管理员集合（含主人）。 */
  function isAdmin(mid) {
    const m = midOf(mid);
    return Boolean(m && admins.has(m));
  }

  /** 黑名单命中（管理员/主人运行时豁免；配置被手改也不生效）。 */
  function isBlacklisted(mid) {
    const m = midOf(mid);
    return Boolean(m && effectiveBlacklist.has(m));
  }

  /** 白名单/黑名单是否命中（诊断用：区分「写进了配置」与「实际生效」）。 */
  function isListedInBlacklist(mid) {
    const m = midOf(mid);
    return Boolean(m && allBlacklist.has(m));
  }

  /**
   * 能否回复这个账号的私信：黑名单 false（管理员豁免）；管理员/主人 true；
   * 其余人只有在 dmWhitelist 非空且包含它时才 true；缺失/非法 MID 一律 false。
   */
  function canDmReply(mid) {
    const m = midOf(mid);
    if (!m) return false;
    if (effectiveBlacklist.has(m)) return false;
    if (admins.has(m)) return true;
    return whitelistSet.has(m);
  }

  /** 能否与该账号互动（评论/@/点赞/分享等）：只被黑名单拦；合法且不在黑名单 → true。 */
  function canInteractWith(mid) {
    const m = midOf(mid);
    if (!m) return false;
    return !effectiveBlacklist.has(m);
  }

  /** 过滤掉黑名单项（管理员豁免）；缺失/非法 MID 的项保留（无法识别边界），不修改入参。 */
  function filterItems(items, getMid = defaultMidOf) {
    if (!Array.isArray(items)) return [];
    const pick = typeof getMid === 'function' ? getMid : defaultMidOf;
    return items.filter((item, index) => {
      let mid = '';
      try { mid = pick(item, index); } catch { mid = ''; }
      return !isBlacklisted(mid);
    });
  }

  /**
   * 出站目标守卫。
   * @param {unknown} mid 目标账号 MID
   * @param {string} [action] 'dm' / 'dm-reply' 等 → 还要过私信白名单；其它动作只过黑名单
   * @returns {{ok:true}|{ok:false, code:string, error:string, hint:string}}
   */
  function assertTarget(mid, action = 'interact') {
    const m = midOf(mid);
    if (!m) {
      return deny(
        BILI_ACCESS_CODES.TARGET_UNKNOWN,
        '无法确认目标的 B站 MID（缺失或不是纯数字），已按保守策略拒绝，不发送任何请求。',
        '请先把目标账号的数字 MID 解析出来（评论/动态/会话数据里的 mid 字段）；昵称不能当 MID，也不要猜。',
      );
    }
    if (effectiveBlacklist.has(m)) {
      return deny(
        BILI_ACCESS_CODES.BLACKLISTED_TARGET,
        `目标账号 ${m} 在黑名单中：不回复、不点赞、不 @、不转发/不扩散其内容。`,
        '这是 GENZAI 本地的 B站名单闸门，不会修改 B站站内设置；如确需互动，由主人在设置页「B站」名单里移除该账号后再试。',
      );
    }
    if (isBiliDmAction(action) && !canDmReply(m)) {
      return deny(
        BILI_ACCESS_CODES.DM_NOT_ALLOWED,
        `私信目标 ${m} 不在可回复范围：私信回复白名单为空时只有主人（和管理员）能收到回复。`,
        '请主人在设置页「B站」名单里把该账号加入「私信回复白名单」（只约束私信回复，不影响评论/@等）；或不要回复这条私信。',
      );
    }
    return { ok: true };
  }

  /** 对一组目标逐个 assertTarget；返回第一个失败，或 {ok:true}。 */
  function assertTargets(mids, action = 'interact') {
    for (const mid of toArray(mids)) {
      const verdict = assertTarget(mid, action);
      if (!verdict.ok) return verdict;
    }
    return { ok: true };
  }

  /**
   * 出站正文 @ 提及守卫（fail-closed）：
   *   · resolved = 已被结构化解析出的目标 [{ mid, name?, names?, action? }] —— 先逐个过 assertTarget；
   *   · allowedNames = 已知身份名字（主人/管理员昵称等）—— 放行，但不会把它们当作别人；
   *   · 正文里每个 @/＠ 后面必须能匹配到上述某个名字（最长匹配 + 边界），否则整条拒绝。
   *     「不靠昵称猜人」：未解析的 @昵称 不能映射到任何 MID，因此拒绝。
   */
  function assertTextMentions(text, { allowedNames = [], resolved = [] } = {}) {
    const names = new Set();
    const addName = (value) => {
      const n = String(value ?? '').trim().replace(/^[@＠]+/u, '');
      if (n) names.add(n);
    };
    for (const rawMid of [owner, ...admins]) if (rawMid) names.add(rawMid);
    for (const n of toArray(allowedNames)) {
      if (n && typeof n === 'object') addName(n.name ?? n.uname);
      else addName(n);
    }
    for (const target of toArray(resolved)) {
      if (!target || typeof target !== 'object') {
        return deny(BILI_ACCESS_CODES.TARGET_UNKNOWN, '结构化的 @ 目标缺少 MID，已拒绝发送。', '请改用不带 @ 的正文，或让工具解析出目标 MID 后再试。');
      }
      const verdict = assertTarget(target.mid, target.action || 'mention');
      if (!verdict.ok) return verdict;
      addName(target.name);
      for (const n of toArray(target.names)) addName(n);
      const m = midOf(target.mid);
      if (m) names.add(m);
    }
    const ordered = [...names].sort((a, b) => b.length - a.length);
    const body = String(text ?? '');
    const unresolved = [];
    let i = 0;
    while (i < body.length) {
      const ch = body[i];
      if (ch !== '@' && ch !== '＠') { i += 1; continue; }
      let matched = 0;
      for (const name of ordered) {
        if (!body.startsWith(name, i + 1)) continue;
        const next = body[i + 1 + name.length] ?? '';
        if (next === '' || MENTION_BOUNDARY_RE.test(next)) { matched = name.length; break; }
      }
      if (matched > 0) { i += 1 + matched; continue; }
      let end = i + 1;
      while (end < body.length && body[end] !== '@' && body[end] !== '＠' && !/\s/u.test(body[end])) end += 1;
      unresolved.push(body.slice(i, Math.min(end, i + 41)));
      i = end > i + 1 ? end : i + 1;
    }
    if (unresolved.length) {
      const shown = unresolved.slice(0, 3).join('、');
      return deny(
        BILI_ACCESS_CODES.MENTION_UNRESOLVED,
        `正文里的 ${shown} 无法可靠解析为 B站 MID，已拒绝发送（不靠昵称猜人；无法确认对方是否在黑名单中）。`,
        '请去掉正文里的 @（改写成不带 @ 的文字），或使用工具已解析出的结构化目标（例如主人/管理员的 @，或回复评论时工具自动带出的 @）。',
        { mentions: unresolved },
      );
    }
    return { ok: true };
  }

  /** 账号角色（诊断/测试用）：owner | admin | blacklisted | whitelisted | member | unknown。 */
  function roleOf(mid) {
    const m = midOf(mid);
    if (!m) return 'unknown';
    if (owner && m === owner) return 'owner';
    if (admins.has(m)) return 'admin';
    if (effectiveBlacklist.has(m)) return 'blacklisted';
    if (whitelistSet.has(m)) return 'whitelisted';
    return 'member';
  }

  const ownerMidValue = owner;
  const adminMidsValue = Object.freeze(adminList);
  const effectiveBlacklistValue = Object.freeze([...effectiveBlacklist]);
  const summary = Object.freeze({
    ownerMid: ownerMidValue,
    adminMids: adminMidsValue,
    dmWhitelist: dmWhitelist,
    blacklist: blacklist,
    effectiveBlacklist: effectiveBlacklistValue,
    dmWhitelistActive: dmWhitelist.length > 0,
  });

  return Object.freeze({
    warnings: normalized.warnings,
    summary,
    isOwner,
    isAdmin,
    isBlacklisted,
    isListedInBlacklist,
    canDmReply,
    canInteractWith,
    filterItems,
    assertTarget,
    assertTargets,
    assertTextMentions,
    roleOf,
  });
}

/**
 * 从「配置形态」直接建策略（宿主与工具共用同一口径）：
 *   ownerMid = bili.owner.mid；adminMids = [unified.admin.biliMid]；access = bili.access。
 * @param {{bili?: object, unified?: object}} [sources]
 */
export function createBiliAccessPolicyFromConfigs({ bili = {}, unified = {} } = {}) {
  const b = bili && typeof bili === 'object' ? bili : {};
  const u = unified && typeof unified === 'object' ? unified : {};
  const adminMids = [];
  if (u.admin && typeof u.admin === 'object' && u.admin.biliMid != null) adminMids.push(u.admin.biliMid);
  return createBiliAccessPolicy({ access: b.access, ownerMid: b.owner?.mid ?? '', adminMids });
}
