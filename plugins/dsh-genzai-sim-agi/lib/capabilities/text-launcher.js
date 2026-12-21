/**
 * @file lib/capabilities/text-launcher.js
 * @role P76-FIX-S1 项目自己的 Qwen4 受控启动器：默认按需自动启动（去重→资源检查→spawn 后端脚本→轮询就绪→超时/早退清理自有进程→冷却），
 *       主人路由可手动启动/停止/重启；只记录并管理本次/自有进程树，绝不按镜像名结束其他进程，不经过会乱杀并停在 pause 的 .bat。
 * @exports DEFAULT_LAUNCHER_CONFIG, KNOWN_BACKEND, normalizeLauncherConfig, validateLauncherConfig, createQwen4Launcher, sanitizeLauncherLog
 * @note 直接 spawn `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <start-backend.ps1> <同 bat 参数>`（参数逐项写死，shell:false，隐藏窗口），
 *       不执行 .bat、不执行按镜像名的结束命令；停止只结束本项目记录的、经端口归属校验的自有进程树。
 *       日志写 <DATA_HOME>/capabilities/qwen4-launcher.log，只记状态与脱敏摘要，不含绝对路径/命令/密钥。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as spawnDefault, spawnSync } from 'node:child_process';
import { looksLikeSecret } from '../../../../src/capabilities/result.js';
import { QWEN4_ADAPTER_ID } from './text-dsh.js';

// release-privacy:allow local-abs-path 本机 Qwen4 后端的默认可执行脚本/模型位置（主人确认），仅作为 spawn 参数，不展示到页面/日志
export const KNOWN_BACKEND = Object.freeze({
  powershell: 'powershell.exe',
  backendScript: '<本机路径>',
  modelPath: '<本机路径>',
  mmprojPath: '<本机路径>',
  port: 18200,
  fixedArgs: Object.freeze([
    '-Backend', 'polystrata',
    '-Port', '18200', '-Context', '65536', '-Budget', '32768', '-Reserve', '4096', '-SinkTokens', '10240',
    '-HostMiB', '8192', '-Prefill', '512', '-KvType', 'q8_0', '-ThinkingMode', 'on', '-ReasoningEffort', 'medium',
    '-SpeculativeMode', 'mtp', '-DraftTokens', '2', '-DraftPolicy', 'fixed', '-VramReserveMiB', '256',
    '-RetainedSessions', '2', '-Vision', '-VisionResidency', 'overlay',
  ]),
});

export const DEFAULT_LAUNCHER_CONFIG = Object.freeze({
  schemaVersion: 2, adapterId: QWEN4_ADAPTER_ID,
  autoStart: true, keepAlive: false,
  timeoutMs: 90000, pollIntervalMs: 700, cooldownMs: 120000,
  minFreeVramMiB: 512, minFreeRamMiB: 2048,
  backendScript: '', modelPath: '', mmprojPath: '',
  updatedAt: '', updatedBy: 'owner',
});

const CONFIG_KEYS = Object.freeze(Object.keys(DEFAULT_LAUNCHER_CONFIG));
const NUM_RANGES = Object.freeze({
  timeoutMs: [3000, 300000], pollIntervalMs: [50, 10000], cooldownMs: [0, 3600000],
  minFreeVramMiB: [0, 131072], minFreeRamMiB: [0, 1048576],
});
const CONTROL = /[\u0000-\u001f\u007f]/;

function clampNum(value, fallback, [min, max]) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeLauncherConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { schemaVersion: 2, adapterId: QWEN4_ADAPTER_ID, updatedAt: typeof input.updatedAt === 'string' ? input.updatedAt : '', updatedBy: 'owner' };
  for (const key of ['autoStart', 'keepAlive']) out[key] = input[key] === undefined ? DEFAULT_LAUNCHER_CONFIG[key] : input[key] === true;
  for (const key of Object.keys(NUM_RANGES)) out[key] = clampNum(input[key] === undefined ? DEFAULT_LAUNCHER_CONFIG[key] : input[key], DEFAULT_LAUNCHER_CONFIG[key], NUM_RANGES[key]);
  for (const key of ['backendScript', 'modelPath', 'mmprojPath']) out[key] = String(input[key] ?? '').trim().slice(0, 1024);
  return out;
}

function checkPath(p, value, exts, label, err) {
  if (!value) return;
  if (CONTROL.test(value)) { err(p, '不能含控制字符/换行'); return; }
  if (looksLikeSecret(value)) { err(p, `${label}不能包含密钥样字符串`); return; }
  if (!path.isAbsolute(value)) { err(p, '必须填绝对路径（留空则用内置默认）'); return; }
  if (value.split(/[\\/]+/).includes('..')) { err(p, '路径不能含 ..'); return; }
  if (/^(?:\\\\|\/\/|[\\/]{1}[\\.?][\\/])/.test(value)) { err(p, '不接受 UNC/设备路径'); return; }
  if (!exts.some((re) => re.test(value))) { err(p, `${label}文件类型不符合要求`); }
}

/** 校验启动器配置（不执行任何命令、不读盘）。返回 {ok, errors:[{path,message}], config}。 */
export function validateLauncherConfig(raw) {
  const errors = [];
  const err = (p, message) => errors.push({ path: p, message });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: [{ path: '$', message: '必须是对象' }], config: normalizeLauncherConfig({}) };
  }
  for (const k of Object.keys(raw)) if (!CONFIG_KEYS.includes(k)) err(`$.${k}`, '未知字段');
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1 && raw.schemaVersion !== 2) err('$.schemaVersion', '只支持 1/2（旧版配置自动升级为 2）');
  if (raw.adapterId !== undefined && raw.adapterId !== QWEN4_ADAPTER_ID) err('$.adapterId', `只支持 ${QWEN4_ADAPTER_ID}`);
  for (const key of ['autoStart', 'keepAlive']) if (raw[key] !== undefined && typeof raw[key] !== 'boolean') err(`$.${key}`, '必须是 boolean');
  for (const key of Object.keys(NUM_RANGES)) {
    if (raw[key] === undefined) continue;
    const n = Number(raw[key]);
    const [min, max] = NUM_RANGES[key];
    if (!Number.isFinite(n) || n < min || n > max) err(`$.${key}`, `必须是 ${min}–${max} 的数字`);
  }
  for (const key of ['backendScript', 'modelPath', 'mmprojPath']) if (raw[key] !== undefined && typeof raw[key] !== 'string') err(`$.${key}`, '必须是字符串');
  if (raw.updatedBy !== undefined && raw.updatedBy !== 'owner') err('$.updatedBy', '只能由主人写入');
  const config = normalizeLauncherConfig(raw);
  checkPath('$.backendScript', config.backendScript, [/\.ps1$/i], '后端启动脚本', err);
  if (config.backendScript && /\.(?:bat|cmd)$/i.test(config.backendScript)) err('$.backendScript', '不接受 .bat/.cmd（旧批处理会结束其他模型进程并停在 pause）；只允许直接启动后端的 .ps1');
  checkPath('$.modelPath', config.modelPath, [/\.gguf$/i], '模型权重', err);
  checkPath('$.mmprojPath', config.mmprojPath, [/\.gguf$/i], '视觉投影', err);
  return { ok: errors.length === 0, errors, config };
}

