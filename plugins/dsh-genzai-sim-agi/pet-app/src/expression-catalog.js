/**
 * GENZAI 桌宠 · 表情语义目录（P71-S4 R14）
 *
 * 唯一真源：8 个夸张表情的 id / 中文名 / 共用特效层 / pro Live2D 表达式名 / 闪版基础表情兜底。
 * 宿主 lib/pet-brain.js（ESM 默认导入）与 pet-app 主进程（require）共用这一份；
 * 渲染层只消费主进程发来的 `pet:expression`（expression/fx），不直接 import 本文件。
 *
 * 约定：
 *   · 夸张 8 表情的 id 用作：
 *       - 皮肤 `expressions` 的键（pro skin.json → 模型 expression 名，同名）；
 *       - `pet:expression` 的 `fx`（共用特效层）；
 *       - 闪版（flash）在 S3 返工前的「基础表情 + 特效层」兜底键（flashBase）。
 *   · 旧 8 个语义（normal/closed/open/blush/sweat/star/question/dots）全部保留；
 *     `star` 同时是夸张 8 之一（星星眼），由新特效层 + pro `star` 表达式承接。
 *   · 不在此文件读写文件/读时间，纯常量 + 纯函数，方便门禁直接断言。
 */
'use strict';

/** 旧语义（P67-S4 起；保持不变，避免旧主循环/页面/手机端调用失效）。 */
const LEGACY_EXPRESSIONS = Object.freeze([
  'normal', 'closed', 'open', 'blush', 'sweat', 'star', 'question', 'dots',
]);

/**
 * 夸张 8（R14）：id → { label, fx, flashBase, pro }。
 *   · fx：共用表情特效层（expression-fx.js）的名字，与 id 同名；
 *   · flashBase：闪版（S3 返工前）用的基础表情语义，主进程再经 manifest.expressions 映射到 expr-*；
 *   · pro：genzai-v4 模型 model3 Expressions 里的名字（与 id 同名）。
 * star 是唯一与旧语义重叠的 id：旧调用仍然可用，但表现升级为「星星眼」。
 */
const EXAGGERATED = Object.freeze({
  laugh: Object.freeze({ label: '大笑', fx: 'laugh', flashBase: 'smile', pro: 'laugh' }),
  cry: Object.freeze({ label: '大哭', fx: 'cry', flashBase: 'sleepy', pro: 'cry' }),
  rage: Object.freeze({ label: '暴怒', fx: 'rage', flashBase: 'angry', pro: 'rage' }),
  faint: Object.freeze({ label: '吓晕', fx: 'faint', flashBase: 'shocked', pro: 'faint' }),
  star: Object.freeze({ label: '星星眼', fx: 'star', flashBase: 'smile', pro: 'star' }),
  aggrieved: Object.freeze({ label: '委屈巴巴', fx: 'aggrieved', flashBase: 'sleepy', pro: 'aggrieved' }),
  speechless: Object.freeze({ label: '无语', fx: 'speechless', flashBase: 'thinking', pro: 'speechless' }),
  soul: Object.freeze({ label: '灵魂出窍', fx: 'soul', flashBase: 'sleepy', pro: 'soul' }),
});

const EXAGGERATED_IDS = Object.freeze(Object.keys(EXAGGERATED));

/** 对外可用的全部语义 id（旧 8 + 新 7，star 去重）。 */
const ALL_EXPRESSIONS = Object.freeze([
  ...LEGACY_EXPRESSIONS,
  ...EXAGGERATED_IDS.filter((id) => !LEGACY_EXPRESSIONS.includes(id)),
]);

/** 中文/常见别名 → 规范 id（仅限本地化输入；工具 schema 仍用英文 id）。 */
const ALIASES = Object.freeze({
  '大笑': 'laugh', '笑哭': 'laugh',
  '大哭': 'cry', '流泪': 'cry',
  '暴怒': 'rage', '生气': 'angry',
  '吓晕': 'faint', '晕倒': 'faint',
  '星星眼': 'star', '花痴': 'star',
  '委屈': 'aggrieved', '委屈巴巴': 'aggrieved',
  '无语': 'speechless', '黑线': 'speechless',
  '灵魂出窍': 'soul', '灵魂': 'soul',
});

/** 归一化语义 id（小写 + 去空白；中文别名转规范 id）。未知返回小写原串。 */
function normalizeExpressionId(input) {
  const raw = String(input === undefined || input === null ? '' : input).trim();
  if (!raw) return '';
  if (Object.prototype.hasOwnProperty.call(ALIASES, raw)) return ALIASES[raw];
  return raw.toLowerCase();
}

function isExaggerated(id) {
  return Object.prototype.hasOwnProperty.call(EXAGGERATED, String(id || '').toLowerCase());
}

function isKnownExpression(id) {
  return ALL_EXPRESSIONS.includes(String(id || '').toLowerCase());
}

/** 夸张 8 → 共用特效名；其余返回 ''。 */
function fxFor(id) {
  const key = String(id || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXAGGERATED, key) ? EXAGGERATED[key].fx : '';
}

/** 夸张 8 → 闪版基础表情语义；其余返回 ''。 */
function flashBaseFor(id) {
  const key = String(id || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXAGGERATED, key) ? EXAGGERATED[key].flashBase : '';
}

/** pro Live2D 表达式名（默认同名）。 */
function proExpressionFor(id) {
  const key = String(id || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXAGGERATED, key) ? EXAGGERATED[key].pro : key;
}

function labelFor(id) {
  const key = String(id || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXAGGERATED, key) ? EXAGGERATED[key].label : key;
}

module.exports = {
  LEGACY_EXPRESSIONS,
  EXAGGERATED,
  EXAGGERATED_IDS,
  ALL_EXPRESSIONS,
  ALIASES,
  normalizeExpressionId,
  isExaggerated,
  isKnownExpression,
  fxFor,
  flashBaseFor,
  proExpressionFor,
  labelFor,
};
