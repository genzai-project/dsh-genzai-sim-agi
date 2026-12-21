# GENZAI 能力适配器标准 v1

> 状态：**正式发布（schemaVersion: 1）**。适用对象：给 GENZAI 接入文字/观影/听音/发声/画画模型的适配器，以及给工作页/桌宠使用的软件适配器。
> 真源：运行内核在 `src/capabilities/`（纯逻辑：manifest 校验、注册表、路由、额度数学、结果封装）与 `plugins/dsh-genzai-sim-agi/lib/capabilities/`（宿主：发现、健康、账本、任务、主人控制面）。本文与内核代码不一致时以代码和其离线门禁为准，并在同一轮修正文档。
> 一句话：**适配器只声明「会什么、怎么调、怎么验活、花不花钱、要什么权限」，内核统一做发现、路由、守卫、估价、占额、结算与脱敏。** 不再有「扩展」页，也不再往仓库里塞会自行执行任意代码的扩展包；以后新增模型或软件按本标准登记即可，不改内核。

---

## 1. 总览

- **两层落点**
  - 纯逻辑（无 fs/网络/计时器）：`src/capabilities/{manifest,constants,registry,router,pricing,budget,result,params,health,index}.js`。
  - 宿主服务：`plugins/dsh-genzai-sim-agi/lib/capabilities/{loader,service,store,routes,tool-api}.js` 及各能力接线（`text-*`、`audio-*`、`voice-*`、`paint-*`、`video-*`）。
- **三种接入形态**
  1. `kind:'model'`、`origin:'local' | 'dsh' | 'cloud'`：进入角色可用的 8 个模型能力（见 §4），经统一入口 `home_capability` 或各技能页/后台任务调用。
  2. `kind:'software'`、`origin:'software'`：只登记软件适配（会什么、要什么租约/权限、怎么验），**不进入 `home_capability`、不在技能组单开页面**；实际使用仍走工作页/桌宠既有权限、先问清单、桌宠授权租约与审计。
  3. 测试/文档示例：放在 `examples/capability-adapters/` 或 `docs/templates/`，**不在生产发现目录**，不会被真实角色调用。
- **不该做的事**：不要改内核来给某一家供应商开后门；不要把密钥写进 manifest/代码/日志；不要用 CUA 点击界面冒充模型接入；不要把「已注册」写成「已验活」。
- **页面显示名与内部 id**：技能组七页显示名为 文字、观影、听音、画画、发声、桌宠、工作；内部 id 仍是 `text / video / music / paint / voice / pet / work`（`skills` 为角色之家的技巧页，不是技能组页）。「扩展」页与旧装载器已退场。

---

## 2. 发现与身份

- **生产发现目录**：仅 `src/capabilities/adapters/` 的直接子目录，目录名必须等于 `manifest.id`，且必须含 `manifest.json`；同目录 `index.js`（或 `hooks.entry` 指定的同目录相对文件，禁止 `..`、绝对路径、子目录）为钩子入口。
- **测试/示例隔离**：测试夹具与公开示例只经 `createCapabilityService({ adapters:[{manifest,hooks}] })` 或注册表显式注入；`loader.js` 不扫描 `examples/`、`scripts/fixtures/`、工作区或用户可写目录，也不按 manifest 里的任意路径执行代码。
- **id**：`^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9_-]*){1,4}$`，2–64 字符，全局唯一，发布后不改；建议 `<origin>.<vendor>.<product>[.<variant>]`，如 `local.mirli.audiocpp`、`local.comfyui.paint`、`dsh.video.minimax`、`cloud.minimax.tts`。
- **version**：适配器清单/钩子契约的 semver（不跟供应商 API 版本绑定）。
- **发现失败不拖垮内核**：缺字段/类型不符/未知字段/坏 pricing/入口 import 失败 → 该适配器被拒并记录原因（带字段路径，不含敏感值），其它适配器照常；`status` 接口的 `invalidAdapters` 可查。
- **加载时机**：内核在宿主启动时发现内置适配器；新增内置适配器后需要完全重启 DSH 才会生效（由主人在维护窗口操作，代码不自动重启服务）。

---

## 3. manifest v1 字段

manifest 是合法 JSON 对象；**除标注可选外全部必填**。未知顶层字段直接拒绝。`secrets` 以外的任意键名若匹配 `key|token|secret|password|cookie|authorization` 且值是字符串，会被判为疑似密钥值而拒绝（只写引用名）。

