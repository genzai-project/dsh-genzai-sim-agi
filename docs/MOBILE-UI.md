# 手机端视觉规范（MOBILE-UI）

> 适用：`plugins/dsh-genzai-sim-agi/mobile/`（ta 的房间 PWA）。P65 起页面从 6 页扩到 14 页，
> 新组件进 `mobile/components.js`、新页面进 `mobile/pages/`，样式只走 `mobile.css` 的 token。
> 主题与主题包：[MOBILE-THEME](MOBILE-THEME.md)（字段表、两个例子、AI 提示词模板、校验规则）。
> 门禁：`scripts/test-mobile-composition.mjs`（结构：标题唯一 / 一屏一主卡 / 空态有文案 / 无内联 style）、
> `scripts/test-mobile-tokens.mjs`（颜色 / 圆角 / 字号只许变量 + hex 白名单）、
> `scripts/test-mobile-theme.mjs`（主题预设与主题包）。截图：`scripts/mobile-ui-shot.mjs`。
> 桌面端口径不同（见 [UI-GEN3-DESIGN](UI-GEN3-DESIGN.md) §3.2）；本文只管手机端。
> 会变的数字只看 PROJECT-STATE（内部资料，不随公开仓库提供）。
> **P71（1.28.0）**：私聊页顶部新增「房间里的 ta」舞台（§17）；代码/隔离截图完成，真机与宿主加载待最终验收（`_work/P71/s11/ACCEPT.md`）。

## 0. 一句话

手机端是**一只手里、一屏之内**的房间：**一屏一主卡**，**页标题只出现一次**，间距只用五档，
颜色只走变量，深浅同构；QQ/微信的手感优先于「信息塞满」。

## 1. 间距（4 / 8 / 12 / 16 / 24）

| token | 值 | 用途 |
| --- | --- | --- |
| `--m-space-1` | 4 | 图标与文字、徽标内 |
| `--m-space-2` | 8 | 控件内、行内元素之间 |
| `--m-space-3` | 12 | 卡片内边距、卡片间距、列表行内边距 |
| `--m-space-4` | 16 | 页面左右留白（`--m-page-x`）、大块之间 |
| `--m-space-5` | 24 | 空态 / 引导块上下留白 |

- 页面左右留白固定 16（`--m-page-x`），顶栏、内容、页脚同一条边线。
- 卡片内边距 12；同一屏里卡片间距只用 12（上下 / 同排一致），不再 6/8/10/12 混排。
- 子块不再自己写 `margin` 撑间距：大块用 `gap: var(--m-space-3)`。
- 例外（结构尺寸，不算排版间距）：顶栏 56、页签栏 56、控件高 44、头像 32/48/72、气泡最大宽 420。
- 新写的 padding / margin / gap 必须用 token 或 0 / auto / %；裸 px 只允许出现在 token 定义与上一条例外里。

## 2. 字号 / 行高（12 / 13 / 15 / 17）

| token | 值 | 用途 |
| --- | --- | --- |
| `--m-font-sm` | 12 | 小字：时间、计数、页脚、徽标 |
| `--m-font-md` | 13 | 正文、列表行、按钮 |
| `--m-font-lg` | 15 | 页标题（`h1` / 顶栏标题） |
| `--m-font-xl` | 17 | 空态标题、资料页名字、数字展示 |

- 行高 18 / 20 / 22 / 24，正文 20；行高只写 `1.4` / `1.5` 或 token。
- 同一屏最多三档字号：标题 15、正文 13、小字 12；数字展示（17）一屏只允许一处。
- 字号三档设置（小 / 标准 / 大）通过 `data-font` 覆盖 `--m-font-*` 实现，**不新写字号**。
- 页签文字 12；按钮文字 13；危险按钮同字号只换颜色。

## 3. 圆角 / 控件高 / 顶栏

- 圆角三档：**8 / 12 / 16**（`--m-radius-sm/md/lg`）。
  - 8：徽标、输入框内块、小按钮；
  - 12：卡片、列表行、输入框、开关钮；
  - 16：气泡、浮层、头像、封面。
  - 旧的 6 / 10 / 12（`--m-radius-sm-old/md-old/lg-old`）只保留给未迁移的旧类，新类不许用。
- 控件高 **≥ 44**（可点区域，含 `min-height:44px`）；列表行 ≥ 56；页签 56；顶栏 56（加 1px 分隔线，布局高 57）。
- 图标 20（顶栏动作）/ 22（页签）；图标与文字间距 8。
- 同排按钮等高、等宽（`display:grid;grid-auto-flow:column;grid-auto-columns:1fr`），不写死宽度。

