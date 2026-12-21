// 复合工具（qq_read / qq_reply_and_finish）的 MCP 契约回归。
//
// 这两个工具是"读快照"与"发送 + 收尾"的组合；它们最容易出的错不是发错路由，而是**语义**：
//   · 收尾失败（例如桥接因"对方还在提问"拒收）不能让整次调用变成 isError —— 消息已经发出去了，
//     模型看到失败会以为没发出去而重发，群里就会出现重复消息。
//   · 开关关闭时工具必须根本不注册，而不是注册了再 403。
//
// 用假 HTTP API + 真实 MCP stdio 客户端跑，不连 SnowLuma、不读真实配置。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COPIED = ['mcp-snowluma-safe.js', 'tool-scope.js', 'bili-cli.js', 'bili-cli-images.js', 'bili-account.js', 'bili-owner-lookup.js', 'video-cli.js', 'qq-model-view.js', 'sensitive.js', 'sticker-semantics.js',
  'config-secrets.js', 'config-cache.js', 'secret-codec.js', 'windows-dpapi.js', 'data-home.js', 'local-text-tool.js', 'mobile-delivery-tool.js', 'music-tool.js', 'tool-result.js', 'safe-fetch.js', 'web-search.js',
  // P57-R14：mcp-snowluma-safe.js 新增的命令回图依赖。
  'command-images.js', 'paint-defaults.js',
  // P66-S6/R21：mcp-snowluma-safe.js 新增 home_pet 的 host.json 读取/请求依赖。
  'pet-tool.js',
  // P67-S3/R11：home_eye 的请求依赖；漏拷会让 fixture 里的 MCP 子进程 MODULE_NOT_FOUND（S7 全量门禁抓到）。
  'pet-eye-tool.js',
  // vision-image.js 是 mcp-snowluma-safe.js 的静态依赖；漏拷会让 fixture 里的 MCP 子进程直接 MODULE_NOT_FOUND。
  // P76-S2：home_capability 的请求依赖（capability-tool.js → capabilities/{result,constants}.js）。
  'capability-tool.js',
  'vision-image.js',
  // P77-S6：MCP 注册期共享求值（唯一规则真源 + 生成注册表 + 宿主目录）。
  'tool-surface-rules.js', 'tool-surface-runtime.js', 'tool-registry.generated.js', 'tool-host-catalog.js'];

/**
 * 起一个假桥接 API + 一份最小 fixture，返回 MCP 客户端与请求记录。
 * configOverrides 用来改工具开关（每个 fixture 的 config 在启动时读一次）。
 */
async function withServer(configOverrides, fn) {
  const requests = [];
  let closeReply = null;
  const api = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ method: req.method, url: req.url, body, token: req.headers['x-agent-token'] });
    const pathname = String(req.url).split('?')[0];
    if (pathname === '/api/socialV2/close' && closeReply) {
      res.writeHead(closeReply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(closeReply.body));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (pathname === '/api/socialV2/snapshot') {
      res.end(JSON.stringify({ ok: true, key: 'group:123', unreadCount: 0, messages: [], readThroughSeq: 21 }));
      return;
    }
    res.end(JSON.stringify({ ok: true, accepted: body }));
  });
  await new Promise((resolve, reject) => {
    api.once('error', reject);
    api.listen(0, '127.0.0.1', resolve);
  });
  let fixture;
  let client;
  try {
    // fixture 只复制被 spawn 的源码与依赖，不复制真实配置/凭据/运行数据。
    fixture = await fs.mkdtemp(path.join(ROOT, '.tmp-composite-tools-test-'));
    await fs.mkdir(path.join(fixture, 'src'));
    await Promise.all(COPIED.map((name) =>
      fs.copyFile(path.join(ROOT, 'src', name), path.join(fixture, 'src', name))));
    // P74-S7 R22：MCP 注册期能力过滤依赖 role-runtime/tool-visibility.js；漏拷会让 fixture 子进程 MODULE_NOT_FOUND。
    await fs.mkdir(path.join(fixture, 'src', 'role-runtime'), { recursive: true });
    await fs.copyFile(path.join(ROOT, 'src', 'role-runtime', 'tool-visibility.js'), path.join(fixture, 'src', 'role-runtime', 'tool-visibility.js'));
    await fs.mkdir(path.join(fixture, 'src', 'capabilities'), { recursive: true });
    await Promise.all(['result.js', 'constants.js'].map((name) =>
      fs.copyFile(path.join(ROOT, 'src', 'capabilities', name), path.join(fixture, 'src', 'capabilities', name))));
    await fs.writeFile(path.join(fixture, 'config.json'), JSON.stringify({
      consolePort: api.address().port,
      socialV2: { toolProfile: 'full', ...configOverrides },
    }));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(fixture, 'src', 'mcp-snowluma-safe.js')],
      cwd: fixture,
      stderr: 'pipe',
      // P16-R1：夹具只有 config.json，没有完整程序标记；显式告诉 data-home 程序根在夹具里。
      env: { ...process.env, GENZAI_PROGRAM_ROOT: fixture },
    });
    client = new Client({ name: 'mcp-composite-tools-test', version: '1.0.0' });
    await client.connect(transport);
    const listed = await client.listTools();
    await fn({
      client,
      names: listed.tools.map((tool) => tool.name),
      tools: listed.tools,
      requests,
      setCloseReply: (value) => { closeReply = value; },
    });
  } finally {
    if (client) await client.close();
    api.closeAllConnections();
    await new Promise((resolve) => api.close(resolve));
    if (fixture) await fs.rm(fixture, { recursive: true, force: true });
  }
}

