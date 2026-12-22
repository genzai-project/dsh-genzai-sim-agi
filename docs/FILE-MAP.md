# GENZAI 文件地图

> 只列**当前运行链路会读/会用的文件**。判断标准：删掉它，功能会坏。
> 目录职责、可删性和发布边界见文末；旧文档已归档到 `../_work/archive-2026-11-25/`（P75-S8 起旧归档冷存到 E 盘，位置与恢复见工作区 `_work/ARCHIVED-P75-S8.md`）。

## 1. 顶层

```
dsh-genzai-sim-agi/
├── plugins/dsh-genzai-sim-agi/   DSH 插件（侧栏控制台 + 宿主 API）
├── data/                         用户数据根（角色/记忆/配置/会话；gitignore，不发布）
├── src/                          桥接内核（独立 Node 进程，QQ/微信/B站/记忆/额度）
├── wechat-helper/                P73 微信小助手：Python 3.12 独立进程（回环 HTTP + 令牌；helper/ 服务/适配层/单测；vendor/wechatauto/ 固定 Apache-2.0 的 wechatauto-replica，版本/许可见 THIRD-PARTY.md §7；requirements.txt 依赖不随仓库分发）
├── scripts/                      桥接测试/安装/发布/迁移工具链
├── dsh/                          DSH agent preset（7 个 GENZAI + QQ 仿真；含 genzai-wechat）
├── docs/                         当前文档（旧文档已归档）
├── LICENSE / NOTICE               Apache-2.0 标准全文与项目署名/第三方边界（P77-S11）
├── docs/ACKNOWLEDGEMENTS.md       面向用户的逐项第三方致谢/版本/许可/是否随包/需自备（P77-S11 真源）
├── docs/THIRD-PARTY.md            第三方许可声明与保留文件/未核实项/素材边界（不重复两套清单）
├── assets/                       运行时图片（self-image 用）+ 原创桌宠形象制作源（pet-character/ 与 pet-character/v4/；帧包/模型/皮肤仍在运行期 data/pet/）
├── roles/                        旧人格卡模板（启动时兼容迁移）
├── examples/                     角色包模板
├── public/index.html             旧控制台迁移提示页
├── release/install-manifest.json 发布文件指纹（git 对象生成）
├── dist/installer/               本版本安装器
├── state/                        junction → data/state
└── start*.bat / restart.bat       桥接启动/重启（start-with-dsh-port.bat 是参数包装）
```

> 文档入口：[`docs/CAPABILITY-MAP.md`](CAPABILITY-MAP.md)（现在有什么/在哪/怎么用/还缺什么）；数字看 `PROJECT-STATE.md`（内部资料，不随公开仓库提供）。

## 2. 插件（`plugins/dsh-genzai-sim-agi/`）

