#!/usr/bin/env node
/**
 * P71-S3 flash：隔离 Electron 冒烟（真 Electron + 假宿主 + 临时数据目录；不碰用户 data/）。
 *
 * 为什么单独一个：现有 test/smoke.mjs 只认 aboutme / genzai-v4 / ds-whale-girl，本文件
 * 只把 flash 皮肤+帧包拷进**临时**数据目录（连 aboutme 旧包做回退），不修改共享运行时。
 *
 * 用法（项目根）：
 *   node plugins/dsh-genzai-sim-agi/pet-app/tools/flash-smoke.mjs
 *   node plugins/dsh-genzai-sim-agi/pet-app/tools/flash-smoke.mjs --scenario=missing-pack
 *   node plugins/dsh-genzai-sim-agi/pet-app/tools/flash-smoke.mjs --scenes=idle,wave,eat-rice
 *
 * 输出：_work/P71/s3/review/flash-smoke-<scenario>.json + 截图（_work/P71/s3/review/flash-scenes-…/）
 * 退出码：0 全过（或找不到 Electron 跳过）；1 有断言失败；2 运行期素材缺失。
 * 注意：临时目录不能放 %TEMP%（DSH 子进程里 Electron 写 TEMP 会被拒，见 test/smoke.mjs 注释），
 *       所以放项目外证据目录 _work/P71/s3/tmp/ 下，删除前断言前缀。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '..');
const ROOT = path.resolve(APP_DIR, '..', '..', '..');
const WORKSPACE = path.resolve(ROOT, '..');
const DATA_DIR = path.join(ROOT, 'data', 'pet');
const PACK_SRC = path.join(DATA_DIR, 'packs', 'flash');
const SKIN_SRC = path.join(DATA_DIR, 'skins', 'flash');
const ABOUTME_PACK_SRC = path.join(DATA_DIR, 'packs', 'aboutme');
const EVIDENCE = process.env.FLASH_EVIDENCE
  ? path.resolve(process.env.FLASH_EVIDENCE)
  : path.join(WORKSPACE, '_work', 'P71', 's3');
const SCENES = (process.argv.find((a) => a.startsWith('--scenes='))?.split('=')[1]
  || 'idle,wave,walk,run,fly,fly-hover,eat-rice,sleep,pat,basin-lift').split(',').map((s) => s.trim()).filter(Boolean);
const SCENARIO = process.argv.find((a) => a.startsWith('--scenario='))?.split('=')[1] || 'normal';
const EXPECT = { idle: 'flash', click: 'flash', pat: 'flash', wave: 'flash', walk: 'flash', run: 'flash', fly: 'flash',
  'fly-hover': 'flash', 'eat-rice': 'flash', sleep: 'flash', 'basin-lift': 'flash' };
const TOKEN = 'a'.repeat(48);
let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

function findElectron() {
  const cands = [
    process.env.GENZAI_ELECTRON_PATH,
    path.join(ROOT, 'data', 'runtime', 'electron-v45.0.0', 'electron.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'electron', 'electron.exe'),
  ].filter(Boolean);
  return cands.find((f) => { try { return fs.existsSync(f); } catch { return false; } }) || '';
}

function fakeHost(state) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = String(req.url || '');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const json = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (url.endsWith('/pet-api/status')) {
        json({ ok: true, pet: { installed: true, running: true, dir: APP_DIR, model: { id: 'placeholder' } },
          role: { id: 'test', name: 'flash' }, focus: { enabled: false },
          settings: { version: 2, skin: { id: 'flash', backend: 'frame', transitionMs: 120 } }, serverTime: Date.now() });
        return;
      }
      if (url.includes('/pet-api/state')) {
        json({ ok: true, phase: 'idle', mood: 'idle', source: 'test', revision: 1, running: true,
          character: 'flash', serverTime: Date.now() });
        return;
      }
      if (url.includes('/pet-api/settings')) {
        json({ ok: true, settings: { version: 2, skin: { id: 'flash', backend: 'frame', transitionMs: 120 } } });
        return;
      }
      if (url.includes('/pet-api/focus')) { json({ ok: true, focus: { enabled: false, source: 'test' } }); return; }
      if (url.includes('/pet-api/directive/ack')) { state.acks.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); json({ ok: true }); return; }
      json({ ok: true });
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function runElectron(electron, args, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(electron, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.once('exit', (code) => { clearTimeout(timer); resolve({ code, stdout: out, combined: `${out}\n${err}` }); });
  });
}

const electron = findElectron();
if (!electron) {
  console.log('⏭️  没找到 Electron 运行时，跳过 flash smoke');
  process.exit(0);
}
for (const [label, file] of [['pack manifest', path.join(PACK_SRC, 'manifest.json')],
  ['skin.json', path.join(SKIN_SRC, 'skin.json')], ['aboutme fallback pack', path.join(ABOUTME_PACK_SRC, 'manifest.json')]]) {
  if (!fs.existsSync(file)) {
    console.error(`❌ 需要 ${file}（${label}）——先烘焙帧包并生成皮肤`);
    process.exit(2);
  }
}
fs.mkdirSync(path.join(EVIDENCE, 'tmp'), { recursive: true });
fs.mkdirSync(path.join(EVIDENCE, 'review'), { recursive: true });

const testRoot = fs.mkdtempSync(path.join(EVIDENCE, 'tmp', 'flash-smoke-'));
if (!testRoot.startsWith(path.join(EVIDENCE, 'tmp') + path.sep)) throw new Error(`临时目录越界：${testRoot}`);
const dataDir = path.join(testRoot, 'data');
const shotDir = path.join(EVIDENCE, 'review', `flash-smoke-${SCENARIO}`);
fs.mkdirSync(shotDir, { recursive: true });
fs.mkdirSync(path.join(dataDir, 'packs'), { recursive: true });
fs.mkdirSync(path.join(dataDir, 'skins'), { recursive: true });
fs.cpSync(PACK_SRC, path.join(dataDir, 'packs', 'flash'), { recursive: true });
fs.cpSync(SKIN_SRC, path.join(dataDir, 'skins', 'flash'), { recursive: true });
fs.cpSync(ABOUTME_PACK_SRC, path.join(dataDir, 'packs', 'aboutme'), { recursive: true });
if (SCENARIO === 'missing-pack') fs.rmSync(path.join(dataDir, 'packs', 'flash'), { recursive: true, force: true });
if (SCENARIO === 'bad-skin') fs.writeFileSync(path.join(dataDir, 'skins', 'flash', 'skin.json'), '{"schema":1,"id":"flash","name":"broken"}');
if (SCENARIO === 'bad-pack') fs.writeFileSync(path.join(dataDir, 'packs', 'flash', 'walk.webm'), Buffer.alloc(4096, 0x41));
fs.writeFileSync(path.join(dataDir, 'settings.json'), `${JSON.stringify({
  version: 2, skin: { id: 'flash', backend: 'frame', transitionMs: 120 },
}, null, 2)}\n`);

const state = { acks: [] };
const port = await fakeHost(state);
fs.writeFileSync(path.join(dataDir, 'host.json'), `${JSON.stringify({
  version: 1, baseUrl: `http://127.0.0.1:${port}`, token: TOKEN,
  api: '/dsh-genzai-sim-agi/pet-api', pluginVersion: 'test',
}, null, 2)}\n`);

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const shotPath = path.join(testRoot, 'pet-window.png');
// 稳定假前台：否则 groundTest 的 windowtop 爬升会被真实前台变化以 foreground-changed 打断（与包质量无关的竞态）。
const fgFixture = path.join(testRoot, 'foreground-fixture.json');
fs.writeFileSync(fgFixture, `${JSON.stringify({
  ok: true, hwnd: 777, title: '假窗口标题（flash smoke）', process: 'fakeapp', pid: 1234,
  rect: { x: 0, y: 0, w: 1280, h: 720 }, monitor: { x: 0, y: 0, w: 1280, h: 720 },
  fullscreen: false, at: new Date().toISOString(),
}, null, 2)}\n`);
const args = [
  APP_DIR, `--data-dir=${dataDir}`, `--host-file=${path.join(dataDir, 'host.json')}`,
  `--screenshot=${shotPath}`, '--no-sandbox',
  `--user-data-dir=${path.join(dataDir, 'profile')}`, `--disk-cache-dir=${path.join(dataDir, 'profile', 'cache')}`,
  '--dev', `--screenshot-dir=${shotDir}`, `--scenes=${SCENES.join(',')}`,
  `--foreground-fixture=${fgFixture}`, '--desktop-interval=1000',
];
const t0 = Date.now();
const result = await runElectron(electron, args, env, 300000);
const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
fs.writeFileSync(path.join(EVIDENCE, 'review', `flash-smoke-${SCENARIO}.log`), result.combined);
const line = result.stdout.split(/\r?\n/).reverse().find((l) => l.includes('PET_SMOKE_JSON'));
const report = line ? JSON.parse(line.slice(line.indexOf('{'))) : null;
ok(result.code === 0, `Electron 正常退出（code=${result.code}, ${elapsed}s）`, result.combined.slice(-600));
ok(Boolean(report), 'app 输出 PET_SMOKE_JSON');
if (report) {
  const scenes = Array.isArray(report.scenes) ? report.scenes : [];
  ok(report.ok === true, `截图报告 ok（error=${report.error || ''}）`);
  ok(scenes.map((s) => s.name).join(',') === SCENES.join(','), `场景顺序/名称正确（${scenes.map((s) => s.name).join(',')}）`);
  ok(scenes.length === SCENES.length, `${SCENES.length} 个动作场景都截了（实际 ${scenes.length}）`);
  ok(scenes.every((s) => fs.existsSync(s.file)), '每张场景截图文件存在');
  ok(scenes.every((s) => Number(s.bytes) > 20000), `每张场景截图 >20KB（最小 ${Math.min(...scenes.map((s) => Number(s.bytes) || 0))} B）`);
  ok(report.rendererReady === true, 'renderer ready');
  ok(report.backend === 'frame', `逐帧后端生效（backend=${report.backend}）`);
  ok(report.skinResolution?.requestedSkinId === 'flash', `请求皮肤 flash（${report.skinResolution?.requestedSkinId}）`);
  if (SCENARIO === 'normal') {
    ok(report.skinResolution?.activeSkinId === 'flash' && report.skinResolution?.fallback === false,
      `实际皮肤 flash、无回退（active=${report.skinResolution?.activeSkinId}, fallback=${report.skinResolution?.fallback}, reason=${report.skinResolution?.reason}）`);
    ok(report.framePack?.ok === true && report.framePack?.id === 'flash', `帧包 flash 已加载（${(report.framePack?.actions || []).join(',')}）`);
    ok((report.framePack?.actions || []).includes('idle') && (report.framePack?.actions || []).includes('eat-rice'),
      '帧包有 idle / eat-rice');
  } else if (SCENARIO === 'bad-pack') {
    // 运行期解码失败：帧层自身回安全待机/熔断；不强制跨皮肤，只要求不白屏、仍是逐帧后端。
    ok(report.backend === 'frame' && report.rendererReady === true, '坏 clip 下仍逐帧后端出帧（不白屏）');
    ok(report.skinResolution?.requestedSkinId === 'flash', '请求皮肤仍是 flash（运行期回退不改写设置）');
  } else {
    ok(report.skinResolution?.fallback === true && report.skinResolution?.activeSkinId === 'aboutme',
      `坏/缺 flash → 回退 aboutme（active=${report.skinResolution?.activeSkinId}, reason=${report.skinResolution?.reason}, packFallback=${report.skinResolution?.packFallback}）`);
    ok(report.backend === 'frame', '回退后仍逐帧后端（不白屏）');
  }
  ok(report.frame?.mask === true || report.hitTest?.maskReady === true, `idle 首帧 alpha 命中掩膜就绪（frame.mask=${report.frame?.mask}, hitTest.maskReady=${report.hitTest?.maskReady}）`);
  ok(report.hitTest?.center === true, '角色中心可点');
  ok(report.hitTest?.corner === false, '窗口角落穿透');
  ok(Number(report.coreRequests) === 0, `未请求 pet-core（${report.coreRequests}）`);
  ok(Number(report.packRequests) >= 1, `帧包协议已服务（packRequests=${report.packRequests}）`);
  ok(report.dependencies?.pixi === false && report.dependencies?.cubism === false, '默认不加载 pixi / Cubism Core');
  const gt = report.groundTest;
  if (gt) {
    ok(gt.ok === true, `地面/移动自检 ok（motion=${gt.motion?.ok}）`);
    ok(Number(gt.motion?.feetError) <= 2, `走到点脚底 ±2px（${gt.motion?.feetError}px）`);
  } else {
    console.log('⚠️  报告里没有 groundTest（视为未验）');
  }
  if (SCENARIO === 'normal') {
    ok(report.oneShotRecovery?.ok === true, `one-shot 播完自动回 idle（${report.oneShotRecovery?.action}）`);
    // 地面场景（离屏虚拟屏）截图不在这批 --scenes 里；脚底误差若在 scene 报告里也查
    const sceneFeet = scenes.filter((s) => s.ground && Number.isFinite(Number(s.ground.feetError)));
    if (sceneFeet.length) ok(sceneFeet.every((s) => Number(s.ground.feetError) <= 2), '场景脚底 ±2px');
  }
  const uniq = new Set(scenes.map((s) => crypto.createHash('sha256').update(fs.readFileSync(s.file)).digest('hex')));
  ok(uniq.size >= Math.max(1, Math.min(SCENES.length, 3)), `场景画面有区分（${uniq.size}/${scenes.length} 张不同）`);
  // 保存裁剪后的报告（不含 host token；本文件只读临时数据）
  const slim = {
    at: new Date().toISOString(), scenario: SCENARIO, scenes: SCENES, elapsedSec: Number(elapsed),
    backend: report.backend, framePack: report.framePack, skinResolution: report.skinResolution,
    hitTest: report.hitTest, groundTest: report.groundTest, oneShotRecovery: report.oneShotRecovery,
    sceneSummary: scenes.map((s) => ({ name: s.name, file: s.file, bytes: s.bytes, transparentRatio: s.transparentRatio })),
    ok: failures === 0,
  };
  fs.writeFileSync(path.join(EVIDENCE, 'review', `flash-smoke-${SCENARIO}.json`), `${JSON.stringify(slim, null, 2)}\n`);
  console.log('证据：', path.join(EVIDENCE, 'review', `flash-smoke-${SCENARIO}.json`), '截图：', shotDir);
} else {
  console.error('stdout tail:\n' + result.combined.slice(-1500));
}
// 清理临时数据目录（断言在证据目录 tmp 下；保留截图）
if (testRoot.startsWith(path.join(EVIDENCE, 'tmp') + path.sep)) {
  fs.rmSync(testRoot, { recursive: true, force: true });
}
console.log(failures === 0 ? 'FLASH SMOKE PASS' : `FLASH SMOKE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
