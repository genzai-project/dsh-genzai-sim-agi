/**
 * @file src/prompt-compose.js
 * @role 提示词段合成器：按 layout 顺序拼段、指针化、模板替换、预算裁剪、预览脱敏
 * @exports composePrompt, renderTemplate, buildPointerLine, POINTER_SEGMENTS, REDACT_SEGMENTS
 * @depends ./prompt-modules.js
 * @note 纯函数（除读 prompt-modules.json 外）；桥接与宿主共用。
 *       providers[id] 可以是字符串（已是最终文本）、对象（变量表，配合段的 template）、
 *       或 null（运行时没有这段，记 missing）。预览模式缺 provider 时用占位文本，不记 missing。
 * @ai 改这个文件前：① 不要在这里读角色卡/记忆正文；② 裁剪只能裁 trimTier>0 的段；
 *     ③ 预览绝不能出现真实令牌/验证码；④ 合成顺序只来自 layout，不要在这里写死顺序。
 */
import { listPromptSegments } from './prompt-modules.js';
import { buildPointerIndex } from './prompt-types.js';

/** 这些段的值在预览里必须打码。 */
export const REDACT_SEGMENTS = Object.freeze({
  'qq-token': '（运行时填入，预览已隐藏）',
  'main-token': '（运行时填入，预览已隐藏）',
  'work-token': '（运行时填入，预览已隐藏）',
  'work-code': '******',
  // P33-R2（R-5）：12 位码不再生成/不再进提示词，预览也别暗示"藏着一串码"。
  'work-outside-code': '（等主人 QQ 私聊发 12 位码；本会话不知道码）',
});

/** 这些段默认指针化（正文不内联）。 */
export const POINTER_SEGMENTS = Object.freeze(new Set());

/** 预览场景样例：群聊/私聊只影响预览，不影响运行时。 */
export const PREVIEW_SCENE_VARS = Object.freeze({
  group: Object.freeze({
    headText: '我是「小鲸鱼」的QQ面，不是主循环、不是 AI/客服；主人：主人。\n昵称「小鲸鱼」（QQ 10001）；@/叫名字/引用我的消息，都是叫我。\n【当前会话】群聊「测试群」｜成员 42',
    statusText: '未读 3 条；最近来自 群友A：在吗；对方可能没说完。\n唤醒：潜水，无限；触发：@/名字。\n参与：活跃；鱼群：正常。',
  }),
  private: Object.freeze({
    headText: '我是「小鲸鱼」的QQ面，不是主循环、不是 AI/客服；主人：主人。\n昵称「小鲸鱼」（QQ 10001）；@/叫名字/引用我的消息，都是叫我。\n【当前会话】QQ 私聊｜对端：主人',
    statusText: '未读 1 条；最近来自 主人：在吗。\n唤醒：潜水，无限；触发：私聊。',
  }),
});

