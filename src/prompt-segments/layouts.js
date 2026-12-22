/**
 * @file src/prompt-segments/layouts.js
 * @role 提示词九节顺序 / 每节段 id / 七面默认布局（纯数据 + 两个纯函数）；只搬不改，值与顺序与 P62-R4 前一致。
 * @exports SPINE_SECTION_ORDER, SPINE_SECTION_IDS, SPINE_LAYOUTS, DEFAULT_LAYOUTS, spineSectionOf, defaultLayoutFor
 * @depends 无（纯数据；不要 import prompt-modules.js，避免循环依赖）
 * @note P62-R5：布局数据从注册表/IO 里外置，行为不变；等价快照在 scripts/test-prompt-segments.mjs。
 */

/** P45 九节顺序（1–9）与每节的段 id；SPINE_LAYOUTS 必须只引用已存在的定义。 */
export const SPINE_SECTION_ORDER = Object.freeze([
  '我是谁', '同一个我', '这一面', '我的循环', '我能做什么',
  '我不能做什么', '我怎么记事/协作', '这一轮', '地址簿',
]);

export const SPINE_SECTION_IDS = Object.freeze({
  1: Object.freeze(['self-who']),
  2: Object.freeze(['self-unity', 'project-map']),
  3: Object.freeze(['main-head', 'qq-head', 'wechat-head', 'bili-wake-head', 'work-head', 'paint-head', 'game-head', 'game-mode', 'qq-expression', 'qq-language-mode', 'bili-language-mode', 'wechat-expression']),
  4: Object.freeze([
    'spine-loop', 'spine-recovery', 'spine-task-ledger',
    'main-framework', 'qq-framework', 'qq-wake-steps', 'qq-takeover',
    'wechat-framework', 'wechat-wake-steps',
    'bili-framework', 'bili-steps', 'bili-silent-mode', 'bili-diary-push', 'bili-takeover',
    'work-framework', 'paint-framework', 'game-framework',
  ]),
  5: Object.freeze(['main-tools', 'qq-tools', 'wechat-tools', 'bili-tools', 'bili-command-table', 'work-tools', 'paint-tools', 'game-tools']),
  6: Object.freeze(['main-boundary', 'qq-boundary', 'wechat-boundary', 'bili-boundary', 'bili-attack', 'work-boundary', 'paint-boundary', 'game-boundary', 'backend-capabilities']),
  7: Object.freeze(['main-checklist', 'main-expression', 'qq-checklist', 'qq-alignment', 'wechat-checklist', 'bili-checklist', 'bili-alignment', 'work-checklist', 'paint-checklist', 'game-recap', 'game-memory', 'memory-digest']),
  8: Object.freeze([
    'main-time', 'main-token', 'main-tick-head', 'spine-heartbeat', 'spine-continue',
    'qq-time', 'qq-token', 'qq-status', 'qq-notes', 'qq-initial-prompt',
    'qq-reason-bootstrap', 'qq-reason-called', 'qq-reason-timer', 'qq-reason-catchup', 'qq-wake-tail',
    'wechat-time', 'wechat-token', 'wechat-status', 'wechat-notes', 'wechat-initial-prompt',
    'wechat-reason-bootstrap', 'wechat-reason-called', 'wechat-reason-timer', 'wechat-reason-catchup', 'wechat-reason-command', 'wechat-wake-tail',
    'bili-time', 'bili-token', 'bili-self', 'bili-admin', 'bili-orchestrator', 'bili-status', 'bili-silence',
    'bili-event-skip-slot', 'bili-event-skip-night', 'bili-event-dm', 'bili-event-listen',
    'bili-event-live', 'bili-event-dynamic-slot', 'bili-event-dynamic-catchup', 'bili-event-attack',
    'bili-event-ta', 'bili-command-prompt', 'bili-command-content', 'bili-command-guide',
    'work-time', 'work-token', 'work-task', 'work-plan', 'work-dirs', 'work-code',
    'work-outside-code', 'work-now', 'work-now-review', 'work-now-plan', 'work-now-code', 'work-now-waiting',
    'paint-time', 'paint-token', 'paint-task', 'paint-inbox', 'paint-now',
    'game-status', 'game-events', 'game-time', 'game-token', 'game-now',
  ]),
  9: Object.freeze(['spine-address-book', 'bili-materials']),
});

