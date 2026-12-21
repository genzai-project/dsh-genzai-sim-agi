#!/usr/bin/env node
// P38-R4：画画 MCP server（stdio）真实拉起：tools/list、paint_status、paint_image
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-tool-'));
const hostFile = path.join(tmp, 'host.json');
const calls = [];

const server = http.createServer(async (req, res) => {
  const send = (data, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (req.headers['x-paint-token'] !== 'test-token') { send({ ok: false, error: 'bad token' }, 401); return; }
  if (req.method === 'GET' && req.url.endsWith('/status')) {
    send({ ok: true, service: { gateway: { ok: true } }, queue: { running: 0 }, outputs: [], references: [] });
    return;
  }
  if (req.method === 'POST' && req.url.endsWith('/generate')) {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    calls.push(body);
    send({ ok: true, kind: body.kind || 'text2img', model: 'm1', ms: 12, files: ['C:\\out\\cat.png'] });
    return;
  }
  send({ ok: false, error: 'not found' }, 404);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
fs.writeFileSync(hostFile, JSON.stringify({
  version: 1, baseUrl: `http://127.0.0.1:${port}`, token: 'test-token', api: '/dsh-genzai-sim-agi/paint-api',
}, null, 2));

let client;
try {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'src', 'mcp-paint-server.js')],
    cwd: ROOT,
    env: { ...process.env, GENZAI_PAINT_HOST: hostFile },
    stderr: 'pipe',
  });
  client = new Client({ name: 'paint-probe', version: '0.0.0' });
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['paint_image', 'paint_music', 'paint_status', 'paint_video'], '暴露四个工具');

  const status = await client.callTool({ name: 'paint_status', arguments: {} });
  const statusText = String(status.content?.[0]?.text ?? '');
  assert.match(statusText, /"ok": true/);
  assert.match(statusText, /"gateway"/);

  const drawn = await client.callTool({
    name: 'paint_image',
    arguments: { kind: 'text2img', prompt: '一只猫', size: '1024x1024', count: 1 },
  });
  const drawnText = String(drawn.content?.[0]?.text ?? '');
  assert.match(drawnText, /"files"/);
  assert.match(drawnText, /cat\.png/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, '一只猫');
  assert.equal(calls[0].kind, 'text2img');

  const video = await client.callTool({
    name: 'paint_video',
    arguments: { prompt: '鲸鱼抬头', seconds: 3, size: '832x480', image: 'D:\\inbox\\a.png' },
  });
  assert.match(String(video.content?.[0]?.text ?? ''), /"files"/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].kind, 'video');
  assert.equal(calls[1].seconds, 3);
  assert.deepEqual(calls[1].images, ['D:\\inbox\\a.png']);

  const music = await client.callTool({
    name: 'paint_music',
    arguments: { tags: 'piano, night', duration: 60, instrumental: true },
  });
  assert.match(String(music.content?.[0]?.text ?? ''), /"files"/);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].kind, 'music');
  assert.equal(calls[2].prompt, 'piano, night');
  assert.equal(calls[2].duration, 60);
} finally {
  try { await client?.close(); } catch {}
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('✅ test-paint-tool：MCP 四个工具拉通');
