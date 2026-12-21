/* ============================================================================
 * 06-modals —— 全局弹窗：更新、兼容体检、闸门告警、限额报告、错误详情。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */

    function ErrorModal({ title, message, hint, tried, actions = [], disabled, onClose }) {
      return h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) onClose?.(); } },
        h("div", { className: "qbw-modal" },
          h("h3", null, "⚠️ " + (title || "操作失败")),
          message ? h("p", null, message) : null,
          hint ? h("p", { className: "qbw-hint" }, hint) : null,
          (tried || []).length
            ? h("details", { style: { marginTop: "var(--qbw-space-1)" } },
              h("summary", { style: { cursor: "pointer", fontSize: "var(--qbw-font-md)", opacity: 0.8 } }, `试过 ${tried.length} 个位置（点开看）`),
              h("ul", { style: { margin: "var(--qbw-space-2) 0 0", paddingLeft: "var(--qbw-space-4)", fontSize: "var(--qbw-font-sm)", lineHeight: "1.5", wordBreak: "break-all" } },
                tried.map((p, i) => h("li", { key: i }, p))))
            : null,
          h("div", { className: "qbw-actions" },
            ...(actions || []).map((a) => h(Btn, {
              key: a.label, ...(a.kind ? { kind: a.kind } : {}), disabled: disabled || a.disabled, onClick: a.onClick,
            }, a.label)),
            h(Btn, { kind: "qbw-btn2", onClick: onClose }, "关闭"))));
    }

    /**
     * 限额报告卡：闸门事件里的「限额/超时」不是普通失败，而是某个设置上限把动作挡住了。
     * v1.0 把「需要你处理的提醒」放在诊断页；这里只负责把 limit 事件说明白，并给
     * 「去改设置 / 知道了 / 永久不再显示」三个下一步。不弹窗、不阻塞。
     */
    function LimitReportCard({ events = [], goTab, onAck, onMute }) {
      if (!events.length) return null;
      return h("div", { className: "qbw-card", style: { borderColor: "var(--qbw-warn-line)", marginTop: "var(--qbw-space-2)" } },
        h("h4", null, "错误报告 / 限制提醒 ", h("span", { className: "qbw-badge warn" }, `${events.filter((ev) => !ev.ack).length} 条未确认`)),
        h("p", { className: "qbw-hint" }, "这些不是“随便失败了”：是某个设置上限或超时把动作挡住了。这里不弹窗；你可以去改设置，或确认这是你有意设的限制。"),
        events.slice(0, 8).map((ev) => h("div", { key: ev.id, className: "qbw-item", style: { marginTop: "var(--qbw-space-2)" } },
          h("div", null,
            h("div", { className: "qbw-label" }, ev.reason?.message || ev.event, h("span", { className: "qbw-badge" }, ev.ack ? "已确认" : "未确认")),
            h("div", { className: "qbw-hint" }, ev.recommendation || ev.impact || ""),
            ev.evidence?.path ? h("div", { className: "qbw-hint" }, "设置位置：" + ev.evidence.path) : null,
            ev.evidence?.setting ? h("div", { className: "qbw-hint" }, `配置项：${ev.evidence.setting} · 当前 ${ev.evidence.current ?? "?"} / 上限 ${ev.evidence.limit ?? "?"}`) : null),
          h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: "var(--qbw-space-1)", paddingTop: "0" } },
            h(Btn, { kind: "qbw-btn2", onClick: () => goTab?.(ev.evidence?.tab || "qq") }, "去改设置"),
            ev.ack ? null : h(Btn, { kind: "qbw-btn2", onClick: () => onAck?.(ev.id) }, "知道了（本限制提醒）"),
            ev.ack ? null : h(Btn, { kind: "qbw-btn2", onClick: () => onMute?.(ev) }, "永久不再显示")))));
    }

    /**
     * 插件冲突体检报告：只读结果；必须写出「未覆盖项」，避免把「没查到」当成「兼容」。
     * 入口在「更新与关于」页（v1.0 IA），不弹开关页旧卡。
     */
    function CompatModal({ report, error, onClose, onRetry, busy, toast }) {
      const issues = Array.isArray(report?.issues) ? report.issues : [];
      const sevLabel = { blocker: "阻断", high: "高风险", warn: "警告", info: "信息" };
      const confLabel = { confirmed: "已确认", inferred: "按已知规则推断", unknown: "未覆盖/未知" };
      const copy = async () => {
        try {
          await navigator.clipboard.writeText(JSON.stringify(report ?? error, null, 2));
          toast?.("✓ 报告已复制");
        } catch (e) {
          toast?.(`✗ 复制失败：${e.message}；请截图报告`);
        }
      };
      const issueRows = issues.map((it, i) => h("div", {
        key: `${it.code}-${i}`,
        style: { border: "var(--qbw-border) solid var(--qbw-line-soft)", borderRadius: "var(--qbw-radius-sm)", padding: "var(--qbw-space-2)", marginTop: "var(--qbw-space-2)" },
      },
        h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "center", flexWrap: "wrap" } },
          h("b", null, it.title || it.code),
          h("span", { className: "qbw-badge " + (it.severity === "blocker" || it.severity === "high" ? "bad" : "warn") },
            `${sevLabel[it.severity] ?? it.severity} · ${confLabel[it.confidence] ?? it.confidence}`),
          h("span", { className: "qbw-hint" }, it.code)),
        h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, `影响：${it.impact || "未说明"}`),
        h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, `建议：${it.recommendation || "未说明"}`),
        it.evidence ? h("details", { style: { marginTop: "var(--qbw-space-1)" } },
          h("summary", { className: "qbw-hint" }, "证据"),
          // 结构尺寸：证据原文预览最多 150px 高（超出滚动），不属间距刻度。
          h("pre", { className: "qbw-out", style: { maxHeight: "150px", overflow: "auto", marginTop: "var(--qbw-space-1)", whiteSpace: "pre-wrap", wordBreak: "break-all" } },
            JSON.stringify(it.evidence, null, 2))) : null));
      const unknown = report?.coverage?.unknownBundles ?? [];
      return h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget && !busy) onClose?.(); } },
        // 结构尺寸：冲突体检弹窗宽 min(720px, 94vw) / 高 86vh（不属间距/字号刻度）。
        h("div", { className: "qbw-modal", style: { width: "min(720px, 94vw)", maxHeight: "86vh", overflow: "auto" } },
          h("h3", null, error ? "插件体检失败" : "插件冲突体检"),
          error ? h("div", null,
            h("div", { className: "qbw-err" }, `${error.code ? `（${error.code}）` : ""}${error.message}`),
            h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, error.hint || "确认 DSH 已安装、profile 可读后重试。"))
            : h("div", null,
              h("div", { className: "qbw-hint" },
                report?.ok
                  ? "未发现已知冲突。注意：这不等于“兼容”，未覆盖项见下。"
                  : "发现需要处理的风险；报告只读，不会自动改配置。"),
              h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
                `profile：${report?.profile?.name ?? "未知"} · GENZAI ${report?.versions?.genzai ?? (report?.versions?.surfcore ? `旧代（surfcore ${report.versions.surfcore}）` : "?")} · DSH ${report?.versions?.dsh ?? "未知"} · ${report?.scannedAt ?? ""}`),
              h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
                `已看：${report?.coverage?.packages ?? 0} 个包 / ${report?.coverage?.bundles?.length ?? 0} 个 bundle；已知工具 ${report?.coverage?.toolsKnown?.length ?? 0} 个`),
              unknown.length ? h("div", { className: "qbw-hint", style: { color: "var(--qbw-warn-text)", marginTop: "var(--qbw-space-1)" } },
                `未枚举工具的插件 ${unknown.length} 个：${unknown.map((x) => x.name).join("、")}`) : null,
              (report?.coverage?.unchecked ?? []).length
                ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, `未检查：${report.coverage.unchecked.join("、")}`)
                : null,
              h("div", { style: { marginTop: "var(--qbw-space-2)" } }, issues.length ? issueRows : h("div", { className: "qbw-hint" }, "没有已知问题。"))),
          h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-3)" } },
            h(Btn, { kind: "qbw-btn2", onClick: copy, disabled: !report && !error }, "复制报告"),
            h(Btn, { kind: "qbw-btn2", onClick: onRetry, disabled: !!busy }, busy === "compat" ? "体检中…" : "重新体检"),
            h(Btn, { onClick: onClose, disabled: !!busy }, "关闭"))));
    }