/** 五面布局草案（R5–R8 用；registry 29 阶段不生效）。 */
export const SPINE_LAYOUTS = Object.freeze({
  main: Object.freeze([
    'self-who', 'self-unity', 'main-head',
    'spine-loop', 'spine-recovery', 'spine-task-ledger', 'main-framework',
    'main-tools', 'main-boundary', 'backend-capabilities',
    'main-checklist', 'main-expression', 'memory-digest',
    'main-time', 'main-token', 'main-tick-head', 'spine-heartbeat', 'spine-continue',
    'spine-address-book',
  ]),
  qq: Object.freeze([
    'self-who', 'self-unity', 'qq-head', 'qq-expression', 'qq-language-mode',
    'spine-loop', 'spine-recovery', 'qq-takeover', 'qq-wake-steps', 'qq-framework',
    'qq-tools', 'qq-boundary', 'backend-capabilities',
    'qq-checklist', 'qq-alignment', 'memory-digest',
    'qq-status', 'qq-notes', 'qq-time', 'qq-token', 'qq-initial-prompt',
    'qq-reason-bootstrap', 'qq-reason-called', 'qq-reason-timer', 'qq-reason-catchup', 'qq-wake-tail', 'spine-continue',
    'spine-address-book',
  ]),
  // P73-S2：微信面九节脊梁（与 QQ 同构：身份→同一个我→这一面→循环→能做→不能做→记事/协作→这一轮→地址簿）。
  wechat: Object.freeze([
    'self-who', 'self-unity', 'wechat-head', 'wechat-expression',
    'spine-loop', 'spine-recovery', 'wechat-wake-steps', 'wechat-framework',
    'wechat-tools', 'wechat-boundary', 'backend-capabilities',
    'wechat-checklist', 'memory-digest',
    'wechat-status', 'wechat-notes', 'wechat-time', 'wechat-token', 'wechat-initial-prompt',
    'wechat-reason-bootstrap', 'wechat-reason-called', 'wechat-reason-timer', 'wechat-reason-catchup', 'wechat-reason-command',
    'wechat-wake-tail', 'spine-continue',
    'spine-address-book',
  ]),
  bili: Object.freeze([
    // P45-R5：mapping §4.3 九节顺序。
    // 40 条是“草案全集”；当前角色旧布局 39（关掉了 bili-silence），spineBiliLayout 过滤后正好 39：
    // 旧 39 − 退役 3（selftest/comment-digest/share-via）+ spine-loop/spine-recovery/address-book = 39。
    // 不硬补 bili-silence，也不改 LEGACY_DEFAULT_LAYOUTS.bili（旧布局仍是 40 段基线）。
    'self-who', 'self-unity', 'project-map',
    'bili-wake-head', 'bili-language-mode',
    'spine-loop', 'spine-recovery', 'bili-framework', 'bili-steps', 'bili-silent-mode',
    'bili-takeover', 'bili-diary-push',
    'bili-tools', 'bili-command-table',
    'bili-boundary', 'backend-capabilities', 'bili-attack',
    'bili-checklist', 'bili-alignment', 'memory-digest',
    'bili-time', 'bili-token', 'bili-self', 'bili-admin', 'bili-orchestrator', 'bili-status', 'bili-silence',
    'bili-event-skip-slot', 'bili-event-skip-night', 'bili-event-dm', 'bili-event-listen',
    'bili-event-live', 'bili-event-dynamic-slot', 'bili-event-dynamic-catchup', 'bili-event-attack',
    'bili-event-ta', 'bili-command-prompt', 'bili-command-content', 'bili-command-guide',
    'spine-continue', 'bili-materials', 'spine-address-book',
  ]),
  work: Object.freeze([
    'self-who', 'self-unity', 'work-head',
    'spine-loop', 'spine-recovery', 'work-framework',
    'work-tools', 'work-boundary', 'backend-capabilities', 'work-checklist',
    'work-time', 'work-token', 'work-task', 'work-plan', 'work-dirs', 'work-code', 'work-outside-code',
    'work-now', 'work-now-review', 'work-now-plan', 'work-now-code', 'work-now-waiting',
    'spine-address-book',
  ]),
  paint: Object.freeze([
    'self-who', 'self-unity', 'paint-head',
    'spine-loop', 'spine-recovery', 'paint-framework',
    'paint-tools', 'paint-boundary', 'backend-capabilities', 'paint-checklist',
    'paint-time', 'paint-token', 'paint-task', 'paint-inbox', 'paint-now', 'spine-continue',
    'spine-address-book',
  ]),
  // P80-S6：游戏面九节脊梁（20 段）。身份 → 同一个我 → 这一面/档位 → 循环/框架 → 能做 →
  // 不能做 → 记事/协作（复盘/记忆）→ 这一轮（现状/事件/时间/令牌）→ 地址簿。
  game: Object.freeze([
    'self-who', 'self-unity', 'game-head', 'game-mode',
    'spine-loop', 'spine-recovery', 'game-framework',
    'game-tools', 'game-boundary', 'backend-capabilities',
    'game-recap', 'game-memory', 'memory-digest',
    'game-status', 'game-events', 'game-time', 'game-token', 'game-now', 'spine-continue',
    'spine-address-book',
  ]),
});

/** 某个段 id 属于九节里的第几节；找不到返回 0（测试用）。 */
export function spineSectionOf(id) {
  const key = String(id ?? '').trim();
  for (const [index, ids] of Object.entries(SPINE_SECTION_IDS)) {
    if (ids.includes(key)) return Number(index);
  }
  return 0;
}

/**
 * P45-R9：registry 30 起，各面默认布局就是九节脊梁（P64-R13 实测：main 19 / qq 28 / bili 42 / work 23 / paint 17）；
 * P73-S2 起加第六面 wechat（26 段）。
 * 旧 11 个退役段不在默认布局里，但定义、正文覆盖、旧 store 数据保留。
 */
export const DEFAULT_LAYOUTS = SPINE_LAYOUTS;

export function defaultLayoutFor(platform) {
  return [...(DEFAULT_LAYOUTS[platform] ?? [])];
}
