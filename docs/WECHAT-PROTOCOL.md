# 微信小助手 ↔ 桥接 JSON 协议（v1；P73-S3 实现口径）

> 状态：**P73-S1 草案 + S3/S4/S6 实现补充**（2026-12-18；见 §9.1–§9.3）。这是接口合同与实现口径；**真机验收结果（2026-12-18 主人明确「通过，收尾」；通过项/未验保留/未决问题）以 [`docs/WECHAT.md`](WECHAT.md) §13、`_work/P73/ACCEPT.md` §13 与 `_work/P73/s8/REPORT.md` 为准**，本文只作协议/实现口径（S8 阶段 1–2D 的真机校准已在 §5/§9 相关段落补记）。
> S3 已按本协议实现独立 Python 小助手（`wechat-helper/`）与 Node mock（`scripts/fixtures/wechat/mock-helper.mjs`），
> 并在 §9.1 记录了 S3 落地的兼容补充（新增字段/HTTP 状态映射/游标与幂等边界/真实适配层 S3 能力限制）。
> **原有字段、枚举、错误对象、版本闸、账号守卫、`clientMsgId` 幂等、三名单等安全语义均未改动**；新增的只是向后兼容字段与更明确的边界说明。
> 小助手是 Python 独立进程（只做「手和眼」），桥接是现有 Node 进程里新增的 `src/bridge/wechat/*`；
> 真实微信行为（读取库、UIA 通道、朋友圈入口）**以 S3 真机验证为准**，标了「可调整」的细节允许由 lead
> 在保持调用方兼容的前提下按真机结果修订，并同步更新 [`src/wechat/protocol.js`](../src/wechat/protocol.js)、
> 夹具与测试。纯逻辑模块与默认值见 [`src/wechat/config.js`](../src/wechat/config.js) 及工作区 `_work/P73/CONTRACT.md`。
> 机器可读样例在 [`scripts/fixtures/wechat/`](../scripts/fixtures/wechat/README.md)。

## 1. 传输、鉴权与运行态

| 项 | 约定 |
| --- | --- |
| 绑定 | 只监听 `127.0.0.1`，端口由系统分配（随机端口），不绑 `0.0.0.0`、不经局域网/公网暴露 |
| 协议 | HTTP/1.1 + JSON（UTF-8）；请求/响应都是单个 JSON 对象；发送的媒体文件不内嵌 base64 |
| 鉴权 | **每次小助手启动随机生成令牌**（至少 32 字节熵）；每个请求带 `Authorization: Bearer <token>`；不把令牌放进 URL/查询串/日志；常量时间比较；缺失或错误返回 `401 WECHAT_UNAUTHORIZED` |
| 运行态 | 令牌、端口、pid 只写运行态文件 `data/wechat/helper.json`（权限 0600、不进 git、不进日志）；桥接与运行态文件同机同用户读取 |
| 超时 | 桥接侧用 `wechat.helper.healthTimeoutMs`（默认 1500ms）等配置控超时；小助手不得挂死：窗口/库异常时尽快返回错误 JSON |
| 日志 | 小助手与桥接都不打正文、令牌、完整 wxid；需要诊断时打长度/哈希/脱敏 id，由上层审计另行处理 |
| 基础路径 | `http://127.0.0.1:<随机端口>`；版本路径前缀 `/v1/` |

当前不引入 WebSocket/SSE；入站消息由桥接**轮询** `/v1/chats` 与 `/v1/chats/:id/messages?since=` 获取（至少一次投递，靠 `msgId` 去重）。

S3 实现口径：`Authorization` 的 scheme 大小写不敏感（`Bearer`/`bearer` 均可），令牌按原样精确比较；`/health` 与未知路径也先鉴权（缺失/错误一律 401）。单个请求体上限 1 MiB（超限 400 `WECHAT_INVALID_REQUEST`；发送端点 400 `WECHAT_INVALID_SEND_REQUEST`）；不支持 `Transfer-Encoding: chunked`（400）。运行态文件字段见 §9.1。

### 1.1 通用响应与错误对象

成功响应的 `ok` 为 `true`；失败响应的 `ok` 为 `false`，固定形状：

```json
{ "ok": false, "code": "WECHAT_HELPER_NOT_RUNNING", "error": "微信小助手未启动或无法连接", "hint": "在微信页启动小助手，或检查 helper.autoStart/pythonPath" }
```

- `code`：大写下划线机器码（见 §8），调用方按 `code` 分支，不解析 `error`。
- `error`：给人看的发生什么；`hint`：怎么办（不泄露密钥/正文）。
- 可带 `retryAfterMs`（限频/冷却时；非负整数毫秒）。
- HTTP 非 2xx 时响应体仍是上面的 JSON 错误对象（不是纯文本/HTML）；规范状态码：
  `400` 请求非法、`401` 未授权、`404` 对象不存在、`405` 方法不对、`409` 状态冲突（如发送进行中；**发送端点上的版本闸/账号守卫/未登录/限频等发送语义失败是 HTTP 200 + `ok:false` 发送结果**，见 §5.1 与 §9.1；`/health` 版本不符仍是 HTTP 200 + `ok:true, supported:false`，由桥接归一）、
  `429` 过于频繁（带 `retryAfterMs`）、`500` 小助手内部错误。桥接对超时/连接拒绝按 `WECHAT_HELPER_NOT_RUNNING`/`WECHAT_TIMEOUT` 处理。
- 422 语义但统一落到 `409`/`400` 即可；调用方不依赖具体 4xx 细分，只看 `code`。
- S3 明确：未知路径 `404 WECHAT_NOT_FOUND`；已知路径方法不对 `405 WECHAT_INVALID_REQUEST`；`WECHAT_FEATURE_DISABLED` 走 `409`（发送端点上「不支持该发送类型/引用」则仍是 HTTP 200 + `ok:false` 的发送结果，见 §5.1）；`WECHAT_UNAUTHORIZED` 恒 401。

## 2. 健康 / 版本握手

`GET /health`（也需令牌）——样例：[`ok-logged-in.json`](../scripts/fixtures/wechat/health/ok-logged-in.json)。

