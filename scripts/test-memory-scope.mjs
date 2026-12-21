#!/usr/bin/env node
/**
 * test-memory-scope.mjs —— P74-R3 更新：范围语义统一由 src/role-runtime/memory-policy.js 判定。
 *   · 空/shared 旧数据只归主循环/手机/控制台内围；工作/B站/普通会话不再全权读。
 *   · 私聊只同私聊；群只同群（allowedGroups 跨群共享扩展已关闭）；B站/桌宠只自己平台。
 *   · 主循环默认只读内围；on-demand（现有主循环入口）可读全部非真空。
 *   · 手机群：新 key mobile:group:<roomId> + 归属标记；旧 group:room-home 记录仍归内围；外部 QQ 群永远读不到。
 */
import assert from 'node:assert/strict';
import {
  canSeeScope, filterMemoryIndexByKey, isAllAccessMemoryKey, shortKeysFor, roundVisibleForKey,
} from '../src/memory-v2.js';

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failures += 1; console.error(`  ✗ ${name}\n    ${error.message}`); }
}

console.log('test-memory-scope');

check('全权 key 只是旧格式谓词，不再代表放行', () => {
  assert.equal(isAllAccessMemoryKey(''), true);
  assert.equal(isAllAccessMemoryKey('subsystem:main'), true);
  assert.equal(isAllAccessMemoryKey('subsystem:work'), true);
  assert.equal(isAllAccessMemoryKey('private:1'), false);
  assert.equal(canSeeScope('private:1', '', { mode: 'default' }), false, '主循环默认不自动读私聊');
  assert.equal(canSeeScope('private:1', '', { mode: 'on-demand' }), true, '主循环 on-demand 可读非真空私聊');
  assert.equal(canSeeScope('', 'subsystem:work:task'), false, '工作不再靠全权格式读角色内围');
  assert.equal(canSeeScope('private:1', 'subsystem:work:task'), false, '工作读不到私聊');
});

check('空范围/shared 归内围：主循环/控制台/手机默认，普通会话/子系统不可', () => {
  assert.equal(canSeeScope('', ''), true);
  assert.equal(canSeeScope('shared', ''), true);
  assert.equal(canSeeScope('', 'console'), true, '电脑控制台默认可读内围');
  assert.equal(canSeeScope('', 'private:1'), false);
  assert.equal(canSeeScope('', 'group:1'), false);
  assert.equal(canSeeScope('', 'bili'), false);
  assert.equal(canSeeScope('shared', 'private:1'), false);
  assert.equal(canSeeScope('shared', 'group:1'), false);
  assert.equal(canSeeScope('shared', 'bili'), false);
  assert.equal(canSeeScope('', '', { principal: { id: 'work' } }), false);
  assert.equal(canSeeScope('', '', { principal: { id: 'bili' } }), false);
});

check('私聊只给同一个私聊；管理员 QQ 私聊默认也不自动多读', () => {
  assert.equal(canSeeScope('private:1', 'private:1'), true);
  assert.equal(canSeeScope('private:1', 'private:2'), false);
  assert.equal(canSeeScope('private:1', 'group:1'), false);
  assert.equal(canSeeScope('private:1', 'bili'), false);
  assert.equal(canSeeScope('private:1', 'private:1', { principal: { id: 'qq' } }), true);
  assert.equal(canSeeScope('private:1', 'private:1', { reader: 'owner-qq-private' }), true);
  assert.equal(canSeeScope('console', 'private:1', { reader: 'owner-qq-private' }), false, '主人 QQ 私聊不再自动读 console');
  assert.equal(canSeeScope('console', 'private:1', { reader: 'owner-qq-private', mode: 'on-demand' }), true, '策略允许管理员按需（R4 接入口）');
});

