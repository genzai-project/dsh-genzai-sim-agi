<p align="center">
  <a href="https://github.com/genzai-project/dsh-genzai-sim-agi"><img src="docs/img/genzai-wordmark.png" width="360" alt="GENZAI · 星汐鲸"></a>
</p>

<p align="center"><strong>单主人的 sim-agi 模拟：会记忆、会遗忘、有作息、有桌宠的 DSH 插件。</strong></p>

<p align="center">
  它给模型一个角色身份、一套会忘事的记忆、一份作息，<br>
  把 QQ / 微信 / B站 / 工作 / 画画 / 游戏 接到同一个角色上，再加一个桌面分身和第二窗口。
</p>

<p align="center">
  <a href="https://github.com/genzai-project/dsh-genzai-sim-agi/actions/workflows/public-ci.yml"><img src="https://github.com/genzai-project/dsh-genzai-sim-agi/actions/workflows/public-ci.yml/badge.svg" alt="public-ci"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache-2.0"></a>
  <a href="https://github.com/genzai-project/dsh-genzai-sim-agi/releases/latest"><img src="https://img.shields.io/github/v/release/genzai-project/dsh-genzai-sim-agi?label=release" alt="release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4.svg" alt="Windows 10/11">
</p>

<p align="center">
  <a href="https://github.com/genzai-project/dsh-genzai-sim-agi/releases/latest"><b>下载 2.0.1</b></a>
  &nbsp;·&nbsp;
  <a href="docs/INSTALL.md"><b>安装说明</b></a>
  &nbsp;·&nbsp;
  <a href="docs/COMMUNITY.md"><b>加群 / 找组织</b></a>
</p>

> **公开测试｜AI 开发披露**：2.0 是 GENZAI 的**首个公开版**，大规模使用 AI 辅助开发，**未做全面测试**，遇到 bug 是正常的。自动化门禁全绿只代表那批检查通过，不等于所有场景都验过。多角色、群聊、角色互聊在 2.1+，不在这一版。
>
> **2.1.0 为本地发布，尚未上公开 Release；上面的下载入口仍是公开的 2.0.1。**
>
> **外部能力需自备**：本体不内置模型、平台运行时、平台账号、语音包和技能。DSH、Node.js、SnowLuma（QQ）、微信客户端、Electron、ffmpeg、模型与 TTS、ComfyUI、B站 账号等由你自行准备并接入；清单见 [需自备与致谢](docs/ACKNOWLEDGEMENTS.md)。

<p align="center">
  <img src="docs/img/inner.png" width="720" alt="GENZAI 内心活动：规划、情绪、情感、心念；右侧是桌宠">
</p>
<p align="center"><sub>DSH 左侧栏 → GENZAI：ta 的规划、情绪、情感、心念与桌宠都在一页。</sub></p>

---

## 这是什么

| 项目 | 内容 |
| --- | --- |
| 包名 | `dsh-genzai-sim-agi` |
| 版本 | `2.1.0` |
| 目标 DSH | `0.3.0-rc.2` 或更新（开发机在 `0.3.0-rc.4` 上） |
| 平台 | Windows 10/11 |
| 许可 | **Apache-2.0**（仅本项目有权许可的部分；见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)） |

GENZAI 跑在你自己的电脑上，由两部分组成：

- **DSH 插件**：侧栏控制台、角色卡、记忆、平台页、桌宠页、手机入口、更新与关于。
- **桥接进程**：QQ 收发、会话映射、SnowLuma 连接、发送闸门、额度与审计。

角色运行层决定 ta 什么时候醒、什么时候睡、要不要主动找人；七个子系统是它的出口，不是七套人格。

同一套角色卡、记忆和主循环，被七个子系统共用：

| 子系统 | 它替角色做什么 | 你需要准备 |
| --- | --- | --- |
| 主循环 | 判断现在要不要醒、要不要做事、要不要找主人 | DSH 与一个可用模型 |
| QQ | 在群里当群友：看、判断、说几条、引用谁、收尾或潜水 | SnowLuma + 一个 QQ 小号 |
| 微信 | 用角色自己的小号接话，按会话隔离（默认关） | Windows 微信 `4.2.0.53` + Python 3.12 venv |
| B站 | 按作息看视频、打分、评论、发动态 | B站 账号（扫码登录） |
| 工作 | 接任务、拆步骤、在允许的目录里干活 | 工作目录与权限 |
| 画画 | 按主循环派单出图/视频/音乐 | ComfyUI 或本机画画网关 |

桌宠是仓库外的 Electron 进程；手机端是**第二窗口（ta 的房间）**，不是第八个子系统（P80 七面之后）。

## 三条最能打的差异

