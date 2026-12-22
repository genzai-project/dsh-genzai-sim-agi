# 工具命名与工具面（TOOL-NAMING）

> 状态：**已生效（2026-11-29 完全重启后实测）**：新会话工具名 `mcp__genzai__*` / `mcp__paint__*`，无旧名；**P80 起第三种前缀 `mcp__game__*`**（游戏子系统，独立服务）。
> 真源：`src/tool-scope.js`（名单、隐藏、白名单）；本页只解释规矩，不复制名单。
> **当前工具代际 17**（P80-S6 新增主循环可用的 `home_game` + 游戏子系统的 `mcp__game__*` 10 个工具；P76-S2 新增主循环唯一统一能力入口 `home_capability`，仅 `main`，受 `socialV2.tools.capability` 开关：关=注册期不注册+守卫拒绝、旧工具照常；上一代 16 为 P76-S2 `home_capability`；15 为 P74-R11 `home_subsystem` 动作/schema 变化（set-rhythm 取代 set-heartbeat；旧定时心跳退场）；12 为 P74-R7 sleep 新语义 + alarm-*，去 wake；P73-S5 新增主循环/微信面可用的 `home_wechat_note` 时 11；P71-S8 新增 DSH 原生 `cua_run_code` 时 10（主循环，仅电脑权限租约有效时可见/可调）；P67-S3 新增 `home_eye` 时 9；P66-R21 新增 `home_pet` 时定 8，之前 P56-R6b 定 7。
> P57/P58/P59 都没加新工具——P58 只在 `home_memory_deep` 里加了 `search-archive`/
> `recall-archive` 两个**动作**，P59 只给 `bili_cli` 加可选 `token`、给 `home_console_say` 加可选 `room`，
> 按 §3-7 的规矩「加参数/加动作不加代际」；`home_pet`/`home_eye` 是新工具名，所以每次 +1）。

## 1. 工具名怎么拼

DSH 把每个外部工具拼成：

```text
mcp__<服务名>__<工具名>        例：mcp__genzai__qq_send_message
```

- 只允许 `[A-Za-z0-9_-]`，总长 ≤ 64；超了 DSH 会改写成带哈希的名字，等于换个名字，必须避免。
- DSH **没有显示别名**：想让工具名好看，只能改服务名或工具名本身。
- preset 在会话创建时装配 ⇒ 改服务名/工具名都要 **完全重启 DSH** 才生效。

## 2. 三个服务（三种前缀）

| 服务名 | 前缀 | 入口文件 | 谁挂它 | 工具域 |
| --- | --- | --- | --- | --- |
| `genzai` | `mcp__genzai__*` | `src/mcp-snowluma-safe.js` | 全部 GENZAI preset | `qq_*`、`home_*`（含 P55 `home_qq_note`、P56 `home_mobile_send`、P80 `home_game`）、`bili_cli`、`video_cli`、`web_search`、`web_fetch`、`qq_gateway_status`；P59：`bili_cli` 增可选 `token`（写命令必须）、`home_console_say` 增可选 `room`、`qq_gateway_status` 返回通道列表 |
| `paint` | `mcp__paint__*` | `src/mcp-paint-server.js` | 只有 `genzai-paint` | `paint_status`、`paint_image`、`paint_video`、`paint_music` |
| `game` | `mcp__game__*` | `src/mcp-game-server.js` | 只有 `genzai-game-mc` / `genzai-game-mindustry` | `game_status`、`game_brief`、`game_state`、`game_events`、`game_say`、`game_look`、`game_action`、`game_mode`、`game_recap`、`game_call`（10 个） |

