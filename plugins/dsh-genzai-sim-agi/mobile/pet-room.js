/**
 * @file mobile/pet-room.js
 * @role P71-S11 手机「她的房间」里她的**纯展示逻辑**（无 DOM/无网络/不写数值/记忆）：
 *       中文动作/表情/心情标签、在做什么、电脑任务进度摘要、在线/离线/未回神文案、
 *       按 `manifest.forms.<form>` 的尺寸算展示大小（脚底留白）、从 helper 的命令清单里挑可展示项
 *       （缺素材的 available:false，不显示内部 id / chain id）、错误 code+hint → 中文提示、
 *       形态缺失说明、夸张表情特效字、鲸鱼程序化动画参数（读 manifest，不写死）。
 * @exports ROOM_PET_ACTION_LABELS, ROOM_PET_EXPRESSION_LABELS, ROOM_PET_MOOD_LABELS, ROOM_PET_FX_TEXT,
 *          ROOM_PET_FORM_LABELS, ROOM_PET_BASE_HEIGHT, ROOM_PET_NAME_FALLBACK, roomPetLayout,
 *          roomPetPresence, roomPetDoing, roomPetMood, roomPetTaskLine, roomPetCommands,
 *          roomPetErrorText, roomPetFormNote, roomPetFxText, roomPetWhaleAnim, roomPetFormLabel,
 *          roomPetErrorDetail
 * @deps ./pet-sync.js（listPetCommands / PET_QUICK_ACTIONS）
 * @note 这里不读 inner-state 数值、不写任何情绪/情感/记忆；P72-S7 起图片/视频/鲸鱼怎么播由 pet-player.js（角色页「桌宠」子页签）做。
 *       图标/标签只用中文，不把 `pro/flash/chain:*` 这类内部 id 直接给用户看。
 */
import { listPetCommands, PET_QUICK_ACTIONS } from './pet-sync.js';

/** 展示兜底名（拿不到角色名时；不是角色 id）。 */
export const ROOM_PET_NAME_FALLBACK = 'ta';

/** 动作 id → 中文（按钮与「正在…」共用同一份；未列出的内部 id 不展示）。 */
export const ROOM_PET_ACTION_LABELS = Object.freeze({
  idle: '待机',
  click: '戳一戳',
  drag: '拖一拖',
  work: '忙一会儿',
  sleep: '打盹',
  scared: '吓一跳',
  done: '搞定啦',
  pat: '摸摸',
  poke: '戳戳',
  tickle: '挠痒痒',
  tail: '摸尾巴',
  hold: '抱抱',
  dizzy: '转晕了',
  wave: '挥手',
  happy: '开心',
  shy: '害羞',
  angry: '生气',
  walk: '散步',
  run: '跑步',
  fly: '飞一下',
  'fly-hover': '悬停',
  'eat-rice': '吃白饭',
  'basin-lift': '端盆',
  talk: '说说话',
  celebrate: '庆祝',
  startle: '惊一下',
  selfie: '自拍',
  peek: '偷看',
  caught: '被发现',
});

/** 表情 id → 中文（旧 8 + 夸张 8；口播不用原始英文）。 */
export const ROOM_PET_EXPRESSION_LABELS = Object.freeze({
  normal: '平常',
  closed: '闭眼',
  open: '睁大眼',
  blush: '脸红',
  sweat: '冒汗',
  star: '星星眼',
  question: '疑惑',
  dots: '默然',
  laugh: '大笑',
  cry: '大哭',
  rage: '暴怒',
  faint: '吓晕',
  aggrieved: '委屈',
  speechless: '无语',
  soul: '灵魂出窍',
});

/** 心情（pet-inner 的 7 个 mood）→ 中文。 */
export const ROOM_PET_MOOD_LABELS = Object.freeze({
  calm: '平静',
  happy: '开心',
  angry: '生气',
  sad: '难过',
  fearful: '不安',
  affectionate: '亲近',
  curious: '好奇',
  // 兼容旧口径（若宿主给了别的合法 mood，不崩）
  fear: '不安',
  tired: '累了',
  excited: '兴奋',
});

