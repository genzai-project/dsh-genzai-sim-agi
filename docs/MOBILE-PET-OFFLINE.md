# 手机桌宠素材包与离线契约（MOBILE-PET-OFFLINE）

> 阶段：**P71-S10 R41 / S11 已接房间 UI / S13 R49 收口**（开发门；宿主加载/主人最终验收已于 2026-12-16 通过；真机/浏览器真机未验）。
> 范围：**当前版本只做**运行期素材包 + manifest/校验/按需下载 + 离线契约 + 手机端 helper；
> **不做**安卓悬浮窗、不做独立 App/后台常驻、不做本地模型/本地对话/本地记忆（下一代再设计）。
> 手机「ta 的房间」里会动的 ta（UI/动画）由 **S11 R43–R45 已接入**（`mobile/room-pet.js` + `pet-room.js` + `pet-cache.js`，
> 见 §9）；本文保留素材/接口/缓存契约。旧客户端不受影响。
> 相关：[MOBILE-PROTOCOL](MOBILE-PROTOCOL.md) §0-25–30 / §8.1 / §11.2 / §12.2、[MOBILE](MOBILE.md)、[MOBILE-UI](MOBILE-UI.md)、
> [PET-ASSETS](PET-ASSETS.md)（源素材许可）、[PET](PET.md)。

## 1. 一句话

手机端不搬 Live2D 模型/贴图/Cubism Core，也不新建一套形象：用电脑上**已经烘好的桌宠帧包**（pro/flash 的透明 VP9 WebM）
+ **主人原创小鲸鱼双帧 PNG** 打成一个小素材包（运行期 `data/mobile/pet-assets/`，不进 git），带内容版本与逐文件
`sha256`；手机经现有设备会话/加密下载按需取，校验后才播放/缓存。断网时，手机最多只能继续显示**已经缓存好的素材 +
最后一次快照的“离线/上次看到”状态**；聊天、动作/表情命令、派任务、看实时状态都必须联网回电脑（同一主循环）——
**不存在手机本地独立运行的“第二个 ta”**。

## 2. 素材包里有什么（S10 实测）

构建脚本：`scripts/build-mobile-pet-assets.mjs`（仓库内；从现有运行期素材只读生成；`--check` 只校验；`--json` 机器可读）。

| 条目组 | 来源（运行期，只读） | 内容 | 体积（S10 实测） |
| --- | --- | --- | --- |
| flash（全量 17 动作 + 预览） | `data/pet/packs/flash/`、`data/pet/skins/flash/preview.png` | idle/walk/run/fly/fly-hover/eat-rice/sleep/pat/wave/basin-lift/talk/expr-smile/expr-sleepy/expr-shocked/expr-blush/expr-angry/expr-thinking + preview | 18 条 / 约 8.6MB |
| pro（手机精选 12 动作 + 预览） | `data/pet/packs/genzai-v4/`、`data/pet/skins/genzai-v4/preview.png` | idle/talk/pat/sleep/celebrate/scared/expr-smile/expr-sleepy/expr-shocked/expr-blush/expr-angry/expr-thinking + preview | 13 条 / 约 4.3MB |
| 鲸鱼（双帧 + 参数） | `data/pet/whale/` | whale.png / whale-blink.png / whale.json（384×256） | 3 条 / 约 0.2MB |
| **合计** |  | **34 条** | **约 13.1MB（12.5MiB）**；单文件最大约 0.97MB |

- 预算/取舍：单文件硬上限 **2MB**、整包硬上限 **13MB（13,631,488 B）**、条目上限 64；实测 13,103,761 B 留约 0.5MB 余量。
  手机**按需下载**：先取当前形态 `default`（idle，约 0.4–0.5MB），其余动作/表情/预览用到再取；不是一次拉完。
- **pro 手机版不是 Live2D**：不含 `moc3`、贴图（2048/4096）、物理/动作 JSON、`Cubism Core`（Core 不入库、有单独许可）。
  手机 pro = genzai-v4 已烘帧包（与桌面 `frame` 后端同源、近似表现），`fly`/对话口型实时层等 Live2D 专属效果不上手机；
  S11 的「pro」按此预期做，不承诺与桌面 Live2D 逐帧一致。
