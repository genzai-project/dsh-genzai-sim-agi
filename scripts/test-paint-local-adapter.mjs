#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S6 R17/R20 本地 ComfyUI/画画适配器离线契约测试（零真实网络/零真实生成/零付费；fake gateway + fake gpuLease，真实 createPaintService 单队列）：
 *  - local.comfyui.paint manifest v1 合规（image+video、kind=model、origin=local、billable=false、只 main、guards 同源、cancel=local）；
 *  - 健康三态如实：未启用 unconfigured；网关不通 unavailable；网关在 ComfyUI 不在 unavailable；都在才 ready；健康/拒绝路径不触发任何出图；
 *  - image：prompt/size/n/seed/style/referenceImages(≤4，改图) → 仍走既有 createPaintService（单队列、GPU 租约 acquire/release、旧作品库文件保留）→ 产物复制进 <DATA_HOME>/capabilities/media 并登记统一 MediaRef/索引；
 *  - video：t2v（自动首帧）/i2v（firstFrame）→ 旧对象存储 + 统一 MediaRef(kind=video)；flf2v/s2v 模式不支持；generateAudio=true/未知字段/越界/quality 等严格拒绝；
 *  - 并发三笔：网关/gpuLease 同时最多 1 个（单队列 + 租约）；排队中可取消（charged:false 释放语义，本地免费）；运行中如实不可中断且任务仍成功；
 *  - 睡眠/非 main 拒绝且不新增网关调用；统一作品库可按 kind 查到本地来源；paint-center 只读状态（就绪/模型/价格单位/额度/今日用量/作品）无密钥；
 *  - 旧 paintService.generate 直接调用仍返回旧形状（旧 paint_* 入口兼容）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function eq(a, b, label) { ok(a === b, label, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s6-local-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempDirs = [];
const CTX = { scope: 'main', session: 'sess-s6-local', origin: 'owner' };
const WAIT = 8000;
const LOCAL = 'local.comfyui.paint';

/** 34 字节的最小 PNG 头（inspectPaintImage 只读签名/宽高）：宽 w 高 h。 */
function fakePng(w = 64, h = 48) {
  const b = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'ascii'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  b.writeUInt8(8, 24); b.writeUInt8(6, 25); b.writeUInt8(0, 26); b.writeUInt8(0, 27); b.writeUInt8(0, 28);
  return b;
}
function fakeMp4(tag = 'fake-video') { return Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'ascii'), Buffer.from(tag, 'ascii'), Buffer.alloc(64, 7)]); }

function makeFakeGateway() {
  const calls = { health: 0, workflows: 0, generate: 0, edit: 0, createVideo: 0, getVideo: 0, download: 0, downloadVideo: 0 };
  const state = { active: 0, maxActive: 0, delayMs: 40, editDelayMs: 15, videoPolls: 0, lastGenerate: null, lastEdit: null, lastCreateVideo: null, healthy: true, comfyOk: true, videoQueue: [] };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  async function enter(ms) {
    state.active += 1; state.maxActive = Math.max(state.maxActive, state.active);
    try { await wait(ms); } finally { state.active -= 1; }
  }
  const gateway = {
    async health() { calls.health += 1; return state.healthy ? { ok: true, url: 'http://127.0.0.1:8190', latencyMs: 1, comfy: { ok: state.comfyOk, url: state.comfyOk ? 'http://127.0.0.1:8188' : '' }, workflows: { count: 3 }, setup: {}, version: 'test-gw' } : { ok: false, code: 'PAINT_GATEWAY_DOWN', error: 'down', comfy: { ok: false, url: '' } }; },
    async workflows() { calls.workflows += 1; return [
      { id: 'image-moss-image', name: 'MOSS', type: 'image', available: true, variants: ['t2i'], hidden: false, problems: [] },
      { id: 'image-qwen21', name: 'Qwen21', type: 'image', available: true, variants: ['edit', 't2i'], hidden: false, problems: [] },
      { id: 'video-wan22-t2v', name: 'Wan22', type: 'video', available: true, variants: [], hidden: false, problems: [] },
      { id: 'video-wan22-flf2v', name: 'Wan22 flf', type: 'video', available: true, variants: ['flf2v'], hidden: false, problems: [] },
    ]; },
    async generate(url, opts) { calls.generate += 1; state.lastGenerate = opts; await enter(state.delayMs); return { files: [{ url: 'fake://img', mime: 'image/png' }], seed: Number(opts.seed) || 4242, created: 1 }; },
    async edit(url, opts) { calls.edit += 1; state.lastEdit = opts; await enter(state.editDelayMs); return { files: [{ b64: fakePng(32, 32).toString('base64'), mime: 'image/png' }], seed: 77, created: 1 }; },
    async upscale() { throw new Error('not used'); },
    async download() { calls.download += 1; return { buffer: fakePng(64, 48), mime: 'image/png' }; },
    async createVideo(url, opts) { calls.createVideo += 1; state.lastCreateVideo = opts; state.videoPolls = 0; const id = `vt-${calls.createVideo}`; return { id, status: 'queued', progress: 0, steps: null, url: '', error: '' }; },
    async getVideo(url, id) { calls.getVideo += 1; state.videoPolls += 1; if (state.videoPolls < 2) return { id, status: 'running', progress: 50, steps: null, url: '', error: '' }; return { id, status: 'completed', progress: 100, steps: null, url: '', error: '', raw: { seed: 5 } }; },
    async downloadVideo() { calls.downloadVideo += 1; return { buffer: fakeMp4(), mime: 'video/mp4' }; },
  };
  return { gateway, calls, state };
}

