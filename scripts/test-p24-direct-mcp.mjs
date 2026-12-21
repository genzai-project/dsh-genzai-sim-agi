// P24：GENZAI preset 直接用 @deepseek-ai/dsh-mcp-client 行（不经 helper）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPresetYaml } from './preset-yaml.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRESETS = {
  'qq-chat-v2': ['genzai'],
  'genzai-main': ['genzai'],
  'genzai-bili': ['genzai'],
  'genzai-paint': ['paint', 'genzai'],
  'genzai-work': ['genzai'],
  'genzai-work-safe': ['genzai'],
  'genzai-work-danger': ['genzai'],
};
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

for (const [preset, names] of Object.entries(PRESETS)) {
  const file = path.join(ROOT, 'dsh', 'agent-presets', preset, 'agent.cordis.yml');
  const rows = loadPresetYaml(fs.readFileSync(file, 'utf8'));
  const mcp = rows.filter((row) => row.name === '@deepseek-ai/dsh-mcp-client');
  ok(mcp.map((row) => row.config.serverName).sort().join(',') === [...names].sort().join(','),
    `${preset}: 直连 MCP server 正确`, mcp.map((row) => row.config.serverName).join(','));
  ok(mcp.every((row) => row.config.transport === 'stdio'), `${preset}: transport=stdio`);
  ok(mcp.every((row) => row.config.env?.ELECTRON_RUN_AS_NODE === '1'), `${preset}: Harness 以 Node 模式跑`);
  ok(mcp.every((row) => row.config.command?.expr === 'process.execPath'), `${preset}: command=process.execPath`);
  ok(mcp.every((row) => String(row.config.args?.[0]?.expr ?? '').includes('realpathSync')
    && String(row.config.args?.[0]?.expr ?? '').includes('mcp-')), `${preset}: args 运行时 realpath 推导`);
  ok(mcp.every((row) => !String(row.config.args?.[0]?.expr ?? '').includes('<本机路径>')), `${preset}: args 不写死本机路径`);
  ok(!rows.some((row) => row.id === 'genzai-mcp-servers'), `${preset}: 不用 helper`);
  const patch = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/presets', `${preset}.patch.yml`), 'utf8');
  ok(patch.includes('!!js process.execPath') && patch.includes("ELECTRON_RUN_AS_NODE: '1'"), `${preset}: patch 保留 !!js`);
}

ok(!fs.existsSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/genzai-mcp-servers.mjs')), 'helper 文件已移除');

if (failures) {
  console.error(`\n❌ test-p24-direct-mcp 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p24-direct-mcp 通过');
