#!/usr/bin/env node
// setup-dsh.mjs — 在目标设备上安装 qq-bridge 的 DSH 端配置
//
// 功能：
//   1. 安装四个 agent preset：qq-chat-v2、genzai-main、genzai-bili、genzai-work
//      （DSH 0.1.7 机制：作为 surfcore bundle 的 patch 层插入
//        @deepseek-ai/dsh-agent-preset 行；~/.dsh/.agent-presets/ 目录已不再被读取）
//   2. P24 起不再在 profile 全局挂载 MCP server；老的
//      qq-bridge MCP 区块会在 setup 时移除（MCP 改由 GENZAI preset 按 agent 挂载）。
//   3. 在 profile package.json 中只注册一个 bundle：surfcore
//      （surfcore = QQ 设置 + B站养鱼 + 四个 GENZAI/QQ chat preset，全部在一个 bundle 里）
//
// 用法：
//   node scripts/setup-dsh.mjs [profile]
//
// 默认 profile 为 web；可用环境变量 DSH_HOME 指定 DSH 根目录。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import yaml from 'js-yaml';
import { PRESETS, buildPatches, patchFileFor } from './build-agent-preset-patches.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
// 没传 profile 就自动判断（环境变量 → 正在运行的 DSH 进程 → 最近使用 → 兜底 web）。
// 用动态 import + 兜底：这个脚本偶尔会被单独复制到别处跑（审计台就在这么测），
// 没有 detect-profile.mjs 时不能直接崩。
let PROFILE = process.argv[2] || '';
if (!PROFILE) {
  try {
    const { detectProfile } = await import('./detect-profile.mjs');
    PROFILE = await detectProfile();
  } catch {
    PROFILE = String(process.env.DSH_PROFILE ?? '').trim() || 'web';
  }
}

// A profile is a directory name, never a path (same boundary as DSH itself).
if (PROFILE === '.' || PROFILE === '..' || PROFILE === 'node_modules'
    || /[\\/\x00-\x1f<>:"|?*]/.test(PROFILE) || /[. ]$/.test(PROFILE)) {
  fatal(`invalid profile name: ${JSON.stringify(PROFILE)}`);
}

function log(msg) {
  console.log(`[setup-dsh] ${msg}`);
}

function fatal(msg) {
  console.error(`[setup-dsh] ERROR: ${msg}`);
  process.exit(1);
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

/**
 * 备份一个即将被覆盖的文件。
 *
 * 为什么不用 `flag: 'wx'`（写一次就永不更新）：那样第一次安装会留下一个备份，
 * 之后每次 setup 都静默跳过 —— 用户后来手工改过的内容再被覆盖时，桌上那份备份
 * 早已过期，等于「有备份但救不回来」。改为每次覆盖前打时间戳快照，只保留最近 N 份。
 */
function backupBeforeOverwrite(file, keep = 5) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${file}.bak-${stamp}`;
  try {
    fs.copyFileSync(file, dest);
  } catch (error) {
    log(`⚠️ 备份失败（${file}）：${error?.message ?? error}；继续但请自行确认原内容`);
    return null;
  }
  try {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file)}.bak-`;
    const snaps = fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).sort();
    // 时间戳升序 ⇒ 前面的是最旧的，只保留最后 keep 份
    for (const f of snaps.slice(0, Math.max(0, snaps.length - keep))) {
      fs.rmSync(path.join(dir, f), { force: true });
    }
  } catch {}
  return dest;
}

/**
 * 原子替换一个文本文件；避免 DSH 同时读到半截 package.json/patch。
 * 调用方负责决定失败后怎么回滚。
 */
function writeTextAtomic(file, text) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, text, 'utf8');
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** 读 profile 的 bundles/dependencies 摘要，用于安装后核对有没有被 DSH 裁剪。 */
function readProfileState(file) {
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      bundles: Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles.map(String) : [],
      dependencies: Object.keys(pkg?.dependencies ?? {}),
    };
  } catch {
    return null;
  }
}

