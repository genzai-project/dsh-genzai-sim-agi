#!/usr/bin/env node
// @domain work
// @fast
/**
 * P80-S4 Mirli 按需启动器离线测试（fake spawn / fake 探活 / fake 端口归属 / fake 结束进程；零真实进程、零 Mirli）：
 *  - 配置：autoStart 默认开、keepAlive 默认关；越界/非 .ps1/相对路径拒绝；
 *  - 已在跑：直接复用，不起进程、不结束任何东西；
 *  - 按需启动：spawn `pwsh -File <start-mirli.ps1>` → 轮询 → 端口归属确认 → 记录自有 rootPid/portPid；
 *  - 启动脚本 exit 0 但服务在跑（Start-Process 拉起的 node）：仍算成功；
 *  - 超时/早退：只清本次 spawn 的自有进程树，记录清空；
 *  - 端口被别人占用：MIRLI_PORT_BUSY，**不 spawn、不 kill**（不杀主人已开的 Mirli）；
 *  - 停止：端口不属于自己 → MIRLI_STOP_NOT_OWNED 且零 kill；属于自己的先杀端口 pid 再杀 root；
 *  - 并发去重：同时两次 ensureReady 只 spawn 一次；pwsh 不存在时退一次 Windows PowerShell；
 *  - 日志脱敏：不含本机绝对路径。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function eq(a, b, label) { ok(a === b, label, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s4-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } }

/** fake child：记录 once 回调，测试里手动 emit。 */
function makeFakeChild(pid) {
  const handlers = new Map();
  return {
    pid,
    once(event, cb) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(cb); return this; },
    emit(event, arg) { for (const cb of handlers.get(event) || []) cb(arg); },
  };
}

