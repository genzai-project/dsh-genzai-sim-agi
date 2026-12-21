/**
 * @file lib/inner-state.js
 * @role 内心活动宿主服务：规划 / 情绪 / 情感读写、动机引擎同步
 * @exports createInnerStateService
 * @depends src/character-persona.js, src/inner-state.js, src/character-home-guard.js, store
 * @note 情绪值/趋势/情感全部 clamp；写入前备份 inner-state.json；计划文本过共享 guard.scanPlans。
 *       主人侧不提供数值编辑：set-emotion/set-feeling 拒绝，save 全量写入口不再暴露；
 *       新增自定义维度从「一般」开始，数值由模型下一轮更新。
 * @ai 改这个文件前：① 默认值/范围/刻度只在 src/inner-state.js；
 *     ③ 失败必须给 code/error/hint；④ 不把内心活动内容写日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import { characterPaths, readCurrentCharacter, readManifest } from '../../../src/character-persona.js';
import {
  emptyInnerState, normalizeInnerState, addCustomEmotion, removeCustomEmotion,
  addCustomFeeling, removeCustomFeeling, addPlan, updatePlan, removePlan, markPlanAlarm,
  addThought,
  renderInnerState, innerStats, EMOTION_DEFS, FEELING_DEFS, PLAN_LAYERS, PLAN_STATUSES, PLAN_STATUS_LABELS,
  emotionTrendSign, feelingLight, DEFAULT_PLAN_CAPS, normalizePlanCaps, PLAN_COMPLETED_WINDOWS,
  IMPORTANCE_MIN, IMPORTANCE_MAX, DEFAULT_IMPORTANCE, findPlan, countActivePlans,
  completedBuckets, clearCompletedPlans, clearFinishedPlans, MOOD_SCALE_LABELS, MOOD_SCALE_LEVELS, moodScaleBands,
  THOUGHT_LIMITS, applyThoughtLimits, thoughtsStats, normalizeThoughtConfig, innerFreshness,
  THOUGHT_PIN_SLOTS_MIN, THOUGHT_PIN_SLOTS_MAX, THOUGHT_MAX_TOKENS_MIN, THOUGHT_MAX_TOKENS_MAX,
} from '../../../src/inner-state.js';
import { scanPlans, scanThoughts, innerSizeProblem } from '../../../src/character-home-guard.js';
import {
  INNER_HISTORY_FILE, HISTORY_KEEP_DAYS, normalizeHistoryDays, historyEntry,
  parseHistoryLines, mergeHistoryEntries, serializeHistoryEntries, historyWindow, historyLabels,
} from '../../../src/inner-history.js';
import { withConfigLock } from '../../../src/config-lock.js';
import { backupFile, writeJsonAtomic, writeTextAtomic, readQqConfig } from './store.js';

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

/** 规划上限是可配置的全局设置；读失败/旧配置没有时回默认值。 */
function readPlanCaps() {
  try {
    return normalizePlanCaps(readQqConfig().config?.characterHome?.planCaps);
  } catch {
    return normalizePlanCaps(DEFAULT_PLAN_CAPS);
  }
}

/** 心念的置顶槽位与总量预算；读失败回默认（3 槽 / 2000 token）。 */
function readThoughtCaps() {
  try {
    return normalizeThoughtConfig(readQqConfig().config?.characterHome?.thoughts);
  } catch {
    return normalizeThoughtConfig(null);
  }
}

function resolveTarget(id) {
  const current = readCurrentCharacter();
  const targetId = String(id ?? '').trim() || current?.id;
  if (!targetId) return { error: fail('NO_CHARACTER', '还没有角色', '先在「角色卡」页新建一个角色') };
  const manifest = readManifest(targetId);
  if (!manifest) return { error: fail('NO_CHARACTER', `角色不存在：${targetId}`, '刷新页面后重新选择角色') };
  return { id: targetId, manifest, paths: characterPaths(targetId), isCurrent: current?.id === targetId };
}

function readState(target, now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(target.paths.innerState, 'utf8'));
    return normalizeInnerState(raw, now);
  } catch {
    return emptyInnerState(now);
  }
}

function writeState(target, state, now = Date.now()) {
  const sizeProblem = innerSizeProblem(state);
  if (sizeProblem) return sizeProblem;
  try {
    if (fs.existsSync(target.paths.innerState)) backupFile(target.paths.innerState, 'inner-state');
    writeJsonAtomic(target.paths.innerState, state);
    // P58-R4：每次成功写内心后落一行「当天快照」（同日覆盖、只留 90 天）。
    // 只给内心页的 7 天趋势用，不进提示词；失败不影响主流程。
    if (target.paths.innerState) recordInnerHistory(path.dirname(target.paths.innerState), state, now);
    return { ok: true };
  } catch (error) {
    return fail('INNER_WRITE', `内心活动写入失败：${String(error?.message ?? error)}`, '检查角色目录是否可写');
  }
}

