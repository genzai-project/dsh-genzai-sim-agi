#!/usr/bin/env node
/**
 * GENZAI 安装器（Windows，离线/本地目录版）
 *
 * 设计目标：拿到完整项目目录的人，双击 install.bat 或运行本脚本，把
 * 「依赖 + DSH 插件 + 配置模板」装好；不下载任何东西，不碰 QQ 账号，
 * 不安装 SnowLuma（第三方运行时由用户自己装）。
 *
 * 用法：
 *   node install.mjs                 # 安装当前项目目录
 *   node install.mjs --check         # 只检查环境，不写任何文件
 *   node install.mjs --profile desktop
 *   node install.mjs --package D:\path\to\dsh-genzai-sim-agi
 *   node install.mjs --dsh-dir <盘符>:\Deepseek   # DSH 装在自定义/绿色目录时
 *
 * 退出码：0 成功 / 1 环境或安装失败 / 2 参数错误
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkLegacyRuntime, formatLegacyRuntime } from '../../scripts/lib/legacy-runtime-check.mjs';
import { describeInstall, writeInstallRecord } from '../../src/install-record.js';
// DSH 安装根解析与 src/node-path.js / scripts/setup-dsh.mjs 同源（唯一实现放 src/）。
import { DSH_LAYOUT, MIN_VERIFIED_DSH_VERSION, isVersionBelow, resolveDshPaths } from '../../src/dsh-paths.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const valueOf = (name, fallback = '') => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const CHECK_ONLY = has('--check');
const SKIP_DEPS = has('--skip-deps');
const PACKAGE_ROOT = path.resolve(valueOf('--package', path.resolve(HERE, '..', '..')));
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const PLUGIN_DIR = path.join(PACKAGE_ROOT, 'plugins', 'dsh-genzai-sim-agi');
// DSH 装在自定义目录（例如 <盘符>:\Deepseek）时，自带 node/pnpm/dsh.cmd 都不在 PATH。
// 解析逻辑与 scripts/resolve-node.cmd、scripts/lib/dsh-paths.ps1、src/node-path.js 同源。
const DSH_DIR_ARG = valueOf('--dsh-dir', '');
const DSH = resolveDshPaths({
  env: process.env,
  execPath: process.execPath,
  explicitRoot: DSH_DIR_ARG,
});

const say = (msg = '') => process.stdout.write(`${msg}\n`);
const ok = (msg) => say(`  [OK]   ${msg}`);
const warn = (msg) => say(`  [!!]   ${msg}`);
const step = (n, msg) => say(`\n=== ${n}. ${msg} ===`);

function nodeOk() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  return maj > 22 || (maj === 22 && min >= 13);
}

function listProfiles() {
  const dir = path.join(DSH_HOME, 'profiles');
  try {
    return fs.readdirSync(dir).filter((name) => {
      return !name.startsWith('.') && fs.existsSync(path.join(dir, name, 'package.json'));
    });
  } catch {
    return [];
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function packageOk() {
  const pkg = readJson(path.join(PACKAGE_ROOT, 'package.json'));
  return Boolean(pkg && ['genzai', 'dsh-genzai-sim-agi'].includes(pkg.name) && fs.existsSync(path.join(PACKAGE_ROOT, 'src', 'bridge.js')));
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: PACKAGE_ROOT,
    stdio: 'inherit',
    windowsHide: true,
    ...options,
  });
  return result.status === 0;
}

function probe(command, commandArgs) {
  try {
    const result = spawnSync(command, commandArgs, {
      cwd: PACKAGE_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      shell: process.platform === 'win32' && /\.cmd$/i.test(command),
      timeout: 20000,
    });
    return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  } catch (error) {
    return String(error?.message ?? error);
  }
}

function listeningPorts() {
  const out = probe('netstat', ['-ano']);
  const ports = new Set();
  for (const raw of out.split(/\r?\n/)) {
    if (!/LISTENING/i.test(raw)) continue;
    for (const port of [3000, 3001, 3010, 3011, 3100]) {
      if (new RegExp(`[:.]${port}\\s`).test(raw)) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

function nodeModulesState() {
  const dir = path.join(PACKAGE_ROOT, 'node_modules');
  if (!fs.existsSync(dir)) return { kind: 'missing', detail: '不存在' };
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink()) {
      let target = '';
      try { target = fs.readlinkSync(dir); } catch {}
      return { kind: 'link', detail: target || 'junction' };
    }
  } catch {}
  return { kind: 'real', detail: '真实目录' };
}

function detectProfile() {
  const explicit = process.env.DSH_PROFILE || valueOf('--profile', '');
  if (explicit) return explicit;

  const script = path.join(PACKAGE_ROOT, 'scripts', 'detect-profile.mjs');
  if (fs.existsSync(script)) {
    const out = probe(process.execPath, [script]);
    const line = out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).pop() || '';
    if (line && !/\s/.test(line)) return line;
  }

  const profiles = listProfiles();
  if (profiles.includes('desktop')) return 'desktop';
  if (profiles.length === 1) return profiles[0];
  return profiles[0] || '';
}

/**
 * DSH 自带的 pnpm（机器上没有 npm.cmd 时靠它装依赖）。
 * 顺序：解析出的 DSH 安装根 → DSH_HOME 旧运行时缓存 → 再按安装根拼一次。
 * 返回第一个真实存在的；一个都不在时返回首选路径（调用方打印出来当提示）。
 */
