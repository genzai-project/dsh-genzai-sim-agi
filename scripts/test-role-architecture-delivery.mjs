#!/usr/bin/env node
// @domain main,docs
// @slow 两次调用本机 python/Pillow 把 PNG 渲染到系统临时目录做幂等对比（约 4–8 秒；不写仓库/data、不连宿主）
/**
 * test-role-architecture-delivery.mjs —— P74-S10 R31 架构交付自动检查。
 *
 * 钉住（断言只增不减）：
 *   1. 交付齐全：docs/architecture/P74-role-runtime.{mmd,svg,png} + docs/ROLE-RUNTIME-RELATIONS.md；
 *      Mermaid/SVG/关系表与生成器对当前注册表的输出逐字节一致（幂等、防手改漂移）。
 *   2. 覆盖：事件 48 / 记忆 13 行 + 13 读者 / 工具能力 43（P76-S2 新增 chat.home.capability）/ 提示词 4 层 + 6 面 + 永不省 / 页面 10 / 状态 10
 *      等注册表条目在 Mermaid、关系表（逐小节表格行集合相等）、图布局文本里一个不少；多出注册表外条目/重复也红。
 *   3. 负例（证明不是只检查文件存在）：注册表新增一条而图/表没重生成 → 失败；Mermaid 少一个事件 id → 失败；
 *      关系表少一个记忆行/删一行工具 → 失败；布局少一个工具/页面 id → 失败；关系表多一行/重复一行 → 失败；
 *      注册表新增后重新生成 → 通过（证明派生而非写死）。
 *   4. SVG/PNG 是真图：SVG XML 可解析、根属性/viewBox 一致、宽度 ≥1600、文本图元完整；PNG 签名/IHDR/IEND/IDAT
 *      与尺寸（=布局 =SVG，宽 3200）；截断/伪造头部/宽度不足/占位 SVG 的负例必须被抓到。
 *   5. 幂等：同一注册表两次生成文本逐字节一致；CLI `--out-dir` 两次生成四个文件（含 PNG）SHA-256 完全一致，且与 docs 中交付一致。
 *   6. 生成器引用的守门代码/测试证据路径全部存在；新门禁已登记进 scripts/tests.manifest.json（gate）。
 *
 * 只读仓库与注册表；仅写系统临时目录 genzai-role-arch-test-*（结束即删）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ROOT, ARTIFACTS, CANVAS_MIN_WIDTH, CANVAS_WIDTH, STATE_IDS, INVARIANTS, REGISTRY_FACTS,
  generateTextArtifacts, buildLayout, buildMermaid, buildRelations, buildLayout as rebuildLayout,
  nodeSpecs, laneSpecs, validateDelivery, parseRelationTables, expectedTableIds, expectedCoverageIds,
  inspectPng, checkSvg, missingEvidencePaths, renderSvg,
} from './gen-role-architecture.mjs';

let failures = 0;
let passed = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label}${extra ? ' ' + extra : ''}`); }
};
const eq = (got, want, label) => ok(got === want, label, `(got ${JSON.stringify(got).slice(0, 120)}, want ${JSON.stringify(want).slice(0, 120)})`);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readBuf = (rel) => fs.readFileSync(path.join(ROOT, rel));
const HERE = path.dirname(fileURLToPath(import.meta.url));
const GENERATOR = path.join(HERE, 'gen-role-architecture.mjs');

const fresh = generateTextArtifacts(REGISTRY_FACTS);

/* ── 1. 交付存在与一致 ─────────────────────────────────────────────── */
ok(fs.existsSync(path.join(ROOT, ARTIFACTS.mermaid)), 'Mermaid 源存在：' + ARTIFACTS.mermaid);
ok(fs.existsSync(path.join(ROOT, ARTIFACTS.svg)), 'SVG 存在：' + ARTIFACTS.svg);
ok(fs.existsSync(path.join(ROOT, ARTIFACTS.png)), 'PNG 存在：' + ARTIFACTS.png);
ok(fs.existsSync(path.join(ROOT, ARTIFACTS.relations)), '关系表存在：' + ARTIFACTS.relations);
const diskMermaid = readText(ARTIFACTS.mermaid);
const diskSvg = readText(ARTIFACTS.svg);
const diskRelations = readText(ARTIFACTS.relations);
const diskPng = readBuf(ARTIFACTS.png);

