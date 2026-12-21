/**
 * P66-S4：桌宠主进程的「眼睛」——前台窗口 / 截图 / 本机打码。
 *
 * 这里是纯逻辑 + 可注入依赖（不 require('electron')），所以 Node 测试可以直接
 * require 本文件，smoke 里再由 main.js 注入 desktopCapturer / nativeImage / screen。
 *
 * 隐私边界（改之前先读）：
 *   · 前台只读标题 + 进程名 + 矩形，标题 80 字、进程名 40 字；不读内容/键盘/剪贴板；
 *   · 截图只在页面明确点「试拍」时抓，抓完立刻在本机 OCR + 打码，**只上传打码后的 PNG**；
 *   · OCR 原文不写日志/审计；上传给宿主的只有打码后的图 + 已脱敏的文字摘要；
 *   · 默认只放内存；只有宿主要求 keepShots 才把**打码后**的图存 data/pet/shots；
 *   · 打码引擎拿不到（Windows OCR 不可用）就明确失败，不上传原图、不假装看见。
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const MAX_TITLE = 80;
const MAX_PROCESS = 40;
const MAX_OCR_SUMMARY = 1600;
const MAX_SHOT_PNG_BYTES = 6 * 1024 * 1024;
/** 截图/预览的最长边；再大对 OCR/模型都没收益，还会把请求体撑大。 */
const MAX_CAPTURE_WIDTH = 1280;
/** 打码块四周多留 6px，避免数字边缘还露一半。 */
const MASK_PADDING = 6;
const MASK_RADIUS = 6;

const MASK_KEYS = Object.freeze(['phone', 'id', 'bank', 'email', 'ip', 'key', 'address']);

/** 与 lib/pet-config.js 的 eyes 默认值保持一致；这里只做归一，不写设置。 */
const DEFAULT_EYES = Object.freeze({
  intervalMs: 300000,
  /** P67-S3：她自己的桌面摘要节奏（宿主 brain 用；桌宠侧只负责归一/透传）。 */
  summaryIntervalMs: 900000,
  peek: true,
  fullscreen: 'hide',
  showTitle: false,
  keepShots: false,
  mask: Object.freeze({ phone: true, id: true, bank: true, email: true, ip: true, key: true, address: true }),
});

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeMask(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const key of MASK_KEYS) out[key] = src[key] !== false;
  return out;
}

/** eyes 设置的单一归一实现（宿主与 pet-api 都过这里，避免两边默认值漂移）。 */
function normalizeEyes(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    intervalMs: clampInt(src.intervalMs, DEFAULT_EYES.intervalMs, 60000, 3600000),
    summaryIntervalMs: clampInt(src.summaryIntervalMs, DEFAULT_EYES.summaryIntervalMs, 60000, 3600000),
    peek: src.peek !== false,
    fullscreen: src.fullscreen === 'breathe' ? 'breathe' : 'hide',
    showTitle: src.showTitle === true,
    keepShots: src.keepShots === true,
    mask: normalizeMask(src.mask),
  };
}

function clipText(value, max) {
  return String(value === undefined || value === null ? '' : value).slice(0, Math.max(0, max));
}

function numberOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/**
 * 把 helper / fixture 的 JSON 归一成主进程内部摘要。
 * 失败只回 reason（不含标题/原始异常路径）。
 */
function normalizeForeground(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'bad-json' };
  if (raw.ok !== true) {
    const reason = clipText(raw.reason || 'error', 32) || 'error';
    // P67-S3-hotfix：保留 helper 的短错误详情（不含标题），只进 pet.log，不进审计/状态。
    const detail = clipText(raw.detail, 120);
    return { ok: false, reason, ...(detail ? { detail } : {}) };
  }
  const rect = raw.rect && typeof raw.rect === 'object' ? raw.rect : {};
  const monitor = raw.monitor && typeof raw.monitor === 'object' ? raw.monitor : null;
  return {
    ok: true,
    summary: {
      hwnd: numberOrZero(raw.hwnd),
      title: clipText(raw.title, MAX_TITLE),
      process: clipText(raw.process, MAX_PROCESS),
      pid: numberOrZero(raw.pid),
      rect: {
        x: numberOrZero(rect.x), y: numberOrZero(rect.y),
        w: Math.max(0, numberOrZero(rect.w)), h: Math.max(0, numberOrZero(rect.h)),
      },
      monitor: monitor
        ? { x: numberOrZero(monitor.x), y: numberOrZero(monitor.y), w: Math.max(0, numberOrZero(monitor.w)), h: Math.max(0, numberOrZero(monitor.h)) }
        : null,
      fullscreen: raw.fullscreen === true,
      at: clipText(raw.at, 40),
    },
  };
}

