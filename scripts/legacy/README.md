# scripts/legacy — P55 旧链离线区

> 运行时（`src/`）**不再 import** 这里的任何文件；只给离线升级脚本和历史迁移测试用。
> P75-S8 起也收容不再作为默认入口的探针：`probe-tools.mjs`、`probe-bili-card-formats.mjs`
> （需活 DSH/SnowLuma；后者 `--go` 会真发 QQ 私聊，**归档后不要运行**）。探针鉴权助手
> `probe-auth.mjs` 因仍被 `scripts/clean-dead-workspaces.mjs` import，留在 `scripts/` 顶层。

## 内容

- `prompt-modules-v38.mjs`：R9 时的完整 `prompt-modules.js` 快照（registry 38 + v2–v38 旧链）。
- `prompt-types-v38.mjs`：同版本类型表快照。
- `prompt-compose-v38.mjs` / `prompt-plan-v38.mjs` / `language-modes-v38.mjs`：配套快照。
- `prompt-legacy-v{28,30..37}.js`：9 个旧出厂正文哈希表。
- `prompt-migrations-v6-v38.mjs`：`migrateLegacyStore(raw) -> registry 38 store`，`upgrade-prompt-modules.mjs` 用它。
- `migrate-p*-*.mjs`：旧版本的单独迁移脚本（历史测试用）。
- `test-*.mjs`：15 个只测旧链的迁移测试；**不进全量 `test-audit`**。

## 怎么跑

```powershell
cd <本机路径>
$env:PATH = "<本机路径>;" + $env:PATH

# 单个历史测试（都在本目录）
node scripts/legacy/test-p8-qq-migration.mjs
node scripts/legacy/test-prompt-migration-v30.mjs

# 全部历史测试
Get-ChildItem scripts\legacy\test-*.mjs | ForEach-Object { node $_.FullName }
```

## 注意

- 这些测试依赖本目录的 `prompt-modules-v38.mjs`，不是 `src/` 的 registry 39。
- 不要让 `src/` 重新 import 本目录；运行时只认 registry 39。
- 真正升级角色数据用：
  `node scripts/upgrade-prompt-modules.mjs --dir <角色目录> --apply`
  （内部会调 `prompt-migrations-v6-v38.mjs` 再走 30→39）。
