# 桌宠皮肤流程手册（PET-SKIN-PIPELINE）

> 面向以后给桌宠加皮肤/换装的人（包括未来的自己）：**先看走哪条路线 → 备素材/填模板 → 跑校验 → 打包 → 安装与回滚**。
> 工具：`plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs`；模板：`plugins/dsh-genzai-sim-agi/pet-app/templates/skin-kit/`；
> 动作图规范见 `docs/PET.md` 与工作区 `_work/P72/s1/spec.md`（正式文档收口见 `docs/SESSION-BRIEF.md`/`CHANGELOG.md`）。现行版本/门禁数只写 `docs/PROJECT-STATE.md`。

## 0. 先选路线（三选一，不要混）

| 路线 | 适合 | 成本/门槛 | 本仓库范例 | 说明 |
| --- | --- | --- | --- | --- |
| **video** 视频动作包 | 新 flash / 以后的新角色；要多姿态、可循环、有命名小剧场 | 关键图（可生图/手绘）→ 姿态循环 → 首尾帧过渡视频；**视频生成要等主人拍板渠道和预算** | 新 flash（`flash-next`）：素材由 S5/S6 后续填真片，**现在还不是成片包** | 只做完整人物关键图，**不拆层**；动作图 + 透明 VP9 WebM |
| **live2d** Live2D 微调 | 已有/新的 Cubism 模型；只要同一模型更活的待机 | 绑定/导出（PSD2Live/Cubism 等专业工具）成本高；**不重建模、不改 moc3/贴图** | `genzai-v4`（pro，中国风夏装少女） | 引擎层只做小幅、封顶的参数微调；换模型/重绑不在本流程承诺内 |
| **light** 轻量图 | 小鲸鱼这类只要几帧/呼吸的小形象 | 最低：2 张 PNG + 小清单 | 水彩鲸（`genzai-whale`） | 不进动作图，仍是独立简单形态；设置/协议不动 |

判断方法：**能拿到干净完整人物图、又需要多姿态 → video；已有 Cubism 模型且只是待机不够活 → live2d 小调；只是陪伴/装饰小形象 → light。**
不要为了「看起来高级」把轻量形象硬塞进动作图，也不要为了省事把拆件图塞进 video。

---

## 1. 新皮肤 = 备素材 + 填模板 + 跑校验

工具三个子命令（在仓库根执行；Node 之外只需要 PATH 里有 `ffmpeg`/`ffprobe`，也可用 `GENZAI_FFMPEG`/`GENZAI_FFPROBE` 指定）：

```powershell
# 1) 从模板新建（改 id/名称；已有非空目录不会被覆盖）
node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs init <新目录> --id my-new-skin --name "我的新皮肤"

# 2) 备素材、填模板后逐条校验（退出码 0 通过 / 1 不通过 / 2 用法或环境错误）
node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs check <皮肤目录>

# 3) 校验通过才可打包：复制同一份素材并生成手机清单/裁剪版本
node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs pack <皮肤目录> --out <输出目录>
```

皮肤目录约定（模板里就是这套）：

```
<皮肤目录>/
  skin-kit.json        # 工具包清单：id/name/form/route/version/status、license、sources、files、limits
  skin.json            # 运行期皮肤清单（schema 2，和现有皮肤同字段）
  motion-graph.json    # 统一动作图（schema 1；姿势/锚点/循环/有向边/路线/能力）
  anchors/<pose>.png   # 完整人物透明锚点（统一画布）
  loops/<loop>.webm    # 姿势循环（透明 VP9/VP8 WebM；static 也可用同画布透明 PNG）
  edges/<edge>.webm    # 有向过渡成片（首帧≈源锚点、末帧≈目标锚点）
  sources/ledger.json  # 来源/工具/次数/提示词或种子/许可 的逐条台账
  preview.png          # 预览联系表（可选，建议有）
```

**模板里的 `.png/.webm` 是文本占位文件**（第一行 `GENZAI_PLACEHOLDER`），校验会明确报 `PLACEHOLDER_ASSET`/`KIT_STATUS_TEMPLATE`，不会假装成片通过。`init` 只改 id/名，不替你填许可/来源，也不下载/生成任何素材。

### 1.1 从原画 / 改衣 / 新角色开始

