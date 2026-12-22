/**
 * @file src/prompt-scenarios.js
 * @role 提示词场景模型（P55-R8）：五面 25 个场景 = 阶段 + 事件的中文出口；P73-S2 加微信 5 个（共 30）
 * @exports SCENARIOS, SCENARIO_GROUPS, SCENARIO_PLATFORM_LABELS,
 *          scenariosFor, resolveScenario, scenarioForStageEvent, defaultScenarioFor,
 *          scenarioLabelOf, qqSceneForReason, wechatSceneForReason
 * @depends 无（纯数据/纯函数；不要 import prompt-modules.js，避免循环依赖）
 * @note 页面只显示 label，不露 stage/event/原始事件键；运行时仍可只传 stage/event。
 *       QQ 唤醒原因归成 4 类：bootstrap→首次；timeout/replyCheck→定时；
 *       history/backlog→补历史；其余（含未知新原因）→被叫。空原因返回 ''。
 * @ai 新增/改名场景：同步 test-prompt-scenarios、test-prompt-plan 和页面预览契约；
 *     场景 id 一旦发布就稳定，id 前缀必须等于所属面（main/qq/bili/work/paint）。
 */

/** 七面中文名（页面 optgroup 用）。 */
export const SCENARIO_PLATFORM_LABELS = Object.freeze({
  main: '主循环',
  qq: 'QQ',
  wechat: '微信',
  bili: 'B站',
  work: '工作',
  paint: '画画',
  game: '游戏',
});

