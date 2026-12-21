# 数据目录卫生（DATA-HYGIENE）

> 用途：`data/` 的**卫生 README**（D5-C3 / P75-S8）。说明哪些是用户数据、哪些是可再生缓存、哪些是备份/日志，以及「能清 / 不能清 / 找谁确认」。
> 位置与搬家见 [`DATA-HOME.md`](DATA-HOME.md)；发布边界见 [`DATA-BOUNDARY.md`](DATA-BOUNDARY.md)；实际目录登记来自 [`src/data-inventory.js`](../src/data-inventory.js)。
> `data/` 被 `.gitignore` 忽略、不进 git/发布包，所以这份 README 放在 `docs/`，不在 `data/` 里。

## 1. 四条底线

1. **`data/` 绝不能整删**：角色卡、记忆、聊天映射、附件、密钥/凭据、在用配置都在这里；删一个目录前先确认它不是用户数据。
2. **可再生缓存才可清**：清缓存前核实「代码里真的能重建」；有疑点就留档（复制到非 D 盘并校验）而不是直接删。
3. **正在写的文件不动**：日志/telemetry/临时目录在被进程写入时（桌宠、桥接、DSH、微信小助手）不删除、不截断；只处理已确认停写的旧档（如 `.1` 轮转档）。
4. **密钥类只统计大小、不读内容、不进报告**：`data/config.json`、`data/bridge.json`、`data/wechat/` 下的令牌/凭据、`data/mobile/server-keys.json`、`data/mobile/app/keystore*` 等永不进日志/回复/发布包。

## 2. 目录分类

| 类别 | 路径（`data/` 下） | 能不能清 | 说明 |
| --- | --- | --- | --- |
| **用户数据（永久保留）** | `characters/`（含 `snapshots/` 自动快照、记忆、角色卡、内部状态）、`memory/`、`backups/`、`paint/`（作品库/jobs/usage）、`video/`、`music/`、`shots/`、`wechat/`（受控媒体、audit、outbox、voice-transcripts 等） | ❌ 不删 | 角色/记忆/聊天/作品；`backups/` 与 `snapshots/` 的保留份数需主人确认后再按脚本口径处理 |
| **用户数据（设备/密钥）** | `mobile/`（`server-keys.json`、`devices.json`、`uploads/`、`outbox/`、`app/` 的 APK/签名 keystore 与口令） | ❌ 不删 | 删 `data/mobile/` 等于重置配对；删 `app/` 等于丢安卓更新签名钥匙 |
| **在用配置** | `config.json`、`bridge.json`、`bili.config.json`、`*.bak-r10fix-*` 等 | ❌ 不删/不改 | 含本机凭据或密文；备份是否清理需关桥接并另行隔离备份后决定 |
| **运行依赖（可重装但不属于缓存）** | `runtime/electron-v45.0.0/`、`bili/bin/ffmpeg.exe`、`pet/packs/`、`pet/skins/`、`pet/models/`、`pet/whale/` | ❌ 运行中不删 | Electron 正在跑、桌宠正在用 packs；重装要停进程且影响功能，不为了腾空间动 |
| **备份/快照** | `backups/`（写前备份、角色快照、迁移备份、`backups/life/`）、`characters/<id>/snapshots/` | ⚠️ 保留 | 恢复记忆回档依赖；`node scripts/prune-data-backups.mjs` 只按标签每类留最近 10 份，默认 dry-run，目录/`P*`/`manual-`/`keep-` 不自动删 |
| **显式回收站** | `trash/` | ✅ 确认后可清 | 进回收站的是已弃用素材；清空前建议先留档；P75-S8 已把内容归档冷存后清空（目录保留） |
| **可再生缓存** | `cache/mobile-vision/`（看图预览缩图，`src/mcp-snowluma-safe.js` 注释「只放缩图，可随时删」）；`state/voice-tts/*.wav`（内容寻址 TTS 缓存，`src/voice-tts.js` 的 `pruneCache` 按 400 个 / 150MB 轮转）；`pet/tmp/*`（`pet-app/src/desktop.js` 的 Add-Type 临时编译物，仅清过期文件） | ✅ 可清（先核实不在用） | P75-S8 已把当时的缩图、4 个旧 wav、过期 `pet/tmp` 文件留档后移出；目录保留，用时自动重建 |
| **可重建 GPU/渲染缓存** | `pet/profile/` 下的 GPU shader 等缓存子目录 | ⚠️ 停进程后评估 | 桌宠运行时占用；P75-S8 未动，留到维护窗口（关闭桌宠后）再评估 |
| **当前日志/telemetry（在用）** | `plugin.log`、`context-telemetry-plugin.jsonl`、`state/bridge.log`、`state/tool-calls.jsonl`、`state/qq-activity.log`、`audit.jsonl`、`gate-events.jsonl`、`wechat/logs/helper.log`、`pet/logs/pet.log` 等 | ❌ 在写时不删/不截断 | 即使旧也不要强删正在写入的文件 |
| **旧轮转档（可清）** | `*.jsonl.1`、`*.log.1`（如 `context-telemetry-plugin.jsonl.1`、`plugin.log.1`、`state/tool-calls.jsonl.1`、`state/bridge.log.1`） | ✅ 确认旧后可清 | 由各日志轮转逻辑 rename 而来；当前文件保留。P75-S8 已把这 4 个 `.1` 留档后移出 |
| **只观察 telemetry（可清，需确认停写）** | `state/context-telemetry-bridge.jsonl` | ✅ 停写后可清 | `src/context-telemetry.js` 注明只观察、不改行为；P75-S8 时已 10 天无写入，留档后移出；若桥接再写会自建新文件 |
| **知识/模型资产（不是垃圾）** | `speech-to-text` 等外部目录（不在 `data/`） | ❌ 不归类为缓存 | 模型/缓存由专门文档管理，不按本表清理 |

