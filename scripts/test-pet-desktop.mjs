#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P66-S4-R12：桌宠「眼睛」纯逻辑回归（前台摘要 / 全屏判断 / 设置归一 / 打码块）。
 * 不 spawn PowerShell、不抓屏、不碰 data/pet；全部假 JSON。
 *
 * 运行：node scripts/test-pet-desktop.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const desktop = require('../plugins/dsh-genzai-sim-agi/pet-app/src/desktop.js');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const fakeWindow = {
  ok: true,
  hwnd: 123456,
  title: '这是一个很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长的窗口标题，超过八十个字就要截断，后面的内容不应该进入宿主内存',
  process: 'fake-app-process-name-that-is-way-too-long-for-the-limit',
  pid: 4321,
  rect: { x: -8, y: 0, w: 1936, h: 1056 },
  monitor: { x: 0, y: 0, w: 1920, h: 1080 },
  fullscreen: true,
  at: '2026-12-13T00:00:00Z',
};

console.log('## 1. 前台 JSON 归一 / 截断');
{
  const result = desktop.normalizeForeground(fakeWindow);
  ok(result.ok === true, '合法 JSON → ok');
  ok(result.summary.title.length <= 80 && result.summary.title.length > 0, `标题最多 80 字（实际 ${result.summary.title.length}）`);
  ok(result.summary.process.length === 40, `进程名截到 40 字（实际 ${result.summary.process.length}）`);
  ok(result.summary.pid === 4321 && result.summary.fullscreen === true, 'pid/全屏透传');
  const failed = desktop.normalizeForeground({ ok: false, reason: 'no-foreground' });
  ok(failed.ok === false && failed.reason === 'no-foreground', '失败 JSON → 明确 reason');
  ok(desktop.normalizeForeground(null).reason === 'bad-json', '非对象 → bad-json');

  const withWarning = `警告：某行\n${JSON.stringify(fakeWindow)}\n`;
  ok(desktop.parseHelperStdout(withWarning).ok === true, 'PowerShell 先打警告也能取最后一行 JSON');
  ok(desktop.parseHelperStdout('').reason === 'empty', '空输出 → empty');
  ok(desktop.parseHelperStdout('{not json}').reason === 'bad-json', '坏 JSON → bad-json');
}

console.log('## 2. 页面摘要默认不显示标题');
{
  const summary = desktop.normalizeForeground(fakeWindow).summary;
  const hidden = desktop.publicForeground(summary, { showTitle: false });
  const shown = desktop.publicForeground(summary, { showTitle: true });
  ok(hidden.app.length === 40 && !('title' in hidden), '默认只给 app 名，不带标题');
  ok(shown.title && shown.title.length <= 80, '显式打开才给截断标题');
  ok(desktop.foregroundKey(summary).includes('4321'), '变化指纹含 pid');
}

console.log('## 3. 全屏 / 锁屏 / 专注行为');
{
  const base = { behavior: 'hide', hiddenByFullscreen: false, userHidden: false, locked: false, focus: false };
  ok(desktop.fullscreenAction({ ...base, fullscreen: true }) === 'hide', '全屏 + 默认 → 隐藏');
  ok(desktop.fullscreenAction({ ...base, fullscreen: true, hiddenByFullscreen: true }) === 'none', '已经隐藏就不重复动作');
  ok(desktop.fullscreenAction({ ...base, fullscreen: true, behavior: 'breathe' }) === 'breathe', '全屏 + 只呼吸 → breathe');
  ok(desktop.fullscreenAction({ ...base, fullscreen: false, hiddenByFullscreen: true }) === 'show', '退出全屏恢复');
  ok(desktop.fullscreenAction({ ...base, fullscreen: true, locked: true }) === 'none', '锁屏不折腾窗口');
  ok(desktop.fullscreenAction({ ...base, fullscreen: true, focus: true }) === 'none', '专注不折腾窗口');
  ok(desktop.fullscreenAction({ ...base, fullscreen: true, userHidden: true }) === 'none', '用户手动隐藏时不自动弹出来');
  ok(desktop.shouldPollForeground({ locked: false, focus: false }) === true, '正常时读前台');
  ok(desktop.shouldPollForeground({ locked: true, focus: false }) === false, '锁屏停读');
  ok(desktop.shouldPollForeground({ locked: false, focus: true }) === false, '专注停读');
}

