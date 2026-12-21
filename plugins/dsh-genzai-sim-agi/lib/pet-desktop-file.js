/**
 * @file lib/pet-desktop-file.js
 * @role P66-S6/R19：桌面新文件观察（只读一级目录；只记文件名/大小/时间，默认关）。
 * @exports FILE_WATCH_DEFAULTS, normalizeFileWatch, createDesktopFileWatcher, isIgnoredFileName
 * @depends node:fs（可用注入的 readDir/statFile 做纯测试）
 * @note 行为参考 so1lab/so1_dafeiyu（MIT）：看到新文件→偷看→被发现，但**不引依赖、不读内容**。
 *       事件只含 {name,size,mtime}；防抖 2 秒；同一内容签名只触发一次；文件名不进日志/审计。
 * @ai 不要在这里截图/读正文/监听子目录；默认 disabled，必须主人到页面打开。
 */
import fs from 'node:fs';
import path from 'node:path';

export const FILE_WATCH_DEFAULTS = Object.freeze({
  enabled: false,
  debounceMs: 2000,
  pollMs: 5000,
  maxEvents: 20,
});

const FILE_WATCH_MAX_FILES = 300;
/** BE-5（P69-S2）：去重表按「文件 + 内容签名」记，24 小时/500 条封顶，长跑不膨胀。 */
export const FILE_WATCH_SEEN_MAX = 500;
export const FILE_WATCH_SEEN_TTL_MS = 24 * 60 * 60 * 1000;
const TEMP_SUFFIXES = ['.tmp', '.part', '.crdownload', '.download', '.partial', '.swp', '.lock'];

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function clampInt(value, fallback, min, max) {
  const num = Math.round(Number(value));
  return Number.isFinite(num) ? Math.min(max, Math.max(min, num)) : fallback;
}

export function normalizeFileWatch(raw = {}) {
  const src = asObject(raw);
  return {
    enabled: src.enabled === true,
    debounceMs: clampInt(src.debounceMs, FILE_WATCH_DEFAULTS.debounceMs, 500, 10000),
    pollMs: clampInt(src.pollMs, FILE_WATCH_DEFAULTS.pollMs, 2000, 60000),
    maxEvents: clampInt(src.maxEvents, FILE_WATCH_DEFAULTS.maxEvents, 1, 50),
  };
}

