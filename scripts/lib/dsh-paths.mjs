/**
 * scripts/lib/dsh-paths.mjs —— `src/dsh-paths.js` 的再导出（安装器/脚本侧入口）。
 *
 * 为什么不是一份独立实现：依赖方向是 scripts/ → src/（仓库现状），src/ 不 import
 * scripts/；因此唯一实现放 `src/dsh-paths.js`（`src/node-path.js` 与
 * `dist/installer/install.mjs` 直接 import 它，发布包里 src/ 本来就是安装器的硬依赖）。
 * 这里只把同一组函数交给 `scripts/setup-dsh.mjs`、`scripts/test-p79-dsh-paths.mjs`
 * 这类脚本入口用，避免两份解析逻辑慢慢走偏。
 */
export {
  DSH_LAYOUT,
  MIN_VERIFIED_DSH_VERSION,
  ancestorsOf,
  commonDshDirs,
  compareVersions,
  defaultExistsFile,
  defaultRegQuery,
  findInstallRoot,
  isVersionBelow,
  layoutUnder,
  parseRegistryDshRoots,
  parseVersion,
  readDshVersion,
  resolveDshHome,
  resolveDshPaths,
  searchRegistryDshRoots,
  walkUpForNode,
} from '../../src/dsh-paths.js';