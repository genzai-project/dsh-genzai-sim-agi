/**
 * @file src/bridge/tool-channel.js
 * @role P59-R11：`qq_*` 工具面的「会话 key → 通道 → 角色 → 在线」判定（纯逻辑，不读盘/不发网络）
 * @exports TOOL_CHANNEL_CODES, channelForToolKey, qqToolChannelGate, characterForToolKey,
 *          qqChannelBadge, isOutboundToolPath
 * @note 为什么单独一层：
 *        · 阶段四把桥接改成了每号一条 WS，但 `qq_*` 工具仍可能「key 的号没通道」而悄悄落到主通道，
 *          多号下等于把 A 的消息发到 B 的号上；
 *        · 这里只做判定，错误码/文案固定，桥接与测试共用同一口径。
 * @ai 改这里前：① 多通道下**绝不**回落到主通道（找不到就是 QQ_CHANNEL_NOT_SET）；
 *     ② 单通道/无通道时保持旧行为（返回 ok，交给老的 cfg.snowluma 路径）；
 *     ③ 任何对外文字只用 uinMasked，不带 token / 明文 uin。
 */
import { parseSessionKey } from '../qq-key.js';
import { maskUin } from '../qq-channels.js';

export const TOOL_CHANNEL_CODES = Object.freeze({
  NOT_SET: 'QQ_CHANNEL_NOT_SET',
  OFFLINE: 'QQ_CHANNEL_OFFLINE',
  NOT_FOUND: 'QQ_CHANNEL_NOT_FOUND',
});

/** 只接受 `Map<uin, channel>`（桥接里就是它）；数组/对象一律当「没有通道」处理。 */
function channelMap(channels) {
  return channels && typeof channels.get === 'function' && typeof channels.values === 'function' ? channels : null;
}

/**
 * 会话 key → 通道（严格版：多通道时不猜）。
 *
 * @returns {{ ok:boolean, code:string, reason:string, channel:object|null, parsed:object|null, multi:boolean }}
 *   reason：''（OK）| 'not-qq-key' | 'no-channels'（旧单号/无通道环境）| 'not-set'（多通道但 key 没号）
 *           | 'unknown-uin'（多通道且这个号没有通道）| 'legacy-multi'（旧键 + 多通道，无法判断属于谁）
 */
export function channelForToolKey(channels, key, primaryUin = '') {
  const map = channelMap(channels);
  const parsed = parseSessionKey(key);
  if (!parsed) {
    return { ok: true, code: '', reason: 'not-qq-key', channel: null, parsed: null, multi: false };
  }
  if (!map || map.size === 0) {
    return { ok: true, code: '', reason: 'no-channels', channel: null, parsed, multi: false };
  }
  const multi = map.size > 1;
  if (!multi) {
    // 单通道：不论 key 里有没有 uin，都只有这一条通道，行为与 1.17.0 一致。
    return { ok: true, code: '', reason: '', channel: [...map.values()][0], parsed, multi: false };
  }
  if (!parsed.uin) {
    return {
      ok: false,
      code: TOOL_CHANNEL_CODES.NOT_SET,
      reason: 'legacy-multi',
      channel: null,
      parsed,
      multi: true,
    };
  }
  const channel = map.get(parsed.uin) || null;
  if (!channel) {
    const wanted = String(primaryUin ?? '').trim();
    // 显式主通道也不兜底：多通道下 key 带着别的号，就是「这个号没有通道」。
    return {
      ok: false,
      code: TOOL_CHANNEL_CODES.NOT_SET,
      reason: wanted && wanted === parsed.uin ? 'unknown-uin' : 'unknown-uin',
      channel: null,
      parsed,
      multi: true,
    };
  }
  return { ok: true, code: '', reason: '', channel, parsed, multi: true };
}

