# 提示词类型表（118 段，registry 41）

> 生成：由 `scripts/prompt-types-report.mjs` 从 `src/prompt-modules.js` + `src/prompt-types.js` 生成。
> 状态：registry 41，118 段（全局 9 / 主循环 19 / QQ 28 / 微信 26 / B站 42 / 工作 23 / 画画 17）；地图/框架/工具为地址段，正文按需读；六板块 `{{text}}` 为 0。
> 类型写死在代码里；界面只展示/筛选。主人只控制“模块出不出现”（现有启用键）。
> 版本 1.31.0（收口版本；仅本地 tag，不 push、不发布）。

## 1. 类型定义

| 类型 | 名字 | 注入方式 | 读正文 |
| --- | --- | --- | --- |
| 1 | 全文 | 正文整段进 | home_prompt(read) |
| 2 | 指针 | line：只给一行地址；book：地址簿整段进 | home_prompt(read) |
| 3 | 模板 | 静态骨架 + 变量，整段进 | home_prompt(read) |
| 4 | 短值 | 固定格式短值，整段进 | home_prompt(read) |
| 5 | 工具 | 指针行点名工具，或本轮运行时回读；正文不内联 | 指定工具 / home_prompt(read) |

- **类型 1（全文）**：纯文本整段进正文；需要时用 home_prompt(action="read", id=...) 读。
- **类型 2（指针）**：纯文本按指针处理：line 只给一行地址，正文按需读；book 是地址簿，整段进正文。
- **类型 3（模板）**：静态骨架 + 变量，整段进正文；变量由运行时提供。
- **类型 4（短值）**：固定格式的短值（时间/令牌/状态/验证码），整段进正文。
- **类型 5（工具）**：不内联正文：指针行点名一个工具，或读取本轮运行时快照。

条件块（`variants` / `events` / provider 返回 null）是修饰，不是类型：条件不满足就不注入。

## 2. 统计

- 段总数：**118**
- 类型 1（全文）：**42** 段
- 类型 2（指针）：**2** 段
- 类型 3（模板）：**50** 段
- 类型 4（短值）：**19** 段
- 类型 5（工具）：**5** 段
- 当前出厂正文等于 `{{text}}`：**0** 段
  - 六板块已清零：不再有 8 个字的 `{{text}}` 动态段。

## 3. 各板块清单

### 全局（六板块共用）（9 段）

| # | id | 标题 | 类型 | 注入/指针 | 读正文 | 当前字数 | 阶段/事件 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | `self-who` | 我是谁 | 模板 | 模板·{{characterName}} | home_prompt(read) | 81 |  | 主变量 {{characterName}} |
| 02 | `self-unity` | 同一个我 | 全文 | 整段 | home_prompt(read) | 436 |  |  |
| 03 | `project-map` | 项目地图 | 全文 | 整段 | home_prompt(read) | 1246 |  |  |
| 04 | `memory-digest` | 记忆入口 | 模板 | 模板·{{memoryDigest}} | home_prompt(read) | 16 |  | 主变量 {{memoryDigest}} |
| 05 | `backend-capabilities` | 后端能力索引 | 全文 | 整段 | home_prompt(read) | 425 |  |  |
| 06 | `spine-loop` | 我的循环 | 全文 | 整段 | home_prompt(read) | 279 |  |  |
| 07 | `spine-recovery` | 恢复与交接 | 全文 | 整段 | home_prompt(read) | 210 |  |  |
| 08 | `spine-continue` | 续接纪律 | 模板 | 模板 | home_prompt(read) | 163 |  |  |
| 09 | `spine-address-book` | 地址簿 | 指针 | 指针·book | home_prompt(read) | 372 |  |  |

### 主循环（11 段）