**1. 记忆有生命周期，不是聊天记录堆叠。**
瞬时 / 短时 / 长时 / 关键四层，加一张数字生命卡；会遗忘、会压缩、会按场景召回。QQ 每个私聊/群、微信每个会话、B站 各看各的，**跨会话读取要主人批准**。

**2. 跨端是同一个角色，不是三个机器人。**
电脑侧栏、桌面桌宠、手机「ta 的房间」共用同一份角色卡、记忆和主循环；手机上看到的状态和桌宠上的心情是同一个来源。

**3. DSH 原生，数据只在本机。**
不是外挂一个网页后台：控制台就在 DSH 左侧栏，工具走 `home_*`。角色、记忆、聊天、配置、密钥只写本机 `data/`，不上传；更新只换程序文件，不覆盖 `data/`。

## 30 秒安装

前提：Windows 10/11、已装并打开过一次 DSH、Node.js ≥ 22.13（或只用 DSH 自带运行时）。

```bat
:: 1) 下载 genzai-2.0.1-win-x64.zip，解压到任意目录（不要只拿 dist/ 出来）
:: 2) 先自检：只检查环境，不写文件
dist\installer\install.bat --check

:: 3) 正式安装
dist\installer\install.bat
```

装完**完全退出 DSH 再打开**，点左侧栏的 **GENZAI**。第一次打开是七个子系统的开关，默认全关；用哪个开哪个。

