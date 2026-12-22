# GENZAI 提示词规范（v4 · registry 42）

> **P80-S6（registry 41→42）**：加第七面「游戏」（game）12 段 + 20 段默认布局（身份 `game-head` / 三档 `game-mode` / 框架 `game-framework`（看-说-动、不代打）/ 工具 `game-tools` / 边界 `game-boundary`（不代打·不操控玩家本体·不模拟键鼠·不碰存档）/ 事件 `game-events` / 复盘 `game-recap` / 记忆 `game-memory` / 现状 `game-status` / 时间 `game-time` / 令牌 `game-token` / 现在 `game-now`）；注册表 118→130 段，类型 1/2/3/4/5 = **47/2/55/21/5**；场景 30→34（游戏 `game:boot`/`game:event`/`game:tick`/`game:continue`）；旧 store（registry ≥30 且 <42）读时自动补 game 布局，其它面布局/覆盖/自定义/门禁/语言模式一概不动，写盘前仍留 `prompt-modules.v<旧版本>.bak`。**本节只补 registry 42 与游戏面口径；全站文档重写由 P80-S10 统一做。**

> **P74 现行指针（S10 R31）**：按角色×面×本地日的 `daily-manual / session-opening / turn / on-demand` 四层（`src/prompt-daily.js` + `src/role-runtime/prompt-catalog.js`）、安全硬边界/审批/边界段永不省、常驻面单会话 + DSH 原生 `compaction-basic` 提前压缩 + 工具输出裁剪 + 轻量台账、工具面按角色+场景+已开能力动态给，见 [`ROLE-RUNTIME.md`](ROLE-RUNTIME.md) §13/§14 与 [`ROLE-RUNTIME-RELATIONS.md`](ROLE-RUNTIME-RELATIONS.md) §3/§4/§6；下文 P73/P55 口径与数字保留作历史，当前运行值只以 `PROJECT-STATE.md` 为准。

> P74-S7 R21：registry 41 重写六面默认手册/场景文案（按日完整手册→同日精简、等待 5 分钟静默/补发≤2、节律/睡眠总闸、动态工具面指针、单会话/提前压缩/轻量台账）；当前角色旧 6 段自定义迁移规则见 `scripts/migrate-prompt-p74.mjs`。本文件下方历史迁移表保留，当前运行值为 41。

> 状态：P73-S2 加第六面微信（registry 39→40：+18 段、+26 段微信默认布局、类型 42/2/50/19/5、六面 30 场景）；P55 收口（2026-12-06；版本 **1.14.0**；真机细项按 MORNING-2 抽查）五面九节脊梁：注册表 **100 段**（registry **39**），类型 1/2/3/4/5 = **36/2/41/16/5**；默认布局 main 19 / qq 28 / bili 42 / work 23 / paint 17。P55 新增 `backend-capabilities`（456 字/7 条）、`qq-notes`（167 字，仅 QQ）、`spine-continue`（53 字，仅续接）；QQ reason 段 7→4（`qq-reason-bootstrap` / `called` / `timer` / `catchup` + `qq-wake-tail` 兜底）；删 11 个退役段与 6 个旧 reason 段；旧迁移链（9 个 `prompt-legacy-*` + v6–v38）移到 `scripts/legacy/`，运行时只保 30→39，更老 store 走 `scripts/upgrade-prompt-modules.mjs`。段元数据加 `turn`（first/continue/both）；五面 25 个中文场景（`src/prompt-scenarios.js`）。不 tag/push/发布。
> 本文是**唯一一份**提示词源规范：新增段、变量、事件、迁移、术语都按这里来。
> 历史叫法只留在 `docs/cases/`、[PROJECT-BOUNDARIES.md](PROJECT-BOUNDARIES.md) 与历史路径里，不在当前 UI 使用。

## 1. 三层提示词

GENZAI 的最终提示词由三层拼成：

| 层 | 文件 | 谁改 |
| --- | --- | --- |
| 系统预设 | `dsh/agent-presets/<preset>/agent.cordis.yml` | 设置页「系统预设」逐节改；保存为覆盖块 |
| 注入层 | `data/characters/<id>/prompt-modules.json` | 设置页「提示词注入」改段/顺序/启停 |
| 运行时 | provider 提供的 `text` / `vars` | 代码提供数据，不再写整段中文 |

系统预设页保留两个页签：
- **系统预设**：逐节编辑/恢复/差异/全文预览/复制/导出 `.txt`；安全/工具/边界小节改前二次确认。
- **提示词注入**：六板块（主循环 / QQ / 微信 / B站 / 工作 / 画画）、场景（中文名）、首次/续接、变量、共享/独立、预览、导出。

## 2. 文件与数据模型

存储文件：`data/characters/<id>/prompt-modules.json`

```json
{
  "version": 4,
  "registryVersion": 40,
  "layout": { "main": [], "qq": [], "wechat": [], "bili": [], "work": [], "paint": [] },
  "segments": {
    "seg-id": {
      "title": "可选",
      "guide": "可选",
      "body": "共享覆盖",
      "byPlatform": { "qq": { "body": "" } },
      "updatedAt": "ISO"
    }
  },
  "defaults": {},
  "languageMode": {}
}
```

有效正文顺序：

```text
byPlatform[platform] > 共享 body > defaults[id] > factoryBody
```

- `layout[platform]` 只存段 id，顺序就是注入顺序。
- 段关闭 = 从 layout 移除；再次启用 = 加回，不重置正文。
- 旧 v2/v3 首次写 v4 前留 `prompt-modules.v3.bak`（v2 另留 `.v2.bak`）。
- registry 迁移只**追加新段**，不重排、不重开已关段；空布局不强行补。

## 3. 段的类型

