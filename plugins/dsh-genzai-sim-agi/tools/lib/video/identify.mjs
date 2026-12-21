/**
 * @file video/identify.mjs
 * @role 听歌识曲（R9）：fpcalc 指纹 → AcoustID 查询（只传指纹，音频不出网）→ 匹配结果/可读缺项。
 * @exports ACOUSTID_ENDPOINT, ACOUSTID_TIMEOUT_MS, ACOUSTID_CACHE_TTL_MS, ACOUSTID_MIN_INTERVAL_MS,
 *          fpcalcPath, acoustidKeyFile, readAcoustIdKey, acoustidKeyStatus, writeAcoustIdKey,
 *          fingerprint, createRateLimiter, parseAcoustidResponse, cacheRecordKey,
 *          readAcoustidCache, appendAcoustidCache, lookupAcoustId, identify
 * @note key 只从 `GENZAI_ACOUSTID_KEY` 或 `<视频根>/server/acoustid.key`（一行）读；
 *       本模块**不打印、不返回** key 值，对外只给「已配置/未配置」。
 *       没有 key / 没有匹配都返回可读结果，不当崩溃；网络错误不落缓存；缓存 30 天。
 *       限流 ≤3 次/秒（默认 334ms 间隔），超时 5s；URL 里只有 client/duration/fingerprint。
 *       P54-R8：默认缓存改 `<音乐根>/acoustid-cache.json`（`{version,entries}`）；显式传
 *       `.jsonl` 文件时仍按旧 JSONL 追加（兼容 P53 测试/旧文件）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { modelPath, videoRoot } from './models.mjs';
import { musicAcoustidCacheFile, videoTmpRoot } from './store.mjs';
import {
  cleanupTempDir, extractWav, makeTempDir, probeDuration,
} from './audio.mjs';
import { sourceIdentity, wavIdentity } from './identity.mjs';

export const ACOUSTID_ENDPOINT = 'https://api.acoustid.org/v2/lookup';
export const ACOUSTID_TIMEOUT_MS = 5000;
export const ACOUSTID_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ACOUSTID_MIN_INTERVAL_MS = 334; // 1000/3，留 1ms 余量
export const ACOUSTID_FP_LENGTH = 120;
export const ACOUSTID_MAX_MATCHES = 5;
const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
// 进程内共享限流器：同一条识别链路里多次 lookup 也保持 ≤3 次/秒。
let sharedRateLimiter = null;

function defaultRateLimiter() {
  if (!sharedRateLimiter) sharedRateLimiter = createRateLimiter();
  return sharedRateLimiter;
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function fetchErrorText(error) {
  return String(error?.name === 'TimeoutError' || error?.name === 'AbortError'
    ? '请求超时'
    : (error?.message || error || ''));
}

function timeoutSignal(ms) {
  const value = Math.max(1000, Number(ms) || ACOUSTID_TIMEOUT_MS);
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(value) : undefined;
}

/** fpcalc 路径：环境变量 > 视频根 bin（清单同源，不另写一份）。 */
export function fpcalcPath({ env = process.env, root = '' } = {}) {
  return path.resolve(String(env?.GENZAI_FPCALC || modelPath('fpcalc', { root: root || videoRoot() })));
}

/** AcoustID key 文件（`<视频根>/server/acoustid.key`；一行）。 */
export function acoustidKeyFile({ root = '' } = {}) {
  return path.join(path.resolve(String(root || videoRoot())), 'server', 'acoustid.key');
}

/**
 * 读 key：环境变量优先，其次 key 文件第一行。
 * 返回值里带 key（只给同进程的查询用）；**不要**塞进日志/HTTP/页面。
 * @returns {{key:string, source:'env'|'file'|'', configured:boolean, invalid:boolean}}
 */
export function readAcoustIdKey({ env = process.env, root = '' } = {}) {
  const fromEnv = String(env?.GENZAI_ACOUSTID_KEY ?? '').trim();
  if (fromEnv) {
    return KEY_RE.test(fromEnv)
      ? { key: fromEnv, source: 'env', configured: true, invalid: false }
      : { key: '', source: 'env', configured: false, invalid: true };
  }
  let raw = '';
  try {
    raw = fs.readFileSync(acoustidKeyFile({ root }), 'utf8');
  } catch {
    return { key: '', source: '', configured: false, invalid: false };
  }
  const line = String(raw).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
  if (!line) return { key: '', source: 'file', configured: false, invalid: false };
  return KEY_RE.test(line)
    ? { key: line, source: 'file', configured: true, invalid: false }
    : { key: '', source: 'file', configured: false, invalid: true };
}

