/**
 * @file lib/bridge.js
 * @role 桥接控制客户端：启停/重启/状态/日志尾巴/控制台地址与令牌
 * @exports consoleBase, consoleToken, portOpen, lockPid, pidAlive, callBridge, status, mapStatusPayload, start, stop, restart, refreshConfig …
 * @depends paths.js, store.js
 * @note 桥接是独立进程（src/bridge.js）；这里只发 HTTP，不 import 它。
 * @ai 改这个文件前：① 先看上面的 @role 判断该不该改在这里；② 改完跑 `npm test`（插件目录）；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息。
 */
/**
 * QQ 桥接进程的控制与观测。
 *
 * 合体插件**不重写桥接**：QQ 消息、SnowLuma 连接、会话映射仍然由
 * <surfcore>/src/bridge.js 那个进程负责（它是被验证过的那一份）。
 * 这里只做四件事：探活、读状态、启停/重启、把错误翻译成人话。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createBridgeLauncher } from './services/bridge-launcher.js';
import {
  BRIDGE_SUPERVISOR_LOG, QQBOT_ROOT, QQ_CONFIG, QQ_LOCK_FILE, QQ_STATE_DIR,
  findNodeExe,
} from './paths.js';
import { readJson } from './store.js';
import { readConfigFile } from '../../../src/config-cache.js';

function consolePort() {
  const cfg = readJson(QQ_CONFIG, {}) ?? {};
  return Number(cfg.consolePort) || 3100;
}

export function consoleBase() {
  return `http://127.0.0.1:${consolePort()}`;
}

export function consoleToken() {
  // config.json 的 consoleToken 可能是 Windows DPAPI 密文（`dpapi:v1:`）。直接把它当
  // x-console-token 发出去，桥接会拿“解密后的真令牌”去比，结果每个 callBridge 都 401。
  // 口径必须与 src/bridge/console-auth.js 一致：长度 16~128、只允许 [A-Za-z0-9_-]；
  // 解不开或格式不合法时回退 state/console-token（桥接自己也是这样回退的）。
  try {
    const configured = String(readConfigFile(QQ_CONFIG).config?.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try { return fs.readFileSync(path.join(QQ_STATE_DIR, 'console-token'), 'utf8').trim(); } catch { return ''; }
}

export function portOpen(port = consolePort(), host = '127.0.0.1', timeout = 900) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export function lockPid() {
  try {
    const raw = fs.readFileSync(QQ_LOCK_FILE, 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

export async function callBridge(pathname, { method = 'GET', body, timeoutMs = 4000 } = {}) {
  const token = consoleToken();
  // 桥接控制台的写操作强制 application/json（CSRF 防护，见 src/bridge.js 的 415 分支）。
  // POST 不带参数时也必须发 `{}` —— 否则 content-type 缺失，桥接直接 415
  // 「请求必须是 application/json」，调用方只会看到一句莫名其妙的失败
  // （「立即分享一次」就这么哑过一次，2026-10-23）。
  const isWrite = String(method).toUpperCase() !== 'GET';
  const payload = body === undefined ? (isWrite ? {} : null) : body;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${consoleBase()}${pathname}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(token ? { 'x-console-token': token } : {}),
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
    return { ok: response.ok, status: response.status, data };
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 桥接三态（P79-S2 Q5A）。
 *
 * 旧字段语义一个都不动：`running` 仍是「端口可达且状态正常」，启动弹窗/开关页/主循环都靠它。
 * 新增两个只描述进程实况的字段，给需要「到底是没启动，还是进程在但连不上」的页面用：
 *   - `reachable`：控制台端口可达（能连上）；
 *   - `alive`：lock 文件里的 pid 还活着；
 * 端口闭但 `alive` 为真时给 `hint` 指端口/token，页面不会再误报「桥接没在跑」。
 *
 * 选项只给测试/夹具注入端口与 lock 读取；生产调用不传，行为与原来一致。
 * @param {{port?:number, lockPid?:Function}} [options]
 */
export async function status(options = {}) {
  const port = Number(options?.port) > 0 ? Number(options.port) : consolePort();
  const readLock = typeof options?.lockPid === 'function' ? options.lockPid : lockPid;
  const open = await portOpen(port);
  if (!open) {
    const locked = readLock();
    const alive = pidAlive(locked);
    return {
      ok: false,
      // 旧语义：端口不可达就不是“在跑”；进程是否还在另看 alive。
      running: false,
      reachable: false,
      alive,
      port,
      pid: null,
      lockPid: locked,
      hint: alive
        ? `桥接进程还在（pid ${locked}），但控制台端口 ${port} 连不上：检查端口是否被改过/被占用，以及 consoleToken 是否一致（重启桥接或重新读取 state/console-token）。`
        : '桥接没在跑：点「启动 QQ 桥接」，或双击 GENZAI 程序目录里的 start.bat。',
    };
  }
  const result = await callBridge('/api/status');
  if (!result.ok) {
    const locked = readLock();
    return {
      ok: false,
      running: true,
      reachable: true,
      alive: pidAlive(locked),
      port,
      pid: locked,
      httpStatus: result.status,
      error: result.error || result.data?.error || '控制台已监听但状态接口拒绝访问（检查 consoleToken）',
      hint: '端口在监听，但拿不到状态。通常是 consoleToken 不一致：重启桥接或重新读取 state/console-token。',
    };
  }
  const mapped = mapStatusPayload(result.data, { port, pid: readLock() });
  return { ...mapped, reachable: true, alive: pidAlive(mapped.pid) };
}

