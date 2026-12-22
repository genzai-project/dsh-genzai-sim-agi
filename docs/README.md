# GENZAI 文档索引

> 这里只放**当前**文档。计划/旧 case/旧交接在工作区 `../_work/`（项目外，不在仓库内；
> 计划在 `../_work/plans/`）；Git 历史仍可查。
> 新会话先读 [`AGENTS.md`](../AGENTS.md) → [`CONTEXT-MAP.md`](CONTEXT-MAP.md) → 本页。
> 分层规则见 [`STANDARDS.md`](STANDARDS.md) §6：**稳定规范不写会变的数字**，数字只进 `PROJECT-STATE.md`。

## 1. 三层索引

### 1.1 稳定规范（规矩/真源，改一次要谨慎）

| 文档 | 一句话 |
| --- | --- |
| [`../AGENTS.md`](../AGENTS.md) | 在本仓库干活的铁律：先读什么、怎么测、哪些不能删 |
| [`CONTEXT-MAP.md`](CONTEXT-MAP.md) | 一页纸：该读什么、别读什么、稳定 vs 每轮变 |
| `DECISIONS.md`（内部资料，不随公开仓库提供） | 主人原话 + 拍板台账：谁/何时/为什么/现在还作不作数 |
| [`STANDARDS.md`](STANDARDS.md) | 标准总册：术语、真源清单、修改流程、影响面速查、文档分层、测试域规矩 |
| [`CAPABILITY-MAP.md`](CAPABILITY-MAP.md) | 能力地图：现在有什么 / 在哪 / 怎么用 / 还缺什么；做新能力前先读 |
| `PROJECT-STATE.md`（内部资料，不随公开仓库提供） | **唯一写「会变的数字」的地方**：版本、门禁条数、桥接行数、段数、工具代际、限制条数、tag、镜像（由 `scripts/gen-project-state.mjs` 生成） |
| [`../README.md`](../README.md) | 项目是什么、怎么装、怎么用 |
| 设计与运行（§2）、项目边界（§3） | 架构/目录/安全/兼容/版本的规矩都在那两张表里 |

### 1.2 当前现状（每轮变，只写「现在」）

| 文档 | 一句话 |
| --- | --- |
| `SESSION-BRIEF.md`（内部资料，不随公开仓库提供） | 接手简报：现在在哪 / 下一步 / 已知未验与偏差 / 最近提交 / 指针 |
| `ROUNDS.md`（内部资料，不随公开仓库提供） | 轮次台账：P73（当前）、P71、P70 等，更早的见 §5 |
| [`../CHANGELOG.md`](../CHANGELOG.md) | 版本变更（1.0.x 起；0.x 在归档里） |

### 1.3 历史（只作追溯，不参与「当前事实」）

历史台账与旧段落的位置统一在 §5；`docs/archive/` 说明见 `archive/README.md`（内部资料，不随公开仓库提供）。

## 2. 当前设计与运行

