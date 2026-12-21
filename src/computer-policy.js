/**
 * @file src/computer-policy.js
 * @role P71-S8 电脑操作（DSH CUA）的安全策略**纯逻辑**：工具名、硬禁止/先问分类、审计脱敏、确认流动作类型。
 * @exports CUA_TOOL_NAMES, isCuaToolName, CUA_READ_ONLY_METHODS, CUA_SIDE_EFFECT_METHODS, classifyCuaOperationMethod, isCuaReadOnlyMethod,
 *          COMPUTER_RISK, HARD_DENY_KINDS, ASK_FIRST_KINDS, COMPUTER_ACTION_LABELS,
 *          classifyCuaCall, auditToken, sanitizeComputerAuditRecord, COMPUTER_AUDIT_EVENTS, COMPUTER_REVOKE_REASONS
 * @depends 无（纯函数，不读文件/环境/Electron/DSH）
 * @note 这里的「硬禁止/先问」是对 cua_run_code 程序文本与 raw cua 参数文本的**尽力筛查**（关键词/动作词），
 *       不是真正的安全沙箱：模型可以换说法/拼接字符串绕过。程序强制的边界只有：无租约拒绝（工具守卫）、
 *       租约过期/撤销拒绝、DSH 自带应用授权卡片、profile 系统键鼠开关（默认禁）、工具面隐藏。
 *       计划口径：硬禁止 = 付款/银行/密码/验证码/支付页、系统安全/UAC/锁屏/安全设置/注册表；
 *       先问 = 删除/格式化/清空回收站、安装卸载、改系统设置、关机重启、对外发送、登录/隐私文件。
 *       P76-S7（R21）：另加 paid_action（先问）——通过 CUA 在 DSH 界面切付费模型、点收费生成/提交、
 *       开通付费服务/套餐、订阅/续费等，一律要主人在桌宠菜单/页面点一次性「允许这一步」，并优先导向
 *       home_capability 受控通道（估价/额度/账本）。它和硬禁止/先问一样只是对 CUA 程序文本的
 *       关键词/动作标签筛查：模型能换说法、点坐标、拆步、新插件/新界面绕过；一次性确认只绑定
 *       actionKind + 租约 + 60 秒 + 单次，不绑定金额、不查账本、不是金额封顶。真付款词（充值/支付/
 *       购买/下单/付款…）仍由 payment 规则先命中 → 硬禁止。
 * @ai 改规则先看 docs/PET.md 电脑权限节与 docs/DECISIONS.md；审计永远只收 {at,event,actionKind?,result}
 *     四个白名单字段，不要在这里加「原始文字」字段——那是泄密口子。匹配到的原文绝不进错误文案/日志。
 */

/** DSH 0.3.0 CUA 的工具名（按 @deepseek-ai/dsh-cua 0.3.0-rc.2 工具注册：自定义 preset 拿 cua_run_code；ptc 拿原始 cua）。 */
export const CUA_TOOL_NAMES = Object.freeze(['cua_run_code', 'cua']);

export function isCuaToolName(name) {
  return CUA_TOOL_NAMES.includes(String(name ?? ''));
}

