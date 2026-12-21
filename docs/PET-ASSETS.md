# 桌宠素材与许可（P66 底座；P67 增补 A8 Q 版皮肤；P68 原创小鲸鱼；P70 中国风夏装）

> 本文是桌宠（`plugins/dsh-genzai-sim-agi/pet-app/`）里**非本项目原创素材**的唯一说明处。
> 代码/窗口/渲染引擎的授权见仓库根 `LICENSE` 与 `pet-app/assets/THIRD-PARTY.md`。
> 证据与参考原件在 `_work/P66/ref/`、`_work/P67/ref/`（不进仓库）。
>
> **P72-S9（2026-12-18）现状**：当前唯一保留人形 pro = `genzai-v4`（自带 hybrid 皮肤/帧包/Live2D 模型）；新 flash = `flash-next@0.1.7 / r17-8`（动作图视频层，`data/pet/packs/flash-next`，**不再使用旧 packs/flash、skins/flash**）；水彩小鲸鱼 = `data/pet/whale`（项目自有原创）；头像 `assets/deepseek娘.png` 与用户数据保留。
> 旧的 aboutme（经典逐帧）、A8 Q 版 ds-whale-girl、genzai-whale 旧皮肤、旧 flash 拆件包/旧 flash 手机帧、旧内置 whale-maid（YunYueSama 署名许可 1.0）与旧 P68 草稿已在 **P72-S9 归档**到 `_work/trash-2026-12-18/P72-legacy-art/`（带 MANIFEST/SHA-256/恢复路径，不永久删；**P75-S8 起整个 `_work/trash-2026-12-18/` 已逐文件校验后冷存 `E 盘冷档 genzai-backup/P75/2026-12-19\_work\trash-2026-12-18\`**，见工作区 `_work/ARCHIVED-P75-S8.md`）；旧第三方许可/来源原件随归档并在 `_work/reference/P72-legacy-art/` 保留副本。**下文 P66–P71 的 aboutme / A8 / whale-maid / 旧 flash 段落是历史记录**，不再代表当前运行/回退；当前回退只走 genzai-v4 / 水彩鲸 / placeholder 占位小鱼。
> 加新皮肤/换装（模板、校验/打包 CLI、低成本与止损）：见 [PET-SKIN-PIPELINE.md](PET-SKIN-PIPELINE.md)。

## A8 Q 版 Live2D：DS鲸鱼娘（CC BY-NC-SA 4.0，非商用，运行期）

| 项 | 内容 |
|---|---|
| 打包来源 | **A8Chann/dsh-pet-live2d**（<https://github.com/A8Chann/dsh-pet-live2d>） |
| 角色原作 | **上善无形**（原创 OC「溟月」，<https://www.pixiv.net/users/62155430>） |
| DeepSeek 女仆二次设计 | **ZipZipPipe**（<https://www.pixiv.net/users/18604994>） |
| Live2D 绑定/动作/表情 | **氵六青**（<https://space.bilibili.com/11272072>） |
| 许可 | **CC BY-NC-SA 4.0**（署名 + **非商业性使用** + 相同方式共享）；商业使用需分别取得各权利人授权 |
| 许可原文 | <https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh>；上游 `LICENSE` 随素材原样保留 |
| 入库策略 | **不进 git、不进发布包**；只放运行期 `data/pet/models/ds-whale-girl/`（`data/` 已 gitignore） |
| 本项目修改 | **未改模型**（不修透明缝/闭眼/骨骼，不超分，不重绑）；只加运行期 `NOTICE.md` 与皮肤契约 `data/pet/skins/ds-whale-girl/skin.json` |
| 内容 | model3 v3、2 贴图（texture_00/01）、8 motion（Idle/Hammer/BubbleGum/SprayWater/OpenCase/Selfie/SelfieQuick/Ketchup）、44 expression、EyeBlink/LipSync 组；63 文件 / 4,265,792 B |
| 来源标注 | `skin.json` 的 `license.attribution` + `sources`；页面「参考与许可」与「形象与动作」卡 |

- 与 aboutme 帧包是**同角色双形态**：aboutme = 站姿、脚底按 312（manifest）/scale 掩膜；A8 = 桌前构图、脚底按 A8 alpha 掩膜（≈251 @ 300×340）。
  切后端会**重新贴地**（`resolveFeetOffset` 掩膜优先），不是同一姿势插值；`skin.backend` 默认 `auto` = 帧包优先，A8 需显式选。
- 只使用模型自带的动作/表情与参数复位；**不做**道具槽位管理、闭眼补丁、超分、全身重绑（计划 §4.6“不深修”）。
- 公开二创/分发必须署名 上善无形 / ZipZipPipe / 氵六青（并说明是否修改），保留 CC BY-NC-SA 4.0 与非商用限制，
  不得暗示原作者/DeepSeek 官方认可。
- 上游随包的 `voice/` 未分发（本项目这代不做语音，P67 计划 §1 第 12 条）。
- 预览图 `data/pet/skins/ds-whale-girl/preview.png` 由离屏 Live2D 截图生成（运行期，不入库）。

## 桌面逐帧动作包：aboutme-pets（非商用，运行时导入）

| 项 | 内容 |
|---|---|
| 动作库 | **hunmer/aboutme-pets**（<https://github.com/hunmer/aboutme-pets>） |
| 本包来源 | 其中 `pets/dsh`，上游 **PC2005-cloud/dsh-pet**（<https://github.com/PC2005-cloud/dsh-pet>） |
| 许可 | **素材禁止商用**；公开二创/分发**必须署名上游**（aboutme-pets / dsh-pet）。仓库其余部分许可见其 README |
| 入库策略 | **不进 git、不进发布包**；只放运行期 `data/pet/packs/aboutme/`（`data/` 已 gitignore） |
| 格式 | 透明 VP9 WebM（`ALPHA_MODE=1`，640×360、120 帧、12fps），7 个动作共约 8.99 MB |
| 转换 | 参考 `_work/P66/ref/aboutme-pets/spritesheet_to_video_pet.py`（WebP spritesheet → `yuva420p` VP9 WebM） |
| 取景 | `manifest.json` 的 `crop {x:160,y:0,w:320,h:360}`；角色实际 alpha 范围约 x=186..469、y=12..330 |
| 回退 | 帧包缺失/校验失败：自动回 mesh（`deform:false`）或 S1 占位小鱼，不白屏 |

| 动作 id | 用途 | 循环 |
|---|---|---|
| `idle` | 待机 | 循环 |
| `click` | 点击回应 | one-shot（播完回待机） |
| `drag` | 被拖拽 | 循环（松手回待机） |
| `work` | 工作/思考/干活 | 循环 |
| `sleep` | 小憩 | 循环 |
| `scared` | 被吓/出错 | one-shot |
| `done` | 完成/庆祝 | one-shot |

- **署名要求**：页面「逐帧动作包」卡与本节写明来源；若把桌宠动作做成公开二创，必须署名 aboutme-pets（及 `pets/dsh` 来源 `PC2005-cloud/dsh-pet`）
  并保留非商用限制，不得暗示原作者/DeepSeek 官方认可。
- **更多动作**：按 `stage` 中同一方法从 `aboutme-pets` 选动作转 WebM，补充 `manifest.json` 的 `actions`/`phaseActions`；
  **不要**整库（约 1.9GB）拉进仓库或发布包。
- `data/pet/packs/aboutme/SOURCE.txt`（随包放置，不入库）记录来源、转换方式与每个 WebM 的 SHA-256，便于追溯。

## 默认形象回退：whale-maid（Q 版大肥鱼）

| 项 | 内容 |
|---|---|
| 角色/美术作者 | **YunYueSama** |
| 作者仓库 | https://github.com/YunYueSama/codex-deepseek-pet |
| 许可 | **大肥鱼项目署名许可 1.0**（自定义许可，**不是 MIT**） |
| 取用中间仓库 | https://github.com/br0ny4/dsh-live2d-pet（MIT 代码；whale-maid 素材按署名许可 1.0 分发） |
| 入库位置 | `plugins/dsh-genzai-sim-agi/pet-app/assets/models/whale-maid/` |
| 完整许可 | 旧内置 whale-maid 已随 P72-S9 归档（不在仓库内）；许可原件与来源/修改说明保留在归档区 `_work/reference/P72-legacy-art/licenses/whale-maid/`（仓库外，不随包；P75-S8 后见 `E 盘冷档 genzai-backup/P75/2026-12-19\_work\trash-2026-12-18\P72-legacy-art\MANIFEST` 的恢复路径） |
| 修改说明 | 见同目录 `README.md`：本项目只新增 `manifest.json`/`preview.png`/`live2d/` 归档，**未改画面像素** |

许可要求（摘要，以全文为准）：可改/可分发/可商用；必须保留 **作者 YunYueSama + 仓库地址**、保留完整许可文本、
说明修改内容；不得暗示原作者或 DeepSeek 官方认可；私人使用也须随附署名与许可。

### 文件清单与用途

- `character.png`、`character-blink.png`：719×1003 睁眼/闭眼整图，网格形变纹理；同一包围盒逐像素对齐。
- `character-pet.png`、`character-pet-blink.png`：240×335 桌面尺寸静态图（页面预览/回退）。
- `character.json`、`puppet.json`、`rig.overrides.json`：上游角色描述与 24×44 网格、椭圆形变区域、人工修正。
- `manifest.json`：本项目新增，驱动引擎/工作台契约（`schema:1`、`backend:'mesh'`、`art`、`motions`、`hitboxes`、`license`）。
- `live2d/`：`moc3`/`model3`/`physics3`/`cdi3`/`motion3`/`cmo3`/4096 贴图，P66-S3 可选 Live2D 后端用；
  接入 `pixi-live2d-display`（MIT vendor，见 `pet-app/vendor/NOTICE.md`）；**Cubism Core 不入库**，
  运行时从 Live2D 官方直链取到 `<数据目录>/pet/core/` 并经 `pet-core://` 加载；拿不到就回退 mesh。
