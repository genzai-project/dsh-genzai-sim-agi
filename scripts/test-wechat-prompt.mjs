// @domain prompt,main
// P73-S2 R4/R5：微信提示词面——注册表 40 / 118 段（微信 18）/ 第六面 26 段九节脊梁 / 场景 5 / 迁移（39→40，
// 自动补 wechat 默认版面、保留旧覆盖与自定义、写前备份）/ 类型与变量登记 / 技能读者与书单。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PLATFORMS, PROMPT_SEGMENTS, DEFAULT_LAYOUTS, SPINE_LAYOUTS, SPINE_SECTION_ORDER, SPINE_SECTION_IDS,
  REGISTRY_VERSION, TURN_OVERRIDES, listPromptSegments, readPromptModules, migratePromptModules,
  promptModulesPath, spineWechatLayout, findSegmentDef,
} from '../src/prompt-modules.js';
import { TYPE_SPECS, PROMPT_TYPE } from '../src/prompt-types.js';
import {
  SCENARIOS, SCENARIO_GROUPS, scenariosFor, defaultScenarioFor, resolveScenario,
  scenarioForStageEvent, wechatSceneForReason,
} from '../src/prompt-scenarios.js';
import { planFor, PLATFORM_STAGES } from '../src/prompt-plan.js';
import { SKILL_READERS, SKILL_READER_LABELS, canReadSkill, readersForChannel, channelFromKey } from '../src/skill-permissions.js';
import { SKILL_SHELF_CHANNELS, shelfChannelFor, seedShelves } from '../src/skill-shelves.js';

let passed = 0;
let failed = 0;
const ok = (cond, label, extra = '') => {
  if (cond) passed += 1; else { failed += 1; console.error(`❌ ${label} ${extra}`); }
};
const eq = (a, b, label) => ok(a === b, label, `实际 ${JSON.stringify(a)} 期望 ${JSON.stringify(b)}`);

const WX_IDS = [
  'wechat-time', 'wechat-token', 'wechat-initial-prompt', 'wechat-checklist', 'wechat-status', 'wechat-notes',
  'wechat-wake-tail', 'wechat-reason-bootstrap', 'wechat-reason-called', 'wechat-reason-timer', 'wechat-reason-catchup',
  'wechat-reason-command', 'wechat-head', 'wechat-framework', 'wechat-tools', 'wechat-wake-steps', 'wechat-expression',
  'wechat-boundary',
];
const WX_LAYOUT = [
  'self-who', 'self-unity', 'wechat-head', 'wechat-expression',
  'spine-loop', 'spine-recovery', 'wechat-wake-steps', 'wechat-framework',
  'wechat-tools', 'wechat-boundary', 'backend-capabilities',
  'wechat-checklist', 'memory-digest',
  'wechat-status', 'wechat-notes', 'wechat-time', 'wechat-token', 'wechat-initial-prompt',
  'wechat-reason-bootstrap', 'wechat-reason-called', 'wechat-reason-timer', 'wechat-reason-catchup', 'wechat-reason-command',
  'wechat-wake-tail', 'spine-continue', 'spine-address-book',
];
const byId = new Map(PROMPT_SEGMENTS.map((s) => [s.id, s]));

