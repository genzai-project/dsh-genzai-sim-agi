// P23-R4：工具参数 JSON 坏掉的识别/重试窗口/重试提示词/接线。
import fs from 'node:fs';
import {
  MALFORMED_RETRY_MAX, MALFORMED_RETRY_WINDOW_MS, isMalformedToolCallError,
  normalizeMalformedRetry, canRetryMalformed, noteMalformedRetry, buildMalformedRetryPrompt,
} from '../src/bridge/malformed-retry.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

ok(MALFORMED_RETRY_MAX === 2, '最多重试 2 次');
ok(MALFORMED_RETRY_WINDOW_MS === 10 * 60 * 1000, '窗口 10 分钟');
ok(isMalformedToolCallError({ code: 'MALFORMED_RESPONSE' }) === true, '识别 MALFORMED_RESPONSE');
ok(isMalformedToolCallError({ message: 'Tool call ... is not valid JSON' }) === true, '识别 is not valid JSON');
ok(isMalformedToolCallError({ message: 'tool input is invalid JSON' }) === true, '识别 tool input is invalid JSON');
ok(isMalformedToolCallError({ code: 'SEND_FAILED', message: '网络错误' }) === false, '普通错误不误判');

const now = 1_800_000_000_000;
const fresh = normalizeMalformedRetry(null, now);
ok(fresh.count === 0 && fresh.at === now, '首次归零');
const once = noteMalformedRetry(null, now);
ok(once.count === 1 && canRetryMalformed(once, now + 1000) === true, '第一次后还能重试');
const twice = noteMalformedRetry(once, now + 2000);
ok(twice.count === 2 && canRetryMalformed(twice, now + 3000) === false, '第二次后不再重试');
const afterWindow = normalizeMalformedRetry(twice, now + MALFORMED_RETRY_WINDOW_MS + 1);
ok(afterWindow.count === 0 && canRetryMalformed(afterWindow, now + MALFORMED_RETRY_WINDOW_MS + 2) === true, '窗口后重置');

const prompt = buildMalformedRetryPrompt('private:10001');
ok(prompt.includes('private:10001') && prompt.includes('messages') && prompt.includes('JSON') && prompt.includes('qq_wait_for_messages'), '重试提示词给 key/JSON/等待');

const turn = fs.readFileSync(new URL('../src/bridge/turn.js', import.meta.url), 'utf8');
ok(turn.includes('isMalformedToolCallError') && turn.includes('deliverPrompt(key, buildMalformedRetryPrompt(key)'), 'turn 已接自动重试');
ok(turn.includes('malformedRetryStates') && turn.includes('MALFORMED_RETRY_MAX'), 'turn 有重试计数/上限');
const mcp = fs.readFileSync(new URL('../src/mcp-snowluma-safe.js', import.meta.url), 'utf8');
ok(mcp.includes('中文也必须带引号') && mcp.includes('不要写裸文本'), 'MCP 工具描述提醒引号');

if (failures) {
  console.error(`\n❌ test-qq-malformed-retry 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-malformed-retry 通过');