console.log('## 4. eyes 设置归一');
{
  const defaults = desktop.normalizeEyes({});
  ok(defaults.intervalMs === 300000 && defaults.fullscreen === 'hide' && defaults.showTitle === false, '默认 5 分钟 / 隐藏 / 不显示标题');
  ok(defaults.mask.phone === true && defaults.mask.address === true, '打码类别默认全开');
  ok(desktop.normalizeEyes({ intervalMs: 1000 }).intervalMs === 60000, '间隔下限 1 分钟');
  ok(desktop.normalizeEyes({ intervalMs: 99999999 }).intervalMs === 3600000, '间隔上限 1 小时');
  ok(desktop.normalizeEyes({ fullscreen: 'nope' }).fullscreen === 'hide', '未知全屏行为回默认');
  ok(desktop.normalizeEyes({ mask: { phone: false } }).mask.phone === false, '可关单个打码类别');
  ok(desktop.hasAnyMaskCategory(defaults.mask) === true, '全开时算有打码');
  ok(desktop.hasAnyMaskCategory({ phone: false, id: false, bank: false, email: false, ip: false, key: false, address: false }) === false, '全关时明确无打码');
}

console.log('## 5. 敏感格式识别 / 摘要脱敏');
{
  const phone = desktop.findSensitiveMatches('我的手机号 13900139000', {});
  ok(phone.some((item) => item.kind === 'phone'), '手机号命中');
  const id = desktop.findSensitiveMatches('身份证 110101199001011234', {});
  ok(id.some((item) => item.kind === 'id'), '身份证命中');
  const email = desktop.findSensitiveMatches('邮箱 test.user@example.com', {});
  ok(email.some((item) => item.kind === 'email'), '邮箱命中');
  const secret = desktop.findSensitiveMatches('令牌 sk-abcdefghijklmnop', {});
  ok(secret.some((item) => item.kind === 'key'), 'sk- 密钥命中');
  const normal = desktop.findSensitiveMatches('今天天气不错，普通文字不会乱糊', {});
  ok(normal.length === 0, '普通文字不命中');
  const redacted = desktop.redactText('手机 13900139000 / 邮箱 user@example.com', {});
  ok(!redacted.includes('13900139000') && !redacted.includes('user@example.com'), '摘要里的号码/邮箱被替换');
  ok(redacted.includes('█'), '替换用 █ 标记');
}

console.log('## 6. OCR 框 → 打码矩形 → 像素块');
{
  const lines = [{
    text: '手机号 13900139000',
    words: [
      { t: '手机号', x: 10, y: 10, w: 80, h: 30 },
      { t: '13900139000', x: 100, y: 10, w: 200, h: 30 },
    ],
  }, {
    text: '普通文字今天天气不错',
    words: [{ t: '普通文字今天天气不错', x: 10, y: 60, w: 240, h: 30 }],
  }];
  const plan = desktop.planMaskRects(lines, {}, { width: 400, height: 120 });
  ok(plan.maskedCount === 1, `只糊手机号所在块（${plan.maskedCount}）`);
  ok(plan.categories.phone === 1, '类别计数 phone=1');
  ok(plan.rects[0].x <= 100 - 6 && plan.rects[0].w >= 200 + 12, '矩形含 6px 边');
  const normalPlan = desktop.planMaskRects([lines[1]], {}, { width: 400, height: 120 });
  ok(normalPlan.maskedCount === 0, '普通文字不误糊');
  const width = 40;
  const height = 10;
  const bitmap = Buffer.alloc(width * height * 4, 255);
  const applied = desktop.applyMaskToBitmap(bitmap, width, height, [{ x: 5, y: 2, w: 10, h: 4 }]);
  ok(applied.ok === true, '能在 RGBA/BGRA 缓冲上涂块');
  const center = (4 * width + 10) * 4;
  ok(bitmap[center] === 0 && bitmap[center + 1] === 0 && bitmap[center + 2] === 0 && bitmap[center + 3] === 255, '块内变黑且不透明');
  const outside = (8 * width + 30) * 4;
  ok(bitmap[outside] === 255 && bitmap[outside + 3] === 255, '块外像素不动');
}

console.log('## 7. OCR stdout 容错');
{
  const stdout = 'some warning\nOCRJSON=[{"text":"a","words":[{"t":"a","x":1,"y":2,"w":3,"h":4}]}]\n';
  const parsed = desktop.parseOcrStdout(stdout);
  ok(Array.isArray(parsed) && parsed[0].words[0].w === 3, 'OCRJSON 正常解析');
  let failed = false;
  try { desktop.parseOcrStdout('nothing'); } catch { failed = true; }
  ok(failed, '没有 OCRJSON → 抛错（由 captureAndMask 转成明确 code）');
}

console.log('## 8. PNG 像素尺寸（OCR 框/打码对齐的护栏）');
{
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(900, 16);
  png.writeUInt32BE(320, 20);
  const size = desktop.parsePngSize(png);
  ok(size && size.width === 900 && size.height === 320, 'IHDR 宽高解析');
  ok(desktop.parsePngSize(Buffer.from('not png')) === null, '非 PNG → null');
}

