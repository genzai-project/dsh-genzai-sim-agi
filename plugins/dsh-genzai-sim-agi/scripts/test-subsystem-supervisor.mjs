// 宿主总控：主循环开关 -> 建会话/引导；关掉 -> 停；创建失败 -> 结构化状态。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../lib/subsystems/supervisor.js';
import { createSubsystemSessionManager } from '../lib/subsystems/sessions.js';
import { readSubsystemState } from '../../../src/subsystems/state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function makeCtx({ inspectFails = true, createError = null } = {}) {
  const calls = [];
  const sessionController = {
    inspect: async (id) => { calls.push(['inspect', id]); if (inspectFails) throw new Error('session not found'); },
    create: async (params) => { calls.push(['create', params]); if (createError) throw createError; },
    prompt: async (params) => { calls.push(['prompt', params]); return { ok: true }; },
    cancel: async (params) => { calls.push(['cancel', params]); },
  };
  const workspaceController = {
    create: async ({ path: dir }) => { calls.push(['workspace', dir]); return { created: true, workspace: { workspaceId: 'ws-1' } }; },
    rename: async (params) => { calls.push(['rename', params]); },
    archiveSession: async (params) => { calls.push(['archive', params]); },
  };
  return {
    calls,
    sessionController,
    get: (name) => (name === 'sessionController' ? sessionController : name === 'workspaceController' ? workspaceController : null),
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-supervisor-'));
try {
  // 会话管理：inspect 失败才 create；已有会话复用
  {
    const ctx = makeCtx();
    const manager = createSubsystemSessionManager({ ctx, dshHome: tmp, pluginLog: () => {} });
    const first = await manager.ensureSession({ sessionId: 's-main', workspacePath: path.join(tmp, 'main'), title: '主循环', preset: 'genzai-main' });
    ok(first.ok === true && first.created === true, '会话不存在时创建');
    const createCall = ctx.calls.find(([kind]) => kind === 'create');
    ok(createCall?.[1]?.agentPreset === 'genzai-main', '创建会话挂 genzai-main');
    ok(createCall?.[1]?.workspaceId === 'ws-1', '创建会话用 workspaceId');
    ctx.sessionController.inspect = async () => {};
    const second = await manager.ensureSession({ sessionId: 's-main', workspacePath: path.join(tmp, 'main'), preset: 'genzai-main' });
    ok(second.ok === true && second.created === false, '已有会话复用不重建');
  }

  // 主循环开关：打开 -> 建会话 + 引导；关掉 -> 停
  {
    let config = { admin: { displayName: '主人' }, subsystems: { main: { enabled: true }, work: { enabled: true }, bili: { enabled: false }, qq: { enabled: false } } };
    const ctx = makeCtx();
    const supervisor = createSubsystemSupervisor({
      ctx,
      dshHome: tmp,
      readQqConfig: () => ({ config }),
      readCurrentCharacter: () => ({ id: 'c1', name: '小测', dir: tmp }),
      characterPaths: () => ({ dir: tmp }),
      pluginLog: () => {},
      bridgeStatus: async () => ({ running: false }),
      startBridge: async () => ({ ok: true, started: true }),
      currentDshUrl: () => 'http://127.0.0.1:1',
      getSchedulerStatus: () => ({ running: false }),
    });
    const first = await supervisor.reconcile();
    ok(first.main.running === true, '主循环开关打开后 running=true');
    ok(first.switches.main === true && first.switches.work === true, '状态返回开关');
    const prompt = ctx.calls.find(([kind]) => kind === 'prompt');
    ok(prompt?.[1]?.sessionId === 'genzai-main-c1', '主循环会话 id 固定');
    const bootstrapText = String(prompt?.[1]?.content?.[0]?.text ?? '');
    ok(bootstrapText.includes('【主循环】') && bootstrapText.includes('【必读清单】'), '引导提示词');
    ok(String(prompt?.[1]?.content?.[0]?.text ?? '').includes('【会话令牌】'), '引导带令牌');
    const state = readSubsystemState(tmp, 'c1');
    ok(state.sessions.main === 'genzai-main-c1', '会话 id 落 state');
    ok(fs.existsSync(path.join(tmp, 'subsystems', 'principals.json')), '主循环令牌落盘');

    // 再对一次状态：不重复引导
    const promptCount = ctx.calls.filter(([kind]) => kind === 'prompt').length;
    await supervisor.reconcile();
    ok(ctx.calls.filter(([kind]) => kind === 'prompt').length === promptCount, '已在跑时不重复引导');

    // 关总开关：停
    config = { ...config, subsystems: { ...config.subsystems, main: { enabled: false }, work: { enabled: false } } };
    const off = await supervisor.reconcile();
    ok(off.main.running === false, '关总开关后主循环停');
  }

  // 创建失败：状态里给可操作错误，不反复刷
  {
    const ctx = makeCtx({ createError: new Error('preset genzai-main missing') });
    const supervisor = createSubsystemSupervisor({
      ctx,
      dshHome: tmp,
      readQqConfig: () => ({ config: { subsystems: { main: { enabled: true } } } }),
      readCurrentCharacter: () => ({ id: 'c2', name: '小测', dir: tmp }),
      characterPaths: () => ({ dir: tmp }),
      pluginLog: () => {},
      bridgeStatus: async () => ({ running: true }),
      startBridge: async () => ({ ok: true }),
      getSchedulerStatus: () => ({ running: false }),
    });
    const status = await supervisor.reconcile();
    ok(status.main.running === false && /创建子系统会话失败/.test(status.main.error), '创建失败给结构化错误');
  }

  // 没有角色：不启动
  {
    const supervisor = createSubsystemSupervisor({
      ctx: makeCtx(),
      dshHome: tmp,
      readQqConfig: () => ({ config: { subsystems: { main: { enabled: true } } } }),
      readCurrentCharacter: () => null,
      characterPaths: () => ({ dir: tmp }),
      pluginLog: () => {},
      bridgeStatus: async () => ({ running: false }),
      startBridge: async () => ({ ok: true }),
      getSchedulerStatus: () => ({ running: false }),
    });
    const status = await supervisor.reconcile();
    ok(status.ready === false && status.main.running === false, '没有角色时不启动主循环');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-subsystem-supervisor 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-supervisor 通过');
