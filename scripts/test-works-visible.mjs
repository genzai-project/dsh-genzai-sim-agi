#!/usr/bin/env node
/**
 * P57-R14：她能看到自己的作品（画画命令回图）。
 *
 * 钉住：
 * 1. `src/command-images.js`：只认 paint 命令的 result.artifacts；最多 2 张、每张 ≤2MB；
 *    根守门（realpath）；文件不存在/坏图/超大不抛；图片块只有 mimeType/data；
 *    正文清洗把绝对路径换成「（成片 N）」；
 * 2. `mcp-snowluma-safe.js` 的 `home_command`：**只在 main** 面追加 image 内容块；
 *    paint/bili 等子会话行为不变（不加图、正文保持原样）；
 * 3. 主循环拿到的工具结果 = 文本 + image 块，且正文不含本机绝对路径。
 *
 * 不启动 DSH/QQ/桥接；临时根只用 %TEMP%/genzai-*。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { z } from 'zod';

import {
  COMMAND_IMAGE_LIMITS, COMMAND_IMAGE_MIMES, collectCommandImages, detectCommandImageMime,
  paintArtifactsOf, sanitizeCommandForModel,
} from '../src/command-images.js';
import { MCP_PREFIX, allowedToolFor as genzaiToolAllowedFor, qqAllowedToolFor } from '../src/tool-scope.js';
import { planVisionImage, shrinkForVision, VISION_BASE64_MAX } from '../src/vision-image.js';
import { createBiliOwnerLookup } from '../src/bili-owner-lookup.js';

let passed = 0;
let failed = 0;
function ok(condition, label, extra = '') {
  if (condition) { passed += 1; console.log(`✓ ${label}`); }
  else { failed += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const roots = [];
function tempRoot(tag = 'works') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-works-${tag}-`));
  if (!dir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  return dir;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

function writeFileAt(dir, name, buffer) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, buffer);
  return file;
}

const commandOf = (artifacts, extra = {}) => ({
  id: 'cmd-20261207-0001',
  target: 'paint',
  goal: '画一张海边的她',
  state: 'done',
  createdAt: '2026-12-07T12:00:00.000Z',
  updatedAt: '2026-12-07T12:01:00.000Z',
  result: { ok: true, summary: '画好了', artifacts, ...extra },
});

/** 用假 transport 加载 mcp-snowluma-safe.js（与 test-mobile-media 同一套路）。 */
function loadMcpTools({ fetchImpl, dataHome }) {
  const tools = new Map();
  const source = fs.readFileSync(new URL('../src/mcp-snowluma-safe.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace("const __dirname = path.dirname(fileURLToPath(import.meta.url));", "const __dirname = '/fixture/src';")
    .replace('await server.connect(new StdioServerTransport());', 'server.connect(new StdioServerTransport());');
  class McpServer {
    constructor() { this.tool = (name, description, schema, callback) => tools.set(name, { schema, callback }); }
    connect() {}
  }
  vm.runInNewContext(source, {
    McpServer,
    StdioServerTransport: class {},
    z,
    URL,
    URLSearchParams,
    fetch: fetchImpl,
    AbortSignal,
    http: { request: () => { throw new Error('test did not inject http'); } },
    process,
    setTimeout,
    clearTimeout,
    console,
    Buffer,
    path,
    fs,
    SENSITIVE_RE: { test: () => false },
    serializeModelData: (value) => JSON.stringify(value),
    EMOTION_LABELS: {},
    dataPaths: () => ({ home: dataHome }),
    collectCommandImages,
    sanitizeCommandForModel,
    planVisionImage,
    shrinkForVision,
    VISION_BASE64_MAX,
    DEFAULT_PAINT_OUTPUT_DIR: path.join(dataHome, '__default_paint__'),
    MCP_PREFIX,
    genzaiToolAllowedFor,
    qqAllowedToolFor,
    createBiliOwnerLookup,
  });
  return async (name, arguments_ = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} should be registered`);
    return tool.callback(z.object(tool.schema).parse(arguments_));
  };
}

function withScope(scope, fn) {
  const previous = process.env.GENZAI_TOOL_SCOPE;
  if (scope === null || scope === undefined) delete process.env.GENZAI_TOOL_SCOPE;
  else process.env.GENZAI_TOOL_SCOPE = scope;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.GENZAI_TOOL_SCOPE;
    else process.env.GENZAI_TOOL_SCOPE = previous;
  }
}

try {
  // ── A. 纯规则 ─────────────────────────────────────────────────────────
  eq(COMMAND_IMAGE_LIMITS.maxImages, 2, 'R14：最多 2 张');
  eq(COMMAND_IMAGE_LIMITS.maxBytes, 2 * 1024 * 1024, 'R14：每张 ≤2MB');
  ok(COMMAND_IMAGE_MIMES.includes('image/png') && COMMAND_IMAGE_MIMES.includes('image/jpeg')
    && COMMAND_IMAGE_MIMES.includes('image/webp'), 'R14：只认 png/jpg/webp');
  eq(detectCommandImageMime(PNG), 'image/png', 'R14：PNG 魔数');
  eq(detectCommandImageMime(JPG), 'image/jpeg', 'R14：JPEG 魔数');
  eq(detectCommandImageMime(Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'image/webp', 'R14：WebP 魔数');
  eq(detectCommandImageMime(Buffer.from('not an image')), '', 'R14：坏图不认');
  ok(paintArtifactsOf(commandOf(['D:\\a.png'])).length === 1, 'R14：paint 命令取 artifacts');
  ok(paintArtifactsOf({ target: 'work', result: { artifacts: ['D:\\a.png'] } }).length === 0, 'R14：非 paint 命令不取');
  ok(paintArtifactsOf({ target: 'paint', result: { artifacts: [] } }).length === 0, 'R14：没有 artifacts 不取');
  ok(paintArtifactsOf({ target: 'paint', result: { artifacts: ['  ', 'D:\\a.png', 3] } }).length === 2,
    'R14：空值/非字符串被丢掉');
  ok(paintArtifactsOf({ target: 'paint', result: { artifacts: Array.from({ length: 30 }, (_, i) => `D:\\${i}.png`) } }).length === 20,
    'R14：artifacts 最多收 20 个');

  // ── B. 收集：2 张、体积、坏图、根守门 ────────────────────────────────
  {
    const base = tempRoot('collect');
    const paint = path.join(base, 'paint');
    ok(collectCommandImages(commandOf([]), { roots: [paint] }).ok === true, 'R14：没有 artifacts 返回空结果');
    const none = collectCommandImages(commandOf(['D:\\missing.png']), { roots: [paint] });
    ok(none.ok === true && none.images.length === 0, 'R14：文件不存在不抛、不加图');
    ok(none.notes.some((line) => /不在允许的画画目录|不在了/.test(line)), 'R14：缺失文件给一行说明');
    ok(!JSON.stringify(none).includes('missing.png'), 'R14：说明里不带路径');

    const pngA = writeFileAt(paint, 'a.png', PNG);
    const jpgB = writeFileAt(paint, 'b.jpg', JPG);
    const pngC = writeFileAt(paint, 'c.png', PNG);
    const collected = collectCommandImages(commandOf([pngA, jpgB, pngC]), { roots: [paint] });
    eq(collected.ok, true, 'R14：收集 ok');
    eq(collected.images.length, 2, 'R14：最多 2 张');
    eq(collected.images[0].type, 'image', 'R14：image 块 type=image');
    eq(collected.images[0].mimeType, 'image/png', 'R14：第一张 mime 来自魔数');
    eq(collected.images[1].mimeType, 'image/jpeg', 'R14：第二张 mime 来自魔数');
    eq(collected.images[0].data, PNG.toString('base64'), 'R14：base64 与文件一致');
    ok(!('path' in collected.images[0]) && !('name' in collected.images[0]), 'R14：图片块不带路径/文件名');
    eq(collected.attached.length, 2, 'R14：attached 记录 2 个路径（只给清洗用）');
    ok(!JSON.stringify(collected.images).includes(paint), 'R14：图片块序列化后不含根目录');
    ok(collected.notes.some((line) => /还有 1 张成片/.test(line)), 'R14：超过 2 张有一行说明');

    // 超大：2MB+1 跳过，小的仍给。
    const big = writeFileAt(paint, 'big.png', Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024 + 1 - PNG.length)]));
    const withBig = collectCommandImages(commandOf([big, pngA]), { roots: [paint] });
    eq(withBig.images.length, 1, 'R14：2MB+1 那张跳过');
    eq(withBig.images[0].mimeType, 'image/png', 'R14：跳过超大后给下一张');
    ok(withBig.notes.some((line) => /太大/.test(line)), 'R14：超大给一行说明');
    ok(!JSON.stringify(withBig.notes).includes('big.png'), 'R14：超大说明不带文件名');

    // 坏图 / 根外 / 子目录。
    const bad = writeFileAt(paint, 'bad.png', Buffer.from('this is not a png at all'));
    const withBad = collectCommandImages(commandOf([bad]), { roots: [paint] });
    eq(withBad.images.length, 0, 'R14：坏图不加');
    ok(withBad.notes.some((line) => /格式不对/.test(line)), 'R14：坏图给一行说明');
    ok(!JSON.stringify(withBad).includes(bad), 'R14：坏图说明不带路径');
    const outside = writeFileAt(path.join(base, 'outside'), 'secret.png', PNG);
    const out = collectCommandImages(commandOf([outside]), { roots: [paint] });
    eq(out.images.length, 0, 'R14：根外文件不读');
    ok(out.notes.some((line) => /允许的画画目录/.test(line)), 'R14：根外给一行说明');
    const nested = writeFileAt(path.join(paint, 'sub'), 'n.png', PNG);
    eq(collectCommandImages(commandOf([nested]), { roots: [paint] }).images.length, 1, 'R14：画根子目录可读');
    eq(collectCommandImages(commandOf([pngA]), { roots: [] }).ok, false, 'R14：没有允许根 → 失败（不猜路径）');

    // 清洗：序列化前把绝对路径换掉。
    const command = commandOf([pngA, big]);
    const sanitized = sanitizeCommandForModel(command, { attached: [pngA] });
    const text = JSON.stringify(sanitized);
    ok(!text.includes(pngA) && !text.includes(paint), 'R14：清洗后正文不含绝对路径');
    ok(text.includes('（成片 1，已作为图片内容给出）'), 'R14：已给图的成片写成标签');
    ok(text.includes('（成片 2，没有放进上下文）'), 'R14：没给图的成片写成标签');
    eq(command.result.artifacts[0], pngA, 'R14：清洗不改原命令对象');
  }

  // ── C. MCP home_command：只在 main 面回图 ────────────────────────────
  {
    const dataHome = tempRoot('mcp');
    const paint = path.join(dataHome, 'paint');
    const imgA = writeFileAt(paint, 'a.png', PNG);
    const imgB = writeFileAt(paint, 'b.jpg', JPG);
    const command = commandOf([imgA, imgB]);
    const reply = { ok: true, command, now: '2026-12-07 20:00' };
    const call = () => withScope('main', () => loadMcpTools({
      fetchImpl: async () => Response.json(reply),
      dataHome,
    }))('home_command', { key: 'subsystem:main', token: 'fixture-token', action: 'status', id: command.id });
    const result = await call();
    eq(result.isError, undefined, 'R14-MCP：home_command 不报错');
    ok(Array.isArray(result.content) && result.content.length === 3, 'R14-MCP：text + 2 张图');
    const textBlock = result.content[0];
    const imageBlocks = result.content.filter((block) => block.type === 'image');
    eq(textBlock.type, 'text', 'R14-MCP：第一块是文本');
    eq(imageBlocks.length, 2, 'R14-MCP：追加 2 个 image 块');
    eq(imageBlocks[0].mimeType, 'image/png', 'R14-MCP：第一张 png');
    eq(imageBlocks[1].mimeType, 'image/jpeg', 'R14-MCP：第二张 jpeg');
    eq(imageBlocks[0].data, PNG.toString('base64'), 'R14-MCP：base64 正确');
    ok(!('path' in imageBlocks[0]) && !('name' in imageBlocks[0]), 'R14-MCP：图片块不带路径');
    ok(!String(textBlock.text).includes(imgA) && !String(textBlock.text).includes(dataHome),
      'R14-MCP：给模型看的正文不含绝对路径');
    ok(String(textBlock.text).includes('（成片 1，已作为图片内容给出）'), 'R14-MCP：正文保留成片标签');
    ok(String(textBlock.text).includes('已作为图片内容给出：2 张'), 'R14-MCP：正文注明给了几张');
    ok(!String(textBlock.text).includes(PNG.toString('base64')), 'R14-MCP：正文不含 base64');
  }

  {
    // 3 张 → 最多 2 张；第 3 张有说明。
    const dataHome = tempRoot('mcp-max');
    const paint = path.join(dataHome, 'paint');
    const files = [0, 1, 2].map((i) => writeFileAt(paint, `${i}.png`, PNG));
    const reply = { ok: true, command: commandOf(files) };
    const result = await withScope('main', () => loadMcpTools({ fetchImpl: async () => Response.json(reply), dataHome }))(
      'home_command', { key: 'subsystem:main', token: 't', action: 'wait', id: 'cmd' },
    );
    eq(result.content.filter((block) => block.type === 'image').length, 2, 'R14-MCP：3 张只给 2 张');
    ok(/还有 1 张成片/.test(String(result.content[0].text)), 'R14-MCP：第 3 张有说明');
  }

  {
    // 文件不存在/坏图：不抛、不加图、只加说明，正文路径仍被洗掉。
    const dataHome = tempRoot('mcp-bad');
    const paint = path.join(dataHome, 'paint');
    const missing = path.join(paint, 'missing.png');
    const bad = writeFileAt(paint, 'bad.png', Buffer.from('broken'));
    const reply = { ok: true, command: commandOf([missing, bad]) };
    const result = await withScope('main', () => loadMcpTools({ fetchImpl: async () => Response.json(reply), dataHome }))(
      'home_command', { key: 'subsystem:main', token: 't', action: 'status', id: 'cmd' },
    );
    eq(result.content.length, 1, 'R14-MCP：坏图/缺图只剩文本');
    const text = String(result.content[0].text);
    ok(!text.includes(missing) && !text.includes(bad) && !text.includes(dataHome), 'R14-MCP：坏图/缺图路径不外泄');
    ok(text.includes('没有放进上下文'), 'R14-MCP：坏图/缺图有说明');
  }

  {
    // 非 paint 命令：不加图、不改正文（工作命令行为不变）。
    const dataHome = tempRoot('mcp-work');
    const reply = { ok: true, command: { id: 'cmd-w', target: 'work', state: 'done', result: { ok: true, summary: '写完了', artifacts: ['D:\\work\\out.md'] } } };
    const result = await withScope('main', () => loadMcpTools({ fetchImpl: async () => Response.json(reply), dataHome }))(
      'home_command', { key: 'subsystem:main', token: 't', action: 'status', id: 'cmd-w' },
    );
    eq(result.content.length, 1, 'R14-MCP：非 paint 命令只有文本');
    ok(JSON.parse(String(result.content[0].text)).command.target === 'work', 'R14-MCP：非 paint 正文原样');
  }

  {
    // paint/bili 子会话：不追加图片（行为不变）。
    const dataHome = tempRoot('mcp-paint');
    const paint = path.join(dataHome, 'paint');
    const image = writeFileAt(paint, 'a.png', PNG);
    const reply = { ok: true, command: commandOf([image]) };
    const result = await withScope('paint', () => loadMcpTools({ fetchImpl: async () => Response.json(reply), dataHome }))(
      'home_command', { key: 'subsystem:paint', token: 't', action: 'status', id: 'cmd' },
    );
    eq(result.content.length, 1, 'R14-MCP：paint 子会话不追加 image');
    eq(result.content.filter((block) => block.type === 'image').length, 0, 'R14-MCP：paint 子会话 0 张图');
    ok(String(result.content[0].text).includes('cmd-20261207-0001'), 'R14-MCP：paint 正文保持原样');
    const bili = await withScope('bili', () => loadMcpTools({ fetchImpl: async () => Response.json(reply), dataHome }))(
      'home_command', { key: 'subsystem:bili', token: 't', action: 'status', id: 'cmd' },
    );
    eq(bili.content.filter((block) => block.type === 'image').length, 0, 'R14-MCP：bili 子会话 0 张图');
  }
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failed) {
  console.error(`\n✗ test-works-visible 失败 ${failed} 项（通过 ${passed}）`);
  process.exit(1);
}
console.log(`\n✓ test-works-visible 通过（${passed} 断言：回图规则/上限/坏图/路径清洗/main-only/主循环可拿）`);
