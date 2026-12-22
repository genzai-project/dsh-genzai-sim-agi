#!/usr/bin/env node
// @domain release
/**
 * 公开树「进 / 不进 / 怎么洗」的**单一真源**（P78-S1）。
 *
 * 谁读它：
 *   · `scripts/public-tree.mjs` —— 从 `git ls-tree -r HEAD` 过滤、复制、清洗、出清单；
 *   · `scripts/test-public-tree.mjs` —— 扫导出树 / 公开仓库，用同一套禁入规则和豁免表；
 *   · 公开 CI（`.github/workflows/public-ci.yml`）—— 在公开仓库里跑 `test-public-tree.mjs`。
 *
 * 三条边界（改这里之前先想清楚）：
 *   1. **白名单优先，默认不进**：只有下面列出的根文件 / 目录前缀能进公开树；其余一律不进。
 *      公开仓库是「发布快照」，不是开发仓库的镜像，宁少勿多。
 *   2. **个人数据 / 密钥 / 素材永不进**：`data/`、`state/`、`config.json`、`assets/`、`roles/`、
 *      `examples/`、`_work/`、`.tmp-*`、`node_modules/`、`.git/`、日志/密钥/安装记录。
 *   3. **第三方差分要写理由**：`wechat-helper/vendor/**`、`mobile/vendor/**` 原样保留上游文件
 *      （MANIFEST 逐字节校验），里面的示例路径/作者邮箱按 `SAFE_PATH_GROUPS`/`SCAN_ALLOW`
 *      显式放行，并带理由；不允许「整类文件无理由放行」。
 *
 * 清洗目标（导出时改写的是**公开树副本**，不动开发仓库）：
 *   · 本机项目路径 / 真实用户目录 / E: 本地归档 → `<本机路径>`；
 *   · 截断的微信 id（wxid + 省略号）与群 id（省略号 + 群后缀）→ `<已脱敏>`；
 *   · 指向内部台账的链接 → `（内部资料，不随公开仓库提供）`；
 *   · `_work` 链接 → 去掉链接、保留文字；
 *   · 公开树里不存在的相对链接 → 先尝试大小写/`docs/` 修正，再退化为纯文字。
 */
import path from 'node:path';

export const CONFIG_VERSION = 1;

/** 公开树顶层的单文件（相对仓库根，posix 分隔）。 */
export const ROOT_FILES = new Set([
  '.editorconfig',
  '.gitignore',
  '.npmrc',
  'AGENTS.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'NOTICE',
  'README.en.md',
  'README.md',
  'RULES.md',
  'SECURITY.md',
  'config.example.json',
  'package-lock.json',
  'package.json',
  'restart.bat',
  'start-with-dsh-port.bat',
  'start.bat',
  '停止QQ机器人-全部.bat',
  '停止QQ机器人.bat',
]);

/**
 * 目录前缀白名单：这些目录里的文件默认进公开树（仍受下面的硬排除先拦截）。
 * `dist/`、`release/`、`.github/` 只放白名单内的具体文件，不做整目录放行。
 */
export const INCLUDE_PREFIXES = [
  'src/',
  'plugins/',
  'dsh/',
  'scripts/',
  'public/',
  'android/',
  'wechat-helper/',
  'docs/',
  'dist/installer/',
  '.github/ISSUE_TEMPLATE/',
];

/** 目录前缀之外的单独放行文件。 */
export const INCLUDE_FILES = new Set([
  'dist/README.md',
  'release/README.md',
  '.github/workflows/public-ci.yml',
  '.github/PULL_REQUEST_TEMPLATE.md',
]);

/** 内部台账：绝不进公开树；文档里指向它们的链接会被改写成「内部资料」提示。 */
export const INTERNAL_DOCS = new Set([
  'docs/DECISIONS.md',
  'docs/ROUNDS.md',
  'docs/SESSION-BRIEF.md',
  'docs/PROJECT-STATE.md',
  'docs/ACCEPTANCE.md',
  'docs/DEV-SPEED.md',
]);
export const INTERNAL_DOC_PREFIXES = ['docs/cases/', 'docs/archive/'];

/** 任意层都要排除的目录名（作为目录段出现时）。`assets` 单独处理，见 NESTED_ASSET_ALLOW。 */
const DATA_DIR_SEGMENTS = new Set([
  'data', 'state', 'backups', 'logs', 'uploads', 'audio', 'characters',
  'voice-packs', 'models', 'staging', 'tmp-update', 'coverage', 'playwright-report', 'test-results',
]);

