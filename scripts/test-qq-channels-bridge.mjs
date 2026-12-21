#!/usr/bin/env node
/**
 * P59-R10：桥接多通道（真实 bridge 进程 + 两个假 OneBot WS + 两个假 HTTP）。
 * 覆盖：双通道入站不串、出站各走各的 HTTP、旧键迁移+备份、事务/状态按 qq:<uin> 键、
 *       单号旧键仍可解析、端口冲突不起客户端、状态接口每通道打码。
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
import { parseSessionKey, makeSessionKey, sessionKind, canonicalSessionKey } from '../src/qq-key.js';
import {
  migrateSessionsDoc, migrateSocialV2Doc, migrateOutboxDoc, runChannelKeyMigration,
} from '../src/bridge/channel-migration.js';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-bridge-'));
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

// ── 极简 OneBot WebSocket 服务（只看 test 需要的帧） ─────────────────────────
function createWsServer({ port, token, uin, onAction = null }) {
  const clients = new Set();
  const received = [];
  const acceptedTokens = [];
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });

  function frame(payload, opcode = 1) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    let header;
    if (body.length < 126) {
      header = Buffer.from([0x80 | opcode, body.length]);
    } else if (body.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(body.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(body.length), 2);
    }
    return Buffer.concat([header, body]);
  }
  function send(client, payload, opcode = 1) {
    try { client.socket.write(frame(payload, opcode)); } catch {}
  }
  function sendJson(client, value) { send(client, JSON.stringify(value)); }
  function broadcast(event) {
    for (const client of clients) sendJson(client, event);
  }
  function handleText(client, text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    received.push(msg);
    if (onAction) { try { onAction(msg); } catch {} }
    if (!msg || !msg.action) return;
    let data = { message_id: Date.now() % 100000 };
    if (msg.action === 'get_login_info') data = { user_id: Number(uin), nickname: uin === 2714529612 ? 'bot-one' : 'bot-two' };
    else if (msg.action === 'get_status') data = { online: true, good: true };
    else if (msg.action === 'get_group_info') data = { group_name: '测试群', member_count: 3 };
    else if (msg.action === 'get_group_member_info') data = { user_id: Number(msg.params?.user_id) || 0, card: 'friend', nickname: 'friend' };
    else if (msg.action === 'get_group_msg_history' || msg.action === 'get_friend_msg_history') data = { messages: [] };
    else if (msg.action === 'get_msg') data = { message_id: msg.params?.message_id ?? 1, message: [] };
    sendJson(client, { status: 'ok', retcode: 0, data, echo: msg.echo });
  }
  function drain(client) {
    while (client.buffer.length >= 2) {
      const b0 = client.buffer[0];
      const b1 = client.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (client.buffer.length < 4) return;
        len = client.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (client.buffer.length < 10) return;
        len = Number(client.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (client.buffer.length < offset + maskLen + len) return;
      const mask = masked ? client.buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(client.buffer.subarray(offset, offset + len));
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      client.buffer = client.buffer.subarray(offset + len);
      if (opcode === 1) handleText(client, payload.toString('utf8'));
      else if (opcode === 8) { send(client, Buffer.alloc(0), 8); try { client.socket.end(); } catch {} clients.delete(client); }
      else if (opcode === 9) send(client, payload, 10);
      else if (opcode === 10) { /* pong */ }
      if (!fin) { /* 本测试不拆包 */ }
    }
  }
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const got = String(url.searchParams.get('access_token') || '');
    acceptedTokens.push(got);
    if (got !== token) {
      try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.end(); } catch {}
      return;
    }
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '', '',
    ].join('\r\n'));
    const client = { socket, buffer: Buffer.alloc(0) };
    clients.add(client);
    socket.on('data', (chunk) => {
      client.buffer = Buffer.concat([client.buffer, chunk]);
      drain(client);
    });
    socket.on('close', () => clients.delete(client));
    socket.on('error', () => clients.delete(client));
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        port, clients, received, acceptedTokens, broadcast,
        close: () => new Promise((done) => {
          for (const client of clients) { try { client.socket.destroy(); } catch {} }
          server.close(() => done());
        }),
      });
    });
  });
}

