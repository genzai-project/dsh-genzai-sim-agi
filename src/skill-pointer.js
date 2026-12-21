/**
 * @file src/skill-pointer.js
 * @role 技巧提示词入口：交代“用哪个工具读”，并按场景附 ≤3 本书单（只给书号+标题+一句什么时候用）
 * @exports SKILL_POINTER_HEADER, renderSkillPointer
 * @depends ./skill-hint.js（buildSkillHintBlock / commitSkillHints）
 * @note 角色先 home_skill(list/search) 拿索引（书号+标题+标签），再决定 read 正文/程序。
 *       主循环/工作额外给待审入口；QQ/B站/工作给申请入口。
 *       `shelf` 传进来时才算书单行（读索引/书单/state，最多 3 本，同会话同书只提一次）；
 *       传 `shelfLine` 则直接用调用方拼好的行。整块（入口 + 书单）仍 ≤400 字。
 * @ai 改这个文件前：① 不要把正文拼进来；② 整块保持 ≤400 字，书单行超预算先砍 reason；
 *     ③ 权限仍由 canReadSkill 在工具侧拦，这里只写“没权限的看不到”。
 */
import { buildSkillHintBlock, commitSkillHints, SKILL_HINT } from './skill-hint.js';

export const SKILL_POINTER_HEADER = '【技巧 · 入口】';

function shelfTextOf(shelf, maxChars) {
  if (!shelf || typeof shelf !== 'object') return '';
  try {
    const characterDir = String(shelf.characterDir ?? '');
    if (!characterDir) return '';
    const block = buildSkillHintBlock({
      characterDir,
      scene: String(shelf.scene ?? 'main'),
      sessionKey: String(shelf.sessionKey ?? ''),
      limit: Math.max(1, Math.min(7, Math.round(Number(shelf.limit) || SKILL_HINT.triggerLimit))),
      now: Number(shelf.now) || Date.now(),
      maxChars,
      // 提示词入口每个会话只给一次书单（之后靠 6 小时冷却再补），不每轮换一批标题。
      firstOnly: shelf.firstOnly !== false,
    });
    if (!block.text) return '';
    // 提示词在这之后就会投递；写失败不影响投递（commitSkillHints 自己吞异常）。
    if (shelf.commit !== false) commitSkillHints(characterDir, String(shelf.characterId ?? ''), block);
    return block.text;
  } catch {
    return '';
  }
}

export function renderSkillPointer({
  canRequest = false,
  isAdmin = false,
  pendingRequests = 0,
  pendingResults = 0,
  shelfLine = '',
  shelf = null,
} = {}) {
  const lines = [
    SKILL_POINTER_HEADER,
    '> home_skill(list) 看书单；home_skill(search, q=…, tags=[…]) 找；home_skill(read, no=… 或 id=…) 才读正文/程序。没权限的看不到。',
  ];
  if (canRequest) lines.push('> 想新建/改技巧：home_skill(request, title/body/…)，等主循环审；不要直接改别人的技巧。');
  if (pendingResults > 0) lines.push(`> 有 ${pendingResults} 条技巧申请结果：home_skill(results)。`);
  if (isAdmin && pendingRequests > 0) lines.push(`> 待审 ${pendingRequests} 条技巧申请：home_skill_admin(requests)。`);
  const base = lines.join('\n');
  const fixed = String(shelfLine ?? '').trim();
  const extra = fixed || shelfTextOf(shelf, Math.max(40, SKILL_HINT.maxChars - base.length - 1));
  const out = extra ? `${base}\n${extra}` : base;
  return out.length <= SKILL_HINT.maxChars ? out : out.slice(0, SKILL_HINT.maxChars);
}