/**
 * `assets` 目录的例外：只有这两处允许保留（都带理由，测试脚本会打印）。
 *  · Android：WebView overlay 构建资源（手写页 + 由 mobile/ 逐字节复制的生成物），源码要能构建 APK；
 *  · 第三方：wechatauto-replica 原样固定资源，`wechat-helper/vendor/MANIFEST.sha256` 逐字节校验，删了就不完整。
 * 根 `assets/`、`plugins/dsh-genzai-sim-agi/pet-app/assets/**` 仍排除（权利待确认素材）。
 */
export const NESTED_ASSET_ALLOW = [
  {
    prefix: 'android/app/src/main/assets/',
    reason: 'Android 构建资源（WebView overlay：手写页 + 由 plugins/.../mobile/ 逐字节复制的脚本）',
  },
  {
    prefix: 'wechat-helper/vendor/wechatauto/assets/',
    reason: '第三方 wechatauto-replica 原样固定资源（vendor/MANIFEST.sha256 逐字节校验，不能删）',
  },
];

/**
 * 第三方**逐字节原样**目录：导出时不做任何内容清洗（否则 MANIFEST.sha256 校验立刻失败）。
 * 这些目录里的示例路径/作者邮箱按 SCAN_ALLOW 显式放行，并带理由；不放行整类文件。
 */
export const VENDOR_PREFIXES = [
  'wechat-helper/vendor/',
  'plugins/dsh-genzai-sim-agi/mobile/vendor/',
  'plugins/dsh-genzai-sim-agi/pet-app/vendor/',
  'src/vendor/',
];

export function isVendorFile(rel) {
  return VENDOR_PREFIXES.some((prefix) => String(rel ?? '').startsWith(prefix));
}

/**
 * P78-S1 修复：公开树工具自身不做内容清洗。
 * 原因：`public-tree.config.mjs` 的 SAFE_PATH_GROUPS 是公开 CI 用来判断“产品根/夹具”的允许表；
 * 如果导出时把表里的 `D:/AI/tools` 等替换成 `<本机路径>`，公开 CI 的自测会认为
 * `D:\AI\tools\ffmpeg.exe` 是未分类本机路径而失败（真实发生过）。
 * 这三个文件只含规则/夹具，不含用户数据；测试用 SCAN_ALLOW 逐条放行其自测夹具。
 */
export const NO_CLEAN_FILES = new Set([
  'scripts/public-tree.config.mjs',
  'scripts/public-tree.mjs',
  'scripts/test-public-tree.mjs',
]);

export function isNoCleanFile(rel) {
  return NO_CLEAN_FILES.has(String(rel ?? ''));
}

/** 数据/密钥文件名：任意层出现都不进。 */
const DATA_FILE_NAMES = new Set([
  'config.json', 'bili.config.json', 'updates-pending.json', 'data-location.txt',
  '.installed-meta.json', '.installed-manifest.json', '.genzai-install.json', 'obs-diag.json',
]);

const SECRET_FILE_RE = /(?:^\.env(?:\.|$)|\.(?:pem|key|p12|pfx|keystore|jks|log)$|^id_(?:rsa|ed25519)(?:\.|$)|^credentials?\.json$|^secrets?\.json$)/i;

