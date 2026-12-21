# 桌宠（默认不安装）

> 2026-11-08：早期 `docs/guides/PURPOSE_OUTREACH.md` 等细则已归档到
> `_work/legacy-2026-11-08/`；当前目录/数据位置见项目根 `docs/FILE-MAP.md`。

GENZAI 的「桌宠」是一个**独立栏目**，和 QQ / B站 / 记忆 / 语音平级，互不依赖：

- 装 GENZAI 时**不会**自动装桌宠；
- 不装桌宠，其他栏目完全正常；
- 卸载桌宠只删 `~/.dsh/surfcore/pet/app`，不动 `~/.dsh/surfcore/` 下别的东西。

> 2026-10-25 起，桌宠不再只是「会动的形象」：它和 GENZAI 共用**当前角色**（角色卡 + 衰减记忆卡 + 内心活动机制），
> 支持 **文本对话 / 语音对话**，也能作为**「内心活动」栏内心活动主动搭话载体**。

---

## 1. 两个入口

| 位置 | 用途 |
| --- | --- |
| 设置 → GENZAI → **桌宠** | 安装 / 启动 / 停止 / 卸载、内置形象、**对话参数**（开关 / 回复字数 / 上下文轮数 / 思考强度）、连接状态 |
| 设置 → GENZAI → **内心活动** | 内心活动机制本身：**触发载体（桌宠 / QQ）**、桌宠主动搭话形式（**文本 / 语音**）、节奏与安静时段、素材、预览、立即试一次 |

「内心活动」独立于 QQ / B站 / 记忆：只改载体，不改人格与记忆；同一时刻**只有一个载体**在发消息。

---

## 2. 在桌面上怎么用

1. 在桌宠上**右键** → **文本对话** / **语音对话**（托盘菜单同一组入口）。
2. 弹出对话框，输入后发送：
   - 文本对话 → 她用文字回；
   - 语音对话 → 她用语音回（TTS），**气泡里同时显示文字**。
3. 她的每一句话都会在桌宠上方的**气泡**里出现：
   - 主动搭话 → 气泡带「主动来找你」标签；
   - 语音 → 气泡里有播放按钮和时长；
   - **所有气泡都有「回复」按钮**：点它跳到对话框，并按这句话的形式打开（语音→语音对话，文本→文本对话）。
4. 气泡会在几秒后自动收起；鼠标停在气泡上会暂停计时（最多 60 秒）。
   新的一句话会立即顶掉旧气泡，不会排队堵住。

对话框里还能：切「文本 / 语音」模式、重播历史语音、断线时点「重连」。

### 专注模式（不主动打扰）

右键 / 托盘菜单最上面有 **「专注模式（不主动打扰）」**（勾选状态），设置 → 桌宠 → 对话里也有同一个开关。

- 开：**内心活动机制的自动主动搭话全部暂停**（载体 = 桌宠 或 QQ 都不发）、桌宠不弹主动气泡 / 不播主动语音；
  已经弹出的气泡会立刻收起。**你自己打开对话框聊天仍然正常**。
- 关：恢复；下一次 tick（≤60 秒）重新按排程判断。
- 「内心活动」页的手动「立即试一次」不受影响——那是你主动点的。
- 单一真相：`~/.dsh/surfcore/pet/focus.json`。桌宠菜单、设置页、插件 tick、QQ 桥接的自动 tick 都读它；
  所以桌宠没开、只在 QQ 里也会遵守（桥接每 10 秒读一次）。

---

## 3. 和 GENZAI 角色的关系

| 上下文 | 来源 |
| --- | --- |
| 人格 | 当前角色的 `persona.md`（`~/.dsh/surfcore/characters/<id>/persona.md`，或旧布局 `roles/*.md`） |
| 长期记忆 | 当前角色记忆卡的 **QQ 注入块**（`memory-card-prompt-qq.md`，会随时间衰减） |
| 心事 / 动机 | 内心活动状态里的 `pending` / 目标假设 / 最近情绪（`purpose-outreach.json`） |
| 私聊对象 | 设置 → GENZAI 的「管理员」（显示名 / QQ） |
| 模型 | DSH 默认模型（设置 → 模型；默认 `deepseek-account` / `deepseek-flash`），可用「思考强度」控制速度 |
| 语音 | 「语音」页的 TTS 配置（`socialV2.voice.tts`）：本地 / 云端路由、音色、字数上限 |