```json
{
  "ok": true,
  "protocolVersion": 1,
  "helperVersion": "0.1.0-s1-contract",
  "wechatVersion": "4.2.0.53",
  "loggedIn": true,
  "windowFound": true,
  "account": { "id": "wxid_bot_fixture", "name": "小助手（夹具）" }
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `protocolVersion` | number（整数） | 当前为 `1`；与本协议不符 → `WECHAT_PROTOCOL_UNSUPPORTED` |
| `helperVersion` | string | 小助手自身版本；仅展示/诊断，不用于放行判断 |
| `wechatVersion` | string | 本机微信版本，必须等于 **`4.2.0.53`**（开发/验收期固定）；不符 → 握手失败 `WECHAT_VERSION_UNSUPPORTED` |
| `loggedIn` | boolean | ta 的小号当前是否已登录；缺失/非布尔按失败处理；`false` 映射 `WECHAT_NOT_LOGGED_IN` |
| `windowFound` | boolean | 微信主窗口当前是否可定位；`false` 时发送会失败为 `WECHAT_WINDOW_NOT_FOUND`（可继续只读库收消息，以真机为准） |
| `account` | object 或 null | `{id, name}`；`loggedIn=true` 时 `id` 必须是非空稳定 wxid（账号守卫用）；未登录时可为 `null` |

**版本闸（硬约束）**：小助手启动握手时报告 `wechatVersion`；只要不是 `4.2.0.53`，桥接与小助手都拒绝发送并在上层显示
`WECHAT_VERSION_UNSUPPORTED`，不偷偷兼容未知版本、不提供绕过开关。健康归一由 `normalizeHelperHealth` 完成
（`src/wechat/protocol.js`）；未登录不是校验错误（返回 `ok:true, loggedIn:false`），由调用方转成 `WECHAT_NOT_LOGGED_IN`。

S3 新增的兼容字段（均向后兼容，调用方可忽略）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `supportedVersion` | string | 固定 `"4.2.0.53"`（与 `normalizeHelperHealth` 的常量一致） |
| `supported` | boolean | `wechatVersion === "4.2.0.53"`；版本不符时 `/health` 仍返回 HTTP 200 + `ok:true, supported:false, wechatVersion:"<实际版本或 unknown>"`，由 `normalizeHelperHealth` 归一为 `WECHAT_VERSION_UNSUPPORTED`（小助手发送端点同时硬拒） |
| `adapter` | string | `vendor`（真实适配层）/ `fake`（单测/演示）/ `mock`（Node mock） |
| `simulated` | boolean | `true` 表示不是真机结果（fake/mock） |
| `dependencies` | object | `{ok:boolean, missing:string[]}`；真实适配层逐模块报告依赖是否齐全 |
| `missingDependencies` | array | 仅降级时：`[{module, requirement}]` |
| `detail` | string | 可选诊断码：`dependencies_missing` / `db_unavailable` / `db_init_failed` / `database_unavailable` / `weixin_process_not_found` / `vendor_import_failed`（不含密钥/正文/wxid） |

**缺依赖/不可用时的 `/health`**：HTTP 仍是 200，但响应体是标准错误对象形状并附带诊断字段：
`{ok:false, code:"WECHAT_HELPER_ERROR", error:"小助手缺少运行依赖：…", hint:"…", protocolVersion, helperVersion, adapter, simulated, wechatVersion, loggedIn:false, windowFound, account:null, missingDependencies:[...], dependencies:{ok:false, missing:[...]}}`。
`normalizeHelperHealth` 对 `ok:false` 原样透传 `code/error/hint`（即 `WECHAT_HELPER_ERROR`），桥接据此显示「小助手依赖缺失」而不是误报「未登录」。
真实适配层在缺依赖时**不会 Import 上游库**；`wechatVersion` 来自只读进程/文件版本探测（取不到为 `"unknown"`），`windowFound` 来自只读顶层窗口枚举。

**账号守卫**：发送前小助手必须确认当前登录账号 == 桥接/绑定配置期望的小号 id；认不出或对不上返回
`WECHAT_ACCOUNT_GUARD_REJECTED`，**不发送**。窗口找不到返回 `WECHAT_WINDOW_NOT_FOUND`；不会拿另一个登录账号凑合。

## 3. 会话、消息、成员、媒体

路径里的 `:id`（chatId / msgId）必须是 `encodeURIComponent` 后的单段；非法/不存在返回 `WECHAT_NOT_FOUND`。
列表类响应都 `ok:true`，字段可向后兼容地增加；调用方忽略未知字段。

### 3.1 会话列表 `GET /v1/chats`

```json
{ "ok": true, "chats": [
  { "chatId": "10001@chatroom", "chatType": "group", "name": "测试群", "lastMessageAt": 1800000001000, "unreadCount": 2, "lastMessageId": "wxmsg-fixture-0002" }
] }
```

必填：`chatId`（非空）、`chatType`（`private`|`group`）、`name`（可为空串）。建议带 `lastMessageAt`（Unix 毫秒）、`unreadCount`（非负整数）、
`lastMessageId`。仅返回当前账号可见的会话（含群）；是否处理由桥接的三名单决定。

S3：五个字段都保证存在；真实适配层 S3 的 `lastMessageId` 固定为空串 `""`（不逐会话多查一次库），`lastMessageAt` 由微信 session 表的秒级时间换算为毫秒。非法的行被丢弃只记数量。

### 3.2 消息增量 / 历史 `GET /v1/chats/:id/messages`

查询参数（二选一或都不传）：

| 参数 | 含义 |
| --- | --- |
| `since=<cursor>` | **增量**：返回该游标之后的新消息；`since` 取上一次响应的 `nextCursor`（不透明字符串）。不传 = 首次拉取（最近一页，建议 50 条，按时间升序） |
| `before=<messageId>` | **历史翻页**：返回该消息之前的一页旧消息（按时间升序），用于补历史/翻上下文 |
| `limit=<n>` | 可选，建议 1–100，默认 50；越界由小助手夹紧 |

```json
{ "ok": true, "messages": [ /* 入站消息，见 §4，按 timestamp 升序 */ ], "nextCursor": "opaque-cursor", "hasMore": false }
```

- `messages` 中每条都必须满足 §4 的入站结构（`normalizeInboundMessage` 能通过）。
- `nextCursor` 只在增量轮询时有意义；没有新消息时返回 `messages: []` 且 `nextCursor` 保持/推进（小助手保证幂等语义）。
- 历史翻页从 `messages[0].msgId` 取 `before`；`hasMore=false` 表示没有更早消息。
- 游标是不透明字符串（可由最新 `msgId`/时间戳/库游标组成，**具体编码以 S3 真机为准，可调整**）；不保证跨微信库重建后仍有效，失效时小助手返回 `WECHAT_NOT_FOUND` 或从当前页重新开始，桥接按 `msgId` 去重。
- 桥接不能在轮询里依赖「刚好一次」：同一条消息可能被返回多次，去重键是 `msgId`（见 §7）。

S3 实现口径（边界已由 `wechat-helper/tests/test_messages.py` 与 mock 测试钉住）：

- `limit` 缺省 50、夹紧到 1–100；**非整数 → 400 `WECHAT_INVALID_REQUEST`**。`since` 与 `before` 同时给 → 400 `WECHAT_INVALID_REQUEST`；`since=` 空串等同不传（首次拉取）。
- `since` 无效/越界/不是本小助手的游标 → 404 `WECHAT_NOT_FOUND`（桥接改为不带 `since` 重拉并靠 `msgId` 去重）；`before` 指向的消息不存在 → 404 `WECHAT_NOT_FOUND`。
- 返回的 `messages` 恒按 `timestamp` 升序（同毫秒保持适配层/库顺序）；同一页重复 `msgId` 只保留一条；**自己发的消息不作为入站返回**（不走 `fromSelf` 字段，直接不列入）。
- 首次拉取（不带 `since`/`before`）：最近 `limit` 条入站，`nextCursor` 指向当前最新位置，`hasMore` 表示还有更早消息；`since` 模式没有新消息时 `messages:[]` 且 `nextCursor` 不变。
- `before` 历史模式：`nextCursor` 固定为 `null`（不是空串），`hasMore=false` 表示没有更早消息。
- 小助手产出的每条消息都先过小助手自己的 `normalizeInboundMessage` 镜像：坏行**丢弃并只记数量**（不会把非法对象发给桥接导致整页失败）；`chatId` 与请求不一致的行丢弃。
- 真实适配层 S3 只产出**文本 / 图片 / 动画表情 / 语音**四类入站（其他类型、系统消息、自己发的、无发送者的行不入站）；`mentionedMe` 恒 `false`、`quote` 恒 `null`/`quotedMe:false`、`senderName` 可能为空串、媒体条目的尺寸/时长可由取媒体接口再取。这是 S3 的已知限制，桥接仍按 §4 的文本名字兜底判定 @/叫名字。

### 3.3 群成员 `GET /v1/chats/:id/members`

```json
{ "ok": true, "members": [ { "userId": "wxid_friend_fixture", "name": "朋友", "alias": "", "isAdmin": false } ] }
```

必填 `userId`、`name`（可为空串）；`alias`/`isAdmin` 可选。私聊会话返回两名成员或 `WECHAT_NOT_FOUND` 由 S3 定；
只有白名单群的成员查询会暴露给模型（S4 硬闸）。

S3 定为：**私聊会话 → 404 `WECHAT_NOT_FOUND`**；未知会话 → 404 `WECHAT_NOT_FOUND`；群聊返回 `members[]`，每项固定含 `userId/name/alias/isAdmin`（`alias` 可为空串，`isAdmin` 为布尔）。真实适配层 S3 的 `alias` 固定为空串、`isAdmin` 取上游的「是否群主」（上游只暴露群主标记，未区分管理员角色；待真机/后续再细化）。

### 3.4 媒体获取 `GET /v1/messages/:msgId/media/:mediaId`

```json
{ "ok": true, "media": {
  "mediaId": "media-fixture-0001", "type": "image", "mime": "image/png", "sizeBytes": 123456,
  "durationMs": 0, "width": 1080, "height": 1440,
  "path": "D:/genzai-fixture/data/wechat/media/media-fixture-0001.png"
} }
```

- 小助手把媒体下载/转存到自己的受管缓存目录（桥接传入的 `data/wechat/media/`，不覆盖任意路径），响应用绝对 `path` 指向该缓存文件。
- 桥接/S6 把 `path` 当不可信输入：只允许读取该受管目录内的文件（规范化后前缀校验、拒绝对任意本机路径的请求）。
- 找不到媒体（已过期/被清理）→ `WECHAT_NOT_FOUND`；下载失败 → `WECHAT_HELPER_ERROR` 或 `WECHAT_TIMEOUT`（S3 定），不得返回伪造的空文件。
- 不提供任意本机路径发送：图片/表情/语音发送的 `filePath` 只能是桥接从受控库/当前会话已收到媒体解析出的文件（见 §5）。

S3 实现口径：

- 只能取**本进程此前通过 `/v1/chats/:id/messages` 返回过**的消息的媒体（内存索引上限 5000 条；重启后先重拉消息再取）；未知 `msgId`/不属于该消息的 `mediaId` → 404 `WECHAT_NOT_FOUND`，不猜路径、不返回空文件。
- 小助手把文件写到 `<data-dir>/media/` 下的确定性文件名（由 msgId+mediaId 哈希得名，不用外部传入的原始 id 拼路径），响应 `media.path` 是受管目录内的绝对路径；服务层校验 `realpath` 必须仍在 `media/` 内，否则 500 `WECHAT_HELPER_ERROR`（不回传越界路径）。
- `sizeBytes` 是落盘文件的实际字节数；`mime` 按文件头/扩展名判定（未知可为空串）；`width/height/durationMs` 未知时为 0（不虚报尺寸；真实适配层 S3 的语音时长暂为 0）。
- 真实适配层媒体读取（S8 阶段2D 真机修正）：`msgId` 解码为 `(chatId, shard, local_id)`、`mediaId` 解码为 `(kind, shard, local_id, index)`，校验 `kind ∈ image|sticker|voice` 且分片/local_id 与消息一致（旧代码误把 `mparsed[1]`（shard）当 kind，导致真实媒体请求在进 vendor 前就 100% 404，已修）。随后先读本机缓存 `MediaDownloader.download_image/download_voice`（不碰界面）；**图片/动画表情本机缓存为 None（或本地读取抛异常）时回退 vendor `download_image_original(user, local_id, save_dir=受管media, timeout=60s, chat_name=显示名, shard=…)` 驱动界面点击/等 `_h.dat` 原件落盘并解密**（可能把微信窗口调前台/点击；在适配层大锁内与发送串行；脱敏 `media diag` 记录 `channel=local-cache|vendor-ui-original|none`、`uiTouched`、各阶段结果类别、大小/mime/耗时，不记路径/wxid/正文）。回退仍 None → 404 `WECHAT_NOT_FOUND`；回退/本地抛异常 → 500 `WECHAT_HELPER_ERROR`；不返回假文件。语音仍只读本机缓存（vendor 仅 `download_voice` 读 `media_*.db` 的 VoiceInfo，落 `.silk`，不转 WAV；无界面回退 → 未在本机播放/接收过则 404 `WECHAT_NOT_FOUND`）；动画表情走同一先本地后回退流程，但 vendor 原件 API 只认 local_type=3 的图片行，多数动画表情仍如实 404。媒体读取超时：桥接→helper `GET /v1/messages/:msgId/media/:mediaId` 用 `WECHAT_HELPER_MEDIA_TIMEOUT_MS=120000`（`tool-service` 的 `helperTimeouts.mediaTimeoutMs` 默认 120s）；MCP 媒体工具（`wx_get_message_images`、`wx_collect_sticker`、`wx_transcribe_voice`）总超时 `WECHAT_MCP_MEDIA_TIMEOUT_MS=150000`；其它只读工具/通用读仍 15s/30s。

### 3.5 标记已读（预留）`POST /v1/chats/:id/read`

请求体 `{ "upToMessageId": "wxmsg-fixture-0002" }`（可选）；成功 `{ "ok": true }`。`wx_mark_read` 的 S4 工具需要它；
若真机读取库不支持回写已读，此端点可返回 `WECHAT_FEATURE_DISABLED`（带 hint），不能假报成功。

S3：真实适配层与假适配层缺省都返回 **HTTP 409 `WECHAT_FEATURE_DISABLED`**（hint 说明本地库只读、已读回写待真机验证）；空 body 视为 `{}`；未知会话先 404；`upToMessageId` 给了非字符串/空白 → 400 `WECHAT_INVALID_REQUEST`。只有显式启用 `markRead` 的 mock（S4/S5 测试用）会成功并记录。

## 4. 入站消息结构

所有来自小助手的消息（轮询结果、历史、事件）使用同一形状；归一函数 `normalizeInboundMessage`。
样例：[`inbound/private-text.json`](../scripts/fixtures/wechat/inbound/private-text.json)、[`inbound/group-at.json`](../scripts/fixtures/wechat/inbound/group-at.json)、
[`inbound/group-quote.json`](../scripts/fixtures/wechat/inbound/group-quote.json)、[`inbound/private-rich.json`](../scripts/fixtures/wechat/inbound/private-rich.json)。

| 字段 | 类型 | 必填 | 归一/约定 |
| --- | --- | --- | --- |
| `msgId` | string | 是 | 稳定非空；同一条消息重取/重启后不变；桥接去重主键（本账号范围内） |
| `chatId` | string | 是 | 会话对象：私聊 = 对方 id；群聊 = 群 id（如 `10001@chatroom`） |
| `chatType` | string | 是 | 只允许 `private` / `group`；其他值整条拒收 |
| `senderId` | string | 是 | 发送者稳定 id（wxid）；群里是具体发言人，不是群 id |
| `senderName` | string | 是 | 发送者显示名；没有昵称传 `""`（不能是 null/省略，否则拒收） |
| `text` | string | 否（缺省 `""`） | 纯文本；语音/图片没有文字时传空串；非字符串拒收 |
| `timestamp` | number（整数） | 是 | **Unix 毫秒**（≥0）；不接受 ISO 字符串/浮点/负数；数字字符串会归一成数字 |
| `mentionedMe` | boolean | 否（缺省 false） | helper 原生的「@ 了当前登录账号」判断，是 @ 的主口径；`1`/`"true"` 会布尔化为 true，其余当 false |
| `quote` | object 或 null | 否（缺省 null） | 引用消息：`{msgId, senderId?, senderName?, text?, quotedMe?}`；`msgId` 必填非空 |
| `quotedMe` | boolean | 否（缺省 false） | 被引用的是 ta 自己发的消息；`quote.quotedMe=true` 或顶层 `quotedMe=true` 任一成立即 true |
| `media` | array | 否（缺省 `[]`） | 每条 `{mediaId, type, mime?, sizeBytes?, durationMs?, width?, height?}`；`type ∈ image|sticker|voice`；`mediaId` 非空 |

归一后的输出固定为：

```json
{ "msgId": "…", "chatId": "…", "chatType": "private", "senderId": "…", "senderName": "…", "text": "…",
  "timestamp": 1800000000000, "mentionedMe": false, "quote": null, "quotedMe": false, "media": [] }
