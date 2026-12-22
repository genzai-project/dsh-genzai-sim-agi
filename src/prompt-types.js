/**
 * @file src/prompt-types.js
 * @role 提示词段类型表（P6）：1 全文 / 2 指针 / 3 模板 / 4 短值 / 5 工具
 * @exports PROMPT_TYPE, TYPE_LABELS, TYPE_DESCRIPTIONS, TYPE_SPECS, typeSpecFor, typeLabelOf,
 *          isPointerType, buildPointerIndex
 * @depends 无（纯数据；不要 import prompt-modules.js，避免循环依赖）
 * @note R1 只登记类型，不改运行时；R2 起 prompt-modules/compose/plan 才读它。
 *       类型写死在代码里，界面只展示；主人只控制“模块出不出现”。
 * @ai 新增段必须同时在这里登记；缺一段 test-prompt-types 就红。
 *     类型 5 只能点当前板块真正能调用的工具；拿不准就登记为 readback。
 */

export const PROMPT_TYPE = Object.freeze({
  FULL: 1,
  POINTER: 2,
  TEMPLATE: 3,
  VALUE: 4,
  TOOL: 5,
});

export const TYPE_LABELS = Object.freeze({
  1: '全文',
  2: '指针',
  3: '模板',
  4: '短值',
  5: '工具',
});

export const TYPE_DESCRIPTIONS = Object.freeze({
  1: '纯文本整段进正文；需要时用 home_prompt(action="read", id=...) 读。',
  2: '纯文本按指针处理：line 只给一行地址，正文按需读；book 是地址簿，整段进正文。',
  3: '静态骨架 + 变量，整段进正文；变量由运行时提供。',
  4: '固定格式的短值（时间/令牌/状态/验证码），整段进正文。',
  5: '不内联正文：指针行点名一个工具，或读取本轮运行时快照。',
});

const spec = (type, extra = {}) => Object.freeze({ type, ...extra });
const full = (extra = {}) => spec(PROMPT_TYPE.FULL, extra);
const pointerLine = (extra = {}) => spec(PROMPT_TYPE.POINTER, {
  pointer: Object.freeze({ mode: 'line' }),
  ...extra,
});
const pointerBook = (extra = {}) => spec(PROMPT_TYPE.POINTER, {
  pointer: Object.freeze({ mode: 'book' }),
  ...extra,
});
const template = (primaryVar = '', extra = {}) => spec(PROMPT_TYPE.TEMPLATE, {
  ...(primaryVar ? { primaryVar } : {}),
  ...extra,
});
const value = (primaryVar, extra = {}) => spec(PROMPT_TYPE.VALUE, {
  primaryVar,
  ...extra,
});
const tool = (name, args = '', summaryVars = [], extra = {}) => spec(PROMPT_TYPE.TOOL, {
  pointer: Object.freeze({
    mode: 'tool',
    tool: String(name),
    args: String(args || ''),
    summaryVars: Object.freeze([...summaryVars]),
  }),
  ...extra,
});
const readback = (summaryVars = [], extra = {}) => spec(PROMPT_TYPE.TOOL, {
  pointer: Object.freeze({
    mode: 'readback',
    summaryVars: Object.freeze([...summaryVars]),
  }),
  ...extra,
});



/**
 * 类型表（P55-R8 起；QQ 事件 7→4：删 6 个旧 reason、加 3 个新 reason；P73-S2 加微信 18 段）。键必须与 PROMPT_SEGMENTS 完全一致
 * （test-prompt-types 校验）。
 * 说明：
 * - type 4 的 primaryVar 是“旧 {{text}} 模板”兼容用的主变量；运行时同时给 text。
 * - type 5 tool 只点当前板块能调用的工具；readback 用桥接内存里的本轮快照。
 * - 退役/从未启用的 67 段已从注册表与类型表删除；旧 store 由 registry 19→20 / 20→21 迁移清洗。
 */
