#!/usr/bin/env node
/** 第三十刀：SnowLuma 安装识别 / 诊断 / 启动服务。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSnowLumaService } from '../lib/services/snowluma.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-snow-'));
const launcherRoot = path.join(tmp, 'snowluma');
const launcher = path.join(launcherRoot, 'app', 'launcher.bat');
fs.mkdirSync(path.dirname(launcher), { recursive: true });
fs.writeFileSync(launcher, '@echo off\n', 'utf8');
fs.mkdirSync(path.join(launcherRoot, 'app', 'config'), { recursive: true });
fs.writeFileSync(path.join(launcherRoot, 'app', 'config', 'runtime.json'), JSON.stringify({ webuiPort: 5200 }), 'utf8');

function make(overrides = {}) {
  const calls = [];
  const state = {
    snow: { launcherPath: launcherRoot, allowLaunch: true },
    openPorts: new Set(),
    webuiCalls: 0,
    spawnCalls: [],
  };
  const service = createSnowLumaService({
    readQqConfig: () => ({ config: { snowluma: state.snow } }),
    pluginLog: (line) => calls.push(['log', line]),
    findSnowLumaInstallIn: (payload) => { calls.push(['find', payload]); return { ok: true, root: launcherRoot, launcher, tried: [] }; },
    portOpen: async (port) => {
      calls.push(['port', port]);
      if (state.openPorts.has(port)) return true;
      if (port === 5200) { state.webuiCalls += 1; return state.webuiCalls > 1; }
      return false;
    },
    QQBOT_ROOT: tmp,
    fs, path,
    spawn: (...args) => {
      state.spawnCalls.push(args);
      return { unref() {}, pid: 123 };
    },
    ...overrides,
  });
  return { service, calls, state };
}

assert.throws(() => createSnowLumaService({}), /缺少依赖/);

// 安装识别：透传配置 + extraPaths
{
  const { service, calls } = make();
  const found = service.findSnowLumaInstall(['C:/extra']);
  assert.equal(found.ok, true);
  assert.deepEqual(calls.find((c) => c[0] === 'find')[1].extraPaths, ['C:/extra']);
}

// launcher 解析：目录候选 + 显式脚本相对路径
{
  const { service, state } = make();
  assert.equal(service.resolveSnowLumaLauncher(), launcher);
  state.snow = { launchScript: 'tools/launch.bat' };
  assert.equal(service.resolveSnowLumaLauncher(), path.join(tmp, 'tools', 'launch.bat'));
}

// WebUI：runtime.json 覆盖默认 5100
{
  const { service } = make();
  assert.deepEqual(service.snowLumaWebui(), { port: 5200, url: 'http://127.0.0.1:5200' });
}

// WebUI：根目录布局（config/runtime.json）也要认；显式 webuiPort/webuiUrl 优先
{
  const { service, state } = make();
  const root2 = path.join(tmp, 'snowluma-root');
  fs.mkdirSync(path.join(root2, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root2, 'config', 'runtime.json'), JSON.stringify({ webuiPort: 5300 }), 'utf8');
  state.snow = { launcherPath: root2, allowLaunch: true };
  assert.deepEqual(service.snowLumaWebui(), { port: 5300, url: 'http://127.0.0.1:5300' });
  state.snow = { launcherPath: root2, allowLaunch: true, webuiPort: 5400 };
  assert.deepEqual(service.snowLumaWebui(), { port: 5400, url: 'http://127.0.0.1:5400' });
  state.snow = { launcherPath: root2, allowLaunch: true, webuiUrl: 'http://127.0.0.1:5500/' };
  assert.deepEqual(service.snowLumaWebui(), { port: 5500, url: 'http://127.0.0.1:5500' });
}

// 诊断各状态
{
  const { service, state } = make();
  assert.deepEqual(await service.diagnoseSnowLuma({ connected: true }), { state: 'ok', hint: '' });
  assert.equal((await service.diagnoseSnowLuma({}, { bridge: { running: false } })).state, 'bridge-down');
  assert.equal((await service.diagnoseSnowLuma({}, { bridge: { running: true, ok: false, error: '401' } })).state, 'bridge-error');
  assert.equal((await service.diagnoseSnowLuma({})).state, 'bridge-not-running');
  state.openPorts = new Set([3000]);
  assert.equal((await service.diagnoseSnowLuma({ connected: false })).state, 'onebot-rejected');
  state.openPorts = new Set([5200]);
  assert.equal((await service.diagnoseSnowLuma({ connected: false })).state, 'needs-login');
  state.openPorts = new Set();
  state.webuiCalls = 0;
  assert.equal((await service.diagnoseSnowLuma({ connected: false })).state, 'not-running');
}

// 启动：skip / 未允许 / 已登录 / 登录页 / 缺 launcher / 成功
{
  const saved = process.env.SURFCORE_SKIP_AUTOSTART;
  process.env.SURFCORE_SKIP_AUTOSTART = '1';
  try {
    const { service } = make();
    const skipped = await service.launchSnowLuma();
    assert.equal(skipped.skipped, true);
  } finally {
    if (saved === undefined) delete process.env.SURFCORE_SKIP_AUTOSTART;
    else process.env.SURFCORE_SKIP_AUTOSTART = saved;
  }

  const { service, state } = make();
  state.snow = { launcherPath: launcherRoot };
  assert.equal((await service.launchSnowLuma()).ok, false, 'allowLaunch=false 必须拒绝');

  state.snow = { launcherPath: launcherRoot, allowLaunch: true };
  state.openPorts = new Set([3000]);
  assert.equal((await service.launchSnowLuma()).already, true);

  state.openPorts = new Set([5200]);
  const login = await service.launchSnowLuma();
  assert.equal(login.needsLogin, true);
  assert.equal(login.opened, true);
  assert.equal(state.spawnCalls.length, 1);

  fs.unlinkSync(launcher);
  state.openPorts = new Set();
  assert.equal((await service.launchSnowLuma()).ok, false, '缺 launcher 必须报错');

  fs.writeFileSync(launcher, '@echo off\n', 'utf8');
  state.webuiCalls = 0;
  state.openPorts = new Set();
  state.spawnCalls.length = 0;
  const started = await service.launchSnowLuma();
  assert.equal(started.started, true);
  assert.equal(started.opened, true);
  assert.equal(state.spawnCalls.length >= 1, true);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-service-snowluma');