const normalizeRel = (rel) => String(rel ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/** 硬禁入：返回规则对象（id/reason）或 null。测试脚本也用它。 */
export function forbiddenPath(input) {
  const rel = normalizeRel(input);
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) {
    return { id: 'invalid-path', reason: '不是仓库相对路径（绝对路径/空路径）' };
  }
  const parts = rel.split('/');
  if (parts.some((part) => part === '..' || part === '.')) {
    return { id: 'invalid-path', reason: '路径含 . / .. 段' };
  }
  const base = parts[parts.length - 1];
  const dirs = parts.slice(0, -1);

  if (INTERNAL_DOCS.has(rel)) {
    return { id: 'internal-ledger', reason: '内部台账（决策/轮次/简报/状态/验收/提速），只在本机保留' };
  }
  if (INTERNAL_DOC_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    return { id: 'internal-ledger', reason: '内部台账目录（cases/archive），只在本机保留' };
  }
  if (rel.startsWith('assets/')) {
    return { id: 'root-assets', reason: '根素材目录（权利待确认，D-06/D-111；不进公开仓库/发行包）' };
  }
  if (rel.startsWith('plugins/dsh-genzai-sim-agi/pet-app/assets/')) {
    return { id: 'pet-app-assets', reason: '桌宠素材（权利待确认，D-06；不进公开仓库/发行包）' };
  }
  if (dirs.includes('assets') || base === 'assets') {
    const nested = NESTED_ASSET_ALLOW.find((entry) => rel.startsWith(entry.prefix));
    if (!nested) {
      return { id: 'assets-dir', reason: 'assets 目录（只允许 Android 构建资源与第三方原样资源两处例外）' };
    }
  }
  if (parts[0] === 'roles') {
    return { id: 'roles-dir', reason: '角色示例目录（含本机人格卡，不进公开仓库）' };
  }
  if (parts[0] === 'examples') {
    return { id: 'examples-dir', reason: '空角色包模板目录（不进公开仓库）' };
  }
  if (parts[0] === '_work' || parts[0].startsWith('.tmp-') || parts[0] === '.git'
    || parts[0] === '.cache' || parts[0] === 'node_modules') {
    return { id: 'evidence-or-build', reason: '工作区/临时目录/依赖/版本库内部数据' };
  }
  if (parts[0] === 'video') {
    return { id: 'runtime-output', reason: '运行时产物目录' };
  }
  if (dirs.some((dir) => DATA_DIR_SEGMENTS.has(dir))) {
    return { id: 'data-dir', reason: '用户数据/运行期数据目录（配置/角色/记忆/日志/上传/模型/缓存/备份）' };
  }
  if (DATA_FILE_NAMES.has(base)) {
    return { id: 'data-file', reason: '本机配置/安装记录/数据门牌号' };
  }
  if (SECRET_FILE_RE.test(base)) {
    return { id: 'secret-file', reason: '密钥/证书/日志类文件' };
  }
  if (rel === 'release/install-manifest.json') {
    return { id: 'release-manifest', reason: '开发仓库的发布清单（自引用哈希，公开树由导出工具重新生成 PUBLIC-TREE.json）' };
  }
  if (rel === '.github/workflows/ci.yml') {
    return { id: 'dev-ci', reason: '开发全量门禁依赖内部台账/本机数据，公开仓库用 public-ci.yml' };
  }
  return null;
}

/** 是否进公开树：返回 `{ include, category, reason }`。 */
export function classifyPath(input) {
  const rel = normalizeRel(input);
  if (!rel) return { include: false, category: 'invalid', reason: '空路径' };
  const forbidden = forbiddenPath(rel);
  if (forbidden) return { include: false, category: forbidden.id, reason: forbidden.reason };
  if (ROOT_FILES.has(rel)) return { include: true, category: 'root-file', reason: '仓库根公开文件' };
  if (INCLUDE_FILES.has(rel)) return { include: true, category: 'whitelist-file', reason: '单独放行的公开文件' };
  if (INCLUDE_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    return { include: true, category: 'prefix', reason: '公开目录前缀内的文件' };
  }
  return {
    include: false,
    category: 'not-in-whitelist',
    reason: '白名单外：公开仓库只放产品代码/公开文档/声明文件',
  };
}

export function isPublicPath(rel) {
  return classifyPath(rel).include;
}

export function isInternalDoc(rel) {
  const value = normalizeRel(rel);
  return INTERNAL_DOCS.has(value) || INTERNAL_DOC_PREFIXES.some((prefix) => value.startsWith(prefix));
}

// ── 清洗 ─────────────────────────────────────────────────────────────────────

export const INTERNAL_NOTE = '（内部资料，不随公开仓库提供）';
export const LOCAL_PATH_PLACEHOLDER = '<本机路径>';
export const MASKED_PLACEHOLDER = '<已脱敏>';

/** `C:\Users\` 后面允许的占位用户名（模板/夹具，不是真实身份）。 */
const PLACEHOLDER_USERS = new Set([
  '', '你', '用户', '本机用户名', 'someone', 'somebody', 'example', 'user', 'demo', 'me',
  'alice', 'bob', 'carol', 'test', 'x', 'you', 'username',
]);

function isPlaceholderUser(name) {
  const value = String(name ?? '').toLowerCase().trim();
  if (!value) return true;
  if (value.startsWith('<') || value.startsWith('%') || value.startsWith('{')) return true;
  return PLACEHOLDER_USERS.has(value);
}

/** E: 盘上的测试夹具（假路径），保留不洗；其余 E: 本地路径统一换占位。 */
export const E_DRIVE_FIXTURE_PREFIXES = [
  'e:/character-card', 'e:/inner-state', 'e:/memory', 'e:/prompt',
];

