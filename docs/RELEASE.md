# 发布与压平清单（当前版本）

> 开发会话**不擅自打 tag、不 push、不出安装包**；版本按计划在收口轮 bump。这里只准备到“发布会话拿去就能发”。
> 版本：**当前版本号与 tag 见 `PROJECT-STATE.md`**（本页不写死）；发布清单：`release/install-manifest.json`（文件数以 `--verify-ref HEAD` 的实际输出为准）。

## 1. 发布物保留 / 排除（P77-S2 起单一真源 `scripts/release-excludes.mjs`）

**保留（清单/发行 zip）**：`README*.md`、`LICENSE`、`NOTICE`、`AGENTS.md`、`RULES.md`、`CONTRIBUTING.md`、`SECURITY.md`、`CHANGELOG.md`、`docs/`（含 `ACKNOWLEDGEMENTS.md`、`THIRD-PARTY.md`）、`src/`、`plugins/`、`dsh/`、`scripts/`、`public/`、`android/`、`wechat-helper/`、`dist/installer/**`、`dist/README.md`、`release/README.md`、`package*.json`、`config.example.json`、`.github/` 等程序/文档/声明文件；`release/install-manifest.json` 按 HEAD 由 `release-manifest.mjs` 生成，不由 zip 自带自引用哈希。

**内部台账不进用户发行包**（P78-S2 起，`release-excludes.mjs` 的 `EXCLUDE_DOC_FILES`/`EXCLUDE_DOC_PREFIXES`，与 `public-tree.config.mjs` 的 `INTERNAL_DOCS` 同口径）：`docs/DECISIONS.md`（主人原话）、`docs/ROUNDS.md`（轮次台账）、`docs/SESSION-BRIEF.md`（会话交接）、`docs/PROJECT-STATE.md`（会变的数字）、`docs/ACCEPTANCE.md`、`docs/DEV-SPEED.md`、`docs/cases/**`（逐案例 203 篇）、`docs/archive/**`。它们继续留在 git 里供开发追溯，只是**不随包**；因此包内文档里指向它们的链接点开后会没有目标（已知取舍，随包文档以 README/RELEASE/THIRD-PARTY/ACKNOWLEDGEMENTS 为正路）。门禁：`node scripts/test-release-data-boundary.mjs` 钉住这三类路径。

**排除**（`release-excludes.mjs` 的 `EXCLUDE_DIRS`/`EXCLUDE_FILES`/`SECRET_FILE` 等，同一口径用于清单、`release-build.mjs` 与边界门禁）：
`data/`、`state/`、`config.json`、`bili.config.json`、`node_modules/`、`.git`、`_work/`、`*.log`、安装记录/凭证、备份/导出、个人角色卡、模型/语音包、`assets/`（任意层的 `assets` 目录名，含根 `assets/` 与 `plugins/.../pet-app/assets/`）、`roles/`、`examples/`、`audio/`、`dist/` 非白名单、`release/` 非白名单等。

> `assets/deepseek娘.png` 仍保留在开发仓库（self-image 接口/示例读取；`AGENTS.md` 不删、不改原图），但按 **P77 S11 / D-06（已由 D-111 结案）**，**不随公开发行 zip**（发行构建排除整个 `assets/`），也**不进公开仓库/公开导出**；本机保留、不删不改原图；**未来若要公开这些素材，需主人重新拍板**。这些素材不列入 Apache-2.0 授权；本页不表示它随包。`roles/` 只作脱敏示例且不随发行 zip；`data/` 绝不能进包。

## 2. 发布前门禁（必须全绿）

```powershell
$env:PATH = "<DSH 安装目录>\resources\runtime\primary-runtime\dependencies\node\bin;" + $env:PATH
cd <本机路径>

node scripts/test-audit.mjs
node scripts/test-release-privacy.mjs
node dist/installer/install.mjs --check
node scripts/release-manifest.mjs --verify-ref HEAD
node scripts/migrate-data-home.mjs --verify
node scripts/check-legacy-runtime.mjs

# 公开仓库/公开导出前（D-111）：对导出目录严格检查；开发仓库默认模拟只告警
node scripts/check-public-export.mjs --public --repo <导出仓库> --zip <发行zip>
```

- **发布隐私**：`node scripts/test-release-privacy.mjs` 必须 **0 命中**，或命中项都有理由的显式 allow（文件里写
  `<!-- release-privacy:allow <rule> <理由> -->`，或在脚本 `ALLOW` 表登记；豁免清单会打印，理由空着算失败）。
  它按发布清单逐个文件扫主人 QQ/本机用户目录/手机号/邮箱/密钥/真实数据根；本机工具根按分类表放行，
  `--strict` 会逐条列出供发布前人工复核。口径见脚本文件头。
