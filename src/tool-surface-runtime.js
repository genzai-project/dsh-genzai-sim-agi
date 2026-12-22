/**
 * @file src/tool-surface-runtime.js
 * @role P77-S6：工具面**唯一求值函数** —— 综合真实注册表、静态 profile 名单、能力层、注册期开关、宿主工具目录、
 *       以及动态条件（CUA 租约 / 生命睡眠 / 回合收窄），输出“模型最终会拿到/不会拿到哪些工具定义 + 隐藏原因”。
 * @exports HIDDEN_REASON_LABELS, PAGE_SYSTEM_IDS, ALL_EVAL_PROFILES, TOOL_PROFILE_LABELS, TOOL_GROUP_LABELS,
 *          normalizeToolConfig, runtimeAllowed, finalizeDenyList, capabilityOffReasons, registrationReasons,
 *          mcpRegistrationDecision, evaluateFinalTools, sleepingAllowsTool, turnAllowsTool
 * @depends ./tool-scope.js（静态白名单/隐藏）、./role-runtime/tool-visibility.js（能力层）、
 *          ./tool-surface-rules.js（TOOL_CONFIG_FLAGS / PROFILE_HIDDEN / 默认值）、
 *          ./tool-registry.generated.js（从真实注册源码生成的 87+4 名单）、./tool-host-catalog.js（宿主内置目录）
 * @note 纯函数，不读盘/不读环境。注册期（mcp-snowluma-safe.js 包装器）调 mcpRegistrationDecision；
 *       守卫（genzai/qq/wechat-tool-restrict.mjs）调 runtimeAllowed / finalizeDenyList；页面/API 调
 *       evaluateFinalTools（经 src/tool-surface-view.js）。三者共用同一份规则与映射，不再各抄一份。
 * @ai 新增工具：先改 src/tool-scope.js 名单 → 跑 scripts/gen-tool-registry.mjs → 需要开关映射时改
 *     src/tool-surface-rules.js → 跑 scripts/test-p77-s6-tools-surface.mjs。
 */
import {
  MCP_PREFIX, MCP_SERVER_NAME, PAINT_SERVER_NAME, TOOL_GENERATION,
  allowedToolFor, qqAllowedToolFor, wechatAllowedToolFor, hiddenToolsFor,
  CUA_TOOL_NAMES, SELF_WORK_ALLOWED_TOOLS, INTENT_ALLOWED_TOOLS,
} from './tool-scope.js';
import {
  capabilityAllows, capabilityDeniedTools, RETIRED_CONTEXT_TOOLS, QQ_LEGACY_CLOSURE_TOOLS,
  QQ_STICKER_FLAG_BY_TOOL, WECHAT_CAPABILITY_TOOLS,
} from './role-runtime/tool-visibility.js';
import {
  TOOL_PROFILE_VALUES, ALL_TOOL_FLAGS, DEFAULT_TOOL_FLAGS, TOOL_DEFAULTS, TOOL_CONFIG_FLAGS,
  resolveToolProfile, profileHiddenFor, requiredFlagsForTool, CALL_TIME_TOOL_FLAGS,
} from './tool-surface-rules.js';
import { GENZAI_MCP_TOOL_META, PAINT_MCP_TOOL_META, TOOL_REGISTRY_COUNTS } from './tool-registry.generated.js';
import { HOST_TOOL_CATALOG, HOST_GROUP_LABELS, hostCatalogForProfile } from './tool-host-catalog.js';

/** 六个页面系统（顺序即页面顺序；唯一叫法：主循环/QQ/微信/B站/工作/画画）。 */
export const PAGE_SYSTEM_IDS = Object.freeze(['main', 'qq', 'wechat', 'bili', 'work', 'paint']);
/** 全部真实 profile（含 qq/wechat 与规则 profile dev；dev 不是页面系统）。 */
// P80-S6：加 game（游戏面）——注册期/执行期/页面三处都按同一 profile 表判定。
export const ALL_EVAL_PROFILES = Object.freeze(['main', 'qq', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'game', 'dev']);
const CHAT_PROFILES = new Set(['qq', 'wechat']);