// ── 1. 注册表 / 平台 / 段 ─────────────────────────────────────────────────────
{
eq(REGISTRY_VERSION, 42, 'P80-S6：REGISTRY_VERSION=42（41→42 第七子系统「游戏」12 段；微信仍是第六面）');
eq(PLATFORMS.join(','), 'main,qq,wechat,bili,work,paint,game', 'PLATFORMS 七面（微信紧跟 QQ；P80-S6 末尾加游戏）');
eq(PROMPT_SEGMENTS.length, 130, 'PROMPT_SEGMENTS 130 段（既有 118 段顺序不变 + 游戏 12 段追加在末尾）');
  eq(PROMPT_SEGMENTS.slice(0, 100).map((s) => s.id).join(','), JSON.parse(fs.readFileSync(new URL('./fixtures/prompt-segments-100.json', import.meta.url), 'utf8')).segments.slice(0, 100).map((s) => s.id).join(','),
    '既有 100 段顺序与快照一致（微信追加在末尾）');
  const wx = PROMPT_SEGMENTS.filter((s) => s.scope === 'wechat');
  eq(wx.length, 18, '微信专属段 18 个');
  eq(wx.map((s) => s.id).join(','), WX_IDS.join(','), '微信段 id 与顺序');
  for (const id of WX_IDS) {
    const def = byId.get(id);
    ok(Boolean(def), `段存在 ${id}`);
    eq(def.scope, 'wechat', `${id} scope=wechat`);
    ok(Boolean(TYPE_SPECS[id]), `${id} 在 prompt-types 登记`);
    ok(!/[你您]/.test(def.factoryBody), `${id} 第一人称，无“你/您”`);
    ok(def.title && def.description, `${id} 有标题与说明`);
  }
  // head 第一句
  const head = byId.get('wechat-head');
  ok(head.factoryBody.startsWith('【微信】\n我是{{characterName}}的微信面。'), 'wechat-head 第一句「我是{角色名}的微信面」');
  ok(head.moduleIndex === true && head.inject === 'inline' && head.variants.includes('wake') && head.variants.includes('reminder'), 'wechat-head 身份段元数据');
  eq(TYPE_SPECS['wechat-head'].type, PROMPT_TYPE.TEMPLATE, 'wechat-head 类型 3 模板');
  eq(TYPE_SPECS['wechat-head'].primaryVar, 'headText', 'wechat-head primaryVar=headText');
  // boundary 必须写清
  const boundary = byId.get('wechat-boundary').factoryBody;
  for (const [needle, why] of [
    ['只服务主人', '只服务主人与白名单'], ['白名单', '白名单'], ['@我', '群里 @'], ['叫我名字', '叫名字'], ['引用我的消息', '引用'],
    ['自由插话默认关', '自由插话默认关'], ['wx_* 工具发送', '只能通过 wx_* 工具发送'], ['不会自动发出去', '文本不自动发'],
    ['没有本地工具', '没有本地工具'], ['不能操作电脑', '不能操作电脑'], ['QQ 工具', '没有 QQ 工具'],
    ['敏感信息不发', '敏感信息不发'], ['表情和图片只从受控库', '表情图片只从库内选'], ['语音默认关', '语音默认关'],
    ['自动点赞、自动评论、自动发朋友圈默认关', '朋友圈自动动作默认关'], ['发布必须主人同时开了', '发布要主人开了才行'],
  ]) ok(boundary.includes(needle), `wechat-boundary 写明：${why}`, needle);
  ok(byId.get('wechat-boundary').safety === true, 'wechat-boundary 标 safety');
  // 工具速查覆盖 18 个 wx_* + home_wechat_note
  const toolsBody = byId.get('wechat-tools').factoryBody;
  for (const raw of ['wx_status', 'wx_list_chats', 'wx_get_history', 'wx_get_chat_members', 'wx_reply', 'wx_send_message', 'wx_mark_read',
    'wx_wait_for_messages', 'home_wechat_note']) {
    ok(toolsBody.includes(raw), `wechat-tools 速查含 ${raw}`);
  }
  ok(toolsBody.includes('只有本轮 schema 实际下发的 wx_* 才可用'), 'P74-R21：可选能力（表情/语音/朋友圈等）只在 schema 实际下发时调用，不再硬写进手册');
  ok(!/wx_publish_moment\s*（发布/.test(toolsBody), 'P74-R21：不把已关朋友圈工具写成必备速查项');
  // S8 真机缺陷 A：模型可见的微信提示词必须明确「当前真实微信暂不支持引用发送，不要传 quoteMessageId；仅协议预留」
  for (const needle of ['不要传 quoteMessageId', '当前真实微信暂不支持引用发送', '仅协议预留', 'WECHAT_FEATURE_DISABLED']) {
    ok(toolsBody.includes(needle), `wechat-tools 速查写明引用发送限制：${needle}`);
  }
  ok(!toolsBody.includes('可带 quoteMessageId 引用'), 'wechat-tools 不再诱导模型传 quoteMessageId 引用');
  // S8 阶段2B：发送返回 WECHAT_SEND_UNKNOWN 时先只读对账，确认没发出去再改纯文字重发一次
  for (const needle of ['WECHAT_SEND_UNKNOWN', 'wx_get_history/wx_status 只读对账', '改成纯文字重新发一次', 'messageId 为准']) {
    ok(toolsBody.includes(needle), `wechat-tools 写明发送未确认的对账口径：${needle}`);
  }
  const wakeStepsBody = byId.get('wechat-wake-steps').factoryBody;
  for (const needle of ['不要传 quoteMessageId', '当前真实微信暂不支持引用发送', '仅协议预留']) {
    ok(wakeStepsBody.includes(needle), `wechat-wake-steps 写明引用发送限制：${needle}`);
  }
  ok(!wakeStepsBody.includes('引用或回复用 quoteMessageId'), 'wechat-wake-steps 不再教模型用 quoteMessageId 引用');
  ok(byId.get('wechat-tools').inject === 'address' && byId.get('wechat-framework').inject === 'address', '框架/工具是地址段（正文可回读）');
  for (const id of ['wechat-framework', 'wechat-tools', 'wechat-checklist', 'wechat-boundary', 'wechat-wake-steps']) {
    ok(byId.get(id).factoryBody.length > 100, `${id} 正文非空（>100 字）`);
  }
  // turn：框架/工具/清单/边界/唤醒步骤/reason-bootstrap/initial-prompt 仅首次
  for (const id of ['wechat-framework', 'wechat-tools', 'wechat-checklist', 'wechat-wake-steps', 'wechat-reason-bootstrap', 'wechat-initial-prompt']) {
    eq(byId.get(id).turn, 'first', `${id} turn=first`);
  }
  eq(byId.get('wechat-boundary').turn, 'both', 'P74-R20：安全边界 wechat-boundary 每次都在（turn=both）');
  eq(byId.get('spine-continue').turn, 'continue', 'spine-continue 仍仅续接');
  for (const id of ['wechat-head', 'wechat-status', 'wechat-notes', 'wechat-expression', 'wechat-reason-called', 'wechat-reason-command']) {
    eq(byId.get(id).turn, 'both', `${id} turn=both`);
  }
  // events 绑定
  eq(byId.get('wechat-reason-bootstrap').events.join(','), 'wechat:reason:bootstrap', 'wechat-reason-bootstrap events');
  eq(byId.get('wechat-reason-called').events.join(','), 'wechat:reason:called', 'wechat-reason-called events');
  eq(byId.get('wechat-reason-command').events.join(','), 'wechat:reason:command', 'wechat-reason-command events');
  eq(byId.get('wechat-reason-catchup').events.join(','), 'wechat:reason:catchup', 'wechat-reason-catchup events');
  eq(byId.get('wechat-wake-tail').events.join(','), '*', 'wechat-wake-tail 兜底');
  // 类型计数
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const s of PROMPT_SEGMENTS) counts[TYPE_SPECS[s.id].type] += 1;
  eq(JSON.stringify(counts), JSON.stringify({ 1: 47, 2: 2, 3: 55, 4: 21, 5: 5 }), '类型计数 47/2/55/21/5（P80-S6 游戏 +5 全文/+5 模板/+2 值）');
}

