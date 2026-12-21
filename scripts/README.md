# scripts/ —— 当前桥接的工具链（不是旧控制台）

> 2026-11-08 整理说明：这里曾被误认为「旧版 QQ 控制台」。实际不是：
> 旧控制台是 `public/console.html`，已退役归档；`scripts/` 是当前 `src/bridge.js`
> 和 `plugins/dsh-genzai-sim-agi/` 仍在调用的测试、安装、发布脚本。
>
> **测试域规矩（P60-R15）**：新测试一律 `test-<域>-<行为>.mjs`（域 = `bridge` / `qq` / `bili` /
> `ui` / `docs` / `work` / `mobile` / …，见 [`docs/README.md`](../docs/README.md) §7）。
> 历史上按计划轮次命名的 `test-p<n>-*.mjs` 用
> `node scripts/archive-plan-tests.mjs`（默认 dry-run）归档到 `scripts/legacy/plan-<n>/`。
> 每个 `scripts/*.mjs` 必须要么被代码/文档引用、要么出现在本页表格里、要么在 `legacy/`——
> 第四种状态由 `scripts/test-script-index.mjs` 拦下。
> **legacy 定位（P75-S8 / D5-C4）**：`scripts/legacy/` 是 P55 旧链与历次归档的**离线历史区**——
> 不进运行时脚本清单、不被 `src/` 或运行时 import、不进全量 `test-audit` 门禁；
> `test-script-index.mjs` 按「被引用 / 本页索引 / legacy」三态归类每个顶层 `.mjs`。

## 分类

