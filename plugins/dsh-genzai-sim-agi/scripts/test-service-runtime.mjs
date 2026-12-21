#!/usr/bin/env node
/** 第三十刀：platform-start + scheduler 控制服务。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntimeControl } from '../lib/services/runtime-control.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-runtime-'));
const cred = path.join(tmp, 'bili.cred');

function make(overrides = {}) {
  const calls = [];
  const state = {
    starts: [],
    platforms: { qq: false, bili: false, pet: false, voice: false, voicePack: 'voice-local' },
    failStart: false,
    schedulerStatus: null,
  };
  const service = createRuntimeControl({
    ctx: { marker: 'ctx' },
    readUnified: () => ({ config: { platforms: { start: state.platforms } } }),
    readCurrentCharacter: () => ({ id: 'char-a' }),
    DSH_HOME: tmp,
    PROJECT_ROOT: tmp,
    BILI_CRED: cred,
    BILI_MJS: 'bili.mjs',
    BILI_WORKSPACE_TITLE: 'B站',
    biliWorkspacePath: (home) => path.join(home, 'bili-ws'),
    startScheduler: (ctx, opts) => {
      calls.push(['startScheduler', ctx, opts]);
      if (state.failStart) throw new Error('scheduler boom');
      return { stop() { calls.push(['stop']); }, retire: async () => { calls.push(['retire']); } };
    },
    tokenBudget: { marker: 'budget' },
    orchestrator: { marker: 'orchestrator' },
    pluginLog: (line) => calls.push(['log', line]),
    fs, path,
    ...overrides,
  });
  return { service, calls, state };
}

assert.throws(() => createRuntimeControl({}), /缺少依赖/);

// platformStartState / platformStartEnabled
{
  const { service, state } = make();
  assert.deepEqual(service.platformStartState(), { qq: false, bili: false, voice: false, voicePack: 'voice-local' });
  state.platforms = { qq: true, bili: true, pet: true, voice: true, voicePack: 'voice-cloud' };
  assert.deepEqual(service.platformStartState(), { qq: true, bili: true, voice: true, voicePack: 'voice-cloud' });
  assert.equal(service.platformStartEnabled('qq'), true);
  assert.equal(service.platformStartEnabled('bili'), true);
}

// 自动启动关闭：不 start
{
  const { service, calls } = make();
  const status = service.startSchedulerNow();
  assert.equal(status.running, false);
  assert.equal(status.disabled, true);
  assert.equal(calls.filter((c) => c[0] === 'startScheduler').length, 0);
  assert.equal(calls.some((c) => c[0] === 'log' && String(c[1]).includes('自动启动关闭')), true);
}

// manual 绕过开关，但未登录跳过
{
  const { service, calls } = make();
  try { fs.unlinkSync(cred); } catch {}
  const status = service.startSchedulerNow({ manual: true });
  assert.equal(status.running, false);
  assert.equal(status.reason, 'not-logged-in');
  assert.equal(calls.filter((c) => c[0] === 'startScheduler').length, 0);
}

// 登录后可启动；重复调用不重复 start
{
  fs.writeFileSync(cred, 'x', 'utf8');
  const { service, calls } = make();
  const status = service.startSchedulerNow({ manual: true });
  assert.equal(status.running, true);
  assert.equal(status.sessionId, 'bili-whale-char-a-project');
  const start = calls.find((c) => c[0] === 'startScheduler');
  assert.equal(start[1].marker, 'ctx');
  assert.equal(start[2].workspacePath, path.join(tmp, 'bili-ws'));
  assert.equal(start[2].cwd, path.join(tmp, 'bili-ws'));
  assert.equal(start[2].workspaceTitle, 'B站');
  const again = service.startSchedulerNow({ manual: true });
  assert.equal(again, status);
  assert.equal(calls.filter((c) => c[0] === 'startScheduler').length, 1);
}

// stop 幂等
{
  const { service, calls } = make();
  service.startSchedulerNow({ manual: true });
  const stopped = service.stopSchedulerNow();
  assert.equal(stopped.wasRunning, true);
  assert.equal(stopped.scheduler.running, false);
  assert.equal(calls.filter((c) => c[0] === 'stop').length, 1);
  const second = service.stopSchedulerNow();
  assert.equal(second.wasRunning, false);
  assert.equal(calls.filter((c) => c[0] === 'stop').length, 1);
}

// reset：retire + 新 epoch sessionId + 重新 start
{
  const { service, calls } = make();
  service.startSchedulerNow({ manual: true });
  const reset = await service.resetBiliSchedulerSession();
  assert.equal(reset.reset, true);
  assert.equal(reset.started, true);
  assert.equal(calls.filter((c) => c[0] === 'retire').length, 1);
  assert.match(String(reset.sessionId), /^bili-whale-char-a-r\d+-project$/);
  assert.equal(service.getSchedulerStatus().sessionId, reset.sessionId);
  const notRunning = make().service;
  assert.deepEqual(await notRunning.resetBiliSchedulerSession(), { reset: false, reason: 'not-running' });
}

// 启动失败：lastError 可见，不假装 running
{
  const { service, state } = make({});
  state.failStart = true;
  const status = service.startSchedulerNow({ manual: true });
  assert.equal(status.running, false);
  assert.match(String(status.lastError), /scheduler boom/);
}

// getter/setter 供 characters/config handler 继续使用
{
  const { service } = make();
  service.setSchedulerStatus({ running: true, sessionId: 'x' });
  assert.equal(service.getSchedulerStatus().sessionId, 'x');
  service.setScheduler({ marker: 'scheduler' });
  assert.equal(service.getScheduler().marker, 'scheduler');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-service-runtime');
