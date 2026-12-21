# AGENTS.md — 在 GENZAI 仓库干活前先读

> DSH 会注入本工作区；这里只写「怎么干活不把东西干坏」。人格/业务/目录/数据见 `roles/`、
> `RULES.md`、`docs/FILE-MAP.md`、`docs/DATA-HOME.md`。

## 0. 开工

先读 `docs/CONTEXT-MAP.md` → `docs/SESSION-BRIEF.md` → `docs/ROUNDS.md`；按地图选读，别整库通读。
**别信会话记忆，信文件。**
改行为/改参数/加能力前，先查治理台账：`docs/DECISIONS.md`（内部资料，不随公开仓库提供）（主人原话 + 修订链）与
[`docs/STANDARDS.md`](docs/STANDARDS.md)（真源清单 + 影响面速查 + 门禁）。
**要写版本/门禁条数/行数这类会变的数字，先看 `docs/PROJECT-STATE.md`**（唯一写处，由生成器产出）——别在别的文档里各写一套。
**新能力/页面/工具先读 [`CAPABILITY-MAP.md`](docs/CAPABILITY-MAP.md)；目标契约见 [`ROLE-RUNTIME.md`](docs/ROLE-RUNTIME.md)（先登记 `src/role-runtime/`）。**

## 1. 铁律

1. 先分析再动手：现象→根因→影响面→修法→验证；分析不到就只读排查。
2. 先算收益再选路线；收益不佳就回退，不因「写了很多」硬撑。
3. 不补屎山；宁可重写 30 行，不在错地基叠 300 行。
4. 不盲目跑探针（`probe:*`、`start*.bat`、会发 QQ/写 `~/.dsh` 的脚本）：先说目的/预期/失败后果。
5. 改完必测：前端 build + ui-build + client-scope + ui-render；桥接/宿主至少 `test-audit.mjs`。
6. 删改必隔离：先备份或 rename 到 `../_work/`；禁止不可逆删除用户数据。
7. 密钥红线：`data/`（bridge/config）与 `~/.dsh` 的 token 不进代码/日志/回复；只写「已配置/未配置」。
8. 行为变了写 `docs/cases/`、更新 `CHANGELOG.md`；目录变了更新 `docs/FILE-MAP.md`。
9. 小步提交，信息写「现象 + 修法」。
10. 删除、发布、对外发送、改用户数据前停下来问。

> **情绪/情感只有现有 `inner-state`（4 情绪 + 8 情感，`src/inner-state.js`）**：**数值只由角色自己用 `home_inner_state` 更新**（趋势同理）；桌宠、页面、宿主的桌宠侧只读 `innerStateService.snapshot(当前运行身份)` 派生心情（`lib/pet-inner.js`），互动事件经主循环 `console-inbox` 交给 ta 自己决定，**不直接写 `inner-state.json`、不调 set-emotion/set-feeling、不另造好感度/第二套情绪表**。见 `docs/CAPABILITY-MAP.md` 桌宠「情绪/情感」行与 `docs/PET.md` §19。
>
> **电脑权限不再 deferred**：P71-S8 已接通 DSH 自带自动电脑操作（CUA），桌宠菜单第 9 个「电脑权限」= 授权租约，授权期间右键双击=立即收回并中止；安全边界见 `docs/PET.md` §21–§22、`docs/DECISIONS.md` D-091/D-092、`_work/P71/s8/ACCEPT.md`/`s9/ACCEPT.md`。**不新增自研键鼠、不扩大硬禁止/先问清单、不绕过租约/审计**；系统键鼠默认关。**`ui-cua` 已由主人明确同意开启**（enabled:true、blockSystemInput:true，所有 DSH 会话可见；桌宠租约 guard 仍只约束 GENZAI；回滚见 SESSION-BRIEF；当前开启，勿自动关闭）。

> **P71/P73 已收口**（仍有未验/未决，不称全量无遗留）：P71 见 `docs/PET.md` §23、`_work/P71/ACCEPT.md`；P73 微信见 `docs/WECHAT.md` §13、`_work/P73/ACCEPT.md`。版本/tag 见 `PROJECT-STATE.md`。
>
> **P74 角色驱动机制重构已收口**（2026-12-19；版本/本地 tag 见 `PROJECT-STATE.md`）：契约 `docs/ROLE-RUNTIME.md`、注册表 `src/role-runtime/`；**改注册表/状态卡/铁律后必须 `node scripts/gen-role-architecture.mjs` 重生成并过 `node scripts/test-role-architecture-delivery.mjs`**（漏登记即红）。验收/回滚见 `_work/P74/{ACCEPT-SELF,ACCEPT,FINAL,RESTART}.md`。
>
> **P76 技能统筹与模型接入已收口**（2026-12-20；版本/tag 见 `PROJECT-STATE.md`）：适配器标准 `docs/CAPABILITY-ADAPTERS.md`；验收/缺口/回滚见 `_work/P76/FINAL.md`。
>
> **P77 已交付本地候选**（2026-12-20；未打 tag/未发布，等主人验收）：六页、同类保护含微信、工具真工具面、B站 名单、状态真值表、三平台统一、手机状态页、星汐鲸 LOGO、ta 文案、Apache-2.0、安装更新引擎；验收 `_work/P77/ACCEPTANCE.md`。