export const TOOL_PROFILE_LABELS = Object.freeze({
  main: '主循环',
  qq: 'QQ',
  wechat: '微信',
  bili: 'B站',
  paint: '画画',
  work: '工作 3 级（工作区内）',
  'work-safe': '工作 2 级（工作区外安全）',
  'work-danger': '工作 1 级（工作区外危险）',
  dev: '开发（规则 profile，不是页面系统）',
});

export const TOOL_GROUP_LABELS = Object.freeze({
  qq: 'QQ',
  wechat: '微信',
  bili: 'B站',
  video: '视频 / 音乐',
  gateway: 'B站 · 网关探活',
  home: '角色之家',
  web: '联网',
  paint: '画画',
  genzai: '主服务',
  ...HOST_GROUP_LABELS,
});

/** 固定隐藏原因码表（中文标签）。动态后缀码（flag-off:* / capability-off:* / tool-profile-hidden:*）见 reasonLabel。 */
export const HIDDEN_REASON_LABELS = Object.freeze({
  'profile-denied': '当前子系统/场景的权限名单不给',
  'retired': '已退役（第三方上下文工具）',
  'qq-legacy-closure': 'QQ 旧收尾工具（兼容保留，实际仍可见可调）',
  'chat-profile-no-ask-todo': '聊天子系统不提供弹窗提问/待办',
  'cua-no-lease': '未持有电脑权限租约（主循环专用）',
  'life-sleeping': '生命睡眠中：执行期冻结（schema 不变）',
  'turn-self-work': '自选任务回合收窄：执行期仅放行白名单（schema 不变）',
  'turn-intent': '自主意图回合收窄：执行期仅放行白名单（schema 不变）',
  'local-text-role-off': '该角色关闭了本地文字模型',
  'host-not-provided': '当前预设未挂载这个宿主工具',
  'not-registered': '当前进程未注册这个工具',
});

export function reasonLabel(code) {
  const c = String(code ?? '');
  if (HIDDEN_REASON_LABELS[c]) return HIDDEN_REASON_LABELS[c];
  if (c.startsWith('flag-off:')) return `配置开关关闭：${c.slice('flag-off:'.length)}`;
  if (c.startsWith('capability-off:')) return `能力开关未开：${c.slice('capability-off:'.length)}`;
  if (c.startsWith('tool-profile-hidden:')) return `工具档位 ${c.slice('tool-profile-hidden:'.length)} 在注册期隐藏（省上下文）`;
  if (c.startsWith('not-registered:')) return `当前进程未注册：${c.slice('not-registered:'.length)}`;
  return c;
}

function reason(code, label) {
  return { code, label: label || reasonLabel(code) };
}
function dedupeReasons(list) {
  const seen = new Set();
  const out = [];
  for (const r of list) {
    if (!r || seen.has(r.code)) continue;
    seen.add(r.code);
    out.push({ code: r.code, label: r.label || reasonLabel(r.code) });
  }
  return out;
}
function plainObj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function stripPrefix(name) {
  const s = String(name ?? '');
  return s.startsWith(MCP_PREFIX) ? s.slice(MCP_PREFIX.length) : s;
}

/** 某个 profile 的本地文字角色键（work-safe / work-danger 归到 work，与旧 MCP 注册包装器一致）。 */
export function localTextRoleFor(profile) {
  const p = String(profile ?? 'main').trim().toLowerCase();
  return p === 'work-safe' || p === 'work-danger' ? 'work' : p;
}

/**
 * 把“已保存配置”补齐工具面相关默认值（纯，不改入参）。
 * MCP 进程以前直接读 bridge.json 原文，缺键时 sendVoice/setStickerRemark 等默认关的开关被当成开；
 * 守卫以前读错文件（readUnified 的 config.json 根本没有 socialV2/wechat），导致能力层用默认值拒绝已注册的工具。
 * P77-S6 起：注册期 / 守卫 / 页面都用这一份归一化后的配置。
 */
