#!/usr/bin/env node
/**
 * P40：旧工具名“体检”（只读，不改任何数据）。
 *
 * 背景：P40 把工具前缀从 `mcp__snowluma__` 换成 `mcp__genzai__`（详见 docs/TOOL-NAMING.md）。
 * 仓库里的代码/文档会跟着改；但 `data/` 与 DSH 会话历史里免不了有旧名（历史账单、遥测、缓存）。
 * 这些旧名**不影响运行**，也不该回写，所以这里只做一件事：扫出来、出报告、给人看。
 *
 * 用法：
 *   node scripts/check-old-tool-names.mjs                  # 扫 data/ + ~/.dsh 会话缓存，写 _work/P40/old-names-in-data.md
 *   node scripts/check-old-tool-names.mjs --out <file>     # 指定报告位置
 *   node scripts/check-old-tool-names.mjs --json           # 只打印 JSON
 *
 * 说明：
 *   · 不打印聊天正文/密钥，只报“文件 + 命中哪种旧名 + 次数”；
 *   · 会话正文是 zstd 压缩的，这里只扫未压缩的缓存/遥测（够用，且不会解出隐私）；
 *   · 退出码恒为 0：体检不是门禁。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths } from '../src/data-home.js';
import { resolveDshHome } from './lib/dsh-home.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const OUT = path.resolve(ROOT, argOf('out', '_work/P40/old-names-in-data.md'));
const JSON_ONLY = args.includes('--json');

const PATTERNS = [
  { id: 'prefix:snowluma', re: /mcp__snowluma(?:-host)?__/g },
  { id: 'prefix:web-search-safe', re: /mcp__web-search-safe__/g },
  { id: 'tool:snowluma_status', re: /\bsnowluma_status\b/g },
  { id: 'server:mcp-snowluma-host', re: /\bmcp-snowluma-host\b/g },
  { id: 'server:mcp-web-search-safe', re: /\bmcp-web-search-safe\b/g },
  { id: 'file:mcp-host-server', re: /\bmcp-host-server\b/g },
];
const TEXT_EXT = /\.(json|jsonl|md|txt|log|yaml|yml|js|mjs)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', 'bin', 'runtime']);
const MAX_BYTES = 8 * 1024 * 1024; // 大文件跳过，避免把体检变成 IO 风暴

const hits = [];
function scan(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return; }
  if (!stat.isFile() || stat.size > MAX_BYTES || !TEXT_EXT.test(file)) return;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  const perFile = {};
  for (const { id, re } of PATTERNS) {
    re.lastIndex = 0;
    const found = text.match(re);
    if (!found) continue;
    perFile[id] = (perFile[id] ?? 0) + found.length;
  }
  const total = Object.values(perFile).reduce((sum, n) => sum + n, 0);
  if (total > 0) hits.push({ file: path.relative(ROOT, file).replace(/\\/g, '/'), total, byPattern: perFile });
}
function walk(dir, depth = 0) {
  if (depth > 8) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.dsh') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, depth + 1);
    } else {
      scan(full);
    }
  }
}

// 1) 用户数据根（角色/记忆/遥测/账单……）
const dataP = dataPaths();
const DATA_ROOT = dataP.home;
const DSH_HOME = resolveDshHome();
/** 报告里只出现 `data/…` 或 `$DSH_HOME/…`，不写本机绝对路径。 */
function labelOf(file) {
  const abs = path.resolve(file);
  if (abs.startsWith(DATA_ROOT)) return `data/${path.relative(DATA_ROOT, abs).replace(/\\/g, '/')}`;
  if (abs.startsWith(DSH_HOME)) return `$DSH_HOME/${path.relative(DSH_HOME, abs).replace(/\\/g, '/')}`;
  return path.basename(file);
}
walk(DATA_ROOT);
const dataHits = hits.slice();

// 2) DSH 未压缩的会话缓存/投影（压缩的会话正文跳过）
const dshStart = hits.length;
for (const rel of ['storages/session_projcache', 'storages/session-titles']) {
  walk(path.join(DSH_HOME, rel));
}
const dshHits = hits.slice(dshStart);
for (const hit of hits) hit.label = labelOf(hit.file);

hits.sort((a, b) => b.total - a.total);
const byPattern = {};
for (const hit of hits) for (const [id, n] of Object.entries(hit.byPattern)) byPattern[id] = (byPattern[id] ?? 0) + n;
const total = hits.reduce((sum, hit) => sum + hit.total, 0);

const result = {
  checkedAt: new Date().toISOString(),
  total,
  filesWithHits: hits.length,
  dataHits: dataHits.length,
  dshHits: dshHits.length,
  byPattern,
  hits: hits.slice(0, 200).map((hit) => ({ file: hit.label ?? labelOf(hit.file), total: hit.total, byPattern: hit.byPattern })),
};
const totalOf = (list) => list.reduce((sum, hit) => sum + hit.total, 0);
if (JSON_ONLY) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const lines = [];
  lines.push('# 旧工具名体检（P40，只读）');
  lines.push('');
  lines.push(`> 时间：${result.checkedAt}`);
  lines.push('> 范围：`data/`（用户数据）与 `$DSH_HOME`（= `~/.dsh`，或搬根后的 D 盘路径）的未压缩缓存/会话投影（大小 ≤8MB 的文本文件；压缩会话正文跳过）。');
  lines.push('> **只报告，不改任何数据。** 历史账单/遥测/缓存里的旧名不影响运行。');
  lines.push('');
  lines.push(`合计 **${total}** 处 / **${hits.length}** 个文件：\`data/\` **${totalOf(dataHits)}** 处、\`$DSH_HOME\` 缓存 **${totalOf(dshHits)}** 处。`);
  lines.push('');
  const table = (title, list) => {
    if (!list.length) return;
    lines.push(`## ${title}`);
    lines.push('');
    lines.push('| 文件 | 处 | 其中 |');
    lines.push('| --- | ---: | --- |');
    for (const hit of list.slice(0, 30)) {
      lines.push(`| \`${hit.label ?? labelOf(hit.file)}\` | ${hit.total} | ${Object.entries(hit.byPattern).map(([id, n]) => `${id}×${n}`).join('、')} |`);
    }
    if (list.length > 30) lines.push('', `（只列前 30 个文件，共 ${list.length} 个。）`);
    lines.push('');
  };
  table('data/（用户数据）', dataHits);
  table('$DSH_HOME（会话缓存/投影）', dshHits);
  if (!hits.length) lines.push('没有发现旧名。', '');
  lines.push('## 怎么理解');
  lines.push('');
  lines.push('- 命中集中在历史账单、遥测、会话缓存/投影：都是**历史记录**，P40 不回写、不删除。');
  lines.push('- 会话正文是 zstd 压缩的，本脚本不解压（避免把聊天隐私解出来）；所以真实会话里可能还有旧名，属于正常。');
  lines.push('- 仓库里的代码/当前文档已由 `scripts/test-mcp-tool-naming.mjs` 把关；这里只回答“数据里还剩多少”。');
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${lines.join('\n')}\n`, 'utf8');
  console.log(`体检完成：${total} 处 / ${hits.length} 个文件（data ${totalOf(dataHits)} / dsh ${totalOf(dshHits)}）→ ${path.relative(ROOT, OUT)}`);
  for (const [id, n] of Object.entries(byPattern)) console.log(`  ${id}: ${n}`);
}
