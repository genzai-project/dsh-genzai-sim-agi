/**
 * @file src/wechat/split.js
 * @role P73-S1：把一条回复拆成微信短消息气泡（纯函数；显式 bubbles[] 优先，否则按句/长度自动拆）
 * @exports splitWechatReply
 * @note 契约（主人拍板 #10A）：
 *       · 入参可以是字符串，或 `{ text?, bubbles? }`；显式 bubbles[] 只要有一条非空内容就优先采用；
 *       · 显式气泡逐条 trim、去空；超过 maxBubbles → WECHAT_TOO_MANY_BUBBLES（不悄悄截断）；
 *         单条超过 maxCharsPerBubble → WECHAT_BUBBLE_TOO_LONG（不悄悄改拆，尊重显式边界）；
 *       · 自动拆分：优先在句末标点（。！？!?…；;）、换行、英文句点（后接空白/结尾/收尾符）处断句，
 *         再把句子贪心装进气泡；单句过长时在逗号/顿号/冒号/空白等软断点处再断，尽量不拆 http(s) URL；
 *       · 不丢非空白字符、不改写内容、不拆坏代理对（长度按 Unicode 码点计）；每条气泡首尾 trim，
 *         所以气泡边界上的空白不会保留（内部空白与全部非空白字符原样保留）；
 *       · 需要的条数超过 maxBubbles → WECHAT_TOO_MANY_BUBBLES（绝不截断丢字；调用方应让角色缩短或调整上限）；
 *       · 空文本/全是空白 → WECHAT_EMPTY_REPLY。
 *       返回成功 `{ok:true, bubbles:string[], source:'explicit'|'auto', count:number}`；
 *       失败 `{ok:false, code, error, hint}`。
 * @note 长度上限默认值来自 config.js；调用方传归一后的 maxBubbles/maxCharsPerBubble。
 */
import { DEFAULT_WECHAT_CONFIG } from './config.js';

const SENTENCE_ENDS = new Set(['。', '！', '？', '!', '?', '…', '；', ';']);
const CLOSERS = new Set(['”', '’', '」', '』', '）', ')', '】', ']', '》', '〉', '"', "'", '｝', '}']);
const SOFT_BREAKS = new Set(['，', ',', '、', '：', ':', '；', ';', '。', '！', '？', '!', '?', '…',
  '）', ')', '】', ']', '」', '』', '》', '〉', ' ', '\t']);

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

function cpLength(text) {
  return Array.from(text).length;
}

function hardChunks(text, max) {
  const chars = Array.from(text);
  const out = [];
  for (let i = 0; i < chars.length; i += max) out.push(chars.slice(i, i + max).join(''));
  return out;
}

