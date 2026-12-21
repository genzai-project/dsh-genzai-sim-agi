# 手机协议规格 v1（`genzai-mobile/v1`）

> 状态：**冻结（P56 协议 `v:1`；1.16.0 / 1.17.0 / 1.18.0 只增字段/动作，不改握手与信封）**。来源 `_work/P56/protocol.md`（R1 设计稿），已按 R2–R11 与 P57–P59 的实际实现校正；
> **协议版本仍是 `v:1`**（P59 没有新增握手/信封/计数器字节，只加了手机动作 `profile` / `group.*`、
> SSE 事件 `group-record`、`status` 的新字段与一批错误码）。
> **P71 收口（1.28.0）**：以下 `pet.*` 增量与素材下载为 P71 当前版本最终协议（仍 `v:1`）；代码/契约/隔离测试完成，真机与宿主加载待最终验收（`_work/P71/s10/ACCEPT.md`）。
> **P71-S10 仍只增**：新增手机动作 `pet.status` / `pet.assets` / `pet.action` / `pet.expression` / `pet.task`、
> 下载 payload `{action:'download', petAsset}` 与一批 `PET_*` 错误码；握手/信封/计数器/换钥/HTTP 路由/设备鉴权一个字节没改，
> 旧客户端照用（详见 §0-25–30、§8.1、§11.2、§12.2）。
> 本文是实现与测试的**唯一协议口径**，改动字节约定必须同步 `test-mobile-crypto-protocol.mjs` 的冻结向量。
> 硬约束（不可改）：X-Wing = `ml_kem768_x25519`（X25519 + ML-KEM-768）、Ed25519 设备/服务端签名、
> HKDF-SHA256、XChaCha20-Poly1305、`/m/shared/` 同构复用、服务端身份 seed 用 DPAPI。
> 依赖：`@noble/post-quantum@0.7.1`（`hybrid.js`）、`@noble/curves@2.4.0`（`ed25519.js`）、
> `@noble/hashes@2.4.0`（`sha2.js`/`hkdf.js`）、`@noble/ciphers@2.4.0`（`chacha.js`）。
> **实现位置**：`src/mobile/crypto.js`、`src/mobile/protocol.js`、`src/mobile/pairing.js`、
> `src/mobile/policy.js`、`src/mobile/frames.js`、`src/mobile/rooms.js`、`src/mobile/store.js`；
> 网关 `plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js`、业务 `lib/mobile-service.js`。
> 同构要求：`crypto/protocol/pairing` **只能** import `@noble/*` 与用 `globalThis.crypto.getRandomValues`，
> **禁止 `import 'node:*'`**；网关把同一份文件挂到 `/m/shared/`，浏览器 `<script type="module">` 直接 import。

---

## 0. R2–R11 实际口径（先读这一节；与后文冲突时以本节为准）

1. **动作名是具体的，没有 `action` 包装字段**：信封里的 payload 顶层直接是 `{action:"send", text, clientId}`
   这类对象——`action` 本身就是动作名（`send`/`sync`/`status`/`ack`/`control.status`/`subsystems.apply`/
   `bridge.start|stop|restart`），**没有** `{action:{action:...}}` 这种套娃。网关按 `payload.action` 分发。
2. **pending 实际 0–1 台**：服务端只有一张内存配对票；`createPairing()`（重新生成）会作废旧票并清掉
   没有票的 pending。协议不再声称“同时 3 条 pending”；`MAX_PENDING_DEVICES=3` 只是 store 的防御上限，
   UI/网关实际只会出现 0–1 条。
3. **pairCode 手机必须本地重算**（R11）：配对响应/轮询响应里的 `pairCode` 是电脑算的；手机用
   `pairCodeOf({pairId,pairSecret,serverEd25519Pub,deviceId,deviceEd25519Pub})` 用**本机公钥**重算，
   与响应不一致 → `MOBILE_PAIR_SECRET`（疑似有人换设备公钥），**不得显示电脑下发的码**。
   服务器对同一张票、同一 `deviceId` **拒绝换 `ed25519Pub`**（401），同公钥重试仍幂等。
4. **`pair/status` 限流按对端 IP 60/分钟**（不是按 `pendingToken` 分桶，避免换 token 绕过）。
   手机每 1.5s 轮询一次（≈40/分钟）。
5. **未知/过期 sid 的 `/e`、`/download`、`/upload`、`/stream` 另有按 IP 60/分钟匿名限流**（R11）。
6. **SSE 同一设备只保留 1 条**：同一 sid 重开时旧连接先收 `event: expired` 并被关闭；
   旧连接的 `close` 事件不会 detach 新连接（R11 修复）。
7. **soft 确认必须显式**：`confirm:true` / `"CONFIRM"`（或动作自定义 token）；缺省 undefined 一律拒绝。
8. **pending→active 也受 `maxDevices` 约束**（R11）；active 满 8 台时 `confirm-pair` 返回
   `MOBILE_MAX_DEVICES`。
9. **`MOBILE_LOCKED` 当前未在网关使用**：限流按 IP/设备（配对 5/分钟/IP 等）已足够；
   `createLockout` 是策略层预留能力，文档不要把 429 锁定写成已启用。
10. **字符串不做 NFC 归一**：实现按 UTF-8 原字节处理；设备名只做控制字符清洗/压行/40 码点截断。
11. **上传的 `x-genzai-image-id` 也参与文件名**：必须是 16B canonical base64url（22 字符）；
    下载只按 `uploads/`、`outbox/` 两个根 + realpath 查找，找不到统一 404。
12. **下载不区分“文件不存在”和“越界”**（统一 `MOBILE_DOWNLOAD_NOT_FOUND`）。
13. **明文 401 / 无签名/坏签名/错 deviceId 的 revoked 事件都不清缓存**；只有用 pin 的服务端公钥
    验过签名、且 `notice.deviceId` 等于本机 deviceId 才清（R11）。
14. **`/m/` 的 CSP 带每请求 nonce**（index 的内联 import map 用），外部模块仍 `'self'`；
    没有 `unsafe-inline`/`unsafe-eval`。
15. **P59 只增动作，不改字节约定**：手机动作新增 `profile`（只读资料页）与 `group.list` / `group.status` /
    `group.sync` / `group.send`；全部走现有加密信封（`POST /m/api/e`），`v` 仍是 `1`，握手/信封/计数器/换钥规则不变。
16. **`status.characters[]` 增字段（P59）**：每条角色多 `displayName`（对外昵称，空=名字）、`signature`（≤60）、
    `hasAvatar`、`avatarVersion`（换头像后 `?v=` 变）、`qqChannel:{connected,uinMasked}`（只有挂了通道才给）。
    `status` 另回 `groups:[{id,name,memberCount,lastMessage,unread}]` 摘要（旧客户端忽略即可）。
17. **SSE 新事件 `group-record`（P59）**：`{action:'group-record', roomId, record}`；`record` 只含 10 个白名单字段
    `{id,at,roomId,role,characterId,name,avatarVersion,text,replyTo,chainDepth}`（无路径/令牌）。
    手机按 `id` 去重；别的群只更新未读/最后一句。
18. **`group.send` 幂等按「设备 + clientId」10 分钟窗**：重复提交回第一次结果（同一 `message.id`），
    不重复落盘、不重复占限频；服务端重启窗清零（已落盘消息不受影响）。
19. **P59 错误码仍统一 `{ok:false, code, error, hint}`**：资料/头像/B站/QQ 通道码由宿主或桥接产生，
    群码由网关/桥接产生；手机只按 `code` 显示中文 + 建议，不显示堆栈/路径/令牌（见 §12.1）。
20. **`/m/shared/` 增加第四个同构文件 `cache-crypto.js`（P59）**：手机 IndexedDB 加密派生/加解密
    （HKDF-SHA256 + XChaCha20-Poly1305），**不参与握手**；旧网关没有这个文件时手机降级为不加密缓存并提示，
    在线聊天不受影响。
21. **P65 仍只增动作/字段，协议 `v:1` 不变**：新增 `group.create / rename / settings / members / alias /
    remark / topic / search / clear / remove`、文件上传 `?kind=file`、作品 `works.*`、角色页 `profile.detail`；
    `status.connection` 加可选 `tailnetUrl`、`works.list` 每项加 `groups/hidden`、消息形状加可选 `file`。
    握手/信封/计数器/换钥规则一个字节没改，已配对设备不重配。
22. **`profile.detail` 是只读白名单整形**（P65-R13）：六维 6 组（每字段 `label/value/injected`，secret 标
    `injected:false`）、规划/情绪/情感/心念、技巧 top20、短时/长时/关键记忆 + 三类计数；单值 ≤160 字、
    每组 ≤20、卡 ≤8KB、整包 ≤64KB；不含路径/目录/token；未知角色 `MOBILE_STATE_CONFLICT`，
    旧宿主 `MOBILE_ACTION_UNKNOWN`。
23. **文件上传是 `POST /m/api/upload` 的 `?kind=file`**（P65-R8）：16 类白名单 + 真实魔数 + ≤20MB +
    随机名 → `uploads/<date>/files/`；响应只有 `{id,mime,bytes}`；`send`/`group.send` 只带 opaque `uploadId`，
    路径只在宿主投递正文里，手机永远拿不到。
24. **作品元数据动作只在手机网关白名单**（P65-R12）：`works.groups/assign/hide/restore/restore-all/clear/trash`，
    只写 `data/mobile/works.json`（分组/收起），**不移动/删除电脑作品文件**；`works.clear` 要 `confirm:true`。
    桌面另有只读/最小写路由 `GET|POST /api/mobile-works`（回环 + 同源，只回计数与最近 5 条标题，不回路径）。
25. **P71-S10 手机 ↔ 桌宠互通仍只增（协议仍 `v:1`）**：手机动作新增 `pet.status` / `pet.assets` /
    `pet.action` / `pet.expression` / `pet.task`；下载 payload 新增 `{action:'download', petAsset:'<素材条目 id>'}`；
    错误码新增 `PET_*` / `PET_ASSETS_*` / `PET_ASSET_*`（§12.2）。不新开端口/HTTP 路由、不做第二套鉴权；
    仍走现有加密信封（`POST /m/api/e`）、设备会话、`/m/api/download` 与既有按设备限流。旧客户端忽略未知 s2c
    `action`（`app.js` 默认分支），旧宿主对 `pet.*` 回 `MOBILE_ACTION_UNKNOWN`；`/m/shared/` 仍只挂 4 个同构文件。
26. **`pet.status` 是只读快照/增量（不广播、不审计轮询）**：`{since?:rev}`；`since===rev` 只回
    `{unchanged:true, rev, serverTime, reportAgeMs, minPollMs}`，否则回整包。快照只白名单字段（§8.1）：
    形态/活动/心情摘要/在线/生活/好奇/电脑任务摘要/素材摘要/可用命令/冷却。**当前动作/表情的键叫 `activity`**
    （不能叫 `action`，会和响应的 `action` 判别字段冲突）。绝不带桌面标题、聊天/任务请求正文、路径、token、
    4 情绪/8 情感原值；`computer.task.summary` 是主循环给气泡的 ≤120 字状态，下发前再擦路径/URL；
    `task` 不带正文/`remainingMs`。`rev` 只覆盖快照内容（不含 `serverTime`/`reportAgeMs`/剩余毫秒），建议手机
    房间可见时 5 秒轮询（`minPollMs=5000`），不可见/离线不轮询（不额外压桌宠）。
27. **`pet.assets` 是素材包公开清单（无路径）**：服务端读 `<数据根>/mobile/pet-assets/manifest.json` 并校验
    （schema/版本/文件 size+sha256）；下发去掉了 `file`/来源的公开视图（§8.1）。客户端**只按条目 id** 取素材并用
    `bytes+sha256` 校验，不能提交自己的 manifest 让服务端信。缺包 `PET_ASSETS_MISSING`、坏包 `PET_ASSETS_CORRUPT`。
28. **素材下载复用 `/m/api/download`**：payload `{action:'download', petAsset:'<id>'}`，与聊天图片/作品同一加密
    回包（AAD 还是 `genzai-mobile/v1 download`）；`x-genzai-mime` ∈ `video/webm|image/png|application/json`，
    `x-genzai-image-id` = 素材 id。服务端只认自己 manifest 的条目 id（不接受路径/客户端 manifest），每次重验
    size+sha256；设备会话/信封/计数器/限流不变；审计 `pet-asset-download` 只记 `{asset,bytes}`。旧客户端不发这个 payload。
29. **手机 → 桌宠：`pet.action` / `pet.expression`** 经宿主 `pet-brain.homePet({source:'mobile'})`：
    `pet.action` → `action:'pose'`（动作链 `motion='chain:<id>'`）；`pet.expression` → `action:'expression'`。
    走现有全部闸门（安静/专注/全屏/工作/画画/忙/离线）、动作/表情冷却（pose/expression 5 秒）与表情支持校验，
    不新建指令通道、不占说话额度（与 `/pet-api/pose`、`/pet-api/expression` 同口径）、不回内部 `directive`。
    成功回 `{action:'pet.result', kind:'action'|'expression', ok:true, motion|expression, expression?, fx?,
    backend?, mode?, degraded, remaining?, at}`；失败为 `error` 信封 + 宿主 `PET_*` code（原样透传）。
    `clientId` 可选：同设备同 `clientId` 120 秒幂等（只回第一次结果，`duplicate:true`，不重复 enqueue）。
30. **手机聊天/任务仍走现有主循环**：普通聊天用既有 `send`（同一 `consoleChat.sendOwner`/角色/记忆；不新建对话或 AI 额度）。
    `pet.task` `{text≤600, clientId?}` 是显式「派电脑任务」：没前缀时补 `电脑任务：`，再走
    `pet-brain.dispatchComputerTask({text, source:'mobile'})` → 现有 `console-inbox` + `supervisor.deliverConsole`
    → 主循环；**先经电脑租约/任务服务**（无租约回 `PET_COMPUTER_NO_LEASE` + hint「点桌宠菜单电脑权限」，不写收件箱/不执行；
    进行中 `PET_COMPUTER_TASK_BUSY`、暂停 `PET_COMPUTER_TASK_PAUSED` 等宿主码原样回）；任务正文不进响应/审计；
    成功回 `{action:'pet.task', ok:true, kind:'computer-task', taskId, duplicate, task, delivery, receipt, clientId?, at}`。
    `send` 里写任务句仍进同一主循环（S9 提示词识别），但手机「派任务」按钮应走 `pet.task`（有租约前置检查/任务记录/回执）。

