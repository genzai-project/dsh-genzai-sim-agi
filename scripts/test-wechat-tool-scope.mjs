// @domain qq,prompt,config-security
// P73-S2 R5：微信工具面（wx_* / home_wechat_note / wechat profile / wechatAllowedToolFor / MCP scope=wechat /
// 守卫 wechat-tool-restrict / 预设与 patch / 包清单）——注册期过滤与执行期白名单同源。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MCP_PREFIX, WX_TOOL_NAMES, HOME_TOOL_NAMES, PROFILES, HIDE_BY_PROFILE, WECHAT_EXTRA_HIDDEN,
  WECHAT_ALLOWED_HOME_TOOL_NAMES, allowedToolFor, hiddenToolsFor, qqAllowedToolFor, wechatAllowedToolFor,
  mcpToolInScope, TOOL_GENERATION, DENY_MCP_TOOLS, DENY_HOME_TOOLS,
} from '../src/tool-scope.js';
import { buildToolsView } from '../src/tool-surface-view.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
let passed = 0;
let failed = 0;
const ok = (cond, label, extra = '') => {
  if (cond) passed += 1; else { failed += 1; console.error(`❌ ${label} ${extra}`); }
};
const eq = (a, b, label) => ok(a === b, label, `实际 ${JSON.stringify(a)} 期望 ${JSON.stringify(b)}`);

const WX_RAW = [
  'wx_status', 'wx_list_chats', 'wx_get_history', 'wx_get_chat_members', 'wx_reply', 'wx_send_message', 'wx_mark_read',
  'wx_wait_for_messages',
  'wx_get_message_images', 'wx_list_stickers', 'wx_send_sticker', 'wx_collect_sticker', 'wx_send_image', 'wx_transcribe_voice',
  'wx_send_voice', 'wx_list_moments', 'wx_like_moment', 'wx_comment_moment', 'wx_publish_moment',
];
const HOME_ALLOWED_RAW = [
  'home_character_card', 'home_inner_state', 'home_skill', 'home_subsystem', 'home_command', 'home_token', 'home_mailbox',
  'home_prompt', 'home_memory_deep', 'home_memory_access', 'home_local_text', 'home_wechat_note',
];
const HOME_DENIED_RAW = [
  'home_work_fs', 'home_skill_admin', 'home_console_say', 'home_music', 'home_mobile_send',
  'home_pet', 'home_eye', 'home_qq_note', 'home_language_mode',
];

// ── 1. 名单本身 ──────────────────────────────────────────────────────────────
{
  eq(WX_TOOL_NAMES.length, 19, 'WX_TOOL_NAMES 19 个 wx_*（P74-S5 R14 新增 wx_wait_for_messages；+ home_wechat_note = 20 个工具）');
  eq(WX_TOOL_NAMES.map((n) => n.slice(MCP_PREFIX.length)).join(','), WX_RAW.join(','), 'WX_TOOL_NAMES 逐名与计划一致');
  ok(WX_TOOL_NAMES.every((n) => n.startsWith('mcp__genzai__wx_')), 'wx_* 全名前缀 mcp__genzai__');
  ok(HOME_TOOL_NAMES.includes('mcp__genzai__home_wechat_note'), 'HOME_TOOL_NAMES 加入 home_wechat_note');
eq(HOME_TOOL_NAMES.length, 23, 'HOME_TOOL_NAMES 23 个（P80-S6 第七子系统「游戏」新增 home_game；上代 22 为 P76-S2 home_capability）');
  eq(WECHAT_ALLOWED_HOME_TOOL_NAMES.map((n) => n.slice(MCP_PREFIX.length)).join(','), HOME_ALLOWED_RAW.join(','), '微信允许的 home_* 12 个（R4 加 home_memory_access）');
eq(PROFILES.length, 9, 'PROFILES 9 个（P80-S6 新增 game；含 wechat）');
  ok(PROFILES.includes('wechat'), 'PROFILES 含 wechat');
eq(TOOL_GENERATION, 17, 'P80-S6 工具面：代际 16→17（第七子系统「游戏」新增 home_game + 独立 mcp__game__*）');
}