| 路径 | 作用 |
| --- | --- |
| `lib/index.js` | 宿主入口：装配 services、定时器、生命周期、一次注册路由 |
| `lib/client.js` | **生成物**：`src-ui/*.js` 拼接的浏览器 bundle；不要手改 |
| `src-ui/01-core.js` … `17-app.js` | 前端源码（`src-ui/*.js` 按文件名拼接，数量以目录为准）；新模块必须排在 `17-app.js` 前 |
| `src-ui/03-primitives.js` | P59 新增 `CollapsibleCard`（默认折叠/一行摘要/localStorage `genzai.collapse.*`）与 `ScrollBox`（固定 `maxHeight` + 内部滚动 + 「共 N 条」）；四页紧凑化（角色卡/音乐/同类账号/工具）统一用这两个原语，规矩见 [UI-GEN3-DESIGN](UI-GEN3-DESIGN.md) §3.1。P62-R6 新增 `ConfirmModal`（`qbw-modal` 体系 + 多段 `\n\n` + Esc + 焦点圈定 + 危险态）/ `ConfirmHost`（挂在外壳，fixed 视口）/ `askConfirm()`（Promise<boolean>，替代原生 `confirm()`） |
| `src-ui/03c-platform.js` | P77-S9 三平台统一首屏原语（QQ/微信/B站 共用）：`PlatformHeader`（平台身份 + 唯一一个可编辑子系统开关草稿 + 本页刷新）、`PlatformStatusGrid`（3/4 张对称状态卡）、`RoleListCard`（管理员紫/白名单绿/黑名单红同一皮肤）、`TokenListEditor`（名单输入 + chips + 空态 + 内滚上限）、`platformTruth/platformRuntimeEnabled`（复用 `03b-status.js` 真值表）。`04-admin.js` 的 AdminCard/WhitelistCard/BlacklistCard、`09-qq.js`、`09b-wechat.js`、`10-bili.js`（含 B站 `BiliDmWhitelistCard/BiliBlacklistCard`）都消费它；`__test` 导出供离线门禁 |
| `src-ui/08c-prompt-inject.js` | 提示词注入页：面 / 场景（中文名下拉）/ 段 / 首次续接开关 / 预览；页面不露 `stage/event` 原始键；P62-R6 起 11 处原生 `confirm()` 改 `askConfirm`（原语在 `03-primitives.js`） |
| `src-ui/16k-same-account.js` | P55-R7「系统 → 同类账号保护」：QQ/B站 两张对称状态卡 + 两列参数（复用 `05-schema.js` 的 `fishGuard.*`）+ 最近触发表 + 底部折叠明细；QQ/B站 原页只留指针 |
| `src-ui/11c-console-chat.js` | P46 控制台聊天窗：瞬时层对话、思考折叠、流式开关、80 条、空闲回放、状态/输入；P59-R17 房间切换 + 群视图/群管理；P62-R10 房间 chip 与群视图头部显示当前话题（小字/胶囊，有话题才渲染） |
| `src-ui/07b-processes.js` | 开关页「进程启动」卡：四行本地进程 + 随 DSH 启动 + 残留修复 |
| `src-ui/16c-about.js` / `16d-work.js` / `16e-params.js` | P77-S11：更新与关于 = 两栏统一 `AboutInfoCard`（版本与更新接真实 `/api/release-update` 状态机/进度/取消/回滚/待退出 DSH 生效；项目与许可定位/署名/指南/致谢入口/文档）+ 四张统一 `CollapsibleCard`（外观配色 DSH 主题真读写 / 更新记录 / 高级参数 / 致谢与需自备）；参数中心 `Module.forceOpen` 搜索自动展开、参数内不套 `qbw-card`；旧组件更新 UI（组件明细/自动检查更新/手动 zip）退役 |
| `scripts/test-p77-s11-about-license.mjs` / `docs/cases/2026-12-20-p77-s11-about-license.md` | P77-S11 门禁（静态许可/致谢/SnowLuma 口径/vendor 保留/release-excludes + 真实 `lib/client.js` 离线状态矩阵/主题/记录/参数 + 无头 Edge 48 条）与案例；截图/报告在项目外 `_work/P77/s11/` |
| `lib/routes/` | 宿主 HTTP 路由：配置/角色/记忆/诊断/安全/工作/额度/扩展 |
| `lib/subsystems/supervisor.js` + `lib/subsystems/supervisor/` | **P64-R14 拆分（只挪不改）**：入口只剩装配根（`createSubsystemSupervisor` 33 个返回键不变）；域模块 10 个——`ctx.js`（按角色 MainState / ALS / 会话管理器 / 唤醒门控 / 配置与公共小工具）、`views.js`（status/mainStatus/consoleState/可靠性/内心/技巧）、`main-control.js`（启停/投递/控制台）、`main-loop.js`（事件/常驻泵/看门狗/时限/tick/整理）、`reconcile.js`（对账/派单/维护/start/stop）、`handoff.js`（换段交接）、`self-work.js`（自选任务）、`intent.js`（自主意图）、`work.js`（工作）、`paint.js`（画画）；跨域调用统一 `ctx.fns.*`，可变标量在 `ctx.state` |
| `lib/character-profile-store.js` / `lib/routes/character-profile.js` / `src-ui/12c-character-profile.js` | P59 对外资料：`data/characters/<id>/profile.json` + `avatar.<ext>`（读不创建、写前备份、原子写、魔数/≤2MB、旧扩展名清理）；`GET/POST /character-profile`（save/remove-avatar/?all=1）、`POST/GET/HEAD /character-avatar`（ETag/304、private max-age=300）；角色卡页「对外资料」卡（44px 头像/昵称/签名/QQ 号/B站 归属勾选/冲突二次确认；P73-S9 加「微信小号」输入框写 `profile.wechat.account`，留空=未绑定，不动 QQ/B站）；纯逻辑在 `src/character-profile.js` |
| `lib/routes/wechat.js` / `lib/services/wechat.js` | P73-S7 微信页宿主 API 与服务：`GET /wechat/overview`、`POST /wechat/helper`（start/stop/restart）、`GET /wechat/moments`、`POST /wechat/moments/refresh|like|comment|publish`（控制台令牌；失败带 `code/error/hint`；`stripWechatSecrets` 递归去令牌，不回传 wxid/正文） |
| `src-ui/09b-wechat.js` | P73-S7 微信页（非 ESM，排在 `17-app.js` 前）：顶部子系统开关 + 三张状态卡（小助手/账号/桥接与收发）+ 常显风险告知 + 九个默认折叠卡（三名单/群聊/发送/模型与强度/朋友圈/语音/表情包/提示词模块/小助手与诊断）；配置读写 `wechat.*`（`05-schema.js` 的 `WECHAT_FIELDS` 元数据）+ `subsystems.wechat.enabled`；朋友圈按钮按已生效门控显示/二次确认，纯文字暂不带图；`lib/client.js` 由 `build-client.mjs` 重新生成 |
| `lib/services/qq-channels.js` / `lib/routes/qq-channels.js` | P59 多 QQ 通道：读角色 `profile.qq.account` + SnowLuma `onebot_<uin>.json` → 通道计划 → `data/state/qq-channels.json`（只运行态、无 token/明文 uin）；5s 节流 + 单飞 + `?refresh=1` 探测 `get_login_info`；`GET /api/<plugin>/qq-channels`（打码/端口/在线/issues） |
| `lib/services/bili-owner.js` | P59 B站 账号唯一主人：宿主侧归属解析（名册 + profile + 启用状态 + 幽灵目录），资料保存后「原来在跑才停→按新主人重启」 |
| `lib/mobile-groups.js` / `lib/routes/mobile-groups.js` | P59 群聊宿主：`data/mobile/groups.json`（原子写+备份 ≤10）、`groups/<roomId>/messages.jsonl`（512KB 轮转/90 天）、群审计、成员投递/互聊/短时记忆；桌面 `GET/POST /mobile-groups`（建/改名/成员/设置/清空/发言/删）+ 手机 `group.*` 动作；P62-R10 房间 `topic`（30 分钟 TTL、同话题 30 秒合并落盘）+ 投递块「当前话题 + 最近 3 条 + 记忆指针」，无话题保留最近 5 条；P65-R5/R9/R10 手机白名单扩 `create/rename/settings/members/alias/remark/topic/search/clear/remove`（强确认、先备份、上限、审计），`publicRoom` 补 `remark`/`myAlias`，`group.send` 可带 `image`/`file`（只 opaque uploadId，无路径） |
| `lib/routes/processes.js` / `lib/services/bridge-policy.js` | 进程卡状态与「随 DSH 启动」；残留桥接“有需求才修” |
| `lib/services/bridge-launcher.js` | P60-R4 桥接启动器：单飞 Promise（并发 start 合并，跟随者 `joined:true`）+ 进程内互斥（start/stop/restart 同一把锁，防交错再 spawn）；`lib/bridge.js` 只做 re-export；跨进程锁仍由桥接进程自己（`src/bridge.js`）写 |
| `lib/health-watch.js` / `src/health-watch.js` / `src-ui/07a-health-banner.js` | P60-R3/R4 看护告警 + P77-S7 适用性：宿主薄壳（4 探针 3000/3001/3100/3199、60s 单飞、`gate:'health'`、手机 `toast`）+ 纯逻辑（连续 3 次失败才 L2、同一 down 10 分钟不重发、断满 60 分钟只升级一次、恢复 L1 并自动 ack、`probe-never-up` 每进程一条；`healthApplicabilityContext/healthEventApplicable`：bridge→主循环、snowluma/wake-suspended→QQ、mobile-gateway→mobile.enabled，配置读不到保持适用）+ 「开关」页顶部横幅（`healthBannerTone(events, applicability)` 只对当前适用事件染色/显示/ack，无适用红黄时不渲染、`知道了`=ack、**没有启动按钮**）；`GET/POST /api/health-events` 在 `lib/routes/misc.js`（每条 health 附 `applicable`；只对适用事件计 `counts` 含 `unacked`；原始事件只追加不删、ack 不改写；`/api/gate-events` 的 health 行也附 `applicable`；不另建存储）；参数 `health.*` 五项 |
| `src/capabilities/catalog.js` / `src-ui/05b-capabilities.js` / `src-ui/16z-capabilities.js` / `src-ui/16z-capability-text.js` / `scripts/test-capability-catalog.mjs` / `scripts/test-capability-render.mjs` / `scripts/fixtures/capability-*.json` | P60-R11–R14 能力框架：文字/视频/音乐三页的 id/标签/图标/分组 + 页面元信息 + 状态卡/设置/列表/动作/工具（纯数据，不读盘）；05b 是非 ESM 生成物（源 `catalog.js`，`scripts/gen-capabilities.mjs`；NAV/PAGES 派生在 `05c-capability-helpers.js`），`17-app.js` 的 NAV「技能」组三项与 PAGES 这三页从它派生；16z 是通用渲染器（核心 8 类控件 + `filePath/dirPath/stamp/lease` 扩展槽 + `actionBarSection`/列表 refresh·notice/行内按钮 when·disabled·edit + 手写表达式解析器）与动作注册表；16z-capability-text 自 P76-S3 起是**文字专用组件**（直接读 GET `/local-text` 的 DSH 真源目录/健康/分配，站内二次确认后显式测试或按配置启动；旧 P60 C8 文本快照随旧 Ollama 页退役，新 UI 离线断言在 `scripts/test-text-dsh-ui.mjs`）；16z-capability-music 是**音乐页接线**（GET /music 10s 轮询 + 7 动作 + /video lease-release，旧 16j-music.js 已删除）；`?cap=0` 仅对照期留痕；`test-capability-catalog` 覆盖 C1–C5 + C6' 整树、`test-capability-render` 覆盖通用 fixtures + C7 无业务分支 + 音乐/视频 C8 快照 |
| `lib/routes/qq-notes.js` | P55-R6 会话技巧控制台只读代理：`GET /qq-notes?action=list|read` → 桥接 `GET /api/socialV2/qq-note`；POST 405，错误透传 code/hint；写仍只在桥接（QQ 同 key / 主循环跨 key） |
| `lib/routes/bootstrap.js` / `lib/status-cache.js` / `lib/official-cache.js` | 首屏单请求；短 TTL 状态缓存；官方余额旧值先出、后台补 |
| `lib/routes/table.js` / `register.js` | 路由表与注册；新接口改这里 |
| `lib/bili-media-service.js` / `lib/routes/bili-media.js` | P49-R6 B站 媒体与本地视频：`/bili/media`（shots/videos 双根守门 + realpath + jpg/png/txt/json + 8MB + no-store）、`/bili/videos`（列表 / 原始 body 上传 ≤500MB / 重名 -2）、`/bili/videos/delete`（进 `.trash/<日期>/）、`/bili/videos/restore`（撤回）、`/bili/cache`（统计 / 只清 scan-cache json）；P53-R4 起统计/守门同时认 `data/video/{shots,videos}` 新根与旧根 |
| `lib/video-config.js` | P53-R5 `video.*` 默认值/归一/非法 `code/error/hint`/公开配置（key 只给已配置/未配置）；`preferNew=false → GENZAI_VIDEO_LEGACY=1` |
| `lib/video-service.js` | P53-R5/R9/R10/R11 视频宿主服务：ffmpeg/python/venv/模型/边车/数据根模式/缓存/迁移/磁盘/显存/用量/`--check` 体检（60s 缓存、首屏 pending）+ 测试动作（ASR/音乐/CLAP/识曲/理解）+ 边车启停 + 设置保存（stamps/409）+ `gpu.lease`/`ollama{running,loaded}`/`lastOom` 与手动释放；P54-R4–R7 加 `ask`/`library*`/`clips*`/`qaRecent`/`sharedStatus` |
| `lib/music-config.js` / `lib/music-service.js` / `lib/routes/music.js` / `lib/routes/music-media.js` | P54-R8–R11 音乐独立服务：22 个 `music.*` 键 + 旧 `video.music.*` 只读回退；曲库/识曲/标签/深度听懂/流式/TTS 状态；`GET /music` / `POST settings/test/deep-* /speak`；`/music/media` 只开 `<音乐根>/tts/` |
| `lib/routes/video-media.js` | P54-R7 `/video/media`：只读 `<数据根>/video/{clips,qa,trash}`，根守门 + mime，不列目录 |
| `lib/mobile-gateway.js` / `lib/mobile-service.js` | P56 手机网关唯一 HTTP 入口（默认关；私网/Origin/体量/限流/CSP/静态/配对/握手/SSE/上传下载）+ 业务层（内存配对票/会话/计数器/SSE/签名撤销/图片落盘）；P65-R8 `?kind=file` 文件上传（16 类白名单/魔数/≤20MB/`uploads/<date>/files/`/失败也审计）；P65-R17 `sendFile` 静态资源 `private, no-cache` + 弱 ETag（`W/"size-mtimeMs"`）+ `If-None-Match`→304 + nosniff（index 仍 no-store） |
| `lib/mobile-works.js` / `lib/routes/mobile-works.js` | P65-R12 作品库元数据：`data/mobile/works.json`（原子写 + 写前备份 ≤10 + 坏 JSON fail-closed；分组 ≤50/每件 ≤20 组/回收站 ≤200）、`works.groups/assign/hide/restore/restore-all/clear/trash` 手机动作、`decorate(works.list)` 合并 `groups/hidden`；桌面 `/api/mobile-works` GET（计数+最近 5 条，无路径）/ POST（还原/清空，confirm） |
| `lib/tailscale-status.js` | P65-R15 电脑端 Tailscale 只读检测：服务/`tailscale.exe`/`ip -4|-6`/网卡 → `{installed,running,loggedIn,addresses,hint,checkedAt}`；30 秒缓存、单命令 ≤3 秒、只回 `100.64/10` 与 `fd7a:…` 地址，公网 IP/路径不打印不落盘 |
| `lib/mobile-chat.js` / `lib/mobile-control.js` | P56 手机聊天桥（`send/sync/status/ack` → 同一条 `consoleChat.sendOwner`；记录扇出）+ 控制面白名单（五个既有子系统（不含微信）/桥接启停重启/确认/审计/限流）；P65 加只读 `profile.detail`（六维/内心/技巧/记忆整形）与 `send` 的 `file` 元数据、`status.connection.tailnetUrl` |
| `lib/mobile-pet.js` / `lib/mobile-pet-assets.js` | P71-S10 手机 ↔ 桌宠：动作桥（`pet.status` 快照/`since=rev` 增量、`pet.assets` 公开清单、`pet.action`/`pet.expression` 经 `pet-brain.homePet({source:'mobile'})` 同闸门/冷却、`pet.task` 经 `dispatchComputerTask({source:'mobile'})` 复用现有 `console-inbox`+`deliverConsole` 与电脑租约；同 `clientId` 120 秒幂等、审计只事件/短 id、无路径/正文）；素材读取器（读 `<数据根>/mobile/pet-assets/manifest.json`，结构/内容版本+逐文件 size/sha，hash 按 mtime+size 缓存，按条目 id 取字节、下载再验；失败 `PET_ASSETS_*`/`PET_ASSET_*`） |
| `lib/mobile-api.js` / `lib/mobile-config.js` | P56 `home_mobile_send` 的回环接口（只回环 + `x-mobile-token`；list/send/recent/status，无路径参数）+ `mobile.*` 13 键默认值/归一/公开视图（含 `remote.*`、`replyWindowMs`） |
| `lib/routes/mobile.js` | 电脑端「系统 → 手机端」回环路由：`GET /api/mobile` 状态（含设备 `online`、安卓壳 `app` 更新行、P65-R15 只读 `tailscale`/`remote`）、`POST` 配对/确认/取消/改名/撤销/开关/设置/试连；二维码 SVG 只在响应里出现一次；`app` 只读 `version.json` 的版本/大小/SHA-256，不回路径/文件名 |
| `brand/`（插件目录） | P79-S10（2.0.1）品牌：主人提供的水彩鲸为唯一母版，**浅蓝渐变（`#F8FBFF→#DCEBFF`）+ 20% 圆角 + 整只鲸不裁头**；`genzai-mark.svg` 主母版（内嵌位图、自包含）、`genzai-mark-maskable.svg`（全出血 + 76% 安全圆，按安全圆反算）、`genzai-mark-round.svg`、`genzai-glyph.svg`（currentColor 剪影）、`genzai-wordmark.svg`、`exports/*.png`（24–512 实拍）、`brand-sheet.png` 总览、`source/`（主人原图 + 抠图母版，约 1.3 MB，**随包保留**以便重跑生成链）、`build-brand.mjs` 单一生成器（零 npm 依赖，同时写 PWA PNG/favicon.ico、**Android 自适应三层位图（背景/前景/单色）+ 各密度 mipmap PNG**、桌宠托盘、插件 `icon.svg`）；`README.md` 记设计/用法/版权（The GENZAI Project Authors，Apache-2.0）。旧「品牌蓝 `#4d6bfe` 圆角瓦片 + 白鲸/四角星汽/负形眼笑」矢量已退役（品牌蓝仅作 UI 强调色保留）。不进 `assets/`（发布排除表会排掉）。手机多规格在 `mobile/icons/`（192/384/512、maskable-192/512、apple-touch-180、favicon-16/32/48）与 `mobile/favicon.ico`；P77-S10 起角色页第三页签「状态」承载唯一 life-card，聊天页顶部 `#chat-presence` 为唯一主循环状态位（旧底部 typing 行/私聊顶部生命卡已删） |
| `mobile/`（`index.html/app.js/client-core.js/ui.js/components.js/db.js/sync-plan.js/mobile.css/manifest.webmanifest/` + 模块：`theme.js/owner.js/scan.js/order.js/sort.js/group-create.js/me-data.js/time-divider.js/works-view.js/mini-player.js/switch.js/pages/*`；`vendor/noble/`） | P57-R9–R11 手机 PWA「ta 的房间」：首屏角色列表 → 私聊 / 作品 / 我的 + 工具抽屉；P59 加 QQ 化行（头像/昵称/签名/徽标）、资料页、群卡与群页、IDB v2 加密缓存与离线只读、头像缓存；P62-R10 群页话题条；**P65**：`pages/` 按页拆（rooms/chat/group/group-settings/me/profile/character/connection/appearance/works/works-library/security-key/detail）、`components.js` 组件库 + 三段式顶栏 + detail 页面栈、`theme.js` 6 套主题与主题包、`owner.js` 本机主人资料、`scan.js` 只认配对码、`order.js/sort.js` 混排排序、`time-divider.js` 时间分段、`works-view.js/mini-player.js` 作品筛选与全局播放、`group-create.js` 手机建群；无 Service Worker、CSP nonce、无外部资源；`/m/` 与 `/m/shared/` 由网关提供 |
| `src/mobile/{crypto,protocol,pairing,policy,frames,rooms,store,works,character-detail}.js` | P56 手机协议/加密/配对/策略/SSE/房间/存储（前三个同构给浏览器；store/works/character-detail 是 Node-only；works 是 P57-R10 作品只读归一 + 媒体路径守门，P65-R11 加音乐可选 `audio`；character-detail 是 P65-R13 角色页只读整形 + 白名单/上限/降级） |
| `src/mobile/pet-sync.js` / `src/mobile/pet-assets.js` | P71-S10 手机桌宠互通纯逻辑（Node-only，不进 `/m/shared/`）：`pet.status` 快照白名单/脱敏（无标题/正文/路径/token；任务摘要擦路径/URL；`rev` 稳定）与素材包契约（schema/id/相对路径/上限/内容版本 `pet-v1-<12hex>`/`validatePetAssetManifest`/公开视图去 `file`） |
| `src/mobile/cache-crypto.js` / `src/mobile/groups.js` | P59：手机缓存加密（HKDF-SHA256 + XChaCha20-Poly1305 同构，经 `/m/shared/` 给浏览器）/ 群房间/成员/设置/拒绝码/消息白名单纯逻辑（Node-only）；P62-R10 加房间话题 `{text,by,mentioned,at,messageId}` 归一/更新/过期（`normalizeTopic`/`noteTopic`/`topicOf`/`topicLine`），不读盘 |
| `scripts/test-mobile-*.mjs` / `test-p56-mobile-e2e.mjs` | P56 手机专项门禁：协议向量/存储策略/网关/聊天/媒体/控制/UI/桌面页/E2E；R11 `test-mobile-security` 632 断言；P57-R8 `test-mobile-app-update`；P57-R10 `test-mobile-works`（作品只读/媒体加密下载/头像/限流）；P57-R15 `test-mobile-desktop-ui` 电脑端四块（P65-R17 加作品回收站与分组卡）；P57-R16 `test-mobile-upgrade`；P59 `test-mobile-cache`/`test-mobile-offline`/`test-mobile-rooms-qq`/`test-mobile-profile`/`test-mobile-group-ui`；P62-R10 `test-group-topic`；**P65 新增** `test-mobile-order`/`-scan`/`-me`/`-time-divider`/`-file-send`/`-group-admin`/`-works-view`/`-works-library`/`-character-detail`/`-character-ui`/`test-tailscale-status`，`test-mobile-gateway` 加静态 200/304/头 |
| `scripts/p59-*.mjs` / `scripts/backfill-paint-owner.mjs` / `scripts/lib/fake-idb.mjs` | P59：页面预算测量（`p59-page-budget.mjs`，写 `../_work/P59/ui-after/`）、电脑群视图/记忆页截图夹具、画画旧作品归属回填（默认 dry-run、`--apply` 前备份、只加字段、幂等）、零依赖内存 IndexedDB 垫片 |
| `scripts/build-mobile-pet-assets.mjs` / `scripts/test-pet-mobile.mjs` / `docs/MOBILE-PET-OFFLINE.md` / `plugins/dsh-genzai-sim-agi/mobile/pet-sync.js` | P71-S10：手机桌宠素材包构建（从现有运行期帧包/鲸鱼只读生成 `<数据根>/mobile/pet-assets/`，`--check` 只校验，内容不变只复用；不进 git）与 G10 门禁（素材契约/构建/读取/脱敏/桥/下载/真 pet-brain+租约派任务/helper/兼容安全）；离线契约（当前版本的素材/校验/离线边界，下一代 Android 本地缓存/独立运行方向，当前版本不做悬浮窗/独立 App）；给 S11 的手机 helper（`createPetSyncClient`/`resolvePetAssets`/`listPetCommands`/`shouldPollPet`/`verifyPetAsset`；S11 已接入 `app.js`）；S11 小修：inner mood 白名单对齐 pet-inner、sha256 非安全上下文走 @noble 兜底 |
| `plugins/dsh-genzai-sim-agi/mobile/room-pet.js` / `pet-room.js` / `pet-cache.js` / `scripts/test-pet-mobile-room.mjs` | P71-S11 房间里的 ta：`room-pet.js`（聊天页内舞台：状态/ta/信息/动作/表情/派任务/提示；按形态播 透明 WebM / 预览 / 鲸鱼双帧+参数动画；点击=摸摸、命令走 S10 helper、离线/减少动效/WebM 失败降级、仅可见+在线 5 秒轮询、隐藏/收起释放）；`pet-room.js`（纯展示逻辑：中文标签、在线/离线文案、在做什么/心情/任务摘要、按 `forms.<form>.size` 算高度/比例/脚底、鲸鱼动画参数、错误 code+hint→中文、缺形态说明）；`pet-cache.js`（独立 IndexedDB `genzai-mobile-pet`：键 `packId@version/entryId`、校验后才存、24MB/80 条上限、先进先出、换版清旧、失败回退内存；不碰聊天加密缓存）；门禁（Fake DOM+假 request/download+fake manifest：挂载/在线离线/形态/素材/缺素材/WebM/预览/鲸鱼/减少动效/缓存/隐藏释放/命令/错误/去重/无租约/聊天入口/三宽/浅深/token/无危险模式/文档）。`mobile-ui-shot.mjs` 加 `--pet-states`/`--pet-sizes` 与 pet.* 假夹具（真实运行期素材只读；chat/flash/whale/表情/离线/无租约/减少动效×三宽×浅深 + 360×640/390×844/430×932） |
| `scripts/mobile-firewall.ps1` / `scripts/mobile-ui-shot.mjs` / `scripts/ui-themes.mjs` | P56 只加 3199/TCP 入站规则（Private/LocalSubnet；过 pwsh-safety）/ P57-R11 headless Edge 手机截图（P65 扩到 14 页 + 对话三态/角色页三态/出门态/文件态/`--pages`/`--out`）/ 桌面端 `light,dark × 1440/1100` 截图（P65 加 `mobile-works` 页与作品卡假数据，用于桌面最小卡证据） |
| `android/`（Kotlin，AGP 8.7.3 / Kotlin 2.0.21 / Gradle 8.9） | P57-R6–R8 安卓壳：`ai.genzai.mobile`，minSdk 26 / target 35；单 `MainActivity` + WebView、首启地址、导航白名单、系统锁、自更新；**P65-R12** 加唯一 JS 桥 `GenzaiShell`（saveBegin/saveChunk/saveEnd/saveAbort，来源/文件名/mime/32MB/分块完整性校验，MediaStore `Download/GENZAI`，26–28 回落应用目录，不加权限）；构建产物与签名材料不进 git |
| `scripts/android/{setup-android,env,build-apk}.ps1` | P57-R6/R8 工具链安装（JDK17/SDK35/Gradle，仓库外、可重跑）、环境导出、debug/release 构建 + keystore + `version.json`（过 pwsh-safety） |
| `lib/routes/overview.js` + `src/subsystems/handoff-board.js` | P54-R3 交接看板：主循环/QQ/B站/画画四行（audit + context-handoffs + contextSummary），`/overview.handoffBoard` |
| `tools/lib/video/{qa,library,clips}.mjs` | P54-R4–R6：问答证据包（INDEX/LINES/场景/关键帧/缓存）、片库（library.json/scan/add-watch/标签/合集/搜索/回收站）、高光（3s 评分/15–45s/短片自适应/ffmpeg） |
| `tools/lib/video/{diarize,asr-stream,asr-language,music-labels,qwen-audio}.mjs` | P54-R9–R11：说话人分离（sherpa CPU/缓存/重叠分配）、流式 zipformer（6011/CPU）、六语言白名单/支持矩阵、CLAP 60 条词表、Qwen2-Audio 客户端（8767/voice 租约/OOM） |
| `server/qwen2_audio_server.py` | P54-R10 Qwen2-Audio 7B 边车：127.0.0.1:8767 + token，4bit/7GiB/空闲 10 分钟卸载/`/unload` `/shutdown` |
| `scripts/install-qwen2-audio.mjs` / `scripts/migrate-music-data.mjs` | P54-R10 独立 `venv-qwen` + CUDA torch + 模型 15.65GB 安装/`--check`/`--probe`；P54-R8 `data/video/music → data/music` 只复制迁移（dry-run/apply/verify） |
| `src/subsystems/turn-watchdog.js` / `src/subsystems/wait-stats.js` | P54-R2 卡住判定/两档恢复纯逻辑；wait/唤醒计数（日切/分账/写失败吞） |
| `lib/video-sidecar.js` / `lib/routes/video.js` | P53-R5/R11 边车封装（execFile、windowsHide、健康/POST；token 只在请求头）/ `GET/POST /video`（settings/test-asr/test-music/test-clap/test-identify/acoustid-key/understand/start|stop-sidecar/lease-release/check-env；400/405/409） |
| `lib/gpu-lease.js` | P53-R11 显存租约：`gpu-lease.json` 文件锁/原子写、`acquire/release/releaseCurrent/status`、优先级 voice>paint>llm/batch、同级 FIFO、TTL/僵尸回收、失败 fail-open；事件 `data/video/logs/gpu-events.jsonl`（轮转） |
| `server/video_sidecar.py` / `scripts/video-sidecar.mjs` | P53-R2 Python 边车（回环 8765 + token；`/health` `/asr` `/demucs` `/music/tags` `/music/clap` `/shutdown`）/ 宿主启停器（start/stop/status；token 不打印） |
| `scripts/install-video-env.mjs` / `scripts/migrate-video-data.mjs` | P53-R2/R4 视频环境安装/体检（`--check` 只查不下载）与数据迁移（dry-run/apply/verify；只复制不删除；manifest+sha256） |
| `src-ui/16z-capability-video.js` | P61-R15/R16「技能 → 视频」页**接线**（旧 `16i-video.js` 已删）：`GET /video` 首屏 + 10s 轮询；四个页签（片库/问答/高光/设置）各自读；17 个动作注册（settings/library-*/qa-recent/ask/clips*/test-asr/check-env/start\|stop-sidecar/lease-release）；`$videoView.*` 派生行与文案；页面结构在 `src/capabilities/catalog.js` 的 video 条目 |
| `src-ui/16j-music.js` | P54-R8–R11「技能 → 音乐」页：4 卡（曲库/识曲/标签/深度听懂）+ 显存紧凑条 + 左曲库/最近听懂 + 右设置 + 底服务；标签四组 top3、深度听懂启停、流式/六语言/念笔记 + `<audio>` |
| `src-ui/10-bili.js` | B站 页：状态四卡 / 三张名单 / 视频分享·作息·待审 + P49 看视频三卡（分镜与放大 / 档位与预算 / 本地视频）+ 观看历史详情抽屉 + 上传/删除/撤回 |
| `lib/security.js` / `security-runtime.js` / `security-state.js` | 安全报告、外网可达探测、安全事件与开发调试放行 |
| `lib/route-guard.js` / `rate-limit.js` | 路由前置闸（豁免/503/429）与本地限流 |
| `lib/data-home-service.js` / `src/data-home.js` | 数据位置唯一入口（程序根/数据根/门牌号/旧布局回退） |
| `lib/privacy-data.js` / `src/data-inventory.js` | 数据清单、导出/归档/恢复、日志内容策略 |
| `lib/doctor.js` / `lib/diag-subsystems.js` / `lib/routes/diagnostics.js` | P77-S7 重做：`doctor` 只做基础环境+安全与可选（Node/DSH/远程鉴权/ACL/明文 Token/统一配置/QQ 桥接源码/装进 DSH/控制台令牌）；`diag-subsystems` 按共享真值表产出七子系统检查 + QQ（桥接+SnowLuma+主人白名单+唤醒额度）/微信小助手/预设文件/提示词门禁/工具通道/模型/角色/命令表，并导出 `DIAG_GROUP_ORDER`（基础环境/主循环/QQ/微信/B站/工作/画画/平台 / 需自备/安全与可选）、`makeDiagCheck`、`summarizeDiagnostics`（只按 level：fail 才拖红，warn 提示、optional 需自备）；路由汇总 `ok/overall/noFailures/state/counts`，base 检查（B站工具链/配置/cookie、ffmpeg、VoxCPM2 本地语音、云端语音、ComfyUI 本机引擎、工作目录可写）按实际必需/需自备分档；「新手安装（基础环境）」是插件已运行后的修复入口（不下载本体/SnowLuma/模型/权重，首次从零安装走 `dist/installer/install.bat`） |
| `src/subsystems/status.js` / `src-ui/03b-status.js` | P77-S7 状态真值表唯一真源（服务端纯函数 + 浏览器镜像，新门禁逐行对拍）：`normalizeStatusTone`、`deriveSubsystemStatus`、`deriveQqStatus`、`deriveWechatStatus`；关闭/启动中/待任务/无法确认/选装未配置=中性，启用未跑=黄提示，真实失败（error/确认断线）才红且计入失败；顶栏药丸、开关页各卡、进程卡、生命状态卡、看护横幅、诊断页共同消费 |
| `lib/preset-runtime.js` / `src/preset-*` | 预设覆盖、硬边界注入、预设小节/差异 |
| `lib/orchestrator.js` / `src/home-orchestrator.js` | 角色之家主编排、平台目录 |
| `lib/character-card.js` / `inner-state.js` / `skills.js` / `memory-v2.js` | 角色之家宿主服务 |
| `lib/services/fleet.js` / `lib/services/foreground-switch.js` / `lib/routes/fleet.js` | P58 角色名册（`data/state/fleet.json`：`foregroundId`、`maxConcurrent` 默认 3、`enabled`、`heartbeatMs`、`cost`；原子写 + 写前备份 + 只认已存在角色）/ 切换运行身份编排（停 QQ/B站 → 归档会话 → 换指针 → 按原状态重启；P60-R8 起写指针走 `identity-switch`）/ `GET/POST /api/fleet`（`enable/disable/set-foreground/set-max`；错误带 `code/error/hint`） |
| `lib/services/identity-switch.js` / `identity-migrate.js` | P60-R8 运行身份写入口（先写 `fleet.foregroundId` 真源 → 再写 `current.json` 镜像并 epoch+1；镜像失败回滚 fleet，错误码 `IDENTITY_MIRROR`）/ activate 一次性迁移（两指针不一致且前台有效 → 备份 `data/backups/current-<ts>.json` + 以前台写回镜像 + L1 `identity-migrated`；前台被删/停用 → 不写 current，L1 `identity-migrate-skipped` 并用 fleet 归一化收回 current） |
| `src-ui/16m-identity-pill.js` | P60-R9 顶栏「运行身份」胶囊：18px 头像/首字回退 + 名字 + ▾、下拉标「当前」/「已停用」、一次确认调 `/api/fleet set-foreground`、失败显示 `code/error/hint`；所有页面共用（`withCharacterId` 在 `02-runtime.js`，12b 切换器已删） |
| `lib/console-chat-store.js` / `src/console-chat.js` | P46 控制台记录：`<角色>/memory-v2/console-log.jsonl` 追加/尾读/去重/轮转；纯规则见 `src/console-chat.js` |
| `lib/console-chat-service.js` / `lib/routes/console-chat.js` | P46 控制台对话：`session/event` 捕获主循环 `home_console_say`（成功才写记录/短时/心念）+ 主人投递 `sendOwner`（wait/steer/queue）+ 页面 API `/console-chat`（GET 记录/状态，POST `action=send`） |
| `lib/token-budget.js` / `token-keys.js` / `token-official.js` | 用量、额度、分系统 key、官方余额；页面 `src-ui/14-token.js`（P73-S9 起七张分系统卡：主循环/QQ/微信/B站/工作/画画/其他 + 总额 hero，P62-R7 加峰谷一行，P63-R8 加只读周报）、周报纯逻辑 `src/token-report.js`、工具 `home_token`（`src/bridge/routes/social-v2-token.js`，P62-R7 起七项 + `alerts` + `peak`）、日快照 `writeDailyUsage`（全七类 + total；`CATEGORY_SCOPES` 含 wechat）、峰谷判定 `src/pricing-window.js` |
| `lib/pet-runtime.js` / `pet-config.js` / `electron-runtime.js` / `pet-api.js` / `pet-chat.js` / `pet-state.js` / `pet-brain.js` / `pet-lines.js` / `pet-desktop.js` / `pet-desktop-file.js` / `pet-vision.js` / `pet-menu.js` / `routes/pet.js` / `pet-app/**` / `src-ui/16p-pet.js` | 本项目自己的桌宠（不再装第三方）：宿主运行时看护 Electron 进程 + `data/pet/settings.json` 契约（P67 段 interaction/autonomy/eyes.summaryIntervalMs/skin）+ Electron 检测/下载 + 本地 pet-api + 对话 + 状态聚合/主循环大脑/台词 + 只读前台/本机打码/看图 + 新文件观察 + 菜单纯逻辑 + 页面 API + `pet-app` 角色/菜单/气泡三窗源码（辅助窗按需创建、壳内 90 秒回收）+ 技能组页面；P67 新增 `home_eye`/`home_pet` 14 动作/皮肤 `/pet/skin`；入口「技能 → 桌宠」，不是第六子系统；旧的一次性迁移定义 `src/pet-behavior-skill.js` 已头注 legacy-only（非运行时，仅 `scripts/legacy/migrate-pet-behavior-skill.mjs` 引用，P75-R7 / D5-BE-L1） |
| `docs/PET.md` / `PET-ASSETS.md` / `PET-MODULE.md` | 桌宠用户指南（装/启停/换装/脚与走/触摸手势/眼睛/主循环/皮肤/隐私/排障/数据/回滚）、素材许可与署名（非商用帧包/A8 模型/本地模型不进包）、旧第三方模块退役指针 |
| `pet-app/src/renderer/frame-engine.js` / `engine/mesh-engine.js` / `engine/live2d-engine.js` / `src/window-geometry.js` / `src/ground.js` / `src/behavior.js` / `src/renderer/gesture.js` / `src/renderer/hitbox.js` | 逐帧默认后端（透明 WebM + Canvas2D、DPI 背板、alpha 命中、one-shot 回待机、动作视频按需释放、reduced-motion 停帧）/ 网格回退 / Live2D 可选（P67-S5 A8 皮肤、语义动作/表情、参数复位、真 alpha 掩膜）；多屏位置纯逻辑（主屏/副屏/负坐标/拔屏回落；门禁 `test-pet-geometry`）/ P67 地面与脚底（`test-pet-ground`）/ 行为状态机（`test-pet-behavior`）/ 光标与手势/部位（`test-pet-cursor`/`test-pet-gesture`）/ P69 命中盒纯函数（UMD `window.PetHitbox`，主进程与渲染层共用 `hitboxContains/hitboxPick`，收敛五处重复公式；门禁 `test-pet-hitbox`） |
| `pet-app/src/bubble-hit.js` / `src/renderer/theme-tokens.css` / `src/renderer/engine/whale-renderer.js` / `tools/bake-frames.mjs` / `assets/pet-character/**` | P68：气泡卡片尺寸/落窗位置/命中/尾巴的纯逻辑（main 与门禁共用同一份公式，含 `BUBBLE_PAD`/`reply` 220×60 下限）/ 白底奶蓝 `--gz-*` token 唯一来源（气泡与菜单都 `link` 它）/ 「隐藏 = 小鲸鱼」canvas2d 纯矢量渲染后端（96×80 设计盒、呼吸摆尾眨眼、剪影掩膜回传）/ 帧包烘焙工具（RGBA PNG 序列 → VP9+yuva420p WebM + 可过 `validateManifest` 的 manifest，libvpx 实测 alpha、源指纹幂等 skip、`--check` 不写盘、`--crf`）/ 原创形象制作源（拆件输入图、定稿分层 PSD、22 条 clip 声明、`replay.*` 重放绑定脚本、`NOTES.md`；帧包不进 git） |
| `scripts/test-pet-bubble.mjs` / `test-pet-bubble-fit.mjs` / `test-pet-bubble-follow.mjs` / `test-pet-edge-alpha.mjs` / `test-pet-bake.mjs` | P68 气泡与烘帧门禁：卡片内可点/卡片外与透明边穿透；三态尺寸链、头顶上方/侧翻、尾巴 clamp、≤4px 防抖；跟随 33ms 节流与抖动保护、1.2s 冷却/每分钟上限/10 分钟轮转、8–20s 自动收；离屏真 Electron 四边 alpha=0（多档 DPI）；烘帧合成 fixture + 真 ffmpeg/ffprobe 完整链路 |
| `scripts/test-pet-hitbox.mjs` / `scripts/test-supervisor-reset-main.mjs` | P69 新门禁：命中盒 rect/ellipse 边界 + 2,541 点与旧实现逐点一致 + 五处接线（`test-pet-hitbox`）；`resetMain` 模块级/路由级 200/ok（反证改回裸调会红，`test-supervisor-reset-main`） |
| `pet-app/src/renderer/engine/hybrid-engine.js` / `renderer/runtime-fallback.js` / `renderer/character.js` / `pet-app/src/main.js` / `pet-app/src/preload.cjs` | P70：混合后端协调器（帧层 + Live2D 实时层：短淡入淡出、播完回确定性 Idle、层内/跨层回退、按需加载/释放帧层、对齐 `hybrid.align`、命中/暂停/减少动画；`test-pet-hybrid`）/ 运行中失败的安全层（失败归一/脱敏/严重级别/回退决策/去重限频/熔断/环形缓冲/渲染看门狗；窄接口 `pet:runtime-failure`、`pet:runtime-fallback`；`test-pet-runtime-fallback`）/ 角色状态机接 hybrid、隐藏态与 `formTakenByWhale()`（S8：`did-finish-load` 先发 `pet:form` 再发 `pet:config`，异步后端 await 后以鲸鱼为准）/ 主进程：皮肤/后端/诊断白名单透传、hide/show 显式停帧、水彩鲸素材路由 `pet-asset://whale/` 白名单 / 渲染页桥 / 桌宠页：已装皮肤下拉、混合选项、预览、运行诊断（≤80 字 + 问号详情） |
| `pet-app/src/renderer/engine/live2d-engine.js` / `pet-app/src/renderer/frame-engine.js` / `pet-app/src/renderer/engine/whale-renderer.js` | P70：Live2D 引擎补确定性动作解析/`getMotionInfo`/`onMotionFinish`/对齐与减少动画（混合待机用）/ 帧引擎补 `opts.paused` 初始暂停、`releaseVideosOnPause`、变体预取代次、按需重载 / 水彩鲸图片渲染（`IMAGE_WHALE`、呼吸/摆尾/眨眼/点击压扁回弹、掩膜回传、`style.txt=vector` 旧矢量回退；旧矢量代码保留） |
| `lib/pet-config.js` / `lib/routes/pet.js` / `lib/pet-api.js` | P70 宿主侧：`PET_SKIN_BACKENDS` 增加 `hybrid`、`PET_HYBRID_MODES`、`normalizeHybrid`（动作/方向/表情/口型逐项开关、`expressionRoutes`）/ `effectiveBackend` 仅 `genzai-v4` 链（旧皮肤规则保留）/ `/pet/status` 返回已装皮肤、实际皮肤/后端/层、诊断与回退原因；`/pet/skin` 切皮肤/后端、`/pet/skin/preview` 预览 |
| `pet-app/src/form-manager.js` / `form-geometry.js` / `renderer/expression-fx.js` / `renderer/chain-core.js` / `renderer/chain-runner.js` / `pet-app/src/renderer/engine/live2d-engine.js` / `scripts/test-pet-s5.mjs` / `scripts/test-pet-s4.mjs` / `scripts/test-pet-sway.mjs` | P71-S2/S3/S4/S5/S12 桌宠代码：形态规则/分形态大小与鲸鱼整屏几何（S5）/共用表情特效层（程序化 Canvas，无图片 AI）/动作链解释器与接线器（JSON 链、打断、超时）/Live2D 物理微风 + 转头时序（S2；BREEZE 幅度见 `docs/PET.md` §23.2）/鲸鱼本体窗口 `whaleWindowBox()` 与位置就绪守卫、气泡单行占位（S12）；门禁 `test-pet-s5`/`test-pet-s4`/`test-pet-sway`/`test-pet-flash`/`test-pet-s6`/`s7`/`s8`/`s9`/`s10`/`s11`；素材源 `assets/pet-character/flash/`（拆件/rig/关键帧/烘焙脚本，flash 皮肤运行期在 `data/pet/packs|skins/flash/`，不进 git）与 `assets/pet-character/v4/fix/s2/`（S2 旧档案为 pre-fix，最终以 `_work/P71/s2/R9.md` 为准）；数据/协议/房间见 `lib/pet-inner.js` 等下方行 |
| `lib/pet-inner.js` / `lib/pet-companion.js` / `scripts/test-pet-s6.mjs` | P71-S6 情绪陪伴：现成 inner-state 只读映射（4 情绪+8 情感→心情/表情/反应提示/开口倾向，七档阈值可配置、失败回落）/ 互动事件批处理（60 秒静置、10 分钟、3 批/小时、换角色丢弃）与真实记忆候选挑选（隐私过滤）/ 关心节奏（喝水/护眼/催睡/记得事/心情）+ 陪伴门禁；详见 `docs/PET.md` §19 与 case |
| `lib/pet-autonomy.js` / `scripts/test-pet-s7.mjs` | P71-S7 桌面自主：看窗口好奇→被发现→装睡纯状态机（只看应用/进程名，标题不进状态/事件/日志；冷却/闸门/偏好可配）/ 自主生活动作挑选与回来摘要（只用 S3/S4 既有链与动作：desk-corner-rice、wake-greet-sit、pro-fly-hover、fly-hover/sleep/wave/eat-rice；flash 不可用降级；离开只选安静动作）/ 好奇/生活/离开回来的接线与互锁在 `pet-brain.js`（与 S6 主动开口/关心共用额度、互相让位；离开 ack 过的动作仅内存摘要，回来用 `autonomy.lifeReturn` 模板讲；不建持久记忆）；设置 `autonomy.{curious,life}`+`curiosity`/`life` 段、`pet-state/pet-api` 只读 `autonomy`、页面/菜单开关；详见 `docs/PET.md` §20 与 case |
| `src/computer-policy.js` / `src/computer-lease.js` / `src/computer-gate.js` / `lib/computer-lease.js` / `scripts/test-pet-computer.mjs` | P71-S8 电脑权限（DSH 自带 CUA）：风险分类与审计脱敏 / 租约与确认文件契约（HMAC、hostPid+bootId、活动心跳、先问一次性确认）/ 工具守卫判断（无租约/过期/预算/主人在用/硬禁止/先问）/ 宿主服务（grant/renew/revoke/tick、`cua/operation-submit` 计步、撤销时 `agent.cancel`+`cuaPrograms.release`、自动收回）/ 新门禁；页面 `16p-pet.js` 电脑权限卡、菜单第 9 入口与权限页、托盘、`pet-api` `/computer/*`、`routes/pet.js` `/pet/computer`；profile 启用补丁与验收清单在 `_work/P71/s8/`；详见 `docs/PET.md` §21 与 case |
| `src/computer-task.js` / `scripts/test-pet-s9.mjs`（+ `computer-lease.js`/`computer-gate.js`/`lib/computer-lease.js`/`pet-brain.js`/`pet-api.js`/`pet-app`/`16p-pet.js` 的 S9 扩展） | P71-S9 电脑多步任务：任务会话状态/入口判定/消息块/回执纯逻辑；`data/pet/computer-task.json`（HMAC，独立于租约）；宿主单任务生命周期（queued/running/waiting_confirm/paused/done/failed/interrupted/expired）、预算/去重/占用、暂停/继续/取消（守卫暂停拒绝）、`reportTask`；桌宠气泡入口经现有 `console-inbox`+`deliverConsole`（不新建通道/对话/额度）与去重；`home_pet action=computer` 进度回报（加动作不加工具名、代际 10）；气泡/菜单/页面/`/pet/status`/`home_pet status` 任务态；右键急停→interrupted；S5 形态、S6/S7 让位；详见 `docs/PET.md` §22 与 case；真机清单 `_work/P71/s9/ACCEPT.md` |
| `assets/pet-character/v4/**` | P70 中国风夏装制作源：`source/` 7 张源图 + README、`v4-final.psd`（主人最终 28 层人工作品）、`v4-final-rig.psd`（fix8 归档源 32 层；层栈≠draw order，不能重 generate）、`tools/s2` 修层、`tools/s3` PSD2Live 绑定/导出与交接、`tools/s4` 烘帧后处理、`tools/downscale-textures.py`（贴图 2048/256）、`tools/apply-hit-relabel.mjs`、`whale/` 水彩鲸生成脚本、`fix/`（fix6–fix9 最小脚本/主人四层源 PNG/2 张嘴补丁/脖子层序根因/S12 运行期安装校验）、`NOTES.md`；运行期帧包/模型/皮肤/鲸鱼不在 git |
| `scripts/test-pet-hybrid.mjs` / `test-pet-runtime-fallback.mjs` / `test-pet-skin.mjs` / `test-pet-driver.mjs` / `test-pet-gesture.mjs` / `test-pet-menu.mjs` / `test-pet-gaze-variant.mjs` / `test-pet-bake.mjs` | P70 桌宠门禁：混合协调/路由/回退/对齐源码契约（新 `test-pet-hybrid`）；运行中失败归一/回退/熔断/去重、隐藏停帧与帧层暂停契约（新 `test-pet-runtime-fallback`）；皮肤契约 `hybrid`/默认设置/旧规则；水彩鲸与旧矢量回退/位置记忆；命中 `tail/head/feet/body`（v4）；隐藏/鲸鱼素材白名单；变体预取竞态/暂停与混合待机；帧包 `--check`/expressions |
| `lib/local-text.js` / `local-text-service.js` / `local-text-api.js` / `routes/local-text.js` | P76-S3：旧本地文字服务改为**只读兼容壳 + 委托**（旧配置/usage 只读；`complete` 只委托宿主注入的 DSH Qwen4 delegate；不再 spawn/拉起 Ollama/队列/回退云端；`startService`/`ensureService` 返回 `LOCAL_TEXT_LEGACY_RETIRED`）；`local-text-api` 独立令牌接口与旧 `home_local_text` 形状保留；`routes/local-text.js` 的 GET 返回 `text-center` 的 DSH 页面状态，POST 主人鉴权支持 `refresh/test/assignments/launcher/launcher-run`，旧 `settings/sync/start-service` 返回 410 `LOCAL_TEXT_LEGACY_RETIRED` |
| `lib/capabilities/text-{dsh,launcher,runner,center,migration}.js` + `src/capabilities/adapters/local.dsh.qwen4/` | P76-S3 文字真源与适配器：DSH llm/agentDefaultModel 目录读取+只读 Qwen4 探测；Qwen4 可选 launcher（默认关、校验拒绝 .bat/.cmd/.ps1、假命令测试）；textRunner（后台 system 来源走统一内核，不自动付费云）；textCenter（页面状态/分配/显式测试/启动器）；旧配置迁移（备份/幂等/回滚，启动不自动执行）；Qwen4 manifest 本地免费、hooks 由宿主注入；测试 `scripts/test-text-dsh-{core,service,legacy,ui}.mjs` |
| `lib/paint-service.js` / `paint-api.js` / `paint-library-service.js` / `routes/paint.js` / `routes/paint-media.js` | P38/P43 画画：单队列/网关/成片/作品库索引与回收站/缩略图/独立令牌接口/页面 API/文件服务（Range） |
| `lib/routes/deliveries.js` / `src-ui/09-qq.js` 的「交付」卡 | P41 QQ 交付：控制台看待发/最近、手动发/重发（真正四道锁在桥接） |
| `src/mcp-paint-server.js` / `src/paint-qq.js` | P38/P43 画画 MCP（stdio）：`paint_status` / `paint_image` / `paint_video` / `paint_music`；主人 QQ 私聊参考图自动存（只存不通知） |
| `src-ui/16g-paint.js` / `16z-capability-video.js` | 「技能 → 画画 / 视频」页：画画网关、工作流、参考图、成片与设置 / 视频四卡、模型、开关、服务（「文字」页 R13 起由 `16z-capability-text.js` + 16z 通用渲染器承载） |
| `src-ui/16h-tools.js` / `lib/routes/tools.js` / `src/tool-surface-view.js` / `src/tool-surface-runtime.js` / `src/tool-surface-rules.js` / `src/tool-registry.generated.js` / `src/tool-host-catalog.js` | P77-S6「工具」页：按已保存配置预演每个「系统 → 场景」最终可见工具/隐藏原因/用途；唯一求值函数与注册期规则真源（genzai 87 + paint 4 注册表由 `scripts/gen-tool-registry.mjs` 从真实注册源码生成）；只读接口 `/tools`（GET only） |
| `scripts/test-video-route.mjs` / `test-video-ui.mjs` | P53-R5 视频页门禁：`/video` 路由契约（GET 形状/settings/409/无 token/错误码）+ 四卡/模型/开关/无密钥/CSS 结构 |
| `scripts/test-video-asr.mjs` / `test-video-listen.mjs` | P53-R7 本地耳朵门禁：音频/切窗/缓存/provider 编排/失败不上云/`video listen` 参数与输出 |
| `scripts/test-video-asr-auto.mjs` / `test-video-asr-cloud.mjs` | P53-R8 自动听决策（字幕优先/长片跳过/cloud 开关）+ 云端 key/成本/脱敏/上限 |
| `scripts/test-video-materials.mjs` / `test-video-understand.mjs` / `test-video-note.mjs` | P53-R10 AI 歌材料（歌词优先级/8k 上限/去路径）+ 理解（≤500/去重/失败可读）+ 音乐笔记短时 |
| `scripts/test-gpu-lease.mjs` / `test-ollama-launch.mjs` | P53-R11 显存租约（文件锁/TTL/僵尸/优先级/FIFO/事件/开关）+ Ollama 启动（先探活/托盘优先/serve 回退/隐藏窗口/默认 serve） |
| `scripts/build-client.mjs` | 生成 `lib/client.js` |
| `scripts/test-*.mjs` | 插件侧回归（UI/契约/安全/角色之家） |
| `scripts/identity-rollback.mjs` / `scripts/test-identity-merge.mjs` | P60-R8 运行身份回滚（默认 dry-run 打印将写回的 `current.json`/`state/fleet.json` 两个值，`--apply` 才写；写前各备份 `*-rollback-<ts>.json`）/ 门禁：迁移三态 + 两条写路收敛 + 单角色 40 字段逐字一致 + 回滚演练 |
| `scripts/ui-tabs.mjs` | 设置页截图与布局测量（写入项目外 `../_work`） |
| `scripts/ui-themes.mjs` | 浅/深主题截图（只改无头页面，不写 DSH 设置） |
| `scripts/ui-page-budget.mjs` | P48 三页页面预算（只读；3 尺寸 × 浅深，写 `../_work/P48/`） |
| `scripts/test-p48-ui.mjs` | P48 结构静态门禁（顶栏五胶囊/开关合并卡/记忆四页签与岛屿/用量 hero；231 项） |
| `scripts/test-p49-ui.mjs` | P49 结构静态门禁（B站 三卡 / 观看历史抽屉 / 上传删除撤回 / 3 个 `watch.*` 参数 / 82 条 P49 CSS） |
| `scripts/perf-api.mjs` | 开关页/诊断页接口计时（只读；宿主基线单列，写 `../_work/P36/`） |
| `scripts/measure-bili-storyboard.mjs` | P47 新旧看视频方案对比测量（非门禁；写 `../_work/P47/measure/`，42px token 估算） |
| `tool-surface.mjs` / `genzai-tool-restrict.mjs` | 按 profile 隐藏/拒绝本地工具（名单真源在 `src/tool-scope.js`） |