---


## 1. 编码与常量（双端必须逐字节一致）

| 项 | 规定 |
| --- | --- |
| 字节串传输 | base64url（RFC 4648 §5，**无 `=` padding**）；JSON 里的密钥/密文/签名一律用它 |
| 内部定长比较 | 先转 `Uint8Array`；长度不等 → false；等长做**累计 XOR**（不得提前 return） |
| 整数 | JSON number（安全整数）；`ctr` 用 `Number`，上限 `2^53-1`（实际远小于） |
| 整数的字节形式 | transcript 里 `LP(v)` / `LP(ts)` 的参数 = **十进制 ASCII**（无前导零、无 padding），如 `1`、`1700000000000` |
| 时间 | `ts` = Unix 毫秒整数；允许偏差 **±120000 ms** |
| 字符串 | UTF-8，NFC 归一；长度按**码点**计 |
| canonical head | UTF-8：`"genzai-mobile/v1 env\n" + v + "\n" + sid + "\n" + dir + "\n" + ctr + "\n" + ts`（字段间 `\n`，无尾随换行；AAD 就是这整串） |
| transcript 编码 | `LP(x)` = `u32be(len(x)) || x`（长度按字节）；拼接见 §4.2 |
| 哈希 | SHA-256（`@noble/hashes/sha2.js`） |
| 随机 | `crypto.getRandomValues`；不得用 `Math.random` |
| 域名分离标签 | `genzai-mobile/v1 pair` / `pair-code` / `hello` / `finish` / `done` / `keys` / `salt` / `env` / `upload` / `revoke` |

版本：所有请求/响应体带 `v:1`；不是 1 一律 `MOBILE_VERSION`（400）。

---

## 2. 身份与密钥

### 2.1 服务端身份（电脑）

- Ed25519 密钥对，进程内 `serverIdentity = {publicKey, secretKey}`。
- seed（32B）落 `<数据根>/mobile/server-keys.json`：

```json
{
  "version": 1,
  "alg": "ed25519",
  "seed": "dpapi:v1:<base64>",      // 优先；DPAPI 不可用/失败时写裸 base64
  "storage": "dpapi",                // "dpapi" | "plain-acl"
  "publicKey": "<base64url 32B>",
  "fingerprint": "<32 hex>",
  "createdAt": "2026-12-06T..."
}
```

- 复用 `src/secret-codec.js`（`encodeSecret`/`decodeSecret`，前缀 `dpapi:v1:`）；**不要另造格式**。
- DPAPI 不可用 → seed 写裸 base64 + 文件 0600 + `hardenFile`（`src/state-acl.mjs`），
  `storage:"plain-acl"`；电脑端页显示「未加密存储」。
- 指纹 `fingerprint = hex(SHA-256(serverEd25519PublicKey))[0..32]`（前 16 字节，32 个 hex 字符，小写）。
- 身份 seed 只在启动时解一次，缓存在进程内存；**不写日志、不进响应**（响应只给公钥+指纹）。

### 2.2 设备身份（手机）

- Ed25519 密钥对，seed 32B 存 IndexedDB（`genzai-mobile` / store `keys`，key = 设备 id）。
- `deviceId` = 16 随机字节 → base64url（22 字符）。
- 设备记录（服务端 `data/mobile/devices.json`）：

```json
{ "id": "<deviceId>", "name": "主人的手机", "ed25519Pub": "<base64url 32B>",
  "createdAt": "...", "lastSeenAt": "...", "revokedAt": 0, "ua": "<≤80 字符，清洗过>",
  "state": "pending", "pairId": "<22 字符>", "pendingUntil": 1700000300000,
  "confirmedAt": 0 }
```

- 规则：`name` 去控制字符、压单行、≤40 码点；`ua` ≤80；**不存 IP、不存 UA 全文原始字节**；
  撤销 = 写 `revokedAt` + **删 `ed25519Pub`**（留墓碑），并杀掉该设备所有会话（`sid` 作废）。
- `state`：`pending`（已提交、等电脑端确认）→ `active`（确认后，`confirmedAt` 非 0）；
  取消/超时/确认不一致 → **删除记录**（不激活、不握手）。
- **重新配对必须换新 `deviceId`**（连 seed 一起换）：旧撤销通知只绑定旧 deviceId，不能误清新设备。
- 上限 8 台（`mobile.maxDevices`，只数 `state:'active'`）；到上限 `MOBILE_MAX_DEVICES`（409）。
  同时最多 **3 条 pending**（防刷）：超过 → `MOBILE_PAIR_PENDING_FULL`（429）。

### 2.3 绑定（pin）

配对响应里带服务端公钥；手机把它存进 IndexedDB，之后每次握手**只用存下来的公钥验签**，
不再信网络上的任何"新公钥"。若二维码里的指纹与配对响应的指纹不一致 → 立即中止（`MOBILE_FINGERPRINT`）。

---

## 3. 配对（Pairing，含防引导 MITM 的两阶段确认）

> 威胁：`pairSecret` 走 HTTP，主动 MITM 可以把请求里的 `ed25519Pub` 换成攻击者的；二维码 + 指纹
> 只能钉住**服务端**，钉不住**设备公钥**。所以配对分两步：`POST /m/api/pair` 只创建 **pending**，
> 手机与电脑各自算出同一个**6 位确认码**，主人肉眼比对一致后电脑端点确认，设备才激活。
> 固定算法（不新增秘密）：`pairSecret` 只用来派生确认码，不落日志、不进设备记录。

### 3.1 电脑端生成（插件宿主，回环 API `POST /dsh-genzai-sim-agi/api/mobile`）

动作（回环 API `POST /dsh-genzai-sim-agi/api/mobile`）：`pair`/`regen`（生成/重新生成，实际清旧 pending）、
`confirm-pair`、`cancel-pair`、`revoke`、`revoke-all`、`enable`/`disable`（开/关网关，二次确认由页面负责）、
`settings`（10 个 `mobile.*` 键）、`test`（只测 LAN 连通，不改配置）。

1. 生成 `pairId`(16B)、`pairSecret`(32B)；TTL 300s；**一次性**；最多 1 个有效配对码（重生成即作废旧码）。
   `pairSecret` **只存进程内存**（`pairingTickets: pairId → {secret, pendingToken, deviceId, expiresAt}`，
   最多 1 条，TTL 300s）；`devices.json` 的 pending 记录只存 `pairId`，**不存 secret / token**。
   DSH 重启 → 内存票作废 → 启动时清掉所有 pending（页面显示「已失效，重新生成」），绝不把 secret 落盘。
2. 二维码内容 = `PWA_BASE + "#pair=" + base64url(JSON.stringify(payload))`；
   `PWA_BASE` 默认取局域网第一条（`lanUrls[0]`），配了 `mobile.publicUrl`（「配对用的出门地址」）则用它——
   留空 = 局域网配对（新用户在家，不需要 Tailscale），填了 = 公网/隧道地址（出门配对）。

```json
{ "v":1, "url":"http://192.168.1.23:3199/m/", "pairId":"<22 字符>", "secret":"<43 字符>",
  "fingerprint":"<32 hex>", "name":"<电脑设备名，≤40>" }
```

3. 只在电脑端回环页出二维码/secret；**不写日志、不回显到别处**；响应中 secret 只出现一次。

### 3.2 手机端配对请求：只创建 pending，不激活

`POST /m/api/pair`（JSON ≤1MB）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `v` | number | 是 | 1 |
| `pairId` | string | 是 | 22 字符 base64url（16B） |
| `pairSecret` | string | 是 | 43 字符 base64url（32B；对应二维码里的 `secret`） |
| `deviceId` | string | 是 | 22 字符 base64url（16B） |
| `deviceName` | string | 是 | 1–40 码点，清洗后 |
| `ed25519Pub` | string | 是 | 43 字符 base64url（32B） |
| `ua` | string | 否 | ≤80 码点 |

校验顺序（**短路即失败，全部 fail-closed**）：
私网对端 → 体积/JSON → `v` → 限流（5/分钟/IP、20/小时/IP）→ pairId 存在 → 未过期 →
**未被激活使用**（`MOBILE_PAIR_USED`）→ **常数时间**比对 secret → **同设备同公钥才允许幂等重试**
（同设备换公钥 401 `MOBILE_PAIR_SECRET`）→ 写 `devices.json` 为 `state:"pending"` → 标记配对码已用 → 审计。

> **实际 pending 0–1 台**：服务端只有一张内存配对票；重新生成配对码会作废旧票并清掉没有票的 pending。
> store 的 `MAX_PENDING_DEVICES=3` 只是防御上限，正常 UI/网关不会出现 2–3 条同时待确认。
>
> 幂等重试：同一 `pairId` + 同一 `deviceId` + **同一 `ed25519Pub`** 在 pending 未过期时重发 →
> 返回同一个 `pairCode` 与**新** `pendingToken`（旧 token 作废），不新增记录；同一 `pairId` 换设备 id →
> 409 `MOBILE_PAIR_USED`（一码一设备）；同一设备换公钥 → 401 `MOBILE_PAIR_SECRET`（R11 防引导 MITM）。

响应 `200`（**不激活**）：

```json
{ "v":1, "ok":true, "pending":true, "pairCode":"123456",
  "pendingToken":"<43 字符 base64url 32B>", "pairExpiresAt":"...", "serverTime":1700000000000,
  "deviceId":"...", "serverEd25519Pub":"<base64url 32B>", "fingerprint":"<32 hex>",
  "gatewayName":"<电脑设备名>", "maxImageBytes":20971520, "pollAfterMs":1500 }
```

`pairCode` 派生（双端**逐字节一致**，电脑端用内存里的 `pairSecret` + pending 记录重算同一个值）：

```
codeInput = UTF8("genzai-mobile/v1 pair-code")
         || LP(pairId) || LP(pairSecret) || LP(serverEd25519Pub)
         || LP(deviceId) || LP(deviceEd25519Pub)
digest    = SHA256(codeInput)                                  // 32B
n         = DataView(digest).getBigUint64(0, false) % 1000000n // 前 8 字节按大端
pairCode  = String(n).padStart(6, "0")                         // 6 位十进制，允许前导 0
```

- `LP(x)` = `u32be(len(x)) || x`（见 §1）；**LP 的参数一律原始字节**：`pairId`=16B 解码值、
  `pairSecret`=32B 解码值、`deviceId`=16B 解码值、`serverEd25519Pub`/`deviceEd25519Pub`=32B 公钥。
  **不得**用 base64url 字符串传进 `LP`（那会让两端算出不同的码）。
- 字段命名：请求体里设备公钥字段叫 `ed25519Pub`，派生公式里记作 `deviceEd25519Pub`（同一个 32B 值）；
  服务端公钥字段 `serverEd25519Pub`；两个公钥都取**解码后的 32B**。
- `pendingToken` 32B 随机，只出现在本次响应与**内存**票（`pairingTickets`）里，用于后续
  `pair/status` 认证；与 `pairSecret` 分离（secret 用完即弃），两样都**不落盘**。
- 手机**用本机公钥重算** `pairCode`（见 §3.2 公式）；响应里的 `pairCode` 只用来核对，不一致 →
  中止并提示可能有人在中间。然后进入「等电脑确认」，按 `pollAfterMs` 轮询 `pair/status`。
- **pending 设备不能握手**：`hello` → 409 `MOBILE_PAIR_PENDING`；pending 不更新 `lastSeenAt`、
  不占 SSE、不计入 active 设备上限。
- 同一设备 id 重复 `POST /m/api/pair`（仍 pending、未过期）→ 更新 pending 记录并返回**同一个**
  `pairCode`（幂等）；已 active → 409 `MOBILE_PAIR_USED`。

### 3.3 确认与状态（电脑端比对，手机轮询）

**电脑端**（回环页）用**内存里的 `pairSecret`** + pending 记录
（`{pairId,deviceId,name,ed25519Pub,createdAt}`）重算 6 位码，显示「手机显示：123456」；
主人比对手机屏幕：

- 一致 → `POST .../api/mobile {action:"confirm-pair", deviceId}`：校验 pending 存在、未过期、
  未取消 → `state:"active"`、`confirmedAt=now`、清 `pendingUntil`/`pairId`（**码与 secret 都不留在记录里**）→
  审计。**幂等**：已 active 再确认返回 `{ok:true, already:true}`。
- 不一致 → 主人点 `cancel-pair`：删除 pending 记录（不激活）→ 审计。
- 确认/取消前过期 → 拒绝并删除；`confirm-pair` 对不存在/已删 → 404 `MOBILE_PAIR_NOT_FOUND`；
  对 expired → 410 `MOBILE_PAIR_EXPIRED`；对 active 的 `cancel-pair` → 409 `MOBILE_STATE_CONFLICT`。

**手机端** `POST /m/api/pair/status`

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `v` | number | 是 | 1 |
| `deviceId` | string | 是 | 本次配对的设备 id |
| `pendingToken` | string | 是 | 配对响应里给的 32B |

响应：

| 情况 | HTTP | body |
| --- | --- | --- |
| 仍待确认 | 200 | `{v, ok:true, state:"pending", pairCode:"123456", expiresAt, serverTime}` |
| 已确认 | 200 | `{v, ok:true, state:"active", confirmed:true, device:{id,name}, serverEd25519Pub, fingerprint, serverTime}` |
| 已取消 | 410 | `{ok:false, code:"MOBILE_PAIR_CANCELLED"}` |
| 已过期 | 410 | `{ok:false, code:"MOBILE_PAIR_EXPIRED"}` |
| 不存在/已被删除 | 404 | `{ok:false, code:"MOBILE_PAIR_NOT_FOUND"}` |
| token 不匹配 | 401 | `{ok:false, code:"MOBILE_PAIR_TOKEN"}` |

- 手机拿到 `state:"active"` 后：**再核对一次** `fingerprint` 与二维码一致（不一致 → 中止，
  `MOBILE_FINGERPRINT`）→ 保存设备记录与服务端公钥 → 进入握手。
- 轮询限流：**60/分钟/对端 IP**（R11 起；手机 1.5s 轮询≈40/分钟，留余量）；超限 → 429。
  不再按 `pendingToken` 分桶（攻击者可控，换 token 即可绕过）。
- 电脑端页状态里必须列出 pending（名称/时间/码）；pending 过 5 分钟自动清（读取时惰性清理 + 定时清理）。

### 3.4 配对失败分支

