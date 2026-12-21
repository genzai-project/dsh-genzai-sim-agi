// @domain voice-pet
// @fast
// P66-S6/R22：主动开口/安静/限额/1 小时 fake soak/审计字段（pet-brain 真逻辑，全假依赖）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPetBrainService, PET_RATE, PROACTIVE_RATE } from '../plugins/dsh-genzai-sim-agi/lib/pet-brain.js';
import { writePetSettings } from '../plugins/dsh-genzai-sim-agi/lib/pet-config.js';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-brain-test-'));
try {
  let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
  const now = () => clock;
  const desktop = { stateForPage: () => ({ ok: true, focus: false, last: null }) };
  let supervisor = { ok: true, ready: true, character: { id: 'c1', name: '小鲸鱼' }, main: { running: true, waiting: true }, work: {}, paint: {} };
  const petApi = { setPhase: () => {}, setPetState: () => {} };
  const chat = { emit: () => {} };
  const makeBrain = () => createPetBrainService({
    stateDir: dir,
    petRuntime: { status: () => ({ running: true }) },
    petChat: chat,
    petDesktop: desktop,
    gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => supervisor, mainStatus: () => supervisor.main }),
    getPetApi: () => petApi,
    now,
    pluginLog: () => {},
    desktopDir: '',
  });

  writePetSettings(dir, { quiet: { enabled: false, from: '23:00', to: '08:00' }, talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true } });
  const brain = makeBrain();

  // ── 1. 主动开口：只在值得时、≥20 分钟、≤3 次/小时 ─────────────────────
  const seen = new Set();
  const fireTimes = [];
  for (let minute = 0; minute <= 55; minute += 5) {
    clock = new Date(2026, 5, 1, 12, minute, 0).getTime();
    brain.tick();
    const directive = brain.pendingDirective();
    if (directive && !seen.has(directive.id)) {
      seen.add(directive.id);
      fireTimes.push(minute);
    }
  }
  ok(fireTimes.length === 3, `1 小时内主动开口 3 次（${fireTimes.join(',')} 分钟）`);
  ok(fireTimes.every((minute, index) => index === 0 || minute - fireTimes[index - 1] >= 20), '主动开口间隔 ≥20 分钟');
  const page = brain.stateForPage();
  ok(page.proactive.enabled === true && page.proactive.used === 3, '状态卡显示主动已用 3 次');
  ok(page.proactive.perHour === PROACTIVE_RATE.perHour && page.proactive.minGapMinutes === 20, '主动规则 3 次/小时、20 分钟');
  ok(page.fileWatch.enabled === false && page.fileWatch.watching === false, '新文件观察默认关');

  // 安静时段：主动闭嘴（模板也不推）。
  writePetSettings(dir, { quiet: { enabled: true, from: '00:00', to: '23:59' } });
  clock += 2 * 60 * 60 * 1000;
  const beforeQuiet = brain.pendingDirective();
  brain.tick();
  const afterQuiet = brain.pendingDirective();
  ok((beforeQuiet?.id || 0) === (afterQuiet?.id || 0), '安静时段不主动开口');
  const quietSay = brain.say({ text: '在吗', source: 'test' });
  ok(quietSay.ok === false && quietSay.code === 'PET_QUIET', 'home_pet say 安静时段 → PET_QUIET');

  // ── 2. 每小时限额（不含 quiet；P71 验收后 6→12）───────────────────────
  writePetSettings(dir, { quiet: { enabled: false, from: '23:00', to: '08:00' } });
  const brain2 = makeBrain();
  const results = [];
  for (let i = 0; i < PET_RATE.perHour + 1; i += 1) results.push(brain2.say({ text: `第 ${i + 1} 句`, source: 'test' }));
  ok(results.slice(0, PET_RATE.perHour).every((result) => result.ok === true), `前 ${PET_RATE.perHour} 次 say 全成功`);
  ok(results[PET_RATE.perHour].ok === false && results[PET_RATE.perHour].code === 'PET_RATE_LIMIT', `第 ${PET_RATE.perHour + 1} 次 → PET_RATE_LIMIT`);
  ok(results[0].remaining === PET_RATE.perHour - 1 && results[PET_RATE.perHour - 1].remaining === 0, 'remaining 次递减到 0');
  const quietFree = brain2.homePet({ action: 'quiet', source: 'test' });
  ok(quietFree.ok === true && quietFree.remaining === 0, `quiet 不占 ${PET_RATE.perHour} 次额度`);

  // ── 3. 专注/全屏/工作抑制 ─────────────────────────────────────────────
  const deskFocus = { stateForPage: () => ({ ok: true, focus: true, last: null }) };
  const focused = createPetBrainService({
    stateDir: dir, petChat: chat, petDesktop: deskFocus, gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => supervisor, mainStatus: () => supervisor.main }),
    getPetApi: () => petApi, now, pluginLog: () => {}, desktopDir: '',
  });
  ok(focused.say({ text: 'hi' }).code === 'PET_FOCUS', '专注 → PET_FOCUS');
  const deskFull = { stateForPage: () => ({ ok: true, focus: false, last: { fullscreen: true } }) };
  const full = createPetBrainService({
    stateDir: dir, petChat: chat, petDesktop: deskFull, gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => supervisor, mainStatus: () => supervisor.main }),
    getPetApi: () => petApi, now, pluginLog: () => {}, desktopDir: '',
  });
  ok(full.say({ text: 'hi' }).code === 'PET_FULLSCREEN', '全屏 → PET_FULLSCREEN');
  const workingSup = { ...supervisor, work: { running: true } };
  const working = createPetBrainService({
    stateDir: dir, petChat: chat, petDesktop: desktop, gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => workingSup, mainStatus: () => workingSup.main }),
    getPetApi: () => petApi, now, pluginLog: () => {}, desktopDir: '',
  });
  ok(working.say({ text: 'hi' }).code === 'PET_WORKING', '工作/画画中 → PET_WORKING');
  // 主循环在自己的 turn 里显式调 home_pet 时，turnActive 不能把它挡掉；
  // 只有主动开口（source=proactive）才应被 PET_BUSY 抑制。
  const busySup = { ...supervisor, main: { ...supervisor.main, turnActive: true } };
  const busyBrain = createPetBrainService({
    stateDir: dir, petChat: chat, petDesktop: desktop, gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => busySup, mainStatus: () => busySup.main }),
    getPetApi: () => petApi, now, pluginLog: () => {}, desktopDir: '',
  });
  ok(busyBrain.homePet({ action: 'say', source: 'main', text: '在呢' }).ok === true,
    '主循环 turnActive 时显式 home_pet 仍可用');
  ok(busyBrain.homePet({ action: 'say', source: 'proactive', text: '主动', internal: true }).code === 'PET_BUSY',
    '主动开口在 turnActive 时仍 PET_BUSY');
  const quietBrain = createPetBrainService({
    stateDir: dir, petChat: chat, petDesktop: desktop, gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => supervisor, mainStatus: () => supervisor.main }),
    getPetApi: () => petApi, now, pluginLog: () => {}, desktopDir: '',
  });
  ok(quietBrain.homePet({ action: 'quiet' }).ok === true, 'quiet 在专注/全屏/工作时也收');
  ok(quietBrain.say({ text: 'hi' }).code === 'PET_QUIET', 'quiet 后 10 分钟内 say 被拒');

  // ── 4. 新文件偷看（用假事件；不读桌面）────────────────────────────────
  const brain3 = makeBrain();
  const peeked = brain3.triggerPeek('file');
  ok(peeked.ok === true, 'triggerPeek 接受');
  brain3.tick();
  ok(brain3.stateForPage().state.phase === 'peek', 'peek 进入聚合状态');
  ok(typeof brain3.stateForPage().peekLine === 'string' && brain3.stateForPage().peekLine.length > 0, 'peek 带一句台词');
  clock += 25 * 1000;
  brain3.tick();
  ok(brain3.stateForPage().state.phase !== 'peek', 'peek 20 秒后回落');

  // ── 5. 审计：只 {at,action,result}，不含正文 ──────────────────────────
  const auditFile = path.join(dir, 'pet', 'audit.jsonl');
  const auditText = fs.readFileSync(auditFile, 'utf8');
  const rows = auditText.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  ok(rows.length > 6, `审计有记录（${rows.length}）`);
  ok(rows.every((row) => Object.keys(row).sort().join(',') === 'action,at,result'), '审计字段固定 {at,action,result}');
  ok(!auditText.includes('第 1 句') && !auditText.includes('在吗'), '审计不含台词正文');

  // ── 6. P67-S4 扩展：状态/移动/回执/自主/气泡都在同一份状态卡 ────────────
  writePetSettings(dir, { quiet: { enabled: false, from: '23:00', to: '08:00' }, talk: { proactive: false } });
  const s4 = makeBrain();
  const status = s4.homePet({ action: 'status' });
  ok(status.ok === true && /状态：/.test(status.text), 'home_pet status 回文字状态');
  const pageBefore = s4.stateForPage();
  ok(pageBefore.actions.includes('selfie') && pageBefore.actions.includes('status'), '状态卡带 14 个动作');
  ok(pageBefore.autonomy && pageBefore.statusBubble, '状态卡带自主/状态气泡');
  clock += 31000;
  const come = s4.homePet({ action: 'come' });
  ok(come.ok === true && come.directive?.kind === 'move' && come.directive?.to === 'come', '状态卡 brain 也能下移动指令');
  ok(s4.stateForPage().remaining === pageBefore.remaining, '移动不占说话额度');
  s4.ackDirective(come.directive.id, { ok: false, code: 'PET_MOVE_BLOCKED', reason: 'drag' });
  ok(s4.stateForPage().lastAck?.code === 'PET_MOVE_BLOCKED', '回执失败记录在状态卡');

  // ── 7. BE-3：相位没变但 quiet/allowed/hints 翻转也要推；全没变不重复推 ──
  {
    writePetSettings(dir, { quiet: { enabled: false, from: '23:00', to: '08:00' }, talk: { proactive: false } });
    clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    const pushes = [];
    const recorder = { setPhase: () => {}, setPetState: (state) => pushes.push(state) };
    const brain4 = createPetBrainService({
      stateDir: dir, petRuntime: { status: () => ({ running: true }) }, petChat: chat, petDesktop: desktop,
      gateEvents: { snapshot: () => ({ events: [] }) },
      getSupervisor: () => ({ status: () => supervisor, mainStatus: () => supervisor.main }),
      getPetApi: () => recorder, now, pluginLog: () => {}, desktopDir: '',
    });
    brain4.tick();
    ok(pushes.length === 1 && pushes[0].quiet === false, '首次 tick 推一帧');
    const first = pushes[0];
    brain4.tick();
    ok(pushes.length === 1, '状态没变不重复推（updatedAt 每轮都变，不算变化）');
    // 相位仍是 idle，只翻转安静/允许/hints（以前这一帧会被丢掉）。
    writePetSettings(dir, { quiet: { enabled: true, from: '00:00', to: '23:59' } });
    brain4.tick();
    ok(pushes.length === 2, 'quiet/allowed/hints 翻转 → 立刻推新快照');
    ok(pushes[1].phase === first.phase && pushes[1].quiet === true && pushes[1].allowed === false
      && pushes[1].hints.includes('quiet'), '新快照带 quiet=true / allowed=false / hints=quiet');
    brain4.tick();
    ok(pushes.length === 2, '同一状态连续 tick 仍不重复推');
  }

  // ── 8. BE-47：抑制判定对 stateForPage 只取一次快照 ───────────────────────
  {
    writePetSettings(dir, { quiet: { enabled: false, from: '23:00', to: '08:00' } });
    let calls = 0;
    const countingDesktop = { stateForPage: () => { calls += 1; return { ok: true, focus: false, last: null }; } };
    const brain5 = createPetBrainService({
      stateDir: dir, petRuntime: { status: () => ({ running: true }) }, petChat: chat, petDesktop: countingDesktop,
      gateEvents: { snapshot: () => ({ events: [] }) },
      getSupervisor: () => ({ status: () => supervisor, mainStatus: () => supervisor.main }),
      getPetApi: () => petApi, now, pluginLog: () => {}, desktopDir: '',
    });
    const said = brain5.say({ text: '在吗', source: 'test' });
    ok(said.ok === true, 'say 正常放行');
    ok(calls === 1, `suppression 一轮只取一次桌面快照（实际 ${calls} 次）`);
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-pet-brain 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-brain 通过');
