/* ============================================================================
 * 07a-health-banner —— 「开关」页最顶部的看护横幅（P60-R3；P77-S7 按当前适用性过滤）
 *
 * 数据：只读 `GET /api/health-events?limit=5&includeAcked=0`（内部还是同一个
 *       data/gate-events.jsonl，只挑 gate='health' 的行）。
 * 适用性（CONTRACT §1.2）：服务端给每条事件标 `applicable`（停用/未启用子系统的历史事件不适用）；
 *       横幅只对当前适用的事件染色、显示、确认。关闭子系统的历史 probe-down / wake-suspended
 *       不再顶红条、不计入 counts.unacked；重新启用后仍未确认的真实断线会重新适用。
 * 渲染：没有适用的红/黄事件时**整条不渲染**，不占位；红 = 断了 / 唤醒被暂停，
 *       黄 = 降级（断满升级窗口）；从没起来（SnowLuma 没开）/已恢复 属中性，不进横幅。
 *       非「真实失败」的事件不染红（probe-never-up / probe-restored / probe-degraded 的黄色除外）。
 * 动作：`知道了` = POST ack（只标已知，不动任何进程）；`查看事件` = 展开当前适用的事件。
 *       **故意不放「启动桥接」按钮**：探测和自愈必须解耦（R2 规格 1.7 / 1.10）。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接，排在 17-app.js 之前。
 * ========================================================================== */
    /** 红色 = 真断了（要人动手）；黄色 = 降级提示；从没起来是中性缺失态，不弹横幅。 */
    const HEALTH_RED_EVENTS = ["probe-down", "wake-suspended"];
    const HEALTH_WARN_EVENTS = ["probe-degraded"];

    /** 事件是否当前适用：显式 applicable=false 永不计；第二个参数可传 id→boolean 表或判定函数（覆盖）。 */
    function healthEventApplicable(event, applicability) {
      if (!event || typeof event !== "object") return false;
      if (event.applicable === false) return false;
      if (typeof applicability === "function") return applicability(event) !== false;
      if (applicability && typeof applicability === "object" && typeof applicability[event.id] === "boolean") {
        return applicability[event.id];
      }
      return true;
    }

    /**
     * 看护横幅颜色（CONTRACT §1.2：healthBannerTone(events, applicability)）。
     * 只看当前适用的事件：红（probe-down / wake-suspended）> 黄（probe-degraded）> 空（不渲染）。
     */
    function healthBannerTone(events, applicability) {
      const list = (Array.isArray(events) ? events : []).filter((event) => healthEventApplicable(event, applicability));
      if (list.some((event) => HEALTH_RED_EVENTS.includes(String(event?.event || "")))) return "bad";
      if (list.some((event) => HEALTH_WARN_EVENTS.includes(String(event?.event || "")))) return "warn";
      return "";
    }

    function HealthBanner({ toast }) {
      const [events, setEvents] = useState([]);
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(false);

      const load = useCallback(async () => {
        try {
          const res = await api("/health-events?limit=5&includeAcked=0");
          setEvents(Array.isArray(res?.events) ? res.events : []);
        } catch {
          // 读不到就当没有事件：横幅是提示，不能因为它自己坏了再弹一条错误。
          setEvents([]);
        }
      }, []);

      useEffect(() => {
        load();
        const timer = setInterval(load, 30000);
        return () => clearInterval(timer);
      }, [load]);

      // 服务端已按当前配置标了 applicable；这里再过滤一次（旧后端/夹具没有该字段时按适用处理）。
      const active = events.filter((event) => healthEventApplicable(event));
      const tone = healthBannerTone(active);
      if (!tone) return null;

      const firstRed = active.find((event) => HEALTH_RED_EVENTS.includes(String(event?.event || "")));
      const firstWarn = active.find((event) => HEALTH_WARN_EVENTS.includes(String(event?.event || "")));
      const first = firstRed || firstWarn || active[0] || {};
      const title = String(first?.reason?.message || "看护发现链路不通");
      const text = String(first?.recommendation || "");

      const ack = async () => {
        const ids = active.filter((event) => event?.id && event.ack !== true).map((event) => event.id);
        if (!ids.length) return;
        setBusy(true);
        try {
          await api("/health-events", { method: "POST", body: { ids } });
          toast?.("✓ 已标成知道了；链路恢复后这里会自己消失");
          await load();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusy(false);
        }
      };

      return h("div", { className: `qbw-health-banner is-${tone}`, "data-health-tone": tone },
        h("div", { className: "qbw-health-banner-main" },
          h("span", { className: "qbw-health-banner-icon", "aria-hidden": "true" }, tone === "bad" ? "!" : "i"),
          h("div", { className: "qbw-health-banner-text" },
            h("b", null, title),
            text ? h("span", { className: "qbw-health-banner-next qbw-hint" }, text) : null)),
        h("div", { className: "qbw-health-banner-actions" },
          h(Btn, {
            kind: "qbw-btn3",
            onClick: () => setOpen((value) => !value),
            title: "看当前适用的最近看护事件（只读）",
          }, open ? "收起事件" : "查看事件"),
          h(Btn, {
            kind: "qbw-btn2",
            disabled: busy,
            onClick: ack,
            title: "把当前这条标成已知；不会启动、停止或重启任何进程",
          }, busy ? "处理中…" : "知道了")),
        open
          ? h("div", { className: "qbw-health-banner-list" },
            ...active.map((event, index) => h("div", { className: "qbw-health-banner-row", key: event?.id || `health-${index}` },
              h("span", { className: "qbw-badge" }, event?.level || "L1"),
              h("span", { className: "qbw-hint", title: String(event?.recommendation || "") },
                `${fmtTime(event?.at)} · ${String(event?.reason?.message || event?.event || "事件")}`))))
          : null);
    }
