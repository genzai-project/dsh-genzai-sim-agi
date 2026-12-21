// P36-R2：总控“勾选 + 启动/停止所选”的纯逻辑契约。
// 只测 planSubsystemApply：合并目标、自动补主循环、拦“先关主循环”、无变化不写盘。
import assert from 'node:assert/strict';
import { planSubsystemApply } from '../src/subsystems/apply.js';

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
}

const off = { main: false, qq: false, bili: false, work: false };

// 1) 从全关启动 QQ：自动补主循环，只写变了的两个键。
{
  const r = planSubsystemApply({ current: off, target: { qq: true } });
  ok(r.ok === true, '启动 QQ 成功');
  assert.deepEqual(r.changed, ['main', 'qq']);
  assert.deepEqual(r.autoEnabled, ['main']);
  assert.equal(r.switches.main, true);
  assert.equal(r.switches.qq, true);
  assert.deepEqual(r.patch, {
    main: { enabled: true, mode: 'always' },
    qq: { enabled: true, mode: 'always' },
  });
  assert.deepEqual(r.starts, ['main', 'qq']);
  pass += 5;
}

// 2) 没变化：不写盘。
{
  const current = { main: true, qq: true, bili: false, work: false };
  const r = planSubsystemApply({ current, target: { qq: true } });
  ok(r.ok === true && r.changed.length === 0, '无变化不算变更');
  assert.deepEqual(r.patch, {});
  pass += 2;
}

// 3) 只停 QQ：主循环保持（它可能是主人单独开的）。
{
  const current = { main: true, qq: true, bili: false, work: false };
  const r = planSubsystemApply({ current, target: { qq: false } });
  ok(r.ok === true, '停 QQ 成功');
  assert.deepEqual(r.changed, ['qq']);
  assert.equal(r.switches.main, true, '只停 QQ 时不连带停主循环');
  assert.deepEqual(r.stops, ['qq']);
  pass += 4;
}

// 4) QQ 还开着时单独关主循环：拦住，并列出是谁挡着。
{
  const current = { main: true, qq: true, bili: false, work: false };
  const r = planSubsystemApply({ current, target: { main: false } });
  ok(r.ok === false && r.code === 'MAIN_REQUIRED', '单独关主循环被拦');
  assert.deepEqual(r.others, ['qq']);
  assert.ok(r.hint.includes('一起停止'));
  pass += 3;
}

// 5) 同一次把主循环和 QQ 一起关：允许。
{
  const current = { main: true, qq: true, bili: false, work: false };
  const r = planSubsystemApply({ current, target: { main: false, qq: false } });
  ok(r.ok === true, '一起关主循环+QQ 允许');
  assert.deepEqual(r.changed.sort(), ['main', 'qq'].sort());
  assert.deepEqual(r.stops.sort(), ['main', 'qq'].sort());
  pass += 3;
}

// 6) 显式要关主循环、同时要开 QQ：拦住（不能出现“子系统开着、主循环关着”）。
{
  const r = planSubsystemApply({ current: off, target: { main: false, qq: true } });
  ok(r.ok === false && r.code === 'MAIN_REQUIRED', '开 QQ 同时关主循环被拦');
  pass += 1;
}

// 7) 四个一起停：全部落盘，不拦。
{
  const current = { main: true, qq: true, bili: true, work: true };
  const r = planSubsystemApply({ current, target: { main: false, qq: false, bili: false, work: false } });
  ok(r.ok === true, '四个一起停成功');
  assert.deepEqual(r.changed.sort(), ['bili', 'main', 'qq', 'work'].sort());
  pass += 2;
}

// 8) 非法值 / 空选择 / 未知键。
{
  const bad = planSubsystemApply({ current: off, target: { qq: 'true' } });
  ok(bad.ok === false && bad.code === 'SUBSYSTEM_SWITCH_INVALID', '字符串 true 不被当成开');
  const empty = planSubsystemApply({ current: off, target: {} });
  ok(empty.ok === false && empty.code === 'SUBSYSTEM_SWITCH_EMPTY', '空选择给出可读错误');
  const unknown = planSubsystemApply({ current: off, target: { nope: true } });
  ok(unknown.ok === false && unknown.code === 'SUBSYSTEM_SWITCH_EMPTY', '只有未知键等于没选');
  pass += 3;
}

