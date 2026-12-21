#!/usr/bin/env node
/**
 * bake-frames.mjs —— P68-S6 烘焙工具链：RGBA PNG 序列 → 640×720·24fps 透明 WebM 帧包 + manifest。
 *
 * 为什么单独做一个工具：形象那边（S4/S5）会不断重导出，正式烘焙（S6）还要再来一遍；
 * 烘焙必须是**可复现、可门禁、幂等**的，不能每次手敲 ffmpeg、手填 manifest。这个工具由
 * `scripts/test-pet-bake.mjs` 用合成 fixture 走一遍完整链路（真编码、真 ffprobe、真 alpha 解码）。
 *
 * ── 输入（PSD2Live 导出请按这个约定给）────────────────────────────────────
 *   <in>/<action>/frame-0001.png … frame-NNNN.png     ← 8bit RGBA PNG，编号从 0001 起连续
 *   可选 `--actions actions.json`：{ "idle": { "dir": "idle", "loop": true, "oneShot": false, "label": "待机" }, … }
 *   `dir` 相对 `--in`（也接受绝对路径）；不给 --actions 时扫 --in 下的一级子目录（id=目录名）。
 *   所有动作、所有帧必须同尺寸（换尺寸 = 换取景，必须显式重烘）。
 *
 * ── 输出 ──────────────────────────────────────────────────────────────────
 *   <out>/<action>.webm   每动作一个 VP9 WebM，像素格式 yuva420p（alpha 真通道）
 *   <out>/manifest.json   schema 1，必须能过 `pet-app/src/renderer/frame-engine.js` 的 validateManifest()
 *   <out>/.bake.json      烘焙状态（参数 + 源帧 sha256 + 产物 sha256 + 实测 alpha），幂等/校验用
 *
 * ── 编码参数（本机 ffmpeg 6.1.1 实测）──────────────────────────────────────
 *   ffmpeg -framerate <fps> -start_number 1 -i <dir>/frame-%04d.png -an
 *          -c:v libvpx-vp9 -pix_fmt yuva420p -b:v 0 -crf <18-32，默认 28> -row-mt 1 -auto-alt-ref 0
 *          -fflags +bitexact <out>
 *   · `-pix_fmt yuva420p` + `-auto-alt-ref 0`：VP9 alpha 的两个关键坑（开着 alt-ref 会把
 *     alpha 帧当普通帧预测，alpha 会烂/丢；auto-alt-ref 0 是社区通行解法）。`-row-mt 1` 与
 *     alpha 在本机 ffmpeg 上实测可一起用。
 *   · `-fflags +bitexact`：Matroska muxer 默认写 DateUTC，同样输入两次输出字节不同；
 *     关掉后同输入两次编码 sha256 完全一致（P68-S6 实测）。
 *   · ffprobe 读流会报 `pix_fmt=yuv420p` + `alpha_mode=1`（WebM 的 alpha 存在 BlockAddition /
 *     AlphaMode 元素里，不在主轨 pix_fmt 上）；用 `-c:v libvpx-vp9` 解码后才是 `yuva420p`。
 *     所以"alpha 是真的"必须**解码实测**，不能只看容器字段——见 decodeAlphaPlane()。
 *
 * ── manifest 生成规则（唯一真相是 frame-engine.js，不自己发明字段）────────
 *   schema/id/name/license/source{width,height,fps,frames,format,bakedBy}/crop/ground/hit/
 *   actions[]/phaseActions。
 *   · `source` = 烘焙后的产品尺寸（crop+scale 之后），`crop` = 0,0,width,height（产品已经是
 *     最终取景，引擎不再二次裁）；玩家端 300×340 内容区由引擎 fitRect 等比放置。
 *   · `ground.feetOffset` **实测**：取 idle.webm 首帧 alpha（libvpx 解码）里 alpha≥12 的最低行
 *     bottom，按引擎 fitRect 的口径换到 300×340 内容区：
 *         factor = min(300/宽, 340/高)；top = (340-高×factor)/2
 *         feetOffset = round((bottom+1)×factor + top)     ← +1 是"行号→底边"，与 aboutme 包同口径
 *     `modelHeight = round((bottom-top+1)×factor)`；同时记 maskTopRow/maskBottomRow/左右列。
 *   · `hit.parts` 是**保守矩形**（由 idle 首帧 alpha bbox 切：head 上 45% / feet 下 20% /
 *     body 全框），partsSource 明确写"待 S7 按新取景重标"，不是人工标注。
 *   · `phaseActions` 按已有动作映射：work/thinking/tool/helper→work（没有就 idle）；
 *     done→done；failed/caught→scared；其余→idle。键名与引擎 SCENE_ACTIONS/phase 表一致。
 *   · 生成后立刻用引擎自己的 validateManifest() 校验，不通过就 `PET_BAKE_MANIFEST_INVALID`。
 *
 * ── 幂等 / 可校验 ─────────────────────────────────────────────────────────
 *   · 每个动作的"源指纹" = sha256(工具版本 + 生效参数 + 动作声明 + 每帧文件名/sha256)。
 *   · `.bake.json` 记源指纹 + 产物 sha256/字节/ffprobe 数字/实测 alpha；不带 --rebuild 时
 *     源指纹与产物 sha256 都对上就 `skip`（不重编）。
 *   · `--check` **不写盘**：ffprobe 每个产物（编码/宽高/像素格式或 AlphaMode/r_frame_rate/
 *     帧数/时长）+ 解首帧 alpha 实测 + 源指纹/产物 sha256/manifest sha256/feetOffset 复核 +
 *     `crf` 指纹（.bake.json 有记录就比、换了 crf 判死；旧包没记录只警告）；
 *     任何一项不符 → exit 1 并打印人读原因（源变了也会判死，提示重烘）。
 *   · 写 manifest/.bake.json **之前**再算一遍逐帧 sha256，与开工快照不一致 → `PET_BAKE_SOURCE_CHANGED`
 *     （编码期间源被重导会让实际编进 webm 的像素与快照对不上；此时不写两个清单文件，重跑一次即可）。
 *   · `--rebuild` 强制重编；`--dry-run` 只打印计划不写盘（也不建输出目录）。
 *
 * ── 错误码（都带 hint）────────────────────────────────────────────────────
 *   PET_BAKE_NO_FFMPEG / PET_BAKE_NO_FRAMES / PET_BAKE_SIZE_MISMATCH /
 *   PET_BAKE_MANIFEST_INVALID / PET_BAKE_ENCODE_FAILED / PET_BAKE_SOURCE_CHANGED
 *   （帧不是 8bit RGBA PNG 归 MANIFEST_INVALID：帧规格不符合帧包协议；
 *     帧编号不连续/目录为空/**源帧在扫描后被删或读不到**归 NO_FRAMES，并点名动作+第几帧；
 *     编码期间源帧被改写归 SOURCE_CHANGED，写 manifest/.bake.json 之前判死。）
 *
 * 用法：
 *   node plugins/dsh-genzai-sim-agi/pet-app/tools/bake-frames.mjs \
 *     --in <帧序列目录> --out <包目录> --id genzai-whale \
 *     [--fps 24] [--crf 28] [--size 640x720] [--crop x,y,w,h] [--only idle,walk] \
 *     [--actions actions.json] [--name 名字] [--license 授权] [--attribution 署名] \
 *     [--check] [--rebuild] [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_FILE = path.join(HERE, '..', 'src', 'renderer', 'frame-engine.js');
const require = createRequire(import.meta.url);

/** 工具/状态格式版本；改了 manifest 生成规则或编码参数就必须 +1（旧 .bake.json 自动失效）。 */
const TOOL_VERSION = 1;
/** 引擎的内容区（character.js：300×340）；manifest.ground.windowSize 与取景口径都用它。 */
const WINDOW = Object.freeze({ width: 300, height: 340 });
/** 与 aboutme 包一致：256 命中掩膜、alpha≥12 算可见。 */
const MASK_SIZE = 256;
const MASK_THRESHOLD = 12;
const DEFAULT_FPS = 24;
const DEFAULT_CRF = 28;
const ENCODER = 'libvpx-vp9';
const PIX_FMT = 'yuva420p';
const ACTION_ID_RE = /^[a-z][a-z0-9-]{0,23}$/;
const FRAME_NAME_RE = /^frame-(\d{4})\.png$/;
const FRAME_PATTERN = 'frame-%04d.png';
const PHASES = Object.freeze([
  ['thinking', 'work'], ['tool', 'work'], ['helper', 'work'],
  ['waiting', 'idle'], ['asking', 'idle'], ['queued', 'idle'],
  ['done', 'done'], ['failed', 'scared'], ['caught', 'scared'], ['idle', 'idle'],
]);
const LABELS = Object.freeze({
  idle: '待机',
  walk: '走路',
  run: '奔跑',
  click: '点击回应',
  drag: '被拖拽',
  work: '工作',
  sleep: '小憩',
  scared: '被吓一跳',
  done: '雀跃庆祝',
  wave: '挥手',
  pat: '摸摸',
  poke: '戳一下',
  blink: '眨眼',
  peek: '偷看',
  think: '思考',
  jump: '跳一下',
});