| # | id | 标题 | 类型 | 注入/指针 | 读正文 | 当前字数 | 阶段/事件 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | `main-time` | 现在时间 | 短值 | 短值·{{timeLine}} | home_prompt(read) | 12 | 阶段：bootstrap / tick | 主变量 {{timeLine}} |
| 02 | `main-head` | 主循环身份 | 模板 | 模板 | home_prompt(read) | 89 | 阶段：bootstrap / tick |  |
| 03 | `main-token` | 会话令牌 | 短值 | 短值·{{tokenLine}} | home_prompt(read) | 13 | 阶段：bootstrap / tick | 主变量 {{tokenLine}} |
| 04 | `main-framework` | 主循环框架 | 全文 | 整段 | home_prompt(read) | 1946 | 阶段：bootstrap |  |
| 05 | `main-tools` | 主循环工具速查 | 全文 | 整段 | home_prompt(read) | 2214 | 阶段：bootstrap |  |
| 06 | `main-tick-head` | 醒来原因 | 模板 | 模板 | home_prompt(read) | 37 | 阶段：tick |  |
| 07 | `main-checklist` | 必读清单 | 全文 | 整段 | home_prompt(read) | 896 |  |  |
| 08 | `main-expression` | 内心与规划 | 全文 | 整段 | home_prompt(read) | 137 | 阶段：tick |  |
| 09 | `main-boundary` | 主循环边界 | 全文 | 整段 | home_prompt(read) | 204 |  |  |
| 10 | `spine-task-ledger` | 任务台账 | 全文 | 整段 | home_prompt(read) | 362 |  |  |
| 11 | `spine-heartbeat` | 心跳状态 | 模板 | 模板·{{heartbeatText}} | home_prompt(read) | 17 | 阶段：tick | 主变量 {{heartbeatText}} |

### QQ（20 段）

| # | id | 标题 | 类型 | 注入/指针 | 读正文 | 当前字数 | 阶段/事件 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | `qq-time` | 现在时间 | 短值 | 短值·{{timeLine}} | home_prompt(read) | 12 | 阶段：wake / reminder | 主变量 {{timeLine}} |
| 02 | `qq-token` | 会话令牌 | 短值 | 短值·{{tokenLine}} | home_prompt(read) | 13 | 阶段：wake / reminder | 主变量 {{tokenLine}} |
| 03 | `qq-initial-prompt` | 初始提示词 | 短值 | 短值·{{initialPrompt}} | home_prompt(read) | 17 | 阶段：wake；事件：qq:reason:bootstrap | 主变量 {{initialPrompt}} |
| 04 | `qq-alignment` | 身份对齐 | 工具 | 工具·运行时回读 | home_prompt(read) | 69 | 阶段：wake |  |
| 05 | `qq-checklist` | 必读清单 | 全文 | 整段 | home_prompt(read) | 549 | 阶段：wake |  |
| 06 | `qq-language-mode` | 语言模式 | 模板 | 模板·{{modeLabel}} | home_prompt(read) | 61 | 阶段：wake | 主变量 {{modeLabel}} |
| 07 | `qq-status` | 状态 | 模板 | 模板·{{statusText}} | home_prompt(read) | 19 | 阶段：wake | 主变量 {{statusText}} |
| 08 | `qq-notes` | 本会话技巧 | 模板 | 模板·{{notesLine}} | home_prompt(read) | 167 | 阶段：wake | 主变量 {{notesLine}} |
| 09 | `qq-takeover` | 主人私聊 · 接管与分流 | 模板 | 模板·{{takeoverKey}} | home_prompt(read) | 961 | 阶段：wake | 主变量 {{takeoverKey}} |
| 10 | `qq-wake-tail` | 唤醒尾巴（兜底） | 模板 | 模板 | home_prompt(read) | 52 | 阶段：wake；事件：* |  |
| 11 | `qq-reason-bootstrap` | 引导唤醒 | 模板 | 模板 | home_prompt(read) | 95 | 阶段：wake；事件：qq:reason:bootstrap |  |
| 12 | `qq-reason-called` | 被叫醒来 | 模板 | 模板 | home_prompt(read) | 54 | 阶段：wake；事件：qq:reason:called |  |
| 13 | `qq-reason-timer` | 定时醒来 | 模板 | 模板 | home_prompt(read) | 59 | 阶段：wake；事件：qq:reason:timer |  |
| 14 | `qq-reason-catchup` | 补历史醒来 | 模板 | 模板 | home_prompt(read) | 54 | 阶段：wake；事件：qq:reason:catchup |  |
| 15 | `qq-head` | QQ 身份 | 模板 | 模板·{{headText}} | home_prompt(read) | 17 | 阶段：wake / reminder | 主变量 {{headText}} |
| 16 | `qq-framework` | QQ 框架 | 全文 | 整段 | home_prompt(read) | 1297 | 阶段：wake；事件：qq:reason:bootstrap |  |
| 17 | `qq-tools` | QQ 工具速查 | 全文 | 整段 | home_prompt(read) | 1841 | 阶段：wake；事件：qq:reason:bootstrap |  |
| 18 | `qq-wake-steps` | 这次醒来怎么做 | 全文 | 整段 | home_prompt(read) | 617 | 阶段：wake |  |
| 19 | `qq-expression` | QQ 表达 | 全文 | 整段 | home_prompt(read) | 202 | 阶段：wake |  |
| 20 | `qq-boundary` | QQ 边界 | 全文 | 整段 | home_prompt(read) | 429 | 阶段：wake |  |