// ── 2. 布局：第六面 26 段九节脊梁 ────────────────────────────────────────────
{
  eq(DEFAULT_LAYOUTS.wechat.length, 26, 'DEFAULT_LAYOUTS.wechat 26 段');
  eq(DEFAULT_LAYOUTS.wechat.join(','), WX_LAYOUT.join(','), '微信默认布局逐段一致');
  eq(SPINE_LAYOUTS.wechat.join(','), WX_LAYOUT.join(','), 'DEFAULT_LAYOUTS === SPINE_LAYOUTS.wechat');
  eq(Object.keys(DEFAULT_LAYOUTS).join(','), 'main,qq,wechat,bili,work,paint,game', '默认布局七面（顺序稳定；P80-S6 末尾加游戏）');
  eq(DEFAULT_LAYOUTS.main.length, 19, 'main 19 段不变');
  eq(DEFAULT_LAYOUTS.qq.length, 28, 'qq 28 段不变');
  eq(DEFAULT_LAYOUTS.bili.length, 42, 'bili 42 段不变');
  eq(DEFAULT_LAYOUTS.work.length, 23, 'work 23 段不变');
  eq(DEFAULT_LAYOUTS.paint.length, 17, 'paint 17 段不变');
  const { spineSectionOf } = await import('../src/prompt-modules.js');
  const sections = DEFAULT_LAYOUTS.wechat.map((id) => spineSectionOf(id));
  ok(sections.every((n) => n >= 1 && n <= 9), '微信布局每段都归九节');
  ok(sections.every((n, i) => i === 0 || n >= sections[i - 1]), '微信布局按九节顺序单调');
  for (const id of DEFAULT_LAYOUTS.wechat) ok(Boolean(findSegmentDef(id, 'wechat')), `微信布局段可解析 ${id}`);
  ok(DEFAULT_LAYOUTS.wechat.includes('wechat-head') && DEFAULT_LAYOUTS.wechat.includes('wechat-boundary') && DEFAULT_LAYOUTS.wechat.includes('spine-address-book'), '微信布局含身份/边界/地址簿');
  eq(SPINE_SECTION_IDS[3].filter((id) => id.startsWith('wechat-')).join(','), 'wechat-head,wechat-expression', '第 3 节登记微信身份/表达');
  eq(SPINE_SECTION_IDS[4].filter((id) => id.startsWith('wechat-')).sort().join(','), 'wechat-framework,wechat-wake-steps', '第 4 节登记微信框架/步骤');
  eq(SPINE_SECTION_IDS[5].filter((id) => id.startsWith('wechat-')).join(','), 'wechat-tools', '第 5 节登记微信工具');
  eq(SPINE_SECTION_IDS[6].filter((id) => id.startsWith('wechat-')).join(','), 'wechat-boundary', '第 6 节登记微信边界');
  eq(SPINE_SECTION_IDS[7].filter((id) => id.startsWith('wechat-')).join(','), 'wechat-checklist', '第 7 节登记微信必读清单');
  ok(SPINE_SECTION_IDS[8].filter((id) => id.startsWith('wechat-')).length === 11, '第 8 节登记微信 11 个运行时/事件段');
  ok(SPINE_SECTION_ORDER.length === 9, '九节顺序仍 9 条');
  ok(TURN_OVERRIDES.first.includes('wechat-initial-prompt') && TURN_OVERRIDES.first.includes('wechat-wake-steps')
    && TURN_OVERRIDES.first.includes('wechat-reason-bootstrap'), 'TURN_OVERRIDES.first 登记微信首次段');
}

