#!/usr/bin/env node
/**
 * test-gate-manifest.mjs —— 门禁清单基建门禁（P61-R5）。
 *
 * 钉住「自动发现」本身，防止清单变成第二份手写表：
 *   1. `scripts/tests.manifest.json` 与扫描结果逐字节一致（重跑生成器不能有 diff）；
 *   2. 每个 gate 的 `file` 存在、唯一、`domain` 非空且都是合法区域 id、`tags` 只有 gate；
 *   3. `isolated` 必须有非空理由（并行互撞的唯一防线，没理由等于没隔离）；
 *   4. `excluded` 每条都有理由、标签合法、不跟 gate 重叠；
 *   5. 扫描到的每个 `test-*.mjs` 要么是 gate、要么在 excluded（不许悄悄漏掉）；
 *   6. 计数与逐条统计一致；`check-doc-claims.mjs` 这种旧入口仍在 gate 里；
 *   7. 每个区域至少命中一条，且 manifest 的 asserts 与当前文件静态计数一致。
 *
 * 只读：不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AREA_IDS, AREAS } from './audit-test-map.mjs';
import { buildManifest, MANIFEST_FILE, MANIFEST_REL, ROOT, countAsserts } from './gen-test-manifest.mjs';

let failures = 0;
const fail = (label, extra = '') => { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); };
const ok = (cond, label, extra = '') => { if (cond) console.log(`✅ ${label}`); else fail(label, extra); };

ok(fs.existsSync(MANIFEST_FILE), `存在 ${MANIFEST_REL}`);
if (!fs.existsSync(MANIFEST_FILE)) { console.error('\n1 项失败'); process.exit(1); }

const text = fs.readFileSync(MANIFEST_FILE, 'utf8');
let manifest;
try { manifest = JSON.parse(text); } catch (error) {
  console.error(`❌ ${MANIFEST_REL} 不是合法 JSON：${error.message}`);
  process.exit(1);
}
ok(manifest.version === 1, 'manifest 版本是 1');
ok(manifest.generator === 'scripts/gen-test-manifest.mjs', 'manifest 写明生成器');

// 1) 与扫描结果一致（逐字节；生成器是纯函数，避免「JSON 手改过」）
let fresh;
try { fresh = buildManifest(); } catch (error) {
  console.error(`❌ 重扫失败：${error.message}`);
  process.exit(1);
}
ok(text === `${JSON.stringify(fresh, null, 2)}\n`, 'manifest 与扫描结果逐字节一致（不是手改的）',
  text === `${JSON.stringify(fresh, null, 2)}\n` ? '' : '跑 node scripts/gen-test-manifest.mjs 重生成');

// 2) gate 条目（逐条聚合，失败才逐条打印）
const tests = Array.isArray(manifest.tests) ? manifest.tests : [];
const files = new Set();
const domainSet = new Set(AREA_IDS);
const problems = [];
for (const entry of tests) {
  const label = entry.file ?? '(缺 file)';
  if (typeof entry.file !== 'string' || !entry.file.length) problems.push(`${label}: 缺 file`);
  else {
    if (files.has(entry.file)) problems.push(`${label}: 重复`);
    files.add(entry.file);
    if (!fs.existsSync(path.join(ROOT, entry.file))) problems.push(`${label}: 文件不存在`);
  }
  if (!Array.isArray(entry.domain) || !entry.domain.length) problems.push(`${label}: domain 为空`);
  const badDomain = (entry.domain ?? []).filter((id) => !domainSet.has(id));
  if (badDomain.length) problems.push(`${label}: 未知 domain ${badDomain.join('、')}`);
  if (JSON.stringify(entry.tags) !== '["gate"]') problems.push(`${label}: tags 不是 ["gate"]`);
  if (!Number.isInteger(entry.asserts) || entry.asserts < 0) problems.push(`${label}: asserts 非法`);
  if (entry.isolated && !(typeof entry.isolated.reason === 'string' && entry.isolated.reason.trim().length >= 4)) {
    problems.push(`${label}: isolated 缺理由`);
  }
  if (entry.isolated && entry.fast) problems.push(`${label}: 同时 isolated 与 fast`);
  // 逐条超时（文件头 `// @timeout <秒> <理由>`）：只许「离线也超过 90s」的门禁自己申请，必须带理由。
  if (entry.timeoutSec !== undefined) {
    const sec = entry.timeoutSec;
    if (!Number.isInteger(sec) || sec < 30 || sec > 600) problems.push(`${label}: timeoutSec 要在 30–600 之间（${sec}）`);
    else if (sec <= 90) problems.push(`${label}: timeoutSec ${sec}s 没有比默认 90s 更宽，别声明`);
    if (!(typeof entry.timeoutReason === 'string' && entry.timeoutReason.trim().length >= 8)) {
      problems.push(`${label}: timeoutSec 缺理由（文件头 // @timeout <秒> <理由>）`);
    }
  } else if (entry.timeoutReason !== undefined) {
    problems.push(`${label}: 只写了 timeoutReason 没有 timeoutSec`);
  }
}
ok(problems.length === 0, `每条 gate 的字段合法（${tests.length} 条）`, problems.slice(0, 8).join('；'));
for (const problem of problems.slice(0, 20)) console.error(`   - ${problem}`);

// 3) excluded 条目
const excluded = Array.isArray(manifest.excluded) ? manifest.excluded : [];
const excludedFiles = new Set();
const allowedTags = new Set(['live', 'manual', 'library']);
const excludedProblems = [];
for (const entry of excluded) {
  if (typeof entry.file !== 'string' || !entry.file.length) { excludedProblems.push('有条目缺 file'); continue; }
  if (excludedFiles.has(entry.file)) excludedProblems.push(`${entry.file}: 重复`);
  excludedFiles.add(entry.file);
  if (files.has(entry.file)) excludedProblems.push(`${entry.file}: 同时是 gate`);
  if (!allowedTags.has(entry.tag)) excludedProblems.push(`${entry.file}: 标签 ${entry.tag} 非法`);
  if (!(typeof entry.reason === 'string' && entry.reason.trim().length >= 4)) excludedProblems.push(`${entry.file}: 缺理由`);
  if (!fs.existsSync(path.join(ROOT, entry.file))) excludedProblems.push(`${entry.file}: 文件不存在`);
}
ok(excludedProblems.length === 0, `每条 excluded 都有理由且合法（${excluded.length} 条）`, excludedProblems.slice(0, 8).join('；'));
for (const problem of excludedProblems.slice(0, 20)) console.error(`   - ${problem}`);

// 4) 扫描结果没有第三条路
ok(tests.length + excluded.length === fresh.tests.length + fresh.excluded.length, 'gate + excluded 覆盖全部扫描文件');

// 5) 计数一致
const asserts = tests.reduce((sum, entry) => sum + (entry.asserts ?? 0), 0);
ok(manifest.counts?.gate === tests.length, 'counts.gate 与条目数一致', `${manifest.counts?.gate} vs ${tests.length}`);
ok(manifest.counts?.asserts === asserts, 'counts.asserts 与逐条相加一致', `${manifest.counts?.asserts} vs ${asserts}`);
ok(manifest.counts?.excluded === excluded.length, 'counts.excluded 与条目数一致');
ok(manifest.counts?.isolated === tests.filter((entry) => entry.isolated).length, 'counts.isolated 与逐条一致');
ok(manifest.counts?.fast === tests.filter((entry) => entry.fast).length, 'counts.fast 与逐条一致');

// 6) 旧入口不能丢
ok(tests.some((entry) => entry.file === 'scripts/check-doc-claims.mjs'), 'check-doc-claims.mjs 仍在 gate 清单');

// 7) 每个区域至少有一条 gate（否则 `--area` 是个空壳）
const domainCounts = {};
for (const id of AREA_IDS) domainCounts[id] = 0;
for (const entry of tests) for (const id of new Set(entry.domain ?? [])) domainCounts[id] += 1;
const emptyAreas = AREAS.filter((area) => !domainCounts[area.id]);
ok(emptyAreas.length === 0, '每个区域至少命中 1 条 gate', emptyAreas.map((area) => area.id).join('、'));

// 8) 断言口径与生成器自洽（防止两套正则漂移）
const drift = tests.find((entry) => entry.asserts !== countAsserts(fs.readFileSync(path.join(ROOT, entry.file), 'utf8')));
ok(!drift, '每条 asserts 与当前文件静态计数一致', drift?.file ?? '');

const isolated = tests.filter((entry) => entry.isolated).length;
const fast = tests.filter((entry) => entry.fast).length;
console.log(`\nmanifest：gate ${tests.length} 条（断言 ${asserts}）、isolated ${isolated}、fast ${fast}、excluded ${excluded.length} 条`);
if (failures) { console.error(`\n❌ test-gate-manifest 失败 ${failures} 项`); process.exit(1); }
console.log('\n✅ test-gate-manifest 通过');
