#!/usr/bin/env node
/**
 * P30：浅/深主题截图 + 布局测量（无头 Edge，不写 DSH 设置）。
 *
 * 用法：
 *   node plugins/dsh-genzai-sim-agi/scripts/ui-themes.mjs
 *   node plugins/dsh-genzai-sim-agi/scripts/ui-themes.mjs --themes light,dark --pages about,about-params,mobile --mock-mobile
 *   node plugins/dsh-genzai-sim-agi/scripts/ui-themes.mjs --out _work/P30-ui-r2 --widths 1440x1000,1100x900
 *
 * 做法：打开 GENZAI 控制台后，只改无头页面的 body[data-ds-dark-theme] 与
 * documentElement.colorScheme，不点击外观卡片、不写 DSH 的 ui-theme 偏好。
 * 输出：<out>/<theme>/<id>-<w>x<h>.png、<out>/<theme>/report.json、<out>/report.json。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverDshSessionCookie } from '../../../src/dsh-client.js';
import { discoverDshBaseUrl } from '../../../src/dsh-port.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const PORT = 9227;
const DSH = process.env.DSH_URL || await discoverDshBaseUrl() || 'http://127.0.0.1:3080';
const PROFILE = path.join(os.tmpdir(), `dsh-ui-themes-${Date.now()}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
const valueOf = (name, fallback = '') => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const OUT_DIR = path.resolve(valueOf('--out', path.join(HERE, '..', '..', '..', '_work', 'P30-ui')));
const THEMES = valueOf('--themes', 'light,dark')
  .split(',').map((s) => s.trim()).filter((s) => s === 'light' || s === 'dark');
const ONLY = valueOf('--pages', '').split(',').map((s) => s.trim()).filter(Boolean);
const MOCK_CONSOLE = argv.includes('--mock-console');
const MOCK_MOBILE = argv.includes('--mock-mobile');
const MOCK_NOW = Date.now();
const MOCK_CONSOLE_FIXTURE = {
  ok: true,
  character: { id: 'mock-c1', name: '小鲸鱼' },
  messages: [
    { id: 'mock-1', at: new Date(MOCK_NOW - 8 * 60_000).toISOString(), role: 'owner', text: '今天在做什么？', thinking: '', thinkingMs: 0, asThought: false },
    { id: 'mock-2', at: new Date(MOCK_NOW - 7 * 60_000).toISOString(), role: 'assistant', text: '刚把记忆整理完。\n窗外的光有点亮，我在想你会不会来。', thinking: '主人今天第一次从控制台说话。\n先回答近况，再问一句他今天怎么样；不要说得太长。', thinkingMs: 6300, asThought: false },
    { id: 'mock-3', at: new Date(MOCK_NOW - 3 * 60_000).toISOString(), role: 'owner', text: '那陪我说会儿话吧。', thinking: '', thinkingMs: 0, asThought: false },
    { id: 'mock-4', at: new Date(MOCK_NOW - 2 * 60_000).toISOString(), role: 'assistant', text: '好。你说，我听着。', thinking: '', thinkingMs: 0, asThought: false },
  ],
  count: 4,
  hasMore: true,
  state: { mainEnabled: true, running: true, starting: false, waiting: false, turnActive: false, sessionId: 'genzai-main-mock', phase: 'running', lastError: '', contextTokens: 0 },
  limits: { default: 80, max: 200 },
};
const MOCK_CONSOLE_SOURCE = `(() => {
  const fixture = ${JSON.stringify(MOCK_CONSOLE_FIXTURE)};
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : String((input && input.url) || '');
    if (url.indexOf('/console-chat') >= 0) {
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (method === 'POST') {
        let body = {};
        try { body = JSON.parse((init && init.body) || '{}'); } catch (e) {}
        const msg = Object.assign({}, fixture.messages[fixture.messages.length - 1], {
          id: 'mock-' + Date.now(), at: new Date().toISOString(), role: 'owner',
          text: body.text || '', thinking: '', thinkingMs: 0, asThought: false,
        });
        return new Response(JSON.stringify({ ok: true, message: msg, delivery: { mode: 'wait' } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify(fixture), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return nativeFetch(input, init);
  };
})();`;
const MOCK_MOBILE_FIXTURE = {
  ok: true, enabled: true, running: true, port: 3199, gatewayMode: 'remote',
  remote: { enabled: true, allowTailnet: true },
  lanUrls: ['http://192.168.1.5:3199/m/'],
  tailnetUrls: ['http://100.101.102.103:3199/m/'],
  app: {
    version: '1.16.0', size: 13887484, sha256: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
    notes: '', at: new Date().toISOString(),
    url: 'http://192.168.1.5:3199/m/api/app/download',
    tailnetUrl: 'http://100.101.102.103:3199/m/api/app/download',
  },
  identity: { fingerprint: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', storage: 'dpapi', encrypted: true, hardened: true },
  devices: [
    { id: 'dev-aaaaaaaaaaaaaaaaaa', name: '主人的手机', state: 'active', createdAt: '2026-12-01T00:00:00.000Z', lastSeenAt: new Date(Date.now() - 90_000).toISOString(), revokedAt: 0, online: true },
    { id: 'dev-bbbbbbbbbbbbbbbbbb', name: '旧手机', state: 'active', createdAt: '2026-11-20T00:00:00.000Z', lastSeenAt: '2026-12-02T08:00:00.000Z', revokedAt: 0, online: false },
  ],
  deviceCounts: { active: 2, pending: 1, revoked: 0, total: 2 },
  pending: [{
    id: 'dev-cccccccccccccccccc', name: '新手机', createdAt: new Date(Date.now() - 20_000).toISOString(),
    expiresAt: new Date(Date.now() + 160_000).toISOString(), pairCode: '246813', hasTicket: true, expired: false,
  }],
  audit: [
    { at: new Date(Date.now() - 6 * 60_000).toISOString(), action: 'pair-code', ok: true, code: '', deviceId: '', note: '' },
    { at: new Date(Date.now() - 5 * 60_000).toISOString(), action: 'pair-confirm', ok: true, code: '', deviceId: 'dev-aaaaaaaaaaaaaaaaaa', note: '' },
    { at: new Date(Date.now() - 4 * 60_000).toISOString(), action: 'mobile-session', ok: true, code: '', deviceId: 'dev-aaaaaaaaaaaaaaaaaa', note: '' },
    { at: new Date(Date.now() - 3 * 60_000).toISOString(), action: 'upload', ok: true, code: '', deviceId: 'dev-aaaaaaaaaaaaaaaaaa', note: '' },
    { at: new Date(Date.now() - 2 * 60_000).toISOString(), action: 'mobile-peer-reject', ok: false, code: 'MOBILE_NOT_PRIVATE_PEER', deviceId: '', note: '' },
    { at: new Date(Date.now() - 1 * 60_000).toISOString(), action: 'mobile-rename', ok: true, code: '', deviceId: 'dev-aaaaaaaaaaaaaaaaaa', note: '' },
  ],
  lastError: '', warnings: [],
  settings: {
    enabled: true, port: 3199, bindHost: '0.0.0.0', pairingWindowSec: 300, maxDevices: 8,
    messagePerMin: 30, imageMaxBytes: 20971520, replyWindowMs: 3000,
    uploadRetentionDays: 30, outboxRetentionDays: 7, auditRetentionDays: 90,
    requireConfirmForDanger: true, allowPublicPeer: false,
    remote: { enabled: true, allowTailnet: true },
  },
};
const MOCK_MOBILE_SOURCE = `(() => {
  const fixture = ${JSON.stringify(MOCK_MOBILE_FIXTURE)};
  const nativeFetch = window.fetch.bind(window);
  const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : String((input && input.url) || '');
    // P65-R17：桌面「作品回收站与分组」最小卡用假数据（计数 + 最近两条标题），便于截图证据。
    if (url.indexOf('/api/mobile-works') >= 0) {
      const at = new Date(Date.now() - 3600000).toISOString();
      return reply({ ok: true, groupCount: 3, hiddenCount: 2, recent: [
        { id: 'p_0123456789abcdef0123', title: '海边的下午', type: 'painting', at },
        { id: 'v_0123456789abcdef0123', title: '窗边的光（视频片段）', type: 'video', at },
      ] });
    }
    if (url.indexOf('/api/mobile') >= 0) {
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (method === 'POST') {
        let body = {};
        try { body = JSON.parse((init && init.body) || '{}'); } catch (e) {}
        if (body.action === 'pair' || body.action === 'regen') {
          return reply({ ...fixture, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220"><rect width="220" height="220" fill="#fff"/><path d="M20 20h60v60H20zM140 20h60v60h-60zM20 140h60v60H20zM100 100h40v40h-40z" fill="#111"/></svg>', url: fixture.lanUrls[0], expiresAt: new Date(Date.now() + 300000).toISOString() });
        }
        if (body.action === 'test') return reply({ ok: true, reachable: true, url: fixture.lanUrls[0] });
        return reply({ ...fixture, saved: true });
      }
      return reply(fixture);
    }
    return nativeFetch(input, init);
  };
})();`;
const WIDTHS = valueOf('--widths', '1440x1000,1100x900')
  .split(',').map((s) => s.trim()).filter(Boolean)
  .map((s) => {
    const [w, h] = s.split('x').map(Number);
    return { width: w, height: h };
  }).filter((s) => Number.isInteger(s.width) && Number.isInteger(s.height));

const PAGES = [
  ['overview', '开关'],
  ['about', '更新与关于'],
  ['about-params', '更新与关于'],
  ['qq', 'QQ'],
  ['bili', 'bilibili'],
  ['inner', '内心活动'],
  ['memory-console', '记忆'],
  ['text', '文字'],
  ['video', '视频'],
  ['music', '音乐'],
  ['paint', '画画'],
  // P71-S12：技能 → 桌宠页（形态/大小/鲸鱼/飞行/电脑权限/电脑任务）纳入浅深/多宽截图。
  ['pet', '桌宠'],
  ['tools', '工具'],
  ['security', '安全与隐私'],
  ['mobile', '手机端'],
  ['mobile-works', '手机端'],
];

const EDGE = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!EDGE) throw new Error('找不到 Edge：' + EDGE_CANDIDATES.join(' / '));
if (!THEMES.length) throw new Error('--themes 只接受 light,dark');
if (!WIDTHS.length) throw new Error('--widths 格式应为 1440x1000,1100x900');

async function waitJson(url, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {}
    await sleep(300);
  }
  throw new Error(`timeout waiting ${url}`);
}

const edge = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--window-size=1440,1000', 'about:blank',
], { stdio: 'ignore', windowsHide: true });

try {
  await waitJson(`http://127.0.0.1:${PORT}/json/version`);
  const tab = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const pageErrors = [];
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.method === 'Runtime.exceptionThrown') {
      const text = msg.params?.exceptionDetails?.exception?.description
        || msg.params?.exceptionDetails?.text
        || 'unknown exception';
      pageErrors.push(String(text).split('\n')[0].slice(0, 240));
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluate failed');
    return r.result?.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  // 无头 Edge 可能默认报 prefers-reduced-motion: reduce；主题截图不需要它。
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  if (MOCK_CONSOLE) await send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK_CONSOLE_SOURCE });
  if (MOCK_MOBILE) await send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK_MOBILE_SOURCE });
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const cookie = discoverDshSessionCookie(DSH);
  if (!cookie) throw new Error(`读不到 DSH 会话 cookie：${DSH}`);
  const [name, ...rest] = cookie.split('=');
  await send('Network.setCookie', { name, value: rest.join('='), domain: '127.0.0.1', path: '/' });
  await send('Page.navigate', { url: DSH });
  await sleep(5000);

  await evaluate(`(() => { try { window.__DSH_STARTUP_API__?.skip(); } catch {} })()`);
  await sleep(2000);
  const opened = await evaluate(`(async() => {
    const names=new Set(['dsh-genzai-sim-agi','GENZAI']);
    const seen=[];
    const candidates=[...document.querySelectorAll('button,a,[role="button"]')]
      .filter((e)=>names.has((e.innerText||'').trim()) && !e.closest('.qbw-sidebar'));
    for(const target of candidates){
      const label=(target.innerText||'').trim();
      if(seen.includes(label) && seen.length>3) continue;
      seen.push(label);
      try{ target.click(); }catch{}
      for(let i=0;i<20;i+=1){
        await new Promise((r)=>setTimeout(r,500));
        if(document.querySelector('.qbw-sidebar')) return { ok:true, label, count:candidates.length };
      }
    }
    return { ok:false, candidates:candidates.map((e)=>(e.innerText||'').trim()), seen };
  })()`);
  if (!opened?.ok) throw new Error(`左侧栏找不到 GENZAI 入口；候选：${JSON.stringify(opened)}`);
  console.log('sidebar:', opened.label);

  let navCount = 0;
  for (let i = 0; i < 60; i += 1) {
    navCount = await evaluate(`document.querySelectorAll('.qbw-sidebar button').length`);
    if (navCount >= 10) break;
    await sleep(500);
  }
  if (navCount < 10) throw new Error(`控制台没有挂载（侧栏按钮 ${navCount} 个）`);
  console.log('console ready: nav buttons', navCount);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const rootReport = { generatedAt: new Date().toISOString(), dsh: DSH, out: OUT_DIR, themes: [], errors: [] };

  for (const theme of THEMES) {
    const themeDir = path.join(OUT_DIR, theme);
    fs.mkdirSync(themeDir, { recursive: true });
    const report = { generatedAt: new Date().toISOString(), dsh: DSH, out: themeDir, theme, pages: [], errors: [] };
    // 只改无头页面：不写 DSH 的 ui-theme 偏好。
    await evaluate(`(() => {
      document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
      document.documentElement.style.colorScheme = ${JSON.stringify(theme)};
      window.scrollTo(0,0);
    })()`);
    await sleep(600);

    for (const [id, label] of PAGES) {
      if (ONLY.length && !ONLY.includes(id)) continue;
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
      await sleep(250);
      const clicked = await evaluate(`(() => {
        const b=[...document.querySelectorAll('.qbw-sidebar button')].find(e=>(e.innerText||'').includes(${JSON.stringify(label)}));
        if(!b) return 'not-found';
        b.click(); return 'clicked';
      })()`);
      if (clicked !== 'clicked') {
        report.errors.push(`${id} ${label}: 导航按钮找不到`);
        console.log('skip', theme, id, label, clicked);
        continue;
      }
      await sleep(900);
      if (id === 'mobile' || id === 'mobile-works') {
        // P57-R15：截图前点一次「一键自检」，让五行结果出现在证据里（只读）。
        if (id === 'mobile') {
          const checked = await evaluate(`(() => {
            const b=[...document.querySelectorAll('button')].find(e=>(e.innerText||'').trim()==='一键自检');
            if(!b) return false;
            b.click(); return true;
          })()`);
          if (!checked) report.errors.push('mobile: 一键自检按钮找不到');
          await sleep(4200); // 等「自检完成」toast 淡出，截图别挡底部
        }
        // 桌宠/FAB 是 DSH 固定浮层，会盖住右下角；截图时只隐藏无头页里的它，不改设置。
        await evaluate(`(() => {
          const vw=innerWidth, vh=innerHeight;
          for (const el of document.querySelectorAll('body *')) {
            const cs=getComputedStyle(el);
            if (cs.position !== 'fixed') continue;
            const r=el.getBoundingClientRect();
            if (r.width>180 && r.height>180 && r.right>vw-30 && r.bottom>vh-30) el.style.display='none';
          }
        })()`);
      }
      if (id === 'memory-console') {
        const openedConsole = await evaluate(`(() => {
          const b=[...document.querySelectorAll('.qbw-mem-seg button')].find(e=>(e.innerText||'').trim()==='瞬时');
          if(!b) return false;
          b.click(); return true;
        })()`);
        if (!openedConsole) report.errors.push('memory-console: 瞬时页签找不到');
        await sleep(900);
        // 桌宠/FAB 是 DSH 的固定浮层，会盖住发送按钮；截图时只隐藏无头页里的它，不改设置。
        await evaluate(`(() => {
          const vw=innerWidth, vh=innerHeight;
          for (const el of document.querySelectorAll('body *')) {
            const cs=getComputedStyle(el);
            if (cs.position !== 'fixed') continue;
            const r=el.getBoundingClientRect();
            if (r.width>180 && r.height>180 && r.right>vw-30 && r.bottom>vh-30) el.style.display='none';
          }
        })()`);
      }
      if (id === 'about-params') {
        const openedParams = await evaluate(`(() => {
          const b=document.querySelector('.qbw-params-head');
          if(!b) return false;
          b.click(); return true;
        })()`);
        if (!openedParams) report.errors.push('about-params: 参数中心折叠条找不到');
        await sleep(800);
      }
      await evaluate(`(() => {
        const b=document.querySelector('.qbw-body');
        if (b) {
          ${id === 'about-params'
            ? "const h=document.querySelector('.qbw-params-head'); b.scrollTop = h ? Math.max(0, h.offsetTop - 8) : b.scrollHeight;"
            : id === 'memory-console'
              ? "const c=document.querySelector('.qbw-console'); if(c){ b.scrollTop = c.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - 8; } else { b.scrollTop = 0; }"
              : id === 'mobile-works'
                ? "const w=document.querySelector('.qbw-mobile-works'); b.scrollTop = w ? w.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - 8 : b.scrollHeight;"
                : "b.scrollTop = 0;"}
        }
        window.scrollTo(0,0);
      })()`);
      await sleep(250);

      const shots = [];
      for (const size of WIDTHS) {
        await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
        await sleep(450);
        // 尺寸切换后可能触发重渲染；再确保主题仍是我们设定的。
        await evaluate(`(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
          document.documentElement.style.colorScheme = ${JSON.stringify(theme)};
          const b=document.querySelector('.qbw-body');
          if (b) {
            ${id === 'about-params'
              ? "const h=document.querySelector('.qbw-params-head'); b.scrollTop = h ? Math.max(0, h.offsetTop - 8) : b.scrollHeight;"
              : id === 'memory-console'
                ? "const c=document.querySelector('.qbw-console'); if(c){ b.scrollTop = c.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - 8; } else { b.scrollTop = 0; }"
                : id === 'mobile-works'
                  ? "const w=document.querySelector('.qbw-mobile-works'); b.scrollTop = w ? w.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - 8 : b.scrollHeight;"
                  : "b.scrollTop = 0;"}
          }
          window.scrollTo(0,0);
        })()`);
        await sleep(200);
        const metrics = await evaluate(`(() => {
          const body=document.querySelector('.qbw-body');
          const main=document.querySelector('.qbw-main');
          const rect=(el)=>el?{w:Math.round(el.getBoundingClientRect().width),h:Math.round(el.getBoundingClientRect().height)}:null;
          return {
            viewport:{w:innerWidth,h:innerHeight},
            dark: document.body.hasAttribute('data-ds-dark-theme'),
            docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            bodyOverflowX: body ? body.scrollWidth - body.clientWidth : 0,
            main: rect(main), body: rect(body),
            cardBg: (() => { const c=document.querySelector('.qbw-status-card'); return c ? getComputedStyle(c).backgroundColor : ''; })(),
            appColor: (() => { const a=document.querySelector('.qbw-app'); return a ? getComputedStyle(a).color : ''; })(),
          };
        })()`);
        const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const file = path.join(themeDir, `${id}-${size.width}x${size.height}.png`);
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        shots.push({ size, file, metrics });
      }
      report.pages.push({ id, label, shots });
      const maxOverflow = Math.max(0, ...shots.map((s) => Math.max(s.metrics.docOverflowX, s.metrics.bodyOverflowX)));
      console.log(`${theme.padEnd(5)} ${id.padEnd(12)} ${label.padEnd(8)} shots=${shots.length} overflowX=${maxOverflow}px`);
    }
    report.errors.push(...pageErrors);
    fs.writeFileSync(path.join(themeDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    rootReport.themes.push({ theme, dir: themeDir, pages: report.pages.map((p) => p.id), errors: report.errors });
  }

  rootReport.errors.push(...pageErrors);
  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), `${JSON.stringify(rootReport, null, 2)}\n`, 'utf8');
  console.log(`\nreport: ${path.join(OUT_DIR, 'report.json')}`);
  if (pageErrors.length) console.log(`page errors: ${pageErrors.length}`);
  ws.close();
} finally {
  try { edge.kill(); } catch {}
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
}
