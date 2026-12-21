#!/usr/bin/env node
/**
 * P59-R20：记忆页四层截图（1440/1100 × 浅/深）+ 瞬时卡真实数字证据。
 *
 * 为什么用夹具：本轮不重启 DSH，运行中的旧宿主还没有 R20 新增的
 * `inject-view.console`（console-log 统计）。这里只对无头页面的插件 API 回夹具：
 *   GET /dsh-genzai-sim-agi/api/memory-v2?layer=…
 *   GET /dsh-genzai-sim-agi/api/memory-v2/inject-view
 *   GET /dsh-genzai-sim-agi/api/console-chat
 * 前端 client.js 由 DSH 从磁盘实时提供（已重建），所以截图里是本轮真实组件与 CSS。
 * 不改真实配置/数据/会话，也不冒充真实接口。
 *
 * 输出：_work/P59/ui-r20/memory-<层>-<theme>-<w>x<h>.png + report.json
 * 运行：node scripts/p59-r20-memory-shot.mjs [--out <dir>] [--url http://127.0.0.1:9139]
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
const OUT = path.resolve(valueOf('--out', path.join(ROOT, '..', '_work', 'P59', 'ui-r20')));
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  process.env.EDGE_PATH || '',
].filter(Boolean);
const EDGE = EDGE_CANDIDATES.find((file) => fs.existsSync(file));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (!EDGE) {
  console.log('skip：找不到 Edge headless；截图未生成（静态门禁 test-memory-copy-audit 仍覆盖）。');
  process.exit(0);
}

const DSH = valueOf('--url', '') || process.env.DSH_URL || await discoverDshBaseUrl();
if (!DSH) throw new Error('找不到正在运行的 DSH；用 --url 或 DSH_URL 指定');

const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r20-shot-'));
if (!PROFILE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${PROFILE}`);
const PORT = Number(process.env.P59_CDP_PORT || 9238);
const SIZES = [{ width: 1440, height: 900 }, { width: 1100, height: 800 }];
const THEMES = ['light', 'dark'];
const LAYERS = ['瞬时', '短时', '长时', '关键'];
const CHARACTERS = [{ id: 'char-a', name: '小鲸鱼', enabled: true, isForeground: true, isCurrent: true }];
const STATS = {
  short: 1404,
  console: 1404,
  shortRounds: 41,
  long: 116,
  critical: 10,
  comments: 1,
  bytes: { short: 614912, long: 409984, critical: 26400, total: 1051296 },
  clarity: { short: { zero: 0, low: 2, high: 126 }, long: { zero: 0, low: 0, high: 116 } },
  digital: { total: 372 },
  categoriesList: [],
};
const INJECT_VIEW = {
  ok: true, face: 'main', windowMode: 'narrow', windowLimitChars: 300,
  pointerChars: 96, recentChars: 249, recentRounds: 6,
  layers: {
    short: { bytes: 614912, bodyChars: 110572, bodyTokens: 55286, injectedChars: 345, injectedTokens: 173, readOnceChars: 3976, readOnceTokens: 1988 },
    long: { bytes: 409984, bodyChars: 46050, bodyTokens: 23025, injectedChars: 96, injectedTokens: 48, readOnceChars: 6982, readOnceTokens: 3491 },
    critical: { bytes: 26400, bodyChars: 7584, bodyTokens: 3792, injectedChars: 96, injectedTokens: 48, readOnceChars: 690, readOnceTokens: 345 },
    digitalLife: { bytes: 238000, count: 372 },
  },
  total: { bytes: 1291296, bodyChars: 164206, bodyTokens: 82103, injectedChars: 345, injectedTokens: 173 },
  // P59-R20：瞬时卡真实数字（来自 console-log.jsonl；116 KB / ≈3421 tok / 612 条 / 0 进上下文）。
  console: { bytes: 118784, bodyTokens: 3421, events: 612 },
  indexCheck: null,
};
const SNAPSHOT_BASE = { ok: true, character: { id: 'char-a', name: '小鲸鱼', isCurrent: true }, stats: STATS, indexCheck: null, categories: [], paths: {} };
const SNAPSHOTS = {
  transient: { ...SNAPSHOT_BASE, layer: 'transient', records: [], note: '回放缓冲（不写长时）' },
  short: { ...SNAPSHOT_BASE, layer: 'short', rounds: [], conversations: [] },
  long: { ...SNAPSHOT_BASE, layer: 'long', records: [] },
  critical: { ...SNAPSHOT_BASE, layer: 'critical', records: [], comments: [] },
  digital: { ...SNAPSHOT_BASE, layer: 'digital', items: [], total: 0 },
};

function fixtureFor(url, method) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const api = parsed.pathname;
  if (api.endsWith('/dsh-genzai-sim-agi/api/characters') && method === 'GET') {
    return { ok: true, current: { id: 'char-a', name: '小鲸鱼' }, characters: CHARACTERS };
  }
  if (api.endsWith('/dsh-genzai-sim-agi/api/character-profile') && parsed.searchParams.get('all')) {
    return { ok: true, characters: [{ id: 'char-a', name: '小鲸鱼', displayName: '鲸鱼酱', signature: '今天也在听', hasAvatar: false, avatarUrl: '' }] };
  }
  if (api.endsWith('/dsh-genzai-sim-agi/api/memory-v2/inject-view')) return INJECT_VIEW;
  if (api.endsWith('/dsh-genzai-sim-agi/api/memory-v2') && method === 'GET') {
    const layer = String(parsed.searchParams.get('layer') || 'short');
    return SNAPSHOTS[layer] || SNAPSHOTS.short;
  }
  if (api.endsWith('/dsh-genzai-sim-agi/api/console-chat') && method === 'GET') {
    return {
      ok: true, character: { id: 'char-a', name: '小鲸鱼' },
      messages: [
        { id: 'cm-1', at: '2026-12-09T11:58:00.000Z', role: 'owner', text: '在吗', thinking: '', thinkingMs: 0, asThought: false },
        { id: 'cm-2', at: '2026-12-09T11:58:10.000Z', role: 'assistant', text: '在的。', thinking: '', thinkingMs: 0, asThought: false },
      ],
      count: 612, hasMore: true,
      state: { mainEnabled: true, running: true, starting: false, turnActive: false },
      limits: { default: 80, max: 200 },
    };
  }
  return null;
}

const edge = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--window-size=1440,900', 'about:blank',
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
  await waitFor(`document.querySelector('.qbw-mem-seg') !== null`, 20_000);

  const clickLayer = async (label) => {
    const ok = await evaluate(`(() => {
      const b = [...document.querySelectorAll('.qbw-mem-seg button')].find((e) => (e.innerText || '').trim() === ${JSON.stringify(label)});
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!ok) throw new Error(`点不到记忆页签「${label}」`);
    await sleep(900);
  };
  /** 藏掉 DSH 右下角固定挂件/第二层壳（只改无头页面，与 p59-page-budget 同一规则）。 */
  const hideOverlays = () => evaluate(`(() => {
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
      await sleep(400);
      for (const layer of LAYERS) {
        await clickLayer(layer);
        await waitFor(`document.querySelectorAll('.qbw-mem-seg button').length === 4`, 10_000);
        await hideOverlays();
        // 瞬时层没有四卡；点短/长/关键后四卡同排，断言瞬时卡的真实数字。
        const metrics = await evaluate(`(() => {
          const card = [...document.querySelectorAll('.qbw-mem-cards > *')].find((el) => (el.innerText || '').includes('瞬时'));
          const summary = document.querySelector('.qbw-p48-mem-summary');
          return {
            scrollWidth: document.documentElement.scrollWidth,
            bodyWidth: document.body.scrollWidth,
            innerWidth: window.innerWidth,
            cards: document.querySelectorAll('.qbw-mem-cards > *').length,
            transientCard: card ? (card.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300) : '',
            summary: summary ? (summary.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300) : '',
          };
        })()`);
        const overflow = Math.max(metrics.scrollWidth, metrics.bodyWidth) - metrics.innerWidth;
        if (overflow > 1) throw new Error(`${theme}/${size.width}/${layer} 横向溢出 ${overflow}px`);
        if (layer === '瞬时') {
          if (!metrics.summary.includes('瞬时 612 条')) throw new Error(`${theme}/${size.width} 瞬时汇总未显示 612 条：${metrics.summary}`);
        } else {
          if (!metrics.transientCard.includes('612')) throw new Error(`${theme}/${size.width}/${layer} 瞬时卡未显示 612 条：${metrics.transientCard}`);
          if (!metrics.transientCard.includes('控制台记录')) throw new Error(`${theme}/${size.width}/${layer} 瞬时卡占用未写「控制台记录」：${metrics.transientCard}`);
          if (!metrics.transientCard.includes('只回放，不注入')) throw new Error(`${theme}/${size.width}/${layer} 瞬时卡进上下文口径缺失：${metrics.transientCard}`);
          if (metrics.transientCard.includes('不落盘')) throw new Error(`${theme}/${size.width}/${layer} 瞬时卡仍出现「不落盘」：${metrics.transientCard}`);
        }
        const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const file = path.join(OUT, `memory-${layer}-${theme}-${size.width}x${size.height}.png`);
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        shots.push({ theme, ...size, layer, file, overflow, ...metrics });
        console.log(`${theme} ${size.width}x${size.height} ${layer} overflow=${overflow} cards=${metrics.cards} transient="${metrics.transientCard.slice(0, 80)}"`);
      }
    }
  }
  fs.writeFileSync(path.join(OUT, 'report.json'), `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    evidence: 'P59-R20 记忆页四层（headless Edge；memory-v2 / inject-view / console-chat 用 CDP 夹具；前端 client.js 来自磁盘最新构建）',
    dsh: DSH,
    note: '运行中的宿主还没重启，没有 inject-view.console；只对无头页面的 3 个插件 API 回夹具，不改真实配置/数据。夹具数字形状与 test-memory-v2 的 console-log 统计一致。',
    shots, pageErrors,
  }, null, 2)}\n`, 'utf8');
  if (pageErrors.length) console.log('页面异常（前 5 条）：', pageErrors.slice(0, 5));
  console.log(`✓ p59-r20-memory-shot：${shots.length} 张截图 -> ${OUT}`);
} finally {
  try { ws?.close(); } catch {}
  try { edge.kill(); } catch {}
  await sleep(300);
  if (PROFILE.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
    console.log(`将删除：${PROFILE}`);
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  }
}
