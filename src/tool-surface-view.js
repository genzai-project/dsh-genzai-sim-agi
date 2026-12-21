/**
 * @file src/tool-surface-view.js
 * @role P77-S6：工具页只读视图的**唯一构建器**（GET /api/tools 与页面消费同一份数据）。
 * @exports buildToolSurfaceView, buildToolsView, buildToolSwitches, TOOL_PROFILE_LABELS, TOOL_SYSTEM_DEFS
 * @depends ./tool-surface-runtime.js（唯一求值函数）、./tool-surface-rules.js（开关映射）、./tool-host-catalog.js
 * @note 纯函数（配置由路由从已保存配置读出后传入）。旧版这里手抄 MAIN_RAW=[…QQ/WX/BILI/…] 与 PAINT_RAW=2 个
 *       （漏 paint_video/paint_music）、不跑能力层/开关/宿主工具 —— P77-S6 全部退役：列表来自
 *       tool-registry.generated.js（由真实注册源码生成），可见性来自 evaluateFinalTools。
 *       本视图回答的是：按**当前已保存配置**预演，每个系统/场景模型最终会拿到哪些工具定义、其余为什么隐藏；
 *       MCP schema 只有**完全重启 DSH** 后才真正更新（页面此处只做预演，不冒充已生效）。
 */
import {
  ALL_EVAL_PROFILES, PAGE_SYSTEM_IDS, TOOL_PROFILE_LABELS, TOOL_GROUP_LABELS, HIDDEN_REASON_LABELS,
  evaluateFinalTools, normalizeToolConfig, switchImpact, reasonLabel, TOOL_CONFIG_FLAGS,
} from './tool-surface-runtime.js';
import { ALL_TOOL_FLAGS, CALL_TIME_TOOL_FLAGS, MAPPED_TOOL_FLAGS, TOOL_PROFILE_VALUES, TOOL_DEFAULTS } from './tool-surface-rules.js';
import { TOOL_REGISTRY_COUNTS } from './tool-registry.generated.js';
import { HOST_TOOL_CATALOG, HOST_GROUP_LABELS, PRESET_PROFILE } from './tool-host-catalog.js';
import { MCP_PREFIX, PAINT_TOOL_PREFIX, TOOL_GENERATION } from './tool-scope.js';

export { TOOL_PROFILE_LABELS };

