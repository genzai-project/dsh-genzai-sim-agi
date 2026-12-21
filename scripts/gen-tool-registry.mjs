#!/usr/bin/env node
/**
 * gen-tool-registry.mjs —— 从**真实注册源码**生成 src/tool-registry.generated.js（P77-S6）。
 *
 * 为什么是生成物：
 *   · 工具页必须展示“模型实际会拿到的工具定义”，名单不能由页面/文档手抄；
 *   · 真源 = src/mcp-snowluma-safe.js 的 server.tool(...) / registerTool('home_capability')、
 *     src/mcp-wechat-tools.js 的 server.tool(...)、src/mcp-paint-server.js 的 server.tool(...)；
 *   · 同一生成器还从 dsh/agent-presets/<preset>/agent.cordis.yml 读出每个真实 preset 的
 *     GENZAI_TOOL_SCOPE（= profile）与预设挂载的宿主工具包（tool-ask-user / tool-todo /
 *     tool-fs / tool-pwsh …），作为“合理 host 工具目录”的挂载依据。
 *
 * 用法：
 *   node scripts/gen-tool-registry.mjs           # 重写生成物
 *   node scripts/gen-tool-registry.mjs --check   # 只校验生成物是否最新（门禁/测试用）
 *
 * 只读源码并写一个生成文件；不启动 MCP、不读 data/、不读 ~/.dsh、不联网。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  QQ_TOOL_NAMES, WX_TOOL_NAMES, BILI_TOOL_NAMES, VIDEO_TOOL_NAMES, GATEWAY_TOOL_NAMES,
  HOME_TOOL_NAMES, WEB_TOOL_NAMES,
} from '../src/tool-scope.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUT_FILE = path.join(ROOT, 'src', 'tool-registry.generated.js');
const CHECK = process.argv.includes('--check');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/** 从 `server.tool('name', 'description', ...)` 里抽 name + description 字面量。 */
function extractServerTool(src) {
  const out = [];
  const re = /server\.tool\(\s*(['"])([a-z0-9_]+)\1\s*,\s*(['"`])((?:\\[\s\S]|(?!\3)[\s\S])*?)\3/g;
  let m;
  while ((m = re.exec(src))) out.push({ name: m[2], description: m[4] });
  return out;
}

/** `server.registerTool('home_capability', { description: '…' })`。 */
function extractRegisterTool(src) {
  const out = [];
  const re = /server\.registerTool\(\s*(['"])([a-z0-9_]+)\1\s*,\s*\{([\s\S]{0,600}?)\}\s*,/g;
  let m;
  while ((m = re.exec(src))) {
    const d = /description:\s*(['"`])((?:\\[\s\S]|(?!\1)[\s\S])*?)\1/.exec(m[3]);
    out.push({ name: m[2], description: d ? d[2] : '' });
  }
  return out;
}

/** 一句话用途：取真实注册描述的第一句，过长时在自然标点处截断。 */
function oneSentence(description, max = 78) {
  let s = String(description ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const stop = s.search(/[。！？]/);
  if (stop >= 0 && stop <= max) return s.slice(0, stop + 1);
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  const cut = Math.max(head.lastIndexOf('；'), head.lastIndexOf('，'), head.lastIndexOf('：'), head.lastIndexOf('、'));
  return `${(cut >= 24 ? s.slice(0, cut) : head).trim()}…`;
}

const GROUPS = [
  { id: 'gateway', label: 'B站 · 网关', names: GATEWAY_TOOL_NAMES },
  { id: 'qq', label: 'QQ', names: QQ_TOOL_NAMES },
  { id: 'wechat', label: '微信', names: WX_TOOL_NAMES },
  { id: 'bili', label: 'B站', names: BILI_TOOL_NAMES },
  { id: 'video', label: '视频/音乐', names: VIDEO_TOOL_NAMES },
  { id: 'home', label: '角色之家', names: HOME_TOOL_NAMES },
  { id: 'web', label: '联网', names: WEB_TOOL_NAMES },
];
function groupOf(rawName) {
  const full = `mcp__genzai__${rawName}`;
  for (const g of GROUPS) if (g.names.includes(full)) return g.id;
  return 'genzai';
}

const snowSrc = read('src/mcp-snowluma-safe.js');
const wxSrc = read('src/mcp-wechat-tools.js');
const paintSrc = read('src/mcp-paint-server.js');
const genzaiAll = [
  ...extractServerTool(snowSrc).map((x) => ({ ...x, file: 'src/mcp-snowluma-safe.js' })),
  ...extractServerTool(wxSrc).map((x) => ({ ...x, file: 'src/mcp-wechat-tools.js' })),
  ...extractRegisterTool(snowSrc).map((x) => ({ ...x, file: 'src/mcp-snowluma-safe.js' })),
];
const paintAll = extractServerTool(paintSrc).map((x) => ({ ...x, file: 'src/mcp-paint-server.js' }));
const dup = genzaiAll.map((x) => x.name).filter((n, i, a) => a.indexOf(n) !== i);
if (dup.length) throw new Error(`genzai MCP 工具名重复注册：${dup.join(', ')}`);
const empty = [...genzaiAll, ...paintAll].filter((x) => !x.description.trim());
if (empty.length) throw new Error(`注册描述为空，无法生成用途：${empty.map((x) => x.name).join(', ')}`);

const genzaiMeta = genzaiAll.map((x) => ({
  rawName: x.name,
  fullName: `mcp__genzai__${x.name}`,
  purpose: oneSentence(x.description),
  group: groupOf(x.name),
  file: x.file,
}));
const paintMeta = paintAll.map((x) => ({
  rawName: x.name,
  fullName: `mcp__paint__${x.name}`,
  purpose: oneSentence(x.description),
  group: 'paint',
  file: x.file,
}));

// ── 从真实 preset 文件读 profile 与挂载的宿主工具包 ────────────────────────────
const PACKAGE_TOOLS = {
  '@deepseek-ai/dsh-tool-ask-user': ['ask_user_question'],
  '@deepseek-ai/dsh-tool-todo': ['todo_write'],
  '@deepseek-ai/dsh-tool-fs': ['read', 'read_image', 'write', 'edit', 'apply_patch'],
  '@deepseek-ai/dsh-tool-fs-search': ['glob', 'grep'],
  '@deepseek-ai/dsh-tool-pwsh': ['pwsh'],
  '@deepseek-ai/dsh-tool-bash': ['bash'],
  '@deepseek-ai/dsh-tool-web': ['web_search_native', 'web_fetch_native'],
};
const presetDir = path.join(ROOT, 'dsh', 'agent-presets');
const presetIds = fs.readdirSync(presetDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
const presets = [];
for (const id of presetIds) {
  const file = path.join(presetDir, id, 'agent.cordis.yml');
  if (!fs.existsSync(file)) continue;
  const text = fs.readFileSync(file, 'utf8');
  const scope = (/GENZAI_TOOL_SCOPE:\s*([a-z0-9-]+)/i.exec(text)?.[1] ?? '').toLowerCase();
  const restrict = /genzai-tool-restrict[\s\S]{0,120}?profile:\s*([a-z0-9-]+)/i.exec(text)?.[1];
  const profile = scope || (restrict ? String(restrict).toLowerCase() : '');
  const hostTools = [];
  // tool-web 在这些 preset 里显式关掉 search/fetch（search: false / fetch: false），不产生工具。
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*name:\s*'?(@deepseek-ai\/dsh-tool-[a-z-]+)'?\s*$/.exec(lines[i]);
    if (!m) continue;
    const pkg = m[1];
    let tools = PACKAGE_TOOLS[pkg] ?? [];
    if (pkg === '@deepseek-ai/dsh-tool-web') {
      const block = lines.slice(i, i + 8).join('\n');
      const searchOff = /search:\s*false/.test(block);
      const fetchOff = /fetch:\s*false/.test(block);
      tools = tools.filter((t) => (t.includes('search') ? !searchOff : !fetchOff));
      tools = tools.filter((t) => !t.endsWith('_native')); // 原生 web 工具名不在本表口径内
    }
    for (const t of tools) if (!hostTools.includes(t)) hostTools.push(t);
  }
  presets.push({ preset: id, profile: profile || '', hostTools });
}

const data = {
  genzai: genzaiMeta,
  paint: paintMeta,
  presets,
};

const banner = [
  '/* eslint-disable */',
  '/* ============================================================================',
  ' * 自动生成文件 —— 不要手改！',
  ' * 源：src/mcp-snowluma-safe.js（server.tool / registerTool(',
  " *     'home_capability')）、src/mcp-wechat-tools.js、src/mcp-paint-server.js；",
  ' *     以及 dsh/agent-presets/<preset>/agent.cordis.yml 的 GENZAI_TOOL_SCOPE 与挂载工具包。',
  ' * 重新生成：node scripts/gen-tool-registry.mjs',
  ' * 校验同步：node scripts/gen-tool-registry.mjs --check',
  ' * ========================================================================== */',
].join('\n');
const body = `${banner}\nexport const TOOL_REGISTRY_COUNTS = Object.freeze(${JSON.stringify({ genzai: genzaiMeta.length, paint: paintMeta.length })});\nexport const GENZAI_MCP_TOOL_META = Object.freeze(${JSON.stringify(genzaiMeta, null, 2)});\nexport const PAINT_MCP_TOOL_META = Object.freeze(${JSON.stringify(paintMeta, null, 2)});\nexport const PRESET_TOOL_META = Object.freeze(${JSON.stringify(presets, null, 2)});\n`;
if (CHECK) {
  const current = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : '';
  if (current !== body) {
    console.error('✗ src/tool-registry.generated.js 与真实注册源码不同步：node scripts/gen-tool-registry.mjs');
    process.exit(1);
  }
  console.log(`✓ tool-registry.generated.js 已是最新（genzai ${genzaiMeta.length} / paint ${paintMeta.length} / presets ${presets.length}）`);
  process.exit(0);
}
fs.writeFileSync(OUT_FILE, body, 'utf8');
console.log(`✓ 已生成 src/tool-registry.generated.js：genzai ${genzaiMeta.length}、paint ${paintMeta.length}、presets ${presets.length}（${presets.map((p) => `${p.preset}→${p.profile}[${p.hostTools.length}]`).join('，')}）`);