// 9) 不修改传入对象。
{
  const current = { main: false, qq: false, bili: false, work: false };
  const target = { qq: true };
  planSubsystemApply({ current, target });
  assert.deepEqual(current, off);
  assert.deepEqual(target, { qq: true });
  pass += 2;
}

// 10) 只开主循环：不需要自动补，变更只有 main。
{
  const r = planSubsystemApply({ current: off, target: { main: true } });
  ok(r.ok === true && r.changed.length === 1 && r.changed[0] === 'main', '只开主循环只改 main');
  pass += 1;
}

// 10.1) enabled=true + mode=off 矛盾：点启动也要把 mode 修成 always（R10-fix）。
{
  const r = planSubsystemApply({
    current: { main: true, paint: true },
    target: { paint: true },
    currentModes: { main: 'always', paint: 'off' },
  });
  ok(r.ok === true && r.changed.includes('paint'), 'enabled=true/mode=off 点启动会修 mode');
  assert.deepEqual(r.patch.paint, { enabled: true, mode: 'always' });
  pass += 2;
}

// 10.2) 已经是 ondemand：点启动保留 ondemand，不改成 always。
{
  const r = planSubsystemApply({
    current: { main: true, paint: true },
    target: { paint: true },
    currentModes: { main: 'always', paint: 'ondemand' },
  });
  ok(r.ok === true && r.changed.length === 0, 'ondemand 保持不变');
  pass += 1;
}

// 11) 路由层：只写 subsystems、MAIN_REQUIRED 用 409、非法输入不落盘。
{
  const { createSubsystemsHandler } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/subsystems.js');
  async function call({ current, body }) {
    const responses = [];
    let saved = null;
    let audited = null;
    let reconciled = 0;
    const handler = createSubsystemsHandler({
      json: (res, status, payload) => responses.push({ status, payload }),
      readBody: async () => JSON.stringify(body ?? {}),
      readQqConfig: () => ({ config: { subsystems: current } }),
      saveQqConfig: (patch) => { saved = patch; return { ok: true }; },
      pluginLog: () => {},
      supervisor: {
        status: () => ({ ok: true }),
        reconcile: async () => { reconciled += 1; },
        recordSwitchApply: (entry) => { audited = entry; },
      },
    });
    await handler({ method: 'POST', headers: {} }, {});
    return { last: responses[responses.length - 1], saved, audited, reconciled };
  }

  const start = await call({ current: { main: { enabled: false }, qq: { enabled: false }, bili: { enabled: false }, work: { enabled: false } }, body: { action: 'apply', switches: { qq: true } } });
  ok(start.last.status === 200 && start.last.payload.ok === true, '路由：启动所选返回 200');
  assert.deepEqual(start.last.payload.changed.sort(), ['main', 'qq'].sort());
  assert.deepEqual(start.saved, {
    subsystems: {
      main: { enabled: true, mode: 'always' },
      qq: { enabled: true, mode: 'always' },
    },
  });
  ok(start.audited?.changed?.length === 2, '路由：写审计（changed 2 项）');
  ok(start.reconciled === 1, '路由：后台 reconcile 只触发一次');
  pass += 4;

  const blocked = await call({ current: { main: { enabled: true }, qq: { enabled: true }, bili: { enabled: false }, work: { enabled: false } }, body: { action: 'apply', switches: { main: false } } });
  ok(blocked.last.status === 409 && blocked.last.payload.code === 'MAIN_REQUIRED', '路由：单独关主循环返回 409');
  ok(blocked.saved === null, '路由：被拦时不写盘');
  pass += 2;

  const unknown = await call({ current: off, body: { action: 'apply', switches: { nope: true } } });
  ok(unknown.last.status === 400 && unknown.last.payload.code === 'SUBSYSTEM_SWITCH_UNKNOWN', '路由：未知开关 400');
  const invalid = await call({ current: off, body: { action: 'apply', switches: { qq: 'yes' } } });
  ok(invalid.last.status === 400 && invalid.last.payload.code === 'SUBSYSTEM_SWITCH_INVALID', '路由：非布尔值 400');
  pass += 2;
}

console.log(`✅ test-subsystems-apply：${pass} 项通过`);
