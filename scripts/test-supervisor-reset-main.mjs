#!/usr/bin/env node
// @domain main
// @fast
/**
 * test-supervisor-reset-main.mjs —— P69-S1 / D4 BE-1 回归门禁。
 *
 * 现象：P64 把 supervisor 拆成 `supervisor/*` 模块时，`reconcile.js` 的 resetMain 返回处
 * 仍是裸调 `status()`（本地闭包函数已迁到 `views.js` 并挂 `ctx.fns.status`），线上经
 * `lib/routes/subsystems.js` 的 `action=reset-main` 可达 → `ReferenceError`，接口 500。
 * 修法：改走 `ctx.fns.status()`。
 *
 * 本测试从两个层面钉住：
 *   ① 模块级：真实 supervisor（假 ctx/临时目录）调 `resetMain()` 不抛，返回 ok + 状态字段；
 *   ② 路由级：`createSubsystemsHandler` 收 `POST {action:'reset-main'}` 返回 200 + ok，
 *      并带开关/主循环/fleet/目录字段（防止再次只在源码层绿、线上 500）。
 * 另加两条源码钉子，避免有人把 `ctx.fns.status()` 改回去。
 *
 * 只读真实仓库；运行期只写 `os.tmpdir()/genzai-reset-main-*`，结束删除。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { createSubsystemsHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/subsystems.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ERR = [];

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else {
    failures += 1;
    ERR.push(label);
    console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  }
}

/** 假 DSH ctx：只提供子系统会话/工作区控制器；调用记录用于断言。 */
function makeCtx() {
  const calls = [];
  const sessionController = {
    inspect: async (id) => { calls.push(['inspect', id]); throw new Error('session not found'); },
    create: async (params) => { calls.push(['create', params]); return { ok: true }; },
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
    workspaceController,
    get: (name) => (name === 'sessionController' ? sessionController
      : name === 'workspaceController' ? workspaceController : null),
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-reset-main-'));
try {
  const character = { id: 'c1', name: '小测', dir: tmp };
  const config = {
    admin: { displayName: '主人' },
    subsystems: {
      main: { enabled: true }, qq: { enabled: false }, bili: { enabled: false },
      work: { enabled: false }, paint: { enabled: false },
    },
  };
  const ctx = makeCtx();
  const supervisor = createSubsystemSupervisor({
    ctx,
    dshHome: tmp,
    readQqConfig: () => ({ config }),
    readCurrentCharacter: () => character,
    characterPaths: () => ({ dir: tmp }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: false }),
    startBridge: async () => ({ ok: true, started: true }),
    currentDshUrl: () => 'http://127.0.0.1:1',
    getSchedulerStatus: () => ({ running: false }),
  });

  const started = await supervisor.reconcile();
  ok(started.main.running === true, '前置：reconcile 后主循环在跑');
  const createdBeforeReset = ctx.calls.filter(([kind]) => kind === 'create').length;

  // ── ① 模块级：resetMain 本身 ──
  let reset = null;
  let resetError = null;
  try {
    reset = await supervisor.resetMain();
  } catch (error) {
    resetError = error;
  }
  ok(!resetError, 'resetMain 不抛错（BE-1：裸调 status() → ReferenceError）', String(resetError));
  ok(reset?.ok === true, 'resetMain 返回 ok=true');
  ok(reset?.main && typeof reset.main === 'object' && reset.main.running === true, 'resetMain 返回带主循环状态字段');
  ok(reset?.switches?.main === true && Array.isArray(reset?.catalog) && reset?.fleet, 'resetMain 返回带开关/目录/fleet 字段');
  ok(ctx.calls.filter(([kind]) => kind === 'create').length === createdBeforeReset + 1, 'resetMain 重建了一次主循环会话');

  // ── ② 路由级：POST action=reset-main（用户点「重置主循环」走的就是这条）──
  const responses = [];
  const handler = createSubsystemsHandler({
    json: (res, status, body) => responses.push({ status, body }),
    readBody: async (req) => req?.body ?? '',
    supervisor,
    readQqConfig: () => ({ config }),
    saveQqConfig: () => ({ ok: true }),
    pluginLog: () => {},
    readCurrentCharacter: () => character,
    characterPaths: () => ({ dir: tmp }),
  });
  let routeError = null;
  try {
    await handler({ method: 'POST', body: JSON.stringify({ action: 'reset-main' }) }, {});
  } catch (error) {
    routeError = error;
  }
  ok(!routeError, '路由 action=reset-main 不抛（拆分回归时这里 500）', String(routeError));
  const last = responses[responses.length - 1];
  ok(responses.length === 1 && last?.status === 200, '路由 action=reset-main 返回 200');
  ok(last?.body?.ok === true, '路由返回 ok=true');
  ok(last?.body?.main?.running === true && last?.body?.switches?.main === true, '路由返回主循环/开关状态');
  ok(Array.isArray(last?.body?.catalog) && Boolean(last?.body?.fleet), '路由返回目录与 fleet 状态');

  // ── ③ 源码钉子：返回处必须走 ctx.fns.status() ──
  const source = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/reconcile.js'), 'utf8');
  ok(!/return \{ ok: !!runtime\.main\.running, \.\.\.status\(\) \};/.test(source), '源码无裸调 `...status()`');
  ok(/return \{ ok: !!runtime\.main\.running, \.\.\.ctx\.fns\.status\(\) \};/.test(source), '源码走 `...ctx.fns.status()`');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-supervisor-reset-main 失败 ${failures} 项：${ERR.join(' / ')}`);
  process.exit(1);
}
console.log('\n✅ test-supervisor-reset-main 通过');
