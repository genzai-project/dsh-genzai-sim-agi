#!/usr/bin/env node
// @domain qq,ui
// @slow 启动真实 MCP stdio 子进程（genzai/paint）与守卫子进程做端到端对账；只用 %TEMP%/genzai-* 夹具，不读真实 data/。
/**
 * P77-S6 后端门禁：工具页的同源求值真源。
 *  1) 注册表生成物与真实注册源码逐名对账（87 genzai + 4 paint，含 paint_video/paint_music）；
 *  2) TOOL_CONFIG_FLAGS / PROFILE_HIDDEN / 默认值唯一真源，MCP 包装器/守卫/页面同一套；
 *  3) 每个真实 profile × 关键开关组合：evaluateFinalTools 的可见集合 == 真实 MCP 进程 listTools 的注册集合 == 守卫放行集合；
 *  4) 隐藏原因码表/用途/QQ 旧收尾真实状态/动态条件（CUA 租约、睡眠、自选任务、自主意图）；
 *  5) /api/tools 路由处理器与视图同一份数据；GET only / 失败 code/error/hint。
 * 仅读仓库文件；临时夹具在 os.tmpdir()/genzai-p77-s6-*，结束清理。不启动真实 DSH、不写 data/config/~/.dsh。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let passed = 0; const failures = [];
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures.push(label); if (failures.length <= 30) console.error(`❌ ${label}${extra ? ` — ${extra}` : ''}`); } }
const eq = (a, b, label) => ok(a === b, label, `实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}`);
const clone = (v) => JSON.parse(JSON.stringify(v));

const TS = await import('../src/tool-scope.js');
const TV = await import('../src/role-runtime/tool-visibility.js');
const RULES = await import('../src/tool-surface-rules.js');
const RT = await import('../src/tool-surface-runtime.js');
const VIEW = await import('../src/tool-surface-view.js');
const REG = await import('../src/tool-registry.generated.js');
const HOST = await import('../src/tool-host-catalog.js');
const { DEFAULT_CONFIG } = await import('../src/config-defaults.js');
const { createToolsHandler } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/tools.js');

const EXAMPLE = JSON.parse(read('config.example.json'));
const P = TS.MCP_PREFIX;

function configWith(label) {
  const cfg = clone(EXAMPLE);
  if (label === 'default') return cfg;
  if (label === 'full') { cfg.socialV2.toolProfile = 'full'; return cfg; }
  if (label === 'compact') { cfg.socialV2.toolProfile = 'compact'; return cfg; }
  if (label === 'voiceOn') {
    cfg.socialV2.voice = { ...(cfg.socialV2.voice || {}), enabled: true };
    cfg.socialV2.tools.sendVoice = true;
    cfg.wechat.voice.asr = { ...(cfg.wechat.voice.asr || {}), enabled: true };
    cfg.wechat.voice.tts = { ...(cfg.wechat.voice.tts || {}), enabled: true };
    return cfg;
  }
  if (label === 'momentsOn') {
    cfg.wechat.moments = { ...(cfg.wechat.moments || {}), read: true, manualLike: true, manualComment: true, manualPublish: true, publish: { ...(cfg.wechat.moments?.publish || {}), enabled: true } };
    return cfg;
  }
  if (label === 'momentsPublishGateOff') {
    cfg.wechat.moments = { ...(cfg.wechat.moments || {}), read: true, manualLike: true, manualComment: true, manualPublish: true, publish: { enabled: false } };
    return cfg;
  }
  if (label === 'capabilityOff') { cfg.socialV2.tools.capability = false; return cfg; }
  if (label === 'stickerOff') { cfg.socialV2.sticker = { ...(cfg.socialV2.sticker || {}), enabled: false }; return cfg; }
  if (label === 'localTextRolesOff') {
    cfg.socialV2.localText = { ...(cfg.socialV2.localText || {}), roles: { main: false, work: false, qq: false, bili: false } };
    return cfg;
  }
  if (label === 'flagsOff') {
    Object.assign(cfg.socialV2.tools, { sendFile: false, closeConversation: false, setWakeConfig: false, commands: false, subsystems: false, setStickerRemark: true });
    return cfg;
  }
  if (label === 'sendGroupOff') { cfg.socialV2.tools.sendGroup = false; return cfg; }
  if (label === 'allFlagsOn') {
    for (const flag of RULES.ALL_TOOL_FLAGS) cfg.socialV2.tools[flag] = true;
    return cfg;
  }
  throw new Error(`unknown config ${label}`);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 一、注册表生成物 vs 真实注册源码
// ═══════════════════════════════════════════════════════════════════════════════
{
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'gen-tool-registry.mjs'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  ok(res.status === 0, 'tool-registry.generated.js 与真实注册源码同步（gen-tool-registry --check）', (res.stderr || '').slice(0, 200));
  const extract = (src) => [...src.matchAll(/server\.tool\(\s*(['"])([a-z0-9_]+)\1\s*,\s*(['"`])((?:\\[\s\S]|(?!\3)[\s\S])*?)\3/g)].map((m) => ({ name: m[2], description: m[4] }));
  const snowSrc = read('src/mcp-snowluma-safe.js');
  const wxSrc = read('src/mcp-wechat-tools.js');
  const paintSrc = read('src/mcp-paint-server.js');
  const regCap = /server\.registerTool\(\s*'home_capability'/g.test(snowSrc);
  // P80-S6：home_game 同样用 registerTool 注册（loose schema），补进源侧清单。
  const regGame = /server\.registerTool\(\s*'home_game'/g.test(snowSrc);
  const actualGen = [
    ...extract(snowSrc).map((x) => x.name),
    ...extract(wxSrc).map((x) => x.name),
    ...(regCap ? ['home_capability'] : []),
    ...(regGame ? ['home_game'] : []),
  ];
  const actualPaint = extract(paintSrc).map((x) => x.name);
  // P80-S6：新增主循环 home_game → 88 个。
  eq(REG.GENZAI_MCP_TOOL_META.length, 88, '注册表 genzai = 88 个真实注册工具');
  eq(REG.PAINT_MCP_TOOL_META.length, 4, '注册表 paint = 4 个真实注册工具');
  eq([...REG.GENZAI_MCP_TOOL_META.map((t) => t.rawName)].sort().join(','), [...actualGen].sort().join(','), 'genzai 注册表名 = 源文件 server.tool/registerTool 注册名（不漏不多）');
  eq([...REG.PAINT_MCP_TOOL_META.map((t) => t.rawName)].sort().join(','), [...actualPaint].sort().join(','), 'paint 注册表名 = 源文件 server.tool 注册名');
  for (const name of ['paint_status', 'paint_image', 'paint_video', 'paint_music']) ok(REG.PAINT_MCP_TOOL_META.some((t) => t.rawName === name), `注册表含 ${name}`);
  const scopeUnion = [...new Set([...TS.QQ_TOOL_NAMES, ...TS.WX_TOOL_NAMES, ...TS.BILI_TOOL_NAMES, ...TS.VIDEO_TOOL_NAMES, ...TS.HOME_TOOL_NAMES, ...TS.GATEWAY_TOOL_NAMES, ...TS.WEB_TOOL_NAMES])];
  eq(scopeUnion.length, 88, 'tool-scope.js 静态名单全集 = 88');
  eq([...REG.GENZAI_MCP_TOOL_META.map((t) => t.fullName)].sort().join(','), [...scopeUnion].sort().join(','), '注册表 genzai 全名 = tool-scope.js 名单（双向零差）');
  for (const t of [...REG.GENZAI_MCP_TOOL_META, ...REG.PAINT_MCP_TOOL_META]) {
    ok(typeof t.purpose === 'string' && t.purpose.trim().length >= 4, `${t.rawName}: 一句话用途来自真实注册描述`);
    ok(t.file && fs.existsSync(path.join(ROOT, t.file)), `${t.rawName}: 记录注册来源文件`);
  }
  // P80-S6：加两个游戏 preset → 10 个。
  eq(REG.PRESET_TOOL_META.length, 10, '10 个真实 preset 被解析（dev 不是 preset）');
  // P80-S6：两个游戏 preset → game profile（共 10 个 preset / 8 个 profile）。
  eq(REG.PRESET_TOOL_META.map((p) => p.profile).sort().join(','),
    ['bili', 'game', 'game', 'main', 'paint', 'wechat', 'work', 'work-danger', 'work-safe', 'qq'].sort().join(','),
    'preset → profile 映射 = 10 个 preset（含两个游戏 preset）');
  ok(!REG.PRESET_TOOL_META.some((p) => p.profile === 'dev'), 'dev 无 preset，不冒充系统场景');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 二、唯一真源：映射 / 默认值 / 包装器与守卫接线
// ═══════════════════════════════════════════════════════════════════════════════
{
  const rawNameSet = new Set(REG.GENZAI_MCP_TOOL_META.map((t) => t.rawName));
  for (const key of Object.keys(RULES.TOOL_CONFIG_FLAGS)) ok(rawNameSet.has(key), `TOOL_CONFIG_FLAGS 键 ${key} 是真实注册工具`);
  for (const key of Object.keys(RULES.TOOL_CONFIG_FLAGS)) {
    for (const flag of RULES.requiredFlagsForTool(key)) ok(RULES.ALL_TOOL_FLAGS.includes(flag), `${key} 的 flag ${flag} 在 ALL_TOOL_FLAGS`);
  }
  eq(new Set(RULES.ALL_TOOL_FLAGS).size, RULES.ALL_TOOL_FLAGS.length, 'ALL_TOOL_FLAGS 无重复');
  eq(RULES.ALL_TOOL_FLAGS.length, 39, 'ALL_TOOL_FLAGS = 39（36 默认树 + capability/commands/subsystems；含 3 个调用期）');
  eq(RULES.CALL_TIME_TOOL_FLAGS.join(','), 'sendGroup,sendPrivate,reply', '调用期开关 = sendGroup/sendPrivate/reply');
  for (const tp of ['balanced', 'compact']) for (const name of RULES.PROFILE_HIDDEN[tp]) ok(TS.QQ_TOOL_NAMES.includes(`${P}${name}`), `PROFILE_HIDDEN.${tp} ${name} 属于 QQ 名单`);
  eq(RULES.profileHiddenFor('full').length, 0, 'full 档位不隐藏');
  eq(RULES.profileHiddenFor('balanced').length, 5, 'balanced 档位隐藏 5 个');
  eq(RULES.profileHiddenFor('compact').length, 9, 'compact 档位隐藏 9 个');
  eq(RULES.resolveToolProfile({ socialV2: {} }), 'balanced', 'toolProfile 缺省 = balanced');
  eq(RULES.resolveToolProfile({ socialV2: { tools: { getSnapshot: false } } }), 'full', 'toolProfile 缺省且 getSnapshot=false → full（旧行为）');
  eq(RULES.resolveToolProfile({ socialV2: { toolProfile: 'compact', tools: { getSnapshot: false } } }), 'compact', '显式 toolProfile 优先');
  eq(RULES.resolveToolProfile({ socialV2: { toolProfile: 'bogus' } }), 'balanced', '未知 toolProfile 收回 balanced（写错≠全开）');

  // 默认值与 config-defaults.js 对账。
  for (const flag of RULES.ALL_TOOL_FLAGS) {
    const expected = Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG.socialV2.tools, flag) ? DEFAULT_CONFIG.socialV2.tools[flag] === true : true;
    eq(RULES.DEFAULT_TOOL_FLAGS[flag], expected, `默认 flag ${flag} 与 DEFAULT_CONFIG 一致`);
  }
  eq(DEFAULT_CONFIG.socialV2.tools.sendVoice, false, 'DEFAULT_CONFIG：sendVoice 默认关');
  eq(DEFAULT_CONFIG.socialV2.tools.setStickerRemark, false, 'DEFAULT_CONFIG：setStickerRemark 默认关');
  eq(RULES.TOOL_DEFAULTS.socialV2.voiceEnabled, DEFAULT_CONFIG.socialV2.voice?.enabled === true, '默认 QQ 语音总开关与 DEFAULT_CONFIG 一致');
  eq(RULES.TOOL_DEFAULTS.socialV2.stickerEnabled, DEFAULT_CONFIG.socialV2.sticker?.enabled !== false, '默认 QQ 表情总开关与 DEFAULT_CONFIG 一致');
  for (const role of ['main', 'work', 'qq', 'bili']) eq(RULES.TOOL_DEFAULTS.socialV2.localTextRoles[role], DEFAULT_CONFIG.socialV2.localText.roles[role] !== false, `默认 localText.roles.${role} 一致`);
  const dCaps = TV.capabilityState(DEFAULT_CONFIG);
  eq(dCaps.qqVoice, false, 'capabilityState 默认 qqVoice=false');
  eq(dCaps.wechatAsr, false, 'capabilityState 默认 wechatAsr=false');
  eq(dCaps.wechatTts, false, 'capabilityState 默认 wechatTts=false');
  eq(dCaps.wechatMomentsRead, RULES.TOOL_DEFAULTS.wechat.momentsRead, '默认朋友圈读取');
  eq(dCaps.wechatMomentPublish, RULES.TOOL_DEFAULTS.wechat.momentsManualPublish === true && RULES.TOOL_DEFAULTS.wechat.momentsPublishEnabled === true, '默认朋友圈发布');
  eq(RT.normalizeToolConfig({}).socialV2.tools.sendVoice, false, 'normalizeToolConfig：缺省 sendVoice 按出厂关');
  eq(RT.normalizeToolConfig({}).socialV2.tools.setStickerRemark, false, 'normalizeToolConfig：缺省 setStickerRemark 按出厂关');
  eq(RT.normalizeToolConfig({}).socialV2.tools.sendMessage, true, 'normalizeToolConfig：缺省 sendMessage 开');
  eq(RT.normalizeToolConfig({}).socialV2.toolProfile, 'balanced', 'normalizeToolConfig：缺省档位 balanced');
  eq(RT.normalizeToolConfig({}).socialV2.localText.roles.work, true, 'normalizeToolConfig：缺省 localText.roles.work 开');
  eq(RT.normalizeToolConfig({}).wechat.moments.read, true, 'normalizeToolConfig：缺省朋友圈读取开（与出厂默认一致）');

  // 源码接线：唯一真源，旧本地表退役。
  const mcpSrc = read('src/mcp-snowluma-safe.js');
  ok(!mcpSrc.includes('const TOOL_CONFIG_FLAGS = {') && !mcpSrc.includes('const PROFILE_HIDDEN = {'), 'mcp-snowluma-safe.js 不再保留本地 TOOL_CONFIG_FLAGS/PROFILE_HIDDEN 副本');
  ok(mcpSrc.includes("from './tool-surface-runtime.js'") && mcpSrc.includes('mcpRegistrationDecision({ scope: TOOL_SCOPE, rawName: name, config: cfg, toolProfile: TOOL_PROFILE })'), 'MCP 注册包装器调用共享 mcpRegistrationDecision');
  ok(mcpSrc.includes("mcpRegistrationDecision({ scope: TOOL_SCOPE, rawName: 'home_capability', config: cfg, toolProfile: TOOL_PROFILE })"), 'home_capability 的 registerTool 也走同一判断');
  for (const [file, profile] of [['plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs', 'profile'], ['plugins/dsh-genzai-sim-agi/qq-tool-restrict.mjs', "'qq'"], ['plugins/dsh-genzai-sim-agi/wechat-tool-restrict.mjs', "'wechat'"]]) {
    const src = read(file);
    ok(src.includes('finalizeDenyList(') && src.includes('runtimeAllowed('), `${path.basename(file)} 的 schema deny 与 guard 走共享 runtimeAllowed/finalizeDenyList`);
    ok(src.includes("from './lib/store.js'") && src.includes('readQqConfig()') && !/readUnified\(\)\?\.config\s*\?\?\s*\{\}/.test(src), `${path.basename(file)} 的 toolCapsNow 读 bridge.json（readQqConfig）而不是读不到 socialV2 的 readUnified`);
  }
  const noComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const viewSrc = noComments(read('src/tool-surface-view.js'));
  ok(!viewSrc.includes('MAIN_RAW') && !viewSrc.includes('PAINT_RAW') && !viewSrc.includes('每个系统能看到什么'), 'tool-surface-view.js 不再有 MAIN_RAW/PAINT_RAW 手抄名单/旧手抄说明（代码体，不含说明注释）');
  const uiSrc = noComments(read('plugins/dsh-genzai-sim-agi/src-ui/16h-tools.js'));
  for (const banned of ['TOOL_SWITCH_GROUPS', 'MAIN_RAW', 'PAINT_RAW', '主循环 · B站 · 画画', '每个系统能看到什么', '怎么理解这张表', 'QQ · 唤醒与收尾']) ok(!uiSrc.includes(banned), `16h-tools.js 已移除旧手抄：${banned}`);
  ok(uiSrc.includes('api("/tools")') && uiSrc.includes('data-tools-system') && uiSrc.includes('data-tools-scene') && uiSrc.includes('data-tools-show-hidden'), '16h-tools.js 只消费 /api/tools 并带系统/场景/显示隐藏开关');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 三、纯函数矩阵：profile × 关键开关（原因码 / 用途 / 旧收尾真实状态 / 动态条件）
// ═══════════════════════════════════════════════════════════════════════════════
const FIXED_CODES = ['profile-denied', 'retired', 'qq-legacy-closure', 'chat-profile-no-ask-todo', 'cua-no-lease', 'life-sleeping', 'turn-self-work', 'turn-intent', 'local-text-role-off', 'host-not-provided', 'not-registered'];
for (const code of FIXED_CODES) ok(typeof RT.HIDDEN_REASON_LABELS[code] === 'string' && RT.HIDDEN_REASON_LABELS[code].length > 0, `固定隐藏原因码表含 ${code}`);
for (const prefix of ['flag-off:x', 'capability-off:x', 'tool-profile-hidden:balanced']) ok(RT.reasonLabel(prefix).length > 4, `动态原因码有中文标签：${prefix}`);
const MATRIX = ['default', 'full', 'compact', 'voiceOn', 'momentsOn', 'momentsPublishGateOff', 'capabilityOff', 'stickerOff', 'localTextRolesOff', 'flagsOff', 'sendGroupOff', 'allFlagsOn'];
const evalCache = new Map();
function evalFor(profile, cfgLabel, extra = {}) {
  const key = `${profile}|${cfgLabel}|${JSON.stringify(extra)}`;
  if (!evalCache.has(key)) evalCache.set(key, RT.evaluateFinalTools({ profile, config: configWith(cfgLabel), ...extra }));
  return evalCache.get(key);
}
for (const cfgLabel of MATRIX) {
  for (const profile of RT.ALL_EVAL_PROFILES) {
    const r = evalFor(profile, cfgLabel);
    const tp = r.toolProfile;
    let bad = 0;
    for (const meta of REG.GENZAI_MCP_TOOL_META) {
      const tool = r.tools.find((t) => t.fullName === meta.fullName);
      const decision = RT.mcpRegistrationDecision({ scope: profile, rawName: meta.rawName, config: configWith(cfgLabel), toolProfile: tp });
      if (!tool || tool.visible !== decision.registered) { bad += 1; if (bad <= 2) ok(false, `${cfgLabel}/${profile}/${meta.rawName}: 求值(${tool?.visible}) ≠ 注册期判断(${decision.registered})`); }
      // 实际可达 = 注册期放行（schema 里有）且守卫放行；toolProfile/flags/localText 是 schema 侧过滤，守卫不会替它们隐藏。
      if (tool && tool.visible !== (decision.registered && RT.runtimeAllowed(profile, meta.fullName, configWith(cfgLabel)))) { bad += 1; if (bad <= 2) ok(false, `${cfgLabel}/${profile}/${meta.rawName}: 求值 ≠ (注册期放行 && 守卫 runtimeAllowed)`); }
    }
    ok(bad === 0, `纯函数矩阵 ${cfgLabel}/${profile}: 88 个 genzai 工具 求值==注册期==(注册期∩守卫)可达`);
    for (const meta of REG.PAINT_MCP_TOOL_META) {
      const tool = r.tools.find((t) => t.fullName === meta.fullName);
      eq(tool.visible, profile === 'paint', `纯函数矩阵 ${cfgLabel}/${profile}/${meta.shortName}: paint 工具只给 paint`);
    }
    const visible = r.tools.filter((t) => t.visible);
    eq(r.summary.visibleCount, visible.length, `纯函数矩阵 ${cfgLabel}/${profile}: summary.visibleCount 自洽`);
    eq(r.summary.hiddenCount, r.tools.length - visible.length, `纯函数矩阵 ${cfgLabel}/${profile}: summary.hiddenCount 自洽`);
    for (const t of r.tools) {
      ok(typeof t.purpose === 'string' && t.purpose.trim().length >= 4, `${cfgLabel}/${profile}/${t.fullName}: 用途不缺失`);
      for (const reason of t.hiddenReasons) {
        const fixed = Boolean(RT.HIDDEN_REASON_LABELS[reason.code]);
        const dynamic = /^(flag-off|capability-off|tool-profile-hidden):.+/.test(reason.code);
        ok(fixed || dynamic, `${cfgLabel}/${profile}/${t.fullName}: 原因码在固定码表或动态规范内（${reason.code}）`);
        ok(reason.label && reason.label !== reason.code, `${cfgLabel}/${profile}/${t.fullName}: 原因有中文标签（${reason.code}）`);
      }
    }
  }
}
function toolOf(profile, cfgLabel, shortName, extra = {}) { return evalFor(profile, cfgLabel, extra).tools.find((t) => t.shortName === shortName); }
function hasReason(profile, cfgLabel, shortName, code) { return Boolean(toolOf(profile, cfgLabel, shortName)?.hiddenReasons.some((r) => r.code === code)); }

// 默认配置下各 profile 的 MCP 计数（与 S1 审计/S6 目标一致）。
  eq(evalFor('main', 'default').tools.filter((t) => t.visible && t.source !== 'host').length, 24, 'main 默认可见 MCP 24（P80-S6 加 home_game）');
eq(evalFor('qq', 'default').tools.filter((t) => t.visible && t.source !== 'host').length, 47, 'QQ 默认可见 MCP 47（52 effective − balanced 5）');
eq(evalFor('wechat', 'default').tools.filter((t) => t.visible && t.source !== 'host').length, 30, '微信默认可见 MCP 30');
eq(evalFor('bili', 'default').tools.filter((t) => t.visible && t.source !== 'host').length, 17, 'B站默认可见 MCP 17');
eq(evalFor('paint', 'default').tools.filter((t) => t.visible && t.source !== 'host').length, 16, '画画默认可见 MCP 16（12 genzai + 4 paint）');
eq(evalFor('work', 'default').tools.filter((t) => t.visible && t.source !== 'host').length, 11, '工作 3 级默认可见 MCP 11');
eq(evalFor('work-safe', 'default').tools.filter((t) => t.visible && t.source !== 'host').length, 11, '工作 2 级默认可见 MCP 11');
eq(evalFor('work-danger', 'default').tools.filter((t) => t.visible && t.source !== 'host').length, 11, '工作 1 级默认可见 MCP 11');
eq(evalFor('dev', 'default').tools.filter((t) => t.visible && t.source !== 'host').length, 2, 'dev 规则 profile 默认可见 genzai MCP 2');
eq(evalFor('qq', 'default').tools.filter((t) => t.visible).length, 47, 'QQ 默认可见总数 47（无宿主 ask/todo）');
eq(evalFor('wechat', 'default').tools.filter((t) => t.visible).length, 30, '微信默认可见总数 30（无宿主工具）');
  eq(evalFor('main', 'default').tools.filter((t) => t.visible).length, 26, '主循环默认可见 26（24 MCP + ask/todo 宿主）');

// 开关组合 → 可见性/原因的具体断言。
for (const short of ['qq_get_unread_messages', 'qq_get_recent_messages', 'qq_social_state', 'qq_get_active_members', 'qq_get_my_recent_messages']) {
  ok(hasReason('qq', 'default', short, 'tool-profile-hidden:balanced'), `QQ balanced 默认隐藏 ${short}`);
  ok(toolOf('qq', 'full', short)?.visible === true, `QQ full 档位可见 ${short}`);
  ok(hasReason('qq', 'compact', short, 'tool-profile-hidden:compact'), `QQ compact 档位隐藏 ${short}（原因写 compact）`);
}
for (const short of ['qq_get_group_members', 'qq_get_group_history', 'qq_list_stickers']) {
  ok(toolOf('qq', 'full', short)?.visible === true && hasReason('qq', 'compact', short, 'tool-profile-hidden:compact'), `QQ compact 额外隐藏 ${short}`);
}
ok(toolOf('qq', 'default', 'qq_list_voices')?.visible === false && hasReason('qq', 'default', 'qq_list_voices', 'capability-off:socialV2.voice.enabled'), 'QQ 语音工具默认因能力关隐藏（list_voices）');
ok(toolOf('qq', 'default', 'qq_send_voice')?.hiddenReasons.some((r) => r.code === 'flag-off:sendVoice'), 'QQ qq_send_voice 同时给出 flag-off:sendVoice');
ok(hasReason('qq', 'default', 'qq_set_sticker_remark', 'flag-off:setStickerRemark'), 'QQ setStickerRemark 默认关 → flag-off');
ok(toolOf('qq', 'voiceOn', 'qq_send_voice')?.visible === true && toolOf('qq', 'voiceOn', 'qq_list_voices')?.visible === true, 'QQ voiceOn：qq_send_voice/qq_list_voices 可见');
ok(toolOf('qq', 'voiceOn', 'home_language_mode')?.visible === false && hasReason('qq', 'voiceOn', 'home_language_mode', 'profile-denied'), 'QQ 永远不给 home_language_mode');
ok(toolOf('qq', 'voiceOn', 'ask_user_question')?.hiddenReasons.some((r) => r.code === 'chat-profile-no-ask-todo'), 'QQ ask_user_question 原因是 chat-profile-no-ask-todo');
ok(toolOf('qq', 'voiceOn', 'todo_write')?.hiddenReasons.some((r) => r.code === 'chat-profile-no-ask-todo'), 'QQ todo_write 原因是 chat-profile-no-ask-todo');
ok(hasReason('qq', 'stickerOff', 'qq_list_stickers', 'capability-off:socialV2.sticker.enabled'), 'QQ stickerOff：表情工具因 sticker.enabled 隐藏');
ok(toolOf('qq', 'stickerOff', 'qq_get_message_images')?.visible === true && toolOf('qq', 'stickerOff', 'qq_get_forward_msg')?.visible === true, 'QQ stickerOff：看图/合并转发仍可见（与能力层一致）');
ok(hasReason('qq', 'flagsOff', 'qq_send_file', 'flag-off:sendFile'), 'QQ sendFile=false → qq_send_file 隐藏');
ok(hasReason('qq', 'flagsOff', 'qq_set_wake_config', 'flag-off:setWakeConfig'), 'QQ setWakeConfig=false → qq_set_wake_config 隐藏');
ok(hasReason('qq', 'flagsOff', 'qq_close_conversation', 'flag-off:closeConversation'), 'QQ closeConversation=false → qq_close_conversation 隐藏');
ok(toolOf('qq', 'flagsOff', 'qq_reply_and_finish')?.hiddenReasons.some((r) => r.code === 'flag-off:sendMessage' || r.code === 'flag-off:closeConversation'), 'QQ reply_and_finish 的复合 flag 关闭给出原因');

// 旧收尾/设唤醒工具真实状态：默认 full 档位仍注册、可调；只带兼容说明。
for (const short of ['qq_close_conversation', 'qq_reply_and_finish', 'qq_set_wake_config']) {
  const t = toolOf('qq', 'full', short);
  ok(t && t.visible === true && t.legacyCompat === true && /兼容保留/.test(t.note || ''), `QQ 旧收尾 ${short} 按运行时实况：可见 + legacyCompat 兼容说明`);
  ok(!t.hiddenReasons.some((r) => r.code === 'retired' || r.code === 'qq-legacy-closure'), `QQ 旧收尾 ${short} 不被误报为隐藏/退役`);
  ok(TV.QQ_LEGACY_CLOSURE_TOOLS.includes(short) && TV.effectiveToolAllowed('qq', `${P}${short}`, configWith('full')) === true, `QQ 旧收尾 ${short}：capabilityAllows/effectiveToolAllowed 与运行时一致放行`);
}
ok(RT.HIDDEN_REASON_LABELS['qq-legacy-closure'].includes('兼容保留'), 'qq-legacy-closure 码保留在码表但明确为兼容保留（不当作已隐藏）');

// 微信能力开关。
ok(toolOf('wechat', 'default', 'wx_list_moments')?.visible === true && toolOf('wechat', 'default', 'wx_like_moment')?.visible === true && toolOf('wechat', 'default', 'wx_comment_moment')?.visible === true, '微信默认：朋友圈读取/赞/评论可见');
ok(hasReason('wechat', 'default', 'wx_publish_moment', 'capability-off:wechat.moments.manualPublish') && hasReason('wechat', 'default', 'wx_publish_moment', 'capability-off:wechat.moments.publish.enabled'), '微信默认：发布工具缺 manualPublish + publish.enabled 两个原因');
ok(hasReason('wechat', 'default', 'wx_transcribe_voice', 'capability-off:wechat.voice.asr.enabled'), '微信默认：转写因 asr.enabled 隐藏');
ok(hasReason('wechat', 'default', 'wx_send_voice', 'capability-off:wechat.voice.tts.enabled'), '微信默认：发语音因 tts.enabled 隐藏');
ok(toolOf('wechat', 'voiceOn', 'wx_transcribe_voice')?.visible === true && toolOf('wechat', 'voiceOn', 'wx_send_voice')?.visible === true, '微信 voiceOn：转写/发语音可见');
ok(toolOf('wechat', 'momentsOn', 'wx_publish_moment')?.visible === true, '微信 momentsOn：发布可见');
ok(hasReason('wechat', 'momentsPublishGateOff', 'wx_publish_moment', 'capability-off:wechat.moments.publish.enabled'), '微信发布需 manualPublish 与 publish.enabled 同时开');
eq(evalFor('wechat', 'momentsOn').summary.visibleCount, 31, '微信朋友圈全开（语音仍默认关）：33 静态 − 2 个语音 = 31 个 MCP 可见');
ok(toolOf('wechat', 'voiceOn', 'ask_user_question')?.hiddenReasons.some((r) => r.code === 'chat-profile-no-ask-todo'), '微信 ask_user_question → chat-profile-no-ask-todo');
ok(toolOf('wechat', 'voiceOn', 'qq_send_message')?.hiddenReasons.some((r) => r.code === 'profile-denied'), '微信不拿 QQ 工具 → profile-denied');

// 主循环能力入口 / 本地文字逐角色 / 其它 profile。
ok(toolOf('main', 'default', 'home_capability')?.visible === true, '主循环默认可见 home_capability');
ok(hasReason('main', 'capabilityOff', 'home_capability', 'flag-off:capability'), '主循环 capability=false → home_capability flag-off:capability');
ok(toolOf('bili', 'allFlagsOn', 'home_capability')?.visible === false && hasReason('bili', 'allFlagsOn', 'home_capability', 'profile-denied'), 'home_capability 只给主循环（其它 profile-denied）');
ok(toolOf('main', 'flagsOff', 'home_command')?.hiddenReasons.some((r) => r.code === 'flag-off:commands'), 'commands=false → home_command 隐藏');
ok(toolOf('work', 'flagsOff', 'home_subsystem')?.hiddenReasons.some((r) => r.code === 'flag-off:subsystems'), 'subsystems=false → home_subsystem 隐藏');
for (const [profile, expected] of [['main', false], ['qq', false], ['wechat', true], ['bili', false], ['work', false], ['work-safe', false], ['work-danger', false], ['paint', true]]) {
  const t = toolOf(profile, 'localTextRolesOff', 'home_local_text');
  if (expected) ok(t?.visible === true, `localTextRolesOff：${profile} 的 home_local_text 仍可见（该角色没有关闭开关：wechat/paint 角色不在 roles 四键里）`);
  else ok(t && t.visible === false && t.hiddenReasons.some((r) => r.code === 'local-text-role-off'), `localTextRolesOff：${profile} 的 home_local_text → local-text-role-off`);
}
ok(toolOf('bili', 'default', 'home_language_mode')?.visible === true && toolOf('bili', 'default', 'bili_cli')?.visible === true && toolOf('bili', 'default', 'qq_gateway_status')?.visible === true, 'B站保留 bili_cli/home_language_mode/网关探活');
ok(toolOf('main', 'default', 'video_cli')?.visible === true && toolOf('paint', 'default', 'video_cli')?.visible === false, 'video_cli 只给 main/bili');
ok(toolOf('main', 'default', 'music_cli') === undefined, '无伪造工具名 music_cli');
ok(toolOf('main', 'default', 'home_music')?.visible === true && toolOf('bili', 'default', 'home_music')?.visible === true && toolOf('work', 'default', 'home_music')?.visible === false, 'home_music 只给 main/bili');
ok(toolOf('work', 'default', 'read')?.visible === true && toolOf('work-danger', 'default', 'read')?.visible === true && toolOf('work-safe', 'default', 'read')?.visible === false && toolOf('main', 'default', 'read')?.visible === false, '本地 read 只给工作 3 级/1 级（2 级/主循环不给）');
ok(toolOf('paint', 'default', 'read')?.hiddenReasons.some((r) => r.code === 'host-not-provided' || r.code === 'profile-denied'), '画画不拿本地 read');
ok(toolOf('work', 'default', 'office_open')?.visible === true && toolOf('work-safe', 'default', 'office_open')?.visible === false && toolOf('main', 'default', 'office_open')?.visible === false, 'Office 只给工作 3 级/1 级（work-safe/main 不给）');
ok(toolOf('work', 'default', 'document_render')?.visible === true && toolOf('main', 'default', 'document_render')?.visible === false, 'document_* 只给工作 1/3 级');
ok(toolOf('work', 'default', 'ask_user_question')?.visible === true, '工作 3 级有宿主 ask_user_question');
ok(toolOf('work-safe', 'default', 'pwsh')?.visible === false && toolOf('work-safe', 'default', 'glob')?.visible === false, '工作 2 级无本地 shell/检索');
ok(toolOf('work', 'default', 'glob')?.hiddenReasons.some((r) => r.code === 'host-not-provided'), '工作预设未挂 tool-fs-search → glob host-not-provided（不谎称可见）');
ok(toolOf('main', 'default', 'compress')?.hiddenReasons.some((r) => r.code === 'retired'), '第三方上下文工具 retired');
ok(toolOf('main', 'default', 'cua_run_code')?.hiddenReasons.some((r) => r.code === 'cua-no-lease'), '主循环 CUA 默认无租约 → cua-no-lease');
const leaseOn = RT.evaluateFinalTools({ profile: 'main', config: configWith('default'), lease: { valid: true } });
const cuaLease = leaseOn.tools.find((t) => t.fullName === 'cua_run_code');
ok(cuaLease && cuaLease.visible === true && cuaLease.needsRestart === false, '主循环 CUA 有租约 → 可见；needsRestart=false（租约变化即时刷新）');
ok(leaseOn.tools.find((t) => t.fullName === 'cua').visible === true, '主循环 CUA 有租约 → cua 变体也可见');
ok(RT.evaluateFinalTools({ profile: 'work', config: configWith('default'), lease: { valid: true } }).tools.find((t) => t.fullName === 'cua_run_code').visible === false, '其它 profile 即使有租约也不拿 CUA');
ok(RT.evaluateFinalTools({ profile: 'main', config: configWith('default'), lease: { valid: true } }).tools.find((t) => t.fullName === 'ask_user_question').needsRestart === true, '宿主 ask_user_question 由预设决定 → needsRestart=true');

// 动态收窄：睡眠 / 自选任务 / 自主意图（只拦截执行，schema 不变）。
{
  const normal = evalFor('main', 'default');
  const normalVisible = new Set(normal.tools.filter((t) => t.visible).map((t) => t.fullName));
  const selfWork = RT.evaluateFinalTools({ profile: 'main', config: configWith('default'), turn: { kind: 'selfWork' } });
  const swVisible = selfWork.tools.filter((t) => t.visible).map((t) => t.fullName).sort();
  eq(swVisible.join(','), [...normalVisible].filter((n) => TS.SELF_WORK_ALLOWED_TOOLS.includes(n)).sort().join(','), '自选任务：可见 = 常规可见 ∩ SELF_WORK_ALLOWED_TOOLS');
  ok(selfWork.tools.filter((t) => !t.visible && normalVisible.has(t.fullName)).every((t) => t.hiddenReasons.some((r) => r.code === 'turn-self-work')), '自选任务：被收窄的可见工具原因都是 turn-self-work');
  const intent = RT.evaluateFinalTools({ profile: 'main', config: configWith('default'), turn: { kind: 'intent' } });
  eq(intent.tools.filter((t) => t.visible).map((t) => t.fullName).sort().join(','), [...normalVisible].filter((n) => TS.INTENT_ALLOWED_TOOLS.includes(n)).sort().join(','), '自主意图：可见 = 常规可见 ∩ INTENT_ALLOWED_TOOLS');
  ok(intent.tools.filter((t) => !t.visible && normalVisible.has(t.fullName)).every((t) => t.hiddenReasons.some((r) => r.code === 'turn-intent')), '自主意图：被收窄原因都是 turn-intent');
  const sleeping = RT.evaluateFinalTools({ profile: 'main', config: configWith('default'), life: { sleeping: true } });
  const sleepVisible = sleeping.tools.filter((t) => t.visible);
  const allowSleep = (n) => n === `${P}home_subsystem` || ['home_inner_state', 'home_character_card', 'home_prompt', 'home_mailbox', 'home_memory_deep', 'home_memory_access'].map((x) => `${P}${x}`).includes(n);
  ok(sleepVisible.length > 0 && sleepVisible.every((t) => allowSleep(t.fullName)), '睡眠：只保留 home_subsystem + 只读 home_*');
  eq(sleepVisible.map((t) => t.fullName).sort().join(','), [...normalVisible].filter(allowSleep).sort().join(','), '睡眠：可见 = 常规可见 ∩ 睡眠允许集合');
  ok(sleeping.tools.filter((t) => !t.visible && normalVisible.has(t.fullName)).every((t) => t.hiddenReasons.some((r) => r.code === 'life-sleeping')), '睡眠：被冻结工具原因是 life-sleeping');
  ok(sleeping.tools.find((t) => t.fullName === `${P}home_subsystem`).needsRestart === true, 'MCP 工具即使被动态冻结，needsRestart 仍为 true（schema 由注册期决定）');
  for (const code of ['turn-self-work', 'turn-intent', 'life-sleeping']) ok(RT.HIDDEN_REASON_LABELS[code].includes('schema 不变'), `动态码 ${code} 标签写明只拦截/不改 schema`);
}

// 注入 hostTools fixture：provided:false → host-not-provided；provided:true 的普通宿主工具按静态规则。
{
  const r = RT.evaluateFinalTools({ profile: 'main', config: configWith('default'), hostTools: [{ name: 'ask_user_question', provided: true }, { name: 'read', provided: false }, { name: 'workflow', provided: true }, { name: 'retired_x', provided: true }] });
  ok(r.tools.find((t) => t.fullName === 'ask_user_question')?.visible === true, 'hostTools fixture：ask_user_question 提供 → 可见');
  ok(r.tools.find((t) => t.fullName === 'read')?.hiddenReasons.some((x) => x.code === 'host-not-provided'), 'hostTools fixture：read 未提供 → host-not-provided');
  ok(r.tools.find((t) => t.fullName === 'workflow')?.hiddenReasons.some((x) => x.code === 'profile-denied'), 'hostTools fixture：workflow 提供但主循环静态不放行 → profile-denied');
  ok(!r.tools.some((t) => t.fullName === 'compress'), '注入 fixture 时只列 fixture 工具（不混入默认宿主目录）');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 四、真实运行时对账：MCP 子进程 listTools + 守卫子进程
// ═══════════════════════════════════════════════════════════════════════════════
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p77-s6-'));
if (!TMP_ROOT.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${TMP_ROOT}`);
const DATA_DIR = path.join(TMP_ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(path.join(DATA_DIR, 'config.json'), '{}');
function writeBridge(cfg) {
  const file = path.join(DATA_DIR, 'bridge.json');
  fs.writeFileSync(file, JSON.stringify(cfg));
  const t = new Date(Date.now() + Math.floor(Math.random() * 100000) + 5000);
  try { fs.utimesSync(file, t, t); } catch {}
}

async function listMcp(scriptRel, cfg, scope) {
  writeBridge(cfg);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, scriptRel)],
    cwd: ROOT,
    stderr: 'pipe',
    env: { ...process.env, GENZAI_DATA_HOME: DATA_DIR, GENZAI_PROGRAM_ROOT: ROOT, GENZAI_TOOL_SCOPE: scope || '', GENZAI_TOOL_SURFACE: '' },
  });
  const client = new Client({ name: 'p77-s6-gate', version: '1.0.0' });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    return listed.tools;
  } finally {
    try { await client.close(); } catch {}
  }
}

const GUARD_WORKERS = {
  qq: pathToFileURL(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'qq-tool-restrict.mjs')).href,
  wechat: pathToFileURL(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'wechat-tool-restrict.mjs')).href,
  main: pathToFileURL(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'genzai-tool-restrict.mjs')).href,
};
function runGuard(profile, cfg, names) {
  writeBridge(cfg);
  const modUrl = GUARD_WORKERS[profile] || GUARD_WORKERS.main;
  const worker = `
import { pathToFileURL } from 'node:url';
const { apply } = await import(${JSON.stringify(modUrl)});
const profile = ${JSON.stringify(profile)};
const names = ${JSON.stringify(names)};
const denied = new Set(); let guardFn = null;
const ctx = { tools: { restrict({ deny = [] } = {}) { for (const n of deny) denied.add(n); return () => {}; }, guard(fn) { guardFn = fn; }, view() { return { restrictableNames: null }; } }, on() { return () => {}; } };
const orig = console.error; console.error = () => {};
try { if (profile === 'qq' || profile === 'wechat') apply(ctx); else apply(ctx, { profile }); } finally { console.error = orig; }
const guardAllows = {};
for (const name of names) { let r; try { r = guardFn({ name }); } catch (e) { r = 'THREW:' + e.message; } guardAllows[name] = r === undefined || r === true; }
process.stdout.write(JSON.stringify({ denied: [...denied], guardAllows }));
process.exit(0);
`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', worker], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, GENZAI_DATA_HOME: DATA_DIR, GENZAI_PROGRAM_ROOT: ROOT, GENZAI_TOOL_SURFACE: '' },
  });
  if (res.status !== 0) throw new Error(`guard worker ${profile} failed: ${(res.stderr || '').slice(-500)}`);
  const lines = String(res.stdout || '').trim().split(/\r?\n/);
  return JSON.parse(lines[lines.length - 1]);
}

const MCP_CASES = [
  ['default', ['main', 'qq', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']],
  ['full', ['qq']],
  ['compact', ['qq']],
  ['voiceOn', ['qq', 'wechat']],
  ['momentsOn', ['wechat']],
  ['momentsPublishGateOff', ['wechat']],
  ['capabilityOff', ['main']],
  ['stickerOff', ['qq']],
  ['localTextRolesOff', ['main', 'qq', 'wechat', 'bili', 'work', 'work-safe', 'work-danger', 'paint']],
  ['flagsOff', ['qq', 'main']],
  ['sendGroupOff', ['qq']],
];
const GUARD_CASES = [
  ['default', ['main', 'qq', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']],
  ['full', ['qq']],
  ['compact', ['qq']],
  ['voiceOn', ['qq', 'wechat']],
  ['momentsOn', ['wechat']],
  ['capabilityOff', ['main']],
  ['stickerOff', ['qq']],
  ['localTextRolesOff', ['main', 'qq', 'bili', 'work', 'work-safe', 'work-danger']],
  ['flagsOff', ['qq', 'main']],
];
const allCandidateNames = [
  ...REG.GENZAI_MCP_TOOL_META.map((t) => t.fullName),
  ...REG.PAINT_MCP_TOOL_META.map((t) => t.fullName),
  ...HOST.HOST_TOOL_CATALOG.map((t) => t.name),
];

try {
  // 先跑一道真实 paint MCP：4 个工具都注册。
  const paintTools = await listMcp('src/mcp-paint-server.js', configWith('default'), '');
  eq(paintTools.length, 4, '真实 paint MCP 注册 4 个工具');
  eq(paintTools.map((t) => t.name).sort().join(','), 'paint_image,paint_music,paint_status,paint_video', '真实 paint MCP 名 = paint_status/paint_image/paint_video/paint_music');
  for (const t of paintTools) ok(typeof t.description === 'string' && t.description.length > 4, `真实 paint 工具 ${t.name} 有描述`);

  // 真实 MCP（genzai）逐 case × profile 对账。
  const registeredCache = new Map();
  for (const [cfgLabel, profiles] of MCP_CASES) {
    for (const profile of profiles) {
      const tools = await listMcp('src/mcp-snowluma-safe.js', configWith(cfgLabel), profile);
      const listed = new Set(tools.map((t) => t.name));
      registeredCache.set(`${cfgLabel}|${profile}`, listed);
      const r = evalFor(profile, cfgLabel);
      const genzaiVisible = new Set(r.tools.filter((t) => t.visible && t.source === 'genzai-mcp').map((t) => t.shortName));
      const missing = [...genzaiVisible].filter((n) => !listed.has(n));
      const extra = [...listed].filter((n) => !genzaiVisible.has(n));
      ok(missing.length === 0 && extra.length === 0, `真实 MCP ${cfgLabel}/${profile}：listTools(${listed.size}) == evaluateFinalTools 可见 genzai(${genzaiVisible.size})`, `漏 ${missing.slice(0, 5).join(',')} / 多 ${extra.slice(0, 5).join(',')}`);
      if (profile === 'wechat' || profile === 'qq' || profile === 'paint') {
        for (const t of tools) ok(typeof t.description === 'string' && t.description.trim().length >= 4, `真实 MCP ${cfgLabel}/${profile}/${t.name} 有描述`);
      }
    }
  }
  // 代表性检查：paint 场景里 genzai 12 个 + paint 4 个 = 16；QQ 47 / 微信 30 / 主循环 23。
  eq(registeredCache.get('default|main').size, 24, '真实 MCP 主循环默认 listTools = 24（P80-S6 加 home_game）');
  eq(registeredCache.get('default|qq').size, 47, '真实 MCP QQ 默认 listTools = 47');
  eq(registeredCache.get('default|wechat').size, 30, '真实 MCP 微信默认 listTools = 30');
  eq(registeredCache.get('default|paint').size, 12, '真实 MCP 画画默认 genzai listTools = 12（另 4 个来自 paint server）');
  eq(registeredCache.get('full|qq').size, 52, '真实 MCP QQ full listTools = 52');
  ok(registeredCache.get('compact|qq').size < registeredCache.get('full|qq').size, '真实 MCP QQ compact 比 full 少');
  ok(registeredCache.get('voiceOn|qq').size > registeredCache.get('default|qq').size, '真实 MCP QQ voiceOn 比默认多');
  ok(registeredCache.get('momentsOn|wechat').size > registeredCache.get('default|wechat').size, '真实 MCP 微信 momentsOn 比默认多');
  ok(!registeredCache.get('capabilityOff|main').has('home_capability'), '真实 MCP 主循环 capabilityOff 不注册 home_capability');
  ok(!registeredCache.get('full|qq').has('home_language_mode'), '真实 MCP QQ full 仍不注册 home_language_mode');
  ok(registeredCache.get('full|qq').has('qq_set_wake_config') && registeredCache.get('full|qq').has('qq_close_conversation') && registeredCache.get('full|qq').has('qq_reply_and_finish'), '真实 MCP QQ full 仍注册三个旧收尾/设唤醒工具（旧收尾不是 hidden）');
  ok(!registeredCache.get('flagsOff|qq').has('qq_close_conversation') && !registeredCache.get('flagsOff|qq').has('qq_set_wake_config') && !registeredCache.get('flagsOff|qq').has('qq_send_file'), '真实 MCP QQ flagsOff 不注册 close/wake/send_file');
  ok(!registeredCache.get('flagsOff|main').has('home_command') && !registeredCache.get('flagsOff|main').has('home_subsystem'), '真实 MCP 主循环 flagsOff 不注册 home_command/home_subsystem');
  ok(registeredCache.get('localTextRolesOff|main').size === registeredCache.get('default|main').size - 1 && !registeredCache.get('localTextRolesOff|main').has('home_local_text'), '真实 MCP localTextRolesOff：主循环不注册 home_local_text');
  ok(registeredCache.get('localTextRolesOff|work-safe').size === registeredCache.get('default|work-safe').size - 1, '真实 MCP localTextRolesOff：work-safe 归 work 角色也被关');
  ok(registeredCache.get('default|qq').has('qq_read') && registeredCache.get('sendGroupOff|qq').has('qq_reply'), '真实 MCP：sendGroup=false 不隐藏任何 schema（QQ 仍注册 qq_read/qq_reply）');

  // 守卫真实进程对账：候选全集上 求值可见 == (schema 已注册/宿主已挂载 && guard 放行)。
  for (const [cfgLabel, profiles] of GUARD_CASES) {
    for (const profile of profiles) {
      const out = runGuard(profile, configWith(cfgLabel), allCandidateNames);
      const denied = new Set(out.denied);
      const r = evalFor(profile, cfgLabel);
      const listed = registeredCache.get(`${cfgLabel}|${profile}`) || new Set();
      const paintListed = profile === 'paint' ? new Set(REG.PAINT_MCP_TOOL_META.map((t) => t.rawName)) : new Set();
      const bad = [];
      for (const tool of r.tools) {
        const guardAllows = out.guardAllows[tool.fullName] === true;
        let inRuntimeSchema;
        if (tool.source === 'genzai-mcp') inRuntimeSchema = listed.has(tool.shortName);
        else if (tool.source === 'paint-mcp') inRuntimeSchema = paintListed.has(tool.shortName);
        else inRuntimeSchema = HOST.HOST_TOOL_CATALOG.length > 0 && hostProvided(profile, tool.fullName);
        const expected = inRuntimeSchema && guardAllows;
        if (tool.visible !== expected) bad.push(`${tool.fullName}(eval=${tool.visible},schema=${inRuntimeSchema},guard=${guardAllows})`);
        if ((tool.source === 'genzai-mcp' || tool.source === 'paint-mcp') && tool.visible && denied.has(tool.fullName)) bad.push(`${tool.fullName}(可见却被 restrict deny)`);
      }
      ok(bad.length === 0, `守卫对账 ${cfgLabel}/${profile}：求值可见 == schema ∩ guard 放行（${r.tools.filter((t) => t.visible).length} 个）`, bad.slice(0, 6).join(' '));
    }
  }
} finally {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
}

function hostProvided(profile, name) {
  const provided = new Set(HOST.hostToolsForProfile(profile));
  return provided.has(name);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 五、API 视图（同源数据 / 计数 / 生效语义）
// ═══════════════════════════════════════════════════════════════════════════════
{
  const cfg = configWith('default');
  const view = VIEW.buildToolSurfaceView({ config: cfg, leaseValid: false });
  eq(view.total, 92, '/api/tools 视图 total=92（P80-S6 加 home_game）');
  eq(view.counts.genzaiMcp, 88, '视图 genzaiMcp=88');
  eq(view.counts.paintMcp, 4, '视图 paintMcp=4');
  const qq = view.systems.find((s) => s.id === 'qq').scenes[0];
  const wx = view.systems.find((s) => s.id === 'wechat').scenes[0];
  const paintScene = view.systems.find((s) => s.id === 'paint').scenes[0];
  eq(qq.summary.visibleCount, 47, '视图 QQ 默认将拿到 47');
  eq(wx.summary.visibleCount, 30, '视图 微信默认将拿到 30');
  eq(paintScene.summary.visibleCount, 18, '视图 画画默认将拿到 18（12 genzai + 4 paint + 2 宿主 ask/todo）');
  eq(paintScene.tools.filter((t) => t.visible && t.source !== 'host').length, 16, '视图 画画默认将拿到 16 个 MCP 工具');
  for (const name of ['paint_video', 'paint_music']) ok(paintScene.tools.some((t) => t.visible && t.shortName === name), `视图画画场景含可见 ${name}`);
  ok(/按当前已保存配置预演/.test(view.caveat) && /完全重启 DSH/.test(view.caveat), '视图 caveat：已保存配置预演 + 完全重启 DSH 后 schema 才更新');
  ok(view.effectiveAt.some((x) => x.key === 'registration' && /完全重启 DSH/.test(x.when)) && view.effectiveAt.some((x) => x.key === 'guard' && /下一次/.test(x.when)) && view.effectiveAt.some((x) => x.key === 'call' && /403/.test(x.when)), '视图 effectiveAt 三种生效时机');
  ok(!JSON.stringify(view).includes('MAIN_RAW') && !JSON.stringify(view).includes('每个系统能看到什么'), '视图不含旧手抄字段');
  eq(view.systems.length, 6, '视图 6 个页面系统');
  eq(view.systems.map((s) => s.id).join(','), 'main,qq,wechat,bili,work,paint', '视图系统顺序 = 六子系统');
  eq(view.systems.find((s) => s.id === 'work').scenes.map((s) => s.profile).join(','), 'work,work-safe,work-danger', '工作场景 profile = work/work-safe/work-danger');
  eq(view.switches.dropped.length, 0, '视图开关区没有失效键');
  const items = view.switches.groups.flatMap((g) => g.items);
  eq(items.length, 53, '视图开关区 53 项（39 flag + 1 档位 + 4 角色 + 9 能力）');
  eq(items.filter((i) => i.kind === 'boolean').length, 52, '其中布尔开关 52 + select 1');
  for (const item of items) {
    ok(item.label && item.label !== item.path, `开关 ${item.path} 有中文标签`);
    ok(item.timingLabel && item.timingShort, `开关 ${item.path} 标注生效时机`);
    ok(item.readOnly === false, `开关 ${item.path} 可编辑（非只读）`);
    if (item.timing !== 'call') ok(item.affectsCount > 0, `开关 ${item.path} 影响工具面（${item.affectsCount}）`);
  }
  ok(view.switches.readOnly.every((r) => r.readOnly === true) && view.switches.readOnly.length >= 1, '只读项单独标注（宿主目录）');

  // 处理器输出 === 同一份视图数据（注入已保存配置，不读真实 data）。
  const handler = createToolsHandler({ json: (res, status, payload) => { res.status = status; res.payload = payload; }, readConfig: () => cfg, leaseValid: false });
  const res = {};
  await handler({ method: 'GET' }, res);
  eq(res.status, 200, 'GET /api/tools 200');
  eq(res.payload.ok, true, 'GET /api/tools ok:true');
  eq(res.payload.generatedAt !== undefined, true, 'GET /api/tools 带 generatedAt');
  eq(res.payload.total, view.total, '处理器 total 与视图一致');
  eq(JSON.stringify(res.payload.systems), JSON.stringify(view.systems), '处理器 systems/scenes/tools 与 buildToolSurfaceView 同一份数据');
  eq(res.payload.switches.groups.flatMap((g) => g.items).length, 53, '处理器 switches 与视图一致');
  eq(res.payload.counts.mcpRegistered, 92, '处理器计数 mcpRegistered=92');
  const res405 = {};
  await handler({ method: 'POST' }, res405);
  eq(res405.status, 405, 'POST /api/tools 405');
  eq(res405.payload.code, 'TOOLS_METHOD', '405 带 code=TOOLS_METHOD');
  ok(res405.payload.error && res405.payload.hint, '405 带 error + hint');
  const res500 = {};
  await createToolsHandler({ json: (r, status, payload) => { r.status = status; r.payload = payload; }, readConfig: () => { throw new Error('fixture boom'); } })({ method: 'GET' }, res500);
  eq(res500.status, 500, '读配置失败 → 500');
  eq(res500.payload.code, 'TOOLS_VIEW_FAILED', '500 带 code=TOOLS_VIEW_FAILED');
  ok(res500.payload.error.includes('fixture boom') && res500.payload.hint, '500 带 error + hint');
}

// TOOL_GENERATION 不改（未变更任何工具权限语义，只修守卫读错配置/统一真源）。
  eq(TS.TOOL_GENERATION, 17, 'TOOL_GENERATION = 17（P80-S6 新增 home_game）');

console.log(`\n${failures.length ? '✗' : '✓'} test-p77-s6-tools-surface：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) { console.error(failures.slice(0, 30).join('\n')); process.exit(1); }
process.exit(0);
