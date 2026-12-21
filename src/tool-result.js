/**
 * @file src/tool-result.js
 * @role 工具结果的默认预算与安全截断（P39）
 * @exports TOOL_RESULT_BUDGETS, charsOf, truncateText, takeRecent, takeFirst
 * @depends (仅标准库)
 * @note 纯函数、无 IO；工具路由只负责决定「用哪个预算」，截断规则集中在这里。
 *       目标是让默认结果“够用就停”，而不是把所有内容都塞进会话历史。
 * @ai 改这个文件前：① 预算先和 `_work/P39/baseline.md` 的 before 对照；
 *     ② 截断必须保留语义词边界提示（让模型知道“还有、怎么读全文”）；
 *     ③ 不要把角色卡/进行中规划正文压到小于当前可读范围。
 */

const BUDGETS = {
  // 主循环
  innerStateRead: 6000,
  innerStateWrite: 800,
  memoryDeepRead: 8000,
  memoryDeepWrite: 500,
  commandList: 4000,
  commandWrite: 600,
  subsystemStatus: 4000,
  // QQ/B站
  qqRead: 4000,
  // P41：交付清单（编号/类型/名字/大小/来源/时间 + 用法），太长就截断。
  qqDeliverList: 2000,
  biliCli: 6000,
  // 画画
  paintStatus: 3500,
  // 联网
  webFetch: 8200,
};

/** 冻结后的默认预算；测试和文档共用这一份。 */
export const TOOL_RESULT_BUDGETS = Object.freeze(BUDGETS);

/** 返回字符串/对象/数组在模型侧的大致字符数；拿不到就 0。 */
export function charsOf(value) {
  if (value == null) return 0;
  if (typeof value === 'string') return value.length;
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text.length : 0;
  } catch {
    return 0;
  }
}

function codePointLength(text) {
  // 只用于截断，输入不会超过工具结果的几十万字符；Array.from 能避免劈开代理对。
  return Array.from(text).length;
}

function sliceCodePoints(text, start, end) {
  return Array.from(text).slice(start, end).join('');
}

/**
 * 超长文本截断：保留头尾，中间给一句“已省略多少字、怎么读全文”。
 *
 * 为什么保留尾巴：报错/命令结果/JSON 数组的结尾往往有 final 状态或 closing brace，
 * 只留头会让模型看不到“最后到底成没成”。
 *
 * @param {string} text
 * @param {number} maxChars 目标上限（含标记）；小于 40 时按 40 处理。
 * @param {{marker?: (omitted:number)=>string}} [opts]
 * @returns {string}
 */
export function truncateText(text, maxChars, opts = {}) {
  const source = String(text ?? '');
  const limit = Math.max(40, Math.round(Number(maxChars) || 0));
  if (codePointLength(source) <= limit) return source;

  const markerOf = typeof opts.marker === 'function'
    ? opts.marker
    : (omitted) => `\n…[已省略 ${omitted} 字；要全文用 detail=1 或对应的读取参数]…\n`;

  const total = codePointLength(source);
  // 先按“头 65% / 尾 35%”切；标记长度会随省略数字略变，循环一次足够稳定。
  let headLen = Math.max(1, Math.floor(limit * 0.65));
  let tailLen = Math.max(0, limit - headLen);
  let marker = markerOf(Math.max(0, total - headLen - tailLen));
  let budget = limit - codePointLength(marker);
  if (budget < 20) {
    // 上限太小时放弃尾巴，只留头和最短提示，仍保证不超限。
    const fallback = '…';
    return `${sliceCodePoints(source, 0, Math.max(1, limit - codePointLength(fallback)))}${fallback}`;
  }
  headLen = Math.max(1, Math.floor(budget * 0.65));
  tailLen = Math.max(0, budget - headLen);
  marker = markerOf(Math.max(0, total - headLen - tailLen));
  return `${sliceCodePoints(source, 0, headLen)}${marker}${sliceCodePoints(source, total - tailLen, total)}`;
}

/** 取最近 N 条，保持原顺序；N<=0 返回空数组。 */
export function takeRecent(list, limit) {
  const items = Array.isArray(list) ? list : [];
  const n = Math.max(0, Math.min(items.length, Math.round(Number(limit) || 0)));
  return n ? items.slice(items.length - n) : [];
}

/** 取最前 N 条；N<=0 返回空数组。 */
export function takeFirst(list, limit) {
  const items = Array.isArray(list) ? list : [];
  const n = Math.max(0, Math.min(items.length, Math.round(Number(limit) || 0)));
  return n ? items.slice(0, n) : [];
}