- 贴图：P66-S3 排查透明缝时备份原图到 `_work/P66/ref/whale-maid-texture-backup/`
  （SHA-256 `acd0c85d…11260`），**最终未改像素**（白边/参考线不存在；缝是 drawable 间的透明间隙）。
- `preview.png`：由 `character-pet.png` 复制，页面静态预览用。

### 不适用 MIT 的范围

- 立绘、角色设定、网格/动作数据来自 YunYueSama，适用**大肥鱼项目署名许可 1.0**（非 MIT/Apache），**不属于本项目 Apache-2.0 授权**；
  不得把本项目的 Apache-2.0 许可套到这些素材上；该旧内置模型已归档，不随公开包。
- 角色「DeepSeek 鲸鱼娘 / 大肥鱼」是社区二创；上游明确不授予底层参考作品、角色设计、商标的额外权利，
  也不代表 DeepSeek 官方授权或认可。
- `assets/models/placeholder/`（S1 橙色占位小鱼）是项目内自制占位素材，但可再分发权尚待主人确认（D-06）：当前**不列为 Apache-2.0 授权、不随公开包**，只保留作本机回退，不宣称为已确认原创授权。

## 渲染引擎参考（代码）

- **br0ny4/dsh-live2d-pet**（https://github.com/br0ny4/dsh-live2d-pet，**MIT**，Copyright (c) 2026 br0ny4）：
  `packages/dsh-live2d-pet/src/client/engine.js` 的「24×44 网格 + 椭圆区域权重 + 双帧眨眼 + 直通道预乘」
  做法被移植到 `pet-app/src/renderer/engine/mesh-engine.js`；文件头保留 MIT 版权头，修改说明见
  `pet-app/assets/THIRD-PARTY.md`。未复制其接入层/插件体系/React 外壳。

