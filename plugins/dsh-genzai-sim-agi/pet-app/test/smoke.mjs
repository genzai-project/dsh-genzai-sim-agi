#!/usr/bin/env node
/**
 * pet-app 冒烟（P66-S1）：真 Electron + 假宿主，截一张透明角色窗 PNG。
 *
 * 做什么：
 *   1. 临时数据目录（`%TEMP%\genzai-pet-smoke-*`）+ 假 host.json；
 *   2. 起一个只回 `/pet-api/status` 的本地 HTTP 假宿主；
 *   3. spawn `data/runtime/electron-v45.0.0/electron.exe <pet-app> --data-dir=… --host-file=… --screenshot=…`；
 *   4. 等 app 自己 `capturePage()` 后退出，解析 `PET_SMOKE_JSON`；
 *   5. 断言：退出码/截图尺寸/体积/renderer ready/透明像素比例/无 renderer 报错。
 *
 * 找不到 Electron 时打印 skip 并退出 0（CI 可跑；本机 R4 必须真跑）。
 * 运行：node plugins/dsh-genzai-sim-agi/pet-app/test/smoke.mjs
 *
 * P68-S1 选项：
 *   --out-dir=<dir>  证据输出目录（默认 _work/P67/ui；P68 用 ..\_work\P68\ui）
 *   --edges          打印角色窗四边 1px 环 alpha（配合 --scenes=idle）
 *   --dark/--light   强制 prefers-color-scheme（白底气泡在两种主题下都白底）
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '..');
const ROOT = path.resolve(APP_DIR, '..', '..', '..');
const TOKEN = 'a'.repeat(48);
// P68-S1：证据输出目录可覆盖（默认沿用 P67 证据区；P68 用 --out-dir=…\_work\P68\ui）。
const outDirArg = process.argv.slice(2).find((item) => item.startsWith('--out-dir='));
const OUT_DIR = outDirArg
  ? path.resolve(outDirArg.split('=')[1])
  : path.resolve(ROOT, '..', '_work', 'P67', 'ui');
// 注意：不能放 %TEMP%。本机实测 DSH 子进程写 %TEMP% 会被拒（EPERM），
// Electron 的 userData/截图都会启动失败；临时目录放项目外证据区，跑完删掉。
// 紧跟 --out-dir（默认仍是 _work/P67），P68 证据就落在 _work/P68 下。
const SCRATCH_ROOT = path.resolve(OUT_DIR, '..');
const GROUND_SCENES = new Set(['ground', 'autohide', 'windowtop', 'dpr1', 'dpr15', 'dpr2', 'multiscreen']);
// P67-S2：手势场景用合成鼠标/光标事件驱动，不起真实鼠标。
const TOUCH_SCENES = new Set([
  'pat', 'poke', 'face', 'feet', 'tail', 'menu',
  'left-double', 'right-double', 'long', 'multi', 'wheel', 'gaze', 'startle',
]);

/** 可选长跑：`node ...smoke.mjs --soak-minutes=10`（S2-R7 10 分钟稳定性）。 */
const soakArg = process.argv.slice(2).find((item) => item.startsWith('--soak-minutes='));
const SOAK_MINUTES = Math.max(0, Math.min(30, Number(soakArg ? soakArg.split('=')[1] : 0) || 0));
const SOAK_MS = Math.round(SOAK_MINUTES * 60 * 1000);
/** P70-S7：`--soak-hidden` 让角色窗在 soak 期间真实隐藏（测隐藏态内存/CPU/窗口数；结束前显示回来截图）。 */
const SOAK_HIDDEN = process.argv.includes('--soak-hidden');
/** 可选场景/证据前缀。有逐帧包时默认验 7 个动作（证据 frame-*.png）；没有就沿用 S2 的 6 场景。 */
const PACK_SRC = path.resolve(ROOT, 'data', 'pet', 'packs', 'aboutme');
const EYES_SAMPLE = path.join(HERE, 'fixtures', 'eyes-sample.png');
const NO_PACK = process.argv.includes('--no-pack');
const HAS_PACK = fs.existsSync(path.join(PACK_SRC, 'manifest.json')) && !NO_PACK;
const sceneArg = process.argv.slice(2).find((item) => item.startsWith('--scenes='));
/** P68-S7：新包（原创小鲸鱼）+ 待机 5 方向截图。 */
const NEW_PACK = process.argv.includes('--new-pack') || process.argv.includes('--gaze-variants');
const GAZE_VARIANTS = process.argv.includes('--gaze-variants');
/** P68-S7：新包坏掉（只有 manifest、没有 webm）→ 必须回退旧包 aboutme，不白屏。 */
const BROKEN_PACK = process.argv.includes('--broken-pack') || process.argv.includes('--fallback');
const NEW_PACK_SRC = path.resolve(ROOT, 'data', 'pet', 'packs', 'genzai-whale');
const NEW_SKIN_SRC = path.resolve(ROOT, 'data', 'pet', 'skins', 'genzai-whale');
const GAZE_SCENE_NAMES = ['gaze-front', 'gaze-left', 'gaze-right', 'gaze-up', 'gaze-down'];
const DEFAULT_SCENES = GAZE_VARIANTS
  ? GAZE_SCENE_NAMES.join(',')
  : (process.argv.includes('--v4')
    // P71-S12：--v4 追加 startle 手势场景，回归「快划吓一跳后不点也自动回位」。
    ? 'idle,click,drag,sleep,scared,done,startle'
    : (HAS_PACK ? 'idle,click,drag,work,sleep,scared,done' : 'idle,blink,pat,poke,drag,sleep'));
const SCENES = (sceneArg ? sceneArg.split('=')[1] : DEFAULT_SCENES)
  .split(',').map((item) => item.trim()).filter(Boolean);
const tagArg = process.argv.slice(2).find((item) => item.startsWith('--tag='));
const TAG = String(tagArg ? tagArg.split('=')[1] : (HAS_PACK ? 'frame' : 'face')).replace(/[^a-z0-9_-]/gi, '') || 'face';
const KEEP_TEMP = process.argv.includes('--keep-temp');
/** 可选：S5 功能键证据（6 张菜单/设置/输入/回复/专注/隐藏截图 + 8 图标各点一次）。 */
const MENU_SHOTS = process.argv.includes('--menu');
/** P67-S4：额外验 home_pet 新指令与状态气泡（离屏，不接真实桌面）。 */
const MIND = process.argv.includes('--mind');
/** P68-B1：气泡自适应/头顶位置/尾巴离屏自检（短句/长句/状态三张 + 「她+气泡」合成图）。 */
const BUBBLE_FIT = process.argv.includes('--bubble-fit');
/** P68-B2：气泡跟随她移动自检（脚本移动 6 次 + <2px/33ms 断言 + 3 张截图）。 */
const BUBBLE_FOLLOW = process.argv.includes('--bubble-follow');
/** P68-S1：打印角色窗四边 1px 环 alpha（`--scenes=idle --edges`；门禁见 scripts/test-pet-edge-alpha.mjs）。 */
const EDGES = process.argv.includes('--edges');
/** 可选渲染 DPI：`--dpr=1|1.5|2`（验证 100/150/200% 缩放下的贴图缝）。 */
const dprArg = process.argv.slice(2).find((item) => item.startsWith('--dpr='));
const FORCE_DPR = dprArg ? Math.max(0.5, Math.min(3, Number(dprArg.split('=')[1]) || 0)) : 0;
/** 可选：`--reduce-motion` 强制 prefers-reduced-motion（验证逐帧后端停帧，不继续播放）。 */
const FORCE_REDUCED = process.argv.includes('--reduce-motion');
/** P68-S1：`--dark` 强制 prefers-color-scheme: dark（白底气泡在系统深色下仍要白底）。 */
const FORCE_DARK = process.argv.includes('--dark');
/** P68-S2：`--whale` 跑小鲸鱼形态场景，并额外验「隐藏态重启仍是鲸鱼、回原位」。 */
const WHALE = process.argv.includes('--whale') || process.argv.includes('--whale-vector');
/** P70-S6：`--whale-vector` 在临时数据目录写 data/pet/whale/style.txt=vector，验旧矢量鲸回退。 */
const WHALE_VECTOR = process.argv.includes('--whale-vector');
const WHALE_SRC = path.resolve(ROOT, 'data', 'pet', 'whale');
/** P68-S1：`--light` 强制 prefers-color-scheme: light（本机系统是深色；亮色分支对照用）。 */
const FORCE_LIGHT = process.argv.includes('--light');
/** 可选本机皮肤：`--local-skin` 把 data/pet/models/deepseek 拷进临时数据目录（不进 git）。 */
const LOCAL_SKIN = process.argv.includes('--local-skin');
const LOCAL_SKIN_SRC = path.resolve(ROOT, 'data', 'pet', 'models', 'deepseek');
/** P67-S5：`--skin` 跑 A8 Q 版皮肤（skin.json + models/ds-whale-girl + live2d 设置）。 */
const SKIN = process.argv.includes('--skin');
/** P67-S5：`--skin-switch` 额外验运行中切后端/回退（live2d → frame → live2d → frame）。 */
const SKIN_SWITCH = process.argv.includes('--skin-switch');
/** P70-S5 phase 2：`--v4` 跑真实隔离 genzai-v4 新皮肤（混合后端 + 旧 P68 帧包/皮肤用于切换与回退链）。 */
const V4 = process.argv.includes('--v4');
const V4_SKIN_SRC = path.resolve(ROOT, 'data', 'pet', 'skins', 'genzai-v4');
const V4_MODEL_SRC = path.resolve(ROOT, 'data', 'pet', 'models', 'genzai-v4');
const V4_PACK_SRC = path.resolve(ROOT, 'data', 'pet', 'packs', 'genzai-v4');
const OLD_PACK_SRC = path.resolve(ROOT, 'data', 'pet', 'packs', 'genzai-whale');
const OLD_SKIN_SRC = path.resolve(ROOT, 'data', 'pet', 'skins', 'genzai-whale');
/** 启动回退链隔离场景：--v4-scenario=missing-skin|missing-model|missing-pack|missing-both|bad-skin|missing-skin-old|all-missing */
const V4_SCENARIO = (() => {
  const arg = process.argv.slice(2).find((item) => item.startsWith('--v4-scenario='));
  return arg ? String(arg.split('=')[1] || '').trim() : '';
})();
const SKIN_SRC = path.resolve(ROOT, 'data', 'pet', 'skins', 'ds-whale-girl');
const SKIN_MODEL_SRC = path.resolve(ROOT, 'data', 'pet', 'models', 'ds-whale-girl');
const SKIN_CORE_SRC = path.resolve(ROOT, 'data', 'pet', 'core', 'live2dcubismcore.min.js');
/** Core 不进 git；smoke 用本机参考目录里的 Core 作为 GENZAI_CUBISM_CORE，避免联网。 */
const CORE_CANDIDATES = [
  process.env.GENZAI_CUBISM_CORE,
  SKIN_CORE_SRC,
  path.resolve(ROOT, '..', '_work', 'P66', 'ref', 'gawuwuwu-dsh-live2d', 'electron', 'assets', 'vendor', 'live2dcubismcore.min.js'),
].filter(Boolean);

function findElectron() {
  const candidates = [
    process.env.GENZAI_ELECTRON_PATH,
    path.join(ROOT, 'data', 'runtime', 'electron-v45.0.0', 'electron.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'electron', 'electron.exe'),
  ].filter(Boolean);
  return candidates.find((file) => {
    try { return fs.existsSync(file); } catch { return false; }
  }) || '';
}

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const electron = findElectron();
if (!electron) {
  console.log('⏭️  没找到 Electron 运行时（data/runtime/electron-v45.0.0/electron.exe 或 GENZAI_ELECTRON_PATH），跳过 smoke');
  process.exit(0);
}

const tmpDir = fs.mkdtempSync(path.join(SCRATCH_ROOT, '.tmp-pet-smoke-'));
if (!tmpDir.startsWith(SCRATCH_ROOT)) throw new Error(`临时目录越界：${tmpDir}`);
const dataDir = path.join(tmpDir, 'data');
const shotPath = path.join(tmpDir, 'pet-window.png');
const sceneDir = path.join(tmpDir, 'shots');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(sceneDir, { recursive: true });

let server = null;
let child = null;
// P66-S4：假宿主收到的眼睛上报（只用来断言「请求里没有原图」/标题形状）。
const desktopReports = [];
const shotReports = [];
// P66-S5：功能键假宿主状态（设置/专注/聊天/诊断），只断言链路，不碰真实数据。
let fakeSettings = {
  // P67-S2：故意模拟“真实用户旧设置”（v1 + double），验证桌宠在 DSH 重启前
  // 内存按 right-double 处理（否则 S2 末只重启桌宠时还是左双击开菜单）。
  version: 1,
  scale: 0.9, opacity: 1, clickThrough: true, alwaysOnTop: true,
  quiet: { enabled: true, from: '23:00', to: '08:00' },
  talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true },
  eyes: { peek: true, mask: { phone: true, id: true, bank: true, email: true, ip: true, key: true, address: true }, keepShots: false },
  menu: { activation: 'double', hotkey: 'Ctrl+Alt+M', tooltips: true },
  model: { id: 'aboutme', backend: 'frame' },
};
let fakeFocus = false;
const chatReports = [];
const menuReports = [];
const focusReports = [];
// P67-S2：手势 reaction 转发到宿主 /action 的记录（只断言动作名，不含台词）。
const actionReports = [];
// P67-S4：home_pet 新指令回执与自拍回传（断言只截她自己的窗、不落盘）。
const directiveAcks = [];
const selfieReports = [];

function readRequestBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function fakeHost() {
  return new Promise((resolve) => {
    server = http.createServer(async (req, res) => {
      // P71-S8 起 main 轮询 /status?idleMs=…；旧 endsWith 匹配不到带 query 的握手 → 假宿主一直
      // 报 offline。按 pathname 匹配（握手仍是 /pet-api/status，只是多了查询参数）。
      if (String(req.url || '').split('?')[0].endsWith('/pet-api/status')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          pet: { installed: true, running: true, dir: APP_DIR, model: { id: 'placeholder' } },
          role: { id: 'test', name: '小鲸鱼' },
          focus: { enabled: fakeFocus },
          settings: fakeSettings,
          serverTime: Date.now(),
        }));
        return;
      }
      // S3：桌宠每 1.5s 轮询相位；假宿主固定 idle，修订号 1。
      // S4：同时下发一次「读前台」和一次「试拍」，验证眼睛链路（用假图，不截真实屏幕）。
      if (req.url?.includes('/pet-api/state')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, phase: 'idle', mood: 'idle', source: 'test', revision: 1,
          running: true, character: '小鲸鱼', serverTime: Date.now(),
          desktop: {
            ok: true, intervalMs: 1000, fullscreen: 'hide', peek: true, showTitle: false,
            keepShots: false, focus: fakeFocus,
            mask: { phone: true, id: true, bank: true, email: true, ip: true, key: true, address: true },
            forceForeground: 1,
            request: { id: 's-test-1', kind: 'shot', at: Date.now() },
          },
        }));
        return;
      }
      if (req.method === 'POST' && req.url?.includes('/pet-api/desktop')) {
        const body = await readRequestBody(req);
        try { desktopReports.push(JSON.parse(body)); } catch { desktopReports.push({ bad: body.slice(0, 80) }); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (req.method === 'POST' && req.url?.includes('/pet-api/shot')) {
        const body = await readRequestBody(req);
        try { shotReports.push(JSON.parse(body)); } catch { shotReports.push({ bad: body.slice(0, 80) }); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true,"shot":{"id":"shot-test"}}');
        return;
      }
      // P66-S5：设置/专注/聊天/诊断（假宿主只记录与回固定结果）。
      if (req.url?.includes('/pet-api/settings')) {
        if (req.method === 'POST') {
          const body = await readRequestBody(req);
          try {
            const parsed = JSON.parse(body);
            const patch = parsed && typeof parsed === 'object' ? (parsed.settings || parsed) : {};
            const merge = (key) => (patch[key] && typeof patch[key] === 'object'
              ? { ...(fakeSettings[key] || {}), ...patch[key] }
              : fakeSettings[key]);
            fakeSettings = {
              ...fakeSettings, ...patch,
              menu: merge('menu'), quiet: merge('quiet'), talk: merge('talk'), eyes: merge('eyes'),
            };
          } catch {}
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, settings: fakeSettings }));
        return;
      }
      if (req.method === 'POST' && req.url?.includes('/pet-api/focus')) {
        const body = await readRequestBody(req);
        try { fakeFocus = JSON.parse(body)?.enabled === true; } catch {}
        focusReports.push({ enabled: fakeFocus });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, focus: { enabled: fakeFocus, source: 'menu' } }));
        return;
      }
      if (req.method === 'POST' && req.url?.includes('/pet-api/chat')) {
        const body = await readRequestBody(req);
        let text = '';
        try { text = String(JSON.parse(body)?.text || ''); } catch {}
        chatReports.push({ text, at: Date.now() });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          reply: { id: 'm-chat-test', text: `收到啦：${text}（smoke）`, modality: 'text' },
          latencyMs: 120,
        }));
        return;
      }
      if (req.method === 'POST' && req.url?.includes('/pet-api/menu/report')) {
        const body = await readRequestBody(req);
        try { menuReports.push(JSON.parse(body)); } catch { menuReports.push({ bad: body.slice(0, 80) }); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      // P67-S2：手势反应（pat/poke/startle/wheel…）转发到宿主；只记动作名。
      if (req.method === 'POST' && req.url?.includes('/pet-api/action')) {
        const body = await readRequestBody(req);
        try { actionReports.push(JSON.parse(body)); } catch { actionReports.push({ bad: body.slice(0, 80) }); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true,"interaction":true}');
        return;
      }
      // P67-S4：home_pet 指令回执 / 自拍回传（假宿主只记录；PNG 不落盘）。
      if (req.method === 'POST' && req.url?.includes('/pet-api/directive/ack')) {
        const body = await readRequestBody(req);
        try { directiveAcks.push(JSON.parse(body)); } catch { directiveAcks.push({ bad: body.slice(0, 80) }); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (req.method === 'POST' && req.url?.includes('/pet-api/selfie/shot')) {
        const body = await readRequestBody(req);
        try { selfieReports.push(JSON.parse(body)); } catch { selfieReports.push({ bad: body.slice(0, 80) }); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true,"resolved":true}');
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"ok":false}');
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function waitForExit(proc, timeoutMs) {
  return new Promise((resolve) => {
    let timer = null;
    const finish = (code) => { if (timer) clearTimeout(timer); resolve(code); };
    timer = setTimeout(() => { try { proc.kill(); } catch {} finish('timeout'); }, timeoutMs);
    proc.once('exit', (code) => finish(code));
  });
}

/** P68-S2：同一个临时数据目录再起一次 Electron（隐藏态重启的烟测第二段）。 */
function runElectronOnce(electronPath, args, environment, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(electronPath, args, { env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, combined: `${out}\n${err}` });
    });
  });
}

