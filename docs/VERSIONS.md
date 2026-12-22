# 版本号规则（VERSIONS）

> 单一真相：**根 `package.json` 的 `version`**。插件 `plugins/dsh-genzai-sim-agi/package.json` 必须与它相同；
> 代码里不许硬编码版本（`index.js` 从 package.json 读）。
> 门禁：`node scripts/version.mjs check` + `node scripts/test-version.mjs`。
> 最后更新：2026-12-22（P80：2.1.0 本地发布；仓库未配远端，未 push、未建 GitHub Release；条目见 §3.24；当前版本号只看 `PROJECT-STATE.md`）

## 1. 怎么加

| 改动 | 加多少 | 例子 |
| --- | --- | --- |
| 修 bug、小改文案、只改文档 | **+0.0.1** | 1.0.0 → 1.0.1 |
| 新增一个功能（能被用户看到） | **+0.1.0** | 1.0.1 → 1.1.0 |
| 一次很大的更新（很多新功能/结构变化） | **+1.0.0** | 1.1.0 → 2.0.0 |

先把 CHANGELOG 写好，再 bump：

```powershell
node scripts/version.mjs bump patch   # 小修
node scripts/version.mjs bump minor   # 新功能
node scripts/version.mjs bump major   # 大更新
node scripts/version.mjs check
```

## 2. 发布（本阶段起由开发会话执行，经主人同意）

1. CHANGELOG 顶部写 `## [x.y.z] - 日期` 小节（人话说明这一版改了什么）。
2. `node scripts/version.mjs bump <kind>`；它同时改根/插件 `package.json`、README 顶部版本，并在 CHANGELOG 顶部留一节。
3. `node scripts/release-manifest.mjs`（从 HEAD 生成清单）。
4. `git add -A && git commit -m "chore(release): vx.y.z"`。
5. `node scripts/version.mjs tag`（打 `vx.y.z`）。
6. （可选）生成 `release/genzai-x.y.z.zip`。**P60-R15 起 `make-release-zip.mjs` 已隔离到
   `../_work/P60/quarantine/`**（B 类疑似被取代，不删）；R18 收口前若要出 zip，先把它恢复回 `scripts/` 再跑。
7. 把 zip 传到网盘；用户放进 `updates-inbox/` 后在「更新与关于」点安装。

> 1.0.x–1.17.x 的逐版结论（含 §3「两个已知事实」与 §3.1–§3.8）已归档：
> 见 [`archive/VERSIONS-history.md`](archive/VERSIONS-history.md)；本页只留当前几条结论。

## 3. 两个已知事实（别踩）

- **1.0.0 在 CHANGELOG 里有两个小节**（历史）：`2026-11-07`「首个独立版本」与 `2026-11-21` P15 收口后的正式发布；
  时间线按「日期 + 标题」区分，不合并。
- **旧的 `0.8.9`**（`~/.dsh/plugins/surfcore`）已移除；旧本地仓库副本已在 P17-R2 删除，需要旧版从 GitHub 拉，不参与版本号。
- 其余旧结论（1.0.x–1.17.x 的逐版范围/未验/发布边界）见归档文件。

## 3.9 1.18.0（P59 手机端升级 + 多角色运行，2026-12-09；R22 已 bump，重启核实通过）

- **范围**：① 手机资料/头像/对外昵称/签名/资料页 + `profile.json`；② 手机 IndexedDB v2 设备钥匙加密缓存
  （每角色 1000 条 / 50 图）+ 离线只读 + 控制台单一广播出口；③ 多 QQ 通道（每号一条 WS、`qq:<uin>:…` 键迁移、
  工具按 key→通道→角色、每通道人格/自我身份、电脑通道卡/手机徽标）；④ B站 账号唯一主人 + `bili_cli` 写授权；
  ⑤ 画画每角色会话/作品归属 + 旧作品回填；⑥ 群聊（房间/成员/设置/拒绝码/投递/记忆/手机+电脑界面）；
  ⑦ 四页折叠卡/滑框 + 记忆瞬时真实数字。
- **兼容（1.17.0 → 1.18.0）**：
  - 手机：已配对设备不重配；协议仍是 `v:1`（只加动作/字段）；旧 v1 明文缓存逐条重加密、失败不删库；
    旧网关缺 `/m/shared/cache-crypto.js` 时缓存降级、在线聊天不受影响。
  - QQ：没有角色填 `profile.qq.account` 且只有一个号时，自动按「老用户」映射回主通道（行为同 1.17.0）；
    旧会话键 `private:`/`group:` 仍可解析，启动迁移先备份、幂等；删掉 profile 号即回单通道。
  - B站：`bili.accountControl` 全 false = 所有角色都能写（等同 1.17.0）；无人设置归属时回退「当前角色可写」。
  - 画画：旧作品没有 `characterId` → 显示「未归属」，回填脚本默认 dry-run，确认后才 `--apply`（写前备份）。
  - 群聊：`data/mobile/groups.json` 不存在 = 没有群（首次访问懒建）；删掉即回无群。
  - 当时工具代际仍 **7**（只加参数/动作，不加工具）；旧主循环会话不用重建。
- **状态（R21）**：代码/测试/文档/case/门禁/清单就位；全量 **633/633**；UI 六件（render 359）；
  `test-pwsh-safety` 0；installer `--check` 0；清单按 HEAD 重生成 0 问题；**版本 bump 与一次重启在 R22**；
  本版**不 tag、不 push、不出安装包**。
- **三条诚实限制**：① P59 手机全部「代码级通过、重启/真机待验」（`_work/P59/PHONE-CHECK.md`）；
  ② QQ 真双号未验（mock 通过）、允许/拒绝名单仍全局；③ B站 真写请求未发、画画旧作品按名字唯一匹配回填。

## 3.10 1.19.0（P60 地基修正 + 能力框架，2026-12-09；R18 已 bump，本地 tag `v1.19.0`）

- **范围**：① 看护告警（`gate:'health'`、60s 探针、连续 3 次才报、10 分钟不重复、断 60 分钟升级一次、恢复自动消警、
  **绝不自动拉起**、控制台横幅 + 手机 toast）；② 桥接拆三块（`bridge.js` 8,524 → 6,151 行；
  console-boot / send-chain / channel-health；唯一出口 + 依赖方向 + `/api/status` 72 字段门禁）；
  ③ 运行身份单指针（fleet 真源 + current 镜像 + 唯一解析/写入口 + 一次性迁移 + dry-run 回滚）；
  ④ 界面（顶栏运行身份胶囊 / 四页去横条 / 提示词卡默认展开双栏滚 / 工具开关网格）；
  ⑤ 能力框架（目录真源 + 通用渲染器 + 「文字」「音乐」迁移并删旧实现 856 行 + C8 对照）；
  ⑥ 工程债（测试域规矩、孤儿脚本 A/B/C、`test-script-index`、git 本地镜像 + 收口「镜像 + tag」）。
- **兼容（1.18.0 → 1.19.0）**：
  - 单角色：行为逐字不变（40 字段比对）；`fleet.json` 缺失/损坏 → 回退 `current.json`；
  - 桥接：对外 API、`/api/status` 字段、日志文案不变；`bridge.lock` 仍只由桥接进程写；
  - 手机：协议 `v:1` 不变，新增 `action:'health'` 旧壳会忽略；已撤销设备新增「彻底移除」（只删 `revokedAt>0`，写前备份）；
  - 当时工具代际仍 **7**（本版不加工具、不加参数）。
