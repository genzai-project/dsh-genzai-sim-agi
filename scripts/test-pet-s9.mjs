// @domain voice-pet
// @fast
/**
 * P71-S9：电脑多步任务（R35–R38）——任务会话生命周期/预算/暂停/取消/失败/超时/中断、双入口路由与去重、
 * 无租约提示、危险/确认映射、与 S8 租约撤销/USER_ACTIVE 联调（全假 ctx + 临时目录；不调用 CUA、不碰真实桌面/data）。
 *
 * 覆盖：
 *  - 解析器：显式前缀（电脑任务：/电脑任务 / /电脑 / /computer / computer:）与保守自然语言；闲聊/打开电脑不误触发；
 *    空任务/超长；摘要清理、步数夹紧、任务记录归一、消息块/回执/状态标签；
 *  - 任务记录 computer-task.json：HMAC 签名防篡改、暂停时守卫拒绝（PET_COMPUTER_TASK_PAUSED）；
 *  - 宿主服务生命周期：queued→running→waiting_confirm→paused→done/failed/interrupted/expired；
 *    单任务预算重置只由主人入口/续期；主循环报告 done/failed 不能重置租约预算；步数/时长超限→失败+守卫拒绝；
 *    租约到期/空闲/换角色/撤销→任务 expired/interrupted；任务记录保留到下次授权；审计只有白名单字段、无正文/摘要；
 *  - 主循环入口（reportTask/home_pet computer）+ 桌宠气泡入口（dispatchComputerTask 写 console-inbox + deliverConsole）；
 *    去重、同任务占用（TASK_BUSY）、主循环未运行进收件箱、投递失败保留条目、继续提示；
 *  - pet-api /chat 任务分流（不调 pet-chat/不占 AI 额度）、/computer/task、/computer/report、/status 的 task 字段；
 *  - S6/S7 让位：电脑权限/任务进行中 → 主动闲聊/关心/记得事 skipped=computer-task、好奇 blocked、生活 lastSkip；
 *  - 桌宠气泡/菜单/页面/状态接口/文档/prompt 契约（不启动 Electron）。
 *
 * 运行：node scripts/test-pet-s9.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const eq = (actual, expected, label) => ok(actual === expected, label, `（实际 ${JSON.stringify(actual)}）`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// 先设临时数据根再动态 import（character-persona / memory 模块初始化会取数据根；绝不落到真实 data/）。
const dataHome = tempDir('genzai-s9-data-');
process.env.GENZAI_DATA_HOME = dataHome;
const CHAR_ID = 'char-s9';
const CHAR_DIR = path.join(dataHome, 'characters', CHAR_ID);
fs.mkdirSync(CHAR_DIR, { recursive: true });
fs.writeFileSync(path.join(CHAR_DIR, 'character.json'), JSON.stringify({ id: CHAR_ID, name: '小测' }));
fs.writeFileSync(path.join(dataHome, 'characters', 'current.json'), JSON.stringify({ id: CHAR_ID, name: '小测', dir: CHAR_DIR }));

const taskLib = await import('../src/computer-task.js');
const shared = await import('../src/computer-lease.js');
const gate = await import('../src/computer-gate.js');
const toolScope = await import('../src/tool-scope.js');
const petTool = await import('../src/pet-tool.js');
const { createComputerLeaseService } = await import('../plugins/dsh-genzai-sim-agi/lib/computer-lease.js');
const { createPetBrainService } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-brain.js');
const { createPetApiService } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-api.js');
const { writePetSettings } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-config.js');
const { readConsoleInbox, takeConsoleMessages } = await import('../src/subsystems/console-inbox.js');

const {
  parseComputerTaskCommand, buildComputerTaskBlock, buildComputerTaskResumeBlock,
  computerTaskReceiptText, cleanTaskSummary, normalizeTaskTotalSteps, normalizeComputerTaskRecord,
  taskStateForDisplay, computerTaskProgressText, computerTaskStateLabel, computerTaskReasonLabel,
  COMPUTER_TASK_LIMITS,
} = taskLib;

const DEFAULT_COMPUTER = { leaseMinutes: 15, idleMinutes: 2, taskMinutes: 10, maxSteps: 20, approvalSeconds: 60, pauseWhileUserActive: true };
function makeSettings(overrides = {}) {
  return { computer: { ...DEFAULT_COMPUTER, ...overrides } };
}

function makeFakeCtx() {
  const cancelled = [];
  const released = [];
  const handlers = new Map();
  const agent = {
    id: 's-main',
    ctx: { isMain: true },
    cancel(cause, options) { cancelled.push({ cause, options }); },
  };
  const other = { id: 's-other', ctx: {} };
  const ctx = {
    on(event, listener) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(listener);
      return () => {};
    },
    get(name) {
      if (name === 'agentPresets') return { composedPreset: (agentCtx) => (agentCtx && agentCtx.isMain ? 'genzai-main' : 'standard') };
      if (name === 'cuaPrograms') return { release: (a) => { released.push(a); return Promise.resolve(); } };
      return null;
    },
    agents: { list: () => [agent, other], get: (id) => (id === agent.id ? agent : id === other.id ? other : null) },
  };
  return { ctx, handlers, agent, other, cancelled, released };
}

function makeService(dir, settings, { characterRef = { id: 'char-a' }, clock = { now: 1_000_000 } } = {}) {
  const fake = makeFakeCtx();
  const service = createComputerLeaseService({
    stateDir: dir,
    ctx: fake.ctx,
    getSettings: () => settings,
    getCharacterId: () => characterRef.id,
    now: () => clock.now,
  });
  return { service, clock, fake, root: path.join(dir, 'pet'), characterRef };
}

function makeComputerStatus(overrides = {}) {
  return {
    ok: true, active: true, code: '', reason: '', leaseId: 'lease-test', remainingMs: 600000,
    idleRemainingMs: 60000, taskRemainingMs: 300000, stepsUsed: 1, stepsLeft: 19, maxSteps: 20,
    pendingAsk: null, budget: DEFAULT_COMPUTER, serverTime: 1_700_000_000_000,
    task: { id: 'ct-test', source: 'main', state: 'running', active: true, step: 1, totalSteps: 5, summary: '', code: '', reason: '', startedAt: 1, endedAt: 0, updatedAt: 2 },
    ...overrides,
  };
}

/**
 * 桌宠大脑 + 真电脑服务 + 假 supervisor/假主循环的投递记录。
 * 所有状态都在临时目录；不启动 Electron、不连真实主循环。
 */
