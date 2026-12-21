#!/usr/bin/env node
/**
 * backfill-tags.mjs —— P61-R19：按 `package.json` 的版本历史补本地 annotated tag。
 *
 * 为什么：P60 起只在收口轮打 tag，之前的 1.0.x–1.18.0 从没打过（本地只有 v1.0.0 / v1.19.0），
 * 发布演练时「哪一版对应哪个提交」只能翻 CHANGELOG。这里把「版本 → 首次出现的提交」从 git
 * 历史里算出来，先 dry-run 给人核对，确认后才 `git tag -a`。
 *
 * 两种模式：
 *   （默认）dry-run：逐提交比对 `package.json` 的 `version`，打印
 *                     版本 / 提交 / 日期 / tag 是否已存在 / 备注；**什么都不改**。
 *   --apply        真正打 `v<版本>` 的 annotated tag（message = 版本号 + 提交标题一行）。
 *                   已存在的一律跳过（只报告它指向哪个提交）；不 push、不加远端、不删 tag、不碰工作区。
 *
 * 边界（写死，P61 计划 §6 风险表）：
 *   · 同一版本出现在多个提交 → 取**首次出现**该版本的提交（不取最后一次）；
 *   · 版本号回退（如 1.18.0 → 1.17.0）→ 不猜，备注「回退」，仍按首次出现映射；
 *   · 一个提交 bump 多级 → 正常映射；被跳过的版本单列「无对应提交」并跳过，不猜提交；
 *   · 已存在 tag 指向的提交与「首次出现」不同 → 只报告，不改写 tag；
 *   · 注释 tag 的 tagger 日期是**补打时间**（今天），版本日期看提交日期；这点写进输出。
 *
 * 用法：
 *   node scripts/backfill-tags.mjs                    # dry-run（默认）
 *   node scripts/backfill-tags.mjs --apply            # 打 tag
 *   node scripts/backfill-tags.mjs --from 1.1.0 --to 1.18.0
 *   node scripts/backfill-tags.mjs --json             # 机器可读输出（证据/报表用）
 *   node scripts/backfill-tags.mjs --ref <rev>        # 从别的 ref 算（默认 HEAD；只读）
 */
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const JSON_OUT = args.includes('--json');
const HELP = args.includes('--help') || args.includes('-h');

if (HELP) {
  console.log('用法：node scripts/backfill-tags.mjs [--apply] [--from <版本>] [--to <版本>] [--ref <rev>] [--json]');
  console.log('默认 dry-run：只打印版本 → 提交 → 日期 → tag 状态 → 备注；--apply 才打 annotated tag（不 push、不加远端）。');
  process.exit(0);
}

function argOf(name, fallback) {
  const eq = args.find((item) => item.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : fallback;
}

const REF = argOf('--ref', 'HEAD');
const FROM = argOf('--from', null);
const TO = argOf('--to', null);

function git(gitArgs) {
  return execFileSync('git', ['-C', ROOT, ...gitArgs], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

function gitBuffer(gitArgs, input) {
  return execFileSync('git', ['-C', ROOT, ...gitArgs], {
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 512 * 1024 * 1024,
  });
}

// ── 版本号工具 ────────────────────────────────────────────────────────────
/** 标准 x.y.z（允许 v 前缀 / 预发布后缀单独记在 pre）；返回 null = 不参与排序比较。 */
function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(text ?? '').trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? '' };
}

function compareVersion(a, b) {
  const left = typeof a === 'string' ? parseVersion(a) : a;
  const right = typeof b === 'string' ? parseVersion(b) : b;
  if (!left || !right) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1; // 正式版 > 预发布
  if (!right.pre) return -1;
  return left.pre < right.pre ? -1 : 1;
}

/**
 * 被跳过的版本（「无对应提交」候选）。
 * 规则只列**可预期的下一版**：同 minor 的中间补丁号、同主版本的中间 X.Y.0；
 * 跨大版本只列中间的 X.0.0。不枚举「从没出现过的补丁序列」，避免猜。
 */
function skippedBetween(fromText, toText) {
  const from = parseVersion(fromText);
  const to = parseVersion(toText);
  if (!from || !to || compareVersion(from, to) >= 0) return [];
  const out = [];
  if (from.major !== to.major) {
    for (let major = from.major + 1; major < to.major; major += 1) out.push(`${major}.0.0`);
    return out;
  }
  if (from.minor !== to.minor) {
    for (let minor = from.minor + 1; minor < to.minor; minor += 1) out.push(`${from.major}.${minor}.0`);
    return out;
  }
  for (let patch = from.patch + 1; patch < to.patch; patch += 1) out.push(`${from.major}.${from.minor}.${patch}`);
  return out;
}

const short = (sha) => (sha ? sha.slice(0, 12) : '（无）');

// ── 1. 逐提交读 package.json 的 version ──────────────────────────────────
const commits = git(['rev-list', '--reverse', REF]).split('\n').filter(Boolean);
if (!commits.length) {
  console.error(`❌ backfill-tags：ref「${REF}」没有任何提交`);
  process.exit(1);
}

// 提交元数据（一次 git log；%s 里万一有制表符，用 join 还原）
const metaOut = git(['log', '--reverse', '--date=short', '--format=%H%x09%ad%x09%s', REF]);
const meta = new Map();
for (const line of metaOut.split('\n')) {
  if (!line) continue;
  const [sha, date, ...subject] = line.split('\t');
  meta.set(sha, { date, subject: subject.join('\t') });
}

// 一次 cat-file --batch 取所有 `提交:package.json` 的内容（比逐个 git show 快两个数量级）
const batchInput = `${commits.map((sha) => `${sha}:package.json`).join('\n')}\n`;
const batchOut = gitBuffer(['cat-file', '--batch'], batchInput);
const sequence = []; // { sha, version|null, date, subject }
let offset = 0;
for (const sha of commits) {
  const newline = batchOut.indexOf(10, offset);
  if (newline < 0) throw new Error(`git cat-file 输出不完整（${sha}）`);
  const header = batchOut.subarray(offset, newline).toString('utf8');
  if (header.endsWith(' missing')) {
    sequence.push({ sha, version: null, ...meta.get(sha) });
    offset = newline + 1;
    continue;
  }
  const parts = header.split(' ');
  if (parts.length !== 3) throw new Error(`无法解析 blob 头：${header}（${sha}）`);
  const size = Number(parts[2]);
  const body = batchOut.subarray(newline + 1, newline + 1 + size).toString('utf8');
  offset = newline + 1 + size + 1;
  let version = null;
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed.version === 'string') version = parsed.version.trim();
  } catch {
    version = null;
  }
  sequence.push({ sha, version, ...meta.get(sha) });
}

