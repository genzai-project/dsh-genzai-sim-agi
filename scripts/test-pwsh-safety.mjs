#!/usr/bin/env node
// scripts/test-pwsh-safety.mjs — PowerShell / 批处理脚本的「删除与提权」静态门禁。
//
// 为什么需要（2026-12-04 00:03 事故）：一条测速脚本把**只读自动变量** $home 当自己的变量
// （`$home = Join-Path $base 'p49-watchhd-<guid>'` 赋不进，$home 仍是 %USERPROFILE%），
// 紧接着 `Remove-Item -Recurse -Force $home` 删掉了整个用户目录。语法完全正确、也没有测试
// 会跑它 —— 唯一能提前拦住的是「静态扫描 + 白名单形状」。这是 AGENTS §1.1 的可执行版本。
//
// 规则（HTML 无关，纯文本；只看 *.ps1/*.psm1/*.bat/*.cmd，跳过 node_modules/.git）：
//   R1 只读自动变量赋值：`$home/$profile/$pwd/$input/$host/$error/$matches/$args = …`
//      （大小写不敏感；$profiles / $ErrorActionPreference 这类"只是开头相同"的不算。）
//   R2 递归删除：Remove-Item（含别名 rm/ri/del/erase）与 rd /s、rmdir /s、del /s 带递归时：
//      ① 必须 `-LiteralPath`（R3 单独管缺失）；② 目标变量必须在附近 15 行内断言过
//      `-notlike …genzai-*`（且断言里出现 temp 根）；③ 删除前一行内要打印「将删除：$目标」。
//      唯一例外是「显式护栏」：附近 15 行内断言过绝对路径（IsPathRooted）、不是盘符根
//      （GetPathRoot），并打印了「将删除：$目标」——这种会被单独列出来让人复核，不静默。
//   R3 递归强删没有 -LiteralPath：`Remove-Item … -Recurse … $变量` 一律违规
//      （-Path 会做通配符展开；$home 事故正是这条）。
//   R4 破坏性命令：`format X:` / `/` 开关、`takeown`、`icacls … /grant`。
//
// 豁免：同一行或上一行写 `# pwsh-safety-allow: <理由>`（bat 用 `rem pwsh-safety-allow:`）；
//       理由为空不算豁免。豁免会在报告里**单独列出**，不允许静默通过。
//
// 用法：
//   node scripts/test-pwsh-safety.mjs                # 扫仓库（门禁用；带夹具自测）
//   node scripts/test-pwsh-safety.mjs --scan <目录>   # 扫指定目录（例如 _work）
//   node scripts/test-pwsh-safety.mjs --json         # 机器可读
//   环境变量 PWSH_SAFETY_SKIP_SELFTEST=1              # 跳过夹具自测（自测里的子进程用）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(SELF), '..');
const EXTENSIONS = new Set(['.ps1', '.psm1', '.bat', '.cmd']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.pnpm', 'dist-bundle']);
/** 15 行内算「附近」：与任务书/AGENTS §1.1 的「附近 15 行有断言」一致。 */
const GUARD_WINDOW = 15;

const AUTO_VARS = 'home|profile|pwd|input|host|error|matches|args';
const RULES = {
  R1: 'R1 自动变量赋值',
  R2: 'R2 递归删除目标不合规',
  R3: 'R3 递归强删没有 -LiteralPath',
  R4: 'R4 破坏性命令',
};
const FIXES = {
  R1: '改用 $testRoot/$tmpDir/$workDir 之类自己的变量名（$HOME/$PROFILE/$PWD 是只读自动变量，赋值会静默失败）',
  R2: '递归删除只许删「从 $env:TEMP/GetTempPath() 派生的 genzai-* 临时目录」：附近 15 行写 `if ($var -notlike …genzai-*) { throw }`，删前 `Write-Host "将删除：$var"`；确需删别的目录，就加 IsPathRooted + GetPathRoot 断言并同样打印',
  R3: '改成 `Remove-Item -LiteralPath $var -Recurse -Force`，且 $var 必须是 genzai-* 临时目录（-Path 会展开通配符，$home 事故就是这条）',
  R4: '不要在仓库脚本里格式化磁盘/夺取所有权/给所有人授权；确需如此，写 `# pwsh-safety-allow: <理由>` 让人复核',
};

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 整行注释（# / :: / rem）：注释里的示例不算违规，也不能当护栏用。 */
function isCommentLine(line) {
  const text = line.trim();
  return text.startsWith('#') || text.startsWith('::') || /^rem\b/i.test(text);
}

function cleanToken(token) {
  return String(token ?? '').replace(/[}),;]+$/, '');
}

