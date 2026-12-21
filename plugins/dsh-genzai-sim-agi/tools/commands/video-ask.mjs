#!/usr/bin/env node
// P54-R4：`video ask` —— 只从「看过的材料」里取证据 + 1–2 张关键帧，**不生成答案**。
// 主循环/B站 拿到 LINES/FRAME 后用自己的模型回答；页面「试问」走宿主 /video ask。
// 用法：node video.mjs ask <BV|--local 文件名> "问题" [--from 00:00] [--to 03:00]
//        [--frames 2] [--json] [--no-cache]
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseClock } from '../lib/frame-plan.mjs';
import { buildQaEvidence, QA_MAX_FRAMES, formatTimecode } from '../lib/video/qa.mjs';

export const ASK_USAGE = '用法: node video.mjs ask <BV|--local 文件名> "问题" '
  + '[--from 00:00] [--to 03:00] [--frames 2] [--json] [--no-cache]\n'
  + '  只产证据（LINES/FRAME），不生成答案；拿到证据和帧后自己回答。';

function argError(code, error, hint = '') {
  return { ok: false, code, error, hint };
}

/**
 * 解析 `video ask` 参数（纯函数，测试可钉）。
 * - 有 `--local <文件名>`：第一个位置参数是问题；
 * - 否则第一个位置参数是 BV，第二个是问题。
 */
export function parseAskArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {
    kind: '', source: '', question: '', from: '', to: '',
    frames: QA_MAX_FRAMES, json: false, noCache: false,
    unknown: [], framesCapped: false,
  };
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? '');
    if (raw === '--local' || raw === '--file') {
      const value = String(args[i + 1] ?? '').trim();
      if (!value) return argError('QA_ARGS', '--local 后面要跟文件名', ASK_USAGE);
      out.kind = 'local';
      out.source = value;
      i += 1;
      continue;
    }
    if (raw === '--from' || raw === '--to') {
      const value = String(args[i + 1] ?? '').trim();
      if (!value || value.startsWith('--')) return argError('QA_ARGS', `${raw} 后面要跟时间（如 03:20）`, ASK_USAGE);
      if (parseClock(value) == null) return argError('QA_BAD_TIME', `${raw} 不是合法时间：${value}`, '写成 mm:ss（03:20）或 h:mm:ss');
      out[raw.slice(2)] = value;
      i += 1;
      continue;
    }
    if (raw === '--frames') {
      const value = String(args[i + 1] ?? '').trim();
      if (!/^\d{1,2}$/.test(value)) return argError('QA_ARGS', '--frames 要给 0–2 的整数', '0 = 只文字证据；1–2 = 关键帧张数');
      const n = Number(value);
      out.frames = Math.max(0, Math.min(QA_MAX_FRAMES, n));
      out.framesCapped = n > QA_MAX_FRAMES;
      i += 1;
      continue;
    }
    if (raw === '--json') { out.json = true; continue; }
    if (raw === '--no-cache') { out.noCache = true; continue; }
    if (raw.startsWith('--')) {
      out.unknown.push(raw);
      return argError('QA_ARGS', `未知参数：${raw}`, ASK_USAGE);
    }
    positional.push(raw);
  }

  if (!out.source) {
    const first = String(positional.shift() ?? '').trim();
    if (!first) return argError('QA_ARGS', '缺少片源（BV 或 --local 文件名）', ASK_USAGE);
    if (!/^BV[0-9A-Za-z]{10}$/.test(first)) {
      return argError('QA_ARGS', `片源要写 BV 号，或加 --local：${first}`, ASK_USAGE);
    }
    out.kind = 'bili';
    out.source = first;
  }
  const question = String(positional.join(' ') ?? '').trim();
  if (!question) return argError('QA_ARGS', '缺少问题', ASK_USAGE);
  if (question.length > 500) return argError('QA_ARGS', `问题 ${question.length} 字，超过 500`, '缩到 500 字以内再问');
  out.question = question;
  return { ok: true, ...out };
}

