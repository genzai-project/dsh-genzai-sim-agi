#!/usr/bin/env node
/**
 * 标签：gate（临时角色目录 + 临时 state；不碰真实 data/，不发 QQ、不启 DSH）
 *
 * P54-R2：有结果僵尸单回收（reclaimStaleRunning）。
 *
 * 钉住：
 *   · 只收 running + result 非空 + 无 reclaimedAt（幂等）+ idle ≥ 阈值；
 *   · idle 取 max(lastHeartbeatAt, updatedAt, createdAt)，坏时间/未来时间不动；
 *   · 阈值按 target 分（qq/bili 30 分钟、main 60、paint 90、work 默认 0=永不自动收）；
 *   · dry-run 只回 reclaimable 不写盘；ids/targets 过滤；
 *   · 回收只补状态，result/summary/artifacts 原样保留；写 reclaimedAt/By/Reason/ThresholdMs，
 *     transition by:'system'；审计落 command-reclaimed；
 *   · normalizeCommand 必须保留这四个回收字段（以前会丢）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  commandSummary, commandsPath, createCommand, readCommands,
  reclaimDecision, reclaimStaleRunning, reclaimThresholds,
} from '../src/subsystems/commands.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-command-reclaim-'));
const MIN = 60_000;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

/** 建一张单并直接改成 running（回收只关心 state/result/时间，不关心怎么到这一步）。 */
function seedRunning(goal, target = 'qq', { result = null, state = 'running' } = {}) {
  const created = createCommand(dir, { target, kind: 'task', goal }, { by: 'main', characterId: 'c1' });
  assert.equal(created.ok, true, `建单失败：${JSON.stringify(created)}`);
  patchItem(created.command.id, { state, ...(result ? { result } : {}) });
  return created.command.id;
}

