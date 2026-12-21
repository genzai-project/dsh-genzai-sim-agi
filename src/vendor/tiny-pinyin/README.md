# tiny-pinyin（vendored）

- 来源：https://www.npmjs.com/package/tiny-pinyin
- 版本：1.3.2
- 许可证：MIT（见同目录 `LICENSE`）
- 用途：GENZAI 技巧搜索的“汉字 → 拼音/首字母”兜底（`src/skill-search.js`）。
- 文件：
  - `core.cjs` / `dict.cjs`：原包 `dist/core.js` / `dist/dict.js`，只把 `require('./dict')` 改成 `require('./dict.cjs')`；
  - `index.cjs`：转出 core；原包 `dist/index.js` 里的 `patchers/56l` 只服务 ICU 56 的老 Safari/Node 4，本项目 Node >= 22 不需要；
  - `../tiny-pinyin.js`：ESM 薄包装。

不通过 npm 安装，是为了发布包离线可用、`node_modules` 不参与发布清单；升级时同步版本号、LICENSE 与这里的说明。