### 1.1 临时目录与删除（2026-12-04 事故后新增，违者视同事故）

11. **PowerShell 脚本禁止用自动变量名当自己的变量**：`$home` / `$profile` / `$pwd` / `$input` / `$host`
    大小写不敏感且 `$HOME`、`$PROFILE`、`$PWD` 是只读自动变量，赋值会静默失败并保留真实主目录——
    2026-12-04 00:03 就是 `$home = Join-Path $base 'p49-watchhd-<guid>'` 赋值失败后
    `Remove-Item -Recurse -Force $home` 删掉了整个 `%USERPROFILE%`（DSH 会话、AppData、工具链全灭）。
    统一用 `$testRoot` / `$tmpDir` / `$workDir`。
12. **临时目录只从 `$env:TEMP` 派生并断言**：
    ```powershell
    $tmpDir = Join-Path $env:TEMP ('genzai-' + [guid]::NewGuid().ToString('N'))
    if ($tmpDir -notlike "$env:TEMP\genzai-*") { throw "临时目录越界：$tmpDir" }
    ```
    删除前先 `Write-Host "将删除：$tmpDir"`；删除只用 `Remove-Item -LiteralPath $tmpDir -Recurse -Force`。
13. **禁止删除用户主目录、`~\.dsh`、`AppData`、`<本机路径>\*` 下的东西**，除非主人当场批准且已备份。
    DSH 的 bash 工具用 `pwsh -NoProfile`，PowerShell profile 里的护栏不会生效——**只能靠脚本自己断言**。
14. **新增/改 `.ps1`/`.psm1`/`.bat`/`.cmd` 必须过静态门禁** `node scripts/test-pwsh-safety.mjs`
    （已接进全量 `test-audit`，提交前单独跑一次更快）：R1 给自动变量（`$home`/`$profile`/`$pwd`/…）赋值；R2 递归删除的目标
    必须是 `genzai-*` 临时目录（附近 15 行内 `-notlike` 断言）且删前打印；R3 递归强删没有
    `-LiteralPath` 一律违规；R4 `format`/`takeown`/`icacls … /grant`。确需例外就写
    `# pwsh-safety-allow: <理由>`——门禁会把豁免清单打印出来，理由空着不算豁免。
    临时目录更省事的写法是 `scripts/lib/safe-temp.ps1` 的 `New-GenzaiTempDir` /
    `Remove-GenzaiTempDir`（派生 `genzai-*` + 断言 + 打印 + 只用 `-LiteralPath`）。

## 2. 结构（别误删）

- `src/` 桥接内核（独立 Node 进程；桥接 `3100` 在跑，但 SnowLuma `3000/3001` 未起时 **QQ 收发不可用**——「桥接在跑」≠「QQ 可用」）；`scripts/` 测试/安装/发布工具链（仍被调用）。
- `plugins/dsh-genzai-sim-agi/` 当前插件；前端源码 `src-ui/`，`lib/client.js` 是生成物。
- `dsh/` agent preset；`state/` 是 junction → `data/state`。
- `data/` 用户数据根（角色/记忆/日志/配置）：**绝不能整删**，不进 git/发布包；位置只由 `src/data-home.js` 解析。
- `_work/`（项目内）是**工作子系统的工作区**（`subsystems.work.allowedRoots` 默认 `_work`，任务在 `_work/tasks/<代号>/`）；开发证据/截图/计划/日志不写这里。
- `assets/deepseek娘.png` 不能删。

### 2.1 手机端 = ta 的房间（P56 第一代已上线；P57 做第二代）

- **定位**：手机端是**第二窗口**（ta 的房间），不是第六个子系统；手机消息进同一条主循环，控制面只白名单（五个既有子系统 + QQ 桥接启停/重启）。
- **准入**：只允许**主人的设备 + 角色**接入；公网对端一律 403（`allowPublicPeer=false` 固定），没有「成员/群成员」这类多人入口。
- **数据**：`data/mobile/`（`server-keys.json`/`devices.json`/`audit.jsonl`/`uploads/`/`outbox/`/`tmp/`）；删整个目录 = 重置配对，不动角色/记忆/聊天记录。`data/mobile/app/`（APK/`version.json`/keystore/口令）**P57-R8 起存在**，不进 git；删它 = 丢掉安卓更新签名钥匙，别为了重置配对去删。
- **P57 已实现（真机签收状态见 `docs/PROJECT-STATE.md`）**：出门连接（`mobile.remote.*`，默认关、只放行 Tailscale 段、公网 403）、
  安卓壳（`android/`，WebView + 导航白名单 + 系统锁 + 自更新）、ta 的房间界面、
  20MB 大图 / 3 秒静默合并 / 画画回图、电脑端四块、1.15→1.16 升级兼容。
  真机清单 `_work/P57/PHONE-CHECK.md`；未签收不写「通过」。
