#!/usr/bin/env node
/**
 * P59-R19：五页页面预算测量（只读，非门禁，可重复跑）。
 *
 * 由 R1 的 `_work/P59/p59-page-budget.mjs` 提升而来：路径改成相对仓库根，
 * 默认输出到 `../_work/P59/ui-after/`；R19 改造前后各跑一次做对比。
 *
 * 用法：
 *   node scripts/p59-page-budget.mjs                         # 写 ../_work/P59/ui-after/
 *   node scripts/p59-page-budget.mjs --out ../_work/P59/ui-before-r19
 *   node scripts/p59-page-budget.mjs --pages characters,music --widths 1440x900
 *
 * 指标（每页每尺寸每主题）：
 *   firstScreens = 默认态 body.scrollHeight / body.clientHeight（「首屏高度」，打开页面要滚几屏）
 *   totalScreens = 点开所有折叠卡后的同一比值（「总高」）
 *   overflowX    = max(documentElement.scrollWidth-clientWidth, body.scrollWidth-clientWidth)
 *   collapses    = 页面里 data-collapsed 的折叠卡数量（默认态 / 展开后）
 *   scrollboxes  = ScrollBox 数量与最大 max-height（确认长列表真的被限高）
 *
 * 输出：<out>/<theme>/<page>-<w>x<h>.png + page-budget.json
 * 边界：只读。不点开关、不发消息、不写配置/data、不重启任何东西。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const { discoverDshSessionCookie } = await import(pathToFileURL(path.join(ROOT, 'src', 'dsh-client.js')).href);
const { discoverDshBaseUrl } = await import(pathToFileURL(path.join(ROOT, 'src', 'dsh-port.js')).href);

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  process.env.EDGE_PATH || '',
].filter(Boolean);
const EDGE = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
const PORT = Number(process.env.P59_CDP_PORT || 9231);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const argv = process.argv.slice(2);
const valueOf = (name, fallback = '') => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const OUT_DIR = path.resolve(valueOf('--out', path.join(ROOT, '..', '_work', 'P59', 'ui-after')));
const THEMES = valueOf('--themes', 'light,dark').split(',').map((s) => s.trim())
  .filter((s) => s === 'light' || s === 'dark');
const WIDTHS = valueOf('--widths', '1440x900,1920x1080,1100x800')
  .split(',').map((s) => s.trim()).filter(Boolean)
  .map((s) => {
    const [w, h] = s.split('x').map(Number);
    return { width: w, height: h };
  })
  .filter((s) => Number.isInteger(s.width) && Number.isInteger(s.height));
const ONLY = valueOf('--pages', 'characters,music,same-account,tools,memory')
  .split(',').map((s) => s.trim()).filter(Boolean);
if (!WIDTHS.length) throw new Error('--widths 格式应为 1440x900,1100x800');
if (!THEMES.length) throw new Error('--themes 只接受 light,dark');
if (!EDGE) throw new Error(`找不到 Edge：试过 ${EDGE_CANDIDATES.join(' / ')}（可用 EDGE_PATH 指定）`);

const DSH = process.env.DSH_URL || await discoverDshBaseUrl();
if (!DSH) throw new Error('找不到正在运行的 DSH（本脚本只连、不启动），或用 DSH_URL 指定地址');

const ALL_PAGES = [
  ['characters', '角色卡'],
  // P60-R9：本轮四页（内心/技巧）+ 记忆 + 工具也纳入同一套截图/预算量尺。
  ['inner', '内心活动'],
  ['skills', '技巧'],
  // P60-R13：文字页已迁到通用能力渲染器，纳入截图/预算。
  ['text', '文字'],
  ['music', '音乐'],
  // P61-R16：视频页也迁到通用能力渲染器，纳入同一套截图/预算量尺。
  ['video', '视频'],
  ['same-account', '同类保护'],
  ['tools', '工具'],
  ['memory', '记忆'],
];
const PAGES = ALL_PAGES.filter(([id]) => ONLY.includes(id));
if (!PAGES.length) throw new Error(`--pages 没有可测页面：${ONLY.join(',')}`);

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

const profile = path.join(os.tmpdir(), `genzai-p59-budget-${Date.now()}`);
const edge = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--window-size=1440,900', 'about:blank',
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
        || msg.params?.exceptionDetails?.text || 'unknown exception';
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
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const cookie = discoverDshSessionCookie(DSH);
  if (!cookie) throw new Error(`读不到 DSH 会话 cookie：${DSH}`);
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
  if (!opened?.ok) throw new Error(`左侧栏找不到 GENZAI 入口；候选：${JSON.stringify(opened)}`);
  console.log('sidebar:', opened.label);

  let navCount = 0;
  for (let i = 0; i < 60; i += 1) {
    navCount = await evaluate(`document.querySelectorAll('.qbw-sidebar button').length`);
    if (navCount >= 10) break;
    await sleep(500);
  }
  if (navCount < 10) throw new Error(`GENZAI 控制台没有挂载（侧栏按钮 ${navCount} 个）`);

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

  const clickNav = async (label, expected) => {
    const result = await evaluate(`(() => {
      const b = [...document.querySelectorAll('.qbw-sidebar button')]
        .find((e) => (e.innerText || '').trim() === ${JSON.stringify(label)})
        || [...document.querySelectorAll('.qbw-sidebar button')]
          .find((e) => (e.innerText || '').includes(${JSON.stringify(label)}));
      if (!b) return { ok: false, reason: 'not-found' };
      b.click();
      return { ok: true };
    })()`);
    if (!result?.ok) throw new Error(`导航点不到「${label}」：当前按钮 ${navCount} 个`);
    await sleep(1100);
    if (expected) {
      let last = '';
      for (let i = 0; i < 20; i += 1) {
        last = String(await evaluate(`(document.querySelector('.qbw-topbar h2') || {}).innerText || ''`));
        if (last.includes(expected)) return last;
        await sleep(300);
      }
      throw new Error(`点「${label}」后标题不是「${expected}」，实际「${last}」`);
    }
    return String(await evaluate(`(document.querySelector('.qbw-topbar h2') || {}).innerText || ''`));
  };

  const clickMemoryLayer = async (layerLabel) => {
    const ok = await evaluate(`(() => {
      const b = [...document.querySelectorAll('.qbw-mem-seg button')]
        .find((e) => (e.innerText || '').trim() === ${JSON.stringify(layerLabel)});
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!ok) throw new Error(`记忆页找不到页签「${layerLabel}」`);
    await sleep(1000);
  };

  /** 等页面自己加载完（音乐/工具会先渲染 loading，再填真实内容）；内容出现 + 高度连续稳定才算好。 */
  const READY_SELECTORS = {
    characters: '.qbw-char-runtime',
    inner: '.qbw-inner-stats',
    skills: '.qbw-skill-page',
    text: '.qbw-v3-capability-page',
    music: '.qbw-v3-capability-lists',
    'same-account': '.qbw-same-card',
    tools: '.qbw-tools-switch-scroll',
    memory: '.qbw-mem',
  };
  const waitPageReady = async (pageId) => {
    const selector = READY_SELECTORS[pageId] || '.qbw-page';
    let last = -1;
    let stable = 0;
    for (let i = 0; i < 100; i += 1) {
      const state = await evaluate(`(() => {
        const p = document.querySelector('.qbw-page');
        return {
          h: p ? Math.round(p.getBoundingClientRect().height) : 0,
          has: Boolean(document.querySelector(${JSON.stringify(selector)})),
        };
      })()`);
      if (state?.has && Number(state.h) > 80 && Number(state.h) === last) {
        stable += 1;
        if (stable >= 5) return state.h;
      } else {
        stable = 0;
      }
      last = Number(state?.h) || 0;
      await sleep(250);
    }
    return last;
  };

  /** 每次量之前清掉折叠记忆（否则上一轮 expandAll 的状态会带进下一主题/下一次运行）。 */
  const resetCollapseState = () => evaluate(`(() => {
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('genzai.collapse.') || key.startsWith('genzai.p59.')) localStorage.removeItem(key);
      }
    } catch {}
    return true;
  })()`);

  /** 展开所有 CollapsibleCard（我们的折叠卡按钮 class 含 collapse，带 aria-expanded）。 */
  const expandAll = () => evaluate(`(() => {
    let clicked = 0;
    const nodes = [...document.querySelectorAll('.qbw-page [aria-expanded="false"]')]
      .filter((el) => /fold|collapse|expand|more|toggle/i.test(String(el.className || '') + String(el.getAttribute('aria-label') || '')));
    for (const el of nodes) { try { el.click(); clicked += 1; } catch {} }
    return clicked;
  })()`);

  const measure = () => evaluate(`(() => {
    const r = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top),
        scrollH: el.scrollHeight, clientH: el.clientHeight,
        scrollTop: Math.round(el.scrollTop), overflowY: cs.overflowY,
      };
    };
    const body = document.querySelector('.qbw-body');
    const page = document.querySelector('.qbw-page');
    const topbar = document.querySelector('.qbw-topbar');
    const kids = page ? [...page.children].map((el) => {
      const b = el.getBoundingClientRect();
      return { cls: String(el.className || ''), top: Math.round(b.top), h: Math.round(b.height) };
    }) : [];
    const cardTexts = (sel) => [...document.querySelectorAll(sel)].map((el) => (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 400));
    const collapses = [...document.querySelectorAll('.qbw-page [data-collapsed]')];
    const box = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { h: Math.round(b.height), top: Math.round(b.top), collapsed: el.getAttribute('data-collapsed') };
    };
    const sections = {
      chbar: box('.qbw-chbar-wrap'),
      charToolrow: box('.qbw-char-toolrow'),
      charMore: box('.qbw-char-moretools'),
      charProfile: box('[data-collapse-id="char-profile"]'),
      charRole: box('[data-collapse-id="char-role-switch"]'),
      charRuntime: box('.qbw-char-runtime'),
      dimGrid: box('.qbw-dim-grid'),
      dimPanel: box('.qbw-dim-panel'),
      charPrompt: box('[data-collapse-id="char-prompt"]'),
      charArchive: box('[data-collapse-id="char-archive"]'),
      musicCards: box('.qbw-music-cards'),
      musicFolds: box('.qbw-music-folds'),
      musicGrid: box('.qbw-music-grid'),
      musicLibrary: box('[data-collapse-id="music-library"]'),
      musicSettings: box('[data-collapse-id="music-settings"]'),
      musicService: box('[data-collapse-id="music-service"]'),
      sameStatus: box('.qbw-same-status'),
      sameFold: box('[data-collapse-id="same-params"]'),
      sameScroll: box('.qbw-same-scroll'),
      sameSave: box('.qbw-same-save'),
      toolsGrid: box('.qbw-tools-grid'),
      toolsSwitch: box('[data-collapse-id^="tools-group-"]'),
      // P60-R9：顶栏运行身份胶囊 / 提示词双栏高度 / 工具开关网格列数。
      identityPill: box('.qbw-idpill'),
      charPromptBody: box('.qbw-char-prompt-body'),
      toolsSwitchGrid: box('.qbw-tools-switch-grid'),
    };
    const scrollboxes = [...document.querySelectorAll('.qbw-page .qbw-scrollbox-body')].map((el) => ({
      maxHeight: Math.round(parseFloat(getComputedStyle(el).maxHeight) || 0),
      clientH: el.clientHeight,
      scrollH: el.scrollHeight,
    }));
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
      } : null,
      page: page ? { w: Math.round(page.getBoundingClientRect().width), h: Math.round(page.getBoundingClientRect().height), top: Math.round(page.getBoundingClientRect().top) } : null,
      topbarH: topbar ? Math.round(topbar.getBoundingClientRect().height) : 0,
      pageKids: kids,
      collapses: {
        total: collapses.length,
        collapsed: collapses.filter((el) => el.getAttribute('data-collapsed') === 'true').length,
        open: collapses.filter((el) => el.getAttribute('data-collapsed') === 'false').length,
        ids: collapses.map((el) => el.getAttribute('data-collapse-id') || ''),
      },
      scrollboxes,
      sections,
      // P60-R9：四页顶部的「编辑对象」横条已删，顶栏胶囊在每页都应在。
      identity: (() => {
        const el = document.querySelector('.qbw-idpill');
        return el ? {
          text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
          title: el.getAttribute('title') || '',
          visible: el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
        } : null;
      })(),
      toolsGridColumns: (() => {
        const el = document.querySelector('.qbw-tools-switch-grid');
        if (!el) return 0;
        return String(getComputedStyle(el).gridTemplateColumns || '').split(' ').filter(Boolean).length;
      })(),
      memoryCards: cardTexts('.qbw-mem-cards > *'),
      memorySummary: cardTexts('.qbw-p48-mem-summary'),
      memoryTotal: cardTexts('.qbw-mem-total'),
      runStatus: (() => {
        const el = [...document.querySelectorAll('.qbw-page h4')].find((n) => (n.innerText || '').includes('运行态'));
        if (!el) return null;
        const card = el.closest('.qbw-card') || el.parentElement;
        return card ? (card.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 600) : null;
      })(),
      keyTexts: {
        charCards: cardTexts('.qbw-char-card, .qbw-character-card'),
        toolRows: document.querySelectorAll('.qbw-tool-row, .qbw-tools-row').length,
        sameAccountCards: document.querySelectorAll('.qbw-same-account, .qbw-sa-card').length,
        musicCards: document.querySelectorAll('.qbw-music-card, .qbw-music-grid > *').length,
      },
    };
  })()`);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    dsh: DSH,
    out: OUT_DIR,
    edge: EDGE,
    sizes: WIDTHS,
    pages: PAGES.map(([id, nav]) => ({ id, nav })),
    themes: {},
    errors: [],
  };

  for (const theme of THEMES) {
    const themeDir = path.join(OUT_DIR, theme);
    fs.mkdirSync(themeDir, { recursive: true });
    const themeReport = { theme, pages: [] };
    await evaluate(`(() => {
      document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
      document.documentElement.style.colorScheme = ${JSON.stringify(theme)};
    })()`);
    await sleep(400);

    for (const [id, navLabel] of PAGES) {
      const pageReport = { id, nav: navLabel, shots: [], layers: {} };
      try {
        // 先切到「开关」让目标页卸载，再清折叠记忆、再进入目标页——否则上一轮 expandAll 的
        // React 状态会留在已挂载的组件里，深色/下一主题会量到「全展开」而不是默认态。
        await clickNav('开关', '开关');
        await resetCollapseState();
        await clickNav(navLabel, navLabel);
        for (const size of WIDTHS) {
          await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
          await sleep(500);
          await evaluate(`(() => {
            document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
            document.documentElement.style.colorScheme = ${JSON.stringify(theme)};
            const b = document.querySelector('.qbw-body');
            if (b) b.scrollTop = 0;
            window.scrollTo(0, 0);
          })()`);
          await sleep(250);
          await waitPageReady(id);
          if (id === 'memory') await clickMemoryLayer('瞬时');
          const hidden = await hideOverlays();
          const first = await measure();
          first.size = size;
          first.hiddenOverlays = hidden;
          first.foldClicks = 0;
          const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
          const file = path.join(themeDir, `${id}-${size.width}x${size.height}.png`);
          fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
          first.file = file;
          // P60-R14-fix1：音乐页显存条展开详情单独留一张 1440 浅色证据（通用，不写死能力名）。
          if (theme === 'light' && size.width === 1440 && id === 'music') {
            const opened = await evaluate(`(() => { const b = document.querySelector('.qbw-page .qbw-gpu-main'); if (!b) return false; b.click(); return true; })()`);
            if (opened) {
              await sleep(350);
              const detailShot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
              const detailFile = path.join(themeDir, `${id}-gpu-detail-${size.width}x${size.height}.png`);
              fs.writeFileSync(detailFile, Buffer.from(detailShot.data, 'base64'));
              console.log(`${theme} ${id} gpu-detail ${size.width}x${size.height} -> ${detailFile}`);
              await evaluate(`(() => { const b = document.querySelector('.qbw-page .qbw-gpu-main'); if (b) b.click(); })()`);
              await sleep(200);
            }
          }
          const overflow = Math.max(first.docOverflowX, first.bodyOverflowX);
          console.log(`${theme} ${id} ${size.width}x${size.height} first=${first.body?.screens} overflowX=${overflow} folds=${first.collapses?.collapsed}/${first.collapses?.total} scrollbox=${first.scrollboxes.length} title="${first.title}"`);
          pageReport.shots.push(first);
        }
        // 展开所有折叠卡（R19 之后的 CollapsibleCard），量总高度。
        const clicks = await expandAll();
        await sleep(700);
        for (const item of pageReport.shots) {
          await send('Emulation.setDeviceMetricsOverride', { width: item.size.width, height: item.size.height, deviceScaleFactor: 1, mobile: false });
          await sleep(350);
          const expanded = await measure();
          item.totalScreens = expanded.body?.screens ?? item.body?.screens ?? null;
          item.foldClicks = clicks;
          item.expandedCollapses = expanded.collapses;
          item.expandedScrollboxes = expanded.scrollboxes;
          item.expandedSections = expanded.sections;
          item.pageHeightAfterExpand = expanded.page?.h ?? null;
        }
        // 记忆页：浅深各在 1440 宽下点短时/长时/关键，各截一张 + 收集四卡文案。
        if (id === 'memory') {
          const size = WIDTHS[0];
          await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
          await sleep(400);
          for (const layerLabel of ['短时', '长时', '关键']) {
            await clickMemoryLayer(layerLabel);
            const m = await measure();
            const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
            const file = path.join(themeDir, `memory-${layerLabel}-${size.width}x${size.height}.png`);
            fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
            pageReport.layers[layerLabel] = {
              file,
              memoryCards: m.memoryCards,
              memoryTotal: m.memoryTotal,
              screens: m.body?.screens ?? null,
            };
            console.log(`${theme} memory ${layerLabel} cards=${JSON.stringify(m.memoryCards.map((t) => t.slice(0, 90)))}`);
          }
          await clickMemoryLayer('瞬时');
        }
      } catch (error) {
        report.errors.push(`${theme}/${id}: ${error.message}`);
        pageReport.error = error.message;
        console.error(`✗ ${theme}/${id}: ${error.message}`);
      }
      themeReport.pages.push(pageReport);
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
