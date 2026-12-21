/**
 * P68-B1：气泡窗的几何纯逻辑（尺寸链 / 位置 / 尾巴 / 命中）。
 *
 * 背景：
 *   · 气泡窗比卡片大一圈（四周 BUBBLE_PAD=32，给投影留余量，见 bubble.css 注释）。
 *     透明窗默认 `setIgnoreMouseEvents(true,{forward:true})` 是整窗穿透；输入/回复时必须只在
 *     **卡片矩形**内接收点击，窗口透明边（尤其与角色窗重叠的那 22px）要继续穿透。
 *   · P68-B1（主人实测「对话气泡没有随字的多少变化大小，一直都很大，和角色的位置关系不自然」）：
 *     卡片尺寸改为 renderer 量真实 DOM（DIP）上报、main clamp 后落窗；位置改成**她头顶上方**，
 *     尾巴按她的头中心算水平偏移，指着她的头；上方放不下才翻到侧边。
 *
 * 这个文件只放纯函数（不 require electron、不读屏幕），main 与 node 门禁共用一份公式。
 * 坐标全用 Electron 的 DIP：`screen.getCursorScreenPoint()` 与 `BrowserWindow.getBounds()`
 * 同一坐标系，不需要额外换 DPI。
 */

const DEFAULT_BUBBLE_PAD = 32;
/** 输入卡的最小尺寸（再小就点不中/字被裁）。 */
const BUBBLE_MIN_SIZE = Object.freeze({ width: 220, height: 96 });
/** P68-B3b：回复卡的最小尺寸要跟着 15px 字走——一行 22.5px + 提示行/内边距 ≈ 63，
 *  下限给 60 就够；不再沿用输入的 96，否则一句话的回复会变成上下大留白的高卡片。
 *  宽度下限仍是 220（B1 防点不中），status 用下面的 120×36。 */
const BUBBLE_REPLY_MIN_SIZE = Object.freeze({ width: 220, height: 60 });
/** 状态胶囊是「头顶那句」，单行高度；不能按 96 撑成方块。 */
const BUBBLE_STATUS_MIN_SIZE = Object.freeze({ width: 120, height: 36 });
/** 卡片最大宽度（长回复到上限后内部滚动，不再横向变宽）。 */
const BUBBLE_MAX_WIDTH = 420;
/** 尺寸变化超过这个值才 setBounds（≤4px 不触发，防 1px 来回跳）。 */
const BUBBLE_RESIZE_THRESHOLD = 4;
/** 尾巴离卡片圆角至少留这么多，免得尾巴从圆角外飘出去。 */
const BUBBLE_TAIL_INSET = 28;
/** 卡片底边与头顶的间距。 */
const BUBBLE_HEAD_GAP = 10;
/** 她的头中心在角色窗高度上的比例（帧包头部约在 4%–40%，中心 ~22%）。 */
const BUBBLE_HEAD_CENTER_RY = 0.22;
/** 上方判定余量：上方空间 ≥ 卡片高 + gap(10) + slack(6) = 卡片高 + 16。 */
const BUBBLE_FIT_SLACK = 6;

function toNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizeRect(rect) {
  const source = rect && typeof rect === 'object' ? rect : {};
  return {
    x: toNumber(source.x, 0),
    y: toNumber(source.y, 0),
    width: Math.max(0, toNumber(source.width, 0)),
    height: Math.max(0, toNumber(source.height, 0)),
  };
}

/** 卡片矩形 = 窗口 bounds 四边各内缩 pad（pad 过大时退化为 0×0）。 */
function bubbleCardRect(bounds, pad = DEFAULT_BUBBLE_PAD) {
  const source = bounds && typeof bounds === 'object' ? bounds : {};
  const inset = Math.max(0, toNumber(pad, DEFAULT_BUBBLE_PAD));
  const width = Math.max(0, toNumber(source.width, 0) - inset * 2);
  const height = Math.max(0, toNumber(source.height, 0) - inset * 2);
  return {
    x: toNumber(source.x, 0) + inset,
    y: toNumber(source.y, 0) + inset,
    width,
    height,
  };
}

/**
 * 可见卡片矩形：窗口左上 + pad，**尺寸用落窗的卡片尺寸**（不从窗口反推）。
 * P68-B1：Windows 在非整数 DPI（本机 175%）下会把离屏窗多给 1–4 DIP（R1 §2.3 已记录），
 * 若用 bounds-32 反推，命中矩形会比可见卡片大一圈 → 那圈透明像素会吞点击。
 */
