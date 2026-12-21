/**
 * @file src/computer-task.js
 * @role P71-S9 电脑任务会话的**纯逻辑**：生命周期状态/来源/终态、桌宠气泡任务入口判定
 *       （显式前缀 + 保守自然语言）、任务提示块/继续提示块/投递回执、状态标签、任务记录归一。
 * @exports COMPUTER_TASK_STATES, COMPUTER_TASK_ACTIVE_STATES, COMPUTER_TASK_TERMINAL_STATES,
 *          COMPUTER_TASK_SOURCES, COMPUTER_TASK_LIMITS, COMPUTER_TASK_STATE_LABELS,
 *          COMPUTER_TASK_REASON_LABELS, COMPUTER_TASK_SOURCE_LABELS,
 *          isComputerTaskState, taskStateIsActive, taskStateIsTerminal, computerTaskStateLabel,
 *          computerTaskReasonLabel, parseComputerTaskCommand, buildComputerTaskBlock,
 *          buildComputerTaskResumeBlock, computerTaskReceiptText, cleanTaskSummary,
 *          normalizeTaskTotalSteps, normalizeComputerTaskRecord, taskStateForDisplay,
 *          computerTaskProgressText
 * @depends 无（纯函数，不读文件/环境/Electron/DSH，不调模型）
 * @note 任务生命周期（P71-S9）：
 *         idle(无) → queued(已投递待主循环开始) → running(主循环在逐步操作)
 *         running/queued + pendingAsk → waiting_confirm(投影态，等主人点「允许这一步」)
 *         running/queued --pause--> paused --resume--> running/queued
 *         → done(主循环报告完成) / failed(报告失败或步数/时长超限) / interrupted(撤销/急停/取消/换角色/锁屏/休眠/退出)
 *         / expired(授权到期或空闲收回)。
 *       与租约（computer-lease.json）分开：租约是授权；任务记录（computer-task.json）是这一次任务。
 * @ai ① 审计永远不写任务正文（正文只进给主循环的消息块与 console-inbox）；
 *     ② 任务入口判定必须保守：宁可留在 pet-chat 闲聊，也不能因为「打开电脑」这类闲聊触发电脑操作；
 *     ③ 显式前缀是主入口；自然语言只认锚定在句首的「用电脑/在电脑上/操作电脑 + 明确动作词」；
 *     ④ 任务记录字段变动要同步 src/computer-lease.js 的 taskSignText 规范化数组。
 */

/** 生命周期状态（idle = 没有任务记录；waiting_confirm 是投影态，不单独落盘）。 */
export const COMPUTER_TASK_STATES = Object.freeze([
  'idle', 'queued', 'running', 'waiting_confirm', 'paused', 'done', 'failed', 'interrupted', 'expired',
]);
/** 进行中（含暂停）——这些状态下主循环/自主行为要让位、气泡要显示。 */
export const COMPUTER_TASK_ACTIVE_STATES = Object.freeze(['queued', 'running', 'waiting_confirm', 'paused']);
/** 终态——任务结束，不能再被「继续」或自动恢复。 */
export const COMPUTER_TASK_TERMINAL_STATES = Object.freeze(['done', 'failed', 'interrupted', 'expired']);
/** 任务来源（只给状态/气泡看；来源是 token，不含正文）。 */
export const COMPUTER_TASK_SOURCES = Object.freeze(['pet_bubble', 'main', 'console', 'qq', 'mobile', 'page', 'unknown']);

/** 任务相关的输入/展示限制（纯常量，可单测）。 */
export const COMPUTER_TASK_LIMITS = Object.freeze({
  /** 单个任务正文最多多少码点（气泡输入本身 ≤1200）。 */
  textMax: 600,
  /** 主循环报告的一句进度/结果最多 120 码点（home_pet text 同为 120）。 */
  summaryMax: 120,
  totalStepsMax: 50,
  /** 同一个任务在短窗口内重复提交（网络重试/连点）视为重复，不重复投递/执行。 */
  dedupeMs: 15 * 1000,
  /** 任务记录保留/展示的步数上限（只是展示夹紧，真正预算在租约里）。 */
  stepDisplayMax: 999,
});

export const COMPUTER_TASK_STATE_LABELS = Object.freeze({
  idle: '无任务',
  queued: '排队中',
  running: '进行中',
  waiting_confirm: '等待主人确认',
  paused: '已暂停',
  done: '已完成',
  failed: '失败',
  interrupted: '已中断',
  expired: '已过期',
});