/** 页面“系统 → 场景”唯一登记表（真源：tool-scope / tool-catalog / agent-presets；不在 UI 写死）。 */
export const TOOL_SYSTEM_DEFS = Object.freeze([
  Object.freeze({
    id: 'main', label: '主循环', profile: 'main', scenes: Object.freeze([
      Object.freeze({ id: 'main', profile: 'main', label: '常规回合', hint: 'genzai-main 常规主循环会话；CUA 取决于电脑权限租约。' }),
      Object.freeze({ id: 'main-self-work', profile: 'main', label: '自选任务回合', hint: '执行期收窄：只放行 5 个工具（schema 仍由注册期决定）。', turn: Object.freeze({ kind: 'selfWork' }) }),
      Object.freeze({ id: 'main-intent', profile: 'main', label: '自主意图回合', hint: '执行期收窄：只放行 home_subsystem / home_inner_state（schema 不变）。', turn: Object.freeze({ kind: 'intent' }) }),
      Object.freeze({ id: 'main-sleeping', profile: 'main', label: '睡眠中', hint: '生命睡眠：冻结除 home_subsystem 与只读 home_* 外的工具（schema 不变）。', life: Object.freeze({ sleeping: true }) }),
    ]),
  }),
  Object.freeze({
    id: 'qq', label: 'QQ', profile: 'qq', scenes: Object.freeze([
      Object.freeze({ id: 'qq', profile: 'qq', label: 'QQ（群聊 / 私聊同一 profile）', hint: 'qq-chat-v2 预设；受 socialV2.toolProfile、socialV2.tools.* 与能力开关影响。' }),
    ]),
  }),
  Object.freeze({
    id: 'wechat', label: '微信', profile: 'wechat', scenes: Object.freeze([
      Object.freeze({ id: 'wechat', profile: 'wechat', label: '微信（私聊 / 群同一 profile）', hint: 'genzai-wechat 预设；语音转写/发语音/朋友圈按 wechat.* 开关下发。' }),
    ]),
  }),
  Object.freeze({
    id: 'bili', label: 'B站', profile: 'bili', scenes: Object.freeze([
      Object.freeze({ id: 'bili', profile: 'bili', label: 'B站', hint: 'genzai-bili 预设；bili_cli / video_cli / 网关探活只给这一面。' }),
    ]),
  }),
  Object.freeze({
    id: 'work', label: '工作', profile: 'work', scenes: Object.freeze([
      Object.freeze({ id: 'work-3', profile: 'work', label: '工作 3 级 · 工作区内', hint: 'genzai-work：本地文件/shell + Office/文档 + home_*。' }),
      Object.freeze({ id: 'work-2', profile: 'work-safe', label: '工作 2 级 · 工作区外安全', hint: 'genzai-work-safe：不挂本地文件/shell/Office，保留 home_work_fs。' }),
      Object.freeze({ id: 'work-1', profile: 'work-danger', label: '工作 1 级 · 工作区外危险', hint: 'genzai-work-danger：本地文件/shell + Office/文档 + home_*。' }),
    ]),
  }),
  Object.freeze({
    id: 'paint', label: '画画', profile: 'paint', scenes: Object.freeze([
      Object.freeze({ id: 'paint', profile: 'paint', label: '画画', hint: 'genzai-paint 预设；四支画笔工具（状态/图片/视频/音乐）全在。' }),
    ]),
  }),
]);

const TIMING = Object.freeze({
  restart: Object.freeze({ key: 'restart', short: '保存 + 重启 DSH', label: '需保存并完全重启 DSH 才更新模型看到的工具定义' }),
  'guard-restart': Object.freeze({ key: 'guard-restart', short: '守卫即时 · schema 需重启', label: '保存后执行期守卫即时生效；模型看到的工具定义仍需完全重启 DSH 才更新' }),
  call: Object.freeze({ key: 'call', short: '仅调用期 403', label: '仅调用期生效：保存并生效后由桥接在调用时拒绝（403）；不隐藏工具定义、不省 schema' }),
});

const FLAG_LABELS = Object.freeze({
  sendGroup: '发群消息', sendPrivate: '发私聊', reply: '引用回复', sendBurst: '分条发送', sendMessage: '统一发送',
  sendPoke: '拍一拍', markRead: '标记已读', closeConversation: '对话收尾（旧工具兼容）', setWakeConfig: '设置唤醒（旧工具兼容）',
  waitMessages: '等待消息', feedback: '反馈', getPrompt: '读取提示词', getSnapshot: '上下文快照', getUnread: '读未读',
  getRecent: '读最近', socialState: '社交状态', getMessageDetail: '消息详情', getActiveMembers: '活跃成员', getMyRecent: '看我最近',
  getImages: '看图', getForwardMsg: '看合并转发', listStickers: '表情列表', getStickerImage: '表情图片', sendSticker: '发表情',
  collectSticker: '收藏表情', stickerNote: '表情笔记', setStickerRemark: '改表情备注', getSelfImage: '看自己形象',
  sendVoice: '发语音（QQ）', memory: '轻量记忆', characterCard: '角色卡', innerState: '内心活动', skills: '技巧库',
  deepMemory: '深度记忆', subsystems: '子系统操作（home_subsystem）', commands: '命令表（home_command）',
  localText: '本地文字模型', capability: '统一能力入口（home_capability）', sendFile: '交付文件（QQ）',
});