## 不进仓库的素材

- **aboutme-pets 逐帧包**（7 个透明 WebM + manifest，约 8.99 MB）：非商用素材，只在 `data/pet/packs/aboutme/`；
  缺失时桌宠自动回退，不影响安装包体积。
- **A8 Q 版 DS鲸鱼娘**（模型 63 文件 / 4,265,792 B + `skin.json` + `preview.png`）：CC BY-NC-SA 4.0 非商用，
  只在 `data/pet/models/ds-whale-girl/`、`data/pet/skins/ds-whale-girl/`；`git ls-files data/pet` 必须为 0。
- 本地 `开发交互/DeepSeek免费公皮`（神宫凉子/霓虹猫等）：**禁止再分发**，不进 git、不进发布包；
  按 P66 计划留 P67 可选皮肤。
- Live2D Cubism Core 二进制：按官方渠道单独获取，不入库；本机运行期放 `data/pet/core/`。P66-S3.5 起默认逐帧，
  **不自动下载 Core**；只有显式切到 Live2D（`skin.backend=live2d` / `--live2d`）才取，本机已离线备好。
- `_work/P66/ref/`、`_work/P67/ref/` 下的参考项目整包与截图：只有本文列出的许可/署名文本入库。

## 包体

| 时点 | `pet-app/` 体积 |
|---|---|
| P66-S2 前（S1 占位） | 48,248 B |
| P66-S2 R5 素材入库后 | 5,334,702 B ≈ 5.1 MiB |
| P66-S7 收口复核 | 6,207,013 B ≈ 5.92 MiB |
| P67-S7 收口复核 | 6,549,723 B ≈ 6.25 MiB（新增 ground/behavior/gesture/skin 代码与皮肤协议；不含运行期 A8 模型/帧包/Core） |

其中立绘/眨眼/网格/预览 ≈ 2.13 MB、`live2d/` 备用 ≈ 3.06 MB；远低于 §5.2 的 ≤25 MB 目标（不含 Electron 运行时）。
S3 若接 Live2D 再决定是否把 4096 贴图压到 2048。

## S7 发布前复核（2026-12-13）

- 逐帧包（7 个 WebM + manifest + SOURCE.txt）仍在**运行期** `data/pet/packs/aboutme/`，`git ls-files` 查不到；
  发布清单从 git 对象生成，因此不会把非商用素材带进包。
- A8 Q 版模型（63 文件 / 4,265,792 B）、`skin.json`、Cubism Core：只在运行期 `data/pet/models|skins|core/`，
  `git ls-files data/pet` = **0**（P67-S7 实测）；`PET-ASSETS`/`THIRD-PARTY`/页面许可卡写明 CC BY-NC-SA 4.0、
  署名 上善无形 / ZipZipPipe / 氵六青、非商用、相同方式共享、未改模型。
- 本地模型/皮肤（`开发交互/DeepSeek免费公皮`、`data/pet/models/`）不在 git、不在发布包；页面只展示本机已装。
- Live2D Cubism Core 仍按官方渠道单独获取，不入库、不随包分发；只有显式选 `skin.backend=live2d` 才加载。
- 本机 `_work/P66/ref/`、`_work/P67/ref/` 的参考项目整包不进仓库；只保留本文列出的许可/署名文本与
  `pet-app/assets/THIRD-PARTY.md`。
- 电脑权限（S6）**deferred P68**，不影响素材/许可；P67 桌面不新增任何第三方素材入库。


## 检查

```powershell
node scripts/test-doc-links.mjs
node scripts/test-doc-size.mjs
node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs
```

## P68 原创小鲸鱼：原始素材与许可

> P68 起有了**主人原创**的形象（原创小鲸鱼少女），与上面三份第三方素材无关；
> 运行期素材仍只在 `data/pet/`，**帧包不进 git**。