export function normalizeToolConfig(config = {}) {
  const c = plainObj(config);
  const sv = plainObj(c.socialV2);
  const rawTools = plainObj(sv.tools);
  const tools = { ...rawTools };
  for (const flag of ALL_TOOL_FLAGS) tools[flag] = rawTools[flag] === undefined ? DEFAULT_TOOL_FLAGS[flag] : rawTools[flag] !== false;
  const rawVoice = plainObj(sv.voice);
  const rawSticker = plainObj(sv.sticker);
  const rawLt = plainObj(sv.localText);
  const rawRoles = plainObj(rawLt.roles);
  const roles = { ...rawRoles };
  for (const role of ['main', 'work', 'qq', 'bili']) {
    roles[role] = rawRoles[role] === undefined ? TOOL_DEFAULTS.socialV2.localTextRoles[role] : rawRoles[role] !== false;
  }
  for (const [role, value] of Object.entries(rawRoles)) if (!(role in roles)) roles[role] = value !== false;
  const socialV2 = {
    ...sv,
    tools,
    voice: { ...rawVoice, enabled: rawVoice.enabled === true },
    sticker: { ...rawSticker, enabled: rawSticker.enabled !== false },
    localText: { ...rawLt, roles },
  };
  socialV2.toolProfile = resolveToolProfile({ socialV2: { ...sv, tools } });
  const wx = plainObj(c.wechat);
  const wv = plainObj(wx.voice);
  const wm = plainObj(wx.moments);
  const wp = plainObj(wm.publish);
  const wechat = {
    ...wx,
    voice: {
      ...wv,
      asr: { ...plainObj(wv.asr), enabled: plainObj(wv.asr).enabled === true },
      tts: { ...plainObj(wv.tts), enabled: plainObj(wv.tts).enabled === true },
    },
    moments: {
      ...wm,
      read: wm.read === undefined ? TOOL_DEFAULTS.wechat.momentsRead : wm.read === true,
      manualLike: wm.manualLike === undefined ? TOOL_DEFAULTS.wechat.momentsManualLike : wm.manualLike !== false,
      manualComment: wm.manualComment === undefined ? TOOL_DEFAULTS.wechat.momentsManualComment : wm.manualComment !== false,
      manualPublish: wm.manualPublish === undefined ? TOOL_DEFAULTS.wechat.momentsManualPublish : wm.manualPublish === true,
      publish: { ...wp, enabled: wp.enabled === undefined ? TOOL_DEFAULTS.wechat.momentsPublishEnabled : wp.enabled === true },
    },
  };
  return { ...c, socialV2, wechat };
}

function staticBaseAllowed(profile, fullName) {
  const p = String(profile ?? '').trim().toLowerCase();
  if (p === 'qq') return qqAllowedToolFor(fullName);
  if (p === 'wechat') return wechatAllowedToolFor(fullName);
  return allowedToolFor(p, fullName);
}

/** 静态白名单 + 能力层（不归一化；内部先归一化）。等价于旧 effectiveToolAllowed，但缺省值与注册期一致。 */
export function runtimeAllowed(profile, fullName, config = {}) {
  const p = String(profile ?? '').trim().toLowerCase();
  const name = String(fullName ?? '').trim();
  if (!p || !name) return false;
  if (!ALL_EVAL_PROFILES.includes(p)) return false;
  const cfg = normalizeToolConfig(config);
  if (!staticBaseAllowed(p, name)) return false;
  return capabilityAllows(p, name, cfg);
}

/**
 * 守卫共用：把基础隐藏名单 + profile 隐藏 + 能力层隐藏合并后，减掉最终仍被允许的（保证 deny 与 guard 不矛盾）。
 * GENZAI_TOOL_SURFACE=off 时由调用方跳过隐藏（guard 仍用 runtimeAllowed）。
 */
export function finalizeDenyList({ profile, config = {}, baseHidden = [] } = {}) {
  const p = String(profile ?? '').trim().toLowerCase();
  if (!ALL_EVAL_PROFILES.includes(p)) throw new Error(`finalizeDenyList: 未知 profile ${p}`);
  const cfg = normalizeToolConfig(config);
  const merged = [...new Set([...hiddenToolsFor(p), ...capabilityDeniedTools(p, cfg), ...(Array.isArray(baseHidden) ? baseHidden : [])])];
  return merged.filter((name) => !runtimeAllowed(p, name, cfg));
}

