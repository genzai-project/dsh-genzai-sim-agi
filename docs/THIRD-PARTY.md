# 第三方许可声明与边界（THIRD-PARTY）

> 本文记录 **第三方许可/声明文件的保留位置、Apache-2.0 的覆盖边界、未核实项与不随包素材**；逐项的名称、上游链接、版本、许可证据、用途/吸收点与「完整版需自备」清单见面向用户的 **[致谢与依赖说明（ACKNOWLEDGEMENTS）](ACKNOWLEDGEMENTS.md)**。两文同一口径，如有更新请同步修改并以各自官方上游条款为准。
>
> 最后更新：2026-12-20（P77-S11：Apache-2.0 / NOTICE / 致谢 / SnowLuma 未核实口径 / 权利待确认素材边界）。
> 本文是工程层面的合规记录，**不是法律意见**；正式商用/再分发前请由项目方确认具体适用条款。

## 1. Apache-2.0 只覆盖本项目有权许可的部分

- 根 [LICENSE](../LICENSE) 是 **Apache License 2.0 官方标准全文**（版权行 `Copyright 2026 The GENZAI Project Authors`）；根 [NOTICE](../NOTICE) 记录项目名、版权署名与第三方边界。**旧 MIT 许可不再适用于本项目当前版本**；第三方自身采用 MIT 的组件仍按其 MIT 许可，历史版本/历史前身项目按当时许可记录，不构成本项目当前授权。
- 本项目代码、原创文档与原创 LOGO「星汐鲸 / Star-spout Whale」等由 **The GENZAI Project Authors** 以 Apache-2.0 提供；不绑定个人账号。
- **第三方组件各按原许可**（MIT / Apache-2.0 / 自定义非商用 / CC BY-NC-SA 4.0 / 专有等），**不包含在本项目 Apache-2.0 授权内**；本项目不替第三方授予任何权利，也不声称「全部可商用」。
- 根 `LICENSE` **不混入**大量第三方说明（旧版那段 MIT 附录、SnowLuma 非商业结论、组件表与“后续移除依赖”承诺已删除/移出）；第三方内容在 `NOTICE`、本文、[ACKNOWLEDGEMENTS](ACKNOWLEDGEMENTS.md) 与各组件随附的 LICENSE/NOTICE 中。

## 2. 随包保留的第三方许可与声明文件（不得删除）

| 组件 | 保留文件/声明 |
| --- | --- |
| `tiny-pinyin` 1.3.2（MIT） | `src/vendor/tiny-pinyin/LICENSE`、`src/vendor/tiny-pinyin/README.md` 与包装文件头 |
| `@noble/{ciphers,curves,hashes,post-quantum}` 浏览器版（MIT） | `plugins/dsh-genzai-sim-agi/mobile/vendor/noble/<pkg>/LICENSE`、`importmap.json`、`manifest.json`（逐文件 SHA-256） |
| `pixi.js` 7.4.3 / `pixi-live2d-display` 0.4.0 / `gawuwuwu/dsh-live2d` 兼容层（MIT） | `plugins/dsh-genzai-sim-agi/pet-app/vendor/NOTICE.md`（版本/体积/SHA-256/许可）；各 vendor 文件头版权/许可 |
| `br0ny4/dsh-live2d-pet`（MIT）→ 网格引擎改写 | `plugins/dsh-genzai-sim-agi/pet-app/src/renderer/engine/mesh-engine.js` 文件头保留 `Copyright (c) 2026 br0ny4` 与 MIT 修改说明；`docs/PET-ASSETS.md` 记录取用/修改 |
| `wechatauto-replica` 1.3.0.3（Apache-2.0） | `wechat-helper/vendor/NOTICE.md`；`wechat-helper/vendor/wechatauto/dist-info/licenses/LICENSE`（标准 Apache-2.0 全文，SHA-256 `c71d239d…d35d0ab4`）、`dist-info/METADATA`、`MANIFEST.sha256`（88 行）、`UPSTREAM-README.md`；副本逐字节不改 |
| `Live2D Cubism Core` 5.1.0（Live2D 自有许可，**非 MIT/Apache**） | **不入库、不随 zip**；仅运行时从 Live2D 官方直链取到用户数据目录 `<data>/pet/core/`，加载文件保留其文件头版权声明；许可/条款按 Live2D 官方 |

