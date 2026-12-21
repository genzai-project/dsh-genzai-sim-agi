/**
 * P68-S2 R4：桌宠「隐藏成小鲸鱼」形态的 canvas2d 渲染器（UMD，零外部依赖）。
 *
 * P70-S6：默认隐藏形态升级为**主人的水彩鲸 C880**（透明 PNG，运行期在
 * `data/pet/whale/`，不进 git；由 `assets/pet-character/v4/whale/prepare-whale.py` 生成）。
 *   · 图片由 `pet-asset://whale/whale.png` 只读协议加载；透明化时只抠「与边界连通的近白」，
 *     白肚皮/水花高光/眼球高光保留；
 *   · 轻动画全在 canvas 里：呼吸（围绕底边 scale）、小摆尾（尾根右侧按 x² 加权横向错位，
 *     逐条带重采样）、眨眼（换成 `whale-blink.png` 眨眼帧，4–6s 一次 / 120ms）、点击压扁回弹；
 *   · `data/pet/whale/style.txt` 写 `vector` → 强制旧矢量鲸；图缺失/加载失败/跨域读像素失败
 *     → 自动回退旧矢量鲸（同一 96×80 视觉盒、同一位置记忆/命中链路，不白屏）；
 *   · 图片加载完成前先画矢量鲸并回传矢量掩膜；图到了重建 alpha 掩膜并经 `onMask` 重新回传；
 *   · prefers-reduced-motion：停呼吸/摆尾/眨眼，停在基准帧；锁屏/文档隐藏 setPaused 停帧照旧。
 *
 * 旧矢量鲸（P68 主人要求的配色）完整保留为回退：
 *   · 画布底部居中，视觉 96×80（鲸鱼本体 ~80px 高），窗口位置就是鲸鱼位置；
 *   · 鲸蓝 #5B8FB9 圆身 + 肚皮奶白 #FBFDFF + 深蓝 #2C4A63 小圆眼 + 略深 #4A7FA8 双叶尾鳍
 *     + 头顶三点喷水（奶白半透明）；
 *   · 呼吸：整体纵向 scale 1↔1.02（3s）；摆尾：尾鳍绕根部 ±8°（2.4s）；
 *   · 自己产出 256×256 alpha 掩膜（离屏 canvas 读像素），供主进程 30ms 命中轮询；
 *   · 同时导出纯函数（bounds/pose/clamp/form）给 `main.js` 与 Node 单测用，
 *     Node 侧没有 canvas 也能 require（只有 createWhaleRenderer 需要浏览器）。
 *
 * 同一份文件给三处用：角色窗（character.js）、主进程（main.js 的几何/位置）、
 * `scripts/test-pet-driver.mjs`（纯函数回归）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PetWhale = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = 1;
  const TAU = Math.PI * 2;

  /** 视觉盒子（内容区里的 CSS px）。80 高的鲸鱼在 340 高的窗口里贴底居中。 */
  const WHALE = Object.freeze({
    width: 96,
    height: 80,
    bottomPad: 12,
    breathMs: 3000,
    breathScale: 0.02,
    tailMs: 2400,
    tailDeg: 8,
    eyeRadius: 3.2,
    maskSize: 256,
    maskAlpha: 40,
    reactionMs: 520,
    defaultSideGap: 24,
    // R5b：干净二次元线条（96×80 设计盒里的 1.6px），不用浅青雾边。
    lineWidth: 1.6,
    // R5b：每 4–6 秒眨一次，眼睛压成短横线 120ms；reduced-motion 不眨。
    blinkMinMs: 4000,
    blinkMaxMs: 6000,
    blinkDurationMs: 120,
  });

  /**
   * P70-S6：水彩鲸透明图层参数（运行期 `data/pet/whale/whale.json` 可覆盖 tail/breath/strips）。
   * 视觉盒仍是 WHALE 的 96×80：图片按宽 96 等比缩放、底边对齐盒子底边，
   * 所以位置/包围盒/菜单锚点/命中映射全部沿用旧几何（96×80、贴底 12px）。
   */
  const IMAGE_WHALE = Object.freeze({
    styleUrl: 'pet-asset://whale/style.txt',
    manifestUrl: 'pet-asset://whale/whale.json',
    imageUrl: 'pet-asset://whale/whale.png',
    blinkUrl: 'pet-asset://whale/whale-blink.png',
    fitWidth: 96,
    tailRootX: 0.72,
    tailAmpPx: 3.0,
    tailMs: 2600,
    breathMs: 3200,
    breathScaleY: 0.018,
    breathScaleX: 0.004,
    strips: 28,
  });

  /** 与 S1 白底气泡同一套 token（鲸蓝/奶白/深蓝），不许另引颜色。 */
  const COLOR_FALLBACK = Object.freeze({
    body: '#5B8FB9',
    tail: '#4A7FA8',
    fin: '#4A7FA8',
    belly: '#FBFDFF',
    eye: '#2C4A63',
    // R5b：深蓝细描边（#2C4A63 @0.55），和气泡的 1px 细手绘线一套。
    line: 'rgba(44, 74, 99, 0.55)',
    spout: 'rgba(251, 253, 255, 0.88)',
    spoutLine: 'rgba(44, 74, 99, 0.5)',
  });

  /**
   * P69（FE-37）：画布调色板从 theme-tokens.css 的 --gz-pet-* 读，取不到用上面的兜底。
   * Node 单测没有 document → 直接用兜底，测试仍能断言色值。
   */
  function readPetColors() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return COLOR_FALLBACK;
    try {
      const style = window.getComputedStyle(document.documentElement || document.body);
      const pick = (name, fallback) => {
        const value = style.getPropertyValue(name);
        return value && value.trim() ? value.trim() : fallback;
      };
      return Object.freeze({
        body: pick('--gz-pet-body', COLOR_FALLBACK.body),
        tail: pick('--gz-pet-tail', COLOR_FALLBACK.tail),
        fin: pick('--gz-pet-fin', COLOR_FALLBACK.fin),
        belly: pick('--gz-pet-belly', COLOR_FALLBACK.belly),
        eye: pick('--gz-pet-ink', COLOR_FALLBACK.eye),
        line: pick('--gz-pet-line', COLOR_FALLBACK.line),
        spout: pick('--gz-pet-spout', COLOR_FALLBACK.spout),
        spoutLine: pick('--gz-pet-spout-line', COLOR_FALLBACK.spoutLine),
      });
    } catch {
      return COLOR_FALLBACK;
    }
  }

  const COLORS = readPetColors();

  function finite(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  /** 屏幕/工作区规整（可来自 Electron screen 或 smoke 假屏）。 */
  function normalizeArea(area) {
    if (!area || typeof area !== 'object') return null;
    const width = Math.max(1, Math.round(finite(area.width, 0)));
    const height = Math.max(1, Math.round(finite(area.height, 0)));
    if (width <= 1 || height <= 1) return null;
    return { x: Math.round(finite(area.x, 0)), y: Math.round(finite(area.y, 0)), width, height };
  }

  function contentSize(size) {
    const src = size && typeof size === 'object' ? size : {};
    return {
      width: Math.max(1, Math.round(finite(src.width, 300))),
      height: Math.max(1, Math.round(finite(src.height, 340))),
    };
  }

  /**
   * 鲸鱼在内容区里的包围盒（不是整个 300×340 窗口）。
   * `main.js` 用它算菜单锚点/气泡位置；`character.js` 用它画；掩膜按整窗归一化映射。
   */
  function whaleBounds(contentWidth, contentHeight) {
    const width = WHALE.width;
    const height = WHALE.height;
    const w = Math.max(1, finite(contentWidth, 300));
    const h = Math.max(1, finite(contentHeight, 340));
    return {
      x: Math.round((w - width) / 2),
      y: Math.max(0, Math.round(h - WHALE.bottomPad - height)),
      width,
      height,
    };
  }

  /** 呼吸 + 摆尾（只这两个量；reduced-motion 回基准帧）。 */
  function whalePose(atMs, reducedMotion) {
    if (reducedMotion === true) return { breathScaleY: 1, tailDeg: 0, reducedMotion: true };
    const at = finite(atMs, 0);
    return {
      breathScaleY: 1 + WHALE.breathScale * Math.sin((at / WHALE.breathMs) * TAU),
      tailDeg: WHALE.tailDeg * Math.sin((at / WHALE.tailMs) * TAU),
      reducedMotion: false,
    };
  }

  /** 下一次眨眼的间隔（4–6s，按 seed+时间确定性取样，可在单测里复算）。 */
  function blinkGap(seed, at) {
    const value = Math.sin((finite(seed, 1) % 9973) * 12.9898 + finite(at, 0) * 0.001) * 43758.5453;
    const fraction = value - Math.floor(value);
    return WHALE.blinkMinMs + fraction * (WHALE.blinkMaxMs - WHALE.blinkMinMs);
  }

  /**
   * P68-S2 R5b：眨眼调度（纯函数，renderer 每帧把 nextAt/until 传回）。
   *   · reduced-motion：永不眨（返回 blink:false，nextAt/until 清零）；
   *   · nextAt<=0：安排第一次（4–6s 后）；
   *   · at 到点：接下来 120ms 眨眼，并安排下一次。
   * @param {{at?:number, nextAt?:number, until?:number, reducedMotion?:boolean, seed?:number}} input
   * @returns {{blink:boolean, nextAt:number, until:number}}
   */
  function whaleBlinkState(input) {
    const src = input && typeof input === 'object' ? input : {};
    const at = finite(src.at, 0);
    if (src.reducedMotion === true) return { blink: false, nextAt: 0, until: 0 };
    let nextAt = finite(src.nextAt, 0);
    let until = finite(src.until, 0);
    if (nextAt <= 0) nextAt = at + blinkGap(src.seed, at);
    if (at >= nextAt) {
      until = at + WHALE.blinkDurationMs;
      nextAt = at + blinkGap(src.seed, at + 1);
    }
    const blink = at < until && at >= until - WHALE.blinkDurationMs;
    return { blink, nextAt, until };
  }

  /** 默认落点：工作区右下角（“原位置的地面右端附近”），窗口贴底、右边留 24px。 */
  function defaultTarget(area, size) {
    const a = normalizeArea(area) || { x: 0, y: 0, width: 1440, height: 900 };
    const s = contentSize(size);
    return {
      x: Math.round(a.x + a.width - s.width - WHALE.defaultSideGap),
      y: Math.round(a.y + a.height - s.height),
    };
  }

  /**
   * 把鲸鱼窗口位置夹进当前屏可见区（DPI 变化/拔屏/换分辨率后回可见处）。
   * @param {{x:number, y:number, size?:{width:number,height:number}, area?:object}} input
   * @returns {{x:number, y:number, clamped:boolean}}
   */
  function clampTarget(input) {
    const src = input && typeof input === 'object' ? input : {};
    const a = normalizeArea(src.area) || { x: 0, y: 0, width: 1440, height: 900 };
    const s = contentSize(src.size);
    const fallback = defaultTarget(a, s);
    const wantX = Math.round(finite(src.x, fallback.x));
    const wantY = Math.round(finite(src.y, fallback.y));
    const x = Math.round(clamp(wantX, a.x, a.x + a.width - s.width));
    const y = Math.round(clamp(wantY, a.y, a.y + a.height - s.height));
    return { x, y, clamped: x !== wantX || y !== wantY };
  }

  /** state.json 里的 form（缺失/非法一律人形，不把用户丢进鲸鱼形态）。 */
  function formFromState(state) {
    const src = state && typeof state === 'object' ? state : {};
    return String(src.form || '') === 'whale' ? 'whale' : 'human';
  }

  /** state.json 里的 whale:{x,y,displayId}；没有/非法返回 null。 */
  function pointFromState(state) {
    const src = state && typeof state === 'object' ? state : {};
    const whale = src.whale && typeof src.whale === 'object' ? src.whale : null;
    if (!whale) return null;
    const x = Number(whale.x);
    const y = Number(whale.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x: Math.round(x), y: Math.round(y), displayId: whale.displayId != null ? String(whale.displayId) : '' };
  }

  // ── 矢量造型（局部坐标 96×80，y 向下）──────────────────────────────────
  // R5b：前宽后收——头这半圆（半宽 37），尾这半收到 32（约 15%），上 16 → 下 78。
  function bodyPath(ctx) {
    ctx.beginPath();
    ctx.moveTo(10, 46);
    ctx.bezierCurveTo(10, 27, 27, 16, 47, 16);
    ctx.bezierCurveTo(65, 16, 76, 26, 79, 42);
    ctx.bezierCurveTo(80, 58, 69, 78, 47, 78);
    ctx.bezierCurveTo(27, 78, 10, 66, 10, 46);
    ctx.closePath();
  }

  // 尾鳍：两根宽叶从右侧根部 (78,50) 展开，绕根部摆动。
  function tailPath(ctx) {
    ctx.beginPath();
    ctx.moveTo(78, 50);
    ctx.bezierCurveTo(86, 38, 93, 30, 96, 34);
    ctx.bezierCurveTo(91, 45, 85, 50, 80, 50);
    ctx.bezierCurveTo(85, 50, 91, 55, 96, 66);
    ctx.bezierCurveTo(93, 70, 86, 62, 78, 50);
    ctx.closePath();
  }

  // R5b：两片小胸鳍（左右对称，长在蓝色身体两侧、略向下外）。身长 ~70 → 鳍长 ~15。
  function finPath(ctx, side) {
    ctx.beginPath();
    if (side < 0) {
      ctx.moveTo(27, 49);
      ctx.bezierCurveTo(21, 51, 16.5, 55, 14.5, 59.5);
      ctx.bezierCurveTo(18.5, 60, 23.5, 57.5, 27.5, 53.5);
    } else {
      ctx.moveTo(61, 49);
      ctx.bezierCurveTo(67, 51, 71.5, 55, 73.5, 59.5);
      ctx.bezierCurveTo(69.5, 60, 64.5, 57.5, 60.5, 53.5);
    }
    ctx.closePath();
  }

  /**
   * 画一只小鲸鱼。silhouette=true 时只画实心剪影（生成命中掩膜用，不用颜色）。
   * R5b：`blink=true` 时眼睛压成两条短横线（120ms），高光只在睁眼时画。
   * @param {CanvasRenderingContext2D} ctx
   * @param {{at?:number, reducedMotion?:boolean, box?:object, silhouette?:boolean, reaction?:object, blink?:boolean}} options
   */
  function drawWhale(ctx, options) {
    if (!ctx) return false;
    const opts = options && typeof options === 'object' ? options : {};
    const box = opts.box && typeof opts.box === 'object'
      ? opts.box
      : { x: 0, y: 0, width: WHALE.width, height: WHALE.height };
    const pose = whalePose(opts.at, opts.reducedMotion === true);
    const silhouette = opts.silhouette === true;
    const at = finite(opts.at, 0);

    // 反应（被点/摸/滚轮）：短促压扁再弹回，不改变形态。
    let squash = 0;
    const reaction = opts.reaction && typeof opts.reaction === 'object' ? opts.reaction : null;
    if (!silhouette && reaction) {
      const start = finite(reaction.start, 0);
      const until = finite(reaction.until, 0);
      if (until > start && at >= start && at < until) {
        const progress = (at - start) / (until - start);
        squash = Math.sin(Math.PI * progress) * 0.07;
      }
    }

    const body = silhouette ? '#000' : COLORS.body;
    const tail = silhouette ? '#000' : COLORS.tail;

    ctx.save();
    ctx.translate(box.x, box.y);
    // 支点放在鲸鱼底边（脚底不飘：呼吸/反应都往上长）。
    const pivotX = WHALE.width / 2;
    const pivotY = 78;
    if (squash !== 0) {
      ctx.translate(pivotX, pivotY);
      ctx.scale(1 + squash * 0.6, 1 - squash);
      ctx.translate(-pivotX, -pivotY);
    }
    ctx.translate(pivotX, pivotY);
    ctx.scale(1, pose.breathScaleY);
    ctx.translate(-pivotX, -pivotY);

    // 尾鳍（先画，压在身体下面）
    ctx.save();
    ctx.translate(78, 50);
    ctx.rotate((pose.tailDeg * Math.PI) / 180);
    ctx.translate(-78, -50);
    tailPath(ctx);
    ctx.fillStyle = tail;
    ctx.fill();
    if (!silhouette) {
      ctx.lineWidth = WHALE.lineWidth;
      ctx.strokeStyle = COLORS.line;
      ctx.stroke();
    }
    ctx.restore();

    // 身体（R5b：深蓝 1.6px 细描边）
    bodyPath(ctx);
    ctx.fillStyle = body;
    ctx.fill();
    if (!silhouette) {
      ctx.lineWidth = WHALE.lineWidth;
      ctx.strokeStyle = COLORS.line;
      ctx.stroke();

      // 肚皮：一整片月牙（下 1/3 起、上缘平滑弧、两侧收到身体边缘），裁在身体里
      ctx.save();
      bodyPath(ctx);
      ctx.clip();
      ctx.beginPath();
      ctx.ellipse(47, 107, 47, 50, 0, 0, TAU);
      ctx.fillStyle = COLORS.belly;
      ctx.fill();
      ctx.restore();

      // 两片小胸鳍（比身体深一档 #4A7FA8，压在肚皮上、深蓝细描边）
      for (const side of [-1, 1]) {
        finPath(ctx, side);
        ctx.fillStyle = COLORS.fin;
        ctx.fill();
        ctx.lineWidth = WHALE.lineWidth;
        ctx.strokeStyle = COLORS.line;
        ctx.stroke();
      }

      // 两只小圆眼（深蓝 + 左上高光）；眨眼时压成两条短横线再弹回。
      for (const [eyeX, eyeY] of [[36, 44], [54, 44]]) {
        if (opts.blink === true) {
          ctx.beginPath();
          ctx.moveTo(eyeX - 3.4, eyeY);
          ctx.lineTo(eyeX + 3.4, eyeY);
          ctx.lineWidth = 2.6;
          ctx.strokeStyle = COLORS.eye;
          ctx.lineCap = 'round';
          ctx.stroke();
          continue;
        }
        ctx.beginPath();
        ctx.arc(eyeX, eyeY, WHALE.eyeRadius, 0, TAU);
        ctx.fillStyle = COLORS.eye;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(eyeX - 1, eyeY - 1, 1.0, 0, TAU);
        ctx.fillStyle = COLORS.belly;
        ctx.fill();
      }
    }

    // 头顶三点喷水（奶白半透明）；一小段水柱把水珠和头顶连起来，不飘在半空。
    const spoutColumn = [
      [46, 18], [44.2, 14.5], [43.8, 11.5], [46, 10.2], [48.2, 11.5], [47.8, 14.5],
    ];
    ctx.beginPath();
    ctx.moveTo(spoutColumn[0][0], spoutColumn[0][1]);
    for (let index = 1; index < spoutColumn.length; index += 1) ctx.lineTo(spoutColumn[index][0], spoutColumn[index][1]);
    ctx.closePath();
    ctx.fillStyle = silhouette ? '#000' : COLORS.spout;
    ctx.fill();
    if (!silhouette) {
      // 奶白在浅色桌面上会“消失”，喷水靠深蓝细描边才看得见（R5b 统一线条）。
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = COLORS.spoutLine;
      ctx.stroke();
    }
    const drops = [[37.5, 9.5, 2.6], [46, 4.6, 3.4], [54.5, 9.5, 2.6]];
    for (const [dropX, dropY, radius] of drops) {
      ctx.beginPath();
      ctx.arc(dropX, dropY, radius, 0, TAU);
      ctx.fillStyle = silhouette ? '#000' : COLORS.spout;
      ctx.fill();
      if (!silhouette) {
        ctx.lineWidth = 1.1;
        ctx.strokeStyle = COLORS.spoutLine;
        ctx.stroke();
      }
    }

    ctx.restore();
    return true;
  }

  // ── P70-S6：水彩鲸透明图层（图片加载/轻动画/掩膜）────────────────────────
  function imageSize(image) {
    const src = image && typeof image === 'object' ? image : {};
    const width = Math.max(1, Math.round(finite(src.naturalWidth || src.width, 0)));
    const height = Math.max(1, Math.round(finite(src.naturalHeight || src.height, 0)));
    return { width, height };
  }

  function sameImageSize(a, b) {
    const left = imageSize(a);
    const right = imageSize(b);
    return left.width === right.width && left.height === right.height;
  }

  /** whale.json（运行期可选）→ 受控参数；缺失/非法一律用 IMAGE_WHALE 默认值。 */
  function normalizeImageConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const tailSrc = src.tail && typeof src.tail === 'object' ? src.tail : {};
    const breathSrc = src.breath && typeof src.breath === 'object' ? src.breath : {};
    return Object.freeze({
      tailRootX: clamp(finite(tailSrc.rootX, IMAGE_WHALE.tailRootX), 0.3, 0.95),
      tailAmpPx: clamp(finite(tailSrc.ampPx, IMAGE_WHALE.tailAmpPx), 0, 8),
      tailMs: clamp(finite(tailSrc.ms, IMAGE_WHALE.tailMs), 1200, 6000),
      breathMs: clamp(finite(breathSrc.ms, IMAGE_WHALE.breathMs), 2000, 6000),
      breathScaleY: clamp(finite(breathSrc.scaleY, IMAGE_WHALE.breathScaleY), 0, 0.04),
      breathScaleX: clamp(finite(breathSrc.scaleX, IMAGE_WHALE.breathScaleX), 0, 0.02),
      strips: Math.max(8, Math.min(40, Math.round(finite(src.strips, IMAGE_WHALE.strips)))),
      fitWidth: IMAGE_WHALE.fitWidth,
    });
  }

  /** 水彩鲸的呼吸/摆尾相位；reduced-motion 停在基准帧（1/1/0）。 */
  function imageWhalePose(atMs, reducedMotion, config) {
    const cfg = config && Number.isFinite(Number(config.tailRootX)) ? config : IMAGE_WHALE;
    if (reducedMotion === true) {
      return { breathScaleY: 1, breathScaleX: 1, tailPhase: 0, reducedMotion: true };
    }
    const at = finite(atMs, 0);
    const breath = Math.sin((at / Math.max(1, cfg.breathMs)) * TAU);
    return {
      breathScaleY: 1 + cfg.breathScaleY * breath,
      breathScaleX: 1 - cfg.breathScaleX * breath,
      tailPhase: Math.sin((at / Math.max(1, cfg.tailMs)) * TAU),
      reducedMotion: false,
    };
  }

  /**
   * 尾巴水平错位（CSS px）：尾根左侧 0，往尾尖按 x² 加权；相位 ±1 时尾尖 ±amp。
   * 纯函数，供逐条带重采样与单测共用。
   */
  function imageTailOffset(nx, pose, config) {
    const cfg = config && Number.isFinite(Number(config.tailRootX)) ? config : IMAGE_WHALE;
    const root = Math.max(0, Math.min(0.95, finite(cfg.tailRootX, IMAGE_WHALE.tailRootX)));
    const x = clamp(finite(nx, 0), 0, 1);
    if (x <= root) return 0;
    const k = (x - root) / Math.max(0.0001, 1 - root);
    const phase = pose && Number.isFinite(Number(pose.tailPhase)) ? Number(pose.tailPhase) : 0;
    return -(finite(cfg.tailAmpPx, IMAGE_WHALE.tailAmpPx) * k * k * phase);
  }

  /**
   * 画透明水彩鲸。与 drawWhale 共用视觉盒；图片按宽 96 等比缩放、底边对齐盒底。
   * silhouette=true 只把图片 alpha 画进掩膜（不摆尾/不眨眼/不反应）。
   * @param {CanvasRenderingContext2D} ctx
   * @param {object} image HTMLImageElement / ImageBitmap（或测试假图 {width,height}）
   * @param {{at?:number, reducedMotion?:boolean, box?:object, silhouette?:boolean, reaction?:object, blink?:boolean, blinkImage?:object, config?:object}} options
   */
  function drawWhaleImage(ctx, image, options) {
    if (!ctx || !image) return false;
    const opts = options && typeof options === 'object' ? options : {};
    const config = opts.config && Number.isFinite(Number(opts.config.tailRootX)) ? opts.config : IMAGE_WHALE;
    const box = opts.box && typeof opts.box === 'object'
      ? opts.box
      : { x: 0, y: 0, width: WHALE.width, height: WHALE.height };
    const dims = imageSize(image);
    const pose = imageWhalePose(opts.at, opts.reducedMotion === true, config);
    const at = finite(opts.at, 0);
    const silhouette = opts.silhouette === true;

    let squash = 0;
    const reaction = !silhouette && opts.reaction && typeof opts.reaction === 'object' ? opts.reaction : null;
    if (reaction) {
      const start = finite(reaction.start, 0);
      const until = finite(reaction.until, 0);
      if (until > start && at >= start && at < until) {
        const progress = (at - start) / (until - start);
        squash = Math.sin(Math.PI * progress) * 0.07;
      }
    }

    const fitW = Math.max(1, finite(config.fitWidth, IMAGE_WHALE.fitWidth));
    const fitH = fitW * (dims.height / dims.width);
    const fitX = box.x + (box.width - fitW) / 2;
    const fitY = box.y + box.height - fitH;
    const pivotX = fitX + fitW / 2;
    const pivotY = fitY + fitH;
    const blinkImage = !silhouette && opts.blink === true && opts.blinkImage && sameImageSize(opts.blinkImage, image)
      ? opts.blinkImage
      : null;
    const source = blinkImage || image;

    ctx.save();
    // 反应：短促压扁再弹回（支点在底边，脚底不飘）。
    if (squash !== 0) {
      ctx.translate(pivotX, pivotY);
      ctx.scale(1 + squash * 0.6, 1 - squash);
      ctx.translate(-pivotX, -pivotY);
    }
    // 呼吸：围绕底边纵向缩放（向上长）。
    ctx.translate(pivotX, pivotY);
    ctx.scale(pose.breathScaleX, pose.breathScaleY);
    ctx.translate(-pivotX, -pivotY);

    if (silhouette || pose.reducedMotion || Math.abs(pose.tailPhase) < 1e-4 || config.tailAmpPx <= 0) {
      ctx.drawImage(source, fitX, fitY, fitW, fitH);
      ctx.restore();
      return true;
    }

    // 尾根左侧一次画完（身体不重采样），尾根右侧逐条带重采样：条带越靠尾尖错位越大。
    const root = Math.max(0, Math.min(0.95, finite(config.tailRootX, IMAGE_WHALE.tailRootX)));
    const bodyWidth = fitW * root;
    if (bodyWidth > 0.5) {
      ctx.drawImage(source, 0, 0, dims.width * root, dims.height, fitX, fitY, bodyWidth, fitH);
    }
    const strips = Math.max(8, Math.round(finite(config.strips, IMAGE_WHALE.strips)));
    const tailWidth = fitW * (1 - root);
    const overlap = 0.5;
    for (let index = 0; index < strips; index += 1) {
      const start = root + ((1 - root) * index) / strips;
      const end = root + ((1 - root) * (index + 1)) / strips;
      const dx = imageTailOffset((start + end) / 2, pose, config);
      const sx = dims.width * start;
      const sw = Math.max(0.001, dims.width * (end - start));
      const extra = index < strips - 1 ? overlap : 0;
      ctx.drawImage(source, sx, 0, sw, dims.height, fitX + fitW * start + dx, fitY, tailWidth / strips + extra, fitH);
    }
    ctx.restore();
    return true;
  }

  /** 默认加载器：只读 pet-asset://whale/*；Node（无 Image/fetch）返回 null，旧单测仍走矢量。 */
  function defaultWhaleLoader() {
    if (typeof fetch !== 'function' || typeof Image === 'undefined') return null;
    const fetchText = (url) => fetch(url, { cache: 'no-store' })
      .then((response) => (response && response.ok ? response.text() : ''))
      .catch(() => '');
    return {
      readStyle: () => fetchText(IMAGE_WHALE.styleUrl),
      readManifest: () => fetchText(IMAGE_WHALE.manifestUrl).then((text) => {
        if (!text) return null;
        try { return JSON.parse(text); } catch { return null; }
      }),
      loadImage: (url) => new Promise((resolve, reject) => {
        const img = new Image();
        try { img.crossOrigin = 'anonymous'; } catch {}
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('whale-image-error'));
        img.src = url;
      }),
    };
  }

  /**
   * 浏览器侧渲染器（character.js 在鲸鱼形态下用）。
   * options.loader 仅供单测注入（readStyle/readManifest/loadImage）；缺省用 pet-asset://whale。
   * options.onMask(mask) 在图片加载完成、重建 alpha 掩膜后回调（character.js 重新回传主进程）。
   * @param {HTMLCanvasElement} canvas 现有 #fish 画布（同一块 300×340）
   * @param {{width?:number,height?:number,dpr?:number,reducedMotion?:boolean,forceVector?:boolean,loader?:object,onMask?:Function}} options
   */
  function createWhaleRenderer(canvas, options) {
    const opts = options && typeof options === 'object' ? options : {};
    // P71-S5 R19/R20：鲸鱼窗口=本体可见框×鲸鱼大小 → bleed=true 时按 96×80 设计盒铺满整窗（等比放大）。
    const bleed = opts.bleed === true;
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    let ctx = null;
    try { ctx = canvas.getContext('2d'); } catch { ctx = null; }
    if (!ctx) return null;

    const win = typeof window !== 'undefined' ? window : null;
    let width = Math.max(1, Math.round(finite(opts.width, win ? win.innerWidth : 300)));
    let height = Math.max(1, Math.round(finite(opts.height, win ? win.innerHeight : 340)));
    let dpr = Math.min(3, Math.max(1, finite(opts.dpr, win ? win.devicePixelRatio : 1)));
    let reducedMotion = opts.reducedMotion === true;
    let paused = false;
    let frozenAt = 0;
    let mask = null;
    let coverage = 0;
    let reaction = null;
    // R5b：眨眼调度（4–6s 一次、120ms）；seed 只用于取随机间隔。
    let blinkNextAt = 0;
    let blinkUntil = 0;
    let lastBlink = false;
    const blinkSeed = ((typeof Date !== 'undefined' ? Date.now() : 1) % 9973) + 1;
    // P70-S6：水彩鲸透明图层状态（默认先画矢量鲸，图加载到了再切；失败自动回退矢量）。
    let imageStyle = 'vector';
    let image = null;
    let blinkImage = null;
    let fallbackReason = '';
    let imageConfig = IMAGE_WHALE;
    let disposed = false;
    const providedLoader = opts.loader && typeof opts.loader === 'object' ? opts.loader : null;
    const whaleLoader = providedLoader
      ? {
        readStyle: () => Promise.resolve(typeof providedLoader.readStyle === 'function' ? providedLoader.readStyle() : ''),
        readManifest: () => Promise.resolve(typeof providedLoader.readManifest === 'function' ? providedLoader.readManifest() : null),
        loadImage: (url) => Promise.resolve(typeof providedLoader.loadImage === 'function' ? providedLoader.loadImage(url) : null),
      }
      : defaultWhaleLoader();

    function box() {
      if (bleed) return { x: 0, y: 0, width: WHALE.width, height: WHALE.height };
      return whaleBounds(width, height);
    }
    /** bleed 模式：绘制前把设计盒坐标系（96×80）等比铺到窗口内容区。 */
    function withBleedScale(target, draw) {
      if (!bleed) { draw(); return; }
      target.save();
      target.scale(width / WHALE.width, height / WHALE.height);
      draw();
      target.restore();
    }

    function ensureCanvas() {
      const nextW = Math.round(width * dpr);
      const nextH = Math.round(height * dpr);
      if (canvas.width !== nextW || canvas.height !== nextH) {
        canvas.width = nextW;
        canvas.height = nextH;
      }
    }

    /** 窗口内容区/DPR 被外力改了也要跟；变了就作废掩膜（下次命中前重建）。 */
    function syncSize() {
      if (!win) return;
      const nextW = Math.max(1, Math.round(finite(win.innerWidth, width)));
      const nextH = Math.max(1, Math.round(finite(win.innerHeight, height)));
      const nextDpr = Math.min(3, Math.max(1, finite(win.devicePixelRatio, dpr)));
      if (nextW !== width || nextH !== height || nextDpr !== dpr) {
        width = nextW;
        height = nextH;
        dpr = nextDpr;
        mask = null;
      }
    }

    function render(at) {
      syncSize();
      ensureCanvas();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (!paused) frozenAt = finite(at, 0);
      const drawAt = paused ? frozenAt : finite(at, 0);
      const blink = whaleBlinkState({
        at: drawAt, nextAt: blinkNextAt, until: blinkUntil, reducedMotion, seed: blinkSeed,
      });
      blinkNextAt = blink.nextAt;
      blinkUntil = blink.until;
      lastBlink = blink.blink;
      withBleedScale(ctx, () => {
        if (imageStyle === 'image' && image) {
          drawWhaleImage(ctx, image, {
            at: drawAt,
            reducedMotion,
            box: box(),
            reaction,
            blink: blink.blink,
            blinkImage,
            config: imageConfig,
          });
        } else {
          drawWhale(ctx, {
            at: drawAt,
            reducedMotion,
            box: box(),
            reaction,
            blink: blink.blink,
          });
        }
      });
      return true;
    }

    /** 图片到了之后重建掩膜并通知主进程（character.js 的 onMask）；旧的矢量掩膜作废。 */
    function rebuildMaskAfterImage() {
      mask = null;
      const fresh = buildMask();
      if (fresh && typeof opts.onMask === 'function') {
        try { opts.onMask(fresh); } catch {}
      }
    }

    /**
     * P70-S6：只读加载 data/pet/whale/（经 pet-asset://whale/）。
     *   style.txt=vector → 强制旧矢量鲸（fallbackReason=style-vector）；
     *   图缺失/坏图 → 自动回退旧矢量鲸（fallbackReason=image-error）；
     *   manifest 可选（没它用 IMAGE_WHALE 默认参数）；眨眼帧可选（没有就只停呼吸/摆尾）。
     */
    function loadImageWhale() {
      if (!whaleLoader || opts.forceVector === true) return;
      Promise.resolve()
        .then(() => whaleLoader.readStyle())
        .then((styleText) => {
          if (disposed) return null;
          if (String(styleText || '').trim().toLowerCase() === 'vector') {
            fallbackReason = 'style-vector';
            return null;
          }
          return Promise.resolve(whaleLoader.readManifest())
            .catch(() => null)
            .then((raw) => {
              if (disposed) return null;
              let manifest = raw;
              if (typeof raw === 'string') {
                try { manifest = raw ? JSON.parse(raw) : null; } catch { manifest = null; }
              }
              imageConfig = normalizeImageConfig(manifest);
              return whaleLoader.loadImage(IMAGE_WHALE.imageUrl);
            })
            .then((loaded) => {
              if (disposed || !loaded) return;
              image = loaded;
              imageStyle = 'image';
              fallbackReason = '';
              rebuildMaskAfterImage();
              // 眨眼帧可选：晚到/缺失都不影响呼吸/摆尾/命中。
              Promise.resolve()
                .then(() => whaleLoader.loadImage(IMAGE_WHALE.blinkUrl))
                .then((blinkLoaded) => {
                  if (!disposed && blinkLoaded && sameImageSize(loaded, blinkLoaded)) blinkImage = blinkLoaded;
                })
                .catch(() => {});
            });
        })
        .catch(() => {
          if (disposed) return;
          image = null;
          imageStyle = 'vector';
          fallbackReason = 'image-error';
          mask = null;
        });
    }

    function buildMask() {
      if (mask) return mask;
      let off = null;
      try {
        off = typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(WHALE.maskSize, WHALE.maskSize)
          : (typeof document !== 'undefined' ? document.createElement('canvas') : null);
      } catch { off = null; }
      if (!off) return null;
      try {
        off.width = WHALE.maskSize;
        off.height = WHALE.maskSize;
      } catch {}
      let mctx = null;
      try { mctx = off.getContext('2d', { willReadFrequently: true }); } catch { mctx = null; }
      if (!mctx) return null;
      const size = WHALE.maskSize;
      mctx.setTransform(size / width, 0, 0, size / height, 0, 0);
      mctx.clearRect(0, 0, width, height);
      withBleedScale(mctx, () => {
        if (imageStyle === 'image' && image) {
          drawWhaleImage(mctx, image, { at: 0, reducedMotion: true, box: box(), silhouette: true, config: imageConfig });
        } else {
          drawWhale(mctx, { at: 0, reducedMotion: true, box: box(), silhouette: true });
        }
      });
      let pixels = null;
      try { pixels = mctx.getImageData(0, 0, size, size).data; } catch { return null; }
      const out = new Uint8Array(size * size);
      let lit = 0;
      for (let index = 0; index < out.length; index += 1) {
        if (pixels[index * 4 + 3] >= WHALE.maskAlpha) {
          out[index] = 1;
          lit += 1;
        }
      }
      mask = out;
      coverage = Number((lit / out.length).toFixed(4));
      return mask;
    }

    /** 掩膜没建好时退回身体椭圆（保证第一次点得动，不吞点击）。 */
    function ellipseHit(nx, ny) {
      const pointX = finite(nx, -1) * (bleed ? WHALE.width : width);
      const pointY = finite(ny, -1) * (bleed ? WHALE.height : height);
      const b = box();
      const cx = b.x + 46;
      const cy = b.y + 52;
      const rx = 34;
      const ry = 26;
      if (rx <= 0 || ry <= 0) return false;
      const dx = (pointX - cx) / rx;
      const dy = (pointY - cy) / ry;
      return dx * dx + dy * dy <= 1;
    }

    function hitTest(nx, ny) {
      const x = Number(nx);
      const y = Number(ny);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return false;
      const data = buildMask();
      if (!data) return ellipseHit(x, y);
      const size = WHALE.maskSize;
      const px = Math.min(size - 1, Math.max(0, Math.floor(x * size)));
      const py = Math.min(size - 1, Math.max(0, Math.floor(y * size)));
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const sx = px + dx;
          const sy = py + dy;
          if (sx < 0 || sy < 0 || sx >= size || sy >= size) continue;
          if (data[sy * size + sx] === 1) return true;
        }
      }
      return false;
    }

    loadImageWhale();

    return {
      render,
      getHitMask() {
        const data = buildMask();
        return data || null;
      },
      hitTest,
      getBounds() {
        return box();
      },
      setReducedMotion(value) {
        reducedMotion = value === true;
      },
      setPaused(value) {
        paused = value === true;
      },
      setSize(nextWidth, nextHeight) {
        width = Math.max(1, Math.round(finite(nextWidth, width)));
        height = Math.max(1, Math.round(finite(nextHeight, height)));
        mask = null;
      },
      react(kind, at) {
        const start = finite(at, 0);
        reaction = { kind: String(kind || 'poke'), start, until: start + WHALE.reactionMs };
      },
      dispose() {
        disposed = true;
        mask = null;
        reaction = null;
        image = null;
        blinkImage = null;
        try { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height); } catch {}
      },
      state() {
        return {
          form: 'whale',
          width,
          height,
          dpr,
          reducedMotion,
          paused,
          blink: lastBlink,
          blinkNextAt,
          maskReady: Boolean(mask),
          coverage,
          bounds: box(),
          // P70-S6：隐藏形态素材来源（image=水彩鲸 C880 / vector=旧矢量鲸）。
          style: imageStyle,
          imageReady: Boolean(image && imageStyle === 'image'),
          blinkReady: Boolean(blinkImage),
          fallbackReason,
          imageSize: image ? imageSize(image) : null,
        };
      },
    };
  }

  return {
    VERSION,
    WHALE,
    IMAGE_WHALE,
    COLORS,
    whaleBounds,
    whalePose,
    blinkGap,
    whaleBlinkState,
    normalizeImageConfig,
    imageWhalePose,
    imageTailOffset,
    drawWhaleImage,
    defaultTarget,
    clampTarget,
    formFromState,
    pointFromState,
    drawWhale,
    createWhaleRenderer,
  };
});
