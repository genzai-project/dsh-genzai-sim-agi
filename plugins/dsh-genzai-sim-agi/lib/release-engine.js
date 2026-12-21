/**
 * @file lib/release-engine.js
 * @role 发行版自更新状态机（检测 → 下载 → 校验 → 暂存 → 退出后事务应用/回滚/恢复）
 * @exports createReleaseUpdateService, normalizeReleaseManifest, parseReleaseSource, compareReleaseVersions
 * @depends node:*、./updates.js（版本比较/helper 环境）、./release-zip.mjs、src/install-record.js、scripts/lib/release-transaction.mjs
 * @note 只信配置好的官方发布源：远程一律 HTTPS（本机回环 HTTP / file 仅作同一代码路径的本地模拟源）；
 *       状态/日志绝不写令牌或绝对本机路径；开发工作区（.git）永远第一优先拒绝。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { compareVersions, helperSpawnEnv } from './updates.js';
import { inspectZip, extractZipTo } from './release-zip.mjs';
import { describeInstall, isValidInstallVersion, detectInstallKind } from '../../../src/install-record.js';
import {
  RELEASE_TXN_SCHEMA_VERSION, releaseStatePaths, transactionFile, readTransaction, isValidTxnId,
  loadPayloadPlan, recoverInterruptedTransaction, rollbackFromBackup,
} from '../../../scripts/lib/release-transaction.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HELPER = path.resolve(HERE, '..', '..', '..', 'scripts', 'apply-update.mjs');
const HASH_RE = /^[0-9a-f]{64}$/;
const STABLE_VERSION_RE = /^\d+\.\d+\.\d+$/;
const UPDATE_SCHEMA_VERSION = 1;
const DEFAULT_LIMITS = {
  maxManifestBytes: 1024 * 1024,
  maxZipBytes: 512 * 1024 * 1024,
  maxTotalBytes: 768 * 1024 * 1024,
  maxFiles: 20000,
  requestTimeoutMs: 30_000,
  downloadTimeoutMs: 10 * 60_000,
};
const TXN_LABELS = ['rel', 'rb'];

function nowOf(now) {
  const value = typeof now === 'function' ? now() : now;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function nowIso(now) {
  return nowOf(now).toISOString();
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

function readJsonSafe(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  try { fs.renameSync(temp, file); } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

function codedError(code, message, hint = '') {
  return Object.assign(new Error(message), { code, hint });
}

function localPathFromFileUrl(raw) {
  try { return fileURLToPath(new URL(raw)); } catch { return ''; }
}

function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0:0:0:0:0:0:0:1';
}

function validateRemoteUrl(raw, { base = '', kind = 'resource', githubOnly = false } = {}) {
  let url;
  try { url = base ? new URL(String(raw), base) : new URL(String(raw)); } catch {
    throw codedError('UPDATE_SOURCE_INVALID', '发布源地址不是合法 URL', '检查 updates.releaseSource 配置');
  }
  if (url.protocol === 'https:') {
    // 官方远程源只允许 HTTPS。
  } else if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) {
    // 本机回环 HTTP 仅作为本地模拟源，与正式源走同一状态机/校验代码。
  } else {
    throw codedError('UPDATE_SOURCE_INSECURE', '发布源必须是 HTTPS（仅本机回环 HTTP 或 file 可用于本地模拟）', '把发布源改为 HTTPS 官方地址，或使用本机模拟源');
  }
  if (url.username || url.password) throw codedError('UPDATE_SOURCE_INVALID', '发布源 URL 不得内嵌凭据', '把令牌放到专用配置，不要写进 URL');
  if (kind === 'asset') {
    const ext = path.extname(url.pathname).toLowerCase();
    if (url.protocol !== 'file:' && ext !== '.zip') {
      // 允许无扩展名的 GitHub asset 下载地址（会 302 到签名 URL）；但必须走 HTTPS。
      if (!/(^|\.)github\.com$|(^|\.)githubusercontent\.com$/i.test(url.hostname)) {
        throw codedError('UPDATE_ASSET_INVALID', '下载地址不是 zip 资源', '检查发布清单里的 asset.url');
      }
    }
  }
  if (githubOnly && !/(^|\.)github\.com$|(^|\.)githubusercontent\.com$|^api\.github\.com$/i.test(url.hostname)) {
    throw codedError('UPDATE_ASSET_INVALID', 'GitHub Release 资源必须来自 github.com / githubusercontent.com', '检查官方仓库配置与发布资产');
  }
  url.hash = '';
  return url;
}

/**
 * 解析发布源配置（不读网络）。支持：
 *  - https://…/update-manifest.json（官方直连清单）
 *  - github:owner/repo（GitHub Releases 正式版：latest release 的 update-manifest.json 资产）
 *  - file:///… 或绝对本地路径（本地模拟，不发布）
 *  - http://127.0.0.1:端口/… 或 localhost（本机模拟）
 */
export function parseReleaseSource(raw) {
  let value = raw;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return { configured: false, valid: true, type: 'none' };
    if (/^github:/i.test(text)) value = { type: 'github-release', repo: text.slice(text.indexOf(':') + 1).trim() };
    else if (/^file:\/\//i.test(text)) value = { type: 'file', path: text };
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) value = { type: 'url', url: text };
    else if (path.isAbsolute(text)) value = { type: 'file', path: text };
    else return { configured: true, valid: false, type: 'invalid', code: 'UPDATE_SOURCE_INVALID', error: '发布源配置无法识别', hint: '应填 https://…/update-manifest.json、github:owner/repo 或本机模拟源地址' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { configured: false, valid: true, type: 'none' };
  }
  const typeRaw = String(value.type ?? value.kind ?? '').trim().toLowerCase();
  try {
    if (typeRaw === 'github-release' || typeRaw === 'github') {
      const repo = String(value.repo ?? '').trim();
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.includes('..')) {
        throw codedError('UPDATE_SOURCE_INVALID', 'GitHub 发布源仓库格式应为 owner/repo', '检查 updates.releaseSource.repo');
      }
      const asset = String(value.manifestAsset ?? 'update-manifest.json').trim() || 'update-manifest.json';
      if (!/^[A-Za-z0-9._-]{1,120}$/.test(asset) || asset === '.' || asset === '..') {
        throw codedError('UPDATE_SOURCE_INVALID', 'GitHub 清单资产名不合法', '检查 updates.releaseSource.manifestAsset');
      }
      return { configured: true, valid: true, type: 'github-release', repo, manifestAsset: asset, apiUrl: `https://api.github.com/repos/${repo}/releases/latest` };
    }
    if (typeRaw === 'file') {
      const rawPath = String(value.path ?? '').trim();
      if (!rawPath) throw codedError('UPDATE_SOURCE_INVALID', '本地模拟源缺少 path', '检查发布源配置');
      const filePath = /^file:\/\//i.test(rawPath) ? localPathFromFileUrl(rawPath) : path.resolve(rawPath);
      if (!filePath) throw codedError('UPDATE_SOURCE_INVALID', '本地模拟源路径不是合法 file URL', '检查发布源配置');
      return { configured: true, valid: true, type: 'file', path: filePath };
    }
    if (typeRaw === 'url' || typeRaw === 'manifest-url' || typeRaw === 'manifest') {
      const url = validateRemoteUrl(String(value.url ?? '').trim());
      return { configured: true, valid: true, type: 'manifest-url', url: url.toString() };
    }
    // 裸对象：优先 repo 当 GitHub 源，否则 url。
    if (value.repo && !value.url) return parseReleaseSource({ type: 'github-release', repo: value.repo, manifestAsset: value.manifestAsset });
    if (value.url) return parseReleaseSource({ type: 'manifest-url', url: value.url });
    return { configured: true, valid: false, type: 'invalid', code: 'UPDATE_SOURCE_INVALID', error: '发布源配置无法识别', hint: '检查 updates.releaseSource' };
  } catch (error) {
    return {
      configured: true, valid: false, type: typeRaw || 'invalid',
      code: error.code || 'UPDATE_SOURCE_INVALID', error: String(error.message ?? error), hint: error.hint || '检查 updates.releaseSource 配置',
    };
  }
}

