/**
 * @file lib/dsh-compat.js
 * @role DSH 版本提示：只做“验证过/没验证过/不知道”的体检提醒，不阻塞。
 * @exports TESTED_DSH_VERSION, resolveDshVersion, assessDshVersion
 * @note 版本来自宿主环境变量：Desktop 用 `DSH_CLIENT_VERSION`，独立版用 `DSH_APP_VERSION`，
 *       旧的 `DSH_VERSION` 只作兜底；插件进程不一定拿得到，所以“不知道”也要出项。
 */
export const TESTED_DSH_VERSION = '0.3.0-rc.4';

// 为什么是 0.3.0-rc.4，而不是更老的 0.2.x（P79-S2 Q6B 拍板口径）：
// 本插件依赖的「电脑操作」（CUA）是 DSH 0.3 之后才加入的能力，0.2.x 上这部分根本不存在，
// 所以 0.2.x 不能算「已验证」。口径只写进注释，不写进用户文案（用户只看“已验证/未验证”）。
// 以后真机升级宿主，先另开一轮复验再改这个常量，不偷偷改口径。

// 2026-11-11 第三轮诊断：DSH 0.2.2 的 asar 里 `DSH_VERSION` 出现 0 次；
// 实际提供的是 Desktop `DSH_CLIENT_VERSION` 与独立版 `DSH_APP_VERSION`。
// 顺序不能反：Desktop 同时有 client/app 时，以 client 为准；旧变量只兼容更老的宿主。
const VERSION_ENV_KEYS = Object.freeze(['DSH_CLIENT_VERSION', 'DSH_APP_VERSION', 'DSH_VERSION']);

function normalizeVersion(value) {
  return String(value ?? '').trim().replace(/^v/i, '');
}

export function resolveDshVersion(env = process.env) {
  for (const key of VERSION_ENV_KEYS) {
    const value = String(env?.[key] ?? '').trim();
    if (value) return value;
  }
  return '';
}

/**
 * @param {string} version
 * @returns {{level:'ok'|'warn', detail:string, fix:string}}
 */
export function assessDshVersion(version) {
  const value = String(version ?? '').trim();
  if (!value) {
    return {
      level: 'warn',
      detail: '没拿到 DSH 版本（DSH_CLIENT_VERSION / DSH_APP_VERSION 未设置）；不影响使用，升级后先看插件体检',
      fix: '升级 DSH 后到「诊断 → 插件体检」看工具面；不需要现在处理',
    };
  }
  if (normalizeVersion(value) === normalizeVersion(TESTED_DSH_VERSION)) {
    return { level: 'ok', detail: `当前 ${value}（已验证）`, fix: '' };
  }
  return {
    level: 'warn',
    detail: `当前 ${value}；本插件只在 ${TESTED_DSH_VERSION} 上验证过（电脑操作等 0.3+ 能力依赖该版本）；升级后先看插件体检`,
    fix: '打开左侧栏 GENZAI → 诊断 → 插件体检；必要时回退到已验证版本',
  };
}
