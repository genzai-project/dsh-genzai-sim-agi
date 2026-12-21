# 手机端主题包（MOBILE-THEME）

> 适用：手机端「我的 → 外观 → 主题与背景」页（`mobile/pages/appearance.js`）与 `mobile/theme.js`。
> 一句话：**主题包就是一份 JSON，粘贴进去就能换肤**；不写代码、不引用外部资源、只覆盖白名单 CSS 变量。
> 视觉口径见 [MOBILE-UI](MOBILE-UI.md)；会变的数字只看 PROJECT-STATE（内部资料，不随公开仓库提供）。

## 1. 怎么用（主人视角）

1. 手机打开「我的 → 外观 → 主题与背景」。
2. 选一套预设；或把一段主题包 JSON 粘到「主题包」框里，点「导入」。
3. 也可以点「选文件」挑一个 `.json`；只想拿走当前配色时点「导出当前主题」，复制那段 JSON。
4. 导入失败会写清哪一项不对（见 §5 常见错误）。**导入不等于信任**：主题包不能带脚本、链接或外部图片。

给 AI 的用法：把 §4 的提示词模板连同一句「按这份格式给我一套……主题」发给它，拿到 JSON 直接粘贴导入。

## 2. 字段表（顶层白名单）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `version` | number | 否 | 目前只认 `1`；不写按 1 处理 |
| `name` | string | **是** | 主题名，≤ 40 字；不允许 `<` `>` 等控制字符 |
| `colors` | object | 是（至少一个颜色键） | 浅色配色，键见 §3 |
| `colorsDark` | object | 否 | 深色配色；不写的键沿用默认深色 |
| `radius` | object | 否 | `{sm,md,lg}`，整数 0–24（px） |
| `font` | object | 否 | `{sm,md,lg,xl}`，整数 10–20（px） |
| `bubble` | object | 否 | `{max}`，整数 200–600（px，气泡最大宽） |
| `background` | object | 否 | `{color}` 或 `{image}`；`image` 只接受 `data:image/(jpeg\|png\|webp);base64,…`，≤ 4MB |
| `motion` | object | 否 | `{level: 0\|1\|2}`（关/轻/明显）；可带 `fast/base/slow`（0–600ms） |
| `icon` | object | 否 | `{tint}`，图标色调（颜色值） |

- 未知字段：**忽略并提示**，不会因此拒绝整包；未知颜色键同样忽略 + 提示。
- 整个 JSON ≤ 64KB（不含本机背景图；背景图只存本机，不进导出的包）。

## 3. 颜色键（`colors` / `colorsDark` 共用）

| 键 | 变量 | 用途 |
| --- | --- | --- |
| `bg` | `--m-bg` | 页面底色 |
| `surface` | `--m-surface` | 卡片/顶栏底 |
| `surface2` | `--m-surface-2` | 次级底（输入框、分段槽） |
| `overlay` | `--m-overlay` | 浮层底 |
| `text` | `--m-text` | 正文 |
| `muted` | `--m-muted` | 次要文字/时间 |
| `line` / `lineSoft` | `--m-line` / `--m-line-soft` | 描边/分隔线 |
| `accent` | `--m-accent` | 主色（唯一强调色） |
| `accentSoft` / `accentLine` | `--m-accent-soft` / `--m-accent-line` | 主色浅底/浅线 |
| `onAccent` | `--m-on-accent` | 主色上的文字 |
| `ok` / `warn` / `err` | `--m-ok` / `--m-warn` / `--m-err` | 状态色 |
| `okText` / `warnText` / `errText` | `--m-ok-text` / `--m-warn-text` / `--m-err-text` | 状态文字 |
| `dangerSoft` | `--m-danger-soft` | 危险底色 |
| `scrim` | `--m-scrim` | 遮罩（rgba） |

**颜色只认三种写法**：`#rgb`、`#rrggbb`、`rgba(r,g,b,a)`（r/g/b 0–255，a 0–1）。不认 `red`、`rgb()`、`hsl()`、CSS 变量。

## 4. 完整例子

### 例 1：最小可用（只换主色 + 底色）

```json
{
  "version": 1,
  "name": "我的蓝",
  "colors": {
    "bg": "#f3f6ff",
    "surface": "#ffffff",
    "accent": "#3d5afe"
  }
}
```

### 例 2：一整套（浅 + 深 + 圆角/字号/动效/图标）

