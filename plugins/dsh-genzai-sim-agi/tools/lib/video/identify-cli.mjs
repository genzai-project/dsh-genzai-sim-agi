/**
 * @file video/identify-cli.mjs
 * @role `video identify` 的实现：`<BV|--local 文件> [--from/--to] [--json]`。
 * @exports IDENTIFY_USAGE, parseIdentifyArgs, runIdentify
 * @note 只做「取源 → 抽 wav → fpcalc 指纹 → AcoustID（只传指纹）」；
 *       没有 key / 没有匹配都输出可读结果，不崩溃。临时 wav 用完清。
 */
import path from 'node:path';
import { parseClock, parseWindow } from '../frame-plan.mjs';
import { requireFfmpeg } from '../ffmpeg.mjs';
import {
  cleanupTempDir, extractWav, formatTime, makeTempDir,
} from './audio.mjs';
import { resolveSource } from './source.mjs';
import { identify } from './identify.mjs';
import { videoTmpRoot } from './store.mjs';

export const IDENTIFY_USAGE = '用法: node video.mjs identify <BV|--local 文件名> [--from 00:00] [--to 01:10] '
  + '[--no-cache] [--json]';

/**
 * 解析 identify 参数（纯函数）。
 * @param {string[]} argv
 * @returns {{ok:true,bvid:string,local:string,from:string,to:string,json:boolean,cache:boolean}
 *          |{ok:false,code:string,error:string}}
 */
export function parseIdentifyArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const out = { bvid: '', local: '', from: '', to: '', json: false, cache: true };
  const valueFlags = new Set(['from', 'to', 'local']);
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (!arg.startsWith('--')) {
      if (out.bvid) return { ok: false, code: 'IDENTIFY_ARGS', error: `只能给一个 BV（多了：${arg}）` };
      out.bvid = arg;
      continue;
    }
    const name = arg.slice(2);
    if (name === 'json') { out.json = true; continue; }
    if (name === 'no-cache') { out.cache = false; continue; }
    if (!valueFlags.has(name)) return { ok: false, code: 'IDENTIFY_ARGS', error: `不认识的参数：--${name}` };
    const next = list[i + 1];
    if (next === undefined || next.startsWith('--')) {
      return { ok: false, code: 'IDENTIFY_ARGS', error: `--${name} 后面要给值` };
    }
    i += 1;
    out[name] = next;
  }
  if (!out.bvid && !out.local) return { ok: false, code: 'IDENTIFY_ARGS', error: '要给 BV 或 --local 文件名' };
  if (out.bvid && out.local) return { ok: false, code: 'IDENTIFY_ARGS', error: 'BV 与 --local 只能给一个' };
  if (out.from && parseClock(out.from) == null) return { ok: false, code: 'IDENTIFY_ARGS', error: `--from 不是合法时间：${out.from}` };
  if (out.to && parseClock(out.to) == null) return { ok: false, code: 'IDENTIFY_ARGS', error: `--to 不是合法时间：${out.to}` };
  return { ok: true, ...out };
}

/**
 * 跑一次 `video identify`。
 * @param {{argv?:string[], emit?:(line:string)=>void, env?:object, deps?:object}} [opts]
 * @returns {Promise<{ok:boolean, exitCode:number, text:string[], errors:string[], json?:object}>}
 */