- **门禁**：**第一轮全量 641/644**（三条红 `test-token-budget` / `test-service-wiring` / `test-mode-simplify`
  已修并逐个复跑通过）；**第二轮全量未跑**（主人叫停，一轮 >1.5h）——**没有「644/644」这个实测**，
  最终数字等 P61-R20 全量重跑，条数口径看 `PROJECT-STATE.md`；UI 五件（`test-ui-render` 387）；
  `test-pwsh-safety` 0；清单 0 问题。
- **三条诚实限制**：① 手机「彻底移除设备」未真机点验；② 桥接第二波（≈2,000 行，目标 ≤4,000）顺延下一计划；
  ③ 视频页能力未迁（6 条缺口见 `_work/P60/R14.md`）。

## 3.11 1.20.0（P61 标准落地 + 地基收尾，2026-12-10；R20 已 bump，本地 tag `v1.20.0`）

- **范围**：① 治理台账（`DECISIONS` 59 条、`STANDARDS`、两条门禁）；② 文档收敛（22 条矛盾清零、
  `archive/`、`SESSION-BRIEF` 6.1KB、`ROUNDS` 16KB、`PROJECT-STATE` 唯一数字真源）；③ 门禁提速
  （自动发现 manifest、8 路全量 113.3s、90s 超时、快/定向/全量分层、断言基线只增）；
  ④ 单一真源（`config-defaults` + `gen-config-example` + `gen-capabilities`）；⑤ 主循环在线
  （`waiting` + 60 秒看门狗）；⑥ 桥接第二波（6,151 → 3,828 行）；⑦ 视频页迁移（C8 28 场景全等）；
  ⑧ 前端视觉（规范 + token + 对称门禁）；⑨ 历史 tag 补齐（v1.0.1–v1.19.0）+ 发布演练。
- **兼容（1.19.0 → 1.20.0）**：单角色行为不变；`/api/status` 72 字段不变；手机协议 `v:1` 不变；
  当时工具代际仍 7；桥接写盘仍走原子写 + 备份；示例配置由代码默认值生成（`qq.maxWakeChars` 对齐 60000）。
- **门禁**：全量 **654/654**（8 路约 2 分钟，R20 实测；单条 90s 超时）；UI 五件（`ui-render` 388）；
  `test-pwsh-safety` 0；`install --check` 0；清单 0 问题；本地 tag 31 个（v1.0.0–v1.20.0）。
- **未验**：重启后窗口内效果（主循环在线 / 桥接六块 / 视频页 / 视觉）留 R21；QQ 风控、P57 真机签收、
  手机「彻底移除设备」真机项仍待。

## 3.12 1.21.0（P62 修问题 + 铺路 + 补关键能力，2026-12-10；R15 已 bump，本地 tag `v1.21.0`）

- **范围**：① 修 F-C1 文案漂移 + 地址簿门禁；② 启动脚本去重、`_work` 归档、ignore/README/颜色、确认弹窗两页迁移；
  ③ 提示词拆分（`prompt-modules.js` 2,325→808 行，100 段正文/布局/store 外置，逐段等价）；
  ④ `CAPABILITY-MAP` + 覆盖门禁 + 7 处入口指针；⑤ 额度七项 + 80% + `pricing-window` 峰谷；
  ⑥ 主动回忆（词法 + 可选向量接口）；⑦ 手机群聊话题；⑧ sleep/wake + 能量行；
  ⑨ 自选任务/本地创作/早上汇报（默认关）+ 小状态卡；⑩ 发布隐私门禁。
- **兼容（1.20.0 → 1.21.0）**：单角色行为不变；手机协议 `v:1` 不变；当时工具代际仍 7（`self-task`/`sleep`/`wake` 是动作）；
  新配置键默认关/可选；群消息短时记忆与最近 5 条兜底不变；桥接写盘仍走原子写 + 备份。
- **门禁**：全量 **662/662**（8 路约 2 分钟）；UI 五件（`ui-render` 415、`tokens` 72、`symmetry` 64）；
  `test-pwsh-safety` 0；`install --check` 0；清单 0 问题；镜像 `--check` 0；本地 tag `v1.21.0`。
- **重启**：两次均通过；最终（23:28）版本 1.21.0、群话题「听得到吗」、sleep→wake、确认弹窗主人点过、自选任务默认关。
- **未验**：QQ 真号/真双号、B站真写、手机真机、向量真实 provider、自选任务真跑一夜/真 ComfyUI、
  发布前 `--strict` 150 处本机工具根。

## 3.13 1.22.0（P63 修同步/群聊 + 自主意图 + 运营周报 + 心跳退避，2026-12-11；R12 重启核实通过，本地 tag `v1.22.0`）

- **范围**：① 手机/电脑/主循环记录同步（status 不顶游标 + 20 秒/60 秒在线兜底 + 断线/回前台补拉 +
  只读 `truncated` 整窗补拉 + 按 id 去重）；② 电脑群聊页输入框（群视图进入瞬时层满页，1280 及以下单列可滚、
  管理卡落下方）；③ 自主意图（默认关；一天最多 1 件、只提议；`home_subsystem(action="intent")`；
  意图回合硬白名单；控制台一条 + 手机 + 开关页小卡）；④ 运营周报（用量页 hero 下只读卡：本周/本月 × 六项、
  同口径上期、日均、最贵一天；`/token-budget-history` 附带 `reports`；不按角色）；⑤ 心跳退避（默认开、最长 2h、
  主人事件回基准，本角色设为 15m）+ F-C2 同会话二次交接增量（≤260 字；新会话/换段仍全套）。
- **兼容（1.21.0 → 1.22.0）**：单角色行为不变；手机协议 `v:1` 不变（只加只读 `truncated`/`reports` 字段，
  旧客户端忽略）；当时工具代际仍 7（`intent` 是 `home_subsystem` 的动作、不是新工具名）；新配置键保持默认关/默认开，
  可关；桥接写盘仍走原子写 + 备份。
- **门禁**：全量 **666/666**（8 路约 2–3 分钟）；`test-pwsh-safety` 0；`install --check` 0；
  清单 `--verify-ref HEAD` 0 问题；镜像 `--check` 0 差异；本地 tag `v1.22.0`。
  `test-release-manifest` 的滞后在本轮修复（清单随 HEAD 重生成）。
- **状态**：**R12 重启核实核心通过**（手机实时/锁屏补拉、群聊 1440/1100 真人、周报真实后端、心跳 15m、意图默认关）；
  F-C2/心跳长档按主人选择按测试收口，见 `SESSION-BRIEF.md` 已知未验；不 push、不加远端、不出安装包、不发布。

## 3.14 1.23.0（P64 电脑端前端精修 + 已知问题收口，2026-12-11；R17 重启核实待做，本地 tag `v1.23.0`）

- **范围**：① 电脑端 21 页按「卡片归并六条」重排（同主题一张卡、2–4 块并排、操作进卡头/行尾、
  页标题只出现一次、一级块软预算、空态写时机），新离线门禁 `test-ui-composition` 清到 0 债务；
  ② D3 的中危与影响手感的低危逐条清（角色卡 2×2 / 开关 2×2 + 她自己的事 / QQ·B站「谁能用」合并卡 /
  用量 9→6 块 / 安全与关于 12 处确认框 / 状态色与空态 / 今日提醒旧日期）；③ supervisor 5,323 行拆成
  装配根 + 10 个域模块（只挪不改）；④ 注入标记「迁移自 main-pointer」不再进正文、存量只删该行；
  ⑤ 工作区登记不再迁移已弃用的「QQ 黑话学习」，`ensureWorkspace` 加 no-op 守卫；
  ⑥ 测试退出卫生（视频两测 35s→3s、显式退出、symmetry 随机 CDP 端口 + 全链路超时 + 杀进程树）。