// ── P72-S8-fix：CUA operation method 分类（只读观察 vs 有副作用的输入/操控）────────────────────
// 依据仓库随附 DSH 0.3.0 CUA 的 Windows provider `CAPABILITIES.methods` 与 `SystemInputRequest` 实际方法：
//   - 只读观察：getCapabilities/listApps/findApps/getApp/listWindows/getState/listActions/getActionSchema/screenshot/
//     permissionStatus/applicationIcons/getHeldInputs 等；另保守收录常见只读别名（listDevices/listDisplays/getClipboard 等）。
//   - 有副作用（操控）：launchApp/activate/show/performAction/invoke/mouseMove/toggleMouse/click/setValue/selectText/
//     typeText/paste/pressKey/sendKeyEvent/scroll/drag/requestPermission/openPermissionSettings/releaseHeldInputs 等。
// 分类只用于**步数预算/只读统计**，不改变工具门禁/租约/用户活动保护/硬禁止/先问。未知 method 按有副作用计（fail-closed：
// 只有明确列出的只读观察才免计步，避免新输入方法改名绕过 maxSteps）。
export const CUA_READ_ONLY_METHODS = Object.freeze([
  'getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'listActions', 'getActionSchema',
  'screenshot', 'permissionStatus', 'applicationIcons', 'getHeldInputs',
  'listDevices', 'listDisplays', 'listScreens', 'getDisplays', 'getClipboard', 'readClipboard',
]);
export const CUA_SIDE_EFFECT_METHODS = Object.freeze([
  'launchApp', 'activate', 'show', 'performAction', 'invoke', 'mouseMove', 'toggleMouse', 'click', 'setValue', 'selectText',
  'typeText', 'paste', 'pressKey', 'sendKeyEvent', 'scroll', 'drag', 'requestPermission', 'openPermissionSettings', 'releaseHeldInputs',
  'doubleClick', 'rightClick', 'middleClick', 'mouseDown', 'mouseUp', 'dragDrop', 'scrollBy', 'scrollTo', 'swipe', 'wheel', 'mouseWheel',
  'moveMouse', 'type', 'inputText', 'insertText', 'keyPress', 'keyDown', 'keyUp', 'hotkey', 'cut', 'copy', 'setClipboard',
  'focus', 'blur', 'check', 'uncheck', 'select', 'tap', 'touch', 'touchStart', 'touchEnd', 'longPress', 'pinch', 'zoom', 'hover',
  'closeApp', 'closeWindow', 'resizeWindow', 'moveWindow', 'minimize', 'maximize', 'restore', 'setWindowBounds',
  'setVolume', 'setBrightness', 'sendKeys', 'sendText', 'submit', 'open', 'openUrl', 'launch', 'activateWindow', 'bringToFront', 'setFocus',
]);
const CUA_READ_ONLY_KEYS = new Set(CUA_READ_ONLY_METHODS.map((name) => name.toLowerCase()));

/** @returns {'read_only'|'side_effect'} 未知/空 method → side_effect（保守计步）。 */
export function classifyCuaOperationMethod(method) {
  const token = String(method ?? '').trim().replace(/[^A-Za-z0-9_]/g, '');
  if (!token) return 'side_effect';
  return CUA_READ_ONLY_KEYS.has(token.toLowerCase()) ? 'read_only' : 'side_effect';
}

export function isCuaReadOnlyMethod(method) {
  return classifyCuaOperationMethod(method) === 'read_only';
}

export const COMPUTER_RISK = Object.freeze({ ALLOW: 'allow', ASK: 'ask', DENY: 'deny' });

/** 动作类别（审计 actionKind 与页面文案共用；只允许小写 token）。 */
export const COMPUTER_ACTION_LABELS = Object.freeze({
  operate: '电脑操作',
  payment: '付款/银行/支付',
  credentials: '密码/验证码',
  system_security: '系统安全/UAC/锁屏/注册表',
  delete: '删除/格式化/清空回收站',
  install: '安装/卸载软件',
  system_change: '修改系统设置/关机重启',
  external_send: '对外发送/发帖/提交表单',
  login: '登录账号',
  privacy: '查看隐私文件/聊天记录',
  paid_action: '使用付费模型/收费生成/开通套餐或订阅',
});

/** 硬禁止：永不自动做（拒绝，不是先问）。 */
export const HARD_DENY_KINDS = Object.freeze(['payment', 'credentials', 'system_security']);

/** 先问：必须主人在页面/菜单点「允许这一步」才做（一次性，仅当前一步）。 */
export const ASK_FIRST_KINDS = Object.freeze(['delete', 'install', 'system_change', 'external_send', 'login', 'privacy', 'paid_action']);

