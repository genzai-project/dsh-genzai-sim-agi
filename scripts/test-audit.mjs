// 门禁总入口（P61-R5/R6）：清单从 `scripts/tests.manifest.json` 读，不再手写数组。
//
// 默认（无选项）行为：串行跑全部 gate，日志直接继承终端，exit 码 0/1/2 与以前一致。
// P61-R5：清单/域/标签/isolated/fast/断言数全部由 `scripts/gen-test-manifest.mjs` 自动发现；
// P61-R6：`--concurrency` 并行、单条 90s 硬超时（杀进程树）、`--fast` 快层、`--changed` 按改动挑域。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { AREAS, AREA_IDS, resolveAreaIds } from './audit-test-map.mjs';
import { NON_GATE_TAGS } from './test-tags.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const MANIFEST = path.join(root, 'scripts', 'tests.manifest.json');

function fail(message) {
  console.error(`❌ ${message}`);
  process.exit(1);
}

if (!fs.existsSync(MANIFEST)) {
  console.error(`❌ 找不到 ${path.relative(root, MANIFEST)}：先跑 node scripts/gen-test-manifest.mjs`);
  process.exit(1);
}
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
} catch (error) {
  console.error(`❌ ${path.relative(root, MANIFEST)} 不是合法 JSON：${error.message}`);
  process.exit(1);
}
if (!Array.isArray(manifest.tests) || !manifest.tests.length) fail('tests.manifest.json 里没有 gate 测试（先重跑生成器）');
const entries = manifest.tests;
const byFile = new Map(entries.map((entry) => [entry.file, entry]));
const tests = entries.map((entry) => entry.file);

// 非 gate 标签（live/manual）只用于抬头统计与「别混进 gate」检查。
const nonGateCounts = Object.values(NON_GATE_TAGS).reduce((acc, entry) => {
  acc[entry.tag] = (acc[entry.tag] ?? 0) + 1;
  return acc;
}, { live: 0, manual: 0 });

// ── 命令行筛选 / 静默 / 计时 / 并行 / 超时 / 分层 ──────────────────────────────
const USAGE = `用法：node scripts/test-audit.mjs [选项]

默认（无选项）：串行跑全部 gate 测试，输出与 exit 码保持原样。

  --list                只打印“将跑”的测试名后退出（受下面的筛选影响）
  --areas               打印区域表与条数后退出
  --area <id[,id]>      按区域筛（可重复；id 见 --areas；另可用 all / other）
  --only <名[,名]>      按文件名精确筛（可带 scripts/ 前缀，可省略 .mjs）
  --match <正则>        按名字正则筛（大小写不敏感，可重复）
  --fast                只跑 manifest 标了 fast 的快层（目标 ≤2 分钟）
  --changed             按 git 改动（diff HEAD + 未跟踪）映射到区域后再跑
  --concurrency <N>     并行度（默认 1 = 保持串行；auto = min(8, 核数-2)）
  --timeout <秒>        单条硬超时（默认 90 秒，超时杀进程树并判红）
  --quiet               静默：通过不打印，失败打印末 40 行 + 文件路径 + 耗时
  --timings[=n]         末尾打印最慢 n 条（默认 15）
  --help                显示这段用法

同类筛选是并集、跨类筛选是交集。示例：
  node scripts/test-audit.mjs --area docs --quiet
  node scripts/test-audit.mjs --fast --quiet
  node scripts/test-audit.mjs --concurrency 8 --quiet --timings
  node scripts/test-audit.mjs --changed --quiet
  node scripts/test-audit.mjs --only test-test-tags.mjs,test-audit-map.mjs
`;

function usageFail(message) {
  console.error(`❌ ${message}`);
  console.error(`\n${USAGE}`);
  process.exit(2);
}

