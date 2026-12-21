// P14-R2：会话继承（不再每次重启重发引导）+ 交接请求落在 desired.json。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootstrapDecision, createSubsystemSessionManager } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/sessions.js';
import { patchDesiredHandoff, clearDesiredHandoff, readDesired } from '../src/subsystems/state.js';
import { can } from '../src/subsystems/capabilities.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const sid = 'genzai-main-char-x-abc';

// 引导决策：旧语义（不带 inherited）保持兼容 + P52-R2 新语义
ok(bootstrapDecision({ created: true, sessionId: sid, bootstrapped: '' }) === 'bootstrap', '新会话发引导');
ok(bootstrapDecision({ created: true, sessionId: sid, bootstrapped: sid }) === 'bootstrap', '新建（即使旧状态记过）也发引导');
ok(bootstrapDecision({ created: false, sessionId: sid, bootstrapped: sid }) === 'resume', '复用已引导会话只 resume');
ok(bootstrapDecision({ created: false, sessionId: sid, bootstrapped: '' }) === 'bootstrap', '旧数据没记录时补一次引导');
ok(bootstrapDecision({ created: false, sessionId: '', bootstrapped: sid }) === 'resume', '没有 id 时 resume');
ok(bootstrapDecision({
  created: true, inherited: true, primed: true, sessionId: sid, bootstrapped: '',
}) === 'resume', '复活已有 id（created 但 inherited+primed）走 resume');
ok(bootstrapDecision({
  created: false, revived: true, inherited: true, primed: true, sessionId: sid, bootstrapped: '',
  contextSeen: null,
}) === 'resume', 'revived + 已引导 + 上下文未知 → resume');
ok(bootstrapDecision({
  created: false, inherited: true, primed: false, sessionId: sid, bootstrapped: '',
}) === 'bootstrap', '继承但没引导过 → bootstrap');
ok(bootstrapDecision({
  created: false, inherited: true, primed: true, toolGenStale: true, sessionId: sid, bootstrapped: sid,
}) === 'bootstrap', '工具代际变化优先 bootstrap');
ok(bootstrapDecision({
  created: false, inherited: true, primed: true, characterChanged: true, sessionId: sid, bootstrapped: sid,
}) === 'bootstrap', '换角色优先 bootstrap');
ok(bootstrapDecision({
  created: false, revived: true, inherited: true, primed: true, sessionId: sid, bootstrapped: sid,
  contextSeen: false,
}) === 'bootstrap', '复活后上下文被证伪 → bootstrap');

// ensureSession：inspect 抖动要重试，不能马上 create
let inspectCalls = 0;
let createCalls = 0;
const flakyManager = createSubsystemSessionManager({
  ctx: {
    get: (name) => (name === 'sessionController'
      ? {
        inspect: async () => {
          inspectCalls += 1;
          if (inspectCalls < 3) throw new Error('not ready');
          return { ok: true };
        },
        create: async () => { createCalls += 1; return {}; },
      }
      : name === 'workspaceController'
        ? { create: async () => ({ workspaceId: 'w1' }), rename: async () => ({}) }
        : null),
  },
  dshHome: 'x',
});
const reused = await flakyManager.ensureSession({ sessionId: sid, workspacePath: path.join(os.tmpdir(), 'genzai-x') });
ok(reused.ok === true && reused.created === false, 'inspect 第 3 次成功就复用');
ok(reused.inherited === false && reused.revived === false, '复用路径不带 revived/inherited');
ok(createCalls === 0, '重试期间不 create 空壳');

// inspect 一直失败才 create
let failedInspects = 0;
let created = 0;
const createManager = createSubsystemSessionManager({
  ctx: {
    get: (name) => (name === 'sessionController'
      ? {
        inspect: async () => { failedInspects += 1; throw new Error('gone'); },
        create: async () => { created += 1; return {}; },
      }
      : name === 'workspaceController'
        ? { create: async () => ({ workspaceId: 'w1' }), rename: async () => ({}) }
        : null),
  },
  dshHome: 'x',
});
const fresh = await createManager.ensureSession({ sessionId: 'genzai-main-new', workspacePath: path.join(os.tmpdir(), 'genzai-x') });
ok(fresh.ok === true && fresh.created === true, 'inspect 一直失败时 create');
ok(fresh.revived === false && fresh.inherited === false, '真新建不带 revived');
ok(created === 1, '只 create 一次');