// ── 极简 OneBot HTTP 服务 ────────────────────────────────────────────────────
function createHttpServer({ port, token, uin }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      requests.push({ method: req.method, path: new URL(req.url, 'http://127.0.0.1').pathname, auth: req.headers.authorization || '', body });
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      let data = {};
      if (pathname === '/get_login_info') data = { user_id: Number(uin), nickname: uin === 2714529612 ? 'bot-one' : 'bot-two' };
      else if (pathname === '/get_status') data = { online: true, good: true };
      else if (pathname === '/get_group_info') data = { group_name: '测试群', member_count: 3 };
      else if (pathname === '/get_group_member_info') data = { user_id: Number(body.user_id) || 0, card: 'friend', nickname: 'friend' };
      else if (pathname === '/get_group_msg_history' || pathname === '/get_friend_msg_history') data = { messages: [] };
      else if (pathname.startsWith('/send_')) data = { message_id: Date.now() % 100000 };
      else if (pathname === '/get_msg') data = { message_id: body.message_id ?? 1, message: [] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ port, requests, close: () => new Promise((done) => server.close(done)) });
    });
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
  return dir;
}
function writeBridgeConfig(dataHome, cfg) {
  fs.mkdirSync(dataHome, { recursive: true });
  fs.writeFileSync(path.join(dataHome, 'bridge.json'), JSON.stringify(cfg, null, 2));
}

