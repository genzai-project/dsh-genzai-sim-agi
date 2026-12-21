# 数据边界（DATA-BOUNDARY）

> 用途：一张表说清「哪些是代码、哪些是我的数据、发布时怎么处理」。
> 单一来源：代码侧清单在 [`src/data-inventory.js`](../src/data-inventory.js)，
> 发布排除表在 [`scripts/release-excludes.mjs`](../scripts/release-excludes.mjs)；
> 两者由 `node scripts/test-release-data-boundary.mjs` 门禁钉住，改一处漏另一处会红。
> 数据位置的定义见 [DATA-HOME](DATA-HOME.md)。最后更新：2026-12-07（P56：`data/mobile/` 手机网关数据，默认关闭不创建；P54-R8：`data/music/` 新根、`migrate-music-data.mjs` 只复制、旧 `data/video/music` 保留回退；P53-R4/R5：`data/video/` 新根与迁移标记；P53-R11：`data/state/gpu-lease.json` + `data/video/logs/gpu-events.jsonl`；P49-R6/R7：`data/shots/scan-cache/`、`data/videos/.trash/`；旧根均保留回退）。

## 1. 两条规则

1. **代码与数据分家**：仓库里只放代码/模板/文档；个人数据全部在**程序目录下的 `data/`**
   （`~/.dsh/surfcore` 只是指向它的传送门），不进发布包、不进 git。
2. **删除先归档**：页面上的「删除我的数据」实际是移到 `data/trash/时间戳/` 并留清单，可恢复；
   安全模式与安全审计（`security` 组）永远不允许删。

## 2. 数据分组（与页面「我的数据」一一对应）

| 分组 | 内容 | 位置 | 发布 |
| --- | --- | --- | --- |
| 配置与凭据 | 插件配置、桥接配置、B站配置、凭据、额度、更新记录、共用硬边界 | `data/config.json`、`data/bridge.json`、`data/bili.config.json`、`data/hard-boundary.md` | 排除 |
| 角色与角色卡 | 角色目录（卡/内心/技巧/提示词覆盖/存档） | `data/characters/` | 排除 |
| 四层记忆 | 短/长/关键记忆、记忆卡 | `data/memory/` | 排除 |
| 会话与对话状态 | 会话映射、对话上下文、表情、身份锚点、主人私聊在场（只记时间/会话/角色） | `data/state/` | 排除 |
| 运行日志与审计 | 插件/桥接日志、工具调用、闸门/安全审计 | `data/*.log`、`data/*.jsonl`、`data/state/*.log` | 排除 |
| 用量与账单 | token 用量、额度、账单、遥测 | `data/token-*`、`data/billing/`、`data/state/token-usage.jsonl` | 排除 |
| 备份与迁移 | 写前备份、角色快照、迁移备份、旧密钥隔离 | `data/backups/`、`data/state/secret-*` | 排除 |
| 缓存（可重建） | 模型目录、动态缓存、更新暂存、Electron/桌宠/ffmpeg、B站 抽帧图、`data/video/shots/` 分镜/字幕/扫描缓存 | `data/model-catalog-cache.json`、`data/{staging,updates-applied,runtime,pet,video/shots}/` | 排除；`scan-cache` 可在 B站 页「清理扫描缓存」或 `cache --scan` 清 |
| 视频（P53 新根） | 分镜/字幕/扫描缓存、本地视频、台词/音乐缓存、边车日志、Demucs 临时文件；P54 加问答证据/关键帧、高光片段、片库索引；写入只走 `tools/lib/video/store.mjs` | `data/video/{shots,videos,asr,music,logs,tmp,qa,clips}/`、`data/video/library.json`、`data/video/.migration.json` | 排除；旧 `data/shots`、`data/videos` 保留回退，`video.preferNew=false` / `GENZAI_VIDEO_LEGACY=1` 回旧根 |
| 音乐（P54 新根） | 音乐标签缓存、听懂笔记、识曲缓存、用量；写入只走 `tools/lib/video/store.mjs` 的 `music*` 路径 | `data/music/{tags,notes.jsonl,acoustid-cache.json,usage.json}`、`data/music/.migration.json` | 排除；旧 `data/video/music` 保留回退，`music.preferLegacy=true` 回旧根 |
| 本地视频（上传 / 回收站） | 主人放进来的视频与同名 sidecar 字幕；P49-R6 页面可上传（mp4/mkv/webm/mov/avi/flv，≤500MB，重名 -2）；删除=移到 `data/video/videos/.trash/<日期>/`，可撤回、7 天随 cache 清，**不硬删** | `data/video/videos/`、`data/video/videos/.trash/`（旧 `data/videos/` 保留回退） | 排除；角色只能经 `bili_cli --local` 读，不写回 |
| 显存租约（P53-R11） | 当前画画/本地文字/语音的显存协作状态；只由 `lib/gpu-lease.js` 读写；事件不含 token/key/正文 | `data/state/gpu-lease.json`（`lease:null`=空闲）、`data/video/logs/gpu-events.jsonl`（512KB 轮转 `.1`） | 排除；可整删（下一次 acquire 重建）；关租约 `video.gpu.lease=false` |
| 手机网关（P56） | 服务端身份 seed（DPAPI/回退）、设备公钥/名称/撤销墓碑（无 IP）、审计、手机上传图、ta 发到手机的图、原子写临时文件；P57-R8 起还有安卓壳的 APK/版本清单/签名材料 | `data/mobile/{server-keys.json,devices.json,audit.jsonl,uploads/,outbox/,tmp/,app/}` | 排除；默认关闭时**不创建**；删除整个目录 = 重置配对，不动角色/记忆/聊天记录；`data/mobile` 不进发布包。`app/`（P57-R8 起：`genzai-<版本>.apk` + `version.json` + keystore/口令）只进数据根、不进 git；删 `app/` = 丢掉安卓更新签名钥匙，别为了重置配对去删 |
| 安全模式与审计 | 开发者模式、临时放行、日志内容开关、安全事件 | `data/state/security-*`、`privacy-mode.json` | 排除，且**不可归档删除** |