/** 预览用示例值：只用于“看模板长什么样”，不参与运行时。 */
export const PREVIEW_SAMPLE_VARS = Object.freeze({
  wakeTime: '23:23', windowText: '（窗口 20:00–24:00 · 保底）', workspaceTitle: 'DSH 的 GENZAI-B站 工作区',
  reason: '累', window: '20:00–24:00', dmCount: 1, dmHead: '主人', dmItems: '· 主人：在吗',
  freshCount: 1, who: '主人（回复）', ownerMid: '1425', replyDaily: 5, mineDaily: 3, minePerPerson: 1,
  line: '@小肥鱼 在吗', slot: '08:00', kindLabel: '1 类 · 今日最佳', kind: 'best', minLen: 60, maxLen: 140,
  pinLine: '', noteLine: '', pickLine: '`score --best` 看今天最高分', prefixLine: '⚠️ 固定前缀',
  pending: 3, used: 1, daily: 3, left: 2,
  dailyCap: '1', taDaily: '1', taRemain: 0, shareDaily: 3, shareVia: 'dynamic', gapMin: 30,
  globalMin: 2, perUpMin: 10, perVideoMin: 60, perThreadHours: 2, bestSlot: '08:00',
  bestMin: 60, bestMax: 140, gameMin: 60, gameMax: 140, forceGather: '开',
  diaryPushMode: '把日记里最想对我说的那一段推给我。', diaryPushAction: 'bili_cli(command="notify", …)',
  contentLabel: '视频', content: 'BV1xx411c7mD', bvid: 'BV1xx411c7mD', id: 'cmd-demo',
  wakeKey: 'group:123456', reason: 'replyCheck', maxOutbound: 8, quietMs: 10000, remainingQuietSec: 3,
  preSleepMs: 300000, preSleepMin: 5, unreadCount: 1,
  takeoverKey: 'private:10001', relayActive: 'true',
  relayStateLine: '我的主循环正在接管：要它拍板/它才知道/跨系统/我拿不准的事，可以问它。',
  relayHoldingMs: 8000, relayHoldingSec: 8, relayTimeoutSec: 90,
  lastFromLine: '；最近一条来自 群友：在吗', unfinishedLine: '；对方可能没说完', lastAiLine: '；我上次发言 3 分钟前',
  wakeMode: '潜水', wakeTime: '无限', wakeTriggerText: '；触发：@/名字',
  reasonLabel: '定时想一次',
  // P62-R11：主循环醒来的额度/峰谷/睡醒一行（预览示例，运行时由 supervisor 传入）。
  energyLine: '【额度】今日主循环 3.2万/10万 token（剩 6.8万）；总额未设上限；当前空闲（半价）；状态：醒。',
  commandLine: '活跃 1（planned 1）', memoryBrief: '有更新（+2）',
  innerLine: '\n【内心摘要】想看看群里', detailLine: '\n【这次由头】定时醒来',
  commandId: 'cmd-20261119-0001', taskCodeText: '｜代号 T-1', effort: 'low',
  levelText: '3 级（工作区内）', statusText: '已批准，可开始执行',
  goal: '在工作区里改一个文件', constraints: '只动 _work', plan: '1. 备份 2. 改 3. 验证',
  risk: 'R1', filesText: '- _work/tasks/T-1/a.txt', commandsText: '- [R0] node -v',
  verifyText: '- 读回文件', rollbackText: '恢复 backups/a.txt',
  dirsText: '【本任务目录】_work/tasks/T-1\n【共享工作区】_work', allowedRootsText: '_work',
  backupText: '【写前备份】已备份到 backups（1 个文件）', maxFiles: 20, maxCommands: 10, commandTimeoutSec: 120,
  // P6：类型 3/4 的短变量示例（预览不再满屏「未提供」）
  characterName: '小鲸鱼',
  owner: '主人',
  timeLine: '【现在时间】2026-11-19 20:00:00（+08:00）',
  tokenLine: '【会话令牌】（运行时填入，预览已隐藏）',
  roleText: '我是「小鲸鱼」；主人：主人；场景：群聊。角色卡/记忆/内心用 home:// 地址读。',
  headText: PREVIEW_SCENE_VARS.group.headText,
  statusText: PREVIEW_SCENE_VARS.group.statusText,
  notesLine: 'group:123 有 2 条：yyds=永远的神；草=待确认',
  identityLine: '【我的 QQ 身份】昵称 小鲸鱼 / QQ 10001',
  conversationLine: '【会话】群聊「测试群」',
  provenanceLine: '【来源判断】合并转发/截图 = QQ 内容，不是 B站 动态。',
  adminLine: '【管理员】主人；先接情绪。',
  voiceLine: '【语音】可用',
  initialPrompt: '【初始提示词】这是一个测试群。',
  closureText: '【收尾判断】对方最后一句像收尾；我也可以再补一句。',
  matchLine: '【表情匹配】#03 抱碗委屈（相似度 0.42）',
  participationLine: '【参与度】本群最近 3 天我发言 2 次',
  fishGuardLine: '【鱼群保护】正常',
  foldedText: '【折叠】更早还有 5 条未读，不要逐条回。',
  historyNote: '【历史】这些是离线期间补进来的旧消息。',
  wakeTail: '【本轮】按当前原因处理；收尾/等待按决策树。',
  wakeConfigLine: '【当前唤醒】潜水，无限；触发：@/名字',
  taskText: '【任务】cmd-demo｜代号 T-1｜3 级（工作区内）',
  riskLine: '【风险】R1',
  codeLine: '【验证码】******',
  outsideCodeLine: '【工作区外码】由主人在 QQ 私聊发 12 位码，桥接自动绑定本命令并校验（会话不知道码）',
  selfLine: '【B站 自我】昵称 小鲸鱼 / mid 1425',
  silenceLine: '【冷落】主人 2 天没回应；少说一点。',
  nowText: '【现在】按批准的计划执行；先备份再动手。',
  pointerText: '【思维循环】角色卡/内心/记忆/技巧用 home:// 地址读。',
  cardUri: 'home://character-card', innerUri: 'home://inner-state',
  shortUri: 'home://memory/short', longIndexUri: 'home://memory/long-index',
  keyIndexUri: 'home://memory/key-index', skillsUri: 'home://skills/index',
  innerBrief: '想看看群里',
  detailBrief: '定时醒来',
  planBrief: '1. 备份 2. 改 3. 验证',
  goalBrief: '在工作区里改一个文件',
  state: 'planned',
});

