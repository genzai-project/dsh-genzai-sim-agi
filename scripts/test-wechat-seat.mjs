// @domain config-security,bridge
// P73-S2 R3：第六面（微信）系统接线契约。
// 钉住：catalog 六项与字段；subsystems.wechat 默认关/归一/回收阈值；能力矩阵（无 qq.send/无本地工具/有自己的位）；
// 命令 target=wechat 与回写；信箱；交接槽位；registry 解析微信会话键；工作区/路由/凭据引用/预设指纹；手机端不扩。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUBSYSTEM_CATALOG, SUBSYSTEM_IDS, SUBSYSTEM_LABELS, DEPENDENT_IDS, DISPATCHER_IDS, WRITEBACK_IDS,
  subsystemDef,
} from '../src/subsystems/catalog.js';
import {
  DEFAULT_KERNEL_CONFIG, DEFAULT_SUBSYSTEMS_CONFIG, normalizeKernelConfig, normalizeSubsystemsConfig,
  subsystemEnabled, subsystemMode, subsystemStartDecision, spineEnabledFor,
} from '../src/subsystems/config.js';
import {
  SUBSYSTEM_DEFS, sessionKeyFor, parseSubsystemKey, isSubsystemToolKey, subsystemWorkspacePath, formatSessionTitle,
} from '../src/subsystems/registry.js';
import {
  CAPABILITIES, CAPABILITY_MATRIX, capabilitiesFor, can, requireCapability,
} from '../src/subsystems/capabilities.js';
import {
  COMMAND_TARGETS, COMMAND_TRANSITIONS, reclaimThresholds, reclaimDecision, createCommand, dispatchCommand,
  updateCommand, readCommands,
} from '../src/subsystems/commands.js';
import { sendMailbox, listMailbox, mailboxPath } from '../src/subsystems/mailbox.js';
import { patchDesired, readDesired, readSubsystemState } from '../src/subsystems/state.js';
import {
  patchDesiredHandoff, readDesiredHandoff, clearDesiredHandoff,
} from '../src/subsystems/state.js';
import {
  SUBSYSTEM_ROUTE_IDS, credentialRefFor, providerIdFor,
} from '../src/dsh-provider-routes.js';
import { readPresetFingerprints, presetFingerprint } from '../src/preset-fingerprint.js';
import { SUBSYSTEM_IDS as MOBILE_SUBSYSTEM_IDS } from '../src/mobile/policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { passed += 1; } else { failed += 1; console.error(`❌ ${label} ${extra}`); }
};
const eq = (a, b, label) => ok(a === b, label, `实际 ${JSON.stringify(a)} 期望 ${JSON.stringify(b)}`);

// ── 1. catalog：六项，按 main/qq/wechat/bili/work/paint ────────────────────
{
  eq(SUBSYSTEM_CATALOG.length, 7, 'catalog 七项（P80-S6 加游戏；微信仍是第六面）');
  eq(SUBSYSTEM_IDS.join(','), 'main,qq,wechat,bili,work,paint,game', 'catalog 顺序（微信紧跟 QQ；P80-S6 末尾加游戏）');
  eq(Object.keys(SUBSYSTEM_LABELS).join(','), SUBSYSTEM_IDS.join(','), 'labels 与 ids 同源');
  eq(DEPENDENT_IDS.join(','), 'qq,wechat,bili,work,paint,game', '微信 dependent=true（游戏同样依赖主循环，P80-S6）');
  eq(DISPATCHER_IDS.join(','), 'main,qq,wechat,bili,work', '微信 dispatch=true');
  eq(WRITEBACK_IDS.join(','), 'qq,wechat,bili,work,paint', '微信 writeback=true');
  const wx = subsystemDef('wechat');
  assert.ok(wx, 'subsystemDef(wechat) 存在');
  eq(wx.label, '微信', 'label=微信');
  eq(wx.icon, '✉', 'icon=✉');
  eq(wx.kind, 'wechat', 'kind=wechat');
  eq(wx.dependent, true, 'dependent');
  eq(wx.dispatch, true, 'dispatch');
  eq(wx.writeback, true, 'writeback');
  eq(wx.persistent, true, 'persistent');
  eq(wx.sessionKey, 'wechat', 'sessionKey=wechat');
  eq(wx.preset, 'genzai-wechat', 'preset=genzai-wechat');
  eq(wx.workspaceDirName, 'wechat-agents', 'workspaceDirName=wechat-agents');
  eq(wx.workspaceTitle, 'GENZAI-微信', 'workspaceTitle=GENZAI-微信');
  ok(typeof wx.description === 'string' && wx.description.length >= 8 && wx.description.includes('微信'), 'description 是中文大白话');
  ok(Object.isFrozen(wx), 'catalog 条目冻结');
}