| 字段 | 类型/规则 | 说明 |
| --- | --- | --- |
| `schemaVersion` | 常量 `1` | 不认识的版本拒绝 |
| `id` | §2 | 稳定身份；生产发现时须等于目录名 |
| `displayName` | 1–60 字 | 页面/结果给人看的名字 |
| `version` | semver | 适配器版本 |
| `kind` | `'model' \| 'software'` | 见 §1/§7 |
| `origin` | `'local' \| 'dsh' \| 'cloud' \| 'software'` | `local` 本机直连；`dsh` 经 DSH 宿主服务/工具（本地或云端都可能，费用看 `cost.billable`）；`cloud` GENZAI 项目直连的付费 API；`software` 仅 `kind:'software'` |
| `provider` | `{ name, vendor?, implementation?, upstream?, docs?[] }` | 来源说明；`docs` 只放 http(s) 公开文档链接 |
| `description?` | ≤300 字 | 可选；说清会什么、本地/云端、是否收费、依赖什么 |
| `notes?` | ≤2000 字 | 可选；补充边界/未验事项 |
| `capabilities` | 1–8 项数组（§3.1） | 会什么 |
| `config` | `{ schema:{…} }` | 非敏感设置的声明（§3.2）；不允许 secret 类型 |
| `secrets` | `[{ ref, purpose, required }]`（可为 `[]`） | 凭据**引用名**；`ref` 匹配 `^[A-Z][A-Z0-9_]{2,63}$` |
| `access` | §3.3 | 权限与边界 |
| `health` | `{ checks:[…], timeoutMs?, cacheTtlMs?, fixHint? }` | 只读验活（§3.4） |
| `cost` | §3.5 | 费用声明（免费也明示） |
| `tests` | `{ offline:[路径或测试名], liveChecklist?:[字符串] }` | 至少一项离线契约测试；生产发现会检查 `tests.offline` 路径真实存在且在仓库内 |
| `source` | `{ license, licenseNote?, verifiedAt?, evidence?[] }` | 许可、核实日期、证据；未核实填 `null`/省略或如实写「未核实」 |
| `hooks?` | `{ entry:'index.js' }` | 可选；只允许同目录相对文件名，缺省按同目录 `index.js` 加载；纯声明型测试适配器可无入口 |

### 3.1 `capabilities[]` 项

| 字段 | 规则 |
| --- | --- |
| `id` | `kind:'model'` 必须是 §4 的 8 个模型能力之一；`kind:'software'` 必须匹配 `^software\.[a-z0-9_.-]+$` |
| `modes` | 子模式数组；模型能力必须取自 §4 枚举（`text`/`image`/`video` 可省略或用 `['default']`；`text`/`image`/`video` 之外的模型能力必填）。不支持的模式在路由时报 `CAPABILITY_MODE_UNSUPPORTED` |
| `models` | `text`/`image`/`video` 必填非空；其它能力可有默认单项（≤50）。每项 `{ id, label, input:[text/image/audio/video], output:[…], modalities?, limits?, params?, pricingKey?, deprecated? }`。`text` 能力的 `input` 必须含 `text`。`limits` 可用键：`maxInputChars/maxInputTokens/maxDurationSec/maxSeconds/maxReferenceImages/contextWindow/maxTokens`。`params` 是该模型参数范围/默认值（`{name:{type,enum?,min?,max?,default?}}`） |
| `streaming` | boolean；`home_capability` 本轮始终整包/任务返回，不以流式回给模型 |
| `async` | boolean；true 表示 `run` 可返回未完成任务（长任务必须 true） |
| `cancel` | `'provider' \| 'local' \| 'none'`；`provider` 需 `async:true`；`none` 时取消动作明确报 `CAPABILITY_NOT_CANCELABLE` |

### 3.2 `config.schema`

- 只描述**非敏感**设置：`{ type:'object', properties:{name:{type:'string'|'number'|'boolean'|'enum', title, description?, default?, enum?, minimum?, maximum?, pattern?, maxLength?}}, additionalProperties:false }`。
- 属性名 `^[A-Za-z][A-Za-z0-9_]{0,39}$`；不允许 `secret` 类型；默认值类型/枚举必须匹配；`maximum` 不得小于 `minimum`。
- **当前实现的边界**：manifest 是默认值与枚举的唯一写处；宿主服务在 `execute` 时把 `manifest` 交给钩子，钩子应直接从 manifest 读取默认值（公开示例即如此）。v1 尚未提供按适配器保存的主人覆盖值存储；不要假设 `ctx.config` 存在。

### 3.3 `access`

`{ callers:['main'] 或 ['work','pet'], network:'none'|'loopback'|'cloud', readsLocalFiles:boolean, uploadsUserMedia:boolean, externalSend:false, requiresLease?:boolean, guards:[…] }`

- `kind:'model'` 的 `callers` **只能**是 `['main']`；`kind:'software'` 可含 `work`/`pet`/`main`。
- `externalSend` 恒为 `false`：能力结果不自动发送到 QQ/微信/手机等，发送仍走原渠道审批。
- `guards` 至少包含 `life`、`profile`、`selfWork`、`intent` 四道既有闸；`callers` 含 `pet` 时还必须包含 `computer-gate`。
- `origin:'cloud'` 的 `network` 不能是 `none`；`readsLocalFiles:true` 才可读受控本地媒体根（见 §6）。

