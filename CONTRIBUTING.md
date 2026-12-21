# 贡献说明

## 先读

1. [AGENTS.md](AGENTS.md)：仓库铁律、目录职责、改完怎么测。
2. [docs/CONTEXT-MAP.md](docs/CONTEXT-MAP.md)：该读什么、别读什么。
3. [docs/FILE-MAP.md](docs/FILE-MAP.md)：文件地图。
4. docs/ROUNDS.md（内部资料，不随公开仓库提供）：当前阶段与停点；历史计划在工作区 `_work/plans/`（项目外，不随包）。

## 开发方式

- 前端只改 `plugins/dsh-genzai-sim-agi/src-ui/*.js`；`lib/client.js` 是生成物，改完跑 `build-client`。
- 参数元数据只写在 `src-ui/05-schema.js`；默认值只来自 `config.example.json`。
- 新宿主接口：`handleXxx` → `route()` 加一行 → 纯逻辑模块 + 测试；失败带 `code/error/hint`。
- 行为变了：补 `docs/cases/*.md`（现象 + 修法 + 验证），更新 `CHANGELOG.md`。
- 不提交 `data/`、`state/`、`config.json`、令牌、本机用户路径。

## 提交前

```powershell
node scripts/test-audit.mjs
node dist/installer/install.mjs --check
node scripts/release-manifest.mjs --verify-ref HEAD
```

- 一次一件事；提交信息写“现象 + 修法”。
- 不 bump 版本、不打 tag、不发布（发布由维护者单独做）。

## 许可与第三方

- 本项目有权许可的部分采用 **Apache License 2.0**，版权署名 **The GENZAI Project Authors**（见根 `LICENSE` 与 `NOTICE`）。提交贡献即表示你同意按该许可提供你有权许可的部分；不要把第三方代码/素材当成本项目原创提交。
- 新增或升级第三方依赖、vendor 源码、参考借鉴或素材时：保留原许可/版权/NOTICE 文件，在 `docs/ACKNOWLEDGEMENTS.md` 与 `docs/THIRD-PARTY.md` 逐项登记名称、上游、许可证据、用途、是否随包、需自备事项，并跑 `node scripts/test-p77-s11-about-license.mjs`。许可不明或权利待确认的素材不进公开包（见 `NOTICE` / D-06）；`assets/` 整体被发行构建排除。
- `@snowluma/sdk`、`@snowluma/mcp` 与 SnowLuma 是第三方、不随包、需自备；具体许可以其官方发布为准（本仓库未从上游核实），不沿用未核实的“非商业限制”结论或“后续移除依赖”承诺。不要声称“全部可商用”。
- 本仓库的许可记录是工程说明，不是法律意见；正式商用/再分发前由项目方确认具体条款。
