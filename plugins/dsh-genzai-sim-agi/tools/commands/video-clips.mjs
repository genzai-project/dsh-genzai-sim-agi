#!/usr/bin/env node
// P54-R6：高光片段 `video clips`。
// 本地源：剪 15–45s 非重叠片段（短片自适应）→ data/video/clips/<id>/{clip.mp4,cover.jpg,meta.json}。
// B站 源：当前明确返回 CLIPS_SOURCE_LOCAL_ONLY（不下载整片、不假装能剪）。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseClock } from '../lib/frame-plan.mjs';
import { createClips, listClips, removeClip, CLIP_DEFAULT_OPTIONS } from '../lib/video/clips.mjs';
import { formatTimecode } from '../lib/video/qa.mjs';

export const CLIPS_USAGE = '用法: node video.mjs clips <BV|--local 文件名> [--count 3] [--min 15] [--max 45] '
  + '[--from 00:00] [--to 00:30] [--no-cover] [--json]\n'
  + '       node video.mjs clips --list [--json]\n'
  + '       node video.mjs clips --remove <id>';

function argError(error, hint = CLIPS_USAGE) {
  return { ok: false, code: 'CLIPS_SOURCE', error, hint };
}

/**
 * 解析 clips 参数（纯函数）。
 * @returns {{ok:true, action:'create'|'list'|'remove', source:string, kind:string, count:number,
 *            minSec:number, maxSec:number, from:string, to:string, noCover:boolean, json:boolean, id:string}}
 */
export function parseClipsArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {
    action: 'create', source: '', kind: '', count: CLIP_DEFAULT_OPTIONS.count,
    minSec: CLIP_DEFAULT_OPTIONS.minSec, maxSec: CLIP_DEFAULT_OPTIONS.maxSec,
    from: '', to: '', noCover: false, json: false, id: '', positionals: [],
  };
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? '');
    if (raw === '--json') { out.json = true; continue; }
    if (raw === '--no-cover') { out.noCover = true; continue; }
    if (raw === '--list') { out.action = 'list'; continue; }
    if (raw === '--remove') {
      const value = String(args[i + 1] ?? '').trim();
      if (!value || value.startsWith('--')) return argError('--remove 后面要跟片段 id');
      out.action = 'remove';
      out.id = value;
      i += 1;
      continue;
    }
    if (['--local', '--file', '--count', '--min', '--max', '--from', '--to'].includes(raw)) {
      const value = String(args[i + 1] ?? '').trim();
      if (!value || value.startsWith('--')) return argError(`${raw} 后面要跟值`);
      if (raw === '--local' || raw === '--file') { out.kind = 'local'; out.source = value; }
      else if (raw === '--count') {
        if (!/^\d{1,2}$/.test(value)) return argError('--count 要给 1–10 的整数');
        out.count = Math.max(1, Math.min(10, Number(value)));
      } else if (raw === '--min') {
        if (!/^\d{1,2}$/.test(value)) return argError('--min 要给 6–45 的整数秒');
        out.minSec = Math.max(6, Math.min(45, Number(value)));
      } else if (raw === '--max') {
        if (!/^\d{1,2}$/.test(value)) return argError('--max 要给 6–45 的整数秒');
        out.maxSec = Math.max(6, Math.min(45, Number(value)));
      } else if (raw === '--from') {
        if (parseClock(value) == null) return argError(`--from 不是合法时间：${value}`, '写成 mm:ss（03:20）');
        out.from = value;
      } else if (raw === '--to') {
        if (parseClock(value) == null) return argError(`--to 不是合法时间：${value}`, '写成 mm:ss（03:20）');
        out.to = value;
      }
      i += 1;
      continue;
    }
    if (raw.startsWith('--')) return argError(`未知参数：${raw}`);
    out.positionals.push(raw);
  }
  if (out.action === 'create') {
    if (!out.source) {
      const first = out.positionals.shift() || '';
      if (!first) return argError('缺少片源（BV 或 --local 文件名）');
      if (/^BV[0-9A-Za-z]{10}$/.test(first)) { out.kind = 'bili'; out.source = first; }
      else return argError(`片源要写 BV 号，或加 --local：${first}`);
    }
    if (out.maxSec < out.minSec) out.maxSec = out.minSec;
  }
  return { ok: true, ...out };
}

function formatClipBlock(clip) {
  const reasons = clip.reasons || {};
  return [
    `CLIP: ${clip.clip || ''}`,
    `COVER: ${clip.cover || '（没有封面）'}`,
    `时间 ${formatTimecode(clip.startSec)}–${formatTimecode(clip.endSec)} / 分数 ${(Number(clip.score) || 0).toFixed(3)}`
      + ` / 理由 能量 ${(Number(reasons.energy) || 0).toFixed(2)} · 切点 ${(Number(reasons.scene) || 0).toFixed(2)} · 台词 ${(Number(reasons.line) || 0).toFixed(2)}`,
    ...(reasons.hitLines?.length ? [`台词: ${reasons.hitLines.slice(0, 2).join(' / ')}`] : []),
    ...(clip.warning ? [`（${clip.warning}）`] : []),
  ].join('\n');
}

