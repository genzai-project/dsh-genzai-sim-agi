/**
 * @file src/capabilities/constants.js
 * @role P76-S2 能力内核常量：8 个模型能力、模式枚举、错误码表、来源、费用单位、额度默认值。
 * @exports MODEL_CAPABILITIES, CAPABILITY_LABELS, CAPABILITY_MODES, DEFAULT_MODES, ORIGINS, HEALTH_STATES,
 *          CANCEL_MODES, COST_UNITS, GRANT_DEFAULT_TTL_MS, GRANT_MAX_TTL_MS, MAX_MICROS, DEFAULT_LIMITS,
 *          LEDGER_KINDS, ERROR_CODES
 * @note 纯数据，无 fs/网络/计时器。口径来自 `_work/P76/CONTRACT.md` §2–§5（已由 lead 按 G1 接受）。
 */

/** 对角色暴露的 8 个模型能力（固定，不再增加/改名由契约决定）。 */
export const MODEL_CAPABILITIES = Object.freeze([
  'text', 'understand_video', 'understand_audio', 'speak', 'sing', 'song', 'image', 'video',
]);

/** 角色可读的中文能力名（S8 之前只做 list 的 label；不是页面显示名的真源）。 */
export const CAPABILITY_LABELS = Object.freeze({
  text: '文字',
  understand_video: '看懂视频',
  understand_audio: '听懂声音',
  speak: '说话/配音',
  sing: '唱歌',
  song: '歌曲/纯音乐',
  image: '生成/编辑图片',
  video: '生成视频',
});

/** 每个能力允许的 mode 枚举（manifest.capabilities[].modes 必须取自这里）。 */
export const CAPABILITY_MODES = Object.freeze({
  text: Object.freeze(['default']),
  understand_video: Object.freeze(['auto', 'summarize', 'ask', 'transcript', 'frames']),
  understand_audio: Object.freeze(['auto', 'transcribe', 'diarize', 'music', 'track', 'separate']),
  speak: Object.freeze(['default']),
  sing: Object.freeze(['default']),
  song: Object.freeze(['default']),
  image: Object.freeze(['default']),
  video: Object.freeze(['t2v', 'i2v', 'flf2v', 's2v']),
});

/** 缺省 mode（契约 §3.2：understand_* 缺省 auto；video 缺省 t2v；其他 default）。 */
export const DEFAULT_MODES = Object.freeze({
  text: 'default',
  understand_video: 'auto',
  understand_audio: 'auto',
  speak: 'default',
  sing: 'default',
  song: 'default',
  image: 'default',
  video: 't2v',
});

export const ORIGINS = Object.freeze(['owner', 'spontaneous', 'external', 'system']);
export const HEALTH_STATES = Object.freeze(['ready', 'unconfigured', 'unavailable']);
export const CANCEL_MODES = Object.freeze(['provider', 'local', 'none']);
export const ADAPTER_ORIGINS = Object.freeze(['local', 'dsh', 'cloud', 'software']);
export const COST_UNITS = Object.freeze(['token', 'char', 'image', 'second', 'song', 'request']);

/** 一次性授权：默认 10 分钟，最长 24 小时（"短期"）。 */
export const GRANT_DEFAULT_TTL_MS = 10 * 60 * 1000;
export const GRANT_MAX_TTL_MS = 24 * 60 * 60 * 1000;

/** 金额安全上限：1e9 元 = 1e15 微元（安全整数内）。 */
export const MAX_MICROS = 1_000_000_000 * 1_000_000;
export const MICROS_PER_YUAN = 1_000_000;

/** 三档上限默认全 0（= 不允许任何付费花费）。 */
export const DEFAULT_LIMITS = Object.freeze({ perTaskMicros: 0, dailyMicros: 0, monthlyMicros: 0 });

/** 账本事件类型（只追加）。`budget`/`grant`/`resume` 是主人控制面的审计事件。 */
export const LEDGER_KINDS = Object.freeze([
  'hold', 'settle', 'release', 'overrun', 'consume', 'adjust', 'grant', 'budget', 'resume',
]);

/**
 * 统一错误码表（契约 §3.1 错误码表）。每项给默认人话/hint/retryable，适配器与内核都只回这些码。
 * `human` 用于没有更具体人话时的默认值（≤240 字）。
 */
