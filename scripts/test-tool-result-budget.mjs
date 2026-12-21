// @domain qq
// P39-R1：工具结果默认预算与安全截断契约。
//
// 目标：先钉住共享规则，后面每一轮再把各工具接上来；本测试不碰真实桥接/DSH。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TOOL_RESULT_BUDGETS, charsOf, truncateText, takeRecent, takeFirst,
} from '../src/tool-result.js';
import {
  emptyInnerState, normalizeInnerState, compactInnerState, clearFinishedPlans,
} from '../src/inner-state.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// 1) 预算常量：默认值必须和 P39 计划/baseline 一致，且不可被运行时改掉。
ok(Object.isFrozen(TOOL_RESULT_BUDGETS), '预算对象冻结');
ok(TOOL_RESULT_BUDGETS.innerStateWrite === 800, '内心写回执预算 800');
ok(TOOL_RESULT_BUDGETS.innerStateRead === 6000, '内心读预算 6000');
ok(TOOL_RESULT_BUDGETS.memoryDeepRead === 8000, '记忆读预算 8000');
ok(TOOL_RESULT_BUDGETS.commandWrite === 600, '命令写回执预算 600');
ok(TOOL_RESULT_BUDGETS.paintStatus === 3500, '画画状态预算 3500');
ok(TOOL_RESULT_BUDGETS.webFetch === 8200, '网页抓取预算 8200');
let threw = false;
try { TOOL_RESULT_BUDGETS.paintStatus = 1; } catch { threw = true; }
ok(threw || TOOL_RESULT_BUDGETS.paintStatus === 3500, '预算不能被改小');

// 2) charsOf：字符串 / 对象 / 数组 / 空值。
ok(charsOf('你好') === 2, 'charsOf 字符串按字符数');
ok(charsOf({ a: '你好' }) === JSON.stringify({ a: '你好' }).length, 'charsOf 对象按 JSON 长度');
ok(charsOf([1, 2, 3]) === 7, 'charsOf 数组按 JSON 长度');
ok(charsOf(null) === 0 && charsOf(undefined) === 0, 'charsOf 空值 0');

// 3) 短文本原样返回。
const short = '一句话';
ok(truncateText(short, 100) === short, '短文本不改');
ok(truncateText('', 100) === '', '空字符串不改');

// 4) 长文本：不超上限、保留头尾、有省略提示。
const longHead = '头'.repeat(4000);
const longTail = '尾'.repeat(4000);
const longText = `${longHead}中间内容${longTail}`;
const cut = truncateText(longText, 1000);
ok(Array.from(cut).length <= 1000, `截断后不超上限（实际 ${Array.from(cut).length}）`);
ok(cut.startsWith('头'), '保留开头');
ok(cut.endsWith('尾'), '保留结尾');
ok(cut.includes('已省略') && cut.includes('要全文'), '带省略/读取提示');
const omitted = Number(/已省略 (\d+) 字/.exec(cut)?.[1] ?? 0);
ok(omitted > 0 && omitted < Array.from(longText).length, '省略数在合理范围', String(omitted));

// 5) 极小上限也不能超限。
const tiny = truncateText(longText, 10);
ok(Array.from(tiny).length <= 40, `极小上限按 40 兜底（实际 ${Array.from(tiny).length}）`);
ok(tiny.includes('…'), '极小上限至少带省略号');

// 6) 代理对（emoji）不能被劈开。
const emoji = '🙂'.repeat(1000);
const emojiCut = truncateText(emoji, 101);
const hasLoneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiCut);
ok(!hasLoneSurrogate, 'emoji 不被劈成半个');

// 7) 自定义标记可用。
const custom = truncateText('a'.repeat(500), 100, { marker: (n) => `[CUT ${n}]` });
ok(custom.includes('[CUT '), '自定义标记生效');

