/**
 * @file video/qa.mjs
 * @role P54-R4「视频问答」证据包：从最近一次观看记录里取分镜清单/台词/场景切点/音乐笔记，
 *       需要时从本地片抽 1–2 张关键帧；**只产证据，不生成答案**。
 * @exports QA_VERSION, QA_MAX_LINES, QA_MAX_SCENES, QA_MAX_FRAMES, QA_LONG_SEC,
 *          QA_CACHE_TTL_MS, QA_CACHE_MAX, VIDEO_QA_SYSTEM,
 *          qaRoot, qaCacheFile, qaAnswersFile, isInsideQaRoot, normalizeQaSource, qaEvidenceKey,
 *          formatTimecode, parseQuestionWindow, extractKeywords, filterQaLines, pickFrameTimes,
 *          parseIndexText, parseLinesJson, formatQaEvidence, buildQaEvidence, readRawWatchRows
 * @note 纯逻辑（时间解析/关键词/窗口/行筛选/关键帧时间）与 IO 分开，测试可注入 readFile/readHistory/
 *       resolveLocal/extractFrame/copyFile/now；默认值才碰真实数据根与 ffmpeg。
 *       证据只从**已看过的材料**来：没有观看历史就 `QA_NO_HISTORY`，不重新拉 B站 视频。
 *       `FRAME:` 行由 `tools/commands/video-ask.mjs` 打印，MCP 复用 `collectWatchImages` 回图。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseClock } from '../frame-plan.mjs';
import { resolveLocalVideo } from '../local-video.mjs';
import { videoPaths, safeFileId } from './store.mjs';
import { normalizeWatchEntry } from './history.mjs';
import { readMusicNotes } from './music-notes.mjs';
import { requireFfmpeg } from '../ffmpeg.mjs';

export const QA_VERSION = 1;
export const QA_MAX_LINES = 120;
export const QA_MAX_SCENES = 200;
export const QA_MAX_FRAMES = 2;
/** 超过 20 分钟且问题没给时间/关键词时，默认只看前 20 分钟，避免证据爆炸。 */
export const QA_LONG_SEC = 20 * 60;
export const QA_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const QA_CACHE_MAX = 200;
/** 单个证据行最多保留的字数（防止一条超长字幕把整包撑爆）。 */
const QA_MAX_LINE_CHARS = 300;

/**
 * 宿主回答用的 system（与页面「试问」共用；CLI 只产证据，不调模型）。
 * 硬规则：只依据材料、每条结论带 [mm:ss]、材料没有就说「材料里没有」、不猜不编、不写路径/token。
 */
export const VIDEO_QA_SYSTEM = [
  '你是 GENZAI 的「视频问答」助手。只根据用户给的证据包回答；证据包来自她看过的材料（分镜清单/字幕/ASR/音乐笔记/关键帧）。',
  '硬规则：',
  '1) 只用证据包里出现的信息；材料没写到的，直接说「材料里没有」。',
  '2) 每条结论都要带时间码 [mm:ss]；没有时间码的判断不写。',
  '3) 不猜剧情、不补台词、不替她圆；不确定就说证据不足。',
  '4) 只有文字证据时，不要描述人物长相/动作/颜色/镜头；有分镜图也只说图能支持的。',
  '5) 不写本机路径、URL、token、密钥、文件名列表。',
  '6) 先一句结论，再 1–5 条「[mm:ss] 证据」，最后一句边界（材料里没有什么）；总长不超过 400 字。',
].join('\n');

/** 问答产物根：`<数据根>/video/qa/`（帧、缓存、答案都只写这里）。 */
export function qaRoot() {
  return path.join(videoPaths().root, 'qa');
}

/** 证据缓存（只存摘要，不存图片）。 */
export function qaCacheFile() {
  return path.join(qaRoot(), 'cache.json');
}

/** 宿主答案缓存。 */
export function qaAnswersFile() {
  return path.join(qaRoot(), 'answers.json');
}