| 情况 | HTTP | code | 客户端文案（中文、可操作） |
| --- | --- | --- | --- |
| 非私网对端 | 403 | `MOBILE_NOT_PRIVATE_PEER` | 只能在家里 Wi-Fi 用；换回主网络 |
| `v` 不是 1 | 400 | `MOBILE_VERSION` | 页面太旧，刷新一下 |
| pairId 不存在 | 404 | `MOBILE_PAIR_NOT_FOUND` | 配对码不对；在电脑上重新生成 |
| 已过期 | 410 | `MOBILE_PAIR_EXPIRED` | 配对码过期了；让电脑重新生成 |
| 已使用（设备已激活） | 409 | `MOBILE_PAIR_USED` | 这个码用过了；重新生成一个 |
| secret 不匹配 | 401 | `MOBILE_PAIR_SECRET` | 扫码内容不完整；重新扫 |
| pendingToken 不匹配 | 401 | `MOBILE_PAIR_TOKEN` | 重新扫码配对 |
| 设备数已满 | 409 | `MOBILE_MAX_DEVICES` | 先在电脑端踢掉一台不用的设备 |
| pending 太多 | 429 | `MOBILE_PAIR_PENDING_FULL` | 等一会儿再试 |
| 主人取消 | 410 | `MOBILE_PAIR_CANCELLED` | 电脑上取消了配对；重新生成码 |
| 确认前握手 | 409 | `MOBILE_PAIR_PENDING` | 在电脑上点确认后会自动继续 |
| 限流 | 429 | `MOBILE_RATE_LIMITED`（带 `retryAfterMs`） | 试太快了；等 1 分钟 |
| 名称非法 | 400 | `MOBILE_DEVICE_NAME` | 换个短一点的设备名 |

每次失败都写 `data/mobile/audit.jsonl`（`action:"pair"`, `ok:false`, `code`）与一条安全事件
（同 action 60 秒节流，防审计刷爆）。确认/取消也各写一条（`action:"pair-confirm"` / `"pair-cancel"`）。

### 3.5 撤销：必须签名（防伪造清缓存）

`POST /dsh-genzai-sim-agi/api/mobile` `{action:"revoke", deviceId}` / `{action:"revoke-all"}`：
写 `revokedAt` + 删公钥 → 杀该设备内存会话（作废 `sid`、关 SSE、清待发队列）→ 为**每台**被撤销设备
生成一条撤销通知 `notice`（`revoke-all` 也是每设备一条，绑定 deviceId）。

```
notice = { v:1, deviceId:"<22 字符 base64url>", revokedAt:<ms 整数>, ts:<ms 整数>,
           sig:"<64B base64url>" }
sigMsg = UTF8("genzai-mobile/v1 revoke\n" + deviceId + "\n" + revokedAt + "\n" + ts)
sig    = Ed25519_sign(serverIdentity, SHA256(sigMsg))
```

- 这里的 `deviceId` 是**传输用的 base64url 字符串**（不解码）；`revokedAt`/`ts` 是十进制整数、
  无前导零、无 padding；`\n` 是单个 LF。
- 响应载体（两处都带**同一个** notice）：
  1. 该设备之后任意请求的 **401**：
     `{ok:false, code:"MOBILE_DEVICE_REVOKED", error, hint, notice:{...}}`；
  2. SSE `event: revoked`，`data:` 就是 `notice` 的 JSON。
- **手机只有验签通过才清**：用配对时 pin 的 `serverEd25519Pub` 验 `sig`，并校验 `v===1` 且
  `notice.deviceId === 本机 deviceId`；三者都过 → 清 IndexedDB（设备 seed + 消息缓存）→ 停「已被移出」。
- 明文 401（无 `notice`）/签名错/`deviceId` 不符 → **不清**，显示「无法确认撤销，稍后重试」，
  下次请求会再拿到通知；不因网络层 401 自行清缓存。
- 重放幂等：同一 notice 再验一次不会重复清（已清就是 no-op）；`ts` 只用于审计，不作为拒绝条件
  （撤销是终态，旧通知对旧 deviceId 仍然正确）。
- **重新配对必须换新 `deviceId`**：旧 notice 不会命中新设备（见 §2.2）。
- **诚实说明**：一直不联网就清不掉；电脑端页写明「下次联网生效」。审计：`action:"mobile-revoke"`，
  meta 只放 deviceId（无正文/IP）。


---

## 4. 握手（3 条消息，1.5 RTT）

**消息编号（R2 照此命名）**：

| # | 名称 | 方向 | 载体 |
| --- | --- | --- | --- |
| 1 | `hello` | 手机 → 电脑 | `POST /m/api/session/hello` 请求体 |
| 2 | `server_hello` | 电脑 → 手机 | 上一条的 200 响应体（含临时 X-Wing 公钥 + `serverSig`） |
| 3 | `finish` | 手机 → 电脑 | `POST /m/api/session/finish` 请求体（含 `cipherText` + `clientSig`） |

`finish` 的 200 响应体叫 **`session_open`**（含 `sid`/`streamToken`/`serverDoneSig`）；它是第 3 条消息的
响应，不另算一条握手消息。1.5 RTT = `hello → server_hello → finish` 三次传输。
之后手机再建 `GET /m/api/stream`（SSE）作为持久通道。

### 4.1 时序图

```
手机(已配对, 有 serverEd25519Pub)                      电脑网关(serverIdentity, data/mobile)
        │                                                        │
        │ 消息 1 hello                                           │
        │ POST /m/api/session/hello                              │
        │   {v, deviceId, clientNonce(32B), ts}                  │
        │───────────────────────────────────────────────────────►│ 查设备(存在/未撤销)
        │                                                        │ 限流 30/min/IP、ts±120s
        │                                                        │ 生成 handshakeId(16B, TTL 30s)
        │                                                        │ 临时 X-Wing keygen → (esk, epk)
        │                                                        │ serverNonce(32B)
        │                                                        │ T_hello = LP("hello")||LP(v)||LP(deviceId)
        │                                                        │           ||LP(clientNonce)||LP(ts)
        │                                                        │           ||LP(epk)||LP(serverNonce)
        │ 消息 2 server_hello（hello 的 200 响应体）              │
        │   {v, handshakeId, serverXWingPub=epk, serverNonce,   │
        │    serverSig=Ed25519(serverIdentity, SHA256(T_hello))} │
        │◄───────────────────────────────────────────────────────│
        │ 用 pinned serverEd25519Pub 验签；不过 → 中止            │
        │ X-Wing.encapsulate(epk) → (ct, ss)                     │
        │   clientSig = Ed25519(deviceKey, SHA256(T_finish))     │
        │   T_finish = LP("finish")||LP(SHA256(T_hello))         │
        │              ||LP(ct)||LP(handshakeId)                 │
        │ 消息 3 finish                                          │
        │ POST /m/api/session/finish {v, handshakeId, ct,        │
        │                             clientSig}                 │
        │───────────────────────────────────────────────────────►│ 验设备签名(device.ed25519Pub)
        │                                                        │ decapsulate(ct, esk) → ss
        │                                                        │ 删 esk（无论成败）
        │                                                        │ 派生 c2sKey/s2cKey（§4.3）
        │                                                        │ sid(16B) + streamToken(32B)
        │                                                        │ T_done = LP("done")||LP(SHA256(T_hello))
        │                                                        │          ||LP(SHA256(T_finish))||LP(sid)
        │ session_open（finish 的 200 响应体）                    │
        │   {v, sid, streamToken, serverDoneSig,                 │
        │    rekeyAfterMs:900000, maxMessages:2000,              │
        │    serverTime}                                         │
        │◄───────────────────────────────────────────────────────│
        │ 验 serverDoneSig；派生同一套 key；握手完成               │
        │ 随后建持久通道：GET /m/api/stream?sid=...&token=...     │
        │───────────────────────────────────────────────────────►│ 绑 sid/设备、单设备 1 条
        │◄──────────── event: hb 每 25s ─────────────────────────│
```

> 3 条握手消息 = `hello` → `server_hello` → `finish`（1.5 RTT）；`finish` 的响应叫 `session_open`。
> 任何一步失败都不建立会话；手机重试时**重新 hello**（旧 handshakeId 作废）。

### 4.2 消息字段表

**消息 1 `hello`：`POST /m/api/session/hello`**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `v` | number | 是 | 1 |
| `deviceId` | string | 是 | 已配对设备 id |
| `clientNonce` | string | 是 | 32B base64url，每次握手新生成 |
| `ts` | number | 是 | 客户端毫秒时间（±120s） |

响应 200（即 **消息 2 `server_hello`**）：`{v, handshakeId, serverXWingPub, serverNonce, serverSig, serverTime}`。
`handshakeId` 16B base64url；`serverXWingPub` = X-Wing 封装公钥（**R2 实测 1216B**：ML-KEM-768 ek 1184B + X25519 pk 32B）；`serverSig` 64B base64url。X-Wing 私钥（`secretKey`）在 noble 里是 **32B seed**（不是展开后的 decapsulation key）；密文 **1120B**、共享密钥 **32B**。

**消息 3 `finish`：`POST /m/api/session/finish`**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `v` | number | 是 | 1 |
| `handshakeId` | string | 是 | 上一步返回 |
| `cipherText` | string | 是 | X-Wing 密文（1120B：ML-KEM ct 1088 + X25519 pk 32） |
| `clientSig` | string | 是 | Ed25519 设备签名（64B） |

响应 200（即 **`session_open`**）：`{v, sid, streamToken, serverDoneSig, rekeyAfterMs, maxMessages, serverTime, device:{id,name}}`。

### 4.3 密钥派生（双端必须一致）

```
th  = SHA256(T_hello)            // 32B
tf  = SHA256(T_finish)           // 32B
td  = SHA256(T_done)             // 32B（服务端算；手机收到 serverDoneSig 后自己也算一遍验签）
salt = SHA256( UTF8("genzai-mobile/v1 salt") || th || tf )
okm  = HKDF-SHA256(ikm = ss, salt = salt, info = UTF8("genzai-mobile/v1 keys"), L = 64)
c2sKey = okm[0..32]
s2cKey = okm[32..64]
```

- `ss` = X-Wing 共享密钥（32B）。
- 方向键固定：`c2s` 用 `c2sKey`，`s2c` 用 `s2cKey`；**禁止**同一把钥两个方向复用。
- 服务端返回 `serverDoneSig` 后，手机用同一公式验签；验不过 → 丢弃会话（`MOBILE_BAD_SERVER_SIG`）。
- 握手暂存：`handshakeId → {epk, esk, serverNonce, deviceId, th, expiresAt}`，内存、TTL 30s、最多 64 条；
  finish 一进来先**删**再用（防重放/并发双花）。

### 4.4 握手失败分支

| 情况 | HTTP | code | 连接动作 | 审计 |
| --- | --- | --- | --- | --- |
| 非私网 | 403 | `MOBILE_NOT_PRIVATE_PEER` | 不建 | 是 |
| 未配对/设备不存在 | 401 | `MOBILE_DEVICE_UNKNOWN` | 不建 | 是 |
| 已撤销 | 401 | `MOBILE_DEVICE_REVOKED` | 不建 | 是 |
| ts 偏差 >120s | 400 | `MOBILE_CLOCK_SKEW` | 不建 | 是 |
| 限流（30/min/IP） | 429 | `MOBILE_RATE_LIMITED` | 不建 | 是（节流） |
| handshakeId 不存在/过期/已用 | 410 | `MOBILE_HANDSHAKE_EXPIRED` | 不建 | 是 |
| 设备签名无效 | 401 | `MOBILE_BAD_CLIENT_SIG` | 不建，删暂存 | 是 |
| 解封装失败（错钥/坏 ct） | 401 | `MOBILE_DECAP_FAILED` | 不建，删暂存 | 是 |
| 暂存已满 | 503 | `MOBILE_BUSY` | 不建 | 否 |
| 手机验服务端签名失败 | — | `MOBILE_BAD_SERVER_SIG`（客户端） | 中止、清会话 | 手机本地记录 |

同设备连续认证失败 5 次 → 策略层可锁 10 分钟（`MOBILE_LOCKED`，`retryAfterMs`）。
**当前网关未启用 `createLockout`**：实际靠配对/握手限流（5/min/IP、30/min/IP）；文档不要把锁定写成已启用。
服务端**不区分**"设备不存在"与"公钥对不上"的响应文案细节（统一给 `MOBILE_DEVICE_UNKNOWN`），
但审计里分开记 `reason`。

> **X-Wing 的 KEM 语义（R2 实测）**：`decapsulate` 对**长度合法**（1120B）但内容被改的密文
> **不会抛错**，而是返回一个不同的 32B 共享密钥（隐式拒绝）。所以：
> - `MOBILE_DECAP_FAILED` 只用于**长度/编码非法**（例如密文不是 1120B）；
> - 内容篡改由 `session_open` 的 `serverDoneSig`（覆盖 `T_finish`，双端算出的 `tFinishHash`
>   不同）暴露：客户端会得到 `MOBILE_BAD_SERVER_SIG` 并中止；即使某端跳过校验，随后第一条
>   AEAD 信封也会 `MOBILE_DECRYPT_FAILED`。测试 `test-mobile-crypto-protocol.mjs` C12 钉住这两条。

---

## 5. 信封（Envelope）

### 5.1 结构

```json
{ "v":1, "sid":"<22 字符>", "dir":"c2s", "ctr":1, "ts":1700000000123,
  "ct":"<base64url>" }
```

- 不传 `nonce`：nonce 由头部**确定性派生**（见 5.2）。计划 §3.3 里列了 `nonce` 字段，R1 定为
  **派生不传输**——传输的 nonce 可被攻击者操控，派生能从结构上避免 nonce 复用；AAD 已把头部绑定。
- `ct` = XChaCha20-Poly1305 密文 + 16B tag（noble 输出形式）。
- 明文 payload 是一个 JSON 对象（UTF-8）：`{action, ...}`，见 §8。
- 单信封明文上限 **64KB**；`/m/api/e` 请求体上限 **1MB**。

### 5.2 nonce 与 AAD

```
nonce = 4B dirTag || 8B ctr (big-endian) || 12B 0x00
        dirTag: c2s = 0x01 00 00 00 ; s2c = 0x02 00 00 00
aad   = UTF8("genzai-mobile/v1 env\n" + v + "\n" + sid + "\n" + dir + "\n" + ctr + "\n" + ts)
ct    = XChaCha20Poly1305(key = dirKey, nonce, aad).encrypt(plaintextBytes)
```

加密/解密伪代码（R2 直接照抄结构）：