function publicSourceInfo(parsed) {
  if (!parsed.configured) return { configured: false, valid: true, type: 'none' };
  return {
    configured: true, valid: parsed.valid === true, type: parsed.type,
    official: parsed.type === 'github-release' || parsed.type === 'manifest-url' || parsed.type === 'url',
  };
}

/**
 * 校验并规范化外部 update-manifest（不发网络、不解析相对下载地址）。
 * 必填：schemaVersion=1、kind='genzai-release-update'、channel='stable'、version=X.Y.Z、asset.{url,sha256,size}
 */
export function normalizeReleaseManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw codedError('UPDATE_MANIFEST_INVALID', '更新清单不是 JSON 对象', '发布方清单格式不对；稍后重试或手动安装');
  if (raw.schemaVersion !== UPDATE_SCHEMA_VERSION || raw.kind !== 'genzai-release-update') {
    throw codedError('UPDATE_MANIFEST_INVALID', '更新清单 schemaVersion/kind 不受支持', '需要 genzai-release-update v1 清单');
  }
  if (raw.channel !== 'stable') throw codedError('UPDATE_CHANNEL_UNSUPPORTED', '只接受 stable 正式发布通道', '测试预发布不会推送给正式版用户');
  const version = String(raw.version ?? '').trim().replace(/^v/i, '');
  if (!STABLE_VERSION_RE.test(version)) throw codedError('UPDATE_MANIFEST_INVALID', '更新清单的 version 不是稳定的 X.Y.Z', '正式渠道不接受预发布/非法版本号');
  const minVersion = String(raw.minVersion ?? '0.0.0').trim().replace(/^v/i, '');
  if (!isValidInstallVersion(minVersion)) throw codedError('UPDATE_MANIFEST_INVALID', '更新清单的 minVersion 不合法', '发布方清单格式不对');
  const assetRaw = raw.asset;
  if (!assetRaw || typeof assetRaw !== 'object' || Array.isArray(assetRaw)) throw codedError('UPDATE_MANIFEST_INVALID', '更新清单缺少 asset', '需要 asset.{url,sha256,size}');
  const urlRaw = String(assetRaw.url ?? '').trim();
  if (!urlRaw) throw codedError('UPDATE_MANIFEST_INVALID', '更新清单缺少 asset.url', '检查发布清单');
  const sha256 = String(assetRaw.sha256 ?? '').trim().toLowerCase();
  if (!HASH_RE.test(sha256)) throw codedError('UPDATE_MANIFEST_INVALID', '更新清单的 asset.sha256 不是 64 位十六进制', '检查发布清单');
  const size = Number(assetRaw.size);
  if (!Number.isSafeInteger(size) || size <= 0) throw codedError('UPDATE_MANIFEST_INVALID', '更新清单的 asset.size 不是正整数', '检查发布清单');
  const name = String(assetRaw.name ?? '').trim();
  if (name && (!/^[A-Za-z0-9._-]{1,160}$/.test(name) || name === '.' || name === '..')) throw codedError('UPDATE_MANIFEST_INVALID', '更新清单的 asset.name 不合法', '检查发布清单');
  return {
    schemaVersion: 1, kind: 'genzai-release-update', channel: 'stable', version, minVersion,
    publishedAt: String(raw.publishedAt ?? '').trim().slice(0, 80),
    notes: String(raw.notes ?? '').trim().slice(0, 20_000),
    asset: { name: name || `genzai-${version}.zip`, url: urlRaw, sha256, size },
  };
}

export function compareReleaseVersions(a, b) {
  return compareVersions(String(a ?? '').replace(/^v/i, ''), String(b ?? '').replace(/^v/i, ''));
}

function abortSignalWithTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(Math.max(100, Number(timeoutMs) || 1000));
  if (!signal) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout]);
  return signal;
}

async function readResponseLimited(res, maxBytes, signal) {
  const chunks = [];
  let total = 0;
  const declared = Number(res.headers?.get?.('content-length')) || 0;
  if (declared > maxBytes) {
    try { await res.body?.cancel?.(); } catch {}
    throw codedError('UPDATE_MANIFEST_TOO_LARGE', '更新清单响应过大', '检查发布源');
  }
  if (!res.body) {
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) throw codedError('UPDATE_MANIFEST_TOO_LARGE', '更新清单响应过大', '检查发布源');
    return buffer;
  }
  for await (const chunk of res.body) {
    if (signal?.aborted) throw codedError('UPDATE_ABORTED', '请求已取消', '稍后重试');
    const buf = Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      try { await res.body.cancel?.(); } catch {}
      throw codedError('UPDATE_MANIFEST_TOO_LARGE', '更新清单响应过大', '检查发布源');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function fetchBytes(url, { fetchImpl, headers = {}, maxBytes = 1024 * 1024, timeoutMs = 30_000, signal = null, githubOnly = false } = {}) {
  let current = validateRemoteUrl(url, { githubOnly }).toString();
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
    const combined = signal ? AbortSignal.any?.([signal, controller.signal]) || signal : controller.signal;
    let response;
    try {
      response = await fetchImpl(current, { method: 'GET', redirect: 'manual', headers, signal: combined });
    } catch (error) {
      clearTimeout(timer);
      if (signal?.aborted) throw codedError('UPDATE_ABORTED', '请求已取消', '稍后重试');
      const name = String(error?.name ?? '');
      const code = name === 'TimeoutError' || name === 'AbortError' ? 'UPDATE_TIMEOUT' : 'UPDATE_NETWORK';
      throw codedError(code, code === 'UPDATE_TIMEOUT' ? '请求发布源超时' : '连不上发布源（网络/代理/服务不可用）', '检查网络后重试；当前安装不变');
    }
    if (response.status >= 300 && response.status < 400) {
      clearTimeout(timer);
      const location = response.headers?.get?.('location') ?? '';
      try { await response.body?.cancel?.(); } catch {}
      if (!location) throw codedError('UPDATE_HTTP', `发布源返回 HTTP ${response.status} 但没有跳转地址`, '稍后重试或联系发布方');
      current = validateRemoteUrl(location, { base: current, githubOnly }).toString();
      continue;
    }
    if (!response.ok) {
      clearTimeout(timer);
      try { await response.body?.cancel?.(); } catch {}
      const status = Number(response.status);
      const err = codedError(`UPDATE_HTTP_${status}`, `发布源返回 HTTP ${status}`, status === 404 ? '发布清单或资源不存在；稍后重试或等待正式发布' : '稍后重试；当前安装不变');
      err.httpStatus = status;
      throw err;
    }
    try {
      const bytes = await readResponseLimited(response, maxBytes, signal);
      clearTimeout(timer);
      return bytes;
    } catch (error) {
      clearTimeout(timer);
      if (error?.code) throw error;
      if (signal?.aborted) throw codedError('UPDATE_ABORTED', '请求已取消', '稍后重试');
      throw codedError('UPDATE_NETWORK', '读取发布源响应中断', '检查网络后重试；当前安装不变');
    }
  }
  throw codedError('UPDATE_HTTP', '发布源重定向次数过多', '检查官方发布源地址');
}