### 3.4 `health`

- `checks[]` 每项 `{ id, kind:'service'|'http'|'tcp'|'file'|'binary'|'dsh-service'|'credentials', target?, expect?, required?:boolean, hint, missingState? }`；`http/tcp/file/binary/dsh-service` 需要 `target`，`hint` 必填且是人话；`target` 不允许密钥样串。
- `timeoutMs` 50–120000；`cacheTtlMs` 0–3600000；`fixHint?` ≤300 字。
- 只做**只读**检查：**不发收费请求、不启动服务、不下载模型**。
- 健康三态：`ready`（全部必需项通过）/ `unconfigured`（缺凭据/未安装/未启用）/ `unavailable`（依赖在但不可达/异常），带 `reasons[{code,hint}]`。
- 也可以导出 `health(ctx)` 钩子（`ctx = { adapterId, now, manifest }`）：返回 `{ state, reasons }` 时覆盖声明式检查；钩子抛错只会让该适配器 `unavailable`，不会外抛原始异常。
- 凭据健康检查（`kind:'credentials'` 或 `secrets[].ref`）只返回「已配置/未配置」布尔，由宿主 `credentialPresence`/凭据解析异步得到；**不把「配置里有」当「已经可用」**。

### 3.5 `cost`

- `billable:false`：必须 `origin` 为 `local`/`dsh`（本地/DSH 本地免费），或软件示例 `kind:'software'`+`origin:'software'`；`unit` 省略或 `'request'`；不得声明非空 `pricing`。仍会记任务与用量，但不做金额占额、账面 0 元。
- `billable:true`：`unit` 取 `'token'|'char'|'image'|'second'|'song'|'request'`；`currency:'CNY'`（v1 只收 CNY）；`pricing[]` 非空且每项 `{ model, when?, unit, unitPriceMicros, minChargeMicros, priceSource, pricedAt }` 均为非负整数微元并带官方价目来源与日期；`estimate` 只能是 `'upper_bound'`（按上限用量估最坏费用）或 `'exact_or_upper_bound'`；`unknownPrice` 固定 `'deny'`。
- 价目匹配不到、价格非整数/负数、条件不符 → 视为**价格未知**：`run` 返回 `CAPABILITY_PRICE_UNKNOWN`，**不发请求**。软件适配器不得 `billable:true`（不进金额账本）。

---

## 4. 能力 id 与调用

### 4.1 对角色可用的 8 个模型能力

| id | 页面 | 干什么（路由语义） | 结果核心字段（成功时） |
| --- | --- | --- | --- |
| `text` | 文字 | 写字、总结、提取、整理、起标题等一次性文字子任务；主循环自身对话不经本工具 | `{ text, finishReason?, usage? }` |
| `understand_video` | 观影 | 看懂**已有**视频：画面/台词/关键帧/时间码问答/高光；**不生成** | `{ text, summary?, segments?, frames?, citations?, source? }` |
| `understand_audio` | 听音 | 只**听懂**输入的声音：转写、说话人、音乐理解/转写、视频音轨、可选声源分离；不发声 | `{ text?, language?, segments?, speakers?, music?, separations?, source? }` |
| `speak` | 发声 | 说话/配音/朗读（TTS）；只产出音频引用 | `{ media:[MediaRef], text, voice?, language?, durationMs?, format? }` |
| `sing` | 发声 | 唱歌/歌声合成（按模型实际支持收窄） | 同 `speak` + `{ kind:'sing', lyrics? }` |
| `song` | 发声 | 生成歌曲/纯音乐（原 `paint_music` 兼容委托到此） | `{ media:[MediaRef], title?, lyrics?, instrumental?, durationMs? }` |
| `image` | 画画 | 生成/编辑图片（本机/DSH/云端备选统一入口） | `{ media:[MediaRef], revisedPrompt?, seed? }` |
| `video` | 画画 | 生成视频 `t2v/i2v/flf2v/s2v`；**归画画，不归观影** | `{ media:[MediaRef], poster?, durationMs?, width?, height?, audio?, takeId?, shot? }` |

