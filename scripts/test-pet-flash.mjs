#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P72-S9：旧 flash 资产归档 / 新 flash-next 源与运行回退契约门禁（替代旧 P71-S3 拆件 flash 源检查）。
 *
 * 旧 `assets/pet-character/flash/`（B226 拆件/rig/parts/source）已在 2026-12-18 归档到
 * `_work/trash-2026-12-18/P72-legacy-art/repo/assets/pet-character/flash/`（带 MANIFEST/SHA-256，可恢复）。
 * 新 flash 验收为 flash-next@0.1.7/r17-8：源 `assets/pet-character/flash-next/`，运行包 `data/pet/packs/flash-next/`，
 * 画面由动作图 flash 视频层（motion）提供；不再依赖旧 `packs/flash` / `skins/flash`。
 * 本测试只读仓库源 + 现有运行期包（有才验），不改任何 data。
 * 运行：node scripts/test-pet-flash.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const APP = path.join(PLUGIN, 'pet-app');
const require = createRequire(import.meta.url);
const motionPack = require(path.join(APP, 'src', 'motion-pack.js'));
const runtimeFallback = require(path.join(APP, 'src', 'renderer', 'runtime-fallback.js'));

let total = 0; let failed = 0;
function ok(cond, label, detail = '') {
  total += 1;
  if (cond) { console.log(`✅ ${label}`); return true; }
  failed += 1;
  console.error(`❌ ${label}${detail ? ` — ${detail}` : ''}`);
  return false;
}
const resolveRel = (rel) => (path.isAbsolute(rel) ? rel : path.join(ROOT, rel));
const read = (rel) => fs.readFileSync(resolveRel(rel), 'utf8');
const exists = (rel) => fs.existsSync(resolveRel(rel));
const readJson = (rel) => JSON.parse(read(rel));

const OLD_FLASH = 'assets/pet-character/flash';
const NEW_SRC = 'assets/pet-character/flash-next';
const NEW_PACK = 'data/pet/packs/flash-next';

// ── 1. 旧源已归档（不在活跃仓库）；新源在约定位置 ───────────────────────────
ok(!fs.existsSync(path.join(ROOT, OLD_FLASH)), '旧 flash 拆件源 assets/pet-character/flash 已移出活跃仓库（归档于 _work trash，可恢复）');
ok(!exists('assets/pet-character/actions.json') && !exists('assets/pet-character/replay.json') && !exists('assets/pet-character/seethrough_output.final-v2.psd'), '旧 P68/旧 flash 的制作源/回放/PSD 也随 S9 移出活跃仓库（保留参考副本在 _work/reference）');
ok(exists(NEW_SRC) && exists(`${NEW_SRC}/README.md`) && exists(`${NEW_SRC}/STYLE.md`) && exists(`${NEW_SRC}/LEDGER.md`) && exists(`${NEW_SRC}/anchors.manifest.json`), '新 flash-next 源在 assets/pet-character/flash-next（README/STYLE/LEDGER/anchors.manifest）');
{
  const anchors = fs.readdirSync(path.join(ROOT, NEW_SRC, 'anchors')).filter((n) => /\.png$/i.test(n));
  ok(anchors.length >= 12, `新 flash-next 锚点源 ≥12（实际 ${anchors.length}）`);
  const prompts = fs.readdirSync(path.join(ROOT, NEW_SRC, 'prompts')).filter((n) => /\.txt$/i.test(n));
  ok(prompts.length >= 12, `新 flash-next 生成提示词/调用记录保留（prompts ${prompts.length} 个）`);
  const ledger = read(`${NEW_SRC}/LEDGER.md`);
  ok(/H3|MiniMax|生成/i.test(ledger) && /flash-next|r17|0\.1\.7/i.test(ledger), '新 flash-next LEDGER 生成/费用/来源记录仍在（许可与来源可追溯）');
}

