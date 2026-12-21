#!/usr/bin/env node
/** 第三十一刀：overview 路由字段契约。 */
import assert from 'node:assert/strict';
import { createOverviewHandler } from '../lib/routes/overview.js';

const calls = [];
const handler = createOverviewHandler({
  readAll: () => ({ unified: { admin: { qq: '12345' } }, qq: { ownerQQ: '12345', allow: { groups: ['1'], private: ['2'] } } }),
  readQqConfig: () => ({ config: { snowluma: { launcherPath: 'C:/snow', allowLaunch: true } } }),
  bridgeStatus: async () => ({ running: true, snowluma: { everConnected: true } }),
  biliToQqStatus: () => ({ ok: true, running: false }),
  memoryStatus: () => ({ paths: { memory: 'M' } }),
  diagnoseSnowLuma: async () => { calls.push(['diagnose']); return { state: 'ok', hint: '' }; },
  findSnowLumaInstall: () => ({ ok: true, root: 'C:/snow' }),
  resolvePersonaFile: () => 'P',
  readTextFile: () => 'persona-text',
  parseModeState: () => ({ localMode: 'reserved2', localRole: 'role' }),
  ctx: { get: (name) => name === 'settings' ? { describe: () => [{ ns: 'qq-mode', value: { mode: { value: 'reserved2' } } }] } : null },
  launchStatus: async () => ({ pet: { running: true } }),
  VERSION: '1.0.0',
  PRIVACY_POLICY_VERSION: 3,
  memoryV2Stats: () => ({ short: 1, long: 2, critical: 3, categories: 4 }),
  characterPaths: (id) => ({ dir: `D:${id}` }),
  readCurrentCharacter: () => ({ id: 'char-a', name: '小测', epoch: 2, switchedAt: 't' }),
  adminSummary: (admin) => ({ qq: admin?.qq ?? '' }),
  alignStats: () => ({ links: 1 }),
  platforms: { list: () => [{ id: 'qq' }] },
  extensionHost: { describe: () => [{ id: 'ext' }] },
  platformStartState: () => ({ qq: true, bili: false, pet: false, voice: false, voicePack: 'voice-local' }),
  updates: { status: () => ({ pending: 0 }) },
  getSchedulerStatus: () => ({ running: false, lastError: null }),
  orchestrator: { status: (ctx) => ({ running: ctx.bridgeRunning === true, schedulerRunning: ctx.schedulerRunning === true }) },
  subsystems: { status: () => ({ ok: true, switches: { main: false }, main: { running: false } }) },
  tokenBudget: { contextSummary: ({ days }) => ({ days, categories: { main: { currentTokens: 1234 } } }) },
  BACKUP_DIR: 'B',
  pathSummary: () => ({ root: 'R' }),
  activeMemoryPaths: () => ({ qqForBili: 'Q' }),
  PLUGIN_LOG: 'L',
  QQ_CONFIG: 'QCONF',
  BILI_CONFIG: 'BCONF',
  ALIGN_FILE: 'ALIGN',
  mtimeIso: () => 'mtime',
  fileInfo: (file) => ({ file }),
  unwrapSchemaValue: (value) => value?.value ?? value ?? null,
  // P15-R1：外壳横幅读它（只读内存结论，不触发探测）。
  securityRuntime: {
    securitySummary: () => ({ developerMode: false, exposureStatus: 'loopback', blocked: false, ackRemainingMs: 0, code: '', reason: '' }),
  },
});

const result = await handler.overview();
assert.equal(result.ok, true);
assert.equal(result.version, '1.0.0');
assert.equal(result.privacyPolicyVersion, 3);
assert.deepEqual(result.bridge, { running: true, snowluma: { everConnected: true } });
assert.deepEqual(result.bili, { ok: true, running: false });
assert.deepEqual(result.memory, { paths: { memory: 'M' } });
assert.deepEqual(result.memoryV2, { short: 1, long: 2, critical: 3, categories: 4 });
assert.deepEqual(result.platformStart, { qq: true, bili: false, pet: false, voice: false, voicePack: 'voice-local' });
assert.deepEqual(result.scheduler, { running: false, lastError: null });
assert.deepEqual(result.context, { days: 7, categories: { main: { currentTokens: 1234 } } });
assert.deepEqual(result.launch, { pet: { running: true } });
assert.deepEqual(result.orchestrator, { running: true, schedulerRunning: false });
assert.deepEqual(result.subsystems, { ok: true, switches: { main: false }, main: { running: false } });
assert.equal(result.snowluma.detected, true);
assert.equal(result.snowluma.everConnected, true);
assert.deepEqual(result.snowluma.diagnosis, { state: 'ok', hint: '' });
assert.equal(result.mode.local, 'reserved2');
assert.equal(result.mode.dsh, 'reserved2');
assert.equal(result.mode.ownerQQ, '12345');
assert.equal(result.persona.chars, 'persona-text'.length);
assert.deepEqual(result.character, { id: 'char-a', name: '小测', epoch: 2, switchedAt: 't' });
assert.deepEqual(result.paths, { root: 'R', memory: 'M', backupDir: 'B' });
assert.deepEqual(result.files, { pluginLog: { file: 'L' }, qqConfig: { file: 'QCONF' }, biliConfig: { file: 'BCONF' }, alignment: { file: 'ALIGN' }, qqForBili: { file: 'Q' } });
assert.equal(calls.some((c) => c[0] === 'diagnose'), true);
// P15-R1：安全摘要也要出现在 overview 里（外壳横幅依赖它，缺了就不显示）。
assert.deepEqual(result.security, { developerMode: false, exposureStatus: 'loopback', blocked: false, ackRemainingMs: 0, code: '', reason: '' });

// P36-R4：?timings=1 返回分段耗时，形状不变。
const timed = await handler.overview({ timings: true });
assert.ok(timed.timings && timed.timings.totalMs >= 0, 'timings.totalMs 存在');
assert.ok(timed.timings.steps.bridge >= 0, 'timings.steps.bridge 存在');
assert.equal(timed.version, '1.0.0');

console.log('✓ test-overview-route');