function patchItem(id, patch) {
  const file = commandsPath(dir);
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  const item = store.items.find((entry) => entry.id === id);
  assert.ok(item, `找不到命令 ${id}`);
  Object.assign(item, patch);
  fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

function item(id) {
  return readCommands(dir).items.find((entry) => entry.id === id) ?? null;
}

function auditLines() {
  try {
    return fs.readFileSync(path.join(dir, 'subsystems', 'audit.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

const summary = { ok: true, summary: '结果必须保留', artifacts: ['out/a.png'] };
const reclaimer = (options = {}) => reclaimStaleRunning(dir, { now, apply: true, ...options });

try {
  // 0) 默认阈值常量
  const dflt = reclaimThresholds(null);
  ok(dflt.enabled === true && dflt.qqMs === 1800000 && dflt.biliMs === 1800000,
    '默认阈值：qq/bili 30 分钟');
  ok(dflt.mainMs === 3600000 && dflt.paintMs === 5400000, '默认阈值：main 60 分钟 / paint 90 分钟');
  ok(dflt.workMs === 0 && dflt.thresholdFor('work') === 0, 'work 默认 0 = 永不自动收');
  ok(dflt.intervalMs === 60000 && dflt.by === 'auto', '巡检间隔 60 秒 / 自动标记 auto');
  ok(reclaimThresholds({ subsystems: { commands: { reclaim: { qqMs: 1 } } } }).qqMs === 60000,
    '自定义阈值低于 1 分钟被钳到下限（60000）');
  ok(reclaimThresholds({ qqMs: 900000 }).qqMs === 900000, '直接传 reclaim 块也能读');

  // 1) 单个 QQ 单：有结果 + 空闲 40 分钟 → 收
  const qqOld = seedRunning('旧 QQ 单（有结果）', 'qq', { result: summary });
  patchItem(qqOld, { createdAt: iso(now - 50 * MIN), updatedAt: iso(now - 40 * MIN) });
  const first = reclaimer({ config: null });
  ok(first.ok === true && first.reclaimed >= 1, '有结果的僵尸单被回收', JSON.stringify(first));
  const qqAfter = item(qqOld);
  ok(qqAfter.state === 'done', '回收后状态是 done');
  ok(qqAfter.reclaimedBy === 'auto' && qqAfter.reclaimReason === 'stale-running-with-result',
    '写 reclaimedBy=auto / reclaimReason');
  ok(qqAfter.reclaimThresholdMs === 1800000, '写 reclaimThresholdMs=qq 阈值');
  ok(Boolean(qqAfter.reclaimedAt) && Math.abs(Date.parse(qqAfter.reclaimedAt) - now) < 2000,
    '写 reclaimedAt（本次 now）');
  ok(qqAfter.result?.summary === '结果必须保留' && qqAfter.result?.artifacts?.length === 1,
    'result/summary/artifacts 原样保留');
  const lastTransition = qqAfter.transitions[qqAfter.transitions.length - 1];
  ok(lastTransition.from === 'running' && lastTransition.to === 'done' && lastTransition.by === 'system',
    'transitions 追加 running→done by system');
  ok(/reclaimed: idle 40min/.test(lastTransition.note), 'transition note 写空闲时长', lastTransition.note);
  ok(qqAfter.goal === '旧 QQ 单（有结果）', 'goal 不动');
  const summaryRow = commandSummary(qqAfter);
  ok(summaryRow.reclaimed === true && summaryRow.reclaimThresholdMs === 1800000,
    'commandSummary 暴露 reclaimed/reclaimThresholdMs');

  // 2) 幂等：再跑一次不再收、文件不变
  const rawAfter = fs.readFileSync(commandsPath(dir), 'utf8');
  const again = reclaimer();
  ok(again.ok === true && again.reclaimed === 0, '第二次回收 0 条（幂等）');
  ok(fs.readFileSync(commandsPath(dir), 'utf8') === rawAfter, '幂等：命令表文件不变');
  ok(reclaimDecision({
    state: 'running', target: 'qq', result: summary,
    reclaimedAt: item(qqOld).reclaimedAt,
    createdAt: iso(now - 50 * MIN), updatedAt: iso(now - 40 * MIN),
  }, { now }).reason === 'already-reclaimed', '判定函数对已回收的单回 already-reclaimed');

  // 3) 没有结果 / 没到阈值 / 有心跳：都不动
  const noResult = seedRunning('没结果的 running 单');
  patchItem(noResult, { createdAt: iso(now - 50 * MIN), updatedAt: iso(now - 40 * MIN) });
  const fresh = seedRunning('刚写结果不到 10 分钟', 'qq', { result: summary });
  patchItem(fresh, { createdAt: iso(now - 50 * MIN), updatedAt: iso(now - 10 * MIN) });
  const heartbeatFresh = seedRunning('很老但有心跳', 'qq', { result: summary });
  patchItem(heartbeatFresh, {
    createdAt: iso(now - 50 * MIN),
    updatedAt: iso(now - 45 * MIN),
    lastHeartbeatAt: iso(now - 2 * MIN),
  });
  const guarded = reclaimer({ now: now + 1000 });
  ok(guarded.reclaimed === 0, '没结果/没到阈值/有心跳的单都不动', JSON.stringify(guarded.ids));
  ok(item(noResult).state === 'running', '没有 result 的 running 保持 running');
  ok(item(fresh).state === 'running', '没到阈值保持 running');
  ok(item(heartbeatFresh).state === 'running', '心跳比 updatedAt 新时保持 running');

  // 4) 坏时间 / 未来时间
  const badTime = seedRunning('坏时间单', 'qq', { result: summary });
  patchItem(badTime, { createdAt: 'not-a-date', updatedAt: 'also-bad', lastHeartbeatAt: 'bad-heartbeat' });
  ok(reclaimDecision(item(badTime), { now }).reason === 'bad-time', '三个时间都坏 → bad-time 不动');
  ok(reclaimDecision({ ...item(badTime), createdAt: '' }, { now }).reason === 'bad-time',
    '连 createdAt 都没有 → 不动（无法确认年纪）');
  const badUpdated = seedRunning('只有 updatedAt 坏', 'qq', { result: summary });
  patchItem(badUpdated, { createdAt: iso(now - 50 * MIN), updatedAt: 'not-a-date' });
  ok(reclaimDecision(item(badUpdated), { now }).reason === 'reclaimable',
    '坏时间被忽略：剩下的 createdAt 够老就按它算');
  const future = seedRunning('未来时间单', 'qq', { result: summary });
  patchItem(future, { createdAt: iso(now + 10 * MIN), updatedAt: iso(now + 10 * MIN) });
  ok(reclaimDecision(item(future), { now }).reclaimable === false, '未来时间不回收');

  // 5) work：默认 0 永不自动收；显式配阈值后才收
  const workOld = seedRunning('很老的工作单', 'work', { result: { ok: true, summary: '做完了' } });
  patchItem(workOld, { createdAt: iso(now - 10 * 60 * MIN), updatedAt: iso(now - 9 * 60 * MIN) });
  const workOff = reclaimer();
  ok(!workOff.ids.includes(workOld) && item(workOld).state === 'running', 'work 默认不自动收（阈值 0）');
  ok(reclaimDecision(item(workOld), { now }).reason === 'threshold-off', 'work 判定回 threshold-off');
  const workOn = reclaimer({ config: { subsystems: { commands: { reclaim: { workMs: 1200000 } } } } });
  ok(workOn.ids.includes(workOld) && item(workOld).state === 'done', '显式配 workMs 后才收工作单');
  ok(item(workOld).reclaimedBy === 'auto', '手动阈值下仍标 auto（自动路径）');

  // 6) 分 target 阈值：paint 60 分钟不够、100 分钟够；main 30 分钟不够
  const paint60 = seedRunning('画画 60 分钟', 'paint', { result: summary });
  patchItem(paint60, { createdAt: iso(now - 120 * MIN), updatedAt: iso(now - 60 * MIN) });
  const main30 = seedRunning('主循环 30 分钟', 'main', { result: summary });
  patchItem(main30, { createdAt: iso(now - 120 * MIN), updatedAt: iso(now - 30 * MIN) });
  const byTarget = reclaimer();
  ok(!byTarget.ids.includes(paint60), 'paint 阈值 90 分钟：60 分钟不收');
  ok(!byTarget.ids.includes(main30), 'main 阈值 60 分钟：30 分钟不收');
  patchItem(paint60, { createdAt: iso(now - 200 * MIN), updatedAt: iso(now - 100 * MIN) });
  const paintNow = reclaimer();
  ok(paintNow.ids.includes(paint60), 'paint 空闲 100 分钟 → 收');
  ok(paintNow.reclaimable.find((row) => row.id === paint60)?.thresholdMs === 5400000,
    'reclaimable 行带 thresholdMs');

  // 7) dry-run：只回 reclaimable，不写盘
  const dryTarget = seedRunning('dry-run 目标单', 'qq', { result: summary });
  patchItem(dryTarget, { createdAt: iso(now - 60 * MIN), updatedAt: iso(now - 40 * MIN) });
  const rawBeforeDry = fs.readFileSync(commandsPath(dir), 'utf8');
  const dry = reclaimStaleRunning(dir, { now, apply: false });
  ok(dry.ok === true && dry.reclaimed === 0 && dry.dryRun === true, 'dry-run 不回收');
  ok(dry.reclaimable.some((row) => row.id === dryTarget), 'dry-run 回 reclaimable 列表');
  ok(fs.readFileSync(commandsPath(dir), 'utf8') === rawBeforeDry, 'dry-run 不写命令表');
  ok(item(dryTarget).state === 'running', 'dry-run 后目标仍是 running');

  // 8) ids / targets 过滤
  const onlyOne = reclaimStaleRunning(dir, { now, ids: [dryTarget] });
  ok(onlyOne.ids.includes(dryTarget) && item(dryTarget).state === 'done', 'ids 过滤只收指定单');
  const other = seedRunning('只收 qq 的单', 'qq', { result: summary });
  patchItem(other, { createdAt: iso(now - 60 * MIN), updatedAt: iso(now - 40 * MIN) });
  const onlyBili = reclaimStaleRunning(dir, { now, targets: ['bili'] });
  ok(onlyBili.reclaimed === 0 && item(other).state === 'running', 'targets 过滤只处理指定 target');
  const skipCount = reclaimStaleRunning(dir, { now, ids: ['cmd-not-exist'] });
  ok(skipCount.ok === true && skipCount.reclaimed === 0 && skipCount.skipped >= 1,
    '不存在的 id 只算 skipped，不报错');

  // 9) enabled=false 全关
  const off = reclaimStaleRunning(dir, { now, config: { subsystems: { commands: { reclaim: { enabled: false } } } } });
  ok(off.reclaimed === 0 && item(other).state === 'running', 'enabled=false 时一条都不收');

  // 10) 手动入口标 owner
  const ownerTarget = seedRunning('主人手动收', 'qq', { result: summary });
  patchItem(ownerTarget, { createdAt: iso(now - 60 * MIN), updatedAt: iso(now - 40 * MIN) });
  const ownerRun = reclaimStaleRunning(dir, { now, ids: [ownerTarget], by: 'owner' });
  ok(ownerRun.reclaimed === 1 && item(ownerTarget).reclaimedBy === 'owner', 'by=owner 写 reclaimedBy=owner');

  // 11) 审计
  const audits = auditLines().filter((line) => line.action === 'command-reclaimed');
  ok(audits.length >= 4, `审计 command-reclaimed 有记录（${audits.length}）`);
  const audit = audits.find((line) => line.commandId === qqOld);
  ok(Boolean(audit) && audit.by === 'auto' && audit.target === 'qq', '审计带 action/by/target');
  ok(audit.idleMs >= audit.thresholdMs && audit.thresholdMs === 1800000, '审计带 idleMs/thresholdMs');

  // 12) 非 running 状态不动；无角色报 code 不抛
  for (const state of ['done', 'failed', 'cancelled', 'planned', 'draft']) {
    const id = seedRunning(`非 running:${state}`, 'qq', { result: summary, state });
    patchItem(id, { createdAt: iso(now - 90 * MIN), updatedAt: iso(now - 90 * MIN) });
    reclaimStaleRunning(dir, { now });
    ok(item(id).state === state, `${state} 状态不被回收改动`);
  }
  const noCharacter = reclaimStaleRunning('', { now });
  ok(noCharacter.ok === false && noCharacter.code === 'COMMAND_NO_CHARACTER',
    '没有角色给 COMMAND_NO_CHARACTER，不 throw');

  // 13) 回收字段经 normalizeCommand 读回后仍在（以前会丢）
  const reloaded = item(qqOld);
  ok(reloaded.reclaimedAt === qqAfter.reclaimedAt && reloaded.reclaimedBy === 'auto'
    && reloaded.reclaimReason === 'stale-running-with-result'
    && reloaded.reclaimThresholdMs === 1800000, '四个回收字段读回后仍保留');
} finally {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

if (process.exitCode) {
  console.error(`\n❌ test-command-reclaim 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-command-reclaim 通过（${checks} 项检查）`);
