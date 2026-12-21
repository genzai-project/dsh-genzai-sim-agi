import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { walkUpForNode } from './dsh-paths.js';

export function isNodeExe(file) {
  return /^node(\.exe)?$/i.test(path.basename(String(file ?? '')));
}

/**
 * 找到真正能跑 .mjs 的 node。
 *
 * DSH Desktop 的 process.execPath 是 Harness.exe，真正的 node 可能只在
 * <install>/resources/runtime/primary-runtime/dependencies/node/bin/node.exe。
 *
 * 2026-12-21 用户反馈：DSH 装在自定义目录（`<盘符>:\Deepseek`）时，
 * `DSH_INSTALL_DIR` 可能指向包目录（`<root>\resources\app.asar\dsh\node_modules\
 * @deepseek-ai\dsh`），直接拼 `<dir>\resources\runtime\...` 找不到。所以这里对
 * `DSH_DIR` / `DSH_INSTALL_DIR` 等显式路径**向上遍历所有祖先**再判断
 * （与 `src/dsh-paths.js` 同一套遍历，避免两份逻辑走偏）。
 *
 * 这里只读显式传入的 env/home/dshHome（不碰 process.env、不查注册表），
 * 保持纯函数语义；自动发现（含注册表）在 `resolveDshPaths`。
 */
export function findNodeExe({
  execPath = process.execPath,
  env = process.env,
  home = env.USERPROFILE || os.homedir(),
  dshHome = env.DSH_HOME || path.join(home, '.dsh'),
  programFiles = 'C:\\Program Files\\nodejs\\node.exe',
} = {}) {
  const exeDir = path.dirname(String(execPath || process.execPath));
  // 显式给出的 DSH 目录优先（绿色版把 DSH_DIR 指到安装根即可），并且要向上找：
  // 用户/宿主给的值经常是包目录而不是安装根。
  const explicitRoots = [env.DSH_DIR, env.DSH_INSTALL_DIR, env.DSH_DESKTOP_DIR, env.DSH_ROOT, env.DSH_APP_PATH]
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  const candidates = [
    env.DSH_NODE,
    ...explicitRoots.map((root) => walkUpForNode(root)),
    // DSH Desktop 安装目录布局（PR #3）；Windows 和类 Unix 各一份，按存在性选。
    path.join(exeDir, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    path.join(exeDir, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node'),
    // 旧的用户缓存布局。
    path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    programFiles,
  ];
  for (const candidate of [...new Set(candidates.filter(Boolean))]) {
    try {
      if (isNodeExe(candidate) && fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return execPath;
}