## 4. 头像（32 / 48 / 72）

- 私聊气泡、群消息、列表小标识：**32**（`--m-avatar-sm`）。
- 首页列表、我的设备、群成员行：**48**（`--m-avatar-md`）。
- 资料页 / 角色页头部：**72**（`--m-avatar-lg`）。
- 没有头像图时用**首字色块**：圆角 16、取对外昵称第一个码点、底色由昵称哈希到 6 个主题色之一、
  文字白色；色块是正常状态，不是错误。
- 群头像用 2–3 个头像叠放 + `+N`；叠放间距 8（负 margin 走 token），叠放块总宽不超过 48。
- 头像只读：手机端不上传、不裁剪、不改。

## 5. 气泡与消息

- 私聊：左 ta / 右我，各带 32 头像；**一条气泡不带昵称**；群聊在气泡上方带昵称（同一人连发只在第一条显示）。
- 气泡内边距 8 / 12（`--m-space-2` `--m-space-3`），圆角 16，贴头像一侧的角收成 8。
- 气泡最大宽 `min(78%, 420px)`（`--m-bubble-max`）；图片、文件卡同宽上限。
- 气泡最小高 40（单行正文 + 内边距），同一人连发上下间距 4，换人 12。
- 时间分隔：间隔 ≥ 5 分钟显示时刻，跨天显示「昨天 / M 月 D 日」，居中、12 号、次要色；
  首条消息不显示分隔；同一天内不重复日期。
- 状态字**跟在名字后面**（在线 / ta 在思考… / ta 在等待… / 不在 / 启动中），12 号、次要色；
  不再用占一条的横幅；连接异常用页面顶部细条（不占消息区）。
- 发送中 / 失败 / 重试在气泡下方用 12 号小字，失败给「重试」按钮（44 高点击区）。

## 6. 未读点 / 在线点

- 未读点：8px 实心圆、主色、列表行名字右侧，带 `aria-label="未读"`；数字角标只在 > 9 时用 17 号数字。
- 在线点：8px 圆点在头像右下（8px 白描边），在线 `--m-ok`、不在 `--m-muted`、还没开机不显示。
- 未读清空时机：进入该房间即清；返回列表不恢复。离线缓存的未读点照常显示。

## 7. 空态（写时机）

- 每个空态必须**有标题 + 一句说明 + 下一步**（或明确「等多久/谁来做」），不能只有插图或「暂无」。
- 写文案的时机：数据确实为空（不是加载中、不是出错）。加载中写「正在读…」，出错写原因 + 重试，
  两者都不算空态。
- 空态示例：作品「ta 还没做过东西 / ta 画画、剪视频或写歌之后会出现在这里」；
  群「还没有群聊 / 电脑端开群聊后，这里会出现你们的群」；收藏「还没有收藏 / 长按一条消息可以收藏」。
- 空态标题 17 号，说明 12 号，居中，上下各 24 留白。

## 8. 卡片与折叠

- **一屏一主卡**：每屏只允许一张主卡（`--m-surface` 底 + 12 内边距 + 圆角 12），其余是列表行、
  分段控件或浮层；详情页最多「主卡 + 一组次要行」。
- 卡片头 44（标题 15 + 右侧动作）；折叠卡头整行可点，展开内容固定高滑框（≤ 4 行卡片高），
  默认展开规则写进页面（情绪/情感默认展开，其余默认折叠）。
- 折叠状态用 `aria-expanded`；折叠块不嵌套折叠块。
- 卡片禁止 `height:100%`；同排卡片用 grid `stretch` 等高。

## 9. 状态色

| token | 语义 | 用处 |
| --- | --- | --- |
| `--m-ok` | 在线 / 成功 | 连接点、在线文字 |
| `--m-warn` | 等确认 / 只读 / 注意事项 | 待确认、离线提示条 |
| `--m-err` | 失败 / 危险 | 发送失败、危险按钮 |
| `--m-accent` | 主色（唯一强调色） | 未读点、主按钮、当前页签 |
| `--m-muted` | 次要 | 时间、说明、不占主色 |

- 状态色只用于小面积（点、字、细条、按钮底）；不做大面积彩色卡。
- 危险动作用 `--m-err` + 二次确认；不用红色做装饰。

## 10. 深浅同构

- 只改 `:root` / `:root[data-theme="dark"]` / `@media (prefers-color-scheme: dark)` 里的**同一套变量**。
- 新增颜色变量必须两处都定义（或由另一处变量派生）；不允许只改浅色。
- 深色下卡片底与页面底保持一级层次（`--m-surface` 比 `--m-bg` 亮一档），描边用 `--m-line`；
  不靠阴影区分层次。