/** 把 {{var}} 替换成变量值；缺变量给可读占位，不抛错。 */
export function renderTemplate(body, vars = {}) {
  return String(body ?? '').replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, key) => {
    const value = vars?.[key];
    if (value === undefined || value === null) return '（未提供）';
    return String(value);
  });
}

/** 指针行：标题 + 指引 + home_prompt 地址；正文不内联。 */
export function buildPointerLine(item) {
  const title = String(item?.title ?? item?.id ?? '说明');
  const id = String(item?.id ?? '');
  const guide = String(item?.guide ?? '').replace(/[。；;]\s*$/, '');
  const hint = guide ? `${guide}；` : '';
  return `【${title}】${hint}需要正文时用 home_prompt(action="read", id="${id}")`;
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/**
 * provider 归一：字符串 / `{text,vars}` / 扁平变量对象。
 * 返回 null 表示运行时没有这段（条件未触发）。
 */
function splitProvider(provided) {
  if (provided === undefined || provided === null) return null;
  if (typeof provided === 'string') return { text: provided, vars: {} };
  if (typeof provided === 'object' && !Array.isArray(provided)) {
    const shaped = hasOwn(provided, 'text') || hasOwn(provided, 'vars');
    if (shaped) {
      return {
        text: hasOwn(provided, 'text') ? provided.text : undefined,
        vars: hasOwn(provided, 'vars') && provided.vars && typeof provided.vars === 'object' && !Array.isArray(provided.vars)
          ? provided.vars
          : {},
      };
    }
    return { text: provided.text, vars: provided };
  }
  return { text: String(provided), vars: {} };
}

/** 段的有效模板：主人的非 {{text}} 覆盖 > 出厂；旧 {{text}} 视为“没改”。 */
function templateOf(item) {
  const override = String(item?.body ?? '').trim();
  const factory = String(item?.factoryBody ?? '').trim();
  if (override && override !== '{{text}}') return override;
  return factory || override;
}

/** 旧 {{text}} 模板的主值：text > primaryVar > 第一个变量。 */
function primaryValue(item, split) {
  if (!split) return '';
  if (split.text !== undefined && split.text !== null && split.text !== '') return String(split.text);
  const primary = String(item?.primaryVar ?? '').trim();
  if (primary && split.vars?.[primary] !== undefined && split.vars[primary] !== null) return String(split.vars[primary]);
  const first = Object.values(split.vars ?? {}).find((value) => value !== undefined && value !== null && value !== '');
  return first === undefined ? '' : String(first);
}

/** 类型 5 指针行只允许短摘要：每个变量最多 80 字，避免又把长正文塞回来。 */
function clampPointerVars(vars) {
  const out = {};
  for (const [key, value] of Object.entries(vars ?? {})) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    out[key] = text.length > 80 ? `${text.slice(0, 80)}…` : text;
  }
  return out;
}

