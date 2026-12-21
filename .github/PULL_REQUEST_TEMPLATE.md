<!--
  公开仓库是发布快照，不是开发仓库。
  PR 会被移植回开发仓库、跑门禁、再重新导出；不要直接 merge 到公开 main。
  详见 docs/GOVERNANCE.md §5。
-->

## 现象 / 为什么

<!-- 改之前是什么样？谁受影响？不要只说“优化了一下”。 -->

## 改了什么

<!-- 一条一件事。列关键文件/行为变化；不要贴大段 diff。 -->

## 怎么验

<!-- 写命令和实际结果；前端改动附 build + ui-build + client-scope + ui-render。 -->

```powershell
# 示例：
node scripts/test-doc-links.mjs
node scripts/test-audit.mjs
node dist/installer/install.mjs --check
```

- [ ] 我在本机跑过上面的命令，结果是：
- [ ] 涉及界面的，附了脱敏截图/说明：
- [ ] 涉及安装/更新的，写清了回滚方式：

## 影响面 / 回滚

<!-- 会影响哪些平台/页面/数据？出问题怎么退？ -->

- 影响面：
- 回滚：

## 检查清单

- [ ] 没有提交 `data/`、`state/`、`config.json`、日志、密钥、token、真实 QQ/邮箱/本机路径
- [ ] 没有把来源/许可不明的代码或素材带进来
- [ ] 只做了一件事；提交信息写“现象 + 修法”
- [ ] 文档/链接同步了（改了行为就补文档；改了目录就补 FILE-MAP）
- [ ] 新增/修改 `.ps1`/`.bat`/`.cmd` 的，跑过 `node scripts/test-pwsh-safety.mjs`
- [ ] 我理解公开仓库是快照，PR 会被移植回开发仓库；不保证合并时间
- [ ] 我同意按 Apache-2.0 提供我有权许可的部分；第三方内容保留原许可

## 关联

<!-- 关联 issue / Discussion；没有就写“无”。 -->

Closes #