- 主题包（[MOBILE-THEME](MOBILE-THEME.md)）只覆盖白名单变量，深浅两套值一起给。

## 11. 一屏一主卡与页标题唯一（门禁口径）

- **页标题只出现一次**：一个页面容器里只允许一个 `h1` / 顶栏标题；页面内的小标题用 `h2` / `h3`
  （12–15 号），且同一文案不得与页标题重复。`test-mobile-composition` 扫 `index.html` 与
  `mobile/pages/*.js` 的静态标题，重复即红。
- **一屏一主卡**：每个 detail 页骨架只有一个 `.card` 主卡（其余块用 `.list-row` / `.seg` / `.empty`）；
  `test-mobile-composition` 检查每个 `data-page` 容器的主卡数量。
- 空态必须带 `class="empty"` 且至少有标题 + 说明两段文字；门禁扫 `.empty` 块。

## 12. 对称与对齐

- 同一行等高；两栏等宽（`repeat(2,minmax(0,1fr))`）；左右外边距相等。
- 顶栏三段式：左（返回 44×44 或主人头像 32）/ 中（标题 + 一行状态）/ 右（1–2 个 44×44 动作）。
  左右区等宽（各 `44 + 8` 起），中间标题不被挤到换行。
- 分段控件一行等宽、不换行；页签一行等宽；数字/徽标/按钮不拆行。
- 360 宽是底线：任何页面 0 横向溢出（截图工具断言 `scrollWidth ≤ innerWidth + 1`）。

## 13. 导航与浮层

- 页面栈：页签页（chat/works/me）为第一层；detail 页为第二层，打开时隐藏页签；
  返回键逐级退（浮层 → 详情 → 页签），切页保留滚动位置。
- 浮层：scan / sort / viewer 用全屏遮罩 + 圆角 16 面板；Esc / 遮罩关闭；关闭后焦点回原元素。
- 同一时间只有一个 detail 页；不进详情页时页签可见。

## 14. 动效

- 三档：0 关 / 1 轻（默认）/ 2 明显；只动 `opacity` / `transform`，时长 120 / 180 / 240ms。
- 尊重 `prefers-reduced-motion`；不做循环动画（骨架屏除外），不做视差。
- 主题包可覆盖时长变量，但不能新增 keyframes 名称。

## 15. 门禁与落地

| 门禁 | 钉住什么 |
| --- | --- |
| `test-mobile-composition.mjs` | 页标题唯一、一屏一主卡、间距只用 token、空态有文案、无内联 style/innerHTML |
| `test-mobile-tokens.mjs` | `mobile.css` 颜色 / 圆角 / 字号只允许变量与白名单 hex；新增裸 hex 要白名单并说明 |
| `test-mobile-theme.mjs` | 6 套预设齐全、导入非法包被拒、导出→再导入等价、CSS 变量白名单 |

- 新增 CSS 块先找 token；确实需要新值时先加 token（两套深浅值 + 本文表格），再写规则。
- 过渡期：旧类（`.room-card` 等）保持原样，新组件用新类；迁移一轮删一批，不一次性重写。

## 16. P71-S10 交接：房间里的 ta（S10 只定边界；S11 已落地，见 §17）

> S10 **没有**改 `mobile/` 的页面/CSS/token/`app.js`（只加了独立 helper `mobile/pet-sync.js` 与协议/素材/服务端）。
> 下面给 S11 定几条硬边界，免得房间里的 ta 破坏现有视觉语言/门禁。

- **与现有房间同一套视觉语言**：对称、克制、白底奶蓝/现有 `--m-*` token；不新增裸 hex/字号/间距（`test-mobile-tokens`、
  `test-mobile-composition` 仍要过）；不改页标题数量/一屏一主卡/导航；不新建独立 App/新页签，手机端仍不是第六个子系统。
- **ta 的比例来自素材包，不写死**：`pet.assets` 的 `forms.<form>.size` 给 `width/height/fps/windowWidth/windowHeight/
  modelHeight/feetOffset`（pro 640×720、flash 512×576、鲸鱼 384×256）；按当前形态的 `size` 等比放，角色脚下留
  `feetOffset/modelHeight` 关系，别把三形态塞进同一个方框/用同一缩放。
- **用 `mobile/pet-sync.js` 的 helper**：`resolvePetAssets(snapshot, manifest)` 选条目（`activity.expression` > `activity.motion`
  > 形态 `default`）+ `fx`；`listPetCommands` 映射动作/表情并标 `available`（缺素材置灰，不假装支持）；`createPetSyncClient`
  发 `pet.*`/取素材。房间可见才轮询（helper `shouldPollPet`，5 秒），不可见/离线停。
