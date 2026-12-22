/* ============================================================================
 * 16e-params —— 「高级参数（参数中心）」：更新与关于页底部的全局参数搜索/编辑。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 为什么不留在 12-tabs-memory：参数中心已经不是独立页，和记忆/诊断无关；
 * 放在 16e 里，AboutTab 只负责布局，参数目录/搜索/兜底树集中在这里。
 *
 * 数据流：仍编辑 Shell 的 qq / bili / unified 草稿，走现有底部保存；
 * 独立保存或涉密的设置（额度、密钥、扩展、桌宠、安全加固、语音规则）只给链接。
 * ========================================================================== */
    const PARAM_SCOPE_LABELS = { qq: "QQ", bili: "bilibili", unified: "统一配置" };

    /** 某个 scope 的参数源；tools 来自 config.socialV2.tools 的动态键。 */
    function paramSources(tools = []) {
      return [
        { scope: "qq", label: "QQ", groups: [
          ...QQ_FIELDS,
          ...INNER_FIELDS,
          ...QQ_EXTRA_FIELDS,
          ...WECHAT_FIELDS,
          ...QQ_TOOL_FIELDS(tools),
          ...WORK_FIELDS,
          // P80-S9：第七个子系统「游戏」（实验、默认关）；与游戏页写同一份 subsystems.game。
          ...GAME_FIELDS,
          ...SKILLS_FIELDS,
          // P60-R4：看护探针参数（health.*）接进参数页；不加新页面，保存后下一轮探针就重读。
          { group: "看护探针", note: "只报告、不自动拉起；改完保存后 1 分钟内生效（每轮探针重读配置）。", fields: HEALTH_FIELDS },
        ] },
        { scope: "qq", label: "QQ · bilibili 桥接", groups: [
          { group: "bilibili 桥接（QQ 侧）", note: "QQ 配置里与 bilibili 分享相关的键；保存后重启桥接生效", fields: QQ_BILI_SHARE_FIELDS },
        ] },
        { scope: "bili", label: "bilibili", groups: BILI_FIELDS },
        { scope: "unified", label: "统一配置", groups: [
          // P54-R8：音乐独立页的 music.*（与音乐页同一份配置，改完重启/下次调用生效）。
          ...MUSIC_FIELDS,
          { group: "启动与运行", note: "插件随 DSH 启动时的自动拉起；不影响当前手动启停", fields: PLATFORM_START_FIELDS },
        ] },
      ];
    }

    function paramCategories(scope) {
      if (scope === "qq") return QQ_ADV_CATEGORIES;
      if (scope === "bili") return BILI_ADV_CATEGORIES;
      // P54-R8：统一配置里先放「音乐」，其余归「启动与运行」（members:null 兜底）。
      return [{ title: "音乐", members: ["音乐"] }, { title: "启动与运行", members: null }];
    }

    function paramCategoryOf(scope, group) {
      const cats = paramCategories(scope);
      const hit = cats.find((c) => !c.members || c.members.includes(group));
      return hit ? hit.title : (cats[cats.length - 1]?.title ?? "其他");
    }

    function ParameterCenter({
      qq, bili, unified, setQqPath, setBiliPath, setUnifiedPath,
      busy, defaults, dirty, onSave, goTab, query = "", setQuery = () => {},
    }) {
      const [scope, setScope] = useState("all");
      const [onlyChanged, setOnlyChanged] = useState(false);
      const [rawScope, setRawScope] = useState("qq");
      const [rawQuery, setRawQuery] = useState("");

      const sources = useMemo(() => ({
        qq: { value: qq ?? {}, set: setQqPath, dflt: defaults?.qq ?? {} },
        bili: { value: bili ?? {}, set: setBiliPath, dflt: defaults?.bili ?? {} },
        unified: { value: unified ?? {}, set: setUnifiedPath, dflt: defaults?.unified ?? {} },
      }), [qq, bili, unified, defaults, setQqPath, setBiliPath, setUnifiedPath]);

      const tools = useMemo(() => Object.keys(qq?.socialV2?.tools ?? {}), [qq]);

      // 把所有目录字段拍平：每个字段带上 scope / 分类 / 分组 / 当前值 / 默认值。
      const rows = useMemo(() => {
        const out = [];
        for (const source of paramSources(tools)) {
          const src = sources[source.scope];
          if (!src) continue;
          for (const group of source.groups ?? []) {
            const category = paramCategoryOf(source.scope, group.group);
            for (const f of group.fields ?? []) {
              out.push({
                key: `${source.scope}:${f.path.join(".")}`,
                scope: source.scope,
                scopeLabel: source.label,
                category,
                group: group.group,
                note: group.note ?? "",
                f,
                value: getPath(src.value, f.path),
                dflt: getPath(src.dflt, f.path),
              });
            }
          }
        }
        return out;
      }, [sources, tools]);

      const needle = query.trim().toLowerCase();
      // 没有默认值基线（新字段/旧后端）时不算“和默认不同”，否则会凭空显示几十项改动。
      const differsFromDefault = (row) => row.dflt !== undefined && JSON.stringify(row.value) !== JSON.stringify(row.dflt);
      const changedCount = rows.filter(differsFromDefault).length;
      const filtered = rows.filter((row) => {
        if (scope !== "all" && row.scope !== scope) return false;
        if (onlyChanged && !differsFromDefault(row)) return false;
        if (!needle) return true;
        const hay = `${row.f.label} ${row.f.hint ?? ""} ${row.f.inlineHint ?? ""} ${row.group} ${row.category} ${row.f.path.join(".")} ${row.note}`.toLowerCase();
        return hay.includes(needle);
      });

      // 分类 → 分组 → 字段。分类顺序沿用 schema 里的顺序；搜索时模块自动展开。
      const byCategory = useMemo(() => {
        const map = new Map();
        for (const row of filtered) {
          const catKey = `${row.scopeLabel} · ${row.category}`;
          if (!map.has(catKey)) map.set(catKey, { rows: [], groups: new Map() });
          const bucket = map.get(catKey);
          bucket.rows.push(row);
          const groupKey = `${row.scopeLabel} · ${row.group}`;
          if (!bucket.groups.has(groupKey)) bucket.groups.set(groupKey, { title: row.group, note: row.note, rows: [] });
          bucket.groups.get(groupKey).rows.push(row);
        }
        return [...map.entries()];
      }, [filtered]);

      const rawValue = sources[rawScope]?.value ?? {};
      const rawFields = useMemo(() => flattenFields(rawValue), [rawValue]);
      const rawFiltered = rawQuery.trim()
        ? rawFields.filter((f) => `${f.label} ${f.path.join(".")}`.toLowerCase().includes(rawQuery.trim().toLowerCase()))
        : rawFields;

      return h("div", { className: "qbw-params-center" },
        h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
          "搜索直达参数；改完在下方保存。",
          h(HoverHint, {
            label: "保存说明",
            text: "「保存当前改动（不重启）」只写配置，不重启 QQ 桥接；要让 QQ 侧立即生效，再用页面底部的保存条保存：桥接在跑时点「保存并生效」，没在跑时点「保存」。",
          })),
        h("div", { className: "qbw-search", style: { flexWrap: "wrap", marginBottom: "var(--qbw-space-3)" } },
          // 结构尺寸：来源下拉固定宽度 132px（不属间距/字号刻度）。
          h("select", { className: "qbw-select", value: scope, onChange: (e) => setScope(e.target.value), style: { maxWidth: "132px" } },
            h("option", { value: "all" }, "全部来源"),
            h("option", { value: "qq" }, "QQ"),
            h("option", { value: "bili" }, "bilibili"),
            h("option", { value: "unified" }, "统一配置")),
          h("label", { className: "qbw-params-filter" },
            h("input", { type: "checkbox", checked: onlyChanged, onChange: (e) => setOnlyChanged(e.target.checked) }),
            `只看和默认不同（${changedCount}）`),
          h("span", { className: "qbw-hint", style: { whiteSpace: "nowrap" } }, `${filtered.length}/${rows.length} 项`),
          needle ? h(Btn, { kind: "qbw-btn3", onClick: () => setQuery("") }, "清空搜索") : null),
        !byCategory.length
          ? h(EmptyState, { title: needle ? "没有匹配的参数" : "没有可显示的参数" },
            needle ? "换个更短的关键词，或展开下面的「原始参数树」。" : "检查一下配置是否读取成功。")
          : byCategory.map(([catTitle, bucket]) => h("div", { key: catTitle, className: "qbw-category" },
            h("h5", { className: "qbw-category-title" }, catTitle),
            ...[...bucket.groups.entries()].map(([groupKey, group]) => h(Module, {
              key: `${groupKey}${needle ? `:q:${needle}` : ""}${onlyChanged ? ":changed" : ""}`,
              title: group.title,
              note: group.note,
              count: group.rows.length,
              forceOpen: Boolean(needle) || onlyChanged,
              risk: /额度|同类账号|单轮|唤醒次数|安全|收尾|唤醒|发送|程序|点赞|聚拢|语音|TTS/.test(group.title) ? "med" : "low",
              defaultOpen: Boolean(needle) || onlyChanged,
            },
              group.rows.map((row) => h(Field, {
                key: row.key,
                f: row.f.path.join(".") === "biliBridge.share.cardMode"
                  ? { ...row.f, legacyValue: "miniapp", legacyLabel: "小程序卡片（已下架，仅旧值）" }
                  : row.f,
                value: row.value,
                dflt: row.dflt,
                readOnly: row.f.readOnly === true,
                onChange: (v) => sources[row.scope].set(row.f.path, v),
                onReset: (v) => sources[row.scope].set(row.f.path, clone(v)),
              })))))),
        h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-3)" } },
          h(Btn, { onClick: () => onSave?.(false), disabled: !!busy || !dirty }, busy === "save" ? "保存中…" : dirty ? "保存当前改动（不重启）" : "没有改动"),
          h(Btn, { kind: "qbw-btn2", onClick: () => { setQuery(""); setOnlyChanged(false); setScope("all"); setRawQuery(""); }, disabled: !!busy }, "清空筛选")),

        h("div", { className: "qbw-params-links" },
          h("h4", null, "这些不在这里改"),
          h("div", { className: "qbw-hint" }, "有独立保存流程或涉密，去对应页面改；不在这里复制控件。"),
          h("div", { className: "qbw-actions" },
            h(Btn, { kind: "qbw-btn2", onClick: () => goTab?.("tokens") }, "额度与密钥"),
            h(Btn, { kind: "qbw-btn2", onClick: () => goTab?.("pet") }, "桌宠"),
            h(Btn, { kind: "qbw-btn2", onClick: () => goTab?.("voice") }, "发声与触发规则"),
            h(Btn, { kind: "qbw-btn2", onClick: () => goTab?.("security") }, "安全加固"))),

        h(AdvancedSettings, { note: "目录没覆盖到的键、以及整棵树的结构，都在这里（兜底，不做删减）" },
          h(Section, { title: "原始参数树", collapsible: false },
            h("div", { className: "qbw-search" },
              h("select", { className: "qbw-select", value: rawScope, onChange: (e) => setRawScope(e.target.value) },
                h("option", { value: "qq" }, "QQ config.json"),
                h("option", { value: "bili" }, "bilibili bili.config.json"),
                h("option", { value: "unified" }, "统一配置 unified config")),
              h("input", { className: "qbw-input", placeholder: "搜索参数名 / 路径", value: rawQuery, onChange: (e) => setRawQuery(e.target.value) }),
              h("span", { className: "qbw-hint" }, `${rawFiltered.length} 项`)),
            rawFiltered.length === 0
              ? h(EmptyState, { title: "没有匹配的参数", when: "换个更短的关键词；若全部为空，先确认配置是否读取成功（上方主列表能展开就说明读到了）" })
              : (() => {
              const groups = new Map();
              for (const f of rawFiltered) {
                const key = f.path.length > 2 ? `${f.path[0]} · ${f.path[1]}` : f.path[0];
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(f);
              }
              return [...groups.entries()].map(([group, list]) => h(Section, {
                key: group, title: group, note: `${list.length} 项`,
                defaultOpen: Boolean(rawQuery.trim()) || groups.size < 8,
              }, list.map((f) => h(Field, {
                key: f.path.join("."),
                f: { ...f, hint: f.path.join(".") },
                value: getPath(rawValue, f.path),
                onChange: (v) => sources[rawScope].set(f.path, v),
              }))));
            })())),
        null);
    }

    /**
     * 「高级参数（参数中心）」折叠条。
     * 搜索框放在折叠条上，输入就展开；诊断「去改设置」通过 paramsIntent 带关键词跳进来。
     */
    function AboutParamsFold({
      qq, bili, unified, setQqPath, setBiliPath, setUnifiedPath,
      busy, defaults, dirty, onSave, goTab, paramsIntent, onParamsIntentConsumed,
    }) {
      const [open, setOpen] = useState(false);
      const [query, setQuery] = useState("");
      useEffect(() => {
        if (!paramsIntent) return;
        if (paramsIntent.query) setQuery(String(paramsIntent.query));
        setOpen(true);
        onParamsIntentConsumed?.();
      }, [paramsIntent, onParamsIntentConsumed]);

      const key = collapseStorageKey("about-params", 3);
      const setOpenState = (nextOpen) => {
        const value = Boolean(nextOpen);
        setOpen(value);
        collapseWrite(key, !value);
      };
      // P77-S11：统一进 CollapsibleCard（同一卡头/圆角/边框/内边距）；搜索框留在卡头操作槽，
      // 聚焦或输入时自动展开；paramsIntent 深链仍自动展开并定位关键词。
      return h(CollapsibleCard, {
        id: "about-params", title: "高级参数（参数中心）",
        summary: open ? "已展开：搜索并修改全部参数，改完在页面底部保存" : "搜索、编辑全部参数；只看改动与恢复默认",
        open, onToggle: (nextOpen) => setOpenState(nextOpen), storageVersion: 3,
        className: "qbw-about-fold qbw-params-fold",
        help: "改的是外壳当前配置草稿；有改动时页面底部消息台才出现保存/撤销。涉密/独立保存项不在这里改。",
        actions: h("span", { className: "qbw-params-search", "data-params-search": "1" },
          h("input", {
            className: "qbw-input",
            "aria-label": "搜索高级参数",
            placeholder: "搜索参数：唤醒、间隔、单轮、语音、超时",
            value: query,
            onFocus: () => { if (!open) setOpenState(true); },
            onChange: (e) => { const v = e.target.value; setQuery(v); if (v && !open) setOpenState(true); },
            onKeyDown: (e) => e.stopPropagation(),
          })),
      },
        open
          ? h("div", { className: "qbw-params-body", "data-params-body": "1" },
            h(ParameterCenter, {
              qq, bili, unified, setQqPath, setBiliPath, setUnifiedPath,
              busy, defaults, dirty, onSave, goTab, query, setQuery,
            }))
          : null);
    }