/** 给页面/状态用的只读状态：只有「已配置/未配置」与来源，没有 key。 */
export function acoustidKeyStatus({ env = process.env, root = '' } = {}) {
  const result = readAcoustIdKey({ env, root });
  return {
    configured: result.configured === true,
    source: result.source,
    invalid: result.invalid === true,
  };
}

/**
 * 保存 key 到 `<视频根>/server/acoustid.key`（只写；不返回值）。
 * @returns {{ok:true}|{ok:false, code:string, error:string, hint:string}}
 */
export function writeAcoustIdKey(input, { root = '' } = {}) {
  const key = String(input ?? '').trim();
  if (!key) {
    return { ok: false, code: 'ACOUSTID_KEY_EMPTY', error: 'key 是空的', hint: '到 acoustid.org 免费注册应用后复制 Application key' };
  }
  if (!KEY_RE.test(key)) {
    return {
      ok: false,
      code: 'ACOUSTID_KEY_INVALID',
      error: 'key 形状不对（只允许字母/数字/下划线/短横线，8–128 位）',
      hint: 'AcoustID 的 Application key 一般 10 位左右；别把注册邮箱/密码填进来',
    };
  }
  try {
    const file = acoustidKeyFile({ root });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: 'ACOUSTID_KEY_WRITE_FAILED',
      error: String(error?.message ?? error).slice(0, 300),
      hint: '确认视频根可写；也可以改用环境变量 GENZAI_ACOUSTID_KEY',
    };
  }
}

/**
 * fpcalc -json -length 120 → `{duration,fingerprint}`。
 * @returns {{ok:true,duration:number,fingerprint:string,chars:number,ms:number}
 *          |{ok:false,code:string,error:string,hint:string}}
 */
export function fingerprint(wavPath, {
  fpcalc = '', env = process.env, root = '', timeoutMs = 60000,
  spawnSyncImpl = spawnSync, now = Date.now,
} = {}) {
  const started = now();
  const file = path.resolve(String(wavPath ?? ''));
  if (!file || !fs.existsSync(file)) {
    return { ok: false, code: 'FPCALC_FILE_MISSING', error: '找不到音频文件', hint: '先抽 16k wav，或检查 --local 路径' };
  }
  const exe = String(fpcalc || fpcalcPath({ env, root }));
  if (!fs.existsSync(exe)) {
    return {
      ok: false,
      code: 'FPCALC_NOT_FOUND',
      error: '找不到 fpcalc.exe',
      hint: '运行 node plugins/dsh-genzai-sim-agi/scripts/install-video-env.mjs --check 看缺什么',
    };
  }
  let result;
  try {
    result = spawnSyncImpl(exe, ['-json', '-length', String(ACOUSTID_FP_LENGTH), file], {
      encoding: 'utf8', windowsHide: true, timeout: Math.max(1000, asNumber(timeoutMs, 60000)),
    });
  } catch (error) {
    return { ok: false, code: 'FPCALC_FAILED', error: `指纹生成失败：${String(error?.message ?? error).slice(0, 300)}`, hint: '' };
  }
  if (result?.error) {
    const timedOut = result.error.code === 'ETIMEDOUT' || /timed out/i.test(String(result.error.message ?? ''));
    return {
      ok: false,
      code: timedOut ? 'FPCALC_TIMEOUT' : 'FPCALC_FAILED',
      error: timedOut ? `fpcalc 超过 ${Math.round(timeoutMs / 1000)} 秒` : `fpcalc 失败：${String(result.error.message ?? result.error).slice(0, 300)}`,
      hint: 'fpcalc 只认音频轨；视频先用 ffmpeg 抽 wav',
    };
  }
  if (Number(result.status) !== 0) {
    const tail = String(result.stderr || '').split(/\r?\n/).filter((line) => line.trim()).slice(-3).join(' ');
    return { ok: false, code: 'FPCALC_FAILED', error: `fpcalc 退出码 ${result.status}${tail ? `：${tail}` : ''}`.slice(0, 400), hint: '确认 wav 不是空的/损坏' };
  }
  let parsed = null;
  const stdout = String(result.stdout || '').trim();
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const start = stdout.indexOf('{');
    const end = stdout.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { parsed = JSON.parse(stdout.slice(start, end + 1)); } catch {}
    }
  }
  const fp = String(parsed?.fingerprint ?? '');
  const duration = Math.max(0, asNumber(parsed?.duration, 0));
  if (!fp) {
    return { ok: false, code: 'FPCALC_EMPTY', error: 'fpcalc 没有返回指纹（音频太短或没有音轨）', hint: '至少给 10 秒以上的音频' };
  }
  return {
    ok: true,
    duration: Number(duration.toFixed(3)),
    fingerprint: fp,
    chars: fp.length,
    ms: Math.max(0, now() - started),
  };
}