function splitList(value) {
  return String(value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

const cli = {
  list: false, areas: false, quiet: false, timings: 0, help: false,
  areaRaw: [], onlyRaw: [], matchRaw: [],
  concurrency: 1, timeout: 90, fast: false, changed: false,
};
{
  const argv = process.argv.slice(2);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const valueOf = () => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) usageFail(`选项 ${flag} 缺少数值`);
      index += 1;
      return next;
    };
    if (flag === '--list') cli.list = true;
    else if (flag === '--areas') cli.areas = true;
    else if (flag === '--quiet') cli.quiet = true;
    else if (flag === '--help' || flag === '-h') cli.help = true;
    else if (flag === '--fast') cli.fast = true;
    else if (flag === '--changed') cli.changed = true;
    else if (flag === '--area') cli.areaRaw.push(...splitList(valueOf()));
    else if (flag === '--only') cli.onlyRaw.push(...splitList(valueOf()));
    else if (flag === '--match') cli.matchRaw.push(valueOf());
    else if (flag === '--concurrency') {
      const raw = valueOf();
      if (raw === 'auto') cli.concurrency = Math.max(1, Math.min(8, os.availableParallelism() - 2));
      else {
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1 || value > 64) usageFail('--concurrency 需要 1–64 的整数或 auto');
        cli.concurrency = value;
      }
    } else if (flag === '--timeout') {
      const value = Number(valueOf());
      if (!Number.isFinite(value) || value < 5) usageFail('--timeout 需要 ≥5 的秒数');
      cli.timeout = value;
    } else if (flag === '--timings') cli.timings = inline === undefined ? 15 : Number(inline);
    else usageFail(`不认识的选项：${arg}`);
  }
  if (!Number.isInteger(cli.timings) || cli.timings < 0) usageFail('--timings 需要一个非负整数');
  if (cli.help) {
    console.log(USAGE);
    process.exit(0);
  }
}

// gate 清单里不能混入 live/manual（它们只分类、不在 audit 跑）。
const misclassified = tests
  .map((test) => test.split('/').pop())
  .filter((name) => NON_GATE_TAGS[name] && NON_GATE_TAGS[name].tag !== 'gate');
if (misclassified.length) {
  console.error(`❌ test-audit 清单里混入 live/manual 测试：${[...new Set(misclassified)].join(', ')}`);
  process.exit(1);
}

