#!/usr/bin/env node
/**
 * 清理测试残留进真实 data/ 的用量/额度/密钥元数据。
 *
 * 背景（2026-11-22）：P16 数据迁移早期（00:10–00:15）有几个测试在隔离修复前跑到了真实 data/，
 * 留下 6 个假会话（qq-1 / bili-whale-char-1 / bili-child-1 / slang-1 /
 * genzai-main-char-1 / genzai-work-char-1）、测试额度、临时 routeFile 和占位 key。
 * 结果：开关全关，页面却显示今天有 574 万 token 用量。
 *
 * 用法：
 *   node scripts/clean-test-artifacts.mjs            # 预览（默认）
 *   node scripts/clean-test-artifacts.mjs --apply    # 先备份 data/backups/test-artifact-cleanup-<ts>/
 *   node scripts/clean-test-artifacts.mjs --check    # 有残留 exit 1
 *   node scripts/clean-test-artifacts.mjs --data-home <dir>
 *
 * 只删已知测试夹具，不碰真实会话；额度从 token-alert.json 的快照恢复（它是测试写坏前的限额快照）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataHome } from '../src/data-home.js';

export const FIXTURE_SESSION_IDS = Object.freeze([
  'qq-1',
  'bili-whale-char-1',
  'bili-child-1',
  'slang-1',
  'genzai-main-char-1',
  'genzai-work-char-1',
]);

const SCOPES = ['main', 'qq', 'bili', 'work', 'other'];
const LIMIT_SCOPES = [...SCOPES, 'total'];
const ZERO = () => ({ cost: 0, tokens: 0 });

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** 从剩余会话重算当日分类（只按 dayTokens/dayCost，不把历史累计算进今天）。 */
export function recomputeCategories(sessions = {}) {
  const categories = Object.fromEntries(SCOPES.map((scope) => [scope, ZERO()]));
  for (const [id, item] of Object.entries(sessions)) {
    if (FIXTURE_SESSION_IDS.includes(id)) continue;
    const scope = SCOPES.includes(item?.category) ? item.category : 'other';
    const tokens = Number(item?.dayTokens) || 0;
    const cost = Number(item?.dayCost) || 0;
    if (tokens > 0) categories[scope].tokens += tokens;
    if (cost > 0) categories[scope].cost += cost;
  }
  return categories;
}

/** 清理 state；返回 {state, removed, changed}。 */
export function cleanUsageState(state, now = Date.now()) {
  if (!isPlainObject(state) || !isPlainObject(state.sessions)) return { state, removed: [], changed: false };
  const removed = [];
  const sessions = {};
  for (const [id, item] of Object.entries(state.sessions)) {
    if (FIXTURE_SESSION_IDS.includes(id)) { removed.push(id); continue; }
    sessions[id] = item;
  }
  const categories = recomputeCategories(sessions);
  const changed = removed.length > 0 || JSON.stringify(categories) !== JSON.stringify(state.categories);
  if (!changed) return { state, removed, changed: false };
  return { state: { ...state, sessions, categories, updatedAt: now }, removed, changed: true };
}

function categoryFields(value) {
  const out = {};
  for (const scope of [...SCOPES, 'total']) {
    if (isPlainObject(value?.[scope])) out[scope] = value[scope];
  }
  return out;
}

/** 清理 daily 快照：分类按 state 重算；会话表去掉夹具。 */
export function cleanDaily(daily, state, now = Date.now()) {
  if (!isPlainObject(daily)) return { daily, changed: false };
  const sessions = Object.fromEntries(Object.entries(daily.sessions ?? {})
    .filter(([id]) => !FIXTURE_SESSION_IDS.includes(id)));
  const categories = isPlainObject(state?.categories) ? state.categories : Object.fromEntries(SCOPES.map((s) => [s, ZERO()]));
  const next = { day: String(daily.day ?? state?.day ?? ''), at: now, source: 'surfcore-plugin', sessions };
  let total = ZERO();
  for (const scope of SCOPES) {
    const item = categories[scope] ?? ZERO();
    if (Number(item.tokens) > 0 || Number(item.cost) > 0) next[scope] = { cost: Number(item.cost) || 0, tokens: Number(item.tokens) || 0 };
    total = { cost: total.cost + (Number(item.cost) || 0), tokens: total.tokens + (Number(item.tokens) || 0) };
  }
  if (total.tokens > 0 || total.cost > 0) next.total = total;
  const changed = JSON.stringify(categoryFields(next)) !== JSON.stringify(categoryFields(daily))
    || Object.keys(sessions).length !== Object.keys(daily.sessions ?? {}).length;
  return changed ? { daily: next, changed: true } : { daily, changed: false };
}