### 微信（18 段）

| # | id | 标题 | 类型 | 注入/指针 | 读正文 | 当前字数 | 阶段/事件 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | `wechat-time` | 现在时间 | 短值 | 短值·{{timeLine}} | home_prompt(read) | 12 | 阶段：wake / reminder | 主变量 {{timeLine}} |
| 02 | `wechat-token` | 会话令牌 | 短值 | 短值·{{tokenLine}} | home_prompt(read) | 13 | 阶段：wake / reminder | 主变量 {{tokenLine}} |
| 03 | `wechat-initial-prompt` | 初始提示词 | 短值 | 短值·{{initialPrompt}} | home_prompt(read) | 17 | 阶段：wake；事件：wechat:reason:bootstrap | 主变量 {{initialPrompt}} |
| 04 | `wechat-checklist` | 必读清单 | 全文 | 整段 | home_prompt(read) | 669 | 阶段：wake |  |
| 05 | `wechat-status` | 状态 | 模板 | 模板·{{statusText}} | home_prompt(read) | 19 | 阶段：wake | 主变量 {{statusText}} |
| 06 | `wechat-notes` | 本会话小抄 | 模板 | 模板·{{notesLine}} | home_prompt(read) | 174 | 阶段：wake | 主变量 {{notesLine}} |
| 07 | `wechat-wake-tail` | 唤醒尾巴（兜底） | 模板 | 模板 | home_prompt(read) | 52 | 阶段：wake；事件：* |  |
| 08 | `wechat-reason-bootstrap` | 引导唤醒 | 模板 | 模板 | home_prompt(read) | 59 | 阶段：wake；事件：wechat:reason:bootstrap |  |
| 09 | `wechat-reason-called` | 被叫醒来 | 模板 | 模板 | home_prompt(read) | 58 | 阶段：wake；事件：wechat:reason:called |  |
| 10 | `wechat-reason-timer` | 定时醒来 | 模板 | 模板 | home_prompt(read) | 57 | 阶段：wake；事件：wechat:reason:timer |  |
| 11 | `wechat-reason-catchup` | 补历史醒来 | 模板 | 模板 | home_prompt(read) | 54 | 阶段：wake；事件：wechat:reason:catchup |  |
| 12 | `wechat-reason-command` | 派单醒来 | 模板 | 模板 | home_prompt(read) | 77 | 阶段：wake；事件：wechat:reason:command |  |
| 13 | `wechat-head` | 微信身份 | 模板 | 模板·{{headText}} | home_prompt(read) | 42 | 阶段：wake / reminder | 主变量 {{headText}} |
| 14 | `wechat-framework` | 微信框架 | 全文 | 整段 | home_prompt(read) | 1200 | 阶段：wake；事件：wechat:reason:bootstrap |  |
| 15 | `wechat-tools` | 微信工具速查 | 全文 | 整段 | home_prompt(read) | 1295 | 阶段：wake；事件：wechat:reason:bootstrap |  |
| 16 | `wechat-wake-steps` | 这次醒来怎么做 | 全文 | 整段 | home_prompt(read) | 543 | 阶段：wake |  |
| 17 | `wechat-expression` | 微信表达 | 全文 | 整段 | home_prompt(read) | 230 | 阶段：wake |  |
| 18 | `wechat-boundary` | 微信边界 | 全文 | 整段 | home_prompt(read) | 810 | 阶段：wake |  |

### B站（33 段）