## 3. 清理操作规程（每次要腾空间时照做）

1. **先量**：`Get-PSDrive D`（或 PowerShell 等价）记录可用字节；按路径统计文件数/字节（只统计，不读密钥内容）。
2. **核实引用**：代码注释/生成器/轮转逻辑/占用进程至少有一项证据；`data/` 之外的大目录同样按「可再生 / 需留档 / 不可再生」分类。
3. **先留档**：要移出 D 盘的内容整目录复制到非 D 盘（例如非系统盘上的 `genzai-backup/P75/<日期>/`），逐文件 SHA-256 与源比对、写 manifest（路径/字节/哈希/恢复方法）。
4. **再移出**：只在校验通过后移除源；不跟随 junction/符号链接；不触碰正在写入的文件；白名单断言路径。
5. **记账**：前后可用空间、释放量、留档位置、回退方法写进 `_work/P75/s8/`（或对应轮次）证据；本 README 的「P75-S8 判定」同步。

## 4. P75-S8 判定速查（2026-12-19）

| 项 | 判定 | 结果 |
| --- | --- | --- |
| `cache/mobile-vision/`（7 张缩图） | 可再生缓存 | 留档后移出（`data/cache` 空了自动移除） |
| `trash/` 内容（6 张弃图） | 显式回收站 | 留档后清空内容，保留 `data/trash/` |
| `pet/tmp/` 过期文件（499 个 Add-Type 临时物） | 临时目录 | 留档后清空内容，保留 `data/pet/tmp/` |
| `state/voice-tts/` 旧 wav ×4 | 内容寻址缓存 | 留档后移出，保留目录 |
| `context-telemetry-plugin.jsonl.1`、`plugin.log.1`、`state/tool-calls.jsonl.1`、`state/bridge.log.1` | 旧轮转档 | 留档后移出；当前同名文件全部保留 |
| `state/context-telemetry-bridge.jsonl` | 只观察 telemetry、已停写 | 留档后移出 |
| `characters/char-mw0l2w0q/snapshots/`（1,418 文件 / 21.45 MiB） | 记忆自动快照 | **保留**；旧份数与回档依赖待主人拍板 |
| `backups/`、`pet/packs/`、`pet/profile/`、`runtime/`、`bili/bin/`、`mobile/`、`shots/`、`video/`、`wechat/`、`characters/` | 用户数据/运行依赖/在用 | **全部保留未动** |
| `pet/logs/pet.log`、`wechat/logs/helper.log` 等当前日志 | 在用写入 | **保留**（虽被 D5 列为旧日志，实测仍在写） |

> 实测前后空间、留档位置、恢复方式：`_work/P75/s8/RESULT.md`、`_work/P75/s8/CLEANUP-MANIFEST.md`；D 盘以外的旧轮次工程冷档汇总：工作区 `_work/ARCHIVED-P75-S8.md`。
