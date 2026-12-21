# 好上手的入口（GOOD-FIRST-ISSUES）

> 给第一次参与的人：不用读完整仓库，挑一个，按“改哪里 / 怎么验”做，提 PR。
> 每个条目都是一个可以独立完成的 issue 草案；维护者可以直接复制成 GitHub issue，打上 `good first issue`。
> 先看 [CONTRIBUTING.md](../CONTRIBUTING.md) 和 [GOVERNANCE.md](GOVERNANCE.md) 的 PR 流程；不要改 `data/`、不要提交密钥。

## 0. 怎么认领

1. 在 GitHub issue 下留言“我来做”，或直接在 Discussions 的“想法”里说一声。
2. 一个 PR 只做一件事；改完跑条目里的“怎么验”。
3. PR 里写：现象 / 怎么改 / 怎么验 / 影响面。公开仓库是快照，PR 会被移植回开发仓库再导出。
4. 不确定就先开 issue 问，不要闷头改一大片。

## 1. 总表

| # | 方向 | 做什么 | 难度 | 预计 |
| --- | --- | --- | --- | --- |
| 1 | 文档 | 给 `DATA-HOME` 加“搬家后 5 步自检” | ★ | 半天 |
| 2 | 文档 | 给 `MOBILE` §5 每条限制加“怎么自检” | ★★ | 1 天 |
| 3 | 文档 | 给 `COMPATIBILITY` 加一行 2.0 实测矩阵 | ★★ | 1 天 |
| 4 | 文档 | 给适配器标准补最小 JSON 示例 | ★★ | 1–2 天 |
| 5 | 文档 | 给 skin-kit 模板补“报错 → 修法” | ★ | 半天 |
| 6 | 测试 | 给示例适配器加“缺 manifest 被拒绝”负例 | ★★ | 半天–1 天 |
| 7 | 测试 | 给微信错误夹具补 `helper-crashed.json` | ★★ | 半天 |
| 8 | 测试 | 给能力夹具补“未配置”用例 | ★★ | 1 天 |
| 9 | 适配器 | 写一个只读健康检查适配器 `local.example.clock` | ★★★ | 2–3 天 |
| 10 | 桌宠 | 做一个 3 动作皮肤包（idle/sit/wave） | ★★★ | 2–3 天 |
| 11 | 翻译 | 给 `COMMUNITY` 写英文摘要 | ★★ | 1 天 |
| 12 | 内容 | 给 `BILIBILI` 做可打印分镜表 | ★ | 半天 |
| 13 | 隐私 | 跑隐私门禁 `--strict` 并逐条解释 | ★★ | 半天–1 天 |
| 14 | 安装排障 | 给安装求助模板补“常见报错对照” | ★ | 半天 |

## 2. 逐条说明

### 1. 给 `DATA-HOME` 加“搬家后 5 步自检”

- **做什么**：在 `docs/DATA-HOME.md` 末尾加一节“搬家后 5 步自检”，每步一条命令 + 预期结果。覆盖：数据根对不对、旧传送门还通不通、角色/记忆/配置在不在、桥接能不能起、回滚怎么做。
- **改哪里**：只改 `docs/DATA-HOME.md`；不要动 `data/`。
- **怎么验**：
  - `node scripts/test-doc-links.mjs` 通过；
  - 按你写的步骤在**只读**前提下走一遍（`node scripts/migrate-data-home.mjs --verify` 只校验，不搬家）；
  - 把实际输出贴进 PR（路径脱敏）。
- **难度**：★（半天）。适合第一次写文档的人。
- **注意**：不要把本机路径、真实角色名写进文档；示例用 `<程序目录>`。

### 2. 给 `MOBILE` §5 每条限制加“怎么自检”

- **做什么**：`docs/MOBILE.md` §5 现在是一串限制。给其中 3–5 条加一句“怎么自检”（例如：出门连接默认关、只放行 Tailscale 段、公网 403、撤销要下次联网生效）。只写用户能做的检查，不写代码改动。
- **改哪里**：`docs/MOBILE.md` §5；需要时在 `docs/MOBILE-PROTOCOL.md` 找依据，但不改协议。
- **怎么验**：
  - `node scripts/test-doc-links.mjs`；
  - `node scripts/test-terminology.mjs`；
  - 逐条对照现有代码/文档，确认“自检”不会让用户误操作（例如不要把“关闭公网”写成“打开公网”）。
