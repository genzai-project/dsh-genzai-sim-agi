#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-pet-bubble-fit.mjs —— P68-B1：气泡「按内容自适应 + 头顶上方 + 尾巴指她的头」纯逻辑门禁。
 *
 * 背景（主人 2026-12-13 实测）：对话气泡不随字的多少变化大小、一直都很大，和角色的位置关系
 * 不自然。拍板方向 A：气泡在她**头顶上方**（漫画对白框），尾巴朝下**指着她的头**；上方空间
 * 不够自动翻到侧边。
 *
 * 覆盖（全部走 `pet-app/src/bubble-hit.js` 的纯函数，不起 Electron）：
 *   1. 尺寸链：内容尺寸 → 窗口尺寸 → 命中矩形，三者误差 ≤1px；
 *   2. clamp：极小/极大内容、窄工作区、status 单行都被夹进合法范围；
 *   3. 变化 ≤4px 不触发 resize（>4px 才）；
 *   4. 位置：她左/中/右三种位置 + 工作区夹取；上方放不下翻侧边；两侧都放不下回上方；
 *      鲸鱼沿用旧规则（正上方，放不下放下方）；
 *   5. 尾巴：tailOffset = clamp(头中心 - 卡片边, 28, 边长-28)，三种朝向 + 边界；
 *   6. 命中不退化：窗口内缩 32 后必须正好等于卡片，卡片外 1px/透明边穿透。
 *
 * 运行：node scripts/test-pet-bubble-fit.mjs
 */
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
const bubble = require(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'bubble-hit.js'));

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const same = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(a === b, label, `实际 ${a}，期望 ${b}`);
};
const near = (actual, expected, tolerance, label) => {
  ok(Math.abs(Number(actual) - Number(expected)) <= tolerance, label,
    `实际 ${actual}，期望 ${expected} ±${tolerance}`);
};

const {
  DEFAULT_BUBBLE_PAD,
  BUBBLE_MIN_SIZE,
  BUBBLE_REPLY_MIN_SIZE,
  BUBBLE_STATUS_MIN_SIZE,
  BUBBLE_MAX_WIDTH,
  BUBBLE_RESIZE_THRESHOLD,
  BUBBLE_HEAD_CENTER_RY,
  bubbleCardRect,
  bubbleCardRectFor,
  bubbleShouldPassThrough,
  bubbleWindowForCard,
  bubbleCardLimits,
  clampBubbleCardSize,
  bubbleSizeChanged,
  clampTailOffset,
  placeBubbleCard,
} = bubble;

const AREA = { x: 0, y: 0, width: 1920, height: 1040 };
const CHARACTER = { x: 1000, y: 500, width: 300, height: 340 };

// ── 0. 契约：常量与导出 ─────────────────────────────────────────────────
console.log('## 0. 契约（常量/导出）');
ok(DEFAULT_BUBBLE_PAD === 32, `投影余量仍是 32px（实际 ${DEFAULT_BUBBLE_PAD}）`);
ok(BUBBLE_MIN_SIZE.width === 220 && BUBBLE_MIN_SIZE.height === 96, '输入卡最小 220×96（不影响 162px 的自然高）');
ok(BUBBLE_REPLY_MIN_SIZE.width === 220 && BUBBLE_REPLY_MIN_SIZE.height === 60,
  'P68-B3b：回复卡最小 220×60（一句话是扁胶囊，不再是 96 高）');
ok(BUBBLE_STATUS_MIN_SIZE.width === 120 && BUBBLE_STATUS_MIN_SIZE.height === 36, '状态胶囊最小 120×36（单行）');
ok(BUBBLE_MAX_WIDTH === 420, '卡片最大宽 420');
ok(BUBBLE_RESIZE_THRESHOLD === 4, '尺寸防抖阈值 = 4px');
ok(BUBBLE_HEAD_CENTER_RY > 0.1 && BUBBLE_HEAD_CENTER_RY < 0.4, `头中心比例在头部范围内（${BUBBLE_HEAD_CENTER_RY}）`);
for (const name of ['bubbleWindowForCard', 'bubbleCardLimits', 'clampBubbleCardSize', 'bubbleSizeChanged', 'clampTailOffset', 'placeBubbleCard']) {
  ok(typeof bubble[name] === 'function', `导出 ${name}`);
}
ok(typeof bubble.BUBBLE_REPLY_MIN_SIZE === 'object', '导出 BUBBLE_REPLY_MIN_SIZE');