export async function runIdentify({ argv = [], emit = null, env = process.env, deps = {} } = {}) {
  const text = [];
  const human = [];
  const errors = [];
  const out = (line) => {
    const value = String(line);
    text.push(value);
    if (typeof emit === 'function') {
      try { emit(value); } catch { /* 打印失败不影响流程 */ }
    }
  };
  const note = (line) => { human.push(String(line)); };
  const parsed = parseIdentifyArgs(argv);
  if (!parsed.ok) {
    errors.push(`${parsed.code}: ${parsed.error}`);
    return { ok: false, exitCode: 2, text, errors, code: parsed.code };
  }
  const resolveImpl = deps.resolveSource || resolveSource;
  const identifyImpl = deps.identify || identify;
  const extractImpl = deps.extractWav || extractWav;
  let ffmpeg = '';
  if (deps.ffmpeg !== undefined) {
    ffmpeg = String(deps.ffmpeg || '');
  } else {
    try {
      ffmpeg = (deps.requireFfmpeg || requireFfmpeg)();
    } catch (error) {
      errors.push(String(error?.message || error));
      return { ok: false, exitCode: 2, text, errors };
    }
  }
  const resolved = await resolveImpl({
    kind: parsed.local ? 'file' : 'bili',
    spec: parsed.local || parsed.bvid,
    opts: { ffmpeg, high: false },
  });
  if (!resolved?.ok) {
    errors.push(`${resolved?.code || 'VIDEO_SOURCE_FAILED'}: ${resolved?.error || '取源失败'}`);
    return { ok: false, exitCode: 3, text, errors };
  }
  const src = resolved.src;
  const win = parseWindow({ from: parsed.from, to: parsed.to }, src.duration);
  if (win.error) {
    errors.push(win.error);
    return { ok: false, exitCode: 2, text, errors };
  }
  let tempDir = '';
  try {
    const base = (() => { try { return videoTmpRoot(); } catch { return ''; } })();
    tempDir = (deps.makeTempDir || makeTempDir)({ baseDir: base || undefined, prefix: 'genzai-identify-cli-' });
    const inputWav = path.join(tempDir, 'input.wav');
    const extracted = extractImpl({
      src: src.video || src, from: win.start, to: win.end, outPath: inputWav, ffmpeg,
      timeoutMs: deps.extractTimeoutMs, spawnSyncImpl: deps.spawnSyncImpl,
    });
    if (!extracted?.ok) {
      errors.push(`${extracted?.code || 'IDENTIFY_AUDIO_FAILED'}: ${extracted?.error || '抽音频失败'}`);
      return { ok: false, exitCode: 2, text, errors };
    }
    const result = await identifyImpl({
      source: src,
      wav: inputWav,
      env,
      ffmpeg,
      cache: parsed.cache,
      now: Date.now,
      deps: deps.identifyDeps,
    });
    const duration = Number(result?.duration) || Number(win.end - win.start) || 0;
    note(`标题: ${String(src.title ?? '')}`);
    note(`UP: ${String(src.owner ?? '')}   时长: ${Number(src.duration) || 0}s`);
    note(`窗口: ${formatTime(win.start)}–${formatTime(win.end)}（${(win.end - win.start).toFixed(1)}s）`);
    if (result?.fingerprintChars) {
      note(`指纹: chromaprint · ${duration.toFixed(1)}s · ${result.fingerprintChars} 字符（只传指纹；音频不出网）`);
    }
    const configured = result?.configured === true;
    note(`AcoustID: ${configured ? '已配置' : '未配置'}`);
    if (result?.ok && Array.isArray(result.matches) && result.matches.length) {
      for (const [index, match] of result.matches.entries()) {
        const score = Math.round((Number(match.score) || 0) * 100);
        const release = match.releasegroup ? `（发行组：${match.releasegroup}）` : '';
        note(`匹配 ${index + 1}: ${score}% 《${match.title}》${match.artist ? ` — ${match.artist}` : ''}${release}`);
      }
    } else {
      note(`识曲: ${String(result?.code || 'NO_MATCH')}${result?.error ? ` · ${result.error}` : ''}${result?.cached ? ' · 缓存命中' : ''}`);
      if (result?.hint) note(`提示: ${result.hint}`);
    }
    const json = {
      ok: result?.ok === true,
      code: result?.code || '',
      configured,
      duration: result?.duration ?? 0,
      fingerprint: result?.fingerprint || '',
      fingerprintChars: result?.fingerprintChars ?? 0,
      fingerprintMs: result?.fingerprintMs ?? 0,
      matches: Array.isArray(result?.matches) ? result.matches : [],
      best: result?.best || null,
      cached: result?.cached === true,
      ms: result?.ms ?? 0,
      hint: result?.hint || '',
      source: {
        kind: src.kind,
        id: String(src.id || ''),
        bvid: String(src.meta?.bvid || ''),
        title: String(src.title || ''),
        duration: Number(src.duration) || 0,
      },
      window: { from: Number(win.start.toFixed(3)), to: Number(win.end.toFixed(3)) },
    };
    if (parsed.json) out(JSON.stringify(json, null, 2));
    else for (const line of human) out(line);
    const matched = json.ok && json.matches.length > 0;
    if (!matched) {
      errors.push(`${json.code || 'NO_MATCH'}: ${result?.error || '没有匹配到正式发行的录音'}`);
      if (result?.hint) errors.push(String(result.hint));
    }
    return { ok: matched, exitCode: matched ? 0 : 4, text, errors, json };
  } finally {
    cleanupTempDir(tempDir, { baseDir: path.dirname(tempDir || ''), log: () => {} });
  }
}
