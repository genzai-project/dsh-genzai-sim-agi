/**
 * @file src/bridge/wechat/prompt.js
 * @role P73-S5：微信面唤醒 / 续接提示词纯函数（复用 S2 提示词面 + 共享 composePrompt；不复制 QQ 大函数）
 * @exports WECHAT_SCENES, wechatSceneForWake, buildWechatSnapshotText, renderWechatStatusText,
 *          buildWechatWakePrompt, buildWechatContinuationPrompt, buildWechatFallbackPrompt,
 *          buildWechatHandoffSummary, WECHAT_IDENTITY_HEAD
 * @note 只是拼文本：不发请求、不读盘（读提示词模块配置由 composePrompt/planFor 负责）。
 *       令牌只作为提示词内容返回给调用方，调用方不得把返回值写日志/审计/页面。
 */
import { composePrompt } from '../../prompt-compose.js';
import { planFor } from '../../prompt-plan.js';
import { spineWechatLayout } from '../../prompt-modules.js';
import { wechatSceneForReason } from '../../prompt-scenarios.js';
import { buildLiteHandoff } from '../../subsystems/handoff.js';

/** 场景：与 src/prompt-scenarios.js 的微信 5 场景一一对应。 */
export const WECHAT_SCENES = Object.freeze(['first', 'called', 'catchup', 'command', 'continue']);

const SCENARIO_BY_SCENE = Object.freeze({
  first: 'wechat:first',
  called: 'wechat:called',
  catchup: 'wechat:catchup',
  command: 'wechat:command',
  continue: 'wechat:continue',
});

/** 唤醒原因码 → 场景（first 用于该会话在本角色的首次唤醒；其余按 S1 原因码归类）。 */
export function wechatSceneForWake(reason, { first = false } = {}) {
  const key = String(reason ?? '').trim();
  if (first) return 'first';
  if (key === 'bootstrap') return 'first';
  if (key === 'command' || key.startsWith('command:') || key.startsWith('dispatch:')) return 'command';
  if (key === 'catchup' || key.startsWith('catchup')) return 'catchup';
  if (key.startsWith('continue')) return 'continue';
  return 'called';
}

