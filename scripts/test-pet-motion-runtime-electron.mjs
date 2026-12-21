// @domain voice-pet
// @isolated 启动隔离 Electron（临时 data-dir + 临时 user-data-dir + 夹具包），会占用窗口/GPU，不能与其他测试并行
/**
 * P72-S2 隔离 Electron gate：电脑端动作图运行时（G2 出口门）
 *
 * 在临时 data-dir / 临时 user-data-dir 里用仓库内夹具（motion-pack 的 3 个小素材 + 现场生成的
 * 最小 pro/flash 皮肤与帧包 manifest）拉起真 Electron，主进程 `--motion-selftest-out` 跑完整场景：
 * 节点循环→接边、命名路线、闸门硬打断矩阵、触摸意图、自动调度开关、坏边/坏循环/安全姿势坏回退、
 * pro→flash→pro、减少动效只用锚点、旧 chain-runner 回退。
 * 不读真实 data/pet、不碰用户设置、不重启真实桌宠；本机没有 Electron 运行时时明确 SKIP（退出 0，不冒充通过）。
 * 运行：node scripts/test-pet-motion-runtime-electron.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const APP_DIR = path.join(PLUGIN, 'pet-app');
const FIXTURE_PACK = path.join(APP_DIR, 'test', 'fixtures', 'motion-pack');
const CLIP_SRC = path.join(FIXTURE_PACK, 'clip.webm');

// P75-S9：主人在电脑前时，全量门禁里的真 Electron 自检会短暂创建系统窗口/合成表面，
// 在 Windows 175% DPI 上可能被看见成闪一下的色块，误导成桌宠残影。默认行为不变；
// 做“安静门禁”时设 GENZAI_TEST_NO_GUI=1 跳过本项（日志明确 SKIP，不冒充已跑）；
// 需要真 Electron 验证时在无人占用桌面/约定窗口去掉该环境变量单独运行。
if (String(process.env.GENZAI_TEST_NO_GUI || '') === '1') {
  console.log('⏭️  SKIP test-pet-motion-runtime-electron：GENZAI_TEST_NO_GUI=1（安静门禁；需真 Electron 时手动去掉该变量运行）');
  process.exit(0);
}

function findElectron() {
  const env = String(process.env.GENZAI_PET_ELECTRON || '').trim();
  const candidates = [
    env,
    path.join(ROOT, 'data', 'runtime', 'electron-v45.0.0', 'electron.exe'),
    path.join(ROOT, 'data', 'runtime', 'electron-v45.0.0', 'electron'),
  ].filter(Boolean);
  for (const file of candidates) { try { if (fs.statSync(file).isFile()) return file; } catch { /* next */ } }
  return '';
}

const electron = findElectron();
if (!electron) {
  console.log('⏭️  SKIP test-pet-motion-runtime-electron：本机未找到 Electron 运行时（data/runtime/electron-v45.0.0/electron.exe）；真 Electron 播放未验证，不冒充通过。');
  process.exit(0);
}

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

// 用工作区外 _work（存在时）而不是 %TEMP%：本机实测 Chromium 的 GPU/缓存子进程在 %TEMP% 下会被 ACL 拒（0x5）。
const workspace = path.resolve(ROOT, '..');
const base = fs.existsSync(path.join(workspace, '_work')) ? path.join(workspace, '_work', 'P72', 's2', 'tmp') : os.tmpdir();
fs.mkdirSync(base, { recursive: true });
const tmpRoot = fs.mkdtempSync(path.join(base, 'genzai-s2-e2e-'));

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function buildFixtureData(dataDir) {
  const clip = fs.readFileSync(CLIP_SRC);
  const pack = (id, actions) => {
    const dir = path.join(dataDir, 'packs', id);
    fs.mkdirSync(dir, { recursive: true });
    for (const action of actions) fs.writeFileSync(path.join(dir, `${action}.webm`), clip);
    writeJson(path.join(dir, 'manifest.json'), {
      schema: 1, id, name: `P72-S2 fixture ${id}`, license: { name: 'fixture', commercialUse: false },
      actions: actions.map((action) => ({ id: action, file: `${action}.webm`, label: action, loop: true, oneShot: false })),
      phaseActions: Object.fromEntries(actions.map((action) => [action, 'idle'])),
      expressions: {},
    });
  };
  const proActions = ['idle', 'sit', 'sleep', 'walk', 'pat', 'work', 'wave', 'stretch', 'shy'];
  const flashActions = ['idle', 'sit', 'sleep', 'walk', 'stretch', 'eat', 'pat', 'think', 'wave', 'work', 'shy', 'play'];
  pack('pro', proActions);
  pack('flash', flashActions);
  const skin = (id, form, packId, actionMap) => {
    const dir = path.join(dataDir, 'skins', id);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, 'skin.json'), {
      schema: 2, id, name: `fixture ${id}`, version: '0.0.1',
      license: { name: 'fixture only', commercialUse: false, attribution: 'P72-S2 isolated gate fixture', sources: [] },
      form: form === 'flash' ? 'flash' : 'pro',
      backends: { frame: { pack: packId } },
      actions: Object.fromEntries(actionMap.map((action) => [action, { frame: action }])),
      expressions: {},
      transition: { ms: 120, style: 'fade' },
    });
  };
  skin('pro-skin', 'pro', 'pro', ['idle', 'walk', 'sit', 'sleep', 'pat', 'work', 'wave', 'shy']);
  skin('flash', 'flash', 'flash', ['idle', 'walk', 'run', 'sit', 'sleep', 'pat', 'wave', 'work', 'shy', 'play', 'stretch', 'eat', 'think']);
  writeJson(path.join(dataDir, 'settings.json'), {
    version: 2, enabled: true, scale: 0.9,
    skin: { id: 'pro-skin', backend: 'frame', transitionMs: 120 },
    quiet: { enabled: false, from: '23:00', to: '08:00' },
    motionGraph: { enabled: true, auto: false, pack: '' },
  });
}

