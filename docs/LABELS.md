# 标签、里程碑与 Discussions（LABELS）

> 这是仓库分诊的**单一真源**：标签名、颜色、用途、里程碑、Discussions 分类。
> 标签和分类要在 GitHub 仓库里建出来才生效；建法见 §5。S7 建仓时按这页做一次。
> Issue 模板已经引用 `bug` / `install` / `needs-repro` / `enhancement`，先建标签再启用模板。

## 1. 标准标签

| 标签 | 颜色 | 用途 | 什么时候用 |
| --- | --- | --- | --- |
| `bug` | `d73a4a` | 可复现的缺陷 | 行为与文档/预期不一致，且能复现 |
| `install` | `1d76db` | 安装/启动/更新问题 | 下载、解压、`install.bat --check`、侧栏不显示、更新失败 |
| `docs` | `0075ca` | 文档 | 错字、死链、说明不清、翻译 |
| `good first issue` | `7057ff` | 好上手 | 有明确“改哪里/怎么验”，不需要读完整仓库 |
| `help wanted` | `008672` | 求帮手 | 维护者暂时没空，但欢迎别人做 |
| `needs-repro` | `fbca04` | 等复现 | 信息不全、无法复现；补全后移除 |
| `platform:qq` | `5319e7` | QQ / SnowLuma | 收发、会话、发送闸门、桥接 |
| `platform:wechat` | `8250df` | 微信 | 小助手、协议、三名单、发送、朋友圈 |
| `platform:bilibili` | `fb7299` | B站 | 生物钟、观看、动态、评论、直播 |
| `pet` | `f9d0c4` | 桌宠 | 桌宠窗口、动作、皮肤、菜单、CUA 租约 |
| `mobile` | `0e8a16` | 手机端 | 配对、房间、缓存、安卓壳、出门连接 |
| `security` | `b60205` | 安全 | 仅维护者用于 Security Advisory/内部跟踪；**不要**用它接公开漏洞细节 |
| `wontfix` | `ffffff` | 不做 | 明确不做/超出范围；关闭前写清原因 |
| `enhancement` | `84b6eb` | 功能建议 | 新能力或体验改进；不承诺实现 |
| `decision` | `c5def5` | 已拍板 | 治理/方向决策，讨论结束、结论已写 |

### 1.1 用法规矩

- **一个类型标签 + 一个平台标签**：`bug` + `platform:qq`；不要同时打 `bug` 和 `enhancement`。
- `needs-repro` 只在“缺信息/复现不了”时打；补全后移除，换成 `bug` 或关掉。
- `good first issue` 必须同时有“改哪里/怎么验”；没有就不打。
- `security` 不用于公开漏洞报告：公开 issue 里出现漏洞细节，先隐藏/删除，再引导到 Security 私密报告。
- `wontfix` 关闭前写一句“为什么不做/为什么现在不做”，不让贡献者猜。
- 标签不是权限：maintainer 可以打/移除；发版、改治理仍由创始人拍板。

## 2. 里程碑

| 里程碑 | 目标 | 出口标准 | 不包含 |
| --- | --- | --- | --- |
| `2.0 发布` | 首个公开测试版发出去 | Windows 包/APK/SHA/Release 说明齐；干净环境装得上；更新/回滚走通；隐私 0；群/B站/模板可用 | 多角色、群聊、角色互聊 |
| `2.1 多角色` | 多角色同时在线、群聊、角色互聊 | 多角色切换/并存在线；群聊不串会话；角色互聊有边界与限频；真机验收 | 插件市场、商业化 |
| `2.2 稳定与生态` | 稳定、适配器、生态入口 | 已知问题收敛；适配器标准可用；安装/更新更省心；社区能自己提 PR | 多用户 SaaS、代挂 |

- 里程碑不写日期；只写“做到什么算完”。
- 一个 issue 只进一个里程碑；跨版本的拆成两条。
- 发版后把已完成 issue 关掉/移出里程碑，不留“假进度”。

## 3. Discussions 分类

| 分类 | 英文名 | 谁能发 | 用途 | 规矩 |
| --- | --- | --- | --- | --- |
| 公告 | Announcements | 维护者 | 版本、维护窗口、重要变更 | 只读为主；置顶；不在这里提问 |
| 问答 | Q&A | 所有人 | 安装/使用/排障 | 一题一条；解决后标“已解决”；能复现转 issue |
| 想法 | Ideas | 所有人 | 功能建议、方向讨论 | 先说问题；不承诺实现；不重复开 |
| 展示 | Show and tell | 所有人 | 角色截图、视频、玩法 | 打码；不广告；角色内容标“模拟” |