const PLATFORM_ORDER = Object.freeze(['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'game']);

const scene = (id, label, platform, stage, event = '', isDefault = false) => Object.freeze({
  id,
  label,
  platform,
  stage,
  event,
  default: isDefault === true,
});

/**
 * 30 个场景（DESIGN §1.1；P73-S2 加微信 5 个）。
 * `stage/event` 是底层；页面只显示 `label`。
 */
export const SCENARIOS = Object.freeze([
  // ── 主循环 2 ───────────────────────────────────────────────────────────
  scene('main:first', '首次启动', 'main', 'bootstrap', ''),
  scene('main:wake', '每次醒来', 'main', 'tick', '', true),

  // ── QQ 5（事件键只活在代码里） ─────────────────────────────────────────
  scene('qq:first', '首次唤醒', 'qq', 'wake', 'qq:reason:bootstrap'),
  scene('qq:called', '被叫醒', 'qq', 'wake', 'qq:reason:called', true),
  scene('qq:timer', '定时醒来', 'qq', 'wake', 'qq:reason:timer'),
  scene('qq:catchup', '补历史', 'qq', 'wake', 'qq:reason:catchup'),
  scene('qq:reminder', '回合提醒', 'qq', 'reminder', ''),

  // ── 微信 5（P73-S2；事件键只活在代码里） ───────────────────────────────
  scene('wechat:first', '首次唤醒', 'wechat', 'wake', 'wechat:reason:bootstrap'),
  scene('wechat:continue', '续接', 'wechat', 'continue', ''),
  scene('wechat:called', '被叫醒', 'wechat', 'wake', 'wechat:reason:called', true),
  scene('wechat:command', '主循环派单', 'wechat', 'wake', 'wechat:reason:command'),
  scene('wechat:catchup', '补历史', 'wechat', 'wake', 'wechat:reason:catchup'),

  // ── B站 11 ─────────────────────────────────────────────────────────────
  scene('bili:wake', '生物钟醒来（含换段续接）', 'bili', 'wake', '', true),
  scene('bili:event:skip-slot', '轻醒（短）', 'bili', 'event', 'bili:skip-slot'),
  scene('bili:event:skip-night', '轻醒（整晚）', 'bili', 'event', 'bili:skip-night'),
  scene('bili:event:dm', '私信', 'bili', 'event', 'bili:dm'),
  scene('bili:event:listen', '评论区', 'bili', 'event', 'bili:listen'),
  scene('bili:event:live', '直播间', 'bili', 'event', 'bili:live'),
  scene('bili:event:dynamic-slot', '动态到点', 'bili', 'event', 'bili:dynamic-slot'),
  scene('bili:event:dynamic-catchup', '动态补发', 'bili', 'event', 'bili:dynamic-catchup'),
  scene('bili:event:attack', '攻击待审', 'bili', 'event', 'bili:attack'),
  scene('bili:event:ta', '搭话催进度', 'bili', 'event', 'bili:ta'),
  scene('bili:command', '主循环命令', 'bili', 'command', ''),

  // ── 工作 6 ─────────────────────────────────────────────────────────────
  scene('work:review', '审阅', 'work', 'review', ''),
  scene('work:plan', '计划', 'work', 'plan', ''),
  scene('work:code', '待码', 'work', 'code', ''),
  scene('work:danger', '危险确认', 'work', 'danger', ''),
  scene('work:execute', '执行', 'work', 'execute', '', true),
  scene('work:waiting', '等关键节点', 'work', 'waiting_approval', ''),

  // ── 画画 1 ─────────────────────────────────────────────────────────────
  scene('paint:task', '画画任务', 'paint', 'command', '', true),

  // ── 游戏 4（P80-S6；第七个子系统：进游戏 / 有事发生 / 定期看一眼 / 续接） ────────
  scene('game:boot', '进游戏（开场）', 'game', 'bootstrap', '', true),
  scene('game:event', '游戏里有事发生', 'game', 'event', ''),
  scene('game:tick', '定期看一眼', 'game', 'tick', ''),
  scene('game:continue', '续接', 'game', 'continue', ''),
]);

const SCENARIO_BY_ID = new Map(SCENARIOS.map((item) => [item.id, item]));

/** 按面分组（页面 optgroup；顺序固定为 主循环/QQ/B站/工作/画画）。 */
export const SCENARIO_GROUPS = Object.freeze(PLATFORM_ORDER.map((platform) => Object.freeze({
  platform,
  label: SCENARIO_PLATFORM_LABELS[platform],
  scenarios: Object.freeze(SCENARIOS.filter((item) => item.platform === platform)),
})));

/** 某一面的全部场景；非法面返回 []。 */
export function scenariosFor(platform) {
  const p = String(platform ?? '').trim();
  return SCENARIOS.filter((item) => item.platform === p);
}

/** 精确解析；id 与面必须同时匹配，否则 null。 */
export function resolveScenario(platform, id) {
  const p = String(platform ?? '').trim();
  const key = String(id ?? '').trim();
  if (!p || !key) return null;
  const item = SCENARIO_BY_ID.get(key);
  if (!item || item.platform !== p) return null;
  return item;
}

/**
 * 按阶段 + 事件反查场景（页面/测试用）。
 * - 先按 stage+event 精确匹配；
 * - event 非空但组合没命中时，退一步只按 event 匹配（防阶段传空）；
 * - event 为空时只匹配该阶段的「无事件」场景。
 */
export function scenarioForStageEvent(platform, stage, event = '') {
  const p = String(platform ?? '').trim();
  const wantedStage = String(stage ?? '').trim();
  const wantedEvent = String(event ?? '').trim();
  if (!p) return null;
  if (wantedStage || wantedEvent) {
    const exact = SCENARIOS.find((item) => item.platform === p
      && item.stage === wantedStage && item.event === wantedEvent);
    if (exact) return exact;
  }
  if (wantedEvent) {
    const byEvent = SCENARIOS.find((item) => item.platform === p && item.event === wantedEvent);
    if (byEvent) return byEvent;
  }
  const byStage = SCENARIOS.find((item) => item.platform === p
    && item.stage === wantedStage && item.event === '');
  return byStage ?? null;
}

/** 这一面的默认场景；非法面返回 null。 */
export function defaultScenarioFor(platform) {
  const p = String(platform ?? '').trim();
  const list = SCENARIOS.filter((item) => item.platform === p);
  return list.find((item) => item.default) ?? list[0] ?? null;
}

/** 中文名（只给页面/日志用，不露 id）。 */
export function scenarioLabelOf(platform, id) {
  return resolveScenario(platform, id)?.label ?? '';
}

/** 固定映射：这些 reason 直接对应场景。 */
const QQ_REASON_SCENES = Object.freeze({
  bootstrap: 'qq:first',
  timeout: 'qq:timer',
  replyCheck: 'qq:timer',
  history: 'qq:catchup',
  backlog: 'qq:catchup',
  poke: 'qq:called',
  private: 'qq:called',
  anyMessage: 'qq:called',
  atMention: 'qq:called',
  nameMention: 'qq:called',
  question: 'qq:called',
  probability: 'qq:called',
  admin: 'qq:called',
  manual: 'qq:called',
});

/**
 * QQ 唤醒原因 → 场景 id（纯映射）。
 * - 空原因 → ''（调用方保持旧行为/只走兜底段）；
 * - keyword:<词>、speaker:<昵称> → 被叫；
 * - 未映射/未来新增 → 被叫。
 */
export function qqSceneForReason(reason) {
  const key = String(reason ?? '').trim();
  if (!key) return '';
  if (QQ_REASON_SCENES[key]) return QQ_REASON_SCENES[key];
  if (key.startsWith('keyword:') || key.startsWith('speaker:')) return 'qq:called';
  return 'qq:called';
}

/** P73：微信唤醒原因 → 场景 id（纯映射；未映射/未来新增兜底「被叫醒」，空原因返回 ''）。 */
const WECHAT_REASON_SCENES = Object.freeze({
  bootstrap: 'wechat:first',
  called: 'wechat:called',
  private: 'wechat:called',
  mention: 'wechat:called',
  atMention: 'wechat:called',
  nameMention: 'wechat:called',
  quote: 'wechat:called',
  timer: 'wechat:called',
  command: 'wechat:command',
  dispatch: 'wechat:command',
  history: 'wechat:catchup',
  backlog: 'wechat:catchup',
  continue: 'wechat:continue',
});

export function wechatSceneForReason(reason) {
  const key = String(reason ?? '').trim();
  if (!key) return '';
  if (WECHAT_REASON_SCENES[key]) return WECHAT_REASON_SCENES[key];
  if (key.startsWith('command:') || key.startsWith('dispatch:')) return 'wechat:command';
  if (key.startsWith('continue')) return 'wechat:continue';
  return 'wechat:called';
}
