#!/usr/bin/env node
/** 第三十一刀：character-runtime 服务（管理员投影/迁移/切换/归档）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCharacterRuntime } from '../lib/services/character-runtime.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-char-runtime-'));
const stateDir = path.join(tmp, 'state');
fs.mkdirSync(stateDir, { recursive: true });
const backupDir = path.join(tmp, 'backups');
fs.mkdirSync(backupDir, { recursive: true });

function make(overrides = {}) {
  const calls = [];
  const state = {
    qq: { config: { admin: {} }, hasUserFile: true },
    unified: { hasAdmin: false, config: {} },
    bili: { config: {} },
    currentAdmin: { qq: '12345', biliMid: '' },
    bridge: { running: true },
    migration: { ok: true, migrated: false },
    current: { id: 'char-old', name: '旧角色' },
    legacy: false,
    roleState: { mode: 'active' },
    rcScheduler: null,
    rcStatus: { running: false },
    stopOk: true,
    ...overrides,
  };
  const runtimeControl = {
    getScheduler: () => state.rcScheduler,
    setScheduler: (value) => { state.rcScheduler = value; calls.push(['setScheduler', value]); },
    getSchedulerStatus: () => state.rcStatus,
    setSchedulerStatus: (value) => { state.rcStatus = value; calls.push(['setSchedulerStatus', value]); },
    startSchedulerNow: (opts) => { calls.push(['startSchedulerNow', opts]); return state.rcStatus; },
  };
  const service = createCharacterRuntime({
    readQqConfig: () => state.qq,
    readUnified: () => state.unified,
    readBiliConfig: () => state.bili,
    saveQqConfig: (patch) => calls.push(['saveQqConfig', patch]),
    adminFromSources: () => state.currentAdmin,
    normalizeAdmin: (value) => ({ ...value }),
    projectAdminSave: () => ({ qq: { admin: { qq: '12345' } } }),
    bridgeStatus: async () => state.bridge,
    restartBridge: async () => { calls.push(['restartBridge']); return { ok: true }; },
    stopBridge: async () => { calls.push(['stopBridge']); return state.stopOk ? { ok: true } : { ok: false, error: 'stop failed' }; },
    startBridge: async () => { calls.push(['startBridge']); return { ok: true }; },
    callBridge: async (suffix) => {
      calls.push(['callBridge', suffix]);
      if (suffix === '/api/sessions') return { ok: true, data: { sessions: [{ key: 'group:1' }, { key: 'private:2' }] } };
      return { ok: true, data: {} };
    },
    currentDshUrl: () => 'http://127.0.0.1:6520',
    runtimeControl,
    readCurrentCharacter: () => state.current,
    characterDetail: () => ({ character: { id: 'char-new', name: '新角色' } }),
    beforeSwitchSnapshot: (id) => calls.push(['beforeSwitchSnapshot', id]),
    // P60-R8：切换只经 identity-switch（fleet 真源 + current 镜像），本服务不再自己写指针。
    identitySwitch: {
      apply: async (id) => {
        calls.push(['identitySwitch', id]);
        return { ok: true, foregroundId: id, current: { id, name: '新角色', epoch: 2 } };
      },
    },
    migrateIfNeeded: () => state.migration,
    resolvePersonaFile: () => path.join(tmp, 'persona.md'),
    memoryCardIdle: async () => { calls.push(['memoryCardIdle']); },
    runMemoryCardMaintenance: async () => { calls.push(['runMemoryCardMaintenance']); },
    getLegacyMemoryEngine: () => state.legacy,
    maskPath: (p) => p,
    readJson: () => state.roleState,
    writeJsonAtomic: (file, obj) => calls.push(['writeJsonAtomic', file, obj]),
    QQ_STATE_DIR: () => stateDir,
    MEMORY_DIR: path.join(tmp, 'memory'),
    BILI_DIR: path.join(tmp, 'bili'),
    BACKUP_DIR: backupDir,
    pluginLog: (line) => calls.push(['log', line]),
    fs, path,
  });
  return { service, calls, state };
}

assert.throws(() => createCharacterRuntime({}), /缺少依赖/);

// 管理员投影：有变化才写；无变化不写
{
  const m = make();
  m.service.ensureAdminProjection();
  assert.equal(m.calls.filter((c) => c[0] === 'saveQqConfig').length, 1);
  const same = make({ currentAdmin: { qq: '', biliMid: '' } });
  same.service.ensureAdminProjection();
  assert.equal(same.calls.filter((c) => c[0] === 'saveQqConfig').length, 0);
}

// 迁移：disabled / 迁移成功写指针 / 异常返回 ok:false
{
  const saved = process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION;
  process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION = '1';
  try {
    const m = make();
    assert.deepEqual(m.service.ensureCharacterSystem(), { ok: true, skipped: true, reason: 'disabled' });
  } finally {
    if (saved === undefined) delete process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION;
    else process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION = saved;
  }
  const migrated = make({ migration: { ok: true, migrated: true, character: { name: '旧' }, backupDir: 'b' } });
  migrated.service.ensureCharacterSystem();
  assert.equal(migrated.calls.some((c) => c[0] === 'writeJsonAtomic'), true);
}

// 写 current-role.json：保留 silent
{
  const m = make({ roleState: { mode: 'silent' } });
  m.service.writeCharacterRolePointer();
  const write = m.calls.find((c) => c[0] === 'writeJsonAtomic');
  assert.deepEqual(write[2], { role: '旧角色', mode: 'silent' });
}

// 归档：sessions/social-v2 移到 backup
{
  const m = make();
  fs.writeFileSync(path.join(stateDir, 'sessions.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(stateDir, 'social-v2.json'), '{}', 'utf8');
  const archived = m.service.archiveBridgeRuntimeState();
  assert.deepEqual(archived.moved.sort(), ['sessions.json', 'social-v2.json']);
  assert.equal(fs.existsSync(path.join(stateDir, 'sessions.json')), false);
  assert.equal(fs.existsSync(path.join(archived.dir, 'sessions.json')), true);
}

// stopAllBridgeSessions：逐 session reset + socialV2 reset
{
  const m = make();
  await m.service.stopAllBridgeSessions();
  assert.equal(m.calls.filter((c) => c[0] === 'callBridge' && c[1] === '/api/session/reset').length, 2);
  assert.equal(m.calls.some((c) => c[0] === 'callBridge' && c[1] === '/api/socialV2/reset'), true);
}

// switch：already / 完整切换 / 桥接停不下来
{
  const already = make();
  assert.deepEqual(await already.service.switchCharacterEverywhere('char-old'), { ok: true, already: true, current: { id: 'char-old', name: '旧角色' } });

  const m = make();
  m.state.bridge = { running: true };
  m.state.rcScheduler = { retire: async () => { m.calls.push(['retire']); } };
  m.state.rcStatus = { running: true };
  m.state.legacy = true;
  const result = await m.service.switchCharacterEverywhere('char-new');
  assert.equal(result.ok, true);
  assert.equal(result.bridgeRestarted, true);
  assert.equal(m.calls.some((c) => c[0] === 'retire'), true);
  assert.equal(m.calls.some((c) => c[0] === 'stopBridge'), true);
  assert.equal(m.calls.some((c) => c[0] === 'beforeSwitchSnapshot'), true);
  assert.equal(m.calls.some((c) => c[0] === 'identitySwitch' && c[1] === 'char-new'), true, '切换必须经 identity-switch 写两个指针');
  assert.equal(m.calls.some((c) => c[0] === 'startBridge'), true);
  assert.equal(m.calls.some((c) => c[0] === 'startSchedulerNow'), true);

  const failed = make({ stopOk: false });
  failed.state.rcScheduler = { retire: async () => {} };
  failed.state.rcStatus = { running: true };
  await assert.rejects(() => failed.service.switchCharacterEverywhere('char-new'), /桥接没停下来/);
  assert.equal(failed.calls.some((c) => c[0] === 'startSchedulerNow'), true);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-service-character-runtime');