// ── 2. 每个 profile 对 wx_* 与 home_wechat_note 的隐藏/允许 ──────────────────
{
  for (const profile of PROFILES) {
    for (const name of WX_TOOL_NAMES) {
      eq(allowedToolFor(profile, name), profile === 'wechat', `${profile}: allowedToolFor ${name.slice(MCP_PREFIX.length)}`);
      eq(hiddenToolsFor(profile).includes(name), profile !== 'wechat', `${profile}: hiddenToolsFor ${name.slice(MCP_PREFIX.length)}`);
    }
    const note = 'mcp__genzai__home_wechat_note';
    eq(allowedToolFor(profile, note), profile === 'main' || profile === 'wechat', `${profile}: home_wechat_note 只给 main/wechat`);
    eq(hiddenToolsFor(profile).includes(note), !(profile === 'main' || profile === 'wechat'), `${profile}: home_wechat_note 隐藏`);
    const contradictory = hiddenToolsFor(profile).filter((n) => allowedToolFor(profile, n));
    eq(contradictory.length, 0, `${profile}: 隐藏名单不含自己放行的工具`);
  }
  for (const name of WX_TOOL_NAMES) {
    eq(qqAllowedToolFor(name), false, `QQ 白名单拒绝 ${name.slice(MCP_PREFIX.length)}`);
    eq(DENY_MCP_TOOLS.includes(name), true, 'QQ DENY_MCP_TOOLS 含 wx_*');
  }
  eq(qqAllowedToolFor('mcp__genzai__home_wechat_note'), false, 'QQ 白名单拒绝 home_wechat_note');
  ok(DENY_HOME_TOOLS.includes('mcp__genzai__home_wechat_note'), 'QQ DENY_HOME_TOOLS 含 home_wechat_note');
  eq(qqAllowedToolFor('mcp__genzai__qq_read'), true, 'QQ 仍放行 qq_read');
  eq(allowedToolFor('main', 'mcp__genzai__home_qq_note'), true, '主循环仍放行 home_qq_note');
  eq(allowedToolFor('main', 'mcp__genzai__home_wechat_note'), true, '主循环放行 home_wechat_note（S5 注册后可读写跨 key 小抄）');
}

// ── 3. wechatAllowedToolFor：白名单精确、其它一律拒 ──────────────────────────
{
  for (const raw of [...WX_RAW.map((n) => `${MCP_PREFIX}${n}`), ...HOME_ALLOWED_RAW.map((n) => `${MCP_PREFIX}${n}`),
    'mcp__genzai__web_search', 'mcp__genzai__web_fetch']) {
    eq(wechatAllowedToolFor(raw), true, `微信白名单放行 ${raw}`);
  }
  for (const raw of ['ask_user_question', 'todo_write', 'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache']) {
    eq(wechatAllowedToolFor(raw), false, `P74-R22：微信白名单拒绝 ${raw}`);
  }
  const deny = [
    ...['qq_status', 'qq_read', 'qq_reply', 'qq_send_message', 'qq_send_group_message', 'qq_memory_append', 'qq_gateway_status'].map((n) => `${MCP_PREFIX}${n}`),
    'mcp__genzai__bili_cli', 'mcp__genzai__video_cli',
    ...HOME_DENIED_RAW.map((n) => `${MCP_PREFIX}${n}`),
    'pwsh', 'bash', 'read', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'str_replace_editor',
    'load_workspace_dependencies', 'working_directory', 'office_open', 'office_edit', 'document_render', 'document_convert',
    'cua_run_code', 'cua', 'mcp__paint__paint_image', 'mcp__paint__paint_status', 'subagent', 'workflow', 'schedule_create',
    'plugin_manager', 'cordis_inspect', 'skill', 'present', 'job_list', 'create_goal', 'mcp__other__x', '', null, undefined,
  ];
  for (const raw of deny) eq(wechatAllowedToolFor(raw), false, `微信白名单拒绝 ${String(raw)}`);
  ok(!wechatAllowedToolFor('wx_reply'), '短名（不带 mcp__ 前缀）不直接放行；调用方必须传全名');
  eq(wechatAllowedToolFor('mcp__genzai__qq_read'), false, '没有 qq_*');
  eq(wechatAllowedToolFor('mcp__genzai__qq_send_message'), false, '没有 qq.send / qq_send_message');
  eq(wechatAllowedToolFor('mcp__genzai__home_qq_note'), false, '没有 home_qq_note');
  eq(wechatAllowedToolFor('mcp__genzai__home_language_mode'), false, '没有语言模式（LANGUAGE_MODE_PLATFORMS 不加微信）');
  ok(WECHAT_EXTRA_HIDDEN.every((n) => wechatAllowedToolFor(n) === false), 'WECHAT_EXTRA_HIDDEN 每项都不在微信白名单');
  eq(JSON.stringify(HIDE_BY_PROFILE.wechat), JSON.stringify(WECHAT_EXTRA_HIDDEN), 'HIDE_BY_PROFILE.wechat = WECHAT_EXTRA_HIDDEN');
  for (const raw of [...HOME_DENIED_RAW.map((n) => `${MCP_PREFIX}${n}`), 'pwsh', 'read', 'office_open', 'cua_run_code',
    'mcp__genzai__qq_read', 'mcp__genzai__bili_cli', 'mcp__genzai__video_cli', 'working_directory']) {
    ok(HIDE_BY_PROFILE.wechat.includes(raw), `微信隐藏名单含 ${raw}`);
  }
}

