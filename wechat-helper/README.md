# GENZAI 微信小助手（P73-S3）

独立 Python 进程：**只做「手和眼」**——收发消息、读历史/联系人/群成员、取媒体、读/操作朋友圈。
它不带模型、不带人设、不写记忆、不认识 DSH、不连外网；只监听 `127.0.0.1` 的回环 HTTP，由 Node 桥接
（`src/bridge/wechat/*`，S4/S5 接入）用 JSON 调用。协议全文见 [`docs/WECHAT-PROTOCOL.md`](../docs/WECHAT-PROTOCOL.md)，
下游速查见 `_work/P73/CONTRACT.md`。

> **状态（如实）**：R6（可行性 + 固定依赖）、R7（回环服务）、R8（健壮性/单测/文档）代码与离线测试已完成；
> **R9 真机烟测 PENDING（主人未登录小号 / 夜间未运行真机）**。`--adapter vendor` 里调用上游库的代码路径是
> 按上游 1.3.0.3 的公开 API 写的**尽力实现，尚未在已登录的 4.2.0.53 上真机验证**；本机当前缺上游运行依赖，
> 真实模式下 `/health` 会如实返回 `ok:false + WECHAT_HELPER_ERROR + missingDependencies`，不会假装可用。

---

## 1. 目录

```
wechat-helper/
├─ server.py                 入口：参数解析、随机令牌、实例锁、原子写运行态文件、信号优雅退出
├─ probe.py                  真机探针（--self-check 只读自检 / readonly / send）
├─ requirements.txt          vendor 适配层的运行前置（不随仓库附带，不全局安装）
├─ helper/
│  ├─ app.py                 HTTP 路由/鉴权/体大小限制/访问日志（只打路由模板+状态+耗时+错误码）
│  ├─ http_server.py         ThreadingHTTPServer 薄封装（HTTP/1.1 JSON；断连不刷栈；错误也是 JSON）
│  ├─ service.py             业务层：版本闸、账号守卫、clientMsgId 幂等、受管媒体、消息归一/去重/索引
│  ├─ contract.py            S1 `src/wechat/protocol.js` 的 Python 镜像（normalize*/validate*；纯函数）
│  ├─ adapter.py             适配层接口
│  ├─ fake_adapter.py        可脚本化假适配层（单测 / `--adapter fake` 演示；不碰真微信）
│  ├─ real_adapter.py        真实适配层（懒加载 vendor；上游调用全部标注「待真机」）
│  ├─ platform_probe.py      只读 ctypes 探测：Weixin.exe 进程/文件版本/主窗口是否存在/pid 存活
│  ├─ state.py               0600 原子写、实例锁、归属清理
│  ├─ logging_utils.py       RedactingFormatter：脱敏 wxid/群 id/令牌/长随机串
│  ├─ demo_fixtures.py       `--adapter fake --with-fixtures` 的演示数据（读仓库脚本侧 JSON 夹具）
│  └─ errors.py              标准错误对象 HelperError
├─ vendor/
│  ├─ wechatauto/            wechatauto-replica 1.3.0.3 的逐字节副本（Apache-2.0；不改上游源码）
│  ├─ MANIFEST.sha256        上游固定清单（88 行；逐文件 SHA-256，多/少/改动都算失败）
│  ├─ UPSTREAM-README.md     参考仓库随 vendor 带的上游固定说明原文
│  └─ NOTICE.md              来源/版本/许可/修改记录（本仓库的第三方声明）
└─ tests/                    标准库 unittest（88 个用例；全部在 genzai-s3-test-* 临时目录运行）
```

根仓库侧共用契约夹具与 mock：

- `scripts/fixtures/wechat/`：S1 的 JSON 夹具 + **`mock-helper.mjs`**（给 S4/S5/S6 的 Node mock 小助手）。
- `scripts/test-wechat-helper-mock.mjs`：mock 的契约测试（已登记进 `scripts/tests.manifest.json`，gate 746 条之一）。

---

## 2. 运行前置

- **Python 3.12（64 位）**，Windows 10/11。`server.py`、`probe.py` 的 `--self-check`、`--adapter fake` 与全部 Python 单测**只用标准库**。
- `--adapter vendor`（真实微信）需要上游库的依赖（`requirements.txt`，来自 `vendor/wechatauto/dist-info/METADATA` 的 `Requires-Dist`）：
  `uiautomation`、`pywin32`、`pyperclip`、`Pillow`、`psutil`、`colorama`、`cryptography`、`imageio-ffmpeg`、`zstandard`、
  `pyautogui`、`opencv-python`（+ numpy）、Windows OCR 的 `winrt-*`，以及可选的 `pypinyin`。
  **不要装进系统 Python**；建议专用虚拟环境（仓库外目录）：
  ```powershell
  python -m venv <venv-dir>\wechat-helper
  <venv-dir>\wechat-helper\Scripts\python.exe -m pip install -r wechat-helper\requirements.txt
  # 启动时用 venv 的 python（或把配置里 wechat.helper.pythonPath 指到它）
  <venv-dir>\wechat-helper\Scripts\python.exe wechat-helper\server.py --adapter vendor ...
  ```