let exitCode = -1;
let timedOut = false;
let result = null;
let logText = '';
try {
  const dataDir = path.join(tmpRoot, 'data');
  const profile = path.join(tmpRoot, 'profile');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profile, { recursive: true });
  buildFixtureData(dataDir);
  const outFile = path.join(tmpRoot, 'selftest.json');
  const logFile = path.join(tmpRoot, 'electron.log');
  const fd = fs.openSync(logFile, 'a');
  const args = [
    APP_DIR, '--no-sandbox',
    `--host-file=${path.join(tmpRoot, 'host.json')}`,
    `--data-dir=${dataDir}`,
    `--user-data-dir=${profile}`,
    `--disk-cache-dir=${path.join(profile, 'cache')}`,
    `--motion-graph-dir=${FIXTURE_PACK}`,
    `--motion-selftest-out=${outFile}`,
  ];
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.GENZAI_PET_MOTION_GRAPH;
  delete env.GENZAI_PET_MOTION_PACK;
  // 本用例验的是动作图状态机与 Electron 时间窗，不是 Windows 软件合成性能：
  // 显式走 GPU 路径，避免默认软件合成拖慢自检里依赖 7.2s/1.2s 窗口的断言；
  // 默认软件合成由 test-pet-gpu-compat / 隔离 offscreen smoke 单独覆盖。
  env.GENZAI_PET_GPU = '1';
  const started = Date.now();
  const child = spawn(electron, args, { cwd: APP_DIR, env, stdio: ['ignore', fd, fd], windowsHide: true });
  const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* ignore */ } }, 150000);
  exitCode = await new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve(code ?? signal));
    child.on('error', () => resolve(-1));
  });
  clearTimeout(timer);
  fs.closeSync(fd);
  try { result = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch { result = null; }
  try { logText = fs.readFileSync(logFile, 'utf8'); } catch { logText = ''; }
  const evidenceOut = process.env.GENZAI_MOTION_E2E_OUT;
  if (evidenceOut && result) { try { fs.writeFileSync(evidenceOut, JSON.stringify({ ...result, exitCode, timedOut, elapsedMs: Date.now() - started }, null, 2)); } catch { /* 证据可选 */ } }
  ok(!timedOut, '隔离 Electron 在 150s 内自行退出（没有卡死）');
  ok(exitCode === 0, '隔离 Electron 自检退出码 0', `exit=${exitCode}`);
  ok(result && result.ok === true, '自检结果 JSON ok=true', result ? result.checks?.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join(' | ') : `无结果；日志尾部：${logText.slice(-400)}`);
  const checks = result && Array.isArray(result.checks) ? result.checks : [];
  ok(checks.length >= 35, `自检项数量 ≥ 35（实际 ${checks.length}）`);
  for (const c of checks) ok(c.ok === true, `selftest: ${c.name}`, c.ok ? '' : c.detail);
  const names = new Set(checks.map((c) => c.name));
  for (const must of ['route-switches-flash', 'flash-edge-video-played', 'flash-loop-video-played', 'route-done-returns-pro', 'hard-interrupt-matrix', 'task-gate-stops-legacy-move', 'touch-intent-pat', 'auto-runs-edges', 'bad-edge-pruned', 'bad-loop-prunes-pose', 'reduce-motion-anchor-only', 'fatal-falls-back-pro', 'legacy-chain-runner-after-fallback',
    // P72 动态时长（S6 DURATION-DESIGN 正式接线）：边 rate/wallMs 计划、cycle 圈数计划、ended 确认到站、eat cycle、reduce-motion 计划
    'tempo-edge-plan-rate-wall', 'tempo-cycle-pose-loops', 'tempo-edge-arrives-with-ended-confirm', 'tempo-eat-cycle-plan', 'tempo-reduce-motion-flag', 'tempo-reduced-plan-static']) {
    ok(names.has(must), `覆盖必需场景：${must}`);
  }
  const packInfo = result && result.pack ? result.pack : {};
  ok(packInfo.packId === 'p72-s2-fixture' && packInfo.graphRev === 's2-pack-1', '夹具运行包 id/rev 对得上', JSON.stringify(packInfo));
} catch (error) {
  ok(false, 'gate 异常', String(error && error.stack || error).slice(0, 500));
} finally {
  try {
    const resolved = path.resolve(tmpRoot);
    if (resolved.startsWith(path.resolve(base) + path.sep) && path.basename(resolved).startsWith('genzai-s2-e2e-')) fs.rmSync(resolved, { recursive: true, force: true });
  } catch { /* ignore */ }
}

console.log(`\n${failed === 0 ? '✅' : '❌'} test-pet-motion-runtime-electron：${total - failed}/${total} 通过${failed ? `（失败 ${failed}）` : ''}`);
if (failed) { for (const line of failures) console.log(`  - ${line}`); process.exit(1); }
