// scripts/lib/dsh-home.mjs — DSH 数据根（DSH_HOME）的解析口径，给开发脚本/工具用。
//
// 为什么需要（P50-R2 是 R3「数据根搬 D 盘」的前置）：2026-12-04 事故后 DSH 的数据根要从
// `~/.dsh` 搬到 `<本机路径>`，由用户环境变量 `DSH_HOME` 指定。仓库里有 6 个开发脚本
// 各自写 `os.homedir()/.dsh`；搬根后它们会去读一个已经改名的旧目录——**不会报错**，
// 只会安静地当成「没有会话 / 没有工具面」，人还以为是 DSH 没起来。
//
// 这里只留**一条**规则，并且与运行时同源（`src/data-home.js` 的 `dshHome()`，那是
// 「数据位置唯一解析入口」，不许在别处再拼 `.dsh`）：
//   1. `DSH_HOME` 非空 → 用它（去掉首尾空白，规范成绝对路径）；
//   2. 否则 `<用户主目录>/.dsh`（USERPROFILE → HOME → `os.homedir()`，与 data-home.js 一致）。
//
// 用法：
//   import { resolveDshHome } from './lib/dsh-home.mjs';
//   const sessionsRoot = path.join(resolveDshHome(), 'sessions');
// 测试：`scripts/test-dsh-home-paths.mjs`（DSH_HOME 赢 / 缺省回落 / 8 处 preset / 子进程真跑）。
import path from 'node:path';
import { dshHome as canonicalDshHome, userHome as canonicalUserHome } from '../../src/data-home.js';

/** 决定数据根的环境变量名（搬根脚本、备份脚本、文档都引用这一个常量）。 */
export const DSH_HOME_ENV = 'DSH_HOME';

/** 用户主目录：USERPROFILE → HOME → os.homedir()（与 src/data-home.js 完全一致）。 */
export function resolveUserHome(env = process.env) {
  return canonicalUserHome(env);
}

/**
 * DSH 数据根：DSH_HOME 优先，否则 `<用户主目录>/.dsh`。
 * @param {NodeJS.ProcessEnv|Record<string,string|undefined>} [env]
 * @returns {string} 绝对路径（不保证存在）
 */
export function resolveDshHome(env = process.env) {
  return path.resolve(canonicalDshHome(env));
}
