// P38-R2：画画 broker（单队列/落盘/用量/重试/启动服务）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPaintService } from '../plugins/dsh-genzai-sim-agi/lib/paint-service.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }
function tick() { return new Promise((resolve) => setImmediate(resolve)); }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
// 只改 PNG 头里的宽高，用于“源图 512×512”的路径/扩图测试；不参与真实解码。
const PNG512 = Buffer.from(PNG);
PNG512.writeUInt32BE(512, 16);
PNG512.writeUInt32BE(512, 20);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-service-'));

function baseConfig(extra = {}) {
  return {
    subsystems: {
      paint: {
        gatewayUrl: 'http://127.0.0.1:8190',
        outputDir: path.join(tmp, 'out'),
        inboxDir: path.join(tmp, 'inbox'),
        launcherDir: path.join(tmp, 'launcher'),
        autoStart: false,
        timeoutMs: 5000,
        queueWaitMs: 2000,
        maxQueue: 3,
        autoRetry: true,
        retryMaxSide: 768,
        maxImageSide: 1024,
        defaultModels: { image: 'image-moss-image', edit: 'image-qwen21', upscale: 'image-esrgan-upscale' },
        ...extra,
      },
    },
  };
}

function mockGateway(overrides = {}) {
  const calls = { generate: 0, edit: 0, upscale: 0, health: 0, workflows: 0, free: 0, freeArgs: null };
  const gateway = {
    health: async () => { calls.health += 1; return { ok: true, comfy: { ok: true } }; },
    workflows: async () => {
      calls.workflows += 1;
      return [
        { id: 'image-moss-image', type: 'image', category: '', available: true, variants: [] },
        { id: 'image-qwen21', type: 'image', category: '', available: true, variants: ['t2i', 'edit', 'inpaint', 'outpaint', 'remove'] },
        { id: 'image-qwen21-angle', type: 'image', category: '', available: true, variants: ['scene', 'character'] },
        { id: 'image-esrgan-upscale', type: 'image', category: 'upscale', available: true, variants: [] },
      ];
    },
    generate: async () => {
      calls.generate += 1;
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 5 };
    },
    edit: async () => {
      calls.edit += 1;
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 6 };
    },
    upscale: async () => {
      calls.upscale += 1;
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 0 };
    },
    free: async (base, options) => {
      calls.free += 1;
      calls.freeArgs = { base, options };
      return { ok: true, status: 200, ms: 3 };
    },
    download: async () => ({ buffer: PNG, mime: 'image/png' }),
    ...overrides,
  };
  return { gateway, calls };
}

// P53-R11：假租约（记录 acquire/release/record，不写文件）。
function mockLease({ acquireResult = null } = {}) {
  const calls = [];
  return {
    calls,
    acquire: async (options) => {
      calls.push(['acquire', options]);
      if (acquireResult) return acquireResult;
      return { ok: true, lease: { id: 'lease-paint-1', kind: 'paint', pid: process.pid } };
    },
    release: async (lease) => { calls.push(['release', lease]); return { ok: true }; },
    record: (type, data) => { calls.push(['record', type, data]); },
  };
}

let caseNo = 0;
function serviceWith(gateway, config = baseConfig(), extra = {}) {
  caseNo += 1;
  const paint = config.subsystems.paint;
  const isolated = {
    ...config,
    subsystems: {
      paint: {
        ...paint,
        outputDir: path.join(tmp, 'out', String(caseNo)),
        inboxDir: path.join(tmp, 'inbox', String(caseNo)),
      },
    },
  };
  return createPaintService({
    stateDir: path.join(tmp, 'state', String(caseNo)),
    getConfig: () => isolated,
    currentCharacter: () => ({ name: '测试' }),
    gateway,
    pluginLog: () => {},
    sleep: async () => {},
    startTimeoutMs: 100,
    startPollMs: 1,
    ...extra,
  });
}

