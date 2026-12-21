/**
 * @file lib/capabilities/service.js
 * @role P76-S2 宿主能力内核服务：发现/健康/路由/估价→原子占额→调用→结算/释放/超额/取消/超时/恢复 + 主人控制面数据。
 * @exports createCapabilityService, capabilityDomainError
 * @note 单进程单写者：只有本服务写 `<DATA_HOME>/capabilities/`。不落 prompt 正文/媒体正文/密钥；错误统一脱敏。
 *       真实付费调用只发生在适配器 execute 钩子；S2 生产发现里只有永远 unavailable 的示例适配器，测试用假适配器注入。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import {
  MODEL_CAPABILITIES, CAPABILITY_LABELS, CAPABILITY_MODES, ORIGINS, GRANT_DEFAULT_TTL_MS, GRANT_MAX_TTL_MS, MAX_MICROS, isKnownErrorCode,
} from '../../../../src/capabilities/constants.js';
import {
  makeError, errorEnvelope, successEnvelope, normalizeHookError, validateResult, sanitizeText, truncate,
} from '../../../../src/capabilities/result.js';
import { validateToolArgs, canonicalJson, isPlainObject, validateMediaInput } from '../../../../src/capabilities/params.js';
import { routeCapability, guardDecision, grantProblem, sortCandidates, modelFor } from '../../../../src/capabilities/router.js';
import { createRegistry } from '../../../../src/capabilities/registry.js';
import { formatCapabilityCards } from '../../../../src/capabilities/cards.js';
import { evaluateHealth, priceHealth, healthReasonsText } from '../../../../src/capabilities/health.js';
import {
  tzCalendarKeys, defaultBudget, defaultPreferences, normalizePreferences, validateBudgetDoc, validatePreferencesDoc,
  replayLedger, budgetView, planHold, planSettle, planRelease, planAdjust, taskCurrentSettled, selectGrant, GRANT_DEFAULT_TTL_MS as GTTL,
} from '../../../../src/capabilities/budget.js';
import { discoverBuiltinAdapters } from './loader.js';
import { createCapabilityStore, sleepMs } from './store.js';
import { adapterIdForDshModel, providerKind } from './text-dsh.js';
import { DEFAULT_LAUNCHER_CONFIG, normalizeLauncherConfig, validateLauncherConfig } from './text-launcher.js';
import { canonicalTextProvider } from '../../../../src/capabilities/text-providers.js';

const TERMINAL_STATES = Object.freeze(['succeeded', 'failed', 'cancelled', 'unknown']);
function isTerminal(state) { return TERMINAL_STATES.includes(state); }
function isPending(task) { return Boolean(task) && !isTerminal(task.state); }
function sha256(text) { return createHash('sha256').update(String(text)).digest('hex'); }
function nowIso(ms) { return new Date(ms).toISOString(); }
function safeTaskId() {
  let s = '';
  while (s.length < 20) s += randomBytes(8).toString('base64url').replace(/[^A-Za-z0-9_-]/g, '');
  return `cap_${s.slice(0, 20)}`;
}
function safeHoldId() { return `hold_${randomBytes(12).toString('hex')}`; }
function safeGrantId() { return `grant_${randomBytes(12).toString('hex')}`; }

/** 供测试/路由判断用的带 code 的错误对象（不用于对外直接输出）。 */
export function capabilityDomainError(code, message = '', details = undefined) {
  const error = new Error(message || code);
  error.code = code;
  if (details) error.details = details;
  return error;
}

