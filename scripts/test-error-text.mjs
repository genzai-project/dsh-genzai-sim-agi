#!/usr/bin/env node
// @domain bridge
/** P31-R4：错误值转可读文本；任何对象都不能变成 "[object Object]"。 */
import assert from 'node:assert/strict';
import { errorText } from '../src/error-text.js';

assert.equal(errorText('已经是一句话'), '已经是一句话');
assert.equal(errorText(new Error('Error 对象')), 'Error 对象');
assert.equal(errorText({ code: 'X', message: '对象里的原因' }), '{"code":"X","message":"对象里的原因"}');
assert.equal(errorText({ error: { code: 'Y', message: '嵌套原因' } }), '{"error":{"code":"Y","message":"嵌套原因"}}');
assert.equal(errorText({ n: 1 }), '{"n":1}');
assert.equal(errorText(null, '兜底话'), '兜底话');
assert.equal(errorText(undefined, '兜底话'), '兜底话');
assert.equal(errorText(403), '403');

const cases = [
  { code: 'MAIN_WAIT', message: '主循环等待失败' },
  { error: { code: 'MAIN_WAIT', message: '主循环等待失败' } },
  { message: { code: 'MAIN_WAIT' } },
];
for (const value of cases) {
  const text = errorText(value, '未知错误');
  assert.ok(text && !text.includes('[object Object]'), `不能出现 [object Object]：${text}`);
}

const long = errorText({ text: 'x'.repeat(2000) });
assert.ok(long.length <= 500, '错误文本要截断到 500 字以内');

console.log('✓ test-error-text');
