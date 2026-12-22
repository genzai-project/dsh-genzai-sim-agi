# 工具面（TOOL-SURFACE）

> 一页纸：**哪个 profile 拿哪套工具、在哪一层挡、改的时候两处必须一起改**。
> 命名/代际/前缀规则见 [`TOOL-NAMING.md`](TOOL-NAMING.md)；本页只讲「面」，不复制名单。
> 真源：`src/tool-scope.js`（`PROFILES`、各名单、`HIDE_BY_PROFILE`、`allowedToolFor`、`gameAllowedToolFor`、`mcpToolInScope`）、
> `src/tool-surface-rules.js` / `src/tool-surface-runtime.js`（页面「系统 + 场景」同源求值）、
> `src/role-runtime/tool-visibility.js`（能力开关层）。名单只写一处，页面/服务/门禁都读它。

## 1. 三个服务 = 三种前缀

| 服务 | 前缀 | 入口 | 挂它的 profile |
| --- | --- | --- | --- |
| `genzai` | `mcp__genzai__*` | `src/mcp-snowluma-safe.js` | `main`、`qq`、`wechat`、`bili`、`work*`、`paint`、`game`（各拿各的子集）、`dev` |
| `paint` | `mcp__paint__*` | `src/mcp-paint-server.js` | 只有 `paint` |
| `game` | `mcp__game__*` | `src/mcp-game-server.js` | 只有 `game`（`genzai-game-mc` / `genzai-game-mindustry`） |

- 每个服务一个 `serverName`：`genzai` / `paint` / `game`；preset 里的 `serverName` 必须对得上。
- `PROFILES` 的现行清单：`main`、`wechat`、`bili`、`paint`、`work`、`work-safe`、`work-danger`、`game`、`dev`
  （`qq` 走 `HIDE_BY_PROFILE.qq` + `qqAllowedToolFor`，不在 `PROFILES` 里但同样受两道闸约束）。

## 2. profile 一览（只写差异，不抄名单）

| profile | 拿得到 | 拿不到 / 被挡 |
| --- | --- | --- |
| `main` | 全部 `home_*`（含 `home_game`、`home_capability`）、联网、`bili_cli`、`video_cli`；CUA 仅在电脑权限租约有效时 | `qq_*`、`wx_*`、`paint_*`、`game_*`（各自服务边界） |
| `qq` | `qq_*` + 受限 `home_*`（内心/角色卡/记忆/技巧/信箱/`home_qq_note` 等） | `home_capability`、`home_console_say`、`home_game`、`paint_*`、`game_*`；弹窗提问/待办按能力开关移除 |
| `wechat` | `wx_*` + 11 个受限 `home_*` + 只读 `web_*` + `home_wechat_note` | `qq_*`、`paint_*`、`game_*`、本地工具/Office/电脑操作 |
| `bili` | `bili_cli`、`video_cli`、受限 `home_*` + `web_*` | `qq_*`、`home_capability`、`paint_*`、`game_*` |
| `paint` | 4 个 `paint_*` + 受限 `home_*` | `home_capability`、`qq_*`、`game_*`、CUA |
| `work` / `work-safe` / `work-danger` | 文件/命令类 `home_*`（按档位收窄）+ `web_*` | `qq_*`、`paint_*`、`game_*`、`home_capability` |
| **`game`** | 10 个 `game_*` + 11 个受限 `home_*`（内心/角色卡/技巧/子系统申请/命令回写/额度/信箱/提示词/记忆/本地文字）+ `MODEL_SAFE_EXACT` | `home_game`（只给 `main`）、`qq_*`、`wx_*`、`paint_*`、`video_cli`、Office/文档/本地 shell/CUA |
| `dev` | 开发面（含改代码需要的工具） | 游戏/画画/QQ/微信的工具面 |

## 3. `game` profile（P80 第七子系统新增）

- **谁能用**：只有 `genzai-game-mc` / `genzai-game-mindustry` 两个 preset（`genzai-tool-restrict` 的 `profile: game`），
  且 `src/mcp-game-server.js` 用 `GENZAI_GAME=mc|mindustry` 决定实际适配器。
- **拿什么**：`game_status`、`game_brief`、`game_state`、`game_events`、`game_say`、`game_look`、`game_action`、
  `game_mode`、`game_recap`、`game_call`（10 个，`GAME_TOOL_NAMES`）+ 受限 `home_*`（`GAME_ALLOWED_HOME_TOOL_NAMES`）。
- **为什么 `home_game` 不给 game**：起停/切换/改设置是**主人的控制面**（走 `/api/game`），
  游戏会话不该自己决定去留；`home_game` 只在 `main`，且是薄客户端（`<数据根>/game/host.json` + `x-game-token`）。
- **两道闸同源**：注册期 `mcpToolInScope('game', …)` 过滤 schema，执行期 `gameAllowedToolFor(…)` 再判一次；
  QQ/微信/B站/画画/工作/开发 profile 里 `game_*` 与 `home_game` 都看不见、也调不到。
- **动作词表（`game_action.type`，`GAME_ACTION_TYPES`）**：`follow / stop / come / move / gather / build / defend / mark / ping / transfer / repair`；
  各游戏只放行自己那一小撮 —— **MC**：跟随 / 采集 / 送到箱子 / 建造小结构 / 停止；**Mindustry**：送资源 / 建造小结构 / 维修（`repair`）/ 停止。
  一次只发一个，等 `task_done`/状态结算再发下一个；不提供「代打玩家本体」的动作。
- **`game_state` 的 `section`**：`self / players / resources / events / entities / blocks / chat`（传了只取一段，不传回摘要）；
  没有对应工具时如实回 `available:false + reason`，不编造画面/数值。
- **档位（`game_mode`）**：`teammate` / `advisor` / `spectator`（默认队友）；切换要主人控制面或游戏会话自己申请，不允许绕过 `enabled`。

## 4. 改工具面时的顺序（漏一步就红）

1. 名单/隐藏/白名单改 `src/tool-scope.js`（唯一真源）；换服务或增删主循环工具 → `TOOL_GENERATION + 1`。
2. 服务入口按 profile 注册（`mcp-snowluma-safe.js` / `mcp-paint-server.js` / `mcp-game-server.js`）。
3. preset 的 `genzai-tool-restrict` profile 与 `serverName` 对齐；`node scripts/build-agent-preset-patches.mjs` 重生成 patch。
4. 重生成 `src/tool-registry.generated.js`（`node scripts/gen-tool-registry.mjs`）。
5. 门禁：`test-genzai-tool-surface`（名单 ↔ 注册对账）、`test-mcp-tool-naming`（前缀/长度/preset/每 profile 可见数）、
   `test-capability-tool-surface`（`home_capability` 与回环鉴权）、`test-p77-s6-tools-surface`（工具页同源求值）、
   `gen-tool-registry --check`、`test-capability-map`（`docs/CAPABILITY-MAP.md` 必须登记新工具/新前缀组）。

## 5. 不变的三条

- **注册期就不注册**，不是执行期才拒绝：用不到的 profile 连 schema 都没有，避免「看得见、调不动」的诱导重试。
- **页面不另抄名单**：工具页读 `tool-surface-rules.js` / `tool-surface-runtime.js` 的同源求值，只解释差异。
- **不自造平行前缀**：不新增旧的 `snowluma` 前缀（旧名已整体迁到 `mcp__genzai__*`，迁移表见 [`TOOL-NAMING.md`](TOOL-NAMING.md) §5）；不把 `game_*` 塞进 `genzai`——`game` 已登记为**第三种服务前缀 `mcp__game__*`**，不为单个游戏再开第四种。