/** 找「命令后面那个删除目标」：优先 -LiteralPath，其次位置参数（跳过开关与开关的值）。 */
const VALUE_SWITCHES = new Set([
  '-path', '-literalpath', '-filter', '-include', '-exclude', '-credential', '-stream', '-attributes',
  '-erroraction', '-warningaction', '-informationaction', '-outvariable', '-errorvariable',
  '-pipelinevariable', '-outbuffer', '-confirm',
]);
function extractTarget(rest, cmdStyle) {
  const tokens = rest.match(/"(?:[^"]*)"|'(?:[^']*)'|[^\s]+/g) ?? [];
  if (tokens.length === 0) return null;
  tokens.shift(); // 命令名自己
  if (!cmdStyle) {
    for (let i = 0; i < tokens.length; i += 1) {
      if (/^-literalpath$/i.test(tokens[i]) && tokens[i + 1]) {
        return { token: cleanToken(tokens[i + 1]), hasLiteralPath: true };
      }
    }
    // 显式 -Path 也算「找到目标」（但不算合规：R3 要求 -LiteralPath）。
    for (let i = 0; i < tokens.length; i += 1) {
      if (/^-path$/i.test(tokens[i]) && tokens[i + 1] && !tokens[i + 1].startsWith('-')) {
        return { token: cleanToken(tokens[i + 1]), hasLiteralPath: false };
      }
    }
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (cmdStyle) {
      if (token.startsWith('/')) continue;
      return { token: cleanToken(token), hasLiteralPath: false };
    }
    if (token.startsWith('-')) {
      // 开关自己的值要一起跳过，否则 `-ErrorAction SilentlyContinue` 会被当成删除目标。
      if (VALUE_SWITCHES.has(token.toLowerCase())) i += 1;
      continue;
    }
    return { token: cleanToken(token), hasLiteralPath: false };
  }
  return null;
}

/** 附近 15 行的护栏证据（只看非注释行）。 */
function findGuard(lines, index, varName) {
  const from = Math.max(0, index - GUARD_WINDOW);
  const window = [];
  for (let i = from; i < index; i += 1) if (!isCommentLine(lines[i])) window.push(lines[i]);
  const has = (predicate) => window.some(predicate);
  return {
    printed: has((line) => line.includes(varName) && line.includes('将删除')),
    rooted: has((line) => line.includes(varName) && /IsPathRooted/i.test(line)),
    notRoot: has((line) => line.includes(varName) && /GetPathRoot/i.test(line)),
    temp: has((line) => line.includes(varName) && /genzai-/i.test(line) && /temp/i.test(line) && /-(?:not)?like/i.test(line)),
  };
}