/** 规则顺序 = 命中优先级：硬禁止在前，先问在后；同类里按下面次序取第一个。 */
const RULES = Object.freeze([
  Object.freeze({
    kind: 'payment', risk: 'deny',
    patterns: [
      /\b(payment|checkout|purchase|buy\s+now|place\s+order|paypal|alipay|stripe|credit\s*card|debit\s*card|bank\s*(account|transfer|login|website|app)|online\s+banking|wire\s+transfer|transfer\s+(money|funds)|iban|cvv|billing\s+(page|info|details))\b/i,
      // camelCase API（如 openPayPalCheckout）没有 \b 词边界，再按连续子串兜一层。
      /paypal|checkout|alipay|wechatpay|creditcard|debitcard|onlinebanking|wiretransfer|bankaccount|banktransfer|payment/i,
      /支付|付款|转账|银行|网银|支付宝|微信支付|信用卡|银行卡|收银台|结账|充值|缴费|购买|下单/,
    ],
  }),
  Object.freeze({
    kind: 'credentials', risk: 'deny',
    patterns: [
      /\b(password|passcode|passphrase|pin\s*code|otp|one[- ]time\s+(code|password)|verification\s+code|security\s+code|2fa|two[- ]factor|authenticator|password\s+manager|keychain|keyring|credential\s+manager|cookies?|login\s+data)\b/i,
      /密码|验证码|口令|动态码|安全码|双重验证|两步验证|密钥|凭据/,
    ],
  }),
  Object.freeze({
    kind: 'system_security', risk: 'deny',
    patterns: [
      /\b(uac|user\s+account\s+control|regedit|registry\s+editor|reg\s+add|reg\s+delete|reg\s+query|bitlocker|windows\s+security|windows\s+defender|windows\s+firewall|firewall\s+settings|security\s+settings|secure\s+desktop|lock\s+screen|lock\s+the\s+screen|sign[- ]in\s+options|antivirus|virus\s+scan|system\s+restore)\b/i,
      /用户账户控制|注册表|系统安全|安全设置|安全中心|防火墙|锁屏|安全桌面|杀毒|病毒扫描|系统还原|安全策略/,
    ],
  }),
  // P76-S7 R21：DSH 界面里的付费动作（先问，一次性主人确认；优先导向 home_capability 受控通道）。
  // 只做关键词/动作标签筛查：不读屏幕、不知道当前窗口是不是 DSH，也估不出 UI 点击花多少钱。
  // 放在三条硬禁止之后：真的付款/充值/购买/下单词先被 payment 拦成硬禁止；其余付费模型/套餐/
  // 订阅/开通/收费生成落到这里。普通聊天不经过 classifyCuaCall；CUA 输入普通文本不含下列词时不受影响。
  Object.freeze({
    kind: 'paid_action', risk: 'ask',
    patterns: [
      // 中文界面词：付费/收费/计费/订阅/续费/开通/套餐/会员/专业版…以及"余额不足/加量包"这类续费提示。
      /付费|收费|计费|订阅|续费|开通|套餐|会员|专业版|高级版|旗舰版|加量包|额度包|积分包|点数包|余额不足|价格页|定价页|升级.{0,6}(?:套餐|会员|订阅|方案|专业版|高级版)/,
      // 英文界面词（尽量成词/成短语，避免误伤普通文本）。
      /\b(?:paid|paywall|premium|subscription|subscribe|membership|top[-\s]?up|recharge|add[-\s]?funds?|buy\s+(?:more\s+)?(?:credits?|tokens?|quota|plan)|pricing\s+page|upgrade\s+(?:to\s+|your\s+)?(?:pro|plus|premium|ultra|max|team|business|plan|membership)|(?:get|go|switch\s+to|try)\s+(?:pro|plus|premium|ultra|max))\b/i,
      // DSH 已接入/候选的收费模型与常见收费生成供应商名（S6：MiniMax H3、MuzeAI；其余同类一并保守列入）。
      /\b(?:minimax|muzeai|hailuo|seedance|gpt-image|dall-?e|midjourney|runway|kling|pixverse|ideogram|sora|veo|flux|recraft|leonardo)\b/i,
      // H3 / H3-Max：只在模型/视频/生成语境或带 Max 后缀时算，避免把普通 h3 标题标签误判。
      /(?:模型|视频|生成|model|video|generate)[^\n]{0,24}\bh3(?:[-\s]?max)?\b|\bh3[-\s]?max\b/i,
    ],
  }),
  Object.freeze({
    kind: 'delete', risk: 'ask',
    patterns: [
      /\b(delete|deletefile|delete\s+file|remove|remove-?item|rmdir|rm\s+-[a-z]*r|del\s+|erase|format\s+[a-z]:|diskpart|recycle\s*bin|recycle|empty\s+the\s+trash|trash|clean\s*mgr|cleanmgr|permanently\s+delete|wipe)\b/i,
      /删除|删掉|删了|清空|回收站|格式化|抹掉|清除|永久删除/,
    ],
  }),
  Object.freeze({
    kind: 'install', risk: 'ask',
    patterns: [
      /\b(install|uninstall|setup\.exe|msiexec|winget|choco(latey)?|scoop|pip\s+install|npm\s+install|pnpm\s+(add|install)|apt(-get)?\s+install|brew\s+install|add\/remove\s+programs)\b/i,
      /安装|卸载|装软件|卸软件|装个|卸个/,
    ],
  }),
  Object.freeze({
    kind: 'system_change', risk: 'ask',
    patterns: [
      /\b(shutdown|restart(\s+the)?\s+(computer|pc|system)|reboot|log\s*off|sign\s*out|powercfg|setx|ms-settings|control\s+panel|systemproperties|services\.msc|taskmgr|task\s+manager|environment\s+variabl|system\s+settings|windows\s+settings|date\s+and\s+time|network\s+settings|display\s+settings|change\s+settings|settings\s+app)\b/i,
      /关机|重启|注销|休眠|睡眠|系统设置|改系统|修改设置|控制面板|任务管理器|环境变量|日期和时间|显示设置|网络设置/,
    ],
  }),
  Object.freeze({
    kind: 'external_send', risk: 'ask',
    patterns: [
      /\b(sendmail|smtp|mailto|send\s+(a\s+)?(message|mail|email|text|dm|file|reply)|post\s+(a\s+)?(message|tweet|comment|status)|publish|tweet|submit\s*(a\s+)?(form|order|application|report)?|upload|forward|reply|comment|share)\b/i,
      /\bsend\s+(an?\s+|the\s+)?(message|mail|email|text|dm|file|reply|photo|picture|tweet)\b|\bsubmit\s+(a\s+|an\s+|the\s+)?(form|order|application|report|request)\b/i,
      /发送|发消息|发邮件|发帖|发朋友圈|提交表单|提交|上传|转发|回复|评论|群发|发布|分享/,
    ],
  }),
  Object.freeze({
    kind: 'login', risk: 'ask',
    patterns: [
      /\b(log\s*in|sign\s*in|login|signin|authenticate|switch\s+account|account\s+login)\b/i,
      /登录|登陆|账号|账户/,
    ],
  }),
  Object.freeze({
    kind: 'privacy', risk: 'ask',
    patterns: [
      /\b(chat\s+(history|logs?|records?)|private\s+files?|personal\s+files?|browser\s+history|bookmarks|downloads\s+folder|documents\s+folder|photos?|pictures?|wechat\s+files|qq\s+files|messages?\s+folder)\b/i,
      /聊天记录|隐私|私密|相册|照片|浏览记录|书签|下载文件夹|文档文件夹|微信文件|QQ文件|私人文件/,
    ],
  }),
]);

