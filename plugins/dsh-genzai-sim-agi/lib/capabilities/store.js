/**
 * @file lib/capabilities/store.js
 * @role P76-S2 宿主存储：`<DATA_HOME>/capabilities/` 下 preferences/budget/ledger/tasks/backups/host.json 的原子写、fsync、锁、损坏恢复。
 * @exports createCapabilityStore, sleepMs
 * @note 只由宿主能力服务调用（单进程单写者）；不写 prompt/媒体正文/密钥；测试只用临时 dataHome。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  defaultBudget, defaultPreferences, normalizeBudgetDoc, normalizePreferences, validateBudgetDoc, validatePreferencesDoc,
} from '../../../../src/capabilities/budget.js';

export function sleepMs(ms) { return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0))); }

function stampNow(nowFn = Date.now) {
  try { return new Date(nowFn()).toISOString().replace(/[-:.TZ]/g, ''); } catch { return String(Date.now()); }
}

export function createCapabilityStore({ dataHome, now = () => Date.now() } = {}) {
  if (!dataHome || typeof dataHome !== 'string') throw new Error('createCapabilityStore: 缺少 dataHome');
  const root = path.join(path.resolve(dataHome), 'capabilities');
  const files = {
    root, budget: path.join(root, 'budget.json'), preferences: path.join(root, 'preferences.json'),
    ledger: path.join(root, 'ledger.jsonl'), tasks: path.join(root, 'tasks'), backups: path.join(root, 'backups'),
    host: path.join(root, 'host.json'), lock: path.join(root, '.ledger.lock'),
    textLauncher: path.join(root, 'text-launcher.json'),
  };
  let lockFd = null;

  function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
  function fsyncDir(dir) {
    try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch {}
  }
  function backupFile(file, label = 'backup') {
    try {
      if (!fs.existsSync(file)) return '';
      ensureDir(files.backups);
      const base = path.basename(file).replace(/[^A-Za-z0-9_.-]/g, '_');
      const name = `${base}.${stampNow(now)}.${randomBytes(3).toString('hex')}.${label}.bak`;
      const dest = path.join(files.backups, name);
      fs.copyFileSync(file, dest);
      try { const fd = fs.openSync(dest, 'r+'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch {}
      return dest;
    } catch { return ''; }
  }
  function writeTextAtomic(file, text, { mode = 0o600 } = {}) {
    const dir = path.dirname(file);
    ensureDir(dir);
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const fd = fs.openSync(tmp, 'w', mode);
    try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, mode); } catch {}
    fsyncDir(dir);
  }
  function writeJsonAtomic(file, value, opts = {}) {
    if (opts.backup) backupFile(file, opts.label || 'prev');
    writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
  }
  function readText(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  }
  function quarantineCorrupt(file, rawText, label) {
    // 损坏文件备份（保留原文），再让调用方写回安全值。
    const backup = backupFile(file, label);
    return backup;
  }

  function readBudget() {
    let raw = null;
    try { raw = readText(files.budget); } catch { raw = null; }
    if (raw === null) return { budget: defaultBudget(), exists: false, recovered: false };
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    const check = parsed ? validateBudgetDoc(parsed) : { ok: false, errors: [{ path: '$', message: '不是合法 JSON 对象' }] };
    if (!check.ok) {
      // fail-closed：损坏/不合法的额度文件按默认 0 上限恢复（绝不放宽），原文先备份。
      let backup = '';
      try { backup = backupFile(files.budget, 'corrupt'); } catch {}
      return { budget: defaultBudget(), exists: true, recovered: true, backup, problems: check.errors.slice(0, 10) };
    }
    return { budget: normalizeBudgetDoc(parsed), exists: true, recovered: false };
  }
  function writeBudget(budget) {
    writeJsonAtomic(files.budget, budget, { backup: true, label: 'prev' });
  }

  function readPreferences() {
    let raw = null;
    try { raw = readText(files.preferences); } catch { raw = null; }
    if (raw === null) return { preferences: defaultPreferences(), exists: false, recovered: false };
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    const check = parsed ? validatePreferencesDoc(parsed) : { ok: false, errors: [{ path: '$', message: '不是合法 JSON 对象' }] };
    if (!check.ok) {
      let backup = '';
      try { backup = backupFile(files.preferences, 'corrupt'); } catch {}
      return { preferences: defaultPreferences(), exists: true, recovered: true, backup, problems: check.errors.slice(0, 10) };
    }
    return { preferences: normalizePreferences(parsed), exists: true, recovered: false };
  }
  function writePreferences(preferences) {
    writeJsonAtomic(files.preferences, preferences, { backup: true, label: 'prev' });
  }
  /** Qwen4 可选启动器配置（非敏感；只主人写；写前备份，损坏时回默认关闭，fail-closed）。 */
  function readTextLauncher(defaults) {
    let raw = null;
    try { raw = readText(files.textLauncher); } catch { raw = null; }
    if (raw === null) return { config: { ...defaults }, exists: false, recovered: false };
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      let backup = '';
      try { backup = backupFile(files.textLauncher, 'corrupt'); } catch {}
      return { config: { ...defaults, enabled: false, executable: '', args: [] }, exists: true, recovered: true, backup };
    }
    return { config: { ...parsed }, exists: true, recovered: false };
  }
  function writeTextLauncher(config) {
    writeJsonAtomic(files.textLauncher, config, { backup: true, label: 'prev' });
  }

  /**
   * 读账本：只认到最后一个完整合法行为止；损坏/截断尾行先把原文件备份再重写为合法前缀。
   * 重复 id 只保留首次出现（内存里跳过；不重写文件）。
   */
  function readLedger() {
    let raw;
    try { raw = readText(files.ledger); } catch { raw = null; }
    if (raw === null) return { events: [], recovered: false, backup: '', duplicatesSkipped: 0 };
    const lines = raw.split('\n');
    const events = [];
    const seen = new Set();
    let invalidAt = -1;
    let duplicatesSkipped = 0;
    let needRepair = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let ev = null;
      try { ev = JSON.parse(line); } catch { ev = null; }
      if (!ev || typeof ev !== 'object' || typeof ev.id !== 'string' || !ev.id || typeof ev.kind !== 'string' || !ev.kind) { invalidAt = i; break; }
      if (seen.has(ev.id)) { duplicatesSkipped += 1; needRepair = true; continue; }
      seen.add(ev.id);
      events.push(ev);
    }
    // 文件末尾不是换行（半截行）也算损坏：invalidAt 已覆盖；若最后一行恰好拼成合法 JSON 但无换行则补换行。
    const endsWithNewline = raw.endsWith('\n');
    let backup = '';
    let repaired = false;
    if (invalidAt >= 0) {
      backup = backupFile(files.ledger, 'corrupt');
      // 只保留去重后的合法事件（损坏尾行之后的一律丢弃）。
      const goodLines = events.map((e) => JSON.stringify(e)).join('\n');
      writeTextAtomic(files.ledger, goodLines ? `${goodLines}\n` : '');
      repaired = true;
    } else if (!endsWithNewline || needRepair) {
      // 去重/补尾换行：原文件也留备份再重写（保持 append-only 内容不变，只去重复行）。
      backup = backupFile(files.ledger, 'repair');
      const text = events.map((e) => JSON.stringify(e)).join('\n');
      writeTextAtomic(files.ledger, text ? `${text}\n` : '');
      repaired = true;
    }
    return { events, recovered: invalidAt >= 0, repaired, backup, duplicatesSkipped };
  }

  function appendLedger(events) {
    const list = Array.isArray(events) ? events.filter(Boolean) : [];
    if (!list.length) return 0;
    ensureDir(root);
    // 已有文件末尾必须是换行，否则先报错（应在临界区开头由 readLedger 修好，绝不把两条事件粘在同一行）。
    let prefix = '';
    if (fs.existsSync(files.ledger)) {
      const size = fs.statSync(files.ledger).size;
      if (size > 0) {
        const fd0 = fs.openSync(files.ledger, 'r');
        try {
          const buf = Buffer.alloc(1);
          fs.readSync(fd0, buf, 0, 1, size - 1);
          if (buf.toString('utf8') !== '\n') prefix = '\n';
        } finally { fs.closeSync(fd0); }
      }
    }
    const text = prefix + list.map((e) => JSON.stringify(e)).join('\n') + '\n';
    const fd = fs.openSync(files.ledger, 'a', 0o600);
    try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fsyncDir(root);
    return list.length;
  }

  function taskPath(taskId) {
    if (!/^cap_[A-Za-z0-9_-]{8,48}$/.test(String(taskId))) throw new Error('非法 taskId');
    return path.join(files.tasks, `${taskId}.json`);
  }
  function writeTask(task) {
    writeJsonAtomic(taskPath(task.taskId), task, { backup: false });
  }
  function readTask(taskId) {
    try {
      const raw = readText(taskPath(taskId));
      if (raw === null) return null;
      const obj = JSON.parse(raw);
      return obj && typeof obj === 'object' ? obj : null;
    } catch { return null; }
  }
  function listTaskFiles() {
    let names = [];
    try { names = fs.readdirSync(files.tasks).filter((n) => /^cap_[A-Za-z0-9_-]{8,48}\.json$/.test(n)); } catch { return []; }
    const out = [];
    for (const name of names) {
      try { const obj = JSON.parse(fs.readFileSync(path.join(files.tasks, name), 'utf8')); if (obj && typeof obj === 'object' && obj.taskId) out.push(obj); } catch {}
    }
    return out;
  }
  function listBackups() {
    try { return fs.readdirSync(files.backups).sort().map((n) => ({ name: n, bytes: (() => { try { return fs.statSync(path.join(files.backups, n)).size; } catch { return 0; } })() })); } catch { return []; }
  }

  function writeHost(payload) {
    writeTextAtomic(files.host, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  }
  function readHost() {
    try { return JSON.parse(fs.readFileSync(files.host, 'utf8')); } catch { return null; }
  }

  async function acquireLock({ timeoutMs = 5000, staleMs = 15000 } = {}) {
    ensureDir(root);
    const start = Date.now();
    for (;;) {
      try {
        lockFd = fs.openSync(files.lock, 'wx', 0o600);
        try { fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } catch {}
        return;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          const st = fs.statSync(files.lock);
          if (Date.now() - st.mtimeMs > staleMs) { try { fs.unlinkSync(files.lock); } catch {} continue; }
        } catch {}
        if (Date.now() - start > timeoutMs) { const e = new Error('CAPABILITY_LOCK_TIMEOUT'); e.code = 'CAPABILITY_LOCK_TIMEOUT'; throw e; }
        await sleepMs(8);
      }
    }
  }
  function releaseLock() {
    if (lockFd !== null) { try { fs.closeSync(lockFd); } catch {} lockFd = null; }
    try { fs.unlinkSync(files.lock); } catch {}
  }

  return {
    root, files, ensureDir, fsyncDir, backupFile, writeTextAtomic, writeJsonAtomic,
    readBudget, writeBudget, readPreferences, writePreferences, readTextLauncher, writeTextLauncher, readLedger, appendLedger,
    taskPath, writeTask, readTask, listTaskFiles, listBackups, writeHost, readHost,
    acquireLock, releaseLock,
  };
}
