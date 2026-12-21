# 安卓 App（壳）

> 适用：P57 阶段三（R6–R8）起；P65-R12 加「存到手机」桥、R18 出 1.24.6 壳包（7 条反馈已签收，其余真机项未验）。
> 壳只做三件事：显示电脑上的手机端页面、用系统锁挡住别人、从**你自己的电脑**下载新版壳；
> P65 起多一件「把作品存到手机」（§5.1，只加一个 JS 桥）。
> 界面重做在阶段四；大图/节奏/作品在阶段五；壳不接管网页里的房间。
> 代码：`android/`；构建脚本：`scripts/android/`；静态门禁：`scripts/test-android-shell.mjs`；
> 项目外证据：`_work/P57/R6-build.md`、`R7-build.md`、`R8-build.md`、`_work/P65/R17.md`。
> **P71（1.28.0）**：安卓壳**未改**（权限/导航/自更新/发布不动）；手机「房间里的 ta」完全在现有 WebView 的网页内（透明 WebM/预览/鲸鱼双帧/离线缓存），不新增壳权限；真机 WebView 播放/触摸/性能**未验**（`_work/P71/s11/ACCEPT.md`）。

## 1. 它是什么

- 一个 WebView 外壳，包名 `ai.genzai.mobile`，应用名 **GENZAI**；minSdk **26**（Android 8.0）、
  targetSdk/compileSdk **35**。**在家只要手机和电脑在同一个 Wi-Fi**——壳默认先走局域网，
  **不需要安装 Tailscale**；出门地址（可选，frp/VPS/隧道）在壳设置里填，1.24.6 起**永远先试局域网**，
  主页面打不开再自动切出门地址（不再猜网络类型，Wi‑Fi + 流量同时开也不会选错）；加载时显示原生
  「正在连接 &lt;地址&gt;…」，首帧/完成/出错时隐藏；两条都不通才显示错误页。
- **不是**第六个子系统，也不是第二个客户端协议：它只是把 PWA 装进一个更可信的窗口，
  另外加系统锁与自更新。
- 壳内没有「ta 的房间」界面；网页从电脑加载，改界面只改电脑上的手机端。

## 2. 装之前

1. 电脑：DSH → 系统 → 手机端 → 打开网关（第一次 Windows 防火墙选「专用网络」）。
2. 电脑：生成配对码，记下二维码里的链接（`http://<电脑地址>:3199/m/#pair=…`）。
3. 手机：安装本 App（见 §3），与电脑连同一个 Wi-Fi，或都登录同一 Tailscale。

## 3. 安装

### 3.1 从电脑直接装（推荐给主人自己）

```powershell
# 手机开 USB 调试并连电脑后
adb install -r <数据根>\mobile\app\genzai-<版本>.apk
```

或者把 `genzai-<版本>.apk` 传到手机（数据线/网盘），点开安装；系统会问是否允许
「安装未知应用」，允许一次即可。

### 3.2 构建一个可安装的包

见 §8。debug 包只用于开发自测（`app-debug.apk`），**不会**被自更新端点发出去。

### 3.3 覆盖升级的前提

新版必须用**同一把 keystore** 签名，Android 安装器才允许覆盖安装；签名不同只能先卸载，
卸载会清掉 App 数据（网页里的设备钥匙在 WebView 的 IndexedDB 里），需要重新配对。

## 4. 第一次打开

1. 启动后是原生首启页：输入 `主机:端口`（例如 `192.168.1.23:3199`），或点「粘贴配对链接」
   把电脑上的 `http://…/m/#pair=…` 贴进来，再点「保存并连接」。
2. 如果带配对链接，网页会显示 **6 位码**；和电脑端比对一致后在电脑上点「确认配对」。
3. 配对完成后进入 ta 的房间（网页）。地址只存在这台手机上；换手机要重新填/重新配对。

> 壳只连你保存的那一台电脑：页面导航、网页子资源、下载入口都按 `host:port` 白名单校验，
> 别的 http/https 地址一律拦下（不会偷偷用系统浏览器打开）。

