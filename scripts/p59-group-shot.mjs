#!/usr/bin/env node
/**
 * P59-R17：电脑端「控制台群视图 + 群管理」截图（本机 Edge headless；1440/1100 × 浅/深）。
 *
 * 为什么不在运行中的宿主里直接看：本轮不重启 DSH，运行中的旧宿主还没有
 * `/mobile-groups` 路由。这里用 CDP 只对无头页面的几个插件 API 回夹具
 * （fetch 拦截，只影响这个无头页；不写配置/数据、不动真实会话）：
 *   GET  /dsh-genzai-sim-agi/api/mobile-groups
 *   GET  /dsh-genzai-sim-agi/api/characters
 *   GET  /dsh-genzai-sim-agi/api/character-profile?all=1
 *   GET  /dsh-genzai-sim-agi/api/console-chat
 * 前端 client.js 由 DSH 从磁盘实时提供（已重建），所以渲染的是本轮真实组件与 CSS。
 *
 * 输出：<out>/group-<theme>-<w>x<h>.png + report.json
 * 断言：横向不溢出；1440 两列、1100 单列；群消息 ≥3 条；群管理卡可见。
 * 运行：node scripts/p59-group-shot.mjs [--out <dir>] [--url http://127.0.0.1:9139]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverDshSessionCookie } from '../src/dsh-client.js';
import { discoverDshBaseUrl } from '../src/dsh-port.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const argv = process.argv.slice(2);
const valueOf = (name, fallback = '') => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const OUT = path.resolve(valueOf('--out', path.join(ROOT, '..', '_work', 'P59', 'ui-r17-desktop')));
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  process.env.EDGE_PATH || '',
].filter(Boolean);
const EDGE = EDGE_CANDIDATES.find((file) => fs.existsSync(file));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (!EDGE) {
  console.log('skip：找不到 Edge headless；截图未生成（静态门禁 test-p59-group-ui 仍覆盖）。');
  process.exit(0);
}

const DSH = valueOf('--url', '') || process.env.DSH_URL || await discoverDshBaseUrl();
if (!DSH) throw new Error('找不到正在运行的 DSH；用 --url 或 DSH_URL 指定');

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-group-shot-'));
if (!PROFILE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${PROFILE}`);
const PORT = Number(process.env.P59_CDP_PORT || 9237);
const SIZES = [{ width: 1440, height: 1000 }, { width: 1920, height: 1080 }, { width: 1100, height: 900 }];
const THEMES = ['light', 'dark'];

const ROOM = {
  id: 'room-home', name: '她的家', ownerId: 'owner',
  members: [
    { id: 'char-a', name: '小鲸鱼', enabled: true, away: false },
    { id: 'char-b', name: '大肥鱼', enabled: true, away: false },
    { id: 'char-c', name: '睡着的鱼', enabled: false, away: true },
  ],
  memberCount: 3, enabledCount: 2, awayCount: 1,
  settings: {
    maxRepliesPerMinute: 6, maxPerHour: 60, cooldownMs: 8000, maxChars: 500,
    allowCharacterToCharacter: true, maxChainDepth: 2, maxDispatchesPerHour: 20, maxDispatchesPerMinute: 3,
  },
  createdAt: '2026-12-08T10:00:00.000Z', updatedAt: '2026-12-08T10:00:00.000Z',
  // P62-R10：截图夹具带当前话题（与真实 publicRoom 同一份白名单）。
  topic: {
    text: '晚上在做什么', by: '主人', mentioned: ['小鲸鱼'],
    at: '2026-12-09T12:02:00.000Z', messageId: 'gm-5',
  },
};
const GROUP_MESSAGES = [
  { id: 'gm-1', at: '2026-12-09T12:00:00.000Z', roomId: 'room-home', role: 'owner', characterId: '', name: '主人', avatarVersion: '', text: '大家晚上好', replyTo: '', chainDepth: 0 },
  { id: 'gm-2', at: '2026-12-09T12:00:20.000Z', roomId: 'room-home', role: 'character', characterId: 'char-a', name: '小鲸鱼', avatarVersion: '', text: '晚上好。今天拍了会儿云。', replyTo: 'gm-1', chainDepth: 0 },
  { id: 'gm-3', at: '2026-12-09T12:00:50.000Z', roomId: 'room-home', role: 'character', characterId: 'char-b', name: '大肥鱼', avatarVersion: '', text: '我在整理画稿，等下给你们看。', replyTo: 'gm-1', chainDepth: 1 },
  { id: 'gm-4', at: '2026-12-09T12:01:20.000Z', roomId: 'room-home', role: 'character', characterId: 'char-a', name: '小鲸鱼', avatarVersion: '', text: '好呀，我不急。', replyTo: 'gm-3', chainDepth: 2 },
  { id: 'gm-5', at: '2026-12-09T12:02:00.000Z', roomId: 'room-home', role: 'owner', characterId: '', name: '主人', avatarVersion: '', text: '那我先看会儿别的。', replyTo: 'gm-4', chainDepth: 0 },
];
const CHARACTERS = [
  { id: 'char-a', name: '小鲸鱼', enabled: true },
  { id: 'char-b', name: '大肥鱼', enabled: true },
  { id: 'char-c', name: '睡着的鱼', enabled: false },
];
const PROFILES = [
  { id: 'char-a', name: '小鲸鱼', displayName: '鲸鱼酱', signature: '今天也在听', hasAvatar: false, avatarUrl: '' },
  { id: 'char-b', name: '大肥鱼', displayName: '肥鱼', signature: '', hasAvatar: false, avatarUrl: '' },
  { id: 'char-c', name: '睡着的鱼', displayName: '', signature: '', hasAvatar: false, avatarUrl: '' },
];

function fixtureFor(url, method) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const api = parsed.pathname;
  if (api.endsWith('/dsh-genzai-sim-agi/api/mobile-groups')) {
    if (method === 'POST') {
      return {
        ok: true, room: { id: ROOM.id, name: ROOM.name },
        message: { id: `gm-${GROUP_MESSAGES.length + 1}`, at: new Date().toISOString(), roomId: ROOM.id, role: 'owner', characterId: '', name: '主人', avatarVersion: '', text: '（截图夹具）', replyTo: '', chainDepth: 0 },
      };
    }
    const roomId = parsed.searchParams.get('roomId');
    if (roomId) {
      return {
        ok: true, roomId: ROOM.id, room: ROOM, messages: GROUP_MESSAGES, lastMessageId: GROUP_MESSAGES[GROUP_MESSAGES.length - 1].id,
        hasMore: false, enabled: true, defaultRoomId: ROOM.id, now: new Date().toISOString(),
      };
    }
    return {
      ok: true, enabled: true, defaultRoomId: ROOM.id, rooms: [ROOM], roomCount: 1, memberCount: ROOM.members.length,
      status: { enabled: true, roomCount: 1, memberCount: ROOM.members.length, messages: GROUP_MESSAGES.length, lastMessageAt: GROUP_MESSAGES[GROUP_MESSAGES.length - 1].at },
      now: new Date().toISOString(),
    };
  }
  if (api.endsWith('/dsh-genzai-sim-agi/api/characters') && method === 'GET') {
    return { ok: true, current: { id: 'char-a', name: '小鲸鱼' }, characters: CHARACTERS };
  }
  if (api.endsWith('/dsh-genzai-sim-agi/api/character-profile') && parsed.searchParams.get('all')) {
    return { ok: true, characters: PROFILES };
  }
  if (api.endsWith('/dsh-genzai-sim-agi/api/console-chat') && method === 'GET') {
    const characterId = parsed.searchParams.get('characterId') || 'char-a';
    const row = CHARACTERS.find((item) => item.id === characterId) || CHARACTERS[0];
    return {
      ok: true, character: { id: row.id, name: row.name },
      messages: [
        { id: 'cm-1', at: '2026-12-09T11:58:00.000Z', role: 'owner', text: '在吗', thinking: '', thinkingMs: 0, asThought: false },
        { id: 'cm-2', at: '2026-12-09T11:58:10.000Z', role: 'assistant', text: '在的。', thinking: '', thinkingMs: 0, asThought: false },
      ],
      count: 2, hasMore: false,
      state: { mainEnabled: true, running: true, starting: false, turnActive: false },
      limits: { default: 80, max: 200 },
    };
  }
  return null;
}

const edge = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--window-size=1440,1000', 'about:blank',
], { stdio: 'ignore', windowsHide: true });

let ws = null;
try {
  const until = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < until) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) { ready = true; break; }
    } catch {}
    await sleep(250);
  }
  if (!ready) throw new Error('Edge CDP 启动超时');
  const tab = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const pageErrors = [];
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.method === 'Runtime.exceptionThrown') {
      const text = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'unknown';
      pageErrors.push(String(text).split('\n')[0].slice(0, 240));
    }
    if (msg.method === 'Fetch.requestPaused') {
      const { requestId, request } = msg.params;
      const fixture = fixtureFor(request.url, request.method);
      if (fixture) {
        const body = Buffer.from(JSON.stringify(fixture), 'utf8').toString('base64');
        ws.send(JSON.stringify({
          id: nextId++,
          method: 'Fetch.fulfillRequest',
          params: {
            requestId, responseCode: 200,
            responseHeaders: [
              { name: 'content-type', value: 'application/json; charset=utf-8' },
              { name: 'cache-control', value: 'no-store' },
            ],
            body,
          },
        }));
      } else {
        ws.send(JSON.stringify({ id: nextId++, method: 'Fetch.continueRequest', params: { requestId } }));
      }
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed');
    return r.result?.value;
  };
  const waitFor = async (expression, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { if (await evaluate(expression)) return true; } catch {}
      await sleep(250);
    }
    throw new Error(`等待页面条件超时：${expression}`);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/dsh-genzai-sim-agi/api/*', requestStage: 'Request' }] });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

  const cookie = discoverDshSessionCookie(DSH);
  if (!cookie) throw new Error(`读不到 DSH 会话 cookie：${DSH}`);
  const [cookieName, ...cookieRest] = cookie.split('=');
  await send('Network.setCookie', { name: cookieName, value: cookieRest.join('='), domain: '127.0.0.1', path: '/' });
  await send('Page.navigate', { url: DSH });
  await sleep(5000);
  await evaluate(`(() => { try { window.__DSH_STARTUP_API__?.skip(); } catch {} })()`);
  await sleep(1500);

  const opened = await evaluate(`(async () => {
    const names = new Set(['dsh-genzai-sim-agi', 'GENZAI']);
    const candidates = [...document.querySelectorAll('button,a,[role="button"]')]
      .filter((e) => names.has((e.innerText || '').trim()) && !e.closest('.qbw-sidebar'));
    for (const target of candidates) {
      try { target.click(); } catch {}
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 400));
        if (document.querySelector('.qbw-sidebar')) return { ok: true, label: (target.innerText || '').trim() };
      }
    }
    return { ok: false, candidates: candidates.map((e) => (e.innerText || '').trim()) };
  })()`);
  if (!opened?.ok) throw new Error(`左侧栏找不到 GENZAI 入口；候选：${JSON.stringify(opened)}`);

  await waitFor(`document.querySelectorAll('.qbw-sidebar button').length >= 10`, 30_000);
  const nav = await evaluate(`(() => {
    const b = [...document.querySelectorAll('.qbw-sidebar button')].find((e) => (e.innerText || '').includes('记忆'));
    if (!b) return false;
    b.click();
    return true;
  })()`);
  if (!nav) throw new Error('侧栏点不到「记忆」');
  await sleep(1200);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('.qbw-mem-seg button')].find((e) => (e.innerText || '').trim() === '瞬时');
    if (b) b.click();
  })()`);
  await sleep(1500);
  await waitFor(`document.querySelectorAll('.qbw-room-switch .qbw-room-chip').length >= 2`, 30_000);
  const switched = await evaluate(`(() => {
    const chip = [...document.querySelectorAll('.qbw-room-switch .qbw-room-chip')].find((e) => (e.innerText || '').includes('她的家'));
    if (!chip) return false;
    chip.click();
    return true;
  })()`);
  if (!switched) throw new Error('房间切换里点不到群房「她的家」');
  await waitFor(`document.querySelectorAll('.qbw-group-msg').length >= 3`, 30_000);
  await waitFor(`document.querySelector('.qbw-group-admin') !== null`, 15_000);
  // 隐藏 DSH 右下角固定挂件（桌宠/鲸鱼），让截图只说明本轮群视图；只改无头页面。
  await evaluate(`(() => {
    const vw = innerWidth, vh = innerHeight;
    let hidden = 0;
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed') continue;
      const r = el.getBoundingClientRect();
      if (r.width > 140 && r.height > 140 && r.right > vw - 60 && r.bottom > vh - 60) { el.style.display = 'none'; hidden += 1; }
    }
    return hidden;
  })()`);

  fs.mkdirSync(OUT, { recursive: true });
  const shots = [];
  for (const theme of THEMES) {
    for (const size of SIZES) {
      await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
      await evaluate(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.documentElement.style.colorScheme = ${JSON.stringify(theme)};
        const b = document.querySelector('.qbw-body');
        if (b) b.scrollTop = 0;
        window.scrollTo(0, 0);
      })()`);
      await sleep(500);
      const metrics = await evaluate(`(() => {
        const consoleEl = document.querySelector('.qbw-group-console');
        const admin = document.querySelector('.qbw-group-admin');
        const view = document.querySelector('.qbw-group-view');
        const cols = consoleEl ? getComputedStyle(consoleEl).gridTemplateColumns : '';
        return {
          scrollWidth: document.documentElement.scrollWidth,
          bodyWidth: document.body.scrollWidth,
          innerWidth: window.innerWidth,
          columns: String(cols).trim().split(/\\s+/).filter(Boolean).length,
          consoleWidth: consoleEl ? Math.round(consoleEl.getBoundingClientRect().width) : 0,
          viewWidth: view ? Math.round(view.getBoundingClientRect().width) : 0,
          adminWidth: admin ? Math.round(admin.getBoundingClientRect().width) : 0,
          adminHeight: admin ? Math.round(admin.getBoundingClientRect().height) : 0,
          messages: document.querySelectorAll('.qbw-group-msg').length,
          memberRows: document.querySelectorAll('.qbw-group-member').length,
          chips: document.querySelectorAll('.qbw-room-chip').length,
        };
      })()`);
      const overflow = Math.max(metrics.scrollWidth, metrics.bodyWidth) - metrics.innerWidth;
      if (overflow > 1) throw new Error(`${theme}/${size.width} 横向溢出 ${overflow}px`);
      if (metrics.messages < 3) throw new Error(`${theme}/${size.width} 群消息只渲染 ${metrics.messages} 条`);
      if (!metrics.adminWidth) throw new Error(`${theme}/${size.width} 群管理卡没显示`);
      if (size.width === 1440 && metrics.columns !== 2) throw new Error(`1440 应为双列，实际 ${metrics.columns} 列`);
      if (size.width === 1100 && metrics.columns !== 1) throw new Error(`1100 应为单列，实际 ${metrics.columns} 列`);
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const file = path.join(OUT, `group-${theme}-${size.width}x${size.height}.png`);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      shots.push({ theme, ...size, file, overflow, ...metrics });
      console.log(`${theme} ${size.width}x${size.height} overflow=${overflow} cols=${metrics.columns} admin=${metrics.adminWidth}x${metrics.adminHeight}`);
      // 1100 单列时管理卡在下面：滚到它再拍一张，作为「群管理」证据。
      if (size.width === 1100) {
        await evaluate(`(() => {
          const admin = document.querySelector('.qbw-group-admin');
          if (admin) admin.scrollIntoView({ block: 'start' });
        })()`);
        await sleep(300);
        const adminMetrics = await evaluate(`(() => {
          const admin = document.querySelector('.qbw-group-admin');
          const r = admin ? admin.getBoundingClientRect() : null;
          return { visible: Boolean(r && r.top < innerHeight && r.bottom > 0), top: r ? Math.round(r.top) : 0 };
        })()`);
        if (!adminMetrics.visible) throw new Error(`${theme}/1100 群管理卡滚不到可视区`);
        const adminShot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const adminFile = path.join(OUT, `group-admin-${theme}-1100x900.png`);
        fs.writeFileSync(adminFile, Buffer.from(adminShot.data, 'base64'));
        shots.push({ theme, ...size, kind: 'admin', file: adminFile, overflow: 0, ...adminMetrics });
        console.log(`${theme} 1100x900 admin visible top=${adminMetrics.top}`);
      }
    }
  }
  fs.writeFileSync(path.join(OUT, 'report.json'), `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    evidence: 'P59-R17 电脑端群视图/群管理（headless Edge；插件 API 用 CDP 夹具；前端 client.js 来自磁盘最新构建）',
    dsh: DSH,
    note: '运行中的宿主还没重启（没有 /mobile-groups 路由），所以只对无头页面的 4 个插件 API 回夹具；不改真实配置/数据。',
    shots, pageErrors,
  }, null, 2)}\n`, 'utf8');
  if (pageErrors.length) console.log('页面异常（前 5 条）：', pageErrors.slice(0, 5));
  console.log(`✓ p59-group-shot：${shots.length} 张截图 -> ${OUT}`);
} finally {
  try { ws?.close(); } catch {}
  try { edge.kill(); } catch {}
  await sleep(300);
  if (PROFILE.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
    console.log(`将删除：${PROFILE}`);
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  }
}
