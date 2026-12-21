/* ============================================================================
 * 12c-character-profile —— 角色卡页顶部「对外资料」compact 卡（P59-R4）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 数据：GET  /character-profile?id=        → { profile, name, hasAvatar, avatarUrl }
 *       GET  /character-profile?all=1     → { characters:[{id,name,avatarUrl,hasAvatar,…}] }
 *       POST /character-profile           → { action:'save', id, patch } / { action:'remove-avatar', id }
 *       POST /character-avatar?id=        → 原始字节（content-type = image/png|jpeg|webp，≤2MB）
 * 定位：手机端只读；这里改的是「别人看到的名字/一句话/头像/挂哪个 QQ/B站 归谁」。
 *       昵称留空 = 用角色名；签名 ≤60 字；QQ 号 5–12 位数字；B站 账号全局只归一个角色。
 * 视觉：一行/两行扁平布局（44px 头像 + 4 个字段 + 保存），只用 --qbw-* 语义 token，
 *       1440 双列不挤、1100 自动换行，不写 height:100%。
 * ========================================================================== */
    const PROFILE_AVATAR_ACCEPT = "image/png,image/jpeg,image/webp";
    const PROFILE_AVATAR_MIMES = ["image/png", "image/jpeg", "image/webp"];
    const PROFILE_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
    const PROFILE_DISPLAY_NAME_MAX = 20;
    const PROFILE_SIGNATURE_MAX = 60;

    // 首字圆形色块（QQ 默认头像手感）：没上传头像时手机/桌面都用它，不上传也不难看。
    function profileInitialOf(name) {
      const chars = Array.from(String(name || "?").trim());
      return chars.length ? chars[0] : "?";
    }

    function profileDraftOf(profile) {
      const p = profile && typeof profile === "object" ? profile : {};
      const qq = p.qq && typeof p.qq === "object" ? p.qq : {};
      const wechat = p.wechat && typeof p.wechat === "object" ? p.wechat : {};
      const bili = p.bili && typeof p.bili === "object" ? p.bili : {};
      return {
        displayName: String(p.displayName || ""),
        signature: String(p.signature || ""),
        account: String(qq.account || ""),
        wechat: String(wechat.account || ""),
        bili: bili.accountControl === true,
      };
    }

    /**
     * @param {{id?:string, name?:string, busy?:string, toast?:Function, onChanged?:Function}} props
     *   `id` 是「编辑对象」；`onChanged()` 在保存/上传后让页面重拉名册头像缩略图。
     */
    function CharacterProfileCard({ id, name, busy, toast, onChanged }) {
      const targetId = String(id ?? "").trim();
      const [data, setData] = useState(null);
      const [draft, setDraft] = useState(null);
      const [err, setErr] = useState("");
      const [saving, setSaving] = useState(false);
      const [uploading, setUploading] = useState(false);
      const fileRef = useRef(null);

      const load = useCallback(async () => {
        if (!targetId) { setData(null); setDraft(null); return; }
        setErr("");
        try {
          const r = await api(withCharacterId("/character-profile", targetId));
          if (r?.ok === false) {
            setErr(`${r.error || "资料没读出来"}${r.hint ? `；${r.hint}` : ""}`);
            setData({ profile: null, hasAvatar: false, avatarUrl: "", name });
            setDraft(profileDraftOf(null));
            return;
          }
          setData(r);
          setDraft(profileDraftOf(r?.profile));
        } catch (e) {
          setErr(`读取对外资料失败：${e.message}${e.hint ? `（${e.hint}）` : ""}`);
          setData({ profile: null, hasAvatar: false, avatarUrl: "", name });
          setDraft(profileDraftOf(null));
        }
      }, [targetId, name]);
      useEffect(() => { void load(); }, [load]);

      if (!targetId) return null;
      const profileName = String(data?.name || name || targetId);
      const hasAvatar = data?.hasAvatar === true && Boolean(data?.avatarUrl);
      const current = draft || profileDraftOf(data?.profile);
      const dirty = Boolean(draft && data && JSON.stringify(current) !== JSON.stringify(profileDraftOf(data.profile)));
      const working = saving || uploading || Boolean(busy);

      const setField = (key, value) => setDraft((prev) => ({ ...(prev || profileDraftOf(data?.profile)), [key]: value }));

      const save = async ({ takeover = false } = {}) => {
        if (!dirty || working) return false;
        setSaving(true);
        try {
          const body = {
            action: "save",
            id: targetId,
            patch: {
              displayName: current.displayName,
              signature: current.signature,
              qq: { account: current.account },
              wechat: { account: current.wechat },
              bili: { accountControl: current.bili },
            },
          };
          if (takeover) body.takeover = true;
          let r;
          try {
            r = await api(withCharacterId("/character-profile", targetId), { method: "POST", body });
          } catch (e) {
            if (e?.code === "BILI_CONTROL_TAKEN" && !takeover) {
              const ownerName = String(e?.data?.owner?.name || "别的角色");
              // P64-R4：原生 confirm → 站内 askConfirm（深色/移动端同一套视觉，能分段）。
              const seize = await askConfirm({
                title: `B站 账号现在归「${ownerName}」管，要抢过来吗？`,
                message: `抢过来以后只有「${profileName}」能发评论/私信/动态，「${ownerName}」只能用这个账号看视频。`,
                confirmText: "抢过来",
                danger: true,
              });
              if (seize) {
                setSaving(false);
                return await save({ takeover: true });
              }
              toast?.("✗ 已取消：B站 账号没换手");
              return false;
            }
            throw e;
          }
          if (r?.ok === false) { toast?.(`✗ ${r.error}${r.hint ? `；${r.hint}` : ""}`); return false; }
          setData(r);
          setDraft(profileDraftOf(r?.profile));
          toast?.(`✓ 对外资料已保存 · ${profileName}`);
          onChanged?.();
          return true;
        } catch (e) {
          toast?.(`✗ 保存失败：${e.message}${e.hint ? `（${e.hint}）` : ""}`);
          return false;
        } finally {
          setSaving(false);
        }
      };

      const pickAvatar = () => {
        if (working) return;
        try { fileRef.current?.click(); } catch {}
      };

      const uploadAvatar = async () => {
        const input = fileRef.current;
        const file = input?.files && input.files[0] ? input.files[0] : null;
        if (input) { try { input.value = ""; } catch {} }
        if (!file) return;
        const mime = String(file.type || "").toLowerCase();
        if (!PROFILE_AVATAR_MIMES.includes(mime)) {
          toast?.("✗ 头像只收 PNG / JPEG / WebP；不接受 SVG / GIF", "error");
          return;
        }
        if (file.size > PROFILE_AVATAR_MAX_BYTES) {
          toast?.("✗ 头像最多 2 MB，把图片压小一点再传", "error");
          return;
        }
        setUploading(true);
        try {
          const r = await api(`/character-avatar?id=${encodeURIComponent(targetId)}`, {
            method: "POST",
            rawBody: file,
            headers: { "content-type": mime },
          });
          if (r?.ok === false) { toast?.(`✗ ${r.error}${r.hint ? `；${r.hint}` : ""}`); return; }
          toast?.(`✓ 头像已更新 · ${profileName}（手机端 5 秒内可见）`);
          await load();
          onChanged?.();
        } catch (e) {
          toast?.(`✗ 头像没传上去：${e.message}${e.hint ? `（${e.hint}）` : ""}`);
        } finally {
          setUploading(false);
        }
      };

      const removeAvatar = async () => {
        if (working) return;
        if (!(await askConfirm({
          title: `移除「${profileName}」的头像？`,
          message: "手机端会回退成名字首字的圆形色块，随时可以再传。",
          confirmText: "移除",
          danger: true,
        }))) return;
        setUploading(true);
        try {
          const r = await api(withCharacterId("/character-profile", targetId), {
            method: "POST", body: { action: "remove-avatar", id: targetId },
          });
          if (r?.ok === false) { toast?.(`✗ ${r.error}${r.hint ? `；${r.hint}` : ""}`); return; }
          toast?.(`✓ 头像已移除 · ${profileName}（手机端回退成首字色块）`);
          setData(r);
          setDraft(profileDraftOf(r?.profile));
          onChanged?.();
        } catch (e) {
          toast?.(`✗ 头像没移除：${e.message}${e.hint ? `（${e.hint}）` : ""}`);
        } finally {
          setUploading(false);
        }
      };

      const avatarNode = hasAvatar
        ? h("img", { className: "qbw-profile-avatar-img", src: data.avatarUrl, alt: `${profileName} 的头像`, loading: "lazy" })
        : h("span", { className: "qbw-profile-avatar-text", "aria-hidden": "true" }, profileInitialOf(profileName));

      const field = (key, label, options = {}) => h("label", { className: `qbw-profile-field${options.wide ? " is-wide" : ""}` },
        h("span", { className: "qbw-profile-label" }, label),
        h("input", {
          className: "qbw-input qbw-profile-input",
          value: String(current[key] ?? ""),
          placeholder: options.placeholder || "",
          maxLength: options.maxLength,
          inputMode: options.inputMode,
          title: options.title || label,
          disabled: working,
          onChange: (e) => setField(key, e.target.value),
          onKeyDown: (e) => { if (e.key === "Enter") { e.preventDefault(); void save(); } },
        }));

      return h("div", {
        className: "qbw-card qbw-profile-card",
        "data-p59-profile": targetId,
        "data-profile-id": targetId,
        "data-has-avatar": hasAvatar ? "true" : "false",
      },
        h("h4", null, "对外资料",
          h("span", { className: "qbw-badge ok" }, "手机端只读"),
          hasAvatar ? h("span", { className: "qbw-badge" }, "头像已上传") : h("span", { className: "qbw-badge" }, "用名字首字"),
          current.bili ? h("span", { className: "qbw-badge warn" }, "B站 归它管") : null),
        err ? h("div", { className: "qbw-err", style: { marginBottom: "var(--qbw-space-2)" } }, err) : null,
        h("div", { className: "qbw-profile-row" },
          h("div", { className: "qbw-profile-avatar-wrap" },
            h("button", {
              type: "button",
              className: "qbw-profile-avatar",
              title: hasAvatar ? "点击换一张头像（PNG/JPEG/WebP，≤2MB）" : "点击上传头像（PNG/JPEG/WebP，≤2MB）",
              "aria-label": hasAvatar ? "换头像" : "上传头像",
              disabled: working,
              onClick: pickAvatar,
            }, uploading ? h("span", { className: "qbw-profile-avatar-text" }, "…") : avatarNode),
            hasAvatar
              ? h("button", { type: "button", className: "qbw-profile-remove", disabled: working, onClick: removeAvatar }, "移除")
              : h("span", { className: "qbw-profile-remove is-empty" }, "未上传")),
          field("displayName", "对外昵称", { maxLength: PROFILE_DISPLAY_NAME_MAX, placeholder: profileName, title: "留空 = 用角色名；最多 20 字" }),
          field("signature", "签名", { maxLength: PROFILE_SIGNATURE_MAX, placeholder: "一句话介绍（≤60 字）", title: "手机列表和资料页显示这一句；最多 60 字", wide: true }),
          field("account", "QQ 号", { maxLength: 12, inputMode: "numeric", placeholder: "不挂就留空", title: "5–12 位数字；只保存字段，用来匹配 QQ 频道" }),
          field("wechat", "微信小号", { maxLength: 128, placeholder: "留空 = 未绑定微信", title: "填 ta 自己的微信小号原始 ID（1–128 位，字母/数字/下划线开头，可含 . @ + -）；留空 = 未绑定微信。这里只保存绑定字段，不登录、不启动微信，也不切换运行身份。" }),
          h("label", { className: "qbw-profile-field is-bili" },
            h("span", { className: "qbw-profile-label" }, "B站"),
            h("span", { className: "qbw-profile-check" },
              h("input", {
                type: "checkbox",
                checked: current.bili === true,
                disabled: working,
                onChange: (e) => setField("bili", e.target.checked),
              }),
              h("span", null, "账号归它管"))),
          h("div", { className: "qbw-profile-actions" },
            h(Btn, { onClick: () => void save(), disabled: working || !dirty }, saving ? "保存中…" : dirty ? "保存" : "已保存"),
            h(HoverHint, { text: "对外昵称/签名/头像只在手机端展示；QQ 号先存字段，用来匹配 QQ 频道；微信小号只用于绑定角色，留空 = 未绑定；B站 账号全局只能归一个角色，勾给别的角色时会问「要不要抢过来」。这里不会重启 QQ/B站，也不登录或启动微信，也不切换运行身份。" }))),
        h("input", {
          ref: fileRef,
          type: "file",
          accept: PROFILE_AVATAR_ACCEPT,
          hidden: true,
          "aria-hidden": "true",
          tabIndex: -1,
          onChange: () => void uploadAvatar(),
        }),
        h("p", { className: "qbw-hint qbw-profile-note" },
          `手机端头像/昵称/签名只读。昵称留空就用「${profileName}」；没有头像时手机显示名字首字。`),
      );
    }
