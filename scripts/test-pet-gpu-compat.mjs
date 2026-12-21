#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * EXTRA-05：桌宠透明窗 GPU 合成兼容开关回归（纯 Node，不启动 Electron、不读真实数据）。
 *
 * 钉住：
 *   · 默认（无 opt-in）调用 app.disableHardwareAcceleration() 恰好一次；
 *   · --pet-gpu 或 GENZAI_PET_GPU=1 显式 opt-in 时完全不调用；
 *   · 只有精确的 1 / --pet-gpu 算 opt-in（0、空、true 等不算）；
 *   · main.js 的调用位于顶层、whenReady 之前；main.js 不再直接调用 disableHardwareAcceleration；
 *   · 宿主 pet-runtime spawn 时继承 process.env，环境变量 opt-in 能传到桌宠进程。
 *
 * 运行：node scripts/test-pet-gpu-compat.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import gpuCompat from '../plugins/dsh-genzai-sim-agi/pet-app/src/gpu-compat.js';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const eq = (actual, expected, label) => ok(actual === expected, label, `（实际 ${JSON.stringify(actual)}）`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'main.js');
const RUNTIME = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'pet-runtime.js');
const mainSrc = fs.readFileSync(MAIN, 'utf8');
const runtimeSrc = fs.readFileSync(RUNTIME, 'utf8');
const { gpuOptIn, applyGpuCompat, GPU_ENV, GPU_FLAG } = gpuCompat;

const makeApp = () => {
  const calls = [];
  return {
    calls,
    disableHardwareAcceleration() { calls.push('disableHardwareAcceleration'); },
  };
};

// ── 1) 开关判定（纯函数）─────────────────────────────────────────────────
eq(GPU_ENV, 'GENZAI_PET_GPU', '环境变量名固定为 GENZAI_PET_GPU');
eq(GPU_FLAG, '--pet-gpu', '命令行开关固定为 --pet-gpu');
eq(gpuOptIn({ args: ['C:/app/pet-app', '--data-dir=x'], env: {} }), false, '默认不 opt-in');
eq(gpuOptIn({ args: ['C:/app/pet-app'], env: { GENZAI_PET_GPU: '0' } }), false, 'GENZAI_PET_GPU=0 不算 opt-in');
eq(gpuOptIn({ args: ['C:/app/pet-app'], env: { GENZAI_PET_GPU: 'true' } }), false, 'GENZAI_PET_GPU=true 不算 opt-in（只认 1）');
eq(gpuOptIn({ args: ['C:/app/pet-app'], env: { GENZAI_PET_GPU: '' } }), false, '空环境变量不算 opt-in');
eq(gpuOptIn({ args: ['C:/app/pet-app'], env: { GENZAI_PET_GPU: '1' } }), true, 'GENZAI_PET_GPU=1 显式 opt-in');
eq(gpuOptIn({ args: ['C:/app/pet-app', '--pet-gpu'], env: {} }), true, '--pet-gpu 显式 opt-in');
eq(gpuOptIn({ args: ['C:/app/pet-app', '--pet-gpu'], env: { GENZAI_PET_GPU: '0' } }), true, '--pet-gpu 优先于环境变量 0');
eq(gpuOptIn({ args: ['C:/app/pet-app', '--pet-gpu=1'], env: {} }), false, '只认精确的 --pet-gpu（不猜 --pet-gpu=1）');