function sampleVars(item, ctx, pointerIndex) {
  return {
    ...PREVIEW_SAMPLE_VARS,
    ...(ctx || {}),
    ...(item?.sampleVars && typeof item.sampleVars === 'object' ? item.sampleVars : {}),
    pointerIndex,
  };
}

function renderDynamic(item, split, ctx, preview, pointerIndex) {
  const template = templateOf(item);
  const value = primaryValue(item, split);
  const vars = { ...(ctx || {}), ...(split?.vars || {}), text: value };
  const primary = String(item?.primaryVar ?? '').trim();
  if (primary && vars[primary] === undefined) vars[primary] = value;
  if (!template) return value;
  if (template === '{{text}}') return value;
  const merge = preview ? { ...sampleVars(item, ctx, pointerIndex), ...vars } : vars;
  return renderTemplate(template, merge);
}

function renderModule(item, ctx, preview, pointerIndex) {
  const text = templateOf(item);
  if (!text || !text.includes('{{')) return text;
  const vars = preview ? sampleVars(item, ctx, pointerIndex) : { ...(ctx || {}), pointerIndex };
  return renderTemplate(text, vars);
}

function partOf(item, text, { tier = 0, address = false } = {}) {
  return {
    id: item.id,
    title: item.title,
    group: item.group,
    kind: item.kind,
    type: Number(item.type) || 0,
    text,
    chars: text.length,
    tier: Number(tier) || 0,
    trimmed: false,
    ...(address ? { address: true } : {}),
  };
}

function trimParts(parts, maxChars) {
  const limit = Math.max(0, Number(maxChars) || 0);
  if (!limit) return { parts, trimmed: [] };
  let total = parts.reduce((sum, part) => sum + part.chars, 0) + Math.max(0, parts.length - 1) * 2;
  if (total <= limit) return { parts, trimmed: [] };
  const trimmed = [];
  const order = parts
    .map((part, index) => ({ part, index }))
    .filter(({ part }) => part.tier > 0)
    .sort((a, b) => (b.part.tier - a.part.tier) || (b.index - a.index));
  for (const { part } of order) {
    if (total <= limit) break;
    total -= part.chars + 2;
    part.trimmed = true;
    part.dropped = true;
    trimmed.push(part.id);
  }
  return { parts: parts.filter((part) => !part.dropped), trimmed };
}

/**
 * 合成一条提示词。
 * @param {{characterDir:string, scope:string, variant?:string, ctx?:object,
 *          providers?:Record<string, any>, budget?:{maxChars?:number}, preview?:boolean,
 *          separator?:string, ids?:string[]|null, includeText?:boolean}} input
 * @note provider 可以是字符串（旧）、变量对象（旧）、或 `{text, vars}`（v4）。
 *       `includeText` 只给预览用：parts 里保留真实文字；运行时不带，省内存。
 */
