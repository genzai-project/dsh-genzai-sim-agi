// scripts/test-dsh-home-paths.mjs — 「数据根认 DSH_HOME」的门禁（P50-R2，搬根前置）。
//
// 为什么需要：P50-R3 要把 DSH 数据根从 `~/.dsh` 搬到 `<本机路径>`（用户环境变量 DSH_HOME）。
// 搬完之后 `~/.dsh` 只是历史备份，任何仍然写死 `~/.dsh` 的地方都会**安静地**读到一个空目录：
//   · preset 的 MCP args 写死 → GENZAI 会话里 MCP 工具全起不来（不报错，只是没有工具）；
//   · 开发脚本写死 → 「没有会话 / 没有工具面」，人以为是 DSH 没起来。
// 这里钉三层：
//   1. helper（scripts/lib/dsh-home.mjs）：DSH_HOME 赢、缺省回落、空白等于没设；
//   2. 8 处 preset 源（MCP args 表达式）与 7 个生成 patch 必须是同一条「DSH_HOME 优先」表达式；
//   3. 子进程真跑：把 DSH_HOME/USERPROFILE 指到临时目录，断言脚本读的是 DSH_HOME 下的会话。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DSH_HOME_ENV, resolveDshHome, resolveUserHome } from './lib/dsh-home.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** preset MCP args 里唯一允许的写法（优先级写在表达式里，读代码就知道谁先）。 */
const EXPECTED_EXPR = "process.env.DSH_HOME || path.join(process.env.USERPROFILE, '.dsh')";

let failures = 0;
const ok = (condition, label, extra = '') => {
  if (condition) console.log(`  ✅ ${label}${extra ? ` — ${extra}` : ''}`);
  else { failures += 1; console.error(`  ❌ ${label}${extra ? ` — ${extra}` : ''}`); }
};
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

console.log('## 1. helper：DSH_HOME 赢 / 缺省回落 / 空白等于没设');
{
  const fakeDsh = path.resolve('D:\\genzai-test-dsh-home');
  const fakeProfile = path.resolve('D:\\genzai-test-profile');
  ok(resolveDshHome({ [DSH_HOME_ENV]: fakeDsh, USERPROFILE: fakeProfile }) === fakeDsh,
    'DSH_HOME 非空时就是数据根（USERPROFILE 不参与）', resolveDshHome({ [DSH_HOME_ENV]: fakeDsh, USERPROFILE: fakeProfile }));
  ok(resolveDshHome({ USERPROFILE: fakeProfile }) === path.join(fakeProfile, '.dsh'),
    '没有 DSH_HOME 时回落 <USERPROFILE>\\.dsh', resolveDshHome({ USERPROFILE: fakeProfile }));
  ok(resolveDshHome({ [DSH_HOME_ENV]: '   ', USERPROFILE: fakeProfile }) === path.join(fakeProfile, '.dsh'),
    'DSH_HOME 只有空白 = 没设（不会拼出空路径）');
  ok(resolveUserHome({ HOME: '/home/genzai' }) === '/home/genzai', 'USERPROFILE 缺失时用 HOME 兜底');
  ok(resolveDshHome({}) === path.resolve(path.join(resolveUserHome({}), '.dsh')), '什么都没设时仍返回一个绝对路径');
}

console.log('## 2. preset 源与生成物：MCP 入口认 DSH_HOME（共 9 处，P73-S2 加 genzai-wechat）');
{
  const presetRoot = path.join(ROOT, 'dsh', 'agent-presets');
  const presets = fs.readdirSync(presetRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== '_shared')
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(presetRoot, name, 'agent.cordis.yml')));
  // P50-R4：光在 args 表达式里认 DSH_HOME 不够 —— MCP 子进程环境由 scrubbedParentEnv() 清洗，
  // 所有 DSH_* 都会被剥掉（见 @deepseek-ai/dsh-subprocess），args 里的 DSH_HOME 只在宿主进程求值。
  // 子进程要拿到 DSH_HOME，必须在 MCP 行的 env 里显式给。两处都要钉。
  const ENV_LINE = /^\s+DSH_HOME: !!js \(process\.env\.DSH_HOME \|\| ''\)\s*$/gm;
  let sourceTotal = 0;
  for (const name of presets) {
    const text = read(path.join('dsh', 'agent-presets', name, 'agent.cordis.yml'));
    const mcpRows = (text.match(/^\s*- id: mcp-/gm) ?? []).length;
    const hits = (text.match(/process\.env\.DSH_HOME/g) ?? []).length;
    const envHits = (text.match(ENV_LINE) ?? []).length;
    sourceTotal += envHits;
    ok(mcpRows > 0, `${name}/agent.cordis.yml：有 MCP 行（${mcpRows} 条）`);
    ok(envHits === mcpRows, `${name}：每条 MCP 行的 env 都显式给 DSH_HOME（${envHits}/${mcpRows}；子进程环境会被清洗）`);
    ok(hits === mcpRows * 2, `${name}：args 表达式 + env 各一处 DSH_HOME（${hits} = ${mcpRows}×2）`);
    ok(text.includes(EXPECTED_EXPR), `${name}：表达式是「${EXPECTED_EXPR}」`);
  }