export function createCapabilityService(options = {}) {
  const {
    dataHome, repoRoot, adapters: injectedAdapters, rejected: injectedRejected,
    now = () => Date.now(), tzOffsetMinutes = 480, pluginLog = () => {}, version = '',
    autoTick = true, tickIntervalMs = 25, defaultTaskTimeoutMs = 120_000, pollIntervalMs = 25,
    loadBuiltin = true, importHook, adapterHooks = null, beforeRun = null, validateTextAssignments = null,
    declaredSources = null,
  } = options;
  if (!dataHome) throw new Error('createCapabilityService: 缺少 dataHome');
  const store = createCapabilityStore({ dataHome, now });
  const log = (message, detail = '') => { try { pluginLog(`[capabilities] ${message}${detail ? ` ${detail}` : ''}`); } catch {} };
  const tz = tzOffsetMinutes;
  const keysAt = (ms) => tzCalendarKeys(ms, tz);

  let registry = null;
  let initPromise = null;
  let closed = false;
  let timer = null;
  const busyTasks = new Set();
  const healthCache = new Map();
  let mutex = Promise.resolve();
  let lastRecovery = null;

  function withMutex(fn) {
    const run = mutex.then(fn, fn);
    mutex = run.then(() => undefined, () => undefined);
    return run;
  }
  async function critical(fn) {
    return withMutex(async () => {
      await store.acquireLock();
      try { return await fn(); } finally { store.releaseLock(); }
    });
  }

  // ── 钩子/上下文工具 ────────────────────────────────────────────────────────
  // P76-S2 G2：credentials.resolve 可能是同步或返回 Promise（DSH 宿主是 Promise）——统一 await；只回布尔，值不落任何输出。
  async function credentialConfigured(ref) {
    try {
      if (typeof options.credentialPresence === 'function') return Boolean(await options.credentialPresence(ref));
      if (typeof options.resolveCredential === 'function') {
        const v = await options.resolveCredential(ref);
        return typeof v === 'string' ? v.trim().length > 0 : Boolean(v);
      }
    } catch { /* 异常视为未配置 */ }
    return false;
  }
  async function resolveSecret(ref) {
    try {
      if (typeof options.resolveSecret === 'function') return await options.resolveSecret(ref);
      if (typeof options.resolveCredential === 'function') return await options.resolveCredential(ref);
    } catch { /* 取不到 = null */ }
    return null;
  }

  const defaultTcpProbe = (target, timeoutMs) => new Promise((resolve) => {
    const idx = String(target).lastIndexOf(':');
    const host = String(target).slice(0, idx).replace(/^\[|\]$/g, '');
    const port = Number(String(target).slice(idx + 1));
    if (!host || !Number.isInteger(port)) { resolve(false); return; }
    let done = false;
    const socket = net.connect({ host, port });
    const finish = (ok) => { if (done) return; done = true; try { socket.destroy(); } catch {} resolve(ok); };
    socket.setTimeout(Math.max(50, Number(timeoutMs) || 1500), () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
  const defaultHttpProbe = async (url, timeoutMs) => {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), Math.max(50, Number(timeoutMs) || 1500));
      t.unref?.();
      try { const res = await fetch(url, { method: 'GET', signal: ctl.signal, redirect: 'manual' }); return res.status >= 200 && res.status < 500; }
      finally { clearTimeout(t); }
    } catch { return false; }
  };
  function defaultBinaryProbe(name) {
    const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      for (const ext of exts) { try { if (fs.existsSync(path.join(dir, name + ext))) return true; } catch {} }
    }
    return false;
  }

  function makeRunCheck(manifest) {
    const timeoutMs = manifest?.health?.timeoutMs ?? 1500;
    return async (check) => {
      if (check.kind === 'credentials') {
        const refs = check.target ? [check.target] : (manifest.secrets || []).filter((s) => s.required === true).map((s) => s.ref);
        if (!refs.length) return { ok: true };
        for (const ref of refs) {
          if (!(await credentialConfigured(ref))) return { ok: false };
        }
        return { ok: true };
      }
      if (check.kind === 'http') {
        const probe = options.httpProbe || defaultHttpProbe;
        return { ok: Boolean(await probe(check.target, timeoutMs)) };
      }
      if (check.kind === 'tcp') {
        const probe = options.tcpProbe || defaultTcpProbe;
        return { ok: Boolean(await probe(check.target, timeoutMs)) };
      }
      if (check.kind === 'file') {
        const probe = options.fileProbe || ((p) => { try { return fs.existsSync(p); } catch { return false; } });
        return { ok: Boolean(await probe(check.target)) };
      }
      if (check.kind === 'binary') {
        const probe = options.binaryProbe || defaultBinaryProbe;
        return { ok: Boolean(await probe(check.target)) };
      }
      if (check.kind === 'dsh-service' || check.kind === 'service') {
        const probe = options.serviceProbe || (() => false);
        return { ok: Boolean(await probe(check.target, check)) };
      }
      return { ok: false };
    };
  }

  async function refreshHealth({ force = false, adapterId = null } = {}) {
    await ensureReady();
    for (const entry of registry.all()) {
      const id = entry.manifest.id;
      if (adapterId && id !== adapterId) continue;
      const ttl = Number.isFinite(entry.manifest.health?.cacheTtlMs) ? entry.manifest.health.cacheTtlMs : 5000;
      const cached = healthCache.get(id);
      if (!force && cached && now() - cached.at < ttl) { registry.setHealth(id, cached.health); continue; }
      const base = await evaluateHealth({
        manifest: entry.manifest, hooks: entry.hooks, ctx: { adapterId: id, now },
        probes: { runCheck: makeRunCheck(entry.manifest) },
      });
      const withPrice = priceHealth(entry.manifest, base);
      const health = { state: withPrice.state, reasons: withPrice.reasons || [], checkedAt: nowIso(now()), source: withPrice.source || 'checks' };
      healthCache.set(id, { at: now(), health });
      registry.setHealth(id, health);
    }
  }

  // ── 初始化/恢复 ────────────────────────────────────────────────────────────
  function ensureReady() {
    if (!initPromise) {
      initPromise = (async () => {
        let adapterList = Array.isArray(injectedAdapters) ? injectedAdapters : [];
        let rejected = Array.isArray(injectedRejected) ? injectedRejected : [];
        if (!Array.isArray(injectedAdapters) && loadBuiltin && repoRoot) {
          try {
            const found = await discoverBuiltinAdapters({ repoRoot, pluginLog: log, importHook });
            adapterList = found.adapters; rejected = [...rejected, ...found.rejected];
          } catch (error) { log('内置适配器发现失败（内核继续，零适配器）', sanitizeText(error?.message, 80)); }
        }
        registry = createRegistry({ adapters: adapterList, rejected });
        // P76-S3：内置声明型适配器由宿主注入真实 hooks（例如 local.dsh.qwen4 需要 DSH ctx/健康探测）。
        if (adapterHooks && typeof adapterHooks === 'object') {
          for (const entry of registry.all()) {
            const override = adapterHooks[entry.manifest.id];
            if (override && typeof override === 'object') entry.hooks = { ...entry.hooks, ...override };
          }
        }
        for (const entry of registry.all()) registry.setHealth(entry.manifest.id, { state: 'unconfigured', reasons: [] });
        try { store.ensureDir(store.files.tasks); store.ensureDir(store.files.backups); } catch {}
        recoverFromCrash();
      })();
    }
    return initPromise;
  }

  function recoverFromCrash() {
    const ledgerRead = store.readLedger();
    const events = ledgerRead.events;
    const state = replayLedger(events);
    const at = nowIso(now());
    let markedUnknown = 0; let synced = 0; const synthetic = [];
    const files = store.listTaskFiles();
    const knownIds = new Set(files.map((t) => t.taskId));
    for (const task of files) {
      const lt = state.tasks[task.taskId];
      if (!task.billable) {
        if (!isTerminal(task.state) || task.awaiting) {
          task.state = 'unknown'; task.awaiting = false; task.recoveredUnknown = true; task.updatedAt = at;
          task.error = makeError('CAPABILITY_INTERNAL', { message: '任务在宿主重启前未完成（免费调用，无金额占用）', hint: '重新发起一次即可' });
          try { store.writeTask(task); markedUnknown += 1; } catch {}
        }
        continue;
      }
      if (!lt) {
        // 账本里没有这个付费任务的 hold（不该发生；保守按未完成处理，不退款）。
        if (!isTerminal(task.state) || task.awaiting) {
          task.state = 'unknown'; task.awaiting = false; task.recoveredUnknown = true; task.updatedAt = at;
          task.error = makeError('CAPABILITY_INTERNAL', { message: '任务缺少账本 hold 记录，已冻结待主人核实', hint: '请主人到额度页对账' });
          try { store.writeTask(task); markedUnknown += 1; } catch {}
        }
        continue;
      }
      if (lt.status === 'open') {
        if (!isTerminal(task.state) || task.awaiting) {
          task.state = 'unknown'; task.awaiting = false; task.recoveredUnknown = true; task.unverified = true; task.updatedAt = at;
          task.error = makeError('CAPABILITY_INTERNAL', {
            message: '任务在宿主重启前未完成；预估费用继续保留（视为已占已花），不自动退款',
            hint: '请主人到额度页对账：确认实际用量后结算/调整，或确认未计费后释放', retryable: false,
            details: { unverified: true, estimatedCostMicros: task.estimateMicros },
          });
          try { store.writeTask(task); markedUnknown += 1; } catch {}
        }
      } else if (lt.status === 'released') {
        if (!isTerminal(task.state)) {
          task.state = 'failed'; task.awaiting = false; task.updatedAt = at; task.settledMicros = 0;
          task.error = task.error || makeError('CAPABILITY_CANCELLED', { message: '任务已释放（未计费）' });
          try { store.writeTask(task); synced += 1; } catch {}
        }
      } else if (lt.status === 'settled') {
        if (!isTerminal(task.state) || task.awaiting) {
          task.state = 'unknown'; task.awaiting = false; task.recoveredUnknown = true; task.updatedAt = at;
          task.error = makeError('CAPABILITY_INTERNAL', { message: '任务已结算但结果未落盘；费用已入账，待主人核实结果', hint: '费用不会重复扣；需要时重新发起' });
          try { store.writeTask(task); markedUnknown += 1; } catch {}
        }
        task.settledMicros = taskCurrentSettled(lt);
        task.unverified = lt.unverified === true && !(lt.adjustments || []).length;
      }
    }
    // 账本有 open hold 但任务文件丢了：合成一条 unknown 任务（仍保留占额，不退款）。
    for (const lt of Object.values(state.tasks)) {
      if (lt.status !== 'open' || knownIds.has(lt.taskId)) continue;
      const t = {
        taskId: lt.taskId, state: 'unknown', awaiting: false, recoveredUnknown: true, recoveredSynthetic: true,
        capability: lt.capability, mode: '', adapterId: lt.adapterId, model: lt.model, origin: lt.origin,
        requester: { scope: 'main', session: 'main-default' }, createdAt: lt.at || at, updatedAt: at,
        billable: true, holdId: lt.holdId, estimateMicros: lt.estimateMicros, settledMicros: 0,
        grantId: lt.grantId || null, unit: null, unverified: true, idempotencyKey: null, paramsDigest: '',
        error: makeError('CAPABILITY_INTERNAL', { message: '发现未决账本 hold 但任务记录缺失；预估费用继续保留待核实', hint: '请主人到额度页对账' }),
      };
      try { store.writeTask(t); synthetic.push(lt.taskId); markedUnknown += 1; } catch {}
    }
    lastRecovery = { at, ledgerRecovered: Boolean(ledgerRead.recovered), ledgerRepaired: Boolean(ledgerRead.repaired), backup: ledgerRead.backup || '', duplicatesSkipped: ledgerRead.duplicatesSkipped || 0, markedUnknown, synced, synthetic: synthetic.length };
    if (lastRecovery.ledgerRecovered || lastRecovery.ledgerRepaired || markedUnknown) log('启动恢复', JSON.stringify({ ledgerRecovered: lastRecovery.ledgerRecovered, markedUnknown, synthetic: synthetic.length }));
  }

  // ── 需求方/来源/上下文 ─────────────────────────────────────────────────────
  function requesterOf(context = {}) {
    const scope = String(context.scope ?? 'main');
    const raw = String(context.session ?? '').trim();
    return { scope: 'main', session: raw ? `s_${sha256(raw).slice(0, 20)}` : 'main-default' };
  }
  function originOf(context = {}) {
    // P76-S2 G2：默认必须是 external（fail-closed）。只有宿主/测试显式注入的可信 resolveOrigin（生产=回合来源标记）给出 owner 才算主人发起。
    // P76-S3：service.runTextInternal/runOwnerTextTest 是受控内部路径，显式带 __internalTrustedOrigin；home_capability 回环永远没有这个标记。
    let origin = 'external';
    try {
      if (typeof options.resolveOrigin === 'function') origin = options.resolveOrigin(context);
      else if (context.origin !== undefined) origin = context.origin;
    } catch { origin = 'external'; }
    // 仅受信任的 service.runTextInternal/runOwnerTextTest 会设置该标记（home_capability 回环上下文没有它）。
    if (context && context.__internalTrustedOrigin === true) origin = context.origin;
    return ORIGINS.includes(origin) ? origin : 'external';
  }
  function guardsOf(context = {}) {
    let g = {};
    try { g = typeof options.guardContext === 'function' ? (options.guardContext(context) || {}) : (context.guards || {}); } catch { g = {}; }
    return {
      lifeSleeping: g.lifeSleeping === true,
      profile: g.profile !== undefined ? g.profile : String(context.scope ?? 'main'),
      consumer: String(context.scope ?? 'main'),
      selfWorkActive: g.selfWorkActive === true,
      intentActive: g.intentActive === true,
    };
  }
  function publicTask(task) {
    // 给适配器钩子的任务视图：不含任何敏感正文（本来也不落 prompt）。
    return {
      taskId: task.taskId, capability: task.capability, mode: task.mode, adapterId: task.adapterId, model: task.model,
      origin: task.origin, holdId: task.holdId, estimateMicros: task.estimateMicros, billable: task.billable,
      providerTaskId: task.providerTaskId ?? null, state: task.state, progress: task.progress || null,
    };
  }

  // ── 任务读写/账本链 ────────────────────────────────────────────────────────
  function loadState() {
    const read = store.readLedger();
    return { events: read.events, state: replayLedger(read.events), read };
  }
  function appendChained(events, existing) {
    if (!Array.isArray(events) || !events.length) return [];
    let prevHash = existing.length ? (existing[existing.length - 1].hash || '') : 'genesis';
    const out = [];
    for (const raw of events) {
      const ev = { ...raw };
      delete ev.prevHash; delete ev.hash;
      const hash = sha256(`${prevHash}\n${JSON.stringify(ev)}`);
      ev.prevHash = prevHash; ev.hash = hash;
      prevHash = hash; out.push(ev);
    }
    store.appendLedger(out);
    return out;
  }
  function tasksOfRequester(requester) {
    return store.listTaskFiles().filter((t) => t.requester?.scope === requester.scope && t.requester?.session === requester.session);
  }
  function findIdempotent(tasks, requester, key, digest, nowMs) {
    const cutoff = nowMs - 24 * 60 * 60 * 1000;
    const hit = tasks.find((t) => t.requester?.scope === requester.scope && t.requester?.session === requester.session
      && t.idempotencyKey === key && Date.parse(t.createdAt) >= cutoff);
    if (!hit) return null;
    if (hit.paramsDigest !== digest) return { conflict: true, task: hit };
    return { task: hit };
  }

  // ── 估价/结算钩子调用 ──────────────────────────────────────────────────────
  async function callEstimate(route, rawArgs) {
    const hook = route.entry.hooks.estimate;
    const base = { capability: route.capability, mode: route.mode, model: route.model, params: route.params, pricing: route.pricing, pricingRule: route.pricing, manifest: route.entry.manifest };
    if (typeof hook !== 'function') {
      if (route.billable) return { ok: false, error: makeError('CAPABILITY_PRICE_UNKNOWN', { message: '付费适配器没有提供 estimate 估价钩子', details: { adapter: route.adapterId } }) };
      return { ok: true, quantity: 0, unit: route.unit || 'request', estimateMicros: 0 };
    }
    let r;
    try { r = await hook(base); } catch { r = null; }
    if (!r || r.ok !== true) {
      if (route.billable) return { ok: false, error: makeError('CAPABILITY_PRICE_UNKNOWN', { message: '适配器估价失败或拒绝估价', details: { adapter: route.adapterId } }) };
      return { ok: true, quantity: 0, unit: route.unit || 'request', estimateMicros: 0 };
    }
    if (route.billable) {
      if (!Number.isSafeInteger(r.estimateMicros) || r.estimateMicros < 0) {
        return { ok: false, error: makeError('CAPABILITY_PRICE_UNKNOWN', { message: '估价钩子返回的 estimateMicros 不是非负整数微元', details: { adapter: route.adapterId } }) };
      }
      return { ok: true, quantity: Number.isFinite(r.quantity) ? r.quantity : 0, unit: typeof r.unit === 'string' ? r.unit : (route.unit || 'request'), estimateMicros: r.estimateMicros };
    }
    return { ok: true, quantity: Number.isFinite(r.quantity) ? r.quantity : 0, unit: typeof r.unit === 'string' ? r.unit : (route.unit || 'request'), estimateMicros: 0 };
  }

  async function computeSettlement(task, route, outcome) {
    const hook = route?.entry?.hooks?.settle;
    let settledMicros = task.estimateMicros;
    let quantity = Number.isFinite(task.quantity) ? task.quantity : 0;
    let unit = task.unit || 'request';
    let unverified = Boolean(task.billable);
    if (outcome && Number.isSafeInteger(outcome.settledOverride) && outcome.settledOverride >= 0) {
      settledMicros = outcome.settledOverride; unverified = outcome.unverified === true;
    } else if (typeof hook === 'function') {
      try {
        const r = await hook({
          task: publicTask(task), outcome: outcome?.kind || 'success', result: outcome?.result,
          providerUsage: outcome?.providerUsage ?? outcome?.result?.usage ?? null,
          error: outcome?.error ? { code: outcome.error.code } : undefined,
          estimateMicros: task.estimateMicros,
        });
        if (r && r.ok === true && Number.isSafeInteger(r.settledMicros) && r.settledMicros >= 0) {
          settledMicros = r.settledMicros;
          if (Number.isFinite(r.quantity) && r.quantity >= 0) quantity = r.quantity;
          if (typeof r.unit === 'string') unit = r.unit;
          // 非成功结果（报错/取消/超时）默认保守标 unverified:true；只有适配器显式给 unverified:false 才视为已核实。
          unverified = r.unverified === true || (task.billable && outcome?.kind !== 'success' && r.unverified !== false);
        } else {
          unverified = Boolean(task.billable);
        }
      } catch { unverified = Boolean(task.billable); }
    } else if (Number.isFinite(outcome?.result?.usage?.quantity)) {
      quantity = outcome.result.usage.quantity;
    }
    if (Number.isFinite(outcome?.quantity) && outcome.quantity >= 0) quantity = outcome.quantity;
    if (typeof outcome?.unit === 'string') unit = outcome.unit;
    if (!task.billable) { settledMicros = 0; unverified = false; }
    return { settledMicros, quantity, unit, unverified };
  }

  // ── 终态落账 ──────────────────────────────────────────────────────────────
  /**
   * @param {object} taskSnapshot 任务（从磁盘读到的最新）
   * @param {object} route {entry}
   * @param {{kind:'success'|'error'|'cancel'|'timeout', result?:object, error?:object, provenUncharged?:boolean, providerUsage?:any, settledOverride?:number, unverified?:boolean, quantity?:number, unit?:string, note?:string, progress?:object}} outcome
   */
  async function finalizeTask(taskId, route, outcome) {
    return critical(async () => {
      const task = store.readTask(taskId);
      if (!task) return null;
      if (!task.awaiting && isTerminal(task.state)) return task; // 已终态：并发/重复调用不再入账
      const { events, state } = loadState();
      const budgetRead = store.readBudget();
      const budget = budgetRead.budget;
      const nowMs = now();
      const at = nowIso(nowMs);
      let plan = null;
      let settlement = { settledMicros: 0, quantity: task.quantity ?? 0, unit: task.unit || 'request', unverified: false };
      if (outcome.provenUncharged === true) {
        settlement = { settledMicros: 0, quantity: 0, unit: task.unit || 'request', unverified: false };
        if (task.billable) {
          plan = planRelease({ state, budget, nowMs, taskId, reason: outcome.note || `unproven_charge:${outcome.kind}`, tzOffsetMinutes: tz });
        }
      } else {
        settlement = await computeSettlement(task, route, outcome);
        if (task.billable) {
          plan = planSettle({
            state, budget, nowMs, taskId, settledMicros: settlement.settledMicros, quantity: settlement.quantity, unit: settlement.unit,
            unverified: settlement.unverified, note: outcome.note || '', tzOffsetMinutes: tz,
          });
          if (!plan || plan.ok !== true) {
            // 兜底：结算计划失败也不能把已花费记 0/静默退款 → 保守按预估 unverified 入账。
            settlement = { settledMicros: task.estimateMicros, quantity: settlement.quantity, unit: settlement.unit, unverified: true };
            plan = planSettle({ state, budget, nowMs, taskId, settledMicros: task.estimateMicros, quantity: settlement.quantity, unit: settlement.unit, unverified: true, note: 'conservative_fallback', tzOffsetMinutes: tz });
          }
        }
      }
      if (plan && plan.ok === true && Array.isArray(plan.events) && plan.events.length) appendChained(plan.events, events);
      const nowState = replayLedger(store.readLedger().events);
      const lt = nowState.tasks[taskId];
      task.awaiting = false;
      task.updatedAt = at; task.finishedAt = at;
      task.settledMicros = task.billable ? (lt && lt.status === 'settled' ? taskCurrentSettled(lt) : 0) : 0;
      task.quantity = settlement.quantity; task.unit = settlement.unit; task.unverified = settlement.unverified === true;
      task.overrun = Boolean(plan && plan.ok && plan.overrun);
      if (plan && plan.ok && plan.scopes) task.overrunScopes = plan.scopes;
      if (lt) task.grantId = lt.grantId || task.grantId || null;
      if (outcome.kind === 'success') {
        task.state = 'succeeded'; task.error = null;
        task.result = outcome.result; task.progress = { percent: 100, stage: 'done', updatedAt: at };
        if (outcome.providerUsage !== undefined) task.providerUsageSummary = summarizeUsage(outcome.providerUsage);
      } else if (outcome.kind === 'cancel') {
        task.state = 'cancelled';
        task.error = makeError('CAPABILITY_CANCELLED', { message: outcome.message || '任务已取消', hint: '费用按供应商实际/可能计费情况结算；需要时重新发起' });
      } else if (outcome.kind === 'timeout') {
        task.state = 'failed';
        task.error = makeError('CAPABILITY_TIMEOUT', { message: outcome.message || '适配器执行超时', details: { unverified: task.unverified } });
      } else {
        task.state = 'failed';
        task.error = outcome.error || makeError('CAPABILITY_PROVIDER_ERROR');
      }
      if (task.overrun) task.error = task.state === 'failed' ? task.error : task.error;
      store.writeTask(task);
      return task;
    });
  }

  function summarizeUsage(usage) {
    // 只保留计费/用量数字（不把供应商原始响应/请求头等带进任务文件）。
    if (!usage || typeof usage !== 'object') return null;
    const out = {};
    for (const k of ['inputTokens', 'outputTokens', 'cachedTokens', 'quantity', 'unit', 'seconds', 'images', 'chars', 'totalTokens']) {
      if (typeof usage[k] === 'number' && Number.isFinite(usage[k]) && usage[k] >= 0) out[k] = usage[k];
    }
    return Object.keys(out).length ? out : null;
  }

  function outcomeFromControl(route, returned) {
    // 统一适配器返回值 → {type:'pending'|'outcome', ...}
    const cap = route.capability;
    const errFrom = (e, fallbackCode = 'CAPABILITY_PROVIDER_ERROR') => {
      if (e && e.__capability === true && isKnownErrorCode(e.code)) return makeError(e.code, { message: e.message, hint: e.hint, retryable: e.retryable, details: e.details });
      if (e && typeof e.code === 'string' && isKnownErrorCode(e.code)) return makeError(e.code, { message: e.expose === true ? e.message : undefined, hint: e.expose === true ? e.hint : undefined, retryable: e.retryable });
      return normalizeHookError(e, fallbackCode);
    };
    if (returned === null || returned === undefined) return { type: 'outcome', outcome: { kind: 'error', error: makeError('CAPABILITY_PROVIDER_ERROR', { message: '适配器没有返回结果', providerFallback: false }) } };
    if (typeof returned !== 'object') return { type: 'outcome', outcome: { kind: 'error', error: makeError('CAPABILITY_PROVIDER_ERROR', { message: '适配器返回了非对象结果' }) } };
    const status = returned.status === 'pending' ? 'pending' : returned.status;
    const isControl = returned.pending === true || returned.task !== undefined || ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'pending'].includes(status) || returned.ok === false;
    if (!isControl) {
      const v = validateResult(cap, returned);
      if (!v.ok) return { type: 'outcome', outcome: { kind: 'error', error: v.error } };
      return { type: 'outcome', outcome: { kind: 'success', result: v.result, providerUsage: returned.usage ?? null } };
    }
    if (status === 'pending' || status === 'queued' || status === 'running' || returned.pending === true || (returned.task !== undefined && !status)) {
      return { type: 'pending', providerTaskId: returned.providerTaskId ?? returned.task?.id ?? null, progress: returned.progress, pollAfterMs: returned.pollAfterMs, timeoutMs: returned.timeoutMs };
    }
    if (status === 'succeeded' || (returned.ok === true && returned.result !== undefined)) {
      const v = validateResult(cap, returned.result);
      if (!v.ok) return { type: 'outcome', outcome: { kind: 'error', error: v.error } };
      return { type: 'outcome', outcome: { kind: 'success', result: v.result, providerUsage: returned.providerUsage ?? returned.usage ?? null } };
    }
    if (status === 'cancelled') return { type: 'outcome', outcome: { kind: 'cancel', produced: true, providerUsage: returned.providerUsage, settledOverride: returned.settledMicros, unverified: returned.unverified, charged: returned.charged } };
    // failed 或 {ok:false}
    const chargedFalse = returned.charged === false || returned.charged === 0 || returned.error?.charged === false || returned.error?.billable === false || returned.error?.definitelyNotCharged === true;
    const err = returned.error && returned.error.code === 'CAPABILITY_CANCELLED'
      ? makeError('CAPABILITY_CANCELLED', { message: returned.error.error })
      : (returned.error && returned.error.__capability === true ? errFrom(returned.error) : errFrom(returned.error));
    return { type: 'outcome', outcome: { kind: 'error', error: err, provenUncharged: chargedFalse, providerUsage: returned.providerUsage ?? null, settledOverride: returned.settledMicros, unverified: returned.unverified } };
  }

  async function handleReturned(taskId, route, returned, { fromPoll = false } = {}) {
    const parsed = outcomeFromControl(route, returned);
    if (parsed.type === 'pending') {
      return withMutex(async () => {
        const task = store.readTask(taskId);
        if (!task || !task.awaiting || isTerminal(task.state)) return task;
        const at = nowIso(now());
        task.providerTaskId = parsed.providerTaskId ?? task.providerTaskId ?? null;
        task.pollAfterMs = Number.isFinite(parsed.pollAfterMs) ? Math.max(5, Math.min(60000, parsed.pollAfterMs)) : pollIntervalMs;
        if (Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0) {
          // 适配器声明的超时只能收紧不能放宽默认任务超时。
          const declared = now() + Math.min(24 * 3600 * 1000, parsed.timeoutMs);
          if (!task.deadlineAt || declared < task.deadlineAt) task.deadlineAt = declared;
        }
        if (parsed.progress && typeof parsed.progress === 'object') task.progress = cleanProgress(parsed.progress, at);
        if (fromPoll) task.pollFailures = 0;
        // 只有还没开始/仍旧 queued 时才允许根据返回值切 running；不倒退。
        if (returned?.status === 'running' || (task.providerTaskId && task.state === 'queued')) task.state = 'running';
        task.updatedAt = at;
        store.writeTask(task);
        kick(parsed.pollAfterMs || pollIntervalMs);
        return task;
      });
    }
    const outcome = parsed.outcome;
    if (outcome.kind === 'cancel') {
      if (outcome.charged === false) { outcome.provenUncharged = true; }
      else if (outcome.settledOverride === undefined) {
        // 取消后按钩子实际/保守结算：没有 settle 结果就保留预估 unverified。
        const task = store.readTask(taskId);
        if (task) { const s = await computeSettlement(task, route, { kind: 'cancel', providerUsage: outcome.providerUsage }); outcome.settledOverride = s.settledMicros; outcome.unverified = s.unverified; if (s.quantity !== undefined) outcome.quantity = s.quantity; if (s.unit) outcome.unit = s.unit; }
      }
    }
    const final = await finalizeTask(taskId, route, outcome);
    kick(pollIntervalMs);
    return final;
  }

  function cleanProgress(progress, at) {
    const out = { stage: typeof progress.stage === 'string' ? sanitizeText(progress.stage, 40) : 'running', updatedAt: at };
    if (typeof progress.percent === 'number' && Number.isFinite(progress.percent)) out.percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
    return out;
  }

  function execContextFor(task, route) {
    const ctrl = { aborted: false };
    return {
      taskId: task.taskId, capability: route.capability, mode: route.mode, model: route.model, params: route.params,
      manifest: route.entry.manifest, now, signal: ctrl.signal,
      resolveSecret: async (ref) => {
        if (!route.entry.manifest.secrets.some((s) => s.ref === ref)) throw capabilityDomainError('CAPABILITY_INTERNAL', 'secret ref not declared');
        return resolveSecret(ref);
      },
      reportProgress: (progress) => { try { void updateProgress(task.taskId, progress); } catch {} },
    };
  }

  async function updateProgress(taskId, progress) {
    return withMutex(async () => {
      const task = store.readTask(taskId);
      if (!task || !task.awaiting || isTerminal(task.state)) return;
      task.progress = cleanProgress(progress || {}, nowIso(now())); task.updatedAt = nowIso(now());
      task.state = 'running';
      store.writeTask(task);
    });
  }

  // ── run ────────────────────────────────────────────────────────────────────
  async function attemptRoute(route, args, context, requester, origin, attempts) {
    const nowMs = now();
    const estimate = await callEstimate(route, args);
    if (!estimate.ok) return { envelope: errorEnvelope(estimate.error, { capability: route.capability, trace: failureTrace(route, origin, attempts) }), fallbackable: false, taskId: null };
    const taskId = safeTaskId();
    const holdId = route.billable ? safeHoldId() : null;
    const digest = sha256(canonicalJson({ capability: args.capability, mode: args.mode ?? null, adapter: args.adapter ?? null, model: args.model ?? null, params: args.params }));
    const unit = route.billable ? (route.pricing?.unit || route.entry.manifest.cost.unit || 'request') : (route.entry.manifest.cost.unit || estimate.unit || 'request');
    const priceSource = route.billable ? String(route.pricing?.priceSource || '') : '';

    // ① 估价之后、发请求之前的原子段：占额/写任务 + 幂等检查（持有文件锁）。
    const created = await critical(async () => {
      const { events, state } = loadState();
      const budgetRead = store.readBudget();
      const budget = budgetRead.budget;
      const allTasks = store.listTaskFiles();
      if (args.idempotencyKey) {
        const found = findIdempotent(allTasks, requester, args.idempotencyKey, digest, nowMs);
        if (found?.conflict) return { ok: false, envelope: errorEnvelope(makeError('CAPABILITY_INVALID_ARGS', { message: 'idempotencyKey 已用于不同的参数', hint: '换一个新的 key，或用相同参数重放', details: { field: 'idempotencyKey' } }), { capability: route.capability }) };
        if (found?.task) return { ok: Boolean(found.task.taskId), duplicateTaskId: found.task.taskId };
      }
      if (route.billable) {
        const plan = planHold({
          state, budget, nowMs, taskId, holdId, estimateMicros: estimate.estimateMicros, adapterId: route.adapterId, capability: route.capability,
          model: route.model, origin, grantId: route.grantId, tzOffsetMinutes: tz,
        });
        if (!plan.ok) {
          const view = budgetView(state, budget, { nowMs, tzOffsetMinutes: tz });
          return { ok: false, envelope: errorEnvelope(plan.error, { capability: route.capability, trace: failureTrace(route, origin, attempts), budget: budgetBlockFor({ billable: true, grantId: route.grantId, state }, view) }) };
        }
        appendChained(plan.events, events);
        // 一次性授权：原子绑定 consumedByTaskId（写前备份 + 原子写）。
        if (plan.grantId) {
          const idx = budget.oneTimeGrants.findIndex((g) => g.grantId === plan.grantId);
          if (idx >= 0) {
            budget.oneTimeGrants[idx] = { ...budget.oneTimeGrants[idx], consumedByTaskId: taskId };
            budget.updatedAt = nowIso(nowMs); budget.updatedBy = 'owner'; budget.version = (budget.version || 1) + 1;
            store.writeBudget(budget);
          }
        }
      }
      const at = nowIso(nowMs);
      const task = {
        taskId, state: 'queued', awaiting: false, capability: route.capability, mode: route.mode, adapterId: route.adapterId, model: route.model,
        origin, requester, createdAt: at, updatedAt: at, startedAtMs: nowMs,
        billable: route.billable, holdId, estimateMicros: route.billable ? estimate.estimateMicros : 0, grantId: route.grantId || null,
        unit, priceSource, idempotencyKey: args.idempotencyKey || null, paramsDigest: digest,
        context: context.consumerContext === undefined ? { task: typeof route.capabilityDef?.task === 'string' ? sanitizeText(route.capabilityDef.task, 32) : undefined } : undefined,
        attempts: attempts.slice(),
      };
      store.writeTask(task);
      return { ok: true, task };
    });
    if (!created.ok) return { envelope: created.envelope, fallbackable: false, taskId: null };
    if (created.duplicateTaskId) {
      const waited = await waitAndBuild(created.duplicateTaskId, args.waitMs || 0);
      return { envelope: waited, fallbackable: false, taskId: created.duplicateTaskId };
    }
    let task = created.task;
    const routeRef = { entry: route.entry, capability: route.capability, mode: route.mode };
    // ② 现在才调用适配器（付费时 hold 已 fsync）。
    const hook = route.entry.hooks.execute;
    if (typeof hook !== 'function') {
      task = await finalizeTask(taskId, routeRef, { kind: 'error', error: makeError('CAPABILITY_PROVIDER_ERROR', { message: '适配器没有可执行的 execute 钩子', providerFallback: false }), provenUncharged: true });
      return { envelope: buildEnvelope(task), fallbackable: false, taskId };
    }
    await withMutex(async () => { const t = store.readTask(taskId); if (t) { t.state = 'running'; t.awaiting = true; t.updatedAt = nowIso(now()); t.deadlineAt = now() + defaultTaskTimeoutMs; store.writeTask(t); } });
    task = store.readTask(taskId);
    let returned;
    try {
      returned = await hook(execContextFor(task, route));
    } catch (error) {
      const chargedFalse = error?.charged === false || error?.billable === false || error?.definitelyNotCharged === true;
      const err = error?.__capability === true ? normalizeHookError(error) : normalizeHookError(error);
      const outcome = { kind: 'error', error: err, provenUncharged: chargedFalse && route.billable === true ? true : (chargedFalse && !route.billable), providerUsage: error?.providerUsage ?? null };
      if (err.code === 'CAPABILITY_TIMEOUT') outcome.kind = 'timeout';
      task = await finalizeTask(taskId, routeRef, outcome);
      const fb = task?.state === 'failed' && route.fallback !== 'none' && route.alternates?.length;
      return { envelope: buildEnvelope(task), fallbackable: Boolean(fb && task.billable !== true), taskId };
    }
    task = await handleReturned(taskId, routeRef, returned);
    let fallbackable = false;
    if (task && task.state === 'failed' && !task.billable && route.fallback !== 'none' && route.alternates?.length) {
      const code = task.error?.code;
      fallbackable = ['CAPABILITY_UNAVAILABLE', 'CAPABILITY_PROVIDER_ERROR', 'CAPABILITY_RATE_LIMITED', 'CAPABILITY_NOT_CONFIGURED'].includes(code);
    }
    return { envelope: buildEnvelope(task), fallbackable, taskId };
  }

  async function runAction(args, context) {
    const origin = originOf(context);
    const requester = requesterOf(context);
    const guardErr = guardDecision(guardsOf(context));
    if (guardErr) return errorEnvelope(guardErr, { capability: args.capability });
    if (typeof options.beforeRun === 'function') {
      let pre = null;
      try { pre = await options.beforeRun({ args, context }); } catch { pre = null; }
      if (pre && pre.ok === false) {
        return errorEnvelope(makeError(pre.code || 'CAPABILITY_UNAVAILABLE', { message: pre.error, hint: pre.hint }), { capability: args.capability });
      }
    }
    try { await refreshHealth({}); } catch {}
    const budget = store.readBudget().budget;
    const preferences = store.readPreferences().preferences;
    const nowMs = now();
    let route;
    try {
      route = routeCapability({
        capability: args.capability, mode: args.mode, adapter: args.adapter, model: args.model, params: args.params, consumer: 'main',
        origin, preferences, registry, budget, now: nowMs, grantId: context.grantId, consumerContext: context.consumerContext,
      });
    } catch { route = { ok: false, error: makeError('CAPABILITY_INTERNAL', { providerFallback: false }) }; }
    if (!route.ok) return errorEnvelope(route.error, { capability: args.capability, trace: { kind: 'model', origin, requestedBy: 'main', startedAt: nowIso(nowMs), elapsedMs: 0 } });
    route = { ...route, unit: route.billable ? (route.pricing?.unit || route.entry.manifest.cost.unit) : (route.entry.manifest.cost.unit || 'request') };
    const attempts = [{ adapter: route.adapterId, model: route.model, paid: route.billable }];
    let result = await attemptRoute(route, args, context, requester, origin, attempts);
    if (result.fallbackable && route.alternates?.length) {
      // 运行期回退：只在免费主适配器失败、且主人显式开了 fallback 时，逐个试 alternates（每一家都重新过完整路由+额度闸）。
      const tried = new Set([route.adapterId]);
      for (const alt of route.alternates) {
        if (tried.has(alt.adapterId)) continue; tried.add(alt.adapterId);
        const freshBudget = store.readBudget().budget;
        const next = routeCapability({
          capability: args.capability, mode: args.mode, adapter: alt.adapterId, model: alt.model, params: args.params, consumer: 'main',
          origin, preferences, registry, budget: freshBudget, now: now(), grantId: context.grantId,
        });
        if (!next.ok) { attempts.push({ adapter: alt.adapterId, error: next.error.code }); continue; }
        attempts.push({ adapter: next.adapterId, model: next.model, paid: next.billable });
        result = await attemptRoute({ ...next, unit: next.billable ? (next.pricing?.unit || next.entry.manifest.cost.unit) : (next.entry.manifest.cost.unit || 'request'), fallback: 'none1', alternates: [] }, args, context, requester, origin, attempts);
        if (!result.fallbackable) break;
      }
      // 记 attempts 到最后任务上（仅 id；不含参数）。
      try {
        const lastTaskId = result.taskId;
        if (lastTaskId) { await withMutex(async () => { const t = store.readTask(lastTaskId); if (t) { t.attempts = attempts; store.writeTask(t); } }); const fresh = store.readTask(lastTaskId); if (fresh) result.envelope = buildEnvelope(fresh); }
      } catch {}
    }
    const waitMs = Number.isInteger(args.waitMs) ? args.waitMs : 0;
    if (waitMs > 0 && result.envelope?.ok === true && ['queued', 'running'].includes(result.envelope.status)) {
      return waitAndBuild(result.envelope.taskId, waitMs);
    }
    return result.envelope;
  }

  function failureTrace(route, origin, attempts) {
    return { kind: 'model', origin, requestedBy: 'main', adapter: route.adapterId, model: route.model, startedAt: nowIso(now()), elapsedMs: 0, ...(attempts?.length ? { attempts } : {}) };
  }

  // ── envelopes ──────────────────────────────────────────────────────────────
  function budgetBlockFor(taskLike, view, state) {
    const lt = state?.tasks?.[taskLike.taskId];
    const held = Boolean(taskLike.billable && lt && lt.status === 'open');
    const overrun = Boolean((lt && lt.overrun) || (view.paused && view.pausedInfo?.taskId === taskLike.taskId) || taskLike.overrun);
    return {
      paid: taskLike.billable === true, held, dayUsedMicros: view.dayUsedMicros, dayRemainingMicros: view.dayRemainingMicros,
      monthUsedMicros: view.monthUsedMicros, monthRemainingMicros: view.monthRemainingMicros, perTaskCapMicros: view.limits.perTaskMicros,
      grantId: taskLike.grantId || null, overrun,
    };
  }

  function buildEnvelope(task, { state, budget, nowMs } = {}) {
    if (!task) return errorEnvelope(makeError('CAPABILITY_TASK_NOT_FOUND'));
    const ms = nowMs ?? now();
    const snap = state ? { events: [], state } : loadState();
    const st = snap.state;
    const b = budget || store.readBudget().budget;
    const view = budgetView(st, b, { nowMs: ms, tzOffsetMinutes: tz });
    const lt = st.tasks[task.taskId];
    const budgetBlock = budgetBlockFor({ ...task, billable: task.billable }, view, st);
    const at = nowIso(ms);
    const pending = isPending(task);
    const trace = {
      kind: 'model', origin: task.origin || 'owner', requestedBy: task.requester?.scope || 'main',
      adapter: task.adapterId, model: task.model, startedAt: task.createdAt || at,
      ...(pending ? {} : { finishedAt: task.finishedAt || task.updatedAt || at }),
      elapsedMs: Math.max(0, (pending ? ms : Date.parse(task.finishedAt || task.updatedAt || at)) - (task.startedAtMs ?? Date.parse(task.createdAt || at))),
    };
    if (Array.isArray(task.attempts) && task.attempts.length > 1) trace.attempts = task.attempts.slice(0, 8);
    let settledMicros = 0;
    let unverified = task.unverified === true;
    if (task.billable) {
      if (lt && lt.status === 'settled') { settledMicros = taskCurrentSettled(lt); if ((lt.adjustments || []).length) unverified = false; }
      else if (task.state === 'unknown' && lt && lt.status === 'open') settledMicros = task.estimateMicros;
      else if (task.state === 'succeeded' || task.state === 'failed' || task.state === 'cancelled') settledMicros = Number.isFinite(task.settledMicros) ? task.settledMicros : 0;
    }
    const usage = {
      unit: task.unit || 'request', quantity: typeof task.quantity === 'number' ? task.quantity : 0,
      estimatedCostMicros: task.billable ? task.estimateMicros : 0, settledCostMicros: task.billable ? settledMicros : 0,
      currency: 'CNY', ...(task.priceSource ? { priceSource: task.priceSource } : {}), unverified,
    };
    const base = { capability: task.capability, taskId: task.taskId, adapter: task.adapterId, model: task.model };
    if (task.state === 'succeeded') {
      return successEnvelope({ ...base, status: 'succeeded', result: task.result, progress: task.progress || { percent: 100, stage: 'done', updatedAt: task.updatedAt || at }, usage, budget: budgetBlock, trace });
    }
    if (task.state === 'cancelled') {
      return errorEnvelope(task.error || makeError('CAPABILITY_CANCELLED'), { ...base, status: 'cancelled', usage, budget: budgetBlock, trace });
    }
    if (task.state === 'failed' || task.state === 'unknown') {
      const err = task.error || makeError(task.state === 'unknown' ? 'CAPABILITY_INTERNAL' : 'CAPABILITY_PROVIDER_ERROR');
      if (task.overrun) {
        // 已花费照实入账并返回结果/错误；额外标注 overrun 提醒。
        return errorEnvelope(err, { ...base, status: 'failed', usage, budget: budgetBlock, trace });
      }
      return errorEnvelope(err, { ...base, status: 'failed', usage, budget: budgetBlock, trace });
    }
    return successEnvelope({ ...base, status: task.state === 'running' ? 'running' : 'queued', progress: task.progress || { stage: task.state, updatedAt: task.updatedAt || at }, usage, budget: budgetBlock, trace });
  }

  // ── status / cancel / wait ─────────────────────────────────────────────────
  async function waitAndBuild(taskId, waitMs) {
    // 长轮询的等待上限用真实墙钟（业务时钟 now() 可被测试注入/冻结；不能拿它做 sleep 截止）。
    const deadline = Date.now() + Math.max(0, waitMs);
    for (;;) {
      let task = store.readTask(taskId);
      if (!task || !isPending(task)) return buildEnvelope(task);
      if (task.awaiting) await tickTasks(now(), taskId);
      task = store.readTask(taskId);
      if (!task || !isPending(task)) return buildEnvelope(task);
      if (Date.now() >= deadline) return buildEnvelope(task);
      await sleepMs(Math.min(8, Math.max(1, deadline - Date.now())));
    }
  }

  function taskVisible(task, requester) {
    return Boolean(task?.requester && task.requester.scope === requester.scope && task.requester.session === requester.session);
  }

  async function statusAction(args, context) {
    await refreshHealth({});
    const requester = requesterOf(context);
    if (args.taskId) {
      let task = store.readTask(args.taskId);
      if (!task || !taskVisible(task, requester)) return [errorEnvelope(makeError('CAPABILITY_TASK_NOT_FOUND', { details: { taskId: args.taskId } }))];
      if (task.awaiting) await tickTasks(now(), args.taskId);
      task = store.readTask(args.taskId);
      if (task.awaiting && isPending(task) && Number.isInteger(args.waitMs) && args.waitMs > 0) return [await waitAndBuild(args.taskId, args.waitMs)];
      return [buildEnvelope(task)];
    }
    const limit = args.limit ?? 10;
    const tasks = tasksOfRequester(requester).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, limit).map((t) => ({
      taskId: t.taskId, state: t.state, status: t.state === 'unknown' ? 'failed' : t.state, capability: t.capability, adapter: t.adapterId, model: t.model,
      createdAt: t.createdAt, updatedAt: t.updatedAt, origin: t.origin, billable: t.billable === true,
      estimatedCostMicros: t.billable ? t.estimateMicros : 0, settledCostMicros: t.billable ? (Number.isFinite(t.settledMicros) ? t.settledMicros : 0) : 0, unverified: t.unverified === true,
    }));
    const budget = store.readBudget().budget;
    const { state } = loadState();
    const view = budgetView(state, budget, { nowMs: now(), tzOffsetMinutes: tz });
    const adaptersHealth = sortedRegistry().map((e) => ({ adapterId: e.manifest.id, displayName: e.manifest.displayName, state: e.health?.state || 'unconfigured', reasons: e.health?.reasons || [] }));
    return [{
      ok: true, tasks, adaptersHealth,
      budget: { dayUsedMicros: view.dayUsedMicros, dayRemainingMicros: view.dayRemainingMicros, monthUsedMicros: view.monthUsedMicros, monthRemainingMicros: view.monthRemainingMicros, capsSet: view.capsSet },
    }];
  }

  function sortedRegistry() {
    return [...registry.all()].sort((a, b) => String(a.manifest.id).localeCompare(String(b.manifest.id)));
  }

  async function cancelAction(args, context) {
    await refreshHealth({});
    const requester = requesterOf(context);
    const task = store.readTask(args.taskId);
    if (!task || !taskVisible(task, requester)) return errorEnvelope(makeError('CAPABILITY_TASK_NOT_FOUND', { details: { taskId: args.taskId } }));
    if (!isPending(task) || task.state === 'unknown') return errorEnvelope(makeError('CAPABILITY_TASK_FINISHED', { details: { taskId: task.taskId } }), { capability: task.capability, taskId: task.taskId });
    const entry = registry.get(task.adapterId);
    if (!entry) return errorEnvelope(makeError('CAPABILITY_UNAVAILABLE', { message: '适配器已不存在，无法取消' }), { capability: task.capability, taskId: task.taskId });
    const route = { entry, capability: task.capability, mode: task.mode };
    const capDef = entry.manifest.capabilities.find((c) => c.id === task.capability);
    if (capDef?.cancel === 'none') {
      return errorEnvelope(makeError('CAPABILITY_NOT_CANCELABLE', { message: '该适配器/模型不支持取消', hint: '只能等结果；可能仍会计费，请用 status 查进展' }), { capability: task.capability, taskId: task.taskId });
    }
    if (typeof entry.hooks.cancel !== 'function') {
      return errorEnvelope(makeError('CAPABILITY_NOT_CANCELABLE', { message: '适配器没有实现取消钩子' }), { capability: task.capability, taskId: task.taskId });
    }
    let r;
    try { r = await entry.hooks.cancel({ task: publicTask(task), now: now() }); }
    catch (error) { return errorEnvelope(normalizeHookError(error), { capability: task.capability, taskId: task.taskId }); }
    if (!r || r.ok !== true) {
      const err = r?.error ? normalizeHookError(r.error) : makeError('CAPABILITY_PROVIDER_ERROR', { message: '适配器取消失败' });
      return errorEnvelope(err, { capability: task.capability, taskId: task.taskId });
    }
    // 取消成功：按供应商实际/可能计费结算；取消钩子可证明未计费（charged:false）则释放。
    const chargedFalse = r.charged === false || r.charged === 0;
    let outcome = { kind: 'cancel', provenUncharged: chargedFalse, providerUsage: r.providerUsage ?? null, message: '任务已取消' };
    if (!chargedFalse) {
      if (Number.isSafeInteger(r.settledMicros) && r.settledMicros >= 0) { outcome.settledOverride = r.settledMicros; outcome.unverified = r.unverified === true; }
      else {
        const s = await computeSettlement(task, route, { kind: 'cancel', providerUsage: r.providerUsage ?? null });
        outcome.settledOverride = s.settledMicros; outcome.unverified = s.unverified; outcome.quantity = s.quantity; outcome.unit = s.unit;
      }
    }
    const finalTask = await finalizeTask(task.taskId, route, outcome);
    kick(pollIntervalMs);
    return buildEnvelope(finalTask);
  }

  // ── 后台推进/超时/取消清理 ─────────────────────────────────────────────────
  function hasAwaiting() {
    try { return store.listTaskFiles().some((t) => t.awaiting === true && isPending(t)); } catch { return false; }
  }
  function kick(delay = tickIntervalMs) {
    if (!autoTick || closed || timer) return;
    timer = setTimeout(() => {
      timer = null;
      tickTasks().catch(() => {});
    }, Math.max(5, Number(delay) || tickIntervalMs));
    timer.unref?.();
  }

  async function tickTasks(nowMs = now(), onlyTaskId = null) {
    if (closed) return;
    let tasks = [];
    try { tasks = store.listTaskFiles(); } catch { tasks = []; }
    for (const listed of tasks) {
      if (onlyTaskId && listed.taskId !== onlyTaskId) continue;
      if (listed.awaiting !== true || !isPending(listed) || busyTasks.has(listed.taskId)) continue;
      busyTasks.add(listed.taskId);
      try {
        const task = store.readTask(listed.taskId);
        if (!task || task.awaiting !== true || !isPending(task)) continue;
        const entry = registry?.get(task.adapterId);
        if (!entry) { await finalizeTask(task.taskId, { entry: { hooks: {} }, capability: task.capability }, { kind: 'error', error: makeError('CAPABILITY_UNAVAILABLE', { message: '适配器在任务运行期间被移除' }) }); continue; }
        const route = { entry, capability: task.capability, mode: task.mode };
        const ms = Math.max(nowMs, now());
        if (task.deadlineAt && ms >= task.deadlineAt) {
          let outcome = { kind: 'timeout', message: '适配器执行超时' };
          if (task.billable) {
            // 超时保守按预估结算 unverified；不采信供应商事后可能给出的"实际值"（可等主人对账 adjust）。
            outcome = { ...outcome, settledOverride: task.estimateMicros, unverified: true };
          }
          await finalizeTask(task.taskId, route, outcome);
          continue;
        }
        if (typeof entry.hooks.poll !== 'function') continue;
        let r;
        try { r = await entry.hooks.poll({ task: publicTask(task), now: ms, providerTaskId: task.providerTaskId ?? null }); }
        catch {
          await withMutex(async () => { const t = store.readTask(task.taskId); if (t && t.awaiting && isPending(t.state)) { t.pollFailures = (t.pollFailures || 0) + 1; t.updatedAt = nowIso(ms); store.writeTask(t); if (t.pollFailures >= 3) { t.pollError = true; } } });
          const t = store.readTask(task.taskId);
          if (t?.pollError) await finalizeTask(task.taskId, route, { kind: 'error', error: makeError('CAPABILITY_PROVIDER_ERROR', { message: '轮询适配器任务连续失败' }) });
          continue;
        }
        await handleReturned(task.taskId, route, r, { fromPoll: true });
      } catch { /* 单个任务推进失败不影响其它任务；超时/下次轮询兜底 */ }
      finally { busyTasks.delete(listed.taskId); }
    }
    if (!closed && hasAwaiting()) kick(tickIntervalMs);
  }

  // ── owner 控制面数据 ───────────────────────────────────────────────────────
  async function publicAdapter(entry, budget) {
    const m = entry.manifest;
    const billable = m.cost.billable === true;
    const paid = budget?.paidAdapters?.[m.id];
    return {
      id: m.id, displayName: m.displayName, description: m.description || '', version: m.version, kind: m.kind, origin: m.origin, billable,
      enabled: billable ? paid?.enabled === true : true,
      capabilities: m.capabilities.map((c) => ({ id: c.id, modes: c.modes || [], cancel: c.cancel, async: c.async, streaming: c.streaming, models: (c.models || []).map((x) => ({ id: x.id, label: x.label, deprecated: x.deprecated === true })) })),
      secrets: await Promise.all((m.secrets || []).map(async (s) => ({ ref: s.ref, purpose: s.purpose, required: s.required, configured: await credentialConfigured(s.ref) }))),
      health: entry.health || { state: 'unconfigured', reasons: [] },
      cost: { billable, unit: m.cost.unit || 'request', currency: m.cost.currency || 'CNY', pricingCount: Array.isArray(m.cost.pricing) ? m.cost.pricing.length : 0, estimate: m.cost.estimate },
      access: { callers: m.access.callers, network: m.access.network, readsLocalFiles: m.access.readsLocalFiles, uploadsUserMedia: m.access.uploadsUserMedia, externalSend: m.access.externalSend },
      source: m.source,
    };
  }

  function grantsView(budget, state) {
    const list = Array.isArray(budget?.oneTimeGrants) ? budget.oneTimeGrants : [];
    return list.map((g) => {
      const lt = Object.values(state?.tasks || {}).find((t) => t.grantId === g.grantId);
      return { ...g, consumedByTaskId: g.consumedByTaskId || lt?.taskId || null, ledgerConsumed: Boolean(lt), effective: grantProblem({ ...g, consumedByTaskId: g.consumedByTaskId || lt?.taskId || null }, { nowMs: now(), adapterId: g.adapterId, capability: g.capability, model: g.model || undefined }) === null };
    });
  }

  async function statusReport() {
    await ensureReady();
    await refreshHealth({ force: false });
    const budgetRead = store.readBudget();
    const prefsRead = store.readPreferences();
    const { state } = loadState();
    const view = budgetView(state, budgetRead.budget, { nowMs: now(), tzOffsetMinutes: tz });
    const recent = store.listTaskFiles().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 20).map((t) => ({
      taskId: t.taskId, state: t.state, capability: t.capability, adapterId: t.adapterId, model: t.model, origin: t.origin,
      createdAt: t.createdAt, updatedAt: t.updatedAt, billable: t.billable === true, estimatedCostMicros: t.billable ? t.estimateMicros : 0,
      settledCostMicros: t.billable ? (Number.isFinite(t.settledMicros) ? t.settledMicros : 0) : 0, unverified: t.unverified === true, errorCode: t.error?.code || null,
    }));
    return {
      ok: true, version,
      adapters: await Promise.all(sortedRegistry().map((e) => publicAdapter(e, budgetRead.budget))),
      invalidAdapters: registry.invalid().map((x) => ({ adapterId: x.adapterId, code: x.code, errors: x.errors })),
      budget: { ...budgetRead.budget, oneTimeGrants: grantsView(budgetRead.budget, state) },
      budgetView: view,
      preferences: prefsRead.preferences,
      recentTasks: recent,
      recovery: lastRecovery,
      storage: { backups: store.listBackups().length },
      note: '账本只约束 GENZAI 受控能力通道（home_capability/经内核的适配器调用）；不覆盖 DSH 自身对话 token 与主人在其他软件中的手动消费。',
      limitsRecovered: budgetRead.recovered === true, preferencesRecovered: prefsRead.recovered === true,
    };
  }

  async function getPreferencesView() {
    await ensureReady();
    const r = store.readPreferences();
    return { ok: true, preferences: r.preferences, recovered: r.recovered === true };
  }

  async function updatePreferences(body = {}) {
    await ensureReady();
    if (!isPlainObject(body)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: '请求体必须是对象' };
    for (const k of Object.keys(body)) if (!['defaults', 'fallback', 'textAssignments'].includes(k)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `不支持的字段：${k}` };
    const nowMs = now();
    return critical(async () => {
      const current = store.readPreferences().preferences;
      const next = { ...current, schemaVersion: 1, updatedAt: nowIso(nowMs), updatedBy: 'owner' };
      for (const k of ['defaults', 'fallback', 'textAssignments']) if (body[k] !== undefined) next[k] = body[k];
      const check = validatePreferencesDoc(next);
      if (!check.ok) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `偏好不合法：${check.errors[0].path} ${check.errors[0].message}`, issues: check.errors.slice(0, 10) };
      // P76-S3：textAssignments 里显式写出的 provider/model 必须真实存在于 DSH 目录（不存模型目录副本，不写死旧 Ollama 模型）。
      if (body.textAssignments !== undefined && typeof options.validateTextAssignments === 'function') {
        let problems = [];
        try { problems = await options.validateTextAssignments(next.textAssignments || {}); } catch { problems = ['DSH 模型目录暂时不可用，无法校验文字分配']; }
        if (Array.isArray(problems) && problems.length) {
          return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `文字分配不合法：${String(problems[0]).slice(0, 200)}`, issues: problems.slice(0, 10).map((message) => ({ path: '$.textAssignments', message })) };
        }
      }
      // defaults 必须指向已注册且支持该能力的适配器/模型。
      for (const [cap, raw] of Object.entries(next.defaults)) {
        const adapterId = typeof raw === 'string' ? raw : raw.adapter;
        const modelId = typeof raw === 'string' ? undefined : raw.model;
        const entry = registry.get(adapterId);
        if (!entry || entry.manifest.kind !== 'model') return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `defaults.${cap}: 找不到模型适配器 ${adapterId}` };
        if (!entry.manifest.capabilities.some((c) => c.id === cap)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `defaults.${cap}: 适配器 ${adapterId} 不提供该能力` };
        if (modelId && !modelFor(entry, cap, modelId)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `defaults.${cap}: 适配器 ${adapterId} 没有模型 ${modelId}` };
      }
      store.writePreferences(next);
      return { ok: true, preferences: next };
    });
  }

  async function getBudgetView() {
    await ensureReady();
    const r = store.readBudget();
    const { state } = loadState();
    const view = budgetView(state, r.budget, { nowMs: now(), tzOffsetMinutes: tz });
    return { ok: true, budget: { ...r.budget, oneTimeGrants: grantsView(r.budget, state) }, view, recovered: r.recovered === true };
  }

  async function appendOwnerAudit(events, existing, base) {
    return appendChained(events, existing);
  }

  async function updateBudget(body = {}) {
    await ensureReady();
    if (!isPlainObject(body)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: '请求体必须是对象' };
    const action = body.action;
    if (!['set', 'grant', 'revokeGrant', 'resume'].includes(action)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'action 只支持 set / grant / revokeGrant / resume' };
    const nowMs = now();
    const at = nowIso(nowMs);
    const { dayKey, monthKey } = keysAt(nowMs);
    return critical(async () => {
      const read = store.readBudget();
      const budget = JSON.parse(JSON.stringify(read.budget));
      const { events, state } = loadState();
      const audit = [];
      const baseAudit = (kind, extra = {}) => ({ id: `ev_${kind}_${randomBytes(8).toString('hex')}`, seq: 0, at, kind, taskId: '', dayKey, monthKey, amountMicros: 0, adapterId: '', capability: '', model: '', origin: 'owner', note: '', ...extra });
      const bump = () => { budget.updatedAt = at; budget.updatedBy = 'owner'; budget.version = (Number.isInteger(budget.version) ? budget.version : 1) + 1; };
      if (action === 'set') {
        for (const k of Object.keys(body)) if (!['action', 'limits', 'paidAdapters'].includes(k)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `不支持的字段：${k}` };
        const before = JSON.parse(JSON.stringify(budget.limits));
        const limitsChanged = [];
        if (body.limits !== undefined) {
          if (!isPlainObject(body.limits)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'limits 必须是对象' };
          for (const k of Object.keys(body.limits)) {
            if (!['perTaskMicros', 'dailyMicros', 'monthlyMicros'].includes(k)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `limits 不支持 ${k}` };
            const v = body.limits[k];
            if (!Number.isSafeInteger(v) || v < 0 || v > MAX_MICROS) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `limits.${k} 必须是 0–${MAX_MICROS} 的整数微元（不接受负数/小数/字符串/NaN）` };
            budget.limits[k] = v; limitsChanged.push({ key: k, oldValue: before[k], newValue: v });
          }
        }
        const paidChanged = [];
        if (body.paidAdapters !== undefined) {
          if (!isPlainObject(body.paidAdapters)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'paidAdapters 必须是对象' };
          for (const [id, v] of Object.entries(body.paidAdapters)) {
            if (!isPlainObject(v) || typeof v.enabled !== 'boolean' || Object.keys(v).some((k) => k !== 'enabled')) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `paidAdapters.${id} 只接受 {enabled:boolean}` };
            const entry = registry.get(id);
            if (!entry || entry.manifest.kind !== 'model') return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `paidAdapters.${id}: 找不到模型适配器` };
            if (entry.manifest.cost.billable !== true) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `paidAdapters.${id}: 该适配器是免费的，不需要付费启用` };
            const oldEnabled = budget.paidAdapters[id]?.enabled === true;
            budget.paidAdapters[id] = { enabled: v.enabled, updatedAt: at };
            paidChanged.push({ adapterId: id, oldEnabled, newEnabled: v.enabled });
          }
        }
        bump();
        audit.push(baseAudit('budget', { note: 'budget:set', changes: { who: 'owner', limits: limitsChanged, paidAdapters: paidChanged } }));
        // 主人在被 overrun 暂停期间改额/显式操作预算 → 视为已处理，解除暂停。
        if (state.paused && isPauseActiveAt(state, dayKey, monthKey)) audit.push(baseAudit('resume', { note: 'owner adjusted budget' }));
        store.writeBudget(budget);
      } else if (action === 'grant') {
        for (const k of Object.keys(body)) if (!['action', 'adapterId', 'capability', 'model', 'maxMicros', 'ttlMs', 'expiresAt', 'note'].includes(k)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `不支持的字段：${k}` };
        const entry = registry.get(body.adapterId);
        if (!entry || entry.manifest.kind !== 'model') return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'adapterId 不存在' };
        if (entry.manifest.cost.billable !== true) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: '一次性授权只用于付费适配器' };
        if (!MODEL_CAPABILITIES.includes(body.capability) || !entry.manifest.capabilities.some((c) => c.id === body.capability)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'capability 不是该适配器声明的能力' };
        if (body.model !== undefined && !modelFor(entry, body.capability, body.model)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'model 不是该适配器在此能力下声明的模型' };
        if (!Number.isSafeInteger(body.maxMicros) || body.maxMicros <= 0 || body.maxMicros > MAX_MICROS) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `maxMicros 必须是 1–${MAX_MICROS} 的整数微元` };
        let expiresMs;
        if (body.expiresAt !== undefined) {
          expiresMs = Date.parse(String(body.expiresAt));
          if (!Number.isFinite(expiresMs)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'expiresAt 必须是 ISO 时间' };
        } else {
          let ttl = body.ttlMs === undefined ? GTTL : body.ttlMs;
          if (!Number.isSafeInteger(ttl) || ttl < 1000 || ttl > GRANT_MAX_TTL_MS) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `ttlMs 必须是 1000–${GRANT_MAX_TTL_MS} 的整数毫秒` };
          expiresMs = nowMs + ttl;
        }
        if (expiresMs <= nowMs) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'expiresAt 必须晚于当前时间' };
        if (expiresMs > nowMs + GRANT_MAX_TTL_MS) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `一次性授权有效期最长 ${GRANT_MAX_TTL_MS / 3600000} 小时（短期）` };
        if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 200 || sanitizeText(body.note, 200) !== body.note.trim())) {
          if (typeof body.note !== 'string' || body.note.length > 200) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'note 必须是不超过 200 字的纯文本' };
        }
        if (budget.oneTimeGrants.length >= 500) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: '一次性授权条数已达上限' };
        const grant = {
          grantId: safeGrantId(), adapterId: body.adapterId, capability: body.capability, ...(body.model !== undefined ? { model: body.model } : {}),
          maxMicros: body.maxMicros, expiresAt: nowIso(expiresMs), createdAt: at, createdBy: 'owner', consumedByTaskId: null, revokedAt: null,
          ...(body.note !== undefined ? { note: sanitizeText(body.note, 200) } : {}),
        };
        budget.oneTimeGrants.push(grant); bump();
        audit.push(baseAudit('grant', { note: 'grant:create', adapterId: grant.adapterId, capability: grant.capability, model: grant.model || '', amountMicros: grant.maxMicros, ref: grant.grantId }));
        store.writeBudget(budget);
      } else if (action === 'revokeGrant') {
        for (const k of Object.keys(body)) if (!['action', 'grantId'].includes(k)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `不支持的字段：${k}` };
        const g = budget.oneTimeGrants.find((x) => x.grantId === body.grantId);
        if (!g) return { ok: false, status: 404, code: 'CAPABILITY_INVALID_ARGS', error: '找不到该一次性授权' };
        if (!g.revokedAt) g.revokedAt = at;
        bump();
        audit.push(baseAudit('grant', { note: 'grant:revoke', adapterId: g.adapterId, capability: g.capability, model: g.model || '', amountMicros: 0, ref: g.grantId }));
        store.writeBudget(budget);
      } else if (action === 'resume') {
        for (const k of Object.keys(body)) if (!['action'].includes(k)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `不支持的字段：${k}` };
        audit.push(baseAudit('resume', { note: 'owner resume' }));
      }
      // 修正 audit 事件里的 seq（appendChained 前统一分配）；eventBase 在账本里保留额外字段。
      let seq = state.lastSeq;
      const out = [];
      for (const ev of audit) { seq += 1; const e = { ...ev, seq }; delete e.changes; if (ev.changes) e.changes = ev.changes; out.push(e); }
      if (out.length) appendChained(out, events);
      const { state: after } = loadState();
      const view = budgetView(after, budget, { nowMs, tzOffsetMinutes: tz });
      return { ok: true, budget: { ...budget, oneTimeGrants: grantsView(budget, after) }, view, ...(action === 'grant' ? { grant: budget.oneTimeGrants[budget.oneTimeGrants.length - 1] } : {}) };
    });
  }

  function isPauseActiveAt(state, dayKey, monthKey) {
    const p = state.paused;
    if (!p) return false;
    if (p.clearOn === 'day') return p.dayKey === dayKey;
    if (p.clearOn === 'month') return p.monthKey === monthKey;
    return true;
  }

  async function ledgerView(query = {}) {
    await ensureReady();
    const { events, state } = loadState();
    const day = typeof query.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.day) ? query.day : null;
    const month = typeof query.month === 'string' && /^\d{4}-\d{2}$/.test(query.month) ? query.month : null;
    let limit = Number(query.limit);
    if (!Number.isInteger(limit)) limit = 50;
    limit = Math.max(1, Math.min(500, limit));
    const allow = ['id', 'seq', 'at', 'kind', 'taskId', 'holdId', 'dayKey', 'monthKey', 'amountMicros', 'estimateMicros', 'refundMicros', 'extraMicros', 'releasedMicros', 'adapterId', 'capability', 'model', 'origin', 'grantId', 'quantity', 'unit', 'unverified', 'ref', 'note', 'scopes', 'prevHash', 'hash'];
    const safe = [];
    for (const ev of events) {
      if (day && ev.dayKey !== day) continue;
      if (month && ev.monthKey !== month) continue;
      const row = {};
      for (const k of allow) if (ev[k] !== undefined && ev[k] !== null) row[k] = ev[k];
      if (ev.kind === 'budget' && ev.changes && typeof ev.changes === 'object') {
        const ch = ev.changes;
        row.changes = { who: 'owner', limits: Array.isArray(ch.limits) ? ch.limits.map((x) => ({ key: String(x.key), oldValue: Number(x.oldValue), newValue: Number(x.newValue) })) : [], paidAdapters: Array.isArray(ch.paidAdapters) ? ch.paidAdapters.map((x) => ({ adapterId: String(x.adapterId), oldEnabled: x.oldEnabled === true, newEnabled: x.newEnabled === true })) : [] };
      }
      if (typeof row.note === 'string') row.note = sanitizeText(row.note, 160);
      safe.push(row);
    }
    const budgetV = store.readBudget();
    const view = budgetView(state, budgetV.budget, { nowMs: now(), tzOffsetMinutes: tz });
    return { ok: true, events: safe.slice(-limit), total: safe.length, view, backups: store.listBackups().length, recovered: budgetV.recovered === true };
  }

  /** 主人对账：对未决/未核实任务结算、释放或调整（append-only 事件）。 */
  async function reconcileTask(body = {}) {
    await ensureReady();
    if (!isPlainObject(body)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: '请求体必须是对象' };
    const action = body.action;
    if (!['settle', 'release', 'adjust'].includes(action)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'action 只支持 settle / release / adjust' };
    const taskId = String(body.taskId || '');
    if (!/^cap_[A-Za-z0-9_-]{8,48}$/.test(taskId)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'taskId 形状不合法' };
    const note = typeof body.note === 'string' ? sanitizeText(body.note, 120) : 'owner reconcile';
    const nowMs = now();
    return critical(async () => {
      const task = store.readTask(taskId);
      if (!task) return { ok: false, status: 404, code: 'CAPABILITY_TASK_NOT_FOUND', error: '找不到该任务' };
      const { events, state } = loadState();
      const budget = store.readBudget().budget;
      const lt = state.tasks[taskId];
      if (!task.billable) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: '免费任务没有金额可对账' };
      if (!lt) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: '任务没有账本记录' };
      let plan;
      if (action === 'settle') {
        if (body.settledMicros !== undefined && (!Number.isSafeInteger(body.settledMicros) || body.settledMicros < 0)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'settledMicros 必须是非负整数微元' };
        const settled = body.settledMicros !== undefined ? body.settledMicros : (lt.status === 'open' ? task.estimateMicros : taskCurrentSettled(lt));
        plan = planSettle({ state, budget, nowMs, taskId, settledMicros: settled, quantity: Number.isFinite(body.quantity) ? body.quantity : null, unit: task.unit || null, unverified: body.unverified === true || body.verified !== true, note, tzOffsetMinutes: tz });
        if (plan.ok && !plan.duplicate && lt.status === 'open') {
          // 主人确认结算后，任务状态记为 failed（无结果）但费用已实；保留 unknown 语义以便页面看到"无结果"。
          task.reconciledAt = nowIso(nowMs); task.ownerSettled = true;
        }
      } else if (action === 'release') {
        plan = planRelease({ state, budget, nowMs, taskId, reason: note, tzOffsetMinutes: tz });
        if (plan.ok && !plan.duplicate) { task.reconciledAt = nowIso(nowMs); task.ownerReleased = true; }
      } else {
        if (!Number.isSafeInteger(body.settledMicros) || body.settledMicros < 0) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'adjust 需要 settledMicros（非负整数微元）' };
        plan = planAdjust({ state, budget, nowMs, taskId, settledMicros: body.settledMicros, note, tzOffsetMinutes: tz });
        if (plan.ok && !plan.duplicate) { task.reconciledAt = nowIso(nowMs); }
      }
      if (!plan.ok) return { ok: false, status: 400, code: plan.error.code, error: plan.error.error, hint: plan.error.hint };
      if (Array.isArray(plan.events) && plan.events.length) appendChained(plan.events, events);
      if (task.reconciledAt) {
        task.awaiting = false; task.updatedAt = nowIso(nowMs);
        if (lt.status === 'open' && action !== 'adjust') { task.state = 'unknown'; task.error = task.error || makeError('CAPABILITY_INTERNAL', { message: '主人已对账', hint: '已按对账结果入账' }); }
        const settleEv = Array.isArray(plan.events) ? plan.events.find((e) => e.kind === 'settle') : null;
        if (action === 'settle' && settleEv) {
          task.unverified = settleEv.unverified === true; task.settledMicros = settleEv.amountMicros;
          if (typeof settleEv.quantity === 'number') task.quantity = settleEv.quantity;
          if (typeof settleEv.unit === 'string') task.unit = settleEv.unit;
        } else if (action === 'release') {
          task.unverified = false; task.settledMicros = 0; task.releasedByOwner = true;
        } else if (action === 'adjust' && plan.ok) {
          task.unverified = false; task.settledMicros = body.settledMicros;
        }
        store.writeTask(task);
      }
      return { ok: true, duplicate: plan.duplicate === true, envelope: buildEnvelope(store.readTask(taskId)) };
    });
  }

  async function probe(body = {}) {
    await ensureReady();
    const adapterId = typeof body?.adapterId === 'string' ? body.adapterId : null;
    if (adapterId && !registry.get(adapterId)) return { ok: false, status: 404, code: 'CAPABILITY_ADAPTER_NOT_FOUND', error: '找不到该适配器' };
    await refreshHealth({ force: true, adapterId });
    const ids = adapterId ? [adapterId] : sortedRegistry().map((e) => e.manifest.id);
    return {
      ok: true,
      results: ids.map((id) => ({ adapterId: id, health: registry.get(id)?.health || null })),
      note: 'S2 的 probe 只做只读健康探测（不调用 execute、不发起付费/生成请求）；付费探活留给对应能力阶段并由主人显式确认。',
    };
  }

  // ── P76-S3：文字内部调用（后台小任务/旧工具兼容/主人页面测试）与 Qwen4 启动器配置 ───────────────
  function noTextAdapterError(provider, model) {
    const raw = String(provider || '').trim();
    const pid = canonicalTextProvider(raw);
    const mid = String(model || '').trim();
    const kind = providerKind(pid);
    if (kind === 'legacy-alias') {
      return makeError('CAPABILITY_NOT_CONFIGURED', {
        message: `旧分系统路由 ${raw}/${mid || '（未指定模型）'} 已不再使用；DeepSeek 统一走 deepseek-official`,
        hint: `请把文字分配改到 deepseek-official/${mid || 'deepseek-flash'} 或文字页其它可用模型；旧路由名不再用于新调用`,
      });
    }
    if (kind === 'cloud') {
      return makeError('CAPABILITY_PRICE_UNKNOWN', {
        message: `云端文字 ${pid}/${mid || '（未指定模型）'} 尚未核实价格并接入受控账本，本次没有发起请求`,
        hint: '请主人核实官方价格并配置受控适配器与额度，或在文字页切回本地 Qwen4 / 跟随 DSH 默认',
      });
    }
    return makeError('CAPABILITY_NOT_CONFIGURED', {
      message: pid ? `DSH 文字模型 ${pid}/${mid || '（未指定模型）'} 还没有接入受控文字适配器` : '没有可用的 DSH 文字模型（也没有可跟随的 DSH 默认模型）',
      hint: '到文字页查看 DSH 模型目录与原因；本地 Qwen4 / Ollama 免费，云端未核价前不会自动调用',
    });
  }

  /**
   * 受信任内部文字调用：只由宿主里的后台任务/旧工具兼容/主人页面测试调用；不经 MCP 回环，不读工具参数里的 origin。
   * origin='system'（后台）、'external'（旧 home_local_text 兼容，仅免费可走）、ownerTest=true（DSH 鉴权后的主人页面测试）。
   */
  async function runTextInternal({
    provider = '', model = '', adapter = '', params = {}, origin = 'system', session = 'text-background',
    ownerTest = false, waitMs = 30000, idempotencyKey,
  } = {}) {
    await ensureReady();
    const trustedOrigin = ownerTest ? 'owner' : (ORIGINS.includes(origin) ? origin : 'external');
    // P76-FIX-S1：旧 genzai-*/xxx 读取时自动归一到 deepseek-official/xxx（只读兼容；新调用只用统一提供方）。
    provider = canonicalTextProvider(provider);
    let adapterId = String(adapter || '').trim();
    if (!adapterId) adapterId = adapterIdForDshModel(registry, String(provider || '').trim(), String(model || '').trim()) || '';
    if (!adapterId) {
      return errorEnvelope(noTextAdapterError(provider, model), { capability: 'text' });
    }
    const entry = registry.get(adapterId);
    if (!entry) return errorEnvelope(makeError('CAPABILITY_ADAPTER_NOT_FOUND', { message: `找不到文字适配器 ${adapterId}` }), { capability: 'text' });
    let modelId = String(model || '').trim();
    if (!modelId) {
      const cap = (entry.manifest.capabilities || []).find((c) => c.id === 'text');
      const first = (cap?.models || []).find((m) => m.deprecated !== true) || (cap?.models || [])[0];
      modelId = String(first?.id || '');
    }
    if (!modelId) return errorEnvelope(noTextAdapterError(provider, model), { capability: 'text' });
    const args = {
      action: 'run', capability: 'text', adapter: adapterId, model: modelId, params,
      ...(Number.isInteger(waitMs) ? { waitMs: Math.max(0, Math.min(30000, waitMs)) } : {}),
      ...(typeof idempotencyKey === 'string' ? { idempotencyKey } : {}),
    };
    const safeSession = String(session || 'text-background').slice(0, 120);
    const context = {
      scope: 'main', __internalTrustedOrigin: true, origin: trustedOrigin,
      internalTask: true, ownerConsole: ownerTest === true, session: safeSession,
    };
    return invoke('run', args, context);
  }

  async function runOwnerTextTest({ provider = '', model = '', adapter = '', prompt = '只回复：文字模型正常', maxTokens = 48 } = {}) {
    provider = canonicalTextProvider(provider);
    return runTextInternal({
      provider, model, adapter, ownerTest: true, session: 'owner-console-text-test', waitMs: 30000,
      params: { prompt: String(prompt || '只回复：文字模型正常').slice(0, 500), maxTokens: Math.max(1, Math.min(256, Number(maxTokens) || 48)), temperature: 0 },
    });
  }

  /** 给内部预览（pet-vision 等只能用本地免费直连流的调用者）查目标与适配器健康；不执行模型。 */
  async function resolveTextTarget({ provider = '', model = '', adapter = '', forceHealth = false } = {}) {
    await ensureReady();
    const pid = canonicalTextProvider(provider);
    const mid = String(model || '').trim();
    let adapterId = String(adapter || '').trim();
    if (!adapterId) adapterId = adapterIdForDshModel(registry, pid, mid) || '';
    if (!adapterId) return { ok: false, error: noTextAdapterError(pid, mid), adapterId: null, billable: false, health: null };
    const entry = registry.get(adapterId);
    if (!entry) return { ok: false, error: makeError('CAPABILITY_ADAPTER_NOT_FOUND'), adapterId, billable: false, health: null };
    try { await refreshHealth({ force: forceHealth === true, adapterId }); } catch {}
    const health = entry.health || { state: 'unconfigured', reasons: [] };
    const billable = entry.manifest.cost.billable === true;
    if (health.state !== 'ready') {
      const code = health.state === 'unconfigured' ? 'CAPABILITY_NOT_CONFIGURED' : 'CAPABILITY_UNAVAILABLE';
      const reason = Array.isArray(health.reasons) && health.reasons[0] ? health.reasons[0].hint : '模型当前不可用';
      return { ok: false, error: makeError(code, { message: reason }), adapterId, model: mid, billable, health };
    }
    return { ok: true, adapterId, provider: pid, model: mid, billable, health, entry };
  }

  function readLauncherConfigRaw() {
    return store.readTextLauncher({ ...DEFAULT_LAUNCHER_CONFIG }).config;
  }

  async function getTextLauncher() {
    await ensureReady();
    const read = store.readTextLauncher({ ...DEFAULT_LAUNCHER_CONFIG });
    const merged = { ...DEFAULT_LAUNCHER_CONFIG, ...(read.config || {}), schemaVersion: 2, adapterId: DEFAULT_LAUNCHER_CONFIG.adapterId };
    // 旧 schemaVersion 1 的配置（enabled/executable/args）升级：只保留可迁移的数值字段，其余用默认；executable/args 不再被接受/执行。
    delete merged.enabled; delete merged.executable; delete merged.args;
    for (const k of Object.keys(merged)) if (!(k in DEFAULT_LAUNCHER_CONFIG)) delete merged[k];
    const check = validateLauncherConfig(merged);
    return { ok: true, config: normalizeLauncherConfig(read.config), valid: check.ok, issues: check.errors.slice(0, 5), exists: read.exists === true, recovered: read.recovered === true };
  }

  async function updateTextLauncher(body = {}) {
    await ensureReady();
    if (!isPlainObject(body)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: '请求体必须是对象' };
    const editable = ['autoStart', 'keepAlive', 'timeoutMs', 'pollIntervalMs', 'cooldownMs', 'minFreeVramMiB', 'minFreeRamMiB', 'backendScript', 'modelPath', 'mmprojPath', 'confirm'];
    for (const k of Object.keys(body)) if (!editable.includes(k)) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: `不支持的字段：${k}` };
    if (body.confirm !== undefined && body.confirm !== true) return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'confirm 只接受 true（不保存）' };
    const nowMs = now();
    return critical(async () => {
      const current = readLauncherConfigRaw();
      const base = normalizeLauncherConfig({ ...DEFAULT_LAUNCHER_CONFIG, ...(current || {}) });
      const candidate = { ...base, schemaVersion: 2, adapterId: DEFAULT_LAUNCHER_CONFIG.adapterId, updatedAt: nowIso(nowMs), updatedBy: 'owner' };
      for (const k of editable) if (k !== 'confirm' && body[k] !== undefined) candidate[k] = body[k];
      const check = validateLauncherConfig(candidate);
      if (!check.ok) return { ok: false, status: 400, code: 'QWEN4_LAUNCHER_CONFIG_INVALID', error: check.errors[0].message, issues: check.errors.slice(0, 10) };
      store.writeTextLauncher(check.config);
      return { ok: true, config: check.config };
    });
  }

  async function invoke(action, rawArgs, context = {}) {
    await ensureReady();
    if (String(context.scope ?? '') !== 'main') return errorEnvelope(makeError('CAPABILITY_DENIED_SCOPE'));
    const checked = validateToolArgs(rawArgs);
    if (!checked.ok) return errorEnvelope(checked.error, { capability: typeof rawArgs?.capability === 'string' && MODEL_CAPABILITIES.includes(rawArgs.capability) ? rawArgs.capability : undefined });
    if (checked.args.action !== action) return errorEnvelope(makeError('CAPABILITY_INVALID_ARGS', { message: 'action 不一致', details: { field: 'action' } }));
    try {
      if (action === 'list') return await listAction(checked.args, context);
      if (action === 'run') return await runAction(checked.args, context);
      if (action === 'status') { const [env] = await statusAction(checked.args, context); return env; }
      if (action === 'cancel') return await cancelAction(checked.args, context);
    } catch (error) {
      log('invoke 未预期错误', String(error?.code || 'CAPABILITY_INTERNAL'));
      return errorEnvelope(makeError('CAPABILITY_INTERNAL'), { capability: checked.args.capability });
    }
    return errorEnvelope(makeError('CAPABILITY_INVALID_ARGS'));
  }

  /** 未注册但真实声明过的候选来源（画画 MuzeAI/云备选、云听音等）：只给只读卡片用安全字段，不带 hint/路径/凭据引用。 */
  function declaredList() {
    let raw = [];
    try { raw = typeof declaredSources === 'function' ? declaredSources() : (Array.isArray(declaredSources) ? declaredSources : []); } catch { raw = []; }
    return (Array.isArray(raw) ? raw : [])
      .filter((d) => d && typeof d === 'object' && MODEL_CAPABILITIES.includes(d.capability))
      .map((d) => ({
        id: String(d.id ?? '').slice(0, 80), capability: d.capability, displayName: String(d.displayName ?? '').replace(/[\r\n]+/g, ' ').slice(0, 80),
        state: String(d.state || 'unconfigured'), code: String(d.code || ''), billable: d.billable === true, unit: String(d.unit || 'request'), origin: String(d.origin || 'cloud'),
      }));
  }

  async function listAction(args, context) {
    await refreshHealth({});
    const origin = originOf(context);
    const budgetRead = store.readBudget();
    const budget = budgetRead.budget;
    const prefs = store.readPreferences().preferences;
    const { state } = loadState();
    const view = budgetView(state, budget, { nowMs: now(), tzOffsetMinutes: tz });
    const allEntries = [];
    for (const id of MODEL_CAPABILITIES) {
      const cands = sortCandidates(registry.candidates({ capability: id }).filter((e) => e.manifest.kind === 'model'));
      const listed = cands; // 先算全量（健康三态 + 启用/计费单位）供能力卡使用；对角色返回时再按 includeUnavailable 过滤。
      const adaptersAll = listed.map((e) => {
        const capDef = e.manifest.capabilities.find((c) => c.id === id);
        const billable = e.manifest.cost.billable === true;
        return {
          id: e.manifest.id, displayName: e.manifest.displayName, origin: e.manifest.origin, billable,
          enabled: billable ? budget.paidAdapters?.[e.manifest.id]?.enabled === true : true,
          unit: e.manifest.cost.unit || 'request',
          health: { state: e.health?.state || 'unconfigured', reasons: e.health?.reasons || [] },
          models: (capDef?.models || []).map((m) => m.id), cancel: capDef?.cancel || 'none',
        };
      });
      const adapters = args.includeUnavailable === true ? adaptersAll : adaptersAll.filter((a) => a.health.state === 'ready');
      const rawPref = prefs.defaults?.[id];
      const prefAdapter = typeof rawPref === 'string' ? rawPref : rawPref?.adapter;
      const prefModel = typeof rawPref === 'object' && rawPref ? rawPref.model : undefined;
      let def = null;
      const prefEntry = prefAdapter ? cands.find((e) => e.manifest.id === prefAdapter) : null;
      if (prefEntry) { const md = modelFor(prefEntry, id, prefModel); if (md) def = { adapter: prefEntry.manifest.id, model: md.id }; }
      if (!def) {
        const first = cands.find((e) => e.health?.state === 'ready' && e.manifest.cost.billable !== true) || cands.find((e) => e.health?.state === 'ready');
        if (first) { const md = modelFor(first, id, undefined); if (md) def = { adapter: first.manifest.id, model: md.id }; }
      }
      const paidAllowedForYou = origin === 'owner' && view.capsSet && cands.some((e) => e.manifest.cost.billable === true && budget.paidAdapters?.[e.manifest.id]?.enabled === true && e.health?.state === 'ready');
      const paidReady = view.capsSet === true && adaptersAll.some((a) => a.billable === true && a.enabled === true && a.health.state === 'ready');
      let budgetHint;
      if (origin !== 'owner') budgetHint = '付费能力对非主人来源关闭（除主人一次性授权外）；只能使用本地免费项';
      else if (!view.capsSet) budgetHint = '付费能力默认关闭：三档上限默认 0，需主人到额度设置里设上限并启用对应付费适配器；当前优先用本地免费项';
      else if (!paidAllowedForYou) budgetHint = '付费适配器尚未由主人启用或不可用；当前只能使用本地免费项';
      const entry = { id, label: CAPABILITY_LABELS[id], displayName: CAPABILITY_LABELS[id], default: def, adapters, paidAllowedForYou, paidReady };
      if (budgetHint) entry.budgetHint = budgetHint;
      if (!adapters.length) {
        const lines = cands.map((e) => ({ adapter: e.manifest.id, state: e.health?.state || 'unconfigured', reasons: healthReasonsText(e.health) || '未检查' }));
        entry.hint = cands.length ? `当前没有可用适配器：${lines.slice(0, 4).map((l) => `${l.adapter}=${l.state}${l.reasons ? `（${l.reasons}）` : ''}`).join('；')}` : '没有适配器声明这个能力；请主人配置';
      }
      allEntries.push({ entry, adaptersAll });
    }
    const capabilities = (args.capability ? allEntries.filter((x) => x.entry.id === args.capability) : allEntries).map((x) => x.entry);
    const paid = {
      enabledCount: view.paidEnabledCount, dayRemainingMicros: view.dayRemainingMicros, monthRemainingMicros: view.monthRemainingMicros,
      capsSet: view.capsSet === true,
    };
    const declared = declaredList();
    // 能力卡永远从完整 8 项 + 全量适配器状态生成（不受 list 的过滤参数影响），与提示词里的能力卡同源同文本。
    const cardSnapshot = {
      capabilities: allEntries.map((x) => ({ ...x.entry, adapters: x.adaptersAll })),
      paid, declared,
    };
    const card = formatCapabilityCards(cardSnapshot);
    return { ok: true, capabilities, paid, declared, card };
  }

  /** 主循环提示词用：与 home_capability list 返回的 card 同一生成器、同一快照口径。 */
  async function capabilityCard() {
    await ensureReady();
    const r = await listAction({ includeUnavailable: true }, { scope: 'main', session: 'main-prompt' });
    return typeof r?.card === 'string' ? r.card : '';
  }

  function close() {
    closed = true;
    if (timer) { try { clearTimeout(timer); } catch {} timer = null; }
  }

  const service = {
    ensureReady, close, invoke, tick: (ms) => tickTasks(ms ?? now()), waitForTask: (taskId, waitMs) => waitAndBuild(taskId, waitMs), capabilityCard,
    refreshHealth, statusReport, getPreferencesView, updatePreferences, getBudgetView, updateBudget, ledgerView, reconcileTask, probe,
    runTextInternal, runOwnerTextTest, resolveTextTarget, getTextLauncher, updateTextLauncher, readLauncherConfig: readLauncherConfigRaw,
    buildEnvelope: (task) => buildEnvelope(task), get store() { return store; }, get registry() { return registry; },
    get lastRecovery() { return lastRecovery; }, get closed() { return closed; }, paths: store.files,
  };
  return service;
}
