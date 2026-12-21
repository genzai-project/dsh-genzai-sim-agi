# src-ui —— 设置页前端源码（模块化，构建后合并成 lib/client.js）

> **不要直接改 `lib/client.js`**：它是本目录 21 个文件按文件名顺序拼接出来的产物。

## 为什么要有这一层

DSH 的客户端插件只能加载**一个**文件（`package.json` 的 `exports["./client"]`），
浏览器侧不能 `import` 兄弟文件。所以「源码模块化 + 产物单文件」是硬约束，
拼接由 `scripts/build-client.mjs` 完成。

## 规则（违反会静默出错）

1. **文件名即顺序**：`01-…` → `17-…` 按字符串排序拼接。新模块必须排在 `17-app.js` 之前，
   因为 `17-app.js` 末尾会收掉 `window.__ModuleLoader__.load({...})` 的括号。
2. **这里不是 ESM**：不要写 `import` / `export`。直接用前面文件已经声明的变量
   （`h`、`useState`、`useEffect`、`api`、`Row`、`Field`、`Btn`…）。
3. **单文件不是合法 JS**：`01-core.js` 打开 ModuleLoader 调用、`17-app.js` 关闭它，
   所以 `node --check src-ui/01-core.js` 必然失败——请检查**产物**：
   `node --check lib/client.js`。
4. **函数声明会提升，`const` 不会**：跨模块引用 `const`（如 `QQ_FIELDS`）时，
   被引用方必须在更靠前的文件里。
5. 改完必须构建：`node scripts/build-client.mjs`；提交前 `node scripts/build-client.mjs --check`
   或 `node scripts/test-ui-build.mjs`。

## 模块地图

| 文件 | 职责 | 主要导出（作用域内） |
| --- | --- | --- |
| `01-core.js` | ModuleLoader 入口、React、API 前缀、进度条、原生浏览、CSS | `ProgressBar`、`browseNative`、`CSS` |
| `02-runtime.js` | 深拷贝、路径读写、`api()`、样式注入、格式化 | `clone`、`getPath`、`setPath`、`api`、`fmtTime` |
| `03-primitives.js` | 通用控件 | `Row`、`Field`、`Kpi`、`KpiStrip`、`DurationInput`、`PercentInput`、`Btn`、`Section` |
| `04-admin.js` | 管理员身份、审计、白/黑名单、平台启动、别名 | `AdminCard`、`WhitelistCard`、`BlacklistCard` |
| `05-schema.js` | **参数目录唯一真相**（`F()` 自动推导单位） | `F`、`QQ_FIELDS`、`BILI_FIELDS`、`QQ_BILI_SHARE_FIELDS`、`INNER_FIELDS`、`QQ_EXTRA_FIELDS`、`WORK_FIELDS`、`MEMORY_UI_FIELDS`、`SKILLS_FIELDS` |
| `06-modals.js` | 更新/兼容/闸门/限额/错误弹窗 | `UpdatesModal`、`ErrorModal` |
| `07-overview.js` | 开关页 + 6 张 KPI | `OverviewTab` |
| `08-inner.js` | 内心活动：规划/情绪/情感 + 七档刻度 | `InnerActivityTab`、`InnerActivityPanel`、`PlanImportance`、`PlanAlarm`、`MoodScaleLegend` |
| `09-qq.js` | QQ 页 | `QQTab`、`GroupPolicyArea`、`ModelSettingsCard` |
| `10-bili.js` | B站 页 | `BiliTab`、`TasteEditor`、`BiliQrModal` |
| `11-persona-memory.js` | 「发声」页（P76-FIX S3 只保留新能力架构：`StatusHero` + 4 张 `voiceCenter` 状态卡 + 云端来源卡〔MiniMax 主用只读 + `VoiceVolcConfigForm` 火山备选新架构配置表单：AppID/AccessKey/音色 ID/资源 ID，走主人接口，只落盘不联网不试音〕+ 本地说话与歌曲说明 + 去「用量与额度」页底部的额度入口；旧语音包/旧云端/旧兼容面板组件已从源码删除，样式在 `console.css` 的 `P76-FIX S3：发声页` 块） | `VoiceTab`、`VoiceVolcConfigForm`、`voiceCapStateLabel`、`voiceCapProviderName` |
| `11b-memory-v2.js` | 四层记忆页：控制台回放/轮次卡/日记/书页+评论 | `MemoryV2Panel`、`ShortRoundCard`、`LongDiaryCard`、`CriticalMemoryPage` |
| `12-tabs-memory.js` | 记忆包装/诊断（旧扩展页已退场） | `MemoryTab`、`DiagnosticsTab` |
| `16z-budget-card.js` | 只在「用量与额度」页正文最末挂一次的主人「能力与额度」卡（仅调用 /capabilities 主人控制面；P76-FIX 起七个技能页不再挂载、槽位已删） | `CapabilityBudgetCard` |
| `13-characters.js` | 角色卡六维 | `CharactersTab` |
| `13b-skills.js` | 技巧库（单页；群友版提示词作为只读系统示例） | `SkillsTab` |
| `14-token.js` | Token 额度页 | `TokenTab` |
| `15-pet.js` | 桌宠页 | `PetTab` |
| `16-security.js` | 安全与隐私中心 | `SecurityTab` |
| `16c-about.js` | 更新与关于：两栏、更新记录、项目信息 | `AboutTab` |
| `16d-work.js` | 工作页（只读状态 + 详细设置） | `WorkTab` |
| `16e-params.js` | 参数中心：About 底部折叠、全局搜索、原始树 | `ParameterCenter`、`AboutParamsFold` |
| `17-app.js` | 主组件、5 组导航、`apply()`、参数深链 | `QQBIliWhaleSection`、`apply`、`NAV` |

## 常用命令

```powershell
cd plugins/dsh-genzai-sim-agi
node scripts/build-client.mjs            # 构建
node scripts/build-client.mjs --check    # 校验产物是否最新
node scripts/test-ui-build.mjs           # 契约测试（同步 + 标记 + 命名）
```