- **难度**：★★（1 天）。需要读一点手机端文档。
- **注意**：不要承诺“安全”；只写“怎么确认现在是关的”。

### 3. 给 `COMPATIBILITY` 加一行 2.0 实测矩阵

- **做什么**：在 `docs/COMPATIBILITY.md` 的矩阵里加一行“GENZAI 2.0 × DSH 0.3.0-rc.4 × Windows 11 × Node 24”，写清“实测通过 / 未验 / 需自备”。没有实测就写“未验”，不写“应该可以”。
- **改哪里**：`docs/COMPATIBILITY.md`；如果发现矩阵口径不一致，先开 issue 问，不要大改。
- **怎么验**：
  - 在干净目录按 README 安装一遍，记录 `node dist/installer/install.mjs --check` 输出；
  - `node scripts/test-doc-links.mjs`；
  - PR 里附“怎么测的 + 实际输出（脱敏）”。
- **难度**：★★（1 天）。需要一台能装的 Windows。
- **注意**：不写“全兼容”；只写你亲手测过的组合。

### 4. 给适配器标准补最小 JSON 示例

- **做什么**：`docs/CAPABILITY-ADAPTERS.md` §3 列了 manifest 字段，但有的字段只有文字。给 `capabilities[]`、`access`、`health`、`cost` 各补一个**最小可校验**的 JSON 片段（可以基于 `src/capabilities/adapters/local.example.echo/manifest.json` 删减）。
- **改哪里**：`docs/CAPABILITY-ADAPTERS.md`；示例放代码块，不要新增适配器目录。
- **怎么验**：
  - 把示例粘到临时文件，用 `node -e` + `js-yaml`/`JSON.parse` 校验语法；
  - 对照 `scripts/test-capability-example.mjs` 的断言，确认字段名/枚举值没写错；
  - `node scripts/test-doc-links.mjs`。
- **难度**：★★（1–2 天）。适合读过一点 manifest 的人。
- **注意**：不要写真实密钥/端点；示例用 `example`、`fixture`。

### 5. 给 skin-kit 模板补“报错 → 修法”

- **做什么**：在 `plugins/dsh-genzai-sim-agi/pet-app/templates/skin-kit/README.md` 加一张表：`PLACEHOLDER_ASSET`、`CANVAS_MISMATCH`、`KIT_STATUS_TEMPLATE`、`SOURCE_*` 等常见报错 → 原因 → 怎么修。错误码从 `pet-app/tools/skin-kit.mjs` 里找，不要编。
- **改哪里**：只改模板 README；不改工具代码、不改占位素材。
- **怎么验**：
  - `node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs check plugins/dsh-genzai-sim-agi/pet-app/templates/skin-kit` 会因占位素材报错，确认你写的错误码和实际输出一致；
  - `node scripts/test-doc-links.mjs`。
- **难度**：★（半天）。适合写文档、愿意跑一次命令的人。
- **注意**：模板里的 `.png/.webm` 是文本占位，不要把它们换成真图提交。

### 6. 给示例适配器加“缺 manifest 被拒绝”负例

- **做什么**：`scripts/test-capability-example.mjs` 现在验证“目录里有 manifest 才被发现”。加一个负例：临时建一个没有 `manifest.json` 的子目录，断言 `discoverBuiltinAdapters` 把它放进 `rejected`（或按现有实现的拒绝字段），并清理临时目录。
- **改哪里**：`scripts/test-capability-example.mjs`；只在测试里用临时目录，不往 `src/capabilities/adapters/` 放东西。
- **怎么验**：`node scripts/test-capability-example.mjs` 通过；故意把断言改错时应失败（自己验一次）。
- **难度**：★★（半天–1 天）。需要读一点 loader。
- **注意**：临时目录从 `%TEMP%` 派生并断言，删前打印，只用 `-LiteralPath`（见 AGENTS.md 铁律 11–13）。

