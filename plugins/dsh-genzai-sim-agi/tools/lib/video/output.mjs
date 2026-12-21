/**
 * @file video/output.mjs
 * @role 看片命令的固定输出词法（debrief / MCP / 回图规则都按这些前缀解析）。
 * @exports WATCH_PREFIXES, OUTPUT_PREFIX_RE, progressLine, headerLines, qualityLine, sourceLine,
 *          indexLine, sheetLine, subsLine, stripLine, linesLine, elapsedLine, statsLine, humanBytes
 * @note 这些前缀是**对外契约**（`debrief.mjs` 转发、`src/bili-cli-images.js` 认 SHEET/SUBS/STRIP、
 *       `src/video-cli.js` 认同一组行）。改名会静默丢图/丢清单，所以集中在这里并测试锁死。
 *       本模块不读文件、不认平台，只拼字符串。
 */

/** 固定前缀（含冒号；`PROGRESS` 没有冒号）。 */
export const WATCH_PREFIXES = Object.freeze({
  title: '标题:',
  up: 'UP:',
  quality: '实际画质:',
  source: '取源方式:',
  frameMode: '取帧方式:',
  index: 'INDEX:',
  sheet: 'SHEET:',
  subs: 'SUBS:',
  strip: 'STRIP:',
  lines: 'LINES:',
  elapsed: '耗时:',
  stats: 'STATS:',
  at: 'AT:',
  slow: 'SLOW:',
  seqCompare: 'SEQ-COMPARE:',
  progress: 'PROGRESS',
});

/** 一行是不是已知的输出前缀（给 debrief/MCP 的静态对齐留一个判断点）。 */
export const OUTPUT_PREFIX_RE = /^(?:标题|UP|实际画质|取源方式|取帧方式|INDEX|SHEET|SUBS|STRIP|LINES|耗时|STATS|AT|SLOW|SEQ-COMPARE):(?: |$)|^PROGRESS /;

/** 进度行：`PROGRESS 2/4 扫描切点`（bili-watch 的 --no-progress 在管线层关掉）。 */
export function progressLine(step, text) {
  return `${WATCH_PREFIXES.progress} ${step} ${text}`;
}

/**
 * 片源头四行（顺序固定：标题 / UP+时长+cid / 实际画质 / 取源方式）。
 * 实际画质在 qualityText 为空时整行省略（与原 bili-watch 一致）。
 * @param {{title?:string, owner?:string, duration?:number, cid?:number|null, qualityText?:string,
 *          width?:number, height?:number, dash?:boolean, kind?:string}} src
 */
export function headerLines(src = {}) {
  const out = [`${WATCH_PREFIXES.title} ${String(src.title ?? '')}`];
  const cid = src.cid ? `   cid=${src.cid}` : '';
  out.push(`${WATCH_PREFIXES.up} ${String(src.owner ?? '')}   时长: ${Number(src.duration) || 0}s${cid}`);
  const quality = qualityLine(src);
  if (quality) out.push(quality);
  out.push(sourceLine(src.kind === 'file'));
  return out;
}

/** `实际画质: 720P（DASH 1920x1080）`；qualityText 为空返回空串。 */
export function qualityLine(src = {}) {
  const text = String(src.qualityText ?? '').trim();
  if (!text) return '';
  const dash = src.dash === true && Number(src.width) > 0 && Number(src.height) > 0;
  return `${WATCH_PREFIXES.quality} ${text}${dash ? `（DASH ${src.width}x${src.height}）` : ''}`;
}

/** `取源方式: 本地文件（不联网）` / `直链逐点抽帧（不下载原片）`。 */
export function sourceLine(local) {
  return `${WATCH_PREFIXES.source} ${local ? '本地文件（不联网）' : '直链逐点抽帧（不下载原片）'}`;
}

/** 产物路径行。SUBS 与旧输出一样保留两个空格（debrief 解析会 trim，但 golden 按原样比）。 */
export function indexLine(file) { return `${WATCH_PREFIXES.index} ${file}`; }
export function sheetLine(file) { return `${WATCH_PREFIXES.sheet} ${file}`; }
export function subsLine(file) { return `${WATCH_PREFIXES.subs}  ${file}`; }
export function stripLine(file) { return `${WATCH_PREFIXES.strip} ${file}`; }
export function linesLine(file) { return `${WATCH_PREFIXES.lines} ${file}`; }

/**
 * 人话耗时行：`耗时: 总 20.3s（扫描 0.0s / 渲染 19.0s）· 11 格 · 192 token · 图 180KB`
 * @param {{totalSec:string|number, scanMs:number, renderMs:number, cells:number|string,
 *          tokens:number, imageBytes:number}} p
 */
export function elapsedLine({ totalSec, scanMs, renderMs, cells, tokens, imageBytes }) {
  return `${WATCH_PREFIXES.elapsed} 总 ${totalSec}s（扫描 ${toFixed1(scanMs)}s / 渲染 ${toFixed1(renderMs)}s）`
    + `· ${cells} · ${Math.round(Number(tokens) || 0)} token · 图 ${humanBytes(imageBytes)}`;
}

/**
 * `STATS:` 行（脚本解析用）。额外字段只按原顺序追加：`seq=1` / `zoom=1` / `aborted=<reason>`。
 * @param {{scanMs:number, planMs:number, renderMs:number, totalSec:string|number, tokens:number,
 *          bytes:number, hd?:boolean, cache?:string, seq?:boolean, zoom?:boolean, aborted?:string}} p
 */
export function statsLine({
  scanMs, planMs, renderMs, totalSec, tokens, bytes, hd = false, cache = 'miss', seq = false, zoom = false, aborted = '',
} = {}) {
  let line = `${WATCH_PREFIXES.stats} scan=${toFixed1(scanMs)} plan=${toFixed1(planMs)}`
    + ` render=${toFixed1(renderMs)} total=${totalSec} tokens=${Math.round(Number(tokens) || 0)}`
    + ` bytes=${Math.round(Number(bytes) || 0)} hd=${hd ? 1 : 0} cache=${cache}`;
  if (seq) line += ' seq=1';
  if (zoom) line += ' zoom=1';
  if (aborted) line += ` aborted=${aborted}`;
  return line;
}

const toFixed1 = (value) => (Math.round((Number(value) || 0) * 10) / 10).toFixed(1);

/** 字节 → `204KB` / `1.2MB`（人话耗时行用；不是精确显示）。 */
export function humanBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  if (n >= 1024) return `${Math.round(n / 1024)}KB`;
  return `${n}B`;
}
