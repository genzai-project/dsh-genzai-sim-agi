/**
 * @file lib/capabilities/mirli-launcher.js
 * @role P80-S4 Mirli 按需启动器：并发去重 → 健康探测 → spawn 本机启动脚本 → 轮询就绪 → 超时/早退只清**自有**进程树。
 *       照 P76 Qwen4 启动器（text-launcher.js）的形状做，但只做 Mirli 需要的那几步，且不经过会乱杀进程的 .bat。
 * @exports KNOWN_MIRLI, DEFAULT_MIRLI_LAUNCHER_CONFIG, normalizeLauncherConfig, validateLauncherConfig,
 *          sanitizeLauncherLog, createMirliLauncher
 * @note 硬边界：
 *       - 默认 `pwsh -NoProfile -File <start-mirli.ps1>`（脚本自己会先探 /api/health，已在跑就 exit 0）；
 *       - `autoStart` 默认开、`keepAlive` 默认关；
 *       - **绝不结束不是本项目启动的 Mirli**：停止只按本文件记录的 rootPid/portPid 结束，且结束前校验端口归属；
 *       - 日志只写状态与脱敏摘要，不写命令全文、不写本机绝对路径、不写 token。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn as spawnDefault, spawnSync } from 'node:child_process';

export const MIRLI_ADAPTER_ID = 'local.mirli.tts';
export const MIRLI_PORT = 17494;
/** 本机 Mirli 启动脚本与 PowerShell 宿主（主人确认过的位置；只作为 spawn 参数，不展示到页面/日志）。 */
// release-privacy:allow local-abs-path 本机 Mirli 启动脚本（主人确认），只作为 spawn 参数使用
export const KNOWN_MIRLI = Object.freeze({
  powershell: 'pwsh',
  /** 有些机器没有 PowerShell 7：`pwsh` 起不来时退到系统自带的 Windows PowerShell。 */
  powershellFallback: 'powershell.exe',
  startScript: '<本机路径>',
  port: MIRLI_PORT,
});

export const DEFAULT_MIRLI_LAUNCHER_CONFIG = Object.freeze({
  schemaVersion: 1,
  adapterId: MIRLI_ADAPTER_ID,
  autoStart: true,
  keepAlive: false,
  timeoutMs: 120000,
  pollIntervalMs: 900,
  cooldownMs: 120000,
  startScript: '',
  updatedAt: '',
  updatedBy: 'owner',
});

const CONFIG_KEYS = Object.freeze(Object.keys(DEFAULT_MIRLI_LAUNCHER_CONFIG));
const NUM_RANGES = Object.freeze({
  timeoutMs: [5000, 600000],
  pollIntervalMs: [100, 10000],
  cooldownMs: [0, 3600000],
});
const CONTROL = /[\u0000-\u001f\u007f]/;

function clampNum(value, fallback, [min, max]) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeLauncherConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {
    schemaVersion: 1, adapterId: MIRLI_ADAPTER_ID,
    updatedAt: typeof input.updatedAt === 'string' ? input.updatedAt : '', updatedBy: 'owner',
  };
  for (const key of ['autoStart', 'keepAlive']) out[key] = input[key] === undefined ? DEFAULT_MIRLI_LAUNCHER_CONFIG[key] : input[key] === true;
  for (const key of Object.keys(NUM_RANGES)) out[key] = clampNum(input[key] === undefined ? DEFAULT_MIRLI_LAUNCHER_CONFIG[key] : input[key], DEFAULT_MIRLI_LAUNCHER_CONFIG[key], NUM_RANGES[key]);
  out.startScript = String(input.startScript ?? '').trim().slice(0, 1024);
  return out;
}