function makeDispatchHarness({ mainRunning = true, deliverMode = 'wait', deliverOk = true, settings = makeSettings() } = {}) {
  const dir = tempDir('genzai-s9-dispatch-');
  const charDir = path.join(dir, 'character');
  fs.mkdirSync(charDir, { recursive: true });
  const clock = { now: 1_700_000_000_000 };
  const fake = makeFakeCtx();
  const service = createComputerLeaseService({
    stateDir: dir, ctx: fake.ctx, getSettings: () => settings, getCharacterId: () => CHAR_ID, now: () => clock.now,
  });
  service.start();
  const deliverCalls = [];
  const sup = { main: { running: mainRunning, waiting: true, turnActive: false }, work: {}, paint: {} };
  const supervisor = {
    status: () => ({ ok: true, ready: true, character: { id: CHAR_ID, name: '小测' }, ...sup }),
    mainStatus: () => sup.main,
    deliverConsole: async (text, opts) => {
      deliverCalls.push({ text, opts });
      if (!deliverOk) return { ok: false, code: 'CONSOLE_SEND' };
      return { ok: true, mode: deliverMode, ...(deliverMode === 'queued' ? { deferred: true } : {}) };
    },
  };
  const petApi = {
    setPhase: () => {},
    setPetState: () => {},
    computer: service,
    menuReport: () => ({ idleMs: 0, backend: 'frame', form: 'pro', formFlashAvailable: false, visible: true, stale: false, cursorNear: false }),
  };
  const chat = {
    roleInfo: () => ({ id: CHAR_ID, name: '小测', dir: charDir }),
    status: () => ({ chat: {} }),
    emit: () => {},
    memoryCandidates: () => [],
  };
  const desk = {
    stateForPage: () => ({ ok: true, focus: false, locked: false, last: null }),
    desktopBriefSnapshot: () => ({ ok: false }),
  };
  const brain = createPetBrainService({
    stateDir: dir,
    petRuntime: { status: () => ({ running: true, installed: true, position: { x: 1, y: 2 } }) },
    petChat: chat,
    petDesktop: desk,
    gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => supervisor,
    getPetApi: () => petApi,
    innerRefreshMs: 0,
    now: () => clock.now,
    pluginLog: () => {},
    desktopDir: '',
  });
  service.setTaskResumeNotifier((task) => brain.noteTaskResumed(task));
  return { dir, charDir, clock, service, brain, deliverCalls, sup, petApi, fake, settings };
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function auditRows(root) {
  return shared.readComputerAudit({ root, limit: 500 });
}

const envBackup = { GENZAI_DATA_HOME: process.env.GENZAI_DATA_HOME };
try {
  // ────────────────────────────────────────────────────────────────────────
  console.log('## 1. 任务入口解析器：显式前缀/保守自然语言/闲聊不误触发/空与超长');
  {
    const positives = [
      ['电脑任务：打开记事本输入 hello', '打开记事本输入 hello', 'prefix'],
      ['电脑任务: 打开记事本', '打开记事本', 'prefix'],
      ['电脑任务 打开记事本', '打开记事本', 'prefix'],
      ['/电脑 打开记事本', '打开记事本', 'prefix'],
      ['/电脑：打开记事本', '打开记事本', 'prefix'],
      ['/电脑任务 打开记事本', '打开记事本', 'prefix'],
      ['/computer open notepad', 'open notepad', 'prefix'],
      ['computer: open notepad', 'open notepad', 'prefix'],
      ['电脑帮忙：把桌面截图', '把桌面截图', 'prefix'],
      ['帮我用电脑打开记事本输入 hello', '帮我用电脑打开记事本输入 hello', 'natural'],
      ['在电脑上帮我找一下报表文件', '在电脑上帮我找一下报表文件', 'natural'],
      ['用电脑帮我查一下报表', '用电脑帮我查一下报表', 'natural'],
      ['请用电脑把下载文件夹里的图片整理一下', '请用电脑把下载文件夹里的图片整理一下', 'natural'],
      ['麻烦你操作电脑关掉记事本', '麻烦你操作电脑关掉记事本', 'natural'],
    ];
    for (const [input, expected, mode] of positives) {
      const r = parseComputerTaskCommand(input);
      ok(r.isTask === true && r.mode === mode && r.task === expected && r.error === null, `识别电脑任务（${mode}）：${input}`);
    }
    const negatives = [
      '打开电脑', '电脑怎么这么卡', '我平时用电脑做什么', '用电脑的时候记得喝水', '帮我买台电脑',
      '电脑任务管理器怎么打开', '电脑上有什么好看的', '在电脑上', '用电脑', '今天天气怎么样', '和她说说话',
      '电脑任务管理器', '用电脑打字好累', '电脑上打开', '请把电脑关了',
    ];
    for (const input of negatives) {
      const r = parseComputerTaskCommand(input);
      ok(r.isTask === false && r.task === '' && r.mode === '', `不误触发（留在普通聊天）：${input}`);
    }
    let r = parseComputerTaskCommand('电脑任务：');
    ok(r.isTask === true && r.error?.code === 'PET_COMPUTER_TASK_EMPTY' && r.task === '', '空任务 → PET_COMPUTER_TASK_EMPTY');
    r = parseComputerTaskCommand(`电脑任务：${'很长的任务'.repeat(200)}`);
    ok(r.isTask === true && r.error?.code === 'PET_COMPUTER_TASK_TOO_LONG', '超长任务 → PET_COMPUTER_TASK_TOO_LONG');
    eq(COMPUTER_TASK_LIMITS.textMax, 600, '任务正文上限 600 字');

    // 消息块/继续块/回执/状态标签：只把正文放进块，不带额外正文入审计。
    const block = buildComputerTaskBlock({ taskId: 'ct-abc', task: '打开记事本', source: 'pet_bubble' });
    ok(block.includes('【电脑任务】') && block.includes('ct-abc') && block.includes('打开记事本') && block.includes('home_pet(action="computer"') && block.includes('不重复执行同一任务'),
      '任务块含任务号/正文/回报方式/不重复执行');
    ok(!block.includes('不用回话'), '任务块不是 S6「不用回话」互动事件');
    const resumeBlock = buildComputerTaskResumeBlock({ taskId: 'ct-abc' });
    ok(resumeBlock.includes('【电脑任务·继续】') && resumeBlock.includes('ct-abc') && resumeBlock.includes('不要重复已经完成的步骤'), '继续块是同一任务的继续提示');
    ok(computerTaskReceiptText({ taskId: 'ct-abc', delivery: { mode: 'steer' } }).includes('已交给主循环'), '回执（steer）');
    ok(computerTaskReceiptText({ taskId: 'ct-abc', delivery: { mode: 'wait' } }).includes('叫醒主循环'), '回执（wait）');
    ok(computerTaskReceiptText({ taskId: 'ct-abc', delivery: { mode: 'queued', mainOff: true } }).includes('没在运行'), '回执（主循环没运行）');
    ok(computerTaskReceiptText({ taskId: 'ct-abc', duplicate: true }).includes('不会重复执行'), '回执（重复提交）');
    ok(computerTaskProgressText({ step: 2, totalSteps: 5 }).includes('2') && computerTaskProgressText({ step: 2, totalSteps: 5 }).includes('5'), '进度文本 已做/预计');
    eq(computerTaskProgressText({ step: 0, totalSteps: 0 }), '', '无步数 → 空进度');
    eq(computerTaskStateLabel('waiting_confirm'), '等待主人确认', '状态标签：waiting_confirm');
    eq(computerTaskReasonLabel('right_click'), '右键急停', '原因标签：right_click');
    eq(taskStateForDisplay('running', { pendingAsk: true }), 'waiting_confirm', '投影态：running+pendingAsk → waiting_confirm');
    eq(taskStateForDisplay('paused', { pendingAsk: true }), 'paused', '投影态：paused 不被 pendingAsk 覆盖');
    eq(taskStateForDisplay('done', { pendingAsk: true }), 'done', '投影态：终态不被覆盖');
    eq(cleanTaskSummary('a\u0000b\n\n c', 120), 'a b c', '摘要去控制符/压空白');
    ok(Array.from(cleanTaskSummary('长'.repeat(200), 120)).length === 120 && cleanTaskSummary('长'.repeat(200), 120).endsWith('…'), '摘要按码点截断（120）');
    eq(normalizeTaskTotalSteps(-5), 0, '预计步数负数 → 0');
    eq(normalizeTaskTotalSteps(999), 50, '预计步数夹到 50');
    const rec = normalizeComputerTaskRecord({ taskId: '<bad id>', state: 'evil', source: 'x', step: 9999, totalSteps: 999, summary: 'ok', code: 'bad code!', reason: 'x y' });
    ok(rec.state === 'idle' && rec.source === 'unknown' && rec.step === 999 && rec.totalSteps === 50 && rec.code === 'badcode', '任务记录归一：坏值回默认/清洗');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 2. 任务记录签名 + 暂停门禁（fail-closed）');
  {
    const dir = tempDir('genzai-s9-store-');
    const { service, clock, root } = makeService(dir, makeSettings());
    service.start();
    service.grant({ source: 'menu' });
    const req = service.requestTask({ text: '打开记事本写 hello', source: 'pet_bubble' });
    ok(req.ok === true && req.task?.state === 'queued' && req.task?.step === 0, 'requestTask → queued/step0');
    const taskFile = path.join(root, shared.COMPUTER_TASK_FILE);
    ok(fs.existsSync(taskFile), 'computer-task.json 已落盘');
    const rawText = fs.readFileSync(taskFile, 'utf8');
    const saved = shared.readComputerTaskState({ root });
    ok(saved && saved.taskId === req.taskId && saved.state === 'queued' && saved.source === 'pet_bubble', '任务记录签名可校验（taskId/source/state）');
    // 篡改 state → 签名失效
    const tampered = { ...JSON.parse(rawText), state: 'running' };
    fs.writeFileSync(taskFile, JSON.stringify(tampered));
    eq(shared.readComputerTaskState({ root }), null, '篡改任务记录 state → 校验失败（读侧不信任）');
    fs.writeFileSync(taskFile, rawText);
    ok(shared.readComputerTaskState({ root })?.state === 'queued', '恢复原文件后可校验');
    // 暂停 → 守卫拒绝新 CUA 调用
    const paused = service.pauseTask({ source: 'page' });
    ok(paused.ok === true && paused.task?.state === 'paused', 'pauseTask → paused');
    let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.getState()' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_TASK_PAUSED', '暂停中调用 CUA → PET_COMPUTER_TASK_PAUSED');
    ok(/继续/.test(r.hint || '') && /不要执行/.test(r.hint || ''), '暂停拒绝 hint 说明等主人点继续/不要执行');
    ok(!JSON.stringify(r).includes('getState'), '暂停拒绝不回显入参原文');
    // 排队中的暂停：继续回 queued、不触发主循环提示
    let notified = 0;
    service.setTaskResumeNotifier(() => { notified += 1; return { ok: true }; });
    const resumed = await service.resumeTask({ source: 'menu' });
    ok(resumed.ok === true && resumed.task?.state === 'queued', 'queued 任务暂停后继续 → queued');
    eq(notified, 0, '未真正开始的 queued 任务继续不重复通知主循环');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.getState()' }, root, now: clock.now });
    eq(r.ok, true, '继续后 CUA 调用恢复放行');
    // 已开始的任务暂停→继续：通知主循环（同一任务），守卫恢复
    service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    eq(service.status().task?.state, 'running', '首个 CUA 操作 → running');
    service.pauseTask({ source: 'menu' });
    const startedResume = await service.resumeTask({ source: 'menu' });
    ok(startedResume.ok === true && startedResume.task?.state === 'running' && startedResume.nudge?.ok === true, '已开始任务继续 → running + 通知主循环');
    eq(notified, 1, '已开始任务继续只通知一次');
    const audit = auditRows(root);
    ok(audit.some((x) => x.event === 'task_pause') && audit.some((x) => x.event === 'task_resume'), '审计有 task_pause/task_resume');
    service.stop();
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 3. 生命周期：queued→running→waiting_confirm→paused→done/failed/interrupted；预算/去重/占用');
  {
    const dir = tempDir('genzai-s9-life-');
    const { service, clock, fake, root } = makeService(dir, makeSettings());
    service.start();
    eq(service.requestTask({ text: '打开记事本' }).code, 'PET_COMPUTER_NO_LEASE', '无租约派任务 → PET_COMPUTER_NO_LEASE');
    ok(/电脑权限/.test(service.requestTask({ text: '打开记事本' }).hint || ''), '无租约 hint 指向桌宠菜单电脑权限');
    eq(service.reportTask({ state: 'running' }).code, 'PET_COMPUTER_NO_LEASE', '无租约回报任务 → PET_COMPUTER_NO_LEASE');
    service.grant({ source: 'menu' });

    // 主循环入口：先 report running（建任务），逐步 ingest；预算不因报告重置。
    let rep = service.reportTask({ state: 'running', totalSteps: 5, summary: '准备打开记事本' });
    ok(rep.ok === true && rep.task?.state === 'running' && rep.task?.totalSteps === 5 && rep.task?.summary === '准备打开记事本', '主循环 report running → 新建任务/预计步数/摘要');
    let audit = auditRows(root);
    ok(audit.some((x) => x.event === 'task_start'), '审计有 task_start');
    service.ingestCuaOperation({ sessionId: 's-main', method: 'getState' });
    service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    let st = service.status();
    ok(st.task?.state === 'running' && st.task?.step === 1 && st.stepsUsed === 1 && st.readOnlyOperations === 1,
      '只读 getState 不计步（单独 readOnlyOperations=1）；1 次 click → 任务步数 1、租约步数 1');
    rep = service.reportTask({ state: 'running', summary: '打开了记事本，准备输入' });
    ok(rep.ok === true && service.status().task?.summary === '打开了记事本，准备输入' && service.status().task?.step === 1, 'report running 更新摘要不改步数');
    eq(service.requestTask({ text: '另一个任务' }).code, 'PET_COMPUTER_TASK_BUSY', '有进行中的任务 → 气泡新任务不抢占（TASK_BUSY）');
    let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.click(1)' }, root, now: clock.now });
    eq(r.ok, true, '进行中普通 CUA 调用放行');

    // 先问 → waiting_confirm 投影态；主人决定后回 running（不落盘 waiting_confirm）
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.click("删除文件")' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '危险步骤 → 先问（未确认）');
    eq(service.status().task?.state, 'waiting_confirm', '有 pendingAsk → 任务投影 waiting_confirm');
    service.decideApproval('deny');
    eq(service.status().task?.state, 'running', '主人决定后（拒绝）任务回到 running 投影');
    eq(service.status().pendingAsk, null, '决定后 pendingAsk 清空');

    // 完成：主循环报告 done；重复报告不假装还有任务
    rep = service.reportTask({ state: 'done', summary: '完成：已在记事本输入 hello' });
    ok(rep.ok === true && rep.task?.state === 'done' && rep.task?.endedAt > 0, 'report done → done/endedAt');
    eq(service.status().task?.state, 'done', 'status 带 done 任务');
    eq(service.reportTask({ state: 'done', summary: '再来一次' }).code, 'PET_COMPUTER_NO_TASK', '没有进行中任务时重复报告 done → NO_TASK');
    audit = auditRows(root);
    ok(audit.some((x) => x.event === 'task_done'), '审计有 task_done');

    // 主人入口新任务：重置单任务预算（仅主人入口可重置）；同一任务短窗口去重。
    const req = service.requestTask({ text: '打开计算器算 1+1', source: 'pet_bubble' });
    ok(req.ok === true && req.task?.state === 'queued' && service.status().stepsUsed === 0, '主人新任务 → queued + 预算重置（stepsUsed 0）');
    const dup = service.requestTask({ text: '打开计算器算 1+1', source: 'pet_bubble' });
    ok(dup.ok === true && dup.duplicate === true && dup.taskId === req.taskId, '同窗口重复提交 → duplicate（同任务号）');
    eq(service.requestTask({ text: '换个任务' }).code, 'PET_COMPUTER_TASK_BUSY', '同一时刻另一个任务 → TASK_BUSY');
    clock.now += 16_000;
    eq(service.requestTask({ text: '换个任务' }).code, 'PET_COMPUTER_TASK_BUSY', '去重窗口过后仍是占用（不重复投递/不抢任务）');
    service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    eq(service.status().task?.state, 'running', 'queued 任务首个操作 → running');
    eq(service.status().task?.step, 1, '任务步数 1');
    eq(service.status().stepsUsed, 1, '租约步数 1');

    // 暂停 → 守卫拒绝 + agent.cancel；报告 running 不能覆盖暂停；继续恢复并通知。
    const pa = service.pauseTask({ source: 'menu' });
    ok(pa.ok === true && pa.task?.state === 'paused', 'pauseTask → paused');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.getState()' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_TASK_PAUSED', '暂停后守卫拒绝');
    ok(fake.cancelled.length >= 1, '暂停 → 正在进行的 CUA 回合被 cancel');
    eq(service.reportTask({ state: 'running', summary: 'x' }).code, 'PET_COMPUTER_TASK_PAUSED', '暂停中 report running → TASK_PAUSED（不能覆盖暂停）');
    eq(service.requestTask({ text: '又来一个' }).code, 'PET_COMPUTER_TASK_PAUSED', '暂停中派新任务 → TASK_PAUSED');
    const resumed = await service.resumeTask({ source: 'menu' });
    ok(resumed.ok === true && resumed.task?.state === 'running', 'resumeTask → running');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.getState()' }, root, now: clock.now });
    eq(r.ok, true, '继续后守卫放行');

    // 失败：主循环如实报告；失败后不自动重试（服务不产生任何 CUA 调用/重试）
    rep = service.reportTask({ state: 'failed', summary: '计算器打不开' });
    ok(rep.ok === true && rep.task?.state === 'failed' && rep.task?.code === 'PET_COMPUTER_TASK_FAILED', 'report failed → failed + PET_COMPUTER_TASK_FAILED');
    eq(service.status().task?.summary, '计算器打不开', '失败摘要可见（只进任务记录，不进审计）');
    audit = auditRows(root);
    ok(audit.some((x) => x.event === 'task_fail'), '审计有 task_fail');
    ok(audit.every((x) => Object.keys(x).every((k) => ['at', 'event', 'actionKind', 'result'].includes(k))), '审计每行只有白名单键');
    ok(!JSON.stringify(audit).includes('计算器打不开') && !JSON.stringify(audit).includes('打开记事本'), '审计不含任务正文/摘要');
    ok(!JSON.stringify(audit).includes('打开计算器算'), '审计不含任务正文（请求文本）');

    // 取消 = 中止 + 收回授权
    service.requestTask({ text: '把桌面截图' });
    service.ingestCuaOperation({ sessionId: 's-main', method: 'getState' });
    const cancelled = service.cancelTask({ source: 'page' });
    ok(cancelled.ok === true && cancelled.active === false && cancelled.task?.state === 'interrupted' && cancelled.task?.reason === 'task_cancel', 'cancelTask → 收回授权 + 任务 interrupted/task_cancel');
    eq(gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now }).code, 'PET_COMPUTER_NO_LEASE', '取消后进一步 CUA 调用 → NO_LEASE');
    audit = auditRows(root);
    ok(audit.some((x) => x.event === 'task_interrupt' && x.result === 'task_cancel'), '审计有 task_interrupt/task_cancel');
    ok(audit.some((x) => x.event === 'lease_revoke' && x.result === 'task_cancel'), '审计有 lease_revoke/task_cancel');
    // 再次授权 = 新会话：上一轮结束任务清掉
    service.grant({ source: 'menu' });
    eq(service.status().task, null, '重新授权清掉上一轮任务记录');
    eq(shared.readComputerTaskState({ root }), null, 'computer-task.json 已删除');
    service.stop();
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 3b. 危险/确认映射 + 主人在用联调（S8 门禁在任务流里仍生效）');
  {
    const dir = tempDir('genzai-s9-danger-');
    const { service, clock, root } = makeService(dir, makeSettings());
    service.start();
    service.grant({ source: 'menu' });
    service.requestTask({ text: '把文件整理一下' });
    service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    eq(service.status().task?.state, 'running', '任务进行中');
    // 硬禁止：付款/密码类 → PET_COMPUTER_BLOCKED；任务不假装完成/失败，仍 running
    let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await openPayPalCheckout()' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_BLOCKED', '硬禁止（付款）→ PET_COMPUTER_BLOCKED');
    eq(service.status().task?.state, 'running', '硬禁止后任务仍 running（不假装完成/失败）');
    // 先问：删除 → APPROVAL_REQUIRED + waiting_confirm；允许只放行当前一步；拒绝 → APPROVAL_DENIED
    const dangerArgs = { code: 'await win.click("删除文件")' };
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: dangerArgs, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '先问（删除）→ APPROVAL_REQUIRED');
    eq(service.status().task?.state, 'waiting_confirm', '先问期间任务投影 waiting_confirm');
    service.decideApproval('allow');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: dangerArgs, root, now: clock.now });
    ok(r.ok === true && r.approved === true, '允许这一步后重试同一动作 → 放行（approved）');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: dangerArgs, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '只放行当前一步 → 再调又先问');
    service.decideApproval('deny');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: dangerArgs, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_DENIED', '主人拒绝 → APPROVAL_DENIED');
    eq(service.status().task?.state, 'running', '拒绝后任务仍 running（不自动继续/不重试）');
    // 主人在用键鼠：新调用先等（PET_COMPUTER_USER_ACTIVE），任务保持 running；空闲后恢复
    service.noteUserIdle(200);
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.getState()' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_USER_ACTIVE', '主人在用 → 新 CUA 调用先等（USER_ACTIVE）');
    eq(service.status().task?.state, 'running', '主人在用时任务保持 running（等待，不失败）');
    service.noteUserIdle(5000);
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.getState()' }, root, now: clock.now });
    eq(r.ok, true, '主人停手 → 恢复放行');
    // 暂停优先于主人在用（先判暂停）
    service.pauseTask({ source: 'menu' });
    service.noteUserIdle(200);
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.getState()' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_TASK_PAUSED', '暂停 + 主人在用 → 先回 TASK_PAUSED（暂停优先）');
    service.stop();
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 4. 预算/上限：主循环不能重置步数与时长；超限任务 failed；续期重置但任务不倒退');
  {
    const dir = tempDir('genzai-s9-limit-');
    const { service, clock, fake, root } = makeService(dir, makeSettings({ maxSteps: 2, taskMinutes: 1 }));
    service.start();
    service.grant({ source: 'menu' });
    service.reportTask({ state: 'running', totalSteps: 2 });
    service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    eq(service.status().task?.step, 2, '2 步后任务步数 2');
    // 主循环报告 done 后再 report running（想开新任务）不能重置租约预算
    service.reportTask({ state: 'done', summary: 'ok' });
    const again = service.reportTask({ state: 'running', totalSteps: 3 });
    ok(again.ok === true && again.task?.state === 'running' && service.status().stepsUsed === 2, '主循环再报 running 新建任务但租约步数仍为 2（不能自行重置预算）');
    let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_STEP_LIMIT', '达步数上限 → 守卫 STEP_LIMIT（主循环报告不能绕过）');
    // 第 3 次操作（假设守卫放行）→ 超限：任务 failed + 中止
    service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    ok(service.status().task?.state === 'failed' && service.status().task?.code === 'PET_COMPUTER_STEP_LIMIT', '超过步数 → 任务 failed/PET_COMPUTER_STEP_LIMIT');
    ok(fake.cancelled.length >= 1, '超步数 → agent.cancel');
    let audit = auditRows(root);
    ok(audit.some((x) => x.event === 'cua_deny' && x.result === 'step_limit') && audit.some((x) => x.event === 'task_fail' && x.result === 'step_limit'), '审计 step_limit 与 task_fail/step_limit');
    // 续期重置预算（S8 语义）；任务记录仍是失败（不假装恢复），下一步操作才开新任务。
    service.renew({ source: 'menu' });
    eq(service.status().stepsUsed, 0, '续期重置租约步数');
    eq(service.status().task?.state, 'failed', '续期不把失败任务伪装回进行中');
    service.ingestCuaOperation({ sessionId: 's-main', method: 'getState' });
    eq(service.status().task?.state, 'running', '续期后下一步操作开新任务 running');
    // 任务时长 1 分钟：超时 → failed/TIMEOUT + tick 中止
    clock.now += 60_000;
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_TASK_TIMEOUT', '任务 1 分钟上限 → PET_COMPUTER_TASK_TIMEOUT');
    service.tick();
    audit = auditRows(root);
    ok(audit.some((x) => x.event === 'task_fail' && x.result === 'task_timeout'), '审计 task_fail/task_timeout');
    ok(service.status().task?.state === 'failed' && service.status().task?.code === 'PET_COMPUTER_TASK_TIMEOUT', '超时 → 任务 failed/TASK_TIMEOUT');
    // 非主循环会话的操作不推进任务步数
    service.renew({ source: 'menu' });
    const before = service.status().task?.step;
    service.ingestCuaOperation({ sessionId: 's-other', method: 'click' });
    eq(service.status().task?.step, before, '非主循环会话的 CUA 操作不推进任务步数');
    service.stop();
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 5. 租约到期/空闲/换角色/右键撤销 → 任务 expired/interrupted；任务记录保留到下次授权');
  {
    // 到期（总时长）
    {
      const dir = tempDir('genzai-s9-exp-');
      const { service, clock, root } = makeService(dir, makeSettings({ leaseMinutes: 1 }));
      service.start();
      service.grant({ source: 'menu' });
      service.requestTask({ text: '打开记事本' });
      service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
      clock.now += 61_000;
      service.tick();
      const st = service.status();
      ok(st.active === false && st.task?.state === 'expired' && st.task?.reason === 'expired', '授权到期 → 任务 expired/expired');
      eq(gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now }).code, 'PET_COMPUTER_NO_LEASE', '到期后 CUA 调用 → NO_LEASE');
      ok(auditRows(root).some((x) => x.event === 'task_expire' && x.result === 'expired'), '审计 task_expire/expired');
      service.stop();
    }
    // 空闲收回
    {
      const dir = tempDir('genzai-s9-idle-');
      const { service, clock } = makeService(dir, makeSettings({ idleMinutes: 1 }));
      service.start();
      service.grant({ source: 'menu' });
      service.requestTask({ text: '打开记事本' });
      service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
      clock.now += 61_000;
      service.tick();
      ok(service.status().active === false && service.status().task?.state === 'expired' && service.status().task?.reason === 'idle', '空闲收回 → 任务 expired/idle');
      service.stop();
    }
    // 换角色
    {
      const dir = tempDir('genzai-s9-char-');
      const characterRef = { id: 'char-a' };
      const { service, clock } = makeService(dir, makeSettings(), { characterRef });
      service.start();
      service.grant({ source: 'menu' });
      service.requestTask({ text: '打开记事本' });
      service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
      characterRef.id = 'char-b';
      service.tick();
      const st = service.status();
      ok(st.active === false && st.task?.state === 'interrupted' && st.task?.reason === 'character_switch', '换角色 → 任务 interrupted/character_switch');
      ok(auditRows(path.join(dir, 'pet')).some((x) => x.event === 'task_interrupt' && x.result === 'character_switch'), '审计 task_interrupt/character_switch');
      service.stop();
    }
    // 右键急停（撤销）
    {
      const dir = tempDir('genzai-s9-rc-');
      const { service, clock, root } = makeService(dir, makeSettings());
      service.start();
      service.grant({ source: 'menu' });
      service.requestTask({ text: '打开记事本' });
      service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
      const out = service.revoke({ reason: 'right_click', source: 'pet' });
      ok(out.active === false && out.task?.state === 'interrupted' && out.task?.reason === 'right_click', '右键急停 → 任务 interrupted/right_click');
      ok(auditRows(root).some((x) => x.event === 'task_interrupt' && x.result === 'right_click'), '审计 task_interrupt/right_click');
      eq(gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now }).code, 'PET_COMPUTER_NO_LEASE', '右键急停后 CUA 调用 → NO_LEASE');
      service.stop();
    }
    // 宿主启动清理任务记录
    {
      const dir = tempDir('genzai-s9-start-');
      const clock = { now: 1_000_000 };
      const fake1 = makeFakeCtx();
      const svc1 = createComputerLeaseService({ stateDir: dir, ctx: fake1.ctx, getSettings: () => makeSettings(), getCharacterId: () => 'char-a', now: () => clock.now });
      svc1.start();
      svc1.grant({ source: 'menu' });
      svc1.requestTask({ text: '打开记事本' });
      svc1.stop();
      const fake2 = makeFakeCtx();
      const svc2 = createComputerLeaseService({ stateDir: dir, ctx: fake2.ctx, getSettings: () => makeSettings(), getCharacterId: () => 'char-a', now: () => clock.now });
      svc2.start();
      eq(svc2.status().task, null, '新宿主启动 → 旧任务记录清空（不恢复旧授权/旧任务）');
      svc2.stop();
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 6. 桌宠气泡入口（R36）：识别→建任务→现有 console-inbox→叫醒主循环；闲聊不误触发；去重');
  {
    const h = makeDispatchHarness();
    // 普通闲聊不触发电脑任务
    const r0 = await h.brain.dispatchComputerTask({ text: '今天天气怎么样' });
    eq(r0.code, 'PET_COMPUTER_NOT_TASK', '普通闲聊 → PET_COMPUTER_NOT_TASK（仍走 pet-chat）');
    eq(readConsoleInbox(h.charDir).items.length, 0, '普通闲聊不写 console-inbox');
    // 无租约：提示点菜单授权，不写收件箱、不建任务
    const r1 = await h.brain.dispatchComputerTask({ text: '电脑任务：打开记事本，输入 hello' });
    eq(r1.code, 'PET_COMPUTER_NO_LEASE', '无租约派气泡任务 → PET_COMPUTER_NO_LEASE');
    ok(/电脑权限/.test(r1.hint || '') && /菜单/.test(r1.hint || ''), '无租约 hint 提示点菜单授权');
    eq(readConsoleInbox(h.charDir).items.length, 0, '无租约不投递（不空转/不写收件箱）');
    eq(h.service.status().task, null, '无租约不建任务记录');
    // 授权后：任务进现有收件箱（event text 标【电脑任务】），并经 deliverConsole 叫醒
    h.service.grant({ source: 'menu' });
    const r2 = await h.brain.dispatchComputerTask({ text: '电脑任务：打开记事本，输入 hello', clientId: 'cli-1' });
    ok(r2.ok === true && r2.taskId && r2.task?.state === 'queued', '授权后派任务 → ok/queued');
    const inbox1 = readConsoleInbox(h.charDir);
    eq(inbox1.items.length, 1, 'console-inbox 写入 1 条');
    const entry = inbox1.items[0];
    ok(entry.text.includes('【电脑任务】') && entry.text.includes('任务号') && entry.text.includes('打开记事本，输入 hello'), '收件箱条目是【电脑任务】块（含任务号与正文）');
    ok(entry.text.includes('home_pet(action="computer"') && !entry.text.includes('不用回话'), '收件箱任务块要求回报且不是 S6 互动事件');
    eq(entry.consumedAt, 0, 'mode=wait 时收件箱条目留给主循环 wait 取（未标记已消费）');
    eq(h.deliverCalls.length, 1, '经 supervisor.deliverConsole 叫醒主循环 1 次');
    ok(h.deliverCalls[0].opts?.inboxId === entry.id && h.deliverCalls[0].opts?.characterId === CHAR_ID, '投递带 inboxId/characterId（复用现有通道）');
    ok(/已收到电脑任务/.test(r2.receipt || '') && /叫醒主循环/.test(r2.receipt || ''), '气泡回执：已收到 + 叫醒主循环');
    // 去重：重复提交不重复写收件箱/不重复叫醒
    const dup = await h.brain.dispatchComputerTask({ text: '电脑任务：打开记事本，输入 hello' });
    ok(dup.ok === true && dup.duplicate === true && dup.taskId === r2.taskId, '重复提交 → duplicate（同任务号）');
    eq(readConsoleInbox(h.charDir).items.length, 1, '重复提交不重复写收件箱');
    eq(h.deliverCalls.length, 1, '重复提交不重复叫醒主循环');
    // 占用：另一个任务不抢占
    const busy = await h.brain.dispatchComputerTask({ text: '电脑任务：打开计算器' });
    eq(busy.code, 'PET_COMPUTER_TASK_BUSY', '进行中任务占用 → 新任务 TASK_BUSY');
    eq(readConsoleInbox(h.charDir).items.length, 1, '占用时不写收件箱');
    // 主循环 wait 取走：标记已消费
    const taken = takeConsoleMessages(h.charDir, { limit: 10 });
    ok(taken.messages.length === 1 && taken.messages[0].id === entry.id, '主循环 wait 取走任务消息（同一收件箱通道）');
    eq(readConsoleInbox(h.charDir).items[0].consumedAt > 0, true, '取走后标记 consumedAt（不会重复取）');
    // 主循环回报进度/完成（home_pet action=computer）
    let hp = h.brain.homePet({ action: 'computer', taskState: 'running', totalSteps: 3, text: '开始打开记事本' });
    ok(hp.ok === true && hp.action === 'computer' && hp.task?.totalSteps === 3, 'home_pet computer running → ok/预计步数');
    h.service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    eq(h.service.status().task?.step, 1, '主循环 CUA 操作 → 任务第 1 步');
    hp = h.brain.homePet({ action: 'computer', taskState: 'done', text: '做好了：已输入 hello' });
    ok(hp.ok === true && hp.task?.state === 'done' && hp.task?.summary === '做好了：已输入 hello', 'home_pet computer done → done/摘要');
    const statusText = h.brain.homePet({ action: 'status' }).text;
    ok(statusText.includes('电脑：') && statusText.includes('已完成'), 'home_pet status 带电脑任务态/已完成');
    // 继续提示：新任务→操作→暂停→继续→经现有收件箱发【电脑任务·继续】
    const r3 = await h.brain.dispatchComputerTask({ text: '电脑任务：看一下桌面' });
    ok(r3.ok === true, '完成任务后再派新任务 → ok');
    h.service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    const pa = h.service.pauseTask({ source: 'menu' });
    eq(pa.task?.state, 'paused', '暂停任务');
    const hpPaused = h.brain.homePet({ action: 'computer', taskState: 'running', text: '继续做' });
    eq(hpPaused.ok, false, '暂停中 home_pet computer running 被拒');
    eq(hpPaused.code, 'PET_COMPUTER_TASK_PAUSED', '暂停中回报 running → PET_COMPUTER_TASK_PAUSED');
    const rr = await h.service.resumeTask({ source: 'menu' });
    ok(rr.ok === true && rr.task?.state === 'running' && rr.nudge?.ok === true, '继续 → running + 通知主循环');
    const inbox2 = readConsoleInbox(h.charDir);
    eq(inbox2.items.length, 3, '继续提示进同一 console-inbox（第 3 条）');
    ok(inbox2.items[2].text.includes('【电脑任务·继续】') && inbox2.items[2].text.includes(r3.taskId), '继续提示是同一任务的【电脑任务·继续】');
    eq(h.deliverCalls.length, 3, '继续提示经 deliverConsole 叫醒（第 3 次投递）');
    h.service.stop();
  }
  {
    // mode=queue（steer/queue 直投）→ 收件箱标记已消费，避免 wait 重复送
    const h = makeDispatchHarness({ deliverMode: 'queue' });
    h.service.grant({ source: 'menu' });
    const r = await h.brain.dispatchComputerTask({ text: '电脑任务：打开记事本' });
    ok(r.ok === true && r.delivery?.mode === 'queue', 'deliverConsole mode=queue');
    const inbox = readConsoleInbox(h.charDir);
    eq(inbox.items.length, 1, '收件箱 1 条');
    ok(inbox.items[0].consumedAt > 0, 'steer/queue 直投成功后收件箱标记已消费（wait 不会再取）');
    ok(/已交给主循环/.test(r.receipt || ''), '回执：已交给主循环');
    h.service.stop();
  }
  {
    // 主循环没运行：任务留在收件箱等它醒来，不叫醒、不丢
    const h = makeDispatchHarness({ mainRunning: false });
    h.service.grant({ source: 'menu' });
    const r = await h.brain.dispatchComputerTask({ text: '电脑任务：打开记事本' });
    ok(r.ok === true && r.delivery?.mainOff === true && r.delivery?.deferred === true, '主循环没运行 → 保留在收件箱（deferred/mainOff）');
    eq(h.deliverCalls.length, 0, '主循环没运行时不调用 deliverConsole');
    eq(readConsoleInbox(h.charDir).items.length, 1, '任务仍写入 console-inbox（等主循环醒来）');
    ok(/没在运行/.test(r.receipt || ''), '回执说明主循环没在运行');
    ok(h.service.status().task?.state === 'queued', '任务保持 queued');
    h.service.stop();
  }
  {
    // 投递失败：收件箱条目保留、任务不假装开始；回执说明已排队
    const h = makeDispatchHarness({ deliverOk: false });
    h.service.grant({ source: 'menu' });
    const before = readConsoleInbox(h.charDir).items.length;
    const r = await h.brain.dispatchComputerTask({ text: '电脑任务：打开记事本' });
    ok(r.ok === true && r.delivery?.deferred === true, 'deliverConsole 失败 → ok + deferred（条目在收件箱）');
    eq(h.deliverCalls.length, 1, '尝试叫醒 1 次');
    eq(readConsoleInbox(h.charDir).items.length, before + 1, '收件箱条目保留（主循环下一次 wait 会收到）');
    ok(h.service.status().task?.state === 'queued', '任务仍 queued（不假装已开始）');
    h.service.stop();
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 7. pet-api：/chat 任务分流（不调 pet-chat）、/computer/task、/computer/report、/status');
  {
    const dir = tempDir('genzai-s9-api-');
    const charDir = path.join(dir, 'character');
    fs.mkdirSync(charDir, { recursive: true });
    const TOKEN = 'd'.repeat(48);
    const BASE = 'http://127.0.0.1:57991';
    const PREFIX = '/dsh-genzai-sim-agi/pet-api';
    const settings = makeSettings();
    const fakeCtx = makeFakeCtx();
    const service = createComputerLeaseService({ stateDir: dir, ctx: fakeCtx.ctx, getSettings: () => settings, getCharacterId: () => CHAR_ID });
    service.start();
    let chatCalls = 0;
    const chat = {
      token: () => TOKEN,
      status: () => ({ chat: { enabled: true }, role: { id: CHAR_ID, name: '小测' }, proactive: {}, presence: {}, voice: {}, llm: {}, focus: { enabled: false }, events: {}, lastError: '' }),
      publicConfig: () => ({ ok: true }),
      roleInfo: () => ({ id: CHAR_ID, name: '小测', dir: charDir }),
      emit: () => {},
      memoryCandidates: () => [],
      chat: async () => { chatCalls += 1; return { ok: true, reply: { id: 'm1', text: '你好呀', modality: 'text' }, latencyMs: 1 }; },
    };
    const petRuntime = { status: () => ({ running: true, installed: true, appDir: '', model: null, position: null }), settings: () => ({}), configure: () => ({}) };
    const api = createPetApiService({ chat, petRuntime, stateDir: dir, currentDshUrl: () => BASE, pluginLog: () => {}, version: 'test', computer: service });
    const deliverCalls = [];
    const sup = { main: { running: true, waiting: true, turnActive: false }, work: {}, paint: {} };
    const supervisor = {
      status: () => ({ ok: true, ready: true, character: { id: CHAR_ID, name: '小测' }, ...sup }),
      mainStatus: () => sup.main,
      deliverConsole: async (text, opts) => { deliverCalls.push({ text, opts }); return { ok: true, mode: 'wait' }; },
    };
    const brain = createPetBrainService({
      stateDir: dir,
      petRuntime,
      petChat: chat,
      petDesktop: { stateForPage: () => ({ ok: true, focus: false, locked: false, last: null }), desktopBriefSnapshot: () => ({ ok: false }) },
      gateEvents: { snapshot: () => ({ events: [] }) },
      getSupervisor: () => supervisor,
      getPetApi: () => api,
      innerRefreshMs: 0,
      pluginLog: () => {},
      desktopDir: '',
    });
    api.setBrain(brain);
    service.setTaskResumeNotifier((task) => brain.noteTaskResumed(task));

    function makeReq({ method = 'GET', headers = {}, body = null } = {}) {
      const handlers = {};
      const req = {
        method, headers,
        on(evt, fn) { handlers[evt] = fn; return req; },
        destroy() {},
        flush() { if (body !== null) handlers.data?.(Buffer.from(body)); handlers.end?.(); },
      };
      return req;
    }
    function makeRes() {
      return {
        statusCode: 0, headers: {}, body: '',
        writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; },
        end(chunk) { this.body = chunk === undefined || chunk === null ? '' : String(chunk); },
      };
    }
    async function call({ method = 'GET', pathname = '/status', headers = {}, body = null } = {}) {
      const req = makeReq({ method, headers, body });
      const res = makeRes();
      const pending = api.handle(req, res, new URL(`${BASE}${PREFIX}${pathname}`));
      req.flush();
      await pending;
      let data = null;
      try { data = JSON.parse(res.body); } catch {}
      return { res, data };
    }
    const loopback = { host: '127.0.0.1:57991', 'x-pet-token': TOKEN };
    const jsonPost = { ...loopback, 'content-type': 'application/json' };
    const beforeInbox = readConsoleInbox(charDir).items.length;

    // 无令牌 → 401
    let r = await call({ method: 'POST', pathname: '/computer/task', headers: { host: '127.0.0.1:57991', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'pause' }) });
    eq(r.res.statusCode, 401, '/computer/task 无令牌 → 401');

    // 普通闲聊仍走 pet-chat
    r = await call({ method: 'POST', pathname: '/chat', headers: jsonPost, body: JSON.stringify({ text: '今天天气怎么样', modality: 'text' }) });
    ok(r.res.statusCode === 200 && r.data?.reply?.text === '你好呀' && chatCalls === 1, '普通闲聊 /chat → pet-chat（未被任务分流）');

    // 无租约的任务型气泡 → 409 PET_COMPUTER_NO_LEASE（不调 pet-chat、不写收件箱）
    r = await call({ method: 'POST', pathname: '/chat', headers: jsonPost, body: JSON.stringify({ text: '电脑任务：打开记事本', modality: 'text' }) });
    ok(r.res.statusCode === 409 && r.data?.code === 'PET_COMPUTER_NO_LEASE' && r.data?.kind === 'computer-task', '/chat 任务型无租约 → 409 PET_COMPUTER_NO_LEASE');
    ok(/电脑权限/.test(r.data?.hint || ''), '/chat 任务型无租约 hint 提示电脑权限');
    eq(chatCalls, 1, '任务型输入不调 pet-chat（不占 AI 额度）');
    eq(readConsoleInbox(charDir).items.length, beforeInbox, '无租约不写收件箱');

    // 授权后：/chat 任务型 → 200 + 回执 reply（复用气泡渲染）+ 收件箱 + deliverConsole
    service.grant({ source: 'menu' });
    r = await call({ method: 'POST', pathname: '/chat', headers: jsonPost, body: JSON.stringify({ text: '电脑任务：打开记事本，输入 hello', modality: 'text' }) });
    ok(r.res.statusCode === 200 && r.data?.ok === true && r.data?.kind === 'computer-task', '/chat 任务型有租约 → 200 computer-task');
    ok(typeof r.data?.reply?.text === 'string' && r.data.reply.text.includes('已收到电脑任务'), '/chat 任务回执走 reply.text（气泡现有渲染）');
    ok(r.data?.task?.state === 'queued' && r.data?.taskId, '/chat 返回任务快照/任务号');
    eq(r.data?.delivery?.mode, 'wait', '/chat 返回投递方式 wait');
    eq(readConsoleInbox(charDir).items.length, beforeInbox + 1, '任务写入现有 console-inbox');
    eq(deliverCalls.length, 1, '任务经 deliverConsole 叫醒主循环');
    eq(chatCalls, 1, '任务型仍不调 pet-chat');

    // 重复提交 → duplicate（不重复写/叫醒）
    r = await call({ method: 'POST', pathname: '/chat', headers: jsonPost, body: JSON.stringify({ text: '电脑任务：打开记事本，输入 hello', modality: 'text' }) });
    ok(r.data?.ok === true && r.data?.duplicate === true, '/chat 重复任务 → duplicate');
    eq(readConsoleInbox(charDir).items.length, beforeInbox + 1, '重复任务不重复写收件箱');
    eq(deliverCalls.length, 1, '重复任务不重复叫醒');

    // /computer/task：暂停/继续；/status 带 task；/computer/report：主循环回报
    r = await call({ method: 'POST', pathname: '/computer/task', headers: jsonPost, body: JSON.stringify({ action: 'pause', source: 'pet' }) });
    ok(r.res.statusCode === 200 && r.data?.task?.state === 'paused', '/computer/task pause → paused');
    r = await call({ method: 'GET', pathname: '/status', headers: loopback });
    ok(r.data?.computer?.task?.state === 'paused' && r.data?.computer?.task?.id, '/status 带 computer.task（暂停中）');
    r = await call({ method: 'POST', pathname: '/computer/report', headers: jsonPost, body: JSON.stringify({ taskState: 'running', text: '暂停中不许覆盖' }) });
    ok(r.res.statusCode === 409 && r.data?.code === 'PET_COMPUTER_TASK_PAUSED', '暂停中 /computer/report running → 409 PET_COMPUTER_TASK_PAUSED');
    r = await call({ method: 'POST', pathname: '/computer/task', headers: jsonPost, body: JSON.stringify({ action: 'resume', source: 'pet' }) });
    ok(r.res.statusCode === 200 && r.data?.task?.state === 'queued', '/computer/task resume → queued（还没开始的继续回 queued）');
    r = await call({ method: 'POST', pathname: '/computer/report', headers: jsonPost, body: JSON.stringify({ taskState: 'running', totalSteps: 4, text: '开始做' }) });
    ok(r.res.statusCode === 200 && r.data?.task?.state === 'running' && r.data?.task?.totalSteps === 4, '/computer/report running → 200/running/预计步数');
    r = await call({ method: 'POST', pathname: '/computer/report', headers: jsonPost, body: JSON.stringify({ taskState: 'done', text: '做好了' }) });
    ok(r.res.statusCode === 200 && r.data?.task?.state === 'done', '/computer/report done → 200/done');
    r = await call({ method: 'GET', pathname: '/status', headers: loopback });
    ok(r.data?.computer?.task?.state === 'done' && /做好了/.test(r.data?.computer?.task?.summary || ''), '/status 带任务 done/摘要');
    // /computer/task cancel：新任务进行中时取消 → 收回授权 + 任务 interrupted/task_cancel
    r = await call({ method: 'POST', pathname: '/chat', headers: jsonPost, body: JSON.stringify({ text: '电脑任务：再看一下桌面', modality: 'text' }) });
    ok(r.data?.ok === true && r.data?.task?.state === 'queued', '/chat 再派一个任务 → queued');
    r = await call({ method: 'POST', pathname: '/computer/task', headers: jsonPost, body: JSON.stringify({ action: 'cancel', source: 'page' }) });
    ok(r.res.statusCode === 200 && r.data?.active === false && r.data?.task?.state === 'interrupted' && r.data?.task?.reason === 'task_cancel', '/computer/task cancel → 收回授权 + 任务 interrupted/task_cancel');
    // /computer/task 非法动作 → 400
    r = await call({ method: 'POST', pathname: '/computer/task', headers: jsonPost, body: JSON.stringify({ action: 'explode' }) });
    eq(r.res.statusCode, 400, '/computer/task 非法动作 → 400');
    service.stop();
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 8. S6/S7 让位：电脑权限/任务进行中 → 主动闲聊/关心/记得事/好奇/生活都不打扰');
  {
    const baseSettings = (extra = {}) => {
      const base = {
        quiet: { enabled: false, from: '23:00', to: '08:00' },
        talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
        eyes: { summaryIntervalMs: 60000, showTitle: false },
        autonomy: {
          enabled: true, morningGreeting: false, desktopSensing: false, sitReminder: false,
          drinkReminder: false, eyeReminder: false, lateNightReminder: false, rememberMoments: false,
          innerMood: true, curious: true, life: true,
        },
      };
      const merged = { ...base, ...extra };
      merged.autonomy = { ...base.autonomy, ...(extra.autonomy || {}) };
      merged.talk = { ...base.talk, ...(extra.talk || {}) };
      merged.quiet = { ...base.quiet, ...(extra.quiet || {}) };
      return merged;
    };
    function yieldHarness({ settings, computer, app = '', idleMs = 0 } = {}) {
      const dir = tempDir('genzai-s9-yield-');
      const clock = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
      writePetSettings(dir, settings);
      let chatCalls = 0;
      // 电脑服务：真服务（有 status 方法）或测试里直接给的 status 快照（包一层）。
      const computerService = computer && typeof computer.status === 'function'
        ? computer
        : (computer ? { status: () => computer } : null);
      const petApi = {
        setPhase: () => {},
        setPetState: () => {},
        computer: computerService,
        menuReport: () => ({
          idleMs, backend: 'frame', form: 'pro', formFlashAvailable: false, menuOpen: false, dragging: false,
          chainActive: false, flying: false, visible: true, cursorNear: false, stale: false, at: clock.t,
        }),
      };
      const sup = { main: { running: true, waiting: true }, work: {}, paint: {} };
      const chat = {
        emit: () => {}, roleInfo: () => ({ id: CHAR_ID, name: '小测', dir: CHAR_DIR }),
        status: () => ({ chat: { lastUserAt: 0, lastAssistantAt: 0 } }),
        memoryCandidates: () => [],
        chat: () => { chatCalls += 1; return { ok: true, text: '不该被调用' }; },
      };
      const desk = {
        stateForPage: () => ({
          ok: true, focus: false, locked: false,
          last: app ? { app, changedAt: new Date(clock.t).toISOString(), fullscreen: false } : null,
        }),
        desktopBriefSnapshot: () => ({ ok: false }),
      };
      const brain = createPetBrainService({
        stateDir: dir,
        petRuntime: { status: () => ({ running: true, installed: true, position: { x: 10, y: 20 } }) },
        petChat: chat,
        petDesktop: desk,
        gateEvents: { snapshot: () => ({ events: [] }) },
        getSupervisor: () => ({ status: () => ({ ok: true, ready: true, character: { id: CHAR_ID, name: '小测' }, ...sup }), mainStatus: () => sup.main }),
        getPetApi: () => petApi,
        innerRefreshMs: 0,
        now: () => clock.t,
        random: () => 0,
        pluginLog: () => {},
        desktopDir: '',
      });
      return { brain, clock, chatCalls: () => chatCalls, sup };
    }
    // 授权有效（即使没派任务）→ 主动开口 skipped=computer-task，不弹 say 指令
    {
      const y = yieldHarness({ settings: baseSettings({ talk: { proactive: true } }), computer: makeComputerStatus({ task: null }), idleMs: 0 });
      y.brain.tick();
      eq(y.brain.stateForPage().proactive.skipped, 'computer-task', '电脑权限有效 → 主动开口 skipped=computer-task');
      ok(y.brain.pendingDirective() === null, '让位时不产生主动说话/关心指令');
    }
    // 任务进行中（租约不在也算）→ 生活/好奇让位
    {
      const y = yieldHarness({ settings: baseSettings(), computer: makeComputerStatus({ active: false, task: { state: 'running' } }), app: 'code', idleMs: 61000 });
      y.brain.tick();
      y.clock.t += 9 * 60000;
      y.brain.tick();
      eq(y.brain.stateForPage().life.lastSkip, 'computer-task', '电脑任务中 → 自主生活 lastSkip=computer-task');
      ok(y.brain.pendingDirective() === null, '电脑任务中不触发生活动作/好奇表情');
      eq(y.brain.stateForPage().curiosity.phase !== 'curious', true, '电脑任务中不好奇');
      eq(y.brain.stateForPage().curiosity.lastReason, 'computer-task', '好奇 blocked 原因=computer-task');
      eq(y.chatCalls(), 0, '让位全程不调 pet-chat（不花 AI 额度）');
    }
    // 对照：没有电脑权限/任务时，同样设置下生活会触发（证明上面不是被别的闸门挡掉）
    {
      const y = yieldHarness({ settings: baseSettings(), computer: null, app: '', idleMs: 61000 });
      y.brain.tick();
      y.clock.t += 21 * 60000;
      y.brain.tick();
      ok(y.brain.stateForPage().life.lastSkip !== 'computer-task' && y.brain.pendingDirective() !== null, '对照：无电脑任务时自主生活正常触发');
    }
    // 暂停中的任务也让位
    {
      const y = yieldHarness({ settings: baseSettings({ talk: { proactive: true } }), computer: makeComputerStatus({ task: { state: 'paused' } }), idleMs: 0 });
      y.brain.tick();
      eq(y.brain.stateForPage().proactive.skipped, 'computer-task', '暂停中的电脑任务同样让位主动开口');
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 9. 契约：工具/提示词/桌宠气泡/菜单/页面/文档（不启动 Electron）');
  {
    const mainSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'main.js'), 'utf8');
    const menuSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'menu.js'), 'utf8');
    const pageSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16p-pet.js'), 'utf8');
    const bubbleHtml = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'bubble.html'), 'utf8');
    const petApiSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-api.js'), 'utf8');
    const routesSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'pet.js'), 'utf8');
    const indexSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'index.js'), 'utf8');
    const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
    const petToolSrc = fs.readFileSync(path.join(ROOT, 'src', 'pet-tool.js'), 'utf8');
    const promptSrc = fs.readFileSync(path.join(ROOT, 'dsh', 'agent-presets', 'genzai-main', 'agent.cordis.yml'), 'utf8');
    const promptPatch = fs.readFileSync(path.join(PLUGIN, 'presets', 'genzai-main.patch.yml'), 'utf8');
    const petDoc = fs.readFileSync(path.join(ROOT, 'docs', 'PET.md'), 'utf8');
    const capDoc = fs.readFileSync(path.join(ROOT, 'docs', 'CAPABILITY-MAP.md'), 'utf8');
    const namingDoc = fs.readFileSync(path.join(ROOT, 'docs', 'TOOL-NAMING.md'), 'utf8');