export const ERROR_CODES = Object.freeze({
  CAPABILITY_INVALID_ARGS: { human: '参数不合法', hint: '按提示修正参数字段/取值后重试', retryable: false },
  CAPABILITY_UNKNOWN_CAPABILITY: { human: '没有这个能力', hint: '用 action="list" 看可用能力（8 个模型能力之一）', retryable: false },
  CAPABILITY_MODE_UNSUPPORTED: { human: '这个适配器/模型不支持该模式', hint: '换用支持该模式的能力，或不传 mode 用默认模式', retryable: false },
  CAPABILITY_ADAPTER_NOT_FOUND: { human: '找不到指定的适配器（或它不支持该能力/模型）', hint: '用 action="list" 看候选适配器与模型', retryable: false },
  CAPABILITY_ADAPTER_DISABLED: { human: '适配器被主人禁用或付费总开关未开', hint: '到对应能力页请主人启用该适配器', retryable: false },
  CAPABILITY_NOT_CONFIGURED: { human: '能力还没配置好（缺凭据/未安装/未开通）', hint: '请主人到对应能力页看缺项并完成配置', retryable: false },
  CAPABILITY_UNAVAILABLE: { human: '依赖在但当前不可达/忙碌/健康检查失败', hint: '稍后重试、换本地可用项，或请主人处理', retryable: true },
  CAPABILITY_PAID_NOT_ALLOWED: { human: '当前来源不允许付费调用', hint: '可换本地免费项；付费需主人明确派发/启用并配置额度', retryable: false },
  CAPABILITY_PRICE_UNKNOWN: { human: '价格未知，不能发起付费调用', hint: '请主人核实官方价格并更新适配器价格表，或换本地免费项', retryable: false },
  CAPABILITY_BUDGET_NOT_SET: { human: '付费额度未设置', hint: '请主人到额度设置里设单任务/每日/每月三档上限', retryable: false },
  CAPABILITY_BUDGET_EXCEEDED: { human: '额度不足', hint: '看 details.scope 是单任务/当日/当月/授权哪一档不足；请主人调额或等次日/次月重置', retryable: false },
  CAPABILITY_BUDGET_OVERRUN: { human: '实际结算超过预估并触到上限，后续付费已暂停', hint: '已入账并留痕；请主人到额度页对账并调整额度或解除暂停', retryable: false },
  CAPABILITY_GRANT_INVALID: { human: '一次性授权无效（过期/已用/不匹配/被撤销）', hint: '请主人当场重新授权（绑定适配器+能力、短时、单次、有封顶）', retryable: false },
  CAPABILITY_NOT_CANCELABLE: { human: '这个任务/适配器不支持取消', hint: '只能等结果；可能仍会计费，请用 status 查进展', retryable: false },
  CAPABILITY_TASK_NOT_FOUND: { human: '找不到这个任务（或不属于当前会话/来源）', hint: '用 action="status" 不带 taskId 看最近任务', retryable: false },
  CAPABILITY_TASK_FINISHED: { human: '任务已经结束，不能再取消', hint: '用 status 取结果即可', retryable: false },
  CAPABILITY_TIMEOUT: { human: '适配器超时', hint: '费用已按策略结算/释放；重试前先用 status 查是否已计费', retryable: true },
  CAPABILITY_CANCELLED: { human: '任务已取消', hint: '费用按供应商实际/可能计费情况结算；需要时重新发起', retryable: false },
  CAPABILITY_MEDIA_INVALID: { human: '媒体输入不合法（路径越界/引用不存在/格式不支持/过大）', hint: '换受控的媒体引用，或放在允许的本地媒体目录内', retryable: false },
  CAPABILITY_PROVIDER_ERROR: { human: '适配器/供应商执行失败（已脱敏）', hint: '先用 status 查局面；稍后重试、换适配器或请主人看诊断', retryable: true },
  CAPABILITY_RATE_LIMITED: { human: '供应商限频或本地排队已满', hint: '稍后再试或换本地可用项', retryable: true },
  CAPABILITY_QUOTA_EXCEEDED: { human: '供应商账户余额或配额不足', hint: '请主人处理供应商账户余额/配额，不要重试', retryable: false },
  CAPABILITY_DENIED_SLEEPING: { human: '角色正在睡眠，能力调用已冻结', hint: '醒来后再试或等闹钟到点', retryable: false },
  CAPABILITY_DENIED_SCOPE: { human: '当前调用方/回合没有使用该能力的权限', hint: '统一能力入口只给主循环主人回合；自选/意图回合不放行', retryable: false },
  CAPABILITY_INTERNAL: { human: '能力内核内部错误（已脱敏）', hint: '请主人查看诊断日志（只记 code 与字段名）', retryable: false },
});

export function isKnownErrorCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_CODES, code);
}