| 字段 | 说明 |
| --- | --- |
| `type` | **1 全文 / 2 指针 / 3 模板 / 4 短值 / 5 工具**；写死在 `src/prompt-types.js`，页面不能改 |
| `scope` | `global` / `main` / `qq` / `wechat` / `bili` / `work` / `paint`；global 段出现在各面 layout 里 |
| `kind` | `module`（正文可改）/ `dynamic`（运行时 provider）/ `custom`（页面纯文本） |
| `variants` | 阶段：`bootstrap` / `tick` / `wake` / `command` / `event` / `review` / `plan` / `code` / `danger` / `waiting_approval` / `execute` |
| `events` | 事件键；`*` 是兜底；具体事件优先于 `*` |
| `turn` | 首次/续接：`first` 只首次 / `continue` 只续接 / `both` 都进（默认）；按平台可用 `TURN_OVERRIDES` 收窄 |
| `inject` | 旧字段：`inline` / `append` / `pointer`；P6 起只有自定义段还用它，内建段看 `type` |
| `trimTier` | 预算裁剪优先级，越小越先被裁 |
| `sampleVars` | 预览示例值；只在 `preview` 生效，不参与运行时 |
| `templateable` | 允许 `{{text}}` 兼容旧自定义 |

> P6-R1 起，每段的注入类型登记在 [PROMPT-TYPES.md](PROMPT-TYPES.md)；R2 起由
> `src/prompt-types.js` 的 `TYPE_SPECS` 执行（1 全文 / 2 指针 / 3 模板 / 4 短值 / 5 工具）。
> 类型写死在代码里，页面不能改；主人只控制“模块出不出现”。

### 3.1 阶段与事件

- 有 `event`：只收匹配的事件段；没有具体匹配才收 `*` 兜底。
- 没有 `event`：只收 `*` 兜底，**不再**把所有具体事件段一起注入。
- 运行时通常按**场景**调用（`planFor({scenario})`），场景负责派生 stage/event；页面只显示中文场景名。
- QQ 事件键只剩 4 类 + 兜底：`qq:reason:bootstrap` / `called` / `timer` / `catchup`；
  `*` 兜底是 `qq-wake-tail`。旧 `timeout` / `replyCheck` / `history` / `backlog` / `poke` / `proactiveCheck`
  已删（`proactiveCheck` 在生产链路无调度）。
- B站：`bili:skip-slot` / `skip-night` / `dm` / `listen` / `live` / `dynamic-slot` / `dynamic-catchup` / `attack` / `ta`，
  生物钟与命令另走 `bili:wake` / `bili:command` 场景。

### 3.2 条件块

条件块用 **provider 存在/缺失** 控制：

- provider 返回 `null`/`undefined` → 该段不注入（预览显示“条件未触发”）；
- provider 返回 `{}` → 正文模板照常渲染；
- provider 返回 `{text:'...'}` → 整块动态正文；
- provider 返回 `{var: value}` → 正文模板里的 `{{var}}` 用该值。

例：`bili-silent-mode` 只在沉默逛开启时注入；`qq-takeover`/`bili-takeover` 只在主人私聊在场时注入；
`work-plan` 为空时整段不注入。

### 3.3 类型 5 的读法与开关真相

- **tool**：`home_prompt(read)` 返回 `PROMPT_USE_TOOL` + 工具名/参数；模型直接调那个工具。
- **readback**：本轮正文只写桥接进程内存（TTL 15 分钟、有上限、不落盘、不写日志）；
  `home_prompt(read)` 返回 `source:"runtime"`；缺失/过期回 `PROMPT_RUNTIME_MISSING` / `PROMPT_RUNTIME_STALE`。
- **关闭段**：不注入、`home_prompt(read)` 回 `PROMPT_MODULE_DISABLED`。
- **QQ 默认布局 28 段**：类型 5 只剩 `qq-alignment` 回读；工具/框架在 `qq-tools`/`qq-framework`
  全文；会话技巧摘要走 `qq-notes`（模板），正文按需 `home_qq_note(read)`。
- **预算**：QQ 的 `subsystems.qq.maxWakeChars` 就是本轮总预算（不再额外预留 2000）；
  reason 尾巴已经是段清单的一部分。
- **兜底**：只有合成器报错（读不到段文件/异常）才用最小兜底；**全部关闭段导致正文为空是合法结果**，
  不再被“空就回退”塞回正文。

### 3.4 主循环结构（默认布局 19 段）

主循环预设只留 1 节 `【身份】`；硬边界在注入层 + 共用块，框架/工具/表达/状态都在注入层。
默认顺序：`self-who`、`self-unity`、`main-head`、`spine-loop`、`spine-recovery`、`spine-task-ledger`、
`main-framework`、`main-tools`、`main-boundary`、`backend-capabilities`、`main-checklist`、
`main-expression`、`memory-digest`、`main-time`、`main-token`、`main-tick-head`、`spine-heartbeat`、
`spine-continue`、`spine-address-book`。

- `main-framework`/`main-tools` 首轮只留地址（`home://prompt/...`），正文按需读；续接不重发。
- `main-expression` 只在 tick：只写内心、需要主人知道写心念/规划/命令、每个事件更新一项；首轮由 `main-framework` 覆盖。
- 旧的 `main-pointer` / `main-status` / `main-bootstrap-steps` / `main-tick-steps` 已退役**删除**；
  状态行由运行时在合成后补，不再占段。
- `main-head` 在首次/续接都出现；`main-framework`/`main-tools` 只在首次。
- 首次/续接：bootstrap 走 `turn='first'`（3531 字）；tick/resume 走 `turn='continue'`（tick **452** 字、
  resume 389 字），只带时间/令牌/head/状态/心跳/记忆摘要 + `spine-continue`。

### 3.5 QQ 结构（默认布局 28 段）

默认顺序：`self-who`、`self-unity`、`qq-head`、`qq-expression`、`qq-language-mode`、`spine-loop`、
`spine-recovery`、`qq-takeover`、`qq-wake-steps`、`qq-framework`、`qq-tools`、`qq-boundary`、
`backend-capabilities`、`qq-checklist`、`qq-alignment`、`memory-digest`、`qq-status`、`qq-notes`、
`qq-time`、`qq-token`、`qq-initial-prompt`、`qq-reason-bootstrap`、`qq-reason-called`、
`qq-reason-timer`、`qq-reason-catchup`、`qq-wake-tail`、`spine-continue`、`spine-address-book`。

