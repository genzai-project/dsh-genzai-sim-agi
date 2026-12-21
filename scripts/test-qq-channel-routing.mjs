#!/usr/bin/env node
/**
 * P59-R11：`qq_*` 工具面的「令牌/会话 key → 通道 → 角色」路由。
 * 覆盖：
 *   ① 纯逻辑：单通道保持旧行为、多通道 key→通道、旧键多通道不猜、没有通道 → QQ_CHANNEL_NOT_SET、
 *      通道没连上 → QQ_CHANNEL_OFFLINE、手机徽标、发送类路径识别；
 *   ② 真实 bridge 进程 + 两个假 OneBot：A/B 各发各的；跨通道令牌 403；
 *      未知通道 key 409 + QQ_CHANNEL_NOT_SET，且**没有**从主通道发出去；
 *      GET 读接口同样被闸门拦住；通道状态只给打码 uin。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeSessionKey, parseSessionKey } from '../src/qq-key.js';
import {
  TOOL_CHANNEL_CODES, channelForToolKey, qqToolChannelGate, characterForToolKey,
  qqChannelBadge, isOutboundToolPath,
} from '../src/bridge/tool-channel.js';

const root = fileURLToPath(new URL('..', import.meta.url));
let count = 0;
function ok(cond, message) {
  count += 1;
  assert.ok(cond, message);
}
function eq(actual, expected, message) {
  count += 1;
  assert.deepEqual(actual, expected, message);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, { timeoutMs = 12000, intervalMs = 100 } = {}) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  return last;
}
function makeTemp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-route-'));
  if (!dir.startsWith(os.tmpdir() + path.sep + 'genzai-')) throw new Error(`临时目录越界：${dir}`);
  return dir;
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function channelOf({ uin, characterId = '', connected = true, httpUrl = '', wsUrl = '' } = {}) {
  return {
    uin,
    characterId,
    characterName: characterId,
    httpUrl,
    wsUrl,
    health: { connected },
  };
}

// ── 0. 纯逻辑 ──────────────────────────────────────────────────────────────
{
  eq(TOOL_CHANNEL_CODES.NOT_SET, 'QQ_CHANNEL_NOT_SET', '错误码 NOT_SET');
  eq(TOOL_CHANNEL_CODES.OFFLINE, 'QQ_CHANNEL_OFFLINE', '错误码 OFFLINE');

  const none = new Map();
  const single = new Map([['2714529612', channelOf({ uin: '2714529612', characterId: 'char-a' })]]);
  const multi = new Map([
    ['2714529612', channelOf({ uin: '2714529612', characterId: 'char-a' })],
    ['3999999999', channelOf({ uin: '3999999999', characterId: 'char-b' })],
  ]);

  // 不是 QQ 会话 key：不归通道闸门管。
  eq(channelForToolKey(multi, 'subsystem:main').reason, 'not-qq-key', 'subsystem key 不归闸门');
  ok(channelForToolKey(multi, 'subsystem:main').ok, 'subsystem key 放行');
  ok(qqToolChannelGate(multi, 'subsystem:main').ok, '子系统调用不被通道闸门拦');
  ok(channelForToolKey(none, 'qq:2714529612:group:1001').ok, '没有通道时保持旧行为');
  eq(channelForToolKey(none, 'qq:2714529612:group:1001').reason, 'no-channels', '无通道 reason');

  // 单通道：旧键/新键都命中唯一通道（单号零回归）。
  eq(channelForToolKey(single, 'qq:2714529612:group:1001').channel.uin, '2714529612', '单通道命中');
  eq(channelForToolKey(single, 'group:1001').channel.uin, '2714529612', '单通道旧键也命中');
  eq(channelForToolKey(single, 'qq:3999999999:group:2002').channel.uin, '2714529612', '单通道不按 key 换号（就是唯一那条）');
  ok(qqToolChannelGate(single, 'group:1001', { requireOnline: true }).ok, '单通道在线 ok');

  // 多通道：key → 对应通道，不猜。
  eq(channelForToolKey(multi, 'qq:2714529612:group:1001').channel.characterId, 'char-a', 'A key → A 通道');
  eq(channelForToolKey(multi, 'qq:3999999999:group:2002').channel.characterId, 'char-b', 'B key → B 通道');
  const legacyMulti = channelForToolKey(multi, 'group:1001');
  ok(!legacyMulti.ok, '多通道旧键被拒');
  eq(legacyMulti.code, 'QQ_CHANNEL_NOT_SET', '多通道旧键 → QQ_CHANNEL_NOT_SET');
  eq(legacyMulti.reason, 'legacy-multi', '多通道旧键 reason');
  const unknown = channelForToolKey(multi, 'qq:12345:group:999');
  ok(!unknown.ok, '多通道未知号被拒');
  eq(unknown.code, 'QQ_CHANNEL_NOT_SET', '未知号 → QQ_CHANNEL_NOT_SET');
  const unknownGate = qqToolChannelGate(multi, 'qq:12345:group:999');
  ok(!unknownGate.ok, '未知号闸门失败');
  eq(unknownGate.status, 409, '未知号 HTTP 409');
  ok(/不会自动改用别的号/.test(unknownGate.hint), '提示写明不改用别的号');
  ok(!JSON.stringify(unknownGate).includes('2714529612'), '错误里不带明文 uin');

  // 通道离线：发送/读都返回 QQ_CHANNEL_OFFLINE。
  const offline = new Map([
    ['2714529612', channelOf({ uin: '2714529612', characterId: 'char-a', connected: false })],
    ['3999999999', channelOf({ uin: '3999999999', characterId: 'char-b' })],
  ]);
  const offlineGate = qqToolChannelGate(offline, 'qq:2714529612:group:1001', { requireOnline: true });
  ok(!offlineGate.ok, '离线通道闸门失败');
  eq(offlineGate.code, 'QQ_CHANNEL_OFFLINE', '离线 → QQ_CHANNEL_OFFLINE');
  eq(offlineGate.status, 503, '离线 HTTP 503');
  ok(String(offlineGate.error).includes('2714****12'), '离线错误只写打码 uin');
  ok(!String(offlineGate.error).includes('2714529612'), '离线错误不带明文 uin');
  ok(qqToolChannelGate(offline, 'qq:2714529612:group:1001', { requireOnline: false }).ok, '不要求在线时放行');

  // 通道装配失败（端口冲突等）不能被当成「没有通道照旧发」。
  const blocked = qqToolChannelGate(none, 'qq:2714529612:group:1001', { channelBlockedCode: 'QQ_CHANNEL_PORT_CONFLICT' });
  ok(!blocked.ok, '装配失败时闸门失败');
  eq(blocked.code, 'QQ_CHANNEL_PORT_CONFLICT', '装配失败保留原始错误码');

  // 角色解析：通道绑定的角色优先；找不到角色也能给出 id。
  eq(characterForToolKey([{ id: 'char-a', name: 'A' }, { id: 'char-b', name: 'B' }], multi, 'qq:3999999999:group:2')?.id, 'char-b', 'key → 通道角色 B');
  eq(characterForToolKey([{ id: 'char-a', name: 'A' }], multi, 'qq:3999999999:group:2')?.id, 'char-b', '名册缺行仍返回通道角色 id');
  eq(characterForToolKey([], none, 'qq:2714529612:group:1'), null, '无通道时没有角色解析（由调用方回当前角色）');

  // 手机徽标 & 发送路径。
  eq(qqChannelBadge(null), null, '没有通道 → 没有徽标');
  eq(qqChannelBadge(channelOf({ uin: '2714529612', connected: true })), { connected: true, uinMasked: '2714****12' }, '徽标打码');
  eq(qqChannelBadge(channelOf({ uin: '2714529612', connected: false })).connected, false, '徽标离线');
  ok(isOutboundToolPath('/api/socialV2/send-message'), 'send-message 是发送类');
  ok(isOutboundToolPath('/api/socialV2/send-voice'), 'send-voice 是发送类');
  ok(isOutboundToolPath('/api/send/group'), '旧发送入口是发送类');
  ok(!isOutboundToolPath('/api/socialV2/prompt'), 'prompt 不是发送类');
  ok(!isOutboundToolPath('/api/socialV2/qq-note'), 'qq-note 不是发送类');

  // key 生成/解析一致（工具面传的是哪一种都能命中）。
  eq(parseSessionKey(makeSessionKey('3999999999', 'group', 2002))?.uin, '3999999999', '新键往返');
}

// ── 极简 OneBot WS / HTTP（只够桥接登录、心跳、发送）────────────────────────
function createWsServer({ port, token, uin }) {
  const clients = new Set();
  const accepted = [];
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  function frame(payload, opcode = 1) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    let header;
    if (body.length < 126) header = Buffer.from([0x80 | opcode, body.length]);
    else if (body.length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(body.length, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(body.length), 2); }
    return Buffer.concat([header, body]);
  }
  function send(client, text) { try { client.socket.write(frame(text)); } catch {} }
  function handleText(client, text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || !msg.action) return;
    let data = { message_id: Date.now() % 100000 };
    if (msg.action === 'get_login_info') data = { user_id: Number(uin), nickname: `bot-${uin.slice(-2)}` };
    else if (msg.action === 'get_status') data = { online: true, good: true };
    else if (msg.action === 'get_group_info') data = { group_name: 'route-test', member_count: 3 };
    else if (msg.action === 'get_group_member_info') data = { user_id: Number(msg.params?.user_id) || 0, card: 'friend', nickname: 'friend' };
    else if (msg.action === 'get_group_msg_history' || msg.action === 'get_friend_msg_history') data = { messages: [] };
    send(client, JSON.stringify({ status: 'ok', retcode: 0, data, echo: msg.echo }));
  }
  function drain(client) {
    while (client.buffer.length >= 2) {
      const b0 = client.buffer[0];
      const b1 = client.buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) { if (client.buffer.length < 4) return; len = client.buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (client.buffer.length < 10) return; len = Number(client.buffer.readBigUInt64BE(2)); offset = 10; }
      const maskLen = masked ? 4 : 0;
      if (client.buffer.length < offset + maskLen + len) return;
      const mask = masked ? client.buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(client.buffer.subarray(offset, offset + len));
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      client.buffer = client.buffer.subarray(offset + len);
      if (opcode === 1) handleText(client, payload.toString('utf8'));
      else if (opcode === 8) { send(client, Buffer.alloc(0)); try { client.socket.end(); } catch {} clients.delete(client); }
      else if (opcode === 9) { try { client.socket.write(frame(payload, 10)); } catch {} }
    }
  }
  server.on('upgrade', (req, socket) => {
    const got = String(new URL(req.url, 'http://127.0.0.1').searchParams.get('access_token') || '');
    accepted.push(got);
    if (got !== token) { try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.end(); } catch {} return; }
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
    const client = { socket, buffer: Buffer.alloc(0) };
    clients.add(client);
    socket.on('data', (chunk) => { client.buffer = Buffer.concat([client.buffer, chunk]); drain(client); });
    socket.on('close', () => clients.delete(client));
    socket.on('error', () => clients.delete(client));
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        port, clients, accepted,
        close: () => new Promise((done) => { for (const c of clients) { try { c.socket.destroy(); } catch {} } server.close(() => done()); }),
      });
    });
  });
}
function createHttpServer({ port, token, uin }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      requests.push({ path: pathname, auth: req.headers.authorization || '', body });
      let data = {};
      if (pathname === '/get_login_info') data = { user_id: Number(uin), nickname: `bot-${uin.slice(-2)}` };
      else if (pathname === '/get_status') data = { online: true, good: true };
      else if (pathname.startsWith('/send_')) data = { message_id: Date.now() % 100000 };
      else if (pathname === '/get_group_msg_history' || pathname === '/get_friend_msg_history') data = { messages: [] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ port, requests, close: () => new Promise((done) => server.close(done)) }));
  });
}
function writeOneBotConfig(home, uin, httpPort, wsPort, httpToken, wsToken) {
  const dir = path.join(home, 'config');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `onebot_${uin}.json`), JSON.stringify({
    networks: {
      httpServers: [{ host: '127.0.0.1', port: httpPort, accessToken: httpToken }],
      wsServers: [{ host: '127.0.0.1', port: wsPort, accessToken: wsToken }],
    },
  }, null, 2));
}
function writeCharacter(dataHome, id, name, account) {
  const dir = path.join(dataHome, 'characters', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'character.json'), JSON.stringify({ version: 1, id, name }));
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ version: 1, displayName: name, qq: { account } }));
  // 人格分层：每个角色一张卡 + 独立记忆卡，用来证明「B 通道读到的是 B 的人格」。
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'persona.md'), `# ${name}\n\n我是${name}，这是${name}的专属人格。\n`);
  fs.writeFileSync(path.join(dir, 'persona-daily.md'), `${name}的日常层。\n`);
  fs.writeFileSync(path.join(dir, 'persona-tone.md'), `${name}的语气。\n`);
  fs.writeFileSync(path.join(dir, 'memory', 'memory-card-prompt-qq.md'), `【记忆卡】${name}自己的记忆。\n`);
  return dir;
}

async function startBridge({ dataHome, dshHome, port }) {
  const child = spawn(process.execPath, [path.join(root, 'src', 'bridge.js')], {
    cwd: root, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, GENZAI_PROGRAM_ROOT: root, GENZAI_DATA_HOME: dataHome, DSH_HOME: dshHome },
  });
  let exited = null;
  child.on('exit', (code) => { exited = code ?? -1; });
  const logFile = path.join(dataHome, 'state', 'bridge.log');
  const logText = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  const status = async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
        headers: { 'x-console-token': 'test-console-token-1234567890' },
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch { return null; }
  };
  const ready = await waitFor(async () => (await status()) || null, { timeoutMs: 20000 });
  return {
    child, port, status, logText, ready,
    close: async () => {
      try { child.kill(); } catch {}
      await new Promise((resolve) => {
        if (exited !== null) return resolve();
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

// ── 1. 双通道真实 bridge：路由/错误码/不静默换通道 ─────────────────────────
{
  const tmp = makeTemp();
  const cleanups = [];
  let bridge = null;
  try {
    const dataHome = path.join(tmp, 'data');
    const dshHome = path.join(tmp, 'dsh');
    const snowHome = path.join(tmp, 'snow');
    fs.mkdirSync(path.join(dataHome, 'state'), { recursive: true });
    fs.mkdirSync(dshHome, { recursive: true });
    const uinA = '2714529612';
    const uinB = '3999999999';
    const gidA = '1001';
    const gidB = '2002';
    const owner = '999999999';
    const [httpA, httpB, wsA, wsB, consolePort] = await Promise.all([freePort(), freePort(), freePort(), freePort(), freePort()]);
    const httpTokenA = `h-${uinA}`;
    const httpTokenB = `h-${uinB}`;
    const wsTokenA = `w-${uinA}`;
    const wsTokenB = `w-${uinB}`;
    writeOneBotConfig(snowHome, uinA, httpA, wsA, httpTokenA, wsTokenA);
    writeOneBotConfig(snowHome, uinB, httpB, wsB, httpTokenB, wsTokenB);
    writeCharacter(dataHome, 'char-a', 'A角色', uinA);
    writeCharacter(dataHome, 'char-b', 'B角色', uinB);
    fs.writeFileSync(path.join(dataHome, 'characters', 'current.json'), JSON.stringify({ version: 1, id: 'char-a', name: 'A角色', epoch: 1, dir: path.join(dataHome, 'characters', 'char-a') }));
    fs.writeFileSync(path.join(dataHome, 'fleet.json'), JSON.stringify({
      version: 1, foregroundId: 'char-a', maxConcurrent: 3,
      characters: [{ id: 'char-a', name: 'A角色', enabled: true }, { id: 'char-b', name: 'B角色', enabled: true }],
    }));
    fs.writeFileSync(path.join(dataHome, 'state', 'social-v2.json'), JSON.stringify({
      paused: false,
      conversations: {
        [`qq:${uinA}:group:${gidA}`]: { agentToken: 'token-a-route', recentMessages: [], unread: [], wakeConfig: { mode: 'active', infinite: true, triggers: {} } },
        [`qq:${uinB}:group:${gidB}`]: { agentToken: 'token-b-route', recentMessages: [], unread: [], wakeConfig: { mode: 'active', infinite: true, triggers: {} } },
      },
    }, null, 2));
    fs.writeFileSync(path.join(dataHome, 'bridge.json'), JSON.stringify({
      ownerQQ: owner,
      allow: { groups: [gidA, gidB], private: [owner] },
      sendDelayMs: 0,
      consolePort,
      consoleToken: 'test-console-token-1234567890',
      snowluma: {
        homeDir: snowHome,
        httpUrl: `http://127.0.0.1:${httpA}`,
        accessToken: httpTokenA,
        wsUrl: `ws://127.0.0.1:${wsA}`,
        followDiscoveredEndpoint: false,
      },
      dsh: { baseUrl: 'http://127.0.0.1:1' },
      socialV2: {
        enabled: true, agentPreset: 'qq-chat-v2',
        history: { enabled: false }, sticker: { enabled: false },
        fishGuard: { enabled: false },
        context: { recentLimit: 20, unreadLimit: 20 },
        send: { burstEnabled: true },
        wake: { maxWakePerMinute: 0, maxWakePerHour: 0 },
      },
      biliBridge: { enabled: false },
    }, null, 2));

    const wsServerA = await createWsServer({ port: wsA, token: wsTokenA, uin: uinA });
    const wsServerB = await createWsServer({ port: wsB, token: wsTokenB, uin: uinB });
    const httpServerA = await createHttpServer({ port: httpA, token: httpTokenA, uin: uinA });
    const httpServerB = await createHttpServer({ port: httpB, token: httpTokenB, uin: uinB });
    cleanups.push(() => wsServerA.close(), () => wsServerB.close(), () => httpServerA.close(), () => httpServerB.close());

    bridge = await startBridge({ dataHome, dshHome, port: consolePort });
    cleanups.push(() => bridge.close());
    ok(Boolean(bridge.ready), '桥接控制台已就绪');
    if (!bridge.ready) throw new Error(`桥接未就绪；日志：\n${bridge.logText().slice(-3000)}`);
    await waitFor(() => wsServerA.clients.size > 0 && wsServerB.clients.size > 0, { timeoutMs: 10000 });

    const post = async (pathname, body, token) => {
      const res = await fetch(`http://127.0.0.1:${consolePort}${pathname}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': 'test-console-token-1234567890',
          'x-agent-call': '1',
          'x-agent-token': token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6000),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    const get = async (pathname, token) => {
      const res = await fetch(`http://127.0.0.1:${consolePort}${pathname}`, {
        headers: {
          'x-console-token': 'test-console-token-1234567890',
          'x-agent-call': '1',
          'x-agent-token': token,
        },
        signal: AbortSignal.timeout(6000),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    const keyA = `qq:${uinA}:group:${gidA}`;
    const keyB = `qq:${uinB}:group:${gidB}`;

    // 各发各的：token 与 key 属于同一条通道 → 200，且只打自己的 HTTP。
    const sendA = await post('/api/socialV2/send-burst', { key: keyA, messages: ['route A'] }, 'token-a-route');
    eq(sendA.status, 200, 'A 通道发送 200');
    eq(sendA.body.ok, true, 'A 通道发送 ok');
    const sendB = await post('/api/socialV2/send-burst', { key: keyB, messages: ['route B'] }, 'token-b-route');
    eq(sendB.status, 200, 'B 通道发送 200');
    eq(sendB.body.ok, true, 'B 通道发送 ok');
    const outA = await waitFor(() => httpServerA.requests.find((item) => item.path === '/send_group_msg' && item.body?.group_id === Number(gidA)), { timeoutMs: 5000 });
    const outB = await waitFor(() => httpServerB.requests.find((item) => item.path === '/send_group_msg' && item.body?.group_id === Number(gidB)), { timeoutMs: 5000 });
    ok(Boolean(outA), 'A 的 HTTP 收到 A 群');
    ok(Boolean(outB), 'B 的 HTTP 收到 B 群');
    ok(!httpServerA.requests.some((item) => item.body?.group_id === Number(gidB)), 'A 的 HTTP 没有 B 群');
    ok(!httpServerB.requests.some((item) => item.body?.group_id === Number(gidA)), 'B 的 HTTP 没有 A 群');

    // 跨通道令牌：A 的 token 打 B 的 key → 403（令牌绑定会话，不是管理端）。
    const cross = await post('/api/socialV2/send-burst', { key: keyB, messages: ['cross'] }, 'token-a-route');
    eq(cross.status, 403, 'A token 打 B key 403');
    ok(!httpServerB.requests.some((item) => item.path === '/send_group_msg' && String(item.body?.message?.[0]?.data?.text || '').includes('cross')), '跨通道消息没发出去');

    // 未知通道 key：409 + QQ_CHANNEL_NOT_SET，并且没有从主通道发出去。
    const unknownKey = 'qq:12345:group:999';
    const unknownSend = await post('/api/socialV2/send-burst', { key: unknownKey, messages: ['unknown'] }, 'token-a-route');
    eq(unknownSend.status, 409, '未知通道发送 409');
    eq(unknownSend.body.code, 'QQ_CHANNEL_NOT_SET', '未知通道发送 → QQ_CHANNEL_NOT_SET');
    ok(!httpServerA.requests.some((item) => item.path === '/send_group_msg' && item.body?.group_id === 999), '未知通道没有用主通道发出去');
    ok(!JSON.stringify(unknownSend.body).includes(uinA), '未知通道错误不带明文 uin');

    // GET 读接口同样被闸门拦住（多通道没有一个「默认通道」可用）。
    const promptUnknown = await get(`/api/socialV2/prompt?key=${encodeURIComponent(unknownKey)}`, 'token-a-route');
    eq(promptUnknown.status, 409, 'GET prompt 未知通道 409');
    eq(promptUnknown.body.code, 'QQ_CHANNEL_NOT_SET', 'GET prompt 未知通道错误码');
    // 旧格式 key（没有 uin）：多通道下不能猜属于哪个号。
    const promptLegacy = await get(`/api/socialV2/prompt?key=${encodeURIComponent(`group:${gidA}`)}`, 'token-a-route');
    eq(promptLegacy.status, 409, 'GET prompt 旧键 409');
    eq(promptLegacy.body.code, 'QQ_CHANNEL_NOT_SET', '旧键 → QQ_CHANNEL_NOT_SET');

    // 正常读大键：B 的 agent 读 B 通道的 prompt，拿到的是 B 的角色/记忆卡（人格按通道）。
    const promptB = await get(`/api/socialV2/prompt?key=${encodeURIComponent(keyB)}&mode=full`, 'token-b-route');
    eq(promptB.status, 200, 'B prompt 200');
    ok(Boolean(promptB.body?.ok), 'B prompt ok');
    eq(promptB.body?.role?.name, 'B角色', 'B 通道的角色名是 B');
    ok(String(promptB.body?.role?.hint || '').includes('B角色'), 'B 的提示里出现 B 角色');
    ok(!String(promptB.body?.role?.hint || '').includes('A角色'), 'B 的提示里没有 A 角色');
    ok(String(promptB.body?.self?.line || '').includes('bot-99'), 'B 的自我身份是 B 号昵称');
    ok(!String(promptB.body?.self?.line || '').includes('bot-12'), 'B 的自我身份不是 A 号昵称');
    eq(promptB.body?.self?.userId, uinB, 'B 的自我身份 QQ 号是 B');
    const promptA = await get(`/api/socialV2/prompt?key=${encodeURIComponent(keyA)}&mode=full`, 'token-a-route');
    eq(promptA.body?.role?.name, 'A角色', 'A 通道的角色名是 A');
    ok(String(promptA.body?.role?.hint || '').includes('A角色'), 'A 的提示里出现 A 角色');

    // /api/status 的通道形状（R10 不变）：两条、打码、无明文 uin/token。
    const status = await bridge.status();
    const rows = Array.isArray(status?.snowluma?.channels) ? status.snowluma.channels : [];
    eq(rows.length, 2, '状态接口两条通道');
    ok(rows.every((row) => /^\d{4}\*{4}\d{2}$/.test(String(row.uinMasked || ''))), '通道 uin 打码');
    ok(rows.some((row) => row.characterId === 'char-a' && row.connected === true), 'A 通道在线');
    ok(rows.some((row) => row.characterId === 'char-b' && row.connected === true), 'B 通道在线');
    const statusText = JSON.stringify(status?.snowluma || {});
    ok(!statusText.includes(uinA) && !statusText.includes(uinB), '状态接口没有明文 uin');
    ok(!statusText.includes(wsTokenA) && !statusText.includes(wsTokenB), '状态接口没有 WS token');
  } finally {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 2. 单通道：旧行为不变（旧键照发、旧键仍读）───────────────────────────────
{
  const tmp = makeTemp();
  const cleanups = [];
  let bridge = null;
  try {
    const dataHome = path.join(tmp, 'data');
    const dshHome = path.join(tmp, 'dsh');
    const snowHome = path.join(tmp, 'snow');
    fs.mkdirSync(path.join(dataHome, 'state'), { recursive: true });
    fs.mkdirSync(dshHome, { recursive: true });
    const uin = '2714529612';
    const gid = '1001';
    const owner = '999999999';
    const [httpPort, wsPort, consolePort] = await Promise.all([freePort(), freePort(), freePort()]);
    const httpToken = `h-${uin}`;
    const wsToken = `w-${uin}`;
    writeOneBotConfig(snowHome, uin, httpPort, wsPort, httpToken, wsToken);
    // 老用户：没有 profile.qq.account，只有 SnowLuma 一个号 → 单通道 legacy 映射给当前角色。
    const dir = path.join(dataHome, 'characters', 'char-a');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'character.json'), JSON.stringify({ version: 1, id: 'char-a', name: 'A角色' }));
    fs.writeFileSync(path.join(dataHome, 'characters', 'current.json'), JSON.stringify({ version: 1, id: 'char-a', name: 'A角色', epoch: 1, dir }));
    fs.writeFileSync(path.join(dataHome, 'state', 'social-v2.json'), JSON.stringify({
      paused: false,
      conversations: {
        [`qq:${uin}:group:${gid}`]: { agentToken: 'token-solo', recentMessages: [], unread: [], wakeConfig: { mode: 'active', infinite: true, triggers: {} } },
      },
    }, null, 2));
    fs.writeFileSync(path.join(dataHome, 'bridge.json'), JSON.stringify({
      ownerQQ: owner,
      allow: { groups: [gid], private: [owner] },
      sendDelayMs: 0,
      consolePort,
      consoleToken: 'test-console-token-1234567890',
      snowluma: { homeDir: snowHome, httpUrl: `http://127.0.0.1:${httpPort}`, accessToken: httpToken, wsUrl: `ws://127.0.0.1:${wsPort}`, followDiscoveredEndpoint: false },
      dsh: { baseUrl: 'http://127.0.0.1:1' },
      socialV2: { enabled: true, agentPreset: 'qq-chat-v2', history: { enabled: false }, sticker: { enabled: false }, fishGuard: { enabled: false }, context: { recentLimit: 10, unreadLimit: 10 } },
      biliBridge: { enabled: false },
    }, null, 2));
    const wsServer = await createWsServer({ port: wsPort, token: wsToken, uin });
    const httpServer = await createHttpServer({ port: httpPort, token: httpToken, uin });
    cleanups.push(() => wsServer.close(), () => httpServer.close());
    bridge = await startBridge({ dataHome, dshHome, port: consolePort });
    cleanups.push(() => bridge.close());
    ok(Boolean(bridge.ready), '单号桥接已就绪');
    if (!bridge.ready) throw new Error(`单号桥接未就绪；日志：\n${bridge.logText().slice(-3000)}`);
    const post = async (pathname, body) => {
      const res = await fetch(`http://127.0.0.1:${consolePort}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': 'test-console-token-1234567890', 'x-agent-call': '1', 'x-agent-token': 'token-solo' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6000),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    // 旧键（没有 uin）在单号下仍照发，不返回 QQ_CHANNEL_NOT_SET。
    const legacyKey = `group:${gid}`;
    const sent = await post('/api/socialV2/send-burst', { key: legacyKey, messages: ['legacy solo'] });
    eq(sent.status, 200, '单号旧键发送 200');
    eq(sent.body.ok, true, '单号旧键发送 ok');
    const out = await waitFor(() => httpServer.requests.find((item) => item.path === '/send_group_msg' && item.body?.group_id === Number(gid)), { timeoutMs: 5000 });
    ok(Boolean(out), '单号旧键仍然发到自己的号');
    // 新键单号也照发。
    const newKey = `qq:${uin}:group:${gid}`;
    const sentNew = await post('/api/socialV2/send-burst', { key: newKey, messages: ['new solo'] });
    eq(sentNew.status, 200, '单号新键发送 200');
    const status = await bridge.status();
    const rows = Array.isArray(status?.snowluma?.channels) ? status.snowluma.channels : [];
    eq(rows.length, 1, '单号状态一条通道');
    eq(rows[0]?.source, 'legacy', '单号是 legacy 映射');
    eq(rows[0]?.primary, true, '单号是主通道');
  } finally {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`✅ test-qq-channel-routing：${count} 项通过`);