// ── 1. 尺寸链：内容尺寸 → 窗口尺寸 → 命中矩形 ──────────────────────────
console.log('\n## 1. 尺寸链（三态视图）');
const VIEW_CARDS = [
  ['input 一行（矮卡）', { width: 340, height: 146 }, { width: 404, height: 210 }],
  ['reply 短句（小卡）', { width: 220, height: 105 }, { width: 284, height: 169 }],
  ['status 单行（小云朵）', { width: 180, height: 36 }, { width: 244, height: 100 }],
];
for (const [label, card, expectedWindow] of VIEW_CARDS) {
  same(bubbleWindowForCard(card), expectedWindow, `${label}：窗口 = 卡片 + 2×32`);
  const bounds = { x: 700, y: 400, ...expectedWindow };
  const rect = bubbleCardRect(bounds, DEFAULT_BUBBLE_PAD);
  near(rect.width, card.width, 1, `${label}：命中矩形宽 = 卡片宽`);
  near(rect.height, card.height, 1, `${label}：命中矩形高 = 卡片高`);
  ok(rect.x === bounds.x + 32 && rect.y === bounds.y + 32, `${label}：命中矩形 = 窗口内缩 32`);
}
// 同一组卡片尺寸全走 clamp 后仍然不变（合法输入不被改）
for (const [, card] of VIEW_CARDS) {
  const view = card.height <= 40 ? 'status' : 'reply';
  same(clampBubbleCardSize(card, AREA, view), card, `合法尺寸原样保留（${card.width}×${card.height}，${view}）`);
}

// ── 2. clamp：极小/极大/窄工作区/status ─────────────────────────────────
console.log('\n## 2. clamp（极小/极大/窄屏/status）');
same(clampBubbleCardSize({ width: 1, height: 1 }, AREA, 'reply'), { width: 220, height: 60 },
  '极小内容 → reply 220×60（扁胶囊，不低于一行）');
same(clampBubbleCardSize({ width: 1, height: 1 }, AREA, 'input'), { width: 220, height: 96 },
  '输入卡下限不变（220×96）');
same(clampBubbleCardSize({ width: 5000, height: 5000 }, AREA, 'reply'), { width: 420, height: 976 },
  '极大内容 → 420×（工作区高-64=976）');
same(clampBubbleCardSize({ width: 1, height: 1 }, AREA, 'status'), { width: 120, height: 36 },
  'status 极小 → 120×36（单行，不撑成方块）');
same(clampBubbleCardSize({ width: 9999, height: 9999 }, AREA, 'status'), { width: 420, height: 976 },
  'status 极大 → 也受 420 宽 / 工作区高约束');
same(clampBubbleCardSize({ width: 5000, height: 5000 }, { x: 0, y: 0, width: 240, height: 300 }, 'reply'),
  { width: 220, height: 236 }, '窄工作区：宽收到下限 220，高 = 300-64');
same(clampBubbleCardSize({ width: 123.6, height: 88.4 }, AREA, 'reply'), { width: 220, height: 88 },
  '小数尺寸取整后仍夹在 [220×60] ～ [420×976]（88 合法）');
same(clampBubbleCardSize({ width: 'x', height: null }, AREA, 'reply'), { width: 220, height: 60 },
  '非法尺寸 → 走下限，不产生 NaN');
const limits = bubbleCardLimits(AREA, 'reply');
ok(limits.minWidth === 220 && limits.minHeight === 60 && limits.maxWidth === 420 && limits.maxHeight === 976,
  'P68-B3b：limits reply = 220×60 ～ 420×976');
const inputLimits = bubbleCardLimits(AREA, 'input');
ok(inputLimits.minWidth === 220 && inputLimits.minHeight === 96, 'P68-B3b：limits input 仍是 220×96');

