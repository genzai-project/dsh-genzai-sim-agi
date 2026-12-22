#!/usr/bin/env node
// @domain release
/**
 * 发布隐私门禁（P62-R14）：**发布清单里的每个文件**都不许带主人身份/真实数据根/密钥。
 *
 * 为什么：`release/install-manifest.json` 决定发布包会打包哪些文件，但以前只靠人工复核
 * 「包里有没有主人 QQ、本机路径、`data/` 引用」。2026-12-10 P62-R14 实测：清单里有真实
 * 主人 QQ 与用户目录（测试夹具里长期带着），所以把它钉成门禁。
 *
 * 判据（只读，不联网、不读真实 `data/` 内容、不输出密钥原文）：
 *   ① 身份：`ownerQQ`/`private:` 里的非占位 QQ、`C:\Users\<非占位名>`、手机号、邮箱；
 *   ② 数据：绝对数据根（`<盘>:\...\data\characters|state|mobile|bridge.json`）、
 *      `data/characters/<具体名>`（`<id>`/`char-*` 这类占位不算）；
 *   ③ 路径：`<盘>:\...` 本机绝对路径；系统目录/测试夹具/本机工具根按下面的表分类，
 *      表外的新盘/新根一律失败（提示补分类或清理）；`--strict` 把工具根也逐条列出并失败；
 *   ④ 密钥：`sk-` / `Bearer ` / `token=` / `accessToken` / `password` 后面的非占位值。
 *
 * 与本仓既有口径的关系：
 *   · `scripts/test-personal-paths.mjs` 管「仓库里不许有真实用户名/`private:<真实QQ>`」；
 *     本门禁管「**发布包**里不许有」，且覆盖源码里被反斜杠转义的形式（`<本机路径>`）。
 *   · `scripts/test-release-data-boundary.mjs` 管「数据文件不进清单」；本门禁管
 *     「清单文件的内容里不许引用真实数据/身份」。
 *   · `~/`、`~/.dsh` 是本产品自己的数据目录写法（安装/迁移文档与代码都要用），不是个人标识；
 *     个人形式是展开后的 `C:\Users\<name>` 或 `/<home>/<name>`，由 user-profile-path / file-url 覆盖。
 *   · 角色名：`roles/` 里的「小鲸鱼/小咪/傲娇助手」是随包脱敏示例（RELEASE.md §1），
 *     测试/文档里出现属正常；真实角色名只在 `data/characters/<名>` 里，由 relative-data-path 覆盖。
 *
 * 豁免（两种都必须带理由，理由空着算失败，豁免清单会打印）：
 *   · 文件里写 `<!-- release-privacy:allow <rule> <理由> -->`（JS/Py 也可写 `// ...` / `# ...`）；
 *   · 本脚本的 `ALLOW` 表（按文件或目录前缀）。
 *   分类表（SAFE_PATH_GROUPS）不是「豁免」而是「已知安全形态」：系统目录/夹具占位/本机工具根，
 *   每类带理由打印；`--strict` 下本机工具根也算命中，供发布前逐条过目。
 *
 * 用法：
 *   node scripts/test-release-privacy.mjs            # 发布前门禁（默认口径）
 *   node scripts/test-release-privacy.mjs --strict   # 本机绝对路径逐条列出并失败（人工复核用）
 *
 * 只读：不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'release/install-manifest.json');
const SELF = 'scripts/test-release-privacy.mjs';
const STRICT = process.argv.includes('--strict');
/** 自测时强制走默认口径：`--strict` 会把本机工具根当命中，安全用例会因此"失败"。 */
let strictMode = STRICT;

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) return;
  failures += 1;
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
}

// ── 占位值 / 已知安全形态 ────────────────────────────────────────────────────
/** 夹具里长期使用的假 QQ / 假私聊键。真实号不进这里。 */
const PLACEHOLDER_QQ = new Set([
  '10001', '10086', '100010', '12345', '123456', '1234567', '12345678',
  '100000000', '1000000000', '1000000001', '100200300', '111111', '20002', '30003', '40004',
  '4242424242', '555666777', '987654321', '999999999', '999999', '90001', '90002',
]);

