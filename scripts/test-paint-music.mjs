// P43-R4：音乐（纯音乐/带歌词/时长/歌词格式/落盘/重试）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPaintService } from '../plugins/dsh-genzai-sim-agi/lib/paint-service.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const FLAC = Buffer.from('fake-flac-for-test-only');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-music-'));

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
        // P43-R5：音乐时长上限是配置项（默认 120）；这一组按 300 放宽，专门测 30–300 的夹紧。
        musicMaxSeconds: 300,
        defaultModels: { image: 'image-qwen21', edit: 'image-qwen21', upscale: 'image-esrgan-upscale' },
      },
    },
  };
}

function mockGateway(overrides = {}) {
  const calls = [];
  const gateway = {
    health: async () => ({ ok: true, comfy: { ok: true }, version: 'v-test' }),
    workflows: async () => [],
    generate: async () => ({ files: [] }),
    edit: async () => ({ files: [] }),
    upscale: async () => ({ files: [] }),
    download: async () => ({ buffer: Buffer.alloc(0), mime: 'image/png' }),
    song: async (_base, args) => {
      calls.push(args);
      return { buffer: FLAC, mime: 'audio/flac' };
    },
    ...overrides,
  };
  return { gateway, calls };
}

let caseNo = 0;
function serviceWith(gateway) {
  caseNo += 1;
  return createPaintService({
    stateDir: path.join(tmp, 'state', String(caseNo)),
    getConfig: () => baseConfig(),
    currentCharacter: () => ({ name: '测试' }),
    gateway,
    pluginLog: () => {},
    sleep: async () => {},
    startTimeoutMs: 100,
    startPollMs: 1,
  });
}

try {
  // 1) 纯音乐
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway);
    const result = await service.generate({
      kind: 'music', prompt: 'calm piano, night sky', instrumental: true,
      duration: 30, bpm: 90, language: 'zh', keyscale: 'E minor', commandId: 'm1',
    });
    ok(result.ok === true && result.mediaType === 'audio', '纯音乐成功');
    ok(result.files[0].path.endsWith('.flac'), '成片 .flac');
    ok(fs.existsSync(result.files[0].path), '音乐落盘');
    ok(calls[0].instrumental === true && calls[0].duration === 30 && calls[0].bpm === 90, '纯音乐参数');
    const side = JSON.parse(fs.readFileSync(`${result.files[0].path}.json`, 'utf8'));
    ok(side.mediaType === 'audio' && side.kind === 'music' && side.instrumental === true, 'sidecar：音频');
    ok(side.tags === 'calm piano, night sky' && side.bpm === 90 && side.keyscale === 'E minor', 'sidecar：音乐参数');
    service.dispose();
  }

  // 2) 带歌词
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway);
    const lyrics = '[Verse]\n星星落在雪地上\n\n[Chorus]\n月亮升起来';
    const result = await service.generate({ kind: 'music', prompt: 'warm female vocal', instrumental: false, lyrics, duration: 45 });
    ok(result.ok === true && calls[0].instrumental === false, '带歌词成功');
    ok(calls[0].lyrics.includes('[Verse]') && calls[0].lyrics.includes('[Chorus]'), '歌词透传');
    const side = JSON.parse(fs.readFileSync(`${result.files[0].path}.json`, 'utf8'));
    ok(side.lyrics.includes('[Chorus]') && side.instrumental === false, 'sidecar：歌词');
    service.dispose();
  }

  // 3) 缺歌词 / 格式不对 / 缺 tags
  {
    const { gateway } = mockGateway();
    const service = serviceWith(gateway);
    let missing = null;
    try { await service.generate({ kind: 'music', prompt: 'pop', instrumental: false }); } catch (e) { missing = e; }
    ok(missing?.code === 'PAINT_LYRICS_REQUIRED', '缺歌词给 PAINT_LYRICS_REQUIRED');
    let format = null;
    try { await service.generate({ kind: 'music', prompt: 'pop', instrumental: false, lyrics: '随便写写' }); } catch (e) { format = e; }
    ok(format?.code === 'PAINT_LYRICS_FORMAT', '歌词格式给 PAINT_LYRICS_FORMAT');
    let tags = null;
    try { await service.generate({ kind: 'music', prompt: '', instrumental: false, lyrics: '[Verse]\na\n[Chorus]\nb' }); } catch (e) { tags = e; }
    ok(tags?.code === 'PAINT_MUSIC_TAGS', '缺风格给 PAINT_MUSIC_TAGS');
    service.dispose();
  }

  // 4) OOM 降档：30 秒 + fast
  {
    let attempt = 0;
    const { gateway, calls } = mockGateway();
    gateway.song = async (_base, args) => {
      attempt += 1;
      calls.push(args);
      if (attempt === 1) {
        const error = new Error('CUDA out of memory');
        error.code = 'PAINT_OOM';
        throw error;
      }
      return { buffer: FLAC, mime: 'audio/flac' };
    };
    const service = serviceWith(gateway);
    const result = await service.generate({ kind: 'music', prompt: 'piano', duration: 120, precision: 'quality' });
    ok(result.ok === true && attempt === 2, '音乐 OOM 重试一次');
    ok(calls[1].duration === 30 && calls[1].precision === 'fast', '音乐降档 30 秒/fast');
    service.dispose();
  }

  // 5) 时长夹紧
  {
    const { gateway, calls } = mockGateway();
    const service = serviceWith(gateway);
    await service.generate({ kind: 'music', prompt: 'piano', duration: 10 });
    ok(calls[0].duration === 30, '时长不足 30 夹到 30');
    await service.generate({ kind: 'music', prompt: 'piano', duration: 999 });
    ok(calls[1].duration === 300, '时长超 300 夹到 300');
    service.dispose();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-paint-music：${pass} 项通过`);
