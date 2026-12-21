// P28-R4：安全页结构 + 侧栏唯一入口（源码契约；渲染见 test-ui-render）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const securityUi = read('plugins/dsh-genzai-sim-agi/src-ui/16-security.js');
const appUi = read('plugins/dsh-genzai-sim-agi/src-ui/17-app.js');
const securityLib = read('plugins/dsh-genzai-sim-agi/lib/security.js');
const systemRoute = read('plugins/dsh-genzai-sim-agi/lib/routes/system.js');

// P77-S4：一条紧凑安全结论 + 2×2 四张固定高度卡片（全部默认可见）。
assert.ok(securityUi.includes('className: "qbw-card qbw-sec-verdict"') && securityUi.includes('安全结论') && securityUi.includes('"data-sec-verdict": "1"'), '缺少安全结论条');
for (const title of ['检查与风险', '留下的记录', '我的数据', '高级工具']) {
  assert.ok(securityUi.includes(`title: "${title}"`), `缺少固定卡：${title}`);
}
for (const id of ['checks', 'records', 'data', 'advanced']) {
  assert.ok(securityUi.includes(`id: "${id}"`), `缺少卡片 id：${id}`);
}
// 小字/问号规矩：解释进 HoverHint，不常显大段。
assert.ok(securityUi.includes('HoverHint'), '安全检查缺少问号解释');
assert.ok(securityUi.includes('重建基线') && securityUi.includes('rebaseline'), '缺少重建基线动作');
assert.ok(securityUi.includes('归档日志') && securityUi.includes('archive-log'), '缺少日志归档动作');
assert.ok(securityLib.includes('archivePluginLog'), '安全服务缺少日志归档实现');
assert.ok(systemRoute.includes("action === 'archive-log'") && systemRoute.includes('LOG_ARCHIVE_CONFIRM'), '路由缺少日志归档');
assert.ok(securityUi.includes('跨会话记忆申请') && securityUi.includes('skillReports'), '记录分组缺少记忆申请/技巧汇报');

// 侧栏唯一入口：设置只挂指引卡。
assert.ok(appUi.includes('function SettingsPointer'), '缺少设置页指引卡');
assert.ok(/settings\.section[\s\S]{0,300}SettingsPointer/.test(appUi), 'settings.section 仍挂控制台');
assert.ok(/sidebar\.panellist[\s\S]{0,400}SidebarPanel/.test(appUi) || appUi.includes('h(SidebarPanel)'), '缺少侧栏面板注册');
assert.ok(!/settings\.section[\s\S]{0,300}QQBIliWhaleSection/.test(appUi), 'settings.section 不应再挂完整控制台');

// 后端：完整性 + 攻击面 + 重建 action。
assert.ok(securityLib.includes('integrityReport') && securityLib.includes('rebaselineIntegrity'), '安全报告未接入完整性');
assert.ok(securityLib.includes('attack') && securityLib.includes('lockouts24h'), '安全报告缺少攻击面摘要');
assert.ok(systemRoute.includes("action === 'rebaseline'") && systemRoute.includes('INTEGRITY_CONFIRM'), '路由缺少 rebaseline');
assert.ok(fs.existsSync(path.join(ROOT, 'src/integrity.js')), '缺少 src/integrity.js');
assert.ok(fs.existsSync(path.join(ROOT, 'docs/SECURITY.md')), '缺少 docs/SECURITY.md');

console.log('✓ test-p28-ui');