eq(toolScope.TOOL_GENERATION, 17, '工具代际为 17（P80-S6 第七子系统「游戏」新增 home_game + 独立 mcp__game__*；加 home_pet 动作不改代际）');
    ok(petTool.HOME_PET_ACTION_NAMES.includes('computer'), 'pet-tool 动作面含 computer');
    ok(petToolSrc.includes("computer: '/computer/report'"), 'pet-tool computer 指向 /computer/report');
    ok(mcpSrc.includes("'computer',") && mcpSrc.includes("taskState: z.enum(['running', 'done', 'failed'])") && mcpSrc.includes('totalSteps: z.number()'), 'MCP home_pet schema 带 computer/taskState/totalSteps');
    ok(promptSrc.includes('home_pet(action="computer"') && promptSrc.includes('【电脑任务】') && promptSrc.includes('【电脑任务·继续】'), 'main prompt 写入多步流程/气泡任务入口/继续提示');
    ok(promptPatch.includes('home_pet(action="computer"') && promptPatch.includes('【电脑任务】'), '生成的 main preset patch 与源同步');
    ok(mainSrc.includes('function handleComputerTaskChange') && mainSrc.includes('function syncComputerTaskForm') && mainSrc.includes('computerTaskAction'), 'pet-app 主进程：任务态回执/形态互锁/任务动作');
    ok(mainSrc.includes('function pauseComputerTaskIfActive') && mainSrc.includes("pauseComputerTaskIfActive('fullscreen')") && mainSrc.includes("pauseComputerTaskIfActive('hidden')"), '隐藏/全屏 → 自动暂停当前电脑任务（不后台乱点）');
    ok(mainSrc.includes('取消电脑任务（中止并收回电脑权限）') && mainSrc.includes("computerTaskAction('pause'") && mainSrc.includes("computerTaskAction('resume'"), '托盘：任务暂停/继续/取消');
    ok(mainSrc.includes('function normalizeComputerTask') && mainSrc.includes('computerTaskBubbleAt'), 'pet-app：任务白名单归一与进度限频');
    ok(menuSrc.includes('暂停任务') && menuSrc.includes('继续任务') && menuSrc.includes('取消任务') && menuSrc.includes('电脑任务：'), '菜单权限页：任务状态/暂停/继续/取消');
    ok(menuSrc.includes('TASK_ACTIVE_STATES') && menuSrc.includes('taskShortText'), '菜单环：任务短提示');
    ok(pageSrc.includes('暂停任务') && pageSrc.includes('继续任务') && pageSrc.includes('取消任务') && pageSrc.includes('电脑任务：'), '页面：任务状态/暂停/继续/取消');
    ok(pageSrc.includes('电脑任务：…」或「/电脑 …」'), '页面提示气泡电脑任务前缀');
    ok(bubbleHtml.includes('「电脑任务：…」或「/电脑 …」'), '气泡输入提示显式任务前缀');
    ok(petApiSrc.includes("parseComputerTaskCommand") && petApiSrc.includes("suffix === '/computer/task'") && petApiSrc.includes("suffix === '/computer/report'"), 'pet-api：/chat 任务分流 + /computer/task + /computer/report');
    ok(routesSrc.includes("action === 'pause'") && routesSrc.includes("action === 'resume'") && routesSrc.includes("action === 'cancel'"), '页面路由 /pet/computer 支持 pause/resume/cancel');
    ok(indexSrc.includes('setTaskResumeNotifier') && indexSrc.includes('noteTaskResumed'), 'index 接线：继续任务 → 现有收件箱提醒主循环');
    ok(petDoc.includes('## 22.') && petDoc.includes('电脑任务') && petDoc.includes('PET_COMPUTER_TASK_PAUSED'), 'docs/PET.md 新增 S9 电脑任务章节');
    ok(capDoc.includes('电脑任务') && capDoc.includes('气泡入口') && capDoc.includes('R36'), 'docs/CAPABILITY-MAP 记录电脑任务/气泡入口');
    ok(namingDoc.includes('computer') && namingDoc.includes('报电脑任务进度'), 'docs/TOOL-NAMING 记录 home_pet computer 动作（不换代际）');
    ok(fs.existsSync(path.join(ROOT, 'docs', 'cases', '2026-12-16-p71-s9-computer-tasks.md')), 'docs/cases S9 案例存在');
  }
} finally {
  if (envBackup.GENZAI_DATA_HOME === undefined) delete process.env.GENZAI_DATA_HOME;
  else process.env.GENZAI_DATA_HOME = envBackup.GENZAI_DATA_HOME;
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failures > 0) {
  console.error(`\n❌ test-pet-s9：${failures} 条失败`);
  process.exit(1);
}
console.log('\n✅ test-pet-s9：全部通过');