/** PowerShell 可能先打一行警告；取最后一个以 { 开头的行解析。 */
function parseHelperStdout(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try { return normalizeForeground(JSON.parse(lines[index])); } catch { return { ok: false, reason: 'bad-json' }; }
  }
  return { ok: false, reason: 'empty' };
}

function foregroundKey(summary) {
  if (!summary) return '';
  return [summary.process, summary.pid, summary.title, summary.fullscreen ? 1 : 0].join('|');
}

/** 给页面看：默认不带完整标题，只给 app 名/pid/时间/全屏状态。 */
function publicForeground(summary, { showTitle = false } = {}) {
  if (!summary) return null;
  const base = {
    app: summary.process,
    pid: summary.pid,
    at: summary.at,
    fullscreen: summary.fullscreen === true,
  };
  if (showTitle) base.title = summary.title;
  return base;
}

/**
 * 全屏/锁屏/专注时怎么处理角色窗。纯函数，主进程按结果执行。
 * 专注（DND）和锁屏一律不动窗（锁屏本身会挡住桌面；专注只影响读取/动画）。
 */
function fullscreenAction({ fullscreen, locked, focus, behavior, hiddenByFullscreen, userHidden } = {}) {
  if (locked || focus) return 'none';
  if (fullscreen) {
    if (behavior === 'breathe') return 'breathe';
    if (!hiddenByFullscreen && !userHidden) return 'hide';
    return 'none';
  }
  if (hiddenByFullscreen && !userHidden) return 'show';
  return 'none';
}

function shouldPollForeground({ locked, focus } = {}) {
  return !locked && !focus;
}

/**
 * P67-S3-hotfix：这次前台读取要不要带**完整摘要**（title/process/pid/fullscreen）。
 * - key 变了：要带；
 * - 页面“测前台”/启动首轮：即使 key 没变也带（宿主可能刚重启、丢了 last）；
 * - 上一次 POST 没 ack（宿主离线/超时）：下一次补一份完整摘要，不能只发心跳。
 * 其余情况只发心跳，避免每 5 分钟重复标题。
 */
function shouldSendFullForeground({ reason = 'interval', changed = false, synced = true } = {}) {
  return changed === true || synced !== true || reason === 'page' || reason === 'start';
}

// ── 敏感信息识别（不依赖 OCR 引擎；OCR 只负责给文字和框）───────────────────
// 只收高置信度格式；低置信度不糊，避免把正常文字（例如「2026 年 12 月」）误伤。
const SENSITIVE_RULES = Object.freeze([
  { kind: 'phone', re: /(?<!\d)(?:\+?86)?1[3-9]\d{9}(?!\d)/g },
  { kind: 'phone', re: /(?<!\d)0\d{2,3}-?\d{7,8}(?!\d)/g },
  { kind: 'id', re: /(?<!\d)\d{17}[\dXx](?!\d)/g },
  { kind: 'id', re: /(?<!\d)\d{15}(?!\d)/g },
  { kind: 'bank', re: /(?<!\d)\d{16,19}(?!\d)/g },
  { kind: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { kind: 'ip', re: /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g },
  {
    kind: 'key',
    re: /(?:sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})/g,
  },
  { kind: 'key', re: /(?<![A-Za-z0-9])[a-f0-9]{32,}(?![A-Za-z0-9])/gi },
]);

const ADDRESS_RE = /(?:地址|住址|收货地址|家庭住址|公司地址|邮寄地址|联系地址)/;

/**
 * 在一段文字里找敏感 span。返回 [{start,end,kind}]（JS 字符下标）。
 * 只返回启用的类别；地址只认「地址/住址…」关键词，且后面确实还有内容。
 */
function findSensitiveMatches(text, mask = {}) {
  const source = String(text || '');
  const enabled = normalizeMask(mask);
  const matches = [];
  for (const rule of SENSITIVE_RULES) {
    if (enabled[rule.kind] === false) continue;
    rule.re.lastIndex = 0;
    let hit = null;
    while ((hit = rule.re.exec(source)) !== null) {
      if (!hit[0]) { rule.re.lastIndex += 1; continue; }
      matches.push({ start: hit.index, end: hit.index + hit[0].length, kind: rule.kind });
    }
  }
  if (enabled.address !== false) {
    const address = ADDRESS_RE.exec(source);
    if (address && address.index + address[0].length < source.length) {
      matches.push({ start: address.index, end: source.length, kind: 'address' });
    }
  }
  // 同一段被 phone/bank 等多条规则命中时，按区间去重（保留先出现的类别）。
  const unique = [];
  for (const item of matches.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (unique.some((prev) => item.start >= prev.start && item.end <= prev.end)) continue;
    unique.push(item);
  }
  return unique;
}

