/**
 * @file src/subsystems/capabilities.js
 * @role 子系统权限矩阵与路由层检查
 * @exports CAPABILITIES, CAPABILITY_MATRIX, capabilitiesFor, can, requireCapability
 * @depends ./registry.js（只用于注释；运行时不依赖）
 * @note 权限是安全边界，不能只写在提示词里。路由层必须调用 requireCapability。
 * @ai 改这个文件前：① 新增能力必须同时补测试；② 主循环写内心/角色卡、工作只读，
 *     ③ 工作/QQ/B站永远没有 qq.send；④ 主人是唯一能改技巧 runBy 的角色。
 */

export const CAPABILITIES = Object.freeze({
  INNER_READ: 'inner.read',
  INNER_WRITE: 'inner.write',
  INNER_REQUEST: 'inner.request',
  INNER_REQUEST_READ: 'inner.request.read',
  INNER_REQUEST_RESOLVE: 'inner.request.resolve',
  CARD_READ: 'card.read',
  CARD_WRITE: 'card.write',
  CARD_REQUEST: 'card.request',
  MEMORY_READ_SCOPED: 'memory.read.scoped',
  MEMORY_READ_ALL: 'memory.read.all',
  MEMORY_READ_ARCHIVE: 'memory.read.archive',
  MEMORY_WRITE: 'memory.write',
  MEMORY_ACCESS_REVIEW: 'memory.access.review',
  SKILL_READ_SCOPED: 'skill.read.scoped',
  SKILL_READ_ALL: 'skill.read.all',
  SKILL_WRITE: 'skill.write',
  SKILL_REQUEST: 'skill.request',
  SKILL_GRANT: 'skill.grant',
  SKILL_MANAGE: 'skill.manage',
  COMMAND_CREATE: 'command.create',
  COMMAND_UPDATE: 'command.update',
  COMMAND_CANCEL: 'command.cancel',
  COMMAND_APPROVE: 'command.approve',
  COMMAND_ASK: 'command.ask',
  MAILBOX_SEND: 'mailbox.send',
  MAILBOX_READ: 'mailbox.read',
  MAILBOX_READ_ALL: 'mailbox.read.all',
  SUBSYSTEM_STATUS: 'subsystem.status',
  SUBSYSTEM_START: 'subsystem.start',
  SUBSYSTEM_STOP: 'subsystem.stop',
  SUBSYSTEM_REQUEST: 'subsystem.request',
  SUBSYSTEM_HANDOFF: 'subsystem.handoff',
  SUBSYSTEM_TAKEOVER: 'subsystem.takeover',
  WORK_REQUEST: 'work.request',
  APPROVAL_SUBMIT: 'approval.submit',
  WORK_EXECUTE: 'work.execute',
  QQ_SEND: 'qq.send',
  // P73：微信面自己的发送位（与 qq.send 分开；没有本地工具位）。
  WECHAT_READ: 'wechat.read',
  WECHAT_SEND: 'wechat.send',
  LANGUAGE_READ: 'language.read',
  // P80-S6：游戏面。read = 读状态/简报/事件/画面；play = 在游戏内自己的单位/建筑上动手（不代打）。
  GAME_READ: 'game.read',
  GAME_PLAY: 'game.play',
});

const ALL = Object.values(CAPABILITIES);

/** B站/画画这类“只读角色之家 + 申请 + 信箱 + 命令回写”的标准能力面。 */
export const STANDARD_SUBSYSTEM_CAPABILITIES = Object.freeze([
  CAPABILITIES.INNER_READ, CAPABILITIES.INNER_REQUEST,
  CAPABILITIES.CARD_READ, CAPABILITIES.CARD_REQUEST,
  CAPABILITIES.MEMORY_READ_SCOPED, CAPABILITIES.MEMORY_WRITE,
  CAPABILITIES.SKILL_READ_SCOPED, CAPABILITIES.SKILL_REQUEST,
  CAPABILITIES.COMMAND_UPDATE, CAPABILITIES.COMMAND_ASK,
  CAPABILITIES.MAILBOX_SEND, CAPABILITIES.MAILBOX_READ,
  CAPABILITIES.SUBSYSTEM_STATUS, CAPABILITIES.SUBSYSTEM_REQUEST, CAPABILITIES.WORK_REQUEST,
  // P39：常驻子系统可以自己请求“到线交接”；工作不参与。
  CAPABILITIES.SUBSYSTEM_HANDOFF,
]);