function exemptionFor(lines, index) {
  for (const offset of [0, 1]) {
    const line = lines[index - offset];
    if (line === undefined) continue;
    const match = line.match(/(?:#|rem\b)[^\n]*pwsh-safety-allow:[ \t]*(.*)$/i);
    if (match) return { reason: match[1].trim(), at: index - offset + 1 };
  }
  return null;
}

function checkAutoVar(line, file, lineNo) {
  const match = line.match(new RegExp(`(?<![\\w$.])\\$(${AUTO_VARS})\\s*(?:\\+=|=)(?!=)`, 'i'));
  if (!match) return [];
  return [{
    file,
    line: lineNo,
    rule: 'R1',
    message: `给自动变量 $${match[1]} 赋值（$HOME 只读：赋值静默失败后变量仍是真主目录；其余会被遮蔽）`,
    fix: FIXES.R1,
  }];
}

function checkDestructive(line, file, lineNo) {
  const out = [];
  if (/(?:^|[\s;&|(`"])format\s+(?:[A-Za-z]:|\/)/i.test(line)) {
    out.push({ file, line: lineNo, rule: 'R4', message: '格式化磁盘（format）', fix: FIXES.R4 });
  }
  if (/(?:^|[\s;&|(`"])takeown(?![\w-])/i.test(line)) {
    out.push({ file, line: lineNo, rule: 'R4', message: '夺取文件所有权（takeown）', fix: FIXES.R4 });
  }
  if (/(?:^|[\s;&|(`"])icacls\b.*\s\/grant\b/i.test(line)) {
    out.push({ file, line: lineNo, rule: 'R4', message: '给所有人授权（icacls /grant）', fix: FIXES.R4 });
  }
  return out;
}

function checkDeletes(line, file, lineNo, lines, index) {
  const out = [];
  const commandRe = /(?<![\w.$-])(remove-item|rm|ri|del|erase|rd|rmdir)(?![\w.-])/gi;
  let match;
  while ((match = commandRe.exec(line)) !== null) {
    const command = match[1].toLowerCase();
    const rest = line.slice(match.index);
    const cmdStyle = command === 'rd' || command === 'rmdir' || command === 'del';
    const recursive = cmdStyle ? /\/s\b/i.test(rest) : /-recurse\b/i.test(rest);
    if (!recursive) continue;
    const target = extractTarget(rest, cmdStyle);
    if (cmdStyle) {
      out.push({
        file,
        line: lineNo,
        rule: 'R2',
        message: `cmd 递归删除（${command} /s${target ? ` ${target.token}` : ''}）`,
        fix: FIXES.R2,
      });
      continue;
    }
    if (!target) {
      out.push({ file, line: lineNo, rule: 'R2', message: '递归删除找不到目标', fix: FIXES.R2 });
      continue;
    }
    if (!target.hasLiteralPath) {
      out.push({
        file,
        line: lineNo,
        rule: 'R3',
        message: `递归删除没有 -LiteralPath（目标 ${target.token}）`,
        fix: FIXES.R3,
      });
      continue;
    }
    if (!/^\$[\w:.]+$/.test(target.token)) {
      out.push({
        file,
        line: lineNo,
        rule: 'R2',
        message: `递归删除的字面路径（${target.token}）没法核对护栏`,
        fix: FIXES.R2,
      });
      continue;
    }
    const guard = findGuard(lines, index, target.token);
    const tempSafe = guard.temp && guard.printed;
    const explicitSafe = guard.rooted && guard.notRoot && guard.printed;
    if (tempSafe || explicitSafe) {
      out.push({
        file,
        line: lineNo,
        rule: '',
        safe: tempSafe ? 'temp' : 'explicit',
        message: `已确认安全：${target.token}（${tempSafe ? 'genzai-* 临时目录护栏' : '绝对路径+非盘符根显式护栏'}）`,
        fix: '',
      });
      continue;
    }
    const missing = [];
    if (!guard.temp) missing.push('没有 -notlike …genzai-* 前缀断言');
    if (!guard.printed) missing.push('删除前没有打印「将删除：」');
    out.push({
      file,
      line: lineNo,
      rule: 'R2',
      message: `递归删除 ${target.token}：${missing.join('、')}`,
      fix: FIXES.R2,
    });
  }
  return out;
}

/**
 * 扫一段脚本文本。
 * @returns {{findings:object[], exemptions:object[], safe:object[]}}
 */
export function scanText(text, file) {
  const lines = stripBom(String(text ?? '')).split('\n').map((line) => line.replace(/\r$/, ''));
  const findings = [];
  const exemptions = [];
  const safe = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || isCommentLine(line)) continue;
    const lineNo = index + 1;
    const found = [
      ...checkAutoVar(line, file, lineNo),
      ...checkDeletes(line, file, lineNo, lines, index),
      ...checkDestructive(line, file, lineNo),
    ];
    for (const item of found) {
      if (!item.rule) { safe.push(item); continue; }
      const exemption = exemptionFor(lines, index);
      if (exemption) {
        if (!exemption.reason) {
          findings.push({
            ...item,
            message: `${item.message}（豁免没写理由，不算豁免）`,
            fix: '把 `# pwsh-safety-allow:` 后面写成具体理由（会进报告，供人复核）',
          });
        } else {
          exemptions.push({ ...item, reason: exemption.reason, allowLine: exemption.at });
        }
        continue;
      }
      findings.push(item);
    }
  }
  return { findings, exemptions, safe };
}

function collectFiles(root) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 12) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(full);
    }
  };
  walk(root, 0);
  return out.sort();
}