try {
  const { createMirliLauncher, validateLauncherConfig, normalizeLauncherConfig, sanitizeLauncherLog, DEFAULT_MIRLI_LAUNCHER_CONFIG, KNOWN_MIRLI } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/mirli-launcher.js');

  console.log('## 1. 配置：默认自动开、常驻关；坏值拒绝');
  {
    const cfg = normalizeLauncherConfig({});
    ok(cfg.autoStart === true, 'autoStart 默认开');
    ok(cfg.keepAlive === false, 'keepAlive 默认关');
    ok(cfg.timeoutMs === DEFAULT_MIRLI_LAUNCHER_CONFIG.timeoutMs && cfg.pollIntervalMs === DEFAULT_MIRLI_LAUNCHER_CONFIG.pollIntervalMs, '超时/轮询用默认值');
    ok(validateLauncherConfig({}).ok === true, '空配置合法（用默认值）');
    ok(validateLauncherConfig({ autoStart: 'yes' }).ok === false, 'autoStart 非 boolean → 拒绝');
    ok(validateLauncherConfig({ timeoutMs: 10 }).ok === false, 'timeoutMs 越界 → 拒绝');
    ok(validateLauncherConfig({ startScript: 'relative.ps1' }).ok === false, '启动脚本相对路径 → 拒绝');
    ok(validateLauncherConfig({ startScript: 'D:\\x\\start-mirli.bat' }).ok === false, '只接受 .ps1（不执行 .bat）');
    ok(validateLauncherConfig({ startScript: '<本机路径>' }).ok === true, '绝对 .ps1 路径 → 接受');
    ok(validateLauncherConfig({ updatedBy: 'agent' }).ok === false, '只能主人写 updatedBy');
    ok(KNOWN_MIRLI.startScript.endsWith('start-mirli.ps1') && KNOWN_MIRLI.port === 17494, '默认启动脚本与端口是 17494');
    ok(!sanitizeLauncherLog('failed at <本机路径> with Bearer abc.def').includes('<本机路径>'), '日志脱敏：本机绝对路径被替换');
  }

  /**
   * 造一个全 fake 的启动器环境。
   * spawnPlan 每项：{ pid, error?, exit?, portPid?, readyAfterMs?, portDelayMs? }，按 spawn 顺序消费。
   */
  function makeEnv(opts = {}) {
    const dataHome = opts.dataHome || tempDir('launch');
    const state = { ready: opts.ready === true, portPid: opts.portPid ?? null };
    const calls = { spawn: [], kill: [], descend: [], log: [] };
    const children = [];
    const spawnPlan = opts.spawnPlan ? [...opts.spawnPlan] : [];
    function spawnImpl(exe, args) {
      calls.spawn.push({ exe, args });
      const plan = spawnPlan.length ? spawnPlan.shift() : {};
      const child = makeFakeChild(plan.pid || 4000 + calls.spawn.length);
      children.push(child);
      if (plan.readyAfterMs !== undefined) setTimeout(() => { state.ready = true; }, plan.readyAfterMs);
      if (plan.portPid !== undefined) setTimeout(() => { state.portPid = plan.portPid; }, plan.portDelayMs ?? 0);
      if (plan.error) setTimeout(() => child.emit('error', new Error('ENOENT')), 0);
      if (plan.exit !== undefined) setTimeout(() => { child.emit('exit', plan.exit); }, 1);
      return child;
    }
    const launcher = createMirliLauncher({
      dataHome,
      readConfig: () => ({ ...(opts.config || {}) }),
      probeImpl: async () => ({ reachable: state.ready }),
      inspectPortImpl: () => (state.portPid === null ? null : { pid: state.portPid }),
      isDescendantImpl: (root, pid) => {
        calls.descend.push([root, pid]);
        if (opts.descendant === true) return true;
        if (opts.descendant === false) return false;
        return Number(root) === Number(pid);
      },
      killTreeImpl: (pid) => {
        calls.kill.push(pid);
        if (Number(pid) === Number(state.portPid)) state.portPid = null;
        return { ok: true };
      },
      spawnImpl,
      fileProbe: (p) => (opts.startScriptExists === false ? false : p === KNOWN_MIRLI.startScript),
      sleep: async (ms) => new Promise((r) => setTimeout(r, Math.min(Number(ms) || 0, 2))),
      now: () => Date.now(),
      appendLogImpl: (line) => calls.log.push(line),
      pluginLog: () => {},
    });
    return { dataHome, state, calls, children, launcher };
  }

  console.log('## 2. 已在跑：复用、不 spawn、不 kill');
  {
    const env = makeEnv({ ready: true, portPid: 5555 });
    const r = await env.launcher.ensureReady({ trigger: 'manual' });
    ok(r.ok === true && r.alreadyReady === true && r.started === false, '已在跑 → alreadyReady（不是本次启动）');
    eq(env.calls.spawn.length, 0, '零 spawn');
    eq(env.calls.kill.length, 0, '零 kill');
    rmTemp(env.dataHome);
  }

  console.log('## 3. 按需启动：spawn → 轮询 → 端口归属确认 → 记自有进程');
  {
    const env = makeEnv({
      ready: false, portPid: null, descendant: true,
      spawnPlan: [{ pid: 4100, readyAfterMs: 2, portPid: 4101, portDelayMs: 2 }],
    });
    const r = await env.launcher.ensureReady({ trigger: 'manual' });
    ok(r.ok === true && r.started === true && r.owned === true, '启动成功并确认端口归属', JSON.stringify(r));
    eq(env.calls.spawn.length, 1, 'spawn 一次');
    ok(env.calls.spawn[0].exe === 'pwsh' && env.calls.spawn[0].args.includes('-File'), 'spawn：pwsh -File <start-mirli.ps1>');
    ok(env.calls.spawn[0].args.some((a) => String(a).includes('start-mirli.ps1')), 'spawn 参数里是 start-mirli.ps1');
    const stateFile = path.join(env.dataHome, 'capabilities', 'mirli-launcher-state.json');
    ok(fs.existsSync(stateFile), '写自有进程记录');
    const record = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    ok(record.rootPid === 4100 && record.portPid === 4101 && record.owner.includes('mirli'), '记录里 rootPid/portPid/owner 正确');
    ok(env.calls.descend.length >= 1, '用后代关系确认端口归属（不凭“端口有响应”认领）');
    const st = env.launcher.status();
    ok(st.phase === 'ready' && st.owned === true && st.autoStart === true && st.keepAlive === false, 'status：phase/owned/autoStart/keepAlive');
    const logText = env.calls.log.join('\n');
    ok(!logText.includes(env.dataHome) && !logText.includes('<本机路径>\\'), '启动日志不含本机绝对路径');
    rmTemp(env.dataHome);
  }

  console.log('## 4. 启动脚本 exit 0 但服务在跑（Start-Process 拉起的 node）：算成功');
  {
    const env = makeEnv({
      ready: false, portPid: null, descendant: true,
      spawnPlan: [{ pid: 4200, readyAfterMs: 1, portPid: 4201, portDelayMs: 1, exit: 0 }],
    });
    const r = await env.launcher.ensureReady({ trigger: 'manual' });
    ok(r.ok === true && r.started === true && r.portPid === 4201, '脚本退出后端口由自有后代服务 → 成功', JSON.stringify(r));
    eq(env.calls.kill.length, 0, '成功路径零 kill');
    rmTemp(env.dataHome);
  }

  console.log('## 5. 早退 / 超时：只清自有进程树，记录清空');
  {
    const env = makeEnv({ ready: false, portPid: null, spawnPlan: [{ pid: 4400, exit: 1 }] });
    const r = await env.launcher.ensureReady({ trigger: 'manual' });
    ok(r.ok === false && r.code === 'MIRLI_LAUNCHER_EXITED', '脚本早退 → MIRLI_LAUNCHER_EXITED', JSON.stringify(r));
    eq(env.calls.kill.length, 1, '早退只结束自有进程树一次');
    eq(env.calls.kill[0], 4400, '结束的是本次 spawn 的 rootPid');
    ok(!fs.existsSync(path.join(env.dataHome, 'capabilities', 'mirli-launcher-state.json')), '早退后清空自有记录');
    rmTemp(env.dataHome);

    const env2 = makeEnv({ ready: false, portPid: null, config: { timeoutMs: 5000, pollIntervalMs: 100 }, spawnPlan: [{ pid: 4401 }] });
    const r2 = await env2.launcher.ensureReady({ trigger: 'manual' });
    ok(r2.ok === false && r2.code === 'MIRLI_LAUNCH_TIMEOUT', '超时 → MIRLI_LAUNCH_TIMEOUT', JSON.stringify(r2));
    ok(env2.calls.kill.includes(4401), '超时只结束本次自有进程树');
    ok(!fs.existsSync(path.join(env2.dataHome, 'capabilities', 'mirli-launcher-state.json')), '超时后清空记录');
    ok(!String(r2.hint || '').includes('<本机路径>\\'), '超时 hint 不含本机绝对路径', r2.hint);
    rmTemp(env2.dataHome);
  }

  console.log('## 6. 端口被别人占用：不 spawn、不 kill（不杀主人已开的 Mirli）');
  {
    const env = makeEnv({ ready: false, portPid: 9999 });
    const r = await env.launcher.ensureReady({ trigger: 'manual' });
    ok(r.ok === false && r.code === 'MIRLI_PORT_BUSY', '端口被占 → MIRLI_PORT_BUSY', JSON.stringify(r));
    eq(env.calls.spawn.length, 0, '零 spawn');
    eq(env.calls.kill.length, 0, '零 kill');
    const stop = await env.launcher.stop();
    ok(stop.ok === false && stop.code === 'MIRLI_STOP_NOT_OWNED', 'stop 非自有 → MIRLI_STOP_NOT_OWNED');
    eq(env.calls.kill.length, 0, 'stop 非自有 → 零 kill');
    rmTemp(env.dataHome);
  }

  console.log('## 7. 启动脚本缺失 / autoStart 关 / 冷却期');
  {
    const env = makeEnv({ ready: false, portPid: null, startScriptExists: false });
    const r = await env.launcher.ensureReady({ trigger: 'manual' });
    ok(r.ok === false && r.code === 'MIRLI_NOT_CONFIGURED', '没有启动脚本 → MIRLI_NOT_CONFIGURED', JSON.stringify(r));
    eq(env.calls.spawn.length, 0, '缺脚本零 spawn');
    rmTemp(env.dataHome);

    const env2 = makeEnv({ ready: false, portPid: null, config: { autoStart: false, timeoutMs: 5000, pollIntervalMs: 100 }, spawnPlan: [{ pid: 4450 }] });
    const r2 = await env2.launcher.ensureReady({ trigger: 'auto' });
    ok(r2.ok === false && r2.code === 'MIRLI_AUTOSTART_OFF', 'autoStart 关 → 自动触发被拒', JSON.stringify(r2));
    eq(env2.calls.spawn.length, 0, 'autoStart 关零 spawn');
    const r2b = await env2.launcher.ensureReady({ trigger: 'manual' });
    ok(r2b.ok === false && r2b.code === 'MIRLI_LAUNCH_TIMEOUT', '手动触发不受 autoStart 限制（仍会尝试）', JSON.stringify(r2b));
    rmTemp(env2.dataHome);

    const env3 = makeEnv({ ready: false, portPid: 9999, config: { cooldownMs: 60000 } });
    await env3.launcher.ensureReady({ trigger: 'auto' });
    const again = await env3.launcher.ensureReady({ trigger: 'auto' });
    ok(again.ok === false && again.cooldown === true, '冷却期内不重复拉起', JSON.stringify(again));
    rmTemp(env3.dataHome);
  }

  console.log('## 8. 并发去重 + pwsh 缺失退一次 Windows PowerShell');
  {
    const env = makeEnv({
      ready: false, portPid: null, descendant: true,
      spawnPlan: [{ pid: 4500, readyAfterMs: 3, portPid: 4501, portDelayMs: 3 }],
    });
    const [a, b] = await Promise.all([
      env.launcher.ensureReady({ trigger: 'manual' }),
      env.launcher.ensureReady({ trigger: 'manual' }),
    ]);
    ok(a.ok === true && b.ok === true, '并发两次 ensureReady 都拿到成功结果');
    eq(env.calls.spawn.length, 1, '并发只 spawn 一次');
    rmTemp(env.dataHome);

    const env2 = makeEnv({
      ready: false, portPid: null, descendant: true,
      spawnPlan: [{ pid: 4600, error: true }, { pid: 4601, readyAfterMs: 2, portPid: 4602, portDelayMs: 2 }],
    });
    const r = await env2.launcher.ensureReady({ trigger: 'manual' });
    ok(r.ok === true, 'pwsh 起不来时退到 Windows PowerShell 仍能起', JSON.stringify(r));
    eq(env2.calls.spawn.length, 2, '共 spawn 两次（pwsh 失败一次 + 回退一次）');
    ok(/powershell\.exe$/i.test(env2.calls.spawn[1].exe), '回退用的是 powershell.exe');
    rmTemp(env2.dataHome);
  }

  console.log('## 9. 停止：只结束自有进程（先端口 pid 再 root），记录清空');
  {
    const env = makeEnv({ ready: true, portPid: 4701 });
    fs.mkdirSync(path.join(env.dataHome, 'capabilities'), { recursive: true });
    const stateFile = path.join(env.dataHome, 'capabilities', 'mirli-launcher-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ owner: 'genzai-sim-agi/mirli', rootPid: 4700, portPid: 4701, port: 17494 }), 'utf8');
    const stop = await env.launcher.stop();
    ok(stop.ok === true && stop.stopped === true, '停止自有实例成功', JSON.stringify(stop));
    ok(env.calls.kill.includes(4701), '结束端口上的自有 node 进程');
    ok(env.calls.kill.includes(4700), '也结束记录的 root');
    ok(env.calls.kill.indexOf(4701) < env.calls.kill.indexOf(4700), '先杀端口 pid（node）再杀 root（pwsh）');
    ok(!fs.existsSync(stateFile), '停止后清空记录');
    const stop2 = await env.launcher.stop();
    ok(stop2.ok === true && stop2.alreadyStopped === true, '再 stop：alreadyStopped（幂等）');
    rmTemp(env.dataHome);
  }

  console.log('## 10. keepAlive 默认关；开了才排一次启动');
  {
    const env = makeEnv({ ready: true, portPid: 5555 });
    const off = env.launcher.scheduleKeepAlive();
    ok(off.scheduled === false && off.reason === 'off', 'keepAlive 默认关 → 不排程');
    rmTemp(env.dataHome);

    const dataHome2 = tempDir('keepalive');
    let scheduledFn = null;
    const l2 = createMirliLauncher({
      dataHome: dataHome2,
      readConfig: () => ({ keepAlive: true }),
      probeImpl: async () => ({ reachable: true }),
      inspectPortImpl: () => ({ pid: 5555 }),
      killTreeImpl: () => ({ ok: true }),
      spawnImpl: () => { throw new Error('should not spawn'); },
      scheduleImpl: (fn) => { scheduledFn = fn; return null; },
      pluginLog: () => {},
    });
    const on = l2.scheduleKeepAlive({ delayMs: 5 });
    ok(on.scheduled === true && typeof scheduledFn === 'function', 'keepAlive 开 → 排一次启动');
    await scheduledFn();
    ok(true, '排程回调可执行（已在跑 → 直接复用，不起进程）');
    rmTemp(dataHome2);
  }

  console.log('## 11. 默认配置从 <DATA_HOME>/capabilities/mirli-launcher.json 读（缺省/坏 JSON 都回默认）');
  {
    const dataHome = tempDir('cfgfile');
    fs.mkdirSync(path.join(dataHome, 'capabilities'), { recursive: true });
    const l1 = createMirliLauncher({ dataHome, probeImpl: async () => ({ reachable: true }), inspectPortImpl: () => null, killTreeImpl: () => ({ ok: true }), pluginLog: () => {} });
    ok(l1.status().autoStart === true && l1.status().keepAlive === false, '没有配置文件 → 默认（autoStart 开 / keepAlive 关）');
    fs.writeFileSync(path.join(dataHome, 'capabilities', 'mirli-launcher.json'), JSON.stringify({ autoStart: false, keepAlive: true, timeoutMs: 60000 }), 'utf8');
    const l2 = createMirliLauncher({ dataHome, probeImpl: async () => ({ reachable: true }), inspectPortImpl: () => null, killTreeImpl: () => ({ ok: true }), pluginLog: () => {} });
    ok(l2.status().autoStart === false && l2.status().keepAlive === true && l2.status().thresholds.timeoutMs === 60000, '读到主人保存的配置');
    fs.writeFileSync(path.join(dataHome, 'capabilities', 'mirli-launcher.json'), '{ broken', 'utf8');
    const l3 = createMirliLauncher({ dataHome, probeImpl: async () => ({ reachable: true }), inspectPortImpl: () => null, killTreeImpl: () => ({ ok: true }), pluginLog: () => {} });
    ok(l3.status().autoStart === true, '坏 JSON → 回默认（fail-closed，不乱起进程）');
    rmTemp(dataHome);
  }

  console.log(`\n${failures === 0 ? '✅' : '❌'} test-mirli-launcher：${passed} 通过 / ${failures} 失败`);
  process.exit(failures === 0 ? 0 : 1);
} catch (error) {
  console.error('❌ test-mirli-launcher 异常：', error && (error.stack || error.message || error));
  process.exit(1);
}