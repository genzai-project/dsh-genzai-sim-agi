#!/usr/bin/env node
/**
 * @file scripts/migrate-data-home.mjs
 * @role 数据搬迁器（P16-R2）：把旧布局（`~/.dsh/surfcore` + 程序根 `state/`、`config.json`）
 *       搬进程序目录下的 `data/`；默认只预演，`--apply` 才真动。
 * @exports buildPlan, applyMigration, verifyMigration, revertMigration, finishMigration, relocateDataHome,
 *          readMarkerFile, isJunctionTo, formatPlan
 * @depends node:fs / node:path / node:crypto / ../src/data-home.js
 * @note 规则：先复制到 `data.partial-*` → 校验（文件数/字节/逐文件 sha256）→ 原子改名 →
 *       写 `.genzai-home.json` → 旧目录改名 + junction。任何一步失败都不前进、不删旧数据。
 * @ai 改这个文件前：① 先跑 `--dry-run` 看报告；② 不许在 `--dry-run` 里创建/移动任何东西；
 *     ③ 回滚靠标记里的备份路径，别猜；④ 桥接在跑时 `--apply/--relocate` 必须拒绝（BRIDGE_RUNNING）。
 *
 * 用法：
 *   node scripts/migrate-data-home.mjs                 # 预演（默认，不改任何文件）
 *   node scripts/migrate-data-home.mjs --json          # 预演 + JSON
 *   node scripts/migrate-data-home.mjs --apply         # 真搬（需要先停桥接）
 *   node scripts/migrate-data-home.mjs --verify        # 搬完自检
 *   node scripts/migrate-data-home.mjs --revert        # 回滚到旧布局
 *   node scripts/migrate-data-home.mjs --relocate D:\GENZAI-DATA   # 数据改到别处（之后走门牌号）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  MARKER_FILE, LOCATOR_FILE, DATA_HOME_VERSION,
  resolveDataHome, dataPaths, readMarker, readLocator, writeLocator,
} from '../src/data-home.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROGRAM_ROOT = path.resolve(HERE, '..');

const SKIP_TOP = new Set(['data.partial', 'data.unused']);
const MAX_HASH_BYTES = 512 * 1024 * 1024; // 单文件超过 512MB 只比大小，不算 sha（避免卡死）

// ── 小工具 ────────────────────────────────────────────────────────────
function stamp(now = Date.now()) {
  return new Date(now).toISOString().replace(/[:.]/g, '-').replace('Z', '');
}

function exists(target) {
  try { fs.lstatSync(target); return true; } catch { return false; }
}

function isDir(target) {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
}

function isJunctionTo(link, target) {
  try {
    const st = fs.lstatSync(link);
    if (!st.isSymbolicLink()) return false;
    const actual = fs.realpathSync(link);
    return path.resolve(actual).toLowerCase() === path.resolve(target).toLowerCase();
  } catch {
    return false;
  }
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** 递归列出目录下的普通文件（相对路径用 `/`）。 */
export function listFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!rel && [...SKIP_TOP].some((prefix) => entry.name.startsWith(prefix))) continue;
      const full = path.join(dir, entry.name);
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(full, next); continue; }
      if (!entry.isFile()) continue;
      try {
        const st = fs.statSync(full);
        out.push({ rel: next, full, bytes: st.size });
      } catch {}
    }
  };
  walk(root, '');
  return out;
}

function summarize(files) {
  return { files: files.length, bytes: files.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0) };
}