eq(diskMermaid, fresh.mermaid, 'Mermaid 源与生成器对当前注册表的输出逐字节一致（幂等、未被手改）');
eq(diskSvg, fresh.svg, 'SVG 与生成器对当前注册表的输出逐字节一致');
eq(diskRelations, fresh.relations, '关系表与生成器对当前注册表的输出逐字节一致');
ok(diskMermaid.startsWith('%%') && diskMermaid.includes('flowchart TB'), 'Mermaid 源是可读的 flowchart 文本');
ok((diskMermaid.match(/^\s{2}subgraph /gm) || []).length >= 6, 'Mermaid 用 subgraph 清晰分组（≥6 组）');
ok((diskMermaid.match(/-->|/g) || []).length >= 60, 'Mermaid 带标签的连线充足（≥60 条）');

/* ── 2. 注册表覆盖：Mermaid / 关系表 / 布局 ───────────────────────────── */
const tables = parseRelationTables(diskRelations);
const expectedTables = expectedTableIds(REGISTRY_FACTS);
for (const [key, ids] of Object.entries(expectedTables)) {
  const rows = tables[key] || [];
  const idset = new Set(ids);
  const rowset = new Set(rows);
  eq(rowset.size, rows.length, `关系表 §${key} 无重复行`);
  eq(rows.length, ids.length, `关系表 §${key} 行数 = 注册表条目数（${ids.length}）`);
  ok(ids.every((id) => rowset.has(id)), `关系表 §${key} 覆盖注册表全部 id（漏一个即失败）`);
  ok([...rowset].every((id) => idset.has(id)), `关系表 §${key} 不含注册表外条目`);
}
  // P80-S6：事件目录 +1（subsystem.game.event）→ 49。
  eq(expectedTables.events.length, 49, '事件目录 49 项（注册表，P80-S6 加游戏事件）');
eq(expectedTables['memory-classes'].length, 13, '记忆分类 13 行（注册表）');
eq(expectedTables['memory-readers'].length, 13, '记忆读者 13 个（注册表）');
// P76-S2：tool-catalog 新增 chat.home.capability（home_capability 统一能力入口）→ 42→43。
  eq(expectedTables.tools.length, 44, '工具能力 44 项（注册表，P80-S6 加 home.game）');
eq(expectedTables['prompt-layers'].length, 4, '提示词层 4 层（注册表）');
  eq(expectedTables['prompt-surfaces'].length, 7, '提示词面 7 面（注册表，P80-S6 加 game）');
  eq(expectedTables.pages.length, 11, '页面 11 个（ROLE_SURFACES 注册表，P80-S6 加游戏页）');
eq(expectedTables.state.length, STATE_IDS.length, '状态 10 个（STATE_IDS）');
eq(expectedTables.invariants.length, INVARIANTS.length, '横切铁律行数 = INVARIANTS');
  ok(REGISTRY_FACTS.events.length === 49 && REGISTRY_FACTS.memoryClasses.length === 13 && REGISTRY_FACTS.toolCapabilities.length === 44,
  '注册表事实与 deliverable 口径一致（event-catalog/memory-policy/tool-catalog 实际导出）');

const coverage = expectedCoverageIds(REGISTRY_FACTS);
for (const [key, ids] of Object.entries(coverage)) {
  const missingMermaid = ids.filter((id) => !fresh.mermaid.includes(id));
  ok(missingMermaid.length === 0, `Mermaid 覆盖 ${key} 类全部注册表 id（${ids.length} 个）`, missingMermaid.slice(0, 5).join(','));
  const textOf = (n) => [n.title, ...(n.lines || []), ...(n.titleLines || []), ...(n.bodyLines || [])].join('\n');
  const missingLayout = ids.filter((id) => !fresh.layout.nodes.some((n) => textOf(n).includes(id)));
  ok(missingLayout.length === 0, `图布局覆盖 ${key} 类全部注册表 id（${ids.length} 个）`, missingLayout.slice(0, 5).join(','));
}
const specIds = Object.keys(nodeSpecs(REGISTRY_FACTS)).sort();
const usedIds = laneSpecs(REGISTRY_FACTS).flatMap((l) => (l.rows ? l.rows.flat() : l.nodes)).sort();
eq(JSON.stringify(specIds), JSON.stringify(usedIds), '每个节点内容都被泳道布局使用，无孤儿/无漏排');

