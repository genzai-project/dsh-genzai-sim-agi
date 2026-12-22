/**
 * @file src/role-runtime/catalog.js
 * @role 角色运行层总目录：七子系统 + 能力页 + 手机端「她的房间」内围特例（纯元数据）
 * @exports ROLE_KINDS, ROLE_SUBSYSTEMS, ROLE_CAPABILITY_PAGES, ROLE_PHONE_SURFACE,
 *          ROLE_SURFACES, ROLE_SURFACE_IDS, roleSurface, isRoleSurfaceId,
 *          roleSubsystem, isRoleSubsystemId
 * @depends ../subsystems/catalog.js（七子系统唯一名单）、../capabilities/catalog.js（能力页唯一名单）
 * @note P74-R2 单一真源骨架：这里只登记“谁是谁、页面/预设/profile/状态落点在哪”；
 *       不读配置、不读文件、不起定时器、不改变任何运行时行为。
 *       七子系统 id 与顺序只来自 `src/subsystems/catalog.js`，能力页 id 只来自
 *       `src/capabilities/catalog.js`，本文件不复制名单。
 *       手机端是第二窗口/内围特例，不是第八个子系统，不进入 `src/subsystems/catalog.js`。
 * @ai 加新子系统/能力页时：先改对应唯一 catalog，再在本文件补运行层元数据；
 *     `scripts/test-role-architecture.mjs` 会核对 id 一致、页面/预设/源码路径真实存在。
 */

import { SUBSYSTEM_CATALOG } from '../subsystems/catalog.js';
import { CAPABILITY_CATALOG } from '../capabilities/catalog.js';

const entry = (value) => Object.freeze(value);
const UI = 'plugins/dsh-genzai-sim-agi/src-ui/';
const LIB = 'plugins/dsh-genzai-sim-agi/lib/';

/** 角色运行层面向用户的“面”种类；只有 subsystem 计入七子系统。 */
export const ROLE_KINDS = Object.freeze(['subsystem', 'capability', 'special-inner']);

/**
 * 每个子系统在角色运行层的落点（只写元数据；运行逻辑仍留在原模块）。
 * - preset/presets：DSH agent preset（工作按风险等级有多个）
 * - profiles：现有 `src/tool-scope.js` 的 profile；工作一子系统对三档
 * - promptPlatform：现有 prompt-modules 的平台键（与子系统 id 相同）
 * - sessionFamily：P74 目标里的会话延续形态（单会话持续 / 每会话 / 每任务）
 * - memoryRole：在 P74 三层记忆里的默认位置（更细规则见 memory-policy.js）
 */
const SUBSYSTEM_RUNTIME = Object.freeze({
  main: entry({
    profiles: ['main'],
    presets: ['genzai-main'],
    page: `${UI}07-overview.js`,
    statusSource: `${LIB}subsystems/supervisor/views.js`,
    controlSource: `${LIB}subsystems/supervisor/main-control.js`,
    sessionFamily: 'resident-single-session',
    chatFace: false,
    memoryRole: 'inner-owner',
  }),
  qq: entry({
    profiles: ['qq'],
    presets: ['qq-chat-v2'],
    page: `${UI}09-qq.js`,
    statusSource: `${LIB}routes/overview.js`,
    controlSource: 'src/bridge/wake.js',
    sessionFamily: 'single-session-per-chat',
    chatFace: true,
    memoryRole: 'external-chat',
  }),
  wechat: entry({
    profiles: ['wechat'],
    presets: ['genzai-wechat'],
    page: `${UI}09b-wechat.js`,
    statusSource: `${LIB}routes/wechat.js`,
    controlSource: 'src/bridge/wechat/runtime.js',
    sessionFamily: 'single-session-per-chat',
    chatFace: true,
    memoryRole: 'external-chat',
  }),
  bili: entry({
    profiles: ['bili'],
    presets: ['genzai-bili'],
    page: `${UI}10-bili.js`,
    statusSource: `${LIB}scheduler.js`,
    controlSource: `${LIB}scheduler.js`,
    sessionFamily: 'single-session-per-account',
    chatFace: false,
    memoryRole: 'outer-subsystem',
  }),
  work: entry({
    profiles: ['work', 'work-safe', 'work-danger'],
    presets: ['genzai-work', 'genzai-work-safe', 'genzai-work-danger'],
    page: `${UI}16d-work.js`,
    statusSource: `${LIB}subsystems/supervisor/work.js`,
    controlSource: `${LIB}subsystems/supervisor/work.js`,
    sessionFamily: 'one-session-per-task',
    chatFace: false,
    memoryRole: 'outer-subsystem',
  }),
  paint: entry({
    profiles: ['paint'],
    presets: ['genzai-paint'],
    page: `${UI}16g-paint.js`,
    statusSource: `${LIB}subsystems/supervisor/paint.js`,
    controlSource: `${LIB}subsystems/supervisor/paint.js`,
    sessionFamily: 'single-session-per-character',
    chatFace: false,
    memoryRole: 'outer-subsystem',
  }),
  // P80-S6：第七个子系统「游戏」。每个游戏一个常驻会话（同一时间只活跃一个），
  // 两个 preset 按 gameId 选（mc / mindustry）；页面由 P80-S9 落在 16n-game.js。
  game: entry({
    profiles: ['game'],
    presets: ['genzai-game-mc', 'genzai-game-mindustry'],
    page: `${UI}16n-game.js`,
    statusSource: `${LIB}routes/game.js`,
    controlSource: `${LIB}subsystems/game-runtime.js`,
    sessionFamily: 'single-session-per-game',
    chatFace: false,
    memoryRole: 'outer-subsystem',
  }),
});

