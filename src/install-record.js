/**
 * @file src/install-record.js
 * @role 发行版安装记录 / 安装形态唯一判定（P77-S2）
 * @exports INSTALL_RECORD_FILE, LEGACY_INSTALL_META_FILE, INSTALL_RECORD_SCHEMA_VERSION,
 *          isValidInstallVersion, readInstallRecord, writeInstallRecord,
 *          detectInstallKind, describeInstall, isProtectedUserPath
 * @depends node:fs, node:path, node:crypto
 * @note 只读判定优先 .git（开发工作区永远第一）；安装记录只写程序目录自身，不进 data/；
 *       更新执行器对受保护用户路径白名单式拒绝，见 isProtectedUserPath。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const INSTALL_RECORD_FILE = '.genzai-install.json';
export const LEGACY_INSTALL_META_FILE = '.installed-meta.json';
export const INSTALL_RECORD_SCHEMA_VERSION = 1;

const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const INSTALL_ID_RE = /^[A-Za-z0-9._-]{8,80}$/;
const RESERVED_WINDOWS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function isValidInstallVersion(value) {
  return VERSION_RE.test(String(value ?? '').trim());
}

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function normalizeSource(value) {
  if (typeof value === 'string') return value.trim().slice(0, 120);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    // 只保存可公开的来源标识，不把本机绝对路径写进安装记录。
    const kind = String(value.kind ?? value.type ?? '').trim().slice(0, 60);
    const name = String(value.name ?? value.id ?? '').trim().slice(0, 80);
    if (kind || name) return kind && name ? `${kind}:${name}` : (kind || name);
  }
  return '';
}

/**
 * 读取并校验新安装记录。坏 JSON / 缺字段 / 路径字符不合规 → null（不当凭证）。
 */
export function readInstallRecord(dir) {
  const raw = readJson(path.join(String(dir ?? ''), INSTALL_RECORD_FILE));
  if (!raw) return null;
  if (raw.schemaVersion !== INSTALL_RECORD_SCHEMA_VERSION) return null;
  const installId = String(raw.installId ?? '').trim();
  const version = String(raw.version ?? '').trim().replace(/^v/i, '');
  const installedAt = String(raw.installedAt ?? '').trim();
  const source = normalizeSource(raw.source);
  if (!INSTALL_ID_RE.test(installId) || !isValidInstallVersion(version)) return null;
  if (!installedAt || Number.isNaN(Date.parse(installedAt)) || !source) return null;
  return {
    schemaVersion: INSTALL_RECORD_SCHEMA_VERSION,
    installId,
    version,
    installedAt,
    updatedAt: String(raw.updatedAt ?? installedAt),
    source,
    channel: String(raw.channel ?? 'stable').trim() === 'stable' ? 'stable' : 'stable',
  };
}

/**
 * 写/刷新安装记录。已有合法记录时保留 installId 与 installedAt（幂等），只刷新版本/时间；
 * 开发工作区（.git 优先）拒绝写，避免把源码仓库误标成发行版。
 */
export function writeInstallRecord(dir, { version, source = 'release-installer', now = new Date() } = {}) {
  const base = path.resolve(String(dir ?? ''));
  if (fs.existsSync(path.join(base, '.git'))) {
    const error = new Error('开发工作区不写发行版安装记录');
    error.code = 'UPDATE_DEV_WORKSPACE';
    throw error;
  }
  const normalizedVersion = String(version ?? '').trim().replace(/^v/i, '');
  if (!isValidInstallVersion(normalizedVersion)) {
    const error = new Error('安装记录的版本号不合法');
    error.code = 'INSTALL_RECORD_BAD_VERSION';
    throw error;
  }
  const normalizedSource = normalizeSource(source);
  if (!normalizedSource) {
    const error = new Error('安装记录缺少来源');
    error.code = 'INSTALL_RECORD_BAD_SOURCE';
    throw error;
  }
  const stamp = (now instanceof Date ? now : new Date(now)).toISOString();
  const previous = readInstallRecord(base);
  const record = {
    schemaVersion: INSTALL_RECORD_SCHEMA_VERSION,
    installId: previous?.installId || crypto.randomUUID(),
    version: normalizedVersion,
    installedAt: previous?.installedAt || stamp,
    updatedAt: stamp,
    source: previous?.source && normalizedSource === 'release-update' ? normalizedSource : normalizedSource,
    channel: 'stable',
  };
  // 如果已有记录但本次没传具体来源，保留原来源而不是覆盖为空；仍保证 source 非空。
  if (!record.source) record.source = previous?.source || 'release-installer';
  const target = path.join(base, INSTALL_RECORD_FILE);
  const temp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temp, target);
  return record;
}

