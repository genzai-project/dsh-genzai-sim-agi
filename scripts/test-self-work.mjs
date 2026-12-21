#!/usr/bin/env node
// @domain main
/**
 * 标签：gate（临时角色目录 + 假 sessionController / 假 tokenBudget；不写真实数据、不启服务）
 *
 * P62-R12：自选任务（她给自己排活）+ 本地创作出口 + 早上汇报。钉住：
 *   1. 默认关：配置缺省 enabled=false；关着时排期返回 off、不建队列文件、不写盘；
 *   2. 队列/排期纯逻辑：种类白名单、at 解析（ISO/HH:MM/+30m）、预算夹取、
 *      dueTaskOf/nextDueAt、窗口预算（件数/分钟/GPU）、冷却、睡着 defer；
 *   3. 失败最多重试一次：第一次失败回 pending（10 分钟后），第二次标 failed；
 *   4. 产物路径只收相对路径；日志不写绝对路径/令牌；
 *   5. 硬白名单（宿主层）：自选回合只有 home_memory_deep / home_inner_state /
 *      home_console_say / home_command(target=paint) / home_subsystem(wait/self-task/sleep/wake)；
 *      对外发送、改配置、删文件、读密钥、web、office、home_work_fs 一律拒；标记清掉后恢复；
 *   6. 睡着不硬叫醒：maybeSelfWork 记 self-work-deferred-sleep、不投 prompt、不入槽；
 *   7. 早上汇报：reportHour 之前不出、当天只报一次、无记录不报；只进控制台 + 手机出口（无 QQ）；
 *   8. 自选唤醒用 `self` 理由（在主动集合里），提示词块 ≤400 字且带白名单/禁止事项。
 */
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}
function eq(actual, expected, label) {
  ok(actual === expected, label, `（实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}）`);
}