/**
 * 把 `/api/status` 的原始返回映射成设置页/启动弹窗用的视图。
 *
 * 单独抽出来只为一件事：**可回归**。这里漏一个字段不会报错，只会让调用方
 * 的判据恒为 undefined —— `dshReady` 就这么漏过一次，导致启动完成弹窗永远
 * 显示「DSH 还没连上」（tests/… 里现在盯着它）。
 *
 * @param data - `/api/status` 的 JSON。
 * @param options.port - 控制台端口（默认取 config.json）。
 * @param options.pid - 锁文件里的 pid（默认现读）。
 */
export function mapStatusPayload(data = {}, { port = consolePort(), pid } = {}) {
  const payload = data ?? {};
  const resolvedPid = pid === undefined ? lockPid() : pid;
  return {
    ok: true,
    running: true,
    // P79-S2：只有走到这里才是「端口可达 + 状态正常」这一态；进程实况另看 alive。
    reachable: true,
    alive: pidAlive(resolvedPid),
    port,
    pid: resolvedPid,
    root: payload.root ?? null,
    dshBaseUrl: payload.dshBaseUrl ?? null,
    // 必须原样透出：启动完成弹窗的判据是 `bridge.dshReady === true`
    // （见 lib/index.js 的 allReady）。以前这里漏了这个字段，于是判据恒为 undefined，
    // 弹窗永远等满 180 秒再误报「DSH 还没连上」。
    dshReady: payload.dshReady === true,
    mode: payload.mode ?? payload.currentMode ?? null,
    dsh: payload.dsh ?? null,
    snowluma: payload.snowluma ?? null,
    // 今日唤醒额度：设置页用它判断「今天还能不能叫醒它」。
    wakeGuard: payload.wakeGuard ?? null,
    // C2：队列/延迟只读快照（桥接旧版本可能没有）。
    queues: payload.queues ?? null,
    sessions: payload.sessions ?? null,
    // 对话收尾：设置页卡片读它（最近一次收在哪 / 下次怎么接 / 当前判断）。
    closure: payload.closure ?? null,
    activityTail: typeof payload.activity === 'string' ? payload.activity.split('\n').slice(-8).join('\n') : '',
    raw: {
      mode: payload.mode ?? null,
      socialV2Paused: payload.socialV2Paused ?? null,
      allowGroups: payload.allowGroups ?? null,
      allowPrivate: payload.allowPrivate ?? null,
    },
  };
}

function appendSupervisorLog(text) {
  try {
    const line = `[${new Date().toISOString()}] ${String(text).replace(/\s+$/, '')}\n`;
    fs.mkdirSync(path.dirname(BRIDGE_SUPERVISOR_LOG), { recursive: true });
    fs.appendFileSync(BRIDGE_SUPERVISOR_LOG, line);
  } catch {}
}

// ── 启动 / 停止 / 重启：函数体搬到 ./services/bridge-launcher.js（P60-R4 双 spawn 修法）──
// 这里只做装配 + re-export，**导出名与返回结构保持不变**（控制台/手机/主循环的接口契约）。
// 单飞 Promise 与进程内互斥都在启动器里；跨进程锁仍由桥接进程自己（src/bridge.js）负责。
const bridgeLauncher = createBridgeLauncher({
  portOpen,
  lockPid,
  pidAlive,
  appendLog: appendSupervisorLog,
  findNodeExe,
  root: QQBOT_ROOT,
  supervisorLog: BRIDGE_SUPERVISOR_LOG,
});

export function start(options = {}) {
  return bridgeLauncher.start(options);
}

export function stop() {
  return bridgeLauncher.stop();
}

export function restart(options = {}) {
  return bridgeLauncher.restart(options);
}

export async function refreshConfig() {
  return callBridge('/api/status');
}

export function bridgeLogTail(lines = 80) {
  const files = [
    path.join(QQ_STATE_DIR, 'bridge.log'),
    path.join(QQ_STATE_DIR, 'bridge.log.1'),
  ];
  for (const file of files) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      return text.split('\n').slice(-Math.max(1, Math.min(500, lines))).join('\n');
    } catch {}
  }
  return '';
}