```json
{
  "version": 1,
  "name": "海盐",
  "colors": {
    "bg": "#eef4f8",
    "surface": "#ffffff",
    "surface2": "#e4eef5",
    "overlay": "#ffffff",
    "text": "#1c2b33",
    "muted": "#5c7480",
    "line": "#c9dbe5",
    "lineSoft": "#dceaf1",
    "accent": "#2b7a9e",
    "accentSoft": "#e1f1f8",
    "accentLine": "#b7dceb",
    "onAccent": "#ffffff",
    "ok": "#2f8f6a",
    "warn": "#a86400",
    "err": "#c1453f",
    "okText": "#24705a",
    "warnText": "#8a5400",
    "errText": "#a83a34",
    "dangerSoft": "#fbe4e0",
    "scrim": "rgba(28,43,51,0.42)"
  },
  "colorsDark": {
    "bg": "#0d161c",
    "surface": "#152129",
    "surface2": "#1d2c36",
    "text": "#e8f2f7",
    "muted": "#a6c0cc",
    "line": "#2a3d48",
    "lineSoft": "#22323b",
    "accent": "#5fb4d8",
    "accentSoft": "#1a303c",
    "accentLine": "#31586b",
    "onAccent": "#07110f"
  },
  "radius": { "sm": 8, "md": 12, "lg": 16 },
  "font": { "sm": 12, "md": 13, "lg": 15, "xl": 17 },
  "bubble": { "max": 420 },
  "background": { "color": "#eef4f8" },
  "motion": { "level": 1 },
  "icon": { "tint": "#2b7a9e" }
}
```

### 给 AI 的提示词模板（复制这一段）

```text
按这份「手机端主题包」格式，给我做一套名叫「<主题名>」的主题，只输出 JSON，不要解释：
- 顶层字段只允许 version/name/colors/colorsDark/radius/font/bubble/background/motion/icon；
- colors 和 colorsDark 用同一组键：bg,surface,surface2,overlay,text,muted,line,lineSoft,
  accent,accentSoft,accentLine,onAccent,ok,warn,err,okText,warnText,errText,dangerSoft,scrim；
- 颜色只能写 #rgb / #rrggbb / rgba(r,g,b,a)，不要写颜色名、rgb()、hsl()、var()、url()；
- 对比度要够：正文和背景至少 4.5:1，次要文字至少 3:1；深色要一套单独的值；
- radius 用 0–24 的整数，font 用 10–20 的整数，bubble.max 用 200–600；
- motion.level 只能是 0/1/2；icon.tint 给一个颜色；不要带图片、不要带脚本、不要加未知字段。
风格：<安静/暖/冷/高对比…>；主色想偏 <蓝/绿/粉/橙/黑白>。
```

## 5. 校验规则（导入时逐条查）

1. 必须是 JSON 对象；整个包 ≤ 64KB；`name` 必填且 ≤ 40 字。
2. 任意字符串里出现 `url(`、`expression(`、`@import`、`javascript:`、`<`、`>` → **整包拒绝**。
3. 颜色只认 `#rgb` / `#rrggbb` / `rgba(r,g,b,a)`；颜色键必须在上表白名单里。
4. 数字字段必须在范围内（圆角 0–24、字号 10–20、气泡 200–600、动效时长 0–600）。
5. `motion.level` 只能是 0 / 1 / 2；`background.image` 只认 `data:image/(jpeg|png|webp);base64,` 且 ≤ 4MB。
6. 未知顶层字段/未知颜色键：**忽略 + 提示**（不进主题、不报错）。
7. 导出只写 §2 的白名单字段；导出的 JSON 再导入必须得到同一组变量（`themeVarsOf` 等价）。
8. 运行时只写白名单 CSS 变量（`mobile/theme.js` 的 `COLOR_VARS` / `THEME_VARS`），不写行内 style 属性。

## 6. 常见错误

| 你看到的提示 | 原因 | 改法 |
| --- | --- | --- |
| 不是合法 JSON | 少了逗号/引号，或粘贴的是说明文字 | 只粘 `{` 到 `}` 的部分 |
| 缺少 name | 顶层没有 `name` | 加 `"name": "我的主题"` |
| name 太长 | 超过 40 字 | 缩短名字 |
| colors.accent 不是合法颜色 | 写了 `blue` / `rgb(1,2,3)` / `#12345` | 改成 `#4d6bfe` 或 `rgba(...)` |
| 含不允许的内容 | 某处出现 `url(`、`<`、`javascript:` 等 | 删掉；主题包不允许引用外部资源 |
| motion.level 只能是 0 / 1 / 2 | 写了 3 或 `"light"` | 改成数字 0/1/2 |
| 圆角/字号/气泡超出范围 | 数值太大或太小 | 按 §2 范围改 |
| 主题包太长了 | 超过 64KB（通常是把图片塞进 JSON） | 图片在页面上「选背景图」，不要放进主题包 |
| 未知字段已忽略 | 多了 `author`/`date` 等字段 | 可删掉；不影响使用 |
| 导入后没变化 | 粘贴后没点「导入」，或主题包只写了和默认一样的值 | 点「导入」；至少改 `accent` 或 `bg` |

## 7. 边界与回滚

- 主题只影响**这台手机**；存本机 IndexedDB（`settings`），退出配对会一起清空。
- 「恢复默认外观」回到默认蓝 + 动效轻 + 无背景图；深浅/字号设置不动。
- 背景图压到长边 ≤ 2048、≤ 4MB，只存本机；导出主题包**不带背景图**（换手机要重选）。
- 门禁：`scripts/test-mobile-theme.mjs`（预设/非法包/导出回读/变量白名单）、
  `test-mobile-tokens.mjs`（CSS 只认 token + 白名单 hex）、`test-mobile-composition.mjs`（结构）。