/** URL 的原子片段：遇到空白/中文标点/引号/右括号就结束（查询串里的 ? & = # % 都保留）。 */
function makeUrlRegex() {
  return /https?:\/\/[^\s<>"'，。！？、；：）)】」』》]+/g;
}

/**
 * 把一段不含 URL 的文字按软断点（标点/空白）装成 ≤ max 的片；实在找不到断点才硬切。
 * 保留所有字符：片段按顺序拼回去 === 原串。
 */
function splitPlainSegment(segment, max) {
  const out = [];
  let current = [];
  let lastBreak = -1;
  const cutAt = (index) => {
    out.push(current.slice(0, index).join(''));
    current = current.slice(index);
    lastBreak = -1;
    for (let i = 0; i < current.length; i += 1) {
      if (SOFT_BREAKS.has(current[i])) lastBreak = i + 1;
    }
  };
  for (const ch of Array.from(segment)) {
    current.push(ch);
    if (SOFT_BREAKS.has(ch)) lastBreak = current.length;
    if (current.length >= max) {
      if (lastBreak > 0) cutAt(lastBreak);
      else {
        // 没有任何软断点（比如一长串英文/数字）：退化为按码点硬切，仍保证不超长。
        out.push(current.join(''));
        current = [];
        lastBreak = -1;
      }
    }
  }
  if (current.length > 0) out.push(current.join(''));
  return out;
}

/** 按 http(s) URL 原子切分；URL 本身不超过 max 就不拆，超过才退化为硬切并保留全部字符。 */
function splitLongUnit(unit, max) {
  const pieces = [];
  let last = 0;
  for (const match of unit.matchAll(makeUrlRegex())) {
    const index = match.index ?? 0;
    if (index > last) pieces.push(...splitPlainSegment(unit.slice(last, index), max));
    const url = match[0];
    if (cpLength(url) <= max) pieces.push(url);
    else pieces.push(...hardChunks(url, max));
    last = index + url.length;
  }
  if (last < unit.length) pieces.push(...splitPlainSegment(unit.slice(last), max));
  return pieces;
}

/** 先按句末标点/换行切句（保留标点与收尾引号），再由调用方按长度细分。 */
function sentenceUnits(text) {
  const chars = Array.from(text);
  const units = [];
  // 先把 URL 的码点区间标出来：URL 里的 ASCII ? ! ; . 不能当句末标点（否则查询串会被切坏）。
  const prefix = [0];
  for (let k = 0; k < chars.length; k += 1) prefix.push(prefix[k] + chars[k].length);
  const urlRanges = [];
  for (const match of text.matchAll(makeUrlRegex())) {
    const at = match.index ?? 0;
    const start = prefix.indexOf(at);
    const end = prefix.indexOf(at + match[0].length);
    if (start >= 0 && end > start) urlRanges.push([start, end]);
  }
  let rangeIndex = 0;
  let buf = '';
  let i = 0;
  while (i < chars.length) {
    while (rangeIndex < urlRanges.length && i >= urlRanges[rangeIndex][1]) rangeIndex += 1;
    if (rangeIndex < urlRanges.length && i >= urlRanges[rangeIndex][0] && i < urlRanges[rangeIndex][1]) {
      // 整个 URL 原样进当前句缓冲，步进到 URL 之后；URL 内部的 ? ! ; . 不触发断句。
      const end = urlRanges[rangeIndex][1];
      buf += chars.slice(i, end).join('');
      i = end;
      continue;
    }
    const ch = chars[i];
    buf += ch;
    i += 1;
    if (ch === '\n' || ch === '\r') {
      // 连续换行并进同一个单元，交给气泡边界 trim 掉。
      while (i < chars.length && (chars[i] === '\n' || chars[i] === '\r')) { buf += chars[i]; i += 1; }
      units.push(buf);
      buf = '';
      continue;
    }
    let isEnd = SENTENCE_ENDS.has(ch);
    if (ch === '.') {
      // 英文句点只在后面是空白/结尾/收尾符/另一个点（省略号）时算句末，避免拆 3.14、a.b、URL。
      const next = chars[i];
      isEnd = next === undefined || /\s/.test(next) || CLOSERS.has(next) || next === '.';
    }
    if (isEnd) {
      // 连续的句末标点（？！、……、...）与紧跟的收尾引号/括号都留在本句。
      while (i < chars.length && (SENTENCE_ENDS.has(chars[i]) || CLOSERS.has(chars[i]) || chars[i] === '.')) {
        buf += chars[i];
        i += 1;
      }
      units.push(buf);
      buf = '';
    }
  }
  if (buf) units.push(buf);
  return units;
}

function normalizeLimits(options) {
  const D = DEFAULT_WECHAT_CONFIG.send;
  const src = options && typeof options === 'object' ? options : {};
  const maxChars = src.maxCharsPerBubble === undefined ? D.maxCharsPerBubble : src.maxCharsPerBubble;
  const maxBubbles = src.maxBubbles === undefined ? D.maxBubbles : src.maxBubbles;
  if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 2000) return null;
  if (!Number.isInteger(maxBubbles) || maxBubbles < 1 || maxBubbles > 10) return null;
  return { maxChars, maxBubbles };
}

/**
 * @param {string|{text?:string,bubbles?:string[]}} reply
 * @param {{maxCharsPerBubble?:number, maxBubbles?:number}} [options]
 * @returns {{ok:true,bubbles:string[],source:'explicit'|'auto',count:number}|{ok:false,code:string,error:string,hint:string}}
 */
