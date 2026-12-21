/**
 * @file lib/services/bridge-launcher.js
 * @role 桥接进程启动器：单飞（并发 start 合并成一次）+ 进程内命名互斥（start/stop/restart 同一把锁），
 *       外加原有的「启动后最多等 12 秒端口」与「Windows 停止脚本 + 按 lock pid 兜底」逻辑。
 * @exports createMutex, createBridgeLauncher
 * @depends node:fs, node:path, node:child_process, ../paths.js（findNodeExe / 仓库根 / 监管日志路径的默认值）
 * @note 为什么需要它（P60-R4）：`lib/bridge.js` 原来的 start() 是 check-then-act——
 *       `await portOpen()` 之后才 `spawn`。控制台按钮与主循环 supervisor 在 60ms 内并发时，
 *       两个调用方都看到「端口没开」→ 各 spawn 一个 node 进程（2026-12-08T14:06:30Z 双 pid 现场）。
 *       三层职责分开：
 *       ① 本文件的单飞 Promise：同一个意图的并发 start 合并成一次，跟随者回 `joined:true`；
 *       ② 本文件的 Map 互斥：start/stop/restart 串行，防止 start 与 stop 交错后又 spawn；
 *       ③ 跨进程锁是**桥接进程自己**起来后才写的最后一道闸（在 src/bridge.js 里），本文件不读写它，
 *          避免出现第二个写者。
 * @ai 改这里前：① start/stop/restart 的**返回结构**是控制台/手机接口契约，键名不许改；
 *     ② 任何新增的拉起/停止入口也必须走同一把互斥；③ 不要在这里读写桥接的跨进程锁文件；
 *     ④ `scripts/test-bridge-single-spawn.mjs` 用假 spawn 钉死「三次并发只 spawn 一次」与
 *       「start/stop 交错不留进程」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BRIDGE_SUPERVISOR_LOG, QQBOT_ROOT, findNodeExe as defaultFindNodeExe } from '../paths.js';

const DEFAULT_START_POLL_MS = 500;
const DEFAULT_START_POLL_TRIES = 24; // 500ms × 24 = 12 秒（原逻辑不动）
const DEFAULT_STOP_POLL_MS = 400;
const DEFAULT_STOP_POLL_TRIES = 10;
const RESTART_GAP_MS = 800;

/**
 * 一个命名队列：同名任务永远等前一个结束（前一个失败也继续排下一个）。
 * 返回的 promise 会保留任务的成败；队列尾部把错误吞掉，避免一次失败卡死整条队列。
 */