```
encryptEnvelope({dir, sid, ctr, ts, key, payload}):
  head = `${V}\n${sid}\n${dir}\n${ctr}\n${ts}`
  aad  = utf8(`genzai-mobile/v1 env\n${head}`)
  nonce= concat(U8([dir==='c2s'?1:2,0,0,0]), u64be(ctr), U8(12 zeros))
  ct   = xchacha20poly1305(key, nonce, aad).encrypt(utf8(JSON.stringify(payload)))
  return { v:1, sid, dir, ctr, ts, ct: b64u(ct) }

decryptEnvelope(env, key):
  校验 v===1、sid 匹配、dir 合法、ctr 是安全整数、ts 是安全整数 → 否则 MOBILE_ENVELOPE_MALFORMED
  head/aad/nonce 同上；xchacha20poly1305(key, nonce, aad).decrypt(b64u(ct))
  失败 → MOBILE_DECRYPT_FAILED（**不**把异常原文回给对端）
```

`ts` 校验在解密**前**做（便宜且能挡重放垃圾），`ctr` 窗口校验在解密**前**做，但**只有解密成功才推进窗口**
（避免攻击者用一个坏包把窗口顶走）。实现顺序：格式 → sid/设备 → ts → 窗口预检 → 解密 → 提交窗口。

---

## 6. 计数器与重放窗口

- 每方向独立：`c2s` 由手机递增，`s2c` 由电脑递增；`ctr` 从 **1** 开始，`0` 非法。
- 状态：`lastCtr`、`bitmap`（64 位，用 `BigInt` 或两个 u32）。
- 接收算法（`acceptCtr`）：

```
if ctr <= 0 or ctr > 2^53-1: reject MOBILE_ENVELOPE_MALFORMED
if ctr > lastCtr + 1024: reject MOBILE_CTR_JUMP（跳太远）
if ctr > lastCtr:
    shift = ctr - lastCtr
    bitmap = shift >= 64 ? 0 : (bitmap << shift)
    bitmap |= 1
    lastCtr = ctr
    accept
else:
    diff = lastCtr - ctr
    if diff >= 64 or (bitmap >> diff) & 1: reject MOBILE_REPLAY
    bitmap |= 1 << diff
    accept
```

- 任何 `MOBILE_REPLAY` / `MOBILE_CTR_JUMP` / `MOBILE_DECRYPT_FAILED`：**立即断开该会话**
  （作废 `sid`、关 SSE、清队列）+ 审计 `{action:'mobile-envelope', ok:false, code, ctr}`。
- 手机端对 SSE 收到的 `s2c` 包做同一套窗口检查；电脑端对 `/m/api/e` 的 `c2s` 包做同一套。
- 同一会话 s2c 发送必须**串行**：网关侧每条会话一个 Promise 队列（`sendQueue`），
  `ctr = ++sendCtr` 与加密在同一临界区完成，禁止并发分配 ctr（R4/R5 的竞态测试点）。

---

## 7. 传输

### 7.1 手机 → 电脑：`POST /m/api/e`

- 头：`content-type: application/json`，`origin` 必须同源（§9）；**sid 只从 body 信封读**（没有 `x-genzai-sid`）。
- 体：**一个信封 JSON**（§5）。
- 响应：`200` + **一个 s2c 信封**（同一个 `sid`，`dir:"s2c"`，`ctr` 由服务端队列分配）；
  错误时可以是明文错误体（`{ok:false, code, error, hint}`）——**但不得泄露内部路径/异常**；
  客户端遇到明文错误体直接按 code 处理。
- 请求超时 10s；慢连接（body 10s 内没收完）直接断开。

### 7.2 电脑 → 手机：`GET /m/api/stream?sid=<sid>&token=<streamToken>`

- `streamToken` 32B base64url，随机，绑定 `sid`+`deviceId`，会话销毁即失效。
- 响应 `text/event-stream`，header 带 `cache-control: no-store`、`x-accel-buffering: no`、`connection: keep-alive`。
- 事件：

```
event: ready
data: {"v":1,"sid":"...","serverTime":1700000000000}

event: e
id: <ctr>
data: {"v":1,"sid":"...","dir":"s2c","ctr":7,"ts":...,"ct":"..."}

event: hb
data: {"t":1700000000000}

event: revoked
data: {"v":1,"deviceId":"...","revokedAt":1700000000000,"ts":1700000000000,"sig":"<64B base64url>"}

event: expired
data: {"v":1,"code":"MOBILE_SESSION_EXPIRED","rekey":true}
```

- 心跳 25s；空闲 60s 无任何事件 → 服务端关连接（客户端显示「连接中」并重连/重握手）。
- 每设备最多 1 条 SSE；总连接 ≤32。
- **payload 全在密文里**：`event: e` 的明文只有信封壳；消息正文/思考/图片元数据都在 `ct` 里。
- `event: revoked` 的 `data` 是**签名通知**（字段/派生见 §3.5）；客户端只有验签通过且
  `deviceId` 匹配才清 IndexedDB，否则显示「无法确认撤销，稍后重试」并且**不清**。

### 7.3 会话与重连

- `sid` 存在内存，TTL = 换钥周期（15 分钟）或 2000 条消息，先到者触发。
- 手机断线重连：先试 `GET /m/api/stream`（同 sid/token，若未过期）；过期/未知 → 重新 hello。
- 服务端重启 → 内存会话全丢 → 手机收到 401 `MOBILE_SID_UNKNOWN` → 自动重新握手（设备 key 不变，不重配对）。

---

## 8. 会话内动作（明文 payload，全部走信封）

> 实际实现（R2–R11）：payload **顶层就是动作名**，没有 `{action:{...}}` 包装。接收端按
> `payload.action` 分发；未知动作 `MOBILE_ACTION_UNKNOWN`。动作名只允许下表：

| action | 方向 | 字段 | 作用 |
| --- | --- | --- | --- |
| `send` | c2s | `{text≤4000, clientId, imageId?}` | 走 `consoleChat.sendOwner(...)`；`imageId` 只能是 `uploads/` 里已上传的 16B id。P57-R13：默认先回 `{delivery:{mode:'buffered',count,flushAt}}`（静默窗 3s，每条重置窗口），窗口到由服务端合并成一轮再调 `sendOwner`；超 8 条/4000 字立即发 |
| `sync` | c2s | `{since?}` | 按 `console-log` 游标补发记录（离线补发）；未知游标回最近 200 条 |
| `status` | c2s | `{}` | 返回 `{character, characters:[…], groups:[…], main, room, devices, connection, lastMessageId, pacing, replyWindowMs}`（只读，不含路径/密钥/IP/明文 QQ 号）。P57-R4 新增 `connection:{mode:'off'\|'home'\|'remote', remote:{enabled,allowTailnet}}`；P57-R13 `pacing`；P59 `characters[]` 五字段与 `groups[]`；P65-R15 `connection.tailnetUrl`（可选，只在电脑登录 Tailscale 时给，公网地址不回），旧客户端忽略 |
| `ack` | c2s | `{lastMessageId}` | 内存已读游标（只影响 room，不写盘） |
| `control.status` | c2s | `{}` | 控制面只读快照（五个既有子系统/桥接/服务/定时器；只布尔/枚举/端口/时间） |
| `works.list` | c2s | `{}` | P57-R10 作品只读归一（画/视频/音乐）；返回 `{action:'works', items, counts, at}`，条目只给 opaque `id/thumbId/mediaId`，`mediaUrl/thumbUrl` 固定 `null`；P65-R12 每项加 `groups:[id]` / `hidden:bool`（主列表排除 hidden，旧客户端忽略） |
| `profile` | c2s | `{characterId}` | P59 资料页只读（`lib/mobile-chat.js#handleProfile`）：返回 `{action:'profile', character, profile:{displayName,signature,hasAvatar,avatarVersion,qqChannel?}, memory:{short,long,key}|null, works:[…≤3], lastMessageAt}`；取不到的字段给 `null`，不编 0 |
| `profile.detail` | c2s | `{characterId}` | P65-R13 角色页只读（`lib/mobile-chat.js#handleProfileDetail` + `src/mobile/character-detail.js`）：返回 `{action:'profile.detail', version:1, character, card, inner, skills, memory}`。白名单：六维 6 组（每字段 `label/value/injected`，secret 标 `injected:false`「不注入」）、规划/情绪/情感/心念、技巧 top20、短时/长时/关键记忆 + 三类计数；单值 ≤160 字、每组 ≤20 项、卡 ≤8KB、整体 ≤64KB，不含路径/目录/token；未知角色 `MOBILE_STATE_CONFLICT`，旧宿主回 `MOBILE_ACTION_UNKNOWN` |
| `group.list` | c2s | `{}` | P59 群列表：每房 `{id,name,members,memberCount,settings?,lastMessage,unread}`；无群回空数组（不报错） |
| `group.status` | c2s | `{roomId?}` | P59 群/房间状态（成员、设置、在线/暂离、最近错误）；不带 `roomId` 回全部房间摘要 |
| `group.sync` | c2s | `{roomId, since?, limit?}` | P59 群消息增量（默认最近 200 条，`limit` 上限 200）；返回 `{action:'group', roomId, records, lastMessageId, count}` |
| `group.send` | c2s | `{roomId, text≤4000, clientId, image?:{uploadId}, file?:{uploadId,name}, replyTo?}` | P59 主人发群消息：`clientId` 幂等（10 分钟）；成功回 `{action:'result', clientId, ok, record}`；被拒按 §12.1 的 `GROUP_*` 原样回。P65-R9 起可带图片/文件（只认 `uploads/` 的 opaque id，mime/bytes 以磁盘为准，路径不进消息/响应）。P74-S6 R18：`replyTo` 引用某条群消息（引用某角色的话=引用 ta，逐群策略即时叫醒该角色） |
| `group.create` | c2s | `{name, members:[characterId]}` | P65-R5 手机建群：至少 1 个名册角色、群名 1–30、成员 ≤上限；成功 `{action:'group.result', room}`；房间数/人数到顶 `GROUP_LIMIT` |
| `group.rename` | c2s | `{roomId, name}` | P65-R10 改群名（1–30 字；超长 `GROUP_ROOM_INVALID`；审计只记动作/对象 id） |
| `group.settings` | c2s | `{roomId, settings}` | P65-R10 群管理（每分钟/每小时/冷却/互聊），只认 `GROUP_SETTING_RANGES` 白名单键 |
| `group.members` | c2s | `{roomId, add?, remove?}` | P65-R10 成员增删（只认名册 id、≤上限；没变化 `GROUP_SETTINGS`） |
| `group.alias` / `group.remark` | c2s | `{roomId, value}` | P65-R10 我在本群昵称（≤20）/ 群备注（≤30），存 room 顶层字段 |
| `group.topic` | c2s | `{roomId, text}` | P65-R10 群公告=当前话题（≤80，设/清），写 `room.topic` + `topicCache` |
| `group.search` | c2s | `{roomId, keyword}` | P65-R10 群消息关键字搜索：只读最近 256KB、最多 50 条；只回 `{id,at,role,name,text}`（脱敏，无路径） |
| `group.clear` / `group.remove` | c2s | `{roomId, confirm:true}` | P65-R10 清空记录 / 解散：必须 `confirm:true`（否则 `GROUP_CONFIRM_REQUIRED`）；清/删前备份；手机群设置页还要再点一次（解散要输群名） |
| `group.avatar` | c2s | `{roomId, image:'data:image/(png\|jpeg\|webp);base64,…'}` | P65-R18-fix7 群头像：手机选图压到 512px；后端再验类型/魔数/≤1MB；只写 `groups/<roomId>/avatar.<ext>` + `avatarVersion`（sha256 前 16 位），审计 `room-avatar` |
| `group.avatar-remove` | c2s | `{roomId}` | P65-R18-fix7 移除群头像（只删固定文件 + 清版本号） |
| `group.policy-list` | c2s | `{roomId}` | **P74-S6 R17** 主人查看本群每个成员角色的逐群策略（`{members:[{characterId,key,configured,policy}]}`；策略真源 `<角色>/subsystems/chat-policies.json`；只回模式/称呼/暗号/在线批处理/主动开关等，无 token/路径） |
| `group.policy-get` | c2s | `{roomId, characterId}` | **P74-S6 R17** 读单个成员的群策略（`{configured, policy}`；未配置回 `configured:false`，运行时按默认 called + @/引用） |
| `group.policy-set` | c2s | `{roomId, characterId, policy\|patch}` | **P74-S6 R17** 主人写/局部更新单个成员的群策略（严格校验 `POLICY_*` code/errors；`mode:'called'|'online'`、`aliases/codewords[]`、`online:{windowMs,afterMessages,cooldownMs,dailyMax}`、`proactive:{enabled,windows,dailyMax,cooldownMs}`；写前备份、原子写；角色 token 不可达，只能主人配对设备加密通道；S8 群设置页入口） |
| `works.groups` | c2s | `{op:'list'\|'create'\|'rename'\|'remove', ...}` | P65-R12 作品分组增删改（分组名 ≤20、总数 ≤50、同名 `WORKS_GROUP_DUPLICATE`）；只写 `data/mobile/works.json` |
| `works.assign` | c2s | `{workId, groups:[groupId]}` | P65-R12 作品放进/移出分组（每件 ≤20 组；未知分组 `WORKS_GROUP_NOT_FOUND`） |
| `works.hide` / `works.restore` | c2s | `{workId}` | P65-R12 收进回收站 / 还原（只改 `hidden` 元数据，电脑文件不动） |
| `works.restore-all` | c2s | `{}` | P65-R12 全部还原，回 `{restored}` |
| `works.clear` | c2s | `{confirm:true}` | P65-R12 清空回收站（只清收起名单；`WORKS_CONFIRM_REQUIRED`） |
| `works.trash` | c2s | `{}` | P65-R12 回收站列表（`{items,count}`，只有 id/标题/类型/时间，无路径） |
| `pet.status` | c2s | `{since?:rev}` | **P71-S10** 只读「同一个 ta」快照/增量：形态（pro/flash/whale）、`activity`（当前动作/表情/链/飞行）、心情摘要、在线/上报新鲜度、电脑任务摘要、素材包版本、可用命令/冷却。`since===rev` 回 `unchanged:true` 小包；否则回整包（形状见 §8.1）。不广播、不审计轮询；不含标题/正文/路径/token |
| `pet.assets` | c2s | `{}` | **P71-S10** 手机桌宠素材包公开清单（`genzai-pet-assets`：版本/限额/许可/三形态映射/条目 id+sha256+bytes；**无 file/绝对路径**）。缺包 `PET_ASSETS_MISSING`；坏包 `PET_ASSETS_CORRUPT`。见 §8.1/§11.2 |
| `pet.action` | c2s | `{motion≤40, seconds?, clientId?}` | **P71-S10** 手机让桌宠做动作（经 `homePet({action:'pose',source:'mobile'})`，动作链用 `chain:<id>`）：同宿主闸门/冷却/安静/离线校验；成功回 `pet.result`，失败宿主 `PET_*` 原样回。`clientId` 120 秒幂等 |
| `pet.expression` | c2s | `{expression≤40, seconds?, clientId?}` | **P71-S10** 手机让桌宠做表情（经 `homePet({action:'expression',source:'mobile'})`）：未知/当前皮肤不支持回 `PET_EXPRESSION`/`PET_EXPRESSION_UNSUPPORTED`；成功回 `pet.result`（带 `expression`/`fx`/`degraded`） |
| `pet.task` | c2s | `{text≤600, clientId?}` | **P71-S10** 手机派电脑任务：补 `电脑任务：` 前缀 → 现有 `dispatchComputerTask({source:'mobile'})` → 租约/任务服务（无租约 `PET_COMPUTER_NO_LEASE` + hint，不写收件箱）→ `console-inbox` + `deliverConsole` → 主循环；回 `pet.task`（任务摘要/回执，无任务正文）。`clientId` 120 秒幂等 |
| `subsystems.apply` | c2s | `{switches, confirm}` | 五个既有子系统开关；`switches` 只允许 `main/qq/bili/work/paint` 布尔；关主循环必须 `confirm:"STOP_MAIN"`，其它 soft 动作用 `true`/`"CONFIRM"` |
| `bridge.start` | c2s | `{}` | 启动 QQ 桥接（无确认；已在跑返回 noop） |
| `bridge.stop` | c2s | `{confirm:"STOP_BRIDGE"}` | 停桥接（强确认） |
| `bridge.restart` | c2s | `{confirm:"RESTART_BRIDGE"}` | 重启桥接（强确认） |
| `record` | s2c | `{record}` | 新记录扇出（console-log 形状 + `source/deviceId/image`）；P59 起这是**唯一**的主人/ta 的记录广播事件（`sendOwner` 单一出口，手机按 id 去重） |
| `group-record` | s2c | `{roomId, record}` | P59 群消息扇出；`record` 10 字段白名单（见 §0-17）；手机按 id 去重，别的群只更新未读/最后一句 |
| `pacing` | s2c | `{phase:'flushed'\|'failed', count, clientIds, recordId?, delivery?, code?, error?, hint?}` | P57-R13：一轮（含单条）已发出/没发出去；不含正文/图片/路径 |
| `result` | s2c | `{clientId, ok, delivery?, message?, batch?}` | 对 `send` 的回执（P57-R13 增加 `batch:{count,clientIds}` 与 buffered 回执） |
| `status` | s2c | `{...}` | 对 `status` 的响应 |
| `ack` | s2c | `{lastMessageId}` | 对 `ack` 的响应 |
| `control` | s2c | `{...}` | 对 `control.status`/`subsystems.apply`/`bridge.*` 的响应 |
| `works` | s2c | `{items, counts, at}` | 对 `works.list` 的响应（不含绝对路径；P65 每项多 `groups/hidden`） |
| `works.groups` / `works.result` / `works.trash` | s2c | `{action:'works.groups', groups, count}` / `{action:'works.result', ...}` / `{action:'works.trash', items, count}` | P65-R12 作品分组/收起回执（无路径） |
| `profile` | s2c | `{character, profile, memory, works, lastMessageAt}` | 对 `profile` 的响应（`memory` 取不到为 `null`，不是 0） |
| `profile.detail` | s2c | `{action:'profile.detail', version:1, character, card, inner, skills, memory}` | P65-R13 对 `profile.detail` 的响应（白名单整形，无路径/注入文本） |
| `pet.status` | s2c | `{action:'pet.status', schema:1, rev, ...}` 或 `{action:'pet.status', schema:1, rev, unchanged:true, serverTime, reportAgeMs, minPollMs}` | **P71-S10** 对 `pet.status` 的快照/增量响应（字段白名单见 §8.1；动作/表情在 `activity`，不在 `action`） |
| `pet.assets` | s2c | `{action:'pet.assets', schema, id, version, generatedAt, minClientVersion, protocol, count, totalBytes, limits, licenses, forms, entries}` | **P71-S10** 素材包公开清单（无 `file`/绝对路径；条目含 `id/form/kind/mime/bytes/sha256/label?/action?/role?/loop?/oneShot?`） |
| `pet.result` | s2c | `{action:'pet.result', kind:'action'\|'expression', ok:true, motion?\|expression?, expression?, fx?, backend?, mode?, degraded, remaining?, at, duplicate?}` | **P71-S10** 对 `pet.action`/`pet.expression` 的成功回执（`duplicate:true` = 同 `clientId` 幂等命中；不回内部 directive） |
| `pet.task` | s2c | `{action:'pet.task', ok:true, kind:'computer-task', taskId, duplicate, task, delivery, receipt, clientId?, at}` | **P71-S10** 对 `pet.task` 的成功回执（`task` 白名单/摘要脱敏，`delivery:{mode,deferred,mainOff}`，`receipt` 为手机口径文案；无任务正文） |
| `group` | s2c | `{rooms?, roomId?, records?, lastMessageId?, count?}` | 对 `group.list/status/sync` 的响应；不含路径/令牌 |
| `group.result` / `group.search` | s2c | `{action:'group.result', room?/roomId?/cleared?/removed?}` / `{action:'group.search', roomId, keyword, messages, count}` | P65-R10 群设置动作回执 / 搜索结果（脱敏） |
| `sync` | s2c | `{since, records, lastMessageId, count}` | 对 `sync` 的响应 |
| `error` | s2c | `{code, error, hint}` | 动作失败（仍然是 s2c 加密信封） |

