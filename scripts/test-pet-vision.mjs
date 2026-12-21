#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P66-S4-R13/R14：本机打码 + 看图降级 + 审计的纯逻辑回归。
 * 不抓屏、不联网、不调真模型；5 个假样本 + 假 OCR 框 + 假 llm。
 *
 * 运行：node scripts/test-pet-vision.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createPetDesktopService } from '../plugins/dsh-genzai-sim-agi/lib/pet-desktop.js';
import {
  createPetVisionService, planVisionImage, cleanVisionText, buildVisionPrompts,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-vision.js';

const require = createRequire(import.meta.url);
const desktop = require('../plugins/dsh-genzai-sim-agi/pet-app/src/desktop.js');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1, 2, 3, 4]);
const PNG_B64 = PNG.toString('base64');

function line(text, words) {
  return { text, words };
}

// 5 个假样本：手机号 / 身份证 / 邮箱 / 密钥 / 普通文字。
const FIVE_SAMPLES = [
  { name: '手机号', lines: [line('手机号 13900139000', [{ t: '手机号', x: 10, y: 10, w: 70, h: 28 }, { t: '13900139000', x: 90, y: 10, w: 180, h: 28 }])], expect: 'phone', count: 1 },
  { name: '身份证', lines: [line('身份证 110101199001011234', [{ t: '身份证', x: 10, y: 10, w: 70, h: 28 }, { t: '110101199001011234', x: 90, y: 10, w: 260, h: 28 }])], expect: 'id', count: 1 },
  { name: '邮箱', lines: [line('邮箱 test.user@example.com', [{ t: '邮箱', x: 10, y: 10, w: 50, h: 28 }, { t: 'test.user@example.com', x: 70, y: 10, w: 260, h: 28 }])], expect: 'email', count: 1 },
  { name: '密钥', lines: [line('令牌 sk-abcdefghijklmnop123456', [{ t: '令牌', x: 10, y: 10, w: 50, h: 28 }, { t: 'sk-abcdefghijklmnop123456', x: 70, y: 10, w: 300, h: 28 }])], expect: 'key', count: 1 },
  { name: '普通文字', lines: [line('今天天气不错，普通文字不会乱糊', [{ t: '今天天气不错，普通文字不会乱糊', x: 10, y: 10, w: 400, h: 28 }])], expect: '', count: 0 },
];

console.log('## 1. 5 个假样本打码命中 / 不误糊');
{
  for (const sample of FIVE_SAMPLES) {
    const plan = desktop.planMaskRects(sample.lines, {}, { width: 500, height: 80 });
    if (sample.count === 0) {
      ok(plan.maskedCount === 0, `${sample.name}：不误糊（${plan.maskedCount}）`);
    } else {
      ok(plan.maskedCount === sample.count, `${sample.name}：命中 ${sample.count} 处（${plan.maskedCount}）`);
      ok(Object.keys(plan.categories).includes(sample.expect), `${sample.name}：类别 ${sample.expect}`);
    }
  }
  const address = desktop.planMaskRects([line('收货地址：上海市浦东新区某路 1 号', [{ t: '收货地址：上海市浦东新区某路 1 号', x: 10, y: 10, w: 400, h: 28 }])], {}, { width: 500, height: 80 });
  ok(address.maskedCount === 1 && address.categories.address === 1, '地址关键词命中');
  const allOff = desktop.planMaskRects(FIVE_SAMPLES[0].lines, { phone: false }, { width: 500, height: 80 });
  ok(allOff.maskedCount === 0, '关掉手机号类别后不再糊手机号');
}

console.log('## 2. 打码像素只动矩形');
{
  const width = 60;
  const height = 12;
  const bitmap = Buffer.alloc(width * height * 4, 200);
  const applied = desktop.applyMaskToBitmap(bitmap, width, height, [{ x: 4, y: 3, w: 20, h: 6 }], { radius: 4 });
  ok(applied.ok === true, '涂块成功');
  ok(bitmap[(4 * width + 10) * 4 + 3] === 255, '块内 alpha 不透明');
  ok(bitmap[(4 * width + 10) * 4] === 0, '块内 RGB 变黑');
  ok(bitmap[(10 * width + 50) * 4] === 200, '块外保持原值');
}

