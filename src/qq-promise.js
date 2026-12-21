/**
 * @file src/qq-promise.js
 * @role QQ 主人私聊“口头承诺”检测与收尾拦截判定：纯函数，无 IO、无日志
 * @exports detectPromise, promiseGuardMailText, promiseGuardRef, isPromiseGuardMail,
 *          promiseGuardSignature, shouldBlockPromiseClose, PROMISE_GUARD_REF_PREFIX
 * @note 只覆盖 QQ 主人私聊；群聊/普通私聊不拦。检测宁可漏一点，不要误伤寒暄/去睡/去吃饭/纯问句/引用。
 *       桥接在「记录她的 self 消息」和「close 收尾」两处共用 detectPromise；按 messageId/文本签名去重。
 */
import crypto from 'node:crypto';
import { legacySessionKey } from './qq-key.js';

export const PROMISE_GUARD_REF_PREFIX = 'promise-guard:';
const MAX_PHRASE = 20;

/**
 * 触发词：按长度优先匹配（“等我看完”先于“等我看”），返回原文里的短语。
 * 裸“等我”不算承诺：她说“等我一下/等我一会儿”只是让对方等，不是对主循环的承诺；
 * 只有带动作的“等我弄/等我查/等我问/等我写/等我做/等我忙完”才算。
 * 计划固定 5 个夹具：等我看完跟你讲 / 回头我弄 / 稍后告诉你 / 我去查一下 / 待会儿说。
 */
const PROMISE_PATTERNS = Object.freeze([
  '看完跟你讲', '回头告诉你', '等我忙完', '等我看完', '等我看', '等我弄', '等我查',
  '等我问', '等我写', '等我做', '我去看', '我去弄', '我去查',
  '我查一下', '我弄完', '弄好了', '一会儿', '待会儿', '待会', '稍后', '回头',
].sort((a, b) => b.length - a.length));

/**
 * P52-F2：动作型兜底——把“我让/派/叫 <谁> 去做某事”也算承诺。
 * 只认后面 16 字内跟动作（去看/看看/瞅一眼/查/问/弄/写/做），不把光秃秃的“我让”泛化命中；
 * “我让你/您去看”是让对方做，不算她自己的承诺。
 */
const ACTION_PROMISE = /(让|派|叫)(?!你|您)[^。！？\n]{0,16}(去看|看看|瞅一眼|查|问|弄|写|做)/;

const GREETING_ONLY = /^(早安|早上好|午安|晚安|在吗|在不在|哈哈+|呵呵+|嘿嘿+|嗯+|好的|好呀|好滴|收到|拜拜|再见)+$/;
const FAREWELL_ONLY = /^(回头见|回头聊|回见|待会见|待会儿见|一会儿见|晚点见|下次见|先这样)+$/;
const LEAVE = /(去睡|睡觉|睡了|去吃饭|吃饭|去忙|先忙|忙了|休息了|下班了|出门了)/;
const RETURN_MARK = /(看完|弄完|查完|回来|发给你|告诉你|跟你讲)/;

/** 去空白；保留中文/字母数字，供最长匹配。 */
function compactOf(text) {
  return String(text ?? '').replace(/\s+/g, '');
}

/** 去掉引用：`>` 行、成对引号里的内容（“…”/「…」/‘…’/“…”），避免把对方原话当承诺。 */
function unquotedText(raw) {
  const lines = String(raw ?? '').split('\n').filter((line) => !/^\s*>/.test(line));
  return lines.join('\n')
    .replace(/“[^”]*”/g, '')
    .replace(/「[^」]*」/g, '')
    .replace(/‘[^’]*’/g, '')
    .replace(/"[^"]*"/g, '');
}

/**
 * @param {string} text
 * @returns {{hit:boolean, phrase:string, index:number}}
 */
