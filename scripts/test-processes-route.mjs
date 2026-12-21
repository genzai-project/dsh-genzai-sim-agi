// P36-R3：/processes 路由契约——四行状态、残留、随 DSH 启动只写 platforms.start。
import assert from 'node:assert/strict';
import { createProcessesHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/processes.js';

let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };

function makeHandler({ bridge, voice, pet, scheduler, starts = { qq: false, bili: false, voice: false } } = {}) {
  const responses = [];
  const saved = [];
  const handler = createProcessesHandler({
    json: (res, status, payload) => responses.push({ status, payload }),
    readBody: async (req) => JSON.stringify(req?.body ?? {}),
    bridgeStatus: async () => bridge,
    bridgeStaleReason: () => (bridge?.staleReason || ''),
    diagnoseSnowLuma: async () => ({ state: 'bridge-down', hint: '先起桥接' }),
    getSchedulerStatus: () => scheduler,
    localVoiceSnapshot: async () => voice,
    petService: { summary: () => pet },
    platformStartState: () => starts,
    saveUnified: (patch) => { saved.push(patch); },
    fs: { existsSync: () => true },
    BILI_CRED: 'BILI_CRED',
    pluginLog: () => {},
  });
  const call = async (method, body) => {
    responses.length = 0;
    await handler({ method, body }, {});
    return responses[responses.length - 1];
  };
  return { call, saved };
}

const base = makeHandler({
  bridge: {
    running: true, ok: true, port: 3100, pid: 42, staleReason: '桥接还连着旧 DSH（a ≠ b）',
    snowluma: { connected: false, everConnected: true, accountOnline: false },
    sessions: { a: {}, b: {} }, queues: { prompt: [{}, {}], pendingWakeKeys: 1, outbox: { count: 0 } },
  },
  voice: { installed: true, running: true, id: 'voice-local', label: '本地语音包', degraded: false, ports: { voxd: true, gsv: false }, error: '' },
  pet: { installed: false, running: false, pid: null, electronOk: false, electronPath: '', appDir: '' },
  scheduler: { running: true, lastTickAt: '2026-11-28T12:00:00Z', lastError: '', reason: '' },
  starts: { qq: true, bili: false, voice: false },
});

{
  const r = await base.call('GET');
  ok(r.status === 200 && r.payload.ok === true, 'GET 200');
  ok(r.payload.rows.qq.stale === true, 'QQ 残留被标出来');
  ok(r.payload.rows.qq.sessions === 2, '会话数来自桥接快照');
  ok(r.payload.rows.qq.busy === true, '有会话/队列时 busy');
  ok(r.payload.rows.bili.running === true && r.payload.rows.bili.loggedIn === true, 'B站 运行 + 已登录');
  ok(r.payload.rows.voice.running === true && r.payload.rows.voice.installed === true, '本地语音运行');
  ok(r.payload.rows.pet.installed === false, '桌宠未安装');
  ok(r.payload.counts.running === 3 && r.payload.counts.total === 4, '在跑计数 3/4');
  ok(r.payload.autoStart.qq === true && r.payload.autoStart.bili === false, '随 DSH 启动回显');
  pass += 8;
}

{
  const r = await base.call('POST', { action: 'auto-start', id: 'bili', enabled: true });
  ok(r.status === 200 && r.payload.ok === true, 'auto-start 写入成功');
  assert.deepEqual(base.saved[0], { platforms: { start: { bili: true } } });
  pass += 2;

  const petAuto = await base.call('POST', { action: 'auto-start', id: 'pet', enabled: true });
  ok(petAuto.status === 400 && petAuto.payload.code === 'PROCESS_AUTO_ID', '桌宠没有自动启动');
  const badValue = await base.call('POST', { action: 'auto-start', id: 'qq', enabled: 'yes' });
  ok(badValue.status === 400 && badValue.payload.code === 'PROCESS_AUTO_VALUE', '非布尔值被拒');
  const unknown = await base.call('POST', { action: 'nope' });
  ok(unknown.status === 400 && unknown.payload.code === 'PROCESS_ACTION', '未知动作被拒');
  pass += 3;
}

{
  const down = makeHandler({
    bridge: { running: false, error: 'down' },
    voice: { installed: false, running: false, id: '', label: '本地语音包', degraded: true, ports: { voxd: false, gsv: false }, error: 'bridge down' },
    pet: { installed: true, running: true, pid: 9, electronOk: true, electronPath: 'e', appDir: 'a' },
    scheduler: { running: false, lastError: 'not logged in', reason: 'not-logged-in' },
  });
  const r = await down.call('GET');
  ok(r.payload.rows.qq.running === false && r.payload.rows.qq.stale === false, '桥接没跑时不标残留');
  ok(r.payload.rows.voice.degraded === true && r.payload.rows.voice.installed === false, '语音未安装/降级');
  ok(r.payload.rows.pet.running === true && r.payload.rows.pet.pid === 9, '桌宠状态');
  ok(r.payload.counts.running === 1, '只有桌宠在跑');
  pass += 4;
}

console.log(`✅ test-processes-route：${pass} 项通过`);
