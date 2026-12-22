# GENZAI 致谢与依赖说明（ACKNOWLEDGEMENTS）

> 面向用户与再分发者的第三方组件、前身与参考项目、需自备运行时清单。**阅读口径统一为六件事**：名称、仓库/官网链接、许可（及证据）、具体用途/吸收点、是否随仓库/随发行包、完整版需要用户自备什么。拿不到证据的写「未核实/以上游为准」，不编造。
>
> **法律边界**：本项目有权许可的部分采用 **Apache-2.0**，版权署名 **The GENZAI Project Authors**（见根 [LICENSE](../LICENSE) 与 [NOTICE](../NOTICE)）。本产品含第三方组件，各按原许可；Apache-2.0 **不覆盖**任何第三方组件。本文是工程层面的来源与许可记录，**不是法律意见**；正式商用或再分发前，请由项目方按各项官方条款确认。拿不准权利的素材不随公开包、不列为本项目 Apache-2.0 授权。
>
> **前身署名**：GENZAI 的前身是 **Mieksido/surfcore（MIT）**；前身以 MIT 发布，本项目保留其项目名、来源与许可副本作为历史记录。本文不把前身代码当作本项目原创，也不改变其当时许可。
>
> 相关文件：[第三方许可与声明](THIRD-PARTY.md) · [项目边界（前身/借鉴/依赖）](PROJECT-BOUNDARIES.md) · [兼容矩阵](COMPATIBILITY.md) · [安装/发布与排除边界](RELEASE.md) · [桌宠素材来源](PET-ASSETS.md) · [安全政策](../SECURITY.md)。

---

## 前身与传承：Mieksido/surfcore（0.x → GENZAI）

### 0.1 一句话