## 3. 桥接（`src/`）

> 本节 `tools/…` 都指 `plugins/dsh-genzai-sim-agi/tools/…`（桥接进程直接 import 插件的工具模块，仓库根没有 `tools/` 目录）；其余路径相对仓库根。

`bridge.js` 是主程序与路由装配；入站/回合/wake/历史/投递/状态按文件拆开：

| 路径 | 作用 |
| --- | --- |
| `src/bridge.js` | 主程序：QQ 收发、会话映射、发送闸门、额度、路由装配 |
| `src/qq-key.js` / `src/qq-channels.js` / `src/bridge/channels.js` / `src/bridge/channel-migration.js` | P59 QQ 多通道：会话键 `qq:<uin>:private|group:…`（旧键仍可解析）/ 通道计划纯逻辑（角色号 → SnowLuma 端口/token/打码/issues/主通道）/ 桥接通道装配 `Map<uin,{bot,http,characterId,self,health}>`（`bot`=主通道别名）/ 旧键一次性迁移（备份→改键→幂等、旧键读回退） |
| `src/bridge/tool-channel.js` / `src/bridge/group-speech-gate.js` | P59：`qq_*` 工具「key→uin→通道→角色」闸门（多通道不猜主通道；`QQ_CHANNEL_NOT_SET/OFFLINE`）/ 群发言同步闸门（读 `groups.json` 快照 + 内存速率，被拒非 2xx） |
| `src/wechat/*`（`config.js`/`key.js`/`policy.js`/`split.js`/`limits.js`/`protocol.js`/`session-tokens.js`/`helper-client.js`/`media-store.js`/`voice.js`） | P73-S1/S4/S6 微信纯逻辑：`config.js` 出厂默认值与归一（`DEFAULT_WECHAT_CONFIG`）；`key.js` 会话键 `wechat:<账号>:<private|group>:<对象>`；`policy.js` 三名单判定/群触发/名字匹配/自由插话；`split.js` 分条；`limits.js` 每会话/全局每分钟与每日上限；`protocol.js` 校验/归一/`ERROR_CODES`/版本闸常量；`session-tokens.js` 会话令牌（`data/state/wechat-tool-tokens.json`，TTL 24h、同 key 重签吊销旧令牌）；`helper-client.js` 小助手 HTTP 客户端（health/会话/历史/媒体/发送/朋友圈）；`media-store.js` 受控媒体库（`<数据根>/wechat/media/{images,stickers,received,voice-out,vision-cache}`，禁任意路径）；`voice.js` ASR/TTS 最小适配（默认关，key 按 `keyRef` 解析不回显） |
| `src/bridge/wechat/*`（`runtime.js`/`prompt.js`/`tool-service.js`/`tool-routes.js`/`control-routes.js`/`overview-routes.js`/`note-routes.js`/`outbox.js`/`audit.js`/`file-store.js`/`moments.js`/`helper-supervisor.js`） | P73-S4–S7 微信桥接：`runtime.js` 入站轮询/去重合并/策略/历史未读/DSH 会话与续接交接/tick；`prompt.js` 唤醒/续接 prompt；`tool-service.js` 18 个 `wx_*` 工具与发送链（令牌/三名单/敏感/路径/分条/限频/受控媒体）；`tool-routes.js` `POST /api/wechat/tool`（回环 + `x-wechat-session-token`，不认控制台令牌）；`control-routes.js` 控制台 `/api/wechat/*` 受控端点（helper start/stop/restart、moments 读/刷新/动作）；`overview-routes.js` `GET /api/wechat/overview` 脱敏总览；`note-routes.js` 微信小抄路由；`outbox.js` 幂等 outbox（`data/wechat/outbox*.json`，只 `HELPER_NOT_RUNNING` 自动重试）；`audit.js` 审计白名单（`data/wechat/audit.jsonl`，无正文/令牌/wxid）；`file-store.js` 原子读写工具；`moments.js` 朋友圈快照/手动上限/自动三项（默认关、无生产 decider）；`helper-supervisor.js` 小助手进程托管（`data/wechat/helper.json` 0600；真实 spawn 未验） |
| `src/wechat-notes.js` | P73-S5 微信会话小抄（每会话一份 Markdown，`data/characters/<id>/wechat-notes/`，原子写/删除归档；`home_wechat_note` 只给 main + wechat，wechat 只能读写自己 key，main 可跨 key，控制台只读） |
| `src/mcp-wechat-tools.js` | P73-S4/S6 微信 MCP 工具（仅 `GENZAI_TOOL_SCOPE=wechat` 注册）：7 个核心（`wx_status/list_chats/get_history/get_chat_members/reply/send_message/mark_read`）+ 11 个富媒体/朋友圈（`wx_get_message_images/list_stickers/send_sticker/collect_sticker/send_image/transcribe_voice/send_voice/list_moments/like_moment/comment_moment/publish_moment`），全名 `mcp__genzai__wx_*`；每次带必填 `token` |
| `wechat-helper/`（`server.py`/`probe.py`/`requirements.txt`/`README.md`/`helper/*`/`tests/*`/`vendor/*`） | P73-S3 Python 3.12 小助手（独立进程、只做手和眼、不带模型/记忆）：`helper/app.py` HTTP 路由/鉴权/体量限制，`http_server.py`，`service.py` 版本闸/账号守卫/`clientMsgId` 幂等/受管媒体/消息归一，`contract.py` 协议镜像，`adapter.py`/`fake_adapter.py`/`real_adapter.py`（真实适配层懒加载 vendor；UIA 发送会碰前台；多项 `FEATURE_DISABLED`），`platform_probe.py` 只读进程/版本/窗口探测，`state.py` 0600 原子写/实例锁，`logging_utils.py` 脱敏；`vendor/wechatauto/` 上游逐字节副本 + `MANIFEST.sha256` + `NOTICE.md`；`tests/` Python 单测；依赖见 `requirements.txt`（不随仓库分发、不全局安装） |
| `dsh/agent-presets/genzai-wechat/*` + `plugins/dsh-genzai-sim-agi/presets/genzai-wechat.patch.yml` | P73-S2 微信预设：`preset.yml`/`agent.cordis.yml`（只留 `【身份】`）/`wechat-tool-restrict.mjs`（执行期工具守卫，fail-closed：只 `wx_*` + 受限 `home_*` + 只读 `web_*` + `ask_user_question`/`todo_write`）；patch 由 `scripts/build-agent-preset-patches.mjs` 生成并列入插件 bundle |
| `scripts/test-wechat-*.mjs`（19 个）/ `scripts/fixtures/wechat/` | P73 微信门禁：config/key/policy/split/limits/protocol/contract-fixtures/helper-mock/tool-scope/seat/tools/send-chain/runtime/notes/token-bucket/prompt/rich-tools/voice/moments；`fixtures/wechat/` 含 29 个 S1 共用 JSON 夹具与 `mock-helper.mjs`（仅测试/回放用，假适配层 `simulated:true`） |
| `src/character-profile.js` | P59 对外资料纯逻辑：`defaultProfile/normalizeProfile/mergeProfile`、头像文件名/MIME/魔数、`avatarVersionOf`、错误码（昵称 ≤20、签名 ≤60、QQ 5–12 位、头像 ≤2MB） |
| `src/bili-account.js` / `src/bili-owner-lookup.js` / `src/bridge/routes/bili-authorize.js` | P59 B站 唯一主人：归属解析与写授权纯逻辑 / MCP 侧主人查询（60 秒缓存 + 并发合并 + 失败回空）/ `POST /api/socialV2/bili-authorize`（主人 200、其它 403 `BILI_ACCOUNT_READONLY`、无人设置回退）+ `GET ?ownerOnly=1` |
| `src/subsystems/paint-session.js` / `src/paint-owner-backfill.js` | P59 画画：每角色会话 id 规则（`genzai-paint-<id>-g3[-h<epoch>]`，纯函数）/ 旧作品归属回填（角色名唯一匹配、只加字段、匹配不到留未归属） |
| `src/bridge/inbound.js` / `media.js` | 入站主流程 / 消息段与图片解析 |
| `src/bridge/turn.js` | DSH 事件流与回合状态机 |
| `src/bridge/wake.js` / `wake-timers.js` | 唤醒构建/发送 / 唤醒调度与睡眠定时器 |
| `src/bridge/history.js` / `prompt.js` / `lifecycle.js` | 上线补历史 / prompt 投递队列 / 运行态清理 |
| `src/bridge/qq-steer.js` | P45 QQ 主人私聊 steer 短事件块/命令锚点（≤1000/≤800 字） |
| `src/subsystems/kernel.js` | P45 内核纯逻辑：常驻阶段/任务台账/心跳文案/软上限/恢复判定 |
| `src/subsystems/energy.js` | P62-R11：作息/额度行纯逻辑——`PROACTIVE_WAKE_REASONS`（tick/think/heartbeat/recall/self，sleep 只停这 5 个）、`normalizeEnergyMode`、`energyLineFor({usage,limits,peak,mode})` 生成 ≤120 字的「今日主循环/总额/峰谷/睡醒」一行（万/¥ 两种口径、只写日额度、无规则不写峰谷）；不读盘/不联网/不发 prompt |
| `src/subsystems/self-work.js` | P62-R12：自选任务纯逻辑——种类白名单（memory/diary/topic/paint/video/music）、`parseDueAt`（ISO / `HH:MM` / `+30m`）、窗口（本地零点起每 `windowMinutes` 一格）、`planSelfWork`（off/idle/defer-sleep/budget/cooldown/wake，预算=件数/分钟/GPU 分钟）、`applySelfWorkWake`、`settleSelfWorkTask`（失败最多重试一次）、`selfWorkPromptBlock`（≤400 字）、`selfWorkReport`（reportHour 后当天只报一次）、`selfWorkStatusSummary`；不读盘 |
| `src/subsystems/self-work-store.js` / `self-work-active.js` | P62-R12：队列/日志存储（`<角色>/subsystems/self-work.json` + `self-work-log.jsonl`，`withConfigLock` + 原子写，默认关不建目录）/ 「自选回合进行中」跨进程标记（`<数据根>/state/self-work-active.json`，TTL 10 分钟 + 宿主在回合进行中每 30 秒续期；宿主 supervisor 写、`genzai-tool-restrict` 的 tools.guard 读） |
| `src/subsystems/ondemand.js` | P45 三态按需启停判定（off/ondemand/always，空闲 2–5 分钟） |
| `plugins/dsh-genzai-sim-agi/lib/subsystems/turn-stopping.js` | P45 `agent/turn-stopping` 钩子（默认关，每 turn 最多 3 次 steer） |
| `src/bridge/social-v2-state.js` | 二代会话状态读写（内存 + 落盘） |
| `src/bridge/console-server.js` / `route-assembly.js` / `route-table.js` | 控制台 HTTP 入口 / 路由表装配 / 路由匹配 |
| `src/bridge/console-boot.js` | P60-R5：控制台装配层（`createConsoleBoot(deps)`：34 个路由工厂 + 路由表 + 请求处理器 + `listen/close`，从 `src/bridge.js` 的 `startConsoleServer()` 整段搬出；运行时依赖全部显式注入） |
| `src/conversation/{engine,store,runtime}.js` | P74-S5：统一聊天引擎——纯状态机（5 分钟静默锚点/补发提醒≤2/active lease/定向事件/睡眠/幂等）、按角色目录原子持久化 `conversation-engine.json`（损坏回退）、运行时（可注入时钟/计时器/唤醒回调）。测试 `test-conversation-engine`、`test-chat-qq-engine`、`test-chat-wechat-engine` |
| `src/role-runtime/chat-policy.js` | P74-S6 R17/R18：群聊策略纯真源——key（QQ `group:…`/微信 `wechat:<账号>:group:…`/手机 `mobile:group:…`）、`called|online`、主人称呼/暗号归一与边界、在线批处理/冷却/每日额度、主动开话题时段/冷却/次数/安静时段、旧配置迁移提案；无 fs。测试 `test-chat-policies` |
| `src/conversation/chat-policy-runtime.js` | P74-S6 R17/R18：逐角色 `subsystems/chat-policies.json` 原子写/写前备份/损坏安全默认、按平台运行态 `chat-policy-state-<qq|wechat|mobile>.json`、入站判定/定时拍/主动候选 onWake 回滚与确认；主人 HTTP/手机 actionHandler 共用写入口。测试 `test-chat-policies` |
| `src/bridge/routes/chat-policies.js` | P74-S6 R17：主人控制面 `GET/POST /api/chat-policies`（list/get/create/set/update/delete；x-agent-token 403 `CONSOLE_ONLY`；S8 稳定 JSON 契约） |
| `plugins/dsh-genzai-sim-agi/lib/mobile-groups.js` | 手机群宿主（既有）；P74-S6 R18 增 `group.policy-list/get/set` 主人加密动作、`group.send.replyTo` 引用、按成员角色策略 `dispatchOwnerMessage`/`tickGroupPolicies`（手机群仍是内围 `mobile:group:<roomId>`/`innerScope`，不套外部群隔离） |
| `src/pacing.js` | P74-S5 R15：跨端统一发送节奏纯函数（首条停顿、按前一条有效字数 × 每字耗时 + 抖动、clamp、媒体固定停顿）；配置 `socialV2.send.pacing`；QQ `computeGapsV2`/微信 outbox 接入。测试 `test-pacing-typing` |
| `src/bridge/send-chain.js` | P60-R6：QQ 发送链路（`createSendChain(deps)`：文本/语音/表情/附件发送 + 分段/节奏/脱敏/审计/唯一出口/outbox，从 `src/bridge.js` 的 `main()` 整段搬出；`onebotSend` 是内部函数、不导出；本文件不 import channel-health，成败只走注入的 `onSendSuccess/onSendFailure`）；长消息安全分段纯函数 `splitLongSegment` 在 `src/bridge/split-long-segment.js`（P75-R7 移到纯模块；**P79-S5 起 `sendToQQ` 已接回**：超长文本按单条安全长度顺序分段发送、reply/at 只带首段、失败报「已发 k/n 段」，短消息仍走原路径；`scripts/test-voice.mjs` 直接 import 纯模块回归） |
| `src/bridge/channel-health.js` | P60-R7：通道健康/重连（`createChannelHealth(deps)`：DSH 5s 看护 + SnowLuma 上游健康/静默检测 + 发送通道断/恢复事件 + 账号上下线与上线补历史/补发 + 通道计划 + token 自愈壳，从 `src/bridge.js` 的 `main()` 整段搬出；`/api/status` 的 `snowluma` 由 `snapshot()` 提供；本文件不 import send-chain，成败回调由 bridge.js 注入） |
| `src/bridge/config-io.js` | P61-R11：配置 IO（`createConfigIo(deps)`：`readJsonSafe`（容错 BOM）/ 原子写 `atomicWriteJson`+`atomicWriteText` / 写前备份 `backupConfigBeforeWrite` / 跨进程锁内的 `readConfigObject`/`updateConfigObject`/`writeConfigFilePreservingSecrets` / `loadOrCreateConsoleToken` + `loadConfig`（全部配置归一）。P75-R3：`loadConfig` 直接引用 `src/config-defaults.js` 的 `DEFAULT_CONFIG` 作为 `dsh`/`snowluma`/顶层标量/`socialV2` 等段的兜底（单一真源），不再手抄内联默认值。写盘仍走同一套「临时文件 + renameWithRetry + 备份」，`data/bridge.json` 的 DPAPI 密文仍由 `config-cache`/`config-secrets` 处理；`bridge.js` 只 `createConfigIo({...})` 装配一次） |
| `src/bridge/roles.js` | P61-R12：人格提示词与二代仿真预设（`createRoles(deps)`：`roles/<名称>.md` 的清单/摘要/校验/读写 + `dsh/agent-presets/qq-chat-v2` 的查看/备份/还原；注入上限 `role.maxInjectChars` 由装配层持有、这里只读 `getRoleInjectMaxChars()`） |
| `src/bridge/send-guards.js` | P61-R12：发送前两类硬闸（`createSendGuards(deps)`：QQ 群「鱼群保护」密度/冷却/直呼放行 + Token 防爆破与每日额度（唤醒次数/单次发送条数/24h 花费）+ 参与度与记忆摘要提示块。判定顺序与拒绝文案逐字不变；cfg/bot/socialV2 走取值器晚绑定。P62-R7：额度 fallback 补齐七项，`bridgeDailyUsage` 回落时也给全七项、`total` 由六类相加） |
| `src/pricing-window.js` | P62-R7：峰谷（错峰计价）纯逻辑。`peakWindowFor({provider, now, config})` → `{provider, peak, window, discount, reason, source, known, label}`；DeepSeek 默认工作日 09:00–12:00 / 14:00–18:00 高峰、其余（夜间/周末/法定节假日）空闲半价；`holidays` 默认空、空时按工作日窗口算（节假日未知宁可按高峰）；其他 provider 配 `peakWindows`/`holidays`，没规则 `known=false`；`override: 'peak'|'offpeak'|''` 手动覆盖。按主机本地时间（本项目 Asia/Shanghai），不读盘/不联网 |
| `src/bridge/sticker-store.js` | P61-R13：表情包本地知识库（`createStickerStore(deps)`：QQ 收藏表情同步 / 列表 / 图片字节 / 认知标注 / 收藏 / 群聊推荐；库文件读失败降级「只读不写」，绝不把损坏当空库回写；bot 走取值器晚绑定） |
| `src/bridge/main-glue.js` | P61-R13：`main()` 的三段胶水（`createMainGlue(deps)`：唤醒配置默认值/刷新/防永眠 + 会话初始提示词 `state/initial-prompts.json` + 记忆事件（短时记忆 / 记忆卡 inbox / 入站密钥提醒）；cfg/socialV2/selfNickname/selfUserId/primaryUin 走取值器） |
| `src/bridge/chat-support.js` | P61-R13：群目录与引用解析（`createChatSupport(deps)`：成员名片/成员集合/群资料/引用消息 + TTL 缓存 + 反馈与工具调用日志；引用归属校验与「fail-closed」语义逐字不变） |
| `src/bridge/routes/social-v2-*.js` | 二代读取/发送/等待/观察/表情/记忆/工具；P55 加 `social-v2-qq-note.js`（会话技巧） |
| `src/bridge/routes/subsystems.js` | `home_subsystem` / `home_command` 后端 |
| `src/tool-result.js` | P39 工具结果默认预算 / 截断 / 最近 N 条（共享纯函数） |
| `src/owner-delivery.js` | P41 交付纯规则：类型白名单/大小闸/路径锁/敏感名/artifacts 归一化/清单与限频（不读磁盘） |
| `src/owner-delivery-store.js` | P41 交付 IO：扫命令产物、真文件校验（realpath/魔数/大小）、`delivery.json` 读写、限频、启动补发 |
| `src/bridge/routes/owner-delivery.js` | P41 交付路由：`/api/socialV2/deliver`（QQ 工具）与 `/api/socialV2/deliveries`（仅控制台） |
| `src/mcp-snowluma-safe.js` | 主 MCP 服务（stdio，`serverName=genzai`）：`qq_*` / `home_*` / `bili_cli` / `web_search` / `web_fetch` / `qq_gateway_status`；注册期按 `GENZAI_TOOL_SCOPE` 过滤；P59：`bili_cli` 增可选 `token`（写命令必须）、`home_console_say` 增可选 `room`、`qq_gateway_status` 返回每通道一行 |
| `src/capabilities/*`（除已有 `catalog.js`）、`src/capabilities/adapters/`、`src/capability-tool.js`、`plugins/dsh-genzai-sim-agi/lib/capabilities/*` | P76-S2 能力内核：manifest 校验/注册表/健康/价格/确定性路由/统一信封/参数严格校验/整数微元三档额度纯算法；受信任发现/宿主单写者账本与恢复/工具回环（`host.json` + `x-capability-token`）/主人控制面（`/capabilities/*`，角色令牌 403 `CONSOLE_ONLY`）；工具 `home_capability`（仅 main，代际 16）。P76-S9 新增 `src/capabilities/cards.js#formatCapabilityCards`（能力卡生成器）、`service.js#capabilityCard()`/`list.card`/`declaredSources`、supervisor `ctx.capabilityCardFor` 与主循环提示旁路 `capabilityCard`；测试夹具在 `scripts/fixtures/capabilities/`，报告/证据在 `_work/P76/s2/`、`_work/P76/s9/` |
| `docs/cases/2026-12-20-p76-s9-orchestration.md` / `scripts/test-capability-cards.mjs` / `scripts/test-s9-scenarios.mjs` | P76-S9：场景路由指引（main-tools/main-checklist、`genzai-main` persona 源+生成 patch、`home_capability` 描述）、可复用跨能力工作流（观影→听音→文字、配音/唱歌、出图/出片、新软件查技巧→授权→操作→保存、文字整理）、能力卡提示注入与跨能力/权限/额度/隔离端到端回归（离线临时根+ffmpeg 合成视频+假适配器） |
| `docs/CAPABILITY-ADAPTERS.md` / `docs/templates/capability-adapter.{manifest.json,index.js}` / `examples/capability-adapters/{local.example.offline,software.example.notes}/` / `scripts/test-capability-adapters.mjs` / `plugins/dsh-genzai-sim-agi/src-ui/16z-budget-card.js` / `scripts/test-capability-budget-ui.mjs` | P76-S8：能力适配器标准 v1 正式规范 + 模板 + 两个不进生产发现的公开示例（模型离线回声可运行 / 软件只登记计划）+ 校验命令（81 断言）；共享「能力与额度」主人卡挂 7 个技能页（三档元↔微元精确换算、付费显式启用、暂停解除、脱敏账本、边界说明；只调用 `/capabilities/*` 主人接口）；离线 UI 测试 96 断言含 voice/capabilities 主人限定路由。旧 `extensions/`、`lib/extensions.js`、`lib/routes/extensions.js`、`旧扩展页标识` 已退场（备份/回退见 `_work/P76/s8/backup/extensions-20261219T173239Z/MANIFEST.md`） |
| `src/bili-cli.js` / `src/bili-cli-images.js` | B站 CLI 白名单（不经过 shell）/ 看视频回图规则（缓存根内、真 jpg-png、≤1.2MB、≤2 张）；P59 加 `BILI_CLI_WRITE_COMMANDS` / `isBiliWriteCommand`（子命令感知，本地草稿/额度不算写）与 `biliCliEnv`（注入 `GENZAI_CHARACTER_ID`） |
| `src/mcp-paint-server.js` | 画画 MCP 服务（stdio，`serverName=paint`）：`paint_status` / `paint_image` / `paint_video` / `paint_music` |
| `src/tool-scope.js` | 工具面唯一真源：两种前缀（`mcp__genzai__*` / `mcp__paint__*`）、名单、按 profile 隐藏与白名单（P73 加 `wechat` profile、18 个 `wx_*` 工具名单、`wechatAllowedToolFor` 与 `WECHAT_ALLOWED_HOME_TOOL_NAMES`；代际见 `PROJECT-STATE.md`）；规矩见 [`TOOL-NAMING.md`](TOOL-NAMING.md) |
| `src/context-handoffs.js` | P39 交接日志（plugin/bridge 两份）+ 近 7 天会话寿命汇总 |
| `src/paint-status-view.js` | P39 画画状态摘要（`paint_status` 默认，原始全量走 `detail`） |
| `src/paint-media.js` / `paint-jobs.js` / `paint-store.js` / `paint-library.js` / `paint-trash.js` / `paint-media-tools.js` | P43 画画 v2 纯逻辑：多媒体归一/任务与幂等/运行态迁移/作品库索引/回收站/缩略图与媒体探测 |
| `src/subsystems/` | 七子系统开关、会话、权限、命令表、信箱、交接（多槽）、工作区、记忆申请/遗忘 |
| `src/memory-write-service.js` / `memory-clarity.js` / `memory-digital-life.js` | 记忆唯一写入口 / 清晰度 / 数字生命卡 |
| `src/memory-window.js` / `memory-inject-view.js` / `memory-index-check.js` | P58 记忆三件套：最近记忆宽窄窗（间隔/跨天/无限额回退，纯逻辑）、三数（占用/正文 token/进上下文 token，只读）、索引体检与修复（先备份再重建，只读） |
| `src/inner-inject.js` / `inner-history.js` | P58 内心注入：首启块（≤450 字）+ 指纹变化项（≤250 字）/ 7 天情绪情感快照（按天去重、90 天裁剪、只进页面） |
| `src/skill-hint.js` | P58 书单/场景注入选择：预算（首轮 7 本 / 触发 3 本 / 整块 ≤400 字）、每会话每本一次、6 小时冷却、`whenToUse` 优先 |
| `src/subsystems/request-character.js` / `foreground.js` / `identity.js` | P58 多角色正确性边界：按会话令牌逐角色反解（B 不写进 A 目录）/ P60-R8 前台解析兼容入口（`readFleetForeground` + `resolveForegroundCharacter`，行为与 P58 逐字相同）/ **运行身份唯一解析**：`fleet.foregroundId` → 校验角色存在且 `enabled === true` → 否则回退 `current.json`；fleet 缺失/坏 JSON = 旧行为；带 epoch |
| `src/character-persona.js` | 角色包存储层；P60-R8：`readCurrentCharacter()` 走 `identity.js` 的唯一解析（所有“当前角色”读的根）；`readStoredCurrentCharacter()` 保留 current.json 原值给写路径/epoch；`writeCurrentMirror()` 只写镜像（迁移/回滚用，不递增 epoch） |
| `src/memory-search.js` | P52 检索纯模块：停用词/单字、时间词翻日期、别名、字段权重 × 新近度、同事件合并（无 IO） |
| `src/memory-recall.js` | P62-R8 主动回忆纯模块：`planRecall` 用 `tokenizeQuery` + `scoreLongRecall` 做词法粗筛，可选 `embedding` 只重排词法前 20 条（超时/报错/无 provider 退词法）；去重 + 同事件合并 + `canSeeScope` scope 过滤；输出 1–3 行指针（日期/标题/id/为什么相关），预算内**不注入正文**；不读盘/不联网 |
| `src/qq-promise.js` | P52 QQ 承诺检测/收盘拦截判定（纯函数；只主人私聊；不新增工具） |
| `src/memory-consolidation.js` | P52 整理层草稿 + 认识层写回：有界取材 / 本地模型 JSON / 草稿 `_work/consolidation` 30 天 / 幂等 apply / 旧 `self-view` 备份（不新建记忆层） |
| `src/console-chat.js` | P46 控制台纯规则：记录归一/打码/时间/截断/去重键/思考用时（不读磁盘） |
| `src/subsystems/console-inbox.js` | P46 控制台收件箱：宿主写、主循环 wait 取；原子写/锁/上限 20/TTL 24h |
| `src/subsystems/console-inbox.js` | P46 控制台收件箱：`<角色>/subsystems/console-inbox.json` 追加/取走/标记/上限 20/TTL 24h；主循环 wait 的 `console` 事件从这里取 |
| `src/local-text-tool.js` | `home_local_text` 角色工具的宿主小客户端（读 host.json / 调独立接口） |
| `src/mobile-delivery-tool.js` | P56 `home_mobile_send` 的宿主小客户端（读 `<数据根>/mobile-api/host.json` / 调回环接口；无路径参数） |
| `src/mobile/crypto.js` / `protocol.js` / `pairing.js` / `cache-crypto.js` | P56 同构协议四模块（X-Wing/Ed25519/HKDF/XChaCha、握手/信封/窗口/撤销通知、QR/pairCode/指纹/名称清洗、P59 手机缓存加密）；禁止 `node:*` |
| `src/mobile/policy.js` / `frames.js` / `rooms.js` / `groups.js` / `store.js` | P56 私网/限流/Origin/动作白名单；SSE 帧；房间/设备/游标（P57-R9 起用户文案统一「我的设备」）；P59 群房间/成员/设置/拒绝码纯逻辑；Node-only 存储（DPAPI/原子写/墓碑/审计/路径守门/保留清理） |
| `src/memory-access.js` / `memory-forget.js` | 跨会话申请/授权 / 关键记忆遗忘 |
| `src/memory-labels.js` / `memory-diary.js` | P77-FIX2：记忆显示名纯映射（微信会话键 → 微信 · 主人/群名/私聊/群聊，超长截断；审批申请方短名；不改存储键）/ 日记真源判定与每日提醒计划（本地日、只读长时层；`DIARY_REMINDER_TEXT`） |
| `plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/diary-reminder.js` | P77-FIX2：主循环 2 秒节拍上的「今天还没写日记」提醒（每天最多一次、写进主循环 console-inbox `origin=spontaneous`、状态记 `lastDiaryReminderDay`、睡着/回合中不打断、不打扰主人） |
| `src/prompt-segments/`（`index.js` + `global/main/qq/wechat/bili/work/paint/spine.js` + `seg.js` + `layouts.js`） | P62-R4 把 100 段正文/定义从 `prompt-modules.js` 只搬不改外置；P62-R5 把九节布局（`SPINE_SECTION_ORDER` / `SPINE_SECTION_IDS` / `SPINE_LAYOUTS` / `DEFAULT_LAYOUTS`）外置到 `layouts.js`（只搬不改）；P73-S2 追加 `wechat.js`（微信 18 段）并把 `wechat` 加进 `SPINE_LAYOUTS`/`DEFAULT_LAYOUTS`；顺序/字段/正文由 `scripts/test-prompt-segments.mjs` + `scripts/fixtures/prompt-segments-100.json` 逐段等价钉住（P73 前 100 段不变）与 `scripts/test-wechat-prompt.mjs` 钉微信面 |
| `src/prompt-modules.js` / `prompt-modules-store.js` / `prompt-types.js` / `prompt-compose.js` / `prompt-plan.js` | 提示词段 v4 入口：注册表版本/公开 API/列表/CRUD/门禁/语言模式（registry **42**，**130 段**，七面九节；类型分布见 `PROJECT-STATE.md`；微信 18 段、默认布局 26 段）；store 归一/迁移/读写/备份/有效内容解析在 `prompt-modules-store.js`（P62-R5 只搬不改，快照 `scripts/fixtures/prompt-modules-store-migration.json`；P73 加 39→40：旧 store 补 `wechat` 默认布局、保留旧覆盖/定制、写前备份 `prompt-modules.v39.bak`；P80 加 41→42：只给旧 store 补 `game` 布局）；段元数据含 `turn`（first/continue/both）；段正文在 `src/prompt-segments/`；旧迁移链不再被运行时 import，见 `scripts/legacy/` |
| `src/prompt-scenarios.js` | P55-R8 六面场景；P80 起 **34 个场景**（main 2 / qq 5 / wechat 5 / bili 11 / work 6 / paint 1 / game 4）+ QQ reason 映射 + `wechatSceneForReason`（微信 5 场景：first/continue/called/command/catchup，默认被叫，未知非空原因闭合到被叫）；纯逻辑无 fs |
| `src/qq-notes.js` | P55-R5 每群/每私聊一份 Markdown 技巧文件（`data/characters/<id>/qq-notes/`，8KB/200 条、原子写、删除归档、索引自愈）；`read/write/append/remove/list/renderPromptLine` |
| `src/bridge/routes/social-v2-qq-note.js` | P55-R5 技巧文件路由：`GET/POST /api/socialV2/qq-note`；QQ 只能读写同 key（异 key 403 `QQ_NOTE_SCOPE`）、主循环可跨 key、控制台只读；`{ok:false,code,error,hint}` |
| `src/preset-sections.js` / `preset-overrides.js` / `preset-yaml.js` | 系统预设小节/覆盖/`!!js` |
| `src/skills.js` + `skill-*.js` | 技巧库 v4：书号/读者/标签/书单/搜索/申请/汇报/小程序校验 |
| `src/language-modes.js` | QQ/B站语言模式（按功能标签取用） |
| `src/relay-policy.js` / `relay-takeover.js` | QQ 主人私聊传声筒（8 秒/90 秒/状态文件） |
| `src/owner-presence.js` | B站主人私信在场（30 分钟 TTL） |
| `src/identity-anchor.js` | 指针身份锚点（≤400 字） |
| `src/integrity.js` | 本体文件指纹：扫描范围/基线/与发布清单比对 |
| `src/state-acl.mjs` / `security-events.js` | ACL 收紧 / 安全事件唯一写入器 |
| `src/data-inventory.js` / `log-content-policy.js` | 数据分组 / 日志内容开关 |
| `src/model-capabilities.js` / `dsh-provider-routes.js` | 模型图片能力 / 分系统 provider 路由 |
| `src/dsh-health.js` | 旧全局 MCP 清理 / preset 直连 MCP 检查 |
| `tools/bili.mjs` | B站 CLI（44 条命令 + help；B站只能走它） |
| `tools/lib/video/{source,adapters/bili,adapters/local,pipeline,output,store,history,subtitles,watch-cli}.mjs` | P53-R3 视频核心：adapter → pipeline → 输出；B站 只在 `adapters/bili.mjs`；`store.mjs` 是新/旧数据根唯一入口（`GENZAI_VIDEO_LEGACY=1` 回旧根）；`watch-cli` 是 bili-watch/video-watch 共用薄壳 |
| `tools/lib/video/{models,asr-sensevoice}.mjs` | P53-R2 模型/二进制清单（只读探测，不下载）/ SenseVoice 常驻 websocket server（8766、隐藏窗口、空闲 10 分钟停、CLI 30s 切窗兜底） |
| `tools/lib/video/{audio,asr,asr-cache,asr-qwen,listen}.mjs` | P53-R7 本地耳朵：ffmpeg 16k 抽音频/切窗/临时目录、provider 编排（auto/SenseVoice/Qwen、VAD、时间轴、缓存、失败不上云）、`data/video/asr` 缓存、Qwen 边车 `/asr`、`video listen` |
| `tools/lib/video/asr-cloud.mjs` | P53-R8 云端升级位：DashScope `qwen3-asr-flash`（OpenAI 兼容）、key 只读 `GENZAI_ASR_KEY`、默认 0 出网、按秒记账 `data/video/usage.json`、错误脱敏 |
| `tools/commands/video-listen.mjs` | P53-R7/R8 `video listen` 薄壳（只转写；`--from/--to/--provider/--kind/--json/--no-cache`） |
| `tools/video.mjs` / `src/video-cli.js` | P53-R3 `video_cli` 总入口（status/watch/listen/music/identify/library/help）与白名单/超时/输出/回图；只给 main/bili，`bili_cli` 不变 |
| `tools/lib/frame-plan.mjs` / `video-source.mjs` / `frames.mjs` | 看视频：时间规划（纯函数）/ 取直链与流式下载 / ffmpeg 抽帧拼图 |
| `tools/lib/scene-scan.mjs` / `video-scan.mjs` | P47 分镜场景扫描：HSV 切点纯函数 / ffmpeg rawvideo 扫描、窗口 `-ss/-t`、本地 `ffmpeg -i` 探针 |
| `tools/lib/storyboard-plan.mjs` | P47 分镜纯算法：42px token / 格数密度 / 分格吸附 / 短格合并 / 档位 / 行打包 / 默认档 |
| `tools/lib/storyboard-render.mjs` / `bitmap-font.mjs` | P47 分镜渲染：raw 帧 cover 裁切、Buffer 拼图、1px 缝、5×7 编号、JPEG/PNG |
| `tools/lib/subtitle-source.mjs` | P47 字幕：B站 官方/AI（WBI） + 本地 srt/ass/vtt/json + 逐格对齐 + INDEX + SUBS 行中点取样 |
| `tools/lib/local-video.mjs` | P47 本地视频：`<数据根>/videos/` 白名单/目录内/lstat/大小时长/Sidecar；P49 回收站统计/清理 |
| `tools/lib/scan-cache.mjs` / `sequential-frames.mjs` / `zoom.mjs` | P49 扫描缓存（key/7 天/2000→1800/损坏当 miss）/ 单次顺序取帧（板+字幕条，32–240s，失败回退逐点）/ 单帧放大选格·角标·分辨率与命名 |
| `tools/commands/bili-watch.mjs` / `debrief.mjs` | 看视频命令：默认分镜、`--uniform` 旧九宫格、`--local/--list-local`、窗口扫描、`--at/--cell/--hd`、`INDEX/SHEET/SUBS/LINES/AT` |
| `tools/commands/cache.mjs` | 缓存运维：shots 保留期、`--scan` 清 `scan-cache`、`--days N`、`--legacy`、`videos/.trash` 保留期 |
| `src/vendor/tiny-pinyin.js` | 中文/拼音搜索（MIT） |