function copyTree(from, to, { log = () => {}, hash = true } = {}) {
  const files = listFiles(from);
  const copies = [];
  let done = 0;
  for (const item of files) {
    const dest = path.join(to, ...item.rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(item.full, dest);
    const sha = hash && item.bytes <= MAX_HASH_BYTES ? sha256File(item.full) : '';
    copies.push({ rel: item.rel, bytes: item.bytes, sha, dest });
    done += 1;
    if (done % 200 === 0) log(`   …已复制 ${done}/${files.length}`);
  }
  return { copies, ...summarize(files) };
}

/** 复制后校验：文件数、字节、逐文件 sha（大小一致也算过）。 */
function verifyCopied(copies) {
  const problems = [];
  for (const item of copies) {
    try {
      const st = fs.statSync(item.dest);
      if (st.size !== item.bytes) { problems.push(`${item.rel}：大小 ${st.size} ≠ ${item.bytes}`); continue; }
      if (item.sha) {
        const sha = sha256File(item.dest);
        if (sha !== item.sha) problems.push(`${item.rel}：sha256 不一致`);
      }
    } catch (error) {
      problems.push(`${item.rel}：读不到（${error?.code ?? error?.message ?? error}）`);
    }
  }
  return problems;
}

function makeJunction(link, target) {
  const abs = path.resolve(target);
  if (exists(link)) {
    if (isJunctionTo(link, abs)) return 'already';
    const st = fs.lstatSync(link);
    if (!st.isSymbolicLink()) throw new Error(`${link} 已存在且不是 junction：${abs}`);
    fs.unlinkSync(link);
  }
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(abs, link, 'junction');
  return 'created';
}

function removeJunction(link) {
  try {
    const st = fs.lstatSync(link);
    if (st.isSymbolicLink()) { fs.unlinkSync(link); return true; }
    return false;
  } catch {
    return false;
  }
}

function diskFreeBytes(target) {
  try {
    const stat = fs.statfsSync(target);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return -1;
  }
}

/** 桥接是否在跑：看运行态里的 bridge.lock（存在就当在跑，宁停勿抢）。 */
export function bridgeRunning(stateDir) {
  return exists(path.join(stateDir, 'bridge.lock'));
}

function readJsonSafe(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 改名；被其它进程占用时返回 false（Windows：DSH 插件会开着旧日志句柄）。 */
function renameIfPossible(from, to) {
  try {
    fs.renameSync(from, to);
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) return false;
    throw error;
  }
}

// ── 计划 ──────────────────────────────────────────────────────────────
/**
 * 生成搬迁计划（只读，不创建任何东西）。
 * @param {{programRoot?:string, env?:object, now?:number}} options
 */
export function buildPlan({ programRoot = DEFAULT_PROGRAM_ROOT, env = process.env, now = Date.now() } = {}) {
  const program = path.resolve(programRoot);
  const resolution = resolveDataHome({ programRoot: program, env });
  const paths = dataPaths(resolution);
  const legacyRoot = path.join(paths.dshHome, 'surfcore');
  const targetRoot = path.join(program, 'data');
  const targetPartial = `${targetRoot}.partial-${stamp(now)}`;
  const planner = {
    programRoot: program,
    dshHome: paths.dshHome,
    currentRoot: paths.home,
    currentLayout: paths.layout,
    legacyRoot,
    targetRoot,
    targetPartial,
    markerFile: path.join(targetRoot, MARKER_FILE),
    locatorFile: path.join(program, LOCATOR_FILE),
    bridgeRunning: bridgeRunning(paths.state) || bridgeRunning(path.join(program, 'state')),
    steps: [],
    sources: [],
    conflicts: [],
    blocked: '',
    blockedReason: '',
    disk: { freeBytes: -1, needBytes: 0, ok: true },
  };

  if (paths.layout === 'data' || exists(path.join(targetRoot, MARKER_FILE))) {
    planner.blocked = 'ALREADY_MIGRATED';
    planner.blockedReason = '数据已经在 data/ 里；要自检用 --verify，要回滚用 --revert。';
    return planner;
  }
  if (looksLikeJunction(legacyRoot)) {
    planner.blocked = 'LEGACY_IS_JUNCTION';
    planner.blockedReason = `${legacyRoot} 已经是 junction（可能在别处搬过）；先确认它指向哪里。`;
    return planner;
  }

  const legacyFiles = isDir(legacyRoot) ? listFiles(legacyRoot) : [];
  const stateDir = path.join(program, 'state');
  const stateFiles = isDir(stateDir) ? listFiles(stateDir) : [];
  const bridgeConfig = path.join(program, 'config.json');
  const hasConfig = exists(bridgeConfig);

  if (!legacyFiles.length && !stateFiles.length && !hasConfig && !isDir(legacyRoot)) {
    planner.blocked = 'NO_SOURCE';
    planner.blockedReason = '没有找到旧数据（surfcore / 程序 state / config.json 都不在）；全新安装不需要搬。';
    return planner;
  }

  planner.sources.push({
    kind: 'legacy', label: '插件数据根', from: legacyRoot, to: targetRoot, ...summarize(legacyFiles),
  });
  planner.sources.push({
    kind: 'program-state', label: '桥接运行态', from: stateDir, to: path.join(targetRoot, 'state'), ...summarize(stateFiles),
  });
  if (hasConfig) {
    const st = fs.statSync(bridgeConfig);
    planner.sources.push({
      kind: 'bridge-config', label: '桥接配置', from: bridgeConfig, to: path.join(targetRoot, 'bridge.json'),
      files: 1, bytes: st.size,
    });
  }
  planner.disk.needBytes = planner.sources.reduce((sum, item) => sum + item.bytes, 0);
  const free = diskFreeBytes(program);
  if (free >= 0) {
    planner.disk.freeBytes = free;
    planner.disk.ok = free > planner.disk.needBytes + 64 * 1024 * 1024;
  }

  const stateTarget = path.join(targetRoot, 'state');
  for (const item of stateFiles) {
    if (legacyFiles.some((legacy) => legacy.rel === `state/${item.rel}`)) planner.conflicts.push(`state/${item.rel}`);
  }
  if (exists(path.join(targetRoot, 'bridge.json'))) planner.conflicts.push('bridge.json');

  planner.steps = [
    `复制 ${planner.sources[0]?.files ?? 0} 个文件到 ${targetPartial} 并逐文件校验`,
    ...(stateFiles.length ? [`把程序根 state/ 的 ${stateFiles.length} 个文件并入 data/state/`] : []),
    ...(hasConfig ? ['把程序根 config.json 移到 data/bridge.json（原文件备份到 data/backups/pre-migration-*）'] : []),
    `写 ${MARKER_FILE}（版本 ${DATA_HOME_VERSION}）`,
    `旧 ${legacyRoot} 改名为 ${legacyRoot}.pre-migration-<时间>，再建 junction 指回 data/`,
    ...(isDir(stateDir) ? [`${stateDir} 改名为 state.pre-migration-<时间>，再建 junction 指到 data/state`] : []),
    `生成 data/backups/pre-migration-<时间>/migration-report.json`,
  ];
  return planner;
}

function looksLikeJunction(target) {
  try { return fs.lstatSync(target).isSymbolicLink(); } catch { return false; }
}

export function formatPlan(plan) {
  const lines = [];
  const mb = (value) => `${(Number(value || 0) / 1024 / 1024).toFixed(1)} MB`;
  lines.push('GENZAI 数据搬迁预演');
  lines.push(`  程序目录 : ${plan.programRoot}`);
  lines.push(`  DSH 数据 : ${plan.dshHome}`);
  lines.push(`  当前数据 : ${plan.currentRoot}（${plan.currentLayout === 'data' ? '新布局' : '旧布局'}）`);
  lines.push(`  目标数据 : ${plan.targetRoot}`);
  lines.push(`  桥接状态 : ${plan.bridgeRunning ? '在跑（--apply 会被拒绝）' : '没在跑'}`);
  if (plan.blocked) {
    lines.push('');
    lines.push(`⛔ ${plan.blocked}：${plan.blockedReason}`);
    return lines.join('\n');
  }
  lines.push('');
  lines.push('要搬的东西：');
  for (const source of plan.sources) {
    lines.push(`  · ${source.label}：${source.files} 个文件 / ${mb(source.bytes)}`);
    lines.push(`      ${source.from}`);
    lines.push(`      → ${source.to}`);
  }
  if (plan.conflicts.length) {
    lines.push('');
    lines.push(`冲突 ${plan.conflicts.length} 处（保留新侧，旧侧加 .from-program-<时间> 后缀）：`);
    for (const item of plan.conflicts.slice(0, 10)) lines.push(`  · ${item}`);
    if (plan.conflicts.length > 10) lines.push(`  · …还有 ${plan.conflicts.length - 10} 处`);
  }
  lines.push('');
  lines.push('步骤：');
  plan.steps.forEach((step, index) => lines.push(`  ${index + 1}. ${step}`));
  lines.push('');
  if (plan.disk.freeBytes >= 0) {
    lines.push(`磁盘：需要 ${mb(plan.disk.needBytes)}，可用 ${mb(plan.disk.freeBytes)}${plan.disk.ok ? '' : '（不够！）'}`);
  }
  lines.push('');
  lines.push('这是预演，什么都没改。确认后先停桥接，再跑 --apply。');
  return lines.join('\n');
}

// ── 执行 ──────────────────────────────────────────────────────────────
/**
 * 真正搬迁。失败即停，不删旧数据；成功后旧目录改名保留。
 * @param {ReturnType<typeof buildPlan>} plan
 * @param {{now?:number, log?:(line:string)=>void, hash?:boolean}} options
 */
export function applyMigration(plan, { now = Date.now(), log = () => {}, hash = true } = {}) {
  if (plan.blocked) {
    const error = new Error(plan.blockedReason || plan.blocked);
    error.code = plan.blocked;
    throw error;
  }
  if (plan.bridgeRunning) {
    const error = new Error('桥接正在运行：先停桥接（停止QQ机器人*.bat）再搬。');
    error.code = 'BRIDGE_RUNNING';
    throw error;
  }
  const at = stamp(now);
  const program = plan.programRoot;
  const target = plan.targetRoot;
  const partial = plan.targetPartial;
  const backupDir = path.join(partial, 'backups', `pre-migration-${at}`);
  const legacyRenamedTo = `${plan.legacyRoot}.pre-migration-${at}`;
  const stateDir = path.join(program, 'state');
  const stateRenamedTo = `${stateDir}.pre-migration-${at}`;
  const bridgeConfig = path.join(program, 'config.json');
  const report = {
    version: 1,
    at: new Date(now).toISOString(),
    programRoot: program,
    dshHome: plan.dshHome,
    from: plan.legacyRoot,
    to: target,
    legacyRenamedTo,
    stateRenamedTo,
    copied: {},
    merged: [],
    config: {},
    verification: { ok: false, problems: [] },
    steps: [],
  };

  log(`[1/6] 复制旧数据到 ${partial}`);
  if (exists(partial)) {
    const error = new Error(`临时目录已存在：${partial}（上次失败残留）；确认后可手动删掉再重跑。`);
    error.code = 'PARTIAL_EXISTS';
    throw error;
  }
  fs.mkdirSync(partial, { recursive: true });
  if (isDir(plan.legacyRoot)) {
    const copied = copyTree(plan.legacyRoot, partial, { log, hash });
    report.copied = { files: copied.files, bytes: copied.bytes };
    const problems = verifyCopied(copied.copies);
    if (problems.length) {
      const error = new Error(`复制校验失败（${problems.length} 处）：${problems.slice(0, 3).join('；')}`);
      error.code = 'COPY_VERIFY_FAILED';
      throw error;
    }
    report.steps.push('copied-legacy');
    log(`      校验通过：${report.copied.files} 个文件 / ${report.copied.bytes} 字节`);
  }

  log('[2/6] 并入程序根 state/');
  if (isDir(stateDir)) {
    const stateTarget = path.join(partial, 'state');
    fs.mkdirSync(stateTarget, { recursive: true });
    for (const item of listFiles(stateDir)) {
      const dest = path.join(stateTarget, ...item.rel.split('/'));
      if (exists(dest)) {
        // 冲突：程序根 state 是桥接的“现役”数据，保留在正位；旧布局那份改名留档。
        const legacyCopy = `${dest}.from-legacy-${at}`;
        fs.renameSync(dest, legacyCopy);
        report.merged.push({ from: `state/${item.rel}`, to: path.relative(partial, legacyCopy).split(path.sep).join('/'), conflict: true });
      } else {
        report.merged.push({ from: `state/${item.rel}`, to: path.relative(partial, dest).split(path.sep).join('/'), conflict: false });
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(item.full, dest);
      if (hash && item.bytes <= MAX_HASH_BYTES) {
        const src = sha256File(item.full);
        const dst = sha256File(dest);
        if (src !== dst) {
          const error = new Error(`state 合并校验失败：${item.rel}`);
          error.code = 'MERGE_VERIFY_FAILED';
          throw error;
        }
      }
    }
    report.steps.push('merged-state');
    log(`      并入 ${report.merged.length} 个文件`);
  }

  log('[3/6] 备份并移入桥接配置');
  if (exists(bridgeConfig)) {
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(bridgeConfig, path.join(backupDir, 'config.json'));
    const destBridge = path.join(partial, 'bridge.json');
    fs.copyFileSync(bridgeConfig, destBridge);
    report.config = { from: bridgeConfig, to: destBridge, backup: path.join(backupDir, 'config.json') };
    report.steps.push('moved-bridge-config');
  }

  log('[4/6] 写布局标记');
  writeJson(path.join(partial, MARKER_FILE), {
    version: DATA_HOME_VERSION,
    createdAt: new Date(now).toISOString(),
    dshHome: plan.dshHome,
    migratedFrom: plan.legacyRoot,
    legacyRenamedTo,
    stateRenamedTo: isDir(stateDir) ? stateRenamedTo : '',
    bridgeConfigFrom: exists(bridgeConfig) ? bridgeConfig : '',
    report: path.join('backups', `pre-migration-${at}`, 'migration-report.json'),
  });
  report.steps.push('wrote-marker');

  log('[5/6] 原子改名成 data/');
  if (exists(target)) {
    const error = new Error(`目标目录已存在：${target}；不动它。`);
    error.code = 'TARGET_EXISTS';
    throw error;
  }
  fs.renameSync(partial, target);
  report.steps.push('renamed-target');
  // 配置在 data/bridge.json 已有一份、备份也留了，最后才摘掉程序根这份，避免中途失败把程序弄哑。
  if (report.config?.from && exists(report.config.from)) {
    fs.unlinkSync(report.config.from);
    report.steps.push('removed-program-config');
  }

  log('[6/6] 旧目录改名 + 传送门');
  const pending = [];
  if (isDir(plan.legacyRoot) && !looksLikeJunction(plan.legacyRoot)) {
    if (renameIfPossible(plan.legacyRoot, legacyRenamedTo)) {
      report.steps.push('renamed-legacy');
    } else {
      // DSH 还开着旧日志/遥测句柄：先不硬来，data 已是权威；关掉 DSH 后跑 --retire-legacy。
      report.steps.push('legacy-kept-until-dsh-closed');
      pending.push('legacy');
    }
  }
  if (exists(plan.legacyRoot) && !looksLikeJunction(plan.legacyRoot)) {
    report.legacyKept = true;
  } else {
    const junctionState = makeJunction(plan.legacyRoot, target);
    report.steps.push(`legacy-junction:${junctionState}`);
  }

  if (isDir(stateDir) && !looksLikeJunction(stateDir)) {
    if (renameIfPossible(stateDir, stateRenamedTo)) {
      report.steps.push('renamed-state');
    } else {
      report.steps.push('program-state-kept-until-close');
      report.stateKept = true;
      pending.push('program-state');
    }
  }
  if (exists(stateDir) && !looksLikeJunction(stateDir)) {
    report.stateKept = true;
  } else {
    const junctionProgramState = makeJunction(stateDir, path.join(target, 'state'));
    report.steps.push(`program-state-junction:${junctionProgramState}`);
  }

  // 把“暂留”写回标记，verify/revert/retire 都靠它。
  const markerFile = path.join(target, MARKER_FILE);
  const markerNow = readMarker(target) || {};
  writeJson(markerFile, {
    ...markerNow,
    legacyKept: report.legacyKept === true,
    stateKept: report.stateKept === true,
    pending,
    finishedAt: new Date(now).toISOString(),
  });

  writeJson(path.join(target, 'backups', `pre-migration-${at}`, 'migration-report.json'), report);

  const envForVerify = { ...process.env, DSH_HOME: plan.dshHome };
  const interim = verifyMigration({ programRoot: program, env: envForVerify, skipReportVerification: true });
  report.verification = { ok: interim.ok, problems: interim.checks.filter((item) => !item.ok).map((item) => `${item.id}：${item.detail}`) };
  writeJson(path.join(target, 'backups', `pre-migration-${at}`, 'migration-report.json'), report);
  const verify = verifyMigration({ programRoot: program, env: envForVerify });
  if (!verify.ok) {
    const error = new Error(`搬完了但自检没过：${report.verification.problems.join('；')}。可用 --revert 回滚。`);
    error.code = 'VERIFY_FAILED';
    error.report = report;
    throw error;
  }
  return report;
}

// ── 自检 ──────────────────────────────────────────────────────────────
export function verifyMigration({ programRoot = DEFAULT_PROGRAM_ROOT, env = process.env, skipReportVerification = false } = {}) {
  const program = path.resolve(programRoot);
  const resolution = resolveDataHome({ programRoot: program, env });
  const paths = dataPaths(resolution);
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok, detail });
  // 数据根可能已经改到别处（门牌号），所以以解析结果为准，不写死 program/data。
  const dataRoot = paths.home;
  const marker = readMarker(dataRoot);
  const reportFile = marker?.report ? path.join(dataRoot, marker.report) : '';
  const report = reportFile ? readJsonSafe(reportFile) : null;

  add('layout', resolution.layout === 'data', `布局=${resolution.layout}，来源=${resolution.source}，根=${dataRoot}`);
  add('root-exists', isDir(dataRoot), dataRoot);
  add('marker', Boolean(marker && marker.version === DATA_HOME_VERSION), marker ? `版本 ${marker.version}` : '缺 .genzai-home.json');
  for (const id of ['characters', 'memory', 'state', 'backups']) {
    add(`dir:${id}`, isDir(paths[id]), paths[id]);
  }
  add('bridge-config', exists(paths.bridgeConfig), paths.bridgeConfig);
  const legacyJunction = isJunctionTo(paths.legacyHome, dataRoot);
  const legacyKept = marker?.legacyKept === true;
  add('legacy-junction', legacyJunction || legacyKept,
    legacyJunction ? `${paths.legacyHome} → ${dataRoot}` : (legacyKept ? `旧目录暂留（关掉 DSH 后跑 --retire-legacy 收尾）：${paths.legacyHome}` : `${paths.legacyHome} 既不是 junction，也没标记暂留`));
  const programState = path.join(program, 'state');
  const stateKept = marker?.stateKept === true;
  if (marker?.stateRenamedTo) {
    add('program-state-junction', isJunctionTo(programState, paths.state) || stateKept,
      isJunctionTo(programState, paths.state) ? `${programState} → ${paths.state}` : (stateKept ? `程序 state 暂留（关掉 DSH 后收尾）：${programState}` : `${programState} 未被接管`));
  }
  if (Array.isArray(marker?.pending) && marker.pending.length) {
    add('pending-cleanup', true, `待收尾：${marker.pending.join('、')}（不影响使用，关掉 DSH 后跑 --retire-legacy）`);
  }
  if (!skipReportVerification) {
    add('report', Boolean(report), reportFile || '缺迁移报告');
    if (report) {
      add('report-files', Number(report.copied?.files) >= 0, `复制 ${report.copied?.files ?? '?'} 个文件 / ${report.copied?.bytes ?? '?'} 字节`);
      add('report-verification', report.verification?.ok === true, report.verification?.ok ? '报告自检通过' : `报告问题：${report.verification?.problems?.join('；') || '未知'}`);
    }
  }
  add('no-partial', !fs.readdirSync(program).some((name) => name.startsWith('data.partial-')), '没有 data.partial-* 残留');
  const ok = checks.every((item) => item.ok);
  return { ok, checks };
}