/**
 * 能力层“为什么不可见”的精确原因（与 tool-visibility.js 的 capabilityAllows 同源映射）。
 * 只在静态名单放行之后调用（静态不放行的一律 profile-denied）。
 */
export function capabilityOffReasons(profile, fullName, config = {}) {
  const p = String(profile ?? '').trim().toLowerCase();
  const name = String(fullName ?? '');
  const cfg = normalizeToolConfig(config);
  const out = [];
  if (RETIRED_CONTEXT_TOOLS.includes(name)) return [reason('retired')];
  if ((name === 'ask_user_question' || name === 'todo_write') && CHAT_PROFILES.has(p)) return [reason('chat-profile-no-ask-todo')];
  if (name === `${MCP_PREFIX}home_capability`) {
    if (cfg.socialV2.tools.capability === false) out.push(reason('flag-off:capability'));
    return dedupeReasons(out);
  }
  if (p === 'qq') {
    if (name === `${MCP_PREFIX}home_language_mode`) return [reason('profile-denied')];
    if (name === `${MCP_PREFIX}qq_send_voice` || name === `${MCP_PREFIX}qq_list_voices`) {
      if (cfg.socialV2.voice.enabled !== true) out.push(reason('capability-off:socialV2.voice.enabled'));
      if (cfg.socialV2.tools.sendVoice === false) out.push(reason('flag-off:sendVoice'));
      return dedupeReasons(out);
    }
    const short = stripPrefix(name);
    if (Object.prototype.hasOwnProperty.call(QQ_STICKER_FLAG_BY_TOOL, short)) {
      const flag = QQ_STICKER_FLAG_BY_TOOL[short];
      if (cfg.socialV2.tools[flag] === false) out.push(reason(`flag-off:${flag}`));
      if (cfg.socialV2.sticker.enabled === false && !['getImages', 'getForwardMsg'].includes(flag)) {
        out.push(reason('capability-off:socialV2.sticker.enabled'));
      }
      return dedupeReasons(out);
    }
    if (name === `${MCP_PREFIX}qq_send_file` && cfg.socialV2.tools.sendFile === false) out.push(reason('flag-off:sendFile'));
    return dedupeReasons(out);
  }
  if (p === 'wechat') {
    if (name === WECHAT_CAPABILITY_TOOLS.asr && cfg.wechat.voice.asr.enabled !== true) out.push(reason('capability-off:wechat.voice.asr.enabled'));
    if (name === WECHAT_CAPABILITY_TOOLS.tts && cfg.wechat.voice.tts.enabled !== true) out.push(reason('capability-off:wechat.voice.tts.enabled'));
    const m = cfg.wechat.moments;
    const needRead = [WECHAT_CAPABILITY_TOOLS.listMoments, WECHAT_CAPABILITY_TOOLS.likeMoment, WECHAT_CAPABILITY_TOOLS.commentMoment, WECHAT_CAPABILITY_TOOLS.publishMoment];
    if (needRead.includes(name) && m.read !== true) out.push(reason('capability-off:wechat.moments.read'));
    if (name === WECHAT_CAPABILITY_TOOLS.likeMoment && m.manualLike === false) out.push(reason('capability-off:wechat.moments.manualLike'));
    if (name === WECHAT_CAPABILITY_TOOLS.commentMoment && m.manualComment === false) out.push(reason('capability-off:wechat.moments.manualComment'));
    if (name === WECHAT_CAPABILITY_TOOLS.publishMoment) {
      if (m.manualPublish !== true) out.push(reason('capability-off:wechat.moments.manualPublish'));
      if (m.publish?.enabled !== true) out.push(reason('capability-off:wechat.moments.publish.enabled'));
    }
    return dedupeReasons(out);
  }
  return [];
}

/**
 * 注册期过滤原因（按真实 mcp-snowluma-safe.js 包装器顺序）：PROFILE_HIDDEN → scope/能力层 → tools.* flag → localText.roles。
 * 返回全部适用原因（页面展示用）；registered = reasons.length === 0。
 */