/** 每日快照文件就是角色目录里的 inner-history.jsonl（和 inner-state.json 同级）。 */
function historyFilePath(dir) {
  return path.join(String(dir ?? ''), INNER_HISTORY_FILE);
}

function readHistoryEntries(dir) {
  try { return parseHistoryLines(fs.readFileSync(historyFilePath(dir), 'utf8')); } catch { return [] }
}

/**
 * 落一行当天快照：同日覆盖、只留最近 90 天。写失败只返回 false，绝不抛。
 * 老 inner-state.json 不动、不动迁移标记；文件不存在按空处理。
 */
function recordInnerHistory(dir, state, now = Date.now()) {
  const at = Number(now) || Date.now();
  try {
    const entry = historyEntry(state, { now: at });
    const merged = mergeHistoryEntries(readHistoryEntries(dir), entry, { keepDays: HISTORY_KEEP_DAYS });
    writeTextAtomic(historyFilePath(dir), serializeHistoryEntries(merged));
    return true;
  } catch {
    return false;
  }
}

/**
 * P58-R4：7 天（可传 days）情绪/情感趋势。只读 inner-history.jsonl；没有数据给空数组，不报错。
 * @param {string} [id] 角色 id（空 = 当前角色）
 * @param {{days?:number|string, now?:number}} [options]
 */
function history(id, { days = 7, now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const span = normalizeHistoryDays(days);
  const points = historyWindow(readHistoryEntries(target.paths.dir), { days: span, now });
  return { ok: true, days: span, points, labels: historyLabels(points) };
}

function publicSchema(caps = readPlanCaps(), thoughtCaps = readThoughtCaps()) {
  const planCaps = normalizePlanCaps(caps);
  const thoughtsCaps = normalizeThoughtConfig(thoughtCaps);
  return {
    emotions: EMOTION_DEFS.map((item) => ({ ...item })),
    feelings: FEELING_DEFS.map((item) => ({ ...item })),
    planLayers: PLAN_LAYERS.map((item) => ({ ...item, cap: planCaps[item.id] })),
    planStatuses: PLAN_STATUSES.map((id) => ({ id, label: PLAN_STATUS_LABELS[id] || id })),
    planCaps,
    completedWindows: { ...PLAN_COMPLETED_WINDOWS },
    ranges: { emotion: [0, 1000], trend: [-10, 10], feeling: [-10, 10], importance: [IMPORTANCE_MIN, IMPORTANCE_MAX] },
    moodScale: {
      levels: MOOD_SCALE_LEVELS,
      labels: [...MOOD_SCALE_LABELS],
      emotion: moodScaleBands('emotion'),
      feeling: moodScaleBands('feeling'),
      note: '七等分刻度：极低 / 低 / 较低 / 一般 / 较高 / 高 / 超级高；情绪 0–1000，情感 -10~+10。数值只由角色更新，主人只增删自定义维度。',
    },
    importanceDefault: DEFAULT_IMPORTANCE,
    importanceNote: '0–10 整数，越大越先做；默认由模型赋值，主人锁定后模型不得覆盖。',
    alarmNote: 'alarmAt 是 ISO 时间；到点只叫醒模型一次，做不做由角色决定，不自动发消息。',
    thoughts: {
      pinSlots: thoughtsCaps.pinSlots,
      maxTokens: thoughtsCaps.maxTokens,
      itemChars: THOUGHT_LIMITS.itemChars,
      maxItems: THOUGHT_LIMITS.maxItems,
      pinSlotsRange: [THOUGHT_PIN_SLOTS_MIN, THOUGHT_PIN_SLOTS_MAX],
      maxTokensRange: [THOUGHT_MAX_TOKENS_MIN, THOUGHT_MAX_TOKENS_MAX],
      note: '置顶放「暂时没想好的」，其余走流水；只有角色能写，主人只读。超预算自动淘汰最旧的流水，置顶不淘汰。',
    },
  };
}

function snapshot(id) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const caps = readPlanCaps();
  const thoughtCaps = readThoughtCaps();
  // 读时按当前配置收敛（槽位/预算调小后立刻看到效果），但不写盘。
  const state = applyThoughtLimits(readState(target), thoughtCaps);
  return {
    ok: true,
    character: { id: target.id, name: target.manifest.name, isCurrent: target.isCurrent },
    state,
    stats: innerStats(state, { caps }),
    thoughtsStats: thoughtsStats(state, { maxTokens: thoughtCaps.maxTokens }),
    thoughtCaps,
    freshness: innerFreshness(state),
    schema: publicSchema(caps, thoughtCaps),
    completed: completedBuckets(state),
    render: renderInnerState(state, { maxChars: 800 }),
    paths: { state: target.paths.innerState },
  };
}