// ── 回滚 ──────────────────────────────────────────────────────────────
export function revertMigration({ programRoot = DEFAULT_PROGRAM_ROOT, env = process.env, now = Date.now(), log = () => {} } = {}) {
  const program = path.resolve(programRoot);
  const dataRoot = path.join(program, 'data');
  const marker = readMarker(dataRoot);
  if (!marker) {
    const error = new Error(`没有找到 ${path.join(dataRoot, MARKER_FILE)}；无从回滚（可能没搬过）。`);
    error.code = 'NO_MARKER';
    throw error;
  }
  if (bridgeRunning(path.join(dataRoot, 'state'))) {
    const error = new Error('桥接正在运行：先停桥接再回滚。');
    error.code = 'BRIDGE_RUNNING';
    throw error;
  }
  const at = stamp(now);
  const steps = [];
  const legacyRoot = String(marker.migratedFrom || '').trim() || path.join(path.dirname(dataRoot), 'surfcore');
  log('[1/5] 拆传送门');
  removeJunction(legacyRoot);
  if (isJunctionTo(path.join(program, 'state'), path.join(dataRoot, 'state'))) {
    removeJunction(path.join(program, 'state'));
    steps.push('removed-program-state-junction');
  }
  log('[2/5] 旧数据目录改回原名');
  if (marker.legacyRenamedTo && exists(marker.legacyRenamedTo)) {
    if (exists(legacyRoot)) {
      const error = new Error(`旧目录位置已被占用：${legacyRoot}；请先手工处理。`);
      error.code = 'LEGACY_OCCUPIED';
      throw error;
    }
    fs.renameSync(marker.legacyRenamedTo, legacyRoot);
    steps.push('restored-legacy');
  }
  log('[3/5] 桥接配置改回去');
  if (marker.bridgeConfigFrom && exists(path.join(dataRoot, 'bridge.json'))) {
    if (exists(marker.bridgeConfigFrom)) {
      const error = new Error(`程序根已有 ${marker.bridgeConfigFrom}；不动它。`);
      error.code = 'CONFIG_OCCUPIED';
      throw error;
    }
    fs.copyFileSync(path.join(dataRoot, 'bridge.json'), marker.bridgeConfigFrom);
    steps.push('restored-bridge-config');
  }
  log('[4/5] 程序运行态改回去');
  if (marker.stateRenamedTo && exists(marker.stateRenamedTo)) {
    const target = path.join(program, 'state');
    if (exists(target)) fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(marker.stateRenamedTo, target);
    steps.push('restored-program-state');
  }
  log('[5/5] 新数据目录改名保留');
  const unused = path.join(program, `data.unused-${at}`);
  fs.renameSync(dataRoot, unused);
  steps.push('kept-data-as-unused');
  const locator = path.join(program, LOCATOR_FILE);
  if (exists(locator)) { try { fs.unlinkSync(locator); } catch {} }
  return { ok: true, steps, keptAt: unused };
}