// ── 3. 防抖：≤4px 不 resize ────────────────────────────────────────────
console.log('\n## 3. 防抖（≤4px 不触发 resize）');
const baseCard = { width: 340, height: 146 };
ok(bubbleSizeChanged(baseCard, { width: 343, height: 149 }) === false, '+3/+3px → 不 resize');
ok(bubbleSizeChanged(baseCard, { width: 344, height: 150 }) === false, '+4/+4px（等于阈值）→ 不 resize');
ok(bubbleSizeChanged(baseCard, { width: 345, height: 146 }) === true, '+5px 宽 → resize');
ok(bubbleSizeChanged(baseCard, { width: 340, height: 151 }) === true, '+5px 高 → resize');
ok(bubbleSizeChanged(baseCard, { width: 336, height: 142 }) === false, '-4px → 不 resize');
ok(bubbleSizeChanged(null, baseCard) === true, '没有旧尺寸 → 首次必须 resize');
ok(bubbleSizeChanged({ width: Number.NaN, height: Number.NaN }, { width: 0, height: 0 }) === false,
  '非法旧尺寸按 0 处理，不因 NaN 反复 resize');

// ── 4. 位置：头顶上方 / 翻侧边 / 夹取 ──────────────────────────────────
console.log('\n## 4. 位置（人形：头顶上方；放不下翻侧边）');
const card200 = { width: 200, height: 100 };
const above = placeBubbleCard({ character: CHARACTER, card: card200, area: AREA });
same({ cardX: above.cardX, cardY: above.cardY }, { cardX: 1050, cardY: 390 },
  '她在中部：卡片水平以头中心（1150）对齐、底边 = 头顶 500 - 10');
ok(above.anchor === 'bottom' && above.above === true && above.fitsAbove === true,
  '上方放置：tailAnchor=bottom / above=true');
same({ x: above.windowX, y: above.windowY, width: above.windowWidth, height: above.windowHeight },
  { x: 1018, y: 358, width: 264, height: 164 }, '窗口 = 卡片位置 - 32，尺寸 = 卡片 + 64');
// 上方刚好够 / 差 1px：阈值 = 卡片高 + 16
const exactFit = placeBubbleCard({ character: { x: 1000, y: 116, width: 300, height: 340 }, card: card200, area: AREA });
ok(exactFit.above === true && exactFit.cardY === 6, '上方空间 = 卡片高+16（刚好）→ 仍在上方');
const oneShort = placeBubbleCard({ character: { x: 1000, y: 115, width: 300, height: 340 }, card: card200, area: AREA });
ok(oneShort.anchor === 'left' && oneShort.cardX === 1310, '上方空间差 1px → 翻到右侧（卡片在她右边 10px）');
same({ anchor: oneShort.anchor, side: oneShort.side, cardY: oneShort.cardY }, { anchor: 'left', side: 'right', cardY: 140 },
  '侧边：卡片竖直贴着她的脸（头中心 189.8 - 卡片高/2 ≈ 140）');
// 她贴左沿：卡片被夹进工作区
const leftEdge = placeBubbleCard({ character: { x: 0, y: 500, width: 300, height: 340 }, card: card200, area: AREA });
ok(leftEdge.cardX === 50 && leftEdge.tailOffset === 100,
  '她贴左沿：卡片仍在（头中心 150 - 100 = 50），尾巴偏移 = 头中心 - 卡片X');
const farLeft = placeBubbleCard({ character: { x: -140, y: 500, width: 300, height: 340 }, card: card200, area: AREA });
ok(farLeft.cardX === 0 && farLeft.tailOffset === 28,
  '头中心跑到工作区外（10）→ 卡片夹到 0，尾巴夹到下限 28（不飘出圆角）');
// 她贴右沿：卡片夹进工作区
const farRight = placeBubbleCard({ character: { x: 1900, y: 500, width: 300, height: 340 }, card: card200, area: AREA });
ok(farRight.cardX === 1720 && farRight.tailOffset === 172,
  '头中心超出右沿（2050）→ 卡片夹到 1720，尾巴夹到上限（200-28=172）');
// 右侧放不下 → 左侧
const flipLeft = placeBubbleCard({
  character: { x: 1400, y: 90, width: 300, height: 340 },
  card: { width: 300, height: 100 }, area: AREA,
});
same({ anchor: flipLeft.anchor, side: flipLeft.side, cardX: flipLeft.cardX }, { anchor: 'right', side: 'left', cardX: 1090 },
  '右侧放不下 → 卡片放左侧，尾巴在卡片右边（anchor=right/side=left）');
// 两侧都放不下 → 优先上方（夹进工作区）
const bothSides = placeBubbleCard({
  character: { x: 100, y: 90, width: 300, height: 340 },
  card: { width: 400, height: 100 }, area: { x: 0, y: 0, width: 500, height: 600 },
});
ok(bothSides.anchor === 'bottom' && bothSides.above === true && bothSides.cardY === 0 && bothSides.cardX === 50,
  '两侧都放不下 → 回到上方并夹进工作区（不压出屏幕）');
