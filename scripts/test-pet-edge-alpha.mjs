#!/usr/bin/env node
// @domain voice-pet
/**
 * test-pet-edge-alpha.mjs —— P68-S1 门禁：角色窗四边 1px 环 alpha 必须为 0。
 *
 * 背景：主人反馈「窗口周围一圈方形灰边/雾状边」。透明无边框窗不应该在页面像素里
 * 留下任何边缘（DWM 层由窗口样式保证：frame:false / hasShadow:false / 无 WS_THICKFRAME）。
 * 这个门禁用离屏单张截图（`--screenshot`，窗口放虚拟屏外）验证：
 *   - DPI 100 / 175 两档（`--dpi=` 可加档）；
 *   - 四边（top/right/bottom/left）各取最外 1px 环，alphaMax / lit 必须都是 0；
 *   - 截图尺寸 = 300×340 × DPI（±2px，Windows 取整）。
 * 环统计由 pet-app 主进程 `captureTo()` 的 `edges` 给出（BGRA alpha），不在这里解 PNG。
 *
 * 找不到 Electron（data/runtime/electron-v45.0.0/electron.exe 或 GENZAI_ELECTRON_PATH）时
 * 打印 skip 并退出 0（与 pet-app/test/smoke.mjs 一致；本机验收必须真跑）。
 *
 * 运行：
 *   node scripts/test-pet-edge-alpha.mjs
 *   node scripts/test-pet-edge-alpha.mjs --dpi=1,1.5,1.75,2 --shots-dir=../_work/P68/ui
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APP_DIR = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app');
// P71-S5：窗口内容区随形态大小缩放；临时数据目录没有 settings.json → pro 默认 0.9 × 300×340 = 270×306。
const WINDOW = { width: 270, height: 306 };

// P75-S9 安静门禁：与 test-pet-motion-runtime-electron 同理，默认行为不变；
// GENZAI_TEST_NO_GUI=1 时跳过真 Electron 离屏窗口，日志明确 SKIP，不冒充已跑。
if (String(process.env.GENZAI_TEST_NO_GUI || '') === '1') {
  console.log('⏭️  SKIP test-pet-edge-alpha：GENZAI_TEST_NO_GUI=1（安静门禁；需真 Electron 时手动去掉该变量运行）');
  process.exit(0);
}

const argv = process.argv.slice(2);
const argValue = (name) => {
  const prefix = `--${name}=`;
  const hit = argv.find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : '';
};
const DPIS = String(argValue('dpi') || '1,1.75')
  .split(',')
  .map((item) => Number(item.trim()))
  .filter((value) => Number.isFinite(value) && value >= 1 && value <= 3);
if (!DPIS.length) {
  console.error('❌ --dpi 需要 1–3 之间的数字列表（如 1,1.75）');
  process.exit(2);
}
const SHOTS_DIR = argValue('shots-dir') ? path.resolve(argValue('shots-dir')) : '';
const KEEP_TEMP = argv.includes('--keep-temp');
// 注意：不能放 %TEMP%。本机实测 DSH 子进程里 Electron 的 userData 落 %TEMP% 会
// 在 crashpad 阶段直接退出（exit 4294930435），所以临时目录放项目外证据区，
// 跑完只删自己建的 genzai-*（不碰证据 PNG）。--scratch-dir= 可换位置。
const SCRATCH_ROOT = argValue('scratch-dir')
  ? path.resolve(argValue('scratch-dir'))
  : path.resolve(ROOT, '..', '_work', 'P68', 'ui');
const PACK_DIR = path.join(ROOT, 'data', 'pet', 'packs', 'aboutme');
const HAS_PACK = fs.existsSync(path.join(PACK_DIR, 'manifest.json'));

function findElectron() {
  const candidates = [
    process.env.GENZAI_ELECTRON_PATH,
    path.join(ROOT, 'data', 'runtime', 'electron-v45.0.0', 'electron.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'electron', 'electron.exe'),
  ].filter(Boolean);
  return candidates.find((file) => {
    try { return fs.existsSync(file); } catch { return false; }
  }) || '';
}

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const electron = findElectron();
if (!electron) {
  console.log('⏭️  没找到 Electron 运行时（data/runtime/electron-v45.0.0/electron.exe 或 GENZAI_ELECTRON_PATH），跳过边缘门禁');
  process.exit(0);
}

const SIDES = ['top', 'right', 'bottom', 'left'];

/** 离屏跑一次单张截图；返回 PET_SMOKE_JSON 报告（含 edges）。 */
function runOne(dpi) {
  fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(SCRATCH_ROOT, '.tmp-pet-edge-'));
  if (!scratch.startsWith(SCRATCH_ROOT)) throw new Error(`临时目录越界：${scratch}`);
  const dataDir = path.join(scratch, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const shotPath = path.join(scratch, `edge-dpi${Math.round(dpi * 100)}.png`);
  const args = [
    APP_DIR,
    `--data-dir=${dataDir}`,
    `--screenshot=${shotPath}`,
    '--no-sandbox',
    `--user-data-dir=${path.join(dataDir, 'profile')}`,
    `--disk-cache-dir=${path.join(dataDir, 'profile', 'cache')}`,
    `--force-device-scale-factor=${dpi}`,
  ];
  if (HAS_PACK) args.push(`--pack-dir=${PACK_DIR}`);
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      child = spawn(electron, args, {
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ dpi, scratch, shotPath, report: null, error: String(error?.message ?? error) });
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 40_000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { stdout += `\nspawn-error: ${String(error?.message ?? error)}`; });
    child.on('close', () => {
      clearTimeout(timer);
      const line = `${stdout}\n${stderr}`.split(/\r?\n/).reverse().find((item) => item.includes('PET_SMOKE_JSON'));
      let report = null;
      if (line) {
        try { report = JSON.parse(line.slice(line.indexOf('{'))); } catch { report = null; }
      }
      resolve({ dpi, scratch, shotPath, report, stdout, stderr });
    });
  });
}