check('群只给同一个群：allowedGroups 不再跨群扩权；群拿不到私聊/内心/控制台/手机内围', () => {
  assert.equal(canSeeScope('group:1', 'group:1'), true);
  assert.equal(canSeeScope('group:1', 'group:2'), false);
  assert.equal(canSeeScope('group:2', 'group:1', { allowedGroups: ['2'] }), false, '旧 allowedGroups 同圈扩展已关闭');
  assert.equal(canSeeScope('group:1', 'private:1'), false);
  assert.equal(canSeeScope('group:1', 'bili'), false);
  for (const scope of ['console', 'inner:inner-life', 'inner:owner-words', 'inner:main-console-control', 'inner:mobile-room', 'mobile:group:room-home', 'group:room-home']) {
    assert.equal(canSeeScope(scope, 'group:1'), false, `群读不到 ${scope}`);
    assert.equal(canSeeScope(scope, 'group:1', { mode: 'approved-once', approved: true }), false, `群批准后也读不到 ${scope}`);
  }
});

check('手机内围：主循环/控制台/手机默认，外部 QQ/微信群与私聊不可；旧记录兼容', () => {
  for (const scope of ['mobile:group:room-home', 'group:room-home']) {
    assert.equal(canSeeScope(scope, ''), true, `主循环读 ${scope}`);
    assert.equal(canSeeScope(scope, 'console'), true, `控制台读 ${scope}`);
    assert.equal(canSeeScope(scope, 'mobile:group:room-home'), true, `手机房间读 ${scope}`);
    assert.equal(canSeeScope(scope, 'group:1'), false, `外部 QQ 群读不到 ${scope}`);
    assert.equal(canSeeScope(scope, 'private:1'), false, `外部 QQ 私聊读不到 ${scope}`);
    assert.equal(canSeeScope(scope, 'wechat:acct:group:1'), false, `微信读不到 ${scope}`);
    assert.equal(canSeeScope(scope, 'bili'), false);
  }
  assert.equal(canSeeScope('group:room-home', 'group:room-home'), true, '旧手机群 key 仍由手机房间读者读（登记格式）');
  assert.equal(canSeeScope('group:12345', 'group:12345'), true, '旧 QQ 群记录仍归 QQ 群');
  assert.equal(canSeeScope('group:room-home', 'group:12345'), false);
  assert.equal(canSeeScope('group:12345', 'mobile:group:room-home'), false);
  // 旧记录显式登记表优先（即使是纯数字 roomId 也按登记表归内围，QQ 群不受影响）
  assert.equal(canSeeScope('group:555', 'group:555', { mobileRoomIds: ['555'] }), true);
  assert.equal(canSeeScope('group:555', 'group:1', { mobileRoomIds: ['555'] }), false);
  assert.equal(canSeeScope('group:555', '', { mobileRoomIds: ['555'] }), true);
});

check('B站/桌宠/工作自己的平台数据保留；互相不串', () => {
  assert.equal(canSeeScope('bili', 'bili'), true);
  assert.equal(canSeeScope('bili-dm', 'bili'), true);
  assert.equal(canSeeScope('bili', 'private:1'), false);
  assert.equal(canSeeScope('bili', 'group:1'), false);
  assert.equal(canSeeScope('bili', 'work'), false);
  assert.equal(canSeeScope('bili', 'console'), false);
  assert.equal(canSeeScope('bili', ''), false, 'B站不读角色内围');
  assert.equal(canSeeScope('pet', 'pet'), true);
  assert.equal(canSeeScope('pet', 'bili'), false);
  assert.equal(canSeeScope('pet', 'console'), false);
  assert.equal(canSeeScope('work', '', { principal: { id: 'work' } }), true, '工作读自己的任务/工作记录（新 scope=work）');
  assert.equal(canSeeScope('work', 'work'), true);
  assert.equal(canSeeScope('work', 'bili'), false, '工作不读 B站 平台数据');
  assert.equal(canSeeScope('work', 'group:1'), false);
  assert.equal(canSeeScope('work', 'console'), false);
  assert.equal(canSeeScope('bili', '', { principal: { id: 'work' } }), false, '工作读者读不到 B站平台记录');
  assert.equal(canSeeScope('work', '', { principal: { id: 'bili' } }), false);
  assert.equal(canSeeScope('bili', 'subsystem:work:task'), false);
  // 主循环 on-demand 可读平台/工作外围
  assert.equal(canSeeScope('bili', '', { mode: 'on-demand' }), true);
  assert.equal(canSeeScope('group:room-home', '', { mode: 'on-demand' }), true);
});

