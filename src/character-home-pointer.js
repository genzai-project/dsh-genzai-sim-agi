/**
 * @file src/character-home-pointer.js
 * @role 角色之家「指针式思考循环」：只给地址与读取工具，不注入正文
 * @exports homeAddresses, renderHomePointer, HOME_ADDRESS_KEYS
 * @depends ./home-orchestrator.js（四步标题）
 * @note 二代没有本地文件工具，地址是逻辑地址；真实内容通过 home_character_card /
 *       home_inner_state / home_memory_deep / home_skill 读取。不要把角色卡/记忆正文拼进这里。
 *       四步的顺序/标题来自 home-orchestrator.js，地址与工具映射仍以本文件为准。
 * @ai 改这个文件前：① 地址与工具映射必须和 mcp-snowluma-safe 的实际工具一致；
 *      ② 文本要短（目标 < 1.5KB），否则又变回“全文注入”；③ 不要在这里读用户文件。
 */
import { HOME_LOOP_STEPS } from './home-orchestrator.js';

export const HOME_ADDRESS_KEYS = Object.freeze([
  'card', 'inner', 'short', 'longIndex', 'keyIndex', 'skills',
]);

const ADDRESS_SPEC = Object.freeze([
  { key: 'card', uri: 'home://character-card', file: 'character-card.json', tool: 'home_character_card(read)' },
  { key: 'inner', uri: 'home://inner-state', file: 'inner-state.json', tool: 'home_inner_state(read)' },
  { key: 'short', uri: 'home://memory/short', file: 'memory-v2/short-term.jsonl', tool: 'home_memory_deep(read, layer="short")' },
  { key: 'longIndex', uri: 'home://memory/long-index', file: 'memory-v2/long-term/index.json', tool: 'home_memory_deep(read, layer="long-index")' },
  { key: 'keyIndex', uri: 'home://memory/key-index', file: 'memory-v2/critical/index.json', tool: 'home_memory_deep(read, layer="key-index")' },
  { key: 'skills', uri: 'home://skills/index', file: 'skills/index.json', tool: 'home_skill(list)' },
]);

const SCENE_LABELS = Object.freeze({
  'qq-group': 'QQ 群聊',
  'qq-private': 'QQ 私聊',
  bili: 'B站',
  pet: '桌宠',
  main: '主循环',
  work: '工作子系统',
});

/**
 * QQ 专用极短指针：不重复主循环的四步循环，也不出现“主循环决定”这类主循环文案。
 * 只给身份、三个地址和规则入口；细节由工具按需读。
 */
export function renderQqPointer({ name = '', owner = '主人', scene = 'qq-group', characterId = '' } = {}) {
  const displayName = String(name || '（未命名角色）').trim() || '（未命名角色）';
  const ownerName = String(owner || '主人').trim() || '主人';
  const sceneLabel = SCENE_LABELS[scene] || SCENE_LABELS['qq-group'];
  const addresses = homeAddresses(characterId);
  return [
    '【角色指针】',
    `你是 ${displayName}；主人：${ownerName}；场景：${sceneLabel}。`,
    '角色卡/记忆正文不在提示里，按地址读取；没读就说没读。',
    `读取：角色卡 ${addresses.card.uri}；记忆索引 ${addresses.short.uri}、${addresses.longIndex.uri}、${addresses.keyIndex.uri}；内心 ${addresses.inner.uri}。`,
  ].join('\n') + '\n';
}
export function homeAddresses(characterId = '') {
  const id = String(characterId || '').trim();
  const prefix = id ? `characters/${id}/` : '';
  return Object.fromEntries(ADDRESS_SPEC.map((item) => [item.key, {
    uri: item.uri,
    file: `${prefix}${item.file}`,
    tool: item.tool,
  }]));
}

/**
 * 生成短提示块。只含身份锚点、地址、循环顺序；不读取、不包含卡/记忆正文。
 * @param {{name?:string,owner?:string,scene?:string,characterId?:string,identityLine?:string,
 *          canWriteInner?:boolean,canWriteCard?:boolean}} options
 */
export function renderHomePointer({ name = '', owner = '主人', scene = 'qq-group', characterId = '', identityLine = '', canWriteInner = true, canWriteCard = true, compact = false } = {}) {
  const displayName = String(name || '（未命名角色）').trim() || '（未命名角色）';
  const ownerName = String(owner || '主人').trim() || '主人';
  const sceneLabel = SCENE_LABELS[scene] || SCENE_LABELS['qq-group'];
  const addresses = homeAddresses(characterId);
  if (compact === true) {
    return [
      '【读取顺序】',
      '角色卡/记忆正文不在提示里，按地址读；没读就说没读。',
      `角色卡 ${addresses.card.uri}（home_character_card read）→ 内心 ${addresses.inner.uri}（home_inner_state read）→ 记忆索引 ${addresses.short.uri}、${addresses.longIndex.uri}、${addresses.keyIndex.uri}（home_memory_deep read）→ 技巧 ${addresses.skills.uri}（home_skill list）。`,
      '需要细节再 read/search；上下文已有且没变的不重复读。地址不是内容，不要向群友复述路径。',
    ].join('\n') + '\n';
  }
  const step = Object.fromEntries(HOME_LOOP_STEPS.map((item) => [item.id, item]));
  const identity = String(identityLine || '').trim();
  const innerAction = canWriteInner
    ? `读内心活动 ${addresses.inner.uri}（${addresses.inner.tool}），然后调用 home_inner_state(update) 完成一次更新（情绪/规划）；暂时没想好的可 add-thought 置顶。`
    : `读内心活动 ${addresses.inner.uri}（${addresses.inner.tool}）；需要改就调用 home_inner_state(action="request") 提交请求，由主循环决定，不要直接写。`;
  const rememberAction = canWriteCard
    ? '只有发生值得记住的事，才更新角色卡/长时/关键；不是每轮都更新。'
    : '只有发生值得记住的事，才写长时/关键；角色卡只读，需要改就提交 request；不是每轮都更新。';
  const lines = [
    '【角色之家 · 思维循环】',
    `你是 ${displayName}；主人：${ownerName}；场景：${sceneLabel}。`,
    ...(identity ? [identity] : []),
    '角色卡和记忆正文不在本提示里，必须按地址读取；没读就说没读，不要假装知道。',
    '',
    '每轮按顺序：',
    `1) ${step.read.title}：读角色卡 ${addresses.card.uri}（${addresses.card.tool}）；读记忆索引 ${addresses.short.uri}、${addresses.longIndex.uri}、${addresses.keyIndex.uri}。`,
    '   需要细节时再用 home_memory_deep 搜索长时/关键。',
    `2) ${step.inner.title}：${innerAction}`,
    `3) ${step.act.title}：按内心活动里的规划（重要度高的优先），用 ${addresses.skills.tool} 选要用的技巧；再选择平台工具（QQ/B站/工作）。`,
    `4) ${step.remember.title}：${rememberAction}`,
    '',
    '地址（角色包内）：',
    ...ADDRESS_SPEC.map((item) => `- ${item.uri} = ${addresses[item.key].file}（${item.tool}）`),
    '读到内容后按角色卡/记忆行事；地址不是内容，不要向群友复述这些路径。',
  ];
  return `${lines.join('\n')}\n`;
}
