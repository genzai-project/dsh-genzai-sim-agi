#!/usr/bin/env node
/**
 * test-doc-single-truth.mjs —— 稳定层文档「不写会变的数字」门禁（P61-R4）。
 *
 * 为什么：版本号 / 门禁条数 / 文件行数这三类数字最会漂（R1 审计 A3/A4/A20：一个「644」在 10 篇文档里
 * 出现 22 次，`1.19.0` 在 12 篇里出现 35 次）。规矩改成：**数字只写 `docs/PROJECT-STATE.md`**，
 * 稳定层文档只写「见 PROJECT-STATE.md」。
 *
 * 扫谁（稳定规范层，`docs/STANDARDS.md` §6 第一行）：
 *   `AGENTS.md`、`CONTEXT-MAP`、`STANDARDS`、`ARCHITECTURE`、`FILE-MAP`、`SUBSYSTEMS`、`SECURITY`、
 *   `UI-GEN3-DESIGN`、`TOOL-NAMING`、`DATA-*`、`docs/README.md`（索引）。
 * 不扫（白名单）：`CHANGELOG`、`ROUNDS`、`DECISIONS`、`VERSIONS`、`ACCEPTANCE`、`RELEASE`、`PROJECT-STATE`、
 *   `cases/`、`archive/`、`COMPATIBILITY`（兼容矩阵的内容就是版本号）、`GENZAI-SETTINGS`（设定全集，历史段落多）。
 *
 * 三条规则：
 *   R1 版本号：`1.x.y` 一律不许出现（要写就写「当前版本见 PROJECT-STATE.md」）。
 *   R2 门禁条数：`门禁/gate` 附近出现 `N 条`（例：「门禁 646 条」「gate 共 646 条」）。
 *   R3 行数：千位以上数字 + 「行」（例「6,151 行」「1,266 行」）；个位数/两位数行的描述不受限。
 *
 * 只读：不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const STABLE_FILES = Object.freeze([
  'AGENTS.md',
  'docs/README.md',
  'docs/CONTEXT-MAP.md',
  'docs/STANDARDS.md',
  'docs/ROLE-RUNTIME.md',
  'docs/ARCHITECTURE.md',
  'docs/FILE-MAP.md',
  'docs/SUBSYSTEMS.md',
  'docs/SECURITY.md',
  'docs/UI-GEN3-DESIGN.md',
  'docs/TOOL-NAMING.md',
  'docs/TOOL-SURFACE.md',
]);
const STABLE_GLOBS = Object.freeze(['docs/DATA-']);

const RULES = Object.freeze([
  {
    id: 'version',
    pattern: /\b1\.\d+\.\d+\b/g,
    label: '写了具体版本号（改成「当前版本见 PROJECT-STATE.md」）',
  },
  {
    id: 'gate-count',
    pattern: /(?:门禁|gate)[^\n]{0,16}?\d[\d,]*\s*条|\d[\d,]*\s*条[^\n]{0,8}?(?:门禁|gate)/g,
    label: '写了门禁条数（改成「条数见 PROJECT-STATE.md」）',
  },
  {
    id: 'line-count',
    pattern: /(?:\d{1,3}(?:,\d{3})+|\d{4,})\s*行/g,
    label: '写了文件行数（改成「行数见 PROJECT-STATE.md」）',
  },
]);

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const files = [];
for (const rel of STABLE_FILES) files.push(rel);
for (const entry of fs.readdirSync(path.join(ROOT, 'docs'))) {
  if (!entry.endsWith('.md')) continue;
  if (STABLE_GLOBS.some((prefix) => `docs/${entry}`.startsWith(prefix))) files.push(`docs/${entry}`);
}

// 反向保护：清单里的文件必须真的在（改名了要同步本门禁，否则会静默不扫）。
for (const rel of files) ok(fs.existsSync(path.join(ROOT, rel)), `扫描目标存在：${rel}`);

const hits = [];
for (const rel of files) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) continue;
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line) continue;
    for (const rule of RULES) {
      rule.pattern.lastIndex = 0;
      const match = rule.pattern.exec(line);
      if (!match) continue;
      hits.push({ file: rel, line: index + 1, rule: rule.id, text: match[0].trim(), label: rule.label, source: line.trim().slice(0, 160) });
    }
  }
}

ok(hits.length === 0, `稳定层文档没有写死的版本/门禁数/行数（${files.length} 篇）`,
  hits.length ? `\n${hits.slice(0, 40).map((hit) => `   - ${hit.file}:${hit.line} [${hit.rule}] 「${hit.text}」 ${hit.label}\n     ${hit.source}`).join('\n')}` : '');

// 阳性用例：规则写错但永远绿是更糟的失败。
const probe = [
  { file: 'probe.md', text: '当前版本 1.19.0' },
  { file: 'probe.md', text: '全量门禁 646 条' },
  { file: 'probe.md', text: '`src/bridge.js` 6,151 行' },
];
for (const item of probe) {
  const caught = RULES.some((rule) => { rule.pattern.lastIndex = 0; return new RegExp(rule.pattern.source).test(item.text); });
  ok(caught, `阳性用例：能抓到「${item.text}」`);
}
const clean = '全量门禁的条数见 `PROJECT-STATE.md`；主循环 3 行代码就能看出退化。'.split('\n');
const cleanHit = clean.some((line) => RULES.some((rule) => { rule.pattern.lastIndex = 0; return new RegExp(rule.pattern.source).test(line); }));
ok(!cleanHit, '阴性用例：引用 PROJECT-STATE / 两位数的「行」不误报');

if (failures) { console.error(`\n❌ test-doc-single-truth 失败 ${failures} 项`); process.exit(1); }
console.log(`\n✅ test-doc-single-truth 通过（${files.length} 篇稳定层文档，0 处写死数字）`);
