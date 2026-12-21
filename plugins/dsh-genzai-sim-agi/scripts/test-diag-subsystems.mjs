#!/usr/bin/env node
/**
 * 诊断页六子系统 / 基础环境体检项（P77-S7 重做）：开关真值、预设/门禁/模型/工具通道/角色/命令表、
 * QQ（桥接+SnowLuma）/微信小助手/主人白名单/唤醒额度，以及 diag.ok 的 level 汇总。
 * 纯读；不探端口、不写业务文件（只在临时目录造夹具）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSubsystemChecks, summarizeDiagnostics, DIAG_GROUP_ORDER, makeDiagCheck,
} from '../lib/diag-subsystems.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-diag-sub-'));
const PRESET_IDS = [
  'genzai-main', 'qq-chat-v2', 'genzai-wechat', 'genzai-bili', 'genzai-work', 'genzai-work-safe', 'genzai-work-danger', 'genzai-paint',
];
for (const rel of [
  'dsh/agent-presets/genzai-main/agent.cordis.yml',
  'dsh/agent-presets/qq-chat-v2/agent.cordis.yml',
  'dsh/agent-presets/genzai-wechat/agent.cordis.yml',
  'dsh/agent-presets/genzai-bili/agent.cordis.yml',
  'dsh/agent-presets/genzai-work/agent.cordis.yml',
  'dsh/agent-presets/genzai-work-safe/agent.cordis.yml',
  'dsh/agent-presets/genzai-work-danger/agent.cordis.yml',
  'dsh/agent-presets/genzai-paint/agent.cordis.yml',
]) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), 'name: x\n');
}
const charDir = path.join(root, 'character');
fs.mkdirSync(path.join(charDir, 'subsystems'), { recursive: true });
const now = new Date().toISOString();
fs.writeFileSync(path.join(charDir, 'subsystems', 'commands.json'), JSON.stringify({
  version: 1, seq: 1, updatedAt: now,
  items: [{
    id: 'cmd-1', target: 'work', kind: 'task', goal: '整理', state: 'running', level: 3, risk: 'R1',
    gates: [{ id: 'g1', label: '安装', status: 'pending', at: now, by: 'work', note: '' }],
    createdAt: now, updatedAt: now,
  }],
}, null, 2));
fs.writeFileSync(path.join(charDir, 'subsystems', 'commands-archive.json'), JSON.stringify({
  version: 1, items: [{ id: 'cmd-0', state: 'done', goal: '旧的' }],
}, null, 2));

const byName = (checks, name) => checks.find((item) => item.name === name);
const SUBSYSTEM_ROWS = [
  ['主循环 子系统', '主循环'], ['QQ 子系统', 'QQ'], ['微信 子系统', '微信'],
  ['B站 子系统', 'B站'], ['工作 子系统', '工作'], ['画画 子系统', '画画'],
];
const ALL_OFF_STATUS = {
  ok: true,
  main: { running: false, starting: false, error: '' }, qq: {}, wechat: {}, bili: { running: false, error: '' },
  work: { running: false, armed: false, error: '' }, paint: { running: false, armed: false, error: '' },
};

// 1) 全关 + 没有角色 + 单用户无配置：不红；角色/门禁/命令表只是 warn；QQ 配置与外部依赖是 optional
{
  const checks = buildSubsystemChecks({ repoRoot: root, presetIds: PRESET_IDS, qqConfig: {}, bridge: { running: false }, subsystemStatus: ALL_OFF_STATUS });
  for (const [label, group] of SUBSYSTEM_ROWS) {
    const row = byName(checks, label);
    assert.ok(row, `缺少 ${label}`);
    assert.equal(row.group, group, `${label} 应归到自己的分组`);
    assert.equal(row.level, 'ok', `${label} 关闭时应算正常`);
    assert.equal(row.tone, '', `${label} 关闭时应为中性灰`);
    assert.equal(row.ok, true);
    assert.match(row.detail, /已关闭/);
  }
  assert.equal(byName(checks, 'DSH 预设文件').group, '基础环境');
  assert.equal(byName(checks, 'DSH 预设文件').level, 'ok');
  assert.equal(byName(checks, '提示词门禁').group, '基础环境');
  assert.equal(byName(checks, '提示词门禁').level, 'warn', '没有角色时门禁只能是 warn');
  assert.equal(byName(checks, '提示词门禁').tone, '', '无法确认应为中性灰');
  assert.equal(byName(checks, '当前角色').level, 'warn');
  assert.equal(byName(checks, '工作命令表').group, '工作');
  assert.equal(byName(checks, '工作命令表').level, 'warn');
  assert.equal(byName(checks, '工具通道').level, 'ok', '没开子系统时不要求桥接');
  assert.equal(byName(checks, '工具通道').tone, '', '没有要求桥接时是中性信息，不是绿通过');
  // 没开 QQ 时：主从/白名单、SnowLuma 依赖、微信小助手都只是「未配置（可选）」，不判红也不拖 warn
  for (const name of ['QQ 主人与白名单', '微信小助手']) {
    const row = byName(checks, name);
    assert.ok(row, `缺少 ${name}`);
    assert.equal(row.level, 'optional', `${name} 在未启用对应子系统时只能是 optional`);
    assert.equal(row.tone, '', `${name} optional 必须是中性`);
    assert.equal(row.ok, true);
    assert.ok(row.fix, `${name} optional 也要写怎么补`);
  }
  assert.ok(checks.every((item) => DIAG_GROUP_ORDER.includes(item.group)), '每项都必须带合法 group');
  assert.ok(checks.every((item) => ['ok', 'optional', 'warn', 'fail'].includes(item.level)), 'level 只能是四档');
  assert.ok(checks.filter((item) => item.level === 'warn' || item.level === 'fail' || item.level === 'optional').every((item) => item.fix), '非 ok 项必须有怎么补');
  const summary = summarizeDiagnostics(checks);
  assert.equal(summary.ok, true, '只有 warn/optional 时整体必须通过（warn 不拖红）');
  assert.equal(summary.counts.fail, 0);
  assert.ok(summary.counts.optional >= 2 && summary.counts.warn >= 3);
  assert.equal(summary.state.overall, 'ok');
  assert.equal(summary.state.noFailures, true);
}

// 1b) 文件在，但 DSH 没注册：fail 且列出没注册的
{
  const checks = buildSubsystemChecks({
    repoRoot: root, presetIds: PRESET_IDS.filter((id) => id !== 'genzai-work-safe'), qqConfig: {}, bridge: {}, subsystemStatus: ALL_OFF_STATUS,
  });
  const preset = byName(checks, 'DSH 预设文件');
  assert.equal(preset.level, 'fail');
  assert.equal(preset.tone, 'bad');
  assert.equal(preset.ok, false);
  assert.match(preset.detail, /DSH 未注册/);
  assert.match(preset.detail, /工作（2 级）/);
  assert.ok(preset.fix);
}

// 1c) 文件在，但拿不到 DSH 清单：warn“无法确认”，不冒充通过
{
  const checks = buildSubsystemChecks({ repoRoot: root, presetIds: null, qqConfig: {}, bridge: {}, subsystemStatus: ALL_OFF_STATUS });
  const preset = byName(checks, 'DSH 预设文件');
  assert.equal(preset.level, 'warn');
  assert.equal(preset.tone, '');
  assert.match(preset.detail, /无法确认/);
  assert.ok(preset.fix);
}

// 1d) 全部注册：ok
{
  const checks = buildSubsystemChecks({ repoRoot: root, presetIds: PRESET_IDS, qqConfig: {}, bridge: {}, subsystemStatus: ALL_OFF_STATUS });
  const preset = byName(checks, 'DSH 预设文件');
  assert.equal(preset.level, 'ok');
  assert.equal(preset.tone, 'good');
  assert.match(preset.detail, /DSH 已注册/);
}

// 2) 主循环 + QQ 开着，主循环在跑，桥接没跑：QQ/工具通道 warn；门禁默认 ok；命令表统计正确
{
  const checks = buildSubsystemChecks({
    repoRoot: root,
    qqConfig: { subsystems: { qq: { enabled: true }, main: { enabled: true } } },
    subsystemStatus: { ...ALL_OFF_STATUS, main: { running: true, waiting: true, error: '' } },
    bridge: { running: false, snowluma: { connected: false, everConnected: false } },
    character: { id: 'c1', name: '测试角色', dir: charDir },
    bridgeRunning: false,
    ownerQQ: '10001',
    snowState: { state: 'needs-login', hint: '等待扫码登录' },
  });
  const qq = byName(checks, 'QQ 子系统');
  assert.equal(qq.level, 'warn');
  assert.equal(qq.tone, 'warn', '启用但桥接没跑=黄提示，不是红');
  assert.equal(qq.ok, false, 'warn 项自身 ok=false（但整体不被它拖红）');
  assert.match(qq.detail, /桥接没在跑/);
  assert.match(qq.detail, /SnowLuma 诊断/);
  assert.ok(qq.fix.includes('进程启动'));
  assert.equal(byName(checks, '主循环 子系统').level, 'ok');
  assert.equal(byName(checks, '主循环 子系统').tone, 'good');
  assert.equal(byName(checks, '工具通道').level, 'warn', '主循环开着但桥接没跑：home_* 工具/回写会失败');
  assert.equal(byName(checks, '提示词门禁').level, 'ok', '默认门禁不挂必读，应算正常');
  assert.match(byName(checks, '提示词门禁').detail, /没有必读项/);
  const commands = byName(checks, '工作命令表');
  assert.equal(commands.level, 'ok');
  assert.match(commands.detail, /活跃 1 条/);
  assert.match(commands.detail, /待批关键节点 1 个/);
  assert.match(commands.detail, /已归档 1 条/);
  assert.match(byName(checks, '子系统模型').detail, /跟随默认/);
  assert.equal(byName(checks, '子系统模型').group, '平台 / 需自备');
  // 开启了 QQ 但没配群/私聊白名单（只有主人）：warn 提示，不是 fail
  const allow = byName(checks, 'QQ 主人与白名单');
  assert.equal(allow.level, 'warn');
  assert.match(allow.detail, /白名单/);
  assert.equal(summarizeDiagnostics(checks).ok, true, '只有 warn（没有 fail）时整体仍通过');
}

// 2b) QQ 启用 + 桥接在跑：SnowLuma 四种状态
{
  const base = {
    repoRoot: root, presetIds: PRESET_IDS, bridgeRunning: true, subsystemStatus: ALL_OFF_STATUS,
    character: { id: 'c1', name: 'x', dir: charDir }, ownerQQ: '10001',
    qqConfig: { subsystems: { qq: { enabled: true } }, allow: { groups: ['123456'], private: ['10001'] }, snowluma: { httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001' } },
  };
  const connected = buildSubsystemChecks({ ...base, bridge: { running: true, ok: true, snowluma: { connected: true, everConnected: true } } });
  assert.equal(byName(connected, 'QQ 子系统').level, 'ok');
  assert.equal(byName(connected, 'QQ 子系统').tone, 'good');
  assert.match(byName(connected, 'QQ 子系统').detail, /运行中/);
  assert.equal(byName(connected, 'QQ 主人与白名单').level, 'ok');
  assert.equal(summarizeDiagnostics(connected).ok, true);

  const dropped = buildSubsystemChecks({ ...base, bridge: { running: true, ok: true, snowluma: { connected: false, everConnected: true } } });
  assert.equal(byName(dropped, 'QQ 子系统').level, 'fail', '曾连上后掉线 = 真实失败');
  assert.equal(byName(dropped, 'QQ 子系统').tone, 'bad');
  assert.match(byName(dropped, 'QQ 子系统').label ?? byName(dropped, 'QQ 子系统').detail, /SnowLuma/);
  assert.equal(summarizeDiagnostics(dropped).ok, false, '真实失败必须把整体判为不通过');
  assert.equal(summarizeDiagnostics(dropped).state.overall, 'fail');

  const notYet = buildSubsystemChecks({ ...base, bridge: { running: true, ok: true, snowluma: { connected: false, everConnected: false } } });
  assert.equal(byName(notYet, 'QQ 子系统').level, 'warn', '从未连上只是可处理提示，不判失败');
  assert.equal(byName(notYet, 'QQ 子系统').tone, 'warn');
  assert.match(byName(notYet, 'QQ 子系统').detail, /还没连上/);
  assert.equal(summarizeDiagnostics(notYet).ok, true);

  const unconfigured = buildSubsystemChecks({
    ...base, qqConfig: { subsystems: { qq: { enabled: true } } },
    bridge: { running: true, ok: true, snowluma: { connected: false, everConnected: false } },
  });
  assert.equal(byName(unconfigured, 'QQ 子系统').level, 'warn');
  assert.match(byName(unconfigured, 'QQ 子系统').detail, /还没配置 SnowLuma/);
  assert.equal(summarizeDiagnostics(unconfigured).ok, true);

  const bridgeBad = buildSubsystemChecks({ ...base, bridge: { running: true, ok: false, error: '控制台令牌不匹配' } });
  assert.equal(byName(bridgeBad, 'QQ 子系统').level, 'fail');
  assert.equal(byName(bridgeBad, 'QQ 子系统').tone, 'bad');
  assert.match(byName(bridgeBad, 'QQ 子系统').detail, /控制台令牌不匹配/);
}

// 2c) 关闭不看残留 running/error；启用 + error 才红；启动中/待任务/无法确认都中性
{
  const off = buildSubsystemChecks({
    repoRoot: root, presetIds: PRESET_IDS, qqConfig: {},
    bridge: { running: true, ok: false, error: '残留错误' },
    subsystemStatus: { ...ALL_OFF_STATUS, main: { running: true, error: '上次启动失败' }, work: { running: true, error: '上次失败' }, paint: { running: true, error: '残留' }, bili: { running: true, error: '残留' } },
  });
  for (const [label] of SUBSYSTEM_ROWS) {
    const row = byName(off, label);
    assert.equal(row.level, 'ok', `${label} 关闭时即使有残留 running/error 也必须 ok`);
    assert.equal(row.tone, '', `${label} 关闭时残留不能染红/染黄`);
  }
  assert.equal(summarizeDiagnostics(off).ok, true);

  const mainErr = buildSubsystemChecks({
    repoRoot: root, presetIds: PRESET_IDS, qqConfig: { subsystems: { main: { enabled: true } } }, bridge: {},
    subsystemStatus: { ...ALL_OFF_STATUS, main: { running: true, error: '会话创建失败' } },
  });
  assert.equal(byName(mainErr, '主循环 子系统').level, 'fail');
  assert.equal(byName(mainErr, '主循环 子系统').tone, 'bad');
  assert.match(byName(mainErr, '主循环 子系统').detail, /会话创建失败/);
  assert.equal(summarizeDiagnostics(mainErr).ok, false);

  const starting = buildSubsystemChecks({
    repoRoot: root, presetIds: PRESET_IDS, qqConfig: { subsystems: { main: { enabled: true } } }, bridge: {},
    subsystemStatus: { ...ALL_OFF_STATUS, main: { running: false, starting: true, error: '' } },
  });
  assert.equal(byName(starting, '主循环 子系统').level, 'ok');
  assert.equal(byName(starting, '主循环 子系统').tone, '', '启动中必须中性（不黄不红）');
  assert.match(byName(starting, '主循环 子系统').detail, /启动中/);

  const unknown = buildSubsystemChecks({
    repoRoot: root, presetIds: PRESET_IDS, qqConfig: { subsystems: { main: { enabled: true } } }, bridge: {}, subsystemStatus: {},
  });
  assert.equal(byName(unknown, '主循环 子系统').level, 'warn');
  assert.equal(byName(unknown, '主循环 子系统').tone, '', '无法确认必须是中性灰');
  assert.match(byName(unknown, '主循环 子系统').detail, /无法确认/);
  assert.equal(summarizeDiagnostics(unknown).ok, true, '无法确认不判失败');
}

// 2d) 工作/画画：待任务、执行中、启用未跑、真实失败；B站：启用未跑/运行/错误
{
  const base = { repoRoot: root, presetIds: PRESET_IDS, bridge: {}, character: { id: 'c1', name: 'x', dir: charDir } };
  const pending = buildSubsystemChecks({ ...base, qqConfig: { subsystems: { work: { enabled: true }, paint: { enabled: true } } }, subsystemStatus: { ...ALL_OFF_STATUS, work: { armed: true, running: false, error: '' }, paint: { armed: true, running: false, error: '' } } });
  assert.equal(byName(pending, '工作 子系统').level, 'ok');
  assert.equal(byName(pending, '工作 子系统').tone, '', '待任务=中性');
  assert.match(byName(pending, '工作 子系统').detail, /待任务/);
  assert.equal(byName(pending, '画画 子系统').level, 'ok');
  assert.equal(byName(pending, '画画 子系统').tone, '');
  assert.match(byName(pending, '画画 子系统').detail, /待任务/);
  assert.equal(summarizeDiagnostics(pending).ok, true);

  const running = buildSubsystemChecks({ ...base, qqConfig: { subsystems: { work: { enabled: true }, paint: { enabled: true } } }, subsystemStatus: { ...ALL_OFF_STATUS, work: { armed: true, running: true, error: '' }, paint: { armed: true, running: true, error: '' } } });
  assert.equal(byName(running, '工作 子系统').level, 'ok');
  assert.equal(byName(running, '工作 子系统').tone, 'good');
  assert.equal(byName(running, '画画 子系统').tone, 'good');

  const enabledIdle = buildSubsystemChecks({ ...base, qqConfig: { subsystems: { work: { enabled: true }, paint: { enabled: true }, bili: { enabled: true } } }, subsystemStatus: ALL_OFF_STATUS });
  assert.equal(byName(enabledIdle, '工作 子系统').level, 'warn');
  assert.equal(byName(enabledIdle, '工作 子系统').tone, 'warn');
  assert.equal(byName(enabledIdle, '画画 子系统').level, 'warn');
  assert.equal(byName(enabledIdle, 'B站 子系统').level, 'warn');
  assert.equal(byName(enabledIdle, 'B站 子系统').tone, 'warn');
  assert.equal(summarizeDiagnostics(enabledIdle).ok, true, '启用未跑是黄提示，不是失败');

  const failed = buildSubsystemChecks({ ...base, qqConfig: { subsystems: { work: { enabled: true }, paint: { enabled: true }, bili: { enabled: true } } }, subsystemStatus: { ...ALL_OFF_STATUS, work: { error: '工作区不可写' }, paint: { error: '引擎崩溃' }, bili: { error: '登录态失效' } } });
  for (const name of ['工作 子系统', '画画 子系统', 'B站 子系统']) {
    assert.equal(byName(failed, name).level, 'fail', `${name} 真实错误必须 fail`);
    assert.equal(byName(failed, name).tone, 'bad');
  }
  assert.equal(summarizeDiagnostics(failed).ok, false);
  assert.equal(summarizeDiagnostics(failed).counts.fail, 3);
}

// 2e) 微信：子系统看桥接；小助手只在微信启用时要求（fake/未登录/没跑=可处理；真实错误=fail）
{
  const base = { repoRoot: root, presetIds: PRESET_IDS, bridgeRunning: true, character: { id: 'c1', name: 'x', dir: charDir } };
  const on = { subsystems: { wechat: { enabled: true } } };
  const off = buildSubsystemChecks({ ...base, qqConfig: {}, bridge: { running: true }, subsystemStatus: ALL_OFF_STATUS });
  assert.equal(byName(off, '微信 子系统').level, 'ok');
  assert.equal(byName(off, '微信 子系统').tone, '');
  assert.equal(byName(off, '微信小助手').level, 'optional');

  const noHelper = buildSubsystemChecks({ ...base, qqConfig: on, bridge: { running: true, ok: true }, subsystemStatus: { ...ALL_OFF_STATUS, wechat: { dispatchError: '' } } });
  assert.equal(byName(noHelper, '微信 子系统').level, 'ok');
  assert.equal(byName(noHelper, '微信 子系统').tone, 'good');
  assert.equal(byName(noHelper, '微信小助手').level, 'warn');
  assert.equal(byName(noHelper, '微信小助手').tone, '', '读不到小助手运行态=无法确认，中性');
  assert.equal(summarizeDiagnostics(noHelper).ok, true);

  const mk = (wechatStatus, extra = {}) => buildSubsystemChecks({ ...base, qqConfig: on, bridge: { running: true, ok: true }, subsystemStatus: { ...ALL_OFF_STATUS, wechat: { dispatchError: '' }, ...extra }, wechatStatus });
  const failing = mk({ ok: true, helper: { running: false, lastError: 'python 未找到', manualStopped: false } });
  assert.equal(byName(failing, '微信小助手').level, 'fail');
  assert.equal(byName(failing, '微信小助手').tone, 'bad');
  assert.match(byName(failing, '微信小助手').detail, /python 未找到/);
  assert.equal(summarizeDiagnostics(failing).ok, false);

  const stopped = mk({ ok: true, helper: { running: false, lastError: '', manualStopped: true } });
  assert.equal(byName(stopped, '微信小助手').level, 'warn');
  assert.match(byName(stopped, '微信小助手').detail, /手动停止/);

  const idle = mk({ ok: true, helper: { running: false, lastError: '', manualStopped: false } });
  assert.equal(byName(idle, '微信小助手').level, 'warn');
  assert.match(byName(idle, '微信小助手').detail, /还没跑起来/);

  const fake = mk({ ok: true, helper: { running: true, loggedIn: true, simulated: true, adapter: 'fake', lastError: '' } });
  assert.equal(byName(fake, '微信小助手').level, 'warn', '演示 fake 适配层要如实说明，不是真运行');
  assert.equal(byName(fake, '微信小助手').tone, 'warn');
  assert.match(byName(fake, '微信小助手').detail, /fake/);
  assert.match(byName(fake, '微信小助手').detail, /不会真的收发/);

  const notLogged = mk({ ok: true, helper: { running: true, loggedIn: false, simulated: false, adapter: 'vendor', lastError: '' } });
  assert.equal(byName(notLogged, '微信小助手').level, 'warn');
  assert.match(byName(notLogged, '微信小助手').detail, /还没登录/);

  const good = mk({ ok: true, helper: { running: true, loggedIn: true, simulated: false, adapter: 'vendor', lastError: '' } });
  assert.equal(byName(good, '微信小助手').level, 'ok');
  assert.equal(byName(good, '微信小助手').tone, 'good');
  assert.equal(summarizeDiagnostics(good).ok, true);

  const dispatchErr = buildSubsystemChecks({ ...base, qqConfig: on, bridge: { running: true, ok: true }, subsystemStatus: { ...ALL_OFF_STATUS, wechat: { dispatchError: '命令派发失败：503' } }, wechatStatus: { ok: true, helper: { running: true, loggedIn: true } } });
  assert.equal(byName(dispatchErr, '微信 子系统').level, 'fail');
  assert.equal(byName(dispatchErr, '微信 子系统').tone, 'bad');
  assert.match(byName(dispatchErr, '微信 子系统').detail, /503/);
  assert.equal(summarizeDiagnostics(dispatchErr).ok, false);
}

// 2f) 唤醒额度（桥接提供 wakeGuard 才有）：用完=warn 不拖红
{
  const checks = buildSubsystemChecks({
    repoRoot: root, presetIds: PRESET_IDS, qqConfig: {}, bridge: { running: true, wakeGuard: { conversations: [{ key: 'private:1000000001', dayCount: 10, maxDay: 10, blocked: true }] } }, subsystemStatus: ALL_OFF_STATUS,
  });
  const guard = byName(checks, '唤醒额度');
  assert.equal(guard.group, 'QQ');
  assert.equal(guard.level, 'warn');
  assert.match(guard.detail, /10\/10/);
  assert.ok(guard.fix.includes('私聊每天最多醒'));
  assert.equal(summarizeDiagnostics(checks).ok, true);
  const noGuard = buildSubsystemChecks({ repoRoot: root, presetIds: PRESET_IDS, qqConfig: {}, bridge: { running: true }, subsystemStatus: ALL_OFF_STATUS });
  assert.equal(byName(noGuard, '唤醒额度'), undefined);
}

// 3) 门禁开着但引用了未启用的段：warn；门禁关掉：ok
{
  fs.writeFileSync(path.join(charDir, 'prompt-modules.json'), JSON.stringify({
    version: 4,
    registryVersion: 20,
    layout: { qq: ['qq-time'] },
    segments: { 'custom-x': { title: '我的自定义', scope: 'qq', body: '自定义正文', inject: 'inline' } },
    gates: { qq: { requiredReads: ['custom-x'], requiredTools: [], enforceAt: 'close' } },
  }, null, 2));
  const checks = buildSubsystemChecks({ repoRoot: root, qqConfig: {}, bridge: {}, subsystemStatus: ALL_OFF_STATUS, character: { id: 'c1', name: 'x', dir: charDir } });
  assert.equal(byName(checks, '提示词门禁').level, 'warn');
  assert.equal(byName(checks, '提示词门禁').tone, 'warn');
  assert.match(byName(checks, '提示词门禁').detail, /未启用/);
  assert.ok(byName(checks, '提示词门禁').fix);

  fs.writeFileSync(path.join(charDir, 'prompt-modules.json'), JSON.stringify({
    version: 4, gates: { qq: { requiredReads: [], requiredTools: [], enforceAt: 'off' } },
  }, null, 2));
  const offChecks = buildSubsystemChecks({ repoRoot: root, qqConfig: {}, bridge: {}, subsystemStatus: ALL_OFF_STATUS, character: { id: 'c1', name: 'x', dir: charDir } });
  assert.equal(byName(offChecks, '提示词门禁').level, 'ok');
  assert.match(byName(offChecks, '提示词门禁').detail, /已关闭/);
}

// 4) 缺预设：fail 且列出缺哪个
{
  fs.rmSync(path.join(root, 'dsh/agent-presets/genzai-work-safe'), { recursive: true, force: true });
  const checks = buildSubsystemChecks({ repoRoot: root, qqConfig: {}, bridge: {}, subsystemStatus: ALL_OFF_STATUS });
  const preset = byName(checks, 'DSH 预设文件');
  assert.equal(preset.level, 'fail');
  assert.match(preset.detail, /工作（2 级）/);
  assert.ok(preset.fix);
}

// 5) summarizeDiagnostics：只按 level；optional / warn 永不拖红；名字里有「可选」也没用
{
  const rows = [
    makeDiagCheck('正常', '基础环境', 'ok', ''),
    makeDiagCheck('必须项（可选）', '基础环境', 'fail', '名字里有可选也必须算失败'),
    makeDiagCheck('建议', '基础环境', 'warn', ''),
    makeDiagCheck('未配置（可选）', '平台 / 需自备', 'optional', ''),
  ];
  assert.equal(rows[0].ok, true);
  assert.equal(rows[1].ok, false);
  assert.equal(rows[2].ok, false, 'warn 项自身 ok=false，但不拖红整体');
  assert.equal(rows[3].ok, true, 'optional 项 ok=true');
  assert.equal(rows[0].tone, 'good');
  assert.equal(rows[1].tone, 'bad');
  assert.equal(rows[2].tone, 'warn');
  assert.equal(rows[3].tone, '', 'optional 是中性');
  const s = summarizeDiagnostics(rows);
  assert.equal(s.ok, false, '有 fail 必须不通过');
  assert.equal(s.overall, 'fail');
  assert.equal(s.noFailures, false);
  assert.deepEqual(s.counts, { ok: 1, optional: 1, warn: 1, fail: 1 });
  assert.deepEqual(s.state, { overall: 'fail', noFailures: false, ok: 1, optional: 1, warn: 1, fail: 1 });
  const onlySoft = summarizeDiagnostics([
    makeDiagCheck('建议', '基础环境', 'warn', ''),
    makeDiagCheck('未配置（可选）', '平台 / 需自备', 'optional', ''),
  ]);
  assert.equal(onlySoft.ok, true, '只有 warn/optional 时整体通过');
  assert.equal(onlySoft.overall, 'ok');
  assert.deepEqual(onlySoft.counts, { ok: 0, optional: 1, warn: 1, fail: 0 });
  const empty = summarizeDiagnostics([]);
  assert.equal(empty.ok, true);
  assert.equal(empty.overall, 'ok');
  assert.deepEqual(DIAG_GROUP_ORDER, ['基础环境', '主循环', 'QQ', '微信', 'B站', '工作', '画画', '平台 / 需自备', '安全与可选']);
}

fs.rmSync(root, { recursive: true, force: true });
console.log('✓ test-diag-subsystems');