1. **先锁角色**：脸、发型、服装、配色、关键道具（盆/筷子/鲸尾/飘带等）写成一页「角色锁定表」，给正/3-4/侧最少三种朝向参照。改衣或新角色从这张表派生。
2. **决定拆不拆**：video 路线**不拆层**——每个姿势是一张完整人物关键图。旧 flash 的教训是拆件层会在遮挡处留出透明洞；不要再走「拆件绑定 + 洞用透明藏」的老路。
3. **统一画布/脚底锚点**：所有锚点与视频同宽高、同一脚底线、同一朝向基准；`anchor` 里写 `width/height/feetX/feetY`（脚底归一化 0–1）。不同画布会被 `CANVAS_MISMATCH` 拦下。
4. **每张素材记账**：用了手绘/改衣/生图/生成视频，都要在 `skin-kit.json.sources` 与 `sources/ledger.json` 记：来源类型（`original|commission|generated|manual|licensed`）、工具/模型/版本、提示词或存放位置、种子、调用次数、许可。`generated` 必须写 `tool/prompt/count`，缺了会报 `SOURCE_*`。
5. **什么时候别花钱**：角色锁定/锚点没通过肉眼检查之前不进视频；先用已有透明 PNG 走通模板+校验+打包，再决定是否生图/生成视频；视频生成渠道与预算**必须主人先说清楚**，本流程不调用付费服务、不下载模型。

### 1.2 锚点、循环、过渡

| 素材 | 硬要求 | 常见错误码 |
| --- | --- | --- |
| 锚点 PNG | 透明 RGBA PNG；同画布；不透明占比合理、不是全透明；`anchor.width/height/sha256` 若写了要与文件一致 | `ANCHOR_MISSING`/`ANCHOR_NO_ALPHA`/`ANCHOR_EMPTY`/`ANCHOR_SIZE_MISMATCH`/`ANCHOR_SHA256_MISMATCH` |
| 循环 | 每个姿势在所用能力里至少有一个循环（S1）；`static`=整图微动/静图，`cycle`=周期动作；**首帧和末帧都≈该姿势锚点**、首末彼此一致；透明 WebM、24fps 左右、0.4–8 秒、≤2MiB/条；时长与图里 `durationMs` 相符；无声 | `INTERNAL_HOLE`/`LOOP_WRAP_DRIFT`/`SEAM_LOOP_ANCHOR_DRIFT`/`ALPHA_MISSING`/`FPS_OUT_OF_RANGE`/`DURATION_MISMATCH`/`BYTES_OVER_LIMIT`/`AUDIO_NOT_ALLOWED` |
| 有向过渡边 | 每条边一段独立成片：**首帧≈源锚点、末帧≈目标锚点**；反向不自动成立，没成片不要写反向边；同样透明 WebM 规格、≤2MiB/条（默认预算，见 `DEFAULT_LIMITS`） | `SEAM_EDGE_START_DRIFT`/`SEAM_EDGE_END_DRIFT`/`CLIP_MISSING`/`CLIP_DECODE_FAILED` |
| 路线 | 图上的命名路径，`pose` 步与 `edge` 步严格交替，边首尾必须接得上；`repeat>1` 要闭环；引用必须存在 | `GRAPH_ROUTE_*`（S1 校验透传） |
| 能力 | `capabilities[形态]` 明确列出可播的 poses/loops/edges/routes；poses 不能为空（空能力=宿主只能走旧行为）；每个姿势从安全姿势可达、可回安全姿势 | `CAPABILITY_EMPTY`/`GRAPH_CAPABILITY_*`/`CAPABILITY_POSE_UNREACHABLE`/`CAPABILITIES_MISSING` |

透明 WebM 的导出要点（ffmpeg 6.x 可用；别的编码器同理）：VP9 + `yuva420p` + `-auto-alt-ref 0`，去掉音轨（`-an`）。**不要把黑底/绿幕片改后缀冒充透明成片**：校验要求 `alpha_mode=1` 并用 libvpx-vp9 逐帧解码验 alpha。
循环首末都要回到锚点，周期动作（走/吃/挥手）在中间动；过渡边两头都停在锚点上，方向写进 `from`/`to`。

### 1.3 填图与清单

