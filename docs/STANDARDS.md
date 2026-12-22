# 标准总册（STANDARDS）

> 一页入口：**同一件事只在一处定义**，其余生成或只引用；写歪了由门禁直接判红。
> 细则分散在各专题文档，本页只给「去哪看、改哪里、跑哪条门禁」。
> 长度上限 20KB（`scripts/test-standards-links.mjs` 钉住）；变更流程见 §3。

## 1. 术语与叫法

| 叫法 | 指什么 | 不要写（门禁 id） |
| --- | --- | --- |
| **七子系统** | 主循环 / QQ / 微信 / B站 / 工作 / 画画 / 游戏（默认关、标「实验」）；唯一清单 `src/subsystems/catalog.js` | 六个面、把能力页算成子系统、把手机端算成子系统 |
| **技能组七页** | 文字 / 观影 / 听音 / 画画 / 发声 / 桌宠 / 工作（内部 id 仍为 text/video/music/paint/voice/pet/work，不搬家）；前三页目录 `src/capabilities/catalog.js`，其余是子系统页或桌宠页——技能页不是子系统，也不给它们单开会话 | 旧显示名导航（`oldlabels`；见下方“门禁 id 与规则一一对应”）、重排主结构、新建页面 |
| **能力页** | 文字 / 观影 / 听音；目录 `src/capabilities/catalog.js`，不是子系统、没有自己的会话 | 把能力页算成子系统、给能力页单开会话 |
| **技巧** | 角色之家的经验本：ta 从经历中总结的做事经验（何时用哪项能力、做成过的步骤怎么复用）；与技能组分开 | 把技巧当第七个技能页、把技能页写成子系统 |
| **第二窗口（ta 的房间）** | 手机端；同一条主循环 + 白名单控制面 | 手机子系统、成员/群成员入口 |
| **开关** | 控制台总控页（启停子系统） | 旧称（`overview`） |
| **内心活动** | 规划 / 情绪 / 情感 / 心念 | 旧称（`purpose`） |
| **角色卡** | 六维自我描述 + 角色之家数据 | 人格卡（旧称）、卡片配置页 |
| **运行身份** | 当前在跑/前台/执行三概念合一 | 当前角色、前台角色、执行身份（三者混用） |
| **GENZAI** | 项目名 | 旧产品名（`surfcore`）、旧路径前缀 |
| **工具短名 / 全名** | 短名 `home_*` / `game_*`；全名 `mcp__genzai__*` / `mcp__paint__*` / `mcp__game__*`（三套前缀，见 `docs/TOOL-SURFACE.md`） | 自造第四种前缀、带产品名的工具名 |
| **前身 / 旧版 / 历史** | 先后版本的说法 | 旧代际叫法（`predecessor`） |
| **当前版本 / 本项目** | 自称 | 旧自称（`generation`） |
| **旧扩展退场** | 旧扩展页/装载器/路由已移除；新接入只按 `docs/CAPABILITY-ADAPTERS.md`（适配器标准）登记 | 旧扩展页/装载器代码标识回流（`extensions`） |
| **状态页** | `PROJECT-STATE`：唯一写「会变的数字」的地方 | 在各文档各写一套数字 |
| **三层文档** | 稳定规范 / 当前现状 / 历史台账（§6） | 把历史全留在当前文档 |

术语门禁：`scripts/test-terminology.mjs`（旧称回流；规则在 `scripts/scan-terminology.mjs`）。本表的门禁 id
必须与规则表**一一对应**：每条规则在表里有一行、表里的 id 都能找到规则（`test-terminology` 校验，R3 起）。
表里刻意不写旧称原文——门禁自己也扫本册，写了就会红。命名细则见 [`TOOL-NAMING.md`](TOOL-NAMING.md)。

## 2. 真源清单

> 每行：事实 / 唯一写处 / 派生方式 / 校验门禁 / 只读引用处。
> 「生成」项由脚本产出，手改产物算错；「手写」项目前只能靠门禁钉一致性（阶段四再逐个收成生成）。