- 服务名与 preset 里的 `serverName` 必须一致；行 id 用 `mcp-genzai` / `mcp-paint` / `mcp-game`。
- **为什么游戏不塞进 `genzai`**：① 游戏会话是**另一个进程边界**——`src/mcp-game-server.js` 由 preset 用 `GENZAI_GAME=mc|mindustry` 拉起，一个进程只服务一局，和「主服务常驻、谁是主循环谁挂」不是一回事；② 工具面要**按游戏隔离**（MC 的工具不该出现在 Mindustry 会话里），分服务直接靠注册期过滤，不用在同一进程里再分叉；③ 鉴权/审计跟着游戏适配器走（Numen/Mindustry token 只在 game server 内），主服务不该看到；④ 与 `paint` 同构：独立服务、独立 profile、独立 preset，坏一处不牵连主循环。
- **游戏工具的动作/分段（不是新工具名，加动作不改代际）**：`game_action.type` 只认 `follow / stop / come / move / gather / build / defend / mark / ping / transfer / repair`（各游戏再收窄，Mindustry 的「维修」就是 `repair`）；`game_state.section` 只认 `self / players / resources / events / entities / blocks / chat`；`game_mode` 只认 `teammate / advisor / spectator`。细节见 [`TOOL-SURFACE.md`](TOOL-SURFACE.md) §3。
- 入口文件名保留历史名（`mcp-snowluma-safe.js` 等）是**开发者视角的历史**，不是对外标识；不再据此判断服务边界。
- `snowluma.*` 配置键、`src/snowluma-conn.js`、页面 `16b-snowluma.js` 说的都是 QQ 网关软件 SnowLuma 本身，**保留**，不要一起改。

## 3. 命名规矩（写新工具前先看）

1. **域前缀**：QQ 相关用 `qq_`，角色之家（角色卡/内心/记忆/技巧/命令/信箱/额度/提示词/本地文字）用 `home_`，B站 用 `bili_*`，联网用 `web_*`，画画用 `paint_*`，游戏用 `game_*`（**只存在于 `game` 服务**，不挂 `mcp__genzai__`）。
2. **动词 + 对象**：`qq_send_message`、`home_inner_state`、`web_fetch`；不要用 `bili_cli` 这种“域 + 形态”的新名字（历史遗留，保留不改）。
3. **名字里不出现产品名**：不写 `snowluma`、`ollama`、`comfyui` 这类实现名；实现名放描述和配置键里。
4. **一个服务一套工具面**：工具必须按 `GENZAI_TOOL_SCOPE` 在**注册期**过滤，用不到的 profile 连 schema 都不注册（不是执行期才拒绝）。
5. **开关与名单同源**：工具开关写 `socialV2.tools.*`；名单/隐藏/白名单只写 `src/tool-scope.js`，别在页面或服务里再抄一份。
6. **“发文件”只有一个名字**：`qq_send_file`（`socialV2.tools.sendFile`）。它只认交付清单编号/条目 id，
   **不接受路径参数**；不要新增 `qq_send_path` / `qq_upload` 这类会诱导模型传本机路径的名字。
7. **改前缀/服务名必须 `TOOL_GENERATION + 1`**（`src/tool-scope.js`），**给主循环新增/删除工具也要 +1**。
   主循环会话跨重启继承，旧会话会继续用旧工具名撞白名单、或看不到新工具（schema 创建时装配）；
   代际一变，supervisor 启动时自动归档旧会话。只给其它 profile 增删工具不动代际；只改显示文案不动代际。
   P46-R3 新增 `home_console_say`（只给 `main`）时 `TOOL_GENERATION` 2→3；P53-R3 新增 `video_cli`
   （只给 `main`/`bili`）时 3→4；P54-R14 新增 `home_music`（只给 `main`/`bili`）时 4→5；
   P55-R5 新增 `home_qq_note`（只给 `main`/`qq`）时 **5→6**；P56-R6b 新增 `home_mobile_send`
   （只给 `main`）时 **6→7**；P66-R21 新增 `home_pet` 时 7→8；P67-S3 新增 `home_eye` 时 8→9；
   **P71-S8 新增 DSH 原生 `cua_run_code`（只给 `main`，且只在电脑权限租约有效时）时 9→10（当前值 10）**。
   - **P59 没加新工具，代际仍 7**：`bili_cli` 只加**可选参数** `token`（写命令必须，读命令不传）；
     `home_console_say` 只加**可选参数** `room`；`qq_*` 的工具名与参数不变（仍 `key`+`token`）。
     按本节规矩「加参数/加动作不动代际」，旧主循环会话不用因代际重建。
   - **加动作不算加工具（也不动代际）**：P58 就是这样——工具名与参数不变、只在已有工具的
     `action` 枚举里加新动作时，`TOOL_GENERATION` 不加。`home_memory_deep` 只多了两个动作
     （`search-archive` 只读找归档、`recall-archive` 主循环复用工作面已有能力），工具数/工具名/代际都还是 **7**
     （`src/mcp-snowluma-safe.js` 的 schema 预算随动作说明微调，属于文案）。反例：P58 的 `home_character_card`
     只是 read 的默认可见字段变少（核心 107 + 已填），也没有新工具，同样不动代际。