// 鲸鱼：正上方；放不下放下方
const whale = placeBubbleCard({ character: { x: 800, y: 900, width: 96, height: 80 }, card: card200, area: AREA, form: 'whale' });
same({ cardX: whale.cardX, cardY: whale.cardY, anchor: whale.anchor }, { cardX: 748, cardY: 790, anchor: 'bottom' },
  '鲸鱼：卡片在它正上方（旧规则保留）');
const whaleLow = placeBubbleCard({ character: { x: 800, y: 50, width: 96, height: 80 }, card: card200, area: AREA, form: 'whale' });
ok(whaleLow.cardY === 140 && whaleLow.above === false, '鲸鱼上方放不下 → 放它下方（旧规则保留）');

// ── 5. 尾巴：指向她的头 + clamp ────────────────────────────────────────
console.log('\n## 5. 尾巴（按头中心算 + clamp）');
ok(above.tailOffset === 100, '上方放置：tailOffset = 头中心 1150 - 卡片X 1050 = 100');
// 侧边高卡被工作区上沿夹住 → 尾巴跟着头中心上移（不是永远卡片正中）
const tallSide = placeBubbleCard({
  character: { x: 1000, y: 90, width: 300, height: 340 },
  card: { width: 200, height: 400 }, area: AREA,
});
ok(tallSide.anchor === 'left' && tallSide.cardY === 0 && tallSide.tailOffset === 165,
  '侧边高卡夹到工作区上沿：尾巴按头中心 Y 算（165，不是卡片正中 200）');
const headLeft = placeBubbleCard({ character: { x: 900, y: 500, width: 300, height: 340 }, card: card200, area: AREA });
ok(headLeft.tailOffset === 100 && headLeft.cardX === 950,
  '上方放置：卡片以头中心对齐时尾巴落在卡片正中（100）');
same(clampTailOffset(-50, 200), 28, 'tailOffset 下限 = 28');
same(clampTailOffset(500, 200), 172, 'tailOffset 上限 = 边长 - 28');
same(clampTailOffset(10, 36), 18, '短边（36）→ 取中 18，不越界');
same(clampTailOffset(Number.NaN, 200), 100, '非法偏移 → 取中');
ok(clampTailOffset(50, 100) === 50, '短边 100 内合法值原样保留（50）');
ok(oneShort.tailOffset >= 28 && oneShort.tailOffset <= 100 - 28, '侧边尾巴偏移落在 [28, 高-28]');
ok(flipLeft.tailOffset >= 28 && flipLeft.tailOffset <= 100 - 28, '左侧放置尾巴偏移也在 [28, 高-28]');

// ── 6. 命中不退化：窗口内缩 32 正好等于可见卡片 ────────────────────────
console.log('\n## 6. 命中不退化（窗口 == 卡片 + 投影余量）');
ok(typeof bubbleCardRectFor === 'function', '导出 bubbleCardRectFor（按卡片尺寸算命中矩形）');
// 非整数 DPI：Windows 把窗口多给 2 DIP（R1 §2.3 实测 175% 会 +1–4），
// 命中矩形必须按卡片尺寸算，不能 bounds-32 反推，否则多出的透明边会吞点击。
const dpiWindow = { x: 1000, y: 600, width: 406, height: 228 };
const dpiCard = { width: 340, height: 162 };
same(bubbleCardRectFor(dpiWindow, dpiCard, 32), { x: 1032, y: 632, width: 340, height: 162 },
  '窗口被多给 2 DIP：命中矩形仍 = 可见卡片 340×162');
ok(bubbleShouldPassThrough({ x: 1032 + 340, y: 700 }, dpiWindow, 32, dpiCard) === true,
  '多出来的透明边（x=卡片右沿）→ 穿透（不吞点击）');
ok(bubbleShouldPassThrough({ x: 1032 + 340, y: 700 }, dpiWindow, 32) === false,
  '对照：bounds-32 反推会把卡片右沿外 1px 当可点（这正是要避免的）');
same(bubbleCardRectFor(dpiWindow, { width: 0, height: 0 }, 32), bubbleCardRect(dpiWindow, 32),
  '没给卡片尺寸时回落到 bounds-32（兼容旧调用）');