- **模式枚举**：`text`/`speak`/`sing`/`song`/`image` 为 `['default']`；`understand_video` 为 `auto/summarize/ask/transcript/frames`；`understand_audio` 为 `auto/transcribe/diarize/music/track/separate`；`video` 为 `t2v/i2v/flf2v/s2v`（缺省 `t2v`）。`understand_*` 缺省 `auto`。
- **MediaInput**：`{kind:'mediaRef', id:'med_…'}`（首选）或 `{kind:'path', path:'…'}`（仅适配器声明 `readsLocalFiles:true` 且在受控媒体根内）或 `{kind:'url', url:'https://…'}`（仅适配器声明接受且通过外网 URL 校验）。模型不能编造任意本地路径越界读。
- **MediaRef**（输出）：`{ mediaId, kind:'image'|'video'|'audio'|'file', mime, bytes, sha256?, durationMs?, width?, height?, path?, url?, provenance:{advisor…} }`，实际字段以结果校验器为准：`kind` 必须合法，`mediaId`/`path` 若给出必须是字符串且 `path` 不像密钥；新产物落 `<DATA_HOME>/capabilities/media/` 或登记到既有作品库。

### 4.2 统一入口 `home_capability`

- 对角色只注册为 `home_capability`（全名 `mcp__genzai__home_capability`），**仅主循环**可用；QQ/微信/B站/工作/画画/开发面不注册、执行期同样拒绝；睡眠总闸、自选/意图守卫与既有工具面同源。
- 参数：`action: 'list' | 'run' | 'status' | 'cancel'`；`capability`、`mode?`、`adapter?`、`model?`、`params`、`taskId?`、`idempotencyKey?`、`waitMs?`、`limit?`、`includeUnavailable?`。**没有** `origin/owner/token/key/limitMicros/budget/amount/approve` 等参数；注册 schema 为保留未知字段以便人话报错，宿主 `validateToolArgs` 严格拒绝未知字段并回 `CAPABILITY_INVALID_ARGS`。
- **来源 `origin` 由宿主可信上下文判定**，模型参数无法设置：只有可证实的主人发起才是 `owner`（主循环「当前回合」标记 `<角色目录>/subsystems/main-turn-origin.json`，TTL 30 分钟）；`spontaneous`（自选/节律）、`external`（未知/外部）、`system`（后台/计划/恢复）一律不得付费云，除非主人有效一次性授权且仍受三档与授权封顶；缺失/损坏/过期/未注入 resolver 时默认 `external`（fail-closed）。
- **回退**：默认任何失败都不自动转付费云；仅主人偏好 `fallback[capability]` 显式设为 `local-only`（只在免费本地间回退）或 `include-paid`（仍需 owner、价格已知、预算足、付费适配器已启用）才尝试下一家，每次尝试写 trace。

### 4.3 统一结果信封与错误

成功/失败/中间态同形（去掉空字段）：

```json
{
  "ok": true, "capability": "image", "taskId": "cap_…", "status": "succeeded",
  "adapter": "dsh.video.minimax", "model": "…",
  "result": { "media": [ { "kind": "video", "mediaId": "med_…", "mime": "video/mp4", "sha256": "…", "path": "…" } ] },
  "progress": { "stage": "done", "percent": 100, "updatedAt": "…" },
  "usage": { "unit": "second", "quantity": 6, "estimatedCostMicros": 0, "settledCostMicros": 0, "currency": "CNY", "priceSource": "…", "unverified": false },
  "budget": { "paid": true, "held": false, "dayUsedMicros": 0, "dayRemainingMicros": 0, "monthUsedMicros": 0, "monthRemainingMicros": 0, "perTaskCapMicros": 0, "grantId": null, "overrun": false },
  "trace": { "kind": "model", "origin": "owner", "requestedBy": "main", "adapter": "…", "model": "…", "startedAt": "…", "finishedAt": "…", "elapsedMs": 0 },
  "error": null
}
```

- 错误信封：`{ ok:false, capability?, taskId?, status?:'failed'|'cancelled', error:{ code, error, hint, retryable?, details? }, trace? }`；`error.error`/`hint` 是 ≤240 字人话；`details` 只放安全字段（适配器 id、缺项名、上限/已用微元等），**绝不**放原始响应头/堆栈/密钥/他人隐私。
- 主要错误码：`CAPABILITY_INVALID_ARGS`、`CAPABILITY_UNKNOWN_CAPABILITY`、`CAPABILITY_MODE_UNSUPPORTED`、`CAPABILITY_ADAPTER_NOT_FOUND`、`CAPABILITY_ADAPTER_DISABLED`、`CAPABILITY_NOT_CONFIGURED`、`CAPABILITY_UNAVAILABLE`、`CAPABILITY_PAID_NOT_ALLOWED`、`CAPABILITY_PRICE_UNKNOWN`、`CAPABILITY_BUDGET_NOT_SET`、`CAPABILITY_BUDGET_EXCEEDED`（`details.scope`）、`CAPABILITY_BUDGET_OVERRUN`、`CAPABILITY_GRANT_INVALID`、`CAPABILITY_NOT_CANCELABLE`、`CAPABILITY_TASK_NOT_FOUND`、`CAPABILITY_TASK_FINISHED`、`CAPABILITY_TIMEOUT`、`CAPABILITY_CANCELLED`、`CAPABILITY_MEDIA_INVALID`、`CAPABILITY_PROVIDER_ERROR`、`CAPABILITY_RATE_LIMITED`、`CAPABILITY_QUOTA_EXCEEDED`、`CAPABILITY_DENIED_SLEEPING`、`CAPABILITY_DENIED_SCOPE`、`CAPABILITY_INTERNAL`。
- 结果脱敏：内核按各能力白名单键裁剪结果，未知字段不外抛；任务记录不落 prompt 正文（只存参数摘要哈希）。