| 事实 | 唯一写处 | 派生方式 | 校验门禁 | 只读引用处 |
| --- | --- | --- | --- | --- |
| 七子系统清单 | `src/subsystems/catalog.js` | 手写；已门禁（清单小、改动少，不自动产出） | `scripts/test-subsystems-catalog.mjs` | `docs/SUBSYSTEMS.md` |
| 角色运行层契约（事件源/记忆策略/工具能力/提示词层级/页面） | `src/role-runtime/`（catalog/event-catalog/memory-policy/tool-catalog/prompt-catalog/life/rhythm/chat-policy/index）+ `docs/ROLE-RUNTIME.md` | 注册表手写纯模块（S2–S7 已接线到执行层）；架构图与关系表是生成物：`scripts/gen-role-architecture.mjs`（`--check` 只校验；Mermaid 与 SVG/PNG/关系表同源，PNG 光栅器 `scripts/render-role-architecture.py`） | `scripts/test-role-architecture.mjs`、`scripts/test-role-architecture-delivery.mjs`、`scripts/gen-role-architecture.mjs` | `docs/ROLE-RUNTIME-RELATIONS.md`、`docs/architecture/P74-role-runtime.mmd`、`docs/architecture/P74-role-runtime.svg`、`docs/architecture/P74-role-runtime.png`、`docs/ARCHITECTURE.md` |
| 能力目录 | `src/capabilities/catalog.js` | 生成：`scripts/gen-capabilities.mjs`（`--check` 校验；前端 05b 是产物，NAV/PAGES 派生在 `plugins/dsh-genzai-sim-agi/src-ui/05c-capability-helpers.js`） | `scripts/test-capability-catalog.mjs`（C6''/C6'） | `plugins/dsh-genzai-sim-agi/src-ui/05b-capabilities.js` |
| 参数默认值 | `src/config-defaults.js`（运行时 `loadConfig` 与示例同源，P75-R3 起） | 生成：`scripts/gen-config-example.mjs`（`--check` 校验；说明在 `scripts/config-example.template.json`） | `scripts/test-config-defaults-sync.mjs`（含运行时兜底比对）、`scripts/check-config-keys.mjs` | `config.example.json`、`src/bridge/config-io.js`、`plugins/dsh-genzai-sim-agi/src-ui/05-schema.js` |
| 门禁清单 | `scripts/tests.manifest.json` | 生成：`scripts/gen-test-manifest.mjs`（`--check` 校验；`scripts/test-audit.mjs` 只读） | `scripts/test-gate-manifest.mjs` | `scripts/README.md` |
| 门禁区域表 | `scripts/audit-test-map.mjs` | 手写；已门禁（不自动产出：区域是人工语义划分） | `scripts/test-audit-map.mjs` | `scripts/test-audit.mjs` |
| 测试标签（非 gate） | `scripts/test-tags.mjs` | 手写；已门禁（live/manual 必须写理由） | `scripts/test-test-tags.mjs` | `scripts/test-audit.mjs` |
| 工具面 / 代际 | `src/tool-scope.js` | 手写；已门禁（不自动产出：名单与 MCP 注册耦合，收益低） | `scripts/test-mcp-tool-naming.mjs` | `docs/TOOL-NAMING.md` |
| 提示词段 | `src/prompt-segments/`（正文）+ `src/prompt-segments/layouts.js`（九节布局）+ `src/prompt-modules.js`（注册表/公开 API）+ `src/prompt-modules-store.js`（store/迁移/IO） | 手写；已门禁（不自动产出：正文是创作内容） | `scripts/test-prompt-spec.mjs`、`scripts/test-prompt-segments.mjs` | `docs/PROMPT-SPEC.md` |
| 提示词类型表 | `docs/PROMPT-TYPES.md` | 生成：`scripts/prompt-types-report.mjs` | `scripts/test-prompt-spec.mjs` | `docs/PROMPT-SPEC.md` |
| 术语 / 叫法 | `docs/STANDARDS.md` §1 + `scripts/scan-terminology.mjs` 规则表 | 手写；已门禁（规则与表一一对应） | `scripts/test-terminology.mjs` | `AGENTS.md` |
| 前端构建物 | `plugins/dsh-genzai-sim-agi/lib/client.js` | 生成：`plugins/dsh-genzai-sim-agi/scripts/build-client.mjs`（先跑 `scripts/gen-capabilities.mjs`） | `plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs` | `plugins/dsh-genzai-sim-agi/src-ui/` |
| 安装清单 | `release/install-manifest.json` | 生成：`scripts/release-manifest.mjs` | `scripts/test-release-manifest.mjs` | `docs/RELEASE.md` |
| 版本号 | `package.json` | 手写；已门禁（不自动产出：代码真源就是 package.json） | `scripts/test-version.mjs`、`scripts/test-doc-single-truth.mjs` | `docs/VERSIONS.md` |
| 决策台账 | `docs/DECISIONS.md` | 手写 + sha256；已门禁（原话不可改） | `scripts/test-decisions-ledger.mjs` | `docs/STANDARDS.md` |
| 会变的数字（版本/门禁/行数/段数/代际/限制条数/tag/镜像） | `docs/PROJECT-STATE.md` | 生成：`scripts/gen-project-state.mjs`（`--check` 校验） | `scripts/test-project-state.mjs` | 所有文档只引用 |
| 本册与指针 | `docs/STANDARDS.md` | 手写；已门禁（路径/章节/脚本存在） | `scripts/test-standards-links.mjs` | `AGENTS.md` |
| 能力清单（现在有什么/在哪/怎么用） | `docs/CAPABILITY-MAP.md` | 手写；已门禁（只查漏登记，不查文风） | `scripts/test-capability-map.mjs` | `docs/CONTEXT-MAP.md`、`AGENTS.md` |
| 电脑权限（CUA）租约/门禁/审计 + 电脑任务会话（P71-S9） | `src/computer-policy.js`（风险分类+审计脱敏）、`src/computer-lease.js`（租约/确认/任务记录文件契约）、`src/computer-gate.js`（工具守卫判断，含任务暂停拒绝）、`src/computer-task.js`（任务状态/入口判定/消息块/回执纯逻辑）、`plugins/dsh-genzai-sim-agi/lib/computer-lease.js`（宿主服务：租约+单任务生命周期）、`plugins/dsh-genzai-sim-agi/lib/pet-brain.js`（`dispatchComputerTask` 气泡入口走现有 console-inbox 投递） | 手写；已门禁（租约/任务文件签名、暂停 fail-closed、确认一次性、审计白名单、双入口去重/占用） | `scripts/test-pet-computer.mjs`、`scripts/test-pet-s9.mjs`、`scripts/test-genzai-tool-surface.mjs`、`scripts/test-qq-tool-restrict-events.mjs`、`scripts/test-mcp-tool-naming.mjs` | `docs/PET.md` §21–§22、`docs/TOOL-NAMING.md` §8、`docs/DECISIONS.md` D-091/D-092 |
| 微信配置默认值与归一（P73） | `src/wechat/config.js`（`DEFAULT_WECHAT_CONFIG`/`normalizeWechatConfig`）+ `src/subsystems/config.js`（`subsystems.wechat`） | 手写；`wechat` 块并进 `src/config-defaults.js`，`config.example.json` 由 `scripts/gen-config-example.mjs` 生成 | `scripts/test-wechat-config.mjs`、`scripts/test-config-defaults-sync.mjs`、`scripts/check-config-keys.mjs` | `docs/WECHAT.md` §4.1、`docs/GENZAI-SETTINGS.md` §4.1、`plugins/dsh-genzai-sim-agi/src-ui/05-schema.js` |
| 微信协议 / 错误码 / 上游固定（P73） | `src/wechat/protocol.js`（`ERROR_CODES` 等）+ `wechat-helper/helper/contract.py`（Python 镜像）+ `wechat-helper/vendor/wechatauto/`（Apache-2.0 逐字节副本 + `MANIFEST.sha256`） | 手写；vendor 固定不可改 | `scripts/test-wechat-protocol.mjs`、`scripts/test-wechat-contract-fixtures.mjs`、`wechat-helper/tests/` | `docs/WECHAT-PROTOCOL.md`、`docs/THIRD-PARTY.md` §7 |
| 微信提示词段 / 场景 / 技能读者（P73） | `src/prompt-segments/wechat.js`、`src/prompt-scenarios.js`、`src/skill-permissions.js` | 手写；`docs/PROMPT-TYPES.md` 由 `scripts/prompt-types-report.mjs`（`--write`）生成 | `scripts/test-wechat-prompt.mjs`、`scripts/test-prompt-segments.mjs`、`scripts/test-prompt-spec.mjs` | `docs/PROMPT-SPEC.md` §3.5.1、`docs/PROMPT-TYPES.md` |
| 微信工具面 / 预设守卫（P73） | `src/tool-scope.js`（`WX_TOOL_NAMES`/`wechatAllowedToolFor`）、`dsh/agent-presets/genzai-wechat/wechat-tool-restrict.mjs` | 手写；预设 patch 由 `scripts/build-agent-preset-patches.mjs` 生成 | `scripts/test-wechat-tool-scope.mjs`、`scripts/test-mcp-tool-naming.mjs`、`scripts/test-genzai-tool-surface.mjs` | `docs/SUBSYSTEMS.md` §8、`docs/WECHAT.md` |

