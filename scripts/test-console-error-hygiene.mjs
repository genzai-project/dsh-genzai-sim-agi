// S4/S8 回归：控制台入口不再接受 ?token=，5xx 不回显内部错误原文。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContextTelemetry } from '../src/context-telemetry.js';
import { findSegmentDef } from '../src/prompt-modules.js';
import { createConsoleRequestHandler } from '../src/bridge/console-server.js';
import { SECURITY_HEADERS, isAllowedHost, isSameOrigin, tokenMatches } from '../src/bridge/http-security.js';
import { sendJsonResponse, readJsonBody, redactServerErrorMessage } from '../src/bridge/http-kit.js';

const TOKEN = 'fixture-console-token';
const makeHandler = (routeHandler) => createConsoleRequestHandler({
  getConsoleToken: () => TOKEN,
  getPort: () => 3100,
  getServer: () => ({ address: () => ({ port: 3100 }) }),
  getCfg: () => ({ consoleToken: TOKEN, ownerQQ: 123 }),
  getSocialV2: () => ({ paused: false, conversations: new Map() }),
  getCurrentMode: () => 'chat',
  getDshReady: () => true,
  getPurposeState: () => ({}),
  getOwnerAudit: () => ({}),
  getClosedAgentPreset: () => '',
  getSlangStoreWritable: () => true,
  getStickerStoreWritable: () => true,
  summarizePurposeState: () => ({}),
  closureStatus: () => ({}),
  agentTokenOk: () => false,
  isLiveAgentToken: () => false,
  isAllowedHost,
  isSameOrigin,
  tokenMatches,
  sendJsonResponse,
  readJsonBody,
  log: () => {},
  SECURITY_HEADERS,
  fs: {},
  path: {},
  ROOT: process.cwd(),
  bridgeRoutes: { match: () => ({ handler: routeHandler, params: {} }) },
  getSocialV2State: () => ({}),
  assessClosureV2: () => ({}),
  closureConfigV2: () => ({}),
  readActivityTail: () => [],
  readRoleState: () => ({ role: null }),
  snowlumaHealthSnapshot: () => ({}),
  wakeGuardSnapshot: () => ({}),
  getQueues: () => ({}),
});

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(code, headers) { this.status = code; this.headers = headers ?? {}; },
    end(data) { this.body = String(data ?? ''); },
  };
}
const req = (url, headers = {}) => ({ url, method: 'GET', headers: { host: '127.0.0.1:3100', ...headers } });

// 1) ?token= 不再放行
{
  const handler = makeHandler(() => { throw new Error('should not reach'); });
  const res = fakeRes();
  await handler(req('/api/status?token=' + encodeURIComponent(TOKEN)), res);
  assert.equal(res.status, 401, '?token= 必须被拒绝');
}

// 2) 根路径 401 页面不含内联脚本
{
  const handler = makeHandler(() => { throw new Error('should not reach'); });
  const res = fakeRes();
  await handler(req('/'), res);
  assert.equal(res.status, 401);
  assert.match(String(res.headers['content-type'] ?? ''), /text\/plain/);
  assert.equal(res.body.includes('<script'), false, '401 页面不得含内联脚本');
  assert.match(res.body, /x-console-token/);
}

// 3) 5xx：通用错误 + 不泄露内部信息
{
  const handler = makeHandler(() => { throw new Error('boom /secret/path/token=abc'); });
  const res = fakeRes();
  await handler(req('/api/throw-me', { 'x-console-token': TOKEN }), res);
  assert.equal(res.status, 500);
  assert.equal(res.body.includes('boom'), false, '5xx 不得回显内部错误原文');
  assert.equal(res.body.includes('/secret/path'), false);
  assert.match(res.body, /服务器内部错误/);
}

// 4) 4xx：业务错误消息保留
{
  const handler = makeHandler(() => {
    const error = new Error('参数不合法');
    error.statusCode = 400;
    error.code = 'BAD_INPUT';
    throw error;
  });
  const res = fakeRes();
  await handler(req('/api/throw-me', { 'x-console-token': TOKEN }), res);
  assert.equal(res.status, 400);
  assert.match(res.body, /参数不合法/);
  assert.match(res.body, /BAD_INPUT/);
}

// 5) NF-10：路由级 catch 主动回 500 时，清掉内部路径但保留可行动的业务原因。
{
  const handler = makeHandler(async (request, response, url, sendJson) => {
    sendJson({ ok: false, code: 'ROUTE_FAILED', error: 'fs 失败：C:\\secret\\path\\config.json' }, 500);
  });
  const res = fakeRes();
  await handler(req('/api/route-500', { 'x-console-token': TOKEN }), res);
  const body = JSON.parse(res.body);
  assert.equal(res.status, 500);
  assert.equal(body.code, 'ROUTE_FAILED', '业务 code 要保留');
  assert.equal(res.body.includes('secret'), false, '5xx 不得回显内部路径');
  assert.match(body.error, /fs 失败：<路径>/, '业务原因要保留，只替换路径');
}

