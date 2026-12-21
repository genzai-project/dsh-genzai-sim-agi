# Live2D 渲染 vendor（P66-S3）

这些文件**不是 npm 依赖**，不参与 node_modules/构建链，只作为插件静态资源随 `pet-app` 分发。
`character.html` 在运行时按顺序加载：

```
vendor/pixi.min.js → pet-core://core/live2dcubismcore.min.js → vendor/cubism4.min.js → vendor/cubism4-color-compat.js
```

| 文件 | 来源 | 版本 | 体积 | SHA-256 | 许可 |
| --- | --- | --- | --- | --- | --- |
| `pixi.min.js` | npm `pixi.js@7` 的 `dist/`（经 `_work/P66/ref/gawuwuwu-dsh-live2d/electron/assets/vendor/` 取） | 7.4.3 | 456,150 B | `712a3e19…6d30a24c6` | MIT |
| `cubism4.min.js` | npm `pixi-live2d-display@0.4` 的 `dist/`（同上） | 0.4.0 | 119,922 B | `af1267e6…c4409e21b` | MIT |
| `cubism4-color-compat.js` | `gawuwuwu/dsh-live2d`（MIT）的 Cubism 4.2 MultiplyColor / ScreenColor 兼容层 | 1 | 8,451 B | `e09d02f2…c034b8b3` | MIT |
| `live2dcubismcore.min.js` | **不入库**：运行时从 Live2D 官方直链 `https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js` 取到 `<数据目录>/pet/core/`，经 `pet-core://` 协议加载 | Core 5.1.0 | 207,155 B | `25ae938c…3cdc792f` | Live2D 自有许可（保留文件头版权声明） |

完整 SHA-256：

```
712a3e1943b062a907d86c5bb56b67c7b32a3f03b3654768b00b7016d30a24c6  pixi.min.js
af1267e6d52759b245766c578d905bfa025b532d5c3cc727c370957c4409e21b  cubism4.min.js
e09d02f2f62d53300405be48a85f3e0f9213857ffa60460246ee959ec034b8b3  cubism4-color-compat.js
25ae938cb4fe282ce189b357bcc97e603d1e1f7ec78bf04150d401c23cdc792f  live2dcubismcore.min.js
```

## 许可说明

- `live2dcubismcore.min.js` 文件头自带 Live2D 版权块，必须原样保留；分发包另附 Cubism SDK Release License。
- `pixi.js` 与 `pixi-live2d-display` 为 MIT，保留各自 dist 内的许可头。
- 模型/贴图**不在 vendor**：P72 起旧内置 whale-maid（YunYueSama，大肥鱼项目署名许可 1.0，**非 MIT/Apache**）已归档，不在活跃运行/公开包；当前 `pet-app/assets/` 仅有项目内托盘图标/占位回退素材，权利待主人确认（P77 D-06），不列 Apache-2.0 授权、不随公开 zip。来源/署名/归档说明见 [`../assets/THIRD-PARTY.md`](../assets/THIRD-PARTY.md) 与仓库 `docs/ACKNOWLEDGEMENTS.md`；根 `assets/` 下没有也无需名为 `THIRD-PARTY.md` 的文件。
- vendor 里没有 gawuwuwu 项目的模型/贴图；只取 MIT 的 UMD 运行库与兼容层。

## 为什么内置而不装 npm 包

`pixi-live2d-display` 需要固定版本的 PIXI；项目当前零依赖/无前端构建链。三个 UMD 文件只被
Electron 角色窗的 `<script>` 读取，与宿主 Node 进程无关，内置最安全（同 gawuwuwu 项目的结论）。