// ── 3. 场景：5 个（首次/续接/被叫/派单/补历史），默认被叫 ────────────────────
{
  eq(SCENARIOS.length, 34, 'SCENARIOS 34 个（P80-S6 +游戏 4）');
  eq(scenariosFor('wechat').map((s) => s.id).join(','), 'wechat:first,wechat:continue,wechat:called,wechat:command,wechat:catchup', '微信 5 个场景');
  eq(SCENARIO_GROUPS.map((g) => g.platform).join(','), 'main,qq,wechat,bili,work,paint,game', '场景分组七面（P80-S6 末尾加游戏）');
  eq(SCENARIO_GROUPS.find((g) => g.platform === 'wechat').label, '微信', '微信分组中文名');
  eq(defaultScenarioFor('wechat')?.id, 'wechat:called', '微信默认场景「被叫醒」');
  eq(SCENARIOS.filter((s) => s.default).length, 7, '每面一个默认（7 个；P80-S6 游戏默认 teammate）');
  eq(scenariosFor('wechat').find((s) => s.id === 'wechat:first').event, 'wechat:reason:bootstrap', '首次场景 event');
  eq(scenariosFor('wechat').find((s) => s.id === 'wechat:command').event, 'wechat:reason:command', '派单场景 event');
  eq(scenariosFor('wechat').find((s) => s.id === 'wechat:continue').stage, 'continue', '续接场景 stage=continue');
  eq(resolveScenario('wechat', 'wechat:called')?.label, '被叫醒', 'resolveScenario');
  eq(resolveScenario('wechat', 'qq:called'), null, '跨面场景拒绝');
  eq(scenarioForStageEvent('wechat', 'wake', 'wechat:reason:command')?.id, 'wechat:command', '派单反查');
  eq(wechatSceneForReason('bootstrap'), 'wechat:first', 'reason bootstrap');
  eq(wechatSceneForReason('command:cmd-1'), 'wechat:command', 'reason command:*');
  eq(wechatSceneForReason('history'), 'wechat:catchup', 'reason history');
  eq(wechatSceneForReason('private'), 'wechat:called', 'reason private → called');
  eq(wechatSceneForReason(''), '', '空 reason → 空');
  eq(PLATFORM_STAGES.wechat.join(','), 'wake,continue', 'PLATFORM_STAGES.wechat = wake,continue');
}