function makeFakeLease() {
  const st = { acquire: 0, release: 0, record: 0, active: 0, maxActive: 0 };
  return {
    st,
    lease: {
      async acquire() { st.acquire += 1; await sleep(4); st.active += 1; st.maxActive = Math.max(st.maxActive, st.active); return { ok: true, lease: { id: `lease-${st.acquire}` } }; },
      async release() { st.release += 1; st.active -= 1; return { ok: true }; },
      record() { st.record += 1; },
    },
  };
}

try {
  const { validateManifest } = await import('../src/capabilities/index.js');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const { createPaintService } = await import('../plugins/dsh-genzai-sim-agi/lib/paint-service.js');
  const { createPaintHooks, PAINT_DECLARED_SOURCES } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/paint-hooks.js');
  const { createPaintCenter } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/paint-center.js');
  const pm = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/paint-media.js');
  const { readMediaIndex } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-media.js');

  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const manifests = Object.fromEntries(found.adapters.map((a) => [a.manifest.id, a.manifest]));
  const localManifest = manifests[LOCAL];

  console.log('## 1. manifest v1 / 发现');
  ok(Boolean(localManifest), '生产发现包含 local.comfyui.paint');
  ok(found.adapters.some((a) => a.manifest.id === 'dsh.video.minimax'), '生产发现包含 dsh.video.minimax');
  ok(found.rejected.length === 0, '内置适配器零被拒', JSON.stringify(found.rejected).slice(0, 300));
  if (localManifest) {
    const v = validateManifest(localManifest, { adapterId: localManifest.id });
    ok(v.ok === true, 'local.comfyui.paint manifest 通过 v1 校验', JSON.stringify(v.errors || []));
    ok(localManifest.kind === 'model' && localManifest.origin === 'local' && localManifest.cost.billable === false, 'kind=model / origin=local / billable=false');
    ok(localManifest.cost.unit === 'request' && localManifest.cost.estimate === 'exact_or_upper_bound', '免费也明示 0 元（unit=request）');
    const caps = Object.fromEntries(localManifest.capabilities.map((c) => [c.id, c]));
    ok(caps.image && caps.video, '声明 image 与 video 两个能力');
    ok(caps.image.cancel === 'local' && caps.image.async === true && caps.image.modes.join(',') === 'default', 'image：async、cancel=local、默认模式');
    ok(caps.video.cancel === 'local' && caps.video.async === true && caps.video.modes.join(',') === 't2v,i2v', 'video：async、cancel=local、只 t2v/i2v（按现有 paint 收窄）');
    ok(localManifest.access.callers.join(',') === 'main' && localManifest.access.externalSend === false && localManifest.access.requiresLease === true && localManifest.access.network === 'loopback', '只 main、loopback、requiresLease、不自动发送');
    ok(JSON.stringify(localManifest.access.guards) === JSON.stringify(['life', 'profile', 'selfWork', 'intent']), 'guards 与统一入口同源');
    ok(localManifest.secrets.length === 0, '本地适配器无密钥');
    ok(!/Bearer\s+[A-Za-z0-9]|sk-[A-Za-z0-9]{8,}/i.test(JSON.stringify(localManifest)), 'manifest 不含密钥样式串');
  }

  /** 构造一套真实 paint 服务 + 能力服务（仅注入 local.comfyui.paint；如需 DSH 视频则再注入 fake tools）。 */
  async function mkEnv(tag, { configPatch = {}, tools = null, dshManifest = null } = {}) {
    const root = tempDir(tag); tempDirs.push(root);
    const dataHome = path.join(root, 'data'); const workspaceRoot = path.join(root, 'ws'); const outputDir = path.join(root, 'paint-out'); const inboxDir = path.join(root, 'paint-inbox');
    fs.mkdirSync(dataHome, { recursive: true }); fs.mkdirSync(workspaceRoot, { recursive: true }); fs.mkdirSync(outputDir, { recursive: true }); fs.mkdirSync(inboxDir, { recursive: true });
    const paintConfig = { enabled: true, outputDir, inboxDir, autoStart: false, autoRetry: false, maxQueue: 6, videoMaxSeconds: 5, videoEnabled: true, videoTimeoutMs: 60000, timeoutMs: 60000, ...configPatch };
    const getConfig = () => ({ subsystems: { paint: paintConfig } });
    const gw = makeFakeGateway();
    const lease = makeFakeLease();
    const paintSvc = createPaintService({ stateDir: dataHome, getConfig, currentCharacter: () => ({ name: '小绘' }), gateway: gw.gateway, gpuLease: lease.lease, pluginLog: () => {}, now: Date.now });
    const hooks = createPaintHooks({
      repoRoot: ROOT, dataHome, workspaceRoot, env: { ...process.env, GENZAI_WORKSPACE_ROOT: workspaceRoot }, now: Date.now,
      getConfig, getPaint: () => paintSvc, ctx: { get: (name) => (name === 'tools' ? tools : null) },
      credentialPresence: async () => false, pollThrottleMs: 0, videoTimeoutMs: 30000,
    });
    const adapters = [{ manifest: localManifest, hooks: hooks[LOCAL] }];
    if (tools) adapters.push({ manifest: dshManifest || manifests['dsh.video.minimax'], hooks: hooks['dsh.video.minimax'] });
    const svc = createCapabilityService({
      dataHome, adapters, rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 30000, now: Date.now,
      pluginLog: () => {}, version: 'test-s6-local', credentialPresence: async () => false, resolveSecret: async () => null,
    });
    await svc.ensureReady();
    return { root, dataHome, workspaceRoot, outputDir, inboxDir, paintConfig, gw, lease, paintSvc, hooks, svc, adapters };
  }
  const run = (svc, capability, params, { adapter = LOCAL, model, mode, waitMs = WAIT, ctx = CTX } = {}) => svc.invoke('run', { action: 'run', capability, adapter, ...(model ? { model } : {}), ...(mode ? { mode } : {}), params, waitMs }, ctx);
  const getTask = (svc, taskId, ctx = CTX) => svc.invoke('status', { action: 'status', taskId }, ctx);

  console.log('## 2. 健康三态如实（未启用 / 网关不通 / ComfyUI 不通 / 都在）+ 拒绝路径零出图');
  {
    const e = await mkEnv('health-off', { configPatch: { enabled: false } });
    const list = await e.svc.invoke('list', { action: 'list', capability: 'image', includeUnavailable: true }, CTX);
    const lane = list.capabilities.find((c) => c.id === 'image');
    const a = lane && lane.adapters.find((x) => x.id === LOCAL);
    ok(Boolean(a), 'list(includeUnavailable) 列出本地画画适配器');
    if (a) { eq(a.health.state, 'unconfigured', '未启用 → unconfigured'); ok(a.health.reasons.some((r) => r.code === 'PAINT_DISABLED'), '原因 PAINT_DISABLED'); }
    const denied = await run(e.svc, 'image', { prompt: '猫' }, { waitMs: 0 });
    ok(denied.ok === false && denied.error.code === 'CAPABILITY_NOT_CONFIGURED', '未启用 run → CAPABILITY_NOT_CONFIGURED', JSON.stringify(denied.error || {}).slice(0, 200));
    eq(e.gw.calls.generate, 0, '未启用 → 零出图请求');
    eq(e.gw.calls.workflows, 0, '未启用 → 不拉工作流');

    e.paintConfig.enabled = true; e.gw.state.healthy = false;
    let st = await e.svc.probe({ adapterId: LOCAL });
    ok(st.ok === true && JSON.stringify(st).includes('PAINT_GATEWAY_UNREACHABLE') && JSON.stringify(st).includes('"state":"unavailable"'), 'probe：网关不通 → unavailable', JSON.stringify(st).slice(0, 300));
    const list2 = await e.svc.invoke('list', { action: 'list', capability: 'image', includeUnavailable: true }, CTX);
    const a2 = list2.capabilities.find((c) => c.id === 'image').adapters.find((x) => x.id === LOCAL);
    eq(a2.health.state, 'unavailable', '网关不通 → unavailable');
    ok(a2.health.reasons.some((r) => r.code === 'PAINT_GATEWAY_UNREACHABLE'), '原因 PAINT_GATEWAY_UNREACHABLE');
    const denied2 = await run(e.svc, 'image', { prompt: '猫' }, { waitMs: 0 });
    ok(denied2.ok === false && denied2.error.code === 'CAPABILITY_UNAVAILABLE', '网关不通 run → CAPABILITY_UNAVAILABLE 且不建任务', JSON.stringify(denied2.error || {}).slice(0, 200));
    eq(e.gw.calls.generate, 0, '网关不通 → 零出图请求');

    e.gw.state.healthy = true; e.gw.state.comfyOk = false;
    st = await e.svc.probe({ adapterId: LOCAL });
    ok(JSON.stringify(st).includes('PAINT_COMFY_UNREACHABLE'), '网关在但 ComfyUI 不在 → unavailable(PAINT_COMFY_UNREACHABLE)', JSON.stringify(st).slice(0, 300));
    eq(e.gw.calls.workflows, 0, '健康探测只读 /health，不拉工作流也不出图');

    e.gw.state.comfyOk = true;
    await e.svc.probe({ adapterId: LOCAL });
    const list3 = await e.svc.invoke('list', { action: 'list', capability: 'image' }, CTX);
    const lane3 = list3.capabilities.find((c) => c.id === 'image');
    const a3 = lane3.adapters.find((x) => x.id === LOCAL);
    ok(a3 && a3.health.state === 'ready', '都在 → ready');
    ok(lane3.default && lane3.default.adapter === LOCAL && lane3.default.model === 'paint-image-auto', 'image 默认 = 本地免费 adapters/model');
    const list4 = await e.svc.invoke('list', { action: 'list', capability: 'video' }, CTX);
    const lane4 = list4.capabilities.find((c) => c.id === 'video');
    ok(lane4.default && lane4.default.adapter === LOCAL && lane4.default.model === 'paint-video-auto', 'video 默认 = 本地免费 adapters/model');
  }

  console.log('## 3. image 文生图 / 改图（真实 paint 服务单队列 + GPU 租约 + 旧作品库 + 统一 MediaRef）');
  {
    const e = await mkEnv('image');
    const r = await run(e.svc, 'image', { prompt: '一只橘猫坐在窗台', size: '512x512', n: 1, seed: 123, style: '' });
    ok(r.ok === true && r.status === 'succeeded', 'image run 成功', JSON.stringify(r).slice(0, 400));
    eq(r.adapter, LOCAL, '信封 adapter=local.comfyui.paint');
    eq(r.capability, 'image', '信封 capability=image');
    const m = r.result?.media?.[0];
    ok(Boolean(m), 'result.media[0] 存在');
    if (m) {
      ok(m.kind === 'image' && m.mime === 'image/png' && m.bytes > 0 && /^[0-9a-f]{64}$/.test(m.sha256), 'MediaRef：kind/mime/bytes/sha256');
      ok(m.width === 64 && m.height === 48, 'MediaRef 带宽高（PNG 头解析）');
      ok(String(m.path).startsWith(path.join(e.dataHome, 'capabilities', 'media')), '新产物落 <DATA_HOME>/capabilities/media');
      ok(fs.existsSync(m.path), '媒体文件真实存在');
      ok(m.provenance && m.provenance.adapter === LOCAL && m.provenance.model === 'image-moss-image' && m.provenance.taskId === r.taskId, 'provenance：adapter/model(实际工作流)/taskId');
      const idx = readMediaIndex(e.dataHome);
      ok(Boolean(idx.items[m.mediaId]), '统一媒体索引登记 mediaId');
      eq(idx.items[m.mediaId].source, LOCAL, '索引 source=local.comfyui.paint');
      ok(typeof idx.items[m.mediaId].originTaskId === 'string' && idx.items[m.mediaId].originTaskId.length > 0, '索引 originTaskId（旧 paint jobId）登记');
    }
    eq(r.model, 'paint-image-auto', '信封 model 为适配器声明的别名（按现有工作流自动选型）');
    eq(e.gw.calls.generate, 1, '网关 generate 调用 1 次');
    eq(e.gw.state.lastGenerate.prompt, '一只橘猫坐在窗台', '提示词原样传给既有 paint 服务');
    eq(e.gw.state.lastGenerate.size, '512x512', 'size 传给既有 paint 服务');
    eq(e.gw.state.lastGenerate.seed, 123, 'seed 传给既有 paint 服务');
    eq(e.lease.st.acquire, 1, 'GPU 租约 acquire 1 次');
    eq(e.lease.st.release, 1, 'GPU 租约 release 1 次');
    eq(e.lease.st.active, 0, '租约已释放，无泄漏');
    // 旧作品库文件保留（旧 paint 服务输出目录里有原文件 + sidecar），统一媒体是复制不是移动
    const oldDir = path.join(e.outputDir, new Date().toISOString().slice(0, 10).replace(/-/g, ''));
    let oldFound = [];
    try { oldFound = fs.readdirSync(e.outputDir, { recursive: true }).map(String).filter((x) => x.endsWith('.png')); } catch {}
    ok(oldFound.length === 1, '旧作品库仍保留原图（未移动/未改写）', JSON.stringify(oldFound).slice(0, 200));
    ok(oldFound.every((f) => !String(f).includes('capabilities')), '旧作品库位于旧 outputDir，不在 capabilities/media');
    const works = pm.listUnifiedWorks({ dataHome: e.dataHome, kind: 'image' });
    ok(works.ok === true && works.items.some((it) => it.mediaId === m.mediaId && it.adapter === LOCAL && it.taskId === r.taskId && it.model === 'image-moss-image'), '统一作品库按 kind=image 查到本地作品并带出处');
    // 用上一个能力产物作参考图（mediaRef）→ 改图
    const r2 = await run(e.svc, 'image', { prompt: '把背景换成夜晚', referenceImages: [{ kind: 'mediaRef', id: m.mediaId }] });
    ok(r2.ok === true && r2.status === 'succeeded', '改图（mediaRef 参考图）成功', JSON.stringify(r2.error || r2.status));
    eq(e.gw.calls.edit, 1, '走既有 gateway.edit（kind=edit）');
    ok(e.gw.state.lastEdit.images.length === 1 && Buffer.isBuffer(e.gw.state.lastEdit.images[0].buffer), '参考图字节传给既有 paint 服务');
    const m2 = r2.result?.media?.[0];
    ok(m2 && m2.provenance.model === 'image-qwen21', '改图 MediaRef.provenance.model=实际改图工作流 image-qwen21');
    ok(m2 && m2.mediaId !== m.mediaId && m2.path !== m.path, '改图产物独立登记新 mediaId');
    // path 参考图（受控根 data/paint/...）
    const refDir = path.join(e.dataHome, 'paint', 'refs'); fs.mkdirSync(refDir, { recursive: true });
    const refPath = path.join(refDir, 'ref.png'); fs.writeFileSync(refPath, fakePng(48, 48));
    const r3 = await run(e.svc, 'image', { prompt: '加点花瓣', referenceImages: [{ kind: 'path', path: refPath }] });
    ok(r3.ok === true && e.gw.calls.edit === 2, 'path 参考图（受控根内）可用');
    // 越界 path → CAPABILITY_MEDIA_INVALID 且不发请求
    const outside = path.join(e.root, 'outside.png'); fs.writeFileSync(outside, fakePng(12, 12));
    const before = e.gw.calls.edit;
    const bad = await run(e.svc, 'image', { prompt: 'x', referenceImages: [{ kind: 'path', path: outside }] }, { waitMs: 1500 });
    ok(bad.ok === false && bad.error.code === 'CAPABILITY_MEDIA_INVALID', '越界参考图 → CAPABILITY_MEDIA_INVALID', JSON.stringify(bad.error || {}).slice(0, 200));
    eq(e.gw.calls.edit, before, '越界参考图零出图');
    // 未知字段 / quality / n 越界 在路由期拒绝（零请求）
    const beforeGen = e.gw.calls.generate + e.gw.calls.edit;
    const u1 = await run(e.svc, 'image', { prompt: 'x', foo: 1 }, { waitMs: 0 });
    ok(u1.ok === false && u1.error.code === 'CAPABILITY_INVALID_ARGS', '未知字段 → CAPABILITY_INVALID_ARGS');
    const u2 = await run(e.svc, 'image', { prompt: 'x', quality: 'high' }, { waitMs: 0 });
    ok(u2.ok === false && u2.error.code === 'CAPABILITY_INVALID_ARGS', 'quality 不支持 → CAPABILITY_INVALID_ARGS');
    const u3 = await run(e.svc, 'image', { prompt: 'x', n: 5 }, { waitMs: 0 });
    ok(u3.ok === false && u3.error.code === 'CAPABILITY_INVALID_ARGS', 'n=5 超出本地上限 4 → CAPABILITY_INVALID_ARGS');
    const u4 = await run(e.svc, 'image', { prompt: 'x', seed: -1 }, { waitMs: 0 });
    ok(u4.ok === false && u4.error.code === 'CAPABILITY_INVALID_ARGS', 'seed 为负 → CAPABILITY_INVALID_ARGS');
    eq(e.gw.calls.generate + e.gw.calls.edit, beforeGen, '所有非法参数零出图请求');
    // 旧 paintService.generate 直接调用仍是旧形状（旧 paint_image/paint_video 走的就是它）
    const legacy = await e.paintSvc.generate({ kind: 'image', prompt: '旧入口' });
    ok(legacy && legacy.ok === true && Array.isArray(legacy.files) && legacy.files.length === 1 && typeof legacy.jobId === 'string' && typeof legacy.model === 'string', '旧 paintService.generate 仍返回旧形状（ok/files/jobId/model）');
  }

  console.log('## 4. video t2v / i2v + 模式与参数严格收窄');
  {
    const e = await mkEnv('video');
    const r = await run(e.svc, 'video', { prompt: '海浪拍打礁石', mode: 't2v', durationSec: 3, resolution: '640x384' });
    ok(r.ok === true && r.status === 'succeeded', 'video t2v 成功', JSON.stringify(r.error || r.status));
    eq(r.capability, 'video', '能力 video');
    const m = r.result?.media?.[0];
    ok(m && m.kind === 'video' && m.mime === 'video/mp4' && m.bytes > 0 && String(m.path).startsWith(path.join(e.dataHome, 'capabilities', 'media')) && fs.existsSync(m.path), '视频 MediaRef：kind=video/落统一媒体目录');
    ok(m && m.provenance.adapter === LOCAL && m.provenance.model === 'video-wan22-t2v' && m.provenance.taskId === r.taskId, '视频 provenance（实际工作流 video-wan22-t2v）');
    ok(r.result && typeof r.result.takeId === 'string' && r.result.takeId.length > 0, 'result.takeId 记录旧 paint jobId');
    eq(e.gw.calls.createVideo, 1, 'gateway.createVideo 1 次');
    eq(e.gw.state.lastCreateVideo.seconds, 3, 'durationSec → seconds');
    eq(e.gw.state.lastCreateVideo.size, '640x384', 'resolution(WxH) → size（既有 paint 会按 32 对齐高度）');
    eq(e.gw.calls.downloadVideo, 1, '视频下载走 gateway.downloadVideo');
    eq(e.lease.st.acquire, 1, '视频任务也占同一 GPU 租约');
    eq(e.lease.st.release, 1, '视频任务租约释放');
    const works = pm.listUnifiedWorks({ dataHome: e.dataHome, kind: 'video' });
    ok(works.items.some((it) => it.mediaId === m.mediaId && it.kind === 'video' && it.adapter === LOCAL), '统一作品库按 kind=video 查到本地视频');
    // i2v：首帧取受控根内图片
    const refDir = path.join(e.dataHome, 'paint'); fs.mkdirSync(refDir, { recursive: true });
    const framePath = path.join(refDir, 'first.png'); fs.writeFileSync(framePath, fakePng(64, 64));
    const r2 = await run(e.svc, 'video', { prompt: '让画面动起来', mode: 'i2v', firstFrame: { kind: 'path', path: framePath } });
    ok(r2.ok === true && r2.status === 'succeeded', 'video i2v 成功', JSON.stringify(r2.error || r2.status));
    eq(e.gw.calls.createVideo, 2, 'i2v 也走 gateway.createVideo');
    ok(e.gw.state.lastCreateVideo.image && Buffer.isBuffer(e.gw.state.lastCreateVideo.image.buffer), 'i2v 首帧传给既有 video 工作流');
    // 收窄/拒绝（零新增创建）
    const cv = e.gw.calls.createVideo;
    const tests = [
      ['flf2v', 'video', { prompt: 'x', mode: 'flf2v' }, undefined, 'CAPABILITY_MODE_UNSUPPORTED'],
      ['s2v', 'video', { prompt: 'x', mode: 's2v' }, undefined, 'CAPABILITY_MODE_UNSUPPORTED'],
      ['generateAudio=true', 'video', { prompt: 'x', generateAudio: true }, undefined, 'CAPABILITY_INVALID_ARGS'],
      ['aspectRatio', 'video', { prompt: 'x', aspectRatio: '16:9' }, undefined, 'CAPABILITY_INVALID_ARGS'],
      ['lastFrame', 'video', { prompt: 'x', mode: 'i2v', firstFrame: { kind: 'path', path: framePath }, lastFrame: { kind: 'path', path: framePath } }, undefined, 'CAPABILITY_INVALID_ARGS'],
      ['t2v+firstFrame', 'video', { prompt: 'x', firstFrame: { kind: 'path', path: framePath } }, undefined, 'CAPABILITY_INVALID_ARGS'],
      ['i2v 缺 firstFrame', 'video', { prompt: 'x', mode: 'i2v' }, undefined, 'CAPABILITY_INVALID_ARGS'],
      ['resolution 480p', 'video', { prompt: 'x', resolution: '480p' }, undefined, 'CAPABILITY_INVALID_ARGS'],
      ['durationSec 6', 'video', { prompt: 'x', durationSec: 6 }, undefined, 'CAPABILITY_INVALID_ARGS'],
      ['durationSec 1', 'video', { prompt: 'x', durationSec: 1 }, undefined, 'CAPABILITY_INVALID_ARGS'],
      ['unknown', 'video', { prompt: 'x', whatever: true }, undefined, 'CAPABILITY_INVALID_ARGS'],
      ['缺 prompt', 'video', { mode: 't2v' }, undefined, 'CAPABILITY_INVALID_ARGS'],
    ];
    for (const [label, capability, params, , want] of tests) {
      const rr = await run(e.svc, capability, params, { waitMs: 0 });
      ok(rr.ok === false && rr.error.code === want, `${label} → ${want}`, `got ${rr.ok} ${rr.error?.code}`);
    }
    // 现行配置 videoMaxSeconds=3：要 4 秒应明确拒绝（不静默截短）
    e.paintConfig.videoMaxSeconds = 3;
    const tooLong = await run(e.svc, 'video', { prompt: 'x', durationSec: 4 }, { waitMs: 0 });
    ok(tooLong.ok === false && tooLong.error.code === 'CAPABILITY_INVALID_ARGS', 'durationSec 超过现行 videoMaxSeconds → 明确拒绝（不静默截短）');
    eq(e.gw.calls.createVideo, cv, '被拒的 video 请求零 gateway.createVideo 调用');
  }

  console.log('## 5. 单队列 + GPU 租约并发（三笔同时 → 网关同时最多 1 个、租约同时最多 1 个）');
  {
    const e = await mkEnv('queue');
    e.gw.state.delayMs = 70;
    const [a, b, c] = await Promise.all([
      run(e.svc, 'image', { prompt: '并发一' }), run(e.svc, 'image', { prompt: '并发二' }), run(e.svc, 'image', { prompt: '并发三' }),
    ]);
    ok(a.status === 'succeeded' && b.status === 'succeeded' && c.status === 'succeeded', '三笔并发最终都成功', JSON.stringify([a.status, b.status, c.status]));
    eq(e.gw.state.maxActive, 1, '既有 paint 单队列：网关 generate 同时最多 1 个');
    eq(e.lease.st.acquire, 3, '三笔各 acquire 一次 GPU 租约');
    eq(e.lease.st.release, 3, '三笔各 release 一次');
    eq(e.lease.st.maxActive, 1, 'GPU 租约同时最多被占用 1 次（显存不冲突）');
    ok(new Set([a.result?.media?.[0]?.mediaId, b.result?.media?.[0]?.mediaId, c.result?.media?.[0]?.mediaId]).size === 3, '三笔产物各自登记独立 mediaId');
    // 与旧入口共用同一队列：旧入口直接派一单并发跑，仍不超过 1
    e.gw.state.maxActive = 0; e.gw.state.active = 0;
    const [d, legacy] = await Promise.all([run(e.svc, 'image', { prompt: '新入口' }), e.paintSvc.generate({ kind: 'image', prompt: '旧入口并发' })]);
    eq(d.status, 'succeeded', '新入口成功');
    ok(legacy.ok === true && legacy.files.length === 1, '旧入口并发成功');
    eq(e.gw.state.maxActive, 1, '新旧入口共用同一单队列（并发仍为 1）');
    eq(e.lease.st.active, 0, '全部结束后租约无残留');
  }

  console.log('## 6. 取消：排队中可取消（本地免费、无产物）；运行中如实不可中断且任务仍成功');
  {
    const e = await mkEnv('cancel');
    e.gw.state.delayMs = 500;
    const first = run(e.svc, 'image', { prompt: '跑得慢的' });
    // 等第一笔进入 running
    let queuedTaskId = null;
    for (let i = 0; i < 100; i += 1) {
      const jobs = e.paintSvc.listJobs(20);
      if (jobs.some((j) => j.status === 'running')) break;
      await sleep(10);
    }
    const jobsNow = e.paintSvc.listJobs(20);
    const runningJob = jobsNow.find((j) => j.status === 'running');
    ok(Boolean(runningJob), '第一笔进入 running');
    // 以 runningJob.commandId（= capability taskId）作参考，排第二笔
    const secondEnv = await run(e.svc, 'image', { prompt: '排队的' }, { waitMs: 0 });
    queuedTaskId = secondEnv.taskId;
    ok(secondEnv.ok === true && ['queued', 'running'].includes(secondEnv.status), '第二笔返回 pending + taskId', JSON.stringify(secondEnv).slice(0, 200));
    // 等第二笔在 paint 队列里 queued
    for (let i = 0; i < 100; i += 1) {
      const hit = e.paintSvc.listJobs(20).find((j) => j.commandId === queuedTaskId);
      if (hit && hit.status === 'queued') break;
      await sleep(10);
    }
    const qJob = e.paintSvc.listJobs(20).find((j) => j.commandId === queuedTaskId);
    eq(qJob && qJob.status, 'queued', '第二笔在既有 paint 队列里状态 queued');
    const cancelQueued = await e.svc.invoke('cancel', { action: 'cancel', taskId: queuedTaskId }, CTX);
    ok(cancelQueued.status === 'cancelled' && cancelQueued.error?.code === 'CAPABILITY_CANCELLED', '取消排队中任务成功（终态 cancelled）', JSON.stringify(cancelQueued.error || cancelQueued.status));
    ok(cancelQueued.usage && cancelQueued.usage.settledCostMicros === 0, '本地免费取消：已结算 0 元');
    // 运行中任务取消 → CAPABILITY_NOT_CANCELABLE，且任务仍然成功
    const runningTaskId = String(runningJob?.commandId || '');
    ok(/^cap_/.test(runningTaskId), 'running 的 paint 任务能对应到 capability taskId');
    const cancelRunning = await e.svc.invoke('cancel', { action: 'cancel', taskId: runningTaskId }, CTX);
    ok(cancelRunning.ok === false && cancelRunning.error?.code === 'CAPABILITY_NOT_CANCELABLE', '运行中取消 → CAPABILITY_NOT_CANCELABLE（如实）', JSON.stringify(cancelRunning.error || {}).slice(0, 200));
    const firstEnv = await first;
    ok(firstEnv.ok === true && firstEnv.status === 'succeeded', '已开跑的任务不被打断，照常成功');
    // 已结束任务再取消 → TASK_FINISHED
    const cancelDone = await e.svc.invoke('cancel', { action: 'cancel', taskId: queuedTaskId }, CTX);
    ok(cancelDone.ok === false && cancelDone.error?.code === 'CAPABILITY_TASK_FINISHED', '已终态任务 cancel → CAPABILITY_TASK_FINISHED');
  }

  console.log('## 7. 守卫（睡眠/非 main/自选意图）+ paint-center 只读状态 + 统一作品库');
  {
    const e = await mkEnv('guards');
    await e.svc.probe({ adapterId: LOCAL });
    const sleepRes = await run(e.svc, 'image', { prompt: '睡着了不该画' }, { waitMs: 0, ctx: { scope: 'main', session: 'sess-s6-local', origin: 'owner', guards: { lifeSleeping: true } } });
    ok(sleepRes.ok === false && sleepRes.error.code === 'CAPABILITY_DENIED_SLEEPING', '睡眠总闸 → CAPABILITY_DENIED_SLEEPING');
    const petRes = await e.svc.invoke('run', { action: 'run', capability: 'image', adapter: LOCAL, params: { prompt: 'x' } }, { scope: 'pet', session: 's' });
    ok(petRes.ok === false && petRes.error.code === 'CAPABILITY_DENIED_SCOPE', '非 main → CAPABILITY_DENIED_SCOPE');
    const selfRes = await run(e.svc, 'image', { prompt: '自选不该画' }, { waitMs: 0, ctx: { scope: 'main', session: 'sess-s6-local', origin: 'spontaneous', guards: { selfWorkActive: true } } });
    ok(selfRes.ok === false && selfRes.error.code === 'CAPABILITY_DENIED_SCOPE', '自选回合未放行 → CAPABILITY_DENIED_SCOPE');
    eq(e.gw.calls.generate, 0, '守卫拒绝均零出图请求');
    // 本地免费：非主人来源（external）仍可用（不需要付费授权）
    const ext = await run(e.svc, 'image', { prompt: '外部来源的本地免费画' }, { ctx: { scope: 'main', session: 'sess-ext', origin: 'external' } });
    ok(ext.ok === true && ext.status === 'succeeded', '本地免费适配器不受付费来源限制（external 可走）');
    eq(ext.trace && ext.trace.origin, 'external', 'trace.origin 如实记录 external');

    const center = createPaintCenter({ capabilityService: e.svc, dataHome: e.dataHome, now: Date.now, declared: PAINT_DECLARED_SOURCES });
    const st = await center.status();
    ok(st.ok === true && Array.isArray(st.lanes) && st.lanes.length === 2, 'paint-center.status 返回 image/video 两条能力线');
    const laneImage = st.lanes.find((l) => l.id === 'image'); const laneVideo = st.lanes.find((l) => l.id === 'video');
    const ai = laneImage.adapters.find((a) => a.id === LOCAL);
    ok(ai && ai.health.state === 'ready' && ai.billable === false && ai.price.unit === 'request' && ai.models.includes('paint-image-auto'), '状态：本地图片适配器 ready/免费/模型表');
    ok(laneImage.declared.some((d) => d.id === 'dsh.imagegen.muzeai' && d.state === 'unconfigured' && d.code === 'PRICE_UNKNOWN'), '状态：DSH MuzeAI 生图如实列为未注册候选（PRICE_UNKNOWN）');
    ok(laneVideo.declared.some((d) => d.id === 'cloud.volcengine.seedance' && d.state === 'unconfigured'), '状态：火山 Seedance 备选如实 unconfigured');
    ok(st.budget && typeof st.budget.dayUsedMicros === 'number' && st.budget.capsSet === false && st.budget.limits.dailyMicros === 0, '状态：三档额度默认 0 / capsSet=false / 今日已用');
    ok(laneImage.today.succeeded >= 1 && laneImage.today.tasks >= 1, '状态：今日 image 用量计数 ≥1');
    ok(st.works && st.works.ok === true && st.works.items.some((w) => w.adapter === LOCAL && w.kind === 'image'), '状态：统一作品库含本地来源成品');
    ok(!/sk-[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9]/i.test(JSON.stringify(st)), 'paint-center 状态无密钥样式串');
    ok(!JSON.stringify(st).includes('一只橘猫'), 'paint-center 状态不含提示词正文');
  }

  console.log('## 8. 四路来源之「云端 fake」：注入的 cloud fake 适配器经内核额度闸执行并进同一作品库/状态（虚构测试价，零真实网络）');
  {
    const { paidImageManifest } = await import('./fixtures/capabilities/fake-adapters.mjs');
    const { storeArtifact } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-media.js');
    const e = await mkEnv('cloudfake');
    const cloudManifest = paidImageManifest();   // origin:'cloud'、billable:true、unit:'image'、虚构价 200000 微元/张（仅 fixture）
    let cloudExecutions = 0;
    const cloudHooks = {
      health: async () => ({ state: 'ready', reasons: [] }),
      estimate: async () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 200000 }),
      execute: async (hookCtx) => {
        cloudExecutions += 1;
        const dir = path.join(e.root, 'cloud-tmp'); fs.mkdirSync(dir, { recursive: true });
        const src = path.join(dir, `fake-cloud-${cloudExecutions}.png`); fs.writeFileSync(src, fakePng(96, 64));
        const ref = storeArtifact({ dataHome: e.dataHome, workspaceRoot: e.workspaceRoot, srcPath: src, kind: 'image', mime: 'image/png', ext: '.png', width: 96, height: 64, source: 'cloud.fake.image', originTaskId: `prov-cloud-${cloudExecutions}`, provenance: { adapter: 'cloud.fake.image', model: 'fake-image-1', taskId: hookCtx.taskId }, prefix: 'paint-image', now: Date.now });
        return { media: [ref] };
      },
      settle: async () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000, unverified: false }),
    };
    // 另建一个同时带本地真实适配器与云端 fake 的服务（同一 dataHome 共用账本/媒体索引）。
    const hooks2 = createPaintHooks({ repoRoot: ROOT, dataHome: e.dataHome, workspaceRoot: e.workspaceRoot, env: { ...process.env, GENZAI_WORKSPACE_ROOT: e.workspaceRoot }, now: Date.now, getConfig: () => ({ subsystems: { paint: e.paintConfig } }), getPaint: () => e.paintSvc, ctx: { get: () => null }, credentialPresence: async () => false, pollThrottleMs: 0 });
    const svc2 = createCapabilityService({ dataHome: e.dataHome, adapters: [{ manifest: localManifest, hooks: hooks2[LOCAL] }, { manifest: cloudManifest, hooks: cloudHooks }], rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 30000, now: Date.now, pluginLog: () => {}, version: 'test-s6-cloudfake', credentialPresence: async () => true, resolveSecret: async () => 'fake-fixture-value' });
    await svc2.ensureReady();
    await svc2.updateBudget({ action: 'set', limits: { perTaskMicros: 1000000, dailyMicros: 5000000, monthlyMicros: 50000000 }, paidAdapters: { 'cloud.fake.image': { enabled: true } } });
    // 显式指定云端 fake → 走额度闸 → 估算 200000 → hold → 执行 → settle → 入账
    const cloudRun = await svc2.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.image', params: { prompt: '云端假图' }, waitMs: WAIT }, CTX);
    ok(cloudRun.ok === true && cloudRun.status === 'succeeded' && cloudRun.adapter === 'cloud.fake.image' && cloudRun.trace?.origin === 'owner', 'cloud fake：owner 显式指定 + 已启用 + 额度足 → 成功', JSON.stringify(cloudRun.error || cloudRun.status));
    eq(cloudExecutions, 1, 'cloud fake execute 恰好 1 次');
    eq(cloudRun.usage?.estimatedCostMicros, 200000, 'cloud fake：按 fixture 价目估算 200000 微元');
    eq(cloudRun.usage?.settledCostMicros, 200000, 'cloud fake：结算 200000 微元入账');
    const cm = cloudRun.result?.media?.[0];
    ok(cm && cm.kind === 'image' && cm.width === 96 && cm.provenance.adapter === 'cloud.fake.image' && cm.provenance.model === 'fake-image-1', 'cloud fake：MediaRef 由适配器登记（provenance=cloud.fake.image/fake-image-1）');
    // 未指定 adapter → 仍默认本地免费（不会因为云端已启用/有额度就自动走云）
    const autoRun = await svc2.invoke('run', { action: 'run', capability: 'image', params: { prompt: '默认还是本地' }, waitMs: WAIT }, CTX);
    ok(autoRun.ok === true && autoRun.status === 'succeeded' && autoRun.adapter === LOCAL, '云端 fake 已启用时，未显式指定仍默认本地免费', String(autoRun.adapter));
    eq(cloudExecutions, 1, '自动路由没有调用云端 fake');
    // 非主人来源 → 云端 fake 付费拒绝零调用（本地仍可走）
    const extRun = await svc2.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.image', params: { prompt: '外部来源不能付费' }, waitMs: 0 }, { scope: 'main', session: 'sess-ext', origin: 'external' });
    ok(extRun.ok === false && extRun.error?.code === 'CAPABILITY_PAID_NOT_ALLOWED', 'cloud fake：非主人来源 → CAPABILITY_PAID_NOT_ALLOWED');
    eq(cloudExecutions, 1, '非主人来源零云端 execute');
    // 统一作品库/状态：本地 + 云端同表可溯源
    const works = pm.listUnifiedWorks({ dataHome: e.dataHome });
    const cw = works.items.find((it) => it.mediaId === cm?.mediaId);
    ok(cw && cw.adapter === 'cloud.fake.image' && cw.source === 'cloud.fake.image' && cw.originTaskId === 'prov-cloud-1' && cw.taskId === cloudRun.taskId, '统一作品库：cloud fake 来源与 originTaskId/adapter/model/taskId 可溯源');
    ok(works.items.some((it) => it.adapter === LOCAL) && works.items.some((it) => it.adapter === 'cloud.fake.image'), '同一统一作品库同时查到本地与云端（fake）来源');
    const center = createPaintCenter({ capabilityService: svc2, dataHome: e.dataHome, now: Date.now, declared: PAINT_DECLARED_SOURCES });
    const st = await center.status();
    const laneImage = st.lanes.find((l) => l.id === 'image');
    const cloudCard = laneImage.adapters.find((x) => x.id === 'cloud.fake.image');
    ok(cloudCard && cloudCard.billable === true && cloudCard.enabled === true && cloudCard.price.unit === 'image' && cloudCard.price.minUnitPriceMicros === 200000 && cloudCard.price.maxUnitPriceMicros === 200000, 'paint-center：cloud fake 以付费适配器列出（已启用/单位 image/价目 200000）');
    ok(laneImage.adapters.some((x) => x.id === LOCAL && x.billable === false), 'paint-center：同一能力线同时列本地免费与云端付费');
    eq(laneImage.today.settledMicros, 200000, 'paint-center：今日该能力线已结算 = 云端 fake 200000（本地免费 0）');
    eq(st.budget.dayUsedMicros, 200000, 'paint-center：额度当日已用 200000');
    ok(!JSON.stringify(st).includes('fake-fixture-value'), 'paint-center 状态不含凭据明文');
  }
} catch (error) {
  failures += 1;
  console.error('测试异常：', error && error.stack ? error.stack : error);
} finally {
  for (const d of tempDirs) rmTemp(d);
}

console.log(`\nP76-S6 local paint adapter: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