/** 测试允许的 E: 路径：夹具 + 发布分类表里的本机镜像/备份根（仍会在导出时被清洗）。 */
export const E_DRIVE_TEST_ALLOW = [
  ...E_DRIVE_FIXTURE_PREFIXES,
  'e:/_mirrors', 'e:/ai/backups',
];

// 单个路径段：不含空白/引号/正则元字符，也**不含路径分隔符**（分隔符由 [\\/]+ 负责），
// 否则会把正则字面量的结尾 `/` 或模板里的转义 `\` 一起吃进匹配。
const PATH_TAIL = '[^\\s"\'`<>|)*,;:!?，。；：、（）「」【】\\\\/\\[\\]{}]';

const PROJECT_ROOT_RE = new RegExp(`(?<![A-Za-z0-9])[A-Za-z]:[\\\\/]+AI[\\\\/]+dsh-genzai-sim-agi(?:[\\\\/]+${PATH_TAIL}+)*`, 'gi');
const D_AI_RE = new RegExp(`(?<![A-Za-z0-9])[Dd]:[\\\\/]+AI(?:[\\\\/]+${PATH_TAIL}+)*`, 'g');
const USER_PROFILE_RE = new RegExp(`(?<![A-Za-z0-9])[A-Za-z]:[\\\\/]+Users[\\\\/]+([^\\\\/\\s"'\`<>|]+)(?:[\\\\/]+${PATH_TAIL}+)*`, 'gi');
const E_DRIVE_RE = new RegExp(`(?<![A-Za-z0-9])[Ee]:[\\\\/]+${PATH_TAIL}+(?:[\\\\/]+${PATH_TAIL}+)*`, 'g');
const WXID_TRUNCATED_RE = /(?<![A-Za-z0-9_])wxid_[A-Za-z0-9_-]*?(?:\.{2,}|…)/g;
const CHATROOM_TRUNCATED_RE = /(?:[A-Za-z0-9_-]*)(?:\.{2,}|…)@chatroom/g;

/** 正则源码/模板里的“路径”不是真实路径（`C:\\Users\\(?!…)`），清洗时必须跳过。 */
export function looksLikeRegexSource(value) {
  return /[()[\]{}*+?^$|]/.test(String(value ?? ''));
}

/** 匹配尾部可能粘上转义反斜杠（模板字符串里的 `\``），替换时要把反斜杠留下。 */
function splitTrailingBackslash(value) {
  const match = /\\+$/.exec(value);
  if (!match) return [value, ''];
  return [value.slice(0, -match[0].length), match[0]];
}

/**
 * 文本清洗（不改开发仓库，只作用于公开树副本）。
 * @returns {{ text: string, replacements: Record<string, number> }}
 */
export function sanitizeText(text) {
  const replacements = {};
  const bump = (key, count = 1) => { if (count > 0) replacements[key] = (replacements[key] ?? 0) + count; };
  let out = String(text ?? '');

  let count = 0;
  out = out.replace(PROJECT_ROOT_RE, (match) => {
    const [core, trailing] = splitTrailingBackslash(match);
    if (looksLikeRegexSource(core)) return match;
    count += 1;
    return LOCAL_PATH_PLACEHOLDER + trailing;
  });
  bump('project-root', count);

  // D:\AI\... 是本机工具/数据根（DSH/模型/数据/工作区都在这里）：公开树里一律换占位。
  count = 0;
  out = out.replace(D_AI_RE, (match) => {
    const [core, trailing] = splitTrailingBackslash(match);
    if (looksLikeRegexSource(core)) return match;
    count += 1;
    return LOCAL_PATH_PLACEHOLDER + trailing;
  });
  bump('d-ai-root', count);

  count = 0;
  out = out.replace(USER_PROFILE_RE, (match, user) => {
    const [core, trailing] = splitTrailingBackslash(match);
    if (isPlaceholderUser(user) || looksLikeRegexSource(core)) return match;
    count += 1;
    return LOCAL_PATH_PLACEHOLDER + trailing;
  });
  bump('user-profile', count);

  count = 0;
  out = out.replace(E_DRIVE_RE, (match) => {
    const [core, trailing] = splitTrailingBackslash(match);
    if (looksLikeRegexSource(core)) return match;
    const normalized = core.replace(/\\/g, '/').toLowerCase();
    if (E_DRIVE_FIXTURE_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) return match;
    count += 1;
    return LOCAL_PATH_PLACEHOLDER + trailing;
  });
  bump('e-drive', count);

  count = 0;
  out = out.replace(WXID_TRUNCATED_RE, () => { count += 1; return MASKED_PLACEHOLDER; });
  bump('wxid-truncated', count);

  count = 0;
  out = out.replace(CHATROOM_TRUNCATED_RE, () => { count += 1; return MASKED_PLACEHOLDER; });
  bump('chatroom-truncated', count);

  return { text: out, replacements };
}