- **在线/离线/过期要诚实**：`online:false`/`responsive:false` 显示「ta 不在电脑前/离线」+ 最后一次时间；离线只放已缓存素材 +
  最后一次快照（不排离线命令、不显示假回执/假完成）；电脑任务摘要用 `computer.task.state/step/totalSteps/summary`（已脱敏）。
- **动效**：`prefers-reduced-motion` 停循环动画/呼吸/眨眼/摆尾；不自动播音频；WebM/PNG 播放按需、隐藏页释放；
  若 Android WebView 透明 WebM 表现不稳，回退 `forms.<form>.preview` 静态图/鲸鱼双帧（S13 真机实看再定）。
- **不要做**：不要改旧 `app.js` 的聊天/群/作品/缓存协议；不要新增 HTTP 端点/SSE 事件/共享模块；不要在手机端写数值/记忆；
  不要启用/调用 CUA。协议/素材/离线细节见 [MOBILE-PROTOCOL](MOBILE-PROTOCOL.md) §8.1、[MOBILE-PET-OFFLINE](MOBILE-PET-OFFLINE.md)。
- **截图/门禁**：房间里的 ta 仍要过三尺寸浅深、360 宽 0 溢出；S11 自己补截图证据；S10 只出素材/接口/离线契约。

## 17. P71-S11 落地：房间里的 ta（room-pet）

> S11 R43–R45 已按 §16 把「房间里的 ta」做进**私聊页顶部**（不新增页签/页面/子系统）。
> 代码：`mobile/room-pet.js`（舞台/播放器/命令/轮询/缓存读取）、`mobile/pet-room.js`（纯展示逻辑）、
> `mobile/pet-cache.js`（独立 IndexedDB 素材缓存）、`mobile/app.js`（装配 + 可见性/连接同步）；
> 样式：`mobile.css` 的 `P71-S11` 块（在 P65 token 门禁范围内）。门禁 `scripts/test-pet-mobile-room.mjs`。

- **位置与结构**：聊天页（`#page-chat`）`#messages` 上方插入一个 `section#room-pet` 舞台；不变的聊天消息/输入岛在其下方。
  舞台 = 一行状态（在线点 + 「ta 在电脑前 / ta 不在电脑前 / ta 在电脑上还没回神 / 电脑没开 / 正在连电脑… / 电脑端还没更新到这一版」+ 上次看到时间 + 刷新 + 收起）
  + ta（点击=摸摸）+ 在做什么/心情/电脑任务进度/形态 + 提示行 + 「动作 / 表情 / 派任务」三分段。
  分段沿用 `.seg`/`.seg-btn`；动作/表情条横向滚动（内部滚动，页面不横向溢出）。「派任务」是单独输入框（不是聊天输入框）；
  收到服务端回执后在提示行显示（成功/重复/失败按 `code + hint` 中文），不和聊天气泡混在一起。
- **一屏一主卡/标题**：聊天页本来不是主卡页；舞台用 `--m-bg` 底 + 细分隔线（不是新 `.card`），没有 `h1/h2`，
  不影响 `test-mobile-composition` 的页标题唯一/主卡计数/空态检查。
- **ta 的大小**：按 `manifest.forms.<form>.size` 由 `roomPetLayout()` 算：宽高比 = width/height；高度 = 基准 112px ×
  画面高占比 × 桌面占用比例（modelHeight/windowHeight，有才用）；脚底留白 = 高度 × (feetOffset−modelHeight)/feetOffset；
  写成 `--m-pet-height/--m-pet-aspect/--m-pet-floor`（CSS 兜底值只在没拿到 manifest 时用）。实测 pro 113px、flash 115px、鲸鱼 90px，
  不是同一个方框/同一缩放。
- **形态与缺素材**：`resolvePetAssets` 选条目（显式表情 > 当前动作 > 形态 default）；缺形态回退少女版并在提示行写明
  「ta 在电脑上是 Q 版，这版手机还没有这个形态的素材，先按少女版给你看。」；按钮按 `listPetCommands` 的 `available` 置灰，
  灰按钮下面一行小字说明（「灰掉的是这个形态还没备好的素材」），不假装支持；不把 `pro/flash/chain:*` 内部 id 给用户看。
