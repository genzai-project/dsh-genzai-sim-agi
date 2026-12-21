/**
 * @file lib/electron-runtime.js
 * @role Electron 运行时：版本/镜像/候选路径/检测/下载解压（不装第三方 app）
 * @exports ELECTRON_VERSION, ELECTRON_MIRROR, electronDownloadUrl, electronGitHubUrl,
 *          electronCandidates, detectElectronPath, installElectronRuntime
 * @depends (仅 node:*)
 * @note P66-R1：从退役的 lib/pet.js 搬出；只保留“找/下 Electron”，第三方安装器逻辑已删除。
 * @ai 改镜像/版本前先看 _work/plans/P66-PLAN.md §5.1；下载只落在 <数据目录>/runtime/。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// 与旧第三方桌宠同源的 45.x；新 pet-app 只依赖标准 Electron API（S1 零第三方依赖）。
export const ELECTRON_VERSION = '45.0.0';
export const ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron';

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

/** 下载并解压 Electron 到 <stateDir>/runtime/electron-v<版本>/。 */
export async function installElectronRuntime({ stateDir, log = () => {}, version = ELECTRON_VERSION, source = 'auto', onProgress = () => {} } = {}) {
  if (!stateDir) throw new Error('缺少 stateDir');
  const dest = path.join(stateDir, 'runtime', `electron-v${version}`);
  const exe = path.join(dest, 'electron.exe');
  if (fs.existsSync(exe)) return { ok: true, already: true, electronPath: exe, dir: dest };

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
    const tmp = path.join(stateDir, 'runtime', `tmp-${Date.now()}`);
    fs.mkdirSync(tmp, { recursive: true });
    const zip = path.join(tmp, 'electron.zip');
    try {
      log(`[electron] 下载 Electron ${version}：${url}`);
      const res = await fetch(url, { signal: AbortSignal.timeout(900_000), redirect: 'follow' });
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
      onProgress(95, '解压 Electron');
      fs.mkdirSync(dest, { recursive: true });
      await new Promise((resolve, reject) => {
        const child = spawn('powershell', ['-NoProfile', '-Command',
          `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`],
        { windowsHide: true, stdio: 'ignore' });
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`解压失败（exit ${code}）`))));
      });
      if (!fs.existsSync(exe)) throw new Error('解压后没找到 electron.exe');
      return { ok: true, electronPath: exe, dir: dest, version, source: url };
    } catch (error) {
      lastError = error;
      const msg = String(error?.message ?? error);
      log(`[electron] 源失败（${url}）：${msg}`);
      try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }
  throw new Error(`下载 Electron 失败（镜像和官方源都试过了）：${String(lastError?.message ?? lastError ?? '未知错误')}`);
}