const USAGE = `用法：
  node plugins/dsh-genzai-sim-agi/pet-app/tools/bake-frames.mjs \\
    --in <帧序列目录> --out <包目录> --id <包 id> \\
    [--fps 24] [--crf 28] [--size 640x720] [--crop x,y,w,h] [--only idle,walk] \\
    [--actions actions.json] [--name 名字] [--license 授权] [--attribution 署名] \\
    [--check] [--rebuild] [--dry-run]

输入约定：
  <in>/<action>/frame-0001.png … frame-NNNN.png（8bit RGBA，编号从 0001 起连续，所有帧同尺寸）
  --actions JSON：{ "idle": { "dir": "idle", "loop": true, "oneShot": false, "label": "待机" }, … }
  （dir 相对 --in；不给 --actions 时扫 --in 的一级子目录，id=目录名）

输出：<out>/<action>.webm（VP9+yuva420p）、<out>/manifest.json（schema 1）、<out>/.bake.json（状态）
  --crf      18–32，默认 28；换 crf 会改变源指纹 → 全部重编（写进 .bake.json 供 --check 复核）。
  --check    只校验不写盘；--rebuild 强制重编；--dry-run 只打印计划。
  idle 必须存在且 loop（引擎必需）；--only 不能排除 idle。`;

class BakeError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.code = code;
    this.hint = hint || '';
  }
}

function fail(code, message, hint) {
  throw new BakeError(code, message, hint);
}

