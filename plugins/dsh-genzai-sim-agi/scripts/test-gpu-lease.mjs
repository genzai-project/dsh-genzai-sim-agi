#!/usr/bin/env node
/**
 * test-gpu-lease.mjs —— P53-R11：显存租约纯逻辑 + 文件锁。
 *
 * 用临时目录 + 注入 now/pid/pidAlive/sleep；不碰真实 data/、不占真实显存、不拉起任何进程。
 * 钉住：acquire/release 校验、TTL、僵尸 pid 回收、优先级（voice > paint > llm）、同级 FIFO、
 *       等待上限、事件日志（含轮转）、开关关闭、lastOom。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createGpuLease, GPU_DEFAULT_TTL_MS, GPU_KIND_PRIORITY, GPU_LEASE_KINDS,
} from '../lib/gpu-lease.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-gpu-lease-'));
if (!tmpRoot.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${tmpRoot}`);

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const nowRef = { value: 1_000_000 };
// 每次 sleep 让假时间前进 10ms，等待上限才能到；同时让出事件循环。
const sleepTick = async () => {
  nowRef.value += 10;
  await new Promise((resolve) => setImmediate(resolve));
};
const alive = new Set([111, 222]);

function makeLease(extra = {}) {
  return createGpuLease({
    stateDir: path.join(tmpRoot, 'state'),
    logsDir: path.join(tmpRoot, 'video', 'logs'),
    now: () => nowRef.value,
    pid: 111,
    pidAlive: (value) => alive.has(Number(value)),
    sleep: sleepTick,
    pollMs: 1,
    getConfig: () => ({ video: { gpu: { lease: true } } }),
    maxEventBytes: 4096,
    ...extra,
  });
}

const lease = makeLease();

try {
  // 1) 默认优先级常量：voice > paint > llm/batch
  ok(GPU_LEASE_KINDS.join(',') === 'paint,llm,voice,batch', '租约类型白名单');
  ok(GPU_KIND_PRIORITY.voice > GPU_KIND_PRIORITY.paint && GPU_KIND_PRIORITY.paint > GPU_KIND_PRIORITY.llm, '优先级 voice > paint > llm');
  ok(GPU_KIND_PRIORITY.llm === GPU_KIND_PRIORITY.batch, 'llm 与 batch 同级');
  ok(GPU_DEFAULT_TTL_MS === 5 * 60 * 1000, 'TTL 默认 5 分钟');

  // 2) 申请 → 文件落盘 → 状态可见 → 事件
  const first = await lease.acquire({ kind: 'paint', ttlMs: 60_000, estMB: 4096, note: '测试画图' });
  ok(first.ok === true && first.lease?.kind === 'paint', 'paint 申请成功');
  const stateFile = path.join(tmpRoot, 'state', 'gpu-lease.json');
  ok(fs.existsSync(stateFile), 'gpu-lease.json 已落盘');
  const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  ok(onDisk.lease?.kind === 'paint' && onDisk.lease?.pid === 111, '状态文件字段');
  const status1 = await lease.status();
  ok(status1.available === true && status1.holder?.kind === 'paint' && status1.holder?.estMB === 4096, 'status 持有者');
  ok(status1.untilMs === nowRef.value + 60_000, 'status untilMs = at + ttl');
  const eventsAfterAcquire = lease.events(20);
  ok(eventsAfterAcquire.some((item) => item.type === 'acquire' && item.kind === 'paint'), 'acquire 事件');

  // 3) 未知类型 → 结构化错误
  const badKind = await lease.acquire({ kind: 'asr' });
  ok(badKind.ok === false && badKind.code === 'GPU_LEASE_KIND' && badKind.hint, '未知类型给 GPU_LEASE_KIND');

  // 4) 别人持租约 → 等待上限后 GPU_BUSY（带 holder）
  const busy = await lease.acquire({ kind: 'llm', waitMs: 20 });
  ok(busy.ok === false && busy.code === 'GPU_BUSY', '等不到回 GPU_BUSY');
  ok(busy.holder?.kind === 'paint' && busy.hint.includes('抢占'), 'GPU_BUSY 带 holder/hint');
  ok(lease.events(40).some((item) => item.type === 'wait'), 'wait 事件');
  ok(lease.events(40).some((item) => item.type === 'timeout'), 'timeout 事件');

  // 5) release 校验 pid/kind/id
  const wrongOwner = await lease.release({ ...first.lease, pid: 222 });
  ok(wrongOwner.ok === false && wrongOwner.code === 'GPU_LEASE_NOT_OWNER', 'pid 不对拒绝释放');
  const wrongKind = await lease.release({ ...first.lease, kind: 'llm' });
  ok(wrongKind.ok === false && wrongKind.code === 'GPU_LEASE_MISMATCH', 'kind 不对拒绝释放');
  const stale = await lease.release({ ...first.lease, id: 'gpu-nope' });
  ok(stale.ok === false && stale.code === 'GPU_LEASE_STALE', 'id 不对拒绝释放');
  const released = await lease.release(first.lease);
  ok(released.ok === true && released.released?.kind === 'paint', '正确释放');
  ok(fs.existsSync(stateFile) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).lease === null, '释放后状态清空');
  const noLease = await lease.release(first.lease);
  ok(noLease.ok === false && noLease.code === 'GPU_LEASE_NONE', '重复释放回 NONE');

  // 6) TTL 过期 → 自动回收
  const short = await lease.acquire({ kind: 'llm', ttlMs: 1000 });
  ok(short.ok === true, '短 TTL 申请');
  nowRef.value += 1001;
  const expired = await lease.status();
  ok(expired.available === false && expired.holder === null, 'TTL 过期自动回收');
  ok(lease.events(80).some((item) => item.type === 'reclaim' && item.reason === 'ttl'), 'reclaim(ttl) 事件');

  // 7) 僵尸：pid 不在了 → 自动回收
  const zombie = await lease.acquire({ kind: 'voice', ttlMs: 60_000, pid: 999 });
  ok(zombie.ok === true, '僵尸租约写入');
  const reclaimed = await lease.status();
  ok(reclaimed.available === false, 'pid 不在自动回收');
  ok(lease.events(100).some((item) => item.type === 'reclaim' && item.reason === 'pid'), 'reclaim(pid) 事件');

  // 8) 等待中的优先级：后到的 paint 抢在同级/低级之前（不抢占，只排队序）
  const holder = await lease.acquire({ kind: 'voice', ttlMs: 60_000 });
  ok(holder.ok === true, 'voice 持租约');
  const order = [];
  const llmWait = lease.acquire({ kind: 'llm', waitMs: 5000 }).then((r) => { if (r.ok) order.push('llm'); return r; });
  await new Promise((resolve) => setImmediate(resolve));
  const paintWait = lease.acquire({ kind: 'paint', waitMs: 5000 }).then((r) => { if (r.ok) order.push('paint'); return r; });
  await new Promise((resolve) => setImmediate(resolve));
  await lease.release(holder.lease);
  const paintGot = await paintWait;
  ok(paintGot.ok === true && paintGot.lease.kind === 'paint', '高优先级先拿');
  await lease.release(paintGot.lease);
  const llmGot = await llmWait;
  ok(llmGot.ok === true && llmGot.lease.kind === 'llm', '低优先级后拿');
  await lease.release(llmGot.lease);
  ok(order.join(',') === 'paint,llm', `优先级顺序，实际 ${order.join(',')}`);

  // 9) 同级 FIFO
  const hold2 = await lease.acquire({ kind: 'batch', ttlMs: 60_000 });
  const fifo = [];
  const a = lease.acquire({ kind: 'llm', waitMs: 5000 }).then((r) => { if (r.ok) fifo.push('a'); return r; });
  await new Promise((resolve) => setImmediate(resolve));
  const b = lease.acquire({ kind: 'llm', waitMs: 5000 }).then((r) => { if (r.ok) fifo.push('b'); return r; });
  await new Promise((resolve) => setImmediate(resolve));
  await lease.release(hold2.lease);
  const gotA = await a;
  await lease.release(gotA.lease);
  const gotB = await b;
  await lease.release(gotB.lease);
  ok(fifo.join(',') === 'a,b', `同级 FIFO，实际 ${fifo.join(',')}`);

  // 10) 开关关闭：直接放行（不占租约），status 标关
  const offLease = makeLease({ getConfig: () => ({ video: { gpu: { lease: false } } }) });
  const offAcquire = await offLease.acquire({ kind: 'paint', waitMs: 5000 });
  ok(offAcquire.ok === true && offAcquire.disabled === true && offAcquire.lease === null, '租约关闭直接放行');
  const offStatus = await offLease.status();
  ok(offStatus.enabled === false, 'status 显示关');

  // 11) oom/free 事件 + lastOom
  lease.record('oom', { kind: 'paint', code: 'PAINT_OOM', message: 'CUDA out of memory (测试)' });
  lease.record('free', { ok: true, ms: 12 });
  const withOom = await lease.status();
  ok(withOom.lastOom?.message.includes('CUDA out of memory'), 'status.lastOom');
  ok(lease.events(200).some((item) => item.type === 'oom') && lease.events(200).some((item) => item.type === 'free'), 'oom/free 事件');

  // 12) 事件轮转：小上限 + 多次写入 → 生成 .1
  const rotating = makeLease({ maxEventBytes: 160 });
  for (let i = 0; i < 8; i += 1) rotating.record('noise', { text: 'x'.repeat(120), i });
  const eventsFile = path.join(tmpRoot, 'video', 'logs', 'gpu-events.jsonl');
  ok(fs.existsSync(eventsFile) && fs.existsSync(`${eventsFile}.1`), '事件文件轮转出 .1');
  ok(fs.statSync(eventsFile).size <= 160 * 2, '事件文件有上限');

  // 13) releaseCurrent（页面「释放当前租约」）——force 释放
  const manual = await lease.acquire({ kind: 'paint', ttlMs: 60_000 });
  ok(manual.ok === true, '页面释放前申请');
  const current = await lease.releaseCurrent({ force: true });
  ok(current.ok === true && current.released?.kind === 'paint', 'releaseCurrent 真释放');
  ok((await lease.status()).available === false, 'releaseCurrent 后为空');

  // 14) 失败给 code/error/hint：租约文件被坏 JSON 占着时也不阻塞（fail-open / 可恢复）
  fs.writeFileSync(stateFile, '{broken', 'utf8');
  const dirty = await lease.acquire({ kind: 'batch', ttlMs: 60_000 });
  ok(dirty.ok === true && dirty.lease?.kind === 'batch', '坏状态文件可覆盖恢复');
  await lease.release(dirty.lease);
} finally {
  console.log(`将删除临时目录：${tmpRoot}`);
  assert.ok(tmpRoot.startsWith(path.join(os.tmpdir(), 'genzai-gpu-lease-')));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`✅ test-gpu-lease 通过（${pass} 项）`);
