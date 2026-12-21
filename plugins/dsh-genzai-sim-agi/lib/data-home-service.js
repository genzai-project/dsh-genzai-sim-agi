/**
 * @file lib/data-home-service.js
 * @role 数据位置卡的服务：状态（在哪/来源/可写/大小/可重建）、打开文件夹、清理可重建、搬迁/收尾（子进程）
 * @exports createDataHomeService, CACHE_ITEMS
 * @depends ./paths.js、../../../src/data-home.js、../../../scripts/migrate-data-home.mjs
 * @note 读只读；写只碰白名单里的可重建项和搬迁脚本，绝不删 characters/memory/state/backups。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DATA_HOME, DSH_HOME, QQBOT_ROOT, findNodeExe,
} from './paths.js';
import { readMarker, readLocator, probeWritable, LOCATOR_FILE } from '../../../src/data-home.js';
import { finishMigration, verifyMigration } from '../../../scripts/migrate-data-home.mjs';

/** 可重建项：删了会自己长回来（或下次用到时重新下载），不碰任何个人数据。 */
export const CACHE_ITEMS = Object.freeze([
  { id: 'runtime', label: 'Electron 运行时', rel: ['runtime'], hint: '桌宠用的浏览器内核；下次装桌宠会重新下载' },
  { id: 'pet-app', label: '桌宠程序', rel: ['pet', 'app'], hint: '只删程序本体；聊天/语音/配置留在 data/pet' },
  { id: 'ffmpeg', label: 'B站 ffmpeg', rel: ['bili', 'bin'], hint: 'B站抽帧/语音转码用；下次用到会重新下载' },
  { id: 'staging', label: '更新暂存', rel: ['staging'], hint: '没装完的更新包' },
  { id: 'updates-applied', label: '更新记录缓存', rel: ['updates-applied'], hint: '已应用更新的记录' },
  { id: 'model-catalog', label: '模型目录缓存', rel: ['model-catalog-cache.json'], hint: 'DSH 模型列表缓存，会重新拉' },
]);

const MAX_WALK_FILES = 20000;
const MAX_WALK_DEPTH = 6;

function exists(target) {
  try { fs.lstatSync(target); return true; } catch { return false; }
}

function sizeOf(target) {
  let files = 0;
  let bytes = 0;
  const walk = (dir, depth) => {
    if (depth > MAX_WALK_DEPTH || files >= MAX_WALK_FILES) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files >= MAX_WALK_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!entry.isFile()) continue;
      try { bytes += fs.statSync(full).size; files += 1; } catch {}
    }
  };
  try {
    const st = fs.statSync(target);
    if (st.isFile()) return { files: 1, bytes: st.size };
    walk(target, 0);
  } catch {}
  return { files, bytes };
}

function bridgeRunning(stateDir) {
  return exists(path.join(stateDir, 'bridge.lock'));
}