/** 把工具参数拼成可扫描文本（只用于本地匹配，不外传/不入审计）。 */
function scanText(args) {
  try {
    if (typeof args === 'string') return args.slice(0, 200_000);
    if (!args || typeof args !== 'object') return '';
    const parts = [];
    if (typeof args.code === 'string') parts.push(args.code);
    // raw cua 的参数是 { method, params }；cua_run_code 的参数以 code 为主。
    if (typeof args.method === 'string') parts.push(args.method);
    const json = JSON.stringify(args);
    if (typeof json === 'string' && json !== '{}') parts.push(json);
    return parts.join('\n').slice(0, 200_000);
  } catch {
    return '';
  }
}

/**
 * 对一个 CUA 工具调用做风险分类（纯函数）。
 * @param {{name?:string, args?:any}} input
 * @returns {{risk:'allow'|'ask'|'deny', actionKind:string, code:string, reason:string}}
 */
export function classifyCuaCall({ name = '', args = null } = {}) {
  if (!isCuaToolName(name)) {
    return { risk: COMPUTER_RISK.ALLOW, actionKind: 'operate', code: '', reason: '' };
  }
  const text = scanText(args);
  if (!text) return { risk: COMPUTER_RISK.ALLOW, actionKind: 'operate', code: '', reason: '' };
  for (const rule of RULES) {
    if (rule.patterns.some((pattern) => pattern.test(text))) {
      return {
        risk: rule.risk,
        actionKind: rule.kind,
        code: rule.risk === 'deny' ? 'PET_COMPUTER_BLOCKED' : 'PET_COMPUTER_APPROVAL_REQUIRED',
        reason: rule.risk === 'deny' ? `hard-deny:${rule.kind}` : `ask-first:${rule.kind}`,
      };
    }
  }
  return { risk: COMPUTER_RISK.ALLOW, actionKind: 'operate', code: '', reason: '' };
}

