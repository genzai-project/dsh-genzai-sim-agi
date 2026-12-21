// P75-S6（R14–R16）：外围页（QQ/微信/B站/工作/画画/工具/同类账号/手机/桌宠/能力/关于）文案、状态色、间距与生成物源头回归。
// 离线静态断言：只读仓库源码/生成物，不读真实 config/data，不连桥接/DSH。
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (rel) => fs.readFileSync(new URL(rel, root), 'utf8');
const ui = (name) => read(`plugins/dsh-genzai-sim-agi/src-ui/${name}`);
const client = read('plugins/dsh-genzai-sim-agi/lib/client.js');
const css = ui('console.css');

let passed = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures.push(label); console.error(`❌ ${label} ${extra}`); }
}
const includes = (text, needle, label) => ok(String(text).includes(needle), label, `缺少：${needle}`);
const notIncludes = (text, needle, label) => ok(!String(text).includes(needle), label, `仍含：${needle}`);

const p09 = ui('09-qq.js');
const p09a = ui('09a-chat-policy.js');
const p09b = ui('09b-wechat.js');
const p10 = ui('10-bili.js');
const p16c = ui('16c-about.js');
const p16d = ui('16d-work.js');
const p16g = ui('16g-paint.js');
const p16h = ui('16h-tools.js');
const p16k = ui('16k-same-account.js');
const p16l = ui('16l-mobile.js');
const p16m = ui('16m-identity-pill.js');
const p16p = ui('16p-pet.js');
const p16z = ui('16z-capabilities.js');
const catalog = read('src/capabilities/catalog.js');
const cap05b = ui('05b-capabilities.js');

// ── R14：中危（P-01..P-08）────────────────────────────────────────────────────
// P-01 QQ：profile 标签中文化、去 P74 / 固定 reserved2 常显
includes(p09, 'h("option", { value: "full" }, "全量（兼容）")', 'P-01：QQ 工具面 full 标签中文、value 保留');
includes(p09, 'h("option", { value: "balanced" }, "平衡（推荐）")', 'P-01：QQ 工具面 balanced 标签中文、value 保留');
includes(p09, 'h("option", { value: "compact" }, "最省")', 'P-01：QQ 工具面 compact 标签中文、value 保留');
notIncludes(p09, 'full（全量，兼容）', 'P-01：QQ 下拉不再带原始 profile 串');
notIncludes(p09, 'P74 起工具', 'P-01：QQ 工具面摘要不再写 P74');
includes(p09, 'summary: "三种档位；现在工具按角色和场景自动给，这里只留兼容旧配置"', 'P-01：QQ 工具面摘要改人话');
includes(p09, 'hint: "默认平衡档；切换后需重启 DSH 才生效"', 'P-01：QQ 工具面行说明去 balanced 键名');
notIncludes(p09, '"工具仿真（固定 reserved2）"', 'P-01：QQ 运行模式常显不再带固定 reserved2');
notIncludes(p09, 'reserved2', 'P-01：reserved2 已从可见文案清零（P79-S3）');
includes(p09, '预留位（当前版本不用，先别填）', 'P-01：运行模式问号改说「预留位」');

// P-02 WeChat 白名单标签 / 错误码人话 / 告警去内部码
includes(p09b, 'h("span", null, "白名单 · 私聊好友")', 'P-02：微信私聊白名单主标签去配置键');
includes(p09b, 'h("span", null, "白名单 · 群")', 'P-02：微信群白名单主标签去配置键');
notIncludes(p09b, '（wechat.allow.private）', 'P-02：微信主标签不再出现 wechat.allow.private');
notIncludes(p09b, '（wechat.allow.groups）', 'P-02：微信主标签不再出现 wechat.allow.groups');
includes(p09b, 'function wechatErrText(code, fallback)', 'P-02：微信错误码→人话映射存在');
includes(p09b, '当前小助手还不支持这个动作，可以先在微信里手动完成', 'P-02：FEATURE_DISABLED 主区翻成人话动作');
includes(p09b, '微信版本不支持（只支持 4.2.0.53），请换到支持的版本后再试', 'P-02：版本不符翻成人话动作');
includes(p09b, 'ovErr.code ? wechatErrText(ovErr.code', 'P-02：overview 错误条不再直接拼原始 code');
includes(p09b, 'wechatErrText(helper.lastErrorCode', 'P-02：小助手状态副文案不再直接拼原始 code');
includes(p09b, 'wechatErrText(rt?.lastErrorCode', 'P-02：收发状态副文案不再直接拼原始 code');
includes(p09b, 'wechatErrText(lc.code, "发送没成功")', 'P-02：最近发送失败不再裸出 code');
includes(p09b, '页面最近一次操作的错误码：${[ovErr?.code, helperMsg?.code].filter(Boolean).join(" / ")}', 'P-02：原始错误码收进「小助手与诊断」折叠');
notIncludes(p09b, '当前小助手适配层不支持的朋友圈动作会明确报 FEATURE_DISABLED，不会假装成功。', 'P-02：朋友圈常显告警不再写 FEATURE_DISABLED');
includes(p09b, '页面会写「功能未开启」并如实报错，不假装成功。', 'P-02：朋友圈问号把 FEATURE_DISABLED 翻成「功能未开启」（P79-S3）');
notIncludes(p09b, '自动三项默认全关；开不开由你决定', 'P-02：朋友圈重复 warnbox 已删');