// ── 2. registry：会话键解析 / 工作区 / 预设 ────────────────────────────────
{
  eq(sessionKeyFor('wechat'), 'wechat', 'sessionKeyFor(wechat)');
  const g = parseSubsystemKey('wechat:wxid_bot_fixture:group:10001@chatroom');
  ok(g && g.id === 'wechat' && g.kind === 'wechat' && g.taskId === '', '解析微信群会话键 → wechat');
  const p = parseSubsystemKey('wechat:wxid_bot_fixture:private:wxid_friend_fixture');
  ok(p && p.id === 'wechat' && p.kind === 'wechat', '解析微信私聊会话键 → wechat');
  eq(isSubsystemToolKey(p.key), false, '微信会话键不是 subsystem 工具 key');
  eq(parseSubsystemKey('subsystem:wechat'), null, '不接受 subsystem:wechat');
  eq(parseSubsystemKey('wechat:bad'), null, '非法微信键 null');
  ok(subsystemWorkspacePath('C:/proj', 'wechat').replaceAll('\\', '/').endsWith('/state/wechat-agents'), 'canonical 工作区 state/wechat-agents');
  eq(SUBSYSTEM_DEFS.wechat.workspaceTitle, 'GENZAI-微信', 'registry 标题 GENZAI-微信');
  ok(/^\S+ · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(formatSessionTitle('小鲸鱼', Date.UTC(2026, 11, 18, 1, 2, 3))), '会话标题仍是 角色名+时间');
}