### 7. 给微信错误夹具补 `helper-crashed.json`

- **做什么**：在 `scripts/fixtures/wechat/error/` 加一个 `helper-crashed.json`，字段照现有 `error/*.json`（`ok:false`、`code`、`message`、`hint`）。如果错误码表里没有“助手崩溃”，先在 issue 里问，不要自己造码。
- **改哪里**：`scripts/fixtures/wechat/error/helper-crashed.json`；在 `scripts/test-wechat-contract-fixtures.mjs` 的必需夹具清单里登记。
- **怎么验**：`node scripts/test-wechat-contract-fixtures.mjs` 通过；`node scripts/test-wechat-protocol.mjs` 不回归。
- **难度**：★★（半天）。适合做测试夹具的人。
- **注意**：夹具里不要出现真实 wxid、密钥、聊天内容；`wxid_*` 必须带 `fixture` 标记。

### 8. 给能力夹具补“未配置”用例

- **做什么**：`scripts/fixtures/capabilities/fake-adapters.mjs` 现在有免费/付费/可用的假适配器。加一个“健康检查返回未配置”的用例（`CAPABILITY_NOT_CONFIGURED`），并在 `scripts/test-capability-adapter-core.mjs` 或 `scripts/test-capability-service.mjs` 里断言路由不会选中它。
- **改哪里**：`scripts/fixtures/capabilities/fake-adapters.mjs` + 一个现有能力测试；不要动生产适配器。
- **怎么验**：`node scripts/test-capability-adapter-core.mjs` 与 `node scripts/test-capability-service.mjs` 通过。
- **难度**：★★（1 天）。需要读 health/route 的现有断言。
- **注意**：假适配器只用于测试，不能放进 `src/capabilities/adapters/` 生产发现目录。

### 9. 写一个只读健康检查适配器 `local.example.clock`

- **做什么**：照 `src/capabilities/adapters/local.example.echo/` 写第二个示例：`local.example.clock`，只实现 `health`（返回本机时间/可用），**不实现 execute**、不发网络、不读文件。目的是给“软件适配器”一个最小样板。
- **改哪里**：新增 `src/capabilities/adapters/local.example.clock/{manifest.json,index.js}`；更新 `scripts/test-capability-example.mjs` 的预期列表（示例数量会变）；必要时在 `docs/CAPABILITY-ADAPTERS.md` §9 加一句。
- **怎么验**：
  - `node scripts/test-capability-adapter-core.mjs`；
  - `node scripts/test-capability-example.mjs`；
  - `node scripts/test-capability-adapters.mjs`；
  - 确认 `health` 不调用任何外部命令。
- **难度**：★★★（2–3 天）。适合想学适配器标准的人。
- **注意**：示例永远是 `unavailable(EXAMPLE_ONLY)` 或等价的“不可当真实后端”状态，不能被路由选中。

### 10. 做一个 3 动作皮肤包（idle/sit/wave）

- **做什么**：用 `skin-kit init` 新建一个皮肤目录，准备 3 个姿势（idle/sit/wave）的原创透明 PNG + 循环 WebM，填 `skin.json`/`motion-graph.json`/`sources/ledger.json`，跑 `check` 和 `pack`。
- **改哪里**：新增一个皮肤目录（建议放 `_work/` 或用户数据目录，不要直接进仓库）；如果要进仓库，先确认素材权利，按 [PET-SKIN-PIPELINE.md](PET-SKIN-PIPELINE.md) 登记来源与许可。
- **怎么验**：
  - `node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs check <皮肤目录>` 退出码 0；
  - `node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs pack <皮肤目录> --out <输出目录>` 通过；
  - 在桌宠里实际切换一次（没有 Electron 就写“未验”）。
- **难度**：★★★（2–3 天）。需要画图/剪辑和一点耐心。
- **注意**：不要用来源不明的角色图/表情包；`generated` 必须写工具、提示词、次数；权利不清就不进仓库。

### 11. 给 `COMMUNITY` 写英文摘要