| 前缀 / 文件 | 用途 | 是否门禁 |
| --- | --- | --- |
| `test-*.mjs` | 离线回归（不连真 QQ、不用生产凭据） | `test-audit.mjs` 清单里的跑在 `npm run test:audit` |
| `test-audit.mjs` | 默认门禁总入口 | ✅ |
| `test-decisions-ledger.mjs` | 决策台账门禁：id/字段/状态/修订合法，原话 sha256 不可改 | ✅ |
| `test-standards-links.mjs` | 标准总册门禁：≤20KB、十章齐全、真源/影响面路径存在 | ✅ |
| `test-doc-size.mjs` | 文档限长：`SESSION-BRIEF`/`CONTEXT-MAP` ≤8KB、`AGENTS` ≤12KB、`STANDARDS` ≤20KB | ✅ |
| `test-doc-single-truth.mjs` | 稳定层文档不写会变的数字（版本/门禁数/行数 → 引用 `PROJECT-STATE.md`） | ✅ |
| `test-capability-map.mjs` | 能力地图覆盖门禁：PAGES/home_* 逐个登记、qq_*/paint 组、每域真源路径、禁占位符 | ✅ |
| `test-project-state.mjs` | 状态页：存在 + 有「更新于」+ 字段非空 + `gen-project-state --check` 一致 | ✅ |
| `gen-test-manifest.mjs` | 扫描 `scripts/**/test-*.mjs` 与插件测试，生成 `scripts/tests.manifest.json`（域/标签/isolated/fast/断言数）；`--check` 只校验 | 生成器（加测试/改规则后跑） |
| `test-gate-manifest.mjs` | 清单基建门禁：manifest 与扫描逐字节一致、域非空、isolated 有理由、excluded 不丢 | ✅ |
| `test-assert-baseline.mjs` | 断言基线门禁：断言总数与逐文件断言数只增不减（`asserts.baseline.json`）；`--write` 只升不降地写回 | ✅ |
| `test-ui-tokens.mjs` | 前端 token 卫生：写死 hex/rgba/px 不高于基线、新块只用 `--qbw-*`、token 无死值（正负夹具） | ✅ |
| `test-ui-symmetry.mjs` | 本轮能力页对称门禁：静态 + 1440/1100 真实渲染（同排等高/等宽/间距/页边距/页签/顶栏 57/0 溢出） | ✅（无宿主时渲染 SKIP） |
| `test-p79-visible-copy.mjs` | 可见文案门禁（P79-S7）：工单号 / `home_*` 工具名 / `mcp__` 全名 / `inner-state`/`reserved2`/`FEATURE_DISABLED` / `$GENZAI_*` 环境变量；只扫「像文案」的字符串，逐条豁免 + 逐文件基线（正负夹具） | ✅ |
| `test-p79-inline-style.mjs` | `src-ui/*.js` 内联样式 px 门禁（P79-S7）：间距/字号/圆角/边框必须 `--qbw-*`、其它 <20px 归 token、宽度常量保留（正负夹具） | ✅ |
| `test-no-unused-imports.mjs` | 未用导入门禁（P79-S7，D6 启发式）：`src/` + 插件 `lib`/`tools` 里 import 了没人用的绑定；符号级豁免 + 已知残留基线（正负夹具） | ✅ |
| `measure-gate-timings.mjs` | 实测门禁耗时（全量 8 路 / 快层），写 `scripts/gate-timings.json` 供状态页读取 | 换机器/大改门禁后手工跑 |
| `test-audit.mjs` | 门禁总入口（清单来自 manifest）：`--fast` / `--area` / `--changed` / `--concurrency` / `--timeout` | 开发时跑 |
| `gen-project-state.mjs` | 从代码/门禁实测生成 `docs/PROJECT-STATE.md`；`--check` 只校验（不一致退出 1） | 生成器（收口/改数字时跑） |
| `gen-config-example.mjs` | 从 `src/config-defaults.js` + `scripts/config-example.template.json` 生成 `config.example.json`；`--check` 只校验（不一致退出 1） | 生成器（改默认值后跑） |
| `gen-capabilities.mjs` | 从 `src/capabilities/catalog.js` 生成 `plugins/dsh-genzai-sim-agi/src-ui/05b-capabilities.js`；`--check` 只校验（build-client 拼接前自动跑） | 生成器（改能力目录后跑） |
| `test-config-defaults-sync.mjs` | 默认值同步门禁：示例值 == 代码默认值、键集一致、`_comment` 不参与比较、`gen-config-example --check` 绿 | ✅ |
| `setup-dsh.mjs` | 把 preset / MCP / 插件注册进 DSH profile | 安装时跑 |
| `detect-profile.mjs` | 找当前 DSH profile | `setup-dsh` / 安装器调用 |
| `release-manifest.mjs` | 从 git HEAD 生成发布清单 | 发布时跑（需要 git） |
| `publish-*.mjs` / `version.mjs` / `apply-update.mjs` | 发布与更新链路 | 发布时跑 |
| `probe-auth.mjs` | 活 DSH 探针共用的离线鉴权/RPC 助手（被 `clean-dead-workspaces.mjs` 与 legacy 探针 import，不是独立入口，不单独运行） | 被引用（助手） |
| `ollama-check.mjs` | 只读检查本机 Ollama（版本/模型/显存/路径） | 手工 |
| `patch-snowluma-sdk.mjs` | `postinstall` 修 SDK 的 ESM bug | `npm install` 自动跑 |
| `archive-plan-tests.mjs` | 把 `test-p<n>-*.mjs` 归档到 `scripts/legacy/plan-<n>/`（默认 dry-run；`--apply` 才 `git mv`） | 手工/工程债 |
| `migrate-text-dsh.mjs` | P76-S3 旧文字配置 → DSH 文字分配维护窗口迁移（默认只预演；`--apply` 先备份旧配置/preferences 且幂等；`--rollback` 恢复；不改旧配置/旧数据） | `node scripts/migrate-text-dsh.mjs [--apply|--rollback] --data-home <数据根> [--legacy-config <旧 config.json>]`（只在主人同意窗口运行） |
| `test-paint-local-adapter.mjs` | P76-S6 R17 本地 ComfyUI/画画适配器离线契约（fake gateway + fake gpuLease + 真实单队列 paint 服务：健康三态、image/video、MediaRef、取消/运行中不可中断、并发租约、守卫、paint-center；零真实生成） | ✅ gate |
| `test-paint-dsh-adapters.mjs` | P76-S6 R18/R19 DSH MiniMax H3 视频桥接适配器离线契约（fake `ctx.tools.execute` + 临时数据根：价目上界、付费闸零调用、i2v/flf2v/s2v 映射、不可取消、按 output_seconds 结算、并发不超扣、超时/失败保守结算；零真实 DSH/付费） | ✅ gate |
| `test-capability-cards.mjs` | P76-S9 R27 能力卡生成器 + 主循环提示注入 + 静态场景路由指引离线测试（8 能力真实状态、未配置/付费未启用/未注册来源不泄漏、长度上限 ≤1200/硬上限 1600、list 同源 card、每日首次/换日带卡而普通 tick 不常驻、不写死供应商/价格） | ✅ gate（快层） |
| `test-s9-scenarios.mjs` | P76-S9 R28 跨能力端到端与权限/额度/隔离回归（临时根 + ffmpeg 合成 2s 视频 + 假适配器：观影→听音转写/分离→文字整理；出图/出片付费闸/并发/不可取消/失败结算；说话本地/云端/取消、sing/song 未配置；桌宠付费动作与技巧脱敏；睡眠/自选/意图/来源/工具面/参数注入/跨会话/跨角色隔离） | ✅ gate（离线，需本机 ffmpeg） |
| `git-mirror.mjs` | 本地裸仓库镜像到 `<本机路径>`（默认 `--check` 只读比对；`--apply` 才 clone/update） | 收口时跑（R17） |
| `backfill-tags.mjs` | 按 `package.json` 版本历史补本地 annotated tag（逐提交比对 version；默认 dry-run，`--apply` 才打；不 push、不加远端） | 手工/发布演练（R19） |

