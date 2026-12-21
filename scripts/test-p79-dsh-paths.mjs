// @domain release
// P79-S11：DSH 装在自定义/绿色目录时的路径解析回归（2026-12-21 用户反馈）。
//
// 用户现场（已核实同类布局）：DSH 在 <盘符>:\Deepseek 这类自定义目录，Node 在
// <root>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe，
// pnpm 在同级 pnpm\bin\pnpm.cjs，dsh.cmd 在 <root>\resources\runtime\cli\bin\dsh.cmd，
// 三者都不在 PATH；DSH_INSTALL_DIR 还可能指向包目录
// （<root>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh）而不是安装根。
//
// 这里钉住：
//   1) 从包目录向上遍历能回到安装根（node/pnpm/dsh/版本全对）；
//   2) DSH_DIR（绿色版显式出口）优先于 DSH_INSTALL_DIR；
//   3) 注册表 fixture（可注入，测试不碰真实注册表）→ InstallLocation / DisplayIcon 都能定位；
//   4) --dsh-dir 显式根覆盖自动发现；
//   5) 版本 0.2.1-rc.5 < 0.3.0-rc.4 判定（低版本只警告，不拦安装）；
//   6) src/node-path.js 的 findNodeExe 也认 DSH_INSTALL_DIR/祖先；
//   7) PowerShell 解析器 scripts/lib/dsh-paths.ps1 与 JS 结果一致（install.ps1 / resolve-node.cmd 用它）；
//   8) install.ps1 必须带 UTF-8 BOM（PS 5.1 否则按 ANSI 读中文 → 语法错），.ps1 解析器同理；
//   9) 四个入口确实接上了这套解析（静态契约，防止以后只改一处）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MIN_VERIFIED_DSH_VERSION,
  ancestorsOf,
  compareVersions,
  isVersionBelow,
  parseRegistryDshRoots,
  resolveDshPaths,
} from './lib/dsh-paths.mjs';
import { findNodeExe } from '../src/node-path.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PS_LIB = path.join(ROOT, 'scripts', 'lib', 'dsh-paths.ps1');
const NODE_REL = ['resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'];
const PNPM_REL = ['resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs'];
const CLI_REL = ['resources', 'runtime', 'cli', 'bin', 'dsh.cmd'];

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-dsh-paths-'));

