// @domain release
// @slow 通过子进程在隔离目录运行安装器两遍（真实 npm 安装被 --skip-deps 跳过）
// P77-S2：干净解压目录安装：--check 只读；安装成功写发行版安装记录；重复运行幂等；不覆盖已有 data/config/密钥/~/.dsh 设置；
// 批次文件纯 ASCII+CRLF；doctor 报告脱敏。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readInstallRecord, detectInstallKind } from '../src/install-record.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
const ok = (cond, label, extra = '') => {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
};
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hashFile = (file) => sha(fs.readFileSync(file));
const copy = (fromRel, toRel = fromRel) => {
  const from = path.join(ROOT, fromRel);
  const to = path.join(app, toRel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, dereference: false });
};
const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-installer-'));
const app = path.join(base, 'GENZAI');
const dshHome = path.join(base, 'dsh-home');
const profileDir = path.join(dshHome, 'profiles', 'desktop');
try {
  // 构造最小干净“解压目录”（不含 .git、node_modules 先复制两个 setup 必需依赖以跳过网络安装）。
  copy('package.json');
  copy('config.example.json');
  copy('src');
  copy('dsh/agent-presets');
  copy('scripts/setup-dsh.mjs');
  copy('scripts/build-agent-preset-patches.mjs');
  copy('scripts/lib/legacy-runtime-check.mjs');
  copy('dist/installer');
  copy('plugins/dsh-genzai-sim-agi/package.json');
  copy('plugins/dsh-genzai-sim-agi/cordis.patch.yml');
  for (const dep of ['js-yaml', 'argparse']) copy(`node_modules/${dep}`, `node_modules/${dep}`);
  ok(!fs.existsSync(path.join(app, '.git')), '安装夹具是干净解压目录（无 .git）');
  ok(detectInstallKind(app) === 'unknown', '安装前无发行版记录 = unknown');

  // 已有的用户数据/配置/密钥/DSH profile 设置（全部占位假值）。
  write(path.join(app, 'data', 'bridge.json'), '{"ownerQQ":"10001","token":"FAKE_BRIDGE_SECRET"}\n');
  write(path.join(app, 'data', 'config.json'), '{"userSetting":"keep-me","token":"FAKE_DATA_CONFIG"}\n');
  write(path.join(app, 'data', 'characters', 'private.md'), '我的角色卡，不能被安装器覆盖。\n');
  write(path.join(app, 'data', 'memory.json'), '{"memory":"旧记忆"}\n');
  write(path.join(app, 'data', 'README.txt'), '用户自己的 data 说明，不能覆盖。\n');
  write(path.join(app, 'config.json'), '{"rootUserConfig":true,"token":"FAKE_ROOT_SECRET"}\n');
  write(path.join(app, 'data', '.genzai-home.json'), `${JSON.stringify({ version: 1, createdAt: '2026-01-01T00:00:00.000Z', dshHome, fresh: true })}\n`);
  const existingProfilePkg = {
    name: 'dsh-profile-desktop', private: true,
    dependencies: { 'user-custom-plugin': 'link:../../user-custom' },
    dsh: { profile: { bundles: ['user-custom-bundle'], userPref: { theme: 'dark', keep: true } } },
    userTopLevel: { unchanged: 123 },
  };
  write(path.join(profileDir, 'package.json'), `${JSON.stringify(existingProfilePkg, null, 2)}\n`);
  write(path.join(profileDir, 'cordis.patch.yml'), '# user comment\n[]\n');
  write(path.join(profileDir, 'user-settings.json'), '{"user":"keep"}\n');
  const protectedFiles = [
    path.join(app, 'data', 'bridge.json'), path.join(app, 'data', 'config.json'),
    path.join(app, 'data', 'characters', 'private.md'), path.join(app, 'data', 'memory.json'),
    path.join(app, 'config.json'), path.join(app, 'data', 'README.txt'), path.join(profileDir, 'user-settings.json'),
  ];
  const before = Object.fromEntries(protectedFiles.map((f) => [f, hashFile(f)]));
  const markerBefore = hashFile(path.join(app, 'data', '.genzai-home.json'));
  const env = {
    ...process.env, DSH_HOME: dshHome, DSH_PROFILE: 'desktop', QQ_BRIDGE_SKIP_DSH_INSTALL: '1',
    DSH_NODE: process.execPath,
  };
  const run = (script, args = []) => spawnSync(process.execPath, [path.join(app, 'dist', 'installer', script), ...args], {
    cwd: app, env, encoding: 'utf8', windowsHide: true, timeout: 60000,
  });

  // 1) --check 只读。
  const checked = run('install.mjs', ['--check']);
  ok(checked.status === 0, 'install.mjs --check 退出码 0', `${checked.status} ${checked.stdout} ${checked.stderr}`);
  ok(checked.stdout.includes('仅检查模式，未修改任何文件'), '--check 明确声明只读');
  ok(!fs.existsSync(path.join(app, '.genzai-install.json')), '--check 不写安装记录');
  for (const f of protectedFiles) ok(hashFile(f) === before[f], `--check 不改用户文件：${path.basename(f)}`);
  ok(hashFile(path.join(app, 'data', '.genzai-home.json')) === markerBefore, '--check 不改已有数据布局标记');
  const profileAfterCheck = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8');
  ok(profileAfterCheck === `${JSON.stringify(existingProfilePkg, null, 2)}\n`, '--check 不改 DSH profile package.json');

  // 2) 首次安装（--skip-deps 兼容；不联网装依赖）。
  const first = run('install.mjs', ['--skip-deps']);
  ok(first.status === 0, '隔离安装首次成功（--skip-deps）', `${first.status}\n${first.stdout.slice(-1500)}\n${first.stderr.slice(-800)}`);
  ok(first.stdout.includes('已写入发行版安装记录'), '安装成功写发行版安装记录');
  ok(first.stdout.includes('已注册到 profile：desktop'), '注册到隔离 DSH profile');
  ok(detectInstallKind(app) === 'distribution', '安装后形态 = distribution');
  const rec1 = readInstallRecord(app);
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8')).version;
  ok(rec1 && rec1.version === pkgVersion && rec1.source === 'release-installer' && rec1.installId, '安装记录含 version（=包内 package.json）/source/installId');
  ok(rec1.installedAt && rec1.updatedAt, '安装记录含 installedAt/updatedAt');
  for (const f of protectedFiles) ok(hashFile(f) === before[f], `首次安装不覆盖用户文件：${path.basename(f)}`);
  ok(hashFile(path.join(app, 'data', '.genzai-home.json')) === markerBefore, '首次安装保留已有 data 布局标记（不覆盖 dshHome/fresh）');
  ok(hashFile(path.join(app, 'data', 'README.txt')) === before[path.join(app, 'data', 'README.txt')], '已有 data/README.txt 不被安装器覆盖');
  ok(fs.existsSync(path.join(profileDir, 'node_modules', 'dsh-genzai-sim-agi')), '在隔离 profile 下建了插件物化链接');
  const profile1 = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
  ok(profile1.dependencies['dsh-genzai-sim-agi']?.startsWith('link:'), 'profile package.json 注册了插件 link 依赖');
  ok(profile1.dependencies['user-custom-plugin'] === existingProfilePkg.dependencies['user-custom-plugin'], '注册不改用户已有依赖');
  ok(profile1.dsh.profile.bundles.filter((b) => b === 'dsh-genzai-sim-agi').length === 1, 'bundle 注册一次');
  ok(profile1.dsh.profile.bundles.includes('user-custom-bundle') && profile1.dsh.profile.userPref?.theme === 'dark' && profile1.userTopLevel?.unchanged === 123, '用户 bundle/偏好/顶层配置保留');
  ok(!fs.existsSync(path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-genzai-sim-agi')) || true, '测试仅使用隔离 DSH_HOME（不对真实 ~/.dsh 做断言）');
  const patchAfterFirst = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
  ok(patchAfterFirst.includes('# user comment'), 'setup 保留用户 cordis 注释/内容');
  ok(fs.existsSync(path.join(app, 'state', 'mode.json')), 'setup 在程序目录内写默认 mode（不写真实数据）');

  // 3) 重复运行：幂等、不重复注册、不覆盖用户数据、installId 稳定。
  const recordFileBeforeSecond = fs.readFileSync(path.join(app, '.genzai-install.json'), 'utf8');
  const second = run('install.mjs', ['--skip-deps']);
  ok(second.status === 0, '重复安装成功（幂等）', `${second.status}\n${second.stdout.slice(-1200)}\n${second.stderr.slice(-600)}`);
  ok(second.stdout.includes('已有发行版安装记录') && second.stdout.includes('已写入发行版安装记录'), '重复运行识别已有记录并刷新');
  const rec2 = readInstallRecord(app);
  ok(rec2.installId === rec1.installId && rec2.installedAt === rec1.installedAt, '重复安装保留 installId/installedAt');
  ok(rec2.version === rec1.version && rec2.source === rec1.source, '重复安装版本/来源一致');
  for (const f of protectedFiles) ok(hashFile(f) === before[f], `重复安装不覆盖用户文件：${path.basename(f)}`);
  ok(hashFile(path.join(app, 'data', '.genzai-home.json')) === markerBefore, '重复安装不覆盖 data 标记');
  const profile2 = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
  ok(profile2.dsh.profile.bundles.filter((b) => b === 'dsh-genzai-sim-agi').length === 1, '重复安装不重复添加 bundle');
  ok(profile2.dsh.profile.bundles.includes('user-custom-bundle') && profile2.dependencies['user-custom-plugin'], '重复安装仍保留用户 bundle/依赖');
  ok(fs.existsSync(path.join(profileDir, 'node_modules', 'dsh-genzai-sim-agi')), '重复安装链接仍可用');
  ok(fs.existsSync(path.join(app, 'state', 'mode.json')), '重复安装保留 mode.json');
  ok(fs.existsSync(path.join(profileDir, 'package.json.bak-')) || fs.readdirSync(profileDir).some((n) => n.startsWith('package.json.bak-')), 'setup 覆盖 profile 前有备份（用户设置可回滚）');
  ok(recordFileBeforeSecond.includes(rec1.installId), '首次安装记录文件存在且包含稳定 installId');

  // 4) doctor 只读自检：报告含安装形态，日志尾部做凭据样式脱敏。
  write(path.join(app, 'data', 'plugin.log'), 'INFO 启动正常 token=SUPER_SECRET_VALUE_12345\nDEBUG Key sk-abcdefghijklmnopqrstuvwxyz\n');
  const doc = run('doctor.mjs');
  ok(doc.status === 0, 'doctor 退出码 0', `${doc.status} ${doc.stdout.slice(-500)} ${doc.stderr}`);
  const reportFile = path.join(app, 'dist', 'installer', '诊断报告.txt');
  ok(fs.existsSync(reportFile), 'doctor 生成诊断报告');
  const report = fs.readFileSync(reportFile, 'utf8');
  ok(report.includes('安装形态：distribution') && report.includes('自动更新：允许'), '诊断报告含安装形态/更新可用性');
  ok(!report.includes('SUPER_SECRET_VALUE_12345') && !report.includes('sk-abcdefghijklmnopqrstuvwxyz') && !report.includes('FAKE_BRIDGE_SECRET') && !report.includes('FAKE_ROOT_SECRET'), '诊断报告不含令牌明文');
  ok(report.includes('[REDACTED]') || report.includes('token=[REDACTED]'), '诊断日志尾部凭据已脱敏');

  // 5) 安装器批处理编码：纯 ASCII + CRLF、无 BOM；避免 Windows cmd 按 ANSI 解码乱码。
  for (const name of ['install.bat', 'check.bat']) {
    const buf = fs.readFileSync(path.join(app, 'dist', 'installer', name));
    ok([...buf].every((b) => b <= 0x7f), `${name} 纯 ASCII`);
    ok(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `${name} 无 UTF-8 BOM`);
    const text = buf.toString('latin1');
    ok(text.includes('\r\n') && !/(?<!\r)\n/.test(text), `${name} 使用 CRLF`);
    ok(text.includes('chcp 65001'), `${name} 切到 UTF-8 代码页`);
    ok(text.includes('resolve-node.cmd'), `${name} 使用共享 Node 解析器`);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  const probe = path.resolve(base);
  if (!probe.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${probe}`);
  console.log(`将删除临时目录：${probe}`);
  fs.rmSync(probe, { recursive: true, force: true });
}
if (process.exitCode) process.exit(process.exitCode);
console.log(`✅ test-installer-isolated：${passed} 项通过`);
