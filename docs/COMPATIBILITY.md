# 兼容矩阵（COMPATIBILITY）

> 用途：一张表说清**本项目的各代**分别能跟**其他项目的哪些代/版本**一起跑；以及数据能不能升级/降级。
> 维护：每次发布、升级 DSH/SnowLuma/桌宠/Node、或改兼容代码后更新本页；状态**只写有证据的**。
> 证据放项目外工作区 `../_work/`、`docs/cases/`，或本页“版本来源”里列出的本机文件；不写 token/密钥。

## 0. 先约定“代”

- **0.x（surfcore 时期）**：本项目的前身，历史；数据和部分行为可迁，插件/接口不兼容。
- **1.0.x（GENZAI）**：当前代。1.0.0 起是正式发布线；当前 **1.28.0**（P71 已收口：DSH 0.3.0-rc.2 适配、Live2D 晃动、flash/表情/动作链、形态/大小/鲸鱼/飞行、情绪陪伴、CUA 电脑权限/多步任务、手机互通；2026-12-16 主人最终验收通过；未发布；本地 annotated tag `v1.28.0` 已打，`v1.27.0` 保留，仅本地、不 push/不发布）。
- **P28、P35…是开发轮次，不是“代”**，不要拿轮次当版本。
- 其他项目的“代”按它自己的版本线算（DSH 0.1/0.2、SnowLuma 1.x/2.x、桌宠 0.2.x…）。

## 1. 状态图例

| 符号 | 含义 |
| --- | --- |
| ✅ | 本机/门禁实机验证过（写明日期或证据） |
| 🟡 | 部分验证/按同代推定，尚未逐项实机 |
| ❓ | 未验证，不承诺 |
| ❌ | 不支持/不兼容 |
| — | 不适用 |

## 2. 主矩阵（本项目代 × 其他项目代）

| 本项目代 | DSH | SnowLuma | Node | 桌宠 / Electron | B站 接口 | 本地语音 | 云端语音 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **1.28.0（当前；P71 已收口，主人 2026-12-16 通过）** | ✅ `0.3.0-rc.2`（2026-12-15 P71-S1 本机实测；`runtime/primary-runtime/runtime.json` 的 desktopVersion） | 🟡 `2.4.0`（本机安装；3000/3001 未起时 QQ 收发不可用） | ✅ `≥22.13`（本机 24.22.3；DSH 自带运行时 24.22.3） | 🟡 本项目桌宠 P71 + Electron `45.0.0`：pro（`genzai-v4` hybrid：Live2D 实时层 + 帧包动作层 + 待机物理/微风）+ flash（Q 版帧包：17 动作/2 链）+ 8 夸张表情/pro 飞行 + pro/flash 形态与三大小（30–300%）+ 鲸鱼按本体全屏停靠 + 2D 飞行 + 水彩鲸隐藏形态 + 旧 P68/Q 版回退；隔离 Electron smoke（含 10 分钟可见/隐藏 soak 稳态 <400MB、DPI 100/150/175/200 离屏）；**真实宿主/桌面 + 完整重启 DSH 验收通过；CUA 已开启，真实多步任务逐项与真实手机未验** | 🟡 当前接口（未全真机） | ❓ 未锁版本（本机 voxd/GPT-SoVITS 未启动） | ❓ 火山「声音复刻 2.0」（未配/未验） |
| **1.26.0–1.26.1** | ✅ 当时 `0.2.2-rc.5` | 🟡 `2.4.0` | ✅ `≥22.13` | 🟡 本项目桌宠 P68 原创小鲸鱼 + P69 修复轮（Electron 45；P68 离线验证、P69 主人重启后验收基本通过）；P70 改动后真实宿主仍是旧进程形状，需完整重启 DSH | 🟡 当前接口 | ❓ | ❓ |
| **1.25.0** | ✅ 当时 `0.2.2-rc.5`（本机实跑；来自 `runtime/primary-runtime/runtime.json`） | 🟡 `2.4.0`（本机安装；3000/3001 未起时 QQ 收发不可用；2026-11-30 真机 QQ 交付成功） | ✅ `≥22.13`（本机 24.21.0） | 🟡 本项目桌宠 P67 + Electron `45.0.0`（Win11 本机 175% DPI 真机；DPI 100/150/200 离屏 smoke；脚/走/手势/眼睛/皮肤代码+离屏通过；**最终一次 DSH 重启 + R29 主人验收未做**） | 🟡 当前接口（未全真机） | ❓ 未锁版本（本机 voxd/GPT-SoVITS 未启动） | ❓ 火山「声音复刻 2.0」（未配/未验） |
| **1.7.0–1.14.0** | 🟡 当时 `0.2.2-rc.1` 窗口（P46–P56 各版按当时门禁；未在 rc.5 逐版实跑） | 🟡 `2.4.0`（本机在线） | ✅ `≥22.13` | ✅ 同 1.7.0 | 🟡 同 1.7.0 | ❓ | ❓ |
| **1.6.0** | ✅ 当时 `0.2.2-rc.1` 窗口 | 🟡 `2.4.0`（本机在线） | ✅ `≥22.13` | ✅ 同 1.7.0 | 🟡 同 1.7.0 | ❓ | ❓ |
| **1.5.0** | ✅ 当时 `0.2.2-rc.1` 窗口 | 🟡 同 1.5.0 | ✅ `≥22.13` | ✅ 同 1.5.0 | 🟡 同 1.5.0 | ❓ | ❓ |
| **1.4.0** | ✅ 当时 `0.2.2-rc.1` 窗口 | 🟡 同 1.5.0 | ✅ `≥22.13` | ✅ 同 1.5.0 | 🟡 同 1.5.0 | ❓ | ❓ |
| **1.0.9–1.0.10** | ✅ 当时 `0.2.2-rc.1` 窗口 | 🟡 同 1.4.0 | ✅ `≥22.13` | 🟡 同 1.4.0 | 🟡 同 1.4.0 | ❓ | ❓ |
| **1.0.0–1.0.7** | 🟡 当时 `0.2.2-rc.1` 窗口，未逐版实机 | 🟡 `2.x`（按 1.0.8 回看） | 🟡 `≥22.13` | 🟡 同 1.0.8 窗口 | 🟡 同 1.0.8 | ❓ | ❓ |
| **0.8.x（surfcore）** | ❌ 旧接口/旧插件不兼容 | ❌ 旧插件不兼容 | — 历史 | ❌ 旧桌宠接口 | ❌ 旧 `/api/social` 等已删 | ❌ | ❌ |