对话**不会**走 DSH 的完整 agent 回合（那会带上所有工具和几万 token），而是插件直接调 DSH 的 `llm` 服务：
人设 / 记忆 / 说话规则拼成 system prompt，一次调用出结果。用量会补记到 token 额度「其他」分类。

### 记忆：桌宠的话也会写进同一张卡

以前记忆卡只从 **QQ**（主人私聊 / 群聊 / 她自己的发言）和 **B站**（视频 / 动态 / 想法）摄取；
2026-10-25 起，桌宠对话也走同一条管道：

```
桌宠 /chat 成功 → 插件追加两条 inbox 事件（platform=pet：主人说的 / 她回的）
  → 记忆卡维护器把「她回的」并进最近一条 pet-owner，形成一问一答
  → 同一套重要度评分 / 脱敏 / 每日遗忘 / 容量压缩
  → 「## 桌宠（私下相处）」小节注入 QQ 与桌宠提示词
```

- 开关：设置 → 桌宠 → **「把桌宠对话写进记忆卡」**（默认开）。关掉就只留在聊天记录里，不写卡。
- 记忆卡总开关（设置 → 记忆）关掉时不会写；已存在的记录不删。
- `scope=pet`：**默认不注入 B站**（B站只看公开/共享记忆）；QQ 和桌宠都能读到。
- 提示词预算紧张时，桌宠小节优先于「最近记得的」被保留（有回归测试钉住），不会被普通最近记忆挤掉。
- 全量卡里单独归到「桌宠（私下相处）」；原始 inbox 行仍保留在 `memory-inbox.jsonl`，去重靠 `inboxSeen`。
- 主动搭话也会落一条 `pet-self`（她主动说的那句），和问答案件分开。

### 语音：跟随「语音」页的本地 / 云端

桌宠**每次合成前都重读** `socialV2.voice.tts`，所以「语音」页切换本地 / 云端后**立刻生效，不用重启桌宠**：

- 路由 = `route`（`local` / `cloud`），地址 = `endpoints[route]`（8765 / 8767）；
- 切换动作本身就是语音页的启动按钮（`POST /api/voice/packs/activate`，会写 `route` 并只留一个引擎在跑）；
- 合成失败（引擎没起、依赖服务没起）→ 只降级成文字，气泡照常显示，不会假装发了语音；
- 桌宠设置页/内心活动页会显示当前路由与地址，便于核对。

---

## 4. 主动搭话：和 QQ 共用一套内心活动机制

```
素材（QQ 私聊/群聊 + B站 + 记忆卡 + 角色卡 + 惦记的事）
  → 驱动 / 目标假设（归属 / 置信度 / 价值 / 风险）
  → 选择这一轮要说的内心活动
  → 载体 = 桌宠 ? 插件生成一句话推给气泡（可选 TTS）
              : 桥接在她的 QQ 会话里调 qq_send_private_message
  → 回执 / 目标记账 / 排下一枪
```

- **同一份配置**：`config.json` 的 `purpose.*`（`carrier` 决定载体，`petModality` 决定桌宠用文本还是语音）。
- **同一份状态**：当前角色目录下的 `purpose-outreach.json`（今日次数 / 下次时间 / 惦记的事 / 目标 / 历史）。
- **互斥**：载体 = 桌宠时，桥接的自动 tick 不再出发（每次 tick 重读 `purpose.carrier`，30 秒内生效）；
  载体 = QQ 时，插件的桌宠 tick 直接返回。所以不会桌宠和 QQ 同时收到一条。
- **回落**：`purpose.petFallbackToQQ`（默认开）—— 桌宠没开着时，这一轮交给桥接按它自己的闸门发 QQ；
  关掉则宁可这轮不发。无论哪种，都不会两边都发。
- **手动试一次**：「内心活动」页的按钮按当前载体路由：桌宠 → 直接推一条到气泡；QQ → 交给桥接。
- **专注模式**：`focus.json` 开着时，两边的**自动** tick 都停（QQ 桥接也读同一份），只有手动「试一次」还能发。
  见第 2 节的「专注模式」。