/** 扫一个目录（递归，跳过 node_modules/.git）。 */
export function scanDir(root) {
  const files = collectFiles(root);
  const findings = [];
  const exemptions = [];
  const safe = [];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const result = scanText(text, file);
    findings.push(...result.findings);
    exemptions.push(...result.exemptions);
    safe.push(...result.safe);
  }
  const order = (a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file));
  return {
    files,
    findings: findings.sort(order),
    exemptions: exemptions.sort(order),
    safe: safe.sort(order),
  };
}

function label(file, root) {
  const relative = path.relative(root, file);
  return relative && !relative.startsWith('..') ? relative.replace(/\\/g, '/') : file;
}

function printReport(result, root) {
  const safeTemp = result.safe.filter((item) => item.safe === 'temp').length;
  const safeExplicit = result.safe.filter((item) => item.safe === 'explicit').length;
  console.log(`[pwsh-safety] 扫描 ${root}：${result.files.length} 个脚本`
    + `（*.ps1/*.psm1/*.bat/*.cmd；已排除 node_modules/.git）`);
  console.log(`[pwsh-safety] 已确认安全的递归删除 ${result.safe.length} 处`
    + `（genzai-* 临时目录 ${safeTemp} / 显式护栏 ${safeExplicit}）`);
  for (const item of result.safe.filter((entry) => entry.safe === 'explicit')) {
    console.log(`  · ${label(item.file, root)}:${item.line}  ${item.message}（请人工复核）`);
  }
  if (result.exemptions.length) {
    console.log(`[pwsh-safety] 豁免 ${result.exemptions.length} 条（人工确认过，理由如下）：`);
    for (const item of result.exemptions) {
      console.log(`  · ${label(item.file, root)}:${item.line}  ${RULES[item.rule]}  — ${item.reason}`);
    }
  } else {
    console.log('[pwsh-safety] 豁免 0 条');
  }
  if (!result.findings.length) {
    console.log('[pwsh-safety] ✅ 0 处违规');
    return;
  }
  console.error(`[pwsh-safety] ❌ ${result.findings.length} 处违规（按 AGENTS §1.1 改）：`);
  for (const item of result.findings) {
    console.error(`  ${label(item.file, root)}:${item.line}  ${RULES[item.rule]}  ${item.message}`);
    console.error(`      → ${item.fix}`);
  }
}