- 表情：手机两种身体都用「基础表情帧 + 特效名」；夸张 8 个（`laugh/cry/rage/faint/star/aggrieved/speechless/soul`）映射到
  基础表情帧（见 manifest `forms.<form>.expressions`）并带 `expressionFx` 给 S11 叠共用特效（与 flash 桌面皮肤同思路；
  pro 桌面的 exp3 真表情不上手机）。缺素材的语义回落 `default`，**不假装支持**。
- 动作：`forms.<form>.actions` 由源皮肤 `skin.json` 的语义→frame 映射 + 包内动作 id 派生（如 flash `wave→wave`、
  pro `wave→celebrate`、`hold→basin-lift`）；未纳入的 frame 不出现。
- 小鲸鱼：两张 PNG + 参数（`anim`：摆尾 `rootX/ampPx/ms`、呼吸 `ms/scaleX/scaleY`、`strips`、眨眼 `durationMs/minGapMs/maxGapMs`），
  S11 已用 CSS 变量 + 定时器程序化（不依赖视频解码，见 §9）；缺动画能力时至少静态图 + 眨眼。
- 许可/来源：全部**主人原创/项目自有**；`manifest.licenses.{pro,flash,whale}` 从已装皮肤的 `skin.json` / 帧包 manifest 的
  `license` 复制（字段 `name/commercialUse/attribution`，不复制 `sources` 列表）；来源相对路径只在**服务端内部 manifest**
  （`source`/`file`），**公开视图给手机时去掉**。详见 [PET-ASSETS](PET-ASSETS.md)。若将来把素材包随独立 App 分发，
  需重新核对许可/署名（当前版本只在主人自己的电脑↔手机局域网/隧道间传输，不进 git、不进发布包）。

## 3. 清单（manifest）与校验

- 运行期位置：`<数据根>/mobile/pet-assets/manifest.json` + `<form>/*`（**不进 git**；构建脚本默认写这里，
  不改源素材、不删旧文件、不碰 `data/mobile/app`）。首次生成前该目录不存在；本次生成前无旧包。
- 内部 manifest：`{schema:1, id:'genzai-pet-assets', version:'pet-v1-<12hex>', generatedAt, minClientVersion, protocol,
  licenses, forms, entries:[{id, form, kind, action?, role?, file, mime, bytes, sha256, label?, loop?, oneShot?, source}]}`。
  版本由 entries 的 `id+sha256` 派生，**只跟内容有关**；`--check` 用同版本+逐文件 size/sha 校验现有包；重跑内容没变只复用不重写。
- 公开视图（`pet.assets` 下发、`src/mobile/pet-assets.js#publicPetAssetManifest`）：逐字段白名单，**没有 `file`/绝对路径/
  内部来源**；手机只拿到 `id/form/kind/mime/bytes/sha256/label/action/role/loop/oneShot`、形态映射、许可摘要、限额。
- 服务端不信任客户端任何 manifest/路径：`pet.assets` 用它自己读盘校验过的清单；下载只按条目 id
  （`{action:'download', petAsset:id}`），每次重验 size+sha256；缺包/坏包/未知 id/文件缺/被改分别回
  `PET_ASSETS_MISSING` / `PET_ASSETS_CORRUPT` / `PET_ASSET_NOT_FOUND` / `PET_ASSET_MISSING` / `PET_ASSET_CORRUPT`。
- 手机端下载后必须 `verifyPetAsset(entry, bytes)`（长度 + SHA-256，`crypto.subtle`）；不通过不播放、不缓存。
- 实现：`src/mobile/pet-assets.js`（契约/版本/公开视图/校验，Node-only）、`plugins/dsh-genzai-sim-agi/lib/mobile-pet-assets.js`
  （读取器：结构+内容版本+逐文件 size/sha，按 `mtime+size` 缓存 hash，10 秒或 manifest 变更后重核；下载时再验当前文件）、
  `scripts/build-mobile-pet-assets.mjs`（构建/`--check`）。协议口径见 [MOBILE-PROTOCOL](MOBILE-PROTOCOL.md) §8.1/§11.2。