/**
 * 唯一安装形态判定：git（.git 文件或目录，含 worktree）优先 → distribution（新记录或旧 meta）→ unknown。
 * @returns {'git'|'distribution'|'unknown'}
 */
export function detectInstallKind(dir) {
  const base = path.resolve(String(dir ?? ''));
  try {
    if (!fs.statSync(base).isDirectory()) return 'unknown';
  } catch {
    return 'unknown';
  }
  // .git 可以是目录，也可以是 git worktree 的 .git 文件；存在即按开发工作区处理，不论是否干净。
  if (fs.existsSync(path.join(base, '.git'))) return 'git';
  if (readInstallRecord(base)) return 'distribution';
  const legacy = readJson(path.join(base, LEGACY_INSTALL_META_FILE));
  if (legacy && typeof legacy.version === 'string' && legacy.version.trim()) return 'distribution';
  return 'unknown';
}

export function readLegacyInstallMeta(dir) {
  const raw = readJson(path.join(String(dir ?? ''), LEGACY_INSTALL_META_FILE));
  if (!raw || typeof raw.version !== 'string' || !raw.version.trim()) return null;
  return raw;
}

/**
 * 给状态/安装器/诊断用的只读摘要；不返回绝对路径。
 */
export function describeInstall(dir) {
  const kind = detectInstallKind(dir);
  const record = readInstallRecord(dir);
  const legacy = readLegacyInstallMeta(dir);
  let packageVersion = '';
  try {
    const pkg = readJson(path.join(String(dir ?? ''), 'package.json'));
    packageVersion = String(pkg?.version ?? '').trim();
  } catch {}
  let installedVersion = packageVersion || String(legacy?.version ?? '').trim() || '';
  if (!installedVersion && kind === 'distribution' && record?.version) installedVersion = record.version;
  return {
    kind,
    evidence: kind === 'git' ? 'dot-git' : (record ? 'install-record' : (legacy ? 'legacy-installed-meta' : 'none')),
    version: installedVersion,
    recordedVersion: record?.version || String(legacy?.version ?? '').trim() || '',
    installId: record?.installId || '',
    installedAt: record?.installedAt || String(legacy?.at ?? '').trim() || '',
    source: record?.source || '',
    record,
  };
}

const PROTECTED_SEGMENTS = new Set([
  '.git', 'node_modules', 'data', 'state', 'logs', 'log', 'backups', 'backup', 'staging',
  'characters', 'roles', 'uploads', 'voice-packs', 'pet', 'models', 'models-cache', 'cache', '_work',
]);
const PROTECTED_BASENAMES = new Set([
  'config.json', 'bili.config.json', 'bridge.json', 'config.toml', 'config.local.json',
  'data-location.txt', 'updates-pending.json', '.installed-meta.json', '.installed-manifest.json',
  '.genzai-install.json', INSTALL_RECORD_FILE, 'debug.log',
  'secrets.json', 'secret.json', 'credentials.json', 'credential.json', 'id_rsa', 'id_ed25519',
]);
const PROTECTED_EXTENSIONS = new Set(['.log', '.pem', '.key', '.p12', '.pfx', '.keystore', '.jks']);

/**
 * 更新执行器绝不覆盖/删除的用户数据或运行期路径。rel 必须是包内 POSIX 相对路径；
 * 不确定/绝对/含 .. 的路径按受保护处理（fail-closed）。
 */
export function isProtectedUserPath(rel) {
  const raw = String(rel ?? '');
  if (!raw || raw.includes('\0') || raw.includes('\\') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return true;
  const parts = raw.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[ .]$/.test(part) || /[<>:"|?*\x00-\x1f]/.test(part))) return true;
  const lower = parts.map((part) => part.toLowerCase());
  if (parts.some((part) => RESERVED_WINDOWS.test(part))) return true;
  if (lower.some((part) => PROTECTED_SEGMENTS.has(part))) return true;
  const base = lower[lower.length - 1];
  if (PROTECTED_BASENAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (PROTECTED_EXTENSIONS.has(path.extname(base))) return true;
  return false;
}
