// P24：setup-dsh 幂等性 + 全局 MCP 迁移测试。
// 在一个临时 DSH_HOME 里连跑两次：旧全局 MCP 条目应被移除且不复活，
// 普通 profile patch 保持干净；GENZAI preset 直接挂 @deepseek-ai/dsh-mcp-client。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dshModulesDir } from './dsh-modules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpHome = path.join(os.tmpdir(), 'qq-bridge-setup-test-home');
fs.rmSync(tmpHome, { recursive: true, force: true });
fs.mkdirSync(path.join(tmpHome, 'profiles', 'web'), { recursive: true });
fs.mkdirSync(path.join(tmpHome, 'plugins'), { recursive: true });

// 历史安装：无 BEGIN/END 标记、空的 [] 根节点、三个全局 MCP + 一个用户自定义条目。
const legacyPatch = `# legacy profile patch
[]
- insert:
    - id: mcp-snowluma
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: snowluma
        transport: stdio
        command: node
        args:
          - 'old/path/mcp-snowluma-safe.js'
    - id: custom-plugin
      name: custom-plugin
      config:
        keep: true
- insert:
    - id: mcp-snowluma-host
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: snowluma-host
        transport: stdio
        command: node
        args:
          - 'old/path/mcp-host-server.js'
- insert:
    - id: mcp-web-search-safe
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: web-search-safe
        transport: stdio
        command: node
        args:
          - 'old/path/mcp-web-search-safe.js'
`;
fs.writeFileSync(path.join(tmpHome, 'profiles', 'web', 'cordis.patch.yml'), legacyPatch, 'utf8');
fs.writeFileSync(path.join(tmpHome, 'profiles', 'web', 'package.json'), JSON.stringify({
  name: 'dsh-profile-web', private: true,
  dependencies: { 'dsh-approval-toast': 'file:C:/x/dsh-approval-toast' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-approval-toast'] } },
}, null, 2), 'utf8');
fs.symlinkSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi'), path.join(tmpHome, 'plugins', 'dsh-genzai-sim-agi'), 'junction');

function runSetup(label) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'setup-dsh.mjs'), 'web'], {
    env: { ...process.env, DSH_HOME: tmpHome, PATH: path.dirname(process.execPath), QQ_BRIDGE_SKIP_DSH_INSTALL: '1' },
    encoding: 'utf8',
    cwd: ROOT,
  });
  console.log(`\n--- ${label} (exit=${r.status}${r.error ? ' err=' + r.error.message : ''}) ---`);
  console.log((r.stdout || '').trim() || '(no stdout)');
  if (r.stderr?.trim()) console.log('STDERR:', r.stderr.trim());
  return r;
}

runSetup('第 1 次运行');
const patchFile = path.join(tmpHome, 'profiles', 'web', 'cordis.patch.yml');
const firstPatch = fs.readFileSync(patchFile, 'utf8');
runSetup('第 2 次运行');
const finalPatch = fs.readFileSync(patchFile, 'utf8');

let failed = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? `（${detail}）` : ''}`);
};

check(firstPatch === finalPatch, '第二次运行不产生 patch 变化（幂等）');
check(!finalPatch.includes('# === qq-bridge MCP BEGIN ===') && !finalPatch.includes('# === qq-bridge MCP END ==='),
  '没有全局 MCP 托管区块');
for (const id of ['mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe']) {
  check(!finalPatch.includes(`id: ${id}`), `全局 ${id} 已移除`);
}
check(!finalPatch.includes('old/path/'), '旧脚本路径已清除');
check(finalPatch.includes('custom-plugin'), '用户自定义条目保留');

const yamlEntry = fs.existsSync(path.join(ROOT, 'node_modules/js-yaml/index.js'))
  ? path.join(ROOT, 'node_modules/js-yaml/index.js')
  : path.join(dshModulesDir(), 'js-yaml/index.js');
const YAML = await import(pathToFileURL(yamlEntry).href);
const yaml = YAML.default ?? YAML;
let doc;
try { doc = yaml.load(finalPatch); } catch (e) {
  console.log(`❌ YAML 解析失败: ${e.message}`); failed += 1;
}
if (doc) {
  check(Array.isArray(doc), 'YAML 顶层为数组', Array.isArray(doc) ? `${doc.length} 项` : typeof doc);
  const ids = doc.filter((e) => e?.insert).flatMap((e) => e.insert.map((x) => x.id));
  check(!ids.some((id) => String(id).startsWith('mcp-')), '解析结果无 mcp-* 条目', ids.join(', ') || '空');
}

const pkg = JSON.parse(fs.readFileSync(path.join(tmpHome, 'profiles', 'web', 'package.json'), 'utf8'));
const bundles = pkg.dsh.profile.bundles;
check(bundles.includes('dsh-genzai-sim-agi') && !bundles.includes('qq-agent-presets') && bundles.includes('dsh-approval-toast'),
  'profile bundles 正确', bundles.join(', '));
check(String(pkg.dependencies['dsh-genzai-sim-agi'] ?? '').startsWith('link:')
  && pkg.dependencies['qq-agent-presets'] === undefined, 'link: 依赖已登记');

const required = {
  'qq-chat-v2': ['genzai'],
  'genzai-main': ['genzai'],
  'genzai-bili': ['genzai'],
  'genzai-paint': ['paint', 'genzai'],
  'genzai-work': ['genzai'],
  'genzai-work-safe': ['genzai'],
  'genzai-work-danger': ['genzai'],
};
for (const [preset, servers] of Object.entries(required)) {
  const file = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'presets', `${preset}.patch.yml`);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const ok = text.includes("@deepseek-ai/dsh-mcp-client")
    && text.includes('ELECTRON_RUN_AS_NODE')
    && text.includes('!!js process.execPath')
    && servers.every((s) => text.includes(`serverName: ${s}`));
  check(ok, `preset ${preset} 直连 MCP（${servers.join('/')}）`);
}
check(!fs.existsSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'genzai-mcp-servers.mjs')), '不再使用 helper');
check(!fs.existsSync(path.join(tmpHome, '.agent-presets')), '未创建 0.1.7 已废弃的 ~/.dsh/.agent-presets');

console.log(failed === 0 ? '\n✅ setup-dsh 幂等/迁移通过' : `\n❌ ${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