console.log('## 9. fixture 读取（不跑 PowerShell）');{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-desktop-test-'));
  try {
    const fixture = path.join(tmpDir, 'fg.json');
    fs.writeFileSync(fixture, JSON.stringify({ ...fakeWindow, title: 'fixture', process: 'fixture.exe' }));
    const service = desktop.createDesktopService({ fixtureFile: fixture, execFileImpl: () => { throw new Error('不应调用'); } });
    const result = await service.readForeground();
    ok(result.ok === true && result.summary.process === 'fixture.exe', 'fixture 模式直接读 JSON');
    const missing = desktop.createDesktopService({ fixtureFile: path.join(tmpDir, 'nope.json') });
    ok((await missing.readForeground()).reason === 'bad-fixture', 'fixture 缺失 → bad-fixture');
  } finally {
    const resolved = path.resolve(tmpDir);
    if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('genzai-pet-desktop-test-')) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
}

console.log('## 10. P67-S3-hotfix：何时补完整前台摘要');
{
  ok(desktop.shouldSendFullForeground({ reason: 'interval', changed: false, synced: true }) === false, '稳定心跳不重复带标题');
  ok(desktop.shouldSendFullForeground({ reason: 'interval', changed: true, synced: true }) === true, 'key 变了 → 带完整摘要');
  ok(desktop.shouldSendFullForeground({ reason: 'page', changed: false, synced: true }) === true, '页面“测前台” → 带完整摘要');
  ok(desktop.shouldSendFullForeground({ reason: 'start', changed: false, synced: true }) === true, '启动首轮 → 带完整摘要');
  ok(desktop.shouldSendFullForeground({ reason: 'interval', changed: false, synced: false }) === true, '上次没 ack → 下次补完整摘要');
  const mainSource = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/pet-app/src/main.js', import.meta.url), 'utf8');
  ok(mainSource.includes('shouldSendFullForeground({ reason, changed, synced: foregroundSynced })'), 'main.js 按 reason/changed/synced 决定 full');
  ok(mainSource.includes('foregroundSynced = posted?.ok !== false'), 'main.js 记录宿主 ack');
  ok(mainSource.includes('foregroundSynced = false'), '读取失败/首包失败会重置 ack');
}

console.log('## 11. P67-S3-hotfix2：PowerShell 子进程 TEMP/TMP 用数据目录');
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-temp-'));
  try {
    const tempDir = path.join(tmpRoot, 'nested', 'tmp');
    const helperPath = path.resolve('plugins/dsh-genzai-sim-agi/pet-app/scripts/foreground.ps1');
    let captured = null;
    const fakeExec = (file, args, options, cb) => {
      captured = options;
      setTimeout(() => cb(null, `${JSON.stringify({ ok: true, hwnd: 1, title: 't', process: 'code.exe', pid: 1, fullscreen: false })}\n`, ''), 0);
      return { stdin: { on() {}, end() {} } };
    };
    const service = desktop.createDesktopService({ helperPath, tempDir, execFileImpl: fakeExec });
    const result = await service.readForeground();
    ok(result.ok === true && result.summary.process === 'code.exe', 'readForeground 正常');
    ok(captured?.env?.TEMP === tempDir && captured?.env?.TMP === tempDir, '前台 helper 收到 TEMP/TMP=tempDir');
    ok(fs.statSync(tempDir).isDirectory(), 'tempDir 不存在时自动创建');

    let ocrEnv = null;
    const ocrService = desktop.createDesktopService({
      tempDir,
      execFileImpl: (file, args, options, cb) => {
        ocrEnv = options;
        setTimeout(() => cb(null, '\nOCRJSON=[]\n', ''), 0);
        return { stdin: { on() {}, end() {} } };
      },
    });
    const lines = await ocrService.runOcr(Buffer.from('x'));
    ok(Array.isArray(lines) && lines.length === 0, 'runOcr 正常');
    ok(ocrEnv?.env?.TEMP === tempDir && ocrEnv?.env?.TMP === tempDir, 'OCR 子进程也收到 TEMP/TMP=tempDir');

    let fallbackEnv = null;
    const fallbackService = desktop.createDesktopService({
      helperPath,
      execFileImpl: (file, args, options, cb) => {
        fallbackEnv = options.env;
        cb(null, JSON.stringify({ ok: false, reason: 'no-foreground' }), '');
        return { stdin: { on() {}, end() {} } };
      },
    });
    await fallbackService.readForeground();
    ok(fallbackEnv?.TEMP === os.tmpdir() && fallbackEnv?.TMP === os.tmpdir(), 'tempDir 缺省回退 os.tmpdir()');

    const mainSource = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/pet-app/src/main.js', import.meta.url), 'utf8');
    ok(mainSource.includes("path.join(DATA_DIR, 'tmp')") && mainSource.includes('tempDir: TEMP_DIR'), 'main.js 把 DATA_DIR/tmp 传给 desktop 服务');
  } finally {
    const resolved = path.resolve(tmpRoot);
    if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('genzai-pet-temp-')) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
}

console.log(failures === 0 ? '\n✅ test-pet-desktop 通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
