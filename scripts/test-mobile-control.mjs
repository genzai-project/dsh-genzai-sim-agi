#!/usr/bin/env node
/**
 * P56-R7：手机控制面（白名单 + 强确认 + 审计）。
 *
 * 钉住：
 * 1. `snapshot()`：只读快照只有白名单字段（五子系统 {enabled,mode}、bridgerunning/port/dshReady、
 *    scheduler.running、services 布尔摘要、serverTime）；配置里的 token/密钥/路径、supervisor 的
 *    错误原文/角色目录/模型名、bridge 的 root/pid 一律不出现在快照里；依赖抛错时退化成安全默认值；
 * 2. `subsystems.apply`：与电脑端 apply 分支同一顺序（switches → current/currentModes →
 *    policy.checkAction 确认 → planSubsystemApply → saveQqConfig → recordSwitchApply →
 *    后台 reconcile）；五子系统批量 apply、自动补主循环、ondemand 保留、无变化不写盘；
 *    关主循环必须 STOP_MAIN；缺确认/错确认/状态不符/未知开关/坏 switches 全部拒绝；
 *    配置并发冲突 → CONFIG_STALE 409；
 * 3. `bridge.start|stop|restart`：状态从 bridge.status() 读；start 已在跑 = noop；stop/restart
 *    必须强确认串且桥接要在跑；桥接失败只回通用 MOBILE_INTERNAL（不回显可能含路径的原文）；
 * 4. 未知动作（含 `action` 包装）→ MOBILE_ACTION_UNKNOWN；`control.status` 不写审计；
 * 5. 审计：写 `<stateDir>/security-events.jsonl` 的 `mobile-control` 事件（meta 只
 *    deviceId/action/ok/code/changed）+ 可选注入出口；写失败/注入抛错都吞掉；
 * 6. 写动作 10/分钟/设备（读动作不限），并发/时钟推进可用；
 * 7. 响应/快照无路径、密钥、IP、正文；与真实 `mobile-service` 的 onAction 分发形状一致。
 *
 * 不启动 DSH/桥接、不联网、不写项目 data/；临时根只用 %TEMP%/genzai-*。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMobileControl, CONTROL_ACTIONS } from '../plugins/dsh-genzai-sim-agi/lib/mobile-control.js';
import { planSubsystemApply } from '../src/subsystems/apply.js';
import { subsystemsConfig } from '../src/subsystems/config.js';
import { createMobileService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-service.js';
import { readSecurityEvents } from '../src/security-events.js';

let failures = 0;
function ok(condition, label, extra = '') {
  if (condition) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); }
}

const unhandled = [];
process.on('unhandledRejection', (reason) => { unhandled.push(String(reason)); });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const roots = [];
function tempRoot(tag = 'control') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-mobile-${tag}-`));
  if (!dir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  return dir;
}

const ALL = ['main', 'qq', 'bili', 'work', 'paint'];
const DEV_A = 'dev-aaaaaaaaaaaaaaaaaa';
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbb';
const session = (deviceId = DEV_A) => ({ deviceId });

/** 假配置的 subsystems 段（真 subsystemsConfig 会再归一一次）。 */
function subs(overrides = {}) {
  const out = {};
  for (const id of ALL) {
    const value = overrides[id] ?? {};
    out[id] = {
      enabled: value.enabled === true,
      mode: value.mode ?? (value.enabled === true ? 'always' : 'off'),
    };
  }
  return out;
}

/**
 * 假 readQqConfig/saveQqConfig/supervisor/bridge/audit/scheduler，真 subsystemsConfig/planSubsystemApply。
 * 配置对象带 token/密钥/路径，用来证明快照与响应不会泄漏。
 */
