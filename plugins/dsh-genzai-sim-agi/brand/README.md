# GENZAI 品牌资产 · 星汐鲸（Star-spout Whale）

> 命名来历：名字由 **P77-S10 项目侧（AI lead/阶段代理）** 定名；主人 2026-12-20 复核时明确表示喜欢并确认沿用（`docs/DECISIONS.md` D-112）。

> 原创品牌标识。版权：**The GENZAI Project Authors**（2026）。随项目以 Apache-2.0 授权（以仓库根 `LICENSE` 与 S11 收口后的 `NOTICE` 为准）。
> 本目录只服务 **GENZAI 自己的品牌位**（手机 PWA/Android 图标、DSH 插件图标、桌面侧栏品牌按钮、文档示意图）；不改页面现有设计 tokens，不涉及用户/角色头像与第三方素材。

![GENZAI 品牌总览](brand-sheet.png)

## 设计说明

**一句话：一条圆润的小鲸，把想说的话吹成一颗四角星。**

- **小鲸** = GENZAI 的“模拟 AGI”人格化身：圆滚滚的白鲸身体、上翘的双叶尾鳍、一只蓝眼睛和一张微笑。它不是任何现成产品的标志，也没有使用外部图片。
- **吐出的星** = 鲸鱼喷出的不是水，而是一颗四角星（星汽）；旁边的一枚小圆点是它吐出的第一个字/念头泡——对话、灵感、心跳都在这一口气里。这对应手机端「ta 的房间」的对话场景，也对应“此刻（現在 / GENZAI）在场”。
- **对话气泡**：白色鲸身本身就是一个圆润的“消息气泡”，尾鳍像气泡的小尾巴；不需要再叠一个聊天气泡。旧版“大写 G / 气泡三点 / AG 占位”不再出现。
- **品牌蓝**：`#4D6BFE`。与桌面 `--qbw-brand` 默认蓝、移动端亮色 `--m-accent`、PWA `theme_color` 一致；只画在图标瓦片/品牌按钮上，**不重染整个应用**。
- **扁平、粗壮、少细节**：纯色块 + 单色负形；没有渐变、描边光效或细线。眼/笑在 32px 以下会自然收细，剩下的“白鲸 + 尾鳍 + 星点”剪影仍可辨；推荐最小尺寸 24px（16px 仅用于浏览器 favicon）。

### 构成（512 母版坐标）

| 部件 | 几何 | 说明 |
| --- | --- | --- |
| 瓦片 | 512×512，圆角 120 | 手机/PWA `any`、插件图标、文档主图；maskable/Android 用全出血方/圆底 |
| 鲸身 | 椭圆 cx 232 cy 306 rx 137 ry 93，旋转 −7° | 略斜向上，像正在游过来 |
| 尾鳍 | 粗圆头弧线（宽 58）+ 两片圆润尾叶 | 起始 342,306 → 402,214，向右上扬起 |
| 星汽 | 中心 206,136；外径 41.48；内凹 0.16/0.24 | 四角星；小圆点 300,112 r 7.92 |
| 眼 / 笑 | 圆 164,296 r 15；弧 `M121 326 Q138 340 158 331` | 在蓝底上是负形镂空（`mask`/evenOdd/同色） |
| 位移 | 整体向左 −10（母版坐标） | 让右扬的尾鳍在瓦片里取得视觉居中 |

安全区：maskable 把 glyph 以中心缩放 **0.80**（最远点落在 80% 安全圆内，约 188 < 205）；Android 自适应前景用 108dp 画布、glyph 缩放 **0.1225**（最远点约 30.3dp < 33dp 安全圆半径），背景色 = `@color/icon_bg` `#4D6BFE`；Apple touch 用全出血方形 + 0.80 glyph，由系统圆角裁切；legacy 圆形用 0.85 glyph 的纯圆形底。

## 文件