```

**注意**：`mentionedMe` 只表示 native @；「文字里叫了 ta 的名字/别名」由桥接用 `isMentioned/findMentionedName`（`src/wechat/policy.js`）
按 `wechat.group.names` + `wechat.group.aliases` 纯文本兜底判断（去空白/零宽、NFKC、大小写不敏感）。名字命中不要求 helper 设置 `mentionedMe`。
实时推送协议未定（当前用轮询）；若 S3 真机发现轮询延迟不可接受，可在保持本消息结构不变的前提下新增推送通道（由 lead 决定并更新本文）。

S3 补充：消息结构不新增字段（仍固定 11 个归一字段）；自己发的消息直接不返回（不引入 `fromSelf`）。真实适配层的字段限制见 §3.2 末条。

## 5. 发送接口

四个端点（均需令牌，`Content-Type: application/json`）：

| 端点 | 请求体（`kind` 由路径隐含，不放在 body） |
| --- | --- |
| `POST /v1/send/text` | `{chatId, chatType, clientMsgId, text, quoteMessageId?, typingDraft?}`（`typingDraft` 为 P74-S9 R29 可选实验字段） |
| `POST /v1/send/image` | `{chatId, chatType, clientMsgId, filePath}` |
| `POST /v1/send/sticker` | `{chatId, chatType, clientMsgId, filePath}` |
| `POST /v1/send/voice` | `{chatId, chatType, clientMsgId, filePath, durationMs?}` |

请求校验在桥接侧由 `validateSendRequest` 完成（它比 body 多一个 `kind` 字段；校验通过后按 `kind` 选端点、删掉 `kind` 发送）。
样例：[`send-request/text.json`](../scripts/fixtures/wechat/send-request/text.json)、[`send-request/text-quote.json`](../scripts/fixtures/wechat/send-request/text-quote.json)、
[`send-request/image.json`](../scripts/fixtures/wechat/send-request/image.json)、[`send-request/sticker.json`](../scripts/fixtures/wechat/send-request/sticker.json)、
[`send-request/voice.json`](../scripts/fixtures/wechat/send-request/voice.json)。

- 公共必填：`chatId` 非空、`chatType ∈ private|group`、`clientMsgId`（幂等键，见 §7）。
- `text`：当前版本只发文字；**一条请求 = 一个气泡**，桥接已按 `splitWechatReply` 拆好；`text` 非空白且 ≤ 4000 Unicode 码点
  （超限 `WECHAT_TEXT_TOO_LONG`）；带 `quoteMessageId` 时**原样发送 text、不修改内容**，引用只挂在对应请求上。
- `image`/`sticker`/`voice`：`filePath` 非空（≤1024 字符，不含 NUL/换行），由桥接从受控图片库/表情库/当前会话收到的媒体解析出来；
  模型/群友不能直接指定任意本机路径（S4/S6 硬闸）；小助手只读该文件发送，不访问网络路径。`voice.durationMs` 可选（0–600000）。
- **不做文件/视频发送**（主人拍板 #20）。
- **`typingDraft?`（P74-S9 R29 草稿占位「正在输入」实验，可选、默认不传/不启用；R30 真机待验）**：仅 `POST /v1/send/text` 读取；形状 `{"enabled": true, "holdMs": <整数毫秒>}`，`holdMs` 限制 **200–15000**。`enabled` 必须是布尔；`enabled:false`/`null`/省略一律不出现在归一后的 `request` 里（请求体与旧版逐字段一致）；`enabled:true` 但 `holdMs` 缺失/非整数/越界 → 400 `WECHAT_INVALID_SEND_REQUEST`。**带 `quoteMessageId` 的 text 或任何媒体/表情/语音请求即使带了该字段也被归一丢弃（不启用草稿占位）**。该字段不进入 `clientMsgId` 幂等指纹（同一 `clientMsgId` 的正文/目标/引用没变就仍是同一请求）；是否真正走草稿由 helper 真实适配层按安全流程决定，fake 适配层只记录选项。**旧助手忽略未知字段 → 普通发送；明确 4xx 拒绝该字段的助手由桥接用同一 `clientMsgId` 改发一次不带 `typingDraft` 的普通请求。**共享契约夹具：`scripts/fixtures/wechat/typing-draft-cases.json`（Node `src/wechat/protocol.js` 与 Python `wechat-helper/helper/contract.py` 同口径）。

### 5.1 发送结果（HTTP 200）

已通过鉴权且请求格式合法的发送尝试统一返回 `200` + 发送结果对象；`normalizeSendResult` 完成归一。

成功：

```json
{ "ok": true, "clientMsgId": "wcm-1800000000000-0001", "messageId": "wxmsg-out-fixture-0001",
  "channel": "bg-window", "foregroundTouched": false }
```

允许多个 id：`messageIds: ["…","…"]`（没有单个 `messageId` 时取第一个为 `messageId`；两者都给时以 `messageId` 为首并去重）。

失败（尝试过或尝试前被守卫拦下）：

```json
{ "ok": false, "clientMsgId": "wcm-1800000000000-0006", "code": "WECHAT_SEND_UNKNOWN",
  "error": "点击发送后没有读到服务端消息 id，结果未知", "hint": "先查最近消息确认是否已发出；不要用同一 clientMsgId 立即重发",
  "channel": "bg-window", "foregroundTouched": false }