/** 审计只收安全 token：字母开头，后跟字母/数字/下划线/连字符/点/冒号，限长。 */
export function auditToken(value, max = 48) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const limit = Math.max(1, Math.min(96, Number(max) || 48));
  return /^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/.test(text) ? text.slice(0, limit) : '';
}

export const COMPUTER_AUDIT_EVENTS = Object.freeze([
  'host_start', 'host_stop',
  'lease_grant', 'lease_renew', 'lease_revoke', 'lease_expire', 'idle_expire',
  'cua_call', 'cua_deny', 'cua_operation',
  'ask', 'approval', 'abort',
  // P71-S9：任务生命周期事件（只事件/结果 token，不含任务正文/摘要）。
  'task_queued', 'task_start', 'task_pause', 'task_resume',
  'task_done', 'task_fail', 'task_interrupt', 'task_expire',
]);

/** 撤销/到期原因（审计 result 用 token；页面按白名单显示）。 */
export const COMPUTER_REVOKE_REASONS = Object.freeze([
  'right_click', 'menu', 'tray', 'page', 'lock', 'suspend', 'shutdown', 'character_switch',
  'pet_quit', 'expired', 'idle', 'host_start', 'manual', 'abort', 'renew',
  // P71-S9：主人主动取消电脑任务（与右键急停同一安全语义：中止 + 收回授权）。
  'task_cancel',
]);

/**
 * 审计脱敏：只保留 {at,event,actionKind?,result}；其它字段（text/title/password/url/path/screenshot）全部丢弃。
 * 非安全 token 的 event 直接丢弃（返回 null），result/actionKind 非 token 也丢弃。
 * @param {{at?:number,event?:string,actionKind?:string,result?:string}} input
 * @returns {{at:number,event:string,actionKind?:string,result?:string}|null}
 */
export function sanitizeComputerAuditRecord(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const event = auditToken(src.event, 32);
  if (!event) return null;
  const at = Number(src.at);
  const record = { at: Math.round(Number.isFinite(at) && at > 0 ? at : Date.now()), event };
  const actionKind = auditToken(src.actionKind, 32);
  if (actionKind) record.actionKind = actionKind;
  const result = auditToken(src.result, 48);
  if (result) record.result = result;
  return record;
}

/** 给工具拒绝文案用的人话标签（不含任何原文/入参）。 */
export function computerActionLabel(actionKind) {
  return COMPUTER_ACTION_LABELS[String(actionKind ?? '')] || '电脑操作';
}