function normalizeLimits(raw) {
  if (!isPlainObject(raw)) return null;
  const limits = {};
  for (const scope of LIMIT_SCOPES) {
    const item = raw[scope];
    if (!isPlainObject(item)) return null;
    limits[scope] = {
      cny: Number.isFinite(Number(item.cny)) && item.cny != null ? Number(item.cny) : null,
      tokens: Number.isFinite(Number(item.tokens)) && item.tokens != null ? Number(item.tokens) : null,
    };
  }
  return limits;
}

/** 额度：优先用 token-alert.json 里的限额快照（测试写坏前的真实值）。 */
export function cleanBudget(budget, alert, now = Date.now()) {
  const limits = normalizeLimits(alert?.limits);
  if (!limits) return { budget, changed: false };
  if (JSON.stringify(limits) === JSON.stringify(budget?.limits)) return { budget, changed: false };
  const next = { version: 1, updatedAt: now, limits };
  return { budget: next, changed: true };
}

/** 占位 key（sk-system-xxx / sk-by-system-xxx）不是真实凭据，清掉。 */
export function cleanModelKeys(keys) {
  if (!isPlainObject(keys) || !isPlainObject(keys.bySystem)) return { keys, changed: false };
  const bySystem = {};
  let changed = false;
  for (const [system, item] of Object.entries(keys.bySystem)) {
    const key = String(item?.key ?? '');
    if (/^sk-(?:by-)?system-/i.test(key)) { changed = true; continue; }
    bySystem[system] = item;
  }
  return { keys: { ...keys, bySystem }, changed };
}

/** 修复 token-keys.json 的测试残留：临时 routeFile、模式与 config 不一致。 */
export function cleanTokenKeys(meta, { routeFile = '', models = {} } = {}) {
  if (!isPlainObject(meta)) return { meta, changed: false };
  const next = { ...meta, systems: { ...(meta.systems ?? {}) } };
  let changed = false;
  const currentRoute = String(next.routeFile ?? '');
  const wantedRoute = routeFile || '';
  const currentExists = currentRoute ? fs.existsSync(currentRoute) : false;
  if (wantedRoute && currentRoute !== wantedRoute) { next.routeFile = wantedRoute; changed = true; }
  else if (!wantedRoute && currentRoute && !currentExists) { next.routeFile = ''; changed = true; }
  if (next.routeAppliedAt !== 0) { next.routeAppliedAt = 0; changed = true; }
  for (const system of ['main', 'qq', 'bili', 'work']) {
    const state = { mode: 'default', previousModel: '', lastTest: null, ...(next.systems[system] ?? {}) };
    const wanted = String(models[system] ?? '').startsWith(`genzai-${system}/`) ? 'route' : 'default';
    if (state.mode !== wanted) { state.mode = wanted; changed = true; }
    if (state.previousModel !== '') { state.previousModel = ''; changed = true; }
    next.systems[system] = state;
  }
  return { meta: next, changed };
}