> 程序目录里的 `roles/`、`examples/`、`assets/` 是示例/资源，不再算用户数据。

## 3. 导出时的脱敏

- 配置类 JSON：按 `SECRET_PATHS`（`dsh.authToken` / `snowluma.accessToken` / `webSearch.apiKey` /
  `consoleToken` / `updates.githubToken`）把值换成 `<已配置>`，结构保留。
- 文本类文件：命中 `src/privacy.js` 的**严重**规则（密钥/证件/住址等）时按位替换成 `[已脱敏:标签]`。
- 上限：单文件 50MB、单次 200MB；超出的写进 `export.json.skipped`，不静默丢。
- 导出目录结构：`data/exports/<时间戳>/<分组>/<根>/<相对路径>`；根只有 `data` / `state` / `program` 三种。

## 4. 删除与恢复

- 归档位置：`data/trash/<时间戳>/<分组>/<根>/<相对路径>` + `manifest.json`。
- 恢复：目标已存在时写成 `<文件名>.restored-<时间戳>`，**绝不覆盖**。
- 桥接运行时，角色/记忆/会话/日志/备份**不允许归档**（409）；缓存与用量可以随时归档。

## 5. 日志内容

- 默认 `off`：日志只记「谁在什么时候做了什么」，工具参数、结果、收尾摘要都不落原文，只留长度。
- `summary`：保留前 40 字 + 总字数；`full`：完整内容（排错用，用完改回）。
- 旧日志不会被自动改写；要清就归档。

## 6. 发布门禁

发布前必须 0 问题：

```powershell
node scripts/test-release-data-boundary.mjs
node scripts/release-manifest.mjs --verify-ref HEAD
```

第一条会检查：每个数据分组都标记排除、仓库内数据路径都在排除表、已生成的清单里没有数据文件；
另外 `data/`、`data.partial-*`、`data.unused-*`、`*.pre-migration-*`、`data-location.txt` 都被发布排除表与 `.gitignore` 挡住。