`wechatauto-replica` 细节：来源为 PyPI wheel `wechatauto_replica-1.3.0.3-py3-none-any.whl`（上游仓库 <https://github.com/fanyuantaier/wechatauto-replica>，METADATA Homepage/Repository）；上游 `Author` 字段是包作者字段 `wechatauto-replica`，wheel 的 LICENSE 附录仍是模板占位符（未填个人版权人），**本文不臆造版权人**，只保留原文与元数据。`wechat-helper/vendor/wechatauto/bin/silkdec.exe` 及随附 C 源是**随上游 wheel 分发**的第三方内容（不是本项目自建），按 Apache-2.0 包内声明/上游许可保留声明，不称本项目原创。仅 `--adapter vendor` 真实适配层需要它；`fake`/mock 不需要。上游 Python 依赖不随仓库（清单见 `wechat-helper/requirements.txt` 与 ACKNOWLEDGEMENTS §4）。

## 3. SnowLuma 与 `@snowluma/sdk` / `@snowluma/mcp`（不换依赖，决定 C；许可以上游为准、本次未核实）

- **事实（2026-12-20 盘点）**：`node_modules/@snowluma/sdk/package.json` 与 `@snowluma/mcp/package.json` 的 `license` 都是 `SEE LICENSE IN LICENSE`，但两个安装包目录里**没有 LICENSE 文件**（只有 dist/README/CHANGELOG/VERSIONING/package.json）。旧文档曾引用的上游 GitHub 仓库地址在本次核实中返回 404；**本轮无法从上游确认其现行具体许可条款**。
- **统一口径**：`@snowluma/sdk`、`@snowluma/mcp` 是第三方依赖，本轮**保留不换**（决定 C）；不包含在本项目 Apache-2.0 授权内；其许可与使用/再分发条件**以其官方发布为准（本次未能从上游核实）**。不再沿用旧 `LICENSE` 中“非商业许可 §1 的直接结论/受同一份非商业许可约束”等未经本轮核实的断言；也不写“全部可商用”。
- **SnowLuma 本体**：第三方 QQ 运行时，**不随仓库/不随发行 zip**，需用户自备；本项目仅通过 OneBot v11 协议通信并只读其本地配置用于发现 token，不安装/复制/打包/自动部署其本体。
- **postinstall 机械修补（据实说明）**：`package.json` 的 `postinstall` 运行 `scripts/patch-snowluma-sdk.mjs`，对**本机 `node_modules/@snowluma/{sdk,mcp}` 安装副本**的 `dist/**/*.js` 做一次机械修补——只给相对导入补 `.js` 扩展名，以绕开包自身 ESM 打包问题。它**会修改本地安装副本**（所以不能写“从不修改 SnowLuma 任何副本”）；只作用于本机 npm 安装副本，**不进入本仓库/发行 zip，不修改上游源码仓库或 SnowLuma 本体**。删依赖须与替换客户端同批评估；本轮不做替换。
- **不再承诺“后续版本移除两个依赖”**：旧 LICENSE 附录中的移除承诺与决定 C 冲突，已删除。如未来调整依赖策略，由后续计划另行决定并重新核对许可。
- `@snowluma/mcp` 当前 `src/` 运行时未直接 import（仅部分脚本/测试使用）；`@snowluma/sdk` 运行时使用。两者都仍按决定 C 保留在依赖声明中。

## 4. 参考/借鉴/历史项目的许可边界（摘要）

