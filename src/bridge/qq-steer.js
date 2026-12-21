/**
 * @file src/bridge/qq-steer.js
 * @role QQ 主人私聊的 steer 短事件块（≤1000 字）：时间 + 新消息快照 + 回/等/收尾 + 三锚点
 * @exports buildQqSteerEvent, buildQqCommandAnchor, compactSteerMessages, QQ_STEER_MAX_CHARS
 * @note 不是完整唤醒：不重发身份/框架/工具全表；群聊不走这里。
 */
const MAX_CHARS = 1000;

function clean(value) {
  return String(value ?? '').trim();
}

/** 快照压缩：只留对方最近几条，去重、截断；模型自己回复的消息不在快照里。 */
export function compactSteerMessages(snapshot, limit = 6) {
  const raw = [...(Array.isArray(snapshot?.messages) ? snapshot.messages : []),
    ...(Array.isArray(snapshot?.recent) ? snapshot.recent : [])];
  const seen = new Set();
  const rows = [];
  for (const item of raw) {
    if (!item || item.isSelf === true) continue;
    const seq = Number.isSafeInteger(item.seq) ? item.seq : null;
    const key = seq != null ? `s${seq}` : `${item.sender ?? ''}|${item.text ?? item.plain ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = clean(item.text ?? item.plain).replace(/\s+/g, ' ').slice(0, 160);
    if (!text) continue;
    rows.push(`[${seq ?? '?'}] ${clean(item.sender || item.name || '对方').slice(0, 24)}：${text}`);
  }
  return rows.slice(-limit);
}

/** 清单前 N 条（兼容 `1) `、`1. `、`1、` 三种编号）；不是编号行就不算。 */
function firstChecklistLines(body, count = 3) {
  return clean(body).split('\n')
    .map((line) => line.trim())
    .filter((line) => /^\d+[.、)）]/.test(line))
    .slice(0, count)
    .join('\n');
}

/** 短事件块；所有字段都由调用方提供，纯函数方便测试。 */
export function buildQqSteerEvent({
  timeLine = '',
  reason = 'new-message',
  snapshot = null,
  checklist = '',
  language = '',
  expression = '',
  recentBlock = '',
} = {}) {
  const messages = compactSteerMessages(snapshot);
  const snapshotText = messages.length
    ? messages.map((line) => `- ${line}`).join('\n')
    : '- （没有新的消息正文；只按当前上下文处理）';
  const checklistText = firstChecklistLines(checklist)
    || '1. 先看语言模式；2. 没读过的先读再回；3. 收尾前确认对方没在等。';
  const buildParts = (recent) => [
    '【新消息 · 插话】',
    clean(timeLine),
    `【唤醒】${clean(reason) || 'new-message'}；这是主人私聊的同一段对话，框架/工具不重读。`,
    '【消息快照】',
    snapshotText,
    recent,
    '【先看快照】回 / 等 / 收尾，三选一；有活继续，没活就 wait。',
    '【必读清单】',
    checklistText,
    `【语言模式】${clean(language) || '按当前语言模式；对主人，不汇报数据。'}`,
    `【表达】${clean(expression).split('\n')[0] || '像聊天，不像汇报；短、自然。'}`,
    '【边界】只用 qq_* 工具发送；角色卡/内心只读；群聊不泄私聊；令牌/路径/验证码不外传。',
  ].filter(Boolean);
  // P52-R4：最近记忆块（≤500）放在快照后；总长仍 ≤1000，超了先截这个块。
  let recentFit = clean(recentBlock);
  if (recentFit) {
    const room = MAX_CHARS - buildParts('').join('\n').length - 1;
    recentFit = room >= 80 ? recentFit.slice(0, room) : '';
  }
  return buildParts(recentFit).join('\n').slice(0, MAX_CHARS);
}

export const QQ_STEER_MAX_CHARS = MAX_CHARS;

/** R4：主循环派给 QQ 的命令 prompt 短锚点；不改命令内容/回写协议。 */
export function buildQqCommandAnchor({ checklist = '', language = '', expression = '' } = {}) {
  const first = firstChecklistLines(checklist)
    || '1. 先看语言模式；2. 没读过的先读再回；3. 收尾前确认对方没在等。';
  return [
    '【先看这些】',
    first,
    `【语言模式】${clean(language) || '按当前语言模式；对主人。'}`,
    '【表达】像聊天，不像汇报；按任务发，不写成汇报。',
    clean(expression) ? `【表达补充】${clean(expression).split('\n')[0].slice(0, 120)}` : '',
  ].filter(Boolean).join('\n').slice(0, 800);
}
