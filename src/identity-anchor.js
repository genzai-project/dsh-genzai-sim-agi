/**
 * @file src/identity-anchor.js
 * @role 指针模式的「身份锚点」：1–3 行名字/主人/说话方式，避免模型第一轮完全不知道我是谁
 * @exports buildIdentityAnchor
 * @depends ./persona-identity.js
 * @note 只放身份与语气，不放完整角色卡/记忆正文；总长 ≤400 字。
 *       QQ 唤醒、qq_get_prompt、角色卡页的「实际注入预览」共用，改一处不会漂。
 * @ai 改这个文件前：① 不要在这里读文件（由调用方传 tone/core）；
 *     ② 不要输出 secret/private 字段；③ 文案要短，目标 1–3 行。
 */
import { buildPersonaIdentity } from './persona-identity.js';

function cleanLine(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^#{1,6}\s*/, '').replace(/^[-*]\s*/, '').trim())
    .filter((line) => line && !line.startsWith('（'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @param {{name?:string, owner?:string, tone?:string, core?:string, maxChars?:number}} input
 * @returns {string} 例如：我是小咪；我的主人是雨雨。…\n说话方式：短句、嘴硬心软。
 */
export function buildIdentityAnchor({ name = '', owner = '', tone = '', core = '', maxChars = 400 } = {}) {
  const lines = [buildPersonaIdentity({ name, owner })];
  const style = cleanLine(tone) || cleanLine(core);
  if (style) {
    // 只取前两句，避免把整段人格卡塞回来。
    const sentences = style.split(/(?<=[。！？!?])/).map((item) => item.trim()).filter(Boolean).slice(0, 2).join('');
    if (sentences) lines.push(`说话方式：${sentences}`);
  }
  const text = lines.join('\n');
  const cap = Math.max(80, Math.min(2000, Number(maxChars) || 400));
  return text.length > cap ? `${text.slice(0, Math.max(0, cap - 1)).trimEnd()}…` : text;
}
