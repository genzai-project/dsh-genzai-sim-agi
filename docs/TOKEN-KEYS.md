# 分系统 key（P12-R4）

> 一句话：给 **主循环 / QQ / B站 / 工作 / 画画** 各配一把 DeepSeek key，让它们**用自己的 key 发请求**；
> 密钥只写不读，界面永远只显示「已配置 / 未配置」。同一个账号下的多把 key **共用同一个余额**。
>
> 状态（2026-11-21 路由热修，**已重启验证**；当时是四把 key 四个 `genzai-*`，P38 起画画也走独立路由）：
> 四把 key 已填入 DSH 凭据；路由块已改成「覆盖现有
> `llm-pi-ai` 的 `config.providers`（保留 zai + 五个 genzai）」并写入本机 `desktop` profile
> （备份 `cordis.patch.yml.bak-genzai-routes-20261121T085558`）。重启后 `llm/listProviders` 与
> `session/modelCatalog` 都有 `genzai-*`（当前 5 个：main/qq/bili/work/paint）。
> 裸 `- id: llm-pi-ai-genzai` 会被静默忽略、`insert` 第二个同名实例也不会注册，见
> 路由 provider 合并热修 case。
>
> 额度/峰谷本身不在这里：见 [`CAPABILITY-MAP.md`](CAPABILITY-MAP.md) 的「额度」域，判定真源是
> `src/pricing-window.js`（峰谷）与 `src/token-budget.js`（额度/日快照）。

---

## 1. 它解决什么

- 之前所有子系统共用 DSH 的一把默认 key：想单独作废某把、或者在 DeepSeek 后台按 key 看用量，做不到。
- 现在每个系统可以填自己的 key；打开「调用也走这把 key」后，这个系统的新会话走 `genzai-<系统>/<模型>` 路由。

**不解决什么**：账号级的余额/钱包不会因此分开。要真正各花各的钱包，需要用不同 DeepSeek 账号的 key。

**本机现状（2026-12-07）**：DSH profile 有 **5 个** `genzai-*` 通道（main/qq/bili/work/paint）；`data/token-keys.json` 里**只配了 4 把**（paint 未配），不影响其它四系统；功能上每个系统都可单独配。

---

## 2. 三个东西放在哪

| 东西 | 位置 | 说明 |
| --- | --- | --- |
| 密钥值 | DSH 凭据存储（`ctx.credentials`） | 引用名 `GENZAI_MAIN_KEY` / `GENZAI_QQ_KEY` / `GENZAI_BILI_KEY` / `GENZAI_WORK_KEY` / `GENZAI_PAINT_KEY`；不写进任何 JSON、不写日志 |
| 路由开关元数据 | `data/token-keys.json` | 只有 `mode`（走路由/默认）、`previousModel`、上次测试摘要、路由写入时间；**没有密钥** |
| DSH provider 路由 | `~/.dsh/profiles/<profile>/cordis.patch.yml` 里的标记块 | 由 `scripts/setup-dsh-routes.mjs` 维护；只写凭据引用名 |

标记块长这样（整块可替换、可移除；覆盖现有 `llm-pi-ai`，但要保留它原有的 provider）：

```yaml
# === genzai subsystem routes BEGIN ===
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      zai: { apiKeyEnv: ZAI_API_KEY }   # 原有 provider 必须一起带上
      genzai-main: { api: anthropic-messages, baseURL: https://api.deepseek.com/anthropic, apiKeyEnv: GENZAI_MAIN_KEY, ... }
      genzai-qq: ...
      genzai-bili: ...
      genzai-work: ...
      genzai-paint: ...
# === genzai subsystem routes END ===
```

---

## 3. 怎么用（顺序很重要）

1. **写入 DSH 路由**：「用量与额度 → 官方余额 → 分系统 key → 写入 DSH 路由」。
   写前会自动备份 `cordis.patch.yml.bak-genzai-routes-<时间戳>`。
2. **完全退出 DSH 再打开**（不是刷新页面）。路由是启动时加载的。
3. **填 key**：在对应系统卡里「密钥 → 设置 → 粘贴 → 保存 key」。保存后可以点「测试」确认官方余额能读到。
4. **打开「调用也走这把 key」**：这个系统之后的新会话/下一次唤醒会走自己的路由。
   模型会写成 `genzai-<系统>/<原模型>`；原来是空（跟随 DSH 默认）就恢复成空。
5. **关掉 / 清除**：取消勾选 → 回到默认模型；「清除」= 先回默认模型，再删凭据。

> 填 key 本身**不需要重启**（凭据按请求解析）；只有「写入 DSH 路由」这一步需要完全重启一次。

---

## 4. 命令行（排障用）

```powershell
$env:PATH = "<DSH 安装目录>\resources\runtime\primary-runtime\dependencies\node\bin;" + $env:PATH
cd <本机路径>

node scripts/setup-dsh-routes.mjs --check     # 只读：已最新 exit 0，需要写 exit 1
node scripts/setup-dsh-routes.mjs --apply     # 写入（先备份）
node scripts/setup-dsh-routes.mjs --revert    # 移除标记块（先备份）
node scripts/setup-dsh-routes.mjs --json ...  # 机器可读输出（插件用的就是它）
```

---

## 5. 失败与回滚

| 现象 | 处理 |
| --- | --- |
| DSH 重启后起不来 / 模型列表异常 | `node scripts/setup-dsh-routes.mjs --revert`，再重启；备份文件也在 profile 目录里 |
| 卡片显示「未配置」，但明明填过 | 点「测试」；若报 `TOKEN_KEY_UNREADABLE`，说明换了 Windows 用户/DPAPI 读不了，重新填一次 |
| 打开「调用也走这把 key」报 `TOKEN_ROUTES_MISSING` | 还没写路由（或写了没重启）；先写路由 + 完全重启 |
| 页面显示「已写入」，但模型仍报 `Select an available model` | 路由块可能是老的裸 `- id: llm-pi-ai-genzai` 或 `insert` 第二个实例（DSH 都不会注册新 provider）；用新版 `--apply` 重写成「覆盖 `llm-pi-ai` 的 providers」，再完全重启。重启后看 `llm/listProviders` 是否有 `genzai-*`（当前 5 个） |
| 报 `TOKEN_KEYS_UNSUPPORTED` | 这个 DSH 版本没有凭据服务；只能用 `model-keys.json` 的 `bySystem.<系统>.key`（只读，不能从界面写） |
| 想彻底不用分系统 key | 每张卡「清除」；或去掉勾选后删 `token-keys.json`；路由块可以留着（不用就不生效） |

---

## 6. 安全红线

- 密钥**只**进 DSH 凭据存储；`token-keys.json`、日志、HTTP 响应、错误文案里都不能出现。
- 路由块只写 `GENZAI_*_KEY` 引用名；`test-setup-dsh-routes` 会断言写出来的文件不含 `sk-` 开头的值。
- `test-token-keys` 断言：状态、保存、测试、路由切换的返回体都不含密钥。