- **dsh-video-storyboard 0.8.1（Apache-2.0）**：思路参考（场景扫描/分格/渲染/字幕 token），未逐行复制，按当前接口重写；不随包。署名在 `plugins/dsh-genzai-sim-agi/tools/lib/storyboard-plan.mjs`、`storyboard-render.mjs`、`video-scan.mjs` 等文件头。详细吸收点见 ACKNOWLEDGEMENTS §3。
- **hunmer/aboutme-pets**（动作子集；上游 `PC2005-cloud/dsh-pet`）：**素材禁止商用、公开二创须署名上游**（不是 MIT/Apache）；不随仓库/发行包，仅可选放在用户数据目录 `data/pet/packs/aboutme/`；仅完整版用户自备并遵守其条款。
- **A8Chann/dsh-pet-live2d**：**CC BY-NC-SA 4.0**（署名/非商业/相同方式共享）；不随包，仅运行期用户数据目录；商业使用需另行授权。
- **so1lab/so1_dafeiyu（MIT）**：行为参考，不复制代码/素材。
- **psd2live（GPL-3.0）**：仅评估/制作期外部工具（见 `docs/PET-ASSETS.md`），不接运行时、不打包、不复制或链接其代码。
- **Mieksido/surfcore 0.8.8（MIT）**：**GENZAI 的直接前身**（0.x 线；不是 npm 依赖、不随包）。上游 <https://github.com/Mieksido/surfcore>，`v0.8.8` tag 指向 commit `0deb8261afe4c31b3127759ee4de36a1439cf422`（2026-12-20 只读核对）；保留副本 `package.json` 记录 `version: 0.8.8` / `license: MIT`，`LICENSE` 为 MIT 全文（版权行 `Derpyu520 and qq-bridge / QSH contributors`）。继承内容（QQ/B站 桥接、角色卡与记忆、控制台、提示词分层、更新链、旧数据根兼容 `SURFCORE_*`/`bili-whale-*`/`~/.dsh/surfcore`）逐条列在 [ACKNOWLEDGEMENTS](ACKNOWLEDGEMENTS.md) 的「前身与传承」小节；0.x CHANGELOG 归档于 `_work/archive-2026-11-28/CHANGELOG-surfcore-era.md`（P75-S8 起冷存，不随包）。**Mieksido/surfpet（MIT，旧文档登记）**：旧第三方桌宠已退役（P66-R1），不再使用/不随包，不是项目前身。**whale_girl / whale-girl-bot 4.1.8（AGPL-3.0）**：早期参考，未复用其代码/提示词/素材，不随包。
- **YunYueSama/codex-deepseek-pet（whale-maid 旧模型）**：大肥鱼项目署名许可 1.0（非 MIT/Apache）；P72 已归档，不活跃、不进发行 zip；见 `docs/PET-ASSETS.md` 与 `plugins/dsh-genzai-sim-agi/pet-app/assets/THIRD-PARTY.md`。
- **dsh-bili-whale / qq-mode-console**：已并入历史模块的**来源/许可待核（未核实）**；不断言 MIT/Apache，正式公开发布前由项目方补证或替换。代码合并/历史说明见 `docs/PROJECT-BOUNDARIES.md`。

## 5. 权利待确认素材、不随公开包与 D-06

以下素材未由主人确认可再分发，**不属 Apache-2.0 授权、不随公开发行 zip**；开发仓库中保留原始文件供本机开发/示例（`assets/deepseek娘.png` 按 `AGENTS.md` 不删、不改原图）：

- `assets/deepseek娘.png`（来源/作者/再分发权不明；名字/形象可能涉及第三方品牌/创作）；
- `assets/pet-character/flash-next/**` 与 `assets/pet-character/v4/**`（AI 生成/自研美术、prompts、PSD/图层/生成记录；无独立授权文件，部分内容可能引用第三方角色特征）；
- `plugins/dsh-genzai-sim-agi/pet-app/assets/**`（tray 图标、placeholder `fish.png`、skin-kit 模板、测试素材等；无独立授权文件；占位 manifest 已改为待确认/不可再分发，仅作回退）。