/** 七子系统运行层元数据（id/标签/说明等静态字段直接来自 subsystems/catalog.js）。 */
export const ROLE_SUBSYSTEMS = Object.freeze(SUBSYSTEM_CATALOG.map((item) => {
  const meta = SUBSYSTEM_RUNTIME[item.id];
  if (!meta) throw new Error(`role-runtime/catalog: 子系统 ${item.id} 缺少运行层元数据`);
  return entry({
    id: item.id,
    label: item.label,
    icon: item.icon,
    description: item.description,
    kind: 'subsystem',
    isSubsystem: true,
    preset: item.preset,
    presets: meta.presets,
    profiles: meta.profiles,
    promptPlatform: item.id,
    sessionFamily: meta.sessionFamily,
    chatFace: meta.chatFace,
    memoryRole: meta.memoryRole,
    page: meta.page,
    statusSource: meta.statusSource,
    controlSource: meta.controlSource,
    /** P74：七子系统都受角色生命总闸约束（睡眠时不得新起回合/对外发送/新动作）。 */
    lifeGated: true,
    /** 只有主循环持有生命总闸与主循环专属节律。 */
    mainOwned: item.id === 'main',
    dependent: item.dependent,
    dispatch: item.dispatch,
    writeback: item.writeback,
    persistent: item.persistent,
  });
}));

const CAPABILITY_PAGE_SOURCES = Object.freeze({
  text: entry({
    statusSource: `${LIB}routes/local-text.js`,
    controlSource: `${LIB}local-text-service.js`,
  }),
  video: entry({
    statusSource: `${LIB}routes/video.js`,
    controlSource: `${LIB}video-service.js`,
  }),
  music: entry({
    statusSource: `${LIB}routes/music.js`,
    controlSource: `${LIB}music-service.js`,
  }),
});

/**
 * 能力页（文字/视频/音乐）：不是子系统、没有自己的生命/会话。
 * 主人控制面不受生命总闸拦；模型经工具调用这些能力时仍走工具守卫与生命层。
 */
export const ROLE_CAPABILITY_PAGES = Object.freeze(CAPABILITY_CATALOG.map((item) => {
  const sources = CAPABILITY_PAGE_SOURCES[item.id];
  if (!sources) throw new Error(`role-runtime/catalog: 能力页 ${item.id} 缺少状态/控制落点`);
  return entry({
    id: item.id,
    label: item.label,
    icon: item.icon,
    description: item.page?.desc ?? '',
    group: item.group,
    kind: 'capability',
    isSubsystem: false,
    isCapability: true,
    preset: '',
    presets: [],
    profiles: [],
    promptPlatform: null,
    sessionFamily: 'none',
    chatFace: false,
    memoryRole: 'outer-subsystem',
    page: `${UI}16z-capabilities.js`,
    capabilityPageId: item.page?.id ?? item.id,
    statusSource: sources.statusSource,
    controlSource: sources.controlSource,
    lifeGated: false,
    mainOwned: false,
    ownerControlOnly: true,
  });
}));

/**
 * 手机端「她的房间」：第二窗口、内围特例。没有独立子系统/独立主会话/独立提示词面；
 * 手机私聊与手机群聊记录进入内围（与主循环共享），但不是一个第八子系统。
 */
export const ROLE_PHONE_SURFACE = entry({
  id: 'mobile-room',
  label: '手机端 · ta 的房间',
  icon: '▣',
  description: '第二窗口（内围特例）：手机私聊/手机群聊进入 ta 的内围，不是第八个子系统。',
  kind: 'special-inner',
  isSubsystem: false,
  isCapability: false,
  preset: '',
  presets: [],
  profiles: [],
  promptPlatform: null,
  sessionFamily: 'shares-main-session',
  chatFace: false,
  memoryRole: 'inner-room',
  page: 'plugins/dsh-genzai-sim-agi/mobile/index.html',
  desktopPage: `${UI}16l-mobile.js`,
  statusSource: `${LIB}mobile-gateway.js`,
  controlSource: `${LIB}mobile-service.js`,
  lifeGated: true,
  mainOwned: false,
});

/** 全部运行层“面”：七子系统 + 能力页 + 手机端内围特例。 */
export const ROLE_SURFACES = Object.freeze([
  ...ROLE_SUBSYSTEMS,
  ...ROLE_CAPABILITY_PAGES,
  ROLE_PHONE_SURFACE,
]);

export const ROLE_SURFACE_IDS = Object.freeze(ROLE_SURFACES.map((item) => item.id));

const SURFACE_BY_ID = new Map(ROLE_SURFACES.map((item) => [item.id, item]));
const SUBSYSTEM_BY_ID = new Map(ROLE_SUBSYSTEMS.map((item) => [item.id, item]));

/** 取一个运行层面定义；未知 id 返回 null（不抛错、不默认回落）。 */
export function roleSurface(id) {
  return SURFACE_BY_ID.get(String(id ?? '').trim()) ?? null;
}

export function isRoleSurfaceId(id) {
  return SURFACE_BY_ID.has(String(id ?? '').trim());
}

/** 只按七子系统查；能力页/手机端返回 null。 */
export function roleSubsystem(id) {
  return SUBSYSTEM_BY_ID.get(String(id ?? '').trim()) ?? null;
}

export function isRoleSubsystemId(id) {
  return SUBSYSTEM_BY_ID.has(String(id ?? '').trim());
}