## 4. 状态与记忆来源（同一个 ta）

- **同一个角色/同一份记忆**：手机不发第二套对话/记忆。普通聊天仍走既有 `send` → `consoleChat.sendOwner` → 同一主循环；
  手机派任务走 `pet.task` → 现有 `console-inbox` + `deliverConsole` → 同一主循环；电脑任务/授权仍由宿主租约/任务服务强制。
- **状态只读**：`pet.status` 的快照来自桌宠现有状态（`pet-brain.stateForPage()`、`pet-api.menuReport()`、`computer-lease.status()`、
  `pet-inner` 只读摘要、素材摘要），不是新状态机；`inner` 只有心情/表情/倾向/标签，**没有 4 情绪/8 情感原值/原文**；
  不输出窗口标题、聊天/任务正文、路径、token。
- **数值只由角色更新**：手机不能改 inner-state（没有写动作），动作/表情只是请桌宠表演；电脑任务进度由主循环
  `home_pet(action="computer")` 回报。
- **离线时**：S11 可显示最后一次成功快照（必须标 `online:false` / `responsive:false` / 上次时间）和已缓存素材；
  不发假的实时状态、不排离线指令队列（下一代再设计）、不显示“已完成”假回执。普通聊天离线只读沿用现有 PWA 加密缓存
  （S10 不改缓存格式/DB 版本）。

## 5. 什么时候必须联网

| 能力 | 需要电脑在线（网关可达）？ | 说明 |
| --- | --- | --- |
| 拉 `pet.assets`（清单） | 是（首次/刷新） | 清单可缓存；版本变了再拉 |
| 下载素材条目 | 是（首次/换版） | 之后离线可播已缓存条目；校验后的条目可长期缓存 |
| 看实时状态 `pet.status` | 是 | 离线只显示最后一次快照（标离线/过期） |
| 发动作/表情 `pet.action/expression` | 是 | 必须经宿主闸门，离线不发、不排队 |
| 普通聊天 `send` / 群聊 | 是（离线只读缓存） | 既有行为不变 |
| 派电脑任务 `pet.task` | 是 | 还需电脑端有有效租约；否则 `PET_COMPUTER_NO_LEASE` |
| 缓存素材本地播放 | 否 | S11 从本机缓存读、校验（可缓存校验结果）后播放 |

## 6. 下一代 Android 本地缓存/独立运行的契约（方向，不承诺日期）

当前版本**不实现**悬浮窗/独立 App/后台服务；下面只是给下一代的结构约定，避免 S10 的包/协议以后推倒重来：

1. **缓存模型**：以 `{packId, version}` 为键缓存 manifest + 条目字节；另存“最后校验通过的版本”和每个条目的 `sha256/bytes`。
   - 启动/联网后拉 `pet.assets`：版本相同 → 不下载；版本不同 → 只下载 `id+sha256` 变化/新增的条目（按需，先 `default`）。
   - 加载前校验（至少 sha256；缓存读写失败/坏条目 → 回退上一份校验通过的缓存；都没有 → 显示缺素材/静态预览，不白屏）。
   - 清理：保留最近 1–2 个版本（按 S11 实测体积定）；用户可清缓存（重下即可，不影响配对/记录）。
   - 不把设备密钥/配对秘密/会话 token 放进素材缓存；素材本身不是秘密但也不从非加密通道旁路（沿用 `/m/api/download`）。
2. **离线状态**：缓存最后一次 `pet.status` 快照（标明时间/离线/过期）；恢复联网后先 `pet.status`，变化再刷新。
   配置/权限/任务状态**不以手机缓存为准**（服务端仍是唯一真相）。
3. **独立运行边界**：若下一代做本地独立运行，也只能是“缓存的 ta + 最后状态”的离线展示；聊天/电脑任务/记忆/情绪
   仍然要回电脑主循环，或另立明确的新设计（不是 S10 的承诺）。不在手机上存第二份角色记忆/对话额度。
