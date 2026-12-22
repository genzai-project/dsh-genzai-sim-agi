#!/usr/bin/env node
/**
 * gen-test-manifest.mjs —— `scripts/tests.manifest.json` 的生成器（P61-R5，D-009）。
 *
 * 为什么：门禁清单以前是 `test-audit.mjs` 里 1,172 行硬编码数组 + `audit-test-map.mjs`
 * 区域正则 + `test-tags.mjs` 标签表 + `scripts/README.md` 索引，加一条测试要改 2–4 处
 * （R1 审计 §4「门禁清单」那一行）。现在改成**从文件自动发现**：清单是生成物，不再手写。
 *
 * 发现规则（改规则改这里，别手改 JSON）：
 *   · 扫描 `scripts/**\/test-*.mjs` 与 `plugins/dsh-genzai-sim-agi/scripts/test-*.mjs`；
 *   · 排除 `scripts/legacy/**`（历史区）与两个工具库 `test-audit.mjs` / `test-tags.mjs`；
 *   · 默认是 **gate**；非 gate 一律登记在 `scripts/test-tags.mjs`（含插件目录的 `manual` 条目）；
 *   · `scripts/check-doc-claims.mjs` 这类不以 `test-` 开头的旧门禁登记在 `EXTRA_GATES`。
 *
 * 每条 gate 的字段：
 *   · `file`     —— 相对仓库根、正斜杠路径（`scripts/test-x.mjs` / `plugins/.../test-x.mjs`）；
 *   · `domain[]` —— 文件头 `// @domain a,b` 优先；没有就沿用 `audit-test-map.mjs` 的正则推导；
 *                   两边都没有 = 违规（`test-gate-manifest` 会红，逼你补域名或补规则）；
 *   · `tags`     —— 目前固定 `['gate']`；非 gate 只出现在 `excluded[]`；
 *   · `isolated` —— 文件头 `// @isolated <理由>`，或命中静态特征（固定端口 / force-real-dir /
 *                   起监听 / 写真实 data/）；**宁多勿漏**——漏一条并行就可能互撞；
 *   · `fast`     —— 文件头 `// @slow <理由>` 强制不进快层；`// @fast` 强制进；
 *                   否则按静态特征：不含 spawn/spawnSync/child_process、createServer/listen/http、
 *                   fetch(、真实 data/ 路径。R6 会按实测裁剪，**不许把慢测试塞进快层充数**；
 *   · `timeoutSec`/`timeoutReason` —— 文件头 `// @timeout <秒> <理由>`：单条硬超时的**逐条**上调
 *                   （默认 90s 不动）。只给「离线、串行跑仍然 >90s」的门禁（如无头 Edge 全矩阵渲染），
 *                   必须带理由；上限 600s，防止拿它盖住卡死。
 *   · `asserts`  —— 静态计数 `assert.*(` / `ok(` / `eq(`（口径与 `PROJECT-STATE` 一致）；
 *   · `sources`  —— 合并测试时记录来源文件与断言数（R7 合并用）。
 *
 * 用法：
 *   node scripts/gen-test-manifest.mjs            # 写 scripts/tests.manifest.json
 *   node scripts/gen-test-manifest.mjs --check    # 只校验（与实测不一致 → 退出 1）
 *   node scripts/gen-test-manifest.mjs --report   # 只打印统计（人读，不写文件）
 *
 * 只读：除默认模式写 `scripts/tests.manifest.json` 外不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AREA_IDS, areasFor } from './audit-test-map.mjs';
import { NON_GATE_TAGS } from './test-tags.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST_FILE = path.join(ROOT, 'scripts', 'tests.manifest.json');
export const MANIFEST_REL = 'scripts/tests.manifest.json';

/** 两个工具库不是门禁，也不是测试：清单/标签的读取方。 */
const LIBRARY = new Set(['test-audit.mjs', 'test-tags.mjs']);
/** 不以 test- 开头的历史门禁（P57-R2 文档说法门禁）；扫描时按路径登记。 */
const EXTRA_GATES = ['scripts/check-doc-claims.mjs'];
const SCAN_DIRS = ['scripts', 'plugins/dsh-genzai-sim-agi/scripts'];
const SKIP_DIR_NAMES = new Set(['node_modules', 'legacy', '.git', 'data', '_work', 'dist']);