// ── --changed：改了什么文件 → 该跑哪些域 ───────────────────────────────────────
// 规则写在 docs/DEV-SPEED.md；命中不了就**跑全量**（宁可多跑，不漏跑）。
const CHANGED_RULES = [
  [/(?:^|\/)src-ui\/|(?:^|\/)lib\/client\.js$|plugins\/[^/]+\/src\//, ['ui']],
  [/(?:^|\/)src\/(?:bridge[^/]*|http|route|send|turn|pump|mux|history|event)/, ['bridge']],
  [/(?:^|\/)src\/(?:qq|onebot|wake|social)/, ['qq']],
  [/(?:^|\/)src\/(?:bili|video|asr|music|clap|diariz|qwen)/, ['bili']],
  [/(?:^|\/)src\/paint/, ['paint']],
  [/(?:^|\/)src\/(?:main|kernel|heartbeat|turn-watchdog|wait-metrics|handoff)/, ['main']],
  [/(?:^|\/)src\/(?:work|command)/, ['work']],
  [/(?:^|\/)src\/(?:character|memory|persona|skill|inner|callname)/, ['character']],
  [/(?:^|\/)src\/mobile|^mobile\/|^android\//, ['mobile']],
  [/(?:^|\/)src\/(?:config|secret|security|privacy|data-home|harden)/, ['config-security']],
  [/(?:^|\/)src\/(?:prompt|preset)/, ['prompt']],
  [/(?:^|\/)src\/(?:voice|pet)/, ['voice-pet']],
  [/(?:^|\/)src\/(?:tool-scope|capabilit|subsystems)/, ['main', 'prompt']],
  [/^docs\/|\.md$/, ['docs']],
  [/^scripts\/(?:gen-test-manifest|test-gate-manifest|test-assert-baseline|test-audit|audit-test-map|test-tags|test-test-tags|test-audit-map|test-script-index|tests\.manifest)/, ['docs']],
  [/^package\.json$|package-lock\.json$/, ['release']],
  [/^release\/|^dist\/installer\//, ['release']],
  [/^scripts\/(?:release|install|version|apply-update|publish|bootstrap|update)-/, ['release']],
  [/^scripts\/(?:voice|pet)/, ['voice-pet']],
];

function changedDomains() {
  const run = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000 });
  const files = new Set();
  const diff = run(['diff', '--name-only', 'HEAD']);
  if (diff.status !== 0) return { files: [], domains: null };
  for (const line of String(diff.stdout ?? '').split(/\r?\n/)) if (line.trim()) files.add(line.trim().replace(/\\/g, '/'));
  const untracked = run(['ls-files', '--others', '--exclude-standard']);
  if (untracked.status === 0) {
    for (const line of String(untracked.stdout ?? '').split(/\r?\n/)) if (line.trim()) files.add(line.trim().replace(/\\/g, '/'));
  }
  const domains = new Set();
  const self = new Set();
  let unmatched = false;
  for (const file of files) {
    const gate = byFile.get(file);
    if (gate) {
      // 改了门禁测试本身：它自己必须跑，并按它的域带出相关测试。
      self.add(file);
      for (const id of gate.domain ?? []) domains.add(id);
      continue;
    }
    const hit = CHANGED_RULES.find(([pattern]) => pattern.test(file));
    if (!hit) { unmatched = true; continue; }
    for (const id of hit[1]) domains.add(id);
  }
  // 有文件没匹配到规则 → 跑全量（宁可多跑，不漏跑）
  return { files: [...files], domains: unmatched ? null : domains, self };
}

const { ids: areaIds, unknown: unknownAreas } = resolveAreaIds(cli.areaRaw);
if (unknownAreas.length) usageFail(`未知区域：${unknownAreas.join('、')}（可用：${AREA_IDS.join('、')}、other、all）`);

const onlyWanted = new Set();
const unknownOnly = [];
for (const raw of cli.onlyRaw) {
  const token = raw.replace(/\\/g, '/');
  const tokenName = token.split('/').pop().replace(/\.mjs$/, '');
  const candidates = tests.filter((entry) => entry === token
    || entry === `scripts/${token}`
    || entry.split('/').pop().replace(/\.mjs$/, '') === tokenName);
  if (candidates.length === 0) unknownOnly.push(raw);
  else if (candidates.length > 1) usageFail(`--only ${raw} 命中多条，请写完整路径：${candidates.join('、')}`);
  else onlyWanted.add(candidates[0]);
}
if (unknownOnly.length) usageFail(`--only 找不到这些测试：${unknownOnly.join('、')}（用 --list 查看清单）`);

const matchRules = cli.matchRaw.map((source) => {
  try {
    return new RegExp(source, 'i');
  } catch (error) {
    return usageFail(`--match 正则无效：${source}（${error.message}）`);
  }
});

let changed = null;
if (cli.changed) {
  changed = changedDomains();
  if (changed.files.length === 0) {
    console.log('git 工作区没有改动（diff HEAD + 未跟踪都为空）：不跑测试。');
    process.exit(0);
  }
  if (changed.domains === null) {
    console.log(`改动 ${changed.files.length} 个文件，有文件没匹配到域规则 → 跑全量（宁可多跑）。`);
  } else {
    console.log(`改动 ${changed.files.length} 个文件 → 区域：${[...changed.domains].join(', ') || '（无）'}`);
  }
}

const areaFilterActive = areaIds.size > 0 && !areaIds.has('all');
const selected = tests.filter((entry) => {
  const meta = byFile.get(entry);
  if (areaFilterActive) {
    const hits = meta?.domain ?? [];
    if (!hits.some((id) => areaIds.has(id)) && !(areaIds.has('other') && hits.length === 0)) return false;
  }
  if (onlyWanted.size && !onlyWanted.has(entry)) return false;
  if (matchRules.length && !matchRules.some((rule) => rule.test(entry))) return false;
  if (cli.fast && !meta?.fast) return false;
  if (cli.changed && changed?.domains) {
    if (changed.self?.has(entry)) return true;
    const hits = meta?.domain ?? [];
    if (!hits.some((id) => changed.domains.has(id))) return false;
  }
  return true;
});
const filtered = areaFilterActive || onlyWanted.size > 0 || matchRules.length > 0 || cli.fast || cli.changed;
if (filtered && selected.length === 0) usageFail('筛选结果 0 条（检查 --area / --only / --match / --fast / --changed）');

const filterLabel = [
  areaFilterActive ? `area=${[...areaIds].join(',')}` : '',
  onlyWanted.size ? `only ${onlyWanted.size} 条` : '',
  matchRules.length ? `match=${cli.matchRaw.join('|')}` : '',
  cli.fast ? 'fast' : '',
  cli.changed ? `changed=${changed?.domains ? [...changed.domains].join(',') : 'all'}` : '',
].filter(Boolean).join('；');

// ── --areas：条数从 manifest 的 domain 统计（命中可重叠）──
if (cli.areas) {
  const counts = {};
  for (const area of AREAS) counts[area.id] = 0;
  let other = 0;
  for (const entry of entries) {
    const hits = new Set(entry.domain ?? []);
    if (!hits.size) other += 1;
    for (const id of hits) counts[id] = (counts[id] ?? 0) + 1;
  }
  console.log('区域表（规则见 scripts/audit-test-map.mjs；命中可重叠）：');
  for (const area of AREAS) console.log(`  ${area.id.padEnd(16)} ${area.label}  ${counts[area.id] ?? 0} 条`);
  console.log(`  ${'other'.padEnd(16)} 未归类  ${other} 条`);
  console.log(`\ngate 共 ${entries.length} 条；--area 可写 ${AREA_IDS.join(',')}、other、all`);
  process.exit(0);
}

if (cli.list) {
  console.log(`将跑 ${selected.length} 条${filtered ? `（${filterLabel}；全量 ${tests.length}）` : ''}：`);
  for (const entry of selected) console.log(`  ${entry}`);
  process.exit(0);
}

console.log(`Test tags: gate ${tests.length} / live ${nonGateCounts.live} / manual ${nonGateCounts.manual}（live/manual 不跑）`);
if (filtered) console.log(`筛选：${selected.length}/${tests.length} 条；${filterLabel}`);
if (cli.concurrency > 1) console.log(`并行：${cli.concurrency} 路（isolated ${entries.filter((entry) => entry.isolated).length} 条串行单独一池）；单条超时 ${cli.timeout}s`);
// 有文件头 `// @timeout <秒> <理由>` 的条目按自己的预算跑（默认 90s 不动）；这里点名，别让人以为全局放宽了。
{
  const overrides = selected.map((file) => byFile.get(file)).filter((entry) => Number(entry?.timeoutSec) > 0);
  if (overrides.length) {
    console.log(`逐条超时：${overrides.map((entry) => `${entry.file} ${entry.timeoutSec}s`).join('；')}（其余仍 ${cli.timeout}s）`);
  }
}

// 2026-11-10：两个 Windows 临时目录/文件句柄时序测试，整链跑偶尔 ENOENT/EPERM，单跑绿。
// 只对这几个白名单重试一次；重试仍失败算硬失败，其它测试不重试（避免掩盖回归）。
// 报告里单独标 FLAKY，不把偶发和真失败混在一起。
const RETRY_TESTS = new Set([
  'test-voice-cloud-credentials.mjs',
  'test-voice-pack-import.mjs',
  // 2026-11-11 B4 全量时偶发：本地 TTS 服务未起/端口时序，单跑绿；同属环境抖动。
  'test-voice-route.mjs',
  // 2026-11-29 P41 全量时分别偶发一次（单跑/重跑全量都绿）：本机回环探测在负载下超过
  // 1.5s/10s 的超时；MCP 子进程 spawn 在负载下首次握手偏慢。都属环境抖动，不是行为回归。
  // 2026-11-30 P42-R3 全量时偶发一次：夹具自带的本地 HTTP API 在负载下 fetch failed
  // （报「获取未读消息失败」），单跑 3/3 绿；同属回环时序抖动。
  'test-qq-model-view.mjs',
  'test-dsh-port.mjs',
  'test-paint-gateway.mjs',
  'test-mcp-composite-tools.mjs',
]);

const timings = [];
let failed = 0;
let flaky = 0;

/**
 * 单条超时：manifest 里逐条的 `timeoutSec`（文件头 `// @timeout <秒> <理由>`）优先，否则用 `--timeout`。
 * 默认仍是 90s；只有实测离线也超过 90s 的门禁（无头 Edge 全矩阵渲染）才在文件头自己申请更高预算。
 */
const timeoutFor = (file) => {
  const sec = Number(byFile.get(file)?.timeoutSec);
  return Number.isFinite(sec) && sec > 0 ? sec : cli.timeout;
};

/** Windows 上杀进程树（taskkill /T /F），别留孤儿 node。 */
function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15_000 });
    } catch { /* 进程可能已经退出 */ }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 同上 */ }
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* 同上 */ }
}