export function detectPromise(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { hit: false, phrase: '', index: -1 };
  const unquoted = unquotedText(raw);
  const compact = compactOf(unquoted);
  if (!compact) return { hit: false, phrase: '', index: -1 };
  // 寒暄/去睡/去吃饭/纯问句：只在这些情况下排除，不影响“等我弄完就去”这类。
  if (GREETING_ONLY.test(compact)) return { hit: false, phrase: '', index: -1 };
  if (FAREWELL_ONLY.test(compact)) return { hit: false, phrase: '', index: -1 };
  const matched = PROMISE_PATTERNS.find((phrase) => compact.includes(phrase));
  let actionMatch = null;
  if (!matched) {
    actionMatch = ACTION_PROMISE.exec(compact);
    if (!actionMatch) return { hit: false, phrase: '', index: -1 };
  }
  // “等我一会儿/等我待会儿”是让对方等，不是她承诺去做；动作型（等我弄/等我查）不在此列。
  if (matched && ['一会儿', '待会儿', '待会'].includes(matched) && /等我/.test(compact)) return { hit: false, phrase: '', index: -1 };
  if (LEAVE.test(compact) && !RETURN_MARK.test(compact)) return { hit: false, phrase: '', index: -1 };
  // 纯问句：问对方（“你一会儿有空吗？”），不是她在许承诺。
  if (/[？?]\s*$/.test(compact) && !/(我|咱)/.test(compact)) return { hit: false, phrase: '', index: -1 };
  if (/^(你|您)/.test(compact) && /[？?]\s*$/.test(compact)) return { hit: false, phrase: '', index: -1 };
  // 动作型纯问句（“我让 B站 去看看？”）：整句只有一个问号、没有逗号/句号承接，不算承诺；
  // “我让 B站 去看看，好吗？”这种带承接的仍算。
  if (actionMatch && /[？?]\s*$/.test(compact) && !/[，,。！!；;]/.test(compact)) {
    return { hit: false, phrase: '', index: -1 };
  }
  if (actionMatch) {
    const phrase = compact.slice(actionMatch.index, actionMatch.index + Math.min(MAX_PHRASE, actionMatch[0].length));
    return { hit: true, phrase, index: raw.indexOf(phrase) };
  }
  const phrase = compact.slice(compact.indexOf(matched), compact.indexOf(matched) + Math.min(MAX_PHRASE, matched.length));
  const index = raw.indexOf(phrase);
  return { hit: true, phrase, index };
}

/** 用现有信箱给主循环留的短信（同一 key/短语 → 文本一致，信箱会合并去重）。 */
export function promiseGuardMailText(phrase, key) {
  return `【承诺未报】我说过「${String(phrase ?? '').slice(0, MAX_PHRASE)}」（${String(key ?? '').trim()}）。先 home_command(ask) 交给主循环，再收尾。`;
}

/** 给信箱 refs 用的稳定标记；hasAskOrMail 用它排除“守卫自己留的信”。 */
export function promiseGuardRef({ key = '', phrase = '' } = {}) {
  return `${PROMISE_GUARD_REF_PREFIX}${String(key ?? '').trim()}:${String(phrase ?? '').slice(0, MAX_PHRASE)}`.slice(0, 120);
}

/** 这条信箱是不是承诺守卫自己留的（不算“她主动上报过”）。 */
export function isPromiseGuardMail(item) {
  const refs = Array.isArray(item?.refs) ? item.refs : [];
  return refs.some((ref) => String(ref ?? '').startsWith(PROMISE_GUARD_REF_PREFIX));
}

/**
 * 去重签名：优先 QQ messageId；self 消息在 recentMessages 里通常没有 messageId，
 * 就退到 seq / 文本哈希。record 钩子与 close 各自用能拿到的字段，文本相同的会得到同一签名之外，
 * 真正的跨点去重靠信箱同文本合并 + promise-guard ref。
 */
export function promiseGuardSignature({ messageId = '', seq = null, text = '' } = {}) {
  const id = String(messageId ?? '').trim();
  if (id) return `mid:${id}`;
  const s = Number(seq);
  if (Number.isFinite(s) && s > 0) return `seq:${s}`;
  const body = compactOf(text).slice(0, 400);
  return `txt:${crypto.createHash('sha1').update(body).digest('hex').slice(0, 20)}`;
}

/**
 * close 收尾是否要拦。
 * @returns {{block:boolean, code:string, phrase:string, error:string, hint:string}}
 */
export function shouldBlockPromiseClose({
  enabled = true, key = '', ownerQQ = '', lastSelf = null,
  skipped = false, hasAskOrMail = false,
} = {}) {
  const none = { block: false, code: '', phrase: '', error: '', hint: '' };
  if (enabled === false) return none;
  const owner = String(ownerQQ ?? '').trim();
  // P59-R11：新键 `qq:<uin>:private:<ownerQQ>` 也算主人私聊（按 kind+id 比较）。
  if (!owner || legacySessionKey(key) !== `private:${owner}`) return none;
  // 只在「当前角色」的私有数据里比对（旧版行为不变）。
  if (!lastSelf) return none;
  const detected = detectPromise(lastSelf.text ?? lastSelf.plain ?? '');
  if (!detected.hit) return none;
  if (hasAskOrMail === true || skipped === true) {
    return { block: false, code: '', phrase: detected.phrase, error: '', hint: '' };
  }
  return {
    block: true,
    code: 'QQ_PROMISE_UNREPORTED',
    phrase: detected.phrase,
    error: '你答应了主人，先 home_command(ask) 交给主循环，再收尾',
    hint: `你刚说“${detected.phrase}”。先用 home_command(action="ask", question="…", key="${key}") 让主循环知道；已经问过/发过信箱就直接再 close 一次。`,
  };
}