function usageError(message) {
  throw new BakeError('USAGE', message, USAGE);
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDir(file) {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** child 是否等于 parent 或在 parent 里面（用于把 --out 从 --in 的子目录扫描里排除）。 */
function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 目录里是否至少有一张 frame-NNNN.png（自动发现时用它区分"动作目录"和杂物目录）。 */
function hasFrameFile(dir) {
  try {
    return fs.readdirSync(dir).some((name) => FRAME_NAME_RE.test(name));
  } catch {
    return false;
  }
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

/** 读一帧的 sha256；源帧丢了/读不到统一成 PET_BAKE_NO_FRAMES，并点名动作 + 第几帧（不甩裸 ENOENT）。 */
function hashFrame(action, index, file) {
  try {
    return sha256File(file);
  } catch (error) {
    const code = error && error.code ? error.code : '';
    const reason = code || (error && error.message ? error.message : String(error));
    fail('PET_BAKE_NO_FRAMES',
      `动作 ${action.id} 缺第 ${index} 帧（${path.basename(file)}）：${reason}`,
      code === 'ENOENT'
        ? '帧文件在扫描后消失了：导出/重导可能正在覆盖 frames/<动作>/；等它写完、目录静止后再烘'
        : '确认帧文件存在且可读（没有被占用/权限挡住），再重跑');
  }
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function stderrTail(result, limit = 600) {
  const text = String(result && (result.stderr || (result.error && result.error.message)) || '').trim();
  return text.length > limit ? text.slice(-limit) : text;
}

// ── 源指纹 / 写盘前复核（导出给门禁做纯函数测试）──────────────────────────

/** 取一次源帧快照：逐动作、逐帧 [{name, sha256}]。源帧缺失 → PET_BAKE_NO_FRAMES（带动作/帧号）。 */
export function snapshotSourceFrames(actions) {
  return actions.map((action) => ({
    id: action.id,
    frames: action.files.map((file, index) => ({ name: path.basename(file), sha256: hashFrame(action, index + 1, file) })),
  }));
}

/** 纯比较两份快照：返回 [{id, changed[], missing[], added[]}]（按文件名）。 */
export function diffSourceSnapshots(before, after) {
  const issues = [];
  const beforeMap = new Map((before || []).map((item) => [item.id, item]));
  const afterMap = new Map((after || []).map((item) => [item.id, item]));
  for (const [id, old] of beforeMap) {
    const now = afterMap.get(id);
    if (!now) {
      issues.push({ id, changed: [], missing: old.frames.map((frame) => frame.name), added: [] });
      continue;
    }
    const oldByName = new Map(old.frames.map((frame) => [frame.name, frame.sha256]));
    const nowByName = new Map(now.frames.map((frame) => [frame.name, frame.sha256]));
    const changed = old.frames.filter((frame) => nowByName.has(frame.name) && nowByName.get(frame.name) !== frame.sha256)
      .map((frame) => frame.name);
    const missing = old.frames.filter((frame) => !nowByName.has(frame.name)).map((frame) => frame.name);
    const added = now.frames.filter((frame) => !oldByName.has(frame.name)).map((frame) => frame.name);
    if (changed.length || missing.length || added.length) issues.push({ id, changed, missing, added });
  }
  for (const [id, now] of afterMap) {
    if (!beforeMap.has(id)) issues.push({ id, changed: [], missing: [], added: now.frames.map((frame) => frame.name) });
  }
  return issues;
}

/**
 * 写 manifest 之前复核：重算逐帧 sha256，与开工快照不一致 → PET_BAKE_SOURCE_CHANGED。
 * 编码期间源被重导时，实际编进 webm 的像素与快照对不上——这里判死，且**不写** manifest/.bake.json。
 */
export function assertSourcesUnchanged(actions, snapshot) {
  const after = snapshotSourceFrames(actions);
  const issues = diffSourceSnapshots(snapshot, after);
  if (issues.length) {
    const summary = issues.map((issue) => `${issue.id}（改 ${issue.changed.length}、少 ${issue.missing.length}、多 ${issue.added.length}）`).join('；');
    fail('PET_BAKE_SOURCE_CHANGED',
      `源帧在烘焙过程中被改写：${summary}`,
      '本次没有写 manifest/.bake.json；等导出完成、源目录静止后重跑一次烘焙（未变动作会 skip）');
  }
  return after;
}

// ── 参数解析 ───────────────────────────────────────────────────────────────

const FLAGS = new Set(['check', 'rebuild', 'dry-run', 'help', 'commercial-use']);
const VALUED = new Set(['in', 'out', 'id', 'fps', 'crf', 'size', 'crop', 'only', 'actions', 'name', 'license', 'attribution']);

function parseArgs(argv) {
  const opts = { fps: DEFAULT_FPS, crf: DEFAULT_CRF, size: null, crop: null, only: null, actions: '', name: '', license: '', attribution: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (!raw.startsWith('--')) usageError(`不认识的参数：${raw}`);
    let key = raw.slice(2);
    let value;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      value = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (FLAGS.has(key)) {
      if (value !== undefined) usageError(`--${key} 是开关，不带值`);
      opts[key === 'dry-run' ? 'dryRun' : key === 'commercial-use' ? 'commercialUse' : key] = true;
      continue;
    }
    if (!VALUED.has(key)) usageError(`不认识的参数：--${key}`);
    if (value === undefined) {
      index += 1;
      value = argv[index];
    }
    if (value === undefined) usageError(`--${key} 需要一个值`);
    opts[key] = value;
  }
  return opts;
}

function parseInteger(value, label, min, max) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) usageError(`${label} 必须是 ${min}–${max} 的整数：${value}`);
  return num;
}

function parseSize(value) {
  const match = /^(\d{2,5})x(\d{2,5})$/.exec(String(value));
  if (!match) usageError(`--size 格式是 宽x高（如 640x720）：${value}`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

function parseCrop(value) {
  const match = /^(\d+),(\d+),(\d+),(\d+)$/.exec(String(value));
  if (!match) usageError(`--crop 格式是 x,y,w,h（如 160,0,320,360）：${value}`);
  return { x: Number(match[1]), y: Number(match[2]), w: Number(match[3]), h: Number(match[4]) };
}

function parseOnly(value) {
  const ids = String(value).split(',').map((item) => item.trim()).filter(Boolean);
  if (!ids.length) usageError('--only 至少要给一个动作 id');
  // 排序成规范形式：--only idle,walk 与 --only walk,idle 是同一件事，--check 不能因此判死。
  return [...new Set(ids)].sort();
}

// ── 外部工具 ───────────────────────────────────────────────────────────────

function exeName(name) {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

function whichOnPath(name) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exeName(name));
    if (isFile(candidate)) return candidate;
  }
  return '';
}

/** 可覆盖：GENZAI_FFMPEG / GENZAI_FFPROBE；否则 PATH → 本机约定目录。找不到返回 ''。 */
function lookupFfmpeg() {
  const env = String(process.env.GENZAI_FFMPEG || '').trim();
  if (env) return isFile(path.resolve(env)) ? path.resolve(env) : '';
  const candidates = [whichOnPath('ffmpeg'), path.join('<本机路径>', exeName('ffmpeg'))];
  return candidates.find(isFile) || '';
}

function lookupFfprobe(ffmpeg) {
  const env = String(process.env.GENZAI_FFPROBE || '').trim();
  if (env) return isFile(path.resolve(env)) ? path.resolve(env) : '';
  if (!ffmpeg) return whichOnPath('ffprobe');
  const sibling = path.join(path.dirname(ffmpeg), exeName('ffprobe'));
  return (isFile(sibling) ? sibling : '') || whichOnPath('ffprobe');
}

function needFfmpeg() {
  const ffmpeg = lookupFfmpeg();
  if (!ffmpeg) {
    fail('PET_BAKE_NO_FFMPEG', '找不到 ffmpeg', '设 GENZAI_FFMPEG=<绝对路径>，或把 ffmpeg 放进 PATH；ffprobe 必须与它同目录（或用 GENZAI_FFPROBE 单独指定）');
  }
  return ffmpeg;
}

function needFfprobe(ffmpeg) {
  const ffprobe = lookupFfprobe(ffmpeg);
  if (!ffprobe) {
    fail('PET_BAKE_NO_FFMPEG', `找不到 ffprobe（ffmpeg 在 ${ffmpeg}）`, 'ffprobe 与 ffmpeg 同目录，或用 GENZAI_FFPROBE 指定');
  }
  return ffprobe;
}

/** ffprobe 一个 WebM：编码/宽高/像素格式/AlphaMode/fps/帧数/时长。失败返回 { error }。 */
function probeVideo(ffprobe, file) {
  const result = spawnSync(ffprobe, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-count_frames',
    '-show_entries',
    'stream=codec_name,width,height,pix_fmt,r_frame_rate,avg_frame_rate,nb_read_frames,nb_frames:stream_tags=alpha_mode:format=duration',
    '-of', 'json',
    file,
  ], { encoding: 'utf8', timeout: 5 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    return { error: stderrTail(result) || `ffprobe exit ${result.status}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout || '{}');
  } catch (error) {
    return { error: `ffprobe 输出不是 JSON：${error.message}` };
  }
  const stream = parsed.streams && parsed.streams[0];
  if (!stream) return { error: 'ffprobe 找不到视频流' };
  const tags = stream.tags || {};
  const rate = String(stream.r_frame_rate || stream.avg_frame_rate || '0/1').split('/');
  const fpsNum = Number(rate[0]);
  const fpsDen = Number(rate[1]) || 1;
  const frames = Number(stream.nb_read_frames || stream.nb_frames || 0);
  const duration = Number(parsed.format && parsed.format.duration);
  return {
    codec: String(stream.codec_name || ''),
    width: Number(stream.width || 0),
    height: Number(stream.height || 0),
    pixFmt: String(stream.pix_fmt || ''),
    alphaMode: String(tags.alpha_mode || tags.ALPHA_MODE || '') === '1',
    fps: fpsDen ? fpsNum / fpsDen : 0,
    fpsText: `${fpsNum}/${fpsDen}`,
    frames,
    duration: Number.isFinite(duration) ? duration : NaN,
  };
}

/**
 * 用 libvpx-vp9 解码器解第一帧的 alpha 平面（8bit gray）。
 * 关键：ffmpeg 默认的 vp9 解码器**不吐** alpha（pix_fmt 会是 yuv420p，alpha 全 255）；
 * 必须显式 `-c:v libvpx-vp9` 才会输出 yuva420p / 真 alpha 平面。返回 { plane } 或 { error }。
 */
function decodeAlphaPlane(ffmpeg, file, width, height) {
  const result = spawnSync(ffmpeg, [
    '-v', 'error',
    '-c:v', 'libvpx-vp9',
    '-i', file,
    '-frames:v', '1',
    '-vf', 'alphaextract,format=gray',
    '-f', 'rawvideo',
    'pipe:1',
  ], { timeout: 2 * 60 * 1000, maxBuffer: Math.max(64 * 1024 * 1024, width * height + 1024) });
  if (result.error || result.status !== 0) {
    return { error: stderrTail(result) || `ffmpeg exit ${result.status}` };
  }
  const plane = result.stdout;
  if (!plane || plane.length !== width * height) {
    return { error: `alpha 平面大小不对：${plane ? plane.length : 0} ≠ ${width * height}（alpha 可能不是真通道）` };
  }
  return { plane };
}

/** alpha 平面统计：bbox（alpha≥threshold）+ 透明像素占比。 */
function alphaPlaneStats(plane, width, height, threshold) {
  let top = -1;
  let bottom = -1;
  let left = -1;
  let right = -1;
  let transparent = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = plane[y * width + x];
      if (alpha < threshold) {
        transparent += 1;
        continue;
      }
      if (top < 0) top = y;
      bottom = y;
      if (left < 0 || x < left) left = x;
      if (x > right) right = x;
    }
  }
  const total = width * height;
  return {
    total,
    topRow: top,
    bottomRow: bottom,
    leftCol: left,
    rightCol: right,
    transparent,
    transparentRatio: round4((total ? transparent / total : 0)),
    opaqueRatio: round4((total ? (total - transparent) / total : 0)),
  };
}

// ── 帧序列 ─────────────────────────────────────────────────────────────────

function readPngHeader(action, index, file) {
  const size = 26;
  const buf = Buffer.alloc(size);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, size, 0);
  } catch (error) {
    const code = error && error.code ? error.code : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      fail('PET_BAKE_NO_FRAMES', `动作 ${action.id} 缺第 ${index} 帧（${path.basename(file)}）：${code}`,
        '帧文件在扫描后消失了：导出/重导可能正在覆盖 frames/<动作>/；等它写完、目录静止后再烘');
    }
    fail('PET_BAKE_MANIFEST_INVALID', `读不了动作 ${action.id} 的第 ${index} 帧：${path.basename(file)}（${code || error.message}）`,
      '帧必须是完整、可读的 8bit RGBA PNG（被杀毒/同步盘占用也会读失败）');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!signature.every((byte, index) => buf[index] === byte)) {
    fail('PET_BAKE_MANIFEST_INVALID', `不是 PNG：${file}`, '帧必须是 8bit RGBA PNG（PSD2Live 请导出 PNG 序列）');
  }
  if (buf.toString('latin1', 12, 16) !== 'IHDR') {
    fail('PET_BAKE_MANIFEST_INVALID', `PNG 缺少 IHDR：${file}`, 'PNG 可能损坏或不是标准文件');
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
  };
}

function assertRgba(header, file) {
  if (header.bitDepth !== 8 || header.colorType !== 6) {
    fail('PET_BAKE_MANIFEST_INVALID',
      `帧不是 8bit RGBA PNG：${file}（bitDepth=${header.bitDepth}, colorType=${header.colorType}）`,
      '帧包要求 PNG colorType=6（RGBA）/ bitDepth=8；索引色/灰度请先转 RGBA（PSD2Live 导出时勾透明）');
  }
}

function listFrames(action) {
  if (!isDir(action.dir)) {
    fail('PET_BAKE_NO_FRAMES', `动作 ${action.id} 的帧目录不存在：${action.dir}`,
      `导出约定：<in>/${action.id}/frame-0001.png 起连续编号；--actions 的 dir 相对 --in`);
  }
  let names;
  try {
    names = fs.readdirSync(action.dir).filter((name) => FRAME_NAME_RE.test(name)).sort();
  } catch (error) {
    const code = error && error.code ? error.code : '';
    fail('PET_BAKE_NO_FRAMES', `动作 ${action.id} 的帧目录读不了：${action.dir}（${code || error.message}）`,
      code === 'ENOENT'
        ? '目录在扫描后消失了：导出/重导可能正在搬目录；等它写完再烘'
        : '确认目录存在且可读');
  }
  if (!names.length) {
    fail('PET_BAKE_NO_FRAMES', `动作 ${action.id} 的目录里没有 frame-0001.png：${action.dir}`,
      '帧文件名必须是 frame-0001.png / frame-0002.png …（4 位零填充、小写 .png）');
  }
  for (let index = 0; index < names.length; index += 1) {
    const expected = `frame-${String(index + 1).padStart(4, '0')}.png`;
    if (names[index] !== expected) {
      fail('PET_BAKE_NO_FRAMES', `动作 ${action.id} 的帧编号不连续：期望 ${expected}，实际 ${names[index]}`,
        'frame-NNNN 必须从 0001 起连续；缺帧请补，别留空洞（ffmpeg -i frame-%04d.png 遇洞会停）');
    }
  }
  return names.map((name) => path.join(action.dir, name));
}

function normalizeAction(id, item, inputDir) {
  if (!ACTION_ID_RE.test(id)) {
    fail('PET_BAKE_MANIFEST_INVALID', `动作 id 非法：${id}`,
      'id 规则（引擎 ACTION_ID_RE）：小写字母开头，只含小写字母/数字/短横线，最多 24 字');
  }
  if (item !== undefined && (item === null || typeof item !== 'object' || Array.isArray(item))) {
    fail('PET_BAKE_MANIFEST_INVALID', `--actions 里的动作 ${id} 不是对象`, '期望 { "dir": "idle", "loop": true, "oneShot": false, "label": "待机" }');
  }
  const raw = item || {};
  const oneShot = raw.oneShot === true;
  if (oneShot && raw.loop === true) {
    fail('PET_BAKE_MANIFEST_INVALID', `动作 ${id} 同时 oneShot 与 loop=true`, '一个动作只能二选一：循环（loop）或一次性（oneShot）');
  }
  const loop = oneShot ? false : raw.loop !== false;
  const dir = raw.dir
    ? (path.isAbsolute(String(raw.dir)) ? path.resolve(String(raw.dir)) : path.resolve(inputDir, String(raw.dir)))
    : path.resolve(inputDir, id);
  const label = String(raw.label || LABELS[id] || id).slice(0, 24);
  return { id, dir, loop, oneShot, label };
}

function sortIdleFirst(actions) {
  const idle = actions.filter((action) => action.id === 'idle');
  const rest = actions.filter((action) => action.id !== 'idle');
  return idle.concat(rest);
}

function discoverActions(opts, inputDir) {
  if (!isDir(inputDir)) {
    fail('PET_BAKE_NO_FRAMES', `--in 不是目录：${inputDir}`, '--in 指向"每个动作一个子目录"的帧序列根目录');
  }
  let actions;
  if (opts.actions) {
    const actionsFile = path.resolve(opts.actions);
    if (!isFile(actionsFile)) {
      fail('PET_BAKE_MANIFEST_INVALID', `--actions 文件不存在：${actionsFile}`, '期望 JSON：{"idle":{"dir":"idle","loop":true,"oneShot":false,"label":"待机"}}');
    }
    let raw;
    try {
      raw = readJsonFile(actionsFile);
    } catch (error) {
      fail('PET_BAKE_MANIFEST_INVALID', `--actions 不是合法 JSON：${error.message}`, '检查逗号/引号；值是对象 {dir,loop,oneShot,label}');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      fail('PET_BAKE_MANIFEST_INVALID', '--actions 顶层必须是对象：{动作 id: {…}}', '数组不算；键就是动作 id');
    }
    actions = Object.entries(raw).map(([id, item]) => normalizeAction(id, item, inputDir));
  } else {
    const outDir = opts.out ? path.resolve(opts.out) : '';
    const dirs = fs.readdirSync(inputDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      // --out 可能就放在 --in 里面（方便）；别把产物目录/杂项目录当成动作。
      .filter((name) => !outDir || !isInside(path.resolve(inputDir, name), outDir))
      .filter((name) => hasFrameFile(path.resolve(inputDir, name)));
    actions = dirs.map((id) => normalizeAction(id, {}, inputDir));
  }
  actions = sortIdleFirst(actions);
  if (!actions.length) {
    fail('PET_BAKE_NO_FRAMES', `--in 下没有任何动作目录：${inputDir}`, '至少要有 idle/frame-0001.png；目录名=动作 id');
  }
  if (opts.only) {
    for (const id of opts.only) {
      if (!actions.some((action) => action.id === id)) {
        fail('PET_BAKE_MANIFEST_INVALID', `--only 里的动作不存在：${id}`, `可用动作：${actions.map((action) => action.id).join('、')}`);
      }
    }
    actions = actions.filter((action) => opts.only.includes(action.id));
  }
  if (!actions.some((action) => action.id === 'idle')) {
    fail('PET_BAKE_MANIFEST_INVALID', '帧包里没有 idle 动作',
      '引擎 validateManifest() 要求必须有 idle；--only 不能排除 idle（未变的动作会自动 skip，不必担心重编）');
  }
  const idle = actions.find((action) => action.id === 'idle');
  if (idle.oneShot) {
    fail('PET_BAKE_MANIFEST_INVALID', 'idle 不能是 oneShot', '待机必须 loop=true（动作导演靠它回 home）');
  }
  return actions;
}

/** 读所有动作的所有帧头：必须 RGBA、同动作同尺寸、跨动作同尺寸。返回源尺寸。 */
function inspectFrames(actions) {
  let source = null;
  for (const action of actions) {
    action.files = listFrames(action);
    let frameSize = null;
    for (let index = 0; index < action.files.length; index += 1) {
      const file = action.files[index];
      const header = readPngHeader(action, index + 1, file);
      assertRgba(header, file);
      if (!frameSize) frameSize = { width: header.width, height: header.height };
      if (header.width !== frameSize.width || header.height !== frameSize.height) {
        fail('PET_BAKE_SIZE_MISMATCH',
          `动作 ${action.id} 的帧尺寸不一致：${path.basename(file)} 是 ${header.width}×${header.height}，首帧是 ${frameSize.width}×${frameSize.height}`,
          '同一动作的帧必须同尺寸；PSD2Live 重导出时别混用不同画幅');
      }
    }
    if (source && (frameSize.width !== source.width || frameSize.height !== source.height)) {
      fail('PET_BAKE_SIZE_MISMATCH',
        `动作 ${action.id} 的帧尺寸 ${frameSize.width}×${frameSize.height} 与其它动作 ${source.width}×${source.height} 不一致`,
        '帧包只有一个输出尺寸；所有动作必须同画幅（换画幅=换包）');
    }
    source = source || frameSize;
    action.frames = frameSize;
  }
  return source;
}

// ── 布局 / 参数 / 指纹 ─────────────────────────────────────────────────────

function resolveLayout(opts, source) {
  let crop = null;
  if (opts.crop) {
    const { x, y, w, h } = opts.crop;
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > source.width || y + h > source.height) {
      fail('PET_BAKE_SIZE_MISMATCH',
        `--crop ${x},${y},${w},${h} 超出帧范围 ${source.width}×${source.height}`,
        'crop=x,y,w,h，必须完整落在源帧内；不确定就不传 --crop');
    }
    if (!(x === 0 && y === 0 && w === source.width && h === source.height)) crop = { x, y, w, h };
  }
  const croppedW = crop ? crop.w : source.width;
  const croppedH = crop ? crop.h : source.height;
  const outW = opts.size ? opts.size.width : croppedW;
  const outH = opts.size ? opts.size.height : croppedH;
  if (outW % 2 !== 0 || outH % 2 !== 0) {
    fail('PET_BAKE_SIZE_MISMATCH', `输出尺寸 ${outW}×${outH} 有奇数边`,
      'VP9 的 yuva420p 是 4:2:0，宽高必须是偶数；用 --size 给偶数尺寸或裁成偶数');
  }
  const filters = [];
  if (crop) filters.push(`crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`);
  if (outW !== croppedW || outH !== croppedH) filters.push(`scale=${outW}:${outH}:flags=lanczos`);
  return { sourceWidth: source.width, sourceHeight: source.height, crop, width: outW, height: outH, filters };
}

function buildParams(opts, layout) {
  return {
    fps: opts.fps,
    width: layout.width,
    height: layout.height,
    input: { width: layout.sourceWidth, height: layout.sourceHeight },
    crop: layout.crop,
    filters: layout.filters,
    encoder: ENCODER,
    codec: 'vp9',
    pixFmt: PIX_FMT,
    crf: opts.crf,
    rowMt: 1,
    autoAltRef: 0,
    bitexact: true,
    only: opts.only || null,
    window: { width: WINDOW.width, height: WINDOW.height },
    maskSize: MASK_SIZE,
    maskThreshold: MASK_THRESHOLD,
  };
}

function actionStateHash(params, action) {
  return sha256(JSON.stringify({
    toolVersion: TOOL_VERSION,
    params,
    action: {
      id: action.id,
      loop: action.loop,
      oneShot: action.oneShot,
      label: action.label,
      frames: action.frameHashes,
    },
  }));
}

function computeStateHashes(ctx) {
  for (const action of ctx.actions) {
    action.frameHashes = action.files.map((file, index) => ({ name: path.basename(file), sha256: hashFrame(action, index + 1, file) }));
    action.stateHash = actionStateHash(ctx.params, action);
  }
  // 开工快照：写 manifest 前要用它复核「编码期间源帧有没有被改」（见 assertSourcesUnchanged）。
  ctx.sourceSnapshot = ctx.actions.map((action) => ({ id: action.id, frames: action.frameHashes }));
  ctx.sourceHash = sha256(JSON.stringify({
    toolVersion: TOOL_VERSION,
    params: ctx.params,
    actions: ctx.actions.map((action) => [action.id, action.stateHash]),
  }));
}

// ── manifest ───────────────────────────────────────────────────────────────

function loadEngine() {
  try {
    return require(ENGINE_FILE);
  } catch (error) {
    fail('PET_BAKE_MANIFEST_INVALID', `加载 frame-engine.js 失败：${error.message}`,
      `manifest 校验必须以 ${ENGINE_FILE} 为准；确认插件目录完整`);
  }
}

function displayGeometry(width, height) {
  const factor = Math.min(WINDOW.width / width, WINDOW.height / height);
  return {
    factor,
    left: (WINDOW.width - width * factor) / 2,
    top: (WINDOW.height - height * factor) / 2,
  };
}

function buildHitBoxes(measure, layout) {
  const display = displayGeometry(layout.width, layout.height);
  const x0 = clamp01((display.left + measure.leftCol * display.factor) / WINDOW.width);
  const x1 = clamp01((display.left + (measure.rightCol + 1) * display.factor) / WINDOW.width);
  const y0 = clamp01((display.top + measure.topRow * display.factor) / WINDOW.height);
  const y1 = clamp01((display.top + (measure.bottomRow + 1) * display.factor) / WINDOW.height);
  const w = Math.max(0.02, x1 - x0);
  const h = Math.max(0.02, y1 - y0);
  const x = Math.min(x0, 1 - w);
  const y = Math.min(y0, 1 - h);
  const rect = (rx, ry, rw, rh) => {
    const bx = round4(clamp01(rx));
    const by = round4(clamp01(ry));
    return { x: bx, y: by, w: round4(Math.max(0.01, Math.min(rw, 1 - bx))), h: round4(Math.max(0.01, Math.min(rh, 1 - by))) };
  };
  return {
    parts: [
      { id: 'head', shape: 'rect', ...rect(x, y, w, h * 0.45) },
      { id: 'feet', shape: 'rect', ...rect(x, y + h * 0.8, w, h * 0.2) },
      { id: 'body', shape: 'rect', ...rect(x, y, w, h) },
    ],
    fallback: [
      { id: 'head', shape: 'rect', ...rect(x, y, w, h * 0.4) },
      { id: 'body', shape: 'rect', ...rect(x, y, w, h) },
    ],
  };
}

function buildPhaseActions(ids) {
  const has = (id) => ids.includes(id);
  const work = has('work') ? 'work' : 'idle';
  const done = has('done') ? 'done' : 'idle';
  const scared = has('scared') ? 'scared' : 'idle';
  const table = { work, done, scared };
  const out = {};
  for (const [phase, base] of PHASES) out[phase] = base === 'work' ? table.work : base === 'done' ? table.done : base === 'scared' ? table.scared : base;
  return out;
}

function buildMeasure(action, stats, layout) {
  const display = displayGeometry(layout.width, layout.height);
  const feetOffset = Math.round((stats.bottomRow + 1) * display.factor + display.top);
  const modelHeight = Math.round((stats.bottomRow - stats.topRow + 1) * display.factor);
  return {
    topRow: stats.topRow,
    bottomRow: stats.bottomRow,
    leftCol: stats.leftCol,
    rightCol: stats.rightCol,
    transparentRatio: stats.transparentRatio,
    alphaThreshold: MASK_THRESHOLD,
    feetOffset,
    modelHeight,
    display: { factor: round4(display.factor), left: round4(display.left), top: round4(display.top) },
  };
}

function buildManifest(ctx, idleRecord, idleMeasure) {
  const { opts, layout, actions } = ctx;
  const hit = buildHitBoxes(idleMeasure, layout);
  const actionsManifest = actions.map((action) => ({
    id: action.id,
    file: `${action.id}.webm`,
    label: action.label,
    loop: action.loop === true,
    oneShot: action.oneShot === true,
  }));
  const ids = actionsManifest.map((action) => action.id);
  const display = displayGeometry(layout.width, layout.height);
  const groundSource = `idle.webm 首帧 alpha≥${MASK_THRESHOLD} 的 bbox（产品像素 top=${idleMeasure.topRow} bottom=${idleMeasure.bottomRow} left=${idleMeasure.leftCol} right=${idleMeasure.rightCol}，` +
    `透明 ${(idleMeasure.transparentRatio * 100).toFixed(1)}%）→ 引擎 300×340 内容区 fit factor=${display.factor.toFixed(4)} top=${display.top.toFixed(2)}：` +
    `feetOffset=round((${idleMeasure.bottomRow}+1)×${display.factor.toFixed(4)}+${display.top.toFixed(2)})=${idleMeasure.feetOffset}；` +
    `模型高 round((${idleMeasure.bottomRow}-${idleMeasure.topRow}+1)×${display.factor.toFixed(4)})=${idleMeasure.modelHeight}`;
  const manifest = {
    schema: 1,
    id: opts.id,
    name: opts.name || `${opts.id} 帧包`,
    license: {
      name: opts.license || '未指定（默认禁止商用；正式帧包用 --license 填写上游授权）',
      commercialUse: opts.commercialUse === true,
      ...(opts.attribution ? { attribution: opts.attribution } : {}),
      sources: [],
    },
    source: {
      width: layout.width,
      height: layout.height,
      fps: opts.fps,
      frames: idleRecord.frames,
      format: 'VP9 WebM + alpha（pix_fmt=yuva420p，Matroska AlphaMode=1）',
      bakedBy: 'pet-app/tools/bake-frames.mjs（P68-S6）',
    },
    crop: { x: 0, y: 0, w: layout.width, h: layout.height },
    ground: {
      feetOffset: idleMeasure.feetOffset,
      modelHeight: idleMeasure.modelHeight,
      windowSize: { width: WINDOW.width, height: WINDOW.height },
      source: groundSource,
      maskTopRow: idleMeasure.topRow,
      maskBottomRow: idleMeasure.bottomRow,
      maskLeftCol: idleMeasure.leftCol,
      maskRightCol: idleMeasure.rightCol,
      alphaThreshold: MASK_THRESHOLD,
      measuredFrom: 'idle.webm 首帧（ffmpeg -c:v libvpx-vp9 解码 alphaextract 的 8bit alpha 平面）',
    },
    hit: {
      maskSize: MASK_SIZE,
      threshold: MASK_THRESHOLD,
      parts: hit.parts,
      partsSource: 'P68-S6 保守矩形：idle 首帧 alpha bbox 按比例切（head 上 45%、feet 下 20%、body 全框），不是人工标注；待 S7 按新取景重标',
      fallback: hit.fallback,
    },
    actions: actionsManifest,
    phaseActions: buildPhaseActions(ids),
  };
  const validation = loadEngine().validateManifest(manifest);
  if (!validation.ok) {
    fail('PET_BAKE_MANIFEST_INVALID', `生成的 manifest 没过引擎校验：${validation.errors.join('；')}`,
      '检查动作 id/文件名/oneShot 与 loop；不要手改 manifest');
  }
  return manifest;
}

// ── 编码 ───────────────────────────────────────────────────────────────────

function buildEncodeArgs(ffmpeg, action, layout, fps, crf, output) {
  const args = [
    '-y',
    '-v', 'error',
    '-framerate', String(fps),
    '-start_number', '1',
    '-i', path.join(action.dir, FRAME_PATTERN),
    '-an',
  ];
  if (layout.filters.length) args.push('-vf', layout.filters.join(','));
  args.push(
    '-c:v', ENCODER,
    '-pix_fmt', PIX_FMT,
    '-b:v', '0',
    '-crf', String(crf),
    '-row-mt', '1',
    '-auto-alt-ref', '0',
    '-fflags', '+bitexact',
    output,
  );
  return args;
}

function validateProduct(product, expectedFrames, layout, fps) {
  if (product.codec !== 'vp9') {
    fail('PET_BAKE_ENCODE_FAILED', `产物编码不是 vp9（${product.codec}）`, '检查 ffmpeg 是否带 libvpx-vp9');
  }
  if (product.width !== layout.width || product.height !== layout.height) {
    fail('PET_BAKE_ENCODE_FAILED', `产物尺寸 ${product.width}×${product.height} ≠ 期望 ${layout.width}×${layout.height}`, 'crop/scale 参数没生效？');
  }
  if (!(product.alphaMode || product.pixFmt === PIX_FMT)) {
    fail('PET_BAKE_ENCODE_FAILED', `产物没有 alpha（pix_fmt=${product.pixFmt}，AlphaMode 缺失）`,
      '编码必须带 -pix_fmt yuva420p 且 -auto-alt-ref 0；别加 -pix_fmt yuv420p');
  }
  if (Math.abs(product.fps - fps) > 0.001) {
    fail('PET_BAKE_ENCODE_FAILED', `产物帧率 ${product.fpsText} ≠ 期望 ${fps}`, '输入帧率参数没生效（-framerate 要放在 -i 前）');
  }
  if (product.frames !== expectedFrames) {
    fail('PET_BAKE_ENCODE_FAILED', `产物帧数 ${product.frames} ≠ 源帧数 ${expectedFrames}`, '帧编号可能有空洞，或 fps/时长被容器改写');
  }
  if (!Number.isFinite(product.duration)) {
    fail('PET_BAKE_ENCODE_FAILED', '产物没有可读时长（ffprobe format.duration 缺失）', 'WebM 可能没写完整；重跑并检查磁盘空间');
  }
  const expectedDuration = expectedFrames / fps;
  const tolerance = 1.5 / fps + 0.002;
  if (Math.abs(product.duration - expectedDuration) > tolerance) {
    fail('PET_BAKE_ENCODE_FAILED', `产物流时长 ${product.duration.toFixed(6)}s ≠ 期望 ${expectedDuration.toFixed(6)}s`, `容差 ±${tolerance.toFixed(4)}s；帧数/帧率对不上`);
  }
}

function encodeAction(ctx, action, ffmpeg, ffprobe) {
  const { layout, opts } = ctx;
  const output = path.join(ctx.outDir, `${action.id}.webm`);
  const temp = path.join(ctx.outDir, `.${action.id}.tmp.webm`);
  if (isFile(temp)) fs.rmSync(temp, { force: true });
  const args = buildEncodeArgs(ffmpeg, action, layout, opts.fps, opts.crf, temp);
  const result = spawnSync(ffmpeg, args, {
    encoding: 'utf8',
    timeout: 30 * 60 * 1000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    if (isFile(temp)) fs.rmSync(temp, { force: true });
    // 源帧被删/换掉时 ffmpeg 只会报"读不到帧"，统一翻成 NO_FRAMES 并点名动作+帧号（别甩裸 ENOENT）。
    for (let index = 0; index < action.files.length; index += 1) {
      if (!isFile(action.files[index])) {
        fail('PET_BAKE_NO_FRAMES', `动作 ${action.id} 缺第 ${index + 1} 帧（${path.basename(action.files[index])}）：编码过程中被移除`,
          '导出/重导可能正在覆盖 frames/<动作>/；等它写完、目录静止后重跑');
      }
    }
    fail('PET_BAKE_ENCODE_FAILED', `ffmpeg 编码 ${action.id} 失败（exit ${result.status}）`,
      `${stderrTail(result)}\n命令：ffmpeg ${args.join(' ')}`);
  }
  const product = probeVideo(ffprobe, temp);
  if (product.error) {
    if (isFile(temp)) fs.rmSync(temp, { force: true });
    fail('PET_BAKE_ENCODE_FAILED', `ffprobe 读不了产物 ${action.id}.webm：${product.error}`, '编码输出可能损坏；重跑');
  }
  try {
    validateProduct(product, action.files.length, layout, opts.fps);
  } catch (error) {
    if (isFile(temp)) fs.rmSync(temp, { force: true });
    throw error;
  }
  const decoded = decodeAlphaPlane(ffmpeg, temp, layout.width, layout.height);
  if (decoded.error) {
    if (isFile(temp)) fs.rmSync(temp, { force: true });
    fail('PET_BAKE_ENCODE_FAILED', `解不出 ${action.id}.webm 的首帧 alpha：${decoded.error}`,
      'alpha 通道可能没写进去；确认 -pix_fmt yuva420p / -auto-alt-ref 0 且 ffmpeg 带 libvpx（解码要 -c:v libvpx-vp9）');
  }
  const stats = alphaPlaneStats(decoded.plane, layout.width, layout.height, MASK_THRESHOLD);
  if (stats.topRow < 0) {
    if (action.id === 'idle') {
      if (isFile(temp)) fs.rmSync(temp, { force: true });
      fail('PET_BAKE_ENCODE_FAILED', `${action.id}.webm 首帧 alpha 全透明（没有任何 ≥${MASK_THRESHOLD} 的像素）`,
        '导出时可能丢了角色图层，或 alpha 被写成 0；检查 PSD2Live 的图层可见性');
    }
    console.log(`⚠️  ${action.id} 首帧全透明（动作可能是淡入/闪现；idle 才强制要求首帧可见）`);
  } else if (stats.transparent === 0 && action.id === 'idle') {
    console.log('⚠️  idle 首帧 alpha 全不透明（没有透明像素）——确认导出没有把背景烤进图层');
  }
  fs.renameSync(temp, output);
  const kept = {
    id: action.id,
    dir: path.relative(ctx.inputDir, action.dir).split(path.sep).join('/') || '.',
    label: action.label,
    loop: action.loop,
    oneShot: action.oneShot,
    frames: action.files.length,
    source: { width: action.frames.width, height: action.frames.height },
    stateHash: action.stateHash,
    file: `${action.id}.webm`,
    output: {
      sha256: sha256File(output),
      bytes: fs.statSync(output).size,
      crf: opts.crf,
      codec: product.codec,
      width: product.width,
      height: product.height,
      fps: product.fps,
      fpsText: product.fpsText,
      frames: product.frames,
      duration: product.duration,
      containerPixFmt: product.pixFmt,
      alphaMode: product.alphaMode,
      decodedPixFmt: 'yuva420p',
      transparentRatio: stats.transparentRatio,
    },
  };
  return { record: kept, stats };
}

// ── 文件写入 ───────────────────────────────────────────────────────────────

function writeIfChanged(file, text) {
  if (isFile(file)) {
    const current = fs.readFileSync(file, 'utf8');
    if (current === text) return false;
  }
  // P69：清单与 webm 同套原子语义——先写同目录临时文件，再 rename 覆盖。
  // 中断/断电最多留下 .tmp，不会把 manifest.json/.bake.json 写成半截 JSON。
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
  try {
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      if (isFile(temp)) fs.rmSync(temp, { force: true });
    } catch { /* 清理失败不掩盖原始错误 */ }
    throw error;
  }
  return true;
}

/** 清单驱动的孤儿产物：outDir 里 manifest 没引用的 <id>.webm（.tmp.webm 不算）。 */
function orphanWebmFiles(outDir, keepIds) {
  const keep = new Set((Array.isArray(keepIds) ? keepIds : []).map((id) => `${id}.webm`));
  let names = [];
  try {
    names = fs.readdirSync(outDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^[a-z][a-z0-9-]{0,23}\.webm$/.test(name) && !keep.has(name))
    .sort();
}

// ── 主流程：bake ───────────────────────────────────────────────────────────

function scanForSkip(ctx, action, product, previous) {
  if (ctx.opts.rebuild) return { skip: false, reason: '--rebuild' };
  const stored = previous && Array.isArray(previous.actions) ? previous.actions.find((item) => item.id === action.id) : null;
  if (!stored) return { skip: false, reason: '没有 .bake.json 记录' };
  if (!stored.stateHash || stored.stateHash !== action.stateHash) return { skip: false, reason: '源/参数变了' };
  if (!stored.output || !stored.output.sha256) return { skip: false, reason: '记录缺产物指纹' };
  if (action.id === 'idle' && !stored.measure) return { skip: false, reason: '记录缺 idle 实测' };
  if (!isFile(product)) return { skip: false, reason: '产物缺失' };
  if (sha256File(product) !== stored.output.sha256) return { skip: false, reason: '产物被改动' };
  return { skip: true, reason: '源与参数未变', stored };
}

function runBake(ctx) {
  const { opts, outDir } = ctx;
  const ffmpeg = needFfmpeg();
  const ffprobe = needFfprobe(ffmpeg);
  fs.mkdirSync(outDir, { recursive: true });
  const bakeFile = path.join(outDir, '.bake.json');
  const manifestFile = path.join(outDir, 'manifest.json');
  let previous = null;
  if (isFile(bakeFile)) {
    try {
      previous = readJsonFile(bakeFile);
    } catch (error) {
      fail('PET_BAKE_MANIFEST_INVALID', `读不了 ${bakeFile}：${error.message}`,
        '这个文件由工具生成；删掉它再烘焙（会全部重编）');
    }
    if (previous.schema !== 1 || previous.toolVersion !== TOOL_VERSION) {
      console.log(`ℹ️  ${bakeFile} 是旧版工具（schema=${previous.schema}, toolVersion=${previous.toolVersion}）生成的，忽略并按全量重编`);
      previous = null;
    }
  }

  const { layout } = ctx;
  console.log(`genzai bake-frames · P68-S6（工具版本 ${TOOL_VERSION}）`);
  console.log(`源：${ctx.inputDir}（${ctx.actions.length} 个动作 / ${ctx.actions.reduce((sum, action) => sum + action.files.length, 0)} 帧；帧 ${layout.sourceWidth}×${layout.sourceHeight} RGBA）`);
  console.log(`产物：${outDir}（${layout.width}×${layout.height} @${opts.fps}fps；crop=${layout.crop ? `${layout.crop.x},${layout.crop.y},${layout.crop.w},${layout.crop.h}` : '无'}；` +
    `filters=${layout.filters.length ? layout.filters.join(',') : '无'}；${ENCODER} ${PIX_FMT} crf=${opts.crf} auto-alt-ref=0）`);
  console.log(`ffmpeg：${ffmpeg}`);

  const records = [];
  let baked = 0;
  let skipped = 0;
  for (const action of ctx.actions) {
    const productFile = path.join(outDir, `${action.id}.webm`);
    const decision = scanForSkip(ctx, action, productFile, previous);
    if (decision.skip) {
      records.push(decision.stored);
      skipped += 1;
      console.log(`skip  ${action.id}（${decision.reason}；${action.files.length} 帧）`);
      continue;
    }
    const encoded = encodeAction(ctx, action, ffmpeg, ffprobe);
    records.push(encoded.record);
    baked += 1;
    const out = encoded.record.output;
    console.log(`bake  ${action.id}（${action.files.length} 帧 → ${action.id}.webm ${(out.bytes / 1024).toFixed(1)} KiB；` +
      `ffprobe ${out.codec} ${out.width}×${out.height} pix_fmt=${out.containerPixFmt} alpha_mode=${out.alphaMode ? 1 : 0} ${out.fpsText}fps ${out.frames} 帧 ${out.duration.toFixed(3)}s；解码 ${out.decodedPixFmt}）`);
    if (action.id === 'idle') {
      const measure = buildMeasure(action, encoded.stats, layout);
      encoded.record.measure = measure;
      console.log(`      alpha：透明 ${(encoded.stats.transparentRatio * 100).toFixed(1)}%（阈值 ${MASK_THRESHOLD}）；bbox x ${encoded.stats.leftCol}..${encoded.stats.rightCol}、y ${encoded.stats.topRow}..${encoded.stats.bottomRow}` +
        ` → feetOffset=${measure.feetOffset}、modelHeight=${measure.modelHeight}（300×340 内容区）`);
    }
  }

  // 写 manifest/.bake.json 之前复核源帧：编码期间源被重导时，实际编进 webm 的像素与开工快照对不上。
  // 不一致 → PET_BAKE_SOURCE_CHANGED，且这里抛错时两个清单文件都还没写。
  assertSourcesUnchanged(ctx.actions, ctx.sourceSnapshot);
  console.log('✓ 源指纹复核：写 manifest 前重算逐帧 sha256，与开工快照一致');

  const idleRecord = records.find((record) => record.id === 'idle');
  const idleMeasure = idleRecord.measure;
  if (!idleMeasure) {
    fail('PET_BAKE_MANIFEST_INVALID', '缺少 idle 的 alpha 实测（.bake.json 记录不完整）', '带 --rebuild 重烘一次');
  }
  const manifest = buildManifest(ctx, idleRecord, idleMeasure);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestChanged = writeIfChanged(manifestFile, manifestText);
  console.log(manifestChanged ? 'manifest 已更新' : 'manifest 未变');

  const bake = {
    schema: 1,
    generator: 'bake-frames.mjs',
    toolVersion: TOOL_VERSION,
    id: opts.id,
    params: ctx.params,
    sourceHash: ctx.sourceHash,
    actions: records,
    manifestSha256: sha256(manifestText),
  };
  const bakeChanged = writeIfChanged(bakeFile, `${JSON.stringify(bake, null, 2)}\n`);
  console.log(bakeChanged ? `.bake.json 已更新` : '.bake.json 未变');
  // P69：动作改名/删除后，旧 <id>.webm 不再被 manifest 引用 → 烘焙收尾按清单清掉。
  const orphans = orphanWebmFiles(outDir, ctx.actions.map((action) => action.id));
  for (const name of orphans) {
    try {
      fs.rmSync(path.join(outDir, name), { force: true });
      console.log(`清理孤儿产物 ${name}（manifest 未引用）`);
    } catch (error) {
      console.log(`⚠️  孤儿产物删不掉 ${name}：${String(error && error.message ? error.message : error).slice(0, 120)}`);
    }
  }
  if (orphans.length === 0) console.log('孤儿产物：0（目录与 manifest 一致）');
  if (baked === 0) console.log(`skip 全部 ${skipped} 个动作（源与参数未变）`);
  console.log(`✅ 完成：烘焙 ${baked} 个动作、跳过 ${skipped} 个动作；manifest=${path.relative(process.cwd(), manifestFile) || manifestFile}`);
  return 0;
}

// ── 主流程：dry-run ────────────────────────────────────────────────────────

function runDry(ctx) {
  const { opts, outDir, layout } = ctx;
  const ffmpeg = lookupFfmpeg();
  const bakeFile = path.join(outDir, '.bake.json');
  let previous = null;
  if (isFile(bakeFile)) {
    try {
      previous = readJsonFile(bakeFile);
    } catch {
      previous = null;
    }
  }
  console.log(`genzai bake-frames --dry-run（工具版本 ${TOOL_VERSION}；不写盘）`);
  console.log(`源：${ctx.inputDir}（${ctx.actions.length} 个动作 / ${ctx.actions.reduce((sum, action) => sum + action.files.length, 0)} 帧；帧 ${layout.sourceWidth}×${layout.sourceHeight} RGBA）`);
  console.log(`产物：${outDir}（${layout.width}×${layout.height} @${opts.fps}fps；crf=${opts.crf}；filters=${layout.filters.length ? layout.filters.join(',') : '无'}）`);
  console.log(`ffmpeg：${ffmpeg || '未找到（真正烘焙时会 PET_BAKE_NO_FFMPEG）'}`);
  for (const action of ctx.actions) {
    const decision = scanForSkip(ctx, action, path.join(outDir, `${action.id}.webm`), previous);
    console.log(`${decision.skip ? 'skip' : 'bake'}  ${action.id}（${action.files.length} 帧；${decision.reason}）`);
  }
  const orphans = orphanWebmFiles(outDir, ctx.actions.map((action) => action.id));
  if (orphans.length) console.log(`孤儿 webm：${orphans.join(', ')}（真正烘焙时会按 manifest 清掉）`);
  else console.log('孤儿 webm：0');
  console.log('（--dry-run 不创建目录、不写 manifest/.bake.json）');
  return 0;
}

// ── 主流程：check ──────────────────────────────────────────────────────────

function checkFail(reason, hint) {
  throw new BakeError('CHECK', reason, hint);
}

function firstDiff(actual, expected, prefix = '') {
  if (typeof actual !== typeof expected) return `${prefix || '(根)'}：类型不同`;
  if (actual === null || expected === null) return actual === expected ? '' : `${prefix || '(根)'}：${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`;
  if (typeof actual !== 'object') return actual === expected ? '' : `${prefix || '(根)'}：${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`;
  if (Array.isArray(actual) !== Array.isArray(expected)) return `${prefix || '(根)'}：数组/对象不同`;
  if (Array.isArray(actual)) {
    if (actual.length !== expected.length) return `${prefix || '(根)'}：长度 ${actual.length} ≠ ${expected.length}`;
    for (let index = 0; index < actual.length; index += 1) {
      const diff = firstDiff(actual[index], expected[index], `${prefix}[${index}]`);
      if (diff) return diff;
    }
    return '';
  }
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  for (const key of keys) {
    const diff = firstDiff(actual[key], expected[key], prefix ? `${prefix}.${key}` : key);
    if (diff) return diff;
  }
  return '';
}

function runCheck(ctx) {
  const { opts, outDir, layout } = ctx;
  const ffmpeg = needFfmpeg();
  const ffprobe = needFfprobe(ffmpeg);
  if (!isDir(outDir)) checkFail(`输出目录不存在：${outDir}`, '先不带 --check 烘焙一次');
  const bakeFile = path.join(outDir, '.bake.json');
  if (!isFile(bakeFile)) checkFail(`缺少 ${bakeFile}`, '先不带 --check 烘焙一次（--check 只校验、不写盘）');
  let bake;
  try {
    bake = readJsonFile(bakeFile);
  } catch (error) {
    checkFail(`读不了 .bake.json：${error.message}`, '删掉它重烘');
  }
  if (bake.schema !== 1 || bake.toolVersion !== TOOL_VERSION) {
    checkFail(`.bake.json 是旧版工具生成的（schema=${bake.schema}, toolVersion=${bake.toolVersion}）`, '用当前版本重烘');
  }
  if (bake.id !== opts.id) checkFail(`.bake.json 的 id=${bake.id} 与 --id=${opts.id} 不一致`, '用烘焙时的 --id，或重烘');
  if (!bake.params || typeof bake.params !== 'object') checkFail('.bake.json 缺 params', '重烘');
  // --crf 指纹：.bake.json 有记录就比（换了 crf 必须重烘）；旧包没记 crf 就只警告，不拿它判死。
  const recordedCrf = bake.params.crf;
  const paramsForDiff = { ...bake.params };
  if (typeof recordedCrf === 'number') {
    if (recordedCrf !== opts.crf) {
      checkFail(`烘焙参数与当前命令行不一致：params.crf=${recordedCrf} ≠ --crf=${opts.crf}`,
        '用烘焙时的 --crf 再跑 --check；或去掉 --check 用新 crf 重烘（crf 变了必须重编）');
    }
  } else {
    paramsForDiff.crf = ctx.params.crf;
    console.log('⚠️  .bake.json 没有 crf 记录（旧版工具生成）：跳过 crf 指纹比对，只按其余参数校验；重烘后会记录');
  }
  const paramDiff = firstDiff(paramsForDiff, ctx.params);
  if (paramDiff) {
    checkFail(`烘焙参数与当前命令行不一致：${paramDiff}`,
      '用烘焙时的 --fps/--size/--crop/--only/--crf 再跑 --check；或去掉 --check 用新参数重烘');
  }
  if (!Array.isArray(bake.actions)) checkFail('.bake.json 缺 actions', '重烘');
  const bakeIds = bake.actions.map((record) => record.id);
  const currentIds = ctx.actions.map((action) => action.id);
  if (JSON.stringify(bakeIds) !== JSON.stringify(currentIds)) {
    checkFail(`.bake.json 的动作 [${bakeIds.join(',')}] 与源目录 [${currentIds.join(',')}] 不一致`, '动作增删过，需要重烘');
  }

  const manifestFile = path.join(outDir, 'manifest.json');
  if (!isFile(manifestFile)) checkFail(`缺少 ${manifestFile}`, '先烘焙一次');
  let manifest;
  try {
    manifest = readJsonFile(manifestFile);
  } catch (error) {
    checkFail(`manifest.json 不是合法 JSON：${error.message}`, '不要手改；重烘');
  }
  const validation = loadEngine().validateManifest(manifest);
  if (!validation.ok) checkFail(`manifest 没过 validateManifest()：${validation.errors.join('；')}`, '重烘（不要手改 manifest）');
  const engine = loadEngine();
  const expectedActions = ctx.actions.map((action) => ({
    id: action.id,
    file: `${action.id}.webm`,
    label: action.label,
    loop: action.loop === true,
    oneShot: action.oneShot === true,
  }));
  const manifestDiff = firstDiff(manifest.actions, expectedActions);
  if (manifestDiff) checkFail(`manifest.actions 与源/参数不一致：${manifestDiff}`, '重烘');
  if (manifest.id !== opts.id) checkFail(`manifest.id=${manifest.id} 与 --id=${opts.id} 不一致`, '重烘');
  if (manifest.schema !== 1) checkFail(`manifest.schema=${manifest.schema} ≠ 1`, '重烘');
  if (!manifest.source || manifest.source.width !== layout.width || manifest.source.height !== layout.height || manifest.source.fps !== opts.fps) {
    checkFail(`manifest.source（${manifest.source && manifest.source.width}×${manifest.source && manifest.source.height}@${manifest.source && manifest.source.fps}）与当前产物（${layout.width}×${layout.height}@${opts.fps}）不一致`, '重烘');
  }
  const cropDiff = firstDiff(manifest.crop, { x: 0, y: 0, w: layout.width, h: layout.height });
  if (cropDiff) checkFail(`manifest.crop 不是整帧（${cropDiff}）`, '产品已经烘焙成最终取景，manifest.crop 必须是 0,0,宽,高；重烘');
  const idleAction = ctx.actions.find((action) => action.id === 'idle');
  if (manifest.source.frames !== idleAction.files.length) checkFail(`manifest.source.frames=${manifest.source.frames} ≠ idle 源帧数 ${idleAction.files.length}`, '重烘');
  const expectedPhases = buildPhaseActions(currentIds);
  const phaseDiff = firstDiff(manifest.phaseActions, expectedPhases);
  if (phaseDiff) checkFail(`manifest.phaseActions 与动作表不一致：${phaseDiff}`, '重烘');
  if (!manifest.ground || !manifest.hit) checkFail('manifest 缺 ground/hit', '重烘');
  if (manifest.ground.windowSize.width !== WINDOW.width || manifest.ground.windowSize.height !== WINDOW.height) {
    checkFail(`manifest.ground.windowSize=${JSON.stringify(manifest.ground.windowSize)} ≠ ${WINDOW.width}×${WINDOW.height}`, '重烘');
  }
  if (manifest.hit.maskSize !== MASK_SIZE || manifest.hit.threshold !== MASK_THRESHOLD) {
    checkFail(`manifest.hit 参数（maskSize=${manifest.hit.maskSize}, threshold=${manifest.hit.threshold}）不是 ${MASK_SIZE}/${MASK_THRESHOLD}`, '重烘');
  }
  if (!Array.isArray(manifest.hit.parts) || !manifest.hit.parts.length) checkFail('manifest.hit.parts 为空', '重烘');
  const manifestSha = sha256File(manifestFile);
  if (bake.manifestSha256 !== manifestSha) checkFail('manifest.json 与 .bake.json 记录不一致（被手改过？）', '重烘');
  console.log(`check manifest.json：validateManifest() 通过（${manifest.actions.length} 个动作），feetOffset=${manifest.ground.feetOffset}（来源：${manifest.ground.measuredFrom}）`);

  let idleStats = null;
  let missingOutputCrf = 0;
  for (const action of ctx.actions) {
    const stored = bake.actions.find((record) => record.id === action.id);
    if (!stored || stored.stateHash !== action.stateHash) {
      if (stored && typeof recordedCrf !== 'number') {
        // 旧包没记 crf：源指纹是按旧参数算的，今天复算不回去；只警告，不拿它判死（与 crf 的"没有就只警告"同策略）。
        console.log(`⚠️  动作 ${action.id}：旧 .bake.json 没有 crf，源指纹无法复算，跳过源一致性比对（仍校验产物/清单）`);
      } else {
        checkFail(`动作 ${action.id} 的源内容与 .bake.json 记录不一致（源变了）`, '去掉 --check 重新烘焙（未变的动作会 skip）');
      }
    }
    const recordedOutputCrf = stored.output ? stored.output.crf : undefined;
    if (typeof recordedOutputCrf === 'number' && recordedOutputCrf !== opts.crf) {
      checkFail(`动作 ${action.id}.webm 记录 crf=${recordedOutputCrf} ≠ --crf=${opts.crf}`,
        '用烘焙时的 --crf 再跑 --check；或去掉 --check 用新 crf 重烘');
    }
    if (typeof recordedOutputCrf !== 'number') missingOutputCrf += 1;
    const productFile = path.join(outDir, `${action.id}.webm`);
    if (!isFile(productFile)) checkFail(`产物缺失：${productFile}`, '重烘');
    const probe = probeVideo(ffprobe, productFile);
    if (probe.error) checkFail(`ffprobe 读不了 ${action.id}.webm：${probe.error}`, '产物损坏，重烘');
    if (probe.codec !== 'vp9') checkFail(`${action.id}.webm 编码是 ${probe.codec}，不是 vp9`, '重烘');
    if (probe.width !== layout.width || probe.height !== layout.height) {
      checkFail(`${action.id}.webm 尺寸 ${probe.width}×${probe.height} ≠ ${layout.width}×${layout.height}`, '重烘');
    }
    if (!(probe.alphaMode || probe.pixFmt === PIX_FMT)) {
      checkFail(`${action.id}.webm 没有 alpha（pix_fmt=${probe.pixFmt}，AlphaMode 缺失）`, '重烘；确认编码参数 -pix_fmt yuva420p -auto-alt-ref 0');
    }
    if (Math.abs(probe.fps - opts.fps) > 0.001) checkFail(`${action.id}.webm 帧率 ${probe.fpsText} ≠ ${opts.fps}`, '重烘');
    if (probe.frames !== action.files.length) checkFail(`${action.id}.webm 帧数 ${probe.frames} ≠ 源帧数 ${action.files.length}`, '重烘');
    const expectedDuration = action.files.length / opts.fps;
    const tolerance = 1.5 / opts.fps + 0.002;
    if (!Number.isFinite(probe.duration) || Math.abs(probe.duration - expectedDuration) > tolerance) {
      checkFail(`${action.id}.webm 时长 ${probe.duration} ≠ 期望 ${expectedDuration.toFixed(6)}s（±${tolerance.toFixed(4)}）`, '重烘');
    }
    const productSha = sha256File(productFile);
    if (productSha !== stored.output.sha256) checkFail(`${action.id}.webm 与 .bake.json 记录不一致（被改动/重编码）`, '重烘');
    const decoded = decodeAlphaPlane(ffmpeg, productFile, layout.width, layout.height);
    if (decoded.error) checkFail(`${action.id}.webm 的 alpha 解不出来：${decoded.error}`, 'alpha 不是真通道；重烘');
    const stats = alphaPlaneStats(decoded.plane, layout.width, layout.height, MASK_THRESHOLD);
    if (stats.topRow < 0 && action.id === 'idle') checkFail('idle.webm 首帧 alpha 全透明', '导出丢了图层？检查源帧 alpha');
    if (action.id === 'idle') idleStats = stats;
    console.log(`check ${action.id}.webm：${probe.codec} ${probe.width}×${probe.height} · ${probe.fpsText} fps · ${probe.frames} 帧 · ${probe.duration.toFixed(6)}s · ` +
      `pix_fmt=${probe.pixFmt} · AlphaMode=${probe.alphaMode ? 1 : 0} · 解码 yuva420p · alpha 透明 ${(stats.transparentRatio * 100).toFixed(1)}% · crf=${stored.output.crf ?? '未记录'}`);
  }
  if (!idleStats) checkFail('没有 idle 的实测 alpha', '重烘');
  if (missingOutputCrf) {
    console.log(`⚠️  ${missingOutputCrf} 个动作的 .bake.json 没记 crf（旧版工具）：只按 params.crf 复核，产物实际 crf 无法反查；重烘后会记录`);
  }
  const idleMeasure = buildMeasure(idleAction, idleStats, layout);
  const measureDiff = Math.abs(idleMeasure.feetOffset - manifest.ground.feetOffset);
  if (measureDiff > 2) {
    checkFail(`manifest.ground.feetOffset=${manifest.ground.feetOffset} 与实测 ${idleMeasure.feetOffset} 相差 ${measureDiff}px（>2）`,
      '取景/alpha 变了；重烘让 manifest 跟着实测更新');
  }
  if (manifest.ground.maskTopRow !== undefined && Math.abs(manifest.ground.maskTopRow - idleMeasure.topRow) > 2) {
    checkFail(`manifest.ground.maskTopRow=${manifest.ground.maskTopRow} 与实测 ${idleMeasure.topRow} 相差 >2px`, '重烘');
  }
  if (manifest.ground.maskBottomRow !== undefined && Math.abs(manifest.ground.maskBottomRow - idleMeasure.bottomRow) > 2) {
    checkFail(`manifest.ground.maskBottomRow=${manifest.ground.maskBottomRow} 与实测 ${idleMeasure.bottomRow} 相差 >2px`, '重烘');
  }
  const engineCrop = engine.normalizeCrop(manifest.crop, manifest.source);
  if (engineCrop.x !== 0 || engineCrop.y !== 0 || engineCrop.w !== layout.width || engineCrop.h !== layout.height) {
    checkFail(`manifest.crop 经引擎 normalizeCrop 后变成 ${JSON.stringify(engineCrop)}，不是整帧`, '重烘');
  }
  // P69：--check 只读，不删孤儿；但要点名（否则“check 通过”会被误读成目录干净）。
  const orphans = orphanWebmFiles(outDir, currentIds);
  if (orphans.length) {
    console.log(`⚠️  孤儿 webm：${orphans.join(', ')}（manifest 未引用；去掉 --check 烘焙一次会清掉）`);
  }
  console.log(`✅ --check 通过：${ctx.actions.length} 个动作 / ${layout.width}×${layout.height} @${opts.fps}fps / crf=${opts.crf} / ` +
    `alpha=yuva420p（AlphaMode=1）/ feetOffset=${manifest.ground.feetOffset}（实测差 ${measureDiff}px）/ manifest sha256=${manifestSha.slice(0, 12)}…`);
  return 0;
}

// ── main ───────────────────────────────────────────────────────────────────

function buildContext(opts) {
  const inputDir = path.resolve(opts.in);
  const outDir = path.resolve(opts.out);
  const actions = discoverActions(opts, inputDir);
  const source = inspectFrames(actions);
  const layout = resolveLayout(opts, source);
  const params = buildParams(opts, layout);
  const ctx = { opts, inputDir, outDir, actions, layout, params };
  computeStateHashes(ctx);
  return ctx;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (opts.check && opts.dryRun) usageError('--check 和 --dry-run 不能一起用（一个只校验、一个只打印计划）');
  if (!opts.in) usageError('缺少 --in <帧序列目录>');
  if (!opts.out) usageError('缺少 --out <包目录>');
  if (!opts.id) usageError('缺少 --id <包 id>');
  if (!ACTION_ID_RE.test(opts.id)) {
    fail('PET_BAKE_MANIFEST_INVALID', `--id 非法：${opts.id}`, '包 id 用小写字母开头、仅小写字母/数字/短横线、≤24 字');
  }
  opts.fps = parseInteger(opts.fps, '--fps', 1, 120);
  opts.crf = parseInteger(opts.crf, '--crf', 18, 32);
  if (opts.size) opts.size = parseSize(opts.size);
  if (opts.crop) opts.crop = parseCrop(opts.crop);
  if (opts.only) opts.only = parseOnly(opts.only);
  const ctx = buildContext(opts);
  if (opts.check) return runCheck(ctx);
  if (opts.dryRun) return runDry(ctx);
  return runBake(ctx);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    if (error instanceof BakeError) {
      if (error.code === 'USAGE') {
        console.error(`❌ 用法错误：${error.message}`);
        if (error.hint) console.error(error.hint);
        process.exitCode = 2;
      } else if (error.code === 'CHECK') {
        console.error(`❌ --check 未通过：${error.message}`);
        if (error.hint) console.error(`   hint: ${error.hint}`);
        process.exitCode = 1;
      } else {
        console.error(`❌ ${error.code}：${error.message}`);
        if (error.hint) console.error(`   hint: ${error.hint}`);
        process.exitCode = 1;
      }
    } else {
      console.error(`❌ 未预期错误：${error && error.stack ? error.stack : error}`);
      process.exitCode = 1;
    }
  }
}