> 早期「内心活动载体」细则已归档到 `_work/legacy-2026-11-08/docs/guides/`；当前目录/数据位置见 `docs/FILE-MAP.md`。

---

## 4.5 眼睛与隐私（P66-S4）

她可以知道“你前台是什么窗口”，也可以在你点按钮时看一眼屏幕；但**只看你允许她看的**。

### 前台窗口（每 5 分钟，可调）

- 只读：窗口标题（最多 80 字）+ 进程名（最多 40 字）+ pid + 窗口矩形 + 是否全屏；
- **不读**窗口内容、键盘、剪贴板；不自动截图；标题不写日志/审计；
- 页面默认只显示“已读取 + 时间 + app 名”；要看到标题必须在「眼睛与桌面」卡里打开「页面显示标题」；
- 全屏：默认**隐藏**角色（`hide`），可改成只待机呼吸（`breathe`）；锁屏：暂停逐帧；恢复后回 idle；
- 专注模式（DND）开着时：不读前台、不偷看；角色照常存在，但不会打扰。

### 试拍（只在你点的时候）

1. 页面「眼睛与桌面」→「试拍（本机打码）」；
2. Electron `desktopCapturer` 抓**当前光标所在屏**，最长边缩到 1280；
3. 本机 Windows OCR（`Windows.Media.Ocr`，中文语言包）找出文字框；
4. 本机按规则打码：手机号 / 身份证 / 银行卡 / 邮箱 / IP / 密钥（`sk-`、`ghp_`、长 hex 等）/ 地址关键词；圆角黑块，留 6px 边；
5. 只有**打码后的 PNG**回传宿主；原图不离开 Electron 进程、不落盘；OCR 原文不写日志/审计；
6. 页面显示缩略图 + “已打码 N 处” + 类别；你可以「发送给她看」「重拍」「取消」。

失败时明确说“这次没拍成/没看成”，不会拿一张没打码的图冒充。打码类别全关时**拒绝发送**。

### 看图与降级

- 打码 PNG 过体积闸（≤4MB）后交给 DSH 默认模型的图片 block；
- 模型不支持图片或调用失败：退本机 OCR 文字摘要（同样脱敏），页面/bubble 提示「这次只看了文字」；
- 连文字都没有：明确失败，不假装看见；1/30 秒限；不写记忆；
- 审计 `data/pet/audit.jsonl` 只有 `{at, action:'shot', masked, sent, model, ok}`，不含标题、OCR 原文、图片。

### 数据与开关

- 打码图默认**只在内存**；打开「保留打码图」后最多 20 张，存 `data/pet/shots/`（只有打码后的图），页面可「清理保留截图」；
- 设置项在 `data/pet/settings.json` 的 `eyes`：`intervalMs` / `fullscreen` / `showTitle` / `peek` / `mask.*` / `keepShots`；
- 页面 API：`GET /pet/desktop`、`POST /pet/debug-shot`、`GET /pet/shot/preview`、`POST /pet/debug-vision`、`POST /pet/debug-foreground`；
- 桌宠进程：`POST /pet-api/desktop`（前台摘要/心跳）、`POST /pet-api/shot`（打码 PNG，未打码直接 400）、`GET /pet-api/state` 的 `desktop` 段（设置 + 试拍/测前台命令）。

### 已知限制

- Windows OCR 需要系统语言包；没有引擎/语言包时试拍明确失败（`PET_OCR_UNAVAILABLE`），不降级发原图；
- 默认模型不支持图片时自动退文字；图片 block 的可用性取决于当前 DSH 模型；
- 页面/路由改动要**重启 DSH** 才生效；桌宠进程改动要重启桌宠（S4 不改真机 PID，等 lead 核）。

> **S6 hook**：参考 `so1lab/so1_dafeiyu`（MIT）的“发现桌面新文件 → 小跑 → 趴下偷看”思路只作只读参考；
> S4 **不做**文件收纳/桌面图标整理、不抄素材/不打包/不引 dsh-pet 依赖。若 S6 要做“新文件观察”，
> 复用本节的「只在明确时机读、默认不落盘、先打码再给她看」边界。

---

## 5. 数据位置