function bubbleCardRectFor(bounds, card, pad = DEFAULT_BUBBLE_PAD) {
  const source = bounds && typeof bounds === 'object' ? bounds : {};
  const size = card && typeof card === 'object' ? card : {};
  const inset = Math.max(0, toNumber(pad, DEFAULT_BUBBLE_PAD));
  const width = Math.max(0, toNumber(size.width, 0));
  const height = Math.max(0, toNumber(size.height, 0));
  if (width > 0 && height > 0) {
    return {
      x: toNumber(source.x, 0) + inset,
      y: toNumber(source.y, 0) + inset,
      width,
      height,
    };
  }
  return bubbleCardRect(bounds, pad);
}

/**
 * 光标是否应当穿透气泡窗。
 * - 卡片内（左/上闭、右/下开，和 DOM 命中语义一致）→ false（不穿透，接收点击）；
 * - 卡片外、透明边、窗口外、坐标非法 → true（穿透）；
 * - 卡片退化（pad ≥ 窗口一半）→ true（宁可不挡桌面）。
 * card 可传显式卡片尺寸（推荐：窗口在非整数 DPI 上可能被多给 1–4 DIP）。
 */
function bubbleShouldPassThrough(cursor, bounds, pad = DEFAULT_BUBBLE_PAD, card = null) {
  const point = cursor && typeof cursor === 'object' ? cursor : {};
  const x = Number(point.x);
  const y = Number(point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return true;
  const rect = card ? bubbleCardRectFor(bounds, card, pad) : bubbleCardRect(bounds, pad);
  if (rect.width <= 0 || rect.height <= 0) return true;
  const inside = x >= rect.x && x < rect.x + rect.width
    && y >= rect.y && y < rect.y + rect.height;
  return !inside;
}

/** 窗口尺寸 = 卡片 + 四边 pad（卡片之外只有投影余量，不额外留白）。 */
function bubbleWindowForCard(card, pad = DEFAULT_BUBBLE_PAD) {
  const source = card && typeof card === 'object' ? card : {};
  const inset = Math.max(0, toNumber(pad, DEFAULT_BUBBLE_PAD));
  const width = Math.max(0, toNumber(source.width, 0));
  const height = Math.max(0, toNumber(source.height, 0));
  return {
    width: Math.round(width + inset * 2),
    height: Math.round(height + inset * 2),
  };
}

/** 某个视图允许的卡片尺寸范围（工作区太小就按工作区收，绝不比屏幕还大）。
 *  min：status 120×36 / reply 220×60（扁胶囊）/ input 220×96。 */
function bubbleCardLimits(area, view = 'reply') {
  const source = area && typeof area === 'object' ? area : {};
  const areaWidth = Math.max(0, toNumber(source.width, 0));
  const areaHeight = Math.max(0, toNumber(source.height, 0));
  const key = String(view) === 'status' ? 'status' : (String(view) === 'reply' ? 'reply' : 'input');
  const min = key === 'status' ? BUBBLE_STATUS_MIN_SIZE : (key === 'reply' ? BUBBLE_REPLY_MIN_SIZE : BUBBLE_MIN_SIZE);
  return {
    minWidth: min.width,
    minHeight: min.height,
    maxWidth: Math.max(min.width, Math.min(BUBBLE_MAX_WIDTH, areaWidth - DEFAULT_BUBBLE_PAD * 2)),
    maxHeight: Math.max(min.height, areaHeight - DEFAULT_BUBBLE_PAD * 2),
  };
}

/** renderer 上报的内容尺寸 → 合法卡片尺寸（reply 220×60、input 220×96；status 单行 120×36；
 *  max 420×（工作区高-64））。 */
function clampBubbleCardSize(size, area, view = 'reply') {
  const source = size && typeof size === 'object' ? size : {};
  const limits = bubbleCardLimits(area, view);
  const width = Math.round(Math.max(limits.minWidth, Math.min(toNumber(source.width, limits.minWidth), limits.maxWidth)));
  const height = Math.round(Math.max(limits.minHeight, Math.min(toNumber(source.height, limits.minHeight), limits.maxHeight)));
  return { width, height };
}

/** 变化是否已经大到值得 setBounds（超过阈值 >4px 才算；含宽或高任一维）。 */
function bubbleSizeChanged(current, next, threshold = BUBBLE_RESIZE_THRESHOLD) {
  const from = current && typeof current === 'object' ? current : {};
  const to = next && typeof next === 'object' ? next : {};
  const limit = Math.max(0, toNumber(threshold, BUBBLE_RESIZE_THRESHOLD));
  return Math.abs(toNumber(to.width, 0) - toNumber(from.width, 0)) > limit
    || Math.abs(toNumber(to.height, 0) - toNumber(from.height, 0)) > limit;
}

/** 尾巴沿卡片边（bottom=水平；left/right=竖直）的位置：夹在 [28, span-28]，短边取中。 */
function clampTailOffset(value, span) {
  const length = Math.max(0, toNumber(span, 0));
  const raw = toNumber(value, length / 2);
  const low = Math.min(BUBBLE_TAIL_INSET, length / 2);
  const high = Math.max(length - BUBBLE_TAIL_INSET, length / 2);
  return Math.round(Math.min(Math.max(raw, low), high));
}

/**
 * 卡片落点（不是窗口落点）：返回卡片左上角、窗口矩形、尾巴朝向/偏移。
 * - 人形：卡片在她头顶上方，水平以头中心对齐；上方空间 < 卡片高 + 16 → 翻到右侧/左侧
 *   （竖直贴着她的脸 = 头中心 - 卡片高/2，再夹进工作区）；两侧都放不下 → 回到上方（夹进工作区）。
 * - 鲸鱼：沿用旧规则——正上方；放不下放它下方。
 * - 尾巴：bottom 放置贴在卡片下边，偏移 = clamp(头中心X - 卡片X, 28, 宽-28)；
 *   卡片在她右侧 → anchor='left'（尾巴在卡片左边、指左），偏移按她的头中心 Y 算。
 */
function placeBubbleCard(input = {}) {
  const character = normalizeRect(input.character);
  const area = normalizeRect(input.area);
  const form = input.form === 'whale' ? 'whale' : 'human';
  const pad = Math.max(0, toNumber(input.pad, DEFAULT_BUBBLE_PAD));
  const gap = Math.max(0, toNumber(input.gap, BUBBLE_HEAD_GAP));
  const cardWidth = Math.max(0, Math.round(toNumber(input.card && input.card.width, 0)));
  const cardHeight = Math.max(0, Math.round(toNumber(input.card && input.card.height, 0)));

  const headCenterX = character.x + character.width / 2;
  const headCenterY = character.y + character.height * BUBBLE_HEAD_CENTER_RY;
  const maxX = area.x + area.width - cardWidth;
  const maxY = area.y + area.height - cardHeight;
  const clampX = (value) => (maxX < area.x ? area.x : Math.min(Math.max(value, area.x), maxX));
  const clampY = (value) => (maxY < area.y ? area.y : Math.min(Math.max(value, area.y), maxY));

  const aboveY = Math.round(character.y - gap - cardHeight);
  const spaceAbove = character.y - area.y;
  const fitsAbove = spaceAbove >= cardHeight + gap + BUBBLE_FIT_SLACK;

  let cardX;
  let cardY;
  let anchor = 'bottom';
  let above = false;
  let fitsAboveFinal = false;

  if (form === 'whale') {
    cardX = Math.round(headCenterX - cardWidth / 2);
    cardY = aboveY;
    if (cardY < area.y) cardY = Math.round(character.y + character.height + gap);
    above = cardY < character.y;
    fitsAboveFinal = above;
  } else if (fitsAbove) {
    cardX = Math.round(headCenterX - cardWidth / 2);
    cardY = aboveY;
    above = true;
    fitsAboveFinal = true;
  } else {
    const rightX = Math.round(character.x + character.width + gap);
    const leftX = Math.round(character.x - gap - cardWidth);
    const areaRight = area.x + area.width;
    if (rightX + cardWidth <= areaRight) {
      cardX = rightX;
      anchor = 'left';
    } else if (leftX >= area.x) {
      cardX = leftX;
      anchor = 'right';
    } else {
      // 两侧都放不下：优先回到上方（位置夹进工作区，允许压到头顶一点）。
      cardX = Math.round(headCenterX - cardWidth / 2);
      anchor = 'bottom';
      above = true;
    }
    cardY = anchor === 'bottom' ? aboveY : Math.round(headCenterY - cardHeight / 2);
  }

  cardX = clampX(cardX);
  cardY = clampY(cardY);

  const tailSpan = anchor === 'bottom' ? cardWidth : cardHeight;
  const tailOffset = clampTailOffset(anchor === 'bottom' ? headCenterX - cardX : headCenterY - cardY, tailSpan);
  const windowSize = bubbleWindowForCard({ width: cardWidth, height: cardHeight }, pad);

  return {
    form,
    cardX,
    cardY,
    cardWidth,
    cardHeight,
    windowX: cardX - pad,
    windowY: cardY - pad,
    windowWidth: windowSize.width,
    windowHeight: windowSize.height,
    anchor,
    side: anchor === 'left' ? 'right' : (anchor === 'right' ? 'left' : 'right'),
    above,
    fitsAbove: fitsAboveFinal,
    tailOffset,
    headCenterX: Math.round(headCenterX),
    headCenterY: Math.round(headCenterY),
  };
}

module.exports = {
  DEFAULT_BUBBLE_PAD,
  BUBBLE_MIN_SIZE,
  BUBBLE_REPLY_MIN_SIZE,
  BUBBLE_STATUS_MIN_SIZE,
  BUBBLE_MAX_WIDTH,
  BUBBLE_RESIZE_THRESHOLD,
  BUBBLE_TAIL_INSET,
  BUBBLE_HEAD_GAP,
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
};
