# 安装与更新（Windows）

> 适用：**GENZAI 2.0.0**（首个公开版）。只支持 Windows 10/11 + DeepSeek Harness（DSH）。
> 装之前先看：[已知问题](KNOWN-ISSUES.md) · [常见问题](FAQ.md) · [它不适合谁](POSITIONING.md)。
> 本文只写用户要做的步骤；开发/发布流程见 [RELEASE.md](RELEASE.md)。

## 0. 先确认这三件事

| 需要 | 怎么确认 | 没有会怎样 |
| --- | --- | --- |
| Windows 10/11 | `winver` | 不支持 macOS / Linux |
| DSH 已安装，并成功打开过一次 | 开始菜单能打开 DSH，能看到主界面 | 安装器找不到 profile，装不进去 |
| Node.js ≥ 22.13，或只用 DSH 自带运行时 | `node -v`；没有也能装，`install.bat` 会用 DSH 自带 Node | 低于 22.13 会直接报错 |

可选、按需准备：

| 能力 | 需要 |
| --- | --- |
| QQ | **SnowLuma**（第三方，去其官方发布渠道下载）+ 一个 QQ 小号 |
| 微信 | Windows 微信 **4.2.0.53**（固定版本）+ Python 3.12 虚拟环境 + 角色自己的小号 |
| B站 | 一个 B站 账号（扫码登录） |
| 桌宠 | Electron 运行时（桌宠页会提示） |
| 画画 / 语音 / 模型 | ComfyUI、语音包或模型服务；不配置就不显示为可用 |

> GENZAI 本体不下载、不打包 SnowLuma、微信、Electron、ffmpeg、模型和语音包。**外部能力需自备**，清单见 [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md)。

## 1. 下载