**构建边界**：`scripts/release-excludes.mjs` 是清单/发行 zip 的单一排除真源，排除任何名为 `assets` 的目录（根 `assets/` 与 `pet-app/assets/` 均不含在公开包；`node_modules`、`data`、配置、密钥、模型权重、证据等同样排除）。S2 `scripts/release-build.mjs` 从干净 git 提交生成发行 zip/清单时继续遵守该排除。**若后续公开仓库仍包含 tracked 的 `assets/`，由主人在发布轮按 D-06 确认权利/可再分发或另行清理/替换；本轮不删除、不改图、不擅自认定可发布。**

**旧 `assets/THIRD-PARTY.md` 引用澄清**：仓库根 `assets/` 下没有该文件；当前有效说明位于 `plugins/dsh-genzai-sim-agi/pet-app/assets/THIRD-PARTY.md`（已改为干净 UTF-8，记录项目自制图标/占位素材、br0ny4 MIT 参考、YunYueSama whale-maid 的归档署名（许可 1.0，非 MIT）与 vendor 表）。`pet-app/vendor/NOTICE.md` 已改为指向该实际文件；whale-maid 模型已归档、不在活跃运行/公开包，不再列作当前随包美术。

## 6. 旧文档过期项的更正

- **`ws`**：根 `package.json` 现无 `ws` 依赖；实际运行时直接依赖以 ACKNOWLEDGEMENTS §1 为准（旧文档把 `ws` 列为依赖的过期表述已删除）。
- **旧 LICENSE 中 SnowLuma 非商业结论 / 后续移除依赖承诺 / 大段第三方声明**：已按决定 C 与 S1 未核实结论从根 `LICENSE` 移出；现文只保留 Apache-2.0 标准全文与版权行，第三方边界在 `NOTICE` / 本文 / ACKNOWLEDGEMENTS。
- **`assets/THIRD-PARTY.md` 缺失**：见 §5 澄清；已修正引用与 `pet-app/assets/THIRD-PARTY.md` 的旧乱码。
- **旧 LOGO（大写 G /「AG」等）**：S10 已由原创「星汐鲸」替代，旧图形不列为当前项目品牌（仅 git 历史）。
- **旧图标/素材声明的 MIT**：项目当前版本统一 Apache-2.0；第三方 MIT（tiny-pinyin、@noble、pixi、pixi-live2d-display、gawuwuwu 兼容层、br0ny4 mesh-engine 声明、so1_dafeiyu 等）与历史前身项目 MIT 只作为第三方/历史记录保留。`docs/PET-ASSETS.md` 里原先「素材沿用 MIT」的表述已改为「权利待主人确认（D-06）、不随公开包、不构成 Apache-2.0 授权」。

## 7. 核验与门禁

- `scripts/test-p77-s11-about-license.mjs` 检查：根/插件/桌宠 `package.json` 的 `Apache-2.0`、APACHE 标准 `LICENSE` 与 `NOTICE` 署名、致谢覆盖（含前身与传承小节、surfcore 链接/MIT/0.8.8/继承落点、所有运行依赖真名/版本、关键第三方、参考项目、需自备项、原创 LOGO/文档、权利待确认项）、致谢清单每行的许可/随包字段与链接（缺失须显式写「未核实/无公开链接」）、SnowLuma 未核实口径与废除旧承诺/不可核实结论、vendor 许可文件保留、排除表仍排除 `assets/`。
- `node scripts/test-release-privacy.mjs` 对发布清单 0 命中（新文档/代码不含真实密钥、个人路径/账号/邮箱）；清单由 `node scripts/release-manifest.mjs` 从干净 HEAD 生成并 `--verify-ref HEAD` 0 问题。
- **未核实/风险**：SnowLuma 系具体许可未从上游核实；`dsh-bili-whale`/`qq-mode-console` 来源许可待核；部分外部运行时/Python 包/音频模型的许可未逐项核实；`assets/**` 与 `pet-app/assets/**` 权利待主人（D-06）。这些没有在本轮被写成“已通过/已确认”。