| 文档 | 一句话 |
| --- | --- |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | 进程拓扑、消息链路、数据模型、风险（§3.3 P74 现行架构 + 旧口径取代指针） |
| [`ROLE-RUNTIME-RELATIONS.md`](ROLE-RUNTIME-RELATIONS.md) | P74 角色运行层关系表：事件/记忆/工具/提示词/页面/状态 + 横切铁律→守门代码→测试（生成物；`node scripts/gen-role-architecture.mjs`） |
| [`ROLE-RUNTIME.md`](ROLE-RUNTIME.md) | **P74 已收口（版本见 PROJECT-STATE；仅本地 tag、不 push/不发布）**：注册表驱动角色运行层契约（生命总闸/节律/统一聊天/群策略/记忆围栏/按日提示词/工具面/页面）；§11 架构交付与自动检查、§14 S8–S10 |
| [`architecture/P74-role-runtime.mmd`](architecture/P74-role-runtime.mmd) | P74 注册表驱动架构图（Mermaid 源；同目录 `.svg`/`.png`；生成物；门禁 `test-role-architecture-delivery.mjs`） |
| [`FILE-MAP.md`](FILE-MAP.md) | 每个目录/文件干什么、哪些能删 |
| [`TOOL-NAMING.md`](TOOL-NAMING.md) | 工具名怎么起：三种前缀、三个服务、新工具三步、旧名迁移表 |
| [`TOOL-SURFACE.md`](TOOL-SURFACE.md) | 工具面：哪个 profile 拿哪套、在哪一层挡、改名单的顺序（含 `game` profile 与 `mcp__game__*`） |
| [`UI-GEN3-DESIGN.md`](UI-GEN3-DESIGN.md) | 侧栏控制台布局、组件、页面 IA、视觉基线 |
| [`UI-TEXT-RULES.md`](UI-TEXT-RULES.md) | 小字/问号规矩：状态常显、解释进问号 |
| [`DATA-HOME.md`](DATA-HOME.md) | 数据只在 `data/`；搬家/备份/传送门 |
| [`DATA-HYGIENE.md`](DATA-HYGIENE.md) | `data/` 卫生 README：用户数据 / 可再生缓存 / 备份 / 日志 / 清理规程与 P75-S8 判定（D5-C3） |
| [`DATA-BOUNDARY.md`](DATA-BOUNDARY.md) | 哪些数据进/不进发布包 |
| [`SUBSYSTEMS.md`](SUBSYSTEMS.md) | 七子系统开关、身份/权限、命令表、队列、工具守卫、加下一个系统的步骤 |
| [`WECHAT.md`](WECHAT.md) | 微信（子系统之一，第 6 项）用户指南：ta 的小号/风险/环境/配置与启动/三名单/群聊/发送/媒体/语音/朋友圈/页面/错误码/已知限制/回滚（真机待验收） |
| [`WECHAT-PROTOCOL.md`](WECHAT-PROTOCOL.md) | 微信小助手 ↔ 桥接 JSON 协议（v1）、错误码清单、S3/S4/S6 实现补充 |
| [`CHARACTER-HOME.md`](CHARACTER-HOME.md) | 角色卡/内心活动/技巧/记忆的数据、注入与工具 |
| [`FOUR-SUBSYSTEM-SESSIONS.md`](FOUR-SUBSYSTEM-SESSIONS.md) | 七子系统会话地图与提示词分层（文件名保留历史；画画见 §12、微信见 §1.6/§2.7、游戏见 `SUBSYSTEMS.md` §14） |
| [`PROMPT-SPEC.md`](PROMPT-SPEC.md) | 提示词规范：段/布局/变量/事件/迁移 |
| [`PROMPT-TYPES.md`](PROMPT-TYPES.md) | 提示词类型表与指针工具对照 |
| [`PROMPT-SLIMMING-GUIDE.md`](PROMPT-SLIMMING-GUIDE.md) | 提示词瘦身口径与检查方式 |
| [`GENZAI-SETTINGS.md`](GENZAI-SETTINGS.md) | 项目设定全集（32KB，按需读） |
| [`PET-MODULE.md`](PET-MODULE.md) | 桌宠（第三方模块）的安装/数据/边界 |
| `DEV-SPEED.md`（内部资料，不随公开仓库提供） | 开发提速：常用命令、分段测试、上下文省法 |
| [`PARAM-COVERAGE.md`](PARAM-COVERAGE.md) | 参数目录覆盖策略：哪些未收录键可补、哪些只留原始树 |
| [`MOBILE.md`](MOBILE.md) | 手机端（ta 的房间）：配对、协议、缓存、群聊、限制 |
| [`MOBILE-PROTOCOL.md`](MOBILE-PROTOCOL.md) | 手机端协议与信封细节 |
| [`ANDROID-APP.md`](ANDROID-APP.md) | 安卓壳：构建、签名、自更新 |

## 3. 项目边界

