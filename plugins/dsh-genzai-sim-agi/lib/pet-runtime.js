/**
 * @file lib/pet-runtime.js
 * @role 桌宠宿主运行时：启停/看护 Electron 进程、host.json 位置、设置与窗口状态
 * @exports createPetRuntime, APP_EXIT_GRACE_MS
 * @depends pet-config.js, electron-runtime.js, (仅 node:*)
 * @note P66-R2：取代旧 lib/pet.js 的 createPetService（第三方安装器已退役）。
 *       pet-app 源码在本插件 pet-app/；Electron 运行时用数据目录下已下载的 electron.exe。
 * @ai 改启动参数/看护策略前先看 _work/plans/P66-PLAN.md §5.1；不许把 token 写进日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { detectElectronPath, ELECTRON_VERSION } from './electron-runtime.js';
import { readPetSettings, writePetSettings, petRoot, DEFAULT_PET_SETTINGS } from './pet-config.js';

/** 退出后等这么久再拉起（给 Electron 自己收尾的时间）。 */
export const APP_EXIT_GRACE_MS = 1500;
/** 10 分钟内最多拉起 3 次；再崩就停手，等用户点“启动”。 */
const CRASH_WINDOW_MS = 10 * 60 * 1000;
const CRASH_LIMIT = 3;
const LOG_MAX_BYTES = 1024 * 1024;
const LOG_KEEP = 3;

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Windows 上别的登录会话里的进程会 EPERM：活着但没权限。
    return error?.code === 'EPERM';
  }
}

/**
 * @param {object} opts
 * @param {string} opts.stateDir      数据目录（data/）
 * @param {string} opts.pluginRoot    插件根（pet-app 所在）
 * @param {() => string} [opts.currentDshUrl] 仅用于日志
 * @param {(msg:string, ...args:any[])=>void} [opts.pluginLog]
 * @param {Function} [opts.spawnImpl] 测试注入的 spawn
 */