const FLAG_GROUPS = Object.freeze([
  { title: 'QQ · 发送与收尾', flags: ['sendGroup', 'sendPrivate', 'reply', 'sendBurst', 'sendMessage', 'sendPoke', 'markRead', 'closeConversation', 'setWakeConfig', 'waitMessages', 'feedback'] },
  { title: 'QQ · 读消息', flags: ['getPrompt', 'getSnapshot', 'getUnread', 'getRecent', 'socialState', 'getMessageDetail', 'getActiveMembers', 'getMyRecent'] },
  { title: 'QQ · 表情与语音', flags: ['getImages', 'getForwardMsg', 'listStickers', 'getStickerImage', 'sendSticker', 'collectSticker', 'stickerNote', 'setStickerRemark', 'getSelfImage', 'sendVoice'] },
  { title: 'QQ · 记忆', flags: ['memory'] },
  { title: 'QQ · 交付文件', flags: ['sendFile'] },
  { title: '角色之家（各系统共用）', flags: ['characterCard', 'innerState', 'skills', 'deepMemory', 'subsystems', 'commands', 'localText'] },
  { title: '统一能力入口（仅主循环）', flags: ['capability'] },
]);

const CAPABILITY_SWITCHES = Object.freeze([
  Object.freeze({ path: 'socialV2.voice.enabled', label: 'QQ 语音总开关（还需「发语音（QQ）」flag）', group: 'QQ · 能力开关' }),
  Object.freeze({ path: 'socialV2.sticker.enabled', label: 'QQ 表情总开关（看图/合并转发不受影响）', group: 'QQ · 能力开关' }),
  Object.freeze({ path: 'wechat.voice.asr.enabled', label: '微信语音转写', group: '微信 · 能力开关' }),
  Object.freeze({ path: 'wechat.voice.tts.enabled', label: '微信发语音', group: '微信 · 能力开关' }),
  Object.freeze({ path: 'wechat.moments.read', label: '微信朋友圈读取（关则赞/评/发都不可见）', group: '微信 · 朋友圈开关' }),
  Object.freeze({ path: 'wechat.moments.manualLike', label: '微信手动赞（还需朋友圈读取）', group: '微信 · 朋友圈开关' }),
  Object.freeze({ path: 'wechat.moments.manualComment', label: '微信手动评论（还需朋友圈读取）', group: '微信 · 朋友圈开关' }),
  Object.freeze({ path: 'wechat.moments.manualPublish', label: '微信手动发朋友圈（还需读取与发布总闸）', group: '微信 · 朋友圈开关' }),
  Object.freeze({ path: 'wechat.moments.publish.enabled', label: '微信朋友圈发布总闸', group: '微信 · 朋友圈开关' }),
]);

const ROLE_LABELS = Object.freeze({ main: '主循环', work: '工作（含 2 级 / 1 级）', qq: 'QQ', bili: 'B站' });