/* ── 3. SVG / PNG：真图与尺寸 ────────────────────────────────────────── */
const pngInfo = inspectPng(diskPng);
ok(pngInfo.ok, `PNG 可解析（签名/IHDR/IDAT/IEND）：${pngInfo.width}x${pngInfo.height}，${diskPng.length} B`, (pngInfo.problems || []).join('；'));
eq(pngInfo.width, CANVAS_WIDTH, 'PNG 宽 = 画布宽 3200（≥1600 保证文字可读）');
eq(pngInfo.width, fresh.layout.width, 'PNG 宽 = 布局宽');
eq(pngInfo.height, fresh.layout.height, 'PNG 高 = 布局高');
ok(pngInfo.width >= CANVAS_MIN_WIDTH && CANVAS_MIN_WIDTH === 1600, 'PNG 宽度门槛 ≥1600');
ok(diskPng.length > 200000, `PNG 体积像真图（${diskPng.length} B > 200 KB）`);
ok(fresh.svg.startsWith('<?xml') && fresh.svg.includes('<svg ') && fresh.svg.includes('</svg>'), 'SVG 是带 XML 声明的完整文档');
const svgProblems = checkSvg(diskSvg, fresh.layout);
ok(svgProblems.length === 0, 'SVG 根属性/viewBox/尺寸/文本图元与布局一致', svgProblems.join('；'));
ok((diskSvg.match(/<rect\b/g) || []).length > 60 && (diskSvg.match(/<text\b/g) || []).length > 150, 'SVG 含足量 rect/text 图元（不是占位）');
ok((diskSvg.match(/<polyline\b/g) || []).length >= 5 && (diskSvg.match(/<polygon\b/g) || []).length >= 5, 'SVG 含连线与箭头图元');
eq((diskSvg.match(/<text\b/g) || []).length, fresh.layout.primitives.filter((p) => p.type === 'text').length, 'SVG 文本图元数 = 布局文本图元数');
eq((diskSvg.match(/<rect\b/g) || []).length, fresh.layout.primitives.filter((p) => p.type === 'rect').length, 'SVG 矩形图元数 = 布局矩形图元数');
ok(fresh.layout.primitives.some((p) => p.type === 'text' && p.text.includes('wechat.send.typingDraft')) || fresh.layout.nodes.some((n) => n.title.includes('wechat.send.typingDraft')),
  '图中包含 R30 草稿占位（默认关）状态卡');
ok(fresh.layout.nodes.some((n) => n.id === 'rt_life') && fresh.layout.nodes.some((n) => n.id === 'rt_mem') && fresh.layout.nodes.some((n) => n.id === 'ev_legacy'),
  '图中包含生命总闸/记忆围栏/旧事件源等关键节点');

// 伪图/坏 PNG 必须被抓到
ok(!inspectPng(Buffer.from('not a png at all '.repeat(20))).ok, '伪 PNG（文本）被判不可解析');
const truncatedPng = diskPng.subarray(0, 80);
ok(!inspectPng(truncatedPng).ok, '截断 PNG（<IHDR/IEND 之外）被判不可解析');
const tinyPng = Buffer.from(diskPng);
tinyPng.writeUInt32BE(800, 16);
ok(!inspectPng(tinyPng).ok, '宽度不足 1600 的 PNG 被判不合格');
const placeholderSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200" viewBox="0 0 1600 1200"><rect width="1600" height="1200" fill="#fff"/></svg>';
ok(checkSvg(placeholderSvg, fresh.layout).length > 0, '占位 SVG（无文本/尺寸不符）被判不合格');

/* ── 4. 负例：新增注册表条目/图或表漏条目/多条目 → 必须失败 ─────────────── */
const v0 = validateDelivery(REGISTRY_FACTS, {
  mermaid: diskMermaid, relations: diskRelations, layout: fresh.layout, svg: diskSvg, png: diskPng,
});
ok(v0.length === 0, '当前交付 validateDelivery 通过（0 问题）', v0.slice(0, 5).join('；'));

