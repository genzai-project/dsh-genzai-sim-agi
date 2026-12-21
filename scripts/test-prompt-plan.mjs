// P5-R2：提示词计划——阶段过滤、指针模式跳段、主循环常驻/一次性、规则段不注入。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PLATFORM_STAGES, defaultStageFor, normalizeStage, planFor,
} from '../src/prompt-plan.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-plan-'));

try {
  // ── 1. 阶段表 ──────────────────────────────────────────────────────────
  {
    ok(PLATFORM_STAGES.qq.includes('wake') && PLATFORM_STAGES.qq.includes('reminder'), 'QQ 两个阶段');
    ok(defaultStageFor('main') === 'bootstrap' && defaultStageFor('qq') === 'wake', '默认阶段');
    ok(normalizeStage('qq', 'nope') === 'wake', '非法阶段回到默认');
    ok(normalizeStage('bili', 'command') === 'command', '合法阶段保留');
  }

  // ── 2. QQ 首轮/后续/提醒：新 23 段、退役段不注入 ─────────────────────
  {
    const wake = planFor({ characterDir: tmp, platform: 'qq', stage: 'wake', event: 'qq:reason:bootstrap' });
    ok(wake.ok === true && wake.ids[0] === 'self-who' && wake.ids[1] === 'self-unity' && wake.ids[2] === 'qq-head',
      'QQ 首轮前三段是身份/一体性/这一面');
    for (const id of ['qq-head', 'qq-framework', 'qq-tools', 'qq-status', 'qq-wake-steps', 'qq-expression', 'qq-boundary', 'qq-initial-prompt', 'qq-reason-bootstrap']) {
      ok(wake.ids.includes(id), `QQ 首轮包含 ${id}`);
    }
    ok(!wake.ids.includes('qq-rules-pointer') && !wake.ids.includes('anti-ai') && !wake.ids.includes('qq-decision-tree'), 'QQ 退役段不注入');
    ok(!wake.ids.includes('identity') && !wake.ids.includes('safety'), 'QQ 不再内联全局 7 段');

    const later = planFor({ characterDir: tmp, platform: 'qq', stage: 'wake', event: 'qq:reason:timer' });
    ok(!later.ids.includes('qq-framework') && !later.ids.includes('qq-tools'), 'QQ 后续不含框架/工具表');
    ok(later.ids.includes('qq-status') && later.ids.includes('qq-wake-steps') && later.ids.includes('qq-reason-timer'), 'QQ 后续有状态/步骤/原因');

    const reminder = planFor({ characterDir: tmp, platform: 'qq', stage: 'reminder' });
    ok(reminder.ok === true && reminder.ids.includes('spine-loop') && !reminder.ids.includes('qq-reminder'), '提醒含循环、退役提醒不注入');
    ok(reminder.ids.includes('qq-time') && reminder.ids.includes('qq-token') && reminder.ids.includes('qq-head'), '提醒含时间/令牌/身份');
    ok(!reminder.ids.includes('safety') && !reminder.ids.includes('qq-framework'), '提醒不重发安全/框架');
    ok(!reminder.ids.includes('qq-snapshot') && !reminder.ids.includes('qq-rules-pointer'), '提醒不含快照/旧规则指针');
  }

  // ── 4. B站 唤醒 / 命令 ─────────────────────────────────────────────────
  {
    const wake = planFor({ characterDir: tmp, platform: 'bili', stage: 'wake' });
    ok(wake.ids.includes('bili-wake-head') && wake.ids.includes('bili-steps') && wake.ids.includes('bili-framework'),
      'B站 唤醒含生物钟/流程/框架');
    ok(!wake.ids.includes('bili-command-prompt') && !wake.ids.includes('bili-command-guide'), 'B站 唤醒不含命令段');

    const command = planFor({ characterDir: tmp, platform: 'bili', stage: 'command' });
    ok(command.ids.includes('bili-command-prompt') && command.ids.includes('bili-command-guide'), 'B站 命令含命令段/指引');
    ok(!command.ids.includes('bili-steps') && !command.ids.includes('bili-framework') && !command.ids.includes('bili-wake-head'),
      'B站 命令不含流程/框架');
    ok(command.ids.includes('bili-token') && command.ids.includes('bili-language-mode'), 'B站 命令含令牌/语言模式');
  }

  // ── 5. 主循环：第一次启动 / 每次醒来 ─────────────────────────────────
  {
    const resident = planFor({ characterDir: tmp, platform: 'main', stage: 'bootstrap' });
    ok(resident.ids.includes('spine-loop') && resident.ids.includes('spine-recovery')
      && resident.ids.includes('main-framework') && resident.ids.includes('main-tools'), '首次启动含循环/恢复/框架/工具速查');
    ok(!resident.ids.includes('main-tick-steps') && !resident.ids.includes('main-status'), '首次启动不收 tick 专属段');
    const tick = planFor({ characterDir: tmp, platform: 'main', stage: 'tick' });
    ok(tick.ids.includes('spine-heartbeat') && tick.ids.includes('spine-task-ledger') && tick.ids.includes('main-tick-head'), 'tick 含心跳/台账/醒来');
    ok(!tick.ids.includes('main-framework') && !tick.ids.includes('main-tools'), 'tick 不内联框架/完整工具表');
    ok(!tick.ids.includes('main-bootstrap-steps') && !tick.ids.includes('main-pointer') && !tick.ids.includes('main-status'), 'tick 不混入退役段');
    ok(!resident.ids.some((id) => ['main-one-shot-steps', 'main-switches', 'main-start', 'main-loop', 'main-memo', 'main-thoughts'].includes(id)),
      '旧主循环段不再被 plan 选中');
  }

  // ── 6. 工作：阶段合法、布局完整 ───────────────────────────────────────
  {
    const review = planFor({ characterDir: tmp, platform: 'work', stage: 'review' });
    const execute = planFor({ characterDir: tmp, platform: 'work', stage: 'execute' });
    ok(review.ok === true && review.ids.includes('work-now-review'), '审阅阶段用 work-now-review');
    ok(execute.ids.includes('work-now'), '执行阶段用 work-now');
    ok(!review.ids.includes('work-now') && !execute.ids.includes('work-now-review'), '阶段各用各自的可改段');
  }

  // ── 7. 非法平台 ───────────────────────────────────────────────────────
  {
    const bad = planFor({ characterDir: tmp, platform: 'nope' });
    ok(bad.ok === false && bad.ids.length === 0, '非法平台拒绝');
  }

  // ── 8. P55-R8：场景派生 stage/event，场景优先于入参 stage/event ─────────
  {
    const timer = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:timer' });
    ok(timer.ok === true && timer.scenario === 'qq:timer' && timer.scenarioLabel === '定时醒来', '场景回传 id + 中文名');
    ok(timer.stage === 'wake' && timer.event === 'qq:reason:timer', '场景派生 stage/event');
    ok(timer.ids.includes('qq-reason-timer') && !timer.ids.includes('qq-reason-called'), '定时场景只收定时事件段');
    const called = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:called' });
    ok(called.ids.includes('qq-reason-called'), '被叫场景收被叫段');
    const first = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:first' });
    ok(first.ids.includes('qq-reason-bootstrap') && first.ids.includes('qq-framework'), '首次场景收引导段/框架地址');
    const catchup = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:catchup' });
    ok(catchup.ids.includes('qq-reason-catchup'), '补历史场景收补历史段');
    const reminder = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:reminder' });
    ok(reminder.stage === 'reminder' && reminder.ids.includes('qq-head') && reminder.ids.includes('spine-loop'), '提醒场景派生 reminder 阶段');
    // 场景优先：即使同时传错 stage/event，也按场景走。
    const wins = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:called', stage: 'reminder', event: 'qq:reason:timer' });
    ok(wins.stage === 'wake' && wins.event === 'qq:reason:called' && wins.ids.includes('qq-reason-called'), 'scene 优先于 stage/event');
    const wrongFace = planFor({ characterDir: tmp, platform: 'qq', scenario: 'bili:dm' });
    ok(wrongFace.ok === false && wrongFace.code === 'PROMPT_SCENARIO' && wrongFace.ids.length === 0, '跨面场景拒绝');
    const bogus = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:nope' });
    ok(bogus.ok === false && bogus.code === 'PROMPT_SCENARIO', '非法场景 id 拒绝');
    const oldBehavior = planFor({ characterDir: tmp, platform: 'qq', stage: 'wake', event: 'qq:reason:called' });
    ok(oldBehavior.ok === true && oldBehavior.scenario === '' && oldBehavior.event === 'qq:reason:called', '不传场景保持旧 stage/event 行为');
  }

  // ── 8.5 P55-R9：turn 过滤 ─────────────────────────────────────────────
  {
    const first = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:first', turn: 'first' });
    const cont = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:first', turn: 'continue' });
    ok(first.turn === 'first' && cont.turn === 'continue', 'planFor 回传 turn');
    ok(first.ids.includes('qq-framework') && !cont.ids.includes('qq-framework'), '首次含框架、续接不含');
    ok(cont.ids.includes('spine-continue') && !first.ids.includes('spine-continue'), '续接纪律只进续接');
    const workFirst = planFor({ characterDir: tmp, platform: 'work', stage: 'execute', turn: 'first' });
    ok(workFirst.ids.includes('work-framework') && workFirst.ids.includes('work-tools'), '工作固定完整');
    ok(planFor({ characterDir: tmp, platform: 'qq', turn: 'nope' }).turn === '', '非法 turn 按不传处理');
  }

  // ── 9. P55-R8：B站/工作/画画场景 ──────────────────────────────────────
  {
    const dm = planFor({ characterDir: tmp, platform: 'bili', scenario: 'bili:event:dm' });
    ok(dm.ok === true && dm.stage === 'event' && dm.event === 'bili:dm' && dm.ids.includes('bili-event-dm'), 'B站 私信场景');
    const bwake = planFor({ characterDir: tmp, platform: 'bili', scenario: 'bili:wake' });
    ok(bwake.scenarioLabel === '生物钟醒来（含换段续接）' && bwake.ids.includes('bili-wake-head'), 'B站 生物钟场景');
    const bcmd = planFor({ characterDir: tmp, platform: 'bili', scenario: 'bili:command' });
    ok(bcmd.ids.includes('bili-command-prompt'), 'B站 命令场景');
    const workDanger = planFor({ characterDir: tmp, platform: 'work', scenario: 'work:danger' });
    ok(workDanger.stage === 'danger' && workDanger.ids.includes('work-now'), '工作危险确认场景');
    const paint = planFor({ characterDir: tmp, platform: 'paint', scenario: 'paint:task' });
    ok(paint.ids.includes('paint-task'), '画画任务场景');
    const mainWake = planFor({ characterDir: tmp, platform: 'main', scenario: 'main:wake' });
    ok(mainWake.stage === 'tick' && mainWake.ids.includes('spine-heartbeat'), '主循环每次醒来场景');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-plan 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-plan 通过');
