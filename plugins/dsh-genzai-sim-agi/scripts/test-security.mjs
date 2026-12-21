#!/usr/bin/env node
/**
 * test-security.mjs —— 安全中心的契约测试（离线，不碰真实用户数据）。
 *
 * 断言的都是「不能退化」的硬约束：
 *   1. 报告里**没有**任何密钥原文（这是整个模块存在的理由）；
 *   2. 报告能正确识别「已配置」与「未配置」；
 *   3. 日志命中只给标签，不给原文；
 *   4. 路径脱敏（不含真实用户名）；
 *   5. 加固动作对不存在的文件不报失败（跳过而不是 error）。
 *
 * 所有文件都在系统临时目录里造，DSH_HOME 指向临时目录后再 import 被测模块。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-security-'));
process.env.DSH_HOME = tmp;
process.env.SURFCORE_ROOT = tmp;
process.env.SURFCORE_BILI_CONFIG = path.join(tmp, 'surfcore', 'bili.config.json');

const rootDir = path.join(tmp, 'surfcore');
fs.mkdirSync(rootDir, { recursive: true });
// paths.js 用「config.json + src/bridge.js 同时存在」来认仓库根；两个都要造，
// 否则 QQBOT_ROOT 会回落到真实仓库，测试就测不到这份假配置了。
fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'src', 'bridge.js'), '// test fixture\n', 'utf8');

// 假配置：一个真 token + 一个普通字段。
const TOKEN = 'sk-TESTONLY0000000000000000000000';
const QQ_CONFIG = path.join(tmp, 'config.json');
fs.writeFileSync(QQ_CONFIG, JSON.stringify({
  ownerQQ: '10001',
  snowluma: { accessToken: TOKEN, wsUrl: 'ws://127.0.0.1:3001' },
}, null, 2), 'utf8');

// 假日志：一条含 token，一条正常回环/日期，一条干净。
fs.writeFileSync(path.join(rootDir, 'plugin.log'), [
  `[2026-11-07T00:00:00.000Z] 启动 ok token=${TOKEN}`,
  '[2026-11-07T00:00:01.000Z] 连接 127.0.0.1:3100，命令 cmd-20261121-0028',
  '[2026-11-07T00:00:02.000Z] 普通日志，没有密钥',
].join('\n'), 'utf8');
fs.mkdirSync(path.join(rootDir, 'memory'), { recursive: true });
fs.writeFileSync(path.join(rootDir, 'memory', 'memory-card.json'), JSON.stringify({ version: 1, records: [] }), 'utf8');

const { securityReport, hardenSecrets, archivePluginLog, SECRET_FILES } = await import('../lib/security.js');

// 1) 报告里不能出现密钥原文
const report = securityReport({});
const serialized = JSON.stringify(report);
assert.equal(serialized.includes(TOKEN), false, '安全报告泄露了密钥原文');
assert.equal(serialized.includes(TOKEN.slice(0, 12)), false, '安全报告泄露了密钥前缀');

// 2) 识别「已配置」
const qqEntry = report.secrets.find((s) => s.id === 'qq-config');
assert.ok(qqEntry, '报告里没有 qq-config 条目');
assert.equal(qqEntry.configured, true, 'qq-config 应被识别为已配置');
const biliEntry = report.secrets.find((s) => s.id === 'bili-config');
assert.equal(biliEntry.configured, false, '不存在的 bili 配置应显示未配置');

// 3) 日志命中只给标签
assert.ok(report.log.hits.length >= 1, '日志里的 token 没被命中');
assert.equal(JSON.stringify(report.log.hits).includes(TOKEN), false, '日志命中里带了原文');
assert.ok(report.log.hits.every((h) => typeof h.label === 'string' && h.label.length > 0), '命中项缺少中文标签');
assert.equal(report.privacyPolicyVersion, 4, '隐私策略版本应为 v4');
assert.equal(
  report.log.hits.some((h) => h.kind === 'ip' || h.kind === 'bare-long-number'),
  false,
  '回环地址/日期/命令编号不应再算日志敏感命中',
);

// 3b) 日志归档：移到可恢复的 trash，当前日志清空，再扫为 0
const archived = archivePluginLog({ reason: 'test-security' });
assert.equal(archived.ok, true, `日志归档应成功：${JSON.stringify(archived)}`);
assert.ok(archived.bytes > 0, '归档应记录字节数');
assert.equal(fs.statSync(path.join(rootDir, 'plugin.log')).size, 0, '归档后当前 plugin.log 应为空');
const trashRoot = path.join(rootDir, 'trash');
const trashIds = fs.readdirSync(trashRoot).filter((name) => fs.statSync(path.join(trashRoot, name)).isDirectory());
assert.equal(trashIds.length, 1, '应生成一个归档目录');
const manifestFile = path.join(trashRoot, trashIds[0], 'manifest.json');
assert.ok(fs.existsSync(manifestFile), '归档目录应有 manifest.json');
const archiveManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
assert.equal(archiveManifest.files[0].group, 'logs');
assert.equal(archiveManifest.files[0].root, 'data');
assert.equal(archiveManifest.files[0].rel, 'plugin.log');
assert.equal(securityReport().log.hits.length, 0, '归档后再扫应为 0');
const again = archivePluginLog();
assert.equal(again.ok, true);
assert.equal(again.skipped, 'empty', '空日志再归档应 skipped=empty');

// 4) 路径脱敏：不能出现临时目录的真实绝对路径
assert.equal(serialized.includes(tmp), false, '报告泄露了真实绝对路径');
assert.ok(report.secrets.every((s) => /^(\$DSH_HOME|\$GENZAI_DATA|\$GENZAI_PROGRAM|%USERPROFILE%)/.test(s.path)), '路径没有脱敏');

// 5) 加固：缺文件要跳过，不能报失败；每一项都要有 id/target/ok
const harden = hardenSecrets();
assert.equal(typeof harden.ok, 'boolean', '加固结果必须有 ok 布尔（真实 ACL 可能受系统策略影响）');
assert.ok(harden.applied.length >= 5, '加固要覆盖目录与受保护文件');
for (const row of harden.applied) {
  assert.ok(row.id && row.target && typeof row.ok === 'boolean', `加固项结构不对：${JSON.stringify(row)}`);
  if (!row.ok) assert.ok(typeof row.error === 'string' && row.error.length > 0, `失败的加固项必须给原因：${row.id}`);
  assert.ok(!JSON.stringify(row).includes(TOKEN), '加固结果不许带密钥原文');
}
assert.ok(harden.applied.some((a) => a.skipped === 'missing'), '不存在的目录/文件应标记 skipped');
assert.ok(typeof harden.note === 'string' && harden.note.length > 0, '加固必须说明平台差异');
assert.ok(harden.manual === '' || harden.manual.includes('icacls'), '失败时给手工命令');

// 6) 结构：每条检查项必须有 id/title/ok/detail
assert.ok(report.checks.length >= 4, '检查项太少');
for (const check of report.checks) {
  assert.ok(check.id && check.title, `检查项缺少 id/title：${JSON.stringify(check)}`);
  assert.equal(typeof check.ok, 'boolean', `检查项 ${check.id} 的 ok 不是布尔`);
  assert.ok(typeof check.detail === 'string', `检查项 ${check.id} 缺少 detail`);
}
assert.ok(SECRET_FILES.length >= 4, '受保护文件清单太少');

// 6.1) P15-R1：新增的真数据字段必须在
const ids = report.checks.map((c) => c.id);
for (const want of ['exposure', 'acl', 'secret-files', 'log-leak', 'developer-mode', 'state-dir']) {
  assert.ok(ids.includes(want), `缺少检查项 ${want}`);
}
assert.ok(['loopback', 'exposed', 'unknown'].includes(report.exposure.status), '外网可达状态必须是三选一');
assert.equal(report.exposure.status, 'unknown', '没配置探测时必须是 unknown（不猜安全）');
assert.equal(report.developerMode.enabled, false, '默认不开开发者模式');
assert.equal(report.gate.blocked, false, 'unknown 不拦（可用性优先）');
assert.ok(report.platformCapabilities && typeof report.platformCapabilities === 'object', '缺少平台能力说明');
assert.ok(Array.isArray(report.acl) && report.acl.length >= 5, '目录权限清单太少');
for (const row of report.acl) {
  assert.ok(row.id && row.label && row.path, `目录权限项结构不对：${JSON.stringify(row)}`);
  assert.ok(row.hardened === true || row.hardened === false || row.hardened === null, 'hardened 只允许 true/false/null');
  assert.ok(!String(row.path).includes(tmp), '目录权限路径必须脱敏');
}
assert.ok(Array.isArray(report.events), '缺少安全事件数组');
assert.ok(ids.includes('integrity'), '缺少本体文件检查项');
assert.ok(report.integrity && ['ok', 'drift', 'unknown'].includes(report.integrity.status), '本体文件状态必须是三选一');
assert.ok(Array.isArray(report.integrity.changed) && Array.isArray(report.integrity.added) && Array.isArray(report.integrity.removed), '本体文件差异必须是数组');
assert.ok(report.integrity.changed.every((row) => row.path && !path.isAbsolute(row.path)), '差异路径必须相对');
assert.ok(report.attack && typeof report.attack.lockouts24h === 'number', '缺少攻击面摘要');
assert.ok(report.securityFiles?.mode && report.securityFiles?.events, '缺少安全文件路径说明');

// 7) P76-S8：旧扩展能力闸门（ExtensionHost/扩展权限检查项）已随退场移除；新适配器不直接拿凭据路径，只经内核 resolveSecret(ref)。
assert.ok(!report.checks.some((c) => c.id === 'extension-capabilities'), '旧扩展权限检查项已移除');
assert.ok(report.extensions === undefined && !JSON.stringify(report).includes('extension'), '安全报告不再含旧扩展字段/文案');
assert.ok(!fs.existsSync(path.join(import.meta.dirname, '..', 'lib', 'extensions.js')), '旧 ExtensionHost 模块已删除');
assert.ok(!fs.existsSync(path.join(import.meta.dirname, '..', 'extensions')), '旧扩展示例目录已删除');
assert.ok(!('extensions' in report) && !fs.existsSync(path.join(import.meta.dirname, '..', 'lib', 'routes', 'extensions.js')), '安全报告无旧扩展字段且旧扩展路由模块已删除');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`✓ test-security：${report.checks.length} 个检查项、${report.secrets.length} 个受保护文件、${report.log.hits.length} 条日志命中，未泄露原文`);