// 4a. 注册表新增事件（未重生成）：图/表/布局都应报漏登记
const addedEvent = { ...REGISTRY_FACTS.events[0], id: 'test.unregistered.event', label: '未登记的测试事件', note: '', promptTag: '' };
const factsWithNewEvent = { ...REGISTRY_FACTS, events: [...REGISTRY_FACTS.events, addedEvent] };
const vAdd = validateDelivery(factsWithNewEvent, { mermaid: diskMermaid, relations: diskRelations, layout: fresh.layout });
ok(vAdd.some((p) => p.includes('关系表漏登记：events / test.unregistered.event')), '负例：注册表新增事件未重生成 → 关系表漏登记被抓到');
ok(vAdd.some((p) => p.includes('Mermaid 漏掉注册表条目：events / test.unregistered.event')), '负例：注册表新增事件未重生成 → Mermaid 漏条目被抓到');
ok(vAdd.some((p) => p.includes('图布局漏掉注册表条目：events / test.unregistered.event')), '负例：注册表新增事件未重生成 → 图布局漏条目被抓到');
// 重新生成后应覆盖并通过（派生而非写死）
const regenWithNew = generateTextArtifacts(factsWithNewEvent);
ok(regenWithNew.relations.includes('`test.unregistered.event`') && regenWithNew.mermaid.includes('test.unregistered.event') && regenWithNew.layout.nodes.some((n) => (n.lines || []).join('\n').includes('test.unregistered.event')),
  '负例：注册表新增事件后重新生成 → Mermaid/关系表/布局自动出现新 id');
const vRegen = validateDelivery(factsWithNewEvent, { mermaid: regenWithNew.mermaid, relations: regenWithNew.relations, layout: regenWithNew.layout });
eq(vRegen.length, 0, '负例：注册表新增事件 + 重新生成 → 校验通过（证明非硬编码）');

// 4b. 注册表新增工具能力（未重生成）
const addedTool = { ...REGISTRY_FACTS.toolCapabilities[0], id: 'test.unregistered.tool', label: '未登记工具', tools: ['mcp__genzai__test_only'] };
const factsWithNewTool = { ...REGISTRY_FACTS, toolCapabilities: [...REGISTRY_FACTS.toolCapabilities, addedTool] };
const vAddTool = validateDelivery(factsWithNewTool, { mermaid: diskMermaid, relations: diskRelations, layout: fresh.layout });
ok(vAddTool.some((p) => p.includes('关系表漏登记：tools / test.unregistered.tool')), '负例：注册表新增工具能力未重生成 → 关系表漏登记被抓到');
ok(vAddTool.some((p) => p.includes('Mermaid 漏掉注册表条目：tools / test.unregistered.tool')), '负例：注册表新增工具能力未重生成 → Mermaid 漏条目被抓到');
ok(vAddTool.some((p) => p.includes('图布局漏掉注册表条目：tools / test.unregistered.tool')), '负例：注册表新增工具能力未重生成 → 图布局漏条目被抓到');

// 4c. 图/表被删条目（注册表没变）
const mermaidNoEvent = diskMermaid.replaceAll('owner.console', 'owner_removed');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: mermaidNoEvent, relations: diskRelations, layout: fresh.layout }).some((p) => p.includes('Mermaid 漏掉注册表条目：events / owner.console')),
  '负例：Mermaid 少一个事件 id → 被抓到');
const mermaidNoLayer = diskMermaid.replaceAll('daily-manual', 'removed_layer');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: mermaidNoLayer, relations: diskRelations, layout: fresh.layout }).some((p) => p.includes('Mermaid 漏掉注册表条目：prompts / daily-manual')),
  '负例：Mermaid 少一个提示词层 id → 被抓到');
const relationsNoMemory = diskRelations.split('\n').filter((line) => !line.includes('`vacuum.secrets`')).join('\n');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: relationsNoMemory, layout: fresh.layout }).some((p) => p.includes('关系表漏登记：memory-classes / vacuum.secrets')),
  '负例：关系表删掉一行记忆分类 → 被抓到');