/** 造一个假的 DSH 安装根：三个已知产物 +（可选）runtime.json。 */
function makeInstallRoot(name, version = '') {
  const root = path.join(sandbox, name);
  for (const rel of [NODE_REL, PNPM_REL, CLI_REL]) {
    const file = path.join(root, ...rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  if (version) {
    const runtimeJson = path.join(root, 'resources', 'runtime', 'primary-runtime', 'runtime.json');
    fs.writeFileSync(runtimeJson, JSON.stringify({ desktopVersion: version }));
  }
  return root;
}

/** DSH_INSTALL_DIR 实测值：包目录，不是安装根。 */
function packageDirOf(root) {
  const dir = path.join(root, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const neverQuery = (args) => {
  throw new Error(`不该查注册表：${args.join(' ')}`);
};

try {
  // ── 1) 包目录 → 向上遍历回安装根 ────────────────────────────────────────────
  {
    const root = makeInstallRoot('Deepseek', '0.3.0-rc.4');
    const pkgDir = packageDirOf(root);
    const resolved = resolveDshPaths({
      env: { DSH_INSTALL_DIR: pkgDir },
      execPath: path.join(sandbox, 'not-a-dsh', 'Harness.exe'),
      regQuery: neverQuery,
    });
    ok(resolved.installRoot === root, 'DSH_INSTALL_DIR 指向包目录时仍解析到安装根', resolved.installRoot);
    ok(resolved.nodeExe === path.join(root, ...NODE_REL), '解析出安装根下的 node.exe', resolved.nodeExe);
    ok(resolved.pnpmCjs === path.join(root, ...PNPM_REL), '解析出安装根下的 pnpm.cjs（没 npm 时靠它）', resolved.pnpmCjs);
    ok(resolved.dshCmd === path.join(root, ...CLI_REL), '解析出安装根下的 dsh.cmd（不在 PATH 也能注册）', resolved.dshCmd);
    ok(resolved.version === '0.3.0-rc.4', '版本读 runtime.json 的 desktopVersion', resolved.version);
    ok(resolved.sources.root === 'env:DSH_INSTALL_DIR', '来源标注是环境变量', resolved.sources.root);
    ok(ancestorsOf(pkgDir).includes(root), 'ancestorsOf 从包目录能走到安装根');
    ok(ancestorsOf(pkgDir)[0] === path.resolve(pkgDir), 'ancestorsOf 第一个是自己（含自己再向上）');
  }

  // ── 2) DSH_DIR（绿色/解压版）优先 ──────────────────────────────────────────
  {
    const greenRoot = makeInstallRoot('GreenDSH', '0.3.0-rc.4');
    const broken = path.join(sandbox, 'broken-install');
    fs.mkdirSync(broken, { recursive: true });
    const resolved = resolveDshPaths({
      env: { DSH_DIR: greenRoot, DSH_INSTALL_DIR: broken },
      execPath: path.join(sandbox, 'not-a-dsh', 'Harness.exe'),
      regQuery: neverQuery,
    });
    ok(resolved.installRoot === greenRoot, 'DSH_DIR 优先于 DSH_INSTALL_DIR（绿色版显式出口）', resolved.installRoot);
    ok(resolved.sources.root === 'env:DSH_DIR', '来源标注 env:DSH_DIR', resolved.sources.root);
  }

  // ── 3) 注册表 fixture（不碰真实注册表） ────────────────────────────────────
  {
    const regRoot = makeInstallRoot('RegDsh', '0.3.0-rc.4');
    const exePath = path.join(regRoot, 'DeepSeek Harness.exe');
    fs.writeFileSync(exePath, '');
    const regText = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{ABC}',
      '    DisplayName    REG_SZ    DeepSeek Harness',
      `    DisplayIcon    REG_SZ    ${exePath},0`,
      '',
    ].join('\r\n');
    const calls = [];
    const resolved = resolveDshPaths({
      env: {},
      execPath: path.join(sandbox, 'not-a-dsh', 'Harness.exe'),
      regQuery: (args) => { calls.push(args); return args[1] && args[1].startsWith('HKCU') ? regText : ''; },
    });
    ok(resolved.installRoot === regRoot, '注册表 DisplayIcon 能定位自定义安装根', resolved.installRoot);
    ok(resolved.sources.root === 'registry:HKCU', '来源标注 registry:HKCU', resolved.sources.root);
    ok(calls.length > 0 && calls.every((args) => args.includes('/s') && args.includes('/d') && args.includes('DeepSeek Harness')),
      '注册表查询用 reg query … /s /f "DeepSeek Harness" /d');

    const sampleRoot = path.join(sandbox, 'registry-sample');
    const sampleOther = path.join(sandbox, 'registry other');
    ok(parseRegistryDshRoots([
      '    DisplayName    REG_SZ    DeepSeek Harness',
      `    InstallLocation    REG_SZ    ${sampleRoot}`,
      `    DisplayIcon    REG_SZ    "${path.join(sampleOther, 'DeepSeek Harness.exe')}",0`,
    ].join('\r\n')).join('|') === `${sampleRoot}|${sampleOther}`,
    'InstallLocation 直接用；DisplayIcon 去引号和 ,0 后取目录');

    // 绿色版没有卸载项：注册表没命中时不能编一个安装根出来
    const greenMissing = resolveDshPaths({
      env: {},
      execPath: path.join(sandbox, 'not-a-dsh', 'Harness.exe'),
      regQuery: () => '',
    });
    ok(greenMissing.installRoot === '' && greenMissing.nodeExe === '', '注册表也没有时装不猜：installRoot 为空');
  }

  // ── 4) --dsh-dir / -DshDir 显式根覆盖自动发现 ──────────────────────────────
  {
    const envRoot = makeInstallRoot('EnvRoot', '0.3.0-rc.4');
    const explicitRoot = makeInstallRoot('ExplicitRoot', '0.3.0-rc.4');
    const resolved = resolveDshPaths({
      env: { DSH_DIR: envRoot },
      explicitRoot,
      execPath: path.join(sandbox, 'not-a-dsh', 'Harness.exe'),
      regQuery: neverQuery,
    });
    ok(resolved.installRoot === explicitRoot, '--dsh-dir 覆盖自动发现', resolved.installRoot);
    ok(resolved.sources.root === 'option:--dsh-dir', '来源标注 option:--dsh-dir', resolved.sources.root);

    const bogus = resolveDshPaths({
      env: { DSH_DIR: envRoot },
      explicitRoot: path.join(sandbox, 'nope-not-here'),
      execPath: path.join(sandbox, 'not-a-dsh', 'Harness.exe'),
      regQuery: neverQuery,
    });
    ok(bogus.installRoot === '' && bogus.nodeExe === '', '显式根无效时不偷偷回退到别的 DSH 目录');
  }

  // ── 5) 版本判定（用户 0.2.1-rc.5 vs 已验证 0.3.0-rc.4） ────────────────────
  {
    ok(isVersionBelow('0.2.1-rc.5', MIN_VERIFIED_DSH_VERSION) === true, '0.2.1-rc.5 低于 0.3.0-rc.4（要警告）');
    ok(isVersionBelow('0.3.0-rc.3', MIN_VERIFIED_DSH_VERSION) === true, '0.3.0-rc.3 低于 0.3.0-rc.4');
    ok(isVersionBelow('0.3.0-rc.4', MIN_VERIFIED_DSH_VERSION) === false, '0.3.0-rc.4 正好是已验证版本');
    ok(isVersionBelow('0.3.0', MIN_VERIFIED_DSH_VERSION) === false, '0.3.0 正式版高于任何 rc');
    ok(isVersionBelow('', MIN_VERIFIED_DSH_VERSION) === false, '读不到版本时不报警（说不清就不说）');
    ok(compareVersions('0.3.0-rc.10', '0.3.0-rc.4') === 1, '预发布数字段按数值比（rc.10 > rc.4）');
  }

  // ── 6) 版本兜底：<root>\version 只认 0.x（别把 Electron 44.x 当 DSH） ────────
  {
    const electronRoot = makeInstallRoot('ElectronRoot');
    fs.writeFileSync(path.join(electronRoot, 'version'), '44.11.5\n');
    const r1 = resolveDshPaths({ env: { DSH_DIR: electronRoot }, execPath: '', regQuery: neverQuery });
    ok(r1.version === '', 'Electron 版本文件不会被当成 DSH 版本', r1.version);

    const greenRoot = makeInstallRoot('VersionFileRoot');
    fs.writeFileSync(path.join(greenRoot, 'version'), '0.2.1-rc.5\n');
    const r2 = resolveDshPaths({ env: { DSH_DIR: greenRoot }, execPath: '', regQuery: neverQuery });
    ok(r2.version === '0.2.1-rc.5', '没有 runtime.json 时退回 <root>\\version（0.x）', r2.version);
  }

  // ── 7) src/node-path.js 的 findNodeExe 也认自定义安装根 ────────────────────
  {
    const root = makeInstallRoot('NodePathRoot', '0.3.0-rc.4');
    const pkgDir = packageDirOf(root);
    const expected = path.join(root, ...NODE_REL);
    const fromPackageDir = findNodeExe({
      execPath: path.join(sandbox, 'not-a-dsh', 'Harness.exe'),
      env: { DSH_INSTALL_DIR: pkgDir },
      home: path.join(sandbox, 'home-a'),
      dshHome: path.join(sandbox, 'dsh-a'),
      programFiles: path.join(sandbox, 'no-program-files', 'node.exe'),
    });
    ok(fromPackageDir === expected, 'findNodeExe 认 DSH_INSTALL_DIR（含祖先遍历）', fromPackageDir);
    const fromDshDir = findNodeExe({
      execPath: path.join(sandbox, 'not-a-dsh', 'Harness.exe'),
      env: { DSH_DIR: root },
      home: path.join(sandbox, 'home-b'),
      dshHome: path.join(sandbox, 'dsh-b'),
      programFiles: path.join(sandbox, 'no-program-files', 'node.exe'),
    });
    ok(fromDshDir === expected, 'findNodeExe 认 DSH_DIR', fromDshDir);
  }

  // ── 8) PowerShell 解析器与 JS 结果一致（install.ps1 / resolve-node.cmd 用它） ──
  {
    const greenRoot = makeInstallRoot('PsRoot', '0.2.1-rc.5');
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const psEnv = {
      ...process.env,
      DSH_DIR: greenRoot,
      DSH_INSTALL_DIR: '',
      DSH_NODE: '',
      DSH_PATHS_NO_REGISTRY: '1',
      ProgramFiles: path.join(sandbox, 'no-program-files'),
      LOCALAPPDATA: path.join(sandbox, 'no-local-appdata'),
      USERPROFILE: path.join(sandbox, 'home-c'),
      DSH_HOME: path.join(sandbox, 'dsh-c'),
    };
    if (process.platform === 'win32' && fs.existsSync(psExe) && fs.existsSync(PS_LIB)) {
      const runPs = (field) => String(spawnSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_LIB, '-Field', field], {
        encoding: 'utf8', env: psEnv, timeout: 60000,
      }).stdout ?? '').trim();
      ok(runPs('node') === path.join(greenRoot, ...NODE_REL), 'PowerShell -Field node 与 JS 解析一致');
      ok(runPs('dsh') === path.join(greenRoot, ...CLI_REL), 'PowerShell -Field dsh 给出 dsh.cmd 绝对路径');
      ok(runPs('root') === greenRoot, 'PowerShell -Field root 给出安装根');
      const json = JSON.parse(runPs('json') || '{}');
      ok(json.installRoot === greenRoot && json.version === '0.2.1-rc.5', 'PowerShell -Field json 带 root 与版本', JSON.stringify(json));

      const missingEnv = { ...psEnv, DSH_DIR: path.join(sandbox, 'nope-ps') };
      const missing = String(spawnSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_LIB, '-Field', 'node'], {
        encoding: 'utf8', env: missingEnv, timeout: 60000,
      }).stdout ?? '').trim();
      ok(missing === '', 'PowerShell 找不到时输出空行（调用方据此走下一候选）', missing);
    } else {
      ok(true, '非 Windows 或无 PowerShell：跳过 .ps1 一致性检查');
    }
  }

  // ── 9) 编码契约：.ps1 必须带 UTF-8 BOM（PS 5.1 否则按 ANSI 读中文 → 语法错） ──
  {
    for (const rel of ['dist/installer/install.ps1', 'scripts/lib/dsh-paths.ps1']) {
      const buf = fs.readFileSync(path.join(ROOT, ...rel.split('/')));
      ok(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, `${rel} 带 UTF-8 BOM`);
    }
  }

  // ── 10) 接线：四个入口都用这套解析（防止以后只改一处） ────────────────────
  {
    const installMjs = fs.readFileSync(path.join(ROOT, 'dist', 'installer', 'install.mjs'), 'utf8');
    ok(installMjs.includes('resolveDshPaths(') && installMjs.includes('--dsh-dir'), 'install.mjs 用共享解析器并接受 --dsh-dir');
    ok(installMjs.includes("from '../../src/dsh-paths.js'"), 'install.mjs 直接用 src/dsh-paths.js（发布包里 src/ 是硬依赖，不新增对 scripts/lib 的依赖）');
    ok(installMjs.includes('MIN_VERIFIED_DSH_VERSION') && installMjs.includes('isVersionBelow('), 'install.mjs 低版本只警告（0.3+ 能力说明）');
    ok(installMjs.includes('DSH.pnpmCjs') && installMjs.includes('DSH.dshCmd'), 'install.mjs 用解析出的 pnpm 与 dsh CLI');
    const installPs1 = fs.readFileSync(path.join(ROOT, 'dist', 'installer', 'install.ps1'), 'utf8');
    ok(installPs1.includes('-DshDir') && installPs1.includes('dsh-paths.ps1'), 'install.ps1 有 -DshDir 并复用 .ps1 解析器');
    ok(installPs1.includes('$env:DSH_NODE = $nodeExe') && installPs1.includes('$env:PATH = $dshCliDir'), 'install.ps1 把解析结果交给 install.mjs（DSH_NODE + CLI 进 PATH）');
    const resolver = fs.readFileSync(path.join(ROOT, 'scripts', 'resolve-node.cmd'), 'latin1');
    ok(resolver.includes('DSH_DIR') && resolver.includes('walk_up') && resolver.includes('dsh-paths.ps1'),
      'resolve-node.cmd 先看 DSH_DIR、会向上遍历、并复用 .ps1 解析器');
    const setupDsh = fs.readFileSync(path.join(ROOT, 'scripts', 'setup-dsh.mjs'), 'utf8');
    ok(setupDsh.includes('resolveDshCmd') && setupDsh.includes('dsh-paths.mjs') && setupDsh.includes('DSH_CLI_DIR'),
      'setup-dsh.mjs 自己解析 dsh.cmd 并接受 DSH_CLI_DIR');
  }
} finally {
  assert.equal(path.dirname(path.resolve(sandbox)), path.resolve(os.tmpdir()));
  fs.rmSync(sandbox, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ DSH 自定义安装目录路径解析回归通过');
