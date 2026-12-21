// E3：DSH 版本变量的读取顺序与体检文案。
//
// 背景（第三轮诊断 P0-3）：`lib/dsh-compat.js` 原来只读 `DSH_VERSION`，而当时那代 DSH
// 的 asar 里这个变量出现 0 次；Desktop 实际提供 `DSH_CLIENT_VERSION`，独立版提供
// `DSH_APP_VERSION`。读错变量 = 体检永远显示“没拿到 DSH 版本”，升级后也不会提醒。
//
// P79-S2 Q6B：已验证基线改成 0.3.0-rc.4（电脑操作/CUA 是 0.3 之后才有的能力，0.2.x 不算已验证）。
import assert from 'node:assert/strict';
import { TESTED_DSH_VERSION, assessDshVersion, resolveDshVersion } from '../plugins/dsh-genzai-sim-agi/lib/dsh-compat.js';

const detailIncludes = (detail, needle, message) => {
  assert.ok(String(detail).includes(needle), `${message}（实际：${detail}）`);
};

assert.equal(TESTED_DSH_VERSION, '0.3.0-rc.4');

// 1) 读取顺序：CLIENT → APP → 旧 DSH_VERSION
assert.equal(resolveDshVersion({
  DSH_CLIENT_VERSION: '0.3.0-rc.4',
  DSH_APP_VERSION: '9.9.9',
  DSH_VERSION: '1.0.0',
}), '0.3.0-rc.4', 'Desktop 的 DSH_CLIENT_VERSION 必须优先');

assert.equal(resolveDshVersion({
  DSH_CLIENT_VERSION: '   ',
  DSH_APP_VERSION: '0.2.3',
  DSH_VERSION: '1.0.0',
}), '0.2.3', 'CLIENT 为空时回退 APP');

assert.equal(resolveDshVersion({ DSH_APP_VERSION: '', DSH_VERSION: '0.2.1' }), '0.2.1', 'APP 为空时回退旧变量');

assert.equal(resolveDshVersion({ DSH_CLIENT_VERSION: ' 0.3.0-rc.4 ' }), '0.3.0-rc.4', '两侧空白要 trim');
assert.equal(resolveDshVersion({}), '', '都没有时返回空串');
assert.equal(resolveDshVersion({ DSH_CLIENT_VERSION: '', DSH_APP_VERSION: '', DSH_VERSION: '' }), '', '空串不算值');

// 2) 体检三态
const known = assessDshVersion(TESTED_DSH_VERSION);
assert.equal(known.level, 'ok');
detailIncludes(known.detail, `当前 ${TESTED_DSH_VERSION}（已验证）`, '等值文案要写「当前 X（已验证）」');

// 带 v 前缀/空白也按“已验证”处理（显示保留宿主原值）。
assert.equal(assessDshVersion(`v${TESTED_DSH_VERSION}`).level, 'ok', 'v 前缀不能导致误报');
assert.equal(assessDshVersion(`  ${TESTED_DSH_VERSION}  `).level, 'ok', '空白不能导致误报');

const unknown = assessDshVersion('');
assert.equal(unknown.level, 'warn');
detailIncludes(unknown.detail, 'DSH_CLIENT_VERSION', '未知时要告诉用户实际读的是哪个变量');
detailIncludes(unknown.detail, 'DSH_APP_VERSION', '未知时要告诉用户独立版变量');

const newer = assessDshVersion('0.3.1');
assert.equal(newer.level, 'warn');
detailIncludes(newer.detail, `当前 0.3.1；本插件只在 ${TESTED_DSH_VERSION} 上验证过`, '不等值文案要写当前版本 + 只在哪个版本验证过');
detailIncludes(newer.detail, '电脑操作等 0.3+ 能力依赖该版本', '不等值文案要说明电脑操作依赖 0.3+');
detailIncludes(newer.detail, '升级后先看插件体检', '不等值文案要指向插件体检');
assert.ok(newer.fix.includes('插件体检'));

// 0.2.x 不能算「已验证」（Q6B 口径）：即使旧基线曾经是它。
assert.equal(assessDshVersion('0.2.2-rc.1').level, 'warn', '0.2.x 不算已验证（没有电脑操作能力）');

console.log('✅ dsh-compat：CLIENT→APP→旧变量 / trim / v 前缀 / 三态文案（基线 0.3.0-rc.4）通过');