- **上传/下载不是 `action`**：上传走 `POST /m/api/upload` 的原始密文头；下载走
  `POST /m/api/download`，其信封 payload 是 `{action:'download', id}`（聊天图片）或
  `{action:'download', worksId}`（作品媒体）；`/m/api/e` 里出现 `action:'download'` 会被拒绝并提示走 `/m/api/download`。
- `clientId` = 手机生成的 16B base64url，用于**幂等**：服务端按 `(deviceId, clientId)` 去重，
  重复 `send` 不重复写 console-log / 不重复投递；重复时回同一个 `result`。
- `record` 里带 `id`（console-log 记录 id）；手机按 `id` 去重，按 `since` 补洞。
- **来源/设备/正文注入无效**：`source` 固定 `'mobile'`，`deviceId` 取自会话，`role` 由服务端决定；
  payload 里伪造这些字段会被忽略。

### 8.1 P71-S10 手机 ↔ 桌宠（`pet.*`）口径

> 目的：手机「ta 的房间」里看到**同一个 ta**（同一角色/同一份记忆/同一状态），能发动作/表情/任务；
> 不新建对话/记忆/AI 额度、不新开端口/路由/鉴权。实现：`lib/mobile-pet.js`（动作桥）、`lib/mobile-pet-assets.js`（素材读取器）、
> `src/mobile/pet-sync.js`（快照纯逻辑）、`src/mobile/pet-assets.js`（素材契约）、`scripts/build-mobile-pet-assets.mjs`（构建）、
> `mobile/pet-sync.js`（S11 用客户端 helper；旧 `app.js` 不加载）。

**`pet.status` 快照（`schema:1`）**——字段全部白名单；带 `?` 的字段可缺省：

| 字段 | 说明 |
| --- | --- |
| `schema` | 1（快照结构版本） |
| `rev` | 内容指纹 `r-<16 hex>`；请求带 `since=rev` 且相同 → 只回 `unchanged:true` 小包 |
| `online` | 桌宠进程是否在跑（`pet-runtime.status().running`） |
| `responsive` | 在线且桌宠 60 秒内上报过（`pet-api.menuReport()`） |
| `character` | `{id, name}` 当前运行角色（手机名册里已有；不含目录） |
| `form` / `bodyForm` | `pro`/`flash`/`whale`（桌宠上报；>2 分钟没上报不算现状）；`bodyForm` 为 `pro`/`flash` |
| `formFlashAvailable` / `formFlashReason` | flash 当前可用/原因 token（桌宠上报） |
| `state` | `{phase, mood, quiet, allowed, lastEvent?}` 来自 `pet-brain` 现有状态（不是新状态机） |
| `activity` | `{motion, expression, chain, chainActive, flying, visible}` 桌宠上报的当前动作/表情/链/飞行/可见（**不能叫 `action`**） |
| `inner` | `{available, mood, expression, talkBias, approach, labels, planDueSoon}` 现有 inner-state 的只读摘要（`lib/pet-inner.js`；不含 4 情绪/8 情感原值/原文） |
| `life` | `{phase, away, lastAction, lastEvent}` 自主生活/离开状态摘要（只名字/布尔） |
| `curiosity` | `{phase}` 看窗口好奇状态（只名字） |
| `computer` | `{leaseActive, task}`：租约是否有效 + 当前/最近任务 `{id, source, state, active, step, totalSteps, summary, code, reason, startedAt, endedAt, updatedAt}`；`summary` 是主循环给气泡的 ≤120 字状态，**下发前擦路径/URL**；不含任务正文/`remainingMs` |
| `assets` | `{available, id?, version?, count?, totalBytes?, forms?, code?}` 素材包摘要（无条目/无路径） |
| `commands` | `{actions:[…], expressions:[…]}` 宿主当前可用的动作/表情白名单（`pose` 全集含 `chain:<id>`；`expression` 全集） |
| `cooldowns` | `{poseUntil, expressionUntil, moveUntil}` 毫秒截止时间戳（稳定，不用每秒变的剩余毫秒） |
| `mutedUntil` | 安静截止（毫秒时间戳） |
| `rate` | `{used, perHour}` 说话额度只读（姿势/表情不占此额度） |
| `minPollMs` | 5000（建议轮询下限；房间不可见/离线不轮询） |
| `serverTime` / `reportAgeMs` | 服务端毫秒时间 / 距上次桌宠上报的毫秒（0/`null` 表示没上报）；**不参与 `rev`** |

- 响应：`{action:'pet.status', schema:1, rev, ...快照}`；`since` 命中时
  `{action:'pet.status', schema:1, rev, unchanged:true, serverTime, reportAgeMs, minPollMs}`（没有快照字段）。
- 不输出：桌面窗口标题/内容、聊天正文、电脑任务请求正文、角色/记忆原文、文件路径、设备 token/密钥、情绪/情感数值。
- 服务端**不审计** `pet.status` 轮询（约 5 秒一次的只读请求）；命令成功/失败、素材清单/下载才记事件。

**`pet.assets` 公开清单**：`{action:'pet.assets', schema, id:'genzai-pet-assets', version:'pet-v1-<12hex>', generatedAt,
minClientVersion:'1.28.0', protocol:1, count, totalBytes, limits:{maxFileBytes,maxTotalBytes}, licenses:{pro,flash,whale},
forms:{pro|flash|whale}, entries:[…]}`。

- `forms.pro`/`forms.flash`：`{label, render:'frames', note, default, preview?, size:{width,height,fps,frames,windowWidth,
  windowHeight,modelHeight,feetOffset}, actions:{语义动作→条目 id}, expressions:{语义表情→条目 id}, expressionFx:{夸张表情→fx 名}}`；
  `forms.whale`：`{label, render:'sprites', default, preview, blink, meta, size:{width,height}, anim:{tail,breath,strips,blink},
  actions:{idle}, expressions:{}}`。动作/表情映射缺素材时回落 `default`（不假装支持）；夸张 8 表情在手机端用
  「基础表情帧 + `expressionFx` 特效名」（与 flash 桌面皮肤同思路；pro 手机版不是 Live2D 实时层）。
- `entries[]`：`{id, form, kind:'video'|'image'|'json', mime, bytes, sha256, label?, action?, role?('preview'|'sprite'|'blink'|'meta'),
  loop?, oneShot?}`；**没有 `file`/绝对路径/内部来源**。条目 id 形如 `flash-idle`、`pro-expr-smile`、`whale-base`。
- 限额：单文件 ≤2MB、整包 ≤13MB、条目 ≤64；`version` 由 entries 的 `id+sha256` 派生（内容变版本必变；与构建时间无关）。
- 失败：没生成 `PET_ASSETS_MISSING`；manifest/文件校验失败 `PET_ASSETS_CORRUPT`；条目不存在 `PET_ASSET_NOT_FOUND`；
  下载时文件缺 `PET_ASSET_MISSING`、字节/sha 不符 `PET_ASSET_CORRUPT`。
- 下载：`POST /m/api/download` + 信封 `{action:'download', petAsset:'<条目 id>'}`（见 §11.2）。手机端下载后必须用
  `bytes+sha256` 校验（`mobile/pet-sync.js#verifyPetAsset`），不通过不播放/不缓存。
- 素材内容和离线约定见 [MOBILE-PET-OFFLINE](MOBILE-PET-OFFLINE.md)；构建脚本 `scripts/build-mobile-pet-assets.mjs`
  （运行时输出 `<数据根>/mobile/pet-assets/`，不进 git；`--check` 只校验）。

**`pet.action` / `pet.expression`**：

| 项 | 规则 |
| --- | --- |
| 入参 | `pet.action {motion, seconds?, clientId?}` / `pet.expression {expression, seconds?, clientId?}`；`motion/expression` ≤40 字符，`seconds` 1–15（宿主夹紧），`clientId` 匹配 `[A-Za-z0-9_-]{1,64}` |
| 服务端 | `brain.homePet({action:'pose'|'expression', source:'mobile', …})`：同安静/专注/全屏/工作/画画/忙/离线闸门、冷却、表情支持校验；不新建指令通道/不绕过 |
| 成功回执 | `{action:'pet.result', kind, ok:true, motion|expression, expression?, fx?, backend?, mode?, degraded, remaining?, at}`；不含内部 `directive`；`duplicate:true` 只在幂等命中时出现 |
| 失败 | 现有 `error` 信封 `{code,error,hint}`；code 为宿主 `PET_*`（如 `PET_OFFLINE`、`PET_ACTION_COOLDOWN`、`PET_BUSY`、`PET_QUIET`、`PET_FOCUS`、`PET_FULLSCREEN`、`PET_WORKING`、`PET_RATE_LIMIT`、`PET_MOTION`、`PET_EXPRESSION`、`PET_EXPRESSION_UNSUPPORTED`），`error/hint` 为宿主短句（不含路径/token） |
| 幂等 | 同设备 + 同 `clientId` + 同 kind：120 秒内存窗口内只回第一次成功结果（`duplicate:true`，不重复 enqueue）；不同设备不互吞；失败不缓存（可重试）；不带 `clientId` 不去重（宿主冷却仍生效） |
| 限流 | 网关既有 `/m/api/e` 每设备 `messagePerMin`（默认 30/分钟）；宿主 pose/expression 5 秒冷却；不占说话额度（12 次/小时） |
| 权限 | 只接受已配对设备的开放会话（既有握手/信封）；`pet.action/expression/task` 要求 `session.deviceId` |

