#!/usr/bin/env node
// @domain config-security,release
/**
 * @file scripts/test-p79-install-command.mjs
 * @role P79-S4（D6-BE-05）npm 安装不拼 shell 的门禁（纯函数，不联网、不真跑 npm）。
 *   覆盖：npmCliCandidates 顺序/绝对路径；npmInstallCommand 的 argv[0]=process.execPath、
 *   argv 含 npm-cli.js、shell===false；候选①优先、缺失时走候选②；缺 npm-cli.js 时
 *   返回 NPM_CLI_NOT_FOUND（code/error/hint）且不回退 shell:true；runCommand 源码不再用 shell。
 * 用法：node scripts/test-p79-install-command.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  npmCliCandidates, npmInstallCommand,
} from '../plugins/dsh-genzai-sim-agi/lib/services/install.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'services', 'install.js');
let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };

// ── 1) 候选路径：顺序固定、绝对路径、都指向 npm-cli.js ──────────────────
const candidates = npmCliCandidates('C:\\Program Files\\nodejs\\node.exe');
eq(candidates, [
  path.resolve('C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'),
  // ②是 Unix 布局（/usr/bin/node → /usr/lib/node_modules/npm）；Windows 上解析结果随盘符，
  // 这里只断言"派生自 dirname(execPath)/../lib"，不假设盘符结构。
  path.resolve('C:\\Program Files\\nodejs\\..\\lib\\node_modules\\npm\\bin\\npm-cli.js'),
], '候选路径顺序应是 ①<node>/node_modules ②<node>/../lib/node_modules');
ok(candidates.every((p) => path.isAbsolute(p) && p.endsWith(path.join('bin', 'npm-cli.js'))), '候选路径应是绝对 npm-cli.js');

// ── 1b) 兼容路径：npm_execpath 优先；PATH 目录与 Windows 常见安装位置兜底 ──
// P79-S7：这些是本测试的**假路径**（不指向真实机器）；统一用 `C:\test` / `D:\out` 夹具占位前缀，
// 免得被 `test-release-privacy` 当成「本机绝对路径外泄」（该门禁的 fixtures 分类只认这类占位根）。
const viaExecpath = npmCliCandidates('C:\\test\\node\\node.exe', { env: { npm_execpath: 'C:\\test\\tools\\npm-cli.js' } });
eq(viaExecpath[0], path.resolve('C:\\test\\tools\\npm-cli.js'), 'npm_execpath 应成为第一候选');
const viaPath = npmCliCandidates('C:\\test\\node\\node.exe', {
  env: {},
  pathDirs: ['C:\\test\\npm-global', 'D:\\out\\nodejs'],
});
ok(viaPath.includes(path.resolve('C:\\test\\npm-global\\node_modules\\npm\\bin\\npm-cli.js')), 'PATH 目录应提供 node_modules/npm 候选');
ok(viaPath.includes(path.resolve('D:\\out\\nodejs\\npm-cli.js')), 'PATH 目录应提供 npm-cli.js 直接候选');
const viaEnvPath = npmCliCandidates('C:\\test\\node\\node.exe', { env: { PATH: 'C:\\test\\npm-global' } });
ok(viaEnvPath.includes(path.resolve('C:\\test\\npm-global\\node_modules\\npm\\bin\\npm-cli.js')), '未显式给 pathDirs 时应读 env.PATH');
const pathFound = npmInstallCommand({
  env: { PATH: 'C:\\test\\npm-global' },
  exists: (p) => p === path.resolve('C:\\test\\npm-global\\node_modules\\npm\\bin\\npm-cli.js'),
});
ok(pathFound.ok === true, '只靠 PATH 找到 npm-cli.js 时应成功');
eq(pathFound.args[0], path.resolve('C:\\test\\npm-global\\node_modules\\npm\\bin\\npm-cli.js'), 'PATH 候选也应成为 argv[1]');
eq(pathFound.shell, false, 'PATH 候选也不开 shell');

// ── 2) 找到 npm-cli.js：argv[0] 是 process.execPath、argv 含 npm-cli.js、shell:false ──
const realCandidates = npmCliCandidates(process.execPath);
const found = npmInstallCommand({ exists: (p) => p === realCandidates[0] });
ok(found.ok === true, '候选①存在时应成功');
eq(found.cmd, process.execPath, 'argv[0] 必须是 process.execPath（不是 npm.cmd）');
eq(found.args[0], realCandidates[0], 'argv[1] 应是 npm-cli.js 绝对路径');
eq(found.args.slice(1), ['install', '--no-audit', '--no-fund'], 'npm 参数应原样跟随');
eq(found.shell, false, 'shell 必须是 false');
ok(path.isAbsolute(found.args[0]) && found.args[0].endsWith(path.join('bin', 'npm-cli.js')), 'npm-cli.js 应是绝对路径');

// ── 3) 候选①缺失、②存在：应降级到 ②，但仍是 execPath + npm-cli.js + shell:false ──
const fallback = npmInstallCommand({ exists: (p) => p === realCandidates[1] });
ok(fallback.ok === true, '候选②存在时应成功');
eq(fallback.args[0], realCandidates[1], '应使用候选②的 npm-cli.js');
eq(fallback.cmd, process.execPath, '降级候选不应改变 argv[0]');
eq(fallback.shell, false, '降级候选也不开 shell');

// ── 4) 找不到 npm-cli.js：结构化失败，且绝不回退 shell:true ─────────────
const missing = npmInstallCommand({ exists: () => false });
eq(missing.ok, false, '找不到时应失败');
eq(missing.code, 'NPM_CLI_NOT_FOUND', '失败码应是 NPM_CLI_NOT_FOUND');
ok(Boolean(missing.error) && missing.error.includes('npm-cli.js'), '失败应带 error');
ok(Boolean(missing.hint) && /Node/i.test(missing.hint), '失败应带可执行 hint');
eq(missing.shell, false, '失败时也绝不能回退 shell:true');
eq(missing.args, [], '失败时不应给可执行 argv');
eq(missing.cmd, '', '失败时不应给可执行 cmd');

// ── 5) 本机真实环境：无论找没找到，shell 都必须是 false ─────────────────
const real = npmInstallCommand();
eq(real.shell, false, '真实环境下 shell 必须是 false');
if (real.ok) {
  eq(real.cmd, process.execPath, '真实环境的 argv[0] 应是 process.execPath');
  ok(real.args[0].endsWith(path.join('bin', 'npm-cli.js')), '真实环境的 argv 应含 npm-cli.js');
} else {
  eq(real.code, 'NPM_CLI_NOT_FOUND', '本机没装 npm 时应返回结构化失败');
  console.log(`  · 本机 Node 未自带 npm-cli.js（${process.execPath}）；纯函数默认不扫 PATH，生产调用会带 process.env 再找 PATH/常见位置；不降级 shell`);
}

// ── 6) 源码级：runCommand 不再按平台开 shell，也没有 npm.cmd 分支 ──────
const source = fs.readFileSync(SRC, 'utf8');
ok(!/shell:\s*process\.platform/.test(source), 'runCommand 不应再按平台开 shell');
ok(/shell:\s*false/.test(source), 'runCommand 应显式 shell:false');
ok(!/['"]npm\.cmd['"]/.test(source), '不应再用 npm.cmd（shell 专属）');
ok(/npmInstallCommand\(\{/.test(source), 'runInstall 应通过 npmInstallCommand({ env: process.env }) 取命令');

console.log(`\n✓ test-p79-install-command 通过（${checks} 项断言）`);