- **兼容（1.22.0 → 1.23.0）**：公开 API/返回键不变（`createSubsystemSupervisor` 33 键）；当时工具代际仍 7；
  手机协议不变；配置键不变；`data/` 不写（唯一数据动作在「已退出 DSH」窗口：
  工作区登记删 7 条、空会话目录 37 个，均先备份；目录/会话/配置不删）。
- **门禁**：全量 **667/667**（8 路）；`test-pwsh-safety` 0；`install --check` 0；清单 `--verify-ref HEAD` 0；
  镜像 `--check` 0；本地 tag `v1.23.0`。数字见 `PROJECT-STATE.md`。
- **状态**：代码级完成；**R17 重启核实待主人执行**（21 页界面、supervisor 拆分后的后端、注入标记、
  工作区名、1.23.0），不把代码绿写成真机通过；不 push、不加远端、不出安装包。

## 3.15 1.24.0（P65 手机端第二代，2026-12-12；本地 tag `v1.24.0`；真机 R18 待签收）

- **范围**：① 首页混排（私聊+群聊一个列表、主人头像昵称、扫一扫、建群、长按排序）；
  ② 私聊重构（头像+一条气泡、智能时间分段、状态跟名字、底部图片/文件/通话、长按菜单、文件卡）；
  ③ 群聊（头像/昵称第一条/时间分段/群内发图发文件）+ 群设置九项；
  ④ 我的（QQ 头部 + 相册/收藏/文件/设置/关于/工具）；⑤ 作品库（筛选/查看器/迷你播放/下载/分组/回收站）；
  ⑥ 角色页（六维/内心/技巧/三类记忆 + 五个开关，全展开 ≤2 屏）；⑦ 外观（预设/背景/主色/动效/主题包）；
  ⑧ 出门连接（Tailscale 只读检测 + 手机连接方式页/一键检测）；⑨ 密钥窗口入口（只说明）；
  ⑩ 安卓壳 `GenzaiShell` 保存桥（分块、32MB、Download/GENZAI、不加权限）；⑪ 静态资源 `no-cache`+弱 ETag/304。
- **兼容（1.23.0 → 1.24.0）**：手机协议 **`v:1` 不变**（只加 `group.*` / `works.*` / `profile.detail` 动作与
  `tailscale`/`tailnetUrl`/`file`/`groups`/`hidden` 字段，旧客户端忽略）；已配对设备不重配；
  旧 `groups.json` 读时补空串；`data/mobile/works.json` 不存在 = 没有分组/回收站；
  当时工具代际仍 **7**（本版不加工具）；旧宿主缺新动作回 `MOBILE_ACTION_UNKNOWN`，手机显示「电脑端还没更新」。
- **门禁**：全量 **681/681**（8 路，R17 实测）；`test-pwsh-safety` 0；`install --check` 0；
  清单 `--verify-ref HEAD` 0；镜像 `--check` 只报告；`build-client --check` / `test-ui-render` 绿；
  本地 tag `v1.24.0`；壳包 `genzai-1.24.0.apk`（versionCode 12400）只放数据根，**不发布、不对外发送**。
- **未验（不写通过）**：真机清单 `_work/P65/PHONE-CHECK.md`（R18 由 lead 签）；Tailscale 本机未装；
  QQ 真双号、B站 真写、向量真实 provider、发布前 `--strict` 工具根仍待。

## 3.16 1.27.0（P70 中国风夏装 + 混合后端 + 水彩鲸，2026-12-15；修复轮 fix6–fix9 完成、主人已明确通过；未发布；本地 annotated tag v1.27.0 已打（仅本地，未 push/未发布/未出安装包））

- **范围**：① 主人原创新形象「GENZAI · 中国风夏装」`genzai-v4`：7 源图 → 26 层定稿 PSD → PSD2Live 3.11.0 绑定 →
  22 条帧（640×720@24fps VP9+alpha）+ 标准 Live2D（43 文件，moc3 91 losses）；② 混合后端：Live2D 实时待机/视线/5 方向转头/表情/口型 +
  帧包离散动作/兜底，确定性 `Idle`、逐项表情回落（`thinking`→帧）、实测对齐；③ 隐藏形态换主人水彩小鲸鱼，旧矢量鲸可回退；
  ④ 旧 P68 `genzai-whale`/Q 版/aboutme 保留可切，回退链不白屏不改设置；⑤ 页面已装皮肤下拉/混合选项/预览/运行诊断；
  ⑥ 稳定底线：运行中坏 clip/渲染失败自动回退、诊断透传、hide/show 显式停帧、帧层按需释放/预取代次；
  ⑦ 运行期贴图 `texture_00` 2048、`texture_01/02` 256（S3 4096 原件与备份保留），10 分钟隔离 soak 可见 397.7MB/隐藏 301.9MB；
  ⑧ hit 重标 `tail→head→feet→body`；⑨ 素材归档 `assets/pet-character/v4/`（第一版 36 文件 18,975,020 B）、4 篇 case、文档/验收包。
  ⑩ **修复轮 fix6–fix9**：主人反馈眼/嘴/尾/呆毛/中国结/盆手与脖子层序 → 长 ID 改短 + materialize（moc3 losses 91→7）；
  2 张嘴补丁（2 次生图，剩 13 次）、中国结 `ParamRibbonSway`、尾/呆毛拟周期曲线（呆毛到 0.98 上限）；
  合入主人最终 28 层 PSD（完整手、新拇指 draw95、领口 draw76、`handwear-l` 249px、删旧 711px 拇指）；fix9 显式
  `layer_draw_order` 修 moc3 neck=75；最终 params 102、drawables 35、physics 32/41、30 单条组、Idle→actIdle、7 ASCII 表情、
  22 motions×8 曲线；运行期只换 moc3（sha `d7931aaa…`），帧包 fix8、贴图 2048/256/256；主人重启验收并明确说「通过」。
  素材归档更新为 **86 文件 18,600,069 B**（主人最终 28 层 `v4-final.psd`、fix8 32 层 `v4-final-rig.psd`、`fix/` 修复链）；
  新增 2 篇 case；`DECISIONS.md` D-090：主人选 A 接受 t=0 启动瞬峰（fix8 可见 10min t=0 404.8/442.7MB、30s 后 338–353MB 为历史；
  最终 S12 R3：可见 **344.0MB <400**、隐藏仅 t=0 **420.9MB >400**（按 A 接受），30s 后稳态均 <400（可见 292.2–313.9 / 隐藏 346.1–361.8）；
  修复后关键回归 17/17、脚本 32/32；测试 Electron 残留 0、运行期 69 文件未变）。
- **兼容（1.26.1 → 1.27.0）**：无数据迁移；旧皮肤/旧后端/旧设置字段保留；`skin.backend` 新值 `hybrid`；工具代际仍 9；
  DSH 基线当时仍是 `0.2.2-rc.5` 未升级（P71-S1 起以 0.3.0-rc.2 为准）；`genzai-v4` 代码默认不硬编码；换皮肤/换包要重启桌宠，宿主/路由/前端改动要**完整重启 DSH**。
  运行期 `data/pet/skins|packs|models/genzai-v4/`、`data/pet/whale/` 是新增运行期素材，不进 git（`git ls-files data/pet`=0）。
- **门禁**：全量 `test-audit`、UI 四件、`install --check`、`release-manifest --verify-ref HEAD`（0 问题）、
  `test-pwsh-safety`、`gen-project-state --check`、`gen-test-manifest --check`、文档门禁全绿（数字见 `PROJECT-STATE.md` / `_work/P70/STATUS.md`）。
