/**
 * @file lib/services/bili-runner.js
 * @role 调 B站 CLI（tools/bili.mjs）的薄封装
 * @exports createBiliRunner
 */
import { execFile } from 'node:child_process';

export function createBiliRunner({ findNodeExe, biliMjs, biliToolsDir }) {
  for (const [name, value] of Object.entries({ findNodeExe, biliMjs, biliToolsDir })) {
    if (!value) throw new Error(`createBiliRunner: 缺少依赖 ${name}`);
  }

  function runBili(args, timeoutMs = 120_000) {
    return new Promise((resolve) => {
      execFile(findNodeExe(), [biliMjs, ...args], {
        cwd: biliToolsDir,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      }, (error, stdout, stderr) => resolve({
        ok: !error,
        code: error?.code ?? 0,
        out: String(stdout ?? '').slice(-20_000),
        err: String(stderr ?? '').slice(-4000),
      }));
    });
  }

  return { runBili };
}