/** 人话输出：一句摘要 + `LINES:` + 每行一张 `FRAME:` + `STATS:`。 */
export function formatAskHuman(evidence, { maxLines = 40 } = {}) {
  if (!evidence || evidence.ok !== true) return '';
  const lines = [];
  const win = `${formatTimecode(evidence.window?.from)}–${formatTimecode(evidence.window?.to)}`;
  lines.push(`找到 ${evidence.lines?.length ?? 0} 句 / ${evidence.scenes?.length ?? 0} 个切点 / ${evidence.frames?.length ?? 0} 张图（窗口 ${win}）`);
  if (evidence.lines?.length) {
    lines.push('LINES:');
    const shown = evidence.lines.slice(0, Math.max(1, maxLines));
    for (const line of shown) {
      const speaker = line.speaker ? `[${line.speaker}] ` : '';
      lines.push(`[${formatTimecode(line.t)}] ${speaker}${line.text}`);
    }
    if (evidence.lines.length > shown.length) lines.push(`… 还有 ${evidence.lines.length - shown.length} 句（--json 看全部）`);
  }
  for (const frame of evidence.frames ?? []) lines.push(`FRAME: ${frame.path}`);
  for (const hint of evidence.hints ?? []) lines.push(`（${hint}）`);
  lines.push(`STATS: chars=${evidence.stats?.chars ?? 0} lines=${evidence.lines?.length ?? 0} scenes=${evidence.scenes?.length ?? 0} frames=${evidence.frames?.length ?? 0} ms=${evidence.stats?.ms ?? 0} cached=${evidence.cached ? 1 : 0}`);
  return lines.join('\n');
}

const EXIT = Object.freeze({ QA_ARGS: 2, QA_QUESTION: 2, QA_SOURCE: 2, QA_NO_HISTORY: 4, QA_BAD_TIME: 5 });

/**
 * 跑一次 `ask`（测试可注入 build）。
 * @returns {Promise<{ok:boolean, exitCode:number, text:string[], errors:string[], evidence?:object}>}
 */
export async function runAskCli({
  argv = [], emit = null, env = process.env, deps = {},
} = {}) {
  const text = [];
  const errors = [];
  const out = (line) => {
    text.push(String(line));
    if (typeof emit === 'function') {
      try { emit(String(line)); } catch { /* 打印失败不影响证据 */ }
    }
  };
  const parsed = parseAskArgs(argv);
  if (!parsed.ok) {
    errors.push(`${parsed.code}: ${parsed.error}`);
    return { ok: false, exitCode: EXIT[parsed.code] ?? 2, text, errors, code: parsed.code, hint: parsed.hint };
  }
  const build = typeof deps.buildQaEvidence === 'function' ? deps.buildQaEvidence : buildQaEvidence;
  let evidence;
  try {
    evidence = await build({
      source: parsed.source,
      question: parsed.question,
      from: parsed.from,
      to: parsed.to,
      frames: parsed.frames,
      env,
      noCache: parsed.noCache,
      deps: deps.qaDeps || {},
    });
  } catch (error) {
    const code = String(error?.code || 'QA_FAILED');
    errors.push(`${code}: ${String(error?.message ?? error).slice(0, 300)}`);
    return { ok: false, exitCode: EXIT[code] ?? 1, text, errors, code };
  }
  if (!evidence?.ok) {
    const code = String(evidence?.code || 'QA_FAILED');
    errors.push(`${code}: ${evidence?.error || '证据构建失败'}${evidence?.hint ? `（${evidence.hint}）` : ''}`);
    return { ok: false, exitCode: EXIT[code] ?? 1, text, errors, code, hint: evidence?.hint };
  }
  if (parsed.framesCapped) evidence.hints = [...(evidence.hints || []), '关键帧最多 2 张，--frames 已按 2 处理'];
  if (parsed.json) {
    out(JSON.stringify(evidence, null, 2));
  } else {
    out(formatAskHuman(evidence));
  }
  return { ok: true, exitCode: 0, text, errors, evidence };
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const result = await runAskCli({ argv: process.argv.slice(2), emit: (line) => console.log(line) });
  for (const error of result.errors || []) console.error(error);
  process.exit(result.exitCode ?? (result.ok ? 0 : 1));
}
