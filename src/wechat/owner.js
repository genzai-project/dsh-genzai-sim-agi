/**
 * @file src/wechat/owner.js
 * @role P74-R4 微信“主人本人”单一身份判定（记忆管理员私聊按需直查用；不改变现有管理员/白名单的消息权限语义）。
 * @exports wechatOwnerId, isWechatOwnerPrivateKey
 * @depends ./key.js, ./config.js（仅归一名单）
 * @note 规则：
 *   1) 显式 `wechat.ownerId` 合法且唯一 → 就是主人（admin 里其他人仍按普通人处理，不是 ownerAdmin）；
 *   2) 未显式设置时，仅当 `wechat.admin` 恰好 1 个合法 id → 迁移兼容认定该 id 为主人；
 *   3) 0 个 / 多个管理员且没有显式 ownerId → 无法确定主人 → 空串（fail-closed，不自动提权任何人）。
 *   admin 字段仍决定微信私聊的唤醒/允许（既有语义不变）；这里只管记忆管理员读者身份。
 */
import { parseSessionKey } from './key.js';
import { normalizeWechatConfig } from './config.js';

/** 取微信配置块（接受完整 config 或 wechat 子块）。 */
function wechatBlockOf(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  const nested = config.wechat && typeof config.wechat === 'object' && !Array.isArray(config.wechat) ? config.wechat : null;
  return nested || config;
}

/** 当前配置下唯一的主人微信 id；无法确定返回 ''。 */
export function wechatOwnerId(config) {
  const raw = wechatBlockOf(config);
  const normalized = normalizeWechatConfig(raw);
  if (normalized.ownerId) return normalized.ownerId;
  // 迁移兼容：只有恰好一个管理员时才认作主人（normalize 后已去重/限量）。
  return normalized.admin.length === 1 ? normalized.admin[0] : '';
}

/** 某微信会话 key 是否是主人本人私聊（wechat:<账号>:private:<ownerId>）。 */
export function isWechatOwnerPrivateKey(key, configOrOwnerId = '') {
  const parsed = parseSessionKey(key);
  if (!parsed || parsed.kind !== 'private') return false;
  const owner = typeof configOrOwnerId === 'string'
    ? String(configOrOwnerId).trim()
    : wechatOwnerId(configOrOwnerId);
  return Boolean(owner) && parsed.id === owner;
}
