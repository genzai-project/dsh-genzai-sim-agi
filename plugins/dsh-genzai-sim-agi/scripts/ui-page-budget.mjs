#!/usr/bin/env node
/**
 * P48-R1：三页页面预算测量（只读，非门禁）。
 *
 * 连运行中的 DSH（src/dsh-port.js 自动发现），无头 Edge + 会话 cookie，
 * 从左侧栏进入 GENZAI，按导航量「开关 / 记忆（瞬时、短时）/ 用量与额度」。
 *
 * 用法：
 *   node plugins/dsh-genzai-sim-agi/scripts/ui-page-budget.mjs
 *   node plugins/dsh-genzai-sim-agi/scripts/ui-page-budget.mjs --pages overview,memory,tokens \
 *     --widths 1440x1000,1920x1080,1100x900 --themes light,dark --out ..\_work\P48\budget
 *
 * 输出：
 *   <out>/<theme>/<page>-<w>x<h>.png
 *   <out>/page-budget.json
 *
 * 边界：只读。不点开关、不发消息、不写配置/`data/`、不重启任何东西。
 * 深色只改无头页的 body[data-ds-dark-theme] 与 documentElement.colorScheme，不写 DSH 偏好。
 * 失败必须可读：找不到 Edge / DSH / 会话 cookie / 侧栏 / 页面 / 页签都直接报错，不静默。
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
  process.env.EDGE_PATH || '',
].filter(Boolean);
const EDGE = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
const PORT = Number(process.env.P48_CDP_PORT || 9229);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const argv = process.argv.slice(2);
const valueOf = (name, fallback = '') => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const OUT_DIR = path.resolve(valueOf('--out', path.resolve(HERE, '../../..', '_work', 'P48', 'budget')));
/** 可选：额外存一张整页长图（验收看全页；默认只截首屏）。 */
const FULL_PAGE = process.argv.includes('--full-page');
const ONLY = valueOf('--pages', 'overview,memory,tokens').split(',').map((s) => s.trim()).filter(Boolean);
const THEMES = valueOf('--themes', 'light,dark').split(',').map((s) => s.trim())
  .filter((s) => s === 'light' || s === 'dark');
const WIDTHS = valueOf('--widths', '1440x1000,1920x1080,1100x900')
  .split(',').map((s) => s.trim()).filter(Boolean)
  .map((s) => {
    const [w, h] = s.split('x').map(Number);
    return { width: w, height: h };
  })
  .filter((s) => Number.isInteger(s.width) && Number.isInteger(s.height));
if (!WIDTHS.length) throw new Error('--widths 格式应为 1440x1000,1100x900');
if (!THEMES.length) throw new Error('--themes 只接受 light,dark');
if (!EDGE) {
  throw new Error(`找不到 Edge：试过 ${EDGE_CANDIDATES.join(' / ')}（可用 EDGE_PATH 指定）`);
}

const DSH = process.env.DSH_URL || await discoverDshBaseUrl();
if (!DSH) {
  throw new Error('找不到正在运行的 DSH：请先启动 DSH（本脚本只连、不启动），或用 DSH_URL 指定地址');
}

const PAGES = [
  ['overview', '开关', '开关', null],
  ['memory', '记忆', '记忆', 'transient'],
  ['memory', '记忆', '记忆', 'short'],
  ['tokens', '用量与额度', '用量与额度', null],
  // P54-R12：视频/音乐也进预算测量；三尺寸 × 浅深 0 横向溢出。（R12 截图用夹具脚本跑，
  // 因为宿主未重启；重启后可用 `--pages video,music` 对真实接口再量一次。）
  ['video', '视频', '视频', null],
  ['music', '音乐', '音乐', null],
  // P66-S7：桌宠页也进三尺寸测量（页面只读；旧宿主未重启时 S4–S6 端点 404，页面应优雅降级不白屏）。
  ['pet', '桌宠', '桌宠', null],
];

async function waitJson(url, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {}
    await sleep(300);
  }
  throw new Error(`CDP 启动超时：${url}`);
}