async function downloadToFile(url, dest, { fetchImpl, headers = {}, signal = null, expectedBytes = 0, maxBytes = 512 * 1024 * 1024, timeoutMs = 600_000, onProgress = null, allowFile = true } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let urlObj;
  try { urlObj = new URL(url); } catch { throw codedError('UPDATE_ASSET_INVALID', '下载地址不是合法 URL', '检查发布清单'); }
  let fd;
  try { fd = fs.openSync(dest, 'wx'); } catch {
    throw codedError('UPDATE_FS', '无法在暂存目录创建下载文件（磁盘/权限）', '检查磁盘空间与状态目录写权限后重试');
  }
  let total = 0;
  let lastReport = 0;
  const report = (force = false) => {
    if (typeof onProgress !== 'function') return;
    const nowMs = Date.now();
    if (!force && nowMs - lastReport < 80) return;
    lastReport = nowMs;
    try { onProgress({ received: total, total: Number(expectedBytes) || 0, percent: expectedBytes ? Math.min(100, Math.round((total / expectedBytes) * 100)) : null }); } catch {}
  };
  const writeChunk = (chunk) => {
    if (signal?.aborted) throw codedError('UPDATE_ABORTED', '下载已取消', '可以重新检查更新');
    total += chunk.length;
    if (total > maxBytes || (expectedBytes > 0 && total > expectedBytes)) {
      throw codedError('UPDATE_SIZE_MISMATCH', '下载内容超过清单声明的大小', '包可能被篡改或下载损坏：已丢弃暂存，重新下载');
    }
    try { fs.writeSync(fd, chunk); } catch {
      throw codedError('UPDATE_FS', '写入暂存文件失败（磁盘空间/权限）', '清理磁盘空间或检查状态目录写权限后重试');
    }
    report();
  };
  try {
    if (urlObj.protocol === 'file:') {
      if (!allowFile) throw codedError('UPDATE_SOURCE_INSECURE', '正式更新不允许 file 下载地址', '使用 HTTPS 官方发布源');
      const sourcePath = fileURLToPath(urlObj);
      let stat;
      try { stat = fs.statSync(sourcePath); } catch { throw codedError('UPDATE_NETWORK', '本地模拟源找不到安装包', '检查模拟源文件是否存在'); }
      if (!stat.isFile()) throw codedError('UPDATE_ASSET_INVALID', '本地模拟源目标不是文件', '检查模拟源');
      if (stat.size > maxBytes || (expectedBytes > 0 && stat.size > expectedBytes)) throw codedError('UPDATE_SIZE_MISMATCH', '安装包大小超过清单声明', '重新生成发布清单或安装包');
      let offset = 0;
      const fdIn = fs.openSync(sourcePath, 'r');
      try {
        const buffer = Buffer.allocUnsafe(256 * 1024);
        while (offset < stat.size) {
          const read = fs.readSync(fdIn, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
          if (!read) break;
          offset += read;
          writeChunk(buffer.subarray(0, read));
        }
      } finally { fs.closeSync(fdIn); }
    } else {
      let current = validateRemoteUrl(url, { kind: 'asset' }).toString();
      let response = null;
      let redirects = 0;
      for (; redirects <= 5; redirects += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
        const combined = signal ? AbortSignal.any?.([signal, controller.signal]) || signal : controller.signal;
        try {
          response = await fetchImpl(current, { method: 'GET', redirect: 'manual', headers, signal: combined });
        } catch (error) {
          clearTimeout(timer);
          if (signal?.aborted) throw codedError('UPDATE_ABORTED', '下载已取消', '可以重新检查更新');
          const name = String(error?.name ?? '');
          throw codedError(name === 'TimeoutError' || name === 'AbortError' ? 'UPDATE_TIMEOUT' : 'UPDATE_NETWORK', name === 'TimeoutError' || name === 'AbortError' ? '下载超时' : '下载中断（网络断开/服务不可用）', '检查网络后重试；暂存已丢弃，当前安装不变');
        }
        clearTimeout(timer);
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers?.get?.('location') ?? '';
          try { await response.body?.cancel?.(); } catch {}
          if (!location) throw codedError('UPDATE_HTTP', `下载地址返回 HTTP ${response.status} 但无跳转`, '稍后重试');
          current = validateRemoteUrl(location, { base: current, kind: 'asset' }).toString();
          continue;
        }
        break;
      }
      if (!response || (response.status >= 300 && response.status < 400)) throw codedError('UPDATE_HTTP', '下载重定向次数过多', '检查官方发布源');
      if (!response.ok) {
        const status = Number(response.status);
        try { await response.body?.cancel?.(); } catch {}
        throw codedError(`UPDATE_HTTP_${status}`, `下载安装包返回 HTTP ${status}`, '稍后重试；当前安装不变');
      }
      const declared = Number(response.headers?.get?.('content-length')) || 0;
      if (declared > maxBytes || (expectedBytes > 0 && declared > expectedBytes)) {
        try { await response.body?.cancel?.(); } catch {}
        throw codedError('UPDATE_SIZE_MISMATCH', '下载响应声明的大小超过清单', '包可能被篡改：已丢弃，重新下载');
      }
      if (!response.body) throw codedError('UPDATE_NETWORK', '下载响应没有内容', '检查网络后重试');
      try {
        for await (const chunk of response.body) {
          writeChunk(Buffer.from(chunk));
        }
      } catch (error) {
        if (error?.code) throw error;
        if (signal?.aborted) throw codedError('UPDATE_ABORTED', '下载已取消', '可以重新检查更新');
        throw codedError('UPDATE_NETWORK', '下载连接中断（内容不完整）', '检查网络后重试；暂存已丢弃，当前安装不变');
      }
      if (declared > 0 && total !== declared) throw codedError('UPDATE_NETWORK', '下载连接提前中断（内容不完整）', '检查网络后重试；暂存已丢弃，当前安装不变');
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    report(true);
    return { bytes: total };
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.rmSync(dest, { force: true }); } catch {}
    throw error;
  }
}

