#!/usr/bin/env node
/**
 * P59-R20：记忆页文案 + 全站「像错数据」静态门禁（防回退）。
 *
 * 扫 `plugins/dsh-genzai-sim-agi/src-ui/*.js` 与 `mobile/*.js`（先去掉注释，避免把说明文字
 * 当文案），只抓 R1 §4.2 那类「假 0 / 假 — / 不落盘 / 未配置冒充统计」；命中必须在
 * ALLOWLIST 里登记理由，否则失败。另钉住 R20 的修法：瞬时卡用 console-log 真实数字、
 * 16k/07b/16i 在接口没回时显示「—」、手机首连不再先闪「离线」。
 *
 * 运行：node scripts/test-memory-copy-audit.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let passed = 0;
const exceptions = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const contains = (text, marker, label) => ok(String(text).includes(marker), label, `缺少 ${String(marker).slice(0, 90)}`);
const notContains = (text, marker, label) => ok(!String(text).includes(marker), label, `不应出现 ${String(marker).slice(0, 90)}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 去掉 // 与 /* *\/ 注释，但保留字符串/模板里的内容（够用：JS 单双引号 + 反引号 + 转义）。 */
function stripComments(source) {
  const out = [];
  let i = 0;
  let quote = '';
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out.push(ch);
      if (ch === '\\') { out.push(next ?? ''); i += 2; continue; }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out.push(ch); i += 1; continue; }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

