/**
 * @file src/config-lock.js
 * @role 跨进程配置文件锁：桥接 / 插件 / MCP 同时「读-改-写」config 时只允许一个写者。
 * @exports lockPathFor, withConfigLock
 * @note 只在**写入**路径用；锁内再读一次文件，基于最新内容合并，避免把别人的新值覆盖回旧值。
 * @note 锁文件是 `<file>.lock`：独占创建（wx）+ 过期接管（进程崩溃残留不会永久卡住）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_MS = 15_000;
const DEFAULT_RETRY_MS = 25;

/** 同步小睡：配置写入都在启动/收尾/保存路径，忙等几十毫秒比改成异步便宜。 */
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

export function lockPathFor(file) {
  return `${path.resolve(file)}.lock`;
}

function lockAgeMs(lock) {
  try { return Date.now() - fs.statSync(lock).mtimeMs; } catch { return -1; }
}

/** 读出锁的持有者信息；读不到/坏 JSON 都返回 null（交给调用方保守处理）。 */
function readLockOwner(lock) {
  try {
    const value = JSON.parse(fs.readFileSync(lock, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * 锁文件是否仍是「我写的」。
 *
 * NF-3：持锁者 A 只是慢（> staleMs）时会被 B 接管；A 结束时若无条件 rm，
 * 删掉的是 **B 的锁**，C 随即获锁 → 互斥被破坏（Windows 上删别人持有的文件会成功）。
 * 所以释放前必须核对 pid + token，只删自己写的那一份。
 */
function ownsLock(lock, token) {
  const owner = readLockOwner(lock);
  if (!owner) return false;
  if (Number(owner.pid) !== process.pid) return false;
  if (owner.token && token && String(owner.token) !== String(token)) return false;
  return true;
}

/**
 * 在跨进程独占锁内执行同步函数。
 *
 * @template T
 * @param {string} file 被保护的目标文件（锁文件为 `<file>.lock`）
 * @param {() => T} fn 锁内要做的同步工作（读整份配置 → 改 → 原子写）
 * @param {{timeoutMs?:number, staleMs?:number, retryMs?:number}} [options]
 * @returns {T}
 * @throws {Error & {code:'CONFIG_LOCK_TIMEOUT'|'CONFIG_LOCK_FAILED'}}
 */
export function withConfigLock(file, fn, options = {}) {
  const target = path.resolve(file);
  const lock = lockPathFor(target);
  const timeoutMs = Math.max(0, Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const staleMs = Math.max(1_000, Number(options.staleMs ?? DEFAULT_STALE_MS));
  const retryMs = Math.max(5, Number(options.retryMs ?? DEFAULT_RETRY_MS));
  // 本次持有的唯一凭据：同 pid 重入/残留锁也能区分（token 只写在本进程创建的锁里）。
  const ownToken = crypto.randomBytes(8).toString('hex');
  let fd = null;
  const started = Date.now();
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
  } catch {}
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      break;
    } catch (error) {
      const code = String(error?.code ?? '');
      // Windows 上 `open(wx)` 可能返回瞬态 EPERM/EBUSY/ENOENT：文件处于
      // "delete pending"（上一个持锁者刚释放/被接管）或被杀软短暂占用。
      // 这些不是配置问题，应当在 timeoutMs 内重试；其余错误码才是真失败。
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOENT';
      if (code !== 'EEXIST' && !transient) {
        const wrapped = new Error(`创建配置锁失败：${path.basename(lock)}（${error?.message ?? error}）`);
        wrapped.code = 'CONFIG_LOCK_FAILED';
        wrapped.cause = error;
        throw wrapped;
      }
      // NF-3：超时检查必须在任何 age 分支之前 —— 否则 age<0（文件刚被释放/被接管）
      // 或删除失败时会紧循环，连 timeoutMs 都到不了。
      if (Date.now() - started >= timeoutMs) {
        const errorOut = new Error(`等待配置锁超时：${path.basename(lock)}（${timeoutMs}ms）`);
        errorOut.code = 'CONFIG_LOCK_TIMEOUT';
        throw errorOut;
      }
      if (code !== 'EEXIST') {
        // 瞬态错误：给系统一步（删除挂起/杀软句柄释放），别紧循环。
        sleepSync(retryMs);
        continue;
      }
      const age = lockAgeMs(lock);
      if (age < 0) {
        // 刚被别的进程释放/接管：给它一步，别紧循环。
        sleepSync(Math.min(retryMs, 5));
        continue;
      }
      if (age > staleMs) {
        // 上一任写者崩了（或只是慢）：接管。删除失败（被占用）就退避后重试。
        // 注意：这里删的是**过期锁**；持锁者稍后释放时会用 ownsLock 核对，不会误删接管者的锁。
        try { fs.rmSync(lock, { force: true }); } catch {}
        sleepSync(5);
        continue;
      }
      sleepSync(Math.min(retryMs, Math.max(5, timeoutMs - (Date.now() - started))));
    }
  }
  try {
    try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token: ownToken })); } catch {}
    return fn();
  } finally {
    // 只有真的拿到锁（fd 非空）才谈释放；超时/创建失败路径不碰别人的锁。
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try {
        if (ownsLock(lock, ownToken)) fs.rmSync(lock, { force: true });
      } catch {}
    }
  }
}