- **状态**：代码/测试/文档/资产/验收包就位；修复轮 fix9 已装入运行期，主人 2026-12-15 重启桌宠验收并明确说「通过」；
  **本地 annotated tag `v1.27.0` 已打（仅本地），未 push、未发布、未出包**。
- **未验（不写通过）**：真实桌面 10 分钟长驻、真机 DPI 100/150/175/200% 目检、真实 4K/DPR3、Win10/真实双屏/中文 IME、
  Cubism Editor 等价性、贴图 01/02 稀有动作逐 drawable、1 小时待机（可选）；修复轮限制（嘴补丁过渡、exp3 MouthOpenY
  被引擎覆盖、BodyLean/Proportion 未用、ahoge2 0.98 上限、领口随身体不随头、thumb-v2 与原拇指同位重叠、legwear 单层、
  方向只转头）；最终 S12 R3 隐藏仅 t=0 420.9MB >400（按 A 接受），30s 后稳态 <400。生图 2 次（嘴补丁）。

## 3.17 1.28.0（P71 桌宠大升级，2026-12-16；主人最终验收通过、已收口；未发布；本地 annotated tag v1.28.0 已打（仅本地、不 push/不发布/未出包））

- **主题**：DSH 0.3.0-rc.2 适配 + Live2D 待机晃动 + flash（Q 版）动作链 + 8 夸张表情/pro 飞行 + pro/flash 形态/大小/鲸鱼全屏/2D 飞行 + 现有情绪/情感陪伴 + 看窗口好奇/自主生活 + DSH 自带 CUA 电脑权限/多步任务 + 手机互通（协议/素材/离线/房间里的她）。
- **兼容（1.27.0 → 1.28.0）**：
  - DSH 新基线 `0.3.0-rc.2`（不再承诺 `0.2.2`）；2026-12-16 完整重启后真实加载已核对，并由主人最终验收通过。
  - 数据：不迁移/不删除用户数据；`data/pet/` 新增运行期键/文件（`formSizes`、`computer` 设置、`computer-lease.json`、`computer-task.json`、`computer-audit.jsonl`、`chains.json` 可选）；`data/mobile/pet-assets/` 新增（不进 git）；`data/pet/chat`、角色/记忆/聊天主数据不动。
  - 协议：手机 `genzai-mobile/v1` **只增不改**（`pet.*` 动作/字段/错误码；旧客户端忽略未知字段、旧宿主回 `MOBILE_ACTION_UNKNOWN`）；`/pet-api/*` 旧字段保留、新字段只增。
  - 皮肤/形态：pro = 用户当前皮肤（本机 `genzai-v4` hybrid）；flash = 声明 `form=flash`（或 id=flash 且帧包可用）的皮肤；旧 `skin.id`/`skin.backend`/旧皮肤回退链不变；`scale` 迁移到 `formSizes.pro`（默认 0.9）；`formSizes{pro,flash,whale}` 默认 0.9/1/1。
  - 工具：工具代际 9→10（主循环新增 DSH 原生 `cua_run_code`；不新增 `home_*` 工具名，`home_pet` 动作面 14→16：`form`、`computer`）。
  - 设置默认：`talk.proactive` 默认开（仍守全部闸门）；`autonomy.curious`/`autonomy.life`/`autonomy.drinkReminder`/`eyeReminder`/`lateNightReminder`/`rememberMoments`/`innerMood` 默认开、可关；`computer` 默认 15 分钟/2 分钟/10 分钟/20 步/60 秒；系统键鼠默认关。
- **门禁/清单**：全量 `test-audit`、UI 四件、`install --check`、`test-pwsh-safety`、文档/隐私/兼容门禁、`gen-test-manifest --check`、`test-assert-baseline`、`gen-project-state --check` 的最终结果见 `PROJECT-STATE.md` 与 `_work/P71/STATUS.md`；`release/install-manifest.json` 已按最终 HEAD 重生成并 `--verify-ref HEAD` 0 问题。
- **状态**：**主人 2026-12-16 最终验收明确说「通过」，已收口**；版本 1.28.0；本地 annotated tag `v1.28.0` 已打（仅本地）；**未 push、未发布、未出安装包**。首轮完整重启后反馈 5 项、随后 110% 闪烁与改大小后拖动精度问题均已返工复验，记录见 `_work/P71/ACCEPT.md`、`docs/cases/2026-12-16-p71-acceptance-fixes.md`。
- **未逐项书面确认的残项（主人整体通过，不代勾）**：真实手机/Android WebView/透明 WebM/触摸/弱网/Tailscale 大文件/IndexedDB；CUA 真实多步任务与审计逐项；Win10、真实 4K/DPR3、双屏/拔屏、中文 IME、真实桌面长时 soak；flash G3 主人点头；S6/S7 主循环自愿 `home_inner_state` 逐项观察。

## 3.18 1.29.0（P73 当时第六个子系统微信，2026-12-18；主人真机验收明确「通过，收尾」，已收口；未发布；本地 annotated tag `v1.29.0` 已打（仅本地，指向最终 HEAD；不 push/不发布/不出包）；收口提交见 `ROUNDS.md` R32）

- **版本**：1.28.0 → 1.29.0（根/插件 package、README、README.en；CHANGELOG 1.29.0 正式化；`v1.28.0` 与更早 tag 不动）。
- **新能力**：当时第六个子系统「微信」（默认关）——她自己的微信小号、独立 Python 3.12 小助手（`wechat-helper/`，固定 Apache-2.0 `wechatauto-replica`）、桥接 `src/bridge/wechat/*`、18 个 `wx_*` + `home_wechat_note`、三名单/群触发/分条引用限频/受控媒体与表情/默认关的语音与朋友圈自动动作/微信页与角色卡微信小号输入/用量页微信卡/提示词面 registry 40（118 段、微信专属 18 段、布局 26、场景 30 含微信 5、独立读者 wechat-group/private）。
- **2026-12-18 真机验收（脱敏）**：真实微信 4.2.0.53 小号「理安」↔角色「小鲸鱼」、专用 venv、真实桥接/小助手/DSH Desktop 多次重启；私聊文字多轮与 1/2/3/4 气泡、群聊白名单/点名兜底/安静/隔离、看图与发图、表情检索/收藏、重启恢复、小助手 kill 自愈与手动重启、限频触发与恢复、真实 GUI 微信页渲染通过。真机暴露并修复：发送回读确认（避开 vendor `sender_id==2` 误判）、桥接 loadConfig 带 wechat 块、引用提示不静默丢参、健康探测误杀、重启后补 follow/超时不重投已成功气泡、有界安全重试、发送超时（桥接 240s/MCP 725s）、入站图片 404 根因与缓存优先/UI 原件回退/媒体超时（120s/150s）等。
- **未验保留/已知限制/未决（不因通过而删除）**：三名单其余边界（管理员私聊豁免/黑名单最优先/非白名单陌生人私聊）、语音默认关的真机发语音、朋友圈真实读取与写入、微信退出重登、真实 GUI 按钮点击/保存、表情发送（真实 `FEATURE_DISABLED`）、图片 UI 回退真机路径（真机缓存命中）、真实 ASR/TTS key 等未验；真实适配层仍只有 UIA 发送并碰前台（主人已选 ①接受第一版），带引用/表情/语音发送/已读/朋友圈写入 `FEATURE_DISABLED`；真实入站 `mentionedMe=false`（名字兜底）；`.silk` 不能直接 ASR；自动朋友圈无生产 decider；**未决**：约 18:06–18:07 DSH `agent/inbox/spliced` 跨会话错投进 lead 开发会话（微信审计/outbox 未发出；后续多轮未复发；根因未完全定位）。详见 `docs/WECHAT.md` §13、`_work/P73/ACCEPT.md` §13、`_work/P73/s8/REPORT.md`。
- **门禁/清单**：收口前全量 `test-audit` 756/756（门禁/断言数见 `PROJECT-STATE.md`）；`release/install-manifest.json` 与仅本地 annotated tag `v1.29.0` 已按最终 HEAD 落盘（`--verify-ref HEAD` 0 问题、全量 `test-audit` 756/756；不 push、不发布、不出安装包）。