// ── 4. planFor：微信首次/续接/被叫/派单/补历史 ────────────────────────────────
{
  const first = planFor({ platform: 'wechat', scenario: 'wechat:first', turn: 'first' });
  ok(first.ok === true && first.scenario === 'wechat:first' && first.stage === 'wake', '首次场景 plan ok');
  for (const id of ['self-who', 'self-unity', 'wechat-head', 'wechat-expression', 'spine-loop', 'wechat-wake-steps', 'wechat-framework',
    'wechat-tools', 'wechat-boundary', 'backend-capabilities', 'wechat-checklist', 'wechat-status', 'wechat-notes', 'wechat-time',
    'wechat-token', 'wechat-initial-prompt', 'wechat-reason-bootstrap', 'spine-address-book']) {
    ok(first.ids.includes(id), `首次场景含 ${id}`);
  }
  ok(!first.ids.includes('wechat-reason-called') && !first.ids.includes('wechat-reason-command') && !first.ids.includes('wechat-wake-tail'), '首次场景不含别的 reason 段与 * 兜底');
  ok(!first.ids.includes('spine-continue'), '首次场景不含 spine-continue（turn=first）');
  const cont = planFor({ platform: 'wechat', stage: 'wake', event: 'wechat:reason:called', turn: 'continue' });
  ok(cont.ok === true && cont.ids.includes('spine-continue'), '续接（turn=continue）含 spine-continue');
  ok(!cont.ids.includes('wechat-framework') && !cont.ids.includes('wechat-tools') && cont.ids.includes('wechat-boundary'), 'P74-R20：续接不含首次框架/工具，但安全边界始终在');
  ok(cont.ids.includes('wechat-reason-called') && cont.ids.includes('wechat-head') && cont.ids.includes('wechat-status'), '续接含 reason-called 与 both 段');
  const contScenario = planFor({ platform: 'wechat', scenario: 'wechat:continue' });
  ok(contScenario.ok === true && contScenario.stage === 'continue' && contScenario.ids.includes('spine-continue'), '续接场景 plan ok');
  ok(!contScenario.ids.includes('wechat-framework') && contScenario.ids.includes('wechat-boundary') && !contScenario.ids.includes('memory-digest'), 'P74-R20：续接场景不含 wake-only 段，安全边界仍在');
  const called = planFor({ platform: 'wechat', scenario: 'wechat:called' });
  ok(called.ok === true && called.ids.includes('wechat-reason-called') && !called.ids.includes('wechat-reason-bootstrap') && !called.ids.includes('wechat-reason-command'), '被叫场景只带 reason-called');
  ok(called.ids.includes('wechat-boundary') && called.ids.includes('wechat-checklist'), '被叫场景（不传 turn）不做首次/续接过滤，无事件首次段仍在（与 QQ planFor 同口径）');
  const calledContinue = planFor({ platform: 'wechat', scenario: 'wechat:called', turn: 'continue' });
  ok(calledContinue.ids.includes('wechat-boundary') && !calledContinue.ids.includes('wechat-checklist') && calledContinue.ids.includes('spine-continue'),
    'P74-R20：被叫场景 turn=continue 时不含长清单、含安全边界与 spine-continue');
  const command = planFor({ platform: 'wechat', scenario: 'wechat:command' });
  ok(command.ok === true && command.ids.includes('wechat-reason-command') && !command.ids.includes('wechat-reason-called'), '派单场景带 reason-command');
  const catchup = planFor({ platform: 'wechat', scenario: 'wechat:catchup' });
  ok(catchup.ok === true && catchup.ids.includes('wechat-reason-catchup') && catchup.ids.includes('spine-address-book'), '补历史场景带 reason-catchup');
  const noEvent = planFor({ platform: 'wechat', stage: 'wake' });
  ok(noEvent.ok === true && noEvent.ids.includes('wechat-wake-tail') && !noEvent.ids.includes('wechat-reason-called') && !noEvent.ids.includes('wechat-reason-command'),
    '不传 event 时只留 * 兜底 reason 段');
  ok(planFor({ platform: 'wechat', scenario: 'wechat:nope' }).ok === false, '未知微信场景拒绝');
  ok(planFor({ platform: 'wechat', scenario: 'qq:called' }).ok === false, 'QQ 场景不能用于微信');
}