- 首次：清单/语言模式/步骤/表达/边界/状态，框架/工具只留地址；续接只留状态/记忆/时间/令牌/
  当前 reason 段 + `spine-continue`。
- QQ 事件只剩 4 类 + 兜底：首次（bootstrap）/ 被叫（private、@、名字、关键词、提问、拍一拍、
  概率、管理员、未知 reason）/ 定时（timeout、replyCheck）/ 补历史（history、backlog）；
  空事件走 `qq-wake-tail`。
- `qq-notes` 在 `qq-status` 之后、`qq-time` 之前；只给一行摘要（空状态也给），正文按需
  `home_qq_note(read)`；不随事件变化，首次/续接都进。
- `qq-takeover` 对主人私聊条件注入，内容随 `data/state/relay-takeover.json` 变化。
- 预览 `action=preview` 可传 `scene=group|private`，只换 `qq-head`/`qq-status` 样例；
  有 `notesLine` 样例，预览不会出现「（未提供）」。

### 3.5.1 微信结构（P73；默认布局 26 段）

默认顺序（`src/prompt-segments/layouts.js` 的 `DEFAULT_LAYOUTS.wechat`）：
`self-who`、`self-unity`、`wechat-head`、`wechat-expression`、`spine-loop`、`spine-recovery`、
`wechat-wake-steps`、`wechat-framework`、`wechat-tools`、`wechat-boundary`、`backend-capabilities`、
`wechat-checklist`、`memory-digest`、`wechat-status`、`wechat-notes`、`wechat-time`、`wechat-token`、
`wechat-initial-prompt`、`wechat-reason-bootstrap`、`wechat-reason-called`、`wechat-reason-timer`、
`wechat-reason-catchup`、`wechat-reason-command`、`wechat-wake-tail`、`spine-continue`、`spine-address-book`。

- 微信专属段 **18 个**（`wechat-head`、`wechat-expression`、`wechat-wake-steps`、`wechat-framework`、`wechat-tools`、`wechat-boundary`、`wechat-checklist`、`wechat-status`、`wechat-notes`、`wechat-time`、`wechat-token`、`wechat-initial-prompt`、5 个 `wechat-reason-*`、`wechat-wake-tail`），追加在注册表末尾（registry 39→40：100→118 段，既有 100 段顺序不变）；全局段与 `spine-*`/`backend-capabilities`/`memory-digest` 复用。
- **九节脊梁**：九节顺序不变（`SPINE_SECTION_ORDER` 9 条）；第八节「这一轮」登记微信 11 个运行时/事件段；`SPINE_LAYOUTS.wechat` 与 `DEFAULT_LAYOUTS.wechat` 同序（26 段）。
- **首次 vs 续接**：首次（`turn='first'`）完整带框架/工具/边界/清单/初始提示词与唯一匹配的 reason 段；续接（`turn='continue'`）去框架/工具/边界，保留身份/状态/小抄/令牌/当前 reason 段/记忆摘要/`spine-continue` + 地址簿。`wechat-initial-prompt` 是模板；`wechat-notes` 每会话一行小抄摘要（`home_wechat_note` 只读自己 key 写正文）。
- **5 个场景**（`src/prompt-scenarios.js`）：`wechat:first` 首次唤醒（`wechat:reason:bootstrap`，stage wake）/ `wechat:continue` 续接（stage continue）/ `wechat:called` 被叫醒（默认；stage wake，兜底事件）/ `wechat:command` 主循环派单（`wechat:reason:command`，stage wake）/ `wechat:catchup` 补历史（`wechat:reason:catchup`，stage wake）。`PLATFORM_STAGES.wechat=['wake','continue']`；默认场景 = `wechat:called`（六面各一个默认）。
- **默认闭合**：`wechatSceneForReason(reason)`：空 reason → 空串（无场景）；`bootstrap` → first；`command:`/`dispatch:` 前缀 → command；`continue` 前缀 → continue；`history` → catchup；其余非空原因（含未知新原因）闭合到 `wechat:called`。`resolveScenario` 只认本面场景，跨面场景（如 `qq:called`）拒绝；未知场景 `planFor` 返回 `ok:false`。
- **读者**：技能读者新增独立 `wechat-group` / `wechat-private`（`src/skill-permissions.js` 的 `SKILL_READERS`），与前文 `qq-group`/`qq-private` **不互通**；`channelFromKey` 把微信会话键映射到这两个读者；新技巧未显式授予读者时默认读者为空（只主循环/工作天然全读），即**默认不向微信开放**。`wechat-head` 第一人称「我是{角色名}的微信面」，`self-who` 仍是唯一写「你是{角色名}」的段。
- **工具/边界**：`wechat-tools` 速查 `wx_*`（全名 `mcp__genzai__wx_*`，18 个；`wx_reply` 回当前会话，`wx_send_message` 显式白名单 `chatKey`）+ 受限 `home_*`（含 `home_wechat_note`）+ 只读 `web_*`；`wechat-boundary` 写三名单/@/默认关/无本地工具/不自动公开发布；硬边界仍是各面 boundary + 共用 `data/hard-boundary.md` 两处，守卫由预设 `genzai-wechat` + `wechat-tool-restrict.mjs` + `wechatAllowedToolFor` 执行。
- **未验**：以上为离线/纯逻辑/假 DSH 验证；真实微信与真实 DSH 会话加载待主人真机验收（见 `docs/WECHAT.md` §13）。

### 3.6 B站 结构（默认布局 42 段）