| # | id | 标题 | 类型 | 注入/指针 | 读正文 | 当前字数 | 阶段/事件 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | `bili-framework` | B站 框架 | 全文 | 整段 | home_prompt(read) | 1957 | 阶段：wake |  |
| 02 | `bili-steps` | 这次醒来怎么做 | 全文 | 整段 | home_prompt(read) | 986 | 阶段：wake |  |
| 03 | `bili-status` | 状态 | 模板 | 模板 | home_prompt(read) | 265 | 阶段：wake |  |
| 04 | `bili-takeover` | 主人私聊接管 | 模板 | 模板 | home_prompt(read) | 371 |  |  |
| 05 | `bili-boundary` | B站 边界 | 全文 | 整段 | home_prompt(read) | 396 |  |  |
| 06 | `bili-materials` | 资料按需读 | 指针 | 指针·book | home_prompt(read) | 303 |  |  |
| 07 | `bili-time` | 现在时间 | 短值 | 短值·{{timeLine}} | home_prompt(read) | 12 | 阶段：wake / command / event | 主变量 {{timeLine}} |
| 08 | `bili-wake-head` | 醒来头 | 模板 | 模板 | home_prompt(read) | 39 | 阶段：wake |  |
| 09 | `bili-token` | 会话令牌 | 短值 | 短值·{{tokenLine}} | home_prompt(read) | 13 | 阶段：wake / command / event | 主变量 {{tokenLine}} |
| 10 | `bili-orchestrator` | 主编排块 | 工具 | 工具·运行时回读 | home_prompt(read) | 78 | 阶段：wake / event |  |
| 11 | `bili-self` | B站 自我锚点 | 短值 | 短值·{{selfLine}} | home_prompt(read) | 12 | 阶段：wake / event / command | 主变量 {{selfLine}} |
| 12 | `bili-admin` | 管理员 | 短值 | 短值·{{adminLine}} | home_prompt(read) | 13 | 阶段：wake / event / command | 主变量 {{adminLine}} |
| 13 | `bili-alignment` | 身份对齐 | 工具 | 工具·运行时回读 | home_prompt(read) | 76 | 阶段：wake / event |  |
| 14 | `bili-command-table` | 命令表 | 工具 | 工具·home_command（action="list", target="bili"） | home_command | 87 | 阶段：wake / event | 摘要变量 {{activeCount}} |
| 15 | `bili-tools` | B站 工具 | 全文 | 整段 | home_prompt(read) | 1391 |  |  |
| 16 | `bili-checklist` | 必读清单 | 全文 | 整段 | home_prompt(read) | 478 |  |  |
| 17 | `bili-language-mode` | 语言模式 | 模板 | 模板·{{modeLabel}} | home_prompt(read) | 112 | 阶段：wake / command / event | 主变量 {{modeLabel}} |
| 18 | `bili-silence` | 冷落提示 | 短值 | 短值·{{silenceLine}} | home_prompt(read) | 15 | 阶段：wake | 主变量 {{silenceLine}} |
| 19 | `bili-silent-mode` | 沉默逛 | 模板 | 模板 | home_prompt(read) | 163 | 阶段：wake |  |
| 20 | `bili-diary-push` | 日记推送 | 模板 | 模板 | home_prompt(read) | 43 | 阶段：wake |  |
| 21 | `bili-attack` | 攻击待审 | 全文 | 整段 | home_prompt(read) | 108 | 阶段：wake |  |
| 22 | `bili-event-skip-slot` | 轻醒（短） | 模板 | 模板 | home_prompt(read) | 237 | 阶段：event；事件：bili:skip-slot |  |
| 23 | `bili-event-skip-night` | 轻醒（整晚） | 模板 | 模板 | home_prompt(read) | 257 | 阶段：event；事件：bili:skip-night |  |
| 24 | `bili-event-dm` | 私信事件 | 模板 | 模板 | home_prompt(read) | 193 | 阶段：event；事件：bili:dm |  |
| 25 | `bili-event-listen` | 评论区事件 | 模板 | 模板 | home_prompt(read) | 394 | 阶段：event；事件：bili:listen |  |
| 26 | `bili-event-live` | 直播间事件 | 模板 | 模板 | home_prompt(read) | 272 | 阶段：event；事件：bili:live |  |
| 27 | `bili-event-dynamic-slot` | 动态提醒（到点） | 模板 | 模板 | home_prompt(read) | 341 | 阶段：event；事件：bili:dynamic-slot |  |
| 28 | `bili-event-dynamic-catchup` | 动态提醒（补发） | 模板 | 模板 | home_prompt(read) | 338 | 阶段：event；事件：bili:dynamic-catchup |  |
| 29 | `bili-event-attack` | 攻击待审提醒 | 模板 | 模板 | home_prompt(read) | 295 | 阶段：event；事件：bili:attack |  |
| 30 | `bili-event-ta` | 搭话催进度 | 模板 | 模板 | home_prompt(read) | 277 | 阶段：event；事件：bili:ta |  |
| 31 | `bili-command-prompt` | 主循环命令 | 工具 | 工具·home_command（action="status", id=当前命令 id） | home_command | 165 | 阶段：command | 摘要变量 {{commandId}} {{state}} {{goalBrief}} {{risk}} |
| 32 | `bili-command-content` | 指定内容 | 模板 | 模板 | home_prompt(read) | 342 | 阶段：command |  |
| 33 | `bili-command-guide` | 命令执行指引 | 全文 | 整段 | home_prompt(read) | 390 | 阶段：command |  |