function inside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function createDataHomeService({
  dataHome = DATA_HOME,
  programRoot = QQBOT_ROOT,
  dshHome = DSH_HOME,
  log = () => {},
  spawnImpl = spawn,
  now = () => Date.now(),
} = {}) {
  const scriptPath = path.join(programRoot, 'scripts', 'migrate-data-home.mjs');
  const nodeExe = (() => { try { return findNodeExe() || process.execPath; } catch { return process.execPath; } })();
  let job = null;

  function stateDir() {
    return path.join(dataHome, 'state');
  }

  function marker() {
    return readMarker(dataHome);
  }

  function cacheEntries() {
    return CACHE_ITEMS.map((item) => {
      const target = path.join(dataHome, ...item.rel);
      const info = exists(target) ? sizeOf(target) : { files: 0, bytes: 0 };
      return { id: item.id, label: item.label, hint: item.hint, path: target, exists: exists(target), ...info };
    });
  }

  function status() {
    const markerNow = marker();
    const total = sizeOf(dataHome);
    const locator = readLocator(programRoot) || '';
    const layout = markerNow ? 'data' : 'legacy';
    const source = markerNow ? (locator ? 'locator' : 'marker') : 'legacy';
    return {
      ok: true,
      root: dataHome,
      programRoot,
      dshHome,
      source,
      layout,
      version: Number(markerNow?.version) || 0,
      migratedFrom: String(markerNow?.migratedFrom ?? ''),
      legacyKept: markerNow?.legacyKept === true,
      stateKept: markerNow?.stateKept === true,
      pending: Array.isArray(markerNow?.pending) ? markerNow.pending : [],
      writable: probeWritable(dataHome, { write: false }),
      bridgeRunning: bridgeRunning(stateDir()) || bridgeRunning(path.join(programRoot, 'state')),
      locator,
      locatorFile: path.join(programRoot, LOCATOR_FILE),
      markerFile: path.join(dataHome, '.genzai-home.json'),
      total,
      cache: cacheEntries(),
      job: job ? { ...job } : null,
      generatedAt: new Date(now()).toISOString(),
    };
  }

  function cleanCache(ids) {
    const wanted = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : new Set(CACHE_ITEMS.map((item) => item.id));
    const removed = [];
    const skipped = [];
    let freed = 0;
    for (const item of CACHE_ITEMS) {
      if (!wanted.has(item.id)) continue;
      const target = path.join(dataHome, ...item.rel);
      if (!inside(dataHome, target)) { skipped.push({ id: item.id, reason: '越界' }); continue; }
      if (!exists(target)) { skipped.push({ id: item.id, reason: '本来就没有' }); continue; }
      const info = sizeOf(target);
      try {
        fs.rmSync(target, { recursive: true, force: true });
        freed += info.bytes;
        removed.push({ id: item.id, label: item.label, bytes: info.bytes, files: info.files });
        log(`[data-home] 已清理可重建项 ${item.id}（${info.files} 文件 / ${info.bytes} 字节）`);
      } catch (error) {
        skipped.push({ id: item.id, reason: String(error?.message ?? error) });
      }
    }
    return { ok: true, removed, skipped, freed };
  }

  async function verify() {
    try {
      const result = verifyMigration({ programRoot, env: { ...process.env, DSH_HOME: dshHome } });
      return { ok: result.ok !== false, ...result };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error), checks: [] };
    }
  }

  function runJob(kind, args) {
    if (job?.running) return { ok: false, code: 'JOB_RUNNING', error: '已经有一个搬迁/收尾任务在跑', hint: '等它结束或看状态' };
    if (!fs.existsSync(scriptPath)) return { ok: false, code: 'NO_SCRIPT', error: `找不到搬迁器：${scriptPath}` };
    const id = `${kind}-${now()}`;
    job = { id, kind, running: true, startedAt: new Date(now()).toISOString(), finishedAt: '', code: null, output: '', error: '' };
    let child;
    try {
      child = spawnImpl(nodeExe, [scriptPath, ...args], {
        cwd: programRoot,
        env: { ...process.env, DSH_HOME: dshHome },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      job = { ...job, running: false, code: -1, error: String(error?.message ?? error) };
      return { ok: false, code: 'SPAWN_FAILED', error: job.error };
    }
    const append = (chunk) => {
      const text = String(chunk ?? '');
      job.output = `${job.output}${text}`.slice(-4000);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (error) => { job.error = String(error?.message ?? error); });
    child.on('close', (code) => {
      job = { ...job, running: false, code, finishedAt: new Date(now()).toISOString() };
      log(`[data-home] ${kind} 结束（exit ${code}）`);
    });
    return { ok: true, job: { ...job } };
  }

  function relocate(target) {
    const dest = String(target ?? '').trim();
    if (!dest || !path.isAbsolute(dest)) return { ok: false, code: 'BAD_TARGET', error: '目标必须是绝对路径', hint: '点「选择文件夹」或粘贴完整路径' };
    if (path.resolve(dest) === path.resolve(dataHome)) return { ok: false, code: 'SAME_TARGET', error: '目标就是当前数据位置' };
    return runJob('relocate', ['--relocate', dest]);
  }

  function retireLegacy() {
    if (bridgeRunning(stateDir())) {
      // 只收旧目录不需要桥接停；脚本里 --retire-legacy 已经允许。
    }
    try {
      const result = finishMigration({ programRoot, env: { ...process.env, DSH_HOME: dshHome }, log, ignoreBridge: true });
      return { ok: result.ok !== false, ...result };
    } catch (error) {
      return { ok: false, code: error?.code || 'RETIRE_FAILED', error: String(error?.message ?? error) };
    }
  }

  function openFolder() {
    if (process.platform !== 'win32') return { ok: false, error: '只有 Windows 支持打开文件夹' };
    try {
      spawnImpl('explorer.exe', [dataHome], { detached: true, stdio: 'ignore' }).unref?.();
      return { ok: true, path: dataHome };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  return { status, cleanCache, verify, relocate, retireLegacy, openFolder, job: () => (job ? { ...job } : null), cacheEntries };
}