- 安全漏洞**不进 Discussions**：走 Security 私密报告。
- 公告由维护者发；问答/想法/展示任何人可发，但先搜重复。
- 每个分类置顶一条“怎么发”的短说明（可从 [COMMUNITY-PLAYBOOK.md](COMMUNITY-PLAYBOOK.md) 改）。

## 4. Issue 模板 → 标签映射

| 模板 | 自动标签 | 说明 |
| --- | --- | --- |
| `bug_report.yml` | `bug`、`needs-repro` | 复现后移除 `needs-repro` |
| `install_help.yml` | `install`、`needs-repro` | 补全 `--check` 输出后移除 `needs-repro` |
| `feature_request.yml` | `enhancement` | 采纳后进里程碑；不采纳给理由 |

> 模板在 `.github/ISSUE_TEMPLATE/`；PR 模板在 `.github/PULL_REQUEST_TEMPLATE.md`。

## 5. 怎么建（S7 建仓时做一次）

### 5.1 标签（GitHub CLI）

```powershell
gh label create "bug" --color d73a4a --description "可复现的缺陷" --force
gh label create "install" --color 1d76db --description "安装/启动/更新问题" --force
gh label create "docs" --color 0075ca --description "文档/翻译/链接" --force
gh label create "good first issue" --color 7057ff --description "好上手，有改哪里/怎么验" --force
gh label create "help wanted" --color 008672 --description "维护者没空，欢迎接手" --force
gh label create "needs-repro" --color fbca04 --description "等信息/等复现" --force
gh label create "platform:qq" --color 5319e7 --description "QQ / SnowLuma / 桥接" --force
gh label create "platform:wechat" --color 8250df --description "微信小助手/协议/发送" --force
gh label create "platform:bilibili" --color fb7299 --description "B站 生物钟/观看/动态" --force
gh label create "pet" --color f9d0c4 --description "桌宠/动作/皮肤/CUA 租约" --force
gh label create "mobile" --color 0e8a16 --description "手机端/配对/缓存/安卓壳" --force
gh label create "security" --color b60205 --description "安全（不要放公开漏洞细节）" --force
gh label create "wontfix" --color ffffff --description "明确不做/超出范围" --force
gh label create "enhancement" --color 84b6eb --description "功能建议，不承诺实现" --force
gh label create "decision" --color c5def5 --description "已拍板的治理/方向决策" --force
```

### 5.2 里程碑（网页或 API）

网页：仓库 → Issues → Milestones → New milestone，按 §2 填标题/描述，**不填 due date**。

API（可选）：

```powershell
gh api repos/genzai-project/dsh-genzai-sim-agi/milestones -f title="2.0 发布" -f description="首个公开测试版：Windows/APK/安装/更新/回滚/隐私 0"
gh api repos/genzai-project/dsh-genzai-sim-agi/milestones -f title="2.1 多角色" -f description="多角色同时在线、群聊、角色互聊"
gh api repos/genzai-project/dsh-genzai-sim-agi/milestones -f title="2.2 稳定与生态" -f description="稳定收敛、适配器、生态入口"
```

### 5.3 Discussions

网页：仓库 → Settings → General → Features → 勾选 **Discussions** → Set up discussions。
然后建四个分类：`公告`、`问答`、`想法`、`展示`（英文名可保留 Announcements/Q&A/Ideas/Show and tell）。
每个分类发一条置顶说明；公告分类设为“只有维护者能发新帖”（如果 GitHub 选项支持）。

### 5.4 建完自检

- [ ] 15 个标签都在，颜色/描述对
- [ ] 3 个里程碑在，没有 due date
- [ ] 4 个 Discussions 分类在，各有置顶说明
- [ ] 新建 issue 时能看到三个模板
- [ ] `bug_report` 自动带 `bug` + `needs-repro`
- [ ] `install_help` 自动带 `install` + `needs-repro`
- [ ] `feature_request` 自动带 `enhancement`

## 6. 维护

- 标签只加必要的；不加“优先级 P0/P1”这类没有统一口径的标签。
- 颜色改了要同步这页；这页是单一真源。
- 里程碑完成后归档，不重复用。
- Discussions 分类不随便加；四个够用，多了没人看。

> 最后更新：2026-12-21。