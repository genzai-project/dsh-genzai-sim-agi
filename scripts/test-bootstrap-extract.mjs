// M-13 回归（仅 Windows）：bootstrap 解压必须用唯一 staging、逐子项移动。
//
// 旧实现解压到 %TEMP% 后按名字找 surfcore-main：TEMP 里有旧残留时会选错；
// 目标目录已存在时 Move-Item 会装成 surfcore-main\surfcore-main 嵌套。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

if (process.platform !== 'win32') {
  console.log('（非 Windows，跳过 bootstrap 解压测试）');
  process.exit(0);
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bootstrap-'));
const work = path.join(base, 'temp');
fs.mkdirSync(work, { recursive: true });
try {
  const payloadRoot = path.join(base, 'payload', 'surfcore-main');
  fs.mkdirSync(path.join(payloadRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(payloadRoot, 'package.json'), '{"name":"surfcore"}\n', 'utf8');
  fs.writeFileSync(path.join(payloadRoot, 'src', 'a.txt'), 'ok\n', 'utf8');
  const zip = path.join(base, 'src.zip');
  const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(
    `Compress-Archive -LiteralPath ${quote(payloadRoot)} -DestinationPath ${quote(zip)} -Force`,
    'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

  // 旧残留：%TEMP%\surfcore-main 里放一个标记文件；新实现不应把它带进目标。
  fs.mkdirSync(path.join(work, 'surfcore-main'), { recursive: true });
  fs.writeFileSync(path.join(work, 'surfcore-main', 'STALE.txt'), 'stale', 'utf8');

  const dest = path.join(base, 'dest');
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'old.txt'), 'old', 'utf8');

  // 真实用法是 `irm … | iex`（脚本文本在内存里，不受 5.1 的 -File ANSI 解码影响）。
  // 这里用同样的方式执行：按 UTF-8 读源码 → 构建 scriptblock → 传参。
  const psQuote = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const invoke = [
    `$code = [System.IO.File]::ReadAllText(${psQuote(path.resolve('scripts/bootstrap.ps1'))}, [System.Text.Encoding]::UTF8)`,
    '$sb = [scriptblock]::Create($code)',
    `& $sb -ExtractZip ${psQuote(zip)} -ExtractDest ${psQuote(dest)}`,
  ].join('\n');
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(invoke, 'utf16le').toString('base64')], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000,
    env: { ...process.env, TEMP: work, TMP: work },
  });

  assert.equal(fs.existsSync(path.join(dest, 'package.json')), true, 'package.json 必须在目标根目录');
  assert.equal(fs.existsSync(path.join(dest, 'src', 'a.txt')), true, '子目录内容必须到位');
  assert.equal(fs.existsSync(path.join(dest, 'surfcore-main')), false, '不得嵌套一层 surfcore-main');
  assert.equal(fs.existsSync(path.join(dest, 'STALE.txt')), false, '不得把 TEMP 旧残留带进来');
  assert.equal(fs.readFileSync(path.join(dest, 'old.txt'), 'utf8'), 'old', '目标目录既有文件应保留');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

console.log('bootstrap extract tests OK');