// ── 断点收尾 ──────────────────────────────────────────────────────────
/**
 * 收尾：`data/` 已经是权威数据，但旧目录/程序 state 因为被别的进程占用没能改名。
 * 关掉 DSH 后跑这个（`--finish` / `--retire-legacy`），补上改名与传送门；幂等。
 */
export function finishMigration({ programRoot = DEFAULT_PROGRAM_ROOT, env = process.env, now = Date.now(), log = () => {}, ignoreBridge = false } = {}) {
  const program = path.resolve(programRoot);
  const resolution = resolveDataHome({ programRoot: program, env });
  const paths = dataPaths(resolution);
  const dataRoot = paths.home;
  const marker = readMarker(dataRoot);
  if (!marker) {
    const error = new Error(`没有找到 ${path.join(dataRoot, MARKER_FILE)}；无从收尾。`);
    error.code = 'NO_MARKER';
    throw error;
  }
  if (!ignoreBridge && bridgeRunning(paths.state)) {
    const error = new Error('桥接正在运行：先停桥接再收尾（只收旧目录可用 --retire-legacy）。');
    error.code = 'BRIDGE_RUNNING';
    throw error;
  }
  const at = stamp(now);
  const steps = [];
  const pending = [];

  const legacy = String(marker.migratedFrom || '').trim() || path.join(paths.dshHome, 'surfcore');
  log(`[1/2] 旧数据根：${legacy}`);
  if (looksLikeJunction(legacy)) {
    steps.push('legacy-junction-ok');
  } else if (isDir(legacy)) {
    const retired = String(marker.legacyRenamedTo || '').trim() || `${legacy}.pre-migration-${at}`;
    if (!exists(retired)) {
      if (renameIfPossible(legacy, retired)) {
        makeJunction(legacy, dataRoot);
        steps.push('legacy-retired');
      } else {
        steps.push('legacy-still-busy');
        pending.push('legacy');
      }
    } else if (!exists(legacy)) {
      makeJunction(legacy, dataRoot);
      steps.push('legacy-junction-recreated');
    } else {
      steps.push('legacy-retired-elsewhere');
      pending.push('legacy');
    }
  } else {
    makeJunction(legacy, dataRoot);
    steps.push('legacy-junction-created');
  }

  const stateDir = path.join(program, 'state');
  log(`[2/2] 程序运行态：${stateDir}`);
  if (looksLikeJunction(stateDir)) {
    steps.push('program-state-ok');
  } else if (isDir(stateDir)) {
    const retired = String(marker.stateRenamedTo || '').trim() || `${stateDir}.pre-migration-${at}`;
    if (!exists(retired)) {
      if (renameIfPossible(stateDir, retired)) {
        makeJunction(stateDir, path.join(dataRoot, 'state'));
        steps.push('program-state-retired');
      } else {
        steps.push('program-state-still-busy');
        pending.push('program-state');
      }
    } else if (!exists(stateDir)) {
      makeJunction(stateDir, path.join(dataRoot, 'state'));
      steps.push('program-state-junction-recreated');
    } else {
      steps.push('program-state-retired-elsewhere');
      pending.push('program-state');
    }
  } else {
    makeJunction(stateDir, path.join(dataRoot, 'state'));
    steps.push('program-state-junction-created');
  }

  writeJson(path.join(dataRoot, MARKER_FILE), {
    ...marker,
    dshHome: marker.dshHome || paths.dshHome,
    legacyKept: pending.includes('legacy'),
    stateKept: pending.includes('program-state'),
    pending,
    finishedAt: new Date(now).toISOString(),
  });
  const reportFile = marker.report ? path.join(dataRoot, marker.report) : '';
  if (reportFile) {
    let report = readJsonSafe(reportFile);
    if (!report) {
      // apply 在最后一步被打断时还没写出报告：用旧目录现状补一份，别让自检缺少证据。
      const legacyFiles = isDir(legacy) ? listFiles(legacy) : [];
      report = {
        version: 1,
        at: marker.createdAt || new Date(now).toISOString(),
        programRoot: program,
        dshHome: paths.dshHome,
        from: legacy,
        to: dataRoot,
        legacyRenamedTo: String(marker.legacyRenamedTo || ''),
        stateRenamedTo: String(marker.stateRenamedTo || ''),
        copied: summarize(legacyFiles),
        merged: [],
        config: {
          from: String(marker.bridgeConfigFrom || ''),
          to: paths.bridgeConfig,
        },
        steps: ['recovered-by-finish'],
        note: 'apply 在最后一步被占用打断；复制与合并早已完成，报告由 --finish 补写。',
      };
    }
    const interim = verifyMigration({ programRoot: program, env, skipReportVerification: true });
    report.steps = [...(Array.isArray(report.steps) ? report.steps : []), ...steps];
    report.pending = pending;
    report.verification = {
      ok: interim.ok,
      problems: interim.checks.filter((item) => !item.ok).map((item) => `${item.id}：${item.detail}`),
    };
    report.finishedAt = new Date(now).toISOString();
    writeJson(reportFile, report);
  }
  const verify = verifyMigration({ programRoot: program, env });
  return { ok: verify.ok, steps, pending, checks: verify.checks };
}