export function registrationReasons({ scope = '', rawName, config = {}, toolProfile } = {}) {
  const p = String(scope ?? '').trim().toLowerCase();
  const name = String(rawName ?? '').trim();
  const full = name.startsWith('mcp__') ? name : `${MCP_PREFIX}${name}`;
  const cfg = normalizeToolConfig(config);
  const tp = toolProfile ? (TOOL_PROFILE_VALUES.includes(String(toolProfile).toLowerCase()) ? String(toolProfile).toLowerCase() : 'balanced') : cfg.socialV2.toolProfile;
  const out = [];
  if (tp !== 'full' && profileHiddenFor(tp).includes(name)) out.push(reason(`tool-profile-hidden:${tp}`));
  if (p) {
    if (!staticBaseAllowed(p, full)) out.push(reason('profile-denied'));
    else out.push(...capabilityOffReasons(p, full, cfg));
  }
  for (const flag of requiredFlagsForTool(name)) {
    if (cfg.socialV2.tools[flag] === false) out.push(reason(`flag-off:${flag}`));
  }
  if (name === 'home_local_text') {
    const role = localTextRoleFor(p || 'main');
    if (cfg.socialV2.localText.roles[role] === false) out.push(reason('local-text-role-off', `本地文字模型：角色 ${role} 已关闭`));
  }
  return dedupeReasons(out);
}

/** 注册期唯一判断（MCP 包装器直接调用；VM 夹具注入的也是它）。 */
export function mcpRegistrationDecision({ scope = '', rawName, config = {}, toolProfile } = {}) {
  const reasons = registrationReasons({ scope, rawName, config, toolProfile });
  return { registered: reasons.length === 0, reasons };
}

/** 生命睡眠：与 genzai-tool-restrict.mjs sleepingToolDecision 的工具粒度一致（动作级限制不在这里展开）。 */
const SLEEPING_READONLY_HOME = Object.freeze([
  'home_inner_state', 'home_character_card', 'home_prompt', 'home_mailbox', 'home_memory_deep', 'home_memory_access',
]);
export function sleepingAllowsTool(fullName) {
  const short = stripPrefix(fullName);
  if (short === 'home_subsystem') return true;
  return SLEEPING_READONLY_HOME.includes(short);
}

/** 自选任务 / 自主意图回合：只在 main，执行期白名单（schema 不变）。 */
export function turnAllowsTool(fullName, kind) {
  if (kind === 'selfWork') return SELF_WORK_ALLOWED_TOOLS.includes(fullName);
  if (kind === 'intent') return INTENT_ALLOWED_TOOLS.includes(fullName);
  return true;
}

const DYNAMIC_CODES = new Set(['cua-no-lease', 'life-sleeping', 'turn-self-work', 'turn-intent']);
const LEGACY_QQ_SET = new Set(QQ_LEGACY_CLOSURE_TOOLS.map((n) => `${MCP_PREFIX}${n}`));

function normalizeHostTools(hostTools, profile) {
  if (hostTools === undefined || hostTools === null) return hostCatalogForProfile(profile);
  const list = Array.isArray(hostTools) ? hostTools : [];
  const catalogByName = new Map(HOST_TOOL_CATALOG.map((item) => [item.name, item]));
  return list.map((raw) => {
    const item = typeof raw === 'string' ? { name: raw } : plainObj(raw);
    const known = catalogByName.get(item.name) ?? {};
    return {
      name: String(item.name ?? ''),
      purpose: item.purpose || known.purpose || '',
      group: item.group || known.group || 'host-chat',
      provided: item.provided !== false,
    };
  }).filter((item) => item.name);
}

function hostRestartRequired(tool) {
  if (tool.visible) return tool.source !== 'host' ? true : !(tool.server === 'host' && tool.group === 'host-cua');
  const allDynamic = tool.hiddenReasons.length > 0 && tool.hiddenReasons.every((r) => DYNAMIC_CODES.has(r.code));
  return !allDynamic;
}

