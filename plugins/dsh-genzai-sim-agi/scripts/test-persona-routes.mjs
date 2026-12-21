#!/usr/bin/env node
/** 第四刀：persona/limit/group handler 已迁出 index；工厂可用。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPersonaHandlers } from '../lib/routes/persona.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const index = fs.readFileSync(path.join(plugin, 'lib', 'index.js'), 'utf8');
const register = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'register.js'), 'utf8');
const routes = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'api.js'), 'utf8');
for (const name of ['handlePersona', 'handlePersonaLayers', 'handlePersonaTemplate', 'handlePersonaClassify', 'handleLimitMute', 'handleGroupPolicy']) {
  assert.ok(!index.includes(`async function ${name}`), `index 仍定义 ${name}`);
}
assert.ok(register.includes('createPersonaHandlers'), 'register 未装配 persona handler');
assert.ok(routes.includes('h.persona'), '路由表未引用 persona handler');

const handler = createPersonaHandlers({
  json() {}, readBody: async () => ({}), callBridge: async () => ({ ok: true, data: {} }),
  personaClassifier: { classify: async () => ({ core: '', tone: '', daily: '', scenes: {} }) },
  personaLayerSnapshot: () => ({ ok: true }), personaTemplate: () => ({ ok: true }), savePersonaLayer: () => ({ ok: true }),
  activePersonaLayers: () => null, resolvePersonaFile: () => '', readTextFile: () => '', mtimeIso: () => '',
  listBackups: () => [], BACKUP_DIR: '', safeBackupName: () => '', backupFile: () => '', writeTextAtomic() {},
  readCurrentCharacter: () => null, touchCharacter() {}, scanText: () => ({ secrets: [], pii: [] }),
  readUnified: () => ({ config: {} }), readQqConfig: () => ({ config: {} }), adminSummary: () => ({}),
});
for (const name of ['persona', 'personaLayers', 'personaTemplate', 'personaClassify', 'limitMute', 'groupPolicy']) {
  assert.equal(typeof handler[name], 'function', `缺少 handler ${name}`);
}
console.log('✓ test-persona-routes');