```

| 字段 | 成功 | 失败 | 约定 |
| --- | --- | --- | --- |
| `ok` | `true` | `false` | 小助手报告的发送成败（不是「HTTP 成功」） |
| `messageId` / `messageIds` | 至少一个非空 | 不需要 | 成功必须能指出服务端消息 id；拿不到 id 就应报 `WECHAT_SEND_UNKNOWN`，不能报成功 |
| `channel` | 必须具体 | 可选（缺省 `unknown`） | 本次实际走的通道：`bg-window`（后台窗口消息）、`uia`、`clipboard`、`ocr`、`unknown`；成功不能报 `unknown` |
| `foregroundTouched` | 必须是 boolean | 可选（缺省 false） | 这次发送有没有碰过前台；必须如实，兜底碰前台也要报 true |
| `code`/`error`/`hint` | — | `code` 必填（`WECHAT_*`），`error`/`hint` 可空串 | 失败原因与处理提示；不能吞掉失败 |
| `retryAfterMs` | — | 限频时可选 | 非负整数毫秒 |
| `deduplicated` | 可选，缺省 false | — | `true` 表示命中 `clientMsgId` 去重、返回已保存结果、没有再次发送 |
| `clientMsgId` | 原样带回（推荐） | 原样带回（推荐） | 便于 outbox 对账；`normalizeSendResult` 不依赖它 |

通道优先级（主人拍板 #8）：默认 `wechat.send.backgroundFirst=true`，先试后台窗口消息 → UIA → 剪贴板/快捷键等兜底；
兜底需要短暂前台时若被设置拒绝，返回 `WECHAT_FOREGROUND_DENIED`，不谎报成功。具体各通道真机可用性以 S3 为准，但 **结果字段与枚举不变**；
若 S3 发现必须新增通道名，须同步改 `SEND_CHANNELS`、夹具与本节。

发送端点的 HTTP 状态：

- `200`：请求格式合法、已进入发送尝试（包括 `ok:false` 的发送失败结果：版本闸、账号守卫、未登录、窗口找不到、需前台被拒、结果未知、限频等）。
- `400 WECHAT_INVALID_SEND_REQUEST`：JSON 缺字段/类型错/未知 kind；
- `401 WECHAT_UNAUTHORIZED`：令牌缺失或错误；
- `404 WECHAT_NOT_FOUND`：chatId 不存在；
- `409 WECHAT_SEND_IN_PROGRESS`：同一 `clientMsgId` 正在发送中（稍后带同一 id 重试会拿到结果）；
- `500 WECHAT_HELPER_ERROR`：小助手内部错误（桥接按失败/未知处理，不假定已发出）。

桥接的判定次序：本地三名单/敏感内容/路径硬闸 → 分条/节奏/限频 → 写 outbox → 调小助手 → 按结果落账（§7）。
小助手侧也必须做版本闸与账号守卫（不信调用方）；任何守卫拒绝都不触碰发送 UI。

S3 实现口径（小助手侧）：

- **`filePath` 受管**：image/sticker/voice 的 `filePath` 必须是本地绝对路径，`realpath` 后位于 `<data-dir>/media/` 或启动参数 `--send-dir` 指定的受管目录内且是普通文件；否则 **HTTP 400 `WECHAT_INVALID_SEND_REQUEST`**（不进入幂等表、不发送）。这比 `validateSendRequest` 的纯格式校验更严，是桥接之外的第二道路径闸。
- **`clientMsgId` 幂等**：小助手进程内保存每个 `clientMsgId` 的请求指纹与结果（至少 10 分钟，实现为 24h TTL；内存态，重启丢失）；**成功与失败结果都保存**。
  已完成重复 → 200 + 原结果 + `deduplicated:true`（失败结果重放也在原失败对象上加 `deduplicated:true`；`normalizeSendResult` 对失败结果忽略这个额外字段）；发送中重复 → 409 `WECHAT_SEND_IN_PROGRESS`；**同 `clientMsgId` 但请求指纹不同（内容/目标/类型/文件）→ 409 `WECHAT_INVALID_REQUEST`**（不是 `WECHAT_INVALID_SEND_REQUEST`，因为格式合法而是幂等键冲突）。
  被版本闸/账号守卫/窗口闸拒绝的请求同样存入幂等表：修好状态后用旧 `clientMsgId` 重试仍返回旧失败（不偷发），必须换新的 `clientMsgId` 才真正尝试发送。
- **发送前闸顺序**：健康/依赖（`ok:false` 透传其 `code`，如 `WECHAT_HELPER_ERROR`）→ 版本（`WECHAT_VERSION_UNSUPPORTED`）→ 登录（`WECHAT_NOT_LOGGED_IN`）→ 账号守卫（`account.id` 缺失、未配置 `--expected-account`、或与期望不符 → `WECHAT_ACCOUNT_GUARD_REJECTED`）→ 窗口（`WECHAT_WINDOW_NOT_FOUND`）→ 适配层。以上拒绝都返回 HTTP 200 + `{ok:false, clientMsgId, code, error, hint, channel:"unknown", foregroundTouched:false}`，不触碰发送通道。
- **不谎报成功**：适配层/真实通道声称成功，但结果经 `normalizeSendResult` 校验不合法（没有 `messageId(s)`、通道是 `unknown` 或非枚举、`foregroundTouched` 不是布尔）→ 小助手返回 `WECHAT_SEND_UNKNOWN`（不确定，桥接先对账）。适配层抛异常/超时（除明确未发出的码：VERSION_UNSUPPORTED / ACCOUNT_GUARD_REJECTED / NOT_LOGGED_IN / WINDOW_NOT_FOUND / FOREGROUND_DENIED / FEATURE_DISABLED / RATE_LIMITED / INVALID_SEND_REQUEST / NOT_FOUND 外）一律 `WECHAT_SEND_UNKNOWN`。
- **并发**：发送尝试由发送锁串行化（不同 `clientMsgId` 排队）；同一 `clientMsgId` 在途时重复请求 409。
- **S3 真实适配层能力（S8/R24 真机校准；S8 阶段2B 补充）**：`text`（不带 `quoteMessageId`）与 `image` 为尽力实现：vendor `WeChatGUI.send_msg/send_image(..., verify=False)` 只负责提交发送；结果由小助手自己回读本地库确认（轮询最长 8s：`sort_seq` 晚于发送前水位、发送者是自己、文本最小归一后逐字相等），拿到自己新落的那条消息 id 才报成功，否则 `WECHAT_SEND_UNKNOWN`。**不用上游 `verify=True`**：其 `_verify_sent/_verify_attachment_sent` 写死 `sender_id == 2`，而该值是各分片 Name2Id 的 rowid（本机小号自己=1），会把已发出的消息误报「数据库未确认」；vendor 逐字节不动，兼容层只在 `helper/real_adapter.py`。**有界安全重试（S8 阶段2B）**：完整回读 8s 后若 `scanOk=true 且 newSelfRows==0`（本地库相对发送前水位没有任何新 self 行）且 vendor 分类为 `success`/`attempted_uncertain`、未抛异常，适配层自动再尝试至多 `SEND_NO_LANDING_RETRY_MAX=1` 次；第二次仍须回读到同文新行 id 才报成功，否则仍 `WECHAT_SEND_UNKNOWN`。只要出现任何新 self 行（哪怕正文对不上）、回读失败或 vendor 抛异常，一律不自动重发、仍如实 `UNKNOWN`；每次尝试写脱敏 `send diag`（仅类别/长度/计数/耗时，无正文/完整 wxid/令牌/msgId）。带 `quoteMessageId` 的 text、`sticker`、`voice` → HTTP 200 + `{ok:false, code:"WECHAT_FEATURE_DISABLED", …}`（S6 真机验证后再开放）。真实适配层只可能报 `channel:"uia"`（vendor 的 UIA 驱动；内部会用剪贴板粘贴/回车），且任何尝试都报 `foregroundTouched:true`——上游没有已验证的纯后台窗口消息通道，故真实适配层不报 `bg-window`。`--adapter fake` 可按脚本注入任意枚举通道与结果（仅测试/演示，`simulated:true`）。
- **HTTP 状态**：发送语义上的失败（含闸门拒绝、`FEATURE_DISABLED`、`SEND_UNKNOWN`、`FOREGROUND_DENIED`、限频等）都是 HTTP 200 + 发送结果；只有鉴权/格式/幂等冲突/内部错误走非 2xx 错误对象。`/v1/chats/:id/read` 与 `/v1/moments/*` 这类非发送端点的 `WECHAT_FEATURE_DISABLED` 是 HTTP 409 + 标准错误对象。

## 6. 朋友圈接口

朋友圈是「读取快照 + 手动互动/发布 + 默认关闭的自动能力」；helper 只执行动作，不判断开关/每日上限（那些在桥接/运行时，S6）。
以下响应字段为 P73-S1 草案，**真机可调整**；错误统一用 §1.1 的错误对象。

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| `GET /v1/moments?limit=20&before=<cursor>` | 无 body；`limit` 建议 1–50 | `{ok:true, moments:[Moment], nextCursor}` |
| `POST /v1/moments/like` | `{momentId, clientMsgId}` | `{ok:true, momentId, liked:true, channel, foregroundTouched, deduplicated?}` |
| `POST /v1/moments/comment` | `{momentId, text, clientMsgId, replyToCommentId?}` | `{ok:true, momentId, commentId, channel, foregroundTouched, deduplicated?}` |
| `POST /v1/moments/publish` | `{text, mediaPaths?: string[], clientMsgId}` | `{ok:true, momentId, channel, foregroundTouched, deduplicated?}` |

`Moment` 结构（草案）：

```json
{
  "momentId": "moment-fixture-0001",
  "authorId": "wxid_friend_fixture",
  "authorName": "朋友",
  "text": "今天天气不错",
  "timestamp": 1800000010000,
  "media": [ { "type": "image", "mediaId": "moment-media-fixture-0001", "mime": "image/jpeg", "width": 1080, "height": 1440 } ],
  "likeCount": 0,
  "likedByMe": false,
  "comments": [ { "commentId": "moment-comment-fixture-0001", "authorId": "wxid_other_fixture", "authorName": "路人", "text": "确实", "timestamp": 1800000020000 } ],
  "cursor": "opaque-cursor"
}
```

- `moments` 按时间倒序（最新在前）；`nextCursor` 给下一页，没有更多为 `null` 或 `""`。
- 读取快照只读，不写聊天记忆。P73-S6 起：helper 在 `GET /v1/moments` 第一页（`before` 为空）成功后，把该页原子写到
  `<helper data-dir>/moments/latest.json`（默认 `<dataRoot>/wechat/moments/latest.json`，0600 尽力；翻旧页不覆盖）；桥接侧朋友圈服务刷新后也写同一路径。
  这只是朋友圈摘要快照，不写聊天记忆/角色记忆。
- 互动的幂等键同样是 `clientMsgId`（见 §7）；点赞/评论/发布的 `clientMsgId` 重试时必须保持不变，重复请求返回已保存结果且不再次操作。
- 发布默认关闭：`wechat.moments.manualPublish` 与 `wechat.moments.publish.enabled` 都为 true 才允许手动发布；自动三项默认全关且受每日上限
  （`autoLike/autoComment/autoPublish` 的 `maxPerDay`，默认 3/2/1）、去重、审计约束。这些开关在桥接侧判定，关闭时不调用 helper；
  helper 也可在自身能力未实现时返回 `WECHAT_FEATURE_DISABLED`。
- 朋友圈接口的详细字段、可读范围、权限限制与发送结果枚举待 S3/S6 真机后定稿；S6 若新增字段保持向后兼容。

S3 实现口径：

- `GET /v1/moments`：`limit` 缺省 20、夹紧 1–50，非整数 → 400 `WECHAT_INVALID_REQUEST`；`nextCursor` 为不透明字符串（S3 实现为下一页偏移量的十进制字符串）或 `null`；`before` 无效/越界 → 404 `WECHAT_NOT_FOUND`。假适配层返回注入的列表并分页；真实适配层用上游 `MomentDB.get_moments` 读本机 SNS 库并映射成 §6 的 `Moment` 形状（尽力而为、字段映射待真机验证；失败 → 500 `WECHAT_HELPER_ERROR`）；适配层未启用 → 409 `WECHAT_FEATURE_DISABLED`。
- `POST /v1/moments/like|comment|publish`：S3 的假适配层与真实适配层**都只返回 HTTP 409 `WECHAT_FEATURE_DISABLED`**（不执行任何朋友圈写入）；在此之前做请求体校验（400 `WECHAT_INVALID_REQUEST`）：`clientMsgId` 必填且合法；like/comment 需非空 `momentId`；comment 需非空 `text`（≤4000 码点），可选 `replyToCommentId` 为非空字符串；publish 需 `text` 为字符串或 `mediaPaths` 为字符串数组（S3 不读取这些路径）。S6 实现互动时再补幂等/返回字段/夹具。
- Node mock（`scripts/fixtures/wechat/mock-helper.mjs`）默认同 S3（`markRead:false`、`momentActions:false` → 409 `FEATURE_DISABLED`）；S4/S5/S6 测试可通过选项 `markRead:true` / `momentActions:true` 打开成功路径（带 `clientMsgId` 幂等），只用于测试脚本化行为。

## 7. 去重与幂等

### 7.1 入站去重

- 去重键：`(小助手绑定的账号 id, msgId)`；`msgId` 必须由小助手给成稳定值（同一消息在增量分页、历史分页、重启后重读都相同）。
- 轮询游标 `nextCursor` 只负责少读，**正确性靠 `msgId` 去重**：桥接维护有上限的已见集合/持久化游标（S5 落独立状态文件，原子写）；
  重复的 `msgId` 直接丢弃并计数，不重复唤醒/不重复进模型。
- 重启补拉：启动时用保存的游标 `since` 拉取；游标失效则重拉最近窗口并靠去重恢复；处理是至少一次 → 语义上等价一次。
- 同会话串行、连续多条合并去抖属于 S5 运行时策略，不在协议层。

### 7.2 发送幂等（outbox）

- `clientMsgId`：由桥接 outbox 为**每个气泡**生成，8–80 位，`[A-Za-z0-9][A-Za-z0-9._:-]{7,79}`；一经生成，所有同一条气泡的重试都复用它；
  不同气泡/不同发送动作必须不同。校验函数 `isValidClientMsgId`。
- outbox 记录 `clientMsgId → {status, attempts, result, …}`；`wechat.send.outbox.maxAttempts`（默认 3）、`retryBaseMs`（默认 2000，指数退避）、
  `maxAgeMs`（默认 600000，超龄不再重发）在 S4 实现，本阶段只给默认值和校验。
- 小助手侧：对每个 `clientMsgId` 在内存中保留结果**至少 10 分钟**（推荐 24 小时；重启丢失去重记录是已知风险，S4 必须先对账再重试）；
  收到已完成的重复 `clientMsgId` → 直接返回原结果并置 `deduplicated:true`，不再碰 UI；正在发送中 → `409 WECHAT_SEND_IN_PROGRESS`。
- **结果未知（`WECHAT_SEND_UNKNOWN`）时绝不立即用同一个或新的 id 盲重试**：桥接先只读查询最近消息确认是否已发出；
  确认已发出就按成功落账，确认没有才允许重试（复用同一 `clientMsgId`）。`WECHAT_FOREGROUND_DENIED`/`WECHAT_VERSION_UNSUPPORTED`/`WECHAT_ACCOUNT_GUARD_REJECTED`
  属于确定未发出，可按 outbox 策略重试或失败上报；重试次数/超龄到线必须如实告诉调用方，不静默丢弃。

S3 补充：小助手对「已完成」的 `clientMsgId`（包括失败结果、被闸门拒绝的结果）重放时都带 `deduplicated:true`；同 id 不同请求指纹 → HTTP 409 `WECHAT_INVALID_REQUEST`。S4 outbox 若因「状态变了」要重新尝试发送，必须使用新的 `clientMsgId`（或先确认旧条目已过期并只对新请求生成新 id）。S3 小助手不实现 outbox/限频/每日上限，这些仍归桥接（S4/S6）。

## 8. 错误码清单

机器码唯一清单在 `src/wechat/protocol.js` 的 `ERROR_CODES`（测试会检查夹具里的码都在清单中）。主要码与含义：

| code | 由谁给 | 含义 / 调用方动作 |
| --- | --- | --- |
| `WECHAT_HELPER_NOT_RUNNING` | 桥接（连不上/未启动） | 小助手未启动或不可达；检查 helper 运行态并可按 `wechat.helper.autoStart` 拉起 |
| `WECHAT_NOT_LOGGED_IN` | 小助手/桥接 | 微信未登录 ta 的小号；提示主人先登录，不扫码、不重试发送 |
| `WECHAT_VERSION_UNSUPPORTED` | 握手/发送前闸 | 微信版本不是 `4.2.0.53`；拒绝发送，上层显示原因，不绕过 |
| `WECHAT_PROTOCOL_UNSUPPORTED` | 握手 | 协议版本不符；升级/回退小助手到同一契约 |
| `WECHAT_WINDOW_NOT_FOUND` | 小助手 | 找不到微信主窗口；可稍后重试，不谎报成功 |
| `WECHAT_ACCOUNT_GUARD_REJECTED` | 小助手 | 登录账号与绑定小号不一致或认不出；拒绝发送 |
| `WECHAT_FOREGROUND_DENIED` | 小助手 | 需短暂前台兜底但被设置拒绝；保持后台优先，提示主人决定是否开启兜底 |
| `WECHAT_SEND_UNKNOWN` | 小助手 | 发送动作后无法确认结果；先只读对账，不盲重试、不报成功 |
| `WECHAT_SEND_IN_PROGRESS` | 小助手（HTTP 409） | 同一 `clientMsgId` 正在发送；按退避用同一 id 再取结果 |
| `WECHAT_TYPING_DRAFT_INTERRUPTED` | 小助手（真实适配层草稿占位） | P74-S9 R29：草稿已放入后、按回车之前被改字/用户接管/焦点或窗口丢失/切会话/读回或预检失败/输入框已有内容 → **确定未发出**（不是 unknown；HTTP 200 失败结果，`channel:'uia'`、`foregroundTouched:true`）。不自动重试、不回落普通发送；稍后再试，若输入框仍有草稿请手动删除 |
| `WECHAT_RATE_LIMITED` | 桥接本地限频/小助手 | 超过每会话/全局每分钟或自由插话上限；按 `retryAfterMs` 等待 |
| `WECHAT_UNAUTHORIZED` | 小助手（HTTP 401） | 令牌缺失/错误；重新从运行态读令牌，不猜不试 |
| `WECHAT_TIMEOUT` | 桥接/小助手 | 请求超时；发送类按结果未知处理，查询类可重试 |
| `WECHAT_NOT_FOUND` | 小助手（HTTP 404） | 会话/消息/媒体/朋友圈对象不存在或游标失效 |
| `WECHAT_FEATURE_DISABLED` | 桥接/小助手 | 功能开关关闭或真机不支持该能力（如标记已读/语音/朋友圈某接口），如实提示 |
| `WECHAT_HELPER_ERROR` | 小助手（HTTP 500） | 小助手内部错误；按失败处理并看日志/诊断，不当作成功 |
| `WECHAT_INVALID_REQUEST` / `WECHAT_INVALID_SEND_REQUEST` | 小助手 / 桥接校验 | 请求缺字段或格式错；修调用方，不重试原样请求 |
| `WECHAT_TEXT_TOO_LONG` | 桥接校验 | 单条文字超过 4000 码点；先分条/缩短 |
| `WECHAT_INVALID_MESSAGE` / `WECHAT_INVALID_SEND_RESULT` / `WECHAT_INVALID_HEALTH` / `WECHAT_INVALID_RESPONSE` / `WECHAT_INVALID_ERROR_RESPONSE` | 桥接校验 | 小助手返回的 JSON 不符合契约；记诊断、不进入模型/不报成功 |
| `WECHAT_BLACKLISTED` | 桥接策略 | 命中黑名单（优先于管理员/白名单）；不投递、不唤醒、不发送 |
| `WECHAT_NOT_WHITELISTED` | 桥接策略 | 不在白名单/非管理员；不投递、不唤醒；发送侧同样拒绝 |
| `WECHAT_NOT_ADDRESSED` | 桥接策略/触发 | 群消息未被直接点名且自由插话未命中/关闭（默认关），只是不醒，不是错误 |
| `WECHAT_FREE_CHAT_COOLDOWN` | 桥接触发 | 自由插话冷却中；`retryAfterMs` 剩余冷却 |
| `WECHAT_DAILY_LIMIT` | 桥接限流 | 朋友圈自动/手动动作达到每日上限；`retryAfterMs` 到本地次日 00:00 |
| `WECHAT_INVALID_CHAT` | 桥接策略 | chatType/chatId 非法 |
| `WECHAT_EMPTY_REPLY` / `WECHAT_INVALID_REPLY` / `WECHAT_INVALID_BUBBLES` / `WECHAT_TOO_MANY_BUBBLES` / `WECHAT_BUBBLE_TOO_LONG` / `WECHAT_INVALID_SPLIT_OPTIONS` | 桥接分条 | 空回复/脏回复/显式气泡脏/条数超限/单条超长/分条参数非法；不自动截断，让调用方修正 |

## 9. 变更流程与待真机确认

- 不兼容修改（删字段/改类型/改枚举）必须把 `protocolVersion` +1 并同步改桥接、小助手与夹具；兼容新增字段先加进本文与夹具，
  保持旧消费方忽略未知字段。改动触发点：`src/wechat/protocol.js`（常量/校验）、`scripts/fixtures/wechat/`、`scripts/test-wechat-*.mjs`、
  工作区 `_work/P73/CONTRACT.md`。
- **以 S3 真机验证为准、允许调整的项**：轮询游标编码与分页参数边界；`/v1/chats`、`/v1/chats/:id/members`、`/v1/moments` 的额外字段与真实可分页范围；
  媒体缓存 `path` 的落盘方式；UIA/剪贴板各兜底通道在 4.2.0.53 上是否可用及是否需增补 `SEND_CHANNELS`；标记已读是否可回写；
  朋友圈各接口在 4.2.0.53 的真实操作路径与可读范围。调整时保持错误对象、`clientMsgId` 幂等、三名单/版本闸/账号守卫这些安全语义不变。
- 不在当前版本范围：文件/视频发送、加好友/群发/拉群/踢人、自动登录扫码、支付/红包/视频号/小程序、语音通话/视频通话（主人拍板 #20）。
- 验证入口：`node scripts/test-wechat-protocol.mjs`、`node scripts/test-wechat-contract-fixtures.mjs`、`node scripts/test-wechat-policy.mjs`、
  `node scripts/test-wechat-split.mjs`、`node scripts/test-wechat-limits.mjs`、`node scripts/test-wechat-config.mjs`、`node scripts/test-wechat-key.mjs`；
  以及全量 `node scripts/test-audit.mjs`。

### 9.1 S3 实现补充汇总（2026-12-18，与 `wechat-helper/`、`scripts/fixtures/wechat/mock-helper.mjs`、`_work/P73/CONTRACT.md` 同步）

- **运行态文件**（`--state-file`，缺省 `<data-dir>/helper.json`，0600、同目录临时文件+fsync+原子替换）：`{port, token, pid, version, startedAt, host, protocolVersion, adapter}`；`version` 是小助手版本（当前 `"0.1.0-s3"`），`startedAt` 是 UTC ISO-8601 带毫秒 `Z`，`host` 恒 `"127.0.0.1"`，`protocolVersion` 恒 1，`adapter` 为 `vendor`/`fake`。锁文件 `<state-file>.lock`（含持有者 pid）；退出时只删自己的状态/锁；被强杀留下的状态由下一实例按「pid 已死」回收。
- **启动参数**：`--host`（仅 `127.0.0.1`）、`--port`（缺省 0）、`--data-dir`、`--state-file`、`--log-file`、`--log-level`、`--adapter vendor|fake`、`--expected-account`（或环境变量 `WECHAT_HELPER_EXPECTED_ACCOUNT`；都没有时发送一律 `WECHAT_ACCOUNT_GUARD_REJECTED`）、`--send-dir`（可重复，默认只允许 `<data-dir>/media`）、`--wechat-db-dir`、`--with-fixtures`（仅 fake）、`--version`。`--adapter fake` 必须显式给 `--data-dir`。
- **健康新增字段**：`supportedVersion / supported / adapter / simulated / dependencies / missingDependencies / detail`（见 §2）；缺依赖时 HTTP 200 + `ok:false + WECHAT_HELPER_ERROR`，不再伪装成「未登录」。
- **纯兼容新增/明确**：`/v1/chats` 五字段齐全（真实适配层 `lastMessageId` 暂为 `""`）；messages 的 `since`/`before`/`limit` 边界、`nextCursor:null`（历史模式）、坏行丢弃；members 私聊 404；媒体只能取本进程拉取过的消息且受管落盘；`/read` 与朋友圈互动 S3 一律 `FEATURE_DISABLED`(409)；发送端点 `FEATURE_DISABLED` 走 HTTP 200 发送失败结果；同 `clientMsgId` 换内容 409 `WECHAT_INVALID_REQUEST`；失败结果幂等重放带 `deduplicated:true`。
- **未变**：协议版本 `1`、微信版本闸 `4.2.0.53`、`CHAT_TYPES`/`SEND_KINDS`/`SEND_CHANNELS`/`MEDIA_TYPES`/`ERROR_CODES` 枚举、错误对象形状、`clientMsgId` 正则、`normalize*`/`validate*` 语义、S1 全部夹具（本阶段**未修改** S1 夹具与 `src/wechat/protocol.js`）。
- **测试入口**：Python `wechat-helper/tests`（`python -m unittest discover -s tests -p "test_*.py"`，88 用例）；Node `node scripts/test-wechat-helper-mock.mjs`（305 断言，已进 `tests.manifest.json`）；mock 在 `scripts/fixtures/wechat/mock-helper.mjs`。真机 R9 状态见 `_work/P73/s3/REAL-SMOKE.md`（**PENDING**）。

### 9.2 S4 实现补充（工具网关 / 会话令牌 / 发送链；2026-12-18）

> 本段是桥接侧（Node）新增契约；小助手协议、S1 安全语义与 mock 行为不变。
> 代码：`src/bridge/wechat/{tool-routes,tool-service,outbox,audit,file-store}.js`、`src/wechat/{session-tokens,helper-client}.js`、`src/mcp-wechat-tools.js`；测试：`scripts/test-wechat-tools.mjs`、`scripts/test-wechat-send-chain.mjs`。

#### 9.2.1 会话令牌

- 存储：`<dataRoot>/state/wechat-tool-tokens.json`（原子写、0600；Windows 无 POSIX 位时用目录 ACL 兜底，写盘仍按最小权限）。
  记录 `{token, key, account, chatType, chatId, characterId?, issuedAt, expiresAt, lastUsedAt?}`。默认 TTL 24h（`DEFAULT_WECHAT_TOKEN_TTL_MS`，`issueWechatSessionToken` 可传 `ttlMs`/`expiresAt`）。
- 令牌格式 `wxs_` + 32 字节随机 base64url；不可是常量、不可猜。**同一会话 key 重签会吊销旧令牌**（每个会话仅一把当前令牌）；`revokeWechatSessionToken(token)` / `revokeWechatSessionToken({key|account|token})` 立即生效。
- 校验 fail-closed：缺失/畸形/未知/被吊销 → `WECHAT_TOKEN_INVALID`；过期 → `WECHAT_TOKEN_EXPIRED`；存储损坏/不可写 → `WECHAT_STORAGE_ERROR`。
- API：`createWechatSessionTokenStore({dataRoot, now?})` 返回 `{issueWechatSessionToken, verifyWechatSessionToken, revokeWechatSessionToken, list, file}`；同名的顶层便捷导出用 `options.dataRoot`（默认 `dataPaths().home`）。`list()` 只返回记录副本（供 S5/诊断内部用，不进工具结果/审计）。
- `wx_reply` **只发令牌绑定的会话**（不接受模型传其它 chatKey）；`wx_send_message` 的 `chatKey` 必填，可跨会话但必须同账号（否则 `WECHAT_ACCOUNT_MISMATCH`）且目标在管理员/白名单（否则 `WECHAT_NOT_WHITELISTED`），黑名单最先生效（`WECHAT_BLACKLISTED`）；读类工具同样校验账号与三名单。helper 当前登录账号必须等于令牌 `account`，否则桥接侧拒绝（防跨账号）。

#### 9.2.2 `/api/wechat/tool` 网关（MCP → 桥接）

- 请求：`POST /api/wechat/tool`，`Content-Type: application/json`，body `{"tool":"wx_*","args":{...}}`；**令牌放请求头 `x-wechat-session-token`**，不放进 body/URL。响应是工具结果 JSON（成功 `ok:true`；失败 `{ok:false, code, error, hint, ...}`）；业务失败仍 HTTP 200，令牌缺失/无效/过期返回 401，坏 JSON/形状返回 400，非回环来源 403。
- 鉴权：只接受回环来源（`127.0.0.1`/`::1`/IPv4-mapped 回环）+ `x-wechat-session-token` 合法会话令牌。**不要求也不认控制台管理员令牌**；MCP 进程不读取 `x-console-token`、不发 `x-agent-token`。`console-server.js` 仅对这个 exact POST 路由在控制台令牌校验前做回环/Content-Type/Origin 预检并交给 `bridgeRoutes` 的该路由；其它全部路由仍走原来的控制台令牌+智能体隔离+模式检查（QQ 路由未动）。
- 工具清单（7 个核心，仅 `GENZAI_TOOL_SCOPE=wechat` 的 MCP 注册可见；S6 富媒体/朋友圈与 S5 `home_wechat_note` 不在本阶段）：
  `wx_status`、`wx_list_chats`、`wx_get_history`（`chatKey?` 默认令牌会话；`limit` 1–100 默认 50；`before` 翻页）、`wx_get_chat_members`（仅群）、`wx_reply`（`text?`/`bubbles?`，bubbles 优先；`quoteMessageId?` 仅协议预留）、`wx_send_message`（`chatKey` 必填；`quoteMessageId?` 仅协议预留）、`wx_mark_read`（`chatKey?`/`upToMessageId?`）。每个工具 schema 都带必填 `token`；MCP wrapper 会把漏传 token 变成友好 `isError:true` 提示。**S8 真机缺陷 A 口径：当前真实微信暂不支持引用发送——`wx_reply`/`wx_send_message` 的工具描述与 `quoteMessageId` schema 描述必须写明「不要传；仅协议预留；传了返回 `WECHAT_FEATURE_DISABLED` 并中止整批」，微信面提示词 `wechat-tools`/`wechat-wake-steps` 同步；桥接/适配层不静默丢弃该参数，真实适配层仍如实返回 `WECHAT_FEATURE_DISABLED`。**
- 结果形状：
  - `wx_status`：`{ok:true, tool, bridge:{ok:true,gateway,session}, helper:{protocolVersion,helperVersion,wechatVersion,supportedVersion,loggedIn,windowFound,account,adapter?,simulated,dependencies?}, account, loggedIn, windowFound, ready, versionSupported}`；helper 未启动/版本不符如实 `ok:false+code`；未登录时 `ok:true, loggedIn:false, ready:false`。
  - `wx_list_chats`：`{ok:true, account:{id,name?}, chats:[{chatKey,chatId,chatType,name,unreadCount,lastMessageAt,lastMessageId,accessReason}], count}`（只含管理员/白名单且非黑名单会话）。
  - `wx_get_history`：`{ok:true, chatKey, chatId, chatType, messages:[归一后的 11 字段], count, hasMore, nextCursor, nextBefore}`（`nextBefore` 供下一次 `before`）。
  - `wx_get_chat_members`：`{ok:true, chatKey, chatId, members:[{userId,name,alias,isAdmin}], count}`；私聊 `WECHAT_INVALID_CHAT`，helper 404 → `WECHAT_NOT_FOUND`。
  - `wx_mark_read`：成功 `{ok:true, marked:true, ...}`；helper 当前返回 `WECHAT_FEATURE_DISABLED` 时原样失败、不假报已读。
  - 发送类：成功 `{ok:true, tool, chatKey, source, bubbles, sent, failed:0, pending:0, messageIds, channel, channels, foregroundTouched, retryScheduled:false, results:[{index,clientMsgId,status:'sent',ok:true,messageId,messageIds,channel,foregroundTouched,deduplicated}]}`；失败带 `ok:false, code, error, hint, bubbles, sent, failed, pending, messageIds?, channel, channels, foregroundTouched, retryScheduled, results`；部分成功时 `error` 前缀 `已发出 X/N 条`，未完成条目在 `results` 里带各自 `status/code/error/hint`。

#### 9.2.3 发送硬闸与 outbox（桥接服务层，可被 S5 直接调用）

- 顺序：校验会话令牌 → 解析目标并校验账号/三名单（`evaluateWechatSendTarget`，黑名单优先、管理员私聊豁免、管理员不绕过群白名单）→ 敏感内容/本机路径/凭据（`SENSITIVE_RE` → `WECHAT_SENSITIVE_BLOCKED`，整批一条不发）→ 分条（`splitWechatReply`：显式 `bubbles[]` 优先；否则 `send.splitReplies=true` 自动拆；`splitReplies=false` 时整段单气泡，超 4000 码点报错；超条数/超长/空文本报错**不截断**）→ 逐条 `validateSendRequest` → 限频预检（`createWechatLimits().checkSend`；额度不足整批 `WECHAT_RATE_LIMITED + retryAfterMs`；缓存重启归零）→ 生成每气泡 `clientMsgId` → 原子写 outbox → 逐条 `helper /v1/send/text` → 记录限频/outbox/审计。
- `quoteMessageId` 只挂第一条气泡；后续气泡不引用（协议语义；**当前真实微信适配层不支持引用发送，模型不要传 `quoteMessageId`，传了整批中止为 `WECHAT_FEATURE_DISABLED`、sent=0**）。条间节奏在相邻成功气泡间 `minIntervalMs..maxIntervalMs`（`sleep`/`random` 可注入；测试不真等）。进程内全局发送串行锁：同会话必串行，跨会话也串行（保守取舍）。
- 文件：`<dataRoot>/wechat/outbox.json`（元数据：`clientMsgId,batchId,batchIndex,chatKey,chatId,chatType,account,kind,status,attempts,queuedAt,createdAt,updatedAt,firstAttemptAt?,lastAttemptAt?,nextAttemptAt?,completedAt?,lastErrorCode?,textChars,textHash,quoteMessageId?,messageIds?,messageId?,channel?,foregroundTouched?,deduplicated?`，**不含正文/令牌**）；`<dataRoot>/wechat/outbox-payloads.json`（仅未终态条目的待发正文，0600，终态立即清除）；`<dataRoot>/wechat/audit.jsonl`（见下）。状态：`queued|retry_wait|sending|sent|failed|unknown`；有界（默认 1000 条，满时 `WECHAT_OUTBOX_FULL`）。
- 重试规则（写死）：
  - **仅自动重试 `WECHAT_HELPER_NOT_RUNNING`（连接拒绝/状态文件缺失，helper 从未见过该 `clientMsgId`）**：复用一个 `clientMsgId`，`attempts` 到 `send.outbox.maxAttempts`（默认 3）或 `now - queuedAt >= send.outbox.maxAgeMs`（默认 600000）停止；退避 `retryBaseMs * 2^(attempts-1)`（默认 2000ms 起）；到期由 `processWechatOutbox()` 再试，未到期跳过。
  - helper 明确返回的任何失败（版本/账号守卫/未登录/窗口/前台被拒/FEATURE_DISABLED/无效请求/404/409 等）都是终态 `failed`，**不自动用旧 id 重放**（S3 幂等表会把旧 id 重放为旧失败；要重发须新调用生成新 `clientMsgId`）。
  - `WECHAT_SEND_UNKNOWN` / 发送超时 / 连接中断 / 响应畸形 / `SEND_IN_PROGRESS` / 崩溃在途 → `unknown`，**永不自动重发**；先只读查询 `wx_get_history` 对账（`processWechatOutbox` 不做自动对账）。
  - 重启恢复：加载时把 `sending` 改 `unknown`（不重发）；缺 payload 的 active 条目改 `failed`（不猜内容、不重发）；已 `sent` 条目永不重发。并发/重复调用 `processWechatOutbox` 在串行锁内逐个处理，已成功条目跳过。
  - 多气泡遇到首条 `retry_wait`：同批后续保持 `queued` 等前条；前条成功后按顺序继续；前条 `failed/unknown` 则后续标 `failed + WECHAT_BATCH_ABORTED`，不越过失败气泡发送后续内容。
- 审计：`<dataRoot>/wechat/audit.jsonl`，每行字段白名单 `{at,ts,source,action,session(16位sha256摘要),ok,code,bubbles,sent,failed,channel,foregroundTouched,retry,attempt}`；**不含正文、令牌、完整 wxid/chatId/chatKey、error 原文**。每次工具调用/拦截/发送和每次 outbox 重试批各记一条。
- **发送超时对齐（S8 阶段2C 真机校准）**：桥接→helper 的发送类 HTTP 超时默认 **240000ms**（`src/wechat/helper-client.js` 导出 `WECHAT_HELPER_SEND_TIMEOUT_MS`；`tool-service` 的 `helperTimeouts.sendTimeoutMs` 取 `max(240000, healthTimeoutMs)`，不再被 30s/`healthTimeoutMs` 拖回）。同一 `sendTimeoutMs` 用于 `sendText`、`sendMedia`（image/sticker/voice）与 `momentAction`（like/comment/publish）的 helper POST。它覆盖 helper 最坏耗时（至多 2 次尝试 × (vendor UIA 最长约 75s + 自有回读 8s) + 开销 ≈ 166–186s；真机已实测单次 41.3s 仍成功）。MCP→桥接 `/api/wechat/tool` 的发送类工具总超时默认 **725000ms**（`src/mcp-wechat-tools.js` 导出 `WECHAT_MCP_SEND_TIMEOUT_MS`；覆盖默认 4 气泡整批、与 DSH 宿主工具总超时上限一致），只读工具仍 30000ms，`sendTimeoutMs`/`timeoutMs` 显式覆盖仍生效。仅当真的超过 240s（单次 helper 请求）或 725s（整批）才按结果未知处理；helper 侧的回读/有界重试/不谎报语义不变。
- 新增错误码（已加入 `src/wechat/protocol.js` `ERROR_CODES`）：`WECHAT_TOKEN_INVALID`、`WECHAT_TOKEN_EXPIRED`、`WECHAT_ACCOUNT_MISMATCH`、`WECHAT_SENSITIVE_BLOCKED`、`WECHAT_OUTBOX_FULL`、`WECHAT_OUTBOX_EXPIRED`、`WECHAT_BATCH_ABORTED`、`WECHAT_STORAGE_ERROR`、`WECHAT_INVALID_TOOL`、`WECHAT_BRIDGE_UNAVAILABLE`。

### 9.3 P73-S6 实现补充（富媒体 / 语音 / 朋友圈；2026-12-18，全部 mock/stub 验证，真机待 S8）

#### 9.3.1 helper（Python，`wechat-helper/helper/`）

- 媒体发送：`POST /v1/send/image|sticker|voice` 沿用 §5 发送校验/幂等/闸门/结果形状（`send_media`）。`fake_adapter` 支持脚本化 image/sticker/voice（`send_script`）；真实适配层：`image` 尽力实现（vendor `send_image(verify=False)` + 小助手本地库回读确认，同 §5 S8 口径），`sticker`/`voice` 仍明确 `WECHAT_FEATURE_DISABLED`（不把表情伪装成普通图片、不发假语音）。
- 媒体获取：`GET /v1/messages/:msgId/media/:mediaId` 同 §3.4；返回的 `path` 只允许在 helper 受管 `<data-dir>/media/` 内实际存在。入站 voice 仍是 `.silk`（不转码）。
- 朋友圈快照：见 §6；`list_moments(before=None)` 原子写 `<data-dir>/moments/latest.json`（`{version:1,updatedAt,count,moments}`）。
- 朋友圈动作（`POST /v1/moments/like|comment|publish`）：请求体校验同 S3。`FakeAdapter` 默认仍 `FEATURE_DISABLED`（S3 口径不变）；传入 `moment_actions_supported=True` 后可用 `moment_script` / `default_moment_action` 脚本化成功/失败/异常。服务层对 `clientMsgId` 做进程内幂等（24h TTL、成功与失败结果都缓存并重放 `deduplicated:true`；同 id 不同请求 409 `WECHAT_INVALID_REQUEST`；pending 409 `WECHAT_SEND_IN_PROGRESS`；适配层抛错不缓存）。成功形状 `{ok:true, clientMsgId, momentId, …(liked:true|commentId), channel(具体), foregroundTouched(布尔), deduplicated}`；适配层声称成功但缺可验证字段/通道为 `unknown` → 降级为 `{ok:false, code:"WECHAT_SEND_UNKNOWN"}`（不谎报）。`publish.mediaPaths` 若非空必须是受管媒体目录内的实际绝对路径（否则 400 `WECHAT_INVALID_SEND_REQUEST`）。**真实适配层朋友圈点赞/评论/发布仍继承基类返回 `WECHAT_FEATURE_DISABLED`**（vendor 有 UI 互动方法但未真机验证；发布无 API）。Node mock 默认同 S3（`momentActions:false`），`momentActions:true` 可脚本化（`momentScript`、`queueMoment`、`pushMoment`）。

#### 9.3.2 helper-client（Node，`src/wechat/helper-client.js`）

新增 `getMedia(msgId, mediaId)`、`sendMedia(request)`、`sendImage/sendSticker/sendVoice(request)`（`uncertain` 语义同 `sendText`）、`listMoments({limit,before})`（归一 Moment：媒体/评论/计数；缺 `momentId` 的项丢弃并计 `dropped`）、`momentAction(action, body)`、`likeMoment(momentId,{clientMsgId})`、`commentMoment(momentId,{text,replyToCommentId,clientMsgId})`、`publishMoment({text,mediaPaths,clientMsgId})`。动作结果：HTTP 200 `ok:true` 必须带具体 channel + 布尔 `foregroundTouched` + `momentId`（like 还要 `liked:true`，comment 还要 `commentId`）否则 `WECHAT_SEND_UNKNOWN`；HTTP 200 `ok:false` 原样（`SEND_IN_PROGRESS` 归一为 SEND_UNKNOWN + uncertain）；4xx 明确拒绝不标 uncertain；5xx/超时/断连 uncertain。

#### 9.3.3 受控媒体库与发送链（`src/wechat/media-store.js`、`src/bridge/wechat/{tool-service,outbox}.js`）

- 所有可发送文件必须位于 `<dataRoot>/wechat/media/` 之下（helper data_dir=`<dataRoot>/wechat`，其受管发送目录默认就是 `<data_dir>/media`）：
  - 收到媒体：helper 落盘 `<dataRoot>/wechat/media/`（桥接复制到 `received/` 后再发）；图片库 `media/images/<id>.<ext>` + `index.json`；表情库 `media/stickers/<id>.<ext>` + `index.json`（微信自己的库，不动 QQ 表情库）；TTS 输出 `media/voice-out/`。
  - 每次发送尝试都做 realpath 包含校验（防符号链接逃逸）+ 是普通文件 + 扩展名白名单 + 大小上限（image 10MB / sticker 5MB / voice 5MB）。
- 模型工具**永不接受** `filePath/path/url` 等路径参数（传了即 `WECHAT_INVALID_REQUEST`）。
- outbox 支持媒体条目：元数据 `kind=image|sticker|voice`（无 `textHash/textChars`）；`outbox-payloads.json` 对未终态媒体条目存 `{kind,filePath,durationMs?}`，其中 `filePath` 是服务端从受管目录解析并验证过的绝对路径（非客户端入参），终态立即清除；重启/重试时重新过受管路径闸。重试规则不变：只有 `HELPER_NOT_RUNNING`（未派发）自动重试；明确失败终态；`SEND_UNKNOWN`/超时/断连永不自动重发。
- 审计字段白名单不变；朋友圈动作行额外带 `moment`（momentId 的 16 位 sha256 摘要）。
- 新增错误码（`ERROR_CODES`）：`WECHAT_MEDIA_NOT_ALLOWED`、`WECHAT_MEDIA_TOO_LARGE`、`WECHAT_MEDIA_EMPTY`、`WECHAT_MEDIA_UNSUPPORTED`、`WECHAT_MEDIA_NO_IMAGES`、`WECHAT_STICKER_LIBRARY_FULL`、`WECHAT_IMAGE_LIBRARY_FULL`、`WECHAT_VOICE_ASR_DISABLED`、`WECHAT_VOICE_TTS_DISABLED`、`WECHAT_VOICE_NOT_CONFIGURED`、`WECHAT_VOICE_KEY_MISSING`、`WECHAT_VOICE_KEY_REJECTED`、`WECHAT_VOICE_ASR_FAILED`、`WECHAT_VOICE_TTS_FAILED`、`WECHAT_VOICE_UNSUPPORTED_AUDIO`、`WECHAT_VOICE_TEXT_TOO_LONG`、`WECHAT_MOMENTS_READ_DISABLED`、`WECHAT_MOMENTS_LIKE_DISABLED`、`WECHAT_MOMENTS_COMMENT_DISABLED`、`WECHAT_MOMENTS_PUBLISH_DISABLED`、`WECHAT_MOMENTS_NOT_FOUND`、`WECHAT_MOMENTS_ALREADY_LIKED`（追加到 `src/wechat/protocol.js`）。

#### 9.3.4 11 个工具（`src/mcp-wechat-tools.js` + `tool-service.callTool`；仅 scope=wechat）

| 工具 | 参数（除 token） | 成功/失败要点 |
| --- | --- | --- |
| `wx_get_message_images` | `msgId`、`mediaId?` | 只看当前令牌绑定会话（其它 `chatKey` 直接拒）；返回 `{ok:true, tool, chatKey, msgId, images:[{index,kind,msgId,mediaId,mimeType,data(base64),bytes,shrunk}], count,total,notes[]}`；无图/下载失败/格式不支持/过大如实写入 notes、不报错不编造。MCP 侧把 images 转成 `[{type:'text',text:summary}, {type:'image',mimeType,data}×≤4]` 走视觉通道（与 `qq_get_message_images` 同形态）。超过 `VISION_BASE64_MAX` 先 `planVisionImage/shrinkForVision` 缩图；缩不了就跳过并 note。响应不含本地路径。 |
| `wx_list_stickers` | `query`/`meaning`/`keyword?`、`limit?`(1–20) | 微信表情库语义检索（`stickers.semantic=true` 默认，复用 `sticker-semantics.rankStickers`；未命中回退关键词 `formatStickerList`；`semantic=false` 时只关键词）。返回 `{mode,count,total,items:[{id,no,ref,emotion,emotionLabel,content,desc,keywords,usage,useCount}]}`，无路径/URL。 |
| `wx_send_sticker` | `ref`（编号 `#03`/`3` 或库 id）、`chatKey?` | 服务端从表情库解析受管文件（含 `file` 的库条目）→ 同一发送链（令牌/账号/三名单/敏感/限频/outbox/审计）。返回发送汇总 + `sticker:{id,no,ref}`；未知编号 `WECHAT_NOT_FOUND`；含路径字符 `WECHAT_INVALID_REQUEST`；helper 拒绝/未知如实失败。成功后 `useCount+1`（尽力）。 |
| `wx_collect_sticker` | `msgId`、`mediaId`、`meaning?`、`keywords?[]`、`emotion?`、`note?` | 由当前会话消息定位图片/表情媒体 → helper 取回 → 仅允许图片魔数（PNG/JPEG/GIF/WebP/BMP）→ 原子写 `media/stickers/wxs_<sha16>.<ext>` + 索引（`no` 递增、`origin:'wechat-collected'`、`sha256`、`sourceMsgHash`、`sourceChatType`、`sourceSenderName`、`collectedAt`）；返回 `{ok:true, duplicate, sticker:{…}}`；重复收藏 `duplicate:true` 同 id；非图片 `WECHAT_MEDIA_UNSUPPORTED`；库满 `WECHAT_STICKER_LIBRARY_FULL`。不自动收藏（`stickers.autoCollect` 默认 false 且当前无自动收藏路径）。 |
| `wx_send_image` | `imageId?` 或 `msgId+mediaId`、`chatKey?` | 二选一：受控图片库 id（`wxi_…`，`index.json`）或当前令牌绑定会话收到的图片/表情（`msgId+mediaId`，校验在当前会话最近 200 条消息中存在）。服务端解析/复制到受管目录 → 发送链发 `kind=image`。返回发送汇总 + `source:'library'|'received'`（无路径）。任意路径参数、二义、缺来源、不存在 id、跨会话引用均明确拒绝。 |
| `wx_transcribe_voice` | `msgId`、`mediaId` | `voice.asr.enabled` 默认 false → `WECHAT_VOICE_ASR_DISABLED`（不发任何请求）。开启后：当前会话语音媒体 → 格式校验（wav/mp3/m4a/ogg/webm/flac 等；原生 `.silk` → `WECHAT_VOICE_UNSUPPORTED_AUDIO`，提示待 S8 转码，不猜）→ 供应商（`openai`：`POST {baseUrl}/audio/transcriptions` multipart；`dashscope`：OpenAI 兼容 `POST {baseUrl}/chat/completions` + `input_audio` base64，默认模型 `qwen3-asr-flash`；openai 默认 `whisper-1`）→ `{ok:true, transcript, provider, model, cached:false, durationMs}`。成功结果按 `msgId|mediaId` 缓存到 `<dataRoot>/wechat/voice-transcripts.json`（≤200 条，0600），二次命中 `cached:true` 不再请求。未配置/缺密钥/401/403/5xx/超时/空结果/网络失败分别如实报错，不编造 transcript。 |
| `wx_send_voice` | `text`（≤500 字）、`chatKey?` | `voice.tts.enabled` 默认 false → `WECHAT_VOICE_TTS_DISABLED`（不合成不发送）。开启后：敏感文本拦截、每日上限（`voiceDailyMax` 默认 20/日，内存计数器 `sendVoice`）→ 合成：provider 空/`voxd`/`local` 复用 `voice-tts.js` 的 `synthesizeToFile`（本机语音服务 `POST {baseUrl}/v1/speak/file`，默认 `http://127.0.0.1:8765`，可用 `voiceOptions.ttsBaseUrl`/env `WECHAT_TTS_BASE_URL` 覆盖）；provider `openai`/`dashscope` 走 `POST {base}/audio/speech`（需 keyRef，默认模型 `tts-1`/`cosyvoice-v2`，默认音色 `alloy`）→ 音频写入 `media/voice-out/` 并重过受管路径闸 → 发送链 `kind=voice`（带 `durationMs`）。返回发送汇总 + `voice:{provider,durationMs,cached}`。失败不发送空音频，不谎报。 |
| `wx_list_moments` | `refresh?:boolean` | 需 `moments.read=true`（默认）否则 `WECHAT_MOMENTS_READ_DISABLED`；默认读本地快照（无快照才向 helper 拉一次），`refresh=true` 强制拉最新一页。返回 `{ok:true, moments:[{momentId,authorName,text,timestamp,media,likeCount,likedByMe,comments, cursor}], count, snapshot:{updatedAt,fetchedAt,stale,fromCache}, note}`；**不返回 authorId/wxid**。helper 读取失败原样失败、不写快照。 |
| `wx_like_moment` | `momentId` | 门控：`moments.read` → `WECHAT_MOMENTS_READ_DISABLED`；`moments.manualLike`（默认 true）→ `WECHAT_MOMENTS_LIKE_DISABLED`；moment 必须在快照里（否则 `WECHAT_MOMENTS_NOT_FOUND`）；已 `likedByMe` → `WECHAT_MOMENTS_ALREADY_LIKED`；每日手动上限 `manualLike` 默认 20 → `WECHAT_DAILY_LIMIT`。成功返回 `{ok:true, action:'like', momentId, liked:true, channel, foregroundTouched, deduplicated, daily}`。 |
| `wx_comment_moment` | `momentId`、`text`（≤400 字）、`replyToCommentId?` | 门控同上（`manualComment` 默认 true → `WECHAT_MOMENTS_COMMENT_DISABLED`）；`SENSITIVE_RE` → `WECHAT_SENSITIVE_BLOCKED`；每日手动上限 `manualComment` 默认 10。成功返回 `{ok:true, action:'comment', momentId, commentId, channel, foregroundTouched, deduplicated, daily}`。 |
| `wx_publish_moment` | `text?`（≤1500）、`imageIds?`（受控图片库 id ≤9） | 需 `manualPublish===true && publish.enabled===true` 否则 `WECHAT_MOMENTS_PUBLISH_DISABLED`；敏感文本拦；图片只接受受控图片库 id（服务端解析为 `mediaPaths` 交 helper，helper 再验受管路径）；每日手动上限 `manualPublish` 默认 3。成功 `{ok:true, action:'publish', momentId, channel, foregroundTouched, deduplicated, daily}`。 |

未知锁：点赞/评论（同动态+同文本）/发布的 helper 结果未知（`SEND_UNKNOWN`/超时/断连）后写持久锁（10 分钟；发布锁键 `publish:last`），期间对同一动作再调用返回 `WECHAT_SEND_UNKNOWN` 并提示先 `wx_list_moments(refresh=true)` 只读确认；刷新确认已点赞后变为 `WECHAT_MOMENTS_ALREADY_LIKED`。

#### 9.3.5 朋友圈服务与自动三项（`src/bridge/wechat/moments.js`）

- `createWechatMomentsService({dataRoot, getWechatConfig, helper, audit, now, decider?, manualDailyCaps?, maxAutoEvaluatePerRun?, maxAutoActionsPerRun?, resolveImagePaths?, log?})` 返回 `{snapshotFile, stateFile, manualCaps, list, refresh, status, processAuto, like, comment, publish, …}`。`tool-service` 把它挂在 `svc.moments`，并暴露 `svc.processWechatMomentsAuto(input)`；`runtime.tick()` 在绑定账号后调用 `svc.processWechatMomentsAuto({now, accountId})`（默认三项关 → 服务层直接返回 `{ok:true, skipped:'all_disabled'}`，不调 helper/decider、不写状态）。
- 快照文件：`<dataRoot>/wechat/moments/latest.json`（由 helper 写；桥接刷新也写同一路径，内部含 `authorId` 只用于过滤自己动态，`wx_list_moments`/overview 不回传）。持久状态：`<dataRoot>/state/wechat-moments.json`（0600 原子写）：`{version,daily:{[YYYY-MM-DD]:{manualLike,manualComment,manualPublish,autoLike,autoComment,autoPublish}}, seen:{autoLike:[momentHash],autoComment:[momentHash]}, unknown:{…}, autoPublishCooldownUntil, lastRun:{at,evaluated,actions:[{kind,momentHash,ok,code,skipped}]}, updatedAt}`（无正文、无原始 momentId/wxid）。
- 每日计数：与 S1 `localDayKey`/`checkDailyLimit` 同源，按本地自然日持久化 → **重启不清零，跨日自动从 0 计**（旧日计数保留最近 7 天）。手动上限默认 `manualLike 20 / manualComment 10 / manualPublish 3`（`manualDailyCaps` 可覆盖）。
- 自动能力：`processAuto({now, accountId})`：
  - 默认 `autoLike/autoComment/autoPublish` 全 `enabled:false` → 直接返回 `skipped:'all_disabled'`；`moments.read=false` → `read_disabled`；未注入 `decider` → `no_decider`（不动作不写状态）；`autoPublish` 还须 `publish.enabled=true`，只开 autoPublish 而总闸关 → `publish_gate_closed`。
  - `decider({kind:'autoLike'|'autoComment', moment:<脱敏 moment>, config, now})` → `{act:true}`/`{act:true,text}`（autoComment 需非空 ≤400 字、敏感文本会被拦）；`decider({kind:'autoPublish', moment:null, recent:[≤10 脱敏动态], config, now})` → `{act:true,text}`（≤1500 字）。decider 可注入真实模型/主循环（S7/S8 接入点）；**当前默认无 decider，不假装自动功能真机跑通**。decider 抛错 → `WECHAT_DECIDER_ERROR`，本轮不动作。
  - 每类每次最多评估 `maxAutoEvaluatePerRun`（默认 3）条候选、最多执行 `maxAutoActionsPerRun`（默认 1）个动作；候选 = 非账号本人发布（`authorId !== accountId`）且未在 `seen[kind]` 里的动态（autoLike 跳过 `likedByMe`）；**每个被评估的候选（无论做/不做/敏感被拦/失败）都写入 `seen`，不重试**。
  - 每日自动上限读 `moments.autoLike/autoComment/autoPublish.maxPerDay`（默认 3/2/1）；用完该类直接跳过（不再调 decider）。`autoPublish` 失败后置 `autoPublishCooldownUntil = now + 6h`，冷却期内 `skipped:'failure_cooldown'` 不重试。
  - 动作经与手动相同的 `doLike/doComment/doPublish`；审计 `source:'auto'`（手动为 `'tool'`）、`action:'moment-like'|'moment-comment'|'moment-publish'`、`moment:<16位摘要>`、`ok/code/channel/foregroundTouched/sent/failed`，不含正文/令牌/wxid。
- overview（`GET /api/wechat/overview`）新增脱敏字段：`moments:{read,manualLike,manualComment,manualPublish,publishEnabled,auto:{like:{enabled,maxPerDay,usedToday},comment:{…},publish:{enabled,configured,maxPerDay,usedToday}},snapshot:{exists,count,updatedAt,fetchedAt},daily:{manualLike,manualComment,manualPublish},manualCaps,lastRun}`、`momentsAuto:{ok,at,evaluated,acted,skipped,code}|null`、`voice:{asr:{enabled,provider,model,configured},tts:{enabled,provider,model,voice,configured}}`、`stickers:{semantic,autoCollect}`。无正文、无 momentId、无密钥、无完整 wxid。
- 语音密钥解析 `resolveVoiceKey({keyRef, provider, env, dshHome, credentials})`：优先注入的 `credentials.resolve(keyRef)`（DSH 凭据 seam）→ 环境变量 `keyRef` → `~/.dsh/.credentials.yaml` 同名行 → `model-keys.json`（`keys[keyRef]`、`bySystem[keyRef].key`）；`keyRef` 留空时跟随供应商默认环境变量（`OPENAI_API_KEY`/`DASHSCOPE_API_KEY`）与 `model-keys.json` 对应条目。密钥只放 `Authorization: Bearer` 头，不进配置/日志/审计/响应；测试用注入 `fetchImpl` 的回环 stub，不访问外网、不花钱。

### 9.4 P74-S9 R29 实现补充（微信草稿占位「正在输入」实验，默认关；2026-12-19，全部 mock/假 GUI 验证，真机待 R30）

- **配置（Node 真源 `src/wechat/config.js`）**：`wechat.send.typingDraft {enabled:false, minHoldMs:800, maxHoldMs:15000}`；`enabled` 只认真布尔 `true`（`"true"`/`1` 不开启）；`minHoldMs`/`maxHoldMs` 各夹到 200–15000 并取整，`min > max` 时把 min 收到 max；缺失/脏值回默认。已进 `src/config-defaults.js`、`scripts/config-example.template.json`、生成物 `config.example.json`、`plugins/dsh-genzai-sim-agi/src-ui/05-schema.js` 与生成的 `lib/client.js`，`scripts/test-config-keys.mjs` 逐键登记。**默认关；只有主人显式开启才走草稿。**
- **Node 发送链接线（`src/bridge/wechat/tool-service.js`）**：`typingDraftFor(snapshot, payload, sendCfg)` 只给本批 `batchIndex===0`、`kind` 非媒体、纯文字、不带 `quoteMessageId`、且 `send.typingDraft.enabled===true` 的条目返回 `{enabled:true, holdMs}`；`holdMs = clamp(round(统一 pacing computeBubbleDelay({kind:'text', text: 当前正文}, socialV2.send.pacing, random)), minHoldMs, maxHoldMs)`，统一 pacing 未注入/停用时用旧 `minIntervalMs..maxIntervalMs` + 同源 random 计算再夹紧；`runBatch` 在 `typingDraft` 非空时**跳过首条 `firstDelay` sleep**，由 helper 保持 `holdMs`（不叠加）；其余条目的条间 sleep、首条媒体/引用延迟、限频、outbox 顺序/状态机、幂等键、返回形状不变；`retry_wait` 重试不传 `typingDraft` 也不加首条延迟。`attemptEntry(entry, record, cfg, typingDraft=null)` 把选项并入 `validateSendRequest` 的 text 请求，`helper-client.sendText` 仅在归一结果有 `typingDraft` 时写进请求体。helper 4xx（`uncertain !== true`，未进入发送/未被幂等表记住）→ 同一 `clientMsgId` 去掉 `typingDraft` 普通发送**一次**；超时/断连/5xx/`SEND_IN_PROGRESS`/200 失败/`WECHAT_SEND_UNKNOWN` 一律不重投、不回落；`WECHAT_TYPING_DRAFT_INTERRUPTED` 透传为终态失败，outbox `failed`（不是 `unknown`）。`tool-service.js` 默认错误文案与 `src/wechat/protocol.js` 的 `ERROR_CODES` 均登记该码。
- **helper 契约与适配层**：`validate_send_request` 同 Node 口径归一/拒绝 `typingDraft`（仅 text、无引用、enabled=true 才保留）；`HelperService._attempt_send` 只在 kind=text 且无 quote、`enabled===true` 时以**可选关键字** `typing_draft=` 调 `adapter.send_text`（关闭/旧请求/引用/媒体完全不传该关键字，旧适配层零影响）；`FakeAdapter` 把 `typingDraft` 记进 `sent_log`（未启用不写键）。`_DEFINITE_SEND_CODES` 含 `WECHAT_TYPING_DRAFT_INTERRUPTED`（抛 HelperError 时也不会降级成 `SEND_UNKNOWN`）。
- **真实适配层状态机（`wechat-helper/helper/real_adapter.py`，不改 vendor；`TYPING_DRAFT_MIN_HOLD_MS/MAX_HOLD_MS/POLL_SEC=200/15000/0.2`）**：
  1. **D0 输入前能力检查**：`gui._get_uia()` 不可用/缺少 `ensure_window/current_chat/_chat_input/_read_edit_value`、`ensure_window()` 失败、目标会话确认不了（必要时先 `gui.open_chat(target)`）、输入控件拿不到、或回读不可用 → **未触碰任何输入 → 返回 `"fallback"`**，`send_text` 走一次现有 `_send_with_confirm`；输入框回读为非空（可能是用户草稿）→ 直接 `WECHAT_TYPING_DRAFT_INTERRUPTED`（不覆盖、不回落）。
  2. **D1 放草稿**：`gui.input_text(text)`（vendor 现有：点击聚焦 + 剪贴板 Ctrl+A/Ctrl+V，无新增键鼠库）把**真实待发正文**放进当前输入框 → `uia._read_edit_value(uia._chat_input())` 用 vendor `_compare_norm` **整串相等**回读。没放进去：输入框确认仍是空串 → `"fallback"` 普通发送一次；回读非空且不等于正文 → 中断并保留现场；读不到（None）→ 中断、不回落。
  3. **D2 保持 holdMs**：每 `min(TYPING_DRAFT_POLL_SEC, 剩余)` 调只读 `_guard()`：`GetForegroundWindow()` 的顶层根窗（`GetAncestor(fg,2)`）必须等于绑定微信主窗的根窗且同进程（独立聊天窗/别的程序都算失败）；`uia.current_chat()` 仍匹配目标；`uia._chat_input()` 存在；`_read_edit_value` 仍是我们的正文（逐字）；控件若暴露 `HasKeyboardFocus` 必须为 True（不暴露则由前几项兜底）。任一失败**立即中止、零回车**。
  4. **D3 到点最终校验**：再逐字回读正文、`gui._pending_text === text`、再 `_guard()`；相等即不替换（草稿即最终正文）。任何不一致 → 中止、零回车。
  5. **D4 只按一次回车**：`gui.click_send()`（vendor 现有：先 `_pending_text_ok`+`_input_box_has_text`，再 `rhythm.gate('send')`、一次 `VK_RETURN`，并设 `_send_attempted`）；返回 False 且 `_send_attempted` 为 False → 确定没按回车，走中止（仅当值仍是我们的草稿时 `uia._set_text(ctrl,"")` 非键盘清空）并返回 `WECHAT_TYPING_DRAFT_INTERRUPTED`；`click_send` 抛异常或 `_send_attempted` 为 True → 视为可能已发，只读本地库 `_readback_confirm`（`kind=text, expected_text=text`）：读到新 self 同文行 → 成功（`messageIds, channel:'uia', foregroundTouched:true`），否则 `WECHAT_SEND_UNKNOWN`；**草稿路径在回车后绝不重投、不重输、不二次回车、不走 `_send_with_confirm` 的无落地重试**（`retryPlanned:false`）。
  6. **中止/清理**：`_typing_abort` 仅当 `uia.current_chat()` 仍匹配目标且输入值经 `_compare_norm` 逐字等于本次正文时，才调用 vendor `uia._set_text(ctrl, "")`（UIA ValuePattern，不发键盘）并回读确认清空；值被改/非空别的内容 → 保留用户内容（`user_content_preserved`）；会话已切走 → 不碰（`chat_changed_preserved`）；读不回来 → 不碰（`unreadable_preserved`）；清理失败不假装成功，hint 提示手动删除草稿。**所有中止都确定未发出**（没按回车），不自动重试、不回落普通发送。
  7. **日志**：`typing draft phase=placed|abort|fallback|submitted chat=<mask_id> holdMs=… valueLen=… reason=… elapsedMs=…`，只记阶段/毫秒/长度/原因，**不记正文/用户输入/昵称/令牌/完整 chatId/完整 msgId**；提交阶段沿用现有脱敏 `send diag`。
- **测试入口**：`cd wechat-helper && python -m unittest discover -s tests`（147 例，含新增 `test_typing_draft.py` 24 例）与 `node scripts/test-wechat-typing-draft.mjs`（159 断言）；相关回归 `test-wechat-config/protocol/helper-mock/send-chain/rich-tools`、`test-config-keys`、`test-config-defaults-sync`、`test-pacing-typing`。**R30 真机（微信 4.2.0.53）尚未执行，不声称已显示“正在输入”；未通过/不稳定保持 `enabled:false`。**
