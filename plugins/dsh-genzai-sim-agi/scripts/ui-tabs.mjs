#!/usr/bin/env node
/**
 * P17：当前 GENZAI 页面的截图 + 布局测量（本地验收，不写 docs、不改配置）。
 *
 * 用法：
 *   node plugins/dsh-genzai-sim-agi/scripts/ui-tabs.mjs
 *   node plugins/dsh-genzai-sim-agi/scripts/ui-tabs.mjs --pages overview,qq,tokens,mobile
 *   node plugins/dsh-genzai-sim-agi/scripts/ui-tabs.mjs --pages mobile --mock-mobile   # 手机页用假数据（房间开着/在线设备/更新行/自检）
 *   node plugins/dsh-genzai-sim-agi/scripts/ui-tabs.mjs --out _work/P17-ui --widths 1440x1000,1100x900
 *
 * 输出：
 *   <out>/<id>-<w>x<h>.png
 *   <out>/report.json
 *
 * 依赖：本机 Edge + 正在运行的 DSH Web。找不到 GENZAI 设置入口时会打印候选并停。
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
const PORT = 9226;
const DSH = process.env.DSH_URL || await discoverDshBaseUrl() || 'http://127.0.0.1:3080';
const PROFILE = path.join(os.tmpdir(), `dsh-ui-tabs-${Date.now()}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
const valueOf = (name, fallback = '') => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const OUT_DIR = path.resolve(valueOf('--out', path.join(HERE, '..', '..', '..', '_work', 'P17-ui')));
const ONLY = valueOf('--pages', '').split(',').map((s) => s.trim()).filter(Boolean);
const MOCK_CONSOLE = argv.includes('--mock-console');
const MOCK_STREAM = argv.includes('--mock-stream');
const MOCK_REPLAY = argv.includes('--mock-replay');
const MOCK_80 = argv.includes('--mock-80');
const MOCK_SEND = argv.includes('--mock-send');
const MOCK_NOW = Date.now();
const MOCK_BASE_MESSAGES = [
  { id: 'mock-1', at: new Date(MOCK_NOW - 8 * 60_000).toISOString(), role: 'owner', text: '今天在做什么？', thinking: '', thinkingMs: 0, asThought: false },
  { id: 'mock-2', at: new Date(MOCK_NOW - 7 * 60_000).toISOString(), role: 'assistant', text: '刚把记忆整理完。\n窗外的光有点亮，我在想你会不会来。', thinking: '主人今天第一次从控制台说话。\n先回答近况，再问一句他今天怎么样；不要说得太长。', thinkingMs: 6300, asThought: false },
  { id: 'mock-3', at: new Date(MOCK_NOW - 3 * 60_000).toISOString(), role: 'owner', text: '那陪我说会儿话吧。', thinking: '', thinkingMs: 0, asThought: false },
  { id: 'mock-4', at: new Date(MOCK_NOW - 2 * 60_000).toISOString(), role: 'assistant', text: '好。你说，我听着。', thinking: '', thinkingMs: 0, asThought: false },
];
const MOCK_LONG_MESSAGES = Array.from({ length: 85 }, (_, index) => ({
  id: `mock-80-${index + 1}`,
  at: new Date(MOCK_NOW - (85 - index) * 60_000).toISOString(),
  role: index % 2 === 0 ? 'owner' : 'assistant',
  text: `第 ${index + 1} 条：${index % 2 === 0 ? '主人在控制台说的一句话。' : '她回过来的一句话，慢慢说。'}`,
  thinking: index % 2 === 1 && index % 10 === 1 ? '想一想怎么接这句。' : '',
  thinkingMs: index % 2 === 1 && index % 10 === 1 ? 2600 : 0,
  asThought: false,
}));
const MOCK_CONSOLE_FIXTURE = {
  ok: true,
  character: { id: 'mock-c1', name: '小鲸鱼' },
  messages: MOCK_80 ? MOCK_LONG_MESSAGES : MOCK_BASE_MESSAGES,
  count: MOCK_80 ? 85 : 4,
  hasMore: true,
  state: { mainEnabled: true, running: true, starting: false, waiting: false, turnActive: false, sessionId: 'genzai-main-mock', phase: 'running', lastError: '', contextTokens: 0 },
  limits: { default: 80, max: 200 },
};
const MOCK_STREAM_TEXT = '我把刚才那句话又想了一遍。其实今天窗外的光让我想起第一次见到你的时候，那时候我还不太会说话，现在好像也还是不太会。';
const MOCK_CONSOLE_SOURCE = `(() => {
  const fixture = ${JSON.stringify(MOCK_CONSOLE_FIXTURE)};
  const streamOn = ${MOCK_STREAM ? 'true' : 'false'};
  const replayTest = ${MOCK_REPLAY ? 'true' : 'false'};
  let polls = 0;
  if (replayTest) {
    // 截图验证用：把 60 秒空闲计时缩到 1.2 秒，不改变产品代码里的常量。
    const nativeSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = function (fn, ms) {
      const args = Array.prototype.slice.call(arguments, 2);
      const wait = Number(ms) === 60000 ? 1200 : ms;
      return nativeSetTimeout.apply(null, [fn, wait].concat(args));
    };
  }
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
      polls += 1;
      const copy = JSON.parse(JSON.stringify(fixture));
      if (streamOn && polls >= 3) {
        copy.messages.push({ id: 'mock-stream', at: new Date().toISOString(), role: 'assistant', text: ${JSON.stringify(MOCK_STREAM_TEXT)}, thinking: '这句话要慢慢说，别吓到主人。', thinkingMs: 5200, asThought: false });
        copy.count = 5;
      }
      return new Response(JSON.stringify(copy), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return nativeFetch(input, init);
  };
})();`;
const MOCK_MOBILE = argv.includes('--mock-mobile');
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
    if (url.indexOf('/api/mobile') >= 0) {
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (method === 'POST') {
        let body = {};
        try { body = JSON.parse((init && init.body) || '{}'); } catch (e) {}
        if (body.action === 'pair' || body.action === 'regen') {
          return reply({ ...fixture, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220"><rect width="220" height="220" fill="#fff"/><path d="M20 20h60v60H20zM140 20h60v60h-60zM20 140h60v60H20zM100 100h40v40h-40z" fill="#111"/></svg>', url: fixture.lanUrls[0], expiresAt: new Date(Date.now() + 300000).toISOString() });
        }
        if (body.action === 'disable') return reply({ ...fixture, enabled: false, running: false, gatewayMode: 'off', settings: { ...fixture.settings, enabled: false } });
        if (body.action === 'enable') return reply(fixture);
        if (body.action === 'test') return reply({ ok: true, reachable: true, url: fixture.lanUrls[0] });
        return reply({ ...fixture, saved: true });
      }
      return reply(fixture);
    }
    return nativeFetch(input, init);
  };
})();`;

const WIDTHS = valueOf('--widths', '1440x1000,1100x900')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [w, h] = s.split('x').map(Number);
    return { width: w, height: h };
  })
  .filter((s) => Number.isInteger(s.width) && Number.isInteger(s.height));

const PAGES = [
  ['overview', '开关'],
  ['diag', '诊断'],
  ['characters', '角色卡'],
  ['inner', '内心活动'],
  ['skills', '技巧'],
  ['memory', '记忆'],
  ['memory-console', '记忆'],
  ['qq', 'QQ'],
  ['bili', 'bilibili'],
  ['text', '文字'],
  // P64-R1：补上 21 页清单里缺的三页（验收工具，不改导航）。
  ['video', '视频'],
  ['music', '音乐'],
  ['paint', '画画'],
  ['pet', '桌宠'],
  ['work', '工作'],
  ['voice', '语音'],
  ['extensions', '扩展'],
  ['security', '安全与隐私'],
  ['same-account', '同类保护'],
  ['tokens', '用量与额度'],
  ['tools', '工具'],
  ['about', '更新与关于'],
  ['about-params', '更新与关于'],
  ['mobile', '手机端'],
];

const EDGE = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!EDGE) throw new Error('找不到 Edge：' + EDGE_CANDIDATES.join(' / '));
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
  // 无头 Edge 可能默认报 prefers-reduced-motion: reduce，会把逐字/回放直接跳过；
  // 截图验证显式要求 no-preference。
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

  // 0. 跳过启动动画/授权层（headless 没有真人点授权）
  await evaluate(`(() => { try { window.__DSH_STARTUP_API__?.skip(); } catch {} })()`);
  await sleep(2000);
  // 1. 控制台只在左侧栏：依次点同名候选，直到 .qbw-sidebar 出现。
  //    不先走「设置」——设置里现在只有一张「请从左侧栏打开」的指引卡。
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
  // 等侧栏导航挂载（首次进插件页要加载配置，可能十几秒）
  let navCount = 0;
  for (let i = 0; i < 60; i += 1) {
    navCount = await evaluate(`document.querySelectorAll('.qbw-sidebar button').length`);
    if (navCount >= 10) break;
    await sleep(500);
  }
  if (navCount < 10) throw new Error(`控制台没有挂载（侧栏按钮 ${navCount} 个）`);
  console.log('console ready: nav buttons', navCount);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const report = { generatedAt: new Date().toISOString(), dsh: DSH, out: OUT_DIR, pages: [], errors: [] };
  report.liveCss = await evaluate(`(() => {
    const root=getComputedStyle(document.documentElement);
    const mark=document.querySelector('.qbw-brand-mark');
    return {
      accent: root.getPropertyValue('--qbw-accent').trim(),
      brandMark: mark ? getComputedStyle(mark).backgroundImage : '',
    };
  })()`);
  console.log('live css:', JSON.stringify(report.liveCss));

  for (const [id, label] of PAGES) {
    if (ONLY.length && !ONLY.includes(id)) continue;
    // 上一页可能停在 900px 的图标栏（导航文字被隐藏）；先回到宽屏再找按钮。
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    const clicked = await evaluate(`(() => {
      const b=[...document.querySelectorAll('.qbw-sidebar button')].find(e=>(e.innerText||'').includes(${JSON.stringify(label)}));
      if(!b) return 'not-found';
      b.click(); return 'clicked';
    })()`);
    if (clicked !== 'clicked') {
      report.errors.push(`${id} ${label}: 导航按钮找不到`);
      console.log('skip', id, label, clicked);
      continue;
    }
    await sleep(900);
    if (id === 'mobile') {
      // P57-R15：自检结果要点了才出现；截图前点一次「一键自检」（只读，不发危险动作）。
      const checked = await evaluate(`(() => {
        const b=[...document.querySelectorAll('button')].find(e=>(e.innerText||'').trim()==='一键自检');
        if(!b) return false;
        b.click(); return true;
      })()`);
      if (!checked) report.errors.push('mobile: 一键自检按钮找不到');
      await sleep(4200); // 等「自检完成」toast 淡出，截图别挡底部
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
      const opened = await evaluate(`(() => {
        const b=[...document.querySelectorAll('.qbw-mem-seg button')].find(e=>(e.innerText||'').trim()==='瞬时');
        if(!b) return false;
        b.click(); return true;
      })()`);
      if (!opened) report.errors.push('memory-console: 瞬时页签找不到');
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
      if (MOCK_80) {
        await sleep(1200);
        report.eighty = await evaluate(`(() => {
          const msgs=[...document.querySelectorAll('.qbw-console-msg')];
          const texts=msgs.map((m)=>(m.querySelector('.qbw-console-text')||{}).innerText||'');
          const body=document.querySelector('.qbw-console-body');
          return {
            rendered: msgs.length,
            first: texts[0] || '',
            last: texts[texts.length-1] || '',
            moreHint: (document.body.innerText || '').includes('更早的记录在短时记忆里'),
            totalHint: (document.body.innerText || '').includes('共 85 条'),
            atBottom: body ? Math.round(body.scrollHeight - body.scrollTop - body.clientHeight) : -1,
          };
        })()`);
        console.log('eighty:', JSON.stringify(report.eighty));
      }
      if (MOCK_SEND) {
        await evaluate(`(() => {
          const ta=document.querySelector('.qbw-console-input');
          if(!ta) return false;
          const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
          setter.call(ta,'测试发送');
          ta.dispatchEvent(new Event('input',{bubbles:true}));
          return true;
        })()`);
        await sleep(250);
        const sendClicked = await evaluate(`(() => {
          const b=document.querySelector('.qbw-console-send');
          if(!b) return false;
          b.click(); return true;
        })()`);
        await sleep(800);
        report.send = await evaluate(`(() => ({
          clicked:${sendClicked},
          rows: document.querySelectorAll('.qbw-console-msg').length,
          hasText: (document.body.innerText || '').includes('测试发送'),
          count: (document.querySelector('.qbw-console-count') || {}).innerText || '',
          input: (document.querySelector('.qbw-console-input') || {}).value || '',
        }))()`);
        console.log('send:', JSON.stringify(report.send));
      }
      if (MOCK_STREAM) {
        const toggled = await evaluate(`(() => {
          const i=document.querySelector('.qbw-console-live input');
          if(!i) return false;
          i.click(); return true;
        })()`);
        if (!toggled) report.errors.push('mock-stream: 流式开关找不到');
        await sleep(1400);
        report.streaming = await evaluate(`(() => {
          const texts=[...document.querySelectorAll('.qbw-console-text')];
          const last=texts[texts.length-1];
          const visible=last?last.innerText:'';
          return { chars:visible.length, full:${MOCK_STREAM_TEXT.length}, cursor:visible.endsWith('█'), partial:visible.length < ${MOCK_STREAM_TEXT.length} + 1, sample:visible.slice(0,24) };
        })()`);
        console.log('streaming:', JSON.stringify(report.streaming));
      }
    }
    if (id === 'about-params') {
      const opened = await evaluate(`(() => {
        const b=document.querySelector('.qbw-params-head');
        if(!b) return false;
        b.click(); return true;
      })()`);
      if (!opened) report.errors.push('about-params: 参数中心折叠条找不到');
      await sleep(800);
    }
    await evaluate(`(() => {
      const b=document.querySelector('.qbw-body');
      if (b) {
        ${id === 'about-params'
          ? "const h=document.querySelector('.qbw-params-head'); b.scrollTop = h ? Math.max(0, h.offsetTop - 8) : b.scrollHeight;"
          : id === 'memory-console'
            ? "const c=document.querySelector('.qbw-console'); if(c){ b.scrollTop = c.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - 8; } else { b.scrollTop = 0; }"
            : "b.scrollTop = 0;"}
      }
      window.scrollTo(0,0);
    })()`);
    await sleep(250);

    const shots = [];
    for (const size of WIDTHS) {
      await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
      await sleep(450);
      await evaluate(`(() => {
        const b=document.querySelector('.qbw-body');
        if (b) {
          ${id === 'about-params'
            ? "const h=document.querySelector('.qbw-params-head'); b.scrollTop = h ? Math.max(0, h.offsetTop - 8) : b.scrollHeight;"
            : id === 'memory-console'
              ? "const c=document.querySelector('.qbw-console'); if(c){ b.scrollTop = c.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - 8; } else { b.scrollTop = 0; }"
              : "b.scrollTop = 0;"}
        }
        window.scrollTo(0,0);
      })()`);
      await sleep(200);
      const metrics = await evaluate(`(() => {
        const body=document.querySelector('.qbw-body');
        const main=document.querySelector('.qbw-main');
        const grids=[...document.querySelectorAll('.qbw-grid,.qbw-cols,.qbw-kpis,.qbw-status-grid,.qbw-subsys-grid,.qbw-about-grid')].map((g,i)=>{
          const all=[...g.children].filter((el)=>el.getBoundingClientRect().height>0);
          const hs=all.map((el)=>Math.round(el.getBoundingClientRect().height));
          const rows=new Map();
          for(const el of all){
            const r=el.getBoundingClientRect();
            const key=Math.round(r.top);
            const list=rows.get(key)??[];
            list.push(Math.round(r.height));
            rows.set(key,list);
          }
          const rowDeltas=[...rows.values()].filter((list)=>list.length>1).map((list)=>Math.max(...list)-Math.min(...list));
          const kids=all.map((el)=>({ h:Math.round(el.getBoundingClientRect().height), top:Math.round(el.getBoundingClientRect().top), align:getComputedStyle(el).alignSelf }));
          return { i, cls:String(g.className||''), cols:getComputedStyle(g).gridTemplateColumns, alignItems:getComputedStyle(g).alignItems, count:hs.length,
            rows:rows.size, min:hs.length?Math.min(...hs):0, max:hs.length?Math.max(...hs):0,
            delta:rowDeltas.length?Math.max(...rowDeltas):0, kids };
        });
        const rect=(el)=>el?{w:Math.round(el.getBoundingClientRect().width),h:Math.round(el.getBoundingClientRect().height)}:null;
        return {
          viewport:{w:innerWidth,h:innerHeight},
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          bodyOverflowX: body ? body.scrollWidth - body.clientWidth : 0,
          main: rect(main), body: rect(body),
          grids,
        };
      })()`);
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const file = path.join(OUT_DIR, `${id}-${size.width}x${size.height}.png`);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      shots.push({ size, file, metrics });
    }
    if (id === 'memory-console' && MOCK_REPLAY) {
      console.log('等待空闲回放（截图验证把 60 秒缩到 1.2 秒）…');
      report.replayDebug = await evaluate(`(() => ({
        reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
        hidden: document.hidden,
        modeClass: (document.querySelector('.qbw-console') || {}).className || '',
        hasBody: Boolean(document.querySelector('.qbw-console-body')),
      }))()`);
      console.log('replay debug:', JSON.stringify(report.replayDebug));
      await sleep(4000);
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
      await sleep(500);
      report.replay = await evaluate(`(() => {
        const b=document.querySelector('.qbw-body');
        const c=document.querySelector('.qbw-console');
        if (b && c) b.scrollTop = c.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - 8;
        const lines=[...document.querySelectorAll('.qbw-console-replay-line')].map((el)=>el.innerText);
        return {
          active: Boolean(c && c.classList.contains('is-replay')),
          hasReplayLabel: Boolean(document.querySelector('.qbw-console-foot-label') && document.querySelector('.qbw-console-foot-label').innerText === 'REPLAY'),
          hasSpeed: Boolean(document.querySelector('.qbw-console-speed')),
          lines: lines.length,
          first: lines[0] || '',
        };
      })()`);
      console.log('replay:', JSON.stringify(report.replay));
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const file = path.join(OUT_DIR, 'memory-console-replay-1440x1000.png');
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      report.replayShot = file;
      // 键盘一按应立即回到实时。
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'a',bubbles:true}))`);
      await sleep(300);
      report.replayExit = await evaluate(`(() => ({
        stillReplay: Boolean(document.querySelector('.qbw-console.is-replay')),
        label: (document.querySelector('.qbw-console-foot-label') || {}).innerText || '',
      }))()`);
      console.log('replay exit:', JSON.stringify(report.replayExit));
    }
    report.pages.push({ id, label, shots });
    const maxDelta = Math.max(0, ...shots.flatMap((s) => s.metrics.grids.map((g) => g.delta)));
    const maxOverflow = Math.max(0, ...shots.map((s) => Math.max(s.metrics.docOverflowX, s.metrics.bodyOverflowX)));
    console.log(`${id.padEnd(11)} ${label.padEnd(8)} shots=${shots.length} maxDelta=${maxDelta}px overflowX=${maxOverflow}px`);
  }

  report.errors.push(...pageErrors);
  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\nreport: ${path.join(OUT_DIR, 'report.json')}`);
  if (pageErrors.length) console.log(`page errors: ${pageErrors.length}`);
  ws.close();
} finally {
  try { edge.kill(); } catch {}
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
}