// ── 3. subsystems.wechat 默认值 / 归一 / 三态 / 内核脊梁面 ──────────────────
{
  const d = DEFAULT_SUBSYSTEMS_CONFIG.wechat;
  ok(d && typeof d === 'object', 'DEFAULT_SUBSYSTEMS_CONFIG.wechat 存在');
  eq(d.enabled, false, '默认 enabled=false');
  eq(d.mode, 'off', '默认 mode=off');
  eq(d.model, '', '默认 model 空');
  eq(d.effort, '', '默认 effort 空');
  eq(d.preset, 'genzai-wechat', '默认 preset=genzai-wechat');
  eq(d.maxWakeChars, 60000, '默认 maxWakeChars=60000（参考 QQ）');
  eq(d.contextBudgetTokens, 300000, '默认 contextBudgetTokens=300000');
  eq(d.forceAtTokens, 350000, '默认 forceAtTokens=350000');
  eq(d.handoffEnabled, true, '默认 handoffEnabled=true');
  ok(Object.isFrozen(DEFAULT_SUBSYSTEMS_CONFIG.wechat), '默认 wechat 冻结');

  const empty = normalizeSubsystemsConfig(null);
  eq(empty.wechat.enabled, false, '缺省归一 enabled=false');
  eq(empty.wechat.mode, 'off', '缺省归一 mode=off');
  eq(empty.wechat.preset, 'genzai-wechat', '缺省归一 preset');
  eq(empty.main.enabled, false, '只有微信缺省时主循环不被拉起');
  eq(subsystemEnabled({}, 'wechat'), false, 'subsystemEnabled 缺省 false');
  eq(subsystemMode({}, 'wechat'), 'off', 'subsystemMode 缺省 off');
  eq(subsystemStartDecision({}, 'wechat').code, 'SUBSYSTEM_SWITCH_OFF', 'off 时 start 被闸门拒');

  // 脏值
  const dirty = normalizeSubsystemsConfig({
    wechat: {
      enabled: 'yes', mode: 'nonsense', model: '  deepseek-v4-pro  ', effort: 'bogus', preset: '  ', maxWakeChars: 1,
      contextBudgetTokens: 5, forceAtTokens: 1, handoffEnabled: 'no', extra: 'keep-me',
    },
  });
  eq(dirty.wechat.enabled, false, 'enabled 只认真 boolean（"yes"→false）');
  eq(dirty.wechat.mode, 'off', '脏 mode→off');
  eq(dirty.wechat.model, 'deepseek-v4-pro', 'model trim 保留');
  eq(dirty.wechat.effort, '', '脏 effort→空');
  eq(dirty.wechat.preset, 'genzai-wechat', '空 preset 回默认');
  eq(dirty.wechat.maxWakeChars, 4000, 'maxWakeChars 下限 4000');
  eq(dirty.wechat.contextBudgetTokens, 20000, 'contextBudgetTokens 下限 20000');
  eq(dirty.wechat.forceAtTokens, 20000, 'forceAtTokens 不低于预算且下限 20000');
  eq(dirty.wechat.handoffEnabled, true, 'handoffEnabled 只认真 boolean（"no"→默认 true）');
  eq(dirty.wechat.extra, 'keep-me', '未知键保留');

  const clampHi = normalizeSubsystemsConfig({ wechat: { maxWakeChars: 999999, contextBudgetTokens: 900000, forceAtTokens: 100, handoffEnabled: false } });
  eq(clampHi.wechat.maxWakeChars, 80000, 'maxWakeChars 上限 80000');
  eq(clampHi.wechat.contextBudgetTokens, 900000, 'contextBudgetTokens 可调高（≤1000000）');
  eq(clampHi.wechat.forceAtTokens, 900000, 'forceAtTokens 不低于提醒线');
  eq(clampHi.wechat.handoffEnabled, false, '显式 handoffEnabled=false 生效');

  // enabled=true → 拉起主循环 + mode always；显式 ondemand 保留
  const on = normalizeSubsystemsConfig({ wechat: { enabled: true } });
  eq(on.wechat.enabled, true, 'enabled=true 生效');
  eq(on.wechat.mode, 'always', 'enabled=true 且无 mode → always');
  eq(on.main.enabled, true, '微信开着 → 主循环强制在线');
  eq(on.main.mode, 'always', '主循环被拉起时三态至少 always');
  const onDemand = normalizeSubsystemsConfig({ wechat: { enabled: true, mode: 'ondemand' } });
  eq(onDemand.wechat.mode, 'ondemand', '显式 ondemand 保留');

  // 命令回收阈值 wechatMs
  const dr = DEFAULT_SUBSYSTEMS_CONFIG.commands.reclaim;
  eq(dr.wechatMs, 1800000, 'reclaim.wechatMs 默认 30 分钟（同 QQ）');
  eq(normalizeSubsystemsConfig(null).commands.reclaim.wechatMs, 1800000, '归一后 wechatMs 保留默认');
  eq(normalizeSubsystemsConfig({ commands: { reclaim: { wechatMs: 1 } } }).commands.reclaim.wechatMs, 60000, 'wechatMs 下限 60s');
  eq(normalizeSubsystemsConfig({ commands: { reclaim: { wechatMs: 0 } } }).commands.reclaim.wechatMs, 0, 'wechatMs=0 关闭该 target 自动回收');
  eq(normalizeSubsystemsConfig({ commands: { reclaim: { wechatMs: 999999999 } } }).commands.reclaim.wechatMs, 604800000, 'wechatMs 上限 7 天');
  eq(normalizeSubsystemsConfig({ commands: { reclaim: { wechatMs: 'x' } } }).commands.reclaim.wechatMs, 1800000, 'wechatMs 脏值回默认');

  // 内核脊梁面：默认含 wechat；非法面过滤；显式列表保留主人选择
  ok(DEFAULT_KERNEL_CONFIG.spinePlatforms.includes('wechat'), '默认 spinePlatforms 含 wechat');
  eq(DEFAULT_KERNEL_CONFIG.spinePlatforms.join(','), 'main,qq,wechat,bili,paint,work,game', '默认脊梁面顺序（P80-S6 末尾加游戏）');
  ok(normalizeKernelConfig({ spinePlatforms: ['main', 'wechat', 'nope', 'wechat'] }).spinePlatforms.join(',') === 'main,wechat', 'spinePlatforms 去重并过滤未知面');
  eq(spineEnabledFor({ kernel: { spinePrompt: true, spinePlatforms: ['main'] } }, 'wechat'), false, '显式只开 main 时 wechat 不走脊梁');
  eq(spineEnabledFor({}, 'wechat'), true, '缺省时 wechat 启用脊梁布局');
  eq(normalizeKernelConfig(null).spinePlatforms.length, 7, '脊梁面 7 个（P80-S6 加游戏）');
}

