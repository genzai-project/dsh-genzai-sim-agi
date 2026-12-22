# 参数目录覆盖策略（PARAM-COVERAGE）

> 用途：回答「原始参数树里有、目录里没有的键，要不要补进参数中心」。
> 结论：**不全补**。只补“真可调、没有别的入口”的键；其余分类处理。
> 数据来源：2026-11-26 只读统计（只统计键路径，不打印值）。
> 2026-11-26 P30：A 类已按运行中 `/config/defaults` 复核为 **31 项**，R4/R5 已全部补进目录；`updates.*` 只在 About 做自动检查。
> 2026-12-06 P55：**没有新增配置键**；同类账号配置只是从 QQ/B站 页搬到「系统 → 同类账号保护」，
> 键名/默认值/读写路径不变；会话技巧是文件数据，不新增配置；场景映射写死在 `src/prompt-scenarios.js`。
> 2026-12-07 P56：新增 **`mobile.*` 10 个键**（手机网关），默认关；专属界面在「系统 → 手机端」与手机「我的」页，见 §2-B.1。
> 2026-12-07 P57-R13：新增 `mobile.replyWindowMs`（默认 3000），`imageMaxBytes` 默认放宽到 20MB/硬顶 24MB。

### B.1 `mobile.*`（P56 的 10 键 + P57 的 `replyWindowMs`，共 11 键；专属界面，不重复进参数中心）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `mobile.enabled` | `false` | 网关默认关闭；开启必须电脑端按钮 + 二次确认 |
| `mobile.port` | `3199` | 网关端口；冲突报错 |
| `mobile.bindHost` | `"0.0.0.0"` | 当前版本固定；对端仍只允许私网 |
| `mobile.pairingWindowSec` | `300` | 配对码有效期（分钟级 60–3600） |
| `mobile.maxDevices` | `8` | active 设备上限（1–8） |
| `mobile.messagePerMin` | `30` | 每设备 `/m/api/e` 限流（1–600） |
| `mobile.imageMaxBytes` | `20971520` | 图片明文上限（64KB–24MB；默认 20MB） |
| `mobile.replyWindowMs` | `3000` | 回话静默窗（1000–10000；窗内连发合并成一轮，QQ 不影响） |
| `mobile.uploadRetentionDays` | `30` | 手机上传图保留天数 |
| `mobile.outboxRetentionDays` | `7` | ta 发手机图保留天数 |
| `mobile.auditRetentionDays` | `90` | 审计保留天数（轮转 512KB） |

> 同源：`lib/mobile-config.js` 的 `DEFAULT_MOBILE`；`config.example.json` 的 `mobile` 块；
> 手机页设置卡只改这 11 键（不含端口/服务端地址）。改完网关按新配置重建，不重启 DSH（端口/开关立即生效）。

## 1. 现状

参数中心目录来自 `05-schema.js` 的 `F()` 路径。把三份配置摊平后对比：

| 配置 | 总键路径 | 目录未直接覆盖 |
| --- | --- | --- |
| QQ 配置 | 412 | 204 |
| bilibili 配置 | 107 | 50 |
| unified 配置 | 101 | 98 |

这些数字**偏高**：`05-schema.js` 里 `dynamics.kinds.*`、`socialV2.tools.*`、`preferences.weights.*`、`pricing.models.*` 是循环/模板生成的，按字面量抓 `F("...")` 抓不到，但它们运行时已经在目录里。

## 2. 四类处理

### A. 可补（真可调、没有专属界面）

2026-11-26 P30 复核后的最终候选（共 31 项，R4/R5 补）：

- bilibili 同类账号保护 **20 项（R4 已补）**：`sampleSize`、`maxFishTopLevel`、`maxFishMids`、`includeHotSample`、`extraFishMids`、`exemptMids`、`failCooldownMinutes`；`gatherEnabled`、`gatherMaxReplies`、`gatherMaxFishReplies`、`gatherMaxAgeHours`、`gatherCooldownHours`；`likeEnabled`、`maxLikesPerDay`、`maxLikesPerRun`、`likeFishReplies`、`likeGapMinMs`、`likeGapMaxMs`、`likeAfterCommentMs`、`failedLikeCooldownHours`。
- QQ 表情匹配 **2 项（R4 已补）**：`socialV2.sticker.match.topK`、`minScore`。
- QQ 语音 TTS **8 项（R5 已补）**：`socialV2.voice.tts.enabled`、`route`、`baseUrl`、`endpoints.local`、`endpoints.cloud`、`timeoutMs`、`maxChars`、`character`。
- QQ 唤醒次数保护 **1 项（R5 已补）**：`socialV2.tokenGuard.directBypassDay`。
- **P41 QQ 交付 9 项（已补，QQ 页「详细设置 → 交付文件」）**：`socialV2.delivery.enabled`、`maxImageBytes`、`maxVideoBytes`、`maxFileBytes`、`maxPer10Min`、`maxPerHour`、`keepRecent`、`pendingTtlDays`、`webImageEnabled`；`socialV2.tools.sendFile` 走工具面开关，不重复补。
- **P46 控制台显示 2 项（已补，记忆页「显示设置」）**：`characterHome.memoryUi.consoleMessages`（默认 80）、`consoleStream`（默认 false）；旧 `transientLines` 保留键但不再显示。它们只影响这一页，不进参数中心。
- **P49 看视频 v3 3 项（已补，B站 页「档位与预算」卡，P49-R6）**：`watch.hd`（默认 false）、`watch.budget`（0=自动，≤1,400,000）、`watch.maxCells`（0=自动，≤24）。`data/bili.config.json` 的 `watch.*`；CLI 读取顺序 flag > `watch.*` > 档位。
- **P54 可靠性/视频二期（已补，参数中心）**：`commands.reclaim.{enabled,qqMs,biliMs,mainMs,paintMs,workMs,intervalMs}`（work 0=不自收）、`kernel.{stuckTurnMs,stuckRecoverMs,autoSteerStuck,autoRestartStuck}`、`video.library.{enabled,scanOnOpen}`、`video.clips.{count,minSec,maxSec,weights}`；默认值在 `src/subsystems/config.js` / `lib/video-config.js`，参数中心只读展示，改完重启生效。
- 更新 **8 项**：`updates.*` 不进参数中心；R5 只在 About 暴露 `enabled`、`checkOnStart`、`intervalMs`。

