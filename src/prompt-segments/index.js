/**
 * @file src/prompt-segments/index.js
 * @role 100 段提示词定义按原顺序汇总（P62-R4 只搬不改）。
 * @exports PROMPT_SEGMENTS
 * @depends ./global.js ./main.js ./qq.js ./bili.js ./work.js ./paint.js ./spine.js ./wechat.js ./game.js
 * @note 顺序必须与拆分前 prompt-modules.js 完全一致；scripts/test-prompt-segments.mjs 有等价快照。
 */
import { globalSegments } from './global.js';
import { mainSegments } from './main.js';
import { qqSegments } from './qq.js';
import { biliSegments } from './bili.js';
import { workSegments } from './work.js';
import { paintSegments } from './paint.js';
import { spineSegments } from './spine.js';
import { wechatSegments } from './wechat.js';
import { gameSegments } from './game.js';

export const PROMPT_SEGMENTS = Object.freeze([
  ...globalSegments,
  ...mainSegments,
  ...qqSegments,
  ...biliSegments,
  ...workSegments,
  ...paintSegments,
  ...spineSegments,
  // P73-S2：第六面（微信）段追加在末尾，既有 100 段顺序不变。
  ...wechatSegments,
  // P80-S6：第七面（游戏）段追加在末尾，既有 118 段顺序不变。
  ...gameSegments,
]);