### 4.4 适配器钩子（`index.js` 默认导出或具名导出均可）

| 钩子 | 入参 | 返回/说明 |
| --- | --- | --- |
| `health(ctx)` | `{ adapterId, now, manifest }` | 可选；`{ state:'ready'|'unconfigured'|'unavailable', reasons:[{code,hint}] }` 覆盖声明式检查；只读 |
| `estimate(arg)` | `{ capability, mode, model, params, pricing, pricingRule, manifest }` | 付费必填：`{ ok:true, quantity, unit, estimateMicros }`（整数微元且 ≥ 按上限最坏费用）；估不出来返回 `{ok:false, code:'CAPABILITY_PRICE_UNKNOWN', hint}` → 零请求 |
| `execute(ctx)` | `{ taskId, capability, mode, model, params, manifest, now, signal, resolveSecret(ref), reportProgress(obj) }` | 同步成功可直接返回结果对象或 `{ status:'succeeded', result, providerUsage }`；异步返回 `{ status:'running'|'pending', providerTaskId?, progress?, pollAfterMs? }`；失败 `{ status:'failed', error:{code,error,hint}, charged?:false }`（仅能证明确实未计费才可 `charged:false`） |
| `poll(ctx)` | `{ task, now, providerTaskId }` | 推进异步任务；返回与 `execute` 相同的状态形状；连续失败/超时由内核保守结算（付费按预估、`unverified:true`） |
| `cancel(ctx)` | `{ task, now }` | 成功 `{ ok:true, charged?:false, settledMicros?, providerUsage?, unverified? }`；`cancel:'none'` 或没实现 → `CAPABILITY_NOT_CANCELABLE`；`charged:false` 只在可证未计费时用 |
| `settle(arg)` | `{ task, outcome:'success'|'error'|'cancel'|'timeout'|…, result, providerUsage, error?, estimateMicros }` | `{ ok:true, quantity, unit, settledMicros, unverified? }`；付费按实际用量多退少补；不确定时按预估保守结算并 `unverified:true`，**不得把已花费记 0** |

- `execute`/`poll` 抛错时若要证明未发请求/未计费，可设 `error.charged=false`（或 `error.billable=false` / `definitelyNotCharged=true`）；否则按 `CAPABILITY_PROVIDER_ERROR` 处理，付费保守结算。
- 钩子模块导入失败/入口不存在（当 `hooks.entry` 显式给出时）→ 该适配器被拒，不影响其它。

---

## 5. 成本、额度与账本