function action(id, body = {}, { now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const act = String(body.action ?? '');
  const caps = readPlanCaps();
  const thoughtCaps = readThoughtCaps();
  let state = applyThoughtLimits(readState(target, now), thoughtCaps);
  switch (act) {
    case 'save':
      // 全量状态写入口会绕过“数值只由角色更新”，主人侧不再暴露；当前无 UI/调用方。
      return fail('INNER_UNKNOWN_ACTION', '不再支持全量保存内心活动', '数值只由角色更新；刷新页面后重试');
    case 'set-emotion':
    case 'set-feeling':
      return fail('MOOD_MODEL_ONLY', '情绪/情感数值只由角色更新', '主人可以新增或移除自定义维度；想让数值变化，在聊天里告诉 ta 或等下一轮');
    case 'add-thought':
    case 'update-thought':
    case 'remove-thought':
      // 心念是角色的中文思考记录：只有角色能写，主人只读（想说什么直接通过 QQ 发）。
      return fail('THOUGHT_MODEL_ONLY', '心念只由角色更新', '想让心念变化，在聊天里告诉 ta 或等下一轮');
    case 'add-emotion':
      // 新增自定义情绪从「一般」开始；请求里的 value 一律忽略，避免主人绕开只读规则。
      state = addCustomEmotion(state, { label: body.label, value: 500, now });
      break;
    case 'remove-emotion':
      state = removeCustomEmotion(state, String(body.id ?? ''), now);
      break;
    case 'add-feeling':
      state = addCustomFeeling(state, { label: body.label, value: 0, now });
      break;
    case 'remove-feeling':
      state = removeCustomFeeling(state, String(body.id ?? ''), now);
      break;
    case 'add-plan': {
      const layer = ['short', 'medium', 'long'].includes(body.layer) ? body.layer : 'short';
      if (body.status !== 'done' && countActivePlans(state, layer) >= caps[layer]) {
        return fail('PLAN_LIMIT', `${PLAN_LAYERS.find((item) => item.id === layer)?.label ?? layer}进行中最多 ${caps[layer]} 条`, '先完成或删除一些规划，再添加新的');
      }
      state = addPlan(state, {
        layer, text: body.text, status: body.status, source: 'owner', note: body.note,
        dueAt: body.dueAt, durationDays: body.durationDays, alarmAt: body.alarmAt,
        importance: body.importance, importanceLocked: body.importanceLocked === true,
      }, now, { caps });
      break;
    }
    case 'update-plan': {
      const id = String(body.id ?? '');
      const hit = findPlan(state, id);
      if (!hit) return fail('PLAN_NOT_FOUND', '这条规划不存在或已被删除', '刷新页面后重试');
      const targetLayer = ['short', 'medium', 'long'].includes(body.layer) ? body.layer : hit.layer;
      if (targetLayer !== hit.layer && (body.status ?? hit.plan.status) !== 'done'
        && countActivePlans(state, targetLayer) >= caps[targetLayer]) {
        return fail('PLAN_LIMIT', `目标档进行中最多 ${caps[targetLayer]} 条`, '先完成或删除目标档里的规划，再移过去');
      }
      state = updatePlan(state, id, {
        text: body.text, status: body.status, note: body.note, dueAt: body.dueAt,
        durationDays: body.durationDays, alarmAt: body.alarmAt, layer: body.layer,
        importance: body.importance, importanceLocked: body.importanceLocked, force: body.force === true,
      }, now, { caps });
      break;
    }
    case 'alarm-fired':
    case 'alarm-error':
    case 'alarm-failed': {
      const id = String(body.id ?? '');
      const result = markPlanAlarm(state, id, {
        status: act === 'alarm-fired' ? 'fired' : act === 'alarm-failed' ? 'failed' : 'error',
        error: body.error, now,
      });
      if (!result.found) return fail('PLAN_NOT_FOUND', '这条规划不存在或已被删除', '刷新页面后重试');
      state = result.state;
      break;
    }
    case 'remove-plan': {
      const hit = findPlan(state, String(body.id ?? ''));
      if (!hit) return fail('PLAN_NOT_FOUND', '这条规划不存在或已被删除', '刷新页面后重试');
      state = removePlan(state, String(body.id ?? ''), now);
      break;
    }
    case 'clear-completed': {
      const result = clearCompletedPlans(state, String(body.layer ?? ''), now);
      state = result.state;
      if (!result.removed.length) return { ...snapshot(target.id), changed: false, removed: 0 };
      const written = writeState(target, state, now);
      if (written.ok === false) return written;
      return { ...snapshot(target.id), changed: true, removed: result.removed.length };
    }
    case 'clear-archived': {
      // P39-R2：内心页“历史规划”一键清理 = 已完成 + 已放下；写前仍走 writeState 备份。
      const result = clearFinishedPlans(state, String(body.layer ?? ''), { statuses: ['done', 'dropped'], now });
      state = result.state;
      if (!result.removed.length) return { ...snapshot(target.id), changed: false, removed: 0 };
      const written = writeState(target, state, now);
      if (written.ok === false) return written;
      return { ...snapshot(target.id), changed: true, removed: result.removed.length };
    }
    default:
      return fail('INNER_UNKNOWN_ACTION', `未知操作：${act}`, '刷新页面后重试');
  }
  const problem = scanPlans(state) || scanThoughts(state);
  if (problem) return problem;
  const written = writeState(target, state, now);
  if (written.ok === false) return written;
  return { ...snapshot(target.id), changed: true };
}

/**
 * 宿主专用：换段时把交接写进置顶心念。
 * 不开放给主人 UI（主人仍然只读心念）；只有 supervisor 在 handoff 时调用。
 */
function appendHandoffThought(id, text, { now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const thoughtCaps = readThoughtCaps();
  const caps = readPlanCaps();
  const body = String(text ?? '').trim().slice(0, 280);
  if (!body) return fail('HANDOFF_EMPTY', '交接内容为空', '至少写一句上一段在做什么');
  let state = applyThoughtLimits(readState(target, now), thoughtCaps);
  state = addThought(state, { text: `交接：${body}`, pin: true }, now, thoughtCaps);
  const problem = scanPlans(state) || scanThoughts(state);
  if (problem) return problem;
  const written = writeState(target, state, now);
  if (written.ok === false) return written;
  return { ok: true, chars: body.length };
}

/**
 * P46-R3 宿主专用：把一段已经打码的「思考」写进心念流水（控制台 asThought=true）。
 * 不开放给主人 UI；与桥接 home_inner_state(add-thought) 共用 `inner-state.json.lock`，
 * 锁内读改写，避免宿主/桥接并发时互相覆盖。失败只返回错误，不影响控制台消息本身。
 * @param {string} characterDir 当前角色目录
 * @param {string} text 心念正文（addThought 内部按 THOUGHT_LIMITS.itemChars 再截一次）
 * @param {{now?:number, thoughtCaps?:object}} [options] thoughtCaps 仅测试注入，生产读配置
 */
function appendModelThought(characterDir, text, { now = Date.now(), thoughtCaps = null } = {}) {
  const dir = String(characterDir ?? '').trim();
  const body = String(text ?? '').trim();
  if (!dir) return fail('INNER_NO_CHARACTER', '缺少角色目录', '先选一个角色');
  if (!body) return fail('THOUGHT_EMPTY', '心念正文为空', '至少写一句');
  const file = path.join(dir, 'inner-state.json');
  const caps = thoughtCaps ?? readThoughtCaps();
  try {
    return withConfigLock(file, () => {
      let state;
      try {
        state = normalizeInnerState(JSON.parse(fs.readFileSync(file, 'utf8')), now);
      } catch {
        state = emptyInnerState(now);
      }
      state = applyThoughtLimits(state, caps);
      state = addThought(state, { text: body, pin: false }, now, caps);
      const problem = scanThoughts(state);
      if (problem) return problem;
      const written = writeState({ paths: { innerState: file } }, state, now);
      if (written.ok === false) return written;
      return { ok: true, chars: body.length };
    });
  } catch (error) {
    return fail('THOUGHT_WRITE', `心念写入失败：${String(error?.message ?? error)}`, '检查角色目录是否可写；不影响这条控制台消息');
  }
}

export function createInnerStateService() {
  return {
    snapshot,
    action,
    history,
    appendHandoffThought,
    appendModelThought,
    schema: publicSchema,
    trendSign: emotionTrendSign,
    light: feelingLight,
  };
}
