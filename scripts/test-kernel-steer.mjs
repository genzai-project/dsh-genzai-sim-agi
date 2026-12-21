// @domain main
// P45-R2：会话投递 mode:steer/queue 分流 + turn-stopping 续命（假控制器，不碰 DSH）。
import { createSubsystemSessionManager } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/sessions.js';
import { createTurnStoppingHandler, registerTurnStopping, KEEP_ALIVE_TEXT } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/turn-stopping.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const calls = [];
let rejectSteer = 0;
const controller = {
  async prompt(request) {
    calls.push(request.mode);
    if (request.mode === 'steer' && rejectSteer > 0) {
      rejectSteer -= 1;
      const error = new Error('current turn no longer accepts steering');
      error.code = 'session/steer-unavailable';
      throw error;
    }
    return { accepted: true };
  },
};
const manager = createSubsystemSessionManager({
  ctx: { get: (name) => (name === 'sessionController' ? controller : null) },
  dshHome: '',
  projectRoot: '',
  pluginLog: () => {},
});

const queue = await manager.prompt('s1', 'hello');
ok(queue.ok === true && queue.mode === 'queue', '默认投递是 queue');
await manager.prompt('s1', '插一句', { mode: 'steer' });
ok(calls.at(-1) === 'steer', 'mode:steer 传到 controller');
rejectSteer = 1;
const fallback = await manager.prompt('s1', '再插一句', { mode: 'steer' });
ok(fallback.ok === true && fallback.fallback === true && calls.at(-1) === 'queue', 'steer 不可用时回退 queue');

// turn-stopping handler：只在 flag 开、有活、未超预算时 steer。
let steered = 0;
let steerPayload = '';
const handler = createTurnStoppingHandler({
  getKernel: () => ({ turnStopping: true, turnStoppingMaxSteers: 2, softTurnLimitMs: 7200000 }),
  getState: () => ({ phase: 'waiting', steers: 0, turnStartedAt: Date.now() - 1000 }),
  hasWork: () => true,
  steer: async (agent, text) => { steered += 1; steerPayload = text; },
  log: () => {},
  maxSteers: 2,
});
const fakeAgent = { id: 'genzai-main-test' };
const payload = { agent: fakeAgent, turn: 1, signal: { aborted: false } };
await handler(payload);
await handler(payload);
await handler(payload);
ok(steered === 2, '同 turn 最多 steer maxSteers 次', String(steered));
ok(steerPayload === KEEP_ALIVE_TEXT, 'steer 文案是短续命块');

const offHandler = createTurnStoppingHandler({
  getKernel: () => ({ turnStopping: false }),
  getState: () => ({ phase: 'waiting' }),
  hasWork: () => true,
  steer: async () => { steered += 1; },
});
await offHandler({ agent: fakeAgent, turn: 2, signal: { aborted: false } });
ok(steered === 2, 'flag 关不 steer');

const abortedHandler = createTurnStoppingHandler({
  getKernel: () => ({ turnStopping: true }),
  getState: () => ({ phase: 'waiting', turnStartedAt: Date.now() }),
  hasWork: () => true,
  steer: async () => { steered += 1; },
});
await abortedHandler({ agent: fakeAgent, turn: 3, signal: { aborted: true } });
ok(steered === 2, 'signal 已中止不 steer');

const throwing = createTurnStoppingHandler({
  getKernel: () => ({ turnStopping: true }),
  getState: () => ({ phase: 'waiting', turnStartedAt: Date.now() }),
  hasWork: () => true,
  steer: async () => { throw new Error('boom'); },
  log: () => {},
});
let threw = false;
try { await throwing({ agent: fakeAgent, turn: 4, signal: { aborted: false } }); } catch { threw = true; }
ok(threw === false, 'handler 内部吞错，不把正常收尾变回合错误');
await tick();

// 注册路径：agent/created -> agent.ctx.on('agent/turn-stopping')。
let createdHook = null;
const fakeCtx = {
  on(name, callback) { if (name === 'agent/created') createdHook = callback; return () => {}; },
};
registerTurnStopping({
  ctx: fakeCtx,
  getKernel: () => ({ turnStopping: true, turnStoppingMaxSteers: 3, softTurnLimitMs: 7200000 }),
  getState: () => ({ phase: 'waiting', steers: 0, turnStartedAt: Date.now() }),
  hasWork: () => true,
  steer: async () => { steered += 1; },
  isTarget: () => true,
  log: () => {},
});
let scopedListener = null;
createdHook?.({ agent: { id: 'genzai-main-created', ctx: { on(name, callback) { if (name === 'agent/turn-stopping') scopedListener = callback; return () => {}; } } } });
ok(typeof scopedListener === 'function', 'agent/created 注册了 scoped turn-stopping');
await scopedListener?.({ agent: { id: 'genzai-main-created' }, turn: 1, signal: { aborted: false } });
ok(steered === 3, 'scoped listener 能 steer', String(steered));

let offCreated = null;
registerTurnStopping({
  ctx: { on(name, callback) { if (name === 'agent/created') offCreated = callback; return () => {}; } },
  getKernel: () => ({ turnStopping: false }),
  getState: () => ({ phase: 'waiting' }),
  hasWork: () => true,
  steer: async () => { steered += 1; },
  isTarget: () => true,
});
let offListener = null;
offCreated?.({ agent: { id: 'x', ctx: { on(name, callback) { if (name === 'agent/turn-stopping') offListener = callback; return () => {}; } } } });
ok(typeof offListener === 'function', 'flag 关也注册 scoped listener（handler 再判 flag）');
const beforeOff = steered;
await offListener?.({ agent: { id: 'x' }, turn: 9, signal: { aborted: false } });
ok(steered === beforeOff, 'flag 关 handler 不 steer');

if (failures) {
  console.error(`\n❌ test-kernel-steer 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-kernel-steer 通过');