// P-03 WeChat 主区去内部称法/字段名/未知适配器
notIncludes(p09b, '九节脊梁', 'P-03：微信页常显去「九节脊梁」');
includes(p09b, '"微信的提示词和场景都在「角色卡 → 提示词注入」里；平台页签选「微信」。这里不重复造编辑器。"', 'P-03：微信提示词入口改人话');
includes(p09b, 'h(Row, { label: "ta 的群昵称"', 'P-03：群昵称标签去 names 键名');
includes(p09b, 'h(Row, { label: "别名"', 'P-03：别名标签去 aliases 键名');
notIncludes(p09b, '（names）', 'P-03：主标签不再带（names）');
notIncludes(p09b, '（aliases）', 'P-03：主标签不再带（aliases）');
includes(p09b, 'helper.adapter === "vendor" ? "真实小助手" : "小助手"', 'P-03：未知适配器统一显示「小助手」');
includes(p09b, '小助手是独立的 Python 进程（wechat-helper/），由桥接用配置里的 Python 拉起并托管，只监听 127.0.0.1', 'P-03：进程/监听/令牌机制仍保留在折叠诊断（合法排障出口）');

// P-04 工具页过期指针
includes(p16h, '工具开关（只列真正影响工具面的）', 'P-04/P77-S6：工具页开关说明收进本页次级折叠卡（同源对账 + 保存/重启时机）');
notIncludes(p16h, '关掉即从模型工具面移除；开关只在本页改，改完记得保存并重启 DSH。', 'P-04/P77-S6：旧一刀切开关说明已退役');
notIncludes(p16h, '和「QQ → 详细设置」里的工具开关是同一份配置。', 'P-04：工具页删除过期跨页指针');

// P-05 桌宠主区/toast/chips 去工具名、模型 id、英文反应键
includes(p16p, '看屏幕额度：摘要 ${Number(eyeLimits.summary?.used) || 0}', 'P-05：看屏幕额度行保留数值状态');
notIncludes(p16p, '（只给主循环 home_eye）', 'P-05：看屏幕额度常显去 home_eye');
includes(p16p, 'toast?.("✓ 已推一句（和 ta 说话共用限额和安静时段）")', 'P-05：推送 toast 去 home_pet');
includes(p16p, '主循环可以请 ta：过来、回去、站好、躲开、跟随、做动作、换表情、自拍、报状态。', 'P-05：主循环能请 ta 做的事改人话');
notIncludes(p16p, '主循环能用 home_pet 指挥 ta', 'P-05：常显去 home_pet 工具名');
includes(p16p, '和 ta 聊天有独立限额；「主循环推一句」也走同一套限额和安静/全屏闸门。', 'P-05：聊天说明去 pet-chat 模型 id');
notIncludes(p16p, '聊天走 pet-chat 模型', 'P-05：常显不再带 pet-chat 模型 id');
notIncludes(p16p, '摸头 pat', 'P-05：反应 chips 去英文键后缀（摸头 pat）');
notIncludes(p16p, '拽尾 tail', 'P-05：反应 chips 去英文键后缀（拽尾 tail）');
notIncludes(p16p, '戳 poke', 'P-05：反应 chips 去英文键后缀（戳 poke）');
notIncludes(p16p, '挠痒 tickle', 'P-05：反应 chips 去英文键后缀（挠痒 tickle）');
includes(p16p, '[["head", "头", "摸头", "pat"], ["face", "脸", "摸头", "pat"], ["body", "身体", "戳一下", "poke"], ["tail", "尾巴", "拽尾巴", "tail"], ["feet", "脚", "挠痒痒", "tickle"]]', 'P-05：反应 chips 纯中文、reactionKey 保留');
includes(p16p, '数值只由 ta 自己更新（让 ta 自己更新心情）', 'P-05：问号内工具名改人话（P79-S3）');