// ── 2. 版本 → 首次出现的提交 ────────────────────────────────────────────
const first = new Map(); // version → { sha, date, subject, occurrences }
const versionOrder = [];
for (const record of sequence) {
  if (!record.version) continue;
  const entry = first.get(record.version);
  if (entry) {
    entry.occurrences += 1;
    continue;
  }
  first.set(record.version, {
    version: record.version,
    sha: record.sha,
    date: record.date,
    subject: record.subject,
    occurrences: 1,
  });
  versionOrder.push(record.version);
}

// 相邻提交的版本变化（用来找「回退 / 跳级 / 被跳过的版本」）
const transitions = [];
let previous = null;
for (const record of sequence) {
  if (!record.version) continue;
  if (previous && previous.version !== record.version) {
    transitions.push({ from: previous.version, to: record.version, sha: record.sha, date: record.date });
  }
  previous = record;
}

const skipped = new Map(); // version → 它被哪次跳级跳过
const regressions = new Map(); // version → 回退说明
for (const transition of transitions) {
  const direction = compareVersion(transition.to, transition.from);
  if (direction < 0) {
    regressions.set(transition.to, `回退：${transition.from} → ${transition.to}`);
    continue;
  }
  for (const missing of skippedBetween(transition.from, transition.to)) {
    if (!first.has(missing) && !skipped.has(missing)) {
      skipped.set(missing, `在 ${transition.from} → ${transition.to} 之间被跳过（${short(transition.sha)}）`);
    }
  }
}

// ── 3. 现有 tag（只读）──────────────────────────────────────────────────
const tagTargets = new Map(); // vX.Y.Z → 提交 sha
const tagObjects = new Map(); // vX.Y.Z → 类型（tag = annotated / commit = lightweight）
{
  const out = git(['for-each-ref', 'refs/tags', '--format=%(refname:short)%09%(objecttype)']);
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [name, type] = line.split('\t');
    try {
      tagTargets.set(name, git(['rev-list', '-n', '1', name]));
      tagObjects.set(name, type);
    } catch {
      tagTargets.set(name, '');
    }
  }
}

// ── 4. 组装行 ───────────────────────────────────────────────────────────
const rows = [];
for (const version of versionOrder) {
  const entry = first.get(version);
  const tagName = `v${version}`;
  const notes = [];
  if (skipped.has(version)) notes.push(skipped.get(version));
  if (regressions.has(version)) notes.push(regressions.get(version));
  if (entry.occurrences > 1) notes.push(`该版本在 ${entry.occurrences} 个提交里出现，取首次`);
  const parsed = parseVersion(version);
  if (!parsed) notes.push('非标准 x.y.z，不参与回退/跳级判断');
  else if (parsed.pre) notes.push(`预发布 ${parsed.pre}（正式发放不用这种版本）`);

  let tagState = '待打';
  if (tagTargets.has(tagName)) {
    const target = tagTargets.get(tagName);
    const targetMeta = meta.get(target);
    const targetSubject = targetMeta ? targetMeta.subject : '';
    const kind = tagObjects.get(tagName) === 'commit' ? '轻量 tag' : '注释 tag';
    tagState = `已存在（${kind}）`;
    if (!target || target === entry.sha) notes.push('指向首次出现的提交，一致');
    else notes.push(`指向 ${short(target)}「${targetSubject.slice(0, 40)}」，与首次出现 ${short(entry.sha)} 不同`);
  }
  rows.push({ version, tagName, ...entry, tagState, tagExists: tagTargets.has(tagName), notes });
}

