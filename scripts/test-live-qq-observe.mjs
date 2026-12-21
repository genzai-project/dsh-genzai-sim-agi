// 阶段 C1 live 观察：只读统计，不发 QQ、不打印消息正文/token。
//
// 用法：
//   node scripts/test-live-qq-observe.mjs --since=2026-11-11T12:40:00+08:00
//   node scripts/test-live-qq-observe.mjs --since=... --key=private:12345
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (name, fallback = '') => {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const sinceArg = arg('since', '');
const since = sinceArg ? Date.parse(sinceArg) : Date.now() - 10 * 60_000;
const keyFilter = arg('key', '');
const root = process.cwd();
const surfcore = path.join(os.homedir(), '.dsh', 'surfcore');

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function timeOf(item) {
  for (const value of [item?.time, item?.ts, item?.at]) {
    if (value == null) continue;
    if (typeof value === 'number') return value > 1e12 ? value : value * 1000;
    const t = Date.parse(String(value));
    if (Number.isFinite(t)) return t;
  }
  return 0;
}
function within(item) { return timeOf(item) >= since; }

const toolCalls = readJsonl(path.join(root, 'state', 'tool-calls.jsonl')).filter(within);
const toolCounts = new Map();
let toolErrors = 0;
for (const item of toolCalls) {
  const name = String(item.tool ?? item.name ?? '?');
  toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1);
  if (item.ok === false) toolErrors += 1;
}

const telemetry = readJsonl(path.join(root, 'state', 'context-telemetry-bridge.jsonl')).filter(within);
const wakes = telemetry.filter((x) => x.kind === 'wake');
const turns = telemetry.filter((x) => x.kind === 'turn_end');
const durations = turns.map((x) => Number(x.durationMs) || 0).filter((x) => x > 0);
const agentPresets = [...new Set(wakes.map((x) => String(x.agentPreset ?? '')).filter(Boolean))];

const gateEvents = readJsonl(path.join(surfcore, 'gate-events.jsonl')).filter(within);
const gateCounts = new Map();
for (const item of gateEvents) {
  const k = `${item.gate ?? '?'}/${item.event ?? '?'}:${item.action ?? '?'}`;
  gateCounts.set(k, (gateCounts.get(k) ?? 0) + 1);
}

const socialV2 = readJson(path.join(root, 'state', 'social-v2.json'), {});
const conversations = socialV2?.conversations ?? {};
const socialRows = [];
for (const [key, st] of Object.entries(conversations)) {
  if (keyFilter && key !== keyFilter) continue;
  socialRows.push({
    key,
    lastAiReplyAt: st?.lastAiReplyAt ? new Date(Number(st.lastAiReplyAt)).toISOString() : '',
    unread: Array.isArray(st?.unread) ? st.unread.length : 0,
    recent: Array.isArray(st?.recentMessages) ? st.recentMessages.length : 0,
    closure: st?.closure?.at ? new Date(Number(st.closure.at)).toISOString() : '',
    agentToken: Boolean(st?.agentToken),
  });
}

const tokenLines = readJsonl(path.join(root, 'state', 'token-usage.jsonl')).filter(within);
const lastToken = tokenLines[tokenLines.length - 1] ?? null;
const tokenSummary = lastToken ? {
  tokens: Number(lastToken.tokens ?? lastToken.totalTokens ?? lastToken.usage?.totalTokens ?? 0) || 0,
  cost: Number(lastToken.cost ?? lastToken.costCNY ?? lastToken.usage?.cost ?? 0) || 0,
  at: timeOf(lastToken) ? new Date(timeOf(lastToken)).toISOString() : '',
} : null;

let logLines = [];
try { logLines = fs.readFileSync(path.join(root, 'state', 'bridge.log'), 'utf8').split(/\r?\n/).filter(Boolean).slice(-400); } catch {}
const logCounts = { error: 0, snowluma: 0, queue: 0, wake: 0, send: 0, auth: 0 };
for (const line of logLines) {
  if (/❌|error|失败|异常/i.test(line)) logCounts.error += 1;
  if (/snowluma|SnowLuma/i.test(line)) logCounts.snowluma += 1;
  if (/队列|queue|积压|补投/i.test(line)) logCounts.queue += 1;
  if (/唤醒|wake/i.test(line)) logCounts.wake += 1;
  if (/\[send\]|发送/i.test(line)) logCounts.send += 1;
  if (/401|403|未授权|token/i.test(line)) logCounts.auth += 1;
}

const when = new Date(since);
console.log(`C1 live 观察（since ${when.toISOString()}${keyFilter ? `；key=${keyFilter}` : ''}）\n`);
console.log(`工具调用：${toolCalls.length} 次；错误 ${toolErrors} 次`);
for (const [name, count] of [...toolCounts.entries()].sort((a, b) => b[1] - a[1])) console.log(`  - ${name}: ${count}`);
console.log(`\n唤醒：${wakes.length} 次；回合结束：${turns.length} 次；平均回合耗时：${durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0} ms`);
console.log(`agentPreset：${agentPresets.join(', ') || '(无)'}`);
console.log(`\n闸门事件：${gateEvents.length} 条`);
for (const [name, count] of [...gateCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  - ${name}: ${count}`);
console.log(`\n会话状态（${socialRows.length} 个匹配）：`);
for (const row of socialRows.slice(0, 8)) console.log(`  - ${row.key}：lastAiReplyAt=${row.lastAiReplyAt || '-'} unread=${row.unread} recent=${row.recent} closure=${row.closure || '-'} agentToken=${row.agentToken}`);
console.log(`\nToken/花费（最近一条）：${tokenSummary ? `tokens=${tokenSummary.tokens} cost=${tokenSummary.cost} at=${tokenSummary.at}` : '(无记录)'}`);
console.log(`\nbridge.log 最近 400 行分类：error=${logCounts.error} snowluma=${logCounts.snowluma} queue=${logCounts.queue} wake=${logCounts.wake} send=${logCounts.send} auth=${logCounts.auth}`);
console.log('\n（只统计，不打印消息正文/token；把本摘要贴进 C1 case。）');