// P-06 桌宠常显 ≤80、细节进问号
includes(p16p, '`自主节奏：${dayPartLabel}${autonomyInfo?.late ? "（轻声）" : ""} · 连续用电脑 ${Number(autonomyInfo?.activeMinutes) || 0} 分钟 · 下次主动约 ${proactiveNextText}`', 'P-06：自主节奏常显压成一句状态');
includes(p16p, '`桌面自主：看窗口好奇 ${autonomyInfo?.curious !== false ? "开" : "关"} · 自己找事 ${autonomyInfo?.life !== false ? "开" : "关"} · 当前闸门 ${hintText}`', 'P-06：桌面自主常显压成开关+闸门');
notIncludes(p16p, '互动待汇总 ${Number(interactionInfo?.pendingCount) || 0} 次/已投 ${Number(interactionInfo?.delivered) || 0} 批`', 'P-06：互动批次数不再放常显行尾');
notIncludes(p16p, '今天主动跳过 ${proactiveInfo?.skipped || "无"} · 当前闸门', 'P-06：跳过次数移出常显行');
includes(p16p, '互动待汇总 ${Number(interactionInfo?.pendingCount) || 0} 次 / 已投 ${Number(interactionInfo?.delivered) || 0} 批。', 'P-06：互动统计收进关心节奏问号');
includes(p16p, '今天主动跳过 ${proactiveInfo?.skipped || "无"}。', 'P-06：主动跳过统计收进桌面自主问号');
// P77-FIX2（f2）：新增手动形态 auto/pro/flash 后，等待态与当前形态行都要显示当前选择。
includes(p16p, ': "形态：等待桌宠上报（可自己选 自动 / 只用 pro / 只用 flash）";', 'P-06：形态等待态常显收成一句');
includes(p16p, '`当前形态：${formNameLabel || String(skinRun.form)} · ${formModeLabel} · 大小在桌面菜单里调`', 'P-06：当前形态常显只留结论（含手动形态）');
includes(p16p, '当前大小：${formSizeText}', 'P-06：三形态大小细节保留在形态问号');
includes(p16p, '? `✓ 已授权 · 剩余 ${computerRemainingText}`', 'P-06：电脑权限已授权常显只留剩余时间');
includes(p16p, ': "○ 未授权")', 'P-06：电脑权限未授权常显收成一句');
includes(p16p, '再点桌宠菜单第 9 个「电脑权限」图标并中止任务；右键不会自动收回。', 'P-06：收回/右键细节收进电脑权限问号');
includes(p16p, '`保留打码图：${eyes.keepShots ? "开（最多 20 张，可在本页清理）" : "关（只在内存）"} · 只影响页面试拍`', 'P-06：保留打码图常显压短并去工具名');
includes(p16p, 'ta 自己看完的图用完就丢、不留图', 'P-06/P-05：home_eye 机制改写进隐私问号');
notIncludes(p16p, 'home_eye 工具看完就丢', 'P-05：常显去 home_eye 工具说明');

// P-07 状态色：未安装中性、待批准黄
includes(p16p, 'const petTone = running ? "good" : (st ? (installed ? "warn" : "") : "");', 'P-07：桌宠未安装走中性灰，已装未运行 warn');
notIncludes(p16p, 'installed ? "warn" : "bad"', 'P-07：桌宠未安装不再 bad 红');
includes(p16d, '工作会停下来等批准；这里只读，不会替你点", tone: "warn" }', 'P-07：工作页「等主循环批准」改 warn 黄');
notIncludes(p16d, '个关键节点等主循环`, detail: "工作会停下来等批准；这里只读，不会替你点", tone: "bad"', 'P-07：工作页待批准不再 bad 红');