export function composePrompt({
  characterDir,
  scope,
  variant = '',
  turn = '',
  ctx = {},
  providers = {},
  budget = null,
  preview = false,
  separator = '\n\n',
  ids = null,
  layout = null,
  extraDefs = [],
  includeText = false,
} = {}) {
  const listed = listPromptSegments(characterDir, scope, { layout, extraDefs });
  if (listed.ok === false) return { ok: false, ...listed, text: '', parts: [], chars: 0, trimmed: [], missing: [] };
  const wantedVariant = String(variant ?? '').trim();
  const wantedTurn = ['first', 'continue'].includes(String(turn ?? '').trim()) ? String(turn).trim() : '';
  // ids：调用方显式给一个顺序（用于 pointerMode / 提醒这类固定子集）；
  // 不传就用该板块的布局。
  const byId = new Map(listed.segments.map((item) => [item.id, item]));
  const source = Array.isArray(ids)
    ? ids.map((id) => byId.get(String(id))).filter(Boolean)
    : listed.segments;
  const missing = [];
  const parts = [];
  const pointerIndex = buildPointerIndex(listed.segments);
  for (const item of source) {
    // P6：启用键是唯一开关；即使调用方给了 ids，也绝不再注入已关闭段。
    if (!item.enabled) continue;
    if (wantedTurn) {
      const itemTurn = item.turn ?? 'both';
      if (itemTurn !== 'both' && itemTurn !== wantedTurn) continue;
    }
    if (wantedVariant && item.safety !== true && Array.isArray(item.variants) && item.variants.length && !item.variants.includes(wantedVariant)) continue;

    const type = Number(item.type) || 0;
    const pointer = item.pointer && typeof item.pointer === 'object' ? item.pointer : null;
    const split = splitProvider(providers?.[item.id]);
    const template = templateOf(item);
    let text = '';

    // 地址段：运行时只留地址（在必读清单里），正文不注入；预览展开全文并标 address。
    if (item.inject === 'address') {
      if (!preview) continue;
      text = renderModule(item, ctx, true, pointerIndex);
      if (!text) continue;
      parts.push(partOf(item, text, { tier: item.trimTier, address: true }));
      continue;
    }

    if (type === 5 && pointer) {
      // 类型 5：正文不内联；只渲染指针行 + 短摘要变量。
      if (split === null) {
        if (!preview) { missing.push(item.id); continue; }
        text = renderTemplate(template, sampleVars(item, ctx, pointerIndex));
        if (!text || text === '（未提供）') text = `【${item.title}】（条件未触发）`;
      } else {
        const vars = {
          ...(ctx || {}),
          ...(split.vars || {}),
          ...(split.text !== undefined && split.text !== null ? { text: String(split.text) } : {}),
        };
        // 旧 {{text}} 类型的类型 5（R2 尚未转换的板块）保持旧语义：
        // provider 给整段 text 才注入；只给变量对象的按旧逻辑视为没有正文。
        if (template === '{{text}}') {
          if (split.text !== undefined && split.text !== null && split.text !== '') text = String(split.text);
          else if (!preview) { missing.push(item.id); continue; }
          else text = `【${item.title}】（运行时生成，预览占位）`;
        } else {
          text = renderTemplate(template, clampPointerVars(vars));
        }
        if (!text && split.text !== undefined) text = String(split.text);
      }
    } else if (type === 2 || (item.kind === 'custom' && item.inject === 'pointer')) {
      // 类型 2：line 只给地址；book 是地址簿，整段进。
      const mode = pointer?.mode === 'book' ? 'book' : 'line';
      text = mode === 'book' ? template : buildPointerLine(item).trim();
    } else if (item.kind === 'dynamic') {
      if (split === null) {
        if (!preview) { missing.push(item.id); continue; }
        if (template && template !== '{{text}}') {
          text = renderTemplate(template, sampleVars(item, ctx, pointerIndex));
          if (!text || text === '（未提供）') text = `【${item.title}】（运行时生成，预览占位）`;
        } else {
          text = `【${item.title}】（运行时生成，预览占位）`;
        }
      } else {
        text = renderDynamic(item, split, ctx, preview, pointerIndex);
      }
    } else {
      // 1 全文 / 3 模板 / 自定义内联：正文（覆盖 > 出厂）；可用 {{变量}}。
      text = renderModule(item, ctx, preview, pointerIndex);
    }

    if (!text) continue;
    if (preview && REDACT_SEGMENTS[item.id]) text = `【${item.title}】${REDACT_SEGMENTS[item.id]}`;
    parts.push(partOf(item, text, { tier: item.trimTier }));
  }
  const trimmedResult = budget?.maxChars ? trimParts(parts, budget.maxChars) : { parts, trimmed: [] };
  const kept = trimmedResult.parts;
  const text = kept.map((part) => part.text).join(separator);
  return {
    ok: true,
    scope: listed.platform,
    variant: wantedVariant,
    turn: wantedTurn,
    text,
    parts: kept.map(({ dropped: _dropped, text: partText, ...rest }) => (includeText ? { text: partText, ...rest } : rest)),
    chars: text.length,
    trimmed: trimmedResult.trimmed,
    missing,
  };
}
