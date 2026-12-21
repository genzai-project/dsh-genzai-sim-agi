// @domain ui
// 管理员温柔模式：默认关闭、关闭后不注入管理员块/标记、开启后才注入。
// 2026-11-11 B3：从读源码改成直接调 admin-identity 纯函数；UI 弹窗/保存流程
// 由 test-admin-identity / test-config-save-stamps 覆盖。
import assert from 'node:assert/strict';
import { normalizeAdmin, adminPromptBlock, adminMarker } from '../src/admin-identity.js';

const ADMIN = { qq: '12345', biliMid: '20002', biliName: '测试B站昵称', displayName: '主人' };

assert.equal(normalizeAdmin({}).gentle, false, '缺省必须是关闭，只有显式 true 才开');
assert.equal(normalizeAdmin({ ...ADMIN, gentle: false }).gentle, false, '显式 false 保持关闭');
assert.equal(normalizeAdmin({ ...ADMIN, gentle: true }).gentle, true, '显式 true 才开');

assert.equal(adminPromptBlock('qq', { ...ADMIN, gentle: false }), '', '关闭后连管理员提示块也不注入');
assert.equal(adminPromptBlock('bili', { ...ADMIN, gentle: false }), '', 'B站 侧关闭后也不注入');
const qqBlock = adminPromptBlock('qq', { ...ADMIN, gentle: true });
assert.match(qqBlock, /温柔/, '开启后必须注入温柔模式块');
assert.match(qqBlock, /绝不回嘴/, '开启后必须包含「绝不回嘴」');
assert.match(qqBlock, /12345/, '开启后要认出管理员 QQ');

assert.equal(adminMarker({ ...ADMIN, gentle: false }), '', '关闭后不再留【管理员】标记');
assert.equal(adminMarker({ ...ADMIN, gentle: true }), '【管理员·温柔】', '开启后消息标记要更醒目');

// 未配置管理员：不能凭空造出规则/标记。
assert.equal(adminPromptBlock('qq', { gentle: true }), '', '未配置管理员时不得注入规则');
assert.equal(adminMarker({ gentle: true }), '', '未配置管理员时不能凭空留标记');

console.log('✅ 管理员温柔模式 UX/默认值通过');