/**
 * 最小风险回滚：只恢复 setup 自己动过的 profile 文件，不碰用户 node_modules。
 * `backup` 为 null 表示原来是「不存在」，回滚时删掉 setup 新建的文件。
 */
function restoreProfileFile(file, backup, existed = true) {
  try {
    if (backup) fs.copyFileSync(backup, file);
    else if (!existed) fs.rmSync(file, { force: true });
  } catch (error) {
    log(`⚠️ 回滚失败（${file}）：${error?.message ?? error}`);
  }
}

// ── agent preset：DSH 0.1.7 机制 ─────────────────────────────────────────────
//
// 0.1.5：preset 是 ~/.dsh/.agent-presets/<preset>/ 下的目录，DSH 启动时扫目录装载。
// 0.1.7：注册表既不扫目录也不接受 preset 路径；preset 是一条普通 loader 行
//        （@deepseek-ai/dsh-agent-preset，config.plugins 内联子行列表），
//        由 bundle 的 patch 文件插入。因此这里做两件事：
//          ① 把 surfcore bundle 注册进 profile（link: 依赖 + bundles + junction）；
//          ② 从仓库权威源（dsh/agent-presets/<preset>/）重新生成 patch 文件。
//        旧目录不再写入、也不删除（见 reportLegacyPresetDir）。
const BUNDLE_NAMES = ['dsh-genzai-sim-agi'];
const STALE_BUNDLES = ['qq-agent-presets'];

/** 从仓库源重新生成 bundle 里的 patch 文件（人格正文/工具面改了就必须重跑）。 */
function regeneratePresetPatches() {
  const results = buildPatches({ log: () => {} });
  for (const { file, changed } of results) {
    log(`preset patch ${changed ? '已生成' : '已是最新'}: ${path.relative(REPO_ROOT, file)}`);
  }
  for (const name of PRESETS) {
    const file = patchFileFor(name);
    if (!fs.existsSync(file)) fatal(`preset patch 未生成：${file}`);
  }
}

/**
 * 旧机制的安装目录：0.1.7 起 DSH 完全不再读它。
 *
 * 这里**只报告、不删除**——里面可能是用户手改过的人设（仓库源文件救不回来）。
 * 顺带对比仓库源：一致说明没丢东西，不一致说明用户改的那份已不再生效，需要人工合并。
 */
function reportLegacyPresetDir() {
  const legacy = path.join(DSH_HOME, '.agent-presets');
  if (!fs.existsSync(legacy)) return;
  log(`注意：${legacy} 是 DSH 0.1.5 的 preset 安装目录，0.1.7 起不再被读取（保留未删，可自行备份后清理）`);
  for (const name of PRESETS) {
    const installed = path.join(legacy, name, 'agent.cordis.yml');
    if (!fs.existsSync(installed)) continue;
    const source = path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
    const same = fs.existsSync(source) && fs.readFileSync(installed, 'utf8') === fs.readFileSync(source, 'utf8');
    log(same
      ? `  · ${name}：旧目录副本与仓库源一致（无内容丢失）`
      : `  ⚠️ ${name}：旧目录副本与仓库源**不一致**——那份手改内容不会再生效，请人工合并到 dsh/agent-presets/${name}/agent.cordis.yml`);
  }
}

const MANAGED_MCP_IDS = ['mcp-genzai', 'mcp-paint', 'mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe'];
const MANAGED_BLOCK_BEGIN = '# === qq-bridge MCP BEGIN ===';
const MANAGED_BLOCK_END = '# === qq-bridge MCP END ===';

/** 去掉托管区块后的文本（用于判断“块外是否还有历史托管条目”）。 */
function stripManagedBlock(text) {
  const begin = text.indexOf(MANAGED_BLOCK_BEGIN);
  const end = text.indexOf(MANAGED_BLOCK_END);
  if (begin < 0 || end < begin) return text;
  return text.slice(0, begin) + text.slice(end + MANAGED_BLOCK_END.length);
}

