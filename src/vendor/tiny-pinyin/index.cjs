'use strict';

/**
 * vendored tiny-pinyin@1.3.2（MIT，见同目录 LICENSE）。
 * 原包 dist/index.js 会额外加载 patchers/56l（只服务 ICU 56 的老 Safari/Node 4）；
 * 本项目 Node >= 22 自带完整 ICU，不需要 patcher，所以这里只转出 core。
 */
module.exports = require('./core.cjs');