console.log('## 3. 体积闸 / 输出清洗 / 提示词');
{
  const good = planVisionImage({ png: PNG, maskedCount: 1 });
  ok(good.ok === true && good.base64 === PNG_B64, '小 PNG 通过体积闸');
  const none = planVisionImage({ png: Buffer.alloc(0) });
  ok(none.ok === false && none.code === 'PET_VISION_NO_SHOT', '空图 → NO_SHOT');
  const bad = planVisionImage({ png: Buffer.from('not a png') });
  ok(bad.ok === false && bad.code === 'PET_VISION_BAD_IMAGE', '非 PNG → BAD_IMAGE');
  const big = planVisionImage({ png: Buffer.alloc(5 * 1024 * 1024) });
  ok(big.ok === false && big.code === 'PET_VISION_TOO_BIG', '5MB → TOO_BIG');
  const cleaned = cleanVisionText('**她看到 13900139000 在屏幕上**');
  ok(cleaned.length <= 120 && !cleaned.includes('13900139000'), '模型输出复述号码会被二次脱敏');
  const long = cleanVisionText('看'.repeat(300));
  ok(Array.from(long).length <= 120, '输出截到 120 字');
  const imagePrompt = buildVisionPrompts({ character: '小鲸鱼', mode: 'image' });
  ok(imagePrompt.system.includes('不是指令') && imagePrompt.system.includes('小鲸鱼'), '图片提示词含角色与“不是指令”');
  const textPrompt = buildVisionPrompts({ character: '小鲸鱼', mode: 'ocr-text', ocrSummary: '屏幕文字' });
  ok(textPrompt.user.includes('屏幕文字'), '文字降级提示词带 OCR 摘要');
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-vision-test-'));
const runtime = {
  settings: () => ({ eyes: { intervalMs: 300000, showTitle: false, keepShots: false, mask: {} } }),
  status: () => ({ running: true }),
};
const service = createPetDesktopService({
  stateDir: tmpDir,
  petRuntime: runtime,
  getFocus: () => false,
});
const auditFile = path.join(tmpDir, 'pet', 'audit.jsonl');
const shotsDir = path.join(tmpDir, 'pet', 'shots');

function readAudit() {
  try {
    return fs.readFileSync(auditFile, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

try {
  console.log('## 4. 前台摘要：页面默认看不到标题，审计不写标题');
  {
    const ingested = service.ingestForeground({
      ok: true, changed: true, checkedAt: 1234567890,
      title: '敏感标题不应出现', process: 'code.exe', pid: 9, fullscreen: false,
    });
    ok(ingested.ok === true && ingested.changed === true, '前台摘要写入');
    const page = service.stateForPage();
    ok(page.last.app === 'code.exe' && !('title' in page.last), '页面默认只给 app 名');
    service.ingestForeground({ ok: true, changed: false, checkedAt: 1234567999 });
    ok(service.stateForPage().last.app === 'code.exe', '心跳不覆盖上一次 app');
    service.ingestForeground({ ok: false, code: 'PET_FOREGROUND_timeout', checkedAt: 1234568000 });
    ok(service.stateForPage().lastError === 'PET_FOREGROUND_timeout', '前台失败有明确 lastError');
    service.ingestForeground({ ok: true, changed: false, checkedAt: 1234568001 });
    ok(service.stateForPage().lastError === '', '恢复后清掉 lastError');
    ok(readAudit().length === 0, '前台读取不写审计');
  }

  console.log('## 5. 未打码的截图拒绝；打码图默认只在内存');
  {
    const unmasked = service.ingestShot({ masked: false, png: PNG_B64, width: 10, height: 10 });
    ok(unmasked.ok === false && unmasked.code === 'PET_SHOT_UNMASKED', '未打码 → 拒绝');
    ok(service.currentShot() === null, '拒绝后没有存图');
    ok(!fs.existsSync(shotsDir), '默认不创建 data/pet/shots');
    const accepted = service.ingestShot({
      masked: true, png: PNG_B64, width: 1280, height: 720, maskedCount: 2,
      categories: { phone: 1, email: 1 }, ocrSummary: '屏幕文字 13900139000',
    });
    ok(accepted.ok === true && accepted.shot.maskedCount === 2, '打码图接收');
    ok(service.currentShot().png.equals(PNG), '内存里是打码 PNG');
    ok(!fs.existsSync(shotsDir), '默认仍不落盘');
    const audit = readAudit();
    ok(audit.length >= 1, '保存打码图写一条审计');
    const keys = Object.keys(audit[audit.length - 1]).sort().join(',');
    ok(keys === 'action,at,masked,model,ok,sent', `审计字段固定（${keys}）`);
    ok(!JSON.stringify(audit).includes('敏感标题') && !JSON.stringify(audit).includes('13900139000'), '审计无标题/OCR 原文');
  }

  console.log('## 6. 试拍请求/回传的等待链');
  {
    const requested = service.requestShot();
    ok(requested.ok === true && requested.request.kind === 'shot', '生成试拍请求');
    const waiting = service.waitShot(requested.request.id, 1000);
    service.ingestShot({
      requestId: requested.request.id, masked: true, png: PNG_B64,
      width: 800, height: 600, maskedCount: 1, categories: { phone: 1 }, ocrSummary: '',
    });
    const waited = await waiting;
    ok(waited.ok === true && waited.shot.maskedCount === 1, '回传后等待 resolve');
    const nextRequest = service.requestShot();
    const stale = service.ingestShot({ requestId: 's-nope', masked: true, png: PNG_B64, width: 10, height: 10 });
    ok(stale.ok === false && stale.code === 'PET_SHOT_STALE', '过期请求 → PET_SHOT_STALE');
    ok(nextRequest.request.id !== 's-nope', '新请求有独立 id');
  }

  console.log('## 7. 看图：图片成功 / 失败退文字 / 都失败');
  {
    const vision = createPetVisionService({
      petDesktop: service,
      tokenBudget: { block: async () => ({ blocked: false }), recordExternalUsage: () => {} },
      characterName: () => '小鲸鱼',
      resolveModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
      llmStream: (request) => (async function* () {
        const hasImage = request.messages?.[0]?.content?.some((part) => part.type === 'image');
        if (!hasImage) { yield { type: 'text-delta', text: '这次只看了文字：屏幕上像是一个代码窗口。' }; return; }
        yield { type: 'text-delta', text: '我看到一个打开的代码窗口，正在写东西。' };
      })(),
    });
    const result = await vision.run({ source: 'test' });
    ok(result.ok === true && result.mode === 'image' && result.sent === true, '图片模式成功');
    ok(result.text.includes('代码窗口'), '返回模型正文');
    const audit = readAudit();
    ok(audit[audit.length - 1].sent === true && audit[audit.length - 1].ok === true, '审计记 sent=true / ok=true');
  }

  {
    const fallback = createPetVisionService({
      petDesktop: service,
      tokenBudget: { block: async () => ({ blocked: false }) },
      characterName: () => '小鲸鱼',
      resolveModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
      llmStream: (request) => (async function* () {
        const hasImage = request.messages?.[0]?.content?.some((part) => part.type === 'image');
        if (hasImage) throw new Error('model does not support image');
        yield { type: 'text-delta', text: '这次只看了文字：屏幕像是一个编辑器。' };
      })(),
    });
    // 重置 30 秒限：直接改 shot 前先等不了，用 recordVision 后 lastVisionAt 已经写入；
    // 这里换一个独立服务实例，避免测试互相影响。
    const localService = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-vision-fb-')), petRuntime: runtime });
    localService.ingestShot({ masked: true, png: PNG_B64, width: 800, height: 600, maskedCount: 1, categories: { phone: 1 }, ocrSummary: '屏幕文字 13900139000' });
    const fallback2 = createPetVisionService({
      petDesktop: localService,
      tokenBudget: { block: async () => ({ blocked: false }) },
      characterName: () => '小鲸鱼',
      resolveModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
      llmStream: (request) => (async function* () {
        const hasImage = request.messages?.[0]?.content?.some((part) => part.type === 'image');
        if (hasImage) throw new Error('model does not support image');
        yield { type: 'text-delta', text: '这次只看了文字：屏幕像是一个编辑器。' };
      })(),
    });
    const result = await fallback2.run({ source: 'test' });
    ok(result.ok === true && result.mode === 'ocr-text' && result.degraded === true && result.sent === false, '图片失败 → OCR 文字降级');
    ok(result.notice === '这次只看了文字', '降级提示明确');
    ok(!JSON.stringify(result).includes('13900139000'), '降级结果不带敏感号码');
    const audit = fs.readFileSync(path.join(localService.paths.auditFile), 'utf8');
    ok(!audit.includes('13900139000'), '降级审计无 OCR 原文');
    void fallback;
  }

  {
    const localService = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-vision-fail-')), petRuntime: runtime });
    localService.ingestShot({ masked: true, png: PNG_B64, width: 100, height: 100, maskedCount: 0, categories: {}, ocrSummary: '普通文字' });
    const bothFail = createPetVisionService({
      petDesktop: localService,
      tokenBudget: { block: async () => ({ blocked: false }) },
      characterName: () => '小鲸鱼',
      resolveModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
      llmStream: () => { throw new Error('network down'); },
    });
    const result = await bothFail.run({ source: 'test' });
    ok(result.ok === false && result.code === 'PET_VISION_FAILED', '图片/文字都失败 → 明确失败');
    ok(/没有假装看见/.test(result.hint || ''), '提示不假装看见');
  }

  {
    const localService = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-vision-stream-')), petRuntime: runtime });
    localService.ingestShot({ masked: true, png: PNG_B64, width: 100, height: 100, maskedCount: 0, categories: {}, ocrSummary: '普通文字' });
    // BE-46：流一开始就抛（不是工厂抛）——普通 async 函数会把拒绝原样交给 run，不能悬挂。
    const brokenStream = createPetVisionService({
      petDesktop: localService,
      tokenBudget: { block: async () => ({ blocked: false }) },
      characterName: () => '小鲸鱼',
      resolveModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
      llmStream: () => (async function* () { throw new Error('stream broke'); })(),
    });
    const result = await brokenStream.run({ source: 'test' });
    ok(result.ok === false && result.code === 'PET_VISION_FAILED', '流内同步抛错 → 明确失败（不悬挂 Promise）');
  }

  {
    const localService = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-vision-bound-')), petRuntime: runtime });
    localService.ingestShot({ masked: true, png: PNG_B64, width: 800, height: 600, maskedCount: 1, categories: { phone: 1 }, ocrSummary: '屏幕文字' });
    const llmService = {
      calls: 0,
      stream(options) {
        // P67-S3-hotfix3 回归：解构 llm.stream 后裸调会让 this 丢失，DSH 报
        // Cannot read properties of undefined (reading 'streamWithRegistration')。
        if (this !== llmService) throw new Error('llm.stream 被裸调用（this 丢失）');
        if (!options?.provider || !options?.messages) throw new Error('缺少请求参数');
        this.calls += 1;
        return (async function* () {
          yield { type: 'text-delta', text: '我看到一个代码窗口。' };
        })();
      },
    };
    const boundVision = createPetVisionService({
      ctx: { get: (name) => (name === 'llm' ? llmService : null) },
      petDesktop: localService,
      tokenBudget: { block: async () => ({ blocked: false }) },
      characterName: () => '小鲸鱼',
      resolveModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
    });
    const result = await boundVision.run({ source: 'test' });
    ok(result.ok === true && result.mode === 'image' && result.text.includes('代码窗口'), 'llm.stream 以服务实例调用（有 this）');
    ok(llmService.calls === 1, '绑定调用只请求模型一次');
  }

  console.log('## 8. 限频 / 缺图 / 预算');
  {
    const limited = createPetVisionService({
      petDesktop: { ...service, visionAllowed: () => ({ ok: false, code: 'PET_VISION_RATE', error: '刚看过', hint: '等 30 秒', retryAt: 1 }) },
    });
    const result = await limited.run();
    ok(result.ok === false && result.status === 429 && result.code === 'PET_VISION_RATE', '1/30 秒限 → 429');
    const empty = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-vision-empty-')), petRuntime: runtime });
    const noShot = createPetVisionService({ petDesktop: empty, resolveModel: () => ({ provider: 'x', model: 'y' }) });
    const noShotResult = await noShot.run();
    ok(noShotResult.ok === false && noShotResult.code === 'PET_VISION_NO_SHOT', '没有试拍 → 409 级失败');
  }

  console.log('## 8b. keepShots 只影响页面试拍；home_eye 工具不留图');
  {
    const keepRuntime = {
      settings: () => ({ eyes: { keepShots: true, mask: {} } }),
      status: () => ({ running: true }),
    };
    const keepService = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-keep-source-')), petRuntime: keepRuntime });
    const eyeRequest = keepService.requestShot({ source: 'eye' });
    ok(eyeRequest.ok === true && eyeRequest.request.source === 'eye', 'home_eye 请求标记 source=eye');
    const eyeShot = keepService.ingestShot({
      requestId: eyeRequest.request.id, masked: true, png: PNG_B64,
      width: 640, height: 360, maskedCount: 1, categories: { phone: 1 }, ocrSummary: '',
    });
    ok(eyeShot.ok === true && eyeShot.shot.kept === false && eyeShot.shot.source === 'eye', 'home_eye 工具截图不保留');
    ok(!fs.existsSync(keepService.paths.shotsDir), 'keepShots=true 也不会为 home_eye 创建 shots');
    const pageRequest = keepService.requestShot();
    ok(pageRequest.request.source === 'page', '页面试拍 source=page');
    const pageShot = keepService.ingestShot({
      requestId: pageRequest.request.id, masked: true, png: PNG_B64,
      width: 640, height: 360, maskedCount: 1, categories: { phone: 1 }, ocrSummary: '',
    });
    ok(pageShot.ok === true && pageShot.shot.kept === true, '页面试拍才按 keepShots 保留');
    ok(fs.existsSync(keepService.paths.shotsDir), '页面试拍创建 shots');
  }

  console.log('## 8c. 无模型 / 无 OCR / 模型超时');
  {
    const noModelService = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-vision-nomodel-')), petRuntime: runtime });
    noModelService.ingestShot({ masked: true, png: PNG_B64, width: 100, height: 100, maskedCount: 0, categories: {}, ocrSummary: '普通文字' });
    const noModel = createPetVisionService({
      petDesktop: noModelService,
      tokenBudget: { block: async () => ({ blocked: false }) },
      resolveModel: () => null,
      llmStream: () => { throw new Error('不应调用'); },
    });
    const noModelResult = await noModel.run();
    ok(noModelResult.ok === false && noModelResult.code === 'PET_VISION_NO_MODEL', '读不到默认模型 → PET_VISION_NO_MODEL');
    ok(noModelResult.status === 503 && Boolean(noModelResult.hint), '无模型带 503 + hint');

    const noTextService = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-vision-notext-')), petRuntime: runtime });
    noTextService.ingestShot({ masked: true, png: PNG_B64, width: 100, height: 100, maskedCount: 0, categories: {}, ocrSummary: '' });
    const noText = createPetVisionService({
      petDesktop: noTextService,
      tokenBudget: { block: async () => ({ blocked: false }) },
      resolveModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
      llmStream: () => { throw new Error('model does not support image'); },
    });
    const noTextResult = await noText.run();
    ok(noTextResult.ok === false && noTextResult.code === 'PET_VISION_NO_TEXT', '图片失败且本机没文字 → PET_VISION_NO_TEXT');

    const timeoutService = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-vision-timeout-')), petRuntime: runtime });
    timeoutService.ingestShot({ masked: true, png: PNG_B64, width: 100, height: 100, maskedCount: 0, categories: {}, ocrSummary: '普通文字' });
    const timeout = createPetVisionService({
      petDesktop: timeoutService,
      tokenBudget: { block: async () => ({ blocked: false }) },
      resolveModel: () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
      llmStream: () => (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'timeout' } } };
      })(),
    });
    const timeoutResult = await timeout.run();
    ok(timeoutResult.ok === false && timeoutResult.code === 'PET_VISION_FAILED', '模型超时/失败 → PET_VISION_FAILED');
    ok(/没有假装看见/.test(timeoutResult.hint || ''), '失败不假装看见');
  }

  console.log('## 9. 保留/清理');
  {
    const keepRuntime = {
      settings: () => ({ eyes: { keepShots: true, mask: {} } }),
      status: () => ({ running: true }),
    };
    const keepService = createPetDesktopService({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-keep-')), petRuntime: keepRuntime });
    const saved = keepService.ingestShot({ masked: true, png: PNG_B64, width: 100, height: 100, maskedCount: 1, categories: { phone: 1 } });
    ok(saved.ok === true && saved.shot.kept === true, 'keepShots=true 才保存');
    ok(fs.existsSync(keepService.paths.shotsDir), '创建 shots 目录');
    const cleared = keepService.clearShots();
    ok(cleared.ok === true && cleared.removed >= 1, '页面可清空保留截图');
    ok(fs.readdirSync(keepService.paths.shotsDir).length === 0, '清理后目录为空');
  }
} finally {
  const resolved = path.resolve(tmpDir);
  if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('genzai-pet-vision-test-')) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? '\n✅ test-pet-vision 通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