/** 夸张表情特效层的短字（与桌面共用 fx 名；只做小范围叠加，不假装 Live2D 表情）。 */
export const ROOM_PET_FX_TEXT = Object.freeze({
  star: '✦',
  laugh: '哈哈哈',
  cry: '呜呜',
  rage: '哼！',
  faint: '晕…',
  aggrieved: '委屈',
  speechless: '……',
  soul: '飘…',
});

/** 形态中文名（用户看得到的名字；不直接露出 pro/flash/whale）。 */
export const ROOM_PET_FORM_LABELS = Object.freeze({
  pro: '少女版',
  flash: 'Q 版',
  whale: '小鲸鱼',
});

/** 基准展示高（px）；实际高度按 manifest.forms.<form>.size 的比例算，不写死三形态同一方框。 */
export const ROOM_PET_BASE_HEIGHT = 112;

const FORMS = Object.freeze(['pro', 'flash', 'whale']);

const TASK_STATE_LABELS = Object.freeze({
  queued: '排队中',
  running: '正在做',
  waiting_confirm: '等你确认',
  paused: '暂停了',
  done: '做完了',
  failed: '没做成',
  interrupted: '被打断了',
  expired: '过期了',
});

/** 错误 code → 中文主句（hint 仍由服务端给，追加在后面；未知 code 回落 error 字段）。 */
const ERROR_TEXT = Object.freeze({
  PET_OFFLINE: 'ta 不在电脑前，等 ta 回来再试',
  PET_ACTION_COOLDOWN: 'ta 刚做完这个，歇一会儿再试',
  PET_RATE_LIMIT: '叫 ta 太频繁了，等一会儿再来',
  PET_QUIET: 'ta 现在很安静，先不打扰 ta',
  PET_FOCUS: 'ta 在专注做事，先不叫 ta',
  PET_FULLSCREEN: 'ta 正在全屏忙，先等一等',
  PET_WORKING: 'ta 正在忙，等这一小会儿',
  PET_BUSY: 'ta 现在正忙，等一等再试',
  PET_ACTION: '这个动作没做成',
  PET_MOTION: '这个动作 ta 现在做不了',
  PET_EXPRESSION: '这个表情没做成',
  PET_EXPRESSION_UNSUPPORTED: '这个表情 ta 当前的形象做不了',
  PET_NOT_READY: 'ta 还没准备好，等电脑端重启后再试',
  PET_COMPUTER_NO_LEASE: '电脑权限还没开：到电脑桌宠菜单里开「电脑权限」再派任务',
  PET_COMPUTER_TASK_BUSY: '电脑上正有一个任务在跑，等它做完',
  PET_COMPUTER_TASK_PAUSED: '电脑任务暂停着，先在电脑上继续或结束',
  PET_COMPUTER_TASK_EMPTY: '先写一句要 ta 在电脑上做的事',
  PET_COMPUTER_TASK_TOO_LONG: '任务写得太长了，拆小一点分两次派',
  PET_COMPUTER_TASK_NOT_READY: '电脑任务入口还没接好，等电脑端重启后再试',
  PET_COMPUTER_TASK_REJECTED: '电脑任务没发出去',
  PET_COMPUTER_TASK_DELIVERY: '电脑任务没送进主循环，等一会儿再试',
  PET_COMPUTER_NOT_READY: '电脑权限服务还没准备好，等电脑端重启后再试',
  PET_COMPUTER_NO_CHARACTER: '电脑上还没有当前角色，先到电脑端选一个角色',
  PET_COMPUTER_NOT_TASK: '这句不像电脑任务，换个说法再派',
  PET_ASSETS_MISSING: '电脑上的手机素材包还没生成',
  PET_ASSETS_CORRUPT: '电脑上的手机素材包校验没通过',
  PET_ASSET_NOT_FOUND: '素材包里没有这一项',
  PET_ASSET_MISSING: '素材文件不在了',
  PET_ASSET_CORRUPT: '素材校验没通过',
  MOBILE_ACTION_UNKNOWN: '电脑端还没更新到这一版，重启电脑端后再试',
  MOBILE_OFFLINE_READONLY: '电脑没开，暂时只能看',
  MOBILE_GATEWAY_OFF: '连不上电脑，确认电脑开着、手机和电脑在同一个 Wi-Fi',
  PET_ASSET_OFFLINE: '这个素材还没存到手机，连上电脑再看',
});

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function formOf(snapshot) {
  const reported = String(snapshot?.form || '').trim();
  return FORMS.includes(reported) ? reported : 'pro';
}