> 读法：同一行是一个“本项目代”，同一列是“其他项目”；单元格里的版本是**该代能配的范围/实测值**。
> 1.0.x 内部按“数据向前兼容 + 接口稳定”处理；不保证向 0.x 降级。

## 3. 其他项目各代细节

| 其他项目 | 代/版本 | 与本项目的关系 | 状态 | 边界 / 证据 |
| --- | --- | --- | --- | --- |
| DSH | `0.3.0-rc.4` | 当前实装宿主（P75-S4-R9 复核） | ✅ | 2026-12-19 只读核验：`app.asar` 根 `package.json`（`version=0.3.0-rc.4`，`dshBuildCommit=63fc956a…`）与 `runtime.json` 的 `desktopVersion` 一致；rc.4 已移除 `sessionController.inspect`、`session/create` 返回的 `sessionId` 可能≠请求 id（P75-S4-R9 已适配 `sessions.js`/调用方）；证据 `_work/P75/s4/R8.md`/`R9.md` |
| DSH | `0.3.0-rc.2` | P71-S1 适配基线（历史记录） | ✅ 当时 | 2026-12-15：`runtime.json` 的 `desktopVersion`；全量 `test-audit`、UI 四件、`install --check`、`test-pwsh-safety` 结果与运行期核对（插件/预设/客户端槽位/桥接 RPC）见 `../_work/P71/s1/COMPAT-AUDIT.md`、`R3.md`、`R4.md`；已被 rc.4 取代，仅作历史基线 |
| DSH | `0.2.2-rc.5` | 上一代基线（P70 及以前；历史） | ✅ 当时 | 当时 `runtime.json` 的 `desktopVersion`；P71-S1 起不再承诺兼容 0.2.2 |
| DSH | `0.2.x / 0.1.x`（其它） | 旧宿主 | ❌ | 本项目已按 0.3.0（现装 rc.4）接口写；旧版本不承诺（0.2.2-rc.5 仅作历史参考） |
| DSH | `0.3.x`（其它未逐一实测的小版本，含 > rc.4） | 后续版本 | ❓ | 未实机；`session/create` 的 `sessionId` 语义/`inspect` 有无以该版本文档与源码为准；升级后先跑 `test-audit` + 插件测试（`test-subsystem-session-create-rc4` 等） |
| SnowLuma | `2.4.0` | QQ/OneBot 运行时 | 🟡 | 本机安装；**当前 3000/3001 未监听 → QQ 收发不可用**；以桥接日志为准 |
| SnowLuma | `2.0–2.3` | 同 2.x 线 | ❓ | 未实机；接口按 OneBot v11 假定，未验证 |
| SnowLuma | `1.x` | 旧代 | ❓ | 未实机；若旧版协议差异大，需单独适配 |
| Node.js | `22.13+`（含 24.x） | 运行桥接/脚本 | ✅ | `package.json engines`；本机 24.21.0 |
| Node.js | `20.x` | 低于下限 | ❌ | `engines` 明确 `>=22.13.0` |
| Node.js | `25+` | 未验 | ❓ | 未实机 |
| 桌宠 `Mieksido/surfpet` | `feiyu-pet 0.2.3` | **已退役**（P66-R1） | ❌ 不再使用 | 旧整包备份 `_work/P66/old-pet/data-pet/`（可还原）；`data/pet/app` 已删，chat 历史保留 |
| 桌宠（本项目 P70） | `pet-app 0.1.0` 源码 + 运行期皮肤/模型/帧包/鲸鱼（不进 git） | 技能组「桌宠」 | 🟢 主人已明确通过（本地 annotated tag v1.27.0 已打，仅本地，未 push/未发布） | Electron 45；新皮肤 `genzai-v4`：`skin.backend=hybrid`（Live2D 实时 Idle/视线/5 方向转头/表情/口型 + 帧包 22 条动作/兜底），运行期贴图 `texture_00` 2048、`texture_01/02` 256；隐藏形态 = 主人原创水彩鲸，旧矢量鲸可 `style.txt=vector` 回退；旧 P68 `genzai-whale`、Q 版 `ds-whale-girl`、aboutme 保留回退；回退链 `genzai-v4 → genzai-whale → aboutme → mesh`。隔离 smoke 矩阵 26/26、DPI 100/150/175/200 离屏通过；第一版 10 分钟隔离 soak 可见 397.7MB / 隐藏 301.9MB；**最终 fix9 S12 R3**：可见 344.0MB <400、隐藏仅 t=0 420.9MB >400（按 A 接受）、30s 后稳态均 <400（**隔离临时数据 + 真实运行期素材，不是真实桌面长驻**）；修复后关键回归 17/17、脚本 32/32；主人已重启桌宠（PID 38616）验收 fix9 并明确通过；**Win10/真实双屏/中文 IME/4K·DPR3 未验**；`_work/P70/` |
| 桌宠（本项目 P67/P68） | `pet-app 0.1.0` 源码 | 技能组「桌宠」 | 🟡 | Electron 45；Win11 本机 175% DPI 真机；P68 默认 = 主人原创分层立绘烘的 22 clip 帧包（10 动作 + 5 方向 + 6 表情 + 1 口型，运行期 `data/pet/packs/<id>/`，不进 git），aboutme 站姿帧包仍可回退，A8 桌前 Live2D 仍可选；P67 的脚/走/手势/眼睛/皮肤代码 + P68 气泡/鲸鱼/烘帧离屏通过；**最终 DSH 重启 + 主人验收未做**；**Win10 未验**；电脑权限 S6 deferred P68；清单 `_work/P67/RESTART.md`/`ACCEPT.md`、`_work/P68/` |
| PSD2Live（开发期工具） | `3.11.0` windows-x64-portable-ffmpeg | 桌宠形象的自动绑定/物理/动作（**只在本机做素材，不是运行依赖**） | 🟡 可用但有已知崩点 | **GPL-3.0，不进仓库/发布包/不随包分发**：`replay.mjs` 与 `assets/pet-character/v4/tools/s3/*.py`、`assets/pet-character/v4/fix/**/*.py` 只通过其本机 MCP HTTP 接口发操作（外部路径改环境变量），不复制/链接/修改其代码。崩点：同一会话连续 `motion_put` 约每 3–4 次进程直接消失（MCP `WinError 10054/10061`，无转储、与 clip 长度/关键帧数无关；`project_save`/22 条导出连跑不崩），绕过＝每 3 条停一次 → 重启 → `project_open` 续跑。moc3 导出有损：P68 78 losses（72 structure + 6 parameter_grid）、P70 第一版 **91 losses**（84 structure + 7 parameter_grid）、修复轮长 ID 改短/materialize 后最终 **7 losses**（parameter_grid 近似），核心参数/物理可用但不等价于工具内部，未在 Cubism Editor 验证 |
| See-through（开发期工具） | 本地 WebUI（上游 Apache-2.0；本机 E 盘开发目录，不入库） | 单张立绘 → 分层 PSD（**只在本机做素材，不是运行依赖**） | 🟡 本机可用 | P70 用本地 1024 输出（显存 8GB 级机器；网页 1280 版因缺水柱/凉鞋/头饰杂块被弃用）；**工具源码/模型/安装包不进仓库、不进发布包**；仓库只留源图/定稿 PSD/脚本/说明。P70 拆件输入 `_work/P70/art/input/v4-main-square.png`（1535² 纯白底）不随包 |
| Electron（桌宠运行时） | `45.0.0` | 桌宠运行 | ✅ | `data/runtime/electron-v45.0.0`；启动/隐藏 smoke/soak 通过；只对桌宠进程 `--no-sandbox` |
| Electron（DSH 宿主） | `44.7.0` | DSH 自带 | — | 不是本项目依赖；只作环境记录 |
| B站 平台接口 | “当前” | 动态/评论/直播/观看历史 | 🟡 | `tools/bili.mjs` 44 条命令 + help；真机登录/发布未全跑 |
| 本地语音 | GPT-SoVITS / voxd / Piper | 可选本地 TTS | ❓ | 版本由语音包决定；本机当前未启动（8765 不在） |
| 云端语音 | 火山「声音复刻 2.0」 | 可选云端 TTS | ❓ | 端点/资源 id 预置；未配/未验 |
| Numen BRAIN（MC 模组 MCP，P80） | 本机安装 `127.0.0.1:8765/mcp`，协议 `2025-03-26` | 游戏子系统 MC 面的手和眼 | 🟡 代码级，真机未验 | 只用 MCP Streamable HTTP（`initialize` → `notifications/initialized` → `tools/list` → `tools/call`，维护 `Mcp-Session-Id`，JSON/SSE 双解析，会话过期重连一次）；**15 个工具名只在账本里见过 7 个**，适配器按 `tools/list` 的 inputSchema 运行时自适应，名字对不上回 `GAME_ACTION_UNSUPPORTED` 不乱调；BRAIN token 只从 env/本机加密配置读（磁盘只有 hash）；世界/坐标/背包没有就不填、画面没有就 `available:false`；**真机一局未跑**（`_work/P80/s7/REPORT.md` §3） |
| Mindustry 伴生模组网关（P80） | v0.4.5 协议 `/v1/*` | 游戏子系统 Mindustry 面的手和眼 | 🟡 仅离线 mock | `GET /v1/{health,state,brief?delta=1,detail,recap,catalog,screenshot}` + `POST /v1/{action,mode}` + `GET /v1/events/recent` 长轮询；动作只放 transfer（`deposit`）/ build（方块白名单，不含核心/处理器/大型武器）/ `repair`（`repair_buildings`）/ stop（`hold`），**永不调用 `/v1/takeover`、`/v1/resume`**（会抢主人操作）；截图在无头下 501 → `available:false` 不伪装画面；**动作语义/截图/`task_done` 结算/建造成本/坐标校验全部只有 mock 证据，真机未验**（`_work/P80/s7/REPORT.md` §4） |
| tiny-pinyin | `1.3.2` | 已入库搜索库 | ✅ | `src/vendor/tiny-pinyin.js`；MIT |