// P-08 手机端配置页代号/真实域名/路径键名/确认串/未知 code
includes(p16l, '（本插件不打包、不自动登录）', 'P-08：手机步骤 GENZAI 代号改「本插件」');
notIncludes(p16l, 'GENZAI 不打包', 'P-08：手机步骤不再出现 GENZAI 代号');
includes(p16l, 'placeholder: "https://example-tailnet.ts.net/m/"', 'P-08：出门地址占位符改示例域名');
notIncludes(p16l, 'tail9a0450', 'P-08：不再保留真实实例域名');
includes(p16l, 'hint: "只清理手机上传图片的按日归档"', 'P-08/7A-11：上传保留 hint 去数据根路径');
notIncludes(p16l, '<数据根>/mobile/uploads', 'P-08/7A-11：上传保留 hint 不再写数据根路径');
includes(p16l, 'hint: "审计记录按约 512KB 分段保留"', 'P-08/7A-11：审计保留 hint 人话化');
notIncludes(p16l, '审计文件按 512KB 轮转', 'P-08/7A-11：审计 hint 去内部轮转术语');
includes(p16l, 'message: "只清掉「收起」名单；电脑上的作品文件一个都不会删。"', 'P-08：清空回收站确认去掉 works.json 路径');
notIncludes(p16l, 'data/mobile/works.json', 'P-08：清空确认不再写 data/mobile/works.json');
includes(p16l, '关主循环/停桥接/重启桥接仍要求输入固定口令', 'P-08：强确认串改固定口令说法');
notIncludes(p16l, '强确认串（代码固定）', 'P-08：不再写强确认串（代码固定）');
includes(p16l, 'warnings.map((item) => String(item?.message || "").trim() || "有一项设置需要注意，请检查后再保存。")', 'P-08：未知 warning 不回显原始 code，给中文通用提示');
notIncludes(p16l, 'item?.message || item?.code || ""', 'P-08：warning 不再回退 item.code');
notIncludes(p16l, '设置只写 mobile.*', 'P-08：高级参数不再常显 mobile.* 键名');
includes(p16l, 'MOBILE_PRIVACY_SUMMARY = "只在你配对过的手机上才能找到 ta；出门连接走加密房间，公网对端一律拒绝。"', '7A-12：手机隐私常显只留一句安全边界');
includes(p16l, 'const MOBILE_PRIVACY_DETAIL = [', '7A-12：隐私细节收进问号数据');
includes(p16l, 'h(HoverHint, { text: MOBILE_PRIVACY_DETAIL, label: "隐私说明" })', '7A-12：IndexedDB/系统锁细节进隐私问号');
notIncludes(p16l, 'MOBILE_PRIVACY_LINES', '7A-12：旧四行长说明已替换');
includes(p16l, 'IndexedDB', '7A-12：隐私承诺要点仍保留在问号内');

// 7A-02 QQ 备注空态 / 7A-04 三名单去重 / 7A-05 朋友圈去重 / 7A-03 群策略
includes(p09, '还没有；遇到新词或口癖，可以告诉 ta 记下来', '7A-02：QQ 备注空态去 home_qq_note(append)');
notIncludes(p09, '还没有；遇到新词/口癖用 home_qq_note(append)', '7A-02：QQ 备注空态旧文案已删');
includes(p09, '或让 ta 用 home_qq_note(append) 一条一条记', '7A-02：工具名仍保留在问号说明');
includes(p09b, 'h("div", { className: "qbw-hint" }, "黑名单优先；管理员私聊始终放行；群以群白名单为准。")', '7A-04：微信三名单常显去重为一句');
notIncludes(p09b, '黑名单最先生效；管理员私聊始终放行；群以群白名单为准。改完点底部保存。', '7A-04：常显不再重复「改完点底部保存」');
includes(p09b, '黑名单最先生效（命中的用户/会话不读不回，管理员也不例外）', '7A-04：三名单细则保留在问号内');
includes(p09b, 'h("div", { className: "qbw-hint" }, "自动点赞/评论/发朋友圈默认全关；自动发还受「发布朋友圈总闸」约束。")', '7A-05：朋友圈自动三项只保留一条常显');
notIncludes(p09b, '⚠️ 自动三项默认全关；开不开由你决定。', '7A-05：重复的 warnbox 已删');
ok((p09b.match(/自动点赞\/评论\/发朋友圈默认全关；自动发还受/g) || []).length === 1, '7A-05：自动三项默认全关常显只出现一次');

// ── R15：低危 / px / token / 生成物源头（P-09..P-22）────────────────────────────
// P-09 B站重复登录卡
includes(p10, 'title: "登录核查"', 'P-09：B站第二张登录卡拆为「登录核查」职责');
notIncludes(p10, 'title: "登录状态"', 'P-09：删除同源重复的「登录状态」卡');
ok((p10.match(/title: "B站登录"/g) || []).length === 1, 'P-09：B站登录卡只保留一张');
notIncludes(p10, 'key: "login", tag: "账号"', 'P-09：B站「我在做」不再重复列登录');
includes(p10, '如果 B站 上改了名，核查会显示最新昵称。', 'P-09：文案引用改到「登录核查」卡');
includes(p10, 'title: "登录核查",', 'P-09：登录核查卡存在');
includes(p10, 'actions: [h(Btn, { kind: "qbw-btn2", onClick: verifyAll, disabled: !!busy || !fishOn, title: fishOn ? "向 B站 核查小肥鱼与主人号的登录是否仍有效" : "先扫码登录小肥鱼" }, "核查登录")]', 'P-09：核查登录归到登录核查卡（P77-S9 起 fishOn 为真实登录配置）');

