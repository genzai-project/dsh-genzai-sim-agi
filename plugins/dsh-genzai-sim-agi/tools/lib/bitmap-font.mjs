/**
 * @file bitmap-font.mjs
 * @role 分镜图上烧编号用的内置 5×7 点阵字形：0–9、`:`、`-`、空格；零依赖、纯函数、整像素绘制。
 * @exports GLYPH_W, GLYPH_H, GLYPH_GAP, GLYPHS, glyph, glyphAdvance, textWidth, textHeight,
 *          fillRect, drawText, drawTextOutlined, BADGE_FG, BADGE_OUTLINE
 * @note 为什么不用 ffmpeg drawtext：要字体文件 + fontconfig + 平台相关的路径转义，换台机器就炸；
 *       而分镜图只需要数字和 `:`。点阵放大到整数倍边缘锐利，JPEG 压过之后也还能认。
 *       绘制一律裁剪到画布内：越界坐标不写内存、不抛错（取帧矩形可能贴边）。
 *       字形表与"编号要能盲读"的思路参考 dsh-video-storyboard v0.8.1（Apache-2.0）的 sheet.js，
 *       按本代需要重写（导出函数名/参数/裁剪语义不同）。
 */

export const GLYPH_W = 5
export const GLYPH_H = 7
/** 字间距（点阵单位）。缩放到 scale 后是 `GLYPH_GAP * scale`。 */
export const GLYPH_GAP = 1

/** 编号填充色（黄）与描边色（黑）：亮/暗画面上都读得出来。 */
export const BADGE_FG = Object.freeze([255, 235, 59])
export const BADGE_OUTLINE = Object.freeze([0, 0, 0])

/** 5×7 点阵：`1` 为亮点。只保留分镜编号/时间码用得到的字符。 */
export const GLYPHS = Object.freeze({
  0: Object.freeze(['01110', '10001', '10001', '10001', '10001', '10001', '01110']),
  1: Object.freeze(['00100', '01100', '00100', '00100', '00100', '00100', '01110']),
  2: Object.freeze(['01110', '10001', '00001', '00010', '00100', '01000', '11111']),
  3: Object.freeze(['11111', '00010', '00100', '00010', '00001', '10001', '01110']),
  4: Object.freeze(['00010', '00110', '01010', '10010', '11111', '00010', '00010']),
  5: Object.freeze(['11111', '10000', '11110', '00001', '00001', '10001', '01110']),
  6: Object.freeze(['00110', '01000', '10000', '11110', '10001', '10001', '01110']),
  7: Object.freeze(['11111', '00001', '00010', '00100', '01000', '01000', '01000']),
  8: Object.freeze(['01110', '10001', '10001', '01110', '10001', '10001', '01110']),
  9: Object.freeze(['01110', '10001', '10001', '01111', '00001', '00010', '01100']),
  ':': Object.freeze(['00000', '00100', '00100', '00000', '00100', '00100', '00000']),
  '-': Object.freeze(['00000', '00000', '00000', '11111', '00000', '00000', '00000']),
  ' ': Object.freeze(['00000', '00000', '00000', '00000', '00000', '00000', '00000']),
})

/** 取一个字符的点阵行（7 行 × 5 列）；不认识的字符返回 null。 */
export function glyph(ch) {
  const key = String(ch ?? '')
  return Object.prototype.hasOwnProperty.call(GLYPHS, key) ? GLYPHS[key] : null
}

/** 单字符步进（点阵宽度 + 字间距，已按 scale 放大）。 */
export function glyphAdvance(scale = 1) {
  return (GLYPH_W + GLYPH_GAP) * normalizeScale(scale)
}

function normalizeScale(scale) {
  const n = Math.floor(Number(scale) || 0)
  return n > 0 ? n : 1
}

/**
 * 文本占的像素宽：n 个字符 = n 个步进 - 最后一个字间距。
 * @returns {number} 空串 0；scale 非法按 1。
 */
export function textWidth(text, scale = 1) {
  const chars = [...String(text ?? '')]
  const n = chars.length
  if (!n) return 0
  const s = normalizeScale(scale)
  return n * (GLYPH_W + GLYPH_GAP) * s - GLYPH_GAP * s
}

/** 文本占的像素高（= 7 × scale）。 */
export function textHeight(scale = 1) {
  return GLYPH_H * normalizeScale(scale)
}

const clampByte = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v))

/**
 * 在 RGB 缓冲上填一块矩形（自动裁剪到画布内；alpha < 1 时做线性混合）。
 * @param {Buffer} buf 长度必须 >= width*height*3
 */
export function fillRect(buf, width, height, x, y, w, h, color, alpha = 1) {
  const [r, g, b] = Array.isArray(color) ? color : [0, 0, 0]
  const x0 = Math.max(0, Math.floor(x))
  const y0 = Math.max(0, Math.floor(y))
  const x1 = Math.min(width, Math.floor(x) + Math.floor(w))
  const y1 = Math.min(height, Math.floor(y) + Math.floor(h))
  if (x1 <= x0 || y1 <= y0) return
  const a = Math.max(0, Math.min(1, Number(alpha) || 0))
  for (let py = y0; py < y1; py += 1) {
    let idx = (py * width + x0) * 3
    for (let px = x0; px < x1; px += 1) {
      if (a >= 1) {
        buf[idx] = r; buf[idx + 1] = g; buf[idx + 2] = b
      } else {
        buf[idx] = clampByte(buf[idx] * (1 - a) + r * a)
        buf[idx + 1] = clampByte(buf[idx + 1] * (1 - a) + g * a)
        buf[idx + 2] = clampByte(buf[idx + 2] * (1 - a) + b * a)
      }
      idx += 3
    }
  }
}

/**
 * 画一行点阵字（0–9、`:`、`-`、空格；不认识的字符按空格占位，保证 textWidth 与实际步进一致）。
 * 越界的像素会被裁掉，不抛错。
 *
 * @returns {{width:number, height:number}} 实际占位（文字被裁不影响返回值）
 */
export function drawText(buf, width, height, text, x, y, scale = 1, color = BADGE_FG) {
  const s = normalizeScale(scale)
  const originX = Math.floor(x)
  const originY = Math.floor(y)
  let cursor = 0
  for (const ch of String(text ?? '')) {
    const rows = glyph(ch) ?? glyph(' ')
    if (rows) {
      for (let row = 0; row < GLYPH_H; row += 1) {
        for (let col = 0; col < GLYPH_W; col += 1) {
          if (rows[row][col] !== '1') continue
          fillRect(buf, width, height, originX + cursor + col * s, originY + row * s, s, s, color)
        }
      }
    }
    cursor += glyphAdvance(s)
  }
  return { width: textWidth(text, s), height: textHeight(s) }
}

/**
 * 带描边的点阵字：先在 8 个方向画深色，再叠彩色。亮画面上靠描边、暗画面上靠填充。
 * `dist` 是描边偏移（像素），建议 1；scale 较大时可给 2。
 */
export function drawTextOutlined(buf, width, height, text, x, y, scale = 1, fg = BADGE_FG, outline = BADGE_OUTLINE, dist = 1) {
  const d = Math.max(0, Math.floor(Number(dist) || 0))
  if (d > 0) {
    for (let dy = -d; dy <= d; dy += 1) {
      for (let dx = -d; dx <= d; dx += 1) {
        if (dx === 0 && dy === 0) continue
        drawText(buf, width, height, text, x + dx, y + dy, scale, outline)
      }
    }
  }
  return drawText(buf, width, height, text, x, y, scale, fg)
}
