// P43-R3：视频（异步任务/进度/首帧/落盘/重试/失败）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPaintService } from '../plugins/dsh-genzai-sim-agi/lib/paint-service.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const MP4 = Buffer.from('fake-mp4-for-test-only');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-video-'));

function baseConfig() {
  return {
    subsystems: {
      paint: {
        enabled: true,
        gatewayUrl: 'http://127.0.0.1:8190',
        comfyUrl: 'http://127.0.0.1:8188',
        launcherDir: path.join(tmp, 'launcher'),
        outputDir: path.join(tmp, 'out'),
        inboxDir: path.join(tmp, 'inbox'),
        autoStart: false,
        timeoutMs: 5000,
        queueWaitMs: 2000,
        maxQueue: 3,
        maxReferenceImages: 4,
        maxImageSide: 1024,
        autoRetry: true,
        retryMaxSide: 768,
        // P43-R5：视频上限是配置项（默认 3 秒/480p）；这组用到 5 秒，显式放宽。
        videoMaxSeconds: 5,
        videoMaxSide: 480,
        defaultModels: { image: 'image-qwen21', edit: 'image-qwen21', upscale: 'image-esrgan-upscale' },
      },
    },
  };
}

function mockGateway(overrides = {}) {
  const calls = { generate: 0, create: 0, get: 0, download: 0 };
  const gateway = {
    health: async () => ({ ok: true, comfy: { ok: true }, version: 'v-test' }),
    workflows: async () => [
      { id: 'image-qwen21', type: 'image', category: '', available: true, variants: ['t2i', 'edit'] },
      { id: 'video-wan22-t2v', type: 'video', category: '', available: true, variants: [] },
    ],
    generate: async () => {
      calls.generate += 1;
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 11 };
    },
    edit: async () => ({ files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 12 }),
    upscale: async () => ({ files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 0 }),
    download: async () => ({ buffer: PNG, mime: 'image/png' }),
    createVideo: async (_base, args) => {
      calls.create += 1;
      calls.createArgs = args;
      return { id: 'v1', status: 'queued', progress: 0, steps: null, url: '', error: '' };
    },
    getVideo: async () => {
      calls.get += 1;
      return calls.get < 2
        ? { id: 'v1', status: 'running', progress: 0.05, steps: { step: 1, total: 20 }, url: '', error: '' }
        : { id: 'v1', status: 'completed', progress: 1, steps: { step: 20, total: 20 }, url: '', error: '' };
    },
    downloadVideo: async () => {
      calls.download += 1;
      return { buffer: MP4, mime: 'video/mp4' };
    },
    ...overrides,
  };
  return { gateway, calls };
}

let caseNo = 0;
function serviceWith(gateway, config = baseConfig()) {
  caseNo += 1;
  return createPaintService({
    stateDir: path.join(tmp, 'state', String(caseNo)),
    getConfig: () => config,
    currentCharacter: () => ({ name: '测试' }),
    gateway,
    pluginLog: () => {},
    sleep: async () => {},
    startTimeoutMs: 100,
    startPollMs: 1,
  });
}

try {
  // 1) 图生视频：异步轮询 + 落盘 + sidecar
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway);
    const result = await service.generate({
      kind: 'video', prompt: '鲸鱼抬头看星星', images: [{ buffer: PNG, mime: 'image/png' }],
      seconds: 2, size: '832x480', commandId: 'v-cmd-1',
    });
    ok(result.ok === true && result.mediaType === 'video', '视频成功');
    ok(calls.create === 1 && calls.get >= 2 && calls.download === 1, '异步：创建/轮询/下载');
    ok(calls.createArgs.seconds === 2 && calls.createArgs.size === '832x480', '秒数/尺寸透传');
    ok(calls.createArgs.image != null, '图生视频带首帧');
    ok(result.files[0].path.endsWith('.mp4'), '成片 .mp4');
    ok(fs.existsSync(result.files[0].path), '视频落盘');
    const side = JSON.parse(fs.readFileSync(`${result.files[0].path}.json`, 'utf8'));
    ok(side.mediaType === 'video' && side.kind === 'video' && side.mime === 'video/mp4', 'sidecar：视频');
    ok(side.inputs.some((item) => item.role === 'firstFrame'), 'sidecar：首帧来源');
    ok(calls.generate === 0, '有首帧时不额外生成图');
    service.dispose();
  }

  // 2) 文生视频：没图先自动出首帧，再动画
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway);
    const result = await service.generate({ kind: 'video', prompt: '雪地鲸鱼', seconds: 3, size: '832x480' });
    ok(result.ok === true && calls.generate === 1, '没图时自动出首帧');
    ok(calls.createArgs.image != null, '自动首帧传给视频工作流');
    const side = JSON.parse(fs.readFileSync(`${result.files[0].path}.json`, 'utf8'));
    ok(side.inputs.some((item) => item.role === 'firstFrame' && String(item.path).endsWith('.png')), '首帧落盘并记入 inputs');
    service.dispose();
  }

  // 3) 任务失败 → PAINT_VIDEO_FAILED
  {
    const { gateway } = mockGateway({
      getVideo: async () => ({ id: 'v1', status: 'failed', progress: 1, steps: null, url: '', error: 'CUDA out of memory' }),
    });
    const service = serviceWith(gateway);
    let error = null;
    try { await service.generate({ kind: 'video', prompt: 'x', images: [{ buffer: PNG, mime: 'image/png' }] }); } catch (e) { error = e; }
    ok(error?.code === 'PAINT_VIDEO_FAILED', '失败任务给 PAINT_VIDEO_FAILED');
    service.dispose();
  }

  // 4) OOM 降档重试：360p / 2 秒
  {
    let attempt = 0;
    let retryArgs = null;
    const { gateway } = mockGateway();
    gateway.createVideo = async (_base, args) => {
      attempt += 1;
      if (attempt === 1) {
        const error = new Error('CUDA out of memory');
        error.code = 'PAINT_OOM';
        throw error;
      }
      retryArgs = args;
      return { id: 'v2', status: 'queued', progress: 0, steps: null, url: '', error: '' };
    };
    gateway.getVideo = async () => ({ id: 'v2', status: 'completed', progress: 1, steps: { step: 20, total: 20 }, url: '', error: '' });
    const service = serviceWith(gateway);
    const result = await service.generate({ kind: 'video', prompt: 'x', images: [{ buffer: PNG, mime: 'image/png' }], seconds: 5, size: '832x480' });
    ok(result.ok === true && attempt === 2, '视频 OOM 重试一次');
    ok(retryArgs?.size === '640x360' && retryArgs?.seconds === 2, '视频 OOM 降 360p/2 秒');
    service.dispose();
  }

  // 5) 视频生成器缺失 → 明确错误
  {
    const { gateway } = mockGateway({ createVideo: undefined });
    const service = serviceWith(gateway);
    let error = null;
    try { await service.generate({ kind: 'video', prompt: 'x', images: [{ buffer: PNG, mime: 'image/png' }] }); } catch (e) { error = e; }
    ok(error != null, '视频网关缺失给错误');
    service.dispose();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-paint-video：${pass} 项通过`);
