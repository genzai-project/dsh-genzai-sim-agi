# 项目边界：前身、借鉴、依赖与外部模型（PROJECT-BOUNDARIES）

> 一句话：**GENZAI 的前身是 surfcore（MIT）；从本项目起，surfcore 只作为“借鉴项目之一”记录。**
> SnowLuma、桌宠、B站 工具链、本地/云端模型都是**外部依赖**，不是本项目本体。
> 本项目各代 × 其他项目各代的兼容情况见 [COMPATIBILITY.md](COMPATIBILITY.md)。
> 新增借鉴/依赖时改本文件；逐项致谢、版本/许可证据与「需自备」完整清单见 [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md)，第三方声明与保留文件见 [THIRD-PARTY.md](THIRD-PARTY.md)。术语规矩见 `docs/UI-TEXT-RULES.md`，门禁是 `test-terminology`。

## 1. 前身与借鉴项目

| 项目 | 关系 | 借了什么 | 许可 | 在仓库/发布包 | 现状 |
| --- | --- | --- | --- | --- | --- |
| `Mieksido/surfcore`（0.8.8） | **前身 / 主要借鉴** | QQ+B站桥接、角色卡与记忆、控制台、提示词分层、更新链；旧运行期标识 `SURFCORE_*`、`bili-whale-*`、`~/.dsh/surfcore` 仅为兼容保留 | MIT | 否（旧副本已清理，只留许可证据） | 历史；上游 <https://github.com/Mieksido/surfcore>，`v0.8.8` tag → commit `0deb8261afe4c31b3127759ee4de36a1439cf422`；保留副本 `package.json`/`LICENSE` 在 P35 归档 `_work/archive-2026-11-28/reference-projects/surfcore/`；0.x 记录归档在 `_work/archive-2026-11-28/CHANGELOG-surfcore-era.md`（P75-S8 起冷存到 E 盘冷档 `genzai-backup/P75/2026-12-19/_work/archive-2026-11-28/`，见工作区 `_work/ARCHIVED-P75-S8.md`）。逐条继承清单见 [ACKNOWLEDGEMENTS](ACKNOWLEDGEMENTS.md)「前身与传承」 |
| `whale_girl` / `whale-girl-bot`（4.1.8） | 早期参考/工作副本 | 早期 QQ 机器人形态；本轮没有复用其代码 | **AGPL-3.0** | 否（工作副本在 `_work`，R4 进回收站） | 只留来源与许可证据；以后若复用需单独评估 |
| `dsh-bili-whale` | 已并入的旧模块 | B站 养鱼、生物钟、观看历史、调度 | 待核 | 代码已并入 `plugins/.../lib/scheduler.js`、`tools/` | 历史；当前文档不再单独提 |
| `qq-mode-console` | 已并入的旧模块 | QQ 控制台 / `qq-mode` 命名空间 | 待核 | 代码已并入插件 | 历史 |
| `Mieksido/surfpet`（旧第三方桌宠 / feiyu-pet） | 历史外部依赖（可选） | 旧桌宠程序、皮肤、动画 | MIT（旧文档登记） | 否 | **已退役（P66-R1）**：不再使用/不提供下载入口；当前桌宠为仓库内 `pet-app` |
| `tiny-pinyin`（1.3.2） | 已入库第三方 | 汉字→拼音搜索 | MIT | 是（`src/vendor/`） | 保留 |

> 新增借鉴项目的写法：项目名 / 借了什么 / 许可 / 是否入库 / 现状。拿不到许可证据就写“待核”，不臆断。
>
> **“前身”只有一个**：`Mieksido/surfcore`（整个项目从 0.x 线继续，1.0.0 起独立演进）。下表其余项目分别只是「已退役的外部桌宠」（surfpet）、「早期参考」（whale_girl）、「历史上并入的模块」（dsh-bili-whale / qq-mode-console）或「已入库第三方」（tiny-pinyin）；它们**不是** GENZAI 的前身，不能把别人的项目写成自己的。若主人说的“继承的那个项目”不是 surfcore，先按 `_work/P77/fix2/f4/REPORT.md` 的候选表确认，不猜。
> 注意：`whale_girl` 是 AGPL-3.0，和本项目 Apache-2.0 不同；只能作为“参考/出处”记录，本项目没有复制其代码/提示词/素材。第三方 MIT 组件（如 tiny-pinyin、pixi 等）仍按其原 MIT 许可，不因此变成 Apache-2.0。