## 4. 数据（`data/`）

```
data/
├── config.json / bridge.json / bili.config.json   三份配置（密钥只写“已配置”）
├── hard-boundary.md                               所有系统共用硬边界（可改/可空）
├── characters/<id>/                               角色包
│   ├── character-card.json / inner-state.json
│   ├── profile.json / avatar.<ext>（P59 对外资料：displayName/signature/avatar/qq.account/bili.accountControl；P73 加 wechat.account = ta 的小号 wxid，留空=未绑定；读不创建、写前备份、原子写）
│   ├── inner-history.jsonl（P58 7 天情绪/情感快照，一天一行、留 90 天）
│   ├── prompt-modules.json（v4，registry 42）/ preset-overrides.json
│   ├── skills/（index/numbers/meta/shelves + 正文）
│   ├── qq-notes/（P55-R5 会话技巧：`group-<群号>.md` / `private-<QQ号>.md` / `_index.json` / `_archive/`；每个群/每个私聊一份，第一次写入才创建）
│   ├── wechat-notes/（P73-S5 微信小抄：每会话一份 Markdown + `_index.json` / `_archive/`；原子写、删除先归档；第一次写入才创建，不进 git）
│   ├── memory-v2/（短时/长时/关键/数字生命卡/清晰度/申请；P46 控制台记录 console-log.jsonl）
│   ├── subsystems/memory-access.json
│   ├── subsystems/delivery.json（P41 交付：已发/失败/限频；删掉会自动重建）
│   ├── subsystems/self-work.json + self-work-log.jsonl（P62-R12 自选任务队列/窗口/汇报水位 + 审计日志；默认关时不存在）
│   ├── snapshots/（自动/手动/切换前）
├── state/                                         桥接运行态（会话/唤醒/日志/令牌/安全事件）+ P58 `fleet.json`（角色名册：`foregroundId`/`maxConcurrent`/每角色 enabled·心跳·分账；删掉或 `maxConcurrent=1` 即回单实例）+ P59 `qq-channels.json`（每通道运行态：打码 uin/端口/在线/最近错误/issues，**无 token**）、`self-identity-<uin>.json`（每通道自我身份；旧 `self-identity.json` 仍是主通道副本）+ `self-work-active.json`（P62-R12 自选回合进行中标记：会话 id/角色/taskId/TTL 10 分钟 + 回合进行中每 30 秒续期；宿主写、工具守卫读，删掉即恢复普通工具面）+ `backups/`（旧会话键/outbox 迁移备份）+ P73 微信：`wechat-sessions.json`（会话映射，独立于 QQ 的 sessions.json）、`wechat-runtime.json`（游标/去重/未读等运行态）、`wechat-tool-tokens.json`（会话令牌，0600）、`wechat-moments.json`（朋友圈手动/每日计数/去重/未知锁，0600）；均不进 git
├── wechat/                                         P73 微信运行数据（**默认关 + 真机首次运行后才会创建，当前不存在**）：`helper.json`（小助手端口/令牌/pid，0600，不进日志/git）、`helper.json.lock`、`media/{images,stickers,received,voice-out,vision-cache}/`（受控媒体库 + 各自 index.json）、`media/vision-cache/`、`moments/latest.json`（朋友圈只读快照，不写聊天记忆）、`outbox.json` + `outbox-payloads.json`（元数据无正文 / 未终态待发正文 0600）、`audit.jsonl`（白名单字段，无正文/令牌/wxid）、`voice-transcripts.json`（ASR 缓存 ≤200 条，0600）、`logs/`；全部不进 git，不整删
├── backups/                                       迁移/写入前备份
├── runtime/ bili/bin/                             可重建缓存 / Electron 桌宠运行时（`runtime/electron-v45.0.0/`）
├── pet/                                           P67 桌宠数据：settings.json（原子写，P67 段 interaction/autonomy/eyes/skin；默认 scale=0.9/autoStart=true；P70 本机 skin.id=genzai-v4/backend=hybrid，代码不硬编码）/ state.json（位置/地面）/ lines.json / motions.json / audit.jsonl（只 {at,action,result}）/ logs/ / shots/（默认无，≤20 张打码图）/ packs/aboutme/（非商用帧包，不进 git）/ packs/genzai-v4/（P70 22 条帧包 + manifest + .bake，不进 git）/ skins/ds-whale-girl/（A8 skin.json schema2，运行期）/ skins/genzai-whale/（P68 帧包皮肤，运行期）/ skins/genzai-v4/（P70 混合皮肤 + preview.png，运行期）/ models/ds-whale-girl/（A8 模型）/ models/genzai-whale/ / models/genzai-v4/（P70 Live2D 模型，贴图运行期 2048/256，不进 git）/ whale/（P70 水彩鲸 3 文件，旧矢量回退；不进 git）/ core/（Cubism Core，专有，不进 git）/ tmp/（前台/OCR helper 临时目录）；chat/ 聊天历史保留，旧 app 已退役
├── video/                                          P53-R4 视频新根：shots/（分镜/字幕/扫描缓存，默认）、videos/（本地视频 + .trash）、asr/（R7 台词缓存 + R9 speakers/）、subs/、music/（旧根，P54-R8 后只读回退）、logs/、tmp/、usage.json；P54 加 qa/（问答缓存/关键帧）、clips/（高光 clip/cover/meta/trash）、library.json（片库/合集/scans）
│   └── .migration.json                             P53-R4 迁移标记（migratedAt / copied / skipped / conflicts / manifest）
├── music/                                           P54-R8 音乐新根：tags/<hash>.json（BPM/调性/人声/情绪/乐器/流派/场景）、notes.jsonl、acoustid-cache.json、usage.json、tts/（P54-R11 念笔记缓存）；.migration.json 记录复制来源
├── mobile/                                          P56 手机网关（默认关闭；开启后才创建）：server-keys.json（DPAPI/回退）、devices.json（无 IP）、audit.jsonl（512KB 轮转）、uploads/<日期>/（30 天）、outbox/<id>/（7 天）、tmp/、app/（P57-R8：genzai-<版本>.apk + version.json + keystore/口令；不进 git）；P59 加 groups.json（房间/成员/设置，原子写+备份）、groups/<roomId>/messages.jsonl（512KB 轮转/90 天）+ audit.jsonl；删整目录 = 重置配对 + 没有群（但会连带删掉 app/ 的签名钥匙）
├── shots/                                         旧 B站 缓存（R4 迁移后保留作 legacy 回退，默认不再写）
├── videos/                                        旧本地视频（同上；P49-R6 起上传/删除写新根）
└── logs/                                          运行日志
```

