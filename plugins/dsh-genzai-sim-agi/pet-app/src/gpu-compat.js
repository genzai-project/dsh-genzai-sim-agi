'use strict';

/**
 * EXTRA-05（2026-12-19）：桌宠透明窗的 Windows 合成兼容开关。
 *
 * 默认走 Chromium 软件合成：在 app ready 之前调用 app.disableHardwareAcceleration()，
 * 绕开 Windows 上 ANGLE/D3D11 + DirectComposition 的透明/分层窗旧表面残留路径。
 * 需要性能排查或怀疑软件合成拖慢 Live2D 时，显式启用 GPU：
 *   · 环境变量 GENZAI_PET_GPU=1（宿主 spawn 桌宠时会继承）
 *   · 或启动参数 --pet-gpu
 * 这个模块只做「开关判定 + 调用 app」；不碰任何配置/用户数据。
 */

const GPU_ENV = 'GENZAI_PET_GPU';
const GPU_FLAG = '--pet-gpu';

/** 是否显式 opt-in 恢复 GPU。args 默认与 main.js 同一口径：process.argv.slice(1)。 */
function gpuOptIn(options = {}) {
  const args = Array.isArray(options.args) ? options.args : [];
  const env = options.env && typeof options.env === 'object' ? options.env : {};
  if (args.includes(GPU_FLAG)) return true;
  return String(env[GPU_ENV] == null ? '' : env[GPU_ENV]).trim() === '1';
}

/**
 * 在 app ready 之前调用：默认禁用硬件加速；显式 opt-in 时完全不碰 GPU 设置。
 * 返回 { gpu, hardwareAccelerationDisabled }，供启动日志与静态测试核对。
 */
function applyGpuCompat(app, options = {}) {
  const gpu = gpuOptIn(options);
  if (!gpu) {
    if (!app || typeof app.disableHardwareAcceleration !== 'function') {
      throw new TypeError('applyGpuCompat: app.disableHardwareAcceleration 不可用');
    }
    app.disableHardwareAcceleration();
  }
  return { gpu, hardwareAccelerationDisabled: !gpu };
}

module.exports = { GPU_ENV, GPU_FLAG, gpuOptIn, applyGpuCompat };