/**
 * 唯一求值函数：某 profile 在某配置/条件下“模型最终会拿到哪些工具定义、其余为什么拿不到”。
 * @param {{profile:string, config?:object, hostTools?:Array, lease?:{valid?:boolean}, life?:{sleeping?:boolean}, turn?:{kind?:'normal'|'selfWork'|'intent'}, sceneLabel?:string}} input
 */
export function evaluateFinalTools({ profile, config = {}, hostTools, lease, life, turn, sceneLabel } = {}) {
  const p = String(profile ?? '').trim().toLowerCase();
  if (!ALL_EVAL_PROFILES.includes(p)) throw new Error(`evaluateFinalTools: 未知 profile "${profile}"`);
  const cfg = normalizeToolConfig(config);
  const tp = cfg.socialV2.toolProfile;
  const leaseValid = lease?.valid === true;
  const sleeping = life?.sleeping === true;
  const turnKind = turn?.kind === 'selfWork' || turn?.kind === 'intent' ? turn.kind : 'normal';

  const applyDynamic = (tool) => {
    if (!tool.visible) return;
    if (sleeping && !sleepingAllowsTool(tool.fullName)) {
      tool.hiddenReasons = dedupeReasons([...tool.hiddenReasons, reason('life-sleeping')]);
      tool.visible = false;
    } else if (p === 'main' && turnKind !== 'normal' && !turnAllowsTool(tool.fullName, turnKind)) {
      tool.hiddenReasons = dedupeReasons([...tool.hiddenReasons, reason(turnKind === 'selfWork' ? 'turn-self-work' : 'turn-intent')]);
      tool.visible = false;
    }
  };

  const tools = [];
  // ── genzai MCP（真实注册的 87 个）──
  for (const meta of GENZAI_MCP_TOOL_META) {
    const reasons = registrationReasons({ scope: p, rawName: meta.rawName, config: cfg, toolProfile: tp });
    const tool = {
      key: meta.fullName,
      fullName: meta.fullName,
      shortName: meta.rawName,
      server: MCP_SERVER_NAME,
      source: 'genzai-mcp',
      sourceLabel: '主服务 MCP',
      purpose: meta.purpose,
      group: meta.group,
      groupLabel: TOOL_GROUP_LABELS[meta.group] ?? meta.group,
      visible: reasons.length === 0,
      hiddenReasons: reasons,
      needsRestart: true,
      legacyCompat: LEGACY_QQ_SET.has(meta.fullName),
      ...(LEGACY_QQ_SET.has(meta.fullName) ? { note: '旧收尾/设唤醒工具：兼容保留，仍注册且可调用；默认提示词不再要求' } : {}),
    };
    applyDynamic(tool);
    tools.push(tool);
  }
  // ── paint MCP（真实注册的 4 个：paint_status / paint_image / paint_video / paint_music）──
  for (const meta of PAINT_MCP_TOOL_META) {
    const reasons = p === 'paint' ? [] : [reason('profile-denied')];
    const tool = {
      key: meta.fullName,
      fullName: meta.fullName,
      shortName: meta.rawName,
      server: PAINT_SERVER_NAME,
      source: 'paint-mcp',
      sourceLabel: '画画 MCP',
      purpose: meta.purpose,
      group: 'paint',
      groupLabel: TOOL_GROUP_LABELS.paint,
      visible: reasons.length === 0,
      hiddenReasons: reasons,
      needsRestart: true,
      legacyCompat: false,
    };
    applyDynamic(tool);
    tools.push(tool);
  }
  // ── 宿主内置（按当前预设 + 已知宿主目录推算；可注入 hostTools fixture）──
  for (const item of normalizeHostTools(hostTools, p)) {
    const name = item.name;
    const known = HOST_TOOL_CATALOG.find((x) => x.name === name);
    const group = item.group || known?.group || 'host-chat';
    let reasons = [];
    if (RETIRED_CONTEXT_TOOLS.includes(name)) {
      reasons = [reason('retired')];
    } else if ((name === 'ask_user_question' || name === 'todo_write') && CHAT_PROFILES.has(p)) {
      reasons = [reason('chat-profile-no-ask-todo')];
    } else if (!item.provided) {
      reasons = [reason('host-not-provided')];
    } else if (CUA_TOOL_NAMES.includes(name)) {
      if (p !== 'main') reasons = [reason('profile-denied')];
      else if (!leaseValid) reasons = [reason('cua-no-lease')];
    } else if (!staticBaseAllowed(p, name)) {
      reasons = [reason('profile-denied')];
    } else if (!capabilityAllows(p, name, cfg)) {
      const cap = capabilityOffReasons(p, name, cfg);
      reasons = cap.length ? cap : [reason('profile-denied')];
    }
    const tool = {
      key: name,
      fullName: name,
      shortName: name,
      server: 'host',
      source: 'host',
      sourceLabel: '宿主内置（按预设推算）',
      purpose: item.purpose || known?.purpose || '宿主内置工具',
      group,
      groupLabel: TOOL_GROUP_LABELS[group] ?? group,
      visible: reasons.length === 0,
      hiddenReasons: dedupeReasons(reasons),
      needsRestart: true,
      legacyCompat: false,
    };
    applyDynamic(tool);
    tool.needsRestart = hostRestartRequired(tool);
    tools.push(tool);
  }

  // needsRestart：MCP/paint 工具的定义由注册期决定，永远要重启 DSH 才变；
  // 宿主工具里只有 CUA 租约 / 睡眠 / 回合收窄这类纯动态条件是即时的（改配置不需要重启）。
  for (const tool of tools) tool.needsRestart = tool.source !== 'host' ? true : hostRestartRequired(tool);
  const visibleTools = tools.filter((t) => t.visible);
  const bySource = { 'genzai-mcp': 0, 'paint-mcp': 0, host: 0 };
  for (const t of visibleTools) bySource[t.source] = (bySource[t.source] ?? 0) + 1;
  return {
    profile: p,
    profileLabel: TOOL_PROFILE_LABELS[p] ?? p,
    sceneLabels: [sceneLabel || TOOL_PROFILE_LABELS[p] || p],
    toolProfile: tp,
    toolGeneration: TOOL_GENERATION,
    condition: { leaseValid, sleeping, turn: turnKind },
    tools,
    summary: {
      visibleCount: visibleTools.length,
      hiddenCount: tools.length - visibleTools.length,
      totalCount: tools.length,
      bySource,
      mcpRegisteredCount: TOOL_REGISTRY_COUNTS.genzai + TOOL_REGISTRY_COUNTS.paint,
    },
  };
}