/** 日志脱敏：去掉密钥样字符串、Bearer、Windows 绝对路径；单行截断。 */
export function sanitizeLauncherLog(text, maxLen = 180) {
  let s = String(text ?? '').replace(/\r?\n+/g, ' ');
  s = s.replace(/Bearer\s+[A-Za-z0-9._:-]+/gi, 'Bearer ***').replace(/sk-[A-Za-z0-9._:-]{6,}/g, 'sk-***');
  s = s.replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, '<本机路径>');
  s = s.replace(/\\\\[^\s"'<>|]+/g, '<共享路径>');
  s = s.replace(/(^|\s)\/(?:home|root|tmp|opt|var|mnt|usr|etc|Users)\/[^\s"'<>|]+/g, '$1<本机路径>');
  return s.slice(0, maxLen);
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function defaultInspectPort() {
  try {
    const out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const text = String(out.stdout || '');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*TCP\s+\S+:18200\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
      if (m) return { pid: Number(m[1]) || null };
    }
  } catch {}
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
  if (!Number.isInteger(n) || n <= 0) return { ok: false, code: 'QWEN4_KILL_BAD_PID', error: '没有可结束的自有进程号' };
  try {
    // 只按本次记录的进程号结束它自己及其进程树（不是按镜像名批量结束）。
    const out = spawnSync('taskkill.exe', ['/PID', String(n), '/T', '/F'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (out.status === 0) return { ok: true, code: '' };
    const text = `${String(out.stdout || '')} ${String(out.stderr || '')}`;
    if (/not found|没有找到|找不到/i.test(text)) return { ok: true, code: 'QWEN4_KILL_ALREADY_GONE' };
    return { ok: false, code: 'QWEN4_KILL_FAILED', error: '结束自有进程失败（已脱敏）' };
  } catch { return { ok: false, code: 'QWEN4_KILL_FAILED', error: '结束自有进程失败（已脱敏）' }; }
}

function defaultGpuUuid() {
  try {
    const out = spawnSync('nvidia-smi', ['--query-gpu=uuid', '--format=csv,noheader'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const line = String(out.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
    if (out.status === 0 && /^GPU-[0-9A-Za-z-]+$/.test(line)) return { ok: true, uuid: line };
  } catch {}
  return { ok: false, code: 'QWEN4_GPU_NOT_FOUND', error: '没找到可用的 NVIDIA GPU（nvidia-smi 没有返回 UUID）', hint: '无法确定要使用的 GPU；本次没有启动 Qwen4' };
}

function defaultSmiVram() {
  try {
    const out = spawnSync('nvidia-smi', ['--query-gpu=memory.free,memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const line = String(out.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
    const m = /^(\d+)\s*,\s*(\d+)$/.exec(line);
    if (out.status === 0 && m) return { ok: true, freeMiB: Number(m[1]), totalMiB: Number(m[2]) };
  } catch {}
  return { ok: false };
}

/**
 * @param {object} options
 * @param {string} options.dataHome 数据根（状态文件与日志写到 <dataHome>/capabilities/）
 * @param {()=>object} options.readConfig 读取主人保存的启动器配置
 * @param {()=>Promise<{ok:boolean}>} options.probeImpl 只读探测 18200 是否就绪
 * 其余均可注入（测试全离线）：inspectPortImpl/isDescendantImpl/spawnImpl/killTreeImpl/checkResourcesImpl/gpuUuidImpl/now/sleep/readGpuLease/readLogTailImpl/appendLogImpl/readOwnerStateImpl/writeOwnerStateImpl/clearOwnerStateImpl/scheduleImpl
 */
export function createQwen4Launcher(options = {}) {
  const {
    dataHome = '', readConfig, probeImpl, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pluginLog = () => {}, spawnImpl = spawnDefault, env = process.env,
  } = options;
  if (typeof readConfig !== 'function' || typeof probeImpl !== 'function') throw new Error('createQwen4Launcher: 缺少 readConfig/probeImpl');
  const capDir = dataHome ? path.join(path.resolve(String(dataHome)), 'capabilities') : '';
  const logFile = options.logFile || (capDir ? path.join(capDir, 'qwen4-launcher.log') : '');
  const stateFile = options.stateFile || (capDir ? path.join(capDir, 'qwen4-launcher-state.json') : '');
  const inspectPortImpl = options.inspectPortImpl || defaultInspectPort;
  const isDescendantImpl = options.isDescendantImpl || defaultIsDescendant;
  const killTreeImpl = options.killTreeImpl || defaultKillTree;
  const gpuUuidImpl = options.gpuUuidImpl || defaultGpuUuid;
  const appendLogImpl = options.appendLogImpl || ((line) => {
    if (!logFile) return;
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, `${line}\n`, 'utf8'); } catch {}
  });
  const readLogTailImpl = options.readLogTailImpl || (() => {
    if (!logFile) return [];
    try {
      const stat = fs.statSync(logFile);
      const fd = fs.openSync(logFile, 'r');
      try {
        const start = Math.max(0, stat.size - 4096);
        const buf = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        return buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-4);
      } finally { fs.closeSync(fd); }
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
    } catch {}
  });
  const clearOwnerStateImpl = options.clearOwnerStateImpl || (() => { if (stateFile) { try { fs.rmSync(stateFile, { force: true }); } catch {} } });
  const scheduleImpl = options.scheduleImpl || ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const defaultReadGpuLease = () => {
    const leaseFile = dataHome ? path.join(path.resolve(String(dataHome)), 'state', 'gpu-lease.json') : '';
    const doc = leaseFile ? readJsonSafe(leaseFile) : null;
    const lease = doc && doc.lease && typeof doc.lease === 'object' ? doc.lease : null;
    return { available: Boolean(lease), holder: lease ? { kind: String(lease.kind || '本地任务'), pid: Number(lease.pid) || 0 } : null };
  };
  const readGpuLeaseImpl = options.readGpuLease || defaultReadGpuLease;
  const buildConfig = () => {
    let raw = {};
    try { raw = readConfig() || {}; } catch {}
    // 容忍旧版 schemaVersion 1 配置 / 多余字段：只取当前认识的字段再校验（旧 executable/args 不会被读取或执行）。
    const cleaned = {};
    for (const key of CONFIG_KEYS) if (raw && raw[key] !== undefined) cleaned[key] = raw[key];
    return validateLauncherConfig(cleaned);
  };
  const resolvedPaths = (config) => ({
    powershell: KNOWN_BACKEND.powershell,
    backendScript: config.backendScript || KNOWN_BACKEND.backendScript,
    modelPath: config.modelPath || KNOWN_BACKEND.modelPath,
    mmprojPath: config.mmprojPath || KNOWN_BACKEND.mmprojPath,
  });

  let inflight = null;
  let stopping = null;
  let last = { at: 0, ok: null, code: '', error: '', hint: '', started: 0 };
  let snapshot = null; // 最近一次资源快照（只给页面看数字）

  function log(line) { try { appendLogImpl(`[${new Date(now()).toISOString()}] ${sanitizeLauncherLog(line, 240)}`); } catch {} }

  function fail(code, error, hint, { started = 0 } = {}) {
    last = { at: now(), ok: false, code, error, hint, started: started ? 1 : 0 };
    log(`失败 ${code}: ${error}`);
    return { ok: false, code, error, hint };
  }

  async function safeProbe() { try { return (await probeImpl()) || { ok: false }; } catch { return { ok: false }; } }
  async function safePort() { try { return (await inspectPortImpl()) || null; } catch { return null; } }
  async function safeDesc(rootPid, pid) { try { return Boolean(await isDescendantImpl(rootPid, pid)); } catch { return false; } }
  async function safeKill(pid) { try { return (await killTreeImpl(pid)) || { ok: true }; } catch { return { ok: false, code: 'QWEN4_KILL_FAILED' }; } }

  async function defaultCheckResources({ config }) {
    const smi = defaultSmiVram();
    if (!smi.ok) return { ok: false, code: 'QWEN4_RESOURCE_UNKNOWN', error: '读不到 GPU 显存余量，无法确认资源充足', hint: '请主人确认显卡驱动 / nvidia-smi 可用后再试；本次没有启动 Qwen4' };
    const ramFreeMiB = Math.round(os.freemem() / 1048576);
    const info = { vramFreeMiB: smi.freeMiB, vramTotalMiB: smi.totalMiB, ramFreeMiB };
    snapshot = info;
    if (smi.freeMiB < config.minFreeVramMiB) {
      return { ok: false, code: 'QWEN4_RESOURCE_LOW', error: `GPU 可用显存不足（剩余 ${smi.freeMiB} MiB，需至少保留 ${config.minFreeVramMiB} MiB）`, hint: '先等占用显存的其它本地模型任务结束，或由主人调低文字页的显存余量阈值后再试；本次没有启动', snapshot: info };
    }
    if (ramFreeMiB < config.minFreeRamMiB) {
      return { ok: false, code: 'QWEN4_RESOURCE_LOW', error: `可用内存不足（剩余 ${ramFreeMiB} MiB，需至少 ${config.minFreeRamMiB} MiB）`, hint: '先关闭占用内存的程序，或由主人调低文字页的内存余量阈值后再试；本次没有启动', snapshot: info };
    }
    let lease = null;
    try { lease = await readGpuLeaseImpl(); } catch { lease = null; }
    if (lease && lease.available === true && lease.holder) {
      return { ok: false, code: 'QWEN4_GPU_BUSY', error: `当前有其它本地模型任务占用显存租约（${String(lease.holder.kind || '本地任务').slice(0, 20)}）`, hint: '等它完成后再试；不会抢占正在运行的本地模型任务，也不会改用付费云', snapshot: info };
    }
    return { ok: true, snapshot: info };
  }
  const checkResources = options.checkResourcesImpl || defaultCheckResources;

  function status() {
    const checked = buildConfig();
    const config = checked.config;
    const own = readOwnerStateImpl();
    let tail = [];
    try { tail = (readLogTailImpl() || []).map((line) => sanitizeLauncherLog(line)).filter(Boolean).slice(-3); } catch { tail = []; }
    const phase = inflight ? 'starting' : (last.ok === true ? 'ready' : (last.ok === false ? 'failed' : 'idle'));
    return {
      configured: checked.ok === true,
      valid: checked.ok,
      issues: checked.errors.slice(0, 5),
      configError: checked.ok ? '' : String(checked.errors[0]?.message || ''),
      autoStart: config.autoStart === true,
      keepAlive: config.keepAlive === true,
      thresholds: { minFreeVramMiB: config.minFreeVramMiB, minFreeRamMiB: config.minFreeRamMiB, timeoutMs: config.timeoutMs, cooldownMs: config.cooldownMs },
      customized: { backendScript: Boolean(config.backendScript), modelPath: Boolean(config.modelPath), mmprojPath: Boolean(config.mmprojPath) },
      phase,
      owned: Boolean(own && own.rootPid),
      cooldown: last.ok === false && last.at && now() - last.at < config.cooldownMs,
      resourceSnapshot: snapshot || null,
      last: { at: last.at ? new Date(last.at).toISOString() : '', ok: last.ok, code: last.code, error: last.error, hint: last.hint, started: last.started === 1 },
      lastLog: tail,
    };
  }

  async function doStop() {
    const own = readOwnerStateImpl();
    const port = await safePort();
    if (!own || !own.rootPid) {
      if (port && port.pid) return { ok: false, code: 'QWEN4_STOP_NOT_OWNED', error: '18200 端口正被其他程序占用，不是本项目启动的 Qwen4', hint: '不会结束其他进程；请主人自行确认占用程序' };
      return { ok: true, stopped: false, alreadyStopped: true, note: '当前没有本项目启动的 Qwen4 实例' };
    }
    const rootPid = Number(own.rootPid);
    if (port && port.pid) {
      const mine = Number(port.pid) === Number(own.portPid) || Number(port.pid) === rootPid || await safeDesc(rootPid, port.pid);
      if (!mine) return { ok: false, code: 'QWEN4_STOP_NOT_OWNED', error: '18200 端口当前由其他程序占用，不是本项目启动的 Qwen4', hint: '不会结束其他进程；旧启动记录保留，请主人确认后再处理' };
    }
    const killed = await safeKill(rootPid);
    if (own.portPid && Number(own.portPid) !== rootPid) {
      // 后端 worker 可能脱离父进程单独存活：只在端口仍由记录的 worker pid 占用时才结束它（自有）。
      const after = await safePort();
      if (after && Number(after.pid) === Number(own.portPid)) await safeKill(Number(own.portPid));
    }
    const portAfterKill = await safePort();
    let freed = !(portAfterKill && portAfterKill.pid);
    for (let i = 0; !freed && i < 10; i += 1) {
      await sleep(150);
      const p = await safePort();
      freed = !(p && p.pid);
    }
    clearOwnerStateImpl();
    last = { at: now(), ok: null, code: '', error: '', hint: '', started: 0 };
    log(`已停止自有 Qwen4 进程树（结果：${killed.ok === false ? (killed.code || '失败') : '已结束'}；端口${freed ? '已释放' : '仍被占用'}）`);
    if (!freed) return { ok: false, code: 'QWEN4_STOP_PORT_STILL_BUSY', error: '已结束自有 Qwen4 进程，但 18200 端口仍被占用（可能是其他程序）', hint: '不会继续结束其他进程；请主人检查端口占用' };
    return { ok: true, stopped: true, alreadyStopped: false };
  }

  async function doRun(trigger, force) {
    const ready0 = await safeProbe();
    if (ready0.ok) {
      last = { at: now(), ok: true, code: '', error: '', hint: '', started: 0 };
      return { ok: true, alreadyReady: true, started: false };
    }
    const checked = buildConfig();
    if (!checked.ok) return fail('QWEN4_LAUNCHER_CONFIG_INVALID', String(checked.errors[0]?.message || '启动器配置不合法'), '到文字页检查启动器配置；修好前不会执行任何命令');
    const config = checked.config;
    if (trigger === 'auto' && !config.autoStart) {
      return { ok: false, code: 'QWEN4_AUTOSTART_OFF', error: 'Qwen4 按需自动启动已关闭', hint: '请主人在文字页点“启动 Qwen4”，或在文字页切回其它可用模型；本次没有启动任何进程' };
    }
    if (trigger === 'auto' && !force && last.ok === false && last.at && now() - last.at < config.cooldownMs) {
      return { ok: false, code: last.code || 'QWEN4_LAUNCH_FAILED', error: last.error || '刚刚启动失败', hint: '冷却期内不会反复拉起；查看日志摘要或稍后由主人手动重启', cooldown: true };
    }
    const owner = await safePort();
    const own = readOwnerStateImpl();
    let rootPid = 0;
    let child = null;
    let spawned = false;
    let spawnError = false;
    let exited = false;
    let exitCode = null;
    let adopted = false;
    if (owner && owner.pid) {
      const ownPid = own ? Number(own.portPid || own.rootPid) : 0;
      const mine = own && own.rootPid && (ownPid === Number(owner.pid) || await safeDesc(own.rootPid, owner.pid));
      if (!mine) {
        return fail('QWEN4_PORT_BUSY', '端口 18200 已被其他程序占用（不是本项目启动的 Qwen4）', '不会抢占或结束其他进程；请主人确认占用程序，或在文字页切回其它可用模型');
      }
      rootPid = Number(own.rootPid);
      adopted = true;
    } else {
      if (own && own.rootPid) clearOwnerStateImpl(); // 端口空闲但记录残留：旧进程已不在
      let res;
      try { res = await checkResources({ config }); } catch { res = { ok: false, code: 'QWEN4_RESOURCE_UNKNOWN', error: '资源检查失败', hint: '无法确认显存/内存/租约状态；本次没有启动 Qwen4' }; }
      if (!res || res.ok !== true) {
        return fail(res?.code || 'QWEN4_RESOURCE_LOW', String(res?.error || '资源不足，未启动 Qwen4'), String(res?.hint || '等本地模型任务结束后再试；不会抢占资源'));
      }
      const paths = resolvedPaths(config);
      const fileProbe = options.fileProbe || ((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
      if (!fileProbe(paths.backendScript)) return fail('QWEN4_LAUNCHER_MISSING', '找不到 Qwen4 后端启动脚本', '到文字页检查启动器配置；本次没有执行任何命令');
      if (!fileProbe(paths.modelPath)) return fail('QWEN4_LAUNCHER_MISSING', '找不到 Qwen4 模型文件', '到文字页检查模型路径配置；本次没有执行任何命令');
      if (!fileProbe(paths.mmprojPath)) return fail('QWEN4_LAUNCHER_MISSING', '找不到 Qwen4 视觉投影文件', '到文字页检查视觉投影路径配置；本次没有执行任何命令');
      let gpu;
      try { gpu = await gpuUuidImpl(); } catch { gpu = null; }
      if (!gpu || gpu.ok !== true || !/^GPU-[0-9A-Za-z-]+$/.test(String(gpu.uuid || ''))) {
        return fail(gpu?.code || 'QWEN4_GPU_NOT_FOUND', String(gpu?.error || '没找到可用的 NVIDIA GPU'), String(gpu?.hint || '无法确定要使用的 GPU；本次没有启动 Qwen4'));
      }
      // 与主人确认过的原 bat 第 35 行同参：fixedArgs 从 -Port 开始（-Backend/-Model/-Gpu 在这里显式给出）。
      const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', paths.backendScript,
        '-Backend', 'polystrata', '-Model', paths.modelPath, '-Gpu', String(gpu.uuid),
        ...KNOWN_BACKEND.fixedArgs.slice(2), '-Mmproj', paths.mmprojPath,
      ];
      try {
        log(`开始启动 Qwen4（按需=${trigger === 'auto' ? '自动' : '手动'}，后端 polystrata，端口 18200）`);
        child = spawnImpl(paths.powershell, args, { windowsHide: true, shell: false, detached: false, stdio: ['ignore', 'ignore', 'ignore'], env });
        if (!child || !Number.isInteger(Number(child.pid)) || Number(child.pid) <= 0) throw new Error('no pid');
        spawned = true;
        rootPid = Number(child.pid);
        try { child.once?.('error', () => { spawnError = true; }); } catch {}
        try { child.once?.('exit', (code) => { exited = true; exitCode = code; }); } catch {}
        writeOwnerStateImpl({ owner: 'genzai-sim-agi/qwen4', rootPid, portPid: 0, port: KNOWN_BACKEND.port, startedAt: now(), trigger });
      } catch {
        return fail('QWEN4_LAUNCHER_SPAWN_FAILED', '启动 Qwen4 进程失败', '到文字页查看高级诊断日志摘要，或由主人检查后端脚本/权限；不会回显原始异常', { started: 0 });
      }
    }
    const startedAt = now();
    const deadline = startedAt + config.timeoutMs;
    const cleanupOwn = async () => { if (rootPid) await safeKill(rootPid); clearOwnerStateImpl(); };
    while (now() < deadline) {
      if (spawnError) { await cleanupOwn(); return fail('QWEN4_LAUNCHER_SPAWN_FAILED', '启动 Qwen4 进程时报告错误', '检查后端脚本/权限，或由主人手动启动；本页不会反复拉起', { started: 1 }); }
      if (spawned && exited) {
        const lastChance = await safeProbe();
        if (lastChance.ok) {
          const portPid = await safePort();
          if (portPid && portPid.pid && (Number(portPid.pid) === rootPid || await safeDesc(rootPid, portPid.pid))) {
            writeOwnerStateImpl({ ...(readOwnerStateImpl() || {}), rootPid, portPid: Number(portPid.pid) });
            last = { at: now(), ok: true, code: '', error: '', hint: '', started: 1 };
            log('Qwen4 已就绪（启动脚本退出后端口仍由自有进程服务）');
            return { ok: true, alreadyReady: false, started: true };
          }
        }
        await cleanupOwn();
        return fail('QWEN4_LAUNCHER_EXITED', 'Qwen4 后端在就绪前提前退出', '查看高级诊断里的日志摘要或由主人手动启动；不会反复拉起', { started: 1 });
      }
      await sleep(Math.max(1, Math.min(config.pollIntervalMs, Math.max(1, deadline - now()))));
      const hit = await safeProbe();
      if (!hit.ok) continue;
      const portPid = await safePort();
      const pid = portPid && portPid.pid ? Number(portPid.pid) : 0;
      if (pid && (pid === rootPid || await safeDesc(rootPid, pid))) {
        writeOwnerStateImpl({ ...(readOwnerStateImpl() || {}), rootPid, portPid: pid, port: KNOWN_BACKEND.port });
        last = { at: now(), ok: true, code: '', error: '', hint: '', started: spawned ? 1 : 0 };
        log(`Qwen4 已就绪（${spawned ? '本次启动' : '接续自有启动'}，端口归属已确认）`);
        return { ok: true, alreadyReady: false, started: spawned };
      }
      // 端口有响应但无法确认是自有进程：不能据为己有（也不结束可能是别人的进程，除非是我们自己刚 spawn 的根）。
      if (spawned) { await cleanupOwn(); return fail('QWEN4_OWNERSHIP_UNVERIFIED', 'Qwen4 端口有响应，但无法确认是本项目启动的进程', '为安全起见已结束本次自有启动的进程；请主人检查 18200 端口占用', { started: 1 }); }
      return fail('QWEN4_OWNERSHIP_UNVERIFIED', '18200 端口有响应，但无法确认是本项目启动的 Qwen4', '不会接管或结束不是本项目启动的进程；请主人检查端口占用');
    }
    await cleanupOwn();
    return fail('QWEN4_LAUNCH_TIMEOUT', `Qwen4 启动超时（${Math.round(config.timeoutMs / 1000)} 秒内仍未就绪）`, '已结束本次自有启动的进程并清掉记录；查看高级诊断日志摘要，或在文字页切回其它可用模型；冷却期内不会反复拉起', { started: spawned ? 1 : 0 });
  }

  /** 启动/接续到就绪；并发调用共用同一次尝试（去重）。trigger='auto' 受 autoStart/冷却期约束，'manual' 供主人按钮。 */
  function ensureReady({ trigger = 'auto', force = false } = {}) {
    if (inflight) return inflight;
    const mode = trigger === 'manual' ? 'manual' : 'auto';
    inflight = doRun(mode, force === true).catch((error) => fail('QWEN4_LAUNCH_FAILED', '启动 Qwen4 失败（已脱敏）', '查看日志摘要或由主人手动启动')).finally(() => { inflight = null; });
    return inflight;
  }

  /** 停止只结束本项目记录且端口归属吻合的自有进程树；不是自有的一律拒绝、不乱杀。 */
  function stop() {
    if (stopping) return stopping;
    stopping = (async () => {
      if (inflight) { try { await inflight; } catch {} }
      try { return await doStop(); } catch { return { ok: false, code: 'QWEN4_STOP_FAILED', error: '停止 Qwen4 失败（已脱敏）', hint: '请主人查看端口占用与日志摘要' }; } finally { stopping = null; }
    })();
    return stopping;
  }

  async function restart() {
    const stopped = await stop();
    if (!stopped.ok) return stopped;
    return ensureReady({ trigger: 'manual' });
  }

  /** 可选“随 DSH 启动常驻”：默认关；开启后宿主空闲时延后尝试一次按需启动（不阻塞加载、失败不重试风暴）。 */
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
    return { phase: st.phase, owned: st.owned, cooldown: st.cooldown, thresholds: st.thresholds, resourceSnapshot: st.resourceSnapshot, last: st.last, lastLog: st.lastLog, logFile: logFile ? '<DATA_HOME>/capabilities/qwen4-launcher.log' : '' };
  }

  return { ensureReady, stop, restart, status, scheduleKeepAlive, diagnose, get last() { return { ...last }; } };
}
