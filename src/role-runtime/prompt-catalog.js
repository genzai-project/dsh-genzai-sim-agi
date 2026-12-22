/**
 * @file src/role-runtime/prompt-catalog.js
 * @role 提示词注入目录骨架（P74-R2）：面/注入层级/常驻硬段/会话持续策略
 * @exports PROMPT_LAYERS, PROMPT_LAYER_IDS, PROMPT_NEVER_OMIT, PROMPT_TURN_KINDS,
 *          PROMPT_SURFACES, PROMPT_SURFACES_BY_ID, promptSurfaceDef, isKnownPromptSurface,
 *          isKnownPromptLayer, promptSurfacePolicy
 * @depends ./catalog.js（七子系统 id/标签）
 * @note 本轮只登记“目标层级与永不省的硬段”，不改任何提示词正文/布局/合成逻辑。
 *       S7 R20 增加按角色×面×本地日的注入账本；旧 per-session first/continue 仍由现有代码执行。
 *       动态数字（段数/注册表版本/布局长度）一律看 docs/PROJECT-STATE.md，不写在这里。
 * @ai 新增面/层级时同步 scripts/test-role-architecture.mjs 与 docs/ROLE-RUNTIME.md。
 */

import { ROLE_SUBSYSTEMS } from './catalog.js';

/**
 * 注入层级（P74 §3.7）：由“投一次完整手册”改为按角色×面×本地自然日一次，之后只给精简续接。
 * 安全/流程硬段不属于任何可省层级：每一层都要在需要时带上（见 PROMPT_NEVER_OMIT）。
 */
export const PROMPT_LAYERS = Object.freeze([
  Object.freeze({
    id: 'daily-manual',
    label: '每日手册',
    when: '每个面 × 角色 × 本地自然日首次启动',
    scope: 'role × surface × local-day',
    note: '当天第一次启动拿完整手册（身份/硬边界/场景/工具与规则/流程）；每个面每天只投一次；账本记日期、哈希、会话。',
  }),
  Object.freeze({
    id: 'session-opening',
    label: '会话开场',
    when: '同日新建 DSH 会话 / 新面首次接续',
    scope: 'role × surface × session',
    note: '当天非首次的新 DSH 会话只给精简开场（身份 + 硬边界 + 当前场景 + 工具/规则指针）；审批/安全硬段永远在。',
  }),
  Object.freeze({
    id: 'turn',
    label: '本轮',
    when: '每次模型回合',
    scope: 'role × surface × turn',
    note: '本轮时间/场景/状态/事件/最近记忆/内心变化等动态内容；首次/续接（turn=first/continue）仍用于会话内布局。',
  }),
  Object.freeze({
    id: 'on-demand',
    label: '按需',
    when: '模型或页面主动读取时',
    scope: 'role × surface × request',
    note: '指针/地址（home://prompt/...、技巧、会话小抄、提示词全文 home_prompt(read)）；不自动占上下文。',
  }),
]);
export const PROMPT_LAYER_IDS = Object.freeze(PROMPT_LAYERS.map((item) => item.id));

/** 永远不能省的硬段类别（按职责登记；具体段 id 由各面 boundary + 共用 hard-boundary 提供）。 */
export const PROMPT_NEVER_OMIT = Object.freeze([
  Object.freeze({ id: 'hard-boundary', label: '所有系统共用硬边界', note: 'data/hard-boundary.md + 仓库默认，preset-runtime 以 genzai:hard-boundary 注入。' }),
  Object.freeze({ id: 'surface-boundary', label: '各面自身边界', note: 'main/qq/wechat/bili/work/paint/game 的 *-boundary 段与 backend-capabilities 硬闸索引。' }),
  Object.freeze({ id: 'approval-safety', label: '工作审批/安全流程', note: '工作 6 阶段批准、6 位/12 位码、关键节点、失联暂停；工作阶段必读卡与安全段不能省。' }),
]);

/** 现有 turn 维度（会话内首次/续接），P74 保留；按日层级是新增的更高层账本。 */
export const PROMPT_TURN_KINDS = Object.freeze(['first', 'continue', 'both']);