> 桌宠 P67 补充：本机 **Win11 x64 / 175% DPI** 真机运行（内容区固定 300×340，按 DPI 背板放大）；
> DPI 100/150/200 的离屏 smoke 通过（`smoke --scenes=…dpr1,dpr15,dpr2`）；**Win10 未真机验证**，不写“支持”。
> 多屏位置是纯逻辑 fixture（`test-pet-geometry`、smoke `multiscreen`），本机只有 1 块屏，真实双屏/拔屏待有副屏再验。
> `prefers-reduced-motion` 时逐帧后端停在当前帧；帧包/A8 模型/Cubism Core 不进 git/发布包。
> Electron 45（桌宠）与 Electron 44.7（DSH 宿主）是两个进程，互不替换。电脑权限（S6）**deferred P68**，菜单灰入口只说明。
> 桌宠 P68 补充（2026-12-14）：形象换成**主人原创**分层立绘烘的 22 clip 帧包（帧包运行期在 `data/pet/packs/<id>/`，
> 不进 git；`git ls-files data/pet` 必须为 0），aboutme 仍可回退。**开发期工具 PSD2Live 3.11.0（GPL-3.0，不进仓库）
> 的 `motion_put` 崩点**：同一会话连续调用约每 3–4 次进程直接消失（MCP `WinError 10054/10061`，无转储、与 clip
> 长度/关键帧数无关；`project_save` 与 22 条导出连跑从不崩），绕过＝每 3 条停一次 → 重启 → `project_open` 续跑；
> 属**制作期**问题，桌宠运行时不依赖 PSD2Live（只读烘好的 VP9 WebM）。离屏气泡/鲸鱼/烘帧门禁全绿；
> **中文 IME 真机、Win10、真实双屏/拔屏仍未验**。
> 桌宠 P70 补充（2026-12-15）：新皮肤 `genzai-v4`（hybrid：Live2D 实时层 + 帧包动作层）+ 水彩鲸隐藏形态 + 旧 P68/Q 版/矢量鲸回退；
> 运行期贴图 2048/256 是为把 10 分钟可见峰值从 641.6MB 压到 397.7MB 的取舍（S3 4096 原件与运行期 4096 备份保留），
> 重装/重导模型会覆盖回 4096；P70 当时 DSH 基线仍是 `0.2.2-rc.5`、**未升级**（P71-S1 起以 0.3.0 为准；P75-S4-R9 复核现装 `0.3.0-rc.4`）；真实宿主仍需完整重启 DSH 才加载新路由/前端/桌宠壳，
> 真实桌面 10 分钟长驻、真实 4K/DPR3、真机 DPI 目检、Cubism Editor 等价性未验。