function copyShot(result) {
  if (!SHOTS_DIR || !result.shotPath) return '';
  try {
    if (!fs.existsSync(result.shotPath)) return '';
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    const name = `edge-dpi${Math.round(result.dpi * 100)}.png`;
    const dest = path.join(SHOTS_DIR, name);
    fs.copyFileSync(result.shotPath, dest);
    return dest;
  } catch {
    return '';
  }
}

console.log(`🔎 角色窗四边 alpha 门禁：DPI ${DPIS.join(' / ')}（窗口 270×306 = pro 默认 0.9，帧包 ${HAS_PACK ? 'aboutme' : '缺（回退 mesh/占位）'}）`);
const results = [];
for (const dpi of DPIS) {
  const result = await runOne(dpi);
  results.push(result);
  const label = `DPI ${Math.round(dpi * 100)}%`;
  const report = result.report;
  ok(report?.ok === true, `${label}：离屏截图完成`, report ? '' : `${String(result.stdout || result.stderr || '').slice(-300)}`);
  const edges = report?.edges || null;
  ok(Boolean(edges), `${label}：报告带四边统计`);
  if (edges) {
    console.log(`   截图 ${report.width}×${report.height}px（期望 ${Math.round(WINDOW.width * dpi)}×${Math.round(WINDOW.height * dpi)}；离屏窗在 Windows 上可能多 1–2 DIP 取整，允许 +4px）`);
    console.log(`   窗口 ${JSON.stringify(report.contentSize)} DIP，页面视口 ${JSON.stringify(report.viewport)}`);
    for (const side of SIDES) {
      const stat = edges[side] || {};
      console.log(`   ${side.padEnd(6)} ${String(stat.count ?? 0).padStart(4)}px  alphaMax=${stat.alphaMax ?? '-'}  alphaMean=${stat.alphaMean ?? '-'}  lit=${stat.lit ?? '-'}`);
      ok(Number(stat.alphaMax) === 0 && Number(stat.lit) === 0,
        `${label}：${side} 边 1px 环全透明（alpha=0）`,
        `alphaMax=${stat.alphaMax} lit=${stat.lit} rgb=${(stat.rgb || []).join(',')}`);
    }
    // 尺寸只做粗护栏：离屏窗在非整数缩放（150/175%）会多出 2 DIP 透明边，
    // 生产窗（-Win32 GetWindowRect）实测 525×595 = 300×340 精确，见 R1.md。
    ok(Math.abs(Number(report.width) - WINDOW.width * dpi) <= 4
      && Math.abs(Number(report.height) - WINDOW.height * dpi) <= 4,
      `${label}：截图尺寸按 DPI 放大、无肉眼可见的多余像素`);
  }
  const shot = copyShot(result);
  if (shot) console.log(`   📸 证据：${shot}`);
  if (KEEP_TEMP) console.log(`   🧪 保留临时目录：${result.scratch}`);
  else {
    try {
      if (!result.scratch.startsWith(SCRATCH_ROOT)) throw new Error('临时目录越界');
      fs.rmSync(result.scratch, { recursive: true, force: true });
    } catch {}
  }
}

if (failures === 0) console.log(`\n✅ 角色窗四边 alpha 门禁通过（${DPIS.length} 档 DPI，四边 alpha=0）`);
else console.error(`\n❌ 角色窗四边 alpha 门禁失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