/**
 * 跑一条。`inherit` 模式把输出直接接终端（串行默认，保持旧观感）；
 * 否则捕获 stdout/stderr，失败时打末 40 行。
 */
function runOne(file, { inherit }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(process.execPath, [path.join(root, file)], {
        cwd: root,
        stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, QQ_BRIDGE_TEST_LIVE: '0' },
        windowsHide: true,
      });
    } catch (error) {
      resolve({ file, code: null, timedOut: false, ms: 0, out: '', err: String(error?.message ?? error), spawnError: true });
      return;
    }
    let out = '';
    let err = '';
    let timedOut = false;
    if (!inherit) {
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
    }
    const budgetSec = timeoutFor(file);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, budgetSec * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ file, code: null, timedOut, timeoutSec: budgetSec, ms: Date.now() - startedAt, out, err: `${err}${error.message}`, spawnError: true });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ file, code, signal, timedOut, timeoutSec: budgetSec, ms: Date.now() - startedAt, out, err });
    });
  });
}

function tailOf(result) {
  return `${result.out ?? ''}${result.err ?? ''}`.split(/\r?\n/).slice(-40).join('\n');
}

function logResult(result, { quiet }) {
  const seconds = (result.ms / 1000).toFixed(2);
  const success = result.code === 0 && !result.timedOut && !result.spawnError;
  if (success) {
    if (quiet) process.stdout.write('.');
    else if (cli.concurrency > 1) console.log(`✔ ${result.file}  ${seconds}s`);
    return success;
  }
  const retryable = RETRY_TESTS.has(path.basename(result.file));
  const budget = result.timeoutSec ?? cli.timeout;
  const reason = result.timedOut
    ? `超时（${budget}s${budget !== cli.timeout ? `，该条自报预算；默认 ${cli.timeout}s` : ''}，已杀进程树）`
    : result.spawnError ? result.err : (result.signal ? `signal ${result.signal}` : `exit ${result.code}`);
  if (quiet) console.error(`\nFAILED ${result.file}: ${reason}（${seconds}s）`);
  else console.error(`\n✘ ${result.file}  ${seconds}s  ${reason}`);
  // 失败必须能定位：末尾 40 行 + 文件路径 + 耗时（并行时 stdout 被捕获，串行非静默已实时输出）。
  if (quiet || cli.concurrency > 1) {
    const tail = tailOf(result);
    if (tail.trim()) console.error(tail.split('\n').map((line) => `  ${line}`).join('\n'));
  }
  return { success, retryable, reason };
}