// 5b) 脱敏函数的边界：业务原因保留 / 路径与堆栈被清 / 纯路径回空。
{
  assert.equal(redactServerErrorMessage('gateway down'), 'gateway down');
  assert.equal(redactServerErrorMessage('EPERM: 磁盘已满'), 'EPERM: 磁盘已满');
  const withPath = redactServerErrorMessage("EACCES: permission denied, open 'C:\\secret\\a b\\x.json'");
  assert.equal(withPath.includes('secret'), false, '带空格的引号路径也要清掉');
  assert.match(withPath, /<路径>/);
  assert.equal(redactServerErrorMessage('\\\\server\\share\\secret\\x.json').includes('secret'), false, 'UNC 路径要清掉');
  assert.equal(redactServerErrorMessage('C:\\secret\\x'), '', '几乎全是路径时交给调用方回通用文案');
  assert.equal(redactServerErrorMessage('boom\n    at foo (node:internal/x)'), 'boom', '堆栈只回第一行');
}

// 6) NF-10：显式 expose 的安全 5xx（只读降级说明）保留原文，标记不出现在响应体。
{
  const handler = makeHandler(async (request, response, url, sendJson) => {
    sendJson({ ok: false, error: '状态目录只读，修改不会落盘；请修好 state 后重启', hint: '先修文件', expose: true }, 503);
  });
  const res = fakeRes();
  await handler(req('/api/route-503', { 'x-console-token': TOKEN }), res);
  const body = JSON.parse(res.body);
  assert.equal(res.status, 503);
  assert.match(body.error, /只读/);
  assert.equal(body.hint, '先修文件');
  assert.equal('expose' in body, false);
}

// 7) NF-10：路由级 4xx 不受脱敏影响。
{
  const handler = makeHandler(async (request, response, url, sendJson) => {
    sendJson({ ok: false, code: 'BAD_INPUT', error: '参数不合法' }, 400);
  });
  const res = fakeRes();
  await handler(req('/api/route-400', { 'x-console-token': TOKEN }), res);
  const body = JSON.parse(res.body);
  assert.equal(res.status, 400);
  assert.equal(body.error, '参数不合法');
  assert.equal(body.code, 'BAD_INPUT');
}

// 8) P52-R5 输出纪律：三个活跃段都写明“正文主人看不到 / 正常不回正文 / 只有出错才留一行”。
{
  for (const id of ['self-unity', 'main-checklist', 'qq-checklist']) {
    const body = String(findSegmentDef(id)?.factoryBody ?? '');
    assert.ok(body.includes('我的正文主人看不到'), `${id} 应写“正文主人看不到”`);
    assert.ok(body.includes('正常不回正文'), `${id} 应写“正常不回正文”`);
    assert.ok(body.includes('只有运行错误才留一行错误'), `${id} 应允许运行错误一行`);
  }
}

// 9) P52-R5 plain-text-turn 诊断：正常回合一次工具都没调 → 记一条；有工具/有错误 → 不记。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-plain-turn-'));
  const file = path.join(dir, 'telemetry.jsonl');
  const logs = [];
  const callbacks = [];
  try {
    const telemetry = createContextTelemetry({
      file,
      source: 'plugin',
      log: (message) => logs.push(String(message)),
      onPlainTextTurn: (info) => callbacks.push(info),
    });
    const session = { id: 's-plain', header: { agentPreset: 'qq-chat-v2' } };
    const rows = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

    telemetry.ingestEvent(session, { type: 'turn/start', data: { turn: 1 } });
    telemetry.ingestEvent(session, { type: 'turn/end', data: { turn: 1 } });
    assert.ok(rows().some((row) => row.kind === 'plain-text-turn' && row.turn === 1 && row.toolCalls === 0),
      '无工具正常回合写 plain-text-turn');
    assert.ok(logs.some((line) => line.includes('[plain-text-turn]')), '同时写一行日志');
    assert.ok(callbacks.some((info) => info.sessionId === 's-plain' && info.turn === 1), '回调带上会话/回合');

    telemetry.ingestEvent(session, { type: 'turn/start', data: { turn: 2 } });
    telemetry.ingestEvent(session, { type: 'tool/call', data: { turn: 2, name: 'home_subsystem', callId: 'c1' } });
    telemetry.ingestEvent(session, { type: 'turn/end', data: { turn: 2 } });
    assert.equal(rows().filter((row) => row.kind === 'plain-text-turn' && row.turn === 2).length, 0,
      '有工具调用的回合不记 plain-text-turn');

    telemetry.ingestEvent(session, { type: 'turn/start', data: { turn: 3 } });
    telemetry.ingestEvent(session, { type: 'turn/end', data: { turn: 3, error: 'boom' } });
    assert.equal(rows().filter((row) => row.kind === 'plain-text-turn' && row.turn === 3).length, 0,
      '错误回合不记 plain-text-turn');
    assert.ok(rows().some((row) => row.kind === 'turn_end' && row.turn === 3), 'turn_end 仍照常记录');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

console.log('console error hygiene tests OK');