// ── 4. 能力矩阵：微信面拿 QQ 同档只读+申请，有自己的位，没有 qq.send/本地工具 ──
{
  const wx = capabilitiesFor({ id: 'wechat' });
  const mustHave = [
    'inner.read', 'inner.request', 'card.read', 'card.request',
    'memory.read.scoped', 'memory.write', 'skill.read.scoped', 'skill.request',
    'command.update', 'command.ask', 'mailbox.send', 'mailbox.read',
    'subsystem.status', 'subsystem.request', 'work.request', 'approval.submit', 'subsystem.handoff',
    'wechat.read', 'wechat.send',
  ];
  for (const cap of mustHave) ok(wx.has(cap), `微信能力有 ${cap}`);
  const mustNot = [
    'inner.write', 'card.write', 'memory.read.all', 'memory.read.archive', 'memory.access.review',
    'skill.read.all', 'skill.write', 'skill.grant', 'skill.manage',
    'command.create', 'command.cancel', 'command.approve',
    'mailbox.read.all', 'subsystem.start', 'subsystem.stop', 'subsystem.takeover',
    'work.execute', 'qq.send', 'language.read',
  ];
  for (const cap of mustNot) ok(!wx.has(cap), `微信能力无 ${cap}`);
  ok(CAPABILITIES.WECHAT_READ === 'wechat.read' && CAPABILITIES.WECHAT_SEND === 'wechat.send', 'capabilities 常量有 wechat.read/wechat.send');
  ok(!CAPABILITY_MATRIX.qq.includes(CAPABILITIES.WECHAT_SEND), 'QQ 没有 wechat.send');
  ok(!CAPABILITY_MATRIX.main.includes(CAPABILITIES.WECHAT_SEND), '主循环矩阵不含 wechat.send（它用 home_command 派单）');
  ok(!CAPABILITY_MATRIX.wechat.includes(CAPABILITIES.QQ_SEND), '微信没有 qq.send');
  ok(capabilitiesFor({ id: 'owner' }).has(CAPABILITIES.WECHAT_SEND), '主人仍有全部能力（含 wechat.send）');
  eq(can({ id: 'wechat' }, 'wechat.send'), true, 'can(wechat, wechat.send)');
  eq(can({ id: 'qq' }, 'wechat.send'), false, 'can(qq, wechat.send) false');
  eq(can({ id: 'work' }, 'wechat.send'), false, 'can(work, wechat.send) false');
  const denied = requireCapability({ id: 'wechat' }, 'qq.send');
  eq(denied.ok, false, 'requireCapability 微信拿 qq.send 被拒');
  eq(denied.status, 403, '拒绝是 403');
  eq(denied.code, 'SUBSYSTEM_CAPABILITY', '拒绝码');
}