async function runBatch(batch, { inherit, quiet }) {
  const results = [];
  for (const entry of batch) {
    if (!quiet && inherit) console.log(`\nRunning ${entry.file}`);
    let result = await runOne(entry.file, { inherit });
    let firstFailure = '';
    if ((result.code !== 0 || result.timedOut || result.spawnError) && RETRY_TESTS.has(path.basename(result.file))) {
      firstFailure = result.timedOut ? `超时 ${result.timeoutSec ?? cli.timeout}s` : `exit ${result.code}`;
      console.warn(`⚠️ ${result.file} 第一次失败（${firstFailure}），按 Windows 时序白名单重试一次…`);
      if (!inherit) {
        const tail = tailOf(result);
        if (tail.trim()) console.error(tail.split('\n').map((line) => `  ${line}`).join('\n'));
      }
      result = await runOne(entry.file, { inherit });
      if (result.code === 0 && !result.timedOut && !result.spawnError) {
        flaky += 1;
        timings.push({ test: result.file, ms: result.ms });
        console.log(`FLAKY ${result.file}: 第一次失败、重试通过（不计入硬失败）`);
        results.push(result);
        continue;
      }
    }
    timings.push({ test: result.file, ms: result.ms });
    const verdict = logResult(result, { quiet });
    if (verdict !== true && !verdict.success) {
      failed += 1;
      if (firstFailure) console.error(`  （重试后仍失败；第一次：${firstFailure}）`);
      if (!quiet) console.error(`  失败文件：${result.file}  耗时：${(result.ms / 1000).toFixed(2)}s`);
    }
    results.push(result);
  }
  return results;
}