- `motion-graph.json`：姿势 id 用小写字母/数字/连字符；`anchor.src`、`loops[].src`、`edges[].src` 都相对皮肤目录、用正斜杠、不含 `..`（越界会被 `ANCHOR_PATH_UNSAFE`/`CLIP_PATH_UNSAFE` 拦下）。`durationMs` 回填 ffprobe 实测值（或导出后统一时长），`bytes`/`sha256` 可回填以便运行期校验。
- 路线只走已验过的边；日常必须有安全回收（每个非 idle 至少一条回 idle 的边）；边保持稀疏，不要铺 N×N。
- `skin.json`：id 与 `skin-kit.json` 一致；`license.name/commercialUse/attribution` 两处一致（`SKIN_LICENSE_MISMATCH`）；视频路线用 `form: "flash"` 这类独立形态 id，不要覆盖现有形态。
- `skin-kit.json`：`status` 最后改 `ready`；`license.commercialUse` 是布尔值；`sources` 至少一条真实来源；`limits` 只能覆盖默认项里的数值，单条硬上限仍受手机素材契约的 2MiB 约束。
- 改的是动作图源（或以后的手写源）时，改完跑 `node plugins/dsh-genzai-sim-agi/scripts/motion-graph-check.mjs <图> --form <形态>`；生成物由 `build-motion-graph.mjs` 产出，**不要手改生成物**。

---

## 2. 校验器在门禁什么（`check`）

`check` 一次做完：清单 schema/许可/来源 → 文件存在与路径安全 → S1 `validateGraph`（引用/循环/有向边/路线/能力/安全态）→ 形态子图可达性 → 锚点 PNG 解码与透明通道 → 视频完整解码/编码/容器/尺寸/帧率/时长/透明通道/音轨 → 逐帧内部透明洞、半透明边缘溢色 → 循环/边首尾帧对锚点（Alpha IoU 与 RGB 均差）→ 单条/总体积 → `preview`/`ledger` 引用。每条问题都是 `CODE @ path` 并给可执行提示，`--json` 可机读。

关键口径：
- **内部透明洞**：逐帧对「不与画面边界连通」的透明像素做连通域统计；**锚点自身本来就有的封闭透明区（例如手臂与身体之间设计如此）先膨胀几个像素再视为允许**，其余在视频帧里新出现的内部洞按「占锚点不透明像素比例」判定（默认阈值 `maxUnexpectedHoleRatio`，可用 `limits` 调整）。突然破洞/拆件空洞会触发 `INTERNAL_HOLE` 并给出最坏帧号。
- **溢色/边缘**：看半透明边界像素与紧邻不透明像素的平均颜色差（`SPILL_EDGE`），并单列偏绿（`SPILL_GREEN`）与白边（`SPILL_WHITE`）。绿幕没抠净、白边/黑底未去干净会触发。
- **接缝**：分别比首帧/末帧与对应锚点的透明轮廓 IoU 和 RGB 均差（`seamMinIou`、`seamMaxMeanDiff`）；循环还直接比首末帧（`LOOP_WRAP_DRIFT`）。
- **体积**：单条边/循环默认各 2MiB、锚点 2MiB、整包 45MiB（以工具 `DEFAULT_LIMITS` 与实际 `limits` 回显为准）；超出先报告取舍，不偷偷降标或砍功能。
- **不假装通过**：缺 `ffmpeg`/`ffprobe` 会报 `FFMPEG_MISSING`/`FFPROBE_MISSING` 并失败；模板/占位/缺文件/坏片不会变绿。`--skip-media` 只用于结构调试，会打 `MEDIA_CHECKS_SKIPPED` 警告，不能当验片通过。
- **机器过了 ≠ 可以入库**：自动校验只拦住可量化的坏片；角色身份、道具变形、多手、动作自然度必须人工抽帧+播放看，关键样片与姿态总览请主人看。

常见失败与处理：

| 现象 | 处理 |
| --- | --- |
| `PLACEHOLDER_ASSET` / `KIT_STATUS_TEMPLATE` | 把文本占位换成真实素材；填完许可/来源后 `status: ready` |
| `CLIP_DECODE_FAILED` / `ALPHA_MISSING` | 重新导出透明 VP9 WebM（`libvpx-vp9`、`yuva420p`、`auto-alt-ref 0`）；截断/坏片重新生成 |
| `INTERNAL_HOLE` | 不要拆层/不靠透明洞藏缺口；回原片重做该段、换边/绕开该过渡，或按流程重绘锚点；不要先调阈值 |
| `SPILL_EDGE` / `SPILL_GREEN` / `SPILL_WHITE` | 回原片重新抠像/去底色/去溢色；不要在已压坏的 WebM 上硬救 |
| `SEAM_EDGE_*_DRIFT` / `SEAM_LOOP_ANCHOR_DRIFT` / `LOOP_WRAP_DRIFT` | 检查首尾帧是不是同一画布/脚底/角色；重新导出或修锚点；不修好就从能力里拿掉这条边/循环 |
| `DURATION_MISMATCH` / `FPS_OUT_OF_RANGE` | 回填实测 `durationMs` 或重导到 24fps 左右；内核按声明时长结算 |
| `GRAPH_ROUTE_*` / `CAPABILITY_*` / `GRAPH_CAPABILITY_*` | 先过 `motion-graph-check.mjs`；路线只引用存在且接得上的边；能力只列已验素材 |
| `BYTES_OVER_LIMIT` / `TOTAL_BYTES_OVER_LIMIT` | 压码率/时长/分辨率；手机核心包先裁预载（见 `mobile-manifest.json.core`），超预算先报告主人取舍 |
| `LICENSE_*` / `SOURCE_*` | 补真实许可/署名；生成来源补 `tool/prompt/count` 与台账 |