ok(sourceTotal === 13, `preset 源一共 13 处 MCP env.DSH_HOME（实际 ${sourceTotal}；P80-S6 两个游戏 preset 各 2 条 MCP 行，上代 9）`);

  const patchDir = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'presets');
  const patches = fs.readdirSync(patchDir).filter((name) => name.endsWith('.patch.yml'));
  let patchTotal = 0;
  for (const file of patches) {
    const text = fs.readFileSync(path.join(patchDir, file), 'utf8');
    const hits = (text.match(/process\.env\.DSH_HOME/g) ?? []).length;
    const envHits = (text.match(ENV_LINE) ?? []).length;
    patchTotal += envHits;
    ok(envHits >= 1, `生成物 ${file}：MCP env 里有 DSH_HOME（${envHits} 处）`);
    ok(hits >= 2, `生成物 ${file}：args 与 env 都认 DSH_HOME（${hits} 处）`);
    ok(text.includes(EXPECTED_EXPR), `生成物 ${file}：与源同一条表达式（不是只改了源）`);
  }
  // 生成物与源一一对应：preset 目录里每个有 agent.cordis.yml 的面都要有同名 patch（P80-S6 到 10 个）。
  ok(patches.length === presets.length && presets.every((name) => patches.includes(`${name}.patch.yml`)),
    `生成物 ${presets.length} 个 patch，与 preset 目录一一对应（实际 ${patches.length}；缺失就重跑 build-agent-preset-patches.mjs）`);
  ok(patchTotal === sourceTotal, `生成物与源的 MCP env.DSH_HOME 处数一致（${patchTotal}/${sourceTotal}）`);
}

console.log('## 3. 开发脚本与启动脚本不再把 ~/.dsh 写死');
{
  const nodeScripts = [
    'scripts/check-tool-surface.mjs',
    'scripts/context-audit.mjs',
    'scripts/check-old-tool-names.mjs',
    'scripts/verify-dsh-020-adaptation.mjs',
    'plugins/dsh-genzai-sim-agi/tools/commands/daily.mjs',
    'plugins/dsh-genzai-sim-agi/tools/commands/selftest.mjs',
  ];
  // 「homedir()/USERPROFILE/HOME 直接拼 .dsh」就是搬根后会读错的写法。
  const hardcoded = /(?:os\.homedir\(\)|process\.env\.USERPROFILE|process\.env\.HOME)[^\n]*\.dsh/;
  for (const rel of nodeScripts) {
    const text = read(rel);
    ok(!hardcoded.test(text), `${rel}：没有 homedir/USERPROFILE 拼 .dsh 的写死路径`);
    ok(/DSH_HOME|resolveDshHome|dshHome\(\)/.test(text), `${rel}：认 DSH_HOME`);
  }
  const bootstrap = read('scripts/bootstrap.ps1');
  ok(/DSH_HOME/.test(bootstrap) && /Join-Path \$dshHome 'dsh-runtimes'/.test(bootstrap),
    'scripts/bootstrap.ps1：运行时根按 DSH_HOME 解析（没有就回落 ~/.dsh）');
  const resolver = read('scripts/resolve-node.cmd');
  const dshCandidate = resolver.indexOf('%DSH_HOME%\\dsh-runtimes');
  const legacyCandidate = resolver.indexOf('%USERPROFILE%\\.dsh\\dsh-runtimes');
  ok(dshCandidate >= 0 && legacyCandidate >= 0 && dshCandidate < legacyCandidate,
    'scripts/resolve-node.cmd：DSH_HOME 候选排在 %USERPROFILE%\\.dsh 之前，且旧路径保留');
}

console.log('## 4. 子进程真跑：context-audit 读 DSH_HOME 下的会话');
{
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-dsh-home-'));
  if (!/[\\/]genzai-dsh-home-[^\\/\\]+$/.test(base)) throw new Error(`临时目录越界：${base}`);
  try {
    const dshHomeDir = path.join(base, 'dsh-home');
    const userProfileDir = path.join(base, 'user-profile');
    const sessionDir = path.join(dshHomeDir, 'sessions', 'main-agents--probe', 'p50r2');
    fs.mkdirSync(sessionDir, { recursive: true });
    // 空会话文件 = 「有会话目录但没有请求头」，报告里会带出它读的那个绝对路径。
    fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), '');
    fs.mkdirSync(userProfileDir, { recursive: true });

    const env = { ...process.env, [DSH_HOME_ENV]: dshHomeDir, USERPROFILE: userProfileDir, HOME: userProfileDir };
    const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'context-audit.mjs'), '--json'], {
      encoding: 'utf8', env, timeout: 180_000, maxBuffer: 32 * 1024 * 1024,
    });
    ok(run.status === 0, 'context-audit.mjs --json 能跑完（exit 0）', String(run.stderr ?? '').trim().slice(0, 300) || 'stderr 空');
    let report = null;
    try { report = JSON.parse(String(run.stdout ?? '')); } catch { report = null; }
    ok(report !== null, '--json 输出可解析');
    const main = report?.systems?.find((system) => system.kind === 'main');
    ok(main !== undefined, '报告里有 main 子系统');
    ok(String(main?.file ?? '').toLowerCase().startsWith(dshHomeDir.toLowerCase()),
      '它读的是 DSH_HOME 下的会话（不是 USERPROFILE\\.dsh）', String(main?.file ?? ''));
    ok(!String(run.stdout ?? '').includes(userProfileDir), '输出里没有出现 USERPROFILE 的数据根');
  } finally {
    console.log(`  将删除：${base}`);
    fs.rmSync(base, { recursive: true, force: true });
  }
}

assert.equal(typeof EXPECTED_EXPR, 'string');
if (failures) {
  console.error(`\n❌ test-dsh-home-paths 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-dsh-home-paths 通过');