4. **WebView 资源**：当前页面无 Service Worker；S11 若要离线缓存可用 IndexedDB/CacheStorage。素材是 WebM/PNG/JSON，
   不新增外部 URL/依赖；走同一套 CSP。
5. **不随当前版本变化**：协议仍旧 `v:1` 只增动作/字段；新动作可被旧客户端忽略；`/m/shared/` 仍只挂 4 个同构文件；
   Android 壳权限/自更新/系统锁不动。素材包文件名/大小/版本见 `pet.assets`，不用写死在客户端。

## 7. 手机端 helper（给 S11）

`plugins/dsh-genzai-sim-agi/mobile/pet-sync.js`（独立 ES 模块；**S11 起由 `app.js` 装配进私聊页**）：

| 导出 | 用途 |
| --- | --- |
| `createPetSyncClient({request, download, now?})` | `status({force?})`（带 `since=rev`，`unchanged` 时复用上次快照）、`assets({refresh?})`（缓存）、`action(motion,{clientId?,seconds?})`、`expression(name,{clientId?,seconds?})`、`task(text,{clientId?})`、`fetchAsset(id)`（按条目走 `download({action:'download', petAsset:id},{mimes,maxBytes})` 并校验）、`reset()`；`request`/`download` 由 `app.js` 既有加密 `request`/`downloadEncrypted` 注入 |
| `resolvePetAssets(snapshot, manifest)` | 按形态 + `activity.expression` > `activity.motion` > 形态 `default` 选要播的条目，给 `entry/kind/fx/loop/oneShot/online/responsive/state/inner/computer`；缺形态回落 pro 并标 `formMissing`；找不到素材 `entry:null`（显示静态/离线） |
| `listPetCommands(snapshot, manifest)` | 把 `commands.actions/expressions` 映射为当前形态可用条目（缺的 `available:false`，不假装支持） |
| `PET_QUICK_ACTIONS`、`PET_POLL_MS`（5000）、`shouldPollPet`、`petClientId`、`petFormOf`、`sha256Hex`、`verifyPetAsset` | 快速动作条建议 / 轮询门槛（房间可见 + 在线 + 满 5 秒）/ 16B clientId / 形态默认 / 摘要校验 |

- **轮询**：仅在「ta 的房间」可见 + 已连上时约 5 秒 `pet.status` 一次（`since` 增量）；页面隐藏/后台/离线停。首次进房间/回前台
  拉一次 `pet.assets`（有缓存先显示再校验）。不发 `pet.status` 的广播/SSE（S10 不新增 SSE 事件，避免额外压力）。
- **发命令**：动作/表情按钮带 `clientId`（`petClientId()`）；成功回执带 `duplicate` 时按已处理展示；失败按 `code` 显示
  中文 + hint（勿显示堆栈/路径/token）。任务输入框单独走 `task(text)`，不要在普通聊天输入里假装派了任务。
- **播素材**：`entries[].mime` 为 `video/webm`（透明 VP9）或 `image/png` / `application/json`。S11 若发现 Android WebView
  对 VP9 alpha 支持不稳，可回退 `forms.<form>.preview` 静态图（pro/flash 有）或鲸鱼双帧；必须在 S13 真机/浏览器实看再定。
  `prefers-reduced-motion`：停循环动画/呼吸/眨眼（S11 自测）。不自动播放音频（素材无音轨也静音播放）。
- **缓存**：S11 自行选 IndexedDB/CacheStorage 存已校验条目（键 = pack id+version+entry id；或直接按条目 id 存 sha），
  不新开 HTTP 端点、不改设备会话/握手；缓存只存素材/清单/最后一次快照，不存密钥。
- **不做**：S10 不实现房间 UI/动画/主题/布局（S11 R43–R45 做，UI 规范见 [MOBILE-UI](MOBILE-UI.md)）。

## 8. 安全与数据