export function splitWechatReply(reply, options = {}) {
  const limits = normalizeLimits(options);
  if (!limits) {
    return fail('WECHAT_INVALID_SPLIT_OPTIONS', '分条参数非法', 'maxCharsPerBubble 取 1–2000 的整数，maxBubbles 取 1–10 的整数（来自 wechat.send 归一配置）');
  }
  const { maxChars, maxBubbles } = limits;
  let rawText;
  if (typeof reply === 'string') rawText = reply;
  else if (reply && typeof reply === 'object' && !Array.isArray(reply)) rawText = reply.text;
  else return fail('WECHAT_INVALID_REPLY', '回复必须是字符串或 {text, bubbles} 对象', '模型回复为纯文本；也可以通过 bubbles[] 显式指定每条');

  // ── 显式 bubbles[] 优先 ──────────────────────────────────────────────
  if (reply && typeof reply === 'object' && !Array.isArray(reply) && reply.bubbles !== undefined && reply.bubbles !== null) {
    if (!Array.isArray(reply.bubbles)) {
      return fail('WECHAT_INVALID_BUBBLES', 'bubbles 必须是字符串数组', '显式分条传 ["第一条", "第二条"]');
    }
    const cleaned = [];
    for (const item of reply.bubbles) {
      if (typeof item !== 'string') {
        return fail('WECHAT_INVALID_BUBBLES', 'bubbles 的每一项必须是字符串', '去掉 null/数字/对象项');
      }
      const text = item.trim();
      if (text) cleaned.push(text);
    }
    if (cleaned.length > 0) {
      if (cleaned.length > maxBubbles) {
        return fail('WECHAT_TOO_MANY_BUBBLES', `显式气泡 ${cleaned.length} 条，超过上限 ${maxBubbles} 条`, `合并到 ≤ ${maxBubbles} 条，或调大 wechat.send.maxBubbles（最多 10）`);
      }
      for (let i = 0; i < cleaned.length; i += 1) {
        if (cpLength(cleaned[i]) > maxChars) {
          return fail('WECHAT_BUBBLE_TOO_LONG', `第 ${i + 1} 条显式气泡 ${cpLength(cleaned[i])} 字，超过每条上限 ${maxChars} 字`, '显式气泡不会被自动改写；请自行拆短或改用自动拆分（只传 text）');
        }
      }
      return { ok: true, bubbles: cleaned, source: 'explicit', count: cleaned.length };
    }
    // 全是空串/空白：有 text 就回落到自动拆分，没有就按空回复报错。
    if (reply.text === undefined) {
      return fail('WECHAT_EMPTY_REPLY', 'bubbles 里没有一条非空内容', '去掉空白气泡；没有要说的就不调用发送工具');
    }
  }
  if (typeof rawText !== 'string') {
    return fail('WECHAT_INVALID_REPLY', '回复必须带字符串 text 或非空 bubbles 数组', '空回复不要发送；给 text 传要说的内容');
  }
  if (rawText.trim() === '') {
    return fail('WECHAT_EMPTY_REPLY', '回复内容为空（或只有空白）', '不要发送空气泡；没有要说的就不调用发送工具');
  }

  // ── 自动拆分：按句 → 超长句再按软断点/URL → 贪心装气泡 ───────────────
  const pieces = [];
  for (const unit of sentenceUnits(rawText)) {
    if (cpLength(unit) <= maxChars) pieces.push(unit);
    else pieces.push(...splitLongUnit(unit, maxChars));
  }
  const bubbles = [];
  let current = '';
  for (const piece of pieces) {
    if (!current) {
      current = piece;
      continue;
    }
    const candidate = current + piece;
    if (cpLength(candidate.trim()) <= maxChars) {
      current = candidate;
    } else {
      const flushed = current.trim();
      if (flushed) bubbles.push(flushed);
      current = piece;
    }
  }
  const tail = current.trim();
  if (tail) bubbles.push(tail);
  if (bubbles.length === 0) return fail('WECHAT_EMPTY_REPLY', '回复内容为空（或只有空白）', '不要发送空气泡');
  if (bubbles.length > maxBubbles) {
    return fail('WECHAT_TOO_MANY_BUBBLES', `这条回复需要 ${bubbles.length} 条气泡，超过上限 ${maxBubbles} 条（每条 ≤ ${maxChars} 字）`, `请缩短到约 ${maxBubbles * maxChars} 字以内，或调大 wechat.send.maxBubbles/maxCharsPerBubble；不会自动截断丢字`);
  }
  return { ok: true, bubbles, source: 'auto', count: bubbles.length };
}