### 工作（17 段）

| # | id | 标题 | 类型 | 注入/指针 | 读正文 | 当前字数 | 阶段/事件 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | `work-time` | 现在时间 | 短值 | 短值·{{timeLine}} | home_prompt(read) | 12 |  | 主变量 {{timeLine}} |
| 02 | `work-head` | 工作子系统头 | 模板 | 模板 | home_prompt(read) | 74 |  |  |
| 03 | `work-token` | 会话令牌 | 短值 | 短值·{{tokenLine}} | home_prompt(read) | 75 |  | 主变量 {{tokenLine}} |
| 04 | `work-framework` | 工作框架 | 全文 | 整段 | home_prompt(read) | 688 |  |  |
| 05 | `work-tools` | 工作工具速查 | 全文 | 整段 | home_prompt(read) | 432 |  |  |
| 06 | `work-boundary` | 工作边界 | 全文 | 整段 | home_prompt(read) | 301 |  |  |
| 07 | `work-checklist` | 必读清单 | 全文 | 整段 | home_prompt(read) | 476 |  |  |
| 08 | `work-task` | 任务单 | 模板 | 模板 | home_prompt(read) | 130 |  |  |
| 09 | `work-plan` | 计划 | 模板 | 模板 | home_prompt(read) | 189 |  |  |
| 10 | `work-dirs` | 任务目录 | 模板 | 模板 | home_prompt(read) | 156 |  |  |
| 11 | `work-code` | 验证码 | 短值 | 短值·{{codeLine}} | home_prompt(read) | 12 | 阶段：code | 主变量 {{codeLine}} |
| 12 | `work-outside-code` | 工作区外码 | 短值 | 短值·{{outsideCodeLine}} | home_prompt(read) | 19 | 阶段：danger | 主变量 {{outsideCodeLine}} |
| 13 | `work-now` | 现在做什么（危险/执行） | 模板 | 模板·{{nowText}} | home_prompt(read) | 11 | 阶段：danger / execute | 主变量 {{nowText}} |
| 14 | `work-now-review` | 现在做什么（审阅） | 全文 | 整段 | home_prompt(read) | 139 | 阶段：review |  |
| 15 | `work-now-plan` | 现在做什么（计划） | 全文 | 整段 | home_prompt(read) | 123 | 阶段：plan |  |
| 16 | `work-now-code` | 现在做什么（验证码） | 全文 | 整段 | home_prompt(read) | 51 | 阶段：code |  |
| 17 | `work-now-waiting` | 现在做什么（等关键节点） | 全文 | 整段 | home_prompt(read) | 48 | 阶段：waiting_approval |  |

### 画画（10 段）