- 权限沿用**设备鉴权**：`pet.assets` 走 `/m/api/e` 加密信封；素材下载走 `/m/api/download`（同一 `sid`/计数器/s2c 密钥）；
  没有新端口/路由/匿名素材 URL；公网对端仍 403。
- 服务端不信任客户端 manifest/路径/大小；只按自己 manifest 的条目 id 取，realpath 守门 + size/sha 校验；错误只回码/短句，
  不回绝对路径/文件名/token。
- 审计（`data/mobile/audit.jsonl`）：`pet-assets`（版本/条数/字节）、`pet-asset-download`（asset id/字节）、
  `pet-action`/`pet-expression`/`pet-task`（op、motion/expression、任务 id、duplicate、结果）——**只事件/短 id，不含标题/
  正文/路径/token**；`pet.status` 轮询不写审计。
- 幂等：命令同设备同 `clientId` 120 秒（成功才缓存，内存，重启清零）；任务同文本 15 秒去重沿用任务服务。
- 数据：素材包在 `data/mobile/pet-assets/`（运行期）；不改 `data/mobile/app`、`devices.json`、`server-keys.json`、
  `uploads/`、`outbox/`、`groups*`、`works.json`、角色/记忆/聊天主数据；不改 S2/S3/S4 运行期模型/素材/表情。
- 手机端仍不是第六个子系统，也不新造独立 App（五个既有子系统清单不变，不含微信）；没有新 AI 调用/额度（AI 0）。

## 9. 验证与未验（S10）

- 已做（开发门）：`scripts/test-pet-mobile.mjs`（素材契约/构建器/读取器/快照脱敏/bridge 动作与幂等/真 pet-brain+租约的
  手机任务投递/下载分支/手机 helper/协议只增与旧客户端不受影响）；构建 `--check`；既有手机/pet 测试回归（见
  `_work/P71/s10/REPORT.md`）。真机/浏览器实际渲染、Android WebView 的 VP9 alpha 播放、IndexedDB 缓存策略在 S11 用本机 Edge
  headless 截图/缓存冒烟；真机仍待验。

## 9. S11 落地：房间里的 ta（已实现，代码级；宿主加载/主人最终验收已通过，真机未验）

- **模块/装配**：`mobile/room-pet.js`（在 `#page-chat` 的 `#messages` 上方建舞台：状态/ta/信息/动作/表情/派任务/提示；
  播放器/轮询/命令/回执）、`mobile/pet-room.js`（中文标签、在线/离线/未回神文案、在做什么/心情/任务摘要、形态布局、
  鲸鱼动画参数、错误 code+hint → 中文、缺形态说明；纯逻辑可单测）、`mobile/pet-cache.js`（素材缓存）、
  `mobile/app.js` 装配（注入 `createPetSyncClient({request, download: downloadEncrypted})`；统一 `syncRoomPet()`：
  开/关房间、切页签/详情/群/资料、连接状态变化、`visibilitychange`/`pagehide`、退出配对/被移出都同步；不碰聊天 `send`）。
- **形状/大小**：`manifest.forms.<form>.size` → 展示高度/宽高比/脚底留白（写 `--m-pet-height/--m-pet-aspect/--m-pet-floor`）；
  pro/flash/鲸鱼不共用同一个方框；缺形态回退 pro 并在提示里写明「ta 在电脑上是…这版手机还没有这个形态的素材，先按少女版给你看」。
- **素材按需播放**：进房间只拉当前形态 default（idle）→ 只下载当前条目；动作/表情/任务即时按需；
  pro/flash = 透明 VP9 WebM（`muted`/`playsinline`/`loop` 按条目）；鲸鱼 = base/blink 双帧 + manifest 的 `anim`
  （摆尾/呼吸写 CSS 变量；眨眼定时器，Math.random 间距）；不自动播音频；不下载用不到的 `whale-meta`。
