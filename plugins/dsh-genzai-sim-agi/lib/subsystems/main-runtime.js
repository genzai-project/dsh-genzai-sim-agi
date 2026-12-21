/**
 * @file lib/subsystems/main-runtime.js
 * @role 主循环提示词：引导 / 每次醒来（按提示词段 v4 合成）
 * @exports buildMainBootstrapPrompt, buildMainTickPrompt, buildMainResumePrompt
 * @depends ../../../../src/character-home-pointer.js, ../../../../src/local-time.js,
 *          ../../../../src/prompt-compose.js, ../../../../src/prompt-plan.js,
 *          ../../../../src/memory-digest.js, ../../../../src/memory-recall.js, ../../../../src/memory-v2.js
 * @note 主循环只“想”：读全部卡/记忆/内心，写内心/规划/命令，启停子系统；
 *       它没有 QQ 发送、B站 CLI、文件工具。
 *       段清单来自角色目录的 prompt-modules.json；这里是 providers（动态值），
 *       顺序/启停/自定义由 layout 决定。
 * @ai 改这个文件前：① 不要把角色卡/记忆正文内联；② 不要承诺不存在的工具；
 *     ③ 令牌只出现在提示词里，不写日志；④ 常驻只有一套启动步骤，不再有一次性分支。
 */
import { homeAddresses, renderHomePointer } from '../../../../src/character-home-pointer.js';
import { localTimeBlock, resolveTimezone } from '../../../../src/local-time.js';
import { composePrompt } from '../../../../src/prompt-compose.js';
import { planFor } from '../../../../src/prompt-plan.js';
import { SPINE_SEGMENTS, spineMainLayout } from '../../../../src/prompt-modules.js';
import { spineEnabledFor } from '../../../../src/subsystems/config.js';
import { renderHandoffBlock, renderHandoffIncrementalBlock, HANDOFF_INCREMENTAL_MAX_CHARS } from '../../../../src/subsystems/handoff.js';
import { renderMemoryDigest, renderRecentMemorySections } from '../../../../src/memory-digest.js';
import { planRecall } from '../../../../src/memory-recall.js';
import { readCriticalIndex, readLongTermIndex } from '../../../../src/memory-v2.js';
// P62-R11：能量行宽度上限（纯常量；数值由 supervisor 从 tokenBudget 算好传进来）。
import { ENERGY_LINE_MAX_CHARS } from '../../../../src/subsystems/energy.js';
// P74-S7 R20：按角色 × 面 × 本地自然日一次完整手册；其余唤醒只给精简开场（安全边界每轮都在）。
import { dailyManualDue, markDailyManual, buildDailyManualHash } from '../../../../src/prompt-daily.js';
// P74-S7 R23：轻量工作台账（checkpoint）每轮/压缩后注入精简块。
import { renderWorkLedgerBlock } from '../../../../src/work-ledger.js';
// P76-S9 R27：动态能力卡（由能力服务按注册表/健康/主人启用状态生成）；这里只做宽度兜底，不写供应商/价格。
import { CAPABILITY_CARD_HARD_MAX_CHARS } from '../../../../src/capabilities/cards.js';

/** P52-R4：主循环=全部面；最近记忆块（派生渲染，不写文件）。P58-R7：轮数也按窗口传。 */
function recentMemoryFor(characterDir, limitChars = 800, maxRounds = 0) {
  if (!characterDir) return '';
  try {
    const options = { mode: 'all', limitChars };
    if (Number(maxRounds) > 0) options.maxRounds = Number(maxRounds);
    return renderRecentMemorySections(characterDir, options).text;
  } catch {
    return '';
  }
}

/**
 * P58-R7：最近记忆「按剩余额度」取，而不是先拼满再从头砍。
 * 先算基础块＋技巧块的字数，剩下的才给最近记忆（下限 120 字）；
 * 剩余不足 120 字就不放最近记忆 —— 保证「技巧 · 用得上」永远不被截掉。
 * @returns {{text:string, chars:number, limitChars:number}}
 */