- **单位**：一律整数**微元**（`1 元 = 1,000,000 微元`，CNY），禁止浮点累加；换算只在 UI 边界（页面输入元、最多 6 位小数，转整数微元提交）。
- **三档上限**：单任务 `perTaskMicros`、每日 `dailyMicros`（固定 Asia/Shanghai `+480` 分钟的自然日 `YYYY-MM-DD`，不随宿主机时区漂移）、每月 `monthlyMicros`（自然月 `YYYY-MM`）。**默认全部为 0**（等于不允许任何付费花费）。
- **付费适配器**：`cost.billable:true` 的适配器默认 `enabled:false`；必须主人在「能力与额度」卡（或主人控制面接口）显式启用，且三档上限都 > 0、价格已知、估价能匹配，才可能被路由到。未启用/未设上限/价格未知一律发请求前拒绝。
- **一次付费 run 的原子流程**：来源检查（非 owner 无有效一次性授权 → `CAPABILITY_PAID_NOT_ALLOWED`）→ 启用/额度检查 → `estimate()`（失败→`PRICE_UNKNOWN`，超单任务/grant→`BUDGET_EXCEEDED`）→ 在进程互斥 + 账本文件锁临界区内重读账本、校验日/月剩余、**先持久追加 `hold`**（fsync）并落任务文件、必要时写 `consume` → 才调用 `execute` → 按实际 `settle`/`release`。并发争最后余额只能一笔拿到 hold；发请求前失败不得留下未释放 hold。
- **结算/释放/超额**：成功按 `settle` 实际额退差/补记；实际高于预估导致超单任务/日/月或超出授权封顶 → 已发生费用照实入账、任务结果仍返回、`budget.overrun:true` + `overrun` 事件并使后续付费调用被拒直到主人处理：`perTask/grant` 超额需主人 `set` 预算或 `resume`；纯 `day` 次日自动解除；纯 `month` 次月自动解除。主人 `set` 预算在暂停中会自动追加 `resume`（不清已用/历史）。取消/失败：可证未计费才 `release`；不确定按预估结算并标 `unverified:true`；`cancel:'none'` 不取消任务（可能仍会计费）。幂等：同一 `(taskId, kind)` 只一条有效 settle/release。
- **崩溃恢复**：启动时重放 `ledger.jsonl` + `tasks/`；有 hold 无终态的任务标 `unknown` 并继续按预估保留，不自动退款；损坏尾行备份后恢复到最后一个完整行。账本只追加、带哈希链，不含 prompt/媒体正文/密钥/请求头。
- **一次性授权**：主人可为某次任务给 `maxMicros` 封顶短期授权（绑定 adapter + capability，可绑 model，默认 10 分钟，上限由宿主常量约束）；仍受三档上限约束，取最严者；过期/已用/不匹配/超额 → `CAPABILITY_GRANT_INVALID`；只能主人控制面创建（桌宠 CUA「当场允许」按 S7 口径只绑定动作，不记金额账本，见 §10）。
- **可见性**：主人页面「能力与额度」卡显示三档上限/已用/剩余/已占/暂停、已启用的付费适配器、最近脱敏账本；保存/刷新走 `GET/POST /dsh-genzai-sim-agi/api/capabilities/{status,budget,ledger}`，`POST budget` 动作为 `set | grant | revokeGrant | resume`；`POST /capabilities/ledger` 是主人对账（`settle|release|adjust`）；`/capabilities/probe` 只刷新只读健康，不调用 `execute`。
- **只认主人**：上述控制面接口沿用 DSH 鉴权 + 回环 + 同源，并拒绝携带角色/QQ/微信/画画/桌宠等令牌头的请求（403 `CONSOLE_ONLY`）；`home_capability` 没有任何改额/启用/授权动作；角色、子代理、模型均不能修改上限或启用付费适配器。
- **边界（必须向主人写清）**：账本只约束 **GENZAI 受控能力通道**（统一入口、后台文字/听音/发声/画画经内核的调用以及旧工具兼容委托）产生的付费调用。**不等于** DSH 自带对话/压缩/标题的 token 费用上限或 DSH 的费用设置；**管不到**主人自己在 DSH 或其他软件里直接点的消费、也不能阻止本机终端/文件权限者绕过插件直调 API。桌宠通过 CUA 触碰 DSH 付费入口时，只在关键词/动作标签层面尽力拦截并要求主人当场允许，不接金额账本、不是 OS 级/网络级支付隔离（S7 残留风险见 `docs/PET.md` §26）。

---

## 6. 安全、密钥与权限

- **密钥**：manifest 只写引用名（`secrets[].ref`，如 `MINIMAX_API_KEY`）；真实值只在适配器调用时经宿主 `ctx.resolveSecret(ref)`（仅已声明的 ref）读取，不进 manifest、代码、日志、账本、工具返回或页面；状态面只回「已配置/未配置」布尔。旧云端语音的独立凭据文件仍走原 DPAPI 通道，不在新 manifest 里复制密文。
- **禁写**：`secrets` 以外键名像 key/token/secret/password/cookie/authorization 的字符串值会被校验器拒绝；`docs`/`provider.docs` 只允许 http(s) 公开文档链接。
- **权限与闸**：模型适配器只服务主循环；睡眠总闸、角色 profile、自选/意图守卫、工具面在注册期与执行期同源校验；QQ/微信/B站/工作/画画/开发面没有 `home_capability` 注册也没有执行入口。适配器不得绕过这些闸。
- **本地文件/上传**：`readsLocalFiles:false` 的适配器不能拿本地路径；为 true 也只接受受控媒体根内（解析符号链接后仍在根内、拒绝 `..`/UNC/设备路径）。`uploadsUserMedia:true` 的适配器必须由主人在页面明确选择，聊天/来料媒体不会自动上云；云端只用最小必要来源信息。
- **不自动发送**：`externalSend` 恒 `false`；音频/图片/视频/文字结果只回给主循环或作品库，发给谁仍走原发送接口与审批。
- **错误/日志脱敏**：适配器只返回 `{code,error,hint,details(安全字段)}`；原始异常由内核归一为结构化错误并脱敏；日志只记适配器 id/错误码/字段名，不记 prompt 正文或密钥值。
- **软件/桌宠**：不放宽既有硬禁止、先问清单、租约/步数/超时/暂停撤销/审计；不新增自研键鼠；不把电脑操作扩到工作页/QQ/微信。

