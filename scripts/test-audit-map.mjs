// 区域表门禁：`test-audit.mjs --area` 的规则必须与 gate 清单对得上。
//
// 为什么需要：区域表是「改一处该跑哪几条」的索引。规则写错、区域写空、清单里改名，
// 都会让 --area 悄悄少跑测试而不报错——那比不筛还危险。
// P61-R5 起清单由 `scripts/tests.manifest.json` 自动发现，区域有两层：
//   1. `audit-test-map.mjs` 的正则（文件名推导，仍是数据源）；
//   2. 测试文件头的 `// @domain`（优先，用于正则推不出来的 47 条）。
// 本门禁钉：区域定义合法、每个区域至少命中 1 条、manifest 域与正则/声明一致、
// docs 区含文档三件套、计数接口自洽。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AREAS, AREA_IDS, areasFor, resolveAreaIds } from './audit-test-map.mjs';
import { MANIFEST_FILE, MANIFEST_REL, countAsserts } from './gen-test-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

// 1) 清单来自 manifest（与 test-test-tags 同一份数据）。
ok(fs.existsSync(MANIFEST_FILE), `存在 ${MANIFEST_REL}`);
if (!fs.existsSync(MANIFEST_FILE)) { console.error('\n1 项失败'); process.exit(1); }
const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
const gateTests = (manifest.tests ?? []).map((entry) => entry.file);
ok(gateTests.length > 200, `gate 清单非空（${gateTests.length} 条）`);

// 2) 区域定义本身合法。
ok(AREAS.length >= 10, `区域数量合理（${AREAS.length} 个）`);
const ids = AREAS.map((area) => area.id);
ok(new Set(ids).size === ids.length, '区域 id 唯一', ids.join('、'));
for (const area of AREAS) {
  ok(/^[a-z][a-z0-9-]*$/.test(area.id), `${area.id} 的 id 合法`);
  ok(typeof area.label === 'string' && area.label.trim().length >= 2, `${area.id} 有中文说明`);
  ok(area.pattern instanceof RegExp, `${area.id} 的 pattern 是正则`);
  ok(area.pattern instanceof RegExp && !area.pattern.flags.includes('g'), `${area.id} 的 pattern 不带 g 标志`);
}

// 3) 每个区域至少命中 1 条（以 manifest 的 domain 为准）。
const meta = new Map(manifest.tests.map((entry) => [entry.file, entry]));
const domainCounts = {};
for (const id of AREA_IDS) domainCounts[id] = 0;
for (const entry of manifest.tests) for (const id of new Set(entry.domain ?? [])) domainCounts[id] += 1;
for (const area of AREAS) {
  ok((domainCounts[area.id] ?? 0) > 0, `${area.id} 至少命中 1 条测试`, `${domainCounts[area.id] ?? 0} 条`);
}

// 4) 没写 `@domain` 的条目，manifest 域必须等于正则推导（保证区域表仍是可用数据源）。
const headerRe = /^\s*\/\/\s*@domain\s+(.+)$/m;
const mismatched = [];
for (const entry of manifest.tests) {
  const head = fs.readFileSync(path.join(ROOT, entry.file), 'utf8').split(/\r?\n/).slice(0, 12).join('\n');
  if (headerRe.test(head)) continue;
  const derived = areasFor(entry.file);
  if (JSON.stringify(derived) !== JSON.stringify(entry.domain)) {
    mismatched.push(`${entry.file}：manifest ${JSON.stringify(entry.domain)} vs 正则 ${JSON.stringify(derived)}`);
  }
}
ok(mismatched.length === 0, '未声明 @domain 的条目与区域正则一致', mismatched.slice(0, 5).join('；'));

// 5) docs 区域必须覆盖文档轮的固定三件套 + 三个门禁基建。
const docsArea = AREAS.find((area) => area.id === 'docs');
ok(Boolean(docsArea), '存在 docs 区域');
for (const required of [
  'test-terminology.mjs',
  'test-prompt-spec.mjs',
  'test-release-manifest.mjs',
  'test-tags.mjs',
  'test-audit-map.mjs',
  'test-gate-manifest.mjs',
  'test-assert-baseline.mjs',
]) {
  const hit = docsArea ? areasFor(required).includes('docs') : false;
  ok(hit, `docs 区域包含 ${required}`);
}

// 6) domain 都非空且合法；other 应为 0（P61-R5 把 R1-A19 的 57 条补了域名）。
const badDomain = manifest.tests.filter((entry) => !Array.isArray(entry.domain) || !entry.domain.length
  || entry.domain.some((id) => !AREA_IDS.includes(id)));
ok(badDomain.length === 0, '每条 gate 的 domain 非空且合法', badDomain.slice(0, 5).map((entry) => entry.file).join('、'));
const other = manifest.tests.filter((entry) => !(entry.domain ?? []).length).length;
ok(other === 0, `没有落 other 的 gate（A19 口径缺口关闭；当前 ${other} 条）`);

// 7) 计数接口与逐条判定一致（--areas 显示的数字不能骗人）。
const recomputed = {};
for (const area of AREAS) recomputed[area.id] = 0;
for (const entry of manifest.tests) for (const id of entry.domain) recomputed[id] += 1;
ok(JSON.stringify(domainCounts) === JSON.stringify(recomputed), 'domainCounts 与逐条判定一致');
ok(domainCounts && Object.keys(domainCounts).length === AREAS.length, '每个区域都有计数键');

// 8) --area 取值：已知 id / other / all 通过，未知 id 进 unknown。
const good = resolveAreaIds([...AREA_IDS, 'other', 'all']);
ok(good.ids.size === AREA_IDS.length + 2 && good.unknown.length === 0, '--area 接受全部合法取值');
const bad = resolveAreaIds(['不存在的区域']);
ok(bad.unknown.length === 1 && bad.ids.size === 0, '--area 把未知区域记进 unknown');

// 9) 自登记：本门禁自己也要落在 docs 区域，否则说明规则漏了 -map。
ok(areasFor('test-audit-map.mjs').includes('docs'), 'test-audit-map.mjs 自身归属 docs 区域');
ok(areasFor('test-test-tags.mjs').includes('docs'), 'test-test-tags.mjs 归属 docs 区域');

const assigned = manifest.tests.filter((entry) => (entry.domain ?? []).length > 0).length;
const covered = Math.floor((assigned / Math.max(manifest.tests.length, 1)) * 100);
console.log(`\n区域覆盖：${assigned}/${manifest.tests.length} 条已归类（${covered}%），other ${other} 条未归类`);
if (mismatched.length && mismatched.length <= 40) console.log(`不一致：${mismatched.join('、')}`);

// 10) 断言口径：manifest 里每条 asserts 与当前文件静态计数一致（防止清单陈旧）。
const drift = manifest.tests.find((entry) => entry.asserts !== countAsserts(fs.readFileSync(path.join(ROOT, entry.file), 'utf8')));
ok(!drift, 'manifest 的 asserts 与当前文件一致', drift?.file ?? '');

if (failures) {
  console.error(`\n❌ test-audit-map 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-audit-map 通过');
