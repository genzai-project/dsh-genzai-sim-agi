#!/usr/bin/env node
/** 第七刀：bridge preset 路由工厂（读取/未知预设/备份/还原路径穿越）。 */
import assert from 'node:assert/strict';
import { createPresetRoutes } from '../src/bridge/routes/presets.js';

const calls = [];
const sendJson = (body, status = 200) => calls.push({ body, status });
const PRESET_NAMES = { v1: 'qq-chat', v2: 'qq-chat-v2' };
const routes = createPresetRoutes({
  readBody: async () => ({ preset: 'qq-chat-v2', file: '../evil.yml' }),
  PRESET_NAMES,
  PRESET_BACKUP_DIR: '/tmp/preset-backups',
  knownPresetName: (v) => (v === 'qq-chat' ? 'qq-chat' : v === 'qq-chat-v2' ? 'qq-chat-v2' : null),
  readPresetPromptText: () => ({ text: 'x', prefix: 'hello' }),
  renderPresetPromptYaml: () => 'y',
  presetPromptWarnings: () => [],
  presetPromptBlockers: () => [],
  presetStatus: () => ({ ok: true }),
  presetSourceYaml: () => '/tmp/x.yml',
  installedPresetYaml: () => '/tmp/installed.yml',
  extractPresetPrefix: () => 'hello',
  backupPresetFile: () => '/tmp/backup.yml',
  listPresetBackups: () => [{ file: 'ok.yml' }],
  atomicWriteText: () => {},
  log: () => {},
});

routes.getPrompt({}, {}, { searchParams: new URLSearchParams('preset=nope') }, sendJson);
assert.equal(calls.pop().status, 400);
routes.getPrompt({}, {}, { searchParams: new URLSearchParams('preset=qq-chat-v2') }, sendJson);
assert.equal(calls.pop().body.content, 'hello');
routes.backups({}, {}, { searchParams: new URLSearchParams('preset=qq-chat-v2') }, sendJson);
assert.equal(calls.pop().body.backups[0].file, 'ok.yml');
await routes.restore({}, {}, {}, sendJson);
assert.equal(calls.pop().status, 400);
console.log('✓ test-bridge-preset-routes');
