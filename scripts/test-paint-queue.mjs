// P43-R5：统一队列/任务记录/幂等 key/自动放大/重启恢复/取消排队（mock 网关）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPaintService } from '../plugins/dsh-genzai-sim-agi/lib/paint-service.js';
import { paintJobKey, recoverPaintJobs } from '../src/paint-jobs.js';
import { normalizePaintCommand } from '../src/paint-media.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }
function tick() { return new Promise((resolve) => setImmediate(resolve)); }
async function ticks(n = 3) { for (let i = 0; i < n; i += 1) await tick(); }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const MP4 = Buffer.from('fake-mp4-for-test-only');
const FLAC = Buffer.from('fake-flac-for-test-only');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-queue-'));

function basePaint() {
  return {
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
    defaultModels: { image: 'image-qwen21', edit: 'image-qwen21', upscale: 'image-esrgan-upscale' },
  };
}

function mockGateway(overrides = {}) {
  const calls = { generate: 0, edit: 0, upscale: 0, song: 0, createVideo: 0, getVideo: 0 };
  const gateway = {
    health: async () => ({ ok: true, comfy: { ok: true }, version: 'v-test' }),
    workflows: async () => [
      { id: 'image-qwen21', type: 'image', category: '', available: true, variants: ['t2i', 'edit'] },
      { id: 'image-esrgan-upscale', type: 'image', category: 'upscale', available: true, variants: [] },
      { id: 'video-wan22-t2v', type: 'video', category: '', available: true, variants: [] },
    ],
    generate: async (_base, args) => {
      calls.generate += 1;
      calls.lastGenerate = args;
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 3 };
    },
    edit: async () => ({ files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 4 }),
    upscale: async (_base, args) => {
      calls.upscale += 1;
      calls.lastUpscale = args;
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 0 };
    },
    download: async () => ({ buffer: PNG, mime: 'image/png' }),
    createVideo: async (_base, args) => {
      calls.createVideo += 1;
      calls.lastVideo = args;
      return { id: 'v1', status: 'queued', progress: 0, steps: null, url: '', error: '' };
    },
    getVideo: async () => {
      calls.getVideo += 1;
      return { id: 'v1', status: 'completed', progress: 1, steps: { step: 8, total: 8 }, url: '', error: '' };
    },
    downloadVideo: async () => ({ buffer: MP4, mime: 'video/mp4' }),
    song: async (_base, args) => {
      calls.song += 1;
      calls.lastSong = args;
      return { buffer: FLAC, mime: 'audio/flac' };
    },
    ...overrides,
  };
  return { gateway, calls };
}

let caseNo = 0;
function serviceWith(gateway, configExtra = {}, serviceExtra = {}) {
  caseNo += 1;
  const config = {
    subsystems: {
      paint: {
        ...basePaint(),
        outputDir: path.join(tmp, 'out', String(caseNo)),
        inboxDir: path.join(tmp, 'inbox', String(caseNo)),
        ...configExtra,
      },
    },
  };
  const stateDir = path.join(tmp, 'state', String(caseNo));
  const service = createPaintService({
    stateDir,
    getConfig: () => config,
    currentCharacter: () => ({ name: '测试' }),
    gateway,
    pluginLog: () => {},
    sleep: async () => {},
    startTimeoutMs: 100,
    startPollMs: 1,
    ...serviceExtra,
  });
  service.__stateDir = stateDir;
  return service;
}

