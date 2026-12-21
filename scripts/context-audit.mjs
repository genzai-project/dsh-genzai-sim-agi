#!/usr/bin/env node
/**
 * @file scripts/context-audit.mjs
 * @role P34-R1 只读审计：四个子系统的真实工具面、上下文用量、静态注入字数、同轮重复句。
 * @usage
 *   node scripts/context-audit.mjs            # 人类可读
 *   node scripts/context-audit.mjs --json     # 机器可读
 *   node scripts/context-audit.mjs --names    # 附带可见/隐藏工具名
 * @note 只读：只读 ~/.dsh 下的会话文件与仓库源码，不写任何文件、不读密钥、不发网络请求。
 *       口径：
 *       - 可见工具 = 会话最后一次请求头里的工具，减去该 profile 守卫“应该隐藏”的名字
 *         （直接调用 genzai-tool-restrict / qq-tool-restrict 的 apply，用假 ctx 收集 deny）；
 *       - 这是“按设计应该看到什么”，不代表线上真的隐藏了（R2 修的就是线上没生效）；
 *       - 静态注入字数 = 布局里非 address 段的出厂正文合计，不含运行时动态变量。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { usageOfEvent } from '../src/token-ledger.js';
import { normalizeUsage, totalTokensOf } from '../src/model-prices.js';
import { resolveDshHome } from './lib/dsh-home.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSON_OUT = process.argv.includes('--json');
const WITH_NAMES = process.argv.includes('--names');

const KINDS = [
  { kind: 'main', label: '主循环', groupTest: (g) => g.includes('main-agents--'), profileOf: () => 'main' },
  { kind: 'qq', label: 'QQ', groupTest: (g) => g.includes('qq-agents--'), profileOf: () => 'qq' },
  { kind: 'bili', label: 'B站', groupTest: (g) => g.includes('bili-agents--'), profileOf: () => 'bili' },
  { kind: 'work', label: '工作', groupTest: (g) => g.endsWith('-_work--') || g.includes('-state-_work--'), profileOf: (preset) => presetProfile(preset) },
];

function presetProfile(preset) {
  const p = String(preset ?? '').trim();
  if (p.startsWith('genzai-work-safe')) return 'work-safe';
  if (p.startsWith('genzai-work-danger')) return 'work-danger';
  if (p.startsWith('genzai-work')) return 'work';
  if (p.startsWith('genzai-main')) return 'main';
  if (p.startsWith('genzai-bili')) return 'bili';
  if (p.startsWith('qq-chat')) return 'qq';
  return 'main';
}

// ── zstd 多帧解码（DSH 会话文件按帧追加）────────────────────────────────
const MAGIC = 0xfd2fb528;
function frameEnd(buf, start) {
  let p = start;
  if (buf.readUInt32LE(p) !== MAGIC) return -1;
  p += 4;
  const fhd = buf[p++];
  const fcsFlag = (fhd >> 6) & 3;
  const single = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const dict = fhd & 3;
  if (!single) p += 1;
  if (dict === 1) p += 1;
  else if (dict === 2) p += 2;
  else if (dict === 3) p += 4;
  if (fcsFlag === 0) { if (single) p += 1; }
  else if (fcsFlag === 1) p += 2;
  else if (fcsFlag === 2) p += 4;
  else if (fcsFlag === 3) p += 8;
  for (;;) {
    if (p + 3 > buf.length) return -1;
    const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
    p += 3;
    const last = h & 1;
    const type = (h >> 1) & 3;
    const size = h >>> 3;
    if (type === 0 || type === 1 || type === 2) p += size;
    else return -1;
    if (p > buf.length) return -1;
    if (last) break;
  }
  if (checksum) p += 4;
  return p;
}

function decodeSession(file) {
  const raw = fs.readFileSync(file);
  const parts = [];
  let off = 0;
  while (off < raw.length) {
    if (raw.readUInt32LE(off) !== MAGIC) { off += 1; continue; }
    const end = frameEnd(raw, off);
    if (end < 0 || end > raw.length) break;
    try { parts.push(zlib.zstdDecompressSync(raw.subarray(off, end)).toString('utf8')); } catch {}
    off = end;
  }
  return parts.join('').split(/\r?\n/).filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

function latestSessions(kindSpec) {
  // 数据根认 DSH_HOME（P50 搬根后 ~/.dsh 不再是数据根；写死会读到一个空目录）。
  const root = path.join(resolveDshHome(), 'sessions');
  if (!fs.existsSync(root)) return [];
  const hits = [];
  for (const group of fs.readdirSync(root, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    if (!kindSpec.groupTest(group.name.toLowerCase())) continue;
    const dir = path.join(root, group.name);
    for (const session of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const file = path.join(dir, session.name, 'session.v4.jsonl.zstd');
      try {
        const stat = fs.statSync(file);
        hits.push({ file, mtime: stat.mtimeMs });
      } catch {}
    }
  }
  hits.sort((a, b) => b.mtime - a.mtime);
  return hits;
}

// ── 守卫“应该隐藏”的名字：直接跑真实 apply，用假 ctx 收集 deny ────────────
const guardMods = new Map();
async function hiddenFor(profile) {
  const cacheKey = profile;
  if (guardMods.has(cacheKey)) return guardMods.get(cacheKey);
  const denied = new Set();
  const fakeCtx = {
    tools: {
      restrict: (arg) => {
        const deny = Array.isArray(arg?.deny) ? arg.deny : (arg?.deny ? [arg.deny] : []);
        for (const name of deny) denied.add(String(name));
      },
      guard: () => {},
    },
    on: () => {},
  };
  const qqFile = pathToFileURL(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'qq-tool-restrict.mjs')).href;
  const genzaiFile = pathToFileURL(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'genzai-tool-restrict.mjs')).href;
  if (profile === 'qq') {
    const mod = await import(qqFile);
    mod.apply(fakeCtx);
  } else {
    const mod = await import(genzaiFile);
    mod.apply(fakeCtx, { profile });
  }
  guardMods.set(cacheKey, denied);
  return denied;
}

// ── 工具 schema 统计 ────────────────────────────────────────────────────
function toolStats(tools) {
  let chars = 0;
  let descChars = 0;
  const rows = [];
  for (const tool of tools) {
    const json = JSON.stringify(tool);
    chars += json.length;
    const desc = String(tool?.description ?? '');
    descChars += desc.length;
    rows.push({ name: String(tool?.name ?? ''), chars: json.length, descChars: desc.length });
  }
  rows.sort((a, b) => b.chars - a.chars);
  return { count: tools.length, chars, descChars, rows };
}

// ── 提示词注册表：静态正文 + 同轮重复句 ────────────────────────────────
async function promptAudit() {
  const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'prompt-modules.js')).href);
  const { PROMPT_SEGMENTS, DEFAULT_LAYOUTS } = mod;
  const byId = new Map(PROMPT_SEGMENTS.map((seg) => [seg.id, seg]));
  const out = {};
  for (const [platform, layout] of Object.entries(DEFAULT_LAYOUTS)) {
    const ids = Array.isArray(layout) ? layout : (layout.ids ?? []);
    let staticChars = 0;
    const segs = [];
    for (const id of ids) {
      const seg = byId.get(id);
      if (!seg) continue;
      const body = String(seg.factoryBody ?? '');
      const address = seg.inject === 'address';
      if (!address) staticChars += body.length;
      segs.push({
        id, title: seg.title ?? '', address,
        chars: body.length,
        variants: Array.isArray(seg.variants) ? seg.variants : [],
        events: Array.isArray(seg.events) ? seg.events : [],
        body,
      });
    }
    // 同轮重复：两段都能在同一 variant 注入（空 variants = 全部），且不是 address 段、
    // 不是互斥的 event 段，才有 token 成本。跨板块/互斥事件里的重复只算维护债。
    const pairs = [];
    for (let i = 0; i < segs.length; i += 1) {
      for (let j = i + 1; j < segs.length; j += 1) {
        const a = segs[i];
        const b = segs[j];
        if (!a.body || !b.body) continue;
        if (a.address || b.address) continue;
        const shared = a.variants.length === 0 || b.variants.length === 0
          ? true
          : a.variants.some((v) => b.variants.includes(v));
        if (!shared) continue;
        // event 互斥：两段都只由具体事件触发、且事件名不相交 → 不会同轮出现。
        const ae = a.events.filter((e) => e !== '*');
        const be = b.events.filter((e) => e !== '*');
        const anyWildcard = a.events.includes('*') || b.events.includes('*');
        if (!anyWildcard && ae.length && be.length && !ae.some((e) => be.includes(e))) continue;
        const lcs = longestCommon(a.body, b.body);
        if (lcs.len < 18) continue;
        pairs.push({ a: a.id, b: b.id, len: lcs.len, text: lcs.text.replace(/\s+/g, ' ').slice(0, 60) });
      }
    }
    pairs.sort((x, y) => y.len - x.len);
    // 按 variant 统计“这一轮会注入的静态正文”，作为每轮预算的验收口径。
    const variantChars = {};
    for (const seg of segs) {
      if (seg.address || !seg.chars) continue;
      const variants = seg.variants.length ? seg.variants : ['*'];
      for (const variant of variants) variantChars[variant] = (variantChars[variant] ?? 0) + seg.chars;
    }
    out[platform] = { segments: ids.length, staticChars, variantChars, pairs: pairs.slice(0, 20) };
  }
  return out;
}

function longestCommon(a, b) {
  let best = 0;
  let at = 0;
  let bt = 0;
  const index = new Map();
  for (let i = 0; i < a.length; i += 1) {
    const ch = a[i];
    if (!index.has(ch)) index.set(ch, []);
    index.get(ch).push(i);
  }
  for (let j = 0; j < b.length; j += 1) {
    for (const i of index.get(b[j]) ?? []) {
      let len = 0;
      while (a[i + len] && b[j + len] && a[i + len] === b[j + len]) len += 1;
      if (len > best) { best = len; at = i; bt = j; }
    }
  }
  return { len: best, text: a.slice(at, at + best) };
}

// ── 主流程 ─────────────────────────────────────────────────────────────
const report = { generatedAt: new Date().toISOString(), systems: [], prompts: await promptAudit() };

for (const spec of KINDS) {
  const candidates = latestSessions(spec);
  if (!candidates.length) {
    report.systems.push({ kind: spec.kind, label: spec.label, status: 'no-session' });
    continue;
  }
  // 找“最新的、且已经有请求头”的会话：没有请求头的新会话说明还没跑过一轮。
  let picked = null;
  let skippedNoHeader = 0;
  for (const candidate of candidates) {
    let events;
    try { events = decodeSession(candidate.file); } catch { skippedNoHeader += 1; continue; }
    const headers = events.filter((e) => e?.type === 'request/header' && Array.isArray(e?.data?.header?.tools));
    if (!headers.length) { skippedNoHeader += 1; continue; }
    picked = { candidate, events, headers };
    break;
  }
  if (!picked) {
    report.systems.push({
      kind: spec.kind, label: spec.label, status: 'no-header',
      file: candidates[0].file, note: `最近 ${skippedNoHeader} 个会话都还没有请求头；先让子系统跑一次`,
    });
    continue;
  }
  const { candidate, events, headers } = picked;
  const sessionEvent = events.find((e) => e?.type === 'session');
  const preset = String(sessionEvent?.agentPreset ?? '');
  const tools = headers[headers.length - 1].data.header.tools;
  const contextEvent = events.filter((e) => e?.type === 'request/context').pop();
  const contextWindow = Number(contextEvent?.data?.contextWindow ?? 0) || 0;
  const model = String(contextEvent?.data?.model ?? '');
  // 最近一次带 usage 的事件：input = cacheMiss+cacheHit+cacheWrite ≈ 上下文大小；output 是生成的。
  let inputTokens = 0;
  let lastTotalTokens = 0;
  let usageAt = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.type !== 'assistant/message' && e?.type !== 'assistant/attempt') continue;
    const usage = usageOfEvent(e);
    if (!usage) continue;
    const buckets = normalizeUsage(usage);
    inputTokens = (buckets.cacheMiss ?? 0) + (buckets.cacheHit ?? 0) + (buckets.cacheWrite ?? 0);
    lastTotalTokens = totalTokensOf(buckets);
    usageAt = Number(e.time) || 0;
    break;
  }
  const profile = spec.profileOf(preset);
  const denied = await hiddenFor(profile);
  const visible = tools.filter((tool) => !denied.has(String(tool?.name ?? '')));
  const hidden = tools.filter((tool) => denied.has(String(tool?.name ?? '')));
  const stats = toolStats(visible);
  report.systems.push({
    kind: spec.kind,
    label: spec.label,
    status: 'ok',
    file: candidate.file,
    fileMtime: candidate.mtime,
    skippedNoHeader,
    preset,
    profile,
    model,
    contextWindow,
    promptTokens: inputTokens,
    lastTotalTokens,
    usageAt,
    providersCount: headers.length,
    visibleCount: visible.length,
    hiddenCount: hidden.length,
    schemaChars: stats.chars,
    toolDescChars: stats.descChars,
    visibleNames: WITH_NAMES ? visible.map((t) => t.name) : undefined,
    hiddenNames: WITH_NAMES ? hidden.map((t) => t.name) : undefined,
    largest: stats.rows.slice(0, 5).map((r) => `${r.name}:${r.chars}`),
  });
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`\ncontext-audit  ${report.generatedAt}\n`);
  for (const s of report.systems) {
    if (s.status !== 'ok') {
      console.log(`${s.label}: ${s.status}${s.note ? ` — ${s.note}` : ''}${s.file ? `（${s.file}）` : ''}`);
      continue;
    }
    const pct = s.contextWindow ? `${((s.promptTokens / s.contextWindow) * 100).toFixed(1)}%` : '—';
    console.log(`[${s.label}] profile=${s.profile} preset=${s.preset || '—'}`);
    console.log(`  可见工具 ${s.visibleCount}（隐藏 ${s.hiddenCount}）；schema ${s.schemaChars} 字符；工具描述 ${s.toolDescChars} 字符`);
    console.log(`  最近输入 token ${s.promptTokens}${s.contextWindow ? ` / 窗口 ${s.contextWindow}（${pct}）` : ''}；当次总 token ${s.lastTotalTokens}；请求头 ${s.providersCount} 个`);
    if (s.skippedNoHeader) console.log(`  跳过 ${s.skippedNoHeader} 个还没有请求头的新会话`);
    if (s.largest?.length) console.log(`  最大工具：${s.largest.join('，')}`);
    if (WITH_NAMES && s.visibleNames) console.log(`  可见：${s.visibleNames.join(', ')}`);
    if (WITH_NAMES && s.hiddenNames?.length) console.log(`  应藏：${s.hiddenNames.join(', ')}`);
  }
  console.log('\n[提示词静态正文 / 同轮重复句]');
  for (const [platform, info] of Object.entries(report.prompts)) {
    console.log(`  ${platform}: 段 ${info.segments}，静态正文 ${info.staticChars} 字，同轮重复 ${info.pairs.length} 对`);
    const variants = Object.entries(info.variantChars ?? {}).sort((a, b) => b[1] - a[1]);
    if (variants.length) console.log(`    按轮次：${variants.map(([v, n]) => `${v}=${n}`).join('，')}`);
    for (const pair of info.pairs.slice(0, 6)) {
      console.log(`    ${String(pair.len).padStart(3)}  ${pair.a} ↔ ${pair.b}  | ${pair.text}`);
    }
  }
}
