#!/usr/bin/env node
/** 第三刀：handleCharacters 已迁出 index；工厂可处理 GET。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCharactersHandler } from '../lib/routes/characters.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const index = fs.readFileSync(path.join(plugin, 'lib', 'index.js'), 'utf8');
const register = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'register.js'), 'utf8');
const routes = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'api.js'), 'utf8');
assert.ok(!index.includes('async function handleCharacters'), 'index 仍定义 handleCharacters');
assert.ok(register.includes('createCharactersHandler'), 'register 未装配 characters handler');
assert.ok(routes.includes('h.characters'), '路由表未引用 characters handler');

const body = [];
const handler = createCharactersHandler({
  json: (res, status, value) => body.push({ status, value }),
  readBody: async () => ({}),
  pluginLog() {},
  characterDetail: (id) => ({ ok: true, id }),
  characterOverview: () => ({ ok: true, current: null }),
  createCharacterFromPayload: () => ({ ok: true }),
  switchCharacterEverywhere: async () => ({ ok: true }),
  updateCharacterFromPayload: () => ({ ok: true }),
  renameCharacter: () => ({ ok: true }),
  writeCharacterRolePointer() {},
  manualSnapshot: () => ({ ok: true }),
  autoSnapshot: () => ({ ok: true }),
  deleteSnapshot: () => ({ ok: true, snapshots: [] }),
  restoreCharacterSnapshot: () => ({ ok: true }),
  deleteCharacter: () => ({ ok: true }),
  readCurrentCharacter: () => null,
  ensureCharacterSystem: () => ({ ok: true }),
  characterMigration: null,
  bridgeStatus: async () => ({ running: false }),
  memoryCardIdle: async () => {},
  stopAllBridgeSessions: async () => {},
  stopBridge: async () => ({ ok: true }),
  archiveBridgeRuntimeState() {},
  startBridge: async () => ({ ok: true }),
  currentDshUrl: () => '',
  startSchedulerNow() {},
  runMemoryCardMaintenance: async () => ({}),
  getScheduler: () => null,
  setScheduler() {},
  getSchedulerStatus: () => ({ running: false }),
  setSchedulerStatus() {},
  getLegacyMemoryEngine: () => false,
});
assert.equal(typeof handler, 'function');
const res = {};
await handler({ method: 'GET' }, res, { searchParams: new URLSearchParams() });
assert.equal(body[0].status, 200);
assert.equal(body[0].value.ok, true);

console.log('✓ test-characters-route');