## 2. 运行依赖 / 联动（不属于本项目）

| 依赖 | 用途 | 许可/分发 | 入口 / 配置 |
| --- | --- | --- | --- |
| DeepSeek Harness（DSH）及 `@deepseek-ai/*` | 宿主、会话、模型路由、工具 | MIT（各自包） | DSH profile 注册；插件随 DSH 加载 |
| Node.js ≥ 22.13 | 运行桥接/脚本 | Node 许可 | 本机运行时 |
| SnowLuma（+ `@snowluma/sdk`、`@snowluma/mcp`） | QQ / OneBot 运行时 | 第三方组件，**不随仓库/发行包分发，需自备**；具体适用许可以其官方发布为准（本次未能从上游核实）；`postinstall` 机械修补本地 `node_modules` 安装副本（只补相对导入 `.js` 扩展名），不进入本仓库 | SnowLuma `3000/3001`；`data/bridge.json` 配 token |
| Electron | 桌宠运行时（可选） | MIT | `data/pet/`；由桌宠安装器下载/检测 |
| ffmpeg | B站 视频/音频处理 | 见其构建许可 | `data/bili/bin/ffmpeg.exe`（可重建） |
| Microsoft Edge | B站 扫码登录（本机浏览器） | 系统组件 | 登录流程按需调用 |
| B站（平台接口） | 动态、评论、直播、观看历史 | 平台服务条款 | `tools/bili.mjs` + `data/bili.config.json` |
| 火山引擎「声音复刻 2.0」 | 云端语音合成 | 商业服务 | `data/state/voice-cloud.json`（DPAPI） |

## 3. 外部模型 / 服务（不属于本项目）

| 模型/服务 | 用途 | 位置 / 端口 | 配置与密钥 |
| --- | --- | --- | --- |
| GPT-SoVITS | 本地音色推理 | `9880` | 本地语音包（`data/voice-*` 或外部目录）；不随包分发 |
| voxd | 本地语音服务 | `8765` | 本地语音包；包内 config / `data/state/` |
| Piper | 本机 TTS 备选 | 由语音路由决定 | 本地包；许可见包内 |
| 火山「声音复刻 2.0」 | 云端 TTS | HTTPS | AppID / AccessKey / 音色 ID；DPAPI 加密 |
| 云端 LLM（DeepSeek 等） | 对话/工具 | 经 DSH provider 路由 | 密钥在 DSH / `data/`；只写“已配置/未配置” |

> 这些都不进发布包；`data/` 本身也不进 git/发布包。

## 4. 兼容与旧路径

- **数据能迁**：prompt v1→39（运行时保 30→39，更老 store 走 `scripts/upgrade-prompt-modules.mjs`）、技巧 v3→v4、记忆 P25、角色卡/人格卡有迁移链；`data/` 是唯一数据根。
- **接口/预设不兼容**：旧 `/api/social`、`/api/slang*`、一代 `qq-chat` 已删；旧版插件不能和本版同时跑。
- **传送门**：`~/.dsh/surfcore` 是历史传送门（只读兼容）；`~/.dsh/genzai` 是新入口（P35-R4 已创建），代码不依赖它。
- **同机**：可以存放两版，但同一时间只能跑一套（QQ 单会话、桥接 3100、预设/工具冲突）；只读检查 `node scripts/check-legacy-runtime.mjs`。
- **不改的运行时标识**：`bili-whale-*` 会话名、`whale-night.json`、`SURFCORE_*` 旧环境变量读取——改了会丢会话/状态，只标“历史兼容”。

## 5. 叫法

| 用这个 | 不要用 |
| --- | --- |
| GENZAI | SurfCore（作为产品名） |
| 前身 surfcore / 借鉴项目 | 前代、本代、当前代（作为项目代际说法） |
| 开关 | 概览、总控台 |
| 内心活动（规划/情绪/情感/心念） | 目的、目的机制 |
| 角色卡 | 人格卡、人设卡 |
| 数据位置 / `data/` | 旧数据目录名（只作传送门/历史） |

历史 case 与归档计划保留当时说法，不追溯；当前代码/界面/文档用右列。

## 6. 维护

- 新增借鉴项目：在 §1 加一行，写清“借了什么/许可/是否入库”；没有证据写“待核”。
- 新增依赖/模型：在 §2/§3 加一行，写清“不属本项目/不随包分发/配置在哪”。
- 术语变更先改本文件与 `docs/UI-TEXT-RULES.md`，再改代码/界面；`test-terminology` 兜底。
