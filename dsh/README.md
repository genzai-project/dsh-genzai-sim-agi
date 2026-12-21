# dsh/ —— QQ 仿真模式（DSH agent preset）

> 一句话：**这里不是另一个 AI 模型，也不是一个独立脚本。**
> 它是 DeepSeek Harness（DSH）的 **agent preset**：一段系统提示词 + 工具白名单 + 运行期守卫。
> 桥接创建 QQ 会话时把它挂到普通 DSH 会话上，模型还是 DSH 里配置的那个 DeepSeek 模型。

## 1. 文件

```
dsh/agent-presets/
├── qq-chat/            一代仿真
│   ├── agent.cordis.yml    提示词 + 工具面
│   ├── preset.yml          DSH 里显示的名称/描述/排序
│   └── qq-tool-restrict.mjs 运行期工具守卫
└── qq-chat-v2/         二代仿真（默认）
    ├── agent.cordis.yml
    ├── preset.yml
    └── qq-tool-restrict.mjs
```

`preset.yml` 只是元数据；真正的行为在 `agent.cordis.yml` 的 `persona.prefix`
和工具配置里。`qq-tool-restrict.mjs` 负责在运行期隐藏/拒绝本地工具
（bash、文件读写、进程管理等），防止群友通过 QQ 让模型操作自己的电脑。

## 2. 两代区别

| | `qq-chat`（一代） | `qq-chat-v2`（二代，默认） |
| --- | --- | --- |
| 文本输出 | 按规则自动分条发到 QQ | **只是思考，不自动发送** |
| 发言方式 | 文本协议 + `[SILENT]` | 必须调用 `qq_send_message` / `qq_reply` |
| 看消息 | 桥接推送上下文 | 模型自己调 `qq_get_unread_messages` / `qq_wait_for_messages` |
| 潜水 | 规则判定 | 模型调 `qq_set_wake_config` / `qq_mark_read` |
| 适用 | 旧会话/回滚 | 默认；更可控、更像真人 |

## 3. 一次消息的装配位置

```
QQ → SnowLuma → src/bridge.js
  → DSH session.prompt({ agentPreset: 'qq-chat-v2', ... })
  → DSH 加载 dsh/agent-presets/qq-chat-v2/agent.cordis.yml
  → 模型（DeepSeek）按提示词决定：看/等/回/发表情/收尾
  → 模型调用 mcp__genzai__qq_* 工具
  → bridge.js 发送闸门 → SnowLuma → QQ
```

所以 `dsh/` 管的是「模型在 QQ 里怎么想、怎么说话、能用哪些工具」；
`src/bridge.js` 管的是「消息怎么进出、谁能说话、频率和额度」。
两者缺一不可，但都不是模型本身。

## 4. 第一代没有弃用（别把它当死文件）

`qq-chat` 仍是以下路径的合法 preset，所以**没有移到工作区**：

| 场景 | 用的 preset | 原因 |
| --- | --- | --- |
| `reserved2`（默认二代仿真） | `qq-chat-v2` | 文本只是思考，发言走工具 |
| `chat` / 旧配置的 `agentPreset` | `qq-chat` | 一代行为是“文本自动分条发送”；换成 v2 会导致 chat 模式不发送 |
| 黑话学习 `slang.learnerPreset` | 默认 `qq-chat` | 学习会话只需要读文本，不需要 QQ 发送工具 |
| `socialV2.engine.machinePreset` | 默认 `qq-chat` | 机器/兼容路径的回退 |

如果以后要彻底退役一代，需要同时改 `bridge.js` 的 `PRESET_NAMES`、`chat` 模式、
`learnerPreset`/`machinePreset` 默认值和 UI 的 preset 选项，并补一轮迁移测试；
只删目录会让旧配置在创建会话时直接失败。现在保留是**兼容/回退**，不是忘记清理。

## 5. 安装与生效

> P24 起 MCP 不再注册在 profile 全局层。每个 GENZAI preset 直接列
> `@deepseek-ai/dsh-mcp-client`；`command: !!js process.execPath` + `ELECTRON_RUN_AS_NODE=1`，
> args 从插件 link realpath 推导。普通 DSH 会话不加载，所以不会看到 `mcp__genzai*`；
> 旧的全局区块由 `setup-dsh.mjs` 清理。

`scripts/setup-dsh.mjs` 会把这里的源复制/生成 patch 到 DSH profile：

```powershell
node scripts/setup-dsh.mjs desktop
```

改完 `agent.cordis.yml` 或 `qq-tool-restrict.mjs` 后：

- preset 内容变化：**重启 DSH**（会话创建时才装配）；
- 只是桥接逻辑变化：重启桥接即可；
- 插件前端变化：刷新页面。

`presets/*.patch.yml` 是生成物，不要手改；源在 `dsh/agent-presets/`，
生成脚本是 `scripts/build-agent-preset-patches.mjs`，防漂移测试是
`scripts/test-agent-preset-patches.mjs`。