## 3.19 1.30.0（P74 角色驱动机制重构，2026-12-19；主人明确「通过，收口」，已收口；未发布；本地 annotated tag `v1.30.0` 仅本地已打（指向最终 HEAD；不 push/不发布/不出公开包）；收口提交见 `ROUNDS.md` R35 与 `_work/P74/FINAL.md`）

- **版本**：1.29.0 → 1.30.0（根/插件 package、README/README.en 版本行、`docs/PROMPT-TYPES.md` 生成物；`CHANGELOG.md` 1.30.0 正式化；`v1.29.0` 及更早 tag 不动）。
- **新机制（S1–S9）**：
  - 注册表与契约：`src/role-runtime/*`（事件源、记忆策略、工具能力、提示词层、life、rhythm、chat-policy）为单一真源；`docs/ROLE-RUNTIME.md`。
  - 生命总闸：`life.json` 唯一写（备份+原子写+审计）、多闹铃 once/daily、错过补醒一次、睡眠仅 `alarm.due`/`owner.wake-now` 可醒、六面冻结、`mainWakeQueue` 醒来重放、同会话续接、`/api/life` 与手机 `life.*`、旧 `mainEnergyMode` 迁移。
  - 自驱节律：仅主循环，self 默认 30 分钟 / active 5–10 分钟、状态心跳零模型、睡眠/安静/预算/冷却不唤醒、节律包 ≤600 字；旧心跳/超时/看门狗类唤醒退场。
  - 统一聊天：`src/conversation/*` 被 QQ/微信/手机群共用；连续 5 分钟静默零模型 `cancelTurn` 收尾且不补“拜拜”；补发提醒 ≤2 次、可撤销；等待零 token；`src/pacing.js` 按上一条字数动态节奏；手机自家 PWA 显示「对方正在输入…」；QQ 不做。
  - 群聊策略：逐角色逐群 `called|online`、主人称呼/暗号（角色只读）、online 批处理/冷却/每日额度、定时主动开话题默认关且只产生候选不自动发；手机群复用策略但属内围记忆。
  - 记忆围栏：inner/outer/vacuum 三层 + 13 行 + 13 读者 × 5 类访问矩阵；主循环/主人本人管理员私聊按需直查非真空；普通私聊/群只能申请→主人电脑/手机批准→一次性只读（24h/单次/绑定 requesterKey）；群永远拿不到私聊/内心/控制台；真空三类任何读者 never；手机房间是内围特例；读侧真空过滤不改旧正文。
  - 提示词/上下文/工具：按角色×面×本地日四层（`daily-manual/session-opening/turn/on-demand`）+ `prompt-injection.json` 账本；安全硬边界/各面边界/工作审批永不省；当前角色旧 6 段迁移、3 段个人补充保留；常驻面单会话默认 + DSH 原生 `compaction-basic` 提前压缩 + 工具输出裁剪 + `work-ledger.json` 轻量台账；工作仍一任务一会话；工具按 profile×能力开关动态可见（QQ/微信移除 `ask_user_question`/`todo_write`/第三方压缩；语音/表情/交付/朋友圈按开关；CUA 仅 main+主人租约），当时工具代际 16（P76-S2 新增仅 main 的 `home_capability`）。
  - 前端：桌宠/安全与隐私/QQ/微信四页首屏重做（状态条/常用操作/2–3 列对称/低频折叠 v2 键）+ 开关页生命状态/倒计时/立刻唤醒/闹铃管理 + 记忆页审批卡；手机端生命条、逐群策略、记忆审批、正在输入必要入口；36 张夹具截图（`_work/P74/s8/shots/`）。
  - 微信草稿占位（S9）：`wechat.send.typingDraft.enabled` 默认 false、仅首条纯文字无引用、holdMs 复用首条延迟不叠加、失败零回车不回落、UNKNOWN 不重投/不二次回车；R30 真机 4 次 `placed→submitted ok`，但主号窗口**未显示「对方正在输入…」**，主人判断为微信侧限制、保留设计、不声称显示、默认关；接管变体只离线。
- **R30 后两项修复**：S3 `de433458` 主循环旧卡住自动 safe steer 与 2 小时软提醒退场 + wait 进入/返回/清理与真实活动刷新 `kernel.lastProgressAt`；S5 `eff6a601` 微信看门狗改为引擎保护 + 真实活动空闲兜底且不 retire 健康会话，QQ 判忙租约按 `v2TurnActivityAt` 续期；手动“收一下”/手动 restart/显式默认关的 `autoRestartStuck` 保留。
- **验收口径（R33–R35，2026-12-19）**：主人授权 lead 做 R33 可自验项（记录 `_work/P74/ACCEPT-SELF.md`：真实 DSH GUI 7313 / 新桥接 3100、live `test-ui-symmetry` 64 断言、`/api/life` 200/401、真实一次性闹铃 add→pending / update 毫秒值相等 / cancel 后 `alarmCount:0`、醒着 wake-now 无副作用、旧 `mainEnergyMode` 首启迁移并备份、`/api/chat-policies` 与 `/api/memory-access` console-token 可读且无 token 401 / `x-agent-token` 403、`typingDraft.enabled=false`、微信 retired 仍 15）；**真人观感、真实多轮、长时间等待、另一台手机、真实 QQ/微信群、真实长聊压缩、手机真机/PWA、真实微信/QQ 入站发送与 R30 修复长时复验等按主人指示延后（以后出问题再修）——不计通过也不计失败、不阻塞收口**；R34 自验无失败修复项；R35 收口 1.30.0 + 仅本地 annotated tag `v1.30.0`。
- **延后/受限保留（不因通过而删除）**：R30 接管变体（改字/切前台/切会话/已有草稿/能力回退）只离线 Python/Node；真实压缩触发与真实静默/安静时段/真实群主动开场/真实 `session/cancel` 工具执行中回合/手机加密信封真实远端/微信真实通道限制（UIA 碰前台、引用/表情/语音/朋友圈部分 `FEATURE_DISABLED`、真实入站 @/引用识别弱等）按 `_work/P74/ACCEPT-SELF.md` §3、`_work/P74/ACCEPT.md` §9、`docs/WECHAT.md` §13 保留；旧 `test-client-contract.mjs` manual 旧断言基线红未改；15 个已有微信归档保留不删。
- **门禁/清单**：最终全量 `node scripts/test-audit.mjs --concurrency 8 --quiet` **783/783 scripts passed**（日志 `_work/P74/s10/R35-audit-final.log`；live `test-ui-symmetry` 连接当前 DSH 7313 通过）；`release/install-manifest.json` 与仅本地 annotated tag `v1.30.0` 按最终 HEAD 落盘（`release-manifest.mjs --verify-ref HEAD` 0 问题、逐字节一致）；门禁/断言/文档数见 `PROJECT-STATE.md`；不 push、不发布、不出公开安装包。

