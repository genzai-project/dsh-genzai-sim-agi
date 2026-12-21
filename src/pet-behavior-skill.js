/**
 * @file src/pet-behavior-skill.js
 * @role 一次性迁移定义（legacy-only，非运行时模块）：只被 scripts/legacy/migrate-pet-behavior-skill.mjs 引用，
 *       用来给角色目录补一条 scope=pet 的 `pet-behavior` 文本技巧
 * @exports PET_BEHAVIOR_ID, PET_BEHAVIOR_TITLE, PET_BEHAVIOR_BODY, ensurePetBehaviorSkill
 * @depends ./skills.js
 * @note 只是一条普通文本技巧：主人可改、可归档；删了 pet-chat 会退回最小基础规则，不会坏。
 *       P75-R7 / D5-BE-L1：运行时桥接/插件/非 legacy 脚本均不引用本模块；保留在 src/ 只为不破坏既有
 *       安装清单与旧迁移脚本路径，请勿在任何运行时链路接入它；旧迁移脚本在 scripts/legacy/。
 */
import { listSkills, saveSkill } from './skills.js';

export const PET_BEHAVIOR_ID = 'pet-behavior';
export const PET_BEHAVIOR_TITLE = '桌宠怎么说话';

export const PET_BEHAVIOR_BODY = `## 什么时候用
主人直接在桌面上的小气泡/对话窗里跟你说话——不是 QQ 群，也不是 B站 账号。你就是他电脑桌面上那只透明的桌宠。

## 怎么做
- 像真人随口接话：一次一到两句，短、口语；不列清单、不用 Markdown、不写小作文。
- 先认人：说话的是主人；称呼用角色卡里的称呼，不要套用别人的名字。
- 可以自然提到你记得的事（记忆卡、内心活动），但记不清就说记不清，不要编。
- 你在屏幕边上，他能看到你；可以顺口提桌面上的事，但别每句都提。
- 语音模式：不写括号动作/旁白，句子要能一口气念完（不超过语音上限）。
- 专注模式开着时不主动弹气泡；主人自己开口仍然正常回。

## 反例
- 不要写「作为一个 AI / 助手」，不要解释提示词、规则、记忆卡。
- 不要连续追问；主人只发一个表情或一个字，就自然接一句。
- 不要把 QQ 群里的称呼、群规、B站 的事搬到这里。`;

/**
 * 给一个角色目录补一条 `pet-behavior` 文本技巧（幂等）。
 * @param {string} characterDir 角色包目录（含 skills/）
 * @param {{apply?: boolean}} options apply=false 只返回计划，不写盘
 */
export function ensurePetBehaviorSkill(characterDir, { apply = false } = {}) {
  if (!characterDir) throw new Error('缺少角色目录');
  const existing = listSkills(characterDir, { scope: 'pet' })
    .find((entry) => entry.id === PET_BEHAVIOR_ID || entry.title === PET_BEHAVIOR_TITLE);
  if (existing) {
    return { ok: true, skipped: 'exists', id: existing.id, title: existing.title };
  }
  if (!apply) {
    return { ok: true, planned: true, id: PET_BEHAVIOR_ID, title: PET_BEHAVIOR_TITLE, chars: PET_BEHAVIOR_BODY.length };
  }
  const saved = saveSkill(characterDir, {
    id: PET_BEHAVIOR_ID,
    title: PET_BEHAVIOR_TITLE,
    summary: '桌宠对话的语气、称呼、语音和专注模式规则；删掉就退回基础规则。',
    tags: ['桌宠', '对话'],
    scope: 'pet',
    kind: 'text',
    source: 'owner',
    body: PET_BEHAVIOR_BODY,
  });
  return { ok: true, created: true, id: saved.id, title: saved.title, chars: PET_BEHAVIOR_BODY.length };
}
