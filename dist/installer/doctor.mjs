#!/usr/bin/env node
/**
 * GENZAI 自检器：只读环境、DSH 注册、插件日志、配置完整性和端口，
 * 生成「诊断报告.txt」方便直接发回。绝不读取或输出任何令牌明文。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveDataHome, dataPaths } from '../../src/data-home.js';
import { describeInstall } from '../../src/install-record.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, '..', '..');
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const PLUGIN_NAME = 'dsh-genzai-sim-agi';
// 用户数据根：由 src/data-home.js 决定（迁移前 ~/.dsh/surfcore，迁移后 <程序目录>/data）。
const DATA = dataPaths(resolveDataHome({ env: { ...process.env, DSH_HOME } }));
const lines = [];
const add = (line = '') => lines.push(line);

function probe(command, commandArgs) {
  try {
    const result = spawnSync(command, commandArgs, {
      encoding: 'utf8',
      windowsHide: true,
      shell: process.platform === 'win32',
      timeout: 20000,
    });
    return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  } catch (error) {
    return `(执行失败: ${error.message})`;
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function tail(file, count) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) return '(空)';
    // 诊断报告会发给别人：日志尾部再做一次凭据样式脱敏，绝不把明文令牌带出去。
    const redacted = text.split(/\r?\n/).slice(-count).join('\n')
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
      .replace(/\b(access[_-]?token|refresh[_-]?token|consoleToken|authorization|password|secret|cookie|token)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[REDACTED]');
    return redacted || '(空)';
  } catch {
    return '(没有这个文件)';
  }
}

function ports() {
  const out = probe('netstat', ['-ano']);
  const found = new Set();
  for (const raw of out.split(/\r?\n/)) {
    if (!/LISTENING/i.test(raw)) continue;
    for (const port of [3000, 3001, 3010, 3011, 3100]) {
      if (new RegExp(`[:.]${port}\\s`).test(raw)) found.add(port);
    }
  }
  return [...found].sort((a, b) => a - b);
}

add('=== GENZAI 诊断报告 ===');
add(`生成时间：${new Date().toLocaleString('zh-CN')}`);
add(`系统：${os.platform()} ${os.release()} (${os.arch()})`);
add(`Node：v${process.versions.node}`);
add(`DSH_HOME：${DSH_HOME}`);
add(`项目目录：${PACKAGE_ROOT}`);

add('\n--- 项目 ---');
const pkg = readJson(path.join(PACKAGE_ROOT, 'package.json'));
add(`package.json：${pkg ? `${pkg.name} v${pkg.version}` : '缺失或解析失败'}`);
const installInfo = describeInstall(PACKAGE_ROOT);
add(`安装形态：${installInfo.kind}（凭证：${installInfo.evidence}）；记录版本：${installInfo.recordedVersion || '(无)'}；installId：${installInfo.installId ? installInfo.installId.slice(0, 8) + '…' : '(无)'}`);
add(installInfo.kind === 'git'
  ? '自动更新：不适用（git 开发工作区，永不自动覆盖）'
  : installInfo.kind === 'distribution'
    ? '自动更新：允许（仅带安装记录的发行版；未配置官方发布源时不会假装已是最新）'
    : '自动更新：未检测到安装记录，不自动更新；请重新运行正式安装器');
add(`src/bridge.js：${fs.existsSync(path.join(PACKAGE_ROOT, 'src', 'bridge.js')) ? '存在' : '缺失'}`);
add(`插件目录：${fs.existsSync(path.join(PACKAGE_ROOT, 'plugins', PLUGIN_NAME)) ? '存在' : '缺失'}`);
const nm = path.join(PACKAGE_ROOT, 'node_modules');
if (!fs.existsSync(nm)) add('node_modules：不存在');
else {
  let link = '';
  try { if (fs.lstatSync(nm).isSymbolicLink()) link = fs.readlinkSync(nm); } catch {}
  add(link ? `node_modules：链接 → ${link}` : 'node_modules：真实目录');
}

add('\n--- DSH ---');
const profilesDir = path.join(DSH_HOME, 'profiles');
const profiles = fs.existsSync(profilesDir)
  ? fs.readdirSync(profilesDir).filter((n) => !n.startsWith('.') && fs.existsSync(path.join(profilesDir, n, 'package.json')))
  : [];
add(`profiles：${profiles.length ? profiles.join('、') : '(没有找到)'}`);
for (const profile of profiles) {
  const profilePkg = readJson(path.join(profilesDir, profile, 'package.json')) || {};
  const deps = profilePkg.dependencies || {};
  const bundles = profilePkg.dsh?.profile?.bundles || [];
  add(`  ${profile}: dependency=${deps[PLUGIN_NAME] ? '已注册' : '无'} / bundle=${bundles.includes(PLUGIN_NAME) ? '已启用' : '无'}`);
}

add('\n--- 端口 ---');
const open = ports();
add(`监听：${open.length ? open.join('、') : '(无)'}`);
add(`SnowLuma（3000/3001）：${open.some((p) => p === 3000 || p === 3001) ? '在线' : '未检测到'}`);
add(`桥接（3100）：${open.includes(3100) ? '在线' : '未运行'}`);

add('\n--- 配置（只报有/无，不读明文）---');
// P33-R3（R-12）：桥接配置在数据根（layout=data 时是 data/bridge.json），不是程序根。
// 以前读 PACKAGE_ROOT/config.json，迁移后永远输出"不存在或解析失败"。
const config = readJson(DATA.bridgeConfig);
if (!config) add(`${path.basename(DATA.bridgeConfig)}：不存在或解析失败`);
else {
  add(`${path.basename(DATA.bridgeConfig)}：存在${config.version ? `（version ${config.version}）` : ''}`);
  add(`ownerQQ：${config.ownerQQ ? '已设置' : '未设置'}`);
  add(`白名单群：${Array.isArray(config.allow?.groups) ? config.allow.groups.length : 0} 个`);
  add(`白名单私聊：${Array.isArray(config.allow?.private) ? config.allow.private.length : 0} 个`);
  add(`SnowLuma 地址：${config.snowluma?.wsUrl ? '已填' : '未填'}`);
  add(`SnowLuma 令牌：${config.snowluma?.accessToken ? '已填' : '未填'}`);
  add(`控制台令牌：${config.consoleToken ? '已生成' : '未生成'}`);
}

add('\n--- 插件日志（最后 15 行）---');
add(tail(path.join(DATA.home, 'plugin.log'), 15));

add('\n--- 桥接日志（最后 15 行）---');
// P33-R3（R-12）：运行态也跟随数据根（data/state/bridge.log）；旧布局才在程序根。
add(tail(path.join(DATA.state, 'bridge.log'), 15));

const report = `${lines.join('\n')}\n`;
const outFile = path.join(HERE, '诊断报告.txt');
fs.writeFileSync(outFile, report, 'utf8');
console.log(report);
console.log(`\n已写入：${outFile}`);
console.log('把这个文件发回即可（不含 QQ 号、令牌明文）。');