const profile = path.join(os.tmpdir(), `dsh-p48-budget-${Date.now()}`);
const edge = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--window-size=1440,1000', 'about:blank',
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
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const cookie = discoverDshSessionCookie(DSH);
  if (!cookie) throw new Error(`读不到 DSH 会话 cookie：${DSH}（确认当前用户能读 DSH 的浏览器会话密钥）`);
  const [cookieName, ...cookieRest] = cookie.split('=');
  await send('Network.setCookie', { name: cookieName, value: cookieRest.join('='), domain: '127.0.0.1', path: '/' });
  await send('Page.navigate', { url: DSH });
  await sleep(5000);

  await evaluate(`(() => { try { window.__DSH_STARTUP_API__?.skip(); } catch {} })()`);
  await sleep(1800);
  const opened = await evaluate(`(async() => {
    const names = new Set(['dsh-genzai-sim-agi', 'GENZAI']);
    const seen = [];
    const candidates = [...document.querySelectorAll('button,a,[role="button"]')]
      .filter((e) => names.has((e.innerText || '').trim()) && !e.closest('.qbw-sidebar'));
    for (const target of candidates) {
      const label = (target.innerText || '').trim();
      if (seen.includes(label) && seen.length > 3) continue;
      seen.push(label);
      try { target.click(); } catch {}
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 500));
        if (document.querySelector('.qbw-sidebar')) return { ok: true, label, count: candidates.length };
      }
    }
    return { ok: false, candidates: candidates.map((e) => (e.innerText || '').trim()), seen };
  })()`);
  if (!opened?.ok) {
    throw new Error(`左侧栏找不到 GENZAI 入口；候选：${JSON.stringify(opened)}。先确认 DSH 已加载 GENZAI 插件。`);
  }
  console.log('sidebar:', opened.label);

  let navCount = 0;
  for (let i = 0; i < 60; i += 1) {
    navCount = await evaluate(`document.querySelectorAll('.qbw-sidebar button').length`);
    if (navCount >= 10) break;
    await sleep(500);
  }
  if (navCount < 10) throw new Error(`GENZAI 控制台没有挂载（侧栏按钮 ${navCount} 个）：确认插件页面能打开`);

  const hideOverlays = () => evaluate(`(() => {
    const vw = innerWidth, vh = innerHeight;
    let hidden = 0;
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed') continue;
      const r = el.getBoundingClientRect();
      if (r.width > 180 && r.height > 180 && r.right > vw - 30 && r.bottom > vh - 30) { el.style.display = 'none'; hidden += 1; }
    }
    return hidden;
  })()`);

  const clickNav = async (label) => {
    const result = await evaluate(`(() => {
      const b = [...document.querySelectorAll('.qbw-sidebar button')]
        .find((e) => (e.innerText || '').includes(${JSON.stringify(label)}));
      if (!b) return { ok: false, reason: 'not-found' };
      b.click();
      return { ok: true };
    })()`);
    if (!result?.ok) throw new Error(`导航点不到「${label}」：侧栏里没有这个按钮（当前按钮 ${navCount} 个）`);
    await sleep(900);
    const title = await evaluate(`(document.querySelector('.qbw-topbar h2') || {}).innerText || ''`);
    if (!String(title).includes(label.replace('用量与额度', '用量'))) {
      // 不直接失败：标题可能延迟；记录在 metrics.title。
    }
    return title;
  };

  const clickLayer = async (layerLabel) => {
    const ok = await evaluate(`(() => {
      const b = [...document.querySelectorAll('.qbw-mem-seg button')]
        .find((e) => (e.innerText || '').trim() === ${JSON.stringify(layerLabel)});
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!ok) throw new Error(`记忆页找不到页签「${layerLabel}」：.qbw-mem-seg 里没有`);
    await sleep(900);
  };

  const measure = () => evaluate(`(() => {
    const r = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top),
        scrollH: el.scrollHeight, clientH: el.clientHeight,
        scrollTop: Math.round(el.scrollTop),
        overflowY: cs.overflowY,
      };
    };
    const rowsOf = (nodes) => {
      const map = new Map();
      for (const el of nodes) {
        const b = el.getBoundingClientRect();
        const key = Math.round(b.top);
        const arr = map.get(key) || [];
        arr.push(Math.round(b.height));
        map.set(key, arr);
      }
      return [...map.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([top, hs]) => ({ top, count: hs.length, h: Math.max(...hs), minH: Math.min(...hs) }));
    };
    const body = document.querySelector('.qbw-body');
    const page = document.querySelector('.qbw-page');
    const topbar = document.querySelector('.qbw-topbar');
    const pills = [...document.querySelectorAll('.qbw-pill')].map((el) => {
      const b = el.getBoundingClientRect();
      return {
        text: (el.innerText || '').trim(),
        tone: [...el.classList].filter((c) => c !== 'qbw-pill').join(' ') || 'none',
        w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top),
      };
    });
    const kids = page
      ? [...page.children].map((el) => {
        const b = el.getBoundingClientRect();
        return { cls: String(el.className || ''), top: Math.round(b.top), h: Math.round(b.height) };
      })
      : [];
    const pick = (sel) => r(document.querySelector(sel));
    const tiles = [...document.querySelectorAll('.qbw-subsys-grid > *')];
    const procRows = [...document.querySelectorAll('.qbw-launch-row')];
    const metricCards = [...document.querySelectorAll('.qbw-metric-card')];
    const contextRows = [...document.querySelectorAll('.qbw-context-row')];
    const budgetCards = [...document.querySelectorAll('.qbw-budget-grid-auto > *')];
    const memTabs = [...document.querySelectorAll('.qbw-mem-seg button')];
    const memCards = [...document.querySelectorAll('.qbw-mem-cards > *')];
    const digitalTab = memTabs.find((el) => (el.innerText || '').trim() === '数字生命卡') || null;
    const firstTabTop = memTabs.length ? Math.round(memTabs[0].getBoundingClientRect().top) : null;
    const topbarH = topbar ? Math.round(topbar.getBoundingClientRect().height) : 0;
    // P66-S7：桌宠页专用量测（2 列/4 列对称、卡宽高、字号、对比度、横向溢出）。
    const petPage = document.querySelector('.qbw-pet-page');
    const pet = petPage ? (() => {
      const box = (el) => {
        const b = el.getBoundingClientRect();
        return { w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top), left: Math.round(b.left) };
      };
      const statusCards = [...petPage.querySelectorAll('.qbw-status-grid .qbw-status-card')].map((el) => ({
        ...box(el), text: (el.querySelector('.st-head') || {}).innerText || '',
      }));
      const aboutCards = [...petPage.querySelectorAll('.qbw-about-grid > *')].map((el) => ({
        ...box(el), text: ((el.querySelector('h4') || {}).innerText || '').slice(0, 20),
      }));
      const groups = [...petPage.querySelectorAll('.qbw-group')].map((el) => ({
        ...box(el), text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 24),
      }));
      const chips = [...petPage.querySelectorAll('.qbw-pet-frame-chip')].map((el) => ({
        ...box(el), overflowX: el.scrollWidth > el.clientWidth + 1,
        text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 18),
      }));
      const hintFonts = [...new Set([...petPage.querySelectorAll('.qbw-hint')]
        .map((el) => getComputedStyle(el).fontSize).filter(Boolean))];
      const bodyTextSizes = [...new Set([...petPage.querySelectorAll('span,b,h4,button,label,option')]
        .filter((el) => (el.innerText || '').trim())
        .map((el) => getComputedStyle(el).fontSize).filter(Boolean))];
      const parseRgb = (text) => {
        const str = String(text || '').trim();
        // Edge/Chromium 新版本对 token 可能算成 rgba(...)、rgb(... / ...)
        // 或 color(srgb ... / ...)；三种都认，认不出就返回 null（不瞎猜）。
        const m = str.match(/rgba?\\(([^)]+)\\)/);
        if (m) {
          const parts = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number);
          if (parts.length >= 3 && parts.slice(0, 3).every((v) => Number.isFinite(v))) {
            return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
          }
        }
        const c = str.match(/color\\(srgb\\s+([^)]+)\\)/);
        if (c) {
          const parts = c[1].split(/[\\s/]+/).filter(Boolean).map(Number);
          if (parts.length >= 3 && parts.slice(0, 3).every((v) => Number.isFinite(v))) {
            return { r: parts[0] * 255, g: parts[1] * 255, b: parts[2] * 255, a: parts.length > 3 ? parts[3] : 1 };
          }
        }
        return null;
      };
      const lum = (rgb) => {
        const channel = (value) => {
          const v = value / 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
      };
      const solidBg = (el) => {
        let node = el;
        while (node) {
          const cs = getComputedStyle(node);
          const c = parseRgb(cs.backgroundColor);
          if (c && c.a >= 0.99) return c;
          node = node.parentElement;
        }
        const fallback = getComputedStyle(document.body).backgroundColor || getComputedStyle(document.documentElement).backgroundColor;
        return parseRgb(fallback) || (document.body.hasAttribute('data-ds-dark-theme')
          ? { r: 28, g: 28, b: 30, a: 1 } : { r: 255, g: 255, b: 255, a: 1 });
      };
      const contrast = [];
      const contrastRaw = [];
      for (const el of petPage.querySelectorAll('.qbw-hint,.qbw-pet-frame-chip b,.qbw-pet-frame-chip span,.qbw-pet-wb-card h4,.qbw-pet-phase-value')) {
        if (!(el.innerText || '').trim()) continue;
        const color = getComputedStyle(el).color;
        if (contrastRaw.length < 3) contrastRaw.push({ color, text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 16) });
        const fg = parseRgb(color);
        if (!fg) continue;
        const bg = solidBg(el);
        const l1 = lum(fg);
        const l2 = lum(bg);
        const ratio = Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
        contrast.push({ text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 24), ratio, color });
      }
      const lowContrast = contrast.filter((item) => item.ratio < 4.5);
      return {
        width: Math.round(petPage.getBoundingClientRect().width),
        statusCards,
        statusRows: rowsOf(petPage.querySelectorAll('.qbw-status-grid .qbw-status-card')),
        aboutCards,
        groups,
        chips,
        chipOverflow: chips.filter((item) => item.overflowX).length,
        fonts: { hints: hintFonts.sort(), min: bodyTextSizes.sort((a, b) => parseFloat(a) - parseFloat(b))[0] || '', sizes: bodyTextSizes.sort((a, b) => parseFloat(a) - parseFloat(b)) },
        contrast: { samples: contrast.length, low: lowContrast, min: contrast.length ? Math.min(...contrast.map((item) => item.ratio)) : null, raw: contrastRaw, debug: (() => {
          try {
            const el = petPage.querySelector('.qbw-hint');
            const color = getComputedStyle(el).color;
            return { color, parsed: parseRgb(color), bg: solidBg(el) };
          } catch (error) { return String(error && error.message ? error.message : error); }
        })() },
        errorBars: petPage.querySelectorAll('.qbw-error,.qbw-errbar').length,
      };
    })() : null;
    return {
      title: (document.querySelector('.qbw-topbar h2') || {}).innerText || '',
      viewport: { w: innerWidth, h: innerHeight },
      docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflowX: body ? body.scrollWidth - body.clientWidth : 0,
      body: body ? {
        h: Math.round(body.getBoundingClientRect().height),
        scrollH: body.scrollHeight,
        clientH: body.clientHeight,
        scrollTop: Math.round(body.scrollTop),
        screens: +(body.scrollHeight / Math.max(1, body.clientHeight)).toFixed(2),
        padTop: getComputedStyle(body).paddingTop,
        padBottom: getComputedStyle(body).paddingBottom,
      } : null,
      page: page ? { w: Math.round(page.getBoundingClientRect().width), h: Math.round(page.getBoundingClientRect().height), top: Math.round(page.getBoundingClientRect().top) } : null,
      topbar: { h: topbarH, titleMinH: (() => { const el = document.querySelector('.qbw-topbar > div:first-child'); return el ? Math.round(el.getBoundingClientRect().height) : null; })() },
      pills: { count: pills.length, totalW: pills.reduce((n, p) => n + p.w, 0), rows: rowsOf([...document.querySelectorAll('.qbw-pill')]).length, items: pills },
      pageKids: kids,
      blocks: {
        faceStrip: pick('.qbw-face-strip'),
        subsysCard: pick('.qbw-subsys-card'),
        subsysGrid: pick('.qbw-subsys-grid'),
        subsysBar: pick('.qbw-subsys-bar'),
        subsysActions: pick('.qbw-subsys-actions'),
        faceBoard: pick('.qbw-face-board'),
        launch: pick('.qbw-launch'),
        sectionHead: pick('.qbw-section-head'),
        metricGrid: pick('.qbw-metric-grid'),
        contextCard: pick('.qbw-context-card'),
        memCards: pick('.qbw-mem-cards'),
        memTotal: pick('.qbw-mem-total'),
        memSwitchRow: pick('.qbw-mem-switchrow'),
        memSeg: pick('.qbw-mem-seg'),
        memToolbar: pick('.qbw-console-toolbar'),
        console: pick('.qbw-console'),
        consoleHead: pick('.qbw-console-head'),
        consoleBody: pick('.qbw-console-body'),
        consoleComposer: pick('.qbw-console-composer'),
        consoleInput: pick('.qbw-console-input'),
        consoleSendRow: pick('.qbw-console-sendrow'),
        consoleFoot: pick('.qbw-console-foot'),
        budgetGrid: pick('.qbw-budget-grid-auto'),
        tokenHero: pick('.qbw-p48-token-hero, .qbw-token-summary'),
        tokenSummary: pick('.qbw-token-summary'),
        totalCard: pick('.qbw-budget-card.total'),
        budgetOfficial: pick('.qbw-token-official'),
        budgetHistory: pick('.qbw-token-history'),
      },
      counts: {
        tiles: tiles.length,
        procRows: procRows.length,
        metricCards: metricCards.length,
        contextRows: contextRows.length,
        budgetCards: budgetCards.length,
        keyHeads: document.querySelectorAll('.qbw-key-head').length,
        memTabs: memTabs.length,
        memCards: memCards.length,
      },
      keyHeads: [...document.querySelectorAll('.qbw-key-head')].map((el) => {
        const b = el.getBoundingClientRect();
        return { h: Math.round(b.height), text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40) };
      }),
      subsysTiles: tiles.map((el) => {
        const b = el.getBoundingClientRect();
        return { top: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width), text: (el.innerText || '').slice(0, 24) };
      }),
      procRows: procRows.map((el) => {
        const b = el.getBoundingClientRect();
        return { top: Math.round(b.top), h: Math.round(b.height), text: (el.innerText || '').slice(0, 20) };
      }),
      memTabRows: rowsOf(memTabs),
      memTabs: memTabs.map((el) => {
        const b = el.getBoundingClientRect();
        return { text: (el.innerText || '').trim(), top: Math.round(b.top), w: Math.round(b.width) };
      }),
      digitalTabNewRow: Boolean(digitalTab && firstTabTop != null && Math.round(digitalTab.getBoundingClientRect().top) !== firstTabTop),
      memCardRows: rowsOf(memCards),
      budgetCards: budgetCards.map((el) => {
        const b = el.getBoundingClientRect();
        return {
          cls: String(el.className || ''),
          title: (el.querySelector('h4') || {}).innerText || (el.innerText || '').split('\\n')[0] || '',
          top: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width),
        };
      }),
      budgetRows: rowsOf(budgetCards),
      pet,
    };
  })()`);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    dsh: DSH,
    out: OUT_DIR,
    edge: EDGE,
    pagesArg: ONLY,
    themes: {},
    errors: [],
  };

  const selected = PAGES.filter(([id]) => ONLY.includes(id));
  if (!selected.length) throw new Error(`--pages 里没有可测页面：${ONLY.join(',')}（可选 overview,memory,tokens,video,music,pet）`);

  for (const theme of THEMES) {
    const themeDir = path.join(OUT_DIR, theme);
    fs.mkdirSync(themeDir, { recursive: true });
    const themeReport = { theme, pages: [] };
    // 只改无头页面，不写 DSH 偏好。
    await evaluate(`(() => {
      document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
      document.documentElement.style.colorScheme = ${JSON.stringify(theme)};
    })()`);
    await sleep(500);

    for (const [id, navLabel, pageLabel, layer] of selected) {
      const pageId = layer ? `memory-${layer}` : id;
      try {
        await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
        await sleep(250);
        await clickNav(navLabel);
        if (layer) await clickLayer(layer === 'transient' ? '瞬时' : '短时');
        const hidden = await hideOverlays();
        const shots = [];
        for (const size of WIDTHS) {
          await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
          await sleep(450);
          await evaluate(`(() => {
            document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
            document.documentElement.style.colorScheme = ${JSON.stringify(theme)};
            const b = document.querySelector('.qbw-body');
            if (b) b.scrollTop = 0;
            window.scrollTo(0, 0);
          })()`);
          await sleep(200);
          const metrics = await measure();
          metrics.size = size;
          metrics.hiddenOverlays = hidden;
          const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
          const file = path.join(themeDir, `${pageId}-${size.width}x${size.height}.png`);
          fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
          if (FULL_PAGE) {
            // 页面滚动在 .qbw-body 内部；captureBeyondViewport 不会展开它。
            // 临时把视口拉高到内容高度再截，截完恢复。
            const fullH = Math.min(4000, Math.max(size.height, Math.ceil((metrics.body?.scrollH || size.height) + (metrics.topbar?.h || 0) + 80)));
            await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: fullH, deviceScaleFactor: 1, mobile: false });
            await sleep(320);
            await evaluate(`(() => { const b = document.querySelector('.qbw-body'); if (b) b.scrollTop = 0; window.scrollTo(0, 0); })()`);
            await sleep(160);
            const full = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
            fs.writeFileSync(path.join(themeDir, `${pageId}-${size.width}x${size.height}-full.png`), Buffer.from(full.data, 'base64'));
            await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
            await sleep(220);
          }
          shots.push({ size, file, metrics });
          const overflow = Math.max(metrics.docOverflowX, metrics.bodyOverflowX);
          console.log(`${theme} ${pageId} ${size.width}x${size.height} screens=${metrics.body?.screens} `
            + `bodyH=${metrics.body?.h} scrollH=${metrics.body?.scrollH} overflowX=${overflow} `
            + `pills=${metrics.pills?.count} topbarH=${metrics.topbar?.h}`);
        }
        themeReport.pages.push({ id: pageId, path: id, nav: navLabel, label: pageLabel, layer, shots });
      } catch (error) {
        report.errors.push(`${theme}/${pageId}: ${error.message}`);
        themeReport.pages.push({ id: pageId, nav: navLabel, layer, error: error.message });
        console.error(`✗ ${theme}/${pageId}: ${error.message}`);
      }
    }
    report.themes[theme] = themeReport;
    fs.writeFileSync(path.join(OUT_DIR, 'page-budget.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  report.errors.push(...pageErrors.map((text) => `page: ${text}`));
  fs.writeFileSync(path.join(OUT_DIR, 'page-budget.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\nreport: ${path.join(OUT_DIR, 'page-budget.json')}`);
  if (report.errors.length) {
    console.error(`有 ${report.errors.length} 个错误：`);
    for (const line of report.errors) console.error(` - ${line}`);
    process.exitCode = 1;
  }
  ws.close();
} finally {
  try { edge.kill(); } catch {}
  await sleep(500);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