check('真空/未知 scope/未知读者 fail-closed', () => {
  assert.equal(canSeeScope('vacuum.secrets', ''), false);
  assert.equal(canSeeScope('unknown-scope', ''), false);
  assert.equal(canSeeScope('', '', { reader: 'no-such-reader' }), false);
  assert.equal(canSeeScope('vacuum:secrets', '', { mode: 'approved-once', approved: true }), false);
});

check('索引过滤用同一套范围（主循环默认 vs on-demand）', () => {
  const entries = [
    { id: 'owner', scope: 'private:1' },
    { id: 'group1', scope: 'group:1' },
    { id: 'group2', scope: 'group:2' },
    { id: 'bili', scope: 'bili' },
    { id: 'shared', scope: 'shared' },
    { id: 'empty', scope: '' },
    { id: 'mobile', scope: 'mobile:group:room-home' },
  ];
  assert.deepEqual(filterMemoryIndexByKey(entries, 'private:1').map((x) => x.id), ['owner']);
  assert.deepEqual(filterMemoryIndexByKey(entries, 'group:1').map((x) => x.id), ['group1']);
  assert.deepEqual(filterMemoryIndexByKey(entries, 'group:1', { allowedGroups: ['2'] }).map((x) => x.id), ['group1']);
  assert.deepEqual(filterMemoryIndexByKey(entries, 'bili').map((x) => x.id), ['bili']);
  assert.deepEqual(filterMemoryIndexByKey(entries, '').map((x) => x.id), ['shared', 'empty', 'mobile'], '主循环默认只内围');
  assert.deepEqual(filterMemoryIndexByKey(entries, '', { mode: 'on-demand' }).map((x) => x.id), ['owner', 'group1', 'group2', 'bili', 'shared', 'empty', 'mobile'], '主循环 on-demand 读全部非真空');
});

check('shortKeysFor：按策略读者给桶（不再给 QQ 主人私聊加 console）', () => {
  assert.deepEqual(shortKeysFor({ id: 'main' }, 'subsystem:main'), []);
  assert.deepEqual(shortKeysFor('main', ''), []);
  assert.deepEqual(shortKeysFor({ id: 'work' }, 'subsystem:work:t1'), ['work', 'subsystem:work'], '工作只读自己的工作桶');
  assert.deepEqual(shortKeysFor({ id: 'qq' }, 'private:1', { ownerQQ: '1' }), ['private:1'], '主人 QQ 私聊也不额外带 console');
  assert.deepEqual(shortKeysFor({ id: 'qq' }, 'private:2', { ownerQQ: '1' }), ['private:2']);
  assert.deepEqual(shortKeysFor({ id: 'qq' }, 'group:1', { ownerQQ: '1' }), ['group:1']);
  assert.deepEqual(shortKeysFor({ id: 'qq' }, 'qq:10001:private:1'), ['qq:10001:private:1', 'private:1'], '新旧 QQ key 都收');
  assert.deepEqual(shortKeysFor({ id: 'qq' }, 'bili'), ['bili', 'bili-dm']);
  assert.deepEqual(shortKeysFor({ id: 'bili' }, ''), ['bili', 'bili-dm']);
  assert.deepEqual(shortKeysFor({ id: 'wechat' }, 'wechat:acct:group:1'), ['wechat:acct:group:1']);
  assert.deepEqual(shortKeysFor({ id: 'console' }, 'console'), ['console']);
  assert.deepEqual(shortKeysFor({ id: 'unknown' }, 'group:1'), [], '未知 principal fail-closed');
});