function budgetedRecentMemory(characterDir, { baseChars = 0, tailChars = 0, maxChars = 1200, limitChars = 300, maxRounds = 6 } = {}) {
  const room = Math.max(0, Number(maxChars) - Number(baseChars) - Number(tailChars) - 4);
  if (!characterDir || room < 120) return { text: '', chars: 0, limitChars: 0 };
  const want = Math.max(120, Math.min(Number(limitChars) || 300, room));
  const text = recentMemoryFor(characterDir, want, maxRounds);
  return { text, chars: text.length, limitChars: want };
}

function memoryDigestFor(characterDir, config = {}, { focusText = '' } = {}) {
  if (!characterDir) return '';
  const m = config?.characterHome?.memory && typeof config.characterHome.memory === 'object' ? config.characterHome.memory : {};
  try {
    const digest = renderMemoryDigest(characterDir, {
      mode: 'owner', ownerQQ: String(config?.ownerQQ ?? '').trim(),
      key: '', platform: 'main', focusText,
      budgets: {
        short: m.shortInjectChars ?? 30000,
        long: m.longInjectChars ?? 10000,
        longCatalog: m.longCatalogChars ?? 7000,
        longRecall: m.longRecallChars ?? 3000,
        critical: m.criticalInjectChars ?? 10000,
        preview: m.previewChars ?? 300,
        recallEntry: m.longRecallEntryChars ?? 800,
        maxRecall: m.maxRecallEntries ?? 3,
        total: m.digestMaxChars ?? 50000,
      },
      autoRecall: m.autoRecall !== false,
    });
    if (!digest) return '';
    // P62-R9：优先复用 memory-digest 段的 {{memoryDigest}}，不新增段/不升 registry。
    // 只在有由头（tick 的 detail / bootstrap 的最近记忆）且命中时追加 1–3 行指针；无命中不出现。
    const recall = recallBlockFor(characterDir, m, focusText);
    return recall ? `${digest}\n\n${recall}` : digest;
  } catch {
    return '';
  }
}

// ── P62-R9：主动回忆 → 【相关旧事】指针 ──────────────────────────────────────
// 只读长时/关键「索引」元数据，不读正文；行由 src/memory-recall.js 产出（日期 + 标题 + id + 为什么相关）。
const RECALL_HEADER = '【相关旧事】';
const RECALL_TAIL = '要全文用 home_memory_deep(layer="long" 或 "key", id=…)，不要凭旧上下文。';

