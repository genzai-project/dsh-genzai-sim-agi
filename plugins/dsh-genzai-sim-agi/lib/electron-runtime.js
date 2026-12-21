/**
 * @file lib/electron-runtime.js
 * @role Electron 运行时：版本/镜像/哈希/候选路径/检测/下载校验解压（不装第三方 app）
 * @exports ELECTRON_VERSION, ELECTRON_MIRROR, ELECTRON_SHA256, ELECTRON_ZIP_NAME,
 *          electronDownloadUrl, electronGitHubUrl, electronExpectedSha256,
 *          electronCandidates, detectElectronPath, sha256File, psLiteral,
 *          buildExpandArchiveScript, buildEncodedCommand, expandArchiveArgs,
 *          installElectronRuntime
 * @depends (仅 node:*)
 * @note P66-R1：从退役的 lib/pet.js 搬出；只保留“找/下 Electron”，第三方安装器逻辑已删除。
 * @note P79-S4（D6-BE-01）：下载后必须先比对钉死的 SHA-256 再解压；解压走
 *       `powershell -EncodedCommand`（UTF-16LE base64），不再把路径拼进命令字符串，
 *       路径里的单引号按 PowerShell 字面量规则翻倍转义，不能截断/注入。
 * @ai 改镜像/版本/哈希前先看 _work/plans/P79-PLAN.md §五 S4；下载只落在 <数据目录>/runtime/。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

// 与旧第三方桌宠同源的 45.x；新 pet-app 只依赖标准 Electron API（S1 零第三方依赖）。
export const ELECTRON_VERSION = '45.0.0';
export const ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron';

/**
 * electron-v45.0.0-win32-x64.zip 的 SHA-256（钉死，不在运行时再查）。
 * 来源：https://npmmirror.com/mirrors/electron/45.0.0/SHASUMS256.txt
 *       （Electron 官方 Release 资产 SHASUMS256.txt 的镜像；2026-12-21 经 npmmirror 与
 *       GitHub Release 的 SHASUMS256.txt 两处逐字核对，`electron-v45.0.0-win32-x64.zip` 行一致）。
 * 两个下载源（npmmirror / GitHub）同一份 zip、同一哈希；不一致即拒绝解压。
 */
export const ELECTRON_SHA256 = 'ae53887a23bb640369c93dbd38c408a2af5c0deb86f2fa76c6c244cb444b7f47';
export const ELECTRON_ZIP_NAME = 'electron-v45.0.0-win32-x64.zip';

/** 该版本钉死的 zip SHA-256；没钉死返回空串（调用方必须拒绝解压，不静默跳过校验）。 */
export function electronExpectedSha256(version = ELECTRON_VERSION) {
  return String(version) === ELECTRON_VERSION ? ELECTRON_SHA256 : '';
}

export function electronDownloadUrl(version = ELECTRON_VERSION) {
  return `${ELECTRON_MIRROR}/${version}/electron-v${version}-win32-x64.zip`;
}

/** GitHub 官方源（镜像挂掉时的备选；国内可能慢）。 */
export function electronGitHubUrl(version = ELECTRON_VERSION) {
  return `https://github.com/electron/electron/releases/download/v${version}/electron-v${version}-win32-x64.zip`;
}

/** 常见 Electron 位置（按可信度排）。cfgPath / stateDir 传进来就优先用。 */
export function electronCandidates({ cfgPath = '', stateDir = '' } = {}) {
  const out = [];
  const push = (p) => { const t = String(p || '').trim(); if (t && !out.includes(t)) out.push(t); };
  push(cfgPath);
  if (stateDir) push(path.join(stateDir, 'runtime', `electron-v${ELECTRON_VERSION}`, 'electron.exe'));
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  push(path.join(local, 'Programs', 'electron', 'electron.exe'));
  push(path.join(process.env.PROGRAMFILES || 'C:/Program Files', 'Electron', 'electron.exe'));
  return out;
}

export function detectElectronPath(options = {}) {
  for (const file of electronCandidates(options)) {
    try { if (fs.existsSync(file)) return file; } catch {}
  }
  return '';
}

/** 流式算文件 SHA-256（小写 hex）。 */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const digest = createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('end', () => resolve(digest.digest('hex')));
  });
}

/** PowerShell 单引号字面量：内部 `'` 翻倍。这是防注入的唯一正确姿势（`-LiteralPath` 不做变量展开）。 */
export function psLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** 纯函数：生成解压脚本。路径全部走 psLiteral，任何引号/分号都只是字面量。 */
export function buildExpandArchiveScript(zip, dest) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `Expand-Archive -LiteralPath ${psLiteral(zip)} -DestinationPath ${psLiteral(dest)} -Force`,
  ].join('\r\n');
}