check('roundVisibleForKey：主循环默认/按需、QQ/微信单会话、B站/工作', () => {
  const ownerRound = { key: 'private:1' };
  const otherRound = { key: 'private:2' };
  const groupRound = { key: 'group:1' };
  const consoleRound = { key: 'console' };
  const biliRound = { key: 'bili' };
  const biliDmRound = { key: 'bili-dm' };
  const mobileRound = { key: 'mobile:group:room-home', innerScope: 'inner.mobile-room', channel: 'mobile', mobileRoom: true };
  const legacyMobileRound = { key: 'group:room-home' };
  const workRound = { key: 'subsystem:work' };
  for (const round of [consoleRound, mobileRound, legacyMobileRound]) {
    assert.equal(roundVisibleForKey(round, 'main', ''), true, `主循环默认应看 ${round.key}`);
  }
  for (const round of [ownerRound, otherRound, groupRound, biliRound, biliDmRound, workRound]) {
    assert.equal(roundVisibleForKey(round, 'main', ''), false, `主循环默认不自动灌 ${round.key}`);
    assert.equal(roundVisibleForKey(round, 'main', '', { mode: 'on-demand' }), true, `主循环 on-demand 可读 ${round.key}`);
  }
  // 工作面：只自己的工作桶，不读聊天内围
  assert.equal(roundVisibleForKey(workRound, 'work', '', { excludeKeys: ['console'] }), true);
  assert.equal(roundVisibleForKey(consoleRound, 'work', '', { excludeKeys: ['console'] }), false);
  assert.equal(roundVisibleForKey(ownerRound, 'work', '', { excludeKeys: ['console'] }), false, '工作不再读私聊');
  assert.equal(roundVisibleForKey(groupRound, 'work', '', { excludeKeys: ['console'] }), false);
  // QQ 主人私聊：只自己的；不再有 console / bili / bili-dm / 手机 / 别处
  const opts = { ownerQQ: '1' };
  assert.equal(roundVisibleForKey(ownerRound, { id: 'qq' }, 'private:1', opts), true);
  assert.equal(roundVisibleForKey(consoleRound, { id: 'qq' }, 'private:1', opts), false, '主人 QQ 私聊不再自动读 console');
  assert.equal(roundVisibleForKey(biliRound, { id: 'qq' }, 'private:1', opts), false);
  assert.equal(roundVisibleForKey(biliDmRound, { id: 'qq' }, 'private:1', opts), false);
  assert.equal(roundVisibleForKey(groupRound, { id: 'qq' }, 'private:1', opts), false);
  assert.equal(roundVisibleForKey(otherRound, { id: 'qq' }, 'private:1', opts), false);
  assert.equal(roundVisibleForKey(mobileRound, { id: 'qq' }, 'private:1', opts), false);
  // B站：自己的 + bili-dm
  assert.equal(roundVisibleForKey(biliRound, 'bili', 'bili'), true);
  assert.equal(roundVisibleForKey(biliDmRound, 'bili', 'bili'), true);
  assert.equal(roundVisibleForKey(ownerRound, 'bili', 'bili'), false);
  assert.equal(roundVisibleForKey(consoleRound, 'bili', 'bili'), false);
  assert.equal(roundVisibleForKey(mobileRound, 'bili', 'bili'), false);
  // QQ 群：只本群；手机群（新旧记录）都读不到
  assert.equal(roundVisibleForKey(groupRound, { id: 'qq' }, 'group:1'), true);
  assert.equal(roundVisibleForKey(ownerRound, { id: 'qq' }, 'group:1'), false);
  assert.equal(roundVisibleForKey(consoleRound, { id: 'qq' }, 'group:1'), false);
  assert.equal(roundVisibleForKey(mobileRound, { id: 'qq' }, 'group:1'), false);
  assert.equal(roundVisibleForKey(legacyMobileRound, { id: 'qq' }, 'group:1'), false);
  // 旧手机群记录（group:room-home）只归手机房间/主循环；外部 QQ 群号是纯数字，撞不到 room-* 格式。
  assert.equal(roundVisibleForKey(mobileRound, { id: 'mobile-room' }, 'mobile:group:room-home'), true);
  // 微信
  const wxPrivate = { key: 'wechat:acct:private:alice' };
  const wxGroup = { key: 'wechat:acct:group:g1' };
  assert.equal(roundVisibleForKey(wxPrivate, { id: 'wechat' }, wxPrivate.key), true);
  assert.equal(roundVisibleForKey(wxGroup, { id: 'wechat' }, wxPrivate.key), false);
  assert.equal(roundVisibleForKey(wxPrivate, { id: 'wechat' }, wxGroup.key), false);
  assert.equal(roundVisibleForKey(mobileRound, { id: 'wechat' }, wxGroup.key), false);
});

if (failures) {
  console.error(`\n❌ test-memory-scope 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-memory-scope 通过');
