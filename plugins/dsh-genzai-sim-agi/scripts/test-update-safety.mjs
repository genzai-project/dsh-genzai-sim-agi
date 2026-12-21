// H-4 回归：组件 id 字符集白名单 + Expand-Archive 参数编码（配置值永不进 shell）。
//
// 为什么要门禁：id 会拼进 staging/下载/备份目录名，归档解压又传路径给 PowerShell；
// Windows 文件名允许 `'` 和 `;`，直接拼 `-Command` 就能逃逸成任意命令。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isValidComponentId, isValidVersionSegment, buildExpandArchiveArgs, expandArchiveZip } from '../lib/updates.js';

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};
const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;

// 1) id 白名单
for (const id of ['dsh-genzai-sim-agi', 'surfpet', 'a_b.c-1', 'x'.repeat(60)]) {
  ok(isValidComponentId(id), `合法 id：${id.length > 20 ? 'x*60' : id}`);
}
for (const id of ["foo'; Start-Process calc; '#", '..\\x', 'a/b', '', 'x'.repeat(61), '组件', '   ']) {
  ok(!isValidComponentId(id), `拒绝 id：${JSON.stringify(id).slice(0, 44)}`);
}
ok(!isValidComponentId(undefined), '拒绝 undefined');

// 1b) NF-6：远端 version.json 的 version 也会拼进文件名 —— 同样封字符集。
for (const version of ['1.0.0', 'v1.0.0', '1.0.0-dev.2', '2026.11.12', 'a_b.c-1', 'x'.repeat(60)]) {
  ok(isValidVersionSegment(version), `合法 version：${version.length > 20 ? 'x*60' : version}`);
}
for (const version of ['../x', '..\\x', 'a/b', '..', '.', '', 'x'.repeat(61), 'a b', '组件']) {
  ok(!isValidVersionSegment(version), `拒绝 version：${JSON.stringify(version).slice(0, 44)}`);
}
// 首尾空白会被 trim（下载文件名用 trim 后的值），允许。
ok(isValidVersionSegment(' 1.0.0 '), 'version 首尾空白 trim 后可接受');
ok(!isValidVersionSegment(undefined), '拒绝 version undefined');

// 2) 参数编码：不得出现 -Command；解码后的路径必须单引号翻倍
const evilZip = path.join('C:\\tmp', "it's;a test.zip");
const evilDest = path.join('C:\\out', "o'; Start-Process calc; '#");
const args = buildExpandArchiveArgs(evilZip, evilDest);
ok(args[0] === '-NoProfile' && args.includes('-NonInteractive'), '带 -NoProfile / -NonInteractive');
ok(!args.includes('-Command'), '不得使用 -Command 拼接');
const encodedIdx = args.indexOf('-EncodedCommand');
ok(encodedIdx > 0 && typeof args[encodedIdx + 1] === 'string' && args[encodedIdx + 1].length > 0, '必须用 -EncodedCommand');
const script = Buffer.from(args[encodedIdx + 1], 'base64').toString('utf16le');
ok(script.includes("''"), '单引号必须翻倍');
ok(script.includes(quote(evilZip)), 'zip 路径经过正确转义');
ok(script.includes(quote(evilDest)), '目标路径经过正确转义');
ok(script.startsWith('Expand-Archive -LiteralPath '), '脚本仍是 Expand-Archive');

// 3) 真解压（仅 Windows）：zip/目标路径带 `'` 和 `;` 也能成功
if (process.platform !== 'win32') {
  console.log('（非 Windows，跳过 Expand-Archive 真解压）');
} else {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-update-safety-'));
  try {
    const srcDir = path.join(base, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'payload.txt'), 'ok\n', 'utf8');
    const zipPath = path.join(base, "pkg it's;1.zip");
    const dest = path.join(base, "out o'; Start-Process calc; '#'");
    // 造包也用 -EncodedCommand：测试脚本本身不能成为注入样例。
    const compressScript = [
      `Compress-Archive -LiteralPath ${quote(path.join(srcDir, 'payload.txt'))}`,
      `-DestinationPath ${quote(zipPath)} -Force`,
    ].join(' ');
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(compressScript, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
    await expandArchiveZip(zipPath, dest);
    ok(fs.existsSync(path.join(dest, 'payload.txt')), "带 ' 和 ; 的 zip/目标路径能解压");
    ok(fs.readFileSync(path.join(dest, 'payload.txt'), 'utf8') === 'ok\n', '解压内容正确');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? '\n✅ 更新安全回归通过' : `\n❌ ${failures} 项失败`);
process.exit(failures ? 1 : 0);