- 位置只由 `src/data-home.js` 解析（env → 门牌号 → `data/.genzai-home.json` → 旧布局）。
- P73 微信数据：`data/wechat/`（helper 运行态/受控媒体/朋友圈快照/outbox/审计/ASR 缓存/日志）与 `data/state/wechat-*.json`、`data/characters/<id>/wechat-notes/`；**全部不进 git/发布包；当前 `data/wechat/` 尚未创建（真机运行后才会出现）**；回滚不删这些，只关开关/停小助手/还原配置备份。
- 视频读写根：`data/video/` 优先；旧 `data/shots`、`data/videos`、角色 `bili/watch-history*` 保留回退；`video.preferNew=false` 或 `GENZAI_VIDEO_LEGACY=1` 读写全回旧根（同一套 `plugins/dsh-genzai-sim-agi/tools/lib/video/store.mjs`）。
- 显存租约：`data/state/gpu-lease.json`（当前租约，`lease:null` = 空闲）；事件 `data/video/logs/gpu-events.jsonl`（512KB 轮转 `.1`，不含 token/key）；只由 `lib/gpu-lease.js` 读写。
- `data/mobile/app/`（P57-R8 起存在）：`genzai-<版本>.apk` + `version.json` + `keystore.jks`/`keystore.pass`/`signing.properties`；只进数据根、不进 git；**删它 = 丢掉安卓更新签名钥匙**，别为了重置配对去删。
- `~/.dsh/surfcore` 只是指向 `data/` 的传送门；`state/` 指向 `data/state`。
- **不要**把 `data/` 放进 git/发布包；不要整删。

