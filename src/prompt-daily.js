/**
 * @file src/prompt-daily.js
 * @role P74-S7 R20：按角色 × 面 × 本地自然日的完整手册注入账本（持久、原子写、写前备份）。
 * @exports DAILY_PROMPT_SURFACES, dailyPromptEnabled, dailyLedgerPath, readDailyLedger,
 *          dailyManualDue, markDailyManual, buildDailyManualHash, localDayKey
 * @depends node:fs, node:path, node:crypto, ./local-time.js
 * @note 账本只记日期/面/会话 id/哈希/时间，不记提示词正文/令牌/路径；每个面只保留最近一次手册记录。
 *       同一自然日同一面第一次启动投完整手册；之后（续接/同日新会话）只走精简开场。
 *       睡眠由各运行时在进入本模块前拦住；本模块自身不判断生命状态（纯持久层）。
 * @ai 面清单只认常驻面（P74 五个 + P80-S6 游戏）；工作仍一任务一会话，不记每日手册。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { localDay } from './local-time.js';

export const DAILY_PROMPT_SURFACES = Object.freeze(['main', 'qq', 'wechat', 'bili', 'paint', 'game']);
export const DAILY_LEDGER_VERSION = 1;

function cleanSurface(surface) {
  const s = String(surface ?? '').trim().toLowerCase();
  return DAILY_PROMPT_SURFACES.includes(s) ? s : '';
}

/** 功能开关：默认开；promptDaily.enabled === false 或 subsystems.promptDaily.enabled === false 可单独回退。 */
export function dailyPromptEnabled(config = {}) {
  if (config?.promptDaily?.enabled === false) return false;
  if (config?.subsystems?.promptDaily?.enabled === false) return false;
  return true;
}

export function localDayKey(now = Date.now(), timeZone = 'Asia/Shanghai') {
  return localDay(now, timeZone || 'Asia/Shanghai');
}

export function dailyLedgerPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'subsystems', 'prompt-injection.json');
}

function sanitizeLedger(raw) {
  const out = { version: DAILY_LEDGER_VERSION, days: {}, updatedAt: '' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const days = raw.days && typeof raw.days === 'object' && !Array.isArray(raw.days) ? raw.days : {};
  for (const surface of DAILY_PROMPT_SURFACES) {
    const entry = days[surface];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const day = String(entry.day ?? '').trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    out.days[surface] = {
      day,
      hash: String(entry.hash ?? '').slice(0, 80),
      sessionId: String(entry.sessionId ?? '').slice(0, 120),
      deliveredAt: String(entry.deliveredAt ?? '').slice(0, 40),
    };
  }
  out.updatedAt = String(raw.updatedAt ?? '').slice(0, 40);
  return out;
}

export function readDailyLedger(characterDir) {
  if (!characterDir) return { ok: false, code: 'DAILY_NO_CHARACTER', ledger: sanitizeLedger(null) };
  try {
    const file = dailyLedgerPath(characterDir);
    if (!fs.existsSync(file)) return { ok: true, exists: false, ledger: sanitizeLedger(null) };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ok: true, exists: true, ledger: sanitizeLedger(raw) };
  } catch (error) {
    return { ok: false, code: 'DAILY_LEDGER_READ', error: String(error?.message ?? error), ledger: sanitizeLedger(null) };
  }
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Number(ms) || 1)); } catch {}
}

/**
 * 跨进程（桥接/宿主插件）串行化同一角色账本的写入。
 * 拿不到锁（默认等 1500ms）抛 code=DAILY_LEDGER_BUSY：本次不写账本、不记账、不做备份；
 * 调用方（markDailyManual）返回 {ok:false, code:'DAILY_LEDGER_BUSY'}，账本保持原样，
 * 下一轮唤醒会重新判 due=true 并重试（宁可保守重投一次，也不在锁忙时假装已记）。
 */