**GENZAI 的前身是 [Mieksido/surfcore](https://github.com/Mieksido/surfcore)（MIT，0.8.8）**。0.x 时期的产品名、设置窗口、QQ/B站 两条「手」、角色卡与记忆、控制台、提示词分层和更新链都来自这条线；**自 GENZAI 1.0（1.0.0）起独立演进，surfcore 不再作为产品名**，只作为前身/来源记录。

### 0.2 前身事实卡

| 项 | 内容 / 证据 |
| --- | --- |
| 项目名 | **surfcore**（历史仓库 `Mieksido/surfcore`；旧界面名不再作为当前产品名使用） |
| 仓库链接 | <https://github.com/Mieksido/surfcore> |
| 版本线 | 0.8.x；此前身基线为 **0.8.8**（GitHub tag `v0.8.8` → commit `0deb8261afe4c31b3127759ee4de36a1439cf422`，2026-12-20 只读核对）；仓库另有 `v0.8.9`、`v0.8.10-*`、`v0.8.11-*` 等后续 tag |
| 许可 | **MIT**：保留副本 `package.json` 的 `"license": "MIT"`；`LICENSE` 全文为 MIT License，版权行为 `Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors`（副本见下方追溯指针） |
| 与本项目的关系 | **直接前身**：GENZAI 从同一产品线继续，**自 1.0 起作为新项目独立演进**；不是 npm 依赖，也不是当前运行时的外部组件 |
| 是否随仓库/随包 | **否**：旧副本已清理，不随本仓库/发行 zip；仅保留历史记录与许可证据 |
| 需要用户自备什么 | 无（只是历史来源）。若要回看旧版，自行从上游 tag 获取，并按上游当时发布的许可使用 |
| 0.x 历史归档 | 见 §0.4：`CHANGELOG-surfcore-era.md`（347 段）与 P35 归档；P75-S8 起冷存在 E 盘冷档，不在仓库内、不随包 |

### 0.3 具体继承了什么（逐条，附本仓库落点）

> 写法：只列有文档/代码证据的项；每项都写清「继承了什么 + 现在在哪个文件/行为里」。没有证据的传说（例如具体某次合并 commit）不写。

| 继承项 | 具体继承了什么 | 本仓库落点 / 证据 | 许可 / 归属 | 是否随包 | 需用户自备 |
| --- | --- | --- | --- | --- | --- |
| **产品定位与人格结构** | 「给模型一个身份、一套会遗忘的记忆、一份作息、两只手（QQ / B站）和一个能坐在桌面上的分身」的产品句式与人格/记忆/作息三层结构 | `README.md` 首段沿用同一句式；`roles/` 人格卡、`examples/` 空角色包、记忆卡与 `src/character-persona.js` | MIT（前身，见 §0.5 许可副本）→ 现仓库对应实现按本项目 Apache-2.0（本项目有权部分） | 是（已是本仓库源码/文档） | 无；模型与 API 另需自备 |
| **QQ 桥接** | SnowLuma/OneBot v11 WebSocket 客户端、QQ 收发、会话映射、发送闸门、3100 控制台进程 | `src/bridge.js`、`src/bridge/**`、`plugins/dsh-genzai-sim-agi/lib/services/snowluma.js`；`SURFCORE_SKIP_AUTOSTART` 等旧环境变量仍被读取 | MIT（前身，见 §0.5 许可副本） | 是（源码在本仓库） | SnowLuma 本体、QQ 账号/扫码登录需自备（见 §4） |
| **B站 一只「手」** | B站 生物钟/养鱼/观看历史/动态/评论/直播/私信等调度与工具面；「ta 自己的会话」跨天保留上下文 | `src/bili-api.js`、`plugins/dsh-genzai-sim-agi/tools/bili.mjs`、`lib/scheduler.js`；会话名仍用 `bili-whale-*`，状态仍写 `whale-night.json` | MIT（前身，见 §0.5 许可副本） | 是（源码在本仓库） | B站 账号 cookie、可选 ffmpeg/Edge 需自备（见 §4） |
| **角色卡与记忆** | 角色卡 + 会衰减的记忆卡 + 全量卡/记忆维护；角色整包切换 | `src/character-persona.js`、`src/memory-*.js`、`data/characters/**`、`lib/memory-card.js`；`docs/CHARACTER-HOME.md` | MIT（前身，见 §0.5 许可副本） | 是（源码在本仓库） | 无；数据只在本机 `data/` |
| **控制台 / 设置窗口** | 一个设置窗口收束角色、平台、记忆、额度等页面；独立桥接控制台 | `plugins/dsh-genzai-sim-agi/src-ui/**`（生成物 `lib/client.js`）、`lib/routes/**`、3100 控制台 | MIT（前身，见 §0.5 许可副本） | 是（源码在本仓库） | 无 |
| **提示词分层** | 提示词按层/段组织并可按角色注入，而不是一整段硬编码 | `src/prompt-modules.js`（registry 41 / 118 段）、`docs/PROMPT-SPEC.md`、`docs/PROMPT-TYPES.md`、按日提示词 `src/prompt-daily.js` | MIT（前身，见 §0.5 许可副本） | 是（源码在本仓库） | 无 |
| **更新链** | 检查更新 → 下载 → 校验 → 宿主退出后替换 → 保留 `data/` 的更新流程；桌宠/语音包同一入口 | `plugins/dsh-genzai-sim-agi/lib/updates.js`、`scripts/apply-update.mjs`、`release/install-manifest.json`；旧 `SURFCORE_UPDATE_*` 环境变量仍被读取 | MIT（前身，见 §0.5 许可副本） | 是（源码在本仓库） | 发布源/更新源需自备或由维护方提供（见 §4） |
| **数据根与旧路径兼容** | 旧数据根 `~/.dsh/surfcore` 可读；迁移后 `data/` 成为唯一数据根，旧路径降为传送门 | `src/data-home.js`、`docs/DATA-HOME.md`；P16-R3 把 2273 文件 / 506 MB 从旧根迁入 `data/`，P16-R4 把旧目录改成传送门 | MIT（前身，见 §0.5 许可副本） | 是（迁移代码/文档在本仓库） | 无；旧数据只在本机 |
| **运行期兼容标识** | 为不丢会话/状态而保留的旧标识：`SURFCORE_*` 环境变量、`bili-whale-*` 会话名、`whale-night.json`、`~/.dsh/surfcore` 传送门 | `docs/PROJECT-BOUNDARIES.md` §4；代码中实际读取 `SURFCORE_ROOT`、`SURFCORE_QQBOT_ROOT`、`SURFCORE_SKIP_AUTOSTART`、`SURFCORE_BILI_CONFIG`、`SURFCORE_DEEPSEEK_KEY`、`SURFCORE_DISABLE_*`、`SURFCORE_UPDATE_*` 等 | MIT（前身，见 §0.5 许可副本） | 是（源码在本仓库） | 无 |

> **边界说明**：上表说明「从哪来、现在在哪」，不是对前身代码逐文件的法律定性。前身以 MIT 发布；如后续公开再分发包含直接继承的代码，应保留前身的版权与 MIT 许可声明（工程提示，不是法律意见）。本项目当前整体以 Apache-2.0 发布，只覆盖项目方确有权许可的部分。

### 0.4 0.x 历史与归档位置

- **0.x CHANGELOG**：`_work/archive-2026-11-28/CHANGELOG-surfcore-era.md`（P35-R2 于 2026-11-28 从主 `CHANGELOG.md` 分出，**347 段**，396,123 B，原文顺序保留，不并回主 CHANGELOG）。
- **同目录其它归档**：`_work/archive-2026-11-28/README.md` 记录 P28–P34 计划、`p24-failed.bundle`、`dsh-sessions/`，以及 **前身许可证据副本** `reference-projects/surfcore/{LICENSE,package.json,README.md,README.en.md}`。
- **冷存位置**：P75-S8（2026-12-19）把整个 `_work/archive-2026-11-28/` 冷存到 **E 盘冷档** `genzai-backup/P75/2026-12-19/_work/archive-2026-11-28/`（逐文件 SHA-256 清单在冷档 `_manifests/`），D 盘原路径已不在原位；映射与恢复方法见 `_work/ARCHIVED-P75-S8.md`。该目录**不在仓库内、不随发行包**。
- **旧版本清理**：旧 `0.8.9` 插件（`~/.dsh/plugins/surfcore`）已移除；旧本地仓库副本在 P17-R2 删除（提交 `3de57f97`）；需要旧版时从上游 GitHub tag 取，不参与本项目版本号（`docs/VERSIONS.md`）。
- **当前仓库的 git 历史**从 GENZAI 1.0.0 基线开始，**没有把 surfcore 的提交史并入**；因此不存在可指向的 merge commit。追溯以「上游 tag + 保留的许可副本 + 旧 CHANGELOG/旧文档」为准，不用想象补一条。

### 0.5 可追溯指针（只列能复现的）

| 指针 | 值 / 位置 | 说明 |
| --- | --- | --- |
| 上游前身基线 | `Mieksido/surfcore` tag **`v0.8.8`** → commit `0deb8261afe4c31b3127759ee4de36a1439cf422` | 2026-12-20 通过 GitHub API `/repos/Mieksido/surfcore/tags` 只读核对；仓库创建于 2026-10-26，默认分支 `main` |
| 前身许可/元数据副本 | `_work/archive-2026-11-28/reference-projects/surfcore/package.json`（`name: surfcore`、`version: 0.8.8`、`license: MIT`）、`LICENSE`（MIT 全文，版权行 `Derpyu520 and qq-bridge / QSH contributors`）、`README.md` | 现随 P75-S8 冷档在 E 盘；这是「MIT / 0.8.8」在本机的直接证据，不是本轮编造 |
| GENZAI git 基线 | commit `939e8097`（2026-11-10，`chore: 建立 git 基线（P0 收口前快照）`），当时 `package.json` 已是 `1.0.0` | 基线首条 CHANGELOG 记录：MCP 工具仍注册在旧仓库副本（工作区 `dafeiyu/surfcore`），需先把 `qq_read` / `qq_reply_and_finish` 移植过来 → 说明 1.0.0 是在旧仓库旁迁出的新线 |
| 0.x CHANGELOG 分卷 | commit `da7fb022`（2026-11-28，P35-R2：CHANGELOG 428KB→36.5KB，6 份旧计划归档） | 0.x/`[Unreleased]`/`[未发布]` 段落移入 `CHANGELOG-surfcore-era.md` 的提交 |
| 旧仓库副本删除 | commit `3de57f97`（P17-R2：删除旧仓库与旧副本） | 与 `docs/VERSIONS.md` 的「旧本地仓库副本已在 P17-R2 删除」一致 |
| 数据迁移 | `docs/DATA-HOME.md`、`docs/ARCHIVED-P75-S8.md`；旧 CHANGELOG 的 P16-R3/R4 记录 | 2273 文件 / 506 MB 迁入 `data/`，旧 `~/.dsh/surfcore` 改为传送门；迁移前数据根就是前身命名 |

### 0.6 命名与边界

- 当前项目名、包名、界面、工具前缀只用 **GENZAI**；`surfcore` 只出现在历史说明、旧路径/环境变量兼容和归档里。
- 术语表：`docs/PROJECT-BOUNDARIES.md` §5（GENZAI / 前身 surfcore / 借鉴项目），门禁 `scripts/test-terminology.mjs`。
- 旧 `~/.dsh/surfcore` 是**历史传送门（只读兼容）**，不是当前产品名；`~/.dsh/genzai` 是新入口（代码不依赖它）。

---

## 1. 根 `package.json` 的运行时 npm 依赖（直接依赖）

以下读取自根 `package.json` 的 `dependencies` 与 `node_modules/<包>/package.json`（2026-12-20 实测版本）。`node_modules/` **不进 git、不进发行 zip**；用户执行 `npm install` 时由 npm 按包内许可以第三方身份安装。传递依赖各按自己的包内许可，未列为本项目直接依赖。`@snowluma/*` 的许可证据不完整，见 §6、§7。

| 依赖（真名） | 声明范围（实测版本） | 许可与包内证据 | 用途 / 实际引用 | 随发行 zip？ | 边界 / 需自备 |
| --- | --- | --- | --- | --- | --- |
| [`@deepseek-ai/dsh-host-apiproxy`](https://www.npmjs.com/package/@deepseek-ai/dsh-host-apiproxy) | `0.1.1-rc.2`（`0.1.1-rc.2`） | MIT（`package.json` license；包内 `LICENSE`） | DSH 宿主 API 代理契约/网关（插件 `lib/` 引用）；上游项目 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | 否（npm 依赖） | DSH 本体由用户自行安装；本项目只声明兼容 |
| [`@deepseek-ai/schemastery`](https://www.npmjs.com/package/@deepseek-ai/schemastery) | `^3.18.1`（`3.18.1`） | MIT（包内 `LICENSE`） | DSH 生态 Schema 校验 | 否（npm 依赖） | 随 `npm install` 安装；DSH 本体需自备 |
| [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk) | `^1.30.0`（`1.30.0`） | MIT（包内 `LICENSE`） | MCP server/client（`src/mcp-*.js`） | 否（npm 依赖） | 官方 MCP SDK；不随发行 zip |
| [`@noble/ciphers`](https://www.npmjs.com/package/@noble/ciphers) | `2.4.0`（`2.4.0`） | MIT（包内 `LICENSE`） | 加密（移动端协议、密钥等）；浏览器版另见 §2 | 否（npm 依赖） | 手机端另有随仓库 vendor，保留 LICENSE |
| [`@noble/curves`](https://www.npmjs.com/package/@noble/curves) | `2.4.0`（`2.4.0`） | MIT（包内 `LICENSE`） | 加密/签名曲线（移动端协议等） | 否（npm 依赖） | 同上 |
| [`@noble/hashes`](https://www.npmjs.com/package/@noble/hashes) | `2.4.0`（`2.4.0`） | MIT（包内 `LICENSE`） | 哈希（移动端协议、密钥派生等） | 否（npm 依赖） | 同上 |
| [`@noble/post-quantum`](https://www.npmjs.com/package/@noble/post-quantum) | `0.7.1`（`0.7.1`） | MIT（包内 `LICENSE`） | 后量子加密（移动端协议） | 否（npm 依赖） | 同上 |
| [`@snowluma/mcp`](https://www.npmjs.com/package/@snowluma/mcp) | `^1.14.20`（`1.14.20`） | **未核实**：包内声明 `"license": "SEE LICENSE IN LICENSE"`，但安装包目录**没有 LICENSE 文件** | 当前 `src/` 运行时未直接 import；仅部分脚本/测试（如 `scripts/test-mcp-exec.mjs`）使用。按负责人决定 C 本轮保留 | 否（npm 依赖） | 第三方组件，不包含在本项目 Apache-2.0 授权内；许可与使用/再分发条件**以其官方发布为准（本次未能从上游核实）** |
| [`@snowluma/sdk`](https://www.npmjs.com/package/@snowluma/sdk) | `^1.14.20`（`1.14.20`） | **未核实**：同上，包内无 LICENSE 文件 | **运行时使用**：`src/bridge.js`（SnowLuma WebSocket 客户端）、部分脚本；实际走 QQ 时需自备 SnowLuma 本体 | 否（npm 依赖；源码不进 zip） | 第三方组件，不属 Apache-2.0；许可以官方上游为准（未核实）。`npm install` 的 `postinstall`（`scripts/patch-snowluma-sdk.mjs`）会机械修补本机 `node_modules` 安装副本（只给相对导入补 `.js` 扩展名），**会修改本地安装副本**，不修改上游源码仓库，不进入本仓库 |
| [`js-yaml`](https://www.npmjs.com/package/js-yaml) | `^4.3.2`（`4.3.2`） | MIT（包内 `LICENSE`） | YAML 解析 | 否（npm 依赖） | 不随发行 zip |
| [`qrcode`](https://www.npmjs.com/package/qrcode) | `1.5.4`（`1.5.4`） | MIT（包内 `license`） | 二维码（B站登录/配对等） | 否（npm 依赖） | 不随发行 zip |
| [`zod`](https://www.npmjs.com/package/zod) | `^4.4.3`（`4.4.3`） | MIT（包内 `LICENSE`） | 参数 Schema（MCP 工具） | 否（npm 依赖） | 不随发行 zip |

> 说明：本清单已不含旧文档误写的 `ws`；`plugins/dsh-genzai-sim-agi/package.json` 与 `pet-app/package.json` 已同步声明 `Apache-2.0`（各自项目有权部分）。

---

## 2. 随仓库固定（vendored）的第三方源码与声明

这些文件**已入 git**，因此在发行 zip 中若路径未被排除也会随包；各自的许可文件/声明原样保留。

| 名称 / 版本 | 上游 | 许可（证据） | 用途 / 吸收点 | 随仓库/随包 | 需自备 / 边界 |
| --- | --- | --- | --- | --- | --- |
| **tiny-pinyin 1.3.2**（`src/vendor/tiny-pinyin/`，`src/vendor/tiny-pinyin.js` 是薄包装） | [npm tiny-pinyin](https://www.npmjs.com/package/tiny-pinyin)（上游链接以 npm 包页为准） | MIT（`src/vendor/tiny-pinyin/LICENSE`、README、文件头） | 标题/标签拼音搜索 | 是（git tracked） | 保留 LICENSE；非本项目原创代码 |
| **@noble/ciphers、@noble/curves、@noble/hashes、@noble/post-quantum 浏览器版**（`plugins/dsh-genzai-sim-agi/mobile/vendor/noble/`） | 同 §1 的 npm 包（[npm @noble/ciphers](https://www.npmjs.com/package/@noble/ciphers) 等；作者/项目见各包元数据） | MIT（`ciphers/LICENSE`、`curves/LICENSE`、`hashes/LICENSE`、`post-quantum/LICENSE`；`manifest.json` 逐文件 SHA-256） | 手机端浏览器加密 | 是（tracked；保留 deps/LICENSE/manifest） | 只固定 MIT 运行时代码；不含模型/密钥 |
| **pixi.js 7.4.3**（`pet-app/vendor/pixi.min.js`） | [pixijs/pixijs](https://github.com/pixijs/pixijs) | MIT（`pet-app/vendor/NOTICE.md` 记录版本/体积/SHA-256；文件头保留许可） | Electron 桌宠角色窗的 2D 渲染（静态 `<script>`，默认逐帧路径不必加载） | 是（tracked） | 第三方 UMD vendor；不当作 npm 依赖 |
| **pixi-live2d-display 0.4.0**（`pet-app/vendor/cubism4.min.js`） | [guansss/pixi-live2d-display](https://github.com/guansss/pixi-live2d-display) | MIT（同上 NOTICE 与 SHA-256、文件头） | Live2D 4 渲染适配（可选后端随 pixi 加载） | 是（tracked） | 不含 Live2D Cubism Core 二进制 |
| **gawuwuwu/dsh-live2d Cubism 4.2 兼容层**（`pet-app/vendor/cubism4-color-compat.js`） | [gawuwuwu/dsh-live2d](https://github.com/gawuwuwu/dsh-live2d) | MIT（`pet-app/vendor/NOTICE.md`，版本 1，SHA-256 记录；文件头） | 修复 Cubism 4.2 MultiplyColor/ScreenColor 上传 | 是（tracked；单个 JS 兼容层） | 不含该作者的模型/贴图；不声称其为本项目作品 |
| **br0ny4/dsh-live2d-pet → mesh-engine 改写**（`pet-app/src/renderer/engine/mesh-engine.js`） | [br0ny4/dsh-live2d-pet](https://github.com/br0ny4/dsh-live2d-pet) | MIT（源项目；改写文件头保留 `Copyright (c) 2026 br0ny4` 与 MIT 许可说明，见 `docs/PET-ASSETS.md`） | 透明置顶窗/托盘思路参考；网格渲染引擎按 MIT 移植改写 | 是（改写后的项目源码；该文件保留 MIT 声明） | 不复制其插件壳/资源包；模型素材原许可另见 §3/§6 |
| **wechatauto-replica 1.3.0.3**（`wechat-helper/vendor/wechatauto/**`，含 `bin/silkdec.exe`、`dist-info/licenses/LICENSE`、`METADATA`；同目录声明 `wechat-helper/vendor/{NOTICE.md,MANIFEST.sha256,UPSTREAM-README.md}`） | [fanyuantaier/wechatauto-replica](https://github.com/fanyuantaier/wechatauto-replica)（METADATA Homepage/Repository；PyPI wheel `wechatauto_replica-1.3.0.3-py3-none-any.whl`） | **Apache-2.0**（wheel METADATA `License: Apache-2.0`；随包 `dist-info/licenses/LICENSE` 全文；`wechat-helper/vendor/NOTICE.md`） | 微信小助手真实适配层 `--adapter vendor` 懒加载；`fake`/mock 模式不需要 | 是（tracked，逐字节副本；保留 LICENSE/METADATA/MANIFEST/NOTICE） | 上游作者字段为 `wechatauto-replica`（METADATA），未填个人版权人，**不臆造版权人**；随上游 wheel 分发的 `silkdec.exe` 是第三方二进制，保留其声明。上游 Python 依赖不随包（见 §4） |
| **Live2D Cubism Core 5.1.0**（`live2dcubismcore.min.js`） | [Live2D Cubism SDK for Web](https://www.live2d.com/en/sdk/download/web/)（运行时从 `https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js` 获取到用户数据目录 `<data>/pet/core/`） | **Live2D 自有许可**（文件头版权声明；**非 MIT/Apache**） | 仅用户显式选择 Live2D 后端时加载 | **否**（不入 git、不随 zip） | 需用户按 Live2D 官方条款自行遵守；保留文件头，不把 Core 当本项目代码分发 |

> `wechat-helper/vendor/NOTICE.md` 的固定清单还记录：`wechatauto/` 88 个文件、2,011,754 字节，`MANIFEST.sha256` 88 行；有静态/隔离测试核对副本未被修改。

---

## 3. 参考、借鉴、历史并入与仅评估项目（不称运行时依赖）

以下项目**不随发行包**，也不是 npm 依赖；只记录来源、许可证据、吸收点与边界。拿不到权威证据的写「未核实/待核」，不编造。

### 3.1 参考与借鉴（未直接依赖 / 已并入历史模块）

| 项目 | 上游 | 许可（证据/备注） | 用途 / 吸收点 | 随仓库/随包？ | 致谢与边界 |
| --- | --- | --- | --- | --- | --- |
| **dsh-video-storyboard 0.8.1** | [SAOS-3624/dsh-video-storyboard](https://github.com/SAOS-3624/dsh-video-storyboard) | **Apache-2.0**（既有 `THIRD-PARTY.md` 与本仓库文件头） | 场景扫描（64×36/10fps、HSV、阈值/峰值）；分格/档位/按行打包；渲染烧编号/点阵字/cover 裁切；时间码/字幕条/token 口径思路。**没有逐行复制**，按当前接口重写 | 否（参考工作副本不进入本仓库/发行包） | 署名位置：`plugins/dsh-genzai-sim-agi/tools/lib/storyboard-plan.mjs`、`storyboard-render.mjs`、`video-scan.mjs` 等文件头；不打包其插件壳 |
| **hunmer/aboutme-pets**（动作子集 `pets/dsh`；上游 [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)） | [hunmer/aboutme-pets](https://github.com/hunmer/aboutme-pets) | **素材禁止商用；公开二创须署名上游**（不是 MIT/Apache；依据上游说明与既有 `docs/PET-ASSETS.md`/`THIRD-PARTY.md`，本轮未重新联网核最新条款） | 可选逐帧动作素材（VP9 alpha WebM）；动作映射/取景写运行时 manifest | **否**：7 个 WebM 只在用户数据目录 `data/pet/packs/aboutme/`，不进 git/发行包 | 仅在完整版由用户自备并遵守非商用/署名；不用于收费/商业分发 |
| **A8Chann/dsh-pet-live2d**（A8 Q 版 DS 鲸鱼娘 Live2D 模型） | [A8Chann/dsh-pet-live2d](https://github.com/A8Chann/dsh-pet-live2d) | **CC BY-NC-SA 4.0**（署名 + 非商业性使用 + 相同方式共享；商业使用需另行授权；既有文档与模型随附材料） | 可选 Live2D 皮肤模型（8 motion/44 expression/EyeBlink 等）；角色原作 上善无形、DeepSeek 女仆设计 ZipZipPipe、绑定/动作/表情 氵六青 | **否**：只可位于运行期 `data/pet/models/ds-whale-girl/` 等用户数据，不进 git/发行包 | 仅在完整版由用户自备并遵守 CC BY-NC-SA 4.0；不用于商业分发，不代表 DeepSeek 官方 |
| **so1lab/so1_dafeiyu** | [so1lab/so1_dafeiyu](https://github.com/so1lab/so1_dafeiyu) | MIT（插件/代码，既有项目文档登记；项目内第三方素材仍按各自许可） | 行为参考：桌面新文件偷看/双击功能键/菜单不抢焦点等；没有复制代码或素材，按本项目重写 | 否 | 仅思路致谢；不称依赖 |
| **Mieksido/surfpet**（旧第三方桌宠 / feiyu-pet） | [Mieksido/surfpet](https://github.com/Mieksido/surfpet)（旧文档登记；本轮未重新核对该链接） | MIT（旧文档登记；**未在本轮重新核验**上游当前条款） | 旧版可选外部桌宠（独立程序/皮肤/动画），不是本项目代码 | **否**：P66-R1 已退役，不再使用、不再提供下载入口 | 当前桌宠为仓库内 `pet-app` 自研宿主；旧整包仅留用户本机备份。与本项目是「历史外部依赖」关系，**不是**项目前身 |
| **whale_girl / whale-girl-bot 4.1.8** | 历史参考工作副本（上游链接未核实） | **AGPL-3.0**（既有文档登记） | 早期 QQ 机器人形态的参考；本项目没有复制或改写其代码、提示词、素材（wechatauto-replica 取自其公网 PyPI 包，不从该项目复制） | 否（仅工作区历史，不进 git/包） | 仅作来源记录；AGPL 与本项目 Apache-2.0 不同，不能把其代码当 Apache/MIT 复制。**不是**项目前身 |
| **dsh-bili-whale** | 旧模块来源与上游链接未能核实 | **来源/许可待核（未核实）** | 历史并入：B站养鱼/生物钟/观看历史/调度；相关代码曾在 `scheduler.js`、`tools/` 等被继承 | 是（已并入本仓库源码；不单独作为第三方包） | 不臆断为 MIT/Apache；列为未决权利项，正式公开发布/商用前需由项目方补证或替换；Apache-2.0 仅覆盖项目方确有权许可的部分。**只是并入的模块，不是整个项目的前身** |
| **qq-mode-console** | 旧模块来源与上游链接未能核实 | **来源/许可待核（未核实）** | 历史并入：QQ 控制台/`qq-mode` 命名空间；相关代码曾在 `qq-mode` 等被继承 | 是（已并入本仓库源码；不单独作为第三方包） | 同上；**只是并入的模块，不是整个项目的前身** |
| **YunYueSama/codex-deepseek-pet（whale-maid 旧内置模型）** | [YunYueSama/codex-deepseek-pet](https://github.com/YunYueSama/codex-deepseek-pet) | **大肥鱼项目署名许可 1.0**（自定义、非 MIT/Apache；要求保留作者/仓库/许可全文/修改说明） | P66 期旧内置 whale-maid 形状/贴图/网格（经 br0ny4 中转仓库取用；本项目修改说明见 `docs/PET-ASSETS.md`） | **否**：P72 已移出活跃目录并归档，不进活跃运行/发行包；许可副本在证据归档 | 归入历史与第三方素材；不代表 DeepSeek 官方；不列入 Apache 授权。**不是**项目前身 |

> 这一组里只有 surfcore 符合「整个项目的直接前身」；其余是素材、参考或历史上并入的模块。完整前身说明见本文开头「前身与传承」。

### 3.2 仅评估、未采用（不接运行时、不打包）

| 项目 | 上游 | 许可（证据/备注） | 用途 / 吸收点 | 随仓库/随包？ | 致谢与边界 |
| --- | --- | --- | --- | --- | --- |
| **psd2live** | 上游链接**未核实**（以既有项目文档登记为准，本轮未复核） | **GPL-3.0**（既有评估记录） | 仅作可行性评估与制作期外部工具（见 `docs/PET-ASSETS.md` 工序记录）；**不接运行时、不打包、不复制代码** | 否 | 不随包、不链接；若未来接入运行时须另行评估分发/许可 |

---

## 4. 需自备的外部运行时、模型、平台与服务（均不随包）

完整版（把 GENZAI 真正跑起来接上 QQ/微信/B站/本机或云端能力）需要用户**自备**以下项目/账号/模型；它们不是本项目的代码或授权范围。许可/条款以各自上游官方发布为准；标「未逐一核实」的不要当成已确认结论。

| 项目 / 能力 | 上游 / 链接 | 许可 / 条款（证据或未核实状态） | 在本项目中的角色 / 用在哪 | 是否随包 | 用户需自备什么 |
| --- | --- | --- | --- | --- | --- |
| **DeepSeek Harness（DSH）桌面宿主** + `@deepseek-ai/*` | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | MIT（DSH 包内 `package.json`/文档登记；具体版本条款以官方发布为准） | 宿主、会话、模型路由、工具审批、插件加载 | 否 | 自行安装 DSH Desktop（README 目标版本或更新）并打开其 Web GUI；发行 zip 不含 DSH 本体 |
| **Node.js ≥ 22.13** | [nodejs.org](https://nodejs.org/) | Node.js 官方许可（上游，未逐一复核各版本） | 运行桥接/插件脚本；也可用 DSH 自带运行时 | 否 | 安装 Node 或使用 DSH 自带运行时 |
| **SnowLuma 本体（含 OneBot v11 3000/3001 接口）** | 第三方官方发布渠道（旧文档曾引用 `github.com/SnowLuma/SnowLuma`；本次核实返回 404，**未核实**：未能从上游核实） | **第三方、需自备；具体适用许可未核实，以其官方发布为准（本次未能从上游核实）**。不沿用旧文档“非商业许可 §1 直接结论” | QQ 运行时/OneBot 协议对端；本项目仅通过协议通信并只读其本地配置发现 token，不安装/打包/自动部署其本体 | 否 | 自行下载、启动、扫码登录并配置 token；`@snowluma/sdk`/`@snowluma/mcp` 另见 §1 |
| **Electron** | [electronjs.org](https://www.electronjs.org/) | MIT（上游） | 桌宠宿主运行时（`pet-app` 是其源码，不把 Electron 本体打进发行 zip） | 否 | 运行桌宠时由本机环境/桌宠安装流程准备；未见则按桌宠说明安装 |
| **ffmpeg** | [ffmpeg.org](https://ffmpeg.org/) | 构建相关许可：LGPL/GPL 取决于所选构建（上游） | B站视频/音频抽帧转码、听音/音轨等可选处理 | 否 | 系统 PATH 或 `data/bili/bin/ffmpeg.exe` 等；未配置只标可选/需自备 |
| **Microsoft Edge** | [Microsoft Edge](https://www.microsoft.com/edge)（系统组件/微软条款） | 微软软件条款/系统组件 | B站扫码登录调用本机浏览器 | 否 | 系统自带 Edge；不随包 |
| **B站（Bilibili）服务与账号** | [bilibili.com](https://www.bilibili.com/) | B站服务条款/平台规则（第三方闭源服务） | 动态、评论、直播、观看历史、私信回复等；本项目是**非官方**本地接入/本地名单闸门，不改站内设置、无官方背书 | 否 | 用户自己的 B站账号 cookie（扫码登录）；账号与风控风险自负 |
| **Windows 微信客户端（固定 4.2.0.53）** | [weixin.qq.com](https://weixin.qq.com/) | 腾讯最终用户协议/闭源专有（第三方） | 微信真实收发；仅通过小助手适配层；非官方自动化，可能限流/封号 | 否 | 自行安装登录小号；只用小号、风险自担；与腾讯无隶属/合作/授权/背书 |
| **Python 3.12 虚拟环境 + `wechat-helper/requirements.txt` 依赖** | [PyPI](https://pypi.org/)（各包官方页面） | 各上游许可（**本轮未逐包核实**）；不随仓库/发行包 | 微信小助手真实适配层 `--adapter vendor` 运行前置：`uiautomation`、`pywin32`、`pyperclip`、`Pillow`、`psutil`、`colorama`、`cryptography`、`imageio-ffmpeg`、`zstandard`、`pyautogui`、`opencv-python`、`numpy`、`winrt-runtime`、`winrt-Windows.Media.Ocr`、`winrt-Windows.Graphics.Imaging`、`winrt-Windows.Storage`、可选 `pypinyin` 等（以 `requirements.txt` 版本下限为准） | 否 | 自建专用 venv 并 `pip install -r wechat-helper/requirements.txt`；缺依赖时 `/health` 会如实报 `WECHAT_HELPER_ERROR + missingDependencies`（`fake`/mock 不需要） |
| **ComfyUI 与本机画画网关** | [ComfyUI](https://github.com/comfyanonymous/ComfyUI)（模型/工作流各按上游） | 各自上游许可/服务条款（不在本仓库） | 本地生图/改图等可选画画能力（默认未配置只标可选） | 否 | 自行安装/启动 ComfyUI 与本机网关；模型/工作流权重自备；云端备选经 DSH/云模型另计 |
| **本地语音包：GPT-SoVITS / voxd / Piper 等** | [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS)、[Piper](https://github.com/rhasspy/piper)、voxd（上游链接未逐一核实） | 各自上游许可/包内许可（不随包） | 可选本地 TTS/声音/旧语音发送 | 否 | 用户安装语音包与模型，放到 `data/voice-*` 或配置的目录；未配置只标可选 |
| **本地模型与适配器：Qwen4、Ollama、audio.cpp 系列（ASR/分离/歌曲/音轨/TTS、VoxCPM2 等）** | 各模型/运行时官方发布（**未核实**：本仓库只登记适配器 manifest，不提供上游链接） | 各自上游许可（**本轮未逐一核实**；按随包适配器 manifest 的登记：VoxCPM2 权重登记为 Apache-2.0、Fun-ASR-Nano-2512 登记为 Apache-2.0、ACE-Step 1.5 登记为 MIT、HeartTranscriptor-oss 登记为 Apache-2.0、MOSS-Transcribe-Diarize 登记为 Apache-2.0；Mel-Band RoFormer 分离权重登记为 MIT 但 HF 仓库无 LICENSE 文件，**未核实**；audio.cpp/ffmpeg 以其上游为准） | 统一能力入口的可选本地适配器（文字/听音/发声等）；本机模型/权重**不随包**；旧 audio.cpp ACE-Step 仍失败未注册，P80 新 ComfyUI ACE-Step 已真出歌（模型自备） | 否 | 自备模型与运行时并按各自官方条款使用；未配置不报错，需在对应能力页配置/启用 |
| **火山引擎「声音复刻 2.0」** | [volcengine.com](https://www.volcengine.com/) | 火山引擎商业服务条款（付费/按量，具体以官方为准） | 云端备选 TTS（仅显式启用/选择并受额度闸约束；默认关闭，不自动转云） | 否 | 自己的 AppID / AccessKey / 音色 ID（本机 DPAPI 加密保存）、余额/额度；不随包 |
| **MiniMax 开放平台（Cloud TTS / H3 视频等）** | [minimaxi.com](https://www.minimaxi.com/) | MiniMax 开放平台服务条款（第三方闭源商业服务；各模型/服务以官方为准） | `cloud.minimax.tts` 等可选云端发声与视频能力适配；只做自写 HTTP 调用，不打包模型/音色 | 否 | 用户自己的 API key/凭据（配置在 DSH/`data/`）、额度；按量付费，未配置不启用 |
| **云端模型（DeepSeek 官方及其他经 DSH 路由的模型）** | 各模型提供方官方（如 [deepseek.com](https://www.deepseek.com/)） | 各服务商条款；统一密钥默认 `deepseek-official`（P76 口径），其它 provider/model 按 DSH 配置 | 对话/工具/总结/能力调用；联网搜索按配置走 DSH 或外部搜索提供方 | 否 | 用户自己的 API key（在 DSH/`data/` 配置）、额度/计费；不随包 |
| **联网搜索提供方（如启用）** | DeepSeek 联网搜索接口 / Bing（回退）或所配置的 DSH 搜索适配器（**未核实**：具体后端以实际配置为准） | 各提供方服务条款；**以实际配置与 DSH 当前能力为准，本轮不保证任一搜索后端可用** | 搜索关键词/抓取网页等工具能力（可选，可能把消息上下文中的关键词发出；可在工具层停用） | 否 | 按需配置并关注隐私/费用；不随包 |
| **Live2D Cubism Core** | [Live2D Cubism SDK for Web](https://www.live2d.com/en/sdk/download/web/) | **Live2D 自有许可**（非 MIT/Apache；保留文件头） | 仅显式选择 Live2D 后端时从官方直链取到用户数据目录 `<data>/pet/core/` | 否 | 自行按 Live2D 条款使用；不随包、不入 git |
| **Android 构建工具链 / JDK / Android SDK** | 各官方发布（**未核实**：本轮未逐一下载核对） | 各自许可（**未逐项核实**） | 仅开发/构建 `android/` APK 壳时需要（首发是否带 APK 待负责人决定，本轮不构建/不宣称通过） | 否 | 开发者自备；不随包 |

> 第三方平台/模型名称与商标归各自权利人；本项目与 DeepSeek、腾讯、B站、SnowLuma、Live2D、火山引擎、MiniMax 等均无隶属、合作、授权或官方背书关系（除依法描述兼容/互操作外不主张任何权利）。

---

## 5. 本项目原创资产与文档的署名与许可

- **原创 LOGO「星汐鲸 / Star-spout Whale」**：由本项目原创几何（鲸身/尾鳍/星汽/圆点/负形眼笑）构成，版权 **The GENZAI Project Authors（2026）**，随项目以 **Apache-2.0** 授权。覆盖范围：`plugins/dsh-genzai-sim-agi/brand/` 的母版/派生 SVG、PNG、审图与 `build-brand.mjs`；`plugins/dsh-genzai-sim-agi/icon.svg`；`plugins/dsh-genzai-sim-agi/mobile/icon.svg`、`mobile/icons/**`（PWA/Android 自适应及相关派生 PNG）；`android/.../mipmap-*` 与 `drawable/ic_launcher_*`；桌面侧栏内联 glyph。旧大写 G /「AG」等旧图形已被 S10 替代，不再作为项目品牌或当前 LOGO 列出（仅在 git 历史中）。
- **本项目原创文档**：`README.md`、`README.en.md`、`docs/*.md`（除其中引用的第三方文本/商标）、`CHANGELOG.md`、`NOTICE` 等，版权 **The GENZAI Project Authors（2026）**，除另有说明外随项目以 **Apache-2.0** 提供；引用第三方名称/片段只作事实说明，不改变其归属。
- **项目自写源码与脚本**（`src/`、`plugins/dsh-genzai-sim-agi/` 中非第三方文件、`scripts/`、`tools/` 等，以及保留第三方声明的改写文件内的原创部分）：版权 The GENZAI Project Authors，以 Apache-2.0 提供；其中仍保留第三方许可/版权声明的文件（如 `pet-app/src/renderer/engine/mesh-engine.js` 的 br0ny4 MIT 声明）按其声明尊重第三方权利。
- **不在此 Apache-2.0 原创声明里的素材**：见 §6（**D-111 已决定：公开仓库不带 `assets/`**；不随公开包，不列为 Apache-2.0 授权；未来若要公开需重新拍板）。

---

## 6. 权利待确认 / 仅本机开发示例的素材（不随公开包、不属于 Apache-2.0 授权）

以下项的权利仍**未核实**（拿不准就不进公开包、不列 Apache 授权）。**主人已决定（D-111，D-06 由此结案）：公开仓库暂不带 `assets/`**；本机保留、不删不改原图；公开仓库与公开导出不含 `assets/`；发行包继续排除。它们目前仍在开发仓库对应路径中（`AGENTS.md` 明确 `assets/deepseek娘.png` 不能删），但 **`scripts/release-excludes.mjs` 排除整个 `assets/` 目录名（包括根 `assets/` 与 `plugins/dsh-genzai-sim-agi/pet-app/assets/`），S2 发行 zip 构建器不会打包它们**。**未来若要公开这些素材，需主人重新拍板**；本轮与发布脚本都不自行放行，也不擅自改图。

| 素材 / 项 | 链接 / 来源 | 许可 / 权利状态 | 用途 / 现状 | 是否随包 | 本轮处理 |
| --- | --- | --- | --- | --- | --- |
| `assets/deepseek娘.png` | 仓库内文件；无来源/作者/授权文件（**未核实**） | **未核实**：来源与再分发权不明；名称/形象可能与 DeepSeek 品牌或第三方创作相关 | 曾作示例/自画像接口素材 | 否（tracked，但**不随公开 zip**；`assets/` 整体排除） | 不删除、不改原图；不列 Apache 授权；**公开仓库不带（D-111）** |
| `assets/pet-character/flash-next/**`（63 tracked） | 仓库内 AI 生成/自研角色美术、prompts、生成账本/工具（来源**未核实**） | **未核实**：权利归属/是否含第三方参考特征不明；prompts 可能引用第三方角色特征 | 项目内角色美术与生成记录 | 否（tracked，但**不随公开 zip**） | 不列 Apache；**公开仓库不带（D-111）** |
| `assets/pet-character/v4/**`（124 tracked） | 仓库内 PSD、图层、生成脚本、`source/*.png` 哈希图、生成记录；无正式许可文件（**未核实**） | **未核实**：原始层来源/第三方参考需确认 | 桌宠形象制作期资产 | 否（tracked，但**不随公开 zip**） | 不列 Apache；开发文档旧 MIT 字样已改为待确认口径；**公开仓库不带（D-111）** |
| `plugins/dsh-genzai-sim-agi/pet-app/assets/**`（tray 图标、placeholder `fish.png`、skin-kit 模板、测试素材等） | 仓库内小图/模板；无独立授权文件（**未核实**） | **未核实**：来源/可再分发权未确认（低风险但未确认） | 桌宠回退图标/占位素材 | 否（tracked，但**不随公开 zip**；`assets/` 整体排除） | 不列 Apache；占位 manifest 已改为待确认/不可再分发，仅保留回退不白屏；**公开仓库不带（D-111）** |
| YunYueSama whale-maid 旧模型/素材（含 `live2d/`） | [YunYueSama/codex-deepseek-pet](https://github.com/YunYueSama/codex-deepseek-pet)（经 br0ny4 中转过） | **大肥鱼项目署名许可 1.0**（非 MIT/Apache） | P66 期旧内置模型；P72-S9 已归档出活跃目录 | 否（归档，不进活跃运行/发行 zip） | 不列 Apache；见 `docs/PET-ASSETS.md` 历史与 `pet-app/assets/THIRD-PARTY.md` |
| `wechat-helper/vendor/wechatauto/bin/silkdec.exe` 及随附 C 源 | 随 [wechatauto-replica](https://github.com/fanyuantaier/wechatauto-replica) 的 Apache-2.0 wheel 分发 | **Apache-2.0**（上游 wheel 内声明） | 微信小助手真实适配层的随附二进制 | 是（随 vendored 副本，保留上游声明） | 保留上游 LICENSE/NOTICE/METADATA/MANIFEST；不声称本项目原创/Apache 自授 |
| `@snowluma/*` 与 SnowLuma 许可 | [npm @snowluma/sdk](https://www.npmjs.com/package/@snowluma/sdk)、[npm @snowluma/mcp](https://www.npmjs.com/package/@snowluma/mcp) | **未核实**：包内声明 `SEE LICENSE IN LICENSE` 但无 LICENSE 文件；上游核实 404 | QQ 运行时客户端/脚本依赖 | 否（npm 依赖，源码不进 zip） | 第三方、不随包、需自备、许可以官方发布为准（本次未能从上游核实）；保留两个 npm 依赖（决定 C），不写“未来移除”承诺；见 §7 |

> 若主人确认某项素材为项目原创且同意以 Apache-2.0 发布/可再分发，再由发布轮更新本表、NOTICE、`docs/THIRD-PARTY.md` 与排除表；本轮不擅自放行。

---

## 7. 未核实项与维护说明

- **SnowLuma / `@snowluma/sdk` / `@snowluma/mcp`**：S1 实测两个 npm 包的 `package.json` 声明 `SEE LICENSE IN LICENSE`、包内无 LICENSE 文件；旧文档引用的上游 GitHub 地址在 S1 访问返回 404。故本仓库只陈述：“第三方、不随包、需自备；具体适用许可以其官方发布为准（本次未能从上游核实）”。旧 LICENSE 附录曾写“非商业许可 §1 直接结论”“后续版本移除依赖”——前者本轮无法核实，后者与决定 C（本轮保留两个依赖、不换）冲突，**已从根 LICENSE 删除**，不再作为承诺。
- **`dsh-bili-whale` / `qq-mode-console`**：已并入历史模块的来源/许可**待核**；正式公开发布或商用前需由项目方补证或替换相关部分。Apache-2.0 只覆盖项目方确有权许可的部分。
- **前身 surfcore**：项目名、仓库、MIT 许可、0.8.8 版本与直接证据（保留的 `package.json`/`LICENSE` 副本、上游 tag/commit）已在本文「前身与传承」写清；**前身代码的逐文件继承范围未做法律审计**，正式再分发前应按 MIT 保留署名/许可声明。仓库 git 历史从 GENZAI 基线开始，未并入 surfcore 提交，因此没有 merge commit 可引。
- **外部运行时、Python 包、音频/视频模型**：各自许可多数未在本仓库逐项复核；本表只记录已有证据或 manifest 登记，最终以各官方上游为准。云端服务（DeepSeek/MiniMax/火山引擎/搜索等）按其商业条款计费，默认关闭/需显式配置；不声称“全部免费/全部可商用”。
- **`assets/THIRD-PARTY.md` 引用**：根 `assets/` 下没有该文件；当前相关说明存在于 `plugins/dsh-genzai-sim-agi/pet-app/assets/THIRD-PARTY.md`（已修正旧乱码并注明 whale-maid 已归档、不活跃），`pet-app/vendor/NOTICE.md` 已改为指向该实际路径。缺失/过期引用不再作为有效依据。
- **历史文档 `ws`**：根 `package.json` 已无 `ws` 依赖；旧 `docs/THIRD-PARTY.md` §6 “见 package.json（`ws` 等）”已更正，实际依赖以 §1 为准。
- **维护**：新增/升级直接依赖、vendor 文件、参考项目或外部能力时，同时更新本文件、`docs/THIRD-PARTY.md`、根 `NOTICE`（如归属变化）、相关许可文件和 `scripts/test-p77-s11-about-license.mjs` 覆盖断言；不编造未使用的项目或许可结论。

---

*最后更新：2026-12-20（P77-FIX2：补齐前身 surfcore 独立小节与继承清单，统一各来源颗粒度）。*