export const TYPE_SPECS = Object.freeze({
  // ── 全局 ────────────────────────────────────────────────────────────────
  'self-who': template('characterName'),
  'self-unity': full(),
  'project-map': full(),
  'memory-digest': template('memoryDigest'),
  'backend-capabilities': full(),

  // ── 主循环 ──────────────────────────────────────────────────────────────
  'main-time': value('timeLine'),
  'main-head': template(),
  'main-token': value('tokenLine'),
  'main-framework': full(),
  'main-tools': full(),
  'main-tick-head': template(),
  'main-checklist': full(),
  'main-expression': full(),
  'main-boundary': full(),

  // ── QQ ──────────────────────────────────────────────────────────────────
  'qq-time': value('timeLine'),
  'qq-head': template('headText'),
  'qq-framework': full(),
  'qq-tools': full(),
  'qq-wake-steps': full(),
  'qq-expression': full(),
  'qq-checklist': full(),
  'qq-boundary': full(),
  'qq-token': value('tokenLine'),
  'qq-initial-prompt': value('initialPrompt'),
  'qq-alignment': readback(),
  'qq-language-mode': template('modeLabel'),
  'qq-status': template('statusText'),
  'qq-notes': template('notesLine'),
  'qq-takeover': template('takeoverKey'),
  'qq-wake-tail': template(),
  'qq-reason-bootstrap': template(),
  'qq-reason-called': template(),
  'qq-reason-timer': template(),
  'qq-reason-catchup': template(),

  // ── 微信（P73-S2）───────────────────────────────────────────────────────
  'wechat-time': value('timeLine'),
  'wechat-token': value('tokenLine'),
  'wechat-initial-prompt': value('initialPrompt'),
  'wechat-head': template('headText'),
  'wechat-status': template('statusText'),
  'wechat-notes': template('notesLine'),
  'wechat-wake-tail': template(),
  'wechat-reason-bootstrap': template(),
  'wechat-reason-called': template(),
  'wechat-reason-timer': template(),
  'wechat-reason-catchup': template(),
  'wechat-reason-command': template(),
  'wechat-checklist': full(),
  'wechat-framework': full(),
  'wechat-tools': full(),
  'wechat-wake-steps': full(),
  'wechat-expression': full(),
  'wechat-boundary': full(),

  // ── B站 ─────────────────────────────────────────────────────────────────
  'bili-framework': full(),
  'bili-steps': full(),
  'bili-status': template(),
  'bili-takeover': template(),
  'bili-boundary': full(),
  'bili-materials': pointerBook(),
  'bili-time': value('timeLine'),
  'bili-wake-head': template(),
  'bili-token': value('tokenLine'),
  'bili-orchestrator': readback(),
  'bili-self': value('selfLine'),
  'bili-admin': value('adminLine'),
  'bili-alignment': readback(),
  'bili-command-table': tool('home_command', 'action="list", target="bili"', ['activeCount']),
  'bili-tools': full(),
  'bili-checklist': full(),
  'bili-language-mode': template('modeLabel'),
  'bili-silence': value('silenceLine'),
  'bili-silent-mode': template(),
  'bili-diary-push': template(),
  'bili-attack': full(),
  'bili-event-skip-slot': template(),
  'bili-event-skip-night': template(),
  'bili-event-dm': template(),
  'bili-event-listen': template(),
  'bili-event-live': template(),
  'bili-event-dynamic-slot': template(),
  'bili-event-dynamic-catchup': template(),
  'bili-event-attack': template(),
  'bili-event-ta': template(),
  'bili-command-prompt': tool('home_command', 'action="status", id=当前命令 id', ['commandId', 'state', 'goalBrief', 'risk']),
  'bili-command-content': template(),
  'bili-command-guide': full(),

  // ── 工作 ────────────────────────────────────────────────────────────────
  'work-time': value('timeLine'),
  'work-head': template(),
  'work-token': value('tokenLine'),
  'work-task': template(),
  'work-plan': template(),
  'work-code': value('codeLine'),
  'work-outside-code': value('outsideCodeLine'),
  'work-dirs': template(),
  'work-checklist': full(),
  'work-boundary': full(),
  'work-now': template('nowText'),
  'work-now-review': full(),
  'work-now-plan': full(),
  'work-now-code': full(),
  'work-now-waiting': full(),
  'work-framework': full(),
  'work-tools': full(),

  // ── 画画 ────────────────────────────────────────────────────────────────
  'paint-time': value('timeLine'),
  'paint-head': template(),
  'paint-token': value('tokenLine'),
  'paint-boundary': full(),
  'paint-checklist': full(),
  'paint-framework': full(),
  'paint-tools': full(),
  'paint-task': template(),
  'paint-inbox': template(),
  'paint-now': template('nowText'),

  // ── 游戏（P80-S6；第七个子系统）──────────────────────────────────────────
  'game-head': template(),
  'game-mode': template('modeText'),
  'game-status': template('statusText'),
  'game-boundary': full(),
  'game-framework': full(),
  'game-tools': full(),
  'game-events': template('eventsText'),
  'game-recap': full(),
  'game-memory': full(),
  'game-time': value('timeLine'),
  'game-token': value('tokenLine'),
  'game-now': template('nowText'),

  // ── P45 九节脊梁（registry 30；mapping §2） ─────────────────────────────
  'spine-continue': template(),
  'spine-loop': full(),
  'spine-recovery': full(),
  'spine-task-ledger': full(),
  'spine-heartbeat': template('heartbeatText'),
  'spine-address-book': pointerBook(),
});

/**
 * P45-R9：5 个脊梁段已并入 TYPE_SPECS；保留只读子集给运行时/测试引用。
 */
export const SPINE_TYPE_SPECS = Object.freeze(
  Object.fromEntries(Object.entries(TYPE_SPECS).filter(([id]) => id.startsWith('spine-'))),
);

/** 提示词段的虚拟地址：home://prompt/<id>。 */
export function promptAddress(id) {
  return `home://prompt/${encodeURIComponent(String(id ?? '').trim())}`;
}

/** 地址或裸 id 归一到模块 id；不是地址就原样返回。 */
export function normalizePromptRef(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const match = raw.match(/^home:\/\/prompt\/([^?#]+)/i);
  if (!match) return raw;
  try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

export function typeSpecFor(id) {
  return TYPE_SPECS[String(id ?? '').trim()] ?? null;
}

export function typeLabelOf(type) {
  return TYPE_LABELS[Number(type)] ?? '';
}

export function isPointerType(type) {
  const n = Number(type);
  return n === PROMPT_TYPE.POINTER || n === PROMPT_TYPE.TOOL;
}

/**
 * 规则指针里的“当前启用细项”：
 * 只列 enabled 且 pointerHandled === 'qq-rules-pointer' 的段；关掉的不出现。
 * @param {Array<{id:string,title:string,guide?:string,enabled?:boolean,pointerHandled?:string}>} items
 */
export function buildPointerIndex(items = []) {
  const list = Array.isArray(items) ? items : [];
  return list
    .filter((item) => item && item.enabled !== false && item.pointerHandled === 'qq-rules-pointer')
    .map((item) => {
      const title = String(item.title || item.id || '').trim();
      const guide = String(item.guide || '').trim();
      return `${title}（${item.id}）${guide ? `：${guide}` : ''}`;
    })
    .join('；');
}
