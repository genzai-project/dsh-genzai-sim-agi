#!/usr/bin/env node
// @domain work
// @fast
/**
 * P80-S3 画画视频引擎离线契约测试（零真实 ComfyUI/Tela/GPU/网络）：
 *  - paint-service kind=video 支持 engine: auto|comfyui|tela；非法引擎/非视频任务明确拒绝；
 *  - auto 规则：ComfyUI 可达且不忙 → ComfyUI；ComfyUI 不可达或显存忙 → Tela 就绪就用 Tela；Tela 未就绪 → 保持旧 ComfyUI 路径；
 *  - 两个引擎都不可用 → PAINT_VIDEO_ENGINE_UNAVAILABLE 人话（不再只报 ComfyUI）；
 *  - Tela 分支：同一个单队列 + 同一把 GPU 租约（acquire/release），不 ensureService（不顺手拉起 ComfyUI）；
 *  - 队列：第二笔等第一笔；排队可取消；运行中 Tela 任务可 cancel（abort 自有进程）→ PAINT_CANCELLED；
 *  - 短任务不回归：auto 在 ComfyUI 健康时仍走旧「首帧→createVideo→轮询→下载」路径；
 *  - paint_video 的 engine 参数真的能透传到服务（mcp schema + paint-api body 静态契约）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function eq(a, b, label) { ok(a === b, label, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-p80-engine-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
const tempDirs = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'ascii'), Buffer.from('tela-test', 'ascii'), Buffer.alloc(256, 7)]);

function fakeGateway({ comfyOk = true, healthOk = true } = {}) {
  const calls = { health: 0, workflows: 0, generate: 0, createVideo: 0, getVideo: 0, downloadVideo: 0, download: 0 };
  const state = { lastCreateVideo: null, comfyOk, healthOk, polls: 0 };
  return {
    calls, state,
    gateway: {
      async health() {
        calls.health += 1;
        if (!state.healthOk) return { ok: false, code: 'PAINT_GATEWAY_DOWN', error: 'down', comfy: { ok: false } };
        return { ok: true, url: 'http://127.0.0.1:8190', comfy: { ok: state.comfyOk }, version: 'gw-test' };
      },
      async workflows() {
        calls.workflows += 1;
        return [
          { id: 'image-qwen21', name: 'Qwen21', type: 'image', available: true, variants: ['t2i'], hidden: false, problems: [] },
          { id: 'video-wan22-t2v', name: 'Wan22', type: 'video', available: true, variants: [], hidden: false, problems: [] },
        ];
      },
      async generate() { calls.generate += 1; return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 11 }; },
      async edit() { throw new Error('not used'); },
      async upscale() { throw new Error('not used'); },
      async download() { calls.download += 1; return { buffer: PNG, mime: 'image/png' }; },
      async createVideo(_url, opts) { calls.createVideo += 1; state.lastCreateVideo = opts; state.polls = 0; return { id: 'v-tela-test', status: 'queued', progress: 0, url: '', error: '' }; },
      async getVideo() { calls.getVideo += 1; state.polls += 1; return state.polls < 2 ? { id: 'v-tela-test', status: 'running', progress: 50, url: '', error: '' } : { id: 'v-tela-test', status: 'completed', progress: 100, url: '', raw: { seed: 5 }, error: '' }; },
      async downloadVideo() { calls.downloadVideo += 1; return { buffer: MP4, mime: 'video/mp4' }; },
    },
  };
}

function fakeLease() {
  const state = { acquire: 0, release: 0, active: 0, maxActive: 0, holder: null };
  return {
    state,
    lease: {
      async acquire() { state.acquire += 1; state.active += 1; state.maxActive = Math.max(state.maxActive, state.active); state.holder = { kind: 'paint', expiresInMs: 60000 }; return { ok: true, lease: { id: `lease-${state.acquire}` } }; },
      async release() { state.release += 1; state.active = Math.max(0, state.active - 1); state.holder = null; return { ok: true }; },
      async status() { return { ok: true, holder: state.holder }; },
      record() {},
    },
  };
}

function fakeTela({ ready = true, root, delay = 0 } = {}) {
  if (root && !tempDirs.includes(root)) tempDirs.push(root);
  const calls = { health: 0, generate: 0, cancel: 0 };
  const state = { pending: [], lastOptions: null, aborted: false, gate: false };
  const out = path.join(root, 'tela-out.mp4');
  fs.writeFileSync(out, MP4);
  return {
    calls, state,
    async health() { calls.health += 1; return ready ? { state: 'ready', reasons: [] } : { state: 'unconfigured', reasons: [{ code: 'TELA_NOT_CONFIGURED', hint: '缺权重' }] }; },
    generate(options) {
      calls.generate += 1;
      state.lastOptions = options;
      if (delay > 0) return sleep(delay).then(() => buildResult());
      if (state.gate) {
        return new Promise((resolve, reject) => {
          const onAbort = () => { state.aborted = true; reject(Object.assign(new Error('Tela 取消'), { code: 'TELA_CANCELLED', __capability: true })); };
          if (options.signal.aborted) { onAbort(); return; }
          options.signal.addEventListener('abort', onAbort, { once: true });
          state.pending.push(() => { options.signal.removeEventListener('abort', onAbort); resolve(buildResult()); });
        });
      }
      return Promise.resolve(buildResult());
    },
    flush() { const pending = state.pending.splice(0); for (const resolve of pending) resolve(); },
    buildResult,
  };
  function buildResult() {
    return {
      mediaRef: { mediaId: 'med_tela_engine_01', kind: 'video', mime: 'video/mp4', bytes: MP4.length, path: out, width: 640, height: 384, durationMs: 1625, provenance: { adapter: 'local.tela.h3', model: 'tela-h3-fl2va' } },
      path: out, model: 'tela-h3-fl2va', seed: 9, width: 640, height: 384, durationMs: 1625, audio: true, frames: 39, requestedSeconds: 0, ms: delay || 5,
    };
  }
}

function mkEnv(tag, { tela = null, comfyOk = true, healthOk = true, engine = 'auto', configPatch = {}, lease = null } = {}) {
  const root = tempDir(tag); tempDirs.push(root);
  const outputDir = path.join(root, 'out');
  const inboxDir = path.join(root, 'inbox');
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(inboxDir, { recursive: true });
  const config = { enabled: true, outputDir, inboxDir, autoStart: false, autoRetry: false, maxQueue: 4, videoMaxSeconds: 5, videoEnabled: true, videoTimeoutMs: 60000, timeoutMs: 60000, queueWaitMs: 5000, videoEngine: engine, ...configPatch };
  const gw = fakeGateway({ comfyOk, healthOk });
  const leaseEnv = lease || fakeLease();
  const service = createPaintService({
    stateDir: path.join(root, 'state'), getConfig: () => ({ subsystems: { paint: config } }),
    currentCharacter: () => ({ name: '小绘' }), gateway: gw.gateway, gpuLease: leaseEnv.lease,
    telaVideo: tela, pluginLog: () => {}, sleep: async () => {}, startTimeoutMs: 100, startPollMs: 1,
  });
  return { root, config, gw, lease: leaseEnv, service, tela };
}

const { createPaintService, PAINT_VIDEO_ENGINES } = await import('../plugins/dsh-genzai-sim-agi/lib/paint-service.js');

try {
  console.log('## 1. 引擎枚举 / 静态契约（paint_video 能传 engine）');
  eq(PAINT_VIDEO_ENGINES.join(','), 'auto,comfyui,tela', 'PAINT_VIDEO_ENGINES=auto/comfyui/tela');
  const mcpSource = fs.readFileSync(path.join(ROOT, 'src', 'mcp-paint-server.js'), 'utf8');
  ok(mcpSource.includes("engine: z.enum(['auto', 'comfyui', 'tela'])"), 'paint_video schema 有 engine auto/comfyui/tela');
  ok(/engine:\s*args\.engine/.test(mcpSource), 'paint_video body 透传 engine');
  const apiSource = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'paint-api.js'), 'utf8');
  ok(/engine:\s*body\?\.engine/.test(apiSource), 'paint-api /generate 透传 engine');

  console.log('## 2. 显式 comfyui：不碰 Tela，走旧「首帧→createVideo」');
  {
    const tela = fakeTela({ root: tempDir('explicit-comfy-tela') });
    const e = mkEnv('explicit-comfy', { tela });
    const result = await e.service.generate({ kind: 'video', engine: 'comfyui', prompt: '雪地鲸鱼', seconds: 2, size: '640x384' });
    eq(result.ok, true, 'comfyui 成功');
    eq(e.gw.calls.createVideo, 1, 'createVideo 调用一次');
    eq(e.gw.calls.generate, 1, 't2v 自动出首帧');
    eq(tela.calls.generate, 0, 'Tela 零调用');
    eq(e.lease.state.acquire, 1, '同一把 GPU 租约 acquire');
    eq(e.lease.state.release, 1, '同一把 GPU 租约 release');
    eq(e.lease.state.active, 0, '任务结束租约已释放');
    e.service.dispose();
  }

  console.log('## 3. 显式 tela：不启动/不探测 ComfyUI，单队列+租约，登记 MediaRef');
  {
    const tela = fakeTela({ root: tempDir('explicit-tela-tela') });
    const e = mkEnv('explicit-tela', { tela });
    const result = await e.service.generate({ kind: 'video', engine: 'tela', prompt: '水彩鲸鱼', seconds: 2, size: '640x384', commandId: 'cmd-tela-1' });
    eq(result.ok, true, 'tela 成功');
    eq(result.engine, 'tela', '结果 engine=tela');
    eq(result.model, 'tela-h3-fl2va', '结果 model=tela-h3-fl2va');
    eq(e.gw.calls.createVideo, 0, 'ComfyUI createVideo 零调用');
    eq(e.gw.calls.health, 0, '显式 tela 不探测/不启动 ComfyUI');
    eq(tela.calls.generate, 1, 'Tela generate 一次');
    eq(tela.state.lastOptions.seconds, 2, 'seconds 透传');
    eq(tela.state.lastOptions.size, '640x384', 'size 透传');
    eq(tela.state.lastOptions.audio, 'generate', '默认带声音');
    ok(result.files?.[0]?.path?.endsWith('.mp4'), '旧作品库落 .mp4');
    ok(fs.existsSync(result.files[0].path), '成片文件存在');
    const side = JSON.parse(fs.readFileSync(`${result.files[0].path}.json`, 'utf8'));
    eq(side.params?.engine, 'tela', 'sidecar 记录 engine=tela');
    eq(side.model, 'tela-h3-fl2va', 'sidecar model');
    ok(result.mediaRef?.mediaId, '结果带统一 MediaRef');
    eq(e.lease.state.acquire, 1, 'Tela 也用 GPU 租约'); eq(e.lease.state.release, 1, 'Tela 结束释放租约');
    e.service.dispose();
  }

  console.log('## 4. auto：ComfyUI 可达且不忙 → ComfyUI；不可达/忙 → Tela；Tela 未就绪 → 旧 ComfyUI');
  {
    const tela = fakeTela({ root: tempDir('auto-free-tela') });
    const e = mkEnv('auto-comfy-free', { tela });
    const result = await e.service.generate({ kind: 'video', engine: 'auto', prompt: '自动选空闲', images: [{ buffer: PNG, mime: 'image/png' }], seconds: 2 });
    eq(result.ok, true, 'auto/comfy-free 成功');
    eq(e.gw.calls.createVideo, 1, 'auto 优先 ComfyUI');
    eq(tela.calls.generate, 0, 'Tela 零调用');
    e.service.dispose();
  }
  {
    const tela = fakeTela({ root: tempDir('auto-down-tela') });
    const e = mkEnv('auto-comfy-down', { tela, comfyOk: false });
    const result = await e.service.generate({ kind: 'video', engine: 'auto', prompt: 'ComfyUI 没起', seconds: 2 });
    eq(result.ok, true, 'auto/comfy-down 成功用 Tela');
    eq(result.engine, 'tela', '引擎回退到 Tela');
    eq(tela.calls.generate, 1, 'Tela 被调用');
    eq(e.gw.calls.createVideo, 0, 'ComfyUI 零调用');
    e.service.dispose();
  }
  {
    const tela = fakeTela({ root: tempDir('auto-busy-tela') });
    const lease = fakeLease();
    lease.state.holder = { kind: 'llm', expiresInMs: 30000 };
    const e = mkEnv('auto-comfy-busy', { tela, lease });
    const result = await e.service.generate({ kind: 'video', engine: 'auto', prompt: '显存被占', images: [{ buffer: PNG, mime: 'image/png' }], seconds: 2 });
    eq(result.ok, true, 'auto/comfy-busy 成功用 Tela');
    eq(result.engine, 'tela', 'ComfyUI 忙 → Tela');
    e.service.dispose();
  }
  {
    const tela = fakeTela({ ready: false, root: tempDir('auto-tela-off-tela') });
    const e = mkEnv('auto-tela-off', { tela });
    const result = await e.service.generate({ kind: 'video', engine: 'auto', prompt: 'Tela 未就绪', images: [{ buffer: PNG, mime: 'image/png' }], seconds: 2 });
    eq(result.ok, true, 'Tela 未就绪时保持旧 ComfyUI 路径');
    eq(e.gw.calls.createVideo, 1, 'ComfyUI 被选中');
    eq(tela.calls.generate, 0, 'Tela 零调用');
    e.service.dispose();
  }
  {
    const tela = fakeTela({ ready: false, root: tempDir('auto-none-tela') });
    const e = mkEnv('auto-none', { tela, healthOk: false, comfyOk: false });
    let error = null;
    try { await e.service.generate({ kind: 'video', engine: 'auto', prompt: '都不在', seconds: 2 }); } catch (err) { error = err; }
    eq(error?.code, 'PAINT_VIDEO_ENGINE_UNAVAILABLE', '两个引擎都不可用 → PAINT_VIDEO_ENGINE_UNAVAILABLE');
    ok(String(error?.message || '').includes('两个视频引擎都不可用'), '错误消息把两边都讲清');
    eq(e.gw.calls.createVideo, 0, '零出片请求');
    e.service.dispose();
  }

  console.log('## 5. 非法引擎 / 非视频任务传引擎');
  {
    const e = mkEnv('bad-engine', { tela: fakeTela({ root: tempDir('bad-engine-tela') }) });
    let error = null;
    try { await e.service.generate({ kind: 'video', engine: 'h3', prompt: 'x', seconds: 2 }); } catch (err) { error = err; }
    eq(error?.code, 'PAINT_ENGINE_INVALID', '未知引擎 → PAINT_ENGINE_INVALID');
    let error2 = null;
    try { await e.service.generate({ kind: 'image', engine: 'tela', prompt: 'x' }); } catch (err) { error2 = err; }
    eq(error2?.code, 'PAINT_ENGINE_NOT_VIDEO', '图片传 tela → PAINT_ENGINE_NOT_VIDEO');
    e.service.dispose();
  }

  console.log('## 6. 单队列 + 租约争用：两笔 Tela 不会同时跑');
  {
    const root = tempDir('queue-tela'); tempDirs.push(root);
    const tela = fakeTela({ root, delay: 40 });
    const e = mkEnv('queue', { tela });
    const p1 = e.service.generate({ kind: 'video', engine: 'tela', prompt: '第一笔', seconds: 2 });
    const p2 = e.service.generate({ kind: 'video', engine: 'tela', prompt: '第二笔', seconds: 2 });
    await sleep(10);
    eq(tela.calls.generate, 1, '第一笔跑时第二笔在排队（单队列）');
    eq(e.lease.state.maxActive, 1, '同一时间只有一个租约');
    const [r1, r2] = await Promise.all([p1, p2]);
    eq(r1.ok && r2.ok, true, '两笔都成功');
    eq(tela.calls.generate, 2, '排队后第二笔也跑了');
    eq(e.lease.state.release, 2, '每笔都释放租约');
    eq(e.lease.state.active, 0, '结束后无残留租约');
    e.service.dispose();
  }

  console.log('## 7. 排队取消：第二笔从队列取消，不入引擎');
  {
    const root = tempDir('cancel-queued'); tempDirs.push(root);
    const tela = fakeTela({ root, delay: 50 });
    const e = mkEnv('cancel-queued', { tela });
    const first = e.service.generate({ kind: 'video', engine: 'tela', prompt: '第一笔', seconds: 2 });
    const second = e.service.generate({ kind: 'video', engine: 'tela', prompt: '第二笔', seconds: 2 });
    await sleep(10);
    const queue = e.service.queue();
    eq(queue.pending, 1, '队列里有一笔');
    const queuedId = queue.pendingItems[0].id;
    const cancelled = e.service.cancel(queuedId);
    eq(cancelled.ok, true, '排队取消成功');
    let error = null;
    try { await second; } catch (err) { error = err; }
    eq(error?.code, 'PAINT_CANCELLED', '被取消的 promise → PAINT_CANCELLED');
    const firstResult = await first;
    eq(firstResult.ok, true, '第一笔仍成功');
    eq(tela.calls.generate, 1, '被取消的那笔没进引擎');
    e.service.dispose();
  }

  console.log('## 8. 运行中取消：删 Tela 自有进程（abort）→ PAINT_CANCELLED + 释放租约');
  {
    const root = tempDir('cancel-running'); tempDirs.push(root);
    const tela = fakeTela({ root });
    tela.state.gate = true;
    const e = mkEnv('cancel-running', { tela });
    const running = e.service.generate({ kind: 'video', engine: 'tela', prompt: '运行中取消', seconds: 2 });
    await sleep(10);
    const queue = e.service.queue();
    eq(queue.running?.id != null, true, '任务在运行');
    const runningId = queue.running.id;
    const cancelled = e.service.cancel(runningId);
    eq(cancelled.ok, true, '运行中取消返回 ok'); eq(cancelled.status, 'cancelling', '状态 cancelling');
    let error = null;
    try { await running; } catch (err) { error = err; }
    eq(error?.code, 'PAINT_CANCELLED', '运行中取消 → PAINT_CANCELLED');
    eq(tela.state.aborted, true, 'abort 真的传到 Tela 运行器');
    eq(e.lease.state.release, 1, '取消后租约释放');
    e.service.dispose();
  }

  console.log('## 9. 短任务不回归：auto + ComfyUI 健康时 t2v/i2v 旧形状不变');
  {
    const tela = fakeTela({ root: tempDir('regression-tela') });
    const e = mkEnv('regression', { tela });
    const t2v = await e.service.generate({ kind: 'video', engine: 'auto', prompt: '雪地鲸鱼', seconds: 3, size: '832x480' });
    eq(t2v.ok, true, 't2v 成功');
    eq(e.gw.calls.generate, 1, 't2v 自动首帧仍然工作');
    eq(e.gw.calls.createVideo, 1, 'ComfyUI createVideo 仍然工作');
    eq(e.gw.state.lastCreateVideo.seconds, 3, '3 秒透传');
    const i2v = await e.service.generate({ kind: 'video', engine: 'auto', prompt: '图生视频', images: [{ buffer: PNG, mime: 'image/png' }], seconds: 2 });
    eq(i2v.ok, true, 'i2v 成功');
    eq(e.gw.calls.generate, 1, '有首帧时不额外生成图');
    eq(e.gw.calls.createVideo, 2, 'createVideo 第二次');
    eq(tela.calls.generate, 0, 'Tela 零调用');
    e.service.dispose();
  }
} finally {
  for (const dir of tempDirs) { try { if (path.basename(dir).startsWith('genzai-')) fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

console.log(`\n${failures === 0 ? '✅' : '❌'} test-paint-video-engine：${passed} 项通过，${failures} 项失败`);
if (failures > 0) process.exitCode = 1;