## 5. 壳里的入口

- **壳设置**：**1.24.1 起不再浮齿轮**——入口在网页「我的 → 关于 → 打开壳设置」，
  由 `GenzaiShell.openSettings()` 这条 JS 桥打开原生设置页（浏览器里没有这个桥，会提示去 App）。
  网页加载失败时仍可在错误页点「修改地址」。
  - 局域网地址（在家用；可改，返回后自动重新加载；配对链接也可以在这里重贴）
  - 出门地址（可选：frp / VPS / Tailscale 地址；留空则只走局域网）
  - 自动切换（默认开：Wi-Fi 用局域网，流量用出门地址；局域网打不开自动回退）
  - 系统锁开关
  - 清除网页缓存（**不**清配对、不退出登录）
  - 检查更新
  - 当前壳版本（versionName / versionCode）
- 返回键：先网页后退；退到底弹「要退出 GENZAI 吗？」。
- 网页里的相册选图走系统文件选择器，**不申请**存储权限；网页触发的下载优先走
  **`GenzaiShell` 保存桥**（见 §5.1），桥不可用时才走系统下载器，两者都存到「下载/GENZAI」，
  也都不申请存储权限。

### 5.1 存到手机（`GenzaiShell` 保存桥）

P65-R12 给壳加了**唯一一个** JS 桥：`webView.addJavascriptInterface(SaveBridge(), "GenzaiShell")`。
形状很像 `saveFile`，但为了大文件不一次性进内存，改成**分块写**：

| 步骤 | 页面调用 | 壳返回 | 说明 |
| --- | --- | --- | --- |
| 开始 | `saveBegin(name, mime, size)` | `{ok, code, message}` | 校验来源/文件名/mime/总大小，打开目标 |
| 分块 | `saveChunk(base64)` × N | `{ok, code, message}` | 页面按 48KB 一块（`CHUNK = 48 * 1024`），每块 base64 |
| 结束 | `saveEnd()` | `{ok, code, message}` | 已写字节必须**等于**声明大小，否则判失败并清掉半成品 |
| 放弃 | `saveAbort()` | `{ok, code, message}` | 任一步失败/页面卸载/用户取消时调用，删临时条目 |
| 设置 | `openSettings()` | 无返回值 | 1.24.1 起：网页「我的 → 关于 → 打开壳设置」用这条打开原生设置页 |

**壳侧校验（全部失败只回原因，不抛异常给网页）**

1. **来源**：当前 WebView 的 URL 必须仍是你配置的那台电脑（`GatewayPolicy.isGateway(webView.url, prefs.baseUrl)`）；
   不是就回 `SOURCE`，不落任何文件。