**`pet.task`**：

| 项 | 规则 |
| --- | --- |
| 入参 | `{text≤600, clientId?}`；空 `PET_COMPUTER_TASK_EMPTY`、超长 `PET_COMPUTER_TASK_TOO_LONG` |
| 入口 | 手机「派任务」是显式入口：若 `parseComputerTaskCommand(text)` 不是任务（没写前缀/不是保守自然语言），服务端补 `电脑任务：` 前缀；已是任务句则原样；随后 `brain.dispatchComputerTask({text, source:'mobile', clientId})`（与桌宠气泡同一函数/通道） |
| 门禁 | 现有电脑租约/任务服务：无租约 `PET_COMPUTER_NO_LEASE` + hint「点桌宠菜单第 9 个『电脑权限』」且**不写收件箱/不执行**；进行中 `PET_COMPUTER_TASK_BUSY`、暂停 `PET_COMPUTER_TASK_PAUSED`、投递失败 `PET_COMPUTER_TASK_DELIVERY` 等宿主码原样回 |
| 投递 | 现有 `<角色>/subsystems/console-inbox.json`（`【电脑任务】` 块，来源标「手机」）+ `supervisor.deliverConsole`；不调模型、不新建对话/额度/记忆 |
| 成功回执 | `{action:'pet.task', ok:true, kind:'computer-task', taskId, duplicate, task:{id,source,state,active,step,totalSteps,summary,code,reason,startedAt,endedAt,updatedAt}, delivery:{mode,deferred,mainOff}, receipt, clientId?, at}`；`receipt` 是手机口径短句（不照搬桌面「右键急停」）；不含任务请求正文 |
| 幂等/去重 | 同设备同 `clientId` 120 秒（成功才缓存）；同文本 15 秒去重由任务服务负责（`duplicate:true` 不重复投递） |
| 普通聊天 | 仍用既有 `send`（`consoleChat.sendOwner` → 同一主循环/角色/记忆）；`send` 里任务句由 S9 主循环提示词识别，不经过 `pet.task` |

**降级与旧版本**：

- 桌宠没跑 → `pet.status.online:false`；`pet.action/expression` 回 `PET_OFFLINE`（宿主现有 hint）；`pet.task` 仍可经主循环排队
  （任务记录/收件箱在，进度等桌宠回来再显示）。
- 旧宿主（无 `pet.*` 桥）→ 新动作回 `MOBILE_ACTION_UNKNOWN`（错误信封）；旧 `pet.assets` 同理；新客户端按
  「电脑端版本旧」提示。旧客户端不发送 `pet.*`、也忽略未知 s2c action（`app.js` 默认分支）。
- 缺素材包/坏素材包 → `PET_ASSETS_MISSING`/`PET_ASSETS_CORRUPT`；动作/表情在当前形态没有对应素材 → 手机 helper 回落到该形态 `default`（S11 显示静态/离线态，不假装支持）。
- `src/mobile/pet-assets.js`、`src/mobile/pet-sync.js` 是 **Node-only**（不进 `/m/shared/`）；浏览器端 helper 是
  `mobile/pet-sync.js`（独立模块，S11 才接入 `app.js`；S10 不实现房间 UI/动画）。

---

## 9. HTTP 层（所有 `/m/*` 请求）

| 项 | 规则 |
| --- | --- |
| 对端 | 只接受私网（RFC1918：10/8、172.16/12、192.168/16；链路本地 169.254/16、fe80::/10；回环）。公网 → 403 `MOBILE_NOT_PRIVATE_PEER` |
| Host | 不看 Host 白名单（手机用 LAN IP，无法固定）；靠一次性 secret / 签名 / token 认证 |
| 方法 | 未定义方法 → 405；`OPTIONS` 一律 403（不返回 CORS 头） |
| CORS | 不返回任何 `Access-Control-Allow-*`；写请求校验 `Origin` 同源（无 Origin 的非浏览器客户端仍需信封/签名） |
| 头 | `CSP default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`；`X-Content-Type-Options: nosniff`；`Referrer-Policy: no-referrer`。**缓存**：接口/SSE/更新端点 `Cache-Control: no-store`；`/m/**` 静态资源（js/css/shared）`Cache-Control: private, no-cache` + 弱 `ETag: W/"<size>-<mtimeMs>"`，`/m/vendor/**` 允许 `private, max-age=3600`（不随业务改）；文本资源支持 `Accept-Encoding: gzip`（`Vary: accept-encoding`，约 1/4 体积），`If-None-Match` 命中回 **304**（无 body，仍带同一 ETag 与 no-cache）；`/m/` 与 `/m/index.html` 仍 **no-store**（每请求 16B nonce 替换内联 import map 的 `__CSP_NONCE__`，该响应下发 `script-src 'self' 'nonce-…'`；外部 JS/CSS 仍走 `'self'`）。 |
| 体量 | JSON ≤1MB；上传密文 ≤24MB+64KB（明文硬顶 24MB + 64KB 余量）；超限 413 `MOBILE_BODY_TOO_LARGE`；作品媒体 ≤32MB |
| 超时 | 普通请求 10 秒；`/m/api/upload` 60 秒；SSE 空闲 60 秒 |
| 超时 | 请求 10s；SSE 空闲 60s |
| 限流 | 配对 5/min/IP、20/h/IP；`pair/status` **60/min/IP**（R11）；握手 30/min/IP；`/m/api/e` 按设备 `messagePerMin`（默认 30/min）；写 10/min/设备；未知/过期会话 60/min/IP；SSE 1/设备、总 32 |
| 静态 | `/m/` 只出 `plugins/.../mobile/` 下的白名单扩展名；`/m/shared/` 只出 `src/mobile/{crypto,protocol,pairing,cache-crypto}.js`（P59 加第四个）；`GET/HEAD /m/avatar.png` 只出 `assets/deepseek娘.png`，`GET/HEAD /m/avatar/<characterId>` 只出该角色目录里的 `avatar.{png,jpg,webp}`，`GET/HEAD /m/group-avatar/<roomId>` 只出该群目录里的 `avatar.{png,jpg,webp}`（都未配对可看、只认已知 id、无目录列举、无路径；头像 `private, max-age=300` + ETag）；静态脚本仍 no-cache |
| 错误体 | `{ok:false, code, error, hint}`，中文短句，不含路径/堆栈/密钥 |

---

## 10. 换钥与过期

- 触发（先到者）：**15 分钟** 或 **2000 条消息**（每方向计数取大）或服务端主动（配置变更/踢设备）。
- 服务端行为：发 `event: expired {code:'MOBILE_SESSION_EXPIRED', rekey:true}` → 关 SSE →
  作废 `sid`/`streamToken`/窗口状态 → 审计 `{action:'mobile-rekey'}`。
- 手机行为：收到 `expired` → 清本地会话状态（**不清消息缓存、不清设备 key**）→ 重新 hello/finish
  → 用 `sync {since}` 补洞。重连期间 UI 显示「连接中」，不丢已发消息（`clientId` 幂等）。
- 不做"静默复用旧 sid"：过期即失效，避免计数器状态漂移。

---

## 11. 上传 / 下载（图片与文件）

### 11.1 手机 → 电脑：`POST /m/api/upload`

- 头：`content-type: application/octet-stream`；`x-genzai-sid`；`x-genzai-ctr`（本方向下一个 ctr）；
  `x-genzai-ts`；`x-genzai-mime`（`image/jpeg|png|webp|gif`）；`x-genzai-image-id`（16B base64url）；
  `x-genzai-bytes`（明文长度）。
- 体：原始 XChaCha20-Poly1305 密文（**不是** JSON 信封），`<= 24MB+64KB`（明文硬顶 24MB + 64KB 余量）。
- AAD = `UTF8("genzai-mobile/v1 upload\n" + v + "\n" + sid + "\n" + ctr + "\n" + ts + "\n" + mime + "\n" + bytes)`；
  nonce 派生同 §5.2（dir=`c2s`）。
- 服务端：限流 → 解密 → 校验 `bytes` 与实际明文长度一致 → **magic bytes**（jpg `FFD8FF`、png `89504E47`、
  webp `RIFF....WEBP`、gif `GIF87a/GIF89a`）→ 明文 ≤ `mobile.imageMaxBytes`（默认 20MB、硬顶 24MB）→ 生成随机文件名
  `<imageId>.<ext>` → 写入 `data/mobile/uploads/<YYYY-MM-DD>/`（原子写 tmp→rename，0600，目录守门 + realpath 校验）
  → 返回 s2c 信封 `{ok:true, image:{id,mime,bytes,width?,height?}}`（宽高可选，读不出就不给）。
- 失败：`MOBILE_UPLOAD_TYPE`（415）、`MOBILE_UPLOAD_TOO_LARGE`（413）、`MOBILE_UPLOAD_MAGIC`（415）、
  `MOBILE_DECRYPT_FAILED`（400，断开会话）、`MOBILE_PATH_DENIED`（403）。

#### 11.1.1 文件上传（P65-R8：`?kind=file`）

- 同一个端点、同一把会话密钥/计数器；查询串 `?kind=file` 才走文件分支（**不带 kind 的图片上传逐字不变**）。
- 头：`x-genzai-file-ext`（扩展名，参与白名单判定）；其余与图片上传相同（AAD 的 mime 位放真实 mime）。
- 白名单 16 类：`pdf/txt/md/zip/docx/xlsx/pptx/jpg/png/webp/gif/mp4/webm/mp3/wav/m4a`；真实魔数
  （`%PDF-`、`PK\x03\x04`、图片头、`ID3`/MPEG 帧、`RIFF…WAVE`、`ftyp`、EBML；txt/md 首 512B 有 NUL 即拒）；
  明文 ≤20MB；随机 id 文件名 → `data/mobile/uploads/<YYYY-MM-DD>/files/<random>.<ext>`（realpath + 拒绝符号链接）。
- 响应只有 `{ok:true, file:{id,mime,bytes}}`；成功/失败都写 `upload-file` 审计（动作/结果/错误码/大小/类型/设备 id，
  不记文件名/路径）；受每设备 10 次/分钟写限流。
- 手机 `send` / `group.send` 只带 `file:{uploadId,name,mime,bytes}`；宿主按 uploads 磁盘解析真实 mime/bytes，
  **路径只在投递正文里**（主循环要能打开），手机侧记录/响应/SSE 永远没有路径。

### 11.2 电脑 → 手机：`POST /m/api/download`

- 请求走普通信封：`{action:'download', id}`（聊天图片）或 `{action:'download', worksId}`（P57-R10 作品媒体）；
  聊天图片校验 `id` 只在 `uploads/`（主人刚发的原图回显）或 `outbox/`（ta 发的图）内；
  作品媒体只按服务端 `works.list` 生成的 opaque id 解析，校验 realpath 在允许根内、扩展名白名单、≤32MB。
- 响应：`200` `content-type: application/octet-stream`，头带
  `x-genzai-sid`、`x-genzai-ctr`、`x-genzai-ts`、`x-genzai-mime`、`x-genzai-bytes`、`x-genzai-image-id`；
  体为原始密文（AAD 同上但 label 用 `download`）。
- 不存在/越界：404 `MOBILE_DOWNLOAD_NOT_FOUND` / 404 `MOBILE_WORKS_NOT_FOUND` / 403 `MOBILE_PATH_DENIED`
  （不区分"文件不存在"与"不在白名单"，避免探测）。
- **大图不塞 JSON/SSE**：SSE 只推 `{image:{id,mime,bytes}}` 元数据，客户端拿到后再 `/m/api/download`。
- **P71-S10 手机桌宠素材**：同一端点/同一把会话密钥/计数器；payload 为 `{action:'download', petAsset:'<条目 id>'}`。
  只认服务端 `<数据根>/mobile/pet-assets/manifest.json` 里的条目 id（`^[a-z][a-z0-9-]{0,47}$`；**不接受路径**、
  不接受客户端 manifest），读取器每次重验文件 size+sha256；mime 只允许 `video/webm`/`image/png`/`application/json`
  （`x-genzai-mime`），`x-genzai-image-id` = 素材 id。失败：`PET_ASSETS_MISSING`（没生成）、`PET_ASSETS_CORRUPT`
  （manifest/文件坏）、`PET_ASSET_NOT_FOUND`（未知 id/非法 id）、`PET_ASSET_MISSING`（文件不在）、`PET_ASSET_CORRUPT`
  （size/sha 不符）；都是 `{ok:false, code, error, hint}`，不含路径。审计 `pet-asset-download` 只记
  `{asset, bytes}`（+设备 id/时间）；成功回包与图片同格式（原始密文 + 上述头）。

### 11.3 进主循环的三条路径（与 baseline §5 对齐）

| 路径 | 服务端怎么做 |
| --- | --- |
| wait | 收件箱条目带 `image:{path,mime,bytes}`（**只存路径**）→ 桥接 wait 把 `image` 元数据放进 `event:'console'` → `home_subsystem` 工具**读文件**、再校验大小/魔数，追加 `{type:'image', mimeType, data:base64}` 内容块 |
| steer/queue | `deliverConsole(content,{parts})` → `sessions.prompt` 接受 parts 数组 → 内容块直接进当前/下一回合 |
| ta → 手机 | `home_mobile_send`（只给 `main`，工具代际 7）→ 只发命令产物 → 四道锁（类型/大小/路径/敏感名）→ 在线设备加密推送；离线进 `outbox/`（7 天） |

#### 11.3.1 `home_mobile_send` 协议口径