| 文件 | 用途 |
| --- | --- |
| `genzai-mark.svg` | **主母版**：品牌蓝圆角瓦片 + 星汐鲸（viewBox 512） |
| `genzai-mark-maskable.svg` | 全出血方底（glyph 0.80），PWA maskable / Apple touch 母版 |
| `genzai-mark-round.svg` | 圆形底（glyph 0.85），Android 圆形 legacy / 圆形头像位 |
| `genzai-glyph.svg` | 透明底单色 glyph（`currentColor`，眼/笑真镂空）；给单色/反白/内联场景 |
| `genzai-wordmark.svg` | 横向 lockup（图标 + GENZAI + “星汐鲸 · 模拟 AGI，此刻在场”），仅文档/README |
| `brand-sheet.png` / `brand-sheet.svg` | 总览审图（几档像素尺寸、深色底、圆形裁切、单色） |
| `exports/` | 实际位图导出：`genzai-mark-{512,256,192,128,96,64,48,32,24}.png`、`genzai-mark-maskable-{512,192}.png`、`genzai-mark-round-{512,256}.png`、`genzai-wordmark.png`、`genzai-mark-dark-preview.png` |
| `build-brand.mjs` | 生成器：上面这些矢量 + 所有落地位图/Android XML 都从同一组几何常量派生（需要本机 Edge 做无头栅格化；`--no-raster` 只写矢量/XML） |

### 已落地到哪些品牌位

| 端 | 资源 | 说明 |
| --- | --- | --- |
| 手机 PWA | `mobile/manifest.webmanifest` 的 icons；`mobile/icons/icon-{192,384,512}.png`、`icon-maskable-{192,512}.png`、`apple-touch-icon.png`、`favicon-{16,32,48}.png`、`mobile/favicon.ico`；`mobile/icon.svg` | manifest 逐条写明 `sizes` / `type` / `purpose`（`any`、`maskable` 分开，不混写）；`index.html` 增加 PNG favicon、apple-touch 链接，保留 SVG 可选 |
| Android 原生 | `android/.../res/mipmap-anydpi-v26/ic_launcher.xml` + `ic_launcher_round.xml`（background `@color/icon_bg` + foreground + **monochrome**）；`drawable/ic_launcher_foreground.xml`（108dp vector）；`drawable/ic_launcher_monochrome.xml`；`mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}/ic_launcher.png` + `ic_launcher_round.png`（48/72/96/144/192）；`values/colors.xml` + `values-night/colors.xml` 的 `icon_bg = #4D6BFE`；`AndroidManifest.xml` 的 `android:icon` + `android:roundIcon` | 装到桌面后的图标由启动器从自适应层裁切；`minSdk 26` 下 all-anydpi-v26 优先生效，各密度 PNG 作为 legacy/工具兼容底；Android 13+ 主题图标走单色层（眼为 evenOdd 真镂空） |
| DSH 插件列表 | `plugins/dsh-genzai-sim-agi/icon.svg`、`package.json` 的 `icon` | 同一主母版（64 输出） |
| 桌面侧栏品牌按钮 | `src-ui/17-app.js` 的 `brandGlyph`（内联 SVG）+ `src-ui/console.css` 的 `.qbw-brand-mark .qbw-brand-glyph` | 沿用 S3 的 `<button class="qbw-brand-mark" data-brand-refresh="1">`：同一刷新事件、同一 30px 热区、hover/focus/disabled；只把按钮里的“AG”文字换成白色单色 glyph（24px），底色仍取 `--qbw-accent`/`--qbw-brand` |

> 新 LOGO 只替换品牌图标/品牌位，不改桌面或手机的既有配色、间距与组件 tokens。

## 使用边界

- ✅ 可以用完整母版、单色 glyph、做圆形/方圆/主题单色裁切；可放在深色或浅色底上（瓦片自带蓝底）。
- ✅ 在 24px 及以上的品牌位使用；更小（如 favicon 16px）可以接受，但别期待看清微笑。
- ⚠️ 不要拉伸变形、旋转、改色、加阴影/渐变/描边、拆出单独部件当其它图标；不要放在低对比花底上（单色 glyph 请保证与底有足够对比）。
- ❌ 旧“大写 G / AG / 气泡三点”图标已退役，不要再引用；`ic_stat_pet.xml`（桌宠悬浮通知小图标）与 `ic_shell_settings.xml`（设置页返回箭头）是**功能图标**，不属于品牌位，保持原样。

## 重新生成

```powershell
node plugins/dsh-genzai-sim-agi/brand/build-brand.mjs            # 写矢量/XML + 位图（需要 Edge）
node plugins/dsh-genzai-sim-agi/brand/build-brand.mjs --no-raster # 只写 SVG/Android XML
```

改形状只改 `build-brand.mjs` 顶部的 `GLYPH` 常量与 `markSvg/maskableSvg/roundSvg`；`17-app.js` 里的内联 glyph、`mobile/icon.svg`、Android vector/PNG 都是同一组数的派生。改完请跑 `node scripts/test-p77-s10-mobile-brand.mjs`。