9. **发到手机工具（P56）**：`home_mobile_send` 只给 `main`；动作 `list/send/recent/status`，
   参数 `key/token/action/item/note`，**没有路径参数**——只发命令产物图片（类型/大小/敏感名/魔数四道锁），
   音频/视频/文档当前版本不发手机。QQ/B站/画画/工作/开发 profile 注册期隐藏 + 执行期拒绝，
   不要新增 `home_mobile_upload`/`home_mobile_path` 这类平行名字。
10. **会话技巧工具（P55）**：`home_qq_note` 只给 `main` + `qq`；动作 `list/read/write/append/remove`，
   参数 `key/token/targetKey/body/term/meaning/confirmed/section`；描述一句话「本会话技巧
   （群黑话/私聊口癖）：只能读写自己 key」。QQ 会话只能操作自己 key，主循环可跨 key（`targetKey` 必填），
   B站/工作/画画注册期就看不到；不要新增 `qq_note_*` 之类的平行名字。
11. **群聊（P59，不新增工具）**：`home_console_say` 增可选 `room`（≤64、`[A-Za-z0-9_-]`）；带 `room` 时写**群记录** +
    该角色短时 `group:<roomId>`（`scene='群聊'`），**不写私聊 console-log**；不带 `room` 行为逐字不变。
    不要新增 `group_send` / `qq_group_*` 这类平行工具——群聊没有新工具面。
12. **多 QQ 通道（P59，不新增工具）**：`qq_*` 仍然只带 `key`+`token`；桥接按「key → uin → 通道 → 角色」路由，
    多通道下没有该 uin 的通道 → `QQ_CHANNEL_NOT_SET`、通道离线 → `QQ_CHANNEL_OFFLINE`，**不猜主通道**。
    `qq_gateway_status` 增 `channels[]`（打码 uin/角色名/在线/端口/最近错误）与 `channelsSource:'live'|'snapshot'`；
    不要新增 `qq_channel_status` / `qq_channel_send` 这类平行名字。
13. **B站 写授权（P59，不新增工具）**：`bili_cli` 增可选 `token`；**写命令必须带**【会话令牌】，
    MCP 内部先 `POST /api/socialV2/bili-authorize` 再 spawn；不是账号主人回 `BILI_ACCOUNT_READONLY`。
    读命令不需要 token。不要新增 `bili_authorize` / `bili_owner` 工具。

8. **`bili_cli` 与 `video_cli` 分工（P53）**：B站 互动/看片/评论/动态/私信/历史仍走 `bili_cli`（命令清单不变）；
   听音频、识曲、音乐材料、本地视频转写走 `video_cli`（`status / watch / listen / music / identify / library / ask / clips / help`）。
   两者互不替代：提示词只告知“有 `video_cli`”，不改变 B站 的作息/额度/权限/回复风格。`video_cli` 只对
   `main`/`bili` 可见（其他 profile 注册期隐藏 + 执行期拒绝）。
   P53-R11 的显存租约/Ollama 启动/视频页显存卡**不新增工具**：租约是画画/本地文字/视频页的宿主能力，
   页面走 `/video`，`video_cli` 的命令清单不变。
   P54 只给 `video_cli` 加**子命令**（`ask` 取证据+关键帧、`clips` 高光、`listen --speakers/--stream/--language`、
   `music --speak`），工具名/工具数/代际都不变；音乐页走 `/music`，不新增 `music_cli`。

## 4. 新增一个工具（三步）

