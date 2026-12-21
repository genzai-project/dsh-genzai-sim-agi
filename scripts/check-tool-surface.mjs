#!/usr/bin/env node
// P22-R1 / P34-R2 只读验收：看主循环/QQ/B站/工作 最新会话实际下发给模型的工具面。
//
// 为什么单独一个脚本：`tools.restrict` 只在 DSH 启动/agent 创建/工具表重建时生效，
// 光跑单测不能证明“当前运行的 DSH 真的隐藏了”。重启后跑本脚本，读最新
// session.v4.jsonl.zstd 里的 request/header.tools，只打印工具名/大小，不打印正文/令牌。
//
// P34-R2 起：判定不再手写名单，而是直接用与守卫同源的 `allowedToolFor`
// （QQ 用自己的 `allowedToolFor`），所以新增工具/改能力矩阵时不会两处漂移。
//
// 用法：
//   node scripts/check-tool-surface.mjs            # 打印四个子系统的工具面
//   node scripts/check-tool-surface.mjs --check    # 不符合能力矩阵时 exit 1
//   node scripts/check-tool-surface.mjs --session <path-to-session.v4.jsonl.zstd>
//   node scripts/check-tool-surface.mjs --json     # 机器可读
//   node scripts/check-tool-surface.mjs --budget   # 附带 schema 字符/token 估算
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveDshHome } from './lib/dsh-home.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const CHECK = argv.includes('--check');
const JSON_OUT = argv.includes('--json');
const BUDGET = argv.includes('--budget');
// --only main,qq：只验指定子系统（QQ/B站 还没醒时，先用 main 做门禁，之后可随时补跑全量）。
const ONLY = (() => {
  const i = argv.indexOf('--only');
  if (i < 0) return [];
  return String(argv[i + 1] ?? '').split(',').map((item) => item.trim()).filter(Boolean);
})();
const explicit = (() => {
  const i = argv.indexOf('--session');
  return i >= 0 ? argv[i + 1] : '';
})();

const { allowedToolFor } = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tool-surface.mjs')).href);
const { allowedToolFor: qqAllowedToolFor } = await import(pathToFileURL(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'qq-tool-restrict.mjs')).href);

// DSH 自己按 agent scope 注册的三个只读资源工具（dsh-mcp-resources 行）：任何 preset 都会继承，
// `tools.restrict`（只作用于全局工具）藏不了，MCP 注册期过滤也管不到（不是我们的 server）。
// 只读、无执行副作用；QQ/B站 的 guard 仍会拒绝调用。这里把它们当已知项，不计入“不该出现”。
const DSH_SCOPED_RESOURCE_TOOLS = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
]);

const KIND_SPECS = [
  { kind: 'main', test: (g) => g.includes('main-agents--') },
  { kind: 'qq', test: (g) => g.includes('qq-agents--') },
  { kind: 'bili', test: (g) => g.includes('bili-agents--') },
  // 工作会话在 `_work` 工作区；同工作区还可能有开发会话，按 preset 再筛。
  { kind: 'work', test: (g) => g.endsWith('-_work--') || g.includes('-state-_work--') },
];