export function createPetRuntime({
  stateDir,
  pluginRoot = '',
  currentDshUrl = () => '',
  version = '',
  pluginLog = () => {},
  spawnImpl = spawn,
} = {}) {
  const root = petRoot(stateDir);
  const appDir = path.join(String(pluginRoot || ''), 'pet-app');
  const hostFile = path.join(root, 'host.json');
  const pidFile = path.join(root, 'pet.pid');
  const stateFile = path.join(root, 'state.json');
  const logDir = path.join(root, 'logs');
  const logFile = path.join(logDir, 'pet.log');

  let child = null;
  let childStartedAt = 0;
  let manualStop = false;
  let disposing = false;
  let lastError = '';
  let restartTimer = null;
  let crashTimes = [];
  let lastSpawnAt = 0;
  /** 当前 child 的 exit Promise；stop/restart 等它落地，避免旧 exit 被当崩溃。 */
  let childExitPromise = null;
  /** 当前 child 的 exit 事件是否已经处理过（stop 判断要不要把迟到的 pid 记入忽略表）。 */
  let childExitFired = false;
  /** 已由 stop 主动结束、但 exit 事件还没到的 pid：迟到的 exit 一律忽略。 */
  const ignoredExitPids = new Set();

  function log(message) {
    try { pluginLog(`[pet-runtime] ${message}`); } catch {}
  }

  function settings() {
    try {
      return readPetSettings(stateDir);
    } catch (error) {
      // BE-44（P69-S2）：兜底不再二次裸读（第二次同样会抛，且没保护）。
      // 读设置失败就回到默认值，status/start 仍能给可读状态，不让异常逃出调用点。
      log(`读设置失败，本次用默认值：${String(error?.message ?? error)}`);
      return { ...DEFAULT_PET_SETTINGS };
    }
  }

  function electronPathFor(cfg) {
    // R4-fix：配置里的路径必须真的存在才用。旧第三方迁移过来的 `.dsh/surfcore/runtime/...`
    // 卸载后就失效了；失效时回退到数据区检测，
    // 否则重启后 status.electronOk=false，start/自动启动都会被误判成“没装 Electron”。
    const configured = String(cfg?.electronPath || '').trim();
    if (configured) {
      try { if (fs.existsSync(configured)) return configured; } catch {}
    }
    return detectElectronPath({ stateDir }) || '';
  }

  function appInstalled() {
    try { return fs.existsSync(path.join(appDir, 'package.json')); } catch { return false; }
  }

  function readPid() {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      return Number.isFinite(pid) && pid > 0 ? pid : 0;
    } catch { return 0; }
  }

  function writePid(pid) {
    try { fs.writeFileSync(pidFile, String(pid), { encoding: 'utf8', mode: 0o600 }); } catch {}
  }

  function clearPid() {
    try { fs.rmSync(pidFile, { force: true }); } catch {}
  }

  function rotateLogs() {
    try {
      const stat = fs.statSync(logFile);
      if (stat.size < LOG_MAX_BYTES) return;
      for (let index = LOG_KEEP - 1; index >= 1; index -= 1) {
        const from = `${logFile}.${index}`;
        const to = `${logFile}.${index + 1}`;
        try { fs.rmSync(to, { force: true }); } catch {}
        try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch {}
      }
      fs.renameSync(logFile, `${logFile}.1`);
    } catch {}
  }

  function readState() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return raw && typeof raw === 'object' ? raw : {};
    } catch { return {}; }
  }

  function writeStateAtomic(next) {
    try {
      fs.mkdirSync(root, { recursive: true });
      const tmp = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, stateFile);
      return true;
    } catch (error) {
      log(`写 state.json 失败：${String(error?.message ?? error)}`);
      return false;
    }
  }

  function status() {
    const cfg = settings();
    const electronPath = electronPathFor(cfg);
    const pid = (child && child.pid) || readPid();
    const running = Boolean(pid) && pidAlive(pid);
    const state = readState();
    return {
      ok: true,
      installed: appInstalled(),
      running,
      pid: running ? pid : null,
      electronOk: Boolean(electronPath) && fs.existsSync(electronPath),
      electronPath,
      electronVersion: ELECTRON_VERSION,
      appDir,
      dir: root,
      version: String(version || ''),
      model: cfg.model,
      scale: cfg.scale,
      opacity: cfg.opacity,
      autoStart: cfg.autoStart !== false,
      enabled: cfg.enabled !== false,
      position: state.position || null,
      lastError,
      hostFile,
      startedAt: childStartedAt || Number(state.startedAt) || 0,
    };
  }

  function crashGuardTripped() {
    const now = Date.now();
    crashTimes = crashTimes.filter((at) => now - at < CRASH_WINDOW_MS);
    return crashTimes.length >= CRASH_LIMIT;
  }

  function spawnApp(reason = 'start') {
    const cfg = settings();
    if (cfg.enabled === false) {
      return { ok: false, code: 'PET_DISABLED', error: '桌宠已在设置里关闭', hint: '在「桌宠」页打开开关' };
    }
    if (!appInstalled()) {
      return { ok: false, code: 'PET_APP_MISSING', error: '桌宠程序还没就绪（pet-app 缺失）', hint: '重新安装插件或检查 pet-app 目录' };
    }
    const electronPath = electronPathFor(cfg);
    if (!electronPath || !fs.existsSync(electronPath)) {
      return {
        ok: false, code: 'PET_ELECTRON_MISSING',
        error: '没找到 Electron 运行时',
        hint: '在「桌宠」页点「下载 Electron」，或填本机 electron.exe 路径',
      };
    }
    if (crashGuardTripped()) {
      return {
        ok: false, code: 'PET_CRASH_LOOP',
        error: '10 分钟内崩了 3 次，已停止自动拉起',
        hint: '看 data/pet/logs/pet.log，修好后点「启动」',
      };
    }

    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(root, { recursive: true });
    rotateLogs();

    const args = [
      appDir,
      `--host-file=${hostFile}`,
      `--data-dir=${root}`,
      // Chromium 的 userData 必须落在数据区（默认 %APPDATA% 在受限会话里会启动崩溃），
      // 顺带避免桌宠把 profile 写进用户漫游目录。
      `--user-data-dir=${path.join(root, 'profile')}`,
      `--disk-cache-dir=${path.join(root, 'profile', 'cache')}`,
    ];
    // 本机实测（Win11 + DSH 子进程）：Electron 45 带沙箱会在 browser 启动阶段崩（0x80000003）。
    // 只对桌宠进程关沙箱：app 只加载本地文件、CSP、contextIsolation、无 nodeIntegration，本地可信内容。
    // 要恢复沙箱把 settings.sandbox 改成 true 再测；不做全局 --no-sandbox。
    if (cfg.sandbox !== true) args.push('--no-sandbox');

    let fd = -1;
    try { fd = fs.openSync(logFile, 'a'); } catch {}
    manualStop = false;
    lastSpawnAt = Date.now();
    log(`启动桌宠（${reason}）：${electronPath} ${args.join(' ')}`);
    // DSH 的 Node 工具壳会把 ELECTRON_RUN_AS_NODE=1 传下来；桌宠必须当 Electron 跑。
    const childEnv = {
      ...process.env,
      GENZAI_PET_ROOT: root,
      GENZAI_PET_HOST_FILE: hostFile,
      GENZAI_PET_DSH_URL: String(currentDshUrl() || ''),
    };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    let next;
    try {
      next = spawnImpl(electronPath, args, {
        cwd: appDir,
        windowsHide: true,
        detached: false,
        env: childEnv,
        stdio: ['ignore', fd >= 0 ? fd : 'ignore', fd >= 0 ? fd : 'ignore'],
      });
    } catch (error) {
      if (fd >= 0) { try { fs.closeSync(fd); } catch {} }
      lastError = String(error?.message ?? error);
      log(`启动失败：${lastError}`);
      return { ok: false, code: 'PET_SPAWN_FAILED', error: lastError, hint: '看数据目录 pet/logs/pet.log' };
    }
    if (fd >= 0) { try { fs.closeSync(fd); } catch {} }

    child = next;
    childStartedAt = Date.now();
    writePid(next.pid);
    writeStateAtomic({ ...readState(), startedAt: childStartedAt });
    const spawnedPid = next.pid;
    let resolveExit = null;
    childExitPromise = new Promise((resolve) => { resolveExit = resolve; });
    childExitFired = false;
    let exitSettled = false;
    const settleExit = () => {
      if (exitSettled) return;
      exitSettled = true;
      try { resolveExit?.(); } catch {}
    };
    next.on?.('error', (error) => {
      lastError = String(error?.message ?? error);
      log(`进程错误：${lastError}`);
    });
    next.on?.('exit', (code, signal) => {
      // 关键：只有“当前 child”的 exit 才能清 child/pid；旧 child 迟到的 exit 只记录并忽略，
      // 否则 restart 时旧 exit 会把新 child 的 child/pid 清掉，并误触发 scheduleRestart()。
      const isCurrent = child === next;
      const ignored = ignoredExitPids.has(spawnedPid);
      if (ignored) ignoredExitPids.delete(spawnedPid);
      childExitFired = true;
      const wasManual = manualStop || ignored || !isCurrent;
      log(`桌宠退出（code=${code ?? ''} signal=${signal ?? ''}${isCurrent ? '' : '，旧子进程'}${wasManual ? '，手动停止/已忽略' : ''}）`);
      if (isCurrent) {
        child = null;
        childStartedAt = 0;
        clearPid();
      }
      settleExit();
      if (wasManual || disposing || !isCurrent) return;
      if (code !== 0) {
        lastError = `桌宠退出（code ${code ?? signal}）`;
        crashTimes.push(Date.now());
      }
      scheduleRestart();
    });
    return { ok: true, running: true, pid: next.pid, electronPath, appDir, reason };
  }

  function scheduleRestart() {
    if (disposing || manualStop) return;
    // 已有活着的 child 时绝不自动再拉起（P67-S2：旧 exit 竞态曾在这里多开实例）。
    if (child && pidAlive(child.pid)) return;
    const cfg = settings();
    if (cfg.enabled === false) return;
    if (crashGuardTripped()) { log('崩溃次数超限，停止自动拉起'); return; }
    if (restartTimer) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (disposing || manualStop || (child && pidAlive(child.pid))) return;
      try { spawnApp('restart-after-exit'); } catch (error) { log(`自动拉起失败：${String(error?.message ?? error)}`); }
    }, APP_EXIT_GRACE_MS + 500);
    restartTimer.unref?.();
  }

  async function start() {
    if (child && pidAlive(child.pid)) return { ok: true, already: true, running: true, pid: child.pid };
    const current = status();
    if (current.running) return { ok: true, already: true, running: true, pid: current.pid };
    const result = spawnApp('start');
    return result;
  }

  async function stop() {
    manualStop = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    const target = child;
    const pid = (target && target.pid) || readPid();
    const exitWait = target ? childExitPromise : null;
    if (!pid || !pidAlive(pid)) {
      if (!child || child === target) { child = null; childStartedAt = 0; }
      clearPid();
      // 进程已经没了：给 exit 事件最多 200ms 落地，别让 restart 在旧 exit 前 start。
      if (target) {
        await Promise.race([exitWait, new Promise((resolve) => setTimeout(resolve, 200))]);
      }
      return { ok: true, running: false, already: true };
    }
    log(`停止桌宠（pid ${pid}）`);
    try { process.kill(pid, 'SIGTERM'); } catch {}
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && pidAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (pidAlive(pid)) {
      try {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (pidAlive(pid)) {
      lastError = '桌宠进程没能停掉（可能需要手动结束 electron）';
      return { ok: false, running: true, pid, error: lastError };
    }
    // 主动结束：先摘掉“当前 child”，再等 exit 事件；即使事件后到，isCurrent=false 也不会
    // 清掉 restart 新起的 child，更不会 scheduleRestart()。
    if (child && child.pid === pid) { child = null; childStartedAt = 0; }
    if (exitWait) {
      await Promise.race([exitWait, new Promise((resolve) => setTimeout(resolve, 1500))]);
    }
    // 等超时还没收到 exit：把 pid 记入忽略表，稍后迟到的 exit 一律不触发自动拉起。
    if (pid && !childExitFired) {
      ignoredExitPids.add(pid);
      if (ignoredExitPids.size > 20) {
        const first = ignoredExitPids.values().next().value;
        if (first != null) ignoredExitPids.delete(first);
      }
    }
    if (!child) clearPid();
    return { ok: true, running: false };
  }

  async function restart() {
    const stopped = await stop();
    // 旧进程没停掉就别再起新的（否则又会出现孤儿 + 单实例锁冲突）。
    if (stopped && stopped.ok === false) return stopped;
    manualStop = false;
    return start();
  }

  async function ensureAutoStart() {
    const cfg = settings();
    if (cfg.enabled === false) return { ok: true, skipped: 'disabled' };
    if (cfg.autoStart === false) return { ok: true, skipped: 'autoStart-off' };
    const current = status();
    if (current.running) return { ok: true, already: true, running: true };
    if (!current.installed) return { ok: true, skipped: 'app-not-ready' };
    if (!current.electronOk) return { ok: true, skipped: 'electron-missing' };
    const result = await start();
    if (result?.ok === false) log(`自动启动跳过：${result.error}`);
    return result;
  }

  /** 页面“重置位置”：清掉 state.json 的 position，下次渲染回右下角。 */
  function resetPosition() {
    const state = readState();
    delete state.position;
    const ok = writeStateAtomic(state);
    return { ok, position: null };
  }

  /** 兼容 pet-chat 的旧接口（chat 段在 settings.json 的 chat）。 */
  function readConfig() {
    return settings();
  }

  function configure(patch = {}) {
    const next = writePetSettings(stateDir, patch);
    try { pluginLog(`[pet-runtime] 设置已保存（autoStart=${next.autoStart} enabled=${next.enabled}）`); } catch {}
    return next;
  }

  function summary() {
    return status();
  }

  async function dispose() {
    disposing = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    try { await stop(); } catch (error) { log(`dispose 停止失败：${String(error?.message ?? error)}`); }
  }

  return {
    create: true,
    root,
    appDir,
    hostFile,
    stateFile,
    status,
    summary,
    start,
    stop,
    restart,
    ensureAutoStart,
    resetPosition,
    readConfig,
    configure,
    settings,
    dispose,
  };
}