2. **文件名**：非空、≤120 字符、不含 `/` `\` `:`、不含控制字符、不能是 `.`/`..`（`saveNameAllowed`）。
3. **类型**：只认 9 个 mime——`image/png` `image/jpeg` `image/webp` `image/gif`、
   `video/mp4` `video/webm`、`audio/mpeg` `audio/wav` `audio/mp4`；其他回 `MIME`。
4. **大小**：声明 1B–32MB；每块累加**超过声明大小**立即失败；`saveEnd()` 时字节数不等于声明也算
   `SIZE`（防止页面数数和壳写盘不一致）。
5. **分块完整性**：`saveChunk` 的 base64 解不开回 `BASE64`；空块回 `EMPTY`；没有 `saveBegin` 先调
   `saveChunk`/`saveEnd` 回 `STATE`；写盘异常回 `WRITE`。这些情况都会关流并删掉写了一半的文件/条目，
   不会在「下载/GENZAI」留下半截文件。

**保存在哪**

- Android 10+（API 29+）：`MediaStore.Downloads` + `RELATIVE_PATH = "Download/GENZAI"`，
  写入时 `IS_PENDING = 1`，成功后置 0；失败删除该条目。用 MediaStore 是为了**不申请**存储权限。
- Android 8/9（API 26–28）：先试公共目录 `Download/GENZAI`；这两版写公共目录需要
  `WRITE_EXTERNAL_STORAGE`，**壳故意不申请**，所以多数机器会失败并**回落到应用专属外部目录**
  `Android/data/ai.genzai.mobile/files/Download/GENZAI`（`getExternalFilesDir`）。
  回落成功时桥仍返回「已保存到下载/GENZAI」，文件实际位置如上；这条路径**不加新权限**，
  本轮真机未验（见 §14）。
- 重名：MediaStore/文件系统自动改名（同名文件不会覆盖）。

**与网页的配合**

- 壳加载页面时把 `GenzaiShell/<versionName>` 追加到 UA；页面只据此判断「有没有桥」，不探测其他能力。
- 页面优先走桥（作品页的「存到手机」）；桥不存在、返回失败或不是壳环境时，自动回落
  `<a download>`（浏览器下载器，同样落在「下载/GENZAI」），并写本机下载记录。
- 壳**没有**改导航白名单、系统锁、更新通道，也没有新增权限（§12 权限表不变）。

**未验（真机 R18）**：Android 8/9 的公共目录失败→应用目录回落、接近 32MB 的大文件分块、
MediaStore 重名改名、保存中被杀进程是否留残条目。

## 6. 指纹锁

- 默认开。**冷启动**、以及**退到后台超过 2 分钟**再回来时，先让系统验证。
- 优先 `BiometricPrompt`（强生物识别或设备凭据）；系统没有可用的生物识别就退到**锁屏密码**。
- 两个都没有时：明确提示「这台手机没有设置指纹/面容，也没有锁屏密码」，并允许
  **仅本次进入**或**关闭锁**（可在壳设置里重新打开）。
- 关锁要先通过系统验证；验证不过就保持开启。
- **壳不读取、不保存任何指纹/面容数据**：只向系统要一个「通过 / 不通过」的结果。
- 锁的开关存在**本机** SharedPreferences，不写电脑、不写服务端。

> 与计划的偏离：P57 计划书 R7 写「开关存服务端（`mobile.lock.enabled`），手机端『我的』可关」。
> 实际改成**本机开关**，理由：① 电脑离线/锁屏时手机也要能用，服务端开关反而会被旧值卡住；
> ② 锁是「这台手机被谁拿在手上」的问题，存本机更可靠；③ 不需要为它改手机端协议/服务端配置，
> 不会把 P56 的配对/E2EE 面扩大。证据见 `_work/P57/R7-build.md`。

## 7. 更新

### 7.1 电脑侧：构建并发布到数据目录

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/android/build-apk.ps1 -Mode release -Notes "这次修了什么"
# 中文说明建议写进 UTF-8 文件，避免 PowerShell 5.1 命令行参数转码：
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/android/build-apk.ps1 -Mode release -NotesFile notes.txt
```

它会：

1. 从 `package.json` 取版本（`1.16.0` → `versionCode 11600`）；
2. 用 `<数据根>/mobile/app/keystore.jks`（不存在才生成，**绝不覆盖**）签 release；
3. 把 APK 复制成 `<数据根>/mobile/app/genzai-<版本>.apk`；
4. 写 `<数据根>/mobile/app/version.json`（version/versionCode/size/sha256/notes/at）。

### 7.2 手机侧

- 启动加载完页面后会**静默检查**一次；发现新版本只弹一句「发现新版本 x.y.z」。
- 壳设置 → 「检查更新」→ 显示版本与更新说明 → 「下载并安装」。
- 下载到应用私有缓存 → 校验 **SHA-256**（对不上就失败，不打开安装器）→
  FileProvider + `ACTION_VIEW` 交给系统安装器。签名校验由 Android 安装器兜底：
  不是同一把钥匙签的包，系统会拒绝覆盖安装。
- 第一次安装会要求「允许来自此来源的应用」；App 会跳转到对应的系统设置。

### 7.3 更新端点与鉴权

- `GET /m/api/app/version`：只回 `{version, versionCode, size, sha256, notes, at}`，不回路径。
- `GET /m/api/app/download`：只允许 `<数据根>/mobile/app/genzai-<版本>.apk`（文件名白名单），
  大小上限 200MB，`application/vnd.android.package-archive`、`no-store`。