const SURFACE_POLICY = Object.freeze({
  main: Object.freeze({
    contextPolicy: 'persistent-single-session',
    boundarySegments: Object.freeze(['main-boundary', 'backend-capabilities']),
    note: '主循环：常驻单会话；生命总闸与节律持有者。',
  }),
  qq: Object.freeze({
    contextPolicy: 'persistent-single-session',
    boundarySegments: Object.freeze(['qq-boundary', 'backend-capabilities']),
    note: 'QQ：按聊天 key 常驻单会话；统一聊天引擎适配面。',
  }),
  wechat: Object.freeze({
    contextPolicy: 'persistent-single-session',
    boundarySegments: Object.freeze(['wechat-boundary', 'backend-capabilities']),
    note: '微信：按聊天 key 常驻单会话；统一聊天引擎适配面。',
  }),
  bili: Object.freeze({
    contextPolicy: 'persistent-single-session',
    boundarySegments: Object.freeze(['bili-boundary', 'backend-capabilities']),
    note: 'B站：常驻面默认单会话持续；不固定 35 万交接。',
  }),
  paint: Object.freeze({
    contextPolicy: 'persistent-single-session',
    boundarySegments: Object.freeze(['paint-boundary', 'backend-capabilities']),
    note: '画画：常驻面默认单会话持续；仍只按主循环派单。',
  }),
  // P80-S6：游戏面（每个游戏一个常驻会话，同一时间只活跃一个）。
  game: Object.freeze({
    contextPolicy: 'persistent-single-session',
    boundarySegments: Object.freeze(['game-boundary', 'backend-capabilities']),
    note: '游戏：每个游戏一个常驻会话；队友/参谋/观赏三档，不代打、不模拟键鼠。',
  }),
  work: Object.freeze({
    contextPolicy: 'one-session-per-task',
    boundarySegments: Object.freeze(['work-boundary', 'backend-capabilities']),
    note: '工作：仍一任务一会话；固定 first，无 spine-continue；阶段必读卡与审批/安全段不省。',
  }),
});

/**
 * 七个提示词面（与子系统 id 一一对应）。
 * 每个面都登记：按日手册、会话开场、本轮、按需四层可用；边界段；上下文持续策略。
 */
export const PROMPT_SURFACES = Object.freeze(ROLE_SUBSYSTEMS.map((surface) => {
  const policy = SURFACE_POLICY[surface.id];
  if (!policy) throw new Error(`role-runtime/prompt-catalog: 面 ${surface.id} 缺少提示词策略`);
  return Object.freeze({
    id: surface.id,
    label: surface.label,
    promptPlatform: surface.promptPlatform,
    layers: Object.freeze([...PROMPT_LAYER_IDS]),
    boundarySegments: policy.boundarySegments,
    contextPolicy: policy.contextPolicy,
    perDayManual: true,
    sameDaySessionOpening: true,
    turnKinds: Object.freeze([...PROMPT_TURN_KINDS]),
    note: policy.note,
  });
}));

/** @test-only P79-S6：只有 test-role-architecture 用它核对「提示词面 = 七子系统 id/顺序」；保留。 */
export const PROMPT_SURFACE_IDS = Object.freeze(PROMPT_SURFACES.map((item) => item.id));
const SURFACE_BY_ID = new Map(PROMPT_SURFACES.map((item) => [item.id, item]));
const LAYER_IDS = new Set(PROMPT_LAYER_IDS);

export function promptSurfaceDef(id) {
  return SURFACE_BY_ID.get(String(id ?? '').trim()) ?? null;
}

export function isKnownPromptSurface(id) {
  return SURFACE_BY_ID.has(String(id ?? '').trim());
}

export function isKnownPromptLayer(id) {
  return LAYER_IDS.has(String(id ?? '').trim());
}

/** 取某面的策略（同上；语义别名）。未知返回 null。 */
export function promptSurfacePolicy(id) {
  return promptSurfaceDef(id);
}
