/**
 * @file src/mcp-wechat-tools.js
 * @role P73-S4：微信面 7 个核心 wx_* MCP 工具（仅 wechat scope 注册可见；通过桥接 /api/wechat/tool）
 * @exports registerWechatTools, callWechatGateway, WECHAT_CORE_MCP_TOOL_NAMES, WECHAT_MCP_SEND_TIMEOUT_MS, WECHAT_MCP_MEDIA_TIMEOUT_MS
 * @note MCP 进程**不读取/不持有桥接管理员（控制台）令牌**：调用网关只带微信会话令牌
 *       `x-wechat-session-token`（来自唤醒提示，只属于当前会话）。
 *       工具不自作主张发送自由文本：只有 wx_reply / wx_send_message 会触发发送，且由桥接硬闸再校验。
 */
import { z } from 'zod';
import { WECHAT_CORE_TOOL_NAMES, WECHAT_RICH_TOOL_NAMES } from './bridge/wechat/tool-service.js';
import { capabilityAllows } from './role-runtime/tool-visibility.js';

export const WECHAT_CORE_MCP_TOOL_NAMES = WECHAT_CORE_TOOL_NAMES;
export const WECHAT_RICH_MCP_TOOL_NAMES = WECHAT_RICH_TOOL_NAMES;
/**
 * MCP→桥接「/api/wechat/tool」发送类工具的总超时（S8 阶段2C 对齐）。
 * 它覆盖整批气泡：默认 send.maxBubbles=4，每个气泡桥接→helper 的上限是 WECHAT_HELPER_SEND_TIMEOUT_MS(240s)，
 * helper 侧单次 HTTP 最坏 ≈ 166–186s（2 次尝试 × (vendor UIA ~75s + 8s 回读)），4 气泡最坏约 680s；
 * 这里取 725s 与 DSH 宿主工具总超时上限一致。旧默认 90000ms 会在桥接/helper 仍正常发送时提前 Abort，
 * 把工具结果误报成 WECHAT_SEND_UNKNOWN（真机 41.3s 那次已接近旧值，长批次或慢 UIA 会撞上）。
 * 单次 helper 请求的时限仍由 bridge→helper 的 240s 控制；这里只是让 MCP 端等得足够久。
 */
export const WECHAT_MCP_SEND_TIMEOUT_MS = 725000;
/**
 * MCP→桥接「/api/wechat/tool」里会取回入站媒体文件（helper GET /v1/messages/:msgId/media/:mediaId）的只读工具总超时。
 * S8 阶段2D：helper 侧图片本机没有缓存时会调 vendor download_image_original 驱动界面点击下载原件（vendor 等待上限 60s
 * + 打开会话/滚动/解密开销），桥接→helper 的媒体读取超时是 WECHAT_HELPER_MEDIA_TIMEOUT_MS(120s)；
 * 这里取 150s（120s + 余量）。不取媒体的只读工具仍 30s；发送类工具仍用 WECHAT_MCP_SEND_TIMEOUT_MS(725s)。
 */
export const WECHAT_MCP_MEDIA_TIMEOUT_MS = 150000;
// 会对外产生动作/状态变化的工具：超时/断连时按「结果未知」处理，不谎报失败也不自动重试。
const SEND_TOOLS = new Set(['wx_reply', 'wx_send_message', 'wx_send_sticker', 'wx_send_image', 'wx_send_voice', 'wx_like_moment', 'wx_comment_moment', 'wx_publish_moment']);
// 会向 helper 取回入站媒体文件的工具（可能需要驱动界面下载）。wx_send_image/wx_send_sticker/wx_send_voice 已属 SEND_TOOLS。
const MEDIA_TOOLS = new Set(['wx_get_message_images', 'wx_collect_sticker', 'wx_transcribe_voice']);
const TOKEN_DESCRIPTION = '会话令牌：把唤醒提示里的【会话令牌】原样传入；只属于当前会话，不要跨会话用';
const TOKEN_SCHEMA = z.string().describe(TOKEN_DESCRIPTION);
const TOKEN_MISSING_TEXT = '缺少【会话令牌】：把唤醒提示里的【会话令牌】原样传给 token；令牌只属于当前会话，不要跨会话用。';

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