| 项 | 内容 |
|---|---|
| 角色/形象 | **主人原创**（项目自有），不是第三方二创；**但可再分发/许可归属尚待主人确认（D-06）**：本轮不将其列为 Apache-2.0 授权、不随公开包；旧文档“随仓库 LICENSE（MIT）”仅是历史口径，不构成当前 Apache-2.0 授权 |
| 来源链路 | 手绘/生成（2048×2048 白底正视图）→ **See-through** 自动拆层（23 层）→ **PSD2Live** 自动绑定（40 变形器 / 90 参数 / 28 物理组 / 22 条 clip）→ 本仓 `pet-app/tools/bake-frames.mjs` 烘帧（VP9 + alpha + manifest） |
| 入仓库的原始素材 | `assets/pet-character/`：`source-see-through-1280-v2.png`（拆件输入图）、`seethrough_output.final-v2.psd`（定稿分层 23 层）、`actions.json`（22 条 clip 声明）、`replay.json`/`replay.mjs`/`make_replay.py`（可重放绑定，换形象用）、`NOTES.md`（重做说明）。合计约 **8.4 MiB** |
| 不进仓库 | 运行期帧包（`data/pet/packs/<id>/`，约 6.5MB 的 22 条 WebM + manifest）、`frames/` 导出序列（约 380MB）、`seethrough_output.psd`（15.3MB 原始输出）、`arms-*.psd`（垂手失败试验）、`_work/P68/` 全部证据 |
| 进度核对 | `git ls-files data/pet` = 0；发布清单从 git 对象生成，所以帧包/PSD 原图不会被带进发布包 |

### 开发期工具（不进仓库、不进发布包、不随包分发）