try {
  // 1) 纯逻辑：幂等 key / 重启恢复 / 命令归一
  {
    ok(paintJobKey({ commandId: 'c1', kind: 'image', prompt: '猫' })
      === paintJobKey({ commandId: 'c1', kind: 'image', prompt: '猫' }), '幂等 key：同参数稳定');
    ok(paintJobKey({ commandId: 'c1', kind: 'image', prompt: '猫' })
      !== paintJobKey({ commandId: 'c1', kind: 'image', prompt: '狗' }), '幂等 key：提示词变了');
    ok(paintJobKey({ commandId: 'c1', kind: 'image', prompt: '猫', seed: 1 })
      !== paintJobKey({ commandId: 'c1', kind: 'image', prompt: '猫', seed: 2 }), '幂等 key：seed 变了');
    ok(paintJobKey({ commandId: 'c1', kind: 'video', prompt: '水' })
      !== paintJobKey({ commandId: 'c1', kind: 'image', prompt: '水' }), '幂等 key：kind 变了');
    ok(paintJobKey({ kind: 'image', prompt: '猫' }) === '', '没有 commandId 不做幂等');

    const recovered = recoverPaintJobs([
      { id: 'a', kind: 'image', status: 'queued' },
      { id: 'b', kind: 'video', status: 'running' },
      { id: 'c', kind: 'music', status: 'done' },
      { id: 'd', kind: 'image', status: 'failed' },
    ]);
    ok(recovered.interrupted === 2, '恢复：2 个未完成');
    ok(recovered.items[0].status === 'interrupted' && recovered.items[1].status === 'interrupted',
      '恢复：queued/running → interrupted');
    ok(recovered.items[2].status === 'done' && recovered.items[3].status === 'failed', '恢复：终态不动');

    ok(normalizePaintCommand({ kind: 'video' }).kind === 'video', '命令：视频');
    ok(normalizePaintCommand({ media: 'audio' }).kind === 'music', '命令：audio → 音乐');
    ok(normalizePaintCommand({ kind: 'video', media: 'video/mp4' }).mediaType === 'video', '命令：video/mp4 mime');
    ok(normalizePaintCommand({ kind: 'inpaint' }).mediaType === 'image', '命令：重绘仍是图片');
    ok(normalizePaintCommand({ kind: '3d' }).code === 'PAINT_MEDIA_UNSUPPORTED', '命令：3D 拒收');
    ok(normalizePaintCommand({ kind: 'image', media: 'video' }).code === 'PAINT_KIND_MISMATCH',
      '命令：media/kind 对不上');
    ok(normalizePaintCommand({ kind: 'nope' }).code === 'PAINT_KIND_UNKNOWN', '命令：未知 kind');
  }

  // 2) 混合媒体单队列 + jobs.json（最近 100 条）+ usage 按 media/kind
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
    const image = service.generate({ kind: 'image', prompt: '一只猫', size: '512x512' });
    await ticks();
    const music = service.generate({ kind: 'music', prompt: 'piano', duration: 30 });
    await ticks();
    const snapshot = service.queue();
    ok(snapshot.running?.kind === 'image' && snapshot.running?.mediaType === 'image', '队列：图片在跑');
    ok(snapshot.pending === 1 && snapshot.pendingItems[0]?.kind === 'music', '队列：音乐在排');
    ok(typeof snapshot.running?.elapsedMs === 'number', '队列：运行中有已用时');
    const onDisk = JSON.parse(fs.readFileSync(path.join(service._paintDir, 'jobs.json'), 'utf8'));
    ok(onDisk.version === 2 && onDisk.items.length === 2, 'jobs.json：version 2 / 两条');
    ok(onDisk.items.some((item) => item.status === 'running') && onDisk.items.some((item) => item.status === 'queued'),
      'jobs.json：running + queued 都落盘');
    release();
    const [imageResult, musicResult] = await Promise.all([image, music]);
    ok(imageResult.ok === true && musicResult.ok === true, '两种媒体都完成');
    ok(service.jobs(10).filter((item) => item.status === 'done').length === 2, '任务列表两条都 done');
    const usage = service.usage();
    ok(usage.byMedia.image?.jobs === 1 && usage.byMedia.music?.jobs === 1, '用量按 media 分开');
    ok(usage.byKind.image?.jobs === 1 && usage.byKind.music?.jobs === 1, '用量按 kind 分开');
    ok(usage.total.jobs === 2 && usage.total.ok === 2, '用量总数');
    service.dispose();
  }

  // 3) 取消排队中的任务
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
    const running = service.generate({ kind: 'image', prompt: 'a' });
    await ticks();
    const queued = service.generate({ kind: 'music', prompt: 'piano', duration: 30 });
    await ticks();
    const id = service.queue().pendingItems[0].id;
    const cancelled = service.cancel(id);
    ok(cancelled.ok === true && cancelled.status === 'cancelled', '取消排队中的任务');
    let error = null;
    try { await queued; } catch (caught) { error = caught; }
    ok(error?.code === 'PAINT_CANCELLED', '被取消的任务给 PAINT_CANCELLED');
    ok(service.jobs(10).some((item) => item.id === id && item.status === 'cancelled'), '任务记录标 cancelled');
    release();
    const done = await running;
    ok(done.ok === true, '取消别的任务不影响在跑的');
    service.dispose();
  }

  // 4) 运行中只能标放弃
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
    const resultPromise = service.generate({ kind: 'image', prompt: 'a' });
    await ticks();
    const id = service.queue().running.id;
    let error = null;
    try { service.cancel(id); } catch (caught) { error = caught; }
    ok(error?.code === 'PAINT_JOB_RUNNING', '运行中不能取消');
    const abandoned = service.abandon(id);
    ok(abandoned.ok === true && abandoned.abandoned === true, '运行中可以标放弃');
    ok(service.queue().running.abandoned === true, '队列里能看到放弃标记');
    release();
    const result = await resultPromise;
    ok(result.ok === true, '放弃后仍跑完并落盘');
    const row = service.jobs(10).find((item) => item.id === id);
    ok(row?.status === 'done' && row.abandoned === true, '放弃的任务记录 done + abandoned');
    service.dispose();
  }

  // 5) 排队上限
  {
    const { gateway } = mockGateway();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let first = true;
    gateway.generate = async () => {
      if (first) { first = false; await gate; }
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 1 };
    };
    const service = serviceWith(gateway, { maxQueue: 1 });
    const running = service.generate({ kind: 'image', prompt: 'a' });
    await ticks();
    const queued = service.generate({ kind: 'image', prompt: 'b' });
    await ticks();
    let error = null;
    try { await service.generate({ kind: 'image', prompt: 'c' }); } catch (caught) { error = caught; }
    ok(error?.code === 'PAINT_QUEUE_FULL', '超过排队上限给 PAINT_QUEUE_FULL');
    release();
    await Promise.all([running, queued]);
    service.dispose();
  }

  // 6) 幂等：同 commandId + 参数直接回原产物
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway);
    const first = await service.generate({
      kind: 'image', prompt: '一只猫', size: '512x512', seed: 7, commandId: 'cmd-1',
    });
    ok(first.ok === true && first.cached !== true, '首次执行');
    const second = await service.generate({
      kind: 'image', prompt: '一只猫', size: '512x512', seed: 7, commandId: 'cmd-1',
    });
    ok(second.cached === true && second.jobId === first.jobId, '同命令回原任务 id');
    ok(second.files[0].path === first.files[0].path, '同命令回原成片');
    ok(calls.generate === 1, '同命令不重复出图');
    const third = await service.generate({
      kind: 'image', prompt: '一只猫', size: '512x512', seed: 8, commandId: 'cmd-1',
    });
    ok(third.cached !== true && calls.generate === 2, '参数变了重新出图');
    const musicFirst = await service.generate({ kind: 'music', prompt: 'piano', duration: 30, commandId: 'cmd-m' });
    const musicSecond = await service.generate({ kind: 'music', prompt: 'piano', duration: 30, commandId: 'cmd-m' });
    ok(musicFirst.mediaType === 'audio' && musicSecond.mediaType === 'audio' && musicSecond.cached === true,
      '音乐幂等回放仍标 audio');
    service.dispose();
  }

  // 7) 幂等：同一命令正在跑 → PAINT_BUSY，不重复出图
  {
    const { gateway, calls } = mockGateway();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let first = true;
    gateway.generate = async () => {
      if (first) { first = false; await gate; }
      calls.generate += 1;
      return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 1 };
    };
    const service = serviceWith(gateway);
    const running = service.generate({ kind: 'image', prompt: 'a', commandId: 'cmd-run' });
    await ticks();
    let error = null;
    try { await service.generate({ kind: 'image', prompt: 'a', commandId: 'cmd-run' }); } catch (caught) { error = caught; }
    ok(error?.code === 'PAINT_BUSY' && Number(error?.retryAfterMs) > 0, '同命令在跑给 PAINT_BUSY');
    release();
    const result = await running;
    ok(result.ok === true && calls.generate === 1, '在跑的同命令没有重复出图');
    service.dispose();
  }

  // 8) 自动放大：成功多一张、记 parentJobId
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway);
    const result = await service.generate({ kind: 'image', prompt: '放大我', size: '512x512', autoUpscale: true });
    ok(result.ok === true && result.files.length === 2, '自动放大：主图 + 放大图');
    ok(calls.upscale === 1, '自动放大只跑一次');
    ok(result.files[1]?.parentJobId === result.jobId, '放大图记 parentJobId');
    const side = JSON.parse(fs.readFileSync(`${result.files[1].path}.json`, 'utf8'));
    ok(side.kind === 'upscale' && side.params?.autoUpscale === true && side.parentJobId === result.jobId,
      '放大 sidecar：kind/params/parentJobId');
    const mainSide = JSON.parse(fs.readFileSync(`${result.files[0].path}.json`, 'utf8'));
    ok(!mainSide.warning, '主图 sidecar 没有 warning');
    service.dispose();
  }

  // 8b) autoUpscaleDefault 开 → 不传 autoUpscale 也放大
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway, { autoUpscaleDefault: true });
    const result = await service.generate({ kind: 'image', prompt: '默认放大', size: '512x512' });
    ok(result.files.length === 2 && calls.upscale === 1, '配置 autoUpscaleDefault 生效');
    service.dispose();
  }

  // 8c) 自动放大失败不推翻主图，sidecar 记 warning
  {
    const { gateway } = mockGateway();
    gateway.upscale = async () => { throw new Error('CUDA out of memory'); };
    const service = serviceWith(gateway);
    const result = await service.generate({ kind: 'image', prompt: '放大失败', size: '512x512', autoUpscale: true });
    ok(result.ok === true && result.files.length === 1, '放大失败仍出主图');
    const side = JSON.parse(fs.readFileSync(`${result.files[0].path}.json`, 'utf8'));
    ok(String(side.warning || '').includes('自动放大没成功'), '主图 sidecar 记放大失败原因');
    service.dispose();
  }

  // 9) 重启恢复：未完成标 interrupted，不自动重跑
  {
    const stateDir = path.join(tmp, 'state', 'recover');
    fs.mkdirSync(path.join(stateDir, 'paint'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'paint', 'jobs.json'), JSON.stringify({
      version: 2,
      items: [
        { id: 'a', kind: 'image', status: 'queued', enqueuedAt: 1 },
        { id: 'b', kind: 'video', status: 'running', startedAt: 2 },
        { id: 'c', kind: 'music', status: 'done', files: [] },
      ],
    }, null, 2));
    const { gateway, calls } = mockGateway();
    const service = createPaintService({
      stateDir,
      getConfig: () => ({ subsystems: { paint: { ...basePaint() } } }),
      currentCharacter: () => ({ name: '测试' }),
      gateway,
      pluginLog: () => {},
      sleep: async () => {},
      startTimeoutMs: 100,
      startPollMs: 1,
    });
    const list = service.jobs(10);
    ok(list.filter((item) => item.status === 'interrupted').length === 2, '重启：2 个未完成 → interrupted');
    const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'paint', 'jobs.json'), 'utf8'));
    ok(saved.items.filter((item) => item.status === 'interrupted').length === 2, '恢复状态写回 jobs.json');
    ok(calls.generate === 0 && calls.song === 0 && calls.createVideo === 0, '恢复不自动重跑');
    service.dispose();
  }

  // 10) 配置封顶：音乐时长 / 视频秒数与高度
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway, { musicMaxSeconds: 90, videoMaxSeconds: 2, videoMaxSide: 360 });
    await service.generate({ kind: 'music', prompt: 'piano', duration: 300 });
    ok(calls.lastSong.duration === 90, '音乐时长按 musicMaxSeconds 封顶');
    await service.generate({
      kind: 'video', prompt: 'x', images: [{ buffer: PNG, mime: 'image/png' }], seconds: 5, size: '1280x720',
    });
    ok(calls.lastVideo.seconds === 2 && calls.lastVideo.size === '640x360', '视频按配置封顶 2 秒/360p');
    service.dispose();
  }

  // 11) 视频进度 + 音乐已用时
  {
    let releasePoll;
    const hold = new Promise((resolve) => { releasePoll = resolve; });
    let polls = 0;
    const { gateway } = mockGateway();
    gateway.getVideo = async () => {
      polls += 1;
      if (polls === 1) return { id: 'v1', status: 'running', progress: 0.05, steps: null, url: '', error: '' };
      await hold;
      return { id: 'v1', status: 'completed', progress: 1, steps: { step: 8, total: 8 }, url: '', error: '' };
    };
    const service = serviceWith(gateway);
    const video = service.generate({
      kind: 'video', prompt: 'x', images: [{ buffer: PNG, mime: 'image/png' }], seconds: 2,
    });
    await ticks(6);
    ok(service.queue().running?.progress === 0.05, '视频进度进队列快照');
    releasePoll();
    const result = await video;
    ok(result.ok === true && result.mediaType === 'video', '视频轮询完成');
    service.dispose();
  }
  {
    let clock = 1000;
    let releaseSong;
    const hold = new Promise((resolve) => { releaseSong = resolve; });
    const { gateway } = mockGateway();
    gateway.song = async () => { await hold; return { buffer: FLAC, mime: 'audio/flac' }; };
    const service = serviceWith(gateway, {}, { now: () => clock });
    const music = service.generate({ kind: 'music', prompt: 'piano', duration: 30 });
    await ticks(6);
    ok(service.queue().running?.kind === 'music' && service.queue().running?.progress == null, '音乐没有百分比进度');
    clock = 6000;
    ok(service.queue().running?.elapsedMs === 5000, '音乐已用时按 startedAt 算');
    releaseSong();
    await music;
    service.dispose();
  }

  // 12) 音乐默认纯音乐跟配置走
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway, { musicDefaultInstrumental: false });
    await service.generate({ kind: 'music', prompt: 'pop', lyrics: '[Verse]\na\n[Chorus]\nb' });
    ok(calls.lastSong.instrumental === false, 'musicDefaultInstrumental=false 时不传也带歌词');
    service.dispose();
  }

  // 13) 开关：视频/音乐关掉时明确拒绝
  {
    const { gateway } = mockGateway();
    const service = serviceWith(gateway, { videoEnabled: false, musicEnabled: false });
    let videoError = null;
    try { await service.generate({ kind: 'video', prompt: 'x' }); } catch (caught) { videoError = caught; }
    ok(videoError?.code === 'PAINT_VIDEO_DISABLED', '视频关闭给 PAINT_VIDEO_DISABLED');
    let musicError = null;
    try { await service.generate({ kind: 'music', prompt: 'piano' }); } catch (caught) { musicError = caught; }
    ok(musicError?.code === 'PAINT_MUSIC_DISABLED', '音乐关闭给 PAINT_MUSIC_DISABLED');
    service.dispose();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-paint-queue：${pass} 项通过`);
