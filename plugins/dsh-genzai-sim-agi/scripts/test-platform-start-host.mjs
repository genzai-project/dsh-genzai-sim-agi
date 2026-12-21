/**
 * 自动启动开关的宿主接线（mock ctx，不启动 DSH / 不启停真实进程）。
 *
 * 2026-11-07 语义：platforms.start 只决定插件加载时是否自动拉起；
 * 手动 start-qq / start-bili / start-selected 不再受它拦截。
 * 测试环境用 SURFCORE_SKIP_AUTOSTART=1，让 startComponent 返回 skipped，不产生真实进程。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-platform-host-'));
const stateDir = path.join(tmp, 'surfcore');
fs.mkdirSync(stateDir, { recursive: true });
fs.writeFileSync(path.join(stateDir, 'config.json'), `${JSON.stringify({
  version: 1,
  bridge: { autoStart: false },
  platforms: { start: { qq: false, bili: false, pet: false, voice: false, voicePack: 'voice-local' } },
}, null, 2)}\n`, 'utf8');

process.env.DSH_HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.SURFCORE_SKIP_AUTOSTART = '1';
process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION = '1';
process.env.SURFCORE_DISABLE_MEMORY_TIMER = '1';

const { apply } = await import('../lib/index.js');

const routes = [];
const effects = [];
const ctx = {
  webServer: { register(route) { routes.push(route); return () => {}; } },
  get(name) {
    if (name === 'connection') return { requestRejection: () => false };
    return null;
  },
  effect(fn) { effects.push(fn); return () => {}; },
  sessionController: {
    inspect: async () => ({ events: [] }),
    create: async () => ({}),
    prompt: async () => ({ accepted: true }),
  },
  settings: null,
};

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers ?? {}; },
    end(body = '') { this.body += body; },
  };
}
function fakeReq(method, url, body) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:58750', ...(body ? { 'content-type': 'application/json' } : {}) };
  if (body) {
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  }
  return req;
}
async function invoke(route, method, url, body) {
  const res = fakeRes();
  await route.handler(fakeReq(method, url, body), res);
  return { status: res.statusCode, data: JSON.parse(res.body || '{}') };
}

const allOff = { qq: false, bili: false, voice: false, voicePack: 'voice-local' };

try {
  apply(ctx);
  const api = routes.find((route) => route.path === '/dsh-genzai-sim-agi/api');
  assert.ok(api, 'API 路由没有注册');

  const overview = await invoke(api, 'GET', '/dsh-genzai-sim-agi/api/overview');
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.data.platformStart, allOff, '/overview 的自动启动开关默认三项关闭');
  assert.ok(overview.data.launch?.qq && overview.data.launch?.bili && overview.data.launch?.voice, 'overview 必须带统一 launch 状态');
  assert.equal(overview.data.launch?.pet, undefined, '桌宠是第三方模块，不在总控 launch 状态里');
  assert.equal(overview.data.scheduler.running, false, 'B站 自动启动关闭时生物钟不应自动运行');
  assert.equal(overview.data.scheduler.disabled, true, 'B站 自动启动关闭时 scheduler.disabled 应为 true');

  // 自动启动关闭 ≠ 禁止手动启动：start-qq / start-bili 不再 409。
  for (const action of ['start-qq', 'start-bili']) {
    const res = await invoke(api, 'POST', '/dsh-genzai-sim-agi/api/bridge', { action });
    assert.equal(res.status, 200, `${action} 在自动启动关闭时仍应允许手动启动`);
    assert.equal(res.data.ok, true, `${action} 测试环境应返回 skipped 成功`);
    assert.equal(res.data.skipped, true, `${action} 应使用测试跳过，不真实拉起进程`);
  }

  const selected = await invoke(api, 'POST', '/dsh-genzai-sim-agi/api/bridge', {
    action: 'start-selected', components: ['qq', 'bili'], voicePack: 'voice-local',
  });
  assert.equal(selected.status, 200);
  assert.equal(selected.data.ok, true, '自动启动关闭时手动一键启动仍应成功（测试环境 skipped）');
  assert.equal(selected.data.items?.length, 2, '每个勾选项都要有独立结果');
  assert.ok(selected.data.items.every((item) => item.ok && item.skipped), '每项应返回 skipped 成功');

  const empty = await invoke(api, 'POST', '/dsh-genzai-sim-agi/api/bridge', { action: 'start-selected', components: [] });
  assert.equal(empty.data.code, 'NO_COMPONENTS', '空选择必须结构化拒绝');
  assert.ok(empty.data.hint, '空选择必须给下一步');

  const stopped = await invoke(api, 'POST', '/dsh-genzai-sim-agi/api/bridge', {
    action: 'stop-selected', components: ['qq', 'bili', 'voice'],
  });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.items?.length, 3, '一键停止覆盖 qq/bili/voice');
  assert.ok(stopped.data.items.every((x) => x.ok), '未运行的服务停止应幂等成功');

  // 保存自动启动开关：只写配置，不再停/起正在跑的平台，也不产生黄色提示。
  const saved = await invoke(api, 'POST', '/dsh-genzai-sim-agi/api/config', {
    unified: { platforms: { start: { qq: true, bili: true, pet: true, voice: true, voicePack: 'voice-cloud' } } },
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.platformStart, { qq: true, bili: true, voice: true, voicePack: 'voice-cloud' });
  const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
  assert.deepEqual(onDisk.platforms.start, { qq: true, bili: true, voice: true, voicePack: 'voice-cloud' });
  assert.ok(!(saved.data.warnings ?? []).some((w) => /启动开关已关闭/.test(w)), '保存自动启动不应再产生「开关已关闭」黄色提示');

  console.log('platform-start host wiring OK');
} finally {
  for (const fn of effects) {
    try {
      const dispose = fn();
      if (typeof dispose === 'function') dispose();
    } catch {}
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