function getByPath(obj, path) {
  return String(path).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/** “全开基线”：测一个开关的固有影响时，别被别的开关遮住。 */
function impactBaseline() {
  return normalizeToolConfig({
    socialV2: {
      toolProfile: 'full',
      tools: Object.fromEntries(ALL_TOOL_FLAGS.map((flag) => [flag, true])),
      voice: { enabled: true },
      sticker: { enabled: true },
      localText: { roles: { main: true, work: true, qq: true, bili: true } },
    },
    wechat: {
      voice: { asr: { enabled: true }, tts: { enabled: true } },
      moments: { read: true, manualLike: true, manualComment: true, manualPublish: true, publish: { enabled: true } },
    },
  });
}

function diffAcrossProfiles(configA, configB) {
  const tools = new Set();
  const profiles = new Set();
  for (const profile of ALL_EVAL_PROFILES) {
    const a = evaluateFinalTools({ profile, config: configA });
    const b = evaluateFinalTools({ profile, config: configB });
    const va = new Map(a.tools.filter((t) => t.visible).map((t) => [t.key, t]));
    const vb = new Map(b.tools.filter((t) => t.visible).map((t) => [t.key, t]));
    for (const [k, t] of va) if (!vb.has(k)) { tools.add(t.shortName); profiles.add(profile); }
    for (const [k, t] of vb) if (!va.has(k)) { tools.add(t.shortName); profiles.add(profile); }
  }
  return { affectsTools: [...tools].sort(), affectsProfiles: [...profiles] };
}

function profileSelectImpact() {
  const base = impactBaseline();
  const out = {};
  for (const tp of ['balanced', 'compact']) {
    const cfgOff = cloneJson(base);
    cfgOff.socialV2.toolProfile = tp;
    out[tp] = diffAcrossProfiles(base, cfgOff);
  }
  return out;
}

/**
 * 开关区数据：只列真正影响工具面的开关（+ 三个只在调用期 403 的真实开关）。
 * 影响面是动态算出来的（flip → 比较 9 个 profile 的可见集合）；算出来 0 影响且非调用期的开关直接不进列表。
 */
export function buildToolSwitches(config = {}) {
  const cfg = normalizeToolConfig(config);
  const base = impactBaseline();
  const groups = [];
  const dropped = [];
  let effectiveCount = 0;
  const push = (title, items) => { if (items.length) groups.push({ title, items }); };
  for (const g of FLAG_GROUPS) {
    const items = [];
    for (const flag of g.flags) {
      const path = `socialV2.tools.${flag}`;
      const timing = CALL_TIME_TOOL_FLAGS.includes(flag) ? 'call' : 'restart';
      const impact = timing === 'call' ? { affectsTools: [], affectsProfiles: [] } : switchImpact(path, base);
      if (timing !== 'call' && impact.affectsTools.length === 0) { dropped.push({ path, reason: 'no-impact' }); continue; }
      effectiveCount += 1;
      items.push({
        path, flag, kind: 'boolean', label: FLAG_LABELS[flag] ?? flag, group: g.title,
        value: cfg.socialV2.tools[flag] !== false, on: cfg.socialV2.tools[flag] !== false,
        timing, timingShort: TIMING[timing].short, timingLabel: TIMING[timing].label,
        affectsCount: impact.affectsTools.length, affectsTools: impact.affectsTools.slice(0, 8), affectsProfiles: impact.affectsProfiles,
        note: timing === 'call' ? '调用期由桥接判定（403）；不隐藏工具定义' : '',
        readOnly: false,
      });
    }
    push(g.title, items);
  }
  // 工具档位（仅 QQ；注册期）
  {
    const current = cfg.socialV2.toolProfile;
    const sel = profileSelectImpact();
    const union = [...new Set([...sel.balanced.affectsTools, ...sel.compact.affectsTools])].sort();
    effectiveCount += 1;
    push('工具档位（只影响 QQ · 注册期）', [{
      path: 'socialV2.toolProfile', kind: 'select', label: 'QQ 工具面档位', group: '工具档位（只影响 QQ · 注册期）',
      value: current, options: [
        { value: 'full', label: 'full · 全量（不按档位隐藏）' },
        { value: 'balanced', label: `balanced · 平衡（隐藏 ${sel.balanced.affectsTools.length} 个 QQ 读取工具）` },
        { value: 'compact', label: `compact · 最省（隐藏 ${sel.compact.affectsTools.length} 个 QQ 列表/读取工具）` },
      ],
      timing: 'restart', timingShort: TIMING.restart.short, timingLabel: TIMING.restart.label,
      affectsCount: union.length, affectsTools: union.slice(0, 12), affectsProfiles: [...new Set([...sel.balanced.affectsProfiles, ...sel.compact.affectsProfiles])],
      note: '只影响 QQ 的 5 / 9 个读取与列表工具；默认 balanced（getSnapshot=false 时回落 full）', readOnly: false,
    }]);
  }
  // 本地文字模型逐角色开关（注册期）
  {
    const items = [];
    for (const role of ['main', 'work', 'qq', 'bili']) {
      const path = `socialV2.localText.roles.${role}`;
      const impact = switchImpact(path, base);
      if (impact.affectsTools.length === 0) { dropped.push({ path, reason: 'no-impact' }); continue; }
      effectiveCount += 1;
      items.push({
        path, kind: 'boolean', label: `${ROLE_LABELS[role]} · 本地文字模型`, group: '本地文字模型逐角色开关（仅注册期）',
        value: cfg.socialV2.localText.roles[role] !== false, on: cfg.socialV2.localText.roles[role] !== false,
        timing: 'restart', timingShort: TIMING.restart.short, timingLabel: TIMING.restart.label,
        affectsCount: impact.affectsTools.length, affectsTools: impact.affectsTools.slice(0, 8), affectsProfiles: impact.affectsProfiles,
        note: role === 'work' ? 'work-safe / work-danger 也归到 work 角色' : '', readOnly: false,
      });
    }
    push('本地文字模型逐角色开关（仅注册期）', items);
  }
  // 能力开关（守卫即时 + 注册期 schema）
  {
    const byGroup = new Map();
    for (const sw of CAPABILITY_SWITCHES) {
      const impact = switchImpact(sw.path, base);
      if (impact.affectsTools.length === 0) { dropped.push({ path: sw.path, reason: 'no-impact' }); continue; }
      effectiveCount += 1;
      const on = getByPath(cfg, sw.path) !== false;
      const item = {
        path: sw.path, kind: 'boolean', label: sw.label, group: sw.group,
        value: on, on,
        timing: 'guard-restart', timingShort: TIMING['guard-restart'].short, timingLabel: TIMING['guard-restart'].label,
        affectsCount: impact.affectsTools.length, affectsTools: impact.affectsTools.slice(0, 8), affectsProfiles: impact.affectsProfiles,
        note: '', readOnly: false,
      };
      if (!byGroup.has(sw.group)) byGroup.set(sw.group, []);
      byGroup.get(sw.group).push(item);
    }
    for (const [title, items] of byGroup) push(title, items);
  }
  return {
    groups,
    dropped,
    effectiveCount,
    totalDeclaredFlags: ALL_TOOL_FLAGS.length,
    mappedFlags: MAPPED_TOOL_FLAGS.length,
    callTimeFlags: [...CALL_TIME_TOOL_FLAGS],
    readOnly: [{
      label: '宿主内置工具目录',
      value: '只读 · 按当前预设与已知宿主目录推算',
      note: '由 DSH 预设/安装的全局包决定（Office / CUA 等）；本页不改，也不冒充读取了运行中会话的真实 schema',
      readOnly: true,
    }],
  };
}

/**
 * 构建 /api/tools 的完整视图（纯函数）。config 为当前**已保存**的配置（路由读 readQqConfig().config）。
 */
export function buildToolSurfaceView({ config = {}, leaseValid = false, now = Date.now() } = {}) {
  const cfg = normalizeToolConfig(config);
  const scenes = [];
  const systems = [];
  for (const sysDef of TOOL_SYSTEM_DEFS) {
    const sysScenes = [];
    for (const sd of sysDef.scenes) {
      const result = evaluateFinalTools({
        profile: sd.profile,
        config: cfg,
        lease: { valid: leaseValid },
        life: sd.life,
        turn: sd.turn,
        sceneLabel: sd.label,
      });
      const scene = {
        id: sd.id,
        systemId: sysDef.id,
        systemLabel: sysDef.label,
        label: sd.label,
        hint: sd.hint || '',
        profile: sd.profile,
        preset: PRESET_PROFILE[sd.profile] || '',
        profileLabel: result.profileLabel,
        toolProfile: result.toolProfile,
        condition: result.condition,
        summary: result.summary,
        tools: result.tools,
      };
      scenes.push(scene);
      sysScenes.push(scene);
    }
    systems.push({
      id: sysDef.id,
      label: sysDef.label,
      profile: sysDef.profile,
      sceneIds: sysScenes.map((s) => s.id),
      visibleCount: sysScenes[0].summary.visibleCount,
      totalCount: sysScenes[0].summary.totalCount,
      scenes: sysScenes,
    });
  }
  // 兼容/只读总表：9 个真实 profile 的常规条件（dev 是规则 profile，不冒充页面系统）。
  const profiles = ALL_EVAL_PROFILES.map((profile) => {
    const result = evaluateFinalTools({ profile, config: cfg, lease: { valid: leaseValid } });
    const visible = result.tools.filter((t) => t.visible);
    return {
      id: profile,
      label: TOOL_PROFILE_LABELS[profile] ?? profile,
      selectable: PAGE_SYSTEM_IDS.includes(profile),
      preset: PRESET_PROFILE[profile] || '',
      count: result.summary.visibleCount,
      visibleCount: result.summary.visibleCount,
      hiddenCount: result.summary.hiddenCount,
      totalCount: result.summary.totalCount,
      summary: result.summary,
      // 旧字段（名/全名/服务）保留形状，但数据来自同源求值；新页面只读 systems/scenes。
      tools: visible.map((t) => ({ name: t.shortName, full: t.fullName, server: t.server, source: t.source, purpose: t.purpose, group: t.group })),
    };
  });
  const firstScene = systems[0]?.scenes[0];
  const hostEntries = firstScene ? firstScene.tools.filter((t) => t.source === 'host') : [];
  const mcpCount = TOOL_REGISTRY_COUNTS.genzai + TOOL_REGISTRY_COUNTS.paint;
  return {
    ok: true,
    schemaVersion: 2,
    toolGeneration: TOOL_GENERATION,
    generatedAt: new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now()).toISOString(),
    configSource: 'saved',
    configProfile: cfg.socialV2.toolProfile,
    leaseValid: leaseValid === true,
    toolProfile: cfg.socialV2.toolProfile,
    caveat: '按当前已保存配置预演；模型真正收到的 MCP 工具定义要等完全重启 DSH 后才更新。执行期守卫在保存后下一次调用即按已保存配置判定。',
    effectiveAt: [
      { key: 'registration', label: 'MCP schema（模型看到的工具定义）', when: 'MCP 进程启动时注册；改开关后需完全重启 DSH 才更新' },
      { key: 'guard', label: '执行期守卫', when: '保存配置后下一次工具调用即生效；schema 可能仍是旧版本直到重启' },
      { key: 'call', label: 'QQ 发送调用期校验', when: '桥接按已保存配置在调用时返回 403；不隐藏 schema' },
    ],
    prefixes: { genzai: MCP_PREFIX, paint: PAINT_TOOL_PREFIX },
    prefix: MCP_PREFIX,
    paintPrefix: PAINT_TOOL_PREFIX,
    counts: {
      genzaiMcp: TOOL_REGISTRY_COUNTS.genzai,
      paintMcp: TOOL_REGISTRY_COUNTS.paint,
      mcpRegistered: mcpCount,
      hostCatalog: HOST_TOOL_CATALOG.length,
      hostEntriesInScene: hostEntries.length,
    },
    servers: [
      { id: 'genzai', label: 'genzai（主服务 MCP）', prefix: MCP_PREFIX, count: TOOL_REGISTRY_COUNTS.genzai },
      { id: 'paint', label: 'paint（画画 MCP）', prefix: PAINT_TOOL_PREFIX, count: TOOL_REGISTRY_COUNTS.paint },
      { id: 'host', label: 'host（宿主内置，按预设推算）', prefix: '', count: HOST_TOOL_CATALOG.length },
    ],
    total: mcpCount,
    systems,
    scenes,
    profiles,
    switches: buildToolSwitches(cfg),
    reasonLabels: HIDDEN_REASON_LABELS,
    groupLabels: TOOL_GROUP_LABELS,
    hostGroupLabels: HOST_GROUP_LABELS,
    toolProfileValues: TOOL_PROFILE_VALUES,
    defaults: { toolProfile: TOOL_DEFAULTS.toolProfile },
  };
}

/** 旧名字兼容：buildToolsView(config, opts) 与 buildToolSurfaceView 同一份输出（旧手抄名单/计数已退役）。 */
export function buildToolsView(config = {}, opts = {}) {
  return buildToolSurfaceView({ ...opts, config });
}