## 4. 本项目代际之间（升级/降级）

| 从 → 到 | 数据 | 插件/接口 | 说明 |
| --- | --- | --- | --- |
| `0.x` → `1.0.x` | ✅ 可迁 | ❌ 不兼容 | prompt v1→27、技巧 v3→v4、记忆 P25、角色卡/人格卡有迁移链；旧插件/旧 HTTP 接口已删 |
| `1.0.0` → `1.0.7` | ✅ 向前兼容 | ✅ 接口稳定 | 无强制数据迁移；P33/P34/P35 只改行为/文档/清理 |
| `1.0.7` → `1.0.8` | ✅ 向前兼容 | ✅ 新接口只增不改 | P37 只加本地文字 provider/页面/工具；旧配置缺 `localText` 时读默认，不影响云端 |
| `1.0.9` → `1.0.10` | ✅ 向前兼容 | ✅ 新接口只增不改 | P39 只加工具结果预算/交接槽/上下文卡；旧配置缺 `contextBudgetTokens` 等按 30/35 万默认；工具旧详细形状走 `detail`/`view=full` |
| `1.2.0` → `1.3.0` | ✅ 向前兼容 | ✅ 新接口只增不改 | P42 B站 看视频抽帧/回图/缓存搬 `<数据根>/shots`；旧 `~/.dsh/shots` 不自动搬、不静默删 |
| `1.3.0` → `1.4.0` | ✅ 向前兼容（`data/paint/` 只读迁移） | ✅ 新接口只增不改 | P43 画画 v2：旧 `data/jobs.json`/`usage.json` 首次启动只读迁移到 `data/paint/`，原文件保留；旧 `/api/paint` 返回兼容（缺 library/storage 时页面回退）；画画会话 g2→g3、提示词 registry 27→28 自动补画画段 |
| `1.4.0` → `1.5.0` | ✅ 向前兼容 | ✅ 新接口只增不改 | P44：registry 28→29 自动补 `self-who`/`self-unity`；当前角色 29 段旧出厂覆盖按 hash 删除、6 段用户覆盖确认后全改；preset 身份块第一人称；完全重启 DSH 后生效 |
| `1.5.0` → `1.6.0` | ✅ 向前兼容（R9 自动迁移；先备份） | ✅ 新接口只增不改 | P45：registry 29→30、5 个 `spine-*` 并入（111 段）、六面九节；11 个旧段 `retired`（定义保留）；`subsystems.<id>.mode` 三态；R9 `apply.mjs` 留 `prompt-modules.v29.bak`；三态开关启动同时写 `enabled+mode`；R10 真机未验 |
| `1.6.0` → `1.7.0` | ✅ 向前兼容 | ✅ 新接口只增不改 | P46：新增 `home_console_say`（main-only，`TOOL_GENERATION` 2→3，旧主会话自动归档一次）；短时新增 `key=console`；新增 `memory-v2/console-log.jsonl`、`subsystems/console-inbox.json`（都不是旧数据迁移）；不改 `prompt-modules.json`；旧 `transientLines` 键保留但不再显示 |
| `1.7.0` → `1.15.0` | ✅ 向前兼容（自动迁移；旧根保留回退） | ✅ 新接口只增不改 | P47–P56：prompt registry 30→39 自动迁移（更老 store 走 `scripts/upgrade-prompt-modules.mjs`）；`data/video`/`data/music` 只复制迁移、旧根可回退；`data/mobile` 新目录（默认不建，删整目录=重配对）；新增工具 `home_music`/`home_qq_note`/`home_mobile_send`；详见 `CHANGELOG.md` 1.8.0–1.15.0 |
| `1.15.0` → `1.16.0` | ✅ 向前兼容（不迁移、不重建） | ✅ 协议 `v:1` 只增不改 | P57 手机端二代：`data/mobile/` 原样用（已配对设备不重配、服务端身份不轮换）；`mobile` 配置只补缺失键（`remote.*` 默认关、`replyWindowMs=3000`、`imageMaxBytes` 已有值不改）；旧 PWA 缓存页仍能聊天/收图；8MB 老图仍可上传；`home_mobile_send` 不变。逐项见 §4.1，门禁 `scripts/test-mobile-upgrade.mjs` |
| `1.16.0` → `1.24.6` | ✅ 向前兼容（不迁移、不重建） | ✅ 接口只增不改 | P57–P66：手机端二代、PC 前端收口、桌宠底座（`data/pet/` 旧文件读默认/自动迁移；`data/pet/chat` 保留；工具代际 7→8） |
| `1.24.6` → `1.25.0` | ✅ 向前兼容（默认值补全，不删旧字段） | ✅ 新接口/工具只增不改 | P67 桌宠：`settings.json` 新增 `behavior`/`autonomy`/`skin`/`eyes.summaryIntervalMs`/`talk.statusBubble` 等段（缺省读默认；单次 v1→v2 菜单迁移已幂等）；默认 `scale=0.9`、`autoStart=true`；`home_eye` 新工具 + `home_pet` 扩 14 动作（`TOOL_GENERATION` 8→9，旧主会话按代际归档，需完全重启 DSH）；`/pet/skin`、`/pet/move|pose|expression|selfie|status` 新路由；A8 模型/Cubism Core 只在运行期 `data/pet/`；不删 `data/pet/chat`；电脑权限 S6 不注册工具 |
| `1.25.0` → `1.27.0` | ✅ 向前兼容（不迁移、不重建；新增运行期目录与字段） | ✅ 新接口/工具只增不改（当时工具代际仍 9） | P68 原创形象/气泡 + P69 修复轮 + P70 中国风夏装：`data/pet/skins|packs|models/genzai-v4/`、`data/pet/whale/` 为新增运行期目录（不进 git，缺省走旧回退）；`settings.skin` 增加 `backend=hybrid`（旧值 `auto/frame/live2d` 照旧；旧皮肤规则保留）；`data/pet/settings.json` 本机只改 `skin.id`/`skin.backend`（改前备份）；`/pet/status` 输出新增字段（旧字段保留）；页面新增皮肤下拉/预览/诊断；`genzai-v4` **代码默认不硬编码**（新装机器没有运行期素材仍用现有皮肤）；旧 P68 `genzai-whale`/Q 版/aboutme 可切回。运行中失败自动回退链在 `genzai-v4 → genzai-whale → aboutme → mesh`，不改写 `settings.json`；需完整重启 DSH 加载宿主/路由/前端改动 |
| `1.27.0` → `1.28.0` | ✅ 向前兼容（不迁移、不重建；用户数据不动） | ✅ 新接口/工具只增不改（工具代际 9→10：新增原生 `cua_run_code`；`home_pet` 动作 +`form`/`computer`；手机协议 `genzai-mobile/v1` 只增 `pet.*`） | P71：DSH 基线 0.3.0-rc.2；`data/pet/` 新增 `formSizes`/`computer` 设置、`computer-lease.json`/`computer-task.json`/`computer-audit.jsonl`/可选 `chains.json`；`data/mobile/pet-assets/` 新增（不进 git）；`settings.scale` 迁移为 `formSizes.pro`；`talk.proactive` 默认开、`autonomy.*` 新开关默认开且可关；`ui-cua` profile 保持关直到重启后主人现场启用；旧皮肤/旧后端/旧字段/旧客户端回退保留。完整重启 DSH + 桌宠后生效（`_work/P71/ACCEPT.md`） |
| `1.0.10` → 未来 `1.0.x` | 🟡 | 🟡 | 按“数据向前兼容、接口尽量稳定”处理；每次发布前更新本表 |
| `1.0.x` → `0.x` | ❌ 不支持降级 | ❌ | 用 `data/backups` 或整体复制 `data/` 回滚；不要直接换旧代码读新数据 |
| 同代多实例 | — | — | 同机可存放多份，但同一时间只能跑一套（QQ 单会话、3100、preset/工具冲突） |

