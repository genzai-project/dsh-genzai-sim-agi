# 第三方声明 · wechatauto-replica 1.3.0.3（Apache-2.0）

本目录 `wechat-helper/vendor/wechatauto/` 是第三方库 **wechatauto-replica 1.3.0.3** 的逐字节副本，
**不是本项目写的代码，也没有改动上游任何一行**。项目自己的兼容层全部在 `wechat-helper/helper/`
（尤其 `real_adapter.py`），不修改本目录。

| 项 | 记录（来自 wheel 元数据与固定副本） |
| --- | --- |
| 包名 / 版本 | `wechatauto-replica` / `1.3.0.3`（`wechatauto/__init__.py` 的 `__version__` 也是 `1.3.0.3`） |
| 来源 | PyPI wheel `wechatauto_replica-1.3.0.3-py3-none-any.whl`（上游 README 记其 SHA-256 为 `eade90e043df6313ce0e1e8cf4fe30b933f09f80c9118924f055fdd9e9732e3f`） |
| 上游仓库（METADATA Project-URL） | https://github.com/fanyuantaier/wechatauto-replica （Homepage / Repository；Issues 同仓库） |
| 许可 | Apache License 2.0（METADATA：`License: Apache-2.0`、`License-File: LICENSE`） |
| 许可正文 | 随 wheel 带出的 `wechatauto/dist-info/licenses/LICENSE`（11,357 字节；SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`，标准 Apache-2.0 全文） |
| 上游作者字段 | `Author: wechatauto-replica`（METADATA） |
| 固定来源 | 参考仓库 `_work/refs/whale_girl/vendor/`（其 `README.md` 记录为上游 PyPI 包的逐字节副本，落库 2026-12-08） |
| 本仓库副本 | `wechatauto/`（88 个文件，2,011,754 字节）+ `MANIFEST.sha256`（88 行，SHA-256 `362e5dcb4e3b19b43e5264c452ead0471d3a376fb0c5ce8496c2373f1dfa23b9`）+ `UPSTREAM-README.md`（上游固定说明原文，仅改名为 `.md` 文件名） |
| 修改 | 无（上游源码逐文件与 `MANIFEST.sha256` 对齐；`wechat-helper/tests/test_real_adapter_static.py` 与 `scripts/test-wechat-helper-mock.mjs` 会校验清单） |

## 许可文本说明

- 上游 wheel 的 `dist-info/licenses/LICENSE` 是标准 Apache-2.0 全文，**其附录仍保留模板占位符** `Copyright [yyyy] [name of copyright owner]`，
  `METADATA` 里没有单独填写版权人（`Author: wechatauto-replica` 是包作者字段）。本声明不臆造版权人，只如实登记来源、版本、作者字段与许可。
- Apache-2.0 要求保留许可文本与归属声明；副本保留 `dist-info/licenses/LICENSE`、`dist-info/METADATA`（含 License/Author/Project-URL/Requires-Dist）与本文件。
- 上游依赖（uiautomation、pywin32、pyperclip、Pillow、psutil、colorama、cryptography、imageio-ffmpeg、zstandard、pyautogui、opencv-python、winrt-* 等）
  **不随本仓库分发**；它们各自的许可与版本要求见 `wechatauto/dist-info/METADATA` 的 `Requires-Dist` 与 `wechat-helper/requirements.txt`。

## 我们不使用参考项目的 AGPL 代码

`_work/refs/whale_girl` 是 AGPL-3.0 的参考项目（只读、不进项目）；本项目只固定它 `vendor/` 下这份 Apache-2.0 的
上游库，**没有复制或改写鲸鲸自己的任何代码、提示词或素材**。上游库来自其公开 PyPI 包；兼容层为独立编写。
