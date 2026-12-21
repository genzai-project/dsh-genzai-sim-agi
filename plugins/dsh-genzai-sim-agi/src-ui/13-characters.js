/* ============================================================================
 * 13-characters —— 角色之家 · 角色卡（六维：际 / 形 / 喜 / 识 / 业 / 神）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 数据：GET /character-card?id=  → { card, schema, stats, legacy, maxChars }
 *       POST /character-card     → save / patch / apply-template / add-field / remove-field /
 *                                  restore-fields / generate / extract / drop-legacy
 *                                  （preview 接口保留给旧客户端/测试，页面不再调用）
 *       POST /characters         → rename（按钮上的名字）/ load / delete / snapshot / restore
 * 交互：角色切换只有大卡片一种入口；每个子维可加自定义项、删原版项（隐藏并保留值，可补全）；
 *       六维编辑整行宽；下方是「提示词注入 + 最终提示词预览」工作区；存档与回档默认折叠。
 * 原则：角色卡是自我描述，不是身份本身；空缺=未总结；六维不分先后；secret 永不注入。
 * ========================================================================== */
    function CharactersTab({ overview, busy, setBusy, toast, reload, goTab, onDirtyChange,
      currentCharacterId, currentCharacterName, initialDim = "" }) {
      const [data, setData] = useState(null);
      const [charList, setCharList] = useState(null);
      const [err, setErr] = useState("");
      // P59-R19：六维从页签改成 6 个折叠组（手风琴）；默认全收起 + 摘要「已填 x/y」，
      // 点哪一维才展开哪一维；选中维记 localStorage（测试可传 initialDim 直接展开某一维）。
      const [dimOpenState, setDimOpenState] = useState(() => {
        try { return initialDim || localStorage.getItem("genzai.p59.char-dim") || ""; } catch { return initialDim || ""; }
      });
      // P58：六维页默认只显示「核心 + 已填写」；这个开关只是视图切换，不写盘。
      const [showAll, setShowAll] = useState(false);
      const [drafts, setDrafts] = useState(null);
      const [openGroups, setOpenGroups] = useState(() => new Set());
      const [saving, setSaving] = useState(false);
      const [showCreate, setShowCreate] = useState(false);
      const [name, setName] = useState("");
      const [renameOpen, setRenameOpen] = useState(false);
      const [renameVal, setRenameVal] = useState("");
      const [legacyOpen, setLegacyOpen] = useState(false);
      const [genBusy, setGenBusy] = useState("");
      const [genResult, setGenResult] = useState(null);
      // 自定义项表单：同一时间只展开一个子维的“添加项”。
      const [addFieldFor, setAddFieldFor] = useState("");
      const [fieldLabel, setFieldLabel] = useState("");
      const [fieldMultiline, setFieldMultiline] = useState(false);
      const [fieldPrivate, setFieldPrivate] = useState(false);
      // P58-R14：切运行身份后四页跟着走；用这个令牌确保「目标没变也要重读一次」，
      // 且不再用旧 target 的手动 load（两个响应竞争会把页面刷回旧角色）。
      const [refreshToken, setRefreshToken] = useState(0);
      // P58-R13：运行态（已启用 N/3、运行身份徽章、每角色今日花费）；与四页读写对象无关。
      const [fleetBusy, setFleetBusy] = useState("");

      // P60-R9：本页读写的对象 = 运行身份（R8 单指针）；旧宿主没有 currentId 时退回本页读到的角色。
      const targetId = String(currentCharacterId || data?.character?.id || "").trim();

      // P59-R4：名册里每个角色的头像/对外昵称摘要（一次请求；切换器与角色列表的 44/36px 缩略图用）。
      const [profileRows, setProfileRows] = useState([]);

      const load = useCallback(async () => {
        setErr("");
        try {
          // /characters 只提供角色列表与存档；它失败不能拖垮整张角色卡（否则页面会退化成“先创建一个角色”）。
          const r = await api(withCharacterId("/character-card", targetId));
          let c = null;
          try { c = await api("/characters"); } catch {}
          setCharList(c?.ok === false ? null : c);
          if (r.ok === false) { setErr(`${r.error}${r.hint ? `；${r.hint}` : ""}`); setData(null); return; }
          setData(r);
          setDrafts(r.card.values);
          setRenameVal(r.character.name || "");
          if (!r.character?.id) setShowCreate(true);
        } catch (e) {
          setErr(`读取角色卡失败：${e.message}${e.hint ? `（${e.hint}）` : ""}`);
        }
        // 头像摘要读失败不影响角色卡本身（缩略图回退首字，不弹错）。
        try {
          const p = await api("/character-profile?all=1");
          setProfileRows(Array.isArray(p?.characters) ? p.characters : []);
        } catch {}
      }, [targetId, refreshToken]);
      useEffect(() => { void load(); }, [load]);

      /** 保存/上传头像后只重拉头像摘要，避免整页角色卡重读。 */
      const reloadProfiles = useCallback(async () => {
        try {
          const p = await api("/character-profile?all=1");
          setProfileRows(Array.isArray(p?.characters) ? p.characters : []);
        } catch {}
      }, []);
      const avatarUrls = useMemo(() => {
        const map = {};
        for (const row of Array.isArray(profileRows) ? profileRows : []) {
          if (row?.id && row.hasAvatar && row.avatarUrl) map[row.id] = row.avatarUrl;
        }
        return map;
      }, [profileRows]);
      // 对外昵称与角色名可能不同：切换器/列表优先显示对外昵称（手机端看到的就是它）。
      const displayNames = useMemo(() => {
        const map = {};
        for (const row of Array.isArray(profileRows) ? profileRows : []) {
          if (row?.id) map[row.id] = String(row.displayName || "").trim();
        }
        return map;
      }, [profileRows]);

      const current = data?.character ?? null;
      const schema = data?.schema ?? null;
      const schemaAll = data?.schemaAll ?? null;
      // 「显示全部 173 项」用 schemaAll（含全部原版字段，hidden 标出被隐藏的）；默认用 schema（核心 ∪ 已填）。
      const viewSchema = showAll ? (schemaAll ?? schema) : schema;
      const characters = Array.isArray(charList?.characters) ? charList.characters
        : Array.isArray(data?.characters) ? data.characters
        : Array.isArray(overview?.characters) ? overview.characters
        : [];
      const snapshots = charList?.snapshots ?? overview?.snapshots ?? [];
      // P58-R13：名册来自 overview.subsystems.fleet（后端 /api/fleet 同一份数据）。
      const fleet = overview?.subsystems?.fleet ?? null;
      const fleetRows = Array.isArray(fleet?.characters) ? fleet.characters : [];
      const fleetEnabled = Number(fleet?.enabledCount ?? fleetRows.filter((row) => row.enabled).length) || 0;
      const fleetMax = Number(fleet?.maxConcurrent) || 3;
      const foregroundRow = fleetRows.find((row) => row.isForeground || row.id === fleet?.foregroundId) || null;
      // P64-R11-fix2：按角色分账的「今日」必须是当天（fleet.js 的 cost.day 是本地 YYYY-MM-DD）。
      // 昨天/更早的账不能写「今日」，显示成「上次 月-日」，一条数都没有就「—」。
      const localDayKey = (() => {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      })();
      const costLabel = (cost) => {
        const cny = Number(cost?.cny) || 0;
        const tokens = Number(cost?.tokens) || 0;
        if (!cny && !tokens) return "—";
        const money = `¥${cny.toFixed(2)} · ${tokens} tok`;
        const day = String(cost?.day || "").slice(0, 10);
        return day === localDayKey ? `今日 ${money}` : `上次 ${money}（${day ? day.slice(5) : "旧记录"}）`;
      };
      // 运行身份 = current.json（R8 起是 fleet 的镜像；切换它会重启 QQ/B站）。
      // 旧后端不带 isCurrent 时按「当前」处理，保持单角色页面原样。
      const currentId = String(
        currentCharacterId
        || fleet?.currentId
        || overview?.character?.id
        || (current && current.isCurrent !== false ? current.id : ""),
      ).trim();
      const editingName = String(current?.name || currentCharacterName || "").trim();
      const currentName = String(currentCharacterName || current?.name || "未设置").trim();
      const dirty = Boolean(data && drafts && JSON.stringify(drafts) !== JSON.stringify(data.card.values));
      // 切页保护：把角色卡草稿状态告诉 Shell；保存/撤销后 dirty 会自然变 false。
      useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
      const openDimId = String(dimOpenState || "").trim();
      const dimension = viewSchema?.dimensions?.find((item) => item.id === openDimId) || null;
      const openDim = (id) => {
        const next = String(id || "").trim();
        const isOpen = openDimId === next;
        setDimOpenState(isOpen ? "" : next);
        try { localStorage.setItem("genzai.p59.char-dim", isOpen ? "" : next); } catch {}
        setOpenGroups(new Set());
        setAddFieldFor("");
      };
      const stats = data?.stats;
      const viewStats = showAll ? (data?.statsAll ?? stats) : stats;
      const totalRemoved = schema?.removedFields?.length ?? 0;
      const hiddenDefault = schema?.counts?.defaultHidden ?? totalRemoved;
      const totalFields = schema?.counts?.total ?? 173;
      const hiddenUser = schema?.counts?.userHidden ?? 0;

      const setField = (dimensionId, groupId, fieldId, value) => {
        setDrafts((prev) => ({
          ...(prev ?? {}),
          [dimensionId]: {
            ...((prev ?? {})[dimensionId] ?? {}),
            [groupId]: { ...((prev ?? {})[dimensionId]?.[groupId] ?? {}), [fieldId]: value },
          },
        }));
      };
      const toggleGroup = (key) => setOpenGroups((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
      });

      const act = async (action, body = {}, okText = "✓ 完成") => {
        if (!current) return;
        setBusy?.(`card-${action}`);
        try {
          const endpoint = action === "snapshot" || action === "restore" || action === "remove-snapshot" ? "/characters" : "/character-card";
          // P58-R14：角色卡动作全部落到运行身份；后端从 URL 的 id 解析，不往 card 里塞角色 id。
          const r = await api(withCharacterId(endpoint, targetId), { method: "POST", body: { action, ...body } });
          if (r.ok === false) { toast(`✗ ${r.error}${r.hint ? `；${r.hint}` : ""}`); return null; }
          toast(`${okText}${current?.name ? ` · ${current.name}` : ""}`);
          await load();
          await reload?.();
          return r;
        } catch (e) { toast(`✗ ${e.message}${e.hint ? `；${e.hint}` : ""}`); return null; }
        finally { setBusy?.(""); }
      };

      const save = async ({ quiet = false } = {}) => {
        if (!current || !drafts) return false;
        setSaving(true);
        try {
          const r = await api(withCharacterId("/character-card", targetId), { method: "POST", body: { action: "save", card: { ...data.card, values: drafts } } });
          if (r.ok === false) { toast(`✗ ${r.error}${r.hint ? `；${r.hint}` : ""}`); return false; }
          if (!quiet) toast(`✓ 角色卡已保存（${r.stats?.filled ?? 0}/${r.stats?.total ?? 0} 项） · ${current.name}`);
          await load();
          await reload?.();
          return true;
        } catch (e) { toast(`✗ 保存失败：${e.message}`); return false; } finally { setSaving(false); }
      };

      // 字段结构动作（增/删/补全）会直接写盘：先保存当前草稿，避免“点一下就丢改动”。
      const ensureSaved = async () => (dirty ? await save({ quiet: true }) : true);
      const fieldAction = async (action, body, okText) => {
        if (!(await ensureSaved())) return null;
        return act(action, body, okText);
      };

      // P64-R4：切换运行身份 = 停 QQ/B站 + 归档会话 + 换指针。原来大卡片点一下就切（顶栏胶囊却有确认），
      // 而且不保护角色卡页的未保存草稿；现在先处理草稿，再走和胶囊同一句确认。
      const switchCharacter = async (c) => {
        if (!c || c.id === currentId || busy) return;
        if (dirty) {
          const saveFirst = await askConfirm({
            title: "角色卡还有没保存的改动",
            message: "切到别的角色会让这份草稿留在旧角色上、新角色看不到它。先保存再切？",
            confirmText: "保存后再切",
            cancelText: "不保存",
          });
          if (saveFirst) {
            if (!(await save({ quiet: true }))) return;
          } else {
            const discard = await askConfirm({
              title: "放弃这些改动，直接切？",
              message: "没保存的改动会丢掉；要保留就先取消，回来点「保存角色卡」。",
              confirmText: "放弃并切换",
              cancelText: "取消",
              danger: true,
            });
            if (!discard) return;
          }
        }
        if (!(await askConfirm({
          title: `把运行身份切成『${c.name}』？`,
          message: "QQ/B站 会用 ta 的人格；如果 ta 还没启用，会同时把 ta 上线。",
          confirmText: "切换",
        }))) return;
        setBusy?.("character-load");
        try {
          const r = await api("/characters", { method: "POST", body: { action: "load", id: c.id } });
          if (r.ok === false) throw new Error(r.error ?? "切换失败");
          toast(`✓ 运行身份已切到 ${c.name}（QQ/B站 已停并归档${r.bridgeRestarted === true ? "，QQ 桥接已重启" : "；QQ 桥接本来没在跑"}）`);
          // 运行身份变了，四页读写对象自动跟着走（同一条身份）。
          // 只 bump 令牌让 effect 重读，避免再用旧 target 发一次请求把页面刷回旧角色。
          setRefreshToken((n) => n + 1);
          await reload?.();
        } catch (e) { toast(`✗ ${e.message}${e.hint ? `；${e.hint}` : ""}`); }
        finally { setBusy?.(""); }
      };

      const fleetAction = async (action, id = "", okText = "✓ 完成") => {
        if (fleetBusy) return null;
        setFleetBusy(`${action}:${id}`);
        try {
          const r = await api("/fleet", { method: "POST", body: { action, id } });
          if (r.ok === false) throw new Error(r.error || "运行态没改成功");
          toast(okText);
          await reload?.();
          return r;
        } catch (e) { toast(`✗ ${e.message}${e.hint ? `；${e.hint}` : ""}`); return null; }
        finally { setFleetBusy(""); }
      };

      const setForeground = async (row) => {
        if (!row || row.isForeground) return;
        if (!(await askConfirm({
          title: `把「${row.name || row.id}」设为运行身份？`,
          message: "会先停 QQ/B站 并归档它们的会话，再按原状态重启；四页读写对象会跟着变。",
          confirmText: "切换",
        }))) return;
        await fleetAction("set-foreground", row.id, `✓ 运行身份已切到 ${row.name || row.id}（QQ/B站 已停并归档）`);
      };

      const removeCharacter = async (c) => {
        if (!c || !current) return;
        // 后端也只允许删「不是运行身份」的角色。
        if (c.id === currentId) { toast("✗ 运行身份不能删除；先把运行身份切到别的角色"); return; }
        if (!(await askConfirm({
          title: `删除角色「${c.name}」？`,
          message: "会移动到数据目录的 backups/deleted-character-…，不是不可逆删除。",
          confirmText: "删除",
          danger: true,
        }))) return;
        setBusy?.("character-delete");
        try {
          const r = await api("/characters", { method: "POST", body: { action: "delete", id: c.id } });
          if (r.ok === false) throw new Error(r.error ?? "删除失败");
          toast(`✓ 已删除「${c.name}」（已移到 backups）`);
          setRefreshToken((n) => n + 1);
          await reload?.();
        } catch (e) { toast(`✗ ${e.message}${e.hint ? `；${e.hint}` : ""}`); }
        finally { setBusy?.(""); }
      };

      const startAddField = (groupKey) => {
        setAddFieldFor(groupKey);
        setFieldLabel("");
        setFieldMultiline(false);
        setFieldPrivate(false);
      };
      const cancelAddField = () => {
        setAddFieldFor("");
        setFieldLabel("");
        setFieldMultiline(false);
        setFieldPrivate(false);
      };
      const addField = async (dimensionId, groupId) => {
        const label = fieldLabel.trim();
        if (!label) { toast("✗ 先写新项名称"); return; }
        const r = await fieldAction("add-field", {
          dimension: dimensionId,
          group: groupId,
          label,
          multiline: fieldMultiline,
          visibility: fieldPrivate ? "private" : "public",
        }, `✓ 已添加「${label}」`);
        if (r) cancelAddField();
      };
      const deleteField = async (dimensionId, groupId, field) => {
        const custom = field.custom === true;
        const ok = await askConfirm(custom ? {
          title: `删除自定义项「${field.label}」？`,
          message: "定义和值都会移除；写入前角色卡会自动备份。",
          confirmText: "删除",
          danger: true,
        } : {
          title: `隐藏原版项「${field.label}」？`,
          message: "值会保留，之后可以用「补全原版」恢复。",
          confirmText: "隐藏",
          danger: true,
        });
        if (!ok) return;
        await fieldAction("remove-field", { path: field.path }, custom ? "✓ 已删除自定义项" : "✓ 已隐藏原版项");
      };
      const restoreFields = async (dimensionId, groupId, count) => {
        if (!count) return;
        if (!(await askConfirm({
          title: `补全 ${count} 个被隐藏的原版项？`,
          message: "值会原样回来，自定义项不受影响。",
          confirmText: "补全",
        }))) return;
        await fieldAction("restore-fields", { dimension: dimensionId, group: groupId }, `✓ 已补全 ${count} 项原版字段`);
      };

      const create = async () => {
        const clean = name.trim();
        if (!clean) { toast("✗ 先填角色名"); return; }
        setBusy?.("character-create");
        try {
          const r = await api("/characters", { method: "POST", body: { action: "create", name: clean, load: true } });
          if (r.ok === false) throw new Error(r.error ?? "创建失败");
          const id = r.created?.character?.id || r.character?.id;
          // 新角色默认给一张空白六维卡；模板由用户点「填模板」再套，避免把鲸鲸设定灌给别的角色。
          if (id) await api(withCharacterId("/character-card", id), { method: "POST", body: { action: "save", card: { name: clean, values: {} } } }).catch(() => {});
          toast(`✓ 已创建并加载「${clean}」（已是运行身份）`);
          setName(""); setShowCreate(false);
          setRefreshToken((n) => n + 1);
          await reload?.();
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusy?.(""); }
      };

      const rename = async () => {
        const clean = renameVal.trim();
        if (!current || !clean) { toast("✗ 名字不能为空"); return; }
        setBusy?.("character-rename");
        try {
          const r = await api("/characters", { method: "POST", body: { action: "rename", id: current.id, name: clean } });
          if (r.ok === false) throw new Error(r.error ?? "重命名失败");
          toast(`✓ 已改名为「${clean}」`);
          setRenameOpen(false);
          await load(); await reload?.();
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusy?.(""); }
      };

      const runModelAction = async (action, okText) => {
        if (!current) return;
        setGenBusy(action);
        setGenResult(null);
        try {
          const r = await api(withCharacterId("/character-card", targetId), { method: "POST", body: { action, id: current.id } });
          if (r.ok === false) { toast(`✗ ${r.error}${r.hint ? `；${r.hint}` : ""}`); return; }
          if (r.card?.values) setDrafts(r.card.values);
          const changed = (r.changed ?? []).length;
          const skipped = (r.skipped ?? []).length;
          setGenResult({
            at: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
            changed,
            skipped,
            model: r.model?.model || "",
            provider: r.model?.provider || "",
            sessionless: r.sessionless !== false,
          });
          toast(`${okText}：${changed} 个字段草稿（DSH 模型直接完成，不新建会话），确认后点「保存角色卡」`);
        } catch (e) { toast(`✗ ${e.message}`); } finally { setGenBusy(""); }
      };

      const saveAsTemplate = async () => {
        if (!current) return;
        if (data?.template?.exists && !(await askConfirm({
          title: `已有用户模板「${data.template.name}」。用当前卡覆盖它？`,
          message: "只会覆盖六维文字/自定义项，不包含记忆和存档。",
          confirmText: "覆盖",
          danger: true,
        }))) return;
        await act("save-as-template", { overwrite: true }, "✓ 已把这张角色卡设为模板（只补空字段）");
      };

      const applyTemplate = async (useDefault = false) => {
        if (!current) return;
        if (dirty && !(await askConfirm({
          title: "角色卡还有未保存的改动。",
          message: "套用模板会直接写盘并可能混入草稿，先保存再套用？\n\n点「取消」会停止；点「先保存再套用」会先保存当前草稿。",
          confirmText: "先保存再套用",
        }))) return;
        if (dirty && !(await save({ quiet: true }))) return;
        const label = useDefault ? "内置模板" : (data?.template?.exists ? `用户模板「${data.template.name}」` : "内置模板");
        await act("apply-template", useDefault ? { useDefault: true } : {}, `✓ 已套用${label}（只补空缺）`);
      };

      const removeSnapshot = async (item) => {
        if (!current) return;
        const name = item.slot || item.label || "这份存档";
        if (!(await askConfirm({
          title: `删除存档「${name}」？`,
          message: "只删这一份快照，不影响运行身份；回档前自动存档仍然保留。",
          confirmText: "删除",
          danger: true,
        }))) return;
        await act("remove-snapshot", { id: current.id, slot: item.slot }, "✓ 已删除存档");
      };

      // P59-R19：六维折叠组的面板内容。每个子维仍是原来的「子项默认收起」卡片，
      // 面板整体包在 ScrollBox 里——六维全展开时总高也不会失控。
      const renderDimensionPanel = (dimensionItem) => {
        const groups = Array.isArray(dimensionItem?.groups) ? dimensionItem.groups : [];
        return [
          h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" }, key: "dim-note" },
            `${dimensionItem.label} · ${dimensionItem.note}`),
          h("div", { className: "qbw-actions", style: { marginBottom: "var(--qbw-space-2)" }, key: "dim-actions" },
            h("span", { className: "qbw-hint" }, "子项默认收起；点标题展开。"),
            h(Btn, { kind: "qbw-btn3", onClick: () => setOpenGroups(new Set(groups.map((group) => `${dimensionItem.id}.${group.id}`))) }, "全部展开"),
            h(Btn, { kind: "qbw-btn3", onClick: () => setOpenGroups(new Set()) }, "全部收起")),
          h(ScrollBox, { key: "dim-scroll", maxHeight: 130, count: groups.length, unit: "组" },
            h("div", { className: "qbw-field-grid" },
              ...groups.map((group) => {
                const key = `${dimensionItem.id}.${group.id}`;
                const open = openGroups.has(key);
                const filled = group.fields.filter((f) => String(drafts?.[dimensionItem.id]?.[group.id]?.[f.id] ?? "").trim()).length;
                const removed = Array.isArray(group.removed) ? group.removed : [];
                return h("div", { className: "qbw-field-card" + (open ? " open" : ""), key: group.id },
                  h("button", {
                    type: "button", className: "qbw-field-head", onClick: () => toggleGroup(key),
                    "aria-expanded": open ? "true" : "false",
                  },
                    h("span", { className: "qbw-field-arrow" }, open ? "▾" : "▸"),
                    h("b", null, group.label),
                    group.visibility === "private" ? h("span", { className: "qbw-chip" }, "仅私聊") : null,
                    group.totalCount != null
                      ? h("span", { className: "qbw-hint", title: "本子维默认显示核心字段；点底部「显示全部」可看全部" }, `核心 ${group.coreCount} / 全部 ${group.totalCount}`)
                      : null,
                    removed.length ? h("span", { className: "qbw-chip", title: `已隐藏 ${removed.length} 个原版项（默认隐藏或手动隐藏）` }, `隐藏 ${removed.length}`) : null,
                    h("span", { className: "qbw-hint", style: { marginLeft: "auto" } }, `${filled}/${group.fields.length}`)),
                  open ? h("div", { className: "qbw-field-body" },
                    ...group.fields.map((field) => {
                      const value = drafts?.[dimensionItem.id]?.[group.id]?.[field.id] ?? "";
                      const custom = field.custom === true;
                      const privateHere = field.visibility === "private" && group.visibility !== "private";
                      // 「显示全部」时，被隐藏的原版项也渲染出来，但只读标记；点「补全原版」才回到默认视图。
                      const hiddenHere = field.hidden === true;
                      return h("div", { className: "qbw-field-row" + (custom ? " custom" : ""), key: field.id, style: hiddenHere ? { opacity: 0.72 } : undefined },
                        h("label", null, field.label,
                          custom ? h("span", { className: "qbw-chip" }, "自定义") : null,
                          hiddenHere ? h("span", { className: "qbw-chip", title: "默认隐藏（冷门且空）；点「补全原版」可恢复，值一条不删" }, field.userHidden ? "已隐藏" : "默认隐藏") : null,
                          field.visibility === "secret" ? h("span", { className: "qbw-chip bad", title: "永不注入提示词" }, "不注入") : null,
                          privateHere ? h("span", { className: "qbw-chip" }, "仅私聊") : null,
                          field.multiline ? h(HoverHint, { text: "可以写多行；留空表示未被总结。" }) : null),
                        field.multiline
                          ? h("textarea", { className: "qbw-textarea", value, placeholder: "未总结", onChange: (e) => setField(dimensionItem.id, group.id, field.id, e.target.value) })
                          : h("input", {
                            className: "qbw-input", value, placeholder: "未总结",
                            list: field.suggest?.length ? `card-${dimensionItem.id}-${group.id}-${field.id}` : undefined,
                            onChange: (e) => setField(dimensionItem.id, group.id, field.id, e.target.value),
                          }),
                        h("button", {
                          type: "button", className: "qbw-field-del",
                          title: hiddenHere
                            ? "这个字段当前隐藏；先点「补全原版」恢复再修改"
                            : custom ? "删除这个自定义项（定义和值都会移除）" : "隐藏这个原版项（值保留，可补全）",
                          "aria-label": custom ? `删除 ${field.label}` : `隐藏 ${field.label}`,
                          onClick: () => void deleteField(dimensionItem.id, group.id, field),
                          disabled: !!busy || hiddenHere,
                        }, "×"),
                        field.suggest?.length ? h("datalist", { id: `card-${dimensionItem.id}-${group.id}-${field.id}` }, ...field.suggest.map((item) => h("option", { key: item, value: item }))) : null);
                    }),
                    h("div", { className: "qbw-field-tools" },
                      addFieldFor === key
                        ? h("div", { className: "qbw-field-add" },
                          h("input", {
                            className: "qbw-input", placeholder: "新项名称（例如：口头禅）",
                            value: fieldLabel, disabled: !!busy,
                            onChange: (e) => setFieldLabel(e.target.value),
                            onKeyDown: (e) => { if (e.key === "Enter") void addField(dimensionItem.id, group.id); },
                          }),
                          h("label", { className: "qbw-check" }, h("input", { type: "checkbox", checked: fieldMultiline, onChange: (e) => setFieldMultiline(e.target.checked) }), "多行"),
                          h("label", { className: "qbw-check" }, h("input", { type: "checkbox", checked: fieldPrivate, onChange: (e) => setFieldPrivate(e.target.checked) }), "仅私聊"),
                          h(Btn, { onClick: () => addField(dimensionItem.id, group.id), disabled: !!busy || !fieldLabel.trim() }, "添加"),
                          h(Btn, { kind: "qbw-btn3", onClick: cancelAddField }, "取消"))
                        : h("div", { className: "qbw-field-actions" },
                          h(Btn, { kind: "qbw-btn3", onClick: () => startAddField(key), disabled: !!busy }, "＋ 添加自定义项"),
                          removed.length ? h(Btn, { kind: "qbw-btn3", onClick: () => restoreFields(dimensionItem.id, group.id, removed.length), disabled: !!busy }, `补全原版（${removed.length}）`) : null,
                          removed.length ? h(HoverHint, { text: `已隐藏：${removed.map((item) => item.label).join("、")}。点「补全原版」会把默认隐藏的项也显示出来，值原样回来。` }) : null))
                  ) : null);
              }))),
        ];
      };

      // P59-R19：对外资料折叠卡的摘要（昵称/签名/头像/B站归属；不重复卡里的输入框）。
      const profileRow = (Array.isArray(profileRows) ? profileRows : []).find((row) => row.id === targetId) || null;
      const profileSummary = profileRow
        ? [String(profileRow.displayName || "").trim() || editingName, String(profileRow.signature || "").trim() || "未设签名", profileRow.biliAccountControl ? "B站归它管" : ""].filter(Boolean).join(" · ")
        : "头像 / 昵称 / 签名 / QQ / B站 归属";

      if (!current) {
        return h("div", { className: "qbw-character-page" },
          err ? h("div", { className: "qbw-err", style: { marginBottom: "var(--qbw-space-2)" } }, err) : null,
          h("div", { className: "qbw-card" },
            h("h4", null, "先创建一个角色"),
            h("p", { className: "qbw-hint" }, "角色卡是自我描述，不是身份本身；只有名字也能建，六维之后随时补。"),
            h("div", { className: "qbw-row" },
              h("span", { className: "qbw-label" }, "角色名"),
              h("input", { className: "qbw-input", value: name, placeholder: "例如 小鲸鱼", onChange: (e) => setName(e.target.value) })),
            h("div", { className: "qbw-actions" },
              h(Btn, { onClick: create, disabled: !!busy || !name.trim() }, busy === "character-create" ? "创建中…" : "创建并加载")),
            h("div", { className: "qbw-hint" }, "创建后可以在「角色卡」页点「套用模板」：有用户模板就套用户模板，否则套内置鲸鲸模板。")));
      }

      return h("div", { className: "qbw-character-page" },
        err ? h("div", { className: "qbw-err", style: { marginBottom: "var(--qbw-space-2)" } }, err) : null,

        // P59-R19：原身份大卡合并成一条工具行；常用保存/撤销常显，
        // 生成/重命名/模板/存档/补全收进「更多操作」（details 不占首屏）。行为逐字保留。
        // P64-R4：「显示全部 N 项」从六维底部单独一行挪到这条工具行的行尾（与「六维已填 x/y」同一行）。
        h("div", { className: "qbw-char-toolrow" },
          h("span", { className: "qbw-label" }, "运行身份"),
          h("span", { className: "qbw-badge ok" }, current.name),
          h("span", { className: "qbw-badge" }, "当前"),
          !data.hasCardFile ? h("span", { className: "qbw-badge warn" }, "旧版卡") : null,
          data.template?.exists ? h("span", { className: "qbw-badge" }, `用户模板：${data.template.name}`) : null,
          h(Btn, { onClick: () => void save(), disabled: saving || !dirty || !!busy }, saving ? "保存中…" : dirty ? "保存角色卡" : "没有改动"),
          h(Btn, { kind: "qbw-btn2", onClick: () => { setDrafts(data.card.values); setGenResult(null); }, disabled: !dirty }, "撤销"),
          h("span", { className: "qbw-hint" }, `六维已填 ${stats?.filled ?? 0}/${stats?.total ?? 0} · 全部 ${totalFields} 项（默认隐藏 ${hiddenDefault} 项） · 注入上限 ${data.maxChars} 字`,
            h(HoverHint, { text: "默认只显示核心字段和已填写字段；冷门且空的字段默认隐藏，可用「显示全部」查看、用「补全原版」恢复。显示全部时，默认隐藏的项标了「默认隐藏」，点「补全原版」可让它们回到默认视图。角色卡相同不等于角色相同；真正的区别在记忆与内心活动。" })),
          hiddenUser ? h("span", { className: "qbw-hint", title: "点「补全原版」可把手动隐藏的项恢复显示" }, `手动隐藏 ${hiddenUser} 项`) : null,
          h(Btn, {
            kind: showAll ? "qbw-btn2" : "qbw-btn3",
            onClick: () => { setShowAll((v) => !v); setOpenGroups(new Set()); },
            disabled: !!busy,
            title: showAll ? "回到默认视图：只显示核心字段和已填写字段" : "显示全部原版字段（含默认隐藏的冷门项）",
          }, showAll ? `只看核心（${stats?.total ?? 107} 项默认可见）` : `显示全部 ${totalFields} 项`)),
        h("details", { className: "qbw-char-moretools" },
          h("summary", { className: "qbw-char-moretools-summary", title: "从记忆生成 / 重命名 / 模板 / 存档 / 补全原版项；都只作用于这个角色" }, "更多操作：生成 · 重命名 · 模板 · 存档 · 补全原版项"),
          h("div", { className: "qbw-actions qbw-char-moretools-body" },
            h(Btn, { kind: "qbw-btn2", onClick: () => runModelAction("generate", "已从记忆生成"), disabled: !!genBusy || !!busy, title: "由 DSH 当前默认模型直接整理，不新建会话；只补空字段，已有内容保留" }, genBusy === "generate" ? "生成中…" : "从记忆生成"),
            h(Btn, { kind: "qbw-btn2", onClick: () => { setRenameVal(current.name); setRenameOpen((v) => !v); }, disabled: !!busy }, renameOpen ? "收起重命名" : "✎ 重命名"),
            h(Btn, { kind: "qbw-btn2", onClick: saveAsTemplate, disabled: !!busy, title: "把当前六维卡存成用户模板；不包含记忆/存档" }, "设为模板"),
            h(Btn, { kind: "qbw-btn2", onClick: () => applyTemplate(false), disabled: !!busy, title: data?.template?.exists ? `套用用户模板「${data.template.name}」（来自 ${data.template.characterId || "运行身份"}）` : "还没有用户模板，套用内置鲸鲸模板" }, data?.template?.exists ? "套用模板" : "套用内置模板"),
            data?.template?.exists ? h(Btn, { kind: "qbw-btn3", onClick: () => applyTemplate(true), disabled: !!busy }, "用内置模板") : null,
            h(Btn, { kind: "qbw-btn2", onClick: () => act("snapshot", { id: current.id, label: "手动" }, "✓ 已存档"), disabled: !!busy }, "立即存档"),
            totalRemoved ? h(Btn, { kind: "qbw-btn2", onClick: () => restoreFields("", "", totalRemoved), disabled: !!busy, title: "把默认隐藏的冷门项和手动隐藏的原版项全部恢复显示；值一条都不删" }, `补全原版项（${totalRemoved}）`) : null,
            h("span", { className: "qbw-hint" }, "重命名 / 模板 / 存档 / 六维保存都只作用于这个角色；不改运行态，也不会重启 QQ/B站。"))),
        renameOpen
          ? h("div", { className: "qbw-row", style: { marginTop: "0", marginBottom: "var(--qbw-space-2)" } },
            h("span", { className: "qbw-label" }, "新名字"),
            h("input", { className: "qbw-input", value: renameVal, onChange: (e) => setRenameVal(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") void rename(); } }),
            h(Btn, { onClick: rename, disabled: !!busy }, "保存名字"),
            h(Btn, { kind: "qbw-btn2", onClick: () => setRenameOpen(false) }, "取消"))
          : null,
        genResult
          ? h("div", { className: "qbw-hint", style: { marginTop: "0", marginBottom: "var(--qbw-space-2)" } },
            `最近生成：${genResult.at} · 由 DSH 模型 ${genResult.model || "默认模型"} 直接完成（不新建会话） · 改动 ${genResult.changed} / 跳过 ${genResult.skipped}`,
            h(HoverHint, { label: "生成说明", text: "「从记忆生成」由插件宿主直接调用 DSH 当前默认模型整理，不创建新的 DSH 会话；只补空字段，已有内容（包括上次模型写的）一律保留；记忆里没有依据的字段保持空白。" }))
          : null,

        // ── P64-R4：这个角色的四块收成 2×2（上排 对外资料 + 切换身份，下排 运行态 + 存档回档）；
        //    同排同宽同高（grid stretch），四块仍各自可收起。
        h("div", { className: "qbw-char-quartet" },
          h(CollapsibleCard, {
            id: "char-profile",
            title: "对外资料",
            summary: profileSummary,
            badge: profileRow?.hasAvatar ? { text: "有头像", tone: "ok" } : { text: "名字首字" },
            defaultCollapsed: true,
          }, h(ScrollBox, { maxHeight: 130 },
            h(CharacterProfileCard, {
              id: targetId,
              name: editingName || current.name,
              busy,
              toast,
              onChanged: reloadProfiles,
            }))),

          // 运行身份：current.json 的聊天/运行身份。折叠卡默认收起（展开才看到角色大卡）。
          h(CollapsibleCard, {
          id: "char-role-switch",
          title: "切换运行身份（会重启 QQ/B站）",
          count: `共 ${characters.length} 个`,
          summary: `运行身份 ${currentName}${foregroundRow && foregroundRow.id !== currentId ? ` · 名册：${foregroundRow.name || foregroundRow.id}（不一致）` : ""}`,
          defaultCollapsed: true,
        },
        h(ScrollBox, { maxHeight: 100 },
          h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
            "运行身份同时决定 QQ/B站 用谁的人格；点角色卡会先存档，再停并重启 QQ/B站（在跑时）。"),
          // /characters 失败时用 /character-card 返回的 characters 兜底，卡片仍能切换/新建。
          h("div", { className: "qbw-role-grid" },
            ...characters.map((c) => {
              const active = c.id === currentId;
              return h("div", {
                key: c.id, className: "qbw-role-card" + (active ? " on" : ""),
                role: "button", tabIndex: 0, "aria-pressed": active ? "true" : "false",
                title: active
                  ? "运行身份；切到别的角色会先存档，并停/重启 QQ/B站"
                  : `把运行身份切到 ${c.name}（会先存档，并停/重启 QQ/B站）`,
                onClick: () => { void switchCharacter(c); },
                onKeyDown: (e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void switchCharacter(c); }
                },
              },
                avatarUrls[c.id]
                  ? h("img", {
                    className: "qbw-role-avatar qbw-role-avatar-img",
                    src: avatarUrls[c.id], alt: "", loading: "lazy",
                  })
                  : h("span", { className: "qbw-role-avatar" }, String(c.name || "?").slice(0, 1)),
                h("span", { className: "qbw-role-copy" },
                  h("b", null, displayNames[c.id] || c.name || c.id),
                  h("small", null, active
                    ? "运行身份"
                    : "点一下切换（会重启 QQ/B站）")),
                active
                  ? h("span", { className: "qbw-role-now" }, "当前")
                  : h("button", {
                    type: "button", className: "qbw-role-del",
                    title: `删除角色「${c.name}」`,
                    onClick: (e) => { e.stopPropagation(); void removeCharacter(c); },
                  }, "删除"));
            }),
            h("button", {
              type: "button", className: "qbw-role-card qbw-role-add",
              onClick: () => setShowCreate((v) => !v), disabled: !!busy,
            },
              h("span", { className: "qbw-role-avatar" }, "＋"),
              h("span", { className: "qbw-role-copy" }, h("b", null, showCreate ? "收起新建" : "新建角色"), h("small", null, "只填名字也能建")))),
          showCreate ? h("div", { style: { marginTop: "var(--qbw-space-2)", paddingTop: "var(--qbw-space-2)", borderTop: "var(--qbw-border) solid var(--qbw-line-soft)" } },
            h("div", { className: "qbw-row" },
              h("span", { className: "qbw-label" }, "新角色名"),
              h("input", { className: "qbw-input", value: name, placeholder: "例如 小咪", onChange: (e) => setName(e.target.value) })),
            h("div", { className: "qbw-actions" }, h(Btn, { onClick: create, disabled: !!busy || !name.trim() }, "创建并加载"))) : null)),

        // P58-R13：运行态独立于四页读写对象；开关/运行身份走 /api/fleet。
        // P64-R4：改成折叠卡（默认收起），进 2×2 的下排左；标题行写清「已启用 N/3 · 运行身份 X」。
        h(CollapsibleCard, {
          id: "char-runtime",
          title: "运行态",
          summary: `已启用 ${fleetEnabled}/${fleetMax}${foregroundRow ? ` · 运行身份：${foregroundRow.name || foregroundRow.id}` : ""}`,
          badge: { text: `${fleetEnabled}/${fleetMax}`, tone: fleetEnabled ? "ok" : "" },
          help: "只管运行时开关和运行身份；「设为运行身份」会二次确认：停 QQ/B站 → 归档会话 → 换指针 → 按原状态重启。最多同时启用 " + fleetMax + " 个；运行身份不能被停用；额度共用总额，这里只按角色分账。",
          defaultCollapsed: true,
        }, h("div", { className: "qbw-char-runtime" },
          fleetRows.length
            ? fleetRows.map((row) => h("div", { className: "qbw-row", key: row.id },
              // minWidth 112px 是结构尺寸（角色名列对齐），不属间距/字号刻度。
              h("span", { className: "qbw-label", style: { minWidth: "112px" } }, row.name || row.id),
              row.isForeground ? h("span", { className: "qbw-badge ok" }, "运行身份") : h("span", { className: "qbw-hint" }, "—"),
              h("span", { className: "qbw-hint" }, row.enabled ? "已启用" : "未启用"),
              h("span", { className: "qbw-hint", title: "按角色分账；总额度仍共用。不是今天的花费就写「上次 月-日」" },
                costLabel(row.cost)),
              h(Btn, {
                kind: "qbw-btn3", disabled: !!busy || !!fleetBusy,
                onClick: () => fleetAction(row.enabled ? "disable" : "enable", row.id,
                  row.enabled ? `✓ 已停用 ${row.name || row.id}` : `✓ 已启用 ${row.name || row.id}`),
              }, fleetBusy === `${row.enabled ? "disable" : "enable"}:${row.id}` ? "处理中…" : row.enabled ? "停用" : "启用"),
              row.isForeground || !row.enabled ? null : h(Btn, {
                kind: "qbw-btn3", disabled: !!busy || !!fleetBusy,
                title: "切换运行身份会停 QQ/B站 并归档会话（二次确认）",
                onClick: () => { void setForeground(row); },
              }, "设为运行身份")))
            : h("div", { className: "qbw-hint" }, "名册还没读出来；刷新页面再试。"))),

        // 存档 / 回档：折叠卡 + 限高列表（默认收起，展开查看与回档）。P64-R4 移到 2×2 的下排右。
        h(CollapsibleCard, {
          id: "char-archive",
          title: "存档与回档",
          count: `${snapshots.length} 份`,
          summary: "展开查看与回档；回档前会自动再存一份",
          defaultCollapsed: true,
          className: "qbw-archive",
        },
          h(ScrollBox, { maxHeight: 60, count: snapshots.length, unit: "份" },
            h("div", { className: "qbw-hint" }, overview?.snapshotNote || "回档只恢复人格/角色卡/内心/技巧/短时/B站行为；长时/关键记忆不截断。"),
            snapshots.length
              ? snapshots.map((item) => h("div", { key: item.slot, className: "qbw-item" },
                h("div", { style: { minWidth: 0 } },
                  h("div", { className: "qbw-label" }, item.label || `${current.name} · ${item.reason || "存档"}`),
                  h("div", { className: "qbw-hint" }, `${fmtTime(item.createdAt)} · 存档位 ${item.slot} · 记忆 ${fmtBytes(item.memoryBytes)}`)),
                h("div", { className: "qbw-actions qbw-actions-inline" },
                  h(Btn, {
                    kind: "qbw-btn2",
                    onClick: async () => {
                      if (!(await askConfirm({
                        title: `把「${current.name}」回档到 ${item.label || item.slot}？`,
                        message: "会先给当前状态再存一份。",
                        confirmText: "回档",
                        danger: true,
                      }))) return;
                      await act("restore", { id: current.id, slot: item.slot }, "✓ 已回档");
                    },
                  }, "回档"),
                  h(Btn, { kind: "qbw-btn3", onClick: () => removeSnapshot(item) }, "删除"))))
              : h("div", { className: "qbw-hint" }, "还没有存档；切换角色或点「立即存档」。")))),

        // 旧版补充
        data.card.legacy?.personaText
          ? h("div", { className: "qbw-infobox", style: { marginBottom: "var(--qbw-space-2)" } },
            h("b", null, "旧版人格补充："),
            `保留了 ${data.card.legacy.personaText.length} 字原文，继续注入；建议逐步拆进六维后清除。`,
            h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)" } },
              h(Btn, { kind: "qbw-btn2", onClick: () => setLegacyOpen((v) => !v) }, legacyOpen ? "收起原文" : "查看原文"),
              h(Btn, { kind: "qbw-btn2", onClick: () => runModelAction("extract", "已用模型拆旧卡"), disabled: !!genBusy || !!busy }, genBusy === "extract" ? "拆解中…" : "用模型拆进六维"),
              h(Btn, { kind: "qbw-btn3", onClick: async () => {
                if (!(await askConfirm({
                  title: "清空旧版补充？",
                  message: "原文件已备份，且可通过快照回档。",
                  confirmText: "清空",
                  danger: true,
                }))) return;
                await act("drop-legacy", { confirm: true }, "✓ 已清空旧版补充");
              }, disabled: !!busy }, "清除旧版")),
            // maxHeight 240px 是原文滚动区结构高度；间距/字号走 token。
            legacyOpen ? h("pre", { className: "qbw-code", style: { whiteSpace: "pre-wrap", maxHeight: "240px", overflow: "auto", marginTop: "var(--qbw-space-2)", fontSize: "var(--qbw-font-sm)" } }, data.card.legacy.personaText) : null)
          : null,

        // P59-R19：六维 = 6 个折叠组（手风琴）；默认只展开第一维，每维摘要显示「已填 x/y」。
        // 折叠的只是「看哪一维」；字段读写/保存/校验仍走原来的 dimension.id。
        h("div", { className: "qbw-dim-grid", role: "tablist", "aria-label": "角色卡六维" },
          ...(viewSchema?.dimensions ?? []).map((item) => {
            const s = viewStats?.dimensions?.[item.id] ?? { filled: 0, total: 0 };
            return h(CollapsibleCard, {
              key: item.id,
              id: `char-dim-${item.id}`,
              dataDim: item.id,
              title: item.label,
              summary: `已填 ${s.filled}/${s.total}`,
              badge: { text: `${s.filled}/${s.total}`, tone: s.filled ? "ok" : "" },
              open: openDimId === item.id,
              onToggle: () => openDim(item.id),
              className: "qbw-dim-card",
            });
          })),
        // 面板：只渲染当前展开的那一维（与旧页签一致：一次只编辑一维；总高有 ScrollBox 兜底）。
        // P64-R4：「显示全部 N 项」已进上方工具行尾，这里不再有整行单按钮。
        // P64-R5：一维都没展开时整块不渲染——面板自带边框/底色，留着就是一个空虚线框（空占位行）。
        dimension
          ? h("div", { className: "qbw-dim-panel" }, renderDimensionPanel(dimension))
          : null,

        // P60-R9：提示词工作区默认展开，左右两栏各自滚动（1100 以下单栏、仍各自滚）。
        // P64-R4：去掉外面那层折叠卡——注入 / 最终预览本来就是两张卡，卡里再套卡是多余的框；
        //          两栏各自的「收起 / 展开预览」仍在（联动），所以入口能力没少。
        h("div", { id: "char-prompt", className: "qbw-char-prompt-body", "data-collapse-id": "char-prompt" },
          h(PromptWorkspace, { busy, setBusy, toast, goTab })));
    }
