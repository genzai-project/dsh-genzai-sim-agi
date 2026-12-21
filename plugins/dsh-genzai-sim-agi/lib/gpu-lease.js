/**
 * @file lib/gpu-lease.js
 * @role P53-R11 显存租约（轻量、不抢占）：文件锁、原子写、TTL/僵尸回收、优先级/FIFO、事件日志
 * @exports createGpuLease, GPU_LEASE_KINDS, GPU_KIND_PRIORITY, GPU_DEFAULT_TTL_MS,
 *          GPU_DEFAULT_WAIT_MS, GPU_LEASE_FILE, GPU_EVENTS_FILE
 * @note 只读写 `<stateDir>/gpu-lease.json` 与 `<dataRoot>/video/logs/gpu-events.jsonl`；
 *       租约只是协作约定：不杀进程、不抢显存、不做抢占。
 *       文件锁/写盘失败走 **fail-open**（返回 degraded，不阻塞主流程）；
 *       真正的争用（别人持租约/等超时）才回 `GPU_BUSY`，带 code/error/hint。
 *       同一宿主只有一个 broker，所以等待队列在进程内按「优先级高者先、同级先进先出」；
 *       文件锁只防多进程同时写坏状态文件。
 */
import fs from 'node:fs';
import path from 'node:path';

export const GPU_LEASE_KINDS = Object.freeze(['paint', 'llm', 'voice', 'batch']);
export const GPU_KIND_PRIORITY = Object.freeze({ voice: 3, paint: 2, llm: 1, batch: 1 });
export const GPU_DEFAULT_TTL_MS = 5 * 60 * 1000;
export const GPU_DEFAULT_WAIT_MS = 90 * 1000;
export const GPU_LEASE_FILE = 'gpu-lease.json';
export const GPU_EVENTS_FILE = 'gpu-events.jsonl';

const MAX_NOTE = 160;
const MAX_EVENT_TEXT = 300;
const SECRET_KEY_RE = /token|secret|api[_-]?key|authorization|password/i;

function errorWith(code, message, hint = '', extra = {}) {
  const error = new Error(message);
  error.code = code;
  if (hint) error.hint = hint;
  Object.assign(error, extra);
  return error;
}

function sleepDefault(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 默认存活判断：signal 0 只探存在，不真发信号；EPERM 说明进程在但没权限。 */
function pidAliveDefault(value) {
  const pid = Number(value);
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function positiveMs(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.round(n);
}

/** 事件脱敏：不带 token/key/secret/authorization；字符串截到 300 字。 */
function sanitizeEvent(data) {
  const input = plain(data);
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (SECRET_KEY_RE.test(key)) { out[key] = '[redacted]'; continue; }
    if (typeof value === 'string') { out[key] = value.slice(0, MAX_EVENT_TEXT); continue; }
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) { out[key] = value; continue; }
    if (Array.isArray(value)) { out[key] = value.slice(0, 8).map((item) => (typeof item === 'string' ? item.slice(0, MAX_EVENT_TEXT) : item)); continue; }
    if (value && typeof value === 'object') { out[key] = sanitizeEvent(value); continue; }
  }
  return out;
}

/**
 * @param {object} deps
 * @param {string} deps.stateDir 数据根 state 目录（写 gpu-lease.json）
 * @param {string} [deps.logsDir] 事件目录；默认 `<stateDir>/../video/logs`
 * @param {Function} [deps.getConfig] 返回整份统一配置；看 `video.gpu.lease !== false`
 * @param {Function} [deps.now] 测试可注入
 * @param {number} [deps.pid] 测试可注入
 * @param {Function} [deps.pidAlive] 测试可注入
 * @param {Function} [deps.sleep] 测试可注入
 * @param {number} [deps.pollMs] 等租约轮询间隔（默认 200ms）
 * @param {number} [deps.lockWaitMs] 拿文件锁上限（默认 2s）
 * @param {number} [deps.lockStaleMs] 文件锁多久算僵尸（默认 10s）
 * @param {number} [deps.maxEventBytes] 事件文件轮转阈值（默认 512KB）
 * @param {Function} [deps.pluginLog]
 */