误列修正（原文档写错，P30-R1 删除）：

- `socialV2.wake.localFilter*`：默认配置和代码里都不存在。
- `socialV2.wait.mode`：默认配置和代码里都不存在。

补法：在 `05-schema.js` 建独立组，给中文名、一句人话、默认值/单位；有风险的加 `risk` / `inlineHint`。不要从原始树自动生成。

### B. 已有专属界面（不补，只给链接）

- `subsystems.*`：开关页七个子系统 + 模型/强度卡（含 `subsystems.paint`、`subsystems.game`）。
- `admin.*` / `ownerQQ` / `allow.*` / `deny.*`：管理员、白名单、黑名单。
- `night.windows`：bilibili 作息窗口编辑器。
- `owner.mid` / `owner.name` / `persona.*`：bilibili 身份与角色卡。
- `memory.qqToBili.*`：记忆同步卡（如有旧入口，按页面实际情况给链接）。
- `localText.*`（含 tasks/limits/roles）：P37「技能 → 文字」页专属；参数中心不重复补。
- `music.*`（tags/clap/identify/demucs/speakers/stream/language/deepListen/tts）：P54-R8「技能 → 音乐」页专属；参数中心「统一配置 → 音乐」同源，旧 `video.music.*` 只读回退。
- `socialV2.localText.roles`：文字页逐角色开关；`socialV2.tools.localText` 走工具面。
- `fishGuard.*`（QQ 同类账号识别/保护 + B站 5 组）：P55-R7 起统一在「系统 → 同类账号保护」页，
  原 QQ/B站 页只留指针；键名/默认值不变，参数中心不重复补。

### C. 动态/模板键（不是真缺）

- `dynamics.kinds.*`（四类动态循环生成）
- `socialV2.tools.*`（工具开关按 config 动态生成）
- `preferences.weights.*`（口味权重）
- `pricing.models.*`（价格表）
- 其他 `F(\`...\`)` 模板路径

处理：不重复补；如果统计脚本要列，先排除这些前缀。

### D. 旧代/内部/实验/密钥（不补进正常 UI）

- `version`、`qqbotRoot`、`bridge.*`、`ui.*`、`platforms.enabled/planned`：运行内部。
- `memoryCard.*`、`alignment.*`、`memory.qqToBili.*`、`vectorMemory.*`：旧代/实验；先确认是否还在用。
- `promptGate.enabled`：默认下线，刻意不给界面。
- `dsh.authToken`、`snowluma.accessToken`、`vectorMemory.token`、`vectorMemory.packSharePassword`：凭据/密钥，绝不展开成普通字段。
- `snowluma.downloadUrl/webui*`：内部地址，不是日常设置。

处理：留在原始参数树/诊断兜底；不写进正常目录。

## 3. 判定口径

补一个键之前问三件事：

1. 它改的是**用户能理解的行为**吗（不是内部版本/缓存/密钥）？
2. 它**没有别的页面入口**吗？
3. 改错时**有可恢复路径**（底部保存、恢复默认、原始树）吗？

三条都满足才补；缺一条就留在原始树或链接。

## 4. 原始参数树的定位

- 原始树不是“第二套设置”，是**目录没覆盖时的兜底**：显示原始键路径和值，不带中文名/默认值/风险提示。
- 日常路径仍是参数中心目录；原始树默认折叠在「高级设置」里。
- 需要排查“这个键到底在哪”时，用原始树；需要给用户改时，先补目录。

## 5. 后续动作

1. **P30-R4（已完成）**：补 bilibili 同类账号保护 20 项 + QQ 表情匹配 2 项；按组拆开，带 `test-settings-catalog` / `test-ui-render`。
2. **P30-R5（已完成）**：补 QQ 语音 TTS 8 项 + `directBypassDay`；`updates.*` 只在 About 三项，不进目录。
3. 统计脚本只做只读报告，不自动写 schema。
4. 每次补完更新本文件与 `CHANGELOG`；R6 把本页“候选”改成“已完成”。