function hasManagedEntriesOutsideBlock(original) {
  const stripped = stripManagedBlock(String(original ?? '')).replace(/^\uFEFF/, '');
  let doc;
  try { doc = yaml.load(stripped) ?? []; } catch { return true; } // 解析不了就退回旧路径，宁可丢注释也不写坏
  if (!Array.isArray(doc)) return true;
  return doc.some((operation) => Array.isArray(operation?.insert)
    && operation.insert.some((entry) => MANAGED_MCP_IDS.includes(entry?.id)));
}

/** 老全局 MCP 区块/条目：setup 现在只负责清理，不再写入。 */
function removeManagedBlock(text) {
  const source = String(text ?? '');
  const begin = source.indexOf(MANAGED_BLOCK_BEGIN);
  const end = source.indexOf(MANAGED_BLOCK_END);
  if (begin < 0 || end < begin) return null;
  let after = end + MANAGED_BLOCK_END.length;
  if (source[after] === '\r') after += 1;
  if (source[after] === '\n') after += 1;
  return source.slice(0, begin) + source.slice(after);
}

function countManagedEntries(text) {
  return (String(text ?? '').match(/- id:\s*['"]?mcp-(genzai|paint|snowluma|snowluma-host|web-search-safe)['"]?/g) || []).length;
}

function prepareCordisPatch() {
  const profileDir = path.join(DSH_HOME, 'profiles', PROFILE);
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  const existed = fs.existsSync(patchFile);
  const original = existed ? fs.readFileSync(patchFile, 'utf8') : '';
  const lines = original.replace(/^\uFEFF/, '').split(/\r?\n/);
  // Repair only the historical invalid *root* [] followed by block operations.
  // A nested [] or a line inside a literal scalar is user data and must survive.
  const first = lines.findIndex((line) => line.trim() && !line.trimStart().startsWith('#'));
  const needsLegacyRepair = first >= 0 && lines[first].trim() === '[]'
    && lines.slice(first + 1).some((line) => /^-\s/.test(line));
  if (needsLegacyRepair) {
    lines.splice(first, 1);
  }
  let doc;
  try { doc = yaml.load(lines.join('\n')) ?? []; }
  catch (error) { fatal(`failed to parse ${patchFile}; file unchanged: ${error.message}`); }
  if (!Array.isArray(doc)) fatal(`${patchFile} must contain a YAML array; file unchanged`);
  // P24：老的全局 MCP 区块只删除，不再重写；块外注释/空行尽量原样保留。
  if (!needsLegacyRepair && original.includes(MANAGED_BLOCK_BEGIN) && original.includes(MANAGED_BLOCK_END)
      && !hasManagedEntriesOutsideBlock(original)) {
    const hadBom = original.charCodeAt(0) === 0xFEFF;
    const cleaned = removeManagedBlock(hadBom ? original.slice(1) : original);
    if (cleaned !== null) {
      return {
        patchFile,
        original,
        originalExisted: existed,
        text: hadBom ? `\uFEFF${cleaned}` : cleaned,
        removed: countManagedEntries(original),
        preserved: true,
      };
    }
  }
  let removed = 0;
  const kept = [];
  for (const operation of doc) {
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
      fatal(`invalid patch operation in ${patchFile}; file unchanged`);
    }
    if (!Object.hasOwn(operation, 'insert')) { kept.push(operation); continue; }
    if (!Array.isArray(operation.insert)) fatal(`insert must be an array in ${patchFile}; file unchanged`);
    const entries = operation.insert.filter((entry) => {
      if (!MANAGED_MCP_IDS.includes(entry?.id)) return true;
      removed++;
      return false;
    });
    // Retain shared insert parents and their selectors/other operation fields.
    if (entries.length || Object.keys(operation).length > 1) kept.push({ ...operation, insert: entries });
  }
  // 没有脏条目、也不是旧格式 [] 修复：原文件逐字不动，避免无意义重写。
  // 文件原本不存在时写一个合法空列表，交给 DSH 初始化。
  if (removed === 0 && !needsLegacyRepair) {
    return { patchFile, original, originalExisted: existed, text: existed ? original : '[]\n', removed: 0 };
  }
  const text = kept.length ? `${yaml.dump(kept, { lineWidth: -1, noRefs: true })}\n` : '[]\n';
  return { patchFile, original, originalExisted: existed, text, removed };
}

function patchCordis({ patchFile, original, originalExisted = true, text, removed, preserved = false }) {
  ensureDir(path.dirname(patchFile));
  let backup = null;
  const changed = original !== text;
  if (changed && originalExisted) {
    backup = backupBeforeOverwrite(patchFile);
    if (!backup) fatal(`无法备份 ${patchFile}，为避免污染 profile 已停止；请先手动备份后重试`);
  }
  if (changed) writeTextAtomic(patchFile, text);
  if (!changed) {
    log('cordis.patch.yml: 没有全局 MCP 区块/条目，无需改动');
  } else {
    log(`cordis.patch.yml: 已移除全局 MCP（清理旧条目 ${removed} 条，不再写入全局 MCP）`
      + (preserved ? '；已保留托管区块外的注释/格式' : '；旧格式已整体重写（注释可能丢失）'));
  }
  return { patchFile, backup, originalExisted };
}

/**
 * 建一个指向本仓库的目录链接（Windows 用 junction，免管理员权限）。
 *
 * 链接已存在时校验指向：指向本仓库 ⇒ 跳过（幂等）；指向别处/悬空 ⇒ 重建。
 * 指向别处说明用户手工挪过文件，这里按"重装"处理并明确打印。
 */
function ensureDirLink(linkPath, targetDir, label) {
  if (!fs.existsSync(targetDir)) fatal(`${label} 源目录不存在: ${targetDir}`);
  ensureDir(path.dirname(linkPath));

  let existing = null;
  try {
    existing = fs.lstatSync(linkPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') fatal(`failed to inspect ${label}: ${error?.message ?? error}`);
  }

  if (existing) {
    if (!existing.isSymbolicLink()) {
      fatal(`${label} 已存在且不是符号链接/junction: ${linkPath}。请先手工移走或删除，然后重跑。`);
    }
    let sameTarget = false;
    try {
      const target = fs.realpathSync(linkPath);
      const expected = fs.realpathSync(targetDir);
      sameTarget = process.platform === 'win32'
        ? String(target).toLowerCase() === String(expected).toLowerCase()
        : String(target) === String(expected);
    } catch {}
    if (sameTarget) {
      log(`${label} 已存在且指向本仓库: ${linkPath}`);
      return linkPath;
    }
    log(`${label} 存在但指向别处/失效，重建: ${linkPath}`);
    fs.rmSync(linkPath, { recursive: true, force: true });
  }

  try {
    if (process.platform === 'win32') {
      fs.symlinkSync(targetDir, linkPath, 'junction');
    } else {
      fs.symlinkSync(targetDir, linkPath, 'dir');
    }
    log(`${label} 已创建: ${linkPath}`);
  } catch (e) {
    fatal(`failed to create ${label}: ${e.message}`);
  }
  return linkPath;
}

/**
 * 把仓库里的 bundle 包接进 profile。
 *
 * 两层链接，与 `dsh plugin install`（pnpm）物化出的形态一致：
 *   ~/.dsh/plugins/<name>  → 仓库目录（人工可读的"安装位"）
 *   <profile>/node_modules/<name> → ~/.dsh/plugins/<name>（Node 解析路径）
 * 第二层必须自己建：preset 子行按 profile 目录解析裸说明符
 * （dsh-genzai-sim-agi/qq-tool-restrict.mjs），缺了它 preset 会整条挂载失败。
 */
function ensureBundle(name) {
  const repoDir = path.join(REPO_ROOT, 'plugins', name);
  const linkDir = ensureDirLink(path.join(DSH_HOME, 'plugins', name), repoDir, `bundle ${name} link`);
  ensureDirLink(path.join(DSH_HOME, 'profiles', PROFILE, 'node_modules', name), linkDir, `bundle ${name} node_modules link`);
  return linkDir;
}

function patchProfilePackage(links) {
  const profileDir = path.join(DSH_HOME, 'profiles', PROFILE);
  const pkgFile = path.join(profileDir, 'package.json');
  ensureDir(profileDir);
  let pkg = { name: `dsh-profile-${PROFILE}`, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
  let backup = null;
  if (fs.existsSync(pkgFile)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    } catch (e) {
      fatal(`failed to parse ${pkgFile}: ${e.message}`);
    }
    backup = backupBeforeOverwrite(pkgFile);
    if (!backup) {
      fatal(`无法备份 ${pkgFile}，为避免污染 profile 已停止；请先手动备份后重试`);
    }
  }
  pkg.name = pkg.name || `dsh-profile-${PROFILE}`;
  pkg.private = pkg.private !== false;
  if (!pkg.dependencies || typeof pkg.dependencies !== 'object' || Array.isArray(pkg.dependencies)) pkg.dependencies = {};
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  if (!Array.isArray(pkg.dsh.profile.bundles)) pkg.dsh.profile.bundles = [];
  for (const [name, linkDir] of Object.entries(links)) {
    const linkVal = `link:${linkDir.replace(/\\/g, '/')}`;
    if (pkg.dependencies[name] !== linkVal) {
      pkg.dependencies[name] = linkVal;
      log(`package.json dependency ${name} -> ${linkVal}`);
    }
    if (!pkg.dsh.profile.bundles.includes(name)) {
      pkg.dsh.profile.bundles.push(name);
      log(`package.json bundle added: ${name}`);
    }
  }
  for (const stale of STALE_BUNDLES) {
    if (pkg.dependencies[stale]) { delete pkg.dependencies[stale]; log(`package.json removed legacy dependency: ${stale}`); }
    if (pkg.dsh.profile.bundles.includes(stale)) {
      pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((x) => x !== stale);
      log(`package.json removed legacy bundle: ${stale}`);
    }
  }
  writeTextAtomic(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
  log(`profile package.json ensured: ${pkgFile}`);
  // 只删除指向旧 bundle 的 junction，不碰真实目录；旧 bundle 已并入 surfcore。
  for (const stale of STALE_BUNDLES) {
    for (const linkPath of [path.join(DSH_HOME, 'plugins', stale), path.join(profileDir, 'node_modules', stale)]) {
      try {
        if (fs.lstatSync(linkPath).isSymbolicLink()) {
          fs.unlinkSync(linkPath);
          log(`removed legacy bundle link: ${linkPath}`);
        }
      } catch {}
    }
  }
  return { pkgFile, backup };
}

function ensureLocalModeFile() {
  const stateDir = path.join(REPO_ROOT, 'state');
  const modeFile = path.join(stateDir, 'mode.json');
  if (fs.existsSync(modeFile)) {
    log(`state/mode.json already exists; leave as-is (current mode may be user-configured)`);
    return;
  }
  ensureDir(stateDir);
  // P55-R4：closed-agent/preset 已退役，新装只写唯一需要的 mode；旧用户的 mode.json 原样保留。
  fs.writeFileSync(modeFile, `${JSON.stringify({ mode: 'reserved2' }, null, 2)}\n`, 'utf8');
  log(`state/mode.json created with mode=reserved2 (fallback if DSH settings are not available)`);
}

// surfcore 以 link: 依赖注册进 profile package.json 后，DSH 首次启动
// 需要先安装一次才能解析这些 bundle（否则 cold start 报 "cannot resolve profile bundle"）。
// dsh CLI 可用时自动执行。
//
// DSH Desktop 只带 GUI，没有 `dsh.cmd`；此时**首次安装**必须失败并回滚（真的没物化过），
// 但"bundle 早就装好、这次只是改 MCP 路径"不能因为找不到 CLI 就把刚写好的配置整体回滚 ——
// 那会让"把 MCP 从旧仓库切到本项目"永远失败。所以调用方传入 resumable（本次运行前
// profile 里已经有物化链接）：这种场景下 CLI 不可用只告警，不当作安装失败。
/**
 * 不 spawn、直接扫 PATH 目录找 `dsh.cmd`（`where` 在受限环境里可能不可用）。
 */
function findOnPath(name) {
  const raw = String(process.env.PATH ?? process.env.Path ?? '');
  for (const dir of raw.split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try { if (fs.existsSync(file)) return file; } catch {}
  }
  return '';
}

/**
 * 找 `dsh.cmd`（注册/物化 bundle 时要用）。
 *
 * 2026-12-21 用户反馈：`dsh.cmd` 在 `<DSH 安装根>\resources\runtime\cli\bin\dsh.cmd`，
 * **不在 PATH**，一键安装第一次就找不到它 → 回滚。顺序：
 *   ① 调用方（install.mjs）解析好后经 `DSH_CLI_DIR` 传下来；
 *   ② 共享解析器 `scripts/lib/dsh-paths.mjs`（与 install.mjs 同一套：env → 祖先 → 注册表）；
 *   ③ PATH 里有没有。
 * 动态 import：本脚本偶尔被单独复制到别处跑（审计台），没有 lib/ 时不能直接崩。
 */
async function resolveDshCmd() {
  const cliDir = String(process.env.DSH_CLI_DIR ?? '').trim();
  if (cliDir) {
    const explicit = path.join(cliDir, 'dsh.cmd');
    if (fs.existsSync(explicit)) return explicit;
  }
  try {
    const { resolveDshPaths } = await import('./lib/dsh-paths.mjs');
    // execPath 不参与：这里要的是「装在哪」的 DSH，不是「谁在跑本脚本」的 node
    // （可能正好是系统 node）。install.mjs 已经把解析结果经 DSH_CLI_DIR 传下来了。
    const found = resolveDshPaths({ env: process.env, execPath: '' });
    if (found.dshCmd) return found.dshCmd;
  } catch { /* 没有 lib/（被复制到别处）：继续看 PATH */ }
  return findOnPath('dsh.cmd');
}

function autoInstallProfileBundles({ resumable = false, dshCmd = '' } = {}) {
  if (process.env.QQ_BRIDGE_SKIP_DSH_INSTALL === '1') {
    log('auto-install skipped: QQ_BRIDGE_SKIP_DSH_INSTALL=1');
    return { attempted: false, ok: true };
  }
  const windows = process.platform === 'win32';
  // Node cannot spawn npm's .cmd shim directly. Keep the shell command constant;
  // the validated (no quotes/control chars) profile travels through one quoted
  // environment expansion, with delayed expansion disabled to preserve '!'.
  // 解析到绝对路径时用它（dsh.cmd 一般不在 PATH）；cmd.exe /s /c 对「第一个
  // token 本身带引号」的整条命令要求最外层再包一对引号。
  const winCommand = dshCmd
    ? `""${dshCmd}" plugin --profile "%QQ_BRIDGE_SETUP_PROFILE%" install"`
    : 'dsh.cmd plugin --profile "%QQ_BRIDGE_SETUP_PROFILE%" install';
  const cmd = windows ? (process.env.ComSpec || 'cmd.exe') : 'dsh';
  const args = windows
    ? ['/d', '/v:off', '/s', '/c', winCommand]
    : ['plugin', '--profile', PROFILE, 'install'];
  const childEnv = { ...process.env, QQ_BRIDGE_SETUP_PROFILE: PROFILE };
  if (windows && dshCmd) {
    const cliDir = path.dirname(dshCmd);
    childEnv.PATH = [cliDir, childEnv.PATH || childEnv.Path || ''].filter(Boolean).join(path.delimiter);
  }
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    windowsVerbatimArguments: windows,
    env: childEnv,
  });
  if (r.error) {
    log(`auto-install failed to start/complete（${r.error.code || r.error.message}）。`);
    if (resumable) return skipMissingCli(r.error.code || r.error.message);
    return { attempted: true, ok: false, reason: `无法启动/完成 dsh plugin install：${r.error.code || r.error.message}` };
  }
  if (r.status === 0) {
    log(`dsh plugin --profile ${PROFILE} install: OK`);
    return { attempted: true, ok: true };
  }
  log(`dsh plugin --profile ${PROFILE} install 返回退出码 ${r.status}。`);
  if (resumable) return skipMissingCli(`退出码 ${r.status}`);
  return { attempted: true, ok: false, reason: `dsh plugin install 返回退出码 ${r.status}` };
}

/** bundle 之前已物化 ⇒ 缺 dsh CLI 只影响"重新物化"，不影响本次配置写入。 */
function skipMissingCli(detail) {
  log(`dsh CLI 不可用（${detail}），但 profile 里 bundle 链接本次运行前就已存在：`
    + '跳过 pnpm 物化，不执行回滚。配置已写入，完全退出并重启 DSH 后生效。');
  return { attempted: false, ok: true };
}

/** 安装后核对：原有 bundles/dependencies 不能被 DSH 的 reconcile 裁掉。 */
function verifyProfileAfterInstall(file, expected) {
  const actual = readProfileState(file);
  if (!actual) return `安装后读不到 ${file}（JSON 损坏）`;
  const lostBundles = expected.bundles.filter((name) => !actual.bundles.includes(name));
  const lostDependencies = expected.dependencies.filter((name) => !actual.dependencies.includes(name));
  const expectedBundles = BUNDLE_NAMES.every((name) => actual.bundles.includes(name));
  if (lostBundles.length || lostDependencies.length || !expectedBundles) {
    return [
      lostBundles.length ? `丢失 bundles：${lostBundles.join(', ')}` : '',
      lostDependencies.length ? `丢失 dependencies：${lostDependencies.join(', ')}` : '',
      expectedBundles ? '' : `${BUNDLE_NAMES.join(' / ')} 没有留在 profile.bundles`,
    ].filter(Boolean).join('；');
  }
  return '';
}

/** 安装前先拍下 setup 写入后的状态；安装后任何东西被裁掉就整体回滚到原 profile。 */
function rollbackProfile(pkg, patch) {
  restoreProfileFile(pkg.pkgFile, pkg.backup);
  restoreProfileFile(patch.patchFile, patch.backup, patch.originalExisted);
}

// Validate the existing YAML before changing any presets or configuration.
const cordisPatch = prepareCordisPatch();
regeneratePresetPatches();
const patch = patchCordis(cordisPatch);
// 必须在 ensureBundle 之前拍：它会把"本次刚创建"的链接也算进来。
const bundlesWereMaterialized = BUNDLE_NAMES.every((name) =>
  fs.existsSync(path.join(DSH_HOME, 'profiles', PROFILE, 'node_modules', name)));
const links = {};
for (const name of BUNDLE_NAMES) links[name] = ensureBundle(name);
const profilePackage = patchProfilePackage(links);
reportLegacyPresetDir();
ensureLocalModeFile();

const expectedProfile = readProfileState(profilePackage.pkgFile);
const expectedPatch = fs.readFileSync(patch.patchFile, 'utf8');
const dshCli = await resolveDshCmd();
log(`dsh CLI：${dshCli || 'dsh.cmd（走 PATH）'}`);
const install = autoInstallProfileBundles({ resumable: bundlesWereMaterialized, dshCmd: dshCli });
if (install.attempted) {
  const reason = install.ok
    ? (verifyProfileAfterInstall(profilePackage.pkgFile, expectedProfile)
      || (fs.readFileSync(patch.patchFile, 'utf8') !== expectedPatch
        ? 'dsh plugin install 改动了 cordis.patch.yml'
        : ''))
    : install.reason || 'dsh plugin install 失败';
  if (reason) {
    rollbackProfile(profilePackage, patch);
    fatal(`安装失败，已回滚 profile 的 package.json / cordis.patch.yml：${reason}`);
  }
}
log('Done. Restart DSH (or reload the profile) so the new presets/MCP take effect.');