/**
 * 进程内限流器：串行排队，保证任意 1 秒内不超过 maxPerSecond 次。
 * @returns {{wait:()=>Promise<void>, intervalMs:number, calls:()=>number}}
 */
export function createRateLimiter({
  maxPerSecond = 3, now = Date.now, sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const perSecond = Math.max(1, Math.floor(asNumber(maxPerSecond, 3)));
  const intervalMs = Math.max(1, Math.ceil(1000 / perSecond) + 1);
  let lastAt = Number.NEGATIVE_INFINITY;
  let calls = 0;
  return {
    intervalMs,
    calls: () => calls,
    async wait() {
      const t = now();
      const at = Math.max(t, lastAt + intervalMs);
      lastAt = at;
      calls += 1;
      const delay = at - t;
      if (delay > 0) await sleepImpl(delay);
    },
  };
}

/** AcoustID JSON → 统一匹配数组（纯函数；按 score 降序、去重、取前 N）。 */
export function parseAcoustidResponse(body, { limit = ACOUSTID_MAX_MATCHES } = {}) {
  if (!body || body.status !== 'ok' || !Array.isArray(body.results)) return [];
  const seen = new Set();
  const matches = [];
  for (const result of body.results) {
    const score = Math.max(0, Math.min(1, asNumber(result?.score, 0)));
    const recordings = Array.isArray(result?.recordings) ? result.recordings : [];
    for (const recording of recordings) {
      const title = String(recording?.title ?? '').trim();
      if (!title) continue;
      const artists = (Array.isArray(recording?.artists) ? recording.artists : [])
        .map((item) => String(item?.name ?? '').trim()).filter(Boolean);
      const releasegroups = (Array.isArray(recording?.releasegroups) ? recording.releasegroups : [])
        .map((item) => String(item?.title ?? '').trim()).filter(Boolean);
      const artist = artists.join(' / ');
      const id = String(recording?.id ?? '').trim();
      const dedupe = `${title}\u0000${artist}`;
      if (seen.has(dedupe)) {
        const existing = matches.find((item) => `${item.title}\u0000${item.artist}` === dedupe);
        if (existing && score > existing.score) existing.score = score;
        continue;
      }
      seen.add(dedupe);
      matches.push({
        score: Number(score.toFixed(4)),
        title,
        artist,
        artists,
        releasegroup: releasegroups[0] || '',
        releasegroups,
        id,
      });
    }
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Number(limit) || ACOUSTID_MAX_MATCHES));
}

/** 缓存记录键：指纹哈希 + 时长（同一段音频不同时长不串）。 */
export function cacheRecordKey(fingerprintValue, duration) {
  const payload = `${String(fingerprintValue ?? '')}|${Math.round(asNumber(duration, 0))}`;
  return crypto.createHash('sha1').update(payload).digest('hex');
}

/** 读缓存文件：`.json` 走 `{version,entries}`；旧 JSONL 逐行；损坏行跳过。 */
function readCacheRecords(target) {
  let raw = '';
  try { raw = fs.readFileSync(target, 'utf8'); } catch { return { entries: [], format: 'missing' }; }
  const text = String(raw).replace(/^\uFEFF/, '').trim();
  if (!text) return { entries: [], format: 'empty' };
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const bag = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.entries : null;
      if (bag && typeof bag === 'object' && !Array.isArray(bag)) {
        return { entries: Object.values(bag).filter((item) => item && typeof item === 'object'), format: 'json' };
      }
    } catch {}
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object') entries.push(record);
    } catch {}
  }
  return { entries, format: 'jsonl' };
}