- 动作：`list`（看清单编号）/ `send`（`item` = 编号或条目 id + `note` ≤200 字）/ `recent` / `status`。
- **没有路径参数**：模型只能给清单编号/条目 id；真实文件路径由宿主 `owner-delivery-store` 解析，
  再复制进 `<数据根>/mobile/outbox/<imageId>/<imageId>.<ext>`。
- 只支持 jpg/png/webp/gif；类型/大小/敏感路径/真实文件+魔数四道锁；音频/视频/文档当前版本不发手机。
- 在线设备走 SSE `event: e` 的 `record`（只带图片元数据 `{id,mime,bytes}`），离线下次 `sync` 补；
  图片本体走 `POST /m/api/download`，不塞 JSON/SSE。
- 工具只对 `main` 注册；QQ/B站/画画/工作/开发 profile 既看不到 schema，执行期也会被拒。

---

## 12. 错误码总表

| code | HTTP | 何时 | 客户端动作 | 断开？ | 审计 |
| --- | --- | --- | --- | --- | --- |
| `MOBILE_VERSION` | 400 | `v!==1` | 刷新页面 | 否 | 是 |
| `MOBILE_NOT_PRIVATE_PEER` | 403 | 公网对端 | 提示换 Wi-Fi | 否 | 是 |
| `MOBILE_ORIGIN` | 403 | Origin 跨站 | 刷新/重新打开 | 否 | 是 |
| `MOBILE_METHOD` | 405 | 方法不支持 | — | 否 | 否 |
| `MOBILE_BODY_TOO_LARGE` | 413 | 体量超限 | 压缩/换小图 | 否 | 是 |
| `MOBILE_RATE_LIMITED` | 429 | 限流 | 按 `retryAfterMs` 等 | 否 | 是（节流） |
| `MOBILE_LOCKED` | 429 | 连续失败锁定 | 等 10 分钟 | 否 | 是 |
| `MOBILE_PAIR_NOT_FOUND` | 404 | 配对码不存在 | 重新生成 | 否 | 是 |
| `MOBILE_PAIR_EXPIRED` | 410 | 配对码过期 | 重新生成 | 否 | 是 |
| `MOBILE_PAIR_USED` | 409 | 已用 | 重新生成 | 否 | 是 |
| `MOBILE_PAIR_SECRET` | 401 | secret 不匹配 | 重扫 | 否 | 是 |
| `MOBILE_PAIR_PENDING` | 409 | pending 设备尝试握手 | 去电脑点确认 | 否 | 是 |
| `MOBILE_PAIR_TOKEN` | 401 | `pendingToken` 不匹配 | 重新扫码配对 | 否 | 是 |
| `MOBILE_PAIR_CANCELLED` | 410 | 主人取消/删除了 pending | 重新生成码 | 否 | 是 |
| `MOBILE_PAIR_PENDING_FULL` | 429 | 同时 pending >3 | 等一会儿再试 | 否 | 是 |
| `MOBILE_DEVICE_NAME` | 400 | 名称非法 | 改名 | 否 | 是 |
| `MOBILE_MAX_DEVICES` | 409 | 设备已满 | 电脑端踢一台 | 否 | 是 |
| `MOBILE_DEVICE_UNKNOWN` | 401 | 未配对/设备不存在 | 重新配对 | 否 | 是 |
| `MOBILE_DEVICE_REVOKED` | 401 | 已撤销（带签名 `notice`） | 验签通过才清本地、停在「已被移出」 | 是 | 是 |
| `MOBILE_REVOKE_UNVERIFIED` | —（客户端） | 401/事件没有有效签名 notice | **不清**，提示稍后重试 | — | 手机本地 |
| `MOBILE_CLOCK_SKEW` | 400 | ts 偏差 >120s | 对时/重试 | 否 | 是 |
| `MOBILE_HANDSHAKE_EXPIRED` | 410 | 暂存不存在/过期/已用 | 重新 hello | 否 | 是 |
| `MOBILE_BAD_CLIENT_SIG` | 401 | 设备签名无效 | 重新配对 | 否 | 是 |
| `MOBILE_BAD_SERVER_SIG` | —（客户端） | 服务端签名无效 | 中止、清会话 | — | 手机本地 |
| `MOBILE_FINGERPRINT` | —（客户端） | 配对响应指纹与二维码不一致 | 中止、提示可能被中间人 | — | 手机本地 |
| `MOBILE_DECAP_FAILED` | 401 | 解封装失败 | 重新 hello | 否 | 是 |
| `MOBILE_BUSY` | 503 | 暂存/连接满 | 稍后重试 | 否 | 否 |
| `MOBILE_SID_UNKNOWN` | 401 | sid 过期/重启 | 重新握手 | 是 | 是 |
| `MOBILE_ENVELOPE_MALFORMED` | 400 | 信封字段非法 | 重连 | 是 | 是 |
| `MOBILE_REPLAY` | 409 | 旧/重复 ctr | 重连 | **是** | 是 |
| `MOBILE_CTR_JUMP` | 409 | ctr 跳 >1024 | 重连 | **是** | 是 |
| `MOBILE_DECRYPT_FAILED` | 400 | AEAD 失败 | 重连 | **是** | 是 |
| `MOBILE_UPLOAD_TYPE` | 415 | 类型不在白名单（图片或文件） | 换图/换文件 | 否 | 是 |
| `MOBILE_UPLOAD_TOO_LARGE` | 413 | 密文/明文超限（图片 20MB / 文件 20MB） | 换小图/小文件 | 否 | 是 |
| `MOBILE_UPLOAD_MAGIC` | 415 | 魔数不符（图片或文件伪装） | 换真文件 | 否 | 是 |
| `MOBILE_PATH_DENIED` | 403 | 路径越界 | — | 否 | 是 |
| `MOBILE_DOWNLOAD_NOT_FOUND` | 404 | 下载不存在 | — | 否 | 是 |
| `MOBILE_WORKS_NOT_FOUND` | 404 | 作品 id 不存在/越界/超限 | 刷新作品页 | 否 | 是 |
| `MOBILE_GATEWAY_OFF` | —（客户端） | 网关没开 | 显示「电脑离线」 | — | — |
| `MOBILE_MAIN_OFF` | 409（`result` 里） | 主循环关着 | 显示「ta 不在」+ 打开工具抽屉 | 否 | 是 |
| `MOBILE_MAIN_STARTING` | 503（`result` 里） | 主循环启动中 | 稍等再发 | 否 | 是 |
| `MOBILE_CONFIRM_REQUIRED` | 409 | 缺确认串 | 弹二次确认 | 否 | 是 |
| `MOBILE_STATE_CONFLICT` | 409 | 状态不符（如没在跑却 stop） | 刷新状态 | 否 | 是 |
| `MOBILE_OFFLINE_READONLY` | —（客户端） | 电脑没开/网关不可达，只能看缓存 | 发送框置灰并提示「电脑没开，暂时只能看」 | — | — |
| `MOBILE_CACHE_KEY_MISSING` | —（客户端） | 本机没有设备钥匙，缓存无法解密/迁移 | 旧记录只读保留；重新配对后自动迁移 | — | — |
| `MOBILE_CACHE_MIGRATE` | —（客户端） | v1 明文缓存还没全部迁到 v2 | 旧记录保留，下次打开再试 | — | — |
| `MOBILE_ACTION_UNKNOWN` | 400 | 未知 action | — | 否 | 是 |
| `MOBILE_INTERNAL` | 500 | 未预期 | 重试 | 否 | 是 |

> `MOBILE_MAIN_OFF` / `MOBILE_MAIN_STARTING` 优先复用 `console-chat-service` 现有 code
> （`CONSOLE_MAIN_OFF` / `CONSOLE_STARTING`），网关只在**自己的**状态机里用 `MOBILE_*`；
> 对手机的统一映射：`CONSOLE_MAIN_OFF → MOBILE_MAIN_OFF`。

### 12.1 P59 新增/沿用的错误码（资料 / 通道 / B站 / 群聊）

> 都是 `{ok:false, code, error, hint}`；**没有一条会断开手机会话**（除原有的 `MOBILE_DECRYPT_FAILED` 等）。
> 手机显示 `code · error（hint）`，不显示路径/令牌/明文 QQ 号。

| code | HTTP | 产生层 | 何时 | 客户端动作 |
| --- | --- | --- | --- | --- |
| `PROFILE_INVALID` | 400 | 宿主 | 昵称 >20、签名 >60、QQ 号格式不对 | 改完再存 |
| `PROFILE_NOT_FOUND` | 404 | 宿主 | 未知角色 id | 刷新角色列表 |
| `PROFILE_AVATAR_TYPE` | 415 | 宿主 | 不是 jpg/png/webp 或魔数不符 | 换图 |
| `PROFILE_AVATAR_TOO_LARGE` | 413 | 宿主 | 头像 >2MB | 换小图 |
| `PROFILE_AVATAR_NOT_FOUND` | 404 | 宿主 | 该角色没有头像（手机回退首字色块） | 正常，不用处理 |
| `BILI_CONTROL_TAKEN` | 409 | 宿主 | B站 归属已被别的角色占用（带 `owner:{id,name}`） | 页面二次确认「抢过来」 |
| `QQ_ACCOUNT_INVALID` | 400 | 宿主/桥接 | QQ 号不是 5–12 位数字 | 去角色卡改 |
| `QQ_ACCOUNT_DUPLICATE` | 409 | 桥接 | 同一个号被两个角色填（两条都不挂） | 一个角色改号 |
| `QQ_CHANNEL_NOT_SET` | 409 | 桥接 | 多通道下 key 的号没有通道/旧格式 key | 去角色卡填号；不要猜主通道 |
| `QQ_CHANNEL_OFFLINE` | 503 | 桥接 | 通道 WS 没连上 | 稍后重试/看电脑端通道卡 |
| `QQ_CHANNEL_PORT_CONFLICT` | —（状态/日志） | 桥接 | 两个号用同一 `host:port`（冲突双方都不挂） | 改其中一个号的 3002/3003 |
| `QQ_CHANNEL_NOT_FOUND` / `QQ_CHANNEL_INCOMPLETE` | —（状态/issues） | 桥接 | SnowLuma 没这个 `onebot_<uin>.json` / 缺端口或 token | 去 SnowLuma 登录或补配置 |
| `BILI_TOKEN_REQUIRED` | 400 | MCP | `bili_cli` 写命令没带会话令牌 | 带【会话令牌】重试 |
| `BILI_ACCOUNT_READONLY` | 403 | 桥接 | 调用者不是 B站 账号主人 | 只读；要写就让主人去操作 |
| `BILI_OWNER_CONFLICT` | 409 | 桥接 | 两个角色都勾了 B站 归属 | 只留一个 |
| `GROUP_NOT_MEMBER` | 403 | 网关/桥接 | 角色不在成员表 | 让主人加成员 |
| `GROUP_TOO_LONG` | 400 | 网关/桥接 | 超过 `maxChars`（默认 500） | 缩短 |
| `GROUP_RATE_LIMIT` | 429 | 网关/桥接 | 每分钟 6 / 每小时 60 到顶 | 等一会儿 |
| `GROUP_CHARACTER_SILENT` | 409 | 网关/桥接 | 冷却 8 秒 / 互聊关 / 链深到顶 | 继续 wait |
| `GROUP_DISABLED` | 403 | 网关/桥接 | 群聊总开关关着 | 让主人开 |
| `GROUP_ROOM_NOT_FOUND` | 404 | 网关/桥接 | 房间不存在/格式错 | 刷新群列表 |
| `GROUP_MESSAGE_INVALID` | 400 | 网关/桥接 | 空正文/角色不合法 | 改正文 |
| `GROUP_ROOM_INVALID` / `GROUP_SETTINGS` / `GROUP_LIMIT` | 400/409 | 宿主 | 房间名/成员/设置非法、到上限 | 按 error 改 |
| `GROUP_DATA` / `GROUP_WRITE` | 500 | 宿主 | `groups.json` 读不出（fail-closed）/写盘失败 | 看电脑端审计，不重试写 |
| `MOBILE_OFFLINE_READONLY` | —（客户端） | 手机 | 电脑没开/网关不可达（发送/选图/重试被拦） | 显示「电脑没开，暂时只能看」，不发请求 |
| `GROUP_CONFIRM_REQUIRED` | 409 | 网关/宿主 | P65：`group.clear/remove` 没带 `confirm:true` | 页面再点一次/输群名 |
| `GROUP_ACTION` | 400 | 网关/宿主 | 不认识的群动作（旧宿主/旧前端） | 重启电脑端或升级 |
| `WORKS_ACTION` | 400 | 网关/宿主 | 不认识的作品动作或 `works.groups` op | 重启电脑端或升级 |
| `WORKS_GROUP_INVALID` | 400 | 宿主 | 分组名空/超 20 字、分组 id 不合法 | 改名 / 刷新分组 |
| `WORKS_GROUP_LIMIT` | 409 | 宿主 | 分组 >50、一件作品 >20 组 | 删旧分组 / 少选 |
| `WORKS_GROUP_DUPLICATE` | 409 | 宿主 | 同名分组 | 换一个名字 |
| `WORKS_GROUP_NOT_FOUND` | 404 | 宿主 | 分组不在了 / 回收站里没有这件 | 刷新再试 |
| `WORKS_WORK_INVALID` | 400 | 宿主 | 作品 id 不合法（不是 `p_/v_/vc_/mu_`+20hex） | 刷新作品页 |
| `WORKS_CONFIRM_REQUIRED` | 409 | 宿主/桌面路由 | 清空回收站没带 `confirm:true` | 再点一次确认 |
| `WORKS_DATA` / `WORKS_WRITE` | 500 | 宿主 | `works.json` 坏 JSON（fail-closed）/写盘失败 | 去电脑检查文件；**不重试写** |

### 12.2 P71-S10 手机 ↔ 桌宠错误码（只增）

> 都是 `{ok:false, code, error, hint}`；经 `/m/api/e` 的统一 `error` 信封或 `/m/api/download` 的 JSON 错误返回。
> `PET_*` 的 `error/hint` 来自宿主（短句，不含路径/token）；`PET_COMPUTER_*` 是 S8/S9 既有任务/租约码原样透传。
> 除既有会话类错误外都**不断开**会话。手机显示 `code · error（hint）`。