---

## 7. 软件适配器

- 形状：`kind:'software'`、`origin:'software'`、`cost.billable:false`（不允许进付费账本）、能力 id 形如 `software.<name>`、`access.callers` 可含 `work`/`pet`（含 `pet` 必须带 `computer-gate` 闸）、`requiresLease:true`（涉及桌宠电脑操作的示例）。
- **不会**出现在 `home_capability` 的 `list`/`run` 候选（内核只路由 `kind:'model'` 的 8 个模型能力），**不会**在技能组单开页面；状态可在主人 `GET /capabilities/status` 的 `adapters[]` 看到（kind/origin/health/access/guards）。
- 用途：登记"会什么、依赖什么、需要哪些既有权限/租约、如何只读验活、离线测试放哪、许可/核实证据"；真正执行由工作页或桌宠在既有授权边界内完成（主循环在有租约/审批/审计时通过通用 CUA 流程或已适配的软件工具执行），适配器本身不持有新执行权。
- 示例：`examples/capability-adapters/software.example.notes/`（只返回离线计划，`executed:false`，不触达真实软件）。
- 限制：v1 尚无通用"软件适配器执行器/页面"，新增软件适配器目前主要提供统一登记与校验；要变成真实自动化仍需在既有桌宠 CUA/工作权限边界内接入，且真机项必须单列验收，不拿声明冒充已接通。

---

## 8. 新增一个适配器

**先读**：本节 + 公开示例 + 现有内置适配器的 manifest（如 `src/capabilities/adapters/local.comfyui.paint/manifest.json`）。遵守最小改动：不改内核、不改 `home_capability` 工具面、不加页面。

1. **判定类型**：模型供应商（本地/DSH/云端）→ `kind:'model'`；软件→ §7。
2. **确定能力与模式**：只能挂 §4 的 8 个模型能力，选真实支持的模式/输入输出与上限；不支持的能力不要吹。
3. **建目录**：`src/capabilities/adapters/<id>/manifest.json` + `index.js`（从 `examples/capability-adapters/local.example.offline/` 复制后修改；目录名 = id）。
4. **写清费用**：本地/本地 DSH 免费 → `billable:false`；付费云 → `billable:true`、CNY、官方价目 `pricing[]`（`unitPriceMicros/minChargeMicros/priceSource/pricedAt` 如实填写）、`estimate` 上界口径；真实价格不由本项目代填或猜测，未核实就保持未注册/价格未知，零请求。
5. **凭据只写引用**：`secrets:[{ref,purpose,required}]`；代码中只在发请求前用 `ctx.resolveSecret(ref)`；缺失时健康 `unconfigured`。不写真实密钥进仓库/示例/测试（测试用显式注入的假值，报告只写「已测试用假值」）。
6. **实现钩子**：`health` 只读、`execute` 调真实服务并返回结构化结果/异步状态、`poll`/`cancel` 按能力、付费必须 `estimate` + `settle`；失败给人话 `{code,error,hint}`，未计费才 `charged:false`。
7. **补离线测试**：建议 `scripts/test-<adapter>.mjs`，全离线（fake fetch/spy/临时数据根），覆盖 manifest 合法性、健康三态、参数边界、估结算、脱敏、失败路径；写入 manifest `tests.offline` 并登记 `scripts/tests.manifest.json`（跑 `node scripts/gen-test-manifest.mjs`）与 `scripts/test-audit.mjs`/`audit-test-map.mjs` 的域映射；真机验收项写 `tests.liveChecklist`，不拿离线测试冒充实连。
8. **校验/生成**：
   - `node scripts/test-capability-adapters.mjs --manifest src/capabilities/adapters/<id>/manifest.json` 自查 manifest/入口/测试路径；
   - `node scripts/test-capability-*.mjs` 与你的定向测试；
   - 若改了目录显示名/职责/价格等元数据影响前端，再跑 `node scripts/gen-capabilities.mjs`、`node plugins/dsh-genzai-sim-agi/scripts/build-client.mjs` 与门禁（一般新增适配器无需改内核或前端源码）；
   - 完全重启 DSH 后适配器才会被宿主发现（由主人维护窗口执行，本流程不自动重启）。
9. **真机验收**：在主人维护窗口用小样本验证；付费适配器先在「能力与额度」里由主人设三档上限并显式启用（默认仍 0/关闭），核对账本与供应商账单，失败/未验如实记录。

**好适配器的样子**：小、只做一件事；声明真实；本地优先、云端显式；费用清楚可估可结；错误克制说人话；零密钥外泄；离线可测；单家坏了不影响内核和其它适配器。

---

