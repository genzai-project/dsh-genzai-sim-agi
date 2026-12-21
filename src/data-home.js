/**
 * @file src/data-home.js
 * @role 用户数据位置（data home）的**唯一解析入口**：程序根 / 数据根 / 两份配置 / 桥接运行态
 * @exports DATA_HOME_VERSION, MARKER_FILE, LOCATOR_FILE, resolveProgramRoot, resolveDataHome,
 *          dataPaths, bridgeConfigFile, readMarker, readLocator, writeLocator, probeWritable, maskDataHome
 * @depends node:fs, node:os, node:path, node:url
 * @note 别的模块不许再自己拼 `.dsh/surfcore` 或 `<程序目录>/config.json`；只改这里。
 * @ai 改这个文件前：① 先确认 P16 计划的解析顺序（env → 门牌号 → data 标记 → 旧布局）；
 *     ② 旧布局（`~/.dsh/surfcore`）必须继续可读，直到迁移器写完标记；新入口是
 *     `~/.dsh/genzai`（只作传送门，解析器不依赖）；③ 不许在这里写文件/建目录，
 *     解析只做判断；④ 新路径要同步 src/data-inventory.js、scripts/release-excludes.mjs 和
 *     docs/DATA-BOUNDARY.md，否则 test-release-data-boundary 会红。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 数据目录布局版本；写进 `data/.genzai-home.json`。 */
export const DATA_HOME_VERSION = 1;
/** 新布局标记：有这个文件才算“数据已经在 data/ 里”。 */
export const MARKER_FILE = '.genzai-home.json';
/** 门牌号：数据被搬到别处时，程序根下留一行路径。 */
export const LOCATOR_FILE = 'data-location.txt';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 本模块所在程序的根（`<程序目录>/src/data-home.js` → `<程序目录>`）。 */
export const PACKAGE_DIR = path.resolve(__dirname, '..');

