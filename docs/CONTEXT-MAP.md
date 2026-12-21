# 上下文地图（CONTEXT-MAP）

> 一页纸：新会话先读什么、按任务再读什么、哪些不要读。
> 目的：基础信息稳定、补充信息命中缓存、过期内容不占注意力。
> 维护：目录/入口变了就改本页；每轮只改“会变”的那两行。

## 1. 开台三样（每次新会话）

| 顺序 | 文件 | 读它回答什么 |
| --- | --- | --- |
| 1 | [`AGENTS.md`](../AGENTS.md) | 怎么干活不把东西干坏：铁律、目录、测试、边界 |
| 2 | 本页 | 该读哪些、不该读哪些、什么是稳定的 |
| 3 | `docs/SESSION-BRIEF.md`（内部资料，不随公开仓库提供） | 现在做到哪、停点、下一步发什么 |

查规矩/查主人原话：先看 [`STANDARDS.md`](STANDARDS.md)（真源清单 + 影响面速查 + 门禁）与
`DECISIONS.md`（内部资料，不随公开仓库提供）（原话台账 + 修订链）；改行为/改参数前按 STANDARDS §3 走。

然后按需读 `ROUNDS.md`（内部资料，不随公开仓库提供）（轮次台账，仓库只留最近三代）。
**会变的数字只看 `PROJECT-STATE.md`（内部资料，不随公开仓库提供）**（版本、门禁条数、桥接行数、提示词段数、工具代际、限制条数、tag、镜像状态）；
别的文档只引用它，不各写一套。写台账/改标准前看 `DECISIONS.md`（内部资料，不随公开仓库提供） 与 [`STANDARDS.md`](STANDARDS.md)。
**当前阶段**：P77「发布准备与体验收口」已交付**本地候选**（版本见 PROJECT-STATE.md）（六页、同类保护含微信、工具真工具面、B站 名单、状态真值表、三平台统一、手机状态页、星汐鲸 LOGO、ta 文案、Apache-2.0/致谢、安装更新引擎）；**未打 tag、未发布**，等主人验收（`../_work/P77/ACCEPTANCE.md`）。发布流程见 `../_work/P77/RELEASE-RUNBOOK.md` 与 `docs/RELEASE.md`。上一轮 P76 已收口（本地 tag `v1.31.0`）；P74 角色运行层与更早结论见 `ROUNDS.md`（内部资料，不随公开仓库提供）。

## 2. 按任务选读

| 你要做什么 | 再读这些 | 不必读 |
| --- | --- | --- |
| 改前端 / 界面 | [`UI-GEN3-DESIGN.md`](UI-GEN3-DESIGN.md)、[`UI-TEXT-RULES.md`](UI-TEXT-RULES.md)、[`FILE-MAP.md`](FILE-MAP.md) 的插件段 | 架构全文、发布流程 |
| 改手机端 / 配对 / 手机网关 | [`MOBILE.md`](MOBILE.md)、[`MOBILE-PROTOCOL.md`](MOBILE-PROTOCOL.md)、[`ANDROID-APP.md`](ANDROID-APP.md)、`src/mobile/*`、`lib/mobile-*.js`、`mobile/*`；**手机端 = ta 的房间（第二窗口），只允许主人的设备 + 角色接入**；出门连接已实现（默认关；电脑端开关 R15、真机 R18）；安卓壳与指纹锁已实现（真机 R18）；P59 加资料页/加密缓存/群聊，均「代码级通过、真机待验」（`_work/P59/PHONE-CHECK.md`） | 旧计划、完整 CHANGELOG |
| 改手机缓存 / 离线 / 群聊 / 多 QQ 通道 | [`MOBILE.md`](MOBILE.md) §2.6–§2.9 + §5 限制、[`MOBILE-PROTOCOL.md`](MOBILE-PROTOCOL.md) §0/§8/§12.1、[`ARCHITECTURE.md`](ARCHITECTURE.md) §3.2.1–§3.2.4、`src/mobile/{cache-crypto,groups}.js`、`mobile/{db,group,sync-plan,rooms,profile}.js`、`src/qq-channels.js`、`src/qq-key.js`、`src/bridge/{channels,channel-migration,tool-channel}.js`、`lib/mobile-groups.js` | 提示词全文、发布流程 |
| 改工具名 / 工具面 / 新工具 | [`TOOL-NAMING.md`](TOOL-NAMING.md)、`src/tool-scope.js`、[`FILE-MAP.md`](FILE-MAP.md) 的插件段 | 旧计划、提示词全文 |
| 改用量/额度/成本、想知道现在有什么 | [`CAPABILITY-MAP.md`](CAPABILITY-MAP.md)、[`TOKEN-KEYS.md`](TOKEN-KEYS.md)、`src/token-budget.js`、`src-ui/14-token.js`、`home_token` | 旧计划、提示词全文 |
| 改角色运行机制/架构图 | [`ROLE-RUNTIME.md`](ROLE-RUNTIME.md) §11/§14、[`ROLE-RUNTIME-RELATIONS.md`](ROLE-RUNTIME-RELATIONS.md)、[`architecture/P74-role-runtime.mmd`](architecture/P74-role-runtime.mmd)（SVG/PNG 同目录）；改注册表后 `node scripts/gen-role-architecture.mjs` + `test-role-architecture-delivery.mjs` | 旧计划、CHANGELOG |
| 改 QQ 发送 / 交付（图片、文件、网图） | 工作区 `_work/plans/P41-PLAN.md`、`src/owner-delivery*.js`、[`ARCHITECTURE.md`](ARCHITECTURE.md)、[`SUBSYSTEMS.md`](SUBSYSTEMS.md) | 界面 IA 全文、旧计划 |
| 改桥接 / QQ / B站 | [`ARCHITECTURE.md`](ARCHITECTURE.md)、[`SUBSYSTEMS.md`](SUBSYSTEMS.md)、[`FILE-MAP.md`](FILE-MAP.md) 的桥接段 | 界面 IA、提示词全文 |
| 改微信 / 微信小助手 / 微信页 | [`WECHAT.md`](WECHAT.md)、[`WECHAT-PROTOCOL.md`](WECHAT-PROTOCOL.md)、[`SUBSYSTEMS.md`](SUBSYSTEMS.md)、[`FOUR-SUBSYSTEM-SESSIONS.md`](FOUR-SUBSYSTEM-SESSIONS.md) §1.6/§2.7、`src/wechat/*`、`src/bridge/wechat/*`、`wechat-helper/*`、`_work/P73/CONTRACT.md`；**真机未验前不称通过** | 旧计划、完整 CHANGELOG |
| 改提示词 / 记忆 / 角色 | [`CHARACTER-HOME.md`](CHARACTER-HOME.md)、[`PROMPT-SPEC.md`](PROMPT-SPEC.md)、[`PROMPT-TYPES.md`](PROMPT-TYPES.md)、P44 case | 发布流程 |
| 排障 | `SESSION-BRIEF.md`（内部资料，不随公开仓库提供） 的“已知未验”、`docs/cases/`（内部资料，不随公开仓库提供） 搜同类现象 | 旧计划 |
| 开发会话自己省上下文 | `DEV-SPEED.md`（内部资料，不随公开仓库提供） §9 | 发布流程、长日志全文 |
| 装 / 搬 / 备份 | [`DATA-HOME.md`](DATA-HOME.md)、[`DATA-BOUNDARY.md`](DATA-BOUNDARY.md) | 提示词细节 |
| 发布 | [`RELEASE.md`](RELEASE.md)、[`VERSIONS.md`](VERSIONS.md)、`ACCEPTANCE.md`（内部资料，不随公开仓库提供） | 一次性排障记录 |
| 弄清“这东西是哪来的” | [`PROJECT-BOUNDARIES.md`](PROJECT-BOUNDARIES.md) | 旧接口细节 |
| 升级 DSH/SnowLuma/桌宠，或判断“这版能不能配那版” | [`COMPATIBILITY.md`](COMPATIBILITY.md) | 旧计划、发布步骤 |