默认顺序：`self-who`、`self-unity`、`project-map`、`bili-wake-head`、`bili-language-mode`、
`spine-loop`、`spine-recovery`、`bili-framework`、`bili-steps`、`bili-silent-mode`、`bili-takeover`、
`bili-diary-push`、`bili-tools`、`bili-command-table`、`bili-boundary`、`backend-capabilities`、
`bili-attack`、`bili-checklist`、`bili-alignment`、`memory-digest`、`bili-time`、`bili-token`、
`bili-self`、`bili-admin`、`bili-orchestrator`、`bili-status`、`bili-silence`、
9 个 `bili-event-*`、`bili-command-prompt`、`bili-command-content`、`bili-command-guide`、
`spine-continue`、`bili-materials`、`spine-address-book`。

- 9 个事件场景：轻醒（短）/ 轻醒（整晚）/ 私信 / 评论区 / 直播间 / 动态到点 / 动态补发 /
  攻击待审 / 搭话催进度；生物钟和主循环命令各一个场景。
- 地图/框架/工具是地址段，正文按需读；`bili-materials` 是类型 2 地址簿；
  `bili-tools` 点名 `bili_cli` 命令 + `help`。
- `bili-selftest` / `bili-comment-digest` / `bili-share-via` 已退役删除，内容并入
  `bili-steps` / `bili-framework`。
- 首次/续接：`primed===true` 时走续接（**246** 字）；`backend-capabilities` 只在首次注入，
  续接靠 `spine-continue` 保持纪律。

### 3.7 工作结构（默认布局 23 段）

默认顺序：`self-who`、`self-unity`、`work-head`、`spine-loop`、`spine-recovery`、`work-framework`、
`work-tools`、`work-boundary`、`backend-capabilities`、`work-checklist`、`work-time`、`work-token`、
`work-task`、`work-plan`、`work-dirs`、`work-code`、`work-outside-code`、`work-now`、
`work-now-review`、`work-now-plan`、`work-now-code`、`work-now-waiting`、`spine-address-book`。

- 预设 3 个：2 节中文 403/467/449 字（3/2/1 级）+ 中文 suffix。
- 六阶段：execute/review/plan/waiting 一组，code/danger 另一组；`work-code` 只在 code、
  `work-outside-code` 只在 danger。
- `work-writeback` 已退役删除，内容并入 `work-framework`；`project-map` 不再进工作布局。
- 工作**没有续接**：每个任务新会话，`turn` 固定 `first`，布局不放 `spine-continue`；阶段段不变。
- 当前角色工作布局 23 段；迁移脚本 `scripts/migrate-p11-work-prompt.mjs`（历史）。

### 3.8 地址段（P19-R1）

`inject: 'address'` 的段仍留在布局里，但运行时**不注入正文**；正文只在
`home://prompt/<id>` 被 `home_prompt(read, id=...)` 读取时返回。预览模式仍展开全文，
并在 part/entry 上标 `address: true`，UI 显示“实际按指针注入”。

9 个地址：

| 段 | 地址 |
| --- | --- |
| `project-map` | `home://prompt/project-map` |
| main | `home://prompt/main-framework` / `home://prompt/main-tools` |
| qq | `home://prompt/qq-framework` / `home://prompt/qq-tools` |
| bili | `home://prompt/bili-framework` / `home://prompt/bili-tools` |
| work | `home://prompt/work-framework` / `home://prompt/work-tools` |

四个必读清单各有一行“一句话 + 地址”。清单本身、边界、语言模式仍内联。
`project-map` 正文包含角色之家（角色卡/内心/技巧/语言模式/信箱）与三套记忆
（短时/长时/关键；索引只是目录）的写法；`work-tools` 承接工作工具细节。
迁移 23→24 只替换逐字未改的旧正文/清单；自定义清单缺地址时追加一行，不改原编号。

### 3.9 身份与一体性（P44）

两个全局段放在**五个布局最前**，所有阶段都注入：

| 段 | 类型 | 作用 |
| --- | --- | --- |
| `self-who` | 3 模板 | **唯一身份出口**：只有这里写“你是{{characterName}}”；`{{owner}}` 是主人。 |
| `self-unity` | 1 全文 | **同一个我**：我的主循环/QQ/B站/工作/画画；共享什么、不共享权限、怎么读另一边。 |

**口吻铁律**：

1. 除 `self-who` 外，出厂正文/preset/我方运行时 prompt 字符串不出现“你/您”；
   规则写“我先…/我不…”，标题/工具名/参数名保持中性。
2. 硬边界保留短句（如“硬边界：不发 QQ”）+ 代码闸门，不靠“我不能…”一句话兜安全。
3. 五个 head 第一句统一“我是{{characterName}}的{入口}面”；不再写“你是…子系统/分身”。
4. 一体性**不合并权限**：共享身份/角色卡/内心（主循环写）/长时关键记忆/命令/信箱/语言模式；
   不共享工具面、私密字段、短时记忆；QQ/B站/工作/画画 的硬边界不变。
5. 新提示词不用“分身/另一个我/不是同一个人”当身份框架；单位叫“面”。
6. 8 个 `agent.cordis.yml` 的 `【身份】` 和 suffix 也第一人称（P73 含 `genzai-wechat`）；共享 `home_*` 描述、角色卡原则不写“你/您”。

**六面骨架**（P73 起含微信）：我是谁 → 同一个我 → 这一面（head）→ 我怎么想（framework）→ 我能做什么（tools）
→ 我不能做什么（boundary）→ 我怎么说话（expression/语言模式/now）→ 我怎么记事/协作（project-map/
memory-digest/清单）→ 这一轮（状态/步骤/事件/任务）。

**回读**：`home_prompt(read)` 对 type 3 现场渲染 `{{characterName}}`/`{{owner}}`，不返回令牌；
`self-unity` 是静态全文。

### 3.10 画画结构（默认布局 17 段）

默认顺序：`self-who`、`self-unity`、`paint-head`、`spine-loop`、`spine-recovery`、`paint-framework`、
`paint-tools`、`paint-boundary`、`backend-capabilities`、`paint-checklist`、`paint-time`、`paint-token`、
`paint-task`、`paint-inbox`、`paint-now`、`spine-continue`、`spine-address-book`。

