# release/ —— 发布校验清单

`install-manifest.json` 不是「字典」，也不是 Git 的配置；它是**发布包的文件指纹**，
用于更新流程判断「新包里有哪些文件、该覆盖哪些、哈希是否对得上」：

```json
{
  "schemaVersion": 1,
  "version": "1.0.0",
  "source": "git:HEAD",
  "files": { "src/bridge.js": "<sha256>", "...": "..." }
}
```

更新流程用它判断「新包里有哪些文件、该覆盖哪些、哈希是否对得上」。
`.installed-manifest.json` 是安装到本机后的同一份清单，用来做覆盖前对比。

## 生成

正式发布（有 git）：

```powershell
node scripts/release-manifest.mjs                 # 从 HEAD 生成
node scripts/release-manifest.mjs --verify-ref HEAD
```

本机没有 git 时的兜底：

```powershell
node scripts/legacy/release-manifest-workspace.mjs       # 按工作区生成，source=workspace
```

> 兜底清单不能替代发布门禁：Windows 工作区可能是 CRLF，而 GitHub 归档是 LF，
> 哈希会对不上。正式发版必须在有 git 的环境重生成并跑 `--verify-ref`。

## 不要手改

- 不要手工编辑 `files` 里的哈希；
- 不要把 `state/`、`config.json`、`roles/`、`assets/`、`examples/`、`dist/` 加进清单；
- 改完项目后重新生成，不要拿旧清单发新包。