function withLedgerLock(file, fn, { timeoutMs = 1500 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, 'wx');
      try { fs.writeSync(fd, `${process.pid}:${Date.now()}`); } catch {}
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const st = fs.statSync(lock);
        if (Date.now() - st.mtimeMs > 30_000) { try { fs.unlinkSync(lock); } catch {} continue; }
      } catch {}
      if (Date.now() >= deadline) {
        const busy = new Error('DAILY_LEDGER_BUSY');
        busy.code = 'DAILY_LEDGER_BUSY';
        throw busy;
      }
      sleepSync(8);
    }
  }
  try { return fn(); } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lock); } catch {}
  }
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function backupExisting(file) {
  if (!fs.existsSync(file)) return '';
  try {
    const dir = path.join(path.dirname(path.dirname(file)), 'backups', 'prompt-daily');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `prompt-injection-${Date.now()}-${process.pid}.json`);
    fs.copyFileSync(file, dest);
    return dest;
  } catch { return ''; }
}

export function buildDailyManualHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/**
 * 当天这个面是否还没投过完整手册（只读判断，不持写锁）。
 * 契约（P75-R6 / D5-BP74-04）：本函数只调 readDailyLedger，不进入 withLedgerLock，因此没有“锁忙”分支；
 * 账本读失败按“该投”保守处理（宁可重投一次，不漏投）。写锁只保护 markDailyManual 的重读合并/原子写；
 * 跨进程或并发首唤醒可能同时判 due 并各投一次完整手册（写入按面合并，只留一条账，不丢账）。
 * 这是可接受的小窗口：严格单次投递需调用侧串行化，本纯持久层不引入跨“判断+投递”的大锁。
 * @returns {{enabled:boolean,due:boolean,day:string,surface:string,entry:object|null,reason:string}}
 */
export function dailyManualDue({ characterDir = '', surface = '', now = Date.now(), config = {} } = {}) {
  const s = cleanSurface(surface);
  const enabled = dailyPromptEnabled(config) && Boolean(s) && Boolean(characterDir);
  const day = localDayKey(now, config?.timezone || 'Asia/Shanghai');
  if (!enabled) return { enabled: false, due: false, day, surface: s, entry: null, reason: 'disabled' };
  const read = readDailyLedger(characterDir);
  if (!read.ok) return { enabled: true, due: true, day, surface: s, entry: null, reason: 'ledger-unreadable' };
  const entry = read.ledger.days?.[s] || null;
  const due = !entry || entry.day !== day;
  return { enabled: true, due, day, surface: s, entry: entry && entry.day === day ? entry : null, reason: due ? 'first-today' : 'already-today' };
}

/**
 * 记下“这个面今天已投完整手册”。写前备份旧账本，锁内重读合并，临时文件+rename 原子替换。
 * 只写元数据（不含正文/令牌/路径）。
 * 锁忙返回 {ok:false, code:'DAILY_LEDGER_BUSY'}（不记账、不备份、不抛异常）；其它失败返回 DAILY_LEDGER_WRITE。
 */
export function markDailyManual({ characterDir = '', surface = '', sessionId = '', hash = '', now = Date.now(), config = {} } = {}) {
  const s = cleanSurface(surface);
  const enabled = dailyPromptEnabled(config) && Boolean(s) && Boolean(characterDir);
  const day = localDayKey(now, config?.timezone || 'Asia/Shanghai');
  if (!enabled) return { ok: false, code: 'DAILY_DISABLED', day, surface: s };
  const file = dailyLedgerPath(characterDir);
  try {
    const result = withLedgerLock(file, () => {
      backupExisting(file);
      const current = readDailyLedger(characterDir);
      const ledger = current.ok ? current.ledger : sanitizeLedger(null);
      ledger.days[s] = {
        day,
        hash: String(hash || '').slice(0, 80),
        sessionId: String(sessionId || '').slice(0, 120),
        deliveredAt: new Date(now).toISOString(),
      };
      ledger.updatedAt = new Date(now).toISOString();
      ledger.version = DAILY_LEDGER_VERSION;
      atomicWrite(file, `${JSON.stringify(ledger)}\n`);
      return { ok: true, day, surface: s, entry: ledger.days[s] };
    });
    return result;
  } catch (error) {
    return { ok: false, code: error?.code === 'DAILY_LEDGER_BUSY' ? 'DAILY_LEDGER_BUSY' : 'DAILY_LEDGER_WRITE', error: String(error?.message ?? error), day, surface: s };
  }
}