1. 打开 [GitHub Releases](https://github.com/genzai-project/dsh-genzai-sim-agi/releases/latest)。
2. 下载 `genzai-2.0.0-win-x64.zip` 和对应的 `.sha256`。
3. 校验（可选，推荐）：

```powershell
certutil -hashfile .\genzai-2.0.0-win-x64.zip SHA256
# 与 .sha256 文件里的值逐字比对
```

> 不要只下载 `dist/` 或单个 `install.bat`：安装器要读同目录的 `package.json`、`scripts/`、`plugins/` 和 `src/`。

### 可选：一条命令安装（install.ps1）

不想手动解压再跑 `install.bat`，可以让脚本帮你做。它是**半自动**的：只负责下载、校验、解压、调用安装器；**不装 DSH / Node.js / SnowLuma / 微信**，不请求管理员权限，也不删你的目录。

```powershell
# 1) 只下载脚本本身（不执行任何远端内容）
Invoke-WebRequest -UseBasicParsing `
  -Uri https://raw.githubusercontent.com/genzai-project/dsh-genzai-sim-agi/main/dist/installer/install.ps1 `
  -OutFile .\install.ps1

# 2) 先只检查环境：不联网下载、不写文件
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Check

# 3) 正式安装：默认装到 %LOCALAPPDATA%\GENZAI\<版本>
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

- 换目录：`-Dir "<你的盘符>:\GENZAI"`；指定 profile：`-DshProfile desktop`。
- 离线：把 zip 与 `.sha256` 放同一目录，加 `-FromFile .\genzai-2.0.0-win-x64.zip`。
- 它会核对 Release 里的 `.sha256`，再解压到目标目录并调用 `dist\installer\install.mjs`。**失败时保留已下载的文件并打印路径**；不写 `data/`，目标目录已存在就直接停下（换 `-Dir`，或按 [§8 更新](#8-更新)手动处理）。
- 需要 Windows 10/11 + PowerShell 5.1+；Node.js 用系统的，或 DSH 自带的运行时。

## 2. 解压

解压到**一个你自己能写、路径里没有奇怪符号的目录**，例如 `<你的盘符>:\GENZAI` 或 `C:\Users\<你>\GENZAI`。

不建议：

- `C:\Program Files\`（需要管理员权限，更新会失败）；
- OneDrive 同步目录（更新替换文件时容易被占用）；
- 直接把 zip 里的 `dist\` 拖出来单独放。

解压后目录里应该能看到：

```text
GENZAI\
├── dist\installer\install.bat
├── plugins\dsh-genzai-sim-agi\
├── scripts\
├── src\
└── package.json
```

## 3. 先自检（不写文件）

双击或在终端运行：

```bat
dist\installer\install.bat --check
```

它只检查环境，不写任何文件。重点看：

- 有没有找到 DSH profile；
- Node 版本是否够（系统 Node 或 DSH 自带都行）；
- 3100 / 3000 / 3001 / 3199 是否被占用；
- 有没有旧版插件或旧数据目录。

`--check` 通过再进入下一步。失败时把输出（打码本机路径）带到 [家长群](COMMUNITY.md) 或 [install_help issue](https://github.com/genzai-project/dsh-genzai-sim-agi/issues/new/choose)。

### 3.1 DSH 装在自定义目录 / 没 npm / CLI 不在 PATH

这三种情况的共同点：DSH 需要的东西（Node、pnpm、`dsh.cmd`）都在**DSH 安装目录里**，只是不在 `PATH`。

安装器会按这个顺序自己找：`DSH_DIR` → `DSH_INSTALL_DIR` / `DSH_DESKTOP_DIR` / `DSH_ROOT` / `DSH_APP_PATH`
→ 从每个值**向上遍历**找安装根（`<安装根>\resources\runtime` 那一层）→ 注册表里 `DeepSeek Harness`
卸载项的安装位置 → `Program Files` / `%LOCALAPPDATA%\Programs` 下的常见目录。自动发现落空时，手给一次就行。

**症状一：报“找不到 Node.js”**

```text
[!!] Node.js was not found, including the runtime bundled with DSH.
```

原因：旧候选表只看 `DSH_NODE`、系统 `PATH`、`Program Files` 和旧运行时缓存。DSH 装在
`<你的盘符>:\Deepseek` 这类目录时，Node 在 `<安装根>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`，
一条都不命中。给一次安装根即可：

```bat
:: 1) 环境变量：写安装根（里面有 resources\runtime）
set DSH_DIR=<你的盘符>:\Deepseek
dist\installer\install.bat --check

:: 2) 或者一条命令带过去，不改环境变量
dist\installer\install.bat --dsh-dir <你的盘符>:\Deepseek
powershell -ExecutionPolicy Bypass -File .\dist\installer\install.ps1 -Check -DshDir <你的盘符>:\Deepseek
```

- 写**安装根**最准；写成包目录（`...\resources\app.asar\dsh\node_modules\...`）也认，安装器会自己向上找。
  DSH 自己设的 `DSH_INSTALL_DIR` 就常常是这种包目录。
- 绿色/解压版 DSH 没有注册表卸载项，只能靠 `DSH_DIR` 或 `--dsh-dir`；装过安装版的机器通常能自动发现。
- `--check` 第一段会打印 `DSH 安装根：…`（带版本）；先确认这一行对不对，再做正式安装。

**症状二：报“没有 npm，也没找到 DSH 自带的 pnpm”**

```text
[!!] 没有 npm，也没找到 DSH 自带的 pnpm
```

机器上只装了 DSH、没装 npm 时，安装器会改用 DSH 自带的 pnpm：
`<安装根>\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs`，用同一个 Node 跑。
连它都找不到，说明安装根没认对（回到症状一给 `DSH_DIR`）。也可以自己 `npm install`，再给安装器加 `--skip-deps` 跳过这一步。

**症状三：注册到 DSH 时失败（`dsh.cmd` 不在 PATH）**

```text
[!!] register failed / dsh CLI 不可用 … 已回滚 profile
```

`dsh.cmd` 在 `<安装根>\resources\runtime\cli\bin\dsh.cmd`，DSH 不会把它放进 `PATH`。
安装器解析到它之后会用**绝对路径**调用，并把那个目录临时加进 `PATH`；解不出时仍然会回滚
（这是设计：一次都没物化过就失败退出，不留半截配置）。补上 `DSH_DIR` / `--dsh-dir` 后重跑即可。

## 4. 正式安装

```bat
dist\installer\install.bat
```

它会：

1. 安装 npm 依赖（`postinstall` 会修 `@snowluma/sdk` 的 ESM 问题）；
2. 把 preset / MCP / 插件注册到 DSH profile；
3. 在不存在时从模板生成 `data\bridge.json`，**不会覆盖你已有的配置**。

指定 profile（一般不用）：

```bat
dist\installer\install.bat --profile desktop
```

> `node_modules` 必须是真实目录。如果它是指向旧仓库的 junction，安装器会停下，避免把依赖写进旧项目；删掉链接后重跑。

## 5. 重启 DSH，打开 GENZAI

1. **完全退出 DSH**（不是最小化；托盘里也要退）。
2. 重新打开 DSH。
3. 点左侧栏的 **GENZAI** 图标。

第一次打开是「开关」页：

- ta 的状态（主循环关闭时会显示「正在睡」）；
- 七个子系统开关：主循环 / QQ / 微信 / B站 / 工作 / 画画 / 游戏（默认关、标「实验」），**默认全关**；
- 进程启动：QQ 桥接、B站 调度器、本地语音、桌宠；
- 「ta 自己的事」：自选任务、自主意图。

设置里的 `dsh-genzai-sim-agi` 条目只显示“请从左侧栏打开”，不重复渲染控制台。

## 6. 最小配置（按需）

### 6.1 只开主循环

在「开关」页勾选「主循环」→「启动所选」，然后在「角色卡」里填角色名、设定和模型。不需要 QQ / 微信 / B站。

### 6.2 接 QQ

1. 安装并打开 SnowLuma，扫码登录一个 **QQ 小号**；确认 3000/3001 在听。
2. 在「QQ」页填 SnowLuma 的访问令牌、主人 QQ、允许的私聊/群。
3. 在「开关」页勾选「QQ 桥接」→「启动所选」。
4. 给角色发一条私聊，确认「QQ」页的连接状态变成「已连接」。

配置落在 `data\bridge.json`：

| 字段 | 作用 |
| --- | --- |
| `ownerQQ` | 主人 QQ（只有这个号能触发主人级操作） |
| `allow.private` / `allow.groups` | 允许的私聊/群；空且 `allowAllWhenEmpty=false` 时不会回 |
| `snowluma.accessToken` | SnowLuma 的访问令牌 |
| `dsh.authToken` | 通常留空，由桥接自动发现 |

密钥建议加密：

```bat
node scripts\migrate-config-secrets-dpapi.mjs --yes
```

### 6.3 接微信（默认关，风险自担）

1. 安装 **Windows 微信 4.2.0.53**，登录角色的小号。
2. 建 Python 3.12 venv，装 `wechat-helper\requirements.txt`（不要装系统全局包）。
3. 在「微信」页启动小助手，填账号与三名单。
4. 先只开私聊、只放行自己的号，确认能收发再扩大范围。

> 个人微信自动化**不是官方能力**，可能限流、封号、随客户端更新失效。**只用小号，风险自担**。详见 [WECHAT.md](WECHAT.md)。

### 6.4 接 B站

「B站」页 → 重新扫码 → 登录；然后在「开关」页启动 B站 调度器。作息、名单和额度都在 B站 页配置。

### 6.5 手机（APK）

1. 从同一个 Release 下载 `genzai-2.0.1.apk`。
2. 手机允许“安装未知来源应用”，安装 APK。
3. 电脑和手机在**同一个局域网**（或同一 Tailscale 网络）；电脑端「手机端」页开启网关（默认端口 3199）。
4. 用手机扫描/配对电脑端显示的配对信息；只允许主人的设备接入。

> 手机端是**第二窗口（ta 的房间）**，不是多人入口；公网对端一律拒绝。APK 已构建并签名，但发布前**未做真机复测**，见 [KNOWN-ISSUES.md](KNOWN-ISSUES.md)。

## 7. 常见错误

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 安装器说找不到 DSH / profile | DSH 没装，或从没成功打开过 | 先装 DSH 并打开一次；再跑 `install.bat --check` |
| `Node.js 版本过低` / 语法报错 | 系统 Node < 22.13 | 升级 Node，或只装 DSH Desktop 让它用自带运行时 |
| 3100 被占用 | 已经有一个桥接在跑，或别的程序占了端口 | 先跑 `停止QQ机器人.bat`；仍占用就用 `netstat -ano` 找到占 3100 的进程并关掉 |
| 3000/3001 连不上 | SnowLuma 没起，或没登录 | 打开 SnowLuma 扫码登录；「QQ」页状态卡会显示未连接 |
| `npm install` 卡住 / 报网络错误 | npm 源不可达或代理问题 | 换网络/代理；或设 `npm config set registry https://registry.npmmirror.com` 后重试 |
| 安装器说 `node_modules` 是 junction | 目录是从旧仓库链接过来的 | 删掉该 junction（不是删真实目录），重新解压/安装 |
| 数据目录迁移后读不到 | `data\` 被复制到了错误位置，或 `~/.dsh/surfcore` 指向旧目录 | 看 [DATA-HOME.md](DATA-HOME.md)；`node scripts\migrate-data-home.mjs --verify` 只读检查 |
| 装完左侧栏没有 GENZAI | DSH 没完全重启，或安装没写进当前 profile | 完全退出 DSH 再开；用 `install.bat --profile <你的profile>` 重装 |
| 页面能开但 QQ 不回 | 桥接在跑 ≠ QQ 可用：SnowLuma 没起/没登录/名单为空 | 按「QQ」页三张状态卡逐项排查；看 [FAQ](FAQ.md) 的桥接一节 |
| 微信小助手起不来 | 微信版本不对 / Python 依赖没装 / 没登录 | 固定 4.2.0.53；用 3.12 venv 重装 requirements |
| 安装器说 `Node.js was not found`（DSH 装在 D 盘或自定义目录） | 安装器没认出 DSH 安装根：Node 在 `<安装根>\resources\runtime\…`，不在 PATH | 先 `set DSH_DIR=<DSH 安装根>`，或加 `--dsh-dir <DSH 安装根>`；`--check` 里确认“DSH 安装根”那行，再正式装（见 §3.1） |
| 安装器说没有 npm、也没找到 DSH 自带的 pnpm | 机器上没装 npm，而且没认出 DSH 安装根 | 同上给 `DSH_DIR`；或自己 `npm install` 后加 `--skip-deps` |
| 注册失败 / 找不到 `dsh.cmd`，profile 已回滚 | `dsh.cmd` 在 `<安装根>\resources\runtime\cli\bin`，不在 PATH | 同上给 `DSH_DIR`；补上后重跑安装器会重新注册 |

还有问题：双击 `dist\installer\check.bat` 生成 `诊断报告.txt`（不含令牌明文），按 [反馈模板](../dist/installer/反馈模板.txt) 填，发到家长群或开 issue。

## 8. 更新

### 8.1 应用内更新（发行版安装）

「更新与关于」→「版本与更新」：

1. 点「检查更新」；
2. 有新版本时「下载更新」；下载后会校验大小与 SHA-256；
3. 显示「待完全退出 DSH 后生效」后，**完全退出 DSH**；
4. 下次启动完成替换。

- 校验失败、文件被占用、断网会给出原因，并**自动回滚**到原版本。
- 更新只替换程序文件；`data\`、`config.json`、角色/记忆/聊天不会被覆盖。
- **开发工作区（有 `.git`）不会自动更新**，用 `git pull` 或换新目录。
- 非发行版安装（手动解压、没有安装记录）可能显示“未配置发布源/当前安装不自动更新”，这是如实提示，不是故障。

### 8.2 手动更新（zip）

1. 完全退出 DSH 和桥接（`停止QQ机器人-全部.bat`）。
2. 备份 `data\`（复制整个目录）。
3. 解压新版本到新目录，把旧 `data\` 整个复制过去（或保持同一个程序目录、只替换程序文件）。
4. 在新目录跑 `dist\installer\install.bat --check` → `install.bat`。
5. 重启 DSH。

> 不要用新包的 `data\` 覆盖旧 `data\`；不要删除旧 `data\` 里的角色/记忆/聊天。

### 8.3 回滚

- 应用内：「更新与关于」→「版本与更新」→「回滚」，前提是更新引擎保留了上一版备份。
- 失败自动回滚：更新失败时会自动恢复原版本，并在状态里给 `backupId` 与原因。
- 手动回滚：完全退出 DSH 后，按状态里的备份编号恢复；或直接用上一版 zip 覆盖程序文件（`data\` 不动）。

## 9. 数据在哪、怎么备份

| 内容 | 位置 |
| --- | --- |
| 角色、记忆、聊天、配置、密钥、日志 | `<程序目录>\data\` |
| 插件/桥接配置 | `data\config.json`、`data\bridge.json` |
| 角色卡与记忆 | `data\characters\`、`data\memory\` |
| 手机配对与上传 | `data\mobile\` |
| 删除归档 | `data\trash\<时间戳>\`（可恢复） |
| 导出 | `data\exports\<时间戳>\`（密钥打码） |

- `~/.dsh/surfcore` 与 `state\` 只是指向 `data\` 的传送门，不是第二份数据。
- 备份：完全退出 DSH 与桥接，复制整个 `data\`。恢复就是换回来。
- 搬家/自检：`node scripts\migrate-data-home.mjs --verify`（只读）。
- 细节：[DATA-HOME.md](DATA-HOME.md) · [DATA-BOUNDARY.md](DATA-BOUNDARY.md) · [PRIVACY.md](PRIVACY.md)。

## 10. 卸载

1. 「开关」页停止所有子系统；退出 DSH。
2. 需要保留数据就先复制 `data\`。
3. 删除程序目录（或在 DSH 插件管理里移除本插件，按你的 DSH 版本提供的入口）。
4. 想彻底清空：删除 `data\`（**不可恢复**；先备份）。`~/.dsh/surfcore` 若还在，按 [DATA-HOME.md](DATA-HOME.md) 处理。

---

装好了？下一步看 [FAQ](FAQ.md) 把 QQ/微信/B站 接通，或去 [COMMUNITY.md](COMMUNITY.md) 加群。