function envValue(env, name) {
  const value = env?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

export function userHome(env = process.env) {
  return envValue(env, 'USERPROFILE') || envValue(env, 'HOME') || os.homedir();
}

export function dshHome(env = process.env) {
  return envValue(env, 'DSH_HOME') || path.join(userHome(env), '.dsh');
}

/** 展开 `~` / `%USERPROFILE%`；只做前缀替换，不解析软链。 */
export function expandHome(input, env = process.env) {
  const text = String(input ?? '').trim();
  if (!text) return '';
  const home = userHome(env);
  if (text === '~') return home;
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(home, text.slice(2));
  const profile = envValue(env, 'USERPROFILE');
  if (profile && text.toLowerCase().startsWith('%userprofile%')) return path.join(profile, text.slice('%USERPROFILE%'.length));
  return text;
}

/**
 * 一个目录像不像 GENZAI 程序根：必须有 src/bridge.js，再加 package.json / config.example.json /
 * config.json 任一（迁移后程序根可能没有 config.json，所以不能只认它；测试夹具常用后两个）。
 */
export function isProgramRoot(dir) {
  const base = String(dir ?? '').trim();
  if (!base) return false;
  try {
    if (!fs.existsSync(path.join(base, 'src', 'bridge.js'))) return false;
    return fs.existsSync(path.join(base, 'package.json'))
      || fs.existsSync(path.join(base, 'config.example.json'))
      || fs.existsSync(path.join(base, 'config.json'));
  } catch {
    return false;
  }
}

/**
 * 程序根候选：显式覆盖 → 本模块位置 → 调用方补的候选 → 当前工作目录。
 * 与插件旧的 ROOT_CANDIDATES 保持同一组环境变量名，避免“设置页改了 A、探针读 B”。
 */
export function resolveProgramRoot({ env = process.env, programRoot = '', extraCandidates = [] } = {}) {
  // 显式传入/显式环境变量：直接相信它（测试夹具、多实例、便携目录都不需要长成完整仓库）。
  const explicit = String(programRoot ?? '').trim() || envValue(env, 'GENZAI_PROGRAM_ROOT');
  if (explicit) return path.resolve(expandHome(explicit, env));
  const candidates = [
    envValue(env, 'GENZAI_ROOT'),
    envValue(env, 'GENZAI_QQBOT_ROOT'),
    envValue(env, 'SURFCORE_ROOT'),
    envValue(env, 'SURFCORE_QQBOT_ROOT'),
    envValue(env, 'QQBILI_QQBOT_ROOT'),
    PACKAGE_DIR,
    path.resolve(PACKAGE_DIR, '..'),
    ...(Array.isArray(extraCandidates) ? extraCandidates : []),
    envValue(env, 'INIT_CWD'),
    process.cwd(),
  ].filter(Boolean).map((item) => path.resolve(expandHome(item, env)));
  const found = candidates.find((dir) => isProgramRoot(dir));
  return found || PACKAGE_DIR;
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** 读布局标记；没有/坏 JSON → null。 */
export function readMarker(dir) {
  return readJsonSafe(path.join(dir, MARKER_FILE));
}

/** 读门牌号；空文件/相对路径/不存在 → 空字符串（相对路径不可信，不猜）。 */
export function readLocator(programDir, env = process.env) {
  let text = '';
  try { text = fs.readFileSync(path.join(programDir, LOCATOR_FILE), 'utf8'); } catch { return ''; }
  const line = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).map((item) => item.trim()).find(Boolean) || '';
  if (!line) return '';
  const expanded = expandHome(line, env);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : '';
}

/** 写门牌号（迁移/搬家用；解析器自己不调用）。 */
export function writeLocator(programDir, target) {
  const file = path.join(programDir, LOCATOR_FILE);
  const text = `${path.resolve(String(target ?? ''))}\n`;
  fs.writeFileSync(file, text, 'utf8');
}

/** 目录可写判定：先看存在与权限位，再真写一个探针文件（ACL 有时会骗过 access）。 */
export function probeWritable(dir, { write = true } = {}) {
  const target = String(dir ?? '').trim();
  if (!target) return false;
  try {
    if (!fs.existsSync(target)) {
      // 不存在：看父目录能不能建。
      return probeWritable(path.dirname(target), { write });
    }
    fs.accessSync(target, fs.constants.W_OK);
  } catch {
    return false;
  }
  if (!write) return true;
  const probe = path.join(target, `.genzai-write-probe-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, 'ok', 'utf8');
    return true;
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(probe); } catch {}
  }
}

function existsDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * 解析数据根。
 *
 * 顺序（P16 计划 §1.2）：
 *   1. `GENZAI_DATA_HOME`（显式覆盖）
 *   2. `<程序目录>/data-location.txt`（门牌号）
 *   3. `<程序目录>/data` 里的 `.genzai-home.json`（新布局）
 *   4. `~/.dsh/surfcore`（旧布局，迁移前仍然生效）
 *   5. 都没有 → 也返回旧布局路径，由调用方决定建不建；不在这里创建目录。
 * 新布局但目录不可写 → 回退 `~/.dsh/genzai`，并给 `readOnly: true`。
 *
 * @returns {{program:string, dshHome:string, home:string, portalHome:string, source:string,
 *            layout:'data'|'legacy', marker:object|null, migratedFrom:string, readOnly:boolean,
 *            legacyHome:string}}
 */
export function resolveDataHome({ env = process.env, programRoot = '', extraCandidates = [], checkWritable = false, writable = probeWritable } = {}) {
  const program = programRoot ? path.resolve(programRoot) : resolveProgramRoot({ env, extraCandidates });
  const dsh = dshHome(env);
  const legacyHome = path.join(dsh, 'surfcore');
  const portalHome = path.join(dsh, 'genzai');
  const freshHome = path.join(program, 'data');

  const base = { program, dshHome: dsh, legacyHome, portalHome, marker: null, migratedFrom: '', readOnly: false, source: '', home: legacyHome, layout: 'legacy' };

  const envRoot = envValue(env, 'GENZAI_DATA_HOME');
  if (envRoot) {
    const home = path.resolve(expandHome(envRoot, env));
    const marker = readMarker(home);
    return { ...base, home, source: 'env', layout: 'data', marker, migratedFrom: String(marker?.migratedFrom ?? '') };
  }

  const locator = readLocator(program, env);
  if (locator) {
    const marker = readMarker(locator);
    return { ...base, home: locator, source: 'locator', layout: 'data', marker, migratedFrom: String(marker?.migratedFrom ?? '') };
  }

  const freshMarker = readMarker(freshHome);
  // 标记属于哪个 DSH_HOME：测试/多 profile 把 DSH_HOME 指到别处时，不能误用主库的 data。
  const markerDsh = String(freshMarker?.dshHome ?? '').trim();
  const markerBelongsHere = !markerDsh || path.resolve(markerDsh).toLowerCase() === path.resolve(dsh).toLowerCase();
  if (freshMarker && markerBelongsHere) {
    if (checkWritable && !writable(freshHome)) {
      const fallback = portalHome;
      return { ...base, home: fallback, source: 'fallback', layout: 'data', marker: freshMarker, migratedFrom: String(freshMarker.migratedFrom ?? ''), readOnly: true };
    }
    return { ...base, home: freshHome, source: 'marker', layout: 'data', marker: freshMarker, migratedFrom: String(freshMarker.migratedFrom ?? '') };
  }

  if (existsDir(legacyHome)) {
    return { ...base, home: legacyHome, source: 'legacy', layout: 'legacy' };
  }

  // 全新机器：仍然返回旧布局（= 今天的行为），等安装器/迁移器写 data 标记后再切。
  return { ...base, home: legacyHome, source: 'legacy-default', layout: 'legacy' };
}

/**
 * 把解析结果展开成所有实际路径。
 * 约定：`layout === 'legacy'` 时，桥接配置与桥接运行态仍在程序根；其余一律在数据根。
 */
export function dataPaths(resolution = resolveDataHome()) {
  const r = resolution && typeof resolution === 'object' ? resolution : resolveDataHome();
  const program = r.program;
  const home = r.home;
  const isData = r.layout === 'data';
  const state = isData ? path.join(home, 'state') : path.join(program, 'state');
  return {
    program,
    dshHome: r.dshHome,
    home,
    layout: r.layout,
    source: r.source,
    marker: r.marker,
    migratedFrom: r.migratedFrom,
    readOnly: r.readOnly === true,
    legacyHome: r.legacyHome,
    /** 新入口：`~/.dsh/genzai`，只作传送门（junction → 数据根），解析器不读它。 */
    portalHome: r.portalHome || path.join(r.dshHome, 'genzai'),
    // 两份配置：插件沿用旧文件名 config.json，桥接叫 bridge.json。
    pluginConfig: path.join(home, 'config.json'),
    bridgeConfig: isData ? path.join(home, 'bridge.json') : path.join(program, 'config.json'),
    bridgeConfigExample: path.join(program, 'config.example.json'),
    biliConfig: path.join(home, 'bili.config.json'),
    // 桥接运行态
    state,
    stateIsLegacy: !isData,
    // 数据根下的固定子目录
    characters: path.join(home, 'characters'),
    memory: path.join(home, 'memory'),
    backups: path.join(home, 'backups'),
    bili: path.join(home, 'bili'),
    /** P53-R4：视频新根（分镜/字幕/扫描缓存、本地视频、台词/音乐缓存）。 */
    video: path.join(home, 'video'),
    videoShots: path.join(home, 'video', 'shots'),
    videoVideos: path.join(home, 'video', 'videos'),
    /** P54-R8：音乐新根（标签缓存/笔记/识曲缓存/用量）；旧根 `video/music` 只作回退。 */
    music: path.join(home, 'music'),
    musicTags: path.join(home, 'music', 'tags'),
    /** P54-R8：迁移前的音乐旧根；`music.preferLegacy` 或缺失新根时回退。保留不删。 */
    videoMusic: path.join(home, 'video', 'music'),
    /** P53-R4：迁移前的旧根；只作 legacy 回退，`videos` 字段保持旧值不动。 */
    legacyShots: path.join(home, 'shots'),
    legacyVideos: path.join(home, 'videos'),
    /** P47：本地视频固定目录（B站 面只能经 `watch-video --local` 读这里；不递归、不跟链接）。 */
    videos: path.join(home, 'videos'),
    pet: path.join(home, 'pet'),
    runtime: path.join(home, 'runtime'),
    extensions: path.join(home, 'extensions'),
    staging: path.join(home, 'staging'),
    updatesInbox: path.join(home, 'updates-inbox'),
    updatesApplied: path.join(home, 'updates-applied'),
    billing: path.join(home, 'billing'),
    trash: path.join(home, 'trash'),
    exports: path.join(home, 'exports'),
    // 程序根里仍属于“程序”的东西（角色示例、扩展示例、资源）
    roles: path.join(program, 'roles'),
    assets: path.join(program, 'assets'),
    agentPresets: path.join(program, 'dsh', 'agent-presets'),
  };
}

/** 桥接配置文件的便捷入口（src/ 下所有读 config.json 的地方都用它）。 */
export function bridgeConfigFile(resolution = resolveDataHome()) {
  return dataPaths(resolution).bridgeConfig;
}

/**
 * 给定一个 DSH_HOME 求数据根（插件里大量工厂函数会传 dshHome 进来）。
 * 传空就用当前进程环境；只换 DSH_HOME，程序根仍按本仓库解析。
 */
export function dataHomeForDshHome(dshHome = '', env = process.env) {
  const dsh = String(dshHome ?? '').trim();
  return resolveDataHome({ env: dsh ? { ...env, DSH_HOME: dsh } : env });
}

/**
 * 把绝对路径里的人名/数据根换成占位符，避免日志和接口泄漏用户名。
 * @param {string} input
 * @param {{home?:string, program?:string, dshHome?:string}} ctx
 */
export function maskDataHome(input, ctx = {}) {
  let text = String(input ?? '');
  const home = ctx.home || resolveDataHome().home;
  const program = ctx.program || resolveDataHome().program;
  const dsh = ctx.dshHome || resolveDataHome().dshHome;
  try {
    if (home) text = text.split(home).join('$GENZAI_DATA');
    if (program) text = text.split(program).join('$GENZAI_PROGRAM');
    if (dsh) text = text.split(dsh).join('$DSH_HOME');
    text = text.replace(/[A-Za-z]:\\Users\\[^\\/]+/g, '%USERPROFILE%');
  } catch {}
  return text;
}
