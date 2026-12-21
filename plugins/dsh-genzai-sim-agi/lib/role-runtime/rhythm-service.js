/**
 * @file plugins/dsh-genzai-sim-agi/lib/role-runtime/rhythm-service.js
 * @role 宿主节律服务（P74-R11）：每个角色唯一的节律调用方；挂在 life-service 的 2 秒 tick 上（onTick），
 *       不新建定时器。每 tick 调 tickRhythm（状态心跳零模型 + 自驱/有活门控）；只有 action==='self'|'active'
 *       才先持久化 changedState，再经 supervisor.wakeMain 以主循环专属 reason 唤醒（带 ≤600 字节律包）。
 * @exports createRhythmService, RHYTHM_KEY_FIELDS, RHYTHM_RETIRED_FIELDS
 * @depends node:fs/path, src/role-runtime/rhythm.js, ./rhythm-store.js, ./life-store.js,
 *          src/subsystems/state.js, src/subsystems/self-work-store.js, src/local-time.js
 * @note 输入口径：
 *       · surface:'main'（只主循环；聊天/执行面不调用本服务）；
 *       · lifeState 来自 life.json 真源（normalizeLife；缺失→awake）；睡眠时 tickRhythm 全门 none；
 *       · config = readQqConfig().config.subsystems.main.rhythm（读时 normalize；quietHours 为空则沿用
 *         subsystems.main.quietStart/quietEnd；enabled 是主人总开关，角色 set-rhythm 不能改）；
 *       · budgetRemaining 来自 tokenBudget.snapshot() 同源额度（total 优先、其次 main；token 上限优先，
 *         其次人民币上限；都未设上限→视为充足；服务缺失/快照异常→undefined→budget-unknown 保守跳过）；
 *       · hasActiveWork 只认真实激活的自选任务（self-work tasks.status==='woke'）与状态为 doing 的计划
 *         （readPlans 提供的 inner-state 计划）；open 计划只进节律包事项，不算有活；
 *       · lastRealActivityAt = max(rhythm.lastRealEventAt, 主循环 state.mainLastEventAt /
 *         mainLastRealActivityAt、lifeLastWake.at)：真实事件/活动后进入冷却窗；节律自己的唤醒不刷新它。
 *       持久化：<charDir>/subsystems/rhythm.json 原子写；读取损坏→安全默认 + 首次覆盖前备份原文；
 *       文件只含时间戳/计数/角色 id。被拦（睡眠/安静/预算/冷却/非主循环/未到点）→ 不调 wakeMain、
 *       不写 mainWakeQueue/console；wakeMain 忙/睡眠被拦时由 supervisor 对 rhythm-* 直接跳过不堆积。
 * @ai 不要在别处再起第二套节律 tick/定时器；不要在这里读真实时钟以外的外部内容或写 prompt 文本模板。
 */
import { resolveTimezone } from '../../../../src/local-time.js';
import {
  normalizeRhythmConfig, tickRhythm, adjustRhythmCadence, buildRhythmPacket,
} from '../../../../src/role-runtime/rhythm.js';
import { patchSubsystemState, readSubsystemState, appendSubsystemAudit } from '../../../../src/subsystems/state.js';
import { readSelfWork } from '../../../../src/subsystems/self-work-store.js';
import { SELF_WORK_KIND_LABELS } from '../../../../src/subsystems/self-work.js';
import { readLifeFile } from './life-store.js';
import { readRhythmFile, writeRhythmFile, backupCorruptRhythm } from './rhythm-store.js';

/** 角色 set-rhythm 可调的字段（enabled 是主人总开关，角色不可改）。 */
export const RHYTHM_KEY_FIELDS = Object.freeze(['selfMinutes', 'activeMinutes']);
/** 旧心跳遗留字段（只读兼容，不再驱动任何调度）。 */
export const RHYTHM_RETIRED_FIELDS = Object.freeze(['mainHeartbeatMs', 'heartbeatBackoff']);

function isObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function textOf(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
function finite(value) { return typeof value === 'number' && Number.isFinite(value) ? value : null; }
function clockText(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) return '';
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return '';
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

/** 由主配置（subsystems.main）合成有效节律配置：rhythm.quietHours 为空→沿用主循环 quietStart/quietEnd。 */
export function effectiveRhythmConfig(mainConfig = {}) {
  const main = isObject(mainConfig) ? mainConfig : {};
  const config = normalizeRhythmConfig(main.rhythm);
  if (!config.quietHours.length) {
    const start = clockText(main.quietStart);
    const end = clockText(main.quietEnd);
    if (start && end && start !== end) config.quietHours = [{ start, end }];
  }
  return config;
}

function selfWorkLabel(task) {
  const kind = String(task?.kind ?? '').trim();
  const label = SELF_WORK_KIND_LABELS[kind] || kind || '自选任务';
  const note = textOf(task?.note, 60);
  return note ? `${label}：${note}` : label;
}

export function createRhythmService({
  readCurrentCharacter = null,
  listCharacters = null,
  characterPaths = null,
  readQqConfig = null,
  saveRhythmConfig = null,
  readPlans = null,
  tokenBudget = null,
  wakeMain = null,
  recoverMain = null,
  log = () => {},
  now = () => Date.now(),
  timeZone = null,
} = {}) {
  let ticking = false;
  let running = false;

  function timeZoneNow() {
    try {
      if (typeof timeZone === 'function') return resolveTimezone(timeZone());
      if (timeZone) return resolveTimezone(timeZone);
      const cfg = typeof readQqConfig === 'function' ? readQqConfig()?.config : null;
      return resolveTimezone(cfg?.timezone || cfg?.timeZone || '');
    } catch { return resolveTimezone(''); }
  }

  function mainConfigNow() {
    try {
      const cfg = typeof readQqConfig === 'function' ? readQqConfig()?.config : null;
      return isObject(cfg?.subsystems?.main) ? cfg.subsystems.main : {};
    } catch { return {}; }
  }

  function configNow() {
    return effectiveRhythmConfig(mainConfigNow());
  }

  function dirOf(characterId) {
    const id = String(characterId ?? '').trim();
    if (!id) return '';
    try {
      const fromPaths = typeof characterPaths === 'function' ? characterPaths(id)?.dir : '';
      if (fromPaths) return String(fromPaths);
    } catch {}
    try {
      const cur = typeof readCurrentCharacter === 'function' ? readCurrentCharacter() : null;
      if (cur?.id === id && cur.dir) return String(cur.dir);
      if (typeof listCharacters === 'function') {
        for (const item of listCharacters() || []) if (item?.id === id && item.dir) return String(item.dir);
      }
    } catch {}
    return '';
  }

  function listTargets() {
    const out = [];
    const seen = new Set();
    const push = (id, dir) => {
      const key = String(id || dir || '');
      if (!key || seen.has(key) || !dir) return;
      seen.add(key);
      out.push({ id: String(id || ''), dir: String(dir) });
    };
    try {
      for (const item of (typeof listCharacters === 'function' ? listCharacters() : []) || []) {
        const dir = (() => { try { return characterPaths?.(item.id)?.dir || item.dir || ''; } catch { return item.dir || ''; } })();
        push(item?.id, dir);
      }
    } catch {}
    try {
      const cur = typeof readCurrentCharacter === 'function' ? readCurrentCharacter() : null;
      if (cur?.id) push(cur.id, cur.dir || (() => { try { return characterPaths?.(cur.id)?.dir || ''; } catch { return ''; } })());
    } catch {}
    return out;
  }

  function fail(code, error, hint = '', status = 400, extra = {}) {
    return { ok: false, code, error, ...(hint ? { hint } : {}), status, ...extra };
  }

  /** token 预算 → 节律门/节律包口径（与 tokenBudget.snapshot 同源；未设上限视为充足；异常→未知保守跳过）。 */
  function budgetNow() {
    let status = null;
    try {
      if (typeof tokenBudget?.snapshot === 'function') status = tokenBudget.snapshot();
      else if (typeof tokenBudget?.status === 'function') status = tokenBudget.status({ timeoutMs: 1500 });
    } catch { status = null; }
    if (!isObject(status)) return { budgetRemaining: undefined, quotaToday: '未提供', known: false, unlimited: false };
    const limits = isObject(status.limits) ? status.limits : {};
    const usage = isObject(status.usage) ? status.usage : {};
    for (const scope of ['total', 'main']) {
      const lim = isObject(limits[scope]) ? limits[scope] : {};
      const use = isObject(usage[scope]) ? usage[scope] : {};
      const tokenLimit = finite(lim.tokens);
      if (tokenLimit !== null && tokenLimit > 0) {
        const remaining = Math.max(0, tokenLimit - Math.max(0, finite(use.tokens) ?? 0));
        return { budgetRemaining: remaining, quotaToday: { remaining, limit: tokenLimit, unit: 'token' }, known: true, unlimited: false };
      }
      const cnyLimit = finite(lim.cny);
      if (cnyLimit !== null && cnyLimit > 0) {
        const remaining = Math.max(0, Math.round((cnyLimit - Math.max(0, finite(use.cost) ?? 0)) * 100) / 100);
        return { budgetRemaining: remaining, quotaToday: `¥${remaining.toFixed(2)}/¥${cnyLimit.toFixed(2)}`, known: true, unlimited: false };
      }
    }
    return { budgetRemaining: Number.MAX_SAFE_INTEGER, quotaToday: '未设上限', known: true, unlimited: true };
  }

  /** 真实活跃工作：只认 self-work.status==='woke' 的任务 + inner-state plans 里 status==='doing' 的计划。 */
  function workNow(characterId, charDir) {
    const plans = [];
    const activeTasks = [];
    let hasActiveWork = false;
    let doc = null;
    try { doc = readSelfWork(charDir, { characterId }); } catch { doc = null; }
    for (const task of (Array.isArray(doc?.tasks) ? doc.tasks : [])) {
      const status = String(task?.status ?? '');
      if (status === 'woke') {
        hasActiveWork = true;
        activeTasks.push(selfWorkLabel(task));
      }
      if (status === 'pending' || status === 'woke') plans.push(selfWorkLabel(task));
    }
    if (typeof readPlans === 'function') {
      let list = [];
      try { list = readPlans(characterId); } catch { list = []; }
      for (const plan of (Array.isArray(list) ? list : [])) {
        if (!isObject(plan)) continue;
        const status = String(plan.status ?? 'open');
        const text = textOf(plan.text ?? plan.title ?? plan.summary, 120);
        if (!text) continue;
        if (status === 'doing') {
          hasActiveWork = true;
          activeTasks.push(text);
        }
        if (status === 'open' || status === 'doing') plans.push(text);
      }
    }
    return { hasActiveWork, plans, activeTasks };
  }

  /** 主循环 state/life 里已有的真实活动标记（不含节律自己的唤醒）。 */
  function realActivityAt(charDir, characterId, rhythmState, at) {
    let latest = Number(rhythmState?.lastRealEventAt) || 0;
    try {
      const st = readSubsystemState(charDir, characterId);
      latest = Math.max(latest, Number(st?.mainLastEventAt) || 0, Number(st?.mainLastRealActivityAt) || 0, Number(st?.lifeLastWake?.at) || 0);
    } catch {}
    // 闹铃/主人唤醒是真实事件：直接读 life.json 的 lastWakeAt（不依赖 life-service 是否已写 state.lifeLastWake）。
    try { latest = Math.max(latest, Number(readLifeFile(charDir, { now: at }).life?.lastWakeAt) || 0); } catch {}
    const n = Number(latest);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), at) : 0;
  }

  async function wakeForBeat(characterId, charDir, at, action, packetText) {
    const reason = action === 'active' ? 'rhythm-active' : 'rhythm-self';
    if (typeof wakeMain !== 'function') return { ok: false, code: 'RHYTHM_NO_WAKE_MAIN', error: '没有注入 wakeMain' };
    const call = async () => {
      try { return await wakeMain({ characterId, reason, detail: packetText, at }); } catch (error) { return { ok: false, error: String(error?.message ?? error) }; }
    };
    let result = await call();
    if (result?.ok === false && (result?.code === 'MAIN_NOT_RUNNING' || result?.skipped === 'not-running' || result?.skipped === 'main-off-runtime') && typeof recoverMain === 'function') {
      try { await recoverMain({ characterId }); } catch (error) { log(`[rhythm] 恢复主循环失败：${String(error?.message ?? error).slice(0, 120)}`); }
      result = await call();
    }
    const accepted = result?.ok !== false;
    try {
      appendSubsystemAudit(charDir, {
        action: 'rhythm-heartbeat', by: 'system', kind: action, reason,
        accepted: accepted === true,
        delivered: result?.delivered === true,
        mode: String(result?.action || result?.mode || result?.skipped || ''),
      });
    } catch {}
    return { accepted, result };
  }

  async function tickOne(target, at) {
    const { id: characterId, dir: charDir } = target;
    const entries = [];
    const intentResult = await processIntent(characterId, charDir, at);
    if (intentResult) entries.push({ characterId, kind: 'intent', action: intentResult.action || '', ok: intentResult.ok !== false, code: intentResult.code || '' });

    const read = readRhythmFile(charDir, { now: at });
    const config = configNow();
    const tz = timeZoneNow();
    const life = readLifeFile(charDir, { now: at, timeZone: tz }).life;
    const budget = budgetNow();
    const work = workNow(characterId, charDir);
    const lastRealActivityAt = realActivityAt(charDir, characterId, read.state, at);
    const result = tickRhythm(read.state, {
      now: at, surface: 'main', lifeState: life.state, config, timeZone: tz,
      budgetRemaining: budget.budgetRemaining, hasActiveWork: work.hasActiveWork, lastRealActivityAt,
    });
    let savedCorrupt = false;
    if (result.changed) {
      if (read.corrupt) savedCorrupt = Boolean(backupCorruptRhythm(charDir, { now: at }));
      writeRhythmFile(charDir, result.changedState, { now: at });
    }
    if (result.action === 'self' || result.action === 'active') {
      // “距上次自驱”= 本次节拍之前的上次模型节拍；不含本次。
      const packet = buildRhythmPacket({
        now: at, timeZone: tz, kind: result.action,
        lastSelfAt: read.state.lastBeatAt,
        lastRealActivityAt: read.state.lastRealEventAt || lastRealActivityAt,
        plans: work.plans, activeTasks: work.activeTasks, quotaToday: budget.quotaToday,
      });
      const wake = await wakeForBeat(characterId, charDir, at, result.action, packet.text);
      entries.push({
        characterId, kind: 'rhythm', action: result.action, event: result.event, reason: result.reason,
        changed: true, stateBeat: result.stateBeat === true, savedCorrupt,
        delivery: {
          ok: wake.result?.ok !== false, delivered: wake.result?.delivered === true,
          queued: wake.result?.queued === true, waiting: wake.result?.waiting === true,
          action: String(wake.result?.action || ''), skipped: String(wake.result?.skipped || ''),
          reason: String(wake.result?.reason || ''),
        },
      });
    } else if (result.changed) {
      entries.push({ characterId, kind: 'state', action: 'none', stateBeat: result.stateBeat === true, reason: result.reason, changed: true, savedCorrupt });
    } else if (entries.length === 0) {
      entries.push({ characterId, kind: 'none', action: 'none', stateBeat: false, reason: result.reason, changed: false });
    }
    return entries;
  }

  async function tick({ at = 0, targets = null } = {}) {
    if (ticking) return { ok: false, skipped: 'busy', results: [] };
    ticking = true;
    const fixedAt = Number(at) > 0 ? Math.round(Number(at)) : 0;
    const list = Array.isArray(targets) ? targets.filter((t) => t && t.id && t.dir) : listTargets();
    const results = [];
    try {
      for (const target of list) {
        const at0 = fixedAt || now();
        try {
          const entries = await tickOne(target, at0);
          for (const entry of entries) results.push(entry);
        } catch (error) {
          log(`[rhythm] tick ${target.id} 异常：${String(error?.message ?? error).slice(0, 160)}`);
          results.push({ characterId: target.id, kind: 'error', ok: false, error: String(error?.message ?? error).slice(0, 160) });
        }
      }
      return { ok: true, at: fixedAt || now(), results };
    } finally {
      ticking = false;
    }
  }

  /** 消费桥接 state.rhythmIntent（set-rhythm：仅 main；只允许 selfMinutes/activeMinutes；enabled 主人专属）。 */
  async function processIntent(characterId, charDir, at) {
    let st = null;
    try { st = readSubsystemState(charDir, characterId); } catch { return null; }
    const intent = st?.rhythmIntent;
    if (!isObject(intent) || !intent.id) return null;
    const intentId = String(intent.id);
    let result;
    if (Number(intent.expiresAt) > 0 && at > Number(intent.expiresAt)) {
      result = fail('RHYTHM_INTENT_EXPIRED', '节律调整请求已过期（宿主未及时处理）', '没有改动任何状态；请重试一次');
    } else if (intent.action !== 'set-rhythm') {
      result = fail('RHYTHM_INTENT_ACTION', `未知节律动作：${String(intent.action ?? '')}`);
    } else if (String(intent.by ?? '') !== 'main') {
      result = fail('RHYTHM_MAIN_ONLY', '只有主循环可以调整自己的节律', '其它来源无权修改节奏', 403);
    } else {
      const changes = isObject(intent.payload?.changes) ? intent.payload.changes : null;
      const errors = [];
      if (!changes) errors.push({ field: '*', code: 'RHYTHM_CADENCE_INVALID', message: 'changes 必须是对象' });
      else {
        if (Object.prototype.hasOwnProperty.call(changes, 'enabled')) {
          result = fail('RHYTHM_ENABLED_OWNER_ONLY', '节律总开关由主人配置管理，角色只能调整 selfMinutes/activeMinutes', '要关掉总开关请主人改 subsystems.main.rhythm.enabled', 403);
        }
        for (const key of Object.keys(changes)) {
          if (key === 'enabled') continue;
          if (!RHYTHM_KEY_FIELDS.includes(key)) errors.push({ field: key, code: 'RHYTHM_CADENCE_FIELD', message: `不支持的节律字段：${key}（只接受 selfMinutes/activeMinutes）` });
        }
      }
      if (!result) {
        if (errors.length) {
          result = fail('RHYTHM_CADENCE_INVALID', errors.map((e) => e.message).join('；'), '节奏没有改动；selfMinutes 5–720、activeMinutes 5–10', 400, { errors });
        } else {
          const cfg = configNow();
          const read = readRhythmFile(charDir, { now: at });
          const adjusted = adjustRhythmCadence(read.state, changes, { now: at, baseConfig: cfg });
          if (!adjusted.ok) {
            result = fail(adjusted.code || 'RHYTHM_CADENCE_INVALID', adjusted.error || '节奏参数无效', 'selfMinutes 5–720、activeMinutes 5–10；节奏没有改动', 400, { errors: adjusted.errors || [] });
          } else if (adjusted.changed === true) {
            let saved = true;
            let saveCode = '';
            if (typeof saveRhythmConfig === 'function') {
              try {
                const saveResult = await saveRhythmConfig({ selfMinutes: adjusted.config.selfMinutes, activeMinutes: adjusted.config.activeMinutes });
                saved = !(saveResult === false || saveResult?.ok === false || saveResult?.conflict === true);
                saveCode = String(saveResult?.code || (saveResult?.conflict ? 'RHYTHM_CONFIG_CONFLICT' : ''));
              } catch (error) {
                saved = false; saveCode = 'RHYTHM_CONFIG_SAVE_FAILED';
                log(`[rhythm] 保存节奏配置失败：${String(error?.message ?? error).slice(0, 120)}`);
              }
            }
            if (!saved) {
              result = fail('RHYTHM_CONFIG_SAVE_FAILED', `节奏配置没有保存成功${saveCode ? `（${saveCode}）` : ''}`, '节奏没有改动；稍后重试', 500);
            } else {
              if (read.corrupt) backupCorruptRhythm(charDir, { now: at });
              writeRhythmFile(charDir, adjusted.state, { now: at });
              result = {
                ok: true, action: 'set-rhythm', changed: true, changedKinds: adjusted.changedKinds,
                rhythm: {
                  enabled: adjusted.config.enabled, selfMinutes: adjusted.config.selfMinutes, activeMinutes: adjusted.config.activeMinutes,
                  stateIntervalSeconds: adjusted.config.stateIntervalSeconds, realEventCooldownMs: adjusted.config.realEventCooldownMs,
                },
                hint: '节奏已调整：下一次从调整时刻起按新间隔计算（不会立即触发）；总开关 enabled 由主人配置管理。',
              };
            }
          } else {
            result = {
              ok: true, action: 'set-rhythm', changed: false, changedKinds: [],
              rhythm: {
                enabled: adjusted.config.enabled, selfMinutes: adjusted.config.selfMinutes, activeMinutes: adjusted.config.activeMinutes,
                stateIntervalSeconds: adjusted.config.stateIntervalSeconds, realEventCooldownMs: adjusted.config.realEventCooldownMs,
              },
              hint: '节奏没有变化（值与当前一致）。',
            };
          }
        }
      }
    }
    const out = { ...result };
    try {
      patchSubsystemState(charDir, characterId, (next) => {
        if (next.rhythmIntent?.id === intentId) next.rhythmIntent = null;
        next.rhythmIntentResult = { id: intentId, at, ...out };
        return next;
      });
    } catch (error) {
      log(`[rhythm] 写意图结果失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
    return out;
  }

  function status(characterId) {
    const id = String(characterId ?? '').trim();
    const dir = dirOf(id);
    if (!dir) return fail('RHYTHM_NO_CHARACTER', '没有这个角色的目录');
    const at = now();
    const read = readRhythmFile(dir, { now: at });
    const config = configNow();
    return {
      ok: true, characterId: id, at,
      config: {
        enabled: config.enabled, selfMinutes: config.selfMinutes, activeMinutes: config.activeMinutes,
        stateIntervalSeconds: config.stateIntervalSeconds, quietHours: config.quietHours,
        minBudgetRemaining: config.minBudgetRemaining, realEventCooldownMs: config.realEventCooldownMs,
      },
      state: {
        startedAt: read.state.startedAt, lastStateAt: read.state.lastStateAt, lastSelfAt: read.state.lastSelfAt,
        lastActiveAt: read.state.lastActiveAt, lastBeatAt: read.state.lastBeatAt, lastBeatKind: read.state.lastBeatKind,
        lastRealEventAt: read.state.lastRealEventAt, adjustedAt: read.state.adjustedAt,
        adjustedSelfAt: read.state.adjustedSelfAt, adjustedActiveAt: read.state.adjustedActiveAt,
        stateBeatCount: read.state.stateBeatCount, beatCount: read.state.beatCount, updatedAt: read.state.updatedAt,
      },
      fileKnown: read.exists === true, corrupt: read.corrupt === true,
    };
  }

  return {
    tick, start() { running = true; }, stop() { running = false; },
    running: () => running,
    timeZone: timeZoneNow,
    config: configNow,
    dirOf,
    get characterTargets() { return listTargets(); },
    processIntent, status,
    readState(characterId) {
      const dir = dirOf(characterId);
      if (!dir) return null;
      return readRhythmFile(dir, { now: now() }).state;
    },
  };
}