/**
 * 按素材包形态尺寸算展示框（宽高比 / 高度 / 脚底留白）。三个形态不塞进同一个方框：
 *   · 宽高比 = size.width / size.height（pro 640×720、flash 512×576、鲸鱼 384×256）；
 *   · 高度 = 基准高 × 画面高占比（2·h/(w+h)）× 桌面模型占窗比例（modelHeight/windowHeight，有才用）；
 *   · 脚底 = 高度 × (feetOffset − modelHeight) / feetOffset（保证脚踩在同一水平线上，不悬空/不切脚）。
 * 都不写死期望值，manifest 变了展示跟着变。
 * @param {object|null} formDoc `manifest.forms.<form>`
 * @returns {{aspect:number, heightPx:number, widthPx:number, floorPx:number}}
 */
export function roomPetLayout(formDoc) {
  const size = formDoc && typeof formDoc.size === 'object' && formDoc.size ? formDoc.size : {};
  const width = positiveNumber(size.width);
  const height = positiveNumber(size.height);
  const windowHeight = positiveNumber(size.windowHeight);
  const modelHeight = positiveNumber(size.modelHeight);
  const feetOffset = positiveNumber(size.feetOffset);
  const aspect = width > 0 && height > 0 ? width / height : 0.9;
  const lean = width > 0 && height > 0 ? (height / (width + height)) * 2 : 1;
  const windowFit = modelHeight > 0 && windowHeight > 0 ? modelHeight / windowHeight : 1;
  let heightPx = Math.round(ROOM_PET_BASE_HEIGHT * lean * windowFit);
  heightPx = Math.max(56, Math.min(160, heightPx));
  const floorPx = feetOffset > modelHeight && feetOffset > 0
    ? Math.max(0, Math.min(16, Math.round((heightPx * (feetOffset - modelHeight)) / feetOffset)))
    : 0;
  return {
    aspect: Math.round(aspect * 1000) / 1000,
    heightPx,
    widthPx: Math.max(1, Math.round(heightPx * aspect)),
    floorPx,
  };
}

/**
 * 在线/离线/连接中/未知（纯状态判定；时间由调用方用 formatClock 追加）。
 * `online:false` / `responsive:false` 都不许发命令（不排离线指令、不显示假回执）。
 * @returns {{kind:'online'|'away'|'stale'|'loading'|'offline'|'connecting', text:string, canCommand:boolean, at:number}}
 */
export function roomPetPresence({ snapshot = null, connection = '', lastAt = 0 } = {}) {
  const at = positiveNumber(lastAt) || 0;
  if (connection !== 'online') {
    const kind = connection === 'offline' ? 'offline' : 'connecting';
    const text = connection === 'offline'
      ? '电脑没开'
      : connection === 'unverified'
        ? '电脑身份待确认'
        : '正在连电脑…';
    return { kind, text, canCommand: false, at };
  }
  if (!snapshot) return { kind: 'loading', text: '正在看看 ta 在做什么…', canCommand: false, at: 0 };
  if (snapshot.online !== true) return { kind: 'away', text: 'ta 不在电脑前', canCommand: false, at };
  if (snapshot.responsive !== true) return { kind: 'stale', text: 'ta 在电脑上还没回神', canCommand: false, at };
  return { kind: 'online', text: 'ta 在电脑前', canCommand: true, at };
}

/** 她在做什么（动作/表情/动作链/飞行/藏起来/安静）；只用中文标签，不输出 chain id。 */
export function roomPetDoing(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const activity = snapshot.activity && typeof snapshot.activity === 'object' ? snapshot.activity : {};
  if (activity.visible === false) return 'ta 把桌宠先藏起来了';
  if (activity.chainActive === true || String(activity.chain || '').trim()) return 'ta 正在做一套动作';
  if (activity.flying === true) return 'ta 正在飞';
  const motion = String(activity.motion || '').trim().toLowerCase();
  const expression = String(activity.expression || '').trim().toLowerCase();
  if (motion && motion !== 'idle' && ROOM_PET_ACTION_LABELS[motion]) return `正在${ROOM_PET_ACTION_LABELS[motion]}`;
  if (expression && expression !== 'normal' && ROOM_PET_EXPRESSION_LABELS[expression]) {
    return `表情：${ROOM_PET_EXPRESSION_LABELS[expression]}`;
  }
  if (snapshot.state && snapshot.state.quiet === true) return 'ta 现在很安静';
  return motion === 'idle' ? 'ta 在待着' : 'ta 在忙自己的事';
}

