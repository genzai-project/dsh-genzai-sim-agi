/**
 * @file src/memory-policy.js
 * @role P74-R3 记忆策略运行时门面：re-export 纯策略（src/role-runtime/memory-policy.js）+ 读盘后的真空脱敏/小抄判定。
 * @exports 全部 role-runtime 策略导出；另有 hasVacuumSecret, stripVacuumSecrets, sessionNoteReadable, archiveItemReadable
 * @depends ./role-runtime/memory-policy.js（唯一策略表）、./privacy.js（确定性密钥/隐私正则，纯函数）
 * @note 策略表/读者/分类改在 role-runtime/memory-policy.js；这里只做“内容层面的真空拦截”与几个共享判定，
 *       不另写一份 if 表。读路径：先按策略过滤（读盘前 key 范围 / 读盘后立即过滤），再对会进模型的正文过真空扫描。
 * @ai 改内容规则前先看 src/privacy.js；这里不复制正则，不用模型判断。
 */
import { scanText } from './privacy.js';
export * from './role-runtime/memory-policy.js';
import {
  resolveMemoryReader, recordVisibleTo, isKnownMemoryReader,
} from './role-runtime/memory-policy.js';

// R5：privacy.SEVERE_SECRET 之外再补设备配对/备份恢复/通用 secret= 形态（仍确定性正则，只用于读侧真空拦截）。
const EXTRA_VACUUM_SECRET_RE = /(?:^|[^A-Za-z0-9])(?:device[_-]?secret|mobile[_-]?pair[_-]?secret|pair(?:ing)?[_-]?(?:secret|key|code|token)|backup[_-]?secret|recovery[_-]?(?:secret|code|key)|secret[_-]?key|owner[_-]?code|secret)\b\s*[:=：]\s*["']?[A-Za-z0-9._~+\/-]{8,}/i;

/** 正文里是否含密钥/令牌/私钥/验证码/配对秘密等真空项（确定性扫描；只拦 secrets，不把正常聊天里的手机号/地址当密钥）。 */
export function hasVacuumSecret(text) {
  const raw = String(text ?? '');
  if (!raw) return false;
  try {
    if (EXTRA_VACUUM_SECRET_RE.test(raw)) return true;
    return scanText(raw).secrets.length > 0;
  } catch {
    return true; // 扫描异常按真空处理（fail-closed）
  }
}

/** 递归剥掉含真空项（密钥等）的字符串字段；用于数字生命卡/归档这类无法逐条按 scope 精确定位的读结果。 */
export function stripVacuumSecrets(value) {
  if (typeof value === 'string') return hasVacuumSecret(value) ? '' : value;
  if (Array.isArray(value)) return value.map((item) => stripVacuumSecrets(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = stripVacuumSecrets(item);
    return out;
  }
  return value;
}

/**
 * 小抄（qq-notes / wechat-notes）按会话归属判定：
 * 普通 QQ/微信会话只能读自己的 key（default）；主循环可用 on-demand 跨 key；未知读者拒绝。
 * @param {{principal?:object|string, reader?:string, key?:string, targetKey?:string, mode?:string}} input
 */
export function sessionNoteReadable({ principal = null, reader = '', key = '', targetKey = '', mode = '', allowedModes = null } = {}) {
  let readerId = String(reader ?? '').trim();
  if (!readerId || !isKnownMemoryReader(readerId)) readerId = resolveMemoryReader(principal, key);
  if (!isKnownMemoryReader(readerId)) return false;
  const target = String(targetKey ?? '').trim();
  if (!target) return false;
  const resolvedMode = String(mode || (readerId === 'main' ? 'on-demand' : 'default'));
  if (Array.isArray(allowedModes) && !allowedModes.includes(resolvedMode)) return false;
  // currentKey 必须是“读者当前所在会话”，不是目标 key：普通会话只同会话命中。
  return recordVisibleTo(readerId, { scope: target, key: target }, { currentKey: String(key ?? '').trim(), mode: resolvedMode, approved: false });
}

/**
 * P74-R5：小抄（qq-notes / wechat-notes）读/写响应的读侧真空过滤：含密钥/令牌/配对秘密的条目与正文行不返回；
 * 只过滤输出，不改盘（旧数据不删除）。list 的元数据项同样过滤。
 */
export function vacuumSafeNote(note) {
  if (!note || typeof note !== 'object') return note;
  const entries = Array.isArray(note.entries)
    ? note.entries.filter((entry) => !hasVacuumSecret(JSON.stringify(entry)))
    : note.entries;
  const body = typeof note.body === 'string'
    ? note.body.split(/\r?\n/).filter((line) => !hasVacuumSecret(line)).join('\n')
    : note.body;
  return {
    ...note,
    ...(Array.isArray(entries) ? { entries, count: entries.length } : {}),
    ...(typeof body === 'string' ? { body, chars: body.length } : {}),
  };
}

export function vacuumSafeNoteResult(result) {
  if (!result || typeof result !== 'object') return result;
  const safe = vacuumSafeNote(result);
  if (safe.entry && hasVacuumSecret(JSON.stringify(safe.entry))) {
    const { entry, ...rest } = safe;
    return { ...rest, entry: undefined, added: false, merged: false };
  }
  return safe;
}

export function vacuumSafeNoteItems(items) {
  return (Array.isArray(items) ? items : []).filter((item) => !hasVacuumSecret(JSON.stringify(item)));
}