## 5. 安全与同机

| 文件 | 作用 |
| --- | --- |
| `src/security-policy.js` | 唯一硬闸（外网可达才拦；unknown 标注） |
| `src/exposure-check.js` | 本机非回环地址 + TCP 试连（5 分钟缓存） |
| `plugins/.../lib/security.js` | 安全报告（完整性/ACL/外网/密钥/日志/扩展/事件/攻击面） |
| `plugins/.../lib/security-runtime.js` | 外网探测缓存、硬闸、开发者模式、安全事件 |
| `plugins/.../lib/security-state.js` | 开发者模式/临时放行的持久化 |
| `scripts/check-legacy-runtime.mjs` + `scripts/lib/legacy-runtime-check.mjs` | 只读检查旧插件/旧数据目录/3100/3000 |
| `scripts/test-single-instance-guard.mjs` | 上述检查的回归 |
| `scripts/test-pwsh-safety.mjs` + `scripts/lib/safe-temp.ps1` | P50 防复发静态门禁（只读自动变量赋值 / 递归删除护栏 / 递归强删没有 `-LiteralPath` / `format`·`takeown`·`icacls /grant`；`--scan <dir>` 可扫任意目录）与 PowerShell 临时目录 helper（`genzai-*` 派生 + 断言 + 删前打印 + 只用 `-LiteralPath`） |
| `scripts/test-bili-media-route.mjs` / `test-bili-videos-route.mjs` | P49-R6 路由安全回归：媒体双根守门/穿越/符号链接/扩展名/8MB/no-store；本地视频上传/重名/超限/删除/撤回/缓存统计（24 + 41 项） |
| `scripts/lib/dsh-home.mjs` + `scripts/test-dsh-home-paths.mjs` | 数据根解析（`DSH_HOME` 优先，回落 `~/.dsh`；与 `src/data-home.js` 同源）与其门禁（8 处 preset MCP args / 7 个生成 patch / 子进程真跑） |
| `scripts/lib/bridge-src.mjs` + `scripts/test-bridge-import-direction.mjs` + `scripts/test-bridge-send-exit.mjs` | P60-R5/R6/R7 + P61-R11：读「`bridge.js` + 已拆出去的各块」全文的测试 shim（拆块后锚点仍找得到，断言不用改）/ 依赖方向门禁（`src/bridge/**` 不得反向 import `../bridge.js`、不得 import `plugins/**`；块间白名单 + bridge.js 入口边）+ console-boot 装配边界（34 工厂 / 请求处理器入参 / 133 条路由）+ channel-health 工厂边界（`start/stop`、`snapshot` 等接口、bridge.js 只装配一次、成败回调接线）+ config-io 工厂边界（12 个配置 IO/loadConfig 出口、bridge.js 只装配一次、不再定义那几个函数）+ roles / send-guards 工厂边界（清单/校验/预设 + 鱼群/额度闸门出口、bridge.js 只装配一次）+ sticker-store / main-glue / chat-support 工厂边界（表情库 / 唤醒配置·初始提示词·记忆事件 / 群目录与引用解析；bridge.js 只装配一次）/ 发送唯一出口门禁（`onebotSend(` 只许在 send-chain.js、模块导出与工厂返回白名单、bridge.js 只装配一次） |