/** 心情摘要（只读 inner 摘要里的 mood；没有任何情绪/情感数值）。 */
export function roomPetMood(snapshot) {
  const inner = snapshot && snapshot.inner && typeof snapshot.inner === 'object' ? snapshot.inner : null;
  if (!inner || inner.available !== true) return '';
  const label = ROOM_PET_MOOD_LABELS[String(inner.mood || '').trim().toLowerCase()] || '';
  if (!label) return '';
  const extra = inner.planDueSoon === true ? ' · 心里惦记着一件事' : '';
  return `心情：${label}${extra}`;
}

/** 电脑任务进度摘要（computer.task；summary 已由服务端脱敏）。 */
export function roomPetTaskLine(snapshot) {
  const task = snapshot && snapshot.computer && snapshot.computer.task && typeof snapshot.computer.task === 'object'
    ? snapshot.computer.task
    : null;
  if (!task) return '';
  const state = String(task.state || '');
  const label = TASK_STATE_LABELS[state];
  if (!label) return '';
  const total = Math.max(0, Math.min(50, Math.round(Number(task.totalSteps) || 0)));
  const step = Math.max(0, Math.min(total || 99, Math.round(Number(task.step) || 0)));
  let text = `电脑任务：${label}`;
  if (total > 0) text += ` ${step}/${total}`;
  const summary = String(task.summary || '').trim();
  if (summary) text += ` · ${summary}`;
  return text;
}

/**
 * 可展示的命令：在 helper `listPetCommands` 的基础上只保留有中文名的动作/表情
 * （chain:* 等内部 id 不出现），快速动作排在前面；缺素材的保留并标 available:false（置灰）。
 * @returns {{actions:Array<{id:string,label:string,assetId:string,available:boolean}>,
 *   expressions:Array<{id:string,label:string,assetId:string,fx:string,available:boolean}>}}
 */
export function roomPetCommands(snapshot, manifest) {
  const mapped = listPetCommands(snapshot, manifest);
  const quick = PET_QUICK_ACTIONS;
  const actions = [];
  const expressions = [];
  for (const item of Array.isArray(mapped.actions) ? mapped.actions : []) {
    const id = String(item?.id || '');
    const label = ROOM_PET_ACTION_LABELS[id];
    if (!label) continue;
    actions.push({ id, label, assetId: String(item.assetId || ''), available: item.available === true });
  }
  actions.sort((a, b) => {
    const ai = quick.indexOf(a.id);
    const bi = quick.indexOf(b.id);
    return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
  });
  for (const item of Array.isArray(mapped.expressions) ? mapped.expressions : []) {
    const id = String(item?.id || '');
    const label = ROOM_PET_EXPRESSION_LABELS[id];
    if (!label) continue;
    expressions.push({
      id,
      label,
      assetId: String(item.assetId || ''),
      fx: String(item.fx || ''),
      available: item.available === true,
    });
  }
  return { actions, expressions };
}

/** 错误 → 一句中文（主句按 code 映射，hint 追加；未知 code 回落 error 字段；绝不带堆栈/路径）。 */
export function roomPetErrorText(error) {
  const code = String(error?.code || '').trim();
  let text = ERROR_TEXT[code] || String(error?.error || '').trim() || '没做成，稍后再试';
  const hint = String(error?.hint || '').trim();
  if (hint && !text.includes(hint)) text += `（${hint}）`;
  return text.slice(0, 220);
}

/** 错误详情（给 note 的 title / 调试用；仍不含堆栈）。 */
export function roomPetErrorDetail(error) {
  return {
    code: String(error?.code || '').slice(0, 48),
    error: String(error?.error || '').slice(0, 160),
    hint: String(error?.hint || '').slice(0, 160),
  };
}