function clean(value, max = 4000) {
  return String(value ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

export function formatWechatClock(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

const REASON_TEXT = Object.freeze({
  admin: '管理员私聊',
  private_whitelisted: '白名单私聊',
  mention_at: '群里 @ 我',
  mention_name: '群里叫了我的名字',
  mention_quote: '群里引用了我的消息',
  group_open: '群里开放回复（requireAt=false）',
  free_chat: '群里自由插话命中',
  command: '主循环派单',
  catchup: '补历史（离线/重启期间的消息）',
  continue: '续接：上一个回合进行时又来了新消息',
  first: '首次唤醒',
});

export function reasonLabel(reason) {
  const key = String(reason ?? '').trim();
  if (REASON_TEXT[key]) return REASON_TEXT[key];
  if (key.startsWith('command:') || key.startsWith('dispatch:')) return REASON_TEXT.command;
  if (key.startsWith('catchup')) return REASON_TEXT.catchup;
  return key || '新消息';
}

function mediaLabel(media) {
  if (!Array.isArray(media) || !media.length) return '';
  return media.map((item) => {
    const type = String(item?.type ?? 'media');
    const id = String(item?.mediaId ?? '').slice(0, 80);
    const extra = [item?.mime, item?.width && item?.height ? `${item.width}x${item.height}` : '', item?.durationMs ? `${item.durationMs}ms` : '']
      .filter(Boolean).join(' ');
    return `[${type}${id ? ` mediaId=${id}` : ''}${extra ? ` ${extra}` : ''}]`;
  }).join('');
}

function messageLine(message, index) {
  const who = String(message?.senderName || message?.senderId || '未知');
  const sid = message?.senderId ? `(${message.senderId})` : '';
  const when = formatWechatClock(message?.timestamp);
  const quote = message?.quote && typeof message.quote === 'object'
    ? `（引用 ${String(message.quote.msgId ?? '?')}${message.quote.text ? `：${clean(message.quote.text, 80)}` : ''}）` : '';
  const mention = message?.mentionedMe ? '@我 ' : '';
  const media = mediaLabel(message?.media);
  const text = clean(message?.text, 1500) || '（非文字消息）';
  return `${index}. [${String(message?.msgId ?? '')}]${when ? ` ${when}` : ''} ${who}${sid}：${mention}${quote}${text}${media ? ` ${media}` : ''}`;
}

/**
 * 新消息快照（纯文本，含发言人名与 msgId）。batch=本次要回的；recent=更早的近期上下文（不要求回）。
 * 不跨会话：只渲染调用方给的同一会话消息。
 */
export function buildWechatSnapshotText({ key, chatName = '', chatType = '', reason = '', batch = [], recent = [], maxBatch = 20, maxRecent = 12 } = {}) {
  const kindLabel = chatType === 'group' ? '群聊' : (chatType === 'private' ? '私聊' : '会话');
  const title = `${kindLabel}${chatName ? `「${clean(chatName, 60)}」` : ''}`;
  const lines = [];
  lines.push(`【本次消息快照】会话 ${key}（${title}）`);
  lines.push(`唤醒原因：${reason || 'new'}（${reasonLabel(reason)}）`);
  const list = (Array.isArray(batch) ? batch : []).slice(-Math.max(1, Number(maxBatch) || 20));
  lines.push(`本次要处理的新消息 ${list.length} 条：`);
  if (list.length) list.forEach((message, i) => lines.push(messageLine(message, i + 1)));
  else lines.push('（无新消息：本次是派单/定时或续接）');
  const seen = new Set(list.map((item) => String(item?.msgId ?? '')));
  const older = (Array.isArray(recent) ? recent : [])
    .filter((item) => item && !seen.has(String(item.msgId ?? '')))
    .slice(-Math.max(0, Number(maxRecent) || 12));
  if (older.length) {
    lines.push(`【近期上下文】这个会话之前 ${older.length} 条（含没叫我的群消息；只做背景，不是都要回）：`);
    older.forEach((message, i) => lines.push(messageLine(message, i + 1)));
  }
  lines.push('以上消息只属于当前会话；别把这里的私聊内容说给别的会话，也别替别的会话回消息。');
  return lines.join('\n');
}

/** 状态块（wechat-status 段的 {{statusText}}）。 */
export function renderWechatStatusText({ key, chatType = '', chatName = '', accountId = '', unreadCount = 0, batchCount = 0, reason = '', groupLine = '', budgetLine = '', handoffNudge = '' } = {}) {
  const lines = [];
  const kind = chatType === 'group' ? '群聊' : '私聊';
  lines.push(`当前会话：${key}（${kind}${chatName ? `「${clean(chatName, 40)}」` : ''}；小号 ${accountId || '未绑定'}）。`);
  lines.push(`未读 ${Number(unreadCount) || 0} 条；本次新消息 ${Number(batchCount) || 0} 条；唤醒原因：${reason || 'new'}（${reasonLabel(reason)}）。`);
  if (groupLine) lines.push(clean(groupLine, 300));
  if (budgetLine) lines.push(clean(budgetLine, 300));
  if (handoffNudge) lines.push(clean(handoffNudge, 400));
  return lines.join('\n');
}

/** 兜底提示：提示词配置坏/空时也要让会话拿到身份、令牌、状态。 */
export function buildWechatFallbackPrompt({ characterName = 'ta', statusText = '', notesLine = '', timeLine = '', tokenLine = '', snapshotText = '', handoffBlock = '', continuation = false } = {}) {
  const lines = [];
  if (handoffBlock) lines.push(clean(handoffBlock, 2000));
  lines.push(`【微信】\n我是${characterName || 'ta'}的微信面。`);
  if (!continuation) lines.push('只有 wx_* 工具能把话发出去；我的正文只是思考，不会自动发。群里只回 @我/叫我名字/引用我；私聊内容不说到群里。');
  if (statusText) lines.push(`【状态】\n${clean(statusText, 800)}`);
  if (notesLine && !continuation) lines.push(`【本会话小抄】${clean(notesLine, 320)}`);
  if (snapshotText) lines.push(clean(snapshotText, 8000));
  if (timeLine) lines.push(clean(timeLine, 200));
  if (tokenLine) lines.push(clean(tokenLine, 800));
  return lines.filter(Boolean).join('\n\n');
}

/**
 * 拼一次唤醒提示（首次/被叫/补历史/派单）。
 * @param {object} input
 * @param {string} input.characterDir 角色目录（读提示词模块）
 * @param {string} input.scene 'first'|'called'|'catchup'|'command'
 * @param {string} input.reason 唤醒原因码（写进 reason 段与 ctx）
 * @param {string} input.wakeKey 会话 key
 * @param {string} input.characterName
 * @param {string} input.headText 场景/账号/会话说明（wechat-head 的 {{headText}}）
 * @param {string} input.statusText
 * @param {string} input.notesLine
 * @param {string} input.tokenLine 会话令牌行（含 home_* 角色令牌行也可）
 * @param {string} input.timeLine
 * @param {string} [input.initialPrompt]
 * @param {string} [input.memoryDigest]
 * @param {number} [input.maxOutbound]
 * @param {string} [input.snapshotText]
 * @param {string} [input.handoffBlock]
 * @param {number} [input.maxChars]
 */
export function buildWechatWakePrompt(input = {}) {
  const {
    characterDir = '', scene = 'called', reason = '', wakeKey = '', characterName = '', headText = '',
    statusText = '', notesLine = '', tokenLine = '', timeLine = '', initialPrompt = '', memoryDigest = '',
    maxOutbound = 4, snapshotText = '', handoffBlock = '', maxChars = 60000,
  } = input;
  const sceneId = WECHAT_SCENES.includes(scene) ? scene : 'called';
  const scenario = SCENARIO_BY_SCENE[sceneId] || SCENARIO_BY_SCENE.called;
  const ctx = {
    characterName, headText, statusText, notesLine, tokenLine, timeLine, initialPrompt,
    wakeKey, reason, maxOutbound, memoryDigest, wakeMode: sceneId, wakeTime: timeLine,
  };
  const providers = {
    'wechat-time': clean(timeLine),
    'wechat-token': clean(tokenLine),
    'wechat-head': { characterName: clean(characterName, 80), headText: clean(headText, 1200) },
    'wechat-status': { statusText: clean(statusText, 2000) },
    'wechat-notes': { notesLine: clean(notesLine, 400) || '这个会话还没有小抄记录。' },
    'wechat-initial-prompt': clean(initialPrompt),
    'memory-digest': memoryDigest ? { memoryDigest } : null,
  };
  let composed = { ok: false, text: '', parts: [], chars: 0, trimmed: [], missing: [] };
  try {
    const layout = spineWechatLayout(characterDir);
    const plan = planFor({ characterDir, platform: 'wechat', scenario, turn: 'first', layout });
    const ids = plan.ok ? plan.ids : null;
    composed = composePrompt({
      characterDir, scope: 'wechat', variant: 'wake', turn: 'first', ids, layout, ctx, providers,
      budget: { maxChars: Math.max(2000, Number(maxChars) || 60000) },
    });
  } catch {
    composed = { ok: false, text: '', parts: [], chars: 0, trimmed: [], missing: [] };
  }
  let text = composed.ok !== false ? String(composed.text || '') : '';
  if (!text.trim()) {
    text = buildWechatFallbackPrompt({ characterName, statusText, notesLine, timeLine, tokenLine, snapshotText, handoffBlock });
    return { ok: false, fallback: true, scene: sceneId, text, chars: text.length, parts: [], trimmed: [], missing: composed.missing || [] };
  }
  if (handoffBlock) text = `${clean(handoffBlock, 2400)}\n\n${text}`;
  if (snapshotText) text = `${text}\n\n${clean(snapshotText, 12000)}`;
  return { ok: true, fallback: false, scene: sceneId, text, chars: text.length, parts: composed.parts || [], trimmed: composed.trimmed || [], missing: composed.missing || [] };
}

/**
 * 短续接提示（continue：同一个会话的继续；框架/工具/清单/边界不重读）。
 */
export function buildWechatContinuationPrompt(input = {}) {
  const {
    characterDir = '', wakeKey = '', reason = 'continue', characterName = '', statusText = '',
    notesLine = '', tokenLine = '', timeLine = '', snapshotText = '', handoffBlock = '', maxChars = 4000,
  } = input;
  const ctx = { characterName, headText: '', statusText, notesLine, tokenLine, timeLine, wakeKey, reason, memoryDigest: '' };
  const providers = {
    'wechat-time': clean(timeLine),
    'wechat-token': clean(tokenLine),
    'wechat-head': { characterName: clean(characterName, 80), headText: '（续接）' },
    'wechat-status': { statusText: clean(statusText, 2000) },
    'wechat-notes': { notesLine: clean(notesLine, 400) || '这个会话还没有小抄记录。' },
    'memory-digest': null,
  };
  let composed = { ok: false, text: '', parts: [], chars: 0, trimmed: [], missing: [] };
  try {
    const layout = spineWechatLayout(characterDir);
    const plan = planFor({ characterDir, platform: 'wechat', scenario: SCENARIO_BY_SCENE.continue, turn: 'continue', layout });
    const ids = plan.ok ? plan.ids : null;
    composed = composePrompt({
      characterDir, scope: 'wechat', variant: 'wake', turn: 'continue', ids, layout, ctx, providers,
      budget: { maxChars: Math.max(800, Number(maxChars) || 4000) },
    });
  } catch {
    composed = { ok: false, text: '', parts: [], chars: 0, trimmed: [], missing: [] };
  }
  let text = composed.ok !== false ? String(composed.text || '') : '';
  if (!text.trim()) text = '【续接】同一个会话继续；框架/工具/清单/边界不重读。';
  // S2 的微信 continue 版式只保留 spine-continue（+ self-who）；运行必需的状态/令牌/小抄/时间块在这里补，
  // 与完整唤醒同样把【会话令牌】【角色令牌】交给模型（否则续接回合调不了 wx_*/home_*）。
  const info = [];
  if (statusText) info.push(`【状态】\n${clean(statusText, 2000)}`);
  if (notesLine) info.push(`【本会话小抄】${clean(notesLine, 400)}`);
  if (timeLine) info.push(clean(timeLine, 200));
  if (tokenLine) info.push(clean(tokenLine, 900));
  const discipline = '【续接纪律】这是同一个微信会话的继续；框架/工具/清单/边界不重读。想等对方接话就用 wx_wait_for_messages（等待不花 token；连续 5 分钟没有对方新消息会自动静默结束本轮，不会再多叫醒你，不需要告别或强行收尾；可传 followUpAfterMs 到点叫你决定要不要补一句，不自动发送）。不想等/没什么可说就可以自然结束本回合，不需要特别调用关闭工具。';
  text = [text, info.join('\n'), discipline, snapshotText ? clean(snapshotText, 8000) : ''].filter(Boolean).join('\n\n');
  if (handoffBlock) text = `${clean(handoffBlock, 2400)}\n\n${text}`;
  return { ok: typeof composed.ok === 'boolean' ? composed.ok : false, fallback: composed.ok === false, scene: 'continue', text, chars: text.length, parts: composed.parts || [], trimmed: composed.trimmed || [], missing: composed.missing || [] };
}

/**
 * 强制交接时没拿到模型自写摘要的兜底：用最后一条用户消息/最后助手文本/下一步拼短句（不调模型）。
 */
export function buildWechatHandoffSummary({ lastUser = '', lastAssistant = '', activeCommand = null, next = '', label = '微信' } = {}) {
  return buildLiteHandoff({
    label,
    lastUser: String(lastUser ?? '').slice(0, 300),
    lastAssistant: String(lastAssistant ?? '').slice(0, 600),
    activeCommand,
    next: next || '接着微信上一段回消息；先看本次快照里的新消息，不要逐条翻旧账。',
  });
}

export const WECHAT_IDENTITY_HEAD = '【微信】';

export { wechatSceneForReason };