| # | id | 标题 | 类型 | 注入/指针 | 读正文 | 当前字数 | 阶段/事件 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | `paint-time` | 现在时间 | 短值 | 短值·{{timeLine}} | home_prompt(read) | 12 | 阶段：bootstrap / command | 主变量 {{timeLine}} |
| 02 | `paint-head` | 画画子系统头 | 模板 | 模板 | home_prompt(read) | 87 | 阶段：bootstrap / command |  |
| 03 | `paint-token` | 会话令牌 | 短值 | 短值·{{tokenLine}} | home_prompt(read) | 13 | 阶段：bootstrap / command | 主变量 {{tokenLine}} |
| 04 | `paint-boundary` | 画画边界 | 全文 | 整段 | home_prompt(read) | 291 |  |  |
| 05 | `paint-checklist` | 必读清单 | 全文 | 整段 | home_prompt(read) | 457 | 阶段：bootstrap / command |  |
| 06 | `paint-framework` | 画画框架 | 全文 | 整段 | home_prompt(read) | 1467 | 阶段：bootstrap / command |  |
| 07 | `paint-tools` | 画画工具速查 | 全文 | 整段 | home_prompt(read) | 683 | 阶段：bootstrap / command |  |
| 08 | `paint-task` | 当前任务 | 模板 | 模板 | home_prompt(read) | 132 | 阶段：command |  |
| 09 | `paint-inbox` | 收件箱与成片 | 模板 | 模板 | home_prompt(read) | 64 | 阶段：command |  |
| 10 | `paint-now` | 现在做什么 | 模板 | 模板·{{nowText}} | home_prompt(read) | 11 | 阶段：command | 主变量 {{nowText}} |

## 4. 指针工具对照

| 板块 | 类型 5 工具 | 用途 |
| --- | --- | --- |
| 全局 | — | `project-map` 是唯一的全局全文段；按板块阶段注入 |
| 主循环 | — | 状态块为模板；框架/工具见 `main-framework` / `main-tools` 全文段 |
| QQ | `home_prompt(read)`（回读） | 身份对齐/B站 记忆等本轮快照；工具/框架在 `qq-tools`/`qq-framework` 全文 |
| 微信 | — | 框架/工具/边界在 `wechat-framework`/`wechat-tools`/`wechat-boundary` 全文；`wechat-initial-prompt` 是模板；无类型 5 工具；与 QQ 面共用九节脊梁与全局段 |
| B站 | `home_command` / `home_language_mode` / `home_prompt(read)`（回读） | 命令表/命令/语言模式；主编排/对齐/B站记忆/QQ近况本轮快照；角色卡/记忆/技巧走 `home_*` 与 `home://` 地址 |
| 工作 | — | 计划/任务/目录改成类型 3 模板；码/令牌是类型 4 短值；无类型 5 |
| 画画 | — | 任务/参数/收件箱是类型 3 模板；令牌是类型 4 短值；无类型 5 |

## 5. 备注与待确认

- P18-R2 删了 58 个退役定义 + 9 个从未启用段（7 条全局 + `token-usage` + `qq-send-limit`）；类型表同步删 67 条。
- P18-R3 加 `project-map`（类型 1，global）；各板块框架改写，边界/清单前置。
- P18-R4 加共用硬边界（不在段注册表里，由 preset-runtime 注入）；6 个 preset 只留身份。
- P18-R5 加 `qq-takeover`/`bili-takeover`（类型 3，条件注入）。
- P19-R1 把 `project-map`/四份框架/四份工具改成 `inject=address`（类型仍是 1），新增 `work-tools`；运行时只注入清单里的 `home://prompt/<id>` 地址，正文按需读；预览展开全文并标 address。
- 旧 store 里的 15 条死覆盖由 registry 19→20 迁移按白名单清洗；20→21 只替换未改过的旧框架正文。
- 类型 5 的 `readback` 只存在桥接进程内存（TTL 15 分钟、有上限、不落盘、不写日志）；桥接不在时 `home_prompt(read)` 会回 `PROMPT_RUNTIME_MISSING`，提示词本身照常工作。
- 主人旧正文原样保留；类型 5 的旧正文不再内联，但不会从 `prompt-modules.json` 删除。
- P73-S2 加第六面微信：追加 18 段专属、默认布局 26 段、registry 39→40（总 118 段）；既有 100 段顺序不变；类型分布 1:42 / 2:2 / 3:50 / 4:19 / 5:5。
- 当前按 scope 段数：全局 9；主循环 11；QQ 20；微信 18；B站 33；工作 17；画画 10；五类类型不能在页面改。