const LINK_RE = /(!?)\[([^\]\n]+)\]\(([^)\s]+)(\s+"[^"]*")?\)/g;
const EXTERNAL_TARGET_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/|<|\$|\{)/i;

function decodePathPart(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

/**
 * 链接改写：内部台账链接 → 内部资料提示；`_work` 链接 → 去链接保文字；
 * 公开树里不存在的相对链接 → 先尝试大小写/`docs/` 修正，否则去链接保文字。
 *
 * @param {string} text
 * @param {string} rel 当前文件相对路径
 * @param {{ has: (p:string)=>boolean, hasDir:(p:string)=>boolean, resolveCase:(p:string)=>string|null }} tree
 * @returns {{ text: string, links: Record<string, number> }}
 */
export function rewriteLinks(text, rel, tree) {
  const links = {};
  const bump = (key) => { links[key] = (links[key] ?? 0) + 1; };
  const dir = path.posix.dirname(rel);
  const baseDir = dir === '.' ? '' : dir;

  const out = String(text ?? '').replace(LINK_RE, (full, bang, label, target, title = '') => {
    if (EXTERNAL_TARGET_RE.test(target)) return full;
    const hashIndex = target.indexOf('#');
    const pathPartRaw = hashIndex >= 0 ? target.slice(0, hashIndex) : target;
    const anchor = hashIndex >= 0 ? target.slice(hashIndex) : '';
    if (!pathPartRaw) return full;

    const pathPart = decodePathPart(pathPartRaw);
    const workLike = pathPart.replace(/\\/g, '/');
    if (workLike === '_work' || workLike.startsWith('_work/') || workLike.includes('/_work/')
      || workLike.startsWith('../_work/') || workLike.includes('..\\_work\\')) {
      bump('work-link-removed');
      return label;
    }

    const resolved = path.posix.normalize(path.posix.join(baseDir, workLike.replace(/\\/g, '/'))).replace(/\/+$/, '');
    if (!resolved || resolved.startsWith('..')) {
      bump('outside-link-removed');
      return label;
    }
    if (isInternalDoc(resolved)) {
      bump('internal-ledger');
      // 保留文档名/链接文字，再补一句说明：比整段抹成同一句更好读，也便于贡献者知道少了什么。
      return bang ? label : `${label}${INTERNAL_NOTE}`;
    }
    if (tree.has(resolved) || tree.hasDir(resolved)) return full;

    // 大小写修正（Windows 写出来的 README.md/readme.md 不一致）
    const cased = tree.resolveCase(resolved);
    if (cased && cased !== resolved) {
      bump('case-fixed');
      const rebuilt = `(${bang ? '' : ''}${cased}${anchor}${title ? ` ${title.trim()}` : ''})`;
      return `${bang}[${label}]${rebuilt}`;
    }
    // 根目录文档误写成同级（RULES.md 的 `WECHAT.md` → `docs/WECHAT.md`）
    if (!resolved.includes('/') && tree.has(`docs/${resolved}`)) {
      bump('docs-prefix-fixed');
      return `${bang}[${label}](docs/${resolved}${anchor}${title ? ` ${title.trim()}` : ''})`;
    }
    bump('broken-link-removed');
    return label;
  });

  return { text: out, links };
}

/**
 * 清洗一个文本文件的内容（导出时调用）。二进制由调用方跳过。
 * @returns {{ text:string, replacements:Record<string,number>, links:Record<string,number> }}
 */
export function cleanFileText(text, rel, tree) {
  if (isNoCleanFile(rel)) {
    return { text, replacements: {}, links: {} };
  }
  const sanitized = sanitizeText(text);
  // 只改 Markdown：代码里的 `a[b](c)` 不是链接，硬套链接规则会把 JS/CSS 改坏。
  const rewritten = /\.md$/i.test(rel)
    ? rewriteLinks(sanitized.text, rel, tree)
    : { text: sanitized.text, links: {} };
  return { text: rewritten.text, replacements: sanitized.replacements, links: rewritten.links };
}

// ── 内容扫描（test-public-tree 用的判据 / 分类 / 豁免）──────────────────────

/** 夹具/模板里长期使用的假 QQ（真实号不在此表）。与 test-release-privacy 同口径。 */
export const PLACEHOLDER_QQ = new Set([
  '10001', '10086', '100010', '12345', '123456', '1234567', '12345678', '123456789',
  '100000000', '1000000000', '1000000001', '100200300', '111111', '20002', '30003', '40004',
  '4242424242', '555666777', '987654321', '999999999', '999999', '90001', '90002',
]);

const PLACEHOLDER_PHONE = new Set(['13800138000', '13900139000', '18888888888', '10086', '12345678901']);
const EMAIL_LOCAL_PLACEHOLDER = /^(?:noreply|no-reply|user|test|alice|bob|carol|someone|demo|example)$/i;
const EMAIL_DOMAIN_PLACEHOLDER = /^(?:example\.(?:com|org|net)|.*\.test|test|localhost|invalid|foo|bar)$/i;

export function isPlaceholderEmail(value) {
  const [local, domain = ''] = String(value ?? '').split('@');
  return EMAIL_LOCAL_PLACEHOLDER.test(local) || EMAIL_DOMAIN_PLACEHOLDER.test(domain);
}

export function isPlaceholderPhone(value) {
  return PLACEHOLDER_PHONE.has(String(value ?? ''));
}

/** 高熵/占位判断（与 test-release-privacy 同口径，宁可少报也不误报真凭据）。 */
export function isPlaceholderSecret(value) {
  const text = String(value ?? '').trim();
  if (!text) return true;
  if (text.length < 8) return true;
  if (/[\s\u4e00-\u9fff]/.test(text)) return true;
  if (!/[0-9]/.test(text) || !/[A-Za-z]/.test(text)) return true;
  if (/\$\{|process\.env|\benv\./i.test(text)) return true;
  return /(test|demo|example|fixture|fake|dummy|sample|placeholder|change-?me|secret|token|xxx|abcdef|012345|123456|hunter2|testonly|snow|library|finished|system|should-not-leak|tok-|none|unset|dpapi|ciphertext|credential|old-|new-|body|only|http|url|wire|main)/i
    .test(text);
}

/**
 * 已知安全的绝对路径前缀（不是「豁免」，而是分类：系统目录 / 产品默认工具根 / 测试夹具）。
 * 每条带理由，测试输出会按组打印计数；表外的新盘/新根一律失败。
 */
export const SAFE_PATH_GROUPS = [
  {
    id: 'system',
    reason: 'Windows 系统/程序目录，不是个人数据',
    prefixes: ['C:/Windows', 'C:/Program', 'C:/ProgramData', 'C:/nodejs', 'C:/DSH'],
  },
  {
    id: 'product-roots',
    reason: '产品默认工具/数据根（只含目录字符串，不含数据本体或身份；可用环境变量/配置覆盖）',
    prefixes: [
      'D:/AI/tools', 'D:/AI/python', 'D:/AI/ollama', 'D:/AI/ollama-app', 'D:/AI/Comfyui',
      'D:/AI/deepseek', 'D:/AI/dsh-home', 'D:/AI/genzai-data', 'D:/AI/genzai-video',
      'D:/AI/backups', 'D:/AI/无界工作台', 'D:/GENZAI-DATA', 'D:/AI',
      'D:/软件', 'D:/deepseekwork', 'D:/dshwork', 'D:/surfcore', 'D:/surfcore-poc',
      'D:/backup', 'D:/deepseek', 'D:/Tools', 'E:/_mirrors', 'E:/AI/backups',
    ],
  },
  {
    id: 'fixtures',
    reason: '测试夹具/文档示例里的假路径（不对应真实文件）',
    prefixes: [
      'D:/AI/out', 'D:/AI/out2', 'D:/AI/work', 'D:/AI/x.png', 'D:/AI/a.png', 'D:/AI/data',
      'D:/AI/secret', 'D:/secret', 'D:/out', 'D:/data', 'D:/path', 'D:/dir', 'D:/work',
      'D:/cache', 'D:/x', 'D:/a', 'D:/Windows', 'D:/elsewhere', 'D:/missing.png',
      'D:/out2', 'D:/inbox', 'D:/subs', 'D:/ref', 'D:/fake', 'D:/apps', 'D:/genzai-fixture',
      'D:/sub.srt', 'D:/a.json', 'D:/a.png', 'D:/x.mp4',
      'C:/test', 'C:/tmp', 'C:/out', 'C:/secret', 'C:/repo', 'C:/a', 'C:/x', 'C:/A',
      'C:/nope', 'C:/bad', 'C:/extra', 'C:/snow', 'C:/fake',
      'C:/Temp', 'C:/elsewhere', 'C:/genzai-demo', 'C:/old', 'C:/secret.txt',
      'X:/cfg', 'X:/home', 'Y:/picked',
      'E:/character-card', 'E:/inner-state', 'E:/memory', 'E:/prompt',
    ],
    loose: ['D:/AI/genzai-test-', 'D:/AI/genzai-test', 'D:/genzai-test'],
  },
];

/** 归一化：反斜杠→斜杠、去尾斜杠、小写。 */
export function normalizePath(value) {
  return String(value ?? '').replace(/\\{1,2}/g, '/').replace(/\/+$/, '');
}

function matchesPrefix(normalized, prefix) {
  const left = normalized.toLowerCase();
  const right = normalizePath(prefix).toLowerCase();
  return left === right || left.startsWith(`${right}/`);
}

// 与 test-release-privacy 同口径：绝对路径以反斜杠形态识别（正斜杠的 C:/… 多是夹具/URL，
// 真正的项目根/用户目录/E: 由导出清洗规则和独立规则兜底）。
const LOCAL_PATH_RE = /[A-Za-z]:\\{1,2}[^\s"'`<>|*?()[\]{}$^;%,]+(?:\\{1,2}[^\s"'`<>|*?()[\]{}$^;%,]+)*/g;

/**
 * 判定一个 Windows 绝对路径：
 *   · null        → 命中（失败）
 *   · 'noise'     → 正则/文档误命中，忽略
 *   · { safe }    → 已知安全形态（分类，不算豁免）
 */
export function judgeLocalPath(value) {
  const raw = String(value ?? '').split(/[；，。、（）【】「」『』：？！…—\u3000]/)[0];
  const normalized = normalizePath(raw);
  if (normalized.length < 6) return 'noise';
  if (/[+*?[\](){}|]/.test(raw) || /\\\./.test(String(value))) return 'noise';
  if (/\\\//.test(String(value)) || normalized.includes('//')) return 'noise';
  if (/\.(?:test|exec|replace|join|split|match|includes)$/.test(normalized)) return 'noise';
  if (/\/\.{3}(\/|$)/.test(normalized) || normalized.includes('/…')) return 'noise';
  if (/^[A-Za-z]:$/.test(normalized)) return 'noise';
  if (normalized.toLowerCase() === 'd:/ai') return { safe: 'path-product-roots' };
  if (matchesPrefix(normalized, 'C:/Users')) return 'noise'; // 由用户目录规则单独判
  for (const group of SAFE_PATH_GROUPS) {
    const matched = (group.prefixes || []).some((prefix) => matchesPrefix(normalized, prefix))
      || (group.loose || []).some((prefix) => normalized.toLowerCase().startsWith(prefix.toLowerCase()));
    if (matched) return { safe: `path-${group.id}`, group };
  }
  return null;
}

export const LOCAL_PATH_RULE = { id: 'local-abs-path', label: '本机绝对路径（分类表外）', pattern: LOCAL_PATH_RE };

/**
 * 显式豁免表（必须带理由；测试会打印实际用到的条目）。
 * 只放「公开发布必需 / 第三方原样 / 规则自测夹具」三类，不放整目录无理由通行。
 */
export const SCAN_ALLOW = [
  { rule: 'owner-qq', file: 'scripts/test-public-tree.mjs', reason: '公开树规则自测夹具：故意像真实 QQ，证明规则会命中' },
  { rule: 'private-key', file: 'scripts/test-public-tree.mjs', reason: '公开树规则自测夹具：故意像私聊键，证明规则会命中' },
  { rule: 'local-abs-path', file: 'scripts/test-public-tree.mjs', reason: '公开树规则自测夹具：故意用假的本机路径，证明规则会命中' },
  { rule: 'email-address', file: 'scripts/test-public-tree.mjs', reason: '公开树规则自测夹具：假邮箱，证明规则会命中' },
  { rule: 'wxid-truncated', file: 'scripts/test-public-tree.mjs', reason: '公开树规则自测夹具：截断 wxid 占位，证明规则会命中' },
  { rule: 'chatroom-truncated', file: 'scripts/test-public-tree.mjs', reason: '公开树规则自测夹具：截断群 id 占位，证明规则会命中' },
  // P80：以下测试只用假盘符/假文件验证参数解析与错误映射，不指向真实数据；逐文件放行，不放开目录。
  { rule: 'local-abs-path', file: 'scripts/test-game-adapters.mjs', reason: '测试夹具：X:/E: 假 token、假截图路径，不指向真实文件' },
  { rule: 'local-abs-path', file: 'scripts/test-mirli-voice.mjs', reason: '测试夹具：C:/AI/... 假参考音频路径，不指向真实文件' },
  { rule: 'local-abs-path', file: 'scripts/test-mirli-launcher.mjs', reason: '测试夹具：假 Mirli 启动脚本路径，只用于 spawn 参数断言' },
  { rule: 'local-abs-path', file: 'scripts/test-tela-adapter.mjs', reason: '测试夹具：C:/fake/tela.mp4 假产物路径，不指向真实文件' },
  { rule: 'local-abs-path', file: 'scripts/test-p80-paint-ui.mjs', reason: '测试夹具：假画画输入/输出目录，不指向真实数据' },
  {
    rule: 'email-address',
    file: 'LICENSE',
    reason: '许可证版权署名邮箱（公开发布必需，不是运行期隐私）',
  },
  {
    rule: 'email-address',
    prefix: 'plugins/dsh-genzai-sim-agi/mobile/vendor/',
    reason: '第三方依赖许可证里的作者邮箱（随依赖原样保留）',
  },
  {
    rule: 'email-address',
    prefix: 'wechat-helper/vendor/',
    reason: '第三方 wechatauto-replica 许可证/元数据里的作者邮箱（MANIFEST 逐字节校验）',
  },
  {
    rule: 'email-address',
    prefix: 'plugins/dsh-genzai-sim-agi/pet-app/vendor/',
    reason: '第三方 pixi/cubism 许可证里的作者邮箱（原样保留）',
  },
  {
    rule: 'local-abs-path',
    prefix: 'wechat-helper/vendor/',
    reason: '第三方 wechatauto-replica 原样示例路径（Apache-2.0；MANIFEST 逐字节校验）',
  },
  {
    rule: 'home-path',
    prefix: 'wechat-helper/vendor/',
    reason: '第三方 wechatauto-replica 原样文档里的 ~ 用户目录占位（非本项目运行期路径）',
  },
  {
    rule: 'e-drive-path',
    prefix: 'wechat-helper/vendor/',
    reason: '第三方 wechatauto-replica 元数据里的 E: 盘符示例（MANIFEST 逐字节校验，不能改）',
  },
  {
    rule: 'local-abs-path',
    file: 'scripts/test-release-privacy.mjs',
    reason: '隐私规则自测夹具：故意像真实用户名/路径，用来证明规则真的会命中',
  },
  {
    rule: 'owner-qq',
    file: 'scripts/test-release-privacy.mjs',
    reason: '隐私门禁的规则自测夹具（故意像真实 QQ，用来证明规则会命中）',
  },
  {
    rule: 'private-key',
    file: 'scripts/test-release-privacy.mjs',
    reason: '隐私门禁的规则自测夹具（private:<非占位号>）',
  },
  {
    rule: 'user-profile-path',
    file: 'scripts/test-release-privacy.mjs',
    reason: '隐私门禁的规则自测夹具（假用户名，不是真实用户）',
  },
  {
    rule: 'email-address',
    file: 'scripts/test-release-privacy.mjs',
    reason: '隐私门禁的规则自测夹具（假邮箱地址）',
  },
  {
    rule: 'secret-sk',
    file: 'scripts/test-release-privacy.mjs',
    reason: '隐私门禁的规则自测夹具（假 sk- 串，用来证明规则会命中）',
  },
  {
    rule: 'bearer-token',
    file: 'scripts/test-release-privacy.mjs',
    reason: '隐私门禁的规则自测夹具（假 Bearer 串）',
  },
];

/**
 * 链接豁免：只给「逐字节原样的第三方文件」——上游原文引用了未随包素材，不能改写。
 * 本项目自己的文档不允许死链。
 */
export const LINK_ALLOW = [
  {
    rule: 'broken-relative-link',
    prefix: 'plugins/dsh-genzai-sim-agi/pet-app/vendor/',
    reason: '第三方原样 NOTICE 引用未随包素材说明（上游原文，不能改写）',
  },
];

export const PUBLIC_TREE_SCHEMA = 2;
