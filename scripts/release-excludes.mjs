// 发布排除表的**单一来源**：release-manifest、release-build、发布边界门禁都读这里。
//
// 规则：进不了发布包的东西只有两类——
//   ① 某台机器上的个人数据（配置/状态/角色/记忆/日志/备份/缓存）；
//   ② 构建/依赖/临时目录（node_modules、.git、dist、release 等）。
// 新增数据目录时：先加到 src/data-inventory.js，再来这里确认被排除，最后跑
// `node scripts/test-release-data-boundary.mjs`。
export const EXCLUDE_DIRS = new Set([
  'state', 'backups', 'node_modules', '.git', 'logs', 'staging', 'pet', 'characters',
  // P16：用户数据根（程序目录下的 data/）；搬迁临时目录按前缀在 filterTracked 里排除。
  'data',
  'voice-packs', 'dist', 'release', 'tmp-update', 'uploads', 'models', 'coverage', 'playwright-report', 'test-results',
  // 内容/个人数据目录：不进公开镜像，也不进清单（它们不是"我们的代码文件"）
  'roles', 'assets', 'audio', 'pet', 'characters', 'examples',
]);

/** 只在仓库根排除的目录：`video/` 是运行时产物；`tools/lib/video/` 是代码，必须发。 */
export const EXCLUDE_ROOT_DIRS = new Set(['video']);

export const EXCLUDE_FILES = new Set([
  'config.json', 'bili.config.json', 'updates-pending.json',
  // P16：数据被搬到别处时程序根留下的门牌号。
  'data-location.txt',
  '.installed-meta.json', '.installed-manifest.json',
  // P77-S2：发行版安装记录只属于本机，不进包也不能被更新覆盖。
  '.genzai-install.json',
  // 本机诊断产物，不属于发布内容
  'obs-diag.json',
]);

/** 某些路径无论在哪一层都要排除（目前只有清单自身）。 */
export const EXCLUDE_PATHS = new Set([
  'release/install-manifest.json',
]);

/**
 * P78-S2：内部台账不进**用户发行包**（与 `scripts/public-tree.config.mjs` 的
 * INTERNAL_DOCS / INTERNAL_DOC_PREFIXES 同口径）。
 *
 * 为什么：发行 zip 是给最终用户下载的，里面不该有主人原话（DECISIONS）、轮次台账（ROUNDS）、
 * 会话交接（SESSION-BRIEF）、会变的数字（PROJECT-STATE）、验收清单（ACCEPTANCE）、
 * 内部速度记录（DEV-SPEED），也不该有逐案例（docs/cases/**）与历史归档（docs/archive/**）。
 * 它们在 git 里保留（开发/追溯用），只是不进包。
 * 注意：这些文件仍被 `filterTracked` 排除在 install-manifest.files 之外，所以包内/包外清单一致。
 */
export const EXCLUDE_DOC_FILES = new Set([
  'docs/DECISIONS.md',
  'docs/ROUNDS.md',
  'docs/SESSION-BRIEF.md',
  'docs/PROJECT-STATE.md',
  'docs/ACCEPTANCE.md',
  'docs/DEV-SPEED.md',
]);
export const EXCLUDE_DOC_PREFIXES = ['docs/cases/', 'docs/archive/'];

/**
 * P77-S2：安装器/自更新执行器属于发行包，但 dist/ 的其他运行产物与 release/ 的其他文件仍排除。
 * release/install-manifest.json 不在 files 哈希表里（自引用），由 release-build 在打 zip 时从
 * HEAD 生成内容并作为包内文件放入；它仍由 EXCLUDE_PATHS 排除在 manifest.files 之外。
 */
export const INCLUDE_FILES = new Set(['dist/README.md', 'release/README.md']);
export const INCLUDE_PREFIXES = ['dist/installer/'];

const TEMP_TOP_DIR = /^\.tmp-|^\.cache$|^_work$/;
const SECRET_FILE = /(?:^\.env(?:\.|$)|\.(?:pem|key|p12|pfx|keystore|jks|log)$|^id_(?:rsa|ed25519)(?:\.|$)|^credentials?\.json$|^secrets?\.json$)/i;

export function isPublishIncludedPath(rel) {
  const text = String(rel ?? '');
  return INCLUDE_FILES.has(text) || INCLUDE_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/** 返回该相对路径是否应进入发行清单/发行 zip（单一规则）。 */
export function isReleasePathAllowed(rel) {
  const text = String(rel ?? '').replace(/\\/g, '/');
  if (!text || text.startsWith('/') || /^[A-Za-z]:/.test(text)) return false;
  const parts = text.split('/');
  if (!parts.every(Boolean) || parts.some((part) => part === '.' || part === '..')) return false;
  const included = isPublishIncludedPath(text);
  if (!included) {
    if (EXCLUDE_ROOT_DIRS.has(parts[0])) return false;
    if (TEMP_TOP_DIR.test(parts[0])) return false;
    if (parts.some((part) => EXCLUDE_DIRS.has(part)
      || part.startsWith('data.partial-') || part.startsWith('data.unused-')
      || part.startsWith('state.pre-migration-') || part.startsWith('surfcore.pre-migration-'))) return false;
    if (EXCLUDE_FILES.has(parts[parts.length - 1])) return false;
    if (EXCLUDE_PATHS.has(text)) return false;
    // P78-S2：内部台账/逐案例/归档不进用户发行包（git 里保留）。
    if (EXCLUDE_DOC_FILES.has(text) || EXCLUDE_DOC_PREFIXES.some((prefix) => text.startsWith(prefix))) return false;
    if (SECRET_FILE.test(parts[parts.length - 1])) return false;
  }
  return true;
}

/**
 * 过滤 `git ls-tree` 的输出：保留可发布文件。
 * @param {string[]} list 仓库相对的 posix 路径
 * @returns {string[]}
 */
export function filterTracked(list) {
  return (Array.isArray(list) ? list : []).filter((rel) => isReleasePathAllowed(rel));
}