处理原则：能生成的生成（阶段四 `gen-config-example.mjs`、`gen-capabilities.mjs`）；不能生成的加门禁；
**不允许**为了「生成」把纯数据硬拆成模板（收益不够就只加门禁）。

## 3. 修改流程（四步，缺一不算完）

1. **改前查影响面**：先看 §4 速查表，确认要动哪些文件、哪些门禁；不确定就只读排查。新能力/新页面/新工具先盘点现有能力（[`CAPABILITY-MAP.md`](CAPABILITY-MAP.md)），已有的先扩展，不重造。
2. **改一处真源**：同一事实只改唯一写处；派生物用生成器重建，不手改。
3. **改后补台账 + 更新状态页**：行为/方向变了 → 追加 `DECISIONS.md` 条目或修订；
   「会变的数字」（版本、门禁数、行数、段数、限制条数）只进 `PROJECT-STATE.md`（P61-R4 落地）。
4. **跑受影响区**：`node scripts/test-audit.mjs --area <域>`；动了 `.ps1/.psm1/.bat/.cmd` 加跑
   `node scripts/test-pwsh-safety.mjs`；收口前跑全量。

## 4. 影响面速查

> 「必动文件」= 至少要改/重建的；「必跑门禁」= 改完当场要绿的。路径都必须在仓库里存在（本表由门禁校验）。