const relationsNoTool = diskRelations.split('\n').filter((line) => !line.startsWith('| `chat.qq.voice`')).join('\n');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: relationsNoTool, layout: fresh.layout }).some((p) => p.includes('关系表漏登记：tools / chat.qq.voice')),
  '负例：关系表删掉一行工具能力 → 被抓到');
const relationsNoPage = diskRelations.split('\n').filter((line) => !line.startsWith('| `mobile-room`')).join('\n');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: relationsNoPage, layout: fresh.layout }).some((p) => p.includes('关系表漏登记：pages / mobile-room')),
  '负例：关系表删掉一行页面 → 被抓到');
const relationsStale = diskRelations.replace('### tools · 工具能力与可见面\n', '### tools · 工具能力与可见面\n| `test.stale.tool` | 幽灵工具 | x | x | x | x |\n');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: relationsStale, layout: fresh.layout }).some((p) => p.includes('关系表多出注册表外条目：tools / test.stale.tool')),
  '负例：关系表多出一行注册表外工具 → 被抓到');
const relationsDup = diskRelations.replace('### memory-readers · 记忆读者（13 个）\n', '### memory-readers · 记忆读者（13 个）\n| `main` | 重复行 | main | 内部 | x | x | x |\n');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: relationsDup, layout: fresh.layout }).some((p) => p.includes('关系表重复条目：memory-readers / main')),
  '负例：关系表重复一行读者 → 被抓到');

// 4d. 图布局被删条目 / 尺寸不对
const scrubNodeText = (id) => {
  const strip = (s) => String(s).replaceAll(id, 'x');
  return { ...fresh.layout, nodes: fresh.layout.nodes.map((n) => ({ ...n, title: strip(n.title), lines: (n.lines || []).map(strip), titleLines: (n.titleLines || []).map(strip), bodyLines: (n.bodyLines || []).map(strip) })) };
};
const layoutNoTool = scrubNodeText('chat.qq.voice');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: diskRelations, layout: layoutNoTool }).some((p) => p.includes('图布局漏掉注册表条目：tools / chat.qq.voice')),
  '负例：图布局少一个工具能力 id → 被抓到');
const layoutNoPage = scrubNodeText('mobile-room');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: diskRelations, layout: layoutNoPage }).some((p) => p.includes('图布局漏掉注册表条目：pages / mobile-room')),
  '负例：图布局少一个页面 id → 被抓到');
const layoutNoState = scrubNodeText('work-ledger.json');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: diskRelations, layout: layoutNoState }).some((p) => p.includes('图布局漏掉注册表条目：state / work-ledger.json')),
  '负例：图布局少一个状态 id → 被抓到');
const layoutBadWidth = { ...fresh.layout, width: 800 };
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: diskRelations, layout: layoutBadWidth }).some((p) => p.includes('布局宽度')), '负例：布局宽度 <1600 → 被抓到');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: diskMermaid, relations: diskRelations, layout: fresh.layout, svg: '<svg width="10" height="10"></svg>', png: Buffer.from('x') }).length >= 2,
  '负例：伪 SVG + 伪 PNG → 都被抓到');
ok(validateDelivery(REGISTRY_FACTS, { mermaid: 'flowchart TB', relations: 'empty', layout: { nodes: [], primitives: [] } }).length >= 3,
  '负例：空 Mermaid/空关系表/空布局 → 被判不合格');

/* ── 5. 证据路径与门禁登记 ───────────────────────────────────────────── */
const missingEvidence = missingEvidencePaths(ROOT);
ok(missingEvidence.length === 0, '生成器引用的守门代码/测试/文档证据路径全部存在', missingEvidence.join(','));
const manifest = JSON.parse(readText('scripts/tests.manifest.json'));
const me = manifest.tests.find((t) => t.file === 'scripts/test-role-architecture-delivery.mjs');
ok(!!me, '新门禁已登记进 scripts/tests.manifest.json');
ok(!!me && Array.isArray(me.tags) && me.tags.includes('gate'), '新门禁 tags 含 gate');
ok(!!me && Array.isArray(me.domain) && me.domain.includes('docs'), '新门禁 domain 含 docs');
ok((manifest.counts?.gate || 0) >= 783, 'manifest gate 计数已包含新门禁（由 gen-test-manifest 生成）');
ok(diskRelations.includes('docs/architecture/P74-role-runtime.mmd') || diskRelations.includes('architecture/P74-role-runtime.mmd'), '关系表指向 Mermaid/SVG/PNG 交付');