```
~/.dsh/surfcore/pet/
  config.json          { source, electronPath, appDir, installedAt }
  app/                 解压后的桌宠应用（package.json + dist/ + skins/ + assets/）
  host.json            桌宠发现文件：{ baseUrl, token, api, pluginVersion }（插件每次启动/每 2 分钟重写）
  host-token           本地令牌（0600；host.json 里是同一把）
  focus.json           专注模式：{ enabled, updatedAt, source }（桌宠/设置页/桥接共读）
  chat/
    history-<charId>.json   对话历史（气泡重放 / 模型上下文）
  voice/               TTS 缓存（wav，内容寻址）
  tmp/                 下载安装包时的临时目录
  pet.pid              运行中的进程号
```

- `host.json` 里的 `token` 只在本机回环上使用；DSH 端口漂移后桌宠会自动重读这个文件。
- 对话历史按**角色**分开：换角色后不会串台；内心活动状态同样按角色隔离。
- 卸载桌宠只删 `app/`；`chat/` / `voice/` / `host.json` 保留（重装后对话还在）。

---

## 6. 安装流程（用户操作）

1. 设置 → GENZAI → **桌宠**
2. 填「安装包地址」：zip 的本地路径，或 `https://` 链接
3. 点「安装」→ 解压到 `pet/app`（或你设置的安装目录）
4. 填「Electron 路径」：本机 `electron.exe` 的完整路径（安装包**不带** Electron 运行时；留空会尝试从 PATH 找）
5. 点「启动」/「停止」；「卸载」只清 `app/`

安装包格式：

```
package.json       main = dist/main.js
dist/              构建产物（main.js / preload.js / renderer.js / dialog.* / bubble.* / index.html / slider.*）
skins/<id>/        manifest.json + art/*.png（可带多套形象）
assets/            tray.png / icon.png
```

在桌宠工程里一条命令生成：`npm run pack` → `artifacts/pet-pack.zip`。

「内置形象」列表由宿主读取 `app/skins/*/manifest.json` 的 `name` 字段得到，换皮肤不需要改插件。

---

## 7. 宿主接口

设置页（走 DSH 会话鉴权）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/dsh-surfcore/api/pet/status` | 安装/运行状态、形象列表、**对话 / 语音 / 模型 / 在线状态** |
| POST | `/dsh-surfcore/api/pet/config` | 保存 `{ source, electronPath, appDir }` |
| POST | `/dsh-surfcore/api/pet/install` | 下载/解压安装包 |
| POST | `/dsh-surfcore/api/pet/start` | 启动 Electron 子进程（自动去掉 `ELECTRON_RUN_AS_NODE`） |
| POST | `/dsh-surfcore/api/pet/stop` | 结束进程树 |
| POST | `/dsh-surfcore/api/pet/remove` | 停止并删除 `app/` |
| POST | `/dsh-surfcore/api/pet/chat-test` | 在设置页发一句，结果推给桌宠气泡 |
| POST | `/dsh-surfcore/api/pet/focus` | 设置页切换专注模式（`{ enabled }`），并推事件给桌宠 |
| GET | `/dsh-surfcore/api/purpose/status` | 内心活动状态（按载体路由到插件或桥接） |
| POST | `/dsh-surfcore/api/purpose/preview` | 只读预览（零副作用） |
| POST | `/dsh-surfcore/api/purpose/run` | 立即按当前载体出发一次 |

桌宠进程（**不能**用上面的路径：DSH 的 `connection.requestRejection` 会因为没有会话 Cookie 返回 401）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/dsh-surfcore/pet-api/health` | 探活 |
| GET | `/dsh-surfcore/pet-api/status` | 对话 / 语音 / 模型 / 在线 / 事件游标 |
| GET | `/dsh-surfcore/pet-api/config` | 角色名、对话上限、主动搭话载体与形式 |
| GET | `/dsh-surfcore/pet-api/history?limit=` | 对话历史（含语音回放地址） |
| POST | `/dsh-surfcore/pet-api/chat` | `{ text, modality }` → 文本/语音回复 |
| POST | `/dsh-surfcore/pet-api/chat/test` | 同上，并把结果作为事件推给所有桌宠（设置页测试用） |
| POST | `/dsh-surfcore/pet-api/focus` | `{ enabled, source }` → 写 `focus.json`，并推 `focus` 事件唤醒长轮询 |
| GET | `/dsh-surfcore/pet-api/events?since=&wait=` | 长轮询：主动搭话 / 测试回复事件 |
| GET | `/dsh-surfcore/pet-api/audio/<key>.wav?token=` | 语音回放 |
| GET/POST | `/dsh-surfcore/pet-api/purpose/*` | 内心活动状态 / 预览 / 手动出发（本地排障） |