// ── 5. 命令：target=wechat、可派、可回写、回收阈值 ───────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-wechat-seat-'));
try {
  const chDir = path.join(tmp, 'character');
  fs.mkdirSync(chDir, { recursive: true });
  ok(COMMAND_TARGETS.includes('wechat'), 'COMMAND_TARGETS 含 wechat');
  ok(COMMAND_TRANSITIONS.running.done.includes('wechat'), 'running→done 允许 wechat（WRITEBACK_IDS 派生）');
  ok(COMMAND_TRANSITIONS.running.failed.includes('wechat'), 'running→failed 允许 wechat');
  ok(!COMMAND_TRANSITIONS.running.done.includes('main'), 'main 仍不能回写 done');

  const created = createCommand(chDir, { target: 'wechat', kind: 'task', goal: '给主人回一条微信', risk: 'R0' }, { by: 'main', characterId: 'c1' });
  ok(created.ok === true && created.command.target === 'wechat' && created.command.state === 'draft', '创建 target=wechat 命令为 draft');
  const id = created.command.id;
  const dispatched = dispatchCommand(chDir, id, { by: 'main' });
  ok(dispatched.ok === true && dispatched.command.state === 'planned', '主循环可派微信命令 draft→planned');
  const started = updateCommand(chDir, id, { state: 'running' }, { by: 'system' });
  ok(started.ok === true && started.command.state === 'running', '系统开始 running');
  const written = updateCommand(chDir, id, { state: 'done', result: { ok: true, summary: '已由微信面发出' } }, { by: 'wechat' });
  ok(written.ok === true && written.command.state === 'done', '微信面可回写自己的 running 命令 done');
  ok(readCommands(chDir).items.some((item) => item.id === id && item.target === 'wechat' && item.state === 'done'), '回写落盘');
  // 微信不能建单（能力面）：命令层 by=wechat 创建仍由路由层能力 matrix 挡；这里只钉矩阵。
  ok(!can({ id: 'wechat' }, 'command.create'), '微信矩阵无 command.create');

  const th = reclaimThresholds(null);
  eq(th.targets.wechat, 1800000, 'reclaimThresholds.targets.wechat=30min');
  eq(th.thresholdFor('wechat'), 1800000, 'thresholdFor(wechat)');
  eq(reclaimThresholds({ subsystems: { commands: { reclaim: { wechatMs: 120000 } } } }).thresholdFor('wechat'), 120000, '配置可改 wechatMs');
  eq(reclaimThresholds({ wechatMs: 90000 }).thresholdFor('wechat'), 90000, '直接传 reclaim 块（含 wechatMs）也认');
  const t0 = Date.parse('2026-12-18T00:00:00Z');
  const stale = { target: 'wechat', state: 'running', createdAt: new Date(t0 - 3600000).toISOString(), updatedAt: new Date(t0 - 3600000).toISOString(), lastHeartbeatAt: '', result: { ok: true, summary: 'x' } };
  ok(reclaimDecision(stale, { now: t0, config: null }).reclaimable === true, '30 分钟后有结果的微信 running 单可回收');
  const fresh = { ...stale, createdAt: new Date(t0 - 600000).toISOString(), updatedAt: new Date(t0 - 600000).toISOString() };
  ok(reclaimDecision(fresh, { now: t0, config: null }).reclaimable === false, '10 分钟时不可回收');
  ok(reclaimDecision(stale, { now: t0, thresholds: { thresholdFor: (t) => (t === 'wechat' ? 0 : 0) } }).reclaimable === false, '阈值 0 = 永不自动回收');

  // ── 6. 信箱：wechat 是参与者 ──────────────────────────────────────────────
  const sent = sendMailbox(chDir, { from: 'wechat', to: 'main', kind: 'note', text: '微信这边收到一条新消息' });
  ok(sent.ok === true, 'wechat → main 可留言');
  const sent2 = sendMailbox(chDir, { from: 'qq', to: 'wechat', kind: 'question', text: '微信那边在吗' });
  ok(sent2.ok === true, 'qq → wechat 可留言');
  ok(sendMailbox(chDir, { from: 'main', to: 'wechat', text: '记一下' }).ok === true, 'main → wechat 可留言');
  ok(sendMailbox(chDir, { from: 'nope', to: 'wechat', text: 'x' }).ok === false, '未知发件人拒绝');
  ok(sendMailbox(chDir, { from: 'wechat', to: 'nope', text: 'x' }).ok === false, '未知收件人拒绝');
  ok(fs.existsSync(mailboxPath(chDir)), 'mailbox.json 落盘');
  ok(listMailbox(chDir, { to: 'wechat' }).items.length >= 2, 'wechat 收件箱可列');

  // ── 7. desired / handoff 槽位：wechat|private:... / wechat|group:... ───────
  const desired = patchDesired(chDir, 'wechat', { desired: true, by: 'main' });
  eq(desired.targets.wechat.desired, true, 'patchDesired 接受 wechat');
  const keyP = 'wechat:wxid_bot_fixture:private:wxid_friend_fixture';
  const keyG = 'wechat:wxid_bot_fixture:group:10001@chatroom';
  patchDesiredHandoff(chDir, { target: 'wechat', key: keyP, summary: '私聊聊到一半' });
  patchDesiredHandoff(chDir, { target: 'wechat', key: keyG, summary: '群里被 @ 了' });
  const state = readDesired(chDir);
  ok(state.handoffs && typeof state.handoffs === 'object', 'desired.handoffs 存在');
  eq(state.handoffs[`wechat|${keyP}`]?.summary, '私聊聊到一半', 'handoff 槽位 wechat|private');
  eq(state.handoffs[`wechat|${keyG}`]?.summary, '群里被 @ 了', 'handoff 槽位 wechat|group');
  eq(readDesiredHandoff(chDir, { target: 'wechat', key: keyP })?.summary, '私聊聊到一半', 'readDesiredHandoff 取 wechat 槽');
  eq(readDesiredHandoff(chDir, { target: 'qq', key: keyP }), null, 'wechat 槽不串到 qq');
  eq(readDesiredHandoff(chDir, { target: 'wechat', key: 'wechat:wxid_bot_fixture:private:other' }), null, '别的会话 key 隔离');
  clearDesiredHandoff(chDir, { target: 'wechat', key: keyP });
  eq(readDesiredHandoff(chDir, { target: 'wechat', key: keyP }), null, '清掉 wechat 私聊槽');
  eq(readDesiredHandoff(chDir, { target: 'wechat', key: keyG })?.summary, '群里被 @ 了', '清私聊不影响群槽');
  ok(fs.existsSync(path.join(chDir, 'subsystems', 'state.json')) || readSubsystemState(chDir, 'c1').version === 1, 'state 可读');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── 8. provider 路由 / 凭据引用 / 预设指纹 ────────────────────────────────────
{
  ok(SUBSYSTEM_ROUTE_IDS.includes('wechat'), 'SUBSYSTEM_ROUTE_IDS 来自 catalog 含 wechat');
  eq(credentialRefFor('wechat'), 'GENZAI_WECHAT_KEY', '微信凭据引用 GENZAI_WECHAT_KEY');
  eq(providerIdFor('wechat'), 'deepseek-official', 'providerIdFor(wechat)=deepseek-official（P76-FIX-S1 统一 DeepSeek，不再返回 genzai-wechat）');
  eq(providerIdFor('nope'), '', '未知系统空串');
  const fp = readPresetFingerprints(ROOT);
  const direct = presetFingerprint(path.join(ROOT, 'dsh/agent-presets/genzai-wechat/agent.cordis.yml'));
  ok(/^[a-f0-9]{24}$/.test(fp.wechat), '预设指纹返回 24 hex');
  ok(fp.wechat !== direct && fp.wechat === readPresetFingerprints(ROOT).wechat, 'P74-R22：预设指纹混入工具代际/能力面，确定性且不再等于裸文件哈希');
  ok(fp.wechat !== fp.qq && fp.qq !== '' && fp.bili !== '', '微信指纹与 QQ/B站 独立');
  // 内容变了指纹就变（临时根）
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-wechat-fp-'));
  try {
    const d = path.join(fx, 'dsh', 'agent-presets', 'genzai-wechat');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'agent.cordis.yml'), 'a: 1\n', 'utf8');
    const f1 = readPresetFingerprints(fx).wechat;
    fs.writeFileSync(path.join(d, 'agent.cordis.yml'), 'a: 2\n', 'utf8');
    const f2 = readPresetFingerprints(fx).wechat;
    ok(f1 && f2 && f1 !== f2, '微信预设内容变化 → 指纹变化（S5 用来退役旧会话）');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
}

