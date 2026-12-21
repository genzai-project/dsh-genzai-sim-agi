#!/usr/bin/env node
/**
 * test-inner-history.mjs —— P58-R4：内心每日快照（只给页面看）+ 历史接口。
 *
 * 钉住：
 *   · 同日去重覆盖（一天一行）、保留最近 90 天、坏行跳过、空文件不炸；
 *   · 每次成功写 inner-state.json 才落快照（不是读一次就落）；
 *   · GET /inner-state?action=history&days=N&id=… 的形状：{ok, days, points, labels}；
 *   · days 参数边界：1 / 7 / 30（以及坏值回 7、过大回 90）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  historyEntry, normalizeHistoryDays, parseHistoryLines, mergeHistoryEntries,
  serializeHistoryEntries, historyWindow, historyLabels, localDateOf,
  INNER_HISTORY_FILE, HISTORY_KEEP_DAYS, HISTORY_DEFAULT_DAYS,
} from '../../../src/inner-history.js';
import { emptyInnerState, normalizeInnerState, setEmotion, addPlan } from '../../../src/inner-state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const T0 = Date.parse('2026-12-08T02:00:00Z');
const DAY = 86400000;
const clone = (value) => JSON.parse(JSON.stringify(value));
const dayOf = (offset) => localDateOf(T0 + offset * DAY);

// ── 1. 纯逻辑：一天一行 ────────────────────────────────────────────────────
{
  let state = normalizeInnerState(emptyInnerState(T0), T0);
  state = setEmotion(state, 'happiness', { value: 700 }, T0);
  const entry = historyEntry(state, { now: T0 });
  ok(entry.date === localDateOf(T0), '快照用本地日期', entry.date);
  ok(entry.at === new Date(T0).toISOString(), '快照带 ISO 时间');
  ok(entry.emotions.happiness === 700, '快照记情绪值');
  ok(entry.emotions.anger === 300, '快照记全部基础情绪');
  ok(Object.keys(entry.feelings).length >= 8, '快照记全部基础情感');
  ok(typeof entry.feelings.justice === 'number', '情感是数值');

  // 同日覆盖：不追加第二行，值以最新一次为准。
  const next = setEmotion(clone(state), 'happiness', { value: 120 }, T0 + 3600000);
  const merged = mergeHistoryEntries([entry], historyEntry(next, { now: T0 + 3600000 }), { keepDays: HISTORY_KEEP_DAYS });
  ok(merged.length === 1, '同一天只留一行', String(merged.length));
  ok(merged[0].emotions.happiness === 120, '同日覆盖用新值');

  // 90 天裁剪：造 100 天历史，再写今天一条 → 只留最近 90 天。
  const many = [];
  for (let i = 99; i >= 0; i -= 1) {
    many.push({ at: new Date(T0 - (i + 1) * DAY).toISOString(), date: dayOf(-(i + 1)), emotions: { happiness: 300 }, feelings: {} });
  }
  const trimmed = mergeHistoryEntries(many, historyEntry(state, { now: T0 }), { keepDays: HISTORY_KEEP_DAYS });
  ok(trimmed.length === HISTORY_KEEP_DAYS, `只保留最近 ${HISTORY_KEEP_DAYS} 天`, String(trimmed.length));
  ok(trimmed[trimmed.length - 1].date === dayOf(0), '最新一天在末尾');
  ok(trimmed[0].date === dayOf(-(HISTORY_KEEP_DAYS - 1)), '最早一天是 89 天前', trimmed[0].date);
  ok(trimmed.every((row, i) => i === 0 || row.date > trimmed[i - 1].date), '按日期升序');

  // 坏行跳过：半个 JSON / 缺日期 / 日期不合法 / emotions 不是对象 / 空行。
  const bad = [
    '{"date":"2026-12-01","emotions":{"happiness":300}}',
    '{"date":',
    '',
    '{"date":"2026-13-40","emotions":{"happiness":300}}',
    '{"date":"2026-12-02","emotions":"oops"}',
    '{"date":"2026-12-03","emotions":{"happiness":"NaN"}}',
    'null',
    '[]',
  ].join('\n');
  const parsedBad = parseHistoryLines(bad);
  ok(parsedBad.length === 1, '坏行全部跳过、只留合法行', String(parsedBad.length));
  ok(parsedBad[0].date === '2026-12-01', '合法行保留');
  ok(parseHistoryLines('').length === 0, '空文件 → 空数组');
  ok(parseHistoryLines('   \n  \n').length === 0, '只有空白的文件 → 空数组');
  ok(parseHistoryLines(null).length === 0, 'null 文本 → 空数组');

  // 序列化：一行一天 + 结尾换行；再解析回来等价。
  const text = serializeHistoryEntries(merged);
  ok(text.endsWith('\n') && text.trim().split('\n').length === 1, 'jsonl 一行一天');
  ok(parseHistoryLines(text)[0].emotions.happiness === 120, '序列化可往返');
  ok(serializeHistoryEntries([]) === '', '空数组序列化成空串');

  // 窗口：以今天为终点，最近 7 天（含今天）；更早和未来都丢掉。
  const windowEntries = [];
  for (let i = -9; i <= 2; i += 1) {
    windowEntries.push({ at: new Date(T0 + i * DAY).toISOString(), date: dayOf(i), emotions: { happiness: 300 + i }, feelings: { justice: 0 } });
  }
  const week = historyWindow(windowEntries, { days: 7, now: T0 });
  ok(week.length === 7, '7 天窗口正好 7 个点', String(week.length));
  ok(week[0].date === dayOf(-6) && week[6].date === dayOf(0), '窗口是最近 7 天（含今天）', `${week[0].date} → ${week[6].date}`);
  ok(week.every((point) => point.emotions && point.feelings), '每个点都带 emotions/feelings');
  ok(historyWindow(windowEntries, { days: 1, now: T0 }).length === 1, 'days=1 只有今天');
  ok(historyWindow(windowEntries, { days: 30, now: T0 }).length === 10, 'days=30 覆盖窗口内全部日期、丢掉未来日期', String(historyWindow(windowEntries, { days: 30, now: T0 }).length));
  ok(historyWindow([], { days: 7, now: T0 }).length === 0, '没有数据 → 空数组');

  // days 边界：空/坏值回 7；0/负回 7；过大回 90。
  ok(normalizeHistoryDays('') === HISTORY_DEFAULT_DAYS, '空 days → 7');
  ok(normalizeHistoryDays(undefined) === 7, 'undefined days → 7');
  ok(normalizeHistoryDays('abc') === 7, '坏 days → 7');
  ok(normalizeHistoryDays(0) === 7, 'days=0 → 7');
  ok(normalizeHistoryDays(-3) === 7, '负数 days → 7');
  ok(normalizeHistoryDays(1) === 1 && normalizeHistoryDays(7) === 7 && normalizeHistoryDays(30) === 30, '1/7/30 原样');
  ok(normalizeHistoryDays(999) === HISTORY_KEEP_DAYS, '过大 days 收到 90');
  ok(normalizeHistoryDays(2.6) === 3, '非整数四舍五入');

  // 维度标签：基础维度给中文名，历史里的自定义 id 原样补上。
  const labels = historyLabels([{ date: dayOf(0), emotions: { happiness: 1, 'emo-x': 2 }, feelings: { justice: 0, 'feel-y': 3 } }]);
  ok(labels.emotions.length === 5 && labels.emotions[4].id === 'emo-x', '自定义情绪补进标签', JSON.stringify(labels.emotions.map((item) => item.id)));
  ok(labels.feelings.length === 9 && labels.feelings[8].id === 'feel-y', '自定义情感补进标签', JSON.stringify(labels.feelings.map((item) => item.id)));
  ok(labels.emotions[0].id === 'happiness' && labels.emotions[0].label === '快乐', '基础情绪用中文名');
}

// ── 2. API 形状（走真实插件路由）─────────────────────────────────────────
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-inner-history-'));
const tempDsh = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-inner-history-dsh-'));
fs.mkdirSync(path.join(tempRoot, 'src'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'roles'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'src', 'bridge.js'), '// fixture\n');
fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify({
  ownerQQ: '10001',
  allow: { private: ['10001'], groups: [] },
}, null, 2));
process.env.SURFCORE_ROOT = tempRoot;
process.env.DSH_HOME = tempDsh;
process.env.USERPROFILE = tempDsh;
process.env.SURFCORE_SKIP_AUTOSTART = '1';
process.env.SURFCORE_DISABLE_MEMORY_TIMER = '1';
process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION = '1';
process.env.SURFCORE_DISABLE_PLATFORM_RESTART = '1';

const { apply } = await import('../lib/index.js');
const store = await import('../../../src/character-persona.js');
const routes = [];
const ctx = {
  webServer: { register(route) { routes.push(route); return () => {}; } },
  get(name) { return name === 'connection' ? { requestRejection: () => false } : null; },
  effect(fn) { fn(); return () => {}; },
  sessionController: { inspect: async () => ({ events: [] }), create: async () => ({}), prompt: async () => ({ accepted: true }), cancel: async () => ({ accepted: true }) },
  settings: null,
};
apply(ctx);
function fakeRes() { return { statusCode: 200, headers: {}, body: '', writeHead(code, headers) { this.statusCode = code; this.headers = headers ?? {}; }, end(body = '') { this.body += body; } }; }
function fakeReq(method, url, body) { const req = new EventEmitter(); req.method = method; req.url = url; req.headers = { host: '127.0.0.1:58750', ...(body ? { 'content-type': 'application/json' } : {}) }; if (body) process.nextTick(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); }); return req; }
async function invoke(method, p, body) { const route = routes.find((r) => r.path === '/dsh-genzai-sim-agi/api'); const res = fakeRes(); await route.handler(fakeReq(method, `/dsh-genzai-sim-agi/api${p}`, body), res); return { status: res.statusCode, data: JSON.parse(res.body || '{}') }; }

try {
  const created = await invoke('POST', '/characters', { action: 'create', name: '趋势测试', load: true });
  const id = created.data.created?.character?.id;
  ok(Boolean(id), '建临时角色');
  const dir = store.characterPaths(id).dir;
  const file = path.join(dir, INNER_HISTORY_FILE);

  // 2.1 没有历史文件：空数组，不报错，不建空文件。
  const empty = await invoke('GET', `/inner-state?action=history&days=7&id=${id}`);
  ok(empty.status === 200, '没有历史文件也返回 200', JSON.stringify(empty.data));
  ok(empty.data.ok === true && empty.data.days === 7, '返回 ok/days');
  ok(Array.isArray(empty.data.points) && empty.data.points.length === 0, '没有数据 → 空数组');
  ok(Array.isArray(empty.data.labels?.emotions) && empty.data.labels.emotions.length >= 4, 'labels.emotions 至少有 4 个基础情绪');
  ok(Array.isArray(empty.data.labels?.feelings) && empty.data.labels.feelings.length >= 8, 'labels.feelings 至少有 8 个基础情感');
  ok(!fs.existsSync(file), '只读历史不会凭空建文件');

  // 2.2 成功写内心 → 落一行当天快照；同一天再写 → 覆盖不追加。
  const plan1 = await invoke('POST', `/inner-state?id=${id}`, { action: 'add-plan', layer: 'short', text: '第一条' });
  ok(plan1.status === 200, '写内心成功');
  ok(fs.existsSync(file), '写内心后出现 inner-history.jsonl');
  const lines1 = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  ok(lines1.length === 1, '第一次写 → 1 行', String(lines1.length));
  const row1 = JSON.parse(lines1[0]);
  ok(row1.date === localDateOf(Date.now()), '行日期是今天');
  ok(typeof row1.at === 'string' && Number.isFinite(Date.parse(row1.at)), '行带 at');
  ok(row1.emotions.happiness === 300 && typeof row1.feelings.justice === 'number', '行带情绪/情感数值');
  const plan2 = await invoke('POST', `/inner-state?id=${id}`, { action: 'add-plan', layer: 'short', text: '第二条' });
  ok(plan2.status === 200, '第二次写内心成功');
  const lines2 = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  ok(lines2.length === 1, '同一天第二次写 → 仍 1 行（覆盖）', String(lines2.length));

  // 2.3 接口返回今天的点（points 形状）。
  const today = await invoke('GET', `/inner-state?action=history&days=7&id=${id}`);
  ok(today.status === 200 && today.data.points.length === 1, '接口返回今天的点', JSON.stringify(today.data).slice(0, 200));
  const point = today.data.points[0];
  ok(point.date === localDateOf(Date.now()) && point.emotions && point.feelings, '点形状 {date, emotions, feelings}');
  ok(point.emotions.happiness === 300, '点里是快照数值');

  // 2.4 手造 100 天 + 坏行 + 重复日期：days 边界 1/7/30、90 天裁剪、坏行跳过。
  const rows = [];
  for (let i = 99; i >= 0; i -= 1) {
    rows.push(JSON.stringify({
      at: new Date(Date.now() - i * DAY).toISOString(),
      date: localDateOf(Date.now() - i * DAY),
      emotions: { happiness: 200 + (i % 50), anger: 300, sadness: 300, fear: 300 },
      feelings: { justice: 0, love: 1 },
    }));
  }
  // 同一天写两行（旧版可能留下的重复）+ 一条坏行：读时应该去重/跳过。
  rows.push('{"date":');
  rows.push(JSON.stringify({ at: new Date().toISOString(), date: localDateOf(Date.now()), emotions: { happiness: 999 }, feelings: { justice: 0 } }));
  fs.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');

  const one = await invoke('GET', `/inner-state?action=history&days=1&id=${id}`);
  ok(one.status === 200 && one.data.days === 1, 'days=1 被接受');
  ok(one.data.points.length === 1, 'days=1 只有 1 个点', String(one.data.points.length));
  ok(one.data.points[0].emotions.happiness === 999, '同日重复行以后写的为准');

  const seven = await invoke('GET', `/inner-state?action=history&days=7&id=${id}`);
  ok(seven.data.points.length === 7, 'days=7 → 7 个点', String(seven.data.points.length));
  ok(seven.data.points.every((p, i, list) => i === 0 || p.date > list[i - 1].date), '点按日期升序');
  ok(seven.data.labels.emotions.some((item) => item.id === 'happiness' && item.label === '快乐'), 'labels 带中文名');

  const thirty = await invoke('GET', `/inner-state?action=history&days=30&id=${id}`);
  ok(thirty.data.points.length === 30, 'days=30 → 30 个点', String(thirty.data.points.length));

  const huge = await invoke('GET', `/inner-state?action=history&days=999&id=${id}`);
  ok(huge.data.days === 90 && huge.data.points.length === 90, 'days=999 → 收到 90 天', `${huge.data.days}/${huge.data.points.length}`);

  const badDays = await invoke('GET', `/inner-state?action=history&days=abc&id=${id}`);
  ok(badDays.data.days === 7, '坏 days → 7');

  // 2.5 空历史文件：空数组，不炸。
  fs.writeFileSync(file, '', 'utf8');
  const blank = await invoke('GET', `/inner-state?action=history&days=7&id=${id}`);
  ok(blank.status === 200 && blank.data.points.length === 0, '空历史文件 → 空数组');

  // 2.6 兼容别名路由（/character-home/inner）同样可用。
  const alias = await invoke('GET', `/character-home/inner?action=history&days=7&id=${id}`);
  ok(alias.status === 200 && alias.data.ok === true && Array.isArray(alias.data.points), '兼容别名 /character-home/inner 可用');

  // 2.7 不存在的角色：404，不 200 空数组。
  const missing = await invoke('GET', '/inner-state?action=history&days=7&id=char-not-exist');
  ok(missing.status === 404, '不存在的角色 → 404', String(missing.status));
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tempDsh, { recursive: true, force: true }); } catch {}
}

// addPlan 只是让断言里能复用真实纯逻辑（避免手写 schema 漂移）。
void addPlan;

if (failures) {
  console.error(`\n❌ test-inner-history 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-inner-history 通过');
process.exit(0);
