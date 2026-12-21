/**
 * @file lib/bridge-restart.js
 * @role 保存配置时的桥接重启守卫：只在桥接本来就在跑时才重启
 * @exports restartBridgeIfRunning
 * @depends (无)
 * @note 2026-11-14 修：点「保存并生效」曾无条件走 restart()，而 restart() 的步骤是
 *       stop() → start()，所以桥接本来没跑也会被拉起来，表现为“保存设置意外激活”。
 *       这里把「是否在跑」的判断收成一处，配置路由和测试共用。
 * @ai 改这个文件前：① 未运行时必须返回 skipped='not-running'，绝不能调用 restart；
 *     ② bridgeStatus 抛错按“未运行”处理（失败关闭，不启动）；
 *     ③ 不要把桥接 token/路径写进日志或返回值。
 */

/**
 * @param {{
 *   bridgeStatus: () => Promise<{running?: boolean}>,
 *   restartBridge: (options: {dshWebUrl?: string}) => Promise<any>,
 *   currentDshUrl?: () => string,
 *   notes?: string[],
 * }} deps
 * @returns {Promise<{ok: boolean, skipped?: string, restarted?: boolean, message?: string, [key: string]: any}>}
 */
export async function restartBridgeIfRunning({ bridgeStatus, restartBridge, currentDshUrl = () => '', notes = null } = {}) {
  if (typeof bridgeStatus !== 'function' || typeof restartBridge !== 'function') {
    return { ok: false, error: '缺少 bridgeStatus 或 restartBridge' };
  }
  let running = false;
  try {
    const status = await bridgeStatus();
    running = status?.running === true;
  } catch {
    // 读不到状态时按“没在跑”处理：保存只写盘，不替用户启动进程。
    running = false;
  }
  if (!running) {
    const message = '桥接本来没在运行：配置已保存，下次启动桥接时生效；本次不会自动启动。';
    if (Array.isArray(notes)) notes.push(message);
    return { ok: true, skipped: 'not-running', message };
  }
  const result = await restartBridge({ dshWebUrl: typeof currentDshUrl === 'function' ? currentDshUrl() : '' });
  return { ...(result && typeof result === 'object' ? result : { ok: true, result }), restarted: true };
}