## 3.20 1.31.0（P76 技能统筹与模型接入，2026-12-20；主人弹窗「通过并收口：升 1.31.0，打本地 tag v1.31.0」，已收口；未发布；本地 annotated tag `v1.31.0` 仅本地已打（指向最终 HEAD；不 push/不发布/不出公开包）；收口记录见 `ROUNDS.md` P76 段与 `_work/P76/FINAL.md`）

- **版本**：1.30.0 → 1.31.0（根/插件 package、README/README.en 版本行、`docs/PROMPT-TYPES.md` 重生成；`CHANGELOG.md` 1.31.0 正式化并保留 P75 未发布历史；`v1.30.0` 及更早 tag 不动；`package-lock.json` 是历史遗留非版本真源，不改）。
- **新能力（S1–S9）**：
  - 适配器标准与内核：`docs/CAPABILITY-ADAPTERS.md`（v1 字段/模板/校验/示例）；`src/capabilities/` manifest 校验/注册表/健康/路由；主循环专用 `home_capability`（list/run/status/cancel；旧工具兼容）；整数微元三档额度闸（单任务/日/月）+ 原子占额/结算/释放 + 账本 + 可信来源 origin；角色自发/外部/系统不可付费、未设额=0、角色不可改额。
  - 文字：文字页只读/测试/分配 DSH 真源；本地 `local.dsh.qwen4`（手动 `.bat`、健康探测如实）；MiniMax/DeepSeek 仅在 DSH 目录展示、云文字不编价不暗转；起标题/角色卡/桌宠闲聊等后台小任务走 DSH 分配；`scripts/migrate-text-dsh.mjs` 真实迁移未跑。
  - 听音/观影：`understand_audio`（`local.audiocpp.asr` Fun-ASR/VAD、`local.audiocpp.track`、分离、Heart 歌词、MOSS 分人未验活）；`local.video.pipeline`（summarize/ask/transcript/frames）；旧 `video_cli listen`/`home_music deep` 委托或回退；云端听音仅骨架未注册。
  - 发声：`local.audiocpp.tts`（VoxCPM2，真实本地冒烟出 WAV）；`cloud.minimax.tts` 主/`cloud.volc.tts` 备仅代码 + 离线 fake；`sing`/`song` 如实未配置；ACE-Step 1.5 Turbo q8_0 已下载校验（6,185,468,096 B）但 audio.cpp 0.9.8-mr3 加载期 `0xC0000409` 冒烟失败，`song` 保持 unconfigured（`ACESTEP_SMOKE_FAILED`），权重保留；旧 `paint_music` 兼容；`voiceCenter` 只读。
  - 画画：`local.comfyui.paint`（image/video 复用 paint 队列/GPU 租约/统一 MediaRef 作品索引）；`dsh.video.minimax`（H3/H3-Max 估价/占额/结算、审批前零调用、不可取消、付费默认禁用）；MuzeAI `PRICE_UNKNOWN` 不注册零请求；Seedance/通义万相仅 declared。
  - 桌宠：CUA 通用流程提示（看界面→列小步→一步一验→不会停/问）；DSH 付费动作 `payment` 硬禁止、`paid_action` 关键词先问 + 一次性允许（非金额级/非沙箱，不查不扣三档账本；残留风险已明示）；技巧 `whenToUse/tags` 保存前校验 + 读侧脱敏。
  - 扩展退场 + 七页：旧扩展页/装载器/`bili-live`/`sts2`/旧状态先备份校验（`_work/P76/s8/backup/extensions-20261219T173239Z/`）再移除；技能组显示名 文字/观影/听音/画画/发声/桌宠/工作；共享「能力与额度」卡挂七页；离线 42 图 0 溢出。
  - 编排：注册表实时能力卡（≤1200 字/硬 1600，不写死价格/密钥）进主循环启动/恢复/换段/每日首次与 `home_capability list.card`；场景路由/技巧指引/5 条跨能力工作流；跨能力/权限/额度/隔离回归。
- **验收口径（S10–S11，2026-12-20）**：S1–S9 离线/自动化全验、lead 逐阶段复核接受。S10 真机可行项由 lead 任检查员、主人在场授权，在真实运行的 GENZAI 宿主（官方回环）与真实 DSH 桌面窗口（只读）完成：真实控制台七页名/无「扩展」/观影页新标题/「能力与额度」卡三档 ¥0.00 已启用付费 0 个/发声页状态（`s10/evidence/real-ui-*.webp`）；Qwen4 手动启动约 20s ready，真实宿主 `run text` 3.8s 返回「1+1 等于 2。」（34/32 tokens、0 元、`paid:false`）；VoxCPM2 `speak` 约 10.9s 出 48kHz WAV（3040ms/291,884 B）→ Fun-ASR `transcribe` 约 5.97s 可辨中文（人名同音字小误差、`segments:[]` 不伪造）→ Mel-Band `separate` 约 2.39s 出 vocals/instrumental；受控 3s 视频 `understand_video` summarize 125ms / ask 240ms + 真实关键帧 MediaRef；`diarize` 正确 `CAPABILITY_NOT_CONFIGURED`；显式 `cloud.minimax.tts`/`dsh.video.minimax` 被 `CAPABILITY_PAID_NOT_ALLOWED` 拒、零请求零入账；`dsh.imagegen.muzeai` → `CAPABILITY_ADAPTER_NOT_FOUND` 零请求。**真实付费 ¥0、无 `budget.json`/`ledger.jsonl`、未设额未启用付费。** 主人弹窗拍板「通过并收口：升 1.31.0，打本地 tag v1.31.0」；S11 仅做版本/文档/生成物/清单/最终门禁/仅本地 annotated tag。
- **未验/未配置/缺口（不因收口而删除）**：S10 跳过/未验——真实设额保存/恢复、极小额度超额拦截、真实 H3/云 TTS 付费调用（D3 默认不做、不设额）、本地 ComfyUI 真出图/出片、真实桌宠 CUA/未适配软件/技巧 MCP 真机读写/付费词界面演示（D4，保留关键词先问 + 一次性允许，已知非金额级/非沙箱残留风险）、真实文字迁移（连 dry-run 未跑，无 `preferences.json`）/主循环/工作新会话/后台起标题/角色卡实际任务、Heart `mode=music` 真实质量/音轨 track/视频直转/`.silk`/旧 `video_cli listen` 回退/TTS 人工听感、真实窄屏/深色逐页观感（仅真实默认壳 3 图 + 离线 42 图）、桥接/桌宠新进程未单独记录；`song`/`sing` 未配置（ACE-Step 冒烟失败 0xC0000409，权重保留不再追，D1）；MOSS 分人 `unconfigured(MOSS_NOT_VERIFIED)`；云听音/MuzeAI/Seedance/通义万相/火山 TTS 未配置或仅声明；真实独立桥接进程崩溃验活未做；实机导航顺序 发声最后与契约文字略异（仅记录）。完整 N-01–N-23、F-01、O-01–O-07 见 `_work/P76/s10/ACCEPTANCE.md` §4–§6。运行中的 DSH（pid 23528，10:05 启动）载入的是 S5 歌曲说明更新前的代码（行为同为 unconfigured），最终 HEAD 的说明与前端更新待下次正常重启显示；本次收口未重启任何服务。
- **门禁/清单**：最终全量安静 `node scripts/test-audit.mjs --concurrency 8 --quiet` **819/819 scripts passed**（日志 `_work/P76/s11/logs/final-audit-quiet-c8.log`）；privacy 0 命中；UI 四件、role-architecture、`release-manifest.mjs --verify-ref HEAD` 0 问题、`dist/installer/install.mjs --check` 通过；门禁/断言/文档数见 `PROJECT-STATE.md`；仅本地 annotated tag `v1.31.0` 指向最终 HEAD；不 push、不发布、不加远端、不出公开安装包。

