/**
 * src/dsh-paths.js —— DSH 安装根 / 自带 node / pnpm / dsh CLI 的统一解析。
 *
 * 为什么要有这个模块（2026-12-21 真实用户反馈）：DSH 装自定义目录（例如
 * `<盘符>:\Deepseek`）时，Node 在 `<root>\resources\runtime\primary-runtime\
 * dependencies\node\bin\node.exe`、pnpm 在同级的 `pnpm\bin\pnpm.cjs`、
 * dsh CLI 在 `<root>\resources\runtime\cli\bin\dsh.cmd` —— 三者都不在 PATH，
 * 一键安装的旧候选表（DSH_NODE / `~/.dsh` 运行时缓存 / Program Files / PATH）
 * 一条都命中不了，安装停在第一步。
 *
 * 解析顺序（第一个命中即停）：
 *   1. 显式参数 `--dsh-dir` / `-DshDir`（覆盖自动发现，最高优先级）；
 *   2. 环境变量 `DSH_DIR`（绿色/解压版 DSH 的显式出口）→ `DSH_INSTALL_DIR`
 *      → `DSH_DESKTOP_DIR` → `DSH_ROOT` → `DSH_APP_PATH`；
 *   3. `process.execPath` 所在目录（安装器是 DSH 自带 node 跑的时候就在树里）；
 *   4. 注册表卸载项 `DisplayName = DeepSeek Harness` 的 `InstallLocation` /
 *      `DisplayIcon`（绿色版没有这一项，所以放在环境变量之后）；
 *   5. 常见安装目录 `%ProgramFiles%\DeepSeek Harness`、
 *      `%LOCALAPPDATA%\Programs\DeepSeek Harness`。
 *
 * 每个候选**向上遍历所有祖先**：`DSH_INSTALL_DIR` 可能指向包目录
 * `<root>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh`（实测本机就是这样），
 * 直接从它里面找 `resources\runtime` 永远找不到，必须往上走。
 *
 * 依赖方向：scripts/ 可以 import src/（仓库现状，250+ 处），src/ 不 import scripts/，
 * 所以唯一实现放这里，`scripts/lib/dsh-paths.mjs` 只做再导出。
 *
 * 纯 Node（fs/path/child_process），无第三方依赖；所有磁盘/注册表访问都能注入，
 * 单测不碰真实环境。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** GENZAI 2.0.x 只在 0.3.0-rc.4 上验证过；更低版本可以装，但 0.3+ 能力不可用。 */
export const MIN_VERIFIED_DSH_VERSION = '0.3.0-rc.4';

/** DSH Desktop 安装树里四个已知位置（相对安装根）。 */
const NODE_REL = Object.freeze(['resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe']);
const PNPM_REL = Object.freeze(['resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs']);
const CLI_REL = Object.freeze(['resources', 'runtime', 'cli', 'bin', 'dsh.cmd']);
const RUNTIME_JSON_REL = Object.freeze(['resources', 'runtime', 'primary-runtime', 'runtime.json']);

/** 给人看的布局说明（错误提示里引用，避免三处各写一套字符串）。 */
export const DSH_LAYOUT = Object.freeze({
  node: NODE_REL.join('\\'),
  pnpm: PNPM_REL.join('\\'),
  cli: CLI_REL.join('\\'),
  runtimeJson: RUNTIME_JSON_REL.join('\\'),
});

/** 环境变量候选，按优先级排列（DSH_DIR 是绿色版的显式出口）。 */
const ENV_ROOTS = Object.freeze([
  ['DSH_DIR', 'env:DSH_DIR'],
  ['DSH_INSTALL_DIR', 'env:DSH_INSTALL_DIR'],
  ['DSH_DESKTOP_DIR', 'env:DSH_DESKTOP_DIR'],
  ['DSH_ROOT', 'env:DSH_ROOT'],
  ['DSH_APP_PATH', 'env:DSH_APP_PATH'],
]);