export function createGpuLease({
  stateDir,
  logsDir = '',
  getConfig = () => ({}),
  now = Date.now,
  pid = process.pid,
  pidAlive = pidAliveDefault,
  sleep = sleepDefault,
  pollMs = 200,
  lockWaitMs = 2000,
  lockStaleMs = 10_000,
  maxEventBytes = 512 * 1024,
  defaultTtlMs = GPU_DEFAULT_TTL_MS,
  pluginLog = () => {},
} = {}) {
  if (!stateDir) throw new Error('createGpuLease: 缺少 stateDir');

  const stateFile = path.join(stateDir, GPU_LEASE_FILE);
  const lockFile = `${stateFile}.lock`;
  const eventsFile = path.join(logsDir || path.join(path.dirname(stateDir), 'video', 'logs'), GPU_EVENTS_FILE);
  const poll = Math.max(1, Math.round(Number(pollMs) || 200));
  const lockWait = Math.max(1, Math.round(Number(lockWaitMs) || 2000));
  const eventLimit = Math.max(64, Math.round(Number(maxEventBytes) || 512 * 1024));

  const waiters = [];
  let waiterSeq = 0;
  let leaseSeq = 0;

  const clock = () => {
    try { return Number(now()) || 0; } catch { return Date.now(); }
  };

  function enabled() {
    try {
      const config = getConfig() ?? {};
      const video = plain(config.video);
      const gpu = plain(video.gpu ?? config.gpu);
      return gpu.lease !== false;
    } catch {
      return true;
    }
  }

  function relaunch(eventType, data) {
    try {
      fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
      const line = `${JSON.stringify({
        at: new Date(clock()).toISOString(),
        ts: clock(),
        pid,
        type: String(eventType || 'event'),
        ...sanitizeEvent(data),
      })}\n`;
      let size = 0;
      try { size = fs.statSync(eventsFile).size; } catch {}
      if (size > 0 && size + line.length > eventLimit) {
        try { fs.renameSync(eventsFile, `${eventsFile}.1`); } catch (error) {
          // Windows 上 rename 覆盖已存在文件可能失败：先删旧档再改名。
          try { fs.rmSync(`${eventsFile}.1`, { force: true }); fs.renameSync(eventsFile, `${eventsFile}.1`); } catch {}
          if (error?.code && error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
        }
      }
      fs.appendFileSync(eventsFile, line, { encoding: 'utf8' });
    } catch (error) {
      pluginLog(`[gpu-lease] 事件写入失败（${error?.code || 'ERROR'}）：${String(error?.message || error).slice(0, 160)}`);
    }
  }

  function readEventsTail(file, maxBytes = 64 * 1024) {
    let fd = null;
    try {
      const stat = fs.statSync(file);
      const size = Number(stat.size) || 0;
      if (!size) return '';
      const length = Math.min(size, Math.max(1024, maxBytes));
      const buffer = Buffer.alloc(length);
      fd = fs.openSync(file, 'r');
      fs.readSync(fd, buffer, 0, length, size - length);
      return buffer.toString('utf8');
    } catch {
      return '';
    } finally {
      if (fd != null) { try { fs.closeSync(fd); } catch {} }
    }
  }

  function lastOom() {
    const text = `${readEventsTail(`${eventsFile}.1`)}\n${readEventsTail(eventsFile)}`;
    const lines = text.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const item = JSON.parse(lines[i]);
        if (item?.type === 'oom') return { at: Number(item.ts) || 0, kind: String(item.kind || ''), message: String(item.message || '').slice(0, 300), pid: Number(item.pid) || 0 };
      } catch {}
    }
    return null;
  }

  function parseState(raw) {
    if (!raw || typeof raw !== 'object') return { version: 1, lease: null, corrupt: false };
    const lease = raw.lease && typeof raw.lease === 'object' ? raw.lease : null;
    if (!lease) return { version: Number(raw.version) || 1, lease: null, corrupt: false };
    const kind = String(lease.kind || '');
    if (!GPU_LEASE_KINDS.includes(kind)) return { version: Number(raw.version) || 1, lease: null, corrupt: true };
    const at = Number(lease.at) || 0;
    const ttlMs = positiveMs(lease.ttlMs, defaultTtlMs);
    return {
      version: Number(raw.version) || 1,
      lease: {
        id: String(lease.id || ''),
        kind,
        priority: Number(lease.priority) || GPU_KIND_PRIORITY[kind] || 0,
        pid: Number(lease.pid) || 0,
        at,
        ttlMs,
        estMB: Number(lease.estMB) || 0,
        note: String(lease.note || '').slice(0, MAX_NOTE),
      },
      corrupt: false,
    };
  }

  function readState() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return parseState(raw);
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, lease: null, corrupt: false };
      return { version: 1, lease: null, corrupt: true };
    }
  }

  function writeState(state) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${pid}.${clock()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, lease: state.lease || null, updatedAt: clock() }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmp, stateFile);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw error;
    }
  }

  async function withLock(fn) {
    try { fs.mkdirSync(path.dirname(lockFile), { recursive: true }); } catch {}
    let fd = null;
    const deadline = clock() + lockWait;
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      try {
        fd = fs.openSync(lockFile, 'wx');
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        let stale = false;
        try {
          const stat = fs.statSync(lockFile);
          stale = clock() - Number(stat.mtimeMs) > lockStaleMs;
        } catch {}
        if (stale) {
          try { fs.rmSync(lockFile, { force: true }); } catch {}
          continue;
        }
        if (clock() >= deadline) {
          throw errorWith('GPU_LEASE_LOCK', '显存租约文件被占用', '别的进程正在写租约；稍等再试（不会阻塞主流程）');
        }
        await sleep(10);
      }
    }
    if (fd == null) throw errorWith('GPU_LEASE_LOCK', '显存租约文件被占用', '文件锁一直拿不到；稍后再试');
    try {
      try { fs.writeSync(fd, String(pid)); } catch {}
      return await fn();
    } finally {
      try { fs.closeSync(fd); } catch {}
      try { fs.rmSync(lockFile, { force: true }); } catch {}
    }
  }

  /** 租约视图：给页面/日志用，时间都折算成毫秒。 */
  function leaseView(lease) {
    if (!lease) return null;
    const at = Number(lease.at) || 0;
    const ttlMs = positiveMs(lease.ttlMs, defaultTtlMs);
    const untilMs = at + ttlMs;
    return {
      id: lease.id,
      kind: lease.kind,
      priority: Number(lease.priority) || 0,
      pid: Number(lease.pid) || 0,
      at,
      ttlMs,
      untilMs,
      ageMs: Math.max(0, clock() - at),
      expiresInMs: Math.max(0, untilMs - clock()),
      estMB: Number(lease.estMB) || 0,
      note: String(lease.note || ''),
    };
  }

  /** 僵尸回收：TTL 过期或 pid 不在了；返回是否改了状态 + 原因。 */
  function reclaimZombie(state) {
    const lease = state.lease;
    if (!lease) return { changed: false, reason: '' };
    const expired = Number(lease.at) + positiveMs(lease.ttlMs, defaultTtlMs) <= clock();
    const dead = !pidAlive(lease.pid);
    if (!expired && !dead) return { changed: false, reason: '' };
    state.lease = null;
    return { changed: true, reason: expired ? 'ttl' : 'pid', lease: leaseView(lease) };
  }

  function pickWaiter() {
    let best = null;
    for (const item of waiters) {
      if (!item || item.cancelled) continue;
      if (!best) { best = item; continue; }
      if (item.priority > best.priority) { best = item; continue; }
      if (item.priority === best.priority && item.seq < best.seq) best = item;
    }
    return best;
  }

  async function tryTake(waiter, options) {
    return withLock(async () => {
      const state = readState();
      if (state.corrupt) relaunch('corrupt', { op: 'acquire', file: path.basename(stateFile) });
      const reclaimed = reclaimZombie(state);
      if (reclaimed.changed) {
        writeState(state);
        relaunch('reclaim', { op: 'acquire', reason: reclaimed.reason, holder: reclaimed.lease || null });
      }
      if (state.lease) return { ok: false, busy: true, holder: leaseView(state.lease) };
      const best = pickWaiter();
      if (best && best !== waiter) return { ok: false, busy: true, queued: true, holder: null };
      const lease = {
        id: `gpu-${clock().toString(36)}-${++leaseSeq}`,
        kind: waiter.kind,
        priority: waiter.priority,
        pid: Number(options.pid) || pid,
        at: clock(),
        ttlMs: positiveMs(options.ttlMs, defaultTtlMs),
        estMB: Math.max(0, Math.round(Number(options.estMB) || 0)),
        note: String(options.note || '').slice(0, MAX_NOTE),
      };
      state.lease = lease;
      writeState(state);
      relaunch('acquire', {
        id: lease.id, kind: lease.kind, priority: lease.priority, pid: lease.pid,
        ttlMs: lease.ttlMs, estMB: lease.estMB, note: lease.note,
        waitedMs: Math.max(0, clock() - waiter.at),
      });
      return { ok: true, lease: leaseView(lease) };
    });
  }

  /**
   * 申请租约。
   * @param {object} options
   * @param {'paint'|'llm'|'voice'|'batch'} options.kind
   * @param {number} [options.priority] 覆盖默认优先级（voice 3 / paint 2 / llm·batch 1）
   * @param {number} [options.ttlMs] 默认 5 分钟
   * @param {number} [options.estMB] 预估显存，只记录不限制
   * @param {number} [options.waitMs] 默认 90s；0 = 只试一次
   * @param {number} [options.pid]
   * @param {string} [options.note]
   * @returns {Promise<{ok:true,lease:object|null,disabled?:boolean,degraded?:boolean,waitedMs?:number}
   *   |{ok:false,code:'GPU_BUSY'|'GPU_LEASE_KIND',error:string,hint:string,holder?:object}>}
   */
  async function acquire(options = {}) {
    const kind = String(options.kind || '').trim();
    if (!GPU_LEASE_KINDS.includes(kind)) {
      return {
        ok: false, code: 'GPU_LEASE_KIND', error: `未知显存租约类型：${kind || '(空)'}`,
        hint: `可用：${GPU_LEASE_KINDS.join(' / ')}`,
      };
    }
    if (!enabled()) return { ok: true, disabled: true, lease: null, waitedMs: 0 };
    const requestedPriority = Number(options.priority);
    const priority = Number.isFinite(requestedPriority) && requestedPriority >= 0
      ? Math.round(requestedPriority) : GPU_KIND_PRIORITY[kind];
    const ttlMs = positiveMs(options.ttlMs, defaultTtlMs);
    const waitMs = options.waitMs === undefined ? GPU_DEFAULT_WAIT_MS : Math.max(0, Number(options.waitMs) || 0);
    const waiter = { seq: ++waiterSeq, kind, priority, at: clock() };
    waiters.push(waiter);
    const deadline = clock() + waitMs;
    let waitLogged = false;
    try {
      for (;;) {
        let got;
        try {
          got = await tryTake(waiter, {
            ttlMs,
            estMB: options.estMB,
            note: options.note,
            pid: options.pid,
          });
        } catch (error) {
          if (error?.code === 'GPU_LEASE_KIND') return { ok: false, code: error.code, error: error.message, hint: error.hint || '' };
          relaunch('error', { op: 'acquire', code: error?.code || '', message: error?.message || String(error) });
          return {
            ok: true, degraded: true, lease: null, waitedMs: Math.max(0, clock() - waiter.at),
            warning: `显存租约文件不可用（${error?.code || 'ERROR'}），本次不占租约`,
          };
        }
        if (got.ok) return { ok: true, lease: got.lease, waitedMs: Math.max(0, clock() - waiter.at) };
        if (!waitLogged) {
          waitLogged = true;
          relaunch('wait', { kind, priority, waitMs, holder: got.holder || null });
        }
        if (clock() >= deadline) {
          relaunch('timeout', { kind, priority, waitMs, holder: got.holder || null });
          return {
            ok: false, code: 'GPU_BUSY',
            error: got.holder
              ? `显存被 ${got.holder.kind} 占着（还剩 ${Math.max(0, Math.ceil(got.holder.expiresInMs / 1000))}s）`
              : '前面还有画画/语音任务在排队',
            hint: '等它跑完再试；到视频页可以手动释放租约；不会抢占正在跑的任务',
            holder: got.holder || null,
            waitMs,
          };
        }
        await sleep(poll);
      }
    } finally {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
    }
  }

  /**
   * 释放租约；校验 pid/kind/id 后删除。
   * @param {{id?:string,pid?:number,kind?:string}|string} lease
   */
  async function release(lease, { force = false } = {}) {
    const ref = typeof lease === 'string' ? { id: lease } : plain(lease);
    const hasRef = Boolean(ref.id || (ref.pid && ref.kind));
    if (!hasRef) {
      return { ok: false, code: 'GPU_LEASE_ARG', error: '缺少要释放的租约', hint: '传 acquire() 返回的 lease（或 id）' };
    }
    try {
      return await withLock(async () => {
        const state = readState();
        const reclaimed = reclaimZombie(state);
        if (reclaimed.changed) {
          writeState(state);
          relaunch('reclaim', { op: 'release', reason: reclaimed.reason, holder: reclaimed.lease || null });
        }
        if (!state.lease) {
          return { ok: false, code: 'GPU_LEASE_NONE', error: '现在没有显存租约', hint: '可能已经释放或过期回收了' };
        }
        const current = state.lease;
        if (!force) {
          if (ref.pid != null && Number(ref.pid) !== Number(current.pid)) {
            return { ok: false, code: 'GPU_LEASE_NOT_OWNER', error: '租约不是这个进程的', hint: '只释放自己申请的租约；僵尸会按 TTL/pid 自动回收' };
          }
          if (ref.kind && String(ref.kind) !== current.kind) {
            return { ok: false, code: 'GPU_LEASE_MISMATCH', error: `租约类型是 ${current.kind}，不是 ${ref.kind}`, hint: '确认持有者再释放' };
          }
          if (ref.id && String(ref.id) !== current.id) {
            return { ok: false, code: 'GPU_LEASE_STALE', error: '这张租约已经被替换', hint: '重新读状态再试' };
          }
        }
        state.lease = null;
        writeState(state);
        const view = leaseView(current);
        relaunch('release', { ...view, forced: Boolean(force) });
        return { ok: true, released: view, forced: Boolean(force) };
      });
    } catch (error) {
      relaunch('error', { op: 'release', code: error?.code || '', message: error?.message || String(error) });
      return { ok: false, code: String(error?.code || 'GPU_LEASE_ERROR'), error: String(error?.message || error).slice(0, 300), hint: String(error?.hint || '') };
    }
  }

  /** 页面「释放当前租约」：默认 force，用户显式点的。 */
  async function releaseCurrent({ force = true, reason = 'manual' } = {}) {
    try {
      return await withLock(async () => {
        const state = readState();
        const reclaimed = reclaimZombie(state);
        if (reclaimed.changed && !state.lease) {
          writeState(state);
          relaunch('reclaim', { op: 'release-current', reason: reclaimed.reason, holder: reclaimed.lease || null });
          return { ok: true, released: reclaimed.lease, reclaimed: true };
        }
        if (!state.lease) {
          return { ok: false, code: 'GPU_LEASE_NONE', error: '现在没有显存租约', hint: '不需要释放' };
        }
        if (!force && Number(state.lease.pid) !== Number(pid)) {
          return { ok: false, code: 'GPU_LEASE_NOT_MINE', error: '租约在别的进程手里', hint: '僵尸租约会按 TTL/pid 自动回收' };
        }
        const view = leaseView(state.lease);
        state.lease = null;
        writeState(state);
        relaunch('release', { ...view, forced: Boolean(force), reason });
        return { ok: true, released: view, forced: Boolean(force) };
      });
    } catch (error) {
      relaunch('error', { op: 'release-current', code: error?.code || '', message: error?.message || String(error) });
      return { ok: false, code: String(error?.code || 'GPU_LEASE_ERROR'), error: String(error?.message || error).slice(0, 300), hint: String(error?.hint || '') };
    }
  }

  /** 只读状态（顺手回收僵尸并记事件）。 */
  async function status() {
    const isEnabled = enabled();
    try {
      const state = await withLock(async () => {
        const current = readState();
        if (current.corrupt) relaunch('corrupt', { op: 'status', file: path.basename(stateFile) });
        const reclaimed = reclaimZombie(current);
        if (reclaimed.changed) {
          writeState(current);
          relaunch('reclaim', { op: 'status', reason: reclaimed.reason, holder: reclaimed.lease || null });
        }
        return current;
      });
      const holder = leaseView(state.lease);
      const earliest = pickWaiter();
      return {
        ok: true,
        enabled: isEnabled,
        available: Boolean(holder),
        holder,
        kind: holder?.kind || '',
        untilMs: holder?.untilMs || 0,
        waiting: waiters.length,
        waitTime: earliest ? Math.max(0, clock() - earliest.at) : 0,
        lastOom: lastOom(),
        file: stateFile,
        eventsFile,
      };
    } catch (error) {
      relaunch('error', { op: 'status', code: error?.code || '', message: error?.message || String(error) });
      return {
        ok: false, enabled: isEnabled, available: false, holder: null, kind: '', untilMs: 0,
        waiting: waiters.length, waitTime: 0, lastOom: lastOom(),
        code: String(error?.code || 'GPU_LEASE_STATUS'),
        error: String(error?.message || error).slice(0, 300),
        hint: '看数据根 state/gpu-lease.json 是否可写；租约坏了不阻塞画画/聊天',
        file: stateFile, eventsFile,
      };
    }
  }

  /** 手写一条事件（paint 的 oom/free 用）；同步、不抛。 */
  function record(type, data = {}) {
    relaunch(type, data);
  }

  /** 读最后 N 条事件（测试/排查用；不返回全文）。 */
  function events(limit = 20) {
    const text = `${readEventsTail(`${eventsFile}.1`)}\n${readEventsTail(eventsFile)}`;
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch {}
    }
    return rows.slice(-Math.max(1, Math.min(200, Number(limit) || 20)));
  }

  return { acquire, release, releaseCurrent, status, record, events, isEnabled: enabled, _internal: { stateFile, eventsFile } };
}
