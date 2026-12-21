// 门禁：预设里引用的工具名必须都在**实际注册集合**里。
//
// 为什么需要：2026-11-10 第二轮诊断发现 qq-chat-v2 预设仍教模型用 balanced 隐藏的
// qq_get_unread_messages / qq_get_recent_messages / qq_social_state / qq_get_active_members。
// 模型照着提示词调用 → unknown tool → 白烧一轮。工具面可以随 config 变（balanced/compact/full、
// 单个工具开关），所以不能只对源码里的 server.tool(...) 做静态比对；必须用与 DSH 相同的方式
// 拉起 MCP server，跑一次 tools/list，拿**当前配置下真正会暴露给模型**的集合。
//
// 规则：
//   - 裸 `qq_*` / `home_*`：必须在某个 server 的 raw name 里；
//   - `mcp__<server>__<tool>`：必须等于某个 server 的 `<server>` + `<tool>`；
//   - MCP 起不来 / 没有任何预设 / 注册集合为空：都算失败，不跳过（跳过的门禁比没有更糟）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRESET_ROOT = path.join(ROOT, 'dsh', 'agent-presets');
const SERVERS = [
  { prefix: 'genzai', script: 'src/mcp-snowluma-safe.js' },
  { prefix: 'paint', script: 'src/mcp-paint-server.js' },
];

async function listServerTools(server) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, server.script)],
    cwd: ROOT,
    stderr: 'pipe',
  });
  const stderrLines = [];
  transport.stderr?.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.trim()) stderrLines.push(line.trim());
    }
    // 只留最后 40 行：MCP 启动失败时够定位，又不会把整段日志灌进测试输出。
    if (stderrLines.length > 40) stderrLines.splice(0, stderrLines.length - 40);
  });
  const client = new Client({ name: 'dsh-preset-tools-probe', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    return tools.map((tool) => tool.name);
  } catch (error) {
    const tail = stderrLines.slice(-8).join('\n');
    throw new Error(`无法拉起 ${server.script} 并 tools/list：${error?.message ?? error}${tail ? `\n${tail}` : ''}`);
  } finally {
    try { await client.close(); } catch {}
  }
}

function readPresetFiles() {
  const files = [];
  for (const entry of fs.readdirSync(PRESET_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(PRESET_ROOT, entry.name, 'agent.cordis.yml');
    if (fs.existsSync(file)) files.push(file);
  }
  return files.sort();
}

function refsIn(text) {
  const bare = new Set();
  for (const match of text.matchAll(/\b(?:qq|home)_[a-z0-9_]+\b/g)) bare.add(match[0]);
  const prefixed = new Set();
  for (const match of text.matchAll(/\bmcp__[a-z0-9-]+__[a-z0-9_]+\b/g)) prefixed.add(match[0]);
  return { bare: [...bare].sort(), prefixed: [...prefixed].sort() };
}

const registered = new Set();
const toolCounts = {};
try {
  for (const server of SERVERS) {
    const tools = await listServerTools(server);
    toolCounts[server.prefix] = tools.length;
    for (const name of tools) {
      registered.add(name);
      registered.add(`mcp__${server.prefix}__${name}`);
    }
  }
} catch (error) {
  console.error(`❌ ${error?.message ?? error}`);
  process.exit(1);
}

let failures = 0;
const fail = (label) => { failures += 1; console.error(`❌ ${label}`); };

if (!registered.size) fail('实际注册集合为空（MCP 没有返回任何工具）');

let presetFiles = [];
try { presetFiles = readPresetFiles(); } catch (error) {
  fail(`读取预设目录失败：${error?.message ?? error}`);
}
if (!presetFiles.length) fail(`没有找到任何 ${path.relative(ROOT, PRESET_ROOT).replaceAll('\\', '/')}/*/agent.cordis.yml`);

const missing = [];
let refCount = 0;
for (const file of presetFiles) {
  const rel = path.relative(ROOT, file).replaceAll('\\', '/');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    fail(`读取预设失败 ${rel}：${error?.message ?? error}`);
    continue;
  }
  const refs = refsIn(text);
  refCount += refs.bare.length + refs.prefixed.length;
  for (const ref of [...refs.bare, ...refs.prefixed]) {
    if (!registered.has(ref)) missing.push({ file: rel, ref });
  }
}

console.log(`实际注册：snowluma ${toolCounts.snowluma ?? 0} 个 / web-search-safe ${toolCounts['web-search-safe'] ?? 0} 个 / paint ${toolCounts.paint ?? 0} 个；扫描 ${presetFiles.length} 个预设、${refCount} 个工具引用。`);

if (missing.length) {
  for (const { file, ref } of missing) console.error(`❌ ${file}: 引用了未注册工具 ${ref}`);
  console.error('\n修法：改预设文案，或把工具加入注册集合；不要用 toolProfile=full 掩盖——'
    + '模型会看到更多 schema，门禁也会失去意义。');
  process.exit(1);
}

if (failures) process.exit(1);
console.log(`✅ 预设引用 ⊆ 实际注册集合（${presetFiles.map((file) => path.relative(ROOT, file).replaceAll('\\', '/')).join(', ')}）`);
