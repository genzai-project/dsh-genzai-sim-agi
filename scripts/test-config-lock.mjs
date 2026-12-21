// M-2 / NF-3 回归：跨进程配置文件锁。
//
// 为什么要门禁：桥接、插件宿主、两个 MCP 会同时「读整份 config → 改一个键 → 原子写」。
// 没有锁时，后写的进程拿着旧快照，会把别人刚写的 token/白名单覆盖回旧值。
//
// NF-3 补的竞态：持锁者 A 只是慢（> staleMs）时 B 接管；A 结束时**不能删掉 B 的锁**，
// 否则 C 会立刻拿到锁，互斥被破坏。锁文件里因此带 pid + token，释放前必须核对。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { withConfigLock, lockPathFor } from '../src/config-lock.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-config-lock-'));
const target = path.join(tmp, 'config.json');
const counterFile = path.join(tmp, 'counter.txt');
fs.writeFileSync(counterFile, '0', 'utf8');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitForFile = async (file, timeoutMs = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(file)) return true;
    await sleep(10);
  }
  return false;
};
const runChild = (code, env) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  child.on('error', reject);
  child.on('exit', (status) => resolve(status));
});

try {
  const moduleUrl = pathToFileURL(path.resolve('src/config-lock.js')).href;

  // 1) 两个子进程各做 5 次「读-睡-写」；有锁时最终必须是 10，无锁通常只剩 5~6。
  const counterCode = `
import fs from 'node:fs';
import { withConfigLock } from ${JSON.stringify(moduleUrl)};
const target = process.env.GENZAI_LOCK_TARGET;
const counterFile = process.env.GENZAI_LOCK_COUNTER;
for (let i = 0; i < 5; i += 1) {
  withConfigLock(target, () => {
    const n = Number(fs.readFileSync(counterFile, 'utf8')) || 0;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(counterFile, String(n + 1));
  });
}
`;
  await Promise.all([
    runChild(counterCode, { GENZAI_LOCK_TARGET: target, GENZAI_LOCK_COUNTER: counterFile }),
    runChild(counterCode, { GENZAI_LOCK_TARGET: target, GENZAI_LOCK_COUNTER: counterFile }),
  ]);
  assert.equal(Number(fs.readFileSync(counterFile, 'utf8')), 10, '两个进程的 10 次自增都必须落盘（锁内重读）');

  // 2) 锁在函数结束后必须释放（含抛错路径）。
  assert.equal(fs.existsSync(lockPathFor(target)), false, '正常结束后不应留下锁文件');
  assert.throws(() => withConfigLock(target, () => { throw new Error('boom'); }), /boom/);
  assert.equal(fs.existsSync(lockPathFor(target)), false, '函数抛错也必须释放锁');

  // 3) 崩溃残留：超过 staleMs 的锁可被接管。
  const staleLock = lockPathFor(target);
  fs.writeFileSync(staleLock, JSON.stringify({ pid: 999999, at: Date.now() - 60_000 }));
  const past = new Date(Date.now() - 20_000);
  fs.utimesSync(staleLock, past, past);
  assert.equal(withConfigLock(target, () => 'taken', { timeoutMs: 500, staleMs: 5_000 }), 'taken');
  assert.equal(fs.existsSync(staleLock), false, '接管后应清掉残留锁');

  // 4) 活锁：超时必须给出稳定错误码，而不是无限等（NF-3：超时检查必须在 age 分支之前）。
  fs.writeFileSync(staleLock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  assert.throws(
    () => withConfigLock(target, () => 'never', { timeoutMs: 120, staleMs: 10_000, retryMs: 20 }),
    (error) => error?.code === 'CONFIG_LOCK_TIMEOUT',
  );
  fs.rmSync(staleLock, { force: true });

  // 5) NF-3 竞态：A 持锁超过 staleMs → B 接管；A 释放时不得删掉 B 的锁。
  {
    const lock = lockPathFor(target);
    const aMarker = path.join(tmp, 'holder-a.json');
    const bMarker = path.join(tmp, 'holder-b.json');
    const holderCode = (markerFile, holdMs, waitFor) => `
import fs from 'node:fs';
import { withConfigLock } from ${JSON.stringify(moduleUrl)};
const marker = ${JSON.stringify(markerFile)};
${waitFor ? `const waitFor = ${JSON.stringify(waitFor)}; const start = Date.now();
while (!fs.existsSync(waitFor) && Date.now() - start < 4000) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);` : ''}
withConfigLock(process.env.GENZAI_LOCK_TARGET, () => {
  fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});
}, { timeoutMs: 8000, staleMs: 150, retryMs: 10 });
`;
    const aExit = runChild(holderCode(aMarker, 1200, null), { GENZAI_LOCK_TARGET: target });
    assert.equal(await waitForFile(aMarker), true, 'A 必须先拿到锁并留下标记');
    const bExit = runChild(holderCode(bMarker, 1500, aMarker), { GENZAI_LOCK_TARGET: target });
    assert.equal(await waitForFile(bMarker), true, 'B 应能在 A 超过 staleMs 后接管锁');
    const bPid = JSON.parse(fs.readFileSync(bMarker, 'utf8')).pid;
    assert.equal(await aExit, 0, 'A 正常退出');
    // A 已经结束：它的 finally 读到的应是 B 的锁，绝不能删除。
    assert.equal(fs.existsSync(lock), true, 'A 退出后 B 的锁必须仍在（A 不得删除别人的锁）');
    const owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
    assert.equal(owner.pid, bPid, '锁的持有者必须仍是 B');
    assert.equal(await bExit, 0, 'B 正常退出');
    assert.equal(fs.existsSync(lock), false, 'B 释放自己的锁后不得残留');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('config-lock tests OK');
