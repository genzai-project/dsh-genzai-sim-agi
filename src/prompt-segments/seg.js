/**
 * @file src/prompt-segments/seg.js
 * @role 提示词段 spec 构造助手（纯函数，不读文件/不联网）。
 * @exports TURN_OVERRIDES, seg
 * @depends ../prompt-types.js
 * @note 段定义在 ./global.js 等数据文件；这里只做 turn/type 补全与 Object.freeze。
 */
import { TYPE_LABELS, TYPE_SPECS, SPINE_TYPE_SPECS } from '../prompt-types.js';

/**
 * P55-R9：首次/续接分配（默认 both；不逐段手改）。
 * - 仅首次：首轮/行为骨架；续接不重发。
 * - 仅续接：spine-continue 一条继续纪律。
 * - 工作：每任务新会话，固定 first。
 */
export const TURN_OVERRIDES = Object.freeze({
  first: Object.freeze([
    'self-unity', 'project-map', 'backend-capabilities',
    'spine-loop', 'spine-recovery', 'spine-task-ledger', 'spine-address-book',
    'qq-initial-prompt', 'qq-wake-steps', 'qq-takeover', 'qq-reason-bootstrap',
    'bili-takeover', 'bili-diary-push', 'bili-attack', 'bili-comment-digest',
    'bili-silent-mode', 'bili-silence',
    // P73：微信首次才有（续接只带 spine-continue 与公共段）。
    'wechat-initial-prompt', 'wechat-wake-steps', 'wechat-reason-bootstrap',
  ]),
  continue: Object.freeze(['spine-continue']),
});

const TURN_FIRST_IDS = new Set(TURN_OVERRIDES.first);
const TURN_CONTINUE_IDS = new Set(TURN_OVERRIDES.continue);
const TURN_FIRST_PATTERN = /-(?:framework|tools|checklist|boundary)$/;

function turnForSegment(id, scope, extra = {}) {
  const explicit = String(extra.turn ?? '').trim();
  if (explicit === 'first' || explicit === 'continue' || explicit === 'both') return explicit;
  // P74-S7 R20：安全边界/硬闸索引/审批安全段永不省：每次启动（含同日精简开场）都带上。
  if (extra.safety === true) return 'both';
  if (TURN_CONTINUE_IDS.has(id)) return 'continue';
  if (TURN_FIRST_IDS.has(id) || TURN_FIRST_PATTERN.test(id)) return 'first';
  if (scope === 'work') return 'first';
  return 'both';
}

export const seg = (id, title, scope, extra = {}) => {
  const kind = extra.kind ?? 'module';
  const typeSpec = TYPE_SPECS[id] ?? SPINE_TYPE_SPECS[id] ?? null;
  return Object.freeze({
  id,
  title,
  scope,
  group: extra.group ?? 'context',
  kind,
  variants: extra.variants ?? null,
  variantsByPlatform: extra.variantsByPlatform ?? null,
  byPlatform: extra.byPlatform ?? null,
  events: extra.events ?? null,
  eventsByPlatform: extra.eventsByPlatform ?? null,
  turn: turnForSegment(id, scope, extra),
  inject: extra.inject ?? 'append',
  // P6：类型/指针元数据来自 src/prompt-types.js；类型写死，页面只能展示。
  type: typeSpec?.type ?? 0,
  typeLabel: TYPE_LABELS[typeSpec?.type] ?? '',
  pointer: typeSpec?.pointer ?? null,
  pointerHandled: typeSpec?.pointerHandled ?? '',
  primaryVar: typeSpec?.primaryVar ?? '',
  // 动态段默认给一个模板变量：正文可改，默认 {{text}} = 运行时内容，不会显示 0 字。
  // P6-R2 起 QQ 段已改成真实模板/指针；未改的板块暂时保留 {{text}}，R3 清零。
  factoryBody: extra.body ?? (kind === 'dynamic' ? '{{text}}' : ''),
  guide: extra.guide ?? '',
  description: extra.description ?? '',
  safety: extra.safety === true,
  moduleIndex: extra.moduleIndex === true,
  templateable: extra.templateable === true,
  trimTier: extra.trimTier ?? 0,
  sampleVars: extra.sampleVars ?? null,
  referenceBody: extra.referenceBody ?? '',
  defaultKey: extra.defaultKey ?? '',
  });
};