/**
 * 把 OCR 的「行/词/框」映射成要涂黑的矩形。
 * 返回 { rects, maskedCount, categories }；rects 已经合并/加 padding/夹到图内。
 */
function planMaskRects(lines, mask = {}, { width = 0, height = 0, padding = MASK_PADDING } = {}) {
  const enabled = normalizeMask(mask);
  const categories = {};
  const rawRects = [];
  const list = Array.isArray(lines) ? lines : [];
  for (const line of list) {
    const words = line && Array.isArray(line.words) ? line.words : [];
    if (!words.length) continue;
    const compact = [];
    for (let wordIndex = 0; wordIndex < words.length; wordIndex += 1) {
      const word = words[wordIndex] || {};
      const chars = Array.from(String(word.t || word.text || ''));
      for (const ch of chars) {
        if (/\s/.test(ch)) continue;
        compact.push({ ch, wordIndex });
      }
    }
    if (!compact.length) continue;
    const compactText = compact.map((item) => item.ch).join('');
    const matches = findSensitiveMatches(compactText, enabled);
    if (!matches.length) continue;
    for (const match of matches) {
      const wordIndexes = new Set();
      for (let index = match.start; index < match.end && index < compact.length; index += 1) {
        wordIndexes.add(compact[index].wordIndex);
      }
      if (!wordIndexes.size) continue;
      for (const wordIndex of wordIndexes) {
        const word = words[wordIndex] || {};
        const rect = word.r && typeof word.r === 'object' ? word.r : word;
        const x = numberOrZero(rect.x);
        const y = numberOrZero(rect.y);
        const w = Math.max(1, numberOrZero(rect.w));
        const h = Math.max(1, numberOrZero(rect.h));
        rawRects.push({
          x: x - padding, y: y - padding,
          w: w + padding * 2, h: h + padding * 2,
        });
      }
      categories[match.kind] = (categories[match.kind] || 0) + 1;
    }
  }
  if (!rawRects.length) return { rects: [], maskedCount: 0, categories: {} };
  if (width > 0 && height > 0) {
    for (const rect of rawRects) {
      rect.x = Math.max(0, Math.min(width - 1, rect.x));
      rect.y = Math.max(0, Math.min(height - 1, rect.y));
      rect.w = Math.max(1, Math.min(width - rect.x, rect.w));
      rect.h = Math.max(1, Math.min(height - rect.y, rect.h));
    }
  }
  const rects = mergeRects(rawRects);
  return { rects, maskedCount: rects.length, categories };
}

function mergeRects(rects) {
  const list = rects
    .filter((rect) => rect && rect.w > 0 && rect.h > 0)
    .map((rect) => ({ x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) }))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const merged = [];
  for (const rect of list) {
    const target = merged.find((item) => (
      rect.x <= item.x + item.w && rect.x + rect.w >= item.x
      && rect.y <= item.y + item.h && rect.y + rect.h >= item.y
    ));
    if (!target) { merged.push({ ...rect }); continue; }
    const right = Math.max(target.x + target.w, rect.x + rect.w);
    const bottom = Math.max(target.y + target.h, rect.y + rect.h);
    target.x = Math.min(target.x, rect.x);
    target.y = Math.min(target.y, rect.y);
    target.w = right - target.x;
    target.h = bottom - target.y;
  }
  return merged;
}