// 临时数据根：self-work-active 的标记文件落在 <数据根>/state，测试绝不能写真实 data/。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-self-work-'));
if (!tmp.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${tmp}`);
process.env.GENZAI_DATA_HOME = path.join(tmp, 'datahome');

const {
  SELF_WORK_KINDS, SELF_WORK_PAINT_KINDS, DEFAULT_SELF_WORK_CONFIG, SELF_WORK_LIMITS,
  normalizeSelfWorkConfig, localDayOf, windowOf, parseDueAt, normalizeSelfWorkTask,
  normalizeSelfWorkDoc, planSelfWork, applySelfWorkWake, settleSelfWorkTask, releaseSelfWorkTask,
  noteSelfWorkDefer, noteSelfWorkBudget, parseSelfWorkCompletion, selfWorkPromptBlock,
  selfWorkReport, markSelfWorkReported, selfWorkStatusSummary, emptySelfWorkDoc,
} = await import(pathToFileURL(path.join(root, 'src/subsystems/self-work.js')).href);
const store = await import(pathToFileURL(path.join(root, 'src/subsystems/self-work-store.js')).href);
const activeGate = await import(pathToFileURL(path.join(root, 'src/subsystems/self-work-active.js')).href);
const toolScope = await import(pathToFileURL(path.join(root, 'src/tool-scope.js')).href);
const { apply: applyGuard } = await import(pathToFileURL(path.join(root, 'plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs')).href);
const { PROACTIVE_WAKE_REASONS } = await import(pathToFileURL(path.join(root, 'src/subsystems/energy.js')).href);

const NOW = 1796912400000; // 2026-12-10 21:00 +08:00 附近（固定值，只用来算窗口/日期）
const P = 'mcp__genzai__';

try {
  // ── 1) 配置默认值/归一 ─────────────────────────────────────────────────────
  eq(DEFAULT_SELF_WORK_CONFIG.enabled, false, '默认关：enabled=false');
  eq(DEFAULT_SELF_WORK_CONFIG.maxTasksPerWindow, 3, '默认每窗口 3 件');
  eq(DEFAULT_SELF_WORK_CONFIG.maxMinutesPerWindow, 30, '默认每窗口 30 分钟');
  eq(DEFAULT_SELF_WORK_CONFIG.gpuMinutesPerWindow, 20, '默认每窗口 GPU 20 分钟');
  eq(DEFAULT_SELF_WORK_CONFIG.reportHour, 8, '默认早上 8 点汇报');
  eq(DEFAULT_SELF_WORK_CONFIG.allowedKinds.join(','), 'memory,diary,topic,paint,video,music', '默认种类白名单 6 种');
  eq(SELF_WORK_KINDS.join(','), 'memory,diary,topic,paint,video,music', '种类白名单常量');
  eq(SELF_WORK_PAINT_KINDS.join(','), 'paint,video,music', '本地创作三种');
  eq(normalizeSelfWorkConfig({}).enabled, false, '缺配置 → 关');
  const cfg = normalizeSelfWorkConfig({
    enabled: true, maxTasksPerWindow: 2, maxMinutesPerWindow: 45, gpuMinutesPerWindow: 10,
    reportHour: 7, allowedKinds: ['diary', 'paint', 'hack'], windowMinutes: 60,
  });
  eq(cfg.allowedKinds.join(','), 'diary,paint', '白名单外种类被丢掉');
  eq(cfg.maxTasksPerWindow, 2, '件数归一');
  eq(normalizeSelfWorkConfig({ maxTasksPerWindow: 999 }).maxTasksPerWindow, 20, '件数上限夹取');
  eq(normalizeSelfWorkConfig({ reportHour: 25 }).reportHour, 23, '汇报小时夹取');
  eq(normalizeSelfWorkConfig({ allowedKinds: ['hack'] }).allowedKinds.length, 6, '全非法 → 回默认白名单');

  // ── 2) 时间解析 / 窗口 ────────────────────────────────────────────────────
  const iso = '2026-12-11T07:30:00+08:00';
  eq(parseDueAt(iso, NOW), Date.parse(iso), 'ISO 解析');
  eq(parseDueAt('+30m', NOW), NOW + 30 * 60_000, '+30m 解析');
  eq(parseDueAt('+2h', NOW), NOW + 2 * 3600_000, '+2h 解析');
  const hhmm = parseDueAt('23:59', NOW);
  ok(hhmm > NOW && hhmm - NOW <= 24 * 3600_000, 'HH:MM 排到最近一次未来时刻', String(hhmm));
  eq(parseDueAt('乱写', NOW), 0, '解析不了 → 0');
  eq(parseDueAt('25:00', NOW), 0, '非法 HH:MM → 0');
  const win = windowOf(NOW, 180);
  ok(win.key.includes('#') && win.end - win.start === 180 * 60_000, '窗口 key + 长度');
  eq(windowOf(win.start, 180).key, win.key, '窗口起点属于同一窗口');
  eq(windowOf(win.end, 180).key === win.key, false, '窗口终点属于下一窗口');
  eq(localDayOf(NOW).length, 10, '本地日期 yyyy-mm-dd');

  // ── 3) 任务校验：关/白名单/时间/预算 ──────────────────────────────────────
  const offTask = normalizeSelfWorkTask({ kind: 'diary', at: '+10m' }, DEFAULT_SELF_WORK_CONFIG, NOW);
  ok(offTask.ok === false && offTask.code === 'SELF_WORK_DISABLED', '关了就不给排');
  const badKind = normalizeSelfWorkTask({ kind: 'hack', at: '+10m' }, cfg, NOW);
  ok(badKind.ok === false && badKind.code === 'SELF_WORK_KIND', '白名单外种类拒');
  const kindDisabled = normalizeSelfWorkTask({ kind: 'music', at: '+10m' }, cfg, NOW);
  ok(kindDisabled.ok === false && kindDisabled.code === 'SELF_WORK_KIND_DISABLED', '没开的种类拒');
  const badAt = normalizeSelfWorkTask({ kind: 'diary', at: '乱写' }, cfg, NOW);
  ok(badAt.ok === false && badAt.code === 'SELF_WORK_AT', '时间看不懂拒');
  const okTask = normalizeSelfWorkTask({ kind: 'diary', at: '+10m', note: '写两句\n带换行', budgetMinutes: 500 }, cfg, NOW);
  ok(okTask.ok === true, '合法任务通过');
  eq(okTask.task.budgetMinutes, SELF_WORK_LIMITS.maxBudgetMinutes, '预算夹到上限');
  ok(!okTask.task.note.includes('\n'), '备注里控制字符被清');
  eq(okTask.task.status, 'pending', '新任务 pending');
  ok(okTask.task.dueAt > NOW, 'dueAt 在未来');
  const noAt = normalizeSelfWorkTask({ kind: 'diary' }, cfg, NOW);
  ok(noAt.ok === false && noAt.code === 'SELF_WORK_AT', '没写时间拒（要求明确排期）');

  // ── 4) 排期判定 ─────────────────────────────────────────────────────────
  const taskNo = normalizeSelfWorkTask({ kind: 'diary', at: new Date(NOW - 60_000).toISOString(), budgetMinutes: 12 }, cfg, NOW).task;
  const docBase = { ...emptySelfWorkDoc('char-sw'), tasks: [taskNo] };
  eq(planSelfWork({ doc: docBase, config: DEFAULT_SELF_WORK_CONFIG, now: NOW }).action, 'off', '默认关 → off');
  const planIdle = planSelfWork({ doc: { ...emptySelfWorkDoc('c'), tasks: [] }, config: cfg, now: NOW });
  eq(planIdle.action, 'idle', '没有活 → idle');
  const planSleep = planSelfWork({ doc: docBase, config: cfg, now: NOW, sleeping: true });
  ok(planSleep.action === 'defer-sleep' && planSleep.reason === 'sleep', '睡着 → defer-sleep（不硬叫醒）');
  const planWake = planSelfWork({ doc: docBase, config: cfg, now: NOW });
  ok(planWake.action === 'wake' && planWake.task.id === taskNo.id, '到点且醒着 → wake');
  eq(planWake.gpuCost, 0, '非创作任务不占 GPU 分钟');
  const paintTask = normalizeSelfWorkTask({ kind: 'paint', at: new Date(NOW - 60_000).toISOString(), budgetMinutes: 15 }, cfg, NOW).task;
  const planPaint = planSelfWork({ doc: { ...emptySelfWorkDoc('c'), tasks: [paintTask] }, config: cfg, now: NOW });
  eq(planPaint.gpuCost, 15, '画画任务记 GPU 分钟');
  const gpuBlocked = planSelfWork({
    doc: { ...emptySelfWorkDoc('c'), tasks: [paintTask], window: { key: planPaint.usage.key, tasks: 0, minutes: 0, gpuMinutes: 10 } },
    config: cfg, now: NOW,
  });
  ok(gpuBlocked.action === 'budget' && gpuBlocked.reason === 'gpu', 'GPU 分钟到顶 → budget/gpu', JSON.stringify(gpuBlocked));
  const tasksBlocked = planSelfWork({
    doc: { ...emptySelfWorkDoc('c'), tasks: [taskNo], window: { key: planWake.usage.key, tasks: 2, minutes: 0, gpuMinutes: 0 } },
    config: cfg, now: NOW,
  });
  ok(tasksBlocked.action === 'budget' && tasksBlocked.reason === 'tasks', '件数到顶 → budget/tasks');
  const minutesBlocked = planSelfWork({
    doc: { ...emptySelfWorkDoc('c'), tasks: [taskNo], window: { key: planWake.usage.key, tasks: 0, minutes: 45, gpuMinutes: 0 } },
    config: cfg, now: NOW,
  });
  ok(minutesBlocked.action === 'budget' && minutesBlocked.reason === 'minutes', '分钟到顶 → budget/minutes');
  // 窗口换了：计数归零（不会被上一窗口的用量卡死）。
  const nextWinDoc = { ...emptySelfWorkDoc('c'), tasks: [taskNo], window: { key: windowOf(NOW - 10 * 3600_000, 60).key, tasks: 9, minutes: 999, gpuMinutes: 999 } };
  eq(planSelfWork({ doc: nextWinDoc, config: cfg, now: NOW }).action, 'wake', '上个窗口用满不影响新窗口');
  // 冷却：同一窗口刚叫过，60 秒内不再叫。
  const woke = applySelfWorkWake(docBase, planWake, NOW);
  eq(woke.task.status, 'woke', '唤醒后任务转 woke');
  eq(woke.doc.window.activeTaskId, taskNo.id, '窗口记 activeTaskId');
  const cooled = planSelfWork({ doc: woke.doc, config: cfg, now: NOW + 1000 });
  eq(cooled.action, 'idle', '任务已 woke 不再重复到点（同一任务只叫一次）');
  const task2 = normalizeSelfWorkTask({ kind: 'diary', at: new Date(NOW - 60_000).toISOString(), budgetMinutes: 5 }, cfg, NOW).task;
  ok(Boolean(task2), '第二个任务也建好');
  const cooled2 = planSelfWork({ doc: { ...woke.doc, tasks: [...woke.doc.tasks, task2] }, config: cfg, now: NOW + 1000 });
  eq(cooled2.action, 'cooldown', '60 秒内不重复叫醒');
  // 到点任务按 dueAt 升序取第一个。
  const docOrder = { ...emptySelfWorkDoc('c'), tasks: [{ ...task2, dueAt: NOW - 1000 }, { ...taskNo, id: 'later', dueAt: NOW - 5000 }] };
  eq(planSelfWork({ doc: docOrder, config: cfg, now: NOW }).task.id, 'later', '先做更早到点的');
  eq(noteSelfWorkDefer(docBase, taskNo.id, NOW).audit, true, '第一次 defer 记审计');
  eq(noteSelfWorkDefer(noteSelfWorkDefer(docBase, taskNo.id, NOW).doc, taskNo.id, NOW + 1000).audit, false, '半小时内 defer 不重复记');
  eq(noteSelfWorkBudget(noteSelfWorkBudget(docBase, NOW).doc, NOW + 1000).audit, false, '预算审计 5 分钟内不重复');

  // ── 5) 失败最多重试一次 / 收尾 ──────────────────────────────────────────
  const settled1 = settleSelfWorkTask(woke.doc, { taskId: taskNo.id, ok: false, result: '没做成', now: NOW + 2000 });
  ok(settled1.task.status === 'pending' && settled1.task.attempts === 1, '第一次失败 → pending + attempts=1');
  ok(settled1.task.dueAt === NOW + 2000 + SELF_WORK_LIMITS.retryDelayMs, '第一次失败 10 分钟后重试');
  const settled2 = settleSelfWorkTask(settled1.doc, { taskId: taskNo.id, ok: false, result: '又没做成', now: NOW + 3000 });
  eq(settled2.task.status, 'failed', '第二次失败 → failed（不再重试）');
  ok(settled2.doc.tasks.find((item) => item.id === taskNo.id).status === 'failed', 'failed 落盘在文档里');
  const released = releaseSelfWorkTask(woke.doc, taskNo.id, NOW + 2000);
  eq(released.doc.tasks.find((item) => item.id === taskNo.id).status, 'pending', '回合正常收尾但没交付 → 回 pending');
  eq(released.doc.tasks.find((item) => item.id === taskNo.id).attempts, 0, '没交付不算失败次数');
  const done = settleSelfWorkTask(woke.doc, { ok: true, result: '写完一段', artifact: 'chengping/GENZAI/2026-12-10/a.png', now: NOW + 2000 });
  ok(done.task.status === 'done' && done.task.artifact === 'chengping/GENZAI/2026-12-10/a.png', '收尾记结果 + 相对产物路径');
  const absDone = settleSelfWorkTask(woke.doc, { ok: true, result: 'x', artifact: 'D:\\secret\\a.png', now: NOW + 2000 });
  eq(absDone.task.artifact, '', '绝对路径产物被丢弃');
  const comp = parseSelfWorkCompletion({ status: 'done', result: '好', artifact: 'chengping/GENZAI/x.png' });
  ok(comp.ok === true && comp.status === 'done', '收尾入参解析');
  const compBad = parseSelfWorkCompletion({ status: 'done', artifact: '/etc/passwd' });
  ok(compBad.ok === false && compBad.code === 'SELF_WORK_ARTIFACT', '收尾绝对路径拒');
  ok(parseSelfWorkCompletion({ status: 'whatever' }).code === 'SELF_WORK_STATUS', '收尾非法状态拒');

  // ── 6) 提示词块 ─────────────────────────────────────────────────────────
  const block = selfWorkPromptBlock({ task: taskNo, config: cfg, usage: planWake.usage });
  ok(block.length <= 400, '自选提示块 ≤400 字', String(block.length));
  ok(block.includes('【自选任务】') && block.includes('白名单') && block.includes('home_subsystem(action="wait")'), '提示块带由头/白名单/收工方式');
  ok(block.includes('不对外发 QQ') && block.includes('不读密钥'), '提示块写禁止事项');
  ok(!/[A-Za-z]:\\|token=.{8,}/.test(block), '提示块不含路径/令牌');
  eq(selfWorkPromptBlock({ task: null }), '', '没任务就没有提示块');

  // ── 7) 早上汇报（纯逻辑）────────────────────────────────────────────────
  const offReport = selfWorkReport({ doc: docBase, logEntries: [], config: DEFAULT_SELF_WORK_CONFIG, now: NOW });
  eq(offReport.due, false, '默认关不汇报');
  const morningDoc = { ...emptySelfWorkDoc('c') };
  const earlyCfg = normalizeSelfWorkConfig({ enabled: true, reportHour: 23 });
  eq(selfWorkReport({ doc: morningDoc, logEntries: [], config: earlyCfg, now: NOW }).reason, 'before-hour', 'reportHour 之前不出');
  const entries = [
    { atMs: NOW - 3600_000, action: 'done', kind: 'diary', result: '写完一篇' },
    { atMs: NOW - 1800_000, action: 'failed', kind: 'paint', result: '显存不够' },
    { atMs: NOW - 100, action: 'queued', kind: 'memory' },
  ];
  const report = selfWorkReport({ doc: morningDoc, logEntries: entries, config: cfg, now: NOW });
  ok(report.due === true && report.count === 2, '到点 + 有记录 → 出汇报（queued 不算）', JSON.stringify(report));
  ok(report.text.includes('【早报】') && report.text.includes('写日记') && report.text.includes('本地画画'), '汇报文本带种类与结果');
  ok(!report.text.includes('显存不够'.repeat(3)), '汇报不重复拼接');
  const emptyReport = selfWorkReport({ doc: morningDoc, logEntries: [{ atMs: NOW - 100, action: 'queued' }], config: cfg, now: NOW });
  ok(emptyReport.due === false && emptyReport.reason === 'empty', '没有做成的记录不汇报');
  const reportedDoc = markSelfWorkReported(morningDoc, NOW);
  eq(selfWorkReport({ doc: reportedDoc, logEntries: entries, config: cfg, now: NOW + 1000 }).reason, 'reported', '当天只报一次');
  const nextDayEntries = [{ atMs: NOW + 86_400_000 - 3600_000, action: 'done', kind: 'diary', result: '第二天' }];
  eq(selfWorkReport({ doc: reportedDoc, logEntries: nextDayEntries, config: cfg, now: NOW + 86_400_000 }).due, true, '第二天又能报');

  // ── 8) 存储：队列/日志（临时角色目录；默认关不建目录）─────────────────────
  const charDir = path.join(tmp, 'characters', 'char-sw');
  const emptyDoc = store.readSelfWork(charDir, { characterId: 'char-sw' });
  eq(emptyDoc.tasks.length, 0, '读不到文件 → 空队列');
  ok(!fs.existsSync(path.join(charDir, 'subsystems', 'self-work.json')), '默认关读一次不建队列文件');
  const patchedDoc = store.patchSelfWork(charDir, 'char-sw', (doc) => {
    doc.tasks = [taskNo];
    return doc;
  });
  eq(patchedDoc.tasks.length, 1, '写队列');
  ok(fs.existsSync(path.join(charDir, 'subsystems', 'self-work.json')), '队列文件已建');
  const reread = store.readSelfWork(charDir, { characterId: 'char-sw' });
  eq(reread.tasks[0].id, taskNo.id, '队列读回一致');
  store.appendSelfWorkLog(charDir, { atMs: NOW, action: 'done', id: taskNo.id, kind: 'diary', result: '写完', artifact: 'chengping/GENZAI/a.png' });
  store.appendSelfWorkLog(charDir, { atMs: NOW + 1, action: 'failed', id: 'x', kind: 'paint', result: '糟了', artifact: 'D:\\secret\\a.png' });
  const logs = store.readSelfWorkLogSince(charDir, { sinceMs: 0 });
  eq(logs.length, 2, '日志两行');
  eq(logs[0].artifact, 'chengping/GENZAI/a.png', '日志留相对产物路径');
  eq(logs[1].artifact, undefined, '日志丢掉绝对路径');
  ok(!JSON.stringify(logs).includes('secret'), '日志不含绝对路径片段');
  const tail = store.readSelfWorkLogSince(charDir, { sinceMs: NOW + 1 });
  eq(tail.length, 1, '日志按 since 过滤');

  // ── 9) 自选回合标记（跨进程文件）────────────────────────────────────────
  const gatePath = activeGate.selfWorkActivePath();
  ok(gatePath.startsWith(path.join(tmp, 'datahome')), '标记写临时数据根', gatePath);
  eq(activeGate.selfWorkActiveFor('sess-a'), false, '没标记 → 不是自选回合');
  eq(activeGate.markSelfWorkActive({ sessionId: 'sess-a', characterId: 'char-sw', taskId: taskNo.id }), true, '写标记成功');
  ok(activeGate.selfWorkActiveFor('sess-a') === true && activeGate.selfWorkActiveFor('sess-b') === false, '只认标记里的会话');
  eq(activeGate.clearSelfWorkActive({ characterId: 'other' }), false, '别的角色清不掉');
  ok(activeGate.selfWorkActiveFor('sess-a') === true, '别的角色清完仍在');
  eq(activeGate.clearSelfWorkActive({ sessionId: 'sess-a' }), true, '本会话能清');
  eq(activeGate.selfWorkActiveFor('sess-a'), false, '清完不再算自选回合');
  // 过期标记按「没有自选回合」处理（宿主崩溃/2 秒拍子停了就靠 TTL 自然解锁）。
  activeGate.markSelfWorkActive({ sessionId: 'sess-exp', characterId: 'char-sw', now: Date.now() - activeGate.SELF_WORK_ACTIVE_TTL_MS - 5_000 });
  eq(activeGate.selfWorkActiveFor('sess-exp'), false, '过期标记按无标记处理');
  eq(activeGate.readSelfWorkActive(), null, '过期标记读成 null');
  // 坏 JSON 也当没有标记（跨进程写坏不能把主循环锁死）。
  const markerFile = activeGate.selfWorkActivePath();
  fs.mkdirSync(path.dirname(markerFile), { recursive: true });
  fs.writeFileSync(markerFile, '{not-json', 'utf8');
  eq(activeGate.selfWorkActiveFor('sess-a'), false, '坏 JSON 当无标记');
  fs.rmSync(markerFile, { force: true });
  eq(activeGate.selfWorkActiveFor('sess-a'), false, '删掉标记即无自选回合');

  // ── 10) 硬白名单（纯判断）───────────────────────────────────────────────
  const cases = [
    [{ name: `${P}home_memory_deep`, args: {} }, null],
    [{ name: `${P}home_inner_state`, args: {} }, null],
    [{ name: `${P}home_console_say`, args: {} }, null],
    [{ name: `${P}home_command`, args: { action: 'create', command: { target: 'paint' } } }, null],
    [{ name: `${P}home_command`, args: { action: 'list' } }, null],
    [{ name: `${P}home_command`, args: { action: 'create', command: { target: 'qq' } } }, 'deny'],
    [{ name: `${P}home_command`, args: { action: 'create', command: { target: 'work' } } }, 'deny'],
    [{ name: `${P}home_command`, args: { action: 'update' } }, 'deny'],
    [{ name: `${P}home_command`, args: { action: 'dispatch' } }, 'deny'],
    [{ name: `${P}home_subsystem`, args: { action: 'wait' } }, null],
    [{ name: `${P}home_subsystem`, args: { action: 'self-task' } }, null],
    [{ name: `${P}home_subsystem`, args: { action: 'sleep' } }, null],
    [{ name: `${P}home_subsystem`, args: { action: 'checkpoint' } }, null],
    [{ name: `${P}home_subsystem`, args: { action: 'wake' } }, 'deny'],
    [{ name: `${P}home_subsystem`, args: { action: 'start' } }, 'deny'],
    [{ name: `${P}home_subsystem`, args: { action: 'request-change' } }, 'deny'],
    [{ name: `${P}home_mobile_send`, args: {} }, 'deny'],
    [{ name: `${P}qq_send_message`, args: {} }, 'deny'],
    [{ name: `${P}bili_cli`, args: {} }, 'deny'],
    [{ name: `${P}home_skill_admin`, args: {} }, 'deny'],
    [{ name: `${P}home_work_fs`, args: {} }, 'deny'],
    [{ name: `${P}home_prompt`, args: {} }, 'deny'],
    [{ name: `${P}web_search`, args: {} }, 'deny'],
    [{ name: `${P}web_fetch`, args: {} }, 'deny'],
    [{ name: 'office_open', args: {} }, 'deny'],
    [{ name: 'pwsh', args: {} }, 'deny'],
    [{ name: 'write', args: {} }, 'deny'],
    [{ name: 'read', args: {} }, 'deny'],
    [{ name: 'todo_write', args: {} }, 'deny'],
  ];
  let denied = 0;
  for (const [input, want] of cases) {
    const got = toolScope.selfWorkToolDecision(input);
    const good = want === null
      ? got === null
      : (typeof got === 'string' && got.includes('SELF_WORK_TOOL_DENIED') && got.length > 20);
    if (want === 'deny') denied += 1;
    ok(good, `白名单：${input.name.replace(P, '')} ${JSON.stringify(input.args)} → ${want ?? '放行'}`, String(got));
  }
  ok(denied >= 14, '拒绝项覆盖对外发送/配置/文件/密钥/web/office/非 paint 的 home_command');
  {
    const wakeDenied = toolScope.selfWorkToolDecision({ name: `${P}home_subsystem`, args: { action: 'wake' } });
    ok(typeof wakeDenied === 'string' && wakeDenied.includes('SELF_WORK_TOOL_DENIED') && wakeDenied.includes('wake'),
      'P75-R4/D5-BP74-01：自选回合 home_subsystem(action=wake) 被白名单拒绝');
    ok(!wakeDenied.includes('sleep / wake') && !wakeDenied.includes('sleep|wake'),
      'P75-R4/D5-BP74-01：拒绝提示不再教 wake');
    for (const action of ['wait', 'self-task', 'sleep', 'checkpoint']) {
      ok(toolScope.selfWorkToolDecision({ name: `${P}home_subsystem`, args: { action } }) === null,
        `P75-R4/D5-BP74-01：其他允许动作 ${action} 不受影响`);
    }
  }

  // ── 11) 宿主 guard 接线（假 ctx；主循环 profile）─────────────────────────
  if (process.env.GENZAI_TOOL_SURFACE) delete process.env.GENZAI_TOOL_SURFACE;
  const makeCtx = () => {
    const deniedNames = new Set();
    const ctx = {
      tools: {
        restrict({ deny = [] } = {}) { for (const name of deny) deniedNames.add(name); },
        view() { return { restrictableNames: new Set([...deniedNames, 'office_open', `${P}home_command`]) }; },
        guard(fn) { ctx._guard = fn; },
      },
      on() { return () => {}; },
      deniedNames,
    };
    return ctx;
  };
  const guardCtx = makeCtx();
  const silence = (fn) => { const original = console.error; console.error = () => {}; try { return fn(); } finally { console.error = original; } };
  silence(() => applyGuard(guardCtx, { profile: 'main' }));
  ok(typeof guardCtx._guard === 'function', 'guard 已注册');
  // 没标记：普通主循环口径（office 被 profile 拒，但不是自选白名单的提示）。
  const normalDeny = guardCtx._guard({ name: 'office_open', agent: { session: { id: 'sess-other' } } });
  ok(typeof normalDeny === 'string' && !String(normalDeny).includes('SELF_WORK_TOOL_DENIED'), '没标记时走原 profile 口径');
  activeGate.markSelfWorkActive({ sessionId: 'sess-guard', characterId: 'char-sw', taskId: taskNo.id, now: Date.now() });
  const guardSelf = (name, args) => guardCtx._guard({ name, arguments: args, agent: { session: { id: 'sess-guard' } } });
  ok(guardSelf('office_open')?.includes('SELF_WORK_TOOL_DENIED'), '自选回合拒 office_open（宿主层）');
  ok(guardSelf('pwsh')?.includes('SELF_WORK_TOOL_DENIED'), '自选回合拒 pwsh（删文件/改配置的工具都进不来）');
  ok(guardSelf(`${P}home_mobile_send`)?.includes('SELF_WORK_TOOL_DENIED'), '自选回合拒 home_mobile_send');
  ok(guardSelf(`${P}home_command`, { action: 'create', command: { target: 'qq' } })?.includes('SELF_WORK_TOOL_DENIED'), '自选回合拒非 paint 的 home_command');
  ok(guardSelf(`${P}home_memory_deep`) === undefined, '自选回合放行 home_memory_deep');
  ok(guardSelf(`${P}home_console_say`) === undefined, '自选回合放行 home_console_say');
  ok(guardSelf(`${P}home_command`, { action: 'create', command: { target: 'paint' } }) === undefined, '自选回合放行 target=paint');
  ok(guardSelf(`${P}home_subsystem`, { action: 'wait' }) === undefined, '自选回合放行 wait');
  // 别的会话不受影响（不能因为 A 有标记就把 B 也锁住）。
  ok(guardCtx._guard({ name: `${P}home_memory_deep`, arguments: {}, agent: { session: { id: 'sess-guard' } } }) === undefined, '标记会话放行');
  activeGate.clearSelfWorkActive({ sessionId: 'sess-guard' });

  // ── 12) 总控接线：排队 → 睡着 defer → 醒来到点唤醒 → 收尾 ─────────────────
  const character = { id: 'char-sw-2', name: '测试', dir: path.join(tmp, 'characters', 'char-sw-2') };
  fs.mkdirSync(character.dir, { recursive: true });
  const mainToken = issuePrincipalToken(character.dir, 'main');
  const qqToken = 'qq-fake-token';
  const supCfg = {
    ownerQQ: '10001',
    subsystems: { main: { enabled: true, mode: 'always' } },
    kernel: { residentMain: true },
    dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
  };
  const routes = createSubsystemRoutes({
    readBody: async (req) => JSON.stringify(req.body ?? {}),
    readCurrentCharacter: () => ({ id: character.id, name: character.name }),
    currentCharacterDir: () => character.dir,
    principalFor: (key, token) => principalForKey(key, token, {
      characterDir: character.dir,
      qqTokenOk: (k, t) => k === 'group:1' && t === qqToken,
    }),
    getCfg: () => supCfg,
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const last = () => responses[responses.length - 1];
  const post = (token, body) => routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': token }, body,
  }, {}, { searchParams: new URLSearchParams(body.key ? { key: body.key } : {}) }, sendJson);

  // 默认关：不给排、不建文件。
  await post(mainToken, { key: 'subsystem:main', action: 'self-task', changes: { task: 'diary', at: '+5m' } });
  ok(last().status === 403 && last().body.code === 'SELF_WORK_DISABLED', '默认关时 self-task 被拒', JSON.stringify(last().body));
  ok(!fs.existsSync(path.join(character.dir, 'subsystems', 'self-work.json')), '默认关不建队列文件');

  // 打开：路由排期成功。
  supCfg.subsystems.main.selfWork = {
    enabled: true, maxTasksPerWindow: 2, maxMinutesPerWindow: 30, gpuMinutesPerWindow: 20,
    reportHour: 0, allowedKinds: ['memory', 'diary', 'topic', 'paint', 'video', 'music'], windowMinutes: 60,
  };
  await post(mainToken, { key: 'subsystem:main', action: 'self-task', changes: { task: 'diary', at: new Date(Date.now() - 60_000).toISOString(), note: '写两句', budgetMinutes: 8 } });
  ok(last().status === 200 && last().body.ok === true && last().body.id, '打开后 self-task 排期成功', JSON.stringify(last().body));
  ok(last().body.dueAt > 0 && last().body.dueAtIso, '返回 dueAt/dueAtIso');
  const firstTaskId = last().body.id;
  const auditText = () => {
    try { return fs.readFileSync(path.join(character.dir, 'subsystems', 'audit.jsonl'), 'utf8'); } catch { return ''; }
  };
  const selfWorkFile = () => {
    try { return JSON.parse(fs.readFileSync(path.join(character.dir, 'subsystems', 'self-work.json'), 'utf8')); } catch { return null; }
  };
  ok(fs.existsSync(path.join(character.dir, 'subsystems', 'self-work.json')), '打开后队列文件已建');
  eq(selfWorkFile().tasks[0].id, firstTaskId, '队列里是刚排的任务');

  // 非主循环不能排。
  await post(qqToken, { key: 'group:1', action: 'self-task', changes: { task: 'diary', at: '+5m' } });
  ok(last().status === 403 && last().body.code === 'SELF_WORK_MAIN', '只有主循环能排自选任务', JSON.stringify(last().body));

  // 总控：假会话 + 假 tokenBudget。
  const prompts = [];
  const known = new Set();
  const phone = [];
  const ctx = {
    get(name) {
      if (name === 'workspaceController') {
        return { create: async () => ({ workspaceId: 'ws-sw' }), rename: async () => ({}), archiveSession: async () => ({}) };
      }
      if (name === 'sessionController') {
        return {
          inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
          create: async ({ sessionId }) => { known.add(sessionId); return {}; },
          rename: async () => ({}),
          selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
          prompt: async (request) => { prompts.push(request); return { ok: true }; },
          cancel: async () => ({}),
        };
      }
      return null;
    },
  };
  const sup = createSubsystemSupervisor({
    ctx,
    dshHome: tmp,
    workRoot: tmp,
    readQqConfig: () => ({ config: supCfg }),
    readCurrentCharacter: () => character,
    characterPaths: () => ({ dir: character.dir, innerState: path.join(character.dir, 'inner-state.json') }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: null,
    getSchedulerStatus: () => ({ running: false }),
    tokenBudget: { snapshot: () => ({ usage: null, limits: null, peak: null }) },
    innerStateService: {
      snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
      appendHandoffThought: () => ({ ok: true }),
    },
    notifyPhone: (record) => phone.push(record),
  });
  const promptText = (item) => {
    const content = item?.content;
    if (Array.isArray(content)) return String(content[0]?.text ?? '');
    return String(content ?? '');
  };
const setEnergy = (mode) => {
  patchSubsystemState(character.dir, character.id, (state) => {
    state.mainEnergyMode = mode;
    state.mainEnergySince = Date.now();
    return state;
  });
  // P74-R7：睡眠门控以 life.json 为准（旧 mainEnergyMode 只留读兼容）。
  setLifeMode(mode);
};
const setLifeMode = (mode) => {
  fs.mkdirSync(path.join(character.dir, 'subsystems'), { recursive: true });
  fs.writeFileSync(path.join(character.dir, 'subsystems', 'life.json'), JSON.stringify({
    version: 1, state: mode === 'sleep' ? 'sleeping' : 'awake', since: Date.now(),
    sleepStartedAt: mode === 'sleep' ? Date.now() : 0, alarms: [],
  }));
};
  const setTaskDueNow = (id) => store.patchSelfWork(character.dir, character.id, (doc) => {
    const hit = doc.tasks.find((task) => task.id === id);
    if (hit) { hit.dueAt = Date.now() - 1000; hit.status = 'pending'; hit.wokeAt = 0; }
    doc.window = { ...(doc.window ?? {}), lastWakeAt: 0, tasks: 0, minutes: 0, gpuMinutes: 0 };
    return doc;
  });

  try {
    await sup.reconcile();
    ok(Boolean(sup.status().main.sessionId), '假主循环已启动');
    eq(sup.status().main.selfWork?.enabled, true, 'status 带自选任务摘要（开）');
    // 先把 reconcile 期间排下的启动唤醒投掉，后面只看自选任务自己投的 prompt。
    await sup.deliverPendingWake({ force: true });
    // startMain 的首启提示词可能是异步投递的：等它落下来再清空，避免把首启当成自选 prompt。
    for (let i = 0; i < 20 && prompts.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    prompts.length = 0;

    // 睡着：不硬叫醒，记审计，不投 prompt。
    setEnergy('sleep');
    const sleepRun = await sup.maybeSelfWork();
    ok(sleepRun.skipped === 'sleep', '睡着时 maybeSelfWork 不叫醒', JSON.stringify(sleepRun));
    eq(prompts.length, 0, '睡着时一条 prompt 都不投');
    ok(auditText().includes('"action":"self-work-deferred-sleep"'), '审计 self-work-deferred-sleep');
    eq(selfWorkFile().tasks[0].status, 'pending', '睡着时任务仍 pending');

    // 醒来到点：用 self 理由唤醒，提示词带自选块；标记生效。
    setEnergy('awake');
    const wakeRun = await sup.maybeSelfWork();
    ok(wakeRun.woke === true, '醒着到点 → 唤醒', JSON.stringify(wakeRun));
    eq(prompts.length, 1, '投了一条自选 prompt');
    const text = promptText(prompts[0]);
    ok(text.includes('【自选任务】') && text.includes('白名单'), '提示词带自选任务块', JSON.stringify({ head: text.slice(0, 300), n: prompts.length }));
    ok(text.includes('不对外发 QQ'), '提示词带硬规矩', JSON.stringify(text.slice(Math.max(0, text.indexOf('【自选任务】')), text.indexOf('【自选任务】') + 420)));
    eq(selfWorkFile().tasks.find((task) => task.id === firstTaskId)?.status, 'woke', '任务转 woke');
    ok(auditText().includes('"action":"self-work-wake"'), '审计 self-work-wake');
    const sessionId = sup.status().main.sessionId;
    ok(activeGate.selfWorkActiveFor(sessionId) === true, '会话标记已写（守卫生效）');
    ok(PROACTIVE_WAKE_REASONS.includes('self'), 'self 在主动集合里（睡着会被拦）');
    // 已 woke，60 秒内不重复叫醒。
    prompts.length = 0;
    const second = await sup.maybeSelfWork();
    ok(second.skipped === 'idle' || second.skipped === 'cooldown', '同一任务不重复叫醒', JSON.stringify(second));
    eq(prompts.length, 0, '没有重复 prompt');

    // 回合失败：清标记 + attempts=1 + 回 pending（10 分钟后重试）。
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/start' });
    // P62-R13-fix2：TTL 10 分钟 < 任务预算（可到 120 分钟）。把标记时间拨到 9 分钟前、
    // 回合仍在跑 → 下一拍必须续期；否则 10 分钟后守卫回落 profile 白名单（硬闸失效）。
    ok(activeGate.markSelfWorkActive({
      sessionId, characterId: character.id, taskId: firstTaskId, now: Date.now() - 9 * 60_000,
    }) === true, '构造 9 分钟前的标记');
    const staleAt = Number(activeGate.readSelfWorkActive()?.at) || 0;
    const renewRun = await sup.maybeSelfWork();
    ok(renewRun.renewed === true, '自选回合在跑 → 标记续期', JSON.stringify(renewRun));
    ok(Number(activeGate.readSelfWorkActive()?.at) > staleAt, '续期把 at 刷新到现在（TTL 重新起算）');
    ok(activeGate.selfWorkActiveFor(sessionId) === true, '续期后守卫仍认这个会话（长任务不失效）');
    ok(String(guardCtx._guard({ name: 'office_open', agent: { session: { id: sessionId } } }) || '').includes('SELF_WORK_TOOL_DENIED'),
      '长回合中途：宿主 guard 仍拒绝非白名单工具');
    // 30 分钟预算也走同一条：预算本身不影响标记，靠续期覆盖。
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'error' } } });
    eq(activeGate.selfWorkActiveFor(sessionId), false, '失败回合清标记');
    const afterFail = selfWorkFile().tasks.find((task) => task.id === firstTaskId);
    ok(afterFail.status === 'pending' && afterFail.attempts === 1, '第一次失败 → pending + attempts=1', JSON.stringify(afterFail));
    ok(auditText().includes('"action":"self-work-settle"'), '审计 self-work-settle');

    // 第二次失败 → failed（最多重试一次）。
    setTaskDueNow(firstTaskId);
    prompts.length = 0;
    await sup.maybeSelfWork();
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/start' });
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
    eq(selfWorkFile().tasks.find((task) => task.id === firstTaskId)?.status, 'failed', '第二次失败 → failed（不再重试）');

    // 完成收尾：self-task changes 落 done + 日志；标记清掉。
    await post(mainToken, { key: 'subsystem:main', action: 'self-task', changes: { task: 'memory', at: new Date(Date.now() - 1000).toISOString(), budgetMinutes: 5 } });
    const doneTaskId = last().body.id;
    setTaskDueNow(doneTaskId);
    prompts.length = 0;
    const wake2 = await sup.maybeSelfWork();
    ok(wake2.woke === true, '第二件活也唤醒（唤醒合并窗口内算已受理）', JSON.stringify(wake2));
    await sup.deliverPendingWake({ force: true });
    ok(prompts.length >= 1, '第二件的自选提示词最终投出', JSON.stringify({ n: prompts.length }));
    ok(promptText(prompts.at(-1)).includes('【自选任务】'), '第二件 prompt 也带自选块');
    await post(mainToken, { key: 'subsystem:main', action: 'self-task', changes: { status: 'done', result: '整理完了', artifact: 'chengping/GENZAI/2026-12-10/memo.md' } });
    ok(last().status === 200 && last().body.ok === true && last().body.status === 'done', '收尾 done 成功', JSON.stringify(last().body));
    eq(activeGate.selfWorkActiveFor(sessionId), false, '收尾后标记清掉');
    const doneTask = selfWorkFile().tasks.find((task) => task.id === doneTaskId);
    eq(doneTask.status, 'done', '任务标 done');
    eq(doneTask.artifact, 'chengping/GENZAI/2026-12-10/memo.md', '产物相对路径落盘');
    const logText = fs.readFileSync(path.join(character.dir, 'subsystems', 'self-work-log.jsonl'), 'utf8');
    ok(logText.includes('"action":"done"') && !logText.includes('D:\\\\'), '日志记 done、不写绝对路径');

    // 预算到顶：窗口记满 2 件后再到点就不再叫。
    await post(mainToken, { key: 'subsystem:main', action: 'self-task', changes: { task: 'diary', at: new Date(Date.now() - 1000).toISOString(), budgetMinutes: 5 } });
    const budgetTaskId = last().body.id;
    store.patchSelfWork(character.dir, character.id, (doc) => {
      doc.window = { ...(doc.window ?? {}), tasks: 2, minutes: 0, lastWakeAt: 0 };
      return doc;
    });
    prompts.length = 0;
    const budgetRun = await sup.maybeSelfWork();
    ok(budgetRun.skipped === 'budget', '件数到顶 → 不叫醒', JSON.stringify(budgetRun));
    eq(prompts.length, 0, '预算到顶不投 prompt');
    ok(auditText().includes('"action":"self-work-budget"'), '审计 self-work-budget');
    // 恢复窗口预算，留给后面的 wait 分支。
    store.patchSelfWork(character.dir, character.id, (doc) => {
      doc.window = { ...(doc.window ?? {}), tasks: 0, minutes: 0, lastWakeAt: 0, key: '' };
      return doc;
    });
    setTaskDueNow(budgetTaskId);

    // 常驻 wait 里到点：写控制台收件箱 + poke（不另开 prompt）。
    patchSubsystemState(character.dir, character.id, (state) => {
      state.mainWaitingSince = Date.now();
      state.mainWakeAt = 0;
      return state;
    });
    prompts.length = 0;
    const waitRun = await sup.maybeSelfWork();
    ok(waitRun.woke === true && waitRun.mode === 'wait-inbox', 'wait 中到点 → 收件箱投递', JSON.stringify(waitRun));
    eq(prompts.length, 0, 'wait 分支不投 prompt');
    ok(Number(readSubsystemState(character.dir, character.id).mainWakeAt) > 0, 'wait 分支 poke mainWakeAt');
    const inboxText = fs.readFileSync(path.join(character.dir, 'subsystems', 'console-inbox.json'), 'utf8');
    ok(inboxText.includes('【自选任务】'), '收件箱里有自选任务块');
    // 回 wait = 自选小节结束：标记清掉，任务放回 pending（不能一直挂 woke）。
    await post(mainToken, { key: 'subsystem:main', action: 'wait', timeoutMs: 5000 });
    ok(last().status === 200, 'wait 正常返回');
    eq(activeGate.selfWorkActiveFor(sessionId), false, 'wait 后标记清掉（硬闸只覆盖自选那段）');
    const afterWait = selfWorkFile().tasks.find((task) => task.id === budgetTaskId);
    ok(afterWait?.status === 'pending' && afterWait?.wokeAt === 0, 'wait 后任务放回 pending', JSON.stringify(afterWait));
    eq(String(selfWorkFile().window?.activeTaskId || ''), '', 'wait 后窗口 activeTaskId 清空');
    ok(auditText().includes('"action":"self-work-release-wait"'), '审计 self-work-release-wait');

    // 正常收尾但没调用 self-task：turn/end(completed) 兜底清标记 + 任务回 pending（不记失败次数）。
    store.patchSelfWork(character.dir, character.id, (doc) => {
      const hit = doc.tasks.find((task) => task.id === budgetTaskId);
      if (hit) { hit.status = 'woke'; hit.wokeAt = Date.now(); }
      doc.window = { ...(doc.window ?? {}), activeTaskId: budgetTaskId };
      return doc;
    });
    activeGate.markSelfWorkActive({ sessionId, characterId: character.id, taskId: budgetTaskId });
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/start' });
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    eq(activeGate.selfWorkActiveFor(sessionId), false, '正常收尾清标记');
    const afterCompleted = selfWorkFile().tasks.find((task) => task.id === budgetTaskId);
    ok(afterCompleted?.status === 'pending' && Number(afterCompleted?.attempts) === 0,
      '正常收尾没交付 → 回 pending 且不算失败', JSON.stringify(afterCompleted));
    ok(auditText().includes('"action":"self-work-release"'), '审计 self-work-release（turn-end 兜底）');

    // ── 早上汇报（宿主接线）──────────────────────────────────────────────
    store.patchSelfWork(character.dir, character.id, (doc) => {
      doc.report = { lastDay: '', lastAt: 0, lastAttemptAt: 0 };
      return doc;
    });
    const reportRun = await sup.maybeSelfWorkReport();
    ok(reportRun.reported === true, '到点出早报', JSON.stringify(reportRun));
    ok(auditText().includes('"action":"self-work-report"'), '审计 self-work-report');
    const consoleLog = fs.readFileSync(path.join(character.dir, 'memory-v2', 'console-log.jsonl'), 'utf8');
    ok(consoleLog.includes('【早报】'), '早报进控制台记录（她自己的一行）');
    ok(consoleLog.includes('整理记忆草稿') || consoleLog.includes('写日记'), '早报带昨晚做了什么');
    eq(phone.length, 1, '手机出口收到一条（只给主人）');
    ok(String(phone[0]?.text ?? '').includes('【早报】'), '手机收到的是早报');
    const again = await sup.maybeSelfWorkReport();
    eq(again.skipped, 'reported', '当天不重复报');
    eq(phone.length, 1, '当天不重复推手机');
    eq(sup.status().main.selfWork?.lastReportDay, localDayOf(Date.now()), '状态里记了上次汇报日');
  } finally {
    try { sup.stop('test-cleanup'); } catch {}
  }

  // ── 13) 静态兜底：不新增工具名；自选唤醒用 self 理由 ──────────────────────
  const mcpSource = fs.readFileSync(path.join(root, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const toolNames = [...mcpSource.matchAll(/server\.tool\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  ok(toolNames.includes('home_subsystem') && !toolNames.some((name) => /self.?work|self_task/i.test(name)),
    '没新增工具名（self-task 是 home_subsystem 的动作）');
  ok(/action: z\.enum\(\[[^\]]*'self-task'/.test(mcpSource), 'home_subsystem schema 带 self-task 动作');
  ok(!/^\s*task: z\./m.test(mcpSource), 'schema 没新增 task 参数（排期复用 changes）');
  ok(/'self-task'\]\)\.describe\('self-task'|self-task'/.test(mcpSource), 'schema 描述能看出 self-task');
  const supSource = readSupervisorSource(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/subsystems'));
  ok(/wakeMain\(\{\s*reason:\s*'self'/.test(supSource), '自选唤醒用 self 理由（睡着会被 R11 拦住）');
  ok(!/setInterval\([^)]*self/i.test(supSource), '没有为自选任务新建定时器');
  const guardSource = fs.readFileSync(path.join(root, 'plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs'), 'utf8');
  ok(guardSource.includes('selfWorkToolDecision') && guardSource.includes('selfWorkActiveFor'),
    '宿主 guard 走自选白名单纯判断 + 跨进程标记');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  delete process.env.GENZAI_DATA_HOME;
}

if (process.exitCode) {
  console.error(`\n❌ test-self-work 失败（${checks} 项检查里有红项）`);
  process.exit(1);
}
console.log(`\n✅ test-self-work 通过（${checks} 项检查）`);