function resolveBaseUrl(options = {}) {
  let raw = '';
  try {
    raw = typeof options.getBridgeBaseUrl === 'function'
      ? options.getBridgeBaseUrl()
      : (typeof options.bridgeBaseUrl === 'string' ? options.bridgeBaseUrl : '');
  } catch {
    raw = '';
  }
  if (!raw && typeof options.getConfig === 'function') {
    try {
      const cfg = options.getConfig() || {};
      raw = `http://127.0.0.1:${Number(cfg.consolePort) || 3100}`;
    } catch { raw = ''; }
  }
  const base = String(raw || 'http://127.0.0.1:3100').trim().replace(/\/+$/, '');
  return base || 'http://127.0.0.1:3100';
}

function readableFailure(body, status) {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const code = typeof body.code === 'string' && body.code ? body.code : `WECHAT_BRIDGE_HTTP_${status}`;
    const error = typeof body.error === 'string' && body.error ? body.error : (typeof body.message === 'string' && body.message ? body.message : `微信工具网关返回 HTTP ${status}`);
    const hint = typeof body.hint === 'string' ? body.hint : (status === 401 || status === 403 ? '确认用的是唤醒提示里的当前会话令牌；不要跨会话/跨账号复用' : '查看桥接日志后重试；发送未确认时不要重复发送');
    return { ...body, ok: false, code, error, hint };
  }
  return fail('WECHAT_BRIDGE_UNAVAILABLE', `微信工具网关返回 HTTP ${status}（不是 JSON 对象）`, '确认桥接已启动并加载了 P73-S4 路由；发送未确认时不要重复发送');
}

/**
 * 调桥接 `/api/wechat/tool`。永不 throw（可读失败对象）。
 * @param {string} tool 7 个核心工具之一
 * @param {object} args 不含 token 的工具参数
 * @param {{token:string, getBridgeBaseUrl?:Function, bridgeBaseUrl?:string, getConfig?:Function, timeoutMs?:number, sendTimeoutMs?:number, mediaTimeoutMs?:number, fetchImpl?:Function}} options
 */
export async function callWechatGateway(tool, args, options = {}) {
  const name = String(tool ?? '').trim();
  const token = typeof options.token === 'string' ? options.token.trim() : '';
  if (!token) {
    return fail('WECHAT_TOKEN_INVALID', '缺少【会话令牌】：把唤醒提示里的【会话令牌】原样传给 token；令牌只属于当前会话，不要跨会话用。', '重新唤醒获取当前会话令牌；wx_reply 只能回复令牌绑定的会话');
  }
  let cleanArgs = {};
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    cleanArgs = {};
    for (const [key, value] of Object.entries(args)) {
      if (key === 'token' || value === undefined) continue;
      cleanArgs[key] = value;
    }
  }
  const isSend = SEND_TOOLS.has(name);
  const isMedia = MEDIA_TOOLS.has(name);
  // P74-S5 R14：等待工具走桥接长轮询。单次等待不超过 5 分钟（300000ms）；MCP 端总超时 = 等待上限 + 25s 余量 = 325s，
  // 远小于 DSH 预设 toolCallTimeoutMs 725s；桥接内部按剩余静默预算夹紧，不会超过 5 分钟。
  const isWait = name === 'wx_wait_for_messages';
  const waitBudgetMs = Math.min(300000, Math.max(0, Number(cleanArgs.timeoutMs) || 300000));
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.floor(Number(options.timeoutMs))
    : (isSend ? (Number(options.sendTimeoutMs) > 0 ? Math.floor(Number(options.sendTimeoutMs)) : WECHAT_MCP_SEND_TIMEOUT_MS)
      : (isMedia ? (Number(options.mediaTimeoutMs) > 0 ? Math.floor(Number(options.mediaTimeoutMs)) : WECHAT_MCP_MEDIA_TIMEOUT_MS)
        : (isWait ? Math.min(725000, waitBudgetMs + 25000) : 30000)));
  const base = resolveBaseUrl(options);
  const url = `${base}/api/wechat/tool`;
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        // 仅微信会话令牌：不携带 x-console-token / x-agent-token（不把桥接管理员令牌放进 MCP 工具）。
        'x-wechat-session-token': token,
      },
      body: JSON.stringify({ tool: name, args: cleanArgs }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const text = String(error?.message || '');
    const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timeout|timed out/i.test(text);
    if (isSend) {
      if (isTimeout) {
        return fail('WECHAT_SEND_UNKNOWN', '桥接网关响应超时，发送结果未知', '不要重复发送；先 wx_get_history 只读查询确认是否已发出');
      }
      return fail('WECHAT_BRIDGE_UNAVAILABLE', '微信工具网关不可达（桥接进程可能未运行）', '启动/重启桥接后再试；发送未确认时不要重复发送，先用 wx_get_history 对账');
    }
    if (isTimeout) return fail('WECHAT_TIMEOUT', '查询微信工具网关超时', '稍后重试；若桥接未运行请先启动桥接');
    return fail('WECHAT_BRIDGE_UNAVAILABLE', '微信工具网关不可达（桥接进程可能未运行）', '启动/重启桥接后再试；不会自动改用其它通道');
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('WECHAT_BRIDGE_UNAVAILABLE', `微信工具网关返回 HTTP ${res.status}（非 JSON 对象）`, '确认桥接已启动并加载了 P73-S4 路由');
  }
  if (!res.ok || body.ok === false) return readableFailure(body, res.status);
  return body;
}

