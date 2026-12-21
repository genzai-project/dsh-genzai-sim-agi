// 门禁：每个测试必须恰好是 gate / live / manual 之一，且 gate 必须在清单里。
//
// 为什么需要：2026-11-11 诊断发现 18 个测试不在 test-audit 清单里，既不被跑、也不被
// 标成 live/manual，时间一长没人知道它们是「故意不跑」还是「忘了登记」。
// P61-R5 起清单是 `scripts/tests.manifest.json`（自动发现），本门禁把「清单」和「标签」钉在一起：
// gate 必须进门禁，live/manual 必须有理由且不进门禁；插件目录的非 gate 条目用完整路径登记。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NON_GATE_TAGS, TAG_VALUES, tagFor } from './test-tags.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const MANIFEST_FILE = path.join(SCRIPTS, 'tests.manifest.json');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

// 1) 标签值合法、每个非 gate 条目有理由、文件存在（支持插件完整路径）。
const LIBRARY = new Set(['test-audit.mjs', 'test-tags.mjs']);
for (const [name, entry] of Object.entries(NON_GATE_TAGS)) {
  const target = name.includes('/') ? path.join(ROOT, name) : path.join(SCRIPTS, name);
  ok(TAG_VALUES.includes(entry?.tag), `${name} 的 tag 合法`, String(entry?.tag));
  ok(entry?.tag === 'live' || entry?.tag === 'manual', `${name} 的非 gate 标签只能是 live/manual`);
  ok(typeof entry?.reason === 'string' && entry.reason.trim().length >= 4, `${name} 必须有分类理由`);
  ok(fs.existsSync(target), `${name} 文件存在`);
}

// 2) gate 清单来自 manifest（自动发现，不再解析数组）。
ok(fs.existsSync(MANIFEST_FILE), '存在 scripts/tests.manifest.json');
if (!fs.existsSync(MANIFEST_FILE)) { console.error('\n1 项失败'); process.exit(1); }
const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
const gateFiles = (manifest.tests ?? []).map((entry) => entry.file);
ok(gateFiles.length > 200, `manifest gate 清单非空（${gateFiles.length} 项）`);
const gateRoot = new Set(gateFiles
  .filter((entry) => entry.startsWith('scripts/') && !entry.slice('scripts/'.length).includes('/'))
  .map((entry) => entry.slice('scripts/'.length)));

// 3) gate 清单里不能有 live/manual（短名查；插件目录的短名与根目录同名时只按完整路径区分）。
const misclassified = [...gateRoot].filter((name) => tagFor(name) !== 'gate');
ok(misclassified.length === 0, 'audit 清单里没有 live/manual 测试', misclassified.slice(0, 8).join('、'));

// 4) 每个 root test-*.mjs 都必须有归属（gate 在 manifest / 非 gate 在标签表）。
const rootTests = fs.readdirSync(SCRIPTS)
  .filter((name) => name.startsWith('test-') && name.endsWith('.mjs') && !LIBRARY.has(name));
const orphans = rootTests.filter((name) => tagFor(name) === 'gate' && !gateRoot.has(name));
ok(orphans.length === 0, '没有未登记的 gate 孤儿测试', orphans.slice(0, 10).join('、'));
const nonGateButInAudit = rootTests.filter((name) => tagFor(name) !== 'gate' && gateRoot.has(name));
ok(nonGateButInAudit.length === 0, '没有 live/manual 测试混进 gate 清单', nonGateButInAudit.join('、'));

// 5) 非 gate 表里不能有已不存在的旧测试（上面 1 已查；这里再对插件路径点名）。
const missing = Object.keys(NON_GATE_TAGS).filter((name) => !fs.existsSync(name.includes('/') ? path.join(ROOT, name) : path.join(SCRIPTS, name)));
ok(missing.length === 0, '非 gate 表里没有指向不存在文件的条目', missing.join('、'));

// 6) 统计（便于 case 与交接）。
const counts = { gate: 0, live: 0, manual: 0 };
for (const name of rootTests) counts[tagFor(name)] += 1;
const pluginNonGate = Object.keys(NON_GATE_TAGS).filter((name) => name.includes('/')).length;
console.log(`\ntest tags: gate ${gateFiles.length}（manifest）/ root 文件 ${rootTests.length}；非 gate ${Object.keys(NON_GATE_TAGS).length} 条` +
  `（插件 ${pluginNonGate} 条）`);
console.log(`非 gate：${Object.entries(NON_GATE_TAGS).map(([name, entry]) => `${name}=${entry.tag}`).join(', ')}`);

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n✅ test tags 门禁通过');