function makeHarness(opts = {}) {
  const clock = { value: opts.now ?? Date.UTC(2026, 11, 7, 2, 0, 0) };
  const calls = { save: [], record: [], reconcile: 0, start: 0, stop: 0, restart: 0, audit: [], logs: [] };
  const config = {
    token: 'secret-token',
    bridge: { token: 'secret-token', root: 'C:\\secret\\bridge' },
    mobile: { enabled: false, port: 3199 },
    subsystems: subs(opts.subsystems ?? {}),
  };
  const stateDir = opts.stateDir ?? tempRoot('state');
  let running = opts.running === true;
  const bridgeState = { port: 3199, dshReady: true, root: 'C:\\secret\\bridge', pid: 4242, token: 'secret-token' };
  const readQqConfig = opts.readQqConfig ?? (() => ({ config }));
  const saveQqConfig = opts.saveQqConfig ?? ((incoming) => {
    calls.save.push(incoming);
    const patch = incoming?.subsystems ?? {};
    for (const id of Object.keys(patch)) {
      config.subsystems[id] = { ...(config.subsystems[id] ?? {}), ...patch[id] };
    }
    return { config: {}, backup: 'C:\\secret\\backup' };
  });
  const supervisor = {
    status: opts.status ?? (() => ({
      ok: true,
      ready: true,
      character: { id: 'char-x', name: '小测', dir: 'C:\\secret\\char' },
      main: { running: true, waiting: false, starting: false, error: 'C:\\secret\\main.log', model: 'm-1' },
      work: { running: false, sessionId: 'sess-work', error: '' },
      bili: { running: true, error: 'C:\\secret\\bili.log' },
      paint: { running: false, currentCommandId: 'cmd-1' },
      scheduler: { running: true },
    })),
    recordSwitchApply: opts.recordSwitchApply ?? ((payload) => { calls.record.push(payload); }),
    reconcile: opts.reconcile ?? (() => { calls.reconcile += 1; return Promise.resolve({ ok: true }); }),
  };
  const bridge = {
    status: async () => {
      if (opts.bridgeStatus) return opts.bridgeStatus(running);
      return { ok: true, running, ...bridgeState };
    },
    start: async () => {
      calls.start += 1;
      running = true;
      return typeof opts.startResult === 'function' ? opts.startResult() : (opts.startResult ?? { ok: true, started: true });
    },
    stop: async () => {
      calls.stop += 1;
      running = false;
      return opts.stopResult ?? { ok: true, stopped: true };
    },
    restart: async () => {
      calls.restart += 1;
      running = true;
      return opts.restartResult ?? { ok: true, restarted: true };
    },
  };
  const audit = opts.audit === null ? null
    : (typeof opts.audit === 'function' ? opts.audit : (event) => { calls.audit.push(event); });
  const control = createMobileControl({
    readQqConfig,
    saveQqConfig,
    subsystemsConfig,
    planSubsystemApply: opts.planSubsystemApply ?? planSubsystemApply,
    supervisor,
    bridge: opts.noBridge ? undefined : bridge,
    getSchedulerStatus: opts.scheduler ?? (() => ({ running: true })),
    audit,
    log: (message) => calls.logs.push(String(message)),
    now: () => clock.value,
    stateDir,
  });
  return { control, calls, config, clock, stateDir, bridge, supervisor };
}

function securityFile(stateDir) {
  return path.join(stateDir, 'security-events.jsonl');
}

function eventsOf(stateDir) {
  return readSecurityEvents(stateDir, 200);
}

function allKeys(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) allKeys(item, out);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      allKeys(item, out);
    }
  }
  return out;
}

const BANNED_KEYS = /^(token|secret|pairsecret|pendingtoken|path|file|root|ip|addr|address|ua|useragent|seed|privatekey|serverkeys|config)$/i;