### 4.1 `1.15.0` → `1.16.0` 手机端升级矩阵

> 门禁：`node scripts/test-mobile-upgrade.mjs`（旧数据 + 新代码，临时数据根，不写项目 `data/`）。
> 升级动作：**没有迁移步骤**——`data/mobile/` 原样用；唯一变化是 `mobile` 配置读时补缺失键（写回只补缺、不改已有值）。

| # | 兼容面 | 1.15.0 的东西 | 1.16.0 的行为 | 证据 |
| --- | --- | --- | --- | --- |
| ① | 已配对设备 | `devices.json`（1 台 Android，含墓碑） | 原样读；旧设备钥匙直接握手，不用重新扫码；服务端身份 `server-keys.json` 不轮换（指纹/公钥/createdAt/文件字节不变）；握手只更新 `lastSeenAt` | `test-mobile-upgrade` 旧设备握手组 |
| ② | 协议 v1 | 握手 hello `{v,deviceId,clientNonce,ts}`、信封 `{v,sid,dir,ctr,ts,ct}` | 形状与 `VERSION=1` 不变；新动作只追加；未知动作仍回 `MOBILE_ACTION_UNKNOWN`；`status`/`sync`/`send` 旧请求照旧 | 同上协议组 |
| ③ | 旧 PWA 缓存页 | 不认识 `pacing`/`works.list`/20MB | 旧 `send` 仍拿 ack、旧 `sync` 游标照回、`{action:'download', id:imageId}` 仍能收图；新字段只在响应里追加，旧页面忽略 | 同上旧页聊天/收图组 |
| ④ | 旧 `bridge.json` | `mobile` 缺 `remote`/`replyWindowMs` | 读时补默认（`remote.enabled=false`、`remote.allowTailnet=true`、`replyWindowMs=3000`）；已有 `port`/`imageMaxBytes=8MB` 等**不改**；保存只替换 `mobile` 块，DPAPI 密文与其它键原样保留 | 同上配置归一/保存组 |
| ⑤ | 8MB 老图片 | 1.15.0 默认上限 8MB | 新默认 20MB、硬顶 24MB，8MB 上传/下载仍逐字节一致；旧 `imageId` 下载不需要 `worksId` | 同上 8MB 组 |
| ⑥ | `home_mobile_send` | `TOOL_GENERATION=7（当时；现为 8）`、只给 main、list/send/recent/status | 工具代际仍 7（当时）、权限不变、回环接口动作清单不变、响应无路径/令牌 | 同上工具/接口组 |
| ⑦ | 电脑端页新字段 | 旧网关没有 `app`（安卓壳更新行）与设备 `online` | 新页面按可选处理（`app=null`、缺 `online` 当离线）；旧网关/旧响应不会让页面炸 | 同上页面/路由静态组 |