// P-10 B站回退原值/路径/内部动作名
notIncludes(p10, '` · rpid ${l.rpid ?? "?"}`', 'P-10：点赞历史评论行不再显示 rpid 原值');
notIncludes(p10, '旧版只存了 rpid/时间，昵称缺失', 'P-10：旧记录提示去 rpid 术语');
includes(p10, '旧版记录缺昵称', 'P-10：旧记录提示改中性中文');
includes(p10, '运行记录保存在本机数据目录的 fish-guard.json；失败明细里的原始编号只用于排障。', 'P-10：fish-guard.json 移入问号（合法诊断）');
notIncludes(p10, '" · 记录在 ", h("code", { className: "qbw-code" }, "fish-guard.json")', 'P-10：主区不再常显 fish-guard.json 文件路径');
includes(p10, 'data.credentials ? "已登录 ✓" : "还没登录 —— 取评论会只剩 0~3 条，点赞目标会很少"', 'P-10：登录态去 cookie 术语');
notIncludes(p10, 'cookie 已配置 ✓', 'P-10：主区不再显示 cookie 已配置');
notIncludes(p10, '缺 cookie ——', 'P-10：主区不再显示缺 cookie');
includes(p10, '✗ 有一条没点赞成功${f.message ? `：${f.message}` : "，可以稍后重试"}', 'P-10：失败明细不再裸出 rpid/code');
includes(p10, 'h("details", { className: "qbw-hint" }, h("summary", null, "排障详情")', 'P-10：原始编号/错误码收进排障折叠');
includes(p10, 'r.bvid ? h("a", { href: `https://www.bilibili.com/video/${r.bvid}`, target: "_blank", rel: "noreferrer" }, r.bvid) : h("span", { title: r.oid ? `内部编号 oid ${r.oid}` : "" }, "视频编号暂缺")', 'P-10：oid 回退改中性占位，原始 oid 只进 title 诊断');
notIncludes(p10, '(r.oid ? `oid ${r.oid}` : "—")', 'P-10：主区不再显示 oid 原值');
includes(p10, 'r.gather.uname || "一条评论"', 'P-10：聚拢对象缺昵称时用中文占位');
notIncludes(p10, 'r.gather.uname || r.gather.rpid', 'P-10：聚拢对象不再回退 rpid 原值');
includes(p10, '["来源", item.local ? "本地视频" : (item.source || "自动记录")]', 'P-10：观看详情来源回退改中文占位');
notIncludes(p10, 'item.source || "debrief"', 'P-10：来源不再回退 debrief 内部动作名');
notIncludes(p10, 'dry-run 不记录', 'P-10/7A-07：dry-run 说明改人话');
notIncludes(p10, '单独跑 fish-guard like 时触发', 'P-10：不再常显 fish-guard like 内部动作名');
includes(p10, '点赞只在 ta 自己决定评论或单独做点赞检查时触发', 'P-10：点赞触发说明改人话');
includes(p10, '"只保存登录状态用来读取偏好；不会用主人号发评论/动态。"', 'P-10：扫码弹层去 cookie 术语');
notIncludes(p10, '只保存 cookie 用来读取偏好', 'P-10：扫码弹层旧 cookie 文案已删');

// P-11 人称/术语
includes(p09, '⚠️ 人数过多或过于活跃的群会明显加快额度消耗，请谨慎设置大群/高活跃阈值，避免把朋友群误判成大群。', 'P-11：QQ 告警改「你」并中文化额度消耗');
notIncludes(p09, '您的 Token 消耗速度', 'P-11：QQ 告警不再出现「您的 Token」');