| 改什么 | 必动文件 | 必跑门禁 |
| --- | --- | --- |
| 改前端 / 加页面 | `plugins/dsh-genzai-sim-agi/src-ui/`（生成物 lib/client.js 由 build-client 重建，不手改，不列必动） | `plugins/dsh-genzai-sim-agi/scripts/build-client.mjs`、`plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs`、`plugins/dsh-genzai-sim-agi/scripts/test-client-scope.mjs`、`plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs` |
| 改参数 / 默认值 | `src/config-defaults.js`、`plugins/dsh-genzai-sim-agi/src-ui/05-schema.js` | `scripts/gen-config-example.mjs`、`scripts/test-config-defaults-sync.mjs`、`scripts/check-config-keys.mjs`、`scripts/test-config-keys.mjs` |
| 加能力页 / 改能力目录 | `src/capabilities/catalog.js`、`plugins/dsh-genzai-sim-agi/src-ui/17-app.js` | `scripts/gen-capabilities.mjs`、`scripts/test-capability-catalog.mjs` |
| 加工具 / 改工具名 | `src/tool-scope.js`、`docs/TOOL-NAMING.md` | `scripts/test-mcp-tool-naming.mjs` |
| 改提示词段 / 布局 | `src/prompt-segments/`、`src/prompt-segments/layouts.js`、`src/prompt-modules.js`、`src/prompt-modules-store.js`、`docs/PROMPT-SPEC.md` | `scripts/test-prompt-spec.mjs`、`scripts/test-prompt-segments.mjs` |
| 改数据位置 / 数据根 | `src/data-home.js`、`docs/DATA-HOME.md` | `scripts/test-data-home.mjs` |
| 改微信面 / 微信小助手 / 微信设置 | `src/wechat/`、`src/bridge/wechat/`、`wechat-helper/`、`dsh/agent-presets/genzai-wechat/`、`plugins/dsh-genzai-sim-agi/src-ui/09b-wechat.js`、`docs/WECHAT.md` | `test-wechat-*.mjs`（19 个，在 `scripts/`）、`wechat-helper/tests/`、`test-config-defaults-sync`、`test-wechat-prompt`；真机项另按验收包（项目外工作区） |
| 加测试 / 改门禁 | `scripts/test-audit.mjs`、`scripts/audit-test-map.mjs`、`scripts/README.md` | `scripts/test-test-tags.mjs`、`scripts/test-audit-map.mjs`、`scripts/test-script-index.mjs` |
| 改版本 / 发布 | `package.json`、`docs/VERSIONS.md`、`docs/RELEASE.md` | `scripts/test-version.mjs`、`scripts/test-release-manifest.mjs` |

## 5. 交付标准