## 6. 安装/发布

| 路径 | 作用 |
| --- | --- |
| `dist/installer/install.mjs` | 安装器；`--check` 只检查，含同机共存提示 |
| `docs/ANDROID-APP.md` | P57-R6–R8 安卓壳指南：安装/更新/卸载/权限/指纹锁/华为小米注意/签名与排障；P65-R17 补 §5.1 `GenzaiShell` 保存桥（分块/32MB/`Download/GENZAI`/26–28 回落/不加权限） |
| `docs/MOBILE.md` / `docs/MOBILE-PROTOCOL.md` | 手机端用户指南/安全模型/诚实限制（§5 共 36 条）/数据/排障 + 协议 `v:1` 动作/字段/错误码/HTTP 头（P65：`group.*`、`file`、`works.*`、`profile.detail`、`tailscale`、静态 no-cache/ETag） |
| `docs/MOBILE-UI.md` / `docs/MOBILE-THEME.md` | P65-R1 手机端视觉规范（间距/字号/圆角/控件高/气泡/状态色/卡与空态口径）+ P65-R3 主题包 JSON 字段表/校验规则/给 AI 的提示词模板 |
| `scripts/test-android-shell.mjs` | P57-R7/R8 安卓壳静态门禁（Manifest 权限/cleartext/导航白名单/生物识别/WebView/自更新/APK 版本） |
| `scripts/release-manifest.mjs` | 从 git 对象生成/校验发布清单 |
| `scripts/git-mirror.mjs` | P60-R17 本地裸仓库镜像：默认 `--check` 只读比对 `<本机路径>` 与工作区 HEAD/refs（0 差异 exit 0）；`--apply` 才 `git clone --mirror` / `remote update --prune`；不 push、不加远端、不碰工作区 |
| `scripts/upgrade-prompt-modules.mjs` | P55-R10/R10c 离线升级旧角色 store：`--dir <角色目录> [--dry-run|--apply|--verify]`；支持 v6–v39（先走旧链到 38 再 30→39）；写前 `.pre-p55.bak`，失败不改原文件 |
| `scripts/legacy/` | 历史归档（不进全量 gate，手动跑；见 `scripts/README.md` §历史归档）：P55-R10c 的旧迁移链（9 个 `prompt-legacy-v{28,30..37}.js`、5 个旧迁移 helper、22 个旧迁移测试、v38 快照、`prompt-migrations-v6-v38.mjs`）+ P60-R15 的 7 个 A 类一次性迁移/校验脚本 + P69-R18 的 9 个无引用/手工入口脚本（`probe-*`、`check-session-integrity`、`cleanup-stale-commands`、`diagnose-acl`、`verify-persona-config`、`release-manifest-workspace`）+ P75-S8 归档的 2 个探针入口（`probe-tools.mjs`、`probe-bili-card-formats.mjs`；`probe-auth.mjs` 因被 `clean-dead-workspaces.mjs` import 留在 `scripts/` 顶层作助手）；共 51 个 `.mjs`，相对路径已按 `scripts/legacy/` 调整 |
| `scripts/link-data-portal.mjs` | 建 `~/.dsh/genzai` 传送门（默认 dry-run；旧 `surfcore` 不动） |
| `scripts/cleanup-work.mjs` | `_work` 瘦身（默认 dry-run；保留清单之外进回收站） |
| `scripts/ollama-check.mjs` | 只读检查本机 Ollama（版本/模型/已加载/路径/用户环境）；P37 |
| `scripts/analyze-tone.mjs` | P52-R12 非门禁语气体检：扫 `console-log` + `short-term` 的 self 文本，统计百句八股/top 词/按日，写项目外 `_work/P52/tone/`（不改写、不调模型） |
| `scripts/legacy/backfill-bili-short-bv.mjs` | P52 一次性迁移（P60-R15 归档）：旧 `key=bili` 观看记录按标题+本地日匹配 `watch-history` 补 `｜BV…｜UP…`；默认 dry-run，`--apply` 前备份、锁内原子写、id/at 保留 |
| `scripts/backfill-bili-short-content.mjs` | P52-F5 一次性迁移：给已有 `｜BV` 的旧 B站 观看短时补 `｜看点…`（字幕 1–3 句，噪声过滤；无字幕按 cellCount 写“画面 N 格分镜”；无内容跳过）；默认 dry-run，`--apply` 备份、锁内原子写 |
| `scripts/legacy/cleanup-stale-commands.mjs` | P52-F4 僵尸命令清理：running 无心跳 >24h → cancelled，保留 goal/result；默认 dry-run，`--apply` 先备份 `commands.json`（P69-R18 归档到 legacy） |
| `scripts/legacy/verify-p52-r15.mjs` | P52-R15 只读体检（P60-R15 归档）：重启后检查 0163/旧 QQ running、B站 primed 34、mainPromptDay、qq-checklist 旧口径、整理草稿 source、旧 B站 看点、bili-memory 身份；失败只提示、不改数据 |
| `scripts/check-old-tool-names.mjs` | P40 只读体检：`data/` 与 `~/.dsh` 缓存里还剩多少旧工具名（只报告，不改数据） |
| `scripts/legacy/migrate-p58-card-trim.mjs` | P58 角色卡瘦身迁移（P60-R15 归档到 legacy）：默认只读试运行（已填/已填冷门/将隐藏 N 项/迁移后可见），`--apply` 才写——先备份 `characters/<id>/backups/character-card-<时间戳>.json`，只改 `removedFields`（并集、不删已有项、不清值），写前断言其余键一字未动；幂等；`--id/--all/--json` |
| `scripts/prune-data-backups.mjs` | `data/backups` 一次性清理（每类 10 份；默认 dry-run；先移回收站） |
| `scripts/release-build.mjs` / `scripts/release-excludes.mjs` | P77-S2 发版构建唯一入口：从干净 git 提交对象生成完整发行 zip、包内/包外更新清单、SHA-256、构建回执与候选说明（默认写工作区 `../_work/P77/release/<版本>/`）；排除表单一来源（数据/配置/依赖/模型/证据/缓存）；不读工作区、不打 tag、不发布 |
| `plugins/dsh-genzai-sim-agi/lib/release-engine.mjs` / `release-zip.mjs` | P77-S2 更新状态机（check/download/verify/staged/apply/rollback、开发工作区拒绝、无源 unconfigured、失败回执）与 zip 安全解析/生成（路径穿越/符号链接/大小上限/逐文件 sha256） |
| `src/install-record.js` / `scripts/lib/release-transaction.mjs` / `scripts/apply-update.mjs` | P77-S2 安装记录（`.genzai-install.json`：版本/installId/source，区分发行版与开发工作区）+ 更新事务（备份→替换→验证→失败回滚/保留备份；替换在 DSH 完全退出后由独立进程执行） |
| `release/install-manifest.json` | 发布文件指纹（生成物；文件数以 HEAD 清单为准） |
| `start.bat` / `start-with-dsh-port.bat` / `restart.bat` / `停止QQ机器人*.bat` | 桥接启动/重启/停止；`start-with-dsh-port.bat` 只是 `start.bat` 的参数包装（启动循环/失败计数/提示只在 `start.bat` 一处） |
| `.github/workflows/ci.yml` | Windows + Node 22 全量门禁（R3 新增） |