- 只按主循环派单；一个任务一个会话；`paint-task`/`paint-inbox`/`paint-now` 是类型 3 模板。
- `paint-writeback` 已退役删除，内容并入 `paint-framework`。
- 首次/续接：`paintPrimedSession===sessionId` 时走续接（**588** 字）。

### 3.11 场景与首次/续接（P55）

**场景**（`src/prompt-scenarios.js`，纯逻辑）：

| 面 | 数量 | 场景 |
| --- | ---: | --- |
| 主循环 | 2 | 首次启动 / 每次醒来 |
| QQ | 5 | 首次唤醒 / 被叫醒 / 定时醒来 / 补历史 / 回合提醒 |
| 微信 | 5 | 首次唤醒 / 续接 / 被叫醒（默认） / 主循环派单 / 补历史 |
| B站 | 11 | 生物钟醒来（含换段续接）/ 9 个事件 / 主循环命令 |
| 工作 | 6 | 审阅 / 计划 / 待码 / 危险确认 / 执行 / 等关键节点 |
| 画画 | 1 | 画画任务 |

- 七面共 **34 个场景**（P73 +5、P80 +game 4）；P73 新增微信 5 场景与技能读者 `wechat-group`/`wechat-private`（独立、不复用 QQ 读者；新技巧默认读者为空，只主循环/工作天然全读），详见 §3.5.1。
- `planFor` 接受 `scenario` 并派生 stage/event；不传仍按旧 `stage/event` 工作；
  非法场景回 `PROMPT_SCENARIO`。
- 页面只显示中文场景名；段行写「本场景不出现 / 本场景不注入」，不露 `qq:reason:*` / `bili:*` / `wechat:reason:*`。
- QQ reason → 场景：`bootstrap`→首次；`timeout`/`replyCheck`→定时；`history`/`backlog`→补历史；
  其余（private/@/名字/关键词/提问/拍一拍/概率/管理员/未知）→被叫；`proactiveCheck` 已删。
- 微信 reason → 场景（`wechatSceneForReason`）：`bootstrap`→首次；`command:`/`dispatch:` 前缀→派单；`continue` 前缀→续接；`history`→补历史；其余非空（含未知新原因）→被叫（默认闭合）；空原因→空串。`resolveScenario` 拒绝跨面场景。

**首次/续接**：

- `turn`：`first` / `continue` / `both`（默认）。计划层按 turn 过滤，合成器也接受 turn（双保险）。
- 仅首次：身份/项目地图/框架/工具/清单/边界/地址簿/`spine-loop`/`spine-recovery`/`spine-task-ledger`/
  `backend-capabilities`（以及各面条件段）。
- 仅续接：`spine-continue`（53 字）。
- 都进：时间/令牌/head/状态/reason 段/`memory-digest`/`spine-heartbeat`/`qq-notes`。
- 工作例外：固定 `first`，不参与续接。
- 运行时长度：主循环首启 3531 / tick **452**；QQ 续接 **913**（真实角色约 1466）；
  B站 **246**；画画 **588**；工作不变。
- 新会话/换段/交接/上下文丢失回 `first`；判据沿用 `primed`/`priorSessionId`/`paintPrimedSession`。

## 4. 变量

### 4.1 来源

`src/prompt-vars.js` 的 `VARIABLE_DEFS` 是唯一字典：

- `label`：中文名；
- `source`：`owner` / `character-card` / `runtime` / `config` / `derived`；
- `editable`：只有 `owner` 允许页面写；其余只读；
- 未登记的变量在变量面板显示“未知”，**不允许**新代码长期留未知变量。

`{{owner}}` 读角色卡 `ji.family.owner`；空时回退 `admin.displayName`，再回退“主人”。
`{{characterName}}` 读角色名，只读。

P23（QQ 主人私聊传声筒）新增运行时变量：`relayActive`、`relayStateLine`、
`relayHoldingMs`、`relayHoldingSec`、`relayTimeoutSec`；由 `src/bridge/wake.js` 的
`qq-takeover` provider 在主人私聊时填，其它会话为 null。

### 4.2 运行时

`composePrompt` 的 provider 契约统一为：

```js
// 纯文本
'seg-id': '整段文本'
// 变量
'seg-id': { text: '可选', ...vars }
```

`{{text}}` 是旧自定义兼容：正文里写 `{{text}}` 时，运行时整块 provider 文本替换它。
新段不要再写 `{{text}}`，直接写正文 + 变量。

### 4.3 预览

- 预览用 `PREVIEW_SAMPLE_VARS` + segment `sampleVars` 渲染，不再满屏“（未提供）”。
- 令牌、6 位计划码在预览里打码；12 位码不再进提示词（预览只显示「等主人私聊发码」，P33-R5）。
- 变量面板按当前 `stage`/`event` 过滤，不把别的事件/已关闭段的变量全列出来。

## 5. 自定义段

- 页面新增自定义段只能是**纯文本**：不能写 `{{变量}}`；否则保存返回 `PROMPT_CUSTOM_VARIABLE`。
- 变量模块必须由代码按本规范注册（`PROMPT_SEGMENTS` + `VARIABLE_DEFS` + provider）。
- 复制到其他角色：目标 `prompt-modules.json` 先备份，再写；不覆盖历史备份。

## 6. 迁移