## 3.21 1.32.0（P77 发布准备与体验收口，2026-12-20；**当时为本地候选**，未打 tag、未 push、未发布；**后未单独发布 1.32.0，由 P78 直接以 2.0.0 公开发布，见 §3.22**；收口记录见 `ROUNDS.md` P77 段与 `_work/P77/s13/REPORT.md`）

- **版本**：1.31.0 → **1.32.0**（根/插件 `package.json`、README/README.en 版本行；`CHANGELOG.md` 新增正式 1.32.0 段；`v1.31.0` 及更早 tag 不动；`package-lock.json` 是历史遗留非版本真源，不改；`pet-app/package.json` 不跟随——Electron 桌宠有独立版本线，仍 0.1.0）。
- **范围**：① 六页重排（开关/诊断/安全与隐私/同类保护/工具/用量与额度/更新与关于）：安全页一条结论 + 四张等宽等高默认展开内滚卡、关于页「版本与更新 / 项目与许可」两栏；② 同类保护改名 + 平台选择（QQ/微信/B站）+ 默认展开固定高度卡，微信新增真实同类保护（默认关、只抑制群内自动参与、点名/私聊放行、脱敏记录）；③ 工具页按运行时同源求值展示「系统 + 场景」的实际工具与隐藏原因，开关次级化并区分预演/重启生效；④ B站 私信白名单（空=仅主人/管理员）与全渠道黑名单真闸门（入站前置 + 出口守卫、管理员豁免、历史不删、本地不改站内设置）；⑤ 状态真值表（关闭中性、启用未跑黄、真失败红、读不到灰、需自备不计失败）+ 停用后旧事件不顶红 + 诊断按当时六子系统；⑥ 三平台首屏与三名单统一（微信去重复开关/红条，错误归位）；⑦ 手机角色页第三页签「状态」+ 聊天顶部唯一主循环状态（正在输入不再在消息列表底部）；⑧ 原创 LOGO「星汐鲸」全端（PWA/安卓自适应与主题/桌面侧栏）；⑨ 用户可见文案泛称统一小写 ta + 扫描门禁；⑩ Apache-2.0 全文 + NOTICE + 完整致谢/第三方边界；⑪ 安装/更新/回滚引擎与开发工作区保护。
- **兼容（1.31.0 → 1.32.0）**：无数据迁移、不删旧记录；旧配置键/旧接口保留（同类保护内部 id `same-account`、`fishGuard.*`、旧深链；B站 名单默认空；微信同类保护默认关=零行为变化；旧 `/api/updates` 兼容保留，关于页改用 `/api/release-update`）；发行版可应用内更新，git 工作区拒绝自动覆盖；工具页计数口径变化（旧 89/55/33/14 → 运行时可求值 91 与各场景实际可见数），下游脚本若依赖旧数字需改。
- **交付物**：`_work/P77/release/1.32.0/` 的 `genzai-1.32.0-win-x64.zip` + `.sha256` + `update-manifest.json` + `build-receipt.json` + `candidate-notes.md`（工作区，不进 git、不发布）；隔离演练证据 `_work/P77/s13/rehearsal/`。
- **门禁/清单**：全量 `node scripts/test-audit.mjs --concurrency 8 --quiet` **845/846**（唯一失败 `test-ui-symmetry` 活机渲染节：本机 DSH 未挂载 GENZAI 控制台；`P61_SYMMETRY_RENDER=0` 静态+夹具 25/25 通过，标「需真机复核」）；隐私门禁 0 命中；专项/文档/清单门禁全过；`release-manifest.mjs --verify-ref HEAD` 0 问题、zip 逐文件哈希与包内清单一致；数字见 `PROJECT-STATE.md`。
- **未验（不写通过）**：真实 DSH 重启后逐页目检与真实 hover/焦点/读屏、真实微信/QQ/B站 账号、真实安卓 APK 安装、真实公网更新源在线下载、宿主内置工具真机 schema、SnowLuma 上游许可、`assets/` 素材再分发（D-06）。逐项 `_work/P77/ACCEPTANCE.md`。

## 3.22 2.0.0（P78 首个公开版，2026-12-21；**已发布（pre-release）**，**已被 2.0.1 取代**；本地 annotated tag `v2.0.0` 指向 `d27375e6`，GitHub 公开仓库与 Release 已上线；2.0.1 已发布为 Latest，见 §3.23）

- **版本**：1.32.0 → **2.0.0**（根/插件 `package.json`、`package-lock.json` 根版本与 `license` 字段、`README.md`/`README.en.md` 版本行、`CHANGELOG.md` 新增 2.0.0 正式段、`SECURITY.md` 当前版本；`v1.31.0` 及更早 tag 不动；`pet-app/package.json` 不跟随——Electron 桌宠独立版本线）。**本版起** `package-lock.json` 根版本跟随 `package.json`（修掉 1.15.0 的历史漂移），并把它自己的 `license` 从 `MIT` 同步为 `Apache-2.0`。
- **发布**：公开仓库 https://github.com/genzai-project/dsh-genzai-sim-agi （单提交快照 `e66bf86`）+ Release `v2.0.0`（**pre-release**；主人 2026-12-21 选 B：先发社区文案/观察，转正式不在 P78 执行）。资产：Windows zip / 安卓 APK / 更新清单 / 包内安装清单 / SHA-256 / 构建回执；下载回验 SHA 一致、`install.bat --check` exit 0；公开 CI 通过、公开树 0 泄漏。本地 tag `v2.0.0` 仅本地（`d27375e6`），不 push 本机历史、不加远端。
- **范围**：① 发行包从干净 HEAD 生成（zip + 包内逐文件安装清单 + 包外更新清单 + SHA-256 + 构建回执，可追溯到 commit）；② 更新源固定为官方仓库 `github:genzai-project/dsh-genzai-sim-agi`（单一真源 `plugins/dsh-genzai-sim-agi/lib/store.js` 的 `DEFAULT_UNIFIED.updates.releaseSource`）；③ 隔离演练：空目录安装两遍幂等、1.32.0 → 2.0.0 检查/下载/校验/暂存/退出后替换/生效、断网/坏哈希/坏 zip/中断/文件占用失败自动回滚、手动回滚回旧版、用户数据逐文件哈希不变、开发工作区（有 `.git`）拒绝覆盖。
- **兼容（1.32.0 → 2.0.0）**：无数据迁移、不删旧记录、数据目录位置不变；旧配置键/旧接口继续可用；已安装发行版可应用内更新，git 工作区继续用 git。
- **交付物**：`_work/P78/release/2.0.0/` 的 `genzai-2.0.0-win-x64.zip` + `.sha256` + `update-manifest.json` + `build-receipt.json` + `candidate-notes.md`（工作区，不进 git、不发布）；演练证据 `_work/P78/s2/rehearsal/rehearsal.json` 与 `_work/P78/s2/logs/`。
- **未验（不写通过）**：真实用户机器「完全退出 DSH → 独立进程替换」时序、真实 1.x 老用户带历史数据升级、真实 Android 设备安装 APK、真实公网更新源长期在线与断点续传、真实 DSH 重启后逐页目检、真实 QQ/微信账号收发、干净机正式安装/更新/回滚（公网包只跑过 `--check`）。详见 `_work/P78/FINAL.md` §5 与 `_work/P78/s2/REPORT.md`。
- **已知问题（2.0.1 修，不阻塞公开测试）**：工作页路径占位符、同类保护页桥接文案、诊断页 DSH 版本提示；3 条互相独立，修复与验证留给 P79，本段不写结果。

