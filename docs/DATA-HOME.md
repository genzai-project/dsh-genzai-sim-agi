# 数据位置（DATA-HOME）

> 用途：一张纸说清「你的数据到底在哪、怎么搬、怎么回滚、卸载会不会删」。
> 唯一解析器：[`src/data-home.js`](../src/data-home.js)；搬迁器：[`scripts/migrate-data-home.mjs`](../scripts/migrate-data-home.mjs)。
> 最后更新：2026-12-18（P73：`data/wechat/` 微信运行数据与 `data/state/wechat-*.json`、`data/characters/<id>/wechat-notes/`——默认关、**真机首次运行后才创建，当前不存在**；协议/限制见 `docs/WECHAT.md`、`docs/WECHAT-PROTOCOL.md`。2026-12-07 P56：`data/mobile/` 只在手机网关开启后创建；默认关闭不建目录。P54-R8：`data/music/` 新根与迁移标记；旧 `data/video/music` 保留回退。P53-R4/R5：`data\video\` 新根与迁移标记；P53-R11：`data\state\gpu-lease.json` + `data\video\logs\gpu-events.jsonl`；旧 `data\shots`、`data\videos`、角色 `bili/watch-history*` 保留回退。P49：`data\shots\scan-cache\`、`data\videos\.trash\`）。

## 1. 一句话

GENZAI 的个人数据只有**一个文件夹**：程序目录下的 `data\`。
删掉它 = 清空个人数据（程序还能重建默认值）；复制它 = 完整备份；发布包里不含它。

## 2. 目录长什么样

```
<程序目录>\
├── data\                      唯一的数据根
│   ├── config.json            插件配置（沿用旧名）
│   ├── bridge.json            桥接配置（原程序根 config.json）
│   ├── bili.config.json       B站配置
│   ├── characters\            角色卡/内心/技巧/提示词覆盖/存档
│   │   └── <角色>\memory-v2\   四层记忆 + clarity.json + digital-life\（数字生命卡）
│   ├── memory\                旧记忆卡（冻结归档）
│   ├── state\                 桥接运行态：会话/日志/用量/令牌/agents/owner-presence/relay-takeover；P53-R11 起加 gpu-lease.json（当前显存租约）
│   ├── paint\                 画画运行态：jobs/usage/library/library-meta/trash/thumbs/host.json
│   ├── backups\               写前备份、角色快照、迁移备份
│   ├── trash\ exports\        归档与导出
│   ├── bili\ pet\ runtime\    凭据/桌宠/Electron 运行时（可重建）
│   ├── video\                 P53 视频新根：shots\（分镜/字幕/扫描缓存）、videos\（本地视频 + .trash\）、asr\（含 P54-R9 speakers\）、music\（旧根，P54-R8 后只读回退）、logs\（含 P53-R11 gpu-events.jsonl）、tmp\；P54 加 qa\（问答缓存/关键帧）、clips\（高光）、library.json（片库/合集）；.migration.json 记迁移时间/计数/manifest
│   ├── music\                 P54 音乐新根：tags\、notes.jsonl、acoustid-cache.json、usage.json；.migration.json 记迁移时间/计数；旧 data\video\music 保留回退
│   ├── mobile\                P56 手机网关（默认关；开启后才创建）：server-keys.json（DPAPI/回退）、devices.json（无 IP）、audit.jsonl（512KB 轮转）、uploads\<日期>\（手机图，30 天）、outbox\<id>\（ta 发的图，7 天）、tmp\；删整个目录 = 重置配对
│   ├── wechat\                P73 微信小助手/运行时（默认关；**真机首次运行后才创建，当前不存在**）：helper.json（端口/令牌/pid，0600，不进日志/git）、helper.json.lock、media\（受控媒体库：images\、stickers\、received\、voice-out\、vision-cache\）、moments\latest.json（朋友圈只读快照，不写聊天记忆）、outbox.json + outbox-payloads.json（元数据无正文 / 未终态待发正文 0600）、audit.jsonl（无正文/令牌/wxid）、voice-transcripts.json（ASR 缓存 ≤200 条，0600）、logs\；**不要整删**
│   ├── shots\                 旧 B站 分镜/字幕条缓存（迁移后保留，作 legacy 回退；默认不再写）
│   ├── videos\                旧本地视频目录（迁移后保留，作 legacy 回退）
│   ├── .genzai-home.json      布局标记（version / dshHome / migratedFrom / pending）
│   └── README.txt             给用户看的一句
├── data-location.txt          只有数据被搬到别处时才出现（一行路径）
├── plugins\ src\ scripts\ …   只有代码
└── roles\ examples\ assets\   示例与资源（不是用户数据）
```

旧位置 `~/.dsh/surfcore` 现在只是**指向 `data\` 的传送门**（junction），不是数据本身。
新入口 `~/.dsh/genzai` 也是指向 `data\` 的传送门（P35-R4 已创建），代码不依赖它；`scripts/link-data-portal.mjs` 默认只预演。
P43 起画画运行态归 `data\paint\`；旧的 `data\jobs.json`、`data\usage.json` 只在首次启动**只读迁移**，原文件保留，不删除。
P53-R4 起视频产物归 `data\video\`：`migrate-video-data.mjs --dry-run/--apply/--verify` 只**复制**旧 `data\shots`、`data\videos`、角色 `bili/watch-history*`，写 `data\backups\video-migration-<ts>\manifest.json` 和 `data\video\.migration.json`，旧目录原样保留；回退把 `video.preferNew` 设为 `false`（或 `GENZAI_VIDEO_LEGACY=1`），读写全回旧根，不删新根。
P54-R8 起音乐数据归 `data\music\`：`migrate-music-data.mjs --dry-run/--apply/--verify` 只**复制**旧 `data\video\music` 的 `tags/` 与 `notes.jsonl`（本机 9 文件 / 8,959 B），写 `data\music\.migration.json`，旧根原样保留；回退把 `music.preferLegacy` 设为 `true`，读写全回旧根，不删新根。
P56 起手机数据归 `data\mobile\`：只在 `mobile.enabled=true` 且网关启动后创建；`server-keys.json` 的 seed 用 DPAPI（失败回退 `plain-acl`+ACL），`devices.json` 不含 IP/UA 原文，`audit.jsonl` 不含正文/IP；`uploads/` 默认 30 天、`outbox/` 默认 7 天。删除 `data\mobile\` = 重置配对（所有设备失效、服务端身份重建），**不动**角色/记忆/聊天记录；备份按整个 `data\` 处理。
`data\mobile\app\`（P57-R8 起）：`genzai-<版本>.apk`、`version.json`、`keystore.jks`/`keystore.pass`/`signing.properties`（APK + 签名材料；不进 git；删掉会丢更新签名，别为重置配对而删）。
P73 起微信数据归 `data\wechat\`（**默认关；只有真实小助手首次运行后才会创建，当前不存在**）+ `data\state\wechat-sessions.json`（每会话 DSH 映射，不含令牌明文）、`wechat-runtime.json`（游标/去重/未读/最近状态）、`wechat-tool-tokens.json`（`wxs_` 会话令牌，0600，TTL 24h）、`wechat-moments.json`（朋友圈手动/每日计数/去重/未知锁，0600）、`data\state\wechat-agents\`（canonical 工作区登记）+ `data\characters\<id>\wechat-notes\`（微信小抄，每会话一份，原子写/删除先归档）+ 角色 `profile.json` 的 `wechat.account`（ta 的小号 wxid，留空=未绑定）。全部不进 git；回滚/卸载不删这些，只关子系统开关、停小助手、必要时还原配置备份。详见 [`WECHAT.md`](WECHAT.md) §9/§14 与 `docs/FILE-MAP.md`。
P80 起游戏（第七子系统，**默认关、实验**）数据归：`data\state\game-agents\`（每局一个常驻会话的 canonical 工作区登记，`subsystem:game:mc|mindustry`）+ `data\characters\<id>\subsystems\game\`（一局结束的事实复盘：`recap-YYYYMMDD-HHMM.json` 摘要/分数/高光/问题 + `history.jsonl` 追加索引；**只存摘要，不存原始事件流/聊天原文**）+ `data\game\`（Numen BRAIN token / Mindustry token 的本机加密配置；页面只显示「已配置/未配置」，不进日志/git/发布包）。关掉 `subsystems.game.enabled` 即停用，**不整删这些目录**；存档/世界数据不在 `data\` 里（游戏自己的目录），我们只读不写。
本机迁移时产生的旧副本 `surfcore.pre-migration-*` 已在 P17-R2 删除；别的机器迁移时仍会先留一份，
确认没问题后再手工删。

## 3. 解析顺序（`src/data-home.js`）

1. `GENZAI_DATA_HOME` 环境变量（多实例/测试用）
2. 程序目录里的 `data-location.txt`（搬家后的门牌号）
3. 程序目录 `data/.genzai-home.json` 的布局标记
4. `~/.dsh/surfcore`（旧布局；迁移前默认）
5. 都没有 → 仍返回旧布局路径，由安装器/迁移器写标记后再切

标记里的 `dshHome` 要和当前 `DSH_HOME` 一致才会用；测试或多 profile 把 `DSH_HOME` 指到别处时，
会回落到那个 `DSH_HOME` 下的 `surfcore`，不会误用主库数据。
新布局但目录不可写时回退 `~/.dsh/genzai` 并标 `readOnly`。

## 4. 搬家（`scripts/migrate-data-home.mjs`）

| 模式 | 说明 |
| --- | --- |
| 默认 `--dry-run` | 只出报告：搬什么、多少文件/字节、冲突、磁盘、桥接是否在跑；**不改任何文件** |
| `--apply` | 复制到 `data.partial-<时间>` → 逐文件 sha256 校验 → 原子改名 → 写标记 → 旧目录改名 + junction |
| `--verify` | 自检布局、标记、关键目录、配置、junction、迁移报告、临时残留 |
| `--revert` | 拆 junction → 旧目录改回原名 → 配置/运行态放回 → `data` 改名 `data.unused-*`；**依赖迁移时留的旧副本**，本机旧副本已删，所以本机不可用 |
| `--relocate <目录>` | 复制到新位置 → 校验 → 写门牌号 → 传送门改指新位置；旧目录保留 |
| `--finish` / `--retire-legacy` | 断点收尾：`data/` 已是权威但旧目录被别的进程占用时，补改名 + junction；幂等 |

安全规则：桥接在跑拒绝 `--apply/--relocate/--revert`；目标已存在、临时目录残留、旧根已是 junction
都会停手；冲突保留程序根现役数据、旧那份改名 `.from-legacy-*`；桥接配置最后才从程序根摘掉。
`--retire-legacy` 允许桥接在跑（它早就不读旧目录），只拆旧根。

> 本机 2026-11-22 执行过：2273 文件 / 506 MB 进 `data/`，旧的 `surfcore` 已改成传送门；
> 旧副本与程序根 `state.pre-migration-*` 已在 P17-R2 删除，迁移报告仍保留在
> `data/backups/pre-migration-2026-11-21T16-03-21-022/migration-report.json`。

## 5. 备份 / 换电脑 / 卸载

- **备份**：停 DSH 与桥接后，复制整个 `data\` 即可；恢复就是换回来。
- **每日自动备份（2026-12-04 起）**：`<本机路径>` 每天 04:10 打两份 zip——DSH 数据（`~/.dsh`）+ 项目 `data/`（排除 runtime/shots/pet/videos/ffmpeg 等可重装物），D 盘与 E 盘各留 7 份；恢复 = 解压覆盖。
- **自动备份保留**：`data/backups` 里“标签-时间戳”文件按标签每类留最近 **10** 份；目录（角色/迁移备份）、
  无法识别的文件、`P*`/`manual-`/`keep-` 标签不自动删。一次性清理：`node scripts/prune-data-backups.mjs`
  （默认只预演；`--apply --trash=<回收站>` 先移走再复核）。
- **换电脑**：拷「程序目录 + data 文件夹」，首次启动按标记识别布局。
- **卸载**：`node scripts/uninstall.mjs --yes` 只移除插件注册与链接，**保留 `data\`**；
  要连数据一起删才加 `--purge-data`（旧参数 `--purge-state` 是别名）。
- **发布隔离**：`data/`、`data.partial-*`、`data.unused-*`、`*.pre-migration-*`、`data-location.txt`
  同时在 `.gitignore` 与发布排除表里；`test-release-data-boundary` 门禁会拦。

## 6. 现在不在这套里的

- DSH 自己的 `~/.dsh/sessions`（对话上下文）、`profiles/`（profile 配置与凭据）**不动**；
  「我的数据」导出时可以只读打包一份，但不会搬进 `data\`。
- 语音库（12 GB）是外部目录，只在配置里记路径，不搬。

## 7. 同机与旧版共存

- 当前版本只读 `<程序目录>/data`；`~/.dsh/surfcore` 是历史传送门（只读兼容），`~/.dsh/genzai` 是新入口（代码不依赖）。
- 旧版若安装/启动，会写 `~/.dsh/surfcore`（即当前数据），**不要同时开**。
- 只读检查：`node scripts/check-legacy-runtime.mjs`；安装器 `--check` 也会提示旧插件/旧数据目录/端口占用。
- 真要跑旧版：先停当前版本 → 备份 `data/` → 把传送门换成旧数据副本 → 跑完还原。本仓库不自动切换。
- 同一个 QQ 号不能被两个 SnowLuma 同时登录；同一时间只跑一个桥接（3100）。

## 8. 卫生与清理（D5-C3 / P75-S8）

`data/` 里哪些是用户数据（角色/记忆/附件/密钥/备份，**不能清**）、哪些是运行依赖或可再生缓存（缩图缓存、TTS 旧 wav、`pet/tmp` 过期临时物、旧轮转日志）、哪些是在写文件（不能在运行时删/截断），以及清理规程（先量 → 核实 → 先留档到非 D 盘并全量校验 → 再移出 D 盘 → 记账），见专页 [`DATA-HYGIENE.md`](DATA-HYGIENE.md)。P75-S8 的实际判定与前后空间见 `_work/P75/s8/RESULT.md`。