// 8) 最近/最前 N 条。
const list = [1, 2, 3, 4, 5];
ok(JSON.stringify(takeRecent(list, 2)) === '[4,5]', 'takeRecent 取最近 N 条');
ok(JSON.stringify(takeFirst(list, 2)) === '[1,2]', 'takeFirst 取最前 N 条');
ok(JSON.stringify(takeRecent(list, 0)) === '[]' && JSON.stringify(takeFirst(list, 0)) === '[]', 'N=0 返回空');
ok(JSON.stringify(takeRecent(list, 99)) === JSON.stringify(list), 'N 超长返回全部');
ok(JSON.stringify(takeRecent(null, 2)) === '[]', '非数组安全');

// 9) 大对象预算：JSON 长度能被 charsOf 量出来。
const payload = { ok: true, rows: Array.from({ length: 200 }, (_, i) => ({ id: i, text: '内容'.repeat(10) })) };
ok(charsOf(payload) > TOOL_RESULT_BUDGETS.commandList, '大对象能识别超预算');

// 10) 内心 compact 的真实预算：进行中保留、旧账只计数。
{
  const now = Date.parse('2026-11-22T12:00:00.000Z');
  const state = emptyInnerState(now);
  const makePlan = (layer, i, status = 'open') => ({
    id: `plan-${layer}-${i}`, layer,
    text: `${layer}规划${i}：${'正文'.repeat(60)}`,
    status, importance: i % 10,
    note: `备注${i}：${'很长的备注内容'.repeat(50)}`,
    createdAt: new Date(now - i * 1000).toISOString(),
    updatedAt: new Date(now - i * 1000).toISOString(),
    completedAt: status === 'done' ? new Date(now).toISOString() : '',
    source: 'model', importanceLocked: false, dueAt: '', alarmAt: '', durationDays: 14,
  });
  state.plans.short = Array.from({ length: 14 }, (_, i) => makePlan('short', i));
  state.plans.medium = Array.from({ length: 2 }, (_, i) => makePlan('medium', i));
  state.plans.long = Array.from({ length: 4 }, (_, i) => makePlan('long', i));
  state.plans.short.push(...Array.from({ length: 10 }, (_, i) => makePlan('short', 100 + i, 'done')));
  state.plans.short.push(makePlan('short', 200, 'dropped'));
  state.thoughts.pinned = [{ id: 'th-p', text: '置顶心念'.repeat(20), pin: true, createdAt: new Date(now).toISOString() }];
  state.thoughts.stream = Array.from({ length: 10 }, (_, i) => ({ id: `th-s-${i}`, text: '流水心念'.repeat(10), pin: false, createdAt: new Date(now).toISOString() }));
  const normalized = normalizeInnerState(state);
  const compact = compactInnerState(normalized, { noteChars: 32, streamLimit: 3 });
  const text = JSON.stringify(compact);
  ok(text.length <= TOOL_RESULT_BUDGETS.innerStateRead, `内心 compact ≤${TOOL_RESULT_BUDGETS.innerStateRead}（实际 ${text.length}）`);
  ok(compact.plans.short.length === 14, '内心 compact 只列进行中');
  ok(compact.completedCounts.short === 10 && compact.droppedCounts.short === 1, '内心旧账只计数');
  const cleared = clearFinishedPlans(normalized, 'short', { statuses: ['done', 'dropped'], now });
  ok(cleared.removed.length === 11 && cleared.state.plans.short.length === 14, '内心历史清理不误伤进行中');
}

// 11) R3 接入点：QQ/B站/联网的默认预算确实落到代码里。
{
  const mcp = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
  ok(mcp.includes('TOOL_RESULT_BUDGETS.biliCli') && mcp.includes('maxOutput'), 'bili_cli 接默认输出预算');
  ok(mcp.includes('limit ?? 20'), 'QQ 未读默认 20 条');
  const web = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
  ok(web.includes('maxChars = 8000') && web.includes('safeFetch(url, maxChars)'), 'web_fetch 默认 8000 字');
  const snap = fs.readFileSync(path.join(ROOT, 'src/context-snapshot.js'), 'utf8');
  ok(snap.includes('unread: 10') && snap.includes('recent: 8'), 'QQ 快照默认 10/8');
}

if (failures) {
  console.error(`\n❌ test-tool-result-budget 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-tool-result-budget 通过');