## 3. 稳定 vs 每轮变（缓存友好）

- **稳定层**：`AGENTS.md`、本页、`STANDARDS.md`、`PROJECT-BOUNDARIES.md`、`FILE-MAP.md`、`ARCHITECTURE.md`、`TOOL-NAMING.md`。改一次要谨慎，改完同步门禁；**不写会变的数字**（版本/门禁数/行数→引用 `PROJECT-STATE.md`）。
- **每轮变**：`SESSION-BRIEF.md`、`ROUNDS.md`、当前计划、`PROJECT-STATE.md`。只写“现在”。
- **历史层**：`docs/archive/`（说明见 `archive/README.md`（内部资料，不随公开仓库提供））、`CHANGELOG.md`、工作区 `_work/`；只作追溯，不参与当前事实。
- **按需读**：`GENZAI-SETTINGS.md`（32KB，设定全集）、`FOUR-SUBSYSTEM-SESSIONS.md`（会话细节）。
- 新会话不要一上来把 `docs/` 全读一遍；按上表取，读完就停。

## 4. 别读 / 只作追溯

- `../_work/`（项目外工作区）：临时区、回收站、历史证据、计划；不属于项目本体，不随包发布。
- 项目内 `_work/`：**工作子系统的工作区**（`allowedRoots` 默认 `_work`），不放开发证据/计划/截图。
- `../_work/ARCHIVED-P75-S8.md`：旧文档、旧计划、0.x CHANGELOG（原 `archive-2026-11-25/28`，P75-S8 冷存 E 盘）的映射；只在追溯时看。
- `docs/cases/`：按现象搜，不要通读；一条 case 只记“现象 + 修法 + 验证”。
- `docs/archive/`：已作废的段落与旧版本结论；每条开头写「已作废 → 看 X」。
- 历史计划（P35 起）：已移出仓库，见 `../_work/plans/`；不要把它们当现状。
- `CHANGELOG.md`：只看 1.0.x 发布记录；0.x 历史在归档文件里。

## 5. 历史在哪

| 内容 | 位置 |
| --- | --- |
| 旧文档/旧计划（P27 及更早） | `../_work/ARCHIVED-P75-S8.md`（冷档 E 盘） |
| P28–P34 计划、0.x CHANGELOG、许可证据、旧分支 bundle | `../_work/ARCHIVED-P75-S8.md`（冷档 E 盘） |
| 历史计划（P35 起） | `../_work/plans/` |
| 逐轮结果（最近两代在仓库） | `ROUNDS.md`；P36–P59 在 `../_work/ROUNDS-ARCHIVE.md` |
| 旧的验收/版本结论 | `docs/archive/`（ACCEPTANCE-history / VERSIONS-history） |
| 版本变更 | `CHANGELOG.md`（1.0.x） |

## 6. 维护

- 新增“先读”文档：只加进 §1/§2，不堆在首页。
- 文档过期：归档到 `docs/archive/`（仓库内追溯）或 `../_work/archive-<日期>/`，原地留一行指针；`test-doc-links` 兜底。
- 本页每轮最多改一行；不要把它写成第二个 SESSION-BRIEF。