---

## 3. 打包、上运行期、手机包、回滚

`pack` 先重新 `check`，不过就退出 1 且**不写输出目录**。通过后只复制被引用的文件（+ `sources/`、`LICENSE*`/`SOURCES*`）。输出：

- 皮肤包本体：`skin-kit.json`、`skin.json`、`motion-graph.json`、`anchors/`、`loops/`、`edges/`、`sources/`、`preview.png`
- `mobile-manifest.json`：**手机所需清单/裁剪版本**。同一份 pack 的锚点/循环/边，`version` 用现有 `src/mobile/pet-assets.js` 的 `petAssetVersionOf()` 派生（`pet-v1-<hash>`，内容变版本才变）；`core` = 安全姿势锚点+其循环+与安全姿势相连的边（先预载），其余进 `onDemand`；每条带 `bytes/sha256/durationMs/fps`。
- `pack-report.json`：复制文件清单与哈希/字节数、手机版本、警告、以及可选的现有手机帧包检查结果。

**电脑端运行期**（由部署/收口的人执行）：把 pack 放到桌宠数据目录的约定位置（`data/pet/motion-graph/`，或 `data/pet/packs/flash/`，以 S2 `motion-pack.js` 的发现规则为准），保留旧包目录用于回滚；重启桌宠后生效。`motionGraph.auto` 默认关，开关与 `home_pet` 旧调用兼容由运行期负责；不直接手改 `data/` 里的用户数据/角色/记忆/聊天。
**手机端**：现有 `scripts/build-mobile-pet-assets.mjs` 继续负责当前帧包（pro 精选/flash 帧/鲸鱼双帧）；它的 `--check` 校验哈希/版本。新动作图包的 `mobile-manifest.json` 由 S7 接入手机运行时与缓存（本阶段不改手机协议/客户端）。`pack --data-home <数据根>` 会顺带调用现有 `build-mobile-pet-assets.mjs --check`，确保现有手机帧包与其源一致（只读，不写它）。
**回滚**：保留旧 pack 目录与旧皮肤配置，灰度的坏包会被运行期剪枝/回退（`motion-pack.js`）；不要不可逆删除旧形象或用户数据——按 `AGENTS.md` 归档到 `_work/` 并留清单/哈希。版本号/bump/tag/发布只在主人明确通过后由收口阶段处理。

---

## 4. 三个现有范例

### 4.1 genzai-v4（pro · Live2D 微调）

- 形态：hybrid（Live2D 待机 + 透帧包动作），皮肤清单 `data/pet/skins/genzai-v4/skin.json`，模型在运行期数据目录（不进 git）。**不在本流程里重建模/改 moc3/贴图/不跑 PSD2Live**。
- 本次 R8 的做法：只改 `pet-app/src/renderer/engine/live2d-engine.js` 的 `BREEZE` 注入——7 个 `ParamWind*` 微风驱动输入统一乘 `WIND_GAIN = 1.12`，仍按既有 ±1 上限封顶；`breeze:false`、无 `ParamWind*` 的旧皮肤、`reduced-motion` 行为不变。改前备份在 `_work/P72/backup/pre-s3/`，还原该文件即可回滚。
- 实测（隔离 Electron、同尺寸 330×374 与 300×340、真实模型只读、改前/改后同探针）：尾 +22.7%、盆/手部 +30.9%、流苏部件 +32.3%、右臂 +18.3%、飘带层 +18.2%、左臂 +49.7%（绝对值很小）；静态帧与减少动效帧逐像素同一哈希、减少动效稳定；右手-盆最近点全程 <0.03px 变动，无脱手/分离；渲染耗时无回退。**未达标项如实**：颈饰两片只 +4–8%；头身/呆毛不受 `BREEZE` 影响——探针发现该引擎的 Idle motion 是一次性 3 秒片、播完停在末帧（之后只有微风驱动的部件继续动），所以 +20–30% 的「头身呼吸」未通过本次微风档实现，也没有擅自改成循环或加大转头。细节/图见 `_work/P72/s3/R8.md` 与 `REPORT.md`。
- 以后给 pro 加 Live2D 新皮肤：绑定/导出属于专业工具链（有成本），不是复制模板就能完；`skin-kit.mjs` 的 `route=live2d` 只做清单/许可/引用文件的结构校验，不做逐帧视频 QC。先做小样再决定是否投入。

