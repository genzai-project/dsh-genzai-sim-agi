/**
 * @file src/subsystems/catalog.js
 * @role 子系统唯一静态目录：id、标签、图标、会话 key、工作区、preset、依赖/派单/回写能力
 * @exports SUBSYSTEM_CATALOG, SUBSYSTEM_IDS, SUBSYSTEM_LABELS, DEPENDENT_IDS,
 *          DISPATCHER_IDS, WRITEBACK_IDS, GAME_IDS, subsystemDef, isSubsystemId, isGameId
 * @depends 无（纯数据，不读配置/不读文件）
 * @note 这里是“以后加系统只改一处”的入口；config/registry/apply/commands/state/UI
 *       都从这份目录派生。新增子系统时先加一项，再写它自己的运行时和页面。
 * @ai 改这个文件前：① 不要在这里读配置/读文件；② `dependent=true` 表示开着它必须开主循环；
 *     ③ `dispatch=true` 表示它能派命令（QQ/B站/工作/主循环），画画这类执行系统为 false；
 *     ④ `writeback=true` 表示它能回写 running 命令的 done/failed。
 */

const entry = (value) => Object.freeze(value);

export const SUBSYSTEM_CATALOG = Object.freeze([
  entry({
    id: 'main',
    label: '主循环',
    icon: '◎',
    kind: 'main',
    description: '想、判断、下令；不直接执行。',
    dependent: false,
    dispatch: true,
    writeback: false,
    persistent: true,
    sessionKey: 'subsystem:main',
    preset: 'genzai-main',
    workspaceDirName: 'main-agents',
    workspaceTitle: 'GENZAI-主循环',
  }),
  entry({
    id: 'qq',
    label: 'QQ',
    icon: '◍',
    kind: 'qq',
    description: '对外聊天；群聊/私聊各一个会话。',
    dependent: true,
    dispatch: true,
    writeback: true,
    persistent: true,
    sessionKey: 'qq',
    preset: 'qq-chat-v2',
    workspaceDirName: 'qq-agents',
    workspaceTitle: 'GENZAI-QQ',
  }),
  entry({
    id: 'wechat',
    label: '微信',
    icon: '✉',
    kind: 'wechat',
    description: '用自己的微信小号对外聊天；只在白名单里回私聊和群聊。',
    dependent: true,
    dispatch: true,
    writeback: true,
    persistent: true,
    sessionKey: 'wechat',
    preset: 'genzai-wechat',
    workspaceDirName: 'wechat-agents',
    workspaceTitle: 'GENZAI-微信',
  }),
  entry({
    id: 'bili',
    label: 'B站',
    icon: '▶',
    kind: 'bili',
    description: '在 B站 看/评/私信/日记；按生物钟和命令醒。',
    dependent: true,
    dispatch: true,
    writeback: true,
    persistent: true,
    sessionKey: 'bili',
    preset: 'genzai-bili',
    workspaceDirName: 'bili-agents',
    workspaceTitle: 'GENZAI-B站',
  }),
  entry({
    id: 'work',
    label: '工作',
    icon: '⚒',
    kind: 'work',
    description: '只做被批准的事；一条任务一个会话。',
    dependent: true,
    dispatch: true,
    writeback: true,
    persistent: false,
    sessionKey: 'subsystem:work',
    preset: 'genzai-work',
    workspaceDirName: 'work-agents',
    workspaceTitle: 'GENZAI-工作',
  }),
  entry({
    id: 'paint',
    label: '画画',
    icon: '画',
    kind: 'paint',
    description: '只听主循环派单；把 ComfyUI 的文生图/改图/放大变成工具。',
    dependent: true,
    dispatch: false,
    writeback: true,
    persistent: true,
    sessionKey: 'subsystem:paint',
    preset: 'genzai-paint',
    workspaceDirName: 'paint-agents',
    workspaceTitle: 'GENZAI-画画',
  }),
  // P80-S6：第七个子系统「游戏」。每个游戏一个常驻会话（subsystem:game:<gameId>），
  // 同一时间只活跃一个；能不能动手由游戏内模组/MCP 决定，不模拟键鼠（拍板 D4/D6/D7）。
  entry({
    id: 'game',
    label: '游戏',
    icon: '♘',
    kind: 'game',
    description: '和主人一起玩 MC / Mindustry：队友/参谋/观赏三档，不代打、不操控玩家本体。',
    dependent: true,
    dispatch: false,
    writeback: false,
    persistent: true,
    sessionKey: 'subsystem:game',
    preset: 'genzai-game-mc',
    presetByGame: Object.freeze({ mc: 'genzai-game-mc', mindustry: 'genzai-game-mindustry' }),
    games: Object.freeze(['mc', 'mindustry']),
    workspaceDirName: 'game-agents',
    workspaceTitle: 'GENZAI-游戏',
  }),
]);

export const SUBSYSTEM_IDS = Object.freeze(SUBSYSTEM_CATALOG.map((item) => item.id));
export const SUBSYSTEM_LABELS = Object.freeze(Object.fromEntries(
  SUBSYSTEM_CATALOG.map((item) => [item.id, item.label]),
));
export const DEPENDENT_IDS = Object.freeze(
  SUBSYSTEM_CATALOG.filter((item) => item.dependent === true).map((item) => item.id),
);
export const DISPATCHER_IDS = Object.freeze(
  SUBSYSTEM_CATALOG.filter((item) => item.dispatch === true).map((item) => item.id),
);
export const WRITEBACK_IDS = Object.freeze(
  SUBSYSTEM_CATALOG.filter((item) => item.writeback === true).map((item) => item.id),
);

/**
 * P80-S6：游戏子系统支持的 gameId（唯一名单；registry 的 `subsystem:game:<gameId>` 只认这两个）。
 * 放在 catalog 里，避免 registry/config/preset/页面各写一份。
 */
export const GAME_IDS = Object.freeze(
  [...new Set(SUBSYSTEM_CATALOG.flatMap((item) => (Array.isArray(item.games) ? item.games : [])))],
);

const BY_ID = new Map(SUBSYSTEM_CATALOG.map((item) => [item.id, item]));

/** 取一条子系统定义；未知 id 返回 null。 */
export function subsystemDef(id) {
  return BY_ID.get(String(id ?? '').trim()) ?? null;
}

/** 是否是已知子系统 id。 */
export function isSubsystemId(id) {
  return BY_ID.has(String(id ?? '').trim());
}

/** P80-S6：是否是已知 gameId（mc / mindustry）。 */
export function isGameId(id) {
  return GAME_IDS.includes(String(id ?? '').trim());
}