| registry | 内容 |
| --- | --- |
| 6 | v4 初始 |
| 7 | 板块独立/预览真实文本/变量 owner |
| 8 | B站 9 个事件段 + 工具协议平台中立 |
| 9 | B站 命令指定内容段 |
| 10 | QQ 7 个 reason 尾巴 |
| 11 | 工作 4 个阶段“现在做什么” |
| 12 | `token-usage` 段 |
| 13 | P6 类型表（代码字段；不改布局/正文，QQ 先清零 `{{text}}`） |
| 14 | P7 主循环瘦身：preset 2 节、main 布局 11 段、`main-tools`、`main-status` 改模板 |
| 15 | P7-R5：主循环补 `main-framework`，布局 12 段；工具速查统一格式；tick 精简 |
| 16 | P8：QQ 23 段布局（30 段退役、7 个全局段撤出 QQ） |
| 17 | P10：B站 36 段布局（5 新段、9 段退役、9 个全局段撤出 B站）；152 段 |
| 18 | P11：工作 16 段布局（1 新段、17 个工作段 + global-style 退役、9 个全局段撤出工作）；153 段 |
| 19 | P14-R4：四板块必读清单 + QQ 语言模式段；157 段 |
| 20 | P18-R2：删 58 个退役定义 + 9 个从未启用段（7 全局 + `token-usage` + `qq-send-limit`）；90 段；旧 store 的 15 条死覆盖按白名单清洗 |
| 21 | P18-R3：加共享 `project-map`（91 段）；边界/清单前置；四份框架改写；旧框架/工具/步骤正文未改时删覆盖 |
| 22 | P18-R4：4 份边界改成系统专属“不能做”；6 个 preset 去硬边界只留身份；新增共用 `data/hard-boundary.md`；旧边界正文未改时删覆盖 |
| 23 | P18-R5：加 `qq-takeover`/`bili-takeover`（状态后、条件注入）；QQ 25/B站 39；旧布局补段不重排 |
| 24 | P19-R1：9 段改 `inject=address`；四份清单加地址；新增 `work-tools`；registry 94/工作 19；自定义清单追加地址 |
| 25 | P25-R3：新增共享 `memory-digest`，四板块状态后插入；B站旧 `bili-memory-card` 退役；QQ 26/主循环 15/B站 39/工作 20；registry 94 |
| 26 | P26-R3：工作移除 `memory-digest`；删除 `qq-bili-memory`/`bili-qq-memory`；QQ 25/主循环 15/B站 38/工作 19；registry 92 |
| 27 | P38：新增画画板块（11 段）+ 主循环 `main-paint`；104 段；老 store 补 paint 布局 |
| 28 | P43-R9：画画从“只做图片”扩成图片/视频/音乐；改画画段，不新增段；104 段 |
| 29 | P44：新增 `self-who`/`self-unity`；五板块布局最前；106 段；旧出厂覆盖按 hash 清理 |
| 30 | P45-R9：5 个 `spine-*` 并入（111 段）；五面默认布局切九节；11 个旧段 `retired`（定义/数据保留）；29→30 只重排布局、不动自定义正文 |
| 31 | P52-R5：`self-unity`/`main-checklist`/`qq-checklist` 补“正文主人看不到 / 正常不回正文 / 处理完继续 wait / 只有运行错误才留一行”；主循环清单补“先看最近记忆与信，不要只看 +N”；30→31 只清逐字等于 v30 出厂的覆盖，布局不变 |
| 32 | P52-R8：`bili-tools` 加“看完写一句（`home_memory_deep(add-long)`，scope 自动 bili）”；31→32 只清逐字等于 v31 出厂的覆盖 |
| 33 | P52-R12：`qq-expression` 去“记下了/稳稳接住/收到”等八股；32→33 只清逐字等于 v32 出厂的覆盖 |
| 34 | P52-F2：`self-unity`/`qq-checklist`/`bili-checklist`/`qq-takeover` 去“别处记忆读不到/要申请”旧口径；33→34 只清逐字等于 v33 出厂的覆盖 |
| 35 | P53-R6：`main-checklist`/`bili-checklist` 加 `video_cli` 与 `bili_cli` 分工；34→35 只清逐字等于 v34 出厂的 2 段覆盖 |
| 36 | P53-R10：`main-checklist`/`bili-checklist` 加 AI 歌材料/听懂 ≤500 字、`bili-tools` 加 `music --materials`；35→36 只清逐字等于 v35 出厂的 3 段覆盖；P53-R11/R12 不改提示词 |
| 37 | P54-R4：`main-checklist`/`bili-checklist` 加 `video_cli ask`；36→37 只清逐字等于 v36 出厂的 2 段覆盖 |
| 38 | P54-R14：`main-checklist`/`bili-checklist` 加 `home_music`（第一次约 43 秒、用完自动卸）；37→38 只清逐字等于 v37 出厂的 2 段覆盖 |
| 39 | P55-R10：registry 30→39 一次性迁移：五面插 `backend-capabilities`、QQ 插 `qq-notes`、四面（除工作）插 `spine-continue`；QQ 6 个旧 reason 映射到 called/timer/catchup；退役段覆盖归档/并入目标段。R10b 删 11 个退役段与双布局；R10c 把 v6–v38 旧链移出运行时（`scripts/legacy/`）。当前角色 30→39（19/28/41/23/17），默认布局 19/28/42/23/17 |
| 40 | P73-S2：加第六面 `wechat`——追加微信专属 18 段、`DEFAULT_LAYOUTS.wechat`/`SPINE_LAYOUTS.wechat` 26 段、`PLATFORMS` 加 wechat、5 个微信场景、类型表补登记；注册表 100→118 段（既有 100 段顺序不变），类型分布 42/2/50/19/5；39→40 只给旧 store 补 `wechat` 默认布局、保留旧覆盖/定制、写前备份 `prompt-modules.v39.bak`；`genzai-wechat` 预设+守卫、技能读者 `wechat-group`/`wechat-private` |

规则：
1. 只追加缺失段，不重排、不重开已关段；**例外**：registry 16（QQ）、17（B站）与 18（工作）
   的整板布局切换按各自 R2 定稿执行，需主人签字；