- 全量条数与清单文件数见 `PROJECT-STATE.md`；清单 `--verify-ref HEAD` 必须 **0 问题**（数字以门禁实际输出为准；改代码/文档后先重新生成清单再核对）。
- **公开仓库不含 `assets/` + 缺素材兜底已验证**（D-111）：在公开导出仓库里 `git ls-files assets` 必须为空、`git archive` 树与发行 zip 里没有 `assets/`；缺素材时 `GET /m/avatar.png` 必须返回随包星汐鲸（200 + `image/png` + `cache-control`，两级都缺才是结构化 404）。`node scripts/check-public-export.mjs --public` 必须「失败 0」；单测 `node scripts/test-p77-fix2-avatar-fallback.mjs` 通过。**注意**：1.32.0 候选包早于本轮头像兜底修复，不能拿它证明兜底已生效；要验 zip 请用下一轮 2.0.0 重新产出的包。
- 任何一项失败都不要 tag/发 Release。

## 3. 压平历史（发布前）

目的：GitHub 公开仓库只保留**一个干净提交**；本机 `main` 完整历史不动。

```powershell
# 1) 备份全部 refs
git bundle create ..\_work\P28\release-backup-2026-11-26.bundle --all

# 2) 临时工作树里做孤儿提交，验证文件树完全一致
git worktree add --detach ..\_work\flatten-preview HEAD
cd ..\_work\flatten-preview
git checkout --orphan release-preview
git add -A
git commit -m "GENZAI v1.0.10"
git rev-parse "HEAD^{tree}"          # 与 main HEAD^{tree} 比对
node scripts/release-manifest.mjs --verify-ref HEAD

# 3) 预演通过后删掉工作树/分支（main 不动、不 push）
cd <本机路径>
git worktree remove --force ..\_work\flatten-preview
git branch -D release-preview
```

**2026-11-26 预演结果**：`main` 全部提交；压平后 **1 commit / 同 tree**；清单 `--verify-ref HEAD` 0 问题。
真正发布时：在发布会话重复上述步骤，把 `release-preview` 推为新的 `main`（或 `git push --force-with-lease`），再打 tag；本机 `main` 保留完整历史 + bundle 备份。

## 4. 版本与 tag

- 当前版本与已打的本地 tag 见 `PROJECT-STATE.md`（P60 起 tag 只在收口打，**未 push**）；无论版本怎么变，收口清单固定加下面两步。
- **收口清单固定两步（P60-R17 起）**：
  1. **镜像**：`node scripts/git-mirror.mjs --apply` → 更新本地裸仓库 `<本机路径>`；
     紧接 `node scripts/git-mirror.mjs --check` 必须 **0 差异**。只读源、不 push、不加远端、不碰工作区。
  2. **tag**：版本 bump + 清单提交之后打 `v<版本>`（如 `v1.20.0`）。**tag 只在收口轮打，编辑轮不打。**
- 发布会话确认版本号 → 更新 `package.json`/`CHANGELOG` → 重新生成清单 → 提交 → 压平 → 镜像 → 打 tag `v<版本>` → Release。
- 清单必须从 **HEAD** 生成，不从工作区；改了清单要提交后重新生成。

## 5. 发布后自检

1. 从 Release 下载归档，解压到空目录。
2. `node dist/installer/install.mjs --check`。
3. `node scripts/release-manifest.mjs --verify-ref <tag>` 0 问题。
4. 新机器按 `dist/README.md` 安装；首次启动后确认 `data/` 自动生成、旧数据不出现。
5. 发布包内搜 `data/`、`config.json`、`sk-`、`SESSDATA`、真实 QQ/用户名，应为空（P62-R14 起同口径已由
   `scripts/test-release-privacy.mjs` 自动兜底；手工搜只作二次确认）。

## 6. 发布演练清单（P61-R19）

> 真正发布前，先在本地把「发得出去、发的是对的」走一遍。**全部只读/本地**：不 push、不加远端、不出安装包。
> 2026-12-10 的实测证据（含打包 dry-run 的文件数 / 总字节 / 排除项）在 `..\_work\P61\release-rehearsal.md`；
> 本页只写「怎么做 + 通过标准」，会变的数字看 `PROJECT-STATE.md` 与门禁实际输出。

