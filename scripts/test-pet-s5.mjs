/**
 * P71-S5 真 gate：形态管理器（pro/flash/whale）· 分形态大小/窗口 · 鲸鱼全屏停靠 · 2D 飞行（R18–R21）
 *
 * 纯逻辑为主（form-manager.js / form-geometry.js / whale-renderer.js 纯函数 / host normalize），
 * 加少量静态接线断言（main/character/menu/host），不启动 Electron、不依赖运行期 data/pet（有才验）。
 * 运行：node scripts/test-pet-s5.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const PET_APP = path.join(PLUGIN, 'pet-app');
const formManager = require(path.join(PET_APP, 'src', 'form-manager.js'));
const formGeometry = require(path.join(PET_APP, 'src', 'form-geometry.js'));
const whaleRender = require(path.join(PET_APP, 'src', 'renderer', 'engine', 'whale-renderer.js'));
const mainJs = fs.readFileSync(path.join(PET_APP, 'src', 'main.js'), 'utf8');
const characterJs = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'character.js'), 'utf8');
const menuJs = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'menu.js'), 'utf8');
const frameEngineJs = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'frame-engine.js'), 'utf8');
const live2dEngineJs = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'engine', 'live2d-engine.js'), 'utf8');
const hybridEngineJs = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'engine', 'hybrid-engine.js'), 'utf8');
const whaleJs = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'engine', 'whale-renderer.js'), 'utf8');
const petConfigJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-config.js'), 'utf8');
const petBrainJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-brain.js'), 'utf8');
const petApiJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-api.js'), 'utf8');
const routesPetJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'pet.js'), 'utf8');
const menuCore = require(path.join(PET_APP, 'src', 'renderer', 'menu-core.js'));

let total = 0;
let failed = 0;
const failures = [];
function ok(cond, label, detail = '') {
  total += 1;
  if (cond) return true;
  failed += 1;
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  return false;
}
function eq(actual, expected, label) {
  ok(actual === expected, label, actual === expected ? '' : `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function near(actual, expected, eps, label) {
  ok(Math.abs(Number(actual) - Number(expected)) <= eps, label, `期望 ${expected}±${eps}，实际 ${actual}`);
}

// ── 屏幕 fixture（Electron displays 形状：bounds/workArea/scaleFactor/primary）──
const DISPLAY_PRIMARY = {
  id: '1', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  scaleFactor: 1, primary: true,
};
const DISPLAY_LEFT = {
  id: '2', bounds: { x: -1280, y: -200, width: 1280, height: 1024 }, workArea: { x: -1280, y: -200, width: 1280, height: 984 },
  scaleFactor: 1.5, primary: false,
};
const DISPLAY_SMALL = {
  id: '3', bounds: { x: 1920, y: 0, width: 800, height: 600 }, workArea: { x: 1920, y: 0, width: 800, height: 560 },
  scaleFactor: 1.25, primary: false,
};
const DISPLAYS = [DISPLAY_PRIMARY, DISPLAY_LEFT, DISPLAY_SMALL];

console.log('## 1. R18 形态规则（pro/flash/whale）');
{
  eq(formManager.normalizeForm('pro'), 'pro', 'normalizeForm(pro)');
  eq(formManager.normalizeForm('FLASH'), 'flash', 'normalizeForm 大小写归一');
  eq(formManager.normalizeForm('whale'), 'whale', 'normalizeForm(whale)');
  eq(formManager.normalizeForm('human'), '', 'normalizeForm(human) → 空（旧 state 值不是形态）');
  eq(formManager.normalizeForm('evil'), '', 'normalizeForm 非法 → 空');
  eq(formManager.eventTarget('idle'), 'pro', '安静待机 → pro');
  eq(formManager.eventTarget('pat'), 'pro', '被摸 → pro');
  eq(formManager.eventTarget('poke'), 'pro', '被戳 → pro');
  eq(formManager.eventTarget('drag'), 'pro', '被拖 → pro');
  eq(formManager.eventTarget('chat'), 'pro', '普通聊天 → pro');
  eq(formManager.eventTarget('task'), 'flash', '指令任务 → flash');
  eq(formManager.eventTarget('instruction'), 'flash', '主循环指令 → flash');
  eq(formManager.eventTarget('autonomy'), 'flash', '自主生活 → flash');
  eq(formManager.eventTarget('complexMove'), 'flash', '复杂桌面移动 → flash');
  eq(formManager.eventTarget('complex-move'), 'flash', 'complex-move 连字符归一');
  eq(formManager.eventTarget('fly'), 'keep', '单步 fly → 保持当前（pro 可用）');
  eq(formManager.eventTarget('fly-hover'), 'keep', '单步 fly-hover → 保持');
  eq(formManager.eventTarget('chain'), 'chain', '动作链 → 链 form 决定');
  eq(formManager.eventTarget('complete'), 'return', '完成 → returnTo');
  eq(formManager.eventTarget('nonsense'), '', '未知事件 → 空');

  // flash 可用：安静→pro；任务→flash；链按 form；完成回 pro。
  const sAvail = { current: 'pro', flashAvailable: true };
  eq(formManager.resolveFormRequest(sAvail, 'idle').form, 'pro', 'pro 安静保持 pro');
  const toFlash = formManager.resolveFormRequest(sAvail, 'task');
  eq(toFlash.form, 'flash', '任务 → flash');
  eq(toFlash.decision, 'switch', '任务触发切换');
  const flashChain = formManager.resolveFormRequest(sAvail, 'chain', { chainForm: 'flash' });
  eq(flashChain.form, 'flash', 'flash 链 → flash');
  const proChain = formManager.resolveFormRequest({ current: 'flash', flashAvailable: true }, 'chain', { chainForm: 'pro' });
  eq(proChain.form, 'pro', 'pro 链（当前 flash）→ pro');
  const back = formManager.resolveFormRequest({ current: 'flash', flashAvailable: true }, 'return', { returnTo: 'pro' });
  eq(back.form, 'pro', 'returnTo pro → pro');
  eq(back.decision, 'switch', 'flash→pro 是切换');
  const retFlash = formManager.resolveFormRequest({ current: 'pro', flashAvailable: true }, 'return', { returnTo: 'flash' });
  eq(retFlash.form, 'flash', 'returnTo flash（可用）→ flash');
  eq(formManager.resolveFormRequest({ current: 'flash', flashAvailable: true }, 'complete', {}).form, 'pro', 'complete 缺省 → pro');
  const keep = formManager.resolveFormRequest({ current: 'flash', flashAvailable: true }, 'fly');
  eq(keep.form, 'flash', '单步 fly 保持当前 flash');
  eq(keep.decision, 'keep', '单步 fly decision keep');
  eq(formManager.resolveFormRequest({ current: 'pro', flashAvailable: true }, 'pat').form, 'pro', 'pro 被摸保持 pro');

  // flash 不可用 → 明确回 pro + code（不假装支持）。
  const noFlash = { current: 'pro', flashAvailable: false };
  const fb = formManager.resolveFormRequest(noFlash, 'task');
  eq(fb.ok, false, 'flash 缺失时任务 → ok:false');
  eq(fb.form, 'pro', 'flash 缺失时任务 → 回 pro');
  eq(fb.code, 'PET_FORM_FLASH_UNAVAILABLE', 'flash 缺失给 code');
  eq(fb.fallback, true, 'flash 缺失标记 fallback');
  const fbChain = formManager.resolveFormRequest(noFlash, 'chain', { chainForm: 'flash' });
  eq(fbChain.form, 'pro', 'flash 链缺失 → pro');
  eq(fbChain.ok, false, 'flash 链缺失 → 明确拒绝（ok:false）');
  const retMissing = formManager.resolveFormRequest({ current: 'flash', flashAvailable: false }, 'return', { returnTo: 'flash' });
  eq(retMissing.form, 'pro', 'returnTo flash 但不可用 → pro');
  eq(retMissing.decision, 'fallback', 'returnTo flash 不可用 → fallback');

  // 状态机。
  const mgr = formManager.createFormManager({ current: 'pro', flashAvailable: true, now: () => 1000 });
  eq(mgr.form(), 'pro', '状态机初始 pro');
  eq(mgr.snapshot().available.join(','), 'pro,flash,whale', '可用形态清单');
  const r1 = mgr.request('task');
  eq(r1.ok, true, '状态机请求 task ok');
  eq(mgr.form(), 'flash', '状态机 task → flash');
  eq(mgr.snapshot().switches, 1, '切换计数 1');
  const r2 = mgr.request('pat');
  eq(mgr.form(), 'pro', '状态机 pat → 回 pro');
  eq(mgr.snapshot().switches, 2, '切换计数 2');
  const r3 = mgr.request('chain', { chainForm: 'flash' });
  eq(r3.form, 'flash', '状态机 chain flash');
  const r4 = mgr.complete({ returnTo: 'pro' });
  eq(r4.form, 'pro', '状态机 complete → pro');
  mgr.request('task');
  eq(mgr.form(), 'flash', '状态机再次进 flash');
  const lost = mgr.setFlashAvailable(false, 'load-failed');
  eq(lost.fallback.form, 'pro', 'flash 运行中失效 → 立即落 pro');
  eq(mgr.form(), 'pro', '状态机 current = pro');
  eq(mgr.isFlashAvailable(), false, '状态机 flash 不可用');
  eq(mgr.snapshot().lastError, 'PET_FORM_FLASH_UNAVAILABLE', '失效记 code');
  eq(mgr.request('task').form, 'pro', '失效后任务不再进 flash');
  const restored = mgr.setFlashAvailable(true, '');
  eq(restored.ok, true, 'setFlashAvailable 恢复');
  eq(mgr.request('task').form, 'flash', '恢复后任务可再进 flash');
  const whale = mgr.request('whale');
  eq(whale.form, 'whale', '状态机 → whale');
  const humanReq = mgr.request('idle');
  eq(humanReq.form, 'whale', 'whale 下安静请求不硬切（由主进程先恢复人形）');
  eq(mgr.setCurrent('evil').ok, false, 'setCurrent 非法拒绝');
  ok(mgr.history().length <= 24, '形态历史有上限');
  eq(formManager.isFlashCandidate({ id: 'anything', declaredForm: 'flash', hasLive2d: true }), true, '声明 form=flash → flash 候选');
  eq(formManager.isFlashCandidate({ id: 'pro-x', declaredForm: 'pro', hasLive2d: false }), false, '声明 form=pro → 非 flash');
  eq(formManager.isFlashCandidate({ id: 'frame-only', hasLive2d: false }), true, '无 Live2D 的帧包皮肤可作 flash 候选');
  eq(formManager.isFlashCandidate({ id: 'hybrid', hasLive2d: true }), false, '带 Live2D 且未声明 → 非 flash');
}

console.log('## 2. R19 分形态大小（30%–300%，按屏限高，窗口=基准×大小）');
{
  const legacy = formGeometry.resolveFormSizes({ scale: 0.8 });
  eq(legacy.pro, 0.8, '旧 scale 0.8 迁移到 pro');
  eq(legacy.flash, 1, 'flash 缺省 1.0');
  eq(legacy.whale, 1, 'whale 缺省 1.0');
  eq(legacy.sources.pro, 'legacy-scale', 'pro 来源 legacy-scale');
  const explicit = formGeometry.resolveFormSizes({ scale: 0.8, formSizes: { pro: 1.4, flash: 0.6, whale: 2.2 } });
  eq(explicit.pro, 1.4, 'formSizes.pro 优先于旧 scale');
  eq(explicit.flash, 0.6, 'flash 独立值');
  eq(explicit.whale, 2.2, 'whale 独立值');
  eq(formGeometry.resolveFormSizes({}).pro, 0.9, 'pro 缺省 0.9（最小意外）');
  eq(formGeometry.resolveFormSizes({ formSizes: { pro: 9, flash: 0.01, whale: 'x' } }).pro, 3, '超过 300% 夹到 3.0');
  eq(formGeometry.resolveFormSizes({ formSizes: { flash: 0.01 } }).flash, 0.3, '低于 30% 夹到 0.3');
  eq(formGeometry.resolveFormSizes({ formSizes: { whale: 'x' } }).whale, 1, '非法 whale 回默认 1.0');
  eq(formGeometry.normalizeSize(1.234), 1.23, '大小保留两位小数');

  const sPro = formGeometry.windowSizeFor('pro', 0.9);
  eq(sPro.width, 270, 'pro 0.9 窗宽 270');
  eq(sPro.height, 306, 'pro 0.9 窗高 306');
  const sFlash = formGeometry.windowSizeFor('flash', 2);
  eq(sFlash.width, 600, 'flash 2.0 窗宽 600');
  eq(sFlash.height, 680, 'flash 2.0 窗高 680');
  const sWhale = formGeometry.windowSizeFor('whale', 1);
  eq(sWhale.width, 96, '鲸鱼 1.0 窗宽 96（本体）');
  eq(sWhale.height, 80, '鲸鱼 1.0 窗高 80（本体）');
  const sWhale2 = formGeometry.windowSizeFor('whale', 2.5);
  eq(sWhale2.width, 240, '鲸鱼 2.5 窗宽 240');
  eq(sWhale2.height, 200, '鲸鱼 2.5 窗高 200');

  // 按所在屏自动限高：800×600 屏 workArea 800×560 → pro 最大 0.98*560/340 = 1.61。
  const eff = formGeometry.effectiveSize('pro', 3, DISPLAY_SMALL);
  eq(eff.capped, true, '小屏 300% 被限高');
  near(eff.maxSize, 1.61, 0.02, '小屏 pro 最大约 1.61');
  near(eff.effective, 1.61, 0.02, '小屏 effective = 1.61');
  eq(eff.windowSize.height, Math.round(340 * eff.effective), '限高后窗口高度跟着 effective');
  const normal = formGeometry.effectiveSize('pro', 1.5, DISPLAY_PRIMARY);
  eq(normal.capped, false, '1080p 上 150% 不限高');
  eq(normal.effective, 1.5, '150% 原样');
  const whaleBig = formGeometry.effectiveSize('whale', 3, DISPLAY_PRIMARY);
  eq(whaleBig.effective, 3, '鲸鱼 300% 在 1080p 可用');
  eq(whaleBig.windowSize.width, 288, '鲸鱼 300% 窗宽 288');
  ok(formGeometry.maxSizeForDisplay('pro', null) === 3, '无屏信息 → 上限 300%');

  // 尺寸窗口抖动容差由主进程 4px 护栏负责（静态断言）。
  ok(/WINDOW_SIZE_TOLERANCE = 4/.test(mainJs), '主进程 4px 窗口容差保留');
  ok(/function enforceWindowSize[\s\S]{0,900}?targetWindowSize\(\)/.test(mainJs), '护栏目标改为当前形态×大小');
  ok(/function contentSizeNow\(\)[\s\S]{0,260}?targetWindowSize\(\)/.test(mainJs), 'contentSizeNow 缺省用目标尺寸');
  ok(/const sizeInfo = targetWindowSizeFor\(currentForm\(\), \{ display, settings: loadSettings\(\) \}\)/.test(mainJs),
    '启动窗口按当前形态×大小创建');
  ok(/function applyFormWindowSize\(reason\)/.test(mainJs) && /setContentSize\(width, height\)/.test(mainJs),
    '大小变化时窗口内容区随画面缩放（setContentSize）');
  ok(/settings: rendererSettingsSnapshot\(\), model: rendererModel\(\)/.test(mainJs) && /scale: 1,/.test(mainJs),
    'renderer 内层 scale 固定 1（画面铺满窗口）');
  ok(/const sizes = formGeometry\.resolveFormSizes\(raw\)/.test(mainJs) && /formSizes: \{ pro: 0\.9, flash: 1\.0, whale: 1\.0 \}/.test(mainJs),
    'main 设置：formSizes 默认 + 旧 scale 迁移');
  ok(/DEFAULT_PET_SETTINGS[\s\S]{0,400}?formSizes: \{ pro: 0\.9, flash: 1\.0, whale: 1\.0 \}/.test(petConfigJs)
    && /formSizes: \{\s*pro: clampNum\(formSizes\.pro, legacyScale, 0\.3, 3\)/.test(petConfigJs),
    'host pet-config：formSizes 默认与 0.3–3 归一/迁移');
  // 菜单三个滑杆（30–300）。
  ok(/formSizeRow\('pro', 'pro 大小'\)/.test(menuJs) && /formSizeRow\('flash', 'flash 大小'\)/.test(menuJs)
    && /formSizeRow\('whale', '小鲸鱼大小'\)/.test(menuJs), '菜单：pro/flash/小鲸鱼 三个大小滑杆');
  ok(/min: 30, max: 300, step: 5/.test(menuJs) && /patch: \(value\) => \(\{ formSizes: \{ \.\.\.formSizesNow\(\), \[formKey\]: Number\(value\) \/ 100 \} \}\)/.test(menuJs),
    '菜单滑杆范围 30%–300%、步进 5%、写 formSizes');
  ok(!/rangeRow\('缩放', 'scale'/.test(menuJs), '菜单旧单一「缩放」滑杆已替换（不再与三形态打架）');
  ok(/滚轮仍是互动，不是缩放/.test(menuJs), '菜单文案：滚轮仍是互动');
  ok(/resize/.test(mainJs) && /setMinimumSize\(1, 1\)/.test(mainJs) && /setMaximumSize\(20000, 20000\)/.test(mainJs),
    '改内容区前先放开 min/max 锁，再按新尺寸锁回');
  // 持久化：临时目录写读（不碰用户 settings）。
  const petConfig = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'pet-config.js')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-s5-'));
  try {
    ok(tmpRoot.toLowerCase().startsWith(os.tmpdir().toLowerCase()), '临时设置目录在 temp 下');
    const saved = petConfig.writePetSettings(tmpRoot, { formSizes: { pro: 1.25, flash: 0.75, whale: 2.4 }, opacity: 0.9 });
    eq(saved.formSizes.pro, 1.25, '写入 pro 大小');
    eq(saved.formSizes.flash, 0.75, '写入 flash 大小');
    eq(saved.formSizes.whale, 2.4, '写入 whale 大小');
    const reread = petConfig.readPetSettings(tmpRoot);
    eq(reread.formSizes.pro, 1.25, '重读（模拟重启）pro 保持');
    eq(reread.formSizes.flash, 0.75, '重读 flash 保持');
    eq(reread.formSizes.whale, 2.4, '重读 whale 保持');
    eq(reread.opacity, 0.9, '其他设置保持');
    // 迁移：只有旧 scale 的旧 settings.json（没有 formSizes 键）→ 读出来 pro=scale。
    const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-s5-'));
    try {
      const oldFile = petConfig.settingsFile(legacyRoot);
      fs.mkdirSync(path.dirname(oldFile), { recursive: true });
      fs.writeFileSync(oldFile, JSON.stringify({ version: 2, scale: 0.85, opacity: 0.8 }, null, 2));
      const migrated = petConfig.readPetSettings(legacyRoot);
      eq(migrated.formSizes.pro, 0.85, '旧 settings.json（无 formSizes）scale 迁移为 pro 大小');
      eq(migrated.formSizes.flash, 1, '旧设置无 formSizes → flash 1.0');
      eq(migrated.formSizes.whale, 1, '旧设置无 formSizes → whale 1.0');
      eq(migrated.scale, 0.85, '旧 scale 字段保持原值（兼容）');
    } finally {
      fs.rmSync(legacyRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('## 3. R20 鲸鱼全屏停靠（按本体对 display.bounds 含任务栏/四角/负坐标副屏）');
{
  const size = { width: 96, height: 80 };
  const primary = formGeometry.clampWhaleTarget({ x: 100, y: 200, size, displays: [DISPLAY_PRIMARY], primaryId: '1' });
  eq(primary.x, 100, '屏内坐标不动 x');
  eq(primary.y, 200, '屏内坐标不动 y');
  eq(primary.clamped, false, '屏内不夹');
  // 任务栏区域（workArea 高 1040，bounds 高 1080）：y=1010（底边 1090 > 1080）→ 夹到 1000；y=960（压任务栏）允许。
  const overTaskbar = formGeometry.clampWhaleTarget({ x: 500, y: 990, size, displays: [DISPLAY_PRIMARY], primaryId: '1' });
  eq(overTaskbar.y, 990, '鲸鱼可停进任务栏区域（990 不被 workArea 1040 夹）');
  eq(overTaskbar.clamped, false, '任务栏区域不算越界');
  const bottom = formGeometry.clampWhaleTarget({ x: 500, y: 5000, size, displays: [DISPLAY_PRIMARY], primaryId: '1' });
  eq(bottom.y, 1000, '屏幕下方越界夹回 bounds 底（1080-80）');
  eq(bottom.clamped, true, '下方越界标记 clamped');
  const topLeft = formGeometry.clampWhaleTarget({ x: 0, y: 0, size, displays: [DISPLAY_PRIMARY], primaryId: '1' });
  eq(topLeft.x, 0, '左上角 x=0 可达');
  eq(topLeft.y, 0, '左上角 y=0 可达');
  const topRight = formGeometry.clampWhaleTarget({ x: 1824, y: 1000, size, displays: [DISPLAY_PRIMARY], primaryId: '1' });
  eq(topRight.x, 1824, '右下角 x=1920-96 可达');
  eq(topRight.y, 1000, '右下角 y=1080-80 可达');
  const outside = formGeometry.clampWhaleTarget({ x: -300, y: -300, size, displays: [DISPLAY_PRIMARY], primaryId: '1' });
  eq(outside.x, 0, '屏外负 x 夹回 0');
  eq(outside.y, 0, '屏外负 y 夹回 0');
  // 负坐标副屏：保存 displayId 仍有效 → 留在副屏（坐标可为负）。
  const leftOk = formGeometry.clampWhaleTarget({ x: -1280, y: -200, size, displays: DISPLAYS, primaryId: '1', displayId: '2' });
  eq(leftOk.displayId, '2', '负坐标副屏用保存的 displayId');
  eq(leftOk.x, -1280, '副屏左上角 x=-1280 可达');
  eq(leftOk.y, -200, '副屏左上角 y=-200 可达');
  const leftClamp = formGeometry.clampWhaleTarget({ x: -1400, y: -400, size, displays: DISPLAYS, primaryId: '1', displayId: '2' });
  eq(leftClamp.x, -1280, '副屏左越界夹到 -1280');
  eq(leftClamp.y, -200, '副屏上越界夹到 -200');
  // 拔屏：保存的 displayId 不在了 → 按中心/最近屏回主屏可见。
  const removed = formGeometry.clampWhaleTarget({ x: -500, y: 100, size, displays: [DISPLAY_PRIMARY], primaryId: '1', displayId: '2' });
  eq(removed.displayId, '1', '拔掉副屏 → 回主屏');
  eq(removed.x, 0, '拔掉副屏 → x 夹回主屏 0');
  // 换屏/最近屏：点落在副屏内部（未给 displayId）→ 副屏。
  const byPoint = formGeometry.clampWhaleTarget({ x: -1000, y: 100, size, displays: DISPLAYS, primaryId: '1' });
  eq(byPoint.displayId, '2', '未给 displayId 时按所在屏（副屏）');
  // 默认落点：整屏右下（含任务栏）留 24。
  const def = formGeometry.defaultWhaleTarget(DISPLAY_PRIMARY, size);
  eq(def.x, 1920 - 96 - 24, '默认鲸鱼 x = 屏右 - 宽 - 24');
  eq(def.y, 1080 - 80 - 24, '默认鲸鱼 y = 屏底 - 高 - 24（含任务栏）');
  // remembered：saved 有效；saved 屏不存在 → 回最近；无 saved → 人形所在屏整屏右下。
  const remSaved = formGeometry.rememberedWhaleTarget({
    state: { whale: { x: -1280, y: -200, displayId: '2' } }, displays: DISPLAYS, primaryId: '1', size,
    humanRect: { x: 100, y: 100, width: 300, height: 340 }, pointFromState: whaleRender.pointFromState,
  });
  eq(remSaved.source, 'saved', 'remembered：有 saved 用 saved');
  eq(remSaved.x, -1280, 'remembered：saved 负坐标保留');
  eq(remSaved.displayId, '2', 'remembered：saved 屏保留');
  const remGone = formGeometry.rememberedWhaleTarget({
    state: { whale: { x: -1280, y: -200, displayId: 'gone' } }, displays: [DISPLAY_PRIMARY], primaryId: '1', size,
    humanRect: { x: 100, y: 100, width: 300, height: 340 }, pointFromState: whaleRender.pointFromState,
  });
  eq(remGone.displayId, '1', 'remembered：saved 屏不在 → 回主屏');
  eq(remGone.clamped, true, 'remembered：回夹后标记 clamped');
  const remDefault = formGeometry.rememberedWhaleTarget({
    state: {}, displays: DISPLAYS, primaryId: '1', size,
    humanRect: { x: -1000, y: 100, width: 300, height: 340 }, pointFromState: whaleRender.pointFromState,
  });
  eq(remDefault.source, 'default', 'remembered：无 saved → default');
  eq(remDefault.displayId, '2', 'remembered：default 用人形所在屏');
  eq(remDefault.x, -1280 + 1280 - 96 - 24, 'remembered：default = 该屏整屏右下');

  // 窗口=本体：主进程入口静态断言（不再用 300×340 整窗对 workArea）。
  ok(/function clampWhalePosition[\s\S]{0,900}?formGeometry\.clampWhaleTarget\(/.test(mainJs),
    'main.clampWhalePosition 走 formGeometry.clampWhaleTarget（整屏 bounds）');
  ok(/function clampWhalePosition[\s\S]{0,900}?whaleWindowSize\(\)/.test(mainJs) && /function whaleWindowSize\(\)/.test(mainJs),
    'main.clampWhalePosition 用鲸鱼窗口尺寸（本体×大小）');
  ok(!/function clampWhalePosition[\s\S]{0,500}?workAreaForRect/.test(mainJs), 'clampWhalePosition 不再用 workAreaForRect');
  ok(/function rememberedWhalePosition[\s\S]{0,900}?formGeometry\.rememberedWhaleTarget\(/.test(mainJs),
    'main.rememberedWhalePosition 走整屏 rememberedWhaleTarget');
  ok(/enterWhaleForm[\s\S]{0,1800}?setCharacterContentSize\(whaleWindowBox\(\)/.test(mainJs),
    '进鲸鱼时窗口改为鲸鱼本体尺寸');
  // P71-S12 回归：targetWindowSizeFor 返回扁平 {width,height}；旧代码误取 .windowSize → undefined，
  // 菜单「隐藏」在 inPlaceWhaleTarget 抛 TypeError（半切形态），鲸鱼窗也没缩到本体/按默认 96×80 夹取。
  ok(/function whaleWindowBox\(\)[\s\S]{0,200}?width: info\.width, height: info\.height/.test(mainJs),
    '鲸鱼窗口尺寸统一从扁平 targetWindowSizeFor 取 {width,height}（whaleWindowBox）');
  ok(!/whaleWindowSize\(\)\.windowSize/.test(mainJs) && !/targetWindowSizeFor\(currentForm\(\)\)\.windowSize/.test(mainJs),
    '不再把扁平目标尺寸当 .windowSize 用');
  ok(/function inPlaceWhaleTarget[\s\S]{0,500}?whaleWindowBox\(\)/.test(mainJs),
    '菜单隐藏原地落点用 whaleWindowBox（S12：修 undefined.width 崩溃）');
  ok(/function clampWhalePosition[\s\S]{0,900}?size: \{ width: sizeInfo\.width, height: sizeInfo\.height \}/.test(mainJs),
    'clampWhalePosition 按真实鲸鱼大小夹取');
  ok(/function restoreHumanForm[\s\S]{0,1800}?setCharacterContentSize\(targetWindowSize\(\), `from-whale:/.test(mainJs),
    '回人形按当前形态×大小恢复窗口（不再 undefined → 300×340）');
  ok(/let formPlacementReady = false/.test(mainJs) && /if \(!formPlacementReady\)/.test(mainJs)
    && /formPlacementReady = true/.test(mainJs),
    '启动早期（窗口未按形态落地）尺寸重排不回写 state.whale（隐藏态重启回原位）');
  ok(/if \(petForm === 'whale'\) \{[\s\S]{0,500}?const clamped = clampWhalePosition\(box\.x, box\.y\)/.test(mainJs),
    '拖拽结束/显示变化仍按整屏夹回');
  ok(/function visualCharacterRect\(\)[\s\S]{0,200}?return base;/.test(mainJs),
    '菜单/气泡锚点=角色窗可见框（鲸鱼窗=本体）');
  ok(/url\.host === 'whale'/.test(mainJs) && /WHALE_ASSET_FILES/.test(mainJs), '鲸鱼素材只读白名单未变');
  ok(/bleed: true/.test(characterJs), 'character.js 鲸鱼渲染器启用 bleed（铺满本体窗口）');
  ok(/const bleed = opts\.bleed === true;/.test(whaleJs) && /withBleedScale/.test(whaleJs),
    'whale-renderer 支持 bleed 等比铺满（96×80 设计盒 → 窗口）');
  // 兼容：旧 whaleBounds 纯函数契约不变（旧测试/菜单仍可用）。
  const legacyBox = whaleRender.whaleBounds(300, 340);
  eq(legacyBox.x, 102, '旧 whaleBounds(300,340).x 不变');
  eq(legacyBox.y, 248, '旧 whaleBounds(300,340).y 不变');
}

console.log('## 4. R21 2D 飞行（pro/flash；速度/缓动/边界/落点/互锁）');
{
  const display = DISPLAY_PRIMARY;
  // 锚点：desk-left/right-corner 用工作区地面 + 脚底。
  const left = formGeometry.resolveMoveTarget({
    to: { anchor: 'desk-left-corner' }, content: { width: 300, height: 340 }, display,
    feetOffset: 332, groundY: 1040, margin: 12,
  });
  eq(left.x, 12, 'desk-left-corner x=12');
  eq(left.y, 1040 - 332, 'desk-left-corner y=地面-脚底（脚贴地）');
  const right = formGeometry.resolveMoveTarget({
    to: { anchor: 'desk-right-corner' }, content: { width: 300, height: 340 }, display,
    feetOffset: 332, groundY: 1040, margin: 12,
  });
  eq(right.x, 1920 - 300 - 12, 'desk-right-corner x=工作区右-宽-12');
  eq(right.y, 1040 - 332, 'desk-right-corner y=地面-脚底');
  const xy = formGeometry.resolveMoveTarget({ to: { x: 400, y: 500 }, content: { width: 300, height: 340 }, display, feetOffset: 332, groundY: 1040 });
  eq(xy.x, 400, 'to.x 直接内容区 x');
  eq(xy.y, 500, 'to.y 直接内容区 y（悬浮高度）');
  const screenRight = formGeometry.resolveMoveTarget({
    to: { anchor: 'screen-right-corner' }, content: { width: 300, height: 340 }, display, feetOffset: 332, groundY: 1040, margin: 8,
  });
  eq(screenRight.x, 1920 - 300 - 8, 'screen-right-corner 用整屏 bounds');
  eq(screenRight.y, 1080 - 340 - 8, 'screen-right-corner y 用整屏 bounds 底');
  const bad = formGeometry.resolveMoveTarget({ to: { anchor: 'nowhere' }, content: { width: 300, height: 340 }, display });
  eq(bad.x, null, '未知 anchor → null（明确失败）');

  // 边界：整屏 bounds 夹回。
  const inb = formGeometry.clampFlightTarget({ x: 100, y: 100, size: { width: 300, height: 340 }, displays: DISPLAYS, primaryId: '1' });
  eq(inb.x, 100, '飞行目标屏内不夹');
  const outb = formGeometry.clampFlightTarget({ x: -900, y: -500, size: { width: 300, height: 340 }, displays: [DISPLAY_PRIMARY], primaryId: '1' });
  eq(outb.x, 0, '飞行目标屏外 x 夹回 0');
  eq(outb.y, 0, '飞行目标屏外 y 夹回 0');
  const overb = formGeometry.clampFlightTarget({ x: 1800, y: 900, size: { width: 300, height: 340 }, displays: [DISPLAY_PRIMARY], primaryId: '1' });
  eq(overb.x, 1620, '飞行目标右越界夹回 1920-300');
  eq(overb.y, 740, '飞行目标下越界夹回 1080-340');
  // 飞行可以到任务栏上方（workArea 1040 不限制）。
  const taskbarAir = formGeometry.clampFlightTarget({ x: 700, y: 730, size: { width: 300, height: 340 }, displays: [DISPLAY_PRIMARY], primaryId: '1' });
  eq(taskbarAir.y, 730, '飞行可悬在任务栏上方区域');

  // 速度/时长/缓动。
  const planExplicit = formGeometry.planFlight({ from: { x: 0, y: 0 }, to: { x: 600, y: 0 }, durationMs: 2200 });
  eq(planExplicit.durationMs, 2200, '显式 durationMs 优先');
  const planSpeed = formGeometry.planFlight({ from: { x: 0, y: 0 }, to: { x: 360, y: 0 }, speedPxS: 360 });
  eq(planSpeed.durationMs, 1000, '按速度算时长（360px / 360px/s = 1s）');
  const planMin = formGeometry.planFlight({ from: { x: 0, y: 0 }, to: { x: 5, y: 0 }, speedPxS: 360, minMs: 300 });
  eq(planMin.durationMs, 300, '极短距离按 minMs 夹');
  const planMax = formGeometry.planFlight({ from: { x: 0, y: 0 }, to: { x: 100000, y: 0 }, speedPxS: 30, maxMs: 15000 });
  eq(planMax.durationMs, 15000, '超长距离按 maxMs 夹');
  near(planSpeed.distance, 360, 1e-6, 'planFlight 距离');
  const p0 = formGeometry.flightPoint({ from: { x: 100, y: 200 }, to: { x: 500, y: 600 }, elapsedMs: 0, durationMs: 1000 });
  eq(p0.x, 100, '飞行起点 x');
  eq(p0.y, 200, '飞行起点 y');
  eq(p0.done, false, '起点未完成');
  const pHalf = formGeometry.flightPoint({ from: { x: 0, y: 0 }, to: { x: 400, y: 200 }, elapsedMs: 500, durationMs: 1000 });
  near(pHalf.x, 200, 0.5, '缓动中点 x=200（easeInOutQuad）');
  near(pHalf.y, 100, 0.5, '缓动中点 y=100');
  const pDone = formGeometry.flightPoint({ from: { x: 0, y: 0 }, to: { x: 400, y: 200 }, elapsedMs: 2000, durationMs: 1000 });
  eq(pDone.done, true, '超过时长 done');
  eq(pDone.x, 400, '终点 x');
  eq(pDone.y, 200, '终点 y');
  near(formGeometry.flightPoint({ elapsedMs: 250, durationMs: 1000 }).eased, 0.125, 1e-6, 'easeInOutQuad 0.25=0.125');
  near(formGeometry.flightPoint({ elapsedMs: 750, durationMs: 1000 }).eased, 0.875, 1e-6, 'easeInOutQuad 0.75=0.875');
  near(formGeometry.flightPoint({ from: { x: 0, y: 0 }, to: { x: 100, y: 0 }, elapsedMs: 500, durationMs: 1000 }).progress, 0.5, 1e-6, 'progress 0.5');

  // main 接线：fly 步接 2D 位移、到位/失败回调、互锁、打断。
  ok(/if \(move\.mode === 'fly'\) \{[\s\S]{0,700}?startFlightMove\(\{[\s\S]{0,400}?chain: true/.test(mainJs),
    '链 onMove fly → startFlightMove（2D 位移，含 y）');
  ok(/function finishFlight[\s\S]{0,600}?actionChain\.moveReached\(\)/.test(mainJs), '飞行到位 → runner.moveReached()');
  ok(/function stopFlight[\s\S]{0,400}?actionChain\.moveFailed\(/.test(mainJs), '飞行失败/打断 → runner.moveFailed(reason)（不假装到达）');
  ok(/function startFlightMove[\s\S]{0,500}?movementBlockedReason\(\{ ignoreMainPhase \}\)/.test(mainJs),
    '飞行开始检查互锁（拖拽/菜单/全屏/锁屏/专注/安静/隐藏）');
  ok(/function flightTick[\s\S]{0,500}?movementBlockedReason\(\{ ignoreMainPhase: flight\.ignoreMainPhase === true \}\)/.test(mainJs),
    '飞行每帧再查互锁（中途拖拽/菜单/全屏会打断）');
  ok(/if \(flight\) stopFlight\('user-drag'/.test(mainJs), '拖拽开始打断飞行');
  ok(/if \(actionChain\) abortActionChain\('form-change'\);[\s\S]{0,300}?if \(flight\) stopFlight\('to-whale'/.test(mainJs),
    '进鲸鱼形态打断动作链（form-change）与飞行');
  ok(/function behaviorTick\(\)[\s\S]{0,500}?if \(flight \|\| airborne\) return;/.test(mainJs), '飞行/悬空时自主行为让位');
  ok(/function landFromAir|to === 'land'/.test(mainJs), '提供落回地面（land）');
  ok(/function startFlightMove[\s\S]{0,1500}?formGeometry\.clampFlightTarget\(/.test(mainJs), '飞行目标按整屏夹回');
  ok(/function startFlightMove[\s\S]{0,1600}?formGeometry\.planFlight\(/.test(mainJs), '飞行时长用 planFlight（速度/缓动）');
  ok(/kind === 'fly'/.test(mainJs) && /kind === 'form'/.test(mainJs), '主进程指令通道支持 form/fly（主循环/S7/S9 接口）');
  ok(/requestForm,/.test(petBrainJs) && /requestFly,/.test(petBrainJs)
    && /function requestForm\(form, opts = \{\}\)/.test(petBrainJs) && /function requestFly\(target = \{\}, opts = \{\}\)/.test(petBrainJs),
    'host pet-brain 暴露 requestForm/requestFly（不新增 home_pet 工具动作/schema）');
  ok(/enqueue\('form', \{ form: want/.test(petBrainJs) && /enqueue\('fly', \{/.test(petBrainJs),
    'host 形态/飞行走 directive 通道');
}

console.log('## 5. R18 接线：形态管理器替换 chainCurrentForm + 链自动换形/回 pro + flash 失败回退');
{
  ok(/const formManager = require\('\.\/form-manager'\)/.test(mainJs) && /const formGeometry = require\('\.\/form-geometry'\)/.test(mainJs),
    'main 引入 form-manager/form-geometry（纯逻辑可单测）');
  ok(/function currentForm\(\) \{[\s\S]{0,260}?flashLikeContext\(PRO_CONTEXT\) \? 'flash' : 'pro'/.test(mainJs),
    'currentForm 按皮肤/后端上下文解析（flash-like 主皮肤也按 flash）');
  ok(/function chainCurrentForm\(\) \{\s*return currentForm\(\);/.test(mainJs), 'chainCurrentForm 已替换为形态管理器 currentForm');
ok(/function readMotionFlashPackDir\(/.test(mainJs) && /function discoverFlashContext\(\)[\s\S]{0,1800}?readMotionFlashPackDir\(/.test(mainJs) && /declaredFlash[\s\S]{0,400}?legacyFlash/.test(mainJs),
'flash 上下文语义解析（P72-S9：优先新 flash-next 动作图包 motion-only；旧式 form=flash 帧皮肤仅作自定义/夹具兼容）');
  ok(/function initFormContexts\(\)/.test(mainJs) && /initFormContexts\(\);/.test(mainJs), '启动初始化形态上下文');
  ok(/const wantedForm = chain\.form === 'flash' \? 'flash' : \(chain\.form === 'pro' \? 'pro' : currentForm\(\)\)/.test(mainJs),
    '链启动按 chain.form 决定目标形态');
  ok(/setSkinForm\(wantedForm, `chain-pre:\$\{id\}`\)/.test(mainJs), '链启动前自动换形');
  ok(/if \(wantedForm === 'flash' && !flashAvailable\(\)\)/.test(mainJs), 'flash 链且 flash 不可用 → 明确拒绝');
  ok(/function chainFinishUi[\s\S]{0,1800}?formManager\.normalizeForm\(evt && evt\.returnTo\)/.test(mainJs)
    && /setSkinForm\(want, `chain-\$\{evt\.reason \|\| 'end'\}`\)/.test(mainJs), '链结束按 returnTo 回形态');
  ok(/abortActionChain\('flash-unavailable'\)/.test(mainJs) && /function handleFlashUnavailable/.test(mainJs),
    'flash 不可用 → abortActionChain(flash-unavailable)');
  ok(/function setSkinForm[\s\S]{0,2500}?send\('pet:config', \{ settings: rendererSettingsSnapshot\(\), model: rendererModel\(\), state: readState\(\) \}\)/.test(mainJs),
    'pro↔flash 切换推新 model（renderer 淡入淡出重建）');
  ok(/adaptSkinContext|adoptSkinContext\(ctx\)/.test(mainJs) && /function adoptSkinContext\(ctx\)/.test(mainJs),
    '活动上下文换入旧全局（SKIN/FRAME_PACK/PACK_DIR）');
  ok(/function applyLocalSettings[\s\S]{0,2600}?discoverFlashContext\(\)/.test(mainJs), '设置变更时重解析 pro/flash 上下文');
ok(/pet:runtime-failure[\s\S]{0,1600}?handleFlashUnavailable/.test(mainJs) && /motionBackedFlash/.test(mainJs), 'flash 后端级失败事件 → 回 pro/占位（motion-only 新 flash 底层占位失败不误判；旧帧失败仍回退）');
  ok(/pet:renderer-backend[\s\S]{0,700}?\['mesh', 'placeholder'\]\.includes\(rendererBackend\)/.test(mainJs),
    'flash 退到 mesh/placeholder → 回 pro（启动过渡期不算）');
  ok(/replayLastScene\(\)/.test(characterJs) && /function replayLastScene\(\)/.test(characterJs),
    'renderer 换后端后重放最近场景（链第一步 action 不丢）');
  ok(/function setPetForm[\s\S]{0,1100}?fadeStage\(0, half\)/.test(characterJs), 'whale↔human 形态切换短淡入淡出');
  ok(/reducedMotion/.test(characterJs) && /styleNone \?|const fade = !styleNone && !reducedMotion/.test(characterJs),
    '形态淡入淡出尊重 reduced-motion / transition.style=none');
  // 状态上报：主进程→宿主 menu report → pet-api 白名单 → /pet/status。
  ok(/form: info\.form/.test(mainJs) && /formSize: info\.formSize/.test(mainJs) && /windowWidth: info\.windowSize\.width/.test(mainJs),
    'main 状态上报带 form/formSize/window');
  ok(/form: \['pro', 'flash', 'whale'\]\.includes\(String\(src\.form\)\)/.test(petApiJs), 'pet-api 白名单收 form（只 pro/flash/whale）');
  ok(/formFlashAvailable: report\?\.formFlashAvailable === true/.test(routesPetJs), 'routes/pet 状态带形态字段');
  ok(/form: \['pro', 'flash', 'whale'\]\.includes\(String\(result\?\.form\)\)/.test(petBrainJs), 'ack 记录形态');
  ok(/formSizes: \{\s*pro: Math\.round/.test(petApiJs), 'pet-api 白名单收 formSizes（0.3–3 数值）');
  ok(/form: \['pro', 'flash', 'whale'\]\.includes\(String\(src\.form\)\)/.test(petApiJs), 'pet-api form 白名单');
  ok(/form: currentForm\(\),/.test(mainJs), '指令 ack 带当前形态');
  ok(/形态：\$\{mr\.form\}/.test(petBrainJs), 'home_pet status 正文带形态');
  ok(/当前形态：\$\{formNameLabel \|\| String\(skinRun\.form\)\}/.test(fs.readFileSync(path.join(PLUGIN, 'src-ui', '16p-pet.js'), 'utf8')),
    '页面（技能→桌宠）显示形态/大小说明');
  ok(/const formSizeRow = \(formKey, label\) => rangeRow/.test(menuJs) && /formSizeRow\('pro'/.test(menuJs),
    '菜单三滑杆读取 settings.formSizes');
  // pet-brain：requestForm 走 directive 通道。
  const petBrain = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'pet-brain.js')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-s5-brain-'));
  try {
    const brain = petBrain.createPetBrainService({
      stateDir: tmpRoot,
      petRuntime: { status: () => ({ running: true }), configure: () => ({}) },
      petApi: null,
      getPetApi: () => null,
      now: () => 1765840000000,
    });
    // P71-S5：home_pet 新动作 form（主循环工具入口）；不新加工具名。
    ok(Array.isArray(petBrain.HOME_PET_ACTIONS) && petBrain.HOME_PET_ACTIONS.includes('form'),
      'home_pet 动作面含 form（主循环工具入口）');
    const hf = brain.homePet({ action: 'form', form: 'flash', source: 'main' });
    eq(hf.ok, true, 'home_pet form=flash 受理');
    const hd = brain.pendingDirective();
    eq(hd && hd.kind, 'form', 'home_pet form → kind=form 指令');
    eq(hd && hd.form, 'flash', 'home_pet form → directive.form=flash');
    eq(brain.ackDirective(hd.id, { ok: true, form: 'flash' }).ok, true, 'form 指令 ack');
    const hfBad = brain.homePet({ action: 'form', form: 'evil', source: 'main' });
    eq(hfBad.ok, false, 'home_pet form 非法形态拒绝');
    eq(hfBad.code, 'PET_FORM_UNKNOWN', 'home_pet form 非法 code');
    eq(brain.pendingDirective(), null, '非法 form 不入队');
    const hfMissing = brain.homePet({ action: 'form', source: 'main' });
    eq(hfMissing.ok, false, 'home_pet form 缺 form 参数拒绝');
    const mcpSource = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
    const mcpDesc = (/server\.tool\(\s*['"]home_pet['"]\s*,\s*'([^']*)'/.exec(mcpSource) || [])[1] || '';
    ok(mcpDesc.length <= 220 && mcpDesc.includes('切形态'), `home_pet 描述 ≤220 字且含切形态（${mcpDesc.length} 字）`);
    ok(/form:\s*z\.enum\(\['pro', 'flash', 'whale', 'human'\]\)/.test(mcpSource), 'home_pet schema 带 form 枚举');
    ok(/name === 'form' \? \{ form:/.test(fs.readFileSync(path.join(ROOT, 'src', 'pet-tool.js'), 'utf8')), 'pet-tool 把 form 传给 /form');
    ok(/form: '\/form'/.test(fs.readFileSync(path.join(ROOT, 'src', 'pet-tool.js'), 'utf8')), 'pet-tool 端点表含 form');
    const badForm = brain.requestForm('evil', { reason: 'test' });
    eq(badForm.ok, false, 'requestForm 非法形态拒绝');
    eq(badForm.code, 'PET_FORM_UNKNOWN', 'requestForm 非法 code');
    const rf = brain.requestForm('flash', { reason: 'unit' });
    eq(rf.ok, true, 'requestForm flash ok');
    const d = brain.pendingDirective();
    eq(d && d.kind, 'form', 'requestForm → directive kind=form');
    eq(d && d.form, 'flash', 'directive 带 form=flash');
    eq(d && d.reason, 'unit', 'directive 带 reason');
    eq(brain.ackDirective(d.id, { ok: true, form: 'flash' }).ok, true, 'ack form 指令');
    eq(brain.pendingDirective(), null, 'ack 后指令出队');
    const fly = brain.requestFly({ x: 400, y: 500, durationMs: 1200 }, { source: 'unit' });
    eq(fly.ok, true, 'requestFly ok');
    const fd = brain.pendingDirective();
    eq(fd && fd.kind, 'fly', 'requestFly → directive kind=fly');
    eq(fd && fd.x, 400, 'directive 带 x');
    eq(fd && fd.y, 500, 'directive 带 y');
    eq(fd && fd.durationMs, 1200, 'directive 带 durationMs');
    const flyAnchor = brain.requestFly({ to: { anchor: 'desk-left-corner' } }, {});
    eq(flyAnchor.ok, true, 'requestFly anchor ok');
    const fd2 = brain.pendingDirective();
    eq(fd2 && fd2.to && fd2.to.anchor, 'desk-left-corner', 'directive 带 to.anchor（对象，不是 [object Object]）');
    eq(brain.requestFly({}, {}).ok, false, 'requestFly 无目标拒绝');
    const whaleReq = brain.requestForm('whale', {});
    eq(whaleReq.ok, true, 'requestForm whale ok');
    const wd = brain.pendingDirective();
    eq(wd && wd.form, 'whale', 'whale 形态指令');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('## 6. 旧契约不回退（S4 chain/whale/DShow）');
{
  // 链默认目录仍含两条 flash 链 + pro 链（S4 契约）。
  const chainCore = require(path.join(PET_APP, 'src', 'chain-core.js'));
  const doc = chainCore.getDefaultChainDoc();
  const ids = doc.chains.map((c) => c.id);
  ok(ids.includes('desk-corner-rice') && ids.includes('wake-greet-sit') && ids.includes('pro-fly-hover'), '内置链目录保持（S4）');
  const desk = doc.chains.find((c) => c.id === 'desk-corner-rice');
  ok(desk.form === 'flash' && desk.returnTo === 'pro', 'desk-corner-rice form/returnTo 契约不变');
  // 单步 fly/hover 直接动作通道保持（pro 可用）。
  ok(/DIRECT_ACTION_MOTIONS = new Set\(\['walk', 'run', 'fly', 'fly-hover', 'eat-rice', 'basin-lift'\]\)/.test(mainJs),
    '单步动作通道保持（fly/fly-hover 等）');
  ok(/if \(kind === 'act'\)[\s\S]{0,400}?DIRECT_ACTION_MOTIONS\.has\(motion\)/.test(mainJs), 'act 单步 fly 仍走直接动作通道（pro 不换形）');
  // 鲸鱼旧纯函数契约（driver 测试仍用）。
  eq(whaleRender.WHALE.width, 96, '鲸鱼设计盒 96');
  eq(whaleRender.WHALE.height, 80, '鲸鱼设计盒 80');
  ok(typeof whaleRender.whaleBounds === 'function' && typeof whaleRender.drawWhale === 'function', '鲸鱼旧纯函数仍在');
  // menu-core 8 图标不变。
  eq(menuCore.ICONS.length, 8, '菜单 8 图标不变（三滑杆在设置页，不加第 10 个图标）');
  // 不写 settings 的形态状态：状态只进 state.json（form 保留 human/whale）。
  ok(/saveState\(\{ form: 'whale' \}\)/.test(mainJs) && /saveState\(\{ form: 'human' \}\)/.test(mainJs), 'state.form 仍 human/whale（兼容旧值）');
  // pro/flash 不写进用户设置：setSkinForm 只 send 不发 settings POST。
  ok(!/saveHostSettings\([^)]*form/.test(mainJs) && /setSkinForm[\s\S]{0,2500}?send\('pet:config'/.test(mainJs),
    '形态切换只走运行期 config/state，不写用户设置');
}

console.log('## 7. 验收后修复：窗口随形态大小缩放渲染层 + 帧动作宽限 + 动作额度');
{
  // 主人 2026-12-16 验收反馈：右键菜单把 pro 调大后窗口变大但人物没变。根因是 renderer 没有
  // resize 监听，Live2D PIXI 画布停在启动尺寸；帧包也固定 size。这里用静态接线 + 真机 smoke 双保险。
  ok(/window\.addEventListener\('resize'/.test(characterJs), 'character.js 监听窗口 resize');
  ok(/function syncEngineViewport\(\)[\s\S]{0,700}?\.setSize\(width, height\)/.test(characterJs),
    'resize → 当前后端 setSize(新内容区)');
  ok(/function requestViewportMaskSoon\(\)[\s\S]{0,1600}?VIEWPORT_MASK_TOLERANCE/.test(characterJs)
    && /Math\.abs\(size\.width - viewportMaskLast\.width\) <= VIEWPORT_MASK_TOLERANCE/.test(characterJs),
    'resize 重发掩膜按 4px 容差去抖（避免 175% DPI 反馈环）');
  ok(/viewportAppliedSize[\s\S]{0,1600}?Math\.abs\(width - viewportAppliedSize\.width\) <= VIEWPORT_MASK_TOLERANCE/.test(characterJs),
    '内容区 ≤4px 的 DPI 抖动不再反复 setSize/掩膜（断反馈环）');
  ok(/function applyContentPosition\(x, y\)[\s\S]{0,900}?const size = targetWindowSize\(\);[\s\S]{0,500}?width: size\.width,[\s\S]{0,120}?height: size\.height/.test(mainJs),
    '贴地 setBounds 用目标尺寸，不用会漂移的 contentSize');
  // P72-S2 R-DRAG2：拖动改为 dirty-window-safe 的 drag-controller 会话（拖动开始一次捕获稳定外框；moveDrag 绝不读 getBounds 回填）
  const moveStart = mainJs.indexOf('function moveWindowToCursor()');
  const moveEnd = mainJs.indexOf('function refreshDragOffsetFromGrab', moveStart);
  const moveBody = moveStart >= 0 && moveEnd > moveStart ? mainJs.slice(moveStart, moveEnd) : '';
  ok(mainJs.includes("const dragController = require('./drag-controller')") && moveBody.includes('dragController.moveDrag(dragSession, characterWindow, dragCursorNow())') && moveBody.includes('syncDragMirror()') && !moveBody.includes('getBounds(') && !moveBody.includes('targetWindowSize(') && !moveBody.includes('setBounds('),
    'moveWindowToCursor：只经 dragController.moveDrag 用拖动开始捕获的稳定外框尺寸 setBounds；函数体内不读 getBounds / targetWindowSize，不每 tick 重算 offset/回填尺寸');
  ok(mainJs.includes('let dragSession = null;') && mainJs.includes('let windowOuterLock = null;') && mainJs.includes('windowOuterLock = { width: Math.round(Number(outer[0]) || width), height: Math.round(Number(outer[1]) || height)') && mainJs.includes('function windowOuterLockNow()'),
    'setCharacterContentSize 锁定 min/max 后一次捕获 windowOuterLock（稳定外框 DIP）；拖动期间不每 tick 读 getBounds');
  const startIdx = mainJs.indexOf("ipcMain.on('pet:drag-start'");
  const startBlock = mainJs.slice(startIdx, mainJs.indexOf("ipcMain.on('pet:drag-move'", startIdx));
  ok(startBlock.includes('dragController.beginDrag({') && startBlock.includes('stableOuter: useLock') && startBlock.includes('Math.abs(box.width - lock.width) <= 8') && startBlock.includes('syncDragMirror()'),
    'pet:drag-start：一次读 getBounds；与 windowOuterLock 差在正常 ±8px 取整内用锁值夹定，否则只捕获这一次 box；dragGrab/offset 由 beginDrag 产出');
  const refreshStart = mainJs.indexOf('function refreshDragOffsetFromGrab()');
  const refreshEnd = mainJs.indexOf('function reconcileDragAfterWindowChange', refreshStart);
  const refreshBody = refreshStart >= 0 && refreshEnd > refreshStart ? mainJs.slice(refreshStart, refreshEnd) : '';
  ok(refreshBody.includes('dragSession.outer.width') && refreshBody.includes('dragSession.outer.height') && !refreshBody.includes('getBounds('),
    'refreshDragOffsetFromGrab 只按 dragSession.grab × dragSession.outer（稳定外框）重算 offset，不读 getBounds');
  ok(mainJs.includes('if (dragging && dragSession) {') && mainJs.includes('const nextOuter = windowOuterLockNow()') && mainJs.includes('if (nextOuter) dragController.resizeDrag(dragSession, nextOuter);') && mainJs.includes('拖动中按新稳定外框重算抓取偏移'),
    'applyFormWindowSize：仅拖动中形态/尺寸真的变化时用刚锁定的 windowOuterLock 调 resizeDrag 更新稳定外框并重算 offset；平时拖动走不到这里');
  ok(mainJs.includes("if (menuOpen) closeMenu('drag-start');") && mainJs.includes("hideWrench('drag-start');"),
    '拖动开始立即收起功能键窗（菜单开着也能从按住角色拖动开始）');
  const finishIdx2 = mainJs.indexOf("function finishDrag(reason = 'end') {");
  const finishBlock2 = mainJs.slice(finishIdx2, mainJs.indexOf("ipcMain.on('pet:drag-start'", finishIdx2));
  ok(finishBlock2.includes('dragController.endDrag(session, { wantSize, curSize, formNow: currentForm(), displayNow, cursor: cursorAtEnd, tolerance: WINDOW_SIZE_TOLERANCE })') && finishBlock2.includes('if (endInfo && endInfo.needsResize) {') && finishBlock2.includes('dragEndResizeCount += 1') && !/if \(Math\.abs\(curSize\.width - wantSize\.width\) > WINDOW_SIZE_TOLERANCE/.test(finishBlock2),
    'finishDrag：仅在 endDrag 判定「形态/目标/跨屏真的变了且超容差」才校正尺寸；普通拖动绝不 drag-end 重置（不再有 contentSize>tolerance 就重置的旧分支），并计数供验收');
  ok(finishBlock2.includes('windowOuterLockNow()') && finishBlock2.includes('endInfo.grabAtEnd.fx * outer.width') && finishBlock2.includes('endInfo.cursorAtEnd.x'),
    '拖动中确实变形态后的松手校正：用 windowOuterLock（稳定外框）按抓取比例把窗口放到光标下，再走贴地');

  // 假 BrowserWindow（175% DPI 取整漂移）：每次 getBounds 返回比上次设定大 1~5px/累计增长；moveDrag 不该调用它。
  const dragCtl = require(path.join(PET_APP, 'src', 'drag-controller.js'));
  const makeFakeWin = (initial) => {
    const win = {
      bounds: { ...initial }, getBoundsCalls: 0, setBoundsCalls: 0, setPositionCalls: 0, drift: 0, destroyed: false,
      getBounds() {
        this.getBoundsCalls += 1;
        this.drift += 0.7; // 模拟 175% DPI 每次读 getBounds 的取整/累计放大（1~5px）
        const extra = Math.min(9, Math.round(this.drift));
        return { x: this.bounds.x + (this.bounds.width > 0 ? 1 : 0), y: this.bounds.y, width: this.bounds.width > 0 ? this.bounds.width + extra : 0, height: this.bounds.height > 0 ? this.bounds.height + extra : 0 };
      },
      setBounds(r) { this.setBoundsCalls += 1; this.bounds = { x: Math.round(r.x), y: Math.round(r.y), width: r.width, height: r.height }; },
      setPosition(x, y) { this.setPositionCalls += 1; this.bounds.x = Math.round(x); this.bounds.y = Math.round(y); },
      getContentSize() { return [this.bounds.width - 6, this.bounds.height - 6]; },
      isDestroyed() { return this.destroyed; },
    };
    return win;
  };
  // ① 正常连续拖动 100 次：只 beginDrag 读一次 box（调用方读），moveDrag 不读 getBounds → 尺寸恒定、抓取点偏差 ≤1px、getBounds 不再增长
  {
    const win = makeFakeWin({ x: 300, y: 200, width: 576, height: 652 });
    const firstBox = win.getBounds(); // 模拟拖动开始读一次（第一次就带取整偏差）
    const startCursor = { x: 300 + 576 * 0.72, y: 200 + 652 * 0.38 };
    const s1 = dragCtl.beginDrag({ box: { x: 300, y: 200, width: 576, height: 652 }, cursor: startCursor, stableOuter: { width: 576, height: 652 }, target: { width: 570, height: 646 }, form: 'flash', displayId: 'disp-1' });
    ok(Boolean(s1) && s1.outer.width === 576 && s1.outer.height === 652 && Math.abs(s1.grab.fx - 0.72) < 1e-9 && Math.abs(s1.grab.fy - 0.38) < 1e-9, 'beginDrag：捕获一次稳定外框 576×652 + 光标抓取比例 .72/.38（只读这一次 box，不取 getBounds 的取整放大）');
    const readsBefore = win.getBoundsCalls; // 调用方这一次读（beginDrag 本身不读窗口）
    const driftBefore = win.drift;
    let maxDev = 0; const sizes = new Set(); const rects = [];
    for (let i = 0; i < 100; i += 1) {
      const cursor = { x: 771 + Math.round(Math.sin(i / 7) * 140), y: 566 + Math.round(Math.cos(i / 9) * 90) };
      const rect = dragCtl.moveDrag(s1, win, cursor);
      rects.push(rect);
      sizes.add(`${rect.width}x${rect.height}`);
      const devX = Math.abs((cursor.x - win.bounds.x) - s1.grab.fx * win.bounds.width);
      const devY = Math.abs((cursor.y - win.bounds.y) - s1.grab.fy * win.bounds.height);
      maxDev = Math.max(maxDev, devX, devY);
    }
    ok(sizes.size === 1 && win.setBoundsCalls === 100 && win.bounds.width === 576 && win.bounds.height === 652, '连续 100 次 moveDrag：每次 setBounds 宽高都是 576×652（唯一尺寸集合），窗口 bounds 宽高恒定，没有越拖越大', `sizes=${[...sizes].join(',')} setBounds=${win.setBoundsCalls}`);
    ok(win.getBoundsCalls === readsBefore && win.drift === driftBefore, 'moveDrag 100 次 0 次调用 getBounds（即使 fake getBounds 每次会 +1~9px 累计漂移也不受影响）', `getBoundsCalls=${win.getBoundsCalls}/${readsBefore} drift=${win.drift}/${driftBefore}`);
    ok(maxDev <= 1.01, `100 次拖动光标-抓取点偏差始终 ≤1px（实际 max=${maxDev.toFixed(3)}px）`, `maxDev=${maxDev}`);
    const reported = win.getBounds(); // 之后 fake getBounds 才报告“膨胀后”的尺寸
    ok(reported.width > win.bounds.width && win.bounds.width === 576, 'fake getBounds 之后确实报告更大尺寸（漂移模拟生效），但真实窗口 bounds 宽高仍 576×652（未被回填）');
    // 正常松手：即使 contentSize 因 DPI 取整报 336×380（与目标 330×374 差 6 > tolerance 4），只要没有形态/目标/跨屏变化 → needsResize=false（不触发 drag-end 重置）
    const endNormal = dragCtl.endDrag(s1, { wantSize: { width: 570, height: 646 }, curSize: { width: 577, height: 653 }, formNow: 'flash', displayNow: 'disp-1', cursor: { x: 771, y: 566 }, tolerance: 4 });
    ok(endNormal && endNormal.needsResize === false && endNormal.genuineChange === false && endNormal.withinTolerance === false && endNormal.reasons.sizeChanged === false && endNormal.reasons.crossScreen === false, '正常拖动松手：即便 getContentSize 报 577×653 vs 目标 570×646 超容差（DPI 取整抖动），无形态/目标/跨屏变化 → needsResize=false（无 drag-end 尺寸重置）', JSON.stringify(endNormal));
    const endSameScreen = dragCtl.endDrag(s1, { wantSize: { width: 570, height: 646 }, curSize: { width: 571, height: 647 }, formNow: 'flash', displayNow: 'disp-1', cursor: { x: 771, y: 566 }, tolerance: 4 });
    ok(endSameScreen && endSameScreen.needsResize === false && endSameScreen.withinTolerance === true, '正常拖动松手（内容 571×647 取整差 1px）→ needsResize=false');
  }
  // ② 拖动中真形态变化（flash→pro）：resizeDrag 更新一次稳定外框并按 grab 重算 offset；endDrag 只在超容差时需要校正；校正后落点按 grab 跟光标
  {
    const win2 = makeFakeWin({ x: 357, y: 318, width: 576, height: 652 });
    const s2 = dragCtl.beginDrag({ box: { x: 357, y: 318, width: 576, height: 652 }, cursor: { x: 771, y: 566 }, stableOuter: { width: 576, height: 652 }, target: { width: 570, height: 646 }, form: 'flash', displayId: 'disp-1' });
    dragCtl.moveDrag(s2, win2, { x: 771, y: 566 });
    ok(dragCtl.resizeDrag(s2, { width: 331, height: 375 }) === true && s2.outer.width === 331 && s2.sizeChanged === true && Math.abs(s2.offset.dx - s2.grab.fx * 331) < 1e-9 && Math.abs(s2.offset.dy - s2.grab.fy * 375) < 1e-9, '拖动中形态变化：resizeDrag 用新一次捕获的稳定外框 331×375，按原 grab 比例重算 offset（不再沿用旧 576×652 的像素 offset）');
    const rAfter = dragCtl.moveDrag(s2, win2, { x: 800, y: 580 });
    const devAfterX = Math.abs((800 - win2.bounds.x) - s2.grab.fx * win2.bounds.width);
    const devAfterY = Math.abs((580 - win2.bounds.y) - s2.grab.fy * win2.bounds.height);
    ok(rAfter.width === 331 && rAfter.height === 375 && win2.bounds.width === 331 && devAfterX <= 1.01 && devAfterY <= 1.01, '形态变化后继续跟手：每 tick 宽高恒 331×375、光标抓取偏差 ≤1px', `dev=${devAfterX.toFixed(2)}/${devAfterY.toFixed(2)}`);
    const endChanged = dragCtl.endDrag(s2, { wantSize: { width: 330, height: 374 }, curSize: { width: 344, height: 388 }, formNow: 'pro', displayNow: 'disp-1', cursor: { x: 800, y: 580 }, tolerance: 4 });
    ok(endChanged && endChanged.needsResize === true && endChanged.genuineChange === true && (endChanged.reasons.sizeChanged || endChanged.reasons.formChanged) && Math.abs(endChanged.grabAtEnd.fx - s2.grab.fx) < 1e-9 && endChanged.cursorAtEnd.x === 800, '拖动中真形态变化+尺寸超容差：endDrag needsResize=true（按 sizeChanged/formChanged），grab 保持原比例、cursorAtEnd 正确 → 后续用稳定外框按 grab 定位');
    // 模拟 finishDrag 校正后的落点：setCharacterContentSize 锁定的稳定外框 pro=331×375，放到光标下
    const stableAfter = { width: 331, height: 375 };
    const nx = Math.round(endChanged.cursorAtEnd.x - endChanged.grabAtEnd.fx * stableAfter.width);
    const ny = Math.round(endChanged.cursorAtEnd.y - endChanged.grabAtEnd.fy * stableAfter.height);
    const devX = Math.abs((endChanged.cursorAtEnd.x - nx) - s2.grab.fx * stableAfter.width);
    const devY = Math.abs((endChanged.cursorAtEnd.y - ny) - s2.grab.fy * stableAfter.height);
    ok(devX <= 1.01 && devY <= 1.01 && Math.abs(nx - (800 - s2.grab.fx * 331)) <= 1, '形态变化后松手：按稳定外框 331×375 × grab 定位，光标偏差 ≤1px（旧像素偏移 414 不再沿用）', `nx=${nx} ny=${ny} dev=${devX.toFixed(2)}/${devY.toFixed(2)}`);
    // 形态变了但内容尺寸已在校正后的容差内（例如 setCharacterContentSize 已把 331×375 设好）→ 不再重复 drag-end 重置
    const endWithin = dragCtl.endDrag(s2, { wantSize: { width: 330, height: 374 }, curSize: { width: 331, height: 375 }, formNow: 'pro', displayNow: 'disp-1', cursor: { x: 800, y: 580 }, tolerance: 4 });
    ok(endWithin && endWithin.genuineChange === true && endWithin.withinTolerance === true && endWithin.needsResize === false, '形态变了但当前内容尺寸已在容差内（331×375）→ needsResize=false（不重复重置/跳位）');
    // 跨屏判定：换了显示 id 且尺寸超容差 → 需要校正；没换屏/没变形态/没超容差 → 不需要
    const s3 = dragCtl.beginDrag({ box: { x: 357, y: 318, width: 331, height: 375 }, cursor: { x: 500, y: 450 }, stableOuter: { width: 331, height: 375 }, target: { width: 330, height: 374 }, form: 'pro', displayId: 'disp-A' });
    const endCross = dragCtl.endDrag(s3, { wantSize: { width: 300, height: 340 }, curSize: { width: 331, height: 375 }, formNow: 'pro', displayNow: 'disp-B', cursor: { x: 500, y: 450 }, tolerance: 4 });
    const endNoCross = dragCtl.endDrag(dragCtl.beginDrag({ box: { x: 357, y: 318, width: 331, height: 375 }, cursor: { x: 500, y: 450 }, stableOuter: { width: 331, height: 375 }, target: { width: 330, height: 374 }, form: 'pro', displayId: 'disp-A' }), { wantSize: { width: 330, height: 374 }, curSize: { width: 336, height: 380 }, formNow: 'pro', displayNow: 'disp-A', cursor: { x: 500, y: 450 }, tolerance: 4 });
    ok(endCross && endCross.needsResize === true && endCross.reasons.crossScreen === true, '跨屏（displayId 变化）且尺寸超容差 → needsResize=true（按新屏大小校正）');
    ok(endNoCross && endNoCross.needsResize === false && endNoCross.reasons.crossScreen === false, '同屏正常拖动（即使 336×380 取整抖动超容差）→ needsResize=false');
  }
  // P72-S2 R-DRAG3：地面水平锚点 currentAnchorX 必须是内容区左边 x（不是中心）；pet:hit-mask feet 变化回贴保持当前左边 x 只改 y
  const groundLib = require(path.join(PET_APP, 'src', 'ground.js'));
  const groundAnchor = require(path.join(PET_APP, 'src', 'ground-anchor.js'));
  {
    const disp = { id: '1', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1.75, primary: true };
    const winSize = { width: 331, height: 375 };
    const resolve = (windowX, feetOffset) => groundLib.resolveGround({ displays: [disp], primaryId: '1', mode: 'taskbar', feetOffset, windowSize: winSize, windowX, ownPid: process.pid, ownTitles: ['GENZAI 桌宠'] });
    // 旧 bug 复现：把中心当左边会横移约半个窗宽（497 → 662/663）
    const legacyX = groundAnchor.legacyCenterX({ x: 497, y: 484, width: 332, height: 376 });
    const legacyPlaced = resolve(legacyX, 366);
    ok(Math.abs(legacyX - 663) <= 0.5 && legacyPlaced.x === 663 && legacyPlaced.x - 497 === 166, '对照旧 bug：windowX=中心(497+166=663) 时 ground.resolveGround 会把窗口横移 +166px（与真机日志一致）', JSON.stringify({ legacyX, placed: legacyPlaced.x }));
    // 新 anchorLeftX：返回内容区左边 x，不是中心
    ok(groundAnchor.anchorLeftX({ x: 497, y: 484, width: 332, height: 376 }, disp.workArea, 331) === 497 && groundAnchor.anchorLeftX({ x: 194, y: 484, width: 332, height: 376 }, disp.workArea, 331) === 194, 'anchorLeftX 返回内容区左边 x（497→497、194→194），不是 x+width/2');
    ok(groundAnchor.anchorLeftX(null, { x: 0, width: 1920 }, 331) === 1589, 'anchorLeftX 无窗口时回退工作区右下默认位置的内容区左边 x（1920-331=1589），不是中心');
    // 拖到 x=194 / 497 后 feet 365→366 触发 changed：回贴保持 x 不变，仅 y 随脚底上移 1px
    for (const x of [194, 497]) {
      const before = resolve(x, 365); const after = resolve(x, 366);
      ok(before.x === x && after.x === x && after.y === before.y - 1 && before.y === before.groundY - 365 && after.y === after.groundY - 366, `x=${x}：feet 365→366 后 ground 贴放仍是 x=${x}（不横移），仅 y 上移 1px（脚底贴地）`, JSON.stringify({ before: { x: before.x, y: before.y }, after: { x: after.x, y: after.y }, groundY: after.groundY }));
    }
    // pet:hit-mask changed 回贴判定（main 实际使用的纯 helper）：拖动到 x=497 后松手 feet 变化 → 传左边 497，不是中心 663
    const hitState = { changed: true, dragging: false, testMode: false, form: 'human', hasWindow: true, bounds: { x: 497, y: 484, width: 332, height: 376 } };
    const hitAnchor = groundAnchor.maskRegroundAnchorX(hitState);
    const hitPlaced = hitAnchor == null ? null : resolve(hitAnchor, 366);
    ok(hitAnchor === 497 && hitPlaced && hitPlaced.x === 497 && hitPlaced.y === hitPlaced.groundY - 366, 'hit-mask changed（拖动后 x=497，feet 365→366）→ 回贴锚点=当前内容左边 497，resolveGround 后 x 仍 497 只改 y（旧实现会 x=663/中心横跳）', JSON.stringify({ hitAnchor, placedX: hitPlaced && hitPlaced.x, y: hitPlaced && hitPlaced.y }));
    for (const x of [194, 497]) {
      const p = resolve(groundAnchor.maskRegroundAnchorX({ ...hitState, bounds: { x, y: 484, width: 332, height: 376 } }), 366);
      ok(p.x === x, `hit-mask 回贴锚点 x=${x} → 贴放后仍 x=${x}`);
    }
    ok(groundAnchor.maskRegroundAnchorX({ ...hitState, dragging: true }) === null, '拖动进行中 hit-mask feet 变化不回贴（drag-controller 独占位置/尺寸，不被 feet-mask 抢走横向或纵向）');
    ok(groundAnchor.maskRegroundAnchorX({ ...hitState, changed: false }) === null && groundAnchor.maskRegroundAnchorX({ ...hitState, testMode: true }) === null && groundAnchor.maskRegroundAnchorX({ ...hitState, form: 'whale' }) === null && groundAnchor.maskRegroundAnchorX({ ...hitState, hasWindow: false }) === null, 'hit-mask 未变化/测试模式/鲸鱼/无窗口均不回贴（保持原守卫）');
    // moveToGround 无 x 时默认用 currentAnchorX（左边）→ 保持在当前左侧，不 +半宽
    const moveToGroundIdx = mainJs.indexOf('function startMotionTo(options = {})');
    const moveWindowXLine = 'windowX: options.x != null && Number.isFinite(Number(options.x)) ? Number(options.x) : currentAnchorX()';
    const moveXAt = mainJs.indexOf(moveWindowXLine);
    ok(moveToGroundIdx > 0 && moveXAt > moveToGroundIdx && moveXAt - moveToGroundIdx < 1200, 'startMotionTo（移动/回地面）无 x 时默认 windowX=currentAnchorX()（已改为左边 x）');
    const moveDefaultX = groundAnchor.anchorLeftX({ x: 497, width: 331 }, disp.workArea, 331); // 模拟 options.x 缺省时 currentAnchorX()
    const movePlaced = resolve(moveDefaultX, 365);
    ok(moveDefaultX === 497 && movePlaced.x === 497 && movePlaced.x !== groundAnchor.legacyCenterX({ x: 497, width: 331 }), 'moveToGround 无 x：以当前左边 497 为 windowX → 仍 497，不会变成中心 662/663（不 +半宽）', JSON.stringify({ moveDefaultX, placed: movePlaced.x }));
    // resolveGroundNow('taskbar') 默认不再 +width/2：currentAnchorX 已用 anchorLeftX(bounds.x)；静态确认没有中心公式
    const anchorStart = mainJs.indexOf('function currentAnchorX()');
    const anchorBlock = mainJs.slice(anchorStart, mainJs.indexOf('function resolveGroundNow', anchorStart));
    ok(anchorStart > 0 && anchorBlock.includes('groundAnchor.anchorLeftX(bounds, primaryWorkArea(), targetWindowSize().width)') && !anchorBlock.includes('bounds.width / 2') && !anchorBlock.includes('bounds.x + bounds.width'),
      'main.currentAnchorX 改用 groundAnchor.anchorLeftX（bounds.x 左边），不再返回 bounds.x + bounds.width/2');
    const maskIdx = mainJs.indexOf("ipcMain.on('pet:hit-mask'");
    const maskBlock = mainJs.slice(maskIdx, mainJs.indexOf("ipcMain.on('pet:renderer-backend'", maskIdx));
    ok(maskBlock.includes('groundAnchor.maskRegroundAnchorX({') && maskBlock.includes('bounds: contentBoundsNow()') && maskBlock.includes('const next = resolveGroundNow(groundState.mode, keepLeftX)') && maskBlock.includes("saveGroundState(next, 'feet-mask')"),
      'pet:hit-mask changed 回贴：经 maskRegroundAnchorX 取当前内容区左边 x，resolveGroundNow(mode, keepLeftX) 显式传左边（不再省略 x 走默认中心）；拖动中不回贴');
  }
  ok(/setSize\(nextWidth, nextHeight\)[\s\S]{0,600}?app\.renderer\.resize\(width, height\)/.test(live2dEngineJs),
    'Live2D setSize 调 PIXI renderer.resize 并重排 fit');
  ok(/setSize\(nextWidth, nextHeight\)[\s\S]{0,450}?size\.width = w;[\s\S]{0,200}?mask = null;/.test(frameEngineJs),
    '帧包 setSize 更新内容区并清命中掩膜');
  ok(/setSize\(nextWidth, nextHeight\)[\s\S]{0,600}?frame\.setSize\(w, h\)[\s\S]{0,200}?live2d\.setSize\(w, h\)/.test(hybridEngineJs),
    'hybrid setSize 同步帧包/Live2D 两层');
  ok(/FRAME_ACTION_TIMEOUT_MS = 5000/.test(hybridEngineJs) && /DEFAULT_ACTION_TIMEOUT_MS = 5000/.test(frameEngineJs),
    '帧动作冷启动宽限 2.4s → 5s');
  ok(/perHour: 12\b/.test(petBrainJs), 'say/act/look 每小时额度 6 → 12');
}

console.log('');
if (failed) {
  console.log(`❌ test-pet-s5 失败：${failed}/${total} 条`);
  for (const line of failures.slice(0, 20)) console.log(`  - ${line}`);
  process.exitCode = 1;
} else {
  console.log(`✅ test-pet-s5 通过：${total} 条断言`);
}