/** 形态缺失时的诚实说明（缺形态回退少女版，不假装是当前形态）。 */
export function roomPetFormNote(snapshot, manifest) {
  if (!manifest || typeof manifest !== 'object' || !manifest.forms || typeof manifest.forms !== 'object') return '';
  const reported = String(snapshot?.form || '').trim();
  const forms = manifest.forms;
  const known = FORMS.includes(reported) && Boolean(forms[reported]);
  if (known) return '';
  if (!forms.pro) return '这份手机素材包里没有 ta 现在形态的素材。';
  if (!reported) return '还没收到 ta 在电脑上的形态，先按少女版给你看。';
  if (!FORMS.includes(reported)) return '先按少女版给你看。';
  const label = ROOM_PET_FORM_LABELS[reported] || '这个形态';
  return `ta 在电脑上是${label}，这版手机还没有这个形态的素材，先按少女版给你看。`;
}

/** 形态中文名。 */
export function roomPetFormLabel(form) {
  return ROOM_PET_FORM_LABELS[String(form || '')] || ROOM_PET_FORM_LABELS.pro;
}

/** 夸张表情特效字（没有则不叠，不假装）。 */
export function roomPetFxText(fx) {
  return ROOM_PET_FX_TEXT[String(fx || '').trim().toLowerCase()] || '';
}

/**
 * 鲸鱼程序化动画参数（读 manifest.forms.whale.anim；缺字段回落包内默认值并夹紧）。不写死成固定秒数。
 * @returns {{tailMs:number, tailAmpPx:number, tailRoot:number, breathMs:number, breathScaleX:number,
 *   breathScaleY:number, blinkMs:number, blinkMinMs:number, blinkMaxMs:number}}
 */
export function roomPetWhaleAnim(manifest) {
  const formDoc = manifest && manifest.forms && manifest.forms.whale ? manifest.forms.whale : {};
  const anim = formDoc.anim && typeof formDoc.anim === 'object' ? formDoc.anim : {};
  const tail = anim.tail && typeof anim.tail === 'object' ? anim.tail : {};
  const breath = anim.breath && typeof anim.breath === 'object' ? anim.breath : {};
  const blink = anim.blink && typeof anim.blink === 'object' ? anim.blink : {};
  const blinkMinMs = Math.round(clampNumber(blink.minGapMs, 500, 60_000, 4000));
  const blinkMaxMs = Math.max(blinkMinMs, Math.round(clampNumber(blink.maxGapMs, 500, 120_000, 6000)));
  return {
    tailMs: Math.round(clampNumber(tail.ms, 600, 12_000, 2600)),
    tailAmpPx: clampNumber(tail.ampPx, 0, 24, 3),
    tailRoot: clampNumber(tail.rootX, 0, 1, 0.72),
    breathMs: Math.round(clampNumber(breath.ms, 600, 12_000, 3200)),
    breathScaleX: clampNumber(breath.scaleX, 0, 0.2, 0.004),
    breathScaleY: clampNumber(breath.scaleY, 0, 0.2, 0.018),
    blinkMs: Math.round(clampNumber(blink.durationMs, 40, 1000, 120)),
    blinkMinMs,
    blinkMaxMs,
  };
}

/** 把命令的 form 字段规整为 3 个已知形态（未知回落 pro，与 helper 同口径）。 */
export function roomPetFormOf(snapshot) {
  return formOf(snapshot);
}

export default {
  ROOM_PET_ACTION_LABELS,
  ROOM_PET_EXPRESSION_LABELS,
  ROOM_PET_MOOD_LABELS,
  ROOM_PET_FX_TEXT,
  ROOM_PET_FORM_LABELS,
  ROOM_PET_BASE_HEIGHT,
  ROOM_PET_NAME_FALLBACK,
  roomPetLayout,
  roomPetPresence,
  roomPetDoing,
  roomPetMood,
  roomPetTaskLine,
  roomPetCommands,
  roomPetErrorText,
  roomPetErrorDetail,
  roomPetFormNote,
  roomPetFormLabel,
  roomPetFxText,
  roomPetWhaleAnim,
  roomPetFormOf,
};
