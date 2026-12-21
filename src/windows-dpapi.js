/**
 * @file src/windows-dpapi.js
 * @role Windows DPAPI（CurrentUser）文本保护：只给 config 里的少量 token 用。
 * @exports isDpapiSupported, protectString, unprotectString
 * @note 明文/密文只走 stdin/stdout，既不进命令行也不进进程环境变量；不打印内容。DPAPI 绑定当前 Windows 用户。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// 不要写死 'powershell.exe' 依赖 PATH：DSH 从某些启动器/沙箱起来时 PATH 里没有
// System32\WindowsPowerShell，spawn 会 ENOENT，所有 DPAPI 秘密字段（QQ accessToken /
// consoleToken）都会“解密失败”，插件页直接 500。这里按绝对路径找，找不到才回落 PATH。
const POWERSHELL = resolvePowerShell();
const TIMEOUT_MS = 15_000;

function resolvePowerShell() {
  const override = String(process.env.GENZAI_POWERSHELL ?? '').trim();
  if (override) return override;
  if (process.platform !== 'win32') return 'powershell.exe';
  const root = String(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows').trim() || 'C:\\Windows';
  const candidates = [
    path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    // 32 位进程在 64 位 Windows 上的重定向路径。
    path.join(root, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ];
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch {}
  }
  return 'powershell.exe';
}

export function isDpapiSupported() {
  return process.platform === 'win32';
}

function runPowerShell(script, inputBase64) {
  if (!isDpapiSupported()) {
    const error = new Error('DPAPI 只在 Windows 上可用');
    error.code = 'DPAPI_UNSUPPORTED';
    throw error;
  }
  // S9：脚本用 -EncodedCommand 传，敏感输入走 stdin（进程环境/命令行都看不到）。
  const encoded = Buffer.from(String(script), 'utf16le').toString('base64');
  let result;
  try {
    result = execFileSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      input: String(inputBase64),
    });
  } catch (cause) {
    const error = new Error(`DPAPI 调用失败：${String(cause?.stderr ?? cause?.message ?? cause).slice(0, 300)}`);
    error.code = 'DPAPI_FAILED';
    throw error;
  }
  const output = String(result ?? '').trim();
  if (!output) {
    const error = new Error('DPAPI 返回为空');
    error.code = 'DPAPI_EMPTY';
    throw error;
  }
  return output;
}

/**
 * 用 DPAPI CurrentUser 加密 UTF-8 文本，返回 base64 密文。
 * @param {string} plain
 */
export function protectString(plain) {
  const value = String(plain ?? '');
  if (!value) throw Object.assign(new Error('DPAPI 不加密空字符串'), { code: 'DPAPI_EMPTY_INPUT' });
  const input = Buffer.from(value, 'utf8').toString('base64');
  const script = [
    "$ErrorActionPreference='Stop';",
    "$ProgressPreference='SilentlyContinue';",
    'Add-Type -AssemblyName System.Security;',
    '$raw=[Console]::In.ReadToEnd().Trim();',
    '$b=[Convert]::FromBase64String($raw);',
    '$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Convert]::ToBase64String($p)',
  ].join(' ');
  return runPowerShell(script, input);
}

/**
 * 解密 protectString 的 base64 密文，返回 UTF-8 文本。
 * @param {string} blob
 */
export function unprotectString(blob) {
  const value = String(blob ?? '').trim();
  if (!value) throw Object.assign(new Error('DPAPI 密文为空'), { code: 'DPAPI_EMPTY_INPUT' });
  const script = [
    "$ErrorActionPreference='Stop';",
    "$ProgressPreference='SilentlyContinue';",
    'Add-Type -AssemblyName System.Security;',
    '$raw=[Console]::In.ReadToEnd().Trim();',
    '$b=[Convert]::FromBase64String($raw);',
    '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Convert]::ToBase64String($p)',
  ].join(' ');
  const output = runPowerShell(script, value);
  return Buffer.from(output, 'base64').toString('utf8');
}