### 4.2 DSH 历史基线 `0.2.2-rc.5` → `0.3.0-rc.2` 适配（P71-S1；GENZAI 1.28.0 起以此为准）

> 只列影响面与处理；逐版升级指南的读/跳过清单、运行期证据与门禁结果见 `../_work/P71/s1/COMPAT-AUDIT.md`、`R3.md`。**不再承诺 0.2.2 兼容**。

| 面 | 0.3.0-rc.2 的情况（依据） | 本项目处理 |
| --- | --- | --- |
| webServer 路由鉴权 | 历史版本 0.2.2-rc.2 起 `register` 默认 `auth:'required'`，0.3.0 相同；`connection.requestRejection` 已不存在 | 5 个独立令牌前缀（pet/local-text/paint/music/mobile）显式 `auth:'anonymous'`，由各自 `x-*-token` + 回环校验把关；设置页 API/扩展/health 显式 `auth:'required'`；旧 `requestRejection` 分支不再承担鉴权 |
| 工具改名 | v0.2.3-alpha.2：`dsh-tool-office` → `dsh-tool-document`，`office_render/convert/recalculate` → `document_*` | `src/tool-scope.js` 新增 `DOCUMENT_TOOL_NAMES`，与 `office_*` 同一 profile 规则放行/隐藏；旧名保留（0.3.0 仍对老会话声明） |
| 文件工具默认 | v0.2.3-alpha.2：`dsh-tool-fs` 的 `apply_patch` 跟随 `edit` 默认开启 | `apply_patch` 纳入 `LOCAL_TOOL_NAMES`（工作/开发保留）并进通用隐藏名单，schema/guard 同源 |
| 工具面新增/改名 | 0.3.0-rc.2 实装扫出 `cordis_inspect`（替代 list/query）、`plugin_market`、`session_*`、`terminal_*`、`timeline_read`、`user_terminal_*` | 加入 `RESTRICTED_TOOL_NAMES`（QQ 与子系统隐藏）；按 0.3.0 实装移除已不存在的旧名（扫描 380 包 / 70 个工具名：悬空 0、漏网 0）；执行期白名单仍 fail-closed |
| sessionController | 0.3.0 与以前的 0.2.2-rc.5 均无 `inspect`（项目已有降级路径）；`create/prompt/selectModel/rename/cancel/updateQueue/state/resolveAgent` 仍在 | 不改；既有降级行为保持 |
| Session prompt 内容 | `SessionPromptRequest.content` 的图片块字段是 `mediaType`（以前的 0.2.2-rc.5 与 0.3.0 一致；0.3.0 runtime schema 实测） | `subsystems/sessions.js` 把内部 `mimeType` 翻译成 `mediaType` 再交给 DSH；控制台/手机图片投递按 DSH 契约工作 | `test-mobile-chat` |
| presets / MCP | `dsh-agent-preset`（id/plugins/…）与 `dsh-mcp-client` 配置未变；0.3.0 下 7 个 GENZAI 预设已加载 | 无改动；bundle patch 照常 |
| 客户端 | React 19；slot 根节点包装变化（v0.2.3-alpha.2） | GENZAI 只用 React hooks + `slots`/`theme`；运行期 `sidebar.panellist`/`settings.section`/`main` 三个槽位 occupant active |
| 运行时 | v0.2.3-alpha.1 起 DSH 要求 Node 24.22.3+（或 26.13.1+） | 桌面自带 24.22.3；GENZAI 自己的 `engines` 仍 ≥22.13（桥接/脚本） |

