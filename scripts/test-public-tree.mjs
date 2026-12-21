#!/usr/bin/env node
// @domain release
/**
 * test-public-tree.mjs —— 公开树的隐私/边界/链接门禁（P78-S1，G1）。
 *
 * 扫什么：
 *   ① 路径：0 个顶层 `data/`、`state/`、`assets/`、`roles/`、`examples/`、`_work/`、`.git/`、
 *      `node_modules/`；0 个 `config.json` 等数据文件；0 篇内部台账（DECISIONS/ROUNDS/SESSION-BRIEF/
 *      PROJECT-STATUS/ACCEPTANCE/DEV-SPEED/cases/archive）；`assets/` 只允许两处带理由的嵌套例外。
 *   ② 内容：0 个本项目本机绝对路径（项目根 / 真实用户目录 / E: 归档；第三方原样与夹具按表分类）、
 *      0 个 owner QQ、邮箱、`sk-`、Bearer、私钥块、截断的 wxid/@chatroom（豁免必须带理由）。
 *   ③ 链接：README/文档里的相对链接可解析；指向内部台账/`_work` 的必须已改写；GitHub 大小写敏感。
 *   ④ 清单：`PUBLIC-TREE.json` 的文件数/字节/SHA-256 与磁盘一致。
 *
 * 用法：
 *   node scripts/test-public-tree.mjs                 # 默认扫 ../_work/P78/public-tree，不存在则扫仓库根
 *   node scripts/test-public-tree.mjs <目录>           # 扫指定导出目录/公开仓库
 *   node scripts/test-public-tree.mjs .               # 公开 CI：扫当前仓库（公开仓库模式）
 *   node scripts/test-public-tree.mjs --help
 *
 * 与 `scripts/test-release-privacy.mjs` 的关系：同一套「身份/路径/数据/密钥」口径，但这里扫的是
 * **公开树**而不是发行清单，且额外查路径禁入、嵌套 assets、链接可解析、PUBLIC-TREE.json 一致性。
 * 只读：不写任何文件；命中只打印 `文件:行`，密钥/QQ/邮箱一律打码。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  E_DRIVE_TEST_ALLOW,
  INTERNAL_DOCS,
  LINK_ALLOW,
  LOCAL_PATH_RULE,
  NESTED_ASSET_ALLOW,
  PLACEHOLDER_QQ,
  PUBLIC_TREE_SCHEMA,
  SAFE_PATH_GROUPS,
  SCAN_ALLOW,
  forbiddenPath,
  isInternalDoc,
  isPlaceholderEmail,
  isPlaceholderSecret,
  judgeLocalPath,
  looksLikeRegexSource,
} from './public-tree.config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DIR = path.join(ROOT, '..', '_work', 'P78', 'public-tree');
const MANIFEST_NAME = 'PUBLIC-TREE.json';

const USAGE = [
  '用法：node scripts/test-public-tree.mjs [目录]',
  '  目录        要检查的公开树/公开仓库（默认 ../_work/P78/public-tree，不存在则用仓库根）',
  '  --help      显示本说明',
  '',
  '只读：不写文件；退出码 0 = 0 命中，1 = 有命中，2 = 用法/环境错误。',
].join('\n');

let failures = 0;
const failureList = [];
function fail(file, line, rule, detail) {
  failures += 1;
  failureList.push({ file, line, rule, detail });
}

const mask = (value) => {
  const text = String(value ?? '');
  return text.length <= 6 ? '***' : `${text.slice(0, 4)}…***`;
};
const maskPath = (value) => {
  const text = String(value ?? '');
  return text.length <= 44 ? text : `${text.slice(0, 44)}…`;
};

function parseArgs(argv) {
  const options = { dir: '', help: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--')) {
      console.error(`❌ 不认识的参数：${arg}\n\n${USAGE}`);
      process.exit(2);
    } else if (!options.dir) options.dir = arg;
    else {
      console.error(`❌ 只能指定一个目录：${arg}\n\n${USAGE}`);
      process.exit(2);
    }
  }
  return options;
}

function walk(dir, base = dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(base, abs).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (rel === '.git' || rel === 'node_modules') {
        // 不递归：这两个目录不是公开树内容；在非 git 导出目录里出现本身就算命中。
        out.push({ rel, abs, isDir: true, skipContent: true });
        continue;
      }
      out.push({ rel, abs, isDir: true });
      walk(abs, base, out);
    } else if (entry.isFile()) {
      out.push({ rel, abs, isDir: false });
    }
  }
  return out;
}

/** 公开仓库模式：有 .git 时只扫 tracked 文件（`npm ci` 装出来的 node_modules 不算公开树内容）。 */
function trackedEntries(dir) {
  const result = spawnSync('git', ['-C', dir, 'ls-files', '-z'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  const rels = String(result.stdout ?? '').split('\0').filter(Boolean).map((rel) => rel.replace(/\\/g, '/'));
  if (!rels.length) return null;
  return rels.sort().map((rel) => ({ rel, abs: path.join(dir, ...rel.split('/')), isDir: false }));
}

// ── 内容规则 ────────────────────────────────────────────────────────────────
const LOCAL_PATH_RE = new RegExp(LOCAL_PATH_RULE.pattern.source, 'g');
const PROJECT_ROOT_RE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/]+AI[\\/]+dsh-genzai-sim-agi/gi;
const E_DRIVE_RE = /(?<![A-Za-z0-9])[Ee]:[\\/]+[^\s"'`<>|]*/g;
const USER_PROFILE_RE = /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}([^\\/\s"'`<>|]+)(?:[\\/]{1,2}[^\s"'`<>|]*)*/g;
const OWNER_QQ_RE = /ownerQQ\s*[:=]\s*['"`]?(\d{5,12})(?!\d)/g;
const PRIVATE_CHAT_RE = /\bprivate:\s*(\d{5,12})(?!\d)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const SK_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;
const BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/g;
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
const WXID_TRUNCATED_RE = /(?<![A-Za-z0-9_])wxid_[A-Za-z0-9_-]*?(?:\.{2,}|…)/g;
const CHATROOM_TRUNCATED_RE = /(?:[A-Za-z0-9_-]*)(?:\.{2,}|…)@chatroom/g;

function lineAt(text, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) if (text.charCodeAt(cursor) === 10) line += 1;
  return line;
}

/** 扫描一段文本，返回命中 + 分类 + 实际用到的豁免。 */
function scanText(text, rel) {
  const hits = [];
  const safes = new Map();
  const usedAllows = new Set();
  const bumpSafe = (key, count = 1) => safes.set(key, (safes.get(key) ?? 0) + count);

  const allowFor = (rule) => SCAN_ALLOW.find((entry) => entry.rule === rule
    && ((entry.file && entry.file === rel) || (entry.prefix && rel.startsWith(entry.prefix))));
  const push = (rule, label, index, display) => {
    const allow = allowFor(rule);
    if (allow) { usedAllows.add(allow); return; }
    hits.push({ rule, label, line: lineAt(text, index), display });
  };
  const forEach = (re, callback) => {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      callback(match);
      if (match.index === re.lastIndex) re.lastIndex += 1;
    }
  };

  forEach(OWNER_QQ_RE, (match) => {
    if (PLACEHOLDER_QQ.has(match[1])) bumpSafe('placeholder-qq');
    else push('owner-qq', 'owner QQ（非占位）', match.index, mask(match[1]));
  });
  forEach(PRIVATE_CHAT_RE, (match) => {
    if (PLACEHOLDER_QQ.has(match[1])) bumpSafe('placeholder-qq');
    else push('private-key', '私聊键里的非占位 QQ', match.index, mask(match[1]));
  });
  forEach(USER_PROFILE_RE, (match) => {
    if (looksLikeRegexSource(match[0])) { bumpSafe('regex-source'); return; }
    const user = String(match[1]).toLowerCase();
    if (!user || user.startsWith('<') || user.startsWith('%') || user.startsWith('{')
      || ['你', '用户', '本机用户名', 'someone', 'somebody', 'example', 'user', 'demo', 'me',
        'alice', 'bob', 'carol', 'test', 'x', 'you', 'username'].includes(user)) {
      bumpSafe('placeholder-user');
      return;
    }
    push('user-profile-path', '本机用户目录（真实用户名）', match.index, maskPath(match[0]));
  });
  forEach(PROJECT_ROOT_RE, (match) => {
    if (looksLikeRegexSource(match[0])) return;
    push('project-root-path', '本项目本机绝对路径（应已清洗）', match.index, maskPath(match[0]));
  });
  forEach(E_DRIVE_RE, (match) => {
    if (looksLikeRegexSource(match[0])) return;
    const normalized = match[0].replace(/\\/g, '/').toLowerCase();
    if (/^e:\/*$/.test(normalized)) return; // 裸盘符/转义反斜杠不是路径
    if (E_DRIVE_TEST_ALLOW.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) {
      bumpSafe('fixture-e-drive');
      return;
    }
    push('e-drive-path', 'E: 本机归档路径（应已清洗）', match.index, maskPath(match[0]));
  });
  forEach(LOCAL_PATH_RE, (match) => {
    if (looksLikeRegexSource(match[0])) return;
    const verdict = judgeLocalPath(match[0]);
    if (verdict === 'noise') return;
    if (verdict) { bumpSafe(verdict.safe); return; }
    push('local-abs-path', '本机绝对路径（分类表外）', match.index, maskPath(match[0]));
  });
  forEach(EMAIL_RE, (match) => {
    const domain = match[0].split('@')[1] ?? '';
    if (/^\d/.test(domain) || /\.(?:png|jpe?g|gif|webp|svg|ico)$/i.test(domain)) {
      bumpSafe('asset-filename'); // 形如 `tray-2x.png` 的资源文件名不是邮箱（S2：这里不再写真 @ 形式，避免隐私门禁按邮箱误判）
      return;
    }
    if (isPlaceholderEmail(match[0])) { bumpSafe('placeholder-email'); return; }
    push('email-address', '邮箱（非占位）', match.index, mask(match[0]));
  });
  forEach(SK_RE, (match) => {
    if (isPlaceholderSecret(match[0])) { bumpSafe('placeholder-secret'); return; }
    push('secret-sk', 'sk- 密钥（非占位）', match.index, mask(match[0]));
  });
  forEach(BEARER_RE, (match) => {
    if (isPlaceholderSecret(match[1])) { bumpSafe('placeholder-secret'); return; }
    push('bearer-token', 'Bearer 令牌（非占位）', match.index, mask(match[1]));
  });
  forEach(PRIVATE_KEY_RE, (match) => {
    push('private-key-block', '私钥块', match.index, '***');
  });
  forEach(WXID_TRUNCATED_RE, (match) => {
    push('wxid-truncated', '截断的 wxid（应已脱敏）', match.index, mask(match[0]));
  });
  forEach(CHATROOM_TRUNCATED_RE, (match) => {
    push('chatroom-truncated', '截断的 @chatroom（应已脱敏）', match.index, mask(match[0]));
  });

  return { hits, safes, usedAllows };
}

// ── 链接检查 ────────────────────────────────────────────────────────────────
const LINK_RE = /(!?)\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const EXTERNAL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/|<|\$|\{)/i;

function checkLinks(rel, text, tree) {
  let checked = 0;
  const hits = [];
  let match;
  LINK_RE.lastIndex = 0;
  while ((match = LINK_RE.exec(text)) !== null) {
    const target = match[3];
    if (EXTERNAL_RE.test(target)) continue;
    const hashIndex = target.indexOf('#');
    const questionIndex = target.indexOf('?');
    let cut = target.length;
    if (hashIndex >= 0) cut = Math.min(cut, hashIndex);
    if (questionIndex >= 0) cut = Math.min(cut, questionIndex);
    const pathPart = target.slice(0, cut);
    if (!pathPart) continue;
    checked += 1;
    let decoded = pathPart;
    try { decoded = decodeURIComponent(pathPart); } catch { /* 保留原样 */ }
    const workLike = decoded.replace(/\\/g, '/');
    const line = lineAt(text, match.index);
    if (workLike === '_work' || workLike.startsWith('_work/') || workLike.includes('/_work/')
      || workLike.startsWith('../_work/')) {
      hits.push({ line, rule: 'work-link', detail: target });
      continue;
    }
    const dir = path.posix.dirname(rel);
    const resolved = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, workLike)).replace(/\/+$/, '');
    if (!resolved || resolved.startsWith('..')) {
      hits.push({ line, rule: 'outside-link', detail: target });
      continue;
    }
    if (isInternalDoc(resolved)) {
      hits.push({ line, rule: 'internal-ledger-link', detail: target });
      continue;
    }
    if (tree.files.has(resolved) || tree.dirs.has(resolved)) continue;
    if (tree.lower.has(resolved.toLowerCase())) {
      hits.push({ line, rule: 'case-mismatch', detail: `${target} → ${tree.lower.get(resolved.toLowerCase())}` });
      continue;
    }
    hits.push({ line, rule: 'broken-relative-link', detail: target });
  }
  return { checked, hits };
}

function buildTree(entries) {
  const files = new Set();
  const dirs = new Set();
  const lower = new Map();
  for (const entry of entries) {
    if (entry.isDir) dirs.add(entry.rel);
    else files.add(entry.rel);
    lower.set(entry.rel.toLowerCase(), entry.rel);
    const parts = entry.rel.split('/');
    for (let index = 1; index < parts.length; index += 1) dirs.add(parts.slice(0, index).join('/'));
  }
  return { files, dirs, lower };
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function selfTest() {
  let count = 0;
  const expect = (condition, label) => {
    count += 1;
    if (!condition) {
      console.error(`❌ 规则自测失败：${label}`);
      process.exit(1);
    }
  };
  const sample = (parts) => parts.join('');
  const cases = [
    ['owner-qq', sample(["ownerQQ: '", '314', "159265'"]), true],
    ['owner-qq', sample(["ownerQQ: '", '10001', "'"]), false],
    ['private-key', sample(['private:', '314', '159265']), true],
    ['private-key', sample(['private:', '10001']), false],
    ['email-address', sample(['real', '.person@', 'qq.com']), true],
    ['email-address', sample(['user@', 'example.com']), false],
    ['local-abs-path', sample(['D:', '\\私人笔记\\', 'a.md']), true],
    ['local-abs-path', sample(['D:', '\\AI\\tools\\', 'ffmpeg.exe']), false],
    ['private-key-block', sample(['-----BEGIN ', 'RSA ', 'PRIVATE KEY-----']), true],
    ['wxid-truncated', sample(['wxid_', 'abcd...']), true],
    ['chatroom-truncated', sample(['123', '456', '...', '@chat', 'room']), true],
  ];
  for (const [rule, text, hit] of cases) {
    const result = scanText(text, 'self-test.txt');
    expect(result.hits.some((item) => item.rule === rule) === hit, `${rule} ${hit ? '应命中' : '不应命中'}`);
  }
  const forbidden = [
    'data/characters/<id>/card.json', 'state/x', 'config.json', 'assets/x.png', 'roles/a.md', 'examples/a.md',
    '_work/P78/x', '.tmp-x/a', 'node_modules/x', '.git/config', 'docs/DECISIONS.md',
    'docs/cases/x.md', 'docs/archive/x.md', 'release/install-manifest.json', '.github/workflows/ci.yml',
    'plugins/dsh-genzai-sim-agi/pet-app/assets/x.png',
  ];
  for (const rel of forbidden) expect(Boolean(forbiddenPath(rel)), `应禁止：${rel}`);
  const allowed = [
    'src/bridge.js', 'docs/RELEASE.md', 'README.md', 'dist/installer/install.mjs',
    'android/app/src/main/assets/overlay/index.html',
    'wechat-helper/vendor/wechatauto/assets/__init__.py',
  ];
  for (const rel of allowed) expect(!forbiddenPath(rel), `不应禁止：${rel}`);
  expect(SAFE_PATH_GROUPS.length >= 3, '路径分类表至少 3 组');
  expect(SCAN_ALLOW.every((entry) => entry.reason && entry.reason.length >= 6), '豁免表每条都有理由');
  console.log(`规则自测 ${count} 项通过`);
  return count;
}

/**
 * 公开仓库模式下，清单校验按 **git blob** 读，不按工作区字节读。
 * 原因：Windows 的 core.autocrlf 会把 LF 检出成 CRLF，而 PUBLIC-TREE.json 记的是
 * 提交里的字节；按工作区读会在 GitHub Actions 上整树误报。git blob 与平台无关。
 */
function readTrackedBlobs(dir, rels) {
  const input = `${rels.map((rel) => `:${rel}`).join('\n')}\n`;
  const result = spawnSync('git', ['-C', dir, 'cat-file', '--batch'], {
    input,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git cat-file 失败：${result.stderr?.toString('utf8') ?? ''}`);
  }
  const out = result.stdout;
  const blobs = new Map();
  let offset = 0;
  for (const rel of rels) {
    const nl = out.indexOf(0x0a, offset);
    if (nl < 0) throw new Error(`git cat-file 输出截断：${rel}`);
    const header = out.subarray(offset, nl).toString('utf8');
    const parts = header.split(' ');
    if (parts[1] !== 'blob') throw new Error(`不是 blob：${rel}（${header}）`);
    const size = Number(parts[2]);
    const start = nl + 1;
    blobs.set(rel, out.subarray(start, start + size));
    offset = start + size + 1;
  }
  return blobs;
}

function verifyManifest(dir, entries) {
  const manifestPath = path.join(dir, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) {
    console.log(`⚠️  没有 ${MANIFEST_NAME}：跳过清单一致性校验（公开仓库里若被删除，请确认这是有意为之）`);
    return { checked: false };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    fail(MANIFEST_NAME, 0, 'manifest-invalid', `不是合法 JSON：${error.message}`);
    return { checked: false };
  }
  if (manifest.schema !== PUBLIC_TREE_SCHEMA) {
    fail(MANIFEST_NAME, 0, 'manifest-schema', `schema=${manifest.schema}，期望 ${PUBLIC_TREE_SCHEMA}`);
  }
  const files = entries.filter((entry) => !entry.isDir && entry.rel !== MANIFEST_NAME);
  const tracked = fs.existsSync(path.join(dir, '.git'));
  const blobs = tracked ? readTrackedBlobs(dir, files.map((entry) => entry.rel)) : null;
  const totalBytes = files.reduce(
    (sum, entry) => sum + (blobs ? blobs.get(entry.rel).length : fs.statSync(entry.abs).size),
    0,
  );
  if (manifest.counts?.files !== files.length) {
    fail(MANIFEST_NAME, 0, 'manifest-count', `清单 ${manifest.counts?.files} 个文件，磁盘 ${files.length} 个`);
  }
  if (manifest.counts?.totalBytes !== totalBytes) {
    fail(MANIFEST_NAME, 0, 'manifest-bytes', `清单 ${manifest.counts?.totalBytes} 字节，磁盘 ${totalBytes} 字节`);
  }
  if (manifest.counts?.withManifest !== files.length + 1) {
    fail(MANIFEST_NAME, 0, 'manifest-count', `withManifest=${manifest.counts?.withManifest}，期望 ${files.length + 1}`);
  }
  const saved = manifest.files ?? {};
  const seen = new Set();
  for (const entry of files) {
    seen.add(entry.rel);
    const record = saved[entry.rel];
    if (!record) { fail(entry.rel, 0, 'manifest-missing-file', '清单里没有这个文件'); continue; }
    const buffer = blobs ? blobs.get(entry.rel) : fs.readFileSync(entry.abs);
    if (record.bytes !== buffer.length) fail(entry.rel, 0, 'manifest-bytes', `清单 ${record.bytes} 字节，实际 ${buffer.length}`);
    if (record.sha256 !== sha256(buffer)) fail(entry.rel, 0, 'manifest-sha256', 'SHA-256 与清单不一致');
  }
  for (const rel of Object.keys(saved)) {
    if (!seen.has(rel) && rel !== MANIFEST_NAME) fail(rel, 0, 'manifest-extra-file', '清单里有、磁盘上没有');
  }
  return { checked: true, files: files.length, totalBytes };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(USAGE); return; }
  let dir = options.dir ? path.resolve(options.dir) : '';
  if (!dir) dir = fs.existsSync(DEFAULT_DIR) ? DEFAULT_DIR : ROOT;
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error(`❌ 目录不存在：${dir}`);
    console.error('code: PUBLIC_TREE_TEST_NO_DIR');
    process.exit(2);
  }

  console.log('公开树检查（P78-S1 / G1）');
  console.log(`目录：${dir}`);
  console.log(`规则：scripts/public-tree.config.mjs（内部台账 ${INTERNAL_DOCS.size} 篇，嵌套 assets 例外 ${NESTED_ASSET_ALLOW.length} 处）`);
  selfTest();

  const tracked = fs.existsSync(path.join(dir, '.git')) ? trackedEntries(dir) : null;
  const entries = tracked ?? walk(dir);
  console.log(`模式：${tracked ? 'git 仓库（只扫 tracked 文件；忽略 node_modules/.git）' : '目录（递归扫描）'}`);
  const tree = buildTree(entries);
  const pathHits = [];
  for (const entry of entries) {
    const probe = entry.isDir ? `${entry.rel}/placeholder` : entry.rel;
    const verdict = forbiddenPath(probe);
    if (verdict) pathHits.push({ rel: entry.rel, rule: verdict.id, reason: verdict.reason });
  }

  let textFiles = 0;
  let binaryFiles = 0;
  const safeCounts = new Map();
  const usedAllows = new Set();
  const contentHits = [];
  for (const entry of entries) {
    if (entry.isDir) continue;
    if (entry.skipContent) continue;
    const buffer = fs.readFileSync(entry.abs);
    if (buffer.subarray(0, 8192).includes(0)) { binaryFiles += 1; continue; }
    textFiles += 1;
    const { hits, safes, usedAllows: used } = scanText(buffer.toString('utf8'), entry.rel);
    for (const [key, count] of safes) safeCounts.set(key, (safeCounts.get(key) ?? 0) + count);
    for (const allow of used) usedAllows.add(allow);
    for (const hit of hits) contentHits.push({ ...hit, file: entry.rel });
  }

  let linkChecked = 0;
  const linkHits = [];
  const usedLinkAllows = new Set();
  for (const entry of entries) {
    if (entry.isDir || entry.skipContent || !/\.md$/i.test(entry.rel)) continue;
    const result = checkLinks(entry.rel, fs.readFileSync(entry.abs, 'utf8'), tree);
    linkChecked += result.checked;
    for (const hit of result.hits) {
      const allow = LINK_ALLOW.find((item) => item.rule === hit.rule
        && ((item.file && item.file === entry.rel) || (item.prefix && entry.rel.startsWith(item.prefix))));
      if (allow) { usedLinkAllows.add(allow); continue; }
      linkHits.push({ ...hit, file: entry.rel });
    }
  }

  const manifest = verifyManifest(dir, entries);

  for (const hit of pathHits) fail(hit.rel, 0, hit.rule, hit.reason);
  for (const hit of contentHits) fail(hit.file, hit.line, hit.rule, hit.display);
  for (const hit of linkHits) fail(hit.file, hit.line, hit.rule, hit.detail);

  const fileCount = entries.filter((entry) => !entry.isDir).length;
  const totalBytes = entries.filter((entry) => !entry.isDir)
    .reduce((sum, entry) => sum + fs.statSync(entry.abs).size, 0);
  console.log(`文件：${fileCount} 个 / ${totalBytes} 字节（其中清单 ${manifest.checked ? '已校验' : '未校验'}）`);
  if (NESTED_ASSET_ALLOW.length) {
    console.log(`嵌套 assets 例外 ${NESTED_ASSET_ALLOW.length} 处（顶层 assets/ 仍为 0）：`);
    for (const entry of NESTED_ASSET_ALLOW) console.log(`  · ${entry.prefix}：${entry.reason}`);
  }
  console.log(`文本扫描：${textFiles} 个（二进制跳过 ${binaryFiles}）`);
  const safeLines = [];
  for (const group of SAFE_PATH_GROUPS) {
    const count = safeCounts.get(`path-${group.id}`) ?? 0;
    if (count) safeLines.push(`${group.id} ${count} 处（${group.reason}）`);
  }
  const placeholderTotal = [...safeCounts.entries()]
    .filter(([key]) => !key.startsWith('path-'))
    .reduce((sum, [, count]) => sum + count, 0);
  if (placeholderTotal) safeLines.push(`占位值 ${placeholderTotal} 处（夹具/模板）`);
  if (safeLines.length) {
    console.log('分类复核（不算豁免）：');
    for (const line of safeLines) console.log(`  · ${line}`);
  }
  if (usedAllows.size) {
    console.log(`显式豁免实际用到 ${usedAllows.size} 条（都有理由）：`);
    for (const entry of usedAllows) console.log(`  · [${entry.rule}] ${entry.file ?? `${entry.prefix}*`}：${entry.reason}`);
  } else {
    console.log('显式豁免 0 条');
  }
  if (usedLinkAllows.size) {
    console.log(`链接豁免 ${usedLinkAllows.size} 条（第三方原样，都有理由）：`);
    for (const entry of usedLinkAllows) console.log(`  · [${entry.rule}] ${entry.file ?? `${entry.prefix}*`}：${entry.reason}`);
  }
  console.log(`链接：${linkChecked} 个相对链接`);

  if (failures) {
    console.error(`\n❌ test-public-tree：${failures} 处命中`);
    console.error('code: PUBLIC_TREE_HIT');
    console.error('error: 公开树里有不该出现的路径/身份/密钥/死链');
    console.error('hint: 改 scripts/public-tree.config.mjs 的进/不进规则并重新导出；'
      + '确属第三方原样/夹具，就在 SCAN_ALLOW 加一条并写理由（理由空着不算）。');
    for (const hit of failureList.slice(0, 60)) {
      const where = hit.line ? `${hit.file}:${hit.line}` : hit.file;
      console.error(`   - ${where} [${hit.rule}] ${hit.detail}`);
    }
    if (failureList.length > 60) console.error(`   …还有 ${failureList.length - 60} 处`);
    process.exit(1);
  }

  console.log(`\n✅ test-public-tree：${fileCount} 个文件 / ${totalBytes} 字节 / 0 命中`
    + `（内部台账 0、顶层 data/state/assets/roles/examples 0、本机路径 0、密钥/QQ/邮箱 0、死链 0；`
    + `嵌套 assets 例外 ${NESTED_ASSET_ALLOW.length} 处已列）`);
}

try {
  main();
} catch (error) {
  console.error(`\n❌ ${error?.stack || error?.message || error}`);
  console.error('code: PUBLIC_TREE_TEST_ERROR');
  process.exit(1);
}