// ── 夹具自测：4 个反例 + 2 个正例 + 1 条豁免 ──────────────────────────────
function runSelfTest({ quiet = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pwsh-safety-'));
  if (!/[\\/]genzai-pwsh-safety-[^\\/\\]+$/.test(base)) throw new Error(`临时目录越界：${base}`);
  const bad = path.join(base, 'bad');
  const good = path.join(base, 'good');
  const failures = [];
  const check = (condition, text) => {
    if (condition && !quiet) console.log(`  ✅ ${text}`);
    else if (!condition) { failures.push(text); console.error(`  ❌ ${text}`); }
  };
  const write = (dir, name, lines) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`, 'utf8');
  };
  try {
    if (!quiet) console.log('## 自测（临时夹具：4 反例 / 2 正例 / 1 豁免）');
    // 反例 1：给 $home 赋值 + 无 -LiteralPath 的递归强删（2026-12-04 事故的形态）
    write(bad, 'autovar.ps1', [
      '$home = Join-Path $env:TEMP (\'genzai-\' + [guid]::NewGuid().ToString(\'N\'))',
      'Remove-Item -Recurse -Force $home',
    ]);
    // 反例 2：有 -LiteralPath，但没断言、没打印
    write(bad, 'recursive.ps1', [
      '$tmpDir = Join-Path $env:TEMP (\'genzai-\' + [guid]::NewGuid().ToString(\'N\'))',
      'Remove-Item -LiteralPath $tmpDir -Recurse -Force',
    ]);
    // 反例 3：cmd 的 rd /s（本质上没有 -LiteralPath，永远违规）
    write(bad, 'cmd.bat', ['rd /s /q "%USERPROFILE%\\.dsh"']);
    // 反例 4：format / takeown / icacls /grant
    write(bad, 'destructive.ps1', [
      'format D: /q',
      'takeown /f C:\\genzai-demo /r',
      'icacls C:\\genzai-demo /grant Everyone:F',
    ]);
    // 正例 1：genzai-* 临时目录 + 前缀断言 + 删前打印 + -LiteralPath
    write(good, 'temp-ok.ps1', [
      '$tmpDir = Join-Path $env:TEMP (\'genzai-good-\' + [guid]::NewGuid().ToString(\'N\'))',
      'if ($tmpDir -notlike "$env:TEMP\\genzai-*") { throw "临时目录越界：$tmpDir" }',
      'Write-Host "将删除：$tmpDir"',
      'Remove-Item -LiteralPath $tmpDir -Recurse -Force',
    ]);
    // 正例 2：显式护栏（绝对路径 + 不是盘符根 + 删前打印）
    write(good, 'guarded-ok.ps1', [
      'param([string]$target)',
      'if (-not [System.IO.Path]::IsPathRooted($target)) { throw "拒绝删除非绝对路径：$target" }',
      'if ($target -eq [System.IO.Path]::GetPathRoot($target)) { throw "拒绝删除盘符根：$target" }',
      'Write-Host "将删除：$target"',
      'Remove-Item -LiteralPath $target -Recurse -Force',
    ]);
    // 豁免：理由必填，并且要出现在报告里
    write(good, 'allow.ps1', [
      '# pwsh-safety-allow: 夹具演示：豁免必须写理由，且会被单独列出',
      'icacls C:\\genzai-demo /grant Everyone:F',
    ]);

    const result = scanDir(base);
    const perFile = (name) => result.findings.filter((item) => item.file.endsWith(path.sep + name));
    const rulesOf = (name) => perFile(name).map((item) => `${item.rule}@${item.line}`);

    assert.deepEqual(rulesOf('autovar.ps1'), ['R1@1', 'R3@2'], '反例 1 应报 R1 + R3');
    check(true, '反例 1：$home 赋值 + 递归强删 → R1@1 / R3@2');
    assert.deepEqual(rulesOf('recursive.ps1'), ['R2@2'], '反例 2 应报 R2');
    check(true, '反例 2：-LiteralPath 但没有断言/打印 → R2@2');
    assert.deepEqual(rulesOf('cmd.bat'), ['R2@1'], '反例 3 应报 R2');
    check(true, '反例 3：rd /s → R2@1');
    assert.deepEqual(rulesOf('destructive.ps1'), ['R4@1', 'R4@2', 'R4@3'], '反例 4 应报 3 条 R4');
    check(true, '反例 4：format/takeown/icacls /grant → R4 ×3');
    assert.deepEqual(result.findings.filter((item) => item.file.includes(`${path.sep}good${path.sep}`)), [], '正例必须 0 违规');
    check(true, '正例 1/2：genzai-* 护栏与显式护栏都不误报');
    assert.equal(result.exemptions.length, 1, '豁免应被单独列出');
    assert.match(result.exemptions[0].reason, /豁免必须写理由/, '豁免理由应被读出来');
    check(true, '豁免：写理由的 icacls 不算违规，且进「豁免清单」');
    assert.equal(result.safe.filter((item) => item.safe === 'temp').length, 1, '临时目录护栏应被认出来');
    assert.equal(result.safe.filter((item) => item.safe === 'explicit').length, 1, '显式护栏应被认出来');
    check(true, '安全清单：2 处递归删除被确认为安全（各 1 处）');

    // CLI 行为：--scan 有违规 exit 1、干净 exit 0
    const childEnv = { ...process.env, PWSH_SAFETY_SKIP_SELFTEST: '1' };
    const runCli = (dir) => spawnSync(process.execPath, [SELF, '--scan', dir], { encoding: 'utf8', env: childEnv });
    const cliBad = runCli(bad);
    assert.equal(cliBad.status, 1, `--scan 有违规应 exit 1（实际 ${cliBad.status}）：${cliBad.stderr}`);
    assert.match(cliBad.stdout + cliBad.stderr, /bad\.bat:1|cmd\.bat:1/, '--scan 报告应带「文件:行」');
    assert.match(cliBad.stdout + cliBad.stderr, /R2 递归删除目标不合规/, '--scan 报告应带规则名');
    check(true, '--scan：有违规 exit 1，且打印「文件:行 + 规则 + 改法」');
    const cliGood = runCli(good);
    assert.equal(cliGood.status, 0, `--scan 干净目录应 exit 0（实际 ${cliGood.status}）：${cliGood.stderr}`);
    assert.match(cliGood.stdout, /0 处违规/, '干净目录应打「0 处违规」');
    check(true, '--scan：干净目录 exit 0');
  } finally {
    if (!quiet) console.log(`  将删除：${base}`);
    fs.rmSync(base, { recursive: true, force: true });
  }
  if (failures.length) {
    console.error(`[pwsh-safety] ❌ 自测失败 ${failures.length} 项：${failures.join('；')}`);
    return false;
  }
  if (!quiet) console.log('[pwsh-safety] ✅ 自测通过');
  return true;
}

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const scanIndex = argv.indexOf('--scan');
  const scannedArg = scanIndex >= 0 ? String(argv[scanIndex + 1] ?? '').trim() : '';
  if (scanIndex >= 0 && !scannedArg) {
    console.error('用法：node scripts/test-pwsh-safety.mjs [--scan <目录>] [--json]');
    process.exit(2);
  }
  if (process.env.PWSH_SAFETY_SKIP_SELFTEST !== '1') {
    let selfOk = false;
    try { selfOk = runSelfTest({ quiet: json }); } catch (error) {
      console.error(`[pwsh-safety] ❌ 自测异常：${error?.message ?? error}`);
      selfOk = false;
    }
    if (!selfOk) process.exit(1);
  }
  const target = scannedArg ? path.resolve(scannedArg) : REPO_ROOT;
  let stat = null;
  try { stat = fs.statSync(target); } catch { /* 下面统一报错 */ }
  if (!stat?.isDirectory()) {
    console.error(`[pwsh-safety] 目录不存在：${target}`);
    process.exit(2);
  }
  const result = scanDir(target);
  if (json) {
    console.log(JSON.stringify({
      root: target,
      scanned: result.files.length,
      findings: result.findings.map((item) => ({ ...item, file: label(item.file, target) })),
      exemptions: result.exemptions.map((item) => ({ ...item, file: label(item.file, target) })),
      safe: result.safe.map((item) => ({ ...item, file: label(item.file, target) })),
    }, null, 2));
  } else {
    printReport(result, target, target);
  }
  process.exit(result.findings.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main();