// ── 2) 对 Electron app 的实际调用（mock）──────────────────────────────────
{
  const app = makeApp();
  const res = applyGpuCompat(app, { args: ['C:/app/pet-app', '--data-dir=x'], env: {} });
  eq(app.calls.length, 1, '默认调用 disableHardwareAcceleration 恰好一次');
  eq(app.calls[0], 'disableHardwareAcceleration', '默认调用的是 app.disableHardwareAcceleration');
  eq(res.gpu, false, '默认返回 gpu=false');
  eq(res.hardwareAccelerationDisabled, true, '默认返回 hardwareAccelerationDisabled=true');
}
{
  const app = makeApp();
  const res = applyGpuCompat(app, { args: ['C:/app/pet-app', '--pet-gpu'], env: {} });
  eq(app.calls.length, 0, '--pet-gpu 时不调用 disableHardwareAcceleration');
  eq(res.gpu, true, '--pet-gpu 返回 gpu=true');
  eq(res.hardwareAccelerationDisabled, false, '--pet-gpu 返回 hardwareAccelerationDisabled=false');
}
{
  const app = makeApp();
  const res = applyGpuCompat(app, { args: ['C:/app/pet-app'], env: { GENZAI_PET_GPU: '1' } });
  eq(app.calls.length, 0, 'GENZAI_PET_GPU=1 时不调用 disableHardwareAcceleration');
  eq(res.gpu, true, 'GENZAI_PET_GPU=1 返回 gpu=true');
  eq(res.hardwareAccelerationDisabled, false, 'GENZAI_PET_GPU=1 返回 hardwareAccelerationDisabled=false');
}
{
  const app = makeApp();
  applyGpuCompat(app, { args: ['C:/app/pet-app', '--pet-gpu', '--data-dir=y'], env: { GENZAI_PET_GPU: '1' } });
  eq(app.calls.length, 0, '两个 opt-in 同时给出仍不禁用 GPU');
}

// ── 3) 静态：调用位置/次数/单一入口 ───────────────────────────────────────
const requireAt = mainSrc.indexOf("const gpuCompat = require('./gpu-compat');");
const argsAt = mainSrc.indexOf('const ARGS = process.argv.slice(1);');
const callAt = mainSrc.indexOf('const PET_GPU = gpuCompat.applyGpuCompat(app, { args: ARGS, env: process.env });');
const readyAt = mainSrc.indexOf('app.whenReady().then(');
ok(requireAt > 0, 'main.js 引入 ./gpu-compat');
ok(argsAt > requireAt, 'ARGS 在 gpu-compat 引入之后定义');
ok(callAt > argsAt, 'applyGpuCompat 在 ARGS 定义之后调用');
ok(readyAt > 0 && callAt < readyAt, 'applyGpuCompat 调用早于 app.whenReady()');
ok(callAt > 0 && (mainSrc.slice(0, callAt).match(/\napp\.whenReady\(/g) || []).length === 0, '调用点之前没有进入 whenReady 回调');
const callLine = mainSrc.split('\n').find((line) => line.includes('const PET_GPU = gpuCompat.applyGpuCompat'));
ok(Boolean(callLine) && callLine.startsWith('const PET_GPU = '), '调用点位于主进程顶层（行首无缩进，不在回调/条件块内）');
eq((mainSrc.match(/gpuCompat\.applyGpuCompat\(/g) || []).length, 1, 'main.js 只调用一次 applyGpuCompat');
eq((mainSrc.match(/disableHardwareAcceleration/g) || []).length, 0, 'main.js 不直接调用 disableHardwareAcceleration（统一走 gpu-compat）');
ok(mainSrc.includes('窗口合成：') && mainSrc.includes('PET_GPU.gpu'), '启动日志记录当前合成模式，便于 S9 真机核对');
ok(!mainSrc.includes('force-color-profile') && !mainSrc.includes('disable-direct-composition') && !mainSrc.includes('disable-gpu-compositing'), '没有叠加未证实的 Chromium 色彩/合成开关');

// ── 4) 宿主启动链：环境变量 opt-in 可继承 ─────────────────────────────────
ok(runtimeSrc.includes('...process.env,'), 'pet-runtime spawn 桌宠时继承 process.env');
ok(!runtimeSrc.includes('GENZAI_PET_GPU:'), 'pet-runtime 不覆盖/清掉 GENZAI_PET_GPU（用户可显式 GENZAI_PET_GPU=1 恢复 GPU）');

if (failures > 0) {
  console.error(`\n❌ 桌宠 GPU 合成兼容测试失败：${failures} 项`);
  process.exit(1);
}
console.log('\n✅ 桌宠 GPU 合成兼容测试全部通过');