for (const [label, character] of [
  ['上方', CHARACTER],
  ['右侧', { x: 1000, y: 90, width: 300, height: 340 }],
  ['左沿', { x: 0, y: 500, width: 300, height: 340 }],
  ['右沿', { x: 1900, y: 500, width: 300, height: 340 }],
]) {
  const placed = placeBubbleCard({ character, card: card200, area: AREA });
  const bounds = { x: placed.windowX, y: placed.windowY, width: placed.windowWidth, height: placed.windowHeight };
  const rect = bubbleCardRect(bounds, DEFAULT_BUBBLE_PAD);
  same({ x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    { x: placed.cardX, y: placed.cardY, width: 200, height: 100 },
    `${label}：命中矩形 = 可见卡片（误差 0）`);
  const center = { x: placed.cardX + 100, y: placed.cardY + 50 };
  ok(bubbleShouldPassThrough(center, bounds, DEFAULT_BUBBLE_PAD) === false, `${label}：卡片中心可点`);
  ok(bubbleShouldPassThrough({ x: placed.cardX + 200, y: center.y }, bounds, DEFAULT_BUBBLE_PAD) === true,
    `${label}：卡片右沿外 1px 穿透`);
  ok(bubbleShouldPassThrough({ x: bounds.x + 8, y: bounds.y + 8 }, bounds, DEFAULT_BUBBLE_PAD) === true,
    `${label}：窗口透明角（投影余量）穿透`);
}

// ── 7. 渲染层契约（三种尾巴朝向 + 卡片尺寸跟内容）──────────────────────
console.log('\n## 7. 渲染层契约（bubble.css/html）');
{
  const RENDERER = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'renderer');
  const css = fs.readFileSync(path.join(RENDERER, 'bubble.css'), 'utf8');
  const html = fs.readFileSync(path.join(RENDERER, 'bubble.html'), 'utf8');
  ok(/--bb-tail-offset:\s*24px/.test(css), '尾巴偏移走 --bb-tail-offset（不再写死 left:24px）');
  ok(/#bubble-tail\s*\{[^}]*left:\s*var\(--bb-tail-offset/.test(css), '尾巴默认位置读 --bb-tail-offset');
  ok(/\[data-tail="bottom"\]\s*#bubble-tail\s*\{[^}]*bottom:\s*-16px/.test(css),
    'data-tail=bottom：尾巴在卡片下边朝下（头顶上方放置）');
  ok(/\[data-tail="left"\]\s*#bubble-tail\s*\{[^}]*rotate\(90deg\)/.test(css),
    'data-tail=left：尾巴贴卡片左沿朝左（卡片在她右侧）');
  ok(/\[data-tail="right"\]\s*#bubble-tail\s*\{[^}]*scaleX\(-1\)\s*rotate\(90deg\)/.test(css),
    'data-tail=right：尾巴贴卡片右沿朝右（卡片在她左侧）');
  ok(/data-tail="bottom"/.test(html), 'bubble.html 预置 data-tail="bottom"（缺字段不白屏）');
  // P71-S12：S9 把电脑任务提示拼进占位符后，空输入被撑成两行（59px，输入框一直带滚动条）。
  // 占位提示缩回一行，完整说明放 title；S9 的「电脑任务：…」/「/电脑 …」两前缀仍可见、仍在 HTML 里。
  ok(/id="chat-input"[^>]*placeholder="Enter 发送 · 电脑任务：… 或 \/电脑 …"/.test(html),
    '输入框占位提示保持单行（电脑任务/电脑两个前缀仍在，空输入 38px 不滚动）');
  ok(/id="chat-input"[^>]*title="[^"]*「电脑任务：…」或「\/电脑 …」/.test(html),
    'title 保留完整任务前缀说明（Shift+Enter 与电脑任务提示）');
  ok(/--bb-reply-max-height:\s*300px/.test(css), '长回复上限 300px（内部滚动）');
  ok(/#bubble\[data-view="reply"\][^}]*width:\s*max-content/.test(css),
    '回复卡宽度 max-content（短句窄、长句到上限）');
  ok(/#bubble\[data-view="input"\][^}]*width:\s*var\(--bb-input-width\)/.test(css),
    '输入卡宽度固定（输入框要够打字）');
  ok(/#bubble\[data-view="status"\][^}]*min-width:\s*var\(--bb-status-min-width\)/.test(css),
    '状态胶囊有最小宽（不会被挤没）');
}

