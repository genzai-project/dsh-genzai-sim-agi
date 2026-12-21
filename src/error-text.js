/**
 * @file src/error-text.js
 * @role 把任意错误值（字符串 / Error / 普通对象 / 数字）转成可读文本
 * @exports errorText
 * @note 桥接里很多地方直接 `String(error)`；遇到 {code,message} 会变成 "[object Object]"。
 *       这里只做展示层转换，不改变错误本身，也不吞掉 fallback。
 */

/** 安全、有限长度地把任意错误值转成文本。 */
export function errorText(value, fallback = '', max = 500) {
  const limit = Math.max(20, Number(max) || 500);
  const cut = (text) => String(text ?? '').trim().slice(0, limit);

  if (typeof value === 'string') {
    const text = cut(value);
    return text || cut(fallback);
  }
  if (value instanceof Error) {
    return cut(value.message || fallback);
  }
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return cut(text);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return cut(message);
    if (message != null) {
      try {
        const text = JSON.stringify(message);
        if (text && text !== '{}') return cut(text);
      } catch {}
      const text = cut(message);
      if (text && text !== '[object Object]') return text;
    }
  }
  if (typeof value === 'number' || typeof value === 'boolean') return cut(value);
  return cut(fallback);
}