## 3.23 2.0.1（P79 发布后收尾，2026-12-21；**已发布为 GitHub 正式版（Latest）**：https://github.com/genzai-project/dsh-genzai-sim-agi/releases/tag/v2.0.1 ；2.0.0 留作历史 pre-release；本地 annotated tag `v2.0.1` → `31d58da9`，公开 `main` = `38ff9bff…`）

- **版本**：2.0.0 → **2.0.1**（根 `package.json` 与插件 `plugins/dsh-genzai-sim-agi/package.json` 同步；`README.md`/`README.en.md` 版本行与下载入口、`CHANGELOG.md` 新增 2.0.1 段、`docs/PROJECT-STATE.md` 由生成器刷新）。**`pet-app/package.json` 保持 `0.1.0` 不动**——Electron 桌宠是独立版本线（`0.1.0` 表示桌宠自身壳版本，不跟随主版本号），这是有意为之，不是漏改。
- **范围**（只修不加功能）：① 2.0.0 的三条已知（诊断页 DSH 版本口径、工作页 `$GENZAI_PROGRAM` 路径展示、同类保护页桥接三态文案）；② 文案与设计一致性（可见文案 0 工单号/技术词、手机详情页死文案、`src-ui` 内联 `<20px` px 与 3 处 hex 收进 token）；③ 安全两修（桌宠 Electron 运行时下载先校验 SHA-256 + 解压不拼 shell、`npm install` 走 `process.execPath + npm-cli.js` 且 `shell:false`）；④ QQ 超长回复发送侧分段（`splitLongSegment` 接线，阈值 1500）；⑤ 死代码安全子集（未用导入、`paths.js` 死常量、测试专用导出逐条结论；58 个零引用导出留给 P80）；⑥ 三道新门禁（可见文案 / JS 内联 px / 未用导入，均带正负夹具）+ 文案扫描面扩到 `pet-app`；⑦ **新水彩鲸 LOGO（B 方案）**：浅蓝渐变 + 20% 圆角 + 整只鲸，桌面/PWA/安卓/插件/桌宠全端替换，旧蓝底白鲸矢量退役；⑧ **安装路径兼容（S11，发布前必修）**：`DSH_DIR`/`DSH_INSTALL_DIR`/注册表/祖先遍历的共享解析器（`install.mjs`/`install.ps1`/`resolve-node.cmd`/`setup-dsh.mjs` 四入口同源，另有 `--dsh-dir`/`-DshDir` 显式出口）、无 npm 时用 DSH 自带 pnpm、`dsh.cmd` 不在 `PATH` 也能注册、DSH 低于 `0.3.0-rc.4` 明确警告（不 exit 1）。
- **兼容（2.0.0 → 2.0.1）**：无数据迁移、不删旧记录、不改数据目录位置；旧配置键/旧接口继续可用（桥接 `status()` 的 `running` 语义未变，只新增 `alive`/`reachable`/`hint`）；已安装的 2.0.0 发行版可走应用内更新直接升到 2.0.1；开发工作区仍拒绝自动覆盖。
- **发布物**：`_work/P79/release/2.0.1/` 的 `genzai-2.0.1-win-x64.zip` + `.sha256` + `update-manifest.json` + `build-receipt.json`（工作区，不进 git）；GitHub Release 资产为上述三项 + **`genzai-2.0.1.apk`**（3,007,227 B / SHA-256 `4436e5b36cf8dbe9a8de319e46ca7d77cb3e95591f6b01141aa526fbf6623586`）。APK 版本 2.0.1（versionCode 20001），与 2.0.0 同一签名证书（`36ff8c65…`），可覆盖安装、不清 App 数据；安卓资源编译 `assembleDebug` 仅用于验证三层位图无同名冲突。
- **发布日期与校验**：2026-12-21 22:35 +08:00（`2026-12-21T14:35:44Z`）；zip **23,815,258 B** / SHA-256 `fe5b78f0b6d93a6d41914540258075a622617df14bef7b80556d0d635162bf26`；从 Release 下载回验 SHA 一致、`install.mjs --check` exit 0；`public-ci` success；分支保护已恢复。S8 收尾时“下载回验”因 CDN 传输失败未完成，发布本身成功，该步由 lead 走 `api.github.com` 资产端点补验。
- **已知边界（不写通过）**：主循环 V2 主回复 `socialV2.send.maxMessageChars` 默认 500 字不变（本轮只做发送侧分段）；24px 图标偏软（建议品牌位最小 32px，`maskable` 鲸 76%）；2.0.1 APK 已构建/签名/上传但未在真机覆盖安装验证；真机/启动器图标、真实 DSH 重启后逐页目检、真实 QQ/微信/B站 收发仍未验（见 `_work/P79/RELEASE-NOTES-2.0.1.md` 与 `_work/P79/ACCEPTANCE.md`）。
- **回滚**：重新安装 2.0.0 发行包，或用「更新与关于」回到升级前备份；本地 tag 可 `git tag -d v2.0.1`；公开仓库可 force-push 回 P78 快照 `e66bf86` 并删 `v2.0.1` tag/Release；数据未动，回滚不需要迁移。

## 3.24 2.1.0（P80，2026-12-22；**已发布为 GitHub 正式版（Latest）**：https://github.com/genzai-project/dsh-genzai-sim-agi/releases/tag/v2.1.0 ；公开 tag `v2.1.0` → `7665c05e`；APK 未构建）

- **版本**：2.0.1 → **2.1.0**（根/插件 `package.json`、`README.md`/`README.en.md` 版本行、`CHANGELOG.md` 2.1.0 段、`docs/PROJECT-STATE.md` 生成器同步）。
- **范围**：Tela H3 本地出片；Mirli VoxCPM2/CosyVoice3 发声与「她的声音」音色档案；ComfyUI ACE-Step 歌曲；MOSS 分人；第七子系统「游戏」（MC/Mindustry，默认关/实验）；七子系统 UI/额度/提示词/门禁/文案收口。
- **验证**：全量 `test-audit` **871/871**；Tela 640×384/39 帧/带声真机；网关 `image-qwen21` 1024×1024 真出图；Mirli VoxCPM2 3.52s/48k、CosyVoice3 4.02s/24k；MOSS 合成双声线 4 段；ACE 20.04s/48k 双声道；DSH 重启后顶栏/开关/游戏/画画/听音页面目检。
- **未验**：经「画画」子系统派单出图/出片；MC/Mindustry 真机（MC 跳过）；干净机安装/升级/回滚（本次构建后演练）；公开树/APK；人工听感。
- **发布物**：GitHub Release `v2.1.0` 资产 `genzai-2.1.0-win-x64.zip`（24,238,861 B，SHA-256 `c56b823d…e6984`）+ `.sha256` + `update-manifest.json`；本地构建目录 `_work/P80/release/2.1.0/`。
- **回滚**：代码回 `1c212228`（2.0.1）；外部网关用 `_work/P80/s5/backup/`；游戏默认关；画画配置备份在 `_work/P80/`；公开 Release/tag 可删 `v2.1.0` 并重新发布。

## 4. 不做什么

- 不用 `-dev.N` 预发布做正式发放（测试通道保留能力，但本项目默认只发稳定版）。
- 不从工作区生成清单或 zip（必须是 git 对象；已隔离的 `make-release-zip` 用 `git archive` 就是为此）。
- 编辑会话不擅自 tag；本轮 P15 由主人授权，在 R5 收口时执行。