- **无配对也能取**（更新要在锁屏/未登录时也能用），但仍然只收私网/Tailscale 对端、按对端限流
  （版本 120/分钟、下载 20/分钟）。APK 本身不含秘密；签名校验在安装器。
- 旧 APK 留在数据目录可用于回滚（把 `version.json` 指回去并重算 sha256 即可）。

### 7.4 versionCode 规则

`versionCode = major * 10000 + minor * 100 + patch`（`1.16.0` → `11600`；`1.16.10` → `11610`）。
只支持 major 0–9、minor/patch 0–99；超出就报错，不要绕过去——Android 只认 versionCode 大小。

### 7.5 桌面图标更新：APK 与 PWA 是两条路

> P77-FIX2 补：S10 已把仓库里的 LOGO 换成「星汐鲸」，但**已装到手机上的图标不会因为电脑端文件变了就变**。
> 先看手机上装的是哪一种，再按对应那条做。

**A. 你装的是 APK（壳）——桌面图标烤在 APK 里**

启动器读的是 APK 内的 `mipmap-*/ic_launcher*.png` 与
`mipmap-anydpi-v26/ic_launcher{,_round}.xml`（自适应图标），**不是**网关的 `/m/icons/*`。
所以：只刷新网页、只重启 DSH、只更新电脑端文件，桌面图标都不会变；**必须重新构建 APK 并覆盖安装**。

```powershell
cd <本机路径>
# 1) 重新构建 release（版本仍取 package.json；签名用 <数据根>/mobile/app/keystore.jks）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/android/build-apk.ps1 -Mode release -Notes "手机图标换成星汐鲸"
# 2) 手机开 USB 调试连电脑后覆盖安装（同一把钥匙签名，不要先卸载）
adb install -r <数据根>\mobile\app\genzai-<版本>.apk
```

不接 USB 也可以：把 `<数据根>\mobile\app\genzai-<版本>.apk` 传到手机点开安装；
或手机壳里「设置 → 检查更新 → 下载并安装」（同一个包、同一把签名）。
覆盖安装**不会**清 App 数据（地址/锁开关/配对都还在）；只有签名不同才必须先卸载，
卸载会清 WebView 的配对钥匙，需要重新配对。

怎么看还没换：壳「设置」里的当前壳版本。低于含新 LOGO 的构建（P77 之前的包，例如本机
`data/mobile/app` 里最后的 1.28.6）就说明手机上跑的仍是旧 APK，桌面图标当然还是旧的。

**B. 你用的是浏览器「添加到主屏幕」的 PWA —— 图标由系统在添加时缓存**

- 电脑端（含网关）必须已更新；手机浏览器重新打开 `http://<电脑>:3199/m/`。
  `manifest.webmanifest` 与 `index.html` 的图标链接现在都带 `?v=<package.json 版本>`，
  版本 bump 后 URL 会变，系统才会去取新图；网关对带 query 的路径照常命中（200，见 §15）。
- **最稳的做法**：长按旧主屏图标 → 删除；浏览器打开 `/m/` → 菜单「添加到主屏幕」重新添加。
- Android Chrome 的 WebAPK 可能在后台自己刷新图标（不保证立刻、也不保证每台机器都做）；
  iOS 的主屏图标只在「添加」时取一次，**必须删掉重加**。
- 浏览器标签页的 favicon 也可能被浏览器按 URL 缓存；硬刷新（或清站点数据）后再看。

> 本修复轮**没有**构建新 APK、也没有在真机覆盖安装：只改代码/文档/门禁，不写真实
> `<数据根>`、不 bump 版本。真机换图标这一步要等发布步骤重建候选包后再做。

## 8. 工具链与构建

工具链**装在仓库外**（不删任何东西，可重跑）：