/**
 * `qq_*` 工具调用前的通道闸门。
 *
 * @param {Map} channels 桥接的通道表
 * @param {string} key 请求里的会话 key（可能已规范化成 qq:<uin>:...）
 * @param {object} [options]
 * @param {string} [options.primaryUin] 主通道 uin（仅用于旧键单通道回退）
 * @param {boolean} [options.requireOnline] 发送类工具要求通道 WS 已连接
 * @param {string} [options.channelBlockedCode] 通道装配失败时的原始错误码（端口冲突等）
 * @returns {{ok:true, channel:object|null, code:'', error:'', hint:''} |
 *           {ok:false, code:string, error:string, hint:string, status:number, channel:null}}
 */
export function qqToolChannelGate(channels, key, {
  primaryUin = '',
  requireOnline = false,
  channelBlockedCode = '',
} = {}) {
  const resolved = channelForToolKey(channels, key, primaryUin);
  if (resolved.ok !== true) {
    const label = resolved.parsed?.kind === 'group' ? '群' : '私聊';
    const suffix = resolved.reason === 'legacy-multi'
      ? '这个会话还是旧格式 key，多号下无法判断该用哪个 QQ 号'
      : `会话 ${String(key).slice(0, 80)}（${label}）没有对应的 QQ 通道`;
    return {
      ok: false,
      code: resolved.code,
      error: `${resolved.code}：${suffix}`,
      hint: '到「角色卡 → 对外资料」给这个角色填上它自己的 QQ 号，并在 SnowLuma 里登录同一个号；不会自动改用别的号发送。',
      status: 409,
      channel: null,
    };
  }
  const channel = resolved.channel;
  if (resolved.reason === 'no-channels' && channelBlockedCode) {
    return {
      ok: false,
      code: channelBlockedCode,
      error: `${channelBlockedCode}：QQ 通道配置未通过校验（端口冲突/缺 token/缺号），已阻止本会话的 QQ 工具调用`,
      hint: '看 QQ 页「通道」卡的最近错误，修好 SnowLuma 端口/账号后重启桥接。',
      status: 409,
      channel: null,
    };
  }
  if (!channel) return { ok: true, channel: null, code: '', error: '', hint: '' };
  if (requireOnline && channel.health?.connected !== true) {
    const masked = channel.uin ? maskUin(channel.uin) : '';
    return {
      ok: false,
      code: TOOL_CHANNEL_CODES.OFFLINE,
      error: `${TOOL_CHANNEL_CODES.OFFLINE}：QQ 通道${masked ? `（${masked}）` : ''}当前不在线`,
      hint: '等 SnowLuma 重连（或先启动 SnowLuma/扫码登录）再试；消息不会改从别的号发出去。',
      status: 503,
      channel,
    };
  }
  return { ok: true, channel, code: '', error: '', hint: '' };
}

/** 角色清单 [[{id,name,dir}]] + 通道 → 通道绑定的那个角色（找不到返回 null）。 */
export function characterForToolKey(characters, channels, key, primaryUin = '') {
  const resolved = channelForToolKey(channels, key, primaryUin);
  const channel = resolved.channel;
  if (!channel) return null;
  const id = String(channel.characterId ?? '').trim();
  if (!id) return null;
  const rows = Array.isArray(characters) ? characters : [];
  return rows.find((item) => String(item?.id ?? '').trim() === id) || { id, name: String(channel.characterName ?? ''), dir: '' };
}

/** 手机端角色行的小徽标数据；没有通道返回 null（页面据此不显示徽标）。 */
export function qqChannelBadge(channel) {
  if (!channel) return null;
  return {
    connected: channel.health?.connected === true || channel.online === true,
    uinMasked: channel.uin ? maskUin(channel.uin) : String(channel.uinMasked || ''),
  };
}

/** 发送类工具路径（单通道时也要按在线状态拦，避免「以为发出去了」）。 */
export function isOutboundToolPath(pathname) {
  const path = String(pathname ?? '');
  return path.startsWith('/api/send/')
    || /^\/api\/socialV2\/(?:send-|deliver$|record-sent$|send-voice$|collect-sticker$|sticker-note$|sticker-remark$)/.test(path);
}