/** `C:\Users\` 后面的占位用户名（模板/夹具）。 */
function isPlaceholderUser(name) {
  const value = String(name || '').toLowerCase();
  if (!value) return true;
  if (value.startsWith('<') || value.startsWith('%') || value.startsWith('{')) return true;
  return ['你', '用户', 'someone', 'somebody', 'example', 'user', 'demo', 'me', 'alice', 'bob',
    'carol', 'test', 'x', 'you', 'username', '本机用户名'].includes(value);
}

function mask(value) {
  const text = String(value ?? '');
  return text.length <= 6 ? '***' : `${text.slice(0, 4)}…***`;
}

/** 高熵/占位判断：低长度、带空白/中文散文、带 test/demo/xxx/顺序串的一律当占位，不当秘密。 */
function isPlaceholderSecret(value) {
  const text = String(value ?? '').trim();
  if (!text) return true;
  if (text.length < 8) return true;
  if (/[\s\u4e00-\u9fff]/.test(text)) return true; // 真凭据不含空白/中文
  if (!/[0-9]/.test(text) || !/[A-Za-z]/.test(text)) return true; // 真凭据是字母+数字混合
  if (/\$\{|process\.env|\benv\./i.test(text)) return true;
  return /(test|demo|example|fixture|fake|dummy|sample|placeholder|change-?me|secret|token|xxx|abcdef|012345|123456|hunter2|testonly|snow|library|finished|system|should-not-leak|tok-|none|unset|dpapi|ciphertext|credential|old-|new-|body|only|http|url|wire|main)/i
    .test(text);
}

const PLACEHOLDER_PHONE = new Set(['13800138000', '13900139000', '18888888888', '10086', '31415926501']);
const EMAIL_LOCAL_PLACEHOLDER = /^(?:noreply|no-reply|user|test|alice|bob|carol|someone|demo|example)$/i;
const EMAIL_DOMAIN_PLACEHOLDER = /^(?:example\.(?:com|org|net)|.*\.test|test|localhost|invalid|foo|bar)$/i;

/**
 * 已知安全的绝对路径前缀。每组带理由，命中这里不算失败（`--strict` 下本机工具根除外）。
 * 新增本机目录时：能清理就清理；确属产品默认/文档示例，就在这里加一行并写清理由。
 */
const SAFE_PATH_GROUPS = [
  {
    id: 'system',
    reason: '系统/工具目录，不是个人数据',
    strict: false,
    prefixes: ['C:/Windows', 'C:/Program', 'C:/ProgramData', 'C:/nodejs', 'C:/DSH'],
  },
  {
    id: 'product-roots',
    reason: '本机工具/数据根的默认值与安装排障示例（只含目录字符串，不含数据本体或身份）；'
      + '改默认会改产品行为，P62-R14 不做，发布说明需注明；--strict 可逐条复核',
    strict: true,
    prefixes: ['<本机路径>', '<本机路径>', '<本机路径>', '<本机路径>',
      '<本机路径>', '<本机路径>', '<本机路径>', '<本机路径>', '<本机路径>',
      '<本机路径>', '<本机路径>', '<本机路径>', 'D:/deepseek', 'D:/Tools', 'D:/软件',
      'D:/Comfy-Desktop', 'D:/deepseekwork', 'D:/dshwork', 'D:/surfcore', 'D:/surfcore-poc',
      'D:/backup', '<本机路径>', '<本机路径>'],
  },
  {
    id: 'fixtures',
    reason: '测试夹具/占位路径（假值，不含真实数据）',
    strict: false,
    prefixes: ['<本机路径>', '<本机路径>', '<本机路径>', '<本机路径>', '<本机路径>', '<本机路径>',
      '<本机路径>', 'D:/secret', 'D:/out', 'D:/data', 'D:/ref', 'D:/inbox', 'D:/subs', 'D:/path',
      'D:/dir', 'D:/work', 'D:/cache', 'D:/x', 'D:/a', 'D:/GENZAI-DATA', 'D:/Windows',
      'D:/elsewhere', 'D:/missing.png', 'D:/a.json', 'D:/sub.srt', 'D:/x.mp4', 'D:/a.png',
      'C:/secret', 'C:/tmp', 'C:/out', 'C:/test',
      'C:/Temp', 'C:/repo', 'C:/pet-test-dir', 'C:/definitely-not-exists', 'C:/genzai-demo',
      'C:/a', 'C:/a.png', 'C:/A', 'C:/x', 'C:/elsewhere', 'C:/old', 'C:/fake', 'C:/win', 'C:/AI/',
      'X:/', 'D:/custom', 'D:/inherited', 'E:/character-card',
      'E:/inner-state', 'E:/memory', 'E:/prompt'],
    loose: ['D:/genzai-test-', '<本机路径>'],
  },
  {
    // P80：Tela / Mirli / Mindustry 是本机自备外部引擎，默认路径是产品默认值（均可用 env/配置覆盖），
    // 不含密钥或用户数据；--strict 仍会逐条列出供发布前复核。
    id: 'external-engines',
    reason: '本机自备外部引擎/伴生工具的默认路径（Tela/Mirli/Mindustry/协议文档），只含路径，不含密钥或数据',
    strict: true,
    prefixes: ['<本机路径>', '<本机路径>', '<本机路径>', '<本机路径>', '<本机路径>'],
  },
];

/** 不是「豁免」，而是把文档示例里合法的相对数据路径认出来（`<id>`、`char-*` 等）。 */
function isPlaceholderDataSegment(segment) {
  const value = stripCjkTail(segment);
  if (!value) return true;
  if (/^[<{[$…*]/.test(value)) return true;
  if (/^(?:id|index\.json|current\.json)$/i.test(value)) return true;
  return /^(?:char-|qq-|group-|private-|p\d|c\d+|char\d+|[a-z]{1,3}\d+)/i.test(value);
}

/** 显式豁免表（按清单文件或目录前缀）。每条必须写理由；打印时会列出来。 */
const ALLOW = [
  {
    rule: 'email-address',
    file: 'LICENSE',
    reason: '许可证版权署名邮箱（公开发布所必需，不是运行期隐私）',
  },
  {
    rule: 'email-address',
    prefix: 'plugins/dsh-genzai-sim-agi/mobile/vendor/',
    reason: '第三方依赖许可证里的作者邮箱（随依赖发布）',
  },
  // P73-S3 固定进来的 wechatauto-replica（Apache-2.0）源码/元数据原样保留（vendor/MANIFEST.sha256 逐字节校验，
  // 不能改上游文件）；里面的 Windows 示例路径、用户目录占位与作者邮箱都是第三方文档/代码，不是本项目运行期隐私。
  // 豁免严格限定在 wechat-helper/vendor/ 前缀，不覆盖我们自己写的 helper/ 代码与 README。
  {
    rule: 'local-abs-path',
    prefix: 'plugins/dsh-genzai-sim-agi/lib/capabilities/audio-local.js',
    reason: 'P76-S4 本地听音依赖默认路径（audio.cpp CLI/模型根，均可用环境变量覆盖；只读本地依赖、不含密钥）',
  },
  {
    rule: 'local-abs-path',
    prefix: 'src/capabilities/adapters/local.',
    reason: 'P76-S4 本地听音适配器 manifest 的 health.checks 默认模型/CLI 路径（只读健康检查，可用环境变量覆盖，不含密钥）',
  },
  {
    rule: 'local-abs-path',
    prefix: 'wechat-helper/vendor/',
    reason: '第三方 wechatauto-replica 原样固定源码/元数据里的示例占位路径（Apache-2.0；MANIFEST 逐字节校验）',
  },
  {
    rule: 'home-path',
    prefix: 'wechat-helper/vendor/',
    reason: '第三方 wechatauto-replica 原样固定文档/示例里的 ~ 用户目录占位（非本项目运行期路径）',
  },
  {
    rule: 'email-address',
    prefix: 'wechat-helper/vendor/',
    reason: '第三方 wechatauto-replica 许可证/元数据里的作者邮箱（随依赖发布，与 mobile/vendor 同口径）',
  },
  {
    rule: 'data-root-abs',
    file: 'scripts/test-qq-owner-delivery.mjs',
    reason: '夹具：断言敏感路径识别，只有路径字符串、不含数据内容',
  },
];

// ── 规则 ─────────────────────────────────────────────────────────────────────
/**
 * 每条规则：`pattern` 必须带 g；`valueOf(match)` 取要判定的值；`judge(value, match)` 返回
 * · null          → 命中（失败）
 * · 'noise'       → 正则误命中，忽略
 * · { safe, note }→ 已知安全形态（分类/占位），不算豁免也不算命中
 */
const RULES = [
  {
    id: 'owner-qq',
    label: '主人 QQ（ownerQQ 后的非占位号）',
    pattern: /ownerQQ\s*[:=]\s*['"`]?(\d{5,12})/g,
    valueOf: (m) => m[1],
    judge: (value) => (PLACEHOLDER_QQ.has(value) ? { safe: 'placeholder-qq' } : null),
  },
  {
    id: 'private-key',
    label: '私聊键里的非占位 QQ（private:<号>）',
    pattern: /\bprivate:\s*(\d{5,12}(?!\d))/g,
    valueOf: (m) => m[1],
    judge: (value) => (PLACEHOLDER_QQ.has(value) ? { safe: 'placeholder-qq' } : null),
  },
  {
    id: 'user-profile-path',
    label: '本机用户目录（C:\\Users\\<真实用户名>）',
    pattern: /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}([^\\/\s"'`]+)/g,
    valueOf: (m) => m[1],
    judge: (value) => {
      if (/[+*?[\](){}|$^\\]/.test(value)) return 'noise'; // 正则源码 `C:\\Users\\(?!<|…)`
      return isPlaceholderUser(value) ? { safe: 'placeholder-user' } : null;
    },
  },
  {
    id: 'local-abs-path',
    label: '本机绝对路径（分类表外）',
    pattern: /[A-Za-z]:\\{1,2}[^\\\s"'`<>|*?()[\]{}$^;%,]+(?:\\{1,2}[^\\\s"'`<>|*?()[\]{}$^;%,]+)*/g,
    valueOf: (m) => m[0],
    judge: (value) => judgeLocalPath(value),
  },
  {
    id: 'data-root-abs',
    label: '绝对数据根（…\\data\\characters|state|mobile|bridge.json）',
    pattern: /[A-Za-z]:[\\/]{1,2}[^\s"'`]*?[\\/]{1,2}data[\\/]{1,2}(?:characters|state|mobile|bridge\.json)/g,
    valueOf: (m) => m[0],
    judge: () => null,
  },
  {
    id: 'relative-data-path',
    label: '相对数据路径里的具体角色目录（data/characters/<具体名>）',
    pattern: /\bdata[\\/]{1,2}characters[\\/]{1,2}([^\\/\s"'`]+)/g,
    valueOf: (m) => m[1],
    judge: (value) => (isPlaceholderDataSegment(value) ? { safe: 'placeholder-data-segment' } : null),
  },
  {
    id: 'phone-number',
    label: '手机号（非占位）',
    pattern: /(?<![0-9A-Fa-f])1[3-9]\d{9}(?![0-9A-Fa-f])/g,
    valueOf: (m) => m[0],
    judge: (value) => (PLACEHOLDER_PHONE.has(value) ? { safe: 'placeholder-phone' } : null),
  },
  {
    id: 'email-address',
    label: '邮箱（非占位域名）',
    pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    valueOf: (m) => m[0],
    judge: (value) => {
      const [local, domain] = value.split('@');
      return EMAIL_LOCAL_PLACEHOLDER.test(local) || EMAIL_DOMAIN_PLACEHOLDER.test(domain)
        ? { safe: 'placeholder-email' }
        : null;
    },
  },
  {
    id: 'secret-sk',
    label: 'sk- 密钥（非占位）',
    pattern: /\bsk-[A-Za-z0-9_-]{8,}/g,
    valueOf: (m) => m[0],
    judge: (value) => (isPlaceholderSecret(value) ? { safe: 'placeholder-secret' } : null),
  },
  {
    id: 'bearer-token',
    label: 'Bearer 令牌（非占位）',
    pattern: /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/g,
    valueOf: (m) => m[1],
    judge: (value) => (isPlaceholderSecret(value) ? { safe: 'placeholder-secret' } : null),
  },
  {
    id: 'token-literal',
    label: 'accessToken/password/secret/token 的字面值（非占位）',
    pattern: /\b(?:accessToken|password|secret|token)\s*[:=]\s*['"`]([^'"`\n]{4,})['"`]/gi,
    valueOf: (m) => m[1],
    judge: (value) => (isPlaceholderSecret(value) ? { safe: 'placeholder-secret' } : null),
  },
  {
    id: 'file-url',
    label: '指向个人目录的 file:/// 地址',
    pattern: /file:\/\/\/[^\s"'`)]*/g,
    valueOf: (m) => m[0],
    judge: (value) => {
      const users = /[\\/]Users[\\/]([^\\/\s"'`]+)/.exec(value);
      if (users) return isPlaceholderUser(users[1]) ? { safe: 'placeholder-user' } : null;
      const profiles = /[\\/]\.dsh[\\/]profiles[\\/]([^\\/\s"'`]+)/.exec(value);
      if (profiles && !/^(?:<|%|\{|desktop$|default$)/i.test(profiles[1])) return null;
      return { safe: 'system-or-template-url' };
    },
  },
  {
    id: 'home-path',
    label: '~ 下的个人路径（`~/.dsh` 是产品数据目录写法，不算）',
    pattern: /(?:^|[\s"'`(=])~\/([^\s"'`)]+)/g,
    valueOf: (m) => m[1],
    judge: (value) => (isKnownHomeSegment(value) ? { safe: 'product-home' } : null),
  },
];

const KNOWN_HOME_SEGMENTS = new Set([
  '.dsh', '.ssh', '.config', '.local', '.cache', '.npm', '.ollama', '.claude', '.codex',
  'AppData', 'Documents', 'Desktop', 'Downloads', '<', '${',
]);

/** 路径后面常粘着中文标点/说明（`~/.dsh；要跑…`、`<本机路径>；模型…`），先切掉。 */
function stripCjkTail(value) {
  return String(value ?? '').split(/[；，。、（）【】「」『』：？！…—\u3000]/)[0];
}

function isKnownHomeSegment(value) {
  const first = stripCjkTail(value).split(/[\\/]/)[0];
  if (!first || first.startsWith('<') || first.startsWith('$') || first.startsWith('{') || first === '…') return true;
  return KNOWN_HOME_SEGMENTS.has(first);
}

/** 把 `<本机路径>` / `<本机路径>` 归一成 `d:/ai/x`，按「整段前缀」比较（Windows 大小写不敏感）。 */
function normalizePath(value) {
  return String(value).replace(/\\{1,2}/g, '/').replace(/\/+$/, '');
}

function matchesPrefix(normalized, prefix) {
  const left = normalized.toLowerCase();
  const right = prefix.replace(/\\{1,2}/g, '/').replace(/\/+$/, '').toLowerCase();
  return left === right || left.startsWith(`${right}/`);
}

function judgeLocalPath(value) {
  const raw = stripCjkTail(value);
  const normalized = normalizePath(raw);
  if (normalized.length < 6) return 'noise'; // 正则源码误命中（`t:\s`、`<本机路径>` 之类）
  if (/[+*?[\](){}|]/.test(raw) || /\\\./.test(String(value))) return 'noise'; // 正则源码（`S:\s+.+\.json`）
  if (/\\\//.test(String(value)) || normalized.includes('//')) return 'noise'; // 正则转义 `<本机路径>`
  if (/\.(?:test|exec|replace|join|split|match|includes)$/.test(normalized)) return 'noise'; // 正则字面量
  if (/\/\.{3}(\/|$)|／…/.test(normalized) || normalized.includes('/…')) return 'noise'; // 文档省略号
  if (normalized === 'C:' || /^[A-Za-z]:$/.test(normalized)) return 'noise'; // 裸盘符
  if (normalized.toLowerCase() === 'd:/ai') return { safe: 'path-product-roots' }; // 文档里被截断的根
  if (matchesPrefix(normalized, 'C:/Users')) return 'noise'; // 由 user-profile-path 判定
  for (const group of SAFE_PATH_GROUPS) {
    const matched = (group.prefixes || []).some((prefix) => matchesPrefix(normalized, prefix))
      || (group.loose || []).some((prefix) => normalized.toLowerCase().startsWith(prefix.toLowerCase()));
    if (!matched) continue;
    // `--strict`：本机工具根也要逐条列出，供发布前人工复核（默认口径只做分类统计）
    if (group.strict && strictMode) return null;
    return { safe: `path-${group.id}`, group };
  }
  return null;
}

// ── 规则自测：每条都必须真的能失败（不能只写在注释里） ─────────────────────
function collect(text) {
  const hits = [];
  const safes = [];
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    let match;
    while ((match = rule.pattern.exec(text ?? '')) !== null) {
      const value = rule.valueOf(match);
      const verdict = rule.judge(value, match);
      const line = text.slice(0, match.index).split('\n').length;
      if (verdict === 'noise') { /* 忽略 */ } else if (verdict) safes.push({ rule: rule.id, value, verdict, line });
      else hits.push({ rule: rule.id, label: rule.label, value, line });
      if (match.index === rule.pattern.lastIndex) rule.pattern.lastIndex += 1;
    }
  }
  return { hits, safes };
}

let selfTestsRun = 0;
{
  const strictSaved = strictMode;
  strictMode = false; // 正/反例按默认口径判，别被 --strict 干扰
  const hitCases = [
    ['owner-qq', "ownerQQ: '314159265'"],
    ['private-key', 'key = "private:314159265"'],
    ['user-profile-path', '<本机路径>'],
    ['local-abs-path', '<本机路径>'],
    ['data-root-abs', 'D:\\\\work\\\\repo\\\\data\\\\state\\\\x.json'],
    ['relative-data-path', 'data/characters/真名角色/'],
    ['phone-number', '联系 13912345678'],
    ['email-address', 'real.person@qq.com'],
    ['secret-sk', 'key=sk-a1b2c3d4e5f6g7h8i9j0k1l2'],
    ['bearer-token', 'Authorization: Bearer a1b2c3d4e5f6g7h8'],
    ['token-literal', "token: 'a1b2c3d4e5f6g7h8i9j0'"],
    ['file-url', 'file:///<本机路径>'],
    ['home-path', '~/私人/x.md'],
  ];
  for (const [rule, sample] of hitCases) {
    selfTestsRun += 1;
    ok(collect(sample).hits.some((hit) => hit.rule === rule), `规则自测：${rule} 能命中正例`);
  }
  const safeCases = [
    ['owner-qq', "ownerQQ: '10001'"],
    ['private-key', 'key = "private:10001"'],
    ['user-profile-path', 'C:\\\\Users\\\\<本机用户名>\\\\.dsh\\\\x'],
    ['local-abs-path', '<本机路径>'],
    ['relative-data-path', 'data/characters/<id>/memory-v2/'],
    ['phone-number', '13800138000'],
    ['email-address', 'user@example.com'],
    ['secret-sk', 'sk-TESTONLY0000000000000000000000'],
    ['bearer-token', 'Bearer test-token'],
    ['token-literal', "token: 'tok-test'"],
    ['file-url', 'file:///C:/Users/<用户>/x.png'],
    ['home-path', '~/.dsh/profiles/desktop'],
  ];
  for (const [rule, sample] of safeCases) {
    selfTestsRun += 1;
    ok(!collect(sample).hits.some((hit) => hit.rule === rule), `规则自测：${rule} 不误伤占位值`);
  }
  ok(SELF === 'scripts/test-release-privacy.mjs', '自身路径登记正确');
  ok(RULES.length >= 12, `规则数 ${RULES.length} 条（覆盖身份/路径/数据/密钥四类）`);
  selfTestsRun += 2;
  strictMode = strictSaved;
}

// ── 读清单 ───────────────────────────────────────────────────────────────────
let manifest = null;
try {
  manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
} catch (error) {
  console.error('❌ 读不到发布清单');
  console.error('code: PRIVACY_MANIFEST_MISSING');
  console.error(`error: ${MANIFEST} 不存在或不是合法 JSON（${error.message}）`);
  console.error('hint: 先在干净工作区跑 node scripts/release-manifest.mjs 生成清单');
  process.exit(1);
}
const files = Object.keys(manifest.files ?? {}).sort();
if (!files.length) {
  console.error('❌ 发布清单为空');
  console.error('code: PRIVACY_MANIFEST_EMPTY');
  console.error('error: release/install-manifest.json 的 files 为空');
  console.error('hint: 重跑 node scripts/release-manifest.mjs');
  process.exit(1);
}

// ── 逐文件扫描 ───────────────────────────────────────────────────────────────
const allowComments = []; // 文件内显式豁免
const invalidAllows = [];
const hits = [];
const explicitAllows = []; // 实际用到的 ALLOW 表条目
const classStats = new Map(); // 分类命中：路径组/占位类型 → 次数
let scanned = 0;
let binary = 0;
let skippedSelf = 0;

for (const rel of files) {
  if (rel === SELF) { skippedSelf += 1; continue; } // 夹具正例必然像泄漏，不能扫自己
  let buffer;
  try {
    buffer = fs.readFileSync(path.join(ROOT, rel));
  } catch {
    hits.push({ rule: 'missing-file', label: '清单里的文件读不到', value: rel, file: rel, line: 0 });
    continue;
  }
  if (buffer.subarray(0, 8192).includes(0)) { binary += 1; continue; }
  const text = buffer.toString('utf8');
  scanned += 1;

  const fileAllows = new Set();
  const allowRe = /release-privacy:allow\s+([a-z][a-z0-9-]*)\s+([^\n]+)/g;
  let allowMatch;
  while ((allowMatch = allowRe.exec(text)) !== null) {
    const ruleId = allowMatch[1];
    const reason = allowMatch[2].replace(/-->\s*$/, '').replace(/\*\/\s*$/, '').trim();
    if (!reason || reason.length < 4) { invalidAllows.push(`${rel} [${ruleId}] 理由为空`); continue; }
    if (!RULES.some((rule) => rule.id === ruleId)) { invalidAllows.push(`${rel} [${ruleId}] 不是已知规则`); continue; }
    fileAllows.add(ruleId);
    allowComments.push({ file: rel, rule: ruleId, reason });
  }

  const { hits: fileHits, safes } = collect(text);
  for (const safe of safes) {
    const key = safe.verdict.safe ?? 'unknown';
    classStats.set(key, (classStats.get(key) ?? 0) + 1);
  }
  for (const hit of fileHits) {
    if (fileAllows.has(hit.rule)) { allowComments.push({ file: rel, rule: hit.rule, reason: '（文件内 allow 已覆盖）', covered: true }); continue; }
    const tableAllow = ALLOW.find((entry) => entry.rule === hit.rule
      && ((entry.file && entry.file === rel) || (entry.prefix && rel.startsWith(entry.prefix))));
    if (tableAllow) {
      if (!explicitAllows.some((entry) => entry === tableAllow)) explicitAllows.push(tableAllow);
      continue;
    }
    hits.push({ ...hit, file: rel });
  }
}

// ── 输出 ─────────────────────────────────────────────────────────────────────
const groupSummary = () => {
  const parts = [];
  for (const group of SAFE_PATH_GROUPS) {
    const count = classStats.get(`path-${group.id}`) ?? 0;
    if (count) parts.push(`${group.id} ${count} 处（${group.reason}）`);
  }
  const placeholderTotal = [...classStats.entries()]
    .filter(([key]) => key !== 'unknown' && !key.startsWith('path-'))
    .reduce((sum, [, count]) => sum + count, 0);
  if (placeholderTotal) parts.push(`占位值 ${placeholderTotal} 处（夹具/模板）`);
  return parts;
};

const allowLines = [
  ...ALLOW.map((entry) => `  · [${entry.rule}] ${entry.file ?? `${entry.prefix}*`}：${entry.reason}`),
  ...allowComments.filter((entry) => !entry.covered)
    .map((entry) => `  · [${entry.rule}] ${entry.file}：${entry.reason}`),
];

if (invalidAllows.length) {
  console.error(`❌ 有 ${invalidAllows.length} 条 allow 注释不合法（理由空着不算豁免）`);
  for (const line of invalidAllows.slice(0, 20)) console.error(`   - ${line}`);
  console.error('code: PRIVACY_ALLOW_INVALID');
  console.error('error: release-privacy:allow 缺少理由或规则名写错');
  console.error('hint: 写成 <!-- release-privacy:allow <rule> <理由> -->；rule 见下方规则表');
}

if (hits.length) {
  console.error(`\n❌ 发布隐私门禁：${hits.length} 处命中（扫描 ${scanned} 个文件，清单 ${files.length} 个）`);
  console.error('code: PRIVACY_HIT');
  console.error('error: 发布清单里的文件带主人身份/真实数据根/密钥模式');
  console.error('hint: 能清理就清理（换占位值）；确属模板/文档示例就在文件里写 '
    + '<!-- release-privacy:allow <rule> <理由> -->，或在脚本 ALLOW 表加一条并写理由；'
    + '本机绝对路径可在 SAFE_PATH_GROUPS 里补分类。');
  for (const hit of hits.slice(0, 40)) {
    const display = hit.rule === 'user-profile-path' ? `${hit.value}`
      : hit.rule === 'local-abs-path' || hit.rule === 'data-root-abs' ? hit.value
        : mask(hit.value);
    console.error(`   - ${hit.file}:${hit.line || '?'} [${hit.rule}] ${display}（${hit.label}）`);
  }
  if (hits.length > 40) console.error(`   …还有 ${hits.length - 40} 处（用 --strict 复核本机路径）`);
  process.exit(1);
}

if (failures) {
  console.error(`\n❌ test-release-privacy 规则自测失败 ${failures} 项`);
  console.error('code: PRIVACY_SELFTEST');
  console.error('error: 规则不再能命中正例或开始误伤占位值');
  console.error('hint: 修 RULES/judge，别删自测');
  process.exit(1);
}

console.log(`发布隐私门禁：清单 ${files.length} 个文件 → 扫描 ${scanned} 个`
  + `（二进制跳过 ${binary}，本门禁自身跳过 ${skippedSelf}）`);
console.log(`规则 ${RULES.length} 条：${RULES.map((rule) => rule.id).join('、')}`);
console.log(`规则自测 ${selfTestsRun} 项通过（每条规则 1 正例 1 反例）`);
const groups = groupSummary();
if (groups.length) {
  console.log(`分类复核：${groups.length} 类（不算豁免，--strict 可看工具根逐条）`);
  for (const line of groups) console.log(`  · ${line}`);
}
if (allowLines.length) {
  console.log(`显式豁免 ${allowLines.length} 条（都有理由）：`);
  for (const line of allowLines) console.log(line);
} else {
  console.log('显式豁免 0 条');
}
console.log(`✅ test-release-privacy：0 命中${STRICT ? '（严格模式）' : ''}`);