try {
  // ── 0. 装配与导出 ────────────────────────────────────────────────────
  ok(CONTROL_ACTIONS.length === 5
    && CONTROL_ACTIONS.join(',') === 'control.status,subsystems.apply,bridge.start,bridge.stop,bridge.restart',
  '导出：动作白名单只这五条');
  assert.throws(() => createMobileControl({}), /readQqConfig/);
  ok(true, '装配：缺 readQqConfig 直接抛错');
  ok((() => {
    try { createMobileControl({ readQqConfig: () => ({}), saveQqConfig: () => ({}), subsystemsConfig, planSubsystemApply }); }
    catch (error) { return /supervisor/.test(String(error?.message)); }
    return false;
  })(), '装配：缺 supervisor 直接抛错');

  // ── 1. 快照白名单 ────────────────────────────────────────────────────
  {
    const h = makeHarness({ subsystems: { main: { enabled: true }, qq: { enabled: true, mode: 'ondemand' } } });
    const snap = await h.control.snapshot();
    ok(snap.ok === true, '快照：ok:true');
    ok(Object.keys(snap).sort().join(',') === 'bridge,ok,scheduler,serverTime,services,subsystems', '快照：顶层字段白名单');
    ok(Object.keys(snap.subsystems).join(',') === 'main,qq,bili,work,paint', '快照：恰好五子系统');
    ok(ALL.every((id) => Object.keys(snap.subsystems[id]).sort().join(',') === 'enabled,mode'),
      '快照：每个子系统只有 enabled/mode');
    ok(snap.subsystems.main.enabled === true && snap.subsystems.main.mode === 'always', '快照：main 开 = always');
    ok(snap.subsystems.qq.enabled === true && snap.subsystems.qq.mode === 'ondemand', '快照：qq 保留 ondemand');
    ok(snap.subsystems.bili.enabled === false && snap.subsystems.bili.mode === 'off', '快照：bili 关 = off');
    ok(Object.keys(snap.bridge).sort().join(',') === 'dshReady,port,running', '快照：bridge 只有 running/port/dshReady');
    ok(snap.bridge.running === false && snap.bridge.port === 3199 && snap.bridge.dshReady === true, '快照：bridge 读数正确');
    ok(snap.scheduler.running === true && Object.keys(snap.scheduler).join(',') === 'running', '快照：scheduler 只有 running');
    ok(Object.keys(snap.services).sort().join(',') === 'bili,main,paint,ready,work', '快照：services 摘要白名单');
    ok(Object.keys(snap.services.main).sort().join(',') === 'running,starting,waiting', '快照：services.main 布尔白名单');
    ok(snap.services.main.running === true && snap.services.bili.running === true && snap.services.paint.running === false,
      '快照：services 布尔值正确');
    ok(snap.serverTime === h.clock.value, '快照：serverTime 用注入时钟');
    const text = JSON.stringify(snap);
    ok(!text.includes('secret') && !text.includes('C:\\\\') && !text.includes('小测')
      && !text.includes('sess-work') && !text.includes('m-1') && !text.includes('cmd-1'),
    '快照：无 token/路径/角色名/会话名/模型名/命令 id', text.slice(0, 200));
    ok(!text.includes('privateKey') && !text.includes('server-keys') && !text.includes('devices.json'),
      '快照：无密钥文件名');
  }
  {
    // 依赖全部抛错 → 安全默认值，且不泄漏异常原文。
    const h = makeHarness({
      readQqConfig: () => { throw new Error('C:\\secret\\config.json 读不了'); },
      status: () => { throw new Error('C:\\secret\\char 没角色'); },
      bridgeStatus: () => { throw new Error('C:\\secret\\bridge.log'); },
      scheduler: () => { throw new Error('C:\\secret\\scheduler.log'); },
    });
    const snap = await h.control.snapshot();
    ok(snap.ok === true, '快照：依赖抛错仍返回 ok:true');
    ok(ALL.every((id) => snap.subsystems[id].enabled === false), '快照：读配置失败 → 子系统全关（默认值）');
    ok(snap.subsystems.main.mode === 'off', '快照：读配置失败 → mode=off');
    ok(snap.bridge.running === false && !('port' in snap.bridge), '快照：bridge 抛错 → running:false');
    ok(snap.scheduler.running === false, '快照：scheduler 抛错 → running:false');
    ok(snap.services.ready === false && snap.services.main.running === false, '快照：status 抛错 → services 全 false');
    ok(!JSON.stringify(snap).includes('secret'), '快照：异常原文不进快照');
  }
  {
    // 端口在跑但状态接口被拒（ok:false）：running 仍如实为 true；非法 port 不出现。
    const h = makeHarness({ running: true, bridgeStatus: () => ({ ok: false, running: true, port: 0, dshReady: 'yes' }) });
    const snap = await h.control.snapshot();
    ok(snap.bridge.running === true, '快照：状态接口被拒但端口在跑 → running:true');
    ok(!('port' in snap.bridge) && !('dshReady' in snap.bridge), '快照：非法 port/dshReady 不出现');
  }
  {
    const h = makeHarness({ bridgeStatus: () => ({ ok: true, running: false, port: 'x' }) });
    const snap = await h.control.snapshot();
    ok(!('port' in snap.bridge), '快照：port 非数字不出现');
  }

  // ── 2. 五子系统 apply ───────────────────────────────────────────────
  {
    const h = makeHarness();
    const result = await h.control.onAction({
      action: 'subsystems.apply',
      payload: { switches: { qq: true }, confirm: true },
      session: session(),
    });
    ok(result.ok === true, 'apply：ok:true', JSON.stringify(result));
    ok(result.payload?.action === 'control' && result.payload?.ok === true, 'apply：回执是 control');
    ok(Object.keys(result.payload).sort().join(',') === 'action,autoEnabled,changed,ok,saved,switches',
      'apply：回执字段白名单');
    ok(result.payload.changed.join(',') === 'main,qq', 'apply：自动补主循环（changed 顺序)');
    ok(result.payload.autoEnabled.join(',') === 'main', 'apply：autoEnabled 报告 main');
    ok(result.payload.saved === true && result.payload.switches.main === true && result.payload.switches.qq === true,
      'apply：saved 与 switches');
    ok(h.calls.save.length === 1 && h.calls.save[0].subsystems.qq.enabled === true
      && h.calls.save[0].subsystems.qq.mode === 'always', 'apply：写盘 patch 带 enabled+mode');
    ok(h.calls.record.length === 1 && h.calls.record[0].changed.join(',') === 'main,qq'
      && h.calls.record[0].autoEnabled.join(',') === 'main', 'apply：recordSwitchApply 收到同一变更');
    ok(h.calls.reconcile === 1, 'apply：后台 reconcile 触发一次');
    ok(h.calls.audit.length === 1 && h.calls.audit[0].action === 'mobile-control'
      && h.calls.audit[0].meta.ok === true && h.calls.audit[0].meta.action === 'subsystems.apply'
      && h.calls.audit[0].meta.changed === 'main,qq', 'apply：审计 meta 正确');
    ok(h.calls.audit[0].ok === true && h.calls.audit[0].deviceId === DEV_A
      && h.calls.audit[0].code === '', 'apply：注入出口形状可被 store.audit 直接消费');
  }
  {
    // ondemand 保留；主循环本来就开着 → 只改 bili。
    const h = makeHarness({ subsystems: { main: { enabled: true }, bili: { enabled: false, mode: 'ondemand' } } });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { bili: true }, confirm: true }, session: session(),
    });
    ok(result.ok === true && result.payload.changed.join(',') === 'bili', 'apply：只改 bili');
    ok(h.calls.save[0].subsystems.bili.mode === 'ondemand', 'apply：ondemand 不被改写成 always');
  }
  {
    const h = makeHarness({ subsystems: { main: { enabled: true }, paint: { enabled: true } } });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { paint: false }, confirm: true }, session: session(),
    });
    ok(result.ok === true && result.payload.changed.join(',') === 'paint', 'apply：单独关画画');
    ok(h.calls.save[0].subsystems.paint.enabled === false && h.calls.save[0].subsystems.paint.mode === 'off',
      'apply：关闭一律 mode=off');
  }
  {
    const h = makeHarness({ subsystems: { main: { enabled: true } } });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { main: true }, confirm: true }, session: session(),
    });
    ok(result.ok === true && result.payload.changed.length === 0 && result.payload.saved === false,
      'apply：无变化 → 不写盘');
    ok(h.calls.save.length === 0 && h.calls.record.length === 0 && h.calls.reconcile === 0,
      'apply：无变化不触发 record/reconcile');
    ok(h.calls.audit.length === 1 && h.calls.audit[0].meta.ok === true, 'apply：无变化也留审计');
  }
  {
    const h = makeHarness({
      subsystems: { main: { enabled: true }, qq: { enabled: true }, bili: { enabled: true }, work: { enabled: true }, paint: { enabled: true } },
    });
    const switches = { main: false, qq: false, bili: false, work: false, paint: false };
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches, confirm: 'STOP_MAIN' }, session: session(),
    });
    ok(result.ok === true, 'apply：五子系统一起关（STOP_MAIN）通过');
    ok(result.payload.changed.join(',') === 'main,qq,bili,work,paint', 'apply：五子系统全部 changed');
    ok(Object.values(result.payload.switches).every((value) => value === false), 'apply：五个开关都写成 false');
    ok(h.calls.save[0].subsystems.work.mode === 'off' && h.calls.save[0].subsystems.paint.mode === 'off',
      'apply：五份 patch 都带 mode');
  }
  {
    const h = makeHarness();
    const cases = [
      [{}, 'MOBILE_STATE_CONFLICT', '缺 switches'],
      [{ switches: {} }, 'MOBILE_STATE_CONFLICT', '空 switches'],
      [{ switches: { wifi: true } }, 'MOBILE_ACTION_UNKNOWN', '未知开关'],
      [{ switches: { qq: 'yes' } }, 'MOBILE_STATE_CONFLICT', '非布尔开关'],
    ];
    for (const [payload, code, label] of cases) {
      const result = await h.control.onAction({
        action: 'subsystems.apply', payload: { ...payload, confirm: true }, session: session(),
      });
      ok(result.ok === false && result.code === code, `apply 拒绝：${label} → ${code}`, JSON.stringify(result));
      ok(typeof result.error === 'string' && result.error.length > 0 && typeof result.hint === 'string',
        `apply 拒绝：${label} 带 error/hint`);
    }
    ok(h.calls.save.length === 0, 'apply 拒绝：一次都没写盘');
  }
  {
    const h = makeHarness();
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true } }, session: session(),
    });
    ok(result.ok === false && result.code === 'MOBILE_CONFIRM_REQUIRED', 'apply：缺普通确认被拒');
    ok(h.calls.save.length === 0, 'apply：缺确认不写盘');
    ok(h.calls.audit.at(-1)?.meta.code === 'MOBILE_CONFIRM_REQUIRED', 'apply：缺确认写审计');
    const confirmed = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: 'CONFIRM' }, session: session(),
    });
    ok(confirmed.ok === true, 'apply：soft 确认串 "CONFIRM" 通过');
  }
  {
    // 关主循环：必须 STOP_MAIN；缺/错确认都不能过。
    const h = makeHarness({ subsystems: { main: { enabled: true } } });
    const missing = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { main: false } }, session: session(),
    });
    ok(missing.code === 'MOBILE_CONFIRM_REQUIRED', '关主循环：缺确认 → MOBILE_CONFIRM_REQUIRED');
    const soft = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { main: false }, confirm: 'CONFIRM' }, session: session(),
    });
    ok(soft.code === 'MOBILE_CONFIRM_REQUIRED', '关主循环：普通确认不够（要 STOP_MAIN）');
    ok(h.calls.save.length === 0, '关主循环：拒绝时不写盘');
    const strong = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { main: false }, confirm: 'STOP_MAIN' }, session: session(),
    });
    ok(strong.ok === true && strong.payload.changed.join(',') === 'main', '关主循环：STOP_MAIN 通过');
  }
  {
    // 状态不符：还有依赖子系统开着时不能单独关主循环。
    const h = makeHarness({ subsystems: { main: { enabled: true }, qq: { enabled: true } } });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { main: false }, confirm: 'STOP_MAIN' }, session: session(),
    });
    ok(result.ok === false && result.code === 'MOBILE_STATE_CONFLICT', '状态不符：QQ 开着不能单关主循环');
    ok(h.calls.save.length === 0 && h.calls.record.length === 0 && h.calls.reconcile === 0,
      '状态不符：不写盘/不审计开关/不对账');
    ok(h.calls.audit.at(-1)?.meta.code === 'MOBILE_STATE_CONFLICT', '状态不符：写审计');
  }
  {
    // 配置并发冲突 → CONFIG_STALE 409（不静默覆盖）。
    const h = makeHarness({ saveQqConfig: () => ({ conflict: true, stamp: 'x' }) });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(result.ok === false && result.code === 'CONFIG_STALE' && result.status === 409, '冲突：saveQqConfig conflict → CONFIG_STALE 409');
    ok(h.calls.record.length === 0 && h.calls.reconcile === 0, '冲突：不写开关审计/不对账');
    ok(h.calls.audit.at(-1)?.meta.code === 'CONFIG_STALE', '冲突：审计记 CONFIG_STALE');
  }
  {
    const h = makeHarness({
      saveQqConfig: () => { throw new Error('C:\\secret\\config.json 被锁'); },
    });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(result.ok === false && result.code === 'MOBILE_INTERNAL', 'save 抛错：MOBILE_INTERNAL');
    ok(!JSON.stringify(result).includes('C:\\\\') && !JSON.stringify(result).includes('secret'),
      'save 抛错：响应不含路径/token');
    ok(h.calls.logs.every((line) => !line.includes('C:\\\\') && !line.includes('secret')),
      'save 抛错：日志不含路径');
    const h2 = makeHarness({ saveQqConfig: () => ({ ok: false, error: 'C:\\secret' }) });
    const second = await h2.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(second.code === 'MOBILE_INTERNAL' && !JSON.stringify(second).includes('C:\\\\'),
      'save 返回 ok:false：MOBILE_INTERNAL 且不回显原文');
  }
  {
    // 审计/对账失败不拖垮开关写入。
    const h = makeHarness({
      recordSwitchApply: () => { throw new Error('C:\\secret\\state.json'); },
      reconcile: () => { throw new Error('C:\\secret\\reconcile.log'); },
    });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(result.ok === true && result.payload.saved === true, 'record/reconcile 抛错：开关仍算成功');
    ok(h.calls.logs.every((line) => !line.includes('C:\\\\')), 'record/reconcile 抛错：日志无路径');
    const h2 = makeHarness({ reconcile: () => Promise.reject(new Error('C:\\secret')) });
    const second = await h2.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    await sleep(0);
    ok(second.ok === true, 'reconcile reject：开关仍成功');
    ok(unhandled.length === 0, 'reconcile reject：没有 unhandledRejection');
  }
  {
    // 注入的 planSubsystemApply 失败映射 + 读配置失败。
    const h = makeHarness({
      planSubsystemApply: () => ({ ok: false, code: 'MAIN_REQUIRED', error: '主循环是审批者', hint: '先停 QQ' }),
    });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(result.ok === false && result.code === 'MOBILE_STATE_CONFLICT'
      && result.error === '主循环是审批者' && result.hint === '先停 QQ',
    'plan 失败：映射 MOBILE_STATE_CONFLICT 并保留 error/hint');
    ok(h.calls.save.length === 0, 'plan 失败：不写盘');
    const h2 = makeHarness({ readQqConfig: () => { throw new Error('C:\\secret'); } });
    const second = await h2.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(second.code === 'MOBILE_INTERNAL' && !JSON.stringify(second).includes('C:\\\\'),
      '读配置失败：MOBILE_INTERNAL 且不回显原文');
  }
  {
    // 设备标识缺失/非法：动作一律拒绝（写动作要能落到设备审计上）。
    for (const [deviceId, label] of [['', '缺 deviceId'], ['x'.repeat(65), '超长 deviceId'], ['bad\nid', '含控制字符 deviceId']]) {
      const h = makeHarness();
      const result = await h.control.onAction({
        action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: { deviceId },
      });
      ok(result.ok === false && result.code === 'MOBILE_DEVICE_UNKNOWN', `设备：${label} → MOBILE_DEVICE_UNKNOWN`);
      ok(h.calls.save.length === 0, `设备：${label} 不写盘`);
    }
  }

  // ── 3. QQ 桥接启停/重启 ──────────────────────────────────────────────
  {
    const h = makeHarness({ running: false });
    const result = await h.control.onAction({
      action: 'bridge.start', payload: {}, session: session(),
    });
    ok(result.ok === true && result.payload?.action === 'control', 'bridge.start：ok', JSON.stringify(result));
    ok(Object.keys(result.payload.bridge).sort().join(',') === 'action,already,running', 'bridge.start：回执字段白名单');
    ok(result.payload.bridge.action === 'start' && result.payload.bridge.already === false
      && result.payload.bridge.running === true, 'bridge.start：already/running 正确');
    ok(h.calls.start === 1, 'bridge.start：调用注入的 start 一次');
    ok(h.calls.audit.at(-1)?.meta.action === 'bridge.start' && h.calls.audit.at(-1)?.meta.ok === true,
      'bridge.start：写审计');
  }
  {
    const h = makeHarness({ running: true });
    const result = await h.control.onAction({ action: 'bridge.start', payload: {}, session: session() });
    ok(result.ok === true && result.payload.bridge.already === true && result.payload.bridge.running === true,
      'bridge.start：已在跑 → noop 成功');
    ok(h.calls.start === 0, 'bridge.start：已在跑不重复启动');
  }
  {
    const h = makeHarness({ running: true });
    const missing = await h.control.onAction({ action: 'bridge.stop', payload: {}, session: session() });
    ok(missing.code === 'MOBILE_CONFIRM_REQUIRED', 'bridge.stop：缺确认 → MOBILE_CONFIRM_REQUIRED');
    const wrong = await h.control.onAction({
      action: 'bridge.stop', payload: { confirm: 'STOP_MAIN' }, session: session(),
    });
    ok(wrong.code === 'MOBILE_CONFIRM_REQUIRED', 'bridge.stop：错确认串被拒');
    ok(h.calls.stop === 0, 'bridge.stop：拒绝时没调 stop');
    const result = await h.control.onAction({
      action: 'bridge.stop', payload: { confirm: 'STOP_BRIDGE' }, session: session(),
    });
    ok(result.ok === true && result.payload.bridge.running === false && h.calls.stop === 1,
      'bridge.stop：STOP_BRIDGE 通过');
    ok(h.calls.audit.at(-1)?.meta.action === 'bridge.stop', 'bridge.stop：写审计');
  }
  {
    const h = makeHarness({ running: false });
    const result = await h.control.onAction({
      action: 'bridge.stop', payload: { confirm: 'STOP_BRIDGE' }, session: session(),
    });
    ok(result.code === 'MOBILE_STATE_CONFLICT' && h.calls.stop === 0, 'bridge.stop：没在跑 → MOBILE_STATE_CONFLICT');
  }
  {
    const h = makeHarness({ running: true });
    const missing = await h.control.onAction({ action: 'bridge.restart', payload: {}, session: session() });
    ok(missing.code === 'MOBILE_CONFIRM_REQUIRED', 'bridge.restart：缺确认被拒');
    const result = await h.control.onAction({
      action: 'bridge.restart', payload: { confirm: 'RESTART_BRIDGE' }, session: session(),
    });
    ok(result.ok === true && result.payload.bridge.action === 'restart'
      && result.payload.bridge.running === true && h.calls.restart === 1, 'bridge.restart：RESTART_BRIDGE 通过');
    ok(result.payload.bridge.already === false, 'bridge.restart：already=false');
  }
  {
    const h = makeHarness({ running: false });
    const result = await h.control.onAction({
      action: 'bridge.restart', payload: { confirm: 'RESTART_BRIDGE' }, session: session(),
    });
    ok(result.code === 'MOBILE_STATE_CONFLICT' && h.calls.restart === 0, 'bridge.restart：没在跑 → MOBILE_STATE_CONFLICT');
  }
  {
    // 桥接状态读不出来：按「没在跑」处理，start 仍可尝试。
    const h = makeHarness({ bridgeStatus: () => { throw new Error('C:\\secret'); } });
    const result = await h.control.onAction({ action: 'bridge.start', payload: {}, session: session() });
    ok(result.ok === true && h.calls.start === 1, 'bridge.start：状态读不到 → 仍尝试启动');
  }
  {
    // 桥接失败：只回通用错误，不回显可能含路径的原文。
    const h = makeHarness({
      running: false,
      startResult: { ok: false, error: 'spawn C:\\secret\\node.exe ENOENT', hint: 'C:\\secret' },
    });
    const result = await h.control.onAction({ action: 'bridge.start', payload: {}, session: session() });
    ok(result.ok === false && result.code === 'MOBILE_INTERNAL', 'bridge.start 失败：MOBILE_INTERNAL');
    ok(result.error === '桥接没起来' && !JSON.stringify(result).includes('C:\\\\')
      && !JSON.stringify(result).includes('node.exe'), 'bridge.start 失败：不回显桥接错误原文');
    ok(h.calls.audit.at(-1)?.meta.ok === false && h.calls.audit.at(-1)?.meta.code === 'MOBILE_INTERNAL',
      'bridge.start 失败：审计 ok:false');
    const h2 = makeHarness({ running: false, startResult: () => { throw new Error('C:\\secret\\spawn'); } });
    const thrown = await h2.control.onAction({ action: 'bridge.start', payload: {}, session: session() });
    ok(thrown.code === 'MOBILE_INTERNAL' && !JSON.stringify(thrown).includes('C:\\\\'),
      'bridge.start 抛错：MOBILE_INTERNAL 且不回显');
    ok(h2.calls.logs.every((line) => !line.includes('C:\\\\')), 'bridge.start 抛错：日志无路径');
    const h3 = makeHarness({ running: false, startResult: () => undefined });
    const empty = await h3.control.onAction({ action: 'bridge.start', payload: {}, session: session() });
    ok(empty.code === 'MOBILE_INTERNAL', 'bridge.start 返回空：MOBILE_INTERNAL');
  }
  {
    // 没有注入 bridge：动作拒绝，快照仍能读。
    const h = makeHarness({ noBridge: true });
    const snap = await h.control.snapshot();
    ok(snap.bridge.running === false, '无 bridge 端口：快照 running:false');
    const result = await h.control.onAction({ action: 'bridge.start', payload: {}, session: session() });
    ok(result.ok === false && result.code === 'MOBILE_INTERNAL' && result.error === '桥接控制没有接好',
      '无 bridge 注入：MOBILE_INTERNAL');
  }

  // ── 4. 未知动作 / 读动作 ─────────────────────────────────────────────
  {
    const h = makeHarness();
    for (const action of ['send', 'sync', 'status', 'ack', 'action', 'gateway.disable', 'control.disable']) {
      const result = await h.control.onAction({ action, payload: {}, session: session() });
      ok(result.ok === false && result.code === 'MOBILE_ACTION_UNKNOWN', `未知动作：${action} → MOBILE_ACTION_UNKNOWN`);
    }
    ok(h.calls.save.length === 0 && h.calls.start === 0 && h.calls.reconcile === 0, '未知动作：无任何写副作用');
    ok(h.calls.audit.length === 7 && h.calls.audit.every((event) => event.meta.ok === false
      && event.meta.code === 'MOBILE_ACTION_UNKNOWN'), '未知动作：每个都写审计（ok:false）');
    const weird = await h.control.onAction({ action: '<script>\n', payload: {}, session: session() });
    ok(weird.code === 'MOBILE_ACTION_UNKNOWN' && h.calls.audit.at(-1)?.meta.action === 'unknown',
      '未知动作：奇怪动作名在审计里收敛成 unknown');
  }
  {
    const h = makeHarness();
    const result = await h.control.onAction({ action: 'control.status', payload: {}, session: session() });
    ok(result.ok === true && result.payload?.action === 'control'
      && result.payload?.subsystems && result.payload?.bridge, 'control.status：返回快照');
    ok(result.payload.subsystems.main && Object.keys(result.payload.subsystems.main).sort().join(',') === 'enabled,mode',
      'control.status：快照形状正确');
    ok(h.calls.audit.length === 0, 'control.status：读动作不写审计');
    ok(!JSON.stringify(result).includes('C:\\\\'), 'control.status：无路径');
  }

  // ── 5. 审计（安全事件文件 + 注入出口）─────────────────────────────────
  {
    const h = makeHarness();
    await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(fs.existsSync(securityFile(h.stateDir)), '审计：security-events.jsonl 已写');
    const events = eventsOf(h.stateDir);
    const last = events.at(-1);
    ok(last?.action === 'mobile-control', '审计：action=mobile-control');
    ok(last?.meta.deviceId === DEV_A && last?.meta.action === 'subsystems.apply'
      && last?.meta.ok === true && last?.meta.changed === 'main,qq', '审计：meta 只含白名单字段');
    ok(Object.keys(last?.meta ?? {}).sort().join(',') === 'action,changed,deviceId,ok',
      '审计：成功事件 meta 键集合');
    ok(typeof last?.note === 'string' && last.note.length > 0 && !last.note.includes('\n'),
      '审计：note 单行非空');
    const raw = fs.readFileSync(securityFile(h.stateDir), 'utf8');
    ok(!raw.includes('C:\\\\') && !raw.includes('secret-token') && !/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(raw)
      && !raw.includes('在吗'), '审计：文件无路径/token/IP/正文');
    ok(h.calls.audit.length === 1 && h.calls.audit[0].meta.action === 'subsystems.apply',
      '审计：注入出口收到同一条事件');
  }
  {
    // 注入出口抛错不影响动作；audit:null 时安全事件照写。
    const h = makeHarness({ audit: () => { throw new Error('C:\\secret\\audit.log'); } });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(result.ok === true && eventsOf(h.stateDir).length === 1, '审计：注入出口抛错被吞，安全事件照写');
    const h2 = makeHarness({ audit: null });
    const second = await h2.control.onAction({
      action: 'bridge.start', payload: {}, session: session(),
    });
    ok(second.ok === true && eventsOf(h2.stateDir).length === 1, '审计：没有注入出口也照写安全事件');
  }
  {
    // 安全事件写不进去（stateDir 被占成文件）也不拖垮动作。
    const broken = path.join(tempRoot('broken'), 'not-a-dir');
    fs.writeFileSync(broken, 'x');
    const h = makeHarness({ stateDir: broken });
    const result = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(result.ok === true && result.payload.saved === true, '审计：写不进安全事件也照常开关');
  }

  // ── 6. 无路径/密钥/正文泄漏（键扫描）──────────────────────────────────
  {
    const h = makeHarness({ subsystems: { main: { enabled: true } } });
    const results = [
      await h.control.snapshot(),
      await h.control.onAction({ action: 'control.status', payload: {}, session: session() }),
      await h.control.onAction({ action: 'bridge.start', payload: {}, session: session() }),
      await h.control.onAction({ action: 'subsystems.apply', payload: { switches: { bili: true }, confirm: true }, session: session() }),
      await h.control.onAction({ action: 'nope', payload: {}, session: session() }),
    ];
    const keys = allKeys(results);
    const bad = keys.filter((key) => BANNED_KEYS.test(key));
    ok(bad.length === 0, '泄漏：所有响应键都不在黑名单', bad.join(','));
    const text = JSON.stringify(results);
    ok(!text.includes('C:\\\\') && !text.includes('secret-token') && !text.includes('secret')
      && !text.includes(h.stateDir) && !text.includes('server-keys') && !text.includes('char-x')
      && !text.includes('小测'), '泄漏：响应串无路径/token/状态目录/角色');
  }

  // ── 7. 限流 / 并发 ───────────────────────────────────────────────────
  {
    const h = makeHarness({ running: true });
    const attempts = Array.from({ length: 12 }, () => h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    }));
    const results = await Promise.all(attempts);
    const passed = results.filter((item) => item.ok === true).length;
    const limited = results.filter((item) => item.ok === false && item.code === 'MOBILE_RATE_LIMITED');
    ok(passed === 10 && limited.length === 2, `限流：写动作 10/分钟/设备（通过 ${passed}，限 ${limited.length}）`);
    ok(limited.every((item) => Number(item.retryAfterMs) > 0), '限流：带 retryAfterMs');
    ok(h.calls.save.length <= 10, '限流：被限的请求没走到写盘');
    const auditCount = eventsOf(h.stateDir).length;
    ok(auditCount === 10, '限流：被限的请求不写审计（不刷审计）');
    const other = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(DEV_B),
    });
    ok(other.ok === true, '限流：按设备隔离（另一台不受影响）');
    h.clock.value += 61_000;
    const after = await h.control.onAction({
      action: 'subsystems.apply', payload: { switches: { qq: true }, confirm: true }, session: session(),
    });
    ok(after.ok === true, '限流：窗口过后恢复');
    const reads = await Promise.all(Array.from({ length: 15 }, () => h.control.onAction({
      action: 'control.status', payload: {}, session: session(),
    })));
    ok(reads.every((item) => item.ok === true), '限流：读动作（control.status）不受写限流影响');
    const restarts = await Promise.all(Array.from({ length: 3 }, () => h.control.onAction({
      action: 'bridge.restart', payload: { confirm: 'RESTART_BRIDGE' }, session: session(DEV_B),
    })));
    ok(restarts.every((item) => item.ok === true) && h.calls.restart === 3, '并发：三次 restart 串行完成');
    await sleep(0);
    ok(unhandled.length === 0, '并发：没有 unhandledRejection');
  }

  // ── 8. 与真实 mobile-service 分发形状一致 ─────────────────────────────
  {
    const h = makeHarness();
    const store = {
      loadServerIdentity: () => ({
        ok: true,
        identity: { fingerprint: 'fp', storage: 'dpapi', encrypted: true, hardened: true, publicKey: 'pub' },
      }),
      identitySeed: () => new Uint8Array(32).fill(7),
      readDevices: () => ({ ok: true, devices: [] }),
      pruneOrphanPending: () => ({ removed: [] }),
      audit: () => {},
    };
    const service = createMobileService({ store, config: {}, log: () => {}, onAction: h.control.onAction });
    const fakeSession = { sid: 'sid-x', deviceId: DEV_A };
    const status = await service.handleAction(fakeSession, { action: 'control.status' });
    ok(status.ok === true && status.payload?.action === 'control'
      && status.payload?.subsystems && status.payload?.services, '网关分发：control.status 走控制面');
    const apply = await service.handleAction(fakeSession, {
      action: 'subsystems.apply', switches: { qq: true }, confirm: true,
    });
    ok(apply.ok === true && apply.payload?.changed.join(',') === 'main,qq', '网关分发：subsystems.apply 走控制面');
    const unknown = await service.handleAction(fakeSession, { action: 'gateway.disable' });
    ok(unknown.ok === false && unknown.code === 'MOBILE_ACTION_UNKNOWN', '网关分发：未知动作 → MOBILE_ACTION_UNKNOWN');
    ok(!JSON.stringify([status, apply, unknown]).includes('C:\\\\'), '网关分发：响应无路径');
    service.dispose();
  }
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failures > 0) {
  console.error(`\n✗ test-mobile-control 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-mobile-control 通过（快照/五子系统/强确认/桥接/未知动作/审计/无泄漏/限流/并发）');