try {
  const port = await fakeHost();
  // S3.5：帧包不进 git；本机有就拷进临时数据目录，验证默认目录 + 逐帧后端。
  let packDir = '';
  if (BROKEN_PACK) {
    // P68-S7：新包只有 manifest（webm 全缺）→ main 应回退 packs/aboutme；先铺好旧包+坏新包+皮肤。
    const brokenDir = path.join(dataDir, 'packs', 'genzai-whale');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.copyFileSync(path.join(NEW_PACK_SRC, 'manifest.json'), path.join(brokenDir, 'manifest.json'));
    const aboutmeDest = path.join(dataDir, 'packs', 'aboutme');
    fs.mkdirSync(path.dirname(aboutmeDest), { recursive: true });
    fs.cpSync(PACK_SRC, aboutmeDest, { recursive: true });
    if (fs.existsSync(path.join(NEW_SKIN_SRC, 'skin.json'))) {
      fs.cpSync(NEW_SKIN_SRC, path.join(dataDir, 'skins', 'genzai-whale'), { recursive: true });
    }
    fs.writeFileSync(path.join(dataDir, 'settings.json'), `${JSON.stringify({
      version: 2,
      skin: { id: 'genzai-whale', backend: 'frame', transitionMs: 120 },
    }, null, 2)}\n`);
    console.log('🧪 坏新包（只有 manifest）+ aboutme 旧包已就位：验回退链');
  } else if (NEW_PACK) {
    // P68-S7：原创新包 + skin.json（frame 后端）；不传 --pack-dir，让 main 从皮肤解析。
    if (!fs.existsSync(path.join(NEW_PACK_SRC, 'manifest.json'))) throw new Error(`--new-pack 需要 ${NEW_PACK_SRC}/manifest.json（运行期素材，不入库）`);
    const dest = path.join(dataDir, 'packs', 'genzai-whale');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(NEW_PACK_SRC, dest, { recursive: true });
    if (fs.existsSync(path.join(NEW_SKIN_SRC, 'skin.json'))) {
      fs.cpSync(NEW_SKIN_SRC, path.join(dataDir, 'skins', 'genzai-whale'), { recursive: true });
    }
    fs.writeFileSync(path.join(dataDir, 'settings.json'), `${JSON.stringify({
      version: 2,
      skin: { id: 'genzai-whale', backend: 'frame', transitionMs: 120 },
    }, null, 2)}\n`);
    console.log('🧪 新包 genzai-whale + skin.json 已拷进临时数据目录（skin.backend=frame）');
  } else if (HAS_PACK && !V4) {
    packDir = path.join(dataDir, 'packs', 'aboutme');
    fs.mkdirSync(path.dirname(packDir), { recursive: true });
    fs.cpSync(PACK_SRC, packDir, { recursive: true });
    console.log(`🧪 帧包已拷进临时数据目录：${packDir}`);
  } else if (NO_PACK && !V4) {
    // 显式指向不存在的目录：验证“未导入逐帧包 → 回退 mesh/占位、不白屏”。
    packDir = path.join(tmpDir, 'no-pack');
    console.log('🧪 --no-pack：验证缺帧包回退');
  }
  if (LOCAL_SKIN && fs.existsSync(path.join(LOCAL_SKIN_SRC, 'model3.json'))) {
    const dest = path.join(dataDir, 'models', 'deepseek');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(LOCAL_SKIN_SRC, dest, { recursive: true });
    console.log(`🧪 本机皮肤已拷进临时数据目录：${dest}`);
  }
  // P67-S5：皮肤包 + A8 模型 + 设置（backend=live2d），全程离线；Core 由 GENZAI_CUBISM_CORE 提供。
  if (SKIN) {
    if (!fs.existsSync(path.join(SKIN_SRC, 'skin.json'))) throw new Error(`--skin 需要 ${SKIN_SRC}/skin.json（运行期素材，不入库）`);
    if (!fs.existsSync(path.join(SKIN_MODEL_SRC, 'c_0120.model3.json'))) throw new Error(`--skin 需要 ${SKIN_MODEL_SRC}/c_0120.model3.json`);
    fs.cpSync(SKIN_SRC, path.join(dataDir, 'skins', 'ds-whale-girl'), { recursive: true });
    fs.cpSync(SKIN_MODEL_SRC, path.join(dataDir, 'models', 'ds-whale-girl'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'settings.json'), `${JSON.stringify({
      version: 2,
      skin: { id: 'ds-whale-girl', backend: 'live2d', transitionMs: 200 },
    }, null, 2)}\n`);
    console.log('🧪 皮肤已拷进临时数据目录，设置 skin.backend=live2d');
  }
  // P70-S5 phase 2：新皮肤 genzai-v4 + 旧 P68 + aboutme 备用帧包，全部隔离在临时数据目录。
  if (V4) {
    const required = [
      path.join(V4_SKIN_SRC, 'skin.json'),
      path.join(V4_MODEL_SRC, 'v4-final.model3.json'),
      path.join(V4_PACK_SRC, 'manifest.json'),
      path.join(OLD_PACK_SRC, 'manifest.json'),
      path.join(OLD_SKIN_SRC, 'skin.json'),
      path.join(PACK_SRC, 'manifest.json'),
    ];
    for (const file of required) {
      if (!fs.existsSync(file)) throw new Error(`--v4 需要 ${file}（运行期素材，不入库）`);
    }
    for (const kind of ['packs', 'models', 'skins']) fs.mkdirSync(path.join(dataDir, kind), { recursive: true });
    fs.cpSync(V4_SKIN_SRC, path.join(dataDir, 'skins', 'genzai-v4'), { recursive: true });
    fs.cpSync(V4_MODEL_SRC, path.join(dataDir, 'models', 'genzai-v4'), { recursive: true });
    fs.cpSync(V4_PACK_SRC, path.join(dataDir, 'packs', 'genzai-v4'), { recursive: true });
    fs.cpSync(PACK_SRC, path.join(dataDir, 'packs', 'aboutme'), { recursive: true });
    fs.cpSync(OLD_PACK_SRC, path.join(dataDir, 'packs', 'genzai-whale'), { recursive: true });
    fs.cpSync(OLD_SKIN_SRC, path.join(dataDir, 'skins', 'genzai-whale'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'settings.json'), `${JSON.stringify({
      version: 2,
      skin: { id: 'genzai-v4', backend: 'hybrid', transitionMs: 120 },
    }, null, 2)}\n`);
    console.log('🧪 genzai-v4 新皮肤（混合）+ 旧 P68/备用帧包已就位（隔离临时数据）');
    if (V4_SCENARIO) {
      const known = ['missing-skin', 'missing-model', 'missing-pack', 'missing-both', 'bad-skin', 'bad-pack', 'missing-skin-old', 'all-missing', 'runtime-decode'];
      if (!known.includes(V4_SCENARIO)) throw new Error(`未知 --v4-scenario=${V4_SCENARIO}（可用：${known.join(' / ')}）`);
      const drop = (rel) => fs.rmSync(path.join(dataDir, rel), { recursive: true, force: true });
      if (V4_SCENARIO === 'missing-skin') drop('skins/genzai-v4');
      else if (V4_SCENARIO === 'missing-model') drop('models/genzai-v4');
      else if (V4_SCENARIO === 'missing-pack') drop('packs/genzai-v4');
      else if (V4_SCENARIO === 'missing-both') { drop('models/genzai-v4'); drop('packs/genzai-v4'); }
      else if (V4_SCENARIO === 'bad-skin') fs.writeFileSync(path.join(dataDir, 'skins', 'genzai-v4', 'skin.json'), '{"schema":1,"id":"genzai-v4","name":"broken"}');
      else if (V4_SCENARIO === 'bad-pack') drop('packs/genzai-v4/walk.webm');
      else if (V4_SCENARIO === 'missing-skin-old') { drop('skins/genzai-v4'); drop('skins/genzai-whale'); drop('packs/genzai-whale'); }
      else if (V4_SCENARIO === 'all-missing') {
        drop('skins/genzai-v4'); drop('skins/genzai-whale'); drop('packs/genzai-whale');
        drop('packs/aboutme'); drop('models/genzai-v4'); drop('packs/genzai-v4');
      } else if (V4_SCENARIO === 'runtime-decode') {
        // 运行期解码失败：文件仍在、大小合法，但 walk.webm 不是可解码视频；Live2D 仍可用 → 层内回退。
        fs.writeFileSync(path.join(dataDir, 'packs', 'genzai-v4', 'walk.webm'), Buffer.alloc(4096, 0x41));
      }
      console.log(`🧪 启动回退场景：${V4_SCENARIO}`);
    }
  }
  // P70-S6：隐藏形态水彩鲸运行期素材（data/pet/whale/，不进 git）拷进临时数据目录。
  //   --whale        → 用真实素材（没有就报错，像 --new-pack 一样别假装验过）
  //   --whale-vector → 拷素材并写 style.txt=vector，验旧矢量鲸可回退
  if (WHALE) {
    fs.mkdirSync(path.join(dataDir, 'whale'), { recursive: true });
    if (!WHALE_VECTOR) {
      if (!fs.existsSync(path.join(WHALE_SRC, 'whale.png'))) {
        throw new Error(`--whale 需要 ${WHALE_SRC}/whale.png（先跑 assets/pet-character/v4/whale/prepare-whale.py）`);
      }
      fs.cpSync(WHALE_SRC, path.join(dataDir, 'whale'), {
        recursive: true,
        filter: (src) => path.basename(src) !== 'style.txt',
      });
      console.log('🧪 水彩鲸素材已拷进临时数据目录（data/pet/whale）');
    } else {
      for (const name of ['whale.png', 'whale-blink.png', 'whale.json']) {
        const src = path.join(WHALE_SRC, name);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dataDir, 'whale', name));
      }
      fs.writeFileSync(path.join(dataDir, 'whale', 'style.txt'), 'vector\n');
      console.log('🧪 水彩鲸素材 + style.txt=vector：验旧矢量鲸回退');
    }
  }
  fs.writeFileSync(path.join(dataDir, 'host.json'), `${JSON.stringify({
    version: 1,
    baseUrl: `http://127.0.0.1:${port}`,
    token: TOKEN,
    api: '/dsh-genzai-sim-agi/pet-api',
    pluginVersion: 'test',
  }, null, 2)}\n`);

  // P66-S4：假前台 JSON + 假屏幕 PNG。绝不读真实前台/真实屏幕。
  const eyesFixture = path.join(tmpDir, 'foreground-fixture.json');
  fs.writeFileSync(eyesFixture, `${JSON.stringify({
    ok: true,
    hwnd: 777,
    title: '假窗口标题（smoke，不是真实窗口）',
    process: 'fakeapp',
    pid: 1234,
    rect: { x: 0, y: 0, w: 1280, h: 720 },
    monitor: { x: 0, y: 0, w: 1280, h: 720 },
    fullscreen: false,
    at: new Date().toISOString(),
  }, null, 2)}\n`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const core = CORE_CANDIDATES.find((file) => { try { return fs.existsSync(file); } catch { return false; } });
  if (core) env.GENZAI_CUBISM_CORE = core;
  let stdout = '';
  let stderr = '';
  const electronArgs = [
    APP_DIR,
    `--data-dir=${dataDir}`,
    `--host-file=${path.join(dataDir, 'host.json')}`,
    `--screenshot=${shotPath}`,
    // 本机实测：受限会话里 Electron 45 带沙箱会在 browser 启动阶段崩；运行时同样只给桌宠进程关沙箱。
    '--no-sandbox',
    // Chromium profile 落在临时数据区（默认 %APPDATA% 在该会话里会崩）。
    `--user-data-dir=${path.join(dataDir, 'profile')}`,
    `--disk-cache-dir=${path.join(dataDir, 'profile', 'cache')}`,
    '--dev',
  ];
  if (SOAK_MS > 0) electronArgs.push(`--soak-ms=${SOAK_MS}`);
  if (SOAK_HIDDEN) electronArgs.push('--soak-hidden');
  else electronArgs.push(`--screenshot-dir=${sceneDir}`, `--scenes=${SCENES.join(',')}`);
  if (MENU_SHOTS) electronArgs.push(`--menu-shots-dir=${path.join(tmpDir, 'menu-shots')}`);
  if (MIND) electronArgs.push('--mind-selftest');
  // P68-B1：气泡自适应自检（短句/长句/状态 + 相对位置合成图）。
  if (BUBBLE_FIT) electronArgs.push(`--bubble-fit-dir=${path.join(tmpDir, 'bubble-fit')}`);
  // P68-B2：气泡跟随自检（6 次移动 + 抖动/节流 + 3 张截图）。
  if (BUBBLE_FOLLOW) electronArgs.push(`--bubble-follow-dir=${path.join(tmpDir, 'bubble-follow')}`);
  // P67-S5：皮肤截图显式走 Live2D（--live2d 只让主进程准备 Core；后端仍由 skin.backend 决定）。
  if (SKIN) electronArgs.push('--live2d');
  if (V4) {
    electronArgs.push('--live2d');
    // soak 只测长跑/隐藏态；混合 selftest 只在普通验收跑（避免拉长 soak/被隐藏态干扰）。
    if (!FORCE_REDUCED && !V4_SCENARIO && SOAK_MS === 0) electronArgs.push('--hybrid-selftest');
  }
  if (SKIN_SWITCH) electronArgs.push('--skin-selftest');
  if (packDir) electronArgs.push(`--pack-dir=${packDir}`);
  if (FORCE_DPR > 0) electronArgs.push(`--force-device-scale-factor=${FORCE_DPR}`);
  if (FORCE_REDUCED) electronArgs.push('--force-prefers-reduced-motion');
  if (FORCE_DARK) electronArgs.push('--force-prefers-dark-mode');
  else if (FORCE_LIGHT) electronArgs.push('--force-prefers-light-mode');
  if (fs.existsSync(EYES_SAMPLE)) {
    electronArgs.push(`--foreground-fixture=${eyesFixture}`);
    electronArgs.push(`--capture-fixture=${EYES_SAMPLE}`);
    electronArgs.push('--desktop-interval=1000');
  }
  child = spawn(electron, electronArgs, {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  // 逐帧 one-shot（click 10s）要等播完回 idle，60s 不够；soak 另算。
  const code = await waitForExit(child, SOAK_MS > 0 ? SOAK_MS + 120_000 : 95_000);
  const combined = `${stdout}\n${stderr}`;

  ok(code === 0, `Electron 正常退出（code=${code}）`, combined.slice(-500));
  let scenes = [];
  let soakReport = null;
  let smokeReport = null;
  let guardFile = '';
  if (SOAK_MS > 0) {
    const soakLine = stdout.split(/\r?\n/).reverse().find((line) => line.includes('PET_SOAK_JSON'));
    ok(Boolean(soakLine), 'soak 打出 PET_SOAK_JSON');
    soakReport = soakLine ? JSON.parse(soakLine.slice(soakLine.indexOf('{'))) : null;
    if (process.argv.includes('--verbose') && soakReport) {
      console.log(`PET_SOAK_SAMPLES ${JSON.stringify({
        mode: soakReport.mode,
        cpuAvg: soakReport.cpuAvg,
        cpuMax: soakReport.cpuMax,
        memMaxMB: soakReport.memMaxMB,
        memTotalMaxMB: soakReport.memTotalMaxMB,
        memTotalGrowthMB: soakReport.memTotalGrowthMB,
        rendererMaxMB: soakReport.rendererMaxMB,
        windowsMax: soakReport.windowsMax,
        processesMax: soakReport.processesMax,
        hiddenSamples: soakReport.hiddenSamples,
        samples: soakReport.samples?.map((item) => ({
          atMs: item.atMs, cpu: item.cpu, mainMB: item.memMB, totalMB: item.memTotalMB, rendererMB: item.rendererMB,
          gpuMB: item.gpuMB, windows: item.windowCount, processes: item.processCount, hidden: item.characterHidden,
        })),
      })}`);
    }
    ok(soakReport?.ok === true, `soak 报告 ok（${soakReport?.error || ''}）`);
    ok(Number(soakReport?.durationMs) >= SOAK_MS - 15000,
      `soak 跑满 ${SOAK_MINUTES} 分钟（${Math.round((Number(soakReport?.durationMs) || 0) / 1000)}s）`);
    ok(Array.isArray(soakReport?.samples) && soakReport.samples.length >= Math.max(2, Math.floor(SOAK_MINUTES * 2) - 1),
      `每 30 秒采样（${soakReport?.samples?.length ?? 0} 条）`);
    ok(Number.isFinite(Number(soakReport?.cpuAvg)) && Number(soakReport.cpuAvg) >= 0,
      `记录 CPU 基线（avg ${soakReport?.cpuAvg}%）`);
    ok(Number(soakReport?.cpuAvg) < 12, `待机 CPU 未失控（avg ${soakReport?.cpuAvg}% < 12%）`);
    ok(Number(soakReport?.memMaxMB) > 0 && Number(soakReport?.memMaxMB) < 250,
      `主进程私有内存 <250MB（峰值 ${soakReport?.memMaxMB}MB；全进程 ${soakReport?.memTotalMaxMB}MB）`);
    // P70-S7：全进程私有内存峰值/窗口数/隐藏态必须被采集并输出；≤400MB 的判定留给 S7 phase 2（新皮肤）。
    ok(Number(soakReport?.memTotalMaxMB) > 0,
      `采集全进程私有内存峰值（${soakReport?.memTotalMaxMB}MB；S7 phase 2 再判 ≤400MB）`);
    ok(Number.isFinite(Number(soakReport?.windowsMax)) && Number(soakReport.windowsMax) >= 1,
      `采集窗口数峰值（${soakReport?.windowsMax}；最少 ${soakReport?.windowsMin}；进程 ${soakReport?.processesMax}）`);
    ok(Array.isArray(soakReport?.samples)
      && soakReport.samples.every((item) => Number.isFinite(Number(item.windowCount)) && typeof item.characterVisible === 'boolean'),
      '每条采样都带窗口数/可见性（隐藏态判定不靠猜）');
    ok(Number.isFinite(Number(soakReport?.cpuMax)) && Number(soakReport?.cpuMax) >= Number(soakReport?.cpuAvg || 0),
      `记录 CPU 峰值（avg ${soakReport?.cpuAvg}% / max ${soakReport?.cpuMax}%）`);
    if (SOAK_HIDDEN) {
      ok(soakReport?.mode === 'hidden', `soak 模式 = 隐藏态（${soakReport?.mode || '—'}）`);
      ok(Number(soakReport?.hiddenSamples) === Number(soakReport?.samples?.length) && soakReport?.hiddenSamplesAll === true,
        `隐藏态全程窗口不可见（${soakReport?.hiddenSamples}/${soakReport?.samples?.length} 条采样）`);
      ok(soakReport?.hiddenRestored === true, '隐藏态 soak 结束前已恢复显示（保证末张截图不是空图）');
    } else {
      ok(soakReport?.mode === 'visible', `soak 模式 = 可见（离屏）（${soakReport?.mode || '—'}）`);
    }
    const lastSample = Array.isArray(soakReport?.samples) ? soakReport.samples[soakReport.samples.length - 1] : null;
    ok(Array.isArray(lastSample?.contentSize)
      && Math.abs(Number(lastSample.contentSize[0]) - 270) <= 4
      && Math.abs(Number(lastSample.contentSize[1]) - 306) <= 4,
      `soak 全程窗口内容区 270×306±4（pro 0.9：300×340×0.9；末次 ${lastSample?.contentSize}；DPI 取整与应用护栏同容差）`);
    ok(soakReport?.renderer?.poseOk === true, 'soak 末 Pose 合法（无 NaN）');
    if (SOAK_HIDDEN) {
      // 隐藏态真实停帧（P70-S7 phase 2：hide() 后 main 明确 setFramePaused(true)，renderer fps 应跌到 0）。
      const hiddenSamples = (Array.isArray(soakReport?.samples) ? soakReport.samples : [])
        .filter((item) => item && item.characterHidden === true);
      const pausedSamples = hiddenSamples.filter((item) => Number(item?.renderer?.fps) <= 1).length;
      ok(pausedSamples >= Math.max(1, hiddenSamples.length - 2),
        `隐藏态 renderer 停帧（${pausedSamples}/${hiddenSamples.length} 条 fps≤1，隐藏不空转）`);
    } else {
      ok(Number.isFinite(Number(soakReport?.renderer?.fps)) && Number(soakReport?.renderer?.fps) > 10,
        `soak 末仍在出帧（${soakReport?.renderer?.fps}fps）`);
    }
    const soakFile = String(soakReport?.file || '');
    const soakBytes = soakFile && fs.existsSync(soakFile) ? fs.statSync(soakFile).size : 0;
    ok(soakBytes > 20000, `soak 末截图正常（${soakBytes} B）`);
  } else {
    const smokeLine = stdout.split(/\r?\n/).reverse().find((line) => line.includes('PET_SMOKE_JSON'));
    ok(Boolean(smokeLine), 'app 打出 PET_SMOKE_JSON');
    const report = smokeLine ? JSON.parse(smokeLine.slice(smokeLine.indexOf('{'))) : null;
    smokeReport = report;
    ok(Boolean(report?.ok), `截图报告 ok（${report?.error || ''}）`);
    scenes = Array.isArray(report?.scenes) ? report.scenes : [];
    ok(scenes.length === SCENES.length, `${SCENES.length} 个动作场景都截了（实际 ${scenes.length}）`);
    const sceneNames = scenes.map((item) => item.name).join(',');
    ok(sceneNames === SCENES.join(','), `场景顺序/名称正确（${sceneNames}）`);
    ok(scenes.every((item) => fs.existsSync(item.file)), '每张场景截图文件存在');
    // P68-S2：鲸鱼只有 96×80，透明占比 ~0.96、体积比人形小；通用阈值只对其它场景生效。
    const genericScenes = scenes.filter((item) => item.name !== 'whale');
    const sceneBytes = genericScenes.map((item) => Number(item.bytes) || 0);
    const minBytes = sceneBytes.length ? Math.min(...sceneBytes) : 0;
    if (genericScenes.length) {
      ok(minBytes > 20000, `每张场景截图 > 20KB（最小 ${minBytes} B）`);
    } else {
      // P70-S6：只跑 --scenes=whale 时没有其它场景；鲸鱼窗透明占比高、体积小，单独设阈值。
      const whaleBytes = scenes.map((item) => Number(item.bytes) || 0);
      ok(whaleBytes.length > 0 && Math.min(...whaleBytes) > 3000, `鲸鱼场景截图非空（最小 ${Math.min(...whaleBytes)} B）`);
    }
    // P71-S5：鲸鱼窗=鲸鱼本体（96×80×大小），不再是 300×340 里的一只小鲸鱼；人形场景仍按 ≥200px。
    const humanScenes = scenes.filter((item) => item.name !== 'whale');
    const whaleScenes = scenes.filter((item) => item.name === 'whale');
    if (humanScenes.length) {
      ok(humanScenes.every((item) => Number(item.width) >= 200 && Number(item.height) >= 200),
        `场景截图按 DPI 放大（${humanScenes[0]?.width}x${humanScenes[0]?.height}）`);
    }
    if (whaleScenes.length) {
      ok(whaleScenes.every((item) => Number(item.width) >= 90 && Number(item.height) >= 70),
        `鲸鱼本体窗截图按 DPI 放大（${whaleScenes[0]?.width}x${whaleScenes[0]?.height}；96×80 基准）`);
    }
    ok(genericScenes.every((item) => Number(item.transparentRatio) > 0.2 && Number(item.transparentRatio) < 0.9), '场景截图保持透明背景');
    // 手势场景（如 startle）由 touch 断言单独验，不参加「逐帧动作画面互不相同」的哈希比较。
    const actionScenes = scenes.filter((item) => !GROUND_SCENES.has(item.name) && item.name !== 'whale'
      && !TOUCH_SCENES.has(item.name));
    const hashes = new Set(actionScenes.map((item) => crypto.createHash('sha256').update(fs.readFileSync(item.file)).digest('hex')));
    if (FORCE_REDUCED) {
      ok(true, 'reduced-motion 下 idle/walk 允许同帧（停 bob/停帧，不做画面差异断言）');
    } else {
      ok(hashes.size === actionScenes.length, `${actionScenes.map((item) => item.name).join('/')} 画面互不相同`);
    }
    ok(Number(report?.width) >= 90 && Number(report?.height) >= 70, `截图尺寸合理（${report?.width}x${report?.height}）`);

    // ── P68-S7：待机 5 方向（--gaze-variants）──────────────────────────────
    if (GAZE_VARIANTS) {
      const gazeScenes = scenes.filter((item) => item.name.startsWith('gaze-'));
      ok(gazeScenes.length === 5, `5 个待机方向都截了（实际 ${gazeScenes.length}）`);
      ok(gazeScenes.map((item) => item.name).join(',') === GAZE_SCENE_NAMES.join(','), '方向顺序 front/left/right/up/down');
      ok(gazeScenes.map((item) => item.variant).join(',') === 'front,left,right,up,down',
        `renderer 变体按方位切换（${gazeScenes.map((item) => item.variant).join(',')}）`);
      ok(gazeScenes.every((item) => item.gaze && item.gaze.idleVariants
        && Object.keys(item.gaze.idleVariants).length >= 5), '引擎里 5 个变体都在（idle-front/left/right/up/down）');
      const loads = gazeScenes.map((item) => Number(item.gaze?.variantLoads) || 0);
      ok(loads.every((value, index) => index === 0 || value >= loads[index - 1]), `variantLoads 只增不减（${loads.join(',')}）`);
      ok(loads[loads.length - 1] <= 4, `5 个方向最多 load 4 次（实际 ${loads[loads.length - 1]}，blob 复用）`);
      ok(gazeScenes.every((item) => Number(item.transparentRatio) > 0.2 && Number(item.transparentRatio) < 0.9),
        '变体截图保持透明背景');
      ok(new Set(gazeScenes.map((item) => crypto.createHash('sha256').update(fs.readFileSync(item.file)).digest('hex'))).size === 5,
        '5 张方向截图画面互不相同');
    }
    if (FORCE_REDUCED) {
      ok(report?.reducedMotion === true, 'prefers-reduced-motion 已强制为 reduce');
      ok(report?.frameReducedMotion === true, '逐帧后端收到 reducedMotion（停帧，不继续播放）');
    }
    ok(Array.isArray(report?.contentSize)
      && Math.abs(Number(report.contentSize[0]) - 270) <= 4
      && Math.abs(Number(report.contentSize[1]) - 306) <= 4,
      `默认窗口内容区 = pro 0.9（270×306±4，实际 ${report?.contentSize}）`);
    ok(report?.windowOnScreen === false, '测试窗在虚拟屏外（不占用户桌面，仍按可见页出帧）');
    ok(report?.windowGuard?.ok === true,
      `外力放大 1676×1921 后被护栏拉回（${report?.windowGuard?.after?.contentSize}）`);
    ok(report?.windowGuard?.tolerance?.ok === true,
      `4px 取整不反复回拉（${report?.windowGuard?.tolerance?.after?.contentSize}）`);
    ok(Boolean(report?.windowGuard?.file) && fs.existsSync(report?.windowGuard?.file), '护栏自检截图存在');

    // ── P67-S2：手势场景（合成鼠标事件；断言 renderer 状态机）─────────────
    const touchScenes = scenes.filter((item) => TOUCH_SCENES.has(item.name));
    if (touchScenes.length) {
      const byName = (name) => touchScenes.find((item) => item.name === name);
      const lastOf = (name) => byName(name)?.touch?.gesture?.last || null;
      const pat = byName('pat');
      const poke = byName('poke');
      if (pat) ok(pat.touch?.gesture?.last?.reaction === 'pat' && pat.touch.gesture.last.region === 'head',
        `pat：点头 → pat（${pat.touch?.gesture?.last?.reaction}）`);
      if (poke) ok(poke.touch?.gesture?.last?.reaction === 'poke', `poke：点身体 → poke（${poke.touch?.gesture?.last?.reaction}）`);
      // R7：部位命中（face/feet/tail）——last.region 必须是 renderer 判出的部位。
      for (const [scene, region, reaction] of [['face', 'face', 'pat'], ['feet', 'feet', 'tickle'], ['tail', 'tail', 'tail']]) {
        const item = byName(scene);
        if (!item) continue;
        ok(item.touch?.gesture?.last?.region === region && item.touch.gesture.last.reaction === reaction,
          `${scene} 场景命中部位 ${region} → ${reaction}（${item.touch?.gesture?.last?.region}/${item.touch?.gesture?.last?.reaction}）`);
      }
      const menuScene = byName('menu');
      if (menuScene) {
        ok(menuScene.touch?.menuOpen === true, 'menu 场景真的打开了菜单');
        ok(menuScene.touch?.icons === 8, `menu 8 个图标（${menuScene.touch?.icons}）`);
        ok(menuScene.touch?.mousePermission === false, '第 9 个入口「电脑权限」已启用（P71-S8：不再置灰）');
        ok(menuScene.touch?.focusable === false, '菜单窗 focusable:false（不抢焦点）');
        ok(Boolean(menuScene.touch?.menuShot?.file) && fs.existsSync(menuScene.touch.menuShot.file),
          `菜单截图存在（${menuScene.touch?.menuShot?.bytes || 0} B）`);
      }
      const rightDouble = byName('right-double');
      if (rightDouble) {
        ok(rightDouble.touch?.menuOpen === true, '右键连点两下 → 开菜单');
        ok(rightDouble.touch?.closedByToggle === true, '同一手势再点两下 → 关菜单（P68-S2 开关）');
        ok(Number(rightDouble.touch?.gesture?.machine?.total?.menus) >= 2, '右键双击没有误触发反应/拖动（2 次 toggle）');
      }
      const leftDouble = byName('left-double');
      if (leftDouble) {
        ok(leftDouble.touch?.gesture?.activation === 'right-double',
          `旧设置 v1/double 在桌宠内存按 right-double 处理（${leftDouble.touch?.gesture?.activation}）`);
        ok(lastOf('left-double')?.reaction === 'startle' && lastOf('left-double')?.source === 'double',
          `左键双击 → 反应（${lastOf('left-double')?.reaction}/${lastOf('left-double')?.source}）`);
        ok(leftDouble.touch?.gesture?.menuOpen === false, '左键双击不再开菜单');
      }
      const longPress = byName('long');
      if (longPress) {
        ok(longPress.touch?.mid?.last?.reaction === 'hold', `长按 500ms → hold（${longPress.touch?.mid?.last?.reaction}）`);
        ok(longPress.touch?.mid?.holdActive === true, '长按期间 holdActive=true');
        ok(longPress.touch?.gesture?.holdActive === false, '松手放下（holdActive=false）');
      }
      const multi = byName('multi');
      if (multi) {
        ok(lastOf('multi')?.reaction === 'dizzy' && lastOf('multi')?.source === 'multi',
          `连点 3 次 → dizzy（${lastOf('multi')?.reaction}）`);
      }
      const wheel = byName('wheel');
      if (wheel) {
        ok(lastOf('wheel')?.reaction === 'happy' && lastOf('wheel')?.source === 'wheel',
          `滚轮 → happy（${lastOf('wheel')?.reaction}）`);
      }
      const gaze = byName('gaze');
      if (gaze) {
        ok(Number(gaze.touch?.gaze?.gaze?.x) > 0, `全屏光标在右侧 → gaze.x>0（${gaze.touch?.gaze?.gaze?.x}）`);
        ok(typeof gaze.touch?.gaze?.transform === 'string' && gaze.touch.gaze.transform.includes('translate'),
          'renderer 应用了视线位移');
      }
      const startle = byName('startle');
      if (startle && FORCE_REDUCED) {
        // reduced-motion：手势层按设计不触发 startle（不跳、不悬空）。
        ok(Number(startle.touch?.gaze?.startleAt) === 0
          && !/translateY\(-\d/.test(String(startle.touch?.gaze?.transform || '')),
          `reduced-motion 下快划不触发 startle（startleAt=${startle.touch?.gaze?.startleAt}）`);
      } else if (startle) {
        ok(Number(startle.touch?.gaze?.startleAt) > 0, '快速划过 → startleAt 记录');
        // P71-S12（主人反馈①，修复 6e0c24bd）：程序化跳一下的位移随时间衰减，触发瞬间不再是 -13px 常数；
        // 700ms 后无人点击也必须自己到期（不再悬空）。
        const triggerTransform = String(startle.touch?.gaze?.transform || '');
        const afterTransform = String(startle.touch?.gazeAfter?.transform || '');
        const jump = /translateY\(-(\d+(?:\.\d+)?)px\) scale\(1\.0\d+\)/.exec(triggerTransform);
        ok(Boolean(jump) && Number(jump[1]) > 0 && Number(jump[1]) <= 13.01,
          `startle 有跳一下的程序化位移（触发后 300ms 读到 ${jump ? `translateY(-${jump[1]}px)` : triggerTransform || '空'}）`);
        ok(startle.touch?.startleReturn?.triggered === true, 'startle 回归：确认第一次读取时反应仍在（计时器起点正确）');
        ok(startle.touch?.startleReturn?.returned === true
          && !afterTransform.includes('translateY(-')
          && Number(startle.touch?.startleReturn?.waitedMs) >= 1000,
          `startle 后 >1s 自动回位（无人点击；transform="${afterTransform}"，等待 ${startle.touch?.startleReturn?.waitedMs}ms）`);
        ok(Number(startle.touch?.gazeAfter?.startleAt) === Number(startle.touch?.gaze?.startleAt),
          `自动回位没有重置 startleAt（${startle.touch?.gaze?.startleAt} → ${startle.touch?.gazeAfter?.startleAt}）`);
      }
      // 反应台词：pet-lines（主进程 import）挑一句短气泡；动作同时转发宿主 /action。
      const actionNames = actionReports.map((item) => String(item?.action || ''));
      if (byName('pat') && byName('poke')) {
        ok(actionNames.includes('pat') && actionNames.includes('poke'),
          `手势反应转发宿主 /action（${actionNames.slice(0, 10).join(',')}）`);
      } else if (actionNames.length) {
        ok(Boolean(actionNames.find((name) => ['pat', 'poke', 'startle'].includes(name))),
          `手势反应转发宿主 /action（${actionNames.slice(0, 10).join(',')}）`);
      }
      if (actionNames.length) {
        ok(Boolean(report?.lastReactionLine?.text) && report.lastReactionLine.text.length > 0,
          `反应台词已挑出（${report?.lastReactionLine?.action}：${String(report?.lastReactionLine?.text || '').slice(0, 12)}）`);
      } else {
        ok(true, '本组场景没有手势反应（只有菜单/右键双击），跳过反应台词断言');
      }
    }

    // ── P68-S2：鲸鱼形态场景（菜单隐藏→鲸鱼、命中掩膜、菜单锚点、toggle、边界、变回人形）──
    const whaleScene = scenes.find((item) => item.name === 'whale');
    if (whaleScene) {
      const whale = whaleScene.whale || {};
      const whaleMenu = whaleScene.menu || {};
      const toggle = whaleScene.menuToggle || {};
      ok(whaleScene.ok === true, `鲸鱼场景自检 ok（${JSON.stringify({
        form: whale.state?.form, center: whale.hit?.center, toggle, fullscreen: whaleScene.fullscreen, lock: whaleScene.lock, human: whaleScene.human?.form,
      })}）`);
      ok(whale.state?.form === 'whale' && whale.state?.backend === 'whale',
        `菜单隐藏 → 小鲸鱼形态（form=${whale.state?.form}/${whale.state?.backend}）`);
      // P70-S6：默认隐藏形态 = 水彩鲸透明图层；style.txt=vector 时回退旧矢量鲸。
      const expectedStyle = WHALE_VECTOR ? 'vector' : 'image';
      ok(whale.state?.style === expectedStyle && (expectedStyle === 'image'
        ? whale.state?.imageReady === true && whale.state?.fallbackReason === ''
        : whale.state?.imageReady === false && whale.state?.fallbackReason === 'style-vector'),
        `隐藏形态素材=${whale.state?.style}（期望 ${expectedStyle}，回退原因=${whale.state?.fallbackReason}）`);
      // 系统「减少动画」：鲸鱼渲染器拿到 reducedMotion=true，停呼吸/摆尾/眨眼（静态基准帧）。
      if (FORCE_REDUCED) {
        ok(whale.state?.reducedMotion === true, '减少动画：鲸鱼渲染器 reducedMotion=true');
      }
      if (expectedStyle === 'image') {
        const blinkCopied = fs.existsSync(path.join(dataDir, 'whale', 'whale-blink.png'));
        ok(!blinkCopied || whale.state?.blinkReady === true,
          `水彩鲸眨眼帧可选加载（blinkReady=${whale.state?.blinkReady}）`);
        ok(Number(whale.state?.imageSize?.width) === 384, `水彩鲸贴图 384 宽（${whale.state?.imageSize?.width}×${whale.state?.imageSize?.height}）`);
      }
      // P71-S5：鲸鱼窗=鲸鱼本体 → 掩膜覆盖大部分窗口（旧 300×340 窗时只有 0.005–0.15）。
      ok(whale.state?.maskReady === true && Number(whale.state?.coverage) > 0.2 && Number(whale.state?.coverage) < 0.85,
        `鲸鱼自产 256×256 alpha 掩膜（覆盖 ${whale.state?.coverage}）`);
      ok(whale.hit?.center === true, '鲸鱼中心命中（点得动）');
      ok(whale.hit?.above === false && whale.hit?.corner === false && whale.hit?.windowMiddle === true,
        `鲸鱼外面/窗口角落穿透（above=${whale.hit?.above} corner=${whale.hit?.corner} middle=${whale.hit?.windowMiddle}）`);
      ok(whale.box?.width === 96 && whale.box?.height === 80,
        `鲸鱼包围盒 96×80（${whale.box?.width}×${whale.box?.height}）`);
      ok(Boolean(whale.shot?.file) && fs.existsSync(whale.shot.file) && Number(whale.shot.bytes) > 3000,
        `鲸鱼截图存在（${whale.shot?.bytes || 0} B，透明 ${whale.shot?.transparentRatio}）`);
      // P70-S6：左键单击 → 压扁回弹反应截图（whaleSay 延迟一个双击窗口后 react）。
      ok(Boolean(whaleScene.poke?.shot?.file) && fs.existsSync(whaleScene.poke.shot.file)
        && Number(whaleScene.poke.shot.bytes) > 3000, `点击水彩鲸有反应截图（${whaleScene.poke?.shot?.bytes || 0} B）`);
      // 鲸鱼本体窗：身体占大头，但四角/边缘仍是透明（不再要求旧窗那种 >0.85）。
      ok(Number(whale.shot?.transparentRatio) > 0.25 && Number(whale.shot?.transparentRatio) < 0.9,
        `鲸鱼窗保留透明背景（${whale.shot?.transparentRatio}）`);
      ok(whaleMenu.anchorRect?.width === 96 && whaleMenu.anchorRect?.height === 80,
        `菜单锚点按鲸鱼包围盒（${whaleMenu.anchorRect?.width}×${whaleMenu.anchorRect?.height}）`);
      ok(Boolean(whaleMenu.shot?.file) && fs.existsSync(whaleMenu.shot.file) && Number(whaleMenu.shot.bytes) > 3000,
        `鲸鱼+菜单截图存在（${whaleMenu.shot?.bytes || 0} B）`);
      ok(toggle.openBeforeToggle === true && toggle.closedByToggle === true,
        `鲸鱼形态：右键双击关菜单（${toggle.openBeforeToggle}→${toggle.closedByToggle}）`);
      ok(toggle.reopened === true, '鲸鱼形态：右键双击再开菜单（同一套 toggle）');
      ok(whaleScene.fullscreen?.hidden === true && whaleScene.fullscreen?.restored === true && whaleScene.fullscreen?.form === 'whale',
        `全屏隐藏/恢复后仍是鲸鱼（${whaleScene.fullscreen?.hidden}/${whaleScene.fullscreen?.restored}/${whaleScene.fullscreen?.form}）`);
      ok(whaleScene.lock?.paused === true && whaleScene.lock?.resumed === true,
        `锁屏停帧/解锁恢复（paused=${whaleScene.lock?.paused} resumed=${whaleScene.lock?.resumed}）`);
      ok(whaleScene.focus?.blocked === 'focus' && whaleScene.focus?.visible === true,
        `专注：不打扰但鲸鱼还在（blocked=${whaleScene.focus?.blocked}）`);
      ok(whaleScene.human?.form === 'human' && whaleScene.human?.backend !== 'whale',
        `左键双击鲸鱼 → 人形（form=${whaleScene.human?.form}/${whaleScene.human?.backend}）`);
      // P68-S3（主人实测）：隐藏 = 原地 toggle；不再跳右下角、不再收托盘。
      const hideToggle = whaleScene.hideToggle || {};
      ok(hideToggle.hit === true, '菜单隐藏图标两次都点得到');
      ok(hideToggle.firstForm === 'whale' && hideToggle.stateFirstForm === 'whale',
        `人形点隐藏 → 鲸鱼，state.form=whale（${hideToggle.firstForm}/${hideToggle.stateFirstForm}）`);
      ok(Number(hideToggle.stateWhaleX) === Number(hideToggle.targetX)
        && (hideToggle.clamped === true || Math.abs(Number(hideToggle.targetX) - Number(hideToggle.humanX)) <= 2),
        `鲸鱼落点 = 当前 x（原地；humanX=${hideToggle.humanX} targetX=${hideToggle.targetX} stateX=${hideToggle.stateWhaleX} clamp=${hideToggle.clamped}）`);
      ok(hideToggle.secondForm === 'human' && hideToggle.stateSecondForm === 'human' && hideToggle.hidden === false,
        `鲸鱼再点隐藏 → 原地变回人形、不进托盘（${hideToggle.secondForm}/${hideToggle.stateSecondForm}/hidden=${hideToggle.hidden}）`);
      ok(Number(hideToggle.stateWhaleXAfter) === Number(hideToggle.stateWhaleX),
        `两次切换后 state.json 的 whale.x 一致（${hideToggle.stateWhaleXAfter}）`);
    }

    // ── P67-S1 R4：地面场景 + 真实移动/打断自检 ──────────────────────────
    const expectedGroundScenes = SCENES.filter((name) => GROUND_SCENES.has(name));
    const groundScenes = scenes.filter((item) => GROUND_SCENES.has(item.name));
    ok(groundScenes.length === expectedGroundScenes.length,
      `${expectedGroundScenes.length} 个地面场景都截了（实际 ${groundScenes.length}）`);
    ok(groundScenes.every((item) => item.ground && Number.isFinite(Number(item.ground.feetError)) && Number(item.ground.feetError) <= 2),
      `每个地面场景脚底 ±2px（${groundScenes.map((item) => `${item.name}:${item.ground?.feetError}`).join(',')}）`);
    ok(groundScenes.every((item) => ['taskbar', 'autohide', 'windowtop'] .includes(item.ground?.kind)
      || ['dpr1', 'dpr15', 'dpr2', 'multiscreen'].includes(item.name)),
      `地面类型正确（${groundScenes.map((item) => `${item.name}:${item.ground?.kind}`).join(',')}）`);
    const gt = report?.groundTest;
    ok(gt?.ok === true, `地面/移动自检 ok（motion=${gt?.motion?.ok}，interrupted=${JSON.stringify(gt?.interrupted)}）`);
    ok(gt?.motion?.ok === true, `真实 startMotionTo 走到点（xError=${gt?.motion?.xError}）`);
    ok(Number(gt?.motion?.feetError) <= 2, `走到点脚底 ±2px（${gt?.motion?.feetError}px）`);
    ok(gt?.motion?.midWalking === true, '走动中 renderer 进入 walking');
    ok(gt?.motion?.endWalking === false, '走到点发 idle（walking=false）');
    for (const label of ['drag', 'menu', 'fullscreen', 'lock', 'focus', 'quiet']) {
      ok(gt?.interrupted?.[label]?.ok === true,
        `走动中 ${label} 打断后落回地面（feetError=${gt?.interrupted?.[label]?.feetError}）`);
    }
    ok(gt?.visiblePets === 1, `只一只可见桌宠（${gt?.visiblePets}）`);
    ok(gt?.offscreen === true, '自检窗始终在虚拟屏外');
    ok(gt?.hiddenBlocked === 'hidden', `隐藏时不走（${gt?.hiddenBlocked}）`);
    if (FORCE_REDUCED) {
      ok(gt?.reducedMotion === true && gt?.reducedWalkTransform === '',
        `reduced-motion 走路停 bob（transform="${gt?.reducedWalkTransform}"）`);
    } else {
      ok(gt?.reducedWalkOk === true, `正常走路有程序化 bob（transform="${gt?.reducedWalkTransform}"）`);
    }
    guardFile = String(report?.windowGuard?.file || '');
    ok(report?.rendererReady === true, 'renderer 回报 ready（画出了第一帧）');
    ok(report?.phase === 'idle', `与假宿主握手成功（phase=${report?.phase}）`);
    if (HAS_PACK && !SKIN && !V4) {
      // ── S3.5 逐帧后端：7 个动作 + one-shot 回 idle + 零第三方依赖 ──────────
      ok(report?.framePack?.ok === true, `帧包已加载（${(report?.framePack?.actions || []).join(',')}）`);
      if (BROKEN_PACK) {
        ok(report?.framePack?.id === 'aboutme', `坏新包 → 逐级回退旧包 aboutme（${report?.framePack?.id}）`);
        ok(report?.backend === 'frame', `回退后仍是逐帧后端（${report?.backend}），不白屏`);
        ok(combined.includes('回退 aboutme'), '启动日志写明回退原因（实测新包缺文件）');
      }
      ok(report?.backend === 'frame', `默认逐帧后端生效（backend=${report?.backend}）`, `实际 ${report?.backend}`);
      ok(report?.dependencies?.frames === true, 'frame-engine 已加载');
      ok(report?.dependencies?.pixi === false, '默认不加载 pixi');
      ok(report?.dependencies?.cubism === false, '默认不加载 Cubism Core');
      ok(Number(report?.coreRequests) === 0, `未请求 pet-core（${report?.coreRequests}）`);
      // 协议请求数按“动作文件首次加载”算，不按场景数；手势场景会复用同一动作，只要求协议被服务过。
      ok(Number(report?.packRequests) >= 1, `帧包协议已服务（packRequests=${report?.packRequests}）`);
      ok(report?.frame?.mask === true, 'idle 首帧算出 256×256 alpha 命中掩膜');
      ok(report?.hitTest?.maskReady === true && report?.hitTest?.center === true,
        `角色中心可点（${report?.hitTest?.center}）`);
      ok(report?.hitTest?.corner === false, `窗口角落穿透（${report?.hitTest?.corner}）`);
      const oneShotId = report?.oneShotRecovery?.action || 'click';
      ok(report?.oneShotRecovery?.armed?.action === oneShotId && report?.oneShotRecovery?.armed?.oneShot === true,
        `${oneShotId} 以 one-shot 播放（${report?.oneShotRecovery?.armed?.action}）`);
      ok(report?.oneShotRecovery?.ok === true,
        `one-shot 播完自动回 idle（${report?.oneShotRecovery?.recovered?.action}，${report?.oneShotRecovery?.ms}ms）`);
      // 新包 one-shot 是 2–3 秒短片（老包 click 是 10 秒长片），阈值按包区分。
      const minOneShotMs = FORCE_REDUCED ? 1000 : (NEW_PACK ? 1200 : 6000);
      ok(Number(report?.oneShotRecovery?.ms) >= minOneShotMs,
        FORCE_REDUCED
          ? `reduced-motion 下 one-shot 停帧 1.5s 后回 idle（${report?.oneShotRecovery?.ms}ms）`
          : `one-shot 确实播完才回 idle（${report?.oneShotRecovery?.ms}ms ≥ ${minOneShotMs}ms）`);
    } else if (V4_SCENARIO) {
      // ── P70-S5 phase 2：启动缺 skin/缺包/缺模型/坏包 → 跨皮肤链，不白屏 ──
      const sr = report?.skinResolution && typeof report.skinResolution === 'object' ? report.skinResolution : {};
      const expectations = {
        'missing-skin': { active: 'genzai-whale', backend: 'frame', fallback: true, reason: 'fallback-missing-skin', packId: 'genzai-whale', log: '皮肤回退：' },
        'missing-model': { active: 'genzai-v4', backend: 'frame', fallback: false, reason: 'live2d-model-missing', packId: 'genzai-v4', log: '皮肤提示：' },
        'missing-pack': { active: 'genzai-v4', backend: 'live2d', fallback: false, reason: 'frame-pack-missing', packOk: false, log: '皮肤提示：' },
        'bad-pack': { active: 'genzai-v4', backend: 'live2d', fallback: false, reason: 'frame-pack-missing', packOk: false, log: '皮肤提示：' },
        'missing-both': { active: 'genzai-whale', backend: 'frame', fallback: true, reason: 'fallback-no-backend', packId: 'genzai-whale', log: '皮肤回退：' },
        'bad-skin': { active: 'genzai-whale', backend: 'frame', fallback: true, reason: 'fallback-bad-skin', packId: 'genzai-whale', log: '皮肤回退：' },
        'missing-skin-old': { active: 'aboutme', backend: 'frame', fallback: true, reason: 'fallback-missing-skin', packId: 'aboutme', log: '皮肤回退：' },
        'all-missing': { active: 'genzai-v4', backend: 'mesh', fallback: false, reason: 'fallback-missing-skin', packOk: false, log: '皮肤提示：' },
        'runtime-decode': { active: 'genzai-v4', backend: 'hybrid', fallback: false, reason: '', packId: 'genzai-v4', log: '运行失败：frame-video-error' },
      };
      const want = expectations[V4_SCENARIO] || {};
      const backend = String(report?.backend || '');
      const backendOk = V4_SCENARIO === 'all-missing' ? ['mesh', 'placeholder'].includes(backend) : backend === want.backend;
      ok(report?.ok === true, `启动回退场景 ${V4_SCENARIO} 正常出图（backend=${backend}）`);
      ok(sr.requestedSkinId === 'genzai-v4', `请求皮肤仍是设置里的 genzai-v4（${sr.requestedSkinId}）`);
      ok(sr.activeSkinId === want.active, `实际皮肤 → ${want.active}（${sr.activeSkinId}）`);
      ok(backendOk, `实际后端 → ${V4_SCENARIO === 'all-missing' ? 'mesh/placeholder' : want.backend}（${backend}）`);
      ok(sr.fallback === want.fallback, `跨皮肤回退标记 ${want.fallback}（${sr.fallback}）`);
      if (want.reason) {
        ok(String(sr.reason || '').includes(String(want.reason || '').replace(/^fallback-/, '')), `回退原因含 ${want.reason}（${sr.reason}）`);
      }
      if (want.packId) ok(report?.framePack?.id === want.packId, `实际帧包 → ${want.packId}（${report?.framePack?.id}）`);
      if (want.packOk === false) ok(report?.framePack?.ok === false, '帧包不可用（明确回退，不白屏）');
      ok(combined.includes(want.log), `日志写明皮肤回退/提示（${want.log}）`);
      const savedSkin = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).skin || {};
      ok(savedSkin.id === 'genzai-v4' && savedSkin.backend === 'hybrid',
        `回退不改写设置（仍 genzai-v4/hybrid：${savedSkin.id}/${savedSkin.backend}）`);
      const proofScene = scenes.find((item) => item.name === 'idle') || scenes[0];
      ok(Boolean(proofScene) && Number(proofScene.transparentRatio) > 0.2 && Number(proofScene.transparentRatio) < 0.99,
        `回退后截图非空（${proofScene?.name} ${proofScene?.transparentRatio}）`);
    } else if (V4) {
      // ── P70-S5 phase 2：真实 genzai-v4 新皮肤（混合后端）+ 旧 P68 切换/回退链 ──
      const sceneBackends = (report?.scenes || []).map((item) => item.skin?.backend).filter(Boolean);
      ok(report?.backend === 'hybrid' || sceneBackends.includes('hybrid'),
        `新皮肤 hybrid 后端生效（结束 backend=${report?.backend}；场景 ${sceneBackends.join(',')}）`);
      ok(report?.framePack?.ok === true && report?.framePack?.id === 'genzai-v4',
        `新皮肤帧包 genzai-v4 加载（${report?.framePack?.id}；${(report?.framePack?.actions || []).length} 动作）`);
      ok(report?.dependencies?.pixi === true && report?.dependencies?.cubism === true, '混合后端加载 pixi + Cubism Core');
      ok(Number(report?.coreRequests) >= 1, `Core 经 pet-core 协议加载（coreRequests=${report?.coreRequests}）`);
      ok(/皮肤就绪：genzai-v4/.test(combined) && /live2d=v4-final\.model3\.json/.test(combined),
        '主进程读到新皮肤模型（skin.json → models/genzai-v4/v4-final.model3.json）');
      ok(!/\[pet-live2d\] 加载失败/.test(combined), '新模型没有加载失败');
      ok(report?.hitTest?.maskReady === true && report?.hitTest?.center === true,
        `混合 Live2D alpha 掩膜可点（maskReady=${report?.hitTest?.maskReady} center=${report?.hitTest?.center}）`);
      ok(report?.hitTest?.corner === false, `窗口角落仍穿透（corner=${report?.hitTest?.corner}）`);
      const hybrid = report?.hybridTest || null;
      if (!FORCE_REDUCED) {
        ok(hybrid?.ok === true, `混合自检 ok（${JSON.stringify({
          thinking: hybrid?.thinking?.activeLayer,
          direction: hybrid?.direction?.direction,
          oldSkin: hybrid?.oldSkinSwitch?.ok,
          fallback: hybrid?.fallbackChain?.ok,
        })}）`);
        ok(hybrid?.idle?.activeLayer === 'live2d' && hybrid?.walk?.activeLayer === 'frame'
          && hybrid?.back?.activeLayer === 'live2d',
          '混合分层：idle=Live2D → walk=帧包 → 回 Live2D');
        ok(Boolean(String(hybrid?.idle?.motion || '')) && hybrid?.idle?.motion === hybrid?.back?.motion,
          `Live2D 待机确定（${hybrid?.idle?.motion} / ${hybrid?.back?.motion}）`);
        ok(hybrid?.oneShot?.returned === true && hybrid?.oneShot?.start?.activeLayer === 'frame',
          `帧包 one-shot 播完自动回 Live2D（${hybrid?.oneShot?.id}）`);
        ok(hybrid?.expression?.activeLayer === 'live2d' && hybrid?.expression?.expression === 'smile',
          `smile 走 Live2D 表情（${hybrid?.expression?.expression}）`);
        ok(hybrid?.thinking?.activeLayer === 'frame' && hybrid?.thinking?.frameAction === 'expr-thinking'
          && hybrid?.thinking?.returned === true,
          `thinking 没有 exp3 → 逐项回落帧包 expr-thinking 并回 Live2D（${hybrid?.thinking?.frameAction}）`);
        ok(hybrid?.direction?.activeLayer === 'live2d' && hybrid?.direction?.direction === 'left',
          `Live2D 方向转头走真实 pet:cursor（direction=${hybrid?.direction?.direction}）`);
        ok(hybrid?.mouth?.activeLayer === 'live2d' && hybrid?.mouth?.talking === true && hybrid?.mouth?.ended === true,
          `口型 live2d 在实时层（talking=${hybrid?.mouth?.talking}/${hybrid?.mouth?.ended}）`);
        ok(hybrid?.oldSkinSwitch?.ok === true && hybrid?.oldSkinSwitch?.activeLayer === 'frame'
          && hybrid?.oldSkinSwitch?.restored === true,
          `运行中切旧 P68 帧包再回新皮肤（${hybrid?.oldSkinSwitch?.ms}ms）`);
        ok(hybrid?.fallbackChain?.ok === true && hybrid?.fallbackChain?.activeSkin === 'genzai-whale'
          && hybrid?.fallbackChain?.backend === 'frame' && hybrid?.fallbackChain?.restored === true,
          `运行中 hybrid-no-layer → 跨皮肤链 genzai-whale frame → 恢复请求皮肤（${hybrid?.fallbackChain?.ms}ms）`);
        ok(Math.abs(Number(hybrid?.align?.live2d?.scale) - 1.13) <= 0.01
          && Number(hybrid?.align?.frame?.scale) === 1,
          `混合脚底对齐已写进 skin.json（live2d scale=${hybrid?.align?.live2d?.scale}）`);
        ok(/皮肤回退：/.test(combined), '主进程日志写明运行中皮肤回退');
        const savedSkin = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).skin || {};
        ok(savedSkin.id === 'genzai-v4' && savedSkin.backend === 'hybrid',
          `运行中切皮肤/回退不改写设置文件（${savedSkin.id}/${savedSkin.backend}）`);
      } else {
        ok(report?.reducedMotion === true && report?.frameReducedMotion === true,
          `reduced-motion 下混合层停帧（${report?.reducedMotion}/${report?.frameReducedMotion}）`);
      }
      const idleScene = scenes.find((item) => item.name === 'idle');
      ok(Boolean(idleScene) && Number(idleScene.transparentRatio) > 0.2 && Number(idleScene.transparentRatio) < 0.99,
        `新皮肤 idle 截图有角色且背景透明（${idleScene?.transparentRatio}）`);
    } else if (SKIN) {
      // ── P67-S5 皮肤：A8 Q 版 Live2D 能加载、动作/表情映射、命中掩膜、不白屏 ──
      const sceneBackends = (report?.scenes || []).map((item) => item.skin?.backend).filter(Boolean);
      ok(report?.backend === 'live2d' || sceneBackends.includes('live2d'),
        `皮肤 live2d 后端生效（结束 backend=${report?.backend}；场景 ${sceneBackends.join(',')}）`);
      ok(report?.framePack?.ok === true, `皮肤帧包也在（回退路径可用，${(report?.framePack?.actions || []).join(',')}）`);
      ok(report?.dependencies?.pixi === true && report?.dependencies?.cubism === true, '皮肤后端加载 pixi + Cubism Core');
      ok(Number(report?.coreRequests) >= 1, `Core 经 pet-core 协议加载（coreRequests=${report?.coreRequests}）`);
      ok(/皮肤就绪：ds-whale-girl/.test(combined) && /live2d=c_0120\.model3\.json/.test(combined),
        '主进程读到皮肤模型（skin.json → models/ds-whale-girl/c_0120.model3.json）');
      ok(!/\[pet-live2d\] 加载失败/.test(combined), 'A8 模型没有加载失败');
      ok(report?.hitTest?.maskReady === true && report?.hitTest?.center === true,
        `Live2D alpha 掩膜可点（maskReady=${report?.hitTest?.maskReady} center=${report?.hitTest?.center}）`);
      ok(report?.hitTest?.corner === false, `窗口角落仍穿透（corner=${report?.hitTest?.corner}）`);
      const idleScene = scenes.find((item) => item.name === 'idle');
      ok(Boolean(idleScene) && Number(idleScene.transparentRatio) > 0.2 && Number(idleScene.transparentRatio) < 0.99,
        `Live2D idle 截图有角色且背景透明（${idleScene?.transparentRatio}）`);
      if (SKIN_SWITCH) {
        const skinTest = report?.skinTest || null;
        ok(skinTest?.ok === true, `皮肤切换自检 ok（${JSON.stringify(skinTest?.steps?.map((item) => item.backend))}）`);
        ok(skinTest?.startedBackend === 'live2d', `起始是 live2d（${skinTest?.startedBackend}）`);
        ok(skinTest?.frame?.backend === 'frame', `运行中切到帧包（${skinTest?.frame?.backend}）`);
        ok(skinTest?.live2d?.backend === 'live2d', `再切回 Live2D（${skinTest?.live2d?.backend}）`);
        ok(skinTest?.back?.backend === 'frame', `最后回退帧包（${skinTest?.back?.backend}）`);
        ok(skinTest?.feetSwitched === true,
          `脚底随后端切换（frame ${skinTest?.frame?.feetOffset} ↔ live2d ${skinTest?.live2d?.feetOffset}）`);
        // P71-S5：默认窗从 300×340 变成 pro 0.9 = 270×306，脚底偏移按窗高缩放；改用相对差，
        // 不再用旧的 280px 绝对阈值（现在实测 frame 270 / A8 桌前 244）。
        const frameFeet = Number(skinTest?.frame?.feetOffset);
        const liveFeet = Number(skinTest?.live2d?.feetOffset);
        ok(Number.isFinite(frameFeet) && Number.isFinite(liveFeet) && frameFeet >= liveFeet + 20
          && liveFeet > 0 && frameFeet <= 320,
          `帧包脚底偏高、A8 桌前脚底偏低（相对差 ≥20：${skinTest?.frame?.feetOffset}/${skinTest?.live2d?.feetOffset}）`);
        ok((skinTest?.steps || []).every((item) => Number(item.transparentRatio) > 0.2 && Number(item.transparentRatio) < 0.99),
          `切换过程每步都有角色、无白屏（${(skinTest?.steps || []).map((item) => item.transparentRatio).join(',')}）`);
        for (const step of skinTest?.steps || []) {
          // OUT_DIR 可能还不存在（只有全部通过才会在末尾创建）；--skin-switch 证据复制先建目录。
          fs.mkdirSync(OUT_DIR, { recursive: true });
          if (step.file && fs.existsSync(step.file)) fs.copyFileSync(step.file, path.join(OUT_DIR, `${TAG}-switch-${step.name}.png`));
        }
      }
    } else {
      // 缺帧包（含 --no-pack）：默认逐帧路径不可用，必须明确回退 mesh/占位，不白屏。
      ok(report?.backend === 'mesh' || report?.backend === 'placeholder', `缺帧包时明确回退（backend=${report?.backend}）`);
      ok(report?.framePack?.ok === false, `报告未导入帧包（${report?.framePack?.reason}）`);
    }
  }

  // ── P66-S4：眼睛链路（假前台 + 假图；只断言请求里没有原图/无 OCR 原文）──
  if (fs.existsSync(EYES_SAMPLE)) {
    const foreground = desktopReports.find((item) => item && item.process === 'fakeapp');
    ok(Boolean(foreground), `前台摘要已上报（${desktopReports.length} 次）`);
    ok(foreground?.title === '假窗口标题（smoke，不是真实窗口）', '前台摘要带截断标题');
    ok(foreground?.pid === 1234 && foreground?.fullscreen === false, '前台摘要带 pid/全屏状态');
    const eyeShot = shotReports.find((item) => item && item.requestId === 's-test-1');
    ok(Boolean(eyeShot), `试拍回传（${shotReports.length} 次，含菜单相机）`);
    const shotBody = eyeShot || {};
    ok(shotBody.masked === true && shotBody.requestId === 's-test-1', '回传标明已打码且对应当前请求');
    ok(Number(shotBody.maskedCount) >= 2, `假样本命中手机号/邮箱（maskedCount=${shotBody.maskedCount}）`);
    ok(Array.isArray(Object.keys(shotBody.categories || {})) && Object.keys(shotBody.categories || {}).includes('phone'), '回传带打码类别');
    const masked = Buffer.from(String(shotBody.png || ''), 'base64');
    const original = fs.readFileSync(EYES_SAMPLE);
    ok(masked.length > 1000 && masked[0] === 0x89 && masked[1] === 0x50, '回传的是合法 PNG');
    ok(!masked.equals(original), '回传的是打码后的图，不是原图');
    ok(!Object.prototype.hasOwnProperty.call(shotBody, 'raw') && !Object.prototype.hasOwnProperty.call(shotBody, 'original'), '请求里没有原图字段');
    const summary = String(shotBody.ocrSummary || '');
    // 假样本里的号段拆开写：避免发布隐私扫描把测试字面量当成真实手机号。
    const fixturePhone = ['1381', '2345', '678'].join('');
    ok(!summary.includes(fixturePhone) && !summary.includes('test.user@example.com'), 'OCR 摘要已脱敏（无手机号/邮箱原文）');
    ok(!fs.existsSync(path.join(dataDir, 'pet', 'shots')), '默认不创建 data/pet/shots（打码图只在内存）');
  }

  // ── P66-S5：功能键 6 张截图 + 8 图标各点一次（假宿主/假图）──
  let menuPack = null;
  let mindReport = null;
  if (MENU_SHOTS) {
    const menuLine = stdout.split(/\r?\n/).reverse().find((line) => line.includes('PET_MENU_JSON'));
    ok(Boolean(menuLine), 'app 打出 PET_MENU_JSON');
    menuPack = menuLine ? JSON.parse(menuLine.slice(menuLine.indexOf('{'))) : null;
    ok(menuPack?.ok === true, `功能键 smoke 报告 ok（${menuPack?.error || ''}）`);
    ok(Boolean(menuPack?.wrench?.file) && fs.existsSync(menuPack.wrench.file) && Number(menuPack.wrench.bytes) > 1000,
      `扳手窗截图存在（${menuPack?.wrench?.bytes || 0} B）`);
    ok(Array.isArray(menuPack?.shots) && menuPack.shots.length === 8, `8 张功能键截图（${menuPack?.shots?.length ?? 0}）`);
    const shotNames = (menuPack?.shots || []).map((item) => item.name).join(',');
    ok(shotNames === 'menu-ring,menu-settings,menu-settings-bottom,menu-permission,menu-input,menu-reply,menu-focus,menu-hidden', `截图顺序/名称正确（${shotNames}）`);
    for (const shot of menuPack?.shots || []) {
      ok(fs.existsSync(shot.file) && Number(shot.bytes) > 3000, `${shot.name} 截图存在且非空（${shot.bytes} B）`);
      // P68-S3 R6：菜单面板投影必须能在窗内衰减完；四边 1px 环 alpha>0 就是被窗边裁了。
      const sides = ['top', 'right', 'bottom', 'left'];
      const edgeMax = Math.max(...sides.map((side) => Number(shot.edges?.[side]?.alphaMax) || 0));
      ok(Boolean(shot.edges) && edgeMax === 0, `${shot.name} 四边 alpha=0（投影没被窗边裁）`, JSON.stringify(shot.edges || {}));
    }
    const icons = Array.isArray(menuPack?.icons) ? menuPack.icons : [];
    ok(icons.length === 8 && icons.every((item) => item.hit === true), `8 个图标各点一次（${icons.map((item) => `${item.id}:${item.hit}`).join(',')}）`);
    ok(icons.map((item) => item.id).join(',') === 'settings,camera,screen,talk,outfit,focus,hide,quit', '图标点击顺序固定');
    ok(icons.find((item) => item.id === 'camera')?.maskedCount >= 2, '相机图标走本机打码');
    ok(icons.find((item) => item.id === 'screen')?.ok === true, '看屏图标保存 eyes.peek');
    ok(menuPack?.mousePermission?.enabled === true, '电脑权限入口已启用（P71-S8：第 9 个电脑权限）');
    ok(menuPack?.menuFocusable === false, '菜单窗 focusable:false（不抢焦点）');
    ok(menuPack?.focus === true, `专注图标打开 DND（focusReports=${JSON.stringify(focusReports)}）`);
    ok(menuPack?.chat?.ok === true && String(menuPack?.chat?.text || '').length > 0, `聊天走 /pet-api/chat（${String(menuPack?.chat?.text || '').slice(0, 24)}）`);
    ok(chatReports.length === 1 && chatReports[0].text.includes('😊'), '聊天请求带中文/emoji');
    ok(menuReports.length >= 1 && menuReports.some((item) => Number(item.fps) >= 0), '桌宠诊断上报到假宿主');
  }

  // ── P68-S2：隐藏态重启（同一 dataDir 写 state.json form=whale 再起一次 Electron）──
  let restartReport = null;
  let restartShotFile = '';
  if (WHALE && !SOAK_MS) {
    const stateFile = path.join(dataDir, 'state.json');
    let stateDoc = {};
    try { stateDoc = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
    const restartX = 120;
    const restartY = 240;
    stateDoc = {
      ...stateDoc,
      form: 'whale',
      whale: { x: restartX, y: restartY, displayId: String(stateDoc?.position?.displayId || '') },
    };
    fs.writeFileSync(stateFile, `${JSON.stringify(stateDoc, null, 2)}\n`);
    restartShotFile = path.join(tmpDir, 'pet-whale-restart.png');
    const restartProfile = path.join(tmpDir, 'restart-profile');
    const restart = await runElectronOnce(electron, [
      APP_DIR,
      `--data-dir=${dataDir}`,
      `--host-file=${path.join(dataDir, 'host.json')}`,
      `--screenshot=${restartShotFile}`,
      '--no-sandbox',
      `--user-data-dir=${restartProfile}`,
      `--disk-cache-dir=${path.join(restartProfile, 'cache')}`,
      '--dev',
    ], env, 60000);
    ok(restart.code === 0, `隐藏态重启：Electron 正常退出（code=${restart.code}）`, restart.combined.slice(-400));
    const restartLine = restart.stdout.split(/\r?\n/).reverse().find((line) => line.includes('PET_SMOKE_JSON'));
    restartReport = restartLine ? JSON.parse(restartLine.slice(restartLine.indexOf('{'))) : null;
    ok(Boolean(restartReport?.ok), `隐藏态重启：截图报告 ok（${restartReport?.error || ''}）`);
    ok(restartReport?.form === 'whale', `隐藏态重启：仍是鲸鱼形态（form=${restartReport?.form}）`);
    ok(restartReport?.backend === 'whale', `隐藏态重启：鲸鱼后端（backend=${restartReport?.backend}）`);
    ok(restartReport?.lastStartupWhale?.x === restartX && restartReport?.lastStartupWhale?.y === restartY,
      `隐藏态重启：读回 state.whale 原位（${restartReport?.lastStartupWhale?.x},${restartReport?.lastStartupWhale?.y}；${JSON.stringify(restartReport?.lastStartupWhale)}）`);
    ok(restartReport?.lastStartupWhale?.source === 'saved',
      `隐藏态重启：位置来源 saved（${restartReport?.lastStartupWhale?.source}）`);
    ok(restartReport?.whaleState?.maskReady === true, '隐藏态重启：鲸鱼掩膜已回传');
    ok(restartReport?.whaleState?.style === (WHALE_VECTOR ? 'vector' : 'image'),
      `隐藏态重启：隐藏形态素材一致（style=${restartReport?.whaleState?.style}）`);
    ok(restartReport?.whaleHit?.center === true && restartReport?.whaleHit?.corner === false,
      `隐藏态重启：鲸鱼中心可点/角落穿透（${restartReport?.whaleHit?.center}/${restartReport?.whaleHit?.corner}）`);
    ok(fs.existsSync(restartShotFile) && fs.statSync(restartShotFile).size > 5000,
      `隐藏态重启：鲸鱼截图（${fs.existsSync(restartShotFile) ? fs.statSync(restartShotFile).size : 0} B）`);
  }

  const rendererErrors = combined.split(/\r?\n/).filter((line) => /\[pet-app\] renderer:(error|warning)/.test(line))
    // pixi.js 7 的着色器/镜面用 new Function，必须 'unsafe-eval'；页面只加载本地 vendor +
    // pet-core:/pet-asset:（主进程限目录/限文件），Electron 的这条通用警告不适用（见 vendor/NOTICE.md）。
    .filter((line) => !/Electron Security Warning \(Insecure Content-Security-Policy\)/.test(line))
    // 运行期解码失败场景故意损坏 walk.webm：hybrid 会按设计打一条“运行失败”warning（不白屏）。
    .filter((line) => !(V4_SCENARIO === 'runtime-decode' && /\[pet-(hybrid|frame)\] 运行失败 frame-(video-error|play-failed|action-failed|action-timeout)/.test(line)));
  ok(rendererErrors.length === 0, 'renderer 无 error/warning', rendererErrors.slice(0, 3).join(' | '));
  ok(!/Uncaught|TypeError|ReferenceError/.test(combined), '主进程/renderer 无未捕获异常');
  ok(!/Access is denied|sandbox.*[Ee]rror|Failed to create sandbox/i.test(combined), '没有 sandbox 启动失败');

  // ── P68-S1：四边 alpha 取证输出（这里只打印；硬断言在 scripts/test-pet-edge-alpha.mjs）──
  if (EDGES) {
    const targets = scenes.length ? scenes : (smokeReport ? [{ name: 'single-shot', ...smokeReport }] : []);
    if (!targets.length) console.log('\n🔎 四边 alpha：没有截图报告可打印');
    for (const item of targets) {
      const edges = item?.edges;
      console.log(`\n🔎 四边 1px 环 alpha：${item?.name || 'scene'}（截图 ${edges?.width ?? item?.width ?? '?'}×${edges?.height ?? item?.height ?? '?'}px）`);
      if (!edges) { console.log('   （报告里没有 edges：确认主进程 captureTo 带 edgeAlphaStats）'); continue; }
      for (const side of ['top', 'right', 'bottom', 'left']) {
        const stat = edges[side] || {};
        console.log(`   ${side.padEnd(6)} ${String(stat.count ?? 0).padStart(4)}px  alphaMax=${stat.alphaMax ?? '-'}  alphaMean=${stat.alphaMean ?? '-'}  lit=${stat.lit ?? '-'}  rgb=${(stat.rgb || []).join(',')}`);
      }
    }
  }

  // ── P67-S4：home_pet 新指令/状态气泡离屏自检（--mind）───────────────────
  if (MIND) {
    const mind = smokeReport?.mind || null;
    mindReport = mind;
    ok(mind?.ok === true, `mind 自检 ok（${mind?.error || ''}）`);
    ok(mind?.statusBubble?.visible === true && mind?.statusBubble?.view === 'status' && String(mind?.statusBubble?.text || '').length > 0,
      `状态气泡视图正常（${mind?.statusBubble?.view}/${mind?.statusBubble?.text}）`);
    ok(mind?.statusDedupe?.samePhaseShows === 1, `同 phase 换 text 60 次只显示 1 次（${mind?.statusDedupe?.samePhaseShows}）`);
    ok(mind?.statusDedupe?.afterPhaseChangeShows === 2, `phase 变化后才显示第 2 次（${mind?.statusDedupe?.afterPhaseChangeShows}）`);
    ok(mind?.hide?.hidden === true && mind?.show?.visible === true, 'hide/show 指令生效（隐藏→出来）');
    ok(String(mind?.poseHold?.action || '') !== '' && String(mind?.poseHold?.action || '') !== 'idle',
      `显式 pose 2.2 秒后仍是动作（${mind?.poseHold?.action}）`);
    const ackNames = directiveAcks.map((item) => String(item?.id || ''));
    ok(['1001', '1002', '1003', '1004', '1005', '1006', '1007'].every((id) => ackNames.includes(id)), `pose/expression/selfie/hide/show 都有回执（${ackNames.join(',')}）`);
    const unsupported = directiveAcks.find((item) => String(item?.id) === '1006');
    ok(unsupported?.ok === false && unsupported?.code === 'PET_EXPRESSION_UNSUPPORTED',
      `帧包 star 明确回 PET_EXPRESSION_UNSUPPORTED（${unsupported?.code || '—'}）`);
    // P68-S7：帧包真表情 + 气泡口型（新包才验；老包没有 expr-*/talk）。
    if (NEW_PACK) {
      ok(mind?.frameExpression?.ok === true && mind?.frameExpression?.action === mind?.frameExpression?.expected,
        `expression smile → ${mind?.frameExpression?.expected}（${mind?.frameExpression?.action}）`);
      ok(mind?.frameExpression?.mode === 'frame-expression' && mind?.frameExpression?.home === 'idle',
        `表情播 2 秒后回 home idle（${mind?.frameExpression?.home}）`);
      ok(mind?.talk?.action === 'talk' && mind?.talk?.active === true,
        `回复气泡期间播 talk（${mind?.talk?.action}）`);
      ok(mind?.talkEnd?.action === 'idle' && mind?.talkEnd?.active === false,
        `气泡收起后停口型回 idle（${mind?.talkEnd?.action}）`);
    }
    const selfies = selfieReports.filter((item) => item && item.ok === true && item.png);
    ok(selfies.length >= 2, `两张自拍都已回传（${selfies.length}）`);
    if (selfies.length >= 2) {
      const hashes = selfies.slice(-2).map((item) => crypto.createHash('sha256').update(String(item.png)).digest('hex'));
      ok(hashes[0] !== hashes[1], '两张自拍姿势/帧不同（不是同一张）');
    }
    const selfie = selfies[0];
    ok(Boolean(selfie), '自拍 PNG 已回传假宿主');
    if (selfie) {
      const png = Buffer.from(String(selfie.png), 'base64');
      ok(png.length > 500 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47, `自拍是合法 PNG（${png.length} B）`);
      const pngW = png.length >= 24 ? png.readUInt32BE(16) : 0;
      const pngH = png.length >= 24 ? png.readUInt32BE(20) : 0;
      const ratio = pngH > 0 ? pngW / pngH : 0;
      ok(Number(selfie.width) === pngW && Number(selfie.height) === pngH,
        `自拍回传尺寸与 PNG 一致（${selfie.width}×${selfie.height}）`);
      // 高 DPI 下 capturePage 会按 scaleFactor 放大（本机 525×595），但必须仍是角色窗比例、不是整屏。
      ok(pngW >= 300 && pngH >= 340 && pngW <= 1200 && pngH <= 1200 && Math.abs(ratio - 300 / 340) < 0.05,
        `自拍 PNG 保持角色窗比例（${pngW}×${pngH}）`);
      ok(!(pngW === 1280 && pngH === 720), '自拍没有截整屏 1280×720');
    }
    ok(!fs.existsSync(path.join(dataDir, 'pet', 'shots')), 'mind 自拍不落盘');
  }

  // ── P68-B1：气泡自适应/头顶位置/尾巴指头（--bubble-fit）────────────────
  let bubbleFitReport = null;
  if (BUBBLE_FIT) {
    const fit = smokeReport?.bubbleFit || null;
    bubbleFitReport = fit;
    ok(fit?.ok === true, `气泡自适应自检 ok（${fit?.error || ''}）`);
    const steps = Array.isArray(fit?.steps) ? fit.steps : [];
    ok(steps.length === 7, `7 张气泡证据（${steps.map((item) => item.name).join(',')}）`);
    const byName = (name) => steps.find((item) => item.name === name) || {};
    const cardOf = (step) => step.renderer?.card || {};
    for (const step of steps) {
      // 窗口变小后四边仍必须 alpha=0：投影（尾巴+模糊）仍在 32px 余量内。
      const sides = ['top', 'right', 'bottom', 'left'];
      const edgeMax = Math.max(...sides.map((side) => Number(step.edges?.[side]?.alphaMax) || 0));
      ok(Boolean(step.edges) && edgeMax === 0, `${step.name} 四边 alpha=0（投影没被窗边裁）`, JSON.stringify(step.edges || {}));
      // 尺寸链：窗口 = 卡片 + 2×32（Windows 非整数 DPI 会把离屏窗多给 1–4 DIP，
      // 与角色窗同一容差；可见卡片/命中矩形仍是精确的）。
      const card = cardOf(step);
      ok(Math.abs(Number(step.bounds?.width) - (Number(card.width) + 64)) <= 4
        && Math.abs(Number(step.bounds?.height) - (Number(card.height) + 64)) <= 4,
        `${step.name} 窗口 = 卡片 + 2×32（卡 ${card.width}×${card.height} / 窗 ${step.bounds?.width}×${step.bounds?.height}）`);
      ok(Math.abs(Number(step.cardRect?.width) - Number(card.width)) <= 1
        && Math.abs(Number(step.cardRect?.height) - Number(card.height)) <= 1,
        `${step.name} 命中矩形 = 可见卡片（${step.cardRect?.width}×${step.cardRect?.height}）`);
      ok(step.hit?.center === true && step.hit?.cornerInside === true
        && step.hit?.rightOutside === true && step.hit?.bottomOutside === true && step.hit?.transparentCorner === true,
        `${step.name} 卡片内可点 / 卡片外与透明角穿透`);
      // 尾巴：偏移 = clamp(头中心 - 卡片边, 28, 边长-28)，renderer 收到的值与 main 算的一致。
      const placement = step.placement || {};
      const span = placement.anchor === 'bottom' ? Number(card.width) : Number(card.height);
      const headDelta = placement.anchor === 'bottom'
        ? Number(placement.headCenterX) - Number(placement.cardX)
        : Number(placement.headCenterY) - Number(placement.cardY);
      const expectedTail = Math.round(Math.min(Math.max(headDelta, 28), span - 28));
      ok(Number(placement.tailOffset) === expectedTail && Number(step.renderer?.tailOffset) === expectedTail,
        `${step.name} 尾巴指她的头（anchor=${placement.anchor} offset=${placement.tailOffset}/${expectedTail}）`);
    }
    // 三种视图各自成立：短句小、长句大、状态一条。
    const inputShort = cardOf(byName('bubble-fit-input-short'));
    const inputLong = cardOf(byName('bubble-fit-input-long'));
    const replyShort = cardOf(byName('bubble-fit-reply-short'));
    const replyLong = cardOf(byName('bubble-fit-reply-long'));
    const status = cardOf(byName('bubble-fit-status'));
    ok(Number(inputShort.height) < Number(inputLong.height),
      `输入一行 → 多行卡片长高（${inputShort.height} → ${inputLong.height}）`);
    ok(Number(replyShort.width) < Number(replyLong.width) && Number(replyShort.height) < Number(replyLong.height),
      `短回复比长回复小（${replyShort.width}×${replyShort.height} → ${replyLong.width}×${replyLong.height}）`);
    ok(Number(replyShort.width) <= Number(inputShort.width),
      `一句话的回复卡不占满（${replyShort.width} ≤ 输入卡 ${inputShort.width}）`);
    ok(Number(replyLong.height) <= 420, `长回复到上限不再变高（${replyLong.height} ≤ 420）`);
    const longRenderer = byName('bubble-fit-reply-long').renderer || {};
    ok(Number(longRenderer.reply?.scrollHeight) > Number(longRenderer.reply?.clientHeight),
      `长回复内部滚动（scrollHeight ${longRenderer.reply?.scrollHeight} > clientHeight ${longRenderer.reply?.clientHeight}）`);
    ok(Number(status.height) <= 60 && Number(status.width) <= 340,
      `状态胶囊单行（${status.width}×${status.height}）`);
    // 位置：头顶上方、卡片底边 = 头顶 - 10、不挡脸；卡片不越出工作区。
    const statusPlacement = byName('bubble-fit-status').placement || {};
    ok(statusPlacement.anchor === 'bottom' && statusPlacement.above === true,
      `状态气泡在她头顶上方（anchor=${statusPlacement.anchor}）`);
    const headTop = Number(statusPlacement.character?.y);
    ok(Number(statusPlacement.cardY) + Number(status.height) === headTop - 10,
      `卡片底边 = 头顶 - 10（${statusPlacement.cardY}+${status.height} vs ${headTop}-10）`);
    for (const step of steps) {
      const placement = step.placement || {};
      const card = cardOf(step);
      const area = placement.area || {};
      ok(Number(placement.cardX) >= Number(area.x) && Number(placement.cardY) >= Number(area.y)
        && Number(placement.cardX) + Number(card.width) <= Number(area.x) + Number(area.width)
        && Number(placement.cardY) + Number(card.height) <= Number(area.y) + Number(area.height),
        `${step.name} 卡片夹在工作区内（${placement.cardX},${placement.cardY} ${card.width}×${card.height}）`);
    }
    // 防抖：+3px 不动窗、+9px 才 resize（真实走 handleBubbleSizeReport）。
    ok(fit?.debounce?.noResize === true && fit?.debounce?.didResize === true,
      `≤4px 不 resize / >4px 才 resize（小 ${JSON.stringify(fit?.debounce?.afterSmall)} → 大 ${JSON.stringify(fit?.debounce?.afterBig)}）`);
    // 上方放不下 → 翻侧边：卡片在她旁边（不挡脸），尾巴在贴着她的那条边。
    const sideRight = byName('bubble-fit-side-right').placement || {};
    ok(sideRight.anchor === 'left' && sideRight.side === 'right'
      && Number(sideRight.cardX) >= Number(sideRight.character?.x) + Number(sideRight.character?.width),
      `上方放不下 → 卡片翻到她右侧（anchor=${sideRight.anchor} cardX=${sideRight.cardX}）`);
    const sideLeft = byName('bubble-fit-side-left').placement || {};
    const sideLeftCard = cardOf(byName('bubble-fit-side-left'));
    ok(sideLeft.anchor === 'right' && sideLeft.side === 'left'
      && Number(sideLeft.cardX) + Number(sideLeftCard.width) <= Number(sideLeft.character?.x),
      `右侧放不下 → 卡片翻到她左侧（anchor=${sideLeft.anchor} cardX=${sideLeft.cardX}）`);
    // 「她 + 气泡」合成图（按真实窗口坐标，DPI 已验证 scale）。
    for (const [key, rel] of Object.entries(fit?.relative || {})) {
      ok(Boolean(rel?.file) && fs.existsSync(rel.file) && Number(rel.bytes) > 20000,
        `「她 + 气泡」合成图（${key}：${rel?.width}×${rel?.height}，${rel?.bytes} B）`);
      ok(Number(rel?.scale) >= 1, `合成图按真实窗口坐标/DPI 放大（${key} scale=${rel?.scale}）`);
    }
  }

  // ── P68-B2：气泡跟随她移动（--bubble-follow）────────────────────────────
  let bubbleFollowReport = null;
  if (BUBBLE_FOLLOW) {
    const follow = smokeReport?.bubbleFollow || null;
    bubbleFollowReport = follow;
    ok(follow?.ok === true, `气泡跟随自检 ok（${follow?.error || ''}）`);
    const steps = Array.isArray(follow?.steps) ? follow.steps : [];
    ok(steps.length === 6, `脚本移动 6 次都有记录（实际 ${steps.length}）`);
    for (const step of steps) {
      ok(Number(step.tailOffset) === Math.round(Number(step.rendererTail)),
        `第 ${step.index} 次移动：尾巴偏移经 IPC 到 renderer（${step.tailOffset}/${step.rendererTail}）`);
    }
    const [b1, b2, edge, tailA, tailB, last] = steps;
    ok(Boolean(b1) && Math.abs(Number(b1.deltaBubbleX) - 60) <= 2
      && Boolean(b2) && Math.abs(Number(b2.deltaBubbleX) - 60) <= 2,
      `她走 60px 气泡跟 60px（±2px：${b1?.deltaBubbleX}/${b2?.deltaBubbleX}）`);
    ok(Boolean(edge) && Number(edge.characterX) < Number(edge.area?.x) && Number(edge.cardX) >= Number(edge.area?.x),
      `她跑出左沿：卡片夹在工作区内（charX=${edge?.characterX} cardX=${edge?.cardX}）`);
    ok(Boolean(edge) && Number(edge.tailOffset) === 28,
      `贴左沿尾巴夹到下限 28（${edge?.tailOffset}）`);
    ok(Boolean(tailA) && Boolean(tailB) && Number(tailA.tailOffset) === 50 && Number(tailB.tailOffset) === 110,
      `头中心移动 → tailOffset 重算（${tailA?.tailOffset}→${tailB?.tailOffset}）`);
    ok(Boolean(last) && Math.abs(Number(last.deltaBubbleX) - Number(last.deltaCharacterX)) <= 2,
      `回到工作区：气泡位移 = 她的位移（${last?.deltaBubbleX}/${last?.deltaCharacterX}）`);
    ok(follow?.jitter?.skipped1px === true && follow?.jitter?.applied2px === true,
      `<2px 不重设窗口（+1px 跳过、累计 2px 才落窗：${follow?.jitter?.plus1Applies}/${follow?.jitter?.plus2Applies}）`);
    ok(Number(follow?.throttle?.applies) === 1
      && Math.abs(Number(follow?.throttle?.bubbleX) - Number(follow?.throttle?.prevBubbleX) - 300) <= 2,
      `33ms 内连发 3 次只落 1 次窗、取最后一次（applies=${follow?.throttle?.applies} dx=${Number(follow?.throttle?.bubbleX) - Number(follow?.throttle?.prevBubbleX)}）`);
    // 点她推进：reply 开着 → 换下一句；连点 → 1.2s 冷却静默；隔 1.3s → 再换一句。
    const click = follow?.click || {};
    ok(click.firstChanged === true && click.advanceOneOk === true,
      `点她说下一句（「${click.before}」→「${click.first}」）`);
    ok(click.cooldownBlocked === true && click.cooldownTextSame === true,
      `连点 1.2s 内静默（reason=${click.cooldownBlocked ? 'cooldown' : '—'}，正文不变）`);
    ok(click.secondChanged === true && click.advanceTwoOk === true,
      `冷却后再点 → 又换一句（「${click.first}」→「${click.second}」）`);
    ok(click.view === 'reply', '推进不切视图、不闪（view 仍是 reply）');
    const followShots = Array.isArray(follow?.shots) ? follow.shots : [];
    ok(followShots.length === 3, `3 张跟随截图（实际 ${followShots.length}）`);
    for (const shot of followShots) {
      const sides = ['top', 'right', 'bottom', 'left'];
      const edgeMax = Math.max(...sides.map((side) => Number(shot.edges?.[side]?.alphaMax) || 0));
      ok(Boolean(shot.edges) && edgeMax === 0, `${shot.name} 四边 alpha=0`, JSON.stringify(shot.edges || {}));
    }
  }

  if (failures === 0) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    if (SOAK_MS > 0) {
      if (soakReport?.file) fs.copyFileSync(soakReport.file, path.join(OUT_DIR, `${TAG}-soak.png`));
      // P70-S7 phase 2：把完整 PET_SOAK_JSON 落盘，供内存/CPU/隐藏态/窗口数复核（不只留摘要）。
      if (soakReport) {
        fs.writeFileSync(path.join(OUT_DIR, `${TAG}-soak.json`), `${JSON.stringify(soakReport, null, 2)}\n`, 'utf8');
      }
      console.log(`📸 证据：${path.join(OUT_DIR, `${TAG}-soak.png`)}（${SOAK_MINUTES} 分钟 soak）`);
    } else {
      for (const scene of scenes) {
        fs.copyFileSync(scene.file, path.join(OUT_DIR, `${TAG}-${scene.name}.png`));
        if (scene.live2dFile && fs.existsSync(scene.live2dFile)) {
          fs.copyFileSync(scene.live2dFile, path.join(OUT_DIR, `${TAG}-${scene.name}-canvas.png`));
        }
      }
      const idle = scenes.find((item) => item.name === 'idle');
      if (idle && TAG === 'face') fs.copyFileSync(idle.file, path.join(OUT_DIR, 'pet-window.png'));
      if (guardFile && fs.existsSync(guardFile)) fs.copyFileSync(guardFile, path.join(OUT_DIR, `${TAG}-resize-guard.png`));
      // P67-S1 R4：地面场景单独一份 ground-*.png + 几何 JSON（脚底误差/DPI/自动隐藏/窗口上沿）。
      const groundEvidence = scenes.filter((item) => GROUND_SCENES.has(item.name));
      for (const scene of groundEvidence) {
        if (scene.file && fs.existsSync(scene.file)) {
          fs.copyFileSync(scene.file, path.join(OUT_DIR, `ground-${scene.name}.png`));
        }
      }
      if (smokeReport?.groundTest || groundEvidence.length) {
        fs.writeFileSync(path.join(OUT_DIR, 'ground-smoke-meta.json'), `${JSON.stringify({
          groundTest: smokeReport?.groundTest || null,
          groundScenes: groundEvidence.map((item) => ({
            name: item.name, file: item.file, width: item.width, height: item.height, bytes: item.bytes,
            ground: item.ground,
          })),
        }, null, 2)}\n`);
      }
      // P67-S2：手势场景单独一份 touch-*.png + 手势 JSON（合成鼠标，不碰真实桌面）。
      const touchEvidence = scenes.filter((item) => TOUCH_SCENES.has(item.name));
      for (const scene of touchEvidence) {
        if (scene.file && fs.existsSync(scene.file)) {
          fs.copyFileSync(scene.file, path.join(OUT_DIR, `touch-${scene.name}.png`));
        }
      }
      const touchMenuScene = touchEvidence.find((item) => item.name === 'menu');
      if (touchMenuScene?.touch?.menuShot?.file && fs.existsSync(touchMenuScene.touch.menuShot.file)) {
        fs.copyFileSync(touchMenuScene.touch.menuShot.file, path.join(OUT_DIR, 'touch-menu.png'));
      }
      if (touchEvidence.length) {
        fs.writeFileSync(path.join(OUT_DIR, 'touch-smoke-meta.json'), `${JSON.stringify({
          scenes: touchEvidence.map((item) => ({
            name: item.name, file: item.file, width: item.width, height: item.height, bytes: item.bytes,
            touch: item.touch,
          })),
        }, null, 2)}\n`);
      }
      // P68-S2：鲸鱼证据（形态 / 鲸鱼+菜单 / 隐藏态重启）。
      const whaleScene = scenes.find((item) => item.name === 'whale');
      if (whaleScene?.menu?.shot?.file && fs.existsSync(whaleScene.menu.shot.file)) {
        fs.copyFileSync(whaleScene.menu.shot.file, path.join(OUT_DIR, `${TAG}-whale-menu.png`));
      }
      if (restartShotFile && fs.existsSync(restartShotFile)) {
        fs.copyFileSync(restartShotFile, path.join(OUT_DIR, `${TAG}-whale-restart.png`));
      }
      // P70-S6：左键点击反应截图（压扁回弹）。
      if (whaleScene?.whale?.poke?.shot?.file && fs.existsSync(whaleScene.whale.poke.shot.file)) {
        fs.copyFileSync(whaleScene.whale.poke.shot.file, path.join(OUT_DIR, `${TAG}-whale-poke.png`));
      }
      if (whaleScene) {
        fs.writeFileSync(path.join(OUT_DIR, `${TAG}-whale-meta.json`), `${JSON.stringify({
          whale: whaleScene.whale,
          poke: whaleScene.whale?.poke,
          style: WHALE_VECTOR ? 'vector' : 'image',
          menu: whaleScene.menu,
          menuToggle: whaleScene.menuToggle,
          fullscreen: whaleScene.fullscreen,
          lock: whaleScene.lock,
          focus: whaleScene.focus,
          human: whaleScene.human,
          restart: restartReport ? {
            form: restartReport.form,
            backend: restartReport.backend,
            startup: restartReport.lastStartupWhale,
            whaleState: restartReport.whaleState,
            whaleHit: restartReport.whaleHit,
          } : null,
        }, null, 2)}\n`);
      }
      // P66-S4：眼睛证据（假样本 before/after；不是真实屏幕）。
      const eyesShot = shotReports.find((item) => item && item.requestId === 's-test-1');
      if (eyesShot && eyesShot.png) {
        fs.writeFileSync(path.join(OUT_DIR, 'eyes-masked.png'), Buffer.from(String(eyesShot.png), 'base64'));
        if (fs.existsSync(EYES_SAMPLE)) fs.copyFileSync(EYES_SAMPLE, path.join(OUT_DIR, 'eyes-sample.png'));
        fs.writeFileSync(path.join(OUT_DIR, 'eyes-shot-meta.json'), `${JSON.stringify({
          request: eyesShot.requestId,
          masked: eyesShot.masked,
          maskedCount: eyesShot.maskedCount,
          categories: eyesShot.categories,
          width: eyesShot.width,
          height: eyesShot.height,
        }, null, 2)}\n`);
      }
      // P66-S5：菜单/设置/输入/回复/专注/隐藏 6 张证据。
      for (const shot of menuPack?.shots || []) {
        if (shot.file && fs.existsSync(shot.file)) {
          fs.copyFileSync(shot.file, path.join(OUT_DIR, `${shot.name}.png`));
        }
      }
      if (menuPack?.wrench?.file && fs.existsSync(menuPack.wrench.file)) {
        fs.copyFileSync(menuPack.wrench.file, path.join(OUT_DIR, 'menu-wrench.png'));
      }
      // P68-S1：状态气泡（白底胶囊）截图证据，来自 --mind 的 statusBubble.file。
      if (mindReport?.statusBubble?.file && fs.existsSync(mindReport.statusBubble.file)) {
        fs.copyFileSync(mindReport.statusBubble.file, path.join(OUT_DIR, 'bubble-status.png'));
      }
      // P68-B1：气泡三态 + 「她 + 气泡」相对位置图（b1-*.png）+ 尺寸数字。
      if (bubbleFitReport) {
        for (const step of bubbleFitReport.steps || []) {
          if (!step.file || !fs.existsSync(step.file)) continue;
          const suffix = String(step.name || '').replace(/^bubble-fit-/, '');
          fs.copyFileSync(step.file, path.join(OUT_DIR, `b1-${suffix}.png`));
        }
        for (const [key, rel] of Object.entries(bubbleFitReport.relative || {})) {
          if (!rel?.file || !fs.existsSync(rel.file)) continue;
          fs.copyFileSync(rel.file, path.join(OUT_DIR, `b1-relative-${key}.png`));
        }
        fs.writeFileSync(path.join(OUT_DIR, 'b1-meta.json'), `${JSON.stringify({
          sizes: bubbleFitReport.sizes,
          debounce: bubbleFitReport.debounce,
          relative: bubbleFitReport.relative,
          steps: (bubbleFitReport.steps || []).map((item) => ({
            name: item.name,
            width: item.width,
            height: item.height,
            bytes: item.bytes,
            bounds: item.bounds,
            cardRect: item.cardRect,
            renderer: item.renderer,
            placement: item.placement,
            hit: item.hit,
          })),
        }, null, 2)}\n`);
      }
      // P68-B2：气泡跟随她的 3 张截图（b2-follow-*.png）；数字打在下面一行。
      if (bubbleFollowReport) {
        for (const shot of bubbleFollowReport.shots || []) {
          if (!shot.file || !fs.existsSync(shot.file)) continue;
          const suffix = String(shot.name || '').replace(/^bubble-follow-/, '');
          fs.copyFileSync(shot.file, path.join(OUT_DIR, `b2-follow-${suffix}.png`));
        }
        console.log(`🧭 跟随数字：${JSON.stringify({
          steps: (bubbleFollowReport.steps || []).map((item) => ({
            i: item.index, charX: item.characterX, bubbleX: item.bubbleX, dx: item.deltaBubbleX, tail: item.tailOffset,
          })),
          jitter: bubbleFollowReport.jitter,
          throttle: bubbleFollowReport.throttle,
          click: bubbleFollowReport.click,
        })}`);
      }
      if (menuPack) {
        fs.writeFileSync(path.join(OUT_DIR, 'menu-smoke-meta.json'), `${JSON.stringify({
          shots: (menuPack.shots || []).map((item) => ({ name: item.name, width: item.width, height: item.height, bytes: item.bytes })),
          icons: menuPack.icons,
          chat: menuPack.chat,
          focus: menuPack.focus,
          menuFocusable: menuPack.menuFocusable,
          mousePermission: menuPack.mousePermission,
          menuReports: menuReports.slice(-1),
        }, null, 2)}\n`);
      }
      console.log(`📸 证据：${path.join(OUT_DIR, `${TAG}-*.png`)}（${scenes.length} 张）`);
      // P67-S5：场景元数据（后端/皮肤/动作/表情/参数偏离）；排障与阶段核实用，不含用户数据。
      const metaFile = path.join(OUT_DIR, `${TAG}-meta.json`);
      fs.writeFileSync(metaFile, `${JSON.stringify({
        tag: TAG,
        backend: smokeReport?.backend || '',
        dependencies: smokeReport?.dependencies || null,
        hitTest: smokeReport?.hitTest || null,
        framePack: smokeReport?.framePack || null,
        skinTest: smokeReport?.skinTest || null,
        hybridTest: smokeReport?.hybridTest || null,
        scenes: scenes.map((item) => ({
          name: item.name,
          width: item.width,
          height: item.height,
          bytes: item.bytes,
          transparentRatio: item.transparentRatio,
          skin: item.skin || null,
          touch: item.touch ? { region: item.touch.region, gesture: item.touch.gesture } : null,
        })),
      }, null, 2)}\n`);
      console.log(`📝 元数据：${metaFile}`);
    }
    console.log(`\n✅ pet-app smoke 通过（Electron=${electron}）`);
  } else {
    console.error(`\n❌ pet-app smoke 失败 ${failures} 项`);
    const tail = combined.split(/\r?\n/).filter(Boolean).slice(-12).join('\n');
    if (tail) console.error(`--- 输出尾部 ---\n${tail}`);
  }
} finally {
  try { child?.kill(); } catch {}
  try { server?.close(); } catch {}
  if (KEEP_TEMP) console.log(`🧪 保留临时目录：${tmpDir}`);
  else try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
process.exit(failures === 0 ? 0 : 1);