async function startBridge({ dataHome, dshHome, port }) {
  const child = spawn(process.execPath, [path.join(root, 'src', 'bridge.js')], {
    cwd: root,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      GENZAI_PROGRAM_ROOT: root,
      GENZAI_DATA_HOME: dataHome,
      DSH_HOME: dshHome,
    },
  });
  let exited = null;
  child.on('exit', (code) => { exited = code ?? -1; });
  const logFile = path.join(dataHome, 'state', 'bridge.log');
  const logText = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  const status = async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
        headers: { 'x-console-token': 'test-console-token-1234567890' },
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch { return null; }
  };
  const ready = await waitFor(async () => (await status()) || null, { timeoutMs: 15000 });
  return {
    child, port, status, logText, exited: () => exited,
    close: async () => {
      try { child.kill(); } catch {}
      await new Promise((resolve) => {
        if (exited !== null) return resolve();
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    },
    ready,
  };
}

// ── 0. 纯 key/迁移：旧键仍可读、迁移幂等、坏文件不动 ───────────────────────
{
  eq(parseSessionKey('group:1001')?.legacy, true, '旧键可解析');
  eq(parseSessionKey('group:1001')?.id, '1001', '旧键 id');
  eq(parseSessionKey('qq:2714529612:group:1001')?.uin, '2714529612', '新键 uin');
  eq(sessionKind('qq:2714529612:private:999999999'), 'private', '新键 kind');
  eq(makeSessionKey('2714529612', 'group', '001001'), 'qq:2714529612:group:1001', '新键去前导零');
  eq(makeSessionKey('', 'group', '1001'), 'group:1001', '没有 uin 回旧键');
  eq(canonicalSessionKey('group:1001', '2714529612'), 'qq:2714529612:group:1001', '旧键按主通道规范化');
  eq(canonicalSessionKey('private:999999999', ''), 'private:999999999', '没有主通道保持旧键');

  const sessions = migrateSessionsDoc({
    sessions: { 'group:1001': 'sess-a', 'private:999999999': 'sess-p', 'qq:3999999999:group:2002': 'sess-b' },
    sessionPolicies: { 'group:1001': '["reserved2","qq-chat-v2",null]' },
  }, '2714529612');
  ok(sessions.changed, 'sessions 有旧键会改');
  eq(sessions.stats.changed, 3, 'sessions 纯函数迁 3 个键（2 会话 + 1 策略）');
  eq(sessions.doc.sessions['qq:2714529612:group:1001'], 'sess-a', 'sessions 旧键值跟着走');
  eq(sessions.doc.sessions['qq:2714529612:private:999999999'], 'sess-p', '私聊旧键值跟着走');
  ok(!('group:1001' in sessions.doc.sessions), 'sessions 旧键删除');
  eq(sessions.doc.sessions['qq:3999999999:group:2002'], 'sess-b', '别的号的新键不动');
  eq(sessions.doc.sessionPolicies['qq:2714529612:group:1001'], '["reserved2","qq-chat-v2",null]', 'sessionPolicies 跟着迁');

  const social = migrateSocialV2Doc({
    paused: false,
    conversations: { 'group:1001': { agentToken: 'legacy-token-a', unread: [{ seq: 1 }] } },
  }, '2714529612');
  ok(social.changed, 'social-v2 有旧键会改');
  eq(social.doc.conversations['qq:2714529612:group:1001'].agentToken, 'legacy-token-a', 'agentToken 保留');
  eq(social.doc.conversations['qq:2714529612:group:1001'].unread.length, 1, '未读保留');
  ok(!('group:1001' in social.doc.conversations), 'social-v2 旧键删除');

  const outbox = migrateOutboxDoc([
    { kind: 'group', id: '1001', text: 'pending' },
    { kind: 'private', id: '999999999', text: 'has uin', uin: '3999999999' },
  ], '2714529612');
  ok(outbox.changed, 'outbox 旧条目补 uin');
  eq(outbox.doc[0].uin, '2714529612', 'outbox 旧条目归主通道');
  eq(outbox.doc[1].uin, '3999999999', 'outbox 已有 uin 不改');

  const tmp = makeTemp();
  try {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'sessions.json'), JSON.stringify({ sessions: { 'group:1001': 'sess-a' }, sessionPolicies: { 'group:1001': 'p' } }));
    fs.writeFileSync(path.join(stateDir, 'social-v2.json'), JSON.stringify({ paused: false, conversations: { 'group:1001': { agentToken: 't', recentMessages: [] } } }));
    fs.writeFileSync(path.join(stateDir, 'outbox.json'), JSON.stringify([{ kind: 'group', id: '1001', text: 'x' }]));
    fs.writeFileSync(path.join(stateDir, 'initial-prompts.json'), JSON.stringify({ 'group:1001': { text: 'hi' } }));
    fs.writeFileSync(path.join(stateDir, 'corrupt.json'), '{ bad');

    const first = runChannelKeyMigration({ stateDir, primaryUin: '2714529612' });
    ok(first.ok, '迁移返回 ok');
    ok(first.files.find((item) => item.name === 'sessions.json')?.changed, 'sessions 改了');
    eq(first.files.find((item) => item.name === 'sessions.json')?.stats.changed, 2, 'sessions 迁 2 个键（1 会话 + 1 策略）');
    eq(first.files.find((item) => item.name === 'social-v2.json')?.stats.changed, 1, 'social-v2 迁 1 个键');
    eq(first.files.find((item) => item.name === 'outbox.json')?.stats.changed, 1, 'outbox 迁 1 条');
    eq(first.files.find((item) => item.name === 'initial-prompts.json')?.stats.changed, 1, 'initial-prompts 迁 1 个键');
    ok(first.files.find((item) => item.name === 'social-v2.json')?.changed, 'social-v2 改了');
    ok(first.files.find((item) => item.name === 'outbox.json')?.changed, 'outbox 改了');
    ok(first.files.find((item) => item.name === 'initial-prompts.json')?.changed, 'initial-prompts 改了');
    ok(fs.existsSync(path.join(stateDir, 'backups')), '备份目录存在');
    const backups = fs.readdirSync(path.join(stateDir, 'backups'));
    ok(backups.some((name) => name.startsWith('sessions.json.bak-')), 'sessions 备份存在');
    ok(backups.some((name) => name.startsWith('social-v2.json.bak-')), 'social-v2 备份存在');
    const backupSessions = JSON.parse(fs.readFileSync(path.join(stateDir, 'backups', backups.find((name) => name.startsWith('sessions.json.bak-'))), 'utf8'));
    eq(backupSessions.sessions['group:1001'], 'sess-a', '备份保留旧键');
    const migratedSessions = JSON.parse(fs.readFileSync(path.join(stateDir, 'sessions.json'), 'utf8'));
    eq(migratedSessions.sessions['qq:2714529612:group:1001'], 'sess-a', '迁移后新键值正确');
    const migratedPrompts = JSON.parse(fs.readFileSync(path.join(stateDir, 'initial-prompts.json'), 'utf8'));
    eq(migratedPrompts['qq:2714529612:group:1001'].text, 'hi', 'initial-prompts 跟着迁');

    const second = runChannelKeyMigration({ stateDir, primaryUin: '2714529612' });
    ok(second.ok, '第二次迁移 ok');
    ok(second.files.every((item) => !item.changed), '第二次迁移不改（幂等）');
    eq(second.files.find((item) => item.name === 'sessions.json')?.changed, false, '第二次 sessions 不改');
    eq(second.files.find((item) => item.name === 'social-v2.json')?.changed, false, '第二次 social-v2 不改');
    eq(second.files.find((item) => item.name === 'outbox.json')?.changed, false, '第二次 outbox 不改');
    eq(fs.readdirSync(path.join(stateDir, 'backups')).length, backups.length, '第二次不新增备份');

    const corruptBefore = fs.readFileSync(path.join(stateDir, 'corrupt.json'), 'utf8');
    runChannelKeyMigration({ stateDir, primaryUin: '2714529612' });
    eq(fs.readFileSync(path.join(stateDir, 'corrupt.json'), 'utf8'), corruptBefore, '坏文件不动');

    const skipped = runChannelKeyMigration({ stateDir, primaryUin: '' });
    eq(skipped.skipped, 'no-primary-uin', '没有主通道不迁移');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 1. 双通道端到端 ─────────────────────────────────────────────────────────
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
    writeCharacter(dataHome, 'char-a', 'A', uinA);
    writeCharacter(dataHome, 'char-b', 'B', uinB);
    fs.writeFileSync(path.join(dataHome, 'characters', 'current.json'), JSON.stringify({ version: 1, id: 'char-a', name: 'A', epoch: 1, dir: path.join(dataHome, 'characters', 'char-a') }));

    // 旧键夹具：A 的会话/二代状态/outbox；桥接启动时应迁移并备份。
    fs.writeFileSync(path.join(dataHome, 'state', 'sessions.json'), JSON.stringify({
      version: 1,
      sessions: { 'group:1001': 'sess-a-old', 'private:999999999': 'sess-owner-old' },
      sessionPolicies: { 'group:1001': '["reserved2","qq-chat-v2",null]' },
    }, null, 2));
    fs.writeFileSync(path.join(dataHome, 'state', 'social-v2.json'), JSON.stringify({
      paused: false,
      conversations: {
        'group:1001': { agentToken: 'legacy-token-a', bootstrapSent: true, recentMessages: [], unread: [], wakeConfig: { mode: 'active', triggers: {} } },
      },
    }, null, 2));
    fs.writeFileSync(path.join(dataHome, 'state', 'outbox.json'), JSON.stringify([{ kind: 'group', id: '1001', text: 'old-pending', at: Date.now() }], null, 2));
    // initial-prompts 不被 DSH 健康检查/会话退役改动，最适合验证「旧键迁移 + 备份」本身。
    fs.writeFileSync(path.join(dataHome, 'state', 'initial-prompts.json'), JSON.stringify({
      'group:1001': { text: 'legacy prompt', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
    }, null, 2));

    writeBridgeConfig(dataHome, {
      ownerQQ: owner,
      allow: { groups: [gidA, gidB], private: [owner] },
      allowAllWhenEmpty: false,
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
        enabled: true,
        agentPreset: 'qq-chat-v2',
        history: { enabled: false },
        sticker: { enabled: false },
        fishGuard: { enabled: false },
        context: { recentLimit: 20, unreadLimit: 20 },
        send: { burstEnabled: true },
      },
      biliBridge: { enabled: false },
    });

    const wsServerA = await createWsServer({ port: wsA, token: wsTokenA, uin: uinA });
    const wsServerB = await createWsServer({ port: wsB, token: wsTokenB, uin: uinB });
    const httpServerA = await createHttpServer({ port: httpA, token: httpTokenA, uin: uinA });
    const httpServerB = await createHttpServer({ port: httpB, token: httpTokenB, uin: uinB });
    cleanups.push(() => wsServerA.close(), () => wsServerB.close(), () => httpServerA.close(), () => httpServerB.close());

    bridge = await startBridge({ dataHome, dshHome, port: consolePort });
    cleanups.push(() => bridge.close());
    ok(Boolean(bridge.ready), '桥接控制台已就绪');
    if (!bridge.ready) throw new Error(`桥接未就绪；日志：\n${bridge.logText().slice(-3000)}`);

    // WS token 各自校验：两个服务都能看到自己的 token。
    await waitFor(() => wsServerA.clients.size > 0 && wsServerB.clients.size > 0, { timeoutMs: 10000 });
    eq(wsServerA.clients.size, 1, 'A 号 WS 已连');
    eq(wsServerB.clients.size, 1, 'B 号 WS 已连');
    ok(wsServerA.acceptedTokens.includes(wsTokenA), 'A 用 A 的 WS token');
    ok(wsServerB.acceptedTokens.includes(wsTokenB), 'B 用 B 的 WS token');
    ok(!wsServerA.acceptedTokens.includes(wsTokenB), 'A 的 WS 服务没收到 B token');
    ok(!wsServerB.acceptedTokens.includes(wsTokenA), 'B 的 WS 服务没收到 A token');
    ok(String(bridge.logText()).includes('[channels] 通道 2 个'), '桥接日志显示两条通道');
    ok(String(bridge.logText()).includes('2714****12') && String(bridge.logText()).includes('3999****99'), '日志里 uin 已打码');
    // 2026-12-09 P60-R3-prep：握手后取登录信息是异步的（桥接在 WS open 之后另行走 HTTP get_login_info）。
    // 原来在「WS 已连」后立刻断言，机器一忙就红，且红的通道随机（实测 A/B 都会中）。
    // 改成等到两条通道都取到登录信息再断言；断言文案不变。
    await waitFor(
      () => wsServerA.received.some((item) => item.action === 'get_login_info')
        && wsServerB.received.some((item) => item.action === 'get_login_info'),
      { timeoutMs: 8000 },
    );
    const loginActionsA = wsServerA.received.filter((item) => item.action === 'get_login_info');
    const loginActionsB = wsServerB.received.filter((item) => item.action === 'get_login_info');
    ok(loginActionsA.length >= 1, 'A 通道握手后取登录信息');
    ok(loginActionsB.length >= 1, 'B 通道握手后取登录信息');

    // 旧键迁移（真实桥接启动时执行）：新键 + 备份 + 值保留。
    // 注意：sessions.json 会被 DSH 健康检查（本测试没有 DSH）退役清空，所以这里用
    // initial-prompts.json 验证最终文件，用备份内容验证 sessions 迁移前的旧键。
    const migratedPrompts = await waitFor(() => {
      try {
        const doc = JSON.parse(fs.readFileSync(path.join(dataHome, 'state', 'initial-prompts.json'), 'utf8'));
        return doc[`qq:${uinA}:group:${gidA}`]?.text === 'legacy prompt' ? doc : null;
      } catch { return null; }
    }, { timeoutMs: 8000 });
    ok(Boolean(migratedPrompts), 'initial-prompts 旧键已迁到 qq:<uin>:group');
    ok(!migratedPrompts?.[`group:${gidA}`], 'initial-prompts 旧键删除');
    const backupNames = fs.readdirSync(path.join(dataHome, 'state', 'backups'));
    ok(backupNames.some((name) => name.startsWith('sessions.json.bak-')), 'sessions 迁移前有备份');
    ok(backupNames.some((name) => name.startsWith('social-v2.json.bak-')), 'social-v2 迁移前有备份');
    ok(backupNames.some((name) => name.startsWith('initial-prompts.json.bak-')), 'initial-prompts 迁移前有备份');
    const sessionsBackup = JSON.parse(fs.readFileSync(path.join(dataHome, 'state', 'backups', backupNames.find((name) => name.startsWith('sessions.json.bak-'))), 'utf8'));
    eq(sessionsBackup.sessions?.[`group:${gidA}`], 'sess-a-old', 'sessions 备份保留旧键与值');
    eq(sessionsBackup.sessions?.[`private:${owner}`], 'sess-owner-old', 'sessions 私聊旧键也备份');
    ok(String(bridge.logText()).includes('会话键迁移 sessions.json'), '日志记录 sessions 迁移条数');
    ok(String(bridge.logText()).includes('3 个旧键'), '日志记录 3 个旧键（sessions）');

    // 入站：A 群消息只进 A 的 key，B 只进 B 的 key。
    wsServerA.broadcast({
      post_type: 'message', message_type: 'group', sub_type: 'normal', self_id: Number(uinA),
      group_id: Number(gidA), user_id: 777, message_id: 9001, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text: 'hello A' } }],
      sender: { user_id: 777, nickname: 'friend' },
    });
    wsServerB.broadcast({
      post_type: 'message', message_type: 'group', sub_type: 'normal', self_id: Number(uinB),
      group_id: Number(gidB), user_id: 778, message_id: 9002, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text: 'hello B' } }],
      sender: { user_id: 778, nickname: 'friend' },
    });
    const bothStates = await waitFor(() => {
      try {
        const doc = JSON.parse(fs.readFileSync(path.join(dataHome, 'state', 'social-v2.json'), 'utf8'));
        return doc.conversations?.[`qq:${uinA}:group:${gidA}`] && doc.conversations?.[`qq:${uinB}:group:${gidB}`] ? doc : null;
      } catch { return null; }
    }, { timeoutMs: 10000 });
    ok(Boolean(bothStates), 'A/B 两个新键都写进了 social-v2');
    eq(bothStates?.conversations?.[`qq:${uinA}:group:${gidA}`]?.unread?.length, 1, 'A 未读 1 条');
    eq(bothStates?.conversations?.[`qq:${uinB}:group:${gidB}`]?.unread?.length, 1, 'B 未读 1 条');
    ok(!bothStates?.conversations?.[`qq:${uinA}:group:${gidB}`], 'A 号下没有 B 群');
    ok(!bothStates?.conversations?.[`qq:${uinB}:group:${gidA}`], 'B 号下没有 A 群');
    ok(!Object.keys(bothStates?.conversations || {}).some((key) => key.startsWith('group:') || key.startsWith('private:')), 'social-v2 没有旧格式键');
    ok(Object.keys(bothStates?.conversations || {}).every((key) => key.startsWith('qq:')), 'social-v2 全部是 qq:<uin>: 键');
    eq(bothStates?.conversations?.[`qq:${uinA}:group:${gidA}`]?.agentToken, 'legacy-token-a', '旧键里的 agentToken 原样保留');
    eq(bothStates?.conversations?.[`qq:${uinA}:group:${gidA}`]?.recentMessages?.[0]?.text, 'hello A', 'A 最近消息正文正确');
    eq(bothStates?.conversations?.[`qq:${uinB}:group:${gidB}`]?.recentMessages?.[0]?.text, 'hello B', 'B 最近消息正文正确');
    ok(!JSON.stringify(bothStates).includes('2714529612:group:2002'), '没有把 B 群写到 A 号');
    const tokenA = String(bothStates?.conversations?.[`qq:${uinA}:group:${gidA}`]?.agentToken || '');
    const tokenB = String(bothStates?.conversations?.[`qq:${uinB}:group:${gidB}`]?.agentToken || '');
    if (!tokenA || !tokenB) {
      console.error('--- bothStates ---\n', JSON.stringify(bothStates, null, 2).slice(0, 4000));
      console.error('--- bridge.log tail ---\n', bridge.logText().slice(-2500));
    }
    ok(tokenA.length > 0, 'A 会话 token 存在');
    ok(tokenB.length > 0, 'B 会话 token 存在');

    // 出站：A 只用 A 的 HTTP（token/端口），B 只用 B 的。
    const send = async (key, token, text) => {
      const res = await fetch(`http://127.0.0.1:${consolePort}/api/socialV2/send-burst`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': 'test-console-token-1234567890',
          'x-agent-call': '1',
          'x-agent-token': token,
        },
        body: JSON.stringify({ key, messages: [text] }),
        signal: AbortSignal.timeout(5000),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    const sendA = await send(`qq:${uinA}:group:${gidA}`, tokenA, 'out A');
    eq(sendA.status, 200, 'A 出站 HTTP 200');
    eq(sendA.body.ok, true, 'A 出站 ok');
    const sendB = await send(`qq:${uinB}:group:${gidB}`, tokenB, 'out B');
    eq(sendB.status, 200, 'B 出站 HTTP 200');
    eq(sendB.body.ok, true, 'B 出站 ok');

    const outA = await waitFor(() => httpServerA.requests.find((item) => item.path === '/send_group_msg' && item.body?.group_id === Number(gidA)), { timeoutMs: 5000 });
    const outB = await waitFor(() => httpServerB.requests.find((item) => item.path === '/send_group_msg' && item.body?.group_id === Number(gidB)), { timeoutMs: 5000 });
    ok(Boolean(outA), 'A 的 HTTP 收到 A 群出站');
    ok(Boolean(outB), 'B 的 HTTP 收到 B 群出站');
    ok(outA?.auth === `Bearer ${httpTokenA}`, 'A 出站用 A 的 HTTP token');
    ok(outB?.auth === `Bearer ${httpTokenB}`, 'B 出站用 B 的 HTTP token');
    ok(!httpServerA.requests.some((item) => item.body?.group_id === Number(gidB)), 'A 的 HTTP 没收到 B 群出站');
    ok(!httpServerB.requests.some((item) => item.body?.group_id === Number(gidA)), 'B 的 HTTP 没收到 A 群出站');
    ok(!httpServerA.requests.some((item) => item.path === '/send_group_msg' && item.body?.group_id === Number(gidA) && item.auth === `Bearer ${httpTokenB}`), 'A 群没有用 B token');
    ok(httpServerA.requests.some((item) => item.path === '/get_status' && item.auth === `Bearer ${httpTokenA}`), 'A 的 HTTP 健康轮询用 A token');
    ok(httpServerB.requests.some((item) => item.path === '/get_status' && item.auth === `Bearer ${httpTokenB}`), 'B 的 HTTP 健康轮询用 B token');

    // 跨通道令牌：A 的 token 不能往 B 的会话发。
    const cross = await send(`qq:${uinB}:group:${gidB}`, tokenA, 'cross token');
    ok(cross.status === 403, 'A 的 agent token 打 B 会话被拒 403');
    ok(/token|令牌/i.test(String(cross.body.error || cross.body.code || '')), '跨通道拒绝错误可读');
    ok(!httpServerB.requests.some((item) => item.path === '/send_group_msg' && item.body?.group_id === Number(gidB) && String(item.body?.message?.[0]?.data?.text || '').includes('cross token')), '跨通道消息没有发到 B');

    // 未知通道 key：不该串到主通道。
    // P59-R11：多通道下 key 的号没有通道 → 409 + QQ_CHANNEL_NOT_SET（比 R10 的 403 更可读）。
    const unknown = await send('qq:12345:group:999', tokenA, 'unknown channel');
    ok([403, 400, 409].includes(unknown.status), '未知通道 key 被拒');
    if (unknown.status === 409) {
      eq(unknown.body.code, 'QQ_CHANNEL_NOT_SET', '未知通道 key 返回 QQ_CHANNEL_NOT_SET');
      ok(!/127\.0\.0\.1|token/i.test(String(unknown.body.error || '')), '通道错误不带地址/token');
    }
    ok(!httpServerA.requests.some((item) => item.path === '/send_group_msg' && item.body?.group_id === 999), '未知通道没有用主通道发出去');

    // 状态接口：每通道一行、打码、无 token/明文 uin。
    const status = await bridge.status();
    const channelRows = Array.isArray(status?.snowluma?.channels) ? status.snowluma.channels : [];
    eq(channelRows.length, 2, '状态接口返回两条通道');
    ok(channelRows.every((item) => /^\d{4}\*{4}\d{2}$/.test(String(item.uinMasked || ''))), '状态通道 uin 已打码');
    ok(channelRows.some((item) => item.uinMasked === '2714****12'), 'A 号打码正确');
    ok(channelRows.some((item) => item.uinMasked === '3999****99'), 'B 号打码正确');
    const statusText = JSON.stringify(status?.snowluma || {});
    ok(!statusText.includes(uinA) && !statusText.includes(uinB), '状态接口不含明文 uin');
    ok(!statusText.includes(wsTokenA) && !statusText.includes(wsTokenB) && !statusText.includes(httpTokenA) && !statusText.includes(httpTokenB), '状态接口不含 token');
    ok(status?.snowluma?.channels?.some((item) => item.primary === true), '状态接口标出主通道');
    eq(status?.snowluma?.connected, true, '状态接口 connected=true');
    eq(channelRows.filter((item) => item.primary === true).length, 1, '只有一个主通道');
    ok(channelRows.some((item) => item.characterId === 'char-a' && item.characterName === 'A'), '状态接口带角色名 A');
    ok(channelRows.some((item) => item.characterId === 'char-b' && item.characterName === 'B'), '状态接口带角色名 B');
    ok(channelRows.every((item) => typeof item.connected === 'boolean'), '每条通道带 connected');
    ok(channelRows.every((item) => item.accountOnline === true || item.accountOnline === false || item.accountOnline === null), '每条通道带 accountOnline');
    ok(channelRows.every((item) => item.source === 'profile'), '两条都来自 profile 映射');
    ok(channelRows.every((item) => item.httpPort > 0 && item.wsPort > 0), '每条通道带端口');
    ok(channelRows.every((item) => !('uin' in item) && !('wsToken' in item) && !('httpToken' in item)), '通道对象没有明文凭据字段');
    ok(channelRows.every((item) => String(item.uinMasked || '').includes('****')), '每条通道 uin 都打码');
    const bridgeLog = String(bridge.logText());
    const channelLogLines = bridgeLog.split('\n').filter((line) => line.includes('[channels]'));
    ok(channelLogLines.length > 0, '有通道相关日志');
    ok(channelLogLines.every((line) => !line.includes(uinA) && !line.includes(uinB)), '通道日志不打印明文 uin');
    ok(!bridgeLog.includes(httpTokenA) && !bridgeLog.includes(httpTokenB), '桥接日志不打印 HTTP token');
    ok(!bridgeLog.includes(wsTokenA) && !bridgeLog.includes(wsTokenB), '桥接日志不打印 WS token');
  } finally {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 2. 端口冲突：报可读错误码、不起假客户端 ─────────────────────────────────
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
    const sharedWs = await freePort();
    const [httpA, httpB, consolePort] = await Promise.all([freePort(), freePort(), freePort()]);
    writeOneBotConfig(snowHome, uinA, httpA, sharedWs, 'h-a', 'w-a');
    writeOneBotConfig(snowHome, uinB, httpB, sharedWs, 'h-b', 'w-b');
    writeCharacter(dataHome, 'char-a', 'A', uinA);
    writeCharacter(dataHome, 'char-b', 'B', uinB);
    fs.writeFileSync(path.join(dataHome, 'characters', 'current.json'), JSON.stringify({ version: 1, id: 'char-a', name: 'A', epoch: 1, dir: path.join(dataHome, 'characters', 'char-a') }));
    writeBridgeConfig(dataHome, {
      ownerQQ: '999999999',
      allow: { groups: ['1001'], private: ['999999999'] },
      sendDelayMs: 0,
      consolePort,
      consoleToken: 'test-console-token-1234567890',
      snowluma: { homeDir: snowHome, httpUrl: `http://127.0.0.1:${httpA}`, accessToken: 'h-a', wsUrl: `ws://127.0.0.1:${sharedWs}` },
      dsh: { baseUrl: 'http://127.0.0.1:1' },
      socialV2: { enabled: true, history: { enabled: false }, sticker: { enabled: false } },
      biliBridge: { enabled: false },
    });

    // 在冲突端口上放一个只数连接、不握手的 TCP 服务；桥接不该连它。
    let connections = 0;
    const watcher = net.createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise((resolve) => watcher.listen(sharedWs, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => watcher.close(resolve)));

    bridge = await startBridge({ dataHome, dshHome, port: consolePort });
    cleanups.push(() => bridge.close());
    const log = await waitFor(() => {
      const text = bridge.logText();
      return text.includes('QQ_CHANNEL_PORT_CONFLICT') ? text : null;
    }, { timeoutMs: 10000 });
    ok(Boolean(log), '日志里有 QQ_CHANNEL_PORT_CONFLICT');
    ok(String(log).includes('[channels] QQ_CHANNEL_PORT_CONFLICT'), '日志带可读错误码');
    ok(String(log).includes('3002/3003'), '端口冲突提示具体到 3002/3003');
    await sleep(1500);
    eq(connections, 0, '端口冲突时没有连假客户端');

    // 状态接口也不该出现未校验的通道。
    const status = await bridge.status();
    eq(Array.isArray(status?.snowluma?.channels) ? status.snowluma.channels.length : 0, 0, '冲突时状态通道为空');
  } finally {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`✅ test-qq-channels-bridge：${count} 项通过`);