export function createMutex() {
  const tails = new Map();
  function run(name, task) {
    const key = String(name || 'default');
    const prev = tails.get(key) ?? Promise.resolve();
    const current = prev.then(() => task(), () => task());
    const tail = current.then(() => {}, () => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return current;
  }
  run.size = () => tails.size;
  return run;
}

/**
 * @param {object} options
 * @param {(port?: number) => Promise<boolean>} options.portOpen 端口探活（必填，默认取配置端口）
 * @param {() => number|null} [options.lockPid]     桥接 lock 里的 pid（默认实现由 lib/bridge.js 注入）
 * @param {(pid: number) => boolean} [options.pidAlive]
 * @param {(text: string) => void} [options.log]    监管日志（bridge-supervisor.log）
 * @param {(exe: string, args: string[]) => object} [options.spawnFn]
 * @param {() => string} [options.findNodeExe]
 * @param {(pid: number) => void} [options.killFn]
 * @param {string} [options.platform]               'win32' 才走 PowerShell 停止脚本
 * @param {string} [options.root]                   仓库根（找 scripts/stop-qq-bot.ps1 与 src/bridge.js）
 * @param {string} [options.supervisorLog]          监管日志路径（失败回执里回给界面）
 * @param {(ms: number) => Promise<void>} [options.sleep]
 */
export function createBridgeLauncher(options = {}) {
  const portOpen = options.portOpen;
  if (typeof portOpen !== 'function') throw new TypeError('createBridgeLauncher 需要 portOpen()');
  const lockPidFn = typeof options.lockPid === 'function' ? options.lockPid : () => null;
  const pidAliveFn = typeof options.pidAlive === 'function' ? options.pidAlive : () => false;
  const appendLog = typeof options.log === 'function' ? options.log : () => {};
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawn;
  const findNodeExe = typeof options.findNodeExe === 'function' ? options.findNodeExe : defaultFindNodeExe;
  const killFn = typeof options.killFn === 'function' ? options.killFn : (pid) => process.kill(pid);
  const platform = String(options.platform || process.platform);
  const root = String(options.root || QQBOT_ROOT);
  const supervisorLog = String(options.supervisorLog || BRIDGE_SUPERVISOR_LOG);
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
  const startPollMs = Number(options.startPollMs) > 0 ? Number(options.startPollMs) : DEFAULT_START_POLL_MS;
  const startPollTries = Number(options.startPollTries) > 0 ? Number(options.startPollTries) : DEFAULT_START_POLL_TRIES;
  const stopPollMs = Number(options.stopPollMs) > 0 ? Number(options.stopPollMs) : DEFAULT_STOP_POLL_MS;
  const stopPollTries = Number(options.stopPollTries) > 0 ? Number(options.stopPollTries) : DEFAULT_STOP_POLL_TRIES;
  const withMutex = createMutex();

  // 单飞：从 start() 被调用到这次 start 结束，期间再按「启动」都算同一次请求。
  // 想「先停再起」请用 restart()（它自己也走同一把互斥，不会被 tick 插队再 spawn）。
  let inFlightStart = null;

  async function runStart({ dshWebUrl = '' } = {}) {
    if (await portOpen()) return { ok: true, already: true, message: '桥接已经在跑' };
    const env = { ...process.env };
    if (dshWebUrl) env.DSH_WEB_URL = String(dshWebUrl);
    // 直接 spawn node.exe，不经过 cmd/start.bat：
    // Windows 11 的默认终端会把 start.bat 里的 node 控制台托管成 WindowsTerminal 窗口，
    // 即使 cmd 用了 windowsHide 也仍会弹一个标题为“node src/bridge.js”的黑框。
    // 桥接启动时会自己收紧 state/ ACL，所以这里不需要 start.bat 的那一步；
    // 手动双击 start.bat 仍然保留（可见日志 + 崩溃循环）。
    const nodeExe = findNodeExe();
    if (!/^node(\.exe)?$/i.test(path.basename(String(nodeExe)))) {
      return { ok: false, error: `找不到真正的 node.exe（当前解析到 ${nodeExe}）` };
    }
    const child = spawnFn(nodeExe, [path.join(root, 'src', 'bridge.js')], {
      cwd: root,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref?.();
    appendLog(`已请求启动 bridge.js（无窗口，pid ${child.pid ?? '?'}，DSH=${env.DSH_WEB_URL ?? 'config'}）`);
    for (let i = 0; i < startPollTries; i += 1) {
      await sleep(startPollMs);
      if (await portOpen()) return { ok: true, started: true, message: '桥接已启动' };
    }
    return { ok: false, error: '启动后 12 秒仍未监听控制台端口，请查看桥接日志', log: supervisorLog };
  }

  async function runStop() {
    if (!(await portOpen()) && !lockPidFn()) return { ok: true, already: true, message: '桥接本来就没在跑' };
    if (platform === 'win32') {
      const script = path.join(root, 'scripts', 'stop-qq-bot.ps1');
      if (!fs.existsSync(script)) return { ok: false, error: `找不到 ${script}` };
      const result = await new Promise((resolve) => {
        const child = spawnFn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
          cwd: root,
          windowsHide: true,
        });
        let out = '';
        let err = '';
        child.stdout?.on('data', (chunk) => { out += chunk; });
        child.stderr?.on('data', (chunk) => { err += chunk; });
        child.on('exit', (code) => resolve({ code, out: out.slice(-2000), err: err.slice(-1000) }));
        child.on('error', (error) => resolve({ code: -1, out: '', err: String(error?.message ?? error) }));
      });
      appendLog(`stop-qq-bot.ps1 exit=${result.code} ${result.out}`);
      let stopped = !(await portOpen());
      if (!stopped) {
        // 兜底：PowerShell 脚本可能因编码/权限/解析失败（2026-10-22 真实事故：UTF-8 无 BOM
        // 被 Windows PowerShell 5.1 当 ANSI 读，整脚本解析失败 → 每次都「停止脚本跑完了，但端口仍在监听」）。
        // 此时退回 bridge.js 自己写的 lock 里的 pid，确认还活着就直接结束它。
        const pid = lockPidFn();
        if (pid && pidAliveFn(pid)) {
          try {
            killFn(pid);
            // 原逻辑是 300ms × 10（最多 3 秒），这里保持手感不变。
            for (let i = 0; i < 10 && (await portOpen()); i += 1) await sleep(300);
            appendLog(`停止脚本失败，已按 lock 的 pid=${pid} 兜底结束`);
          } catch (error) {
            appendLog(`兜底结束 pid=${pid} 失败：${String(error?.message ?? error)}`);
          }
          stopped = !(await portOpen());
        }
      }
      return { ok: stopped, ...result, stopped, message: stopped ? '桥接已停止' : '停止脚本跑完了，但端口仍在监听' };
    }
    const pid = lockPidFn();
    if (pid && pidAliveFn(pid)) {
      try { killFn(pid); } catch (error) { return { ok: false, error: String(error?.message ?? error) }; }
    }
    for (let i = 0; i < stopPollTries; i += 1) {
      await sleep(stopPollMs);
      if (!(await portOpen())) return { ok: true, stopped: true, message: '桥接已停止' };
    }
    return { ok: false, error: '进程没有在预期时间内退出' };
  }

  function start(startOptions = {}) {
    if (inFlightStart) return inFlightStart.then((result) => ({ ...result, joined: true }));
    const task = withMutex('bridge', () => runStart(startOptions));
    inFlightStart = task;
    return task.finally(() => { if (inFlightStart === task) inFlightStart = null; });
  }

  function stop() {
    return withMutex('bridge', () => runStop());
  }

  function restart(restartOptions = {}) {
    return withMutex('bridge', async () => {
      const stopped = await runStop();
      if (!stopped.ok) return stopped;
      await sleep(RESTART_GAP_MS);
      const started = await runStart(restartOptions);
      return { ...started, restarted: started.ok, stop: stopped };
    });
  }

  /** 只读快照（诊断/测试用）：有没有 start 在飞、队列里还剩几件。不参与判定。 */
  function snapshot() {
    return { startInFlight: inFlightStart !== null, queued: withMutex.size() };
  }

  return { start, stop, restart, snapshot };
}
