# 新皮肤模板（视频动作包）

这份目录是**可复制模板**，不是可运行皮肤。完整流程见 `docs/PET-SKIN-PIPELINE.md`。

1. 新建：`node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs init <新目录> --id <id> --name <名称>`
2. 备素材（替换本目录里带 `GENZAI_PLACEHOLDER` 文本的占位文件，文件名保持与 `motion-graph.json` 的 `src` 一致）：
   - `anchors/<pose>.png`：完整人物透明关键图（统一画布、脚底锚点；不拆层）。
   - `loops/<loop>.webm`：姿势循环，透明 VP9/VP8 WebM，24fps 左右、0.4–8 秒、≤2MiB；首末帧≈该姿势锚点。
   - `edges/<edge>.webm`：有向过渡，首帧≈源锚点、末帧≈目标锚点；反向不自动成立，要有成片才写反向边。
   - `preview.png`：预览联系表（可选，建议有）。
3. 填 `motion-graph.json`（姿势/循环/边/路线/能力/实测 `durationMs` 与哈希）、`skin.json`、`skin-kit.json`（许可、来源、`status: "ready"`）与 `sources/ledger.json`。
4. 校验：`node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs check <目录>`（逐条 `CODE @ path` + 提示）。
5. 打包：`node plugins/dsh-genzai-sim-agi/pet-app/tools/skin-kit.mjs pack <目录> --out <输出目录>` → 复制文件并生成 `mobile-manifest.json`（核心预载/按需）与 `pack-report.json`。

注意：
- 校验通过才可打包；坏片、缺文件、占位、错边、超体积、空能力、许可/来源缺失都会失败并定位。
- 静态循环（`kind: "static"`）可以用同画布的透明 PNG（与锚点一致）或透明 WebM；其它循环/边必须是 WebM。
- 首次准备素材不必花钱：先用模板 + 手头已有透明 PNG 走通校验与打包，再决定是否用生图/视频。
