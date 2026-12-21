/**
 * @file src/home-orchestrator.js
 * @role 角色之家「主编排」共享契约：四步循环 + 平台专属对话框目录 + 内联紧凑块
 * @exports HOME_LOOP_STEPS, HOME_PLATFORM_ADAPTERS, HOME_INLINE_LIMITS,
 *          orchestratorEnabled, platformAdapter, buildInlineBlock
 * @depends ./character-card.js, ./inner-state.js
 * @note 这张图里的「主编排/对话框」不是新的模型进程，而是三平台共享的上下文契约：
 *       QQ 用指针 + home_* 工具；B站/桌宠没有 home_* 工具，用这里的 inline 紧凑块。
 *       总开关复用 characterHome.enabled；关闭时三平台都不注入角色之家上下文。
 * @ai 改这个文件前：① 四步顺序/标题只在这里定义，UI/B站/桌宠都读它；
 *     ② 不要在指针模式里注入正文；③ 不要在 B站 audience 里放 private/secret；
 *     ④ 新增平台只加 adapter，不要把平台判断散到各调用方。
 */
import { normalizeInnerState, renderInnerState } from './inner-state.js';
import { renderCharacterCard } from './character-card.js';

/** 主编排四步：顺序与标题是唯一契约，UI/B站/桌宠都从这里取。 */
export const HOME_LOOP_STEPS = Object.freeze([
  {
    id: 'read',
    order: 1,
    title: '读角色卡与记忆',
    detail: '先读角色卡与记忆索引；需要细节再查长时/关键。没读就说没读，不要编造。',
  },
  {
    id: 'inner',
    order: 2,
    title: '读内心活动并更新',
    detail: '读内心活动，然后完成一次情绪/规划更新（可以只改一个情绪或一条规划）。',
  },
  {
    id: 'act',
    order: 3,
    title: '按规划选技巧与平台',
    detail: '按规划的重要度选要用的技巧和平台动作；平台动作走本平台的专属对话框。',
  },
  {
    id: 'remember',
    order: 4,
    title: '更新记忆',
    detail: '只有发生值得记住的事，才更新记忆；不是每轮都写。',
  },
]);

/**
 * 三个「专属对话框」的静态目录。
 * mode=tools：模型有 home_* 工具，按地址读正文；
 * mode=inline：该平台没有 home_*，由主编排把紧凑上下文直接拼进提示词。
 */
export const HOME_PLATFORM_ADAPTERS = Object.freeze([
  Object.freeze({
    id: 'qq',
    label: 'QQ 二代仿真',
    mode: 'tools',
    modeLabel: '指针 + home_* 工具',
    audience: 'qq-group',
    entry: 'bridge.js',
    setupTab: 'qq',
    note: '群聊/私聊各一个专属会话；角色卡/记忆/技巧/内心由 home_* 工具按需读写。',
  }),
  Object.freeze({
    id: 'bili',
    label: 'B站生物钟',
    mode: 'inline',
    modeLabel: '内联紧凑上下文 + bili.mjs',
    audience: 'bili',
    entry: 'scheduler.js',
    setupTab: 'bili',
    note: '本会话就是 B站专属对话框；平台动作走 bili.mjs，主编排只给公开卡/内心/技巧摘要。',
  }),
  Object.freeze({
    id: 'pet',
    label: '桌宠',
    mode: 'inline',
    modeLabel: '内联紧凑上下文',
    audience: 'pet',
    entry: 'pet-chat.js',
    setupTab: 'pet',
    // 第三方模块：不再作为第一方平台出现在主编排/总控/诊断列表里；
    // inlineBlock('pet') 仍可用，给桌宠自己的对话拼上下文。
    hidden: true,
    note: '第三方桌宠模块：直连模型、不挂工具；主编排注入公开+私密卡、内心和技巧摘要，不含 secret。',
  }),
]);

/** 内联块的字符上限：B站/桌宠的 prompt 已经很长，主编排只做“紧凑摘要”。 */
export const HOME_INLINE_LIMITS = Object.freeze({
  bili: Object.freeze({ card: 900, inner: 300, skills: 300 }),
  pet: Object.freeze({ card: 700, inner: 300, skills: 300 }),
});

/** 总开关：配置缺省视为开；显式 false 才关。 */
export function orchestratorEnabled(config) {
  return config?.characterHome?.enabled !== false;
}

/** 按 id 取平台适配器；未知返回 null。 */
export function platformAdapter(id) {
  const wanted = String(id ?? '').trim();
  return HOME_PLATFORM_ADAPTERS.find((item) => item.id === wanted) || null;
}

function loopLines() {
  return HOME_LOOP_STEPS.map((step) => `${step.order}) ${step.title}：${step.detail}`);
}

/**
 * 生成 B站/桌宠的内联紧凑块。
 * @param {{platform:'bili'|'pet', card?:object, innerState?:object, skillsIndex?:string,
 *          memoryText?:string}} input
 */
export function buildInlineBlock({ platform, card = null, innerState = null, skillsIndex = '', memoryText = '' } = {}) {
  const adapter = platformAdapter(platform);
  if (!adapter || adapter.mode !== 'inline') return '';
  const limits = HOME_INLINE_LIMITS[adapter.id] || { card: 800, inner: 300, skills: 300 };
  const lines = [
    `【角色之家 · 主编排（${adapter.label}专属对话框）】`,
    '总开关：开；按下面四步走，不要跳步。',
    ...loopLines(),
  ];

  const cardText = card ? renderCharacterCard(card, { audience: adapter.audience, maxChars: limits.card }).trim() : '';
  if (cardText) {
    lines.push('', `【角色卡 · ${adapter.id === 'pet' ? '桌宠可见' : 'B站可见'}】`, cardText);
  }

  let innerText = '';
  if (innerState) {
    try {
      // P26：B站只能看到情绪/情感；规划/已完成不注入。桌宠仍是完整块。
      innerText = renderInnerState(normalizeInnerState(innerState), {
        maxChars: limits.inner,
        includePlans: adapter.id !== 'bili',
      }).trim();
    } catch {
      innerText = '';
    }
  }
  if (innerText) {
    lines.push('', '【内心活动 · 此刻】', innerText);
  }

  const skillText = String(skillsIndex || '').trim();
  if (skillText) {
    lines.push('', '【技巧索引】', skillText.slice(0, limits.skills));
  }

  const memory = String(memoryText || '').trim();
  if (memory) {
    lines.push('', '【记忆】', memory.slice(0, 600));
  }

  lines.push('', `【专属对话框】${adapter.label}：${adapter.modeLabel}；平台动作走 ${adapter.entry}，不要假装有 home_* 工具。`);
  return `${lines.join('\n').trimEnd()}\n`;
}