async function runPool(batch, concurrency, { inherit, quiet }) {
  const queue = [...batch];
  const results = [];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) {
      const entry = queue.shift();
      if (!quiet && !inherit) process.stdout.write('');
      let result = await runOne(entry.file, { inherit });
      let firstFailure = '';
      if ((result.code !== 0 || result.timedOut || result.spawnError) && RETRY_TESTS.has(path.basename(result.file))) {
        firstFailure = result.timedOut ? `超时 ${result.timeoutSec ?? cli.timeout}s` : `exit ${result.code}`;
        console.warn(`⚠️ ${result.file} 第一次失败（${firstFailure}），按 Windows 时序白名单重试一次…`);
        const tail = tailOf(result);
        if (tail.trim()) console.error(tail.split('\n').map((line) => `  ${line}`).join('\n'));
        result = await runOne(entry.file, { inherit });
        if (result.code === 0 && !result.timedOut && !result.spawnError) {
          flaky += 1;
          timings.push({ test: result.file, ms: result.ms });
          console.log(`FLAKY ${result.file}: 第一次失败、重试通过（不计入硬失败）`);
          results.push(result);
          continue;
        }
      }
      timings.push({ test: result.file, ms: result.ms });
      const verdict = logResult(result, { quiet });
      if (verdict !== true && !verdict.success) {
        failed += 1;
        if (firstFailure) console.error(`  （重试后仍失败；第一次：${firstFailure}）`);
        console.error(`  失败文件：${result.file}  耗时：${(result.ms / 1000).toFixed(2)}s`);
      }
      results.push(result);
    }
  });
  await Promise.all(workers);
  return results;
}

const quiet = cli.quiet;
if (cli.concurrency <= 1) {
  await runBatch(selected.map((file) => byFile.get(file)), { inherit: !quiet, quiet });
} else {
  // isolated 单独一池、内部串行；非 isolated 走 N 路。两池并发跑（isolated 之间不互撞，池内不跑 isolated）。
  const isolated = selected.map((file) => byFile.get(file)).filter((entry) => entry.isolated);
  const normal = selected.map((file) => byFile.get(file)).filter((entry) => !entry.isolated);
  await Promise.all([
    runPool(normal, cli.concurrency, { inherit: false, quiet }),
    runBatch(isolated, { inherit: false, quiet: true }),
  ]);
}
if (quiet) process.stdout.write('\n');
console.log(`\nAudit suite: ${selected.length - failed}/${selected.length} scripts passed${flaky ? ` (${flaky} flaky)` : ''}${filtered ? `（筛选 ${selected.length}/${tests.length}）` : ''}.`);
if (cli.timings) {
  const slowest = [...timings].sort((a, b) => b.ms - a.ms).slice(0, cli.timings);
  console.log(`\n⏱ 最慢 ${slowest.length} 条：`);
  for (const item of slowest) console.log(`  ${(item.ms / 1000).toFixed(2)}s  ${item.test}`);
}
process.exitCode = failed ? 1 : 0;