async function fetchReleaseManifestFromSource(source, { fetchImpl, headers = {}, githubToken = '', limits = {}, timeoutMs = 30_000 } = {}) {
  if (!source.configured) throw codedError('UPDATE_UNCONFIGURED', '未配置官方发布源，无法检查更新', '等待正式发布轮在 updates.releaseSource 配置官方发布源');
  if (!source.valid) throw codedError(source.code || 'UPDATE_SOURCE_INVALID', source.error || '发布源配置无效', source.hint || '检查 updates.releaseSource 配置');
  const commonHeaders = { 'user-agent': 'genzai-release-update', ...headers };
  if (source.type === 'file') {
    let buffer;
    try {
      const stat = fs.statSync(source.path);
      if (!stat.isFile()) throw new Error('not file');
      if (stat.size > (limits.maxManifestBytes || DEFAULT_LIMITS.maxManifestBytes)) throw codedError('UPDATE_MANIFEST_TOO_LARGE', '更新清单文件过大', '检查本地模拟源');
      buffer = fs.readFileSync(source.path);
    } catch (error) {
      if (error?.code === 'UPDATE_MANIFEST_TOO_LARGE') throw error;
      throw codedError('UPDATE_MANIFEST_UNREACHABLE', '读不到本地模拟源清单', '检查 file 源路径和文件权限');
    }
    let raw;
    try { raw = JSON.parse(buffer.toString('utf8')); } catch { throw codedError('UPDATE_MANIFEST_INVALID', '更新清单不是合法 JSON', '检查发布方清单'); }
    return { raw, base: { type: 'file', dir: path.dirname(source.path) }, manifestOrigin: 'file' };
  }
  if (source.type === 'manifest-url') {
    const buffer = await fetchBytes(source.url, { fetchImpl, headers: commonHeaders, maxBytes: limits.maxManifestBytes || DEFAULT_LIMITS.maxManifestBytes, timeoutMs });
    let raw;
    try { raw = JSON.parse(buffer.toString('utf8')); } catch { throw codedError('UPDATE_MANIFEST_INVALID', '更新清单不是合法 JSON', '检查发布方清单'); }
    return { raw, base: { type: 'url', url: source.url }, manifestOrigin: 'manifest-url' };
  }
  if (source.type === 'github-release') {
    const apiHeaders = { ...commonHeaders, Accept: 'application/vnd.github+json' };
    if (githubToken) apiHeaders.Authorization = `Bearer ${githubToken}`;
    const releaseBytes = await fetchBytes(source.apiUrl, { fetchImpl, headers: apiHeaders, maxBytes: limits.maxManifestBytes || DEFAULT_LIMITS.maxManifestBytes, timeoutMs, githubOnly: true });
    let release;
    try { release = JSON.parse(releaseBytes.toString('utf8')); } catch { throw codedError('UPDATE_MANIFEST_INVALID', 'GitHub Release 元数据不是 JSON', '稍后重试或检查官方仓库'); }
    if (release?.draft === true || release?.prerelease !== false) {
      throw codedError('UPDATE_NO_STABLE_RELEASE', '官方仓库当前没有可用的正式 Release（草稿/预发布不推送）', '等待正式版发布后再检查');
    }
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const manifestAsset = assets.find((item) => item?.name === source.manifestAsset);
    if (!manifestAsset?.browser_download_url) {
      throw codedError('UPDATE_MANIFEST_MISSING', `正式 Release 缺少资产 ${source.manifestAsset}`, '发布方需在 Release 上传 update-manifest.json 与发行 zip');
    }
    const manifestUrl = validateRemoteUrl(manifestAsset.browser_download_url, { githubOnly: true }).toString();
    const buffer = await fetchBytes(manifestUrl, { fetchImpl, headers: commonHeaders, maxBytes: limits.maxManifestBytes || DEFAULT_LIMITS.maxManifestBytes, timeoutMs, githubOnly: true });
    let raw;
    try { raw = JSON.parse(buffer.toString('utf8')); } catch { throw codedError('UPDATE_MANIFEST_INVALID', 'GitHub Release 清单不是合法 JSON', '检查发布资产'); }
    return { raw, base: { type: 'url', url: manifestUrl, githubOnly: true }, manifestOrigin: 'github-release' };
  }
  throw codedError('UPDATE_SOURCE_INVALID', '发布源类型不受支持', '检查 updates.releaseSource');
}

function resolveAssetLocation(assetUrl, base) {
  if (base.type === 'file') {
    if (/^file:\/\//i.test(assetUrl)) {
      return { type: 'file', url: validateRemoteUrl(assetUrl, { kind: 'asset' }).toString(), path: localPathFromFileUrl(assetUrl) };
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(assetUrl)) {
      const url = validateRemoteUrl(assetUrl, { kind: 'asset' }).toString();
      return { type: 'url', url };
    }
    if (path.isAbsolute(assetUrl)) throw codedError('UPDATE_ASSET_INVALID', '本地发布清单的资产路径必须是同目录相对路径', '把 zip 与 update-manifest.json 放同一目录并使用文件名');
    const dir = path.resolve(base.dir);
    const file = path.resolve(dir, assetUrl);
    if (!(file === dir || file.startsWith(`${dir}${path.sep}`)) || !assetUrl.toLowerCase().endsWith('.zip')) {
      throw codedError('UPDATE_ASSET_INVALID', '本地发布清单的资产地址越出模拟源目录', '使用同目录的 .zip 文件名');
    }
    return { type: 'file', url: pathToFileURL(file).toString(), path: file };
  }
  const url = validateRemoteUrl(assetUrl, { base: base.url, kind: 'asset', githubOnly: base.githubOnly === true });
  if (base.githubOnly && !/(^|\.)github\.com$|(^|\.)githubusercontent\.com$/i.test(url.hostname)) {
    throw codedError('UPDATE_ASSET_INVALID', 'GitHub Release 的下载资产不在官方 GitHub 域名', '检查正式 Release 资产');
  }
  return { type: 'url', url: url.toString() };
}

function pidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  if (num === process.pid) return true;
  try {
    process.kill(num, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function shortReceipt(journal) {
  if (!journal) return null;
  return {
    txn: journal.txn, kind: journal.kind || 'apply', status: journal.status,
    from: journal.from || '', to: journal.to || '', version: journal.version || journal.to || '',
    code: journal.code || journal.failure?.code || '', error: journal.error || journal.failure?.error || '',
    hint: journal.hint || '', backupId: journal.backupId || (journal.kind === 'rollback' ? journal.sourceTxn : journal.txn) || '',
    verified: journal.verified === true, restored: journal.restored,
    at: journal.finishedAt || journal.updatedAt || journal.startedAt || null,
  };
}

function publicAvailable(available) {
  if (!available) return null;
  return {
    version: available.version, minVersion: available.minVersion, channel: available.channel,
    notes: available.notes, publishedAt: available.publishedAt,
    size: available.asset.size, sha256: available.asset.sha256,
    assetName: available.asset.name, sourceType: available.sourceType || '',
  };
}

/**
 * 创建发行版自更新服务。targetDir 是程序根，stateDir 专用于更新元数据（生产为 STATE_DIR/release-update）。
 */
export function createReleaseUpdateService({
  targetDir, stateDir,
  source = '',
  githubToken = () => '',
  helperPath = DEFAULT_HELPER,
  log = () => {},
  now = () => new Date(),
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  noSpawn = false,
  limits = {},
} = {}) {
  const targetRoot = path.resolve(String(targetDir ?? ''));
  const stateRootPath = path.resolve(String(stateDir ?? ''));
  if (!stateDir) throw new Error('release update service 需要 stateDir');
  const paths = releaseStatePaths(stateRootPath);
  const lim = { ...DEFAULT_LIMITS, ...(limits || {}) };
  const logSafe = (message) => { try { log(String(message)); } catch {} };
  const tokenGetter = () => { try { return String(githubToken() ?? '').trim(); } catch { return ''; } };
  const sourceGetter = () => { try { return typeof source === 'function' ? source() : source; } catch { return ''; } };
  let transient = null; // checking | downloading | verifying
  let progress = null;
  let available = null;
  let memoryState = null; // { state, code, error, hint, checkedAt? }
  let activeAbort = null;
  let cancelRequested = false;
  let disposed = false;

  const statePaths = {
    check: path.join(stateRootPath, 'check.json'),
  };

  function cleanupTxn(txn) {
    if (!isValidTxnId(txn)) return;
    const dir = path.resolve(paths.staging, txn);
    if (dir.startsWith(`${path.resolve(paths.staging)}${path.sep}`)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }

  function readPending() {
    return readJsonSafe(paths.pending);
  }

  function readTransactions() {
    let names = [];
    try { names = fs.readdirSync(paths.transactions).filter((n) => n.endsWith('.json')); } catch { return []; }
    const rows = [];
    for (const name of names) {
      const value = readJsonSafe(path.join(paths.transactions, name));
      if (value && isValidTxnId(value.txn || name.slice(0, -5))) rows.push(value);
    }
    rows.sort((a, b) => String(b.finishedAt || b.updatedAt || b.startedAt || '').localeCompare(String(a.finishedAt || a.updatedAt || a.startedAt || '')));
    return rows;
  }

  function latestTerminal(rows) {
    return rows.find((row) => ['applied', 'rolled-back', 'rollback-failed'].includes(row.status)) || null;
  }

  function pendingPublic(pending, journal) {
    if (!pending) return null;
    return {
      txn: pending.txn, operation: pending.kind === 'rollback' ? 'rollback' : 'update',
      from: pending.from || journal?.from || '', to: pending.to || journal?.to || '',
      sourceTxn: pending.sourceTxn || undefined,
      stagedAt: pending.createdAt || journal?.startedAt || null,
      needRestart: true,
    };
  }

  function sourceInfoNow() {
    const parsed = parseReleaseSource(sourceGetter());
    return { parsed, public: publicSourceInfo(parsed) };
  }

  function stateFromReceipt(journal) {
    if (!journal) return null;
    const failure = journal.failure || {};
    if (journal.status === 'applied') {
      return { state: 'applied', code: 'UPDATE_APPLIED', error: '', hint: '已更新并验证；建议完全重启 DSH 使新版本生效', receipt: true };
    }
    if (journal.status === 'rolled-back') {
      return {
        state: 'rolled-back', code: journal.code || 'UPDATE_ROLLED_BACK',
        error: journal.error || failure.error || `已回滚到 v${journal.from || '?'}`,
        hint: journal.hint || failure.hint || '当前仍是原版本；可重新下载或重试',
      };
    }
    if (journal.status === 'rollback-failed') {
      return { state: 'rollback-failed', code: 'UPDATE_ROLLBACK_FAILED', error: journal.error || '回滚未完成', hint: journal.hint || '备份保留；请按备份编号手动恢复或重试回滚' };
    }
    return null;
  }

  function baseStatus() {
    const install = describeInstall(targetRoot);
    const rows = readTransactions();
    const latest = latestTerminal(rows);
    const pending = readPending();
    const journal = pending?.txn ? readTransaction(stateRootPath, pending.txn) : null;
    const src = sourceInfoNow();
    let state = 'idle';
    let code = 'UPDATE_IDLE';
    let error = '';
    let hint = '';
    let checkedAt = memoryState?.checkedAt || null;

    if (transient === 'checking') {
      state = 'checking'; code = 'UPDATE_CHECKING'; hint = '正在读取官方发布清单…';
    } else if (transient === 'downloading' || transient === 'verifying') {
      state = transient; code = transient === 'downloading' ? 'UPDATE_DOWNLOADING' : 'UPDATE_VERIFYING';
      hint = transient === 'downloading' ? '正在下载更新包…' : '正在校验大小/SHA-256/包内文件…';
    } else if (install.kind === 'git') {
      state = 'dev-workspace'; code = 'UPDATE_DEV_WORKSPACE';
      hint = '开发工作区不自动更新：请用 git pull / 切换分支，并在完全重启 DSH 后验证';
    } else if (pending && !['applied', 'rolled-back', 'rollback-failed'].includes(journal?.status || '')) {
      const active = journal && ['backing-up', 'applying', 'verifying', 'rolling-back', 'failed-apply'].includes(journal.status);
      if (active) {
        state = journal.kind === 'rollback' ? 'rolling-back' : 'applying';
        code = state === 'applying' ? 'UPDATE_APPLYING' : 'UPDATE_ROLLING_BACK';
        hint = '独立更新进程正在处理；请勿强制关机';
      } else {
        state = 'staged';
        code = pending.kind === 'rollback' ? 'UPDATE_ROLLBACK_PENDING_RESTART' : 'UPDATE_PENDING_RESTART';
        hint = pending.kind === 'rollback'
          ? '旧版本备份已就绪，完全退出 DSH 后自动回退'
          : '新版本已下载、校验并暂存；完全退出 DSH 后由独立进程应用';
      }
    } else if (!src.parsed.configured) {
      state = 'unconfigured'; code = 'UPDATE_UNCONFIGURED';
      hint = '尚未配置官方发布源：当前无法检查更新，不代表已是最新';
    } else if (!src.parsed.valid) {
      state = 'error'; code = src.parsed.code || 'UPDATE_SOURCE_INVALID'; error = src.parsed.error || '发布源配置无效'; hint = src.parsed.hint || '检查 updates.releaseSource';
    } else if (install.kind === 'unknown') {
      state = 'blocked'; code = 'UPDATE_INSTALL_UNKNOWN';
      hint = '未检测到安装记录：不自动更新；请使用正式安装器或手动导入发行包';
    } else if (memoryState) {
      ({ state, code, error = '', hint = '' } = memoryState);
    } else if (latest) {
      const derived = stateFromReceipt(latest);
      ({ state, code, error = '', hint = '' } = derived);
    }

    const rollbackCandidates = rows.filter((row) => {
      if (!['applied', 'rollback-failed', 'failed-apply'].includes(row.status)) return false;
      const sourceTxn = row.kind === 'rollback' ? row.sourceTxn : row.txn;
      return Boolean(sourceTxn && fs.existsSync(path.join(paths.backups, sourceTxn, 'manifest.json')));
    });
    const rollbackTarget = rollbackCandidates[0] ? (rollbackCandidates[0].kind === 'rollback' ? rollbackCandidates[0].sourceTxn : rollbackCandidates[0].txn) : '';
    return {
      ok: true,
      kind: 'release-update',
      schemaVersion: 1,
      channel: 'stable',
      state, code, error, hint,
      install: {
        kind: install.kind, evidence: install.evidence, currentVersion: install.version,
        recordedVersion: install.recordedVersion, installId: install.installId,
        installedAt: install.installedAt, source: install.source,
      },
      currentVersion: install.version,
      source: src.public,
      checkedAt,
      available: publicAvailable(available),
      progress: progress ? { ...progress } : null,
      pending: pendingPublic(pending, journal),
      lastResult: shortReceipt(latest),
      history: rows.slice(0, 12).map(shortReceipt),
      rollbackAvailable: Boolean(rollbackTarget) && !pending && !transient,
      rollbackTarget,
      canCheck: install.kind !== 'git',
      canUpdate: install.kind === 'distribution' && src.parsed.configured === true && src.parsed.valid === true,
    };
  }

  function logState(prefix) {
    const s = baseStatus();
    logSafe(`[release-update] ${prefix}: state=${s.state} code=${s.code} version=${s.currentVersion || '?'}`);
  }

  function refuseDev() {
    memoryState = null;
    logState('拒绝：开发工作区');
    return baseStatus();
  }

  function precheckInstall() {
    const install = describeInstall(targetRoot);
    if (install.kind === 'git') return { refuse: 'dev-workspace' };
    const src = sourceInfoNow();
    if (!src.parsed.configured) return { refuse: 'unconfigured', source: src.parsed };
    if (!src.parsed.valid) return { refuse: 'invalid-source', source: src.parsed };
    if (install.kind !== 'distribution') return { refuse: 'unknown-install', source: src.parsed };
    return { install, source: src.parsed };
  }

  async function check() {
    if (transient === 'downloading' || transient === 'verifying') return baseStatus();
    const pending = readPending();
    if (pending) return baseStatus();
    const gate = precheckInstall();
    if (gate.refuse === 'dev-workspace') return refuseDev();
    if (gate.refuse === 'unconfigured') { memoryState = null; available = null; return baseStatus(); }
    if (gate.refuse === 'invalid-source') {
      memoryState = { state: 'error', code: gate.source.code || 'UPDATE_SOURCE_INVALID', error: gate.source.error || '发布源配置无效', hint: gate.source.hint || '检查 updates.releaseSource', checkedAt: nowIso(now) };
      return baseStatus();
    }
    if (gate.refuse === 'unknown-install') { memoryState = null; available = null; return baseStatus(); }
    transient = 'checking'; progress = null; memoryState = null; available = null;
    try {
      const fetched = await fetchReleaseManifestFromSource(gate.source, {
        fetchImpl, githubToken: tokenGetter(), limits: lim, timeoutMs: lim.requestTimeoutMs,
      });
      const manifest = normalizeReleaseManifest(fetched.raw);
      if (manifest.asset.size > lim.maxZipBytes) throw codedError('UPDATE_ASSET_TOO_LARGE', '发布包超过允许的最大大小', '检查发布清单或联系发布方');
      const location = resolveAssetLocation(manifest.asset.url, fetched.base);
      const current = gate.install.version;
      if (!isValidInstallVersion(current)) throw codedError('UPDATE_INSTALL_VERSION_INVALID', '当前 package.json 版本号无法比较', '重新运行正式安装器');
      const checkedAt = nowIso(now);
      if (compareReleaseVersions(current, manifest.minVersion) < 0) {
        memoryState = { state: 'blocked', code: 'UPDATE_MIN_VERSION', error: `当前 v${current} 低于可升级的最低版本 v${manifest.minVersion}`, hint: '请使用完整发行包按安装说明升级，或先升级到中间版本', checkedAt };
      } else if (compareReleaseVersions(manifest.version, current) > 0) {
        available = { ...manifest, asset: { ...manifest.asset, url: location.url, path: location.path || '' }, sourceType: fetched.manifestOrigin, resolvedAt: checkedAt };
        memoryState = { state: 'available', code: 'UPDATE_AVAILABLE', error: '', hint: `有新版 v${manifest.version} 可下载（当前 v${current}）`, checkedAt };
      } else {
        available = null;
        memoryState = {
          state: 'up-to-date', code: 'UPDATE_UP_TO_DATE', error: '',
          hint: compareReleaseVersions(manifest.version, current) < 0 ? `本地 v${current} 高于正式发布 v${manifest.version}` : `已是最新正式版（v${current}）`,
          checkedAt,
        };
      }
    } catch (error) {
      available = null;
      const code = error?.code && /^UPDATE_[A-Z0-9_-]+$/.test(error.code) ? error.code : 'UPDATE_CHECK_FAILED';
      memoryState = {
        state: code === 'UPDATE_ABORTED' ? 'idle' : 'error', code,
        error: String(error?.message ?? '检查更新失败').replace(targetRoot, '<target>').slice(0, 300),
        hint: String(error?.hint ?? '稍后重试；当前安装未改变').slice(0, 300),
        checkedAt: nowIso(now),
      };
    } finally {
      transient = null;
    }
    logState('检查完成');
    return baseStatus();
  }

  function spawnReleaseHelper(pendingTxn, kind) {
    if (noSpawn) return { spawned: false, reason: 'disabled-for-test' };
    if (!fs.existsSync(helperPath)) return { spawned: false, code: 'UPDATE_HELPER_MISSING' };
    try {
      const child = spawnImpl(process.execPath, [helperPath, '--pending', paths.pending, '--target', targetRoot, '--state-dir', stateRootPath], {
        detached: true, stdio: 'ignore', windowsHide: true, cwd: stateRootPath,
        env: helperSpawnEnv(process.execPath, process.env),
      });
      child.on?.('error', (error) => logSafe(`[release-update] helper 启动失败（code=${String(error?.code || 'spawn')}，txn=${pendingTxn}）`));
      child.unref?.();
      logSafe(`[release-update] 已排队 ${kind}（txn=${pendingTxn}），等待 DSH 完全退出后由独立进程应用`);
      return { spawned: true, pid: child.pid };
    } catch (error) {
      logSafe(`[release-update] helper 启动异常（code=${String(error?.code || 'spawn')}，txn=${pendingTxn}）`);
      return { spawned: false, code: 'UPDATE_HELPER_SPAWN_FAILED' };
    }
  }

  async function download() {
    if (transient) return baseStatus();
    const pending = readPending();
    if (pending) return baseStatus();
    const gate = precheckInstall();
    if (gate.refuse === 'dev-workspace') return refuseDev();
    if (gate.refuse) {
      if (gate.refuse === 'invalid-source') return check();
      return baseStatus();
    }
    if (!available || memoryState?.state !== 'available') {
      const checked = await check();
      if (checked.state !== 'available' || !available) return checked;
    }
    if (available.version && gate.install.version && compareReleaseVersions(available.version, gate.install.version) <= 0) {
      memoryState = { state: 'up-to-date', code: 'UPDATE_NOT_AVAILABLE', hint: '当前已不早于发布版本，无需下载', checkedAt: nowIso(now) };
      return baseStatus();
    }
    const stamp = nowOf(now).toISOString().replace(/[-:.]/g, '').slice(0, 14);
    const txn = `rel-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
    if (!isValidTxnId(txn)) throw new Error('生成的事务 id 非法');
    const stagingDir = path.join(paths.staging, txn);
    const payloadDir = path.join(stagingDir, 'payload');
    const zipPath = path.join(stagingDir, 'package.zip');
    const manifestForDownload = available;
    cancelRequested = false;
    activeAbort = new AbortController();
    transient = 'downloading'; memoryState = null;
    progress = { phase: 'downloading', received: 0, total: manifestForDownload.asset.size, percent: 0 };
    let staged = false;
    try {
      const abortSignal = activeAbort.signal;
      await downloadToFile(manifestForDownload.asset.url, zipPath, {
        fetchImpl, signal: abortSignal, expectedBytes: manifestForDownload.asset.size,
        maxBytes: lim.maxZipBytes, timeoutMs: lim.downloadTimeoutMs,
        onProgress: (p) => { progress = { phase: 'downloading', ...p }; },
      });
      if (cancelRequested || abortSignal.aborted) throw codedError('UPDATE_ABORTED', '下载已取消', '可以重新检查更新');
      let stat;
      try { stat = fs.statSync(zipPath); } catch { throw codedError('UPDATE_FS', '下载文件不见了', '检查磁盘后重试'); }
      if (stat.size !== manifestForDownload.asset.size) {
        throw codedError('UPDATE_SIZE_MISMATCH', `安装包大小不符：清单 ${manifestForDownload.asset.size} 字节，实际 ${stat.size} 字节`, '包可能被篡改或下载不完整：已丢弃暂存，当前安装不变');
      }
      transient = 'verifying';
      progress = { phase: 'verifying', received: stat.size, total: stat.size, percent: 100 };
      const digest = sha256File(zipPath);
      if (digest !== manifestForDownload.asset.sha256) {
        throw codedError('UPDATE_SHA256_MISMATCH', '安装包 SHA-256 与发布清单不一致', '包被改过或下载损坏：已丢弃暂存，当前安装不变；请重新下载');
      }
      let zip;
      try { zip = inspectZip(fs.readFileSync(zipPath), { maxZipBytes: lim.maxZipBytes, maxTotalBytes: lim.maxTotalBytes, maxEntries: lim.maxFiles, maxEntryBytes: lim.maxTotalBytes }); } catch (error) {
        const zipCode = String(error?.code || 'ZIP_CORRUPT');
        const mapped = ['ZIP_TRAVERSAL', 'ZIP_SYMLINK', 'ZIP_BOMB', 'ZIP_UNSAFE_PATH', 'ZIP_DUPLICATE', 'ZIP_ENCRYPTED'].includes(zipCode) ? 'UPDATE_ZIP_UNSAFE' : 'UPDATE_ZIP_INVALID';
        throw codedError(mapped, `安装包 zip 校验失败（${zipCode}）：${String(error?.message ?? '').slice(0, 160)}`, mapped === 'UPDATE_ZIP_UNSAFE' ? '压缩包包含不安全路径/链接/异常压缩比：已拒绝并丢弃暂存，当前安装不变' : '压缩包损坏或不完整：已丢弃暂存，当前安装不变');
      }
      fs.mkdirSync(payloadDir, { recursive: true });
      for (const file of zip.files) {
        const dst = path.resolve(payloadDir, ...file.name.split('/'));
        if (!dst.startsWith(`${path.resolve(payloadDir)}${path.sep}`)) throw codedError('UPDATE_ZIP_UNSAFE', '解压目标越界', '已拒绝该安装包');
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, file.data, { flag: 'wx' });
      }
      let plan;
      try { plan = loadPayloadPlan(payloadDir, { expectedVersion: manifestForDownload.version, limits: { maxFiles: lim.maxFiles, maxTotalBytes: lim.maxTotalBytes } }); } catch (error) {
        throw codedError(error?.code || 'UPDATE_BAD_PAYLOAD', String(error?.message ?? '包内清单/文件校验失败').slice(0, 240), '包不完整或清单不一致：已丢弃暂存，当前安装不变');
      }
      const packageMeta = readJsonSafe(path.join(payloadDir, 'release', 'update-manifest.json'));
      if (packageMeta && (String(packageMeta.version) !== manifestForDownload.version || (packageMeta.channel && packageMeta.channel !== 'stable'))) {
        throw codedError('UPDATE_VERSION_MISMATCH', '包内版本元数据与外部发布清单不一致', '已丢弃暂存；联系发布方或等待修复后的正式发布');
      }
      const createdAt = nowIso(now);
      const pendingPayload = {
        schemaVersion: RELEASE_TXN_SCHEMA_VERSION, kind: 'release', txn,
        from: String(gate.install.version), to: manifestForDownload.version,
        assetSha256: manifestForDownload.asset.sha256, packageSize: manifestForDownload.asset.size,
        waitPid: process.pid, createdAt,
      };
      writeJsonAtomic(paths.pending, pendingPayload);
      try { fs.rmSync(paths.pendingStarted, { force: true }); } catch {}
      staged = true;
      available = null;
      progress = { phase: 'staged', received: stat.size, total: stat.size, percent: 100 };
      memoryState = { state: 'staged', code: 'UPDATE_PENDING_RESTART', error: '', hint: '新版本已下载、校验并暂存；完全退出 DSH 后由独立进程应用', checkedAt: createdAt };
      const spawned = spawnReleaseHelper(txn, 'update');
      if (!spawned.spawned && !noSpawn) {
        memoryState = { state: 'staged', code: 'UPDATE_HELPER_MISSING', error: spawned.reason || '更新助手没有启动', hint: '待完全退出并重新打开 DSH 时恢复；若仍不生效请重新下载', checkedAt: createdAt };
      }
      transient = null;
      activeAbort = null;
      logState('暂存完成');
      return baseStatus();
    } catch (error) {
      if (!staged) cleanupTxn(txn);
      const aborted = cancelRequested || error?.code === 'UPDATE_ABORTED';
      if (aborted) {
        memoryState = { state: 'idle', code: 'UPDATE_CANCELLED', error: '', hint: '下载已取消；暂存已清理，当前安装不变', checkedAt: null };
      } else {
        const rawCode = String(error?.code || 'UPDATE_DOWNLOAD_FAILED');
        let code = rawCode;
        let state = 'error';
        if (code === 'UPDATE_SHA256_MISMATCH' || code === 'UPDATE_SIZE_MISMATCH' || code.startsWith('UPDATE_ZIP_') || code.startsWith('UPDATE_BAD_') || code === 'UPDATE_PROTECTED_PATH' || code === 'UPDATE_UNSAFE_PATH' || code === 'UPDATE_WRONG_PACKAGE' || code === 'UPDATE_VERSION_MISMATCH' || code === 'UPDATE_PAYLOAD_MISSING' || code === 'UPDATE_PAYLOAD_UNSAFE' || code === 'UPDATE_STAGING_HASH_MISMATCH' || code === 'UPDATE_TOO_LARGE') state = 'failed-verify';
        if (/^ZIP_/.test(code)) { code = 'UPDATE_ZIP_INVALID'; state = 'failed-verify'; }
        memoryState = {
          state, code,
          error: String(error?.message ?? '下载/校验失败').replace(targetRoot, '<target>').slice(0, 300),
          hint: String(error?.hint ?? '暂存已清理，当前安装不变；稍后重试').slice(0, 300),
          checkedAt: null,
        };
      }
      progress = null;
      transient = null;
      activeAbort = null;
      logState(`下载/校验未完成（cancelled=${aborted}）`);
      return baseStatus();
    } finally {
      activeAbort = null;
      transient = null;
      if (!staged) progress = null;
    }
  }

  function cancel() {
    const pending = readPending();
    if (transient === 'downloading' || transient === 'verifying') {
      cancelRequested = true;
      try { activeAbort?.abort(); } catch {}
      return baseStatus();
    }
    if (pending && pending.kind === 'release') {
      const journal = readTransaction(stateRootPath, pending.txn);
      if (journal && ['applying', 'verifying', 'backing-up', 'rolling-back'].includes(journal.status)) {
        memoryState = { state: 'applying', code: 'UPDATE_CANCEL_TOO_LATE', error: '更新已经进入应用阶段，不能取消', hint: '等待完成；失败会自动回滚', checkedAt: nowIso(now) };
        return baseStatus();
      }
      try {
        fs.rmSync(paths.pending, { force: true });
        fs.rmSync(paths.pendingStarted, { force: true });
      } catch {}
      cleanupTxn(pending.txn);
      memoryState = { state: 'idle', code: 'UPDATE_CANCELLED', error: '', hint: '待应用的更新已取消；暂存已清理，当前安装不变', checkedAt: null };
      logSafe(`[release-update] 已取消待应用更新（txn=${pending.txn}）`);
      return baseStatus();
    }
    return baseStatus();
  }

  function rollback({ txn = '' } = {}) {
    if (transient) return baseStatus();
    if (readPending()) return baseStatus();
    const install = describeInstall(targetRoot);
    if (install.kind === 'git') return refuseDev();
    if (install.kind !== 'distribution') return baseStatus();
    const rows = readTransactions();
    let target = null;
    const wanted = String(txn || '').trim();
    if (wanted) {
      if (!isValidTxnId(wanted)) {
        memoryState = { state: 'error', code: 'UPDATE_BAD_TXN', error: '回滚事务编号不合法', hint: '从更新历史里选择要回退的更新', checkedAt: nowIso(now) };
        return baseStatus();
      }
      target = rows.find((row) => row.txn === wanted) || null;
      if (!target) {
        memoryState = { state: 'error', code: 'UPDATE_ROLLBACK_NOT_FOUND', error: '找不到这个更新事务', hint: '只能回滚本安装目录记录过的已应用更新', checkedAt: nowIso(now) };
        return baseStatus();
      }
    } else {
      target = rows.find((row) => ['applied', 'rollback-failed', 'failed-apply'].includes(row.status)) || null;
    }
    if (!target) {
      memoryState = { state: 'error', code: 'UPDATE_NOTHING_TO_ROLLBACK', error: '没有可回滚的已应用更新', hint: '只有通过本引擎成功应用且备份仍保留的更新可以回滚', checkedAt: nowIso(now) };
      return baseStatus();
    }
    const sourceTxn = target.kind === 'rollback' ? target.sourceTxn : target.txn;
    const backup = sourceTxn && isValidTxnId(sourceTxn) ? readJsonSafe(path.join(paths.backups, sourceTxn, 'manifest.json')) : null;
    if (!backup) {
      memoryState = { state: 'error', code: 'UPDATE_NO_BACKUP', error: '这个更新没有可用备份', hint: '备份可能已被清理；只能手动安装旧版', checkedAt: nowIso(now) };
      return baseStatus();
    }
    if (target.status === 'applied' && String(install.version).replace(/^v/i, '') !== String(backup.to).replace(/^v/i, '')) {
      memoryState = { state: 'error', code: 'UPDATE_ROLLBACK_VERSION', error: '当前版本已经变化，不能直接回退这次更新', hint: '请按当前版本手动安装对应发行包', checkedAt: nowIso(now) };
      return baseStatus();
    }
    const stamp = nowOf(now).toISOString().replace(/[-:.]/g, '').slice(0, 14);
    const newTxn = `rb-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
    const payload = {
      schemaVersion: RELEASE_TXN_SCHEMA_VERSION, kind: 'rollback', txn: newTxn, sourceTxn,
      from: String(install.version || backup.to), to: String(backup.from),
      waitPid: process.pid, createdAt: nowIso(now),
    };
    writeJsonAtomic(paths.pending, payload);
    try { fs.rmSync(paths.pendingStarted, { force: true }); } catch {}
    memoryState = { state: 'staged', code: 'UPDATE_ROLLBACK_PENDING_RESTART', error: '', hint: '旧版本备份已就绪；完全退出 DSH 后自动回退并验证', checkedAt: payload.createdAt };
    spawnReleaseHelper(newTxn, 'rollback');
    logState('已排队手动回滚');
    return baseStatus();
  }

  function recoverOnStartup({ spawn: allowSpawn = true } = {}) {
    let changed = false;
    const pending = readPending();
    if (pending) {
      const txn = String(pending.txn || '');
      if (!isValidTxnId(txn) || pending.schemaVersion !== RELEASE_TXN_SCHEMA_VERSION || !['release', 'rollback'].includes(pending.kind)) {
        try { fs.rmSync(paths.pending, { force: true }); fs.rmSync(paths.pendingStarted, { force: true }); } catch {}
        changed = true;
        logSafe('[release-update] 启动恢复：丢弃损坏的 pending 文件');
      } else {
        const journal = readTransaction(stateRootPath, txn);
        if (journal && ['applied', 'rolled-back', 'rollback-failed'].includes(journal.status)) {
          try { fs.rmSync(paths.pending, { force: true }); fs.rmSync(paths.pendingStarted, { force: true }); } catch {}
          if (journal.status !== 'rollback-failed') cleanupTxn(txn);
          changed = true;
        } else if (journal && !['backing-up', 'applying', 'verifying', 'rolling-back', 'failed-apply'].includes(journal.status)) {
          // 未知状态：不猜，留下证据等待人工处理。
          logSafe(`[release-update] 启动恢复：事务状态无法识别（txn=${txn}），不改动目标`);
        } else if (journal) {
          const helperPid = journal.helperPid || readJsonSafe(paths.pendingStarted)?.pid;
          if (helperPid && pidAlive(helperPid) && Number(helperPid) !== process.pid) {
            // helper 仍在独立进程里运行，不能和它抢写目标。
          } else {
            recoverInterruptedTransaction({ targetDir: targetRoot, stateRoot: stateRootPath, txn, log: logSafe, now });
            changed = true;
          }
        } else {
          const started = readJsonSafe(paths.pendingStarted);
          if (started?.pid && pidAlive(started.pid) && Number(started.pid) !== process.pid) {
            // 独立 helper 已起且仍在等待本宿主退出前的旧 pid：本轮启动不重复拉起。
          } else if (detectInstallKind(targetRoot) === 'git' || detectInstallKind(targetRoot) !== 'distribution') {
            // 启动恢复也拒绝写开发工作区/无凭证目录；只留失败回执并清掉不可应用的 pending。
            const code = detectInstallKind(targetRoot) === 'git' ? 'UPDATE_DEV_WORKSPACE' : 'UPDATE_INSTALL_UNKNOWN';
            const at = nowIso(now);
            const receipt = {
              schemaVersion: RELEASE_TXN_SCHEMA_VERSION, txn, kind: pending.kind, status: 'rolled-back',
              code, error: '启动恢复拒绝写入开发工作区/无安装记录的目录', hint: '未改动目标；开发工作区请用 git，安装版请重新运行正式安装器',
              from: pending.from || '', to: pending.to || '', restored: false, recovered: true,
              startedAt: at, updatedAt: at, finishedAt: at,
            };
            try { writeJsonAtomic(transactionFile(stateRootPath, txn), receipt); } catch {}
            try { fs.rmSync(paths.pending, { force: true }); fs.rmSync(paths.pendingStarted, { force: true }); } catch {}
            cleanupTxn(txn);
            changed = true;
            logSafe(`[release-update] 启动恢复拒绝写入（code=${code}，txn=${txn}）`);
          } else {
            // 上次 helper 没真正启动：改 waitPid 为当前宿主，重新排队。
            if (allowSpawn && !noSpawn) {
              try {
                const next = { ...pending, waitPid: process.pid, resumedAt: nowIso(now) };
                writeJsonAtomic(paths.pending, next);
                fs.rmSync(paths.pendingStarted, { force: true });
                spawnReleaseHelper(txn, pending.kind);
                changed = true;
              } catch { logSafe(`[release-update] 启动恢复重新排队失败（txn=${txn}）`); }
            }
          }
        }
      }
    }
    // 扫描没有 pending 的僵尸运行中事务（例如 pending 被手删/写坏，但目标已被部分覆盖）。
    for (const journal of readTransactions()) {
      if (!['backing-up', 'applying', 'verifying', 'rolling-back', 'failed-apply'].includes(journal.status)) continue;
      if (pending && pending.txn === journal.txn) continue;
      const helperPid = journal.helperPid;
      if (helperPid && pidAlive(helperPid) && Number(helperPid) !== process.pid) continue;
      recoverInterruptedTransaction({ targetDir: targetRoot, stateRoot: stateRootPath, txn: journal.txn, log: logSafe, now });
      changed = true;
    }
    if (changed) logState('启动恢复完成');
    return { changed, status: baseStatus() };
  }

  function dispose() {
    disposed = true;
    try { activeAbort?.abort(); } catch {}
  }

  return {
    check, download, apply: download, cancel, rollback, status: baseStatus, recoverOnStartup, dispose,
    // 供路由/诊断判断，不暴露内部路径。
    isDisposed: () => disposed,
  };
}