const textOf = (result) => result.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');

test('qq_read 注册并在补读时透传 afterSeq（含 0），省略时不带参数', async () => {
  await withServer({}, async ({ client, names, requests }) => {
    assert.ok(names.includes('qq_read'), 'qq_read 必须注册');
    const common = { key: 'group:123', token: 'fixture-token' };

    const first = await client.callTool({ name: 'qq_read', arguments: common });
    assert.equal(first.isError, undefined, textOf(first));
    assert.match(requests.at(-1).url, /^\/api\/socialV2\/snapshot\?key=group%3A123$/);
    assert.equal(requests.at(-1).token, 'fixture-token');
    assert.equal(JSON.parse(textOf(first)).readThroughSeq, 21);

    await client.callTool({ name: 'qq_read', arguments: { ...common, afterSeq: 0 } });
    assert.match(requests.at(-1).url, /afterSeq=0/);

    await client.callTool({ name: 'qq_read', arguments: { ...common, afterSeq: 7 } });
    assert.match(requests.at(-1).url, /afterSeq=7/);
  });
});

test('qq_reply_and_finish：单条走 send-message，随后 close 带上水位与收尾信息', async () => {
  await withServer({}, async ({ client, names, requests }) => {
    assert.ok(names.includes('qq_reply_and_finish'), 'qq_reply_and_finish 必须注册');
    const result = await client.callTool({
      name: 'qq_reply_and_finish',
      arguments: {
        key: 'group:123', token: 'fixture-token',
        messages: '那我先去忙了，有事叫我',
        throughSeq: 21, summary: '聊到晚安', nextOpening: '问问他晚上吃了什么',
      },
    });
    assert.equal(result.isError, undefined);
    const sends = requests.filter((r) => r.url.startsWith('/api/socialV2/send'));
    assert.equal(sends.length, 1);
    assert.equal(sends[0].url, '/api/socialV2/send-message');
    assert.deepEqual(sends[0].body, { key: 'group:123', message: '那我先去忙了，有事叫我' });
    const close = requests.find((r) => r.url === '/api/socialV2/close');
    assert.deepEqual(close.body, { key: 'group:123', throughSeq: 21, summary: '聊到晚安', nextOpening: '问问他晚上吃了什么' });
    const payload = JSON.parse(textOf(result));
    assert.ok(payload.sent && payload.closed);
    assert.equal(payload.closeError, undefined);
  });
});

test('qq_reply_and_finish：数组与 JSON 数组字符串都走 send-burst', async () => {
  await withServer({}, async ({ client, requests }) => {
    const common = { key: 'group:123', token: 'fixture-token' };
    await client.callTool({ name: 'qq_reply_and_finish', arguments: { ...common, messages: ['第一句', '第二句'] } });
    assert.equal(requests.at(-2).url, '/api/socialV2/send-burst');
    assert.deepEqual(requests.at(-2).body.messages, ['第一句', '第二句']);

    await client.callTool({ name: 'qq_reply_and_finish', arguments: { ...common, messages: '["甲","乙"]' } });
    assert.equal(requests.at(-2).url, '/api/socialV2/send-burst');
    assert.deepEqual(requests.at(-2).body.messages, ['甲', '乙']);
  });
});

test('收尾被拒（400）不是工具失败：消息已发出，只回 closeError 且不重发', async () => {
  await withServer({}, async ({ client, requests, setCloseReply }) => {
    setCloseReply({ status: 400, body: { ok: false, error: '对方还在提问，不能收尾', code: 'OPEN_QUESTION' } });
    const result = await client.callTool({
      name: 'qq_reply_and_finish',
      arguments: { key: 'group:123', token: 'fixture-token', messages: '嗯嗯' },
    });
    assert.equal(result.isError, undefined, '收尾失败不能把整次调用判成失败');
    const payload = JSON.parse(textOf(result));
    assert.ok(payload.sent, '发送结果必须保留');
    assert.equal(payload.closed, null);
    assert.match(payload.closeError, /对方还在提问/);
    assert.equal(requests.filter((r) => r.url.startsWith('/api/socialV2/send')).length, 1, '不能因为收尾失败而重发');
  });
});