交付 = 代码 + 测试通过 + `docs/cases/` 一条 + `CHANGELOG.md` + 回滚路径 + 验证方式 + 逻辑说明。
缺一不算完成；「没验」必须写「没验」，不能写成通过。真机/网络/外部服务未具备时，记「未验」并写前置条件。

## 6. 文档分层与限长

| 层 | 只写什么 | 例子 |
| --- | --- | --- |
| 稳定规范 | 规矩/口径/真源，不写会变的数字 | 本册、`AGENTS.md`、`FILE-MAP.md`、`ARCHITECTURE.md` |
| 当前现状 | 现在在哪、下一步、未验 | `SESSION-BRIEF.md`、`ROUNDS.md` 最近两代 |
| 历史台账 | 只追加、只追溯 | `CHANGELOG.md`、`_work/ROUNDS-ARCHIVE.md` |
| case | 现象 + 修法 + 验证 | `docs/cases/*.md` |

限长：`SESSION-BRIEF.md` / `CONTEXT-MAP.md` ≤8KB；`AGENTS.md` ≤12KB；本册 ≤20KB。
作废内容移 `docs/archive/` 或工作区，原地只留一行「已作废 → 看 X」。
大文档（>60KB）不自动拆：拆分状态/归属/是否待拆在 `FILE-MAP.md` §10 登记（D5-C1）；`data/` 目录卫生（用户数据 / 可再生缓存 / 备份 / 日志 / 清理规程）见 [`DATA-HYGIENE.md`](DATA-HYGIENE.md)（D5-C3）；归档准入与节奏见 `archive/README.md`（内部资料，不随公开仓库提供）（D5-C8）。

## 7. 阶段、子代理与交接

- 计划批准后按阶段派子代理（目标 180–220 步，硬上限 240）；每阶段末 lead 核实 diff + 行为。
- 子代理可小步 commit，信息 `P61-R<n>：<现象> → <修法>`；不 tag、不 push。
- 每轮写交接条 `_work/P61/R<n>.md`：做了什么 / 现象→根因 / 修法 / 验证数字 / 回滚点 / 下一步 / 踩坑。
- 需要重启/拍板时停下问；不擅自重启 DSH 或桥接。

## 8. 测试域规矩

- 新测试一律 `test-<域>-<行为>.mjs`（域 = bridge / qq / bili / ui / docs / work / mobile / character / main / …）。
- 默认就是 **gate**；非 gate 的 live/manual 只登记在 `scripts/test-tags.mjs` 并写理由。
- 门禁**断言数只增不减、文件数单独记**；按域合并必须登记来源与断言数；flaky 白名单单列。
- 新增测试要同时登记：`scripts/test-audit.mjs` 数组、`scripts/audit-test-map.mjs` 区域正则（如需要）、
  `scripts/README.md` 索引（如需要）；跑 `node scripts/test-test-tags.mjs` 与 `node scripts/test-audit-map.mjs`。
- **测试不许钉具体版本号/门禁条数/行数**（写成等于某个固定版本号这种）：每次 bump 都会红，而且它测的不是行为。
  要断言就查 semver 形态，或读 `PROJECT-STATE.md`（唯一数字真源）。

## 9. 前端规范指针

- 设计与页面 IA：[`UI-GEN3-DESIGN.md`](UI-GEN3-DESIGN.md)；小字/问号：[`UI-TEXT-RULES.md`](UI-TEXT-RULES.md)。
- 只改 `src-ui/*.js`，**不手改** `lib/client.js`；新模块排在 `17-app.js` 之前（文件名排序即拼接顺序）。
- 参数元数据只写 `05-schema.js`；颜色只走 `--qbw-*` 语义 token；间距/字号/圆角按 UI-GEN3-DESIGN 的视觉标准。
- 网格子卡禁止 `height:100%`；切页保留 `scrollbar-gutter:stable`、顶栏 `min-height:57px`。

## 10. 版本、tag 与镜像

- 版本唯一写处 `package.json`；插件 `plugins/dsh-genzai-sim-agi/package.json` 与 `release/install-manifest.json`
  跟随；文档只引用状态页，不各写一套。
- tag：收口时打本地 annotated tag `v<版本>`；**不 push、不加远端、不出安装包**。
- 镜像：`node scripts/git-mirror.mjs --check` 0 差异；`--apply` 才写 `<本机路径>`。
- 编辑会话不 bump 版本；发布由主人确认后另开流程。