export const COMPUTER_TASK_REASON_LABELS = Object.freeze({
  right_click: '右键急停',
  task_cancel: '主人取消',
  menu: '菜单收回',
  tray: '托盘收回',
  page: '页面收回',
  expired: '授权到期',
  idle: '授权空闲收回',
  lock: '锁屏',
  suspend: '系统休眠',
  shutdown: 'DSH 退出',
  character_switch: '换角色',
  pet_quit: '桌宠退出',
  pet_stop: '停止桌宠',
  pet_restart: '重启桌宠',
  manual: '手动收回',
  invalid: '授权失效',
  lease_lost: '授权失效',
  delivery_failed: '投递失败',
  step_limit: '步数用完',
  task_timeout: '任务超时',
  pause: '主人暂停',
  reported: '主循环报告',
});

export const COMPUTER_TASK_SOURCE_LABELS = Object.freeze({
  pet_bubble: '桌宠气泡',
  main: '主循环',
  console: '控制台',
  qq: 'QQ',
  mobile: '手机',
  page: '页面',
  unknown: '主循环',
});

export function isComputerTaskState(state) {
  return COMPUTER_TASK_STATES.includes(String(state ?? ''));
}

export function taskStateIsActive(state) {
  return COMPUTER_TASK_ACTIVE_STATES.includes(String(state ?? ''));
}

export function taskStateIsTerminal(state) {
  return COMPUTER_TASK_TERMINAL_STATES.includes(String(state ?? ''));
}

export function computerTaskStateLabel(state) {
  return COMPUTER_TASK_STATE_LABELS[String(state ?? '')] || String(state || '');
}

export function computerTaskReasonLabel(reason) {
  return COMPUTER_TASK_REASON_LABELS[String(reason ?? '')] || '';
}

/** 投影态：queued/running 且有待确认步骤 → waiting_confirm（不单独落盘）。 */
export function taskStateForDisplay(state, { pendingAsk = false } = {}) {
  const raw = String(state ?? '');
  if ((raw === 'queued' || raw === 'running') && pendingAsk === true) return 'waiting_confirm';
  return raw;
}

function clampInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** 清理任务进度/结果摘要：去控制符、压空白、按码点截断（状态/气泡可见；绝不进审计）。 */
export function cleanTaskSummary(text, max = COMPUTER_TASK_LIMITS.summaryMax) {
  const limit = Math.max(8, Math.min(200, Math.round(Number(max) || COMPUTER_TASK_LIMITS.summaryMax)));
  const oneLine = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(oneLine);
  if (chars.length <= limit) return chars.join('');
  return `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`;
}

/** 预计步数：0 = 未知；1..50。 */
export function normalizeTaskTotalSteps(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(COMPUTER_TASK_LIMITS.totalStepsMax, n);
}

/**
 * 归一一条任务记录（读取/写盘共用）。只保留白名单字段；坏值回默认，不抛。
 * @param {object} input
 * @param {{now?:number}} [options]
 */