/** 注册表卸载项的搜索位置（HKCU/HKLM + 32 位视图）。 */
const REGISTRY_UNINSTALL_KEYS = Object.freeze([
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
]);

/** 向上遍历最多走这么多层：足够从 `<root>\resources\app.asar\dsh\node_modules\...` 回到根。 */
const MAX_ANCESTOR_DEPTH = 24;

export function defaultExistsFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function samePath(a, b) {
  const left = path.resolve(String(a ?? ''));
  const right = path.resolve(String(b ?? ''));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * 从 startDir 开始的自己 + 所有祖先（绝对路径，去重）。盘符根之后停止。
 * 传进来的路径不必存在：`path.resolve` 只做字面归一化。
 */
export function ancestorsOf(startDir, { maxDepth = MAX_ANCESTOR_DEPTH } = {}) {
  const raw = String(startDir ?? '').trim();
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  let current = path.resolve(raw);
  for (let depth = 0; depth < Math.max(1, maxDepth); depth += 1) {
    const key = process.platform === 'win32' ? current.toLowerCase() : current;
    if (seen.has(key)) break;
    seen.add(key);
    out.push(current);
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return out;
}

/** 某个目录作为安装根时的三个已知产物路径（不判断存在性）。 */
export function layoutUnder(root) {
  const base = String(root ?? '');
  if (!base) return { nodeExe: '', pnpmCjs: '', dshCmd: '', runtimeJson: '' };
  return {
    nodeExe: path.join(base, ...NODE_REL),
    pnpmCjs: path.join(base, ...PNPM_REL),
    dshCmd: path.join(base, ...CLI_REL),
    runtimeJson: path.join(base, ...RUNTIME_JSON_REL),
  };
}

/** 从 startDir 向上找第一个「像 DSH 安装根」的祖先；找不到返回 ''。 */
export function findInstallRoot(startDir, { existsFile = defaultExistsFile } = {}) {
  for (const ancestor of ancestorsOf(startDir)) {
    const layout = layoutUnder(ancestor);
    if (existsFile(layout.nodeExe) || existsFile(layout.pnpmCjs) || existsFile(layout.dshCmd)) return ancestor;
  }
  return '';
}

/** 只找 node.exe 的向上遍历（给 src/node-path.js 用，行为与 findInstallRoot 一致）。 */
export function walkUpForNode(startDir, { existsFile = defaultExistsFile } = {}) {
  for (const ancestor of ancestorsOf(startDir)) {
    const candidate = path.join(ancestor, ...NODE_REL);
    if (existsFile(candidate)) return candidate;
  }
  return '';
}

/** 常见安装目录（Program Files / LOCALAPPDATA Programs）。 */
export function commonDshDirs(env = {}) {
  const out = [];
  const programFiles = env.ProgramFiles || env.PROGRAMFILES;
  if (programFiles) out.push(path.join(programFiles, 'DeepSeek Harness'));
  const programFilesX86 = env['ProgramFiles(x86)'];
  if (programFilesX86) out.push(path.join(programFilesX86, 'DeepSeek Harness'));
  if (env.LOCALAPPDATA) out.push(path.join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'));
  return out;
}

/** DSH 数据目录（只用于旧运行时缓存布局，不是安装根的候选）。 */
export function resolveDshHome(env = {}) {
  const explicit = String(env.DSH_HOME ?? '').trim();
  if (explicit) return explicit;
  const userProfile = String(env.USERPROFILE ?? '').trim();
  if (userProfile) return path.join(userProfile, '.dsh');
  const home = String(env.HOME ?? '').trim();
  if (home) return path.join(home, '.dsh');
  return '';
}

/** 默认注册表读取：spawnSync reg.exe，失败一律返回空串（不抛）。 */
export function defaultRegQuery(queryArgs) {
  try {
    const result = spawnSync('reg.exe', queryArgs, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    return `${result.stdout ?? ''}`;
  } catch {
    return '';
  }
}

/**
 * 从 `reg query ... /s /f "DeepSeek Harness" /d` 的输出里抽目录。
 * 实测格式（本机）：
 *   HKEY_CURRENT_USER\...\Uninstall\{GUID}
 *       DisplayName    REG_SZ    DeepSeek Harness
 *       DisplayIcon    REG_SZ    <安装根>\DeepSeek Harness.exe,0
 * 没有 `InstallLocation` 的机器只靠 DisplayIcon 也能定位。
 */
export function parseRegistryDshRoots(text) {
  const dirs = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s+(InstallLocation|DisplayIcon)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(line);
    if (!match) continue;
    let value = match[2].replace(/,\s*-?\d+\s*$/, '').trim().replace(/^"(.*)"$/, '$1').trim();
    if (!value) continue;
    if (/displayicon/i.test(match[1]) && /\.(exe|ico|dll|png)$/i.test(value)) value = path.dirname(value);
    if (value) dirs.push(value);
  }
  return dirs;
}

/** 查注册表里的 DSH 卸载项，返回候选安装根（带来源标签）。 */
export function searchRegistryDshRoots({ regQuery = defaultRegQuery, platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  const out = [];
  for (const key of REGISTRY_UNINSTALL_KEYS) {
    let text = '';
    try {
      text = String(regQuery(['query', key, '/s', '/f', 'DeepSeek Harness', '/d']) ?? '');
    } catch {
      text = '';
    }
    const source = key.startsWith('HKCU') ? 'registry:HKCU' : 'registry:HKLM';
    for (const dir of parseRegistryDshRoots(text)) out.push({ dir, source });
  }
  return out;
}

/**
 * 读 DSH 版本：优先 `runtime.json` 的 `desktopVersion`。
 * 兜底 `<root>\version` 只在它看起来像 DSH 版本（0.x.y）时才认 ——
 * 实测 DSH 安装根的 `version` 文件写的是 Electron 应用版本（44.x），
 * 认错会给出「DSH 44.11.5 低于 0.3.0-rc.4」这种假警告。
 */
export function readDshVersion(root, { existsFile = defaultExistsFile } = {}) {
  const base = String(root ?? '').trim();
  if (!base) return '';
  const runtimeJson = path.join(base, ...RUNTIME_JSON_REL);
  if (existsFile(runtimeJson)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(runtimeJson, 'utf8'));
      const version = String(parsed?.desktopVersion ?? '').trim();
      if (version) return version;
    } catch { /* 读不到就继续找 */ }
  }
  const versionFile = path.join(base, 'version');
  if (existsFile(versionFile)) {
    try {
      const version = fs.readFileSync(versionFile, 'utf8').trim().split(/\s+/)[0];
      if (/^0\.\d+\.\d+(?:[-+].+)?$/.test(version)) return version;
    } catch { /* 忽略 */ }
  }
  return '';
}

/** 解析 `x.y.z[-pre]`；解析不了返回 null（调用方据此「不判断」，不误报）。 */
export function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(text ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function comparePrerelease(left, right) {
  // semver：没有预发布段 > 有预发布段（0.3.0 > 0.3.0-rc.4）。
  if (!left.length && !right.length) return 0;
  if (!left.length) return 1;
  if (!right.length) return -1;
  const size = Math.max(left.length, right.length);
  for (let i = 0; i < size; i += 1) {
    const a = left[i];
    const b = right[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      if (Number(a) !== Number(b)) return Number(a) < Number(b) ? -1 : 1;
      continue;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1; // 数字段 < 字母段
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

/** 版本比较；任一侧解析不了返回 0（「说不清就不报警」）。 */
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function isVersionBelow(version, minimum) {
  return compareVersions(version, minimum) < 0;
}

/**
 * 解析 DSH 安装根与三个自带产物。
 *
 * @param {object} [options]
 * @param {object} [options.env]          环境变量（默认 process.env）
 * @param {string} [options.execPath]     当前可执行文件（默认 process.execPath）
 * @param {string} [options.explicitRoot] 显式安装根（--dsh-dir / -DshDir），覆盖自动发现
 * @param {Function} [options.regQuery]   `(args: string[]) => string`，单测注入 fixture
 * @param {string} [options.platform]     process.platform 覆盖（单测）
 * @param {Function} [options.existsFile] 存在性判断（单测注入）
 * @returns {{installRoot:string, nodeExe:string, pnpmCjs:string, dshCmd:string, version:string,
 *   sources:{root:string,node:string,pnpm:string,dsh:string,version:string}}}
 */
export function resolveDshPaths({
  env = process.env,
  execPath = process.execPath,
  explicitRoot = '',
  regQuery = defaultRegQuery,
  platform = process.platform,
  existsFile = defaultExistsFile,
} = {}) {
  const sources = { root: '', node: '', pnpm: '', dsh: '', version: '' };
  const explicit = String(explicitRoot ?? '').trim();
  const candidates = [];
  const pushCandidate = (value, source) => {
    const raw = String(value ?? '').trim();
    if (!raw) return;
    const absolute = path.resolve(raw);
    if (candidates.some((entry) => samePath(entry.dir, absolute))) return;
    candidates.push({ dir: absolute, source });
  };

  // 1) 显式参数；2) 环境变量；3) execPath 所在目录；4) 常见安装目录
  pushCandidate(explicit, 'option:--dsh-dir');
  if (!explicit) {
    for (const [name, source] of ENV_ROOTS) pushCandidate(env[name], source);
    if (execPath) pushCandidate(path.dirname(String(execPath)), 'execPath');
    for (const dir of commonDshDirs(env)) pushCandidate(dir, 'common-dir');
  }

  let installRoot = '';
  for (const candidate of candidates) {
    const found = findInstallRoot(candidate.dir, { existsFile });
    if (found) {
      installRoot = found;
      sources.root = candidate.source;
      break;
    }
  }

  // 5) 注册表（显式参数时不查：给了就只认那一处）
  if (!installRoot && !explicit) {
    for (const entry of searchRegistryDshRoots({ regQuery, platform })) {
      const found = findInstallRoot(entry.dir, { existsFile });
      if (found) {
        installRoot = found;
        sources.root = entry.source;
        break;
      }
    }
  }

  const dshHome = resolveDshHome(env);
  const layout = layoutUnder(installRoot);

  let nodeExe = '';
  const envNode = String(env.DSH_NODE ?? '').trim();
  if (envNode && existsFile(envNode)) {
    nodeExe = envNode;
    sources.node = 'env:DSH_NODE';
  }
  if (!nodeExe && installRoot && existsFile(layout.nodeExe)) {
    nodeExe = layout.nodeExe;
    sources.node = sources.root || 'install-root';
  }
  if (!nodeExe && dshHome) {
    const cached = path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
    if (existsFile(cached)) {
      nodeExe = cached;
      sources.node = 'dsh-home-runtime-cache';
    }
  }

  let pnpmCjs = '';
  if (installRoot && existsFile(layout.pnpmCjs)) {
    pnpmCjs = layout.pnpmCjs;
    sources.pnpm = sources.root || 'install-root';
  }
  if (!pnpmCjs && dshHome) {
    const cached = path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs');
    if (existsFile(cached)) {
      pnpmCjs = cached;
      sources.pnpm = 'dsh-home-runtime-cache';
    }
  }

  let dshCmd = '';
  if (installRoot && existsFile(layout.dshCmd)) {
    dshCmd = layout.dshCmd;
    sources.dsh = sources.root || 'install-root';
  }

  let version = '';
  if (installRoot) {
    version = readDshVersion(installRoot, { existsFile });
    if (version) sources.version = 'runtime.json';
  }

  return { installRoot, nodeExe, pnpmCjs, dshCmd, version, sources };
}