function numSetting(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 由头：tick 用 detail + 最近记忆行；bootstrap detail 为空，只用最近记忆（没有就不出现）。 */
function recallFocusText(characterDir, detail = '') {
  if (!characterDir) return '';
  const parts = [];
  const head = String(detail ?? '').trim().slice(0, 200);
  if (head) parts.push(head);
  try {
    const recent = renderRecentMemorySections(characterDir, { mode: 'all', limitChars: 300, maxRounds: 3 });
    const lines = String(recent.text ?? '').split('\n').filter((line) => line.startsWith('- '));
    // 去掉标题/尾注，只把“最近几轮”当由头；detail（事件说明）不等于最近聊了什么。
    if (lines.length) parts.push(lines.join('\n'));
  } catch { /* 最近记忆读不到就只用 detail */ }
  return parts.join('\n').slice(0, 600);
}

/** 长时/关键索引 → 指针条目（不给正文；主循环是全权读，仍走 planRecall 的 scope 过滤）。 */
function recallEntriesFor(characterDir) {
  const long = readLongTermIndex(characterDir).entries ?? [];
  const key = readCriticalIndex(characterDir).entries ?? [];
  const fromLong = long.map((entry) => ({
    id: entry.id,
    title: entry.title,
    at: entry.at,
    scope: entry.scope,
    people: entry.people,
    place: entry.place,
    tags: entry.tags,
  }));
  const fromKey = key.map((entry) => ({
    id: entry.id,
    title: entry.title,
    at: (Array.isArray(entry.time) ? entry.time[0] : entry.time) || entry.createdAt,
    scope: entry.scope,
    people: entry.people,
    place: [],
    tags: entry.tags,
  }));
  return [...fromLong, ...fromKey];
}

function recallBlockFor(characterDir, memoryConfig = {}, focusText = '') {
  const recall = memoryConfig?.recall && typeof memoryConfig.recall === 'object' ? memoryConfig.recall : {};
  if (recall.enabled === false) return '';
  // vector.enabled / vector.timeoutMs 是接口预留：当前没有注入 embedding provider，保持词法。
  const focus = String(focusText ?? '').trim();
  if (!focus) return '';
  try {
    const entries = recallEntriesFor(characterDir);
    if (!entries.length) return '';
    const budget = numSetting(recall.budgetChars, 300, 120, 800);
    const maxItems = numSetting(recall.maxItems, 3, 1, 5);
    const minScore = numSetting(recall.minScore, 4, 1, 50);
    // 行预算 = 整块预算 − 标题/尾注/换行；宁可不提，也不截半行。
    const overhead = RECALL_HEADER.length + RECALL_TAIL.length + 2 + Math.max(0, maxItems - 1);
    const plan = planRecall({
      focusText: focus,
      entries,
      budgetChars: Math.max(40, budget - overhead),
      maxItems,
      minScore,
      key: '',
    });
    if (!plan.lines.length) return '';
    return [RECALL_HEADER, ...plan.lines, RECALL_TAIL].join('\n');
  } catch {
    return '';
  }
}

const REASON_LABELS = Object.freeze({
  startup: '主循环启动',
  tick: '定时想一次',
  think: '主动想一次',
  plan: '内心活动的计划闹钟到点',
  command: '命令表有变化',
  manual: '主人在总控点了「叫醒一次」',
  resume: '恢复/续接',
  heartbeat: '心跳',
  // P62-R12：自选任务（她给自己排的活到点了）。
  self: '自选任务时间',
  // P63-R5：自主意图（每天 1 件想做的小事；只提议）。
  intent: '自主意图时间',
  // P74-R11：主循环专属节律心跳（她留给自己的；不是主人/别人来找她）。
  'rhythm-self': '自驱心跳（你留给自己的心跳）',
  'rhythm-active': '有活心跳（你留给自己的心跳，正在推进的事到点了）',
});

function idsFor(characterDir, platform, stage, turn = '') {
  try {
    const plan = planFor({ characterDir, platform, stage, turn });
    return plan.ok ? plan.ids : null;
  } catch {
    return null;
  }
}

/**
 * P45-R3：main 脊梁布局由 prompt-modules.spineMainLayout 统一计算：
 * 尊重旧布局启停；退役内建段不追加；未知自定义段追加末尾。
 */
function useSpineMain(config = {}) {
  try { return spineEnabledFor(config, 'main'); } catch { return false; }
}

function composeOrFallback({ characterDir, platform, variant, turn = '', providers, ctx, ids, layout = null, extraDefs = [], fallback }) {
  try {
    const composed = composePrompt({ characterDir, scope: platform, variant, turn, providers, ctx, ids, layout, extraDefs });
    return composed.ok === false ? fallback : composed.text;
  } catch {
    return fallback;
  }
}

function headLine(characterName, owner) {
  return `【主循环】我是「${characterName}」的主循环面，也是这个角色的核心；主人：${owner}。我想、判断、下令，不直接执行；我不是 QQ 客服、不是执行器、不是项目经理。`;
}

function brief(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

/** P62-R11：能量行最多 ENERGY_LINE_MAX_CHARS 字；没传就不编（tick 缺省写「额度未知」）。 */
function energyBrief(value) {
  return String(value ?? '').trim().slice(0, ENERGY_LINE_MAX_CHARS);
}

/** 同日精简开场：身份/边界/当前时间/令牌/续接指针；不含大框架/工具正文/长清单。 */
function capabilityBrief(value) {
  return String(value ?? '').trim().slice(0, CAPABILITY_CARD_HARD_MAX_CHARS);
}

function buildMainConcisePrompt({
  characterDir, tokenLine, timeLine, head, config, characterName, owner, now, handoff = null, fallback = '', capabilityCard = '',
} = {}) {
  const spine = useSpineMain(config);
  const spineIds = spine ? spineMainLayout(characterDir) : null;
  const useSpine = Boolean(spine && spineIds && spineIds.length);
  const composed = composeOrFallback({
    characterDir,
    platform: 'main',
    variant: 'bootstrap',
    turn: 'continue',
    providers: {
      'main-time': timeLine,
      'main-token': tokenLine,
      ...(handoff ? { 'spine-heartbeat': { heartbeatText: renderHandoffIncrementalBlock(handoff) } } : {}),
    },
    ctx: { characterName, owner },
    ids: useSpine ? spineIds : idsFor(characterDir, 'main', 'bootstrap', 'continue'),
    layout: useSpine ? spineIds : null,
    extraDefs: useSpine ? SPINE_SEGMENTS : [],
    fallback: fallback || [head, timeLine, tokenLine, '【精简开场】今天的完整手册已给过；按需用 home_prompt(read) 取全文，安全边界与审批规则始终有效。'].filter(Boolean).join('\n\n'),
  });
  // P76-S9：同日再启动/换段的新会话也给当前能力概况（动态生成，不常驻每次自驱心跳）。
  const card = capabilityBrief(capabilityCard);
  return card ? `${composed}\n\n${card}` : composed;
}

export function buildMainBootstrapPrompt({
  characterName = '（未命名角色）',
  owner = '主人',
  characterId = '',
  characterDir = '',
  token = '',
  config = {},
  now = Date.now(),
  handoff = null,
  innerBlock = '',
  skillHintBlock = '',
  energyLine = '',
  // P76-S9 R27：能力卡（可选；由宿主能力服务按当前注册表/健康/启用状态生成；不给不注入）。
  capabilityCard = '',
  // P74-S7 R20：运行时传 daily=true 才记账；预览/单测默认不写盘。
  daily = false,
  sessionId = '',
} = {}) {
  const timeLine = localTimeBlock(now, resolveTimezone(config));
  const addresses = homeAddresses(characterId);
  const pointer = {
    cardUri: addresses.card.uri,
    innerUri: addresses.inner.uri,
    shortUri: addresses.short.uri,
    longIndexUri: addresses.longIndex.uri,
    keyIndexUri: addresses.keyIndex.uri,
    skillsUri: addresses.skills.uri,
  };
  const pointerFallback = renderHomePointer({
    name: characterName,
    owner,
    scene: 'main',
    characterId,
    canWriteInner: true,
    canWriteCard: true,
    compact: true,
  });
  const head = headLine(characterName, owner);
  const tokenLine = `【会话令牌】${token || '（缺失）'}`;
  const digest = memoryDigestFor(characterDir, config, { focusText: recallFocusText(characterDir, '') });
  const providers = {
    'main-time': timeLine,
    'main-pointer': pointer,
    'main-token': tokenLine,
    ...(digest ? { 'memory-digest': { memoryDigest: digest } } : {}),
  };
  const fallback = [timeLine, head, tokenLine, pointerFallback].filter(Boolean).join('\n\n');
  const spine = useSpineMain(config);
  const spineIds = spine ? spineMainLayout(characterDir) : null;
  const useSpine = Boolean(spine && spineIds && spineIds.length);
  const composed = composeOrFallback({
    characterDir,
    platform: 'main',
    variant: 'bootstrap',
    turn: 'first',
    providers,
    ctx: { characterName, owner },
    ids: useSpine ? spineIds : idsFor(characterDir, 'main', 'bootstrap', 'first'),
    layout: useSpine ? spineIds : null,
    extraDefs: useSpine ? SPINE_SEGMENTS : [],
    fallback,
  });
  // P58-R3：首启带一次「焦点 3 条 + 置顶心念 2 条 + 情绪一行」（≤450 字，由调用方 buildInnerBlock 生成）。
  // 追加在合成文本之后：脊梁布局的最后一节是地址簿（指针），所以「指针之后」就是这里；
  // 不往 prompt-modules 的段清单里加东西，避免动脊梁布局。
  const inner = String(innerBlock ?? '').trim().slice(0, 450);
  // P58-R5：首轮给本场景书单（书号+标题+什么时候用，≤7 本、≤400 字）。
  // 同样追加在合成文本之后，不进 prompt-modules 的段清单/布局。
  const skills = String(skillHintBlock ?? '').trim().slice(0, 400);
  // P62-R11：额度/峰谷/睡醒一行（可选；只在主循环首启追加，不新增段）。
  const energy = energyBrief(energyLine);
  const card = capabilityBrief(capabilityCard);
  const extras = [card, energy, inner, skills].filter(Boolean).join('\n\n');
  const body = extras ? `${composed}\n\n${extras}` : composed;
  // P14-R2：换段后的第一段话先看交接；没有交接就保持原样。
  const block = renderHandoffBlock(handoff);
  const ledgerBlock = renderWorkLedgerBlock(characterDir, 'main', { maxChars: 420 });
  const fullBase = block ? `${block}\n\n${body}` : body;
  const full = ledgerBlock ? `${fullBase}\n\n${ledgerBlock}` : fullBase;
  if (!daily || !characterDir) return full;
  const gate = dailyManualDue({ characterDir, surface: 'main', now, config });
  if (!gate.enabled) return full;
  if (!gate.due) {
    const resumeBlock = handoff ? renderHandoffIncrementalBlock(handoff) : '';
    const concise = buildMainConcisePrompt({
      characterDir, tokenLine, timeLine, head, config, characterName, owner, now,
      handoff: null, capabilityCard,
      fallback: [resumeBlock, head, timeLine, tokenLine, '【精简开场】今天的完整手册已给过；按需用 home_prompt(read) 取全文，安全边界与审批规则始终有效。'].filter(Boolean).join('\n\n'),
    });
    // P74-R20/R23：换段后同日新会话仍需带交接摘要（只给精简开场，不重发地址簿/长手册）。
    return block ? `${block}\n\n${concise}` : concise;
  }
  markDailyManual({ characterDir, surface: 'main', sessionId, hash: buildDailyManualHash(full), now, config });
  return full;
}

export function buildMainTickPrompt({
  reason = 'tick',
  detail = '',
  characterName = '（未命名角色）',
  owner = '主人',
  characterDir = '',
  token = '',
  config = {},
  commands = [],
  revision = 0,
  previousRevision = 0,
  innerSummary = '',
  heartbeatText = '',
  skillHintBlock = '',
  recentLimitChars = 300,
  recentMaxRounds = 6,
  maxChars = 1200,
  energyLine = '',
  capabilityCard = '',
  selfWorkBlock = '',
  intentBlock = '',
  rhythmBlock = '',
  now = Date.now(),
  daily = false,
  sessionId = '',
  characterId = '',
} = {}) {
  const active = (Array.isArray(commands) ? commands : []).filter((item) => !['done', 'failed', 'cancelled'].includes(item?.state));
  const byState = {};
  for (const item of active) byState[item.state] = (byState[item.state] ?? 0) + 1;
  const commandLine = active.length
    ? `活跃 ${active.length}（${Object.entries(byState).map(([state, count]) => `${state} ${count}`).join(' / ')}）`
    : '没有活跃命令';
  const delta = Math.max(0, Number(revision) - Number(previousRevision));
  const memoryBrief = delta > 0 ? `有更新（+${delta}）` : '无更新';
  const time = localTimeBlock(now, resolveTimezone(config));
  const reasonLabel = REASON_LABELS[reason] ?? reason;
  const head = headLine(characterName, owner);
  const tokenLine = `【会话令牌】${token || '（缺失）'}`;
  // P22-R3：tick 的内心摘要带规划 id（1200 字上限），省掉为了拿 id 反复 read 25k。
  const inner = brief(innerSummary, 1200);
  const detailBrief = brief(detail, 60);
  const status = [
    '【状态】',
    `命令：${brief(commandLine, 80)}`,
    `记忆：${memoryBrief}`,
    `内心：${inner || '（无变化）'}`,
    `这次：${detailBrief || '（无由头）'}`,
  ].join('\n');
  // P74-S7 R20：当天主循环第一次真正启动（任意原因）→ 完整手册 + 本次醒来状态；之后照旧短续接。
  if (daily && characterDir) {
    const gate = dailyManualDue({ characterDir, surface: 'main', now, config });
    if (gate.enabled && gate.due) {
      const full = buildMainBootstrapPrompt({
        characterName, owner, characterId, characterDir, token, config, now,
        handoff: null, innerBlock: innerSummary, skillHintBlock, energyLine, capabilityCard, daily: false,
      });
      const extra = [status, String(selfWorkBlock ?? '').trim().slice(0, 400), String(intentBlock ?? '').trim().slice(0, 320),
        String(rhythmBlock ?? '').trim().slice(0, 600)].filter(Boolean).join('\n\n');
      const text = extra ? `${full}\n\n${extra}` : full;
      markDailyManual({ characterDir, surface: 'main', sessionId, hash: buildDailyManualHash(text), now, config });
      return text;
    }
  }
  const digest = memoryDigestFor(characterDir, config, { focusText: recallFocusText(characterDir, detail) });
  const providers = {
    'main-time': time,
    // P62-R11：能量行（额度/峰谷/睡醒）；调用方没传时写「额度未知」，不编数字。
    'main-tick-head': { reasonLabel, energyLine: energyBrief(energyLine) || '【额度】额度未知' },
    'main-token': tokenLine,
    ...(digest ? { 'memory-digest': { memoryDigest: digest } } : {}),
    'main-status': {
      commandLine: brief(commandLine, 80),
      memoryBrief,
      innerBrief: inner || '（无变化）',
      detailBrief: detailBrief || '（无由头）',
    },
    ...(heartbeatText ? { 'spine-heartbeat': { heartbeatText: brief(heartbeatText, 500) } } : {}),
  };
  const fallback = [head, time, tokenLine, status].filter(Boolean).join('\n\n');
  const spine = useSpineMain(config);
  const spineIds = spine ? spineMainLayout(characterDir) : null;
  const useSpine = Boolean(spine && spineIds && spineIds.length);
  const composed = composeOrFallback({
    characterDir,
    platform: 'main',
    variant: 'tick',
    turn: 'continue',
    providers,
    ctx: { characterName, owner },
    ids: useSpine ? spineIds : idsFor(characterDir, 'main', 'tick', 'continue'),
    layout: useSpine ? spineIds : null,
    extraDefs: useSpine ? SPINE_SEGMENTS : [],
    fallback,
  });
  // main-status 是退役段（R10 前不进布局）；tick 续接仍要有状态行，缺少时补一行。
  const withStatus = composed.includes('【状态】') ? composed : `${composed}\n\n${status}`;
  // P52-R4：醒来先看最近发生了什么，不要只看“+N”。块本身带“要全文用工具”的尾注。
  // P58-R7：最近记忆改为「按剩余额度」取（宽窗 1500/窄 300，总长宽 2400/窄 1200）。
  // 先把基础块和技巧块的字数算清，剩下的才给最近记忆 —— 技巧块不再被尾部截断砍掉。
  const skills = String(skillHintBlock ?? '').trim().slice(0, 400);
  // P62-R12：自选任务提示块（≤400 字；旁路追加，不新增提示词段）。它比书单优先，别被截掉。
  const selfWork = String(selfWorkBlock ?? '').trim().slice(0, 400);
  // P63-R5：自主意图提示块（≤300 字；同样是旁路追加，不新增提示词段/registry）。
  const intent = String(intentBlock ?? '').trim().slice(0, 320);
  // P74-R11：节律包（≤600 字；只在 rhythm-self/rhythm-active 唤醒时由 supervisor 传入；旁路追加，不新增段）。
  const rhythm = String(rhythmBlock ?? '').trim().slice(0, 600);
  // P74-S7 R20/R21：安全边界与硬闸索引每轮都在，续接预算需容得下它们 + 本轮状态/心跳，不把心跳截掉。
  const cap = Math.max(2400, Math.round(Number(maxChars) || 1200));
  const skillCost = skills ? skills.length + 2 : 0;
  const selfCost = selfWork ? selfWork.length + 2 : 0;
  const intentCost = intent ? intent.length + 2 : 0;
  const rhythmCost = rhythm ? rhythm.length + 2 : 0;
  let base = withStatus;
  if (base.length + skillCost + selfCost + intentCost + rhythmCost > cap) {
    base = base.slice(0, Math.max(200, cap - skillCost - selfCost - intentCost - rhythmCost));
  }
  const recent = budgetedRecentMemory(characterDir, {
    baseChars: base.length, tailChars: skillCost + selfCost + intentCost + rhythmCost, maxChars: cap,
    limitChars: recentLimitChars, maxRounds: recentMaxRounds,
  });
  const ledger = renderWorkLedgerBlock(characterDir, 'main', { maxChars: 400 });
  const text = [base, selfWork, intent, rhythm, ledger, recent.text, skills].filter(Boolean).join('\n\n');
  return text.length <= cap ? text : `${text.slice(0, cap)}\n\n${ledger}`.trim();
}

/**
 * P45-R3：回合不在时的短续接。只给交接 + 时间/身份/令牌/本次由头/心跳；
 * 不重发框架/工具；有活就继续，没活就 wait。
 */
export function buildMainResumePrompt(options = {}) {
  const {
    handoff = null,
    heartbeatText = '',
    detail = '上一回合结束；先看交接，有活继续，没活就 wait',
    characterName = '（未命名角色）',
    owner = '主人',
    characterDir = '',
    token = '',
    config = {},
    now = Date.now(),
    commands = [],
    revision = 0,
    previousRevision = 0,
    mailboxUnread = 0,
    innerSummary = '',
    recentLimitChars = 800,
    recentMaxRounds = 6,
    maxChars = 2500,
    skillHintBlock = '',
    energyLine = '',
    // P76-S9 R27：只在每日首次完整手册（走内部 bootstrap）时注入；日常续接不常驻。
    capabilityCard = '',
    intentBlock = '',
    // P74-R11：节律包（≤600 字；只有 rhythm-self/rhythm-active 唤醒时由 supervisor 传入；旁路追加）。
    rhythmBlock = '',
    // P63-R10（F-C2）：同会话二次交接只给增量小提醒（这个对象非空就替换掉全套 handoff 块）。
    handoffIncremental = null,
    daily = false,
    sessionId = '',
    characterId = '',
  } = options;
  const spine = useSpineMain(config);
  const timeLine = localTimeBlock(now, resolveTimezone(config));
  const tokenLine = `【会话令牌】${token || '（缺失）'}`;
  if (daily && characterDir) {
    const gate = dailyManualDue({ characterDir, surface: 'main', now, config });
    if (gate.enabled && gate.due) {
      const full = buildMainBootstrapPrompt({
        characterName, owner, characterId, characterDir, token, config, now,
        handoff: null, innerBlock: innerSummary, skillHintBlock, energyLine, capabilityCard, daily: false,
      });
      const text = `${full}\n\n【本次醒来】${String(detail || '').slice(0, 120)}`;
      markDailyManual({ characterDir, surface: 'main', sessionId, hash: buildDailyManualHash(text), now, config });
      return text;
    }
  }
  const heartbeat = String(heartbeatText || '').slice(0, 500);
  // P55-R9：续接走同一套段清单（turn=continue），不再手写 ids。
  const plan = planFor({ characterDir, platform: 'main', stage: 'tick', turn: 'continue' });
  const ids = plan.ok ? plan.ids : null;
  const active = (Array.isArray(commands) ? commands : [])
    .filter((item) => item && !['done', 'failed', 'cancelled'].includes(item.state));
  const delta = Math.max(0, Number(revision) - Number(previousRevision) || 0);
  const unread = Math.max(0, Number(mailboxUnread) || 0);
  const commandLine = `活跃命令 ${active.length}${unread ? `｜信箱 ${unread} 封未读` : ''}`;
  // P65-R18-fix43：换段/重启后的启动必读。以前只给 1200 字交接 + 短续接，新会话不知道
  // 未读/活跃命令/技巧在哪，第一反应就是 wait。这里把清单放在最前，并配合 wait 的一次拒绝。
  const activeBrief = active.slice(0, 5)
    .map((item) => `${String(item.id || '')}(${String(item.state || '')})`)
    .join('、');
  const bootBlock = [
    '【启动必读 · 做完再 wait】',
    `1) 先看下面的交接摘要；2) 读控制台未读${unread ? `（${unread} 封）` : '（没有未读也要看一眼最近消息）'}；`
      + `3) 看活跃命令${activeBrief ? `：${activeBrief}` : '（当前没有）'}；4) 看技巧/记忆索引。`,
    '第一次 home_subsystem(wait) 会被拒绝一次——那是提醒你先读；读完这几样再 wait。',
  ].join('\n');
  // P58-R3：续接也按变化发（≤250 字）；没变化保持「（无变化）」。
  const innerBrief = brief(innerSummary, 250) || '（无变化）';
  const providers = {
    'main-head': { characterName, owner },
    'main-time': timeLine,
    'main-token': tokenLine,
    'main-tick-head': { reasonLabel: '恢复/续接', energyLine: energyBrief(energyLine) || '【额度】额度未知' },
    'main-status': { commandLine, memoryBrief: `记忆 +${delta}`, innerBrief, detailBrief: brief(detail, 60) },
    ...(spine || heartbeat ? { 'spine-heartbeat': { heartbeatText: heartbeat || '（无心跳）' } } : {}),
  };
  const fallback = [headLine(characterName, owner), timeLine, tokenLine, heartbeat, '有活继续，没活就 home_subsystem(wait)。']
    .filter(Boolean).join('\n\n');
  const body = composeOrFallback({
    characterDir,
    platform: 'main',
    variant: 'tick',
    turn: 'continue',
    providers,
    ctx: { characterName, owner },
    ids,
    layout: null,
    extraDefs: [],
    fallback,
  });
  // P63-R10（F-C2）：同一会话里这个版本的交接开头已经给过 → 只补 ≤260 字增量，不重放 ≤600 字全文。
  const block = String(
    handoffIncremental
      ? renderHandoffIncrementalBlock(handoffIncremental)
      : renderHandoffBlock(handoff),
  ).trim().slice(0, handoffIncremental ? HANDOFF_INCREMENTAL_MAX_CHARS : 600);
  const bodyStatus = body.includes('【状态】')
    ? body
    : `${body}\n\n【状态】${commandLine}｜记忆 +${delta}${innerBrief !== '（无变化）' ? `｜内心：${innerBrief}` : ''}`;
  // P64-R13：续接纪律段（spine-continue）已经给过「【续接】…」时不再重复头，
  // 只留出口提醒（原来两处同义，注入里出现两个【续接】）。
  const tailLine = body.includes('【续接】')
    ? '等子系统/命令结果用 home_subsystem(wait)；不要用 home_command(wait) 长等（会挡住主人的话）。有活继续，没活 home_subsystem(wait)。'
    : '【续接】等子系统/命令结果用 home_subsystem(wait)；不要用 home_command(wait) 长等（会挡住主人的话）。有活继续，没活 home_subsystem(wait)。';
  // P52-R4：resume 合计 ≤2500（续接本体 ≤1700 + 最近记忆 ≤800）。
  // P58-R7：宽窗（隔夜/久别）给 ≤3200、最近记忆 ≤1500；窄窗维持 2500/800。
  // 同样先算交接＋续接本体＋尾注的字数，剩下的给最近记忆（下限 120 字），不做尾部截断。
  const cap = Math.max(800, Math.round(Number(maxChars) || 2500));
  // P58-R16-fix1：进程重启后主循环走的是 resume（继承旧会话），原来这条路上没有书单，
  // 要等下一次 tick 才补 3 本——她可能几小时都没醒，等于「开机第一眼看不到技巧」。
  // 这里让 resume 也带一次首轮书单（≤7 本、≤400 字），并计入预算，避免把最近记忆挤掉。
  const skills = String(skillHintBlock ?? '').trim().slice(0, 400);
  // P63-R5：自主意图块（只在 intent 唤醒时传；≤300 字，旁路追加）。
  const intent = String(intentBlock ?? '').trim().slice(0, 320);
  // P74-R11：节律包（只在 rhythm 唤醒时传；≤600 字，旁路追加，不新增段/registry）。
  const rhythm = String(rhythmBlock ?? '').trim().slice(0, 600);
  const reserved = block.length + bodyStatus.length + tailLine.length + 6
    + (skills ? skills.length + 4 : 0) + (intent ? intent.length + 4 : 0) + (rhythm ? rhythm.length + 4 : 0)
    + (renderWorkLedgerBlock(characterDir, 'main', { maxChars: 400 }).length || 0) + 4;
  const recent = budgetedRecentMemory(characterDir, {
    baseChars: reserved, tailChars: 0, maxChars: cap,
    limitChars: recentLimitChars, maxRounds: recentMaxRounds,
  });
  const ledger = renderWorkLedgerBlock(characterDir, 'main', { maxChars: 400 });
  const text = [bootBlock, block, bodyStatus, intent, rhythm, ledger, skills, recent.text, tailLine].filter(Boolean).join('\n\n');
  return text.length <= cap ? text : `${text.slice(0, cap)}\n\n${ledger}`.trim();
}