## 9. 模板、校验命令与示例

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 规范（本文） | `docs/CAPABILITY-ADAPTERS.md` | 正式对外规范 v1 |
| manifest 模板 | `docs/templates/capability-adapter.manifest.json` | 合法骨架，复制到 `src/capabilities/adapters/<id>/manifest.json` 后逐字段改成真实值；默认 `text`/免费/本地/无密钥 |
| 钩子模板 | `docs/templates/capability-adapter.index.js` | 各钩子签名、返回形状与注意事项；未实现时返回明确失败/不可用，不伪装成功 |
| 可运行模型示例 | `examples/capability-adapters/local.example.offline/` | `kind:'model'`、`text`、离线回声、免费、无密钥、无网络/文件；**不在生产发现目录**，不会被真实角色调用 |
| 软件适配器示例 | `examples/capability-adapters/software.example.notes/` | `kind:'software'`，只返回离线计划，声明 `computer-gate`，不执行真实动作、不进入模型能力列表 |
| 校验命令 | `node scripts/test-capability-adapters.mjs` | 默认校验文档章节/模板/两示例/不进生产发现 + 在临时数据根经真实内核 `list`+`run` 免费示例；`--manifest <仓库内路径>` 供新增适配器自查；`--verbose` 看逐条 ✅ |
| 既有内核门禁 | `scripts/test-capability-{adapter-core,budget-core,service,tool-surface,example,origin-credential,render,catalog,map}.mjs` | manifest/路由/额度/工具面/主人控制面/页面状态等回归（见 `scripts/tests.manifest.json`） |
| 旧编辑入口 | —（已退场） | 旧「扩展」页、旧 `extensions/`、`lib/extensions.js`、`/extensions` 与 `/ext/<id>/…` 路由已移除；归档备份与回退见 S8 的 MANIFEST（项目外工作区） |

---

## 10. 测试与限制

**v1 已实现并验证（离线）**
- manifest 严格校验（缺字段/错类型/未知字段/密钥样字符串/坏 pricing 带字段路径）、坏适配器隔离、生产只发现内置目录。
- 路由：本地优先、显式指定不换家、默认不回退付费云、`local-only`/`include-paid` 语义、未知参数 fail-closed、来源守卫与 owner 判定、凭据存在性异步真值。
- 额度：整数微元三档、默认 0/付费默认关、估价上界、原子占额并发（最后一笔只成功一次）、多退少补、overrun 暂停与解除、幂等 settle/release、崩溃持 hold 保留、损坏尾行恢复。
- 结果/错误信封与脱敏、任务记录不落 prompt 正文、`home_capability` 仅 main（QQ/微信/B站/工作/画画/dev 不注册/拒绝）、睡眠/自选/意图守卫。
- 主人控制面：`/capabilities/{status,preferences,budget,ledger,probe}` 角色令牌/QQ/微信等 403；写操作备份+原子写+审计；S8 新增页面「能力与额度」卡（仅调用主人接口）与离线 UI 测试。
- 各能力适配器：S3 文字 DSH/Qwen4、S4 听音（本地 Mirli/audio.cpp CLI + 旧栈回退 + 云端骨架未验）、S5 发声（VoxCPM2 本地说话；唱/歌未配；云端 MiniMax 主/火山备，仅离线）、S6 画画（本地 ComfyUI、DSH H3 桥接，真实宿主调用未验）、S7 桌宠 CUA 护栏与技巧脱敏——各自的离线门禁见 `scripts/tests.manifest.json` 与 `docs/CAPABILITY-MAP.md`。

**限制与未验（不冒充）**
- **配置覆盖**：`config.schema` 目前只作声明与默认值来源，无独立的主人覆盖值持久化（见 §3.2）。
- **流式**：统一工具入口不向角色提供流式返回；长任务用异步 `poll` 整包结果。
- **软件适配器**：无通用执行器/页面；只登记+校验，真实软件操作仍走既有桌宠 CUA/工作边界与授权（v1 限制）。
- **价格/真机**：真实云端付费、各供应商可用性与音质/画质、Qwen4 真机启动、Mirli 各模型真机效果、DSH 生图/H3 真实宿主调用、桌宠真实软件操作等只在主人维护窗口小样本验收；未验项在白名单/报告里如实列「未验/未配置」，不以离线 fake 测试代替。
- **额度边界**：见 §5 末与 `docs/PET.md` §26——不是 OS/网络级支付隔离；DSH 自身的 token 消耗、主人手动在其他软件消费不在本账本内；CUA 关键词拦截可被换说法/坐标点击绕过，未知界面默认禁止但非绝对；充值/付款/购买仍在硬禁止清单。
- **旧数据兼容**：旧工具名 `home_local_text`、`video_cli`、`home_music`、`paint_*` 在兼容期保留并委托/兼容，不删除不改名；旧作品/笔记/语音包/配置只读保留，真实迁移只在主人维护窗口做。
