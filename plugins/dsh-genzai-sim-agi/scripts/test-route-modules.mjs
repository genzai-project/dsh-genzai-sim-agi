#!/usr/bin/env node
/** 第二刀：character-home / config handler 已迁出 index；路由表引用新 handler。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCharacterHomeHandlers } from '../lib/routes/character-home.js';
import { createConfigHandler } from '../lib/routes/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const index = fs.readFileSync(path.join(plugin, 'lib', 'index.js'), 'utf8');
const register = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'register.js'), 'utf8');
const routes = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'api.js'), 'utf8');

for (const name of ['handleCharacterCard', 'handleInnerState', 'handleSkills', 'handleMemoryV2', 'handleConfig']) {
  assert.ok(!index.includes(`async function ${name}`), `index.js 仍定义 ${name}`);
}
// 第十三/十四刀：诊断、DSH 代理、桥接控制面已搬到独立 handler 模块。
for (const name of ['handleDiagnostics', 'handleDshRepair', 'handleBridge', 'proxyDshModel', 'proxyDshEffort', 'proxyDshFollowDefault']) {
  assert.ok(!index.includes(`function ${name}`), `index.js 仍定义 ${name}`);
}
for (const name of ['createDiagnosticsHandler', 'createDshHandlers', 'createBridgeHandler']) {
  assert.ok(register.includes(name), `register 未装配 ${name}`);
}
for (const key of ['h.diagnostics', 'h.bridge', 'h.dshModel', 'h.dshRepair']) {
  assert.ok(routes.includes(key), `路由表未引用 ${key}`);
}
assert.ok(register.includes('createCharacterHomeHandlers') && register.includes('createConfigHandler'), 'register 未装配新 handler');
assert.ok(routes.includes('h.characterCard') && routes.includes('h.config'), '路由表未引用新 handler');
assert.ok(index.includes('createRouteRegistrar'), 'index 未装配 createRouteRegistrar');
assert.ok(!index.includes('function route('), 'index.js 仍定义 route()');
assert.ok(!index.includes('createCharacterHomeHandlers'), 'index.js 仍直接构造 handler');
assert.ok(register.includes('createOverviewHandler') && register.includes('createMiscHandlers'), 'register 未装配 overview/misc');

// 第三十刀：index 只装配 services，不再自己定义 launch/install/snowluma/startup/scheduler helper。
for (const name of [
  'startSchedulerNow', 'startComponent', 'installChecks', 'launchSnowLuma',
  'watchStartupCompletion', 'maybeAutoStartBridge', 'diagnoseSnowLuma', 'portOpen',
]) {
  assert.ok(!index.includes(`function ${name}`) && !index.includes(`async function ${name}`) && !index.includes(`const ${name}`),
    `index.js 仍定义 ${name}`);
}
for (const factory of [
  'createRuntimeControl', 'createSnowLumaService', 'createInstallService',
  'createLaunchService', 'createStartupService',
]) {
  assert.ok(index.includes(factory), `index 未装配 ${factory}`);
}

const service = {
  snapshot: () => ({ ok: true }),
  action: () => ({ ok: true }),
  read: () => ({ ok: true }),
  save: () => ({ ok: true }),
  remove: () => ({ ok: true }),
};
const handlers = createCharacterHomeHandlers({
  json() {}, readBody: async () => ({}),
  characterCardService: { ...service, patch: service.save, applyTemplate: service.save, addField: service.save, removeField: service.save, restoreFields: service.save, preview: service.read, dropLegacy: service.save, generate: service.save, extract: service.save },
  innerStateService: service, skillsService: service, memoryV2Service: service,
  modelComplete: { complete: async () => '' },
});
for (const name of ['characterCard', 'innerState', 'skills', 'memoryV2']) {
  assert.equal(typeof handlers[name], 'function', `缺少 handler ${name}`);
}

const config = createConfigHandler({
  json() {}, readBody: async () => ({}),
  readAll: () => ({}), pathSummary: () => ({}), listBackups: () => [],
  fileStamp: () => '', isStale: () => false,
  QQ_CONFIG: '', BILI_CONFIG: '', STATE_DIR: '', QQBOT_ROOT: '',
  readQqConfig: () => ({ config: {} }), readBiliConfig: () => ({ config: {} }), readUnified: () => ({ config: {} }),
  adminFromSources: () => ({}), projectAdminSave: () => ({ qq: {}, bili: {}, unified: {} }),
  normalizeAllowlist: () => ({ allow: {}, warnings: [] }),
  saveQqConfig: () => ({}), saveBiliConfig: () => ({}), saveUnified: () => ({}),
  readPackCharacters: () => ({ characters: [] }), validateCharacter: () => ({ ok: true }), portOpen: async () => true,
  writeAlignmentBriefs() {}, runMemoryCardMaintenance: async () => ({}), syncQqToBili: () => ({}),
  startSyncTimer() {}, platformStartState: () => ({}),
  bridgeStatus: async () => ({ running: false }), stopAllBridgeSessions: async () => {}, resetBiliSchedulerSession: async () => ({ reset: false }),
  restartBridge: async () => ({ ok: true }), currentDshUrl: () => '',
  getScheduler: () => null, getLegacyMemoryEngine: () => false,
});
assert.equal(typeof config, 'function', 'config handler 不是函数');

console.log('✓ test-route-modules');