/** 校验启动器配置（不执行命令、不读盘）。返回 {ok, errors:[{path,message}], config}。 */
export function validateLauncherConfig(raw) {
  const errors = [];
  const err = (p, message) => errors.push({ path: p, message });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: [{ path: '$', message: '必须是对象' }], config: normalizeLauncherConfig({}) };
  }
  for (const k of Object.keys(raw)) if (!CONFIG_KEYS.includes(k)) err(`$.${k}`, '未知字段');
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) err('$.schemaVersion', '只支持 1');
  if (raw.adapterId !== undefined && raw.adapterId !== MIRLI_ADAPTER_ID) err('$.adapterId', `只支持 ${MIRLI_ADAPTER_ID}`);
  for (const key of ['autoStart', 'keepAlive']) if (raw[key] !== undefined && typeof raw[key] !== 'boolean') err(`$.${key}`, '必须是 boolean');
  for (const key of Object.keys(NUM_RANGES)) {
    if (raw[key] === undefined) continue;
    const n = Number(raw[key]);
    const [min, max] = NUM_RANGES[key];
    if (!Number.isFinite(n) || n < min || n > max) err(`$.${key}`, `必须是 ${min}–${max} 的数字`);
  }
  if (raw.startScript !== undefined && typeof raw.startScript !== 'string') err('$.startScript', '必须是字符串');
  if (raw.updatedBy !== undefined && raw.updatedBy !== 'owner') err('$.updatedBy', '只能由主人写入');
  const config = normalizeLauncherConfig(raw);
  if (config.startScript) {
    if (CONTROL.test(config.startScript)) err('$.startScript', '不能含控制字符/换行');
    else if (!path.isAbsolute(config.startScript)) err('$.startScript', '必须填绝对路径（留空则用内置默认）');
    else if (config.startScript.split(/[\\/]+/).includes('..')) err('$.startScript', '路径不能含 ..');
    else if (/^(?:\\\\|\/\/|[\\/][\\.?][\\/])/.test(config.startScript)) err('$.startScript', '不接受 UNC/设备路径');
    else if (!/\.ps1$/i.test(config.startScript)) err('$.startScript', '只接受 .ps1 启动脚本');
  }
  return { ok: errors.length === 0, errors, config };
}

