> 本文件保留 **1.x 发布记录**。0.x、`[Unreleased]`、`[未发布]` 的历史已归档到
> `_work/archive-2026-11-28/CHANGELOG-surfcore-era.md`（P75-S8 起冷存到 `E 盘冷档 genzai-backup/P75/2026-12-19\_work\archive-2026-11-28\CHANGELOG-surfcore-era.md`，见工作区 `_work/ARCHIVED-P75-S8.md`）；需要追溯时去那里看。

## 2.1.0（2026-12-22，P80；GitHub **正式版（Latest）**）

> 一句话：2.1.0 是「她多了一双手、一张嘴、一个游戏房」——**出片**（Tela H3 本地视频引擎）、**说话**（Mirli + 她自己的声音）、**唱歌**（ACE-Step 歌曲不再是「未配置」）、**游戏**（第七个子系统，默认关、标「实验」）。
> **状态**：2026-12-22 已发布为 GitHub **正式版（Latest）**：tag `v2.1.0` → 公开提交 `7665c05e`，Release 含 Windows zip / `.sha256` / `update-manifest.json`；全量 871/871。下面逐条只写「做到什么程度 + 证据在哪」，未验的如实标着，不写「通过」。

- **出片：画画页加「视频引擎」**（Tela H3）——`paint_video` 增 `engine`（`auto` / `comfyui` / `tela`，默认 `auto`），页面可切、Tela 有状态卡（已就绪/未配置/不可达 + 原因 + 刷新）、任务与成片带引擎徽标。**同一个单队列 + 同一把 GPU 租约**，两个引擎不会同时抢 8GB 显存；排队时说清在等谁；`auto` 只在 Tela 就绪且 ComfyUI 不可达/忙时选 Tela。取消 = 结束**本次自有进程树**（不按进程名杀，不动主人开着的程序）；失败统一 `TELA_NOT_CONFIGURED`/`TELA_UNAVAILABLE`/`TELA_OOM`/`TELA_TIMEOUT`/`TELA_BAD_OUTPUT`。**未验**：经适配器/`paint_video` 的真机出片、取消、`auto` 选择（直接 CLI 已真机出 640×384/39 帧/带声，峰值 7.12 GiB）。
- **说话：发声页接 Mirli**（`local.mirli.tts`）——`mirli-voxcpm2`（48kHz，默认音色）与 `mirli-cosyvoice3`（24kHz，参考音频克隆）；按需启动器（并发去重 → 探测 → spawn → 轮询 → 超时只清自有进程树；端口被非自有进程占用就 `MIRLI_PORT_BUSY`，**零 kill**）；两把请求头（回环 `host` + `x-soundbox`），错误映射成 `CAPABILITY_*` + 人话。**未验**：经适配器的 `speak`、取消、按需启动/停止（VoxCPM2 3.52s/48k 与 CosyVoice3 克隆 4.02s/24k 已由直接冒烟验过）。
- **她自己的声音：音色档案**——参考音频存 `data/characters/<id>/voice/`（只存相对路径），≤60 秒 / ≤10MB、WAV 优先；替换/删除进 `voice/recycle/`（可恢复）；`reference_text` 必填（Mirli 契约），缺就明确失败、不硬建 clone；主人路由 `GET/POST/DELETE /voice/profile`（回环 + 同源 + DSH 鉴权 + 仅主人），页面卡可上传/替换/删除、试听地址没返回时**不放假按钮**。
- **唱歌：`song` 不再「未配置」**——新增 `local.comfyui.song` 适配器，走画画单队列委托 ComfyUI 的 **ACE-Step 1.5** 工作流（30–120 秒，可带歌词/人声）；旧 `local.audiocpp.song` 保留为未配置备选、**不删不冒充**；**`sing`（用她的音色唱指定歌词）仍如实未配置**，不拿说话/歌曲顶替。无界工作台侧的小补丁有备份、可一键还原。**未验**：人工听感（真机已出 20.04s/48kHz/双声道 mp3）。
- **冒烟**：MOSS 分人**真跑通过**（合成双声线 16.11s → 2 个 speaker、4 段带时间码；`VERIFICATION.verified=true`，门禁要求「有真跑 pass 证据才许 ready」）；**真人分人准确率、长音频/噪声/重叠仍未验**。ComfyUI 真出图**已补跑**（共享模型路径接通后 `image-qwen21` 出 1024×1024 PNG）；Tela 出片已真机；**经画画子系统派单出图/出片仍未验**。
- **第七子系统「游戏」（默认关、标「实验」）**——catalog 第七项 `game`，界面「游戏」页；MC（Numen MCP）与 Mindustry（伴生网关）各一个常驻会话 `subsystem:game:mc|mindustry`，**同一时间只活跃一局**；她是**队友/参谋/观赏**三档（默认队友），**不代打、不操控玩家本体、不模拟键鼠**；工具面第三种前缀 `mcp__game__*`（10 个工具，独立 `src/mcp-game-server.js`），`home_game` 只给主循环（起停/切换是主人的控制面）；额度从七桶到八桶；提示词加 game 面（12 段/20 段布局/4 场景，registry 版本 +1）；`TOOL_GENERATION` 16→17。**已落地**：真适配器（MC 走 Numen BRAIN MCP，运行时按 `tools/list` 的 inputSchema 自适应；Mindustry 走伴生网关 `/v1/*`，动作只放送资源/建小结构/维修/停止，永不调 takeover/resume）与游戏页（`16n-game.js`：状态头 + 两张对称游戏卡 + 折叠设置卡 + 事件流/复盘 + 三档身份，起停/切换/保存都走站内确认）。宿主接线（`lib/index.js`/`supervisor.js`）已合并；**未验**：MC/Mindustry 真机一局（MC 按主人选择跳过）、事件流/真人复盘；离线证据见 `_work/P80/s6|s7|s9/`。
- **文档与门禁**：新增 `docs/TOOL-SURFACE.md`（三套工具前缀 + 每 profile 拿什么）；全站「六子系统」→「七子系统」（历史句标「当时」）；`docs/SUBSYSTEMS.md` 加 §14 游戏、`GENZAI-SETTINGS.md` 加 §4.2 游戏配置；`tests.manifest.json` 重生成（新测试纳入）；`test-capability-map` / `test-capability-tool-surface` 把 `home_game`、`mcp__game__*`、`game` profile 纳入合法面。
- **发布形态**：**GitHub 正式版（Latest）**。Release `v2.1.0` 提供 Windows zip / `.sha256` / `update-manifest.json`；公开树扫描 0 命中。APK 未构建。

## 2.0.1（2026-12-21，发布后收尾；GitHub **正式版（Latest）**；2.0.0 留作历史）

> 一句话：2.0.0 是「能装、能用、能更新」，2.0.1 是**把发布后留下的尾巴收干净**——页面说真话、文案说人话、品牌换成新水彩鲸，并补上三道门禁防止同类问题再长回来。**只修不加功能**，不迁移数据；APK 补发 2.0.1（同签名可覆盖）。

- **三条已知问题修复**（2.0.0 验收时记下的，逐条有复现与断言）：
  - **诊断页 DSH 版本提示**：停在旧版本口径。→ 明确以 `0.3.0-rc.4` 为已验证版本，显示「当前 0.3.0-rc.4（已验证）」；版本不同则显示「当前 X；本插件只在 0.3.0-rc.4 上验证过（电脑操作等 0.3+ 能力依赖该版本）」，读不到时保持中性「无法确认」，不冒充已验证。
  - **工作页路径**：直接显示 `$GENZAI_PROGRAM\_work` 这类环境变量占位。→ 新增**只用于展示**的路径格式化器（程序根显示为「程序目录」，数据根仍按原脱敏规则），页面显示「程序目录\_work」；日志/接口脱敏 `maskPath` 与 `masked` 字段语义不变。
  - **同类保护页桥接提示**：桥接进程在跑、只是控制台连不上时，仍提示「桥接没在跑」。→ 桥接状态增加「进程活着 / 端口可达」两个实况字段（旧的 `running` 语义不动，开关页/启动弹窗不受影响），页面按**三态**说话：正常运行、进程在但控制台连不上（检查端口/token）、未连接（保存只写配置）。
- **文案与设计一致性**：
  - **用户可见文案不再出现工单号**（`S3/S4/S5/S7/R10/R13` 这类）与技术词（`home_*` 工具名、`inner-state`、`reserved2`、`FEATURE_DISABLED`、`$GENZAI_PROGRAM` 等），改成功能名/人话；手机详情页 13 条过期「XX 轮接入」死文案清空，未知页面走中性空态（连带删掉 `skeleton()` 死兜底）。
  - **内联 px 收尾**：`src-ui` 内联样式里 `<20px` 的散值与 `1px` 边框收进既有 token（`--qbw-space-*`、`--qbw-border*`），宽度常量保留；3 处硬编码 hex 改用 token。
  - 桌面/手机受影响的卡片恢复等宽、对齐与统一状态色；截图矩阵无横向溢出、无新风格。
- **安全**：桌宠 Electron 运行时**下载后先校验 SHA-256 再解压**（哈希钉死官方 45.0.0 win32-x64 zip，两条镜像同口径；不一致删临时文件、报 `ELECTRON_HASH_MISMATCH`、不解压），解压不再拼接 PowerShell 字符串（消除单引号注入面）；`npm install` 改走 `process.execPath + npm-cli.js` 且 `shell:false`，找不到 npm-cli 明确失败、不回退到 shell。
- **安装路径兼容（S11，发布前必修）**：真实用户把 DSH 装在自定义目录（如 `<盘符>:\develop\Deepseek`）时，一键安装第一步就找不到 Node、pnpm 兜底路径不存在、`setup-dsh` 也找不到 `dsh.cmd`——根因是安装器（Node / pnpm / CLI）只认一套写死候选路径，而自定义安装时这三样都在 `<安装根>\resources\runtime\…` 且不在 `PATH`。→ 新增共享解析器（`DSH_DIR` / `DSH_INSTALL_DIR` / `DSH_DESKTOP_DIR` / `DSH_ROOT` / `DSH_APP_PATH` → **向上遍历所有祖先** → 注册表卸载项 → 常见目录），`install.mjs` / `install.ps1` / `resolve-node.cmd` / `setup-dsh.mjs` 四个入口同源，并给显式出口 `--dsh-dir` / `-DshDir`（绿色/解压版没有注册表项也能用）；**没有 npm 时用 DSH 自带 pnpm**（从解析出的安装根取，旧缓存布局仍兜底）；**`dsh.cmd` 不在 `PATH` 也能注册**（绝对路径调用，并把 CLI 目录临时加进子进程 `PATH`）；DSH 低于已验证 `0.3.0-rc.4` 时**明确警告**（`--check` 也显示，不 exit 1，写明电脑操作等 0.3+ 能力不可用）。
- **QQ 长消息分段**：`sendToQQ` 文本路径接回 `splitLongSegment`（单条阈值 1500，仿平台安全长度），超长回复按标点/硬拆**顺序分段发送**，`reply`/`@` 只带首段，每段仍走 CQ 转义、令牌检查、审计与限速；短消息（单段）行为零变化；第 N 段失败时报「已发 k/n 段」且不重复塞 outbox。
- **死代码安全子集**：清掉 129 条未用导入、`paths.js` 的 14 个死常量、20 个「只被测试用」导出逐条给出保留/删除结论（`resetXxxForTests`/`clearXxxCache` 作为测试接缝保留并标 `@test-only`）；58 个零引用导出**本轮不动**（需逐条看动态访问，留 P80）。
- **三道新门禁**（都有正/负夹具，证明「该红的会红」）：① 可见文案门禁（工单号/技术词/`$DSH_HOME`，扫描面扩到 `pet-app`）；② `src-ui` JS 内联 px 门禁（`<20px` 与 `1px` 必须走 token）；③ 未用导入门禁（`src/`、插件 `lib/`、`tools/`，新增即红、基线只降不升）。同时把文案扫描面扩到桌宠与 `lib/pet-menu.js`，并对已成历史残留做**按文件计数记账**（多了红、降到 0 必须删条目）。
- **新水彩鲸 LOGO（B 方案）**：主人提供的水彩鲸作为唯一母版，**浅蓝竖向渐变（`#F8FBFF → #DCEBFF`）+ 20% 圆角 + 整只鲸不裁头**；小尺寸（≤48px）只把整只鲸放大到 87–88%、不换构图。覆盖**桌面侧栏按钮 / PWA 图标与 favicon / 安卓自适应三层（背景/前景/单色位图）+ 5 档 legacy mipmap / DSH 插件图标 / 桌宠托盘**；旧的「品牌蓝底 + 白色矢量星汐鲸 + 四角星」退役。母版与生成链留在 `brand/source/` + `brand/build-brand.mjs`（零 npm 依赖，可重跑复现全部产物）。品牌蓝 `#4D6BFE` 作为 UI 强调色保留。
- **已知边界（如实写，不当作已解决）**：
  - **主循环 V2 回复长度上限 `socialV2.send.maxMessageChars` 默认 500 字**——本轮只在 QQ **发送侧**做超长分段，没有改回复生成长度；`maxMessageChars` 仍是截断/收敛口径，需要更长回复请自行调大该配置（在「主循环 → 发送」里）。
  - **24px 图标偏软**：水彩插画 + 浅底在小尺寸的固有代价；48px 清楚、32px 可辨、24px 只能看出「蓝鲸 + 白肚皮」，建议品牌位最小 32px（favicon 16px 仅作标签页识别）。`maskable` 的鲸按安全圆反算到 76%（80% 会让胸鳍出安全圆）。
  - **APK 补发 2.0.1**：安卓壳版本升到 2.0.1（versionCode 20001），与 2.0.0 同一签名证书，可覆盖安装、不清 App 数据；3,007,227 B / SHA-256 `4436e5b3…3586`。手机页面仍随宿主 2.0.1 更新；局域网/出门地址存在手机本地，换网需在壳设置里更新。
- **发布形态**：GitHub `v2.0.1` 为**正式版（Latest）**；`v2.0.0` 保持历史（pre-release），并在其 Release 注明已被 2.0.1 取代。资产：Windows zip `genzai-2.0.1-win-x64.zip` + `.sha256` + `update-manifest.json` + `genzai-2.0.1.apk`。
- **升级与回滚**：与 2.0.0 同一条应用内更新链路（检查 → 下载 → 校验 → 暂存 → 完全退出 DSH 后替换 → 验证，失败自动回滚）；`data/`、`config.json`、`state/`、`~/.dsh`、角色/记忆/聊天/密钥不进包、不被覆盖；开发工作区（有 `.git`）仍然拒绝自动更新。手动回滚：重新安装 2.0.0 发行包，或用「更新与关于」回到本次升级前备份。

## 2.0.0（2026-12-21，首个公开版；已发布 · 公开测试 pre-release）

> 一句话：这是第一个能装进干净 Windows 机器、看得见装了什么、升得动也退得回、且**不碰你数据**的版本。
> **本次为公开测试（public beta / pre-release）**：已在 GitHub 公开仓库与 Release 上线，Windows zip / 安卓 APK / 更新清单 / SHA-256 可直接下载；按主人决定**保持 pre-release**，先观察反馈，转正式时间另定。发行包在隔离环境走通「安装 / 升级 / 回滚」并做过一次下载回验；真实用户机器与真实公网更新源的长期在线不在已验范围。

- **首个公开版**：版本号 1.32.0 → **2.0.0**（根 `package.json`、插件 `package.json`、`package-lock.json` 根版本、README/README.en 版本行、`docs/VERSIONS.md`、`SECURITY.md` 同步）。为什么直接到 2.0：这是第一次以「可安装、可更新、有许可与致谢、可公开分发」的形态交付，不是功能小改。
- **安装与更新（本版主线）**：一套脚本从**干净提交**生成完整发行 zip + 包内逐文件安装清单 + 包外更新清单 + SHA-256 + 构建回执，产物可追溯到具体 commit；安装器可重复运行（**幂等**，不覆盖已有 `config.json`/`data/`）；更新走「检查 → 下载 → 校验（大小 + SHA-256 + 包内清单 + zip 安全解析）→ 暂存 → **完全退出 DSH 后**由独立进程备份并替换 → 逐文件验证版本与哈希」，任一步失败**自动回滚**并保留备份；也可在「更新与关于」手动回滚到升级前版本。更新只动程序文件：`data/`、`config.json`、`state/`、角色/记忆/上传/模型/语音包/桌宠包、`~/.dsh` 都不在包内、不被覆盖，你多放进去的文件也不会被删。**git 开发工作区（有 `.git`）永不自动覆盖**，界面直接写明「开发工作区，不自动更新」。
- **更新源**：默认指向官方仓库 `github:genzai-project/dsh-genzai-sim-agi`（`updates.releaseSource`）；更新源不可用或未配置时检查更新会**如实报错/显示未配置**，不会假装「已是最新」，也不会自动开始更新（启动自动检查默认关闭）。
- **用户包不带内部台账**：发给最终用户的 zip 里没有 `docs/DECISIONS.md`（主人原话）、`ROUNDS.md`、`SESSION-BRIEF.md`、`PROJECT-STATE.md`、`ACCEPTANCE.md`、`DEV-SPEED.md`、`docs/cases/**`（逐案例）、`docs/archive/**`——排查/追踪材料留在开发仓库，不随包外发；随包的文档/许可/致谢/第三方声明照旧齐全。代价是包内少数文档里指向这些台账的链接点开没有目标。
- **许可与致谢**：根许可为 **Apache-2.0** 全文 + `NOTICE` + 完整致谢与第三方边界清单（`docs/ACKNOWLEDGEMENTS.md`、`docs/THIRD-PARTY.md`）；第三方组件各归其原许可，不并入本项目授权；`assets/` 艺术素材**不随包、不进公开仓库**、不属于 Apache-2.0。
- **已验**（证据见 `_work/P78/s2/`）：发行包从干净 HEAD 构建，包内逐文件哈希与安装清单一致；安装清单 `--verify-ref HEAD` 0 问题；空目录安装两遍幂等、不覆盖已有配置与数据；1.32.0 → 2.0.0 检查/下载/校验/暂存/退出后替换/生效全通；断网、坏哈希、坏 zip、中断、文件占用均**失败且自动回滚**、原版本可用；手动回滚回旧版成功；升级/回滚前后用户数据逐文件哈希不变；开发工作区拒绝写入。
- **未验**（不写成通过）：真实用户在真实公网 Release 上的下载与长期在线（P78 已做一次下载回验，未覆盖长期/断点）；真实用户机器上「完全退出 DSH → 独立进程替换」的时序（演练用已退出的 pid 模拟宿主退出）；真实 1.x 老用户带历史数据的跨版本升级（演练用隔离临时目录 + 合成旧包）；真实 Android 设备安装 APK（构建完成，真机待主人）；真实 DSH 重启后的逐页目检；QQ/微信真实账号收发。
- **需自备**：模型服务（DeepSeek/本地模型）、SnowLuma（QQ 通道）、语音包与桌宠运行期包、`ffmpeg`/`yt-dlp`（视频/音乐技能）、Tailscale（手机出门连接）。这些**不随包**，缺了只是对应能力不可用，不影响安装与升级。
- **2.1+ 才做**：**多角色同时在线、群聊、角色互聊**不在本版范围内，也没有半成品入口——本版仍是「一个前台角色 + 一套主循环」的形态；相关方向已写进路线，不承诺日期。
- **已知问题**：未配置模型时部分页面只能显示空态；`assets/` 缺素材时用随包星汐鲸兜底；`data/bridge.json` 的 token 是 DPAPI 密文，换 Windows 用户或重装后需重新配置（这是有意为之）。
- **兼容（1.32.0 → 2.0.0）**：无数据迁移、不删旧记录、不改数据目录位置；旧配置键与旧接口继续可用；已安装发行版可走应用内更新，源码工作区请继续用 git。
- **回滚**：「更新与关于」里有回滚入口（回到本次升级前的备份）；也可重新安装上一版发行包。备份在更新状态目录的 `backups/` 下，失败回执会给出备份编号。

## 未发布 · P77-FIX2 f2（2026-12-20；安全页四卡抬高度 + 桌宠形态手动选择 + 关于页前身/素材边界文案；版本仍 1.32.0，不 bump、不打 tag、不 push、不发布；未写真实 `data/`、未重启 DSH、未发消息）

- **现象 → 修法**：① 安全与隐私页四卡高度按 `clamp(13rem,(100vh-24rem)/2,24rem)` 给，1000px 高窗口每卡只有 310px，四卡挤在上半屏、下半屏空；→ 改为 `clamp(17rem,(100vh-20rem)/2,30rem)`，1440×1000 每卡 **342px**（原 310px），两列两行铺满、整页不出 `.qbw-body`；1440/1100 仍两列、760 单列固定高度内滚，卡头固定、卡身 `overflow-y:auto`，新增卡内滚动、卡头不动、`overflowX=0` 度量。② 桌宠形态原先只有自动（安静/聊天 pro、复杂动作/任务 flash、flash 缺失回 pro），主人无法自选；→ `data/pet/settings.json` 新增 `formMode: auto|pro|flash`（默认 `auto`，非法值回 `auto`，仍与 `scale/formSizes` 同一真源、无第二份存储）：`auto` 行为完全不变；`pro` 始终 pro、复杂动作也不切 flash（动作图按 pro 子集，需要 flash 的动作链明确拒绝）；`flash` 始终 flash，`flash` 不可用时保持 pro 并显示「想用 flash，但 flash 不可用（原因）· 已用 pro」，不黑屏。电脑端「桌宠 → 形象与动作」与桌面右键菜单「形态选择」两处都能改、都能看当前生效形态；菜单保存即时生效，页面保存由宿主 `/state` 的 `settingsRev`（设置文件 mtime）在 ≤1.5 秒内驱动桌宠重读并落位，不重启桌宠/DSH。③ 关于页按主人新拍板同步文案：`surfcore` 明确为**前身**（MIT，0.8.8；GENZAI 自 1.0 起独立演进），素材公开边界改为**公开发行包与公开仓库都不含 `assets/**`**、本机保留不删不改、不属于 Apache-2.0、将来公开需主人重新拍板（决策编号由 `docs/DECISIONS.md` 承接，界面不写死 D-06）。
- **测试/证据**：新增 `scripts/test-p77-fix2-pet-form.mjs` **44 项**（默认/非法回退/写入读回/单一份真源/auto 语义不变/强制 pro/强制 flash/flash 不可用回退原因/两入口同一真源/热应用链路静态契约）；`test-pet-s5` 328、`test-pet-page` 266、`pet-api`、`route-pet`、`pet-runtime`、`test-p77-s4-security-tokens-ui` 266 通过；UI 四件（47 模块 / 2316 KB / 52548 引用 / 665 项）通过；`test-p77-s11-about-license` 1397、`test-p77-s12-copy-tone` 29、`test-doc-links` 260 文档通过。截图/度量 `_work/P77/fix2/f2/shots/{before,after}/`：安全页 1440/1100/760 × 浅/深（四卡等高 342px、卡头固定、卡身独立滚动、无横向溢出），桌宠页形态区与桌面右键菜单（含 flash 不可用回退提示）；门禁清单/断言基线/install-manifest 由 f5 统一从后续 HEAD 刷新（gate **851** / 断言 **45207**，清单 2748 文件 verify 0）；案例 `docs/cases/2026-12-20-p77-fix2-f2-security-pet-form.md`。
- **未验**：真实 Electron 桌宠进程下 `flash` 由不可用变可用后的自动补位只用离屏/单测验证，未在真桌面长时间观察；1100 宽时结论条换行到 120px，四卡更高后整页需要约 100px 的 `.qbw-body` 内滚动（仍在页内、不横向溢出）。**回滚**：`formMode` 设回/删掉即恢复自动；安全卡高度改回原 `clamp`；关于页文案 revert；无数据迁移、`data/` 未动。

## 未发布 · P77-FIX2 f3（2026-12-20；记忆页三处修复；版本仍 1.32.0，不 bump、不打 tag、不 push、不发布；未写真实 `data/`、未重启 DSH、未发消息）

- **现象 → 修法**：① 记忆页顶部「跨会话记忆审批：读取失败」在主人没开 QQ 桥接时长期是一张**没有列表的半卡 + `CONSOLE_BRIDGE_DOWN` 红框**，可选能力暂不可用被误画成失败；→ 区分「暂不可用（桥接没跑/503）」与真实读取失败：前者只留**一行中性细条 + 重试**（不画整卡、不报红），后者用紧凑卡内错误；**没有待审也没有历史时整卡不渲染**，只有历史时细条 + 按需展开，真有 pending 才展开完整卡（批准/拒绝/逐条授权原样保留；缺字段给占位；申请方显示 `QQ/微信 · 私聊/群聊` 短名，完整键只放 title）；`corrupt` 降级为卡内中性一行，不再用整条警告框。审批语义与安全边界未改。② 微信短时记忆标题把**完整会话键**（`wechat:<账号>:<private|group>:<对象>`）当场景名拼进标题；→ 新增纯映射 `src/memory-labels.js`，显示名改 `微信 · 主人 / 微信 · 群名 / 微信 · 私聊 / 微信 · 群聊`（超长按码点截断加省略号），`shortScene/groupShortTermRounds/memory-digest.sceneOf` 与前端旧数据兜底同一口径；**底层存储键、检索、去重、隔离全不变**，旧记录读时翻译、不迁移。③ 角色已 11 天没写日记；→ 日记真源确认为长时记忆（`memory-v2/long-term`，长时层=日记），新增 `src/memory-diary.js`（按配置时区的本地日判定；迁移来源与已归档不算）与 supervisor 节拍 `diary-reminder.js`，挂在**现有 2 秒主循环 pump**（不新建定时器）：当天没写就每天最多一次往**主循环自己的 console-inbox**（`origin=spontaneous`，与自选任务/意图同一条既有通道）投第一人称提醒，指向 `home_memory_deep(action="add-long")`；当天已写不再提醒、跨天按本地时区重置、重启仍去重、睡着/回合中不打断，**不给主人弹窗**；记忆页常驻一行中性「日记：今天还没写 / 今天已写（N 条）」（`/memory-v2` 新增只读 `diary` 字段）。
- **测试/证据**：新增门禁 `scripts/test-p77-fix2-memory.mjs` **101 项**（A 离线渲染：桥接断开/其它错误/空/1–2 条 pending/缺字段/仅历史/corrupt；B 纯映射正常/超长/缺名/特殊字符/老键 + 真实旧记录轮次 + 页面渲染断言；C 缺失/已有/昨天/迁移/已归档/跨天/时区/重复触发/提醒后写入/关闭/没角色 + supervisor 临时根投递去重）；`test-p74-s8-ui`、`test-memory-*`、主循环/supervisor 专项、UI 四件全过；`gen-test-manifest`（gate 848 / 断言 45097 / fast 536）、`test-assert-baseline --write`、`test-gate-manifest` 通过。实机（未重启 DSH，前端按请求读新产物）截图 `_work/P77/fix2/f3/shots/{before,after}/`：记忆页顶一行中性细条无红框、短时标题 `微信 · 主人/群聊`、页顶「日记：今天还没写」。案例 `docs/cases/2026-12-20-p77-fix2-f3-memory.md`。
- **未验**：真 pending 的完整卡只在离线夹具；每日提醒没有等真实一整天验证跨天；宿主未强制重启，旧后端下日记提示会显示「状态读不到」。**回滚**：按提交逆序 revert；无数据迁移、无持久格式变更（只加 `state.json` 两个字段与快照一个只读字段），`data/` 未动。

## 1.32.0（2026-12-20，P77 发布准备与体验收口；本轮只做**本地候选**，未 push、未加远端、未发布、未上传）

> 一句话：六张系统页不再各长各的，三个平台说同一种话，开关与诊断不乱报警，手机端不挡聊天，安装与更新有真路线，许可与致谢能公开见人。**本地候选验证通过后再由主人决定是否公开发布**；本版未上传任何内容。

- **六页重排，同一套观感**：开关、诊断、安全与隐私、同类保护、工具、用量与额度、更新与关于统一页头/卡片结构/间距与状态色；安全与隐私收成「一条结论 + 四张等宽等高、默认全部可见、各自在卡内滚动」的卡片（1440/1100 两列、760 单列，深色同样）；更新与关于改为「版本与更新 / 项目与许可」两栏，更新记录与高级参数收到页面底部。
- **同类保护，含微信**：页面改名「同类保护」，顶部先选平台（QQ / 微信 / B站），每个平台一张默认展开、固定高度、卡内滚动的参数卡；微信新增真实同类保护（**默认关闭**）：只在群里抑制 ta 的自动参与/自由插话，被点名、被引用、被叫名字、主人或管理员私聊照常；触发原因、群、时间与保护截止可见，记录脱敏。关闭时与旧版行为完全一致。
- **工具页说真话**：按「系统 + 场景」展示模型实际会拿到与被隐藏的工具——完整名、一句话用途、来源（主服务/画画/宿主内置）、隐藏原因、生效时机，与运行时同一套求值，不再手抄第二份名单；开关收到次级折叠卡，并如实区分「按当前已保存配置预演」与「完全重启 DSH 后才生效」。
- **B站 白名单 / 黑名单**：私信回复白名单留空时只有主人/管理员能收到回复，填了谁就只放行白名单里的人；黑名单在该账号的内容进入模型/记忆/唤醒之前拦截，覆盖私信、评论、@、动态、弹幕等能拿到的入口，出口动作同样拒绝；管理员/主人不能被拉黑，**从加入起生效、旧历史记录不自动删除**。这是 GENZAI 本地闸门，不修改 B站 站内设置；页面可直接编辑并显示冲突与边界说明。
- **开关与诊断不假红**：统一状态口径——关闭=中性灰、启用但还没跑起来=黄、真实失败才红、读不到=「无法确认」、选装/外部能力未配置=「需自备」且不计失败；主人主动停用后，历史未确认的断线事件不再顶着红条，重新启用仍会如实恢复；诊断项按主循环/QQ/微信/B站/工作/画画/基础环境/需自备/安全重做；「新手安装（基础环境）」只说自己真能做到的修复步骤。
- **三平台统一**：QQ / 微信 / B站 首屏统一为「平台身份 + 唯一一个可编辑子系统开关 + 对称状态卡 + 三名单」；微信去掉多余开关行与大红报错条，关闭时整页安静中性，真实错误归位到对应状态卡并带下一步与重试；三名单统一为管理员紫、白名单绿、黑名单红。
- **手机端 = ta 的房间**：角色页在「档案 / 桌宠」旁新增第三页签「状态」，整张生命状态与闹铃操作（醒/睡、倒计时、闹铃列表、立刻唤醒）搬进去；聊天顶部常驻主循环状态（无法确认/启动中/已关闭/正在输入/思考中/等你说完/在线/离线），「正在输入」不再挤在消息列表底部，也不再顶动列表。
- **新 LOGO「星汐鲸」**：原创品牌蓝圆角瓦片 + 吐星小鲸，同一母版替换手机 PWA 图标、安卓自适应与主题图标、桌面侧栏（不再是大写 G 或「AG」），小到 48px 仍可辨认。
- **文案统一小写 ta**：桌面、手机、提示与报错、随包文档里的泛称「她」统一为小写 **ta**（含「ta 的房间 / ta 的状态」）；新增可见文案扫描门禁，以后新增文案再用未解释的泛称会被拦下（历史记录、引用原文、角色自己的名字与设定按豁免保留）。
- **许可与致谢**：根许可改为 **Apache-2.0** 全文，新增 `NOTICE` 与完整致谢/第三方边界清单（含「需自备」与不随包说明）；代码、插件包、README/README.en 与随包文档口径同步。Apache-2.0 只覆盖本项目有权许可的部分，第三方组件各归其原许可、不并入本项目授权。
- **安装与更新引擎**：一套脚本从干净提交生成完整发行 zip、包内安装清单、包外更新清单与 SHA-256；安装器可重复运行、不覆盖已有数据与配置；更新走「检查 → 下载 → 校验 → 暂存 → 完全退出 DSH 后备份并替换 → 验证」，失败自动回滚并保留备份，绝不删除你多放进去的文件；**git 开发工作区永不自动覆盖**，界面直接写明「开发工作区，不自动更新」。更新只动程序文件，`data/`、配置、密钥、角色、记忆、上传、模型与语音包都不在包内。
- **兼容（1.31.0 → 1.32.0）**：无数据迁移、不删旧记录；旧配置键与旧接口保留兼容（同类保护内部 id、B站名单默认空、微信同类保护默认关闭=零行为变化）；已安装的发行版可走应用内更新，源码工作区请继续用 git。**已知未验/需自备**：真实 DSH 重启后的逐页目检、真实微信小助手/群、真实安卓 APK 安装、真实公网更新源与在线下载、真机 hover/焦点、部分拿不到账号 ID 的 B站 入口（如无 uid 的直播间弹幕）、宿主内置工具的真机 schema、SnowLuma 上游许可、`assets/` 艺术素材的再分发授权，均如实保留在验收清单里，不写成已通过。

## 未发布 · P77-S12（2026-12-20；全项目用户可见文案泛称统一小写 ta + 可见文案扫描门禁；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未写真实 data/config/~/.dsh、未发消息/未真实联网/未重启 DSH）

- **现象 → 修法**：用户后续会运行自己的 OC，但桌面六页与其它页、全站外壳（导航/标题/按钮/占位/tooltip/aria-label/alt/空态/确认框/报错/消息台）、手机 PWA 与安卓 WebView、后端返回给界面的错误/提示、`05-schema.js` 字段说明、随包 README/用户指南/致谢/NOTICE/许可、提示词里的泛称仍大量写「她」；品牌词仍是「她的房间 / 她的家 / 她的状态」，且还有旧大写「TA」。→ **按用户可见面统一为小写 ta**（半角空格分隔：「ta 的房间」「ta 正在输入」「让 ta 自己」；句首也小写），品牌词统一「ta 的房间 / ta 的家 / ta 的状态」，大写 TA 归一；**不机械替换**：内部正则/停用字表/注释/内部标识、提示词引号内反例原话、历史台账与旧版本记录（`docs/DECISIONS.md`、`docs/ROUNDS.md`、`docs/VERSIONS.md`）、`docs/archive/**`、`docs/cases/**`、旧 CHANGELOG、用户数据/角色卡/记忆/聊天、测试夹具有意样例均保留并逐条写理由。覆盖桌面 UI、插件 lib 返回文案、手机端、安卓壳、`src/**` 面向 UI/提示词字符串、README/README.en（英文 `her room` → `ta's room`）/RULES、插件 README、wechat-helper 用户提示、DSH 与插件 preset 提示词、AGENTS 开发文档；`lib/client.js` 由 `build-client` 从源重建，不手改。
- **门禁**：新增 `scripts/test-p77-s12-copy-tone.mjs` + `scripts/p77-s12-copy-exemptions.json`（整文件/精确片段豁免，每条必须带理由且必须命中，过期即红）：剥注释后扫描上述可见面，任何未豁免「她/她的」或独立大写 `TA` 即失败；同时检查 `ta` 与中文之间必须有半角空格。旧文案断言全部随产品文案同步（移动端/桌宠/群聊/关于页/控制台/QQ 备注/记忆卡/工具说明等），未删断言；`scripts/gen-role-architecture.mjs` 的生成文案同步改 ta 并重生成架构图/关系表；`prompt-segments-100.json` 等价快照随两段提示词正文更新（registry 41 不变）。
- **测试/证据**：`scripts/tests.manifest.json` 由 `gen-test-manifest` 刷新为 **846 gate / 44974 断言**（新增门禁 29 项断言），`asserts.baseline`/`PROJECT-STATE`/`release/install-manifest.json` 由脚本重生成；UI 四件（47 模块 / 2304 KB / 52304 引用 / 665 项）与 `test-p75-s7-visible-copy`（90 项）通过；全量 `test-audit --concurrency 8 --quiet` **845/846**，唯一失败 `test-ui-symmetry` 的渲染测量因本机当前 DSH 宿主未挂载 GENZAI 控制台（侧栏按钮 1 个）而失败，静态/fixtures 25 项通过，属宿主环境不是文案回归，S13 在真实控制台复核。扫描/豁免统计、抽查对照与门禁命令见 `_work/P77/s12/REPORT.md`；**未验**：真实 DSH 重启后的活控制台逐页目检与手机真机（本阶段未重启/未真机），留 S13。

## 未发布 · P77-S11（2026-12-20；关于页两栏重排接真实发行版更新引擎 + Apache-2.0/NOTICE/致谢/第三方边界；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未写真实 data/config/~/.dsh、未发消息/未真实联网/未重启 DSH）

- **现象 → 修法**：关于页名义两栏但左列堆旧 `StatusCard`、`Module`（自动检查更新/组件明细/手动 zip 收件箱）与 `warnbox`，右列碎卡，下方全宽区风格不一；更新 UI 仍读旧 `/api/updates` 的 `result/pending/apply`，在 S2 已切到发行版引擎 `/api/release-update` 后会显示「已是最新/更新已下载」或给出不生效的「安装更新」；项目许可仍写旧 MIT（根 LICENSE 混入第三方说明/旧个人账号/未核实 SnowLuma 非商业结论/与决定 C 冲突的移除承诺），没有 NOTICE/完整致谢清单，素材权利与发布排除边界未成文。→ **关于页重排**（`src-ui/16c-about.js` + `16e-params.js` + `console.css` 末尾 P77-S11 token/rem-only 块）：上部 `.qbw-about-grid` 1440/1100 两列等宽靠 grid stretch 等高、≤53.75em(含 760) 单列先版本后项目；两卡共用新 `AboutInfoCard`（同卡头/h3 标题/摘要/徽标/圆角/内边距/边框）。左「版本与更新」一张统一卡：当前版本/渠道/安装形态、真实状态胶囊（`data-update-state/tone/code`）、说明/下一步、卡内错误+消息台、available 版本/说明/大小/完整 SHA-256/最低起始版本→「下载更新」、进度条（progressbar/aria-valuenow）、staged 待完全退出 DSH 后生效（更新/回滚；与引擎一致不提供无效取消）、上次结果（applied/rolled-back/rollback-failed + from→to/备份编号/原因/下一步）、操作按状态真实启用（检查/重新检查/重试检查、下载、刷新状态、取消下载/校验/待应用、回滚/重试回滚）。右「项目与许可」同卡：定位「GENZAI 是 sim-agi 角色运行框架与外部能力适配层」、外部模型/平台运行时/账号/语音包/技能需自备；版本/Apache-2.0/版权署名 The GENZAI Project Authors；「安装与更新指南」（卡内展开）/「致谢与需自备」/「许可证与第三方边界」（打开同一底部折叠卡）；`details` 默认收起收项目信息（插件包/路径/版本来源/开发调试放行/随包文档，复用 `/about` docs 与新增 license/copyright/notice 摘要字段）。下方四张统一 `CollapsibleCard` v3：外观配色（DSH `theme` 服务真读写/订阅/卸载退订，服务缺失中性禁用）、更新记录（时间线最近 8 条/总数/完整 CHANGELOG 切换/截断提示/真实空态）、高级参数（`AboutParamsFold` 改统一折叠卡，搜索框聚焦/输入自动展开、搜索/只看改动时 `Module.forceOpen` 展开命中分组、原始树/不在这里改/深链 intent 保留，参数中心内不再嵌 `qbw-card`）、致谢与需自备摘要。旧组件更新 UI（组件明细/自动检查更新/手动 zip 收件箱/首次更新/备份并覆盖）不再对最终用户展示，后端旧 `/api/updates` 兼容保留未改。→ **接 S2 真引擎**：仅 GET/POST `/api/release-update`，`describeReleaseUpdate` 只读 `state/code/error/hint` 不拿 `ok` 当结论；dev-workspace 显示「开发工作区，不自动更新」+git 下一步、不显示已是最新、仅只读刷新且不调用写目标动作（POST 409 的 `e.data` 也按完整状态/卡内错误处理）；unconfigured「未配置发布源…不代表已是最新」；仅 up-to-date 显示已是最新正式版；idle/checking/available/downloading/verifying/staged/applying/rolling-back/applied/rolled-back/rollback-failed/error/failed-verify/blocked 全矩阵标题/说明/下一步/按钮；动作 payload `check`/`download`/`cancel`/`rollback {txn}`；取消与回滚先居中危险确认、取消零 POST；过渡态（含等待下载响应）900ms 轮询 GET 进度并在卸载/退出时 `clearInterval`；成功/失败走 S3 `notify` 消息台（成功清旧同源，错误驻留并写卡内），HTTP 200+`state=failed-verify` 不误报成功。→ **许可/致谢/边界**：根 `LICENSE` 换 Apache-2.0 官方标准全文（附录版权行 `Copyright 2026 The GENZAI Project Authors`；不混入第三方说明）；新增根 `NOTICE`（项目名/署名/Apache 仅覆盖有权部分/第三方各按原许可/SnowLuma 未核实口径/Live2D Core 不随包/原创「星汐鲸」与原创文档/D-06 待确认素材不进公开 zip 不列 Apache）；新增 `docs/ACKNOWLEDGEMENTS.md`（逐项：12 个运行时 npm 真名/范围/实测版本/包内许可证据/用途/是否随包/边界；随仓库 tiny-pinyin、noble 浏览器版、pixi.js/pixi-live2d-display/gawuwuwu 兼容层、wechatauto-replica 1.3.0.3 含 silkdec、br0ny4 mesh-engine、Cubism Core 不入库；参考/历史 dsh-video-storyboard、aboutme-pets/PC2005-cloud/dsh-pet、A8Chann/dsh-pet-live2d、so1_dafeiyu、psd2live、surfcore、已退役 surfpet、whale_girl 未复用、whale-maid 归档、dsh-bili-whale/qq-mode-console 待核；需自备 DSH/Node/SnowLuma/Electron/ffmpeg/Edge/B站/微信 4.2.0.53+Python requirements/ComfyUI/GPT-SoVITS/voxd/Piper/Qwen4/Ollama/audio.cpp/VoxCPM2 等/火山/MiniMax/云模型/搜索/Android 工具链；原创 LOGO 与原创文档署名许可；D-06 待确认素材；未核实项）。重写 `docs/THIRD-PARTY.md` 为许可声明与边界（以 ACKNOWLEDGEMENTS 为逐项真源；保留文件清单；SnowLuma 事实/决定 C 保留两依赖不再承诺移除/`postinstall` 机械修补本机 `node_modules` 副本据实；旧 `ws` 过期项/缺失 `assets/THIRD-PARTY.md` 引用澄清）。同步根/插件/pet-app package license=Apache-2.0（版本不变）、README/README.en 定位与许可/需自备章节、CONTRIBUTING/SECURITY、`docs/PET-ASSETS.md`/`docs/PROJECT-BOUNDARIES.md`/`docs/RELEASE.md`、素材说明与占位 manifest/接口（旧“项目/素材 MIT”改 D-06 待确认不随公开包不列 Apache）；`pet-app/vendor/NOTICE.md` 指向 `../assets/THIRD-PARTY.md`，`pet-app/assets/THIRD-PARTY.md` 重写为干净 UTF-8；保留所有 vendor LICENSE/NOTICE/MANIFEST/silkdec.exe；`release-excludes` 继续排除任意层 `assets/`。
- **测试/证据**：新增门禁 `scripts/test-p77-s11-about-license.mjs`（**1384 项通过 / 0 失败**：静态许可/致谢覆盖、vendor 保留、release-excludes；真实 `lib/client.js` 离线交互覆盖状态矩阵/按钮 payload/确认/轮询卸载清理/主题真读写/D-06/无旧假组件；无头 Edge 8 状态×浅深×1440/1100/760=48 张：0 横向溢出、0 裁切、两卡同顶同宽同高同皮、760 单列、折叠卡统一、对比度最小 5.34:1、正文不遮消息台、主区限高）。同步更新 `test-ui-render`（665）、`test-ui-contract`（39）、`test-p29-ui`、`test-p30-ui`、`plugins/.../test-client-contract`、`test-audit-setup-guards`、`test-pet-driver`；`scripts/tests.manifest.json`（gate 845/断言 44964）、`scripts/asserts.baseline.json`、`docs/PROJECT-STATE.md`、`release/install-manifest.json` 由脚本刷新；新增 `docs/cases/2026-12-20-p77-s11-about-license.md`。截图/报告/日志在 `_work/P77/s11/`，详见 `_work/P77/s11/REPORT.md`。**未验**：真实 DSH 重启后在活控制台目检真实 `ui-theme`/真实发布源网络更新与 helper 退出后应用（S2 已用本地源/辅助验证，S13 复核）；D-06 待确认素材若仍 tracked 于公开仓库需主人确认或清理；SnowLuma 具体许可与 dsh-bili-whale/qq-mode-console 来源仍待核。

## 未发布 · P77-S10（2026-12-20；原创 LOGO「星汐鲸」全端落地 + 手机角色页「状态」第三页签 + 聊天顶部唯一主循环状态；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未写真实 data/config/~/.dsh、未真机装 APK、未启真实服务）

- **现象 → 修法**：手机 PWA 图标还是蓝底白聊天气泡三点（像大写 G）、DSH 插件图标是旧渐变圆环、Android 自适应图标是 G 形描边聊天气泡、桌面侧栏仍是「AG」文字占位；角色页只有「档案/桌宠」两个页签，整张生命状态卡（醒/睡、倒计时、闹铃、立刻唤醒）压在私聊页顶部；私聊顶部状态位只显示在线/思考/等待/不在，而「正在输入」塞在消息列表底部、还会把列表滚动带跑或与主循环关闭/断线状态打架。→ **原创 LOGO「星汐鲸 / Star-spout Whale」**：品牌蓝 `#4d6bfe` 圆角瓦片 + 白色圆润小鲸（椭身/上翘双叶尾鳍）+ 吐出的四角星汽与小圆点，眼/笑为品牌蓝负形；单一母版 `plugins/dsh-genzai-sim-agi/brand/genzai-mark.svg`，派生 maskable（全出血/0.80 安全圆）、round（圆底/0.85）、单色 glyph（currentColor+mask 镂空）、wordmark、`brand/exports/*.png` 与 `brand-sheet.png`；`brand/build-brand.mjs` 由同一组几何常量生成手机 `icon.svg`、`mobile/icons/{icon-192/384/512, icon-maskable-192/512, apple-touch-icon, favicon-16/32/48}.png` + `favicon.ico`、插件根 `icon.svg`、Android `drawable/ic_launcher_foreground.xml`（108dp 安全区白色前景，眼/笑用品牌蓝负形）+ `ic_launcher_monochrome.xml`（evenOdd 眼洞，Android 13+ 主题图标）+ `mipmap-anydpi-v26/ic_launcher{,_round}.xml`（background/foreground/monochrome 三层）+ `mipmap-{mdpi..xxxhdpi}/ic_launcher{,_round}.png`（48/72/96/144/192）+ 浅深 `icon_bg=#4D6BFE` + Manifest `roundIcon`；manifest 逐条写清 sizes/type/purpose（any 192/512 PNG、maskable 192/512 PNG、SVG any），index 增 PNG favicon 与 apple-touch；桌面 `17-app.js` 在同一个 `<button class="qbw-brand-mark" data-brand-refresh="1">` 里用内联 SVG glyph（24px）替换「AG」，保留 S3 的刷新事件/确认/aria/title/hover/focus/disabled 与 30px 热区（CSS 增 `.qbw-brand-glyph`）。桌面/手机的既有设计 tokens 与页面配色未改。→ **角色页第三按钮「状态」**：`CHARACTER_TABS` = 档案/桌宠/状态 三等分（reuse `.seg`/`.seg-btn`、44px 触摸目标、role=tablist/tab/tabpanel + aria-selected/controls/labelledby）；`#chat-life` 从 `index.html` 删除、`app.js` 不再创建 lifeCard；`character.js` 懒建唯一 `createLifeCard` 实例挂在 `#char-state-panel > #char-life-card`（`ta 的状态`），切走/关闭 `setVisible(false)` 停 1s 倒计时与 8s 轮询并摘掉面板、切回重启并立刻按当前角色 `life.status` 刷新，离开角色页/换角色 `destroy()` 后重建；`life-card.js` 新 `getCharacterId`，每个 `life.*` 请求带当前 `characterId`，保留原闹铃列表/新增/改/取消/倒计时/立刻唤醒/叫一下/离线降级/重试/表单聚焦时后台轮询不重建 DOM，改动过的泛称统一小写 ta。→ **聊天顶部唯一状态位 `#chat-presence`**：`chat.js` 的 `statusView()` 成为唯一真值模型（优先级：恢复探测/断线/未验证/连接中/linkDown > 主循环未知「无法确认」> 启动中 > 关闭「ta 不在」> SSE typing「ta 正在输入…」蓝色 > pacing 缓冲「ta 正在等你把话说完」> turnActive「ta 正在思考…」> 在线空闲「在线」绿）；`setTyping` 只 `refreshStatusLabel()` 不 `render()`；断线/未验证/切房（setRoom id 变化）/reset/发送完成/重连由 `setConnection`/`setLinkDown`/`setTyping`/`reset` 撤下 typing；删除 `typingNode`/`msg-typing` 整个 DOM 与 CSS（消息区保留空态）；`.topbar-status` 改可收缩单行省略 + 标题 `min-width:2.2em`，不撑破 360px 顶栏，完整文案在 `title`、`aria-live=polite` 保留。
- **测试/证据**：新增门禁 `scripts/test-p77-s10-mobile-brand.mjs`（**293 项**：真实解码 PNG 逐文件验尺寸/像素——PWA 9 张 PNG、favicon.ico 3 帧、Android 5 密度 × 2 张 mipmap、exports 13 张；maskable 四角不透明品牌蓝 + 白色主体 0 像素越出 80% 安全圆、any 圆角透明；manifest 每条 src/sizes/type/purpose 与文件存在；Android Manifest/adaptive/monochrome/前景/浅深颜色/旧 G 清零；桌面 brandGlyph 内联新图、无 AG、S3 button/类/事件/aria/热区保留；`lib/client.js` 生成物同步；release 打包包含 brand/ 与 mobile/icons；聊天真值表 24+ 条（含 typing 优先/断线/未验证/启动/关闭/缓冲/思考/空闲/恢复提示/切房/reset 撤下、消息区 0 底部 typing 行、单一状态节点、setTyping 不重绘列表）；角色页真 DOM 流程：3 个 tab 文案精确「档案/桌宠/状态」、点第三 tab 才创建 life-card、整卡睡眠/倒计时/闹铃/立刻唤醒都在、切回档案停表并摘面板且隐藏期间 refresh 也不发请求、切回状态同实例重拉数据、闹铃表单聚焦时轮询不重建节点且失焦重建保留草稿、新增/改/取消带 characterId、离线/错误降级+重试、切档案无残留、关闭销毁 0 后台轮询、换角色重开全新实例且显示新角色数据）。同步更新旧门禁 `test-mobile-ui`（manifest 多规格）、`test-p74-s8-mobile`（生命条归角色页/ta 文案/顶部 typing）、`test-mobile-offline`（新状态文案/优先级）、`test-pacing-typing`（顶部 typing 模型，底部行删除）、`test-pet-mobile-room`（角色页 3 个子页签）。真实浏览器 DOM 截图 56 张（无头 Edge + CDP 设备模拟，真实 `mobile.css` + 真实 `index.html` 标记 + 真实 `chat.js/character.js/life-card.js`，仅网关换假 request）：聊天 9 态（online/typing/buffering/thinking/offline/unverified/unknown/starting/notrunning）× 角色页 5 景（profile/state-sleeping/state-alarms/state-offline/state-awake）× 390×844 与 360×800 × 浅/深，全部 `docW<=innerW+1`、顶部状态栏高度 ≤ 80、消息区底部 typing 行 0、聊天状态节点唯一；图与 `report.json` 在 `_work/P77/s10/shots/`。**未验**：未在真机安装 Android APK（无 Android SDK/gradle 环境，仅静态 XML/PNG 校验与同几何边界检查，minSdk 26 下 anydpi-v26 自适应优先；各密度 PNG 作 legacy）、未真实重启 DSH 在活控制台目检 LOGO 的 hover/focus/确认刷新（沿用 S3 已有门禁与离线按钮渲染预览 `_work/P77/s10/brand/desktop-button-preview.png`）、未接真实网关验证生命动作（沿用原加密信封与既有 P74 测试）。详见 `_work/P77/s10/REPORT.md` 与 `docs/cases/2026-12-20-p77-s10-mobile-brand.md`。

## 未发布 · P77-S9（2026-12-20；QQ/微信/B站 三平台首屏统一 + 三名单统一皮肤 + B站 名单真编辑；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未重启 DSH、未写真实 data/config/~/.dsh、未发消息/未真实联网/未启真实服务）

- **现象 → 修法**：微信页最上面多一行独立开关 + 常显大红「微信状态读不到」ErrorBar（关态也顶红、小助手/桥接错误还串卡）；QQ/B站 顶部状态栏各 4 张旧卡且「QQ 开关 / B站 开关」只读；B站 名单是两张「待更新」占位、没接 S8 的 `bili.access`；QQ/微信三名单三套写法、颜色不统一；三名单 3 列在 1100 下变 2 列；导航仍写 `bilibili`。→ 新增共用原语 `src-ui/03c-platform.js`：`PlatformHeader`（平台身份 + **唯一一个可编辑子系统开关草稿** + 本页刷新）、`PlatformStatusGrid`、`RoleListCard`（管理员紫/白名单绿/黑名单红同一结构：固定 40px 卡头/图标/色条/徽章/说明/编辑区/页脚）、`TokenListEditor`（输入 + 可删 chips + 空态 + 校验标注 + chips 区 `max-height:5.5rem` 内滚）；`platformTruth` 复用 S7 的 `deriveQqStatus/deriveWechatStatus/deriveSubsystemStatus`。QQ/微信/B站 首屏都改为「PlatformHeader → 3/3/4 张状态卡 →（各自真实能力）→ 统一三名单」；微信移除独立开关行与顶部红条，关态三卡中性「已关闭」不显示小助手/桥接错误，启用真实错误/读不到只在对应状态卡内带原因/下一步/重试；QQ 关态不因桥接/SnowLuma 未跑红（通道/交付/技巧不发请求不报红），B站 关态不因调度/待审错误红；原只读 QQ/B站 开关卡与旧占位卡退役。B站 接 S8：绿卡 `BiliDmWhitelistCard`（`cfg.access.dmWhitelist`，多行 MID 逗号/换行，文案写明只约束私信回复、留空=仅主人/管理员、不影响评论/@/点赞、本地名单不改站内设置）、红卡 `BiliBlacklistCard`（`cfg.access.blacklist`，全渠道忽略、不读/不记/不唤醒/不回复/不互动、从加入起生效、旧历史不自动删除、不能拉黑管理员/主人、边界说明如实，不写「屏蔽全 B站」）；管理员复用真实 `AdminCard` 字段并入紫卡。外壳 `save()` 把 400 `BILI_LIST_ADMIN_BLACKLISTED` 的 `code/error/hint/conflicts` 传入 B站 红卡内显示（不静默丢、不假成功；失败时清旧「已保存」消息），卡内「从黑名单移除冲突 MID」只改草稿再保存；`reset()`/重读快照/成功保存清页面级错误。QQ/微信三名单仍编辑原 `allow/deny/admin/wechat.*` 草稿并底部保存；平台页 toast 统一走消息台 `notify` options；导航/PAGES 显示名改「B站」；`__test` 导出新原语。
- **测试/证据**：新增 `scripts/test-p77-s9-platform-parity.mjs`（**1259 项**：纯函数/原语 + 真实 `lib/client.js` 离线 Shell 交互——三平台各且仅一个开关、切/撤销/保存 payload+baseStamp、关态含残留错误全中性且 0 ErrorBar、启用错误卡内归位/重试真请求、B站名单编辑/草稿/撤销/保存 payload/后端 400 卡内显示/移除冲突后再保存、QQ/微信三名单编辑保存回归；无头 Edge 1440/1100/760 × 浅/深 × 9 个关键状态（qq/wechat/bili × on/off/error）= **54 条**测量与截图：0 横向溢出、S9 可见文字 0 裁切、状态卡/头部/开关/三名单跨平台同尺寸同类名、名单等宽等高/760 单列/长名单内滚、角色色 token 与关键文字对比度 ≥4.5）。同步更新 `test-client-contract`、`test-p74-s8-ui`、`test-ui-render`、`test-p75-s5-core-ui`、`test-p75-s6-periph-ui`、`test-p59-qq-ui`、`test-p55-qq-notes-ui`、`test-p77-s3-shell-ui`、`test-p54-ui-polish`（10-bili sha256 跟随）。截图/report 在 `_work/P77/s9/{shots,logs}/`；细节与新选择器见 `docs/cases/2026-12-20-p77-s9-platform-parity.md` 与 `_work/P77/s9/REPORT.md`。

## 未发布 · P77-S8（2026-12-20；B站私信回复白名单/黑名单真实本地闸门；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未写真实 data/config/~/.dsh、未发任何真实 B站 请求）

- **现象 → 修法**：`data/bili.config.json` 没有 `access`；B站页只有「没有按账号的白名单/黑名单」的只读占位；`dm-await --any` 把任何私信都写进短时记忆并唤醒、`dm --to` 陌生人通道不看白名单；评论/回复/@、动态、弹幕、收藏、分享、点赞不按账号名单判定；收件箱、点赞、鱼群采样、动态详情、热评、feed/search/gamefeed/prefs 等入站都不过滤账号。→ 新增纯逻辑唯一真源 `src/bili-lists.js`（`normalizeBiliMid/normalizeBiliAccess`：数字 MID 1~20 位无前导 0、数组或逗号/换行分隔、去重保序、非法项丢弃并回报 `BILI_LIST_BAD_MID/BAD_SHAPE` warning；`validateBiliAccessForSave`：黑名单含管理员/主人 → `{ok:false, code:'BILI_LIST_ADMIN_BLACKLISTED', error:'不能把管理员/主人加入黑名单', hint, conflicts}`，不静默丢弃；`createBiliAccessPolicy({access,ownerMid,adminMids})`：`isOwner/isAdmin/isBlacklisted/canDmReply/canInteractWith/filterItems/assertTarget/assertTargets/assertTextMentions/roleOf`；`createBiliAccessPolicyFromConfigs({bili,unified})`。**优先级：黑名单 > 管理员/主人 > 白名单 > 默认拒绝（仅私信）**；白名单只约束私信回复（空=仅主人/管理员，非空=白名单∪主人/管理员）；管理员/主人保存时不可入黑名单、运行时即使配置被手改也豁免；缺失/非数字 MID 入站按不可识别边界（黑名单不命中、私信不可回复），出站 `assertTarget` 一律 `BILI_TARGET_UNKNOWN` fail-closed；正文每个 `@/＠` 必须匹配主人/管理员登记昵称、数字 MID 或已校验的结构化目标，否则 `BILI_MENTION_UNRESOLVED`（不靠昵称猜人）。工具适配 `tools/lib/bili-access.mjs` 每次现读同一份 `data/bili.config.json` + `data/config.json` 的 `admin.biliMid`（不另存第二份、不复制存储）；`tools/lib/config.mjs` 与 `lib/store.js` 默认值加 `access:{dmWhitelist:[],blacklist:[]}`（`readDefaults().bili.access`；旧文件无 access 兼容；`readBiliConfig/normalizeBiliConfig` 读取/保存归一）；`saveBiliConfig` 写盘/备份前校验并返回 `{ok:false,code,error,hint,conflicts}`（成功 `ok:true` 并合并归一 warnings）；`lib/routes/config.js` 在任何配置落盘前按 `planned.admin.biliMid`（含管理员卡片同时改成黑名单账号/新管理员仍在黑名单）预校验并 400 返回 `code/error/hint/conflicts`，`saveBiliConfig` 拒绝同样 400；未改 `src-ui`（S9 接名单编辑与视觉）。**入站**：`dm-await.mjs` 的 `--any` 与默认主人分支先过 `canDmReply`（不输出被滤项、不推其 seen）；`scheduler.js` `dmTick` 解析后二次过滤（`--any` 同受约束，全滤→无记忆/无主人 touch/无唤醒）并把策略传 `recordBiliDmEvents`，`listenTick` 再过滤 `pullFeed` 结果后才算 fresh/who/唤醒，`liveTick` 只允许带可靠 `uid=` 且非黑名单的 `AWAIT_HIT` 行唤醒（缺 uid/黑名单不唤醒）；`src/bili-dm-memory.js` `recordBiliDmEvents` 函数内再守卫（可注入或读当前数据根配置，黑名单/非白名单/非数字 MID 不落盘，返回 `blocked`）；`src/memory-digest.js` `shortBlock/renderRecentMemorySections` 渲染前按 `speakerId` 过滤旧 `bili-dm` 记录（旧文件不删）；`tools/lib/msgfeed.mjs` `pullFeed` 按 `user.mid` 先滤（覆盖 comment-await/comment-digest/scheduler）、`resolveLatestReply` 黑名单 mid 直接 null 且楼中楼按 `r.mid` 过滤；`likes.mjs` 按点赞者 mid 过滤；`fish-guard.mjs` `fetchCommentSection/fetchReplies/assessFishFlood/planFishGuard` 全程带策略（黑名单不计鱼数/鱼 MIDs/鱼回复/样本，不当聚拢或点赞目标）且 `likeFishComments` 目标再 `assertTarget(mid,'like')`；`dynamic.mjs check` 作者过滤；`debrief.mjs/video-content.mjs/subtitles.mjs` 对 `view.data.owner.mid` 在黑名单的视频整片不读不输出（热评按评论作者过滤）；`feed.mjs/search.mjs/gamefeed.mjs/pref-scan.mjs/watch-history.mjs/fav.mjs --list` 按作者 `mid/upMid` 过滤（旧历史文件不删不改）；`attacks.mjs/attack.mjs` 入队/读列表按可得 mid 过滤，`reply-draft.mjs` 新增可选 `--mid` 并在 add/list/show/take 校验（take 被拒不删条目），`routes/bili.js GET /pending` 读列表过滤（无 mid 旧草稿由 `comment.mjs` 读楼解析兜底）。**出站**（先既有总闸 `interact.enabled`/限额闸，再名单；拒绝不发任何写请求；`--dry` 也先判）：`dm.mjs` 在 `--to`/默认主人任何预览/发送前 `guardBiliTarget(TO||OWNER,'dm')`（黑名单/非白名单/非法目标 exit 3 零请求）；`comment.mjs` 楼中楼先读楼解析作者（解析不到 `BILI_TARGET_UNKNOWN`、黑名单 `BILI_BLACKLISTED_TARGET`，在登录态/签名请求之前）、正文 `@` 提前守卫+鱼群聚拢自动补 @ 后的最终守卫（`resolved`=被回复作者/鱼群目标，`allowedNames`=主人/管理员登记昵称）、聚拢目标二次守卫；`dynamic.mjs post`/`edit-dynamic.mjs` 正文 @ fail-closed；`dynamic-image.mjs` `--at` 目标 `assertTarget` + 正文 @ 守卫（先于读图/上传）；`dynamic-image/edit-dynamic` 补上既有 `assertInteractEnabled` 总闸（`--go`）；`danmaku.mjs send` `--reply-mid` 目标校验、只给 `--reply-dmid` 无可靠 mid 拒绝、正文 @ fail-closed，`history` 按 `row.uid` 过滤，`live` 带 uid 的 `DANMU_MSG/INTERACT_WORD/SEND_GIFT` 过滤；`share-dynamic.mjs/daily.mjs/fav.mjs` 用 `ownerOf(bv)`/`view.data.owner.mid` 先守卫（缺失作者 mid fail-closed、黑名单拒绝，不转发卡片/不退文字/不收藏/不写账；fav 新记账带 `upMid`）；`lib/forward.mjs createForward(origId,text,{authorMid})` POST 前 `assertTarget(authorMid,'share')`（返回 `{ok:false,code,error,hint}`）；`tools/lib/outbound-guard.mjs` 既有出站身份闸保留不动。**边界**：`danmaku-await` 仍声明未实现（exit 3，不产生唤醒；B-01）；视频弹幕 XML 只有发送者哈希无 uid → 不按账号过滤（B-02）；入站纯文本 @昵称无法逐人归属（B-03）；旧历史不删、无可靠 mid 的旧自由文本不追溯清除（B-04）；视频内容内提及/字幕/画面/匿名聚合（B-05/B-06）；无「关注用户/转发他人动态」CLI 入口（B-07，不编造）。本地闸门不发站内设置请求；界面由 S9 如实写「只约束私信回复」「本地名单，不会修改 B站 站内设置」「历史记录不会自动删除」，不得声称屏蔽全 B站。
- **测试/证据**：新增门禁 `scripts/test-p77-s8-bili-lists.mjs`（**31 组**纯逻辑表驱动：归一非法 warning/保存校验管理员主人拒绝且不静默丢弃/角色×动作矩阵/黑名单∩白名单/管理员被手改进黑名单运行时豁免/空名单与非空名单/filterItems/assertTarget/assertTextMentions @ fail-closed/冻结/配置构造）与 `scripts/test-p77-s8-bili-gates.mjs`（**29 步**隔离临时数据根 + 假 fetch：真实 `store.readBiliConfig/normalizeBiliConfig/saveBiliConfig`、真实 `/api/config` handler 400 与合法保存、真实 `msgfeed.pullFeed/resolveLatestReply`、`comment-digest`/`likes`/`danmaku history`/`dynamic check`/`debrief`/`video-content`/`subtitles`/`dm`/`comment`/`dynamic post`/`dynamic-image`/`edit-dynamic`/`danmaku send`/`share-dynamic`/`fav`/`attack`/`reply-draft` 子进程、`attacks.mjs`、`routes/bili.js /pending`、`fish-guard planFishGuard/likeFishComments`、`recordBiliDmEvents`、`memory-digest` 渲染、真实 `startScheduler` 的 `listenTick` 与经启动定时器触发的 `dmTick`（真实 `dm-await` 子进程）——断言黑名单/非白名单的正文与昵称不进入 prompt/唤醒/短时记忆/任何持久化文件、旧记忆/旧队列/旧草稿文件仍在、拒绝时无写请求（请求数 0 或仅目标解析 GET）、总闸优先、无站内设置请求）。同步旧门禁：`scripts/test-bili-dm-memory.mjs`（改用数字 MID + 注入名单，新增陌生人/黑名单/非数字不落盘与“不传 access 时读当前配置”）、`scripts/test-fish-guard.mjs`（点赞目标夹具补 `mid`，出口要求可靠 MID）。生成物：`gen-test-manifest`（gate **842** / 断言 **44460** / fast **533**）、`test-assert-baseline --write`、`gen-project-state`、`release-manifest` 刷新；`docs/cases/2026-12-20-p77-s8-bili-lists.md` 已登记。**未验**：真实 B站 网络/账号（全部假 fetch）、真实 DSH 重启后 S9 页面编辑与实机目检、`danmaku-await` 恢复实现、`daily.mjs` 未单独跑整条发布链（作者守卫与 `share-dynamic` 同型并共用 `createForward` 守卫，直接调用已测）。S13 复核全量门禁与真实环境。

## 未发布 · P77-S7（2026-12-20；开关/看护/诊断/基础环境修复入口按真值表与现状重做；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未重启 DSH、未写真实 data/config/~/.dsh、未启动/重启桥接、未发消息/付费）

- **现象 → 修法**：主人没开 QQ/主循环（或停了手机网关）却仍被红色看护横幅/顶栏黄红药丸吓到；关闭后残留 `running/error`、工作画画「待命」、SnowLuma 未配置/从未连上都各页各写一套三元式；诊断页仍按「四子系统/平台接入/旧语音包」体检，`diag.ok` 用 `name.includes('可选')` 豁免，optional 被画成黄点；「新手安装（基础环境）」名字与步骤像会下载安装 SnowLuma/模型，白名单写入会替换已有群名单。→ 新增共享真值表纯函数 `src/subsystems/status.js`（`normalizeStatusTone/deriveSubsystemStatus/deriveQqStatus/deriveWechatStatus`；关闭=中性永不告警、启动中/待任务/无法确认/选装未配置=中性、启用未跑=黄提示、**只有真实失败 error/确认断线=红且计入失败**）与前端镜像 `src-ui/03b-status.js`（新门禁逐行对拍）；顶栏六药丸（SUSP-06 旧公式删除，带 `data-subsys-pill/tone/state-key`）、开关页运行参数/四格状态/总控六磁贴、进程卡四行、`LifeStatusHero`（收 `mainState`，主循环关闭=中性并禁用唤醒，仍显示睡醒/闹铃）、诊断页全部消费同一结论；`07b` 接收 `qqEnabled`（QQ 关着时桥接在跑+SnowLuma 掉线不再染红）。看护事件按当前适用性过滤：`src/health-watch.js` 新增 `healthApplicabilityContext/healthEventApplicable`（bridge→主循环、snowluma/wake-suspended→QQ、mobile-gateway→mobile.enabled；配置读不到一律保持适用），`GET /api/health-events` 每条附 `applicable`、只对适用事件计 `counts`（含 `unacked`）、适用事件排前，`GET /api/gate-events` 也给 health 行附 `applicable`；原始事件只追加不删、ack 不改写、重新启用后未确认真实断线自动恢复；`healthBannerTone(events, applicability)` 与组件只对适用事件染色/显示/ack；探针期望规则/阈值 3 次/10 分钟去重/60 分钟升级/never-up 一条均未改。诊断页重做：九组 `基础环境/主循环/QQ/微信/B站/工作/画画/平台 / 需自备/安全与可选`；六子系统真值表判定（关闭 ok 中性、启用未跑 warn、真实失败 fail）；「微信小助手」只在微信启用时要求（fake/未登录/没跑=可处理黄；lastError=红；读不到=中性 warn）；「QQ 主人与白名单」「唤醒额度」从 `doctor.js` 迁来按开关判定（没开 QQ=optional；单用户默认配置不再红）；B站未登录 cookie/ffmpeg/VoxCPM2 本地语音/MiniMax·火山云端语音/ComfyUI 本机画画引擎/记忆简报=optional（中性，不计失败，需自备不下载）；旧语音包端口与 `voice-local/*.bat` 诊断项删除；`summarizeDiagnostics` 只按 level（`ok=fail===0`、`overall/noFailures/counts/state`）并回传，optional 行/卡中性，汇总四卡真实计数（必须项/建议处理/需自备可选项/通过）；工作目录可写只在工作启用时探测；头徽标、组徽标、帮助文案同步，左侧体检右侧日志/需要你处理/备份/队列/路径结构与按钮保留。「新手安装（基础环境）」文案/行为诚实化：`lib/services/install.js` 步骤改名（本机 npm 依赖·可能联网 / 注册 DSH 只更新本插件条目并先备份 / 只补缺失配置令牌 / 只发现本机 SnowLuma 不下载不安装，离线记 `skipped` ○ 不再是 ✗ / 只读检查可选组件不下载 / 按需启动桥接不安装 SnowLuma），白名单写入前合并已有群（`install-apply` 同样只追加），弹窗顶部常显修复入口说明（插件已运行后只补本机依赖/注册/配置/白名单；不下载 GENZAI 本体，不安装 SnowLuma/模型/权重/平台；不清空覆盖已有 data/config/密钥与无关 DSH 设置；首次从零安装用发布包 `dist/installer/install.bat`；需要 Node/npm 可能联网/用 pnpm 物化）；按钮 title/表单/进度/完成/错误提示同步。
- **测试/证据**：新增 `scripts/test-p77-s7-status-diagnostics.mjs`（**325 项**：§1.2 逐行真值矩阵服务端/真实 `lib/client.js` 逐项对拍；QQ/微信复合；`normalizeStatusTone`；`healthBannerTone(events, applicability)`；真实 `createGateEventStore`+`createMiscHandlers` 的 applicable/counts/原始文件字节不变/ack 不改写/重新启用恢复/mobile 单独开关；`summarizeDiagnostics` 仅 fail 拖红且名字含「可选」不豁免；旧过时项扫描清零；修复入口叙事与白名单追加）与 `scripts/test-p77-s7-health-ui.mjs`（**337 项**：真实 `lib/client.js` 离线 Shell/DiagnosticsTab 渲染交互——全关+残留+历史事件全中性无红条、启动中/待任务中性、启用未跑全黄非红、六项真实失败全红+红横幅+「知道了」POST 适用 ids、SnowLuma 未配置黄/曾连上掉线红、进程卡可选中性/真实错误红、诊断通过/失败两组九组顺序/四卡计数/optional 中性/按钮真实请求/修复弹窗诚实与 install-run skipped ○；无头 Edge 5 状态 × 浅深 × 1440/1100/760 = **30 张** `_work/P77/s7/shots/`+`report.json`，全部 overflowX=0、磁贴/药丸不出视口）。同步旧门禁：`test-diag-subsystems`（重写）、`test-diagnostics-routes`（重写）、`test-doctor`（基础环境/安全化重写）、`test-service-install`、`test-doctor-snow-state`、`test-ui-render`（665）、`test-client-contract`、`test-p48-ui`、`test-p75-s5-core-ui`、`test-voice-system`（跟随 S6 迁到 `src/tool-surface-rules.js` 的真源，修掉旧位置断言）；`gen-test-manifest`（gate **840** / 断言 **43928** / fast 531）/`gen-project-state`/`release/install-manifest.json` 由脚本重生成；`docs/FILE-MAP.md`、`docs/cases/2026-12-20-p77-s7-health-diagnostics.md` 已登记。**未验**：真实 DSH 重启后实机目检/活机真实配置截图、真实 SnowLuma/微信小助手/语音/ComfyUI 运行态（只用夹具）；S13 复核安装器从零安装与全量门禁。

## 未发布 · P77-S6（2026-12-20；工具页按运行时真源重做；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未重启 DSH、未写真实 data/config/~/.dsh、未调用真实工具/付费/发消息）

- **现象 → 修法**：工具页靠手抄 `MAIN_RAW` + `PAINT_RAW`（2 个）显示，总数 89 而运行时实际注册 91（漏 `paint_video`/`paint_music`）；默认计数 QQ 55 / 微信 33 / 画画 14 与运行时最终可见（47 / 30 / 16 个 MCP）对不上；不含宿主内置工具、能力层、`toolProfile`、隐藏原因/用途/生效时机，还保留过时 KPI/手抄 chips/旧说明。→ 新增 `scripts/gen-tool-registry.mjs` → `src/tool-registry.generated.js`：从真实注册源码抽 genzai 87 + paint 4 工具名与真实注册描述首句，并从 8 个 `agent.cordis.yml` 读 profile 与预设挂载的宿主工具包（`--check` 进新门禁）。新增 `src/tool-surface-rules.js`（从 `mcp-snowluma-safe.js` 抽出的 `TOOL_CONFIG_FLAGS`/`PROFILE_HIDDEN`/档位解析/默认 flag，唯一真源）、`src/tool-surface-runtime.js`（唯一求值函数 `evaluateFinalTools` / 注册期 `mcpRegistrationDecision` / 守卫 `runtimeAllowed`+`finalizeDenyList` / `normalizeToolConfig` / `switchImpact`；固定隐藏原因码表 + 中文标签；按 profile 白名单×能力层×注册期开关×toolProfile×localText.roles×宿主目录×CUA 租约×生命睡眠×回合收窄输出每个工具的 full/short 名、来源、一句话用途、`visible`、`hiddenReasons`、`needsRestart`）、`src/tool-host-catalog.js`（已知宿主工具用途/分组 + 按预设/全局包推算挂载）。`mcp-snowluma-safe.js` 删除本地两张表，注册包装器与 `home_capability` 都只调 `mcpRegistrationDecision`；`genzai/qq/wechat-tool-restrict.mjs` 改读 `readQqConfig()`（`bridge.json`；旧读 `readUnified()` 的 `config.json` 无 `socialV2`/`wechat`，能力层恒默认，会把默认开的朋友圈读取/赞/评论误拒、开启语音/发布后 schema 与守卫矛盾）并改用共享 deny/allow，每次全量重装按当前配置重算。**QQ 旧收尾三工具按运行时实况统一**：仍注册/可调、只是默认提示词不再要求，纠正 `tool-visibility.js` 的假注释；不标 retired，`qq-legacy-closure` 仅留码表；`TOOL_GENERATION` 不加（未增删/改名工具）。`lib/routes/tools.js` 的 `GET /api/genzai/tools` 读已保存配置 + 只读租约，返回 `buildToolSurfaceView`：六个页面系统（主循环/QQ/微信/B站/工作/画画）、11 个真实场景（主循环常规/自选任务/自主意图/睡眠中；工作 3 级 work / 2 级 work-safe / 1 级 work-danger，旧反写 label 已修；dev 为规则 profile 不进系统选择）、每场景全部工具及原因/计数、`switches`（动态 flip 对账 53 个真正生效开关：39 flag + 档位 select + 4 角色 + 9 能力；三个调用期 403 开关如实标「不隐藏工具定义」；无影响键不展示）、`effectiveAt` 与「按当前已保存配置预演 / 完全重启 DSH 后才更新 MCP schema」caveat；GET only、405 `TOOLS_METHOD`、500 `TOOLS_VIEW_FAILED` 带 `code/error/hint`。`src-ui/16h-tools.js` 重写：顶部「先选系统，再看场景」六系统 tab（6/3/2 列）+ 场景 tab；固定高度工具卡默认只列「将拿到」，勾选「同时看被隐藏及原因」同组追加隐藏行与中文原因徽标；每行短名+完整名/用途/来源/「注册期·需重启 DSH」或「即时·守卫」/状态或原因；按用途分组、卡身独立滚动；开关收进默认折叠次级卡（按用途分组，逐项标注保存+重启 DSH / 守卫即时·schema 需重启 / 仅调用期 403，草稿与已保存不同标「未保存」；宿主目录只读）；错误/空 systems 走 `ErrorBar` 带重试不假 0；口径折叠卡列原因码。`console.css` 末尾新增 P77-S6 token/rem-only 块（无 px/hex/rgba/height:100%）；`17-app.js` 工具页描述同步；旧 KPI/手抄 chips/`TOOL_SWITCH_GROUPS` 退役。
- **测试/证据**：新增 `scripts/test-p77-s6-tools-surface.mjs`（**44768 项**：生成物 vs 真实注册源码；映射/默认值 vs `DEFAULT_CONFIG`；12 配置 × 9 profile 纯函数矩阵；真实 MCP stdio 子进程 listTools 逐 profile/开关对账 genzai 87+paint 4；隔离临时数据根的真实守卫子进程逐候选对账 schema∩guard==求值；QQ 旧收尾仍注册；动态条件；`/api/tools` 契约）与 `scripts/test-p77-s6-tools-ui.mjs`（**378 项**：静态退役/CSS 卫生 + 真实 `lib/client.js` 离线渲染交互 + 无头 Edge 12 组 1440/1100/760×浅深：0 横向溢出、6/3/2 列、卡内滚且卡头不动、对比度最低 浅 5.43:1/深 6.72:1；截图 `_work/P77/s6/shots/` 12 张+`report.json`）。同步旧门禁 `test-tools-api`（重写）、`test-ui-render`、`test-p59-ui-density`、`test-p60-ui`、`test-wechat-tool-scope`、`test-local-text-tool`、`test-capability-tool-surface`；夹具补拷 `test-mcp-composite-tools`、`test-qq-model-view`。`docs/FILE-MAP.md`、`docs/cases/2026-12-20-p77-s6-tools-surface.md` 已登记。**未验**：宿主目录按预设+已知目录推算（未读真实会话 `tools.view()`）；真实 DSH 完全重启后 schema 实机目检由 S13 复核。

## 未发布 · P77-S5（2026-12-20；同类保护三平台统一页 + 微信同类保护真逻辑；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未重启 DSH、未写真实 data/config/~/.dsh、未发真实微信消息、未跑真实 helper）

- **现象 → 修法**：同类保护只有 QQ/B站 两块并排状态卡，参数收在默认折叠卡里、卡头另有一颗保存按钮，没有微信；微信群只有三名单/自由插话/群策略自动参与，没有同类扎堆保护。→ 新增共享昵称归一 `src/fish-name.js`（QQ `fish-guard.js` 改用同一实现，口径不变）与纯函数模块 `src/wechat/same-protection.js`（`DEFAULT_WECHAT_FISH_GUARD` 默认 `enabled=false`；归一/`normalizeWechatName`/`isSameKindName`/`classifyWechatSender`/`assessWechatSameKind`/`cooldownActive`/`triggerCooldown`/`appendWechatFishGuardTrigger`/`viewWechatSameProtection` 等；原因码固定 `same-count|same-streak|same-streak-single|same-ratio|cooldown`；每群日志≤30 条，仅 `{at,groupId(短哈希),groupName(脱敏),reason,sameSenders,sameMessages,totalMessages,sameRatio,consecutiveSame,until}`，不存正文/昵称/完整 wxid/群 id；senderId 缺失不计数、不豁免整群）。`src/wechat/config.js` 的 `DEFAULT_WECHAT_CONFIG.fishGuard` 与 `normalizeWechatConfig` 接入默认/归一真源（`config.example.json` 重生成、`test-config-keys` 显式登记 19 个 `wechat.fishGuard.*` 键）；UI 元数据只在 `src-ui/05-schema.js` 新增「同类保护（微信）」19 字段，默认值仍来自 `/config/defaults`。`src/bridge/wechat/runtime.js` 在名单/去重/自身过滤之后接入同类保护闸：**默认关闭零行为变化**（同输入同 now/rng 落盘逐字节相同、不新增运行态键、不改变 rng 消耗）；开启后只抑制群内自动参与——旧 `freeChat`（`freeChat` 状态先在副本上掷骰，被接住则丢弃=不消耗 `lastFreeChatAt/freeChatTimes`）、`requireAt=false` 的 `group_open`、chat-policy `online_batch` 与 `proactive`（`processInbound` 命中拦截时回滚策略状态：不扣每日额度、pending 保留；定时 `tick` 的 `onWake` 再过一次闸并返回 `false` 保留 pending/候选）；`@`/叫名/别名/引用/暗号/管理员主人私聊/管理员群内发言照常且不延长冷却；不删不拦 `chat.history` 与短时记忆；冷却/记录持久化在 `wechat-runtime.json` 的 `state.sameProtection.groups[短哈希]`，重启保留；`overview().sameProtection` 输出 `{enabled,activeGroups,todayCount,records,config 摘要}` 并随既有 `/api/wechat/overview` 透传（只读，不新增写路径）。→ 页面 `src-ui/16k-same-account.js` 重做：显示名统一「同类保护」（NAV/PAGES/QQ/B站页指针与说明；内部 id `same-account`、配置键、旧接口/深链不变；字段组改「同类保护（QQ）/（B站）」并新增微信组，风险 regex 同步）；顶部平台选择来自 `SAME_ACCOUNT_PLATFORM_DEFS` 登记表 map（非三块硬写业务；`role=tablist/tab/tabpanel`、roving tabindex、方向键/Home/End、aria 绑定；每项一眼见启用/关闭/冷却中/读取中/无法确认 + 今日触发 + 最近状态）；下方所选平台默认展开固定高度卡片（`--qbw-same-card-h: clamp(18rem, calc(100vh - 32rem), 34rem)`，卡头 `flex:0 0 auto` 固定，卡身 `flex:1 1 0; min-height:0; overflow-y:auto` 独立滚动；KPI 四格 + 最近一次 + 参数全部默认展开；QQ 15/微信 19/B站 24 字段可编辑，字段隔离只显示本平台）；删除页内自己的保存按钮，`17-app.js` 传入 `defaults/dirty`，保存统一走底部消息台（卡头只显示 `[data-same-save-state]` 已保存/有未保存改动 + 桥接运行态语义）；读取失败卡内 `ErrorBar`（带重试）+「无法确认」/「—」，不显示假 0；刷新通知走 `notify` 的 `{level,detail,hint,source}`；最近触发表合并三平台后只显示当前平台、最多 10 行，空态按平台说明；QQ/B站只读明细保留在选中平台的折叠 Module，微信有 `[data-same-wx-boundary]` 只读边界（白名单优先/只抑制自动参与/直接找照常/历史记忆保留/不猜身份/脱敏/关闭立即恢复）。`console.css` 旧 P55 同类保护块替换为 P77-S5 token 化新块（三列平台选择，≤860px 单列；无 `height:100%`、无 hex/rgba/px）。
- **测试/证据**：新增 `scripts/test-p77-s5-wechat-same-protection.mjs`（**213 项**：纯函数/归一/昵称同口径/classify/assess 四原因与优先级/窗口/群隔离/senderId 缺失/显式名单/豁免/鱼窝/冷却/日志脱敏与读回再清洗/只读视图；全内存 fake helper runtime 集成：关闭逐字节等价与 rng 对照、freeChat/group_open/online_batch/proactive 拦截、冷却/到期/续保/群隔离/重启保留/关闭即时恢复、点名叫名引用管理员放行且不延长冷却、历史与短时记忆照常、overview 脱敏扫描）；新增 `scripts/test-p77-s5-same-protection-ui.mjs`（**273 项**：静态 + 真实 `lib/client.js` 离线渲染/交互/键盘/通知/错误空态/平台过滤 + 无头 Edge 3 平台 × 浅深 × 1440/1100/760 共 18 组布局度量：无横向溢出、卡头滚动位移 0、卡身可滚、3/3/1 列、字段数、页内 0 保存按钮）。同步旧门禁 `test-p55-same-account-ui`（按新页重写）、`test-ui-render`（FE-33 间距旧钉换 CSS 类/token）、`test-p59-ui-density`、`test-p54-ui-polish`（10-bili.js 哈希随改名刷新）、`test-p77-s3-shell-ui`（同类保护页旧保存按钮钉改为无第二保存入口）、`test-p30-ui`、`test-mobile-desktop-ui`、`test-p48-ui`、`test-client-contract`、`p59-page-budget`、`ui-tabs` 的旧显示名/分组/保存断言。回归通过 `test-fish-guard`、`test-qq-fish-guard`、`test-wechat-config`（259）、`test-wechat-policy`（233）、`test-wechat-runtime`（339）、`test-wechat-routes`（216）、`test-config-keys`、`test-config-defaults-sync`（66）、UI 四件、`test-ui-hints/css/contrast/composition/tokens` 等；截图证据 `_work/P77/s5/shots/`（18 张 + `report.json`），完整日志/报告 `_work/P77/s5/` 与 `docs/cases/2026-12-20-p77-s5-same-protection.md`。**未验**：真实 DSH 重启后实机目检、真实微信账号/helper/群聊线上验证仍待 S13；本轮只用夹具。

## 未发布 · P77-S4（2026-12-20；安全与隐私四卡重排 + 用量与额度统一密钥口径；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未重启 DSH、未写真实 data/config/~/.dsh）

- **现象 → 修法**：安全与隐私页顶部 `StatusHero` + 三张状态卡（完整性/外网/权限）与下方四个可折叠 `SecSection` 重复报同一组数字，「高级」默认收起，页面被撑得很长；用量与额度页在 P76-FIX 统一到 `deepseek-official` 后仍在主循环/QQ/B站/工作/画画五张卡底部重复「旧分系统密钥 · 仅留档 · 说明/清除」行，微信卡还写「微信用默认模型 key，不单列密钥行」制造缺密钥错觉；7 天迷你柱只有一天数据时一根柱子被拉满整行像深蓝大横条。→ `src-ui/16-security.js` 重排：顶部精简为一条紧凑安全结论（`.qbw-sec-verdict[data-sec-verdict][data-hero="security-overall"]`：结论 + 待处理/文件权限/本体完整性/外网可达四项关键数字 + 隐私策略/时间 + 一颗最紧急操作 + 刷新；不再摆三张状态卡），主体为 2×2 四张同构固定高度卡片（`data-sec-card`：检查与风险 / 留下的记录 / 我的数据 / 高级工具），全部默认可见不可折叠，卡头固定、卡身 `flex:1;min-height:0;overflow-y:auto` 独立滚动；高度统一走 `--qbw-sec-card-h:clamp(13rem,calc((100vh - 24rem) / 2),24rem)`，1440/1100 两列（整页不滚）、≤860px（768/760）单列（整页正常纵向滚）；全部原有功能保留（加固、重新检测外网、重建基线、检查项与完整路径折叠、日志敏感命中/最近锁定、记忆申请只读/高风险技巧/最近安全事件、数据根/自检/打开文件夹/搬家/清缓存/导出脱敏/归档/恢复/日志内容级别、开发放行理由确认、临时放行、受保护文件/目录权限明细/原始报告），确认仍走站内居中弹窗，通知改走 notify 的 `{level,hint}` 选项；状态色按契约：high 真实风险红、medium/warn 黄、low/无法确认中性灰、开发放行黄、目录未收紧红。`src-ui/14-token.js`：`TOKEN_SCOPES` 去掉 `hasKey`，删除 `KEY_SCOPES`/`KeyRow` 与五张卡的旧密钥行及旧 CSS；新增集中折叠的 `LegacyKeys`（默认收起、`data-legacy-toggle/-panel`）只挂在 hero「DeepSeek 统一入口」旁：只读展示已配置的旧凭据/旧路由写法，清除仍先 `askConfirm` 再走既有 `onKeyAction("clear", id)` → `/token-keys`，错误在面板内显示，不提供任何写 key/切路由入口，不改后端存储，不显示 key 值/ref/路径；统一入口可见写明「所有子系统共用同一份默认 DeepSeek 凭据（DEEPSEEK_API_KEY / 数据目录 model-keys.json / DSH 凭据）；本页只读余额，不改密钥」；迷你柱固定铺满最近 7 个自然日（缺数据浅色空槽），不再出现单日深蓝大横条；七卡/总额 hero/周报/历史 7·30·90/底部唯一「能力与额度」卡与 `onChange(scope,pair)`/`onSaveScope(scope)`/`savingScope` 接口不变。
- **测试/证据**：新增门禁 `scripts/test-p77-s4-security-tokens-ui.mjs`（266 项：静态口径 + 真实 `lib/client.js` 离线渲染/交互 + 无头 Edge 整壳布局度量 1440/1100/768/760 × 浅/深）；同步更新 `test-p74-s8-ui.mjs`、`plugins/.../test-ui-render.mjs`；`test-p48-ui.mjs`、`test-p76fix-pages-ui.mjs`、`test-p77-s3-shell-ui.mjs`、`test-client-contract.mjs` 仍通过；UI 四件通过；硬编码 px 3828 ≤ 3949（hex 37 ≤ 38，rgba 5 ≤ 27）。离线整壳截图 42 张 + `report.json` 在 `_work/P77/s4/shots/`（全量 overflowX=0、clipped=0、四卡等高、卡头滚动位移 0、卡身可滚、2/2/1/1 列）。详见 `_work/P77/s4/REPORT.md` 与 `docs/cases/2026-12-20-p77-s4-security-tokens.md`。

## 未发布 · P77-S3（2026-12-20；桌面外壳与全站控件；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布；未重启 DSH、未写真实 data/config/~/.dsh）

- **现象 → 修法**：左侧「AG」只是不可点的占位 div，全局刷新只能点侧栏底部「重新读取」且不确认就丢草稿；`notify` toast 4 秒必消失、不分级别，`err/warnings/notes` 散在 body 顶部；下栏常驻三颗灰态保存按钮；页面 `props.reload` 与全局刷新是同一个 `loadBootstrap(true)`，页内「刷新状态」会覆盖未保存配置草稿；保存 409 还让用户点即将删除的「重新读取」。→ `17-app.js` 把 `.qbw-brand-mark` 改为原生 `button.qbw-brand-mark[data-brand-refresh]`（S10 换新 LOGO 沿用热区）：有草稿先 `askConfirm` 居中危险确认，取消不发请求、不丢草稿，确认才重读并丢弃草稿；删除侧栏「重新读取」按钮。新增 `src-ui/16y-msgdesk.js` + `console.css`：下栏改成常驻消息台（`.qbw-msgdesk`，底部 flex 固定、不随正文滚动），统一 `ok/info/warn/error`，每条含一句话正文、可展开详情（原因/下一步/时间）、可选动作（重试/去开关页/刷新配置…）与单独关闭；`role=log` + `aria-live`（错误 assertive/其余 polite）；错误/警告驻留直到关闭、被后续成功/新错误替代，ok/info 只留最近 8 条；旧 `toastText/err/warnings/notes`、4 秒定时器、`.qbw-toast` 删除，`notify()` 兼容旧 `✓/✗/⚠` 字符串分级。保存 warnings 逐条 warn、notes info、桥接重启失败 error；409 提示「左侧项目标志刷新配置（会先确认）」或页内重新读取，不自动套 stamps、不提供重试保存。下栏只在 dirty 时出现「撤销改动」与主保存按钮；桥接在跑=「保存并生效」+ ▾ 菜单里的「仅保存（不重启）」；没在跑=「保存」且无次要入口；撤销恢复上次保存的配置与额度快照并进消息台提示；额度页「保存这张卡/保存总额」仍走原 `/token-budget` 保存。页面 `reload` 改为非破坏性 `refreshStatus`（有草稿时不应用服务器配置快照）；微信页头重复的全局「重新读取」删除；同类保护卡头保存按钮按 `overview.bridge.running` 决定文案与 `onSave(true/false)`；B站抽屉底部让位跟随 `.qbw-msgdesk` 高度（`ResizeObserver`）。
- **测试/证据**：新增门禁 `scripts/test-p77-s3-shell-ui.mjs`（150 项：静态契约 + 消息台纯函数 + 离线真实 `lib/client.js` 交互：LOGO 取消/确认/无草稿/加载失败重试、保存两路径、失败/重试 4 秒后仍驻留、warnings/notes、桥接重启失败、409 草稿保留与不套 stamps、撤销含额度草稿、页内刷新不丢草稿、桥接未运行仅「保存」）；同步更新 `test-client-contract`、`test-config-save-stamps`、`test-p75-s6-periph-ui`、`test-p55-same-account-ui`。CSS token 门禁全过（硬编码 px 3921 ≤ 3949）；离线整壳 54 张截图 `_work/P77/s3/shots/`（1440/1100/760 × 浅/深 × 8 状态）：`overflowX=0`、正文与消息台重叠 0px、菜单/确认框不越界、消息正文/动作对比度 ≥ 5.4:1。完整提交、595 静态控件归属与 22 条 SUSP 处置见 `_work/P77/s3/REPORT.md`。

## 未发布 · P77-S2（2026-12-20；安装/更新/发布引擎；版本仍 1.31.0，不 bump、不打 tag、不 push、不发布）

- **现象 → 修法**：旧更新链没有“发行版安装记录优先于自动更新”的信任判定，也没有强制 SHA-256/大小的整包校验与退出后备份/自动回滚；旧 zip helper 只覆盖不恢复。新增 `src/install-record.js`、`plugins/dsh-genzai-sim-agi/lib/{release-zip,release-engine}.mjs`、`scripts/lib/release-transaction.mjs` 与 `scripts/release-build.mjs`：git 工作区永远优先拒绝（`UPDATE_DEV_WORKSPACE`）；无官方发布源诚实 `unconfigured`；只信配置的官方源（HTTPS / GitHub 正式 Release 资产；本机 HTTP/file 模拟源走同一路径）；下载后校验大小、SHA-256、zip 安全与包内逐文件哈希；暂存待重启，独立 helper 退出后仅备份/替换/验证清单内程序文件，失败自动还原，冲突保留 `rollback-failed` 与备份，可启动恢复/手动按 id 回退。用户额外文件与 `data/`、`config.json`、密钥、运行期包不覆盖/不删除。
- **接口**：新增 `GET/POST /api/release-update`（`check/download/apply/cancel/rollback`）；旧 `/api/updates`、旧 UI 字段与 `apply-update.mjs` 旧 `kind=zip|git` 兼容保留，S11 再接新界面。默认配置 `updates.releaseSource=''`，正式仓库 URL 由发布轮填入。
- **安装/发布**：`release-excludes.mjs` 唯一口径放行 `dist/installer/**`、`dist/README.md`、`release/README.md`（仍排除数据、密钥、依赖、日志、缓存、`_work`、assets/roles 等）；`release-build.mjs` 从干净提交对象生成候选 zip、包内 `release/update-manifest.json`、外部 `update-manifest.json`/`.sha256`/候选说明/回执到 `_work/P77/release/<version>/`。安装器隔离环境 `--skip-deps` 可重复运行，成功后写 `.genzai-install.json`；不覆盖已有 data/config/密钥/DSH profile 用户设置；doctor 报告脱敏并显示安装形态。
- **测试/证据**：新增 `test-install-record`、`test-release-zip`、`test-release-build`、`test-release-engine`、`test-release-engine-http`、`test-release-github-source`、`test-release-update-api`、`test-installer-isolated`；报告 `_work/P77/s2/REPORT.md`。真实公网 GitHub/正式发布未验（待发布轮）。

## 未发布 · P76-FIX S3（2026-12-20；发声页只留新架构 + 旧云端（火山备选）接入新能力架构；版本仍 1.31.0，不 bump、不打 tag、不 push；未重启 DSH、未真实付费云、未发消息、未下载模型、未改真实记忆/聊天/附件）

- **现象 → 修法**：主人指出「发声页还有旧前端的显示，把旧云包和旧云端接到新架构上，不要保留兼容」。根因是 `src-ui/11-persona-memory.js` 仍保留 `CloudStats`/`CloudForm`/`LegacyVoicePanel` 三个旧组件，`VoiceTab` 底部把它们塞进默认折叠的 `<details id="voice-legacy-compat">` 兼容区，并写「旧的画画音乐生成在兼容期仍可用」「旧语音包兜底」；旧云端火山备选的配置/试音只走旧表单 → 旧桥接 `/api/voice/cloud/{config,usage,test}`，而 `voiceCenter` 在 `lib/index.js` 没有注入 `readVolcSettings`，真实已配置也恒显示 `unconfigured`。
- **发声页只留新架构**：`11-persona-memory.js` 重写——删除旧组件整段源码、兼容 `<details>`、旧兜底/兼容期文案；新结构 = `StatusHero`（职责+本地说话真实状态+刷新）→ 4 张对称 `StatusCard`（本地说话 / 唱歌 / 生成歌曲 / 云端备选，数值全部来自 `voiceCenter`，ACE-Step `ACESTEP_SMOKE_FAILED`/`sing` 如实未配置不冒充）→ 「云端发声」来源卡（MiniMax 主用只读：`MINIMAX_API_KEY` 只按布尔、官方价目已知/未核价、付费闸来自 `/capabilities/budget`、不自动转云/不自动发送、去额度页按钮；火山引擎备选：状态 + 价目 + 付费闸 + **新架构配置表单 `VoiceVolcConfigForm`**）→ 「本地说话与歌曲」说明/诊断 → 页尾「付费云端默认关闭」额度入口条。不再出现旧 `qbw-qq-mini` 表单样式/旧 `.qbw-voice-pick*`/`.qbw-install-block*` 等死 CSS（一并删除）；**不挂第二张能力与额度卡**，付费额度/开关仍在「用量与额度」页底部。
- **旧云端（火山引擎声音复刻 2.0）接入新架构**：新增 `plugins/dsh-genzai-sim-agi/lib/capabilities/voice-volc-config.js`（校验/脱敏公开视图/落盘）；宿主新主人接口 `GET/POST /dsh-genzai-sim-agi/api/voice/providers/cloud.volcengine.tts/config`（`lib/routes/voice-pet.js`，回环+同源+JSON+DSH 鉴权；`isOwnerRequest` 拒绝角色/QQ/微信/桌宠/手机/绘画/听音/桥接/agent 令牌 403；只 GET/POST；不经过桥接）。**存储不搬家**：沿用 `src/voice-cloud-config.js` 的同一份 `<DATA_HOME>/state/voice-cloud.json`（AccessKey 仍 DPAPI 加密；适配器 hooks、QQ/微信 `send-chain.js`、桌宠 `pet-chat.js` 读同一份，不丢已配值、不产生第二份凭据）。表单：AppID、AccessKey（密码框；已保存留空=不改、不回显明文/打码值/密文）、音色 ID、资源 ID（默认 `seed-icl-2.0`）；保存只落盘，**不联网、不试音**；**没有“测试连接”**，只提供纯本地「检查填写（不发送请求）」；已保存时「清除 AccessKey」；400/413/500 错误脱敏并保留草稿。保存后 `voiceCenter`/`cloud.volcengine.tts` hooks 状态 `unconfigured → ready`（**只表示凭据齐全，不代表余额/音质已验证**）。
- **状态真源修复与文案同步**：`voice-center.js` 默认读取同一份 `voice-cloud.json` 判断火山备选 `ready/unconfigured`，`lib/index.js` 注入 `readVolcSettings`；providers 增加 `configurable`/`credentialRef`；`voice-hooks.js` 6 处旧表单/旧 voice-cloud 提示改为「发声页 · 火山引擎备选配置」；`song.reason/hint` 与 `voice-center.legacy` 去掉误导的 `paint_music 兼容` 兜底卖点（`paint_music` 旧实现与 `legacy.paintMusic` 未改）；`cloud.volcengine.tts` 适配器 manifest 名/描述/健康/测试清单/notes 更新为新架构（结构/价目不变、`secrets` 仍空）。
- **旧接口退役与内部后端边界**：桥接 `src/bridge/routes/voice.js` 的 `/api/voice/cloud/{config,usage,test}` 退役（410 `VOICE_CLOUD_ENDPOINT_RETIRED`；`/test` 真实合成计费入口下线；旧 UI 不再能绕过新校验保存）；仅 `POST /api/voice/cloud/activate` 保留给 `lib/services/launch.js` 的 QQ/微信发送语音内部切路由。旧本地语音包后端（`src/voice-packs.js`、目录/启停/自检接口）只作为 QQ/微信发送语音/旧朗读内部依赖保留，不在发声页露出、不删真实数据；旧云端语音包（voice-cloud pack）不再作为云端发声路径。`send-chain.js`/`pet-chat.js`/`launch.js` 发送逻辑未改。
- **真实机器只读盘点（零密钥打印）**：`data/state/voice-cloud.json` 不存在；`data/voice-packs`、`data/state/voice-packs`、默认盘上的 `voice-packs` 目录均不存在；`config.json` 的 `socialV2.voice`：`tts.route='local'`、`tts.enabled=false`、`trigger.who='owner'`、无 `cloud` 段；无预算/账本文件。即真实机器旧云端/旧云包均未配置，本轮未写任何真实 data 文件（旧配置如存在会被新页面直接读到并沿用：同一份文件）。
- **测试/文档/证据**：新增门禁 `scripts/test-p76fix-voice-ui.mjs`（**279 项**：源码/产物静态契约 + 真实 `lib/client.js` 渲染/交互 + 后端校验/落盘/脱敏 + fake codec DPAPI 加密 + `voiceCenter`/hooks 同读 ready/unconfigured + `send-chain.js`/`pet-chat.js` 同一凭据回归 + 新主人路由权限/方法/JSON + 真实能力内核默认禁用零 fetch；零外网/零真实付费）。更新 `test-ui-render.mjs`（**665 项**，VoiceTab 新期望 + S3 负向断言）、`test-capability-budget-ui.mjs`（86）、`test-client-contract.mjs`（旧语音包导入/旧表单/2×2 row2 断言退役换新契约）、`test-bridge-voice-routes.mjs`（旧 UI 接口 410 断言 + `/activate` 保留）；其余 `test-voice-*`/能力门禁/UI 四件/主题/对比/密度/对称/可访问门禁全过。新增 `docs/cases/2026-12-20-p76fix-s3-voice-new-arch.md`，`docs/CAPABILITY-MAP.md` 发声段、本文件、README/生成物同步；新门禁登记 `tests.manifest.json`（gate 824）、`asserts.baseline.json`（42,145）、`docs/PROJECT-STATE.md`。离线截图 `_work/P76/fix/s3/shots/`（浅/深 × 1440/1100/760 未配置视口+全页，`configured/` 另出已配置夹具；全部 overflowX=0/clipped=0/cards=4/formVisible=true/forbiddenHits=[]）。**未验**：真机需完全重启 DSH 后目检；未真实调用付费云（账号开通/余额/真实音质未验）。

## 未发布 · P76-FIX S2（2026-12-20；能力与额度卡迁到「用量与额度」页最末 + 「听音」页前端重做；版本仍 1.31.0，不 bump、不打 tag、不 push；未重启 DSH、未真实付费云、未下载模型、未改真实记忆/聊天/附件）

- **能力与额度卡只放「用量与额度」页最下面**：从 7 个技能页（文字/观影/听音/画画/发声/桌宠/工作）全部撤掉——`17-app.js` 页面外层不再用 `CapabilityBudgetSlot` 包 `renderTab()`；`16z-budget-card.js` 删除技能页槽位组件与技能页 id 清单（卡内业务/权限/文案/安全边界不变）；唯一挂载点改为 `14-token.js` 的 `TokenTab` 正文最末（紧跟 `HistoryCard`，`id: "tokens-budget"`，默认折叠沿用组件约定、摘要行常显）。`test-capability-budget-ui.mjs` 改为断言「七个技能页源码均无挂载 + tokens 正文最末唯一 + 默认折叠 + 原换算/保存/脱敏/暂停/权限断言全部保留」。
- **听音页重做（不再「旧音乐页 + 一张只读状态卡」）**：`src-ui/16z-capability-music.js` 改为独立布局（不再用通用 `CapabilityPage` + `prefaceNode`）：首屏 `StatusHero`（职责 + 本地转写真实状态 + 刷新）→ 6 张对称状态卡（听懂说话 Fun-ASR-Nano / 音乐歌词 HeartTranscriptor / 人声分离 Mel-Band RoFormer / 音轨抽取 ffmpeg / 分说话人 MOSS / 云端备选），全部只来 `/api/music` 的 `hear` 真源，缺数据一律「未读取」；→ GPU 显存租约条（复用 `capabilityGpuExtraNode`，只多一个真实的「释放租约」）→ 默认展开的「听音设置」→ 模型自检（测标签/测 CLAP/测识曲）→ 曲库（搜索/来源筛选）/最近听懂/标签明细（常显）→ 默认收起的「更多听音设置」与「服务与接入 · 旧兼容」。
- **真设置（可改、保存即生效；仍是既有 `/api/music` POST `settings`，带 `baseStamp`）**：总开关、**听写默认语言**（`auto/zh/en/ja`，历史 `ko/yue` 保留显示并明确提示本地 Fun-ASR-Nano 不支持、不静默降级）、标签四组、CLAP、听歌识曲、深度听懂开关与启动/停止、朗读笔记开关与「念最近一条」（试听条走 `/music/media`）、以及「更多听音设置」里全部旧字段（Demucs 人声分离/标说话人/最多说话人/流式听写/边车端口/空闲卸载/显存上限/TTS 最多字数/自定义数据目录/用旧根）。保存成功/失败、测试成功/失败均如实显示 error/hint；保留 10s 静默轮询与显式 `?refresh=1`。
- **听写默认语言真的生效（最小后端改动）**：`lib/capabilities/audio-hooks.js` 的本地 ASR 钩子新增 `defaultLanguage` getter：调用方没有显式传 `params.language` 时使用已保存的 `music.language`（`lib/index.js` 注入 `readUnified()?.config?.music?.language || 'auto'`），显式参数优先；不支持的语言由 Fun-ASR-Nano 明确报错（不静默降级、不转云）。`lib/music-config.js` 的 `MUSIC_LANGUAGE` 提示文案同步为真实语义。未改 S1 文字/启动器逻辑。
- **仅状态展示（无假按钮）**：听音新栈 asr/sep/track/diarize/music 的 ready/unconfigured 原因、云端 DashScope/火山「未核价 · 不调用」、Mirli 只读探活（不提供启停）、边车/路径/迁移/模型清单、深度听懂/流式安装状态。不提供模型下载/云端启用/自动转云；不自动发 QQ/微信/手机、不自动上传。
- **测试/门禁**：新增 `scripts/test-p76fix-pages-ui.mjs`（174 项：真实 `lib/client.js` 驱动——额度卡唯一位置与顺序、听音首屏可见真设置/6 状态卡、改→存→带 stamp、失败如实、自检/深度启停/念笔记/释放租约、旧设置旧兼容仍可达、零自动云端/零非 `/music` 请求）；`scripts/test-capability-budget-ui.mjs` 86 项；`scripts/test-audio-local-adapter.mjs` 110 项（默认语言 ja 生效、显式 en 覆盖、ko 明确报错）；`scripts/test-p54-music-ui.mjs` 141 项仍全过；`scripts/test-capability-render.mjs` 退役旧音乐 C8 逐项快照（固定在旧页结构上；夹具备份 `_work/P76/fix/s2/backup/`，同文件通用 CapabilityPage 协议与 176 项断言保留）；`test-ui-render.mjs` 628 项（含 7 技能页无额度卡、tokens 含且位于现有内容之后、听音新栈夹具）。
- **证据**：离线截图 `_work/P76/fix/s2/shots/`（浅/深 × 1440/1100/760：听音 + tokens 视口 24 张 + 全页 12 张，另 6 技能页 36 张；全部 overflowX=0、clipped=0；七技能页 budgetCards=0、tokens=1 且为 `.qbw-token-page` 最后一块、听音首屏 settingsVisible=true）。说明 `_work/P76/fix/s2/{R1,R2,R3}.md`。**未验**：真机需完全重启 DSH 后主人目检。

## 未发布 · P76-FIX-S1（2026-12-20；文字模型配置纠偏 + Ollama 小模型可选 + Qwen4 受控自动启动器；版本仍 1.31.0，不 bump、不打 tag、不 push；未重启 DSH、未真实启动 Qwen4/Ollama、未调用付费云）

- **现象 → 修法**：① 文字页常驻列出未激活/重复的 `deepseek-account`/`genzai-*` 提供方，并把内部路由当独立 provider，出现「GenzAI 微信没有公布文字模型」类误导；真实 `config.json` 的 `subsystems.main/qq/bili/work/paint.model` 还是 `genzai-*/deepseek-flash`。→ 新增 `src/capabilities/text-providers.js` 统一到 `deepseek-official`（旧名只作读取/迁移兼容）；`model-config`、`token-keys`（`routeModelFor`→`deepseek-official/<Flash|Pro>`，`setMode/applyRoutes` 退役）、`dsh-provider-routes`/`setup-dsh-routes.mjs`（只读识别旧路由块，写操作 `PROVIDER_ROUTES_RETIRED` 零写入）；`text-center` 只展示 live 且有真实模型的提供方，隐藏未激活/旧别名/重复入口；用量与额度页旧分系统 key/写路由入口收成统一入口说明 + 旧凭据只读留档/清理。
- **真实配置迁移（已执行）**：`lib/capabilities/text-provider-migration.js` + `scripts/migrate-text-providers.mjs`（预演/备份+sha256校验/原子写/回读校验/幂等/回滚）。真实只改 `config.json` 5 个 `subsystems.*.model` 的 provider（Flash/effort 保留）；备份 `data/capabilities/backups/text-providers-20261220040621860-fced6b-*`（镜像 `_work/P76/fix/s1/backup/`，sha256 `866b2a15…`）；`data/capabilities/preferences.json` 原本不存在、角色/记忆/聊天/附件未动；DSH profile 旧路由/密钥未动（主人自清）。
- **Ollama 小模型恢复本地免费可选**：新增适配器 `local.dsh.ollama`（`dynamicModels`；manifest v1 只允许 `dsh:ollama` 文本适配器声明；`router.modelFor` 动态模型按显式请求合成、执行前仍核对 DSH 目录）；`providerKind(ollama)=local`，`probeOllama()` 只读 `127.0.0.1:11434/api/tags`，DSH live + 11434 可达且列出该模型才 ready（没跑→`unavailable/OLLAMA_NOT_CONNECTED`，没该模型→`OLLAMA_MODEL_MISSING`；不转付费云）；后台任务/角色槽位/`home_capability run|list` 均可发现与使用；旧 `home_local_text` 兼容保留。
- **Qwen4 受控自动启动器**：重写 `lib/capabilities/text-launcher.js`：直接 spawn `powershell.exe -NoProfile -ExecutionPolicy Bypass -File start-backend.ps1 …（同原 bat 参数）`（`shell:false`、隐藏窗口；不走会按镜像名结束进程并停在 pause 的 `.bat`）；GPU UUID 只读 `nvidia-smi`；`ensureReady` 默认按需自动（并发去重→显存/内存余量阈值+显存租约检查→spawn→轮询 18200→超时/早退只结束自有根进程树并冷却）；18200 被非自有进程占用 `QWEN4_PORT_BUSY` 不抢不杀；就绪核对端口归属并记 pid（`qwen4-launcher-state.json`）；`stop/restart` 只动经归属核对的自有进程树（`QWEN4_STOP_NOT_OWNED` 拒绝）；可选 `keepAlive` 随 DSH 启动常驻默认关；日志 `qwen4-launcher.log` 脱敏；`lib/index.js` 在真正调用 Qwen4 前自动 `ensureReady`；`/local-text` 新增 `launcher-stop/launcher-restart`（主人鉴权，角色/渠道令牌 403）。
- **文字页**：`16z-capability-text.js` 重写为状态卡（DSH 默认/Qwen4 实时状态/Ollama 就绪数）+ 当前可用模型 + 分配 + Qwen4 卡（启动/停止/重启、按需自动/常驻开关、显存/内存阈值、原生 details 高级诊断）；不暴露本机路径/命令。
- **测试/文档**：新增 `test-text-dsh-ollama.mjs`、`test-qwen4-launcher.mjs`、`test-text-provider-migration.mjs`；更新文字核心/服务/UI/legacy、token-keys、setup-dsh-routes、local-text-provider、ui-render、capability-render/example 等；门禁 822、断言 41,825（`PROJECT-STATE.md` 重生成）；`docs/CAPABILITY-MAP.md` 文字段与案例 `docs/cases/2026-12-20-p76fix-s1-text-config-ollama-qwen4.md` 同步；全量安静门禁 822/822 通过。真机重启验收未做（见 `_work/P76/fix/s1/R3.md`）。

## 1.31.0（2026-12-20，P76 收口；主人弹窗原话「通过并收口：升 1.31.0，打本地 tag v1.31.0」；未发布；本地 annotated tag `v1.31.0` 仅本地已打、指向最终 HEAD，不 push、不发布、不出公开包、不加远端）

> **P76「技能统筹与模型接入」（S1–S11，R1–R32；2026-12-19 至 2026-12-20）**。基线 1.30.0 @ `f6614f19`；本版版本 1.30.0 → **1.31.0**（根/插件 package、README/README.en 版本行、`docs/PROMPT-TYPES.md` 重生成；`CHANGELOG.md` 正式化；VERSIONS/ACCEPTANCE/ROUNDS/SESSION-BRIEF/CONTEXT-MAP/AGENTS/DECISIONS 等收口文档与安装清单随最终 HEAD 刷新）。
> **改前 → 怎么改 → 现在**：以前文字/听音/发声/画画各自一套旧入口、旧模型、旧额度，角色得记一长串工具名，页面上「扩展」只是空壳示例；现在收成一套能力适配器标准 + 主循环专用 `home_capability`（列能力/执行/查状态/取消）+ 统一路由与三档额度闸/账本，文字读 DSH 真源、听音与说话接本地 audio.cpp、画画统一本地 ComfyUI/DSH H3/声明来源与统一 MediaRef 作品索引、桌宠补通用操作流程与付费动作先问/技巧沉淀、旧扩展备份后退场、七页更名并挂共享「能力与额度」卡、能力卡由注册表实时生成并带场景路由。人话总结与提交清单见 `_work/P76/FINAL.md`。
> **验收口径**：S1–S9 离线/自动化全验（lead 逐阶段复核接受）；S10 真机可行项由 lead 任检查员、主人在场授权，在真实运行中的 GENZAI 宿主（官方回环）与真实 DSH 桌面窗口（只读）完成：**已做项如实为通过/部分通过**（Qwen4 启动 + `run text` 答「1+1 等于 2」、本地 VoxCPM2 说话→Fun-ASR 转写→Mel-Band 分离、观影 summarize/ask + 真实关键帧、diarize 正确未配置、显式付费云被拒且零请求零入账、真实控制台七页名/无「扩展」/额度卡 ¥0、发声页唱歌/歌曲未配置），**跳过/未验项作为已知缺口保留、不阻塞收口，主人已知悉**；不把离线/跳过/部分写成真机全部通过。真实付费调用 **¥0**、无 `budget.json`/`ledger.jsonl`（零付费、无账本），未设额/未启用付费。逐项与缺口见 `_work/P76/s10/ACCEPTANCE.md`、`S10-REPORT.md`、`evidence/LEAD-LIVE-VERIFY.md`、`FINAL.md`。
> **未验/未配置/缺口（不因收口而消失）**：ACE-Step 1.5 Turbo q8_0 已下载校验（6,185,468,096 B）但 audio.cpp 0.9.8-mr3 加载期 `0xC0000409` 冒烟失败 → `song` 保持 `unconfigured(ACESTEP_SMOKE_FAILED)`、`sing` 未配置、旧 `paint_music` 兼容、权重保留不再追（主人 D1）；MOSS 分人 `unconfigured(MOSS_NOT_VERIFIED)`；HeartTranscriptor 真实歌曲质量、`mode=music`、音轨 `track`/视频直接转写、`.silk`、旧 `video_cli listen` 回退、TTS 人工听感未真机验；本地 ComfyUI 真实出图/出片、H3 审批/提交/结算/成片与云 TTS 真实调用未验（D3 默认不付费、不设额）；MuzeAI 生图 `PRICE_UNKNOWN` 不注册零请求；Seedance/通义万相/云听音/火山 TTS 未配置；真实文字迁移与主循环/工作新会话/后台起标题/角色卡实际任务未验（Qwen4 仅真实 `run text` 最小样本已验证，测后已停止）；桌宠真实 CUA 未适配软件、技巧 MCP 真机读写与付费词界面演示未验（D4 保留关键词先问 + 一次性允许，已知非金额级/非沙箱残留风险）；真实窄屏/深色逐页观感仅部分（真实默认壳 3 张截图 + 离线 42 张）；桥接/桌宠新进程未单独记录；实机导航顺序为 文字/观影/听音/画画/桌宠/工作/发声（发声最后），与契约文字所列略异仅记录。完整 N-01–N-23、F-01、O-01–O-07 见 `_work/P76/s10/ACCEPTANCE.md` §4–§6。
> **运行态**：真实运行中的 DSH 主进程（pid 23528，10:05 启动）加载的是 S5 歌曲说明更新前的代码（行为同为 `song` unconfigured）；最终 HEAD 中 `ACESTEP_SMOKE_FAILED` 说明/状态与 `lib/client.js` 更新在下次正常重启 DSH 后显示，本代收口未自动重启。**仅本地 annotated tag；不 push、不发布、不加远端、不出公开安装包。**

- **P76-S1 契约、基线与口径（R1–R2，G1；lead 已复核接受）**：只读复核 Qwen4 / Mirli audio.cpp / DSH 模型与 CUA 边界、旧扩展依赖，安静基线 795/795、UI 四件通过；落盘 `_work/P76/CONTRACT.md`（适配器 manifest 字段、8 项能力 id、统一入口形状、路由规则、三档额度与估价语义、云端候选主/备口径、页面显示名/职责、旧扩展备份退场与回退）与 `_work/P76/STATUS.md`、`LEDGER.md`；不改业务源码/真实配置/版本。证据 `_work/P76/s1/R1.md`、`R2.md`。

- **P76-S10 真机复核与 S11 收口（R29–R32；G10/G11；2026-12-20）**：主人今晨重启 DSH（新主进程 pid 23528，10:05:21，GUI 9671；旧 19684 已不在）后，lead 任检查员、主人在场授权，按 `_work/P76/s10/RUNBOOK.md` 做可行真机检查并留证（`s10/evidence/LEAD-LIVE-VERIFY.md`、JSON/日志、3 张真实 UI 截图 `real-ui-skills-nav.webp`、`real-ui-budget-card.webp`、`real-ui-voice.webp`）：真实控制台七页名/无「扩展」/观影页新标题与「能力与额度」卡（三档 ¥0.00、已启用付费 0 个）/发声页状态；Qwen4 手动 `.bat` 启动约 20s ready，真实宿主 `run text` 3.8s 返回「1+1 等于 2。」（34 input / 32 output tokens、0 元、`paid:false`），测后已停止释放；VoxCPM2 `speak` 约 10.9s 出 48kHz WAV（3040ms / 291,884 B、0 元）→ 同一 WAV 经 Fun-ASR `transcribe` 约 5.97s 得可辨中文（人名同音字小误差、`segments:[]` 不伪造）→ Mel-Band `separate` 约 2.39s 产出 vocals/instrumental 两个 MediaRef；受控 3s 视频 `understand_video` summarize 125ms / ask 240ms + 真实关键帧 MediaRef；`diarize` 立即 `CAPABILITY_NOT_CONFIGURED`（`MOSS_NOT_VERIFIED`）；显式 `cloud.minimax.tts`/`dsh.video.minimax` 在 `origin=external` 被 `CAPABILITY_PAID_NOT_ALLOWED` 拒、零请求零入账，`dsh.imagegen.muzeai` → `CAPABILITY_ADAPTER_NOT_FOUND`、零请求；无 `budget.json`/`ledger.jsonl`。主人弹窗拍板「**通过并收口：升 1.31.0，打本地 tag v1.31.0**」→ S11 只做版本/收口文档/生成物/最终门禁/仅本地 annotated tag：版本 1.30.0 → **1.31.0**，CHANGELOG 正式化，`docs/VERSIONS.md` §3.20、`docs/ACCEPTANCE.md` 顶部、ROUNDS/SESSION-BRIEF/CONTEXT-MAP/AGENTS/DECISIONS D-109/案例 `docs/cases/2026-12-20-p76-r32-close.md`、`docs/PROMPT-TYPES.md` 重生成，`PROJECT-STATE.md`/`tests.manifest.json`/`release/install-manifest.json` 随最终 HEAD 刷新（`--verify-ref HEAD` 0 问题），最终全量安静门禁与关键门禁日志在 `_work/P76/s11/logs/`（最终全量 **819/819 scripts passed**，privacy 0 命中），仅本地 annotated tag `v1.31.0` 指向最终 HEAD；不 push/不发布/不加远端/不出公开包；`_work/P76/FINAL.md`、`s11/STATUS.md`。跳过/未验/未配置项全部保留于 `s10/ACCEPTANCE.md`。

## v1.X.X（未发布·开发中 · 仅保留 P75 未发布历史；P76 已正式收入 1.31.0，见上）


> **P75「D4/D5 体检修复与空间清理」（2026-12-19 主人拍板起；S1–S10 / R1–R25 已执行，未发布收口；真机未验项见验收清单）**。基线 1.30.0 @ `bf24ec36`；**版本号仍 1.30.0，本小节只是未发布记录——不 bump、不打新 tag、不 push/不发布**；正式版本号、tag、发布与是否收口由主人看过 `_work/P75/ACCEPT.md`/`FINAL.md` 后决定。计划 `_work/plans/P75-PLAN.md`；台账 `_work/P75/STATUS.md`、`LEDGER.md`；证据 `_work/P75/s1`…`s10`；版本/门禁数/断言数只以 `docs/PROJECT-STATE.md` 为准。

- **P75-S1 核实定账（R1–R2）**：对 D4 残余 11 条、D4 Q1–Q8、D5 全部高/中/低与文件卫生逐条复核去伪（204 行：确认 bug 76 / 观察 62 / 重复 25 / 误报或合理设计 22 / 待实测 19，actionable 138）；基线全量门禁 783/783、UI 四件/生成检查全绿；lead 裁定 F1–F5（含 A7 库控不动、P-24 归 S8 更新设计文档、F5 卫生待实测项必须 dry-run + 留档）。证据 `_work/P75/s1/ADJUSTMENTS.md`、`checks/`。
- **P75-S2 后端核心与安全（R3–R5）**：画画参考图自动保存接通 QQ 入站已解析媒体（仅主人私聊 + 画画开 + 开关开 + 触发词 + 带图；逐张取图一次、去重/上限沿原逻辑、失败不打断聊天）；`config-io.js` 内联默认值改为引用 `DEFAULT_CONFIG` 单一真源（示例/模板/门禁同步，已有用户配置兼容）；`wake` 移出自选任务守卫；`/api/socialV2/deliver` 的 send/resend/image 接入路由级生命闸门（睡眠 403 `LIFE_SLEEPING` 无副作用；顺带修 `console-boot.js` 缺 `lifeSleepingDenial` import 导致静默放行的 EXTRA-01）；主动开场仅受理成功才 ack/扣次、失败保留 pending/eventId 重试、串行防并发双扣；新增参考图/配置默认值/生命闸门/主动开场回归。
- **P75-S3 后端低危与死代码（R6–R7）**：inbound 超时回执补 catch 安全日志；`auditOnceAt` 改有界 LRU（1000 键）；B站启动一次性定时器纳入 stop/unref；history 不支持判定 30 分钟 TTL + 单飞自愈；prompt-daily 锁口径对齐+跨进程测试；chat store 超 500 截断告警；skill-permissions 未知 key fail-closed（mobile 房间显式保留 `qq-group`）；work-ledger `reopened` 标记；wake 队列 `dropped` 累计落盘；memory-access grant 正文保留窗口策略测试。main-loop 7 个 / bridge 4 个未用导入清零、preload 3 个空桥接删除；`splitLongSegment` 抽纯模块、`test-voice` 去源码抽取 eval；3 个孤儿导出删除；`http-guard.readBody` 超限结构化 413、pet-api 去中文正则兜底；`social-v2-info` 的 `toolFlags` 改从 `DEFAULT_CONFIG` 派生补漏 8+2 项（EXTRA-02）。
- **P75-S4 空壳会话根因与运行态治理（R8–R10）**：R8 只读取证确认根因在 DSH 0.3.0-rc.4 `session/create` 语义——对已开过回合的旧会话调用会另铸 `session-<uuid>` 并在返回值告知；GENZAI `ensureSession` 丢返回值继续 prompt 旧 id，旧真实会话由 prompt 自带 resume 正常，另铸新会话只剩启动事件（每次恢复/投递多铸 4 事件壳，非链路不可用）；R9 `b6490817` 改 `controller.state` 被动探测、inherited 存在/未知绝不 create、新 id 采用返回值 actualId、inherited 被另铸则归档本次壳并返回 `SESSION_CREATE_MISMATCH`、`selectModel` 补 projections 兜底，main-control/paint/handoff/work 全部对齐 actualId，新增 rc4/adopt-callers 测试；R10 对账/关闭 M3/M4/M5/L3 观察项（不重写历史会话、不硬造外部缺价），交付历史空壳只读 dry-run（确认 58 壳：main 30 / paint 25 / bili 2 / wechat 1；另 1 个 project 壳待确认；291 真实会话不动）与 S9 操作单；EXTRA-03（bili 换段 1 例）列后续专项不改生产码。
- **P75-S5 核心页修复（R11–R13）**：08c 统一「六板块」、07b 桌宠入口 `tab=pet`、04-admin 管理员未配置改中性/真异常才红、11c 控制台中文「她/主人」+中文页头；睡眠/手动/未配置/预留状态色按五色；08-inner 删悬空双色图例、规则移入标题问号并去重；主区去源码路径/内部键/工具名/错误码（必要排障入 `?`/折叠）；05-schema 去 R30；12-tabs/13-characters 离档 px 改 token；核心 7 页 × 浅/深 × 三宽 42 张离线截图 0 横向溢出；新增 `test-p75-s5-core-ui`。
- **P75-S6 外围页、桌宠壳与移动端（R14–R16）**：QQ/微信/桌宠/手机/工具/关于/画画/同类账号/群策略等页面去内部代号、配置键、工具名、外露路径与原始错误码；工具页过期指针删除；B站重复登录卡合并；桌宠长常显压短、未安装/待批准按五色；能力页空库/未接入/未运行改中性并重生成 `05b-capabilities.js`；`console.css` 中性灰走语义 token；09-qq/09b/10-bili/16g 内联离档 px→token；新增 `test-p75-s6-periph-ui` 227 断言、72 张离线截图 0 横向溢出；P-17/P-19/P-23 按 S1 关闭不重开，P-24 归 S8。
- **P75-S7 全站一致性与回归（R17–R18）**：收口能力页（音乐/视频）未配置/空库/未安装/未运行改中性、失败才红；语音自检失败主区人话、`route/error` 进 HelpTip；参数中心组标题去旧称、组说明去工具名；新增可见文案扫描门禁 `test-p75-s7-visible-copy`（15 条规则 / 20 条精确白名单、92 项断言，剥注释并只豁免 `?`/折叠真实片段）；5 个旧测试陈旧 pin 最小同步；重拍 `ui/final/` 114 张截图 0 横向溢出；S7 收尾全量门禁 794/794，UI 四件/隐私/边界/文档门禁通过（以 `PROJECT-STATE.md` 与 `_work/P75/s7/` 日志为准）。
- **P75-S7b 桌宠残影专项（EXTRA-05，`4b891d66`）**：主人新报透明窗移动/切形态后旧表面残影；`pet-app/src/gpu-compat.js` + `main.js` 在 app ready 前**默认软件合成**（`app.disableHardwareAcceleration()`），`GENZAI_PET_GPU=1`/`--pet-gpu` 显式 opt-in 恢复 GPU；新增 `test-pet-gpu-compat` 34 断言；隔离 offscreen smoke（软件合成）exit 0；**真机是否消失待 S9 重启桌宠确认，不宣称已修好**；若软件合成仍复现则假说被反证。
- **P75-S8 空间清理、会话交接与文档同步（R19–R21）**：按 D5 文件卫生 A/B/C/D 与 Top10 重测并以「先核实 → 先留档到非 D 盘并全量 SHA-256 校验 → 再移出 D」执行——P72 `s6/pilot-alpha/_cache`（32 张 RGBA 帧缓存 + matte json，8.75 GiB，可由 `process_pilot_alpha.py` 从 `renders/<shot>/v001.mp4` 重派生，`REPORT-R17.md` 明示中间件）直接回收；android `app/build`、`.gradle`、`.kotlin` 构建产物直接回收；P70/P53/P71/P68、P72 其余交付物/证据、旧轮次 `P32–P69`、旧归档、三个显式回收站、`.tmp-tests`、仓库 `_work/P17-ui` 及 `data/` 的可再生缓存/旧轮转档/旧 telemetry/旧 TTS wav/临时物、父级过期 JVM/调试散文件 → 整目录留档到 `E 盘冷档 genzai-backup/P75/2026-12-19\`（含逐文件 sha256 manifest）后移出 D；角色/记忆/聊天/附件/密钥/在用配置/运行依赖/`data/pet/packs`/`data/backups`/快照、`D:\AI\dsh-home` 全部未动（旧空壳 58+1 与 overview-cache 留 S9 统一维护窗口，dry-run 脚本与命令见 `HANDOFF.md`）；实测释放量与回退见 `_work/P75/s8/RESULT.md`、`CLEANUP-MANIFEST.md`。文档：新增 `docs/DATA-HYGIENE.md`（C3）；`FILE-MAP.md` §10 登记大文档拆分状态（C1）并加 §11；`docs/cases/README.md` 保留/归档规则（C2）；`scripts/README.md`/`scripts/legacy/README.md` legacy 定位（C4）+ D4-Q5 归档 `scripts/legacy/probe-tools.mjs`、`probe-bili-card-formats.mjs`（`probe-auth.mjs` 因被 `clean-dead-workspaces.mjs` import 保留作共享助手；`package.json#probe:tools` 路径同步）；插件 README 生成物说明（C5）；`roles/README.md` 入库范围（C6）；`docs/archive/README.md` 归档准入与节奏（C8）；`docs/UI-GEN3-DESIGN.md` §4/§6 桌宠口径改为「技能组一级页签 `pet`」（P-24）；`docs/ROUNDS.md`/`SESSION-BRIEF.md`/本小节未发布记录；旧归档/回收站冷存后的引用路径同步（PET/PET-ASSETS/THIRD-PARTY/FILE-MAP/README/CONTEXT-MAP/PROJECT-BOUNDARIES/旧 case 补记）。未决：S9 真机（重启后不再新增空壳、主循环/画画/QQ 真链路、参考图自动存、软件合成残影等）未验前不写通过；S8 待 lead 复核 G8。
- **P75-S9 统一维护窗口与重启核对（R22–R23）**：主人两次配合关闭重开（首版看守误计 DSH 后台子进程，修正只认无参数主进程后第二次触发）。看守 `_work/P75/s9/cleanup-when-closed.mjs` 在 DSH 主进程+桌宠完全退出 1.8s 后执行：58 个确认无内容空壳（main30/paint25/bili2/wechat1，共 21,262B）整份留档到 E 盘 `genzai-backup/P75/s9/<时间戳>/`，逐文件 SHA-256 校验 122 个文件全一致后才移出 D；`overview-cache.v3` 64 shard 备份后移除、DSH 重启重建。重开后只读复核：main **17** / paint **1** / bili **4** / wechat **16** / qq **3**；四组空壳候选 **0**；manualReview=1（项目 standard 草稿壳保留）；缓存 64 shards / 253 entries / 磁盘 297 / 孤儿 0 / 候选缓存 0；重启本身未新增 `session-<uuid>` 壳。**真机主动交互项（主循环回一条、派一张画出画、QQ 在线普通消息与带图触发词自动存参考图、真实睡眠交付/群 tick、真实页面逐页点击）本轮未执行，如实记未验，不写通过。** 本机留档映射见工作区 `_work/P75/s9/R22.md`、`DONE.json`、`_work/P75/ACCEPT.md`。
- **P75-S10 全量回归、安静门禁与未发布收口（R24–R25）**：预审全量发现 2 个收尾问题并修（`921dd181`：动作图 Electron 自检显式走 GPU 路径，避免默认软件合成拖慢 7.2s/1.2s 窗口，70/70；`docs/DATA-HYGIENE.md` 去本机 E 盘绝对路径，发布隐私 0 命中）；主人报告屏幕蓝/绿/橙方块在重启为软件合成的桌宠后仍出现，复盘时点与后台全量门禁里的真 Electron 桌宠自检窗口吻合 → 给 `test-pet-motion-runtime-electron` / `test-pet-edge-alpha` 增加 `GENZAI_TEST_NO_GUI=1` 安静开关（命中打印明确 SKIP、默认行为不变；真 Electron 用例此前单独/在旧全量中通过，motion 70/70；S7b 隔离 smoke 通过），lead 主人用机期间用安静模式跑全量，不弹测试窗（`d5f530fc`，案例 `2026-12-19-p75-s10-quiet-electron-gates.md`）。最终安静全量 **795/795 scripts passed**（672.1s，`_work/P75/s10/R24-final-audit-run2.log`；其中 2 个 Electron 用例按安静开关明确 SKIP，未冒充已跑）；UI 四件、清单/基线/项目状态、隐私/边界/文档门禁通过（以 `_work/P75/s10/` 与 `PROJECT-STATE.md` 为准）。**未发布收口：版本号仍 1.30.0 / v1.X.X，无新 tag、不 push、不发布；待主人定版本/标签。**
- **未发布·未验/保留**：以上为未发布记录；真机未验项（主循环/画画主动回合、QQ 带图自动存在线路、真实睡眠交付/群 tick、真实页面点击、方块是否彻底消失）见 `_work/P75/ACCEPT.md` §2–§3，不冒充通过；EXTRA-03 bili 换段并发 1 例、project standard 草稿壳、excluded 旧 `test-client-contract`、D4/D5 观察项、S8 保留/待确认项均留待后续。版本号、tag、发布与是否收口仍由主人拍板。

## 1.30.0（未发布 · 主人 2026-12-19 明确「通过，收口」、已收口；本地 annotated tag `v1.30.0` 仅本地已打（指向最终 HEAD；不 push/不发布/不出公开包），2026-12-19）

> **P74「角色驱动机制重构」（S1–S10，R1–R35；2026-12-19）**。基线 1.29.0 @ `322cd400`；本版版本 1.29.0 → **1.30.0**（根/插件 package、README/README.en 版本行、`docs/PROMPT-TYPES.md` 生成物、CHANGELOG 正式化、VERSIONS/ACCEPTANCE/ROUNDS/SESSION-BRIEF/CONTEXT-MAP/AGENTS/ROLE-RUNTIME 等收口文档）。
> **验收口径**：主人 2026-12-19 授权 lead 做 R33 可自验项（`_work/P74/ACCEPT-SELF.md`：真实 life 控制面/闹铃 CRUD/旧 `mainEnergyMode` 真迁移+备份/逐群策略与记忆审批控制面 401/403 只读、live UI symmetry 64 等通过），真人观感/真实多轮/长时间等待/另一台手机/真实 QQ 微信群等按主人指示**延后、以后出问题再修**（**不计通过也不计失败、不阻塞收口**）；R34 自验无失败修复项；主人随后明确答复「**通过，收口**」。
> **范围**：S1 契约与注册表 / S2 记忆边界 / S3 生命总闸 / S4 自驱节律 / S5 统一聊天等待·补发·节奏 / S6 群聊策略 / S7 按日提示词·动态工具·提前压缩·台账 / S8 四页重做·手机入口 / S9 微信草稿占位「正在输入」实验（R30 真机未显示、主人判断微信侧限制、保留设计、默认关）/ S10 R31 架构图+关系表+自动检查、R32 全量 QA、R33 自验、R34 无修复、R35 收口与本地 annotated tag `v1.30.0`。
> **未验/受限保留**：R30 接管变体（改字/切前台/切会话/已有草稿/能力回退）只离线；真实压缩触发/静默/群主动/手机加密信封/微信真实通道限制等按 `_work/P74/ACCEPT-SELF.md` §3 延后；不称全部真机通过。**仅本地 tag；不 push、不发布、不出公开安装包。**

- **P74 验收与收口（R33–R35，2026-12-19；主人「通过，收口」）**：主人授权 lead 做 R33 可自验项，记录 `_work/P74/ACCEPT-SELF.md`（真实 DSH `7313` / 新桥接 `3100`；live `test-ui-symmetry` 64 断言；`/api/life` console-token 200、无 token 401；真实一次性闹铃 add→pending / update 毫秒值相等 / cancel 后 `alarmCount:0`；醒着 `wake-now` 无副作用；旧 `mainEnergyMode` 首启迁移 `lifeLegacyMigrated` + `backups/life/legacy-state-*.json` 备份、`life.json` awake；`/api/chat-policies`、`/api/memory-access` console-token 可读、无 token 401 / `x-agent-token` 403、未创建/未改真实策略；`typingDraft.enabled=false`；微信归档 retired 仍 15 未增删）。真人观感/真实多轮/长时间等待/另一台手机/真实 QQ 微信群/真实长聊压缩/手机真机 PWA/真实微信入站发送/R30 修复长时复验等按主人指示**延后、以后出问题再修**（不计通过、不计失败、不阻塞收口）；R34 自验无失败修复项；随后主人明确「通过，收口」→ R35：版本 1.29.0 → **1.30.0**（根/插件 package、README/README.en 版本行、`docs/PROMPT-TYPES.md` 重生成）、CHANGELOG 正式化、VERSIONS §3.19 / ACCEPTANCE / ROUNDS / SESSION-BRIEF / CONTEXT-MAP / AGENTS / ROLE-RUNTIME / 案例更新、`DECISIONS.md` D-108、架构交付重生成（`inv-release-guard` 改已收口口径）、`PROJECT-STATE.md`/`tests.manifest.json`/`release/install-manifest.json` 随最终 HEAD 刷新（`--verify-ref HEAD` 0 问题）、最终全量 **783/783 scripts passed**（日志 `_work/P74/s10/R35-audit-final.log`；live `test-ui-symmetry` 连接当前 DSH `7313` 通过）、仅本地 annotated tag `v1.30.0` 指向最终 HEAD、`_work/P74/FINAL.md`；不 push、不发布、不加远端、不出公开安装包。

- **P74-S10 架构交付、全量 QA 与收口（R31–R35；R33 lead 自验、R34 无失败修复项、R35 正式收口 1.30.0 + 本地 annotated tag `v1.30.0`）**：新增注册表驱动生成器 `scripts/gen-role-architecture.mjs`（输入只读 `src/role-runtime/*` + `src/subsystems/catalog.js` + `src/capabilities/catalog.js`）与 PNG 光栅器 `scripts/render-role-architecture.py`，同一模型导出 `docs/architecture/P74-role-runtime.mmd`（Mermaid：6 个分组、逐组事件→目标连线标签、旧源虚线样式）、`docs/architecture/P74-role-runtime.svg`（纯 JS 矢量海报）、`docs/architecture/P74-role-runtime.png`（与 SVG 同一布局，宽 3200 ≥1600，文字可读）与 `docs/ROLE-RUNTIME-RELATIONS.md`（关系表：事件 48 行 / 记忆 13 行 + 13 读者 / 工具能力 42 行 / 提示词 4 层 + 6 面 / 页面 10 行 / 状态 10 行 / 横切铁律 11 行，每行含源→目标、生产者/消费者、门控/不变量、对应测试/证据）；新增门禁 `scripts/test-role-architecture-delivery.mjs`（已登记 `scripts/tests.manifest.json`；交付与生成器输出逐字节一致、关系表小节行集合=注册表、Mermaid/图布局逐 id 覆盖、漏登记/多行/重复/伪图负例、SVG/PNG 解析与尺寸、两次 CLI 重渲染含 PNG 的 SHA-256 幂等、证据路径存在、manifest 登记；共 134 断言）。文档收口：`ROLE-RUNTIME.md` §11/§14、`ARCHITECTURE.md` 顶部 P74 指针与 §3.3（嵌入架构图；旧 P45/P55/P73 口径标注“已被 P74 取代”并保留原文）、`AGENTS.md`、`CONTEXT-MAP.md`、`FILE-MAP.md` §9、`SESSION-BRIEF.md`、`STANDARDS.md`/`README.md`/`SUBSYSTEMS.md`/`PROMPT-SPEC.md`/`WECHAT.md` 指针、`DECISIONS.md` 追加 D-100–D-107（生命总闸/统一等待与群策略/记忆边界/按日提示词与工具压缩/前端四页/R30 草稿结论/两项修复/收口版本门槛）、案例 `docs/cases/2026-12-19-p74-s10-architecture-close.md`、`PROJECT-STATE.md` 由生成器刷新。R32 统一刷新 `tests.manifest.json`/`PROJECT-STATE.md`/`release/install-manifest.json`（清单随 HEAD 单独提交）；全量 `test-audit --concurrency 8 --quiet`、UI 四件（build-client/test-ui-build/test-client-scope/test-ui-render）、真实 live `test-ui-symmetry`、`install --check`、`test-pwsh-safety`、文档/隐私/发布预检真实结果与日志见 `_work/P74/s10/R32.md`、`_work/P74/s10/R32-audit-final.log`（项目外）；验收包 `_work/P74/ACCEPT.md`（计划 §6 八类逐项：操作步骤/看哪里/通过标准/未验如何记/证据位置/关联修复 + 未验/受限项）、`_work/P74/RESTART.md`（重启/备份/回滚/验收步骤；主人执行，lead 不自动重启）。**R35 收口（2026-12-19，主人「通过，收口」）：版本已 bump 到 1.30.0、CHANGELOG 正式化、生成物/清单随最终 HEAD 刷新、全量 783/783 scripts passed；仅本地 annotated tag `v1.30.0` 已打在最终 HEAD；不 push、不发布、不公开出包。**

- **P74 R30 真机结论与两项运行态修复（S3 `de433458` / S5 `eff6a601`）**：R30 微信 4.2.0.53 真机连续 4 次首条气泡走草稿占位 `placed→submitted ok`（`matched=1/newRows=1/newSelfRows=1/newSelfTextRows=1`，无 abort/interrupted/clean_failed、无重复/半截/占位发出），但主人主号窗口**未显示「对方正在输入…」**；主人判断为微信侧限制、决定保留草稿占位设计、不声称会显示，`wechat.send.typingDraft.enabled` 恢复默认关；接管变体（改字/切前台/切会话/已有草稿/能力回退）只离线验证未真机。R30 暴露并修复：**S3 `de433458`** 主循环旧“卡住自动 safe steer”硬停用（`reconcile.js` 固定 `autoSteerStuck:false`，旧配置 true 也不再自动发）、旧 2 小时软提醒 `enforceSoftTurnLimit` 对主循环退场（旧键/纯函数保留兼容单测）、手动“收一下”/手动 restart/显式默认关的 `autoRestartStuck` 保留；`kernel.lastProgressAt` 在 wait 进入、真实事件返回、wait 清理取消及宿主非 `turn/end` 会话事件（3s 节流）刷新，跨多个 wait 的常驻 turn 不再误判无进展。**S5 `eff6a601`** 微信 `WECHAT_TURN_TIMEOUT_MS` 改异常回合空闲兜底（`lastActivityAt` 由 turn 开始/当前回合 DSH 事件/新入站/引擎保护等待窗口刷新；只在超出旧 timeoutAt 且空闲达阈值且不在引擎保护 waiting/followup_due/activeLease/pendingFollowUp 时动作；兜底只清 turn 状态、未回批次退回未读并 `scheduleWake('continue')`、已发不重投，不再 retire/归档/新建，审计 `turn-idle-timeout`；5 分钟静默仍由统一引擎 `onSilenceExpired→cancelChatTurn` 同会话收尾不 retire）；QQ 判忙租约改用 `max(v2TurnStartAt, v2TurnActivityAt)` 按真实活动续期，无活动仍 15 分钟解除忙碌。回归：`test-main-watchdog-r30`(37)/`test-turn-watchdog`(54)/`test-main-wait-events`(113)/`test-chat-wechat-engine`(146)/`test-wechat-runtime`(339)/`test-qq-turn-activity-lease`(15)/`test-chat-qq-engine`(110)/`test-chat-completion`(75)。代码已提交；运行中的桥接（10:56 启动）与宿主旧进程需主人重启加载，R33 真机复验。

- **P74-S3/S4 生命总闸与自驱节律（R6–R11）**：纯底座 `src/role-runtime/life.js`（awake/sleeping、多闹铃 once/daily、时区、同时到期只醒一次、错过多天只按最近一次补醒一次、已醒只消耗、无闹铃无限睡、快照/描述）；宿主唯一写服务 `plugins/dsh-genzai-sim-agi/lib/role-runtime/life-{service,store}.js`（写前备份 `backups/life/` + 临时文件 + rename + 审计，2s 多角色 tick，意图通道，owner 受权方法，睡眠仅两类唤醒，结束当前回合不改会话）；总闸冻结（`src/life-gate.js`、`wakeMain`/`deliverConsole`/`kernelPump`/scheduler/work/paint/发送路由/工具守卫/桥接 QQ 发送与微信 outbox 等睡眠门控；`mainWakeQueue` 耐久队列醒来重放；`/api/life` 控制面与手机 `life.*`；R9 旁路关闭、醒后恢复、旧 `mainEnergyMode` 仅启动时幂等迁移代码/只读预演，真实迁移留 R33）。节律：`src/role-runtime/rhythm.js` 纯逻辑三层节拍（state 零模型、self 默认 30 分钟/active 7.5 分钟 5–10 可调、安静/预算/冷却/时钟回拨不唤醒、节律包 ≤600 字、仅主循环专属 `rhythm-self|rhythm-active`）；宿主 `rhythm-service/store.js` 由 life 同一个 2s tick 驱动、先持久化再 `wakeMain`、同会话 tick prompt 或 wait 返回 rhythm 帧；旧 tick/think/heartbeat/offline-resume/set-heartbeat 退场。测试 `test-role-life`/`test-life-service`/`test-life-freeze`/`test-life-r9`/`test-role-rhythm`/`test-main-rhythm`/`test-main-wait-events`。

- **P74-S1/S2 契约与记忆边界（R1–R5）**：新增 `src/role-runtime/` 纯注册表（`catalog.js` 六子系统+能力页+手机内围特例元数据与页面/状态/控制源；`event-catalog.js` 事件源/策略/退场/映射；`memory-policy.js` 三层 13 行 + 13 读者 + 5 类访问矩阵 + 存储键/读者解析；`tool-catalog.js` 能力目录；`prompt-catalog.js` 四层注入与永不省）与 `scripts/test-role-architecture.mjs` 门禁；`docs/ROLE-RUNTIME.md` 契约。记忆边界接入：`src/memory-policy.js` 门面统一提示词注入/最近记忆/`home_memory_deep`/小抄/搜索/归档/授权；主人本人管理员私聊按需直查（QQ `ownerQQ`；微信 `ownerId` 显式优先、缺省仅唯一 admin 兼容、多 admin 无 ownerId 一律无主人）；普通会话 `submit→主循环转交→主人电脑/手机批准→一次性只读 grant`（24h、单次、绑定 requesterKey、真空扫描、只回元数据/正文不进别处）；微信会话令牌 `wxs_*` 绑定；手机群 `mobile:group:<roomId>`+`innerScope='inner.mobile-room'` 与外部群隔离、旧 `group:room-*` 读兼容；真空读侧过滤不改旧正文；`test-memory-boundary`/`test-memory-access-r4`/`test-memory-final-matrix`。

- **P74-S9 微信草稿占位「正在输入」实验（R29 实现；默认关；R30 真机结论见上方 R30 条目）**：配置 `wechat.send.typingDraft {enabled:false, minHoldMs:800, maxHoldMs:15000}`（`src/wechat/config.js` 真源 → defaults/模板/`config.example.json`/`05-schema.js`+生成 `lib/client.js`，`test-config-keys` 登记；夹紧 200–15000ms、只认真布尔 true）。协议 `POST /v1/send/text` 可选 `typingDraft:{enabled:true,holdMs}`（仅纯文字无引用，200–15000 整数 ms；Node `protocol.js` 与 Python `contract.py` 同源夹具 `scripts/fixtures/wechat/typing-draft-cases.json`；enabled=false/省略不进请求；媒体/表情/语音/引用不启用；旧 helper 忽略、旧请求/假适配层兼容）。桥接 `tool-service.typingDraftFor` 只给本批首条纯文字按统一 pacing 当前正文估算 `holdMs` 并夹紧；开启时该条不再睡 `firstDelay`（不叠加），条间 sleep/outbox/限频/幂等键/返回不变，`retry_wait` 重试不带草稿；helper 明确 4xx 拒绝时同 `clientMsgId` 普通回退一次；草稿阶段 `WECHAT_TYPING_DRAFT_INTERRUPTED` 为确定未发终态（outbox failed，不重试、不回落普通发送）；回车后未知仍 `WECHAT_SEND_UNKNOWN` 不重投不二次回车。helper 真实适配层（不改 vendor）新增安全状态机：输入前能力不足/确认未放入空框才回退现有普通发送；输入框非空不覆盖；`gui.input_text(真实待发正文)` → vendor `_read_edit_value/_compare_norm` 整串逐字回读 → 轮询只读守护 `holdMs`（前台根窗=绑定微信主窗同进程、会话匹配、正文逐字仍是草稿、控件焦点）→ 到点终检（相等不再替换）→ `gui.click_send()` 只按一次回车 → 现有本地库回读确认；用户改字/焦点或窗口丢失/切会话/读回失败/预检失败 → 零回车 `WECHAT_TYPING_DRAFT_INTERRUPTED`，仅当仍为目标会话且逐字等于我们的草稿时才用 `uia._set_text(ctrl,"")`（UIA ValuePattern，不注入键鼠）清空，用户内容/别的会话/读不回一律保留；脱敏日志只记阶段/毫秒/长度/原因。测试：Python 新增 `test_typing_draft.py` 24 例（全套 147 OK）；Node 新增 `test-wechat-typing-draft.mjs` 159 断言（配置/契约/透传/关闭回归/不叠加/分条/引用/媒体/中断/unknown/4xx 回退/outbox 重试）；文档 `WECHAT.md` §4.1/§7/§12–§14、`WECHAT-PROTOCOL.md` §5/§8/§9.4、`ROLE-RUNTIME.md` §5、案例 `docs/cases/2026-12-19-p74-s9-wechat-typing-draft.md`。**（R29 当时状态；R30 真机结论与后续修复见上方 R30 条目：主号窗口未显示“正在输入”，主人判断为微信侧限制、保留设计；开关默认关；QQ 未改。）**

- **P74-S8 电脑端四页首屏重做 + 手机端必要入口（R25–R28）**：新增/扩展通用原语 `StatusHero`（首屏状态条+常用操作行）、`CardGrid`（2–3 列自适应网格，≤1180 三→二、≤860 单列，不写 `height:100%`）、`InfoCard`（常显信息卡）、`AdvancedFold`（仅低频/高级折叠，v2 新键）、`useTickNow`/`formatRemaining`；`CollapsibleCard` 新增 `storageVersion`（不传仍用旧键不动未改页面；传 2 用 `genzai.collapse.v2.<id>`，旧「全部收起」不再盖住重做后的卡）。**开关页**顶部「她的状态」：醒/睡、剩余睡眠倒计时（无闹铃显示「无闹铃，等你叫醒」）、闹铃数/下次/备注、排队数、立刻唤醒（复用 `/subsystems wake-main`：睡着走 `lifeService.wakeNow`，醒着叫一下）、闹铃新增/编辑/取消（`/life` `alarm-add/update/cancel`，本地时区→epoch ms；5 秒轮询+1 秒倒计时，卸载清理）。**记忆页**顶部「跨会话记忆审批」小卡（列表只有元数据、不显示正文；批准必须点名 `short:/long:/key:` ≤5 条或写限定文本，空表单前端拦截，不自动给全部；拒绝走 `/memory-access`）。**桌宠**首屏状态条（运行/形态/皮肤/电脑权限租约剩余/立刻收回/动作试播）+ 四组默认展开 2 列 + 原始 JSON/旧调试 v2 折叠；**安全与隐私**首屏「总体」结论条+待处理摘要+加固/检测/基线操作 + 3 状态卡 + 2 列对称分组（记录/我的数据默认展开、高级折叠），指向记忆页审批并保留四硬约束与危险确认；**QQ**：FaceBoard 常显、三名单 3 列常显、2 列常用卡（唤醒/等待/收尾旧配置、逐群策略 QQ key、模型、SnowLuma 连接、发送节奏 `socialV2.send.pacing`、工具入口），旧配置/高级参数收进 v2「详细设置」折叠；**微信**：顶部开关+三状态卡+风险告知、三名单 3 列常显、2 列常显（逐群策略微信群 key、发送与通道、发送与节奏、模型与强度、朋友圈、语音、表情包、提示词入口），旧全局群聊/诊断收进 v2 折叠，移除「真机待验/未验/待接入」过时文案；**手机端**（仅配对主人加密信封）：聊天首屏生命条（倒计时/立刻唤醒/闹铃列表+新增改取消，离线安全不阻塞聊天）、群设置页「逐群策略（仅主人）」（`group.policy-list/set`：模式/名字别名/主人暗号/主动开关/时段/每日上限，默认 called/主动关）、「我的 → 工具」顶部记忆审批卡（`memoryAccess.list/approve/reject`，只元数据、点名条目或限定文本、空表单拦截）。宿主对 `/life`、`/chat-policies`、`/memory-access` 做同源薄转发（`lib/routes/owner-console.js` + `register.js` 接线；业务逻辑仍在桥接）。测试：新增 `test-p74-s8-ui` 128 项（静态+极小 React 离线渲染：原语/CSS/旧新折叠键迁移/开关两态/记忆审批/桌宠/安全/QQ/微信）、`test-p74-s8-mobile` 32 项（最小 DOM 真跑生命条/闹铃/逐群策略/记忆审批）；更新 `test-pet-page` 等旧结构断言；夹具截图 `_work/P74/s8/shots/` 36 张（overview/memory/pet/security/qq/wechat × 1440/1100/760 × light/dark）全部 `overflowX=0`，网格列数 3/2/1 实测通过；文档 `docs/UI-GEN3-DESIGN.md` §3.4、`GENZAI-SETTINGS.md` §14、`WECHAT.md` §16、`PET.md` §24、`SECURITY.md` §7、`MOBILE-UI.md` §18、案例 `docs/cases/2026-12-19-p74-s8-console-ui.md`。细节与未验项（真机重启/点击列 R33/S10）见 `_work/P74/s8/`。

- **P74-S7 提示词/上下文/工具面（R20–R24）**：新增 `src/prompt-daily.js` 按角色×五常驻面×本地日持久注入账本（首次完整手册/同日续接与新 DSH 会话精简开场/跨午夜重算/睡眠不投/原子写+备份/`promptDaily.enabled=false` 回退），主循环/QQ/微信/B站/画画运行时接入；安全边界/硬闸索引 `safety:true` 每轮都在。默认手册重写并升 registry 41（6 段旧口径清零、按需 home_prompt）；当前角色 6 段旧自定义经 `scripts/migrate-prompt-p74.mjs` 备份+核心换新+个人补充原样保留到非核心自定义指针段+幂等。新增 `src/role-runtime/tool-visibility.js`：QQ/微信移除弹窗提问/待办/第三方压缩，QQ 修正语言模式，QQ 语音/表情/交付、微信语音/朋友圈按配置开关在注册期+守卫同源过滤；预设移除 QQ/微信 native 工具；`TOOL_GENERATION 15`，预设指纹混入代际+能力面退役旧会话；能力页角色调用补齐微信/画画。常驻面 `singleSession` 默认 true 停用固定 30/35 万自动交接/提醒（显式旧值不再触发；手动/代际/异常兜底保留；`singleSession:false` 回退；工作仍一任务一会话）；5 常驻预设 DSH 原生 `compaction-basic` 配置 `thresholdRatio 0.62/headroomTokens 32768/retainRatio 0.12/maxTokens 8192/auto true`（工具输出裁剪保留），`src/prompt-compaction.js` 计算/校验/小窗口 fallback；新增 `src/work-ledger.js` 轻量工作台账 + `home_subsystem(action="checkpoint")`（20 条/200 字/≤600 字注入、备份/原子写、主循环/QQ/微信按会话隔离、跨日/压缩保留）。测试：`test-prompt-daily` 30、`test-prompt-p74`、`test-tool-visibility-p74` 131、`test-context-p74` 79；全量 `test-audit --concurrency 8 --quiet` 仅已知 `test-ui-symmetry` live-host 环境项（真机重启/按日/压缩触发/工具 schema 列 R33）。细节 `_work/P74/s7/`、`docs/ROLE-RUNTIME.md` §13、`docs/PROMPT-SPEC.md` §12、`docs/cases/2026-12-19-p74-s7-context-tools.md`。

- **P74-S5 统一聊天等待/补发/节奏（R12–R16）**：新增统一聊天引擎 `src/conversation/{engine,store,runtime}.js`（纯状态机 + 原子持久化 + 运行时：5 分钟连续静默从最后一条对方入站起算、新入站重置/清零、补发提醒最多 2 次且只提醒不发送、active lease、定向事件、睡眠只排队、重启不重复）；QQ `qq_wait_for_messages` 接入并移除 `consecutive-wait-limit/shouldSleep/nextStep` 催收尾（默认/上限=5 分钟静默、`timeoutMs` 可更短、新增 `followUpAfterMs`、静默到期 `terminal/silence-expired`）；微信新增 `wx_wait_for_messages`（19 个 wx_* 工具，**工具代际 14**；等待中新消息完整返回并出 unread、补发/定向事件防抖后复用同一 DSH 会话续接、群触发规则不变、睡眠挂起/醒后交付）；新增跨端节奏 `src/pacing.js`（首条 800ms、之后按前一条有效字数 × 80–150ms/字 + 抖动、1.2–15s、媒体固定 600ms，配置 `socialV2.send.pacing`，QQ/微信发送链接入且不改变安全校验/限频/幂等）；手机 PWA 自家界面新增「对方正在输入…」（宿主内存 ephemeral typing → SSE `action:'typing'`，结束/错误/超时/断线撤掉；不入库不耗 token；QQ/微信不声称有输入状态）。**R16 补丁**：静默到期取消 DSH 当前回合（QQ `session/cancel` / 微信 `cancelChatTurn`，取消失败保留 terminal「不要发消息」兜底，新消息可重开同一会话）；`home_mailbox(to='conversation:<聊天key>')` 成为主循环/子系统向某聊天会话投定向事件的真实生产入口（仅角色级令牌、持久队列、等待即时返回/lease 唤回/睡眠排队/幂等）；手机角色回复在线记录扇出接入统一节奏（首条/按前一条有效字数延迟、FIFO 保序、typing 覆盖整个序列、睡眠取消实时广播）。细节/测试/诚实边界：`docs/cases/2026-12-19-p74-s5-chat-core.md`、`docs/ROLE-RUNTIME.md` §5、`_work/P74/s5/`。

- **P74-S6 群聊模式/暗号/主动开场（R17–R19）**：新增纯真源 `src/role-runtime/chat-policy.js` + 持久层 `src/conversation/chat-policy-runtime.js`：逐角色逐群策略存 `<角色>/subsystems/chat-policies.json`（QQ `group:<群号>`、微信 `wechat:<账号>:group:<群>`、手机 `mobile:group:<roomId>`；原子写/写前备份/损坏安全默认/运行态分平台落盘）；每群 `mode: called|online`（默认 called 只被叫才看/回）、主人设 `aliases/codewords[]`（归一大小写/空白/全半角、ASCII 词边界防误命中、空规则不生效；角色不能改）、`online:{windowMs 默认 45s, afterMessages 默认 10, cooldownMs, dailyMax}` 批处理、`proactive:{enabled 默认关, windows[], dailyMax, cooldownMs}` 独立主动开话题、启用/更新时间；严格校验拒绝非法/越界/重复/重叠时段。主人控制面：`GET/POST /api/chat-policies`（仅 console-token；`x-agent-token` 403 `CONSOLE_ONLY`）与手机加密 actionHandler `group.policy-list/get/set`（S8 稳定 JSON）。旧微信 `group.names/aliases/freeChat`、QQ 全局群触发/关键词只读提供 `migrateLegacyChatPolicy` 迁移提案；运行时未配置群回退旧触发，新策略存在时以新策略为唯一触发（旧 freeChat/关键词/概率不再另开，避免双唤醒）；微信管理员私聊不属群。R18 三端接线：QQ bridge/inbound + 1s 策略调度拍、微信 runtime ingest/tick、手机 `dispatchOwnerMessage`/`tickGroupPolicies`（复用宿主既有 life tick）；`called` 普通消息只入本群公开/unread/短时记忆零模型；`online` 普通消息累计到窗口或条数一次批量唤醒，@/引用/称叫/暗号即时醒；冷却/每日额度（按角色时区本地日重置）/睡眠/安静时段/总闸冻结/忙/等待 lease 均不重复唤醒，睡眠只入持久队列醒后补一次；主动开话题在 called/online 都可开，只在主人时段/次数/冷却内产生“可以决定是否开口”的候选事件（不自动生成/不直接发送，她不说/拒绝计一次尝试，重启同 eventId 不重复），与 S3 总闸/S4 节律分离。手机群保持内围记忆（`mobile:group:<roomId>`/`innerScope:'inner.mobile-room'`）不套外部群隔离。未新增配置字段/工具/版本号；不改真实 data/config。测试 `test-chat-policies`（231 断言：纯逻辑/存储/权限/迁移 + QQ/微信/手机三端接线/主动候选/睡眠/安静），细节与诚实边界见 `docs/cases/2026-12-19-p74-s6-group.md`、`docs/ROLE-RUNTIME.md` §5–§6、`_work/P74/s6/`。

## 1.29.0（未发布 · 主人 2026-12-18 真机验收明确通过、已收口；本地 annotated tag v1.29.0 已打（仅本地，未 push/未发布/未出包），2026-12-18）

> **P73 微信（第六个子系统；S1–S10 + S8 真机联调；2026-12-18 主人真机验收明确「通过，收尾」）**
>
> **状态**：2026-12-18 傍晚，主人在逐项真机复测结果汇报后明确回复「通过，收尾」；本版为收口版 **1.29.0**（未 push、未发布、未出安装包；本地 annotated tag `v1.29.0` 仅本地已打（指向最终 HEAD；`release/install-manifest.json` 已按 HEAD 重生成并通过 `--verify-ref HEAD` 0 问题、全量 `test-audit` 756/756）。真机通过项、未验保留、真实适配层限制与未决问题见 [`docs/WECHAT.md`](docs/WECHAT.md) §13 与 `_work/P73/ACCEPT.md` §13——**通过不等于每项都验过或无遗留**：三名单其余边界（管理员私聊豁免/黑名单最优先/非白名单陌生人私聊）、语音默认关的真机发语音、朋友圈真实读取/点赞评论发布、微信客户端退出重登、真实 GUI 按钮点击/保存等未验；DSH 层 `agent/inbox/spliced` 跨会话错投待定位（微信审计/outbox 证明未从微信发出，18:30 后多轮复测/重启未复发）。
> 以下「离线/模拟验证」指纯逻辑/mock/stub/假 DSH/静态截图/回放；「真机验收」指 2026-12-18 在真实微信 4.2.0.53（小号「理安」↔角色「小鲸鱼」）+ 真实 Python 小助手 + 真实 DSH Desktop 上按 `_work/P73/ACCEPT.md` 逐项复测的结果。过程证据在 `_work/P73/`、`_work/P73/s8/REPORT.md`，用户指南 [`docs/WECHAT.md`](docs/WECHAT.md)，协议 [`docs/WECHAT-PROTOCOL.md`](docs/WECHAT-PROTOCOL.md)。

- **第六个子系统「微信」（默认关）**：左侧栏新增「微信」页（顶部开关 + 三张状态卡 + 常显风险告知 + 九个默认折叠卡：三名单/群聊/发送/模型与强度/朋友圈/语音/表情包/提示词模块/小助手与诊断）；角色卡「对外资料」新增「微信小号」输入框（`profile.wechat.account`，留空=未绑定，不动 QQ/B站）；用量与额度页新增微信分系统卡/历史列（七类）；总控/提示词面/能力矩阵/命令表/信箱/交接/工作区/token 桶均接入第六面。她用自己的微信小号，与主循环/QQ/B站/工作/画画并列，但仍是同一个她（同一套角色卡、内心 `inner-state`、技巧、四层记忆与硬边界；私聊只自己可见、群聊只记公开内容）。
- **她自己的小号 + 风险知情**：账号属于她（不拿主人主号冒险），一号绑一角色、结构预留多号；个人微信自动化**非官方**，可能被限流/封号，只用小号、风险自担；不负责扫码/登录、不破解/不注入微信进程/不绕过风控。支持环境：Windows 微信固定 **4.2.0.53**（版本不符明确报错并拒绝发送，无绕过开关）；独立 Python 3.12 小助手（`wechat-helper/`，专用 venv + `requirements.txt`，不装系统全局包；依赖需主人同意后安装——真机验收环境已建好专用 venv 并装齐）。
- **三名单与群聊触发**：黑名单最先生效（管理员被列进也拦）→ 管理员私聊豁免 → 白名单（好友 + 群）→ 其余拒绝；群以群白名单为单位，管理员不绕过群白名单；入站与发送同源复核。白名单群默认只在被 **@ / 叫到名字或别名 / 引用她的消息**时醒；**自由插话默认关**（打开后概率 6%、冷却 30 秒、每分钟最多 10 条，可调）；未点名只限量进入近期上下文、不回复。**只被动回 + 主循环派单**：`home_command(target="wechat")` 派单，她以 `wx_send_message` 发白名单会话并回写；不主动搭话/不主动私聊。
- **只有工具能发、分条/引用/节奏/限频/outbox**：`wx_*` 工具是唯一出口，模型文本不会自动发；默认最多 4 条 × 180 字（显式 `bubbles[]` 优先，超限报错不截断）；引用只挂第一条；每会话 6 条/分、全局 20 条/分；条间随机 0.8–2.2 秒；敏感内容/本机路径/凭据整批拦截；每条气泡 `clientMsgId` 幂等，outbox 只对 `HELPER_NOT_RUNNING` 自动重试（3 次、指数退避、10 分钟上限），**`SEND_UNKNOWN`/超时/断连永不自动重发**，先只读对账；审计不含正文/令牌/wxid。
- **18 个 `wx_*` 工具**（全名 `mcp__genzai__wx_*`，仅微信面可见）：核心 7 个（`wx_status`/`wx_list_chats`/`wx_get_history`/`wx_get_chat_members`/`wx_reply`/`wx_send_message`/`wx_mark_read`）+ 富媒体/朋友圈 11 个（`wx_get_message_images`/`wx_list_stickers`/`wx_send_sticker`/`wx_collect_sticker`/`wx_send_image`/`wx_transcribe_voice`/`wx_send_voice`/`wx_list_moments`/`wx_like_moment`/`wx_comment_moment`/`wx_publish_moment`）；另有微信小抄 `home_wechat_note`（每会话一份 Markdown，微信只读写自己 key，主循环可跨 key，控制台只读）。微信面只放行 `wx_*` + 11 个受限 `home_*` + 只读 `web_*` + `ask_user_question`/`todo_write`，**无本地执行/电脑操作/Office/`qq_*`**（预设 `genzai-wechat` + 守卫 `wechat-tool-restrict.mjs` + `wechatAllowedToolFor` 双保险；工具代际 10→11）。
- **独立 Python 小助手（`wechat-helper/`）与协议 v1**：只监听 `127.0.0.1` 随机端口 + 每次启动随机令牌；只做手和眼（读会话/历史/成员、收发文字/图片、取媒体、读朋友圈），不带模型/人设/记忆；`wechat-helper/vendor/wechatauto/` 逐字节固定 Apache-2.0 的 `wechatauto-replica 1.3.0.3`（88 文件 SHA-256 清单 + NOTICE；上游源码未改；登记 [`docs/THIRD-PARTY.md`](docs/THIRD-PARTY.md) §7）；版本闸、账号守卫（发送前核对当前登录账号 == 绑定小号，不符/认不出拒发）、`clientMsgId` 幂等、受管媒体、日志脱敏。**参考项目鲸鲸的 AGPL 代码/素材/提示词一行未抄**。
- **会话、提示词与接力**：每个微信私聊/群一个独立 DSH 会话（预设 `genzai-wechat`、工作区 `data/state/wechat-agents`、独立映射 `data/state/wechat-sessions.json`）；会话键 `wechat:<账号>:private:<对象>` / `wechat:<账号>:group:<群>`；入站 `msgId` 去重、短窗合并（1500ms 可注入）、群未点名只进近期上下文、忙时排队、首次完整/续接短提示、看门狗、上下文 30 万提醒/35 万强制交接（`wechat|<key>` 槽）、预设/账号指纹变化退役旧会话（不删归档）；提示词面新增微信专属 18 段、默认布局 26 段九节脊梁、5 个场景（首次/续接/被叫（默认）/派单/补历史；未知非空原因默认闭合到被叫）、独立技能读者 `wechat-group`/`wechat-private`（不复用 QQ；新技巧默认读者为空不向微信开放）；registry 39→40（118 段，类型 42/2/50/19/5；旧 store 自动补微信默认布局、保留旧覆盖/定制、写前备份）。
- **图片与表情**：受控媒体库 `<数据根>/wechat/media/`（图片库 `wxi_`、表情库 `wxs_`、收到的媒体、语音输出、看图缓存）；模型工具永不接受任意路径/URL，发送前 realpath/普通文件/扩展名/大小闸（图 10MB/表情 5MB/语音 5MB）；看图走视觉通道（≤4 张、过大缩图）；表情语义选图默认开（复用现有语义库，微信自己的库不动 QQ 表情库），自动收藏默认关，手动收藏可用（带来源哈希/来源信息）；发图只认受控图片库 id 或当前会话收到的图片。
- **语音（ASR/TTS 默认关）**：关闭时专用错误码拒绝、零外部请求；开启需选供应商并填 `keyRef`（只填引用名，不填密钥明文，密钥按 DSH 凭据/环境变量/`~/.dsh/.credentials.yaml`/`model-keys.json` 解析）；ASR 支持 openai/dashscope，TTS 支持 voxd/local（复用本机语音包）或 openai/dashscope；转写结果缓存 ≤200 条；发语音 ≤500 字、每日上限 20/日。**真实 `.silk` 入站语音不能直接识别**（`WECHAT_VOICE_UNSUPPORTED_AUDIO`）；真实外部接口/key 未验（只回环 stub）；真实语音发送仍 `FEATURE_DISABLED`。
- **朋友圈（读快照不写聊天记忆；公开动作默认关）**：只读快照 `data/wechat/moments/latest.json`（不含 authorId 回传）；手动点赞/评论默认开（需主人逐次要求；每日上限 20/10，持久计数、重启不清零）；手动发布需 `manualPublish && publish.enabled` **双开**（默认关；每日上限 3；页面暂只提供纯文字）；自动点赞/评论/发朋友圈**默认全关**（各每日上限 3/2/1、去重、每轮上限、失败冷却、审计；全关时不调 helper/decider、不写状态）；**当前没有生产 decider**，自动评论/发布开了也不动作；未知结果写 10 分钟持久未知锁，先只读确认。
- **主循环派单、小助手托管与概览**：`home_command` 支持 `target:"wechat"`；宿主 reconcile → 桥接 dispatch → 命令唤醒 → 微信面回写 `done`/`failed`；桥接按开关/`helper.autoStart`/绑定账号托管小助手（真实 spawn/自愈已真机验收：真实 kill 后约 3 秒拉起、17 秒内 healthy；真机手动「重启小助手」控制接口已验）；`GET /api/wechat/overview` 等只回脱敏字段（无正文/wxid/令牌）。
- **文档与验收预备**：新增用户指南 `docs/WECHAT.md`、协议 `docs/WECHAT-PROTOCOL.md`（S3/S4/S6 实现补充）、case；更新 README/AGENTS/RULES/SUBSYSTEMS/ARCHITECTURE/FILE-MAP/CAPABILITY-MAP/GENZAI-SETTINGS/DATA-HOME/FOUR-SUBSYSTEM-SESSIONS/PROMPT-SPEC/PROMPT-TYPES/STANDARDS/ROUNDS/SESSION-BRIEF/CONTEXT-MAP/DECISIONS（D-095–D-099）；验收包 `_work/P73/{ACCEPT,RESTART,PENDING-OWNER}.md`、`docs/WECHAT.md` §13 已知限制与未验清单、`_work/P73/s10/CLOSE-CHECKLIST.md`（R31/R32 步骤）。
- **离线/模拟与真机验证**：S1–S10 离线验证：全量门禁 **756/756**（收口前，见 `docs/PROJECT-STATE.md` 与 `_work/P73/STATUS.md`；门禁数/断言数只以 PROJECT-STATE 为准）；微信专项 `test-wechat-*.mjs` 19 个 + Python **123** 单测 + mock/假 DSH 集成；S9 离线回放 `replay.mjs` 7/7 连跑 3 次、回滚/隔离演练 `drill.mjs` 55/55；UI 四件 + 插件路由 216 断言；30 张离线静态截图 0 溢出。**2026-12-18 真机验收**（真实微信 4.2.0.53 小号「理安」↔角色「小鲸鱼」、专用 venv、真实桥接/小助手/DSH Desktop 多次重启；脱敏摘要）：私聊文字多轮约 41 条入站/38 次唤醒/37 回合完成（0 失败、0 活跃；早期 1 次超时已修）+ 1/2/3/4 气泡 `wx_reply ok sent=N failed=0`；群白名单不绕过（未入白名单管理员 @ 不醒）、入白名单普通消息不醒、叫名字/@名字昵称兜底唤醒成功（群 2 气泡）、群/私聊隔离；看图（本机缓存命中）/`wx_collect_sticker ok`/`wx_send_image ok sent=1` 主人收到原图；重启恢复/补 follow/交接正常无重复；小助手 kill 自愈 + 手动重启接口；限频 `RATE_LIMITED` 连续重试后窗口放行恢复、无丢无重复；真实 GUI 微信页渲染截图。**真机暴露并已修**：自有本地库回读确认发送（避开 vendor `sender_id==2` 误判）、桥接 loadConfig 带 `wechat` 块、引用提示明确不支持（不静默丢参）、健康探测误杀（连续 3 次+30s 宽限+helper 无锁快路径）、重启补 follow/sessions 核对/超时不重投已成功气泡、vendor 假成功→脱敏 send diag + 零新 self 行才安全重试一次/否则 UNKNOWN 不重发、发送超时桥接 240s/MCP 725s（真机 35.1s 慢发送成功）、媒体 ID 校验根因修复 + 本机缓存优先 + UI 原件回退（60s，仅离线单测；真机缓存命中）+ 媒体超时 120s/150s。顺手修基线：intent 日期敏感测试 `patchIntent` 注入 now、桌宠夹具隐私路径、P72 归档坏链、各阶段安装清单过期刷新。
- **未验 / 已知限制 / 未决（不要误当成功或全部通过）**：未验保留——三名单其余边界（管理员私聊豁免、黑名单最优先、非白名单陌生人私聊；主人说名单先不验了，验收后配置已恢复：管理员=主号、私聊白名单=主号、群白名单=测试群、黑名单空）、语音默认关的真机发语音、朋友圈只读/点赞评论/发布的真实通道、微信客户端退出重登、真实 GUI 按钮点击/保存往返（页面渲染真实截图已看，小助手控制走 HTTP+真实进程已验）、表情包发送真实不可用（检索/收藏已真机 ok）、图片 UI 回退路径仅离线、真实 ASR/TTS key/接口、10 分钟 CPU/内存 soak 等。真实适配层**只有 UIA 发送且会碰前台**（`channel:"uia"`、`foregroundTouched:true`；主人已选 ①接受第一版短暂把微信提上前台，仅小号、页面标出；无真实后台通道）；带 `quoteMessageId` 的引用发送、`sticker`/`voice` 发送、`mark_read`、朋友圈 `like`/`comment`/`publish` 仍 `WECHAT_FEATURE_DISABLED`；真实入站 `mentionedMe=false`、`quote=null`（@/引用识别弱，靠名字/别名兜底）；`.silk` 不能直接 ASR；自动朋友圈无生产 decider（保持默认关）；`home_*` 角色级 wechat 令牌未彻底绑定单一会话、`memory-card.js` 旧 scope、限频/上限部分内存态、关闭子系统吊销令牌致待重试 outbox 下次 `failed(WECHAT_TOKEN_INVALID)`、outbox 由 tick 驱动、`test-client-contract.mjs` manual 旧断言基线红未修等。**未决问题**：约 18:06–18:07 微信会话助手两次失败回复草稿文字被 DSH `agent/inbox/spliced` 机制错投进 lead 开发会话（`source kind=user` 带 `rpcId`；微信审计/outbox 证明未从微信发出）；18:30、19:00、19:59 多轮复测/回合/DSH 重启均未复发；**根因未完全定位（DSH 层 agent inbox 跨会话注入，非微信 outbound），保留观察/未决**。
- **验收 / 收口（R31 已完成；R32 已落盘）**：2026-12-18 主人在逐项真机复测结果汇报后明确回复「**通过，收尾**」；验收记录 `_work/P73/ACCEPT.md` §13、真机结果 `_work/P73/s8/REPORT.md`、待主人项 `_work/P73/PENDING-OWNER.md`。按 `_work/P73/s10/CLOSE-CHECKLIST.md`：版本 1.28.0→1.29.0（根/插件 package、README/README.en 版本行、VERSIONS/ACCEPTANCE/ROUNDS/SESSION-BRIEF/CONTEXT-MAP/AGENTS/WECHAT 等文档状态）、CHANGELOG 正式化、`prompt-types-report.mjs --write`/`gen-project-state`/清单 `--verify-ref HEAD` 0 问题、最终提交、仅本地 annotated tag `v1.29.0`；**不 push、不发布、不出公开安装包**。最终清单与本地 annotated tag 1.29.0 已落盘并指向最终 HEAD；未验保留与未决不因通过而删除。

## 1.28.0（未发布 · 主人 2026-12-16 最终验收通过、已收口；本地 annotated tag v1.28.0 已打（仅本地，未 push/未发布/未出包），2026-12-16）

> **P71「桌宠大升级」：0.3.0 适配 + Live2D 待机晃动 + flash 动作链 + 形态/大小/鲸鱼/飞行 + 情绪陪伴 + 电脑多步操控 + 手机互通**
> （S1–S13；R1–R51）。初版隔离/契约测试后于 2026-12-16 完成首轮完整重启验收；主人反馈 5 项、之后又报 110% 闪烁与改大小后拖动精度问题，均返工复验。**主人 2026-12-16 最终验收明确说「通过」，已收口；本地 annotated tag `v1.28.0` 已打（仅本地，未 push/未发布/未出包）。**
> 以下自动门禁/隔离验证均已完成；真实手机、CUA 多步任务逐项、部分 DPI/长时 soak 等仍按下方和 `ACCEPT`/`STATUS` 保留，未逐项书面确认的不代勾。
> 版本/门禁条数/断言数只看 `docs/PROJECT-STATE.md`；过程证据在 `_work/P71/`、验收包 `_work/P71/ACCEPT.md`、重启说明 `_work/P71/RESTART.md`。

- **DSH 0.3.0-rc.2 适配（S1）**：以本机 DSH 0.3.0-rc.2 为新基线（不再承诺 0.2.2）；修复本地令牌路由鉴权（桌宠/本地文本/画画/音乐/手机各自 token，401→200 的修复待重启核对）、插件 host/client 面、预设/工具面、图片字段、路由与测试；全量门禁恢复全绿；社区桌宠插件只做只读调研，不集成/不复制代码素材。
- **Live2D 待机晃动（S2）**：尾巴改成根→中→梢三段物理传递（梢幅度最大、停下回弹）；呆毛、中国结、红流苏、腰间浅蓝飘带、左右臂各自有独立微风/物理；新增 7 个微风参数注入（`reduced-motion` 停、可关）；静态外观基本不变、贴图仍 2048/256、losses 仍 7。
- **主人 4 条实测反馈修复（S2-fix / S3-fix / startle fix）**：① 鼠标快划「吓一跳」后不再悬空等点击，自动回位；② 270×306 待机晃动可见度调大（尾巴/呆毛/飘带/流苏/中国结/手臂，8 秒本地峰峰值见 PET §23）；③ 右手敬盆跟着手走（pro 手-盆相对位移降到 <0.06 CSS px）；④ pro 两腿间多余浅蓝裤片去掉（只去与飘带不相连的 1088px 碎片，长飘带/腰结/流苏保留）。flash 顺带清理飘带里 2,781px 裤色块（归还右腿，静态 0px 差）；flash 的盆原本就正确跟提盆手（708 帧握点误差 0，SVG 证据）。
- **flash Q 版形象与动作链（S3/S4）**：用主人原创 B226 原画拆件（程序化五官/道具，**AI 生图 0 次**）→ 骨骼枢轴/关键帧管线 → 9 个基础动作（待机/走/跑/飞/吃白饭/打盹/被摸/挥手/端盆）+ 悬浮/说话/6 基础表情共 17 动作 708 源帧；烘成现有帧包格式，flash 皮肤只写数据；动作链 JSON（走到桌角→飞→落下→端盆吃白饭 / 起身→挥手→坐回）可由主循环/页面/手机触发、可被打断、有超时。
- **8 个夸张表情 + pro 飞行（S4）**：语义 `laugh/cry/rage/faint/star/aggrieved/speechless/soul`；pro 用 8 个新 exp3（参数化生成）+ 共用程序化特效层（泪/汗/怒气/星星/黑线/灵魂），flash 用姿态/基础表情 + 特效并如实标 `degraded`；与口型优先级明确；pro 新增 `fly`/`fly-hover` 动作。
- **形态 / 大小 / 鲸鱼 / 飞行（S5）**：pro/flash 自动换形（安静/被摸/被戳/被拖/普通聊天=pro；动作链/复杂移动/指令任务=flash；完成回 pro；flash 缺失/失败自动回 pro）；菜单三个大小滑杆 30%–300%（`formSizes{pro,flash,whale}`，默认 0.9/1/1，旧 `scale` 迁移到 pro），**窗口内容区随画面一起缩放**，按所在屏限高，滚轮仍是互动；小鲸鱼窗口=本体、按整块屏幕（含任务栏/四角/负坐标副屏）夹取；pro/flash 都能 2D 飞行/悬停/降落，链的 `move.mode=fly` 真正位移并回执。
- **情绪/情感与陪伴（S6）**：只读现有 `inner-state`（4 情绪 + 8 情感）派生心情/表情/开口倾向；**数值只由角色自己用 `home_inner_state` 更新**；摸/戳/拽尾/抱抱/聊天等互动经现有主循环收件箱交给她自己决定；主动关心（喝水 90 分钟/护眼 60 分钟/深夜催睡，沿用安静/专注/全屏/工作/画画/忙碌/离开闸门与频率上限，可关）；「记得你们的事」只用真实记忆依据、可关；`talk.proactive` 默认改为开（仍守全部闸门）。
- **看窗口好奇 / 自主生活 / 离开回来（S7）**：同一应用稳定 8 分钟 → 好奇 → 被发现 → 装睡 → 回待机（只看应用/进程名，标题仅在 `showTitle` 开时用；冷却/闸门/开关齐全）；空闲或离开时按权重用 flash 动作链自己找事做（完成回 pro，忙/全屏/专注不做），离开时低频不叫你，回来用真实做过的动作讲一句（≤2 件，不编造）。
- **电脑权限（DSH 自带 CUA）+ 多步任务（S8/S9）**：启用 DSH 自带「自动电脑操作」，不另造键鼠；菜单第 9 个「电脑权限」= 授权租约（默认 15 分钟、连续 2 分钟无电脑动作自动收回、单任务 20 步/10 分钟、先问确认 60 秒，可调），授权期间**右键双击（或单击 400ms 无第二下）= 立即收回并中止当前任务**（开菜单改 Ctrl+单击 / Ctrl+Alt+M / 托盘 / 页面）；无租约/过期/空闲/撤销/暂停/主人在用键鼠/硬禁止/先问都逐层拒绝，错误码 `PET_COMPUTER_*` + hint；硬禁止（付款/银行/密码/验证码/系统安全/UAC/锁屏/注册表）与先问（删除/格式化/装卸软件/改系统设置/关机/对外发送/登录/隐私文件）清单落成门禁；审计只记 `{at,event,actionKind?,result}`（无正文/标题/路径/截图/密码）；主循环与桌宠气泡（「电脑任务：…」/「/电脑 …」）两个入口走同一条任务流（复用现有收件箱/主循环，不新建对话/AI 额度）；任务可暂停/继续/取消/右键急停，隐藏或全屏自动暂停（不收回授权、不自动恢复）；进度/结果回到气泡/菜单/页面/托盘/手机；工具代际 9→10（新增原生 `cua_run_code`，不新增 `home_*` 工具名）。**CUA 已于 2026-12-16 由主人明确同意开启（`ui-cua.enabled=true`、`blockSystemInput=true`，所有 DSH 会话可见；桌宠菜单仍须逐次授权租约）；系统键鼠默认关。真实多步任务的逐项书面确认仍列未验。**
- **手机互通（S10/S11）**：协议 `genzai-mobile/v1` 只增不改：`pet.status`（只读「同一个她」快照/增量：形态、activity、心情摘要、在线、电脑任务摘要、素材版本）、`pet.assets`、`pet.action`、`pet.expression`、`pet.task`（走现有主循环/租约/任务服务）、素材按需下载；隐私白名单（无标题/正文/路径/token/数值）；同设备 `clientId` 120 秒幂等；手机桌宠素材包（pro 精选 12 动作 + flash 17 动作 + 鲸鱼双帧，34 条 / 13,103,761 B / 版本 `pet-v1-0e07b27e60ba`，**手机 pro 是帧包近似、不是 Live2D**）；手机「她的房间」私聊页顶部新增会动的她（pro/flash WebM 按需下载 + 离线预览、鲸鱼 PNG 双帧摆动/呼吸/眨眼、点她/动作/表情/派任务、状态/命令界面、IndexedDB 离线缓存、减少动效回退）。真机 WebView/触摸/弱网/Tailscale 下载**未验**。
- **总验收前 QA 修复（S12）**：① 菜单「隐藏」抛 TypeError 半切形态、鲸鱼窗没缩到本体/按 96×80 错夹、回人形窗口不恢复 → 统一用鲸鱼本体窗口尺寸；② 启动早期可能把鲸鱼位置回写成临时位置，导致隐藏态重启不在原位 → 位置就绪守卫；③ 电脑任务长提示把气泡输入框占位撑成两行 → 占位缩回单行、完整说明放 `title`；smoke 适配新默认窗/菜单第 9 项/鲸鱼新模型/startle 自动回位回归；可见/隐藏 10 分钟隔离 soak 稳态均 <400MB（t=0 瞬峰按 D-090 A 接受，不宣称全时段≤400）。
- **首轮重启验收后的返工（2026-12-16 晚，已完成并最终通过）**：① 右键菜单调 pro 大小后窗口变大但人物没变 → renderer 无 resize 监听；补 `character.js` 窗口 resize 同步、Live2D PIXI/帧包/hybrid `setSize` 并重发命中掩膜；② 电脑权限授权了但 `cua_run_code` 没到主循环（DSH `ui-cua` 总开关未开）→ 经主人明确同意打开 `ui-cua`（`blockSystemInput` 保持 true；所有 DSH 会话可见 CUA；桌宠菜单需重新点授权后再试）；③ 待机晃动 x2 经主人决定先不做；④ 主循环 `act walk` 帧动作 2.4 秒冷启动超时 → 帧动作宽限 5 秒；`say/act/look` 每小时额度 6→12（提示词/页面/手机协议/文档/测试同步）；⑤ 其他正常。修复后进行了第二轮完整重启复验；后续闪烁、拖动精度两次反馈修复后由主人最终通过。
- **二次复验发现窗口闪烁反馈环（2026-12-16 22:33 重启后）**：pro 设到 110% 后，「脚底」日志内容区每次 +1px 到 332×385，窗口尺寸护栏又拉回 330×374，持续循环；窗口看起来锁在右下并闪烁。根因是上一修在 renderer 的每次 `resize` 都重发命中掩膜，主进程按掩膜贴地时在 Electron 45 + 175% DPI 下每次移动多 1px，再次触发 resize。修法：记住真正应用过的窗口尺寸和上次掩膜尺寸，内容区差异 ≤4px 视为 DPI 噪声，不再重复 `setSize`/让掩膜失效；真实尺寸变化（>4px）才同步引擎，掩膜 80ms 去抖并只在差异 >4px 时补发（与主进程护栏容差一致）。1px 漂移不会再触发 resize→掩膜→贴地的环，正常滑杆步进仍会同步缩放。只改 renderer，只需重启桌宠加载。
- **三次复验修拖动精度（2026-12-16 22:45 后）**：改大小后拖动，位置对不上/放下被拽偏。日志显示目标 315×357 时，拖动/贴地期间「内容区」被 `contentSizeNow()` 的漂移值回填到 316×360→316×368，松手 `finishDrag` 又严格比较尺寸并重置到目标+重定心。修法：桌宠主进程 `moveWindowToCursor()` 与 `applyContentPosition()` 的 `setBounds` 改为写回 `targetWindowSize()`（目标尺寸）；`finishDrag` 只在尺寸差 >4px 时重置尺寸/重定心（≤4px 与主进程护栏同容差）。渲染层 4px 去抖保留。只改桌宠，重启桌宠后复验；主人 2026-12-16 最终通过。
- **文档/验收/版本**：`docs/PET.md` §23、`PET-ASSETS.md`、`COMPATIBILITY.md`、`AGENTS.md`、`CAPABILITY-MAP.md`、`DECISIONS.md`（D-093 P71 默认值）、`docs/cases/`（S1/S2/S3/S5/S12、主人 4 条反馈、S2-fix/S3-fix 等）、`ROUNDS.md`、`SESSION-BRIEF.md`、`CONTEXT-MAP.md`、`FILE-MAP.md`、`MOBILE*.md`、`ANDROID-APP.md`、`VERSIONS.md`；版本 1.27.0 → **1.28.0**；验收包 `_work/P71/ACCEPT.md`/`RESTART.md`。
- **未验（主人整体通过，不代勾的残项）**：真实手机/Android WebView/透明 WebM/触摸/弱网/Tailscale 大文件/IndexedDB；CUA 真实多步任务与审计逐项；Win10、真实 4K/DPR3、真实双屏/拔屏、中文 IME、真实桌面 >10 分钟长时 soak；flash 拆件/动作/8 表情专属美术的 G3 主人点头；S6/S7 主循环自愿 `home_inner_state` 逐项观察。已核对真实的 DSH 0.3.0-rc.2 重启加载、路由鉴权、CUA 开关与菜单/租约、桌宠大小/拖动（最终版本）。

## 1.27.0（未发布 · 主人已明确通过、收口；本地 annotated tag v1.27.0 已打（仅本地，未 push/未发布），2026-12-15）

> **P70「中国风夏装 + 混合后端 + 水彩鲸」（S1–S14；修复轮 fix6–fix9 完成、主人已明确通过，2026-12-15；未发布、未 push；本地 annotated tag `v1.27.0` 已打，仅本地）**：
> 新形象 `genzai-v4` 用主人原创立绘：PSD2Live 3.11.0 自动绑定出 22 条 clip，同一套绑定同时导出帧包与标准 Live2D；
> 桌宠新增**混合后端**（Live2D 实时待机/视线/转头/表情/口型 + 帧包离散动作/兜底），旧 P68 形象、Q 版与 aboutme 都能切回；
> 隐藏形态换成主人画的水彩小鲸鱼；补齐运行中失败自动回退、诊断、隐藏停帧与 10 分钟隔离 soak。
> **S8 当时未重启 DSH，真实宿主仍是旧进程形状**；主人按 `_work/P70/RESTART.md` 完整重启后按 `_work/P70/ACCEPT.md` 验收；
> 第一版验收后发现 4 个观感问题，修复轮 fix6–fix9 完成（见下），2026-12-15 主人重启验收 fix9 并说「收口」。
> 主人 2026-12-15 已明确说「通过」；本地 annotated tag `v1.27.0` 已打（仅本地，未 push、未发布）。版本/门禁条数/断言数/文档篇数只看 `docs/PROJECT-STATE.md`；
> 过程与证据在 `_work/P70/`（`STATUS.md`、`s2/R3.md`、`s3/S3-HANDOFF.md`、`s4/R1.md`、`s5/R3.md`、`s7/R3.md`、
> `s8/QA-REPORT.md`、`s10/R1–R4.md`、`s12/R1–R3.md`、`s13/R1.md`、`ACCEPT.md`、`RESTART.md`）。
> 生图额度：第一版 **0 次**，修复轮两张嘴补丁用 **2 次**（15 次里，剩 13 次）。

> **新形象与混合后端（S2–S5）**：**现象**是旧形象只有帧包一套、Live2D 只能单后端，自动绑定的 `Idle` motion group
> 混进了所有循环 clip（现有引擎对组内多条随机选，不能当待机），页面也看不到/切不了已装皮肤。**修法**：7 张源图 →
> See-through 本地拆层 → 脚本修补成 26 层定稿 PSD（5,174,457 B，`v4-final.psd`）→ PSD2Live 3.11.0 自动绑定（31 网格/
> 40 变形器/101 参数/36 物理/22 条 clip）；`s3_fix_model3.py` 把 `Idle` 只留 `actIdle`（确定性单条）、每条 clip 独立 group、
> 7 个 ASCII 表情；帧包 22 条 640×720@24fps VP9+alpha（7,422,628 B，脚底 330/高 323）；新增
> `pet-app/src/renderer/engine/hybrid-engine.js`（帧层 + Live2D 实时层、短淡入淡出、播完回确定性 Idle、按需加载/释放帧层、
> 对齐 `scale=1.13,x=0,y=0`、实测脚底/高度差 0）；`pet-config` 增加 `backend=hybrid`、`hybrid` 配置与逐项表情路由
> （`thinking`/`think` → 帧包 `expr-thinking`；`shocked→surprised`、`blush→shy`）；`effectiveBackend` 只对 `genzai-v4` 链生效，
> 旧皮肤缺皮肤时的旧规则保留；运行期安装 `data/pet/{packs,models,skins}/genzai-v4/`，本机 `settings.json` 只改
> `skin.id=genzai-v4`、`skin.backend=hybrid`（代码默认不硬编码新皮肤）。页面「技能 → 桌宠 → 形象与动作」加已装皮肤下拉、
> 混合选项、预览、运行诊断；回退链 `genzai-v4(hybrid→frame→live2d) → genzai-whale(frame) → aboutme → mesh/占位`，
> 回退不改写设置、不白屏。**已知边界**：手臂/铁盆只保守微摆、legwear 单层、中国结随身体、方向只转头、moc3 导出 91 losses、
> 未在 Cubism Editor 验证。

> **隐藏形态水彩鲸（S6）**：**现象**是隐藏只有旧矢量鲸。**修法**：主人 C880 白底图经四边连通近白背景清理 + 去白边 +
> 预乘 LANCZOS 生成透明 `whale.png`/`whale-blink.png`/`whale.json`（运行期 `data/pet/whale/`，不进 git）；`whale-renderer.js`
> 加图片路径（呼吸/摆尾/眨眼/点击压扁回弹/掩膜回传），旧矢量鲸代码保留；`pet-asset://whale/` 白名单映射；`style.txt=vector`
> 或缺图自动回退旧矢量鲸；视觉盒/菜单锚点/命中/位置记忆几何不变。

> **稳定底线与内存（S7）**：**现象**是运行中坏 clip/渲染失败会卡住且无诊断；隐藏后渲染仍约 28fps；4096 贴图让 10 分钟可见峰值
> 达 641.6MB（隐藏 1146.6MB）。**修法**：新增 `renderer/runtime-fallback.js`（失败归一/脱敏/限频/熔断/环形缓冲/看门狗）+
> 窄接口 `pet:runtime-failure`/`pet:runtime-fallback`，状态机：one-shot→回待机、循环动作→回 Live2D 待机、再失败→旧 P68→
> aboutme→mesh；主进程诊断白名单透传、页面常显 ≤80 字 + 问号详情；主进程 hide/show 显式 `setFramePaused(true/false)`；
> 帧引擎 `opts.paused` 初始暂停/暂停释放视频、混合帧层默认暂停按需加载、变体预取加代次防竞态；运行期只把三张 4096 贴图副本
> 降为 `texture_00` 2048、`texture_01/02` 256（S3 原件与运行期 4096 备份保留；脚本
> `assets/pet-character/v4/tools/downscale-textures.py`）；hit 重标 `tail → head → feet → body`（`apply-hit-relabel.mjs`）。
> 实测 10 分钟可见峰值 **397.7MB**、隐藏 **301.9MB**（隔离临时数据 + 真实运行期素材；可见距 400 仅 2.3MB；1 分钟短测曾 411.1MB）。

> **S8 总验收前修复**：混合皮肤（异步 Live2D 启动）下隐藏态重启会被晚到的人形后端起回（`state.form=whale` 但 renderer
> backend=hybrid、掩膜丢失、空窗）→ `did-finish-load` 先发 `pet:form` 再发 `pet:config`，`character.js` 在 await 后以鲸鱼为准
> （`03017eeb`）；鲸鱼 smoke 全屏自检偶发被 1 秒前景 fixture 轮询覆盖 → 自检期间暂停轮询后恢复（`3500b5c6`，仅 harness）。

> **素材、文档与收口（S9）**：`assets/pet-character/v4/` 归档 7 张源图 + 定稿 PSD + S2/S3/S4 脚本 + 水彩鲸脚本 + 贴图/hit 脚本 +
> `NOTES.md`（36 文件 / 18,975,020 B，约 18.1 MiB）；更新 `docs/PET.md` §17、`docs/PET-ASSETS.md`、`docs/COMPATIBILITY.md`、
> `docs/FILE-MAP.md`、`docs/ROUNDS.md`、`docs/SESSION-BRIEF.md`、`docs/CONTEXT-MAP.md`、`docs/ACCEPTANCE.md`、`docs/VERSIONS.md`；
> 新增 4 篇 `docs/cases/2026-12-15-p70-*.md`；版本 bump 1.27.0；`scripts/tests.manifest.json`、`docs/PROJECT-STATE.md`、
> `release/install-manifest.json` 重生成；验收包 `_work/P70/ACCEPT.md`、`RESTART.md`、`STATUS.md`。
> **不进 git**：帧序列（1419 帧/388.7MB）、标准 Live2D 导出（43 文件/3,582,887 B）、`.psd2live` 工程、所有运行期素材
> （`git ls-files data/pet` 保持 0）；See-through 与 PSD2Live 工具不进仓库/发布包。

> **修复轮（S10–S14，fix6–fix9，2026-12-15）**：主人重启第一版后反馈：①眼睛有时斗鸡眼；②嘴巴看不清/像没嘴；
> ③尾巴、呆毛没有单独摆动；④盆和手前后关系不对（只有拇指应在盆上）；随后又反馈 Live2D 待机时脖子层序偶尔不对。
> **根因**：①/③ 是 PSD2Live 3.11.0 moc3 导出丢了共享变形器/长 ID 链（91 losses 中 84 条 structure dropped），
> 帧包走内部 rig 所以正常、Live2D 层丢变形器；②源图嘴只有约 23×15px 淡线、没有口腔；④是绘制顺序 + 单手臂 mesh 的层次矛盾；
> 脖子是 fix8 用 `rig_edit_structure static` 改的 neck draw order 只进 project、**moc3 里 neck 仍是 60**（被 topwear 70 盖住）。
> **修法**：长 ID 改短 + materialized（losses **91→7**）；fix6 导入 2 张嘴补丁（`ParamMouthOpenY` 切换；生图额度用 2 次）、
> 中国结 `ParamRibbonSway` 独立轻摆、尾/呆毛显式拟周期曲线（约 1.5×，22 条全覆盖）；fix7 只把呆毛幅度再 ×1.35（`ahoge2` 到 0.98 上限）；
> fix8 合入主人最终 28 层 PSD：删旧 711px 拇指层、`handwear-r` 恢复完整手（其余指节回盆后）、新拇指层 `handwear-r-thumb-v2`
> （draw 95）、领口 `topwear-thumb-v2`（draw 76）、`handwear-l` 换 249px 细节，neck 75/topwear 70/bottomwear 60/中国结 80；
> fix9 仅对 `mesh:ArtMeshNeck` 用显式 `layer_draw_order 75` 重导 moc3。最终：moc3 1,941,376 B（sha `d7931aaa…`）、losses 7、
> params 102、drawables 35、physics 32/41、30 单条组、Idle→actIdle、7 ASCII 表情、22 motions×8 曲线；帧 `frames-fix8` 未重烘。
> 运行期最终只替换了 `data/pet/models/genzai-v4/v4-final.moc3`，帧包仍 fix8、贴图 2048/256/256；隔离快验 hybrid 18/18、
> `smoke --v4` exit 0；主人重启桌宠（PID 38616）后生效并明确说「通过」。**最终内存（S12 R3，fix9 + fix8 pack）**：
> 可见 10min **344.0MB <400**（t=0，GPU 176.8；30s 后 297.6，稳态 292.2–313.9 avg 301.2，末 293.9；CPU 1.2%/1.43%；fps 30.1；无 error）；
> 隐藏 10min **仅 t=0 启动瞬峰 420.9MB >400**（GPU 247.1；30s 后 351.0，稳态 346.1–361.8 avg 356.1，末 361.6；CPU 0.8%/1.06%；fps 0；
> 21/21 hidden、hiddenRestored=true；无 error），按 A 接受为已知限制；**30s 后稳态均 <400，不宣称“全时段≤400”**。
> 修复后关键回归 **17/17 exit 0**、脚本测试 **32/32 exit 0**；测试 Electron 残留 0、运行期 69 文件未变。修复轮 S12 fix8 对照：2min 363.8MB；
> 可见 10min 两次 t=0 峰 404.8/442.7MB（30s 后 338–353MB）；S11 隐藏首轮 t=0 409.2MB、重跑 392.4MB。
> **内存 A 决策**：主人 2026-12-15 接受 t=0 启动瞬峰为已知限制，不做延迟 Live2D 启动加载优化。**资产**：仓库 `assets/pet-character/v4/` 更新为主人 28 层 `v4-final.psd`，新增 32 层
> `v4-final-rig.psd` 与 `fix/`（fix6–fix9 最小脚本、主人四层源 PNG、2 张嘴补丁、S12 校验脚本；86 文件 / 18,600,069 B）；
> 两份 PSD 均**不能重新 generate rig**。新增 case `2026-12-15-p70-fix6-fix8-visual.md`、`2026-12-15-p70-fix9-neck-draworder.md`。

- **兼容（1.26.1 → 1.27.0）**：无数据迁移；旧 P68 `genzai-whale`、Q 版 `ds-whale-girl`、aboutme 帧包、旧设置字段全部保留；
  `skin.backend` 新值 `hybrid`（旧 `auto/frame/live2d` 语义不变）；工具代际仍 9（无新工具）；DSH 基线仍 `0.2.2-rc.5` 未升级；
  新皮肤/模型/帧包/鲸鱼是**运行期素材**，缺省自动回退旧皮肤；换皮肤/换包需重启桌宠，宿主/路由/前端改动需**完整重启 DSH**。
- **未验 / 已知限制（不写通过）**：真实宿主 `/pet/status` 新形状、页面真实运行态/皮肤下拉/预览、真实桌面出形象与位置记忆、
  隐藏鲸鱼重启记忆、真机 100/150/175/200% DPI 目检、真实桌面 10 分钟长驻（soak 是隔离数据）、真实 4K/DPR3、
  Win10/真实双屏/中文 IME、Cubism Editor 与 PSD2Live 内部完全等价、1 小时待机（可选加测）在 S9 收口时为未验；
  修复轮后主人重启验收 fix9 并明确说「通过」，但以上未逐项书面确认的仍按未验记录。修复轮已知限制：嘴补丁 0.06–0.10 过渡、
  exp3 `MouthOpenY` 被引擎 `pose.mouth` 覆盖、`BodyLean/Proportion` 未使用、`ahoge2` 到 0.98 上限、领口随身体不随头、
  thumb-v2 与 handwear-r 原拇指同位重叠、内存 t=0 启动瞬峰（A 决策接受；S12 R3 可见 344.0MB <400，隐藏仅 t=0 420.9MB >400、
  30s 后稳态 346.1–361.8MB <400，不宣称全时段≤400）。

## 1.26.1（未发布，2026-12-14）

> **P69「D4 修复轮」（S1–S8，未发布、未 push；本地 tag v1.26.1 已打）**：依据 D4 体检账逐条复核后修掉真 bug、
> 删掉死代码、把用户能看到的颜色/文案/确认弹窗收口，并做了一轮桌宠内部收敛；不加新功能、不改信息架构、
> 不动 `data/`。版本/门禁条数/断言数/文档篇数只看 `docs/PROJECT-STATE.md`；过程与证据在
> `_work/P69/`（`STATUS.md`、`R1.md`…`R22.md`、`FIX-LEDGER.md`、`ui/`）；主人验收包
> `_work/P69/ACCEPT.md`、重启说明 `_work/P69/RESTART.md`。
>
> **宿主与桥接（真 bug / 死代码 / 群消息 feed 接回）**：**现象**是概览页点「重置主循环」直接报错、
> 调度器里的中止信号永不生效、更新下载失败会留下半截文件、QQ→B站 记忆一直是空的。**修法**：
> 主机 `resetMain` 裸调未注入的 `status()` 改走 `ctx.fns.status()`（补模块级+路由级门禁）；
> supervisor 十个域的导入头与 `ctx` 解构按域裁剪，撤回仅本模块使用的 `*Unscoped` 登记，重复常量/函数/
> 误导命名收敛（`WORK_OPEN_STATES`、`localDay`、`activeCommandsNow`）；scheduler 六处死 `AbortController`
> 改真超时中止、回复拉取补日志兜底；updates 超限/读错/超时/请求错路径统一销毁流并清半截文件；
> memory-card/scheduler/mcp-snowluma-safe 的死导出与退役闸门删除；`mcp-snowluma-safe` 的
> `home_pet`/`home_eye` host 解析统一抛带 code/hint 的错误；`appendPublicFeed()` 在 P55 入站重构后
> 失去全部调用者，读侧却仍活着——判定群消息入口还在，就在 inbound 记忆 inbox 同一处接回（只群聊、
> 保留脱敏、私信不进），补断言与 case。另删 `bridge.js` 未用导入并修正配置路径头注释。
>
> **桌宠服务与手机端**：**现象**是安静/专注切了页面仍显示旧状态、云端失败后的降级回复下一轮就不记得、
> 桌面文件改过一次再也不「偷看」、pet 工具遇挂起无限等、手机角色页缺值画满格红条、手机回前台遇
> 「设备被移除」静默放行。**修法**：`/state` 快照改为相位/mood/quiet/allowed/hints 任一变化即推且一轮
> 只取一次；降级回复补 `rememberCurrent`；文件观察去重键带内容签名 + 24h/500 条封顶；pet 工具 fetch
> 加 15s 超时与 code/hint；额度检查异常改为拦截并记日志；语音内存 Map 删除、按 hash 读盘（磁盘 wav
> 原有上限保留）；`chat.proactive` 等退役接口删除；超限按 Content-Length / 413 / code 分流；vision 改
> 普通 async；手机情感条缺值不填充不染色、不谎报 aria-valuenow；回前台鉴权失败走未验证横幅；
> 手机网关 gzip/普通分支读流出错时销毁上游；`pet-menu` 过期排期注释改「后续版本」。
>
> **桌宠壳（`pet-app`）**：**现象**是 `pet:bubble-show` 通道主进程无 handler、命中盒公式五份各写一遍、
> 系统「减少动画」只停住帧包、退出后定时器还挂着、烘焙清单写到一半断电会留坏 JSON。**修法**：删除
> 死气泡通道与本地气泡统计，保留主进程 `/state → showStatusBubble` 唯一状态气泡通路；新增
> `renderer/hitbox.js` 收敛五处命中判定并补门禁；系统「减少动画」三层生效——帧包停帧 / Live2D
> `model.update(0)` 冻结动作与物理 / 行为层关闭游走、凑近、爬窗但保留回地面，主进程读取系统偏好且
> 渲染页 `matchMedia change` 运行中实时同步（含小鲸鱼与网格后端）；退出统一清理八个定时器；烘焙清单
> 改 tmp+rename 原子写、孤儿 webm 按 manifest 清理；气泡/菜单 CSS 硬编码色收进 `--gz-*` token，小鲸鱼
> 画布调色板读 token；OCR 摘要脱敏与位图同源 mask；前景最小尺寸复用 `ground.js` 常量；`clamp` 前
> 边界判断保留原语义。
>
> **前端状态色 / 确认弹窗 / 文案**：**现象**是未连接、未启动、关闭、从没起来都被画成黄/红，真正需要
> 处理的待审和故障反而不显眼；多处危险操作一键执行或弹系统原生框。**修法**：概览/QQ/B站/SnowLuma/
> 看护横幅/工作/画画/同类账号统一走 `normalizeStatusTone`——`unknown / 未连接 / 未启动 / 关闭` 中性灰，
> 黄只给「需要你处理」、红只给真风险；B站待审读取失败显示错误态并可刷新（不再落空态）；QQ 手动直发
> 文件、B站换号、扩展启用、清除 key、清理截图等补站内二次确认（动作词确认键 + `danger`）；概览/进程/
> 角色/记忆/人格/扩展/离开脏页等原生 `confirm` 全部迁 `askConfirm`；帮助句统一「底部保存条保存」；
> 已下架 miniapp 不再可选，旧配置值在参数中心仍可读；内部轮次号与源码路径从常显文案移除（细节进
> 问号），05-schema 的长说明收进 `HoverHint`。
>
> **工作 / 桌宠 / 参数 / 能力页**：**现象**是参数中心「桌宠（技巧页底部）」入口点不开、桌宠页常显
> 124–157 字小字、工具页外露 `src/tool-scope.js`、能力页外露内部工具 id/脚本名/CLI、空更新日志永远
> 「读取中…」、CLAP 权重写成 1.86GB。**修法**：桌宠入口改指独立 tab 并同步文案；桌宠页五处说明压到
> ≤80 字、细节进问号，去 P67/P69 代号；工具页常显改「权限名单」；能力目录真源改内部 id/CLI 后重新
> 生成页面；高光片源说明改成「只剪本地片 → 放视频目录 → 片库扫描」；CLAP 权重按
> `tools/lib/video/models.mjs` 改「原生约 586MB，旧版兜底 1.86GB」；更新日志区分加载中/已加载空列表；
> 画画「加入对比」只对图片显示；工作/画画/手机等空态补下一步与时机；多页内联 px/字号/行高改 token。
>
> **仓库卫生**：9 个无引用/手工入口脚本 `git mv` 到 `scripts/legacy/`（不删，npm script 与文档指针
> 同步）；`.gitignore` 显式补 `hs_err_pid*.log`、`replay_pid*.log`、`debug.log`；项目根 JVM/搜狗日志与
> 空 `plugins/state` 移至 `_work/trash-2026-12-14/`（保留相对路径，未不可逆删除）；工作区 `_work` 根
> 散文件归档到 `_work/archive-2026-12-14/root-junk/`；工作区空 `dsh-agent` 骨架移走。遥测日志核实为
> 本项目写入且已有 8MB/保留一份轮转（D4 此条为误报，不改）。
>
> **版本与验收**：版本 bump 为 **1.26.1**（根/插件 `package.json`、README、测试清单、PROJECT-STATE、
> 安装清单同步重生成）；全量门禁、`install.mjs --check`、`release-manifest.mjs --verify-ref HEAD`
> 0 问题、`test-pwsh-safety`、UI 四件均通过。**未发布、未 push；本地 annotated tag `v1.26.1` 已打**——
> 主人 2026-12-15 按 `RESTART.md` 完整重启后验收基本通过（遗留项见 `_work/P69/ACCEPT.md` §三）。
>
> **未验（不写通过）**：宿主/插件/前端 bundle/桥接 feed/pet-app 菜单都要**完整重启 DSH**（feed 需重启
> 桥接、桌宠重启后才加载新菜单文案）才生效；手机「设备被移除走重登」真机待验收；画画/QQ 运行态按
> 主人选择本轮不查；工作区空父目录、搜狗 `debug.log` 源头、`ui-themes.mjs` 缺页等记在
> `FIX-LEDGER.md`「本轮观察」。
> 回滚：按阶段 `git revert`（S1–S7 各自成组、附门禁）；无数据迁移，不动 `data/pet/settings.json`/
> `state.json` 也可回退；版本与清单提交可单独 revert。

## 1.26.0（未发布，2026-12-14）

> **P68「原创形象 + 白底漫画气泡」（未发布、未 push、未打 tag）**。方向来自主人 2026-12-13 的原话：
> 「对话气泡没有随字的多少变化大小，一直都很大，和角色的位置关系不自然」「把气泡框的『她说』『X』『继续说』
> 默认去除，改为点击一次直接按反应说下一句话，但不频繁刷新」。版本/门禁条数/行数只看
> `docs/PROJECT-STATE.md`；证据在 `_work/P68/`（`STATUS.md`、`R1.md`…`R19*.md`、`ui/`）。
>
> **气泡（S1/B1/B2/B3）**：**现象**是桌宠周围一圈「方形灰边/雾状边」、气泡固定 432×292 不随字变、
> 停在原地不跟她走、还顶着「她说 / X / 继续说」的外壳。**修法**：先取证排掉角色窗与 DWM
> （四边 alpha=0、无边框/无投影），真凶是气泡窗的深色重投影被窗口边界**硬裁**（四边 alpha 19–98）——
> 改成「窗口 = 卡片 + 四边 32px 投影余量」、投影收进 32px、7 张截图逐张四边 alpha=0 断言；
> 气泡尺寸改成 renderer 量真实 DOM → IPC 上报 → main clamp 落窗（输入/短回复/长回复/状态各自成立，
> ≤4px 防抖），位置从「她右侧」改成**头顶上方、以头中心对齐**，放不下翻侧边，尾巴按
> `clamp(头中心−卡片边, 28, 边长−28)` 指她的头；去掉 reply/status 的标题栏/×/「继续说」（DOM 留着可回退），
> 点她=推进下一句（1.2s 冷却、每分钟 12 次、同一句 10 分钟不重复，超出静默），回复按字数 8–20s 自动收、
> 悬停暂停；她走/被拖/跨屏时按 33ms 节拍跟随、<2px 抖动不动窗；字号放大到漫画尺度（正文 15px/1.5 等），
> 单行回复的下限从 220×96 收到 220×60（一句话变扁胶囊，不再是上下留白的大卡）。
>
> **右键双击开关菜单（S2/R3）**：**现象**是右键双击只能开、关不掉，点在菜单上第二下到不了角色窗。
> 改成三层各一处：`menu-core.js` 纯逻辑 `menuTogglePlan`（没开=开；图标环=关；设置页=先回环；300ms 防手抖）
> + 菜单窗自己的右键双击关闭（400ms/<6px、只在图标环）+ 角色窗在菜单开着时只放右键进来。Esc/点空白/
> 5 秒自动收/`Ctrl+单击`/旧 `activation=double` 全部保留。
>
> **隐藏 = 原地小鲸鱼（S2/R4–R5）**：**现象**是点「隐藏」鲸鱼跳到屏幕右下、再点一次直接消失。
> 改成**原地 toggle**：落点取当前内容区并夹回可见区，位置写 `state.json`；新 `whale` 渲染后端
> （canvas2d 纯矢量：月牙肚皮/胸鳍/前宽后收/深蓝细描边/呼吸摆尾/4–6s 眨眼，零素材文件），
> 同一窗口换形态、同 300×340 画布，掩膜按鲸鱼剪影回传（覆盖率 3.78%）；双击变回人形、托盘「显示桌宠」回人形；
> 气泡/菜单锚点改走 `visualCharacterRect()` 贴鲸鱼包围盒。
>
> **可爱化（S3/R6–R8）**：菜单/设置面板/弹层从深色换成与气泡同一套 `--gz-*` token（新增
> `theme-tokens.css` 唯一来源，`bubble.css` 只删重复 `:root`）；设置面板四边内缩 16px、投影最远 13px，
> 9 个图标 1.5px 圆头重绘，滚动条 7px；灰入口改「电脑权限（P69）」并同步电脑权限状态；「隐藏」在菜单里
> 原地 toggle。桌宠页只换皮不改信息架构（仍 6 块、0 个 `height:100%`、`scrollbar-gutter:stable`、顶栏 57px）。
>
> **形象链（S4/S5/S6）**：**现象**是旧 aboutme 包只有 7 个动作、没脚、耳朵是第三方立绘。
> 修法是一条可复现的管线：源图 → See-through 自动拆层（补 `footwear-l/r`、尾鳍并回 `tail`、清 mouth/
> bottomwear/neck 鬼影；鳍耳只抓到尖端）→ PSD2Live 自动绑定（耳朵父级改到「双耳」修 ±30° 脱开、
> 嘴贴图重绘成深色口腔三态、22 条 clip：10 动作 + 5 方向 + 6 表情 + 1 口型，1419 帧 640×720 RGBA 24fps）
> → 新增 `bake-frames.mjs`（零依赖，RGBA PNG 序列 → VP9+yuva420p WebM + 可过 `validateManifest` 的 manifest，
> libvpx 解首帧实测 alpha、同输入字节一致、源指纹幂等 skip、`--check` 不写盘、`--crf`、源帧中途被改判
> `PET_BAKE_SOURCE_CHANGED`）+ `test-pet-bake` 门禁。演练烘焙整包约 6.5MB、单条最大约 552KiB、
> VP9 alpha 无黑白边（首帧合成差 MAE <0.5/255）；脚底按 idle 首帧 alpha 实测写进 manifest（333，`--check` 复算差 0px）。
> 帧包不进 git（`git ls-files data/pet` = 0），原始素材/绑定脚本进 `assets/pet-character/`（约 8.4MiB）。
>
> **手机端（M1/M2）**：**现象**是①切后台回来断连、要退出 App 重进；②每条消息底部弹「她在等」浮层；
> ③首页私聊/群聊头像大小不一、换头像直接存原图；④角色页情绪/情感是两行数字。修法：①新增纯函数
> `resumePlan`（reuse/probe/reconnect-now/re-auth/relogin 五分支，心跳 4s/后台 20s 阈值）+ `connect()`
> 15s 看门狗，visible/pageshow/online/focus 统一走恢复；②状态并进私聊顶栏、删底部浮层（回执字段保留）；
> ③群卡头像 40→48px 与私聊统一，换头像改 canvas 圆形裁剪、恒出 256×256 WebP、不存原图不上传（EXIF 方向、
> 拖动平移、滑块+双指缩放、取消静默）；④情绪 0–1000 单向、情感 −10~+10 双向、7px 圆角条、值夹在刻度内。
>
> **门禁**：新增/扩了 `test-pet-bubble`、`test-pet-bubble-fit`、`test-pet-bubble-follow`、`test-pet-edge-alpha`、
> `test-pet-bake`、`test-mobile-resume`、`test-mobile-avatar-crop` 等，manifest 由 `gen-test-manifest` 重算
> （**条数见 `docs/PROJECT-STATE.md`**，本文件不写具体数字）；代码/文档/`data/pet` 边界的检查同前。
>
> **未验（不写通过）**：群头像裁剪未做（只做了主人头像）；中文 IME 真机、Win10、真实双屏/拔屏未验；
> `PSD2Live motion_put` 每 3–4 次崩的规律只能绕过（重启 + `project_open` 续跑），不是修复；
> 鳍耳只有尖端、手臂不可见（T 姿几何冲突）、尾巴/裤脚白边未清——都写进 `docs/PET.md` §16.8。
> 回滚：按阶段 `git revert`；`skin.id`/`skin.backend` 改回、删/改名新皮肤目录即回 aboutme，不清 `data/pet/chat`。

## 1.25.0（未发布，2026-12-13）

> **P67「桌宠完整版（住在桌面上的活物）」S1–S7 收口（未发布、未 push、未打 tag）**：
> 主人 2026-12-13 拍板的价值主张是「有脚、会走、会看鼠标、点法有讲究、定时知道你在干什么、能被主循环指挥」；
> 电脑权限（S6）**deferred to P68**，菜单第 9 个灰入口保留并改写「电脑权限（P68）」，不注册 `home_computer`、
> 不读全局鼠标键盘。版本 bump 1.25.0 由 S7 完成；本地 annotated tag 等 R29 主人验收全过后由 lead 再打。
> 数字只看 `docs/PROJECT-STATE.md`；证据 `_work/P67/R1.md`…`R28.md`、`ui/`、`STATUS.md`。
>
> **S1 地面与移动（R1–R4）**：她站在 Windows 底部任务栏上沿（自动隐藏时踩屏幕底边），脚底按帧包
> manifest / alpha 掩膜量测；会沿地面自己走（10–20 分钟、80px/s、先慢后快再慢），空闲时可凑近停住的鼠标，
> 只爬当前前台窗口上沿；全屏/锁屏/专注/拖拽/菜单互锁打断后回地面。新增纯逻辑
> `pet-app/src/ground.js`/`behavior.js` + `test-pet-ground`/`test-pet-behavior`；修 175% DPI 下
> `setPosition` 每次 +1px 的旧「越拖越大/闪」根因（改 `setBounds` 显式带尺寸 + 尺寸护栏）。
>
> **S2 触摸与反应（R5–R9）**：主进程 ~30ms 光标采样经 `pet:cursor` 推给 renderer，眼睛/头/身体按距离转向
> （gaze 520px / turn 260px / startle 快速划过 / approach 停 3 秒），全屏也有反馈；手势状态机
> `pet-app/src/renderer/gesture.js`：头/脸=摸头、身体=戳、尾巴=拽、脚=挠痒，左键双击=反应，**右键连点两下**
> 开菜单，右键单击在授权时=撤销（P68），长按/连点/滚轮各有反应；菜单仍 8 图标 + 第 9 灰入口；
> 新增 `test-pet-cursor`/`test-pet-gesture`，settings v2 迁移 `menu.activation=right-double`。
>
> **S3 眼睛与桌面（R10–R13）**：她心里每 15 分钟有一份桌面摘要（应用名/标题/时间/全屏/专注/锁屏；
> 只存内存与状态，不截图不落盘）；主循环新工具 `home_eye`（只给 main，代际 9）：`summary` 1–3 行、
> `shot` 才截当前屏 → 本机打码 → `pet-vision` 图片块，模型不支持退 OCR 文字，都不行 `PET_EYE_NO_VISION`；
> 限额 summary 30/h、shot 6/h、视觉 1/30s；审计只事件、不含标题/OCR/图片；原图不出 Electron、默认不留。
> 修前台首包丢包导致 `last` 永远空、`TEMP` 被 ACL 拒绝、`pet-vision` 裸调 `llm.stream` 丢 this 三个真机问题。
>
> **S4 主循环与自主（R14–R17）**：`home_pet` 扩到 14 个动作（say/act/quiet/look + come/back/stand/hide/show/
> follow/pose/expression/selfie/status），移动类 30 秒冷却、不占 say 额度，working/全屏/专注互锁；
> 状态气泡（thinking/tool/waiting/done/failed，可关）；自主时间感/桌面感/久坐提醒默认保守
> （≥20 分钟、≤3 次/小时，安静/全屏/专注/工作闭嘴）；`pet-api` 新增 move/pose/expression/selfie/status/
> selfie/shot，`main.js` 指令执行与回执；`test-pet-mind` 101 项。
>
> **S5 形象与动作（R18–R20）**：接入 A8Chann Q 版 DS鲸鱼娘（CC BY-NC-SA 4.0，非商用，只在运行期
> `data/pet/models/ds-whale-girl/`，不进 git/发布包）；皮肤包 schema 2（`skin.json`：帧包/Live2D 双后端、
> 语义动作/表情映射、ground/hit/transition/fallback），`/pet/skin` 状态/切换/预览/回退，页面「形象与动作」卡；
> 默认 `auto`=aboutme 站姿帧包，A8 桌前 Live2D 显式可选；运行中 `live2d→frame→live2d→frame` 脚底 251↔298、
> 每步有角色无白屏；**不深修模型**（透明缝/闭眼/骨骼/超分/重绑都不做），不烘帧包（模型无 walk、MediaRecorder 不吃 alpha）。
>
> **S6 电脑权限（R21–R25）：deferred to P68**。主人已去忙；需要现场菜单授权 + 真实鼠标键盘测试，不偷偷做、
> 不做半成品：菜单灰入口只说明（文案已改 P68），不注册工具、不读全局鼠标/键盘、不开放点击；P68 按
> `_work/plans/P67-PLAN.md` §4.7 的安全表继续。
>
> **S7 收口与验收（R26–R28）**：隐藏/离屏 10 分钟 soak（全进程内存、CPU、无 leak、无第二只、无持续闪；
> 数字实测见 `_work/P67/R26.md`）；DPI 100/150/200 离屏 smoke（本机真机 175%）+ 单屏/多屏 fixture +
> 自动隐藏/全屏/锁屏/reduced-motion/托盘/隐藏/退出；页面 1440/1100/760 浅深截图 0 横向溢出；默认帧包 +
> A8 可选/回退复跑；设置恢复 `scale=0.9`、`autoStart=true`（先备份）。文档：`docs/PET.md` §15、
> `SESSION-BRIEF`/`ROUNDS`/`CONTEXT-MAP`/`COMPATIBILITY`/`CAPABILITY-MAP`/`FILE-MAP`/`PET-ASSETS`/`THIRD-PARTY`、
> P67 cases（S1–S5 各一篇）；全量门禁、`test-pwsh-safety`、`install --check`、清单 `--verify-ref HEAD`、
> `test-release-privacy`、UI 八件、`gen-project-state`/`test-gate-manifest`/`test-assert-baseline`/doc 全过；
> `git ls-files data/pet`=0。最终一次 DSH 重启 + 主人 R29 验收见 `_work/P67/RESTART.md`、`ACCEPT.md`。
>
> **未验（不写通过）**：Win10 未真机（本机 Win11）；多屏只有 fixture 纯逻辑（本机单屏）；A8 切皮肤/
> `home_eye shot` 图片模式/主循环实调 `home_pet`/代际 9 归档等**最后一次 DSH 重启**后的真机项；S6 全部。
> 回滚：按阶段 `git revert`；`data/pet/settings.json` 的 `scale`/`skin.backend`/`eyes` 等改回即可，
> 不删 `data/pet/chat`；非商用素材删/改名即回退。

## 1.24.6（未发布，2026-12-12）

> **P66-S7（收口与验收，未发布）**：桌宠页面收口——1440/1100/窄屏三档、状态卡同宽同高、形象/说话两卡两列
> 对称、许可说明整行、首启检查（缺 Electron/帧包/未运行时说人话，不静默下载）、11–13px 字号、浅色对比度
> ≥5.43:1 / 深色 ≥9.25:1、无横向溢出；`ui-page-budget` 支持 `--pages pet` 和整页长图。
> 桌宠运行时温和省内存：气泡/菜单/扳手窗改为**第一次用时创建**、壳内 90 秒未用回收（启动只留角色窗）；
> 动作播放时暂停 idle、回待机 5 秒后释放动作 video、dispose 释放掩膜 canvas；`prefers-reduced-motion`
> 时逐帧后端停帧；关掉 spellcheck。5 分钟 hidden soak 全进程 338.6MB → **256.9MB**（仍略高于 250 口径，
> 主进程私有 72.2MB；记录不硬砍 GPU/透明窗）。多屏位置抽成纯逻辑 `window-geometry.js` + `test-pet-geometry`；
> DPI 100/150/200、菜单 6 图、7 动作 smoke 复跑。文档：`docs/PET.md` 重写、`PET-ASSETS`/`THIRD-PARTY`
> （so1lab 行为参考/pixi/Core 可选/psd2live 仅评估）、FILE-MAP/CAPABILITY/COMPATIBILITY、4 篇 cases、
> `CHANGELOG` 本条；全量门禁与回滚见 `_work/P66/R23–R26.md`。未 bump/未发布/未 push；DSH 未重启，
> 真机 PID 5432 未动；早上按 `_work/P66/RESTART.md` 打勾。
>
> **P66-S6（连上主循环）**：新增 `lib/pet-state.js` 状态聚合（9 相位/安静/全屏/专注/闸门失败/回合完成），
> 宿主 `pet-brain` 每 2 秒推 `/pet-api/state`，桌宠按真状态行动作/说话；`lib/pet-lines.js` 台词模板
> （角色口吻、≤60 字、seed/30 秒不重复）+ `data/pet/lines.json`；`home_pet`（只给主循环，
> `say|act|quiet|look`，6 次/小时，安静/专注/工作/全屏拒绝，审计只 `{at,action,result}`）；
> 主动开口（≥20 分钟/≤3 次每小时，默认关）；新文件观察（默认关、只文件名/大小/时间、防抖 2s、
> 同一文件一次、`phase=peek`）；聊天失败 → 本地 qwen（可选）→ 模板。提示词/工具面已更新
> （`TOOL_GENERATION=8`）；验证 `test-pet-state`/`test-pet-lines`/`test-pet-desktop-file`/
> `test-route-pet`/`test-pet-api`/`test-mcp-tool-naming`/fast audit；证据 `_work/P66/R19–R22.md`。
> 真机 PID 5432 未杀/未重启；`home_pet`/提示词/页面需 DSH 重启生效，早上由 lead 重启。
>
> **P66-S5（功能键与说话）**：双击她（400ms/位移<6px）→ 头边扳手 → 8 个纯图标圆钮
> （设置/相机/看屏/说话/换装/专注/隐藏/退出；鼠标权限第 9 个灰入口只说明）；Ctrl+单击 / `Ctrl+Alt+M`
> 直接开，Esc/点空白/5s 收，菜单窗 `focusable:false` 不抢焦点。设置面板只经宿主原子写
> `data/pet/settings.json`（缩放/透明度/穿透/置顶/安静/主动/打码/皮肤/回右下）并热应用；输入气泡
> Enter 发送/Shift+Enter 换行/IME/≤1200 字，只走 `/pet-api/chat`；页面新增「功能键与说话」「轻工作台」
> （形象/动作映射/台词/诊断/桌宠包 manifest 导入导出，可看可存；完整时间轴 P67）。
> 验证 `test-pet-menu`/`test-route-pet`/`test-pet-api`/`smoke --menu`/fast audit；证据 `_work/P66/R16–R18.md`、`ui/menu-*.png`。
> 真机 PID 5432 未重启；菜单/聊天代码需 lead 核过后重启 pet app，页面下次 DSH 重启生效。
>
> **P66-S4（眼睛与桌面）**：每 5 分钟只读前台标题（≤80 字）+ 进程名（≤40 字），页面默认只显示 app 名；
> 全屏默认隐藏/可改只呼吸，锁屏停帧，专注不读前台。页面「试拍」才抓当前屏，本机 Windows OCR + 打码
> （手机号/身份证/银行卡/邮箱/IP/密钥/地址）后只回传打码 PNG；原图不出 Electron、默认不落盘，审计只记
> `{at, action:'shot', masked, sent, model, ok}`。看图走 DSH 默认模型图片 block，失败退 OCR 文字并提示
> 「这次只看了文字」；1/30 秒限、不写记忆。证据 `_work/P66/R12–R15.md`、`ui/eyes-*.png`。
>
> **P66-S1（桌宠底座）**：旧第三方桌宠（Mieksido/surfpet）安全退役——安装器/技巧页卡/旧测试删除，
> `data/pet/app` 与旧 host 文件移除，`data/pet/chat` 聊天历史保留，旧配置留 `.bak-p66`；
> 新宿主运行时 `lib/pet-runtime.js`（启停/看护/日志轮转/自启/位置）、`pet-api` 新端点
> `state/settings/action/say`、`lib/routes/pet.js`；新增本项目自己的 Electron 桌宠 `pet-app/`
> （透明置顶三窗骨架 + 占位小鱼 + 逐像素命中 + 拖动/位置记忆 + 托盘 + `Ctrl+Alt+P` 穿透，S1 仅占位形象）。
> 技能组新增「桌宠」页（21→22 页），可看状态/启停/重启/下载 Electron/重置位置。
> 本机实测：Electron 45 带沙箱在受限会话会崩，只对桌宠进程加 `--no-sandbox`，Chromium profile 落
> `data/pet/profile`（不写 `%APPDATA%`）；证据 `_work/P66/R1–R4.md`、`_work/P66/ui/`。

> 改成**永远先试局域网，打不开再自动切出门地址**——不再猜网络类型（1.24.5 在“Wi‑Fi + 流量同时开”
> 时仍会选错）。这就是“局域网 → 出门”的顺序；两条都不通才显示错误页。壳 `versionCode 12406`。

## 1.24.5（未发布，2026-12-12）

> 修复 Wi‑Fi 下仍黑屏：**只要连着有网的 Wi‑Fi 就优先局域网**（不再看 Android 的“当前默认网络”，
> 避免同时开流量时选中不可达的出门地址）；新增原生「正在连接 &lt;地址&gt;…」提示，
> 首帧/完成/出错时隐藏，黑屏时也能看出壳在连哪个地址。壳 `versionCode 12405`。

## 1.24.4（未发布，2026-12-12）

> 修复启动**纯黑**：不再启动前探测，按当前网络类型直接选（Wi‑Fi → 局域网，流量 → 出门地址），
> WebView 先显示再加载；局域网页面打不开时自动回退出门地址，远端也失败才显示错误页。
> 壳 `versionCode 12404`，同签名覆盖升级。

## 1.24.3（未发布，2026-12-12）

> 修复 1.24.2 自动切换在**流量下误判**：只探测局域网（600ms），局域网不通就**直接用出门地址**；
> 不再对出门地址做 600ms 探测（Tailscale hkg 中继 RTT 约 487ms，握手+响应会超过 600ms，
> 被误判成「不通」→ 回退局域网 → 流量下黑屏）。壳 `versionCode 12403`，同签名覆盖升级。

## 1.24.2（未发布，2026-12-12）

> P65-R18 壳：**双地址自动切换**——局域网优先，600ms 探测不通再切出门地址；新用户只配对局域网，
> **不需要安装 Tailscale**。设置页新增「局域网地址 / 出门地址 / 自动切换」；旧版单地址自动当局域网。
> 出门地址可选（frp/VPS/隧道），换 Wi-Fi/切流量时自动重选。壳 `versionCode 12402`，同签名覆盖升级。

## 1.24.1（未发布，2026-12-12）

> P65-R18 真机反馈修复：**顶栏改显示主人昵称、首页头像直进角色页、气泡头像上对齐、输入框两层且字数默认隐藏、
> 群设置可换群头像、壳设置搬进「我的 → 关于」**；另补弱网请求超时 / SSE 抖动不整会话重连 /
> 静态资源 gzip + vendor 缓存。壳 `versionCode 12401`（同签名覆盖升级，数据保留，不用重新配对）。
> 不 push、不发布；验证：`_work/P65/PHONE-CHECK.md`。

## 1.24.0（未发布，2026-12-12）

> P65「手机端（她的房间）第二代」：把手机端从「能用的第二窗口」做成 QQ 那样——**混排首页 / 头像气泡私聊 /
> 群聊与群设置 / 作品库（下载·连播·分组·回收站）/ 角色页（六维·内心·技巧·记忆）/ 可换肤外观 / 出门连接引导 /
> 密钥窗口入口**；安卓壳只加一个「存到手机」的保存桥；电脑端只加一张最小卡 + 文件显示。
> **不 push、不加远端、不出安装包**（APK 只放数据根，供主人壳内更新）。计划 `_work/plans/P65-PLAN.md`；
> 证据 `_work/P65/R1.md` … `R17.md`、`CLOSE.md`、`ui/`；本地 tag `v1.24.0`。逐条拍板见 `docs/DECISIONS.md`。

### 手机端界面（她房间第二代）

- **首页混排**：私聊 + 群聊一个列表，按最后活动排；左上主人头像/昵称（本机资料），右上「扫一扫」「创建群聊」；
  长按 500ms 进排序模式（上下拖 / 上移下移按钮兜底 / 键盘 ↑↓ / 松手保存），本机顺序覆盖、缺项按时间补位。
- **私聊**：左右各 32px 头像 + 一条气泡（不再塞「她/我 + 控制台/手机 + 时刻」三行小字）；时间智能分段
  （≥5 分钟出时刻、跨天出「昨天/日期」）；状态小字跟在名字后（在线/她在思考…/在等待…/不在/启动中）；
  底部 图片 / 文件 / 语音通话 / 视频通话（后两个占位）；长按 500ms 复制/收藏/删本机；文件卡可打开。
- **群聊**：角色左侧头像 + 昵称只在同一人第一条、主人右侧头像；时间分段同私聊；群话题条保留；
  群内可发图片/文件（真发，≤20MB、白名单 + 魔数）；电脑端控制台群视图同样显示附件卡。
- **群设置**：群头像叠图 + 群名；成员邀请/移出；群名称；群备注；群公告=当前话题（看/设/清）；
  群管理（每分钟/每小时/冷却/互聊）；群应用（文件/相册计数、「精华消息」占位）；查找聊天记录（≤50 条高亮）；
  信息设置（免打扰/提示音，本机）；我在本群昵称；解散群聊（输群名确认，先备份再删）。
- **我的**：QQ 式头部（头像/昵称/签名/编辑）+ 相册 / 收藏 / 文件 / 设置 / 关于 / 工具；相册按角色/群分组、
  收藏去重 ≤500、文件=作品媒体 + 本机下载记录；壳设置（锁/更新/电脑地址）收进「关于」；
  密钥窗口入口（只说明）；旧六卡与三角抽屉删除。
- **作品**：三种 tab + 角色/月份/分组筛选（计数实时）、查看器（图/视频/音频 + 播放/暂停/进度/上一首/下一首）、
  全局迷你播放条（切页继续、Media Session 尽力）、「存到手机」（壳桥优先，否则 `<a download>`）、
  下载记录（≤200 可清）、手动分组（≤50 组/件 ≤20 组）、回收站（收起/还原/全部还原/清空，只改元数据）。
- **角色页**：72px 头像 + 名字/签名/在线/上次说话；五个小开关（主循环/QQ/B站/工作/画画）在头像下一行，
  点→二次确认→现有 `subsystems.apply`；七个折叠块：情绪/情感默认展开，六维/规划/心念/技巧/记忆默认折叠，
  记忆短时/长时/关键三段 tab；固定滑框，全展开 ≤2 屏；secret 字段标「不注入」。
- **外观**：6 套预设 + 背景图 + 主色 + 动效三档；主题包 JSON 导入/导出（白名单变量、禁 `url(`/脚本，
  非法包给中文原因）；设置页入口并入「我的 → 设置」。
- **出门**：手机「我的 → 连接方式」在家/出门（Tailscale）/未开 + 电脑 tailnet 地址 + 一键检测五项
  （网关在线/会话加密/连接方式/本机钥匙/最近错误）+ 三步排查；首页细条只在这台手机真的用 tailnet 地址时出现。
- **密钥窗口（未接通）**：只讲「为什么不能让她看见」「以后怎么做」（一次性显示/看完即焚/只对主人设备/留审计），
  不读取、不传输、不显示任何真实密钥。

### 后端与协议（只增动作/字段，协议仍 `v:1`）

- **群**：`group.create`、`group.rename / settings / members / alias / remark / topic / search / clear / remove`
  进手机白名单；`clear/remove` 必须 `confirm:true`，先备份再清/删；上限（群名 1–30、alias ≤20、remark ≤30、
  topic ≤80、搜索 ≤50）超长拒绝；`publicRoom` 补 `remark`/`myAlias`。
- **文件**：`POST /m/api/upload?kind=file` 白名单 16 类 + 真实魔数 + ≤20MB + 随机名 + `uploads/<date>/files/`；
  成功/失败都写 `upload-file` 审计（无文件名/路径）；消息形状新增可选 `file:{name,mime,bytes,uploadId}`。
- **作品**：`works.groups / assign / hide / restore / restore-all / clear / trash`；新存储
  `data/mobile/works.json`（原子写 + 写前备份 ≤10 + 坏 JSON fail-closed）；`works.list` 每项加
  `groups:[id]`/`hidden:bool`，主列表排除 hidden；桌面新路由 `/api/mobile-works`（只读计数+最近 5 条 / 还原 / 清空）。
- **角色页**：`profile.detail` 只读（六维 6 组、规划/情绪/情感/心念、技巧 top20、短时/长时/关键记忆）；
  单值 ≤160 字、每组 ≤20、卡 ≤8KB、整包 ≤64KB，不含路径/目录/token；未知角色 `MOBILE_STATE_CONFLICT`。
- **出门**：电脑 `GET /api/mobile` 新增只读 `tailscale`（installed/running/loggedIn/addresses/hint/checkedAt；
  30 秒缓存、单命令 ≤3 秒、只回 Tailscale 段地址）；手机 `status.connection` 新增 `tailnetUrl`。
- **旧宿主降级**：缺动作统一 `MOBILE_ACTION_UNKNOWN` → 手机写「电脑端还没更新，重启后可用」，不白屏不重试。

### 安卓壳（1.24.0）

- 新增**唯一** JS 桥 `GenzaiShell`：`saveBegin(name,mime,size)` → `saveChunk(base64)` × N → `saveEnd()` /
  `saveAbort()`；来源必须是网关页面、文件名 ≤120 且无分隔符、mime 9 类、总大小 1B–32MB、分块完整性校验，
  失败清理半成品；Android 10+ MediaStore `Download/GENZAI`，26–28 回落应用专属目录；**不加新权限**，
  不动导航白名单/系统锁/更新通道。说明见 `docs/ANDROID-APP.md` §5.1。
- 壳版本 1.16.0 → **1.24.0（versionCode 12400）**，同签名覆盖升级；旧包留档。

### 静态资源缓存（lead 实测修正）

- `/m/**` 的 js/css/vendor 过去没有任何 `Cache-Control`/`ETag`，浏览器会启发式缓存，改完刷新不保证生效。
  现在 `sendFile` 发 `cache-control: private, no-cache` + 弱 `ETag`（`W/"size-mtimeMs"`）+ `x-content-type-options: nosniff`，
  `If-None-Match` 命中回 **304**；`index.html`（带 nonce）仍 `no-store`。手机刷新即拿到新脚本，模块子路径一并覆盖。

### 测试 / 门禁

- 新增手机门禁：`test-mobile-order` / `test-mobile-scan` / `test-mobile-me` / `test-mobile-time-divider` /
  `test-mobile-file-send` / `test-mobile-group-admin` / `test-mobile-works-view` / `test-mobile-works-library` /
  `test-mobile-character-detail` / `test-mobile-character-ui` / `test-tailscale-status`；
  `test-mobile-desktop-ui`（含作品回收站与分组卡）、`test-mobile-gateway`（静态 200/304/头）等价扩展。
- 全量 `test-audit --concurrency 8` **681/681**（8 路）；`test-pwsh-safety` 0；`install.mjs --check` 0；
  清单 `--verify-ref HEAD` 0 问题；`git-mirror --check` 只报告；`build-client --check` / `test-ui-render` 绿；
  本地 tag `v1.24.0`。数字见 `PROJECT-STATE.md`。

### 兼容 / 回滚

- 已配对设备**不重配**；协议 `v:1` 不变（只加动作/字段）；旧消息/缓存/角色/记忆不动；
  `groups.json` 旧文件读时补空串，`works.json` 不存在 = 没有分组/回收站。
- 回滚：单轮 `git revert`；`works.json` 与分组/收起名单保留，电脑作品文件从未被移动/删除；
  壳回滚 = 把 `genzai-1.16.0.apk` 放回数据根再更新一次（同签名覆盖）。
- **未验（不写通过）**：真机 R18 清单（`_work/P65/PHONE-CHECK.md`）；Tailscale 本机未装；
  QQ 真双号、B站 真写、向量真实 provider、发布前 `--strict` 工具根仍待。

## 1.23.0（未发布，2026-12-11）

> P64「电脑端前端精修 + 已知问题收口」：把电脑端 21 页从「小卡各占一行、一个按钮占一行」收成
> 「**一组一张卡、能并排就并排、按钮进卡头/行尾**」，同排等宽等高、全站一套间距/字号/状态色；
> 顺手清掉 D3 的中危和影响手感的低危，拆开 supervisor 大文件、清掉「迁移自 main-pointer」注入标记，
> 最后收口 1.23.0。**不 push、不加远端、不出安装包**。
> 计划 `_work/plans/P64-PLAN.md`；证据 `_work/P64/R1.md` … `R16.md`、`CLOSE.md`；本地 tag `v1.23.0`。

### 修问题（卡片 / 交互 / 文案）
- **卡片归并六条 + 新门禁**：同主题一张卡、2–4 个同质块并排、操作进卡头/行尾、页标题只出现一次、
  一级块软预算、空态写「还没有… + 什么时候会有 + 下一步」；新增离线 `test-ui-composition`
  （单按钮行 / 重复标题 / 卡套卡 / 一级块预算 + 正负 fixture），页面阶段把白名单债务逐条清到 0。
- **角色卡**：「显示全部 173 项」进六维工具行；删页内重复「角色卡」；对外资料 / 切换运行身份 / 运行态 / 存档回档
  收成 **2×2**（同排同宽同高、仍可单独收起）；切换身份补确认 + 脏草稿保护；「六个系统」→「五个板块」；
  两处原生 `confirm` → 站内 `askConfirm`。
- **开关 / 诊断**：状态区 4 卡 + 2 表 + 2 小卡收成 2×2；「自选任务 / 自主意图」并排成「她自己的事」卡；
  停止所选 / 交接补确认；未启动 / 未安装 / 未运行改中性灰；诊断「8 秒」→「20 秒」、「四子系统」→「子系统」；
  `DiagFold` → `CollapsibleCard`；安装弹窗改站内 `.qbw-modal`。
- **内心 / 技巧 / 桌宠 / 记忆 / 扩展**：空态补时机；移除规划 / 清历史 / 移除维度补确认；双色标记改
  「▲ 这些会进提示词 / ▼ 这些只给你看」；评论 2000 字落到 `maxLength`；删 `MemoryTerminal` 死组件；
  扩展切换/重载不再冲掉其他扩展草稿；`docs/EXTENSIONS.md` 死链修掉；迭代号从用户可见文案去掉。
- **QQ / B站 / 同类账号 / 手机端页**：管理员 / 白名单 / 黑名单合成一张「谁能用」卡（三分节、白/黑并排、三色小点）；
  B站关键词「默认权重 0.75」→「默认 1」；收尾关闭改灰；手动发送补确认；`<details>` → `CollapsibleCard`；
  手机端页错误条带重试、四块 2×2 只做视觉/空态/确认，不动配对/网关/设备逻辑。
- **能力页**：能力框架空态读 `emptyDescription`、未知列表给下一步；文字 / 视频 / 音乐去掉用户可见开发词
  （工具 id、`dirty`、错误码、里程碑编号）；画画补真实「重新读取」入口、参考图收件箱回退与后端默认对齐；
  工作空态补时机、终态「取消」置灰；语音卸载补确认、单价/额度改失焦保存 + 空值保护。
- **安全 / 用量 / 关于 / 工具**：unknown / 未安装 / 关闭统一中性灰，红只给真风险；12 处原生 `confirm` → `askConfirm`；
  用量 9 块收 6 块（官方余额并进总额、周报默认折叠、六张系统卡 3/2/1 列）；
  **「今天已提醒过（旧日期）」修掉**：后端只把当天记录当 `alertedToday`，前端再兜一层，不是今天显示「上次提醒」或「—」；
  工具页 unknown 改灰、读失败带下一步。
- **全站**：状态色口径收口、间距/字号 token、`--dsw-*` 残留、写死 rgba/px；21 页 × 912/1100/1440（浅）
  + 关键页浅/深审计 **0 横向溢出、同排高度差 0**；真实 DOM 只剩 3 处单按钮行（禁改页，登记在 R11 §7）。

### 结构 / 数据
- **supervisor 拆分**：`lib/subsystems/supervisor.js` 5,323 行 → 装配根 73 行 + `lib/subsystems/supervisor/`
  10 个域模块（ctx / views / main-control / main-loop / reconcile / handoff / self-work / intent / work / paint，
  每文件 ≤1,200 行）；只挪不改，`createSubsystemSupervisor` 返回键不变；11 个静态契约测试改读
  `scripts/lib/supervisor-source.mjs`；专项 `test-main-energy` 83 / `test-intent` 174 / `test-self-work` 210 全过。
- **拆分回归修复**：`supervisor/ctx.js` 多了一层目录，`PROJECT_ROOT` 少退一级退到 `plugins`，启动会把
  `plugins/state/*` 当工作区重建（旧名 + 改名失败）；已修为项目根，并在 `test-p20-workspace-titles` 加 3 条断言。
- **注入标记清洗**：`src/prompt-modules-store.js` 迁移 main-pointer 时不再把「【迁移自 main-pointer】」写进正文；
  存量只删这一行（备份 `_work/P64/backup/prompt-modules-before.json`）；main 首启 19→17 节；
  main resume 重复「【续接】」收敛；`layouts.js` 段数注释更新为实测口径。
- **工作区登记**：启动迁移去掉已弃用的「QQ 黑话学习」（P28 删引擎，`data/state/slang-agent` 是空目录）；
  `ensureWorkspace` 加 **no-op 守卫**（标题已等于目标就不再调 rename）；旧 legacy / 黑话登记最终用
  **DSH `workspace/delete` API** 清到 7 条（宿主内存 + store 同步），5 个 0 文件旧目录移到
  `_work/P64/legacy-workspace-dirs/`；37 个 <500 B 空会话已删（57→21），备份在
  `_work/P64/backup/workspace-before-p64*.json` 与 `_work/P64/empty-sessions-backup/`。

### 测试 / 门禁
- **测试退出卫生**：`test-video-ui` / `test-p54-video-ui` 的场景把 harness 的 0ms 让出临时换成 `setImmediate`
  （Windows 计时器粒度 ~15.6ms 下 2,600+ 次要 ~35s，换后 ~3s，断言与 C8 快照逐项不变）；上述两文件 +
  `test-console-multi-character` 加显式退出；`test-ui-symmetry` 渲染层改 **Edge 自选空闲 CDP 端口**
  （读 `DevToolsActivePort`）+ 每次 fetch / WebSocket / CDP 命令超时 + `finally` 杀整棵进程树。
- 全量 `test-audit --concurrency 8` **667/667**；断言数见 `PROJECT-STATE.md`；`test-pwsh-safety` 0；
  `install.mjs --check` 0；清单 `--verify-ref HEAD` 0；镜像 `--check` 0；本地 tag `v1.23.0`。
- **R17 已核**：21 页、版本 1.23.0、左侧工作区只剩 5 个 GENZAI + `dsh-genzai-sim-agi`、旧日期消失、
  注入标记消失；R17 的 8 路重跑卡在 8 个测试子进程退出（测试 harness 清理问题，非断言失败，见 `R17.md`）；
  收口轮全量 667/667。未验：QQ 真号/真双号、B站真写、手机真机扩展项、发布前 `--strict` 工具根。

## 1.22.0（未发布，2026-12-11）

> P63「修同步/群聊 + 自主意图 + 运营周报 + 心跳退避」：先修两个天天碍事的现象——**手机和电脑的记录不同步**、
> **电脑群聊页点不到输入框**；再补**自主意图**（每天最多 1 件想做的小事，只提议）、**运营周报**（用量页只读周报）、
> **心跳退避 + 同会话二次交接增量**。自主意图默认关。**不 push、不加远端、不出安装包**。
> 计划 `_work/plans/P63-PLAN.md`；证据 `_work/P63/R1.md` … `R10.md`、`PHASE1-LEAD.md` … `PHASE4-LEAD.md`；本地 tag `v1.22.0`。

### 修问题
- **手机/电脑/主循环记录不同步**（电脑发的手机看不到、或很久才出现）：根因是 status 把「最新一条 id」当已读写进同步游标，先 status 后 sync 就跳过了中间一段。改法：status 只更新名册/预览、**不顶游标**；游标只按 sync 真正交付的最后一条前进，窗口被截时整窗补拉一次（服务端只加只读 `truncated`）；在线可见时每 20 秒（当前角色）/60 秒（全部角色）兜底，断线/回前台/`online`/`pageshow`/`focus` 各补一次；记录按 id 去重、按 `at`+id 稳定排序，群游标隔离。
- **电脑群聊页输入框被裁**（1440/1100 都点不到）：群视图没进瞬时层满页，消息一多 composer 被 `overflow:hidden` 裁掉。改法：群视图进入满页布局（`flex:1 1 auto`、`minmax(0,1fr)`、stretch），1280 及以下单列、整页可滚、管理卡落下方；只动群分支，私聊控制台与其余层不变。

### 补能力
- **自主意图（默认关）**：每天最多 1 件「今天想做的小事」，**只提议、不直接做**；`home_subsystem(action="intent")`（`today/propose/accept/decline/done`，不新增工具名），`intent-config` 只写开关；到点用 `intent` 理由唤醒（睡着/额度闸/主人刚说话不打扰），意图回合走硬白名单只放行 `intent|wait` + 内心只读；提案后控制台只播一条「今天想做：…（等你点头）」并扇给已配对手机；开关页一张只读小卡。
- **运营周报**：用量页 hero 下加只读卡——本周/本月 × 六项占比、同口径上期、日均、最贵一天；`/token-budget-history` 响应附带 `reports.week/month`（不新增接口/导航）；页面写明**按子系统、不按角色**。

### 节奏与交接
- **心跳退避**：默认开；闲置 <1h 保持基准，1–3h→15m、3–12h→30m、12–24h→60m、≥24h→最长 2h；主人一说话立刻回基准（本角色 R12 设为 15 分钟）；状态卡显示「已退避 N 分钟」；参数中心可关（关 = 固定间隔）。
- **F-C2 同会话二次交接**：同一会话已消费过交接时，续接只补 ≤260 字增量要点（在做什么/卡在哪/下一步 + 继续），不重发脊梁/框架/工具正文；新会话/换段仍全套；顺带修正 `lastHandoffAt` 记「此刻时间」导致判不出已消费的问题。

### 门禁与验证
- 全量 `test-audit --concurrency 8` **666/666**（8 路约 2–3 分钟）；断言 26,382（静态计数，口径见 `PROJECT-STATE.md`）；此前唯一滞后的 `test-release-manifest` 已在 R11 重生成清单后转绿。
- `test-pwsh-safety` 0；`install.mjs --check` 0；`test-release-privacy` 0 命中/5 条既有 allow；清单 `--verify-ref HEAD` 0 问题；镜像 `--check` 0 差异；本地 tag `v1.22.0`。
- 代码级通过；**真机/重启核实待 R12**（手机同步、群聊输入框、意图开一天、周报真实数字、心跳长档、交接增量）——不把代码绿写成真机通过。
- 未验：QQ 真号/真双号、B站真写、手机真机、向量真实 provider、自选任务/自主意图真跑一夜、发布前 `--strict` 150 处本机工具根。

## 1.21.0（未发布）

> P62「修问题 + 铺路 + 补关键能力」：修掉诊断出的表述漂移、启动脚本重复、确认弹窗割裂、卫生残留；
> 补上「新会话不知道现在有什么」的能力地图 + 门禁；补上「她不会先开口」——主动回忆、群聊话题、
> 额度自规划/自己睡、自选任务/本地创作/早上汇报（自选任务默认关）。**不 push、不加远端、不出安装包**。
> 计划 `_work/plans/P62-PLAN.md`；证据 `_work/P62/R1.md` … `R14.md`、`CLOSE.md`；本地 tag `v1.21.0`。

### 修问题
- F-C1：`spine-recovery` 不再写「完整首启」，改「脊梁全量 + 地址簿按需读」；新增 `test-prompt-bootstrap-address`。
- 启动脚本：`start-with-dsh-port.bat` 压成 `start.bat --with-dsh-port` 包装；循环/失败计数只一处；`test-bat-node-resolver` 同步。
- 确认弹窗：`ConfirmModal` + `askConfirm` + Shell 宿主；迁 `08c` 11 处、`13` 9 处；全库剩 37 处/16 模块随改随迁。
- 卫生：项目内 `_work/P37/P38/P47` 移到项目外归档；`.gitignore` 清过时条目；README 启动表；停止QQ文案；`#b8860b→#b97800`。
- 提示词拆分：`prompt-modules.js` 2,325→808 行；100 段正文到 `src/prompt-segments/`（10 文件）、布局 `layouts.js`、store `prompt-modules-store.js`；100 段等价快照；公开导出 51→51。

### 铺路
- `docs/CAPABILITY-MAP.md` + `test-capability-map`：17 域、PAGES 21、`home_*` 18 逐个、`qq_*` 41 组、111 路径；入口指针 7 处。
- 额度底座：`writeDailyUsage` 七项；`home_token` 七项 + 80% alerts + peak；`src/pricing-window.js`（DeepSeek 工作日 9–12/14–18 高峰，其余半价；节假日保守）；`14-token` hero 峰谷行。
- 发布隐私：`test-release-privacy` 13 规则；修掉测试夹具里主人 QQ/用户名；5 条显式 allow；`--strict` 仍列 150 处本机工具根，发布前人工过。

### 补能力
- 主动回忆：`src/memory-recall.js` 词法粗筛 + 可选向量接口（默认关，失败退词法）；主循环 `{{memoryDigest}}` 注入「相关旧事」1–3 行 ≤300 字，不注入正文；只在相关时出现。
- 群聊话题：手机「她的家」房间 topic（30 分钟 TTL、同话题合并、@/成员名）；投递块「当前话题 + 最近 3 条 + checklist 翻旧账」，无话题保留最近 5 条；群消息 `remember(group:<roomId>)` 不变。
- 作息自规划：`home_subsystem` sleep/wake；睡着只停 tick/think/heartbeat/recall/self，主人消息/命令仍醒；`waiting` 保持；能量行（今日剩余 + 峰谷 + 睡醒，≤120 字）。
- 自选任务（默认关）：`self-task` 队列、`self` 唤醒、2s `mainPump` 排期、睡眠 defer；宿主硬白名单（只 memory/inner/console/command(target=paint)/subsystem）；跨进程标记 TTL 10 分钟 + 30 秒续期；本地创作走 `home_command(target=paint)`/`gpu-lease`，产物进 `chengping`；早上汇报进控制台/手机，不进 QQ。
- 小状态卡：开关页自选任务行（默认关、白名单说明）；开态数字由 `test-ui-render` 覆盖。

### 门禁与验证
- 全量 `test-audit --concurrency 8` **662/662**（约 2 分钟）；断言 25,900；`test-pwsh-safety` 0；`install --check` 0；清单 `--verify-ref HEAD` 0；镜像 `--check` 0（收口 `--apply` 后）；本地 tag `v1.21.0`。
- UI 五件：`ui-render` 415、`ui-build` 39 模块、`client-scope` 39,408 引用、`ui-tokens` 72、`ui-symmetry` 64；截图 0 横溢。
- 第一次重启（2026-12-10 23:02）基础项通过：主循环回 wait、桥接 200、`/token-budget` 七项 + peak、真实数据主动回忆 3 行/245 字、自选任务配置默认关。
- 最终重启（2026-12-10 23:20–23:28）通过：版本 1.21.0；群话题「听得到吗」；sleep 15:26:37 → wake 15:27:07；确认弹窗主人点过；自选任务默认关。
- 未验：QQ 真号/真双号、B站真写、手机真机、向量真实 provider、自选任务真跑一夜/真 ComfyUI、发布前 `--strict` 150 工具根。

## 1.20.0（未发布）

> P61「标准落地 + 地基收尾」：**不加新本事**。把"标准"从人脑和十几份文档里搬进三个地方——
> **台账里（主人原话 + 修订链）、一处真源（其余生成或只引用）、门禁里（写歪了直接红）**；
> 顺手收掉 P60 剩下的三件（门禁提速、桥接第二波、视频页迁移），并修正主循环"收尾就下线"。
> 计划（项目外）`_work/plans/P61-PLAN.md`；证据 `_work/P61/R1.md` … `R20.md`、`R21.md`、`CLOSE.md`；
> 本地 tag `v1.20.0`，并把 v1.0.1–v1.19.0 历史 tag 补齐（共 31 个，含 v1.20.0）；**不 push、不推远端、不出安装包**。

### 总览（R1–R20）

- **① 治理台账**：`docs/DECISIONS.md`（59 条 = 原话 1 + 原话（转引）7 + 转述 51；修订链只追加、
  原话 sha256 钉死，改一个字门禁就红）+ `docs/STANDARDS.md`（术语 / 真源清单 14 行 / 影响面 8 行 /
  修改流程 / 交付标准 / 文档分层 / 测试域 / 前端 / 版本）+ `test-decisions-ledger`、`test-standards-links`。
- **② 文档收敛**：R1 审计的 22 条矛盾逐条处置；作废段进 `docs/archive/`；
  `SESSION-BRIEF` **43KB → 6.1KB**、`ROUNDS` **126KB → 16KB**（P36–P59 移工作区）；
  新增 `docs/PROJECT-STATE.md` 成为**唯一写「会变的数字」**的地方（生成器 + `--check` + `test-project-state`），
  新增 `test-doc-size`、`test-doc-single-truth`。
- **③ 门禁提速**：清单从 1,172 行硬编码改成**自动发现**（`scripts/tests.manifest.json`；旧 649 条一条不少）；
  `--concurrency`（isolated 89 条单独串行池）+ 单条 **90 秒硬超时杀进程树** + `--fast` / `--area` / `--changed` 分层；
  **全量 8 路 113.3 秒**（原 >1.5 小时）、快层 50.1 秒；断言基线只增不减（口径改为只算 gate，25,361）；
  门禁区域 `other` 57 → 0。
- **④ 单一真源**：参数默认值收成 `src/config-defaults.js`（17 段 import 模块 `DEFAULT_*`）+
  `gen-config-example.mjs`（457 个叶子键逐键一致、48 条说明在模板）；能力目录前端 `05b` 改成
  `gen-capabilities.mjs` 生成（50.8KB → 33.1KB，前端专属辅助进 `05c`），`build-client` 拼接前自动校验。
- **⑤ 主循环在线**（主人标准 D-001）：开关开着时回合正常收尾 → `waiting`（不再 `sleeping`）+ **60 秒离线看门狗**
  （冷却 5 分钟 / 每小时 ≤3 次 / 只投「回 wait」，不重启不换会话）；交接投递后清 wait 标记并重试一次；
  `test-main-online` 56 项；`D-001` 状态转「现行」并追加 `D-001-a` 修订。
- **⑥ 桥接第二波**：`src/bridge.js` **6,151 → 3,828 行**（`config-io` / `roles` / `send-guards` /
  `main-glue` / `chat-support` / `sticker-store` 六块）；只搬不改，行级 LCS 100%（sticker 99.55%，差异已声明）；
  `/api/status` 72 字段不变、`auditAndSend` 仍是唯一出口、方向门禁扩到 9 块。
- **⑦ 视频页迁移**：通用渲染器补 `tabs` / 结果块 / 行内编辑 / 确认四类槽（GPU 条复用 `extras`）；
  视频页 6 条缺口全部迁入；C8 七类 28 场景逐项全等后删 `16i-video.js`；`ui-render` 388（只增）。
- **⑧ 前端视觉**：视觉标准入档（间距 4/8/12/16/24、字号 11–13、圆角 6/10/12、卡片解剖、对称、深浅同构）；
  token 68 → 84；写死 hex 38 → 37、rgba 27 → 19；视频/文字/音乐三页 + 共享原语收口；
  新门禁 `test-ui-tokens`（72）与 `test-ui-symmetry`（64，含真实渲染测量）；18 张截图 0 溢出。
- **⑨ 发布演练**：`scripts/backfill-tags.mjs`（默认 dry-run，`--apply` 才打）补齐 v1.0.1–v1.19.0 历史 tag；
  清单 / `install --check` / 镜像 `--check` / 打包 dry-run 四项演练；`RELEASE.md` 增演练清单与「首次真正发布前 5 件事」。

### 门禁与验证（R20）

- 全量 `node scripts/test-audit.mjs --concurrency 8 --quiet`：**654/654**（单条 90 秒超时；隔离 89 条串行）；
- UI 五件：`test-ui-render` **388**、`test-ui-build`、`test-client-scope`、`test-ui-tokens` 72、`test-ui-symmetry` 64；
  UI 回归：`test-p59-ui-density` 669、`test-p54-ui-polish` 68；
- `test-pwsh-safety` 0；`install.mjs --check` 0；清单 `--verify-ref HEAD` 0 问题；doc-links / 术语 / 编码 /
  单一数字 / 文档限长 / 决策台账 / 标准链接 全绿；
- 本地镜像 `git-mirror --check` **0 差异**；本地 tag **31 个**（v1.0.0–v1.20.0）；
- **没验（不写通过）**：重启前只能证明代码级——主循环「收尾 60 秒内回 wait」、桥接六块在真进程、
  视频页与视觉在真浏览器，都要 R21 重启后核实；QQ 风控（SnowLuma 未起）、P57 真机签收、
  手机「彻底移除设备」真机项仍待。

### 兼容

- 单角色行为不变；`/api/status` 字段不变；手机协议 `v:1` 不变；工具代际仍 **7**；
- `data/` 未被本次开发写入（台账/标准/状态页都在仓库）；桥接写盘仍走原原子写 + 备份，未新增写入口；
- 新装默认值：示例配置由代码默认值生成，`subsystems.qq.maxWakeChars` 由 12000 对齐为代码默认 **60000**
  （P25-R3 早已改代码、示例没跟，属漂移修复）。

## 1.19.0（未发布）

> P60「地基修正 + 能力框架」：**不加新本事**，把那台机器修结实、把地基摆正——断了会喊人、桥接那口
> 8 千行的大锅拆成三个灶、三个"角色"概念收成一个运行身份、加一个能力不再手写一整页。
> 计划（项目外）`_work/plans/P60-PLAN.md`；证据 `_work/P60/R1.md` … `R17.md`、`RESTART-1/2/3.md`；
> **版本号与本节由 R18 落**；本地 tag `v1.19.0`，**不 push、不推远端、不出安装包**。

### 总览（R1–R18）

- **① 断线会喊人**：60s 看护探针（3000/3001/3100/3199），连续 3 次失败才报、10 分钟不重复、断满 60 分钟
  只升级一条、恢复自动消警（`ackByDedupe`）；复用 `data/gate-events.jsonl`（`gate:'health'`）+ `GET/POST /api/health-events`
  + 控制台「开关」页顶部横幅 + 手机 `action:'health'` toast；**只喊人，绝不自动拉起**（静态禁令 / 导出无动词 / 注入 spawn 探子 0 调用，三层断言）。
- **② 桥接拆成三块**：`src/bridge.js` **8,524 → 6,151 行**；`bridge/console-boot.js`(720) / `send-chain.js`(1,266) /
  `channel-health.js`(714)；发送唯一出口门禁（`onebotSend` 全库一处）、依赖方向门禁（块间 0 边 + 回调注入）、
  `/api/status` 72 字段快照门禁；35 个读源码测试改走 `scripts/lib/bridge-src.mjs`，**断言一条不降**。
- **③ 运行身份**：当前角色/前台角色合成单指针（`fleet.json.foregroundId` 真源 + `current.json` 镜像 +
  唯一解析 `src/subsystems/identity.js` + 唯一写入口 `lib/services/identity-switch.js`）；一次性迁移（写前备份 + L1 事件）、
  `scripts/identity-rollback.mjs`（默认 dry-run）；单角色 40 字段逐字一致。
- **④ 界面**：顶栏「运行身份」胶囊（**所有页面**、一次确认含"要不要上线"）、四页去横条、角色卡「提示词注入」
  默认展开（`clamp(420px,55vh,760px)`、左右各自滚）、工具开关网格（1440 三列 / 1920 五列 / 1100 两列）；
  36 张截图 0 横向溢出。
- **⑤ 能力框架**：能力目录真源 `src/capabilities/catalog.js` + 通用渲染器 `src-ui/16z-capabilities.js`（够用控件集 +
  `extras` 扩展槽：GPU 条 / 租约 / 并发戳 / 文件选择）；「文字」「音乐」两页迁入并删旧实现共 **856 行**；
  C8 行为逐项对照（文字 6 类 / 音乐 7 类）全等；视频页**不迁**（6 条缺口记录在案）。
- **⑥ 工程债**：测试域命名 `test-<域>-<行为>` + 归档脚本（默认 dry-run，**永不 apply**，门禁只增不减）；
  28+1 个孤儿脚本 **A7 → `scripts/legacy/`、B10 → 工作区隔离（不删）、C12 → `scripts/README.md` 索引 + 5 个 npm 别名**；
  新门禁 `test-script-index`；git 本地裸仓库镜像 `E:\_mirrors\genzai.git`（`--check` 0 差异、幂等），
  收口清单固定「镜像 + tag」两步。
- **兼容**：单角色行为逐字不变；`fleet.json` 缺失/损坏回退 `current.json`；桥接对外 API 与 `/api/status` 字段不变；
  手机协议 `v:1` 不变（新增 action 旧壳会忽略）。

### 门禁与验证（R18）

- 全量口径 **644 条**：第一轮实跑 **641/644**，三条红（`test-token-budget` / `test-service-wiring` /
  `test-mode-simplify`）均为拆桥接留下的测试适配缺口，已修并逐个复跑通过（82 / 全过 / 66 项）；
  **第二轮全量未跑**（主人叫停，一轮 >1.5h）。UI 五件（`test-ui-render` **387**、`test-p60-ui` 164）；
- `test-pwsh-safety` 0；`install.mjs --check` 0；清单 `--verify-ref HEAD` 0 问题；doc-links/术语/编码绿。
- **三条诚实限制**：① 手机「彻底移除设备」只在本机自测，**未真机点一遍**；② 桥接第二波
  （config-io / guards / roles / 装配瘦身 ≈2,000 行，目标 ≤4,000）**顺延下一计划**；③ 视频页能力未迁（缺口清单见 `_work/P60/R14.md`）。

## 1.18.0（未发布）

> P59「手机端升级 + 多角色运行」：手机端从「一条角色私聊 / 角色列表」变成 QQ 那样的**头像/昵称/签名 + 资料页 +
> 本地加密缓存 + 群聊**；同时让多角色真正跑起来——每个角色一个 QQ 号一条通道、B站 账号只归一个角色、
> 画画各归各、主人+多角色一个群。计划（项目外）`_work/plans/P59-PLAN.md`；证据 `_work/P59/R1-baseline.md` … `R21.md`；
> **版本号由 R22 bump；本节由 R21 先落**；不 tag/push/发布。**手机全部「代码级通过、重启/真机待验」。**

### 总览（P59-R1–R20）

- **① 资料/头像/资料页**：`data/characters/<id>/profile.json`（对外昵称 ≤20、签名 ≤60、QQ 号 5–12 位、
  头像 jpg/png/webp ≤2MB 魔数校验、写前备份原子写）+ B站 归属勾选（全局唯一）；角色卡页「对外资料」卡；
  手机列表 QQ 化（头像/昵称/签名/最后一句/时间/未读/在线）、点整行进私聊、点头像进资料页
  （记忆三个数/最近 3 件作品/上次说话）。
- **② 本地加密缓存 + 离线只读 + 控制台同步**：手机 IndexedDB v2，设备钥匙 HKDF-SHA256 → XChaCha20-Poly1305，
  每角色最近 **1000 条文字 / 50 张小图**（含头像），写入即淘汰、`clear` 只清该角色、v1 逐条重加密迁移（失败不删库）；
  断网仍按加密名册列全部角色、私聊/群聊看缓存、发送/选图置灰「电脑没开，暂时只能看」；重连逐角色游标增量不重复；
  电脑控制台发的话由 `sendOwner` **单一出口**广播、1 秒内到手机，手机发的话 1 秒内到电脑、按 id 去重。
- **③ QQ 多通道**：每角色 `profile.qq.account` → SnowLuma 对应账号 → **每号一条 WS**（`channels: Map<uin,…>`，
  `bot` 保留主通道别名）；会话键 `qq:<uin>:private|group:…`，旧键一次性迁移（备份→改键→幂等→读回退）；
  出站/历史/outbox/relay/token 自愈/健康按通道；`qq_*` 按「key→uin→通道→角色」路由（多通道不猜主通道，
  `QQ_CHANNEL_NOT_SET/OFFLINE`）；每通道人格/记忆卡/自我身份（`self-identity-<uin>.json`）；
  电脑 QQ 页「通道」卡 + 手机「QQ 在线/离线」徽标。**真双号未验（mock 通过）。**
- **④ B站 账号唯一主人 + 画画分账**：`bili.accountControl` 全局唯一（冲突 `BILI_CONTROL_TAKEN`，抢归属二次确认）；
  `bili_cli` 增可选 `token`，写命令先 `POST /api/socialV2/bili-authorize`，非主人 403 `BILI_ACCOUNT_READONLY`，
  无人设置回退当前角色；B站 调度器/唤醒按主人。画画每角色会话 `genzai-paint-<id>-g3`、`paintJobKey` 带 `characterId`、
  作品 sidecar + `library.json` 两处写归属、旧作品回填脚本（默认 dry-run、唯一名字匹配、未归属不猜）、页面按角色筛选。
- **⑤ 群聊**：`data/mobile/groups.json` + `groups/<roomId>/messages.jsonl`（512KB 轮转/90 天）+ 审计；
  默认房「她的家」= 主人 + 已启用角色；主人发言按成员投递（block 带最近 5 条，整行 ≤60/总 ≤400）；
  角色用 `home_console_say(room=…)` 发言，同步闸门 + 宿主最终校验（每分钟 6/每小时 60/冷却 8 秒/投递 3·20/链深 2），
  被拒=工具失败不假装成功；群记录进各角色记忆 `group:<roomId>`（`scene=群聊`）、不进私聊；
  手机群卡/群页 + 电脑房间切换/群视图/群管理（3 秒轮询）；`group.send` 按 device+clientId 幂等 10 分钟。
- **⑥ 桌面观感 + 记忆文案**：新增 `CollapsibleCard`（默认折叠/一句话摘要/localStorage）与 `ScrollBox`（固定高度内滚），
  角色卡/音乐/同类账号保护/工具四页紧凑化——1440 首屏 **1.00** 屏、总高 ≤1.95（角色卡原 2.46–3.75 屏），
  1100 首屏 ≤1.28、总高 ≤2.48，**0 横向溢出**；记忆页「瞬时」卡改真实数字
  （`占用 116.0 KB（控制台记录）/ 正文 ≈3421 tok / 进上下文 0（只回放，不注入）`），并体检全站假 0/假「—」。

### 门禁与状态（R21）

- 全量 `node scripts/test-audit.mjs --quiet` **633/633**（只增不减）；UI 六件（build-client 35 模块、
  `test-ui-render` **359**）；`test-pwsh-safety` 0；`installer --check` 0；`release-manifest --verify-ref HEAD` 0 问题；
  doc-links/说法/术语/个人路径/编码门禁全绿。
- **工具代际仍 7**（本版没加新工具：`bili_cli` 加可选 `token`、`home_console_say` 加可选 `room`）；
  `MOBILE.md` §5 共 **28 条限制**。
- **未验**：P59 手机改动全部未真机签收（`_work/P59/PHONE-CHECK.md`）；QQ 真双号未验；B站 真写请求未发。
- **停点**：R22 已升 1.18.0 + 清单按 HEAD 重生成；**重启核实通过（2026-12-09 12:0x–12:38）**：五页/接口/记忆瞬时/头像/B站 归属/多角色+群聊实测，手机已签；**QQ 风控中，真单号/真双号未验**；不 tag/push/发布。

## [1.17.0] - 2026-12-08

> P58「角色之家整理 + 多角色初版」：把角色之家四页从「能填」改成「填得少、看得见、用得上」，
> 并让她从「一个角色独占整套运行时」变成「最多 3 个角色各跑各的主循环，QQ/B站 归前台那一个」。
> 计划（项目外）`_work/plans/P58-PLAN.md`；证据 `_work/P58/`；**版本号在 R16 收口 bump，本节随 R15 文档先落**；
> 不 tag/push/发布。多角色群聊/角色互聊留给 2.0。

### 总览（P58-R1–R16）

- **R1–R2 角色卡瘦身**：173 字段分**核心 107 / 冷门 66**；冷门且空的**默认隐藏**（当前角色 55 项），
  **已填的 51 条一条不藏**，当前角色默认可见 **118**；`removedFields` 记账 + `userHiddenFields` 区分手动隐藏；
  「显示全部 173 项 / 补全原版」可逆、值一条不删；新角色默认 107；没保存过的新角色也先按核心显示（不写盘）。
- **R3–R4 内心被看见**：`src/inner-inject.js` 首启块 **≤450 字**（焦点 3 条 + 置顶心念 + 情绪一行，实测 331），
  tick/resume 按指纹 `innerInject.sig` **只发变化**（≤250 字）——实测 20 次唤醒内心不变 **注入 0 次**（旧版每次 1115 字盲发）；
  7 天情绪/情感趋势只进页面（`inner-history.jsonl`），页面加「会进提示词 / 只给你看」双色标记。
- **R5–R6 技巧想得起来**：`src/skill-hint.js` 首轮注入本场景书单 **≤7 本**（书号+标题+一句什么时候用，实测 7 本/286 字），
  换场景补该场景、场景触发 ≤3 本，**每会话每本一次 + 6 小时冷却**；技巧页可填 `whenToUse`（≤40 字）、
  按「从没用过 / 用得少」筛选；`home_skill(read)` 才计数；`shared:false`（角色私有）。
- **R7–R9 记忆看得见**：最近记忆分**宽窗 1500 字/16 轮**（≥120 分钟或跨天/刚重启）与**窄窗 300 字/6 轮**（连着聊）；
  页面每层给**三个数**（占用 / 正文 ≈ token / 进上下文 ≈ token，实测真机 1.63 MB / 76,067 tok / 751 tok），
  不再出现「注入 ≈ 0」；索引体检（113/113、10/10）可一键修（先备份）；归档可搜可恢复；
  整理草稿 apply 必须 `reviewedBy` + 逐条 `accepted`，否则 `CONSOLIDATION_REVIEW_REQUIRED`。
- **R10–R13 多角色**：`data/state/fleet.json`（`maxConcurrent` 默认 3、`foregroundId`、`enabled`、`heartbeatMs`、`cost`）；
  令牌反解角色（`request-character.js`，B 不再写进 A 目录）；主循环多实例（`runtime.mains`，`runtime.main` 兼容别名，
  单角色 40 字段逐字不变）；画画/工作任务带 `characterId` 归属、共用串行队列；QQ/B站 **归前台角色**
  （非前台 `FOREGROUND_ONLY`，切前台停并归档会话）；手机端列全部角色、未启用 `MOBILE_MAIN_OFF`「还没开机」。
- **R14–R16 界面与收口**：四页统一「编辑对象」切换器（编辑对象 / 当前角色 / 前台角色三者分开）+ 运行态块 +
  视觉收口（30 张截图 0 溢出，`test-ui-render` 355 项）；R15 文档与门禁、R16 版本 bump/清单/一次重启。

### 三条诚实限制

1. **手机端多角色是最小实现、未真机签收**（R18 待补）：只做「列全部角色 + 未启用提示 + 游标隔离」，群聊/互聊/推送不做。
2. **分账只覆盖主循环 usage**：画画/工作子会话 token 仍只进总额度，页面分账只反映主循环。
3. **「当前角色」与「前台角色」可以不同**：QQ/B站 按 `fleet.foregroundId` 跑，角色之家四页按「编辑对象」读写；
   切前台不切 `current.json`、不动编辑器。

### 文档与门禁（R15）

- 重写 `docs/CHARACTER-HOME.md`（角色卡分层、内心注入、技巧书单、记忆三数/体检/闸门、多角色与三个概念）；
  更新 `docs/FILE-MAP.md`、`docs/ARCHITECTURE.md`（§3.2 角色名册与前台）、`docs/MOBILE.md`（§2.5 多角色 + §5 限制 18 条）、
  `docs/TOOL-NAMING.md`（代际仍 7，动作不算工具）、`docs/VERSIONS.md`、`docs/ACCEPTANCE.md`、
  `docs/CONTEXT-MAP.md`、`docs/SESSION-BRIEF.md`、`docs/ROUNDS.md`、`docs/UI-GEN3-DESIGN.md`。
- 新增 case：`docs/cases/2026-12-08-p58-card-trim.md`、`-inner-skill-visible.md`、`-memory-visibility.md`、
  `-multi-character.md`。

## [1.16.0] - 2026-12-07

> P57「手机端 2 代」：手机端从「局域网里能用的小工具」变成**她的房间**——安卓 App、出门连接、
> 角色列表/私聊/作品/我的、20MB 大图、不抢话、她能看到自己的作品；同时把全库过期说法一次校正。
> 计划（项目外）`_work/plans/P57-PLAN.md`；证据 `_work/P57/`；**真机签收待 R18，本版不 tag/push**。
> 多角色 + 群聊留给 2.0，本版只留数据结构与界面位置。

### 总览（P57-R1–R16）

- **R1–R2 文档真相**：75 条说法逐条核对并修正（DSH `0.2.2-rc.1→rc.5`、node 路径、工具代际 `6→7`、
  真机「未验」→「部分已验证、清单未签收」、限制条数、五子系统与视频/音乐能力页、手机端=她的房间/第二窗口）；
  新增 `scripts/check-doc-claims.mjs`（文档声明 ↔ 代码事实，失败带 file:line）。
- **R3–R5 出门连接**：证明 DSH 自带远程不能承载 3199 网关（方法级 RPC，不是通用 HTTP 代理），选定 Tailscale；
  新增 `mobile.remote.enabled`（默认关）+ `allowTailnet`，只额外放行 `100.64.0.0/10` 与 `fd7a:115c:a1e0::/48`，
  公网仍 403；审计不记 IP；loopback 不是安全边界写进限制；顺带补上 **genzai-paint 漏挂共用硬边界**。
- **R6–R8 安卓壳**：JDK17/Android SDK35 装到仓库外、`android/` 手写 WebView 壳（导航白名单、无多余权限）、
  系统指纹/面容锁（本机开关）、App 内检查更新 + 签名（keystore 在数据根、不进 git）；
  网关新增 `GET /m/api/app/{version,download}` 只读端点。
- **R9–R11 她的房间**：首屏角色列表（私聊/群聊留位）→ 私聊；底部 聊天/作品/我的；工具抽屉收五子系统 + 桥接；
  作品页经加密信封取图；深浅色、三尺寸、配对/等待/被移出/离线四态全部重做；截图 54 张 0 溢出。
- **R12–R14 手感**：图片默认 20MB（硬顶 24MB、超限才压缩）；`mobile.replyWindowMs=3000` 静默合并、
  她正在回时 steer、每轮给她「继续听」的选择；画画命令结果在 main 面回图（2 张/≤2MB）并洗掉本机路径。
- **R15–R16 电脑端 + 兼容**：电脑端四块（房间总开关/我的设备/安全检查/大白话说明）+ 安卓壳更新行 + 设备在线/改名；
  1.15.0→1.16.0 已配对设备不重配、协议 v1 不变、旧 PWA 缓存页不炸、8MB 老图仍可、缺新配置键读默认。

### P57-R18-fix2 真机签收修复（大图给模型 / 壳齿轮，1.16.0 内，未 tag）

- **现象**：手机发一张 6.18MB 的图，上传成功、聊天记录也有，但她收到的是
  「image unavailable: Maximum call stack size exceeded」——图没进模型；另外安卓壳右上角
  和网页「工具」齿轮叠在一起，点不到工具开关。
- **根因**：DSH 的 MCP 图片准入用 `^(?:[A-Za-z0-9+/]{4})*(?:…)?$` 校验 base64，长度超过约 2.7MB 时
  V8 抛 RangeError（实测 2.67MB 通过、5.33MB 抛），官方压缩发生在校验之后；壳齿轮在 `top|end` 压住了网页齿轮。
- **修法**：新增 `src/vision-image.js`——超过约 1.8MB 的原图先用 ffmpeg 缩成 JPEG 预览（长边 ≤1600、
  缓存在 `<数据根>/cache/mobile-vision/`）再交给模型；原图仍留在 `uploads/`。MCP 侧只换“给模型看”的那份，
  正文注明「压缩预览」。壳齿轮下移到网页顶栏下方（`marginTop 64dp`、40dp、alpha 0.3），右上角还给工具抽屉；
  壳 UA 追加 `GenzaiShell/<version>`（以后网页可据此显示 App 专属入口）。
- **门禁**：新增 `test-mobile-vision-image` **17 断言**（阈值/坏图/真 ffmpeg 缩图/缓存命中）；全量见 R18 收口。

### P57-R18-fix1 真机签收修复（1.16.0 内，未 tag）

- **现象**：电脑端「复制链接」只复制到 `http://192.168.1.105:3199/m/`（不带 `#pair=`），发到手机上
  没有配对信息；手机相机扫码只会用浏览器打开、配的是浏览器，App 永远配不上。
- **修法**：新增只读动作 `pair-link`——只在主人点「复制链接」时把最近一次配对链接（含一次性 `#pair=`）交回；
  `pair`/`regen` 的响应仍然**不含** secret（原不变量保留）；确认/取消/全部踢出后清空；不写审计、不进日志。
  页面文案改成「相机扫码=浏览器；装 App 用复制链接」。
- **顺手**：最近事件里正常的「换会话钥匙（`MOBILE_SESSION_REPLACED`/`EXPIRED`）」不再显示红色「失败」，
  改中性「已换新」（真故障才红）。
- **门禁**：`test-mobile-desktop-ui` 钉住 pair-link=二维码内容、pair 仍无 secret、中性徽标；其余照旧。

### P57-R15–R16 电脑端「她的房间管理」+ 1.15.0→1.16.0 升级兼容

- **现象**：电脑端「系统 → 手机端」还是五张网关技术卡（加密算法/IndexedDB/审计代码/字节数），主人看不出
  「在家怎么连、出门怎么连、出问题先看哪」；设备没有在线/离线、不能改名；安卓壳更新信息只能翻文件。
  同时 1.16.0（P57 二代）必须证明已配对的手机不用重配、旧 PWA 缓存页不炸。
- **电脑端四块（R15）**：房间总开关（打开/关掉、端口就地改、门禁一句、现在在哪、出门连接
  `remote.enabled`/`allowTailnet`、在家/出门地址、复制地址、最近一次启动错误）/ 我的设备（配对码二维码 +
  复制链接、6 位确认码、设备在线点 + 最后在线 + 改名 + 撤销 + 全部踢出）/ 安全检查（一键自检五行、
  测试连接、最近事件只显示事件/结果/时间、去「安全与隐私」）/ 大白话说明（在家/出门（Tailscale）/出问题/隐私，
  系统锁只在 App 本机）。技术参数收进底部「高级参数（技术细节）」折叠。2×2 同宽等高、1100 单列。
- **安卓壳更新行（R15）**：「我的设备」卡底一条：版本 · 大小 · SHA-256 短码 · 复制下载地址；
  后端 `GET /api/mobile` 新增 `app`（只读 `version.json` 的版本/大小/哈希，不回路径/文件名）与设备 `online`；
  `POST` 只新增 `rename`（只改显示名，审计 `mobile-rename`）。原有动作（启停/生成/确认/撤销/全部踢出/改端口/测试连接）一个不少。
- **升级兼容（R16）**：`data/mobile/` 零迁移——已配对设备用原钥匙直接握手、服务端身份不轮换；
  协议 `v:1` 握手/信封不变、新动作只追加；旧 PWA 的 `status`/`sync`/`send` 与 `{action:'download', id:imageId}` 照旧；
  旧 `bridge.json` 缺 `mobile.remote`/`replyWindowMs` 时读默认（关 / 3000ms），已有 `port`/8MB 图片上限不改，
  保存只替换 `mobile` 块（DPAPI 密文原样）；8MB 老图仍可上传下载；`home_mobile_send` 工具代际仍 7、只在 main。
- **门禁**：`test-mobile-desktop-ui` **217 断言**（四块/更新行/折叠参数/在线/改名/布局矩阵/装配/路由契约）；
  新增 `scripts/test-mobile-upgrade.mjs` **109 断言**（旧设备不重配/协议 v1/旧页聊天收图/缺新配置键归一/8MB 老图/
  home_mobile_send 不变/新页面字段可选）；build-client / ui-build / client-scope / ui-render **270** / ui-css 绿。
  全量 `test-audit` 与清单独立在 R17 收口。**不 bump、不 tag/push/发布。**
- **截图**：项目外 `_work/P57/R15-ui/`（`live/`、`mock/`、`themes/{light,dark}/` 各 1440/1100/1920，
  0 横向溢出；`ui-tabs`/`ui-themes` 新增 `--mock-mobile` 与手机页自动点「一键自检」）。
- **文档**：[`docs/MOBILE.md`](docs/MOBILE.md) §2/§4.2/§6.1/§9、[`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) §4/§4.1、
  [`docs/UI-GEN3-DESIGN.md`](docs/UI-GEN3-DESIGN.md) §4、[`docs/FILE-MAP.md`](docs/FILE-MAP.md)；
  case [`docs/cases/2026-12-07-p57-r15-r16-desktop.md`](docs/cases/2026-12-07-p57-r15-r16-desktop.md)。

### P57-R12–R14 手机端「手感」

- **现象**：主人说「图大就发不了」「话没说完就回了」「她看不到自己画的画」。
- **大图（R12）**：明文图片默认 **20MB**、硬顶 **24MB**，密文上传 **24MB+64KB**；手机默认发原图，
  只有超上限或长边 >8192 才用 canvas 逐级降质压缩（输入岛显示进度、失败可重试）；她→手机同步放到 20MB；
  上传超时 60 秒。`mobile.imageMaxBytes` 默认 20971520。
- **回话节奏（R13）**：新增 `mobile.replyWindowMs`（默认 3000、1000–10000）；`src/mobile/pacing.js`
  按设备缓冲，每条重置窗口，窗口到合并一轮（正文「连着说了 N 条」），超 8 条/4000 字立即发；
  她正在回时走同一个 `sendOwner` → steer，不另排队；主循环关仍回 `MOBILE_MAIN_OFF`；
  手机显示「她在听…」/「她正在想…」（状态来自服务端 `status.pacing`）。QQ 不受影响。
  配对页文案改为「在家 Wi-Fi 或已开的出门连接下有效」。
- **她看作品（R14）**：`home_command` 的画画命令结果在 **main** 面把 `result.artifacts` 读成
  MCP image 块（最多 2 张、每张 ≤2MB；超了跳过并说明），正文里的绝对路径换成「（成片 N）」；
  paint/bili 子会话不变；不新增工具、不 bump 工具代际。
- **门禁**：新增 `test-mobile-pacing`（127 断言）、`test-works-visible`（64 断言）；
  `test-mobile-media` 扩 20MB/24MB/密文体量/超时/压缩决策；`test-mobile-ui` 补文案与状态位断言。
  全量 `test-audit` 见 R17 收口。**不 bump、不 tag/push/发布。**
- **case**：[`docs/cases/2026-12-07-p57-r12-r14-touch.md`](docs/cases/2026-12-07-p57-r12-r14-touch.md)。

### P57-R9–R11 手机端「她的房间」界面

- **现象**：P56 第一代手机端是「三页签工具页」（聊天/开关/我的），首屏没有角色列表，开关和桥接与聊天平级；
  主人要的是「像 QQ 一样的房间」，参考 DSH 的对称和克制。
- **界面**：首屏角色列表（私聊里她一张卡：头像/名字/最后一句/未读点/在线点；群聊留位「群聊 2.0 开放」）→
  私聊页；底部导航 **聊天 / 作品 / 我的**；五子系统 + QQ 桥接收进右上角工具抽屉（沿用白名单与二次确认，无新动作）。
  我的页写「我的设备」，连接方式显示在家/出门/未开；系统锁指向 App 右上角齿轮。
- **设计系统**：全部走 CSS 变量（`--dsw-alias-*` 带 fallback）、4px 栅格、圆角 6/10/12、低饱和细边框；
  深浅两套、字号三档；360/390/430 三尺寸 0 横向溢出；44px 触控目标；顶栏 57px。
- **作品（只读）**：`works.list` 加密信封动作归一 `data/paint/library.json` / `data/video/clips` /
  `data/music/notes.jsonl`；媒体只按服务端 opaque id 走 `POST /m/api/download {worksId}` 的原始密文，
  手机端解密成 blob 再显示（不拼带 token 的明文 URL）；头像走只读 `GET /m/avatar.png`（只服务 `assets/deepseek娘.png`）。
- **门禁**：`test-mobile-works` 80 断言；`test-mobile-ui` 364；`test-p56-mobile-e2e` 65；`test-mobile-security` 713；
  `mobile-ui-shot` 五屏 + 配对/等待/被移出/离线四态 × 三尺寸 × 深浅 = 54 张、0 溢出。**不 bump、不 tag/push/发布**。
- **文档**：[`docs/MOBILE.md`](docs/MOBILE.md) §2/§8 按新界面重写；[`docs/cases/2026-12-07-p57-r9-r11-mobile-room.md`](docs/cases/2026-12-07-p57-r9-r11-mobile-room.md)。

## [1.15.0] - 2026-12-07

### P56 手机端：局域网 PWA + 加密网关 + 白名单控制面（R1–R13 完成；1.15.0 收口）
- **现象**：主人希望手机在同一 Wi-Fi 下和她聊天、发图、开关五子系统/QQ 桥接；旧版本没有手机入口。
  约束：默认关闭、只私网、无 TLS、不能给手机新增危险工具、手机丢了能撤销。
- **功能**：默认关闭的 `mobile-gateway`（端口 3199，`mobile.enabled=false` 不监听/不建 `data/mobile`）+
  PWA（`/m/`，三页签聊天/开关/我的）+ 电脑端「系统 → 手机端」五卡；二维码配对（`url#pair=`）→
  手机只建 pending → 两端各自算 **6 位码** 人工比对 → 电脑确认 → X-Wing/Ed25519 握手 → SSE/加密信封；
  聊天进**同一条主循环**（`send/sync/status/ack`），图片双向（手机→电脑上传；她→手机 `home_mobile_send`，
  只 main、只发命令产物、四道锁）；控制面只五子系统 + QQ 桥接启停/重启（`STOP_MAIN`/`STOP_BRIDGE`/
  `RESTART_BRIDGE`）；撤销带 Ed25519 签名 notice，手机验签通过才清缓存。
- **安全（R11）**：修复高危配对引导 MITM（手机本地重算 pairCode + 服务端拒绝同票换设备公钥）；
  中危：`pair/status` 限流按 IP、未知会话匿名限流、同 sid 重开 SSE 关旧连接且不被旧 close detach、
  soft 确认显式、pending→active 受 maxDevices 约束；攻击对抗 **632 断言**。
- **限制（照 `docs/MOBILE.md` §5）**：无 TLS（元数据可见）、PWA 钥匙在 IndexedDB（非硬件隔离）、
  撤销需下次联网、多设备互看图片、同 imageId 可覆盖、会话级 DoS 残留、无 Service Worker/离线/后台通知、
  只局域网、真机覆盖不全（已验部分见 `_work/P56/REAL-DEVICE.md`；完整清单未签收）。
- **真机首启修复（P56-fix，2026-12-07 12:14）**：手机 API 不再每次同步解 QQ 的 DPAPI 秘密
  （启用从 4.7s/2.4s 的阻塞降到只写 `bridge.json` 的 `mobile` 块）；已开/已关再点不重建，
  避免清掉未确认 pending；enable/disable 走 `saveMobileConfig`，settings 仍保留 stamps 冲突检查。
- **页面自动刷新（P56-fix2）**：电脑端「系统 → 手机端」每 2 秒静默刷新待确认/设备/最后在线
  （页面隐藏时停），手机扫码后不用再手动刷新。
- **门禁**：全量 **585/585**；手机专项含 `test-mobile-security` 632；UI 五件；installer `--check`；
  清单 **1615 / 0 问题**；doc-links/术语/个人路径/编码/pwsh-safety 绿；版本 **1.15.0**（R13 收口）；
  真机部分已验证、完整清单未签收（按 `_work/P56/PHONE-CHECK.md` 补签）；不 tag/push/发布。
- **文档**：[`docs/MOBILE.md`](docs/MOBILE.md)、[`docs/MOBILE-PROTOCOL.md`](docs/MOBILE-PROTOCOL.md)、
  [`docs/cases/2026-12-07-p56-mobile.md`](docs/cases/2026-12-07-p56-mobile.md)；真机清单 `_work/P56/PHONE-CHECK.md`。

## [1.14.0] - 2026-12-06

### P55 事件树梳理 + 场景模型 + 角色侧瘦身（R1–R11 完成，2026-12-06 收口 1.14.0）

- **现象**：五个面的唤醒原因、注入段、工具面没有一张总图；QQ 16 个唤醒原因只有 6 个有专属段，最高频的私聊/@/关键词/拍一拍都落 46 字兜底；提示词页把 `qq:reason:*`/`bili:*`/`main:resident` 内部键直接露给用户，还有 3 个没有段认领的空事件；`proactiveCheck` 没人调度但段/UI/测试还在；注册表 111 段里 11 个退役段、两套布局逻辑、运行时还背着 v6→v38 旧迁移链和 9 个 legacy 哈希文件。同类账号在 QQ 提示词里占一行【鱼群保护】，但真正拦人的是代码；QQ/B站 两套配置分散。主循环每次 tick 重发约 2.8k 字完整骨架。
- **事件树（R1–R2，只读）**：`_work/P55/EVENT-MAP.md`（总图 + 五面逐项表 + wait 10 事件 + QQ reason 映射 + 成本矩阵）与 `DEAD-BRANCHES.md`（每条死枝带证据/建议/风险/验证）；R2 把 8 条待核全部核掉，成本实测最贵 `bili-steps` 986 / `qq-takeover` 896 / `main-checklist` 599。
- **瘦身（R3/R4/R10/R10b/R10c）**：运行时模式固定 `reserved2` 常量，`chat`/`reserved`/`closed-agent` 分支与每 5 秒读模式删除，旧值启动时一次性迁移（备份+审计）；旧社交状态机/chat 上下文/生物钟/`proactiveTimer`/`slangQuery`/`slangSubmit` 全删（用户 `data/config.json` 旧键保留但不再读）；11 个退役段定义/类型/九节引用删除；registry **39 / 100 段 / 类型 36-2-41-16-5**；默认布局 main 19 / qq 28 / bili 42 / work 23 / paint 17；9 个 `prompt-legacy-*` + 5 个旧迁移 helper + 22 个旧迁移测试移到 `scripts/legacy/`，运行时不再 import；更老 store 走离线 `scripts/upgrade-prompt-modules.mjs`（v6–v39，写前 `.pre-p55.bak`）。
- **会话技巧（R5/R6）**：新增 `src/qq-notes.js`，每个群/每个私聊对象一份 Markdown（`data/characters/<id>/qq-notes/`，词义/口癖/备注，8KB/200 条、原子写、删除归档）；新增 `home_qq_note`（只在 `main`+`qq`，同 key 读写、异 key 403、控制台只读，工具代际 5→6）；新增 QQ 段 `qq-notes`（167 字，空状态也注入，一行截 320 字）；QQ 页「本会话技巧」只读卡 + 查看弹层。没有新会话、不自动扫消息。
- **同类账号（R7）**：QQ 提示词删掉【鱼群保护】行，入站/唤醒/发送三处硬拦完全保留（`FISH_GUARD_SEND_BLOCK`）；新增全局段 `backend-capabilities`（456 字 / 7 条：同类账号/唤醒限频/Token 限额/发信闸门/群规/补历史/记忆隔离，只写真实 code）；配置收进「系统 → 同类账号保护」独立页（QQ/B站 两张卡 + 两列参数 + 最近触发表），QQ/B站 原页留指针；B站 判定/聚拢/点赞算法 0 改动。
- **场景与首次/续接（R8/R9）**：新增 `src/prompt-scenarios.js`，五面 **25 个场景**（main 2 / qq 5 / bili 11 / work 6 / paint 1），页面只露中文名；QQ 事件收 4 类（首次/被叫/定时/补历史 + 兜底），删 6 个旧 reason 段、加 3 个新段；段元数据加 `turn`（first/continue/both），新增仅续接段 `spine-continue`；主循环 tick **452 字**（首启 3531）、QQ 续接 **913 字**（真实角色约 1466）、B站 **246 字**、画画 **588 字**；工作永远首次、长度不变；提示词页加「首次/续接」开关。
- **数据/迁移**：当前角色 registry 30→39（应用后 19/28/41/23/17），迁移前整份备份在 `_work/P55/backup/2026-12-06T11-33-37Z/`，角色目录留 `prompt-modules.pre-p55.bak`；`main-pointer` 正文并入 `spine-address-book` 并标「迁移自 main-pointer」。
- **门禁/状态**：全量 `test-audit` **574/574**（迁移测试移入 `scripts/legacy/` 后 gate 计数从 596 降到 574，22 个 legacy 测试手动跑）；UI 五件绿（render **270**）；`test-pwsh-safety` 0；`install.mjs --check` 0；`release-manifest --verify-ref HEAD` 0 问题；doc-links/术语/个人路径绿；`git status` 干净。**版本 1.14.0 收口（不 tag/push/发布）；真机 UI/QQ 细项按 `_work/P55/MORNING-2.md` 抽查。**
- **case**：[`docs/cases/2026-12-06-p55-event-map.md`](docs/cases/2026-12-06-p55-event-map.md)、[`docs/cases/2026-12-06-p55-qq-notes.md`](docs/cases/2026-12-06-p55-qq-notes.md)、[`docs/cases/2026-12-06-p55-same-account-scenario.md`](docs/cases/2026-12-06-p55-same-account-scenario.md)。
- **重启②（2026-12-06 21:30）**：工具代际 **5→6**；主循环旧会话按代际归档、新会话 bootstrap **3674 字**；桥接 3100 正常、模式固定 `reserved2`；`GET /api/socialV2/qq-note?action=list` 控制台 **200**（0 条）、宿主新路由已注册。主人确认收口 **1.14.0**（2026-12-06）；真机 UI/QQ 细项（场景页 / QQ 4 事件 / 首次续接 / 技巧卡读写 / 同类账号页 / 三尺寸）按 MORNING-2 抽查，不 tag/push。

## [1.13.0] - 2026-12-06

### P54 可靠性补底 + 视频二期 + 音乐独立页（R1–R14 完成，2026-12-06 收口 1.13.0）

- **现象**：有结果的 `running` 单没人收（0166 挂了 9 小时，主循环睡不实）；主循环卡在长 wait 时叫不醒；wait/唤醒没有账；交接只有按钮没有看板。视频只会看、不能问/找/剪；本地视频只有只读列表；没有高光剪辑。音乐塞在视频页右栏、数据在 `data/video/music`；没有说话人分离、音乐情绪/乐器、音频 LLM、流式、多语言、TTS 联动。
- **可靠性（R2/R3）**：`reclaimStaleRunning`（running+有结果+空闲≥阈值→done，qq/bili 30min、main 60、paint 90、work 0）；`turn-watchdog`（wait 2×timeout+60s / 非 wait 12min，safe 默认开、restart 默认关）；`wait-stats`（calls/wakes/timeouts/manual/bySource）；`/work.reliability` + `POST /subsystems reclaim|recover-turn|handoff`；工作页命令表七列固定 grid + 已回收徽标 + 「收」；开关页可靠性卡 + 交接看板四行。
- **视频（R4–R7）**：`video ask` 只产证据（`LINES:`/`FRAME:`/`STATS:`），主循环/B站 拿证据 + MCP 回图自己回答；宿主 `/video ask` 用 `modelComplete` 给页面「试问」；`data/video/library.json` 片库（scan/add-watch/标签/合集/搜索/回收站）；`video clips` 高光（3s 窗/15–45s/短片自适应/ffmpeg 重编码/封面/meta）；视频页 4 卡 + 显存条 + 四页签（片库/问答/高光/设置）；`/video/media` 根守门。B站 直剪明确 `CLIPS_SOURCE_LOCAL_ONLY`。
- **音乐（R8–R11）**：新「技能 → 音乐」页（4 卡 + 左库右设 + 底服务 + 共用显存条）；`music.*` 22 键 + 旧 `video.music.*` 只读回退；`data/music` 复制迁移 9 文件/8,959B、verify 0、旧根保留；说话人分离 46.5MB（CPU 0 显存，16s 双人 2 人/4 段/3.4–3.6s）；CLAP 60 条词表（情绪20/乐器20/流派10/场景10）top3；Qwen2-Audio 7B 4bit 独立 `venv-qwen`（15.65GB；加载 43s、推理 4.57s、峰值 5,964MiB；默认关/voice 租约/空闲卸载/OOM 退 CLAP）；流式 zipformer 27.8MB（首 PARTIAL 1.0–1.3s、CPU 0 显存）；六语言不静默降级；TTS 念笔记 + `/music/media` 只开 `tts/`。
- **前端（R12）**：视频/音乐/工作/开关四页 × 1440/1100/1920 × 浅深 24 张 0 溢出；工作命令表固定 grid（1100 两行、列差 0px）；视频页模型清单只留视频模型；音乐页 1100 单列；开关页可靠性/交接与上下文表同宽 384px；死 CSS 3 条/178B、死 class 7 个；顶栏 19 页几何一致。
- **影响面**：B站 页 `10-bili.js` 始终零改动（sha256 未变）；视频/音乐仍是能力页，不是第六个子系统；旧 `data/video/music`、`data/shots`、`data/videos` 全保留；Qwen2-Audio/TTS/流式/说话人/云端 ASR 都只在显式调用时启动，空载 0 进程/0 显存。
- **门禁/状态**：全量 **584/584**；UI 五件（render 269 断言）；installer `--check` 0；清单 **1476 文件 0 问题**；doc-links/术语/个人路径/编码/pwsh-safety 绿；`git status` 干净；版本 **1.13.0**；**不 tag/push/发布**。
- **R14 真机/收口（2026-12-06）**：12:59 完全重启后 `TOOL_GENERATION` 4→5，旧主循环会话归档、新会话 `mxbdgo90`；角色在真实会话里已用 `home_music`：`status` 看到 Qwen2-Audio 运行（5,972MiB）、CLAP 就绪（native, 588.1MB），并跑了两段 `deep`（20–60s / 55–80s）拿到乐器/情绪/氛围；随后继续 B站 视频分析（0177–0187），全程只看不互动、材料不足明说、机器描述重复时不当证据。主循环 wait 75 次/叫醒 69 次/超时 5 次/0 错误，0177–0187 全 done、无僵尸单；上下文 174,893/300k。TTS 真合成仍未验（本机 8765 是视频边车不是 voxd）；Qwen 峰值 7.8/8.15GiB，空闲 10 分钟自动卸。
- **已知未验/限制**：TTS 本机 8765 无 voxd（`MUSIC_TTS_DOWN`）；Qwen2-Audio 8GB 余量小（峰值 ~7.8/8.15GB）；流式 zh-14M 对歌声/口音弱；B站 不能直剪（先下载到本地）；说话人未知人数阈值保守；CLAP 首次加载 15–48s（热后 0.3–1s）；主循环页面 `heartbeatText` 仍显示 12/5 旧文案（heartbeatAt 正常，属显示小问题）。
- **R14 修复（CLAP 原生 + 角色 home_music）**：laion-clap 与 torch 2.15/transformers 4.57 不兼容（`weights_only`/RoBERTa `position_ids`/`get_*_embedding` 签名），四组语义标签实际不可用；改用 `transformers.ClapModel/ClapProcessor` + `laion/clap-htsat-unfused`（8 文件 / 617,895,823 B 到 `models/clap-native`，manifest+sha256），旧 1.86GB 权重保留 fallback；固定 10s 窗口消掉 `rand_trunc` 随机性，返回全部 60 条分数（原 top12 会缺乐器/场景组）；真跑 30s 歌 **情绪 治愈/欢快/希望、乐器 人声/长笛/钢琴、流派 流行/摇滚/古风、场景 夜晚/睡前/开车**，首载 15.7s、热后 0.35–0.99s、峰值 1,041MiB。新增角色工具 **`home_music`**（status/deep/speak/stop，只给 main/bili，`TOOL_GENERATION` 4→5）：宿主新增 `music-api.js` + `src/music-tool.js`，`deep` 由宿主解析 BV/本地文件名并抽 30s wav，自动 `deepStart`（voice 租约）；`deepListen`/`tts` 默认开但只在调用时加载，空载 0 进程/0 显存。真跑 Qwen2-Audio：**加载 55.3s、推理 3.85s、deep 全链路 6.9s、nvidia-smi 峰值 7,838–7,882/8,151MiB**，输出情绪=悲伤/乐器=钢琴、小提琴/流派=古典；修掉模型转义 JSON 导致解析失败的 bug（`parse_json_reply` 支持双层字符串/`\"`/围栏/废话，instruments/genre 字符串归一数组）。TTS 当前 8765 是视频边车，真实返回 `MUSIC_TTS_DOWN`。提示词 registry 37→38（两条清单加 home_music），只清 v37 出厂覆盖；新增 `test-home-music-tool` 70 项 / `test-prompt-migration-v37`。全量 **584/584**；UI 五件绿（build 31 模块 / 1,317,729 B）。
- **case**：[`docs/cases/2026-12-06-p54-reliability.md`](docs/cases/2026-12-06-p54-reliability.md)、[`docs/cases/2026-12-06-p54-video-ask-library-clips.md`](docs/cases/2026-12-06-p54-video-ask-library-clips.md)、[`docs/cases/2026-12-06-p54-music-page-voice.md`](docs/cases/2026-12-06-p54-music-page-voice.md)、[`docs/cases/2026-12-06-p54-r14-clap-native-home-music.md`](docs/cases/2026-12-06-p54-r14-clap-native-home-music.md)。

## [1.12.0] - 2026-12-05

### P53 视频技能页 + 本地耳朵/音乐（R1–R13 完成，2026-12-05 收口 1.12.0）

- **现象**：看片逻辑焊在 `bili-watch.mjs`（1,053 行）里，没有片源 adapter；她只有 TTS 没有耳朵，没字幕的片只剩画面；音乐只能靠字幕猜，分不清唱/说/BGM；没有「视频」技能页/`/video` 状态；B站 数据只有旧根、换根会一刀切；画画与本地 7B 同时跑会抢 8GB 显存；Ollama 启动方式与弹窗没有实测口径。
- **修法**：看片拆成 `tools/lib/video/*`（B站/本地只是 adapter）+ `video_cli`（只给 main/bili）+ 宿主 `/video` + 「技能 → 视频」页四卡/模型/开关/服务；数据走 `data/video/` 新根，旧 `data/shots`/`data/videos`/history 只复制不删、`GENZAI_VIDEO_LEGACY=1` 回退；耳朵默认 SenseVoice（CPU、0 显存、常驻 8766），Qwen3-ASR bf16 边车按需，云端默认关且只认 key 引用名；音乐加 librosa 标签/Demucs 按需/fpcalc+AcoustID/AI 歌材料与 ≤500 字笔记；新增 `lib/gpu-lease.js`（文件锁/TTL/僵尸/voice>paint>llm 排队/不抢占）+ 画画 OOM `/free` 重试 + 本地文字租约/回退 + Ollama 先探活、默认 `serve`（本机 0 控制台；`tray/auto` 可选）；视频页显存卡显示租约/Ollama/最近 OOM 与手动释放；提示词 registry 35→36 只加 `video_cli` 分工与“听懂 ≤500 字”。
- **R13 真机（2026-12-05 21:22/21:35 两次重启）**：宿主 **1.11.0**、`/video` 200；AI 歌主模型 3 首 **448/357/348 字**，材料外英文歌词/流派未复现；`video listen` 4s **2.1s**；`video music` 129.2 BPM/F；B站 `watch-video` **11.0s**、`STATS bytes=333006`；工具页按权限 **63 / 61 / main 16 / bili 16**；租约写 `data/state/gpu-lease.json`、事件写 `data/video/logs/gpu-events.jsonl`，仓库根不再出现 `video/`；笔记去重加 model 维度（换主模型可重写），页面最近 3 条已换主模型。
- **影响面**：B站 页与 `bili_cli` 命令不变（`10-bili.js` diff 为空），「视频」仍是能力页不是第六个子系统；B站 看片默认路径不变（只有无字幕自动听、显式 `--asr`/`video listen` 才走耳朵）；旧数据全保留；新增开关 `video.gpu.lease=false` 可整段关租约，Ollama 可 `launchMode:'serve'|'tray'|'auto'`。
- **门禁/状态**：全量 **560/560**；UI 五件；installer `--check` 0；清单 **1421 文件 0 问题**；`git status` 干净；**不 tag/push/发布**。
- **R13-fix：控制台消息叫不醒 wait + 命令表入口（2026-12-05 真机后）**：主循环卡在 `home_subsystem(wait)` 时，控制台消息走 `steer/queue` 成功但不再写 `mainWakeAt`；若 `mainWaitingSince` 因上一次 wait 的 `fetch failed` 被清掉，wait 不提前醒，只能等 7 分钟超时。现在 `steer/queue` 成功也补写 wake，`wait` 只认本次开始前 5 秒内的 wake（陈旧值不误报 `manual`）；`test-subsystems-wait` 补用例。工作页把「全部命令」提到最上面、默认展开、改名「命令表（全部系统）」，QQ/B站/主循环/工作/画画 的活跃单都能直接取消。**未 bump、未 tag/push**；唤醒修复生效需重启桥接 + DSH，命令表刷新客户端即可。
- **已知未验/限制**：画画 + ASR 真机 0 OOM（本机 ComfyUI 8188 自定义节点起不来）；AcoustID 用户 key 当前被服务端判为无效，5 首正式发行歌真查未跑；CLAP 权重 1.86GB 未下载；Ollama 0 控制台只对本机 0.40.20-rc1 实测。

## [1.11.0] - 2026-12-05

### P52 记忆升级与角色运行流畅度（R1–R16 完成，收口 1.11.0）

- **会话继承不再重发全量**：主循环同 id re-enable 只发 **399/409 字**续接（原来每次 2781 字 bootstrap）；B站 续接 **281/286/536 字**（原来 9050/4066/4814）；画画 441 字；QQ 续聊保持 283–657。`ensureSession` 区分 `created/revived/inherited/contextSeen`，`bootstrapDecision` 不再把“inspect 抖动后 create 复活”误判成新会话；正常启停不建新会话、主循环不结束回合。
- **最近记忆自动进上下文**：派生的 `renderRecentMemorySections`（无新存储）进主循环 wait 全部分支/tick/resume（6 轮/503 字，resume 903 字）、QQ 主人私聊续聊/steer（5 轮/435 字，最终 1416 字）、B站 事件/唤醒（4 轮/412 字，短提示 674 字）；可见性沿用现有 scope（主循环 all、工作排除 console、QQ 主人私聊+console、B站 bili/bili-dm、群聊/公开不注入）。
- **口头承诺不再丢**：`src/qq-promise.js` 在“记录 self 消息”和 `qq_close_conversation` 两处检测；命中且本轮没 ask/信箱 → 用现有信箱留一封 + close 返回 `409 QQ_PROMISE_UNREPORTED`（大白话 hint），同一消息第二次放行；`socialV2.promiseGuard` 默认开；群聊/普通私聊不拦。修掉裸“等我”误报（“等我一下”不再算承诺）。P52-F2 补动作型兜底（“我让/派/叫 … 去看/看看/查/弄/写/做”，16 字内），排除“我让你/您去看/引用/纯问句”。
- **QQ 一体最近动静（P52-F2）**：`renderRecentMemorySections` 的 owner 模式加 B站公开活动（`bili`），`bili-dm` 只收 `isOwner` 消息；`home_memory_deep(layer="checklist")` 的 QQ 主人清单同样能看到 bili，头改“主人的私聊 + 别处最近”；群聊/普通私聊仍不注入。`self-unity`/`qq-checklist`/`bili-checklist`/`qq-takeover` 去掉“别处记忆读不到/要申请”旧口径（registry 34，只清逐字等于 v33 出厂的覆盖，用户改文保留）。
- **输出纪律**：`self-unity`/`main-checklist`/`qq-checklist`（registry 31）明确“正文主人看不到；正常不回正文，要说话用工具；处理完继续 wait；只有运行错误才留一行”；`plain-text-turn` 遥测诊断（不阻断）。
- **短时不再零散**：短时页按“本地日+场景”把 1–2 条轮次收进“当日流水”折叠组（`memoryUi.shortCompact` 默认开）；1–2 条独立卡从 **43.2%→12.9%**；清单同场景同日 ≤2 条合并一行；原始记录/轮次 id/清晰度不动。记忆页胶囊行上移至页头，切页 Y **Δ=0**（原 129/130），四页签/四卡/瞬时终端保留。
- **B站 短时记得住内容**：观看记录补 **BV/UP/分类/看点**（看点取 `shots/subs/<BV>-lines.json`，不读图片，≤300 字，`isSelf`），旧 30 条已补 BV（备份可回滚）；评论/动态/分享/回复 `--go` 成功后原话进短时；`bili-tools` 加“看完写一句（`home_memory_deep(add-long)`，scope 自动 bili）”（registry 32）。
- **检索做减法**：`src/memory-search.js` 停用词/单字、时间词翻日期、别名、字段权重 × 新近度、同事件合并；接长时/关键/短时 q；10 个固定查询前 3 条相关 **10/10**，10k 条排序 62ms。
- **整理层与认识层**：`characterHome.memoryConsolidation`（每周 3 点后/8 条/4800 字/120s/30 天）由 supervisor 定时用**本地模型 0 元**出草稿到 `_work/consolidation`，现有信箱通知主循环；`home_memory_deep(action="consolidate")` 的 list/read/apply/reject，主循环审后写长时/关键 + 固定技巧页《我现在怎么看》（判断/依据/改动记录/上次自测，四类读者，群聊不给），旧正文备份；失败不回退云端。
- **去鱼八股轻量**：`scripts/analyze-tone.mjs` 统计真实 613 条 self/2332 句、八股 66 次（每百句 2.8）、最高“收到”37；`qq-expression` 加提醒（registry 33）；不换模型、不事后改写。
- **门禁**：全量 **538/538**；UI 五件绿；installer `--check` 0；清单 **1352 文件 0 问题**；`test-pwsh-safety` 0；`git status` 干净。**R15 真机 14/14 PASS；R16 bump 1.11.0；不 tag/push/发布。**
- **数据**：B站 旧短时补 BV 已 apply（782 行不变/id/at 全同/30 行 text 变，备份 `_work/memory-backup/2026-12-04T17-10-32-814Z/`）；C 的非门禁 `test-bili-memory` 曾重写 `data/state/bili-memory*`，已从 22:33 备份恢复（当前备份 `data/backups/bili-memory-p52-20261205-011002/`）。

### P52 修复（F1–F6，2026-12-05 R15 真机后；随 1.11.0 收口）

- **B站 命令截断（F1）**：`wakeForCommand` 的 `.slice(0,2000)` 把 4921 字完整命令截成 2000，B站 用户消息无 0163/BV；已改为完整上限 8000，命令领行 `【本次命令·最高优先】id/BV/目标` 放最前；已 primed 普通命令仍走 941 字短提示，未 primed/换段走 5230 字完整提示。`buildBiliCommandPrompt`/`buildBiliResumePrompt`/`buildBiliEventPrompt`/`wakePrompt` 传 `characterName/owner`，不再出现 `（未提供）`；B站 `ensureSession` 的 339B 空壳会归档不删；启动后对 running 无心跳 >5min 的 B站命令自动重派一次（0163 重启后重试）。
- **QQ 一体（F2）**：QQ 主人私聊的 recent 与短时清单纳入 B站 公开活动（`bili-dm` 只收主人自己的），群聊/普通私聊不注入；`self-unity`/`qq-checklist`/`bili-checklist`/`qq-takeover` 去掉“看不到/要申请”旧口径；registry 34；`qq-promise` 增加“我让/我派/叫…去看/看看/查/弄”动作型承诺。真实 continuation 约 1471 字（≤1500）。
- **整理层（F3）**：本地 7B 只抽带 `source` 的事实（review 需对上原文），不再写 `thought/selfView`；无 source/无证据丢弃，低质标 `lowQuality`；`self-view` 由主循环手写，apply 只在有 `editedSelfView` 时写认识页。真实本地试跑 35.1s/4 有效/0 dropped。
- **主循环/命令（F4）**：`clearInbox/cancel` 统一传 `AbortSignal`，`throwIfAborted` 只记失败不挡 resume；resume 回写 `lastMainPromptAt/mainPromptDay/mainPromptCount`、kernel `resuming→waiting`；`reapStaleCommands` 把 running 无心跳 >24h 标 cancelled（保留 goal/result）；10 条旧 QQ 单已清，0163 保留待重派。
- **旧 B站 短时（F5）**：`backfill-bili-short-content.mjs` 给 16 条旧记录补看点（11 条字幕 + 5 条“画面 N 格分镜”），14 条无字幕/格数跳过；id/at/行数不变；备份 `_work/memory-backup/2026-12-05T04-50-09-187Z/`。
- **数据修复**：真实 `qq-checklist` 第 8 句旧口径已行级替换（备份 `data/backups/prompt-modules-p52-2026-12-05T04-14-05-702Z/`）；`data/state/bili-memory*` 被测试误写后已从 22:33 zip 恢复（mid 3494363829111436）；10 条命令备份 `data/backups/commands-p52-2026-12-05T04-49-21-183Z/commands.json`。
- **门禁**：全量 **538/538**；installer 0；清单 **1352 文件 0 问题**；`git status` 干净；F1–F6 提交见 ROUNDS。**R15 真机 14/14 PASS**（0163 done、B站 primed 34、mainPromptDay 今日、草稿 applied、旧 B站 17 条看点）；**R16 bump 1.11.0**；不 tag/push/发布。

### P51 安全加固：项目 data 进每日备份（+ 卷影脚本待管理员执行）
- **数据覆盖**：`backup-dsh.ps1` 新增 `data-<stamp>.zip`（characters/state/billing/memory/paint/local-text/extensions/backups + data 根 json + `bili/*.json`；排除 `runtime`/`shots`/`pet`/`videos`/`ffmpeg`），D+E 各留 7 份、内容校验（缺 `characters/index.json`、`config.json`、`bridge.json` 即失败）；真跑 DSH **12.37MB / 112 条**、data **8.14MB / 1955 条**。
- **权限**：备份成功后收紧 `D:\AI\backups`、`E:\AI\backups` ACL（当前用户 + SYSTEM + Administrators，先授权再断继承），静态门禁 0 违规。
- **卷影/还原点**：`_work/P51/` 提供管理员脚本（C/D 系统保护、C 20GB / D 30GB 卷影、**每 12 小时 03:50/15:50** `GENZAI-Shadow-Daily`、测试文件验证「以前的版本」）；2026-12-04 22:52 主人确认可恢复。
- **边界**：备份/卷影同盘，无异地/加密副本；File History 待外接盘。编辑会话不 bump、不 tag/push。

## [1.10.0] - 2026-12-04

### P50 灾后重建：数据根搬家 + 六通道恢复 + 防复发门禁（收口；不单独 bump）
- **事故与恢复**：本机用户目录被临时测速脚本误删，`~/.dsh` 被清空重建；`D:` 盘项目/数据/模型未受损。恢复：插件栈与工作区、六条模型通道（5 个 `genzai-*` + ollama 3 模型）、五把 key（主人界面自贴）、SnowLuma/QQ、Ollama 程序搬 `D:\AI\ollama-app`、备份 D+E 双份并做恢复演练。
- **数据根**：`DSH_HOME=D:\AI\dsh-home`；`~/.dsh` 改名保留、4 个 junction 重建；`move-dsh-home.ps1` 带前置断言/回滚/门牌校验。
- **防复发**：新增 `scripts/test-pwsh-safety.mjs`（只读自动变量赋值、递归删除护栏、递归强删无 `-LiteralPath`、`format`/`takeown`/`icacls`）进全量门禁；8 处 preset 与 6 个开发脚本/`bootstrap.ps1`/`resolve-node.cmd` 改 `DSH_HOME` 优先；MCP 子进程显式带 `DSH_HOME`（下次重启生效）。
- **路由块健壮性**：`setup-dsh-routes --check` 改语义比较；`--apply`/`--revert` 原字节保留 DSH 插入的外来行（如 `agent-default-model`）。
- **修复**：SnowLuma WebUI 端口识别（根目录 `config/runtime.json`，5099）；控制台令牌三方一致（旧程序根配置的过期令牌）；`bili_cli` 描述压回 180 字内。
- **门禁**：全量 **518/518**；installer `--check` 0；清单 1314 文件 0 问题；`test-pwsh-safety` 0 违规；`git status` 干净。**未 tag/push/发布**。

### P49 B站 看视频 v3：稳（速度/进度/安全网）+ 清（缓存/模型/遗留）（R1–R9 完成，收口 1.10.0）
- **单帧放大（R2）**：`bili_cli(watch-video, --at 03:29 / --cell 5)` 回 1 张原图（实测 1728×1080；BV1uT1QzbEmM 1910×1080；720P 源按原生不放大），角标「时间 · 第 N 格」，观看历史记 `mode=zoom`；命中扫描缓存 **2.1–2.3s**。
- **扫描缓存（R2）**：`data/shots/scan-cache/<sha1>.json`，7 天过期、损坏/版本当 miss、本地按 realpath+mtime+size 失效、上限 2000→1800；`--no-scan-cache` 强扫；`STATS` 记 `cache=hit|miss`；同片二跑 31s **6.0s** / 47s **4.5s**。
- **`--hd`（R3）**：1280 宽、单格 ≥426×240、≤12 格、≤1.2MB；47s 7 格 / 1280×720 / 176,969B / 5.7–9.4s；31s 6 格 / 1280×1080 / 322,327B；默认 798 路径逐字节回归（31s 208,397B、47s 166,549B+41,848B）。
- **清单/耗时/进度/安全网（R3）**：每格 240 字、整份 8000 字、「共 N 句（+M 句）」「（接上格）」；完整台词落 `data/shots/subs/<id>-lines.json` 并回 `LINES:`；新增 `STATS:` 机器行 + 人话耗时，`debrief` 转发并打耗时；`PROGRESS n/4` ≤12 行；285s 内部 deadline 撞线回文字清单、`aborted=deadline`、**exit 0**。
- **DASH + 顺序取帧（R4）**：`--at/--cell/--hd` 走 `fnval=16` DASH 最高视频流（默认分镜仍 720P）；窗口 32–240s 一次 ffmpeg 顺序解码、板/字幕条共用同一批帧，失败回退逐点并打 `SLOW`；47s 冷 **6.1s**、252s 冷 **68.2s**/热 **47.6s**（R1 289s，−76%）、29min 窗口 冷 **19.2s**/热 **14.3s**（R1 414s）。
- **模型布线（R5）**：B站 调度器改读 `bridge.json` 的 `subsystems.bili`（旧 `data/config.json` 只做迁移兜底），单测钉死 `genzai-bili/deepseek-flash/low`；不改配置文件；`_work/P49/model-audit.md` 记五面证据与「画画无自己通道」。
- **缓存运维/设置键/提示词（R5）**：`cache` 统计/清 `scan-cache`（`--scan`）、`--days`、`videos/.trash` 保留期；`watch.hd/budget/maxCells`（默认 false/0/0，上限 1,400,000/24，`bili.config.json`）；提示词与 `bili_cli` 描述教 `--at/--cell`、`--hd`、缓存复用、`LINES:`、慢片自收口。
- **路由 + 页面（R6）**：`/bili/media`（shots/videos 双根守门 + realpath + 白名单 + 8MB + no-store）、`/bili/videos`（列表 / 原始 body 上传 ≤500MB / 重名 -2）、`/videos/delete` 进 `.trash/<日期>/`、`/videos/restore` 撤回、`/bili/cache`；B站 页新增对称三卡「分镜与放大｜档位与预算｜本地视频」+ 460px 观看历史抽屉（图/字幕条/清单全文/元信息）+ 上传进度/删除/撤回。
- **响应式（R7）**：1440/1920/1100 × 浅/深 **6 组 0 横向溢出**；三卡同组 293/293/293、1100 单列；抽屉 461 宽、1100 满宽不遮保存条；修 1200 规则把三卡压两列的覆盖；`qbw-p49-*` 无死 class、0 写死 hex。
- **遗留清理（R8）**：`.frames-*` 6 文件/396,919B 移 `data/trash/p49-20261204-210134/`（不硬删）；`cmd-20261203-0145` 先备份再补 `result`（154 条不变、其余 153 条 0 差异）；P47 台账「真机待验」按 watch-history + 会话原文改「已验（2026-12-03 12:09–13:11，7 条片）」。
- **门禁**：全量 **521/521**（新增 11 个测试）；installer `--check` 0；清单 `--verify-ref HEAD` 0 问题；`test-doc-links`/`test-terminology`/`test-personal-paths` 全绿；`git status` 干净。
- **未验**：宿主未重启（新路由/新三卡要重启才可见）；真机读图、模型投影、QQ 收发待重启后按 `_work/P49/MORNING.md` 验；**不 tag/push、不 bump（1.10.0 已收口）**。

- **收口（R9）**：版本 bump 到 **1.10.0**（根/插件/README/CHANGELOG 同步）；全量 **521/521**、UI 五件（render 241）、installer `--check` 0、清单 1321 文件 0 问题、doc 门禁全绿；**主人验收通过（2026-12-04，重启后运行中 v1.10.0）**；不 tag/push、不发布。

## [1.9.0] - 2026-12-03

### P48 前端三页收口：开关 / 记忆 / 用量（P48 通过，2026-12-03）

- **开关页**：从 2.57 屏压到 **1.03 屏**（1100 1.47 屏）；顺序固定为「总控 → 进程 → 状态 · 参数 · 上下文」；QQ 桥接首屏整行可见；状态条/运行参数/上下文/“此刻”收进同一张合并卡，原来的“我在做什么/最近事件”只留一行“此刻”（可展开 3 条事件）。
- **顶栏五胶囊**：原来 QQ 在线 / SnowLuma / B站 在跑 / 今日花费四个胶囊，换成 **主循环 / QQ / B站 / 工作 / 画画** 五个；每个显示开关 + 今日 ¥（token 在 title），点击去对应页；关闭灰、开且运行绿、开未跑黄、错误红。
- **记忆页**：默认打开 **瞬时**；数字生命卡不再单独占页签/一行，改成汇总条上的 **“数字生命卡 N”** 按钮（前端叫法保留）；瞬时层四张统计卡压成一行汇总，短时/长时/关键仍保留四卡。
- **瞬时对话**：整页不滚，控制台填满到保存条；输入栏改 **DSH 岛屿式**（细栏 + 单行自适应岛、发送按钮在岛内、Enter 发送/Shift+Enter 换行、字数接近上限才显示）；1440 消息区 617px、1100 488px、输入区 79px。
- **自动滚动**：新消息/流式/空闲回放都跟到底；上翻不抢位置并出现“回到底部”；回放可关（`memoryUi.consoleReplay`，默认开）；回放中滚轮不退出、键盘/点击退出。
- **用量页**：总额从七卡拆出做顶部 hero（总额度 + 两条进度 + “保存总额”）；六张系统卡回网格；“密钥”行默认收起；1440 从 2.67 屏降到 **1.59 屏**（1920 1.45、1100 2.63），总额首屏可见。
- **视觉/门禁**：三页小字统一 11px、标题 12.5px、按钮 26px；删 8 组死 CSS；新增 `scripts/ui-page-budget.mjs`（只读页面预算，非门禁）和 `scripts/test-p48-ui.mjs`（P48 结构静态门禁 231 项，已进全量）；`config.example.json` 补 `memoryUi.consoleReplay`。
- **验证**：三页 1440/1920/1100 × 浅/深 **0 横向溢出**；开关 1.03/1.00/1.47、记忆瞬时 1.00/1.00/1.00、用量 1.59/1.45/2.63；其他 7 页 1100 顶栏回归 0 溢出。
- **门禁**：全量 **508/508**；UI render **234**、contract **35**、hints 8；`test-p48-ui` 231；installer `--check` OK；清单 **1297** 文件 0 问题；git 干净。
- **验收**：**P48 通过（2026-12-03，主人确认）**；运行中的 DSH 已重启到 1.9.0。
- **收口**：1.9.0（根/插件/README/VERSIONS/CHANGELOG 同步）；不 tag、不 push、不出安装包。

## [1.8.0] - 2026-12-03

### P47 B站 看视频 v2：分镜/编号/时间码/本地视频（完成，真机待重启验）

- **默认切分镜**：`bili_cli(watch-video|debrief)` 默认给「分镜图（格子里烧编号）+ 文字清单（第几格=哪段时间+台词）+ 字幕条」；旧等间隔九宫格用 `--uniform`。
- **扫描/分格**：64×36/10fps HSV 切点扫描（失败→转场扫描→等间隔）；切点密度分格、1/1–1/8 档位、行打包；42px token 口径；窗口 `--from/--to` 只扫这一段（29:15 的 3 分钟窗口 37.2s → 3.8s）。
- **质量修正（R7）**：密度尖峰有界 + 最小整格 1.0s + 短格合并，47s/29min 不再出现 0.x 秒碎格；SUBS 按字幕行中点取样（连续同文本去重、≤24 行），不再同一句按格重复。
- **台词**：B站 官方/AI 字幕 + 本地同名 `.srt/.ass/.vtt`；`INDEX:` 每格时间范围/帧时刻/切点数/台词；`debrief` 打印全文。
- **本地视频**：`<数据根>/videos/` 只读；`--list-local`/`--local 文件名`；白名单扩展名、目录内、≤2GB/≤2 小时、不跟链接；同名 sidecar 自动读。
- **测量**：`scripts/measure-bili-storyboard.mjs`（非门禁）对比旧 3×3 vs 新默认；三组样片估算 0.59×/0.94×/1.15×，不触发自动降档；默认档 `detail/standard/long` 可解释。
- **兼容/边界**：`SHEET/SUBS/STRIP` 行名不改；MCP 仍 ≤2 图/≤1.2MB；B站 面仍只有 `bili_cli` + `home_*` + 联网；不新增依赖；不 tag/push。
- **fix1（2026-12-03）**：命令回写契约放宽：running 可先只写 `result`（保持 running）再写 `state=done`；done/failed 空结果可补一次 `result`；已有结果不能覆盖、不能改回 running；B站/QQ/主循环提示词同步。
- **门禁**：全量 **507/507**；UI 五件 **172** 断言；installer `--check` OK；清单 1307 文件 0 问题；git 干净。
- **未验**：真机角色读图/复述格号、真机账单 token、重启后的 B站 开关/观看历史/MCP 两图，待明早按 `_work/P47/MORNING.md` 补验；**不写“P47 通过”**。
- **收口**：1.8.0（根/插件/README/VERSIONS/CHANGELOG 同步）；不 tag、不 push、不出安装包。

## [1.7.0] - 2026-12-02

### P46 控制台对话：记忆 → 瞬时改成主循环终端（P46 通过，2026-12-02）

- **能对话**：主人在「角色之家 → 记忆 → 瞬时」直接发消息；主循环用新工具 `home_console_say` 回话（一次一条，可连发，只给 main）。
- **投递**：宿主写 `console-inbox`，`home_subsystem(wait)` 新增 `event:"console"` 取正文；忙时 steer，插不进就下一次 wait，不丢消息。主循环关着时发送 409 `CONSOLE_MAIN_OFF`，不自动拉起。
- **思考**：每条 MAIN 上方「已深度思考（用时 X 秒）」折叠块（仿 DS 客户端，默认折叠）；思考全文存 `memory-v2/console-log.jsonl`，不进短时/提示词，写盘前打码 token/路径/QQ 号。顶部「流式」开关只对打开后新到的 MAIN 消息做界面逐字。
- **记忆/权限**：双方消息进短时 `key=console`、`kind=console`，场景标「主循环」；主循环、QQ 主人私聊可见；群聊/普通私聊/B站/工作不可见。长时/关键仍由主循环写 `private:<ownerQQ>`，不新增 scope。`memory.read.all` 保留。
- **心念**：只有 `asThought=true` 时才把这段思考写进心念流水（≤300 字，锁内写）；不自动写。
- **界面**：瞬时原位聊天窗 + 输入行；默认最近 80 条（10–200），1 分钟空闲后按旧终端逐字回放并循环；新消息/输入/滚动立即回 LIVE；1440/1100/620 浅深 0 溢出。
- **工具代际**：`TOOL_GENERATION` 2→3；重启后旧主会话归档一次，新会话加载新工具与新提示词；不改 `prompt-modules.json`、不迁移用户数据。
- **fix1**：桥接前置关卡放行 `/api/socialV2/console-say`（只认可子系统令牌，不能打发送/管理端点）；主循环 `running=false` 时前端禁用发送，与 409 同口径；`consoleMessages`/`consoleStream` 补配置默认。
- **fix2**：控制台消息块、工具回执、wait 提示统一要求“回话只走 `home_console_say`；回完立刻 `home_subsystem(wait)`；不要用正文收尾”；回合 completed 后 `consoleState` 的 phase 不再假装 `waiting`，改 `idle`。真机 4901 验证：回完 `turnActive=true / waiting=true`，回合留在 wait。
- **门禁**：全量 **501/501**；UI 五件 170 断言；installer `--check` OK；清单 1289 文件 0 问题；真机（8076/4901）关态 409、wait 投递、`home_console_say` 回话、思考、`asThought`、页面浅深截图、fix2 回合常驻均过。
- **验收：P46 通过（2026-12-02）**；1.7.0；不 tag、不 push、不出安装包。
- **未验/边界**：80 条形与空闲回放用 mock/缩短计时验证，真机只跑了 9 条；QQ 群/普通私聊的真实会话未发消息（权限用单元/路由测试钉住）；P45 R10 真机仍标未验。不 tag、不 push、不出安装包。

## [1.6.0] - 2026-12-02

### P45 角色内核：常驻回合 + 心跳主动驱动 + 五面一条脊梁（收口，R10 真机未验）

- **主循环常驻**：一个会话一个长回合；首启完整提示 + 交接，之后靠 `home_subsystem(wait)` 心跳（默认 5 分钟）读状态；有活不 wait、短 sleep 推进；任务台账；回合被杀/重启短续接一次；`agent/turn-stopping` 钩子可续命（代码就位，`turnStopping` 默认关，待探针）。
- **queue → steer**：主循环事件走 wait，QQ 主人私聊新消息走 `session/prompt mode:'steer'`；运行中不再写 `pendingWakeReasons`；steer 不可用回退 queue 一次。
- **QQ 主人私聊**：3 分钟热窗口；28 段九节脊梁（含 D1 `qq-wake-tail`）；命令 prompt 补清单/语言/表达锚点；旧主循环 inbox 用 `state + updateQueue` 清理；群聊保持旧布局/旧 queue。
- **三态按需**：`subsystems.<id>.mode=off/ondemand/always`；B站/画画/工作有 `planned/running` 才起、收口空闲 180s 停、always 不停；主人 `off` 绝对；审计 `subsystem-autostart/autostop`。
- **提示词脊梁**：registry **30 / 111 段**；5 个 `spine-*`（循环/恢复/任务台账/心跳/地址簿）；11 个旧段 `retired`（定义/覆盖保留）；五面默认布局 17/28/40/22/15；当前角色迁移后 main 17 / qq 28 / bili 39 / work 22 / paint 15；6 段自定义逐字保留。
- **UI**：五面 `FaceStrip` 4 格 + `FaceBoard`（我在做什么/我需要什么/最近事件）；8px 网格、1100 两列、去空卡；提示词页九节。
- **R10-fix1**：开关页启动同时写 `enabled+mode`；`enabled=true/mode=off` 修成 `always`；修复“开了画画但主循环说开不了”。
- **门禁**：全量 **495/495**；UI 五件 168；installer `--check` OK；清单 0 问题。
- **R10 真机未验**：关闭时主循环/QQ/画画开关为 off，`turnStopping=false`；主循环常驻、QQ steer、三态按需、turn-stopping 尚无真机证据；R11 只做代码/文档收口，不写“P45 通过”。
- 不 tag、不 push、不出安装包。


## [1.5.0] - 2026-12-01

### P44 角色一体性与提示词第一人称（完成，2026-12-01）

- **两个全局段**：`self-who`（唯一“你是{角色名}”出口）+ `self-unity`（同一个我的五个面；共享身份/角色卡/内心/长时关键记忆/命令/信箱/语言模式，不共享权限/工具面/私密字段/短时记忆；不是外人）。
- **五面第一人称**：主循环/QQ/B站/工作/画画 的 head/framework/tools/boundary/checklist/expression/now 全部改“我是…/我先…/我不…”；QQ/B站/工作/画画 各加“我的其他面”细节；QQ `qq-takeover` 的“不是同一个人”改成“同一个我的另一面”，保留对主人不提分工。
- **preset/角色卡/共享工具**：7 个 `agent.cordis.yml` 身份块 + patch 同步第一人称；角色卡原则、`home_*`/`web_*` 直接命令句去第二人称；`test-prompt-voice` 严格门禁（`PENDING_VOICE`/`PENDING_PRESETS` 清零）。
- **当前角色迁移**：registry 26→29；29 段旧出厂覆盖按 hash 删除；6 段用户覆盖逐段确认后全改（`qq-tools` 保留 3,506 字清单）；五布局补 `self-who`/`self-unity`、主布局补 `main-paint`、补 paint 布局；备份 `prompt-modules.v26.bak`。
- **门禁**：全量 **472/472**；UI 五件 **168 断言**；installer `--check` OK；清单 1244 文件 0 问题；真机五面问答通过（R9）。不 tag、不 push、不出安装包。
- **验收：P44 通过（2026-12-01）**；R1–R10 完成。
- **fix1（2026-12-01）**：QQ 续聊每段补语言模式/必读清单/表达锚点（不再“第二段起忘清单、说话像汇报”）；明确一个回合最多再等一次、不反复 send→wait；桥接 pendingWakeReasons 按 seq 去重 + 15 分钟过期。需重启桥接生效；证据 `docs/cases/2026-12-01-qq-continuation-anchors.md`。

## [1.4.0] - 2026-11-30

### P43 画画 v2：图片/视频/音乐一体 + 队列 + 资产库 + 页面 + 角色工具（完成，2026-11-30）

- **统一队列/任务 v2**：单队列串行、`paintJobKey` 幂等（同命令返回 cached）、排队可取消/运行可标放弃、
  进度/已用时、重启把 running 标 `interrupted`；自动放大一次；用量按 media/kind。
- **图片 7 种画法**：text2img/edit/inpaint/outpaint/remove/angle/upscale；8 风格；蒙版/扩图方向/角度滑杆；
  参数错误码（`PAINT_KIND_UNKNOWN`/`PAINT_MASK_REQUIRED`/`PAINT_REFERENCE_REQUIRED`/`PAINT_REFERENCE_OUTSIDE` 等）。
- **视频**：Wan2.2 图生；无图时先自动出首帧再动画（拍板 B），2–5 秒、480p、时长/边长配置钳制。
- **音乐**：YuE2 纯音乐/带歌词（[Verse]/[Chorus]），30–300 秒、bpm/语言/调性；sidecar 记歌词。
- **资产库**：运行态迁 `data/paint/`（jobs/usage/library/meta/trash/thumbs/host）；旧 `data/jobs.json`/`usage.json`
  首次启动只读迁移；扫描跳过 `_trash`/隐藏/符号链接；增量索引；图/视频首帧/音乐波形缩略图；
  收藏、回收站移入/恢复（冲突 `-2`）、参考图全量库；媒体 id 不透明 + Range 文件服务。
- **页面**：4 状态卡 + 2:1 两栏；工作流分组折叠；队列取消/放弃/进度；设置折叠补新键；存储占用；
  作品墙（类型/模型/角色/日期/搜索/收藏/分页/详情/图片两两对比/回收站）；参考图筛选/预览/上传/回收站。
- **角色侧**：MCP 4 工具（`paint_status/image/video/music`）；画画会话 **g3**（归档旧 g2）；
  `REGISTRY_VERSION 28`（104 段不新增），main-paint/paint-* 改三媒体；v27→v28 迁移只补/改画画行。
- **交付**：`.png/.mp4/.flac` artifacts 都进 P41 待发清单；QQ 私聊视频/音频真实发送成功。
- **真机（2026-11-30）**：DSH 完全重启；9 种图片全成功；2 视频（图生 137.8s / 自动首帧 149.4s）；
  2 音乐（30.8s/16.4s）；页面 21 条（筛选/搜索/收藏/缩略图/Range/回收站恢复）；
  主循环 0073–0075 三媒体全 done；交付视频 `messageId=-1800759155`、音频成功；
  失败路径 6 类可读；停 ComfyUI → `PAINT_START_TIMEOUT`。
- **门禁**：全量 **469/469**；UI 五件 168 断言；真机截图 1440/1100 × 浅/深 0 溢出；
  installer `--check` OK；清单 0 问题。版本 1.3.0 → **1.4.0**；不 tag、不 push、不出安装包。
- **验收：P43 通过（2026-11-30）**。

## [1.3.0] - 2026-11-30

### P42 B站 看视频：让分身真的看见画面（完成，2026-11-30）

- **抽帧不再下载整条视频**：`watch-video` / `debrief` 直接对 B站 签名直链 `-ss` 逐点 seek
  （31 秒 9 帧约 9s，18:58 长视频约 20s）；直链读不了才回退流式下载（`--max-mb` 上限，默认 200MB）。
- **缓存搬家**：`~/.dsh/shots` → `<数据根>/shots`（本机 `data/shots`），走 `src/data-home.js`；
  `shots.dir` 仍可覆盖；旧目录不自动搬、不静默删，`bili cache --legacy` 才按保留期清理。
- **根因（写进 case）**：11/22 数据迁移后 ffmpeg 位于工程目录（Low 完整性标记），
  从那里启动的程序写不了 C 盘用户目录 → 抽帧自那天起全部 `I/O error`，一张图都没出过。
- **回图**：`bili_cli` 新增 `withImages`（默认 true）；看视频命令把 `SHEET/SUBS/STRIP` 按
  「缓存根内 + 真 jpg/png 魔数 + 单张 ≤1.2MB + 最多 2 张」变成 MCP image 块，分身不用 read_image 也能看；
  看视频命令原文捕获提到 120k（debrief 的 SHEET 行在最后也能取到）、默认工具超时提到 240s。
- **时间段与转场**：新增 `--from/--to`；转场吸附始终启用（90s 超时兜底），吸附后按时间升序，九宫格时序不乱。
- **字幕条**：由 `watch-video` 直接出（jpg，128KB 级），不再依赖原片、不再出 2.4MB 的 png。
- **清理**：`dm-tick-err.log` 不再每次 tick 刷 `[skip-check]`（631 行噪音，真错 0；真错写入保留）；
  观看历史读法区分 `深看 · 有图` / `深看（没看到画面）` / `抽帧（无图）`；`deps` 的 ffmpeg 路径提示改数据根；
  提示词/设置文档不再教「用 read_image 看」。
- **门禁**：全量 **461/461**（新增 `test-bili-frame-plan` 36 断言、`test-bili-watch-images`）；
  UI 五件 158 断言；清单 0 问题。

## [1.2.0] - 2026-11-29

### P41 QQ 交付：把画画/工作的成品发到主人私聊（完成，2026-11-29）

- **新工具 `qq_send_file`**（只 QQ 可见）：`list` 看待发清单、`send` 发第几件、`resend` 重发、`image` 发一张 https 网图。
  **只认清单编号，不接受本机路径**；只发主人私聊；群聊、非主人、越权路径一律拒绝。
- **待发清单 = 命令结果的投影**：画画/工作命令 `done` 且 `result.artifacts` 里的文件还在，就自动出现；
  不落第二份队列，重启/删文件/归档都自动正确。历史脏数据（`"[object Object]"`、相对路径、远端 URL）跳过并计数。
- **四道锁写死在代码**：① 只 QQ 身份 + `private:<ownerQQ>`；② 只清单产物（工具无路径参数）；
  ③ `realpath` 必须落在画画成片目录或 `_work`，配置/凭据、密钥、`.env` 一律不发；
  ④ 扩展名白名单（图片/音频/视频/文档/压缩包）+ 魔数（图片、Office、PDF、压缩包）+ 敏感文件名。
- **出口**：图片走 QQ 图片气泡；视频先试视频段、失败降级文件；其余走 `upload_private_file` 文件消息。
  连接类失败记 `failures`，桥接启动后 30s/120s 各补发一次（每条最多 3 次）。
- **控制台**：QQ 页顶部「交付」卡（待发/最近/「发给我」/「选择本机文件发送…」/重发）；
  「详细设置 → 交付文件」9 个可调参数（总闸、图片/视频/其它上限、10 分钟/小时频率、保留条数、清单天数、网图）；
  「系统 → 工具」页新增「QQ · 交付」开关。宿主路由 `GET/POST /api/genzai/deliveries` 只认控制台令牌。
- **提示词**：QQ 工具速查加 `qq_send_file`（40→41 个工具）；QQ 框架/画画/工作各补一句“成品自动进交付清单”；
  主循环那句“要发 QQ 由 QQ/主循环另行处理”改成“QQ 会发，主循环不用转发”。
- **配置**：`socialV2.delivery.*`（9 键）+ `socialV2.tools.sendFile`；旧配置没有时按默认开（模板与键集一致性已补）。
- **修复（P41-fix1）**：P40 改名后，改名前创建的主循环会话会继续拿旧服务前缀的工具名，被白名单全拒
  （主循环每次醒来都“不在白名单内”，什么都做不了）。新增 `TOOL_GENERATION`：工具名前缀/服务名变化就 +1，
  主循环启动时发现 `mainSessionToolGen` 不一致就归档旧会话、建新会话并写回代际；QQ 仍走 preset 变化清映射。
  新增 `test-main-session-generation`（10 断言）。
- **验证（自动）**：全量 **459/459**；新增 `test-qq-owner-delivery`（105 断言）、`test-bridge-owner-delivery`、
  `test-deliveries-api`；工具面 61 项 / QQ 54；schema qq 35,434 / 预算 36,000；UI 五件 + 1440/1100 × 浅/深 0 溢出。
- **验证（真机，2026-11-29 21:56）**：重启桥接 + 完全重启 DSH 后，
  ① 控制台发画画成片 → QQ 私聊收到图片气泡（messageId=-1002813195，SnowLuma 日志 `发送：[图片]`）；
  ② 发 `交付测试.docx` → QQ 私聊收到文件（SnowLuma 日志 `发送：[文件:交付测试.docx]`，36.2KB）；
  ③ 负向：超大图 `DELIVERY_TOO_LARGE`、`.exe` `DELIVERY_TYPE_DENIED`、`data/config.json` `DELIVERY_PATH_DENIED`。
- **边界**：不 tag、不 push、不出安装包；不给角色任意路径；不做群文件/群发；不做自动发送；不改 SnowLuma 源码；
  新工具/新接口/新页面都要完全重启 DSH + 桥接后才可见。

## [1.1.0] - 2026-11-29

### P40 工具规范（完成，2026-11-29）

- **工具名统一**：MCP 服务 `snowluma` → `genzai`，工具名从 `mcp__snowluma__*` 变成
  `mcp__genzai__*`；画画保持 `mcp__paint__*`；网关探活 `snowluma_status` 改名
  `qq_gateway_status`（并入主服务，仍只给 B站）。
- **服务合并**：原 `snowluma` / `snowluma-host` / `web-search-safe` 三套收成一个
  `genzai` 主服务（QQ + 角色之家 + B站 CLI + 联网 + 网关探活），画画独立；服务 4 → 2，
  每个会话少拉 2 个 MCP 进程。preset 行 id 改 `mcp-genzai` / `mcp-paint`，生成物重新生成。
- **命名规矩**：新增 `docs/TOOL-NAMING.md`（两种前缀、两个服务、新工具三步、迁移表）；
  `AGENTS.md` 写进铁律；新增 `scripts/test-mcp-tool-naming.mjs`（前缀/preset/名单↔注册/
  每 profile 可见数），并把扫描扩到当前文档；清掉名单里两条早已删除的黑话工具僵尸条目。
- **控制台「系统 → 工具」页**：3 张状态卡（主循环 / QQ·B站·画画 / 开关数）+ 按域分组的
  工具开关 + “每个系统能看到什么”；QQ 页工具开关搬来并留指针；只读接口
  `GET /api/genzai/tools`（`src/tool-surface-view.js` + `lib/routes/tools.js`）。
- **报表**：账单里的工具名显示短名（省略 `mcp__<服务名>__` 前缀），历史文件不回改。
- **体检**：新增只读 `scripts/check-old-tool-names.mjs`，报告 `data/` 与会话缓存里还剩多少旧名
  （本轮实测 44,017 处 / 135 文件，全部历史记录，未回写）。
- **重启验证（2026-11-29）**：新会话实测调用 `mcp__genzai__home_token`（无旧名）；`/dsh-genzai-sim-agi/api/tools`
  返回 60 项 / 8 个系统；「工具」页 1440/1100 × 浅/深 `overflowX=0`。顺带修掉一个构建期问题：
  `console.css` 带 BOM 会让 `:root` 变量规则整条失效（卡片无边框/颜色退回默认），构建脚本现在剥 BOM，
  `test-ui-css` 加断言。
- **验证**：全量 **455/455**；UI 28 模块、19 页、158 断言；服务器 2 套 / 工具 60 项；
  各 profile 可见数 main 14 / QQ 53 / B站 15 / 画画 14 / 工作 11。
- **边界**：不 tag、不 push、不出安装包；旧会话历史里的旧名不重写；`data/` 不改；
  新工具名、`/tools` 接口与「工具」页要完全重启 DSH 后才可见。

## [1.0.10] - 2026-11-29

### P39 上下文瘦身与会话寿命（完成，2026-11-29）

- **工具结果瘦身**：新增 `src/tool-result.js` 共享默认预算；`home_inner_state`、`home_memory_deep`、
  `home_command`、`home_subsystem`、`bili_cli`、`paint_status`、`web_fetch` 默认回摘要/回执，
  原始全量走 `detail` / `view=full`；QQ 快照 10 未读/8 最近、未读工具默认 20 条；`web_fetch`
  默认 8,000 字（可调到 50,000）；画画状态默认摘要，原始全量走 `detail`。
- **内心/规划**：`home_inner_state` 默认只回活跃项 + 计数，完成/放下的规划进历史；新增
  `clear-archived` 与页面“清理历史”；防止长规划无限撑上下文。
- **阈值可调**：QQ/B站/画画新增 `contextBudgetTokens` / `forceAtTokens` / `handoffEnabled`
  （默认 30 万 / 35 万 / 开），主循环同项；QQ 页与参数中心新增“子系统 · 上下文与交接”组；
  根级 `context.toolResultDetail=full` 可整体退回旧详细形状。
- **上下文·会话寿命卡**：总控五系统一行，显示当前 / 提醒·强制 / 近 7 天会话·平均轮数·交接；
  数据来自 token 账本（轮数/最近上下文）与两份交接日志；窄屏两列、0 横向溢出。
- **会话交接**：`desired.json` 扩展 `handoffs` 多槽（主循环旧槽 + B站/画画 + QQ 按群/私聊 key）；
  主循环/QQ/B站/画画可请求交接，工作不参与。B站/画画宿主侧、QQ 桥接侧在空闲安全点
  先建新会话、再归档旧会话，新会话开头带【上一段交接】；模型没写时用轻量兜底摘要；
  到提醒线只提醒、到强制线自动换段；每次换段写 `state/context-handoffs-*.jsonl`。
- **验证**：全量 **453/453**；UI 27 模块、18 页、157 断言；P39 各轮真机/夹具数据见
  `_work/P39/`；清单从 HEAD 生成、`--verify-ref HEAD` 0 问题。
- **边界**：不 tag、不 push、不出安装包；不改 DSH/ComfyUI/无界工作台源码；
  QQ 交接与 B站/画画换段要重启 DSH/桥接后生效。

## [1.0.9] - 2026-11-29

### P38 第五个子系统「画画」（完成，2026-11-29）

- **可扩展目录**：`src/subsystems/catalog.js` 成为唯一清单；config/权限/命令/信箱/状态/工具面/路由/
  诊断/额度/提示词/页面都从它派生；以后加系统按 `docs/SUBSYSTEMS.md §13` 的 9 步走。
- **第五系统**：`paint` / `GENZAI-画画` / `subsystem:paint` / `data/state/paint-agents`；
  只听主循环派单，常驻但空闲不烧 token；完成 `done` 必须带 `result.summary + artifacts`。
- **权限**：B站同档 + `web`；不能发 QQ、不能读任意本地文件、不能碰 office/本地 shell；
  信箱、`command.ask/update`、子系统申请可用，工作仍被信箱排除。
- **ComfyUI 网关**：无界工作台 `127.0.0.1:8190` → ComfyUI `127.0.0.1:8188`；
  文生图/参考图改图/放大；单队列、按需自动启动、OOM/超时降一档重试一次；
  成片 `chengping/GENZAI/<日期>` + `.json` sidecar；缺模型/缺节点分别报
  `PAINT_MISSING_MODEL` / `PAINT_MISSING_NODE`。
- **参考图**：主人 QQ 私聊带“存/参考/画这个”触发词自动存 `zichang/QQ/<日期>/<角色>`；
  画画页也可上传；去重/8MB/40MP/单条上限；只存不通知。
- **工具与页面**：`paint_status` / `paint_image`（text2img/edit/upscale）；画画页（网关/ComfyUI/队列/
  工作流/参考图/成片/设置）；导航、总控五开关、额度七卡、提示词五板块、诊断「子系统」组。
- **提示词**：registry 27、104 段（画画 11 + 主循环派单 1）；旧 store 迁移不把画画塞旧段。
- **验证**：全量 **449/449**；真机 Qwen 文生图 1024、Qwen 改图、ESRGAN 1024→2048；
  MOSS 缺模型/Sage 缺节点作为失败路径；UI 27 模块、18 页、153 断言、0 横向溢出；
  清单 `release/install-manifest.json` 从 HEAD 生成、`--verify-ref HEAD` 0 问题。
- **修复（P38-fix1）**：画画 `home_*` 显式带 `key="subsystem:paint"` 并兼容短 key；
  网关在/ComfyUI 不在给 `PAINT_COMFY_DOWN` 而不是模糊超时；工作流 problems 转可读文本；
  paint 隐藏 MCP 资源工具；主循环/画画拒收视频/音频任务；画画会话加 `-g2` 代际，
  旧会话归档后不会再被 inspect 复用导致 `turn/end blocked`；桥接前置鉴权补 `paint` 子系统令牌，
  修复 `home_*` 全部被误杀成“会话令牌无效”；执行型 done 有 summary/artifacts 即算成功；
  画画页「可用工作流」默认折叠，避免首屏被明细撑满。
- **边界**：不 tag、不 push、不出安装包；不改 ComfyUI/无界工作台源码；不自动下载模型；
  未做局部重绘/扩图/3D/视频/音乐/页面试画/自动发 QQ。

## [1.0.8] - 2026-11-28

### P37 本地文字模型接入（完成，2026-11-28）

- **DSH 接入**：`setup-dsh-routes.mjs --ollama` 读本机 `/api/tags`，在 `llm-pi-ai` 标记块写
  `ollama` provider（`openai-completions`、`127.0.0.1:11434/v1`、占位 Authorization、
  8192/2048/纯文本），保留 `zai` 与 `genzai-*`；先备份，重启 DSH 生效。
- **文字页**：「技能 → 文字」= 4 状态卡（服务/模型/已加载/今日调用）+ 左模型清单 + 右任务与角色 +
  接入 DSH + 队列规则；1440 四卡、1100 两列；不做下载/删除。
- **唯一 broker**：并发 1；主循环 > 工作 > QQ > B站；120s/45s/排队 60s；限频 0/6/4/3；
  调用时自动拉起 `ollama serve`；本地 token 记「其他」但 0 元；不记 prompt/输出。
- **轻量任务**：角色卡总结、旧卡提取、记忆标题、人格拆分默认走本地，失败按设置回退云端；
  >12000 字直接云端；桌宠默认云端可切本地。
- **角色工具**：`home_local_text`（MCP）→ `src/local-text-tool.js` → 独立回环令牌接口；
  四系统可见、逐角色开关、主循环优先/限频；工具失败只报错，不偷偷云端。
- **验证**：全量 **438/438**；UI 17 页/152 断言；16 页 × 1440/1100 截图 `overflowX=0`；
  真实 qwen 冷启动 6.3s、记忆标题 13.5s、独立接口 8.2s、MCP 工具暖态 0.3s。
- **回滚**：`setup-dsh-routes --apply --without-ollama`；`localText.enabled=false` 回云端；
  关角色开关后新会话不注册工具；版本 bump 单独提交可回退。

## [1.0.7] - 2026-11-24

### P36 控制台分层与提速（进行中，未发布，2026-11-28）

- **R1 基线（完成）**：只读盘点三条卡顿事实链；新增 `scripts/perf-api.mjs`（只读计时，宿主基线单列）；计划/台账/交接文档落纸；全量 424/424。
- **R1b 卡顿热修（完成）**：根因是 `genzai-tool-restrict` / `qq-tool-restrict` 每次 `tools/change` 都逐工具调用 `ctx.tools.restrict()`，
  而 DSH 每次调用都会追加一层限制、旧层从不释放；层数随 MCP 重连/工具表重建无限增长，`tools.view()` 每次遍历全部层，
  把宿主主线程吃到 96–100%（静态首页 2–7 秒、6 小时烧掉约 5.8 小时 CPU）。改成：`view()` 过滤后**批量一次下发**、
  装新层后**卸旧层**、`tools/change` 合并 200ms 连发、自己触发的 change 最多跟一轮；新增 `[http]` 慢请求（≥1s）与
  `[perf] mainPump/reconcile` 慢节拍日志。实测宿主空闲 CPU 从 40–65% 降到 2–5%。回归：`test-qq-tool-restrict-events`
  （批量/层数/卸层）、`test-genzai-tool-surface`（六 profile 隐藏/guard）。
- **R2 总控多开（完成）**：总控四格从“点一下立即写配置”改成“勾选 + 启动所选 / 停止所选”，一次可开多个；
  勾选期间不锁其他勾选。新增纯逻辑 `src/subsystems/apply.js` 与 `POST /subsystems {action:"apply"}`（只写
  `subsystems.*`、后台 reconcile、审计 `subsystems-apply`）；`MAIN_REQUIRED` 用 409 + `others`，界面给「一起停止」。
  `reload` 改并行、开关改走轻量刷新（不等额度余额）。回归：`test-subsystems-apply`（52 项，含路由 409/不落盘）。
- **R3 进程卡（完成）**：进程层四行 = QQ 桥接（含 SnowLuma）/ B站 调度器 / 本地语音 / 桌宠；云端语音和分系统模型
  不进这里。新增 `GET /processes`（一次拿四行状态 + 残留桥接 + 会话/队列 + 随 DSH 启动）与 `POST /processes`
  （只写 `platforms.start.<id>`）；启停复用 `/bridge`，启动顺序 qq→bili→voice→pet、停止反过来。停 QQ 前有会话会
  二次确认；残留桥接显示「修复」。`startup.js` 自愈改为“只有随 DSH 启动开着、或有子系统需要时才修”，没需求
  不再复活（`lib/services/bridge-policy.js`）；`reconcile` 发现有子系统用时立刻修残留。回归：`test-processes-route`、
  `test-bridge-policy`、`test-service-launch`（含桌宠启停/停止顺序/残留策略）。
- **R4 提速（完成）**：新增 `lib/status-cache.js`（TTL/并发单飞/失效代数）与 `lib/official-cache.js`
  （官方余额 5 分钟缓存、旧值先出、后台补、`?refresh=1` 才同步拉）；新增 `GET /bootstrap` 一次返回
  overview+config+budget+processes，开关页首屏只发一个请求。`/overview` 并行 + 桥接/语音/SnowLuma/设置/四子系统
  短 TTL 缓存 + `?timings=1`；`/diagnostics` 并行 + 30 秒缓存 + `checkedAt`/`backups` + `?refresh=1`；
  前端诊断先出缓存、不再额外拉 `/config`，日志轮询 8s→20s 且后台暂停；额度页 pending 后自动补一次。
  实测：bootstrap 408ms→38ms；overview 2.5s→~20ms；diagnostics 2.6s→184ms（缓存 4ms）；token-budget 2.5s→~10ms。
- **R5 收口（完成）**：参数中心三处“自动启动”改名「随 DSH 启动」；开关页/进程卡注释与文案对齐（桌宠已进进程卡，
  再没有“一键启动三行”的旧说法）；补 case `2026-11-28-p36-console-speed.md`；全量 **430/430**、UI 五件、
  `installer --check`、清单 0 问题；截图 1440/1100 全页 0 溢出。版本仍 **1.0.7**，未 tag、未发布；重启 DSH 后做最终验收。
- **记忆清晰度保底（2026-11-28）**：`memory-v2/clarity.json` 记 `wakeDays`（角色醒过的本地自然日）；短时/长时清晰度
  只按醒过的日子衰减——当天一次没醒就不变，也不按没醒的日历天数补扣。主循环提示词投递、读记忆、写短/长/关键记忆
  都会记当天为“醒过”。回归：`test-memory-clarity-wake`（15 项）。
- **P36 验收通过（2026-11-28 22:14）**：重启后 `/bootstrap` 200 / 0 errors（暖 38ms）、`/overview` 22ms、
  `/diagnostics` 131ms、`/token-budget` 3ms；记忆清晰度保底同批生效。版本仍 **1.0.7**，未 tag、未发布。

### P35 清历史残留、划清项目边界（已完成，未发布，2026-11-28）

- **R1 盘点（完成）**：仓库外 `_work` 315.7 MB / 5784 文件；保留 8.0 MB / 495 文件，其余进回收站（复核后清空）。
- **R2 文档（完成）**：P28–P34 六份旧计划移出仓库；CHANGELOG 只留 1.0.x（0.x/未发布 347 段归档）；`LEGACY.md` 换成
  `PROJECT-BOUNDARIES.md`（借鉴项目/运行依赖/外部模型/许可）；新增 `CONTEXT-MAP.md`；索引、RULES、README、LICENSE 同步。
- **R3 代码（完成）**：`GENZAI_ROOT`/`GENZAI_QQBOT_ROOT` 优先、解析结果带 `portalHome`；新增 `scripts/link-data-portal.mjs`
  （默认 dry-run，只新建不覆盖）；`updates.js` 认 GENZAI 包名/UA/staging，旧 `surfcore` zip 仍兼容；用户可见旧称与扫描器收口。
- **R4 环境（完成）**：`_work` 19.8MB/521 文件，回收站 321.7MB/6215 文件；`data/backups` 顶层 106 文件/4.3MB
  （每类 10 份，目录与标签保留）；`surfcore` 快照进回收站并留许可证据；3 个空 `whale-*` 删除；
  `~/.dsh/genzai` 传送门已建，`surfcore` 未动。
- **R5 收口（完成）**：小字/问号复审（记忆短时、角色卡、观看历史、存档说明；状态常显、解释进 `?`）；
  UI 截图 15 页 0 溢出；case/BRIEF/收口报告；全量 **424/424**，清单 0 问题。
- **文档补充（2026-11-28）**：新增 `docs/COMPATIBILITY.md`——本项目各代 × DSH/SnowLuma/Node/桌宠/B站/语音的
  兼容矩阵、状态图例与升级/降级边界；`README`/`CONTEXT-MAP`/`PROJECT-BOUNDARIES` 已互链。
- 版本仍 **1.0.7**；不 bump、不 tag、不 push。

### P34 Token 高效利用（未发布，2026-11-28）

- **工具面收口（R2）**：根因是 P24 后 MCP 工具变成 per-agent scoped 注册，而 `tools.restrict` 只作用于继承的全局工具。
  改为新增 `src/tool-scope.js` 单一来源 + 按 `GENZAI_TOOL_SCOPE` 在 MCP 注册期只注册本子系统的工具；全局工具仍用 restrict。
  主循环实测 **55 → 18 个工具**、schema 54,747 → 25,324 字符（≈13.7k → 6.3k token）。
- **工具描述瘦身（R3）**：54 条 MCP 工具描述按「做什么/何时用/关键限制」重写，工具描述 −85%、参数描述 −67%；
  MCP schema main/QQ/B站/工作 各 −26%~−29%（QQ 46,768→33,365）。`test-mcp-servers-stdio` 扩展为 schema 契约
  （四 scope 预算、单条上限、禁内部路径/密钥、关键语义）。
- **注入层盘点（R4）**：四个「工具速查」压成「总则+分组+关键约束」（qq-tools 3,230→1,221、bili-tools 1,716→558、
  main-tools 1,714→623、work-tools 387→313）；新增 `test-prompt-inventory` 注入卡契约；重写
  `test-prompt-modules-route` 为现模型（预设只剩身份、硬边界走共享块）。每轮正文瘦身因 35 条逐字契约测试留 R4b。
- **交接与上下文（R5）**：主循环默认 **30 万提醒 / 35 万强制**（超 5 分钟也强制；“提醒 3 次”不再强制）；
  `config.example.json` 同步；开关页「运行参数」新增「主循环上下文」卡；QQ 预设变化换会话时下一条消息带一次
  「【换会话】这是接续」说明；`rollover*` 死键防回潮测试；旧会话只退役映射、不删除。
- **收口（R6）**：`AGENTS.md` 压到 ≤4KB；新增 case；文档/术语收口；R4b 留作单独一轮。
- **测试**：全量 `test-audit` **420/420**；插件路由 pass；UI 契约 31/31；清单 `--verify-ref HEAD` 0 问题。
- **无数据迁移**：`data/`、`~/.dsh` 未改；版本仍 **1.0.7**，不 bump、不 tag、不 push。

### P33 发布阻塞修复（未发布，2026-11-27）

- **静默不再拆事件流（R-4）**：`turn.js` 用了 `SILENT_MARKER` 却没解构、`bridge.js` 也没传；AI 每次"潜水"都抛 ReferenceError，被吞成"事件流中断"并清空回合状态。现补传/解构 + fail-fast，新增 `test-bridge-turn-silent`。
- **安装器入口（R-2）**：`install.bat` / `check.bat` 不再只认 PATH 的 `node`，改 `call ..\..\scripts\resolve-node.cmd` + `"%NODE_EXE%"`；失败给指引并 `exit /b 1`；两个 bat 改纯 ASCII + CRLF（cmd 对 UTF-8 中文批处理会截断行）。本机 PATH 无 node 实测两个入口都退出码 0。
- **B站 三条公开写通道补身份闸（R-1）**：`danmaku`（含 `--reply-mid`）、`dynamic-image`、`edit-dynamic` 在发请求前调 `assertOutboundIdentitySafe`，命中打码拒绝并 `exit 9`；只认自己互认，提示词不再是唯一防线。
- **12 位工作区外码不再自持（R-5，严格 A）**：supervisor 不再生成/投递 12 位码，工作提示词改成"等主人 QQ 私聊发码、不要自己生成"；`approveDanger` 只认 `owner-codes` 里 `kind=outside`、绑定本命令的码并在放行时消费（1 级仍要 `ownerPresent=true`）；`home_work_fs` 删除本地 `verifyOutsideCode` 分支，只认 `dangerApproved` 或未用 owner-code（不传码自动消费），1 级要求 `dangerApproved.ownerPresent`。
- **批准后核心字段冻结（R-6）**：非 `draft` 改 `goal/files/commands/level/risk/payload` → 409 `COMMAND_CORE_LOCKED`；`plan/result/note` 仍可写；draft 改动仍 `draftVersion+1` 并清审批。
- **删短时记忆走锁（R-7）**：宿主 `deleteShort` 改调 `memory-write-service.deleteShortRound`（角色写锁内、`.1` 轮转、标题/清晰度清理、写前备份）；并发 append 零丢失。
- **自检报告（R-12）**：`doctor.mjs` 改读 `DATA.bridgeConfig`（`data/bridge.json`）与 `DATA.state/bridge.log`；报告不再永远"配置不存在"。
- **文档/文案**：工作页与概览不再说"12 位码只在工作会话里"（改成主人私聊发码）；`GENZAI-SETTINGS`/`SUBSYSTEMS`/`PROMPT-TYPES`/`FILE-MAP`/`ARCHITECTURE`/`RELEASE` 数字与口径更新（418/418、1106 文件、24 个 src-ui、bili 44 条命令 + help）；`lib/client.js` 由 build-client 重建。
- **测试/证据**：新增 `test-bridge-turn-silent`、`test-bili-publish-guard`、`test-command-core-lock`、`test-memory-delete-round`；全量 `test-audit` **418/418**；插件 `npm test` **73/74**（最后一条 `test-prompt-modules-route` 是旧"预设小节/安全段"模型，pre-P33 也失败，归 1.0.8/R-14；`test-subsystem-main-tick` 已按会话继承+单槽冷却修好）；UI 五件 + `test-ui-render`；安装器 `--check`；清单 `--verify-ref HEAD` 0 问题。证据在 `_work/P33/`；case 见 `docs/cases/2026-11-27-p33-release-blockers.md`。
- **无数据迁移**：`data/`、`~/.dsh` 未写；版本仍 **1.0.7**，不 bump、不 tag、不 push。

### P31 误报与角色反馈（未发布，2026-11-27）

- **诊断预设**：诊断把 `data/bridge.json` 的父目录当程序根，去 `data/dsh/agent-presets/` 找 6 个预设，全部误报“缺少”。改用 `QQBOT_ROOT`，并用 DSH `agentPresets.list()` 查真实注册；拿不到清单只标“无法确认”，不冒充通过。
- **隐私误报**：`src/privacy.js` 的 `bare-long-number` 把日期/命令编号（`20261114`、`cmd-20261121-0028`）当严重隐私，回环地址 `127.0.0.1` 也算痕迹。策略升 v4：日期/编号/回环地址不再严重，裸 QQ 号/手机号/证件/住址/密钥仍拦截；日期在脱敏输出里保留。
- **日志归档**：安全页日志命中项新增「归档日志」；`POST /security {action:"archive-log", confirm:true}` 把 `plugin.log` 移到 `data/trash/<时间戳>/logs/data/plugin.log` 并写可恢复清单，新日志从空开始；失败不清空原文件。
- **命令表**：`/api/work` 新增 `allCommands`（含 QQ/B站/主循环）和 `counts.allActive`；工作页加「全部命令」+ 主人「取消」；取消只改状态，不删记录、不撤回已发消息。
- **QQ 回执**：`command.result` 接受 `sent/failed/messageId`（result 内/外）并保留；`sent>0 && failed=0 && 无 error` 时按成功记，摘要空时补“已发出 N 条”。界面显示“回写：成功/未成功 · 摘要 · 发出/失败 · 消息 id”。
- **等待报错**：`home_subsystem` / `home_command` / `qq_wait_for_messages` / `home_token` 的 catch 改用 `errorText`，不再出现 `[object Object]`；`MAIN_WAIT` 给可行动提示。
- **查额度**：控制面子系统令牌白名单加 `token-usage`，主循环可读 `home_token`；发送/管理端点仍拒绝子系统令牌。
- **术语/旧路径**：诊断/桥接/语音/桌宠/记忆卡等用户可见提示改当前页面名；插件 README 数据目录改 `<程序目录>/data`、API 前缀改 `/dsh-genzai-sim-agi`、一代 preset 引用收掉；`RULES.md` 提示词分层表路径/页面名更新；控制台日志前缀 `[surfcore]` → `[genzai]`。
- **测试/证据**：新增 `test-command-result`、`test-p31-ui`、`test-error-text`；全量 `test-audit` **414/414**；UI 五件、`test-ui-render` 152 项、`test-ui-hints`、`test-terminology`；安装器 `--check`；清单 `--verify-ref HEAD` 0 问题。证据在 `_work/P31/`。
- **无数据迁移**：`data/` 未动（仅用户点归档日志时写 `data/trash`）；版本仍 **1.0.7**，不 bump、不 tag、不 push。

### P30 深色可读、外观卡与 A 类参数补全（已验收，未发布，2026-11-27）

- **深色修复**：`console.css` 在 `body[data-ds-dark-theme]` 重算 `--qbw-*` 语义层；卡片/侧栏/正文/状态色不再落回浅色 fallback，不再白字白底；浅色 `:root` 不变。
- **外观卡**：`inject` 加 `theme`，接 DSH `ctx.theme`；「更新与关于」两栏下新增整行「外观」卡（浅色/深色/跟随系统），和 DSH 设置 → 外观同步，整个 DSH 一起变；服务缺失时只读兜底。
- **A 类参数**：bilibili 同类账号保护 20 项（判定与采样/聚拢回复/给鱼点赞）、QQ 表情匹配 2 项、QQ 语音 TTS 8 项、`directBypassDay` 1 项；参数中心与 QQ/B站 原页面同时出现，带默认值、恢复默认、风险徽章和短提示。
- **更新检查**：About 左栏新增「自动检查更新」3 项（`updates.enabled/checkOnStart/intervalMs`），不进参数中心；保存后下次启动 DSH 生效。
- **小修**：`DurationInput` 允许换行，修窄卡片里时长值/恢复默认被截断。
- **测试/证据**：新增 `test-p30-ui`；全量 `test-audit` **411/411**；`test-settings-catalog` **306 路径**；UI 五件、`test-ui-contrast`、`test-ui-render` 152 项；浅/深截图 1440/1100 0 溢出。
- **无数据迁移**：未新增/修改配置键、默认值、保存接口；`data/` 未动；版本仍 **1.0.7**，不 bump、不 tag、不 push。

### P29 参数中心与更新关于（未发布，2026-11-26）

- **导航**：8 组 15 项收成 5 组 14 项（总控制台 / 角色之家 / 平台 / 技能 / 系统）；平台项写 `bilibili`；参数中心不再占左侧导航。
- **更新与关于**：重构成上部两栏（左版本与更新，右关于）+ 下部更新记录/高级参数；更新记录合并版本时间线与更新日志；手动 zip 收进「更新遇到问题？」（失败时自动展开）；路径/开发调试放行留在右栏「项目信息」；删掉重复的使用指导三卡。
- **开发者模式**：界面统一改叫「开发调试放行」，说明只放行「外网可达」，不等于给 AI 开发权限；安全页/状态卡/弹窗/检查项同步。
- **参数中心**：从独立页移到「更新与关于」底部折叠条，默认收起；标题行搜索；诊断「去改设置」带关键词跳转；按 QQ / bilibili / 统一配置分块，再按中文分类分组；原始参数树兜底；额度/密钥/扩展/桌宠/安全加固/语音规则只给链接。
- **参数目录**：`05-schema.js` 收口内心 9 项、QQ 表情/图片/语音、工作、技巧程序、自动启动、记忆显示/清晰度；参数从约 250 项增到 323 项 / 272 个字段路径；分组名收敛（同类账号、唤醒次数保护、单轮保护、bilibili 工具路径等）。
- **小字/问号**：新增 `Field.inlineHint`，只给“0 = 不限 / 只影响下次加载 / 会扩大读取面”等必要字段常显；完整说明仍进 `?`。
- **文案/旧路径**：清掉 `/api/about` 的「人格页」「B站活动页」；止血提示改为「更新与关于 → 高级参数 → 单轮保护」；插件 README 数据目录/旧页面名按本代修正。
- **测试**：新增 `test-p29-ui`；全量 `test-audit` **410/410**；UI 五件、`test-ui-render` 152 项、`test-ui-contract` 31/31、`test-settings-catalog` 272 项、安装器 `--check`、发布清单通过。
- **收口补丁**：角色之家上下文开关移到「总控」卡标题右侧（关闭需确认，关闭后常显“平台仍收发、模型拿不到上下文”警告）；高级参数外层改成标准卡片；新增 [PARAM-COVERAGE](docs/PARAM-COVERAGE.md) 说明未收录键只做分类，不硬塞目录。
- 版本仍 **1.0.7**，不 bump、不 tag、不 push；截图在 `_work/P29-ui-*`。

### P28 发布前收口（未发布，2026-11-25，进行中）

- **R1 基线**：414/414、安装器/清单通过；303 个参数键扫描出 20 个 `fishGuard.*` 死键；16 页 × 2 尺寸截图 0 溢出（记忆页 55px 既有问题）。
- **R2 去前代**：删除黑话（引擎/路由/2 个 MCP 工具/8 个配置/参数中心组/提示词指令）、三套主动搭话、早安问候、`/api/social` 一代接口、`qq-chat` preset 引用、20 个死键、更多平台占位；「主动找主人」改为纯技巧，不再硬编码注入/自动播种；旧名收敛（`DATA_ROOT`/`__genzaiToast`/`versions.genzai`）；新增 `scripts/check-legacy-runtime.mjs` 只读共存检查并接入安装器。约 -3,975 行；门禁 **406/406**；`data/` 未动。
- **R3 仓库优雅化**：旧计划/旧 case/旧交接 402 个文件移到 `_work/archive-2026-11-25/`；重写 README（中英）、docs 索引/交接/轮次/设置/架构/文件地图/前代关系/数据位置/验收，新增 `docs/SECURITY.md`、`docs/P28-PLAN.md`；新增 `.github/workflows/ci.yml`、`SECURITY.md`、`CONTRIBUTING.md`、`.editorconfig`；本机路径脱敏；新增 `test-doc-links` / `test-personal-paths` 门禁；发布清单从 1475 降到 1081 文件。
- **R4 安全页**：新增 `src/integrity.js`（扫 `src/`、插件 `lib/`、`dsh/`、启动器、`package.json`，逐文件 SHA-256；本地基线优先、其次发布清单）；`/security` 增加 `integrity`/`attack`，第 8 条检查；`POST /security {action:"rebaseline"}` 二次确认后写 `data/state/integrity-baseline.json`（0600）。安全页重写为 4 状态卡（总体/本体/外网/权限）+ 4 分组（检查/记录/我的数据/高级），说明进问号；设置页只留“请从左侧栏打开”指引卡，控制台只从左侧栏进入。新增 `test-integrity`、`test-p28-ui`；全量 409/409。
- **R5 收口**：全量 409/409、安装器/清单/数据位置自检通过；真实界面截图（1440/1100 宽，0 溢出）；安全卡改 4 列/2 列；日志敏感信息分级（严重/留意）；`git bundle --all` 备份后，临时孤儿分支把 785 commits 压成 1 个提交、tree 完全一致，预演后删除。版本仍 1.0.7，未 tag/push。
- 版本仍 **1.0.7**，不 bump、不 tag、不发布；R4 需要完全重启 DSH（日志分级文案在再次重启后生效）。

### P27 技巧库 v4（未发布，2026-11-25）

- **数据 v4**：每条技巧有稳定书号 `no`、读者名单 `readers`、标签 `tags`；`numbers.json` 保证书号不复用，`meta.json` 支持索引重建，`shelves.json` 存五个系统各自的书单（只存书号）。`scope` 只做迁移/兼容，权限只看 `readers`。
- **读者**：`qq-group / qq-private / qq-owner / bili / pet`；主循环/工作永远全读；新技巧默认只有主循环/工作，其余手动授权；工具/搜索/提示词/run 四条路都按同一判据拦，不可见=404。
- **提示词**：只给 `【技巧 · 入口】`（`home_skill(list/search/read)`），不再注入 900 字索引/书单/正文；角色先拿索引（书号+标题+标签）再决定读。
- **工具**：`home_skill` 改为 `list/search/read/request/results/run/write`；`write` 只给主循环；新增 `home_skill_admin`（main-only）：`requests/approve/reject/set-enabled/readers/shelf/report-owner`。
- **申请审核**：子系统 `home_skill(request)` → target=main 的 ask 命令（≤8KB）→ 主循环 `home_skill_admin` 审/改/拒 → answer → 申请方下次唤醒看到结果；结果有已读标记，不重复。
- **高风险**：带程序层默认高风险；批准后 `report-owner` 复用主循环→主人 QQ 私聊，写 `skills/reports.json` + 安全事件；安全页新增「高风险技巧汇报」卡。
- **程序层**：只跑 1 级纯计算；主循环/主人批准默认启用，主人可停用；总开关保留。小程序只预留 `skills/<id>/app/manifest.json`（只读校验，不执行）。
- **语言模式/桌宠**：语言模式按 `功能:语言模式` + `模式:*` + `对象:*` 找，桌宠按 `功能:桌宠` 取；旧 id/scope 兼容；功能标签锁定。
- **系统示例移除（2026-11-25 主人要求）**：技巧库不再显示「群友版提示词 · 二代仿真（系统示例）」；preset / 提示词注入仍在，运行时源不变。
- **控制台**：技巧页重写为固定高度工作台——顶部搜索/标签/读者筛选、左书号列表、右「内容/权限与书单/记录」三页签；读者即时保存；五份书单加入/移出/排序；待审视图可通过/编辑后通过/拒绝；底部折叠设置与桌宠。
- **迁移**：`scripts/migrate-p27-skills.mjs`（dry-run/apply/check/幂等，只改索引/元数据/书单，不动正文/代码/示例）；真实角色 17 条已迁 v4，书号 1–17、功能标签 7、五份书单；备份 `_work/P27-backup-2026-11-25T04-58-05-999Z` 与 `data/backups/P27-skills-2026-11-25T04-58-05-999Z`。
- **测试**：全量 **414/414**；新增 `test-skill-v4/permissions/tags/search/requests/request-seen/reports/app-manifest`、`test-migrate-p27-skills`、`test-skill-pointer`、`test-skill-tools-admin`、`test-p27-function-tags`、`test-p27-ui`；UI 五件套通过。
- 版本仍 **1.0.7**，不 bump、不 tag、不发布；桥接需重启后生效。

### P25-R9 记忆入口（未发布）

- 提示词只输出 `【记忆 · 入口】`：清单和正文都不自动注入。
- `home_memory_deep` 新增 `layer="checklist"`：只返回清晰度/标题/时间/场景/id；正文用 `roundId/id + full=true` 再读。
- 主循环/QQ/B站共用入口；工作不再注入清单但工具可读。
- 旧的持久会话里仍有历史清单/正文；要彻底清掉需一次主循环 handoff 建新会话。
- 全量 400/400；`renderMemoryDigest` 只返回入口，`renderMemoryChecklist` 只在工具调用时生成。

### P26 记忆隔离（未发布）

- **范围收紧**：QQ 一个私聊/一个群各一份；B站整块 `bili` + 私信 `bili-dm`；空范围/`shared` 只给主循环/工作全权读，QQ/B站 看不到；`home_memory_deep` 的 roundId/name-short/评论都按范围拦。
- **主循环清单**：只列主人 QQ 私聊 + 主人 B站私信；群聊/B站公开活动不列；工作不再注入记忆清单（能力保留）。
- **跨会话申请**：`home_memory_access`（仅主循环）`create → ask-owner（QQ 私聊问主人）→ resolve`；同意给原文片段、申请方读一次即失效；拒绝带理由；记录进「安全与隐私」。
- **内心隔离**：QQ 群/普通私聊、B站只给情绪/情感；QQ 主人私聊/主循环/工作全量；注入块与 B站主编排不再带规划。
- **跨平台**：删 `qq-bili-memory`/`bili-qq-memory` 段与 provider；QQ 不再注入 B站 brief/recall，B站不再注入 QQ 近况；保留一行平台身份锚点。
- **B站私信**：新 `src/bili-dm-memory.js` 写 `bili-dm` 短时，主人 `isOwner`、`mid|ts|hash` 幂等；QQ 不可见。
- **图片修复**：模型目录按 provider 查不到时，不再把已知多模态 `deepseek-flash` 误判成纯文本；QQ 用 `genzai-qq` 别名也能返回图片内容（`src/model-capabilities.js` + 定向测试）。
- **控制台**：新增「跨会话记忆申请」只读卡；记忆页短时按会话、长时按范围筛选；删「手动记日记/新增关键记忆」（后端返回 `MEMORY_ADD_DISABLED`）。
- **提示词/迁移**：registry **26**；QQ 25 / 主循环 15 / B站 38 / 工作 19；`migrate-p26-memory-isolation.mjs` dry-run/apply/check/restore；真实角色已 apply 并修掉旧 `bili-materials` 退役地址（备份 `data/backups/P26-memory-2026-11-24T13-25-05-980Z/`）。
- **测试**：全量 **400/400**；新增 scope/access/inner/prompt/B站 DM/UI 测试；UI 五件套通过。
- **真机**：只读检查通过（`scripts/verify-p26-r7.mjs`）；群/B站私信/主人审批因测试条件暂缺，手工清单见 `docs/cases/2026-11-24-p26-r7-acceptance.md`，发布前需补。
- 版本仍 **1.0.7**，不 bump、不 tag、不发布。

### 变更

- **P25 记忆清晰度**：短时 10 分起、每天 −1，长时 10 分起、每 7 天 −1；主动读 +1（每组/条每天一次）；提示词只给入口，6–10/1–5 清单和正文都由角色用工具读；0 分进数字生命卡。
- **数字生命卡**：`memory-v2/digital-life/{short-term,long-term,critical}/` + `index.json`；0 分/批准遗忘归档；工作/主循环 `recall-archive` 恢复到 8 并回原层；短时归档会把对话写回。
- **关键遗忘**：主人点遗忘 → `forget-requests.json` pending、卡片灰但可见；主循环 `review-forget` 开关；同意归档、拒绝恢复；主人可强制；不限时间。
- **注入**：`memory-digest` 段只给「记忆 · 入口」；短时 3 万/会话、长时 1 万/角色、关键 1 万是工具清单上限，不随唤醒注入；角色用 `home_memory_deep(layer="checklist")` 读清单、再按 id/roundId 读正文。QQ `maxWakeChars` 60000。
- **交接修正**：`handoff.json` 只在**未消费**时注入一次；`lastHandoffAt` 作为已消费标记，主循环重启不再重放旧交接；`main-checklist` 加记忆项。
- **QQ wait 修正**：`consecutive-wait-limit` 改为按回合（turnId + turnStartAt）计；`purpose="reply"` 和立即返回的积压不计数；提示词明确 `reply` 只做发送前短静默、`messages` 才等下一句。
- **QQ 续聊短提示词**：同一会话后续唤醒只发「继续 · 同一段对话」+ 新消息快照 + 等待规则，不重发框架/工具/角色卡/记忆清单；`socialV2.continuationPrompt` 可关。
- **控制台**：清晰度条、`删除`→`遗忘`（3）、手动调 0–10（拖到 0 立即归档）、关键灰卡/强制归档、数字生命卡 tab、恢复。
- **B站**：`appendWatch` / `score` 自动写当前角色短时（key=`bili`）；同视频同天幂等、30 分钟聚一轮；旧 `bili-memory-card` 退役。
- **迁移**：`scripts/migrate-p25-memory.mjs`（dry-run/apply/check/restore）；真实当前角色迁移完成，数字生命卡 359 条；备份 `data/backups/P25-memory-2026-11-24T04-25-56-958Z/`。
- 新测 `test-memory-clarity/digital-life/capacity/digest/tools`、`test-p25-memory-prompt/ui/migration`、`test-bili-watch-memory`；全量 gate **393/393**。
- 版本 **1.0.7**；只 bump、不 tag、不出 zip。

## [1.0.6] - 2026-11-23

### 变更

- **P24 MCP 作用域收口（直连 preset 行）**：六个 GENZAI preset 直接把
  `@deepseek-ai/dsh-mcp-client` 作为子行挂载，不再在 profile 全局注册；普通 DSH 会话
  不再注入 `mcp__snowluma*` / `mcp__snowluma-host__*` / `mcp__web-search-safe__*`。
- MCP stdio 用 `command: !!js process.execPath` + `env: ELECTRON_RUN_AS_NODE=1`
  （Harness.exe 以 Node 模式跑脚本，避免 `process.execPath` 是 Harness.exe 的坑）；
  `args` 用 `!!js` 在运行时从 `~/.dsh/plugins/dsh-genzai-sim-agi` 的 realpath 推导，
  不写死本机路径。
- 新增 `src/preset-yaml.js`：source/patch/控制台共用 `!!js` YAML schema；
  `build-agent-preset-patches.mjs` 保留 `!!js` 并校验生成物。
- `setup-dsh.mjs` 不再写全局 MCP；旧 `# === qq-bridge MCP BEGIN/END ===` 与块外
  旧条目移除，保留用户注释，写前备份，幂等。`dsh-health.js` 改查旧块是否清干净 +
  preset 是否带直连 MCP 行。
- 新增 `test-p24-direct-mcp`；更新 setup/health/preset 契约测试；全量 gate **384/384**。
- 版本 **1.0.6**；按主人要求只 bump、不 tag、不出 zip。

## [1.0.5] - 2026-11-22

### 变更

- **P23 QQ 主人私聊“传声筒”**：简单话 QQ 自己回；要拍板/跨系统/拿不准才
  `home_command(ask, context=takeover)`。主循环 answer 写“要点 + 态度/边界”，QQ 用语言模式说，
  不再原样复读、不加新事实；`answer.takeover=true/false` 决定继续/退出，另有
  `home_subsystem(action="takeover")` 主动开关。8 秒铺垫、90 秒没回则取消 ask、退出接管、
  说“联系不上主循环了”后自己回，并给主循环留信箱。状态在 `data/state/relay-takeover.json`；
  有 pending ask 时 `qq_close_conversation` 409 `RELAY_ASK_PENDING`。B站 接管不变。
- **P23 私聊收尾护栏**：主人最后一句后 2 分钟内、且未明确道别时，close 返回
  409 `private-too-soon`；先接话/等对方补充，避免“暂时没接话”被当成结束。群聊不受影响。
- **P23 工具参数坏掉自动重试**：模型把 `qq_send_message` 的 `messages` 写成裸中文时，
  `MALFORMED_RESPONSE` 会让整轮直接结束；现在私聊识别这种错误，最多自动重试 2 次/10 分钟，
  要求 `messages` 用带引号的字符串/数组重发；MCP/提示词同步提醒“中文也要带引号”。
- **P23 小字/文档**：QQ 群分层、提示词注入的“序号/分组”等解释进问号；当前入口文档
  同步传声筒口径、registry 24 / 布局 14/25/39/19、新 `relay-*` 模块与状态文件。
- 新增 9 条 relay/私聊护栏/工具重试测试与 `test-p23-doc-sync`；全量 gate 383/383（R4 最终跑）。
- 版本 **1.0.5**；按主人要求只 bump、不 tag、不出 zip。

## [1.0.4] - 2026-11-22

### 变更

> 本版同时收进此前未发布的 P18–P21 改动（见下方“P18–P21 并入”）。

- **P22-R1 工具面收窄**：新增 `plugins/dsh-genzai-sim-agi/tool-surface.mjs`，按 profile
  计算 schema 隐藏名单；`genzai-tool-restrict` / `qq-tool-restrict` 改为
  “注册期 restrict + `tools/change` 补装 + 执行期 guard 兜底”。主循环隐藏全部
  `qq_*`/`bili_cli`/`office_*`/本地工具/`home_language_mode`/`home_work_fs`；
  QQ 隐藏 office/宿主状态/工作文件工具；B站 隐藏 qq；工作保留 office。
  `GENZAI_TOOL_SURFACE=off` 可只关隐藏、不关 guard。新
  `test-genzai-tool-surface`（50 项）与只读 `check-tool-surface.mjs`。
- **P22-R1 热修**：`src/windows-dpapi.js` 不再写死 PATH 里的 `powershell.exe`，按
  `SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe` 绝对路径解析（含
  `Sysnative` 兜底 / `GENZAI_POWERSHELL` 覆盖）。DSH 从精简 PATH 启动时 DPAPI 会
  `spawnSync ENOENT`，秘密字段读失败会让插件页 500；现在加“PATH 不含 System32 仍能
  DPAPI 往返”的回归测试。`genzai-tool-restrict` 同时补 `tools/change` 同步触发时的
  防重入（先登记再 restrict），避免宿主卡死。
- **P22-R2 快照摘要优先**：新增 `commandSummary`；`home_subsystem status/wait` 与
  `home_command list` 只回摘要（id/目标/状态/目标一句话/问题预览/结果摘要/计数），
  完整 `question/plan/verify/rollback/result/transitions` 用 `home_command(status,id)`
  单条取。以前一次 `status` 30 条完整命令最大 49k。
- **P22-R3 内心摘要 + tick 带 id**：`home_inner_state` read 默认 compact（规划 id/正文/重要度/状态，
  备注≤40，已完成只给计数，实测 25.5k→9.9k）；`view:"full"` 保留完整；同版本 10 分钟重复 read
  回 `unchanged`；写操作返回也默认 compact。主循环 tick 内心摘要 80→1200 字，直接带规划 id。
- **P22-R4 换段阈值 30 万**：`contextBudgetTokens` 默认 500000→300000；新增
  `handoffDecision`（30 万提醒，31.5 万 / 提醒 3 次 / 超 5 分钟强制，1.2→1.05）；
  提示词/主循环交接说明/当前角色清单同步 30 万；新 `migrate-p22-context.mjs`
  （dry-run/apply/check + 备份），当前角色 `main-checklist` 已迁移。
- **版本**：1.0.4；**未打 tag、未发布**；发布仍由发布会话决定。

### P18–P21 并入 1.0.4

- **P18-R2 提示词清理**：注册表 157→90，删 58 个退役定义 + 9 个从未启用段
  （7 条全局 + `token-usage` + `qq-send-limit`）+ 当前角色 15 条死覆盖；
  `REGISTRY_VERSION=20`，旧 store 按 71 个白名单 ID 清洗，自定义段保留。
- 四板块布局/注入内容不变，提示词行为中性；当前角色覆盖 61→46。
- **P18-R3 四份框架**：新增共享 `project-map`；四份框架同骨架（主循环 444 / QQ 643 /
  B站 1150 / 工作 661）；布局统一为「令牌 → 边界 → 清单 → 地图 → 框架」，
  main 14 / QQ 24 / B站 38 / work 18；`REGISTRY_VERSION=21`；框架+地图 981/1180/1687/1198 不缩水。
- **P18-R4 安全两层**：4 份 `*-boundary` 只写本系统不能做；6 个 preset 去掉 `【硬边界】` 只留身份；
  新增所有系统共用的 `dsh/agent-presets/_shared/hard-boundary.md` + 可编辑的
  `data/hard-boundary.md`（216 字，5 条红线），由 `preset-runtime` 注入 6 个 preset；
  `REGISTRY_VERSION=22`；当前角色覆盖 40→36。
- **P18-R5 主人私聊接管**：`src/owner-presence.js`（30 分钟 TTL，只记会话/角色/时间）；
  QQ 主人私聊/B站 `owner.mid` 私信写入；`qq-takeover`/`bili-takeover` 条件注入；
  `home_command(ask, context={kind:"takeover"})` → 主循环 `answer` → 原样发；
  `REGISTRY_VERSION=23`；QQ 25 段 / B站 39 段。
- **P18-R6 设置页收口**：系统预设页顶部新增「所有系统共用硬边界」编辑（来源/字数、
  保存/恢复/填入默认、清空警告），写 `data/hard-boundary.md`（原子写 + `.bak`）；
  接管段在注入层列表可单独关；P18 文档/术语/测试收口。
- **P19-R1 地图/框架/工具地址化**：`project-map`、四份 framework、四份 tools 改
  `inject:address`，运行时只注入必读清单里的 `home://prompt/<id>`，正文按需
  `home_prompt(read)` 读；项目地图补全角色之家与短时/长时/关键三套记忆；新增
  `work-tools`；`REGISTRY_VERSION=24`，94 段，工作 19 段；预览展开全文并标
  “实际按指针注入”。
- **P20 QQ 命令 key + DSH 工作区**：`target=qq` 命令 create 阶段必须有
  `payload.key`（或从 `refCommand` 继承）；旧三张无 key 单取消。新增
  `lib/subsystems/workspace.js`：按会话 ID/realpath 复用旧工作区；rename 同时兼容
  GUI 侧位置参数 `rename(id,title)` 与宿主对象参数 `rename({workspaceId,title})`；
  同一物理目录的旧同名工作区先改成 `（旧）`（保留历史会话），当前工作区再改成
  `GENZAI-*`；主循环/工作/B站共用一个入口，工作区标题不再掉成目录名。
  B站 还修了 junction 旧登记：`...\state\bili-agents` 不是 canonical，DSH 建会话时
  `attachSession` 会拿 realpath cwd 去比，永远失败；现在会建 canonical 新登记、
  旧登记让名后移除（只删登记，不删会话），B站 不再每 tick 报 attach 失败。
  QQ 派单 prompt 补 `【会话令牌】`（`deliverPrompt` 的 `includeAgentToken`），
  否则 QQ 发送/状态工具全 403，消息发不出去。
- **P21 工作区登记统一**：工作区逻辑从插件层收进 `src/subsystems/workspace.js`
  （唯一实现），主循环/QQ/B站/工作/黑话五个目录统一 canonical 化；旧 junction
  登记（`state\qq-agents` 等）迁移后删除登记（不删目录/会话），标题唯一；
  宿主 supervisor 启动时和桥接 DSH-ready 时各跑一次 `migrateWorkspaceSet`，
  不再“哪个系统先跑才修哪个”。QQ 的静态目录名也修正为 `qq-agents`。
## [1.0.3] - 2026-11-22

### 变更

- **历史清理**：前代仓库 7.43 GiB、旧数据副本 506.1 MiB、两个源码快照 40.7 MiB、旧发布包 9.36 MiB、
  21 张未引用截图 3.5 MiB 已删除；合计 **8.10 GiB / 128,043 文件**。`whale_girl` 移到工作区 `_work/whale_girl`。
  `data/`（角色/记忆/配置/备份）零改动；本机不再保留旧布局回滚副本，备份请直接复制 `data/`。
- **视觉底座**：新增唯一 GENZAI 强调色 `--qbw-accent: #4d6bfe`（DeepSeek 图标蓝，只做身份，不承载正文）；
  旧品牌粉/蓝写死值收掉；共享网格统一等高；插件面板只有约 281px 宽时，
  技巧页/角色卡六维/提示词预览/安全卡自动折成一列，不再横向溢出。
- **截图与验收**：`ui-tabs.mjs` 重写为当前 16 页 × 1440/1100 两档截图 + 布局测量，输出到 `_work/P17-ui/`；
  横向溢出和“同一行卡片高度差”可量化，不再把上下行误报成不等高。
- **文档与术语**：重写 `docs/README.md` 当前代索引；AGENTS 环境事实同步；
  当前文档/界面不再用前代说法（历史 case/计划保留原样）；新增 P17 清理与视觉底座 case。
- **版本**：1.0.3，**未打 tag、未发布**；发布仍由发布会话决定。

## [1.0.2] - 2026-11-22

### 变更

- **数据集中到一个文件夹**：所有个人数据现在只在程序目录下的 `data\`；
  `~/.dsh/surfcore` 改成了指向它的传送门。删 `data\` = 清空个人数据，复制它 = 完整备份，发布包不含它。
- **搬家器**：`scripts/migrate-data-home.mjs` 支持预演 / 真搬 / 自检 / 回滚 / 搬到别的盘 / 断点收尾；
  真搬先复制到临时目录、逐文件 sha256 校验，再原子改名；桥接在跑时拒绝。
- **我的数据页新增「数据位置」卡**：路径、来源、可写、打开文件夹、收尾旧目录、搬到别的盘，
  以及可重建大块（Electron/桌宠/ffmpeg/缓存）的一键清理；清理只碰白名单。
- **配套收口**：数据清单/导出根改为 `data/state/program`；安装器创建 `data/` 并拒绝旧数据并行；
  卸载 `--purge-data`（默认保留数据）；自动更新/诊断/界面文案/文档统一改认 `data/`。
- **界面文字规矩**：状态/上限/后果常显，解释进问号；常显小字 ≤80 字，由 `test-ui-hints` 门禁。
- **术语清理**：界面、插件代码、当前文档不再出现 SurfCore / 概览 / 目的机制；旧仓库与旧插件已归档。

### 升级注意

- 本机已迁移完成：2273 文件 / 506 MB 进 `data/`，旧 `surfcore` 是备份 `surfcore.pre-migration-*` + 传送门。
- 从旧版升级时：停桥接 → `node scripts/migrate-data-home.mjs --apply` → 重启 DSH；
  安装器检测到旧数据且未迁移会拒绝继续。
- 需要**完全重启 DSH** 才会加载新的宿主路由与页面。
- 本版由开发会话按主人要求 bump；**未打 tag、未发布**。

## [1.0.1] - 2026-11-21

### 变更

- **安全与隐私 / 更新与关于两个页面的卡片全部改为默认折叠**：首屏只留状态卡和卡片标题，
  想看明细再点开；避免一进页面就是一大片说明。
- **删除前代留下的「更新通道」（main / dev）**：本项目没有上游仓库、也不发 dev 预发布，
  单选、状态卡与后端 `set-channel` 接口一起移除；发布 dev 构建的脚本仍保留，但界面上没有开关。

## [1.0.0] - 2026-11-21 · 正式发布：安全与隐私 / 更新与关于

这是本项目自己的 **第一个正式版**（`v1.0.0`）。从这一版起，版本号按 `docs/VERSIONS.md` 走：
小修 +0.0.1、新功能 +0.1.0、大更新 +1.0.0。

### 这一版做了什么（P15 五轮）

1. **安全底座**：安全页不再猜——Windows 用 `icacls` 真查真收紧；新增「外网可达」结论；
   开发者模式/临时放行有文件、有审计、有全站横幅。
2. **安全落地**：唯一硬闸真正接线（外网可达时除安全/关于页外全部 503）；本地限流
   （读 600/写 60/配置 10 每分钟）；模型写路径限频（内心 90/技巧 20/记忆 60/信箱 30 每小时）；
   控制台令牌 5 分钟错 10 次锁 5 分钟。
3. **数据隐私**：9 组数据清单；导出永不含密钥值；删除=归档可恢复；日志默认只记事件；
   发布包有数据边界门禁。
4. **版本与更新**：删除前代更新目标；`docs/VERSIONS.md`；「更新与关于」有版本时间线与手动 zip 安装。
5. **收口**：全量门禁、清单、tag、发布 zip 与文档对齐。

### 升级注意

- 本版需要**完全退出 DSH 再打开**；从旧包升级请用「更新与关于 → 手动安装 zip」。
- 数据目录仍是 `~/.dsh/surfcore`，**没有迁移**；旧 `0.8.9` 只作回滚备份。
- 日志从现在起默认不记聊天/记忆原文；旧日志不自动改写，可在「我的数据」归档。