// P75-S4-R9：继承的 id 在 inspect 一直失败（存在性未知）时不再硬 create——DSH 0.3.0-rc.4 对已存在且
// 开过回合的旧会话调 create 会另铸 session-<uuid> 空壳。按复用 best-effort，交给后续 prompt 自带的 resume；
// 字段要诚实：revived=false（未被 DSH 证实）、reused=true、existence='unknown'、contextSeen=null（不能写 false）。
let reviveCreates = 0;
const reviveManager = createSubsystemSessionManager({
  ctx: {
    get: (name) => (name === 'sessionController'
      ? {
        inspect: async () => { throw new Error('not ready'); },
        create: async () => { reviveCreates += 1; return {}; },
      }
      : name === 'workspaceController'
        ? { create: async () => ({ workspaceId: 'w1' }), rename: async () => ({}) }
        : null),
  },
  dshHome: 'x',
});
const revived = await reviveManager.ensureSession({
  sessionId: sid, inherited: true, workspacePath: path.join(os.tmpdir(), 'genzai-x'),
});
ok(revived.ok === true && revived.created === false, '继承 id 的存在性未知时按复用，不记 created');
ok(revived.revived === false && revived.reused === true && revived.existence === 'unknown' && revived.contextSeen === null,
  '未知存在性不冒充 revived；reused=true/existence=unknown/contextSeen=null');
ok(revived.inherited === true, '继承标记保留');
ok(reviveCreates === 0, '继承 id 未知时绝不 create（0 次，避免另铸空壳）');

// 旧宿主有 inspect 且确认存在 → confirmed reuse/revived=true，仍不 create
let confirmedCreates = 0;
const confirmManager = createSubsystemSessionManager({
  ctx: {
    get: (name) => (name === 'sessionController'
      ? {
        inspect: async () => ({ ok: true, events: [{ type: 'turn/start' }] }),
        create: async () => { confirmedCreates += 1; return {}; },
      }
      : name === 'workspaceController'
        ? { create: async () => ({ workspaceId: 'w1' }), rename: async () => ({}) }
        : null),
  },
  dshHome: 'x',
});
const confirmed = await confirmManager.ensureSession({
  sessionId: sid, inherited: true, workspacePath: path.join(os.tmpdir(), 'genzai-x'),
});
ok(confirmed.ok === true && confirmed.created === false && confirmed.revived === true && confirmed.reused === true,
  'inspect 确认旧会话存在 → revived=true/reused=true/created=false');
ok(confirmed.existence === 'exists' && confirmed.contextSeen === true, 'inspect 确认存在 → existence=exists/contextSeen 有据');
ok(confirmedCreates === 0, 'inspect 确认存在时不 create');

// 交接请求：desired.handoff 可写可读可清
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-desired-'));
try {
  ok(readDesired(tmp).handoff === undefined, '默认没有交接请求');
  patchDesiredHandoff(tmp, { summary: '上一段在查 A；下一步 B', by: 'main' });
  const doc = readDesired(tmp).handoff;
  ok(doc?.summary.includes('A') && doc?.by === 'main', '写入 desired.handoff');
  ok(String(doc?.at || '').length > 0, '带 at 时间');
  patchDesiredHandoff(tmp, { summary: '第二段', by: 'owner' });
  ok(readDesired(tmp).handoff.summary === '第二段', '覆盖为最新');
  clearDesiredHandoff(tmp);
  ok(readDesired(tmp).handoff === undefined, '消费后清掉');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 权限：只有主循环能请求交接
ok(can({ id: 'main' }, 'subsystem.handoff') === true, '主循环有 handoff 能力');
ok(can({ id: 'qq' }, 'subsystem.handoff') === true, 'QQ 有 handoff 能力（P39）');
ok(can({ id: 'bili' }, 'subsystem.handoff') === true, 'B站有 handoff 能力（P39）');
ok(can({ id: 'paint' }, 'subsystem.handoff') === true, '画画有 handoff 能力（P39）');
ok(can({ id: 'work' }, 'subsystem.handoff') === false, '工作没有 handoff 能力');
ok(can({ id: 'owner' }, 'subsystem.handoff') === true, '主人有 handoff 能力');

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-subsystem-session-inherit 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-subsystem-session-inherit 通过');