| # | 演练项 | 命令 | 通过标准 |
| --- | --- | --- | --- |
| 1 | 清单与 HEAD 逐字节一致 | `node scripts/release-manifest.mjs --verify-ref HEAD` | 输出「问题 0 个」 |
| 2 | 安装环境自检 | `node dist/installer/install.mjs --check` | 退出码 0；「SnowLuma 未起」这类**非阻塞**提示可以接受（只是 QQ 不可用） |
| 3 | 本地镜像 | `node scripts/git-mirror.mjs --check` | 「差异 0 处」；落后只报告，**收口轮**才 `--apply` |
| 4 | 打包 dry-run | 见下 | 只打印「将打哪些文件 / 总字节 / 排除项」，**不生成 zip** |
| 5 | 历史 tag 齐不齐 | `node scripts/backfill-tags.mjs` | 范围内每个版本都有对应提交，表里 tag 状态对得上 |
| 6 | 发布隐私 | `node scripts/test-release-privacy.mjs` | 0 命中，或命中项都有理由的显式 allow；`--strict` 可逐条复核本机工具根 |

**打包 dry-run 怎么做（不写文件）**：按 `scripts/release-excludes.mjs`（清单/更新校验的单一口径）过滤
`git ls-tree -r HEAD`，再用 `git cat-file --batch-check` 读 blob 大小求和；不要压工作区、不要生成 zip。
P61-R19 的一次性脚本在 `..\_work\P61\_r19_pack-dryrun.mjs`（只读；明细写 `..\_work\P61\pack-dryrun.json`）。

**两条口径（P77-S2 起已统一）**：
- `scripts/release-excludes.mjs` 是**发行清单/更新校验/发行 zip 构建**的单一真源；`scripts/release-manifest.mjs` 从 git 对象按它生成清单，`scripts/release-build.mjs` 也只按它打包（候选输出到 `..\_work\P77\release\<version>/`），不再用 `git archive` 把未进清单的 assets/roles/examples 物理带进包。
- 旧的 `make-release-zip.mjs` 已隔离在历史证据区，不再作为发布工具；新的清单/zip/回执/SHA-256 以 `release-build.mjs` 实际输出与 `release-manifest.mjs --verify-ref <ref>` 为准（见 P77-S2 报告）。

**历史 tag 补齐**：`node scripts/backfill-tags.mjs`（默认 dry-run，`--apply` 才打 annotated tag）逐提交比对
`package.json` 的 `version`，同一版本取**首次出现**的提交；版本回退标「回退」；被跳过的版本单列「无对应提交」并跳过（不猜）。
不 push、不加远端、不删 tag。注释 tag 的 tagger 日期是补打时间，版本日期看提交日期。

**收口轮复跑顺序**：`git status` 干净 → 清单按 HEAD 重生成并提交 → 上面 5 条 → 全量门禁 + UI 五件 →
镜像 `--apply` 后立刻 `--check` 0 差异 → 打 `v<版本>` → `--verify-ref v<版本>` 0 问题。

## 7. 首次真正发布前要主人确认的 5 件事

1. **版本**：发哪个版本号、发不发（GitHub Release / 网盘安装包）。编辑会话不 bump、不打 tag、不 push。
2. **改动面**：`CHANGELOG` 这一版的范围；压平后公开仓库只留一个提交（本机 `main` 完整历史 + `git bundle` 备份）；
   哪些「代码级通过、真机/重启待验」项要写进发布说明（见 `SESSION-BRIEF.md` 的「已知未验」）。
3. **验证**：§2 门禁全绿 + §6 演练 5 条 + 全量并行实测 + UI 五件；失败一项就不发。数字以 `PROJECT-STATE.md` 为准。
4. **回滚**：打错 tag → `git tag -d`；Release 发错 → 标 pre-release / 删除；公开仓库退回上一个提交
   （`--force-with-lease`，本机 `main` 与镜像/`bundle` 不动）；发布前先 `git bundle create ..\_work\... --all`。
5. **对外范围**：`roles/`、`assets/`、`examples/`、`dist/` 等不进公开发行 zip（S2 单一排除表；`assets/` 已由 **D-111** 拍板：公开仓库/公开导出不带、本机保留、不删不改、发行 zip 继续排除——开发仓库里仍 tracked 的 `assets/deepseek娘.png`、`assets/pet-character/**`、`pet-app/assets/**` 未来若要公开需主人重新拍板）；
   `data/`、`config.json`、token、`_work/` 绝不进包，发布后按 §5 第 5 条搜一遍。许可证/致谢边界见根 `LICENSE`、`NOTICE`、[ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md)、[THIRD-PARTY.md](THIRD-PARTY.md)。