// 范围过滤（--from / --to）
const inRange = (version) => {
  const parsed = parseVersion(version);
  if (!parsed) return true;
  const fromOk = !FROM || (parseVersion(FROM) ? compareVersion(parsed, FROM) >= 0 : true);
  const toOk = !TO || (parseVersion(TO) ? compareVersion(parsed, TO) <= 0 : true);
  return fromOk && toOk;
};
const visibleRows = rows.filter((row) => inRange(row.version));
const visibleSkipped = [...skipped.entries()].filter(([version]) => inRange(version));

// ── 5. 输出（dry-run 表格 / --json / --apply）───────────────────────────
const pending = visibleRows.filter((row) => !row.tagExists);
const existing = visibleRows.filter((row) => row.tagExists);

if (JSON_OUT) {
  console.log(JSON.stringify({
    ref: REF,
    scannedCommits: commits.length,
    from: FROM,
    to: TO,
    apply: APPLY,
    versions: visibleRows.map((row) => ({
      version: row.version,
      tag: row.tagName,
      sha: row.sha,
      date: row.date,
      subject: row.subject,
      occurrences: row.occurrences,
      tagExists: row.tagExists,
      notes: row.notes,
    })),
    withoutCommit: visibleSkipped.map(([version, reason]) => ({ version, reason })),
  }, null, 2));
  if (!APPLY) process.exit(0);
}

if (!JSON_OUT) {
  console.log(`仓库：${ROOT}`);
  console.log(`ref：${REF}（${commits.length} 个提交按时间顺序逐提交比对 package.json 的 version）`);
  if (FROM || TO) console.log(`范围：${FROM ?? '（最早）'} → ${TO ?? '（HEAD）'}`);
  console.log('');
  const pad = (text, width) => {
    const str = String(text ?? '');
    const display = [...str].reduce((sum, ch) => sum + (ch.codePointAt(0) > 0x2e80 ? 2 : 1), 0);
    return str + ' '.repeat(Math.max(0, width - display));
  };
  const header = ['版本', '提交', '日期', 'tag', '备注'].map((text, index) => pad(text, [10, 14, 12, 20, 0][index])).join(' ');
  console.log(header);
  console.log('-'.repeat(96));
  for (const row of visibleRows) {
    console.log([
      pad(`v${row.version}`, 10),
      pad(short(row.sha), 14),
      pad(row.date, 12),
      pad(row.tagState, 20),
      row.notes.join('；'),
    ].join(' '));
  }
  if (visibleSkipped.length) {
    console.log('');
    console.log('无对应提交（不猜，跳过）：');
    for (const [version, reason] of visibleSkipped) console.log(`  - v${version}：${reason}`);
  } else {
    console.log('');
    console.log('无对应提交：0 个（范围内每个版本都能在历史里找到首次出现的提交）');
  }
  console.log('');
  console.log(`合计：${visibleRows.length} 个版本｜待打 ${pending.length} 个｜已存在 ${existing.length} 个｜无对应提交 ${visibleSkipped.length} 个`);
  console.log('提醒：注释 tag 的 tagger 日期 = 补打时间（今天）；版本日期看上表「日期」（提交日期）。');
  console.log('边界：不 push、不加远端、不删 tag、不改工作区。');
}

if (!APPLY) {
  if (pending.length) {
    console.log('');
    console.log(`dry-run：没有改动任何 tag。确认以上「版本 → 提交」无误后加 --apply（将创建 ${pending.length} 个 annotated tag）。`);
  } else {
    console.log('');
    console.log('dry-run：没有需要补的 tag（范围内都已存在）。');
  }
  process.exit(0);
}

// ── 6. --apply：只打缺失的 annotated tag ────────────────────────────────
if (!pending.length) {
  console.log('没有需要补的 tag（范围内都已存在）；未做任何改动。');
  process.exit(0);
}

let created = 0;
const failures = [];
for (const row of pending) {
  const message = `GENZAI ${row.tagName} — ${row.subject}`;
  try {
    git(['tag', '-a', row.tagName, row.sha, '-m', message]);
    const target = git(['rev-list', '-n', '1', row.tagName]);
    if (target !== row.sha) throw new Error(`tag 指向 ${short(target)}，期望 ${short(row.sha)}`);
    created += 1;
    console.log(`✅ ${row.tagName} → ${short(row.sha)}（${row.date}）${row.subject.slice(0, 60)}`);
  } catch (error) {
    failures.push(`${row.tagName}：${error.message}`);
    console.error(`❌ ${row.tagName} 创建失败：${error.message}`);
  }
}

console.log('');
console.log(`结果：创建 ${created} 个 annotated tag｜跳过已存在 ${existing.length} 个｜无对应提交 ${visibleSkipped.length} 个｜失败 ${failures.length} 个`);
console.log('没有 push、没有加远端、没有删 tag、没有碰工作区（tag 只在 .git 里）。');
if (failures.length) {
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
