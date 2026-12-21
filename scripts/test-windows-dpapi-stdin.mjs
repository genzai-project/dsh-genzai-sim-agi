// S9 回归：DPAPI 敏感输入走 stdin，不再进进程环境变量/命令行。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { protectString, unprotectString, isDpapiSupported } from '../src/windows-dpapi.js';

const source = fs.readFileSync('src/windows-dpapi.js', 'utf8');
assert.equal(source.includes('DSH_DPAPI_INPUT'), false, '不得再把输入放进环境变量');
assert.match(source, /input:\s*String\(inputBase64\)/, '输入必须通过 execFileSync 的 input（stdin）传入');
assert.match(source, /-EncodedCommand/);
// P22 热修：不能写死 PATH 里的 powershell.exe；DSH 从沙箱/精简 PATH 启动时会 ENOENT。
assert.match(source, /System32.*WindowsPowerShell.*powershell\.exe/s, '必须按 SystemRoot 绝对路径找 powershell.exe');

if (isDpapiSupported()) {
  const secret = `s9-测试-${Date.now()}-🔐`;
  const blob = protectString(secret);
  assert.equal(typeof blob, 'string');
  assert.ok(blob.length > 0);
  assert.equal(unprotectString(blob), secret, 'DPAPI 往返必须一致');

  // 回归：PATH 里没有 System32 时，必须仍能 DPAPI 往返。
  // 这正是 2026-11-22 重启后插件页 500 的根因（spawn powershell.exe ENOENT）。
  const child = spawnSync(process.execPath, ['-e', [
    "import('./src/windows-dpapi.js').then((m) => {",
    "  const s = m.protectString('path-regression');",
    "  if (m.unprotectString(s) !== 'path-regression') process.exit(2);",
    '}).catch((e) => { console.error(e); process.exit(3); });',
  ].join('')], {
    cwd: process.cwd(),
    env: { ...process.env, PATH: path.dirname(process.execPath) },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(child.status, 0,
    `PATH 不含 System32 时 DPAPI 不应失败：status=${child.status} stderr=${String(child.stderr).slice(0, 300)}`);
  console.log('windows-dpapi stdin tests OK（含真实 DPAPI 往返 + 精简 PATH 回归）');
} else {
  console.log('windows-dpapi stdin tests OK（非 Windows，仅静态检查）');
}
