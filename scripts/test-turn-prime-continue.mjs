#!/usr/bin/env node
/**
 * P55-R9：首次/续接分层——段分配、四处运行时长度、工作例外、页面开关。
 * 不读 data/；角色目录用临时空目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROMPT_SEGMENTS, TURN_OVERRIDES, DEFAULT_LAYOUTS, listPromptSegments,
} from '../src/prompt-modules.js';
import { planFor } from '../src/prompt-plan.js';
import { composePrompt } from '../src/prompt-compose.js';
import { createWakeService } from '../src/bridge/wake.js';
import {
  buildMainBootstrapPrompt, buildMainTickPrompt, buildMainResumePrompt,
} from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';
import { buildBiliResumePrompt } from '../plugins/dsh-genzai-sim-agi/lib/scheduler.js';
import { buildPaintResumePrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/paint-runtime.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r9-turn-'));
const config = { kernel: { spinePrompt: true }, timezone: 'Asia/Shanghai' };
const base = { characterName: '小鲸鱼', owner: '主人', characterId: 'c1', characterDir: tmp, token: 'T', config };

function idsOf(platform, turn, stage = '') {
  return planFor({ characterDir: tmp, platform, turn, stage }).ids;
}
function charsOf(platform, ids) {
  const listed = listPromptSegments(tmp, platform);
  const byId = new Map(listed.segments.map((item) => [item.id, item]));
  return ids.reduce((sum, id) => sum + Number(byId.get(id)?.chars || 0), 0);
}
function makeWake() {
  const st = { unread: [{ seq: 1 }], recentMessages: [], lastUnreadSeq: 1, agentToken: 'tok-r9', wakeConfig: {} };
  return createWakeService({
    getCfg: () => ({ socialV2: { wake: { preSleepWaitMs: 300000 } }, timezone: 'Asia/Shanghai' }),
    getCurrentMode: () => 'reserved2',
    getSelfNickname: () => '小鲸鱼',
    getSelfDisplayName: () => '小鲸鱼',
    getSelfUserId: () => '10001',
    getState: () => ({ sessions: {} }),
    setLastWakePromptMeta: () => {},
    getSocialV2State: () => st,
    readCurrentCharacter: () => ({ id: 'c1', dir: tmp, name: '小鲸鱼' }),
    readRoleState: () => ({ role: '小鲸鱼' }),
    groupProfile: () => ({ name: '测试群' }),
    buildHeadTextV2: () => '',
    deliverPrompt: async () => ({ ok: true }), saveSocialV2State: () => {}, log: () => {}, logThrottled: () => {},
    getStickerEntries: () => [], tokenGuardCfg: () => ({ maxOutboundPerTurn: 8 }), isConversationBusyV2: () => false,
    suggestQuietMsV2: () => 0, formatParticipationV2: () => '', formatInitialPromptV2: () => '',
    closurePromptLineV2: () => '', stickerMatchFor: () => '', characterHomeMemoryDigest: () => '',
  });
}

try {
  // ── 1) 段元数据 ─────────────────────────────────────────────────────────
  ok(PROMPT_SEGMENTS.some((item) => item.id === 'spine-continue'), '新增 spine-continue 全局段');
  ok(PROMPT_SEGMENTS.every((item) => ['first', 'continue', 'both'].includes(item.turn)), '所有段都有合法 turn');
  ok(TURN_OVERRIDES.first.includes('self-unity') && TURN_OVERRIDES.first.includes('backend-capabilities'), '首轮骨架在 TURN_OVERRIDES.first');
  ok(TURN_OVERRIDES.continue.join(',') === 'spine-continue', '续接专属只有 spine-continue');
  ok(PROMPT_SEGMENTS.find((item) => item.id === 'self-who')?.turn === 'both', 'self-who 都进');
  ok(PROMPT_SEGMENTS.find((item) => item.id === 'qq-framework')?.turn === 'first', 'qq-framework 仅首次');
  ok(PROMPT_SEGMENTS.find((item) => item.id === 'work-framework')?.turn === 'first', '工作段仅首次');
  ok(PROMPT_SEGMENTS.find((item) => item.id === 'spine-continue')?.turn === 'continue', 'spine-continue 仅续接');
  ok(PROMPT_SEGMENTS.find((item) => item.id === 'qq-notes')?.turn === 'both', 'qq-notes 都进');
  ok(DEFAULT_LAYOUTS.main.includes('spine-continue') && DEFAULT_LAYOUTS.qq.includes('spine-continue'), 'main/qq 布局放 spine-continue');
  ok(DEFAULT_LAYOUTS.bili.includes('spine-continue') && DEFAULT_LAYOUTS.paint.includes('spine-continue'), 'bili/paint 布局放 spine-continue');
  ok(!DEFAULT_LAYOUTS.work.includes('spine-continue'), '工作布局不放 spine-continue');

  // ── 2) planFor turn 过滤 ────────────────────────────────────────────────
  const qqFirst = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:first', turn: 'first' }).ids;
  const qqCont = idsOf('qq', 'continue', 'wake');
  ok(qqFirst.includes('qq-framework') && qqFirst.includes('qq-tools') && qqFirst.includes('qq-checklist'), 'QQ 首次含框架/工具/清单');
  ok(!qqCont.includes('qq-framework') && !qqCont.includes('qq-tools') && !qqCont.includes('qq-checklist'), 'QQ 续接不含框架/工具/清单');
  ok(qqCont.includes('spine-continue') && !qqFirst.includes('spine-continue'), 'spine-continue 只进续接');
  ok(qqCont.includes('qq-expression') && qqCont.includes('qq-language-mode') && qqCont.includes('qq-notes'), 'QQ 续接保留表达/语言/技巧');
  ok(qqCont.includes('qq-head') && qqCont.includes('qq-time') && qqCont.includes('qq-token'), 'QQ 续接保留 head/时间/令牌');
  const mainFirst = idsOf('main', 'first', 'bootstrap');
  const mainCont = idsOf('main', 'continue', 'tick');
  ok(mainFirst.includes('spine-loop') && mainFirst.includes('spine-address-book') && mainFirst.includes('main-tools'), '主循环首次含骨架/地址簿/工具');
  ok(!mainCont.includes('spine-loop') && !mainCont.includes('spine-address-book') && !mainCont.includes('main-tools'), '主循环续接不含骨架/地址簿/工具');
  ok(mainCont.includes('main-time') && mainCont.includes('main-token') && mainCont.includes('spine-heartbeat') && mainCont.includes('spine-continue'), '主循环续接保留时间/令牌/心跳/续接');
  const biliFirst = idsOf('bili', 'first', 'wake');
  const biliCont = idsOf('bili', 'continue', 'wake');
  ok(biliFirst.includes('bili-framework') && biliFirst.includes('bili-tools') && biliFirst.includes('bili-checklist'), 'B站 首次含框架/工具/清单');
  ok(!biliCont.includes('bili-framework') && !biliCont.includes('bili-tools') && !biliCont.includes('bili-checklist'), 'B站 续接不含框架/工具/清单');
  ok(biliCont.includes('bili-language-mode') && biliCont.includes('bili-command-table') && biliCont.includes('spine-continue'), 'B站 续接保留语言/命令表/续接');
  const paintFirst = idsOf('paint', 'first', 'command');
  const paintCont = idsOf('paint', 'continue', 'command');
  ok(paintFirst.includes('paint-framework') && paintFirst.includes('paint-tools'), '画画首次含框架/工具');
  ok(!paintCont.includes('paint-framework') && !paintCont.includes('paint-tools') && paintCont.includes('paint-task'), '画画续接不含框架/工具、保留任务');
  const workFirst = idsOf('work', 'first', 'execute');
  ok(workFirst.includes('work-framework') && workFirst.includes('work-checklist') && workFirst.includes('work-tools'), '工作首次完整');
  ok(planFor({ characterDir: tmp, platform: 'qq', turn: 'first' }).turn === 'first', 'planFor 回传 turn');
  ok(planFor({ characterDir: tmp, platform: 'qq' }).turn === '', '不传 turn 保持旧行为（turn 空）');
  ok(planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:called', turn: 'continue' }).ids.includes('spine-continue'), '场景 + turn 可组合');
  const noTurn = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:first' });
  ok(noTurn.ids.includes('spine-continue') && noTurn.ids.includes('qq-framework'), '不传 turn 时首次/续接段都收（旧行为）');

  // ── 3) 主循环运行时 ─────────────────────────────────────────────────────
  const boot = buildMainBootstrapPrompt(base);
  const tick = buildMainTickPrompt({ ...base, heartbeatText: '【心跳】活跃 0' });
  const resume = buildMainResumePrompt({ ...base, heartbeatText: '【心跳】活跃 0' });
  ok(boot.includes('【我的循环】') && boot.includes('【地址簿】') && boot.includes('【主循环框架】') === false, '首启有循环/地址簿（框架按指针）');
ok(tick.length <= 2400, `P74-R21：主循环 tick ≤2.4k（含安全硬段，实际 ${tick.length}）`);
ok(tick.includes('【精简开场】') && !tick.includes('【我的循环】') && !tick.includes('【任务台账】') && !tick.includes('【地址簿】'), 'P74-R21：tick 有续接纪律、不重发骨架');
  ok(tick.includes('【现在】') && tick.includes('【会话令牌】') && tick.includes('【状态】'), 'tick 保留时间/令牌/状态');
  ok(tick.length < boot.length * 0.6, `tick 比首启短 >40%（${tick.length} vs ${boot.length}）`);
  ok(resume.length <= 1700, `主循环 resume ≤1700（实际 ${resume.length}）`);
  ok(resume.includes('【状态】') && resume.includes('【续接】') && !resume.includes('【我的循环】'), 'resume 短续接');

  // ── 4) QQ 续接 ──────────────────────────────────────────────────────────
  const wake = makeWake();
  const qqText = wake.buildContinuationPromptV2('group:1', 'question', { snapshotBlock: '【本次消息快照】SNAP' });
ok(qqText.length <= 2800, `P74-R21：QQ 续接 ≤2800（含每轮安全边界+快照，实际 ${qqText.length}）`);
  ok(qqText.includes('【精简开场】') && qqText.includes('【QQ 表达】') && qqText.includes('【语言模式】'), 'QQ 续接有纪律/表达/语言模式');
  ok(qqText.includes('SNAP'), 'QQ 续接保留本次快照');
  ok(!qqText.includes('【QQ 框架】') && !qqText.includes('【QQ 工具速查】') && !qqText.includes('【必读清单】'), 'QQ 续接不重发框架/工具/清单');
  // P74-S5 R13：不再限制「一个回合最多再等一次」/不再催收尾；改为说明连续 5 分钟静默自动结束与 followUpAfterMs。
ok(!/最多再等一次/.test(qqText) && /5 分钟没有新消息会自动静默结束/.test(qqText) && /不需要为了结束而特别调用 close/.test(qqText), 'QQ 续接：统一 5 分钟静默口径、去掉 send→wait 次数限制');
  const qqFirstText = wake.buildWakePromptV2('group:1', 'question');
  ok(qqText.length < qqFirstText.length * 0.7, `QQ 续接比首次短 >30%（${qqText.length} vs ${qqFirstText.length}）`);

  // ── 5) B站/画画续接 ────────────────────────────────────────────────────
  const bili = buildBiliResumePrompt({
    eventType: 'dm', data: { dmCount: 2, dmHead: '主人', dmItems: '在吗' },
    token: 'T', characterDir: tmp, config,
  });
  ok(bili.length > 0 && bili.length <= 2000, `B站 续接 ≤2000（实际 ${bili.length}）`);
  ok(/私信|dm/.test(bili), 'B站 续接带本次事件摘要');
  ok(!bili.includes('【B站 框架】') && !bili.includes('【工具速查】'), 'B站 续接不重发框架/工具');
  const paint = buildPaintResumePrompt({
    command: { id: 'p1', state: 'planned', goal: '画猫', payload: { prompt: '一只猫', kind: 'image' } },
    characterDir: tmp, config, token: 'T',
  });
  ok(paint.length > 0 && paint.length <= 1700, `画画 续接 ≤1700（实际 ${paint.length}）`);
  ok(/画猫|一只猫/.test(paint) && /p1/.test(paint), '画画 续接带任务/目标');
  ok(!paint.includes('【画画框架】') && !paint.includes('【画画工具速查】') && !paint.includes('【必读清单】'), '画画 续接不重发框架/工具/清单');

  // ── 6) 页面开关（源码契约）──────────────────────────────────────────────
  const ui = fs.readFileSync(path.join('plugins', 'dsh-genzai-sim-agi', 'src-ui', '08c-prompt-inject.js'), 'utf8');
  ok(ui.includes('qbw-pi-turn') && ui.includes('"首次"') && ui.includes('"续接"'), '页面有首次/续接开关');
  ok(ui.includes('仅首次') && ui.includes('仅续接') && ui.includes('都进'), '段行显示首次/续接分配');
  ok(ui.includes('turn,') && ui.includes('scenarioId ? { scenario: scenarioId } : {}'), '预览请求带 turn');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-turn-prime-continue 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-turn-prime-continue 通过');