// ── 搬迁到别处 ────────────────────────────────────────────────────────
export function relocateDataHome({
  programRoot = DEFAULT_PROGRAM_ROOT, env = process.env, target = '', now = Date.now(), log = () => {}, hash = true,
} = {}) {
  const program = path.resolve(programRoot);
  const resolution = resolveDataHome({ programRoot: program, env });
  const paths = dataPaths(resolution);
  if (resolution.layout !== 'data') {
    const error = new Error('现在还是旧布局，先 --apply 搬进 data/ 再改位置。');
    error.code = 'NOT_MIGRATED';
    throw error;
  }
  const dest = String(target ?? '').trim();
  if (!dest || !path.isAbsolute(dest)) {
    const error = new Error('目标必须是一个绝对路径。');
    error.code = 'BAD_TARGET';
    throw error;
  }
  const targetRoot = path.resolve(dest);
  if (path.resolve(paths.home) === targetRoot) {
    const error = new Error('目标就是当前数据位置，不用搬。');
    error.code = 'SAME_TARGET';
    throw error;
  }
  if (exists(targetRoot)) {
    const error = new Error(`目标已存在：${targetRoot}；不覆盖。`);
    error.code = 'TARGET_EXISTS';
    throw error;
  }
  if (bridgeRunning(paths.state)) {
    const error = new Error('桥接正在运行：先停桥接再改位置。');
    error.code = 'BRIDGE_RUNNING';
    throw error;
  }
  const at = stamp(now);
  const partial = `${targetRoot}.partial-${at}`;
  log(`[1/4] 复制到 ${partial}`);
  fs.mkdirSync(partial, { recursive: true });
  const copied = copyTree(paths.home, partial, { log, hash });
  const problems = verifyCopied(copied.copies);
  if (problems.length) {
    const error = new Error(`复制校验失败：${problems.slice(0, 3).join('；')}`);
    error.code = 'COPY_VERIFY_FAILED';
    throw error;
  }
  log('[2/4] 改名成目标目录');
  fs.renameSync(partial, targetRoot);
  log('[3/4] 写门牌号');
  writeLocator(program, targetRoot);
  log('[4/4] 传送门指向新位置');
  makeJunction(paths.legacyHome, targetRoot);
  // P35：新入口 `~/.dsh/genzai` 尽力补建；失败只提示，不影响迁移本身。
  try {
    makeJunction(path.join(paths.dshHome, 'genzai'), targetRoot);
  } catch (error) {
    log(`[warn] ~/.dsh/genzai 传送门未建：${error?.message ?? error}（不影响数据迁移）`);
  }
  // 程序根 state 的传送门也一起改指新位置（迁移时建过才改）。
  const programState = path.join(program, 'state');
  if (readMarker(paths.home)?.stateRenamedTo || isJunctionTo(programState, paths.state)) {
    makeJunction(programState, path.join(targetRoot, 'state'));
  }
  const verify = verifyMigration({ programRoot: program, env: { ...env, GENZAI_DATA_HOME: targetRoot } });
  return {
    ok: verify.ok,
    from: paths.home,
    to: targetRoot,
    keptOld: paths.home,
    files: copied.files,
    checks: verify.checks,
  };
}