鉴权：`x-pet-token: <host.json.token>`（音频用 `?token=`）。只接受 127.0.0.1 / localhost / ::1；
写操作必须是 `application/json`，且 Origin 同源（或没有 Origin）。

实现：`lib/pet.js`（安装/启动）、`lib/pet-chat.js`（对话/语音/事件）、`lib/pet-purpose.js`（内心活动载体）、
`lib/pet-api.js`（桌宠专用路由）；设置页路由在 `lib/index.js` 的 `handlePet` / `handlePurpose`。

---

## 8. 为什么有时要改「安装目录」

桌宠是独立的 Electron 进程，它需要能写自己的 Chromium profile。
如果 GENZAI 跑在受限环境里（沙箱 / 只读用户目录 / 受管路径），`~/.dsh/surfcore/pet/app` 可能建不了锁文件，
表现为「点启动立刻退出」。这时把「安装目录」指到一个可写位置即可（例如工作区内），
启动时会自动带 `--user-data-dir=<安装目录>/data/profile`。

## 9. 运行状态怎么判断

桌宠启动后会把 pid 写进 `<安装目录>/run.pid`（退出时删除）；插件优先读它，
没有就回退到 `~/.dsh/surfcore/pet/pet.pid`。所以「点启动 → 运行中」不依赖父进程拿不拿得到子进程 pid。

「在线」是另一回事：桌宠通过 `/events` 长轮询证明自己活着（60 秒内有轮询 = 在线）。
主动搭话的回落判断看的是这个，不是 pid。

---

## 10. 排障

| 现象 | 先看什么 |
| --- | --- |
| 对话框一直「没连上 GENZAI」 | `~/.dsh/surfcore/pet/host.json` 是否存在；GENZAI 插件日志；桌宠日志（`pet/start.log`）里的 `[chat] surfcore connected` |
| 设置页测试有回复，但桌宠没气泡 | 「桌宠」页的在线徽章；桌宠是否在跑**新版**（右键菜单里有「文本对话」） |
| 语音回复没声音 | 「语音」页的 TTS 是否启动（本地 8765 / 云端 8767）；气泡里的播放按钮是否可点；文字回复是否正常（语音失败只降级文字） |
| 切了本地/云端，桌宠没跟着 | 看「语音」页的「当前」和桌宠设置页的「语音：…」是否一致；改完不需要重启桌宠，下一次合成就重读配置 |
| 专注模式开了还在主动搭话 | 看 `~/.dsh/surfcore/pet/focus.json` 的 `enabled`；桥接每 10 秒重读，插件每次 tick 读；手动「试一次」本来就不受限制 |
| 桌宠对话没进记忆卡 | 「桌宠 → 把桌宠对话写进记忆卡」是否开；设置 → 记忆的总开关；记忆卡是每 10 分钟整理一次，急的话点记忆页「立即整理」 |
| 桌宠和 QQ 都发主动搭话 | 检查 `purpose.carrier`；载体 = 桌宠时桥接应跳过自动 tick（插件日志会写 `[pet-purpose]`） |
| 手动「立即试一次」报 `pet-offline` | 桌宠没在跑 / 还没连上；先启动，或把载体切回 QQ |
| 插件刚重启后第一条主动搭话没收到 | 事件游标随插件重启归零，客户端会先取新水位（不重放旧消息）；下一条正常 |

---

## 11. 注意

- 安装包来自用户填的地址，插件不做代码签名校验；只填自己信得过的来源。
- 桌宠是独立 Electron 进程，GENZAI 退出不会自动带走它（需要手动「停止」）。
- 启动参数固定为 `["." , "--no-sandbox"]`（本机 Chromium sandbox 起不来；普通环境可以去掉）。
- 对话内容会落在 `pet/chat/history-<角色>.json`，模型调用会算 token；不想要就把「启用桌宠对话」关掉。