- 本机（2026-12-18 夜间只读检查）：`Weixin.exe`（安装目录）的文件版本资源读出 **4.2.0.53**；当时 Weixin.exe 没有运行（进程数 0），
  所以 `probe.py --self-check` 里 `wechatVersion` 显示 `"unknown"`（等微信已登录运行时才会从进程路径读到版本）。上面这些依赖**大部分未安装**（缺什么
  `/health` 的 `missingDependencies` 会逐项列出；`python wechat-helper/probe.py --self-check` 可离线查看），夜间没有安装任何包。
- 上游 `wechatauto-replica 1.3.0.3` 的 METADATA 自述「已在 4.1.15.53 / 4.2.0.11 / 4.2.0.53 验证」，且源码里有 4.2.0.53 的
  专门适配（`db.py` 的 `4.2.0.53` 管理器单例/密钥链、原图下载等）——这是**上游声明**，不是我们的真机结论。
- 微信必须先由主人在客户端登录好**ta 的小号**；小助手**不启动、不重启、不登录、不扫码微信**。

---

## 3. 启动 / 停止

### 3.1 假适配层演示（不碰真微信；必须显式给临时目录）

```powershell
cd <仓库根>
python wechat-helper\server.py --adapter fake --with-fixtures --data-dir $env:TEMP\wechat-helper-demo `
  --expected-account wxid_bot_fixture --log-file $env:TEMP\wechat-helper-demo\logs\helper.log