// ── 5. 迁移：registry 39 → 40（自动补 wechat 默认版面，保留旧覆盖/定制，写前备份）────
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-wechat-prompt-'));
  try {
    const oldLayout = {
      main: [...DEFAULT_LAYOUTS.main], qq: [...DEFAULT_LAYOUTS.qq], bili: [...DEFAULT_LAYOUTS.bili],
      work: [...DEFAULT_LAYOUTS.work], paint: [...DEFAULT_LAYOUTS.paint],
    };
    const oldStore = {
      version: 4, registryVersion: 39, updatedAt: '2026-12-17T00:00:00.000Z',
      layout: oldLayout,
      segments: {
        'qq-expression': { title: 'QQ 表达', body: '【QQ 表达】主人自己改的版本', guide: '', updatedAt: '2026-12-01T00:00:00.000Z' },
        'main-head': { title: '主循环身份', body: '【主循环身份】自定义 HEAD', guide: '', updatedAt: '2026-12-01T00:00:00.000Z' },
        'my-global-custom': { title: '我的全局定制段', scope: 'global', body: '只有我自己看的一段话。', guide: '', inject: 'inline', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' },
        'my-qq-custom': { title: 'QQ 专属定制段', scope: 'qq', body: 'QQ 专用。', guide: '', inject: 'pointer', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' },
      },
      defaults: {}, languageMode: { qq: 'scene', bili: 'sim' },
      gates: { qq: { requiredReads: ['qq-framework'], requiredTools: [], enforceAt: 'close' } },
    };
    // 旧 QQ 布局带用户的全局/QQ 自定义段
    oldLayout.qq = [...oldLayout.qq, 'my-global-custom', 'my-qq-custom'];
    oldLayout.main = [...oldLayout.main, 'my-global-custom'];
    const beforeText = `${JSON.stringify(oldStore, null, 2)}\n`;
    fs.writeFileSync(promptModulesPath(tmp), beforeText, 'utf8');

    // 只读归一（不写盘）就能看到微信默认版面（供页面/预览只读用）
    const previewStore = readPromptModules(tmp);
    eq(previewStore.layout.wechat.length, 26, '读时归一：旧 store 已可见 wechat 默认布局 26 段');
    ok(fs.readFileSync(promptModulesPath(tmp), 'utf8') === beforeText, '只读归一不写盘');

    const dry = migratePromptModules(tmp, { dryRun: true });
  ok(dry.ok === true && dry.from === 39 && dry.to === REGISTRY_VERSION, `dry-run 39→${REGISTRY_VERSION}（迁到当前注册表版本，不写盘）`);
    eq(dry.layoutAdded.wechat.length, 26, 'dry-run 报告 layoutAdded.wechat=26');
    ok(dry.layoutAdded.qq.length === 0 && dry.layoutAdded.main.length === 0, 'dry-run 不往其它面加段');
    ok(dry.keptOverrides.includes('qq-expression') && dry.keptOverrides.includes('main-head'), 'dry-run 保留旧覆盖');
    eq(fs.readFileSync(promptModulesPath(tmp), 'utf8'), beforeText, 'dry-run 不写盘');
    ok(!fs.existsSync(path.join(tmp, 'prompt-modules.v39.bak')), 'dry-run 不写备份');

    const applied = migratePromptModules(tmp);
  ok(applied.ok === true && applied.from === 39 && applied.to === REGISTRY_VERSION && applied.backup === 'prompt-modules.v39.bak', `apply 39→${REGISTRY_VERSION} 并报备份名`);
    const bak = path.join(tmp, 'prompt-modules.v39.bak');
    ok(fs.existsSync(bak), '写前备份 prompt-modules.v39.bak 存在');
    eq(fs.readFileSync(bak, 'utf8'), beforeText, '备份是迁移前原样文件');
    const raw = JSON.parse(fs.readFileSync(promptModulesPath(tmp), 'utf8'));
  eq(raw.registryVersion, REGISTRY_VERSION, `写回 registryVersion ${REGISTRY_VERSION}（= 代码里的注册表版本）`);
    eq(raw.layout.wechat.join(','), WX_LAYOUT.join(','), '迁移后 wechat 布局 = 默认 26 段');
    eq(raw.layout.qq.join(','), oldLayout.qq.join(','), 'qq 布局原样（含用户排序/自定义段）');
    eq(raw.layout.main.join(','), oldLayout.main.join(','), 'main 布局原样');
    eq(raw.layout.bili.join(','), oldLayout.bili.join(','), 'bili 布局原样');
    eq(raw.layout.work.join(','), oldLayout.work.join(','), 'work 布局原样');
    eq(raw.layout.paint.join(','), oldLayout.paint.join(','), 'paint 布局原样');
    eq(raw.segments['qq-expression'].body, '【QQ 表达】主人自己改的版本', '旧正文覆盖保留');
    eq(raw.segments['main-head'].body, '【主循环身份】自定义 HEAD', '旧主循环覆盖保留');
    eq(raw.segments['my-global-custom'].body, '只有我自己看的一段话。', '用户自定义段保留');
    eq(raw.segments['my-qq-custom'].scope, 'qq', 'QQ 专属定制段 scope 保留');
    eq(raw.languageMode.qq, 'scene', '语言模式 qq 保留');
    eq(raw.languageMode.bili, 'sim', '语言模式 bili 保留');
    eq(raw.gates.qq.enforceAt, 'close', '旧 QQ 门禁保留');
    // 覆盖在微信面仍生效（同一 global/qq 段；wechat 自己的段用默认出厂正文）
    ok(listPromptSegments(tmp, 'wechat').segments.find((s) => s.id === 'self-unity').body.includes('七个工作面'), '迁移后可列出微信面并读到共享段正文（P80 起「七个工作面」）');
    const wxHead = listPromptSegments(tmp, 'wechat').segments.find((s) => s.id === 'wechat-head');
    ok(wxHead && wxHead.enabled === true && wxHead.body.includes('我是{{characterName}}的微信面'), '微信默认段启用且正文出厂');
    eq(spineWechatLayout(tmp).length, 26, 'spineWechatLayout 返回 26 段');
    // 幂等
    const again = migratePromptModules(tmp);
    ok(again.ok === true && again.alreadyCurrent === true, '第二次迁移 alreadyCurrent（幂等）');
  eq(JSON.parse(fs.readFileSync(promptModulesPath(tmp), 'utf8')).registryVersion, REGISTRY_VERSION, '幂等不降版本');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // 旧 store 五面全空：其它面保持空（尊重用户），wechat 仍补默认
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-wechat-prompt-empty-'));
  try {
    fs.writeFileSync(promptModulesPath(tmp2), JSON.stringify({
      version: 4, registryVersion: 39, layout: { main: [], qq: [], bili: [], work: [], paint: [] }, segments: {}, defaults: {},
    }), 'utf8');
    const res = migratePromptModules(tmp2);
    ok(res.ok === true, '空布局旧 store 迁移 ok');
    const raw = JSON.parse(fs.readFileSync(promptModulesPath(tmp2), 'utf8'));
    ok(raw.layout.main.length === 0 && raw.layout.qq.length === 0 && raw.layout.bili.length === 0 && raw.layout.work.length === 0 && raw.layout.paint.length === 0,
      '旧五面空布局保持空（不硬塞）');
    eq(raw.layout.wechat.length, 26, 'wechat 仍补默认 26 段');
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
}

// ── 6. 技能读者/书单：微信独立读者，不复用 QQ ─────────────────────────────────
{
  ok(SKILL_READERS.includes('wechat-group') && SKILL_READERS.includes('wechat-private'), 'SKILL_READERS 含 wechat-group/wechat-private');
  eq(SKILL_READER_LABELS['wechat-group'], '微信 群聊', '微信读者标签（群）');
  eq(SKILL_READER_LABELS['wechat-private'], '微信 私聊', '微信读者标签（私聊）');
  eq(readersForChannel('wechat-group').join(','), 'wechat-group', 'readersForChannel(wechat-group) 只认 wechat-group');
  eq(readersForChannel('wechat-private').join(','), 'wechat-private', 'readersForChannel(wechat-private) 只认 wechat-private');
  const g = { readers: ['wechat-group'] };
  const p = { readers: ['wechat-private'] };
  ok(canReadSkill(g, 'wechat-group') && !canReadSkill(g, 'wechat-private') && !canReadSkill(g, 'qq-group'), '微信群技巧不泄漏到私聊/QQ');
  ok(canReadSkill(p, 'wechat-private') && !canReadSkill(p, 'wechat-group') && !canReadSkill(p, 'qq-private') && !canReadSkill(p, 'qq-owner'), '微信私聊技巧不泄漏到群/QQ');
  ok(!canReadSkill({ readers: ['qq-group', 'qq-private', 'qq-owner'] }, 'wechat-group') && !canReadSkill({ readers: ['qq-group', 'qq-private', 'qq-owner'] }, 'wechat-private'),
    'QQ 读者的技巧微信读不到（不复用 QQ 读者）');
  ok(!canReadSkill(g, 'qq-group') && !canReadSkill(p, 'qq-owner'), '微信读者不能被 QQ 入口读');
  eq(channelFromKey('wechat:wxid_bot:group:10001@chatroom', '10001'), 'wechat-group', 'channelFromKey 微信群');
  eq(channelFromKey('wechat:wxid_bot:private:wxid_friend', '10001'), 'wechat-private', 'channelFromKey 微信私聊');
  ok(SKILL_SHELF_CHANNELS.includes('wechat'), 'SKILL_SHELF_CHANNELS 含 wechat');
  eq(shelfChannelFor('wechat-group'), 'wechat', 'shelfChannelFor(wechat-group)=wechat');
  eq(shelfChannelFor('wechat-private'), 'wechat', 'shelfChannelFor(wechat-private)=wechat');
  const shelves = seedShelves([
    { no: 1, readers: ['wechat-group'], useCount: 9 },
    { no: 2, readers: ['wechat-private'], useCount: 8 },
    { no: 3, readers: ['qq-group'], useCount: 7 },
    { no: 4, readers: ['bili'], useCount: 6 },
  ], { limit: 5, now: 0 });
  eq(shelves.shelves.wechat.join(','), '1,2', '微信书单只播微信读者能读的（群+私聊）');
  eq(shelves.shelves.qq.join(','), '3', 'QQ 书单只播 QQ 读者能读的');
}

if (failed) {
  console.error(`\n❌ test-wechat-prompt 失败 ${failed} 项（通过 ${passed}）`);
  process.exit(1);
}
console.log(`\n✅ test-wechat-prompt 通过（${passed} 项断言）`);
