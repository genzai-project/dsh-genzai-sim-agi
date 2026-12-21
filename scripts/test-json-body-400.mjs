// S7 回归：POST 非法 JSON 统一 400（不把 JSON.parse 抛成 500）。
import assert from 'node:assert/strict';
import { readJsonObject } from '../src/bridge/json-body.js';
import { createMemoryCardRoutes } from '../src/bridge/routes/memory-card.js';

// 1) 纯逻辑：字符串/对象/空 body/非法 JSON/数组
assert.deepEqual(await readJsonObject(async () => '{"a":1}'), { a: 1 });
assert.deepEqual(await readJsonObject(async () => ({ a: 1 })), { a: 1 }, '已解析对象直接返回（桥接 readBody）');
assert.deepEqual(await readJsonObject(async () => ''), {}, '空 body = {}');
for (const bad of ['{bad', '[1,2]', 'null', '123']) {
  await assert.rejects(
    readJsonObject(async () => bad),
    (error) => error?.statusCode === 400 && error?.code === 'INVALID_JSON',
    `非法/非对象 body 必须 400：${bad}`,
  );
}

// 2) 真实路由：桥接 memory-card 端点（readBody 返回对象或字符串都可）
{
  const calls = [];
  const routes = createMemoryCardRoutes({
    getCfg: () => ({ ownerQQ: '12345' }),
    readBody: async () => '{"level":1,"percent":80,"chars":800,"maxChars":1000}',
    memoryCardNotifyAt: new Map(),
    getBot: () => ({ sendPrivateMessage: async () => ({ message_id: 1 }) }),
    withTimeout: async (p) => p,
    text: (s) => s, escapeCqText: (s) => s, SEND_TIMEOUT_MS: 1000,
    log: () => {}, auditOwner: () => {},
  });
  const sendJson = (body, status = 200) => calls.push({ body, status });
  await routes.notify({ body: 'x' }, {}, { pathname: '/api/memory-card/notify', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(calls.at(-1).status, 200, '合法 JSON 应正常处理');
  assert.equal(calls.at(-1).body.ok, true);

  const badRoutes = createMemoryCardRoutes({
    getCfg: () => ({ ownerQQ: '12345' }),
    readBody: async () => '{oops',
    memoryCardNotifyAt: new Map(),
    getBot: () => ({ sendPrivateMessage: async () => ({ message_id: 1 }) }),
    withTimeout: async (p) => p,
    text: (s) => s, escapeCqText: (s) => s, SEND_TIMEOUT_MS: 1000,
    log: () => {}, auditOwner: () => {},
  });
  await assert.rejects(
    badRoutes.notify({ body: 'x' }, {}, { pathname: '/api/memory-card/notify', searchParams: new URLSearchParams() }, () => {}),
    (error) => error?.statusCode === 400 && error?.code === 'INVALID_JSON',
    '非法 JSON 必须抛 400（由控制台兜底转成响应）',
  );
}

console.log('json-body 400 tests OK');