function resultEnvelope(data, tool = '') {
  if (data && typeof data === 'object' && data.ok === false) {
    return { content: [{ type: 'text', text: JSON.stringify(data) }], isError: true };
  }
  // P73-S6：看图工具把 helper 取回的受控图片以 MCP image 块交给模型（与 qq_get_message_images 同一通道形态）。
  if (tool === 'wx_get_message_images' && data && data.ok === true && Array.isArray(data.images) && data.images.length) {
    const images = data.images.filter((img) => img && typeof img.data === 'string' && img.data && typeof img.mimeType === 'string' && /^image\//.test(img.mimeType));
    const summary = { ...data, images: (data.images || []).map((img) => ({ index: img.index, kind: img.kind, msgId: img.msgId, mediaId: img.mediaId, mimeType: img.mimeType, bytes: img.bytes, shrunk: img.shrunk === true })) };
    const content = [{ type: 'text', text: JSON.stringify(summary) }];
    for (const img of images.slice(0, 4)) content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
    return { content };
  }
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function toolFailure(code, error, hint) {
  return { content: [{ type: 'text', text: JSON.stringify(fail(code, error, hint)) }], isError: true };
}

/**
 * 在已创建的 MCP server 上注册 7 个核心 wx_* 工具。
 * `mcp-snowluma-safe.js` 已把 server.tool 包了一层 scope/TOKEN_FLAGS/token-missing 友好提示；
 * 这里再做一层 scope 守卫（非 wechat scope 直接不注册）并保留 token-missing 兜底。
 * @param {{tool:Function}} server
 * @param {{toolScope?:string, inScope?:(name:string)=>boolean, getBridgeBaseUrl?:Function, bridgeBaseUrl?:string, getConfig?:Function, fetchImpl?:Function, timeoutMs?:number, sendTimeoutMs?:number, mediaTimeoutMs?:number}} [options]
 */
export function registerWechatTools(server, options = {}) {
  if (!server || typeof server.tool !== 'function') throw new Error('registerWechatTools: 缺少 MCP server.tool');
  const scopeRaw = options.toolScope !== undefined ? options.toolScope : process.env.GENZAI_TOOL_SCOPE;
  const scope = String(scopeRaw ?? '').trim().toLowerCase();
  // 严格只在 wechat profile 注册；其它/空 scope 一律不注册（主循环、QQ、B站、工作等看不到也调不到 wx_*）。
  if (scope !== 'wechat') return { registered: [] };
  const registered = [];
  const invoke = async (tool, args) => {
    const a = args && typeof args === 'object' ? args : {};
    const token = typeof a.token === 'string' ? a.token.trim() : '';
    if (!token) return toolFailure('WECHAT_TOKEN_INVALID', TOKEN_MISSING_TEXT, '重新唤醒获取当前会话令牌；不要跨会话复用');
    const { token: _omit, ...rest } = a;
    try {
      const data = await callWechatGateway(tool, rest, { ...options, token });
      return resultEnvelope(data, tool);
    } catch {
      return toolFailure('WECHAT_HELPER_ERROR', '微信工具调用异常', '查看桥接/小助手日志；不要重复发送未确认消息');
    }
  };
  const canRegister = (name) => {
    try {
      if (typeof options.inScope === 'function' && options.inScope(name) !== true) return false;
    } catch { return false; }
    // P74-S7 R22：能力开关（语音/朋友圈默认关）在注册期就不下发 schema；没传 getConfig 的旧测试按默认（关）。
    try {
      if (typeof options.getConfig !== 'function') return true;
      const cfgNow = options.getConfig() || {};
      return capabilityAllows('wechat', `mcp__genzai__${name}`, cfgNow || {}) === true;
    } catch { return false; }
  };
  // 每个 wx_* 用字面量 server.tool(...) 注册：静态门禁（test-mcp-tool-naming）按字面量对账名单。
  if (canRegister('wx_status')) {
    server.tool('wx_status', '查询微信小助手/账号/登录就绪状态（只读；不返回令牌）。', { token: TOKEN_SCHEMA }, (args) => invoke('wx_status', args));
    registered.push('wx_status');
  }

  if (canRegister('wx_list_chats')) {
    server.tool('wx_list_chats', '列出管理员/白名单允许的微信会话（chatKey、名称、未读数、最近动态）。', { token: TOKEN_SCHEMA }, (args) => invoke('wx_list_chats', args));
    registered.push('wx_list_chats');
  }

  if (canRegister('wx_get_history')) {
    server.tool('wx_get_history',
      '读取允许会话的历史消息（默认当前会话；可按 before 翻页，每页最多 100 条）。',
      {
        token: TOKEN_SCHEMA,
        chatKey: z.string().optional().describe('会话 key；省略=当前令牌绑定会话'),
        limit: z.number().int().min(1).max(100).optional().describe('每页条数 1–100，默认 50'),
        before: z.string().optional().describe('翻页游标：上一页最早一条消息的 msgId'),
      },
      (args) => invoke('wx_get_history', args));
    registered.push('wx_get_history');
  }

  if (canRegister('wx_get_chat_members')) {
    server.tool('wx_get_chat_members',
      '查询允许的白名单群成员与备注名；私聊会话没有成员列表，会明确报错。',
      {
        token: TOKEN_SCHEMA,
        chatKey: z.string().optional().describe('群会话 key；省略=当前令牌绑定会话'),
      },
      (args) => invoke('wx_get_chat_members', args));
    registered.push('wx_get_chat_members');
  }

  if (canRegister('wx_reply')) {
    server.tool('wx_reply',
      '回复当前令牌绑定的微信会话；text 或 bubbles（显式分条优先）。当前真实微信暂不支持引用发送：不要传 quoteMessageId（仅协议预留，传了会返回 WECHAT_FEATURE_DISABLED 并中止整批气泡）。',
      {
        token: TOKEN_SCHEMA,
        text: z.string().optional().describe('回复正文（与 bubbles 二选一；bubbles 优先）'),
        bubbles: z.array(z.string()).optional().describe('显式分条字符串数组；优先于 text；超过服务端上限会报错不截断'),
        quoteMessageId: z.string().optional().describe('仅协议预留：当前真实微信暂不支持引用发送，不要传；传了会返回 WECHAT_FEATURE_DISABLED 并中止整批气泡（不传即可正常发纯文字）'),
      },
      (args) => invoke('wx_reply', args));
    registered.push('wx_reply');
  }

  if (canRegister('wx_send_message')) {
    server.tool('wx_send_message',
      '给指定白名单会话发微信消息（chatKey 必填；仍受令牌账号/三名单/限频/敏感硬闸约束）。当前真实微信暂不支持引用发送：不要传 quoteMessageId（仅协议预留，传了会返回 WECHAT_FEATURE_DISABLED 并中止整批气泡）。',
      {
        token: TOKEN_SCHEMA,
        chatKey: z.string().describe('目标会话 key（用 wx_list_chats 返回的 chatKey；只能是管理员/白名单允许的会话）'),
        text: z.string().optional().describe('消息正文（与 bubbles 二选一；bubbles 优先）'),
        bubbles: z.array(z.string()).optional().describe('显式分条字符串数组；优先于 text；超过服务端上限会报错不截断'),
        quoteMessageId: z.string().optional().describe('仅协议预留：当前真实微信暂不支持引用发送，不要传；传了会返回 WECHAT_FEATURE_DISABLED 并中止整批气泡（不传即可正常发纯文字）'),
      },
      (args) => invoke('wx_send_message', args));
    registered.push('wx_send_message');
  }

  if (canRegister('wx_mark_read')) {
    server.tool('wx_mark_read',
      '请求小助手标记会话已读；小助手不开放时会如实返回 WECHAT_FEATURE_DISABLED，不假装已读。',
      {
        token: TOKEN_SCHEMA,
        chatKey: z.string().optional().describe('会话 key；省略=当前令牌绑定会话'),
        upToMessageId: z.string().optional().describe('读到哪条消息为止的 msgId（可选）'),
      },
      (args) => invoke('wx_mark_read', args));
    registered.push('wx_mark_read');
  }

  // ── P74-S5 R14：统一聊天等待工具（桥接长轮询；等消息不花 token；不发送任何内容）──────────────
  if (canRegister('wx_wait_for_messages')) {
    server.tool('wx_wait_for_messages',
      '等消息（等待本身不花 token；只等当前令牌绑定的会话，不收别的会话/全局消息）。连续 5 分钟没有对方新消息会自动静默结束本轮并返回 terminal（不要补告别话，不会再叫醒你）；可传 timeoutMs 只等更短一段。可选 followUpAfterMs：N 毫秒后若仍无新消息，到点叫醒你一次，让你自己决定要不要补一句（内容由你定，代码不会自动生成或发送；对方上次发言后最多 2 次，新消息/关闭/睡眠会撤销）。等待期间新入站消息、主循环/子系统明确发给本会话的事件会随结果返回。',
      {
        token: TOKEN_SCHEMA,
        timeoutMs: z.number().optional().describe('等待毫秒数：省略=等满剩余静默预算（最多 5 分钟）；>=1000，可传更小的值只等一小段（到点返回 timedOut，本轮不结束）'),
        followUpAfterMs: z.number().optional().describe('补发提醒：N 毫秒后若仍无新消息，叫醒你决定要不要补一句（不自动发送）。>=1000 且必须早于本轮 5 分钟静默结束；对方上次发言后最多 2 次'),
      },
      (args) => invoke('wx_wait_for_messages', args));
    registered.push('wx_wait_for_messages');
  }

  // ── P73-S6：富媒体 / 语音 / 朋友圈 11 个工具（仍只在 wechat scope 注册）─────────────────
  if (canRegister('wx_get_message_images')) {
    server.tool('wx_get_message_images',
      '看当前会话某条消息里的图片/表情（图片会作为视觉内容返回给模型）；只限当前令牌绑定会话，不接受路径。',
      {
        token: TOKEN_SCHEMA,
        msgId: z.string().describe('要查看的消息 msgId（用 wx_get_history 返回的；只限当前会话）'),
        mediaId: z.string().optional().describe('只看这条消息里的某一张媒体；省略=看全部图片/表情'),
      },
      (args) => invoke('wx_get_message_images', args));
    registered.push('wx_get_message_images');
  }

  if (canRegister('wx_list_stickers')) {
    server.tool('wx_list_stickers',
      '按意思/关键词从微信表情库找表情候选（编号 + 说明）；只返回受控库内信息。',
      {
        token: TOKEN_SCHEMA,
        query: z.string().optional().describe('想表达的意思/情绪/关键词'),
        meaning: z.string().optional().describe('同 query 的别名'),
        keyword: z.string().optional().describe('同 query 的别名'),
        limit: z.number().int().min(1).max(20).optional().describe('返回条数 1–20，默认 12'),
      },
      (args) => invoke('wx_list_stickers', args));
    registered.push('wx_list_stickers');
  }

  if (canRegister('wx_send_sticker')) {
    server.tool('wx_send_sticker',
      '按微信表情库里的编号（如 "#03" / "3"）或 id 发一张表情到当前/指定允许会话；绝不接受本机路径。',
      {
        token: TOKEN_SCHEMA,
        ref: z.string().describe('表情库编号（#03 或 3）或库内 id；先用 wx_list_stickers 查找'),
        chatKey: z.string().optional().describe('目标会话 key；省略=当前令牌绑定会话'),
      },
      (args) => invoke('wx_send_sticker', args));
    registered.push('wx_send_sticker');
  }

  if (canRegister('wx_collect_sticker')) {
    server.tool('wx_collect_sticker',
      '把当前会话收到的一张表情/图片收藏进微信表情库（可带含义说明/关键词）；按 msgId+mediaId 定位，不接受路径。',
      {
        token: TOKEN_SCHEMA,
        msgId: z.string().describe('当前会话里含表情/图片的消息 msgId'),
        mediaId: z.string().describe('该消息 media[].mediaId'),
        meaning: z.string().optional().describe('这张表情表达的意思（<=120 字）'),
        keywords: z.array(z.string()).optional().describe('触发关键词（最多 8 个）'),
        emotion: z.string().optional().describe('情绪分类 key（可选）'),
        note: z.string().optional().describe('备注（<=200 字）'),
      },
      (args) => invoke('wx_collect_sticker', args));
    registered.push('wx_collect_sticker');
  }

  if (canRegister('wx_send_image')) {
    server.tool('wx_send_image',
      '发图：只按受控来源——受控图片库 imageId，或当前会话收到图片/表情的 msgId+mediaId；绝不接受本机路径。',
      {
        token: TOKEN_SCHEMA,
        imageId: z.string().optional().describe('受控图片库里的 id（wxi_…）'),
        msgId: z.string().optional().describe('当前会话收到图片/表情的 msgId（与 mediaId 同时给）'),
        mediaId: z.string().optional().describe('该消息 media[].mediaId（与 msgId 同时给）'),
        chatKey: z.string().optional().describe('目标会话 key；省略=当前令牌绑定会话'),
      },
      (args) => invoke('wx_send_image', args));
    registered.push('wx_send_image');
  }

  if (canRegister('wx_transcribe_voice')) {
    server.tool('wx_transcribe_voice',
      '转写当前会话里的一条语音消息（默认关闭：没开语音识别时如实拒绝，不猜内容）。',
      {
        token: TOKEN_SCHEMA,
        msgId: z.string().describe('语音消息的 msgId（当前会话）'),
        mediaId: z.string().describe('语音消息 media[].mediaId'),
      },
      (args) => invoke('wx_transcribe_voice', args));
    registered.push('wx_transcribe_voice');
  }

  if (canRegister('wx_send_voice')) {
    server.tool('wx_send_voice',
      '用现有语音合成把 text 合成语音并发送（wechat.voice.tts.enabled 默认关；关时如实拒绝，不会偷偷合成/发送）。',
      {
        token: TOKEN_SCHEMA,
        text: z.string().describe('要说的文字（<=500 字；配置关时会在发送前被拒绝但请不要传敏感内容）'),
        chatKey: z.string().optional().describe('目标会话 key；省略=当前令牌绑定会话'),
      },
      (args) => invoke('wx_send_voice', args));
    registered.push('wx_send_voice');
  }

  if (canRegister('wx_list_moments')) {
    server.tool('wx_list_moments',
      '只读查看最近的朋友圈快照摘要（需要 wechat.moments.read 开启，默认开）；可选 refresh=true 让小助手拉最新一页。',
      {
        token: TOKEN_SCHEMA,
        refresh: z.boolean().optional().describe('true=刷新快照后再返回；默认读最近快照'),
      },
      (args) => invoke('wx_list_moments', args));
    registered.push('wx_list_moments');
  }

  if (canRegister('wx_like_moment')) {
    server.tool('wx_like_moment',
      '给朋友圈快照里存在的一条动态点赞（受 wechat.moments.manualLike 与每日上限约束；失败如实返回）。',
      {
        token: TOKEN_SCHEMA,
        momentId: z.string().describe('wx_list_moments 返回的 momentId'),
      },
      (args) => invoke('wx_like_moment', args));
    registered.push('wx_like_moment');
  }

  if (canRegister('wx_comment_moment')) {
    server.tool('wx_comment_moment',
      '评论朋友圈快照里存在的一条动态（受 wechat.moments.manualComment 与每日上限约束；内容敏感会被拦）。',
      {
        token: TOKEN_SCHEMA,
        momentId: z.string().describe('wx_list_moments 返回的 momentId'),
        text: z.string().describe('评论内容（<=400 字）'),
        replyToCommentId: z.string().optional().describe('回复某条评论时传该评论的 commentId'),
      },
      (args) => invoke('wx_comment_moment', args));
    registered.push('wx_comment_moment');
  }

  if (canRegister('wx_publish_moment')) {
    server.tool('wx_publish_moment',
      '发布朋友圈（默认关闭：需同时开启 wechat.moments.manualPublish 与 wechat.moments.publish.enabled；关时明确拒绝）。',
      {
        token: TOKEN_SCHEMA,
        text: z.string().optional().describe('朋友圈文字（<=1500 字）'),
        imageIds: z.array(z.string()).optional().describe('受控图片库 id 列表（最多 9 张）；不接受路径'),
      },
      (args) => invoke('wx_publish_moment', args));
    registered.push('wx_publish_moment');
  }

  return { registered };
}