/** 纯函数：脚本 → UTF-16LE base64（powershell -EncodedCommand 的唯一正确编码）。 */
export function buildEncodedCommand(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

/** 纯函数：解压用的 powershell 参数（含编码后的完整脚本，不经过 cmd.exe / 不拼字符串）。 */
export function expandArchiveArgs(zip, dest) {
  return ['-NoProfile', '-EncodedCommand', buildEncodedCommand(buildExpandArchiveScript(zip, dest))];
}

function hashMismatchError(expected, actual, version = ELECTRON_VERSION) {
  const zipName = `electron-v${version}-win32-x64.zip`;
  const hint = `安装包可能下载损坏或被篡改：临时文件已删除、没有解压。请重试；或手动下载 ${zipName} 核对 SHA-256 后放到 <数据目录>/runtime/。`;
  const error = new Error(`Electron 运行时校验失败（ELECTRON_HASH_MISMATCH）：期望 ${expected}，实际 ${actual}。${hint}`);
  error.code = 'ELECTRON_HASH_MISMATCH';
  error.expected = expected;
  error.actual = actual;
  error.hint = hint;
  return error;
}

function hashUnpinnedError(version) {
  const error = new Error(`没有为 Electron ${version} 钉死 SHA-256（ELECTRON_HASH_UNPINNED），拒绝解压安装`);
  error.code = 'ELECTRON_HASH_UNPINNED';
  error.version = String(version);
  error.hint = `只支持已校验的 ${ELECTRON_VERSION}；要换版本，先更新 ELECTRON_SHA256 与注释来源。`;
  return error;
}

function extractZipWithPowerShell(zip, dest) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell', expandArchiveArgs(zip, dest), { windowsHide: true, stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`解压失败（exit ${code}）`))));
  });
}

/**
 * 下载并解压 Electron 到 <stateDir>/runtime/electron-v<版本>/。
 * 顺序：下载 → 流式 SHA-256 → 通过才建 dest 并解压 → 校验 electron.exe。
 * 校验失败：删临时文件、抛 ELECTRON_HASH_MISMATCH、不创建/不保留 dest。
 * @param {object} [options] fetchImpl / expectedSha256 是单测接缝（@internal），业务调用不要传。
 */
export async function installElectronRuntime({
  stateDir,
  log = () => {},
  version = ELECTRON_VERSION,
  source = 'auto',
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
  expectedSha256 = '',
} = {}) {
  if (!stateDir) throw new Error('缺少 stateDir');
  const dest = path.join(stateDir, 'runtime', `electron-v${version}`);
  const exe = path.join(dest, 'electron.exe');
  if (fs.existsSync(exe)) return { ok: true, already: true, electronPath: exe, dir: dest };

  const expected = String(expectedSha256 || electronExpectedSha256(version)).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw hashUnpinnedError(version);

  // auto：先镜像再官方；也允许调用方强制指定（镜像挂了 / 官方更快）。
  const urls = source === 'github'
    ? [electronGitHubUrl(version)]
    : source === 'mirror'
      ? [electronDownloadUrl(version)]
      : [electronDownloadUrl(version), electronGitHubUrl(version)];

  const { Readable } = await import('node:stream');
  const { pipeline } = await import('node:stream/promises');
  let lastError = null;
  for (const url of urls) {
    const tmp = path.join(stateDir, 'runtime', `tmp-${Date.now()}-${randomBytes(4).toString('hex')}`);
    fs.mkdirSync(tmp, { recursive: true });
    const zip = path.join(tmp, 'electron.zip');
    try {
      log(`[electron] 下载 Electron ${version}：${url}`);
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(900_000), redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // 进度：读 content-length 算比例（下载阶段占 0~90%）
      const total = Number(res.headers.get('content-length') || 0);
      let got = 0;
      const src = Readable.fromWeb(res.body);
      src.on('data', (chunk) => {
        got += chunk.length;
        onProgress(total ? Math.min(90, Math.round((got / total) * 90)) : 5, '下载 Electron');
      });
      await pipeline(src, fs.createWriteStream(zip));

      // 先校验，再解压：坏包不落地、不执行解压器（不 Expand-Archive）。
      const actual = await sha256File(zip);
      if (actual !== expected) {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
        throw hashMismatchError(expected, actual, version);
      }
      log(`[electron] SHA-256 校验通过（${url}）：${actual}`);
      onProgress(95, '解压 Electron');
      fs.mkdirSync(dest, { recursive: true });
      await extractZipWithPowerShell(zip, dest);
      if (!fs.existsSync(exe)) throw new Error('解压后没找到 electron.exe');
      return { ok: true, electronPath: exe, dir: dest, version, source: url, sha256: actual };
    } catch (error) {
      lastError = error;
      const msg = String(error?.message ?? error);
      log(`[electron] 源失败（${url}）：${msg}`);
      try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
      // 哈希不匹配 / 未钉死版本是安全结论，不换源重试、不静默降级。
      if (error?.code === 'ELECTRON_HASH_MISMATCH' || error?.code === 'ELECTRON_HASH_UNPINNED') throw error;
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }
  throw new Error(`下载 Electron 失败（镜像和官方源都试过了）：${String(lastError?.message ?? lastError ?? '未知错误')}`);
}