```powershell
# 首次（下载 JDK17 / cmdline-tools / platform-tools / platform 35 / build-tools 35.0.0 / Gradle 8.9）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/android/setup-android.ps1

# 每个新 PowerShell 会话
. scripts/android/env.ps1        # 导出 JAVA_HOME / ANDROID_HOME / PATH

# 构建
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/android/build-apk.ps1 -Mode debug
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/android/build-apk.ps1 -Mode release
```

本机实测版本：Temurin **17.0.21.1**、Android SDK **platform 35 / build-tools 35.0.0 /
platform-tools 37.0.3**、Gradle **8.9**、AGP **8.7.3**、Kotlin **2.0.21**。
位置默认 `<本机路径>\`（`jdk-17`、`android-sdk`、`gradle-8.9`），可用环境变量覆盖：
`GENZAI_TOOLS_ROOT`、`GENZAI_JDK_DIR`、`GENZAI_ANDROID_SDK`、`GENZAI_GRADLE_DIR`、
`GENZAI_DL_CACHE`、`GENZAI_DATA_HOME`（数据根）。

构建产物：

- release：`<数据根>/mobile/app/genzai-<版本>.apk` + `version.json`；
- debug：只复制到 `_work/P57/apk/genzai-<版本>-debug.apk`，**不**写 `version.json`。

## 9. 签名与密钥

- 位置：**数据目录**里的 `<数据根>/mobile/app/keystore.jks`、`keystore.pass`、`signing.properties`。
  三者都不进 git（`.gitignore` 已覆盖 `*.jks` / `*.keystore` / `*.apk`，`data/` 整目录也不入库）。
- 口令只在 `keystore.pass` 里，脚本用 `keytool -storepass:file` 读取，不出现在命令行/日志/文档。
  构建脚本用 `Set-Acl` 把这些文件收紧到只有当前 Windows 用户可读。
- **丢了 keystore 就发不出可覆盖升级的包**：只能让主人卸载旧版再装新版（会清 App 数据、需重新配对）。
  备份请按整个 `data/` 一起备份，不要把口令贴到聊天/公开处。

## 10. 卸载

1. 手机系统设置 → 应用 → GENZAI → 卸载（或长按图标卸载）。
2. 卸载会清掉壳的 App 数据（地址、锁开关、WebView 里的设备钥匙），下次要重新配对。
3. 电脑端如果不再用这台手机：系统 → 手机端 → 设备 → 撤销；被撤销的设备联网后会收到签名通知。
4. 只是换新版：**不用卸载**，直接覆盖安装（同签名）。

## 11. 华为 / 小米 / 其他 ROM 注意

- **没有 Google 服务也能用**：生物识别走 `androidx.biometric` + 系统 API，不依赖 GMS；
  但 ROM 自带的「人脸」若只被系统标记为弱生物识别，可能不会出现在强生物识别里——此时用锁屏密码。
- **华为「纯净模式」** 可能拦截侧载 APK：在系统设置里临时关闭纯净模式，或把 GENZAI 加入允许列表；
  安装完可以再打开。HarmonyOS NEXT（纯血鸿蒙）不运行 Android APK，不在支持范围。
- **小米/红米**：首次安装要开「安装未知应用 → 允许来自此来源」；部分 ROM 会做「安全检测」，
  选「继续安装」。省电策略可能杀后台：壳被系统杀掉后重新打开会走**冷启动锁**，消息由电脑端补发。
- 华为/小米的「应用锁/隐私空间」与壳内锁互不影响；建议只开一个，免得两次验证。
- 壳没有后台常驻服务、没有通知权限；杀进程后不会自己拉起，这是刻意的（省电、少权限）。

## 12. 权限

| 权限 | 为什么 |
| --- | --- |
| `INTERNET` | 连主人电脑上的手机网关（局域网 / Tailscale） |
| `USE_BIOMETRIC` | 只向系统询问「通过没通过」，不读取生物数据 |
| `REQUEST_INSTALL_PACKAGES` | 仅用于从网关下载新版壳后拉起系统安装器 |

不申请：存储、相机、定位、通讯录、麦克风、通知、后台服务、开机自启。
明文 HTTP 只为你自己填的 `host:port` 服务（代码层白名单）；Android 的网络安全配置不支持按任意
局域网 IP 开例外，所以 base-config 打开了 cleartext，真正的边界在 `GatewayPolicy` 与子资源拦截。

## 13. 排障

| 现象 | 先查 |
| --- | --- |
| 首启页保存后连不上 | 地址是不是电脑当前局域网 IP？端口 3199？电脑网关开了吗？防火墙？ |
| 网页一直转圈/白屏 | 电脑上 `/m/` 用浏览器能开吗？换 Wi-Fi 后电脑 IP 变了吗（改地址）？ |
| 配对码两边不一致 | 有人在中间或二维码过期；重新生成，别点确认 |
| 锁弹不出来 | 系统里有没有指纹/面容或锁屏密码？华为纯净模式/权限？先点「用锁屏密码」 |
| 想临时不锁 | 锁屏页（无可用系统锁时）或壳设置里关；关锁需要系统验证 |
| 更新检查失败 | 电脑上有没有 `data/mobile/app/version.json`？网关在跑吗？手机和电脑同一网络？ |
| 下载后装不上 | 允许「安装未知应用」；签名不同要先卸载；空间够不够 |
| 华为提示风险/拦截 | 临时关纯净模式；确认 APK 来源是你自己的电脑 |
| 返回键直接退出 | 网页没有可后退的历史；再按一次确认退出 |

## 14. 已知限制（诚实）

1. **真机还没签收**：R6–R8 在本机完成构建与静态/端点测试；安装、锁弹窗、覆盖升级、华为/小米
   ROM 行为要等阶段七 R18 在主人手机上逐项确认。
2. **明文 HTTP**：同家里一样是局域网 HTTP；内容 E2EE，但连接元数据（时间/大小/对端）可见。
   出门走 Tailscale 时传输层另有 WireGuard 加密。
3. **没有推送**：壳没有 FCM/厂商推送；ta 发消息时手机关屏/壳不在前台，要等下次打开由 `sync` 补。
4. **进程被杀**：没有后台常驻，系统回收后重新打开是冷启动（会先锁）。
5. **更新不静默安装**：Android 必须由用户点系统安装器；壳只负责下载、校验、拉起安装器。
6. **锁只管壳**：它不加密电脑上的数据，也不防知道电脑密码的人；手机被 root/解锁后另说。
7. **WebView 由系统提供**：太旧的系统 WebView 可能跑不动新版页面；尽量保持系统更新。
8. **签名密钥在数据目录**：没有硬件密钥；能读你 Windows 账户文件的人能拿到它（已收紧 ACL）。
9. **存到手机只有 9 类媒体、≤32MB**：文档/压缩包等不走桥；超 32MB 的媒体保存失败（桥只保证媒体
   作品）。Android 8/9 上多数会落到应用专属目录而不是公共「下载」，文件管理器里可能看不到
   （真机未验，见 §5.1）。
10. **桌面图标不会自动跟着网页更新**：APK 的图标来自 APK 资源，必须重建后覆盖安装；PWA 的图标由
    系统在「添加到主屏幕」时缓存，需要删除重加或等系统刷新（见 §7.5）。这是系统行为，不是手机端页面能改的。

## 15. 测试与证据

```powershell
node scripts/test-android-shell.mjs      # 静态：权限/明文/白名单/锁/更新/版本/APK
node scripts/test-mobile-app-update.mjs  # 端点：未配对只读/白名单/大小/SHA/限流/路径
node scripts/test-mobile-icon-update.mjs # 图标：/m/icons/* 200+MIME+缓存头+缺失 404；manifest/index 版本参数；尺寸与文件一致（P77-FIX2）
node scripts/test-pwsh-safety.mjs        # 三个 .ps1 的删除/提权静态门禁
```

- `_work/P57/R6-build.md`：工具链版本、debug 构建、APK 大小。
- `_work/P57/R7-build.md`：锁的实现、偏离计划（本机开关）与理由、静态门禁数字。
- `_work/P57/R8-build.md`：端点、签名、version.json、release APK 的 SHA-256。
