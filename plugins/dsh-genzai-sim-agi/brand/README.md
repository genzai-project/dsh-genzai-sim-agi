# GENZAI 品牌资产 · 水彩鲸（浅蓝渐变底）

> **P79-S10 换图（2026-12-21，主人拍板 B 方案）**：图标母版改为主人提供的水彩鲸插画——
> **浅蓝渐变圆角底 + 整只水彩鲸，居中不裁头**；小尺寸（≤48px）只把整只鲸放大到 87%（不换构图）。
> 旧的「品牌蓝底 + 白色星汐鲸矢量」自本轮起退役，不再作为任何品牌位的底。
> 版权：**The GENZAI Project Authors**（2026）。母版由主人提供、**仅在本项目内使用**；随项目以 Apache-2.0 授权（以仓库根 `LICENSE` 为准）。

![GENZAI 品牌总览](brand-sheet.png)

## 设计说明

**一句话：浅蓝渐变的圆角瓦片里，一只水彩小鲸整只游过来——不裁头、不换构图，小尺寸只放大。**

- **底（瓦片）**：竖向渐变 `#F8FBFF → #DCEBFF`，圆角 = 边长 **20%**（512 母版上是 `rx="102.4"`）。
  浅到深的方向让白肚皮在下半部仍然有边界，整只鲸像浮在浅水里。
- **鲸（主体）**：主人给的水彩原画，**整只居中、不裁头**（喷水、尾鳍、双鳍、白肚皮全保留）。
  - 大尺寸（≥64px）：鲸宽 = 瓦片宽 **80%**；
  - 小尺寸（≤48px）：**只放大到 87%**（86–88% 区间），构图完全不变——24/32px 时鲸身、白肚皮、尾鳍还在，不是一团蓝；
  - maskable：鲸收进 **80% 安全圆**（按剪影最远点 51.9% 宽反算，实际 76%），任意蒙版都切不到鲸；
  - Android 自适应前景：108dp 画布，鲸宽 **62%**（最远点 34.9dp < 36dp 可视圆）。
- **品牌蓝不再上底**：`#4D6BFE` 仍是 App 的强调色（`--qbw-brand` / `--qbw-accent`），
  但图标底改由浅蓝渐变承担；**页面其它设计 token 一个不动**。
- **不做的事**：不加描边/投影/光效、不改色、不加文字、不拉伸、不拆部件；不用旧的白鲸矢量重绘。

### 几何（512 母版坐标，全部由 `build-brand.mjs` 顶部的常量派生）

| 量 | 值 | 说明 |
| --- | --- | --- |
| 瓦片 | 512×512，`rx=102.4` | 圆角 20%；maskable/Apple touch 用全出血方底，圆形用 `r=256` 圆底 |
| 渐变 | `#F8FBFF` → `#DCEBFF`，竖向 | 只画在图标瓦片里，不做页面背景 |
| 鲸内容框 | 995×662（宽高比 1.503） | 从 alpha 母版裁到 `alpha>0` 的框；喷水与尾鳍都算在内 |
| 鲸宽 | 大 80% / 小 87% / maskable 76% / 圆 80% / Android 62% | 由 `RATIO_*` 常量控制 |
| 内嵌位图 | 448×298 | 母版裁框后面积重采样（预乘 alpha）；512 输出时鲸宽 409.6，永远是缩小 |
| 单色剪影 | 同尺寸白色剪影 | `genzai-glyph.svg` 用 `mask-type:alpha` + `currentColor`，外观随文字色 |

安全区：maskable 的鲸最远点 201.9 < 204.8（80% 安全圆半径）；圆形 legacy 213.8 < 256；
Android 前景 34.9dp < 36dp（72dp 可视圆半径）。

## 文件

| 文件 | 用途 |
| --- | --- |
| `genzai-mark.svg` | **主母版**：浅蓝渐变圆角瓦片 + 整只水彩鲸（viewBox 512，内嵌 448px 位图，自包含无外链） |
| `genzai-mark-maskable.svg` | 全出血方底（鲸 76%），PWA maskable / Apple touch 母版 |
| `genzai-mark-round.svg` | 圆形底（鲸 80%），Android 圆形 legacy / 圆形头像位 |
| `genzai-glyph.svg` | 透明底单色剪影（`currentColor`，alpha 遮罩）；给单色/反白/系统着色场景 |
| `genzai-wordmark.svg` | 横向 lockup（新图标 + GENZAI + 原副标题「星汐鲸 · 模拟 AGI，此刻在场」），仅文档/README |
| `brand-sheet.png` / `brand-sheet.svg` | 总览审图：24/48/96/256、明暗底、圆形、maskable、单色、lockup |
| `source/whale-watercolor.png` | 主人原图（972×972，白底）——**只作存证，生成器不用它** |
| `source/whale-watercolor-alpha.png` | **唯一母版**（1024×1024，透明底、白肚皮保留） |
| `exports/` | 位图导出，见下表 |
| `build-brand.mjs` | 生成器：矢量 + 所有落地位图 + Android 资源 + 托盘，全部由上面的常量派生 |

`exports/` 明细：