function norm(file) {
  const resolved = path.resolve(String(file ?? ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 帧路径必须在 `<数据根>/video/qa/` 内（带分隔符比较，防 `/qax` 前缀绕过）。 */
export function isInsideQaRoot(file, root = '') {
  const base = norm(root || qaRoot());
  const target = norm(file);
  if (!target) return false;
  if (target === base) return true;
  return target.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

function fail(code, error, hint = '', extra = {}) {
  return { ok: false, code, error: String(error ?? '').slice(0, 400), hint: String(hint ?? '').slice(0, 400), ...extra };
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function short(text, max = QA_MAX_LINE_CHARS) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** 秒 → `mm:ss`（超过 1 小时给 `h:mm:ss`）；证据行/答案引用的统一时间码。 */
export function formatTimecode(sec) {
  const total = Math.max(0, Math.floor(asNumber(sec, 0)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${String(m).padStart(2, '0')}:${s}`;
}

/** 文件名用的时间码：`00-02-13`。 */
function fileTimecode(sec) {
  const tenth = Math.max(0, Math.round(asNumber(sec, 0) * 10) / 10);
  const whole = Math.floor(tenth);
  const cs = Math.round((tenth - whole) * 10);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const base = [
    h > 0 ? String(h).padStart(2, '0') : '',
    String(m).padStart(2, '0'),
    String(s).padStart(2, '0'),
  ].filter(Boolean).join('-');
  return cs > 0 ? `${base}-${cs}` : base;
}

/* ───────────────────────────── 问题理解（纯函数） ───────────────────────────── */

const CN_DIGITS = Object.freeze({
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
});

/** 中文数字 → 整数（支持 一…九十九、一百、一百二十三；只用于「第X分钟」）。 */
export function cnNumber(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (!/^[零一二两三四五六七八九十百]+$/.test(raw)) return null;
  let total = 0;
  let current = 0;
  let lastUnit = 1;
  for (const ch of raw) {
    if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) {
      current = CN_DIGITS[ch];
      continue;
    }
    if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
      lastUnit = 10;
    } else if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
      lastUnit = 100;
    }
  }
  total += current;
  // 「十二」= 12；「二十」= 20；「一百零二」= 102。
  if (total === 0 && raw === '零') return 0;
  return Number.isFinite(total) ? total : null;
}

/** `mm:ss` / `h:mm:ss`（不带小数）→ 秒；非法返回 null。 */
function clockSeconds(text) {
  const raw = String(text ?? '').trim();
  const m = /^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/.exec(raw);
  if (!m) return null;
  return m[3] == null ? Number(m[1]) * 60 + Number(m[2]) : Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** 清单里的 `mm:ss.cc` → 秒。 */
function clockSecondsCs(text) {
  const m = /^(\d{1,3}):([0-5]\d)(?:\.(\d{1,2}))?$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const cs = m[3] ? Number(m[3].padEnd(2, '0')) / 100 : 0;
  return Number(m[1]) * 60 + Number(m[2]) + cs;
}

/**
 * 从问题里解析时间窗（纯函数）。
 * 支持：`第X分钟`（数字/中文数字）、`X分Y秒`、`mm:ss` / `h:mm:ss`。
 * 没写时间返回 null；时间超出片长会夹到片尾并标 adjusted。
 * @param {string} question
 * @param {number} duration
 * @returns {{from:number,to:number,center:number,kind:string,raw:string,adjusted:boolean}|null}
 */
export function parseQuestionWindow(question, duration = 0) {
  const text = String(question ?? '');
  const dur = Math.max(0, asNumber(duration, 0));
  let center = null;
  let kind = '';
  let raw = '';
  let half = 30;

  const minute = /第\s*([0-9]+|[零一二两三四五六七八九十百]+)\s*分钟/.exec(text);
  if (minute) {
    const n = cnNumber(minute[1]);
    if (n != null) {
      center = n * 60;
      kind = 'minute';
      raw = minute[0];
      // 「第 3 分钟」= 03:00–04:00；窗口本身就是一分钟。
      half = 30;
    }
  }
  if (center == null) {
    const minSec = /(\d{1,3})\s*分\s*(\d{1,2})\s*秒/.exec(text);
    if (minSec) {
      const s = Number(minSec[2]);
      if (s < 60) {
        center = Number(minSec[1]) * 60 + s;
        kind = 'minsec';
        raw = minSec[0];
      }
    }
  }
  if (center == null) {
    const clock = /(?:^|[^\d])(\d{1,2}):([0-5]\d)(?::([0-5]\d))?/.exec(text);
    if (clock) {
      center = clock[3] == null
        ? Number(clock[1]) * 60 + Number(clock[2])
        : Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
      kind = 'clock';
      raw = clock[0].replace(/^[^\d]+/, '');
    }
  }
  if (center == null) return null;

  let from = kind === 'minute' ? center : center - half;
  let to = kind === 'minute' ? center + 60 : center + half;
  let adjusted = false;
  if (dur > 0) {
    if (from < 0) { from = 0; adjusted = true; }
    if (to > dur) { to = dur; adjusted = true; }
    if (!(to > from)) {
      from = Math.max(0, dur - 60);
      to = dur;
      adjusted = true;
    }
  } else if (!(to > from)) {
    to = from + 1;
  }
  return { from, to, center, kind, raw, adjusted };
}

const STOP_PHRASES = Object.freeze([
  '为什么', '怎么样', '怎么', '怎样', '什么', '哪里', '这里', '那里', '这个', '那个', '哪个',
  '是不是', '有没有', '请问', '告诉我', '说说', '看看', '一下', '视频里', '画面里', '这段', '那段',
  '发生', '事情', '分钟', '秒钟',
]);
const STOP_BIGRAMS = new Set([
  '这个', '那个', '哪个', '什么', '怎么', '这里', '那里', '是不', '不是', '有没', '没有',
  '一下', '告诉', '说说', '看看', '视频', '画面', '这段', '那段', '分钟', '秒钟', '发生', '事情',
]);

/**
 * 问题关键词（纯函数）：英文词 + 中文片段/2 字滑窗；去掉疑问词与时间词。
 * 目的不是分词准确，而是给证据行一个确定、可测的命中条件。
 * @param {string} question
 * @returns {string[]}
 */
export function extractKeywords(question) {
  let text = String(question ?? '')
    .replace(/第\s*[0-9零一二两三四五六七八九十百]+\s*分钟/g, ' ')
    .replace(/\d{1,3}\s*分\s*\d{1,2}\s*秒/g, ' ')
    .replace(/\d{1,2}:[0-5]\d(?::[0-5]\d)?/g, ' ');
  const out = [];
  const seen = new Set();
  const add = (word) => {
    const value = String(word ?? '').trim().toLowerCase();
    if (value.length < 2 || seen.has(value) || STOP_BIGRAMS.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  for (const word of text.match(/[A-Za-z][A-Za-z0-9_-]{1,}/g) ?? []) add(word);
  for (const run of text.match(/[\u3400-\u9fff]+/g) ?? []) {
    let cleaned = run;
    for (const stop of STOP_PHRASES) cleaned = cleaned.split(stop).join(' ');
    for (const fragment of cleaned.split(/\s+/)) {
      if (fragment.length < 2) continue;
      add(fragment);
      for (let i = 0; i + 1 < fragment.length; i += 1) add(fragment.slice(i, i + 2));
    }
  }
  return out.slice(0, 40);
}

/* ───────────────────────────── 证据解析（纯函数） ───────────────────────────── */

/**
 * 解析 `INDEX:` 分镜清单文本。返回逐格信息与逐句台词。
 * 兼容 `cell 5 (r2c1, image 1) = 00:12.81–00:17.09, frame@00:14.95, cuts 2; "台词"`，
 * 也兼容只写了 `[mm:ss] 台词` 的纯文本清单。
 * @param {string} text
 * @returns {{cells:Array<{index:number,from:number,to:number,frameAt:number,cutCount:number,text:string}>,
 *            lines:Array<{t:number,to:number,text:string}>}}
 */
export function parseIndexText(text) {
  const cells = [];
  const lines = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cell = /^cell\s+(\d+)\s+\([^)]*\)\s*=\s*(\d{1,3}:[0-5]\d(?:\.\d{1,2})?)\s*[–-]\s*(\d{1,3}:[0-5]\d(?:\.\d{1,2})?),\s*frame@(\d{1,3}:[0-5]\d(?:\.\d{1,2})?),\s*cuts\s+(\d+)(?:;\s*"(.*)"\s*)?$/.exec(line);
    if (cell) {
      const from = clockSecondsCs(cell[2]);
      const to = clockSecondsCs(cell[3]);
      const frameAt = clockSecondsCs(cell[4]);
      if (from == null || to == null) continue;
      const speech = short(String(cell[6] ?? '').replace(/^（接上格）\s*/, ''));
      cells.push({
        index: Math.max(1, Number(cell[1]) || cells.length + 1),
        from,
        to,
        frameAt: frameAt == null ? (from + to) / 2 : frameAt,
        cutCount: Math.max(0, Number(cell[5]) || 0),
        text: speech,
      });
      if (speech) lines.push({ t: from, to, text: speech });
      continue;
    }
    const marked = /^\[(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\]\s*(.+)$/.exec(line);
    if (marked) {
      const t = marked[3] == null
        ? Number(marked[1]) * 60 + Number(marked[2])
        : Number(marked[1]) * 3600 + Number(marked[2]) * 60 + Number(marked[3]);
      lines.push({ t, to: t, text: short(marked[4]) });
      continue;
    }
    const plain = /^(\d{1,3}):([0-5]\d)\s+(.+)$/.exec(line);
    if (plain) {
      const t = Number(plain[1]) * 60 + Number(plain[2]);
      lines.push({ t, to: t, text: short(plain[3]) });
    }
  }
  return { cells, lines };
}

/**
 * 解析 `LINES:` JSON（`{source,bvid,from,to,lines:[{from,to,text,speaker?}]}` 或裸数组）。
 * @param {object|string} data
 * @returns {Array<{t:number,to:number,text:string,speaker?:string}>}
 */
export function parseLinesJson(data) {
  let payload = data;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { return []; }
  }
  const list = Array.isArray(payload) ? payload : payload?.lines;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const text = short(item?.text);
    if (!text) continue;
    let t = Number(item?.from ?? item?.t);
    if (!Number.isFinite(t)) t = clockSecondsCs(item?.from ?? item?.t) ?? NaN;
    if (!Number.isFinite(t)) continue;
    let to = Number(item?.to);
    if (!Number.isFinite(to)) to = clockSecondsCs(item?.to) ?? t;
    const speaker = String(item?.speaker ?? '').trim().slice(0, 24);
    out.push({ t: Math.max(0, t), to: Math.max(t, to), text, ...(speaker ? { speaker } : {}) });
  }
  return out;
}

function normalizeLine(line) {
  const text = short(line?.text);
  if (!text) return null;
  const t = Math.max(0, asNumber(line?.t ?? line?.from, NaN));
  if (!Number.isFinite(t)) return null;
  const to = Math.max(t, asNumber(line?.to, t));
  const speaker = String(line?.speaker ?? '').trim().slice(0, 24);
  return { t, to, text, ...(speaker ? { speaker } : {}) };
}

function keywordHit(text, keywords) {
  const haystack = String(text ?? '').toLowerCase();
  return keywords.some((word) => word && haystack.includes(word));
}

/** 按时间窗 + 关键词筛选行；命中行优先保留，最多 max 行。 */
export function filterQaLines(lines, { from = 0, to = Infinity, keywords = [], max = QA_MAX_LINES } = {}) {
  const list = (Array.isArray(lines) ? lines : []).map(normalizeLine).filter(Boolean);
  const start = Math.max(0, asNumber(from, 0));
  const end = Math.max(start, asNumber(to, Number.POSITIVE_INFINITY));
  const inside = list.filter((line) => line.t >= start && line.t < end);
  const hits = inside.filter((line) => keywordHit(line.text, keywords));
  const limit = Math.max(1, Math.floor(asNumber(max, QA_MAX_LINES)));
  let picked = inside;
  if (inside.length > limit) {
    const chosen = [];
    const seen = new Set();
    const push = (line) => {
      const key = `${Math.round(line.t * 10)}|${line.text}`;
      if (seen.has(key) || chosen.length >= limit) return;
      seen.add(key);
      chosen.push(line);
    };
    // 命中行先占一半，再按时间均匀补齐（仍按时间排序输出）。
    for (const line of hits.slice(0, Math.ceil(limit / 2))) push(line);
    const step = Math.max(1, Math.floor(inside.length / Math.max(1, limit - chosen.length)));
    for (let i = 0; i < inside.length && chosen.length < limit; i += step) push(inside[i]);
    if (chosen.length && chosen[0] !== inside[0]) push(inside[0]);
    if (chosen.length && chosen[chosen.length - 1] !== inside[inside.length - 1]) push(inside[inside.length - 1]);
    picked = chosen.sort((a, b) => a.t - b.t);
  }
  return {
    lines: picked.slice(0, limit),
    hits,
    inWindow: inside.length,
    total: list.length,
    capped: inside.length > limit,
  };
}

/**
 * 关键帧时间点（纯函数）：有命中句就取命中句，否则在窗口内均匀取；最多 2 张。
 * @param {{window:{from:number,to:number}, lines?:Array, hits?:Array, scenes?:Array, count?:number}} opts
 * @returns {number[]}
 */
export function pickFrameTimes({ window = { from: 0, to: 0 }, lines = [], hits = [], scenes = [], count = 1 } = {}) {
  const n = Math.max(0, Math.min(QA_MAX_FRAMES, Math.floor(asNumber(count, 0))));
  const from = Math.max(0, asNumber(window?.from, 0));
  const to = Math.max(from, asNumber(window?.to, from));
  if (!n) return [];
  const candidates = [];
  const source = Array.isArray(hits) && hits.length ? hits : (Array.isArray(lines) && lines.length ? lines : []);
  const times = source.map((line) => asNumber(line?.t, NaN)).filter(Number.isFinite).sort((a, b) => a - b);
  if (times.length) {
    if (n === 1) candidates.push(times[Math.floor(times.length / 2)]);
    else {
      candidates.push(times[0]);
      if (times[times.length - 1] !== times[0]) candidates.push(times[times.length - 1]);
    }
  }
  // 命中句不够 n 个（或只有一个时间）时，把窗口内均匀点都塞进候选，后面去重。
  for (let i = 1; i <= n; i += 1) {
    candidates.push(from + ((to - from) * i) / (n + 1));
  }
  const sceneTimes = (Array.isArray(scenes) ? scenes : [])
    .map((scene) => asNumber(scene?.t, NaN)).filter(Number.isFinite);
  const out = [];
  for (let time of candidates) {
    if (!Number.isFinite(time)) continue;
    if (sceneTimes.length) {
      const nearest = sceneTimes.reduce((best, value) => (Math.abs(value - time) < Math.abs(best - time) ? value : best), sceneTimes[0]);
      if (Math.abs(nearest - time) <= 2) time = nearest;
    }
    time = Math.max(from, Math.min(to > from ? to - 0.1 : to, time));
    time = Math.round(time * 10) / 10;
    if (out.some((value) => Math.abs(value - time) < 0.5)) continue;
    out.push(time);
    if (out.length >= n) break;
  }
  return out;
}

/* ───────────────────────────── 缓存 ───────────────────────────── */

function cacheRead(file, readFile) {
  try {
    const raw = typeof readFile === 'function' ? readFile(file) : fs.readFileSync(file, 'utf8');
    const data = JSON.parse(String(raw));
    if (!data || typeof data !== 'object' || !data.entries || typeof data.entries !== 'object') {
      return { version: QA_VERSION, entries: {} };
    }
    return data;
  } catch {
    return { version: QA_VERSION, entries: {} };
  }
}

function cacheWrite(file, data, { writeFile = null } = {}) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = `${JSON.stringify(data)}\n`;
    const temp = `${file}.${process.pid}.tmp`;
    if (typeof writeFile === 'function') {
      writeFile(temp, text);
      fs.renameSync(temp, file);
    } else {
      fs.writeFileSync(temp, text, 'utf8');
      fs.renameSync(temp, file);
    }
    return true;
  } catch {
    return false;
  }
}

/** 证据缓存 key：`sha1(source + question + from + to + frames)`（与答案缓存共用）。 */
export function qaEvidenceKey({ source, question, from = '', to = '', frames = 2 } = {}) {
  const src = normalizeQaSource(source);
  const parts = [
    src?.key || '',
    String(question ?? '').trim(),
    from == null ? '' : String(from).trim(),
    to == null ? '' : String(to).trim(),
    String(Math.max(0, Math.min(QA_MAX_FRAMES, Math.floor(asNumber(frames, 0))))),
  ];
  return crypto.createHash('sha1').update(parts.join('\u0000')).digest('hex');
}

/** 读答案缓存（7 天；只给宿主「试问」用）。 */
export function readQaAnswerCache({ key, file = '', now = Date.now, ttlMs = QA_CACHE_TTL_MS } = {}) {
  const target = String(file || qaAnswersFile());
  const data = cacheRead(target);
  const entry = data.entries?.[key];
  if (!entry) return null;
  const at = Number(entry.at) || 0;
  if (at <= 0 || Number(now()) - at > ttlMs) {
    delete data.entries[key];
    cacheWrite(target, data);
    return null;
  }
  return entry;
}

/** 写答案缓存（LRU 最多 200 条；不存材料原文）。 */
export function writeQaAnswerCache({ key, value, file = '', now = Date.now } = {}) {
  const target = String(file || qaAnswersFile());
  const data = cacheRead(target);
  data.version = QA_VERSION;
  data.entries[key] = { ...value, at: Number(value?.at) || Number(now()) };
  const keys = Object.keys(data.entries);
  if (keys.length > QA_CACHE_MAX) {
    keys.sort((a, b) => (Number(data.entries[a]?.at) || 0) - (Number(data.entries[b]?.at) || 0));
    for (const old of keys.slice(0, keys.length - QA_CACHE_MAX)) delete data.entries[old];
  }
  return cacheWrite(target, data);
}

/* ───────────────────────────── 来源与记录 ───────────────────────────── */

/**
 * 统一片源写法：`BV…` / 本地文件名 / `{kind:'bili'|'local', ...}`。
 * @returns {{kind:'bili'|'local', bvid?:string, name?:string, key:string, label:string}|null}
 */
export function normalizeQaSource(source, { kind = '' } = {}) {
  if (source && typeof source === 'object') {
    const type = String(source.kind ?? kind ?? '').trim();
    if (type === 'local' || type === 'file') {
      const name = String(source.name ?? source.file ?? '').trim();
      if (!name) return null;
      return { kind: 'local', name, key: `local:${name.toLowerCase()}`, label: name };
    }
    const bvid = String(source.bvid ?? source.source ?? '').trim();
    if (bvid) return { kind: 'bili', bvid, key: `bili:${bvid}`, label: bvid };
    return null;
  }
  const text = String(source ?? '').trim();
  if (!text) return null;
  const type = String(kind ?? '').trim();
  if (type === 'local' || type === 'file') {
    return { kind: 'local', name: text, key: `local:${text.toLowerCase()}`, label: text };
  }
  if (/^BV[0-9A-Za-z]{10}$/.test(text)) {
    return { kind: 'bili', bvid: text, key: `bili:${text}`, label: text };
  }
  if (type !== 'bili') {
    return { kind: 'local', name: text, key: `local:${text.toLowerCase()}`, label: text };
  }
  return { kind: 'bili', bvid: text, key: `bili:${text}`, label: text };
}

function recordTime(record) {
  const t = Date.parse(String(record?.at ?? ''));
  return Number.isFinite(t) ? t : 0;
}

/** 从观看历史里找最近一条匹配记录（bvid 或本地文件名）。 */
export function findQaRecord(records, source) {
  const list = (Array.isArray(records) ? records : []).filter((item) => item && typeof item === 'object');
  const sorted = [...list].sort((a, b) => recordTime(b) - recordTime(a));
  if (source.kind === 'bili') {
    const exact = sorted.find((item) => String(item.bvid ?? '') === source.bvid);
    if (exact) return exact;
    const lower = source.bvid.toLowerCase();
    return sorted.find((item) => String(item.bvid ?? '').toLowerCase() === lower) || null;
  }
  const name = source.name;
  const stem = path.basename(name).replace(/\.[^./\\]+$/, '');
  const safe = safeFileId(name).toLowerCase();
  const wanted = new Set([name.toLowerCase(), stem.toLowerCase(), safe]);
  return sorted.find((item) => {
    if (item.local !== true) return false;
    if (wanted.has(String(item.title ?? '').trim().toLowerCase())) return true;
    return [item.index, item.board, item.sheet]
      .map((file) => path.basename(String(file ?? '')).toLowerCase())
      .some((base) => base && base.startsWith(`${safe}-`));
  }) || null;
}

/* ───────────────────────────── 证据组装 ───────────────────────────── */

function readTextFile(file, readFile) {
  try {
    if (typeof readFile === 'function') {
      const data = readFile(file);
      return data == null ? '' : String(data);
    }
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function fileExists(file, exists) {
  try {
    return typeof exists === 'function' ? exists(file) === true : fs.existsSync(file);
  } catch {
    return false;
  }
}

function derivedLinesFile(indexFile, videoPathsFn) {
  const base = path.basename(String(indexFile ?? ''));
  if (!base) return '';
  const name = base.replace(/-index\.txt$/i, '-lines.json');
  if (name === base) return '';
  try {
    const paths = videoPathsFn ? videoPathsFn() : videoPaths();
    for (const dir of [paths.asrSubs, paths.subs]) {
      const file = path.join(dir, name);
      try { if (fs.existsSync(file)) return file; } catch {}
    }
  } catch {}
  return '';
}

function readMusicNotesSafe({ source, notesFile, readNotes, limit = 3 }) {
  try {
    const list = typeof readNotes === 'function'
      ? readNotes({ file: notesFile, limit: 50 })
      : readMusicNotes({ file: notesFile, limit: 50 });
    const wanted = String(source.bvid ?? source.name ?? '').toLowerCase();
    const title = String(source.title ?? '').toLowerCase();
    return (Array.isArray(list) ? list : []).filter((note) => {
      const id = String(note?.sourceId ?? '').toLowerCase();
      if (wanted && id === wanted) return true;
      if (id && wanted && id.includes(wanted)) return true;
      return Boolean(title && String(note?.title ?? '').toLowerCase().includes(title));
    }).slice(0, Math.max(1, limit));
  } catch {
    return [];
  }
}

function defaultExtractFrame({ ffmpeg, file, at, out }) {
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const result = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-ss', String(Math.max(0, Number(at) || 0)),
      '-i', file,
      '-frames:v', '1',
      '-vf', 'scale=960:-2',
      '-q:v', '3',
      '-y', out,
    ], { timeout: 20000, windowsHide: true, encoding: 'utf8' });
    if (result.status !== 0) return { ok: false, error: String(result.stderr || `ffmpeg exit ${result.status}`).slice(0, 200) };
    const stat = fs.statSync(out);
    return stat.size > 0 ? { ok: true, bytes: stat.size } : { ok: false, error: '抽出的帧是空文件' };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 200) };
  }
}

/**
 * 直接读观看历史原始 JSONL（轮转文件 + 当前文件），按时间倒序。
 * 为什么不用 `readWatchHistory` 的展示去重：本地片 `bvid` 都是空串，30 分钟内的
 * 两条不同本地片会被展示逻辑并成一条，问答就找不到正确记录。这里只做匹配需要的规范化。
 */
export function readRawWatchRows({ file = '', limit = 500, maxBytes = 2 * 1024 * 1024 } = {}) {
  const target = String(file || videoPaths().watchHistory || '');
  if (!target) return [];
  const rotated = target.replace(/\.jsonl$/i, '.1.jsonl');
  const rows = [];
  for (const item of [rotated, target]) {
    let text = '';
    try {
      const stat = fs.statSync(item);
      if (!stat.isFile() || stat.size <= 0) continue;
      text = fs.readFileSync(item, 'utf8');
      if (text.length > maxBytes) text = text.slice(-maxBytes);
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let record = null;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record || typeof record !== 'object') continue;
      if (!record.bvid && !record.title) continue;
      rows.push(normalizeWatchEntry(record));
    }
  }
  rows.sort((a, b) => recordTime(b) - recordTime(a));
  return rows.slice(0, Math.max(1, Math.floor(asNumber(limit, 500))));
}

/**
 * 构建一次问答的证据包（不生成答案）。
 *
 * @param {object} opts
 * @param {string|object} opts.source `BV…` / 本地文件名 / `{kind,bvid|name}`
 * @param {string} opts.question 问题（≤500 字由上层校验）
 * @param {string|number} [opts.from] 起始秒或 `mm:ss`
 * @param {string|number} [opts.to] 结束秒或 `mm:ss`
 * @param {number} [opts.frames=2] 关键帧数（0–2；超过按 2 处理）
 * @param {boolean} [opts.noCache] 不读不写证据缓存
 * @param {Function} [opts.now]
 * @param {object} [opts.deps] 测试注入：readHistory/readFile/exists/readNotes/resolveLocal/extractFrame/
 *        copyFile/ffmpegPath/videoPaths/now
 * @returns {Promise<object>}
 */
export async function buildQaEvidence({
  source, question = '', from = '', to = '', frames = 2,
  env = process.env, noCache = false, cacheFile = '', now = Date.now, deps = {},
} = {}) {
  const started = Number(typeof now === 'function' ? now() : now) || Date.now();
  const q = String(question ?? '').trim();
  if (!q) return fail('QA_QUESTION', '问题不能为空', '写成「第3分钟为什么好笑」这种具体问题；最长 500 字');
  const src = normalizeQaSource(source, { kind: deps.kind });
  if (!src) return fail('QA_SOURCE', '缺少片源', '给 BV 号，或 --local 文件名');
  const framesWanted = Math.max(0, Math.min(QA_MAX_FRAMES, Math.floor(asNumber(frames, QA_MAX_FRAMES))));
  const pathsFn = typeof deps.videoPaths === 'function' ? deps.videoPaths : videoPaths;

  // 1) 最近一次观看记录
  let history = null;
  try {
    history = typeof deps.readHistory === 'function'
      ? deps.readHistory({ limit: 500 })
      : { items: readRawWatchRows({ limit: 500, file: String(deps.watchHistoryFile || '') }) };
  } catch (error) {
    return fail('QA_HISTORY', '读观看历史失败', '检查数据根/角色目录是否可读', { error: String(error?.message ?? error) });
  }
  const record = findQaRecord(history?.items, src);
  if (!record) {
    return fail('QA_NO_HISTORY', `没找到「${src.label}」的观看记录`, '先 video watch 看一遍（分镜/字幕会留下记录），再来问');
  }

  const duration = Math.max(0, asNumber(record.duration, 0));
  const title = String(record.title ?? src.label);
  const sourceOut = {
    kind: src.kind,
    ...(src.kind === 'bili' ? { bvid: src.bvid } : { name: src.name }),
    title,
    durationSec: duration,
    local: record.local === true,
  };

  // 2) 时间窗：--from/--to 优先，其次问题里的时间；都没有才用全片/关键词。
  let explicit = null;
  const fromRaw = from == null || from === '' ? null : (typeof from === 'number' ? from : parseClock(from));
  const toRaw = to == null || to === '' ? null : (typeof to === 'number' ? to : parseClock(to));
  if ((from != null && from !== '' && fromRaw == null) || (to != null && to !== '' && toRaw == null)) {
    return fail('QA_BAD_TIME', '时间格式不对', '写成 mm:ss（如 03:20）或 h:mm:ss；--from 要小于 --to');
  }
  if (fromRaw != null || toRaw != null) {
    const start = Math.max(0, fromRaw == null ? 0 : Number(fromRaw));
    const end = Math.max(0, toRaw == null ? duration : Number(toRaw));
    const clampedEnd = duration > 0 ? Math.min(end, duration) : end;
    if (!(clampedEnd > start)) {
      return fail('QA_BAD_TIME', `窗口为空：${formatTimecode(start)} → ${formatTimecode(clampedEnd)}`, '起点必须小于终点，且在片长内');
    }
    explicit = { from: start, to: clampedEnd, kind: 'explicit', raw: '', adjusted: false };
  }
  const qWindow = explicit ? null : parseQuestionWindow(q, duration);
  const keywords = extractKeywords(q);

  // 3) 材料：LINES JSON 优先；没有就读 INDEX 文本；SUBS 图只记不读。
  const hints = [];
  const notes = [];
  let indexText = '';
  let lines = [];
  let scenes = [];
  let hasIndex = false;
  let hasLinesFile = false;
  let hasSubsImage = false;
  let hasSheet = false;

  const indexFile = String(record.index ?? '');
  if (indexFile) {
    indexText = readTextFile(indexFile, deps.readFile);
    if (indexText) hasIndex = true;
  }
  let linesFile = '';
  const subsFile = String(record.subs ?? '');
  if (/\.json$/i.test(subsFile) && fileExists(subsFile, deps.exists)) linesFile = subsFile;
  if (!linesFile && indexFile) {
    const derived = derivedLinesFile(indexFile, pathsFn);
    if (derived) linesFile = derived;
  }
  if (linesFile) {
    const raw = readTextFile(linesFile, deps.readFile);
    lines = parseLinesJson(raw);
    if (lines.length) hasLinesFile = true;
  }
  const parsedIndex = indexText ? parseIndexText(indexText) : { cells: [], lines: [] };
  if (!lines.length && parsedIndex.lines.length) lines = parsedIndex.lines;
  if (!lines.length && subsFile) {
    if (/\.(json|txt|srt|ass|vtt)$/i.test(subsFile)) {
      const base = path.basename(subsFile);
      if (/\.json$/i.test(base)) {
        lines = parseLinesJson(readTextFile(subsFile, deps.readFile));
        if (lines.length) hasLinesFile = true;
      } else {
        const parsed = parseIndexText(readTextFile(subsFile, deps.readFile));
        if (parsed.lines.length) lines = parsed.lines;
      }
    } else if (/\.(jpe?g|png)$/i.test(subsFile) && fileExists(subsFile, deps.exists)) {
      hasSubsImage = true;
      hints.push(`字幕条图在 ${path.basename(subsFile)}（图不进证据文本）`);
    }
  }

  // 4) 场景切点：INDEX 的格 > 历史里的 cells 数组 > cells 数量（均匀估算，标 estimated）。
  if (parsedIndex.cells.length) {
    scenes = parsedIndex.cells.map((cell) => ({
      t: Number(cell.frameAt.toFixed(3)),
      from: Number(cell.from.toFixed(3)),
      to: Number(cell.to.toFixed(3)),
      cell: cell.index,
      cuts: cell.cutCount,
    }));
  } else if (Array.isArray(record.cells) && record.cells.length) {
    scenes = record.cells.map((cell, index) => ({
      t: asNumber(cell?.frameAt, asNumber(cell?.from, 0)),
      cell: Math.max(1, Number(cell?.index) || index + 1),
      cuts: Math.max(0, Number(cell?.cutCount) || 0),
    }));
  } else if (Number(record.cellCount) > 0 && duration > 0) {
    const count = Math.min(QA_MAX_SCENES, Math.round(Number(record.cellCount)));
    scenes = Array.from({ length: count }, (_, index) => ({
      t: Number(((index * duration) / count).toFixed(3)),
      cell: index + 1,
      estimated: true,
    }));
    hints.push(`记录里只有 ${count} 格的数量、没有逐格时间；切点为按片长均匀估算`);
  }
  if (record.board || record.sheet) hasSheet = true;

  // 5) 音乐笔记（只按 sourceId/标题匹配；没有就不编）。
  const notesFile = '';
  notes.push(...readMusicNotesSafe({ source: { ...sourceOut }, notesFile, readNotes: deps.readNotes }));

  // 6) 窗口与行筛选。
  let window;
  let selected;
  if (explicit) {
    window = { from: explicit.from, to: explicit.to };
    const filtered = filterQaLines(lines, { from: window.from, to: window.to, keywords, max: QA_MAX_LINES });
    selected = filtered.lines;
  } else if (qWindow) {
    window = { from: qWindow.from, to: qWindow.to };
    if (qWindow.adjusted) hints.push(`问题里的时间超出片长，已夹到 ${formatTimecode(window.from)}–${formatTimecode(window.to)}`);
    const filtered = filterQaLines(lines, { from: window.from, to: window.to, keywords, max: QA_MAX_LINES });
    selected = filtered.lines;
  } else {
    const hits = lines.filter((line) => keywordHit(line.text, keywords));
    if (hits.length) {
      const first = Math.min(...hits.map((line) => line.t));
      const last = Math.max(...hits.map((line) => line.to || line.t));
      window = { from: Math.max(0, first - 15), to: Math.min(duration > 0 ? duration : last + 15, last + 15) };
      if (!(window.to > window.from)) window = { from: Math.max(0, first - 15), to: first + 30 };
      const filtered = filterQaLines(lines, { from: window.from, to: window.to, keywords, max: QA_MAX_LINES });
      selected = filtered.lines;
      hints.push(`按关键词命中收窄到 ${formatTimecode(window.from)}–${formatTimecode(window.to)}`);
    } else if (duration > QA_LONG_SEC) {
      window = { from: 0, to: QA_LONG_SEC };
      const filtered = filterQaLines(lines, { from: window.from, to: window.to, keywords: [], max: QA_MAX_LINES });
      selected = filtered.lines;
      hints.push(`片长 ${formatTimecode(duration)}，问题没给时间/关键词，默认只看前 20 分钟；要更后用 --from/--to`);
    } else {
      window = { from: 0, to: duration > 0 ? duration : (lines.reduce((max, line) => Math.max(max, line.to || line.t), 0) || 0) };
      const filtered = filterQaLines(lines, { from: window.from, to: window.to, keywords: [], max: QA_MAX_LINES });
      selected = filtered.lines;
    }
  }
  if (selected.length >= QA_MAX_LINES) hints.push(`证据行已截到 ${QA_MAX_LINES} 句；用 --from/--to 或更具体的问题收窄`);
  // 场景收窄到窗口内（没有窗口信息时保留全片）。
  const scenesInWindow = scenes.filter((scene) => Number(scene.t) >= window.from - 0.01 && Number(scene.t) <= window.to + 0.01);
  const finalScenes = (scenesInWindow.length ? scenesInWindow : []).slice(0, QA_MAX_SCENES);

  // 7) 关键帧：优先本地源文件；没有本地片就用分镜图（整张，注明不是单帧）。
  const evidenceKey = qaEvidenceKey({ source: src, question: q, from, to, frames: framesWanted });
  const id = evidenceKey.slice(0, 12);
  const root = qaRoot();
  const qaDir = path.join(root, id);
  const cacheTarget = String(cacheFile || qaCacheFile());

  let framesOut = [];
  const materialBase = {
    hasIndex,
    hasLines: hasLinesFile || selected.length > 0,
    hasSubsImage,
    hasScenes: finalScenes.length > 0,
    hasSheet,
    hasLocalFile: src.kind === 'local',
    hasMusicNote: notes.length > 0,
  };

  if (framesWanted > 0) {
    try {
      fs.mkdirSync(qaDir, { recursive: true });
    } catch (error) {
      return fail('QA_FRAME_DIR', '建问答帧目录失败', '检查 <数据根>/video/qa 是否可写', { error: String(error?.message ?? error) });
    }
    const sceneSeed = finalScenes.length ? finalScenes : scenes;
    const times = pickFrameTimes({ window, lines: selected, hits: selected.filter((line) => keywordHit(line.text, keywords)), scenes: sceneSeed, count: framesWanted });
    let extractError = '';
    if (src.kind === 'local') {
      let local = null;
      try {
        local = typeof deps.resolveLocal === 'function'
          ? deps.resolveLocal(src.name)
          : resolveLocalVideo(src.name, { checkDuration: false });
      } catch (error) {
        local = { ok: false, error: String(error?.message ?? error) };
      }
      if (local?.ok) {
        let ffmpeg = '';
        try {
          ffmpeg = deps.ffmpegPath ? String(deps.ffmpegPath() || '') : requireFfmpeg();
        } catch (error) {
          extractError = String(error?.message ?? error).slice(0, 200);
        }
        if (!ffmpeg && typeof deps.extractFrame !== 'function') {
          hints.push(`本地片在，但没找到 ffmpeg，抽不了帧：${extractError || '设置 FFMPEG 环境变量'}`);
        } else {
          for (const at of times) {
            const out = path.join(qaDir, `frame-${fileTimecode(at)}.jpg`);
            if (!isInsideQaRoot(out, root)) continue;
            let result;
            try {
              result = typeof deps.extractFrame === 'function'
                ? deps.extractFrame({ ffmpeg, file: local.file, at, out })
                : defaultExtractFrame({ ffmpeg, file: local.file, at, out });
            } catch (error) {
              result = { ok: false, error: String(error?.message ?? error) };
            }
            if (result?.ok && fileExists(out, deps.exists)) {
              framesOut.push({ t: Number(at), path: out, kind: 'local' });
            } else {
              extractError = String(result?.error ?? '抽帧失败').slice(0, 200);
            }
          }
          if (!framesOut.length) hints.push(`本地片抽帧失败（${extractError || '未知原因'}），改用分镜图`);
        }
      } else {
        extractError = String(local?.error ?? '本地片找不到');
        hints.push(`本地片找不到：${extractError}；改用分镜图（旧）`);
      }
    }
    if (!framesOut.length) {
      const sheet = String(record.board || record.sheet || '');
      if (sheet && /\.(jpe?g|png)$/i.test(sheet) && fileExists(sheet, deps.exists)) {
        const at = times[0] ?? window.from;
        const out = path.join(qaDir, `frame-${fileTimecode(at)}-sheet.jpg`);
        if (isInsideQaRoot(out, root)) {
          let copied = false;
          try {
            if (typeof deps.copyFile === 'function') copied = deps.copyFile(sheet, out) !== false;
            else { fs.copyFileSync(sheet, out); copied = true; }
          } catch (error) {
            hints.push(`分镜图复制失败：${String(error?.message ?? error).slice(0, 160)}`);
          }
          if (copied && fileExists(out, deps.exists)) {
            framesOut.push({ t: Number(at), path: out, kind: 'sheet', note: '这是分镜图，不是单帧' });
            hints.push('这是分镜图，不是单帧（一张图里有多格）');
          }
        }
      } else if (!framesOut.length) {
        hints.push('没有本地片也没有分镜图，抽不了关键帧；只给文字证据');
      }
    }
    framesOut = framesOut.slice(0, QA_MAX_FRAMES);
  }

  // 8) 证据包（先算一次文本长度）。
  materialBase.hasFrames = framesOut.length > 0;
  const evidence = {
    ok: true,
    version: QA_VERSION,
    source: sourceOut,
    title,
    duration,
    window: { from: Number(window.from.toFixed(3)), to: Number(window.to.toFixed(3)) },
    lines: selected.map((line) => ({ t: Number(line.t.toFixed(3)), text: line.text, ...(line.speaker ? { speaker: line.speaker } : {}) })),
    scenes: finalScenes.map((scene) => ({ t: Number(Number(scene.t).toFixed(3)), ...(scene.cell ? { cell: scene.cell } : {}), ...(scene.cuts ? { cuts: scene.cuts } : {}), ...(scene.estimated ? { estimated: true } : {}) })),
    frames: framesOut.map((frame) => ({ t: Number(Number(frame.t).toFixed(3)), path: frame.path, ...(frame.kind ? { kind: frame.kind } : {}), ...(frame.note ? { note: frame.note } : {}) })),
    notes: notes.map((note) => ({ at: String(note.at ?? ''), title: String(note.title ?? ''), note: String(note.note ?? ''), sourceId: String(note.sourceId ?? '') })),
    hints,
    stats: {
      chars: 0,
      lines: selected.length,
      scenes: finalScenes.length,
      frames: framesOut.length,
      framesRequested: framesWanted,
      material: materialBase,
    },
    cached: false,
  };
  evidence.stats.chars = formatQaEvidence(evidence).length;

  // 9) 缓存：只存摘要；帧文件丢了就重算（避免缓存指着不存在的图）。
  if (!noCache) {
    const cache = cacheRead(cacheTarget, deps.readFile);
    const entry = cache.entries?.[evidenceKey];
    const at = Number(entry?.evidence?.at ?? entry?.at) || 0;
    const fresh = at > 0 && (Number(typeof now === 'function' ? now() : now) - at) <= QA_CACHE_TTL_MS;
    if (fresh && entry?.evidence) {
      const cachedFrames = (Array.isArray(entry.evidence.frames) ? entry.evidence.frames : [])
        .filter((frame) => frame?.path && isInsideQaRoot(frame.path, root) && fileExists(frame.path, deps.exists));
      if (!(framesWanted > 0 && cachedFrames.length === 0)) {
        const cached = {
          ...entry.evidence,
          ok: true,
          frames: cachedFrames,
          cached: true,
          stats: { ...(entry.evidence.stats || {}), frames: cachedFrames.length, ms: Math.max(0, (Number(typeof now === 'function' ? now() : now) || Date.now()) - started), cached: true },
        };
        cached.stats.chars = formatQaEvidence(cached).length;
        return cached;
      }
    }
    cache.version = QA_VERSION;
    cache.entries = cache.entries || {};
    const summary = { ...evidence, cached: false };
    delete summary.stats?.ms;
    cache.entries[evidenceKey] = {
      at: Number(typeof now === 'function' ? now() : now) || Date.now(),
      evidence: summary,
    };
    const keys = Object.keys(cache.entries);
    if (keys.length > QA_CACHE_MAX) {
      keys.sort((a, b) => (Number(cache.entries[a]?.at) || 0) - (Number(cache.entries[b]?.at) || 0));
      for (const old of keys.slice(0, keys.length - QA_CACHE_MAX)) delete cache.entries[old];
    }
    cacheWrite(cacheTarget, cache);
  }

  evidence.stats.ms = Math.max(0, (Number(typeof now === 'function' ? now() : now) || Date.now()) - started);
  return evidence;
}

/**
 * 从答案里提取 `[mm:ss]` 引用（去重、按出现顺序）。
 * @param {string} answer
 * @returns {string[]}
 */
export function extractQaCitations(answer) {
  const out = [];
  const seen = new Set();
  const re = /\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g;
  let match;
  while ((match = re.exec(String(answer ?? ''))) !== null) {
    const text = `${String(Number(match[1])).padStart(2, '0')}:${match[2]}${match[3] ? `:${match[3]}` : ''}`;
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * 答案脱敏 + ≤400 字：去本机路径/URL 查询串/token 样式，压空白。
 * @param {string} text
 * @param {{max?:number}} [opts]
 */
export function sanitizeQaAnswer(text, { max = 400 } = {}) {
  const limit = Math.max(1, Math.floor(asNumber(max, 400)));
  let out = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[A-Za-z]:\\[^\s，。；、）)】\n]+/g, '（本机路径已省略）')
    .replace(/\\\\[^\s，。；、）)】\n]+/g, '（本机路径已省略）')
    .replace(/(?<![\w.])\/(?:home|mnt|Users|tmp|var)\/[^\s，。；、）)】\n]*/g, '（本机路径已省略）')
    .replace(/\b(Bearer|token|access_token|client_secret|api_key|authorization)\s*[=:：]\s*[^\s，。；、）)】]+/gi, '$1=***')
    .replace(/\b[0-9a-f]{32,64}\b/gi, '***')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (out.length > limit) out = `${out.slice(0, limit - 1)}…`;
  return out;
}

/**
 * 证据包 → 给模型的 user 文本（只写素材，不写帧路径；模型看不到画面）。
 * 上限 8000 字；每条都带 [mm:ss]。
 * @param {object} evidence
 * @param {{maxChars?:number}} [opts]
 */
export function formatQaEvidence(evidence, { maxChars = 8000 } = {}) {
  if (!evidence || evidence.ok !== true) return '';
  const out = [];
  const title = String(evidence.title || '（未记标题）');
  const kind = evidence.source?.kind === 'local' ? '本地片' : 'B站';
  out.push(`片名：${title}；来源：${kind}；时长：${formatTimecode(evidence.duration)}`);
  out.push(`问题窗口：${formatTimecode(evidence.window?.from)}–${formatTimecode(evidence.window?.to)}`);
  if (evidence.lines?.length) {
    out.push(`台词/清单证据（${evidence.lines.length} 句）：`);
    for (const line of evidence.lines) {
      const speaker = line.speaker ? `[${line.speaker}] ` : '';
      out.push(`[${formatTimecode(line.t)}] ${speaker}${line.text}`);
    }
  } else {
    out.push('台词/清单证据：材料里没有可读的台词行。');
  }
  if (evidence.scenes?.length) {
    const times = evidence.scenes.slice(0, 40).map((scene) => `[${formatTimecode(scene.t)}]`).join(' ');
    out.push(`场景切点（${evidence.scenes.length} 个）：${times}${evidence.scenes.length > 40 ? ' …' : ''}`);
  }
  if (evidence.notes?.length) {
    out.push('音乐笔记：');
    for (const note of evidence.notes.slice(0, 3)) {
      out.push(`- ${note.title || '（无标题）'}：${note.note}`);
    }
  }
  if (evidence.frames?.length) {
    out.push(`关键帧：另有 ${evidence.frames.length} 张（${evidence.frames.map((frame) => formatTimecode(frame.t)).join('、')}）；模型看不到画面，不要描述画面内容。`);
  }
  if (!evidence.lines?.length && !evidence.scenes?.length && !evidence.notes?.length && !evidence.frames?.length) {
    out.push('材料：只有标题/时长，没有可引用的台词、切点、笔记或关键帧。');
  }
  const text = out.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}