1. 在 `src/tool-scope.js` 把它加进对应名单（`QQ_TOOL_NAMES` / `HOME_TOOL_NAMES` / `WEB_TOOL_NAMES` / `BILI_TOOL_NAMES` / `GAME_TOOL_NAMES`），需要时标开关 `TOOL_CONFIG_FLAGS`；**换服务/换前缀还要动 `PROFILES` 与 `gameAllowedToolFor` 这类 profile 白名单**（游戏面见 [`TOOL-SURFACE.md`](TOOL-SURFACE.md)）。
2. 在服务入口用 `registerTool`（或 `server.tool`）注册；名字不带 `mcp__` 前缀，描述 6–180 字、参数说明 ≤120 字（P34 的 schema 预算）。
3. 跑门禁：`test-genzai-tool-surface`（名单 ↔ 注册对账）、`test-mcp-tool-naming`（前缀/长度/preset/每 profile 可见数）、`test-mcp-servers-stdio`（真拉起）。缺一步都会红。

## 5. 迁移表（旧 → 新）

| 旧 | 新 | 备注 |
| --- | --- | --- |
| `mcp__snowluma__*` | `mcp__genzai__*` | 前缀整体改名，raw 名不变 |
| `mcp__snowluma-host__snowluma_status` | `mcp__genzai__qq_gateway_status` | 并入主服务；仍只给 B站 |
| `mcp__web-search-safe__web_search` | `mcp__genzai__web_search` | 并入主服务 |
| `mcp__web-search-safe__web_fetch` | `mcp__genzai__web_fetch` | 并入主服务 |
| `mcp__paint__*` | 不变 | 画画独立服务 |

## 6. 哪些地方不回改

- `data/`（历史计费报表、用户技巧库正文）与 `~/.dsh` 会话历史：保留旧名，只读体检、不回写。
- `CHANGELOG.md` 的 1.0.x 历史段、已归档计划（工作区 `_work/plans/P37-PLAN.md` 等）：保留旧名。
- 白名单之外若还有旧名，`test-mcp-tool-naming` 会红。

## 7. 怎么自查

```powershell
node scripts/test-mcp-tool-naming.mjs      # 命名契约 + 每 profile 可见数
node scripts/test-genzai-tool-surface.mjs  # 名单 ↔ 注册对账
node scripts/test-mcp-servers-stdio.mjs    # 真拉起服务
node scripts/check-old-tool-names.mjs       # 只读体检：data/ 与会话缓存里还剩多少旧名（只报告）
```

## 8. DSH 原生工具例外（P71-S8：CUA）

- `cua_run_code`（以及原始 `cua`）由 DSH 0.3.0 自带 `@deepseek-ai/dsh-cua` 注册，**不是我们的 MCP**，所以不穿 `mcp__genzai__` 前缀、不新增 `home_*` 工具；名字由 DSH 版本决定，登记在 `src/tool-scope.js` 的 `CUA_TOOL_NAMES` 与 `src/computer-policy.js`。
- 工具面：只给 `genzai-main` 且**电脑权限租约有效**时可见/可调（`genzai-tool-restrict` 动态 `tools.restrict` + `tools.guard`）；QQ/B站/工作/画画/开发及其它 profile 永远隐藏 + 拒绝。给主循环新增了这个原生工具 → `TOOL_GENERATION` 9→10（旧主循环会话下次启动自动归档）。
- 命名/代际/白名单仍以 `src/tool-scope.js` 为真源；**不要为 CUA 另造 `home_computer` 这类包装工具名**（当前版本不做，避免双入口/双守卫）。CUA 安全门禁在 `src/computer-policy.js` / `src/computer-gate.js` / `lib/computer-lease.js`，见 `docs/PET.md` §21。
- 注意：`ui-cua.enabled` 是 DSH profile 全局开关；启用后其它 DSH 会话（含自带/子代理会话）也会拿到 `cua_run_code`，桌宠租约只约束 GENZAI presets（见 `docs/PET.md` §21.2）。开发期保持关，S13 R51 由主人现场开。
- **P71-S9（电脑任务，报电脑任务进度；不新增工具名/不改代际，仍 10）**：电脑任务进度/完成/失败用既有 `home_pet` 的新动作 `computer` 回报——`home_pet(action="computer", taskState="running|done|failed", totalSteps=…, text="≤120 字进度或结果")`，`pet-tool` 把它路由到 `/pet-api/computer/report`；状态/暂停/取消走宿主 `/pet-api/computer/task` 与页面 `/pet/computer`。**加动作/加参数不动代际**（按 §3 第 7 条），所以不新增 `home_computer` / `home_task` / `computer_task_*` 这类包装名；S9 的桌面多步流程复用 DSH 原生 `cua_run_code`，没有第二套键鼠/电脑工具。