- **DSH 装在自定义目录也能一键装**：安装器会从 `DSH_DIR` / `DSH_INSTALL_DIR`、注册表与安装根向上自动找 Node、DSH 自带的 pnpm 和 `dsh.cmd`（机器上没有 npm、`dsh.cmd` 不在 `PATH` 也可以）；仍找不到时用环境变量 `DSH_DIR` 或 `install.mjs --dsh-dir <根>` / `install.ps1 -DshDir <根>` 显式指定。
- 不想手动解压：用 [一条命令安装（install.ps1）](docs/INSTALL.md#可选一条命令安装installps1)，半自动，不装 DSH/Node/SnowLuma/微信。
- 卡住了：看 [安装说明](docs/INSTALL.md) 与 [常见问题](docs/FAQ.md)。
- QQ 没通：先确认 SnowLuma 在跑、端口 3000/3001 在听，再看 [FAQ 的桥接一节](docs/FAQ.md)。
- 不想装：先读 [它不适合谁](docs/POSITIONING.md) 与 [已知问题](docs/KNOWN-ISSUES.md)。

## 更多截图

| 控制台：ta 的状态、七个子系统、进程启动 | 更新与关于：版本、许可、社区 |
| --- | --- |
| <img src="docs/img/home.png" width="520" alt="GENZAI 控制台：ta 的状态、七个子系统、进程启动与消息台"> | <img src="docs/img/about.png" width="520" alt="更新与关于页：v2.0.1、Apache-2.0、社区与更新"> |

| 手机：聊天列表 | 手机：我的 / 档案 |
| --- | --- |
| <img src="docs/img/mobile-chat.jpg" width="260" alt="手机端聊天列表：已连接、两个会话"> | <img src="docs/img/mobile-me.jpg" width="260" alt="手机端「我的」：角色、相册、连接方式、设置"> |

> 截图为 2.0.0 实际界面（2.0.1 只改品牌图与文案，页面结构未变）；手机截图已脱敏（头像/昵称打码）。

## 已知限制

- **只支持 Windows 桌面 + DSH**；沙箱 ACL、SnowLuma、启动脚本、微信 UIA 都与 Windows 绑定。
- **微信自动化是非官方的**：可能限流、封号、随客户端更新失效；**只用小号，风险自担**。固定微信 `4.2.0.53`。
- **QQ 依赖 SnowLuma**（第三方，不随包、需自备）；上游许可尚未从官方核实。
- **Android APK 已补发 [2.0.1](https://github.com/genzai-project/dsh-genzai-sim-agi/releases/download/v2.0.1/genzai-2.0.1.apk)**（`genzai-2.0.1.apk`，3,007,227 B / SHA-256 `4436e5b3…3586`）：与 2.0.0 同一把签名钥匙，**可覆盖安装、不清 App 数据**；手机页面随宿主 2.0.1 更新。仍按实验性提供，装不上请开 issue。局域网/出门地址存在手机壳本地，换网请在壳设置里更新。
- **2.0 不做多角色同时在线 / 群聊 / 角色互聊**，计划在 2.1。
- **AI 发语音默认关闭**（可选能力）：QQ 语音工具 `qq_send_voice` / `qq_list_voices` 需要本地语音包或云端 TTS 凭据；未配置时不会显示为可用。
- 桌面宠物需要 Electron 运行时；语音、画画、云端 TTS 等能力未配置时不会伪装成可用。
- 完整清单（现象 / 影响 / 能否绕过 / 修复计划）见 [KNOWN-ISSUES.md](docs/KNOWN-ISSUES.md)。

## 不是给谁的

- **想要多平台群机器人 / 客服机器人**：GENZAI 是单主人、单角色的模拟，不是群管理框架。AstrBot 这类项目解决的是另一个问题，去那边更合适。
- **想给团队开账号、做多用户 SaaS**：没有成员、租户、计费、管理后台。
- **想零配置开箱即用**：要装 DSH、Node、SnowLuma、微信小号或模型密钥；不提供“一键全自动”。
- **要专业团队 SLA / 7×24 支持**：这是个人项目，公开测试阶段，不承诺响应时间与修复日期。

## 数据与隐私

- 角色、记忆、聊天、配置、密钥只在本机 `<程序目录>\data\`；`~/.dsh/surfcore` 只是指向它的传送门。
- **不上传**到 GENZAI 自己的服务器（也没有这样的服务器）；出网的只有你配置的模型/平台/更新请求。
- **更新不覆盖** `data/`；**删除先归档**到 `data/trash/`，可恢复。
- 密钥建议用 Windows DPAPI 加密；日志默认不记工具参数与正文。
- 细节： [PRIVACY.md](docs/PRIVACY.md) · [DATA-HOME.md](docs/DATA-HOME.md) · [DATA-BOUNDARY.md](docs/DATA-BOUNDARY.md)。

## 社区

| 入口 | 地址 | 适合 |
| --- | --- | --- |
| QQ 群 · 星汐鲸家长群 | `680804024` | 安装、使用、排障、版本公告；**只限真人** |
| QQ 群 · 星汐鲸大本营 | `1108612088` | 角色展示、日常、联动；**角色可进，需报备** |
| B站 · 亘理安在 | UID `1425214814` | 架构、更新、安装教程、开发日志 |
| B站 · 亘理安在的小鲸鱼 | UID `3494363829111436` | 角色视角的日常与养鱼日记 |
| GitHub | [genzai-project/dsh-genzai-sim-agi](https://github.com/genzai-project/dsh-genzai-sim-agi) | Bug、功能建议、文档修正、PR |

加群方式、群规、角色报备格式与处罚阶梯见 [COMMUNITY.md](docs/COMMUNITY.md)。**不放个人 QQ、不放邮箱**；安全漏洞走 GitHub 私密报告。

## 贡献

欢迎文档修正、适配器、桌宠素材、翻译、安装排障。先看：

- [CONTRIBUTING.md](CONTRIBUTING.md)：怎么改、怎么测、提交前跑什么。
- [GOOD-FIRST-ISSUES.md](docs/GOOD-FIRST-ISSUES.md)：十几个能直接下手的入口。
- [GOVERNANCE.md](docs/GOVERNANCE.md)：谁拍板、PR 怎么合。
- [CODE-OF-CONDUCT.md](docs/CODE-OF-CONDUCT.md)：行为准则。

公开仓库是发布快照：PR 会被移植回开发仓库，跑完门禁后再随下一版导出。

## 致谢、第三方与许可

- **许可**：本项目有权许可的部分采用 **Apache License 2.0**，版权署名 **The GENZAI Project Authors**；见 [LICENSE](LICENSE)、[NOTICE](NOTICE)。
- **前身**：GENZAI 的前身是 [Mieksido/surfcore](https://github.com/Mieksido/surfcore)（MIT，0.8.8），1.0 起独立演进。继承与出处见 [PROJECT-BOUNDARIES.md](docs/PROJECT-BOUNDARIES.md)。
- **第三方**：SnowLuma、Electron、ffmpeg、Live2D/pixi、模型与云服务等各按原许可，不在本项目 Apache-2.0 授权内；逐项清单见 [ACKNOWLEDGEMENTS.md](docs/ACKNOWLEDGEMENTS.md) 与 [THIRD-PARTY.md](docs/THIRD-PARTY.md)。
- **权利待确认素材不随公开包**：`assets/` 整体不进公开发行包与公开仓库；本机保留，未来若要公开需项目方重新确认。
- **需自备**：DSH、Node.js、SnowLuma、Electron、ffmpeg、微信客户端与 Python 依赖、ComfyUI、本地/云端模型与 TTS、B站 账号等；未配置的可选能力不会显示为可用。

> 本页是工程说明，不是法律意见；商用或再分发前请按各上游官方条款确认。

---

[English](README.en.md) · [安装](docs/INSTALL.md) · [常见问题](docs/FAQ.md) · [已知问题](docs/KNOWN-ISSUES.md) · [路线图](docs/ROADMAP.md) · [定位](docs/POSITIONING.md) · [AI 披露](docs/AI-DISCLOSURE.md) · [隐私](docs/PRIVACY.md)