## C 类：手工运维脚本索引（P60-R15）

> 这些脚本不进 `test-audit` 门禁，也不被代码自动调用；留着是因为主人偶尔要手工跑。
> 用之前先看「危险」列。C 类以外的 `.mjs` 要么被代码/文档引用、要么在 `test-audit` 里、
> 要么在 `scripts/legacy/`；`scripts/test-script-index.mjs` 会拦第四种状态。

| 脚本 | 干什么 | 怎么用 | 危险 |
| --- | --- | --- | --- |
| `voice-activate.mjs` | 打开「文字直接发语音」链路：只改 `config.json`（幂等、改前备份），不重启进程 | `node scripts/voice-activate.mjs [--dry-run] [--base-url http://127.0.0.1:8765]` | 中：写配置；重启桥接 + DSH 后才生效 |
| `voice-e2e.mjs` | voxd（HTTP）→ 本地 wav → 发送前检查的端到端体检；voxd 没起打印 SKIP 正常退出 | `node scripts/voice-e2e.mjs [--base-url …] [--voice huayan] [--rounds 3]` | 低：不发 QQ，只合成到临时目录 |
| `voice-live-check.mjs` | 重启后一次性体检「AI 说一句」链路（操作者 dryRun：合成→探测→返回时长，不发） | `node scripts/voice-live-check.mjs` | 低：只读 + 本地合成；需桥接已重启 |
| `voice-send-test.mjs` | 真发一条语音到白名单会话，验证 QQ 语音到底通不通 | `node scripts/voice-send-test.mjs --key group:123456 [--text "…"] [--yes]`（不带 `--yes` 只预演） | **高：真发 QQ**；目标必须在 `config.allow` 里 |
| `publish-via-api.mjs` | 用 GitHub REST（Git Data API）把本地 HEAD 发布到远端 main（不走 `git push`） | `GH_TOKEN=… node scripts/publish-via-api.mjs <owner/repo> <本地仓库目录> [--tag vX]` | **高：对外发布**；会写远端仓库 |
| `tag-stickers.mjs` | 给「已收藏」表情补编号/情绪/内容（只写语义四字段，先备份 `state/stickers.json`） | `node scripts/tag-stickers.mjs [--apply]`（默认 dry-run） | 中：`--apply` 写表情库；需先停桥接 |
| `clean-dead-workspaces.mjs` | 清掉 DSH 里指向「已删目录」的工作区与会话映射（先备份、先 archive） | `node scripts/clean-dead-workspaces.mjs [--apply] [--except <id>] [--only <id>]`（默认 dry-run） | 中：`--apply` 删 DSH 工作区；会话先备份 |
| `audit-test-brittleness.mjs` | 只读报告：测试脆化度（读源码的 `.includes()` 统计，B2/B3 用它量降幅） | `node scripts/audit-test-brittleness.mjs [--json]` | 低：只读 |
| `prompt-types-report.mjs` | 从提示词注册表 + `TYPE_SPECS` 生成「提示词类型表」Markdown | `node scripts/prompt-types-report.mjs [--write]`（默认 stdout，`--write` 写 `docs/PROMPT-TYPES.md`） | 低：只读注册表；`--write` 改文档 |
| `p59-group-shot.mjs` | P59 电脑端「群视图 + 群管理」截图（本机 Edge headless；插件 API 回夹具） | `node scripts/p59-group-shot.mjs [--out <dir>] [--url http://127.0.0.1:9139]` | 低：只读连本机 DSH，写截图目录 |
| `p59-r20-memory-shot.mjs` | P59 记忆页四层截图 + 瞬时卡真实数字证据（同上，夹具） | `node scripts/p59-r20-memory-shot.mjs [--out <dir>] [--url …]` | 低：只读连本机 DSH，写截图目录 |
| `billing-report.mjs` | 生成角色/会话账单 Markdown（读账本；P13 起的报表工具） | `node scripts/billing-report.mjs [--out <dir>] [--ledger <file>]` | 低：只读账本，写报表目录 |

