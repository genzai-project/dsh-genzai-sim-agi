/* ============================================================================
 * 05c-capability-helpers —— 能力目录的前端专属辅助（手写，不是数据副本）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 数据在 05b-capabilities.js（由 scripts/gen-capabilities.mjs 从后端
 * `src/capabilities/catalog.js` 生成）；这里只做 `17-app.js` 需要的派生：
 *   · NAV 三元组 `[id, label, icon]`（左侧栏「技能」组前三项，顺序 = 目录顺序）
 *   · PAGES 元信息 `{ title, desc }`（三个能力页的标题/描述）
 * 改能力页的标签/图标/标题/描述请改后端目录，然后重跑生成器；不要在这里手写数据。
 * ========================================================================== */
    const CAPABILITY_NAV = Object.freeze(CAPABILITY_CATALOG.map(
      (cap) => Object.freeze([cap.id, cap.label, cap.icon]),
    ));
    const CAPABILITY_PAGES = Object.freeze(Object.fromEntries(
      CAPABILITY_CATALOG.map((cap) => [cap.id, Object.freeze({ title: cap.page.title, desc: cap.page.desc })]),
    ));

    /** NAV 三元组：`[id, label, icon]`，直接展开进 17-app 的 items。 */
    function capabilityNavItems() {
      return CAPABILITY_NAV;
    }

    /** PAGES 的标题/描述：直接展开进 17-app 的 PAGES。 */
    function capabilityPageMetas() {
      return CAPABILITY_PAGES;
    }