| code | HTTP（错误体） | 何时 | 客户端动作 |
| --- | --- | --- | --- |
| `PET_NOT_READY` | 503 | 宿主桌宠动作桥/脑还没接好（旧宿主无新桥时 `pet.*` 更可能回 `MOBILE_ACTION_UNKNOWN`） | 提示重启电脑端后再试 |
| `PET_OFFLINE` | 409 | 桌宠进程没在跑（`homePet` 现有离线结果） | 显示「桌宠没开」；可去电脑端启动 |
| `PET_ACTION_COOLDOWN` | 429 | pose/expression 冷却中（默认 5 秒） | 等几秒再点 |
| `PET_RATE_LIMIT` | 429 | 说话额度 12 次/小时用完（动作/表情不占此额度） | 等一会儿 |
| `PET_QUIET` / `PET_FOCUS` / `PET_FULLSCREEN` / `PET_WORKING` / `PET_BUSY` | 409 | 现有互锁：安静时段/刚被要求安静、专注、全屏、工作/画画在跑、ta 正在想/干活 | 按 hint 等一会儿；不绕过 |
| `PET_ACTION` / `PET_MOTION` / `PET_EXPRESSION` | 400 | 动作/表情名为空或不在白名单 | 从 `pet.status.commands` 重新选 |
| `PET_EXPRESSION_UNSUPPORTED` | 409 | 当前皮肤（frame/hybrid 等）没有该表情 | 换一个表情，或让电脑端切回 pro |
| `PET_ASSETS_MISSING` | 404 | 电脑上还没生成手机素材包 | 在电脑上重新生成手机素材包后再试 |
| `PET_ASSETS_CORRUPT` | 409 | manifest/文件校验失败（坏包/被改） | 在电脑上重新生成手机素材包后再试 |
| `PET_ASSET_NOT_FOUND` | 404 | 素材条目 id 未知/格式非法 | 刷新 `pet.assets` 后再试 |
| `PET_ASSET_MISSING` | 404 | 清单里的文件不在了（下载时） | 重新生成素材包 |
| `PET_ASSET_CORRUPT` | 409 | 下载时文件 size/sha256 不符 | 重新生成素材包；不要播放 |
| `PET_COMPUTER_NOT_READY` / `PET_COMPUTER_TASK_NOT_READY` | 503 | 宿主电脑权限/任务入口未就绪 | 重启 DSH 后再试 |
| `PET_COMPUTER_NO_LEASE` | 409 | 派电脑任务时没有有效授权（无租约） | 按 hint：在电脑桌宠菜单点「电脑权限」授权后再派 |
| `PET_COMPUTER_TASK_EMPTY` / `PET_COMPUTER_TASK_TOO_LONG` | 400 | 任务为空/超过 600 字 | 改短一点/填内容 |
| `PET_COMPUTER_TASK_BUSY` | 409 | 已有电脑任务在进行 | 等它做完，或在电脑端取消 |
| `PET_COMPUTER_TASK_PAUSED` | 409 | 当前任务暂停中 | 先在电脑菜单/页面点「继续任务」或「取消任务」 |
| `PET_COMPUTER_TASK_WRITE` / `PET_COMPUTER_TASK_DELIVERY` | 500 | 任务记录写盘失败/投递主循环收件箱失败（任务不假装开始） | 提示检查电脑端数据目录/主循环；不自动重试同一任务 |
| `PET_COMPUTER_NO_CHARACTER` | 409 | 没有当前角色，任务没地方放 | 先在电脑端选当前角色 |
| `PET_COMPUTER_TASK_REJECTED` | 409 | 任务服务拒绝（其他原因） | 按 error/hint |
| `PROFILE_*` / `GROUP_*` / `WORKS_*` / `MOBILE_*` | 见 §12 / §12.1 | 既有功能，不变 | 既有处理 |

> 旧码一个不改：`MOBILE_ACTION_UNKNOWN` 仍是「不认识的操作」；旧宿主对 `pet.*` 回它，新客户端据此提示版本旧。
> `src/mobile/policy.js` 的 `MOBILE_ACTIONS`（控制面写动作确认白名单）不包含 `pet.*`——它们不是控制面，也不改五个既有子系统。

---

## 13. 状态机

### 13.1 手机端

```
unpaired ──POST /pair──► pending-confirm ──电脑确认(pair/status=active)──► paired
   ▲                       │ 取消/过期                                    │ hello/finish 成功
   │                       ▼                                              ▼
   └──────────────── cancelled/expired                               connected
                                                                          │              │
                                                    401/事件带有效签名 notice              │ expired(换钥)
                                                                          ▼              ▼
                                                                     revoked(清)      rekeying

connected ──收到无效/无签名 notice──► 停留原状态（**不清缓存**，显示「无法确认撤销，稍后重试」）
```

> 配对 `pending-confirm`（服务端设备记录）与握手暂存（内存、TTL 30s）是**两件事**，不要混。
> 重新配对必须换新 `deviceId`，旧撤销 notice 不会命中新设备。

### 13.2 服务端

```
网关：off ──enable(电脑端确认)──► listening ──disable/端口错误──► off

设备：pending(5min, 最多 3) ──电脑端 confirm-pair──► active ──revoke/revoke-all──► revoked(墓碑，删公钥)
        │ cancel-pair / 到期 / 确认不一致
        └──────────────────────────► deleted

会话：none ──hello──► handshake_pending(30s, 最多 64) ──finish 成功──► open
open ──rekey(15min/2000 条)/revoke/违规(重放/篡改)/超时──► closed
```

> `pending` 设备不能 hello（409 `MOBILE_PAIR_PENDING`）；`handshake_pending` 是内存暂存，
> 与设备状态无关。

---

## 14. 失败分支表（按攻击面）

| 攻击面 | 输入 | 期望 | code |
| --- | --- | --- | --- |
| 重放旧信封 | 旧 `ctr`/旧 `sid` | 拒绝并断会话 | `MOBILE_REPLAY` / `MOBILE_SID_UNKNOWN` |
| 改 `ctr` | `ctr+1` | AEAD 失败 | `MOBILE_DECRYPT_FAILED` |
| 改 `ts` | 加 1 天 | 先被 ts 校验拒 | `MOBILE_CLOCK_SKEW` |
| 改 AAD 字段（`dir`） | s2c→c2s | 解密失败 | `MOBILE_DECRYPT_FAILED` |
| 错密钥 | 换 key | 解密失败 | `MOBILE_DECRYPT_FAILED` |
| 旧 handshakeId | 重发 finish | 410（已删暂存） | `MOBILE_HANDSHAKE_EXPIRED` |
| 过期 pairSecret | TTL 后配对 | 410 | `MOBILE_PAIR_EXPIRED` |
| 配对引导 MITM（换设备公钥） | 请求里 `ed25519Pub` 被替换 | 两端 `pairCode` 不同 → 主人不确认 → 超时删除，设备不激活 | 无（主人比对失败）；握手前 `MOBILE_PAIR_PENDING` |
| pending 设备直接握手 | 未确认就 hello | 409 | `MOBILE_PAIR_PENDING` |
| 伪造撤销（伪造 401/事件） | 无签名 / 坏签名 / 错 deviceId | 客户端**不清**缓存 | `MOBILE_REVOKE_UNVERIFIED` |
| 重放真撤销通知 | 旧 notice 再发 | 验签通过但已清 → no-op | — |
| 伪造 Origin | `https://evil.com` | 403 | `MOBILE_ORIGIN` |
| 无 Origin | curl 无 Origin | 允许进（但无信封即失败） | 后续 code |
| 跨站 POST | 表单/`text/plain` | 415 或 Origin 403 | `MOBILE_METHOD`/`MOBILE_ORIGIN` |
| 超大 body | 100MB | 413 并断开 | `MOBILE_BODY_TOO_LARGE` |
| 分块慢发 | 10s 不发完 | 断开 | 无 body 响应 |
| 路径穿越 | `../server-keys.json` | 403 | `MOBILE_PATH_DENIED` |
| 符号链接 | `uploads/x → ../..` | realpath 后拒绝 | `MOBILE_PATH_DENIED` |
| 图片炸弹 | 1×1 像素 50MB 压缩 | 明文长度校验拒 | `MOBILE_UPLOAD_TOO_LARGE` |
| polyglot | jpg 头 + HTML 体 | 魔数过但不执行；落盘不服务为 HTML | —（落盘策略） |
| 设备名注入 | `<script>`/换行 | 清洗后当纯文本渲染 | 名称校验 |
| 审计注入 | note 带换行/JSON | 压单行、字段白名单 | —（sanitize） |
| 计数器竞态 | 并发两条 send | 串行队列，无重复 ctr | —（R4 测试） |

---

## 15. 同构模块导出（`/m/shared/`）

| 文件 | 导出（R2–R11 实际） | 浏览器可用 |
| --- | --- | --- |
| `src/mobile/crypto.js` | `LENGTHS`, `randomBytes`, `sha256`, `hkdfSha256`, `ed25519KeygenFromSeed`, `ed25519Sign`, `ed25519Verify`, `xwingKeygen`, `xwingEncapsulate`, `xwingDecapsulate`, `aeadEncrypt`, `aeadDecrypt`, `b64uEncode`, `b64uDecode`, `hex`, `fromHex`, `equalBytes`, `constantTimeEqual`, `utf8`, `fromUtf8`, `concatBytes`, `u32be`, `u64be` | ✅ |
| `src/mobile/protocol.js` | `VERSION`, `ERRORS`, `errorOf`, `canonicalHead`, `envelopeAad`, `envelopeNonce`, `sealEnvelope`, `openEnvelope`, `receiveEnvelope`, `createReplayWindow`, `buildTranscriptHello/Finish/Done`, `deriveSessionKeys`, `shouldRekey`, `createHandshakeClient`, `createHandshakeServer`, `buildRevokeNotice`, `verifyRevokeNotice`, `newSid/newStreamToken/newHandshakeId` | ✅ |
| `src/mobile/pairing.js` | `encodePairPayload`, `decodePairPayload`, `pairCodeOf`, `pairSecretMatches`, `fingerprintOf`, `verifyFingerprint`, `normalizeDeviceName`, `sanitizeUa`, `deviceRecordShape`, `PAIR_VERSION`, `PAIR_CODE_LENGTHS` | ✅（常量不动） |
| `src/mobile/cache-crypto.js`（P59） | `deriveCacheKey`, `sealJson`, `openJson`, `sealBytes`, `openBytes`, `safeOpen*`, `CACHE_LABEL/AAD` | ✅（手机缓存加密；不参与握手） |
| `src/mobile/policy.js` | `PRIVATE_PEER`, `BODY_LIMIT`, `createRateLimiter`, `createLockout`, `checkPrivatePeer`, `isPrivatePeer`, `parsePeerAddress`, `checkMethod`, `checkOrigin`, `isSameOrigin`, `checkBodySize`, `checkContentType`, `checkRequest`, `MOBILE_ACTIONS`, `SUBSYSTEM_IDS`, `STRONG_CONFIRM`, `requiredConfirmFor`, `describeAction`, `checkAction`, `normalize*` | 仅服务端用（不挂 `/m/shared/`） |
| `src/mobile/frames.js` | `SSE_HEADERS`, `SSE_EVENTS`, `HEARTBEAT_MS`, `SSE_IDLE_MS`, `formatSseEvent`, `readyFrame`, `envelopeFrame`, `heartbeatFrame`, `revokedFrame`, `expiredFrame`, `isSseStale`, `isHeartbeatDue` | 仅服务端用 |
| `src/mobile/rooms.js` | `ROOM_SELF_ID`, `ROOM_MEMBER_LIMIT`, `buildRoom`, `setCursor`, `cursorFor`, `appendRoomMessage`, `roomSummary`, `messageShape`, `createMessageIndex`, `roomIdFor` | 仅服务端用 |
| `src/mobile/groups.js`（P59） | `DEFAULT_GROUP_SETTINGS`, `normalizeGroupSettings`, `defaultRoom`, `roomMembers`, `evaluateSpeech`, `evaluateDispatch`, `chainDepth`, `groupMessageShape` | 仅服务端用 |
| `src/mobile/store.js` | `createMobileStore`, `sanitizeAuditEvent`, `isInsideRoot`, `safeJoin`, `AUDIT_MAX_BYTES`, `MAX_ACTIVE_DEVICES`, `MAX_PENDING_DEVICES`, `RETENTION_DAYS` | ❌ Node-only |

- 浏览器通过 import map 把 `@noble/post-quantum/hybrid.js` 等裸导入解析到 `/m/vendor/noble/...`；
- Node 侧 `package.json` 依赖直接解析；**同一份 `.js` 源码**，不允许复制/改写。
- `/m/shared/` 只挂 `crypto.js`、`protocol.js`、`pairing.js`、`cache-crypto.js` 四个文件（P59 加第四个）；
  store/policy/rooms/frames/groups 永不出网关。
- **P71-S10 不新增共享面**：`src/mobile/pet-assets.js`（素材契约/校验）与 `src/mobile/pet-sync.js`（快照纯逻辑）是
  Node-only，**不在** `/m/shared/`、不进浏览器；手机端要用的是 `plugins/dsh-genzai-sim-agi/mobile/pet-sync.js`
  （独立 ES 模块 helper，S11 才接入 `app.js`；S10 旧 PWA 不加载它）。

## 16. 测试向量与互操作（R2 必做）

1. **X-Wing 已知向量**：draft-connolly-cfrg-xwing-kem 的 KAT（若 README 未给完整向量，用 R2 生成
   "固定 seed+固定 epk" 的自锁向量，写进 `test-mobile-crypto-protocol.mjs` 并注明来源）；
2. **跨端一致**：Node 与浏览器模拟（同 noble 代码 + 固定随机源注入）对同一 `ss/ct/epk` 得到
   **逐字节相同**的 `c2sKey/s2cKey/信封密文`；
3. **篡改**：改 1 bit（ct/ctr/ts/sid/dir）→ 全部失败；
4. **重放/窗口**：0、1、64、65、`last+1024`、`last+1025` 边界；
5. **换钥/过期**：15 分钟与 2000 条两个触发；过期后旧 `sid` 一律拒；
6. **签名**：换钥、错设备、错服务端公钥、空签名、截断签名；
7. **pairCode**：固定 5 个输入（pairId/pairSecret/两个公钥/deviceId）→ 固定 6 位码；
   只改 `deviceEd25519Pub` 1 bit → 码必须不同（防引导 MITM 的核心断言）；前导 0 的码（如 `"000123"`）
   不得被 `parseInt` 吃掉前导零；
8. **撤销通知**：`buildRevokeNotice` 产生的 `sig` 用 `verifyRevokeNotice` 通过；改 deviceId/revokedAt/ts
   任一 → 失败；错公钥/坏签名 → 失败；同一 notice 重放 → 仍通过（幂等）。