export const CAPABILITY_MATRIX = Object.freeze({
  owner: Object.freeze([...ALL]),
  main: Object.freeze([
    CAPABILITIES.INNER_READ, CAPABILITIES.INNER_WRITE,
    CAPABILITIES.INNER_REQUEST_READ, CAPABILITIES.INNER_REQUEST_RESOLVE,
    CAPABILITIES.CARD_READ, CAPABILITIES.CARD_WRITE,
    CAPABILITIES.MEMORY_READ_ALL, CAPABILITIES.MEMORY_READ_ARCHIVE, CAPABILITIES.MEMORY_WRITE,
    CAPABILITIES.MEMORY_ACCESS_REVIEW,
    CAPABILITIES.SKILL_READ_ALL, CAPABILITIES.SKILL_WRITE, CAPABILITIES.SKILL_MANAGE, CAPABILITIES.SKILL_GRANT,
    CAPABILITIES.COMMAND_CREATE, CAPABILITIES.COMMAND_UPDATE,
    CAPABILITIES.COMMAND_CANCEL, CAPABILITIES.COMMAND_APPROVE, CAPABILITIES.COMMAND_ASK,
    CAPABILITIES.MAILBOX_SEND, CAPABILITIES.MAILBOX_READ, CAPABILITIES.MAILBOX_READ_ALL,
    CAPABILITIES.SUBSYSTEM_STATUS, CAPABILITIES.SUBSYSTEM_START, CAPABILITIES.SUBSYSTEM_STOP,
    CAPABILITIES.SUBSYSTEM_HANDOFF, CAPABILITIES.SUBSYSTEM_TAKEOVER,
    CAPABILITIES.APPROVAL_SUBMIT,
    // P80-S6：主循环能读游戏面状态、也能让游戏面起停/切档（真正动手仍在 game 会话里按边界做）。
    CAPABILITIES.GAME_READ, CAPABILITIES.GAME_PLAY,
  ]),
  qq: Object.freeze([
    CAPABILITIES.INNER_READ, CAPABILITIES.INNER_REQUEST,
    CAPABILITIES.CARD_READ, CAPABILITIES.CARD_REQUEST,
    CAPABILITIES.MEMORY_READ_SCOPED, CAPABILITIES.MEMORY_WRITE,
    CAPABILITIES.SKILL_READ_SCOPED, CAPABILITIES.SKILL_REQUEST,
    // 命令只允许回写自己 running 命令的结果，不能创建草稿/改计划。
    CAPABILITIES.COMMAND_UPDATE, CAPABILITIES.COMMAND_ASK,
    CAPABILITIES.MAILBOX_SEND, CAPABILITIES.MAILBOX_READ,
    CAPABILITIES.SUBSYSTEM_STATUS, CAPABILITIES.SUBSYSTEM_REQUEST, CAPABILITIES.WORK_REQUEST, CAPABILITIES.APPROVAL_SUBMIT,
    CAPABILITIES.SUBSYSTEM_HANDOFF,
    CAPABILITIES.QQ_SEND, CAPABILITIES.LANGUAGE_READ,
  ]),
  // P73：微信面拿 QQ 同档的「只读 + 申请」能力；没有本地执行、没有 qq.send、语言模式暂不接。
  wechat: Object.freeze([
    CAPABILITIES.INNER_READ, CAPABILITIES.INNER_REQUEST,
    CAPABILITIES.CARD_READ, CAPABILITIES.CARD_REQUEST,
    CAPABILITIES.MEMORY_READ_SCOPED, CAPABILITIES.MEMORY_WRITE,
    CAPABILITIES.SKILL_READ_SCOPED, CAPABILITIES.SKILL_REQUEST,
    CAPABILITIES.COMMAND_UPDATE, CAPABILITIES.COMMAND_ASK,
    CAPABILITIES.MAILBOX_SEND, CAPABILITIES.MAILBOX_READ,
    CAPABILITIES.SUBSYSTEM_STATUS, CAPABILITIES.SUBSYSTEM_REQUEST, CAPABILITIES.WORK_REQUEST, CAPABILITIES.APPROVAL_SUBMIT,
    CAPABILITIES.SUBSYSTEM_HANDOFF,
    CAPABILITIES.WECHAT_READ, CAPABILITIES.WECHAT_SEND,
  ]),
  bili: Object.freeze([
    ...STANDARD_SUBSYSTEM_CAPABILITIES,
    CAPABILITIES.LANGUAGE_READ,
  ]),
  paint: Object.freeze([
    ...STANDARD_SUBSYSTEM_CAPABILITIES,
  ]),
  // P80-S6：游戏面 = 标准只读/申请 + 游戏读写（read 看状态/简报/画面，play 动自己的单位/建筑）。
  game: Object.freeze([
    ...STANDARD_SUBSYSTEM_CAPABILITIES,
    CAPABILITIES.GAME_READ,
    CAPABILITIES.GAME_PLAY,
  ]),
  work: Object.freeze([
    CAPABILITIES.INNER_READ, CAPABILITIES.INNER_REQUEST,
    CAPABILITIES.CARD_READ, CAPABILITIES.CARD_REQUEST,
    CAPABILITIES.MEMORY_READ_ALL, CAPABILITIES.MEMORY_READ_ARCHIVE, CAPABILITIES.MEMORY_WRITE,
    CAPABILITIES.SKILL_READ_ALL, CAPABILITIES.SKILL_REQUEST,
    CAPABILITIES.COMMAND_CREATE, CAPABILITIES.COMMAND_UPDATE, CAPABILITIES.COMMAND_ASK,
    CAPABILITIES.SUBSYSTEM_STATUS, CAPABILITIES.SUBSYSTEM_REQUEST, CAPABILITIES.WORK_REQUEST,
    CAPABILITIES.WORK_EXECUTE,
  ]),
});

/** 主人（UI/控制台）是最高权限；未知 principal 一律空权限。 */
export function capabilitiesFor(principal) {
  const id = String(principal?.id ?? principal?.kind ?? '').trim();
  const list = CAPABILITY_MATRIX[id] ?? [];
  return new Set(list);
}

export function can(principal, capability) {
  if (!principal) return false;
  return capabilitiesFor(principal).has(String(capability));
}

/** 路由层用：返回 {ok:true} 或结构化 403。 */
export function requireCapability(principal, capability) {
  if (can(principal, capability)) return { ok: true };
  const id = String(principal?.id ?? principal?.kind ?? '').trim() || '未知';
  return {
    ok: false,
    status: 403,
    code: 'SUBSYSTEM_CAPABILITY',
    error: `当前身份（${id}）没有这个权限：${capability}`,
    hint: '这件事只能由对应子系统/主人做；需要改内心/角色卡请提交更新请求，不要直接写。',
  };
}
