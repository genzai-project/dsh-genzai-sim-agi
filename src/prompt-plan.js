/**
 * @file src/prompt-plan.js
 * @role 提示词段计划：按板块/场景/阶段/事件/指针模式决定“这一次收哪些段、按什么顺序”
 * @exports PLATFORM_STAGES, defaultStageFor, normalizeStage, planFor, selectEventIds
 * @depends ./prompt-modules.js, ./prompt-scenarios.js
 * @note 纯函数（除读 prompt-modules.json 外）。顺序只来自 layout；阶段过滤只排除
 *       “声明了 variants 且不包含当前阶段”的段；7 条身份/安全段也是普通可改段。
 *       P55-R8：传了 `scenario` 就用场景派生的 stage/event（场景优先，忽略入参 stage/event）；
 *       不传 scenario 保持旧行为，运行时可以直接传 stage/event。
 *       事件段声明 `events`：传了 event 就只收匹配段；没有匹配时用 `*` 兜底。
 *       不传 event 保持旧行为（全部收），保证 R1 期间旧运行时不受影响。
 *       P8 起 QQ 不再用固定指针模式；`pointerMode` 参数保留只为兼容旧调用。
 * @ai 改这个文件前：① 不要在这里拼正文/读角色卡；② 运行时和预览必须共用 planFor；
 *     ③ 新增跳段规则要同时补 test-prompt-plan 的阳性用例。
 */
import { listPromptSegments, PLATFORMS } from './prompt-modules.js';
import { resolveScenario } from './prompt-scenarios.js';

export const PLATFORM_STAGES = Object.freeze({
  main: Object.freeze(['bootstrap', 'tick']),
  qq: Object.freeze(['wake', 'reminder']),
  // P73：微信只有 wake（首次/被叫/派单/补历史都是 wake + 事件）与 continue（短续接）。
  wechat: Object.freeze(['wake', 'continue']),
  bili: Object.freeze(['wake', 'command', 'event']),
  work: Object.freeze(['execute', 'review', 'plan', 'code', 'danger', 'waiting_approval']),
  paint: Object.freeze(['bootstrap', 'command']),
  // P80-S6：游戏面按「开场 / 游戏事件 / 定期看一眼 / 续接」四阶段；没有主循环派单阶段。
  game: Object.freeze(['bootstrap', 'event', 'tick', 'continue']),
});

const DEFAULT_STAGE = Object.freeze({
  main: 'bootstrap',
  qq: 'wake',
  wechat: 'wake',
  bili: 'wake',
  work: 'execute',
  paint: 'command',
  game: 'bootstrap',
});

/**
 * 事件段选择（纯函数，便于单测）。
 * - 没传 event：保持旧行为，全部收。
 * - 传了 event：先看有没有具体匹配；有就只收匹配段 + 普通段；
 *   没有具体匹配才收 `*` 兜底段。
 * @param {Array<{id:string, events?:string[]|null}>} items
 * @param {string} [event]
 * @returns {{ids:string[], skipped:{id:string, reason:string}[]}}
 */
export function selectEventIds(items, event = '') {
  const list = Array.isArray(items) ? items : [];
  const key = String(event ?? '').trim();
  if (!key) return { ids: list.map((item) => item.id), skipped: [] };
  const hasSpecific = list.some((item) => Array.isArray(item?.events) && item.events.includes(key));
  const ids = [];
  const skipped = [];
  for (const item of list) {
    const events = Array.isArray(item?.events) ? item.events.filter(Boolean) : [];
    if (!events.length) { ids.push(item.id); continue; }
    if (events.includes(key)) { ids.push(item.id); continue; }
    if (events.includes('*') && !hasSpecific) { ids.push(item.id); continue; }
    skipped.push({ id: item.id, reason: 'event' });
  }
  return { ids, skipped };
}

export function defaultStageFor(platform) {
  const p = String(platform ?? '').trim();
  return DEFAULT_STAGE[p] ?? '';
}

export function normalizeStage(platform, requested) {
  const p = String(platform ?? '').trim();
  const stages = PLATFORM_STAGES[p] ?? [];
  const stage = String(requested ?? '').trim();
  if (stages.includes(stage)) return stage;
  return defaultStageFor(p);
}