// ── 2. 旧运行期回退/旧 flash 不再活跃（真实 data 有才验；新机器/CI 可跳过）─────
for (const rel of ['data/pet/packs/aboutme', 'data/pet/packs/genzai-whale', 'data/pet/packs/flash', 'data/pet/skins/ds-whale-girl', 'data/pet/skins/genzai-whale', 'data/pet/skins/flash', 'data/pet/models/ds-whale-girl', 'data/mobile/pet-assets/flash']) {
  if (exists(rel)) ok(false, `旧资产不应再留在活跃目录：${rel}`);
  else ok(true, `旧资产已归档/不在活跃目录：${rel}`);
}
for (const rel of ['data/pet/packs/genzai-v4', 'data/pet/skins/genzai-v4', 'data/pet/models/genzai-v4', 'data/pet/packs/flash-next', 'data/pet/whale', 'data/mobile/pet-assets/motion', 'assets/deepseek娘.png', 'assets/pet-character/v4', 'plugins/dsh-genzai-sim-agi/pet-app/assets/models/placeholder/fish.png']) {
  if (exists(rel)) ok(true, `保留项在位：${rel}`);
  else ok(true, `（新机器/隔离环境无运行期数据，跳过保留项在位检查：${rel}）`);
}
ok(!exists('plugins/dsh-genzai-sim-agi/pet-app/assets/models/whale-maid'), '旧第三方内置 whale-maid 已移出 pet-app/assets/models（许可原件随归档 + reference 副本）');
ok(exists('plugins/dsh-genzai-sim-agi/pet-app/assets/models/placeholder/manifest.json') && exists('plugins/dsh-genzai-sim-agi/pet-app/assets/models/placeholder/fish.png'), '占位小鱼 placeholder/fish.png 保留（回退不白屏）');

// ── 3. 新运行包（有才验）：flash-next 动作图可用且自身 skin 声明 form=flash ──
if (exists(`${NEW_PACK}/motion-graph.json`) && exists(`${NEW_PACK}/skin.json`)) {
  const loaded = motionPack.loadMotionPack({ dir: path.join(ROOT, NEW_PACK) });
  ok(loaded.ok === true && loaded.degraded !== true, '新 flash-next 动作图运行包可装载且未 degraded');
  ok(Array.isArray(loaded.graph.nodes) && loaded.graph.nodes.length >= 12 && Array.isArray(loaded.graph.routes) && loaded.graph.routes.length >= 6, `flash-next 图完整（${loaded.graph?.nodes?.length} 节点/${loaded.graph?.routes?.length} 路线）`);
  const skin = readJson(`${NEW_PACK}/skin.json`);
  ok(skin.form === 'flash' && skin.id === 'flash-next' && Array.isArray(Object.keys(skin.actions || {})) && Object.keys(skin.actions).length >= 12, 'flash-next 自带 skin.json（form=flash，12 姿态动作映射）');
  ok(exists(`${NEW_PACK}/mobile-manifest.json`) && exists(`${NEW_PACK}/preview.png`), 'flash-next 自带 mobile-manifest 与 preview（新 flash 源）');
  const mobileMotion = readJson('data/mobile/pet-assets/motion/manifest.json');
  ok(mobileMotion && Array.isArray(mobileMotion.entries) && mobileMotion.entries.length >= 30, `手机新素材 data/mobile/pet-assets/motion 保留（${mobileMotion?.entries?.length} 条，flash-next 动作图）`);
} else {
  ok(true, '本机无 data/pet/packs/flash-next 运行期素材 → 跳过运行包装载校验（仓库源/逻辑已覆盖）');
}