/** 在 RGBA/BGRA Buffer 上涂圆角黑块；只动命中矩形内的像素。 */
function applyMaskToBitmap(bitmap, width, height, rects, { radius = MASK_RADIUS } = {}) {
  if (!Buffer.isBuffer(bitmap) || !width || !height) return { ok: false, reason: 'bad-bitmap' };
  if (bitmap.length < width * height * 4) return { ok: false, reason: 'bad-bitmap-length' };
  const r = Math.max(0, Math.min(Math.floor(radius), 24));
  for (const rect of rects || []) {
    const left = Math.max(0, Math.floor(rect.x));
    const top = Math.max(0, Math.floor(rect.y));
    const right = Math.min(width, Math.ceil(rect.x + rect.w));
    const bottom = Math.min(height, Math.ceil(rect.y + rect.h));
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        if (r > 0) {
          const cx = x < left + r ? left + r : (x > right - 1 - r ? right - 1 - r : x);
          const cy = y < top + r ? top + r : (y > bottom - 1 - r ? bottom - 1 - r : y);
          const dx = x - cx;
          const dy = y - cy;
          if (dx * dx + dy * dy > r * r) continue;
        }
        const offset = (y * width + x) * 4;
        bitmap[offset] = 0;
        bitmap[offset + 1] = 0;
        bitmap[offset + 2] = 0;
        bitmap[offset + 3] = 255;
      }
    }
  }
  return { ok: true };
}

/** OCR 摘要用：把命中的敏感段替换成 ████（不保留原文）；按行处理。 */
function redactText(text, mask = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    let next = line;
    const enabled = normalizeMask(mask);
    for (const rule of SENSITIVE_RULES) {
      if (enabled[rule.kind] === false) continue;
      rule.re.lastIndex = 0;
      next = next.replace(rule.re, (whole) => '█'.repeat(Math.min(12, Math.max(2, whole.length))));
    }
    if (enabled.address !== false) {
      const address = ADDRESS_RE.exec(next);
      if (address && address.index + address[0].length < next.length) {
        next = `${next.slice(0, address.index)}████`;
      }
    }
    out.push(next);
  }
  return out.join('\n').slice(0, MAX_OCR_SUMMARY);
}

function hasAnyMaskCategory(mask) {
  const normalized = normalizeMask(mask);
  return MASK_KEYS.some((key) => normalized[key]);
}