// ── 9. 手机端第一版不扩入口 ──────────────────────────────────────────────────
{
  eq(MOBILE_SUBSYSTEM_IDS.join(','), 'main,qq,bili,work,paint', '手机端白名单仍是 5 个（不含 wechat）');
  ok(!MOBILE_SUBSYSTEM_IDS.includes('wechat'), '手机端不含 wechat');
  eq(SUBSYSTEM_IDS.includes('wechat'), true, '桌面 catalog 含 wechat（两边确实分开）');
  const mobilePolicy = fs.readFileSync(path.join(ROOT, 'src/mobile/policy.js'), 'utf8');
  ok(mobilePolicy.includes("Object.freeze(['main', 'qq', 'bili', 'work', 'paint'])"), '手机端白名单是独立硬编码（不从 catalog 派生）');
  const control = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/mobile-control.js'), 'utf8');
  ok(control.includes("from '../../../src/mobile/policy.js'") && !control.includes("from '../../../src/subsystems/catalog.js'"), '手机控制面从手机策略取白名单，不读 catalog');
  const srcUiWechat = path.join(ROOT, 'plugins/dsh-genzai-sim-agi/src-ui/09b-wechat.js');
  // P73-S7：S2 不建微信页；现在 S7 已落地（本断言按阶段更新，手机端白名单仍 5 项不含微信）。
  ok(fs.existsSync(srcUiWechat), 'S7 已建微信页 src-ui/09b-wechat.js');
  ok(!MOBILE_SUBSYSTEM_IDS.includes('wechat'), 'S7 建微信页不动手机端白名单');
}

if (failed) {
  console.error(`\n❌ test-wechat-seat 失败 ${failed} 项（通过 ${passed}）`);
  process.exit(1);
}
console.log(`\n✅ test-wechat-seat 通过（${passed} 项断言）`);