### 4.2 新 flash（`flash-next` · video 路线模板）

- 用 `init` 得到的模板就是 flash 视频包的骨架（姿势 `idle/sit/wave`、4 条有向边、1 条路线、`capabilities.flash`）；实际角色关键图/成片由 S5/S6 填真素材并回填 `motion-graph.json`；**在 S6 成片前，模板不是成片、`assets/pet-character/flash-next` 也不是可播包**。
- 流程：S5 锁角色+出 12 姿态完整锚点（正/3-4/侧覆盖，不拆层）→ S6 主人拍板渠道与预算后，先 3 条难样片（自动 QC + lead 看 + 主人看）→ 通过才批量；每姿态循环 + 稀疏有向边 + 至少两条小剧场路线。每批先算「条数×时长×单价 + 重试余量」，逐条记 `LEDGER`；失败有限重试，仍不过就换边/绕行/缩边，不硬塞。
- 首尾帧提示词/参数统一约束：固定机位、不切镜、不换装、不增减肢体/道具（盆/筷子/尾巴/飘带）、同画布同脚底；源姿态锚点作首帧、目标锚点作末帧；成片再抠像/去底色/去溢色/对齐，导出透明 VP9 WebM。

### 4.3 水彩鲸（轻量）

- 双帧 PNG（`whale.png`、`whale-blink.png`）+ `whale.json`，不进动作图、不走视频 QC；`skin-kit.json` 用 `route: "light"`，`check` 只校验清单/许可/来源与引用文件存在，`MEDIA_QC_SKIPPED_ROUTE` 提示它沿用既有鲸鱼验证。改它只需要重画两张 PNG 并核对清单/许可，成本最低。

---

## 5. 低成本与止损清单

- **先零成本走通**：模板 + 手头任意透明 PNG → `check`/`pack` 全绿，再决定要不要投入生图/视频；本仓库不新画角色样例（测试夹具是 ffmpeg 生成的几何色块，不是美术）。
- **图先于视频**：锚点不自然/角色走样就重做该张，不把问题交给视频碰运气；宁可少一条边、少一个姿态，不拿坏片凑数。
- **小样先于批量**：视频每批先做少量难样片；自动 QC 过了还要人眼抽帧/播放；每批/每片有重试与预算上限，到点停并报告，不自动续费、不降门槛。
- **何时停**：内部洞/溢色/接缝/身份道具反复不过；每条有限次重试后仍不过 → 不用这条边/姿态，或换路线/绕行；预算或次数到上限立即停。不要靠调高阈值把坏片放行。
- **来源/许可必须真实**：第三方素材/代码不复制；生成内容记次数/费用/提示词/种子；密钥不进文件、不进日志、不进回复。
- **文档与证据**：改动证据写项目外 `_work/`；用户可读流程改动更新本手册与索引；版本/门禁数只由生成器写入 `docs/PROJECT-STATE.md`。

## 6. 相关文件

- 工具：`plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs`；模板：`plugins/dsh-genzai-sim-agi/pet-app/templates/skin-kit/`
- 门禁测试：`scripts/test-pet-skin-kit.mjs`（模板/正例/负例/打包/R8 契约）
- 动作图：`pet-app/src/motion-graph.js`（S1 生成物）、`scripts/motion-graph-check.mjs`、`scripts/build-motion-graph.mjs`
- 运行期：`pet-app/src/motion-pack.js`、`motion-runtime.js`；手机素材：`scripts/build-mobile-pet-assets.mjs`、`src/mobile/pet-assets.js`
- 规范与背景：`_work/P72/s1/spec.md`、`_work/plans/P72-PLAN.md` §3.2/§3.4、`docs/PET.md`、`docs/PET-ASSETS.md`、`docs/THIRD-PARTY.md`
