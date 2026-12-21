#!/usr/bin/env node
// @domain ui
// @gate
// @isolated 启动无头 Edge 并连接运行中的 DSH 宿主（并行会抢 CDP 端口）
/**
 * P61-R18：本轮页对称性门禁（视频 / 文字 / 音乐 + 能力框架通用槽位）。
 *
 * 两层：
 *   1. 静态（永远跑）：能力页纵向 gap 12、两栏等宽、单数末块跨行、页签不换行、
 *      卡片头 40、页边距 token、1100 单列、无 height:100%；正/负 fixture 证明检查器不是空转。
 *   2. 渲染（默认尝试，需运行中的 DSH + Edge；找不到就打印 SKIP，静态层仍生效）：
 *      1440 / 1100 打开本轮三页，真实测量同排卡片高/宽、卡片间距、左右留白、页签、
 *      顶栏 57、横向溢出与网格列数；结果写 `_work/P61/ui/r18/symmetry.json`。
 *
 * 边界：只读。不点开关、不发消息、不写配置/data、不重启。
 * 运行：node scripts/test-ui-symmetry.mjs
 *       P61_SYMMETRY_RENDER=0 node scripts/test-ui-symmetry.mjs   # 只跑静态 + fixtures
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CSS_PATH = path.join(ROOT, 'plugins/dsh-genzai-sim-agi/src-ui/console.css');
const OUT_DIR = path.resolve(ROOT, '..', '_work', 'P61', 'ui', 'r18');
const css = fs.readFileSync(CSS_PATH, 'utf8');
const fixtures = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/ui-symmetry-fixtures.json'), 'utf8'));
const doc = fs.readFileSync(path.join(ROOT, 'docs/UI-GEN3-DESIGN.md'), 'utf8');

let failures = 0;
let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); }
}

// ── 纯检查器（渲染测量与 fixtures 共用）──────────────────────────────────────
function groupRows(items) {
  const rows = [];
  for (const item of (items || []).filter((box) => box && box.width > 0 && box.height > 0)) {
    const row = rows.find((entry) => Math.abs(entry.top - item.top) <= 2);
    if (row) row.items.push(item);
    else rows.push({ top: item.top, items: [item] });
  }
  return rows;
}

function checkSymmetry(measure) {
  const bad = [];
  const value = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
  if (value(measure.overflowX) > 0) bad.push({ code: 'overflow-x', detail: `overflowX=${measure.overflowX}` });
  if (measure.topbar && value(measure.topbar.firstChildHeight) < 57) {
    bad.push({ code: 'topbar-height', detail: `firstChildHeight=${measure.topbar.firstChildHeight}` });
  }
  if (measure.gutter && Math.abs(value(measure.gutter.left) - value(measure.gutter.right)) > 1) {
    bad.push({ code: 'page-margin', detail: `left=${measure.gutter.left} right=${measure.gutter.right}` });
  }
  if (measure.insets && Math.abs(value(measure.insets.left) - value(measure.insets.right)) > 1) {
    bad.push({ code: 'content-inset', detail: `left=${measure.insets.left} right=${measure.insets.right}` });
  }
  for (const [kind, items] of Object.entries(measure.rows || {})) {
    for (const row of groupRows(items)) {
      if (row.items.length < 2) continue;
      const heights = row.items.map((item) => value(item.height));
      if (Math.max(...heights) - Math.min(...heights) > 1) {
        bad.push({ code: 'card-height', detail: `${kind}@${row.top} ${Math.min(...heights)}..${Math.max(...heights)}` });
      }
      const widths = row.items.map((item) => value(item.width));
      if (Math.max(...widths) - Math.min(...widths) > 1) {
        bad.push({ code: 'card-width', detail: `${kind}@${row.top} ${Math.min(...widths)}..${Math.max(...widths)}` });
      }
      const ordered = [...row.items].sort((a, b) => a.left - b.left);
      const gaps = ordered.slice(1).map((item, index) => item.left - (ordered[index].left + ordered[index].width));
      if (gaps.length && Math.max(...gaps) - Math.min(...gaps) > 1) {
        bad.push({ code: 'card-gap', detail: `${kind}@${row.top} gaps=${gaps.join(',')}` });
      }
    }
  }
  const tabs = (measure.tabs || []).filter((tab) => tab && tab.width > 0);
  if (tabs.length > 1) {
    const widths = tabs.map((tab) => value(tab.width));
    if (Math.max(...widths) - Math.min(...widths) > 1) bad.push({ code: 'tab-width', detail: widths.join(',') });
    const tops = tabs.map((tab) => value(tab.top));
    if (Math.max(...tops) - Math.min(...tops) > 1) bad.push({ code: 'tab-row', detail: tops.join(',') });
    const heights = tabs.map((tab) => value(tab.height));
    if (Math.max(...heights) - Math.min(...heights) > 1) bad.push({ code: 'tab-height', detail: heights.join(',') });
  }
  for (const [kind, expected] of Object.entries(measure.expectColumns || {})) {
    const actual = value(measure.columns && measure.columns[kind]);
    if (actual > 0 && actual !== value(expected)) bad.push({ code: 'grid-columns', detail: `${kind} ${actual} != ${expected}` });
  }
  return bad;
}

function patchMeasure(measure, patch) {
  const clone = JSON.parse(JSON.stringify(measure));
  for (const [dotted, value] of Object.entries(patch || {})) {
    const keys = dotted.split('.');
    let cursor = clone;
    for (let index = 0; index < keys.length - 1; index += 1) {
      if (cursor[keys[index]] === undefined) cursor[keys[index]] = {};
      cursor = cursor[keys[index]];
    }
    cursor[keys[keys.length - 1]] = value;
  }
  return clone;
}

// ── 1. 静态：CSS 结构（门禁永远可跑）────────────────────────────────────────
console.log('## 1. 静态：能力页对称规则');
ok(css.includes('.qbw-v3 .qbw-v3-capability-page{display:flex;flex-direction:column;gap:var(--qbw-space-3)'), '能力页统一纵向 gap 12（flex column）');
ok(css.includes('.qbw-v3 .qbw-v3-capability-page .qbw-status-grid{grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-rows:1fr;gap:var(--qbw-space-3)'), '状态网格默认 2 等分 + 等高行 + gap 12');
ok(css.includes('@media(min-width:1280px){.qbw-v3 .qbw-v3-capability-page .qbw-status-grid{grid-template-columns:repeat(4,minmax(0,1fr))}}'), '状态网格 ≥1280 四等分');
ok(css.includes('.qbw-v3 .qbw-v3-capability-lists,\n.qbw-v3 .qbw-v3-capability-panels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--qbw-space-3)'), '列表/面板两栏等宽 + gap 12');
ok(css.includes('.qbw-v3 .qbw-v3-capability-lists > :last-child:nth-child(odd),\n.qbw-v3 .qbw-v3-capability-panels > :last-child:nth-child(odd){grid-column:1 / -1}'), '单数最后一块跨满行（不留半列）');
ok(css.includes('@media(max-width:1180px){\n  .qbw-v3 .qbw-v3-capability-lists,\n  .qbw-v3 .qbw-v3-capability-panels{grid-template-columns:minmax(0,1fr)}'), '1100 列表/面板单列');
ok(css.includes('.qbw-v3 .qbw-v3-capability-page .qbw-cap-tabs{display:flex;flex-wrap:nowrap'), '页签一行不换行');
ok(css.includes('.qbw-v3 .qbw-v3-capability-page .qbw-cap-tab{flex:1 1 0;min-width:0;min-height:var(--qbw-control-h)'), '页签等宽 + 控件高 29');
ok(css.includes('.qbw-v3 .qbw-v3-capability-page .qbw-item .qbw-badge,\n.qbw-v3 .qbw-v3-capability-page .qbw-item .qbw-btn{flex:0 0 auto;white-space:nowrap}'), '行内徽标/按钮不拆行');
ok(css.includes('.qbw-v3 .qbw-collapsible.qbw-card{padding:0}'), '折叠卡不再叠加外层内边距');
ok(css.includes('.qbw-v3 .qbw-collapse-head{min-height:var(--qbw-card-head-h)}'), '卡片头走高 40 token');
ok(css.includes('padding:var(--qbw-space-4) var(--qbw-page-x) var(--qbw-space-5)'), '页面左右留白走 --qbw-page-x');
ok(css.includes('.qbw-v3 .qbw-topbar > div:first-child{min-height:57px}'), '顶栏 min-height 57 保留');
const r18Start = css.lastIndexOf('/*', css.indexOf('P61-R18：本轮页视觉落地'));
const r18Block = r18Start < 0 ? '' : css.slice(r18Start);
const r18Code = r18Block.replace(/\/\*[\s\S]*?\*\//g, '');
ok(r18Block.length > 1500, 'R18 落地块存在');
ok(!/height\s*:\s*100%/.test(r18Code), 'R18 块不写 height:100%');
ok(!/rgba?\(/.test(r18Code) && !/#[0-9a-fA-F]{3,8}\b/.test(r18Code), 'R18 块不写死颜色');
ok(doc.includes('### 3.2 视觉标准') && doc.includes('**对称**'), '视觉标准 §3.2 已入档（对称）');
ok(doc.includes('`--qbw-page-x`') && doc.includes('`--qbw-card-head-h`'), '视觉标准引用页边距/卡片头 token');

// ── 2. fixtures：正例 0 违规 / 负例按 code 命中 ─────────────────────────────
console.log('## 2. fixtures（正/负用例）');
const positive = checkSymmetry(fixtures.positive.measure);
ok(positive.length === 0, `正例：${fixtures.positive.name}`, JSON.stringify(positive.slice(0, 3)));
for (const item of fixtures.negative) {
  const result = checkSymmetry(patchMeasure(fixtures.positive.measure, item.patch));
  const codes = [...new Set(result.map((violation) => violation.code))];
  ok(item.expect.every((code) => codes.includes(code)), `负例命中：${item.name}`, `实际 ${codes.join(',') || '无'}`);
}

// ── 3. 渲染测量（可选；找不到 DSH/Edge 就 SKIP，静态层仍生效）───────────────
async function renderMeasurements() {
  if (process.env.P61_SYMMETRY_RENDER === '0') {
    console.log('## 3. 渲染测量\nSKIP：P61_SYMMETRY_RENDER=0（只跑静态 + fixtures）');
    return;
  }
  const EDGE = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    process.env.EDGE_PATH || '',
  ].filter(Boolean).find((candidate) => fs.existsSync(candidate));
  const { discoverDshBaseUrl } = await import(pathToFileURL(path.join(ROOT, 'src', 'dsh-port.js')).href);
  const { discoverDshSessionCookie } = await import(pathToFileURL(path.join(ROOT, 'src', 'dsh-client.js')).href);
  let DSH = '';
  try { DSH = process.env.DSH_URL || await discoverDshBaseUrl(); } catch {}
  if (!EDGE || !DSH) {
    console.log(`## 3. 渲染测量\nSKIP：${!EDGE ? '找不到 Edge' : '找不到运行中的 DSH'}（静态 + fixtures 已生效；渲染测量需要本机宿主）`);
    return;
  }
  console.log('## 3. 渲染测量（1440 / 1100 × 本轮三页）');

  // P64-R15：默认用 0 → Edge 自选空闲 CDP 端口（并写 DevToolsActivePort），避免和并发 Edge 抢 9232。
  const PORT = Number(process.env.P61_SYMMETRY_CDP_PORT || 0);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const profile = path.join(os.tmpdir(), `genzai-p61-symmetry-${Date.now()}`);
  const edge = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let ws = null;
  try {
    // 端口 0 时读 Edge 写下的 DevToolsActivePort（第一行是端口）；读不到/进程先退就报错。
    let cdpPort = PORT;
    if (!cdpPort) {
      const activeFile = path.join(profile, 'DevToolsActivePort');
      const until = Date.now() + 20000;
      while (Date.now() < until) {
        if (edge.exitCode !== null) throw new Error(`Edge 启动即退出（exit ${edge.exitCode}）`);
        try {
          const text = fs.readFileSync(activeFile, 'utf8');
          const first = Number(String(text).split(/\r?\n/)[0]);
          if (Number.isInteger(first) && first > 0) { cdpPort = first; break; }
        } catch {}
        await sleep(100);
      }
      if (!cdpPort) throw new Error('读不到 Edge 的 DevToolsActivePort（CDP 端口未就绪）');
    }
    const waitJson = async (url, timeoutMs = 20000) => {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
          if (res.ok) return await res.json();
        } catch {}
        await sleep(300);
      }
      throw new Error(`CDP 启动超时：${url}`);
    };
    await waitJson(`http://127.0.0.1:${cdpPort}/json/version`);
    const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, {
      method: 'PUT', signal: AbortSignal.timeout(5000),
    })).json();
    ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败')); }, { once: true });
    });
    ws.addEventListener('error', () => {}, { once: true }); // 连接后的异步错误不再冒泡成未捕获异常
    let nextId = 1;
    const pending = new Map();
    const pageErrors = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.method === 'Runtime.exceptionThrown') {
        const text = msg.params?.exceptionDetails?.exception?.description
          || msg.params?.exceptionDetails?.text || 'unknown exception';
        pageErrors.push(String(text).split('\n')[0].slice(0, 200));
      }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    // 单条 CDP 命令也设超时：宿主卡住时不让门禁一直等（P64-R15）。
    const send = (method, params = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP 命令超时（${timeoutMs}ms）：${method}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try { ws.send(JSON.stringify({ id, method, params })); } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'evaluate failed');
      return result.result?.value;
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
    await sleep(1500);
    const opened = await evaluate(`(async() => {
      const names = new Set(['dsh-genzai-sim-agi', 'GENZAI']);
      const candidates = [...document.querySelectorAll('button,a,[role="button"]')]
        .filter((el) => names.has((el.innerText || '').trim()) && !el.closest('.qbw-sidebar'));
      for (const target of candidates) {
        try { target.click(); } catch {}
        for (let i = 0; i < 20; i += 1) {
          await new Promise((r) => setTimeout(r, 500));
          if (document.querySelector('.qbw-sidebar')) return true;
        }
      }
      return false;
    })()`);
    if (!opened) throw new Error('左侧栏找不到 GENZAI 入口');
    let navCount = 0;
    for (let i = 0; i < 60; i += 1) {
      navCount = await evaluate(`document.querySelectorAll('.qbw-sidebar button').length`);
      if (navCount >= 10) break;
      await sleep(500);
    }
    if (navCount < 10) throw new Error(`GENZAI 控制台没有挂载（侧栏按钮 ${navCount} 个）`);

    const hideOverlays = () => evaluate(`(() => {
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        if (cs.position !== 'fixed') continue;
        const r = el.getBoundingClientRect();
        if (r.width > 180 && r.height > 180 && r.right > innerWidth - 30 && r.bottom > innerHeight - 30) {
          el.style.display = 'none';
        }
      }
      return true;
    })()`);
    const clickNav = async (label) => {
      const clicked = await evaluate(`(() => {
        const button = [...document.querySelectorAll('.qbw-sidebar button')]
          .find((el) => (el.innerText || '').trim() === ${JSON.stringify(label)})
          || [...document.querySelectorAll('.qbw-sidebar button')]
            .find((el) => (el.innerText || '').includes(${JSON.stringify(label)}));
        if (!button) return false;
        button.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`导航点不到「${label}」`);
      await sleep(900);
    };
    const clickTab = async (label) => {
      const clicked = await evaluate(`(() => {
        const tab = [...document.querySelectorAll('.qbw-page .qbw-cap-tab')]
          .find((el) => (el.innerText || '').includes(${JSON.stringify(label)}));
        if (!tab) return false;
        tab.click();
        return true;
      })()`);
      if (clicked) await sleep(600);
      return clicked;
    };
    const waitReady = async () => {
      let last = -1;
      let stable = 0;
      for (let i = 0; i < 60; i += 1) {
        const height = await evaluate(`(() => {
          const page = document.querySelector('.qbw-page');
          return page ? Math.round(page.getBoundingClientRect().height) : 0;
        })()`);
        if (height > 80 && height === last) {
          stable += 1;
          if (stable >= 4) return true;
        } else stable = 0;
        last = height;
        await sleep(250);
      }
      return false;
    };
    const measure = () => evaluate(`(() => {
      const rect = (el) => {
        const box = el.getBoundingClientRect();
        return {
          left: Math.round(box.left), top: Math.round(box.top),
          width: Math.round(box.width), height: Math.round(box.height),
        };
      };
      const boxes = (selector) => [...document.querySelectorAll(selector)]
        .filter((el) => el.getBoundingClientRect().width > 0).map(rect);
      const columns = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return 0;
        return String(getComputedStyle(el).gridTemplateColumns || '').split(' ').filter(Boolean).length;
      };
      const body = document.querySelector('.qbw-body');
      const page = document.querySelector('.qbw-page');
      const status = boxes('.qbw-page .qbw-status-grid > .qbw-status-card');
      const gridBox = document.querySelector('.qbw-page .qbw-status-grid');
      const pageBox = page.getBoundingClientRect();
      const bodyStyle = body ? getComputedStyle(body) : null;
      const first = status[0];
      const last = status[status.length - 1];
      const topbarTitle = document.querySelector('.qbw-topbar > div:first-child');
      return {
        viewport: { w: innerWidth, h: innerHeight },
        overflowX: Math.max(
          document.documentElement.scrollWidth - document.documentElement.clientWidth,
          body ? body.scrollWidth - body.clientWidth : 0,
        ),
        topbar: { firstChildHeight: topbarTitle ? Math.round(topbarTitle.getBoundingClientRect().height) : 0 },
        gutter: bodyStyle ? {
          left: Math.round(parseFloat(bodyStyle.paddingLeft) || 0),
          right: Math.round(parseFloat(bodyStyle.paddingRight) || 0),
        } : { left: 0, right: 0 },
        insets: first && last ? {
          left: Math.round(first.left - pageBox.left),
          right: Math.round(pageBox.right - (last.left + last.width)),
        } : { left: 0, right: 0 },
        columns: {
          status: columns('.qbw-page .qbw-status-grid'),
          lists: columns('.qbw-page .qbw-v3-capability-lists'),
          panels: columns('.qbw-page .qbw-v3-capability-panels'),
        },
        rows: {
          status,
          lists: boxes('.qbw-page .qbw-v3-capability-lists > *'),
          panels: boxes('.qbw-page .qbw-v3-capability-panels > *'),
        },
        tabs: boxes('.qbw-page .qbw-cap-tabs > button'),
      };
    })()`);

    // P76-S8：技能页显示名按拍板更新（内部 id 不变）：video=观影、music=听音、text=文字。
    const pages = [['video', '观影'], ['text', '文字'], ['music', '听音']];
    const widths = [{ width: 1440, height: 900 }, { width: 1100, height: 800 }];
    const results = [];
    await evaluate(`(() => { document.body.toggleAttribute('data-ds-dark-theme', false); document.documentElement.style.colorScheme = 'light'; })()`);
    for (const [id, navLabel] of pages) {
      await clickNav('开关');
      await clickNav(navLabel);
      for (const size of widths) {
        await send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
        await sleep(450);
        await evaluate(`(() => { const b = document.querySelector('.qbw-body'); if (b) b.scrollTop = 0; window.scrollTo(0, 0); })()`);
        await waitReady();
        await hideOverlays();
        const expected = size.width >= 1280
          ? { status: 4, lists: 2, panels: 2 }
          : { status: 2, lists: 1, panels: 1 };
        const shot = await measure();
        shot.page = id;
        shot.width = size.width;
        shot.expectColumns = expected;
        results.push(shot);
      }
      // 视频页「设置」页签才有两栏列表/面板：多量一次，盖住列表/面板对称。
      if (id === 'video') {
        await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await sleep(300);
        if (await clickTab('设置')) {
          await waitReady();
          await hideOverlays();
          const shot = await measure();
          shot.page = 'video-settings';
          shot.width = 1440;
          shot.expectColumns = { status: 4, lists: 2, panels: 2 };
          results.push(shot);
        }
        await clickTab('片库');
      }
    }
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const report = { generatedAt: new Date().toISOString(), dsh: DSH, pages: pages.map(([id, nav]) => ({ id, nav })), results, pageErrors };
    fs.writeFileSync(path.join(OUT_DIR, 'symmetry.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    for (const result of results) {
      const label = `${result.page} ${result.width}`;
      const violations = checkSymmetry(result);
      ok(violations.length === 0, `${label} 对称检查`, JSON.stringify(violations.slice(0, 3)));
      ok(Number(result.overflowX) === 0, `${label} 0 横向溢出`, `overflowX=${result.overflowX}`);
      ok(Number(result.topbar.firstChildHeight) >= 57, `${label} 顶栏 ≥57px`, `${result.topbar.firstChildHeight}`);
      if (result.columns.status) ok(result.columns.status === result.expectColumns.status, `${label} 状态卡列数 ${result.expectColumns.status}`, `${result.columns.status}`);
      if (result.columns.lists) ok(result.columns.lists === result.expectColumns.lists, `${label} 列表列数 ${result.expectColumns.lists}`, `${result.columns.lists}`);
      if (result.columns.panels) ok(result.columns.panels === result.expectColumns.panels, `${label} 面板列数 ${result.expectColumns.panels}`, `${result.columns.panels}`);
    }
    ok(pageErrors.length === 0, '页面无运行时异常', pageErrors.slice(0, 2).join('；'));
    console.log(`  证据：${path.join(OUT_DIR, 'symmetry.json')}`);
  } finally {
    try { ws?.close(); } catch {}
    // 杀整棵 Edge 进程树：Windows 上主进程退出后子进程可能继续占着 profile/端口。
    try {
      if (process.platform === 'win32' && edge?.pid) {
        execFileSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
      } else {
        edge?.kill('SIGKILL');
      }
    } catch {
      try { edge?.kill('SIGKILL'); } catch {}
    }
    await Promise.race([
      new Promise((resolve) => { if (!edge || edge.exitCode !== null) return resolve(); edge.once('exit', resolve); }),
      sleep(5000),
    ]);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 }); break; } catch { await sleep(300); }
    }
  }
}

try {
  await renderMeasurements();
} catch (error) {
  ok(false, `渲染测量失败：${error.message}`);
}

if (failures) {
  console.error(`\n✗ test-ui-symmetry 失败 ${failures} 项 / 共 ${checks} 项`);
  process.exit(1);
}
console.log(`\n✓ test-ui-symmetry 通过（${checks} 项断言）`);
// 显式退出（P64-R15）：Edge/WebSocket 的资源即使 finally 清理过，也不让残留句柄拖住进程。
process.exit(process.exitCode ?? 0);
