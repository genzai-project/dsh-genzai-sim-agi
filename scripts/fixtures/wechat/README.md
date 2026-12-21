# 微信契约共用夹具（P73-S1）

这些 JSON 是 Node 桥接（S4/S5/S6）与 Python 小助手（S3）共同的「一条消息长什么样」口径，
也是 `scripts/test-wechat-*.mjs` 的输入。协议正文见 [`docs/WECHAT-PROTOCOL.md`](../../../docs/WECHAT-PROTOCOL.md)，
模块/字段速查见工作区 `_work/P73/CONTRACT.md`。

- **只放样例数据**，不放密钥、真实 wxid、真实聊天正文或本机绝对路径；示例 id 一律带 `_fixture` 后缀。
- **改动要成对**：改字段/默认值/原因码必须同步更新协议文档、`src/wechat/*`、对应测试与 CONTRACT；
  S3 的 Python 单测可直接读取本目录（`health/`、`inbound/`、`send-request/`、`send-result/`、`error/`），
  校验逻辑以 `src/wechat/protocol.js` 为准。
- **运行时不会读这里**；这些文件只进仓库、供测试与联调 mock 使用。

## 目录

| 路径 | 内容 | 对应校验 |
| --- | --- | --- |
| `health/ok-logged-in.json` | `GET /health` 正常响应（协议 v1、微信 4.2.0.53、已登录） | `normalizeHelperHealth` |
| `inbound/*.json` | 入站消息：私聊文字、群 @、群叫名字、群引用、群普通消息、私聊图文+语音+引用 | `normalizeInboundMessage` |
| `send-request/*.json` | 发送请求：文字、文字+引用、图片、表情、语音 | `validateSendRequest` |
| `send-result/*.json` | 发送结果：后台成功、剪贴板兜底成功（多 id + 碰前台）、结果未知、版本不符、需前台被拒 | `normalizeSendResult` |
| `error/*.json` | 标准错误响应：小助手未启动、未登录、版本不符、窗口找不到、账号守卫、需前台被拒、结果未知、限频 | `normalizeErrorResponse` |
| `policy-cases.json` | 策略用例：三名单优先级、群聊 @/名字/引用、自由插话默认关/命中/未中/冷却/限频、requireAt=false | `normalizeWechatConfig` + `evaluateWechatInbound` |
| `split-cases.json` | 分条用例：显式气泡（去空/trim/多条/超限）、空/脏输入、按句/换行/硬切、URL 不拆、emoji 码点、收尾引号 | `splitWechatReply` |
| `limits-cases.json` | 滑动窗口、冷却、每会话/全局限频、每日上限（含到零点的 `retryAfterMs` 约定） | `limits.js` 的纯函数 |
| `config-cases.json` | 配置归一：缺省、脏类型、脏名单、越界夹紧、数字字符串、间隔上下限写反、未知键丢弃 | `normalizeWechatConfig` |

## 约定

- 时间一律 **Unix 毫秒**；夹具基准时刻 `1800000000000`。
- `policy-cases.json`：`configs` 里是 `wechat` 块，`cases[].config` 是键名；
  `options.rngValue` 由运行器包成 `rng: () => rngValue`；`options.state` 深拷贝后传入，`expectState` 校验更新后的状态。
- `split-cases.json`：`expect.ok=false` 时只比 `code`；`expect.ok=true` 时比 `bubbles` 与 `source`；
  `checkJoin:true` 额外校验「去掉空白后拼回 === 原文」，`preserveUrls` 每项必须完整出现在某一条气泡里。
- `limits-cases.json` 的 `daily[].expect.retryAfterMs: "until-next-local-day"` 由运行器用 `msUntilNextLocalDay(now)` 校验，
  不写死时区相关的数字。
- `config-cases.json`：`expectDefaults:true` 与 `DEFAULT_WECHAT_CONFIG` 深相等；`expectSubset` 按深子集比较（数组整体相等）；
  每个用例都检查输出形状（键集）与默认值一致。