function decompressSession(file) {
  const raw = fs.readFileSync(file);
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  let text = '';
  for (let i = 0; ;) {
    const p = raw.indexOf(magic, i);
    if (p < 0) break;
    i = p + 4;
    try { text += zlib.zstdDecompressSync(raw.subarray(p)).toString('utf8'); } catch {}
  }
  return text.split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

function sessionFilesFor(kind) {
  // 数据根认 DSH_HOME（P50 搬根后 ~/.dsh 不再是数据根；写死会读到一个空目录）。
  const root = path.join(resolveDshHome(), 'sessions');
  if (!fs.existsSync(root)) return [];
  const spec = KIND_SPECS.find((item) => item.kind === kind);
  if (!spec) return [];
  const hits = [];
  for (const group of fs.readdirSync(root, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    if (!spec.test(group.name.toLowerCase())) continue;
    const dir = path.join(root, group.name);
    for (const session of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const file = path.join(dir, session.name, 'session.v4.jsonl.zstd');
      try { hits.push({ file, mtime: fs.statSync(file).mtimeMs }); } catch {}
    }
  }
  hits.sort((a, b) => b.mtime - a.mtime);
  return hits;
}

function parseSession(file) {
  const events = decompressSession(file);
  const headers = events.filter((event) => event?.type === 'request/header' && Array.isArray(event?.data?.header?.tools));
  if (!headers.length) return null;
  const tools = headers[headers.length - 1].data.header.tools;
  const session = events.find((event) => event?.type === 'session');
  return { tools, headers: headers.length, preset: String(session?.agentPreset ?? '') };
}

function profileOfPreset(preset) {
  if (preset.startsWith('genzai-work-safe')) return 'work-safe';
  if (preset.startsWith('genzai-work-danger')) return 'work-danger';
  if (preset.startsWith('genzai-work')) return 'work';
  if (preset.startsWith('genzai-main')) return 'main';
  if (preset.startsWith('genzai-bili')) return 'bili';
  if (preset.startsWith('qq-chat')) return 'qq';
  return '';
}

function unexpectedFor(kind, profile, tools) {
  const allowed = kind === 'qq' ? qqAllowedToolFor : (name) => allowedToolFor(profile, name);
  return tools
    .map((tool) => String(tool?.name ?? ''))
    .filter((name) => name && !allowed(name) && !DSH_SCOPED_RESOURCE_TOOLS.has(name));
}

function toolStats(tools) {
  let chars = 0;
  let descChars = 0;
  for (const tool of tools) {
    chars += JSON.stringify(tool).length;
    descChars += String(tool?.description ?? '').length;
  }
  return { chars, descChars, tokens: Math.round(chars / 4) };
}

const kinds = explicit ? ['custom'] : (ONLY.length ? ONLY : KIND_SPECS.map((item) => item.kind));
{
  const bad = kinds.filter((kind) => kind !== 'custom' && !KIND_SPECS.some((item) => item.kind === kind));
  if (bad.length) {
    console.error(`❌ --only 只认 ${KIND_SPECS.map((item) => item.kind).join('/')}，不认识：${bad.join(', ')}`);
    process.exit(2);
  }
}
const report = [];
let failed = false;
for (const kind of kinds) {
  const files = explicit ? [{ file: explicit }] : sessionFilesFor(kind);
  if (!files.length) {
    report.push({ kind, status: 'no-session', note: '找不到该子系统的最新会话；先启动一次再跑' });
    continue;
  }
  let picked = null;
  let skipped = 0;
  for (const candidate of files) {
    let parsed = null;
    try { parsed = parseSession(candidate.file); } catch { skipped += 1; continue; }
    if (!parsed) { skipped += 1; continue; }
    if (kind === 'work' && !parsed.preset.startsWith('genzai-work')) { skipped += 1; continue; }
    picked = { ...candidate, ...parsed };
    break;
  }
  if (!picked) {
    report.push({ kind, status: 'no-header', file: files[0].file, note: `最近 ${skipped} 个会话没有可用的请求头` });
    continue;
  }
  const profile = kind === 'custom' ? '' : (kind === 'qq' ? 'qq' : profileOfPreset(picked.preset) || kind);
  const names = picked.tools.map((tool) => String(tool?.name ?? '')).filter(Boolean);
  const bad = kind === 'custom' ? [] : unexpectedFor(kind, profile, picked.tools);
  // 主循环上限 18：11 个 home_* + ask/todo + web×2 + 3 个 dsh-mcp-resources 工具。
  // 后 3 个是 DSH 的 scoped 注册（tools.restrict 只作用于继承的全局工具，隐藏不了），
  // 想再压需要 DSH 提供按 scope 的可见性接口；它们在主循环只读、无执行副作用。
  const limit = kind === 'main' ? 18 : 0;
  const over = limit > 0 && names.length > limit;
  if (bad.length || over) failed = true;
  const stats = toolStats(picked.tools);
  report.push({
    kind,
    status: bad.length || over ? 'fail' : 'ok',
    file: picked.file,
    profile,
    preset: picked.preset,
    requests: picked.headers,
    count: names.length,
    limit: limit || undefined,
    schemaChars: stats.chars,
    toolDescChars: stats.descChars,
    approxTokens: stats.tokens,
    tools: names,
    unexpected: bad,
    skipped,
  });
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  for (const item of report) {
    console.log(`\n[${item.kind}] ${item.status}${item.file ? ` — ${item.file}` : ''}`);
    if (item.note) console.log(`  ${item.note}`);
    if (item.count !== undefined) {
      console.log(`  工具数：${item.count}${item.limit ? `（上限 ${item.limit}）` : ''}；请求头 ${item.requests} 个；profile=${item.profile || '—'}${item.preset ? ` preset=${item.preset}` : ''}`);
      if (BUDGET) console.log(`  schema ${item.schemaChars} 字符（≈${item.approxTokens} token）；工具描述 ${item.toolDescChars} 字符`);
      const known = item.tools.filter((name) => DSH_SCOPED_RESOURCE_TOOLS.has(name));
      if (known.length) console.log(`  已知保留：${known.join(', ')}（DSH scoped 只读资源工具，restrict/MCP 注册期都藏不了）`);
      console.log(`  ${item.tools.join(', ')}`);
    }
    if (item.unexpected?.length) console.log(`  ❌ 不该出现：${item.unexpected.join(', ')}`);
    if (item.skipped) console.log(`  （跳过 ${item.skipped} 个没有请求头/不是工作 preset 的会话）`);
  }
}

if (CHECK && failed) {
  console.error('\n❌ 工具面不符合能力矩阵：先确认 DSH 已完全重启；必要时设 GENZAI_TOOL_SURFACE=off 回退');
  process.exit(1);
}
if (CHECK && !failed) console.log('\n✅ 工具面符合能力矩阵');
