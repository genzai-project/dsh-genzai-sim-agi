#!/usr/bin/env node
/** 第七刀：voice/browse/pet 已迁出 index；P66-R1 起 pet 控制面单独一个 handler 模块。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVoicePetHandlers } from '../lib/routes/voice-pet.js';
import { createPetHandlers } from '../lib/routes/pet.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const index = fs.readFileSync(path.join(plugin, 'lib', 'index.js'), 'utf8');
const register = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'register.js'), 'utf8');
const routes = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'api.js'), 'utf8');
for (const name of ['handleVoice', 'handleBrowse', 'handlePet']) {
  assert.ok(!index.includes(`async function ${name}`), `index 仍定义 ${name}`);
}
assert.ok(register.includes('createVoicePetHandlers'), 'register 未装配 voice/browse handler');
assert.ok(register.includes('createPetHandlers'), 'register 未装配 pet handler');
assert.ok(routes.includes('h.voice') && routes.includes('h.pet') && routes.includes('h.browse'), '路由表未引用 voice/pet');

const voiceHandlers = createVoicePetHandlers({
  API_PREFIX: '/api', json() {}, readBody: async () => ({}), callBridge: async () => ({}),
  consoleBase: () => '', consoleToken: () => '',
});
for (const name of ['voice', 'browse']) {
  assert.equal(typeof voiceHandlers[name], 'function', `缺少 handler ${name}`);
}
assert.ok(!('pet' in voiceHandlers), 'voice-pet 不应再带 pet handler（已拆到 routes/pet.js）');

// 桌宠控制面：只测装配面（端点行为在 test-route-pet.mjs）。
const calls = [];
const petHandlers = createPetHandlers({
  API_PREFIX: '/api', json: (res, status, data) => { calls.push({ status, data }); },
  readBody: async () => ({}), pluginLog() {},
  petRuntime: {
    status: () => ({ installed: true, running: false }),
    settings: () => ({ autoStart: true }),
    configure: () => ({}),
    start: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    restart: async () => ({ ok: true }),
    resetPosition: () => ({ ok: true }),
  },
  petChat: { status: () => ({}) }, petApi: { hostFile: '' }, STATE_DIR: '',
});
assert.equal(typeof petHandlers.pet, 'function', '缺少 handler pet');
const res = { writeHead() {}, end() {} };
await petHandlers.pet({ method: 'GET', headers: { host: '127.0.0.1' } }, res, new URL('http://127.0.0.1/api/pet/status'));
assert.equal(calls[0]?.status, 200, '/pet/status 返回 200');
assert.equal(calls[0]?.data?.installed, true, '/pet/status 透传运行时状态');
console.log('✓ test-voice-pet-routes');