export function normalizeComputerTaskRecord(input = {}, { now = Date.now() } = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const stamp = (value) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const state = isComputerTaskState(src.state) ? String(src.state) : 'idle';
  const source = COMPUTER_TASK_SOURCES.includes(String(src.source ?? '')) ? String(src.source) : 'unknown';
  const safeId = (value, max) => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, max);
  const nowMs = stamp(now) || Date.now();
  const createdAt = stamp(src.createdAt) || nowMs;
  return {
    version: 1,
    taskId: safeId(src.taskId, 48),
    leaseId: safeId(src.leaseId, 64),
    source,
    state,
    step: clampInt(src.step, 0, 0, COMPUTER_TASK_LIMITS.stepDisplayMax),
    totalSteps: normalizeTaskTotalSteps(src.totalSteps),
    summary: cleanTaskSummary(src.summary),
    code: String(src.code ?? '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 48),
    reason: String(src.reason ?? '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 32),
    createdAt,
    startedAt: stamp(src.startedAt),
    updatedAt: stamp(src.updatedAt) || createdAt,
    endedAt: stamp(src.endedAt),
  };
}

// ── 桌宠气泡任务入口判定 ────────────────────────────────────────────────────

/**
 * 显式前缀（句首）：`电脑任务：…` / `电脑任务 …` / `/电脑任务 …` / `/电脑 …` / `/computer …` /
 * `computer: …` / `电脑帮忙：…`。前缀后的全部内容就是任务句子（原样交给主循环）。
 */
const EXPLICIT_PREFIXES = Object.freeze([
  /^电脑任务\s*[:：]\s*/,
  /^电脑任务\s+/,
  /^\/电脑任务(?:\s*[:：]\s*|\s+)/,
  /^\/电脑(?:\s*[:：]\s*|\s+)/,
  /^\/computer(?:\s*[:：]\s*|\s+)/i,
  /^computer\s*[:：]\s*/i,
  /^电脑帮忙\s*[:：]\s*/,
]);

/**
 * 保守自然语言：必须**句首**有明确请求标记（请/麻烦/帮我/帮忙/给我…）或「电脑短语 + 帮我/把/去…」，
 * 再出现「用电脑|在电脑上|通过电脑|操作电脑|控制电脑」并紧跟一个明确操作动词才触发。刻意不匹配：
 *   「打开电脑」「电脑怎么这么卡」「我平时用电脑做什么」「用电脑的时候记得喝水」「用电脑打字好累」
 *   「帮我买台电脑」。拿不准就返回「不是任务」→ 仍走 pet-chat 普通聊天，不误触发电脑操作。
 * 没有请求标记的句子请用显式前缀（「电脑任务：…」/「/电脑 …」）。
 */
const NATURAL_ACTIONS = '打开|关掉|关闭|切到|切换到?|搜索|查找|查一下|查查|看一下|看看|整理|处理|下载|复制|移动|重命名|截图|滚动|输入|打字|播放|暂停|找|做|写|填|删除|发';
const NATURAL_TASK_PATTERNS = Object.freeze([
  new RegExp(`^(?:请帮我|麻烦你|请你|请|麻烦|帮我|帮忙|给我|你帮我)\\s*(?:你)?\\s*(?:帮我|帮忙|给我)?\\s*(?:用电脑|在电脑上|通过电脑|操作电脑|控制电脑)\\s*(?:帮我|帮忙|给我|把|去|将)?\\s*(?:${NATURAL_ACTIONS})`),
  new RegExp(`^(?:用电脑|在电脑上|通过电脑|操作电脑|控制电脑)\\s*(?:帮我|帮忙|给我|把|去|将)\\s*(?:${NATURAL_ACTIONS})`),
]);

function cleanTaskBody(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 判断一条气泡/聊天输入是不是「电脑任务」。
 * @param {string} input 主人输入原文
 * @returns {{isTask:boolean, mode:''|'prefix'|'natural', task:string, error:null|{code:string,error:string,hint:string}}}
 */
export function parseComputerTaskCommand(input) {
  const raw = String(input ?? '').trim();
  const none = { isTask: false, mode: '', task: '', error: null };
  if (!raw) return none;
  let mode = '';
  let body = '';
  for (const re of EXPLICIT_PREFIXES) {
    const match = re.exec(raw);
    if (!match) continue;
    mode = 'prefix';
    body = raw.slice(match[0].length);
    break;
  }
  if (!mode && NATURAL_TASK_PATTERNS.some((pattern) => pattern.test(raw))) {
    mode = 'natural';
    body = raw;
  }
  if (!mode) return none;
  const task = cleanTaskBody(body);
  if (!task) {
    return {
      isTask: true, mode, task: '',
      error: { code: 'PET_COMPUTER_TASK_EMPTY', error: '电脑任务内容呢？', hint: '例：电脑任务：打开记事本，输入 hello' },
    };
  }
  if (Array.from(task).length > COMPUTER_TASK_LIMITS.textMax) {
    return {
      isTask: true, mode, task: '',
      error: {
        code: 'PET_COMPUTER_TASK_TOO_LONG',
        error: `电脑任务最多 ${COMPUTER_TASK_LIMITS.textMax} 个字`,
        hint: '把任务拆小一点，分两次派；太长 ta 也读不完',
      },
    };
  }
  return { isTask: true, mode, task, error: null };
}

/**
 * 投递给主循环的任务消息块（写进现有 console-inbox；不是新通道/新会话/新对话系统）。
 * 明确要求：先确认租约、先看再做、逐步验证、危险先停、用 home_pet(action="computer") 报进度、失败不重试。
 */
export function buildComputerTaskBlock({ taskId = '', task = '', source = 'pet_bubble' } = {}) {
  const id = String(taskId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  const from = COMPUTER_TASK_SOURCE_LABELS[String(source ?? '')] || '桌宠气泡';
  const body = String(task ?? '').trim();
  return [
    `【电脑任务】主人通过${from}交给你一个电脑任务（任务号 ${id}）：`,
    body,
    '执行要求：先确认电脑权限有效（cua_run_code 不可见或报 PET_COMPUTER_NO_LEASE，就停下请主人点桌宠菜单第 9 个「电脑权限」授权，不空转、不绕过）；先观察当前屏幕/窗口再列步骤，逐步操作并每步验证；硬禁止一律不做；先问类型或拿不准的步骤先停下，等主人在桌宠菜单/页面点「允许这一步」后只重试当前这一步；进度/完成/失败用 home_pet(action="computer", taskState="running|done|failed", totalSteps=预计步数, text="≤120 字进度或结果") 回报桌宠；默认最多 20 步/10 分钟；失败不自动重试；任务被暂停/取消/撤销或工具报 PET_COMPUTER_* 时按 hint 停，不改说法绕过；做完用一句话汇报结果，不重复执行同一任务。',
    '通用流程（不针对某个软件写死脚本）：看当前窗口/界面 → 把目标拆成小步骤 → 一次只做一步 → 看结果验证 → 失败就换更安全的方式或停下来问主人 → 只做被交代的事；未适配的软件不保证都能成功，看不懂下一步就停/问。',
    '技巧：动手前先 home_skill(action="list"|"search") 查已有技巧，有适用的就按需 read 后照步骤做（技巧只是经验，不替代租约/审批/额度，也不会自动执行代码）；成功后可把确认有效的通用步骤用 home_skill(action="write") 存/更新为文本技巧（适用软件/窗口特征、whenToUse、步骤、验证点、注意事项、tags、readers；不存密码/验证码/密钥/聊天原文/隐私，一次性的小操作不必都写）。',
    '付费动作：别自己用 CUA 在 DSH 界面切付费模型、点收费生成/提交、开通付费套餐/订阅；优先用 home_capability 受控通道（先估价、受三档额度限制、有账本）。被拦就停下等主人决定；主人点「允许这一步」只放行当前一步，是一次性确认，不等于金额封顶。',
  ].join('\n');
}

/** 主人在暂停后点「继续」时，经现有控制台收件箱发给主循环的继续提示（同一任务，不是新任务）。 */
export function buildComputerTaskResumeBlock({ taskId = '', source = 'pet_bubble' } = {}) {
  const id = String(taskId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  const from = COMPUTER_TASK_SOURCE_LABELS[String(source ?? '')] || '桌宠气泡';
  return [
    `【电脑任务·继续】主人通过${from}点了「继续」，电脑权限仍然有效（任务号 ${id}）。`,
    '接着做完刚才这个电脑任务：先看当前窗口/已有结果确认做到哪一步，从上次中断处继续；不要重复已经完成的步骤，也不要重做整个任务；仍受原来的步数/时长上限、硬禁止、先问与主人在用键鼠规则约束；完成/失败用 home_pet(action="computer", taskState="done|failed", text="一句≤120 字结果") 回报，不要再派一次同样的任务。',
  ].join('\n');
}

/** 气泡/页面用的投递回执（不含任务正文）。 */
export function computerTaskReceiptText({ taskId = '', duplicate = false, delivery = null } = {}) {
  const id = String(taskId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  if (duplicate === true) {
    return `这个电脑任务刚刚已经交给主循环了（任务号 ${id}），不会重复执行。`;
  }
  const mode = String(delivery?.mode || '');
  if (mode === 'steer' || mode === 'queue') {
    return `已收到电脑任务（任务号 ${id}），已交给主循环，ta 正在做；进度会显示在气泡里。要停就立刻右键连点两下。`;
  }
  if (mode === 'wait') {
    return `已收到电脑任务（任务号 ${id}），已叫醒主循环，ta 马上开始；进度会显示在气泡里。要停就立刻右键连点两下。`;
  }
  if (delivery?.mainOff === true) {
    return `已收到电脑任务（任务号 ${id}）。主循环现在没在运行，已放进 ta 的收件箱；打开主循环后 ta 会看到。`;
  }
  return `已收到电脑任务（任务号 ${id}），已放进主循环收件箱；ta 醒来就会处理。进度会显示在气泡里。`;
}

/** 「已做 N 步 / 预计 M 步」的进度文本（页面/状态正文用）。 */
export function computerTaskProgressText(task = {}) {
  const step = Math.max(0, Math.round(Number(task?.step) || 0));
  const total = normalizeTaskTotalSteps(task?.totalSteps);
  if (!step && !total) return '';
  return total ? `已做 ${step} 步 / 预计 ${total} 步` : `已做 ${step} 步`;
}

export default {
  COMPUTER_TASK_STATES,
  COMPUTER_TASK_ACTIVE_STATES,
  COMPUTER_TASK_TERMINAL_STATES,
  COMPUTER_TASK_SOURCES,
  COMPUTER_TASK_LIMITS,
  COMPUTER_TASK_STATE_LABELS,
  COMPUTER_TASK_REASON_LABELS,
  COMPUTER_TASK_SOURCE_LABELS,
  isComputerTaskState,
  taskStateIsActive,
  taskStateIsTerminal,
  computerTaskStateLabel,
  computerTaskReasonLabel,
  taskStateForDisplay,
  cleanTaskSummary,
  normalizeTaskTotalSteps,
  normalizeComputerTaskRecord,
  parseComputerTaskCommand,
  buildComputerTaskBlock,
  buildComputerTaskResumeBlock,
  computerTaskReceiptText,
  computerTaskProgressText,
};