test('工具开关关闭时复合工具根本不注册（不是注册后 403）', async () => {
  await withServer({ tools: { closeConversation: false } }, async ({ names }) => {
    assert.equal(names.includes('qq_reply_and_finish'), false, '收尾开关关闭时不应注册');
    assert.ok(names.includes('qq_send_message'), '发送工具仍应注册');
  });
  await withServer({ tools: { sendMessage: false } }, async ({ names }) => {
    assert.equal(names.includes('qq_reply_and_finish'), false, '发送开关关闭时不应注册');
  });
  await withServer({ tools: { getSnapshot: false } }, async ({ names }) => {
    assert.equal(names.includes('qq_read'), false, '快照开关关闭时不应注册');
    assert.equal(names.includes('qq_get_context_snapshot'), false, '快照开关关闭时快照工具也不应注册');
  });
});

test('home_memory_deep：时间/地点/人物/标签传单个字符串也归一成数组', async () => {
  await withServer({ tools: { deepMemory: true } }, async ({ client, requests }) => {
    const result = await client.callTool({
      name: 'home_memory_deep',
      arguments: {
        key: 'private:10001', token: 'fixture-token', action: 'add-key',
        title: '今天', time: '2026-11-16', place: '家', people: '主人',
        summary: '摘要', story: '正文',
      },
    });
    assert.equal(result.isError, undefined, '字符串字段不能被 schema 拒绝');
    const req = requests.find((r) => r.url === '/api/socialV2/memory-deep');
    assert.deepEqual(req.body.time, ['2026-11-16']);
    assert.deepEqual(req.body.place, ['家']);
    assert.deepEqual(req.body.people, ['主人']);
  });
});

test('qq_send_message：结构化/数字消息归一成纯文本，不把对象发给桥接', async () => {
  await withServer({}, async ({ client, requests }) => {
    const result = await client.callTool({
      name: 'qq_send_message',
      arguments: { key: 'group:123', token: 'fixture-token', messages: [{ text: '你好' }, 42] },
    });
    assert.equal(result.isError, undefined);
    const req = requests.find((r) => r.url === '/api/socialV2/send-message');
    assert.deepEqual(req.body.messages, ['你好', '42']);
  });
});

test('忘传 token：给可行动错误，不让 MCP schema 直接抛 expected string', async () => {
  await withServer({}, async ({ client, requests }) => {
    const before = requests.length;
    const result = await client.callTool({
      name: 'qq_send_message',
      arguments: { key: 'group:123', messages: '嗯' },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /缺少【会话令牌】/);
    assert.equal(requests.length, before, '缺 token 不能把请求发到桥接');
  });
});

test('home_work_fs 把 commandId/code 原样传给桥接（12 位码不能在中途丢）', async () => {
  await withServer({ tools: { workFs: true } }, async ({ client, requests }) => {
    const result = await client.callTool({
      name: 'home_work_fs',
      arguments: {
        key: 'subsystem:work:test', token: 'fixture-token', action: 'write',
        path: 'D:/outside/outside-test.txt', content: 'ok',
        commandId: 'cmd-test', code: '841084743402',
      },
    });
    assert.equal(result.isError, undefined);
    const req = requests.find((r) => r.url.startsWith('/api/socialV2/work-fs'));
    assert.equal(req.body.code, '841084743402');
    assert.equal(req.body.commandId, 'cmd-test');
  });
});

test('home_language_mode：list/read/examples 走 language-mode，token 原样传', async () => {
  await withServer({}, async ({ client, names, requests }) => {
    assert.ok(names.includes('home_language_mode'), 'home_language_mode 必须注册');
    const result = await client.callTool({
      name: 'home_language_mode',
      arguments: { key: 'group:123', token: 'fixture-token', action: 'read', mode: 'sim', audience: 'owner' },
    });
    assert.equal(result.isError, undefined);
    const req = requests.find((r) => r.url.startsWith('/api/socialV2/language-mode'));
    assert.ok(req, '必须打到 language-mode');
    assert.equal(req.token, 'fixture-token');
    assert.equal(req.body.mode, 'sim');
    assert.equal(req.body.audience, 'owner');
    assert.equal(JSON.parse(textOf(result)).accepted.mode, 'sim');
  });
});
