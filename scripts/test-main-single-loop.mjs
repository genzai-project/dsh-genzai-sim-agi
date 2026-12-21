// P14-R7：主循环只允许一个会话——旧会话兜底 abort / 交接必 abort / 关开关也 abort。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-single-'));
const character = { id: 'char-test', name: '测试', dir: tmp };
const cancelled = [];
const archived = [];
const known = new Set();

const ctx = {
  get(name) {
    if (name === 'workspaceController') {
      return {
        create: async () => ({ workspaceId: 'ws-1' }),
        rename: async () => ({}),
        archiveSession: async ({ sessionId }) => { archived.push(sessionId); },
      };
    }
    if (name === 'sessionController') {
      return {
        inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
        create: async ({ sessionId }) => { known.add(sessionId); return {}; },
        rename: async () => ({}),
        selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
        prompt: async () => ({ ok: true }),
        cancel: async ({ sessionId }) => { cancelled.push(sessionId); return {}; },
      };
    }
    return null;
  },
};

const sup = createSubsystemSupervisor({
  ctx,
  dshHome: tmp,
  workRoot: tmp,
  readQqConfig: () => ({
    config: {
      subsystems: { main: { enabled: true } },
      dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  }),
  readCurrentCharacter: () => character,
  characterPaths: () => ({ dir: tmp, innerState: path.join(tmp, 'inner-state.json') }),
  pluginLog: () => {},
  bridgeStatus: async () => ({ running: true }),
  startBridge: null,
  getSchedulerStatus: () => ({ running: false }),
  tokenBudget: null,
  innerStateService: {
    snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
    appendHandoffThought: () => ({ ok: true }),
  },
});

try {
  await sup.reconcile();
  const current = sup.status().main.sessionId;
  ok(Boolean(current), '主循环已启动');

  // 启动清扫：sessions 目录里的旧 main 会话（除当前继承的）都要 abort
  fs.mkdirSync(path.join(tmp, 'sessions', 'ws', 'genzai-main-char-test-sweep'), { recursive: true });
  sup.sweepStaleMainSessions();
  ok(cancelled.includes('genzai-main-char-test-sweep'), '启动清扫旧主循环会话');
  ok(!cancelled.includes(current), '清扫不动当前会话');

  // 旧会话发来事件 → 兜底 abort；同一会话 3 秒内不重复发
  sup.observeSessionEvent({ id: 'genzai-main-char-test-old' }, { type: 'turn/start' });
  sup.observeSessionEvent({ id: 'genzai-main-char-test-old' }, { type: 'assistant/message' });
  ok(cancelled.filter((id) => id === 'genzai-main-char-test-old').length === 1, '旧主循环会话被 abort（节流一次）');

  // 别人的会话不碰
  sup.observeSessionEvent({ id: 'session-user-1' }, { type: 'turn/start' });
  ok(!cancelled.includes('session-user-1'), '不碰非 genzai-main 会话');

  // 交接：即使当前回合不是 active，也要 abort 旧会话
  const handoff = await sup.handoffMain('测试交接');
  ok(handoff.ok === true && handoff.sessionId !== current, '交接创建了新会话');
  ok(cancelled.includes(current), '交接无条件 abort 旧会话');
  ok(archived.includes(current), '旧会话归档');
  const next = sup.status().main.sessionId;
  ok(next === handoff.sessionId, '运行时已切到新会话');

  // 关闭开关：也要 abort 当前会话（不删上下文，只停回合）
  const beforeStop = cancelled.length;
  sup.stop('owner-switch-off');
  ok(cancelled.length > beforeStop && cancelled.includes(next), '关开关也 abort 当前会话');
} finally {
  try { sup.stop('test-end'); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
}

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-main-single-loop 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-main-single-loop 通过');
