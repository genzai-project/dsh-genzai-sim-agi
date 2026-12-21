// @domain bridge
// P76-FIX-S1 Qwen4 受控自动启动器（text-launcher.js）全离线测试：fake spawn/probe/port/clock/resources/kill，不启动真实进程、不碰真实端口/DSH/Qwen4。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAUNCHER_CONFIG, KNOWN_BACKEND, normalizeLauncherConfig, validateLauncherConfig, createQwen4Launcher, sanitizeLauncherLog,
} from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-launcher.js';

let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qwen4-launcher-'));
if (!tempRoot.startsWith(os.tmpdir()) || !path.basename(tempRoot).startsWith('genzai-qwen4-launcher-')) throw new Error('临时目录越界');
// 校验夹具用的占位绝对路径（不创建文件、不指向真实程序；用临时目录拼出，避免写死本机盘符路径）。
const fixtureDir = path.join(os.tmpdir(), 'genzai-qwen4-fixture');

function makeWorld(overrides = {}) {
  const w = {
    clock: 100000, config: { ...DEFAULT_LAUNCHER_CONFIG }, port: null, probeOk: false, spawns: [], kills: [], exits: [], childPid: 5000, workerPid: 5001,
    resources: { ok: true, snapshot: { vramFreeMiB: 7000, vramTotalMiB: 8000, ramFreeMiB: 6000 } },
    gpu: { ok: true, uuid: 'GPU-1234abcd-5678' }, state: null, logs: [], scheduled: [], autoPortOnSpawn: true, exitOnSpawn: null,
    ...overrides,
  };
  w.child = () => ({ handlers: {} });
  w.spawnImpl = (file, args, opts) => {
    w.spawns.push({ file, args, opts });
    const pid = w.childPid;
    const child = { pid, once(ev, fn) { (w.lastHandlers ||= {})[ev] = fn; if (ev === 'exit' && w.exitOnSpawn !== null) queueMicrotask(() => { try { fn(w.exitOnSpawn); } catch {} }); }, unref() {} };
    w.lastHandlers = {};
    w.children ||= []; w.children.push(child);
    if (w.autoPortOnSpawn) w.port = { pid: w.workerPid };
    return child;
  };
  w.killTreeImpl = async (pid) => { w.kills.push(pid); if (Number(pid) === w.childPid || Number(pid) === w.workerPid) { w.port = null; } return { ok: true }; };
  w.isDescendantImpl = async (root, pid) => Number(root) === 5000 && (Number(pid) === 5000 || Number(pid) === 5001);
  w.inspectPortImpl = async () => w.port;
  w.probeImpl = async () => ({ ok: w.probeOk || Boolean(w.port && w.autoPortOnSpawn) });
  w.checkResourcesImpl = async () => w.resources;
  w.gpuUuidImpl = async () => w.gpu;
  w.readOwnerStateImpl = () => w.state ? JSON.parse(JSON.stringify(w.state)) : null;
  w.writeOwnerStateImpl = (s) => { w.state = JSON.parse(JSON.stringify(s)); };
  w.clearOwnerStateImpl = () => { w.state = null; };
  w.appendLogImpl = (line) => { w.logs.push(line); };
  w.readLogTailImpl = () => w.logs.slice(-3);
  w.scheduleImpl = (fn, ms) => { w.scheduled.push({ fn, ms }); return { unref() {} }; };
  w.now = () => w.clock;
  w.sleep = async (ms) => { w.clock += ms; };
  w.launcher = createQwen4Launcher({
    dataHome: path.join(tempRoot, 'data'), readConfig: () => w.config, probeImpl: (...a) => w.probeImpl(...a), inspectPortImpl: (...a) => w.inspectPortImpl(...a),
    isDescendantImpl: (...a) => w.isDescendantImpl(...a), spawnImpl: (...a) => w.spawnImpl(...a), killTreeImpl: (...a) => w.killTreeImpl(...a), checkResourcesImpl: (...a) => w.checkResourcesImpl(...a),
    gpuUuidImpl: (...a) => w.gpuUuidImpl(...a), now: w.now, sleep: w.sleep, fileProbe: () => true, readOwnerStateImpl: (...a) => w.readOwnerStateImpl(...a),
    writeOwnerStateImpl: (...a) => w.writeOwnerStateImpl(...a), clearOwnerStateImpl: (...a) => w.clearOwnerStateImpl(...a), appendLogImpl: (...a) => w.appendLogImpl(...a),
    readLogTailImpl: (...a) => w.readLogTailImpl(...a), scheduleImpl: (...a) => w.scheduleImpl(...a),
  });
  return w;
}