// P-13 关于页
includes(p16c, '"还没有更新记录"', 'P-13：空态标题改「还没有更新记录」');
notIncludes(p16c, '暂无更新记录', 'P-13：旧空态措辞已删');
includes(p16c, 'data?.changelog?.text || (err ? "读取更新日志失败；请重试读取项目信息。" : (data ? "还没有可显示的更新日志。" : "读取中…"))', 'P-13：全文日志空文本不再永远显示读取中');
includes(p16c, 'h("span", { className: "qbw-about-kicker" }, "当前版本")', 'P-13：版本卡副文案改人话');
includes(p16c, 'h("dt", null, "版本来源"), h("dd", null, data?.versionSource || "package.json")', 'P-13：版本来源收进问号');
notIncludes(p16c, '版本来自 ${data?.versionSource ?? "package.json"}', 'P-13：主区不再常显版本来自 package.json');
includes(p16c, 'h("b", null, actionError ? "更新操作没有完成" : "读不到发行版更新服务")', 'P-13：更新失败告警标题改人话');
includes(p16c, 'updateFailure.code ? h("code", { className: "qbw-about-code", "data-update-error-code": "1" }, updateFailure.code) : null', 'P-13：更新失败原始 code 收进问号');
notIncludes(p16c, '上次更新被阻止（${lastApply.code || "failed"}）', 'P-13：主区不再裸拼 lastApply.code');
includes(p16c, 'summary: showFullLog ? "正在查看完整更新日志"', 'P-13：更新记录模块副标题去 CHANGELOG.md 路径');
includes(p16c, '"data-changelog-full": "1"', 'P-13：日志来源保留在折叠内（完整日志视图）');
includes(p16c, 'lastResult.backupId ? ` · 备份 ${lastResult.backupId}` : ""', 'P-13：上次结果保留备份编号（安全提示）');

// P-14 画画页
notIncludes(p16g, 'OOM', 'P-14：画画页不再出现 OOM 术语');
includes(p16g, '默认 15 分钟；内存不够或超时会降档重试一次', 'P-14：视频超时 hint 改「内存不够」');
includes(p16g, '默认 15 分钟；内存不够或超时会缩到 30 秒重试一次', 'P-14：音乐超时 hint 改「内存不够」');
includes(p16g, '默认 10 分钟；内存不够或超时会自动降一档再试一次', 'P-14：单张超时 hint 改「内存不够」');
notIncludes(p16g, '[Verse]', 'P-14：常显不再出现 [Verse] 结构标记');
notIncludes(p16g, '/[Chorus]', 'P-14：常显不再出现 [Chorus] 结构标记');
includes(p16g, '关掉后歌词要分主歌、副歌等段落', 'P-14：歌词段落说明人话化');
includes(p16g, '`刚存：${lastUpload.name || "参考图"}`', 'P-14：刚存参考图回退不裸出路径');
notIncludes(p16g, 'lastUpload.path', 'P-14：lastUpload.path 不再进主区');
includes(p16g, 'entry.name || "未命名作品"', 'P-14：回收站名称缺失回退中文占位');
notIncludes(p16g, 'entry.trashPath', 'P-14：回收站不再回退 trashPath 路径');
includes(p16g, 'item.name || "未命名作品"', 'P-14：对比/作品墙名称缺失回退中文占位');
notIncludes(p16g, 'item.name || item.path', 'P-14：作品/参考图名不再回退 item.path');
includes(p16g, '会移到${pendingTrash.kind === "ref" ? "参考图" : "成片"}回收站，之后可以恢复；不会直接删除。', 'P-14：删除确认去 _trash 内部目录名');
notIncludes(p16g, '_trash', 'P-14：确认文案不再出现 _trash');

// P-15 同类账号页
includes(p16k, 'return "触发保护";', 'P-15：未知 reason 回退中文占位');
notIncludes(p16k, 'return key || "触发";', 'P-15：未知 reason 不再回显原始 key');
includes(p16k, 'item.groupName || "未命名群聊"', 'P-15：群名缺失回退中文占位（不显示群号）');
notIncludes(p16k, '群 ${item.groupId}', 'P-15：不再回退「群 群号」');
includes(p16k, 'record.bvid || "未记编号的评论"', 'P-15：oid 缺失回退中文占位');
notIncludes(p16k, 'oid ${record.oid}', 'P-15：不再回退「oid 原值」');
includes(p16k, 'qbw-same-param-title', 'P-15：参数分组标题去「保存走现有配置」（P77-S5 按平台显示「${label} 参数」）');
notIncludes(p16k, '"参数（保存走现有配置）"', 'P-15：旧机制分组标题已删');
includes(p16k, '今日聚拢 ${Number(fg?.dailyGathers) || 0} · 今日点赞 ${Number(fg?.dailyLikes) || 0}', 'P-15：B站状态 extra 去算法不变口径');
// P77-S3（SUSP-11）→ P77-S5 收口：页内不再有自己的保存按钮，保存状态提示按桥接是否在跑如实区分（统一用下方消息台）。
includes(p16k, '下次保存并生效会重启桥接', 'P-15：保存状态说明桥接在跑=保存并生效会重启桥接');
includes(p16k, '桥接未连接，保存只写配置不启动它', 'P-15/S3：桥接未连接时说明只保存、不启动桥接');
notIncludes(p16k, '保存走同一条配置 POST（会重启桥接）', 'P-15：问号内也去 POST 内部口径');
includes(p16k, '只重新读取 ${current.label} 的运行状态，不改参数草稿', 'P-15/S3：页内只保留只读刷新状态按钮（保存统一走消息台主按钮）');
notIncludes(p16k, 'onSave?.(bridgeRunning)', 'P-15/S3：页内第二个保存按钮已删除（P77-S5 收口）');
notIncludes(p16k, '与底部保存条同一条配置 POST', 'P-15：按钮 title 去内部配置 POST 口径');