/**
 * 开关注入/影响：给页面“只列真正影响工具面的开关”用。返回某个路径开关关闭后会消失的工具名单。
 * 以“全开基线”（toolProfile=full、所有 flag/能力开）测量，避免当前别的开关把效果遮住而误判失效。
 */
export function switchImpact(path, config) {
  const base = normalizeToolConfig(config);
  const off = JSON.parse(JSON.stringify(base));
  const keys = String(path).split('.');
  let cur = off;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (!cur[keys[i]] || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = false;
  const before = new Map();
  const after = new Map();
  for (const profile of ALL_EVAL_PROFILES) {
    const hosts = hostCatalogForProfile(profile);
    const a = evaluateFinalTools({ profile, config: base, hostTools: hosts });
    const b = evaluateFinalTools({ profile, config: off, hostTools: hosts });
    for (const t of a.tools) if (t.visible) before.set(`${profile}|${t.key}`, t);
    for (const t of b.tools) if (t.visible) after.set(`${profile}|${t.key}`, t);
  }
  const affected = [];
  const profiles = new Set();
  for (const [k, t] of before) {
    if (!after.has(k)) { affected.push(t.shortName); profiles.add(k.split('|')[0]); }
  }
  return { affectsTools: [...new Set(affected)].sort(), affectsProfiles: [...profiles] };
}

export { CALL_TIME_TOOL_FLAGS, TOOL_CONFIG_FLAGS, TOOL_PROFILE_VALUES, DEFAULT_TOOL_FLAGS, TOOL_DEFAULTS };
