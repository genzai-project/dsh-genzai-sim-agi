/**
 * @file plugins/dsh-genzai-sim-agi/lib/services/identity-switch.js
 * @role P60-R8：运行身份的**唯一写入口**——先写 fleet 真源，再写 current 镜像
 * @exports createIdentitySwitch
 * @depends 无（fleet / 核心 switchCharacter 全部注入）
 *
 * 为什么不会“两边不一致”：
 *   1) 顺序固定：先 `fleet.setForeground(id)`（真源、带备份/校验），成功后才 `switchCharacter(id)`
 *      写 `current.json` 镜像（epoch+1）。fleet 写失败 → 镜像根本不动；
 *   2) 镜像写失败 → 尽力把 fleet 写回原 foreground，并返回错误码 `IDENTITY_MIRROR`；
 *      即使回滚也失败，**读**永远以 fleet 为准（`readCurrentCharacter()` 的解析顺序），
 *      所以运行身份仍然一致，只是镜像落后——下次 activate 的一次性迁移会补齐；
 *   3) 两条上层写路（角色卡切换 / 运行身份切换）都只经这里，不再各自写自己的指针。
 *
 * @ai 改这个文件前：① 不要改成“先写 current 再写 fleet”（fleet 失败会留下真源与镜像相反）；
 *     ② `switchToCharacter` 必须带 `force`，否则宿主先写 fleet 后镜像会被核心判成 already、不递增 epoch；
 *     ③ 错误信息不许带令牌/路径。
 */
export function createIdentitySwitch({
  fleet = null,
  switchToCharacter = null,
  now = () => Date.now(),
  pluginLog = () => {},
} = {}) {
  if (!fleet || typeof fleet.setForeground !== 'function') {
    throw new TypeError('createIdentitySwitch: 缺少 fleet.setForeground');
  }
  if (typeof switchToCharacter !== 'function') {
    throw new TypeError('createIdentitySwitch: 缺少 switchToCharacter');
  }

  /** 切身份前确保目标已启用（“写指针 + 让 TA 上线”）；已在启用状态返回 ok。 */
  function ensureEnabled(id) {
    let snapshot;
    try { snapshot = fleet.snapshot(); } catch { return { ok: true, skipped: true }; }
    const row = Array.isArray(snapshot?.characters)
      ? snapshot.characters.find((item) => String(item?.id ?? '') === id)
      : null;
    // 名册里没有这一行：交给 setForeground 给出标准 FLEET_CHARACTER_NOT_FOUND。
    if (!row || row.enabled === true) return { ok: true, skipped: true };
    if (typeof fleet.enable !== 'function') return { ok: true, skipped: true };
    return fleet.enable(id);
  }

  /**
   * @param {string} id 目标运行身份（角色 id）
   * @returns {Promise<{ok:boolean, already?:boolean, foregroundId?:string, current?:object|null,
   *                    snapshot?:object, code?:string, error?:string, hint?:string}>}
   */
  async function apply(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) {
      return { ok: false, code: 'FLEET_CHARACTER_ID', error: '缺少角色 id', hint: '传 id' };
    }
    let before;
    try { before = fleet.snapshot(); } catch { before = { foregroundId: '' }; }
    const previous = String(before?.foregroundId ?? '').trim();
    if (previous === wanted) {
      // 已在目标：只补镜像（幂等）；镜像本来就对时核心返回 already，不递增 epoch。
      const mirror = switchToCharacter(wanted, { now: now(), force: false });
      return {
        ok: true,
        already: true,
        foregroundId: wanted,
        current: mirror?.current ?? null,
        snapshot: fleet.snapshot(),
      };
    }

    const enabled = ensureEnabled(wanted);
    if (enabled && enabled.ok === false) return enabled;

    const written = fleet.setForeground(wanted);
    if (!written || written.ok !== true) {
      // 真源没写成功：镜像一个字节都不动。
      return written || { ok: false, code: 'FLEET_FOREGROUND', error: '运行身份没写成', hint: '前台没有改变' };
    }

    let mirror;
    try {
      mirror = switchToCharacter(wanted, { now: now(), force: true });
    } catch (error) {
      let rolledBack = false;
      try {
        const back = fleet.setForeground(previous);
        rolledBack = back?.ok === true;
      } catch (rollbackError) {
        pluginLog(`[identity] 镜像写失败后回滚 fleet 异常：${String(rollbackError?.message ?? rollbackError).slice(0, 160)}`);
      }
      if (!rolledBack) {
        pluginLog(`[identity] 镜像写失败且 fleet 回滚未成功；读仍以 fleet 为准（${wanted}），current.json 会在下次 activate 迁移补齐`);
      }
      return {
        ok: false,
        code: 'IDENTITY_MIRROR',
        error: `运行身份已切到「${wanted}」，但 current.json 镜像没写成：${String(error?.message ?? error).slice(0, 200)}`,
        hint: '读仍以 fleet 为准；重启 DSH 时会自动补齐镜像（迁移前会备份 current.json）',
      };
    }

    return {
      ok: true,
      already: false,
      foregroundId: wanted,
      current: mirror?.current ?? null,
      snapshot: fleet.snapshot(),
    };
  }

  return { apply };
}