- **在线/离线诚实**：`online:false` → 「ta 不在电脑前 · 上次看到 HH:MM」；`responsive:false` → 「ta 在电脑上还没回神」；
  连接断 → 「电脑没开」；这三种都禁用动作/表情/任务按钮、点 ta 只提示、**不发请求**；旧宿主 `MOBILE_ACTION_UNKNOWN` →
  「电脑端还没更新到这一版」。离线只显示最后快照 + 已缓存素材（不排离线队列、不显示假回执）。
- **动效**：pro/flash 透明 WebM（muted/playsinline/loop 按条目、不自动播音频）；`prefers-reduced-motion` 或主题动效 0
  → `forms.<form>.preview` 静态图；WebM `error`/play 拒绝/7 秒未就绪 → 本次会话回退 preview 静态图并提示；
  鲸鱼 = base/blink 双帧 + manifest 的 `anim`（摆尾/呼吸写 CSS 变量；眨眼用定时器，仅鲸鱼）；夸张表情叠 `expressionFx` 共用小字。
  只有 `.room-pet.is-reduced` 与 `@media (prefers-reduced-motion: reduce)` 停呼吸/摆尾/特效；隐藏/收起时 JS 也停视频/眨眼。
- **轮询/释放**：只在房间可见 + 页面在前台 + 已连上时 5 秒 `pet.status`（`since=rev`）；进房间/回前台拉一次 `pet.assets`；
  切页签/详情/群/资料、切后台/锁屏/`pagehide`、收起、退出配对/被移出都会停轮询；隐藏时暂停视频、清 src、回收 blob URL；
  再进从校验过的缓存恢复（键 `packId@version/entryId`）。
- **缓存**：`pet-cache.js` 独立 IndexedDB 库 `genzai-mobile-pet`（store `assets`），只存校验通过的字节 + mime/版本；
  上限 24MB/80 条、先进先出淘汰、换版清旧版；IndexedDB 不可用/出错退回内存缓存；不存设备密钥/session token/正文。
- **截图/证据**：`scripts/mobile-ui-shot.mjs --pages chat --pet-states --pet-sizes`（假网关 + 运行期素材只读）：
  chat / flash / whale / 表情 / 离线 / 无租约派任务 / 减少动效（三宽 × 浅深）+ 360×640、390×844、430×932；
  每张都断言 `scrollWidth ≤ innerWidth+1`、`pageErrors` 记录在 `_work/P71/s11/shots/report.json`（本地 Edge headless，**不是真机**）。
- **不做**：不改聊天/群/作品/加密缓存协议；不新增 HTTP 端点/SSE/共享模块；手机不写数值/记忆；不启用/调用 CUA；
  Android 壳权限/发布不动。宿主加载/主人最终验收已于 2026-12-16 通过；真机未验（步骤见 `_work/P71/s11/ACCEPT.md`）。

## 18. P74-S8（R28）手机端必要入口（仅配对主人设备）

- **聊天首屏「ta 的状态」条**（mobile/life-card.js，#chat-life）：醒/睡徽标；睡眠时「正在睡 · 还有 MM:SS」每秒更新，或「正在睡 · 无闹铃，等你叫醒」；闹铃数/下次时间；立刻唤醒（睡着走 life.wakeNow，醒着变「叫一下」）；「闹铃 N ▾」就地列出并新增（一次性本地 datetime-local→epoch ms / 每日 HH:MM）、改、取消（life.alarmAdd/alarmUpdate/alarmCancel）；未连电脑/离线/接口失败只显示可读提示，不阻塞聊天、不弹错误风暴；表单输入时轮询不重建 DOM；销毁清理倒计时/轮询两个定时器。加密信封 life.* 只对已配对主人设备开放。
- **群设置页「逐群策略（仅主人）」卡**：按群成员编辑 called/online、名字/别名、主人暗号、主动开关、允许时段（HH:MM-HH:MM）、每日上限；走 group.policy-list/set（仅群 id + 成员 id + 策略 patch；默认 called、主动关）。群列表/普通群成员没有此入口；手机群策略 mobile:group:<roomId> 与 QQ/微信外部群策略分开保存。
- **「我的 → 工具」顶部「跨会话记忆审批」卡**（mobile/pages/memory-access.js）：memoryAccess.list/approve/reject 经加密信封；待你处理列表只显示申请元数据（query/reason/requester/状态/时间），不显示任何授权正文；批准必须点名条目（short:/long:/key:，≤5 条，short 可加 #消息id）或写限定文本，空表单前端拦截「不会自动给 ta 全部」；拒绝/其他记录折叠。
- 「对方正在输入…」原逻辑（chat.js 的 typing ephemeral/断线撤掉/送回执）未改，回归通过。