// ── 4. MCP 注册期 scope=wechat（mcpToolInScope 是 src/mcp-snowluma-safe.js 的 toolInScope 真源）──
{
  const mcpSource = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
  ok(mcpSource.includes('mcpRegistrationDecision({ scope: TOOL_SCOPE, rawName: name, config: cfg, toolProfile: TOOL_PROFILE })')
    && mcpSource.includes("from './tool-surface-runtime.js'") && !mcpSource.includes('const TOOL_CONFIG_FLAGS = {'),
    'P77-S6：MCP 注册包装器走共享求值函数 mcpRegistrationDecision（静态名单 + 能力层 + 开关映射同源，旧本地表已退役）');
  eq(mcpToolInScope('', 'mcp__genzai__qq_read'), true, '空 scope 不过滤');
  eq(mcpToolInScope('wechat', 'wx_status'), true, 'wechat scope：短名 wx_status 解析成全名后放行（S4 注册后可见）');
  eq(mcpToolInScope('wechat', 'mcp__genzai__wx_reply'), true, 'wechat scope：全名 wx_reply 放行');
  eq(mcpToolInScope('wechat', 'home_wechat_note'), true, 'wechat scope：home_wechat_note 放行');
  eq(mcpToolInScope('wechat', 'home_inner_state'), true, 'wechat scope：home_inner_state 放行');
  eq(mcpToolInScope('wechat', 'web_search'), true, 'wechat scope：web_search 放行');
  eq(mcpToolInScope('wechat', 'ask_user_question'), false, 'P74-R22：wechat scope 不注册/不放行弹窗提问（短名加 MCP 前缀后静态白名单也拒）');
  for (const name of ['qq_status', 'qq_read', 'qq_reply', 'qq_send_message', 'qq_memory_append', 'home_qq_note', 'home_language_mode',
    'home_work_fs', 'home_skill_admin', 'home_console_say', 'home_music', 'home_mobile_send', 'home_pet',
    'home_eye', 'bili_cli', 'video_cli', 'qq_gateway_status', 'pwsh', 'read', 'working_directory', 'office_open', 'cua_run_code']) {
    eq(mcpToolInScope('wechat', name), false, `wechat scope 不注册/不误放 ${name}`);
  }
  eq(mcpToolInScope('qq', 'mcp__genzai__wx_status'), false, 'qq scope 拒绝 wx_status');
  eq(mcpToolInScope('qq', 'home_wechat_note'), false, 'qq scope 拒绝 home_wechat_note');
  eq(mcpToolInScope('qq', 'qq_read'), true, 'qq scope 仍放行 qq_read');
  eq(mcpToolInScope('main', 'wx_status'), false, 'main scope 拒绝 wx_status');
  eq(mcpToolInScope('main', 'home_wechat_note'), true, 'main scope 放行 home_wechat_note（S5 注册后）');
  for (const profile of ['bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    eq(mcpToolInScope(profile, 'wx_status'), false, `${profile} scope 拒绝 wx_status`);
    eq(mcpToolInScope(profile, 'home_wechat_note'), false, `${profile} scope 拒绝 home_wechat_note`);
  }
  eq(allowedToolFor('wechat', 'mcp__genzai__wx_reply'), true, 'allowedToolFor(wechat) 与 wechatAllowedToolFor 同源（放行）');
  eq(allowedToolFor('wechat', 'mcp__genzai__qq_read'), false, 'allowedToolFor(wechat) 与 wechatAllowedToolFor 同源（拒）');
}

// ── 5. 守卫 wechat-tool-restrict：schema 隐藏 + 执行期 fail-closed ───────────
{
  const guardMod = await import(pathToFileURL(path.join(PLUGIN, 'wechat-tool-restrict.mjs')).href);
  eq(guardMod.name, 'wechat-tool-restrict', 'guards export name');
  assert.deepEqual(guardMod.inject, ['tools'], 'guards inject=[tools]');
  const denied = new Set();
  let guardFn = null;
  const ctx = {
    tools: { restrict({ deny = [] } = {}) { for (const n of deny) denied.add(n); return () => {}; }, guard(fn) { guardFn = fn; } },
    on() { return () => {}; },
  };
  guardMod.apply(ctx);
  ok(typeof guardFn === 'function', '守卫注册了执行期 guard');
  for (const name of ['pwsh', 'read', 'write', 'apply_patch', 'mcp__genzai__qq_read', 'mcp__genzai__qq_send_message',
    'mcp__genzai__bili_cli', 'mcp__genzai__video_cli', 'office_open', 'document_render', 'cua_run_code', 'working_directory',
    'mcp__genzai__home_work_fs', 'mcp__genzai__home_qq_note', 'mcp__genzai__home_language_mode', 'mcp__genzai__home_console_say',
    'mcp__genzai__home_skill_admin']) {
    ok(denied.has(name), `守卫 schema 隐藏 ${name}`);
    ok(typeof guardFn({ name }) === 'string', `守卫执行期拒绝 ${name}`);
  }
  // P77-S6：守卫改为读 bridge.json 的同一份已保存配置后，能力层与出厂默认一致：
  // 语音转写/发语音/朋友圈发布默认关（隐藏）；朋友圈读取/手动赞/手动评论默认开（放行，与 MCP 注册期一致）。
  const OPTIONAL_OFF = ['wx_transcribe_voice', 'wx_send_voice', 'wx_publish_moment'].map((n) => `${MCP_PREFIX}${n}`);
  const MOMENTS_DEFAULT_ON = ['wx_list_moments', 'wx_like_moment', 'wx_comment_moment'].map((n) => `${MCP_PREFIX}${n}`);
  for (const name of [...OPTIONAL_OFF, 'ask_user_question', 'todo_write', 'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache']) {
    ok(denied.has(name), `P74-R22：守卫 schema 隐藏 ${name}`);
    ok(typeof guardFn({ name }) === 'string', `P74-R22：守卫执行期拒绝 ${name}`);
  }
  for (const name of [...WX_RAW.map((n) => `${MCP_PREFIX}${n}`).filter((n) => !OPTIONAL_OFF.includes(n)),
    ...HOME_ALLOWED_RAW.map((n) => `${MCP_PREFIX}${n}`), 'mcp__genzai__web_search', 'mcp__genzai__web_fetch', 'read_image']) {
    // read_image 是本地工具，绝不能被放行；单独排除防写错名单。
    if (name === 'read_image') continue;
    ok(!denied.has(name), `守卫 schema 不隐藏 ${name}`);
    eq(guardFn({ name }), undefined, `守卫执行期放行 ${name}`);
  }
  for (const name of MOMENTS_DEFAULT_ON) {
    ok(!denied.has(name), `P77-S6：默认配置下守卫 schema 不隐藏 ${name}（朋友圈读取/手动赞/手动评论默认开）`);
    eq(guardFn({ name }), undefined, `P77-S6：默认配置下守卫放行 ${name}（与 MCP 注册期同源）`);
  }
  ok(typeof guardFn({ name: 'read_image' }) === 'string' && denied.has('read_image'), '守卫拒绝并隐藏本地 read_image');
  for (const name of ['', null, undefined, 'mcp__other__x', 'dev_future_unknown_tool', 'mcp__genzai__wx_unknown']) {
    ok(typeof guardFn({ name }) === 'string', `守卫 fail-closed 拒绝未知/非法名 ${String(name)}`);
  }
  // 影子 profile：genzai-tool-restrict 用 { profile:'wechat' } 时同源（同一 HIDE_BY_PROFILE / allowedToolFor）。
  ok(HIDE_BY_PROFILE.wechat.length > 50, 'wechat 隐藏名单覆盖各工具家族');
}

// ── 6. 预设 / patch / 包清单 / 指纹 ──────────────────────────────────────────
{
  const dir = path.join(ROOT, 'dsh', 'agent-presets', 'genzai-wechat');
  for (const f of ['preset.yml', 'agent.cordis.yml', 'wechat-tool-restrict.mjs']) {
    ok(fs.existsSync(path.join(dir, f)), `预设文件存在 ${f}`);
  }
  const presetYml = fs.readFileSync(path.join(dir, 'preset.yml'), 'utf8');
  ok(presetYml.includes('name: GENZAI-微信') && presetYml.includes('order: 12'), 'preset.yml：GENZAI-微信 / order 12');
  const yml = fs.readFileSync(path.join(dir, 'agent.cordis.yml'), 'utf8');
  ok(yml.includes('GENZAI_TOOL_SCOPE: wechat'), 'agent.cordis.yml：GENZAI_TOOL_SCOPE: wechat');
  ok(yml.includes("'src', 'mcp-snowluma-safe.js'") || yml.includes("'src', 'mcp-snowluma-safe.js'"), 'agent.cordis.yml：mcp-genzai 指向 src/mcp-snowluma-safe.js');
  ok(yml.includes('id: wechat-tool-restrict') && yml.includes('name: ./wechat-tool-restrict.mjs'), 'agent.cordis.yml：挂 wechat-tool-restrict 守卫');
  ok(yml.includes('serverName: genzai') && yml.includes("id: mcp-genzai"), 'agent.cordis.yml：serverName=genzai / 行 id=mcp-genzai');
  ok(yml.includes('我是 GENZAI 的微信面') && yml.includes('{{model}}'), 'persona prefix 说明微信面身份');
  ok(!yml.includes('qq-tool-restrict'), '微信预设不挂 qq-tool-restrict');
  const shim = fs.readFileSync(path.join(dir, 'wechat-tool-restrict.mjs'), 'utf8');
  ok(shim.includes("export * from '../../../plugins/dsh-genzai-sim-agi/wechat-tool-restrict.mjs'"), '预设目录守卫是对 bundle 权威实现的 re-export 壳');
  const patchFile = path.join(PLUGIN, 'presets', 'genzai-wechat.patch.yml');
  ok(fs.existsSync(patchFile), '生成的 patch 存在 presets/genzai-wechat.patch.yml');
  const patch = fs.readFileSync(patchFile, 'utf8');
  ok(patch.includes('id: genzai-wechat') && patch.includes('dsh-genzai-sim-agi/wechat-tool-restrict.mjs')
    && patch.includes('GENZAI_TOOL_SCOPE: wechat'), 'patch 含 preset id / 守卫裸说明符 / wechat scope');
  ok(!patch.includes('./wechat-tool-restrict.mjs'), 'patch 里没有相对守卫路径（0.1.7 会按 profile 目录解析）');
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'));
  eq(pkg.exports['./wechat-tool-restrict.mjs'], './wechat-tool-restrict.mjs', 'package.json exports 含 wechat-tool-restrict');
  ok(pkg.files.includes('wechat-tool-restrict.mjs'), 'package.json files 含 wechat-tool-restrict.mjs');
  ok(pkg.dsh.bundle.patch.includes('./presets/genzai-wechat.patch.yml'), 'package.json bundle.patch 含 genzai-wechat.patch.yml');
  ok(pkg.dsh.bundle.patch.indexOf('./presets/genzai-wechat.patch.yml') === pkg.dsh.bundle.patch.indexOf('./presets/qq-chat-v2.patch.yml') + 1,
    'bundle.patch 顺序：微信紧跟 QQ');
  // build 脚本：PRESETS 含 genzai-wechat，--check 无漂移。
  const builder = await import(pathToFileURL(path.join(ROOT, 'scripts/build-agent-preset-patches.mjs')).href);
  ok(builder.PRESETS.includes('genzai-wechat'), 'build-agent-preset-patches PRESETS 含 genzai-wechat');
  ok(builder.PRESETS.indexOf('genzai-wechat') === builder.PRESETS.indexOf('qq-chat-v2') + 1, 'PRESETS 顺序：微信紧跟 QQ');
  eq(builder.requiredGuardFor('genzai-wechat'), 'wechat-tool-restrict', 'requiredGuardFor(genzai-wechat)');
  eq(builder.guardSpecifierFor('genzai-wechat'), 'dsh-genzai-sim-agi/wechat-tool-restrict.mjs', 'guardSpecifierFor(genzai-wechat)');
  eq(builder.requiredGuardFor('qq-chat-v2'), 'qq-tool-restrict', 'QQ 守卫映射不变');
  eq(builder.requiredGuardFor('genzai-main'), 'genzai-tool-restrict', 'genzai-* 守卫映射不变');
  const built = builder.buildPatches({ check: true, log: () => {} });
  const wxBuilt = built.find((r) => r.file.endsWith('genzai-wechat.patch.yml'));
  ok(wxBuilt && wxBuilt.changed === false, '微信 patch 与源逐字一致（--check）');
}

// ── 7. 控制台工具页只读视图：wechat profile 可见 31 个 ───────────────────────
{
  const view = buildToolsView();
  const wx = view.profiles.find((p) => p.id === 'wechat');
  ok(Boolean(wx), '工具页含 wechat profile');
  eq(wx.label, '微信', '工具页 wechat 标签');
  eq(wx.count, 30, 'P77-S6：wechat 按已保存默认配置预演将拿到 30 个（静态 33 − 默认关的 2 个语音 + 1 个朋友圈发布）');
  ok(wx.tools.every((t) => WX_TOOL_NAMES.includes(t.full) || WECHAT_ALLOWED_HOME_TOOL_NAMES.includes(t.full) || t.full.startsWith(`${MCP_PREFIX}web_`)),
    'wechat 可见工具只来自 wx_*/受限 home_*/只读 web');
  ok(wx.tools.some((t) => t.name === 'wx_reply') && wx.tools.some((t) => t.name === 'home_wechat_note'), 'wechat 可见 wx_reply 与 home_wechat_note');
  ok(!wx.tools.some((t) => t.name.startsWith('qq_') || t.name === 'home_qq_note' || t.name === 'home_work_fs' || t.name === 'home_language_mode'),
    'wechat 看不到 qq_*/home_qq_note/home_work_fs/home_language_mode');
  const main = view.profiles.find((p) => p.id === 'main');
  ok(main.tools.some((t) => t.name === 'home_wechat_note'), 'main 可见 home_wechat_note');
  const qq = view.profiles.find((p) => p.id === 'qq');
  ok(!qq.tools.some((t) => t.name.startsWith('wx_') || t.name === 'home_wechat_note'), 'QQ 看不到 wx_* 与 home_wechat_note');
  // 顺序口径：工具页按 PROFILES 顺序列，QQ 紧跟 main（P74-S7 加微信时定的）。P80-S6 起 PROFILES 含 game，
  // 所以期望值从 PROFILES 派生，不再手写一串（否则每加一个 profile 都要改这里）。
  const expectedProfileOrder = ['main', 'qq', ...PROFILES.filter((id) => id !== 'main')].join(',');
  ok(view.profiles.map((p) => p.id).join(',') === expectedProfileOrder, `工具页 profile 顺序稳定（QQ 紧跟 main，其余按 PROFILES：${expectedProfileOrder}）`);
}

if (failed) {
  console.error(`\n❌ test-wechat-tool-scope 失败 ${failed} 项（通过 ${passed}）`);
  process.exit(1);
}
console.log(`\n✅ test-wechat-tool-scope 通过（${passed} 项断言）`);