function bundledPnpm() {
  const candidates = [
    DSH.pnpmCjs,
    path.join(DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs'),
    DSH.installRoot ? path.join(DSH.installRoot, DSH_LAYOUT.pnpm) : '',
  ].filter(Boolean);
  return candidates.find((file) => fs.existsSync(file)) || candidates[0] || '';
}

async function main() {
  say('==============================================');
  say('  GENZAI 安装器（dsh-genzai-sim-agi）');
  say('==============================================');
  say(`  项目目录：${PACKAGE_ROOT}`);
  say(`  DSH 数据：${DSH_HOME}`);
  if (DSH.installRoot) {
    say(`  DSH 安装根：${DSH.installRoot}${DSH.version ? `（DSH ${DSH.version}）` : ''}`);
  } else if (DSH_DIR_ARG) {
    warn(`--dsh-dir 指定的目录下没找到 DSH 运行时：${DSH_DIR_ARG}`);
    say(`        该目录下应该有 ${DSH_LAYOUT.node} 或 ${DSH_LAYOUT.cli}`);
  } else {
    warn('没发现 DSH 安装目录：自定义/绿色版请加 --dsh-dir <DSH 安装根>，或设 DSH_DIR=<安装根>');
  }

  step(1, '检查环境');
  if (!nodeOk()) {
    warn(`Node v${process.versions.node} 太老，需要 v22.13 或更高`);
    say('        去 https://nodejs.org/ 装 LTS，重开这个窗口再运行。');
    process.exit(1);
  }
  ok(`Node v${process.versions.node}`);

  // DSH 版本：0.3.0-rc.4 才验证过；更低的能装，但电脑操作（CUA）等 0.3+ 能力不可用。
  // --check 也打印这条，但**不**因此退出 1（版本低不是安装错误，是兼容性提示）。
  if (DSH.version && isVersionBelow(DSH.version, MIN_VERIFIED_DSH_VERSION)) {
    warn(`DSH ${DSH.version} 低于已验证的 ${MIN_VERIFIED_DSH_VERSION}`);
    say('        安装可以继续，但电脑操作等 0.3+ 能力不可用；升级 DSH 后重开窗口再装可去掉此提示。');
  } else if (DSH.version) {
    ok(`DSH ${DSH.version}`);
  }

  if (!packageOk()) {
    warn('这个目录不像完整的 GENZAI 项目（缺 package.json 或 src/bridge.js）');
    say('        请把整个项目目录放在 dist 的上一级，或用 --package 指定项目根目录。');
    process.exit(1);
  }
  ok('项目目录完整（package.json + src/bridge.js）');
  const installInfo = describeInstall(PACKAGE_ROOT);
  if (installInfo.kind === 'git') {
    warn('这是 git 开发工作区：不写发行版安装记录，不适用自动更新（请用 git 更新）。');
  } else if (installInfo.kind === 'distribution') {
    ok(`已有发行版安装记录（${installInfo.evidence}，v${installInfo.recordedVersion || installInfo.version}，installId ${installInfo.installId ? installInfo.installId.slice(0, 8) + '…' : '旧记录'}）`);
  } else {
    warn('未检测到安装记录：安装成功后会写入发行版安装记录（仅程序目录，不进 data/）。');
  }

  const profiles = listProfiles();
  if (profiles.length) ok(`找到 DSH：${DSH_HOME}（profile：${profiles.join('、')}）`);
  else {
    warn(`没找到 DSH profile 目录：${path.join(DSH_HOME, 'profiles')}`);
    say('        先安装并打开一次 DeepSeek Harness，再运行本安装器。');
  }

  const ports = listeningPorts();
  if (ports.includes(3000) || ports.includes(3001)) ok(`SnowLuma 端口在监听：${ports.filter((p) => p < 3100).join('、')}`);
  else warn('没检测到 SnowLuma（3000/3001）。没装也能继续，只是 QQ 连不上。');

  const legacyRuntime = checkLegacyRuntime({
    dshHome: DSH_HOME,
    bridgePortBusy: ports.includes(3100),
    snowLumaBusy: ports.includes(3000) || ports.includes(3001),
  });
  if (legacyRuntime.hints.length) {
    warn('检测到旧版 surfcore / 当前版本同机运行迹象：');
    for (const line of formatLegacyRuntime(legacyRuntime).split('\n')) say(`        ${line}`);
  } else {
    ok('同机运行检查：没有旧版插件/旧数据目录占用');
  }

  const nm = nodeModulesState();
  if (nm.kind === 'link') {
    warn(`node_modules 是指向别处的链接：${nm.detail}`);
    say('        正式安装请先把它换成真实目录（删掉链接后重新 npm install），否则依赖会写进旧仓库。');
  } else if (nm.kind === 'real') {
    ok('node_modules 是真实目录');
  } else {
    warn('node_modules 不存在；下一步会安装依赖。');
  }

  if (CHECK_ONLY) {
    say('\n仅检查模式，未修改任何文件。');
    return;
  }

  step(2, '安装依赖');
  if (SKIP_DEPS) {
    say('  已指定 --skip-deps：跳过依赖安装（兼容旧用法；请确认依赖已就绪）。');
  } else if (nm.kind === 'link') {
    warn('检测到链接型 node_modules：为避免写进旧仓库，先不执行 npm install。');
    say('        处理方式：把 node_modules 删掉（或改名），确认它是真实目录后重跑本安装器。');
    say('        如果只是临时运行，可加 --skip-deps 跳过这一步。');
    if (!has('--skip-deps')) process.exit(1);
  } else {
    const npmVersion = probe('npm.cmd', ['-v']);
    const pnpm = bundledPnpm();
    let installed = false;
    if (/^\d+\.\d+\.\d+/.test(npmVersion)) {
      ok(`使用 npm ${npmVersion}`);
      installed = run('npm.cmd', ['install', '--no-audit', '--no-fund'], { shell: true });
    } else if (fs.existsSync(pnpm)) {
      ok(`没找到 npm，改用 DSH 自带的 pnpm：${pnpm}`);
      installed = run(process.execPath, [pnpm, 'install']);
    } else {
      warn('没有 npm，也没找到 DSH 自带的 pnpm');
      say(`        DSH 自带 pnpm 应在：${DSH.installRoot ? path.join(DSH.installRoot, DSH_LAYOUT.pnpm) : `<DSH 安装根>\\${DSH_LAYOUT.pnpm}`}`);
      say('        DSH 装在自定义目录时：set DSH_DIR=<DSH 安装根> 后重跑，或加 --dsh-dir <DSH 安装根>；');
      say('        也可以自己 npm install 后加 --skip-deps 跳过这一步。');
    }
    if (!installed) {
      warn('依赖安装失败。常见原因：网络、npm 源、node_modules 被占用。');
      say('        可试：npm config set registry https://registry.npmmirror.com');
      process.exit(1);
    }
    ok('依赖安装完成');
  }

  step(3, '注册到 DSH');
  const profile = detectProfile();
  if (!profile) {
    warn('无法判断 DSH profile；请加 --profile <名字> 重跑。');
    process.exit(1);
  }
  const setup = path.join(PACKAGE_ROOT, 'scripts', 'setup-dsh.mjs');
  if (!fs.existsSync(setup)) {
    warn(`缺少 ${setup}`);
    process.exit(1);
  }
  // dsh.cmd 不在 PATH 是常态（DSH 只带 GUI）。把解析出的 CLI 目录显式传给 setup-dsh，
  // 它优先用绝对路径 `"<abs>\dsh.cmd" plugin --profile … install`，不再依赖 PATH。
  const setupEnv = { ...process.env };
  if (DSH.dshCmd) {
    const cliDir = path.dirname(DSH.dshCmd);
    setupEnv.DSH_CLI_DIR = cliDir;
    setupEnv.PATH = [cliDir, setupEnv.PATH || setupEnv.Path || ''].filter(Boolean).join(path.delimiter);
    say(`  （注册用 DSH CLI：${DSH.dshCmd}）`);
  }
  if (DSH.installRoot) setupEnv.DSH_DIR = setupEnv.DSH_DIR || DSH.installRoot;
  if (!run(process.execPath, [setup, profile], { env: setupEnv })) {
    warn(`注册失败。可手动重跑：node scripts\\setup-dsh.mjs ${profile}`);
    say(`        DSH 装在自定义目录时先设 DSH_DIR（或加 --dsh-dir）；dsh CLI 一般在 ${DSH_LAYOUT.cli}`);
    process.exit(1);
  }
  ok(`已注册到 profile：${profile}`);

  step(4, '创建数据目录 data\\');
  const dataDir = path.join(PACKAGE_ROOT, 'data');
  const marker = path.join(dataDir, '.genzai-home.json');
  const legacy = path.join(DSH_HOME, 'surfcore');
  let legacyIsJunction = false;
  try { legacyIsJunction = fs.lstatSync(legacy).isSymbolicLink(); } catch {}
  if (fs.existsSync(legacy) && !legacyIsJunction && !fs.existsSync(marker)) {
    warn(`检测到旧数据目录：${legacy}`);
    say('        先把旧数据搬过来再继续（会先复制校验、旧目录改名保留）：');
    say('          1) 停掉桥接（停止QQ机器人*.bat）');
    say('          2) node scripts\\migrate-data-home.mjs --apply');
    say('          3) 重跑本安装器');
    process.exit(1);
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const example = path.join(PACKAGE_ROOT, 'config.example.json');
  const bridgeCfg = path.join(dataDir, 'bridge.json');
  const pluginCfg = path.join(dataDir, 'config.json');
  const readme = path.join(dataDir, 'README.txt');
  const created = [];
  if (!fs.existsSync(bridgeCfg) && fs.existsSync(example)) {
    fs.copyFileSync(example, bridgeCfg);
    created.push('bridge.json（桥接配置模板，白名单为空）');
  }
  if (!fs.existsSync(pluginCfg)) {
    fs.writeFileSync(pluginCfg, '{}\n', 'utf8');
    created.push('config.json（插件配置，首次启动会补默认值）');
  }
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(readme, [
      '这是 GENZAI 的个人数据目录。',
      '',
      '角色、记忆、会话、日志、备份都在这里；删掉它等于清空个人数据。',
      '备份 = 复制整个 data 文件夹；换电脑 = 拷程序目录 + 这个文件夹。',
      '不要把它提交进 git，也不要把它打进发布包。',
      '',
    ].join('\r\n'), 'utf8');
    created.push('README.txt');
  }
  if (!fs.existsSync(marker)) {
    fs.writeFileSync(marker, `${JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      dshHome: DSH_HOME,
      fresh: true,
    }, null, 2)}\n`, 'utf8');
    created.push('.genzai-home.json（布局标记）');
  }
  ok(created.length ? `已创建：${created.join('、')}` : 'data\\ 已存在，未覆盖任何文件');
  say(`        数据位置：${dataDir}`);

  step(5, '完成');
  if (installInfo.kind !== 'git') {
    try {
      const record = writeInstallRecord(PACKAGE_ROOT, {
        version: String(readJson(path.join(PACKAGE_ROOT, 'package.json'))?.version ?? ''),
        source: 'release-installer',
      });
      ok(`已写入发行版安装记录（v${record.version}，installId ${record.installId.slice(0, 8)}…）；后续自更新只认带记录的安装目录`);
    } catch (error) {
      warn(`写发行版安装记录失败：${String(error?.message ?? error).slice(0, 160)}`);
      say('        安装已基本完成，但自动更新不会把该目录视为合法发行版；修正目录权限后可重跑安装器。');
      process.exit(1);
    }
  } else {
    warn('开发工作区：未写发行版安装记录（.git 优先，自动更新永不覆盖开发工作区）。');
  }
  say('');
  say('  下一步（必须做）：');
  say('    1) 完全退出 DSH，再打开它（让插件加载）。');
  say('    2) 打开 DSH 主界面，点左侧栏的 GENZAI 图标。');
  say('    3) 在「开关」页启动 QQ；在「QQ」页填管理员 QQ、白名单群。');
  say('    4) 若提示缺 SnowLuma，先自己安装并扫码登录，再回「诊断」页体检。');
  say('');
  say('  出问题：运行 check.bat（或 node doctor.mjs），把生成的 诊断报告.txt 发回。');
  say('');
}

main().catch((error) => {
  warn(String(error?.stack ?? error));
  process.exit(1);
});