/**
 * 这次要拼哪些段。
 * @param {{characterDir?:string, platform:string, scenario?:string, stage?:string, event?:string,
 *          pointerMode?:boolean, exclude?:string[],
 *          layout?:string[]|null, extraDefs?:object[]}} input
 * @returns {{ok:true, platform:string, scenario:string, scenarioLabel:string,
 *            stage:string, event:string, ids:string[],
 *            skipped:{id:string,reason:string}[]}|{ok:false, code?:string, error?:string, ids:[], skipped:[]}}
 * @note P45-R4：layout/extraDefs 让 owner private QQ 的脊梁 overlay 也走同一套事件/阶段过滤。
 *       P55-R8：scenario 是页面/场景入口；stage/event 继续保留给运行时与旧调用。
 */
export function planFor({
  characterDir = '', platform, scenario = '', stage = '', event = '', turn = '',
  pointerMode = false, exclude = [], layout = null, extraDefs = [],
} = {}) {
  const p = String(platform ?? '').trim();
  if (!PLATFORMS.includes(p)) {
    return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}`, ids: [], skipped: [] };
  }
  const scenarioId = String(scenario ?? '').trim();
  let resolvedScenario = null;
  if (scenarioId) {
    resolvedScenario = resolveScenario(p, scenarioId);
    if (!resolvedScenario) {
      return {
        ok: false,
        code: 'PROMPT_SCENARIO',
        error: `未知场景：${scenarioId}`,
        hint: `场景必须属于 ${p}（见 src/prompt-scenarios.js）`,
        ids: [],
        skipped: [],
      };
    }
  }
  const listed = listPromptSegments(characterDir, p, {
    layout: Array.isArray(layout) ? layout : null,
    extraDefs: Array.isArray(extraDefs) ? extraDefs : [],
  });
  if (listed.ok === false) return { ...listed, ids: [], skipped: [] };
  const wanted = resolvedScenario ? resolvedScenario.stage : normalizeStage(p, stage);
  const eventKey = resolvedScenario ? resolvedScenario.event : String(event ?? '').trim();
  const wantedTurn = ['first', 'continue'].includes(String(turn ?? '').trim()) ? String(turn).trim() : '';
  const skipIds = new Set((Array.isArray(exclude) ? exclude : []).map((id) => String(id ?? '').trim()).filter(Boolean));
  const byId = new Map(listed.segments.map((item) => [item.id, item]));
  const layoutItems = listed.layout.map((id) => byId.get(id)).filter(Boolean);
  const hasSpecificEvent = eventKey
    ? layoutItems.some((seg) => Array.isArray(seg.events) && seg.events.includes(eventKey))
    : false;
  const ids = [];
  const skipped = [];
  for (const seg of layoutItems) {
    const id = seg.id;
    if (skipIds.has(id)) { skipped.push({ id, reason: 'exclude' }); continue; }
    if (wantedTurn) {
      const segTurn = seg.turn ?? 'both';
      if (segTurn !== 'both' && segTurn !== wantedTurn) { skipped.push({ id, reason: 'turn' }); continue; }
    }
    // P74-S7 R20：安全边界/硬闸索引永不省（不受阶段/事件过滤影响）。
    if (seg.safety !== true && Array.isArray(seg.variants) && seg.variants.length && !seg.variants.includes(wanted)) {
      skipped.push({ id, reason: 'stage' });
      continue;
    }
    if (seg.safety !== true && Array.isArray(seg.events) && seg.events.length) {
      const events = seg.events.filter(Boolean);
      if (!eventKey) {
        // 没选事件：只保留 * 兜底段；具体事件段不注入（避免一次把所有事件模板都塞进来）。
        if (!events.includes('*')) { skipped.push({ id, reason: 'event' }); continue; }
      } else {
        const matches = events.includes(eventKey);
        const fallback = events.includes('*') && !hasSpecificEvent;
        if (!matches && !fallback) { skipped.push({ id, reason: 'event' }); continue; }
      }
    }
    ids.push(id);
  }
  const pointerIndex = listed.segments
    .filter((item) => item.enabled && item.pointerHandled === 'qq-rules-pointer')
    .map((item) => ({ id: item.id, title: item.title, guide: item.guide || '' }));
  return {
    ok: true,
    platform: p,
    scenario: resolvedScenario?.id ?? '',
    scenarioLabel: resolvedScenario?.label ?? '',
    stage: wanted,
    turn: wantedTurn,
    event: eventKey,
    ids,
    skipped,
    pointerIndex,
  };
}