> 未验：完整重启 DSH 后的真机核对（清单见 `../_work/P71/s1/R4.md`）；Win10/真实 4K/双屏等旧未验项照旧。

## 5. 版本来源（本机证据）

| 项 | 来源 |
| --- | --- |
| GENZAI | `package.json` / `plugins/dsh-genzai-sim-agi/package.json`（1.28.0，P71 已收口、主人最终验收通过；最新本地 tag 以 `PROJECT-STATE.md` 为准） |
| DSH | `resources/runtime/primary-runtime/runtime.json` 的 `desktopVersion`（现装 0.3.0-rc.4）；`AGENTS.md` 同口径 |
| SnowLuma | SnowLuma 安装目录 `package.json` / `release.json`（2.4.0） |
| 桌宠 | `plugins/dsh-genzai-sim-agi/pet-app/package.json`（0.1.0，本项目） |
| Electron（桌宠） | `data/runtime/electron-v45.0.0/` |
| Node | DSH 自带运行时 `node -v`（本机 24.22.3；DSH 0.3.0 要求 24.22.3+ 或 26.13.1+）；`package.json engines`（GENZAI 自己的桥接/脚本 ≥22.13） |
| tiny-pinyin | `src/vendor/tiny-pinyin.js`（1.3.2，MIT） |
| 语音/平台接口 | 无固定版本；以语音包/平台当前接口为准 |

## 6. 维护规则

1. **发布前**：确认本页与 `README.md` 的目标版本、`package.json` 的依赖一致；不一致先改本页。
2. **升级依赖/宿主**：先跑 `test-audit` + 插件测试 + 安装器 `--check`，再把状态从 🟡/❓ 改成 ✅；没跑就保持 ❓。
3. **不改历史结论**：旧代结论保留（例如 0.x 行），只补日期/证据，不把“未验”写成“通过”。
4. **证据位置**：本机版本文件（见 §5）、项目外 `../_work/` 报告、`docs/cases/`；不写 token、账号、密钥。
5. **新增其他项目**：先在 [`PROJECT-BOUNDARIES.md`](PROJECT-BOUNDARIES.md) 登记“借了什么/许可/是否分发”，再来这里加一列。