```
- stdout 只打印一行启动信息（端口/pid/adapter/状态文件路径；**不含令牌**）；日志写 `--log-file`（缺省 stderr）。
- 运行态文件在 `<data-dir>\helper.json`；`health` 里 `adapter:"fake", simulated:true`——它永远不会被当成真机结果。
- 演示脚本的发送行为按顺序消费 `send-result/*.json` 夹具（后台成功 → clipboard 多 id 碰前台 → 前台被拒 → 结果未知 → 版本不符），
  之后回落到默认后台成功。

### 3.2 真实模式（R9 待主人醒后配合）

```powershell
# 先只读自检（不初始化真实适配层、不读聊天内容、不碰界面）
python wechat-helper\probe.py --self-check

# 起服务（真实适配层；--expected-account 是账号守卫的期望小号 wxid，必须给对）
<venv>\Scripts\python.exe wechat-helper\server.py --adapter vendor --expected-account <ta 的小号 wxid> `
  --log-file <仓库外或 data\wechat\logs\helper.log>
```
- 默认 `--data-dir` = `<仓库根>\data\wechat`（运行态/媒体/wxcache/keys 全在这里；不写仓库源码目录、不写用户主目录）。
- 桥接应从状态文件读 `port`/`token`，不要从命令行/日志/页面读令牌。
- **停止**：优先 `Ctrl+C`（控制台）或向该进程发 `CTRL_BREAK_EVENT`（Windows，需新进程组）；POSIX 下 `SIGTERM`。
  收到后：停止 accept → 删自己的状态文件与锁 → 退出码 0。
  Windows 上 `TerminateProcess`/`taskkill /F` 无法被捕获：状态文件会留下，**下次启动会检测 pid 已死并回收旧状态**（旧令牌作废），
  不会把旧文件当活实例。
- **重复启动**：同一状态文件已有存活持有者（实例锁或状态文件里的活 pid）时，第二实例打印「拒绝启动」并 **exit 2**，不覆盖状态文件、不抢锁。
- `--host` 只允许 `127.0.0.1`（其它值 exit 2）；`--port 0` 为系统分配随机端口。

### 3.3 参数表（`server.py --help`）

| 参数 | 缺省 | 说明 |
| --- | --- | --- |
| `--host` | `127.0.0.1` | 只允许 `127.0.0.1` |
| `--port` | `0` | 0 = 系统分配 |
| `--data-dir` | 真实模式 `<仓库根>/data/wechat`；fake 模式**必填** | 唯一可写目录：`helper.json`、`media/`、`wxcache/`（解密只读缓存）、`keys/`（上游密钥缓存；进程内存保护） |
| `--state-file` | `<data-dir>/helper.json` | 运行态文件；锁文件为 `<state-file>.lock` |
| `--log-file` | 无（stderr） | 日志文件（自动建父目录）；经过脱敏格式化器 |
| `--log-level` | `INFO` | DEBUG / INFO / WARNING / ERROR |
| `--adapter` | `vendor` | `vendor` = 真实适配层（懒加载依赖）；`fake` = 测试/演示 |
| `--expected-account` | 环境变量 `WECHAT_HELPER_EXPECTED_ACCOUNT` | 账号守卫期望的小号 wxid。**都没有时发送一律 `WECHAT_ACCOUNT_GUARD_REJECTED`**（认不出就不发） |
| `--send-dir` | 可重复 | 额外允许发送的受管媒体目录（默认只允许 `<data-dir>/media`） |
| `--wechat-db-dir` | 无 | 真实适配层：微信数据根目录（缺省让上游自动探测；也可用环境变量 `WECHAT_HELPER_DB_DIR`） |
| `--with-fixtures` | 关 | 仅 `fake`：用 `scripts/fixtures/wechat` 夹具做演示数据 |
| `--version` | — | 打印版本退出 |

---

## 4. 运行态文件、数据目录与隐私

`<state-file>`（缺省 `data/wechat/helper.json`，**0600**；同目录临时文件 + fsync + 原子 `os.replace` + 短暂重试）：

```json
{ "port": 54321, "token": "<43 位随机令牌>", "pid": 12345, "version": "0.1.0-s3",
  "startedAt": "2026-12-18T01:59:00.123Z", "host": "127.0.0.1", "protocolVersion": 1, "adapter": "vendor" }
```
- 令牌：`secrets.token_urlsafe(32)`（≥ 256 bit 熵），**每次启动重新生成**；旧实例的令牌在它退出/被强杀后不再可用。
- 仅当状态文件里的 `token` 仍等于本次启动的令牌时才在退出时删除它（不误删别的实例）。
- Windows 的 `os.chmod(0o600)` 只管理只读位（不能像 POSIX 那样表达 ACL）；我们保证同用户可读、文件非只读并可写、并以
  `0600` 创建临时文件。极端并发读取时 Windows 可能出现瞬时 `PermissionError`：`read_json_file` 返回 `None`，调用方重试即可；写入方
  在 `os.replace` 遇 `PermissionError` 时会短暂重试（不产生半截 JSON）。
- 数据目录里由本进程创建的只有：`helper.json`、`helper.json.lock`、`media/`、`wxcache/`、`keys/`（以及 `--log-file` 指定处）。
  `--adapter fake` 不加载上游库，只创建 `helper.json`、`media/`。
- **日志隐私**：访问日志只有 `http route=<路由模板> status=<码> ms=<耗时> code=<错误码>`；业务日志只有 kind/ok/channel/码/长度；
  从不打印消息正文、令牌、完整 wxid/群 id、msgId、clientMsgId（只打其 SHA-256 前 8 位）。脱敏格式化器兜底处理
  `Bearer ...`、`wxid_*`、`*@chatroom`、`token=...` 与 ≥40 位随机串。
- 真实适配层导入上游后会立刻 `WxParam.ENABLE_FILE_LOGGER=False` 并静音 `wechatauto` logger（上游可能把输入框读回片段写日志、并在 cwd
  建 `wechatauto_logs/`）；上游密钥稳定副本目录被 `WECHATAUTO_KEYS_DIR` 指到 `<data-dir>/keys`，解密缓存 workdir 指到 `<data-dir>/wxcache`。
  这些是进程内环境变量/对象设置，**不改上游源码**。

---

## 5. HTTP 接口（详见 `docs/WECHAT-PROTOCOL.md`）

所有端点（**包括 `GET /health`**）都要 `Authorization: Bearer <token>`；缺失/错误 → `401 {ok:false, code:"WECHAT_UNAUTHORIZED", error, hint}`。
非 2xx 也是同一形状的 JSON；请求体上限 1 MiB（媒体不内嵌 base64）。

| 方法与路径 | 成功响应要点 |
| --- | --- |
| `GET /health` | `{ok:true, protocolVersion:1, helperVersion, wechatVersion, supportedVersion:"4.2.0.53", supported:bool, loggedIn, windowFound, account, adapter, simulated, dependencies?, ...}`；缺依赖时 HTTP 200 + `ok:false + code:"WECHAT_HELPER_ERROR" + missingDependencies` |
| `GET /v1/chats` | `{ok:true, chats:[{chatId, chatType, name, lastMessageAt, unreadCount, lastMessageId}]}` |
| `GET /v1/chats/:id/messages?since=&before=&limit=` | `{ok:true, messages:[归一后的入站消息], nextCursor, hasMore}` |
| `GET /v1/chats/:id/members` | `{ok:true, members:[{userId, name, alias, isAdmin}]}`（仅群聊；私聊/不存在 → 404 `WECHAT_NOT_FOUND`） |
| `GET /v1/messages/:msgId/media/:mediaId` | `{ok:true, media:{mediaId,type,mime,sizeBytes,durationMs,width,height,path}}`，`path` 在 `<data-dir>/media/` 内 |
| `POST /v1/send/text\|image\|sticker\|voice` | **HTTP 200** + 发送结果（见 §6）；请求校验失败 400 `WECHAT_INVALID_SEND_REQUEST`/`WECHAT_TEXT_TOO_LONG`；未知会话 404 `WECHAT_NOT_FOUND`；同 `clientMsgId` 发送中 409 `WECHAT_SEND_IN_PROGRESS`；同 id 换内容 409 `WECHAT_INVALID_REQUEST` |
| `POST /v1/chats/:id/read` | S3 恒为 `409 WECHAT_FEATURE_DISABLED`（本地库只读，不假报成功） |
| `GET /v1/moments?limit=&before=` | `{ok:true, moments:[Moment], nextCursor}`；假适配层读注入列表；真实适配层尽力读本地 SNS 库（待真机）；未启用 → 409 `WECHAT_FEATURE_DISABLED` |
| `POST /v1/moments/like\|comment\|publish` | S3 校验请求体后恒为 `409 WECHAT_FEATURE_DISABLED`（S6 实现）；体非法 → 400 `WECHAT_INVALID_REQUEST` |

**消息轮询语义（`/v1/chats/:id/messages`）**
- 不传 `since`/`before`（或 `since=` 空串）：首次拉取**最近一页**（`limit` 缺省 50，夹紧 1–100；非整数 → 400 `WECHAT_INVALID_REQUEST`），
  按 `timestamp` 升序，`nextCursor` 指向当前最新位置；`hasMore` 表示还有更早消息。
- `since=<上次 nextCursor>`：只返回游标之后的新消息；无新消息 → `messages:[]` 且 `nextCursor` 保持不变。
  `since` 与 `before` 同时给 → 400 `WECHAT_INVALID_REQUEST`；游标非法/失效 → 404 `WECHAT_NOT_FOUND`（桥接可改为不带 `since` 重拉，靠 `msgId` 去重）。
- `before=<msgId>`：历史翻页，返回该消息之前的一页（升序）；`nextCursor` 固定 `null`；`hasMore=false` 表示没有更早消息。
- 每条都通过 `normalizeInboundMessage`（字段固定 11 个，`timestamp` 为 Unix 毫秒整数）；坏行被丢弃并只记数量；**自己发的消息不当入站**
  （适配层排除 + 服务层按当前登录账号再过滤）；同页重复 `msgId` 只留一条。**因此只有自己发出消息的会话（如只用 filehelper 发过测试消息）在入站接口返回 0 条是契约口径，不是读库失败**（S8/R24 真机确认；确认自己刚发的消息用发送结果的 `messageId(s)`）。
- 本进程返回过的消息会进内存索引（上限 5000 条）供媒体取回；重启后需重新拉取消息再取媒体。

---

## 6. 发送语义（小助手侧；桥接侧的三名单/分条/限频/outbox 由 S4 负责）

**校验顺序**：JSON/字段校验（400）→ 会话存在（404）与 `chatType` 匹配（400）→ [媒体] `filePath` 受管路径检查（400）→ `clientMsgId` 幂等表
（命中 done：原结果 + `deduplicated:true`；pending：409；同 id 不同内容：409）→ 发送锁内：健康读取 → 版本闸 → 登录 → 账号守卫 → 窗口 →
适配层发送 → 结果归一（拿不到可验证 messageId/合法 channel 的「成功」一律降为 `WECHAT_SEND_UNKNOWN`）→ 写入幂等表 → HTTP 200。

**`filePath` 受管**（image/sticker/voice）：必须是本地绝对路径，`realpath` 后位于 `<data-dir>/media/` 或启动参数 `--send-dir` 指定的目录内，
且是普通文件；否则 `400 WECHAT_INVALID_SEND_REQUEST`，不进入幂等/发送。真实适配层以外的调用方不要传任意本机路径。

**幂等**：进程内内存表，键 `clientMsgId`；成功与失败结果都保存（推荐 24 小时 TTL；重启丢失是已知风险，桥接 outbox 先对账再重试）。
同 id 重放永远是「同一结果 + `deduplicated:true`」——包括首次被版本闸/账号守卫拒绝的失败结果：修好状态后用**旧 id**重试仍拿旧失败，
必须换新 `clientMsgId`。发送尝试由一把发送锁串行化（不同 id 排队）；同 id 并发重试拿 409。

**通道 / 前台字段如实报告**：

| 发送类型 | `--adapter fake`（测试） | `--adapter vendor`（真实，R9 待真机） |
| --- | --- | --- |
| text | 支持（脚本注入任意通道/结果） | 尽力实现：vendor `WeChatGUI.send_msg(text, who=显示名, verify=False)`（UIA 主路径 → 坐标/OCR 兜底），发送后由小助手自己回读本地库（最长 8s：`sort_seq` 晚于发送前水位、发送者是自己、文本最小归一后逐字相等），读到自己新落的那条消息 id 才报成功，否则 `WECHAT_SEND_UNKNOWN`；带 `quoteMessageId` → `WECHAT_FEATURE_DISABLED` |
| image | 支持 | 尽力实现：`send_image(filePath, who=显示名, verify=False)` + 小助手本地库回读新图片消息 id；读不到 → `WECHAT_SEND_UNKNOWN` |
| sticker / voice | 支持（脚本） | `WECHAT_FEATURE_DISABLED`（S3 不假装成功；S6 真机验证后再开放） |
| channel | 按脚本 | 只报 `uia`（vendor 的 UIA 驱动，内部会用剪贴板粘贴/回车）；失败/异常 `unknown` |
| foregroundTouched | 按脚本 | 任何真实发送尝试都报 **`true`**：vendor 的 UIA 路径会 `ensure_window → _activate` 激活窗口，OCR 兜底会 `ensure_visible` 置前并可能最小化遮挡窗口。**上游没有已验证的纯后台窗口消息通道**，所以真实适配层不会报 `bg-window`（这是与计划「后台优先」的已知差距，待真机确认；不谎报 `false`） |

- 版本闸：`wechatVersion !== "4.2.0.53"`（或取不到 → `"unknown"`）→ `WECHAT_VERSION_UNSUPPORTED`；`/health` 仍 `ok:true, supported:false` 如实报告，由桥接归一为握手失败。
- 账号守卫：未登录 → `WECHAT_NOT_LOGGED_IN`；登录了但 `account.id` 缺失、未配置 `--expected-account`、或与期望不符 → `WECHAT_ACCOUNT_GUARD_REJECTED`；
  窗口找不到 → `WECHAT_WINDOW_NOT_FOUND`。以上都在碰适配层发送之前拒绝，失败结果 `channel:"unknown", foregroundTouched:false`。
- 适配层异常/超时/不确定 → `WECHAT_SEND_UNKNOWN`（绝不报成功）；明确的 `WECHAT_FOREGROUND_DENIED / FEATURE_DISABLED / RATE_LIMITED(带 retryAfterMs) / WINDOW_NOT_FOUND / NOT_LOGGED_IN / ACCOUNT_GUARD_REJECTED` 按码返回。
- 真实适配层的 vendor 响应分类在 `helper/real_adapter.py::_classify_vendor_response`：vendor 返回「已尝试发送/已操作发送/未确认」类文案时**先回读本地库**——读到自己刚发的同文消息（新 `sort_seq`、自己、正文匹配）才报成功，读不到仍 `WECHAT_SEND_UNKNOWN`；vendor 报成功但库里读不到同样 `WECHAT_SEND_UNKNOWN`。
- **S8/R24 真机根因（不改 vendor）**：上游 `verify=True` 的 `_verify_sent/_verify_attachment_sent` 写死 `sender_id == 2`，而 `sender_id` 是各分片 Name2Id 的 rowid（本机小号 `message_0.db` 里自己=1、filehelper=2）→ 上游把已发出的消息误报「已操作发送，但数据库未确认」。所以适配层调用上游时用 `verify=False`，由自己的 `_find_sent_ids` 用上游已按分片解析好的 `sender_username == 自己` 回读确认（不再依赖 rowid 假设）。

**真实适配层 S3 已知限制**（全部待 R9 真机验证，先如实写在这里）：
- 入站只映射文本 / 图片 / 动画表情 / 语音；文件、视频、链接卡片、位置、通话、系统消息不入站（本代不做文件/视频）。
  `mentionedMe` 在真实适配层恒 `false`（原生 @ 标记未从库解析，@/叫名字由桥接按名字文本兜底）；`quote`/`quotedMe` 恒 `null/false`（引用解析留 S6）；
  媒体条目只带 `mediaId/type`，真实尺寸/mime/时长在取媒体时给（时长暂为 0）。
- 媒体取回只读本机缓存（`MediaDownloader.download_image/download_voice`），不驱动界面下载原图；本机没有 → 404 `WECHAT_NOT_FOUND`。
- 伙伴 `vendor/wechatauto/wx.py` 的 `WeChat` 类未用到（会隐式启动 GUI）；本适配层直接用 `WeChatDB` + `WeChatGUI` + `MediaDownloader` + `MomentDB`。
- 小助手发送后的本地库回读会轮询最长 8s（`SEND_VERIFY_TIMEOUT_SEC`/`SEND_VERIFY_POLL_SEC`）；单次发送请求可能较慢（真机 R24：约 13s 通道 + 回读），桥接超时按发送类「未知」处理并只读对账。
- **发送期间 `/health` 仍要快**：`send_text/send_media` 会长时间持有适配层 `self._lock`（vendor UIA/COM）；`_db_ready()` 在 DB 已初始化后走无锁快路径，`health()` 不再等这把锁（S8 真机缺陷 B：否则 Node 探活 1.5s 超时会误判失联并杀小助手，发送结果变 `WECHAT_SEND_UNKNOWN`）。DB 尚未初始化时仍加锁初始化。
- **发送诊断与有界重试（S8 阶段2B 真机：vendor UIA 偶发报成功但库里没有新消息）**：每次发送尝试写一条脱敏 `send diag` 日志（`vendorStatusKind`/`vendorCategory=success|attempted_uncertain|window|other_failure`/`vendorMessageLen`、`beforeSeq`、`scanOk`、`newRows`/`newSelfRows`/`newSelfTextRows`/`matched`、`readbackWaitedMs`、`attemptMs`、`retryPlanned`、`finalCode`、`elapsedMs`；**不记正文/vendor message 原文/完整 wxid/token/完整 msgId**）。仅当完整回读等待后 `scanOk=True 且 newSelfRows==0`（本地库相对水位没有任何新 self 行）且 vendor 分类为 `success`/`attempted_uncertain`、未抛异常时，才自动再尝试至多 `SEND_NO_LANDING_RETRY_MAX=1` 次（第二次仍须回读到同文 id 才成功，否则 `WECHAT_SEND_UNKNOWN`）。只要出现任何新 self 行（哪怕正文不符）、回读失败或 vendor 抛异常，一律不重试、仍如实 `UNKNOWN`；不会双发。
- **入站媒体读取（S8 阶段2D 真机：图片 404）**：`fetch_media` 先修正 `mediaId` 解码校验（`decode_real_media_id` 返回 `(kind, shard, local_id, index)`，kind 在 `[0]`；旧代码误判 `[1]`（shard）导致每次都 404、根本没进 vendor）。随后：① 先读本机缓存 `MediaDownloader.download_image(chat_id, local_id, save_dir=<data-dir>/media, shard=shard)`（不碰界面；语音用 `download_voice(..., to_wav=False)` 落 `.silk`）；② **图片/动画表情本机缓存为 None 或本地读取抛异常时**，回退 vendor `download_image_original(chat_id, local_id, save_dir=dest_dir, timeout=MEDIA_UI_FETCH_TIMEOUT_SEC=60.0, chat_name=<会话显示名>, shard=shard)` 驱动界面点击气泡/等 `_h.dat` 原件落盘并解密（**可能把微信窗口调前台/点击**；仍持适配层 `self._lock`，与发送串行、不会并发操作界面；`/health` 走 `_db_ready` 快路径仍不阻塞）；③ 语音没有界面回退（vendor 只有本地 `download_voice`），取不到就如实 404。仍取不到：无异常 → `WECHAT_NOT_FOUND`(404)，任一步抛异常 → `WECHAT_HELPER_ERROR`(500)，不返回假文件。每次读取写脱敏 `media diag kind=… chat=… channel=local-cache|vendor-ui-original|none uiTouched=… localCache=hit|miss|error:<Type> uiFallback=not-needed|hit|none|unavailable|error:<Type> result=ok|error code=… sizeBytes=… mime=… elapsedMs=…`（不记路径/wxid/正文/msgId）。媒体读取的桥接→helper 超时 `WECHAT_HELPER_MEDIA_TIMEOUT_MS=120000ms`（只用 getMedia，通用读仍 15s）；MCP 媒体工具总超时 150s。

---

## 7. 给 Node 桥接的调用方式（S4/S5 速查）

```js
import fs from 'node:fs';
import path from 'node:path';

export async function readHelperState(dataDir) {
  // 0600 文件；同一用户读取。Windows 偶尔瞬时 PermissionError → 短暂重试几次。
  const file = path.join(dataDir, 'wechat', 'helper.json');
  for (let i = 0; i < 5; i += 1) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (i === 4) throw e; await new Promise((r) => setTimeout(r, 30)); }
  }
}

export async function callHelper(state, method, pathname, body, { timeoutMs = 15000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${state.port}${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${state.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal,
    });
    return { status: res.status, json: await res.json() };   // 非 2xx 也是标准错误对象；超时按 WECHAT_TIMEOUT / 发送按未知
  } finally { clearTimeout(timer); }
}
```
- 轮询：`GET /v1/chats` → 对白名单会话 `GET /v1/chats/:id/messages`（首次不带 `since`，之后带 `nextCursor`；失去游标返回 404 时不带 `since` 重拉并靠 `msgId` 去重）。
- 发送：`POST /v1/send/{kind}`，`clientMsgId` 一经生成在重试中保持不变；返回 `ok:false` 的发送失败也是 HTTP 200，按 `code` 分支；
  `WECHAT_SEND_UNKNOWN` **不要立即重发**，先只读对账。
- 启动：子进程参数里带 `--expected-account <绑定的小号 wxid>`（或环境变量 `WECHAT_HELPER_EXPECTED_ACCOUNT`）、`--log-file`；从状态文件读端口/令牌。
  退出：Ctrl+C / CTRL_BREAK_EVENT 优雅停；被强杀留下的状态文件下一次启动自动回收。
- 小助手返回的 `call` 失败（连接拒绝/超时）由桥接映射为 `WECHAT_HELPER_NOT_RUNNING` / `WECHAT_TIMEOUT`；小助手自己不产生 `WECHAT_HELPER_NOT_RUNNING`。
- 所有返回体应过 S1 的 `normalize*`（`normalizeHelperHealth`、`normalizeInboundMessage`、`normalizeSendResult`、`normalizeErrorResponse`）。

**Mock（S4/S5/S6 的 Node 测试）**：`scripts/fixtures/wechat/mock-helper.mjs`
```js
import { createMockHelper } from '../fixtures/wechat/mock-helper.mjs';
const h = await createMockHelper({
  expectedAccount: 'wxid_bot_fixture',          // 可选：设了才校验账号归属（默认只校验已登录且 account.id 非空）
  sendScript: ['ok-bg-window', 'fail-send-unknown', { ok: true, channel: 'uia', foregroundTouched: true, sleepMs: 80 }],
  moments: [], momentActions: false, markRead: false,
});
// h.url / h.port / h.token / h.state；h.pushMessage(chatId, msg, {fromSelf})；h.setHealth({loggedIn:false,...})；h.queueSend(...)；h.getSent()；await h.stop()
```
- 与真实 helper 同一套端点/状态码/错误对象/幂等/游标/受管媒体语义；`health.adapter="mock", simulated:true`。
- 脚本名来自共用夹具：`ok-bg-window`、`ok-clipboard-multiple`、`fail-foreground-denied`、`fail-send-unknown`、`fail-version-unsupported`；
  也可给对象（`{ok,channel,foregroundTouched,messageId(s)|omitIds,code,error,hint,retryAfterMs,sleepMs,raise}`）。`omitIds:true` 会被 mock 转成 `WECHAT_SEND_UNKNOWN`（不谎报）。
- 独立进程：`node scripts/fixtures/wechat/mock-helper.mjs --data-dir <临时目录>` 写 `<data-dir>/helper.json`（0600 原子写，字段含 `adapter:"mock", simulated:true`）；`--token` 可固定令牌，`--expected-account` 同真实参数。

---

## 8. 常见错误码与排查

| 现象 | 小助手给出的码 | 处理 |
| --- | --- | --- |
| `/health` 返回 `ok:false, code:"WECHAT_HELPER_ERROR", missingDependencies:[...]` | `WECHAT_HELPER_ERROR` | 按 `requirements.txt` 把缺的包装进小助手使用的 Python 环境后重启；不要装进系统 Python |
| `/health` 的 `wechatVersion` 不是 `4.2.0.53`（或 `unknown`） | 发送：`WECHAT_VERSION_UNSUPPORTED`；桥接握手归一：同码 | 升级/回退到已验收的 4.2.0.53；不绕过；若为 `unknown` 看 `probe.py --self-check` 的进程/安装路径 |
| `loggedIn:false` | `WECHAT_NOT_LOGGED_IN` | 请主人先在微信客户端登录 ta 的小号；小助手不代登录/扫码 |
| 未配 `--expected-account`、账号不是期望小号或认不出 | `WECHAT_ACCOUNT_GUARD_REJECTED` | 启动参数/环境变量给出绑定的小号 wxid；确认登录的是 ta 的小号 |
| 找不到微信主窗口 | `WECHAT_WINDOW_NOT_FOUND` | 保持微信已登录且主窗口可见；不要最小化到托盘不可用状态 |
| 真实通道提交后不能确认 | `WECHAT_SEND_UNKNOWN` | 只读对账（查最近消息）；不要立即用同一或新 id 重发 |
| 同 `clientMsgId` 还在发送 | HTTP 409 `WECHAT_SEND_IN_PROGRESS` | 稍后用同一 `clientMsgId` 重试取结果 |
| 同 `clientMsgId` 换了内容/目标 | HTTP 409 `WECHAT_INVALID_REQUEST` | 每个气泡用新的 `clientMsgId` |
| 标记已读 / 朋友圈互动 / 真实通道表情包、语音、引用 | HTTP 409（或发送端点 HTTP 200 + ok:false）`WECHAT_FEATURE_DISABLED` | S3 未开放；S6 真机验证后实现；不是 bug |
| `filePath` 不在受管目录 / 不存在 | HTTP 400 `WECHAT_INVALID_SEND_REQUEST` | 只发 `<data-dir>/media` 或 `--send-dir` 里的文件 |
| 令牌缺失/错误 | HTTP 401 `WECHAT_UNAUTHORIZED` | 重新读状态文件里的 `token`；不要猜、不要放进 URL/日志 |
| 第二实例启动失败 exit 2 | stderr「拒绝启动」 | 已有活实例在用该状态文件；先停旧实例或换 `--data-dir`/`--state-file` |

---

## 9. 真机探针 `probe.py`（主人醒后 / lead 使用）

```powershell
cd <仓库根>
python wechat-helper\probe.py --self-check
# ↑ 只读：不初始化真实适配层、不读库/聊天、不碰窗口；输出微信进程数、Weixin.exe 文件版本、主窗口/登录窗口是否存在、缺哪些依赖、vendor 清单在否

$d = Join-Path $env:TEMP ('genzai-wechat-probe-' + [guid]::NewGuid().ToString('N'))
python wechat-helper\probe.py --mode readonly --data-dir $d --with-read
# ↑ 只读：真实适配层初始化（需要依赖齐全且已登录），只读文件传输助手最近 3 条入站消息的数量/类型；
#   另给 read.selfSent 只读诊断（自己最近发的消息条数/是否文本/是否有稳定 msgId/是否与探测文案匹配，不含正文）。
#   入站 count 对 filehelper 恒为 0（自己发的不算入站，契约口径）；读库链路是否通看 selfSent.count≥1 与 textMatchesExpected。

python wechat-helper\probe.py --mode send --confirm-send --expected-account <ta 的小号 wxid> --data-dir $d
# ↑ 会真的给文件传输助手（chatId=filehelper）发一条固定探测文案；目标写死只允许 filehelper；输出
#   ok / code / channel / foregroundTouched / wechatVersion / accountMasked / messageIdMasked / elapsedMs
```
- 探针**只允许**目标 `filehelper`（文件传输助手），其它目标直接 `PROBE_TARGET_FORBIDDEN`；send 模式缺 `--confirm-send` 或 `--expected-account` 会拒绝执行。
- 结果模板见 `_work/P73/s3/REAL-SMOKE.md`；今晚（2026-12-18 夜间）**没有运行**任何会读真实库/碰界面/发消息的探针（只跑了 `--self-check`）。

---

## 10. 测试（全部在临时目录，不读写仓库 `data/`）

```powershell
cd <仓库根>\wechat-helper
$env:PYTHONDONTWRITEBYTECODE = '1'
python -m unittest discover -s tests -p "test_*.py" -v     # 123 个用例，全部通过（2026-12-18；用 PATH 上的系统 Python；venv 的 python.exe 是 Windows launcher，子进程 e2e 的 pid 断言不适用 venv launcher）

cd <仓库根>
$env:PATH = '<本机路径>;' + $env:PATH
node scripts\test-wechat-helper-mock.mjs                  # 305 项断言，通过
node scripts\test-wechat-protocol.mjs                     # S1 回归（协议归一）
node scripts\test-wechat-contract-fixtures.mjs            # S1 回归（夹具）
node scripts\test-audit.mjs --concurrency auto --quiet    # 全量门禁（含新增 mock 测试；结果见 _work/P73/s3/REPORT.md）
```
Python 单测覆盖：契约镜像 vs 共用夹具（health/inbound/send-request/send-result/error 正反例）、鉴权与路由、健康握手与版本闸报告、
降级/缺依赖 health、消息归一/去重/自消息过滤/增量游标/历史翻页/limit 夹紧、发送校验/幂等（成功与失败结果重放、换内容 409、TTL 过期）、
并发进行中 409、版本/账号/登录/窗口闸（含未配置期望账号）、适配层声称成功但缺 id/通道非法/抛异常时绝不报成功、通道与前台字段透传、
媒体写管/路径越界拒绝/下载失败、群成员、受管 `filePath`（越界/穿越/不存在/额外 `--send-dir`）、朋友圈读取分页/互动 FEATURE_DISABLED/已读、
日志脱敏（令牌/正文/wxid/群 id/msgId/clientMsgId 不进日志）、状态文件 0600+原子写+并发读不出半截、实例锁/过期回收/归属清理、
子进程端到端（fake）：状态文件字段、鉴权、health/消息/发送/409、第二实例拒绝且不抢状态、优雅退出清理、强杀后下一实例回收旧状态、
`--adapter vendor` 缺依赖时 health/发送/会话的错误码；真实适配层静态检查（vendor 88 文件 MANIFEST 逐字节一致、许可/METADATA、id/cursor 编解码、
`_feed_to_moment` 映射、探针只读自检与目标白名单）。

---

## 11. 第三方与许可

- `vendor/wechatauto/`：**wechatauto-replica 1.3.0.3**，Apache-2.0，上游 https://github.com/fanyuantaier/wechatauto-replica ，
  PyPI wheel SHA-256 见 `vendor/NOTICE.md`；88 文件 / 2,011,754 字节，`MANIFEST.sha256` 与上游参考副本逐字节一致；未改上游源码。
- 许可文本随包保留在 `vendor/wechatauto/dist-info/licenses/LICENSE`（标准 Apache-2.0 全文），归属见 `vendor/NOTICE.md`、`docs/THIRD-PARTY.md`。
- 参考项目 `_work/refs/whale_girl`（AGPL-3.0）只读、不进仓库；本项目未复制其代码/提示词/素材。
- 兼容层、mock、测试、文档均为本项目原创（P73-S3）。