## 常用命令

```powershell
node scripts/test-audit.mjs                  # 默认离线回归（串行，保持旧观感）
node scripts/test-audit.mjs --fast --concurrency auto --quiet   # 快层（≤2 分钟）
node scripts/test-audit.mjs --changed --quiet                    # 按 git 改动挑域
node scripts/test-audit.mjs --area docs --quiet                  # 定向（≤5 分钟）
node scripts/gen-test-manifest.mjs           # 加/删测试后重生成清单
node scripts/setup-dsh.mjs desktop            # 注册到 desktop profile
node scripts/check-onebot-status.mjs          # 只读查 SnowLuma 连通性
node scripts/test-script-index.mjs            # 脚本清单门禁（引用/索引/legacy 三选一）
node dist/installer/install.mjs --check       # 安装环境自检
```

## 已移走的旧脚本

以下文件已归档到 `_work/legacy-2026-11-08/console/scripts/`，不再属于当前门禁：

- `test-console.mjs`（会向真实 QQ 发测试消息）
- `test-console-static.mjs`
- `test-console-ui.mjs` + `console-ui-fixture.mjs` + `console-ui-*.json` + `fixtures/`

如果以后要恢复旧控制台回归，先把它们复制回来，再登记进 `test-audit.mjs`。

## 历史归档（`scripts/legacy/`）

- P55-R10c 移出的旧迁移链（`prompt-legacy-*` / 旧迁移 helper / 旧迁移测试）；
- P60-R15 起 A 类一次性迁移/校验脚本（`migrate-*` / `backfill-bili-short-bv` / `verify-p52-r15` /
  `verify-agent-presets-017`）；
- `archive-plan-tests.mjs --apply` 归档的 `test-p<n>-*.mjs`（进 `legacy/plan-<n>/`）；
- P69-R18 归档的无引用/手工入口脚本 9 个：`check-session-integrity`、`cleanup-stale-commands`、
  `diagnose-acl`、`release-manifest-workspace`、`verify-persona-config`、`probe-020-protocol`、
  `probe-020-settings`、`probe-events`、`probe-snowluma-heartbeat`（包内 npm script 路径已同步；
  相对 import 已按两层目录调整）。
- P75-S8（R21 / D4-Q5）再归档 2 个需要活 DSH/SnowLuma 的探针入口：`probe-tools.mjs`、
  `probe-bili-card-formats.mjs`（后者 `--go` 会给主人 QQ 真发 4 条私聊，归档后**不要运行**；只 `probe:tools`
  的 npm script 路径同步改为 `scripts/legacy/probe-tools.mjs`）。`probe-auth.mjs` 因被 C 类
  `clean-dead-workspaces.mjs` 与 legacy 探针 import，保留在 `scripts/` 顶层作共享助手（不是遗留入口）。

legacy 下的脚本**不进门禁、不保证还能直接跑**（相对路径已按 `scripts/legacy/` 调整过；要跑先读头部用法）。