// P-16 运行身份错误提示 + 已停用中性回归
includes(p16m, 'h("span", null, error.message || "切换没成功，请稍后再试。",', 'P-16：切换失败提示改人话兜底');
includes(p16m, 'error.code ? h(HoverHint, { text: `错误码：${error.code}`, label: "错误详情" }) : null', 'P-16：原始 error.code 收进问号');
notIncludes(p16m, '`${error.code ? `（${error.code}）` : ""}${error.message}`', 'P-16：错误区不再裸回显 error.code');
includes(p16m, 'row.enabled === true ? null : h("span", { className: "qbw-badge" }, "已停用")', 'P-16：已停用徽章保持中性 qbw-badge（不回归 warn）');

// P-18 能力页兜底 + 生成物源头
includes(p16z, 'h("div", { className: "qbw-hint" }, "刷新重试；仍然失败就重启 DSH。")));', 'P-18：能力页兜底改刷新/重启建议');
notIncludes(p16z, '检查 src/capabilities/catalog.js 与前端同构副本', 'P-18：能力页不再外露源码路径');
includes(catalog, 'title: \'DSH 模型服务\'', 'P-18/S3：文字页状态卡改读 DSH 真源');
notIncludes(catalog, '$service.installed ? "warn" : "bad"', 'P-18：源头未安装不再 bad');
includes(catalog, 'tone: \'$catalog.ok ? "ok" : "warn"\'', 'P-18/S3：DSH 目录可用性中性 tone');
notIncludes(catalog, 'tone: \'$count($service.models) ? "ok" : "warn"\'', 'P-18：源头空模型库不再 warn');
includes(catalog, 'title: \'DSH 默认模型\'', 'P-18/S3：文字页展示 DSH 默认模型');
notIncludes(catalog, '本地文字工具（home_local_text）', 'P-18：源头 toolEnabled hint 去工具名');
includes(catalog, '仅展示 DSH 目录；价格未核实前不进入受控调用', 'P-18/S3：云端备选 hint 说明未核价不调用');
includes(cap05b, '"title": "DSH 模型服务"', 'P-18/S3：05b 生成物已按 DSH 文字真源重生成');
notIncludes(cap05b, '本地文字工具（home_local_text）', 'P-18：05b 生成物 hint 不再含工具名');

// P-21 console.css 中性灰走语义 token（只换来源，不动 #000 预览底/阴影）
const cssNoComment = css.split('\n').filter((l) => !l.trim().startsWith('/*') && !l.trim().startsWith('*'));
ok(!cssNoComment.some((l) => l.includes('rgba(127,127,127')), 'P-21：console.css 非注释行不再写死 rgba(127,127,127,…)');
for (const tok of ['--qbw-neutral-faint:', '--qbw-neutral-soft:', '--qbw-neutral-tint:', '--qbw-neutral-chip:', '--qbw-neutral-track:', '--qbw-neutral-thumb:', '--qbw-neutral-thumb-hover:']) {
  includes(css, tok, `P-21：中性灰语义 token 已定义 ${tok.slice(0, -1)}`);
}
includes(css, '.qbw-card{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--qbw-radius-md);padding:var(--qbw-space-3);background:var(--qbw-neutral-faint)}', 'P-21：卡片底色引用 --qbw-neutral-faint');
includes(css, '.qbw-badge{display:inline-block;font-size:10.5px;line-height:16px;padding:1px 7px;border-radius:999px;background:var(--qbw-neutral-chip)', 'P-21：中性徽标底色引用 --qbw-neutral-chip');
includes(css, '.qbw-v3 .qbw-body::-webkit-scrollbar-thumb{background:var(--qbw-neutral-thumb)', 'P-21：滚动条 thumb 引用 --qbw-neutral-thumb');
includes(css, '.qbw-v3 .qbw-body::-webkit-scrollbar-thumb:hover{background:var(--qbw-neutral-thumb-hover)', 'P-21：滚动条 hover 引用 --qbw-neutral-thumb-hover');
includes(css, '#000', 'P-21：#000 媒体预览/对比底保留（不改）');