function findActiveProfile(dshHome) {
  let names = [];
  try { names = fs.readdirSync(path.join(dshHome, 'profiles'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
  catch { return ''; }
  for (const name of names) {
    const file = path.join(dshHome, 'profiles', name, 'cordis.patch.yml');
    try {
      if (fs.readFileSync(file, 'utf8').includes('genzai subsystem routes BEGIN')) return file;
    } catch {}
  }
  return '';
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function backupFiles(home, files) {
  const dir = path.join(home, 'backups', `test-artifact-cleanup-${stamp()}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, file] of files) {
    if (!fs.existsSync(file)) continue;
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.copyFileSync(file, path.join(dir, name));
  }
  return dir;
}

/** 对所有文件做一遍；返回每个文件的 changed/removed，便于测试与 CLI 复用。 */
export function cleanDataHome({ dataHome, dshHome = '', apply = false, now = Date.now() }) {
  const home = String(dataHome ?? '').trim();
  if (!home) throw new Error('缺少 dataHome');
  const stateFile = path.join(home, 'token-usage-state.json');
  const dailyFile = path.join(home, 'token-usage-daily.json');
  const budgetFile = path.join(home, 'token-budget.json');
  const alertFile = path.join(home, 'token-alert.json');
  const metaFile = path.join(home, 'token-keys.json');
  const modelKeysFile = path.join(home, 'model-keys.json');
  const bridgeFile = path.join(home, 'bridge.json');

  const state0 = readJson(stateFile, null);
  const daily0 = readJson(dailyFile, null);
  const budget0 = readJson(budgetFile, null);
  const alert0 = readJson(alertFile, null);
  const meta0 = readJson(metaFile, null);
  const keys0 = readJson(modelKeysFile, null);
  const bridge = readJson(bridgeFile, {}) ?? {};
  const models = Object.fromEntries(['main', 'qq', 'bili', 'work']
    .map((id) => [id, bridge?.subsystems?.[id]?.model]));

  const stateResult = cleanUsageState(state0, now);
  const dailyResult = cleanDaily(daily0, stateResult.state, now);
  const budgetResult = cleanBudget(budget0, alert0, now);
  const keysResult = cleanModelKeys(keys0);
  const metaResult = cleanTokenKeys(meta0, {
    routeFile: findActiveProfile(dshHome || path.join(os.homedir(), '.dsh')),
    models,
  });

  const changes = {
    state: stateResult.changed,
    daily: dailyResult.changed,
    budget: budgetResult.changed,
    modelKeys: keysResult.changed,
    tokenKeys: metaResult.changed,
    alert: Boolean(alert0),
  };
  const changed = Object.values(changes).some(Boolean);
  if (!changed) return { ok: true, home, changed: false, changes, removed: [], backup: '' };

  let backup = '';
  if (apply) {
    backup = backupFiles(home, [
      ['token-usage-state.json', stateFile],
      ['token-usage-daily.json', dailyFile],
      ['token-budget.json', budgetFile],
      ['token-alert.json', alertFile],
      ['token-keys.json', metaFile],
      ['model-keys.json', modelKeysFile],
    ]);
    if (stateResult.changed) writeJson(stateFile, stateResult.state);
    if (dailyResult.changed) writeJson(dailyFile, dailyResult.daily);
    if (budgetResult.changed) writeJson(budgetFile, budgetResult.budget);
    if (keysResult.changed) writeJson(modelKeysFile, keysResult.keys);
    if (metaResult.changed) writeJson(metaFile, metaResult.meta);
    if (alert0) { try { fs.unlinkSync(alertFile); } catch {} }
  }
  return { ok: true, home, changed: true, changes, removed: stateResult.removed, backup };
}

function runCli() {
  const args = process.argv.slice(2);
  const has = (flag) => args.includes(flag);
  const valueOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? String(args[i + 1] ?? '') : '';
  };
  if (has('--help') || has('-h')) {
    console.log('用法：node scripts/clean-test-artifacts.mjs [--apply|--check] [--data-home <dir>] [--json]');
    return 0;
  }
  const apply = has('--apply');
  const check = has('--check');
  const explicit = valueOf('--data-home');
  const dataHome = explicit || resolveDataHome().home;
  const result = cleanDataHome({ dataHome, dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), apply });
  if (has('--json')) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (!result.changed) {
    console.log(`没有测试残留：${result.home}`);
  } else if (apply) {
    console.log(`✅ 已清理：${result.home}`);
    console.log(`   移除假会话：${result.removed.join('、') || '无'}`);
    console.log(`   改动：${Object.entries(result.changes).filter(([, v]) => v).map(([k]) => k).join('、')}`);
    if (result.backup) console.log(`   备份：${result.backup}`);
    console.log('   需要重启 DSH 让插件重新加载干净的用量状态。');
  } else {
    console.log(`⚠️ 有测试残留：${result.home}`);
    console.log(`   将移除：${result.removed.join('、') || '无'}`);
    console.log(`   将改动：${Object.entries(result.changes).filter(([, v]) => v).map(([k]) => k).join('、')}`);
    console.log('   确认后加 --apply（会先备份）。');
  }
  return check && !apply && result.changed ? 1 : 0;
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exit(runCli());
