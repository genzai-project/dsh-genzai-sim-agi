/* ============================================================================
 * 01-core —— 窗口外壳：模块加载器入口、React 依赖、API 前缀、进度条、原生「浏览」、CSS 主题层。
 * CSS 层也含 QQ / B站 / 语音 / 第三方桌宠模块的卡片布局；改这些页先看这里（网格子卡禁止 height:100%）。
 * 这一段的 `window.__ModuleLoader__.load({ id, factory })` 是 DSH 客户端插件的唯一入口。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
/**
 * GENZAI —— 客户端半边：DSH 侧栏面板与设置里的「GENZAI」控制台（Gen3：模块化 + 参数中心 + 安全中心）。
 *
 * 这是合体后唯一的设置入口。它按新导航装下：
 *   总控制台（开关 / 诊断）/ 角色之家（角色卡 / 内心活动 / 技巧 / 记忆）/
 *   平台（QQ / bilibili）/ 技能（工作 / 语音 / 扩展）/ 系统（安全 / 额度 / 更新与关于）
 *
 * 数据流：本组件 ⇄ /dsh-genzai-sim-agi/api/*（同源 fetch）⇄ 原生配置文件。
 * 不制造第二份配置：QQ 仍写 $DSH_HOME/surfcore/config.json，B站仍写
 * $DSH_HOME/surfcore/bili.config.json，跨域设置写 $DSH_HOME/surfcore/config.json。
 */
window.__ModuleLoader__.load({
  id: "dsh-genzai-sim-agi",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const {
      createElement: h,
      useCallback,
      useEffect,
      useLayoutEffect,
      useMemo,
      useRef,
      useState,
    } = React;

    const API = "/dsh-genzai-sim-agi/api";

  // 原生「浏览」：浏览器拿不到绝对路径，交给宿主进程弹 Windows 对话框。
  // 统一进度条：所有安装入口都用它（用户要求"每个安装都要能明显看到进度"）。
  function ProgressBar({ pct = 0, phase = "", err = "", indeterminate = false, style = {} }) {
    const v = Math.max(0, Math.min(100, Number(pct) || 0));
    return h("div", { style: { marginTop: "var(--qbw-space-2)", ...style } },
      h("div", { style: { display: "flex", justifyContent: "space-between", fontSize: "var(--qbw-font-md)", color: "var(--qbw-muted)", marginBottom: "var(--qbw-space-1)" } },
        h("span", null, phase || "安装中"),
        h("span", null, indeterminate ? "…" : `${v}%`)),
      h("div", { className: "qbw-progress" + (indeterminate ? " indet" : "") }, h("i", { style: { width: `${Math.max(2, v)}%` } })),
      err ? h("div", { className: "qbw-err", style: { marginTop: "var(--qbw-space-2)" } }, err) : null);
  }

  async function browseNative(mode = "dir", title = "", filter = "") {
    // filter 只接受宿主认识的枚举（如 snowluma），不把原始 filter 串传给宿主。
    const q = `mode=${mode === "file" ? "file" : "dir"}&title=${encodeURIComponent(title)}${filter ? `&filter=${encodeURIComponent(filter)}` : ""}`;
    const res = await fetch(`${API}/browse?${q}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(180000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: data?.error || `HTTP ${res.status}` };
    return data;
  }
    const CSS_TAG = "dsh-genzai-sim-agi/console.css";

    const CSS = __QBW_CSS_JSON__;

    // ── 基础工具 ────────────────────────────────────────────────────────────