| 工具 | 是什么 | 许可 | 怎么用 |
|---|---|---|---|
| **See-through** | 自动拆层（立绘 → 分层 PSD），研究项目 | 按上游研究项目许可，**仅本机开发期使用** | 手动把源图喂进去拆层；产物只有 PSD，没有把工具代码/模型带进本仓库 |
| **PSD2Live 3.11.0** | 2.5D 绑定/物理/动作（本机 `<本机路径>\`，portable，190.3MB） | **GPL-3.0** | 只在本机当**外部工具**用：`replay.mjs` 通过它本机的 MCP HTTP 接口发操作，**不复制、不链接、不修改其代码，也不随包分发**；仓库里只有我们自己写的重放脚本与 PSD/JSON 数据。GPL 义务不延伸到本项目代码 |

- 两款工具都**不在 git、不在 `pet-app/`、不在发布包**，用户装本项目不需要它们；它们只用于「制作」这一步。
- 重做一次的命令、崩溃绕过与坑：`assets/pet-character/NOTES.md`；
  绑定崩溃规律与兼容性说明见 [COMPATIBILITY.md](COMPATIBILITY.md)。

### 以后换第三方模型怎么办

- 若以后改用**第三方模型/立绘**，按本页已有的非商用边界处理：先确认许可（CC BY-NC-SA / 禁止商用 / 署名要求），
  再决定「运行期导入」还是「进仓库」；**默认仍是运行期 `data/pet/`、不进 git/发布包**，
  许可与署名写进本页和 `skin.json` 的 `license`，并在页面「参考与许可」卡显示。
- 主人的原创形象可以继续直接用；换掉它不需要动代码，只需换 PSD/帧包（见 [PET.md](PET.md) §16.2）。

## P70 中国风夏装（`genzai-v4`）与水彩鲸：原创素材、工具与运行期资产

> P70（2026-12-15 修复轮 fix6–fix9 完成，主人重启验收 fix9 并明确说「通过」；版本仍 1.27.0、本地 annotated tag `v1.27.0` 已打（仅本地，未 push/未发布））
> 的新形象和隐藏形态都是**主人原创**，不是第三方二创；素材与 P68 原创小鲸鱼同口径（项目自有），**但本轮按 D-06 仍列为权利待确认：不列为 Apache-2.0 授权、不随公开包；旧文档的 MIT 口径仅历史**。**生图额度：第一版 0 次；修复轮两张嘴补丁用 2 次（15 次里，剩 13 次）**。
> 用户指南见 [PET.md](PET.md) §17；制作源/修复链/重建步骤/贴图取舍见 `assets/pet-character/v4/NOTES.md`
> 与 `assets/pet-character/v4/fix/README.md`。

| 项 | 内容 |
|---|---|
| 角色/形象 | **主人原创**「GENZAI · 中国风夏装」：五头身正面立绘（铁盆、鳍耳、水尾、中国结、薄纱裙、裤/袜/凉鞋）；隐藏形态为**主人原创水彩小鲸鱼** |
| 来源链路 | 主人 7 张白底源图 → See-through 本地 WebUI 拆层（本地 1024 输出）→ 脚本修补成第一版 **26 层定稿 PSD** → PSD2Live 3.11.0 自动绑定（31 网格 / 40 变形器 / 101 参数 / 36 物理 / 22 条 clip）→ 本仓 `bake-frames.mjs` 烘帧（VP9 + alpha + manifest）；第一版验收后经 **fix6–fix9** 修复（短 ID/materialize → 嘴补丁/中国结/尾/呆毛曲线 → 主人最终 28 层拇指/领口/手部细节 → fix9 显式 `layer_draw_order` 修 moc3 脖子层序） |
| 入仓库的原始素材（`assets/pet-character/v4/`） | `source/` 7 张源图 + README（8 文件 13,544,276 B；`105DA…` 主立绘、`B226…` Q 版备用、`C880…` 水彩鲸、三视图/头部细节/服装拆解/9 表情 4 张参考页）+ **`v4-final.psd`（主人最终 28 层 / 1024×1024 / 2,363,329 B）** + `v4-final-rig.psd`（fix8 归档源 PSD，32 层 / 2,197,695 B；层栈≠draw order、不能重 generate）+ `tools/`（第一版修层/绑定/导出/烘焙后处理/贴图/hit 脚本，24 文件 225,186 B）+ `whale/`（水彩鲸脚本与说明，25,180 B）+ `fix/`（**最终修复链 fix6–fix9**：最小脚本、主人四层源 PNG、2 张生图嘴补丁 + skinmatch、S12 运行期校验脚本、说明，49 文件 229,902 B）+ `NOTES.md`（14,501 B）；合计 **86 文件 / 18,600,069 B（约 17.7 MiB）**；**旧 P68 素材未动** |
| 不进仓库 | 运行期帧包 `data/pet/packs/genzai-v4/`（24 文件 / 8,609,460 B）、模型 `data/pet/models/genzai-v4/`（43 文件 / 2,789,087 B；moc3 1,941,376 B sha `d7931aaa…`；运行期贴图 2048/256/256）、皮肤 `data/pet/skins/genzai-v4/{skin.json,preview.png}`、水彩鲸 `data/pet/whale/`（3 文件 / 196,568 B）、Cubism Core（`data/pet/core/`）、`_work/P70/s10/frames-fix8/`（1419 帧 / 407,307,908 B）、`_work/P70/s10/export-fix9/`（43 文件 / 3,854,912 B）、`_work/P70/s12/export-fix8-4096/`、`project-v4-fix*.psd2live`、所有证据/探针/中间 PSD |
| 预览 | `data/pet/skins/genzai-v4/preview.png`（420×586，205,753 B，fix8 idle 首帧，运行期，不入库；页面 `/pet/skin/preview`） |
| 许可/署名 | 形象/水彩鲸：主人原创、项目自有，但**权利待主人确认（D-06），不列 Apache-2.0 授权、不随公开包**；仓库里的工具脚本是本项目自写（Apache-2.0）；**没有引入任何第三方美术**；2 张生图嘴补丁也是项目内素材（同待确认） |
| 运行期默认 | 仅本机 `data/pet/settings.json`：`skin.id=genzai-v4`、`skin.backend=hybrid`；代码默认不硬编码；页面可切回 P68/Q 版 |

### 开发期工具（外部，不进仓库/发布包/不随包分发）

| 工具 | 是什么 | 许可 | 边界 |
|---|---|---|---|
| **See-through 本地 WebUI** | 单张立绘 → 分层 PSD（带遮挡补画）；P70 用本地 1024 输出（网页 1280 版因缺水柱/凉鞋/头饰杂块被弃用） | 上游 **Apache-2.0**（研究项目；本机开发目录，模型缓存/工具本体都在本机、不入库） | 只在本机制作期使用；**源码/模型/安装包不进仓库、不进发布包**；仓库只留它的 PSD 成果与说明 |
| **PSD2Live 3.11.0** | PSD 自动绑定/物理/动作，导出 `moc3` + PNG 序列（本机外部工具目录，GPL-3.0） | **GPL-3.0** | 只作**外部工具**：归档脚本通过它本机 MCP HTTP 接口操作（仓库脚本只留环境变量 `P70_PSD2LIVE_*`，不写本机路径），**不复制、不链接、不修改其代码，也不随包分发**；`motion_put` 约每 3–4 次崩进程（制作期问题，运行时不依赖它）；第一版 moc3 导出 91 losses，fix6 短 ID/materialize 后最终 **7 losses**（parameter_grid 近似；P68 为 78）；`rig_edit_structure static` 改 draw order 不保证进 moc3，最终 neck 用显式 `layer_draw_order` 修好；未在 Cubism Editor 验证 |

- 两个工具都不在 git、不在 `pet-app/`、不在发布包；用户装本项目不需要它们，只在「制作/换形象」这步用。
  重做命令与坑：`assets/pet-character/v4/tools/README.md`、`assets/pet-character/v4/fix/README.md`、`tools/s2/R3.md`、
  `tools/s3/S3-HANDOFF.md`、`tools/s4/R1.md`、`fix/fix9/README.md`、`fix/runtime/README.md`。
- 本地 `开发交互/形象/`、`_work/P70/` 的证据/拆件输出/4096 备份都不进仓库、不进发布包；发布清单从 git 对象生成，
  `assets/` 在发布排除表（`scripts/release-excludes.mjs`）。
- **不能重新 generate rig**：`v4-final.psd`（主人 28 层）是源层栈/人工作品，`v4-final-rig.psd`（fix8 32 层）的层栈也不是
  draw order；二者都不能还原 fix5b–fix9 的材质化、曲线、嘴补丁、短 ID、drawOrderOverrides。最终 rig 工程是工作区
  `_work/P70/s10/project-v4-fix9.psd2live`，最终导出 `_work/P70/s10/export-fix9/`，帧 `_work/P70/s10/frames-fix8/`。

### 运行期贴图优化（2048 / 256）与回滚

- 运行期 `data/pet/models/genzai-v4/v4-final.4096/` 三张 4096×4096 RGBA 贴图会占约 192MB：只把**运行期副本**改成
  `texture_00` **2048×2048**（fix8/fix9 运行期 305,293 B）、`texture_01/02` **256×256**（380 B / 377 B）；
  `moc3`/`model3`/UV/动作/帧包/皮肤语义未改。最终运行期贴图 **2048/256/256**。
- 效果：第一版 S7 10 分钟可见态全进程私有内存峰值 641.6MB → **397.7MB**、隐藏 **301.9MB**；DPR2 固定 8 态平均 RGB 差
  约 1.7/255、脚底/高度差 0。**最终 fix9（S12 R3）**：可见 10min **344.0MB <400**（t=0，GPU 176.8；30s 后 297.6；
  稳态 292.2–313.9 avg 301.2；末 293.9；CPU 1.2%/1.43%；fps 30.1；无 error）；隐藏 10min **仅 t=0 启动瞬峰 420.9MB >400**
  （GPU 247.1；30s 后 351.0；稳态 346.1–361.8 avg 356.1；末 361.6；CPU 0.8%/1.06%；fps 0；21/21 hidden、hiddenRestored=true；
  无 error），按 A 接受为已知限制；**30s 后稳态均 <400，不宣称“全时段≤400”**。修复后关键回归 17/17 exit 0、脚本测试 32/32 exit 0；
  测试 Electron 残留 0、运行期 69 文件未变。修复轮 S12 fix8 对照：2min 363.8MB；可见 10min 两次 t=0 峰 404.8/442.7MB
  （30s 后 338–353MB）。**主人 2026-12-15 选 A：接受 t=0 启动瞬峰为已知限制**，不做延迟 Live2D 启动加载优化；
  证据 `_work/P70/s12/R3.md`。
- 原 4096 备份在 `_work/P70/s12/export-fix8-4096/`（fix8 43 文件，含三张 4096 PNG）与 `_work/P70/s7/backup/genzai-v4-model-4096/`（不入库）；
  S3 导出原件在 `_work/P70/s3/live2d-export/` 未改。回滚 = 把三张 4096 PNG 拷回运行期 `v4-final.4096/`；重装/重导模型会覆盖回 4096，
  重装后重跑 `assets/pet-character/v4/tools/downscale-textures.py`，或拷回 2048/256 副本。
- 说明：贴图 01/02 内容极少（alpha>0 分别 153/127 像素），256 在采样 8 态与全量探针下与 4096 等价；未逐 drawable 审计每个稀有动作。

### 检查

```powershell
git ls-files data/pet          # 必须 0 行
node scripts/test-pet-hybrid.mjs
node scripts/test-pet-runtime-fallback.mjs
node scripts/test-release-privacy.mjs
node scripts/test-doc-links.mjs
```

## P71-S4：夸张表情 exp3 + pro 飞行 motion（2026-12-16）

- **源（进仓库）**：`assets/pet-character/v4/s4/expressions/`（8 个 `.exp3.json`：laugh/cry/rage/faint/star/aggrieved/speechless/soul）、
  `assets/pet-character/v4/s4/motions/`（`v4-final.actFly.motion3.json`、`v4-final.actFlyHover.motion3.json`）、
  `assets/pet-character/v4/s4/README.md`、生成器 `assets/pet-character/v4/tools/s4/build_s4.mjs`。
- **运行期（不进 git）**：`data/pet/models/genzai-v4/`（新增 8 exp3 + 2 motion3，更新 `v4-final.model3.json` 的 Expressions/Motions）、
  `data/pet/skins/genzai-v4/skin.json`（actions.fly/fly-hover、expressions 新 8、hybrid 路由）；改前备份在 `_work/P71/backup/pre-s4/`。
- **来源/次数/许可**：全部基于现有 genzai-v4 模型已有参数由本仓库脚本程序化生成（JSON 关键帧/表情参数）；
  **AI 生图/生视频 0 次**；未使用第三方素材或代码；形象资产本轮按 D-06 列为权利待确认，**不列 Apache-2.0 授权、不随公开包**（旧文档 MIT 口径仅历史）。
- **没改**：S2 的 `v4-final.moc3` / `physics3.json` / 贴图（2048/256）/ 既有 exp3 与 motion3；
  `assets/pet-character/flash/**`、`data/pet/packs/flash/**`、`data/pet/skins/flash/**`（S3 正在返工拆件）。
- **共用特效层**：`plugins/dsh-genzai-sim-agi/pet-app/src/renderer/expression-fx.js` 程序化 Canvas 绘制（无图片素材、无 AI）。
- **闪版夸张 8 美术**：待 S3 返工后另接；S4 仅用现有 6 个基础表情 + 特效层兜底（接口标 `degraded:true`），不新增素材。
- **校验**：

```powershell
node assets/pet-character/v4/tools/s4/build_s4.mjs --check
node scripts/test-pet-s4.mjs
node scripts/test-pet-flash.mjs
```

阶段交付时未验的真实 Electron/桌宠画面（表情特效位置、飞行观感）未逐项书面确认；最终验收记录见 `_work/P71/ACCEPT.md`；阶段证据 `_work/P71/s4/REPORT.md`。

## P71-S2 / S2-fix：Live2D 待机物理与主人 4 条反馈（2026-12-16）

- **源/说明（进仓库）**：`assets/pet-character/v4/fix/s2/`（S2 制作脚本、`ROOT-CAUSE`/`S2-OPS`/指标/对比；见该目录 README）；改后最终 rig 工程与导出在工作区 `_work/P71/s2/work/`（`project-v4-s2-fix-final.psd2live`、`export-s2-fix4/`），不入库。
- **运行期源说明（重要）**：最终运行期模型来自 **2026-12-16 的 S2-fix**（`_work/P71/s2/R9.md`）：`data/pet/models/genzai-v4/` 53 文件 / 2,866,393 B；moc3 sha `2fc16d0a…a794342d`、physics3 `d0bf2380…a0ade82272`、cdi3 `a0889652…06783e55`、model3 `a2392b95…9246bd386`、texture_00 `1d718442…2dbb4`（S12 核对一致）。
- **旧 `fix/s2` 档案已被超越**：`assets/pet-character/v4/fix/s2/` 里的 S2 pre-fix 值（BREEZE 幅度/swing 幅度/物理权重/README 数字）是 2026-12-15 第一版；**以 2026-12-16 S2-fix（`_work/P71/s2/R9.md`）与当前运行期为准**。S2-fix 改的 7 个 BREEZE 值在 `live2d-engine.js`，运行期模型改动（盆绑 AR、裤片去除、幅值）未回写该旧档案。
- **来源/许可/AI**：全部基于主人原创 `genzai-v4` 模型与项目自有脚本；**AI 生图 0 次**；无第三方素材；形象资产本轮按 D-06 列为权利待确认，**不列 Apache-2.0 授权、不随公开包**（旧文档 MIT 口径仅历史）。
- **没改**：贴图仍 2048/256，losses 7，旧 P68/旧皮肤/帧包/表情未改；`data/pet/chat`、角色/记忆/settings 未改。
- **校验**：`node scripts/test-pet-sway.mjs`、`node scripts/test-pet-hybrid.mjs`、`_work/P71/s12/evidence/probe-desktop*/probe-report.json`；回滚备份 `_work/P71/backup/pre-s2-fix/`、`_work/P71/s2/backup/model-pre-install/`。

## P71-S3：flash（Q 版）素材来源 / 许可 / AI 草稿（2026-12-16）

- **源（进仓库）**：`assets/pet-character/flash/`（86 文件 / 20,736,429 B，含 S3-fix）：`source/B226…png`（主人原创 Q 版原画副本，原图未改）、`source/seethrough-web-1536/`、`parts/`（43 个 RGBA PNG，含程序化五官/道具）、`rig/`（`rig.json` 40 部件、`bake-actions.json`、`chains.json` 2 条、`coverage-mask.png`、`skin.template.json`）、`actions.json`（17 动作 708 源帧 + faces）、`tools/`（`build_parts.py`、`build_face_props.py`、`make_part_previews.py`、`build_actions.py`、`render.py`、`make_skin.py`、`verify_basin_follow.py`、README）。
- **运行期（不进 git）**：`data/pet/packs/flash/`（19 文件 / 8,338,977 B；17 WebM + manifest + .bake，512×576@24fps crf32）与 `data/pet/skins/flash/`（2 文件 / 320,067 B）；`data/pet/packs/genzai-v4`、`skins/genzai-v4`、`models/genzai-v4`、`settings.json` 未动。
- **来源/次数/许可**：全部来自主人原创 B226 原图或本项目脚本**程序化绘制**（五官部件、盆中米饭、筷子、小碗草稿、腮红）；**AI 生图/生视频 0 次**；未使用第三方素材/代码；程序化草稿在 `rig.json` 标 `"draft": true`，**未审不宣称定稿**；形象资产本轮按 D-06 列为权利待确认，**不列 Apache-2.0 授权、不随公开包**（旧文档 MIT 口径仅历史）。
- **S3-fix**：`parts/ribbon.png` 里误切的 2,781px 裤色连块归还 `leg_r.png`（静态 0px 差）；`verify_basin_follow.py` 证明盆跟提盆手（708 帧握点误差 0）。证据/备份 `_work/P71/s3/backup/pre-fix-03/`。
- **没改/边界**：`data/pet/chat`/角色/记忆/settings/旧皮肤；无侧/背/坐姿，吃白饭举筷为缩放近似（见 `docs/PET.md` §23.3、`_work/P71/s3/REPORT.md`/`FIX-03.md`）。
- **校验**：`node scripts/test-pet-flash.mjs`、`node plugins/dsh-genzai-sim-agi/pet-app/tools/flash-check.mjs`、`flash-smoke.mjs`；回滚删运行期 `packs/flash`+`skins/flash` 或还原备份，仓库 `git revert` 对应提交。

## P71-S5：形态/大小/鲸鱼/飞行的运行期源说明

- 运行期未新增美术：`data/pet/skins/flash`（S3）、`data/pet/models/genzai-v4`（S2）、`data/pet/whale/`（P70）沿用；新增 `settings.formSizes` 只是用户设置（不进 git）。
- 源（进仓库）：`pet-app/src/form-manager.js`、`form-geometry.js`、`menu.js`、`character.js`、`whale-renderer.js`、`mesh-engine.js` 等代码；证据 `_work/P71/s5/`。
- 未逐项书面确认：真实多屏/拔屏/DPI 目检、真实 Electron 形态时序（主人整体验收通过；残项保留）。

## P71-S10/S11：手机桌宠素材包（运行期）

- `<数据根>/mobile/pet-assets/`（不进 git）：由 `node scripts/build-mobile-pet-assets.mjs` 从已装运行期素材只读生成；34 条 / 13,103,761 B / 版本 `pet-v1-0e07b27e60ba`（flash 18、pro 13、鲸鱼 3）。许可全为项目自有/主人原创；**手机 pro 是 genzai-v4 帧包近似，不含 moc3/贴图/Cubism Core**；当前版本只在主人自己的电脑↔手机间传输，若将来随独立 App 分发需另核。详见 [MOBILE-PET-OFFLINE.md](MOBILE-PET-OFFLINE.md)。

## P72-S9：旧形象归档清理（2026-12-18，R31/R32）

- **归档位置（项目外工作区，不永久删）**：`_work/trash-2026-12-18/P72-legacy-art/`（P75-S8 起冷存到 `E 盘冷档 genzai-backup/P75/2026-12-19\_work\trash-2026-12-18\P72-legacy-art/`；映射/恢复见工作区 `_work/ARCHIVED-P75-S8.md`），`MANIFEST.md`/`MANIFEST.json` 逐文件记录原路径、大小、SHA-256、原因与恢复方法；共 18 个条目 / 279 文件 / 230,075,673 B（约 219.42 MiB）。参考副本/许可原件在 `_work/reference/P72-legacy-art/`。
- **归档对象**：
  - 运行期旧回退：`data/pet/packs/{aboutme,genzai-whale,flash}`、`data/pet/skins/{ds-whale-girl,genzai-whale,flash}`、`data/pet/models/ds-whale-girl`；
  - 手机旧 flash 帧：`data/mobile/pet-assets/flash`（新手机 flash 素材 `data/mobile/pet-assets/motion`（flash-next 动作图）保留）；
  - 仓库旧资产：`assets/pet-character/flash/`（旧拆件/rig/parts/source）、P68 旧原创形象散件（`assets/pet-character/{actions.json,replay.json,replay.mjs,make_replay.py,NOTES.md,seethrough_output.final-v2.psd,source-see-through-1280-v2.png}`）、`pet-app/assets/models/whale-maid/`；
  - 旧草稿：`开发交互/形象/`（24 文件 / 149.13 MiB；关键定稿 PSD、拆件报告、拆件输入图、表情图、三视图副本保留在 `_work/reference/P72-legacy-art/draft/`）。
- **保留（活跃）**：当前 pro `genzai-v4`（`data/pet/{packs,skins,models}/genzai-v4` 与 `assets/pet-character/v4` 源）；新 flash-next（`data/pet/packs/flash-next` 与 `assets/pet-character/flash-next` 源，含 README/STYLE/LEDGER/anchors/prompts/mobile-manifest）；水彩小鲸鱼 `data/pet/whale` 与 v4 源；`assets/deepseek娘.png`、`data/` 角色/头像/记忆/聊天/审计等用户内容；`data/pet/core`（Live2D Core 运行库）；`data/mobile/pet-assets/{pro,whale,motion}`；placeholder 占位小鱼 `pet-app/assets/models/placeholder/`。
- **回退换代（代码）**：`main.js` 旧 aboutme/genzai-whale/ds-whale-girl 回退读取已删除；请求皮肤仅解析自身，旧皮肤请求或失败回落当前 pro `genzai-v4`，pro 也不可用时 `rendererModel` 仍下发占位基线→renderer placeholder 小鱼（不白屏）；新 flash 由 `readMotionFlashPackDir` 识别 flash-next 为 **motion-only** 上下文，`flashAvailable()` 依 motion runtime live + flash 能力，motion 不可用/坏包→回 pro 或 placeholder；旧内置 whale-maid 内置模型/Live2D 回退 URL 移除；`runtime-fallback.js` 的 `skinFallbackOrder` 不再含旧链；`motion-pack.js` 默认路径改 `packs/flash-next`；`pet-brain.js` 动作图路径同改；`src/pet-config.js` 默认皮肤改 `genzai-v4`；页面/路由内置预览改 placeholder/当前皮肤。
- **手机素材**：`scripts/build-mobile-pet-assets.mjs` 不再必需旧 packs/flash（旧 flash 帧只在自定义/夹具源存在时兼容可选生成）；真实 `data/mobile/pet-assets/` 已重建为 **pro 13 + whale 3 = 16 条 / 4,467,425 B / 版本 pet-v1-cd535f72b8ce**（forms: pro/whale；licenses: pro/whale），旧 flash 帧目录归档，`motion/` 54 文件 46.73 MiB（新 flash-next 动作图）原样保留。`src/mobile/pet-assets.js` 校验器允许无旧 flash 形态（pro/whale 必需；含 flash 条目/许可时仍要求 flash 形态）。
- **许可/来源**：旧第三方许可原件保留并随归档（aboutme-pets 上善无形/ZipZipPipe/氵六青；A8Chann/dsh-pet-live2d CC BY-NC-SA 4.0；YunYueSama whale-maid 大肥鱼项目署名许可 1.0 非 MIT，原 LICENSE-ASSET.txt/md/README 副本在 `_work/reference/P72-legacy-art/licenses/whale-maid/`）；旧 flash 拆件 README/NOTES 副本在 reference。当前 genzai-v4/flash-next/水彩鲸为项目内主人原创派生，但按 **D-06 权利待主人确认**：不列 Apache-2.0 授权、不随公开包；flash-next 的生成次数/费用见其包内 `LEDGER.md` 与 `_work/P72/s6/` 证据。最终致谢与边界以 [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md) / [THIRD-PARTY.md](THIRD-PARTY.md) 为准。
- **未动**：`data/` 用户内容（chat/profile/记忆/头像/审计）、`git` 历史、`_work` 证据原件、`data/pet/chat`；`data/pet/tmp` 是当前 desktop Add-Type 运行期临时目录（499 临时编译文件，.67 MiB），非旧形象资产，暂留不动。