// P-22 群策略页
includes(p09a, 'enabled + 9 个毫秒项', 'P-22：头注释毫秒项 10→9');
notIncludes(p09a, 'enabled + 10 个毫秒项', 'P-22：旧「10 个毫秒项」注释已删');
includes(p09a, 'h("option", { value: "called" }, "叫我才看/回（默认）")', 'P-22：called 选项纯中文（value 保留）');
includes(p09a, 'h("option", { value: "online" }, "长期在线（攒着一起叫醒）")', 'P-22：online 选项纯中文（value 保留）');
includes(p09a, 'p.mode === "online" ? "长期在线" : "叫我才回"', 'P-22：模式徽章纯中文');
notIncludes(p09a, 'online · 长期在线', 'P-22：徽章不再裸出 online 枚举');
notIncludes(p09a, 'called · 叫我才回', 'P-22：徽章不再裸出 called 枚举');
notIncludes(p09a, 'called · 叫我才看/回', 'P-22：选项不再裸出 called 枚举');
notIncludes(p09a, 'online · 长期在线（批量叫醒）', 'P-22：选项不再裸出 online 枚举');
includes(p09a, '这个群不能改；要换群请删除后新增', 'P-22：群 key 不可改改人话');
notIncludes(p09a, '群 key 不可改', 'P-22：不再写「群 key 不可改」');
includes(p09a, '"长期在线 · 攒着一起看（不逐条打扰）"', 'P-22：online 批处理小标题去 token/批处理术语');
notIncludes(p09a, 'online 批处理', 'P-22：行内不再裸出 online 批处理');
notIncludes(p09a, '不逐条烧 token', 'P-22：小标题不再写烧 token');
includes(p09a, '定时主动开话题（默认关）', 'P-22：主动开话题小标题精简（细则进问号）');
includes(p09a, '定时主动开话题默认关，只在允许时段内由 ta 决定说不说。', 'P-22：主动开话题细则保留在问号');
includes(p09a, '给某个群选好模式、填上主人暗号；不配就按原来的默认', 'P-22：空态指引去 called/online 枚举');

// D4-R08 / D4-R10 / F2（09b/16g）内联离档间距/字号全部走 token
const pxRe = /(?:gap|rowGap|columnGap|margin[A-Za-z]*|padding[A-Za-z]*|fontSize)\s*:\s*"[^"\n]*\d(?:\.\d+)?px/;
for (const [name, src] of [['09-qq.js', p09], ['10-bili.js', p10], ['09b-wechat.js', p09b], ['16g-paint.js', p16g]]) {
  ok(!pxRe.test(src), `D4-R08/R10/F2：${name} 内联间距/字号不再写裸 px`);
}
includes(p09, 'style: { marginBottom: "var(--qbw-space-2)" }', 'D4-R10：09-qq 卡片离档 10px → --qbw-space-2');
includes(p09, 'style: { marginTop: "var(--qbw-space-2)" }', 'D4-R10：09-qq 6px 间距 → --qbw-space-2');
notIncludes(p09, 'marginTop: "6px"', 'D4-R10：09-qq 不再写 marginTop 6px');
includes(p10, 'gap: "var(--qbw-space-2)"', 'D4-R08：10-bili 离档 gap 走 token');
includes(p10, 'gap: "var(--qbw-space-1)"', 'D4-R08：10-bili 4px gap 走 --qbw-space-1');
notIncludes(p10, 'gap: "6px"', 'D4-R08：10-bili 不再写 gap 6px');
includes(p09b, 'gap: "var(--qbw-space-2)"', 'F2：09b-wechat 零散 gap 走 token');
includes(p16g, 'style: { marginTop: "var(--qbw-space-2)" }', 'F2：16g-paint 离档 margin 走 token');

// 生成物与源同步（build-client 输出）
includes(client, 'function wechatErrText(code, fallback)', '生成物：lib/client.js 含 S6 微信错误人话映射');
includes(client, '还没有更新记录', '生成物：lib/client.js 含关于页新空态');
includes(client, '--qbw-neutral-faint:', '生成物：lib/client.js 含中性灰语义 token');
includes(client, '刷新重试；仍然失败就重启 DSH。', '生成物：lib/client.js 含能力页新兜底');
includes(client, '登录核查', '生成物：lib/client.js 含 B站登录核查卡');

if (failures.length) {
  console.error(`\n❌ test-p75-s6-periph-ui：${passed} 项通过，${failures.length} 项失败\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log(`\n✅ test-p75-s6-periph-ui：${passed} 项通过`);