## P74-S7（R22/R24）工具代际与能力目录

- **当前工具代际 17**（P76-S2 新增 `home_capability`：仅 `main` 的 `list|run|status|cancel` 统一能力入口，经宿主回环调用能力内核；关闭 `socialV2.tools.capability` 可回退旧工具面。P80-S6 把代际推到 17：主循环新增 `home_game`、游戏面新增 `mcp__game__*`）：`src/tool-scope.js` 静态名单/profile 白名单 + `src/role-runtime/tool-visibility.js` 能力层（QQ/微信移除弹窗提问/待办/第三方压缩；QQ 修正 home_language_mode；QQ 语音/表情/交付、微信语音/朋友圈按配置开关下发）；守卫、MCP 注册期与预设指纹共用；能力/预设变化旧会话按既有机制退役。
- QQ 旧收尾/设唤醒工具仅兼容保留 schema/guard（默认提示词不再要求）；`home_subsystem` 新增 `checkpoint` 轻量台账动作（不新增工具名）。第三方压缩 `compress/decompress/search_context/acp_status/acp_cache` 对所有 profile 不放行。

## P76-S7（R21–R22）电脑通用流程 / 付费动作 / 技巧沉淀（不新增工具名、不改代际，仍 16）

- **不新增工具、不新增自研键鼠**：电脑操作仍只用 DSH 自带 `cua_run_code`（及 raw `cua`），白名单/隐藏/profile 不变（`src/tool-scope.js` 真源）；`genzai-main` persona 与 `src/computer-task.js` 的投递块只把通用流程写清楚（看当前窗口/界面 → 拆小步骤 → 一次一步 → 验证 → 失败换安全方案或问主人 → 用既有 `home_pet(action="computer", taskState, totalSteps, text)` 回报）；不针对某个软件写死脚本，未适配软件不保证成功。
- **付费动作 `paid_action` 是 CUA 守卫里的 actionKind（小写 token，不是工具名）**：`src/computer-policy.js` 新增 `paid_action`（先问）→ `src/computer-gate.js` 沿用现有一次性「允许这一步」approval（绑定 actionKind + 租约 + 60 秒 + 单次），拒绝回 `PET_COMPUTER_APPROVAL_REQUIRED`/`PET_COMPUTER_APPROVAL_DENIED` + `actionKind:"paid_action"`；提示/标签（页面、菜单、托盘、气泡）写「付费模型/收费生成/开通套餐或订阅」并导向 `home_capability` 受控通道。真正的付款/充值/购买词仍走旧 `payment` 硬禁止。审计仍只 `{at,event,actionKind?,result}`，不含原文。
- **`home_pet(action="computer")`**：参数/动作 enum/回报形式不变（工具说明保持精简以守住 MCP schema 长度/预算门禁）；通用流程（看界面→拆小步→一次一步→验证→失败停/问；用 taskState/totalSteps/text 报进度/完成/失败）写在 persona 与 `src/computer-task.js` 投递块，不加代际。
- **`home_skill` 只加一个可选参数**：`write/request` 支持 `whenToUse`（什么时候用，≤40 字，复用既有索引字段；`tags` 数组写入也随 MCP 透传）；动作 enum 不变，不加代际、不加页面/存储。技巧只是经验：不替代租约/审批/额度/预算、不自动执行任意代码（程序层仍按原权限/总开关/沙箱）、不自动跳过确认；save 前敏感串校验 + 读侧脱敏（`src/skill-sanitize.js`，`SKILL_SENSITIVE` 400，不落盘）。
- 门禁：`scripts/test-pet-cua-paid-guard.mjs`、`scripts/test-pet-skill-sediment.mjs`；`test-pet-computer`/`test-pet-s9`/`test-mcp-tool-naming`/`test-genzai-tool-surface`/`test-agent-preset-patches` 等回归。真实界面付费动作拦截/确认与真实 `home_skill` 透传留 S10。
