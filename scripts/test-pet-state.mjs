// @domain voice-pet
// @fast
// P66-S6/R19：状态聚合（9 相位/安静/全屏/专注/失败/完成/新文件偷看）纯逻辑门禁。
import assert from 'node:assert/strict';
import {
  PET_PHASES, STATE_TIMINGS, computePetState, publicPetState, isQuietNow,
  recentGateFailure, phaseAction, PEEK_SEQUENCE,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-state.js';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

const settings = { quiet: { enabled: true, from: '23:00', to: '08:00' }, talk: { proactive: false } };
// 用本地时间构造，避免测试机时区影响安静时段判定。
const noon = new Date(2026, 0, 15, 12, 0, 0).getTime();
const lateNight = new Date(2026, 0, 15, 23, 30, 0).getTime();

const base = {
  supervisorStatus: { ok: true, ready: true, character: { id: 'c1', name: '小鲸鱼' }, main: { running: true }, work: {}, paint: {} },
  mainStatus: { running: true },
  settings,
};

function stateOf(extra = {}) {
  return computePetState({ ...base, now: noon, ...extra });
}

// ── 1. 9 相位各 1 次 ───────────────────────────────────────────────────────
{
  const thinking = stateOf({ mainStatus: { running: true, turnActive: true } });
  ok(thinking.phase === 'thinking', '主循环跑（turnActive）→ thinking', thinking.phase);
  ok(thinking.mood === 'curious', 'thinking 心情 curious', thinking.mood);
  ok(thinking.allowed === false && thinking.hints.includes('busy'), 'thinking 不静音但忙，allowed=false');

  const tool = stateOf({ mainStatus: { running: true, turnActive: true, toolActive: true } });
  ok(tool.phase === 'tool', '工具执行 → tool', tool.phase);

  const waiting = stateOf({ mainStatus: { running: true, waiting: true, lastEventAt: noon - 10000 } });
  ok(waiting.phase === 'waiting', '等主人（45 秒内有事件）→ waiting', waiting.phase);
  ok(waiting.allowed === true, 'waiting 时允许她说话', waiting.allowed);
  const staleWaiting = stateOf({ mainStatus: { running: true, waiting: true, lastEventAt: noon - 60000 } });
  ok(staleWaiting.phase === 'idle', 'wait 里 45 秒没事件 → idle', staleWaiting.phase);

  const asking = stateOf({ askingAt: noon - 1000 });
  ok(asking.phase === 'asking', '点她/发消息 → asking', asking.phase);
  const askingOld = stateOf({ askingAt: noon - STATE_TIMINGS.askingMs - 1000 });
  ok(askingOld.phase !== 'asking', 'asking 窗口过了就回普通相位', askingOld.phase);

  const helper = stateOf({ supervisorStatus: { ...base.supervisorStatus, work: { running: true } } });
  ok(helper.phase === 'helper', '工作跑 → helper', helper.phase);
  ok(helper.hints.includes('work'), 'helper 带 work 抑制');
  const paintHelper = stateOf({ supervisorStatus: { ...base.supervisorStatus, paint: { running: true } } });
  ok(paintHelper.phase === 'helper', '画画跑 → helper', paintHelper.phase);

  const queued = stateOf({ mainStatus: { running: true, waiting: true, activeCommands: 2 } });
  ok(queued.phase === 'queued', '有排队任务 → queued', queued.phase);
  ok(queued.hints.includes('queued'), 'queued 带排队提示');

  const previous = { phase: 'thinking', wasTurnActive: true, updatedAt: noon - 1000, changedAt: noon - 3000 };
  const done = stateOf({ mainStatus: { running: true }, previous });
  ok(done.phase === 'done', '回合结束下降沿 → done', done.phase);
  ok(done.mood === 'happy', 'done 心情 happy', done.mood);
  const doneHeld = stateOf({ mainStatus: { running: true }, previous: { ...done, updatedAt: noon - 1000 } });
  ok(doneHeld.phase === 'done', 'done 保持 5 秒', doneHeld.phase);
  const doneExpired = stateOf({ mainStatus: { running: true }, previous: { ...done, updatedAt: noon - STATE_TIMINGS.doneMs - 1000 } });
  ok(doneExpired.phase !== 'done', 'done 窗口过了回落', doneExpired.phase);

  const failed = stateOf({ gateEvents: [{ level: 'L2', kind: 'fault', event: 'bridge-exit', at: new Date(noon - 1000).toISOString() }] });
  ok(failed.phase === 'failed', '最近 L2 故障 → failed', failed.phase);
  ok(failed.hints.includes('failed'), 'failed 带提示');

  const idle = stateOf();
  ok(idle.phase === 'idle', '无事件 → idle', idle.phase);
  ok(PET_PHASES.length === 9 && new Set(PET_PHASES).size === 9, '9 相位不重复');
}

// ── 2. 安静时段（含跨午夜）────────────────────────────────────────────────
{
  ok(isQuietNow(settings, lateNight) === true, '23:30 在安静时段');
  ok(isQuietNow(settings, noon) === false, '12:00 不在安静时段');
  const quietState = stateOf({ now: lateNight });
  ok(quietState.quiet === true && quietState.allowed === false && quietState.hints.includes('quiet'), '安静时段 allowed=false');
  ok(isQuietNow({ quiet: { enabled: false, from: '23:00', to: '08:00' } }, lateNight) === false, '安静关掉就不抑制');
  ok(isQuietNow({ quiet: { enabled: true, from: '08:00', to: '12:00' } }, noon) === false, '非跨午夜区间到点结束');
}

// ── 3. 全屏/专注/锁屏 ─────────────────────────────────────────────────────
{
  const fullscreen = stateOf({ desktop: { last: { fullscreen: true } } });
  ok(fullscreen.allowed === false && fullscreen.hints.includes('fullscreen'), '全屏 allowed=false');
  const focus = stateOf({ desktop: { focus: true } });
  ok(focus.allowed === false && focus.hints.includes('focus'), '专注 allowed=false');
  const locked = stateOf({ desktop: { locked: true } });
  ok(locked.allowed === false && locked.hints.includes('locked'), '锁屏 allowed=false');
}

// ── 4. 闸门事件过滤 + 新文件 peek ─────────────────────────────────────────
{
  const old = recentGateFailure([{ level: 'L3', kind: 'fault', at: new Date(noon - 10 * 60 * 1000).toISOString() }], noon);
  ok(old === null, '10 分钟前的故障不算“刚刚出错”');
  const l0 = recentGateFailure([{ level: 'L0', kind: 'security', at: new Date(noon - 1000).toISOString() }], noon);
  ok(l0 === null, 'L0 正常拒绝不演成 failed');
  const security = recentGateFailure([{ level: 'L2', kind: 'security', at: new Date(noon - 1000).toISOString() }], noon);
  ok(security === null, '安全类 L2 不吓她（只 fault/cost）');
  const peek = stateOf({ peekAt: noon - 1000 });
  ok(peek.phase === 'peek', '新文件事件 → peek', peek.phase);
  ok(peek.lastEvent?.kind === 'peek', 'peek 最近事件只给 kind/at');
  ok(!JSON.stringify(peek).includes('文件名'), '状态里没有文件名');
}

// ── 5. 角色/下发字段 ───────────────────────────────────────────────────────
{
  const state = stateOf();
  ok(state.character.id === 'c1' && state.character.name === '小鲸鱼', '角色取当前运行身份');
  const pub = publicPetState(state);
  ok(pub && pub.wasTurnActive === undefined && pub.changedAt === undefined, '下发给桌宠的字段剥掉内部 transition');
  // P71-S6：新增只读 inner（现有 inner-state 派生的心情/表情/反应提示）；P71-S7：新增 autonomy（好奇/生活相位）；旧字段不变。
  ok(Object.keys(pub).sort().join(',') === ['allowed', 'autonomy', 'character', 'hints', 'inner', 'lastEvent', 'mood', 'phase', 'quiet', 'updatedAt'].sort().join(','), 'publicPetState 字段固定（含 P71-S6 inner / P71-S7 autonomy）');
  ok(pub.inner && pub.inner.available === false && pub.inner.mood === 'calm', '无 inner 快照时回落平静（不报错）');
  ok(pub.autonomy && pub.autonomy.curious === 'idle' && pub.autonomy.life === 'idle', '无自主状态时回落 idle（只白名单相位）');
}

// ── 6. 9 相位 → 帧包动作 ──────────────────────────────────────────────────
{
  const expected = {
    idle: 'idle', thinking: 'work', tool: 'work', waiting: 'idle', asking: 'click',
    helper: 'work', queued: 'idle', done: 'done', failed: 'scared', peek: 'scared',
  };
  for (const [phase, action] of Object.entries(expected)) ok(phaseAction(phase) === action, `${phase} → ${action}`, phaseAction(phase));
  ok(PEEK_SEQUENCE.join('→') === 'scared→sleep→idle', 'peek 用 scared→sleep→idle 代');
}

// ── 7. 1 小时 fake soak：不刷屏、不抛错 ────────────────────────────────────
{
  let previous = null;
  const phases = [];
  for (let minute = 0; minute < 60; minute += 1) {
    const at = noon + minute * 60 * 1000;
    const state = computePetState({ ...base, now: at, previous, mainStatus: { running: true, waiting: true } });
    phases.push(state.phase);
    previous = state;
    assert.ok(state.updatedAt === at);
  }
  ok(phases.every((phase) => phase === 'waiting'), '1 小时没人动 → 一直 waiting，不自己刷 done/failed');
  ok(phases.filter((phase) => phase === 'done').length === 0, 'soak 里没有自发 done');
}

if (failures) {
  console.error(`\n❌ test-pet-state 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-state 通过');