try {
  // 1) 文生图 → 落盘 + sidecar + 用量 + 租约（先起服务，后拿租约，finally 释放）
  {
    const { gateway, calls } = mockGateway();
    const order = [];
    const baseHealth = gateway.health;
    gateway.health = async (...args) => { order.push('health'); return baseHealth(...args); };
    const gpuLease = mockLease();
    const baseAcquire = gpuLease.acquire;
    gpuLease.acquire = async (options) => { order.push('acquire'); return baseAcquire(options); };
    const service = serviceWith(gateway, baseConfig(), { gpuLease });
    const result = await service.generate({ kind: 'image', prompt: '一只猫', size: '512x512', count: 1 });
    ok(result.ok === true && result.files.length === 1, '文生图成功');
    ok(fs.existsSync(result.files[0].path), '成片落盘');
    ok(fs.existsSync(`${result.files[0].path}.json`), '成片 sidecar');
    const sidecar = JSON.parse(fs.readFileSync(`${result.files[0].path}.json`, 'utf8'));
    ok(sidecar.kind === 'image' && sidecar.model === 'image-moss-image' && sidecar.prompt === '一只猫', 'sidecar 字段');
    ok(service.usage().total.jobs === 1 && service.usage().total.ok === 1, '用量记录');
    ok(service.listOutputs(5).length === 1, '最近成片');
    ok(calls.generate === 1 && calls.workflows === 1, '网关调用次数');
    ok(order.join(',') === 'health,acquire', `租约不包住网关启动，实际 ${order.join(',')}`);
    const acquireCall = gpuLease.calls.find((call) => call[0] === 'acquire');
    ok(acquireCall?.[1]?.kind === 'paint', '画画申请 paint 租约');
    ok(acquireCall?.[1]?.waitMs === 90000, '画画等待上限 90s');
    ok(acquireCall?.[1]?.ttlMs >= 5000 + 60000, '画画 TTL = 任务超时 + 60s');
    ok(gpuLease.calls.some((call) => call[0] === 'release'), '完成后释放租约');
    service.dispose();
  }

  // 1b) MCP/页面用 text2img 别名，内部必须等同 image（不能掉进放大分支）
  {
    const { gateway } = mockGateway();
    const service = serviceWith(gateway);
    const alias = await service.generate({ kind: 'text2img', prompt: '别名', size: '512x512' });
    ok(alias.ok === true && alias.kind === 'image', 'text2img 等同 image');
    service.dispose();
  }

  // 2) 第二张序号递增
  {
    const { gateway } = mockGateway();
    const service = serviceWith(gateway);
    const a = await service.generate({ kind: 'image', prompt: 'a' });
    const b = await service.generate({ kind: 'image', prompt: 'b' });
    ok(path.basename(a.files[0].path) === '测试_001.png', '第一张 001');
    ok(path.basename(b.files[0].path) === '测试_002.png', '第二张 002');
    service.dispose();
  }

  // 3) 改图/放大
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway);
    const edit = await service.generate({ kind: 'edit', prompt: '改赛博', images: [{ buffer: PNG, mime: 'image/png' }] });
    ok(edit.ok === true && calls.edit === 1, '改图调用');
    const up = await service.generate({ kind: 'upscale', images: [{ buffer: PNG, mime: 'image/png' }], scale: 2 });
    ok(up.ok === true && calls.upscale === 1, '放大调用');
    service.dispose();
  }

  // 3b) 新画法：重绘/扩图/移除/角度 + sidecar v2 + 风格
  {
    const { gateway, calls } = mockGateway();
    const edits = [];
    let genArgs = null;
    gateway.edit = async (_base, args) => {
      edits.push(args);
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 9 };
    };
    gateway.generate = async (_base, args) => {
      genArgs = args;
      calls.generate += 1;
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 9 };
    };
    const service = serviceWith(gateway);
    const source = { buffer: PNG512, mime: 'image/png' };
    const mask = { buffer: PNG512, mime: 'image/png' };

    const inp = await service.generate({ kind: 'inpaint', prompt: '补星星', images: [source], mask });
    ok(inp.ok === true && edits.at(-1).mode === 'inpaint' && edits.at(-1).images.length === 2, '重绘：2 张图 + mode');
    const side = JSON.parse(fs.readFileSync(`${inp.files[0].path}.json`, 'utf8'));
    ok(side.version === 2 && side.mediaType === 'image' && side.kind === 'inpaint', 'sidecar v2：重绘');
    ok(side.inputs.some((item) => item.role === 'mask') && side.inputs.some((item) => item.role === 'source'), 'sidecar v2：输入角色');

    const out = await service.generate({ kind: 'outpaint', prompt: '向右扩', images: [source], outpaint: { right: 16 } });
    ok(out.ok === true && edits.at(-1).mode === 'outpaint' && edits.at(-1).params.right === 16, '扩图：四方向参数');
    ok(edits.at(-1).params.megapixels > 0, '扩图：megapixels 传给网关');

    const rem = await service.generate({ kind: 'remove', prompt: '移除', images: [source], mask });
    ok(rem.ok === true && edits.at(-1).mode === 'remove', '移除：mode');

    const ang = await service.generate({
      kind: 'angle', images: [source], angle: { horizontal: 45, pitch: 5, distance: 6, mode: 'character' },
    });
    ok(ang.ok === true && edits.at(-1).model === 'image-qwen21-angle', '角度：选隐藏工作流');
    ok(edits.at(-1).mode === 'character' && edits.at(-1).params.horizontalAngle === 45, '角度：模式/滑杆参数');

    const styled = await service.generate({ kind: 'image', prompt: '一只猫', style: 'watercolor' });
    ok(styled.ok === true && /watercolor/.test(genArgs.prompt) && /photo/.test(genArgs.negative), '风格拼进生成请求');
    const styleSide = JSON.parse(fs.readFileSync(`${styled.files[0].path}.json`, 'utf8'));
    ok(styleSide.style === 'watercolor', 'sidecar 记风格 id');

    let maskErr = null;
    try { await service.generate({ kind: 'inpaint', prompt: 'x', images: [source] }); } catch (e) { maskErr = e; }
    ok(maskErr?.code === 'PAINT_MASK_REQUIRED', '重绘缺蒙版给 PAINT_MASK_REQUIRED');

    let kindErr = null;
    try { await service.generate({ kind: '3d', prompt: 'x' }); } catch (e) { kindErr = e; }
    ok(kindErr?.code === 'PAINT_KIND_UNKNOWN', '未知类型给 PAINT_KIND_UNKNOWN');

    service.dispose();
  }

  // 4) OOM：先 POST ComfyUI /free 再降档重试一次；租约仍释放
  {
    const { gateway, calls } = mockGateway();
    const gpuLease = mockLease();
    let attempt = 0;
    gateway.generate = async (_base, args) => {
      attempt += 1;
      if (attempt === 1) {
        const error = new Error('CUDA out of memory');
        error.code = 'PAINT_OOM';
        throw error;
      }
      const maxSide = Math.max(...String(args.size).split('x').map(Number));
      ok(maxSide <= 768, '重试降档到 768');
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 1 };
    };
    const service = serviceWith(gateway, baseConfig(), { gpuLease });
    const result = await service.generate({ kind: 'image', prompt: '重试', size: '1024x1024' });
    ok(result.ok === true && attempt === 2, 'OOM 重试成功');
    ok(calls.free === 1, 'OOM 调用一次 ComfyUI /free');
    ok(String(calls.freeArgs?.base || '').startsWith('http://127.0.0.1:8188'), '/free 打 ComfyUI 地址');
    ok(gpuLease.calls.some((call) => call[0] === 'record' && call[1] === 'oom'), '记 oom 事件');
    ok(gpuLease.calls.some((call) => call[0] === 'record' && call[1] === 'free'), '记 free 事件');
    ok(gpuLease.calls.some((call) => call[0] === 'release'), '重试成功仍释放租约');
    ok(service.usage().total.jobs === 1 && service.usage().total.ok === 1, '重试只记一次用量');
    service.dispose();
  }

  // 4b) 等不到租约 → PAINT_GPU_BUSY，不碰网关；不释放别人的租约
  {
    const { gateway, calls } = mockGateway();
    const gpuLease = mockLease({
      acquireResult: { ok: false, code: 'GPU_BUSY', error: '显存被 voice 占着', hint: '等它跑完再试', holder: { kind: 'voice' } },
    });
    const service = serviceWith(gateway, baseConfig(), { gpuLease });
    let error = null;
    try { await service.generate({ kind: 'image', prompt: 'x' }); } catch (e) { error = e; }
    ok(error?.code === 'PAINT_GPU_BUSY', '租约等不到给 PAINT_GPU_BUSY');
    ok(error?.hint.includes('等它跑完'), 'PAINT_GPU_BUSY 带 hint');
    ok(calls.generate === 0, '没拿到租约不调生成');
    ok(!gpuLease.calls.some((call) => call[0] === 'release'), '没拿到租约不释放');
    service.dispose();
  }

  // 4c) 失败/异常也释放租约
  {
    const { gateway } = mockGateway();
    gateway.generate = async () => { throw Object.assign(new Error('缺少模型'), { code: 'PAINT_MISSING_MODEL', hint: '去装模型' }); };
    const gpuLease = mockLease();
    const service = serviceWith(gateway, baseConfig(), { gpuLease });
    let error = null;
    try { await service.generate({ kind: 'image', prompt: 'x' }); } catch (e) { error = e; }
    ok(error?.code === 'PAINT_MISSING_MODEL', '失败保持原 code');
    ok(gpuLease.calls.some((call) => call[0] === 'release'), '失败路径 finally 释放租约');
    service.dispose();
  }

  // 5) autoStart=false、服务没开 → 明确错误
  {
    const { gateway } = mockGateway({
      health: async () => ({ ok: false, comfy: { ok: false }, code: 'PAINT_GATEWAY_DOWN' }),
    });
    const service = serviceWith(gateway);
    let error = null;
    try { await service.generate({ kind: 'image', prompt: 'x' }); } catch (e) { error = e; }
    ok(error?.code === 'PAINT_SERVICE_DOWN', '服务没开给 PAINT_SERVICE_DOWN');
    service.dispose();
  }

  // 5b) 网关在、ComfyUI 不在 → 不再拖到 PAINT_START_TIMEOUT
  {
    const { gateway } = mockGateway({
      health: async () => ({ ok: true, comfy: { ok: false }, code: 'PAINT_COMFY_DOWN' }),
    });
    const service = serviceWith(gateway);
    let error = null;
    try { await service.generate({ kind: 'image', prompt: 'x' }); } catch (e) { error = e; }
    ok(error?.code === 'PAINT_COMFY_DOWN', '网关在/ComfyUI 不在给 PAINT_COMFY_DOWN');
    service.dispose();
  }

  // 6) 启动器缺失 → 明确错误
  {
    const { gateway } = mockGateway({
      health: async () => ({ ok: false, comfy: { ok: false }, code: 'PAINT_GATEWAY_DOWN' }),
    });
    const service = serviceWith(gateway, baseConfig({ autoStart: true }));
    let error = null;
    try { await service.startService(); } catch (e) { error = e; }
    ok(error?.code === 'PAINT_LAUNCHER_MISSING', '启动器缺失给 PAINT_LAUNCHER_MISSING');
    service.dispose();
  }

  // 7) 启动器存在 → spawn 一次并等 health
  {
    const launcherDir = path.join(tmp, 'launcher-ok');
    fs.mkdirSync(path.join(launcherDir, 'launcher'), { recursive: true });
    fs.writeFileSync(path.join(launcherDir, 'launcher', 'start.mjs'), '// fake\n');
    let spawns = 0;
    let healthCalls = 0;
    const { gateway } = mockGateway({
      health: async () => {
        healthCalls += 1;
        return healthCalls <= 1
          ? { ok: false, comfy: { ok: false }, code: 'PAINT_GATEWAY_DOWN' }
          : { ok: true, comfy: { ok: true } };
      },
    });
    const service = serviceWith(gateway, baseConfig({ autoStart: true, launcherDir }), {
      spawnImpl: () => { spawns += 1; return { unref() {} }; },
    });
    const started = await service.startService();
    ok(started.ok === true && started.started === true && spawns === 1, '启动器 spawn + health 等成功');
    service.dispose();
  }

  // 8) 单队列：第二张等第一张
  {
    const { gateway } = mockGateway();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let first = true;
    gateway.generate = async () => {
      if (first) { first = false; await gate; }
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 1 };
    };
    const service = serviceWith(gateway);
    const a = service.generate({ kind: 'image', prompt: 'a' });
    await tick();
    const b = service.generate({ kind: 'image', prompt: 'b' });
    await tick();
    ok(service.queue().running != null && service.queue().pending === 1, '单队列：一跑一排');
    release();
    const [ra, rb] = await Promise.all([a, b]);
    ok(ra.ok === true && rb.ok === true, '两张都完成');
    service.dispose();
  }

  // 9) 状态
  {
    const { gateway } = mockGateway();
    const service = serviceWith(gateway);
    const status = await service.status({ force: true });
    ok(status.ok === true && status.service.workflows.available === 4, '状态：可用工作流');
    ok(Array.isArray(status.outputs) && Array.isArray(status.references), '状态：最近成片/参考图');
    service.dispose();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-paint-service：${pass} 项通过`);
