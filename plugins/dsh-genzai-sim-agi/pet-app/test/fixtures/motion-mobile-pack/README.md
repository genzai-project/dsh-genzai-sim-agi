# motion-mobile-pack（P72-S7 纯测试夹具）

- 来源：P72-S3 `skin-kit.mjs pack` 的**合成演示包**（`_work/P72/s3/pack-demo/`），为手机动作图运行时/构建器/缓存门禁复制进仓库。
- 内容：3 个合成姿势（idle / sit / wave）、3 段循环（1s 合成 WebM）、4 条有向边（1s 合成 WebM）、1 条路线 `greet-wave`、`mobile-manifest.json`（S3 手机清单格式）。
- **不是新 flash 真实素材**：画面是占位几何/色块，只验证代码路径与协议，不代表 S3/S5/S6 的最终角色或成片；真实新 flash 视频包（S6）尚未产出，接入留 S10/S11 联调。
- 文件体积很小（整包约 22KB），仅测试用；`mobile-manifest.json` 里的 `file` 字段保留了 S3 的 `flash/anchors/...` 写法（实际文件在 `anchors/...`），构建器兼容两种定位方式。
