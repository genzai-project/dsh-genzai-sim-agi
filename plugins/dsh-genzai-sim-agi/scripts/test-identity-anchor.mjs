#!/usr/bin/env node
/** 身份锚点：1-3 行名字/主人/说话方式；不塞完整卡，长度受控。 */
import assert from 'node:assert/strict';
import { buildIdentityAnchor } from '../../../src/identity-anchor.js';

const text = buildIdentityAnchor({
  name: '小咪', owner: '雨雨',
  tone: '# 语气\n短句、嘴硬心软。别写小作文。\n（这是说明，不是正文）',
});
assert.match(text, /我是小咪/);
assert.match(text, /我的主人是雨雨/);
assert.match(text, /说话方式：/);
assert.match(text, /短句、嘴硬心软/);
assert.ok(!text.includes('这是说明'), '括号说明不应进入身份锚点');
assert.ok(text.length <= 400);

const long = buildIdentityAnchor({ name: '小咪', owner: '主人', tone: `${'很长'.repeat(200)}。${'也很长'.repeat(200)}。` });
assert.ok(long.length <= 400, `身份锚点超长：${long.length}`);
assert.ok(long.endsWith('…'), '超长应截断并带省略号');

const noTone = buildIdentityAnchor({ name: '小咪', owner: '主人' });
assert.equal(noTone.split('\n').length, 1, '没有语气时只保留身份句');

const coreFallback = buildIdentityAnchor({ name: '小咪', owner: '主人', core: '# 角色卡\n她是一个安静的人。' });
assert.match(coreFallback, /说话方式：/);

console.log('✓ test-identity-anchor');