/* ── 6. 幂等：纯函数两次 + CLI 两次生成四个文件（含 PNG）────────────────── */
const freshAgain = generateTextArtifacts(REGISTRY_FACTS);
eq(freshAgain.mermaid, fresh.mermaid, '幂等：Mermaid 两次生成一致');
eq(freshAgain.relations, fresh.relations, '幂等：关系表两次生成一致');
eq(freshAgain.svg, fresh.svg, '幂等：SVG 两次生成一致');
eq(JSON.stringify(freshAgain.layout), JSON.stringify(fresh.layout), '幂等：布局两次生成一致');
eq(JSON.stringify(rebuildLayout(REGISTRY_FACTS)), JSON.stringify(buildLayout(REGISTRY_FACTS)), '幂等：buildLayout 纯函数两次一致');
eq(buildMermaid(REGISTRY_FACTS), fresh.mermaid, '幂等：buildMermaid 独立调用一致');
eq(buildRelations(REGISTRY_FACTS), fresh.relations, '幂等：buildRelations 独立调用一致');
eq(renderSvg(fresh.layout), fresh.svg, '幂等：renderSvg 独立调用一致');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-role-arch-test-'));
let cliOk = false;
try {
  if (!tempRoot.toLowerCase().startsWith(os.tmpdir().toLowerCase()) || !path.basename(tempRoot).startsWith('genzai-role-arch-test-')) {
    throw new Error('临时目录越界：' + tempRoot);
  }
  const dirs = [path.join(tempRoot, 'a'), path.join(tempRoot, 'b')].map((d) => { fs.mkdirSync(d, { recursive: true }); return d; });
  for (const dir of dirs) {
    execFileSync(process.execPath, [GENERATOR, '--out-dir', dir], { cwd: ROOT, stdio: 'pipe', encoding: 'utf8', timeout: 120000 });
  }
  const names = {
    mermaid: path.basename(ARTIFACTS.mermaid), svg: path.basename(ARTIFACTS.svg),
    png: path.basename(ARTIFACTS.png), relations: path.basename(ARTIFACTS.relations),
  };
  for (const [key, name] of Object.entries(names)) {
    const a = fs.readFileSync(path.join(dirs[0], name));
    const b = fs.readFileSync(path.join(dirs[1], name));
    eq(sha(a), sha(b), `幂等 CLI：两次 --out-dir 的 ${key} 逐字节一致（${name}）`);
    const onDisk = key === 'png' ? diskPng : Buffer.from(readText(ARTIFACTS[key]), 'utf8');
    eq(sha(a), sha(onDisk), `幂等 CLI：--out-dir 的 ${key} 与 docs 交付逐字节一致`);
  }
  const pngA = inspectPng(fs.readFileSync(path.join(dirs[0], names.png)));
  ok(pngA.ok && pngA.width === CANVAS_WIDTH && pngA.height === fresh.layout.height, '幂等 CLI：重渲染的 PNG 可解析且尺寸一致');
  // --check 在临时产物上同样通过（不依赖仓库 docs 的 mtime）
  const checkOut = execFileSync(process.execPath, [GENERATOR, '--check', '--out-dir', dirs[0]], { cwd: ROOT, stdio: 'pipe', encoding: 'utf8', timeout: 60000 });
  ok(checkOut.includes('架构交付校验通过'), 'CLI --check --out-dir 通过（覆盖/尺寸/一致性）');
  cliOk = true;
} catch (error) {
  console.error('❌ 幂等 CLI 失败：' + (error && error.message ? error.message : String(error)));
  if (error && error.stderr) console.error(String(error.stderr).slice(0, 600));
  failures += 1;
} finally {
  if (fs.existsSync(tempRoot)) {
    if (path.basename(tempRoot).startsWith('genzai-role-arch-test-') && tempRoot.toLowerCase().startsWith(os.tmpdir().toLowerCase())) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}
ok(cliOk, '幂等/重渲染整段完成（临时目录已清理）');

if (failures) {
  console.error(`\n❌ test-role-architecture-delivery 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-role-architecture-delivery 通过：${passed} 项断言`);