/** 日志脱敏：密钥样串、Bearer、Windows/macOS 绝对路径、控制字符；单行截断。 */
export function sanitizeLauncherLog(text, maxLen = 180) {
  let s = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\r?\n+/g, ' ');
  s = s.replace(/Bearer\s+[A-Za-z0-9._:-]+/gi, 'Bearer ***').replace(/\bsk-[A-Za-z0-9._:-]{6,}/g, 'sk-***');
  s = s.replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, '<本机路径>');
  s = s.replace(/\\\\[^\s"'<>|]+/g, '<共享路径>');
  s = s.replace(/(^|\s)\/(?:home|root|tmp|opt|var|mnt|usr|etc|Users)\/[^\s"'<>|]+/g, '$1<本机路径>');
  return s.trim().slice(0, maxLen);
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/** 默认端口归属探测：用 netstat 读 17494 的 LISTENING pid。 */
function defaultInspectPort(port = MIRLI_PORT) {
  try {
    const out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const re = new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$`, 'i');
    for (const line of String(out.stdout || '').split(/\r?\n/)) {
      const m = re.exec(line);
      if (m) return { pid: Number(m[1]) || null };
    }
  } catch { /* 读不到就当没有归属信息（调用方按“无法确认”处理） */ }
  return null;
}

function defaultIsDescendant(rootPid, pid) {
  const root = Number(rootPid); const target = Number(pid);
  if (!Number.isInteger(root) || root <= 0 || !Number.isInteger(target) || target <= 0) return false;
  if (root === target) return true;
  try {
    const script = `$p=${target}; for($i=0;$i -lt 12 -and $p -gt 0;$i++){ if($p -eq ${root}){ exit 0 }; $x=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p) -ErrorAction SilentlyContinue; if(-not $x){ break }; $p=[int]$x.ParentProcessId }; exit 1`;
    const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout: 6000, windowsHide: true });
    return out.status === 0;
  } catch { return false; }
}

function defaultKillTree(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return { ok: false, code: 'MIRLI_KILL_BAD_PID', error: '没有可结束的自有进程号' };
  try {
    const out = spawnSync('taskkill.exe', ['/PID', String(n), '/T', '/F'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (out.status === 0) return { ok: true, code: '' };
    const text = `${String(out.stdout || '')} ${String(out.stderr || '')}`;
    if (/not found|没有找到|找不到/i.test(text)) return { ok: true, code: 'MIRLI_KILL_ALREADY_GONE' };
    return { ok: false, code: 'MIRLI_KILL_FAILED', error: '结束自有进程失败（已脱敏）' };
  } catch { return { ok: false, code: 'MIRLI_KILL_FAILED', error: '结束自有进程失败（已脱敏）' }; }
}

/**
 * @param {object} options
 * @param {string} options.dataHome 数据根（记录/日志写 <dataHome>/capabilities/）
 * @param {()=>Promise<{reachable:boolean}>} options.probeImpl 只读探测 /api/health
 * @param {()=>object} [options.readConfig] 主人保存的启动器配置（缺省用默认值）
 * 其余可注入（测试全离线）：spawnImpl/inspectPortImpl/isDescendantImpl/killTreeImpl/fileProbe/sleep/now/scheduleImpl/pluginLog/env
 */
export function createMirliLauncher(options = {}) {
  const {
    dataHome = '', probeImpl, readConfig = null, now = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }),
    spawnImpl = spawnDefault, env = process.env, pluginLog = () => {},
  } = options;
  if (typeof probeImpl !== 'function') throw new Error('createMirliLauncher: 缺少 probeImpl');
  const capDir = dataHome ? path.join(path.resolve(String(dataHome)), 'capabilities') : '';
  const logFile = options.logFile || (capDir ? path.join(capDir, 'mirli-launcher.log') : '');
  const stateFile = options.stateFile || (capDir ? path.join(capDir, 'mirli-launcher-state.json') : '');
  const inspectPortImpl = options.inspectPortImpl || defaultInspectPort;
  const isDescendantImpl = options.isDescendantImpl || defaultIsDescendant;
  const killTreeImpl = options.killTreeImpl || defaultKillTree;
  const fileProbe = options.fileProbe || isFile;
  const appendLogImpl = options.appendLogImpl || ((line) => {
    if (!logFile) return;
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, `${line}\n`, 'utf8'); } catch { /* 日志失败不影响启停 */ }
  });
  const readLogTailImpl = options.readLogTailImpl || (() => {
    if (!logFile) return [];
    try {
      const text = fs.readFileSync(logFile, 'utf8');
      return text.split(/\r?\n/).filter(Boolean).slice(-4);
    } catch { return []; }
  });
  const readOwnerStateImpl = options.readOwnerStateImpl || (() => (stateFile ? readJsonSafe(stateFile) : null));
  const writeOwnerStateImpl = options.writeOwnerStateImpl || ((state) => {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, stateFile);
    } catch { /* 记录失败时下次按“无自有进程”处理 */ }
  });
  const clearOwnerStateImpl = options.clearOwnerStateImpl || (() => { if (stateFile) { try { fs.rmSync(stateFile, { force: true }); } catch { /* 忽略 */ } } });
  const scheduleImpl = options.scheduleImpl || ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  // 没注入 readConfig 时读主人自己的配置：<DATA_HOME>/capabilities/mirli-launcher.json（与 Qwen4 的 text-launcher.json 同位置；
  // 不存在就用默认值，坏 JSON 也回默认——fail-closed，绝不因为配置坏了就乱起进程）。
  const readConfigImpl = typeof readConfig === 'function'
    ? readConfig
    : (() => (capDir ? readJsonSafe(path.join(capDir, 'mirli-launcher.json')) : null));

  const buildConfig = () => {
    let raw = {};
    try { raw = readConfigImpl() || {}; } catch { raw = {}; }
    const cleaned = {};
    for (const key of CONFIG_KEYS) if (raw && raw[key] !== undefined) cleaned[key] = raw[key];
    return validateLauncherConfig(cleaned);
  };

  let inflight = null;
  let stopping = null;
  let last = { at: 0, ok: null, code: '', error: '', hint: '', started: 0 };

  function log(line) {
    try { appendLogImpl(`[${new Date(now()).toISOString()}] ${sanitizeLauncherLog(line, 240)}`); } catch { /* 忽略 */ }
    try { pluginLog(`[mirli-launcher] ${sanitizeLauncherLog(line, 180)}`); } catch { /* 忽略 */ }
  }

  function fail(code, error, hint, { started = false } = {}) {
    last = { at: now(), ok: false, code, error, hint, started: started ? 1 : 0 };
    log(`失败 ${code}: ${error}`);
    return { ok: false, code, error, hint };
  }

  async function safeProbe() { try { const r = await probeImpl(); return { ok: Boolean(r && r.reachable === true || r && r.ok === true) }; } catch { return { ok: false }; } }
  async function safePort() { try { return (await inspectPortImpl()) || null; } catch { return null; } }
  async function safeDesc(rootPid, pid) { try { return Boolean(await isDescendantImpl(rootPid, pid)); } catch { return false; } }
  async function safeKill(pid) { try { return (await killTreeImpl(pid)) || { ok: true }; } catch { return { ok: false, code: 'MIRLI_KILL_FAILED' }; } }

  /** 端口上的 pid 是否算“我们的”：等于记录的 root/port pid，或是记录的 root 的后代。 */
  async function portIsOurs(portPid, state) {
    const pid = Number(portPid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (!state || !state.rootPid) return false;
    return pid === Number(state.rootPid) || pid === Number(state.portPid) || safeDesc(state.rootPid, pid);
  }

  function status() {
    const checked = buildConfig();
    const config = checked.config;
    const own = readOwnerStateImpl();
    let tail = [];
    try { tail = (readLogTailImpl() || []).map((line) => sanitizeLauncherLog(line)).filter(Boolean).slice(-3); } catch { tail = []; }
    const phase = inflight ? 'starting' : (last.ok === true ? 'ready' : (last.ok === false ? 'failed' : 'idle'));
    return {
      adapterId: MIRLI_ADAPTER_ID,
      configured: checked.ok === true,
      valid: checked.ok,
      issues: checked.errors.slice(0, 5),
      autoStart: config.autoStart === true,
      keepAlive: config.keepAlive === true,
      thresholds: { timeoutMs: config.timeoutMs, pollIntervalMs: config.pollIntervalMs, cooldownMs: config.cooldownMs },
      startScriptCustomized: Boolean(config.startScript),
      phase,
      owned: Boolean(own && own.rootPid),
      cooldown: last.ok === false && Boolean(last.at) && (now() - last.at) < config.cooldownMs,
      last: { at: last.at ? new Date(last.at).toISOString() : '', ok: last.ok, code: last.code, error: last.error, hint: last.hint, started: last.started === 1 },
      lastLog: tail,
    };
  }

  function resolvedPaths(config) {
    return {
      powershell: String(env?.GENZAI_MIRLI_PWSH || KNOWN_MIRLI.powershell),
      startScript: config.startScript || String(env?.GENZAI_MIRLI_START_SCRIPT || KNOWN_MIRLI.startScript),
    };
  }

  async function doRun(trigger, force) {
    const ready0 = await safeProbe();
    if (ready0.ok) {
      // 已经在跑：若是本项目记录的自有实例就续上记录，否则什么都不做（别人的 Mirli 也不接管）。
      const own0 = readOwnerStateImpl();
      const port0 = await safePort();
      if (own0 && own0.rootPid && port0 && port0.pid && await portIsOurs(port0.pid, own0)) {
        last = { at: now(), ok: true, code: '', error: '', hint: '', started: 0 };
        return { ok: true, alreadyReady: true, started: false, owned: true };
      }
      last = { at: now(), ok: true, code: '', error: '', hint: '', started: 0 };
      log('Mirli 已在运行（非本次启动，沿用）');
      return { ok: true, alreadyReady: true, started: false, owned: false };
    }
    const checked = buildConfig();
    if (!checked.ok) return fail('MIRLI_LAUNCHER_CONFIG_INVALID', String(checked.errors[0]?.message || '启动器配置不合法'), '检查发声页的 Mirli 启动器配置；修好前不会执行任何命令');
    const config = checked.config;
    if (trigger === 'auto' && !config.autoStart) {
      return { ok: false, code: 'MIRLI_AUTOSTART_OFF', error: 'Mirli 按需自动启动已关闭', hint: '请主人在发声页点“启动 Mirli”，或手动启动 Mirli 后再试；本次没有启动任何进程' };
    }
    if (trigger === 'auto' && !force && last.ok === false && last.at && (now() - last.at) < config.cooldownMs) {
      return { ok: false, code: last.code || 'MIRLI_LAUNCH_FAILED', error: last.error || '刚刚启动失败', hint: '冷却期内不会反复拉起；稍后由主人手动重启或等冷却结束', cooldown: true };
    }

    const own = readOwnerStateImpl();
    const portBefore = await safePort();
    let rootPid = 0;
    let spawned = false;
    let spawnError = false;
    let exited = false;
    let exitCode = null;
    let adopted = false;
    let child = null;
    let powershellUsed = '';

    if (portBefore && portBefore.pid) {
      if (!(await portIsOurs(portBefore.pid, own))) {
        return fail('MIRLI_PORT_BUSY', '17494 端口已被其他程序占用（不是本项目启动的 Mirli）', '不会抢占或结束其他进程；请主人确认占用程序，或先关掉它再试');
      }
      // 端口是我们的（上一轮 spawn 的记录还在），直接接续等待。
      rootPid = Number(own.rootPid);
      adopted = true;
    } else {
      if (own && own.rootPid) clearOwnerStateImpl(); // 端口空闲但记录残留：旧进程已不在
      const paths = resolvedPaths(config);
      if (!fileProbe(paths.startScript)) {
        return fail('MIRLI_NOT_CONFIGURED', '本机没找到 Mirli 的启动脚本', '请主人确认 Mirli 已安装（<本机路径>）；本适配器不自动下载/安装');
      }
      const argsBase = ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', paths.startScript];
      powershellUsed = paths.powershell;
      try {
        log(`开始按需启动 Mirli（${trigger === 'auto' ? '自动' : '手动'}，端口 ${MIRLI_PORT}）`);
        child = spawnImpl(paths.powershell, argsBase, { windowsHide: true, shell: false, detached: false, stdio: ['ignore', 'ignore', 'ignore'], env });
        if (!child || !Number.isInteger(Number(child.pid)) || Number(child.pid) <= 0) throw new Error('no pid');
        spawned = true;
        rootPid = Number(child.pid);
        try { child.once?.('error', (error) => { spawnError = true; void error; }); } catch { /* 有些 fake child 没有 once */ }
        try { child.once?.('exit', (code) => { exited = true; exitCode = code; }); } catch { /* 同上 */ }
        writeOwnerStateImpl({ owner: 'genzai-sim-agi/mirli', rootPid, portPid: 0, port: MIRLI_PORT, startedAt: now(), trigger, powershell: powershellUsed });
      } catch {
        return fail('MIRLI_LAUNCHER_SPAWN_FAILED', '启动 Mirli 进程失败', '检查启动脚本/权限，或由主人手动启动；本页不会反复拉起', { started: false });
      }
    }

    const startedAt = now();
    const deadline = startedAt + config.timeoutMs;
    const cleanupOwn = async () => {
      if (rootPid) await safeKill(rootPid);
      const ownNow = readOwnerStateImpl();
      if (ownNow && ownNow.portPid) await safeKill(Number(ownNow.portPid));
      clearOwnerStateImpl();
    };
    let fallbackTried = false;
    while (now() < deadline) {
      if (spawnError) {
        // pwsh 不存在（ENOENT）时退一次系统自带 Windows PowerShell。
        const fallback = KNOWN_MIRLI.powershellFallback;
        if (!fallbackTried && fallback && powershellUsed.toLowerCase() !== fallback.toLowerCase()) {
          fallbackTried = true;
          log('pwsh 起不来，改用 Windows PowerShell 重试一次');
          clearOwnerStateImpl();
          const paths = resolvedPaths(config);
          try {
            child = spawnImpl(fallback, ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', paths.startScript], { windowsHide: true, shell: false, detached: false, stdio: ['ignore', 'ignore', 'ignore'], env });
            if (!child || !Number.isInteger(Number(child.pid)) || Number(child.pid) <= 0) throw new Error('no pid');
            spawned = true;
            spawnError = false;
            exited = false;
            powershellUsed = fallback;
            rootPid = Number(child.pid);
            try { child.once?.('error', () => { spawnError = true; }); } catch { /* 忽略 */ }
            try { child.once?.('exit', (code) => { exited = true; exitCode = code; }); } catch { /* 忽略 */ }
            writeOwnerStateImpl({ owner: 'genzai-sim-agi/mirli', rootPid, portPid: 0, port: MIRLI_PORT, startedAt: now(), trigger, powershell: powershellUsed });
            continue;
          } catch {
            return fail('MIRLI_LAUNCHER_SPAWN_FAILED', '启动 Mirli 进程失败', '检查启动脚本/权限，或由主人手动启动', { started: false });
          }
        }
        await cleanupOwn();
        return fail('MIRLI_LAUNCHER_SPAWN_FAILED', '启动 Mirli 进程时报告错误', '检查启动脚本/权限，或由主人手动启动；本页不会反复拉起', { started: spawned });
      }
      if (spawned && exited) {
        // start-mirli.ps1 用 Start-Process 拉起 node 后自己就退出：脚本退出但服务在跑是正常路径。
        const lastChance = await safeProbe();
        if (lastChance.ok) {
          const portPid = await safePort();
          if (portPid && portPid.pid && await portIsOurs(portPid.pid, { rootPid })) {
            writeOwnerStateImpl({ owner: 'genzai-sim-agi/mirli', rootPid, portPid: Number(portPid.pid), port: MIRLI_PORT, startedAt, trigger, powershell: powershellUsed });
            last = { at: now(), ok: true, code: '', error: '', hint: '', started: 1 };
            log('Mirli 已就绪（启动脚本退出后端口仍由自有进程服务）');
            return { ok: true, alreadyReady: false, started: true, owned: true, portPid: Number(portPid.pid) };
          }
        }
        await cleanupOwn();
        return fail('MIRLI_LAUNCHER_EXITED', `Mirli 启动脚本在就绪前退出（退出码 ${exitCode === null ? '未知' : exitCode}）`, '查看 Mirli 日志（<本机路径>）与启动脚本环境；本页不会反复拉起', { started: true });
      }
      await sleep(Math.max(1, Math.min(config.pollIntervalMs, Math.max(1, deadline - now()))));
      const hit = await safeProbe();
      if (!hit.ok) continue;
      const portPid = await safePort();
      const pid = portPid && portPid.pid ? Number(portPid.pid) : 0;
      if (pid && await portIsOurs(pid, { rootPid })) {
        writeOwnerStateImpl({ owner: 'genzai-sim-agi/mirli', rootPid, portPid: pid, port: MIRLI_PORT, startedAt, trigger, powershell: powershellUsed });
        last = { at: now(), ok: true, code: '', error: '', hint: '', started: spawned ? 1 : 0 };
        log(`Mirli 已就绪（${spawned ? '本次启动' : '接续自有启动'}，端口归属已确认）`);
        return { ok: true, alreadyReady: false, started: spawned, owned: true, portPid: pid };
      }
      if (spawned) {
        // 端口有响应但认不出是不是自己拉起的：只清自己刚 spawn 的那棵树，绝不碰端口上的陌生进程。
        await cleanupOwn();
        return fail('MIRLI_OWNERSHIP_UNVERIFIED', 'Mirli 端口有响应，但无法确认是本项目启动的进程', '为安全起见已结束本次自有启动的进程；请主人确认 17494 端口占用', { started: true });
      }
      return fail('MIRLI_OWNERSHIP_UNVERIFIED', '17494 端口有响应，但无法确认是本项目启动的 Mirli', '不会接管或结束不是本项目启动的进程；请主人确认端口占用');
    }
    void adopted;
    await cleanupOwn();
    return fail('MIRLI_LAUNCH_TIMEOUT', `Mirli 启动超时（${Math.round(config.timeoutMs / 1000)} 秒内仍未就绪）`, '已结束本次自有启动的进程并清掉记录；查看 Mirli 日志或手动启动；冷却期内不会反复拉起', { started: spawned });
  }

  /** 启动/接续到就绪；并发调用共用同一次尝试（去重）。trigger='auto' 受 autoStart/冷却期约束。 */
  function ensureReady({ trigger = 'auto', force = false } = {}) {
    if (inflight) return inflight;
    const mode = trigger === 'manual' ? 'manual' : 'auto';
    inflight = doRun(mode, force === true)
      .catch((error) => fail('MIRLI_LAUNCH_FAILED', sanitizeLauncherLog(error?.message || '启动 Mirli 失败', 160), '查看日志摘要或由主人手动启动'))
      .finally(() => { inflight = null; });
    return inflight;
  }

  /** 停止只结束本项目记录且端口归属吻合的自有进程树；不是自有的一律拒绝、不乱杀。 */
  function stop() {
    if (stopping) return stopping;
    stopping = (async () => {
      if (inflight) { try { await inflight; } catch { /* 忽略 */ } }
      try {
        const own = readOwnerStateImpl();
        const port = await safePort();
        if (!own || !own.rootPid) {
          if (port && port.pid) return { ok: false, code: 'MIRLI_STOP_NOT_OWNED', error: '17494 端口正被其他程序占用，不是本项目启动的 Mirli', hint: '不会结束其他进程；请主人自行确认占用程序' };
          return { ok: true, stopped: false, alreadyStopped: true, note: '当前没有本项目启动的 Mirli 实例' };
        }
        const rootPid = Number(own.rootPid);
        const portPid = Number(own.portPid) || 0;
        if (port && port.pid) {
          const mine = await portIsOurs(port.pid, own);
          if (!mine) return { ok: false, code: 'MIRLI_STOP_NOT_OWNED', error: '17494 端口当前由其他程序占用，不是本项目启动的 Mirli', hint: '不会结束其他进程；旧启动记录保留，请主人确认后再处理' };
        }
        // 先结束端口上的自有进程（start-mirli.ps1 用 Start-Process 拉起 node 后自身退出，只杀 root 杀不到 node）。
        if (portPid > 0) await safeKill(portPid);
        if (rootPid > 0 && rootPid !== portPid) await safeKill(rootPid);
        const after = await safePort();
        let freed = !(after && after.pid);
        for (let i = 0; !freed && i < 10; i += 1) {
          await sleep(150);
          const p = await safePort();
          freed = !(p && p.pid);
        }
        clearOwnerStateImpl();
        last = { at: now(), ok: null, code: '', error: '', hint: '', started: 0 };
        log(`已停止自有 Mirli 进程（端口${freed ? '已释放' : '仍被占用'}）`);
        if (!freed) return { ok: false, code: 'MIRLI_STOP_PORT_STILL_BUSY', error: '已结束自有 Mirli 进程，但 17494 端口仍被占用（可能是其他程序）', hint: '不会继续结束其他进程；请主人检查端口占用' };
        return { ok: true, stopped: true, alreadyStopped: false };
      } catch {
        return { ok: false, code: 'MIRLI_STOP_FAILED', error: '停止 Mirli 失败（已脱敏）', hint: '请主人查看端口占用与日志摘要' };
      } finally {
        stopping = null;
      }
    })();
    return stopping;
  }

  /** 可选“随 DSH 启动常驻”：默认关；开启后宿主空闲时延后尝试一次按需启动（不阻塞加载、失败按冷却期退避）。 */
  function scheduleKeepAlive({ delayMs = 15000 } = {}) {
    const checked = buildConfig();
    if (!checked.ok || checked.config.keepAlive !== true) return { scheduled: false, reason: checked.ok ? 'off' : 'invalid' };
    try {
      scheduleImpl(() => { void ensureReady({ trigger: 'auto' }); }, Math.max(0, Number(delayMs) || 0));
      return { scheduled: true };
    } catch { return { scheduled: false, reason: 'schedule_failed' }; }
  }

  function diagnose() {
    const st = status();
    return { phase: st.phase, owned: st.owned, cooldown: st.cooldown, thresholds: st.thresholds, last: st.last, lastLog: st.lastLog, logFile: logFile ? '<DATA_HOME>/capabilities/mirli-launcher.log' : '' };
  }

  return { ensureReady, stop, status, scheduleKeepAlive, diagnose, get last() { return { ...last }; } };
}