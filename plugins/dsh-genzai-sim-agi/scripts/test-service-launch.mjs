#!/usr/bin/env node
/** 第三十刀：launch 一键启动/停止 + startup 自动启动服务。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLaunchService } from '../lib/services/launch.js';
import { createStartupService } from '../lib/services/startup.js';

function makeLaunch(overrides = {}) {
  const calls = [];
  const state = {
    bridge: { running: true, ok: true, port: 3100, snowluma: { connected: true } },
    stale: '',
    startResult: { ok: true, message: 'started' },
    stopResult: { ok: true },
    schedulerStatus: { running: false, lastError: null, reason: '' },
    schedulerStart: { running: true, sessionId: 'bili' },
    schedulerStop: { ok: true, wasRunning: false },
    snowluma: { ok: true, message: 'snow' },
    pet: { running: false, installed: true },
    petStart: { ok: true },
    petStop: { ok: true },
    packs: [{ id: 'voice-local', installed: true, running: false, name: '本地' }],
    activate: { ok: true },
    voiceStop: { ok: true },
    qqConfig: { voicePacks: { dir: '' } },
    root: path.join(os.tmpdir(), 'genzai-launch-root'),
    voxdUp: false,
    gsvUp: false,
  };
  const service = createLaunchService({
    bridgeStatus: async () => { calls.push(['bridgeStatus']); return state.bridge; },
    startBridge: async (opts) => { calls.push(['startBridge', opts]); return state.startResult; },
    stopBridge: async () => { calls.push(['stopBridge']); return state.stopResult; },
    restartBridge: async (opts) => { calls.push(['restartBridge', opts]); return state.startResult; },
    currentDshUrl: () => 'http://127.0.0.1:6520',
    bridgeStaleReason: () => state.stale,
    startSchedulerNow: (opts) => { calls.push(['schedulerStart', opts]); return state.schedulerStart; },
    stopSchedulerNow: () => { calls.push(['schedulerStop']); return state.schedulerStop; },
    getSchedulerStatus: () => state.schedulerStatus,
    petService: {
      status: () => state.pet,
      start: async () => { calls.push(['petStart']); return state.petStart; },
      stop: async () => { calls.push(['petStop']); return state.petStop; },
    },
    callBridge: async (suffix, opts) => {
      calls.push(['callBridge', suffix, opts]);
      if (suffix === '/api/voice/packs') return { ok: true, data: { packs: state.packs } };
      if (suffix === '/api/voice/packs/activate') return state.activate;
      if (suffix === '/api/voice/packs/stop') return state.voiceStop;
      return { ok: true, data: {} };
    },
    launchSnowLuma: async () => { calls.push(['launchSnowLuma']); return state.snowluma; },
    pluginLog: () => {},
    readQqConfig: () => ({ config: state.qqConfig }),
    portOpen: async (port) => {
      calls.push(['portOpen', port]);
      return port === 8765 ? state.voxdUp === true : state.gsvUp === true;
    },
    QQBOT_ROOT: state.root,
    ...overrides,
  });
  return { service, calls, state };
}

function makeStartup(overrides = {}) {
  const calls = [];
  const state = {
    starts: { qq: false, bili: false, pet: false, voice: false, voicePack: 'voice-local' },
    bridge: { running: false, ok: true },
    stale: '',
    anySubsystemOn: false,
    startResult: { ok: true },
    restartResult: { ok: true, message: 'restarted' },
    schedulerStatus: { running: false },
    startComponent: async (id, opts) => { calls.push(['startComponent', id, opts]); return { ok: true }; },
  };
  const service = createStartupService({
    readUnified: () => ({ config: { bridge: { startupNotify: true } } }),
    bridgeStatus: async () => state.bridge,
    restartBridge: async (opts) => { calls.push(['restartBridge', opts]); return state.restartResult; },
    startBridge: async (opts) => { calls.push(['startBridge', opts]); return state.startResult; },
    currentDshUrl: () => 'http://127.0.0.1:6520',
    bridgeStaleReason: () => state.stale,
    platformStartEnabled: (id) => state.starts[id] === true,
    platformStartState: () => state.starts,
    anySubsystemOn: () => state.anySubsystemOn === true,
    startComponent: state.startComponent,
    getSchedulerStatus: () => state.schedulerStatus,
    diagnoseSnowLuma: async () => ({ state: 'ok', hint: '' }),
    pluginLog: () => {},
    ...overrides,
  });
  return { service, calls, state };
}

assert.throws(() => createLaunchService({}), /缺少依赖/);
assert.throws(() => createStartupService({}), /缺少依赖/);

// normalize / labels / launchStatus
{
  const { service, state } = makeLaunch();
  assert.deepEqual(service.normalizeLaunchComponents(['qq', 'qq', 'x', 'voice', 1]), ['qq', 'voice']);
  assert.equal(service.LAUNCH_LABELS.qq, 'QQ（含 SnowLuma）');
  state.packs = [
    { id: 'voice-local', installed: true, running: true, name: '本地' },
    { id: 'voice-cloud', installed: false, running: false, name: '云端' },
  ];
  const status = await service.launchStatus();
  assert.equal(status.qq.running, true);
  assert.equal(status.bili.running, false);
  assert.equal(status.pet, undefined, '桌宠是第三方模块，不在一键启动状态里');
  assert.equal(status.voice.running, true);
  assert.deepEqual(status.voice.installed, ['voice-local']);
  assert.equal(status.voice.source, 'bridge');
}

// 桥接停止时：本机已安装不能显示成「未安装」（2026-11-12 用户反馈）
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-launch-host-'));
  try {
    const pack = path.join(temp, 'voice-local');
    fs.mkdirSync(pack, { recursive: true });
    fs.writeFileSync(path.join(pack, 'config.toml'), '[server]\nport = 8765\n', 'utf8');
    const { service, state } = makeLaunch();
    state.bridge = { running: false };
    state.qqConfig = { voicePacks: { dir: temp } };
    state.voxdUp = false;
    const status = await service.launchStatus();
    assert.equal(status.voice.source, 'host');
    assert.equal(status.voice.degraded, true);
    assert.equal(status.voice.running, false);
    assert.deepEqual(status.voice.installed, ['voice-local']);
    assert.equal(status.voice.packs[0].installed, true);
    assert.equal(status.voice.packs[0].statusKnown, true);
    assert.equal(status.voice.packs[0].dir, pack);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// startComponent：skip / qq / bili / pet / voice / unknown
{
  const saved = process.env.SURFCORE_SKIP_AUTOSTART;
  process.env.SURFCORE_SKIP_AUTOSTART = '1';
  try {
    const { service } = makeLaunch();
    const skipped = await service.startComponent('qq');
    assert.equal(skipped.skipped, true);
  } finally {
    if (saved === undefined) delete process.env.SURFCORE_SKIP_AUTOSTART;
    else process.env.SURFCORE_SKIP_AUTOSTART = saved;
  }

  const m = makeLaunch();
  m.state.stale = 'old root';
  m.state.snowluma = { ok: false, error: 'snow down' };
  const partial = await m.service.startComponent('qq');
  assert.equal(m.calls.some((c) => c[0] === 'restartBridge'), true);
  assert.equal(partial.code, 'QQ_START_PARTIAL');
  assert.match(String(partial.error), /SnowLuma/);

  m.state.stale = '';
  m.state.snowluma = { ok: true, message: 'snow ok' };
  const ok = await m.service.startComponent('qq');
  assert.equal(ok.ok, true);
  assert.equal(m.calls.some((c) => c[0] === 'startBridge'), true);

  m.state.schedulerStart = { running: false, reason: 'not-logged-in' };
  const biliFail = await m.service.startComponent('bili');
  assert.equal(biliFail.code, 'BILI_START_FAILED');
  m.state.schedulerStart = { running: true };
  assert.equal((await m.service.startComponent('bili')).ok, true);

  // P36-R3：桌宠进进程卡，一键启停；未装/没 Electron 时给可读失败。
  m.state.pet = { installed: false, running: false, electronOk: false };
  assert.equal((await m.service.startComponent('pet')).code, 'PET_NOT_INSTALLED');
  m.state.pet = { installed: true, running: false, electronOk: false };
  assert.equal((await m.service.startComponent('pet')).code, 'PET_ELECTRON_MISSING');
  m.state.pet = { installed: true, running: false, electronOk: true };
  m.state.petStart = { ok: true };
  assert.equal((await m.service.startComponent('pet')).ok, true);
  assert.equal(m.calls.some((c) => c[0] === 'petStart'), true);
  m.state.pet = { installed: true, running: true, electronOk: true };
  assert.equal((await m.service.startComponent('pet')).already, true);

  m.state.bridge = { running: false };
  assert.equal((await m.service.startComponent('voice')).code, 'VOICE_BRIDGE_DOWN');
  m.state.bridge = { running: true };
  m.state.packs = [{ id: 'voice-local', installed: true, running: false }];
  m.state.activate = { ok: false, data: { ok: false, error: 'boom', hint: 'hint' } };
  assert.equal((await m.service.startComponent('voice', { voicePack: 'voice-local' })).code, 'VOICE_START_FAILED');
  m.state.packs = [];
  assert.equal((await m.service.startComponent('voice')).code, 'VOICE_PACK_UNKNOWN');
  m.state.packs = [{ id: 'voice-local', installed: false }];
  assert.equal((await m.service.startComponent('voice')).code, 'VOICE_PACK_NOT_INSTALLED');
  assert.equal((await m.service.startComponent('nope')).code, 'UNKNOWN_COMPONENT');
}

// stopComponent：qq / bili / pet / voice / unknown
{
  const m = makeLaunch();
  m.state.stopResult = { ok: false, error: 'stop fail' };
  assert.equal((await m.service.stopComponent('qq')).code, 'QQ_STOP_FAILED');
  m.state.stopResult = { ok: true };
  assert.equal((await m.service.stopComponent('bili')).ok, true);
  assert.equal((await m.service.stopComponent('pet')).ok, true);
  assert.equal(m.calls.some((c) => c[0] === 'petStop'), true);
  m.state.packs = [
    { id: 'voice-local', running: true },
    { id: 'voice-cloud', running: true },
  ];
  m.state.voiceStop = { ok: false, data: { ok: false, error: 'voice fail' } };
  assert.equal((await m.service.stopComponent('voice')).code, 'VOICE_STOP_FAILED');
  m.state.voiceStop = { ok: true, data: { ok: true } };
  assert.equal((await m.service.stopComponent('voice')).ok, true);
  assert.equal((await m.service.stopComponent('nope')).code, 'UNKNOWN_COMPONENT');
}

// runLaunchAction：空选择 / 停止顺序
{
  const m = makeLaunch();
  const empty = await m.service.runLaunchAction('start', { components: [] });
  assert.equal(empty.code, 'NO_COMPONENTS');
  await m.service.runLaunchAction('stop', { components: ['qq', 'bili', 'voice', 'pet'] });
  const order = m.calls
    .filter((c) => ['callBridge', 'stopBridge', 'schedulerStop', 'petStop'].includes(c[0]))
    .map((c) => c[0] === 'callBridge' ? `voice:${c[1]}` : c[0]);
  assert.equal(order[0].startsWith('voice:'), true, '停止顺序必须先语音');
  assert.equal(order.includes('stopBridge'), true);
  assert.equal(order.indexOf('petStop') < order.indexOf('stopBridge'), true, '桌宠要在桥接之前停');
}

// startup：自动桥接 + 组件自动启动
{
  const saved = process.env.SURFCORE_SKIP_AUTOSTART;
  process.env.SURFCORE_SKIP_AUTOSTART = '1';
  try {
    const { service, calls } = makeStartup();
    await service.maybeAutoStartBridge();
    await service.autoStartConfiguredComponents();
    assert.equal(calls.length, 0);
  } finally {
    if (saved === undefined) delete process.env.SURFCORE_SKIP_AUTOSTART;
    else process.env.SURFCORE_SKIP_AUTOSTART = saved;
  }

  // P36-R3：残留桥接只有自动启动开着、或有子系统需要时才修；否则保持原样（不复活）。
  const running = makeStartup();
  running.state.bridge = { running: true, ok: true };
  await running.service.maybeAutoStartBridge();
  assert.equal(running.calls.length, 0, '运行且不 stale 时不动');

  running.state.stale = 'old';
  await running.service.maybeAutoStartBridge();
  assert.equal(running.calls.some((c) => c[0] === 'restartBridge'), false, '没需求时不复活残留桥接');

  running.state.starts.qq = true;
  await running.service.maybeAutoStartBridge();
  assert.equal(running.calls.some((c) => c[0] === 'restartBridge'), true, '自动启动开着时修残留桥接');

  const needSubsystem = makeStartup();
  needSubsystem.state.bridge = { running: true, ok: true };
  needSubsystem.state.stale = 'old';
  needSubsystem.state.anySubsystemOn = true;
  await needSubsystem.service.maybeAutoStartBridge();
  assert.equal(needSubsystem.calls.some((c) => c[0] === 'restartBridge'), true, '有子系统用时修残留桥接');

  const off = makeStartup();
  await off.service.maybeAutoStartBridge();
  assert.equal(off.calls.some((c) => c[0] === 'startBridge'), false);

  const on = makeStartup();
  on.state.starts.qq = true;
  await on.service.maybeAutoStartBridge();
  assert.equal(on.calls.some((c) => c[0] === 'startBridge'), true);

  const comp = makeStartup();
  comp.state.starts = { qq: false, bili: false, voice: true, voicePack: 'voice-cloud' };
  comp.state.bridge = { running: true };
  await comp.service.autoStartConfiguredComponents();
  assert.deepEqual(comp.calls.filter((c) => c[0] === 'startComponent').map((c) => c[1]), ['voice']);

  const voiceDown = makeStartup();
  voiceDown.state.starts = { qq: false, bili: false, voice: true, voicePack: 'voice-local' };
  voiceDown.state.bridge = { running: false };
  await voiceDown.service.autoStartConfiguredComponents();
  assert.equal(voiceDown.calls.some((c) => c[0] === 'startComponent'), false);

  assert.equal(typeof on.service.watchStartupCompletion, 'function');
}

console.log('✓ test-service-launch');