/** 临时/隐藏/Office 锁文件不触发（避免下载一半、Ctrl+S 的临时文件吓到她）。 */
export function isIgnoredFileName(name) {
  const text = String(name ?? '').trim();
  if (!text) return true;
  if (text.startsWith('.') || text.startsWith('~$')) return true;
  const lower = text.toLowerCase();
  return TEMP_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * @param {object} opts
 * @param {string} opts.dir            桌面目录（空 = 不观察）
 * @param {(dir:string)=>Array} [opts.readDir]  测试注入；默认 fs.readdirSync(dir,{withFileTypes:true})
 * @param {(file:string)=>object} [opts.statFile] 测试注入；返回 {size,mtimeMs}
 * @param {() => number} [opts.now]
 */
export function createDesktopFileWatcher({
  dir = '',
  debounceMs = FILE_WATCH_DEFAULTS.debounceMs,
  maxEvents = FILE_WATCH_DEFAULTS.maxEvents,
  readDir = null,
  statFile = null,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  const root = String(dir || '');
  const read = readDir || ((target) => fs.readdirSync(target, { withFileTypes: true }));
  const stat = statFile || ((file) => {
    const info = fs.statSync(file);
    return { size: info.size, mtimeMs: info.mtimeMs };
  });
  const clock = typeof now === 'function' ? now : () => Date.now();
  const debounce = clampInt(debounceMs, FILE_WATCH_DEFAULTS.debounceMs, 0, 60000);
  const limit = clampInt(maxEvents, FILE_WATCH_DEFAULTS.maxEvents, 1, 50);

  let baseline = null; // name -> {size,mtime}
  const pending = new Map(); // name -> {kind,size,mtime,since}
  /** name -> {signature,at}：同一内容签名（kind+size+mtime）只报一次；内容再变会得到新签名。 */
  const seen = new Map();
  const queue = [];
  let emitted = 0;
  let lastEventAt = 0;
  let lastScanAt = 0;
  let timer = null;

  function safeEntries() {
    if (!root) return [];
    let entries;
    try { entries = read(root); } catch { return []; }
    if (!Array.isArray(entries)) return [];
    const out = [];
    for (const entry of entries.slice(0, FILE_WATCH_MAX_FILES)) {
      const name = String(entry?.name ?? entry ?? '');
      if (!name || isIgnoredFileName(name)) continue;
      // 支持 fs.Dirent / 纯字符串两种形态；字符串时再 stat 判断是不是目录。
      let isFile = true;
      if (entry && typeof entry === 'object' && typeof entry.isFile === 'function') isFile = entry.isFile();
      if (!isFile) continue;
      try {
        const info = stat(path.join(root, name));
        if (!info || !Number.isFinite(Number(info.size))) continue;
        out.push({ name, size: Number(info.size), mtime: Number(info.mtimeMs) || 0 });
      } catch {}
    }
    return out;
  }

  /** 去重表回收：先按时间窗清，再按条数封顶（Map 按最近上报排序）。 */
  function pruneSeen(stamp) {
    for (const [name, entry] of [...seen.entries()]) {
      if (stamp - entry.at > FILE_WATCH_SEEN_TTL_MS) seen.delete(name);
    }
    while (seen.size > FILE_WATCH_SEEN_MAX) {
      const oldest = seen.keys().next().value;
      seen.delete(oldest);
    }
  }

  /**
   * 扫描一次；返回这次“够稳定”的事件。at 可注入（测试用虚拟时间）。
   * @returns {Array<{name:string,size:number,mtime:number,kind:'new'|'changed'}>}
   */
  function scan(at = clock()) {
    const stamp = Number(at) || clock();
    lastScanAt = stamp;
    pruneSeen(stamp);
    const files = safeEntries();
    const current = new Map(files.map((file) => [file.name, file]));

    // 第一次只记基线：主人打开开关时桌面上已有的文件不算“新文件”。
    if (baseline === null) {
      baseline = current;
      return [];
    }

    // 新增 / 变化 → 进 pending；等它稳定 debounceMs 再报，防止“下载到一半”。
    for (const file of files) {
      const prev = baseline.get(file.name) || null;
      if (!prev) {
        const held = pending.get(file.name);
        if (!held || held.kind !== 'new') pending.set(file.name, { kind: 'new', size: file.size, mtime: file.mtime, since: stamp });
      } else if (prev.size !== file.size || prev.mtime !== file.mtime) {
        const held = pending.get(file.name);
        if (!held || held.kind !== 'changed' || held.size !== file.size || held.mtime !== file.mtime) {
          pending.set(file.name, { kind: 'changed', size: file.size, mtime: file.mtime, since: stamp });
        }
      }
    }
    for (const name of [...pending.keys()]) if (!current.has(name)) pending.delete(name);

    const events = [];
    for (const [name, held] of [...pending.entries()]) {
      if (stamp - held.since < debounce) continue;
      const file = current.get(name);
      pending.delete(name);
      // BE-5：去重键带 kind+size+mtime——同一文件内容变了（mtime/大小不同）会得到新签名，仍能再报；
      // 内容签名没变（重复 tick / 同一次修改被重复扫到）才跳过。以前只按文件名去重，changed 永远出不来。
      const signature = `${held.kind}:${file.size}:${file.mtime}`;
      if (seen.get(name)?.signature === signature) continue;
      seen.delete(name);
      seen.set(name, { signature, at: stamp });
      const event = { name, size: file.size, mtime: file.mtime, kind: held.kind };
      events.push(event);
      queue.push(event);
      emitted += 1;
      lastEventAt = stamp;
    }
    if (queue.length > limit) queue.splice(0, queue.length - limit);
    pruneSeen(stamp);
    baseline = current;
    return events;
  }

  /** 取走最近事件（宿主用来推进一次 peek 相位）；不清空 seen/pending。 */
  function drain() {
    return queue.splice(0, queue.length);
  }

  /** 状态卡：只给数量/时间，不给文件名。 */
  function snapshot() {
    return {
      enabled: root !== '' && timer !== null,
      watching: Boolean(root) && timer !== null,
      dirSet: Boolean(root),
      debounceMs: debounce,
      pending: pending.size,
      seen: seen.size,
      emitted,
      lastEventAt,
      lastScanAt,
    };
  }

  /**
   * 开始轮询。onEvent(events) 每轮收到新事件（可能为空数组，不会收到文件名以外的东西）。
   * 不自己判断开关；调用方（pet-brain）按 settings 决定 start/stop。
   */
  function start({ onEvent = null, pollMs = FILE_WATCH_DEFAULTS.pollMs, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
    stop(clearIntervalImpl);
    if (!root) return { ok: false, code: 'PET_FILE_DIR_MISSING' };
    baseline = null;
    pending.clear();
    seen.clear();
    queue.length = 0;
    emitted = 0;
    lastEventAt = 0;
    scan(clock()); // 基线
    const interval = clampInt(pollMs, FILE_WATCH_DEFAULTS.pollMs, 2000, 60000);
    timer = setIntervalImpl(() => {
      try {
        const events = scan(clock());
        if (events.length && typeof onEvent === 'function') onEvent(events);
      } catch (error) {
        // 只记错误类型，不记路径/文件名。
        log(`[pet-file] 扫描失败：${String(error?.code || error?.name || 'error')}`);
      }
    }, interval);
    timer?.unref?.();
    return { ok: true, watching: true, debounceMs: debounce, pollMs: interval };
  }

  function stop(clearImpl = clearInterval) {
    if (timer) { try { clearImpl(timer); } catch {} }
    timer = null;
  }

  return { scan, drain, snapshot, start, stop, root, isRunning: () => timer !== null };
}