/**
 * 读 AcoustID 缓存（新 `.json` 或旧 `.jsonl`）。损坏行跳过；过期不命中。
 * @returns {{hit:boolean, record?:object, file:string, entries:number, format:string}}
 */
export function readAcoustidCache(key, { file = '', now = Date.now, ttlMs = ACOUSTID_CACHE_TTL_MS } = {}) {
  const target = String(file || musicAcoustidCacheFile());
  const loaded = readCacheRecords(target);
  let entries = 0;
  let hit = null;
  const floor = now() - Math.max(0, asNumber(ttlMs, ACOUSTID_CACHE_TTL_MS));
  for (const record of loaded.entries) {
    const at = Date.parse(String(record?.at ?? ''));
    if (!Number.isFinite(at) || at < floor) continue;
    entries += 1;
    if (record.key === key && !hit) hit = record;
  }
  return { hit: Boolean(hit), record: hit || undefined, file: target, entries, format: loaded.format };
}

/**
 * 追加一条缓存（失败不抛）。
 * - 默认/`.json`：原子重写 `{version:1,entries:{<key>:record}}`（只留 30 天、最多 500 条）；
 * - 显式 `.jsonl`：沿用 P53 的逐行追加（旧文件/旧测试兼容）。
 */
export function appendAcoustidCache(record, { file = '', now = Date.now, ttlMs = ACOUSTID_CACHE_TTL_MS } = {}) {
  const target = String(file || musicAcoustidCacheFile());
  const entry = {
    at: new Date(now()).toISOString(),
    key: String(record?.key ?? ''),
    duration: Math.round(asNumber(record?.duration, 0)),
    matches: Array.isArray(record?.matches) ? record.matches : [],
    noMatch: record?.noMatch === true,
  };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (/\.json$/i.test(target) && !/\.jsonl$/i.test(target)) {
      const loaded = readCacheRecords(target);
      const bag = {};
      const floor = now() - Math.max(0, asNumber(ttlMs, ACOUSTID_CACHE_TTL_MS));
      for (const item of loaded.entries) {
        const at = Date.parse(String(item?.at ?? ''));
        if (!Number.isFinite(at) || at < floor) continue;
        if (item.key) bag[String(item.key)] = item;
      }
      bag[entry.key] = entry;
      const keys = Object.keys(bag);
      const kept = keys.sort((a, b) => Date.parse(String(bag[b].at)) - Date.parse(String(bag[a].at))).slice(0, 500);
      const out = { version: 1, entries: Object.fromEntries(kept.map((k) => [k, bag[k]])) };
      const temp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(out)}\n`, 'utf8');
      fs.renameSync(temp, target);
      return { ok: true, file: target, format: 'json' };
    }
    fs.appendFileSync(target, `${JSON.stringify(entry)}\n`, 'utf8');
    return { ok: true, file: target, format: 'jsonl' };
  } catch (error) {
    return { ok: false, file: target, error: String(error?.message ?? error) };
  }
}

function failure(code, error, hint = '', extra = {}) {
  return { ok: false, code, error, hint, ...extra };
}

/**
 * AcoustID lookup（只传指纹；≤3/s；5s 超时；30 天缓存）。
 * @returns {Promise<{ok:true, matches:Array, cached:boolean, ms:number}
 *          |{ok:false, code:string, error:string, hint:string, cached?:boolean}>}
 */
export async function lookupAcoustId({
  fingerprint: fp = '', duration = 0, key = '', env = process.env, root = '',
  cacheFile = '', cache = true, fetchImpl = globalThis.fetch, now = Date.now,
  timeoutMs = ACOUSTID_TIMEOUT_MS, rateLimiter = null, minIntervalMs = ACOUSTID_MIN_INTERVAL_MS,
} = {}) {
  const started = now();
  const fpValue = String(fp ?? '');
  if (!fpValue) return failure('ACOUSTID_NO_FINGERPRINT', '没有指纹，无法查 AcoustID', '先跑 fpcalc');
  const keyInfo = key ? { key: String(key), configured: true, source: 'explicit', invalid: false } : readAcoustIdKey({ env, root });
  if (!keyInfo.configured) {
    return failure('ACOUSTID_KEY_MISSING',
      keyInfo.invalid ? 'AcoustID key 形状不对（按未配置处理）' : 'AcoustID 未配置 key',
      '到 acoustid.org 免费注册应用（1 分钟），把 Application key 填进视频页「AcoustID key」或设 GENZAI_ACOUSTID_KEY；不影响标签/听歌',
      { configured: false, fingerprintChars: fpValue.length });
  }
  const recordKey = cacheRecordKey(fpValue, duration);
  const cacheFileResolved = String(cacheFile || videoAcoustidCacheFile());
  if (cache) {
    const hit = readAcoustidCache(recordKey, { file: cacheFileResolved, now });
    if (hit.hit && hit.record) {
      const matches = Array.isArray(hit.record.matches) ? hit.record.matches : [];
      if (hit.record.noMatch === true || matches.length === 0) {
        return failure('NO_MATCH', '没有匹配到正式发行的录音',
          'AI 翻唱/纯音乐/现场版认不出是正常的；可以改用标签 + 听歌词', { matches: [], cached: true, ms: 0 });
      }
      return { ok: true, matches, cached: true, ms: 0, noMatch: false };
    }
  }
  if (typeof fetchImpl !== 'function') return failure('ACOUSTID_NO_FETCH', '当前 Node 没有 fetch', '');
  const limiter = rateLimiter || defaultRateLimiter();
  try {
    await limiter.wait();
  } catch (error) {
    return failure('ACOUSTID_RATE_LIMIT', `限流等待失败：${String(error?.message ?? error).slice(0, 200)}`, '');
  }
  const params = new URLSearchParams({
    client: keyInfo.key,
    format: 'json',
    meta: 'recordings releasegroups',
    duration: String(Math.round(asNumber(duration, 0))),
    fingerprint: fpValue,
  });
  let res;
  try {
    res = await fetchImpl(`${ACOUSTID_ENDPOINT}?${params.toString()}`, {
      method: 'GET',
      signal: timeoutSignal(timeoutMs),
      headers: { accept: 'application/json' },
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return failure(timedOut ? 'ACOUSTID_TIMEOUT' : 'ACOUSTID_NETWORK',
      timedOut ? `AcoustID ${Math.round(timeoutMs / 1000)} 秒没响应` : `连不上 AcoustID：${fetchErrorText(error).slice(0, 200)}`,
      '识曲只是锦上添花：关掉 AcoustID 不影响标签/听歌；网络恢复后再试');
  }
  let body = null;
  try { body = await res.json(); } catch {}
  if (Number(res.status) === 429) {
    return failure('ACOUSTID_RATE_LIMITED', 'AcoustID 限流了（429）', '等 1 分钟再试；本地限流是 ≤3 次/秒');
  }
  if (Number(res.status) === 401 || Number(res.status) === 403 || body?.error?.code === 4) {
    return failure('ACOUSTID_KEY_INVALID', 'AcoustID 说 key 无效', '到 acoustid.org 检查 Application key；key 只存本机');
  }
  if (!res.ok || !body || body.status !== 'ok') {
    const message = String(body?.error?.message || body?.error || `HTTP ${res.status}`).slice(0, 200);
    return failure('ACOUSTID_HTTP', `AcoustID 查询失败：${message}`, '看图/网络；没有 key 时不会走到这一步');
  }
  const matches = parseAcoustidResponse(body);
  const ms = Math.max(0, now() - started);
  appendAcoustidCache({ key: recordKey, duration, matches, noMatch: matches.length === 0 }, { file: cacheFileResolved, now });
  if (!matches.length) {
    return failure('NO_MATCH', '没有匹配到正式发行的录音',
      'AI 翻唱/纯音乐/现场版认不出是正常的；可以改用标签 + 听歌词', { matches: [], cached: false, ms });
  }
  return { ok: true, matches, cached: false, ms, noMatch: false };
}

/**
 * 识曲全流程：取源/抽音频 → fpcalc → AcoustID。
 * 没有 key 也照样出指纹（方便离线留证），只把查询标成不可用。
 * @returns {Promise<object>} 统一结果；失败带 code/error/hint，不抛。
 */
export async function identify({
  source = null, wav = '', from = 0, to = null, env = process.env, root = '',
  ffmpeg = '', cache = true, cacheFile = '', fetchImpl = globalThis.fetch,
  timeoutMs = ACOUSTID_TIMEOUT_MS, includeFingerprint = true, now = Date.now,
  deps = {},
} = {}) {
  const started = now();
  const fpImpl = deps.fingerprint || fingerprint;
  const lookupImpl = deps.lookupAcoustId || lookupAcoustId;
  const keyStatusImpl = deps.acoustidKeyStatus || acoustidKeyStatus;
  const extractImpl = deps.extractWav || extractWav;
  let wavPath = wav ? path.resolve(String(wav)) : '';
  let tempDir = '';
  let duration = 0;
  const identity = source ? sourceIdentity(source) : (wavPath ? wavIdentity(wavPath) : { id: '', stamp: '' });
  try {
    if (!wavPath) {
      if (!source) return failure('IDENTIFY_NO_AUDIO', '没有音频源（给 src 或 wav）', '');
      const media = source.video || source;
      const base = (() => {
        try { return videoTmpRoot(); } catch { return ''; }
      })();
      tempDir = (deps.makeTempDir || makeTempDir)({ baseDir: base || undefined, prefix: 'genzai-identify-' });
      const outPath = path.join(tempDir, 'input.wav');
      const extracted = extractImpl({
        src: media, from, to, outPath, ffmpeg,
        timeoutMs: deps.extractTimeoutMs, spawnSyncImpl: deps.spawnSyncImpl,
      });
      if (!extracted?.ok) return failure(extracted?.code || 'IDENTIFY_AUDIO_FAILED', extracted?.error || '抽音频失败', '检查 ffmpeg/片源');
      wavPath = extracted.outPath;
    }
    duration = probeDuration(wavPath, { ffmpeg, spawnSyncImpl: deps.probeSpawnSync });
    const fp = fpImpl(wavPath, {
      env, root, fpcalc: deps.fpcalc, timeoutMs: deps.fpcalcTimeoutMs,
      spawnSyncImpl: deps.fpSpawnSync, now,
    });
    if (!fp?.ok) {
      return failure(fp?.code || 'FPCALC_FAILED', fp?.error || '指纹生成失败', fp?.hint || '', {
        duration: Number(duration.toFixed(3)) || 0,
      });
    }
    const fpDuration = Math.max(0, asNumber(fp.duration, duration));
    const lookup = await lookupImpl({
      fingerprint: fp.fingerprint, duration: fpDuration, env, root, cache,
      cacheFile, fetchImpl, timeoutMs, now, rateLimiter: deps.rateLimiter,
    });
    const base = {
      duration: Number(fpDuration.toFixed(3)) || 0,
      fingerprint: includeFingerprint ? fp.fingerprint : '',
      fingerprintChars: fp.chars ?? fp.fingerprint.length,
      fingerprintMs: fp.ms,
      source: { kind: String(source?.kind || ''), id: String(source?.id || identity.id || ''), title: String(source?.title || '') },
      ms: Math.max(0, now() - started),
    };
    if (!lookup?.ok) {
      return {
        ok: false,
        code: String(lookup?.code || 'ACOUSTID_FAILED'),
        error: String(lookup?.error || '识曲失败'),
        hint: String(lookup?.hint || ''),
        configured: keyStatusImpl({ env, root }).configured === true,
        matches: Array.isArray(lookup?.matches) ? lookup.matches : [],
        cached: lookup?.cached === true,
        ...base,
      };
    }
    return {
      ok: true,
      configured: true,
      matches: Array.isArray(lookup.matches) ? lookup.matches : [],
      best: Array.isArray(lookup.matches) && lookup.matches.length ? lookup.matches[0] : null,
      cached: lookup.cached === true,
      ...base,
    };
  } finally {
    if (tempDir) cleanupTempDir(tempDir, { baseDir: path.dirname(tempDir), log: () => {} });
  }
}