/** 人话输出：每段 CLIP/COVER/时间/分数/理由 + STATS。 */
export function formatClipsHuman(result) {
  if (!result?.ok) return '';
  const lines = [];
  if (result.note) lines.push(result.note);
  for (const clip of result.clips || []) lines.push(formatClipBlock(clip));
  const st = result.stats || {};
  lines.push(`STATS: count=${result.clips?.length ?? 0} windows=${st.windows ?? 0} cuts=${st.cuts ?? 0} lines=${st.lines ?? 0}`
    + ` min=${st.minSec ?? ''} max=${st.maxSec ?? ''} ms=${st.ms ?? 0}`);
  if (result.shortFilm) lines.push('（片短，段数/时长已收）');
  return lines.join('\n');
}

function formatListHuman(result) {
  const lines = [`片段: ${result.clips?.length ?? 0} 个`];
  if (!result.clips?.length) lines.push('（还没有片段：clips --local 文件名）');
  for (const clip of result.clips || []) {
    lines.push(`- ${clip.id}  ${formatTimecode(clip.startSec)}–${formatTimecode(clip.endSec)}  分数 ${(Number(clip.score) || 0).toFixed(3)}  ${clip.clip || '（文件缺失）'}`);
    if (clip.cover) lines.push(`  COVER: ${clip.cover}`);
  }
  for (const warning of result.warnings || []) lines.push(`（${warning}）`);
  return lines.join('\n');
}

const EXIT = Object.freeze({ CLIPS_SOURCE: 3, CLIPS_SOURCE_LOCAL_ONLY: 3, CLIPS_PROBE: 3, CLIPS_SELECT: 1, CLIPS_RENDER: 1, CLIPS_NOT_FOUND: 4, CLIPS_PATH: 4, CLIPS_SIZE: 1 });

/**
 * 跑一次 clips 命令（测试可注入 create/list/remove）。
 */
export async function runClipsCli({ argv = [], emit = null, deps = {} } = {}) {
  const text = [];
  const errors = [];
  const out = (line) => {
    text.push(String(line));
    if (typeof emit === 'function') { try { emit(String(line)); } catch {} }
  };
  const parsed = parseClipsArgs(argv);
  if (!parsed.ok) return { ok: false, exitCode: 2, text, errors: [`${parsed.code}: ${parsed.error}`], code: parsed.code, hint: parsed.hint };
  const json = parsed.json;
  try {
    if (parsed.action === 'list') {
      const result = (deps.listClips || listClips)();
      if (json) out(JSON.stringify(result, null, 2));
      else out(formatListHuman(result));
      return { ok: result.ok !== false, exitCode: result.ok === false ? 1 : 0, text, errors: result.ok === false ? [`${result.code}: ${result.error}`] : [], result };
    }
    if (parsed.action === 'remove') {
      const result = (deps.removeClip || removeClip)(parsed.id);
      if (!result.ok) return { ok: false, exitCode: EXIT[result.code] ?? 1, text, errors: [`${result.code}: ${result.error}`], code: result.code, hint: result.hint };
      if (json) out(JSON.stringify(result, null, 2));
      else out(`已移到回收站：${result.id}\n→ ${result.movedTo}`);
      return { ok: true, exitCode: 0, text, errors: [], result };
    }
    const result = await (deps.createClips || createClips)({
      source: parsed.source,
      count: parsed.count,
      minSec: parsed.minSec,
      maxSec: parsed.maxSec,
      from: parsed.from,
      to: parsed.to,
      noCover: parsed.noCover,
    });
    if (!result.ok) {
      return {
        ok: false,
        exitCode: EXIT[result.code] ?? 1,
        text,
        errors: [`${result.code}: ${result.error}${result.hint ? `（${result.hint}）` : ''}`],
        code: result.code,
        hint: result.hint,
      };
    }
    if (json) out(JSON.stringify(result, null, 2));
    else out(formatClipsHuman(result));
    return { ok: true, exitCode: 0, text, errors: [], result };
  } catch (error) {
    const code = String(error?.code || 'CLIPS_RENDER');
    return { ok: false, exitCode: EXIT[code] ?? 1, text, errors: [`${code}: ${String(error?.message ?? error).slice(0, 300)}`], code };
  }
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const result = await runClipsCli({ argv: process.argv.slice(2), emit: (line) => console.log(line) });
  for (const error of result.errors || []) console.error(error);
  process.exit(result.exitCode ?? (result.ok ? 0 : 1));
}
