#!/usr/bin/env node
/**
 * 只读检查：`config.example.json` 的每个叶子键，在运行时代码里是否有「读点」。
 *
 * 目的（P55-R4）：P28 删黑话引擎后 `slangQuery/slangSubmit` 仍躺在模板/工具开关名单里；
 * 旧 social/proactive 段也只剩写回、没人读。这类「有键无读点」会骗用户以为开关有用。
 *
 * 判定（宽松但可解释）：
 *   1. 直接读点：源码里出现 `cfg.a.b` / `cfg?.a?.b`（允许中间任意空白与 `?`）；
 *   2. 引号读点：叶子名在运行时代码里以字符串出现（工具开关 `v2ToolEnabled('sendVoice')`、
 *      `toolFlags` 名单这类动态读取）；
 *   3. 显式间接读点：`KNOWN_INDIRECT` 里逐条写理由（插件读、UI 读、动态拼路径等）。
 *
 * 用法：
 *   node scripts/check-config-keys.mjs            # 人读报告
 *   node scripts/check-config-keys.mjs --json     # 机器读
 *   node scripts/check-config-keys.mjs --strict   # 有「有键无读点」时退出 1
 * 退出码默认 0（只读检查，不阻断）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'config.example.json');
const SCAN_DIRS = ['src', path.join('plugins', 'dsh-genzai-sim-agi', 'lib'), path.join('plugins', 'dsh-genzai-sim-agi', 'src-ui')];
const SKIP_FILES = new Set([path.join('plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js')]);

/** 键名或前缀 → 一句为什么它没有字面读点（但确实被读）。以 `.` 结尾的按前缀匹配。 */
const KNOWN_INDIRECT = Object.freeze({
  'admin.qq': 'admin 归一化按对象整体读取（admin 身份服务消费）',
  'admin.biliMid': '读取方按 admin 对象整体使用',
  // 动态 key：cfg.socialV2?.localText?.roles?.[role]（role 由工具角色名决定）。
  'socialV2.localText.roles.': '按角色名动态取 keys（roles?.[role]），没有字面路径',
  // 叶子名只有两个字母（by），启发式判断不到；由 subsystems/config.js 归一化后读取。
  'subsystems.commands.reclaim.by': 'subsystems/config.js 归一化 reclaim.by（`by` 太短，启发式不判）',
});

function knownIndirect(key) {
  if (KNOWN_INDIRECT[key]) return KNOWN_INDIRECT[key];
  for (const [prefix, reason] of Object.entries(KNOWN_INDIRECT)) {
    if (prefix.endsWith('.') && key.startsWith(prefix)) return reason;
  }
  return '';
}