try {
  // ── 1. 默认配置与校验 ───────────────────────────────────────────────────────
  eq(DEFAULT_LAUNCHER_CONFIG.autoStart, true, '默认按需自动启动');
  eq(DEFAULT_LAUNCHER_CONFIG.keepAlive, false, '随 DSH 启动常驻默认关');
  eq(DEFAULT_LAUNCHER_CONFIG.timeoutMs >= 60000, true, '默认冷启动超时给足（≥60s）');
  eq(validateLauncherConfig({}).ok, true, '空配置合法（路径留空 = 内置默认）');
  eq(validateLauncherConfig({ schemaVersion: 1, autoStart: false }).ok, true, '旧 schemaVersion 1 配置可升级读取');
  ok(validateLauncherConfig({ backendScript: path.join(fixtureDir, 'start-qwen4-kvmem.bat') }).ok === false, '.bat 不能当自动入口');
  ok(validateLauncherConfig({ backendScript: 'relative\\start-backend.ps1' }).ok === false, '相对路径被拒绝');
  ok(validateLauncherConfig({ backendScript: '\\\\server\\share\\start-backend.ps1' }).ok === false, 'UNC 路径被拒绝');
  ok(validateLauncherConfig({ backendScript: 'C:\\tools\\..\\evil.ps1' }).ok === false, '.. 路径被拒绝');
  ok(validateLauncherConfig({ backendScript: path.join(fixtureDir, 'run.exe') }).ok === false, '后端脚本只接受 .ps1');
  ok(validateLauncherConfig({ backendScript: path.join(fixtureDir, 'start-backend.ps1') }).ok === true, '绝对路径 .ps1 可覆盖');
  ok(validateLauncherConfig({ modelPath: path.join(fixtureDir, 'qwen.gguf') }).ok === true, '模型路径可覆盖（.gguf）');
  ok(validateLauncherConfig({ modelPath: path.join(fixtureDir, 'run.exe') }).ok === false, '模型路径类型不符被拒绝');
  ok(validateLauncherConfig({ modelPath: path.join(fixtureDir, 'sk-' + 'abcdef123456.gguf') }).ok === false, '路径里的密钥样字符串被拒绝');
  ok(validateLauncherConfig({ timeoutMs: 100 }).ok === false, '过小超时值被拒绝');
  ok(validateLauncherConfig({ minFreeVramMiB: -5 }).ok === false, '负阈值被拒绝');
  ok(validateLauncherConfig({ minFreeRamMiB: 4096, keepAlive: true, autoStart: false }).ok === true, '阈值/开关可配置');
  ok(validateLauncherConfig({ autoStart: 'yes' }).ok === false, '布尔字段类型校验');
  eq(normalizeLauncherConfig({ autoStart: false, timeoutMs: 75000.4, junk: 1 }).junk, undefined, '归一后只保留已知字段');
  eq(normalizeLauncherConfig({ schemaVersion: 1, enabled: true, executable: 'x.bat', args: ['/c'] }).autoStart, true, '旧 v1 配置升级后不继承 enabled/executable/args，回到安全默认');
  eq(normalizeLauncherConfig({ timeoutMs: 75000.4 }).timeoutMs, 75000, '数值四舍五入取整');

  // ── 2. 日志脱敏 ─────────────────────────────────────────────────────────────
  const dirty = 'start C:\\Users\\alice\\Qwen4\\server.exe --token Bearer abc.def sk-abcdef123456 /home/alice/x';
  const clean = sanitizeLauncherLog(dirty);
  ok(!clean.includes('Users') && !clean.includes('/home/alice') && !clean.includes('sk-abcdef123456') && !clean.includes('Bearer abc.def'), '日志摘要去掉本机路径与密钥样字符串');
  ok(sanitizeLauncherLog('line1\nline2\r\nline3', 100).split('\n').length === 1, '日志压成单行');

  // ── 3. 已经就绪：不重复启动 ─────────────────────────────────────────────────
  {
    const w = makeWorld({ probeOk: true });
    const r = await w.launcher.ensureReady();
    ok(r.ok && r.alreadyReady === true && r.started === false, '18200 已就绪 → alreadyReady，不 spawn');
    eq(w.spawns.length, 0, '已就绪零 spawn');
    eq(w.kills.length, 0, '已就绪零 kill');
    eq(w.launcher.status().phase, 'ready', 'status.phase=ready');
  }

  // ── 4. 按需自动启动成功：spawn 参数、记录自有 pid、状态 ─────────────────────
  {
    const w = makeWorld();
    w.autoPortOnSpawn = true;
    const beforePort = w.port;
    eq(beforePort, null, '初始端口空闲');
    const r = await w.launcher.ensureReady();
    ok(r.ok === true && r.started === true && r.alreadyReady === false, '按需自动启动就绪');
    eq(w.spawns.length, 1, '只 spawn 一次');
    const s = w.spawns[0];
    eq(s.file, KNOWN_BACKEND.powershell, 'spawn 目标是 powershell.exe（不是 .bat）');
    ok(s.args.join(' ').startsWith('-NoProfile -ExecutionPolicy Bypass -File '), '用 -File 直接执行后端 .ps1');
    ok(s.args.includes(KNOWN_BACKEND.backendScript) && s.args.includes(KNOWN_BACKEND.modelPath) && s.args.includes(KNOWN_BACKEND.mmprojPath), '默认脚本/模型/视觉投影路径来自内置默认');
    ok(!s.args.some((a) => /\.bat$/i.test(a) || /taskkill|\/IM|pause|\bping\b/i.test(a)), '参数里没有 .bat / taskkill / ping / pause');
    eq(s.opts.shell, false, 'spawn 不使用 shell');
    eq(s.opts.windowsHide, true, '隐藏窗口');
    const argAfter = (flag) => s.args[s.args.indexOf(flag) + 1];
    eq(argAfter('-Backend'), 'polystrata', '-Backend 与原 bat 一致');
    eq(argAfter('-Gpu'), 'GPU-1234abcd-5678', 'GPU UUID 来自 nvidia-smi 只读查询（fake）');
    eq(argAfter('-Port'), '18200', '端口 18200');
    eq(argAfter('-Context'), '65536', 'ctx 65536');
    eq(argAfter('-HostMiB'), '8192', '与 bat 同参 HostMiB');
    eq(argAfter('-VisionResidency'), 'overlay', '与 bat 同参 VisionResidency');
    ok(s.args.includes('-Vision') && argAfter('-Mmproj') === KNOWN_BACKEND.mmprojPath, 'Vision 与 Mmproj 同 bat');
    ok(w.state && w.state.rootPid === 5000 && w.state.portPid === 5001 && w.state.owner === 'genzai-sim-agi/qwen4', '记录自有根进程 pid 与经归属校验的端口 pid');
    const st = w.launcher.status();
    eq(st.phase, 'ready', '状态：已就绪');
    eq(st.owned, true, '状态：自有实例');
    eq(st.last.ok, true, 'last.ok=true');
    ok(st.lastLog.length >= 1 && !JSON.stringify(st).includes('<本机路径>') && !JSON.stringify(st).includes('C:\\\\'), 'status/日志摘要不含本机绝对路径');
    const diag = w.launcher.diagnose();
    ok(diag.logFile.includes('qwen4-launcher.log') && !diag.logFile.includes(tempRoot), '诊断只给日志逻辑位置，不暴露本机路径');
    ok(w.logs.some((l) => l.includes('就绪')), '日志写入状态摘要');
  }

  // ── 5. 并发 ensureReady 去重 ────────────────────────────────────────────────
  {
    const w = makeWorld();
    const [a, b, c] = await Promise.all([w.launcher.ensureReady(), w.launcher.ensureReady(), w.launcher.ensureReady()]);
    ok(a.ok && b.ok && c.ok, '并发调用都拿到同一次成功结果');
    eq(w.spawns.length, 1, '并发去重：只 spawn 一次');
  }

  // ── 6. 资源不足 / GPU 租约冲突：不启动，给出清楚 hint ────────────────────────
  {
    const w = makeWorld({ resources: { ok: false, code: 'QWEN4_RESOURCE_LOW', error: 'GPU 可用显存不足（剩余 100 MiB，需至少保留 512 MiB）', hint: '先等占用显存的其它本地模型任务结束' } });
    const r = await w.launcher.ensureReady();
    ok(r.ok === false && r.code === 'QWEN4_RESOURCE_LOW', '资源不足如实失败');
    ok(/显存不足/.test(r.error) && /其它本地模型任务/.test(r.hint), '资源不足 hint 可操作');
    eq(w.spawns.length, 0, '资源不足零 spawn');
    eq(w.kills.length, 0, '资源不足零 kill');
  }
  {
    const w = makeWorld({ resources: { ok: false, code: 'QWEN4_GPU_BUSY', error: '当前有其它本地模型任务占用显存租约（paint）', hint: '等它完成后再试；不会抢占' } });
    const r = await w.launcher.ensureReady();
    ok(r.ok === false && r.code === 'QWEN4_GPU_BUSY', '显存租约被占用 → GPU_BUSY');
    eq(w.spawns.length, 0, '租约冲突零 spawn');
  }

  // ── 7. 18200 被别的非自有进程占用：不抢不杀 ─────────────────────────────────
  {
    const w = makeWorld({ port: { pid: 9999 }, autoPortOnSpawn: false });
    const r = await w.launcher.ensureReady();
    ok(r.ok === false && r.code === 'QWEN4_PORT_BUSY', '端口被非自有进程占用 → PORT_BUSY');
    ok(/不会抢占或结束/.test(r.hint), 'hint 说明不会抢占/结束其他进程');
    eq(w.spawns.length, 0, '端口被占用零 spawn');
    eq(w.kills.length, 0, '端口被占用零 kill');
    const stopped = await w.launcher.stop();
    eq(stopped.code, 'QWEN4_STOP_NOT_OWNED', '停止：非自有占用拒绝');
    eq(w.kills.length, 0, '停止：非自有进程零 kill');
  }

  // ── 8. GPU 找不到 / 提前退出 / spawn 抛错 / 超时清理 + 冷却 ──────────────────
  {
    const w = makeWorld({ gpu: { ok: false, code: 'QWEN4_GPU_NOT_FOUND', error: '没找到可用的 NVIDIA GPU' } });
    const r = await w.launcher.ensureReady();
    eq(r.code, 'QWEN4_GPU_NOT_FOUND', '找不到 GPU UUID 不启动');
    eq(w.spawns.length, 0, '无 GPU 零 spawn');
  }
  {
    const w = makeWorld({ exitOnSpawn: 1, autoPortOnSpawn: false });
    const r = await w.launcher.ensureReady();
    ok(r.ok === false && r.code === 'QWEN4_LAUNCHER_EXITED', '进程早退 → LAUNCHER_EXITED');
    ok(w.kills.includes(5000), '早退清理自有进程树');
    eq(w.state, null, '早退清掉自有记录');
    ok(!/raw|stack/i.test(r.error), '错误脱敏');
  }
  {
    const w = makeWorld();
    w.spawnImpl = () => { throw new Error('raw spawn secret'); };
    const r = await w.launcher.ensureReady();
    eq(r.code, 'QWEN4_LAUNCHER_SPAWN_FAILED', 'spawn 抛错 → SPAWN_FAILED');
    ok(!String(r.error + r.hint).includes('raw spawn secret'), 'spawn 原始异常不回显');
  }
  {
    const w = makeWorld();
    w.autoPortOnSpawn = false;
    w.config = { ...DEFAULT_LAUNCHER_CONFIG, timeoutMs: 4000, pollIntervalMs: 500, cooldownMs: 60000 };
    const r = await w.launcher.ensureReady();
    ok(r.ok === false && r.code === 'QWEN4_LAUNCH_TIMEOUT', '超时 → LAUNCH_TIMEOUT');
    ok(/超时/.test(r.error) && /自有/.test(r.hint), '超时说明+已清理自有进程');
    ok(w.kills.includes(5000), '超时结束本次自有进程树');
    eq(w.state, null, '超时清掉自有记录');
    ok(w.clock >= 104000, '轮询推进到超时时刻（fake clock）');
    const st = w.launcher.status();
    eq(st.phase, 'failed', '超时后状态=启动失败');
    eq(st.cooldown, true, '失败后进入冷却');
    const before = w.spawns.length;
    const again = await w.launcher.ensureReady({ trigger: 'auto' });
    ok(again.ok === false && again.cooldown === true && w.spawns.length === before, '冷却期内自动触发不重复拉起');
    // 主人手动启动不受冷却限制
    w.autoPortOnSpawn = true;
    const manual = await w.launcher.ensureReady({ trigger: 'manual' });
    ok(manual.ok === true && w.spawns.length === before + 1, '手动启动可绕过冷却');
  }

  // ── 9. 端口归属无法确认 → 不冒充 ready，清理自有进程 ────────────────────────
  {
    const w = makeWorld({ workerPid: 7777 });
    w.port = null;
    w.spawnImpl = (file, args, opts) => { w.spawns.push({ file, args, opts }); w.port = { pid: 7777 }; return { pid: 5000, once() {}, unref() {} }; };
    const r = await w.launcher.ensureReady();
    ok(r.ok === false && r.code === 'QWEN4_OWNERSHIP_UNVERIFIED', '端口响应者不是自有进程树 → OWNERSHIP_UNVERIFIED');
    ok(w.kills.includes(5000), '归属不明时只清理本次刚 spawn 的自有根进程');
    eq(w.state, null, '归属不明清掉记录');
  }

  // ── 10. 停止只杀自有；重启；自动启动关闭 ────────────────────────────────────
  {
    const w = makeWorld();
    await w.launcher.ensureReady();
    eq(w.state.rootPid, 5000, '启动后记录自有根 pid');
    // 端口被换成陌生进程后，停止必须拒绝
    w.port = { pid: 9999 };
    const refused = await w.launcher.stop();
    ok(refused.ok === false && refused.code === 'QWEN4_STOP_NOT_OWNED', '停止前校验端口归属：陌生占用拒绝');
    eq(w.kills.length, 0, '拒绝时零 kill');
    ok(w.state && w.state.rootPid === 5000, '拒绝时保留旧记录');
    // 恢复为自有端口 → 可停止
    w.port = { pid: 5001 };
    const stopped = await w.launcher.stop();
    ok(stopped.ok === true && stopped.stopped === true, '停止自有实例成功');
    ok(w.kills.includes(5000), '只结束记录的自有进程树根 pid');
    eq(w.state, null, '停止后清掉自有记录');
    eq(w.port, null, '端口释放');
    const again = await w.launcher.stop();
    ok(again.ok === true && again.stopped === false && again.alreadyStopped === true, '没有自有实例时停止是幂等的 no-op');
    eq(w.kills.filter((p) => p === 5000).length, 1, '不会重复 kill');
    // 重启：stop（no-op）→ ensureReady(manual) → 再 spawn
    const before = w.spawns.length;
    const restarted = await w.launcher.restart();
    ok(restarted.ok === true && w.spawns.length === before + 1, '重启 = 停止自有 + 重新启动');
  }
  {
    const w = makeWorld({ config: { ...DEFAULT_LAUNCHER_CONFIG, autoStart: false } });
    const r = await w.launcher.ensureReady({ trigger: 'auto' });
    ok(r.ok === false && r.code === 'QWEN4_AUTOSTART_OFF', '关闭按需自动启动后，自动触发不启动');
    eq(w.spawns.length, 0, '自动触发零 spawn');
    const m = await w.launcher.ensureReady({ trigger: 'manual' });
    ok(m.ok === true && w.spawns.length === 1, '即使关闭自动启动，主人手动按钮仍可启动');
  }

  // ── 11. keepAlive 默认关；显式开启后宿主空闲延后尝试一次 ────────────────────
  {
    const w = makeWorld();
    eq(w.launcher.scheduleKeepAlive().scheduled, false, 'keepAlive 默认关：不排程');
    eq(w.scheduled.length, 0, '默认不设置定时器');
    w.config = { ...DEFAULT_LAUNCHER_CONFIG, keepAlive: true };
    const sched = w.launcher.scheduleKeepAlive({ delayMs: 15000 });
    eq(sched.scheduled, true, '开启 keepAlive 后排队一次空闲启动');
    eq(w.scheduled.length, 1, '只排一次');
    eq(w.scheduled[0].ms, 15000, '延后执行，不阻塞宿主加载');
    w.scheduled[0].fn();
    const joined = await w.launcher.ensureReady({ trigger: 'auto' });
    ok(joined.ok === true && w.spawns.length === 1, '常驻启动走同一条受控 ensureReady（去重）');
  }

  // ── 12. 旧配置（enabled/executable/args）不会被执行 ──────────────────────────
  {
    const w = makeWorld({ config: { schemaVersion: 1, enabled: true, executable: 'C:\\temp\\run.bat', args: ['/c', 'evil'], updatedBy: 'owner' } });
    const st = w.launcher.status();
    eq(st.valid, true, '读取旧配置时按新默认升级（不因旧字段报错）');
    eq(st.autoStart, true, '升级后使用新默认 autoStart=true');
    const r = await w.launcher.ensureReady();
    ok(r.ok === true && w.spawns.length === 1, '升级后启动的是内置后端脚本');
    ok(!w.spawns[0].args.some((a) => /run\.bat|\/c|evil/.test(a)), '旧 executable/args 完全不会被传入');
    eq(w.spawns[0].file, KNOWN_BACKEND.powershell, 'spawn 仍为 powershell 直接启动后端脚本');
  }

  console.log(`✅ test-qwen4-launcher 通过（${checks} 项断言）`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
