# PET · GENZAI 桌宠用户指南（P67）

> **P72-S9（2026-12-18）旧形象归档**：旧 aboutme / A8 ds-whale-girl / genzai-whale 旧皮肤 / 旧 flash（拆件源、旧帧包/旧皮肤、手机旧 flash 帧）/ 旧内置 whale-maid / 旧 P68 草稿已归档到 `_work/trash-2026-12-18/P72-legacy-art/`（`MANIFEST.md` 记录原路径/大小/SHA-256/恢复；**P75-S8 起整个 `_work/trash-2026-12-18/` 逐文件校验后冷存到 `E 盘冷档 genzai-backup/P75/2026-12-19\_work\trash-2026-12-18\P72-legacy-art/`**，映射/恢复见工作区 `_work/ARCHIVED-P75-S8.md`）；当前仅保留 genzai-v4 pro、flash-next 新 flash、水彩小鲸鱼、placeholder 占位与用户数据/许可原件。下文历史章节中关于 aboutme / whale-maid / 旧 flash / 右键急停 / 旧跨皮肤回退的描述是当时记录，不代表当前运行行为；当前素材/许可现状见 [PET-ASSETS.md](PET-ASSETS.md) 的 P72-S9 段。

> 适用：本仓库自带的桌宠（`plugins/dsh-genzai-sim-agi/pet-app/`，Electron 45）与页面「技能 → 桌宠」。
> P67 起 ta **有脚**：脚踩任务栏上沿、会自己走、全屏鼠标有反应、点击分部位、定时知道桌面；
> 主循环能指挥 ta 过来/回去/表情/自拍/报状态；两套 Q 版形象（站姿帧包默认 + A8 桌前 Live2D 可选）。
> 电脑权限（S6）当年 deferred 到 P68；**P71-S8 已接通 DSH 自带自动电脑操作（CUA）**：菜单第 9 个「电脑权限」= 授权租约，右键双击=立即收回；详见 **§21 P71-S8**（本节以下 P67 描述是当时状态，保留历史）。
> 代码/测试/设计证据见 `plugins/dsh-genzai-sim-agi/pet-app/`、`docs/cases/`、`_work/P66/`、`_work/P67/`。
> 素材与许可见 [PET-ASSETS.md](PET-ASSETS.md)；参考项目见 [THIRD-PARTY.md](THIRD-PARTY.md)。
> **P71（1.28.0）已收口**：本版新增 pro/flash 双形态、三形态大小、小鲸鱼全屏停靠、8 个夸张表情、pro 飞行、动作链、现有情绪/情感陪伴、看窗口好奇/自主生活、DSH 自带 CUA 电脑权限/多步任务、手机互通与「房间里的 ta」。**经过首轮完整重启、主人反馈返工（大小缩放、CUA 开关、行走帧宽限 5s、额度 12、110% 闪烁反馈环、改大小后拖动精度）后，主人 2026-12-16 最终验收明确说「通过」；本地 annotated tag `v1.28.0` 已打（仅本地、不 push/不发布）**。未逐项书面确认的残项见 §23.7；总览见 **§23**（各阶段细节在 §18–§22）。

## 1. 装与启停（不用装 Node/浏览器扩展）

1. 打开 DSH → 左侧栏「技能 → 桌宠」。
2. 页面顶部「Electron 运行时」显示版本就绪；如果显示「未找到」，点 **检测 Electron**；
   本机确实没有时再点 **下载 Electron**（会联网下载，**只有你点才会下**，不会静默下载）。
3. 点 **启动**。桌面上出现 300×340 的透明小鱼，页面「运行状态」显示 pid。
4. **停止** = 只停桌宠进程，不影响 DSH；**重启** = 停掉再起，换帧包/改桌宠主进程代码后用它。

- 「随 DSH 启动」默认开：DSH 启动后自动把桌宠拉起来；关掉后只能手动点「启动」。
- 「桌宠总开关」关 = 参与运行但暂不显示（`data/pet/settings.json` 的 `enabled=false`）。
- 第一次启动如果还没有形象素材，会显示 **占位小鱼**（橙色），不是坏了；导入帧包后重启即可换形象。
- 本机 Electron 运行时在 `data/runtime/electron-v45.0.0/`（`data/` 不进 git/发布包）；卸载/换机时不需要保留。
- 本机实测：Electron 45 在受限会话里带沙箱会启动失败，所以**只对桌宠进程**加 `--no-sandbox`；
  DSH 自己的沙箱不受影响。

## 2. 换装 / 逐帧动作包（默认形象）

默认后端是**逐帧动作包**（aboutme-pets，7 个透明 WebM：待机/点击/拖拽/工作/睡觉/被吓/庆祝），
运行时目录：

```text
data/pet/packs/aboutme/manifest.json
data/pet/packs/aboutme/{idle,click,drag,work,sleep,scared,done}.webm
```

- 导入：把动作 WebM 和 `manifest.json` 放进上面的目录 → 页面点「重启」（或桌宠托盘退出后再启动）。
- 缺包/校验失败：自动回退到内置占位鱼或网格形象，**不白屏**；页面「首启检查」会写「未导入逐帧包」。
- 更多动作：按 [PET-ASSETS.md](PET-ASSETS.md) 的方法从 aboutme-pets 选动作转透明 WebM，补进 `manifest.json`；
  **不要**把约 1.9GB 的整库拉进仓库。动作素材非商用，公开二创必须署名上游。
- 页面「轻工作台 → 导入桌宠包 manifest」用于**模型包**（装到 `data/pet/models/<id>/`），不是帧包目录；
  帧包仍按上面放。完整 zip 打包/皮肤切换留后续版本。
