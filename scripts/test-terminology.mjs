// 术语门禁：当前 UI / 宿主 / 用户可见工具提示 / 当前文档不得回流旧称。
// 历史路径 ~/.dsh/surfcore、/dsh-surfcore 是数据/接口名，扫描器会放行。
import fs from 'node:fs';
import { scanTerminology, scanTerminologyFiles, TERMINOLOGY_RULES } from './scan-terminology.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const hits = scanTerminology({ roots: ['plugins/dsh-genzai-sim-agi/src-ui'] });
ok(hits.length === 0, 'src-ui 没有旧称', hits.slice(0, 8).map((h) => `${h.file}:${h.line} ${h.label}`).join('；'));

// 插件宿主代码（含路由）也不许在用户可见文案/注释里回潮旧说法。
const libHits = scanTerminology({
  roots: ['plugins/dsh-genzai-sim-agi/lib', 'plugins/dsh-genzai-sim-agi/lib/routes'],
  extensions: ['.js'],
});
ok(libHits.length === 0, '插件 lib 没有旧称',
  libHits.slice(0, 8).map((h) => `${h.file}:${h.line} ${h.label}`).join('；'));

// 用户可见工具提示同样受约束（报错 hint 会直接打到用户眼前）。
const toolHits = scanTerminology({
  roots: ['plugins/dsh-genzai-sim-agi/tools/commands'],
  extensions: ['.mjs', '.js'],
});
ok(toolHits.length === 0, 'tools/commands 没有旧称',
  toolHits.slice(0, 8).map((h) => `${h.file}:${h.line} ${h.label}`).join('；'));

// 当前文档也要干净；历史 cases/archive 只加“历史记录”说明，允许保留旧词。
const docHits = scanTerminology({
  roots: ['docs', 'README.md', 'plugins/dsh-genzai-sim-agi/README.md'],
  extensions: ['.md'],
}).filter((hit) => {
  const rel = String(hit.file ?? '').replace(/\\/g, '/');
  // 计划书是工作文档，允许引用旧术语来说明“要清理什么”；用户可见文档仍受约束。
  if (/^docs\/P\d+-PLAN\.md$/.test(rel)) return false;
  return !/^docs\/(cases|archive)\//.test(rel) && rel !== 'docs/PROJECT-BOUNDARIES.md';
});
ok(docHits.length === 0, '当前文档没有旧称',
  docHits.slice(0, 8).map((h) => `${h.file}:${h.line} ${h.label}`).join('；'));

// 阳性用例：扫描器必须真的能抓到，避免“规则写错但永远绿”。
const probe = scanTerminologyFiles([
  { file: 'probe.js', text: 'const label = "概览";\nconst p = "目的机制";\nconst s = "SurfCore";\nconst a = "前代";\nconst b = "本代";\nconst e = "ExtensionsTab";\nconst n = \'["extensions", "扩展"]\';' },
]);
ok(probe.some((h) => h.term === 'overview'), '阳性用例：能抓到“概览”');
ok(probe.some((h) => h.term === 'purpose'), '阳性用例：能抓到“目的机制”');
ok(probe.some((h) => h.term === 'surfcore'), '阳性用例：能抓到“SurfCore”');
ok(probe.some((h) => h.term === 'predecessor'), '阳性用例：能抓到旧代际叫法');
ok(probe.some((h) => h.term === 'generation'), '阳性用例：能抓到“本代”');
ok(probe.some((h) => h.term === 'extensions'), '阳性用例：能抓到旧扩展页/装载器标识');
ok(probe.some((h) => h.term === 'oldlabels'), '阳性用例：能抓到技能组旧显示名导航三元组');

// 历史路径必须放行（否则每个真实路径都会被误报）。
const allowed = scanTerminologyFiles([
  { file: 'probe.js', text: 'const dir = "~/.dsh/surfcore"; const api = "/dsh-surfcore/api";' },
]);
ok(allowed.length === 0, '历史路径/接口名不误报');

// 正常中文不能被误伤：“当前代码/本代码”不是项目代际词。
const normal = scanTerminologyFiles([
  { file: 'probe.js', text: 'const a = "当前代码"; const b = "本代码";' },
]);
ok(normal.length === 0, '“当前代码/本代码”不误报');
// P76-S8：正常名词不能被新规则误伤（扩展能力/视频生成/音乐理解不是旧页名）。
const renamed = scanTerminologyFiles([
  { file: 'probe.js', text: 'const a = "扩展能力"; const b = "视频生成"; const c = "音乐理解"; const d = ["video", "观影"];' },
]);
ok(renamed.length === 0, '“扩展能力/视频生成/音乐理解/新显示名”不误报');

// 术语表 ↔ 规则表一一对应（P61-R3）：STANDARDS §1 的「门禁 id」列就是规则表本身。
// 目的：加一条旧称规则必须同时在表里登记一行；表里写了 id 却不给规则也会红。
const standards = fs.readFileSync(new URL('../docs/STANDARDS.md', import.meta.url), 'utf8');
const sectionStart = standards.indexOf('## 1. ');
const nextHeading = standards.indexOf('\n## ', sectionStart + 4);
const glossary = standards.slice(sectionStart, nextHeading < 0 ? standards.length : nextHeading);
const ruleIds = TERMINOLOGY_RULES.map((rule) => rule.id);
for (const id of ruleIds) {
  ok(glossary.includes(`\`${id}\``), `术语表登记了门禁规则 ${id}`);
}
const listedIds = [...new Set([...glossary.matchAll(/`([a-z]{4,15})`/g)].map((m) => m[1]))];
const unknownIds = listedIds.filter((id) => !ruleIds.includes(id));
ok(unknownIds.length === 0, '术语表里的门禁 id 都能找到规则', unknownIds.join('、'));

if (failures) {
  console.error(`\n❌ test-terminology 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-terminology 通过');
