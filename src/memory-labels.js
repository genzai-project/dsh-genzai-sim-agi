/**
 * @file src/memory-labels.js
 * @role P77-FIX2 f3：记忆页显示名映射（纯函数、无 fs、无副作用）
 * @exports compactLabel, wechatDisplayName, wechatSceneLabel, memoryRequesterLabel
 * @depends ./wechat/key.js, ./qq-key.js
 * @note 只做「显示名」，**不改底层存储键**：短时/长时记录里的 `wechat:<账号>:<private|group>:<对象>`
 *       仍是唯一键（检索/去重/隔离都靠它）；这里把键翻译成短而可辨的中文标签，超长截断加省略号。
 *       旧记录没有 scene/groupName/昵称时给中性占位（「微信 · 私聊 / 微信 · 群聊」），绝不把整串键塞进标题。
 * @ai 改这个文件前：① 任何输出都不许包含 `wechat:` / `private:` / `group:` 这类键原文；
 *     ② 截断按码点算（不劈 emoji）；③ 没有名字就退回中性标签，不抛错。
 */
import { parseSessionKey as parseWechatKey } from './wechat/key.js';
import { parseSessionKey as parseQqKey } from './qq-key.js';

/** 默认显示上限（按码点，不是 UTF-16 长度）。 */
export const LABEL_MAX = 20;
/** 短时卡片标题里的场景名上限：够放一个群名/昵称，超了省略（短而可辨，不拼整串）。 */
export const SCENE_LABEL_MAX = 12;

const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

/**
 * 把任意文本压成一行短标签：去控制字符、折叠空白、按码点截断加「…」。
 * @param {*} value
 * @param {number} [max]
 * @returns {string}
 */
export function compactLabel(value, max = LABEL_MAX) {
  const limit = Math.max(1, Math.round(Number(max) || LABEL_MAX));
  const text = String(value ?? '').replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const points = Array.from(text);
  return points.length > limit ? `${points.slice(0, limit).join('')}…` : text;
}

function cleanName(value) {
  const text = compactLabel(value, SCENE_LABEL_MAX);
  if (!text) return '';
  // 自己/助手这类不是「对方的名字」，不进标签。
  if (['ta', '我', '自己', '助手'].includes(text)) return '';
  return text;
}

/**
 * 微信会话 key → 显示名。
 * - 私聊：`微信 · <对方昵称>`；没昵称 → `微信 · 私聊`
 * - 群聊：`微信 · <群名>`；没群名 → `微信 · 群聊`
 * - 非法/缺键：`微信`
 * 绝不返回含 `wechat:` 的原文。
 * @param {string} rawKey
 * @param {{name?:string, groupName?:string}} [options]
 * @returns {string}
 */
export function wechatDisplayName(rawKey, { name = '', groupName = '' } = {}) {
  const parsed = parseWechatKey(String(rawKey ?? '').trim());
  if (!parsed) return '微信';
  if (parsed.kind === 'private') {
    const who = cleanName(name);
    return who ? `微信 · ${who}` : '微信 · 私聊';
  }
  const room = cleanName(groupName);
  return room ? `微信 · ${room}` : '微信 · 群聊';
}

/**
 * 短时记录 → 场景显示名（记忆页短时卡片标题/副行使用）。
 * 微信记录只给短名；QQ/B站/桌宠/主循环保持原有语义。
 * @param {object} record 短时记录（key/kind/scene/groupName/speaker/isOwner/isSelf）
 * @returns {string}
 */
export function wechatSceneLabel(record = {}) {
  const key = String(record?.key ?? '').trim();
  const parsed = parseWechatKey(key);
  if (!parsed) return '微信';
  const rawName = record?.speaker;
  const peerName = record?.isOwner === true ? '主人' : (record?.isSelf === true ? '' : rawName);
  return wechatDisplayName(key, {
    name: parsed.kind === 'private' ? peerName : '',
    groupName: parsed.kind === 'group' ? record?.groupName : '',
  });
}

const REQUESTER_PLATFORM = Object.freeze({ qq: 'QQ', wechat: '微信', bili: 'B站' });

function sessionKindOfKey(rawKey) {
  const text = String(rawKey ?? '').trim();
  if (!text) return '';
  if (text === 'bili' || text === 'bili-dm') return '';
  const qq = parseQqKey(text);
  if (qq?.kind) return qq.kind;
  const wechat = parseWechatKey(text);
  if (wechat?.kind) return wechat.kind;
  const m = /:(private|group):/.exec(text);
  return m ? m[1] : '';
}

/**
 * 跨会话记忆审批卡 / 安全页的申请方显示名：只给「平台 · 私聊/群聊」，不显示完整 requesterKey。
 * 未知平台给「其他会话」，绝不把长键露在界面正文里（需要排错时由调用方放 title）。
 * @param {string} requester `qq|wechat|bili`
 * @param {string} [requesterKey]
 * @returns {string}
 */
export function memoryRequesterLabel(requester, requesterKey = '') {
  const raw = String(requester ?? '').trim().toLowerCase();
  const key = String(requesterKey ?? '').trim();
  const platform = REQUESTER_PLATFORM[raw]
    || (key.startsWith('wechat:') ? '微信' : (key === 'bili' || key === 'bili-dm' ? 'B站' : (key ? 'QQ' : '')));
  if (!platform) return '其他会话';
  if (platform === 'B站') return 'B站';
  const kind = sessionKindOfKey(key);
  if (platform === '微信') return kind === 'group' ? '微信 · 群聊' : kind === 'private' ? '微信 · 私聊' : '微信';
  return kind === 'group' ? 'QQ · 群聊' : kind === 'private' ? 'QQ · 私聊' : 'QQ';
}
