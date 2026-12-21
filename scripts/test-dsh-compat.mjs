// E3：DSH 版本变量的读取顺序与体检文案。
//
// 背景（第三轮诊断 P0-3）：`lib/dsh-compat.js` 原来只读 `DSH_VERSION`，而 DSH 0.2.2
// 的 asar 里这个变量出现 0 次；Desktop 实际提供 `DSH_CLIENT_VERSION`，独立版提供
// `DSH_APP_VERSION`。读错变量 = 体检永远显示“没拿到 DSH 版本”，升级后也不会提醒。
import assert from 'node:assert/strict';
import { TESTED_DSH_VERSION, assessDshVersion, resolveDshVersion } from '../plugins/dsh-genzai-sim-agi/lib/dsh-compat.js';

assert.equal(TESTED_DSH_VERSION, '0.2.2-rc.1');

// 1) 读取顺序：CLIENT → APP → 旧 DSH_VERSION
assert.equal(resolveDshVersion({
  DSH_CLIENT_VERSION: '0.2.2-rc.1',
  DSH_APP_VERSION: '9.9.9',
  DSH_VERSION: '1.0.0',
}), '0.2.2-rc.1', 'Desktop 的 DSH_CLIENT_VERSION 必须优先');

assert.equal(resolveDshVersion({
  DSH_CLIENT_VERSION: '   ',
  DSH_APP_VERSION: '0.2.3',
  DSH_VERSION: '1.0.0',
}), '0.2.3', 'CLIENT 为空时回退 APP');

assert.equal(resolveDshVersion({ DSH_APP_VERSION: '', DSH_VERSION: '0.2.1' }), '0.2.1', 'APP 为空时回退旧变量');

assert.equal(resolveDshVersion({ DSH_CLIENT_VERSION: ' 0.2.2-rc.1 ' }), '0.2.2-rc.1', '两侧空白要 trim');
assert.equal(resolveDshVersion({}), '', '都没有时返回空串');
assert.equal(resolveDshVersion({ DSH_CLIENT_VERSION: '', DSH_APP_VERSION: '', DSH_VERSION: '' }), '', '空串不算值');

// 2) 体检三态
const known = assessDshVersion(TESTED_DSH_VERSION);
assert.equal(known.level, 'ok');
assert.ok(known.detail.includes(TESTED_DSH_VERSION));

// 带 v 前缀/空白也按“已验证”处理（显示保留宿主原值）。
assert.equal(assessDshVersion(`v${TESTED_DSH_VERSION}`).level, 'ok', 'v 前缀不能导致误报');
assert.equal(assessDshVersion(`  ${TESTED_DSH_VERSION}  `).level, 'ok', '空白不能导致误报');

const unknown = assessDshVersion('');
assert.equal(unknown.level, 'warn');
assert.ok(unknown.detail.includes('DSH_CLIENT_VERSION'), '未知时要告诉用户实际读的是哪个变量');
assert.ok(unknown.detail.includes('DSH_APP_VERSION'), '未知时要告诉用户独立版变量');

const newer = assessDshVersion('0.2.3');
assert.equal(newer.level, 'warn');
assert.ok(newer.detail.includes(TESTED_DSH_VERSION), '版本不同时要告诉用户验证过哪个');
assert.ok(newer.fix.includes('插件体检'));

console.log('✅ dsh-compat：CLIENT→APP→旧变量 / trim / v 前缀 / 三态文案 通过');