/** 文件头声明最多看前 12 行（再往下就不是「文件头」了）。 */
const HEADER_LINES = 12;

/** 静态判定 isolated 的特征。命中的理由会写进 manifest，门禁会打印。 */
const ISOLATION_RULES = Object.freeze([
  {
    id: 'fixed-port',
    reason: '用到固定端口 3000/3001/3100/3199（并行会抢端口）',
    test: (text) => /\b(?:3000|3001|3100|3199)\b/.test(text),
  },
  {
    id: 'force-real-dir',
    reason: '带 --force-real-dir（会写真实数据目录）',
    test: (text) => /--force-real-dir/.test(text),
  },
  {
    id: 'server-listen',
    reason: '起本地监听（createServer / .listen）',
    test: (text) => /\b(?:createServer|http\.createServer|https\.createServer)\s*\(|\.listen\s*\(/.test(text),
  },
  {
    id: 'write-real-data',
    reason: '直接写真实 data/ 路径',
    test: (text) => /(?:writeFileSync|writeFile|appendFileSync|mkdirSync|rmSync|renameSync|copyFileSync)\s*\([^)]*['"`][^'"`]*\bdata[/\\](?:state|bridge|characters|memory|logs|mobile|paint|bili)/.test(text),
  },
  {
    id: 'daemon-spawn',
    reason: '起常驻进程（spawn/fork 且带服务/端口特征）',
    test: (text) => /\b(?:spawn|fork)\s*\(/.test(text)
      && /\b(?:createServer|\.listen|3000|3001|3100|3199|start-bridge|daemon)\b/.test(text),
  },
]);

/** 静态判定 fast 的特征（R6 起点；实测后只许用 `@slow` 往下裁，不许硬塞）。 */
const FAST_EXCLUDES = Object.freeze([
  { id: 'child-process', reason: '起子进程', test: (text) => /\b(?:spawn|spawnSync|execSync|execFileSync|fork|child_process)\b/.test(text) },
  { id: 'server', reason: '起服务/监听', test: (text) => /\b(?:createServer|\.listen\s*\(|http)\b/.test(text) },
  { id: 'fetch', reason: '访问网络', test: (text) => /\bfetch\s*\(/.test(text) },
  { id: 'real-data', reason: '读写真实 data/', test: (text) => /['"`][^'"`]*\bdata[/\\](?:state|bridge|characters|memory|logs|mobile|paint|bili)/.test(text) },
]);

/** 递归收集测试文件（跳过历史区/依赖目录）。 */
function scanTests() {
  const found = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        walk(path.posix.join(rel, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (/^test-.*\.mjs$/.test(entry.name)) found.push(path.posix.join(rel, entry.name));
    }
  };
  for (const dir of SCAN_DIRS) walk(dir);
  return found.sort();
}

/** 解析文件头的可选声明。 */
function readHeader(text) {
  const head = text.split(/\r?\n/).slice(0, HEADER_LINES).join('\n');
  const grab = (name) => {
    const match = new RegExp(`^\\s*//\\s*@${name}\\s+(.+)$`, 'm').exec(head);
    return match ? match[1].trim() : '';
  };
  return { domain: grab('domain'), isolated: grab('isolated'), fast: grab('fast'), slow: grab('slow'), timeout: grab('timeout') };
}

/**
 * 逐条超时（`// @timeout <秒> <理由>`）。默认 90s 不变；这里只允许「实测就超过 90s 的离线门禁」上调。
 * @returns {{sec:number, reason:string}|null}
 */
function timeoutOf(file, header) {
  const raw = String(header.timeout ?? '').trim();
  if (!raw) return null;
  const match = /^(\d{1,3})\s+(.+)$/.exec(raw);
  if (!match) throw new Error(`${file} 的 @timeout 要写成「<秒> <理由>」：${raw}`);
  const sec = Number(match[1]);
  const reason = match[2].trim();
  if (!Number.isInteger(sec) || sec < 30 || sec > 600) throw new Error(`${file} 的 @timeout 秒数要在 30–600 之间：${sec}`);
  if (reason.length < 8) throw new Error(`${file} 的 @timeout 必须写清理由（≥8 字）：${reason}`);
  return { sec, reason };
}

/** 静态断言计数（口径：`assert.*(` / `ok(` / `eq(` 的调用数，由 `PROJECT-STATE` 固化）。 */
export function countAsserts(text) {
  return (text.match(/\bassert\.\w+\s*\(/g) ?? []).length
    + (text.match(/\bok\s*\(/g) ?? []).length
    + (text.match(/\beq\s*\(/g) ?? []).length;
}

/** 非 gate 判定：根 `scripts/` 用短名，插件用相对路径。 */
function nonGateFor(file) {
  const short = path.posix.basename(file);
  if (NON_GATE_TAGS[short]) return NON_GATE_TAGS[short];
  if (NON_GATE_TAGS[file]) return NON_GATE_TAGS[file];
  return null;
}

function domainOf(file, text, header) {
  if (header.domain) {
    const ids = header.domain.split(/[,，\s]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
    const unknown = ids.filter((id) => !AREA_IDS.includes(id));
    if (unknown.length) throw new Error(`${file} 的 @domain 有未知区域：${unknown.join('、')}（可用：${AREA_IDS.join('、')}）`);
    if (!ids.length) throw new Error(`${file} 的 @domain 为空`);
    return [...new Set(ids)];
  }
  const ids = areasFor(file);
  if (!ids.length) throw new Error(`${file} 没有域名：补文件头 '// @domain <区域>'，或在 audit-test-map.mjs 加正则（可用：${AREA_IDS.join('、')}）`);
  return ids;
}

function isolationOf(file, text, header) {
  if (header.isolated) return { reason: header.isolated, source: 'header' };
  const hits = ISOLATION_RULES.filter((rule) => rule.test(text));
  if (!hits.length) return null;
  return { reason: hits.map((rule) => rule.reason).join('；'), source: 'static', rules: hits.map((rule) => rule.id) };
}

function fastOf(text, header, isolated) {
  if (header.slow) return false;
  if (header.fast) return !isolated; // 标了 @fast 也不能绕过隔离：并行会撞
  if (isolated) return false;
  return !FAST_EXCLUDES.some((rule) => rule.test(text));
}

/** 生成完整 manifest 对象（纯函数，供 `test-gate-manifest` 直接 import 比对）。 */
export function buildManifest() {
  const scanned = scanTests();
  const tests = [];
  const excluded = [];
  for (const file of scanned) {
    const short = path.posix.basename(file);
    if (LIBRARY.has(short)) {
      excluded.push({ file, tag: 'library', reason: '工具库（清单/标签读取方），不是测试' });
      continue;
    }
    const nonGate = nonGateFor(file);
    if (nonGate) {
      excluded.push({ file, tag: nonGate.tag, reason: nonGate.reason });
      continue;
    }
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const header = readHeader(text);
    const domain = domainOf(file, text, header);
    const isolated = isolationOf(file, text, header);
    const timeout = timeoutOf(file, header);
    tests.push({
      file,
      domain,
      tags: ['gate'],
      ...(isolated ? { isolated } : {}),
      ...(timeout ? { timeoutSec: timeout.sec, timeoutReason: timeout.reason } : {}),
      fast: fastOf(text, header, Boolean(isolated)),
      asserts: countAsserts(text),
    });
  }
  for (const file of EXTRA_GATES) {
    if (!fs.existsSync(path.join(ROOT, file))) throw new Error(`EXTRA_GATES 里的文件不存在：${file}`);
    if (tests.some((entry) => entry.file === file)) continue;
    if (excluded.some((entry) => entry.file === file)) continue;
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const header = readHeader(text);
    const isolated = isolationOf(file, text, header);
    const timeout = timeoutOf(file, header);
    tests.push({
      file,
      domain: domainOf(file, text, header),
      tags: ['gate'],
      ...(isolated ? { isolated } : {}),
      ...(timeout ? { timeoutSec: timeout.sec, timeoutReason: timeout.reason } : {}),
      fast: false,
      asserts: countAsserts(text),
    });
  }
  tests.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  excluded.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const domainCounts = {};
  for (const id of AREA_IDS) domainCounts[id] = 0;
  for (const entry of tests) for (const id of new Set(entry.domain)) domainCounts[id] += 1;
  return {
    $comment: '生成物：改测试文件头或 scripts/gen-test-manifest.mjs 的规则后重跑；不要手改。门禁：scripts/test-gate-manifest.mjs。',
    version: 1,
    generator: 'scripts/gen-test-manifest.mjs',
    rules: {
      scan: SCAN_DIRS,
      skip: [...SKIP_DIR_NAMES],
      library: [...LIBRARY],
      extraGates: EXTRA_GATES,
      isolated: ISOLATION_RULES.map((rule) => ({ id: rule.id, reason: rule.reason })),
      fastExcludes: FAST_EXCLUDES.map((rule) => ({ id: rule.id, reason: rule.reason })),
    },
    counts: {
      gate: tests.length,
      asserts: tests.reduce((sum, entry) => sum + entry.asserts, 0),
      isolated: tests.filter((entry) => entry.isolated).length,
      fast: tests.filter((entry) => entry.fast).length,
      excluded: excluded.length,
    },
    domains: domainCounts,
    tests,
    excluded,
  };
}

export function renderManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function main() {
  const args = process.argv.slice(2);
  let manifest;
  try {
    manifest = buildManifest();
  } catch (error) {
    console.error(`❌ gen-test-manifest：${error.message}`);
    process.exit(1);
  }
  const text = renderManifest(manifest);

  if (args.includes('--report')) {
    const { counts, domains } = manifest;
    console.log(`扫描目录：${SCAN_DIRS.join('、')}（排除 legacy / node_modules / ${[...LIBRARY].join(' / ')}）`);
    console.log(`gate ${counts.gate} 条（断言 ${counts.asserts}）、excluded ${counts.excluded} 条、isolated ${counts.isolated} 条、fast ${counts.fast} 条`);
    for (const [id, count] of Object.entries(domains)) console.log(`  ${id.padEnd(16)} ${count}`);
    const tags = {};
    for (const entry of manifest.excluded) tags[entry.tag] = (tags[entry.tag] ?? 0) + 1;
    console.log(`excluded 按标签：${Object.entries(tags).map(([tag, count]) => `${tag} ${count}`).join(' / ')}`);
    return;
  }

  if (args.includes('--check')) {
    if (!fs.existsSync(MANIFEST_FILE)) {
      console.error(`❌ ${MANIFEST_REL} 不存在（跑 node scripts/gen-test-manifest.mjs 生成）`);
      process.exit(1);
    }
    const current = fs.readFileSync(MANIFEST_FILE, 'utf8');
    if (current === text) {
      console.log(`✅ ${MANIFEST_REL} 与扫描结果一致（${manifest.counts.gate} 条 gate，断言 ${manifest.counts.asserts}）`);
      return;
    }
    console.error(`❌ ${MANIFEST_REL} 与扫描结果不一致（跑 node scripts/gen-test-manifest.mjs 重生成）：`);
    const a = current.split('\n');
    const b = text.split('\n');
    let shown = 0;
    for (let index = 0; index < Math.max(a.length, b.length) && shown < 12; index += 1) {
      if (a[index] !== b[index]) {
        console.error(`   - ${index + 1}: 清单「${a[index] ?? ''}」←→ 实测「${b[index] ?? ''}」`);
        shown += 1;
      }
    }
    process.exit(1);
  }

  fs.writeFileSync(MANIFEST_FILE, text);
  console.log(`✅ 已生成 ${MANIFEST_REL}（${Buffer.byteLength(text)} B：gate ${manifest.counts.gate} 条、断言 ${manifest.counts.asserts}、` +
    `isolated ${manifest.counts.isolated}、fast ${manifest.counts.fast}、excluded ${manifest.counts.excluded}）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