// ── 8. P68-B3 字号契约（漫画感放大 + 不折行/不溢出）────────────────────
console.log('\n## 8. P68-B3 字号/行高/溢出契约（bubble.css）');
{
  const RENDERER = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'renderer');
  const css = fs.readFileSync(path.join(RENDERER, 'bubble.css'), 'utf8');
  // 8.1 正文字号/行高 + 回复卡上限
  ok(/--bb-reply-max-width:\s*380px/.test(css), '回复卡上限 368→380px（放大字后仍留出边距）');
  ok(/#chat-reply\s*\{[^}]*font-size:\s*15px[^}]*line-height:\s*1\.5/.test(css),
    '#chat-reply 正文 15px / 1.5（漫画字号）');
  ok(/#chat-reply\s*\{[^}]*white-space:\s*pre-wrap[^}]*word-break:\s*break-word/.test(css),
    '#chat-reply 保留 pre-wrap + break-word（长英文/URL/emoji 不横向溢出）');
  ok(/#chat-reply\s*\{[^}]*max-height:\s*var\(--bb-reply-max-height\)/.test(css),
    '#chat-reply 仍受 300px 内部滚动上限约束（长句不撑破卡片）');
  // 8.2 头顶状态：14px / 1.45、单行 ellipsis
  ok(/#bubble\[data-view="status"\] #chat-reply\s*\{[^}]*font-size:\s*14px[^}]*line-height:\s*1\.45/.test(css),
    'status 头顶那句 14px / 1.45');
  ok(/#bubble\[data-view="status"\] #chat-reply\s*\{[^}]*display:\s*block/.test(css),
    'status #chat-reply 改 block（flex 容器上 text-overflow 不生效）');
  ok(/#bubble\[data-view="status"\] #chat-reply\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/.test(css),
    'status 单行 nowrap + ellipsis（14px 不折第二行，超 max-width 省略）');
  // 8.3 输入：15px / 1.5 装进 38px 胶囊（上下内边距 6px → 23px 内容够 22.5px 行高）
  ok(/#chat-input\s*\{[^}]*height:\s*38px[^}]*min-height:\s*38px[^}]*max-height:\s*120px/.test(css),
    '输入胶囊仍 38px 起、120px 上限');
  ok(/#chat-input\s*\{[^}]*padding:\s*6px 16px/.test(css),
    '输入胶囊上下内边距 7→6px（给 22.5px 行高让出 23px 内容高）');
  ok(/#chat-input\s*\{[^}]*font-size:\s*15px[^}]*line-height:\s*1\.5/.test(css),
    '输入 15px / 1.5（一行装进 38px，且与正文同字号）');
  ok(!/#chat-input\s*\{[^}]*line-height:\s*20px/.test(css), '输入框不再留 20px 死行高');
  // 8.4 标题/计数/提示/历史/底栏按钮
  ok(/#bubble-title\s*\{[^}]*font-size:\s*13\.5px/.test(css), '输入窗标题 13.5px');
  ok(/#chat-count\s*\{[^}]*font-size:\s*11\.5px/.test(css), '计数 11.5px');
  ok(/#chat-notice\s*\{[^}]*font-size:\s*11\.5px/.test(css), '提示 11.5px');
  ok(/#chat-history\s*\{[^}]*font-size:\s*11px/.test(css), '「上次」11px');
  ok(/#bubble-foot button\s*\{[^}]*font-size:\s*13\.5px/.test(css), '底栏按钮 13.5px（不靠 font 简写回落 12px）');
  ok(/#chat-continue\s*\{[^}]*font:/m.test(css) === false, '#chat-continue 不再用 font 简写把字号压回 12px');
  // 8.5 对比度：正文色/底色 token 没动（#2C4A63 on #FBFDFF = 9.09:1）
  const tokens = fs.readFileSync(path.join(RENDERER, 'theme-tokens.css'), 'utf8');
  ok(/--gz-ink:\s*#2C4A63/i.test(tokens) && /--gz-surface:\s*#FBFDFF/i.test(tokens),
    '正文/底色 token 未改（#2C4A63 on #FBFDFF = 9.09:1 ≥ 7:1）');
}

if (failures === 0) console.log('\n✅ test-pet-bubble-fit 通过');
else console.error(`\n❌ test-pet-bubble-fit 失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
