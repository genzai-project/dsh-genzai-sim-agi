#!/usr/bin/env node
// @domain config-security,voice-pet
/**
 * @file scripts/test-p79-electron-runtime.mjs
 * @role P79-S4（D6-BE-01）Electron 运行时下载校验门禁（全程离线：本地 fixture zip + 假 fetch）。
 *   覆盖：SHA-256 钉死常量；正确哈希 → 校验通过才建 dest/解压；错误哈希 → ELECTRON_HASH_MISMATCH、
 *   不解压、不落地、不留 tmp；未钉死版本拒绝解压；-EncodedCommand 是 UTF-16LE base64；
 *   含 `'` 的路径按 PowerShell 字面量翻倍转义（不截断/不注入），且真实解压仍成功。
 * 用法：node scripts/test-p79-electron-runtime.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ELECTRON_SHA256, ELECTRON_VERSION, ELECTRON_ZIP_NAME,
  electronExpectedSha256, psLiteral, buildExpandArchiveScript, buildEncodedCommand,
  expandArchiveArgs, sha256File, installElectronRuntime,
} from '../plugins/dsh-genzai-sim-agi/lib/electron-runtime.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p79-electron-'));
let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };

function psLiteralValue(quoted) {
  ok(quoted.startsWith("'") && quoted.endsWith("'"), 'PowerShell 字面量应以单引号包围', quoted);
  return quoted.slice(1, -1).replace(/''/g, "'");
}

/** 用本机 PowerShell 造一个只含 electron.exe 的 fixture zip（离线，不下载 Electron）。 */
function makeFixtureZip(name) {
  const dir = path.join(TMP, `fixture-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, 'electron.exe'); // zip 条目名必须是 electron.exe
  fs.writeFileSync(src, Buffer.from('MZ-fake-electron-fixture\n'));
  const zip = path.join(TMP, `${name}.zip`);
  const script = `Compress-Archive -LiteralPath ${psLiteral(src)} -DestinationPath ${psLiteral(zip)} -Force`;
  const r = spawnSync('powershell', ['-NoProfile', '-EncodedCommand', buildEncodedCommand(script)], { encoding: 'utf8' });
  ok(r.status === 0 && fs.existsSync(zip), 'fixture zip 生成失败', String(r.stderr || ''));
  return zip;
}

function fakeFetch(zipFile) {
  const impl = async (url) => {
    impl.calls += 1;
    impl.url = url;
    return new Response(fs.readFileSync(zipFile));
  };
  impl.calls = 0;
  impl.url = '';
  return impl;
}

function runtimeEntries(stateDir) {
  try { return fs.readdirSync(path.join(stateDir, 'runtime')); } catch { return []; }
}

async function main() {
  // ── 1) 钉死常量与来源自检 ──────────────────────────────────────────────
  ok(/^[0-9a-f]{64}$/.test(ELECTRON_SHA256), 'ELECTRON_SHA256 应是 64 位小写 hex');
  ok(ELECTRON_VERSION === '45.0.0' && ELECTRON_ZIP_NAME === 'electron-v45.0.0-win32-x64.zip', '版本/文件名应钉死 45.0.0');
  ok(ELECTRON_SHA256 === 'ae53887a23bb640369c93dbd38c408a2af5c0deb86f2fa76c6c244cb444b7f47', '哈希应与官方 SHASUMS256 一致');
  eq(electronExpectedSha256('45.0.0'), ELECTRON_SHA256, '已知版本应返回钉死哈希');
  eq(electronExpectedSha256('99.0.0'), '', '未知版本不应编造哈希');

  // ── 2) 纯函数：LiteralPath 转义 / EncodedCommand 编码 ─────────────────
  eq(psLiteral("a'b"), "'a''b'", '单引号应翻倍');
  eq(psLiteral("C:\\tmp\\x' ; echo pwned ; '"), "'C:\\tmp\\x'' ; echo pwned ; '''", '注入样例应整体转义成字面量');

  const evilZip = path.join(TMP, "genzai-' ; Write-Output pwned ; '.zip");
  const evilDest = path.join(TMP, "genzai-dest-' ; Set-Content -LiteralPath 'pwned.txt' -Value PWNED ; '");
  const script = buildExpandArchiveScript(evilZip, evilDest);
  const shape = script.match(/-LiteralPath ('(?:[^']|'')*') -DestinationPath ('(?:[^']|'')*') -Force/);
  ok(Boolean(shape), '脚本应保持 -LiteralPath / -DestinationPath / -Force 结构', script);
  eq(psLiteralValue(shape[1]), evilZip, '脚本里的 zip 路径应能还原（转义后可逆）');
  eq(psLiteralValue(shape[2]), evilDest, '脚本里的 dest 路径应能还原（转义后可逆）');
  ok(!script.includes(`-LiteralPath '${evilZip}'`), '脚本不应原文拼接含单引号的 zip 路径');
  ok(!script.includes(`-DestinationPath '${evilDest}' -Force`), '脚本不应原文拼接含单引号的 dest 路径');

  const encoded = buildEncodedCommand(script);
  ok(/^[A-Za-z0-9+/]+={0,2}$/.test(encoded), 'EncodedCommand 应是 base64');
  ok(Buffer.from(encoded, 'base64').toString('utf16le') === script, 'EncodedCommand 应能按 UTF-16LE 还原');
  ok(!encoded.includes(evilZip) && !encoded.includes('pwned.txt'), 'base64 里不应出现原始注入串');
  const args = expandArchiveArgs(evilZip, evilDest);
  eq(args[0], '-NoProfile', 'powershell 参数 1');
  eq(args[1], '-EncodedCommand', 'powershell 参数 2：脚本只能走 EncodedCommand');
  eq(args[2], encoded, 'powershell 参数 3');
  ok(!args.join(' ').includes('-Command '), '不应再走 -Command 拼字符串');

  // ── 3) 正确哈希：校验通过、解压、electron.exe 存在、tmp 清理 ──────────
  const zipOk = makeFixtureZip('ok');
  const goodSha = await sha256File(zipOk);
  const stateOk = path.join(TMP, 'state-ok');
  const progress = [];
  const fetchOk = fakeFetch(zipOk);
  const result = await installElectronRuntime({
    stateDir: stateOk,
    version: ELECTRON_VERSION,
    expectedSha256: goodSha,
    fetchImpl: fetchOk,
    onProgress: (pct, phase) => progress.push([pct, phase]),
  });
  ok(result.ok === true && !result.already, '正确哈希应安装成功');
  ok(fs.existsSync(path.join(stateOk, 'runtime', `electron-v${ELECTRON_VERSION}`, 'electron.exe')), '解压后应有 electron.exe');
  eq(result.sha256, goodSha, '结果应带校验值');
  ok(progress.some(([pct, phase]) => pct >= 95 && /解压/.test(phase)), '进度应到解压阶段');
  ok(runtimeEntries(stateOk).every((n) => !n.startsWith('tmp-')), '成功后不应残留 tmp-*', runtimeEntries(stateOk).join(','));
  eq(runtimeEntries(stateOk).filter((n) => n.startsWith('electron-v')), [`electron-v${ELECTRON_VERSION}`], 'runtime 下只应有安装目录');

  // 已存在时直接复用，不再下载
  const fetchAgain = fakeFetch(zipOk);
  const again = await installElectronRuntime({ stateDir: stateOk, version: ELECTRON_VERSION, fetchImpl: fetchAgain });
  ok(again.already === true && fetchAgain.calls === 0, '已安装时不应再下载');

  // ── 4) 错误哈希：拒绝解压、不落地、tmp 清理 ───────────────────────────
  const stateBad = path.join(TMP, 'state-bad');
  const badSha = 'a'.repeat(64);
  const fetchBad = fakeFetch(zipOk);
  let badError = null;
  try {
    await installElectronRuntime({ stateDir: stateBad, version: ELECTRON_VERSION, expectedSha256: badSha, fetchImpl: fetchBad });
  } catch (error) { badError = error; }
  ok(badError && badError.code === 'ELECTRON_HASH_MISMATCH', '错误哈希应抛 ELECTRON_HASH_MISMATCH', String(badError?.code));
  ok(String(badError.message).includes('ELECTRON_HASH_MISMATCH'), '错误文案应带错误码');
  ok(badError.expected === badSha && badError.actual === goodSha, '错误应带期望/实际哈希');
  ok(fetchBad.calls === 1, '哈希不匹配不应换源重试（安全结论不降级）');
  ok(!fs.existsSync(path.join(stateBad, 'runtime', `electron-v${ELECTRON_VERSION}`)), '错误哈希不应创建 dest');
  ok(runtimeEntries(stateBad).every((n) => !n.startsWith('tmp-')), '错误哈希不应残留 tmp-*', runtimeEntries(stateBad).join(','));
  ok(!fs.existsSync(path.join(stateBad, 'runtime', `electron-v${ELECTRON_VERSION}`, 'electron.exe')), '错误哈希不应落地 electron.exe');

  // ── 5) 未钉死版本：直接拒绝，连下载都不做 ─────────────────────────────
  const stateUnknown = path.join(TMP, 'state-unknown');
  const fetchUnknown = fakeFetch(zipOk);
  let unknownError = null;
  try {
    await installElectronRuntime({ stateDir: stateUnknown, version: '99.0.0', fetchImpl: fetchUnknown });
  } catch (error) { unknownError = error; }
  ok(unknownError && unknownError.code === 'ELECTRON_HASH_UNPINNED', '未钉死版本应拒绝解压', String(unknownError?.code));
  ok(fetchUnknown.calls === 0, '未钉死版本不应先下载');
  ok(!fs.existsSync(stateUnknown), '未钉死版本不应创建目录');

  // ── 6) 真实解压：含 `'` 的路径不产生注入，解压仍成功 ─────────────────
  // 若 EncodedCommand 里的路径没有翻倍转义，下面这段会被当成命令执行。
  const quoteState = path.join(TMP, "genzai-p79-' ; Set-Content -LiteralPath 'pwned-p79.txt' -Value PWNED ; '");
  const canary = path.join(TMP, 'pwned-p79.txt');
  const zipQuote = makeFixtureZip('quote');
  const quoteSha = await sha256File(zipQuote);
  const fetchQuote = fakeFetch(zipQuote);
  const oldCwd = process.cwd();
  let quoteResult;
  try {
    process.chdir(TMP); // 注入若生效，相对路径 canary 会落在 TMP
    quoteResult = await installElectronRuntime({
      stateDir: quoteState, version: ELECTRON_VERSION, expectedSha256: quoteSha, fetchImpl: fetchQuote,
    });
  } finally {
    process.chdir(oldCwd);
  }
  ok(quoteResult.ok === true, '含单引号路径应解压成功');
  ok(!fs.existsSync(canary), '含单引号的路径不应注入出 canary 文件');
  ok(fs.existsSync(path.join(quoteState, 'runtime', `electron-v${ELECTRON_VERSION}`, 'electron.exe')), '含单引号路径应落到正确 dest');

  console.log(`\n✓ test-p79-electron-runtime 通过（${checks} 项断言）`);
}

try {
  await main();
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
