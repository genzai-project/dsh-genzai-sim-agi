// @domain voice-pet
// @fast
/**
 * P67-S4：主循环与自主（R14–R16）纯逻辑回归。
 *
 * 覆盖：
 *  - home_pet 新动作（移动/表演/表情/自拍/状态）参数、冷却、不占说话额度；
 *  - 安静/专注/全屏/工作互锁；主循环显式调用不被 turnActive 挡（P66 R27）；
 *  - pendingDirective/ack 失败回执；status 文本不含标题；
 *  - 时间感（早上/深夜/久坐）、桌面感（只按应用名分类）、主动开口限额；
 *  - 状态气泡（长任务才出、可关、done/failed 立即、只文字/相位）；
 *  - requestPet 客户端路由/令牌/图片透传；审计固定字段。
 *
 * 运行：node scripts/test-pet-mind.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPetBrainService, HOME_PET_ACTIONS, PET_RATE,
  classifyDayPart, classifyDesktopApp, autonomySettings,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-brain.js';
import { writePetSettings } from '../plugins/dsh-genzai-sim-agi/lib/pet-config.js';
import statusBubbleModule from '../plugins/dsh-genzai-sim-agi/pet-app/src/status-bubble.js';
import { requestPet } from '../src/pet-tool.js';

const { createStatusBubbleGate } = statusBubbleModule;

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

const dirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function baseSettings(extra = {}) {
  return {
    quiet: { enabled: false, from: '23:00', to: '08:00' },
    talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    autonomy: { enabled: true, morningGreeting: true, desktopSensing: true, sitReminder: true },
    eyes: { summaryIntervalMs: 60000 },
    ...extra,
  };
}

function harness({ stateDir, clock, supervisor = null, desktopBrief = null, running = true, idleMs = 0, position = { x: 100, y: 500 }, backend = 'frame' } = {}) {
  const sup = supervisor || { ok: true, ready: true, character: { id: 'c1', name: '小鲸鱼' }, main: { running: true, waiting: true }, work: {}, paint: {} };
  const desktop = {
    stateForPage: () => ({ ok: true, focus: false, fullscreen: false, last: null }),
    desktopBriefSnapshot: () => (desktopBrief ? { ...desktopBrief, sampledAt: clock() } : { ok: false, code: 'PET_FOREGROUND_EMPTY' }),
  };
  const petApi = {
    setPhase: () => {},
    setPetState: () => {},
    menuReport: () => ({ idleMs, backend }),
  };
  const brain = createPetBrainService({
    stateDir,
    petRuntime: { status: () => ({ running, position, installed: true }) },
    petChat: { emit: () => {} },
    petDesktop: desktop,
    gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => sup, mainStatus: () => sup.main }),
    getPetApi: () => petApi,
    now: clock,
    pluginLog: () => {},
    desktopDir: '',
  });
  return { brain, sup, petApi, desktop };
}

function directiveAfterTick(brain) {
  brain.tick();
  return brain.pendingDirective();
}

try {
  // ── 1. 动作面/参数（动作不是新工具；工具代际仍 9）────────────────────────
  {
    const dir = tempDir('genzai-pet-mind-actions-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir, baseSettings());
    const { brain } = harness({ stateDir: dir, clock: () => clock });

  ok(HOME_PET_ACTIONS.length === 16 && HOME_PET_ACTIONS.includes('selfie') && HOME_PET_ACTIONS.includes('status') && HOME_PET_ACTIONS.includes('form') && HOME_PET_ACTIONS.includes('computer'), '动作面 16 个（含 selfie/status/form；P71-S5 加切形态，P71-S9 加 computer 报任务进度）');
    const unknown = brain.homePet({ action: 'fly' });
    ok(unknown.ok === false && unknown.code === 'PET_ACTION' && /come/.test(unknown.hint), '未知动作 → PET_ACTION + 动作表');
    // P71-S4：fly 已是合法动作 id；未知动作改用不存在的名字（同一断言口径）。
    const badPose = brain.homePet({ action: 'pose', motion: 'no-such-motion' });
    ok(badPose.ok === false && badPose.code === 'PET_MOTION', 'pose 未知动作 → PET_MOTION');
    const badExpression = brain.homePet({ action: 'expression', expression: 'wat' });
    ok(badExpression.ok === false && badExpression.code === 'PET_EXPRESSION', 'expression 未知表情 → PET_EXPRESSION');
    const emptySay = brain.homePet({ action: 'say', text: '   ' });
    ok(emptySay.ok === false && emptySay.code === 'PET_TEXT_EMPTY', 'say 空文本 → PET_TEXT_EMPTY');

    for (const to of ['come', 'back', 'stand']) {
      clock += 31000;
      const result = brain.homePet({ action: to });
      ok(result.ok === true && result.directive?.kind === 'move' && result.directive?.to === to, `${to} → move 指令`);
      const pending = brain.pendingDirective();
      ok(pending?.kind === 'move' && pending?.to === to, `${to} 待执行指令可读`);
      brain.ackDirective(pending.id);
    }
    clock += 31000;
    const hide = brain.homePet({ action: 'hide' });
    ok(hide.ok === true && hide.directive?.kind === 'move' && hide.directive?.to === 'hide', 'hide → move 指令');
    brain.ackDirective(hide.directive.id);
    clock += 31000;
    const show = brain.homePet({ action: 'show' });
    ok(show.ok === true && show.directive?.to === 'show', 'show → move 指令');
    brain.ackDirective(show.directive.id);
    clock += 31000;
    const follow = brain.homePet({ action: 'follow', seconds: 60 });
    ok(follow.ok === true && follow.directive?.to === 'follow' && follow.directive?.seconds === 60, 'follow 带 5–120 秒');
    brain.ackDirective(follow.directive.id);

    clock += 31000;
    const pose = brain.homePet({ action: 'pose', motion: 'wave', seconds: 5 });
    ok(pose.ok === true && pose.directive?.kind === 'pose' && pose.directive?.motion === 'wave', 'pose → pose 指令（动作别名）');
    ok(pose.backend === 'frame' && pose.mode === 'frame' && pose.degraded === false, 'pose 回 backend/mode/degraded');
    brain.ackDirective(pose.directive.id);
    clock += 10000;
    const unsupported = brain.homePet({ action: 'expression', expression: 'star', seconds: 4 });
    ok(unsupported.ok === false && unsupported.code === 'PET_EXPRESSION_UNSUPPORTED'
      && /Live2D/.test(unsupported.hint) && unsupported.backend === 'frame' && unsupported.degraded === true,
      '帧包 star → PET_EXPRESSION_UNSUPPORTED + hint（不静默闪一帧）');
    const blush = brain.homePet({ action: 'expression', expression: 'blush', seconds: 4 });
    ok(blush.ok === false && blush.code === 'PET_EXPRESSION_UNSUPPORTED', '帧包 blush → PET_EXPRESSION_UNSUPPORTED');
    const expression = brain.homePet({ action: 'expression', expression: 'question', seconds: 4 });
    ok(expression.ok === true && expression.directive?.kind === 'expression' && expression.directive?.expression === 'question', 'expression question → expression 指令');
    ok(expression.backend === 'frame' && expression.mode === 'frame-approx' && expression.degraded === true, '帧包表情标 frame-approx/degraded');
    brain.ackDirective(expression.directive.id);
    // Live2D 皮肤才允许 star；host 返回 degraded=false。
    const live = harness({ stateDir: dir, clock: () => clock, backend: 'live2d' });
    const liveStar = live.brain.homePet({ action: 'expression', expression: 'star', seconds: 4 });
    ok(liveStar.ok === true && liveStar.backend === 'live2d' && liveStar.mode === 'live2d' && liveStar.degraded === false,
      'Live2D 后端 star 可用且 degraded=false');
    clock += 31000;
    const selfie = brain.homePet({ action: 'selfie' });
    ok(selfie.ok === true && selfie.directive?.kind === 'selfie', 'selfie → selfie 指令（只截她自己的窗）');
    brain.ackDirective(selfie.directive.id);

    const status = brain.homePet({ action: 'status' });
    ok(status.ok === true && status.action === 'status' && /状态：/.test(status.text), 'status 回文字状态');
    ok(/说话额度/.test(status.text) && /移动\/表情\/自拍不占说话额度/.test(status.text), 'status 带额度/不占额度说明');
    ok(/位置 100,500/.test(status.text), 'status 带位置（petRuntime）');
    ok(!status.text.includes('机密标题'), 'status 不带标题');
  }

  // ── 2. 冷却：移动 30 秒、表演 5 秒、自拍 30 秒（各动作独立）──────────────
  {
    const dir = tempDir('genzai-pet-mind-cooldown-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir, baseSettings());
    const { brain } = harness({ stateDir: dir, clock: () => clock });
    ok(brain.homePet({ action: 'come' }).ok === true, '第一次 come 成功');
    clock += 10000;
    const cooling = brain.homePet({ action: 'come' });
    ok(cooling.ok === false && cooling.code === 'PET_ACTION_COOLDOWN', '10 秒内再 come → PET_ACTION_COOLDOWN');
    ok(brain.homePet({ action: 'back' }).ok === true, 'back 是独立冷却（come 冷却中仍可）');
    clock += 21000;
    ok(brain.homePet({ action: 'come' }).ok === true, '31 秒后 come 可再用');
    ok(brain.homePet({ action: 'pose', motion: 'click' }).ok === true, 'pose 首次成功');
    clock += 4000;
    ok(brain.homePet({ action: 'pose', motion: 'click' }).code === 'PET_ACTION_COOLDOWN', 'pose 5 秒冷却内被拒');
    clock += 4000;
    ok(brain.homePet({ action: 'pose', motion: 'click' }).ok === true, 'pose 6 秒后可再用');
    ok(brain.homePet({ action: 'selfie' }).ok === true, 'selfie 首次成功');
    clock += 10000;
    ok(brain.homePet({ action: 'selfie' }).code === 'PET_ACTION_COOLDOWN', 'selfie 30 秒冷却内被拒');
  }

  // ── 3. 不占说话额度；剩余额度只被 say/act/look 消耗 ────────────────────
  {
    const dir = tempDir('genzai-pet-mind-rate-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir, baseSettings());
    const { brain } = harness({ stateDir: dir, clock: () => clock });
    for (let i = 0; i < PET_RATE.perHour; i += 1) ok(brain.homePet({ action: 'say', text: `第 ${i + 1} 句` }).ok === true, `say ${i + 1} 成功`);
    ok(brain.homePet({ action: 'say', text: `第 ${PET_RATE.perHour + 1} 句` }).code === 'PET_RATE_LIMIT', `第 ${PET_RATE.perHour + 1} 次 say → PET_RATE_LIMIT`);
    clock += 31000;
    const move = brain.homePet({ action: 'come' });
    ok(move.ok === true && move.remaining === 0, '额度用完时移动仍可执行（不占 say 额度）');
    brain.ackDirective(move.directive.id);
    clock += 10000;
    ok(brain.homePet({ action: 'pose', motion: 'happy' }).ok === true, 'pose 在 say 额度用完时仍可执行');
    clock += 10000;
    ok(brain.homePet({ action: 'expression', expression: 'question' }).ok === true, 'expression 在 say 额度用完时仍可执行');
    const quiet = brain.homePet({ action: 'quiet' });
    ok(quiet.ok === true, 'quiet 是安全动作，不占额度');
  }

  // ── 4. 互锁：安静/专注/全屏/工作；显式 main 不被 turnActive 挡 ───────────
  {
    const dir = tempDir('genzai-pet-mind-gates-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir, baseSettings());
    const baseSup = { ok: true, character: { id: 'c1', name: '小鲸鱼' }, main: { running: true, waiting: true }, work: {}, paint: {} };
    const focused = harness({
      stateDir: dir, clock: () => clock,
      desktopBrief: null,
      supervisor: baseSup,
    });
    focused.desktop.stateForPage = () => ({ ok: true, focus: true, fullscreen: false, last: null });
    ok(focused.brain.homePet({ action: 'come' }).code === 'PET_FOCUS', '专注 → come PET_FOCUS');
    ok(focused.brain.homePet({ action: 'pose', motion: 'click' }).code === 'PET_FOCUS', '专注 → pose PET_FOCUS');
    ok(focused.brain.homePet({ action: 'hide' }).ok === true, '专注时 hide 仍可（只动窗口）');
    ok(focused.brain.homePet({ action: 'show' }).ok === true, '专注时 show 仍可');
    ok(focused.brain.homePet({ action: 'status' }).ok === true, '专注时 status 仍可');
    ok(focused.brain.homePet({ action: 'quiet' }).ok === true, '专注时 quiet 仍可');

    const full = harness({ stateDir: dir, clock: () => clock, supervisor: baseSup });
    full.desktop.stateForPage = () => ({ ok: true, focus: false, fullscreen: true, last: { fullscreen: true } });
    ok(full.brain.homePet({ action: 'come' }).code === 'PET_FULLSCREEN', '全屏 → come PET_FULLSCREEN');

    const working = harness({ stateDir: dir, clock: () => clock, supervisor: { ...baseSup, work: { running: true } } });
    ok(working.brain.homePet({ action: 'stand' }).code === 'PET_WORKING', '工作/画画中 → stand PET_WORKING');

    const busy = harness({ stateDir: dir, clock: () => clock, supervisor: { ...baseSup, main: { ...baseSup.main, turnActive: true } } });
    ok(busy.brain.homePet({ action: 'come' }).ok === true, '主循环 turnActive 时显式 come 仍可用（P66 R27）');
    ok(busy.brain.homePet({ action: 'say', text: '在呢' }).ok === true, '主循环 turnActive 时显式 say 仍可用');
    ok(busy.brain.homePet({ action: 'say', text: '主动', source: 'proactive', internal: true }).code === 'PET_BUSY', '主动开口 turnActive → PET_BUSY');

    writePetSettings(dir, { quiet: { enabled: true, from: '00:00', to: '23:59' } });
    const quiet = harness({ stateDir: dir, clock: () => clock, supervisor: baseSup });
    ok(quiet.brain.homePet({ action: 'come' }).code === 'PET_QUIET', '安静时段 → come PET_QUIET');
    ok(quiet.brain.homePet({ action: 'hide' }).ok === true, '安静时段 hide 仍可');
    writePetSettings(dir, baseSettings());
    const muted = harness({ stateDir: dir, clock: () => clock, supervisor: baseSup });
    ok(muted.brain.homePet({ action: 'quiet' }).ok === true, 'quiet 收下');
    ok(muted.brain.homePet({ action: 'come' }).code === 'PET_QUIET', 'quiet 后 10 分钟内移动被拒');

    const offline = harness({ stateDir: dir, clock: () => clock, supervisor: baseSup, running: false });
    ok(offline.brain.homePet({ action: 'come' }).code === 'PET_OFFLINE', '桌宠没运行 → PET_OFFLINE');
    ok(offline.brain.homePet({ action: 'say', text: '嗨' }).ok === true, '说话仍由限额/安静闸门决定（不额外挡）');
  }

  // ── 5. 指令回执 + status 显示失败原因 ─────────────────────────────────
  {
    const dir = tempDir('genzai-pet-mind-ack-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir, baseSettings());
    const { brain } = harness({ stateDir: dir, clock: () => clock });
    const come = brain.homePet({ action: 'come' });
    const pending = brain.pendingDirective();
    ok(pending?.id === come.directive.id, 'pendingDirective 与 home_pet 返回同一条');
    const acked = brain.ackDirective(pending.id, { ok: false, code: 'PET_MOVE_BLOCKED', reason: 'drag' });
    ok(acked.ok === true, 'ackDirective 接受失败回执');
    ok(brain.pendingDirective() === null, '回执后指令清空');
    const page = brain.stateForPage();
    ok(page.lastAck?.ok === false && page.lastAck?.code === 'PET_MOVE_BLOCKED' && page.lastAck?.reason === 'drag', 'stateForPage 记录最近回执');
    ok(brain.homePet({ action: 'status' }).text.includes('失败（PET_MOVE_BLOCKED）'), 'status 显示最近失败原因');
    ok(brain.ackDirective(999999).ok === false, '未知指令回执 → ok:false');
    ok(brain.stateForPage().actions.includes('status') && brain.stateForPage().cooldowns.come, '页面数据带动作表/冷却');
  }

  // ── 6. 时间感/桌面感分类 ──────────────────────────────────────────────
  {
    const at = (h, m = 0) => new Date(2026, 5, 1, h, m, 0).getTime();
    ok(classifyDayPart(at(7)) === 'morning', '07:00 → morning');
    ok(classifyDayPart(at(14)) === 'day', '14:00 → day');
    ok(classifyDayPart(at(19)) === 'evening', '19:00 → evening');
    ok(classifyDayPart(at(23, 30)) === 'late' && classifyDayPart(at(2)) === 'late', '23:30/02:00 → late');
    ok(classifyDesktopApp('Steam.exe', 'steam.exe') === 'game', 'Steam → game');
    ok(classifyDesktopApp('vlc.exe', 'vlc.exe') === 'video', 'vlc → video');
    ok(classifyDesktopApp('Code.exe', 'code.exe') === 'work', 'Code → work');
    ok(classifyDesktopApp('WeChat.exe', 'wechat.exe') === 'chat', 'WeChat → chat');
    ok(classifyDesktopApp('', '') === 'unknown', '空应用名 → unknown');
    ok(autonomySettings({}).enabled === true && autonomySettings({ autonomy: { enabled: false } }).enabled === false, 'autonomySettings 默认开/可关');
  }

  // ── 7. 自主：早上一次/天、深夜不主动、久坐 50 分钟、桌面感不念标题 ─────────
  {
    const dir = tempDir('genzai-pet-mind-autonomy-');
    let clock = new Date(2026, 5, 1, 7, 0, 0).getTime();
    writePetSettings(dir, baseSettings());
    const morning = harness({ stateDir: dir, clock: () => clock });
    const first = directiveAfterTick(morning.brain);
    ok(first?.kind === 'say' && Boolean(first.text), '早上第一次 tick 主动打招呼');
    ok(morning.brain.stateForPage().autonomy.morningDay === '2026-6-1'
      || morning.brain.stateForPage().autonomy.morningDay === '2026-06-01', '早上打招呼记当天');
    morning.brain.ackDirective(first.id);
    const second = directiveAfterTick(morning.brain);
    ok(second === null, '同一天早上不再重复打招呼');

    const lateDir = tempDir('genzai-pet-mind-late-');
    const late = harness({ stateDir: lateDir, clock: () => new Date(2026, 5, 1, 23, 30, 0).getTime() });
    late.brain.tick();
    ok(late.brain.stateForPage().autonomy.late === true && late.brain.stateForPage().autonomy.dayPart === 'late', '深夜标记 late');
    ok(/深夜/.test(late.brain.homePet({ action: 'status' }).text), 'status 深夜轻声');

    const sitDir = tempDir('genzai-pet-mind-sit-');
    let sitClock = new Date(2026, 5, 1, 9, 0, 0).getTime();
    writePetSettings(sitDir, baseSettings());
    const sitHarness = harness({ stateDir: sitDir, clock: () => sitClock, idleMs: 1000 });
    let sitAt = 0;
    for (let minute = 0; minute <= 70; minute += 5) {
      sitClock = new Date(2026, 5, 1, 9, minute, 0).getTime();
      sitHarness.brain.tick();
      if (!sitAt && sitHarness.brain.stateForPage().autonomy.lastReason === 'sit') sitAt = minute;
    }
    ok(sitAt >= 50, `久坐 ≥50 分钟才提醒（第 ${sitAt} 分钟）`);
    ok(sitHarness.brain.stateForPage().autonomy.lastSitAt > 0, '久坐提醒记录一次');
    const sitAfter = sitHarness.brain.stateForPage().autonomy.lastSitAt;
    for (let minute = 75; minute <= 100; minute += 5) {
      sitClock = new Date(2026, 5, 1, 9, minute, 0).getTime();
      sitHarness.brain.tick();
    }
    ok(sitHarness.brain.stateForPage().autonomy.lastSitAt === sitAfter, '2 小时内不重复久坐提醒');
    sitHarness.brain.tick();
    ok(sitHarness.brain.stateForPage().autonomy.enabled === true, '自主状态可见');

    const resetHarness = harness({ stateDir: sitDir, clock: () => sitClock, idleMs: 10 * 60 * 1000 });
    resetHarness.brain.tick();
    ok(resetHarness.brain.stateForPage().autonomy.activeMinutes === 0, '键鼠空闲 ≥5 分钟 → 连续使用清零');

    const gameDir = tempDir('genzai-pet-mind-game-');
    let gameClock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(gameDir, baseSettings());
    const game = harness({
      stateDir: gameDir,
      clock: () => gameClock,
      desktopBrief: { ok: true, app: 'Steam.exe', process: 'steam.exe', title: '机密标题', titleAvailable: true, fullscreen: false, focus: false, locked: false },
    });
    let gameSaid = '';
    for (let minute = 0; minute <= 25; minute += 5) {
      gameClock = new Date(2026, 5, 1, 12, minute, 0).getTime();
      game.brain.tick();
      if (!gameSaid && game.brain.stateForPage().autonomy.lastReason === 'desktop:game') gameSaid = 'game';
    }
    ok(game.brain.stateForPage().autonomy.desktopCategory === 'game', '桌面感识别游戏（只看应用名）');
    ok(gameSaid === 'game', '游戏稳定 10 分钟后搭话一次');
    const status = game.brain.homePet({ action: 'status' });
    ok(/Steam\.exe/.test(status.text) && !status.text.includes('机密标题'), 'status 只报应用名、不报标题');

    // 工作类目闭嘴：Code.exe 稳定再久也不主动搭话。
    const workDir = tempDir('genzai-pet-mind-work-');
    let workClock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(workDir, baseSettings());
    const work = harness({
      stateDir: workDir,
      clock: () => workClock,
      desktopBrief: { ok: true, app: 'Code.exe', process: 'code.exe', title: '机密标题', titleAvailable: true },
    });
    for (let minute = 0; minute <= 30; minute += 5) {
      workClock = new Date(2026, 5, 1, 12, minute, 0).getTime();
      work.brain.tick();
    }
    const workPage = work.brain.stateForPage();
    ok(workPage.autonomy.desktopCategory === 'work' && workPage.autonomy.lastReason !== 'desktop:work', '工作类目不搭话（工作闭嘴）');

    const offDir = tempDir('genzai-pet-mind-off-');
    let offClock = new Date(2026, 5, 1, 7, 0, 0).getTime();
    writePetSettings(offDir, baseSettings({ autonomy: { enabled: false }, talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true } }));
    const off = harness({ stateDir: offDir, clock: () => offClock });
    off.brain.tick();
    ok(off.brain.stateForPage().autonomy.enabled === false, '自主总开关可关');
    ok(off.brain.stateForPage().autonomy.lastReason === '', '自主关闭时不发生时间感搭话');
  }

  // ── 8. 状态气泡：按相位边沿只出一次、可关、done 不刷屏、相位变化再出 ─────
  {
    const dir = tempDir('genzai-pet-mind-bubble-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir, baseSettings());
    const sup = { ok: true, character: { id: 'c1', name: '小鲸鱼' }, main: { running: true, turnActive: true, toolActive: true }, work: {}, paint: {} };
    const h = harness({ stateDir: dir, clock: () => clock, supervisor: sup });
    h.brain.tick();
    ok(h.brain.stateForPage().statusBubble.text === '', 'thinking/tool 前 3 秒不出气泡');
    clock += 4000;
    h.brain.tick();
    const bubble = h.brain.stateForPage().statusBubble;
    ok(bubble.enabled === true && bubble.phase === 'tool' && Boolean(bubble.text), 'tool 持续 4 秒 → 状态气泡');
    ok(!/机密|标题/.test(bubble.text), '气泡只有短句，没有标题/正文');
    const revision = bubble.revision;
    clock += 10000;
    h.brain.tick();
    ok(h.brain.stateForPage().statusBubble.revision === revision, '同一相位 14 秒不重复刷气泡');

    writePetSettings(dir, { talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: false } });
    h.brain.tick();
    ok(h.brain.stateForPage().statusBubble.enabled === false && h.brain.stateForPage().statusBubble.text === '', '状态气泡可关');

    // done 稳定 60 秒：只 1 条；过期不再 pick；相位变化（done→tool→done）才再出第 2 条。
    const doneDir = tempDir('genzai-pet-mind-done-');
    let doneClock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(doneDir, baseSettings());
    const doneSup = { ok: true, character: { id: 'c1', name: '小鲸鱼' }, main: { running: true, turnActive: true }, work: {}, paint: {} };
    const doneH = harness({ stateDir: doneDir, clock: () => doneClock, supervisor: doneSup });
    doneH.brain.tick();
    doneSup.main = { running: true, turnActive: false };
    doneClock += 1000;
    doneH.brain.tick();
    const firstDone = doneH.brain.stateForPage().statusBubble;
    ok(firstDone.phase === 'done' && Boolean(firstDone.text), 'done 立即出状态气泡');
    for (let elapsed = 0; elapsed < 60; elapsed += 2) {
      doneClock += 2000;
      doneH.brain.tick();
    }
    const afterMinute = doneH.brain.stateForPage().statusBubble;
    ok(afterMinute.revision === firstDone.revision, 'done 持续 60 秒 revision 不增（不再每 6 秒重播）');
    ok(afterMinute.text === '', 'done 过期后文字清空，且不再 pick 同一相位');
    // 先让 done 的 5 秒保持窗口过去（不再 tick 6 秒），再进入新的 done 相位。
    doneClock += 6000;
    doneSup.main = { running: true, turnActive: true };
    doneH.brain.tick();
    doneSup.main = { running: true, turnActive: false };
    doneClock += 2000;
    doneH.brain.tick();
    const secondDone = doneH.brain.stateForPage().statusBubble;
    ok(secondDone.phase === 'done' && secondDone.revision === firstDone.revision + 1 && Boolean(secondDone.text),
      '相位变化重新进入 done 才再出第 2 条');
  }

  // ── 8b. 帧包映射：POSE/EXPRESSION 都指向当前帧包真实存在的动作 ──────────
  {
    const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const mainSource = fs.readFileSync(
      path.join(rootDir, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'main.js'),
      'utf8',
    );
    // P68-S7：动作集合改成“当前帧包 manifest 里有什么”；没有新包时退回老包 7 动作。
    let frameActions = new Set(['idle', 'click', 'drag', 'work', 'sleep', 'scared', 'done']);
    let newPack = false;
    try {
      const packManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'data', 'pet', 'packs', 'genzai-whale', 'manifest.json'), 'utf8'));
      frameActions = new Set((packManifest.actions || []).map((item) => String(item.id)));
      newPack = true;
    } catch {}
    const sliceBetween = (start, end) => {
      const from = mainSource.indexOf(start);
      const to = mainSource.indexOf(end, from + 1);
      return from >= 0 ? mainSource.slice(from, to > 0 ? to : undefined) : '';
    };
    // P70-S5 phase 2：POSE/FRAME_EXPRESSIONS 改为按当前皮肤/帧包重算（跨皮肤回退/热切换），在 refreshFrameDerived 内。
    const derivedBlock = sliceBetween('function refreshFrameDerived', 'refreshFrameDerived();');
    const poseBlock = sliceBetween('  POSE_SCENES = Object.freeze({', '  });');
    const exprBlock = sliceBetween('const EXPRESSION_SCENES', 'const UNSUPPORTED_EXPRESSIONS');
    const sceneValues = (block) => [...block.matchAll(/:\s*'([a-z-]+)'/g)].map((m) => m[1]);
    const poseLiterals = [...poseBlock.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    const semanticKeys = new Set([
      'idle', 'click', 'drag', 'work', 'sleep', 'scared', 'done',
      'pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'wave', 'happy', 'shy', 'angry',
    ]);
    ok(poseLiterals.length >= 10 && poseLiterals.every((token) => frameActions.has(token) || semanticKeys.has(token)),
      'POSE 字面量都是皮肤语义或当前帧包动作（无死映射）');
    ok(sliceBetween('const EXPRESSION_SCENES', 'const UNSUPPORTED_EXPRESSIONS').length > 40,
      'EXPRESSION 近似表保留（未知表情仍明确走 unsupported/近似，不假装真表情）');
    ok(/FRAME_ACTIONS\.has/.test(derivedBlock) && /SKIN\.actions/.test(derivedBlock),
      'POSE 映射数据驱动（皮肤 actions → 帧包动作；老包自动收缩）');
    ok(!/:\s*'(?:blink|caught)'/.test(derivedBlock + exprBlock), '不再映射 blink/caught 空场景');
    ok(!/star:\s*'/.test(exprBlock) && !/blush:\s*'/.test(exprBlock), 'star/blush 不在帧包近似映射里（明确 unsupported）');
    if (newPack) {
      ok(/FRAME_EXPRESSIONS/.test(mainSource) && /manifest\.expressions/.test(mainSource),
        '帧包表情映射读 manifest.expressions（不在代码里硬编码）');
      // P71-S4：帧包映射改为 resolveFrameExpressionTarget（内部先查 manifest/skin，夸张 8 再用基础表情兜底）。
      ok(/frameExpressionAction\(/.test(mainSource) && /resolveFrameExpressionTarget\(expression\)/.test(mainSource),
        'expression 指令先查帧包真表情映射（P71-S4：manifest/skin 优先 + 夸张 8 基础表情兜底）');
      ok(/PET_EXPRESSION_BUSY/.test(mainSource), '表情优先级低于显式 pose/act（busy 明确回执）');
      ok(/FRAME_EXPRESSION_HINT/.test(mainSource) && /PET_EXPRESSION_UNSUPPORTED/.test(mainSource),
        '包里没有的表情仍返回 PET_EXPRESSION_UNSUPPORTED + hint');
      ok(/startBubbleTalk\('reply'\)/.test(mainSource) && /stopBubbleTalk\(/.test(mainSource),
        'talk 随回复气泡起停（showBubbleReply / hideBubble）');
      ok(/frameReducedMotion === true/.test(mainSource) && /frameTalkAvailable/.test(mainSource),
        'reduced-motion 不播口型（明确闸门）');
      ok(/scene === 'talk-start'/.test(fs.readFileSync(path.join(rootDir, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'renderer', 'character.js'), 'utf8')),
        'renderer 接 talk-start（复用 pet:scene，不新造通道）');
    }

    const petSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src');
    const preload = fs.readFileSync(path.join(petSrc, 'preload.cjs'), 'utf8');
    const character = fs.readFileSync(path.join(petSrc, 'renderer', 'character.js'), 'utf8');
    ok(preload.includes("subscribe('pet:expression'"), 'preload 暴露 pet:expression 通道');
    ok(character.includes('api.onExpression') && character.includes("backend !== 'live2d'"), 'renderer 只在 Live2D 处理真表情');
    ok(mainSource.includes("send('pet:expression'") && mainSource.includes('LIVE2D_EXPRESSION_SEMANTIC'),
      'Live2D expression 走皮肤真表情（star/blush 不再静默）');
  }

  // ── 8c. pet-app 状态气泡门：按 phase 去重（host 旧代码换句/更 revision 也不重播）──
  {
    const gate = createStatusBubbleGate();
    let shown = 0;
    for (let i = 0; i < 60; i += 1) {
      const decision = gate.decide({ phase: 'done', text: `第 ${i} 句`, enabled: true });
      if (decision.show) shown += 1;
    }
    ok(shown === 1, '同 phase 换 text 60 次只显示 1 次（旧 host revision 无效）');
    const nextPhase = gate.decide({ phase: 'tool', text: '在弄这个。', enabled: true });
    ok(nextPhase.show === true, 'phase 变化（done→tool）才允许再显示');
    const replySkip = gate.decide({ phase: 'done', text: '好了。', enabled: true, bubbleMode: 'reply' });
    ok(replySkip.show === false, 'reply 期间状态气泡让位');
    const afterReply = gate.decide({ phase: 'done', text: '好了。', enabled: true, bubbleMode: 'hidden' });
    ok(afterReply.show === true, 'reply 收起后同一 phase 仍可显示一次');
    const overrideSkip = gate.decide({ phase: 'tool', text: '在弄这个。', enabled: true, sceneOverrideUntil: Date.now() + 5000 });
    ok(overrideSkip.show === false, '显式动作 override 期间状态气泡让位');
    const afterOverride = gate.decide({ phase: 'tool', text: '在弄这个。', enabled: true, sceneOverrideUntil: 0 });
    ok(afterOverride.show === true, 'override 结束后同一 phase 显示一次');
    const disabled = gate.decide({ phase: 'idle', text: '', enabled: false });
    ok(disabled.show === false, '状态气泡开关关闭时不显示');
    const reenabled = gate.decide({ phase: 'done', text: '好了。', enabled: true });
    ok(reenabled.show === true, '重新打开后新 phase 可显示');
    const samePhaseAgain = gate.decide({ phase: 'done', text: '搞定了。', enabled: true });
    ok(samePhaseAgain.show === false, '重新打开后同一 phase 换句也不重播');
  }

  // ── 9. requestPet 客户端：新动作路由/令牌/状态/图片透传 ─────────────────
  {
    const host = { baseUrl: 'http://127.0.0.1:1/', token: 'tok', api: '/dsh-genzai-sim-agi/pet-api' };
    const seen = [];
    const fakeFetch = (data) => async (url, init) => {
      seen.push({ url, init, body: JSON.parse(init.body || '{}') });
      return { ok: true, status: 200, json: async () => data };
    };
    const come = await requestPet({ host, action: 'come', fetchImpl: fakeFetch({ ok: true, action: 'come', remaining: 6 }) });
    ok(come.ok === true && seen[0].url.endsWith('/pet-api/move') && seen[0].body.to === 'come', 'come 走 /move + to');
    await requestPet({ host, action: 'pose', motion: 'wave', seconds: 5, fetchImpl: fakeFetch({ ok: true, action: 'pose', backend: 'frame', mode: 'frame', degraded: false }) });
    ok(seen[1].url.endsWith('/pet-api/pose') && seen[1].body.motion === 'wave', 'pose 走 /pose');
    const expr = await requestPet({ host, action: 'expression', expression: 'question', fetchImpl: fakeFetch({ ok: true, action: 'expression', expression: 'question', backend: 'frame', mode: 'frame-approx', degraded: true }) });
    ok(seen[2].url.endsWith('/pet-api/expression') && seen[2].body.expression === 'question', 'expression 走 /expression');
    ok(expr.backend === 'frame' && expr.mode === 'frame-approx' && expr.degraded === true, 'expression 透传 backend/mode/degraded');
    const status = await requestPet({ host, action: 'status', fetchImpl: fakeFetch({ ok: true, action: 'status', text: '状态：idle' }) });
    ok(seen[3].url.endsWith('/pet-api/status') && status.text === '状态：idle', 'status 走 /status 并透传文字');
    const image = await requestPet({ host, action: 'selfie', fetchImpl: fakeFetch({ ok: true, action: 'selfie', text: '拍好了', image: { mimeType: 'image/png', data: 'iVBORw0KGgo=' }, width: 300, height: 340 }) });
    ok(seen[4].url.endsWith('/pet-api/selfie') && image.image?.data === 'iVBORw0KGgo=' && image.width === 300, 'selfie 走 /selfie 并透传图片块');
    ok(seen.every((item) => item.init.headers['x-pet-token'] === 'tok' && !item.url.includes('token=')), '令牌只在请求头、不进 URL');
    ok(seen.every((item) => Boolean(item.init.signal)), 'BE-41：每个请求都带中止信号（超时兜底）');

    // BE-41：超时/网络错误翻成 PET_TOOL_TIMEOUT；真 AbortSignal 也会兜底（不无限等）。
    const timeoutFetch = async () => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    };
    let timedOut = null;
    try {
      await requestPet({ host, action: 'status', timeoutMs: 20, fetchImpl: timeoutFetch });
    } catch (error) { timedOut = error; }
    ok(timedOut?.code === 'PET_TOOL_TIMEOUT' && /卡住/.test(timedOut?.hint || ''), '超时 → PET_TOOL_TIMEOUT + 可读 hint');

    const hangingFetch = (url, init) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('The operation was aborted due to timeout');
        error.name = 'TimeoutError';
        reject(error);
      }, { once: true });
    });
    const keepAlive = setTimeout(() => {}, 1500);
    let aborted = null;
    try {
      await requestPet({ host, action: 'status', timeoutMs: 1000, fetchImpl: hangingFetch });
    } catch (error) { aborted = error; } finally { clearTimeout(keepAlive); }
    ok(aborted?.code === 'PET_TOOL_TIMEOUT', '挂起的请求会被 AbortSignal 中止（不是永远 pending）');

    let badAction = null;
    try { await requestPet({ host, action: 'fly' }); } catch (error) { badAction = error; }
    ok(badAction?.code === 'PET_ACTION' && /selfie/.test(badAction.hint), '客户端未知动作 → PET_ACTION + 动作表');
    let noHost = null;
    try { await requestPet({ host: null, action: 'come' }); } catch (error) { noHost = error; }
    ok(noHost?.code === 'PET_NOT_READY', '没有 host.json → PET_NOT_READY');
    let limited = null;
    try {
      await requestPet({ host, action: 'come', fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ ok: false, code: 'PET_ACTION_COOLDOWN', error: '等 20 秒', hint: '30 秒冷却' }) }) });
    } catch (error) { limited = error; }
    ok(limited?.code === 'PET_ACTION_COOLDOWN' && limited?.hint === '30 秒冷却', '冷却 code/hint 原样抛给模型');
  }

  // ── 10. 审计：固定字段、不含台词/标题 ─────────────────────────────────
  {
    const dir = tempDir('genzai-pet-mind-audit-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir, baseSettings());
    const h = harness({ stateDir: dir, clock: () => clock });
    h.brain.homePet({ action: 'say', text: '审计不该出现这句' });
    clock += 31000;
    h.brain.homePet({ action: 'come' });
    h.brain.homePet({ action: 'status' });
    h.brain.homePet({ action: 'selfie' });
    clock += 31000;
    h.brain.homePet({ action: 'expression', expression: 'blush' });
    const auditFile = path.join(dir, 'pet', 'audit.jsonl');
    const text = fs.readFileSync(auditFile, 'utf8');
    const rows = text.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    ok(rows.length >= 5, `审计有记录（${rows.length}）`);
    ok(rows.every((row) => Object.keys(row).sort().join(',') === 'action,at,result'), '审计字段固定 {at,action,result}');
    ok(!text.includes('审计不该出现这句') && !text.includes('机密标题'), '审计不含台词/标题');
    ok(rows.some((row) => row.action === 'come') && rows.some((row) => row.action === 'selfie'), '审计记录新动作名');
  }
} finally {
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('genzai-')) {
      try { fs.rmSync(resolved, { recursive: true, force: true }); } catch {}
    }
  }
}

if (failures) {
  console.error(`\n❌ test-pet-mind 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-mind 通过');