- **缓存（已实现）**：独立 IndexedDB 库 `genzai-mobile-pet` / store `assets`（**不碰聊天加密缓存 `genzai-mobile`**）；
  记录 = `{key, packId, version, entryId, bytes, mime, size, at}`，键 = `packId@version/entryId`；
  命中后仍用 `verifyPetAsset`（长度+sha256）校验，坏条目删掉重下；下载成功才写入（helper 内已校验）；
  上限 24MB / 80 条、先进先出淘汰、换版（manifest.version 变化）清旧版；IndexedDB 不可用/出错退回内存缓存（本页有效）；
  不存设备密钥/会话 token/快照正文。用户退出配对或被移出时清本机素材缓存（重下即可）。
- **减少动效 / WebM 回退（已实现）**：`prefers-reduced-motion: reduce` 或主题动效 0（`data-motion="0"`）→ 不播视频，
  用 `forms.<form>.preview` 静态图；鲸鱼不加载/不显示 blink、不排眨眼/摆尾定时器（CSS 动画也停）；
  WebM `error` / `play()` 非 Abort 拒绝 / 7 秒未就绪 → 本会话 `webmBlocked`，改用 preview 并提示「先看静态的样子」；
  回退后再切形态不再为视频拉流。
- **离线/失败诚实（已实现）**：`online:false` / `responsive:false` / 连接断 / 状态请求失败 → 不算实时、命令按钮禁用、
  点 ta/任务只提示不发请求；显示最后快照 + 上次时间 + 已缓存素材；不显示假回执/不排离线队列；
  旧宿主（`MOBILE_ACTION_UNKNOWN`）提示「电脑端还没更新到这一版」；缺素材包提示重建素材包，占位不白屏。
- **隐藏/离房释放（已实现）**：切后台/锁屏/`pagehide`/切页/进详情/收起 → 停 5 秒轮询（`shouldPollPet` 只在可见+在线）、
  暂停视频、清 src、回收 blob URL、清空眨眼/看门狗/特效定时器；再进从缓存恢复。
- **测试/证据**：`scripts/test-pet-mobile-room.mjs`（Fake DOM + 假 request/download + fake manifest；338+ 断言）；
  `scripts/mobile-ui-shot.mjs --pages chat --pet-states --pet-sizes`（chat / flash / whale / 表情 / 离线 / 无租约派任务 /
  减少动效 × 三宽 × 浅深 + 360×640 / 390×844 / 430×932；报告断言 0 横向溢出/0 页面异常），输出在项目外 `_work/P71/s11/shots/`。
  **本机 Edge headless 不是真机**：WebView 透明 WebM、真实缓存落盘/清理、弱网下载耗时仍待真机验（宿主加载/主人最终验收已于 2026-12-16 通过）。
- **S11 小修（S10 缺陷，已报 lead）**：`src/mobile/pet-sync.js` 的 inner mood 白名单与 `lib/pet-inner.js` 的 7 个 mood 对齐；
  `mobile/pet-sync.js` 的 sha256 在非安全上下文（手机 `http://<局域网IP>`）走 `@noble/hashes/sha2.js` 兜底（同一算法；
  不新增依赖/网络）；不改协议字段语义、不新增端点/SSE/共享模块。
- 真机验收（S13 R51，见 `_work/P71/s10/ACCEPT.md`）：重启后手机打开房间，确认 `pet.assets` 版本/条目、按需下载、
  点动作/表情反映到桌宠、派任务无租约提示/有租约成功、断网时显示离线/缓存、旧 PWA 页面仍可聊天。
- 未验如实：未在真实手机/安卓壳上播放 WebM 透明动画；未做悬浮窗/独立 App/离线排队；未验真实 Tailscale 远端大文件下载耗时。

## 10. 回滚

- 代码：`git revert` 对应 S10 提交（新增动作/读取器/helper/脚本/测试/文档与 `mobile-service`/`gateway`/`index`/`pet-brain` 的小改）。
- 运行期：删除或移走 `data/mobile/pet-assets/` 即可（手机回到 `PET_ASSETS_MISSING`；旧客户端/聊天/任务/控制面不受影响）；
  `manifest.json` 可重新用构建脚本生成。源素材未改，无需回滚。