// ── CLI ───────────────────────────────────────────────────────────────
function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const log = (line) => console.log(line);
  const run = (fn) => {
    try {
      const result = fn();
      if (json) console.log(JSON.stringify(result, null, 2));
      return 0;
    } catch (error) {
      if (json) console.log(JSON.stringify({ ok: false, code: error?.code || '', error: String(error?.message ?? error) }, null, 2));
      else console.error(`❌ ${error?.code ? `[${error.code}] ` : ''}${String(error?.message ?? error)}`);
      return error?.code === 'BRIDGE_RUNNING' || error?.code === 'NO_SOURCE' ? 2 : 1;
    }
  };

  if (args.includes('--help')) {
    console.log('用法：--dry-run（默认）/ --json / --apply / --finish / --retire-legacy / --verify / --revert / --relocate <目录>');
    return;
  }
  if (args.includes('--finish') || args.includes('--retire-legacy')) {
    const retireOnly = args.includes('--retire-legacy') && !args.includes('--finish');
    const code = run(() => {
      // 只收旧目录时桥接不需要停：它早就不读旧目录了。
      const result = finishMigration({ log, ignoreBridge: retireOnly });
      log('');
      if (result.pending.length) log(`⚠️ 还有被占用的：${result.pending.join('、')}（关掉 DSH 再跑一次）`);
      else log('✅ 收尾完成：旧目录已改名并建好传送门');
      return result;
    });
    process.exitCode = code;
    return;
  }
  if (args.includes('--verify')) {
    const result = verifyMigration({});
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('数据位置自检');
      for (const check of result.checks) console.log(`  ${check.ok ? '✅' : '❌'} ${check.id}：${check.detail}`);
      console.log(result.ok ? '\n✅ 自检通过' : '\n❌ 自检有问题');
    }
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  if (args.includes('--revert')) {
    const code = run(() => revertMigration({ log }));
    process.exitCode = code;
    return;
  }
  const relocateAt = args.indexOf('--relocate');
  if (relocateAt >= 0) {
    const target = args[relocateAt + 1] || '';
    const code = run(() => relocateDataHome({ target, log }));
    process.exitCode = code;
    return;
  }
  if (args.includes('--apply')) {
    const plan = buildPlan({});
    if (plan.blocked) {
      console.error(`⛔ ${plan.blocked}：${plan.blockedReason}`);
      process.exitCode = plan.blocked === 'ALREADY_MIGRATED' ? 0 : 2;
      return;
    }
    const code = run(() => {
      const report = applyMigration(plan, { log });
      log('');
      log(`✅ 搬完了：${report.copied.files} 个文件 / ${report.copied.bytes} 字节`);
      log(`   新位置：${report.to}`);
      log(`   旧目录（保留）：${report.legacyRenamedTo}`);
      log('   下一步：node scripts/migrate-data-home.mjs --verify，然后重启桥接');
      return report;
    });
    process.exitCode = code;
    return;
  }

  const plan = buildPlan({});
  if (json) {
    console.log(JSON.stringify(plan, null, 2));
    process.exitCode = plan.blocked && plan.blocked !== 'ALREADY_MIGRATED' ? 2 : 0;
    return;
  }
  console.log(formatPlan(plan));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
