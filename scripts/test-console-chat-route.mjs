#!/usr/bin/env node
/**
 * P46-R4：宿主 `/console-chat` 页面 API 夹具。
 *
 * 钉住：GET 形状/limit/since/state/limits、无角色空窗；POST 成功与 §3.5 六个错误码、
 * 未知 action 400、方法 405；响应不返回令牌/本机路径。不启动 DSH/桥接，不写真实角色数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConsoleChatHandlers } from '../plugins/dsh-genzai-sim-agi/lib/routes/console-chat.js';
import { appendConsoleRecord, readConsoleLog } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-store.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-console-route-'));
fs.mkdirSync(path.join(tmp, 'memory-v2'), { recursive: true });
const BASE_AT = Date.parse('2026-12-02T12:00:00.000Z');
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function makeHandlers({ character = { id: 'char-x', name: '小测', dir: tmp }, state = null, sendOwner = null } = {}) {
  const responses = [];
  const calls = [];
  const handlers = createConsoleChatHandlers({
    json: (res, status, body) => responses.push({ status, body }),
    readBody: async (req) => req.body,
    consoleChat: {
      sendOwner: async (text, options) => {
        calls.push({ text, options });
        return sendOwner ? sendOwner(text, options) : { ok: true, message: { id: 'cc-1', role: 'owner', text: 'x' }, delivery: { mode: 'wait' } };
      },
    },
    supervisor: { consoleState: () => state ?? { mainEnabled: true } },
    readCurrentCharacter: () => character,
    characterPaths: (id) => ({ id, dir: tmp }),
  });
  return { handlers, responses, calls, last: () => responses[responses.length - 1] };
}

try {
  // 12 条记录：owner/assistant 交替；assistant 带思考。
  for (let i = 0; i < 12; i += 1) {
    appendConsoleRecord(tmp, {
      // 固定 id：默认 newConsoleId() 用「当前毫秒的 base36 + 6 位随机」，当毫秒 base36 以 sk 结尾时
      // 会生成 cc-…sk-xxxxxx，被下面的“令牌”正则误伤（与响应是否含令牌无关）。夹具用确定 id 消除这个偶发。
      id: `cc-test-${i}`,
      role: i % 2 === 0 ? 'owner' : 'assistant',
      text: `第 ${i} 条`,
      thinking: i % 2 === 0 ? '' : `想过 ${i}`,
      thinkingMs: i % 2 === 0 ? 0 : 646,
      at: new Date(BASE_AT + i * 1000).toISOString(),
      ...(i % 2 === 0 ? {} : { callId: `call-${i}` }),
    });
  }
  const full = readConsoleLog(tmp, { limit: 200 }).messages;
  assert.equal(full.length, 12);
  const liveState = {
    mainEnabled: true, running: true, starting: false, waiting: false, turnActive: true,
    sessionId: 'main-session-1', phase: 'running', lastError: '',
    contextTokens: 14584, heartbeatMs: 300000,
  };

  // 1) GET 形状。
  {
    const { handlers, last } = makeHandlers({ state: liveState });
    const url = new URL(`http://127.0.0.1:9/api/console-chat?limit=10`);
    await handlers.consoleChat({ method: 'GET' }, {}, url);
    const body = last().body;
    ok(last().status === 200 && body.ok === true, 'GET 200 ok');
    ok(body.character?.id === 'char-x' && body.character?.name === '小测', 'GET 返回角色');
    ok(!('dir' in body.character), '角色不带目录');
    ok(Array.isArray(body.messages) && body.messages.length === 10, 'limit=10 生效');
    ok(body.messages[0].text === '第 2 条' && body.messages.at(-1).text === '第 11 条', '返回最近 10 条（升序）');
    const m = body.messages[0];
    ok(typeof m.id === 'string' && m.id.startsWith('cc-'), '消息带 id');
    ok(typeof m.at === 'string' && m.at.includes('T'), '消息带 at');
    ok(m.role === 'owner' || m.role === 'assistant', '消息带 role');
    ok(typeof m.text === 'string' && typeof m.thinking === 'string', '消息带正文/思考');
    ok(m.thinkingMs === 0 && m.asThought === false, '思考用时/asThought 归一');
    ok(body.messages[1].thinkingMs === 646 && body.messages[1].thinking === '想过 3', '思考字段透传');
    ok(body.count === 12, 'count 是当前文件总条数');
    ok(body.hasMore === true, 'hasMore=true（12>10）');
    ok(body.limits?.default === 80 && body.limits?.max === 200, 'limits 80/200');
    for (const key of ['mainEnabled', 'running', 'starting', 'waiting', 'turnActive', 'sessionId', 'phase', 'lastError', 'contextTokens', 'heartbeatMs']) {
      ok(key in body.state, `state 带 ${key}`);
    }
    ok(body.state.running === true && body.state.turnActive === true && body.state.contextTokens === 14584, 'state 来自 supervisor.consoleState');
    const text = JSON.stringify(body);
    ok(!text.includes(tmp.replace(/\\/g, '\\\\')), '响应不含本机路径');
    ok(!/"token"\s*:|Bearer |sk-[A-Za-z0-9]/.test(text), '响应不含令牌（contextTokens 是数字统计，不是凭据）');
    ok(!text.includes('"dir"'), '响应不含 dir');
  }

  // 2) limit 夹紧 + since。
  {
    const { handlers, last } = makeHandlers({ state: liveState });
    await handlers.consoleChat({ method: 'GET' }, {}, new URL('http://127.0.0.1:9/api/console-chat?limit=999'));
    ok(last().body.messages.length === 12, 'limit 超过 200 夹到 200（12 条全出）');
    ok(last().body.hasMore === false, '全出时 hasMore=false');
    await handlers.consoleChat({ method: 'GET' }, {}, new URL('http://127.0.0.1:9/api/console-chat?limit=1'));
    ok(last().body.messages.length === 10, 'limit=1 按 10 起算（readConsoleLimit）');

    const sinceId = full[6].id;
    await handlers.consoleChat({ method: 'GET' }, {}, new URL(`http://127.0.0.1:9/api/console-chat?limit=200&since=${encodeURIComponent(sinceId)}`));
    ok(last().body.messages.length === 5, 'since 只回该 id 之后');
    ok(last().body.messages[0].id === full[7].id, 'since 之后第一条对得上');
    ok(last().body.count === 12, 'since 查询 count 仍是总数');

    await handlers.consoleChat({ method: 'GET' }, {}, new URL('http://127.0.0.1:9/api/console-chat?limit=200&since=cc-nope'));
    ok(last().body.messages.length === 12, 'since 找不到时回整个窗口');
  }

  // 3) 无当前角色：200 + 空记录 + state（页面能继续轮询）。
  {
    const { handlers, last } = makeHandlers({ character: null, state: { running: false } });
    await handlers.consoleChat({ method: 'GET' }, {}, new URL('http://127.0.0.1:9/api/console-chat'));
    ok(last().status === 200 && last().body.ok === true, '无角色 GET 仍 200');
    ok(last().body.character === null, '无角色 character=null');
    ok(last().body.messages.length === 0 && last().body.count === 0 && last().body.hasMore === false, '无角色空记录');
    ok(last().body.state.running === false && last().body.limits.default === 80, '无角色仍带 state/limits');
  }

  // 4) POST 成功。
  {
    const { handlers, responses, calls } = makeHandlers({
      state: liveState,
      sendOwner: async () => ({
        ok: true,
        message: { id: 'cc-9', at: 'x', role: 'owner', text: '你好', thinking: '', thinkingMs: 0, asThought: false, inboxId: 'cm-9' },
        delivery: { mode: 'steer' },
      }),
    });
    await handlers.consoleChat({ method: 'POST', body: { action: 'send', text: '你好' } }, {}, new URL('http://127.0.0.1:9/api/console-chat'));
    ok(responses[0].status === 200 && responses[0].body.ok === true, 'POST 成功 200');
    ok(responses[0].body.message?.id === 'cc-9', 'POST 回 message');
    ok(responses[0].body.delivery?.mode === 'steer', 'POST 回 delivery.mode');
    ok(calls.length === 1 && calls[0].text === '你好', 'sendOwner 收到正文');
  }

  // 5) 六个错误码原样透传（状态码 + code + hint）。
  {
    const cases = [
      ['CONSOLE_NO_CHARACTER', 409],
      ['CONSOLE_MAIN_OFF', 409],
      ['CONSOLE_STARTING', 503],
      ['CONSOLE_EMPTY', 400],
      ['CONSOLE_TOO_LONG', 400],
      ['CONSOLE_SEND', 502],
    ];
    for (const [code, status] of cases) {
      const { handlers, responses } = makeHandlers({
        state: liveState,
        sendOwner: async () => ({ ok: false, status, code, error: `${code} 说明`, hint: `${code} 提示` }),
      });
      await handlers.consoleChat({ method: 'POST', body: { action: 'send', text: 'x' } }, {}, new URL('http://127.0.0.1:9/api/console-chat'));
      ok(responses[0].status === status && responses[0].body.ok === false, `${code} 状态码 ${status}`);
      ok(responses[0].body.code === code, `${code} code 透传`);
      ok(typeof responses[0].body.error === 'string' && typeof responses[0].body.hint === 'string', `${code} 带 error/hint`);
    }
  }

  // 6) 未知 action / 方法不对。
  {
    const { handlers, responses, calls } = makeHandlers({ state: liveState });
    await handlers.consoleChat({ method: 'POST', body: { action: 'watch', text: 'x' } }, {}, new URL('http://127.0.0.1:9/api/console-chat'));
    ok(responses.at(-1).status === 400 && responses.at(-1).body.code === 'CONSOLE_ACTION', '未知 action → 400');
    ok(calls.length === 0, '未知 action 不调 sendOwner');
    await handlers.consoleChat({ method: 'POST', body: { text: 'x' } }, {}, new URL('http://127.0.0.1:9/api/console-chat'));
    ok(responses.at(-1).status === 400 && responses.at(-1).body.code === 'CONSOLE_ACTION', '缺 action → 400');
    await handlers.consoleChat({ method: 'PUT', body: {} }, {}, new URL('http://127.0.0.1:9/api/console-chat'));
    ok(responses.at(-1).status === 405 && responses.at(-1).body.code === 'CONSOLE_METHOD', 'PUT → 405');
    ok(calls.length === 0, '方法不对不调 sendOwner');
  }

  console.log('✓ test-console-chat-route：GET 形状/limit/since/state；POST 成功/6 错误码/未知 action/方法');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-console-chat-route 失败 ${failures} 项`);
  process.exit(1);
}