// ── Windows.Media.Ocr（PowerShell 5.1 / WinRT；PNG 走 stdin，不落盘）────────
// 返回 [{text, words:[{t,x,y,w,h}]}]；任何失败都明确抛错，由 captureAndMask 转成 code。
const OCR_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}
$base64 = [Console]::In.ReadToEnd()
if (-not $base64) { throw 'no-image-bytes' }
$bytes = [Convert]::FromBase64String($base64.Trim())
$stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
$writer = New-Object Windows.Storage.Streams.DataWriter($stream)
$writer.WriteBytes($bytes)
$storeTask = $writer.StoreAsync()
[void](Await $storeTask ([uint32]))
$writer.DetachStream()
$stream.Seek(0)
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) { throw 'no-ocr-engine' }
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$lines = @()
foreach ($line in $result.Lines) {
  $words = @()
  foreach ($word in $line.Words) {
    $rect = $word.BoundingRect
    $words += [ordered]@{
      t = [string]$word.Text
      x = [double]$rect.X
      y = [double]$rect.Y
      w = [double]$rect.Width
      h = [double]$rect.Height
    }
  }
  $lines += [ordered]@{ text = [string]$line.Text; words = $words }
}
Write-Output ('OCRJSON=' + (ConvertTo-Json -InputObject @($lines) -Depth 6 -Compress))
`;

function parseOcrStdout(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line = [...lines].reverse().find((item) => item.startsWith('OCRJSON='));
  if (!line) throw new Error('ocr-empty-output');
  const parsed = JSON.parse(line.slice('OCRJSON='.length));
  if (!parsed) return [];
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** PNG IHDR 的像素宽高；OCR 框与打码必须和 PNG 像素坐标一致。 */
function parsePngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (!(buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)) return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!width || !height || width > 20000 || height > 20000) return null;
  return { width, height };
}

function execFileAsync(execFileImpl, file, args, options, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFileImpl(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
    if (child && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(String(input || ''));
    }
  });
}

/**
 * @param {object} opts
 * @param {string} [opts.helperPath]       foreground.ps1 路径
 * @param {string} [opts.fixtureFile]      测试：直接读这个 JSON（不跑 PowerShell）
 * @param {string} [opts.captureFixture]   测试：用这张本地 PNG 冒充屏幕（不抓真实屏幕）
 * @param {(msg:string)=>void} [opts.log]
 * @param {Function} [opts.execFileImpl]   注入 execFile（测试）
 * @param {Function} [opts.now]
 * @param {number} [opts.helperTimeoutMs]
 * @param {number} [opts.ocrTimeoutMs]
 */
function createDesktopService({
  helperPath = '',
  fixtureFile = '',
  captureFixture = '',
  log = () => {},
  execFileImpl = execFile,
  now = () => Date.now(),
  helperTimeoutMs = 3000,
  ocrTimeoutMs = 12000,
  /** P67-S3-hotfix：PowerShell 子进程的 TEMP/TMP；默认数据目录 tmp，缺省回退系统临时目录。 */
  tempDir = '',
} = {}) {
  // Add-Type 会写临时文件；AppData\Local\Temp 可能被 ACL/防护拒绝，所以优先用 data/pet/tmp。
  const childTempDir = (() => {
    const explicit = String(tempDir || '').trim();
    const wanted = explicit || os.tmpdir();
    try {
      fs.mkdirSync(wanted, { recursive: true });
      if (fs.statSync(wanted).isDirectory()) return wanted;
    } catch {}
    return os.tmpdir();
  })();
  const childEnv = { ...process.env, TEMP: childTempDir, TMP: childTempDir };
  function readForegroundFixture() {
    try {
      return normalizeForeground(JSON.parse(fs.readFileSync(fixtureFile, 'utf8')));
    } catch {
      return { ok: false, reason: 'bad-fixture' };
    }
  }

  async function readForeground() {
    if (fixtureFile) return readForegroundFixture();
    if (!helperPath) return { ok: false, reason: 'helper-missing' };
    try {
      if (!fs.statSync(helperPath).isFile()) return { ok: false, reason: 'helper-missing' };
    } catch {
      return { ok: false, reason: 'helper-missing' };
    }
    try {
      const { stdout } = await execFileAsync(
        execFileImpl,
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperPath],
        { encoding: 'utf8', timeout: helperTimeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024, env: childEnv },
      );
      return parseHelperStdout(stdout);
    } catch (error) {
      return { ok: false, reason: error && error.killed ? 'timeout' : 'exec-failed' };
    }
  }

  async function runOcr(pngBuffer) {
    // PNG 走 stdin（base64）交给 PowerShell；不写临时文件、不落盘。
    const encoded = Buffer.from(OCR_SCRIPT, 'utf16le').toString('base64');
    const { stdout } = await execFileAsync(
      execFileImpl,
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: ocrTimeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: childEnv },
      pngBuffer.toString('base64'),
    );
    return parseOcrStdout(stdout);
  }

  function imagePixelSize(image) {
    try {
      const size = image.getSize();
      return { width: Math.max(1, Math.round(size.width)), height: Math.max(1, Math.round(size.height)) };
    } catch {
      return { width: 0, height: 0 };
    }
  }

  /**
   * 抓当前光标所在屏（或测试 fixture）→ Windows OCR → 打码 → 只返回打码后的 PNG。
   * 失败时绝不返回原图。
   */
  async function captureAndMask({ desktopCapturer, screen, nativeImage, mask } = {}) {
    let image = null;
    let sourceLabel = '';
    const maskOptions = normalizeMask(mask);
    if (!hasAnyMaskCategory(maskOptions)) return { ok: false, code: 'PET_MASK_ALL_OFF' };
    try {
      if (captureFixture) {
        image = nativeImage.createFromPath(captureFixture);
        sourceLabel = 'fixture';
      } else {
        if (!desktopCapturer || !screen) return { ok: false, code: 'PET_CAPTURE_UNAVAILABLE' };
        const cursor = screen.getCursorScreenPoint();
        const display = screen.getDisplayNearestPoint(cursor);
        const scale = Math.max(1, Math.min(3, Number(display.scaleFactor) || 1));
        const rawWidth = Math.max(320, Math.round(display.size.width * scale));
        const rawHeight = Math.max(240, Math.round(display.size.height * scale));
        // 先按长边 1920 请求缩略图，避免 4K 屏在内存里先解一张 7680 宽的图；随后再缩到 1280 给 OCR。
        const shrink = Math.min(1, 1920 / rawWidth);
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: {
            width: Math.max(320, Math.round(rawWidth * shrink)),
            height: Math.max(240, Math.round(rawHeight * shrink)),
          },
          fetchWindowIcons: false,
        });
        const source = (sources || []).find((item) => String(item.display_id) === String(display.id)) || (sources || [])[0];
        if (!source || !source.thumbnail || source.thumbnail.isEmpty()) return { ok: false, code: 'PET_CAPTURE_EMPTY' };
        image = source.thumbnail;
        sourceLabel = `display:${display.id}`;
      }
      if (!image || image.isEmpty()) return { ok: false, code: 'PET_CAPTURE_EMPTY' };
      let size = imagePixelSize(image);
      if (size.width > MAX_CAPTURE_WIDTH) {
        image = image.resize({ width: MAX_CAPTURE_WIDTH, quality: 'good' });
        size = imagePixelSize(image);
      }
      if (!size.width || !size.height) return { ok: false, code: 'PET_CAPTURE_EMPTY' };
      const sourcePng = image.toPNG();
      if (!sourcePng || !sourcePng.length) return { ok: false, code: 'PET_CAPTURE_EMPTY' };

      let ocrLines = [];
      try {
        ocrLines = await runOcr(sourcePng);
      } catch (error) {
        // OCR 不可用：明确失败，不把原图传给宿主。只记错误码/短消息，不记屏幕文字。
        log(`OCR 失败：${String(error?.message ?? error).slice(0, 120)}`);
        return { ok: false, code: 'PET_OCR_UNAVAILABLE' };
      }

      const bitmap = image.toBitmap();
      const pngSize = parsePngSize(sourcePng);
      if (!pngSize) return { ok: false, code: 'PET_CAPTURE_FORMAT' };
      if (bitmap.length !== pngSize.width * pngSize.height * 4) {
        // 像素格式/缩放对不上时不硬涂（会把框画错位置），明确失败。
        return { ok: false, code: 'PET_CAPTURE_FORMAT' };
      }
      const maskPlan = planMaskRects(ocrLines, maskOptions, { width: pngSize.width, height: pngSize.height });
      const applied = applyMaskToBitmap(bitmap, pngSize.width, pngSize.height, maskPlan.rects);
      if (!applied.ok) return { ok: false, code: 'PET_MASK_FAILED' };
      const maskedImage = nativeImage.createFromBitmap(bitmap, { width: pngSize.width, height: pngSize.height });
      if (!maskedImage || maskedImage.isEmpty()) return { ok: false, code: 'PET_MASK_FAILED' };
      const maskedPng = maskedImage.toPNG();
      if (!maskedPng || !maskedPng.length) return { ok: false, code: 'PET_MASK_FAILED' };
      if (maskedPng.length > MAX_SHOT_PNG_BYTES) return { ok: false, code: 'PET_SHOT_TOO_BIG' };

      const rawText = ocrLines.map((line) => String(line && line.text ? line.text : '')).join('\n');
      // P69：摘要与位图掩码同一口径——用户关掉的类别不再在摘要里“补打码”（旧的全量 mask 会过度脱敏）。
      const ocrSummary = redactText(rawText, maskOptions);
      return {
        ok: true,
        pngBase64: maskedPng.toString('base64'),
        width: pngSize.width,
        height: pngSize.height,
        bytes: maskedPng.length,
        maskedCount: maskPlan.maskedCount,
        categories: maskPlan.categories,
        ocrText: ocrSummary,
        ocrLines: ocrLines.length,
        source: sourceLabel,
        at: new Date(now()).toISOString(),
      };
    } catch {
      return { ok: false, code: 'PET_CAPTURE_FAILED' };
    }
  }

  return {
    readForeground,
    captureAndMask,
    runOcr,
    // 纯逻辑也挂出来，方便 main / 测试/后续 S6 直接用同一份规则。
    normalizeEyes,
    normalizeForeground,
    parseHelperStdout,
    parseOcrStdout,
    parsePngSize,
    findSensitiveMatches,
    planMaskRects,
    applyMaskToBitmap,
    redactText,
    hasAnyMaskCategory,
    mergeRects,
    foregroundKey,
    publicForeground,
    fullscreenAction,
    shouldPollForeground,
    shouldSendFullForeground,
    DEFAULT_EYES,
    MASK_KEYS,
    MAX_CAPTURE_WIDTH,
    MAX_SHOT_PNG_BYTES,
    MAX_OCR_SUMMARY,
  };
}

module.exports = {
  createDesktopService,
  normalizeEyes,
  normalizeForeground,
  parseHelperStdout,
  parseOcrStdout,
  parsePngSize,
  findSensitiveMatches,
  planMaskRects,
  applyMaskToBitmap,
  redactText,
  hasAnyMaskCategory,
  mergeRects,
  foregroundKey,
  publicForeground,
  fullscreenAction,
  shouldPollForeground,
  shouldSendFullForeground,
  DEFAULT_EYES,
  MASK_KEYS,
  MAX_CAPTURE_WIDTH,
  MAX_SHOT_PNG_BYTES,
  MAX_OCR_SUMMARY,
};