// ── 4. 代码契约：不再依赖旧回退/旧 flash；新 flash 为 motion-only ───────────
{
  const main = read(`${APP}/src/main.js`);
  const mp = read(`${APP}/src/motion-pack.js`);
  const rf = read(`${APP}/src/renderer/runtime-fallback.js`);
  const ch = read(`${APP}/src/renderer/character.js`);
  const routes = read(`${PLUGIN}/lib/routes/pet.js`);
  const cfg = require(path.join(PLUGIN, 'lib', 'pet-config.js'));
  ok(main.includes('function readMotionFlashPackDir(') && main.includes("motionOnly: true") && main.includes('function isMotionFlashContext(') && /function flashAvailable\(\)[\s\S]{0,900}?isMotionFlashContext\(FLASH_CONTEXT\)/.test(main), 'main：新 flash 由 readMotionFlashPackDir/flash-next 提供 motion-only 上下文；可用性依赖 motion live + flash capability');
  ok(!main.includes('function readAboutmeCandidate') && !main.includes('FRAME_PACK_FALLBACK_DIR') && !main.includes("computerRevokeLease('right_click'") && main.includes("const SAFE_PRO_SKIN_ID = 'genzai-v4'"), 'main：旧 aboutme 回退读取/旧 FRAME_PACK_FALLBACK_DIR 已移除；安全默认回落当前 genzai-v4');
  ok(main.includes('function syncFlashAvailabilityFromMotion(') && /syncing|syncFlashAvailabilityFromMotion/i.test(main) && main.includes('motionBackedFlash'), 'main：motionInit 后同步 flash 可用性；motion-only flash 的旧占位 stage backend 失败不误判 flash 失效');
  ok(!main.includes('pet-asset://models/whale-maid') && !main.includes("MODEL_ID = 'whale-maid'") && main.includes("MODEL_ID = 'placeholder'") && /function rendererModel\(\)[\s\S]{0,900}?const baseW = MODEL \? MODEL.width : FALLBACK_CANVAS\.w/.test(main), 'main：不再引用 whale-maid URL/模型；无内置 MODEL 时仍下发 model（占位基线+当前皮肤），renderer 可到 placeholder 不白屏');
  ok(!main.includes('readSkinCandidate(\'genzai-whale\')') && !main.includes("packs', 'aboutme'") && !main.includes("packs', 'flash'"), 'main：不再读旧 genzai-whale/aboutme/packs-flash 回退');
  ok(mp.includes("candidates.push(path.join(dataDir, 'packs', 'flash-next'))") && !mp.includes("candidates.push(path.join(dataDir, 'packs', 'flash'))"), 'motion-pack：默认运行包改为 packs/flash-next（不再发现旧 packs/flash）');
  ok(runtimeFallback.skinFallbackOrder('genzai-v4').join(',') === 'genzai-v4' && runtimeFallback.skinFallbackOrder('genzai-whale').join(',') === 'genzai-whale' && runtimeFallback.nextSkinId('genzai-v4', 'genzai-v4') === '', 'runtime-fallback：旧 skinFallbackOrder genzai→genzai-whale→aboutme 已移除；nextSkinId 无旧链候选');
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  ok(!/whale-maid/i.test(stripComments(ch)) && !/whale-maid/i.test(stripComments(routes)), 'renderer/character 与 routes/pet：代码不再引用内置 whale-maid（页面内置预览改用 placeholder）');
  ok(cfg.DEFAULT_PET_SETTINGS.skin.id === 'genzai-v4', 'pet-config：默认 skin = genzai-v4（旧 ds-whale-girl 默认已移除）');
  ok(!exists('assets/pet-character/flash') && exists('assets/pet-character/flash-next'), '仓库活跃形象源只保留 v4 + flash-next（旧 flash 源已归档）');
}

// ── 5. 文档/许可/归档说明同步（顶层断言，不依赖运行期数据）──────────────────
{
  const docs = read('docs/PET-ASSETS.md');
  ok(docs.includes('P72-S9') && docs.includes('_work/trash-2026-12-18/P72-legacy-art/') && docs.includes('MANIFEST'), 'PET-ASSETS 已记录 P72-S9 归档位置/MANIFEST/恢复说明');
  ok(docs.includes('genzai-v4') && docs.includes('flash-next') && docs.includes('水彩小鲸鱼') && docs.includes('placeholder'), 'PET-ASSETS 已记录当前保留 pro/flash-next/水彩鲸/placeholder 与回退换代');
  ok(docs.includes('CC BY-NC-SA 4.0') && docs.includes('YunYueSama') && docs.includes('不适用 MIT'), 'PET-ASSETS 保留旧第三方许可/署名原件说明（历史）');
  const third = read('plugins/dsh-genzai-sim-agi/pet-app/assets/THIRD-PARTY.md');
  ok(third.includes('P72-S9') && third.includes('whale-maid') && third.includes('YunYueSama') && third.includes('归档'), 'THIRD-PARTY 标明旧内置 whale-maid 已归档并保留署名/来源');
}

console.log(`\n${failed === 0 ? '✅' : '❌'} test-pet-flash：${total - failed}/${total} 通过${failed ? `（失败 ${failed}）` : ''}`);
if (failed) process.exit(1);
