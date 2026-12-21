/**
 * @file src/vendor/tiny-pinyin.js
 * @role 汉字转拼音的 ESM 薄包装（vendored tiny-pinyin@1.3.2，MIT）
 * @exports isSupported, parse, convertToPinyin, pinyinInitials
 * @depends node:module, ./tiny-pinyin/index.cjs
 * @note 只为了让 ESM 项目能 require 一个 CJS 小库；没有改算法。
 *       不支持多音字（原库限制）；这里只用于“标题/标签的拼音搜索”，不参与业务判断。
 * @ai 改这个文件前：① 升级 tiny-pinyin 要同步 LICENSE/版本注释；② 不要在浏览器端 import（这是 Node 专用）。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tiny = require('./tiny-pinyin/index.cjs');

export function isSupported(force = false) {
  try { return tiny.isSupported(force); } catch { return false; }
}

export function parse(text) {
  try { return tiny.parse(String(text ?? '')); } catch { return []; }
}

export function convertToPinyin(text, separator = '', lowerCase = true) {
  try { return tiny.convertToPinyin(String(text ?? ''), separator, lowerCase); } catch { return ''; }
}

/** 首字母：中文取每个字拼音首字母，拉丁字符原样小写，标点/符号跳过。 */
export function pinyinInitials(text) {
  const tokens = parse(text);
  let out = '';
  for (const token of tokens) {
    if (!token) continue;
    if (token.type === 1) out += String(token.target ?? '').toLowerCase();
    else if (token.type === 2) out += String(token.target ?? '').charAt(0).toLowerCase();
  }
  return out;
}