| 文档 | 一句话 |
| --- | --- |
| [`PROJECT-BOUNDARIES.md`](PROJECT-BOUNDARIES.md) | 前身/借鉴项目、运行依赖、外部模型、许可与旧路径 |
| [`ACKNOWLEDGEMENTS.md`](ACKNOWLEDGEMENTS.md) | P77-S11：面向用户的逐项致谢与依赖说明（第三方/参考项目/需自备/原创 LOGO 与文档/权利待确认 D-06） |
| [`THIRD-PARTY.md`](THIRD-PARTY.md) | P77-S11：第三方许可声明与边界（Apache-2.0 只覆盖本项目有权部分、保留的许可文件、SnowLuma 未核实、D-06 与 assets 排除） |
| [`COMPATIBILITY.md`](COMPATIBILITY.md) | 本项目各代 × 其他项目各代的兼容矩阵；升级/降级边界 |
| [`SECURITY.md`](SECURITY.md) | 安全页能证明什么、不能证明什么 |
| [`TOKEN-KEYS.md`](TOKEN-KEYS.md) | 每系统一把 key、DSH 路由写入/回滚 |
| [`VERSIONS.md`](VERSIONS.md) | 版本号规则、bump/tag/发布顺序（当前版本号看 `PROJECT-STATE.md`） |
| [`RELEASE.md`](RELEASE.md) | 发布的清理、清单、压平历史步骤 |
| `ACCEPTANCE.md`（内部资料，不随公开仓库提供） | 验收清单：自动门禁、重启检查、真机项 |

## 4. 统一叫法

统一用：**GENZAI / 开关 / 内心活动 / 角色卡 / 数据位置**；术语表与门禁 id 见
[`STANDARDS.md`](STANDARDS.md) §1，旧称对照见 [`PROJECT-BOUNDARIES.md`](PROJECT-BOUNDARIES.md) §5；
历史 case 与归档计划保留当时说法，不追溯。

## 5. 历史

- 旧文档/旧计划（P27 及更早）：原 `../_work/archive-2026-11-25/`，P75-S8 起冷存到 `E 盘冷档 genzai-backup/P75/2026-12-19\_work\archive-2026-11-25\`（位置/恢复见 `../_work/ARCHIVED-P75-S8.md`）。
- P28–P34 计划、0.x CHANGELOG、许可证据、旧分支 bundle：原 `../_work/archive-2026-11-28/`，P75-S8 起冷存到 `E 盘冷档 genzai-backup/P75/2026-12-19\_work\archive-2026-11-28\`（同上）。
- 历史计划（P35 起）：`../_work/plans/`（不随包，Git 历史可查）。
- 逐轮结果：仓库 `ROUNDS.md` 留最近几代（P73/P71/P70 等）；P36–P59 已移 `../_work/ROUNDS-ARCHIVE.md`。
- 旧的验收/版本结论：`docs/archive/`（说明 `archive/README.md`（内部资料，不随公开仓库提供））。
- 版本变更：[`../CHANGELOG.md`](../CHANGELOG.md)（只保留 1.0.x）。
- 新 case 写到 `cases/`（内部资料，不随公开仓库提供），并在 cases 索引登记；一次只记“现象 + 修法 + 验证”。

## 6. 常用命令

```powershell
# 前端（只改 src-ui/*.js，不要手改 lib/client.js）
node plugins/dsh-genzai-sim-agi/scripts/build-client.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-client-scope.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs

# 全量门禁
node scripts/test-audit.mjs
node scripts/test-audit.mjs --area docs --quiet

# 安装/自检
node dist/installer/install.mjs --check
node scripts/migrate-data-home.mjs --verify
node scripts/check-legacy-runtime.mjs
```

## 7. 测试与门禁口径（P60-R15 起）

- **命名**：新测试一律 `test-<域>-<行为>.mjs`（域 = `bridge` / `qq` / `bili` / `ui` / `docs` / `work` / `mobile` / …），不再用 `test-p<轮次>-*`；历史轮次命名的用 `node scripts/archive-plan-tests.mjs`（默认 dry-run）归档到 `scripts/legacy/plan-<n>/`，**不删**。
- **断言数只增不减、文件数单独记**（P61 14A）：当前条数/文件数只看 `PROJECT-STATE.md`；新增测试只能加断言，改名/拆分/合并不得让断言数下降，要降必须单独说明并留证据（合并要登记来源与断言数）。
- **flaky 白名单单列**：当前只有 `test-mcp-composite-tools.mjs`（Windows 回环时序抖动）；只对白名单重试一次，报告里标 `FLAKY`，其余失败一律算硬失败（名单在 `scripts/test-audit.mjs` 的 `RETRY_TESTS`）。
- **脚本身份**：`scripts/*.mjs` 要么被代码/文档引用、要么在 [`../scripts/README.md`](../scripts/README.md) 的索引表里、要么在 `scripts/legacy/`；三种之外由 `node scripts/test-script-index.mjs` 拦下。