export function flattenLeaves(value, prefix = '', out = []) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of Object.keys(value)) {
      // 说明键（`_comment*`）只给人看，不是配置：不参与「有键无读点」判定（P61-R8）。
      // 当前 config.example.json 没有说明键（说明留在 scripts/config-example.template.json），
      // 这条跳过是防御：将来若有人把说明写进示例，门禁不会把它当死键。
      if (key.startsWith('_comment')) continue;
      flattenLeaves(value[key], prefix ? `${prefix}.${key}` : key, out);
    }
  } else {
    out.push(prefix);
  }
  return out;
}

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'legacy') continue;
      walk(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `cfg.a.b` / `cfg?.a?.b` 形式的直接读点（不要求以 cfg 开头：任何对象上的同名路径都算）。 */
export function directReadRe(key) {
  const parts = String(key).split('.').map(escapeRe);
  const body = parts.join('\\s*\\??\\.\\s*');
  return new RegExp(`(?:[A-Za-z_$][\\w$]*\\s*\\??\\.\\s*)?${body}\\b`);
}

function quotedRe(leaf) {
  return new RegExp(`(['"\`])${escapeRe(leaf)}\\1`);
}

/** 叶子名以属性访问出现（`.maxFish` / `?.idleThresholdMs` / `['maxFish']`）——归一化/改名读取走这条。 */
function leafAccessRe(leaf) {
  if (leaf.length < 3) return null;
  return new RegExp(`(?:\\?\\.|\\.|\\[\\s*['"\`])\\s*${escapeRe(leaf)}\\b`);
}

/**
 * 457 个键 × 476 个文件的全量正则扫描是这条门禁 ~50s 的来源（每个键重建正则、各自扫一遍全文）。
 * 改成**扫描一遍语料、把命中结构收进集合**：
 *   1. 链式属性访问（`cfg.a.b` / `a.b` / `x?.a?.b`）——一次 matchAll 拆出所有子路径，
 *      与 `directReadRe` 的「任意接收者 + 可选 `?.` + 末尾 \b」等价（子路径枚举覆盖接收者有无）；
 *   2. 引号字面量（`'leaf'`）——一次 matchAll 收成集合，替代每个键一次全文正则；
 *   3. 非标识符片段/单段键仍回退到原 `directReadRe`（数量极少）。
 * 输出与旧实现逐字节一致由 `test-config-keys.mjs` 的 `--json` 基线 diff 兜底（P61-R7）。
 */
function directHitKeys(keys, corpus) {
  const keySet = new Set(keys);
  const hits = new Set();
  const chainRe = /[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)+/g;
  for (const match of corpus.matchAll(chainRe)) {
    const parts = match[0].split(/\s*\??\.\s*/);
    for (let start = 0; start < parts.length; start += 1) {
      for (let end = start + 2; end <= parts.length; end += 1) {
        const sub = parts.slice(start, end).join('.');
        if (keySet.has(sub)) hits.add(sub);
      }
    }
  }
  for (const key of keys) {
    if (hits.has(key)) continue;
    // 单段键或含非标识符片段的键：不能靠链式扫描还原，回退原正则（这类键很少）。
    if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(key)) {
      if (directReadRe(key).test(corpus)) hits.add(key);
    }
  }
  return hits;
}

/** 语料里出现过的引号字面量（替代每个键一次全文 `(['"\`])leaf\1`）。 */
function quotedTokens(corpus) {
  const tokens = new Set();
  for (const match of corpus.matchAll(/(['"`])([^'"`\n]*?)\1/g)) tokens.add(match[2]);
  return tokens;
}

export function scanConfigKeys({ exampleFile = EXAMPLE, sourceFiles = null } = {}) {
  const example = JSON.parse(fs.readFileSync(exampleFile, 'utf8'));
  const keys = flattenLeaves(example).sort();
  const files = sourceFiles ?? SCAN_DIRS.flatMap((dir) => walk(path.join(ROOT, dir)))
    .filter((file) => !SKIP_FILES.has(path.relative(ROOT, file)));
  const corpus = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const directHits = directHitKeys(keys, corpus);
  const quoted = quotedTokens(corpus);
  const deadKeys = [];
  const indirect = [];
  const allowlisted = [];
  for (const key of keys) {
    const leaf = key.split('.').pop();
    const known = knownIndirect(key);
    if (known) { allowlisted.push({ key, reason: known }); continue; }
    if (directHits.has(key)) continue;
    if (leaf.length >= 3 && quoted.has(leaf)) { indirect.push({ key, via: `'${leaf}'` }); continue; }
    const leafAccess = leafAccessRe(leaf);
    if (leafAccess && corpus.includes(leaf) && leafAccess.test(corpus)) { indirect.push({ key, via: `.${leaf}` }); continue; }
    deadKeys.push({ key, hint: 'config.example.json 有键，但运行时代码没有任何读点（删键或补读点）' });
  }
  return {
    ok: deadKeys.length === 0,
    checked: keys.length,
    sourceFiles: files.length,
    deadKeys,
    indirect,
    allowlisted,
  };
}

function main() {
  const json = process.argv.includes('--json');
  const strict = process.argv.includes('--strict');
  const report = scanConfigKeys();
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`config.example.json 叶子键 ${report.checked} 个；扫描 ${report.sourceFiles} 个运行时 js。`);
    if (report.deadKeys.length) {
      console.log(`\n❌ 有键无读点 ${report.deadKeys.length} 个：`);
      for (const item of report.deadKeys) console.log(`   - ${item.key}（${item.hint}）`);
    } else {
      console.log('\n✅ 每个模板键都有读点（直接 / 引号 / 显式间接）。');
    }
    if (report.allowlisted.length) console.log(`   显式间接：${report.allowlisted.map((x) => x.key).join('、')}`);
  }
  if (strict && !report.ok) process.exit(1);
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