- **做什么**：新增 `docs/COMMUNITY.en.md`，把 `docs/COMMUNITY.md` 的入口、两个群、群规、报备格式、隐私红线、处罚阶梯翻成英文；不需要逐字直译，但要能看懂、能照做。
- **改哪里**：新增 `docs/COMMUNITY.en.md`；在 `docs/COMMUNITY.md` 顶部加一行“English summary”链接（两个文件互相链）。
- **怎么验**：
  - `node scripts/test-doc-links.mjs`（双向链接都能解析）；
  - 对照中文版逐节检查：群号、UID、报备格式、`[角色]`、限频、处罚阶梯不能漏；
  - 找一个不看中文的人读一遍，能说出“怎么加群、角色怎么报备”。
- **难度**：★★（1 天）。适合中英都顺的人。
- **注意**：群号/UID 照抄；不要新增联系方式；不要写邮箱。

### 12. 给 `BILIBILI` 做可打印分镜表

- **做什么**：把 `docs/BILIBILI.md` 的两条脚本整理成一张可打印/可勾选的分镜表（镜号、时长、画面、口播、字幕、素材、拍摄注意），导出成 Markdown 表格，附在文档末尾或单独一页。
- **改哪里**：`docs/BILIBILI.md`；不要替主人发布、不要写“已发布”。
- **怎么验**：
  - `node scripts/test-doc-links.mjs`；
  - 打印预览：A4 一页能放下，镜号/时长/口播对齐；
  - 实际照着拍 30 秒，确认表格能指导操作。
- **难度**：★（半天）。适合做内容/排版的人。
- **注意**：不写发布时间承诺；不写“保证上热门”。

### 13. 跑隐私门禁 `--strict` 并逐条解释

- **做什么**：在干净工作区跑 `node scripts/test-release-privacy.mjs --strict`，把命中项逐条写成“这是什么 / 为什么安全或为什么不安全 / 要不要改”。如果 0 命中，写一份“0 命中是怎么判的”说明，附命令与输出。
- **改哪里**：不改代码；把报告发到 Discussions 或作为 issue 评论。发现真问题先走私密渠道，不要公开细节。
- **怎么验**：命令退出码 0（或命中项都有理由）；报告里不复制真实 token/QQ/路径。
- **难度**：★★（半天–1 天）。适合细心、愿意读规则的人。
- **注意**：`--strict` 可能会列本机工具根；按脚本的分类表解释，不要为了“全绿”改规则。

### 14. 给安装求助模板补“常见报错对照”

- **做什么**：在 `.github/ISSUE_TEMPLATE/install_help.yml` 顶部的说明里，补一小段“常见报错 → 先看哪里”：例如 `check` 报 DSH 没找到、Node 版本低、端口 3100 被占、解压后没有 `install.bat`、重启 DSH 侧栏还是没有。每条只写一句“先做什么”，不写长篇教程。
- **改哪里**：只改 `install_help.yml` 的 `markdown` 段；不改安装器代码，不改 README/INSTALL（S4 负责）。
- **怎么验**：
  - 用 `js-yaml` 解析模板，确认 YAML 没坏；
  - 在 GitHub 新建 issue 预览（或让 S7 回验），确认说明显示正常、字段没丢；
  - 对照当前 `dist/installer/install.bat --check` 的实际输出，确认错误名没写错。
- **难度**：★（半天）。适合刚装过一遍、踩过坑的人。
- **注意**：报错名以实际输出为准；不确定的就写“看 check 输出最后一行”，不要编错误码。

## 3. 维护者怎么用这页

- 复制条目 → 开 issue → 打 `good first issue` + 对应方向标签（`docs`/`pet`/`platform:*`）。
- 在 issue 里补一句“当前是否仍可做”，过期就关掉，不要留假入口。
- 有人认领后，7 天内回一次；做不完也让 ta 说一声，不催。
- 合并后把条目从这页删掉或标“已完成”，保持 10–15 个真实入口。

> 最后更新：2026-12-21。条目会随版本变化；以 GitHub issue 的实时状态为准。