- 网格/Live2D 只是可选回退；默认不下载 pixi/Cubism Core，不用它也能跑。
- **P67-S5 起**多一套 A8 Q 版 Live2D（桌前构图，可选）；默认仍是 aboutme 站姿帧包，
  切换/回退见 [§13](#13-形象与动作p67-s5r18r20) 与 [§14](#14-皮肤包契约与排障p67-s5)。

## 3. 9 相位与主循环（ta 什么时候动、什么时候说话）

宿主 `lib/pet-state.js` 每 2 秒聚合一次真状态，经 `/pet-api/state` 推给桌宠：

| 状态 | 常见时机 | 桌宠 |
|---|---|---|
| `idle` | 没事 | 待机循环 |
| `thinking` / `tool` / `helper` | 主循环在想/调工具/工作画画 | 切「工作」动作 |
| `waiting` / `queued` | 等你/排队 | 待机，不吵 |
| `asking` | 你点 ta、摸头、ta 叫你 | 点击回应 + 气泡 |
| `done` | 一个回合完成 | 庆祝 one-shot 后回待机 |
| `failed` | 最近 5 分钟有故障/额度问题 | 被吓动作 |
| `peek` | 桌面新文件观察触发 | 被吓→装睡→回待机（没有专用偷看素材） |

- 主循环工具 `home_pet`（**只给 main**）：`say|act|quiet|look`；`text≤120`；`say/act/look` 每小时最多 12 次（1.28.0 验收后由 6 调高），
  `quiet` 是安全动作不占额度。安静时段/专注/全屏/工作或画画中会被拒绝（`PET_QUIET/PET_FOCUS/PET_FULLSCREEN/PET_WORKING/PET_RATE_LIMIT`），
  **失败不弹错**，只给 code/hint。
- 主循环工具 `home_eye`（**只给 main，P67-S3**）：`summary|shot`。
  `summary` 回 1–3 行桌面摘要（应用/时间/全屏/专注/锁屏；标题只在 `showTitle` 打开时出现），**不截图**；
  `shot` 才拍当前屏，先本机打码，再走 `pet-vision` 图片块；模型不支持/失败退 OCR 文字，都不行给
  `PET_EYE_NO_VISION` + hint。限额：`summary` 30 次/小时、`shot` 6 次/小时、视觉 1/30 秒
  （超限 `PET_EYE_RATE_LIMIT`）；原图不出 Electron、默认不落盘；审计只事件，不含标题/OCR 原文。
- 主动开口 **P71-S6 起默认开**（旧字段 `talk.proactive`，页面/菜单可关）。只在 idle/waiting/done、不忙、不在安静时段、
  距上次 ≥20 分钟、每小时 ≤3 次、没离开时用模板说一句；模板不调用模型，不刷屏。详见 §19。
- 安静时段默认 23:00–08:00（跨午夜）。`quiet` 动作另外给 ta 静音 10 分钟（只在内存，DSH 重启清）。
- 审计只写 `data/pet/audit.jsonl` 的 `{at, action, result}`，**不含台词/文件名/标题**。

## 4. 眼睛与相机（只在你点的时候看）

- 平时每 5 分钟只读前台窗口的 **标题（≤80 字）+ 进程名（≤40 字）**，不读窗口内容、不读键盘/剪贴板。
  页面默认只显示 app 名；打开「页面显示标题」才显示标题。
- ta 心里另有一份**桌面摘要**：默认每 **15 分钟**（`eyes.summaryIntervalMs=900000`，可调 5 分钟–1 小时）
  取一次应用名/标题/时间/全屏/专注/锁屏；只存宿主内存与状态，**不截图、不落盘、不主动打断主循环**。
  「页面显示标题」关着时，页面/主循环工具都看不到标题原文（内部仍只在本机内存）。
- **全屏**默认让 ta 隐藏（可选「只待机呼吸」）；**锁屏**停帧；**专注**时不读前台、不主动说话。
- **试拍**：只有你点「试拍（本机打码）」才抓当前屏；先在本机用 Windows OCR 打码
  （手机号/身份证/银行卡/邮箱/IP/密钥/地址）→ 只把**打码后**的图回传页面预览；原图不出 Electron、默认不落盘。
- 「发送给 ta 看」才把打码图交给模型；模型不支持图片时退 OCR 文字摘要并提示「这次只看了文字」。
- 「保留打码图」默认关；打开后最多 20 张，只存打码图，页面可清理；**未打码不发**。
  保留开关**只影响页面试拍**：`home_eye shot` 看完就丢，不写 `data/pet/shots`。
- 页面眼睛卡显示：15 分钟摘要（ta 最近看到的）、读取/摘要间隔、试拍、打码预览与打码处数、
  `home_eye` 工具额度（摘要 30/h、截图 6/h、视觉 1/30 秒）与清空；不新增页面。
- 「桌面新文件观察」默认关：只读桌面一级目录的文件名/大小/时间，防抖 2 秒、同一文件一次，不读内容、不记日志/审计。
- 电脑权限：P67 **只做说明**（第 9 个灰入口，文案「电脑权限（P68）」）；不读全局鼠标/键盘、不点别的窗口，P68 才启用。

## 5. 功能键 / 说话 / 拖动

- **右键连点两下**（400ms 内两次、累计位移 <6px）→ 展开 8 个纯图标：
  设置 / 相机 / 看屏 / 说话 / 换装 / 专注 / 隐藏 / 退出；第 9 个灰色「电脑权限」P68 启用，本版只弹说明。
- 左键双击=反应（吓一跳），**不再开菜单**；右键单击先等 400ms：没有第二下时，授权中=撤销电脑权限，
  否则=问号/哼反应。旧设置 `menu.activation='double'` 仍保留“左双击出扳手”的旧习惯（迁移见 §11）。
- `Ctrl+单击` 或 `Ctrl+Alt+M` 直接展开图标环；`Esc` / 点菜单空白 / 5 秒无操作收起。
  菜单窗默认 `focusable:false`，不抢前台焦点；快捷键打开的菜单可用 Tab/Enter。
- 设置面板：缩放 60–140%、透明度 20–100%、鼠标穿透、置顶、激活方式、光标跟随、被吓、部位反应、
  安静时段、主动开口、打码（固定开）、保留打码图、模型/皮肤（只读）、回地面右端、恢复默认。
  写入只经宿主原子写 `data/pet/settings.json` 并热应用。
- **说话**：输入气泡 Enter 发送 / Shift+Enter 换行，IME 选词时不会误发；≤1200 字（emoji 算 1 个）。
  聊天只走宿主 `pet-chat`（额度/记忆/清洗），renderer 拿不到 token；云端失败会退回本机 qwen（可选）
  或常备台词，气泡标「本地」，不会空白；历史只留最近 20 条（内存）。
- **拖动**：拖到屏幕边不越界；换屏/改分辨率后自动 clamp 回最近屏的可见区；窗口拉不大（外力放大也会被拉回 300×340）。
- **托盘**：显示/隐藏、回地面右端、鼠标穿透、退出；**退出**是退出桌宠进程，不影响 DSH。
- 锁屏/全屏/隐藏时停帧；系统打开「减少动态效果」（`prefers-reduced-motion`）时停在当前帧，不继续播放。

## 6. 数据与隐私

| 路径 | 内容 | 能不能删 |
|---|---|---|
| `data/pet/settings.json` | 缩放/透明度/自启/安静/眼睛/菜单设置（宿主原子写） | 删了回默认；建议先停桌宠 |
| `data/pet/state.json` | 窗口位置/地面/脚底/运行状态等运行期状态 | 删了位置回主屏地面右端 |
| `data/pet/lines.json` | 台词模板（没有就内置） | 可删，回内置 |
| `data/pet/motions.json` | 动作映射（没有就内置） | 可删 |
| `data/pet/audit.jsonl` | `home_pet` 审计，只有 `{at,action,result}` | 可清理，不含正文 |
| `data/pet/chat/` | 聊天历史 | **保留**（删前先备份） |
| `data/pet/logs/` | 进程日志（1MB×3 轮转） | 可清理 |
| `data/pet/shots/` | 只有打开「保留打码图」后才有，≤20 张打码图 | 页面可清 |
| `data/pet/packs/aboutme/` | 非商用帧包 + SOURCE.txt | 删了回占位鱼；不进 git/发布包 |
| `data/pet/models/<id>/` | 导入的模型包 | 按需删 |

- 密钥/令牌只在宿主进程；桌宠 renderer 通过 preload 只拿窄 IPC，拿不到 token。
- 日志不写标题/文件名/聊天正文；审计只写动作与结果。
- 旧第三方桌宠（Mieksido/surfpet）已退役，见 [PET-MODULE.md](PET-MODULE.md)；旧整包备份在
  `_work/P66/old-pet/data-pet/`，可还原。

## 7. 排障

| 现象 | 先看什么 | 处理 |
|---|---|---|
| 页面打开报「请求失败」/端点 404 | DSH 是否在本次升级后**完全退出再启动** | 新宿主路由要重启 DSH 才生效；只重启桌宠不够 |
| 页面「运行状态」未运行 | 点「启动」；看 `data/pet/logs/pet.log` 尾部 | 缺 Electron 先检测/下载；沙箱失败只对桌宠关沙箱 |
| 桌面没鱼但 pid 有 | 是否点了「隐藏」/全屏/锁屏 | 托盘「显示桌宠」；退出全屏/解锁 |
| 形象是橙色占位鱼 | 帧包是否导入/校验通过 | 按 §2 放 `data/pet/packs/aboutme/` 后点「重启」 |
| 帧包动作不换/画面卡 | 是否在 `prefers-reduced-motion`；是否被隐藏 | 关减少动态效果或等恢复可见；重启桌宠 |
| 相机/试拍失败 | Windows OCR 语言包、屏幕捕获权限 | 页面会显示 code/hint；未打码图不发，必要时先不用相机 |
| 聊天空白/慢 | 云端模型、网络、额度 | 会退本地/模板；看气泡的 code/hint；`/pet-api/chat` 有额度限制 |
| 主循环推一句被拒 | 安静时段/专注/全屏/工作/限额 | 返回 `PET_QUIET/PET_FOCUS/PET_FULLSCREEN/PET_WORKING/PET_RATE_LIMIT`，不是坏了 |
| 多屏位置丢 | 副屏被拔/分辨率变 | 自动回主屏可见区；托盘「回地面右端」重置 |
| 内存偏高 | 只开桌宠/未开菜单时看任务管理器 | 菜单/气泡用后 90 秒回收；主进程私有内存见页面诊断 |

- DPI：100/150/200% 下窗口内容区固定 300×340，画布背板按 DPI 放大（100%=300×340、150%=450×510、200%=600×680），不糊也不出框。
- 兼容：本机 Win11 实跑；Win10 未真机验证（标未验，不写「支持」）。DSH 版本见
  [COMPATIBILITY.md](COMPATIBILITY.md)。

## 8. 回滚 / 停用 / 卸载

1. **只停用**：页面点「停止」，或关「随 DSH 启动」；数据都保留。
2. **回代码**：`git revert` 对应 P66 提交（S1–S7 一个阶段可整体回）；不 push、不 bump。
3. **回旧桌宠**：旧整包原在 `_work/P66/old-pet/data-pet/`（211 文件 / 33.1MB，含 app/chat/config/host；P75-S8 起 `_work/P66` 已冷存到 E 盘冷档 `genzai-backup/P75/2026-12-19/_work/P66/`，映射/恢复见工作区 `_work/ARCHIVED-P75-S8.md`）；
   按该目录 `R1.md` 的还原步骤，先备份当前 `data/pet`，**不删** `data/pet/chat`。
4. **卸载运行时**：停桌宠 → 删 `data/runtime/electron-v45.0.0/`（其它模块不用它时）；`data/pet/` 里
   chat/settings/lines/audit 是用户数据，按需保留。
5. **不动**：七子系统、角色/记忆/聊天主数据、QQ/B站配置、`~/.dsh`。

## 9. 验证

```powershell
node scripts/test-pet-driver.mjs
node scripts/test-pet-runtime.mjs
node scripts/test-route-pet.mjs
node scripts/test-pet-mind.mjs
node scripts/test-pet-skin.mjs
node scripts/test-pet-eye-tool.mjs
node scripts/test-pet-ground.mjs
node scripts/test-pet-behavior.mjs
node scripts/test-pet-cursor.mjs
node scripts/test-pet-gesture.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-pet-api.mjs
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs --mind
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs --soak-minutes=10
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs --scenes=idle,walk,ground,autohide,windowtop,dpr1,dpr15,dpr2,multiscreen
node scripts/test-pet-geometry.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs
```

- 真机验收清单：P67 用 `_work/P67/RESTART.md`（重启步骤）、`_work/P67/ACCEPT.md`（R29 打勾表）；
  P66 历史清单 `_work/P66/RESTART.md`。
- 历史修复记录：`docs/cases/`；计划/证据：`_work/P66/R1–R26.md`、`_work/P67/R1–R28.md`、`_work/P67/ui/`。

## 10. 地面、走路与自主行为（P67-S1，R1–R4）

> 只改桌宠窗口/移动/行为，不动手势/菜单(S2)、眼睛(S3)、主循环工具(S4)、皮肤(S5)、电脑权限(S6)。

- **ta 站在哪**：默认脚踩 Windows 底部任务栏上沿；任务栏自动隐藏时踩屏幕底边。
  只认底部任务栏；左/右/上任务栏按屏幕底边处理。脚底偏移 `feetOffset` 从帧包 `manifest.ground`
  （`data/pet/packs/aboutme/manifest.json` 的 `ground.feetOffset=312`）量；旧帧包没有该字段时
  用 renderer 回传的 256×256 alpha 掩膜最底行，再没有就按窗口底边。
- **前台窗口上沿**：只认**当前前台窗口**；窗口最小化/全屏/贴屏幕顶/太小/ta 自己时不用。
  连续用同一个前台窗口 >5 分钟且 ta 在地面，会偶尔爬上去坐 2 分钟；切窗/最小化/超时自动回地面。
- **自己走**：10–20 分钟挪一次（默认 10–20 分钟、80px/s），先慢后快再慢；到点停回 idle。
  没有 walk 帧包时用程序化小步（bob 2.2px/摆 1.6px/倾 1.1°），`prefers-reduced-motion` 时不动。
- **鼠标**：光标停 3 秒且离 ta <260px → 沿地面凑近到 80–120px（180 秒冷却）；鼠标还在动就不追。
- **互锁**：全屏/锁屏 > 拖拽/菜单 > 主循环 working/thinking/helper > 专注/安静 > 主动靠近 >
  爬窗 > 溜达 > 原地。任何高优先级进来自动停走并回地面，恢复后等冷却（默认 60s）再动。
- **不挡操作**：整窗穿透按 alpha 命中；移动只 `setBounds` 改位置、**显式带当前内容区尺寸**
  （只 `setPosition` 在 175% DPI 下会让内容区每移一次 +1px，旧真机“越拖越大/闪”的根因）；
  不抢焦点、`skipTaskbar`、始终置顶；窗口内容区保持 300×340（允许系统 4px 取整）。
- **DPI/多屏/拔屏**：全部用 DIP；拔屏/改分辨率/任务栏变化自动回当前屏可见地面；负坐标副屏按
  `displayId`/x 找屏；窗口比地面段宽时贴左端，不产生负区间。
- **状态**：`data/pet/state.json` 新增 `ground:{mode,kind,displayId,feetOffset,source}`；
  `position` 旧字段保留；启动 = 地面 + 上次 x（启动不恢复“窗口上沿”，先任务栏）。
- **设置**：`behavior` 默认值本阶段在 `pet-app/src/behavior.js` 的 `DEFAULT_SETTINGS`，
  宿主 `settings.behavior` 存在时覆盖；S7 统一进设置页/`pet-config`。
- **验证**：`scripts/test-pet-ground.mjs`（地面/脚底/移动路径）、`scripts/test-pet-behavior.mjs`
  （溜达/凑近/爬窗/互锁/冷却/种子）、`scripts/test-pet-geometry.mjs`；
  `node plugins/.../pet-app/test/smoke.mjs --scenes=idle,walk,ground,autohide,windowtop,dpr1,dpr15,dpr2`
  会在离屏假屏里真实驱动 `startMotionTo`、断言脚底 ±2px/打断回地面/只一只可见桌宠；
  再加 `--reduce-motion` 验走路停 bob。证据 `_work/P67/ui/ground-*.png`、`ground-smoke-meta.json`。
- **回滚**：`git revert` R1–R4；删 `state.json` 的 `ground` 段不影响旧 `position`；
  帧包 manifest 原文件备份在 `_work/P67/backup/aboutme-manifest.json`。

## 11. 触摸与反应（P67-S2，R5–R9）

> 只改桌宠光标/手势/菜单/部位与反应台词；没动 S1 的 `ground.js`/`behavior.js` 主逻辑。
> 阈值/测试见 `pet-app/src/renderer/gesture.js`、`menu-core.js`、`scripts/test-pet-cursor.mjs`、
> `scripts/test-pet-gesture.mjs`、`pet-app/test/smoke.mjs`；证据 `_work/P67/R5–R9.md`、`ui/touch-*.png`。

### 11.1 全屏光标（ta 看得见鼠标）

- 主进程 30ms 轮询把光标归一化到内容区（`pet:cursor`，40ms 限频/位移/500ms 心跳，约 20–30Hz）。
- 520px 内眼睛/头跟着转，260px 内算“靠近”（轻微前倾/放大）。
- 被吓一跳（P67-S2 真机调参后，普通甩鼠标不再频繁吓）：只在 ta **250px** 内、
  **170ms** 窗口内、且**朝 ta 靠近 ≥24px**；同时还要够快（单帧位移 ≥100px 且速度 ≥5000px/s）
  或够长（窗口内 ≥340px）才触发；触发后 **7 秒冷却**。远离/横着划/远处快速划过都不吓。
- 光标离开不瞬间回正，视线缓慢收回。
- 隐藏/全屏/锁屏/菜单/拖拽/鼠标穿透时停发；`prefers-reduced-motion` 降到 5Hz 且不触发 startle。
- 真正“停住 3 秒凑过来”仍由 S1 `behavior.js` 按真实光标决定（本节只做观感）。

### 11.2 部位（头/脸/身体/尾巴/脚）

帧包 `data/pet/packs/aboutme/manifest.json` 的 `hit.parts` 按 idle 首帧归一化；顺序
face→feet→tail→head→body，先到先得；旧包只有 `hit.fallback`（head/body）也不会坏。

| 部位 | 单击反应 | 帧包动作 | 台词组 |
|---|---|---|---|
| 头 / 脸 | 摸头 pat | click | pat |
| 身体 | 戳 poke | click | poke |
| 尾巴 | 拽尾 tail（长按=持续拽） | click | tail |
| 脚 | 挠痒 tickle | click | tickle |

### 11.3 手势

| 手势 | 判定 | 结果 |
|---|---|---|
| 左键单击 | 位移 <6px | 按部位 pat/poke/tail/tickle |
| 左键双击 | 400ms 内两次、位移 <6px | startle（不再开菜单） |
| 右键双击 | 400ms 内两次、位移 <6px | **开功能菜单**（默认激活方式） |
| 右键单击 | 延迟 400ms 无第二下 | 授权中=撤销电脑权限；否则=right 反应 |
| 长按 >500ms | 不移动 | hold 抱起来；尾巴=tail 持续拽；松手放下 |
| 连点 ≥3/1s | 左键 | dizzy 头晕 |
| 滚轮 | 命中 ta | 尾巴=tail；其它=happy |
| 连摸 5 次 / 连戳 5 次 | 3 秒窗口 | shy / angry |
| 拖拽 | 位移 ≥6px | 走原拖拽路径，不误判单击 |

- 激活方式：`right-double`（默认）/ `double`（旧：左双击出扳手）/ `hotkey`（鼠标不开菜单）/
  `both`（左双击+右键双+快捷键）；`Ctrl+单击` 始终直接开菜单。
- 菜单/拖拽中不触发新反应；反应有 startle 1.2s、滚轮 350ms 等冷却；显示按 2.8 秒短气泡，
  900ms 内不连刷；安静时段不出声。

### 11.4 台词

- `lib/pet-lines.js` 新增 12 组 `reactions`（pat/poke/tickle/tail/hold/dizzy/startle/happy/angry/
  shy/right/revoke）；`data/pet/lines.json` 有用户覆盖时优先。
- 主进程按需 import 同一份纯逻辑（不新增依赖），`createLinePicker` 负责随机 seed 与
  “同一句 30 秒不重复”；动作同时照旧转发宿主 `/pet-api/action` 做 asking。

### 11.5 设置与迁移

- `interaction`：`gaze/proximity/startle/approach` + `reactions.{pat,poke,tickle,tail,hold,dizzy}`，
  默认全开；页面/菜单可关单项，关掉只停反应，不影响点击命中。
- `menu.activation` 默认 `right-double`；`settings.version` 升到 2。
- **一次性迁移**：`version=1` 且 `menu.activation='double'`（P66 旧默认）→ `right-double`，先备份
  `data/pet/settings.json.bak-p67s2`、原子写、幂等；`version>=2` 的 `double` 视为显式老习惯保留。
  迁移在宿主下次读取设置时执行（DSH 重启后）；桌宠在宿主未重启时也会在内存按 right-double 处理。

### 11.6 验证 / 回滚

```powershell
node scripts/test-pet-cursor.mjs
node scripts/test-pet-gesture.mjs
node scripts/test-pet-menu.mjs
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs --scenes=pat,poke,face,feet,tail,menu,left-double,right-double,long,multi,wheel,gaze,startle
```

- 回滚：`git revert` R5–R9；manifest 原文件 `_work/P67/backup/aboutme-manifest-pre-s2.json`；
  想回旧激活方式把 `menu.activation` 设 `double` 且保持 `version:2`（迁移不会覆盖显式 double）。
- 未验：真机手感（右键延迟/长按/连点阈值）需 S2 末只重启桌宠后手测；Win10 未验。

## 12. 主循环、自主与状态气泡（P67-S4，R14–R17）

> 只加 `home_pet` 动作（不加新工具名、不 bump 工具代际）、宿主自主规则、状态气泡与页面开关；
> 不动 S1 ground/behavior、S2 手势/菜单、S3 `home_eye`/眼睛、S5 皮肤、S6 电脑权限。
> 证据 `_work/P67/R14.md`…`R17.md`、`ui-mind/`；测试 `scripts/test-pet-mind.mjs`。

### 12.1 `home_pet` 动作面（只给主循环）

| 类别 | 动作 | 规则 |
|---|---|---|
| 说话/表演 | `say` `act` `look` | 说话 ≤120 字；`say/act/look` 合计 12 次/小时（1.28.0 验收后由 6 调高）；安静/专注/全屏/工作/主动 busy 拒绝 |
| 移动 | `come` `back` `stand` `hide` `show` `follow` | 每个动作 30 秒冷却、不占说话额度；`hide/show` 只动窗口，专注/安静也收；`follow` 5–120 秒 |
| 动作/表情 | `pose` `expression` | `pose` 接受帧包动作 + 反应别名（只映射实际 7 个动作）；`expression` 8 种，默认帧包只有 normal/closed/open/sweat/question/dots 的近似动作；**帧包 star/blush 回 `PET_EXPRESSION_UNSUPPORTED` + hint；A8 Live2D 走 skin.json 真表情（star/星星眼、blush/脸红）**；5 秒冷却；响应带 `backend/mode/degraded` |
| 自拍 | `selfie` | 只 `capturePage()` ta 自己的角色窗（不截桌面/原屏）；PNG 经宿主内存回图片块，默认不落盘；30 秒冷却 |
| 状态 | `status` | 只读、不占额度；回相位/位置/额度/桌面 app 名/自主状态；**永不回标题原文** |
| 形态（P71-S5） | `form` | `pro/flash/whale/human`；display-only（安静/专注不挡），走既有 directive 通道；不可用回错误码 |
| 电脑任务进度（P71-S9） | `computer` | 主循环回报电脑任务：`taskState=running\|done\|failed`、`totalSteps`（可选）、`text`（≤120 字进度/结果）；不占说话额度、不被安静/专注挡；宿主电脑服务校验租约/任务/暂停；加动作不新增工具名（当时工具代际 10；P73-S5 起为 11） |

- 指令流：`pet-brain` 生成 `{id,kind,...}` → `/pet-api/move|pose|expression|selfie|status` →
  桌宠 1.5 秒轮询 `/state` 执行 → `/directive/ack` 回 `{ok,code,reason}`；宿主 `lastAck` 进状态卡。
- 互锁：安静/专注/全屏/工作/画画拒绝移动/表演；拖拽/菜单由桌宠执行时拒绝并回执；
  **主循环显式调用不被 `turnActive` 挡**（P66 R27）；只有主动/自主开口受 busy 抑制。
- 没运行 → `PET_OFFLINE`；冷却 → `PET_ACTION_COOLDOWN`；参数错 → `PET_ACTION/PET_MOTION/PET_EXPRESSION`。

### 12.2 自主（默认保守）

- 时间感：早上 6–10 打招呼/伸懒腰（一天一次）；深夜 23–6 轻声、不主动搭话；
  连续用电脑 ≥50 分钟提醒久坐（2 小时内只一次）；键鼠空闲 ≥5 分钟算离开、连续时长清零。
- 桌面感：只按 `desktopBrief` 的**应用名/进程**分游戏/视频/工作/聊天；不读内容、不念标题。
  游戏/视频/聊天稳定 10 分钟才可能搭一句话；工作/专注/全屏闭嘴。
- 主动开口：≥20 分钟、≤3 次/小时（`talk.proactive` 开关；P71-S6 起默认开）；安静/全屏/专注/工作/忙/离开（键鼠空闲 ≥5 分钟）一律闭嘴。
- 久坐/桌面感开关：`autonomy.{enabled,morningGreeting,desktopSensing,sitReminder}`，页面可关。

### 12.3 状态气泡

- **按相位边沿只出一次**：进入 `thinking/tool/waiting/helper` 持续 ≥3 秒出一次，`done/failed` 立即出一次；
  pet-app 侧再按 **phase** 去重（同 phase 换句/换 revision 全部忽略），只有 phase 变化才允许下一条；
  同一相位过期/重复 tick 不再 pick，done 持续 60 秒也只 1 条；相位变化（重新进入）才再出。
- 主循环显式 `pose/act/expression` 期间有 `sceneOverrideUntil`：supervisor 相位不覆盖、状态气泡不插队、
  reply/输入优先；过期后再补一次宿主当前相位。
- 与 `home_pet say`/聊天气泡**共用气泡窗**：回复优先，状态气泡不抢输入、菜单打开时让位；
  6 秒自动收。`talk.statusBubble=false` 可关（默认开）。页面“表演与互动 → 主循环与自主”有开关。

### 12.4 设置与数据

- `data/pet/settings.json`：`talk.statusBubble`（默认 true）、`autonomy.{enabled,morningGreeting,
  desktopSensing,sitReminder}`（默认 true）；旧设置缺字段按默认，不迁移。
- 桌宠 `/menu/report` 新增 `idleMs`（系统键鼠空闲毫秒，只数值）；不新增敏感字段。
- 审计仍只 `{at,action,result}`；自拍/状态/移动只记动作名与结果，不记图片/文字/标题。

### 12.5 验证 / 回滚

```powershell
node scripts/test-pet-mind.mjs
node scripts/test-pet-brain.mjs
node scripts/test-pet-lines.mjs
node scripts/test-route-pet.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-pet-api.mjs
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs --scenes=idle --tag=mind --mind
```

- 离屏 smoke 的 `--mind` 会验证：状态气泡视图、pose/expression/selfie/hide/show 回执、
  自拍是 300×340 角色窗比例（高 DPI 放大但非整屏）、不写 `data/pet/shots`。
- 回滚：`git revert` R14–R17；关状态气泡/自主用页面开关或设置；`home_pet` 老动作完全兼容。
- 待最终 DSH 重启真机验：主循环实调 9 个新动作、状态气泡、`home_eye` 主循环实调与代际归档。

## 13. 形象与动作（P67-S5，R18–R20）

> 一套形象两个部分：**aboutme 站姿帧包（默认）** + **A8 Q 版 Live2D（可选，桌前构图）**。
> 只做“能接/能换/能回退/能预览”；不修模型（透明缝/闭眼/骨骼/超分/全身重绑都不做）。
> 运行期素材只在 `data/pet/`，`git ls-files data/pet` = 0；许可/署名见 [PET-ASSETS.md](PET-ASSETS.md)。

### 13.1 两套形态

| | 默认（frame，aboutme） | 可选（live2d，A8） |
|---|---|---|
| 画面 | Q 版站姿全身 | Q 版“桌前台/笔记本”构图（同角色、不同画风） |
| 脚底 | manifest 312（scale=1）/ 掩膜（按当前 scale，如 0.85 → 298） | A8 alpha 掩膜（≈251 @300×340） |
| 依赖 | 只 video+canvas | pixi + Cubism Core（`data/pet/core/`，运行期） |
| 动作 | 7 个帧动作 | 8 组 motion + 44 expression（走皮肤映射） |
| 选择 | `skin.backend=auto/frame`（默认 auto=帧包优先） | `skin.backend=live2d` |

- `auto` **永远帧包优先**：不会因为装了 A8 就把站姿/脚底换成桌前构图；A8 必须显式选。
- 切后端：页面「形象与动作 → 皮肤后端」或 `POST /pet/skin {backend}`；桌宠 5 秒内热应用（200ms 淡出淡入），**不重启**。
- 回退：`auto`/`frame` 一键回默认帧包；缺模型/缺 Core/加载失败 → 自动回帧包 → mesh → 占位，**不白屏**。
- 命中：Live2D 也回传 256×256 真 alpha 掩膜（WebGL 采样），主进程按满窗映射命中；脚底由掩膜量测后重新贴地。
- 动作/表情映射：`skin.json` 的 `actions`（语义 → frame 动作 / Cubism motion group）与 `expressions`
  （语义 → model3 表情名）。A8 的道具动作（锤子/泡泡糖/自拍）切动作时会把参数复位到模型默认值，
  避免“锤子一直举着”。

### 13.2 页面与接口

- 页面「技能 → 桌宠 → 形象与动作」卡：当前皮肤/选择/运行后端/脚底/预览图/「回退默认帧包」；
  **不新增页面、不加一级块**（仍在既有 6 块预算内）。
- `GET /pet/skin`：皮肤状态（id/installed/许可/backends.ready/running.backend/feetOffset/errors/hint）。
- `GET /pet/skin/preview`：运行期 `data/pet/skins/<id>/preview.png`；没有 → 404 `PET_SKIN_NO_PREVIEW`。
- `POST /pet/skin {backend:auto|frame|live2d}`：写设置并热应用；
  非法后端 400 `PET_SKIN_BAD_BACKEND`，未装皮肤 409 `PET_SKIN_NOT_INSTALLED`，缺模型 409 `PET_SKIN_NO_MODEL`（都带 hint）。
- 诊断：`/pet/skin.running`、`/pet/menu` 的 `skinId/skinBackend/live2dMotion/live2dExpression/feetOffset/feetSource`
  只报数值/名字，不含素材内容。

### 13.3 验证 / 回滚

```powershell
node scripts/test-pet-skin.mjs
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs --skin --skin-switch --tag=skin --scenes=idle,walk
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs --scenes=idle,walk   # 默认帧包不回归
```

- 离屏 smoke 验：A8 加载、pixi/Core、`pet-core` 请求、alpha 掩膜、idle/work/scared/pat 截图；
  `--skin-switch` 验运行中 `live2d→frame→live2d→frame`、脚底 251↔298/312、每步有角色无白屏。
- 回滚：`skin.backend` 改回 `auto`（或删 `skin` 段）；删/改名 `data/pet/skins|models/ds-whale-girl/` 即回“未装皮肤”；
  `git revert` S5 提交。不删用户聊天/记忆。

### 13.4 形态选择 auto / pro / flash（P77-FIX2）

- 真源：`data/pet/settings.json` 的 `formMode`，取值只有 `"auto" | "pro" | "flash"`，缺省/非法值一律回 `"auto"`；
  不新增第二份设置文件。页面「技能 → 桌宠 → 形象与动作」与桌面右键菜单「形态选择」读写同一份。
- 语义：`auto` 与既有行为一致（安静/被摸/聊天 pro，复杂动作链/任务/自主生活 flash，做完回 pro；flash 缺失回 pro）；
  `pro` 始终 pro（复杂动作也不切 flash，动作图按 pro 子集走；需要 flash 的动作链明确拒绝）；
  `flash` 始终 flash（需要 pro 的动作链明确拒绝）；`flash` 不可用时保持 pro，并把原因（`missing`/`bad-skin`/`load-failed`…）
  显示成「想用 flash，但 flash 不可用（原因）· 已用 pro」，不黑屏、不装成已生效。
- 热应用：菜单保存走 `POST /pet-api/settings`，回来立即 `applyLocalSettings`；页面保存走 `POST /pet/settings`，
  桌宠 `/state` 轮询带 `settingsRev`（设置文件 mtime），下一拍（≤1.5 秒）重读并落位——都不需要重启桌宠进程或 DSH。
- 验证：`node scripts/test-p77-fix2-pet-form.mjs`（归一/非法回退/auto 语义不变/强制 pro/强制 flash/flash 不可用回退原因/
  两入口同一真源）；回归 `test-pet-s5`、`test-pet-page`、`test-pet-api`、`test-route-pet`。
- 回滚：把 `formMode` 删掉或设回 `"auto"`（热应用即恢复原行为）；或 `git revert` 本提交。不改素材、不迁移数据。

## 14. 皮肤包契约与排障（P67-S5）

运行期目录：

```text
data/pet/skins/ds-whale-girl/skin.json     # schema 2（本仓库不跟踪）
data/pet/skins/ds-whale-girl/preview.png   # 页面预览（由离屏 Live2D 截图生成）
data/pet/models/ds-whale-girl/             # A8 模型（LICENSE/README/NOTICE 原样保留）
data/pet/core/live2dcubismcore.min.js      # Cubism Core（专有，不进仓库）
```

`skin.json`（schema 2）字段：`id/name/version/license{name,commercialUse,attribution,sources}`、
`backends.frame{pack|manifest}`、`backends.live2d{model3,scale}`（`model3` 相对 `data/pet/models/<id>/`）、
`ground{feetOffset,modelHeight}`、`hit{maskSize,parts}`、`actions{语义→{frame,live2d}}`、
`expressions{语义→表情名}`、`transition{ms,style}`、`fallback`。校验器：`lib/pet-config.js` 的
`normalizeSkinManifest()`；路径不许 `..`/绝对路径/URL。

| 现象 | 原因 | 处理 |
|---|---|---|
| 页面「皮肤接口未加载」 | DSH 还是旧进程（S5 路由没加载） | 完全重启 DSH 后刷新页面 |
| 切 Live2D 没变化 | `skin.backend` 还是 auto（帧包优先）或 Core 缺失 | 页面选「A8 桌前 Live2D」；确认 `data/pet/core/live2dcubismcore.min.js` ≥150KB |
| `PET_SKIN_NOT_INSTALLED` | 缺 `skin.json` | 放 `data/pet/skins/ds-whale-girl/skin.json`（运行期） |
| `PET_SKIN_NO_MODEL` | 缺 `c_0120.model3.json`/贴图 | 放 `data/pet/models/ds-whale-girl/` |
| 切 Live2D 后脚底变了 | A8 是桌前构图，按自身掩膜重新贴地 | 正常；切回帧包自动回站姿脚底 |
| 道具（锤子/泡泡糖）残留 | 模型参数是持久的 | 已在切动作时复位模型默认值；仍异常就切回帧包 |
| 白屏 | 后端都失败 | 不会：frame→live2d→mesh→占位逐级回退；看 `pet.log` 的 `[pet-live2d] 加载失败` |

## 15. P67 收口：性能 / 兼容 / S6 边界（S7，R26–R28）

> 证据：`_work/P67/R26.md`（性能/DPI/页面）、`R27.md`（门禁/版本）、`R28.md`（验收包）、
> `RESTART.md`/`ACCEPT.md`；数字实测于 2026-12-13，数字口径见 `PROJECT-STATE.md`。

### 15.1 性能（10 分钟隐藏/离屏 soak，本机 Win11 / 175% DPI）

| 指标 | 实测 | 口径 |
| --- | --- | --- |
| CPU 平均 | **0.83%**（21 条采样，单条 0.69–1.03%） | 全进程 `app.getAppMetrics` 合计，目标 <2% |
| 主进程私有内存峰值 | **80.5MB** | 目标全进程 ≤300MB |
| 全进程私有内存峰值 | **272.8MB**（renderer 约 50MB） | 10 分钟末段 271–273MB 平台，无持续线性增长 |
| 帧率 | 28fps（逐帧 12fps 素材，按 30fps tick 出帧） | >10fps |
| 窗口/可见性 | 302×342（175% DPI 取整，300×340±4）、离屏、无第二只 | 不占桌面、无持续闪 |

- 空闲 soak 之外，走路/截图/换肤由 `smoke --scenes=…`、`--dpi`、`--skin --skin-switch` 分开验；
  走路/切换时脚底按掩膜重贴，内存无跳变。
- 若以后内存又涨：先按“动作视频释放/辅助窗 90 秒回收/掩膜 dispose/定时器合并”查，不硬砍功能。

### 15.2 DPI / 多屏 / 兼容

- 本机真机 **Win11 x64 / 175%**：脚底 290 mask、内容区 300×340 附近、尺寸护栏 0、无持续闪。
- 离屏 smoke 实测 **DPI 100/150/200**（`dpr1/dpr15/dpr2`）、地面/自动隐藏/前台窗口上沿/多屏 fixture 全过。
- **Win10 未真机**，不写“支持”；真实双屏/拔屏需有副屏再验（本机单屏，多屏是纯逻辑 fixture）。
- Electron 45（桌宠）与 DSH 宿主 Electron 44.7 是两个进程；只对桌宠加 `--no-sandbox`。
- 托盘显示/隐藏/穿透/退出、锁屏停帧、`prefers-reduced-motion` 停帧沿用 P66 路径；
  本次离屏验了 reduced-motion 停帧与菜单退出/隐藏动作，**托盘图标本身留 R29 真机手点**。

### 15.3 电脑权限（S6）：deferred to P68（**已被 P71-S8 取代，见 §21**）

- 当时：菜单第 9 个灰入口文案为 **「电脑权限（P68）」**；`enabled:false`，只弹说明；当时工具代际保持 9。
- **P71-S8（2026-12-16）已启用**：菜单第 9 个「电脑权限」= 授权租约（默认 15 分钟、连续 2 分钟无电脑动作自动收回），
  授权期间右键单击/双击=立即收回并中止当前电脑任务；主循环的 `cua_run_code` 只在租约有效时放行；
  工具代际 **17**（P80-S6 加主循环 `home_game` + 游戏面 `mcp__game__*`；16 为 P76-S2 新增仅 main 的统一能力入口 `home_capability`；旧版 15 为 P74-S7 R22/R23：动态工具面/checkpoint；14 时为 P74-R11 home_subsystem set-rhythm 取代 set-heartbeat；上一代 12 为 P74-R7 home_subsystem 动作/schema 变化，11 为 home_wechat_note，10 为 CUA）；硬禁止/先问/审计/步数与时长上限见 §21。CUA 已由主人同意开启；真实多步任务逐项未验。

### 15.4 设置与验收

- 默认恢复 `scale=0.9`、`autoStart=true`（S7 先备份 `data/pet/settings.json` 再原子写；保留用户
  `talk.proactive`/`eyes.showTitle`/`menu.activation` 等旧值）。当前文件还补了 P67 新段
  `interaction`/`autonomy`/`eyes.summaryIntervalMs`/`skin`/`talk.statusBubble`（缺省值）。
- 升级后**完全重启 DSH** 才加载新路由/工具代际/提示词；只重启桌宠只换桌宠侧代码。
- R29 逐项验收按 `_work/P67/RESTART.md`（怎么重启、怎么启动桌宠）与 `_work/P67/ACCEPT.md`（打勾表）；
  未过写现象，不写“通过”；全过后 lead 打本地 annotated tag（不 push/不发布）。

## 16. P68：原创小鲸鱼 + 白底漫画气泡

> 这一代换了两件用户直接看得见的东西：**ta 的形象**（第三方 aboutme 站姿包 → 主人原创的分层立绘，
> 手绘 → See-through 拆层 → PSD2Live 自动绑定 → 本仓 `bake-frames.mjs` 烘帧）和**ta 说话的样子**
> （深色卡 → 白底漫画气泡）。版本/门禁条数只看 `PROJECT-STATE.md`；证据在 `_work/P68/`；
> 素材来源与工具许可见 [PET-ASSETS.md](PET-ASSETS.md)，原始文件与重做命令见 `assets/pet-character/NOTES.md`。

### 16.1 用户看到的变化

- **气泡**：白底、奶蓝细描边、手绘感小尾巴；回复/头顶状态**去掉「ta 说」标题栏、×和「继续说」按钮**，
  只剩那句话。点 ta 一下 = 按部位反应说下一句（1.2 秒冷却、每分钟最多 12 次、同一句 10 分钟内不重复，
  超了安静、不弹错）；回复按字数 8–20 秒自动收起，鼠标停在气泡上暂停计时；ta 走/被拖/跨屏时气泡
  **跟着走**，尾巴一直指着 ta 的头（上方放不下翻侧边）。
- **右键连点两下** = 开关菜单（开着再点两下关；在设置/说明页先回图标环，不误关）。
- 菜单/设置面板换成与气泡同一套白底奶蓝；第 9 个灰入口文案是「电脑权限（暂未开放）」，仍只说明、不开放。
- **「隐藏」= 原地变成小鲸鱼**：同一位置、可拖、位置记住、会呼吸摆尾眨眼；双击鲸鱼变回 ta。
- **手机端**：切后台回来自己接上（先探测再重连，不用退 App）；「ta 在等」不再从底部弹，状态并在顶栏；
  首页头像统一 48px；换头像先圆形裁剪（存 256×256，不再存原图）；角色页情绪/情感改成两行进度条。

### 16.2 怎么换形象（`skin.id` / 页面位置）

形象 = **皮肤**（`data/pet/skins/<id>/skin.json`，schema 2）+ **帧包**（`data/pet/packs/<pack>/`）。

- `data/pet/settings.json` 的 `skin.id`（小写 `[a-z0-9-]`，与 `data/pet/skins/<id>/` 目录同名）选皮肤；
  删掉该段回默认皮肤。
- `skin.json` 的 `backends.frame.pack` 指向 `data/pet/packs/<pack>/`；`skin.backend` 仍是
  `auto`（帧包优先）/`frame`/`live2d`。
- **页面**：「技能 → 桌宠 → 形象与动作」卡显示当前皮肤/后端/脚底，下拉切后端、按钮「回退默认帧包」；
  页面不提供皮肤 id 选择，换 `skin.id` 后**重启桌宠**生效。
- **换一张全新立绘**（改耳朵、P69 重画都走这条）：分层 PSD → PSD2Live 导入绑定 → 导出 PNG 序列 →
  `plugins/dsh-genzai-sim-agi/pet-app/tools/bake-frames.mjs` 烘成 WebM + manifest → 放进
  `data/pet/packs/<pack>/` → `skin.json` 指过去 → 页面重启桌宠。分步命令与踩过的坑见
  `assets/pet-character/NOTES.md`。
- 切后端不用重启（5 秒内热应用、200ms 淡入淡出）；**换帧包/换 PSD 要重启桌宠**。

### 16.3 22 条 clip

契约是帧包 `manifest.json` 的 `actions`（**唯一真相**）：每条 `{id,file,label,loop,oneShot}`。
本包 22 条 = 10 动作 + 5 方向 + 6 表情 + 1 口型，同一画幅 640×720、24fps、VP9 + alpha（透明）。

| 组 | id | 帧 | 循环 | 干什么 |
|---|---|---|---|---|
| 动作 | `idle` | 72 | 是 | 待机：呼吸 + 身体左右 + 眨眼 |
| 动作 | `walk` | 72 | 是 | 走：起伏 + 前倾 + 左右摆 + 摆臂 + 尾巴物理 |
| 动作 | `run` | 72 | 是 | 跑：同 walk 放大、0.3 秒一组 |
| 动作 | `sit` | 72 | 是 | 坐：身体后仰 + 低头 + 臂下垂 |
| 动作 | `sleep` | 96 | 是 | 趴/睡：闭眼 + 慢呼吸（clip 名 `act-lie`） |
| 动作 | `stretch` | 73 | 否（one-shot） | 伸懒腰：双臂上举 + 抬头 + 闭眼 |
| 动作 | `pat` | 72 | 是 | 被摸：笑眼 + 脸红 + 歪头 |
| 动作 | `scared` | 73 | 否（one-shot） | 被吓：瞪眼 + 张嘴 + 后仰 |
| 动作 | `sleepy` | 72 | 是 | 困：半睁眼 + 点头 + 垂眉 |
| 动作 | `celebrate` | 73 | 否（one-shot） | 庆祝：举手 + 蹦 + 笑眼 |
| 方向 | `idle-front` | 72 | 是 | 待机·正 |
| 方向 | `idle-left` | 72 | 是 | 待机·左 |
| 方向 | `idle-right` | 72 | 是 | 待机·右 |
| 方向 | `idle-up` | 72 | 是 | 待机·上（抬头看） |
| 方向 | `idle-down` | 72 | 是 | 待机·下（低头看） |
| 表情 | `expr-smile` | 48 | 是（2 秒循环） | 笑 |
| 表情 | `expr-sleepy` | 48 | 是 | 困 |
| 表情 | `expr-shocked` | 48 | 是 | 惊 |
| 表情 | `expr-blush` | 48 | 是 | 脸红 |
| 表情 | `expr-angry` | 48 | 是 | 生气 |
| 表情 | `expr-thinking` | 48 | 是 | 思考（眼珠偏 + 歪头） |
| 口型 | `talk` | 24 | 是（1 秒循环） | 说话嘴动（clip 名 `talk-loop`） |

- 为什么 22 条而不是旧包的 7 条：旧 aboutme 包是 7 个站姿动作；这套是**分层立绘重绑**出来的，
  动作/方向/表情/口型都是独立 clip，换包=换 `manifest.json` 的 actions 表，代码不认死名字。
- 表情是 **2 秒短循环**、方向是 3 秒循环；`stretch`/`scared`/`celebrate` 是 one-shot（播完回待机）。
- 走/跑**不做腿部关节**（没有骨骼，靠身体倾斜/起伏/摆臂装出来）——这是这一代的技术边界，不是素材缺。

### 16.4 5 方向待机怎么用

- `idle-front/left/right/up/down` 是同一个人、同一台相机下转 5 个方向（AngleX/Y ±15 + 眼珠 ±0.7）。
- 接入后：光标在 ta 周围哪一侧，待机就切到对应方向（`idle-left` 等），两只待机视频做 **120ms 交叉淡化**，
  同时最多保 2 路解码；隐藏/停帧/`prefers-reduced-motion` 时释放，不常驻 5 路。
- **老包没有这些变体也能跑**：manifest 里没有方向 action 就不切，行为与旧版一致。
- 方向阈值有防抖（不会斜着划一下就乱切）；具体阈值与映射以帧包接入那轮的代码/门禁为准。

### 16.5 6 表情与口型怎么触发

- **表情**：`expr-smile/sleepy/shocked/blush/angry/thinking`。触发点两个——
  ① 主循环 `home_pet` 的 `expression` 动作（语义名，如 `smile`/`sleepy`/`shocked`/`blush`/`angry`/`thinking`）；
  ② 页面/`POST /pet/expression` 同一套语义名。映射表在帧包 `manifest.json` 的 `expressions`。
  包里**没有**的表情仍返回 `PET_EXPRESSION_UNSUPPORTED` + hint（保持「不假装支持」的规矩）。
  表情按 2 秒短循环播、播完回待机，优先级低于 `pose`，不打断正在播的动作链。
- **口型**：`talk`（1 秒循环）。回复气泡显示期间播；气泡收起 / 安静 / 全屏 / 隐藏时停；
  `prefers-reduced-motion` 下不播。触发点在主进程气泡的显示/收起处，没有新造通道。
- 嘴只有**开合三态**（`ParamMouthOpenY` 0 / 0.45 / 1.0，口腔是深蓝灰），**不是逐字元音口型**；
  闭合态唇线很淡（源贴图 + 闭合形变决定），所以表情统一把嘴开到 0.18–0.32 才看得出。

### 16.6 脚底 333 的来历

- 帧是 640×720；`idle` 首帧 alpha≥12 的实体 bbox 是 **top=10、bottom=707**（左右 158–574，字符透明 63.6%）。
- 引擎把 640×720 等比 fit 进 300×340 内容区：`factor = min(300/640, 340/720) = 0.46875`，
  竖直留白 `top = (340 − 720×0.46875) / 2 = 1.25`。
- `feetOffset = round((bottom + 1) × factor + top) = round((707+1)×0.46875 + 1.25) = 333`；
  `modelHeight = round((707−10+1)×0.46875) = 327`。
  `+1` 是「行号 → 底边」，与 aboutme 包 `(330+1)×0.9375+1.25≈312` 同一口径。
- 这三个数**不是手填**：`bake-frames.mjs` 解码 `idle.webm` 首帧 alpha 实测后写进 manifest 的 `ground`，
  `--check` 每次重算（本包实测差 0px）。换画幅/取景/耳朵 → 重烘 → 脚底自动跟着变，别沿用 312。

### 16.7 回退到 aboutme 怎么做

按「先软后硬」四步，任一步都能用：

1. 页面「形象与动作 → 回退默认帧包」（等价 `POST /pet/skin {backend:"auto"}`）：`auto` 永远帧包优先，
   回 aboutme 那套；**不换皮肤 id**，只换后端。
2. 改 `data/pet/settings.json` 的 `skin.id` 回默认皮肤（默认值就是 aboutme 帧包 + A8 可选）；
   或把 `skin.json` 的 `backends.frame.pack` 写成 `aboutme`。
3. 把新皮肤目录 `data/pet/skins/<新id>/` 改名/移走：桌宠按 `新包 → aboutme → mesh → 占位` 逐级回退，
   **不白屏**；页面显示「未装皮肤」但默认帧包照常。
4. 只想临时看旧样子：删 `data/pet/state.json` 的 `form/whale` 段即回人形；
   `git revert` P68 的形象/气泡提交可回整套代码（数据不用迁移）。

### 16.8 已知限制（如实，不美化）

- **鳍耳只有尖端**：See-through 把鳍耳主体重涂成了发色（鳍色与受光发丝几乎同色），自动补层只能抓到完全透明的
  尖端（1,785/1,704 px），自动恢复试了四次都失败。定稿是「尖端版」，**完整鳍耳要 P69 手工补**
  （`_work/P68/s4/PHOTOPEA-EARS.md`）。耳朵被视为「已知可替换件」：换 PSD → 重绑 → 重烘 → 换包即可。
- **手臂不可见**：立绘是 T 姿，袖子厚度 **118px > 两肩枢轴间距 106px**——整层图片绕肩旋转后几何上必然在身前相交，
  压窄到 60%（71px）仍不够。V2 定案把手臂藏到毛衣后面，代价是**看不到手**；要垂手必须重画立绘
  （手臂下垂姿态）或在绑定工具里做真正的臂骨/旋转变形器，**不能靠整层旋转**
  （见 `docs/cases/2026-12-14-p68-tpose-arm-rotation.md`）。
- **`PSD2Live 3.11.0` 的 `motion_put` 约每 3–4 次必崩**：同一会话连续写 clip，进程直接消失
  （MCP 报 WinError 10054/10061），与 clip 长度/关键帧数无关，`project_save`/22 条导出连跑从不崩。
  绕过方式：**每 3 条停一次 → 重启进程 → `project_open` 续跑**（文件已存，不丢）；再用 `progress` 续跑。
  这是**工具侧的崩溃**，不是内存不足（没有转储），也**不影响运行时**——桌宠只读 WebM 帧包，不依赖 PSD2Live。
- **尾巴/裤脚交界仍有少量近白高光像素**：源图发丝/裤脚边缘的高光被一起烘进帧（约 600 px/帧，22 条都有、位置固定），
  **编码前后完全一致，不是 VP9 的问题**；左右耳交界那条已修（`final-v2.psd` 清掉 2,058 个白像素）。
  远看/300×340 上屏基本看不出来，深色底细看有淡白缝；P69 一起扫。
- **未验（不写「通过」）**：群头像裁剪（只做了主人头像，群头像是另一处入口，没做）；中文 IME 真机（气泡里
  Enter/Shift+Enter/组合键只在离屏跑了事件路径，没在真实输入法候选下敲过）；**Win10 未真机**（本机 Win11）；
  **真实双屏/拔屏未验**（多屏只有纯逻辑 fixture，本机单屏）。另外 A8 桌前 Live2D 仍是可选回退，
  这套原创帧包不依赖它的模型。

### 16.9 验证与回滚

```powershell
$env:PATH = "<本机路径>;" + $env:PATH
node scripts/test-pet-bubble-fit.mjs      # 气泡尺寸链/头顶位置/尾巴/命中
node scripts/test-pet-bubble-follow.mjs   # 跟随/节流/冷却/轮转/自动收
node scripts/test-pet-bubble.mjs          # 卡片内可点、卡片外穿透
node scripts/test-pet-edge-alpha.mjs      # 角色窗四边 alpha=0（100/175%）
node scripts/test-pet-menu.mjs            # 右键双击开关/隐藏原地 toggle
node scripts/test-pet-driver.mjs          # 鲸鱼形态/掩膜/位置记忆
node scripts/test-pet-bake.mjs            # 烘帧工具（合成 fixture + 真 ffmpeg）
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs --scenes=idle --bubble-fit
```

- 回滚：按阶段 `git revert`；设置改 `skin.id`/`skin.backend` 回默认；删/改名 `data/pet/skins|packs/<新id>/` 即回 aboutme；
  不清 `data/pet/chat`、不动记忆。
- 帧包/PSD/工具链的复现与坑：`assets/pet-character/NOTES.md`；本节的实测数字与图在 `_work/P68/R1.md`…`R19*.md`、
  `_work/P68/ui/`。

## 17. P70：中国风夏装 + 混合后端 + 水彩鲸（主人已明确通过 fix9，2026-12-15）

> 这一版换了一套**主人原创**的新形象「GENZAI · 中国风夏装」（`genzai-v4`）：Live2D 负责实时待机/视线/转头/表情/口型，
> 帧包负责走/跑/坐/睡/被摸等离散动作，两者由**混合后端**协调；隐藏形态换成主人画的**水彩小鲸鱼**，旧矢量鲸和旧 P68 形象都保留可回退。
> 第一版验收后主人反馈眼/嘴/尾/呆毛/中国结/盆手与脖子层序，修复轮 **fix6–fix9** 完成；2026-12-15 主人重启桌宠验收 **fix9** 并明确说「通过」。
> 版本仍是 **1.27.0**、本地 annotated tag `v1.27.0` 已打（仅本地，未 push/未发布/未出安装包）。
> 素材来源、许可与重做步骤见 [PET-ASSETS.md](PET-ASSETS.md) 的 P70 节与 `assets/pet-character/v4/NOTES.md`；
> 证据在 `_work/P70/`（`STATUS.md`、`s2/R3.md`、`s3/S3-HANDOFF.md`、`s5/`、`s7/R3.md`、`s8/QA-REPORT.md`、
> `s10/R1–R4.md`、`s12/R1–R3.md`、`s13/R1.md`、`ACCEPT.md`）；版本/门禁/断言数只看 `PROJECT-STATE.md`。

### 17.1 用户看到的变化

- **新形象默认**（仅本机 `data/pet/settings.json` 的 `skin.id=genzai-v4`、`skin.backend=hybrid`；代码默认不硬编码这套，
  新装机器没有运行期素材时仍回到现有可用皮肤）：五头身正面立绘，手臂自然下垂、一手拎铁盆、鳍耳/尾巴/中国结/凉鞋完整。
  **旧 P68 原创小鲸鱼（`genzai-whale`）与 Q 版（`ds-whale-girl`）保留**，页面可切回。
- **修复轮后的最终外观（fix9，主人已明确通过）**：眼睛不再斗鸡眼（短 ID 修复把 moc3 losses 从 91 降到 7）；
  嘴有清晰闭嘴/张嘴两层补丁（原来只有一条淡线）；中国结独立轻摆、尾巴/呆毛有显式拟周期摆动（呆毛幅度到上限）；
  **只有大拇指在盆沿上，其他指节在盆后**，完整手回归；领口叠层压在脖子上（`collar 76 > neck 75 > topwear 70`），
  `handwear-l` 是主人改过的 249px 手部细节；Live2D 待机与帧动作的脖子/领口现在一致（fix9 修了 moc3 里 neck 仍是 60 的问题）。
- **混合后端**（`skin.backend=hybrid`）：待机时显示 Live2D 实时层（呼吸/眨眼/身体微动）；光标在 ta 周围时视线/头跟着转
  （5 个方向，只转头）；微笑等表情、说话口型、物理摆动由 Live2D 参数驱动。走/跑/坐/趴睡/伸懒腰/被摸/被吓/困/庆祝
  等离散动作淡出 Live2D、播放对应的帧包 WebM，播完淡回 Live2D。**帧包 22 条仍然全在**；混合只是少预载、少解码，
  不是砍包。`thinking`（思考）模型没有对应 exp3，逐项回退到帧包 `expr-thinking`；`shocked → surprised`、`blush → shy`。
- **隐藏形态 = 水彩小鲸鱼**：点「隐藏」原地变成主人画的水彩鲸（呼吸、小摆尾、眨眼、被点压扁回弹、双击变回人形、
  位置记忆、系统「减少动画」时停帧），不是旧的矢量鲸；旧矢量鲸完整保留为回退。
- **页面**（技能 → 桌宠 → 形象与动作卡）：显示当前皮肤/后端/脚底；新皮肤有了实际预览图；**皮肤下拉可选本机已装皮肤**
  （新皮肤 / 旧 P68 / Q 版）；后端可选「混合（Live2D 待机 + 帧包动作）」/只逐帧/只 Live2D；运行状态显示当前在哪一层
  （如「运行在 Live2D」），运行诊断卡常显中文原因（≤80 字）+ 问号看细节；回退不改写 `settings.json`。
  **宿主进程/路由/前端是启动时读的代码**：第一版验收时 S8 未重启 DSH，主人后来按 `_work/P70/RESTART.md` 完整重启；
  之后只换模型/资产时重启桌宠即可（fix9 只换 moc3，主人重启桌宠后生效）。
- **旧 P68 回退**：页面切旧皮肤，或把 `data/pet/settings.json` 的 `skin.id` 写回 `genzai-whale`（帧包）/`ds-whale-girl`（Live2D）
  /删掉该字段（默认）；缺新皮肤时自动按 `genzai-whale → aboutme → mesh/占位` 逐级回退，不白屏。
- **没变的**：`PET.md` §16 的气泡/右键菜单/触摸分区/位置记忆/眼睛/减少动画/自主行为等；电脑权限仍不开放。

### 17.2 换皮肤 / 换后端 / 回退

- **代码位置**：`data/pet/skins/genzai-v4/skin.json`（运行期，不进 git）定义 `backends.frame.pack=genzai-v4`、
  `backends.live2d.model3=v4-final.model3.json`、24 条动作映射（沿用旧 `genzai-whale` 的 frame 口径 + 新 Live2D group）、
  6 个表达式语义映射、`hybrid`（directions/mouth/expressions 与逐项 `expressionRoutes`：`thinking`/`think` → frame；
  `align.live2d={scale:1.13,x:0,y:0}`）和 `hit.parts=["head","body","tail","feet"]`。
- **后端取值**：`auto`（帧包优先，旧默认）/`frame`/`live2d`/`hybrid`。混合模式只在 `genzai-v4` 这条链上生效；
  旧皮肤在缺自身皮肤时仍按旧规则（`a1a7235d` 修），不会被新链路改走后端。
- **页面切换**：下拉选已装皮肤；换皮肤/换帧包/换 PSD 要**重启桌宠**；换后端走 `/pet/skin`（热应用，不重启桌宠）。
- **回退链**：`genzai-v4(hybrid → frame → live2d) → genzai-whale(frame) → aboutme → mesh/占位`；任一层缺文件/坏文件/运行中解码失败
  都向下走一层并写中文诊断，避免白屏/卡住/无限重试/第二只宠物；请求的皮肤和设置不被悄悄改写。
- **怎么手动回旧样子**：① 页面皮肤下拉切 `genzai-whale`；② 或改 `settings.json` 的 `skin.id` 后重启桌宠；
  ③ 或把 `data/pet/skins/genzai-v4/` 改名/移走（会走回退链）；④ 隐藏形态强制旧矢量鲸：`data/pet/whale/style.txt` 写 `vector`。

### 17.3 22 条动作与两层的分工（混合模式）

| 层 | 负责 | 具体 |
| --- | --- | --- |
| Live2D 实时层 | 待机与连续状态 | `Idle` 只留真正待机（确定性单条，3 秒循环，带呼吸/眨眼）；5 方向转头（AngleX/Y ±15）；表情（笑脸/眉/脸红等）；口型 `ParamMouthOpenY`；物理 |
| 帧包动作层 | 离散全身动作与兜底 | 10 动作（idle/walk/run/sit/sleep/stretch/pat/scared/sleepy/celebrate）、5 方向、6 表情、1 口型，共 22 条 640×720@24fps VP9+alpha |

- **22 条不变**：与 §16.3 同一套 id/循环/one-shot 语义；`actions.json` 在 `assets/pet-character/v4/tools/s3/actions.json`，
  帧包在运行期 `data/pet/packs/genzai-v4/`（manifest.json 是唯一真相）。
- **触发**：触摸分区/点击/拖拽/主循环相位照旧走帧包动作；表情走语义映射（Live2D 优先，thinking 走帧）；
  说话时口型走 Live2D；系统「减少动画」同时停住两层（帧包停帧、Live2D `dt=0`）。
- **手/盆/腿的限制**（最终如实）：手臂/铁盆只会保守微摆，没有双臂上举；腿/袜/凉鞋是单层，走/跑没有单腿交替；
  方向只转头（不写眼珠）；`thinking` 无 exp3、逐项回帧包。中国结/尾/呆毛在 fix6/fix7 后已有独立曲线，不再只是随身体。
  详见 `assets/pet-character/v4/tools/s3/S3-HANDOFF.md` §7 与 `assets/pet-character/v4/fix/README.md`。
- **moc3 损耗**：第一版 PSD2Live 3.11.0 导出的 `moc3` 有 91 条 losses（84 structure + 7 parameter_grid）；修复轮把长 ID 改短并
  materialize 后最终为 **7 条 losses**（全部 parameter_grid 近似）、params 102、drawables 35、physics 32/41。
  核心 Idle/表情/物理已用生产 `live2d-engine.js` 探针验证（fix9 后 18/18、`smoke --v4` exit 0），
  但仍**不等价于 PSD2Live 内部**，未在 Cubism Editor 打开验证。

### 17.4 脚底与命中

- 帧包：`idle` 首帧 alpha 实测 `feetOffset=330`、`modelHeight=323`（640×720 画幅、300×340 内容区，P68/PET 同口径的含端点算法）；
  Live2D 300×340 掩膜底边 330.7px；混合对齐用 `scale=1.13,x=0,y=0`，第一版实测 `feetDelta=0px`、`heightDelta=0px`；
  fix9 最终复测 `feetDelta=0px`、`heightDelta=1.33px`（模型/帧包掩膜顶部 1px 差，在 ≤4/8 容差内）。
- 命中：`hit.parts` 为 **`tail → head → feet → body`**（首匹配；先按 alpha 掩膜、再用矩形做部位标签，透明处不命中）。
  新增「尾巴」分区（点尾巴有反应）；没有臆造 `face`。真实点击 head→pat、body→poke、feet→feet/tickle、tail→tail 已验。
- 位置记忆/拖拽/越界/气泡锚点沿用 P68/P69 现有链路，未改几何。

### 17.5 稳定底线、内存与贴图取舍

- **运行中失败自动回退**：帧视频解码失败（如 `walk.webm` 坏）→ 当前层内回 Live2D（纯帧皮肤回 idle），再坏走旧 P68 → aboutme →
  mesh/占位；日志/诊断只记事件与错误码（不含敏感内容），页面常显原因（≤80 字）+ 问号详情；不无限重试、不白屏、不泄路径/token。
- **内存**（隔离临时数据 + 真实运行期素材、真 Electron 离屏 10 分钟；**不是真实宿主桌面长驻**）：
  **最终 fix9 数据（S12 R3，fix9 moc3 + fix8 pack）**：可见 10min **344.0MB <400**（t=0，GPU 176.8；30s 后 297.6；
  稳态 292.2–313.9 avg 301.2；末 293.9；CPU 1.2%/1.43%；fps 30.1；无 error）；隐藏 10min **仅 t=0 启动瞬峰 420.9MB >400**
  （GPU 247.1；30s 后 351.0；稳态 346.1–361.8 avg 356.1；末 361.6；CPU 0.8%/1.06%；fps 0；21/21 hidden、hiddenRestored=true；
  无 error），按 A 接受为已知限制；**30s 后稳态均 <400，不宣称“全时段≤400”**。修复后关键回归 **17/17 exit 0**、脚本测试 **32/32 exit 0**；
  测试 Electron 残留 0、运行期 69 文件未变。
  历史对照：第一版 S7 可见 397.7MB/隐藏 301.9MB；修复轮 S12 fix8 2min 363.8MB、10min 可见两次 t=0 峰 404.8/442.7MB
  （30s 后 338–353MB）；S11 隐藏首轮（fix5b 时期）t=0 峰 409.2MB、干净重跑 392.4MB。**t=0 采样发生在启动后不足数百毫秒**
  （GPU 上传 2048 贴图/初始化），不是稳态泄漏；**主人 2026-12-15 选择 A：接受 t=0 启动瞬峰为已知限制**，
  不做延迟 Live2D 启动加载优化。原始数据：`_work/P70/s12/R3.md`、`s12/R1.md` §5、`s11/R1.md`、`s7/R3.md`。
- **贴图取舍**：运行期把三张 4096 贴图副本降为 `texture_00` **2048**、`texture_01/02` **256**（只改运行期 PNG 副本；
  `moc3`/`model3`/UV/动作/帧包/皮肤语义未动；S3 4096 原件在 `_work/P70/s3/live2d-export/`，fix8 4096 完整备份在
  `_work/P70/s12/export-fix8-4096/`、S7 备份在 `_work/P70/s7/backup/genzai-v4-model-4096/`；最终运行期仍 2048/256/256）。
  没有这一步可见态 10 分钟峰值是 641.6MB；降后画质在 DPR2 固定 8 态平均 RGB 差约 1.7/255，脚底/高度差 0。
  **重装/重建模型若从 S3 导出复制会把运行期覆盖回 4096**（内存回到约 642MB）；重跑
  `assets/pet-character/v4/tools/downscale-textures.py` 或拷回 2048/256 副本。回滚 4096：把备份的 3 张 PNG 拷回
  `data/pet/models/genzai-v4/v4-final.4096/`。详见 `assets/pet-character/v4/NOTES.md` §4。
- **隐藏态修复**：`BrowserWindow.hide()` 不一定会停渲染，主进程现在在 hide/show 显式 `setFramePaused`；混合帧层默认暂停、
  用到才加载，隐藏/退后台释放视频源，恢复按需重载；变体预取加了代次防竞态。
- **生成图像**：第一版 0 次；修复轮用 **2 次**（两张嘴补丁源图，见 `assets/pet-character/v4/fix/mouth-patches/`），
  15 次额度剩 13 次；其余修复均为绑定/曲线/层序/像素替换。

### 17.6 已知限制与未验（如实，不写「通过」）

- **最终验收范围**：2026-12-15 主人重启桌宠后验收 fix9 并明确说「通过」（修好「脖子层序有时不对」；选择 A 接受 t=0 启动瞬峰）。
  S9 的 R1–R13 清单（`_work/P70/ACCEPT.md`）保留为历史记录；其中没有逐项书面确认的仍按未验记录，不代勾。
  本地 annotated tag `v1.27.0` 已打（仅本地，未 push/未发布）。
- **修复轮已知限制**：
  - 嘴补丁靠 `ParamMouthOpenY` 0.06–0.10 的 opacity 过渡切换闭嘴/张嘴层，不是口腔几何变形；旧嘴层与唇线 opacity=0。
  - exp3 的 `MouthOpenY` 会被引擎每帧 `pose.mouth` 覆盖（口型走实时层）；`BodyLean`/`Proportion` 在 22 条动作里未使用。
  - `ahoge2` 已到 0.98 上限；`topwear-thumb-v2`（领口）与 `neck`/`topwear` 同父，**随身体/呼吸，不随头独立转**。
  - `handwear-r` 仍包含原大拇指像素，`handwear-r-thumb-v2` 在同位叠加（同为源像素，300px/帧未发现重影）；
    以后改手型或拇指位置需重新核对重叠区。手臂/铁盆只保守微摆、legwear 单层、方向只转头沿用旧边界。
  - 内存：t=0 启动瞬峰按 A 决策接受为已知限制；最终 S12 R3（fix9）可见 **344.0MB <400**、隐藏**仅 t=0 420.9MB >400**，
    30s 后稳态可见 292.2–313.9MB / 隐藏 346.1–361.8MB，均 <400；1 小时待机（可选）未做。
  - 隐藏态最终 R3：21/21 hidden、hiddenRestored=true，30s 后稳态 346.1–361.8MB；此前 S11 隐藏首轮 t=0 409.2MB、重跑 392.4MB。
- **其余未验 / 已知边界**：真实 4K/DPR3、Win10、真实双屏/拔屏、中文 IME、Cubism Editor 与 PSD2Live 内部完全等价
  （最终 7 losses）、贴图 `texture_01/02` 稀有动作逐 drawable 未逐帧审计、真实桌面 10 分钟长驻（soak 是隔离临时数据 +
  真实运行期素材）、真机 DPI 目检等；详见 `docs/SESSION-BRIEF.md` 的「已知未验」。旧 `genzai-whale` 帧包 `--check`
  历史失败（P68 遗留，本版不动旧包）；旧 P68 切回/回退/隐藏隔离 smoke 已验。
- **隔离验证 ≠ 真机**：S8 的行为矩阵、DPI、浅深、回退链是隔离 Electron 离屏 smoke；页面截图是无头页注入态；S12 的 soak 是隔离数据。

### 17.7 验证与回滚

```powershell
$env:PATH = "<DSH 安装目录>\resources\runtime\primary-runtime\dependencies\node\bin;" + $env:PATH
node scripts/test-pet-hybrid.mjs             # 混合协调/路由/回退/对齐契约
node scripts/test-pet-runtime-fallback.mjs   # 运行中失败归一/回退/熔断/去重
node scripts/test-pet-skin.mjs               # 皮肤契约/后端/默认设置/旧规则保留
node scripts/test-pet-driver.mjs             # 鲸鱼（水彩/矢量回退）/形态/位置记忆
node scripts/test-pet-gesture.mjs            # 命中分区（含 genzai-v4 tail/head/feet/body）
node scripts/test-pet-menu.mjs               # 隐藏/鲸鱼素材白名单/页面契约
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs --v4 --out-dir=..\_work\P70\smoke-check
```

- 修复轮复现/校验脚本资产在 `assets/pet-character/v4/fix/`：`fix/README.md`（fix6–fix9 链与不能重 generate 的说明）、
  `fix/fix9/README.md`（脖子 draw order 根因）、`fix/runtime/README.md`（S12 烘焙/安装/校验/回滚）；
  fix9 后的实际快验为 hybrid 300×340 探针 18/18、`smoke --v4` exit 0、模型核对 43 文件 / losses 7 / 贴图无 >2048。
- 证据：`_work/P70/s8/QA-REPORT.md`（资产 20/20、矩阵 26/26、DPI 四档、P69 定向回归、全量 test-audit）、
  `_work/P70/s7/R3.md`（第一版 10 分钟可见/隐藏 soak、贴图对比、hit 重标）、`s10/R1–R4.md`、
  `s12/R1–R3.md`（R3 最终可见/隐藏 soak、17/17 回归、32/32 脚本测试）、`s13/R1.md`、`s14-*`（主人重启后抓屏）；
  验收记录 `_work/P70/ACCEPT.md`、`STATUS.md`。
- 回滚：页面切回旧皮肤/后端；运行期切回 fix8 moc3 用 `_work/P70/backup/pre-s13/model/v4-final.moc3`；回 fix5b 用
  `_work/P70/backup/pre-s12/`；运行期贴图按 §17.5；代码 `git revert` P70 对应提交；不动 `data/pet/chat` 与记忆。
- 发布前/重装前重跑：`--v4 --soak-minutes=10` 可见 + `--soak-hidden`（最终数字见 S12 R3），确认运行期贴图仍是 2048/256；
  全量 `test-audit`、UI 四件、`install.mjs --check`、`release-manifest.mjs --verify-ref HEAD`。这些收口门禁由 lead 统一跑。
- 发布边界：版本仍 **1.27.0**、本地 annotated tag `v1.27.0` 已打（仅本地）、未 push/未发布/未出安装包；
  主人已明确说「通过」。

## 18. P71-S4：8 个夸张表情 + pro 飞行 + 动作链解释器（R14–R17，2026-12-16）

> **G4（开发门）**：pro 侧 8 个夸张表情可用（同名 exp3 + 共用特效层）、pro 飞行动作可播、动作链可跑可打断；
> 纯逻辑 + 接线器 + 宿主/混合引擎测试已过。**闪版 8 个夸张表情的专属美术待 S3 返工**（当前是基础表情 + 共用特效层，接口返回 `degraded:true`）。
> 真实 Electron/桌宠画面上桌验收留到 S13 R51 最终唯一重启；本轮未重启 DSH/桌宠，未改 flash 资产。

### 18.1 8 个夸张表情（语义表）

统一 id（工具/接口/页面都用这一组；中文别名只用于输入归一）：

| id | 中文 | pro（genzai-v4） | 闪版（flash，S3 返工前） | 共用特效层 |
| --- | --- | --- | --- | --- |
| `laugh` | 大笑 | exp3 `laugh` | `expr-smile` + 特效 | 笑泪/笑线/星星 |
| `cry` | 大哭 | exp3 `cry` | `expr-sleepy` + 特效 | 两行泪流/水洼 |
| `rage` | 暴怒 | exp3 `rage` | `expr-angry` + 特效 | 青筋/冒气 |
| `faint` | 吓晕 | exp3 `faint` | `expr-shocked` + 特效 | 转圈/冷汗 |
| `star` | 星星眼 | exp3 `star`（旧 `star→smile` 升级） | `expr-smile` + 特效 | 闪星 |
| `aggrieved` | 委屈巴巴 | exp3 `aggrieved` | `expr-sleepy` + 特效 | 含泪眼/发抖线/阴沉线 |
| `speechless` | 无语 | exp3 `speechless` | `expr-thinking` + 特效 | 黑线 + … |
| `soul` | 灵魂出窍 | exp3 `soul` | `expr-sleepy` + 特效 | 头顶小幽灵 |

- 旧 8 语义（`normal/closed/open/blush/sweat/star/question/dots`）全部保留；`star` 是唯一与夸张 8 重叠的 id，旧调用自动升级为「星星眼」。
- pro 源：`assets/pet-character/v4/s4/expressions/`（生成器 `assets/pet-character/v4/tools/s4/build_s4.mjs`）；
  运行期：`data/pet/models/genzai-v4/` + `skins/genzai-v4/skin.json`（不进 git）。
- 共用特效层：`pet-app/src/renderer/expression-fx.js`（程序化 Canvas，画在 `#emote` 上，无图片素材/AI 0 次）。
  与既有矢量表情层并存（既有层先清屏画脸红/问号/省略号，特效层随后叠加）；`prefers-reduced-motion` 时静止不动，到秒自动淡出，普通动作/待机收起。

### 18.2 触发与口型优先级

- 主循环：`home_pet(action="expression", expression="laugh", seconds=4)`；`seconds` 2–15（默认 4）。
  中文别名（`大笑/大哭/暴怒/吓晕/星星眼/委屈/无语/灵魂出窍`）也可，宿主会归一成英文 id；工具 schema 枚举只用英文 id。
- 页面/手机等走 `POST /pet-api/expression`（body `{expression,seconds}`），与主循环同一个 `homePet` 闸门/冷却（5 秒）/审计。
- 返回含 `backend / mode / degraded / expression / fx`；失败 code：
  `PET_EXPRESSION`（未知 id）、`PET_EXPRESSION_UNSUPPORTED`（当前皮肤无映射，带 hint）、
  `PET_EXPRESSION_BUSY`（帧包正在播显式动作，不抢）、`PET_ACTION_COOLDOWN`（5 秒冷却）。
  旧帧包（无映射）的 `star/blush` 仍明确 unsupported，不静默闪一帧；闪版有真实帧包映射时 `blush` 等旧语义可直接用。
- **口型优先级**：`ParamMouthOpenY` 始终由 `live2d-engine` 的 `applyParameters` 在 motion/expression 之后每帧写入
  （气泡说话时的开合由它覆盖）；8 个新 exp3 **只写嘴型形状**（`ParamMouthForm`/嘴角/眉/眼/脸红/阴沉等），**不写 `ParamMouthOpenY`**。
  所以：说话开合永远优先；表情仍控制嘴形与眼眉，不被口型改写；门禁（`scripts/test-pet-s4.mjs`）逐文件断言 8 个 exp3 不含 `ParamMouthOpenY`。
- `skin.hybrid.expressionRoutes` 支持的键已扩到新夸张 id（逐项回落/关闭）；pro 的 `expressions` 用同名映射。

### 18.3 pro 飞行

- `v4-final.model3.json` 新增 Motion 组：`fly`（one-shot，4.0 秒，起飞→悬浮→落地）与
  `fly-hover`（loop，2.0 秒，悬停）；既有 Idle/动作/表情组与顺序不变；moc3/physics3/贴图未改。
- 只驱动物理输入（头/身角度、呼吸、`ParamWind*` 7 个微风输入）与表情；不写 `ParamArmLSwing/RSwing`、`ParamRibbonSway` 等物理输出，
  尾/呆毛/中国结/流苏/飘带/手臂由 S2 的物理链随动（不抢写）。
- 触发：`home_pet(act|pose, motion="fly"|"fly-hover", seconds=…)`（seconds 1–15）；或动作链 `chain:pro-fly-hover`。
  `genzai-v4` 皮肤 `actions.fly/fly-hover` 只映射 Live2D，`hybrid.actions` 路由到 `live2d`。
- 真正的 2D 窗口飞行位移/升降/落点由 **S5 R21** 接（本阶段只做动作/语义/接口）；飞行链的 `move.mode="fly"` 在 S4 只播动作，
  若某步要求 `positionReached` 则明确失败（不假装飞到了）。

### 18.4 动作链（解释器 + 接线 + 宿主）

- 契约：S3 `assets/pet-character/flash/rig/chains.json`（schema 1；字段 `id/action/move/until/timeoutMs/ifCancelled/interruptible/returnTo/form`）。
  内置目录：`pet-app/src/chain-core.js`（S3 两条 flash 链逐字段一致 + 一条 pro 演示链 `pro-fly-hover`）；运行期可用
  `data/pet/chains.json` 或 `data/pet/packs/flash/chains.json` 覆盖（同一校验器，坏文件回退内置并记日志）。
- 触发：`home_pet(action="pose", motion="chain:<id>")`（宿主 `PET_MOTIONS` 含 `chain:desk-corner-rice / chain:wake-greet-sit / chain:pro-fly-hover`，
  转成 `kind="chain"` 指令）；或 `POST /pet-api/pose` 的同名 motion。链指令 5 秒冷却、不占说话额度、受安静/专注/全屏/工作/隐藏闸门约束。
- 执行：`main.js`（定时器/互锁/移动窗口）→ `chain-runner.js`（接线器）→ `chain-core.js`（纯解释器）。
  步骤动作走 **`pet:scene = "action:<动作 id>"` 直接动作通道**（`character.js` 按形态分发：帧包=setAction(id)、混合=皮肤映射或帧包 clip、Live2D=playAction），
  不走 `walk` 的窗口移动观感映射；`walk/run` 的 `move.to.anchor` 用现有任务栏移动（S4 只解析当前屏工作区左/右角 x）；`fly` 不位移。
  `actionEnd` 由帧包 one-shot 的 `frame-report.ended` 递增判定（闪版/frame）；pro 链当前用 `elapsedMs`（Live2D 的 actionEnd 未接）。
- 打断（S3 `interruptOn` 同口径）：拖拽 `user-drag`、菜单 `menu-open`、全屏 `fullscreen`、锁屏 `lock-screen`、专注 `focus-mode`、
  形态变化/鲸鱼 `form-change`、新主循环指令 `override`、quiet/任务撤销 `task-cancel`、超时 `timeout`；
  打断即 `abort-chain`（停动作/停移动、回宿主相位或 idle）；`interruptible=false` 的链/步骤只接受硬打断；
  链串行（同一时间一条，重复触发 `PET_CHAIN_BUSY`）。链运行期间自主行为让位、宿主相位延后到链结束由 `endSceneOverride` 交还。
- 错误码：`PET_CHAIN_BUSY` / `PET_CHAIN_UNKNOWN` / `PET_CHAIN_FORM_MISMATCH` / `PET_CHAIN_ACTION_UNAVAILABLE` /
  `PET_CHAIN_BLOCKED` / `PET_CHAIN_TIMEOUT` / `PET_CHAIN_STEP_TIMEOUT` / `PET_CHAIN_INTERRUPTED` / `PET_CHAIN_LOCKED`，均带 hint；
  不支持的形态/动作在**启动前**逐项校验失败，不跑到一半才炸。
- 交接：**S5** 接自动换形与 2D 飞行位移/落点（`chainRunner` 的 `onMove` 注入点、`chain-form` 判定、`form-change` 打断已留好）；
  **S3** 返工后若改链名/动作 id，改 `chain-core.js` 单源（宿主 `POSE_MOTIONS` 由 `chainMotionIds()` 派生）；若给 flash 加专属 8 表情，
  在 manifest/skin 加同名映射即可自动取代基础表情兜底（`degraded` 随显式映射消失需按 S13 口径调整）。

### 18.5 验证 / 证据 / 回滚

```powershell
node scripts/test-pet-s4.mjs            # S4 真 gate：exp3/motion 源、解释器、接线器、特效层、宿主路由、混合引擎、源码接线
node assets/pet-character/v4/tools/s4/build_s4.mjs --check  # 源/运行期模型皮肤一致
node scripts/test-pet-flash.mjs         # S3 flash 源/manifest/skin 契约（未改 flash 资产）
```

- 证据：`_work/P71/s4/`（`REPORT.md`、`R14.md`–`R17.md`、`STATUS.md`、`DRAFT-*`）、`_work/P71/backup/pre-s4/`（改前运行期备份）。
- 运行期来源：全部由 `build_s4.mjs` 基于现有 genzai-v4 参数程序化生成（AI 生图/视频 0 次；无第三方素材/代码）。
- 回滚：运行期用 `_work/P71/backup/pre-s4/models-genzai-v4` / `skins-genzai-v4/skin.json` 恢复；仓库改动用 `git revert` 对应提交
  （删除新增的 `assets/pet-character/v4/s4/`、生成器、`chain-core/runner`、`expression-catalog/fx`、测试及对应代码接线）。
- 未验/已知限制：真实 Electron 画面（8 表情特效的视觉位置/大小、pro 飞行观感、链的实际窗口移动与打断）尚未上桌验证（留 S13 R51）；
  闪版 8 夸张美术待 S3；pro 链 `actionEnd` 未接；运行时覆盖链文件新增 id 仍需同步宿主 `POSE_MOTIONS`；宿主 `home_pet status` 暂不回报链进度。

## 19. P71-S6：现有情绪/情感接入 + 互动交给 ta + 主动关心 + 记得你们的事（R23–R26，2026-12-16）

> **G6（开发门）**：桌面宠物的心情/表情/反应由现有 inner-state 只读驱动；摸/戳/拽尾/抱抱/连点/滚轮在批处理后
> 进主循环收件箱，由角色自己决定要不要改情绪/情感；主动关心（久坐/喝水/护眼/催睡）在默认设置下能出现但守闸门；
> 「记得你们的事」只引用真实记忆、无记忆不编、可关；新增 `scripts/test-pet-s6.mjs` 覆盖。
> 真实 Electron 观感 / 主循环真机链路留 S13 R51 最终唯一重启；本轮未重启 DSH/桌宠，AI 生图 0 次。

### 19.1 情绪/情感：只读现有 inner-state，不另造

- **唯一真源仍是既有系统**：`src/inner-state.js` 的 4 情绪（快乐/愤怒/悲伤/恐惧，0–1000）+ 8 情感（正义/愧疚/羞耻/爱国/共情/诚实/热爱/好奇，-10~+10），
  宿主服务 `lib/inner-state.js#createInnerStateService`。**数值/趋势只由角色自己用 `home_inner_state` 更新**；桌宠/页面/主人侧不写、不调 `set-emotion`/`set-feeling`、不另造好感度。
- **读取**：宿主 `lib/index.js` 给桌宠大脑注入 `getInnerSnapshot()`（`readCurrentCharacter()` 取 `fleet.foregroundId` 真源 → `innerStateService.snapshot(id)`）；
  `lib/pet-brain.js` 每 5 秒刷新一次（失败/无数据/换角色回落平静，只记一次日志）；`lib/pet-inner.js` 纯逻辑派生。
- **七档带**（沿用 `极低/低/较低/一般/较高/高/超级高`）：情绪下标 ≥5（高/超级高）算高、=6 用更强表情；情感下标 ≥4（较高）算高。
  阈值在 `INNER_MOOD_DEFAULTS`（`highBand/topBand/feelingHighBand/feelingLowBand`），可传 `config` 覆盖、有单测。
- **映射**（优先级 愤怒 > 恐惧 > 悲伤 > 快乐 > 亲近/好奇 > 平静；全是现有表情，不新增表情系统）：

| 内心状态（七档） | 心情 | 表情（S4 8 夸张 + 旧语义） | 动作提示 | 反应倾向（白名单） | 开口倾向 |
| --- | --- | --- | --- | --- | --- |
| 愤怒 高/超级高 | angry | `rage` | angry | 摸/戳/挠/拽尾/抱抱 → angry | 少主动搭话（less=不闲聊，健康关心仍可） |
| 恐惧 高 / 超级高 | fearful | `sweat` / `faint` | scared | 摸/戳/挠/拽尾/抱抱 → startle | less |
| 悲伤 高 / 超级高 | sad | `aggrieved` / `cry` | — | 不改写（容易蔫） | normal |
| 快乐 高/超级高 | happy | `laugh` | happy | 摸/戳/挠/拽尾 → happy | more |
| 热爱 高（+好奇高→`star`） | affectionate | `blush` / `star` | shy | 摸/戳/抱抱 → shy | more |
| 好奇 高 | curious | `question` | — | — | more；approach=closer |
| 其余/无数据 | calm | — | — | — | normal |

- 情绪自动表情：只有心情变化、相位 idle/waiting/done、`allowed=true`、没有待执行指令时，每 10 分钟最多下发一次
  `home_pet(expression)` 指令（走既有 expression 通道/冷却；不支持当前皮肤时记一次失败、30 分钟后再试，不刷审计）。
  `autonomy.innerMood=false` 时只清行为提示（表情/反应/开口倾向），页面仍能看到只读心情标签。
- **桌宠状态**：`computePetState` 的 `inner` 输入真正进入状态；`publicPetState().inner` 是紧凑只读摘要
  （`available/mood/expression/talkBias/approach/reactions/labels/planDueSoon/signature`，**不带情绪数值**）；
  `pet-api` 只收白名单字段、`/state` 下发给桌宠；`petStateNeedsPush` 按签名推变化。
- **桌宠侧反应**：`pet-app/src/main.js` 只把 `/state` 的 `petState.inner` 脱敏成 `{mood,reactions}` 经 `pet:mood`/`pet:config.innerMood`
  下发；`character.js` 用 `gesture.js#applyReactionMood` 改写白名单反应（如愤怒高时摸头→angry、恐惧高时→startle）；目标被用户关掉或非白名单则保持原反应。
  桌宠拿不到 token/数值；`prefers-reduced-motion` 等既有规则不变。
- **回退**：`getInnerSnapshot` 抛错/返回 `ok:false`/无角色 → `inner.available=false`、平静、无表情；换角色下一轮刷新即换快照；
  测试用 `test-pet-s6` 覆盖坏数据/越界/缺数据/抛错。

### 19.2 互动事件：交给 ta 自己，不直接写

- `/pet-api/action`（手势 reaction：摸头/戳/挠痒/拽尾/抱抱/连点/滚轮/被吓/右键/点击/拖拽/被抓包）现在走 `brain.noteInteraction`：
  **只记动作名与次数**（payload 里的正文/region 一律不进事件），`asking` 短时相位仍保留；`revoke/menu/未知` 不入队。
- 批处理（`lib/pet-companion.js#createInteractionBatcher`）：最后一次互动后静置 **60 秒**才汇总（连摸/连戳只算一批）；
  两批至少间隔 **10 分钟**、每小时最多 **3 批**；主循环没在跑就留在内存等，换角色旧互动丢弃，超过 6 小时的旧批丢弃；
  写收件箱失败 60 秒后再试（不丢、不每 2 秒刷）。
- 投递：`appendConsoleMessage()` 写现有 `<角色>/subsystems/console-inbox.json`（不是新通道/不新会话/不调模型），
  主循环 `home_subsystem(wait)` 以既有 `event:"console"` 取走；事件文字形如
  `【桌宠互动】刚才：摸头×3、戳了戳×1。这是桌面上的动作，不是主人在说话；不用回话，想记的话你自己用 home_inner_state 决定要不要更新情绪/情感。`
  主循环可自愿用 `home_inner_state` 改情绪/情感，也可以不动；**桌宠/宿主从不直接写 `inner-state.json`**（测试用哨兵文件验证未变）。
- 审计只有 `{at,action:"interaction",result:"queued"}`，不含正文/号码；页面「自主状态」显示待汇总/已投批数。

### 19.3 主动关心（久坐/喝水/护眼/深夜催睡）

- 沿用既有 `talk.proactive`、`autonomy.*`、安静/专注/全屏/工作/画画/忙/离开（键鼠空闲 ≥5 分钟）闸门与频率：
  **≥20 分钟、≤3 次/小时**（与主动闲聊共用额度；`nextCareDueAt` 让闲聊在关心前 20 分钟内让位，避免额度被闲聊占满）。
- 默认值（`lib/pet-companion.js#COMPANION_DEFAULTS`）：久坐 50 分钟（2 小时重复，P67 不变）、**喝水 90 分钟**、**护眼 60 分钟**
  （同类 1 小时后可再提醒）、**催睡**：安静时段开始前 60 分钟内（默认 22:00–23:00）或安静时段关闭时的 23:00–06:00，一天一次。
  安静时段内永远不催睡（沿用 quiet）；键鼠离开/专注/全屏/工作/画画/忙不主动。
- 文案全是 `pet-lines.js` 模板（`autonomy.drink/eyes/lateNight/sit/...`），**不调用模型**、不增加 LLM 花费；可改 `data/pet/lines.json`。
- 开关（`data/pet/settings.json` 的 `autonomy`，缺省/旧设置按默认开，可单独关）：
  `drinkReminder`、`eyeReminder`、`lateNightReminder`、`rememberMoments`、`innerMood`；原 `sitReminder/morningGreeting/desktopSensing/enabled` 不变。
  **默认值改动**：`talk.proactive` 从 `false` 改为 `true`（依据 P71 第 24 题主人选「A 比现在主动一点、懂分寸」；仍守全部闸门，
  页面「安静/主动」与菜单「主动开口」可关；本机现有 settings 已为 true，不改用户值）。
- **烦闷时**（内心愤怒/恐惧高）：少主动闲聊、不翻旧事，但健康关心不受 mood 抑制；状态里 `talkBias=less`。

### 19.4 记得你们的事（真实记忆，不编造）

- 候选只在 `pet-chat#memoryCandidates()` 里从**真源**读：桌宠聊天历史（`data/pet/chat/history-<角色>.json` 的主人发言）
  + 四层记忆里 **`key='pet'` 可见**的短时/长时/关键（沿用现有 scope 与 `canSeeScope`，不扩大隐私边界）；`characterHome` 关了就不读四层记忆。
- 每条候选过现有隐私规则 `src/privacy.js#scanText`（手机号/证件/密钥/私密话题等不念）、太短/纯问答不选、提过的 id 不再重复。
- 时机：久未互动（≥2 小时）、情绪低落（悲伤/恐惧高）、约定临近（进行中规划 dueAt/alarmAt 24 小时内）三者之一；
  仍需主动开口闸门 + 距上次「记得事」≥3 小时 + 每天最多 2 次。**没有任何真实候选就什么都不说**（不降级成编造句）。
- 文案：`autonomy.remember` 模板 + `{memory}`（只填 28 字内真实片段）；`autonomy.rememberMoments=false` 可关。
- 隐私：不读桌面标题（与 `showTitle` 无关）、不把别角色/别平台私有记忆串进来；状态卡只显示次数/最近时间，不显示记忆正文。

### 19.5 设置 / 页面 / 菜单

- 新键在 `lib/pet-config.js` 的 `DEFAULT_PET_SETTINGS` 与归一（旧字段兼容，缺字段按默认，不迁移、不改用户现有值）；
  页面「技能 → 桌宠 → 表演与互动 · 主循环与自主」新增：喝水/护眼/催睡、记得你们的事、按心情表现开关，显示只读「内心：…（七档文案）」与互动汇总；
  菜单设置面板新增「主动关心/记得你们的事/按心情表现」三个开关（与页面同源）。
- **节奏（`companion` 段，分钟；默认值也在 `DEFAULT_PET_SETTINGS`）**：`drinkAfterMinutes=90`、`eyeAfterMinutes=60`、`careRepeatMinutes=60`、
  `lateNightBeforeMinutes=60`、`rememberIdleMinutes=120`、`rememberMinGapMinutes=180`、`rememberMaxPerDay=2`、`moodMinGapMinutes=10`、`moodRetryMinutes=30`；
  页面/菜单只读展示当前节奏，可在 `data/pet/settings.json` 的 `companion` 段调整（归一夹紧）；无论怎么调仍受 ≥20 分钟、≤3 次/小时硬限。
- `lib/client.js` 由 `build-client` 重生；`test-pet-s6` 钉页面/菜单/配置契约。

### 19.6 验证 / 证据 / 回滚 / 未验

```powershell
node scripts/test-pet-s6.mjs          # 本阶段真 gate（映射/状态/互动/关心/记得/隐私/契约）
node scripts/test-pet-state.mjs && node scripts/test-pet-brain.mjs && node scripts/test-pet-mind.mjs && node scripts/test-pet-lines.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-pet-api.mjs
node scripts/test-pet-s4.mjs && node scripts/test-pet-s5.mjs && node scripts/test-pet-flash.mjs
node scripts/test-mcp-servers-stdio.mjs && node scripts/test-mcp-tool-naming.mjs
node plugins/dsh-genzai-sim-agi/scripts/build-client.mjs && node plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-client-scope.mjs && node plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs
```

- 证据：`_work/P71/s6/`（`STATUS.md`、`REPORT.md`、`R23.md`–`R26.md`、`DRAFT-CHANGELOG.md`、`work/**`）；改前备份 `_work/P71/backup/pre-s6/`。
- 回滚：`git revert` 本阶段提交（新增 `lib/pet-inner.js`/`lib/pet-companion.js`/`test-pet-s6.mjs` 删除；恢复 `pet-brain/pet-state/pet-lines/pet-chat/pet-config/pet-api/index/16p-pet`、
  `pet-app` 的 `main.js/preload.cjs/character.js/gesture.js/menu.js` 与生成物 `lib/client.js`/`build.manifest.json`）；运行期未改 settings/模型/flash/聊天，无需数据迁移。
- 未验：真实 Electron 观感（自动心情表情的时机/特效、反应改写手感、关心气泡频率）与主循环真机拿到 `event:"console"` 后是否按建议自愿调用
  `home_inner_state`，均在 S13 R51 最终唯一重启后验收；本阶段未重启 DSH/桌宠、未跑完整 Electron smoke（S12/S13 适配后跑）。
- 已知边界：心情/关心节奏在内存（重启归零）；`rememberMentioned` 去重也是内存（重启可能再提同一条）；
  心情自动表情依赖当前皮肤支持对应表情（旧帧包不支持时静默跳过）；「久未互动」以桌宠聊天 `lastUserAt/lastAssistantAt` + 最近互动时间估算。

### 19.7 给 S7/S9 的接口（交接）

- 只读心情：`brain.innerSnapshot()` / `stateForPage().inner`（`mood/expression/talkBias/approach/reactions/planDueSoon`）；`autonomy.innerMood` 开关。
  S7 自主生活可直接用 `approach === 'closer'` 做「更愿凑近」；心情差（`talkBias==='less'`）时别做打扰型自主行为。
- 互动：`brain.noteInteraction(action,payload)`（/pet-api/action 已接）→ `console-inbox` 事件；S9 如果也要投事件，可复用
  `lib/pet-companion.js#createInteractionBatcher` 的格式，但**别再新造通道**；主循环侧仍只消费 console 事件。
- 关心/记得：`stateForPage().autonomy.{lastDrinkAt,lastEyeAt,lateNightDay,lastRememberAt,rememberCount}`、
  `stateForPage().interactions`；`lib/pet-companion.js` 的 `COMPANION_DEFAULTS/INTERACTION_LIMITS` 是唯一节奏常量。
- 设置键：`autonomy.{drinkReminder,eyeReminder,lateNightReminder,rememberMoments,innerMood}`（默认 true）；`talk.proactive` 默认已为 true。

## 20. P71-S7：看窗口好奇/装睡 + 自主生活（flash 链）+ 离开/回来（R27–R30，2026-12-16）

> **G7（开发门）**：同一应用稳定使用 → 好奇 → 被主人发现 → 装睡 → 回待机，全程只看应用/进程名、不读内容/标题；
> 空闲/离开时改用 S3/S4 既有动作与 flash 动作链自己找事（复杂链按 S5 自动换形、结束回 pro）；
> 离开时低频、不主动叫人，回来按 S6 主动开口额度用**真实 ack 过的动作**讲一句；与 S6 关心/记得事/闲聊互相让位；
> 新开关/节奏进设置、状态、页面、菜单，可关；新增 `scripts/test-pet-s7.mjs` 覆盖。
> 真实 Electron 观感 / 真机好奇与离开回来留 S13 R51 最终唯一重启；本轮未重启 DSH/桌宠，AI 生图 0 次。

### 20.1 看窗口好奇 → 被发现 → 装睡（R27）

- **纯逻辑**：`plugins/dsh-genzai-sim-agi/lib/pet-autonomy.js#stepCuriosityState`（阶段 `idle/watching/curious/sleeping`），
  宿主 `lib/pet-brain.js#maybeCuriosity` 每 2 秒 tick 调一次（**不新增轮询、不新增全局钩子**）。
- **看什么**：只读现有 `petDesktop.stateForPage().last` 的**应用（进程）名**和 `changedAt`；`stateForPage()` 不返回标题；
  brain 的 `curiosityView` 也只有 `{phase, app, since, appSince, lastTriggerAt, lastCaughtAt, count, lastEvent, lastReason}`。
  **标题从不进入状态/事件/日志**（`showTitle` 开也不读）；不截图、不读窗口内容、不读键盘/剪贴板、不新增采样。
- **状态机**（默认节奏：`settings.curiosity`，缺省 8 分/40 分/1 分/12 秒）：
  1. 同一应用连续稳定（`appChangedAt` 不早于本次观察）≥ **8 分钟** → `curious`；视觉 = 既有 `home_pet(expression=question)`（`source=autonomy`；pro 问号 / flash 思考脸）。
  2. **被发现**：`menuReport.cursorNear`（桌宠 10 秒诊断里按光标到角色窗距离 ≤80px 算的布尔，测试模式不读真实光标）/
     最近 60 秒内 `/pet-api/action` 的点击/互动/摸头等（`lastUserSignalAt`）/ 切窗（`last.changedAt` 变了）→ `sleeping`；
     视觉 = 既有 `home_pet(pose motion=sleep, seconds=12)`（`source=autonomy`）。
  3. 装睡 12 秒（`pretendSleepMs`）→ `wake` 回 `watching`，需要重新观察满 8 分钟；`curious` 超过 1 分钟没人理 → `timeout` 回 `watching`。
  4. **冷却**：距上次好奇触发 ≥40 分钟才可再次好奇；同一应用/同一轮状态不重复刷。
- **全部闸门**（任一命中 → `cancelled` 回 idle 并清空观察进度，解除后重新计时）：`autonomy.enabled=false`、`autonomy.curious=false`、
  安静时段/刚被 `quiet`、专注、全屏、锁屏、工作/画画运行、主循环忙（`main.turnActive`）、相位不是空闲/等待（正好奇/装睡时的 `asking` 例外——那是被主人发现）、
  桌宠没运行/诊断停止上报、菜单打开、拖拽中、动作链/飞行中、隐藏、离开（键鼠空闲 ≥5 分钟）、刚自己找过事（10 分钟内）、刚主动开口（10 分钟内）、
  已有不是 ta 自己的待执行指令。**不触发 LLM 闲聊、不调 pet-chat、不写盘**；不占说话额度（expression 走现有 5 秒冷却）。
- **回退**：当前后端不支持 `question` 时 `home_pet` 返回 `PET_EXPRESSION_UNSUPPORTED`，只记一次日志、等冷却后再试，不假装支持；
  `describe` 的 `blocked` 原因进 `stateForPage().curiosity.lastReason`/`life.lastSkip`，页面只读显示。

### 20.2 自主生活（R28，R29）

- **触发**：`lib/pet-brain.js#maybeAutonomyLife`，相位 `idle/waiting`，且**键鼠空闲 ≥60 秒（主人停手）或离开 ≥5 分钟**；
  主人正在用电脑（`idleMs < idleTriggerMs`）时绝不自己找事。
- **闸门**：自主/生活开关、安静/被 quiet、专注、全屏、锁屏、工作/画画运行、主循环忙（S9 电脑任务在主循环回合内，共用 `turnActive`/相位闸门）、
  桌宠没运行/诊断停止、菜单打开、拖拽中、动作链/飞行中、隐藏、好奇/装睡中、刚主动开口 10 分钟内、**健康关心 20 分钟内要到点**、
  指令槽被占。另：`form=whale` 时不做；`flash` 不可用时不会选需要 flash 的链/动作；动作 id 只来自 S3/S4 既有目录，**不改链格式、不新增 flash 资产**。
- **动作目录**（`pet-autonomy.js#LIFE_ACTIONS`，权重 + 避开上一件）：
  `desk-corner-rice`（flash 链，走→飞→落→端盆→吃白饭→idle；结束 `returnTo=pro`）、
  `wake-greet-sit`（flash 链，起身→挥手→被摸→打盹；只在主人停手时）、`pro-fly-hover`（pro 链，飞→悬停→idle）、
  单动作 `fly-hover`/`sleep`/`wave`（pro/flash 都有）与 `eat-rice`（仅当前形态 flash 且 flash 可用）；离开时只挑 `away=true` 的安静动作（不选挥手/打招呼）。
- **执行**：一律走既有 `home_pet(pose motion=chain:<id> 或单动作, source=autonomy)` → 现有 `pose/chain` 指令通道；pet-app 按 S5 规则自动切 flash、链结束回 pro、
  被拖拽/菜单/全屏/专注/锁屏/任务撤销/新指令打断时照既有互锁收尾（`chain-core`/`chain-runner` 未改）。
- **额度/让位**：`life` 节奏（缺省 20 分钟最少间隔、2 次/小时、每天 6 次、离开 45 分钟才第一次且之后 45 分钟一次、离开 1 次/小时、离开后每小时上限）；
  主动开口后 10 分钟内不找事（`life.quietAfterMs`）；找事后 10 分钟内普通主动开口让位（`proactiveGate` 返回 `life`；健康关心不受限）；
  `nextCareDueAt` 20 分钟内到点的生活动作让位；好奇/装睡时不找事，生活动作待回执/刚做完时不好奇。
- **记录**：只在内存记 `lastAt/lastAction/lastKey/count/countToday/hits` 与待回执指令；**不新建表/不写持久状态**，重启归零。
  `stateForPage().life` 给页面只读展示 `phase(idle/active/away)/lastAction/lastSkip/count...`。

### 20.3 离开 / 回来（Q24）

- **离开**沿用既有口径：`menuReport.idleMs ≥ 5 分钟`（与 S6 主动开口的离开闸门一致）；离开期间：不自言自语（生活动作全静音）、
  生活动作只在离开满 45 分钟后低频出现、每小时最多 1 次。
- **回来**（`idleMs` 回到活跃）时有**真实做过**的动作才挂起「回来再讲」（离开期间在 `ackDirective` 里 **ack 成功**的 `source=autonomy` 动作，
  只留最近 8 条在内存；ack 失败/被新指令顶掉的**不算**，不编造）；最多提最近 2 件（`summarizeLifeForReturn`，≤30 字），
  走 `speakProactive` → `home_pet(say, source=autonomy)` 的 **S6 主动开口额度/闸门**（`talk.proactive`、≥20 分钟、≤3 次/小时、安静/专注/全屏/工作/忙/离开）；
  模板 `pet-lines.js#autonomy.lifeReturn`（`{what}` 只做文本替换，≤30 字）；没内容就不讲（`pendingReturn` 清空，`lastNarratedAt=0`）。
  离开时未讲完的话不跨次保留；超过 15 分钟（`returnTtlMinutes`）或遇到关开关/安静/离开等永久闸门就作废。
- **不新建持久记忆库**：`data/pet/` 不新增文件（只有既有审计 `audit.jsonl` 的 `{at,action,result}`），重启归零。

### 20.4 设置 / 状态 / 页面 / 菜单

- 新开关（`lib/pet-config.js`，缺省 true、只认显式 false、旧 settings 自动按默认补齐，**不写用户现有值**）：
  `autonomy.curious`（看窗口好奇/装睡）、`autonomy.life`（空闲/离开时自己找事做）。
- 新节奏段（分钟/秒/次数，归一夹紧；页面/菜单只读展示，可在 `data/pet/settings.json` 改）：
  `curiosity { observeMinutes:8, cooldownMinutes:40, maxMinutes:1, pretendSleepSeconds:12 }`；
  `life { idleTriggerSeconds:60, minGapMinutes:20, awayMinGapMinutes:45, perHour:2, awayPerHour:1, maxPerDay:6, quietAfterMinutes:10, returnTtlMinutes:15 }`。
  无论怎么调都仍受硬闸门（安静/专注/全屏/工作/忙/离开/飞行/拖拽/菜单/指令槽/相卫让位）约束；离开判定固定 5 分钟（同 S6）。
- 状态：`pet-state.js#normalizeAutonomyState` 白名单 `{curious, life}`（未知回 idle）进入 `computePetState`/`publicPetState`，
  `petStateNeedsPush` 按它推变化；`pet-api.js#setPetState` 只收白名单；`/pet-api/state` 的 `petState.autonomy` 下发。
  brain `stateForPage()` 追加 `autonomy.{curious, life}` 开关、`curiosity`、`life` 只读视图；`/pet/status`（含 brain 全量）自动带上。
- 桌宠信号：`pet-app/src/main.js` 的 10 秒诊断新增 `cursorNear`（光标离角色窗 ≤80px，测试模式不读光标）、`dragging`、`chain`/`chainActive`、`flying`、`visible`；
  `pet-api.js#setMenuReport` 只收布尔/链 id 白名单；`/state` 的 `petState.autonomy` 在 pet-app 脱敏后随菜单只读显示（`autonomyState`），
  `applyAutonomyFromState`/`sanitizeAutonomyState` 只认白名单相位，不含应用名/标题。
- 页面「技能 → 桌宠 → 主循环与自主」：新增「桌面自主」开关「看窗口好奇/装睡」「自己找事做（空闲/离开）」与只读状态/节奏行；
  菜单「安静与主动」新增「看窗口好奇」「自己找事做」两个开关 + 节奏/当前相位只读提示（与页面同源 `autonomy.*`）。
  `lib/client.js`/`src-ui/build.manifest.json` 由 `build-client` 重生。
- **不新增 `home_pet` 动作 / 不新增工具名 / 不改 MCP schema**（S7 当时仍 15 个动作；P71-S9 后为 16 个：加 `computer`，仍不新增工具名/不改代际）；复用 `expression`/`pose`(含 `chain:<id>`) 既有指令。

### 20.5 隐私 / 性能 / 降级

- 隐私：只把**应用/进程名**留在内存与 `stateForPage().curiosity.app`（页面可见的应用名，符合 R27「只事件类型/应用名可留内存」）；
  标题、正文、窗口内容、键盘、剪贴板、截图一律不读不进日志；审计只有 `{at,action,result}`；测试用哨兵标题验证状态/审计/指令都不含标题。
  好奇/生活不调模型（`pet-chat` 零调用），不写 `inner-state.json`/设置/聊天/记忆。
- 性能：没有新增定时器/轮询——好奇/生活在既有 2 秒 `brain.tick` 里各做一次 O(1) 内存判断 + 读一次现有 `stateForPage()`/`menuReport()`；
  pet-app 在既有 10 秒诊断里做一次 `Math.hypot`；无新增 IPC/HTTP/磁盘写。新增内存只有好奇/生活小状态对象与离开期间 ≤8 条动作短语（重启归零）。
- 降级：flash 缺失/链被拒/回执失败 → 不选/不计/下一个间隔再试；后续皮肤不支持 `question` → 跳过；没有 `menuReport`（旧桌宠）→ 把 idleMs 当未知，不自己找事，好奇观察不到应用则不触发；whale/隐藏/全屏一律不动。

### 20.6 验证 / 证据 / 回滚 / 未验 / 交接

```powershell
node scripts/test-pet-s7.mjs           # 本阶段真 gate：状态机/接线/闸门/互锁/离开回来/隐私/状态/契约/文档
node scripts/test-pet-state.mjs && node scripts/test-pet-brain.mjs && node scripts/test-pet-mind.mjs && node scripts/test-pet-s6.mjs
node scripts/test-pet-s4.mjs && node scripts/test-pet-s5.mjs && node scripts/test-pet-flash.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-pet-api.mjs
node scripts/test-mcp-tool-naming.mjs && node scripts/test-mcp-servers-stdio.mjs
node plugins/dsh-genzai-sim-agi/scripts/build-client.mjs && node plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-client-scope.mjs && node plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs
```

- 证据：`_work/P71/s7/`（`STATUS.md`、`REPORT.md`、`R27.md`–`R30.md`、`DRAFT-CHANGELOG.md`、`work/**`）；改前备份 `_work/P71/backup/pre-s7/`。
- 回滚：`git revert` 本阶段提交（删 `lib/pet-autonomy.js`、`scripts/test-pet-s7.mjs`；恢复 `pet-brain/pet-config/pet-state/pet-api/pet-lines/main.js/menu.js/16p-pet.js` 与生成物）；运行期未改 settings/模型/flash/聊天/记忆，无需数据迁移；页面/菜单关「看窗口好奇」「自己找事做」即可临时停。
- 未验：真实 Electron 观感（问号表情/装睡节奏、flash 链生活动作的窗口移动/换形/回 pro、离开时是否真的安静、回来那句的语气）与真实桌面“同一窗口盯 8 分钟/鼠标靠近被被发现”的时序，留 S12/S13 离屏 smoke 与 S13 R51 最终唯一重启；Win10/4K/多屏/真实长时 soak 照旧未验。
- 已知边界：应用名来自前台进程名（`process`），不同窗口同一进程算同一应用；`cursorNear` 是 10 秒诊断粒度（可能延迟几秒才发现）；
  离开期间的“真做过”以 ack 成功为准（链中途被拖拽打断也可能已经计入，回来话术为“溜达/吃了口白饭”等中性描述）；
  好奇/生活/回来挂起全是内存态，重启归零；`stateForPage().curiosity.app` 会显示当前盯着的应用名（不看标题）。
- 交接：S9 电脑任务复用 `main.turnActive`/`directive`/`menuOpen` 等既有互锁即可（电脑任务回合内相位是 thinking/tool，生活/好奇都不会触发）；

## 21. P71-S8：电脑权限（DSH 自带自动电脑操作 / CUA）——租约 · 右键急停 · 安全门禁（R31–R34，2026-12-16）

> 状态：2026-12-16 首轮完整重启后主人验收反馈 CUA 工具未到主循环；lead 经主人明确同意打开 DSH profile 的 `ui-cua`（`enabled:true`、`blockSystemInput:true`；所有 DSH 会话可见 CUA；桌宠菜单第 9 项仍须逐次授权租约）。系统键鼠保持默认关；真实多步任务的逐项书面确认仍列未验。
> 当前 profile 最终状态：**`ui-cua` 已启用（2026-12-16 主人同意）**；回滚/关闭：`node _work/P71/s8/toggle-cua-profile.mjs off`（立即生效，无需重启）。开发期关闭背景见 21.2。

### 21.1 三层授权（互不替代）

1. **桌宠租约**（`data/pet/computer-lease.json`）：主人点菜单第 9 个「电脑权限」授权；默认 15 分钟、连续 2 分钟无电脑动作/授权活动自动收回；撤销/到期立刻拒绝主循环 CUA 调用。
2. **DSH 应用授权卡片**：DSH 自带、按应用/会话保存；关 CUA 开关也不清。桌宠不代签、不绕过。
3. **系统键鼠开关**：profile `ui-cua.blockSystemInput`（默认 **true**，即关闭；当前仍为 true）；`requireSystemInputApproval` 默认 true（逐会话再确认）。2026-12-16 主人同意开启的是 CUA 工具面，没有打开系统键鼠。

### 21.2 DSH 0.3.0-rc.2 事实与启用方式（已向安装包/文档核实）

- 内置「自动电脑操作」是 profile 级插件配置：`ui-cua.enabled`（默认 `false`）、`ui-cua.blockSystemInput`（默认 `true`）、`blockPreview`、`blockAnimations`；应用内入口：**插件 → 内置插件配置 → 自动电脑操作**（保存到当前 profile 的 `ui-cua.enabled`）。profile patch 写法：`- id: ui-cua` + `config: { enabled: true, blockSystemInput: true }`（回滚：删掉该块；备份 `_work/P71/backup/pre-s8-profile/`）。
- **非 PTC 自定义 preset（genzai-main）拿 `cua_run_code`**（程序里的 `cua` 对象）；`agentPreset`（默认 `ptc`）匹配的 preset 拿原始 `cua`。本机已实测：启用后会话工具面出现 `cua_run_code`，关闭后撤回（`Tool.listTools` 判定；`Service.listService` 是已安装服务契约目录，不能当挂载状态）。
- **HMR 热重载**：`dsh-hmr` 监视 profile 的 `cordis.patch.yml` 并**立即重载**。在运行中的 DSH 里开 `ui-cua.enabled` 会立刻给已存在的 DSH/GENZAI 会话挂上 `cua_run_code`；但 GENZAI 的新 guard/菜单代码是本地模块（hmr 不监听模块文件），要**重启 DSH** 才加载 → 开发期提前 enabled 会用旧 guard（无租约门禁）+ 其它 DSH 会话绕过桌宠租约。因此：**开发期/最终重启前不得保持 enabled**；S13 R51 顺序 = 先重启加载新 guard/菜单 → 主人现场开自动电脑操作 → `cordis_inspect` 确认工具 → 验证无租约被 guard 拒 → 菜单授权/右键撤销/到期/硬禁止/先问/审计 → 主人决定是否保持。
- **全局边界**：启用 `ui-cua` 后**所有 DSH 会话**（DSH 自带、主循环、子代理）都可能拿到 `cua_run_code`；桌宠租约 guard 只约束 GENZAI 的 presets，管不到 DSH 自带会话。当前 DSH 0.3.0-rc.2 **做不到「只给桌宠主循环用 CUA」的全局隔离**；开这个开关 = 所有 DSH 会话都可用自动电脑操作（受 DSH 应用授权卡片/系统输入策略约束）。需要主人后续决定是否接受，或要求 DSH 侧改造。
- `cua_run_code`/`cua` 是 DSH 原生工具名，不是 MCP；不新增 `home_*` 工具，不私造键鼠。

### 21.3 租约（`data/pet/computer-lease.json`）与生命周期

- 文件（都在 `data/pet/`，0600、原子写、不进 git）：
  - `computer-lease.json`：`{version, leaseId, bootId, hostPid, characterId, grantedAt, expiresAt, idleMs, taskMs, maxSteps, approvalMs, pauseWhileUserActive, lastActivityAt, taskStartedAt, operations, sig}`；HMAC-SHA256（`computer-lease.key`）签名。
  - `computer-lease.key`：32 字节随机 key；`computer-host.json`：当前宿主 bootId/pid（DSH 重启后 bootId/pid 变化 → 旧租约立即失效）；宿主启动时也清旧租约。
  - `computer-activity.json`：守卫放行时写活动心跳（签名）；宿主 tick 吸收为 `lastActivityAt`（电脑动作续上空闲计时）。
  - `computer-pending-ask.json` / `computer-approval.json` / `computer-approval-deny.json`：先问的一次性确认；`computer-user-active.json`：桌宠上报主人在用键鼠；`computer-audit.jsonl`：审计。
- 默认预算（`pet-config.js` 的 `computer` 段，页面可改、夹紧）：`leaseMinutes=15`、`idleMinutes=2`、`taskMinutes=10`、`maxSteps=20`、`approvalSeconds=60`、`pauseWhileUserActive=true`。
- 授予/续期/收回（宿主服务 `lib/computer-lease.js`；接口 `/pet-api/computer/*` 与页面 `/pet/computer`）：
  - 菜单第 9 个「电脑权限」点击 = 未授权则 `grant`（新租约）；已授权则打开权限页（续期/立即收回/先问确认）；页面/托盘同源。
  - `renew`：同租约刷新到期/预算并重置本任务步数与任务计时。
  - 自动收回：总时长到期、连续空闲、切换角色（tick 检测）、锁屏/休眠（Electron `powerMonitor`）、DSH 退出/插件卸载（`stop`）、停/重启桌宠（页面 stop/restart）、桌宠进程退出（best-effort `pet_quit`）。
  - **授权期间右键（单击等 400ms 无第二下，或连点两下）= 立即收回并中止当前电脑任务，不再当开菜单**；开菜单改 Ctrl+单击 / Ctrl+Alt+M / 托盘 / 页面。
- 签名/防伪造：租约/活动/确认/主人在用均带 key 签名；守卫只读校验 + 只写活动心跳；租约本体只由宿主写。**边界**：同一 OS 用户仍可读 key（防的是意外/其它进程误写，不是对抗本机同用户恶意程序）；租约是授权状态不是安全令牌。

### 21.4 宿主门禁 & 工具面

- `src/computer-gate.js`（纯判断 + 文件读写）由 `genzai-tool-restrict.mjs` 在 `tools.guard` 调用：非主循环 → 无租约/过期/无效 → 步数用完 → 任务超时 → 主人在用键鼠 → 硬禁止 → 先问（一次性确认）→ 放行（写活动心跳 + 审计）。
- schema 隐藏：`tool-scope.js` 把 `cua_run_code/cua` 放进各 profile 隐藏名单（main 默认隐藏）；`genzai-tool-restrict` 在租约有效时从隐藏名单拿掉、租约变化 1 秒内重装 `tools.restrict({deny})`；非 main 永远隐藏。**注**：CUA 工具由 CUA 提供方注册在 Agent 自己的 scope，不一定出现在本插件 `view().restrictableNames`；DSH 0.3.0 的 deny 接受未注册名，所以 CUA 名字始终下发 deny（否则无租约时 schema 藏不住）。QQ（`qq-tool-restrict`）同样永远隐藏 + 拒绝。
- 工具代际 **17**（P80-S6 加 `home_game` + `mcp__game__*`；16 为 P76-S2 新增仅 main 的 `home_capability`；旧版 15 为 P74-S7 R22/R23：动态工具面/checkpoint；14 时为 P74-R11 home_subsystem 动作/schema 变化：set-rhythm 取代 set-heartbeat，旧心跳退场；上一代 12 为 P74-R7 home_subsystem sleep 新语义/alarm-*/去 wake，11 为 `home_wechat_note`，10 是 DSH 原生工具 `cua_run_code`；旧会话下次启动自动归档）。
- 错误码（均带 hint，且不回显入参原文）：`PET_COMPUTER_NO_LEASE`、`PET_COMPUTER_LEASE_EXPIRED`、`PET_COMPUTER_LEASE_IDLE`、`PET_COMPUTER_LEASE_INVALID`、`PET_COMPUTER_STEP_LIMIT`、`PET_COMPUTER_TASK_TIMEOUT`、`PET_COMPUTER_USER_ACTIVE`、`PET_COMPUTER_BLOCKED`（硬禁止）、`PET_COMPUTER_APPROVAL_REQUIRED`、`PET_COMPUTER_APPROVAL_DENIED`、`PET_COMPUTER_PROFILE_DENIED`、`PET_COMPUTER_GATE_ERROR`。
- 撤销/到期中止（best-effort）：`agent.cancel({kind:'hook', reason:'pet-computer-<原因>'}, {keepInbox:true})` + `ctx.cuaPrograms.release(agent)`。DSH 0.3.0 的 `cua/operation-submit` 只读、不可否决；若 agent 跟踪失败，退化为下次工具调用被拒 + 释放 CUA 程序环境。
- 运行中会话与 DSH 重启：**只在 S13 R51 重启后新 guard/菜单代码才加载**；开发期当前运行进程仍是旧模块。

### 21.5 安全门禁：硬禁止 / 先问 / 预算 / 主人在用

- **硬禁止（永不自动）**：付款/银行/支付、输入密码/验证码、系统安全/UAC/锁屏界面/安全设置/注册表（`computer-policy.js` 关键词/动作词）。命中 → `PET_COMPUTER_BLOCKED`，立刻停并汇报。
- **先问（一次性，当前一步）**：删除/格式化/清空回收站、安装/卸载软件、改系统设置/关机重启、发消息/发邮件/发帖/提交表单/上传、登录账号、查看隐私文件/聊天记录，以及 **P76-S7 起的付费动作 `paid_action`**（通过 CUA 切付费模型/点收费生成/开通付费套餐/订阅等；优先导向 `home_capability` 受控通道，详见 §26.2）。未确认 → `PET_COMPUTER_APPROVAL_REQUIRED` + 待确认步骤（`pendingAsk` 进菜单/页面/托盘）；主人在菜单/页面/托盘点「允许这一步」或「拒绝这一步」→ 一次性 approval/deny（默认 60 秒内有效，只放行一次，动作类型必须匹配）。
- **预算**：单任务默认 20 步（`operations` 由宿主观察 `cua/operation-submit` 计数；超限取消并拒绝后续）/10 分钟（首个活动起算；到期拒绝与取消）；续期重置。宿主 tick 自动收回。
- **主人在用键鼠**：桌宠 `/status?idleMs=` 上报系统空闲（<1.5 秒算在用，标记 8 秒有效），守卫只拦**新** CUA 调用（`PET_COMPUTER_USER_ACTIVE`），不打断进行中的操作；系统输入动作由 DSH CUA 自带输入间隙/`USER_ACTIVE` 策略强制等待。`computer.pauseWhileUserActive=false` 可关这一层。
- **程序强制 vs 策略/模型自觉 + 确认（不夸大）**：
  - 程序强制：无租约工具不可见且 guard 拒绝；租约签名/到期/撤销/换角色/重启清理；步数/任务时长/主人在用门；系统键鼠默认关（DSH）；DSH 应用授权卡片（DSH）；审计只收白名单字段。
  - 策略/筛查：硬禁止/先问分类是对 `cua_run_code` 程序文本和 raw `cua` 参数的关键词/动作词**尽力筛查**，可被换说法/拼接字符串绕过；提示词禁止 + 模型自觉 + 主人确认是配合层。**不是能挡住一切改写的沙箱**。
- 审计：`data/pet/computer-audit.jsonl` 每行只 `{at, event, actionKind?, result}`（event/结果/类别都是白名单 token）；不记输入文字、标题、密码、截图、路径、应用名。测试对账「无敏感内容」。

### 21.6 系统输入策略（默认关；2026-12-16 主人同意开启 CUA 工具，系统键鼠保持关闭）

- 默认 `blockSystemInput: true`。窗口消息路线可用：读窗口/辅助功能树（`getState`/`screenshot`）、默认动作 `invoke`、部分应用的后台鼠标点击/部分按键（Chromium 系可用；UWP/WPF/WinUI 的 mouse-in-pointer 后台鼠标不支持；UWP 后台键盘不支持）。
- Windows 上 `typeText`/`paste`/`scroll` **始终是系统输入**（需要先在 DSH「插件 → 内置插件配置 → 自动电脑操作」打开「允许请求使用系统鼠标和键盘」，写 `ui-cua.blockSystemInput:false`）；`requireSystemInputApproval` 默认 true → 会话级再确认。桌宠租约不替代这两层；本阶段**没有**把系统键鼠默认放开。

### 21.7 设置 / 页面 / 菜单 / 托盘 / 气泡

- `settings.computer`：`leaseMinutes / idleMinutes / taskMinutes / maxSteps / approvalSeconds / pauseWhileUserActive`（页面 技能→桌宠→电脑权限卡可读可改）。
- 页面卡：当前状态/倒计时、授权/续期/立即收回、待确认步骤的「允许这一步/拒绝这一步」、预算下拉、规则与审计说明、系统键鼠说明。
- 菜单：第 9 个图标（点=授权/权限页）+ 菜单环状态条（「已授权 · 剩余 mm:ss」）+ 权限页（续期/立即收回/允许这一步/拒绝/规则）。
- 托盘：打开功能菜单；电脑权限（未授权=点此授权；已授权=剩余 xx:xx 点此立即收回）；待确认步骤（允许/拒绝）。
- 气泡：授权成功/收回/自动到期/待确认步骤时一句提示。

### 21.8 验证 / 证据 / 回滚 / 未验 / 交接

- 证据：`_work/P71/s8/`（`CUA-NOTES.md`、`ACCEPT.md`、`REPORT.md`、`R31–R34.md`、`STATUS.md`、`DRAFT-CHANGELOG.md`、`enable-cua.patch.yml`、`check-cua-profile.mjs`）；备份 `_work/P71/backup/pre-s8-profile/`。
- 测试：`node scripts/test-pet-computer.mjs`（租约/门禁/硬禁止/先问/审计/防伪造/到期/撤销/中止/预算/主人在用/pet-api 鉴权/接线）；`node scripts/test-pet-menu.mjs`、`test-genzai-tool-surface.mjs`、`test-qq-tool-restrict-events.mjs`、`test-mcp-tool-naming.mjs` 等回归；UI 四件；全量 `test-audit`。真实数字以 `docs/PROJECT-STATE.md` 为准。
- 回滚：代码 revert；profile 删 `ui-cua` 块（本轮已恢复与备份一致）；运行期文件 `data/pet/computer-*.json/jsonl` 可由宿主清理（审计保留）。
- **未验（真机/重启后）**：profile 启用后 `cua_run_code` 在 genzai-main 的实际装载；菜单授权/倒计时/右键双击收回/自动到期/锁屏；撤销时进行中 `cua_run_code` 的真实中止；硬禁止/先问在真实 CUA 程序上的分类；系统键鼠开关；应用授权卡片；审计真实写入；全部留 **S13 R51**。
- **P76-S7 补记**：上面这条的「右键双击收回」已被 P71-S9/P72 的后续行为取代（现在是再点菜单第 9 个「电脑权限」/托盘/页面收回，右键不自动收回；见 §22/§26）；`paid_action` 付费动作护栏与通用流程/技巧沉淀见 §26，真实 DSH 付费界面上的分类与一次性确认未真机验证，留 S10 主人维护窗口。
- **S9 交接**：多步任务流/双入口（主循环与桌宠气泡）复用 `src/computer-gate.js` 的放行/先问/预算与 `PendingAsk`/`decideComputerAsk`；任务级步数/时长边界可用租约里 `taskStartedAt/operations`，或以新任务标记扩展（务必同步签名规范数组）；桌宠气泡入口走现有主循环投递通道；急停可复用 `revoke`（右键/托盘/页面）与 `agent.cancel`；系统键鼠开关只在主人现场决定后动 profile。
  若需要更强的“任务中”信号，可在 `menuReport` 增加布尔并沿用 `pet-autonomy` 的 blocked 原因；不要把任务正文/路径放进 `curiosity/life` 状态。
  S12/S13 需补：离屏 smoke 跑好奇→被发现→装睡、desk-corner-rice 生活链、离开 45 分钟→回来再讲的时序；`test-pet-s7` 未覆盖真实 Electron。

## 22. P71-S9：电脑多步任务——主循环 / 桌宠气泡双入口 · 任务会话 · 暂停/继续/取消/急停 · 进度回执（R35–R38，2026-12-16）

> **G9（开发门）**：主循环与桌宠气泡两个入口都走同一条电脑任务流（隔离测试）；多步生命周期/预算/暂停/继续/取消/失败/超时/中断/过期、危险先问映射、右键急停、租约撤销/USER_ACTIVE 联调、S6/S7 让位、S5 形态互锁、气泡/菜单/页面/状态契约均由 `scripts/test-pet-s9.mjs` 覆盖。
> **真机未验**：真实 CUA 多步任务（记事本/浏览器/文件夹）、真实气泡回执与按钮、系统键鼠开关等留 **S13 R51 唯一一次重启后**，步骤见 `_work/P71/s9/ACCEPT.md`；本轮**未重启 DSH/桌宠、未调用 CUA、未操作真实桌面、AI 0 次**；profile 的 `ui-cua` 保持关闭（同 S8）。

### 22.1 两个入口，一条任务流

- **主循环入口**（控制台 / QQ / 手机 / 主循环对话）：主人给主循环任务 → 授权有效时主循环用 DSH 自带 `cua_run_code` 多步执行（S8 能力不变）。主循环开始/推进/结束用 `home_pet(action="computer", …)` 回报，桌宠只投影进度。
- **桌宠气泡入口**：主人在气泡输入 **显式前缀**（`电脑任务：…` / `电脑任务 …` / `/电脑 …` / `/电脑任务 …` / `/computer …` / `computer: …` / `电脑帮忙：…`，必须在句首），或**带请求标记的保守自然语言**（句首「请/麻烦/帮我/帮忙/给我/你帮我…」+「用电脑/在电脑上/通过电脑/操作电脑/控制电脑」+ 动作词；或句首电脑短语 +「帮我/把/去/将」+ 动作词）。
  「打开电脑」「电脑怎么这么卡」「用电脑打字好累」「用电脑的时候记得喝水」「帮我买台电脑」等**不会**触发（仍走 pet-chat）；没有请求标记的句子请用前缀。判定是纯函数 `src/computer-task.js#parseComputerTaskCommand`，可单测。
- **分流**：`/pet-api/chat` 在进 pet-chat 之前识别任务型输入 → `brain.dispatchComputerTask` → 宿主电脑服务 `requestTask`（**必须租约有效**，否则 `PET_COMPUTER_NO_LEASE` + hint「点桌宠菜单第 9 个『电脑权限』授权」，不写收件箱、不空转）→ `appendConsoleMessage` 写**现有** `<角色>/subsystems/console-inbox.json`（事件文本以【电脑任务】开头、带任务号、正文、执行要求与回报方式）→ `supervisor.deliverConsole` 叫醒/排队；steer/queue 成功后 `markConsoleConsumed`，wait 不会再取一次（不重复执行）。主循环没运行就留在收件箱（气泡回执说明），不丢消息。
- **不新建**对话系统 / 会话 / 通道 / AI 额度：不调 pet-chat、不调模型；普通闲聊仍 pet-chat（`/chat` 有普通路径回归测试）。令牌/回环/同源/JSON 校验沿用 S8/pet-api。
- **去重/占用**：同一任务文本短窗口（15 秒）重复提交 → `duplicate`（不重复写收件箱/不重复叫醒）；已有进行中的任务 → `PET_COMPUTER_TASK_BUSY`；暂停中派新任务 → `PET_COMPUTER_TASK_PAUSED`；任务消息在收件箱用任务号做 id。

### 22.2 单任务会话（`data/pet/computer-task.json`）

- 记录（HMAC 签名，key 仍 `computer-lease.key`，只有宿主写；读取校验失败当无记录）：
  `{version, taskId, leaseId, source, state, step, totalSteps, summary, code, reason, createdAt, startedAt, updatedAt, endedAt, sig}`；
  不含任务正文（正文只在 console-inbox 与交给主循环的块里）。`summary` 是主循环报告的一句 ≤120 字进度/结果（页面/气泡可见，**不进审计**）。
- 状态：`queued`（已投递待主循环开始）→ `running`（主循环在操作）→ `waiting_confirm`（有 `pendingAsk` 时的投影态，不单独落盘）；
  可 `pause`（写盘 `paused`）→ `resume`；终态 `done`（主循环报告完成）/`failed`（报告失败，或步数/时长超限）/`interrupted`（撤销/急停/取消/换角色/锁屏/休眠/退出）/`expired`（授权到期/空闲收回）。状态机常量与标签在 `src/computer-task.js`。
- 谁推进：气泡/主循环入口的 `requestTask` 建 `queued`；主循环第一次 `reportTask(running)` 或第一次主循环 `cua/operation-submit` 建/推进 `running`；每个主循环会话的 `cua/operation-submit` 让任务 `step+1`（**其它 DSH 会话不计步**）；`pendingAsk` 出现时 status 投影 `waiting_confirm`；主循环 `reportTask(done|failed)` 落终态；`tick`/`revoke` 负责到期/中断。
- **预算强制仍在 S8 租约守卫**：默认 20 步/10 分钟（`settings.computer`），`lease.operations`/`lease.taskStartedAt` 计数与超限中止不变。
  任务自己的 `step` 只做展示；**只有主人发起的入口（气泡新任务）或主人点续期**会重置本任务步数/时长；主循环的 `reportTask` 不能重置预算、也不能覆盖暂停。
  步数/时长超限时任务落 `failed`（`PET_COMPUTER_STEP_LIMIT`/`PET_COMPUTER_TASK_TIMEOUT`）并中止（best-effort `agent.cancel`+`cuaPrograms.release`）；**不自动重试**。
- 租约到期/空闲：任务 `expired`（原因 `expired`/`idle`）；撤销/右键急停/取消/换角色/锁屏/休眠/停桌宠/退出：`interrupted`（原因 token：`right_click`/`task_cancel`/`lock`/`suspend`/`character_switch`/`shutdown`/…）。
  任务记录保留到下次授权（新 grant 或宿主 start 清空），所以收回后气泡/页面仍能看到「已中断/已过期」。
- `computer.status()` 增加 `task`：`{id, source, state（投影）, active, step, totalSteps, summary, code, reason, startedAt, endedAt, createdAt, updatedAt, remainingMs?}`；
  `/pet/status`、`/pet/menu`、`/pet-api/status`、`/pet-api/state` 都带；`home_pet status` 增加「电脑：…」行。
- 新增错误码（均带 hint）：`PET_COMPUTER_TASK_PAUSED`、`PET_COMPUTER_TASK_BUSY`、`PET_COMPUTER_TASK_EMPTY`、`PET_COMPUTER_TASK_TOO_LONG`、`PET_COMPUTER_TASK_WRITE`、`PET_COMPUTER_NO_TASK`、`PET_COMPUTER_TASK_NOT_PAUSED`、`PET_COMPUTER_BAD_TASK_STATE`、`PET_COMPUTER_TASK_FAILED`、`PET_COMPUTER_TASK_DELIVERY`、`PET_COMPUTER_TASK_REJECTED`，以及入口 `PET_COMPUTER_NO_LEASE`/`LEASE_EXPIRED`/`LEASE_IDLE`/`LEASE_INVALID`（沿用）。守卫暂停拒绝复用 `src/computer-gate.js`。
- 审计：`data/pet/computer-audit.jsonl` 追加事件 token `task_queued/task_start/task_pause/task_resume/task_done/task_fail/task_interrupt/task_expire`（仍只 `{at,event,actionKind?,result}`）；任务正文/摘要、按键、截图、路径、窗口标题都不进审计。

### 22.3 主人可见/可操作（气泡 · 菜单 · 页面 · 托盘 · 接口）

- **气泡**：输入框占位提示「电脑任务：…」/「/电脑 …」；投递回执以 `/chat` 返回的 `reply.text` 显示在现有气泡（复用渲染，不新增视图）；进度/暂停/继续/完成/失败/中断/过期通过 5 秒 `/status` 轮询的 `computer.task` 变化弹反应气泡（同一任务同一状态去重；进度气泡 ≥12 秒一条；启动/重连不重放旧终态；收回/到期气泡同时带任务已中断/已过期文案）。等待允许这一步：沿用 S8 `pendingAsk` 气泡「ta 想做『…』，需要你点『允许这一步』」。
- **菜单**：第 9 个「电脑权限」权限页显示任务状态/步数/≤60 字摘要/错误码，按钮加「暂停任务/继续任务/取消任务」（按状态出现）；环上状态条/徽标带「任务第 N 步/等你确认/已暂停」短提示。**取消 = 中止 + 收回电脑权限**（与右键急停同一安全语义，原因 `task_cancel`）。
- **托盘**：任务状态行；暂停电脑任务/继续电脑任务；取消电脑任务（中止并收回电脑权限）。隐藏时托盘仍可用。
- **页面**（技能→桌宠→电脑权限卡）：任务状态行（状态/进度/摘要/错误码）+ 暂停任务/继续任务/取消任务按钮；输入气泡说明加任务前缀；`/pet/computer` 接受 `pause/resume/cancel`。
- **右键**：授权期间右键双击/单击 400ms 无第二下仍是 S8 的立即收回并中止；S9 映射为任务 `interrupted`（原因 `right_click`）并在气泡回执「电脑任务已中断（右键急停）· 电脑权限已收回」。
- **接口**：桌宠主进程 `POST /pet-api/computer/task {action: pause|resume|cancel, source}`；主循环 `home_pet(action="computer", taskState="running|done|failed", totalSteps, text)` → `src/pet-tool.js` 打到 `POST /pet-api/computer/report`；宿主 `lib/computer-lease.js#pauseTask/resumeTask/cancelTask/reportTask`。
- **暂停/继续语义**：暂停先写盘（写失败则拒绝暂停，fail-closed）再 best-effort `agent.cancel`+`cuaPrograms.release`；之后守卫拒绝新 CUA（`PET_COMPUTER_TASK_PAUSED`，提示等主人点继续）。继续时已开始过的任务经现有收件箱发【电脑任务·继续】（同一任务号，提醒接着做、不重做），未开始过的 queued 任务继续不重复通知；暂停/取消不撤销授权，取消才收权。
- **隐藏/全屏**：**自动暂停**当前电脑任务（不收回授权）——桌宠被主人隐藏（托盘「隐藏桌宠」/主循环 hide）或全屏按既有规则自动隐藏时，若任务 queued/running/waiting_confirm 且租约有效 → `pet-app` 调 `/computer/task {action:'pause', source:'hidden'|'fullscreen'}`；守卫随后拒绝新 CUA（`PET_COMPUTER_TASK_PAUSED`）。主人回到 ta 身边后，在菜单/页面/托盘点「继续任务」或「取消任务」（不自动恢复，避免后台无人值守点击）。S6/S7 的主动开口/关心/记得事/好奇/自主生活在此期间全部让位。主人在用键鼠：新 CUA 调用先等（`PET_COMPUTER_USER_ACTIVE`，S8）；锁屏/休眠/退出/换角色/停桌宠仍自动收回（任务 interrupted/expired）。

### 22.4 与 S5/S6/S7/S8 互锁

- **S5 形态**：任务从非活跃→活跃且租约有效时，若当前是 pro、flash 可用且不在鲸鱼/动作链/飞行中 → 自动切 flash；任务结束/中断且当前是 flash（不在链/飞行/鲸鱼）→ 回 pro。不抢主循环显式指令，不把鲸鱼/链/飞行中的形态改掉；失败时保持可用形态并记录日志。实现于 `pet-app/src/main.js#syncComputerTaskForm`（按 `computer.task` 边沿触发，不用新指令通道）。
- **S6 主动关心/闲聊/记得事**：`proactiveGate` 在开关之后先判 `computerBusyNow()`（**租约有效** 或任务 queued/running/waiting_confirm/paused）→ 返回 `{code:'computer-task'}`（主动闲聊、健康关心、催睡、记得事全让位）；心情自动表情在电脑任务期间也不抢（`maybeMoodExpression` 返回 false）。状态 `proactive.skipped='computer-task'` 可见。
- **S7 好奇/自主生活**：`maybeCuriosity` 的 blocked 与 `maybeAutonomyLife` 的 lastSkip 在电脑权限/任务期间为 `computer-task`；不产生好奇表情/装睡/生活链；离开/回来再讲的额度/让位逻辑不变（`computer-task` 不在立即丢弃列表，权限结束后仍可讲）。
- **S8 门禁**：`evaluateCuaToolCall` 顺序变为 非主循环 → 无/无效租约 → **任务暂停** → 步数 → 任务时长 → 主人在用 → 硬禁止 → 先问 → 放行；`cua/operation-submit` 事件由 S8 监听扩展到计任务步数；撤销/到期/预算中止路径不变。S8 的所有测试保持通过（`test-pet-computer`）。
- **隐藏/全屏/主人在用** 见 22.3 末条。

### 22.5 验证 / 证据 / 回滚 / 未验 / 交接

```powershell
node scripts/test-pet-s9.mjs               # 本阶段门禁（解析/签名/生命周期/预算/暂停/取消/双入口/去重/pet-api/S6S7 让位/契约）
node scripts/test-pet-computer.mjs         # S8 回归
node scripts/test-pet-s6.mjs; node scripts/test-pet-s7.mjs
node scripts/test-pet-s4.mjs; node scripts/test-pet-s5.mjs; node scripts/test-pet-mind.mjs
node scripts/test-mcp-tool-naming.mjs; node scripts/test-genzai-tool-surface.mjs
node scripts/test-route-pet.mjs; node scripts/test-pet-menu.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-pet-api.mjs
node plugins/dsh-genzai-sim-agi/scripts/build-client.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs; test-client-scope; test-ui-render
```

- 证据：`_work/P71/s9/`（`STATUS.md`、`REPORT.md`、`R35-R38.md`、`ACCEPT.md`、`DRAFT-CHANGELOG.md`、`test-audit.log` 等）。
- 回滚：`git revert` 本阶段提交（删 `src/computer-task.js`/`scripts/test-pet-s9.mjs`/case；恢复租约/门禁/pet-brain/pet-api/路由/桌宠/页面/prompt/生成物）；运行期 `data/pet/computer-task.json` 可由宿主清（start/新授权会清）；不动用户 settings/chat/角色/记忆。
- **未验（真机/重启后）**：真实 CUA 多步任务（记事本输入安全文本、浏览器只读查看/滚动、文件夹找文件不删）；气泡发【电脑任务】→ 主循环真实收到并按提示回报；菜单/托盘/页面暂停/继续/取消与气泡回执；右键急停后主循环真实中止与任务 interrupted；租约到期/撤销后不可再调用；`home_pet(status)` 真实输出；审计真实写入；系统键鼠开关（默认关，主人现场决定）。全部留 S13 R51（`ACCEPT.md`）。
- **强制 vs 模型**：程序强制 = 租约/守卫/暂停文件/预算/占用/去重/形态与自主让位/审计白名单/收件箱投递；靠主循环模型 + 提示词 = 规划步骤、先看再做、逐步验证、判断危险/拿不准、用 `home_pet(action="computer")` 报进度/结果/失败、不假装完成、不自动重试。详见 22.4 与 `docs/cases/2026-12-16-p71-s9-computer-tasks.md`。
- **S12/S13 交接**：S12 离屏 smoke 建议补：气泡发任务→回执→（模拟主循环）进度/完成；菜单/托盘/页面暂停/继续/取消；S6/S7 让位观感；隐藏/全屏自动暂停；S13 R51 按 `ACCEPT.md` 做三步安全场景与急停/撤销/到期/危险先问真机验收。隐藏/全屏自动暂停是本轮安全默认（点击/PET §22.3）；若主人希望改为「不暂停」或「直接取消」，需主人拍板后调整。

## 23. P71 收口总览（1.28.0；S13 R49–R50 文档/版本；2026-12-16 主人最终验收通过、已收口）

> 本节是 P71 的「用户看到什么/怎么用/哪里还没验」总览；§18–§22 是 S4/S6/S7/S8/S9 的细目，S2/S3/S5/S10/S11/S12 细目见下与 `docs/cases/`、`_work/P71/s*/REPORT.md`。§23.1–§23.6 的「未验」记录的是各阶段交付时的状态；最终收口和验收反馈修复见 §23.7–§23.8，未逐项书面确认的残项仍保留。
> 版本 **1.28.0**；主人 2026-12-16 最终验收明确说「通过」，已收口；本地 annotated tag `v1.28.0` 已打（仅本地、不 push/不发布）。首轮完整重启（21:31/21:32）后返工 5 项；二次反馈 110% 闪烁反馈环与改大小后拖动精度均修复；最终桌宠 23:01:48 重启加载 `b48eea0c`（`_work/P71/RESTART.md`、`ACCEPT.md`、`STATUS.md`）。

### 23.1 DSH 0.3.0-rc.2 适配（S1）

- 新基线：本机 DSH **0.3.0-rc.2**；不再承诺 0.2.2。项目文档/环境行同步（`COMPATIBILITY.md` §4.2、`AGENTS.md` §5）。
- 修复面：本地令牌路由（pet/local-text/paint/music/mobile 各自 token，原 401 → 200）、插件 host/client、预设/工具面、图片字段 `mediaType`、路由与测试；全量门禁恢复绿。
- **重启后要核对**：`data/pet/host.json` 的 token 请求 `/pet-api/status` 返回 200；`genzai-main` 工具面/预设与 7 个 preset 可见；CUA 关闭时看不到 `cua_run_code`。见 `_work/P71/s1/R4.md`。
- 未验：真实进程加载/生效（留 R51）。

### 23.2 Live2D 待机晃动与主人 4 条反馈（S2 / S2-fix / startle fix）

- **待机层级运动**：尾巴根→中→梢三段物理传递（梢最大、停下回弹）；呆毛、中国结、红流苏、腰间浅蓝飘带、左右臂各自独立微风+物理；引擎新增 7 个 `ParamWind*` 注入（有参数才生效、`reduced-motion` 停、`breeze:false` 可关）。静态外观基本不变、贴图仍 2048/256、losses 仍 7。
- **反馈① 快划「吓一跳」后悬空**：统一用 renderer 时钟，自动回位（不点也回），无 `translateY(-)` 残留。
- **反馈② 270×306 下待机晃动看不到**：调大 7 风幅度/谐波、6 个 swing 幅度、物理权重与中国结输出；真实 270×306 8 秒 tip-root x p2p：尾巴 7.26、呆毛 2.20、飘带 3.45、流苏 2.41、中国结 2.09、左臂 5.66、右臂 3.69 CSS px（S12 复跑一致）。**已知弱项**：左右臂纯风仍偏弱（主要靠 idle 头/身带动+风）。
- **反馈③ 盆不跟右手**：`ArtMeshObjects` 绑到右臂 swing；手盆相对位移 active 0.918/0.477 → 0.042/0.016 CSS px，最小接触 0.643–0.676；不分离。
- **反馈④ 两腿间多余浅蓝小片**：只去掉 WaistRibbon 内与飘带不相连的 1088px 裤片；长飘带/腰结/流苏保留；两腿间细白缝是 legwear 原有透明缝。S12 核对运行期模型 5 文件 sha 与 S2 R9 一致。
- 运行期位置：`data/pet/models/genzai-v4/`（不进 git）；源/说明 `assets/pet-character/v4/fix/s2/`（**旧 S2 档案为 pre-fix 值，最终以 2026-12-16 fix 的 `_work/P71/s2/R9.md` 与运行期为准**）。未验：真实桌宠肉眼确认（R51）。

### 23.3 flash（Q 版）形象、动作链与 8 夸张表情（S3/S3-fix/S4）

- **flash = Q 版**：用主人原创 B226 原画拆件（40+ 件，程序化五官/道具，**AI 生图 0 次**）→ 骨骼枢轴/父子/画序 + 关键帧；**9 个基础动作**（idle/walk/run/fly/eat-rice/sleep/pat-hug/wave/basin）+ 悬浮/说话/6 基础表情共 17 动作 708 源帧；烘成现有 WebM+alpha 帧包，flash 皮肤只写数据（`data/pet/packs/flash/`、`data/pet/skins/flash/`，不进 git）；隔离 smoke 加载/播放/脚底/命中/回退通过。
- **S3-fix**：飘带图里误切的 2,781px 深蓝裤色块归还右腿（`ribbon.png`→`leg_r.png`，静态 0px 差）；flash 盆原本就跟提盆手（708 帧握点误差 0，父链 `basin→arm_l_lower→…`）。
- **动作链**：`assets/pet-character/flash/rig/chains.json` 2 条（走到桌角→飞→落下→端盆吃白饭 / 起身→挥手→坐回）+ pro 演示链；JSON 解释器支持 until/移动/等待/超时/打断；拖拽/菜单/全屏/锁屏/专注/任务取消/形态变化可打断。`home_pet` 动作 id 增加 `fly/fly-hover/walk/run/eat-rice/basin-lift` 等（链走 pose `chain:<id>`）。
- **8 夸张表情**（§18.1）：`laugh/cry/rage/faint/star/aggrieved/speechless/soul`；pro 用 8 个新 exp3 + 共用程序化特效层；flash 用部件/姿态/基础表情 + 特效并如实标 `degraded`；口型优先（新 exp3 不写嘴）；失败回 `PET_EXPRESSION*`。
- **G3 视觉点头未完成**：主人尚未对 flash 拆件/动作/8 表情专属美术明确点头，未点头不宣称定稿。未验：真实桌宠观感（R51）。

### 23.4 形态 / 大小 / 鲸鱼全屏 / 2D 飞行（S5）

- **自动换形**：安静/被摸/被戳/被拖/普通聊天 = pro；动作链/复杂桌面移动/指令任务 = flash；完成/结束回 pro；flash 缺失/加载失败自动回 pro；`home_pet(action="form", form="pro|flash|whale|human")` 触发；`state.form` 仍只 human/whale，pro/flash 是运行期形态（不写 `settings.json`）。
- **三形态大小**：菜单 pro/flash/小鲸鱼三个滑杆 **30%–300%**（5% 步进）；`settings.formSizes{pro,flash,whale}` 默认 **0.9 / 1 / 1**，旧 `scale` 迁移到 pro；**窗口内容区随画面一起缩放**（pro/flash 基准 300×340，鲸鱼 96×80 本体），按所在屏自动限高；**滚轮仍是互动、不是缩放**。
- **小鲸鱼全屏停靠**：鲸鱼窗口=本体×大小，按**整块屏幕**（`display.bounds`，含任务栏/四角/负坐标副屏）夹取；拖动/重启/多屏/拔屏/改分辨率回可见区；菜单/气泡/命中跟随本体；左键双击鲸鱼回人形原位。
- **2D 飞行**：pro 与 flash 都能飞行/悬停/降落（`brain.requestFly`、指令 `kind:'fly'`、链 `move.mode='fly'` 真正位移并回执）；链/拖拽/菜单/全屏/锁屏/专注/形态变化/隐藏/任务取消可打断并落地；不悬空。
- 设置/状态：`/pet/status` 带 `form/bodyForm/formSizes/formSize/windowWidth/windowHeight/formFlashAvailable`；技能→桌宠页显示当前形态/大小/飞行说明。
- 未验：真实 Electron 形态时序/观感、真实多屏/拔屏、DPI 目检（R51 与既有未验）。

### 23.5 手机互通与「ta 的房间」（S10/S11）

- 协议 `genzai-mobile/v1` **只增不改**：`pet.status`（只读快照/`since=rev` 增量：在线、形态 pro/flash/whale、`activity` 动作/表情/链/飞行、心情摘要、生活/好奇、电脑任务摘要、素材版本/可用命令）、`pet.assets`、`pet.action`、`pet.expression`、`pet.task`（走现有租约/任务服务/主循环）；素材按需下载。旧客户端忽略未知字段、旧宿主回 `MOBILE_ACTION_UNKNOWN`。
- 隐私：无窗口标题/正文/路径/token/情绪数值原值；任务摘要擦路径/URL；审计只事件；同设备 `clientId` 120 秒幂等。
- **手机桌宠素材包**：`<数据根>/mobile/pet-assets/`（不进 git）：flash 17 动作 + pro 精选 12 动作 + 鲸鱼双帧，34 条 / 13,103,761 B / 内容版本 `pet-v1-0e07b27e60ba`；**手机 pro 是帧包近似、不是 Live2D**。构建 `node scripts/build-mobile-pet-assets.mjs`，`--check` 只校验。离线契约见 [MOBILE-PET-OFFLINE.md](MOBILE-PET-OFFLINE.md)。
- **房间里的 ta**（S11）：手机私聊页顶部（消息流上方）舞台，不新增页签/子系统/App；pro/flash 透明 WebM 按需下载 + 静态预览回退，鲸鱼 PNG 双帧摆尾/呼吸/眨眼；点 ta=摸摸、动作/表情按钮（当前形态缺素材置灰不装）、「派任务」单独输入框；在线/离线状态、云端无回执、IndexedDB 缓存 `genzai-mobile-pet`、减少动效回退；三宽/浅深截图无溢出（Edge headless，不是真机）。
- 未验：真实手机/Android WebView 透明 WebM 实播、触摸、性能、弱网/Tailscale 大文件下载、真机 IndexedDB 落盘（R51/后续真机；如实标未验）。

### 23.6 总验收前 QA 修复（S12）

1. **菜单「隐藏」半切形态 / 鲸鱼窗尺寸错 / 回人形不恢复**：`targetWindowSizeFor()` 返回扁平对象却被当 `.windowSize` 用 → 新增 `whaleWindowBox()` 并统一；鲸鱼窗=本体大小（不再按 96×80 错夹）；`test-pet-s5` +6 断言。
2. **隐藏态重启鲸鱼位置被覆盖**：启动早期 `refreshHostSettings` 可能用临时位置回写 `state.whale` → 加 `formPlacementReady` 守卫；隐藏态重启回原位。
3. **气泡输入框占位撑成两行**：电脑任务长前缀拼接占位导致空输入 59px+滚动条 → 占位缩回单行「Enter 发送 · 电脑任务：… 或 /电脑 …」，完整说明放 `title`；`test-pet-bubble-fit` +2 断言。
- smoke 夹具适配：默认窗 270×306、菜单第 9 项已启用、鲸鱼新模型、startle 自动回位回归、A8 老皮肤脚底相对差、host 状态 pathname 匹配等。
- 10 分钟隔离 soak：可见稳态 343.1–359.1MB（avg 351.6）、隐藏 369.7–386.1MB（avg 379.9），**稳态均 <400**；t=0 瞬峰 412.0/403.3MB 按 D-090 A 接受（**不宣称全时段≤400**）。

### 23.7 验收 / 回滚 / 未验

- **最终验收**：主人 2026-12-16 最终明确说「通过」；首轮完整重启及后续返工/重启记录见 `_work/P71/ACCEPT.md`、`RESTART.md`、`STATUS.md`。本地 annotated tag `v1.28.0` 已打（仅本地、不 push/不发布/未出安装包）。
- **验收后修复**：见 §23.8 与 `docs/cases/2026-12-16-p71-acceptance-fixes.md`。
- **未逐项书面确认的残项（主人整体通过，不代勾）**：真实手机/Android WebView/透明 WebM/触摸/弱网/Tailscale 大文件/IndexedDB；CUA 真实多步任务与审计逐项；Win10、真实 4K/DPR3、真实双屏/拔屏、中文 IME、真实桌面 >10 分钟长时 soak；S6/S7 主循环自愿 `home_inner_state` 逐项观察；flash G3 主人视觉点头。
- **回滚**：CUA `node _work/P71/s8/toggle-cua-profile.mjs off`（不需重启）；代码 `git revert` + 重启；运行期/模型/素材用 `_work/P71/backup/` 与 `pre-s13-restart-*` 恢复；不动角色/记忆/chat。

### 23.8 首轮验收后的返工与最终通过（2026-12-16）

- **首轮完整重启验收反馈 5 项**：① 右键滑杆只让窗口变大、人物没变 → renderer 监听 `resize`，Live2D/帧包/hybrid 增加 `setSize`；② 小鲸鱼看桌面缺 CUA 工具 → 经主人同意打开 `ui-cua`（`blockSystemInput:true`，所有 DSH 会话可见；桌宠租约要重新点菜单授权）；③ 待机晃动仍偏小但主人选择暂不再做；④ 主循环 `act walk` 冷启动帧超时 → 宽限 2.4s→5s，`say/act/look` 6→12 次/小时；⑤ 其他正常。
- **110% 闪烁/位置像锁右下**：resize 时重发命中掩膜促使主进程按脚底贴地，175% DPI 每次移动多 1px，形成循环 → renderer 记住已应用尺寸/掩膜尺寸，≤4px DPI 噪声不重设、不重发；掩膜 80ms 去抖。
- **改大小后拖动精度下降**：主进程 `moveWindowToCursor`/`applyContentPosition` 用会漂移的 `contentSizeNow()` 回填 `setBounds`，拖动中窗口越拖越大、松手又重定心 → 改为写回 `targetWindowSize()` 目标尺寸；`finishDrag` 只在差 >4px 时重置。
- **最终真机日志**：pro 110% 时内容区稳定 `331×375`，窗口尺寸护栏不再循环；拖动结束 `x=69/34/352/75` 不再触发 `drag-end` 尺寸重置；主人最终说「通过」。版本 1.28.0，本地 tag `v1.28.0` 已打（仅本地）。

## 24. P74-S8（R26）控制台「桌宠」页首屏重做（2026-12-19）

- 首屏 StatusHero：运行态、正在做什么、当前形象/皮肤/后端、形态（pro/flash/小鲸鱼）、动作图摘要、**电脑权限是否已授权 + 租约剩余倒计时**（或等你确认/未授权）、电脑任务状态；快捷操作：启动/停止/重启/刷新、**立刻收回电脑权限**、动作快捷试播。原 .qbw-pet-now/data-run-state 定位保留。
- 「形象与动作 / 陪伴与说话 / 眼睛与电脑权限 / 维护与诊断」四个常用分组 **默认展开**、2 列自适应网格（≤860 单列），仍可单独收起，顶部提醒「去维护与诊断/去形象与动作」仍能定位；带新折叠键 2。
- 旧版「相位预览」调试 + 动作映射/台词 JSON 收进默认收起的 AdvancedFold（页根同级），原始 JSON/高级诊断不再占首屏；全部原按钮/开关/确认/失败提示/额度说明/桌宠包/署名保留。代码与夹具截图见 _work/P74/s8/。

## 25. 透明窗合成兼容：默认软件合成，可显式恢复 GPU（EXTRA-05，2026-12-19）

- **症状**：主人新报屏前间歇出现实心蓝色矩形，偶尔橙色块；主人第二张全屏截图里蓝块物理尺寸约 471×534，与 `GENZAI 桌宠` 窗口 420×476 DIP（约 112% → 470×533 物理）同尺寸同比例，但停在旧位置，真实人形在别处可见；只读枚举只有 1 个桌宠窗口。先前归到 CUA 动画覆盖层的判断被该截图否证，`cua-animations` 已恢复启用。当前判断为 Windows 透明分层窗在移动/缩放/切形态后的 **DWM/GPU 合成旧表面残留**（高置信假说，真机待 S9 验证）。
- **默认行为**：`pet-app/src/main.js` 在 `app.whenReady()` **之前**的顶层同步调用 `app.disableHardwareAcceleration()`（封装在 `pet-app/src/gpu-compat.js`），桌宠默认走 Chromium 软件合成，绕开 Windows 上 ANGLE/D3D11 + DirectComposition 的透明窗旧表面路径；官方文章（https://www.electronjs.org/de/blog/tech-talk-window-resize-behavior）记录过该 API 使同类 Windows 旧帧问题消失，但其具体 resize 修复已进入 Electron 39.2.6+，本机为 vendored 45.0.0，故此处是兼容取舍而非宣称复现了已修 bug。启动日志会写 `窗口合成：软件`（或 opt-in 时 `GPU`）。
- **显式恢复 GPU（opt-in / 性能排查 / 回滚）**：设置环境变量 `GENZAI_PET_GPU=1`（宿主 spawn 继承，重启桌宠生效），或在桌宠启动参数里加 `--pet-gpu`；任一命中就完全不调用 `disableHardwareAcceleration`，行为与 P75 修复前一致。只认精确的 `1` / `--pet-gpu`。**代价**：默认软件合成可能增加 CPU、降低 Live2D/WebGL 帧率或略增功耗；如遇明显卡顿/高 CPU，可用上述开关恢复 GPU，并观察蓝/橙块是否随之复现以反证。
- **窗口生命周期**：复核未发现第二桌宠窗口/旧窗泄漏；形态切换、鲸鱼/人形转换、拖动与重定位都复用同一个 `characterWindow`（`setContentSize`/`setBounds`），辅助气泡/菜单/扳手为按需单例并在关闭/回收时销毁。本次不拆 UI、不重建窗口、不改渲染架构。
- **状态与验证**：代码/离线单元测试/隔离 offscreen smoke 已完成（默认软件合成 smoke 通过；opt-in 启动渲染正常，仅 smoke 自带 20KB 截图体积阈值在占位图 GPU 编码下未过，见 `_work/P75/s7b/REPORT.md`）。**未做真机重启/长时观察**：需重启桌宠加载新代码，留 S9 维护窗口确认残影是否消失；在此之前不宣称“真机已消失”。案例：`docs/cases/2026-12-19-p75-s7b-pet-ghost-gpu.md`。

## 26. P76-S7（R21–R23，未发布）：桌宠通用电脑操作流程、DSH 付费动作护栏与技巧沉淀

> 全程离线/回放/假 CUA 验证：未操作真实桌面、未启动/重启 DSH、未打开 Electron/桌宠窗口、未调用真实 CUA、未新建工具/自研键鼠、未改 DSH 安装目录、未动真实 `data/pet/computer-*`。真实界面上的分类/点击/授权留 S10 主人维护窗口（见 `_work/P76/MORNING-DECISIONS.md`）。版本仍 1.30.0、未 tag/push。

### 26.1 通用流程（提示层，不是新工具/新脚本）

- `genzai-main` persona（源 `dsh/agent-presets/genzai-main/agent.cordis.yml` → 生成 `plugins/dsh-genzai-sim-agi/presets/genzai-main.patch.yml`）与 `src/computer-task.js#buildComputerTaskBlock` 统一成一条通用流程：**看当前窗口/界面 → 把目标拆成小步骤（可用 todo）→ 一次只做一步 → 每步看结果验证 → 失败换安全方案或问主人**，不盲目重试/不连点 → 只做被交代的事；进度/完成/失败经既有 `home_pet(action="computer", taskState="running|done|failed", totalSteps=…, text="≤120 字")` 回报，没做完别说完成。`home_pet(action="computer")` 的参数/回报方式不变（工具说明保持精简以守住 MCP schema 长度预算）。
- 不针对 QQ/微信/B站等某个软件写死脚本；**未适配的软件不保证都能成功**，看不懂/不知道下一步就停下问主人。
- 同时纠正 persona 里过期的「右键连点两下=立即收回」：现行为是再点一次菜单第 9 个「电脑权限」/托盘/页面收回并中止任务，右键不自动收回（与 §22 一致）。
- 这只是提示/流程约束（靠模型照做），程序强制的仍是租约/守卫/预算/暂停/审计与 DSH 自带审批；旧门禁顺序「非 main → 无/无效租约 → 任务暂停 → 步数用完 → 任务超时 → 主人在用键鼠 → 硬禁止 → 先问（含付费动作）→ 放行」及原测试断言均未改。

### 26.2 DSH 付费动作护栏（`paid_action`，先问）

- **触发**：`src/computer-policy.js` 新增规则 `paid_action`（risk=ask）——对 `cua_run_code` 程序文本与 raw `cua` 参数做关键词/动作标签筛查：
  - 中文：`付费/收费/计费/订阅/续费/开通/套餐/会员/专业版/高级版/旗舰版/加量包/额度包/积分包/点数包/余额不足/价格页/定价页/升级…（套餐|会员|订阅|方案|专业版|高级版）`；
  - 英文：`paid/paywall/premium/subscription/subscribe/membership/top up/recharge/add funds/buy more credits|tokens|quota|plan/upgrade to pro|plus|premium|ultra|max|team|business|plan|membership/get|go|switch to|try pro|plus|premium|ultra|max` 等；
  - 付费模型名：DSH 已接入/常见收费生成模型 `MiniMax/MuzeAI/Hailuo/Seedance/GPT-Image/DALL·E/Midjourney/Runway/Kling/PixVerse/Ideogram/Sora/Veo/Flux/Recraft/Leonardo`，以及模型/视频/生成语境下的 `H3`/`H3-Max`。
- **处理**：命中 `paid_action` → `PET_COMPUTER_APPROVAL_REQUIRED`（`actionKind: "paid_action"`），进现有 `pendingAsk`；主人在桌宠菜单权限页/控制台页面/托盘点「允许这一步」→ 宿主写一条绑定 actionKind + 租约 + 60 秒 + 单次的一次性 approval；**只放行当前这一步**，再调又要问；拒绝 → `PET_COMPUTER_APPROVAL_DENIED`。
- **优先导向受控通道**：错误/提示/persona/页面/菜单/气泡都写清——需要生成/转写/说话/唱歌/出图/出视频等付费能力，优先用 `home_capability` 受控通道（先估价、受三档额度限制、有账本）；主人在桌宠菜单/页面点的「允许这一步」**只是一次性确认当前这一步，不是金额封顶、不校验三档额度/账本、不代表额度足够**。
- **旧语义不放宽**：真正的付款词（充值/支付/付款/购买/下单/结账/收银台/缴费/转账等）仍先命中旧 `payment` 规则 → `PET_COMPUTER_BLOCKED` 硬禁止，不会降级成先问；`credentials`/`system_security` 仍硬禁止；`delete/install/system_change/external_send/login/privacy` 原分类不变。
- **审计**：沿用 `{at,event,actionKind?,result}` 白名单；只出现 `paid_action`/`new`/`pending`/`allow`/`deny`/`approved`/`PET_COMPUTER_APPROVAL_DENIED`/`PET_COMPUTER_BLOCKED` 等 token；不存、不回显命中原文/程序代码/按钮文字；`pendingAsk` 文件只存 `leaseId/actionKind/时间/签名`，也不含原文。菜单/页面标签：「付费模型/收费生成/开通套餐或订阅」。
- **实际能拦什么**：CUA 程序文本/raw 参数里出现上述关键词、模型名、按钮文字的调用，在租约/预算等旧闸之后、执行之前被拒并进入一次性确认；租约无效/暂停/步数用完/任务超时/主人在用时照旧先拒。
- **不能拦什么（残留风险，禁止宣传为绝对防绕过）**：这是对程序文本的关键词/动作标签**尽力筛查**，不是沙箱，也不是金额级/网络级支付隔离。模型可换说法（「那个蓝色按钮」「第二个模型」）、点坐标、拆成不含关键词的小步骤、用快捷键/新界面/新插件/外部脚本/浏览器其它页绕过；守卫不读屏幕、不知道当前窗口是不是 DSH，**无法把一次 UI 点击映射为单价/金额/封顶**，也不能查/扣三档额度或写账本；「允许这一步」不是金额封顶，批准后这一步在界面里实际花多少守卫管不住。账本只约束本项目可观测的 CUA 工具边界与受控通道；拦不住主人自己在 DSH 或其他软件里的消费、拦不住 DSH 后台自动 token 消耗（标题/压缩/心跳等），也拦不住有本机终端/文件权限的人直接调 API。对拿不准/未适配的 DSH 新付费入口按「不点、停下问主人」处理（靠提示+模型自觉+主人确认），不是程序识别全部付费入口。
- **未真机验证**：本轮不打开/不点真实 DSH 付费界面、不改 DSH 安装目录、不重启；真实界面上的分类/一次性确认/页面提示留 S10 主人维护窗口（见 `_work/P76/MORNING-DECISIONS.md`）。

### 26.3 可复用技巧（沿用现有技巧系统，不另造页面/存储）

- **提示**（persona + `home_skill` 描述）：动手前先 `home_skill(action="list"|"search")` 查已有技巧，按需 `read` 后照步骤做；成功完成一个通用软件任务后，可把确认有效的通用步骤用 `home_skill(action="write", kind="text")` 存/更新：适用软件/窗口特征、`whenToUse`（何时用，≤40 字）、步骤、验证点、注意事项、`tags`、`readers`（留空=只主循环/工作可读；要桌宠也读加 `"pet"`）。不要每次操作都写；不保存密码/验证码/密钥/令牌/聊天原文/隐私。技巧只是经验，不替代租约/审批/额度/预算，不会自动执行任意代码（程序层仍走原权限/开关/沙箱），不自动跳过确认。
- **`home_skill` 最小扩展**：`write/request` 新增可选参数 `whenToUse`（写入既有索引字段；既有 `tags` 数组现在写入时也随 MCP 透传）；不新增工具/动作/页面/存储/书号规则，技巧 v4 索引/读者/书号不变，正文仍按需读取、不整篇常驻提示。
- **保存前校验（纯函数）**：新增 `src/skill-sanitize.js`（`findSkillSensitivity`/`redactSkillText`/`inspectSkillPayload`/`SkillSensitivityError` 等）；`saveSkill()` 入口先校验 title/summary/whenToUse/body/code/tags/inputExample 等字段，命中明显敏感串（密码/口令、验证码/OTP、`Authorization`、`Bearer`、token/secret/api_key 赋值、`sk-…` 等密钥形态，以及显式「聊天原文/聊天记录/私聊记录/对话原文：…」标签或成段 `某人：…` 聊天转写）→ 抛 `SKILL_SENSITIVE`（HTTP 400，结构化 error/hint，**不写任何文件**、不回显敏感原文）。宿主 `social-v2-home-tools` 的 write/approve 接线同样返回该 400。
- **检索侧脱敏**：`normalizeEntry`（索引/列表/检索/渲染共用）对 title/summary/whenToUse 等文本做脱敏（`[已隐去]`）；`readSkill()` 返回前对 body/code 脱敏，旧数据里已有的明显敏感串不会被读出来/注入索引；索引写入前也经同一脱敏。只做确定性正则筛查，不理解语义：转述/改写/无标签的聊天隐私仍可能漏过，靠提示词与主人把关。
- **验证 / 回滚**：`scripts/test-pet-cua-paid-guard.mjs`（付费分类/先问/一次性/过期/类型不匹配/门禁顺序/审计不泄原文/真实 guard 接线/文案契约）与 `scripts/test-pet-skill-sediment.mjs`（保存通用软件技巧 → 索引/读者/读回正确；敏感样串被拒且不落盘；读侧脱敏；旧技巧/程序技巧回归）；`test-pet-computer`、`test-pet-s9`、`test-computer-step-budget`、`test-skill-*`、`test-agent-preset-patches`、`test-main-preset-contract` 等回归；前端四件；全量 `test-audit`。回滚 = `git revert` 本阶段提交（恢复 persona/patch/门禁/提示/UI 文案/技巧校验；不涉及数据迁移，真实 `data/pet/computer-*` 未动）。
- **未验（S10 真机清单）**：真实 DSH 界面里切到付费模型/点收费生成/开通套餐/订阅是否都被 `paid_action` 拦下并出现一次性确认提示（以及换说法/点坐标类绕过是否确实拦不住，用于向主人如实演示）；主人在真实菜单/页面/气泡看到的 `paid_action` 标签与「不等于金额封顶」提示；真实桌宠里完成一个未适配小软件任务并 `home_skill(write)` 存成技巧、下次 `list/search/read` 复用；真实 `home_skill` MCP 透传 `whenToUse/tags`（离线只验证到源码/处理函数与模块层）。