/** 可疑规则：命中且不在 allowlist 里就报错。 */
const RULES = [
  { id: 'not-saved', re: /不落盘/g, why: '「不落盘」冒充瞬时统计' },
  { id: 'not-injected', re: /不注入/g, why: '「不注入」类文案（须有真实解释或功能语义）' },
  { id: 'bad-transient-rows', re: /\["占用",\s*"不落盘"\]|\["正文",\s*"—"\]/g, why: '瞬时卡写死假值' },
  { id: 'used-zero-times', re: /已用\s*0\s*次/g, why: '接口没回时把未知显示成 0 次' },
  { id: 'zero-records', re: /["'`]0\s*条["'`]/g, why: '未知记录数显示成 0 条' },
  { id: 'zero-sessions', re: /端口\s*—\s*·\s*会话\s*0/g, why: '进程行把未知会话显示成 0' },
  { id: 'zero-cache', re: /0\s*个\s*\/\s*0\s*B/g, why: '缓存未知显示成 0 个 / 0 B' },
  { id: 'zero-body', re: /正文\s*(?:为零|0\s*tok)/g, why: '正文为 0 的假数据' },
];
const ALLOWLIST = [
  {
    rule: 'not-injected',
    file: 'src-ui/11b-memory-v2.js',
    match: '0（只回放，不注入）',
    reason: 'R20 的真实口径：瞬时只回放、0 进提示词；数字来自 console-log。',
  },
  {
    rule: 'not-injected',
    file: 'src-ui/08c-prompt-inject.js',
    match: '本场景不注入 / 本模式不注入 / 不注入',
    reason: '提示词段是否进正文的功能标签，不是统计假值。',
  },
  {
    rule: 'not-injected',
    file: 'src-ui/13-characters.js',
    match: '不注入',
    reason: 'secret 字段永不注入提示词的徽章，设计语义。',
  },
  {
    rule: 'not-injected',
    file: 'src-ui/05-schema.js',
    match: '不注入正文',
    reason: '记忆注入上限的字段说明：清单只给线索、不注入正文，是设计口径。',
  },
  {
    rule: 'not-injected',
    file: 'src-ui/13b-skills.js',
    match: '不注入正文',
    reason: '技巧提示词只给工具入口、不注入正文，是设计口径。',
  },
];
const isAllowed = (rule, file) => ALLOWLIST.some((item) => (
  item.rule === rule && item.file === file
));

function scanDir(relDir) {
  const dir = path.join(PLUGIN, relDir);
  const names = fs.readdirSync(dir).filter((name) => name.endsWith('.js')).sort();
  const files = names.map((name) => ({
    file: `${relDir}/${name}`,
    source: fs.readFileSync(path.join(dir, name), 'utf8'),
  }));
  return files;
}

const uiFiles = scanDir('src-ui');
const mobileFiles = scanDir('mobile');
const scanTargets = [...uiFiles, ...mobileFiles];
ok(uiFiles.length >= 25, `src-ui 扫描文件数异常：${uiFiles.length}`);
ok(mobileFiles.length >= 8, `mobile 扫描文件数异常：${mobileFiles.length}`);

let hits = 0;
for (const target of scanTargets) {
  const code = stripComments(target.source);
  for (const rule of RULES) {
    const matches = [...String(code).matchAll(rule.re)].map((m) => m[0]);
    for (const match of new Set(matches)) {
      if (isAllowed(rule.id, target.file)) {
        exceptions.push(`${rule.id} ${target.file} 「${match}」`);
        passed += 1;
        continue;
      }
      hits += 1;
      console.error(`❌ ${rule.id} ${target.file} 「${match}」：${rule.why}`);
    }
  }
}
ok(hits === 0, `可疑文案 ${hits} 处未登记理由（见上）`);
ok(exceptions.length === ALLOWLIST.length, `允许清单应全部命中（${exceptions.length}/${ALLOWLIST.length}）`, exceptions.join('；'));

// ── R20 的修法钉住 ─────────────────────────────────────────────────────────
const memoryUi = read('plugins/dsh-genzai-sim-agi/src-ui/11b-memory-v2.js');
const memoryHost = read('plugins/dsh-genzai-sim-agi/lib/memory-v2.js');
const same = read('plugins/dsh-genzai-sim-agi/src-ui/16k-same-account.js');
const processes = read('plugins/dsh-genzai-sim-agi/src-ui/07b-processes.js');
const video = read('plugins/dsh-genzai-sim-agi/src-ui/16z-capabilities.js') + '\n' + read('plugins/dsh-genzai-sim-agi/src-ui/16z-capability-video.js');
const mobileIndex = read('plugins/dsh-genzai-sim-agi/mobile/index.html');

// 1) 记忆页：瞬时卡改真实数字，不再写死三行。
contains(memoryUi, 'injectView?.console', '瞬时卡从 inject-view 的 console 统计取数');
contains(memoryUi, 'consoleEvents', '瞬时卡用 console-log 的事件条数');
contains(memoryUi, 'console-log', '瞬时卡 hint 说明数字来自 console-log');
contains(memoryUi, '只回放，不注入', '进上下文写「0（只回放，不注入）」');
contains(memoryUi, '不单独落盘、不进提示词', 'hint 说明瞬时没有独立存储、不进提示词');
contains(memoryUi, 'consoleDigest ? `${consoleBytesText}（控制台记录）` : "—（读不到 console-log）"', '占用给真实大小或「—（读不到）」');
notContains(memoryUi, '["占用", "不落盘"]', '不再写死「占用 不落盘」');
notContains(memoryUi, '["正文", "—"]', '不再写死「正文 —」');
notContains(memoryUi, '["进上下文", "不注入"]', '不再写死「进上下文 不注入」');
// P64-R5：终端回放组件（MemoryTerminal）已删，瞬时统一走控制台；不再保留「回放缓冲」这类与统计卡混淆的注释。
notContains(memoryUi, 'function MemoryTerminal', '死组件 MemoryTerminal 已删（瞬时用控制台对话）');

// 2) 服务端：memory-v2 的 stats / inject-view 带 console-log 真实统计。
contains(memoryHost, 'function consoleLogDigest', '服务端有 console-log 只读统计函数');
contains(memoryHost, "from './console-chat-store.js'", '统计复用 console-chat-store');
contains(memoryHost, 'consoleLog: consoleLogDigest(target.paths.dir)', 'snapshot.stats 带 consoleLog');
contains(memoryHost, 'console: consoleLogDigest(target.paths.dir)', 'inject-view 带 console');
contains(memoryHost, 'bodyTokens: chars === 0 ? 0 : Math.ceil(chars / 2)', '正文 token 口径与页面一致（字数÷2）');
contains(memoryHost, 'if (!fs.existsSync(file)) return null', '取不到 console-log 给 null（页面显示「—」）');
notContains(memoryHost, '瞬时记忆仅做视觉回放，不落盘', '服务端瞬时 note 不再写「不落盘」');

// 3) 同类保护（P77-S5 重做后同口径）：接口没回/读失败时统计给 null（页面显示「—」），不冒充 0。
contains(same, 'const loaded = data != null && !err && Array.isArray(data.items)', 'QQ 同类保护数据可用性标记');
contains(same, 'const loaded = data != null && !err && fg != null', 'B站 同类保护数据可用性标记');
contains(same, 'const todayCount = loaded && data.today != null && Number.isFinite(Number(data.today)) ? Number(data.today) : null', 'QQ 今日触发未知给 null（页面「—」）');
contains(same, 'const recordCount = loaded ? items.length : null', 'QQ 记录条数未知给 null（页面「—」）');
contains(same, 'const todayCount = loaded ? (todayKey ? records.filter', 'B站 今日触发未知给 null（页面「—」）');
contains(same, 'const recordCount = loaded ? (Number(fg?.checkCount) || records.length) : null', 'B站 记录条数未知给 null（页面「—」）');

// 4) 进程行：未知会话/队列不再显示 0。
contains(processes, 'Number.isFinite(Number(row.sessions)) ? Number(row.sessions) : "—"', '进程行未知会话给「—」');
contains(processes, 'Number.isFinite(Number(row.queues?.depth)) ? Number(row.queues.depth) : "—"', '进程行未知队列给「—」');

// 5) 视频页：缓存/云端用量没回时给「—」并说明。
contains(video, 'const cloudUsageKnown = data.cloudUsage != null', '云端用量可用性标记');
contains(video, 'const cacheKnown = info.cache != null', '缓存统计可用性标记');
contains(video, '云端用量：—（接口没回）', '云端用量未知给「—」+ 说明');
contains(video, '本地缓存 ${cache.totalFiles ?? 0} 个', '缓存未知时仍只显示本地缓存数量、不冒充真实统计');
contains(video, '本地缓存统计暂时读不到；不影响已有片库与问答。', '服务卡缓存未知给人话说明（P76-S8 去技术措辞）');

// 6) 手机：首连前不先闪「离线」。
// P65-R7：私聊顶栏改成「名字 + 状态小字」（#chat-presence 从 .dot 换成 .topbar-status，文案「连接中」）；
// 本轮只把这句断言换成新标记，钉住的性质不变：首连初始文案是「连接中」而不是「离线」。
const presenceMatch = /<span id="chat-presence"[^>]*>([^<]*)<\/span>/.exec(mobileIndex);
ok(presenceMatch && String(presenceMatch[1]).includes('连接中'), '手机首连初始文案是「连接中」', presenceMatch ? presenceMatch[1] : '没找到 #chat-presence');
ok(presenceMatch && !String(presenceMatch[1]).includes('离线'), '手机首连不再先显示「离线」', presenceMatch ? presenceMatch[1] : '没找到 #chat-presence');

// 7) 允许清单每条都有理由（空理由不算）。
for (const item of ALLOWLIST) {
  ok(String(item.reason || '').trim().length >= 8, `允许清单理由过短：${item.file}`);
}

console.log(`✓ test-memory-copy-audit（${passed} 项断言；允许例外 ${exceptions.length} 条）`);
for (const line of exceptions) console.log(`  · 例外：${line}`);