## 7. 可删/不可删

| 路径 | 能删吗 |
| --- | --- |
| `data/` | **绝不能整删**；角色/记忆/配置都在这里 |
| `data/state/` | 不建议；删了丢会话映射、日志、用量 |
| `plugins/.../lib/client.js` | 不能手删/手改；由 build 生成 |
| `assets/deepseek娘.png` | 不能删（self-image 接口读） |
| `roles/` | 不建议；旧人格卡还会被迁移 |
| `examples/` / `dist/` / `release/install-manifest.json` | 保留（模板/安装器/发布校验） |
| `state/` junction | 保留（兼容路径） |
| `_work/`（项目内） | **工作子系统的工作区**（`allowedRoots` 默认 `_work`），不放开发证据；证据写项目外 `../_work/` |


> P72-S9（2026-12-18）：`assets/pet-character/flash/`、P68 旧 loose 源、`pet-app/assets/models/whale-maid/` 已归档到 `_work/trash-2026-12-18/P72-legacy-art/`（P75-S8 起整个 `_work/trash-2026-12-18/` 已留档冷存到 `E 盘冷档 genzai-backup/P75/2026-12-19\_work\trash-2026-12-18\`，见工作区 `_work/ARCHIVED-P75-S8.md`）；活跃素材源为 `assets/pet-character/{v4,flash-next}/`，运行期 pro `data/pet/{packs,skins,models}/genzai-v4`、新 flash `data/pet/packs/flash-next`、水彩鲸 `data/pet/whale`。详见 docs/PET-ASSETS.md P72-S9 段。

## 8. P74-S7 新增/变更文件（R20–R24）

- `src/prompt-daily.js`：按角色×常驻面×本地日注入账本（持久/原子写/备份；`promptDaily.enabled=false` 回退）。
- `src/role-runtime/tool-visibility.js`：工具能力开关/退役/聊天面过滤纯函数（与 tool-scope、MCP 注册期、守卫、预设指纹同源）。
- `src/work-ledger.js`：轻量工作台账（checkpoint，`subsystems/work-ledger.json`，备份/预算/隔离/注入）；`src/prompt-compaction.js`：DSH compaction-basic 提前压缩策略计算/校验（不重造摘要）。
- `scripts/migrate-prompt-p74.mjs`：registry 41 与旧角色 6 段自定义迁移（预演/备份/个人补充保留/幂等）；`scripts/test-prompt-daily.mjs`、`test-prompt-p74.mjs`、`test-tool-visibility-p74.mjs`、`test-context-p74.mjs` 新门禁；案例 `docs/cases/2026-12-19-p74-s7-context-tools.md`。
- `dsh/agent-presets/*/agent.cordis.yml`：常驻面 compaction-basic 提前压缩配置；QQ/微信移除 native ask/todo；生成物 `plugins/dsh-genzai-sim-agi/presets/*.patch.yml` 已重建。

## 9. P74-S10 R31/R32 新增/变更文件（架构交付、全量 QA、验收包）

- `docs/architecture/P74-role-runtime.mmd`：注册表驱动的 Mermaid 架构源（生成物；分组 + 逐组事件连线标签；勿手改）。
- `docs/architecture/P74-role-runtime.svg` / `docs/architecture/P74-role-runtime.png`：同一模型的矢量海报与光栅图（宽 3200；PNG 由 `scripts/render-role-architecture.py` 用 PIL 从布局 primitives 画出；均勿手改）。
- `docs/ROLE-RUNTIME-RELATIONS.md`：关系表（§1 事件 / §2 记忆分类与读者 / §3 工具能力 / §4 提示词层与面 / §5 页面 / §6 状态 / §7 横切铁律→守门代码→测试；生成物）。
- `scripts/gen-role-architecture.mjs`：生成器 + `--check` 校验 + `--out-dir`（测试幂等）；输入只读 `src/role-runtime/*` + `src/subsystems/catalog.js` + `src/capabilities/catalog.js`；`collectFacts/nodeSpecs/laneSpecs/buildMermaid/buildRelations/buildLayout/renderSvg/validateDelivery` 可被测试复用。
- `scripts/render-role-architecture.py`：PNG 光栅器（Pillow + 本机中文字体；不联网/不读 data）。
- `scripts/test-role-architecture-delivery.mjs`：架构交付门禁（与生成器输出逐字节一致、关系表分行集合=注册表、Mermaid/布局逐 id 覆盖、漏登记/多行/重复/伪图负例、SVG/PNG 尺寸、两次 CLI 渲染幂等、证据路径存在、manifest 登记）；已登记 `scripts/tests.manifest.json`。
- `docs/cases/2026-12-19-p74-s10-architecture-close.md`：S10 R31/R32 案例（架构交付 + 全量 QA 收口）。
- `docs/ROLE-RUNTIME.md` §11/§14、`docs/ARCHITECTURE.md` §3.3 与顶部指针、`docs/DECISIONS.md` D-100–D-107、`CHANGELOG.md` 未发布 P74 段、`docs/SESSION-BRIEF.md`、`docs/cases/README.md`、`docs/README.md`、`docs/STANDARDS.md`、`docs/SUBSYSTEMS.md`、`docs/PROMPT-SPEC.md`、`docs/WECHAT.md` 同步 P74 收口口径与指针。
- 开发证据/验收包（项目外）：`_work/P74/s10/{R31.md,R32.md,STATUS.md}`、`_work/P74/s10/R32-audit-final.log`、`_work/P74/s10/shots/`、`_work/P74/ACCEPT.md`、`_work/P74/RESTART.md`。

## 10. 大文档拆分状态（D5-C1 / P75-S8）

> 口径：`docs/` 根级 >60KB 的大文档由本表登记「归属 / 是否待拆 / 现状」。**本轮只登记，不拆任何一篇**——它们都是现行规范、只追加台账或生成物，拆分需同步门禁/生成器/索引，不是清理阻塞项；后续如触发维护困难再按「待拆候选」列处理。

| 文档 | 实测大小 | 归属 | 是否待拆 | 现状与理由 |
| --- | ---: | --- | --- | --- |
| `PET.md` | 141.8 KB | 桌宠（P67/P71/P72/P75） | **待拆候选（低优先）** | 顶部已用指针区分现行口径与历史记录；可把早期 P66–P71 历史章节移到 `docs/archive/PET-history.md`，现行 §18–§25 留主文档；本轮不拆 |
| `ROLE-RUNTIME.md` | 108.8 KB | 角色运行层契约（P74） | 不拆 | 现行契约、按 § 引用；§11/§14 有门禁/关系表引用，整篇保留；新增内容只进对应 § |
| `DECISIONS.md` | 97.8 KB | 治理台账（只追加） | 不拆 | 决策 id/原话 sha256 由门禁按单文件校验，拆分会破坏台账；历史口吻只追加 |
| `MOBILE-PROTOCOL.md` | 95.3 KB | 手机端（第二窗口）协议 | **待拆候选（低优先）** | 现行协议正文保留；历史版本兼容/修订附录取证后可比附件移出；本轮不拆 |
| `FILE-MAP.md` | 89.3 KB（本轮新增 §10/§11 后约 95 KB） | 仓库目录索引 | 不拆 | 索引性质、按 § 查询；已收拢为 §1–§11；若继续膨胀可把旧轮次段落到 `docs/archive/`，本轮只追加 |
| `ROLE-RUNTIME-RELATIONS.md` | 83.4 KB | 角色运行层关系表（生成物） | 不拆/不手改 | `scripts/gen-role-architecture.mjs` 从注册表生成，门禁校验逐字节一致；拆分需改生成器与 `test-role-architecture-delivery`，不做 |
| `ROUNDS.md` | 81.0 KB | 轮次台账（当前 + 近几代） | 不拆 | 每代追加；超出「最近几代」的旧段落移到工作区 `_work/ROUNDS-ARCHIVE.md` 或冷档，不在本页堆历史 |
| `WECHAT-PROTOCOL.md` | 79.8 KB | 微信小助手协议（P73） | **待拆候选（低优先）** | 现行协议不拆；S3/S4/S6 实现补充与历史修订可在后续移到附录/归档；本轮不拆 |
| `MOBILE.md` | 75.2 KB | 手机端用户指南 | 不拆 | `PROJECT-STATE.md` 按本文 §5 的编号条目计数（手机限制条数），拆分会牵动生成器与门禁；只随功能更新 |

> 新增大文档时：超过 60KB 就在本表登记一行；先判断能否按 § 维护，再决定是否拆。`docs/cases/` 的保留/归档规则见 `cases/README.md`（内部资料，不随公开仓库提供），归档准入见 `archive/README.md`（内部资料，不随公开仓库提供）。

## 11. P75-S8 文档与清理新增/变更（R19–R21）

- `docs/DATA-HYGIENE.md`：**新增** `data/` 卫生 README（D5-C3：用户数据 / 在用配置 / 运行依赖 / 备份快照 / 可再生缓存 / 旧轮转日志 / 清理规程；含 P75-S8 实测判定）。
- `docs/FILE-MAP.md`：本节 + §10（C1 大文档拆分状态）；旧归档/回收站冷存位置更新（D5-C1/C8）。
- `docs/UI-GEN3-DESIGN.md` §4：桌宠口径改为「技能组一级页签 `pet`」（与 `src-ui/17-app.js` 一致，P-24）；§6 参数中心旧「技巧页底部」入口说明同步。
- `docs/cases/README.md`：新增保留与归档规则（D5-C2）；`docs/archive/README.md`：新增归档准入与节奏（D5-C8）；`docs/README.md` / `docs/CONTEXT-MAP.md` / `docs/STANDARDS.md`：索引/指针同步。
- `scripts/README.md`、`scripts/legacy/README.md`：legacy 定位说明（D5-C4）+ P75-S8 探针归档记录；`plugins/dsh-genzai-sim-agi/README.md`：生成物说明（D5-C5）；`roles/README.md`：入库范围说明（D5-C6）。
- `scripts/legacy/probe-tools.mjs`、`scripts/legacy/probe-bili-card-formats.mjs`：由 `scripts/` 顶层 `git mv` 归档（D4-Q5；`probe-auth.mjs` 保留作共享助手）；`package.json` 的 `probe:tools` 同步到 `scripts/legacy/probe-tools.mjs`。
- `CHANGELOG.md`：顶部新增 `v1.X.X（未发布·开发中）` 小节（P75 R3–R10 / R11–R13 / R14–R16 / R17–R18 / S7b / S8；不改版本号、不打 tag）；`ROUNDS.md`、`docs/SESSION-BRIEF.md`：P75 未发布进度。
- 清理/留档证据（仓库外，不进 git）：`_work/P75/s8/{CLEANUP-MANIFEST.md,CLEANUP-MANIFEST.json,RESULT.md,R19.md,R20.md,R21.md,HANDOFF.md,r19-inventory.json,r20-plan.json,r20-state.json,p72-cache-evidence.json}`；冷档 `E 盘冷档 genzai-backup/P75/2026-12-19\`（含 `_manifests\` 逐文件清单）；旧 `_work` 路径迁移表 `_work/ARCHIVED-P75-S8.md`。

## 12. P77 新增/变更模块（发布准备与体验收口，R1–R43）

| 路径 | 作用 |
| --- | --- |
| `src/bili-lists.js` / `tools/lib/bili-access.mjs` | B站 白名单/黑名单唯一判定真源：纯函数归一/保存校验/角色×动作矩阵（黑名单 > 管理员/主人 > 白名单 > 私信默认拒绝），工具子进程每次现读同一份 `data/bili.config.json` |
| `src/fish-name.js` / `src/wechat/same-protection.js` | 同类昵称归一（QQ/微信/B站 同一口径）+ 微信同类保护纯逻辑（评估/冷却/脱敏触发记录，默认关闭=零行为变化） |
| `src/bridge/wechat/runtime.js`（P77 增量） | 微信同类保护闸：只在名单通过、群聊、非点名路径上抑制自动参与；点名/引用/称呼/私聊/管理员照常且不延长冷却 |
| `src/tool-surface-runtime.js` / `src/tool-surface-rules.js` / `src/tool-registry.generated.js` / `src/tool-host-catalog.js` | 工具面唯一求值：注册期过滤与守卫共用同一函数；页面 `/api/genzai/tools` 只消费它（91 注册工具、9 profile、隐藏原因码表、生效时机） |
| `src-ui/03c-platform.js` / `src-ui/03b-status.js` | 三平台统一首屏原语（平台头部/唯一开关/对称状态卡/三名单皮肤）与状态真值表前端镜像 |
| `src-ui/16y-msgdesk.js` | 下栏常驻消息台（ok/info/warn/error + 详情 + 动作；错误驻留，不再 4 秒消失） |
| `brand/genzai-mark.svg` / `brand/build-brand.mjs` | 原创 LOGO「星汐鲸」单一母版与全端生成（PWA/安卓自适应与主题/桌面侧栏） |
| `scripts/test-p77-s*.mjs` | P77 各阶段门禁（S1 基线到 S12 文案；S13 复用 S2 构建/演练工具在工作区） |