| 文件 | 说明 |
| --- | --- |
| `genzai-mark-{512,256,192,128,96,64,48,32,24}.png` | 主标各档；24/32/48 是 87% 构图，其余 80% |
| `maskable-{192,512}.png` | 全出血方底（鲸 76%，落在 80% 安全圆内），PWA maskable 位图 |
| `round-{256,512}.png` | 圆形底（鲸 80%），Android 圆形 legacy 位图 |
| `wordmark.png` | 横向 lockup 位图（透明底 860×220），与 `genzai-wordmark.svg` 同源 |
| `dark-preview.png` | 深色底预览（112/64/48/32/24） |
| `genzai-mark-96-small.png` | 桌面侧栏按钮的 data URI 源（96px、87% 构图；30 CSS px 在 2x 屏也锐） |

### 已落地到哪些品牌位

| 端 | 资源 | 说明 |
| --- | --- | --- |
| 手机 PWA | `mobile/manifest.webmanifest` 的 icons；`mobile/icons/icon-{192,384,512}.png`、`icon-maskable-{192,512}.png`、`apple-touch-icon.png`(180)、`favicon-{16,32,48}.png`、`mobile/favicon.ico`；`mobile/icon.svg` | manifest 的 `sizes`/`type`/`purpose` 不变（`any` 与 `maskable` 仍分开）；`icon.svg` 与主母版逐字节一致；favicon 用 87% 构图 |
| Android 原生 | `res/drawable/ic_launcher_{background,foreground,monochrome}.png`（1024/512/512）；`res/mipmap-anydpi-v26/ic_launcher{,_round}.xml` 指向这三层并保留 `<monochrome>`；`res/mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}/ic_launcher{,_round}.png`（48/72/96/144/192）；`values{,-night}/colors.xml` 的 `icon_bg = #DCEBFF` | 自适应三层改成**位图**（旧矢量层 `ic_launcher_foreground.xml` / `ic_launcher_monochrome.xml` 已删，否则 aapt2 同名资源冲突）；`icon_bg` 不再做自适应底，仅作退路/工具取色；`AndroidManifest.xml` 的 icon/roundIcon 不变 |
| DSH 插件列表 | `plugins/dsh-genzai-sim-agi/icon.svg`（64 输出）、`package.json` 的 `icon` | 同一主母版派生 |
| 桌面侧栏品牌按钮 | `src-ui/17-app.js` 的 `brandGlyph`（`<img>` + 96px PNG data URI）+ `src-ui/console.css` 的 `.qbw-brand-mark` | **图标本身就是按钮**：不再铺 `--qbw-accent` 底、不再画白色 glyph；30px 热区、`data-brand-refresh`、hover/focus-visible/disabled、aria/title 全部沿用 S3 |
| 桌宠托盘 | `pet-app/assets/icons/tray.png`（32）+ `tray@2x.png`（64） | Electron 托盘图标，代码 `resize({16,16})`；用 87% 构图 |
| 安装器 | — | `dist/installer/**` 没有任何图标引用（安装器是批处理/PowerShell，不起快捷方式），**无品牌位可换**，本轮不动 |

<!-- release-privacy:allow email-address 不是邮箱：桌宠托盘文件名 tray@2x.png 的 @2x 是分辨率后缀 -->

## 使用边界

- ✅ 可以整只使用主母版、maskable、圆形、单色剪影；可放在浅底或深底上（瓦片自带浅蓝底）。
- ✅ 品牌位建议 **≥32px**；24px 仍能看出鲸身与白肚皮，但喷水/尾鳍会糊；16px 只作浏览器 favicon。
- ⚠️ 不要改渐变方向/色值、不要改圆角比例、不要裁掉喷水或尾鳍、不要把鲸拉大出安全圆。
- ❌ 旧「品牌蓝底 + 白色星汐鲸矢量」已退役；`ic_stat_pet.xml`（桌宠通知小图标）、`ic_shell_settings.xml`（设置页返回箭头）是**功能图标**，不属于品牌位，保持原样。

## 重新生成

```powershell
node plugins/dsh-genzai-sim-agi/brand/build-brand.mjs            # 写矢量/XML + 全部位图（需要本机 Edge）
node plugins/dsh-genzai-sim-agi/brand/build-brand.mjs --no-raster # 只写 SVG / Android XML
```

- 纯本地、**零 npm 依赖**：PNG 解码/裁剪/重采样（预乘 alpha）/编码都是脚本里手写的（Node `zlib`）；
  位图栅格化走本机 Edge 无头截图（`EDGE_PATH` 可覆盖，默认 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`）。
- 改图只改两处：**母版**（`source/whale-watercolor-alpha.png`）或脚本顶部的 `RATIO_* / RADIUS / BG_*` 常量。
- 换母版后 Apple/Android/托盘/桌面 data URI 会一起变；`17-app.js` 里那份 data URI 是**拷贝**，
  需要把 `exports/genzai-mark-96-small.png` 重新 base64 贴回去（脚本不自动改源码）。
- 改完跑：`node scripts/test-p77-s10-mobile-brand.mjs`（P79-S10 已把门禁口径同步到新图：渐变底、maskable 安全圆、Android 三层位图、桌面 `<img>` data URI）。
