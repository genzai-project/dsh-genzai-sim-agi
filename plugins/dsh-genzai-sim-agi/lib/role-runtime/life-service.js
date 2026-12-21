/**
 * @file plugins/dsh-genzai-sim-agi/lib/role-runtime/life-service.js
 * @role 宿主生命服务（P74-R7）：生命状态/闹铃唯一写入口 + 闹铃调度 tick + 合法唤醒投递（同一 DSH 会话）。
 * @exports createLifeService, LIFE_INTENT_ACTIONS
 * @depends node:fs/path, src/role-runtime/life.js（纯底座）, ./life-store.js, src/subsystems/state.js, src/local-time.js
 * @note 生命周期：index.js 里 start()/stop()（单个 setInterval，2s 默认，unref）；tick 也可被测试直接调用。
 *       - 唯一写：所有 life.json 写入都在本服务内（life-store.writeLifeFile：写前备份 + 原子写 + 审计）。
 *       - 桥接/模型动作经 state.lifeIntent 请求（由 tick 消费，结果写 state.lifeIntentResult，不直接写 life.json）。
 *       - 唤醒只有两类：闹铃到点（fireDueAlarms 已把 state 置 awake，这里再 wakeMain(reason='plan')）与
 *         主人立刻唤醒 wakeNow({by:'owner'}) → wakeMain(reason='manual')；角色不能调用 wakeNow。
 *       - sleeping 期间不投递任何提示；wakeMain 自身也按 life 状态门控（见 supervisor/main-control.js）。
 * @ai 不改 kernel.phase / 不新建/不结束会话（同会话唤醒）；R8 才接全系统冻结与主人控制面路由。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeLife, enterSleep, wakeLife, fireDueAlarms, addAlarm, updateAlarm, cancelAlarm,
  listAlarms, lifeSnapshot, alarmText,
} from '../../../../src/role-runtime/life.js';
import { resolveTimezone } from '../../../../src/local-time.js';
import { readSubsystemState, patchSubsystemState } from '../../../../src/subsystems/state.js';
import { peekConsoleMessages } from '../../../../src/subsystems/console-inbox.js';
import { mailboxUnreadCount } from '../../../../src/subsystems/mailbox.js';
import { readInnerRequests } from '../../../../src/subsystems/requests.js';
import { readCommands } from '../../../../src/subsystems/commands.js';
import { normalizeMainWakeQueue } from '../../../../src/subsystems/main-wake-queue.js';
import { readLifeFile, writeLifeFile, lifePathOf, migrateLegacyLife, markLegacyLifeMigrated } from './life-store.js';

export const LIFE_INTENT_ACTIONS = Object.freeze(['sleep', 'alarm-add', 'alarm-update', 'alarm-cancel', 'alarm-list']);
const DEFAULT_INTERVAL_MS = 2000;

function textOf(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
function clone(value) { return JSON.parse(JSON.stringify(value)); }

export function createLifeService({
  readCurrentCharacter = null,
  listCharacters = null,
  characterPaths = null,
  readQqConfig = null,
  wakeMain = null,
  recoverMain = null,
  // P74-R8：sleep 意图成功后安全收束当前主循环回合（保留同一会话，不产生额外回复）；醒来后重放持久队列。
  onSleep = null,
  onWake = null,
  // P74-R11：宿主节律服务挂在同一个 2 秒 tick 上（不新建定时器）；life 处理完意图/闹铃后调用。
  onTick = null,
  autoMigrate = true,
  log = () => {},
  now = () => Date.now(),
  intervalMs = DEFAULT_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  timeZone = null,
} = {}) {
  let timer = null;
  let running = false;
  let ticking = false;

  function timeZoneNow() {
    try {
      if (typeof timeZone === 'function') return resolveTimezone(timeZone());
      if (timeZone) return resolveTimezone(timeZone);
      const cfg = typeof readQqConfig === 'function' ? readQqConfig()?.config : null;
      return resolveTimezone(cfg?.timezone || cfg?.timeZone || '');
    } catch { return resolveTimezone(''); }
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

  function readLife(charDir, at = now()) {
    return readLifeFile(charDir, { now: at, timeZone: timeZoneNow() }).life;
  }

  function snapshotOf(characterId, life, at = now()) {
    const snap = lifeSnapshot(life, { now: at, timeZone: timeZoneNow() });
    const dir = dirOf(characterId);
    return { characterId: String(characterId || ''), ...snap, ...(dir ? { queues: queueSummary(dir, characterId) } : {}) };
  }

  /** 排队摘要：只给计数（不返回正文/路径/令牌）。 */
  function queueSummary(charDir, characterId, at = now()) {
    const out = { console: 0, mailbox: 0, requests: 0, commands: 0, wakeQueue: 0 };
    try { out.console = peekConsoleMessages(charDir, { limit: 200 }).messages.length; } catch {}
    try { out.mailbox = mailboxUnreadCount(charDir, 'main'); } catch {}
    try { out.requests = readInnerRequests(charDir, { status: 'pending' }).items.length; } catch {}
    try {
      const st = readSubsystemState(charDir, characterId);
      out.wakeQueue = normalizeMainWakeQueue(st?.mainWakeQueue, { now: at }).items.length;
      const active = new Set(['planned', 'running', 'waiting']);
      out.commands = (readCommands(charDir).items || []).filter((c) => active.has(String(c?.state || ''))).length;
    } catch {}
    return out;
  }

  function saveLife(characterId, charDir, life, { action, by = 'system', at = now(), extra = {} } = {}) {
    const act = String(action || 'write');
    const res = writeLifeFile(charDir, life, { now: at, audit: { action: act.startsWith('life-') ? act : `life-${act}`, by, extra } });
    return { ok: true, backup: res.backup };
  }

  function fail(code, error, hint = '', status = 400) {
    return { ok: false, code, error, ...(hint ? { hint } : {}), status };
  }

  /** 角色/主循环动作：只允许 by='main'；wakeNow 只允许 by='owner'（分别由调用方保证）。 */
  function applyAction(characterId, { action, by = 'main', payload = {}, at = now(), enforceBy = true } = {}) {
    const charDir = dirOf(characterId);
    if (!charDir) return fail('LIFE_NO_CHARACTER', '没有这个角色的目录', '先确认角色存在');
    const name = String(action || '');
    if (!LIFE_INTENT_ACTIONS.includes(name)) return fail('LIFE_ACTION', `未知生命动作：${name}`);
    // P74-R8：sleep 只给主循环自己；alarm-* 角色(main)与主人(owner，经主人路由/手机网关鉴权后)都可管理。
    const byText = String(by || '');
    if (enforceBy && name === 'sleep' && byText !== 'main') return fail('LIFE_MAIN_ONLY', '只有主循环可以让自己睡下', '主人请用控制面的「立刻唤醒」/闹铃管理', 403);
    if (enforceBy && name !== 'sleep' && !['main', 'owner'].includes(byText)) return fail('LIFE_MAIN_ONLY', '闹铃只能由角色自己(main)或主人(owner)管理', '其它来源无权修改生命状态', 403);
    const tz = timeZoneNow();
    const life = readLifeFile(charDir, { now: at, timeZone: tz }).life;
    if (name === 'alarm-list') {
      return {
        ok: true, action: name,
        alarms: listAlarms(life, { now: at, timeZone: tz, includeInactive: payload?.includeInactive === true }),
        state: snapshotOf(characterId, life, at),
      };
    }
    if (name === 'sleep') {
      const specs = [];
      if (Array.isArray(payload?.alarms)) for (const spec of payload.alarms.slice(0, 32)) specs.push(spec);
      else if (payload?.alarms && typeof payload.alarms === 'object') specs.push(payload.alarms);
      let draft = clone(life);
      const added = [];
      for (const spec of specs) {
        if (!spec || typeof spec !== 'object') return fail('ALARM_INPUT', '闹铃参数必须是对象');
        const id = textOf(spec.id, 64) || `alarm-${at.toString(36)}-${added.length + 1}`;
        const res = addAlarm(draft, { ...spec, id: spec.id || undefined }, { now: at, id, by: 'main', timeZone: tz });
        if (!res.ok) return { ok: false, code: res.code, error: res.error, hint: '闹铃未生效，睡眠状态未改变；检查时间/类型/label 后重试', status: 400 };
        draft = res.life;
        added.push(res.alarm);
      }
      const entered = enterSleep(draft, { now: at, reason: textOf(payload?.reason, 160) });
      const changed = entered.changed || added.length > 0;
      if (changed) {
        saveLife(characterId, charDir, entered.life, { action: 'sleep', by: 'main', at, extra: { addedAlarms: added.length, changedSleep: entered.changed } });
      }
      return { ok: true, action: name, changed, sleeping: entered.life.state === 'sleeping', addedAlarms: added, state: snapshotOf(characterId, entered.life, at) };
    }
    if (name === 'alarm-add') {
      const spec = payload?.alarm && typeof payload.alarm === 'object' && !Array.isArray(payload.alarm) ? payload.alarm : null;
      if (!spec) return fail('ALARM_INPUT', 'alarm-add 需要 changes 对象：{kind:"once"|"daily", at|hour,minute, label}');
      const res = addAlarm(life, spec, { now: at, by: 'main', timeZone: tz });
      if (!res.ok) return { ok: false, code: res.code, error: res.error, hint: '未写入；检查类型/时间（一次性 at 为未来毫秒时间戳；每日 hour 0–23、minute 0–59）', status: 400 };
      saveLife(characterId, charDir, res.life, { action: 'alarm-add', by: 'main', at, extra: { alarmId: res.alarm.id, kind: res.alarm.kind } });
      return { ok: true, action: name, alarm: res.alarm, alarms: listAlarms(res.life, { now: at, timeZone: tz }), state: snapshotOf(characterId, res.life, at) };
    }
    if (name === 'alarm-update') {
      const alarmId = textOf(payload?.alarmId, 64);
      if (!alarmId) return fail('ALARM_NOT_FOUND', 'alarm-update 需要 alarmId（先用 alarm-list 看 id）');
      const res = updateAlarm(life, alarmId, payload?.patch && typeof payload.patch === 'object' ? payload.patch : {}, { now: at, timeZone: tz, by: 'main' });
      if (!res.ok) return { ok: false, code: res.code, error: res.error, hint: '未写入；可用 alarm-list 确认闹铃 id 与状态', status: res.code === 'ALARM_NOT_FOUND' ? 404 : 400 };
      saveLife(characterId, charDir, res.life, { action: 'alarm-update', by: 'main', at, extra: { alarmId: res.alarm.id } });
      return { ok: true, action: name, alarm: res.alarm, alarms: listAlarms(res.life, { now: at, timeZone: tz }), state: snapshotOf(characterId, res.life, at) };
    }
    if (name === 'alarm-cancel') {
      const alarmId = textOf(payload?.alarmId, 64);
      if (!alarmId) return fail('ALARM_NOT_FOUND', 'alarm-cancel 需要 alarmId（先用 alarm-list 看 id）');
      const res = cancelAlarm(life, alarmId, { now: at, by: 'main', timeZone: tz });
      if (!res.ok) return { ok: false, code: res.code, error: res.error, hint: '可用 alarm-list 确认闹铃 id', status: 404 };
      saveLife(characterId, charDir, res.life, { action: 'alarm-cancel', by: 'main', at, extra: { alarmId: res.alarm.id } });
      return { ok: true, action: name, changed: res.changed, alarm: res.alarm, alarms: listAlarms(res.life, { now: at, timeZone: tz }), state: snapshotOf(characterId, res.life, at) };
    }
    return fail('LIFE_ACTION', `未知生命动作：${name}`);
  }

  /** 唤醒提示文案：明确“闹铃/主人立刻唤醒”，不冒充 resume/tick。 */
  function wakePromptDetail(life, wake) {
    const at = life.lastWakeAt || now();
    if (wake?.source === 'owner') {
      return `【主人立刻唤醒】主人在控制面点了「立刻唤醒」（${new Date(at).toISOString?.() || at}）。你已经醒了：先看控制台/未读/当前计划，再决定做什么；没事可以继续 home_subsystem(action="wait")，想睡就再 home_subsystem(action="sleep")。`;
    }
    const label = wake?.alarmLabel ? `「${textOf(wake.alarmLabel, 80)}」` : '闹钟';
    const missed = wake?.catchUp ? '（错过补醒一次）' : '';
    return `【闹铃】${label}到点了${missed}。你按自己设的闹铃醒来：先看未读/控制台/当前计划，再决定做什么；没事就继续 wait，想继续睡可以再用 home_subsystem(action="sleep") 设好闹铃。`;
  }

  async function deliverWake(characterId, charDir, life, wake) {
    const detail = wakePromptDetail(life, wake).slice(0, 600);
    const reason = wake?.source === 'owner' ? 'manual' : 'plan';
    const payload = {
      characterId, reason, detail,
      wakeSource: wake?.source || 'alarm', alarmId: wake?.alarmId || '', catchUp: wake?.catchUp === true,
    };
    let result = null;
    const callWake = async () => {
      if (typeof wakeMain !== 'function') return { ok: false, code: 'LIFE_NO_WAKE_MAIN', error: '没有注入 wakeMain' };
      try { return await wakeMain(payload); } catch (error) { return { ok: false, error: String(error?.message ?? error) }; }
    };
    result = await callWake();
    if (result?.ok === false && (result?.code === 'MAIN_NOT_RUNNING' || result?.skipped === 'not-running') && typeof recoverMain === 'function') {
      try { await recoverMain({ characterId }); } catch (error) { log(`[life] 恢复主循环失败：${String(error?.message ?? error).slice(0, 120)}`); }
      result = await callWake();
    }
    const accepted = result?.ok !== false;
    const mode = result?.delivered === true ? 'delivered' : (result?.waiting === true || result?.action === 'poke' ? 'wait-poke' : (result?.queued === true ? 'queued' : (accepted ? 'accepted' : 'failed')));
    try {
      patchSubsystemState(charDir, characterId, (state) => {
        state.lifeLastWake = {
          source: wake?.source || 'alarm', at: Number(life.lastWakeAt) || now(), reason, mode,
          delivered: accepted, alarmId: wake?.alarmId || '', catchUp: wake?.catchUp === true,
          ...(accepted ? {} : { error: textOf(result?.error || result?.code || 'wake failed', 160) }),
        };
        return state;
      });
    } catch {}
    // P74-R8：醒来后重放睡眠期间落盘的耐久待办队列（由宿主注入；失败不影响已投递的唤醒）。
    if (accepted && typeof onWake === 'function') {
      try { await onWake({ characterId, source: wake?.source || 'alarm', reason }); } catch (error) { log(`[life] onWake 异常：${String(error?.message ?? error).slice(0, 120)}`); }
    }
    return { accepted, mode, result };
  }

  async function processIntent(characterId, charDir, at) {
    let state = null;
    try { state = readSubsystemState(charDir, characterId); } catch { return null; }
    const intent = state?.lifeIntent;
    if (!intent || typeof intent !== 'object' || !intent.id) return null;
    const intentId = String(intent.id);
    let result;
    if (Number(intent.expiresAt) > 0 && at > Number(intent.expiresAt)) {
      result = { ok: false, code: 'LIFE_INTENT_EXPIRED', error: '生命状态请求已过期（宿主未及时处理）', hint: '没有改动任何状态；请重试一次' };
    } else if (intent.action === 'wakeNow' || intent.action === 'wake-now') {
      // P74-R8：只有主人控制面/手机网关（by:'owner'）可经意图通道立刻唤醒；角色/main 一律拒绝。
      result = String(intent.by) === 'owner'
        ? await wakeNow(characterId, { by: 'owner', now: at })
        : { ok: false, code: 'LIFE_WAKE_FORBIDDEN', error: '角色不能通过生命请求唤醒自己', status: 403 };
    } else {
      result = applyAction(characterId, { action: intent.action, by: intent.by, payload: intent.payload || {}, at, enforceBy: true });
      if (result?.ok === true && intent.action === 'sleep') {
        // P74-R8：sleep 成功后由宿主安全收束当前主循环回合（保留同一会话；不额外产生模型回复）。
        if (typeof onSleep === 'function') {
          try { await onSleep({ characterId, action: 'sleep' }); } catch (error) { log(`[life] onSleep 异常：${String(error?.message ?? error).slice(0, 120)}`); }
        }
      }
    }
    const out = { ...result };
    try {
      patchSubsystemState(charDir, characterId, (next) => {
        if (next.lifeIntent?.id === intentId) next.lifeIntent = null;
        next.lifeIntentResult = { id: intentId, at, ...out };
        return next;
      });
    } catch (error) {
      log(`[life] 写意图结果失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
    return out;
  }

  async function tick() {
    if (ticking) return { ok: false, skipped: 'busy' };
    ticking = true;
    const results = [];
    try {
      for (const target of listTargets()) {
        const at = now();
        try {
          const intentResult = await processIntent(target.id, target.dir, at);
          if (intentResult) results.push({ characterId: target.id, kind: 'intent', action: intentResult.action || '', ok: intentResult.ok !== false, code: intentResult.code || '' });
          const life = readLife(target.dir, at);
          const fired = fireDueAlarms(life, { now: at, timeZone: timeZoneNow() });
          if (fired.fired?.length) {
            saveLife(target.id, target.dir, fired.life, {
              action: fired.woke ? 'wake-alarm' : 'alarm-consume', by: 'system', at,
              extra: { fired: fired.fired.length, woke: fired.woke === true, catchUp: fired.wake?.catchUp === true },
            });
            let delivery = null;
            if (fired.woke) delivery = await deliverWake(target.id, target.dir, fired.life, { ...fired.wake, source: 'alarm' });
            results.push({ characterId: target.id, kind: 'alarm', fired: fired.fired.length, woke: fired.woke === true, catchUp: fired.wake?.catchUp === true, delivery });
          }
        } catch (error) {
          log(`[life] tick ${target.id} 异常：${String(error?.message ?? error).slice(0, 160)}`);
          results.push({ characterId: target.id, kind: 'error', ok: false, error: String(error?.message ?? error).slice(0, 160) });
        }
      }
      // P74-R11：节律 tick 复用本 tick（life 意图/闹铃处理完之后）；异常只记日志，不影响生命服务。
      if (typeof onTick === 'function') {
        try { await onTick({ at: now(), targets: listTargets() }); } catch (error) { log(`[life] onTick 异常：${String(error?.message ?? error).slice(0, 160)}`); }
      }
      return { ok: true, at: now(), results };
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer) return;
    running = true;
    // P74-R9：启动时一次性安全迁移旧 mainEnergyMode（有 life 绝不覆盖；幂等；仅旧字段→backup+life awake）。
    if (autoMigrate !== false) {
      try {
        const migrated = migrateLegacy({ dryRun: false });
        if (migrated.length) log(`[life] 旧状态迁移检查：${migrated.map((m) => `${m.characterId}:${m.action}`).join(',')}`);
      } catch (error) { log(`[life] 旧状态迁移异常（不阻塞启动）：${String(error?.message ?? error).slice(0, 120)}`); }
    }
    timer = setIntervalFn(() => { void tick(); }, Math.max(500, Number(intervalMs) || DEFAULT_INTERVAL_MS));
    try { timer.unref?.(); } catch {}
    log(`[life] 生命服务已启动：每 ${Math.round(Math.max(500, Number(intervalMs) || DEFAULT_INTERVAL_MS) / 1000)} 秒检查一次`);
  }

  function stop() {
    running = false;
    if (!timer) return;
    try { clearIntervalFn(timer); } catch {}
    timer = null;
  }

  /** P74-R9：逐角色旧 mainEnergyMode → life.json 一次性迁移（dryRun 只读预览，不写任何文件）。 */
  function migrateLegacy({ dryRun = true, now: atInput = 0 } = {}) {
    const at = Number(atInput) > 0 ? Math.round(Number(atInput)) : now();
    const out = [];
    for (const target of listTargets()) {
      let result;
      try { result = migrateLegacyLife({ characterDir: target.dir, characterId: target.id, now: at, dryRun }); } catch (error) { result = { ok: false, action: 'error', code: 'LEGACY_MIGRATION_EXCEPTION', error: String(error?.message ?? error).slice(0, 120) }; }
      if (!dryRun && result?.ok === true && result.action === 'migrated') {
        try {
          const marker = markLegacyLifeMigrated({ at, oldMode: result.oldMode });
          patchSubsystemState(target.dir, target.id, (s) => { s.lifeLegacyMigrated = marker.lifeLegacyMigrated; return s; });
        } catch {}
      }
      if (result?.action !== 'skip' || result?.reason !== 'life-exists') out.push({ characterId: target.id, ...result });
    }
    return out;
  }

  /** 主人立刻唤醒（唯一合法的手动唤醒；角色/模型调用会被拒绝）。幂等：已醒时 changed=false。 */
  async function wakeNow(characterId, { by = '', now: atInput = 0, detail = '' } = {}) {
    if (String(by) !== 'owner') return fail('LIFE_WAKE_FORBIDDEN', '只有主人「立刻唤醒」可以叫醒角色；角色不能自己醒来', '继续睡；要按时醒请设闹铃（home_subsystem action="alarm-add" 或 sleep 带闹铃）；醒来只由自己的闹铃或主人立刻唤醒', 403);
    const charDir = dirOf(characterId);
    if (!charDir) return fail('LIFE_NO_CHARACTER', '没有这个角色的目录');
    const at = Number(atInput) > 0 ? Math.round(Number(atInput)) : now();
    const tz = timeZoneNow();
    const life = readLifeFile(charDir, { now: at, timeZone: tz }).life;
    if (life.state !== 'sleeping') {
      return { ok: true, changed: false, source: 'owner', reason: 'already-awake', state: snapshotOf(characterId, life, at), hint: '已经是醒着的；没有改动状态' };
    }
    const woke = wakeLife(life, { now: at, source: 'owner', detail: textOf(detail, 120) || '主人立刻唤醒' });
    saveLife(characterId, charDir, woke.life, { action: 'wake-owner', by: 'owner', at, extra: { changed: true } });
    const delivery = await deliverWake(characterId, charDir, woke.life, { source: 'owner' });
    return { ok: true, changed: true, source: 'owner', state: snapshotOf(characterId, woke.life, at), delivery };
  }

  return {
    start, stop, tick,
    migrateLegacy,
    running: () => running,
    timeZone: timeZoneNow,
    dirOf,
    listCharacters: listTargets,
    getLife(characterId) {
      const dir = dirOf(characterId);
      if (!dir) return fail('LIFE_NO_CHARACTER', '没有这个角色的目录');
      return { ok: true, life: readLife(dir) };
    },
    currentCharacterId() {
      try { return String(typeof readCurrentCharacter === 'function' ? (readCurrentCharacter()?.id || '') : ''); } catch { return ''; }
    },
    isSleeping(characterId) {
      try {
        const dir = dirOf(characterId);
        return Boolean(dir) && readLife(dir).state === 'sleeping';
      } catch { return false; }
    },
    status(characterId) {
      const dir = dirOf(characterId);
      if (!dir) return fail('LIFE_NO_CHARACTER', '没有这个角色的目录');
      const at = now();
      return { ok: true, ...snapshotOf(characterId, readLife(dir, at), at), fileKnown: fs.existsSync(lifePathOf(dir)) };
    },
    listStatus() {
      const at = now();
      return listTargets().map((target) => ({ ok: true, ...snapshotOf(target.id, readLife(target.dir, at), at) }));
    },
    applyAction: (characterId, options = {}) => applyAction(characterId, options),
    applyIntent: (intent) => {
      if (!intent || typeof intent !== 'object') return fail('LIFE_INTENT', '缺少意图');
      return applyAction(String(intent.characterId ?? ''), intent);
    },
    sleep(characterId, opts = {}) {
      return applyAction(characterId, { action: 'sleep', by: String(opts.by ?? 'main'), payload: { alarms: opts.alarms, reason: opts.reason }, at: Number(opts.now) > 0 ? Number(opts.now) : now() });
    },
    alarmAdd(characterId, alarm, opts = {}) {
      return applyAction(characterId, { action: 'alarm-add', by: String(opts.by ?? 'main'), payload: { alarm }, at: Number(opts.now) > 0 ? Number(opts.now) : now() });
    },
    alarmUpdate(characterId, alarmId, patch, opts = {}) {
      return applyAction(characterId, { action: 'alarm-update', by: String(opts.by ?? 'main'), payload: { alarmId, patch }, at: Number(opts.now) > 0 ? Number(opts.now) : now() });
    },
    alarmCancel(characterId, alarmId, opts = {}) {
      return applyAction(characterId, { action: 'alarm-cancel', by: String(opts.by ?? 'main'), payload: { alarmId }, at: Number(opts.now) > 0 ? Number(opts.now) : now() });
    },
    alarmList(characterId, opts = {}) {
      return applyAction(characterId, { action: 'alarm-list', by: String(opts.by ?? 'main'), payload: { includeInactive: opts.includeInactive === true }, at: Number(opts.now) > 0 ? Number(opts.now) : now() });
    },
    // P74-R8：主人受权方法（供桌面控制面/手机网关在完成既有 console-token/配对设备鉴权后调用）。
    ownerAlarmAdd(characterId, alarm, opts = {}) {
      return applyAction(characterId, { action: 'alarm-add', by: 'owner', payload: { alarm }, at: Number(opts.now) > 0 ? Number(opts.now) : now(), enforceBy: true });
    },
    ownerAlarmUpdate(characterId, alarmId, patch, opts = {}) {
      return applyAction(characterId, { action: 'alarm-update', by: 'owner', payload: { alarmId, patch }, at: Number(opts.now) > 0 ? Number(opts.now) : now(), enforceBy: true });
    },
    ownerAlarmCancel(characterId, alarmId, opts = {}) {
      return applyAction(characterId, { action: 'alarm-cancel', by: 'owner', payload: { alarmId }, at: Number(opts.now) > 0 ? Number(opts.now) : now(), enforceBy: true });
    },
    ownerAlarmList(characterId, opts = {}) {
      return applyAction(characterId, { action: 'alarm-list', by: 'owner', payload: { includeInactive: opts.includeInactive === true }, at: Number(opts.now) > 0 ? Number(opts.now) : now(), enforceBy: true });
    },
    queueSummary(characterId) {
      const dir = dirOf(characterId);
      return dir ? queueSummary(dir, characterId) : { console: 0, mailbox: 0, requests: 0, commands: 0, wakeQueue: 0 };
    },
    wakeNow,
    processIntent,
  };
}
