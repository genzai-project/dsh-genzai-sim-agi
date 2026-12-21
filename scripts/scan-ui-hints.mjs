#!/usr/bin/env node
/**
 * @file scripts/scan-ui-hints.mjs
 * @role 小字规矩门禁：`.qbw-hint` 只放「状态 / 上限 / 后果」，解释类长句必须进问号（Module.help / HoverHint）
 * @exports MAX_HINT_CHARS, scanHintsFiles, scanHints, ALLOWED
 * @depends node:fs, node:path
 * @note 规则见 docs/UI-TEXT-RULES.md；这是扫描门禁，不是排版工具。
 * @ai 改阈值/白名单前先读 docs/UI-TEXT-RULES.md；白名单只放"真的必须常显"的短句，别为了过门禁放宽。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');
/** 超过这个字数的解释性小字，应该进问号。 */
export const MAX_HINT_CHARS = 80;

/** 白名单：这些行的小字属于「状态/后果」，必须常显（尽量少）。 */
export const ALLOWED = Object.freeze([
  // 目前没有需要豁免的；留空是目标，不是遗漏。
]);

function stringsOf(line) {
  const out = [];
  const re = /(["'])((?:\\.|(?!\1).)*)\1/g;
  let match;
  while ((match = re.exec(line))) {
    if (match[2].length > 20) out.push(match[2]);
  }
  return out;
}

/**
 * @param {{file:string, text:string}[]} files
 * @returns {{file:string,line:number,chars:number,text:string}[]}
 */
export function scanHintsFiles(files) {
  const hits = [];
  for (const item of Array.isArray(files) ? files : []) {
    const rel = String(item?.file ?? '').replace(/\\/g, '/');
    if (ALLOWED.some((rule) => rel.endsWith(rule) || rule === rel)) continue;
    const lines = String(item?.text ?? '').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.includes('qbw-hint')) continue;
      for (const text of stringsOf(line)) {
        if (text.length <= MAX_HINT_CHARS) continue;
        hits.push({ file: rel, line: index + 1, chars: text.length, text: text.slice(0, 120) });
      }
    }
  }
  return hits;
}

/** 扫目录下所有 .js（默认 src-ui）。 */
export function scanHints({ roots = ['plugins/dsh-genzai-sim-agi/src-ui'] } = {}) {
  const files = [];
  const walk = (target) => {
    let stat = null;
    try { stat = fs.statSync(target); } catch { return; }
    if (stat.isFile()) {
      if (!target.endsWith('.js')) return;
      try { files.push({ file: path.relative(REPO_ROOT, target), text: fs.readFileSync(target, 'utf8') }); } catch {}
      return;
    }
    let entries = [];
    try { entries = fs.readdirSync(target, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.js')) continue;
      try { files.push({ file: path.relative(REPO_ROOT, full), text: fs.readFileSync(full, 'utf8') }); } catch {}
    }
  };
  for (const root of roots) walk(path.resolve(REPO_ROOT, root));
  return scanHintsFiles(files);
}

function main() {
  const hits = scanHints({});
  if (!hits.length) {
    console.log(`✅ 小字门禁通过（${MAX_HINT_CHARS} 字以内）`);
    return;
  }
  console.error(`❌ 有 ${hits.length} 处解释性小字超过 ${MAX_HINT_CHARS} 字，应该进问号：`);
  for (const hit of hits.slice(0, 40)) {
    console.error(`   ${hit.file}:${hit.line}  ${hit.chars} 字`);
    console.error(`      ${hit.text}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