2. 空布局不补（尊重“全部关掉”）；
3. 旧正文逐字等于旧出厂文案才迁移；主人改过的不动；
4. 写前备份，写后保留 `registryVersion`/`updatedAt`；
5. P73 起当前 registry **40**，运行时支持 **30..40**（P55–P73 之前为 30..39）；`<30` 返回 `upgradeRequired`（预览/保存 409
   `PROMPT_UPGRADE_REQUIRED`），更老 store 用 `scripts/upgrade-prompt-modules.mjs` 离线升级。

## 7. 安全与打码

### 7.1 安全规则只留两处（P18-R4）

- **注入层最前**：`main-boundary` / `qq-boundary` / `wechat-boundary` / `bili-boundary` / `work-boundary` / `paint-boundary`
  只写本系统“不能做什么”（无本地工具/不建命令/只走 bili_cli/只在允许根/不碰配置密钥等；微信面：无本地工具、只 `wx_*`+受限 `home_*`+只读 `web_*`、三名单/@/默认关、不自动公开发布）。
  P55 起各面 boundary 后面都跟 `backend-capabilities`（代码硬闸索引）；它只解释闸门和错误码，
  不替代代码闸。
- **所有系统共用硬边界**：`dsh/agent-presets/_shared/hard-boundary.md`（仓库默认）+
  `data/hard-boundary.md`（主人可改），由 `preset-runtime` 以 `genzai:hard-boundary`
  context 注入 `PRESET_FILES` 中的预设（`qq-chat-v2`、`genzai-wechat`、`genzai-main`、`genzai-bili`、`genzai-work`/`-safe`/`-danger`；`genzai-paint` 只补 `platformForPreset` 映射，预设覆盖待后续阶段核对）。内容只放违法/诈骗/伤害/未成年人/自伤/高风险建议/隐私等真正红线。
- 8 个 `agent.cordis.yml` 只留 `【身份】`，不再写 `【硬边界】`。
- “不编造/不改旧记忆/不刷屏”属于行为规范，留在各框架/清单，不算安全两层。
- 工具描述里的操作约束（例如“不要用 close 逃避提问”）是工具面，不是第三份安全规则。
- 提示词硬边界不替代代码闸门：权限矩阵、写守卫、限流、验证码仍然是代码层。
- 设置页（P18-R6）：角色卡 → 提示词注入 → 系统预设页顶部「所有系统共用硬边界」；
  显示来源/字数，可保存/恢复/填入默认；接管段在注入层列表里可单独关。
P23：`qq-takeover` 的标题/正文改成“接管与分流”，不再“原样发”；关闭该段时 QQ 不再按接管段问主循环。

- 不把 `config.json`、`state/`、`~/.dsh` 里的 token/key 写进日志/记忆/回复。
- 提示词里只出现“会话令牌”占位，预览打码。
- `home_token` 只返回官方余额与本地账本，不返回 key、Authorization、账号信息。
- `tool-protocol` 平台中立：QQ 必须走发送工具；B站/工作按各自平台工具执行。
- 工作 1 级/2 级/关键节点必须等主循环批准/验证码；提示词不能替代代码闸门。
- 类型 5 的运行时回读只存在桥接内存，不落盘、不写日志；只返回该段文本，不返回角色卡/记忆原文。
- 关闭段不再通过 `home_prompt(read)` 读取；指针/索引也只列启用段。

## 8. 术语表

| 当前叫法 | 历史叫法 | 说明 |
| --- | --- | --- |
| GENZAI | 见 [PROJECT-BOUNDARIES.md](PROJECT-BOUNDARIES.md) §5 | 数据目录 `data` 是历史路径，保留不改 |
| 开关 | 见 [PROJECT-BOUNDARIES.md](PROJECT-BOUNDARIES.md) §5 | 设置页第一页 |
| 内心活动 | 见 [PROJECT-BOUNDARIES.md](PROJECT-BOUNDARIES.md) §5 | 已由内心活动 + 规划闹钟取代 |
| 角色卡 | 见 [PROJECT-BOUNDARIES.md](PROJECT-BOUNDARIES.md) §5 | `character-card.json` 是唯一真相 |
| 提示词注入 | 见 [PROJECT-BOUNDARIES.md](PROJECT-BOUNDARIES.md) §5 | 设置页页签 |
| 系统预设 | 见 [PROJECT-BOUNDARIES.md](PROJECT-BOUNDARIES.md) §5 | DSH agent preset，逐节改 |
| 会话令牌 | 见 [PROJECT-BOUNDARIES.md](PROJECT-BOUNDARIES.md) §5 | `home_*` 凭据 |
| `home_token` | 见 [PROJECT-BOUNDARIES.md](PROJECT-BOUNDARIES.md) §5 | token 余额/用量工具 |

历史路径/案例保留原叫法，并在文件头标“历史记录”；不改 `data`。
当前文档不再重复历史旧词，避免术语门禁与阅读混淆。

## 9. 新增一个变量模块

1. 在 `src/prompt-types.js` 的 `TYPE_SPECS` 登记 `type`（1–5）；再在 `src/prompt-segments/<面>.js` 用 `seg()` 注册 `scope/kind/variants/events`（`seg()` 在 `src/prompt-segments/seg.js`，正文/定义只放数据文件）。
2. 正文用 `{{变量}}`；在 `src/prompt-vars.js` 的 `VARIABLE_DEFS` 登记 label/source/editable。
3. 在对应 runtime（`wake.js` / `scheduler.js` / `main-runtime.js` / `work-runtime.js`）的 provider 里返回变量对象。
4. 加进 `DEFAULT_LAYOUTS`（`src/prompt-segments/layouts.js`）；需要旧 store 也拿到就 bump registry + 写迁移。
5. 加 `sampleVars` 或 `PREVIEW_SAMPLE_VARS`，让预览可读。
6. 加测试：段存在、plan 选中、变量替换、迁移不重开、旧自定义保留。
7. 更新本文、`CHANGELOG.md`、`docs/cases/`、`docs/ROUNDS.md`。

## 10. 验证命令