- **2.0 方向（只写方向，不承诺日期）**：多角色同时在线、群聊、角色互聊。

## 3. 前端

- `src-ui/` 不是 ESM：不要 import/export；直接用前面模块的符号。
- 新模块排在 `17-app.js` 之前；只改 `src-ui/*.js`，**不要手改** `lib/client.js`。
- 参数元数据只写 `05-schema.js`；默认值来自 `readDefaults()`。新接口：`handleXxx` → `route(...)` → 纯逻辑模块 + 测试，失败带 `code/error/hint`。
- 网格子卡禁止 `height:100%`；切页保留 `scrollbar-gutter:stable`、顶栏 `min-height:57px`。
- 叫法：**六子系统** = 主循环/QQ/微信/B站/工作/画画（唯一清单 `src/subsystems/catalog.js`）；「视频」「音乐」是技能/能力页，不是子系统；手机端是**第二窗口（ta 的房间）**，不是第六个子系统。开关（不是概览）、内心活动（不是目的）、角色卡、GENZAI；工具用 `home_*`。
- 工具名只认两种前缀：`mcp__genzai__*`（主服务）/ `mcp__paint__*`（画画）；新工具先在 `src/tool-scope.js` 登记再注册（P40-R3 起 `test-mcp-tool-naming` 兜底），名字里不带产品名。规矩见 [`docs/TOOL-NAMING.md`](docs/TOOL-NAMING.md)。

## 4. 常用命令

```powershell
$env:PATH = "<DSH 安装目录>\resources\runtime\primary-runtime\dependencies\node\bin;" + $env:PATH
# 本机实测：<本机路径>
# 换机器看 `$env:DSH_INSTALL_DIR` 下的 `resources\runtime\primary-runtime`。
cd <本机路径>
node plugins/dsh-genzai-sim-agi/scripts/build-client.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-client-scope.mjs
node plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs
node scripts/test-audit.mjs
node scripts/test-pwsh-safety.mjs          # 动了 .ps1/.psm1/.bat/.cmd 必跑（全量门禁也含）
node dist/installer/install.mjs --check
```

## 5. 环境

- 工作区 `<本机路径>`，项目根 `...\dsh-genzai-sim-agi`；DSH 数据 `~/.dsh`。
- git 已初始化（`main`）；`git status` 保持干净，清单从 `HEAD` 生成。
- DSH **0.3.0-rc.4**（Desktop；以 `$env:DSH_INSTALL_DIR` 上级 `resources/runtime/primary-runtime/runtime.json` 的 `desktopVersion` 为准）；用 `DSH_CLIENT_VERSION`/`DSH_APP_VERSION`（不是 `DSH_VERSION`）。
- 桌宠 P71 已收口：`docs/PET.md` §18–§23、`_work/P71/ACCEPT.md`；**不自动重启**；CUA 当前已由主人同意开启（blockSystemInput true，勿自动关闭）。
- 发布：版本/本地 tag 只以 `docs/PROJECT-STATE.md` 为准；**不 push/不发布/不加远端/不出公开包**；`release/install-manifest.json` 按 HEAD 用 `node scripts/release-manifest.mjs` 重生成并 `--verify-ref HEAD` 0 问题。
- `data/bridge.json` 的 token 是 DPAPI 密文；换用户/重装会读不了。改 config/MCP 后要重启 DSH 才生效。
- 桥接 `3100`；SnowLuma `3000/3001`；手机网关 `3199`（代码默认关；本机已由主人开启并配对 1 台）；GUI 端口漂移。新截图/报告写 `../_work/`（项目外工作区），不回 `docs/`；项目内 `_work/` 只给工作子系统用。

## 6. 交付与发布

- 交付 = 代码 + 测试通过 + `docs/cases/` + `CHANGELOG.md` + 回滚路径 + 验证方式 + 逻辑说明；缺一不算完成。
- 编辑会话不 bump 版本、不打 tag、不发布；发布前让主人确认版本/改动/影响面/验证。清单从 git 对象生成（`release-manifest.mjs --verify-ref HEAD` 必须 0 问题）。

## 7. 节奏

- 计划批准后默认每轮停，等 `R<n> 通过`；除主人明确说「连续跑/建目标」才 create_goal。
- goal 不改变安全边界：不可逆删除、发布、改用户数据仍先问。
