/**
 * @file src/bridge/channels.js
 * @role P59-R10：桥接侧的多通道装配辅助（读角色 profile / SnowLuma onebot_*.json → 通道计划；
 *       按事件/会话 key/角色找通道；给状态快照用的打码列表）
 * @exports readCharacterAccountProfiles, loadChannelPlan, channelForSessionKey,
 *          channelForEvent, channelForCharacter, primaryChannelOf, channelsForStatus
 * @note 纯装配，不建 WS/HTTP 客户端；客户端在 bridge.js 里按这个计划创建。
 * @ai ① 任何对外输出只用 uinMasked（走 qq-channels.js 的 maskUin）；
 *     ② 找不到通道时返回 null，绝不回落到「当前角色」的通道（多号会串）；
 *     ③ 单通道/旧 config 时允许 fallback 到唯一通道，保证单号用户行为不变。
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildChannelPlan, maskUin } from '../qq-channels.js';
import { readOneBotTokens, snowLumaHomeCandidates } from '../snowluma-conn.js';
import { parseSessionKey } from '../qq-key.js';

/** 读每个角色目录下的 profile.json（原始 JSON；坏文件/没有文件 = 没填 QQ 号）。 */
export function readCharacterAccountProfiles({ characters = [], fsImpl = fs, pathImpl = path } = {}) {
  const profiles = {};
  const rows = Array.isArray(characters) ? characters : [];
  for (const row of rows) {
    const id = String(row?.id ?? '').trim();
    if (!id) continue;
    const dir = String(row?.dir ?? '').trim();
    if (!dir) { profiles[id] = { qq: { account: '' } }; continue; }
    try {
      const raw = JSON.parse(fsImpl.readFileSync(pathImpl.join(dir, 'profile.json'), 'utf8'));
      profiles[id] = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { qq: { account: '' } };
    } catch {
      profiles[id] = { qq: { account: '' } };
    }
  }
  return profiles;
}

/**
 * 从 cfg + 角色清单生成通道计划。
 * `readTokens` / `homeDirs` 可注入（测试夹具）；默认走 src/snowluma-conn.js。
 */
export function loadChannelPlan({
  cfg = null,
  characters = [],
  currentCharacterId = '',
  readTokens = null,
  homeDirs = null,
  fsImpl = fs,
  pathImpl = path,
  now = Date.now,
} = {}) {
  const homes = Array.isArray(homeDirs) ? homeDirs : snowLumaHomeCandidates({ cfg });
  let tokens = [];
  for (const home of homes) {
    let rows = [];
    try {
      rows = typeof readTokens === 'function' ? readTokens(home) : readOneBotTokens(home);
    } catch { rows = []; }
    if (Array.isArray(rows) && rows.length) { tokens = rows; break; }
  }
  const profiles = readCharacterAccountProfiles({ characters, fsImpl, pathImpl });
  const snow = cfg?.snowluma ?? {};
  return buildChannelPlan({
    characters,
    profiles,
    tokens,
    currentCharacterId,
    legacy: {
      uin: snow.uin ?? '',
      wsUrl: snow.wsUrl ?? '',
      wsToken: snow.wsToken ?? snow.accessToken ?? '',
      httpUrl: snow.httpUrl ?? '',
      httpToken: snow.accessToken ?? '',
    },
    now,
  });
}

export function primaryChannelOf(channels, primaryUin = '') {
  if (!channels || typeof channels.get !== 'function') return null;
  const wanted = String(primaryUin ?? '').trim();
  if (wanted && channels.has(wanted)) return channels.get(wanted);
  return channels.size === 1 ? [...channels.values()][0] : null;
}

/** 会话 key → 通道；旧键（无 uin）用主通道；多通道且 key 没带 uin 时**不猜**。 */
export function channelForSessionKey(channels, key, primaryUin = '') {
  if (!channels || typeof channels.get !== 'function') return null;
  const parsed = parseSessionKey(key);
  if (!parsed) return null;
  if (parsed.uin) return channels.get(parsed.uin) || null;
  return primaryChannelOf(channels, primaryUin);
}

/** 事件 self_id → 通道；多通道且 self_id 不认识 → null（调用方丢弃，不串角色）。 */
export function channelForEvent(channels, event, primaryUin = '') {
  if (!channels || typeof channels.get !== 'function') return null;
  const selfId = String(event?.self_id ?? '').trim();
  if (selfId) {
    for (const channel of channels.values()) {
      if (String(channel.uin || '') === selfId) return channel;
      if (channel.selfUserId && String(channel.selfUserId) === selfId) return channel;
    }
    if (channels.size === 1) return [...channels.values()][0];
    return null;
  }
  // 极少数网关事件缺 self_id：单通道时仍要收（单号零回归）；多通道不猜。
  return channels.size === 1 ? [...channels.values()][0] : primaryChannelOf(channels, primaryUin);
}

export function channelForCharacter(channels, characterId) {
  const wanted = String(characterId ?? '').trim();
  if (!wanted || !channels) return null;
  for (const channel of channels.values()) {
    if (String(channel.characterId || '') === wanted) return channel;
  }
  return null;
}

/** 状态快照用：打码、不带 token/URL/明文 uin。 */
export function channelsForStatus(channels) {
  const rows = [];
  for (const channel of channels?.values?.() ?? []) {
    const health = channel.health || {};
    rows.push({
      characterId: String(channel.characterId || ''),
      characterName: String(channel.characterName || ''),
      uinMasked: channel.uin ? maskUin(channel.uin) : '',
      primary: channel.isPrimary === true,
      connected: health.connected === true,
      accountOnline: health.accountOnline === true ? true : (health.accountOnline === false ? false : null),
      good: health.good === true ? true : (health.good === false ? false : null),
      httpPort: Number(channel.ports?.http) || 0,
      wsPort: Number(channel.ports?.ws) || 0,
      lastError: String(health.lastSendError || health.goodError || channel.lastError || '').slice(0, 300),
      source: channel.source === 'legacy' ? 'legacy' : 'profile',
    });
  }
  return rows;
}