```powershell
$env:PATH = "<DSH 安装目录>\resources\runtime\primary-runtime\dependencies\node\bin;" + $env:PATH
cd <本机路径>
node scripts/test-audit.mjs
node plugins/dsh-genzai-sim-agi/scripts/build-client.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-client-scope.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-client-contract.mjs
node scripts/release-manifest.mjs --verify-ref HEAD
node dist/installer/install.mjs --check
```

## 11. 不做

- 页面自定义变量；角色自己改提示词；
- 改 MCP 工具自身 schema（只加 `home_token`）；
- 改 `data` 路径；
- 重写历史 case/路径名；
- 改模型价格/账本口径；
- bump/tag/push/发布。

## 12. P74-S7 落地（registry 41）

- 当前 registry **41**（段数/类型计数以 `docs/PROJECT-STATE.md` 为准；不改段结构，只重写六面默认正文并补历史 store 的 wechat 布局）。默认/场景文案按 P74 新机制重写：按日完整手册→同日精简开场、等待 5 分钟静默/补发≤2（followUpAfterMs）、主循环事件驱动 wait/自驱节律 set-rhythm、sleep/alarm 总闸、群 called/online/暗号/主动开话题默认关、home_mailbox→conversation:<key>、记忆申请 submit/一次性只读、DSH 原生提前压缩、轻量 checkpoint 台账、按需 home_prompt。旧口径（固定 30/35 万交接、5 分钟心跳、沉睡前观察、连续等待、旧收尾/设唤醒/弹窗提问/待办/第三方压缩）在默认正文中清零；安全边界 `safety:true` 段（各面 *-boundary + backend-capabilities）turn=both 且不受 stage/event 过滤，续接/新会话也始终带。
- 运行时执行真源：`src/prompt-daily.js` 按角色×面×本地日账本（每面首次完整手册、后续精简；跨午夜重算；睡眠不投；`promptDaily.enabled=false` 回退）；各面 builder 的 `daily=true` 仅由运行时/端到端传，预览与单测默认不写盘。
- 旧角色迁移：`node scripts/migrate-prompt-p74.mjs --role-dir <dir> [--backup-dir <dir>] [--apply]`（默认只读预演）。先备份（角色内 `backups/prompt-p74-s7/` + 外部目录 + 原 `.v<旧>.bak`）；6 段旧核心覆盖换新默认，个人补充原样移入非核心自定义指针段（不重复注入、不与新核心冲突）；写迁移标记后幂等。当前角色迁移清单见 `_work/P74/s7/R21.md`。
- 工具面见 `src/role-runtime/tool-visibility.js`（与 `src/tool-scope.js`、MCP 注册期、预设/守卫同源）；`TOOL_GENERATION` 与能力面指纹已进预设指纹。上下文策略（单会话/DSH compaction/提前压阈值/台账）见 `src/prompt-compaction.js`、`src/work-ledger.js` 与 `docs/ROLE-RUNTIME.md` §13。测试：`scripts/test-prompt-daily.mjs`、`test-prompt-p74.mjs`、`test-tool-visibility-p74.mjs`、`test-context-p74.mjs`。

## 13. P76-S9 动态能力卡（registry 41 不变）

- **不新增 prompt-modules 段/变量模块**：能力卡是主循环构建提示词时旁路追加的一段文本（与 `energyLine`/`skillHintBlock` 同类），由宿主能力服务 `capabilityCard()` 从注册表+健康+主人启用/额度状态 + 未注册声明来源实时生成（`src/capabilities/cards.js#formatCapabilityCards`，默认 ≤1200 字、硬上限 1600 字）。`buildMainBootstrapPrompt` / `buildMainTickPrompt` / `buildMainResumePrompt` 只新增可选参数 `capabilityCard`，不传时不注入（旧调用/预览不变）。
- **注入时机**：主循环启动/首次投递（bootstrap）、恢复/换段的新会话、每日首次完整手册（含 tick/resume 的 daily due 路径）与同日精简开场带当前能力主卡；**普通同日 tick/resume 不带**，避免每次醒来塞全量 8 能力。`ctx.capabilityCardFor({fresh})` 在启动/恢复强刷，tick/resume 复用 30 秒缓存；服务缺失/异常返回空，不阻塞旧路径。
- **内容边界**：每能力一行“状态 + 何时用”；只来自真实快照（可用·本地免费 / 付费未启用（需主人设额度并启用）/ 付费未生效（已启用但三档额度未设）/ 付费已启用（单位，仅主人派发且受额度）/ 未配置（待主人设置/批准）/ 未注册来源（未核价/未配置，不调用））；不写死供应商/模型/价格数字，不输出 `reasons/hint/budgetHint`/适配器 id/密钥引用/路径/价格数字。与 `home_capability(action="list").card` 同源同文本。
- **静态引导**（不含供应商/模型/价格）：`main-tools` 的“能力/技巧”两条 + `main-checklist` 第 10 条 + `genzai-main` persona 的“能力路由”段（源 `dsh/agent-presets/genzai-main/agent.cordis.yml` 与生成 patch）+ `home_capability` MCP 描述（≤180 字）：文字→text、观影→understand_video（只看懂不生成）、听音→understand_audio、说话配音→speak、唱歌/歌曲→sing/song（未配置如实说，不用 speak 冒充）、出图/出片→image/video（本地优先、云端需主人明确且受额度、不可取消只能等）、技巧先查→读→按需保存、旧 `video_cli/home_music/paint_*/home_local_text` 兼容。
- **预算**：现有无卡首轮 ≤3600 字门禁保持；带卡首轮 ≤3600+1200 字；能力卡硬上限 1600 字（旧调用传超长被截断）。测试：`scripts/test-capability-cards.mjs`（含注册表快照逐字节同源、泄密词、长度对抗、每日首次/换日/精简开场/普通 tick 不常驻）、`scripts/test-s9-scenarios.mjs`；夹具 `scripts/fixtures/prompt-segments-100.json` 仅同步 `main-tools`/`main-checklist` 正文哈希。
