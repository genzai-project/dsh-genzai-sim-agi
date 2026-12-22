// P55-R8：提示词场景模型（25 场景 / 五面覆盖 / 默认 / 非法 id / QQ 全 reason 映射）。
import {
  SCENARIOS, SCENARIO_GROUPS, SCENARIO_PLATFORM_LABELS,
  scenariosFor, resolveScenario, scenarioForStageEvent, defaultScenarioFor,
  scenarioLabelOf, qqSceneForReason, wechatSceneForReason,
} from '../src/prompt-scenarios.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

try {
  // ── 1. 总量与七面覆盖（main 2 / qq 5 / wechat 5 / bili 11 / work 6 / paint 1 / game 4） ──
  ok(SCENARIOS.length === 34, `场景共 34 个（P80-S6 加游戏 4 个；${SCENARIOS.length}）`);
  const ids = SCENARIOS.map((item) => item.id);
  ok(new Set(ids).size === ids.length, '场景 id 唯一');
  ok(SCENARIOS.every((item) => item.label && !item.label.includes(':')), '每个场景都有中文名，且名字不露原始键');
  ok(SCENARIOS.every((item) => SCENARIO_PLATFORM_LABELS[item.platform]), '每个场景的 platform 合法');
  ok(SCENARIOS.every((item) => item.id.startsWith(`${item.platform}:`)), '场景 id 前缀等于所属面');
  ok(SCENARIOS.every((item) => typeof item.stage === 'string' && item.stage.length > 0), '每个场景都有 stage');
  ok(SCENARIOS.every((item) => [true, false].includes(item.default)), 'default 是布尔值');
  const expectedCounts = { main: 2, qq: 5, wechat: 5, bili: 11, work: 6, paint: 1, game: 4 };
  for (const [platform, count] of Object.entries(expectedCounts)) {
    ok(scenariosFor(platform).length === count, `${platform} 场景数 ${count}`);
  }
  ok(scenariosFor('nope').length === 0, '非法面返回空场景表');
  ok(scenariosFor('').length === 0, '空面返回空场景表');

  // ── 2. 分组（页面 optgroup） ───────────────────────────────────────────
  ok(SCENARIO_GROUPS.length === 7, '七面场景分组');
  ok(SCENARIO_GROUPS.map((group) => group.platform).join(',') === 'main,qq,wechat,bili,work,paint,game', '分组顺序稳定（游戏在最后）');
  ok(SCENARIO_GROUPS.every((group) => group.label === SCENARIO_PLATFORM_LABELS[group.platform]), '分组中文名来自同一张表');
  ok(SCENARIO_GROUPS.every((group) => group.scenarios.length === expectedCounts[group.platform]), '分组场景数与面一致');
  ok(SCENARIO_GROUPS.flatMap((group) => group.scenarios).length === 34, '分组展开正好 34 个');

  // ── 3. 默认场景（每面一个） ───────────────────────────────────────────
  ok(SCENARIOS.filter((item) => item.default).length === 7, '七个默认场景（每面一个）');
  ok(defaultScenarioFor('main')?.id === 'main:wake', '主循环默认「每次醒来」');
  ok(defaultScenarioFor('qq')?.id === 'qq:called', 'QQ 默认「被叫醒」');
  ok(defaultScenarioFor('wechat')?.id === 'wechat:called', '微信默认「被叫醒」');
  ok(defaultScenarioFor('bili')?.id === 'bili:wake', 'B站 默认「生物钟醒来」');
  ok(defaultScenarioFor('work')?.id === 'work:execute', '工作默认「执行」');
  ok(defaultScenarioFor('paint')?.id === 'paint:task', '画画默认「画画任务」');
  ok(defaultScenarioFor('game')?.id === 'game:boot', '游戏默认「进游戏（开场）」');
  ok(defaultScenarioFor('nope') === null, '非法面没有默认场景');
  ok(SCENARIO_GROUPS.every((group) => group.scenarios.filter((item) => item.default).length === 1), '每个分组恰好一个默认');

  // ── 4. resolveScenario / scenarioForStageEvent ────────────────────────
  ok(resolveScenario('qq', 'qq:timer')?.label === '定时醒来', 'resolveScenario 命中');
  ok(resolveScenario('qq', 'qq:nope') === null, '未知 id 返回 null');
  ok(resolveScenario('qq', 'bili:dm') === null, '跨面 id 返回 null');
  ok(resolveScenario('', 'qq:called') === null, '空面返回 null');
  ok(resolveScenario('qq', '') === null, '空 id 返回 null');
  ok(scenarioForStageEvent('qq', 'wake', 'qq:reason:called')?.id === 'qq:called', 'QQ 被叫反查');
  ok(scenarioForStageEvent('qq', 'wake', 'qq:reason:bootstrap')?.id === 'qq:first', 'QQ 首次反查');
  ok(scenarioForStageEvent('qq', 'wake', 'qq:reason:timer')?.id === 'qq:timer', 'QQ 定时反查');
  ok(scenarioForStageEvent('qq', 'wake', 'qq:reason:catchup')?.id === 'qq:catchup', 'QQ 补历史反查');
  ok(scenarioForStageEvent('qq', 'reminder', '')?.id === 'qq:reminder', 'QQ 提醒反查');
  ok(scenarioForStageEvent('bili', 'event', 'bili:dm')?.id === 'bili:event:dm', 'B站 事件反查');
  ok(scenarioForStageEvent('bili', 'wake', '')?.id === 'bili:wake', 'B站 生物钟反查');
  ok(scenarioForStageEvent('bili', 'event', 'bili:nope') === null, 'B站 未知事件反查 null');
  ok(scenarioForStageEvent('work', 'execute', '')?.id === 'work:execute', '工作执行反查');
  ok(scenarioForStageEvent('paint', 'command', '')?.id === 'paint:task', '画画任务反查');
  ok(scenarioForStageEvent('nope', 'wake', '') === null, '非法面反查 null');
  // P73-S2：微信 5 个场景（首次/续接/被叫/派单/补历史）按 stage+event 反查。
  ok(scenarioForStageEvent('wechat', 'wake', 'wechat:reason:bootstrap')?.id === 'wechat:first', '微信首次反查');
  ok(scenarioForStageEvent('wechat', 'wake', 'wechat:reason:called')?.id === 'wechat:called', '微信被叫反查');
  ok(scenarioForStageEvent('wechat', 'wake', 'wechat:reason:command')?.id === 'wechat:command', '微信派单反查');
  ok(scenarioForStageEvent('wechat', 'wake', 'wechat:reason:catchup')?.id === 'wechat:catchup', '微信补历史反查');
  ok(scenarioForStageEvent('wechat', 'continue', '')?.id === 'wechat:continue', '微信续接反查');
  ok(wechatSceneForReason('bootstrap') === 'wechat:first' && wechatSceneForReason('command') === 'wechat:command'
    && wechatSceneForReason('history') === 'wechat:catchup' && wechatSceneForReason('private') === 'wechat:called'
    && wechatSceneForReason('') === '', '微信 reason → 场景映射');
  ok(scenarioLabelOf('qq', 'qq:catchup') === '补历史', 'scenarioLabelOf 给中文名');
  ok(scenarioLabelOf('qq', 'qq:nope') === '', 'scenarioLabelOf 未知 id 返回空串');

  // ── 5. QQ 全部 reason → 4 类场景 ─────────────────────────────────────
  const called = ['private', 'anyMessage', 'atMention', 'nameMention', 'question', 'probability',
    'poke', 'admin', 'manual', 'keyword:小鲸鱼', 'speaker:群友A', 'futureReasonX'];
  for (const reason of called) {
    ok(qqSceneForReason(reason) === 'qq:called', `reason ${reason} → 被叫醒`);
  }
  ok(qqSceneForReason('bootstrap') === 'qq:first', 'bootstrap → 首次唤醒');
  ok(qqSceneForReason('timeout') === 'qq:timer', 'timeout → 定时醒来');
  ok(qqSceneForReason('replyCheck') === 'qq:timer', 'replyCheck → 定时醒来');
  ok(qqSceneForReason('history') === 'qq:catchup', 'history → 补历史');
  ok(qqSceneForReason('backlog') === 'qq:catchup', 'backlog → 补历史');
  ok(qqSceneForReason('') === '', '空 reason 返回空串（调用方走兜底/旧行为）');
  ok(qqSceneForReason(null) === '', 'null reason 返回空串');
  ok(qqSceneForReason('  ') === '', '空白 reason 返回空串');
  ok(qqSceneForReason('keyword:') === 'qq:called', 'keyword 子类型仍归被叫');
  ok(qqSceneForReason('speaker:') === 'qq:called', 'speaker 子类型仍归被叫');
  // proactiveCheck 死枝：映射表里没有它，但未知兜底也是被叫，不会再产生「主动机会」段。
  ok(qqSceneForReason('proactiveCheck') === 'qq:called', 'proactiveCheck 死枝归未知兜底（被叫）');
  ok(!SCENARIOS.some((item) => item.stage === 'event' && item.platform === 'qq'), 'QQ 不再有 event 阶段场景');

  // ── 6. 场景与 QQ 映射闭合：所有映射结果都是已注册场景 ─────────────────
  const reasonSamples = ['bootstrap', 'private', 'anyMessage', 'atMention', 'nameMention', 'keyword:x',
    'question', 'speaker:y', 'probability', 'poke', 'admin', 'manual', 'timeout', 'replyCheck', 'history', 'backlog'];
  ok(reasonSamples.every((reason) => resolveScenario('qq', qqSceneForReason(reason))), '每个 reason 映射到已注册 QQ 场景');
} finally {
  // 纯逻辑，无文件需要清理。
}

if (failures) {
  console.error(`\n❌ test-prompt-scenarios 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-scenarios 通过');
