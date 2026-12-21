#!/usr/bin/env node
/**
 * P56-R6a：手机 → 她的图片。
 *
 * 钉住：
 * 1. `src/console-chat.js`：记录可选 `image:{id,mime,bytes}`（只元数据，path/base64 被丢掉），
 *    非法元数据整条 image 不写，现有打码/截断/去重键不变；
 * 2. `src/subsystems/console-inbox.js`：条目可选 `image:{path,mime,bytes}`（绝对路径 + 白名单
 *    mime + 正整数 bytes，**不存 base64**）；坏 image 只丢图、条目照收；旧条目/上限/TTL 兼容；
 * 3. `console-chat-service.sendOwner(...,{image})`：记录只有元数据、收件箱只有路径、
 *    内容块带 base64、文本块尾加「（附一张图片）」；文件读不出来退化成纯文本；幂等不重复；
 * 4. 桥接 wait 的 `console` 事件：`messages[]` 带 `image:{path,mime,bytes}`，不读文件；
 * 5. MCP `home_subsystem(wait)`：把 uploads 内的图读成 `{type:'image'}` 内容块（realpath/大小/
 *    magic 校验），路径与 base64 不进给模型看的正文；越界/坏 magic/超大只加一行说明；
 * 6. `mobile-service.upload` + `store.findImage`：magic/大小/类型/路径守门；
 * 7. `mobile-chat` 的 `send {imageId}`：只从 uploads 取图、把 `{id,mime,bytes,path}` 交给
 *    sendOwner、记录/回执只有元数据；坏 imageId/找不到/超大都有明确 MOBILE_* 码。
 *
 * 不启动 DSH/桥接、不联网、不写项目 data/；临时根只用 %TEMP%/genzai-*。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { z } from 'zod';
import {
  CONSOLE_IMAGE_MAX_BYTES, normalizeConsoleImage, normalizeConsoleRecord,
} from '../src/console-chat.js';
import {
  appendConsoleMessage, normalizeConsoleInbox, peekConsoleMessages, readConsoleInbox,
  takeConsoleMessages,
} from '../src/subsystems/console-inbox.js';
import { createConsoleChatService } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-service.js';
import { appendConsoleRecord, readConsoleRecords } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-store.js';
import { createMobileStore } from '../src/mobile/store.js';
import { planVisionImage, shrinkForVision, VISION_BASE64_MAX } from '../src/vision-image.js';
import { createBiliOwnerLookup } from '../src/bili-owner-lookup.js';
import { BODY_LIMIT, IMAGE_MAX_BYTES_DEFAULT, IMAGE_MAX_BYTES_HARD, checkBodySize } from '../src/mobile/policy.js';
import { createMobileService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-service.js';
import { MAX_UPLOAD_BYTES, UPLOAD_TIMEOUT_MS, readBody } from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import {
  IMAGE_COMPRESS_MIME, IMAGE_LONG_EDGE_LIMIT, UPLOAD_DEFAULT_MAX_BYTES, UPLOAD_MAX_BYTES,
  decideImageSend, planImageCompression,
} from '../plugins/dsh-genzai-sim-agi/mobile/client-core.js';
import { createMobileApiService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-api.js';
import {
  mobileDeliveryHostPath, readMobileDeliveryHost, requestMobileDelivery,
} from '../src/mobile-delivery-tool.js';
import { commandsPath } from '../src/subsystems/commands.js';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { readSubsystemState } from '../src/subsystems/state.js';
import { createMobileChatBridge, MOBILE_IMAGE_ID_RE } from '../plugins/dsh-genzai-sim-agi/lib/mobile-chat.js';
import { aeadEncrypt, b64uEncode, randomBytes, utf8 } from '../src/mobile/crypto.js';
import { VERSION, createReplayWindow, envelopeNonce } from '../src/mobile/protocol.js';
import { appendShortTerm } from '../src/memory-v2.js';
import { EMOTION_LABELS } from '../src/sticker-semantics.js';

let failures = 0;
function ok(condition, label, extra = '') {
  if (condition) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); }
}
const roots = [];

function tempRoot(tag = 'media') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-mobile-${tag}-`));
  if (!dir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'memory-v2'), { recursive: true });
  return dir;
}

// 四种合法 magic（长度 ≥12，足够 detectMagic 判型）。
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const GIF = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const WEBP = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

function writeFileAt(dir, name, buffer) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, buffer);
  return file;
}

/** uploads 里的一张真图（`<数据根>/mobile/uploads/<date>/<id>.png`）。 */
function writeUploadPng(dataRoot, imageId, buffer = PNG) {
  const date = new Date().toISOString().slice(0, 10);
  return writeFileAt(path.join(dataRoot, 'mobile', 'uploads', date), `${imageId}.png`, buffer);
}

/** 与 mobile-service 的 upload AAD 逐字节一致（测试自己造密文，不经过网关）。 */
function uploadCipher({ key, sid, ctr, ts, mime, bytes, plain }) {
  const aad = utf8(`genzai-mobile/v1 upload\n${VERSION}\n${sid}\n${ctr}\n${ts}\n${mime}\n${bytes}`);
  return aeadEncrypt(key, envelopeNonce('c2s', ctr), aad, plain);
}

function fakeSession(sid, key) {
  return {
    sid,
    deviceId: 'dev-a',
    keys: { c2sKey: key, s2cKey: key },
    c2sWindow: createReplayWindow(),
    sendCtr: 0,
    sendQueue: Promise.resolve(),
    c2sCount: 0,
    s2cCount: 0,
    closed: false,
    sse: null,
  };
}

function makeConsoleService(dir, {
  state = { running: true, starting: false, waiting: false, turnActive: false, sessionId: 'main-session-1' },
  deliver = async () => ({ ok: true, mode: 'wait' }),
  calls = [],
  logs = [],
} = {}) {
  const character = { id: 'char-x', name: '小测', dir };
  return createConsoleChatService({
    readCurrentCharacter: () => character,
    characterPaths: (id) => ({ id, dir }),
    readSubsystemState: () => ({ sessions: { main: 'main-session-1' } }),
    readQqConfig: () => ({ config: { ownerQQ: '100200300', timezone: 'Asia/Shanghai' } }),
    pluginLog: (message) => logs.push(String(message)),
    appendShortTerm,
    appendConsoleRecord,
    supervisor: {
      consoleState: () => state,
      deliverConsole: async (text, opts = {}) => { calls.push({ text, opts }); return deliver(text, opts); },
    },
  });
}

/** 用假 transport 加载 mcp-snowluma-safe.js（与 test-audit-security-mcp.mjs 同一套路）。 */
function loadMcpTools({ fetchImpl, dataHome, httpImpl }) {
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
  // P74-R6：home_subsystem(wait) 改走 node:http 长轮询（agentApiLongPoll）——测试需注入 httpImpl。
  http: httpImpl ?? { request: () => { throw new Error('test did not inject http'); } },
    process,
    setTimeout,
    clearTimeout,
    console,
    Buffer,
    path,
    fs,
    SENSITIVE_RE: { test: () => false },
    serializeModelData: (value) => JSON.stringify(value),
    EMOTION_LABELS,
    // P56-R6a：数据根由 data-home 解析；测试用临时根（uploads 就在这里）。
    dataPaths: () => ({ home: dataHome }),
    // P57-R18-fix2：给模型看的大图预览（VM 里没有 import，显式注入）。
    planVisionImage,
    shrinkForVision,
    VISION_BASE64_MAX,
    createBiliOwnerLookup,
  });
  return async (name, arguments_ = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} should be registered`);
    return tool.callback(z.object(tool.schema).parse(arguments_));
  };
}

try {
  // ── A. 记录归一：image 只留元数据 ─────────────────────────────────────
  {
    const rec = normalizeConsoleRecord({
      role: 'owner', text: '看图',
      image: { id: 'img-1', mime: 'image/png', bytes: 1234, path: 'D:\\secret\\a.png', data: 'BASE64' },
    });
    ok(rec.image?.id === 'img-1' && rec.image?.mime === 'image/png' && rec.image?.bytes === 1234,
      '记录：合法 image 元数据保留', JSON.stringify(rec.image));
    ok(!('path' in rec.image) && !('data' in rec.image), '记录：path/base64 被丢掉');
    ok(!JSON.stringify(rec).includes('secret') && !JSON.stringify(rec).includes('BASE64'), '记录：正文里没有路径/base64');

    for (const [label, image] of [
      ['缺 id', { mime: 'image/png', bytes: 10 }],
      ['mime 不在白名单', { id: 'img-1', mime: 'image/bmp', bytes: 10 }],
      ['bytes=0', { id: 'img-1', mime: 'image/png', bytes: 0 }],
      ['bytes 超限', { id: 'img-1', mime: 'image/png', bytes: CONSOLE_IMAGE_MAX_BYTES + 1 }],
      ['id 带控制字符', { id: 'img\n1', mime: 'image/png', bytes: 10 }],
      ['不是对象', 'nope'],
    ]) {
      const bad = normalizeConsoleRecord({ role: 'owner', text: '看图', image });
      ok(bad && bad.image === undefined, `记录：非法 image（${label}）不写键`);
      ok(bad && bad.text === '看图', `记录：非法 image（${label}）正文照收`);
    }
    const plain = normalizeConsoleRecord({ role: 'owner', text: '没图' });
    ok(plain.image === undefined, '记录：没有 image 时不写键（P46 形状不变）');
    ok(normalizeConsoleImage({ id: 'x', mime: 'image/gif', bytes: 1 }) !== null, 'normalizeConsoleImage：gif 合法');
    ok(normalizeConsoleImage({ id: 'x', mime: 'image/gif', bytes: 1, path: 'x' })?.path === undefined,
      'normalizeConsoleImage：不返回 path');
    // P65-R8：文件元数据与图片同一口径（只元数据；路径丢弃）。
    const fileRecord = normalizeConsoleRecord({
      role: 'owner', text: '文件在下面',
      file: { id: 'B'.repeat(22), mime: 'application/pdf', bytes: 99, name: '合同.pdf', path: 'D:\\secret\\合同.pdf' },
    });
    ok(fileRecord.file?.name === '合同.pdf', '记录：合法 file 保留元数据');
    ok(fileRecord.file?.path === undefined && !JSON.stringify(fileRecord).includes('secret'),
      '记录：file 的 path 被丢掉');
    ok(normalizeConsoleRecord({ role: 'owner', text: 'x', file: { id: 'B'.repeat(22), mime: 'application/x-msdownload', bytes: 1, name: 'a.exe' } }).file === undefined,
      '记录：白名单外文件 mime 不写键');
  }

  // ── B. 收件箱：条目可选 image（只存路径） ─────────────────────────────
  {
    const dir = tempRoot('inbox');
    const uploadsDir = path.join(dir, 'mobile', 'uploads', '2026-12-02');
    const file = writeFileAt(uploadsDir, 'img-a.png', PNG);
    const at = new Date().toISOString();
    const appended = appendConsoleMessage(dir, {
      id: 'cm-img-1', at, text: '看图\n（附一张图片）',
      image: { path: file, mime: 'image/png', bytes: PNG.length },
    });
    ok(appended.ok === true && appended.entry.image?.path === file, '收件箱：append 带 image 路径', JSON.stringify(appended.entry));
    const inboxText = fs.readFileSync(path.join(dir, 'subsystems', 'console-inbox.json'), 'utf8');
    ok(!inboxText.includes(PNG.toString('base64')), '收件箱：不存 base64');
    ok(inboxText.includes(JSON.stringify(file).slice(1, -1)), '收件箱：存绝对路径（转义后）');
    const peeked = peekConsoleMessages(dir, { limit: 5 }).messages[0];
    ok(peeked?.image?.mime === 'image/png' && peeked?.image?.bytes === PNG.length, '收件箱：peek 原样带出 image');
    const taken = takeConsoleMessages(dir, { limit: 5 }).messages[0];
    ok(taken?.image?.path === file, '收件箱：take 原样带出 image');
    ok(readConsoleInbox(dir).items[0].image.path === file, '收件箱：读回后 image 仍在');

    // 坏 image：只丢图，条目照收。
    const badDir = tempRoot('inbox-bad');
    const cases = [
      ['相对路径', { path: 'mobile/uploads/a.png', mime: 'image/png', bytes: 10 }],
      ['mime 不在白名单', { path: path.join(badDir, 'a.bmp'), mime: 'image/bmp', bytes: 10 }],
      ['bytes=0', { path: path.join(badDir, 'a.png'), mime: 'image/png', bytes: 0 }],
      ['bytes 超限', { path: path.join(badDir, 'a.png'), mime: 'image/png', bytes: CONSOLE_IMAGE_MAX_BYTES + 1 }],
      ['路径带控制字符', { path: `${badDir}\u0000/a.png`, mime: 'image/png', bytes: 10 }],
    ];
    for (const [label, image] of cases) {
      const entry = appendConsoleMessage(badDir, { id: `cm-bad-${label}`, text: `文字 ${label}`, image });
      ok(entry.ok === true && entry.entry.image === undefined, `收件箱：坏 image（${label}）只丢图`, JSON.stringify(entry.entry));
      ok(entry.entry.text.includes(label), `收件箱：坏 image（${label}）正文照收`);
    }

    // 旧条目（没有 image）与坏 image 的既有文件都能读。
    fs.writeFileSync(path.join(dir, 'subsystems', 'console-inbox.json'), JSON.stringify({
      version: 1,
      items: [
        { id: 'old-1', at, text: '旧条目', consumedAt: 0 },
        { id: 'old-2', at, text: '坏图条目', image: { path: 'relative.png', mime: 'image/png', bytes: 1 }, consumedAt: 0 },
      ],
      updatedAt: at,
    }));
    const normalized = normalizeConsoleInbox(JSON.parse(fs.readFileSync(path.join(dir, 'subsystems', 'console-inbox.json'), 'utf8')));
    ok(normalized.items.length === 2 && normalized.items[0].image === undefined && normalized.items[1].image === undefined,
      '收件箱：旧条目/坏 image 容忍（不整份删）');
  }

  // ── C. 上传：magic / 大小 / 类型 / 路径守门（真 store + 真 service） ──
  const dataRoot = tempRoot('data');
  const store = createMobileStore({ root: dataRoot });
  const mobileService = createMobileService({ store, config: {}, log: () => {} });
  const uploadKey = randomBytes(32);
  const uploadSession = fakeSession('sid-upload', uploadKey);
  let uploadCtr = 0;
  function uploadOnce({ mime, plain, imageId = b64uEncode(randomBytes(16)), declared, ctr = ++uploadCtr }) {
    const bytes = declared === undefined ? plain.length : declared;
    const ts = Date.now();
    const body = Buffer.from(uploadCipher({ key: uploadKey, sid: uploadSession.sid, ctr, ts, mime, bytes, plain }));
    return mobileService.upload(uploadSession, {
      'x-genzai-sid': uploadSession.sid,
      'x-genzai-ctr': String(ctr),
      'x-genzai-ts': String(ts),
      'x-genzai-mime': mime,
      'x-genzai-bytes': String(bytes),
      'x-genzai-image-id': imageId,
    }, body);
  }
  const goodId = b64uEncode(randomBytes(16));
  const uploaded = uploadOnce({ mime: 'image/png', plain: PNG, imageId: goodId });
  ok(uploaded.ok === true && uploaded.image?.mime === 'image/png' && uploaded.image?.id === goodId,
    '上传：合法 png 通过', JSON.stringify(uploaded));
  const uploadsRoot = path.join(dataRoot, 'mobile', 'uploads');
  const foundUpload = store.findImage(goodId, { scope: 'uploads' });
  ok(foundUpload.ok === true && foundUpload.file.startsWith(fs.realpathSync(uploadsRoot)),
    '上传：文件落在 uploads 内（realpath）', JSON.stringify(foundUpload));
  ok(fs.readFileSync(foundUpload.file).equals(PNG), '上传：落盘字节与明文一致');
  ok(uploadOnce({ mime: 'image/png', plain: JPG }).code === 'MOBILE_UPLOAD_MAGIC', '上传：magic 与 mime 不符 → MOBILE_UPLOAD_MAGIC');
  ok(uploadOnce({ mime: 'image/bmp', plain: PNG }).code === 'MOBILE_UPLOAD_TYPE', '上传：白名单外类型 → MOBILE_UPLOAD_TYPE');
  ok(uploadOnce({ mime: 'image/png', plain: PNG, declared: 24 * 1024 * 1024 + 1 }).code === 'MOBILE_UPLOAD_TOO_LARGE',
    '上传：超过 24MB 硬顶 → MOBILE_UPLOAD_TOO_LARGE');
  ok(uploadOnce({ mime: 'image/png', plain: PNG, declared: PNG.length + 1 }).code === 'MOBILE_ENVELOPE_MALFORMED',
    '上传：密文长度不对 → MOBILE_ENVELOPE_MALFORMED');
  ok(store.findImage(path.relative(process.cwd(), foundUpload.file), { scope: 'uploads' }).ok === false,
    '上传：按路径当 id 找不到（只按 16B id 找）');

  // ── C2. P57-R12：20MB 默认 / 24MB 硬顶 / 密文体量 / 超时 / 压缩决策 ──
  {
    ok(IMAGE_MAX_BYTES_DEFAULT === 20 * 1024 * 1024, 'R12：图片默认上限 20MB');
    ok(IMAGE_MAX_BYTES_HARD === 24 * 1024 * 1024, 'R12：图片硬顶 24MB');
    ok(UPLOAD_DEFAULT_MAX_BYTES === IMAGE_MAX_BYTES_DEFAULT && UPLOAD_MAX_BYTES === IMAGE_MAX_BYTES_HARD,
      'R12：手机端常量与服务端上限一致');
    ok(BODY_LIMIT.upload === IMAGE_MAX_BYTES_HARD + 64 * 1024, 'R12：密文上限 = 硬顶 + 64KB 余量');
    ok(MAX_UPLOAD_BYTES === BODY_LIMIT.upload, 'R12：网关上传体量 = 密文上限');
    ok(UPLOAD_TIMEOUT_MS >= 60_000, 'R12：大图上传超时 ≥60 秒');

    // 20MB 明文能走完整条 upload（加密→解密→magic→落盘）。
    const bigPlain = Buffer.concat([PNG, Buffer.alloc(20 * 1024 * 1024 - PNG.length)]);
    ok(bigPlain.length === 20 * 1024 * 1024, 'R12：测试大图恰好 20MB');
    const bigUpload = uploadOnce({ mime: 'image/png', plain: bigPlain, imageId: b64uEncode(randomBytes(16)) });
    ok(bigUpload.ok === true && bigUpload.image?.bytes === bigPlain.length, 'R12：20MB 图片上传成功', JSON.stringify(bigUpload));
    ok(uploadOnce({ mime: 'image/png', plain: PNG, declared: 20 * 1024 * 1024 + 1 }).code === 'MOBILE_UPLOAD_TOO_LARGE',
      'R12：默认上限 20MB+1 拒绝');

    // 密文体量边界（不实际传 24MB，测 checkBodySize 的同一口径）。
    ok(checkBodySize({ bytes: BODY_LIMIT.upload, kind: 'upload' }).ok === true, 'R12：密文恰好 24MB+64KB 接受');
    ok(checkBodySize({ bytes: BODY_LIMIT.upload + 1, kind: 'upload' }).code === 'MOBILE_BODY_TOO_LARGE',
      'R12：密文 24MB+64KB+1 拒绝');
    ok(checkBodySize({ bytes: 20 * 1024 * 1024, kind: 'upload' }).ok === true, 'R12：20MB 密文在体量内');

    // store：默认 20MB / 显式 24MB 的边界与硬顶。
    const bigStore = createMobileStore({ root: tempRoot('store24'), maxImageBytes: 24 * 1024 * 1024 });
    const imageId24 = b64uEncode(randomBytes(16));
    const stored24 = bigStore.writeUpload({ imageId: imageId24, ext: 'png', bytes: Buffer.concat([PNG, Buffer.alloc(24 * 1024 * 1024 - PNG.length)]) });
    ok(stored24.ok === true && stored24.image.bytes === 24 * 1024 * 1024, 'R12：store 24MB 边界接受', JSON.stringify(stored24));
    ok(bigStore.writeUpload({ imageId: b64uEncode(randomBytes(16)), ext: 'png', bytes: Buffer.concat([PNG, Buffer.alloc(24 * 1024 * 1024 + 1 - PNG.length)]) }).code === 'MOBILE_UPLOAD_TOO_LARGE',
      'R12：store 24MB+1 拒绝');
    ok(store.options.maxImageBytes === 20 * 1024 * 1024, 'R12：store 默认上限 20MB');
    ok(bigStore.options.maxImageBytes === 24 * 1024 * 1024, 'R12：store 显式上限 24MB');

    // 24MB 配置下，服务端仍拒绝声明的 24MB+1（硬顶不能被配置顶破）。
    const hardService = createMobileService({ store, config: { imageMaxBytes: 24 * 1024 * 1024 }, log: () => {} });
    const hardSession = fakeSession('sid-hard', randomBytes(32));
    let hardCtr = 0;
    const hardBytes = 24 * 1024 * 1024 + 1;
    const hardTs = Date.now();
    const hardCtrValue = ++hardCtr;
    const hardBody = Buffer.from(uploadCipher({
      key: hardSession.keys.c2sKey, sid: hardSession.sid, ctr: hardCtrValue, ts: hardTs,
      mime: 'image/png', bytes: hardBytes, plain: PNG,
    }));
    const hardResult = hardService.upload(hardSession, {
      'x-genzai-sid': hardSession.sid,
      'x-genzai-ctr': String(hardCtrValue),
      'x-genzai-ts': String(hardTs),
      'x-genzai-mime': 'image/png',
      'x-genzai-bytes': String(hardBytes),
      'x-genzai-image-id': b64uEncode(randomBytes(16)),
    }, hardBody);
    ok(hardResult.code === 'MOBILE_UPLOAD_TOO_LARGE', 'R12：24MB 配置下 24MB+1 仍拒绝');

    // 上传超时：readBody 到点回结构化错误，不挂住连接。
    function fakeSlowReq() {
      const req = {
        headers: {},
        on() { return req; },
        removeListener() {},
        pause() {},
        resume() {},
        destroy() {},
        setTimeout(ms, fn) { setTimeout(fn, ms); return req; },
      };
      return req;
    }
    let timeoutError = null;
    try { await readBody(fakeSlowReq(), { maxBytes: 64, timeoutMs: 20 }); } catch (error) { timeoutError = error; }
    ok(timeoutError?.code === 'MOBILE_INTERNAL' && /超时/.test(String(timeoutError?.error)), 'R12：读请求体超时给 MOBILE_INTERNAL + 超时文案');
    let sizeError = null;
    try { await readBody({ headers: { 'content-length': '100' }, on() {}, removeListener() {} }, { maxBytes: 50, timeoutMs: 1000 }); } catch (error) { sizeError = error; }
    ok(sizeError?.code === 'MOBILE_BODY_TOO_LARGE', 'R12：Content-Length 超限先拒');

    // 压缩决策（纯函数）：默认原图；>20MB 或长边 >8192 才压。
    const original = decideImageSend({ bytes: 5 * 1024 * 1024, width: 4000, height: 3000 });
    ok(original.ok === true && original.needed === false && original.reasons.length === 0, 'R12：正常图默认发原图');
    const atDefault = decideImageSend({ bytes: UPLOAD_DEFAULT_MAX_BYTES, width: 8192, height: 8192 });
    ok(atDefault.ok === true && atDefault.needed === false, 'R12：恰好 20MB/长边 8192 不压缩（边界）');
    const overBytes = decideImageSend({ bytes: UPLOAD_DEFAULT_MAX_BYTES + 1, width: 3000, height: 2000 });
    ok(overBytes.ok === true && overBytes.needed === true && overBytes.reasons.includes('too-large'),
      'R12：20MB+1 触发压缩（too-large）');
    const overEdge = decideImageSend({ bytes: 1024, width: 8193, height: 100 });
    ok(overEdge.ok === true && overEdge.needed === true && overEdge.reasons.includes('long-edge'),
      'R12：长边 8193 触发压缩（long-edge）');
    ok(overEdge.maxEdge === IMAGE_LONG_EDGE_LIMIT, 'R12：长边压到 8192');
    const bothReasons = decideImageSend({ bytes: UPLOAD_MAX_BYTES + 1, width: 9000, height: 100 });
    ok(bothReasons.needed === true && bothReasons.reasons.includes('too-large') && bothReasons.reasons.includes('long-edge'),
      'R12：超上限 + 长边同时触发');
    const tooHuge = decideImageSend({ bytes: 65 * 1024 * 1024, width: 100, height: 100 });
    ok(tooHuge.ok === false && tooHuge.code === 'MOBILE_UPLOAD_TOO_LARGE', 'R12：64MB+ 源图不在手机里压');
    const plan = planImageCompression({ maxBytes: UPLOAD_DEFAULT_MAX_BYTES, longEdge: 16384 });
    ok(plan.ok === true && plan.format === IMAGE_COMPRESS_MIME && plan.steps.length > 5, 'R12：压缩计划有逐级降质步骤');
    ok(plan.steps[0].maxEdge === 8192 && plan.steps[0].quality <= 0.9, 'R12：第一步先限长边 8192 + 高画质');
    ok(plan.steps.every((step) => step.mime === IMAGE_COMPRESS_MIME && step.quality > 0 && step.quality <= 1),
      'R12：每步都是 JPEG 且画质 0–1');
    ok(plan.steps[plan.steps.length - 1].maxEdge < plan.steps[0].maxEdge, 'R12：最后一步边长更小');
    const smallPlan = planImageCompression({ maxBytes: 1024 * 1024, longEdge: 1024 });
    ok(smallPlan.steps[0].maxEdge === 1024, 'R12：小图压缩保持原长边');

    // 她→手机同样放到 20MB（sendImageToDevices 的 checkSize）。
    const hersRoot = tempRoot('her-big');
    const hersStore = createMobileStore({ root: hersRoot });
    const hersService = createMobileService({ store: hersStore, config: {}, log: () => {} });
    const twentyFile = writeFileAt(hersRoot, 'her-20mb.png', bigPlain);
    const hersSent = hersService.sendImageToDevices({ file: twentyFile, mime: 'image/png', bytes: bigPlain.length });
    ok(hersSent.ok === true && hersSent.image.bytes === bigPlain.length, 'R12：她→手机 20MB 接受', JSON.stringify(hersSent));
    const overFile = writeFileAt(hersRoot, 'her-over.png', Buffer.concat([PNG, Buffer.alloc(20 * 1024 * 1024 + 1 - PNG.length)]));
    ok(hersService.sendImageToDevices({ file: overFile }).code === 'MOBILE_UPLOAD_TOO_LARGE', 'R12：她→手机 20MB+1 拒绝');
  }

  // ── D. sendOwner 带图：记录元数据 / 收件箱路径 / 内容块 base64 / 尾注 ──
  {
    const calls = [];
    const dir = tempRoot('send-image');
    const file = writeFileAt(path.join(dir, 'mobile', 'uploads'), 'pic.png', PNG);
    const service = makeConsoleService(dir, { calls });
    const res = await service.sendOwner('看这张', {
      now: Date.parse('2026-12-02T13:00:00.000Z'),
      source: 'mobile', deviceId: 'dev-a', idemKey: 'client-img-1',
      image: { id: goodId, mime: 'image/png', bytes: PNG.length, path: file },
    });
    ok(res.ok === true, 'sendOwner 带图：发送成功', JSON.stringify(res));
    ok(res.message.image?.id === goodId && res.message.image?.mime === 'image/png'
      && res.message.image?.bytes === PNG.length, 'sendOwner 带图：回执记录带图片元数据');
    const record = readConsoleRecords(dir, { limit: 5 })[0];
    ok(record.image?.id === goodId && record.image?.bytes === PNG.length, 'sendOwner 带图：console-log 只有元数据');
    const logText = fs.readFileSync(path.join(dir, 'memory-v2', 'console-log.jsonl'), 'utf8');
    ok(!logText.includes(file) && !logText.includes(PNG.toString('base64')), 'sendOwner 带图：console-log 无路径/base64');
    ok(record.text === '看这张', 'sendOwner 带图：记录正文只有主人的话（尾注不进记录）');

    const inbox = readConsoleInbox(dir);
    ok(inbox.items.length === 1, 'sendOwner 带图：收件箱一条');
    ok(inbox.items[0].image?.path === file && inbox.items[0].image?.mime === 'image/png'
      && inbox.items[0].image?.bytes === PNG.length, 'sendOwner 带图：收件箱只存路径+元数据');
    ok(inbox.items[0].text.includes('（附一张图片）'), 'sendOwner 带图：文本块尾有「（附一张图片）」');
    const inboxRaw = fs.readFileSync(path.join(dir, 'subsystems', 'console-inbox.json'), 'utf8');
    ok(!inboxRaw.includes(PNG.toString('base64')), 'sendOwner 带图：收件箱无 base64（只存路径）');

    ok(calls.length === 1, 'sendOwner 带图：投递一次');
    const parts = calls[0].opts.parts;
    ok(Array.isArray(parts) && parts.length === 2, 'sendOwner 带图：parts = text + image', JSON.stringify(parts?.map((p) => p.type)));
    ok(parts[0].type === 'text' && parts[0].text.includes('（附一张图片）'), 'sendOwner 带图：text 块带尾注');
    ok(parts[1].type === 'image' && parts[1].mimeType === 'image/png' && parts[1].data === PNG.toString('base64'),
      'sendOwner 带图：image 块带 base64 与 mime');
    ok(calls[0].text === parts[0].text, 'sendOwner 带图：compat 字符串 = text 块');

    // 幂等：同 device+clientId 重发 → 不重复写/不重复投。
    const again = await service.sendOwner('看这张', {
      now: Date.parse('2026-12-02T13:00:00.000Z'),
      source: 'mobile', deviceId: 'dev-a', idemKey: 'client-img-1',
      image: { id: goodId, mime: 'image/png', bytes: PNG.length, path: file },
    });
    ok(again.ok === true && again.message.id === res.message.id, 'sendOwner 带图：幂等回同一条记录');
    ok(readConsoleRecords(dir, { limit: 5 }).length === 1 && calls.length === 1, 'sendOwner 带图：幂等不重复写/投');
  }

  {
    // 文件读不出来：退化成纯文本，消息不丢。
    const dir = tempRoot('send-missing');
    const calls = [];
    const logs = [];
    const service = makeConsoleService(dir, { calls, logs });
    const res = await service.sendOwner('图没了', {
      source: 'mobile', deviceId: 'dev-a', idemKey: 'client-img-2',
      image: { id: b64uEncode(randomBytes(16)), mime: 'image/png', bytes: 10, path: path.join(dir, 'nope.png') },
    });
    ok(res.ok === true && res.message.image === undefined, '文件不在：仍发送成功、记录无 image');
    ok(calls[0].opts.parts.length === 1 && !calls[0].opts.parts[0].text.includes('附一张图片'), '文件不在：只投纯文本、无尾注');
    ok(readConsoleInbox(dir).items[0].image === undefined, '文件不在：收件箱不带 image');
    ok(logs.some((line) => /图片文件读不出来/.test(line)), '文件不在：日志说明（不记路径）');
    ok(!logs.join('\n').includes('nope.png'), '文件不在：日志不含路径');
  }

  {
    // 声明 bytes 超限：当作没带图（不读文件）。
    const dir = tempRoot('send-big');
    const service = makeConsoleService(dir);
    const res = await service.sendOwner('太大', {
      source: 'mobile', deviceId: 'dev-a', idemKey: 'client-img-3',
      image: { id: b64uEncode(randomBytes(16)), mime: 'image/png', bytes: CONSOLE_IMAGE_MAX_BYTES + 1, path: '/x/y.png' },
    });
    ok(res.ok === true && res.message.image === undefined, '声明超大：按纯文本发送');
  }

  // ── E. 桥接 wait 事件带 image 元数据 ─────────────────────────────────
  {
    const dir = tempRoot('wait');
    const file = writeFileAt(path.join(dir, 'mobile', 'uploads', '2026-12-02'), 'wait.png', PNG);
    const mainToken = issuePrincipalToken(dir, 'main');
    const routes = createSubsystemRoutes({
      readBody: async (req) => (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})),
      readCurrentCharacter: () => ({ id: 'c1', name: '测试' }),
      currentCharacterDir: () => dir,
      principalFor: (key, token) => principalForKey(key, token, { characterDir: dir }),
      getCfg: () => ({ subsystems: { main: { enabled: true } } }),
      log: () => {},
    });
    const responses = [];
    const sendJson = (body, status = 200) => responses.push({ body, status });
    appendConsoleMessage(dir, {
      id: 'cm-wait-img',
      at: new Date().toISOString(),
      text: '【主人从手机说话】2026-12-02 21:00\n看图\n（附一张图片）',
      image: { path: file, mime: 'image/png', bytes: PNG.length },
    });
    await routes.subsystem({
      method: 'POST',
      headers: { 'x-agent-token': mainToken },
      body: { key: 'subsystem:main', action: 'wait', timeoutMs: 5000 },
    }, {}, { searchParams: new URLSearchParams({ key: 'subsystem:main' }) }, sendJson);
    const body = responses[responses.length - 1].body;
    ok(body.event === 'console' && body.messages.length === 1, 'wait 事件：console 一条', JSON.stringify(body).slice(0, 200));
    ok(body.messages[0].image?.path === file && body.messages[0].image?.mime === 'image/png'
      && body.messages[0].image?.bytes === PNG.length, 'wait 事件：messages[] 带 image 元数据+路径');
    ok(body.messages[0].text.includes('附一张图片'), 'wait 事件：文本块保持原样');
    ok(!JSON.stringify(body).includes(PNG.toString('base64')), 'wait 事件：不读文件、不带 base64');
    ok(readSubsystemState(dir, 'c1').mainWaitingSince === 0, 'wait 事件：取走后清 mainWaitingSince');
  }

// ── F. MCP home_subsystem(wait)：图片读成内容块 ───────────────────────
{
// P74-R6：wait 走 agentApiLongPoll(node:http)，用最小假 http 返回固定事件 JSON。
const longPollHttp = (payload) => ({
  request(_options, onResponse) {
    const makeEmitter = () => {
      const listeners = {};
      return {
        on(event, cb) { (listeners[event] ??= []).push(cb); return this; },
        emit(event, ...args) { for (const cb of listeners[event] ?? []) cb(...args); },
      };
    };
    const req = makeEmitter();
    req.destroy = () => {};
    req.end = () => {
      queueMicrotask(() => {
        const res = makeEmitter();
        res.statusCode = 200;
        res.complete = true;
        onResponse(res);
        res.emit('data', Buffer.from(JSON.stringify(payload)));
        res.emit('end');
      });
    };
    return req;
  },
});
const mcpRoot = tempRoot('mcp');
    const imageId = b64uEncode(randomBytes(16));
    const upload = writeUploadPng(mcpRoot, imageId);
    const outside = writeFileAt(mcpRoot, 'outside.png', PNG);
    const baseEvent = (image) => ({
      ok: true,
      event: 'console',
      messages: [{
        id: 'cm-mcp-1',
        at: '2026-12-02T13:00:00.000Z',
        text: '【主人从手机说话】2026-12-02 21:00\n看图\n（附一张图片）',
        ...(image ? { image } : {}),
      }],
      hint: '用 home_console_say 回；回完继续 wait',
    });
const call = (event) => {
  const tools = loadMcpTools({
    fetchImpl: async () => Response.json(event),
    dataHome: mcpRoot,
    httpImpl: longPollHttp(event),
  });
      return tools('home_subsystem', { key: 'subsystem:main', token: 'fixture-token', action: 'wait', timeoutMs: 5000 });
    };

    const withImage = await call(baseEvent({ path: upload, mime: 'image/png', bytes: PNG.length }));
    const text = String(withImage.content?.[0]?.text ?? '');
    ok(withImage.isError !== true, 'MCP：wait 带图不报错');
    ok(withImage.content.filter((block) => block.type === 'image').length === 1, 'MCP：追加 1 个 image 内容块');
    const imageBlock = withImage.content.find((block) => block.type === 'image');
    ok(imageBlock.mimeType === 'image/png' && imageBlock.data === PNG.toString('base64'),
      'MCP：image 块是 base64 + mime');
    ok(text.includes('cm-mcp-1') && text.includes('附一张图片'), 'MCP：正文仍是文字消息');
    ok(!text.includes(upload) && !text.includes(mcpRoot) && !text.includes(PNG.toString('base64')),
      'MCP：给模型看的正文不含路径/base64');
    ok(!text.includes('"image"'), 'MCP：正文里没有 image 元数据（已摘掉）');

    const outsideResult = await call(baseEvent({
      path: outside, mime: 'image/png', bytes: PNG.length,
    }));
    ok(outsideResult.content.every((block) => block.type !== 'image'), 'MCP：uploads 外的文件不读');
    ok(/没能读出来/.test(String(outsideResult.content[0].text)), 'MCP：越界只加一行说明');
    ok(!String(outsideResult.content[0].text).includes(outside), 'MCP：越界不泄漏路径');

    // magic 与声明 mime 不符。
    const mismatch = writeFileAt(path.join(mcpRoot, 'mobile', 'uploads', '2026-12-02'), 'mismatch.png', JPG);
    const mismatchResult = await call(baseEvent({ path: mismatch, mime: 'image/png', bytes: JPG.length }));
    ok(mismatchResult.content.every((block) => block.type !== 'image'), 'MCP：magic 与 mime 不符不读');
    ok(/没能读出来/.test(String(mismatchResult.content[0].text)), 'MCP：坏 magic 只加说明');

    // 声明超大。
    const bigResult = await call(baseEvent({
      path: upload, mime: 'image/png', bytes: CONSOLE_IMAGE_MAX_BYTES + 1,
    }));
    ok(bigResult.content.every((block) => block.type !== 'image'), 'MCP：声明超大不读');
    ok(/没能读出来/.test(String(bigResult.content[0].text)), 'MCP：超大只加说明');

    // 没有图：形状与 P46 一样（单 text 块、正文是 JSON）。
    const plainResult = await call(baseEvent(null));
    ok(plainResult.content.length === 1 && plainResult.content[0].type === 'text', 'MCP：无图时只有 text 块');
    ok(JSON.parse(plainResult.content[0].text).event === 'console', 'MCP：无图时正文是原样 JSON');

    // 非 console 事件（无 messages）原样返回。
const tools = loadMcpTools({
fetchImpl: async () => Response.json({ ok: true, event: 'command', commands: [] }),
dataHome: mcpRoot,
httpImpl: longPollHttp({ ok: true, event: 'command', commands: [] }),
});
    const commandResult = await tools('home_subsystem', { key: 'subsystem:main', token: 'fixture-token', action: 'wait', timeoutMs: 5000 });
    ok(commandResult.content.length === 1 && JSON.parse(commandResult.content[0].text).event === 'command',
      'MCP：非 console 事件原样返回');
  }

  // ── G. mobile-chat send {imageId}：只从 uploads 取图 ─────────────────
  {
    const dir = tempRoot('bridge');
    const uploadPath = writeUploadPng(dir, goodId);
    const sendCalls = [];
    const broadcasts = [];
    const findCalls = [];
    const records = [
      {
        v: 1, id: 'cc-img', at: '2026-12-02T13:10:00.000Z', role: 'owner', text: '看这张',
        source: 'mobile', deviceId: 'dev-a', clientId: 'cid-img',
        image: { id: goodId, mime: 'image/png', bytes: PNG.length },
      },
    ];
    const configurable = {
      mime: 'image/png',
      bytes: PNG.length,
      file: uploadPath,
    };
    const fakeStore = {
      readDevices: () => ({ ok: true, devices: [{ id: 'dev-a', name: '手机A', state: 'active' }] }),
      findImage: (id, opts) => {
        findCalls.push({ id, opts });
        if (id !== goodId) return { ok: false, code: 'MOBILE_DOWNLOAD_NOT_FOUND', status: 404 };
        return { ok: true, file: configurable.file, mime: configurable.mime, bytes: configurable.bytes, kind: 'uploads' };
      },
    };
    const fakeConsoleChat = {
      sendOwner: async (text, options) => {
        sendCalls.push({ text, options });
        return {
          ok: true,
          message: {
            v: 1, id: 'cc-img', at: '2026-12-02T13:10:00.000Z', role: 'owner', text,
            source: 'mobile', deviceId: 'dev-a', clientId: options.idemKey,
            ...(options.image ? { image: { id: options.image.id, mime: options.image.mime, bytes: options.image.bytes } } : {}),
          },
          delivery: { mode: 'wait' },
        };
      },
    };
    const bridge = createMobileChatBridge({
      // R13：这里钉图片链路；用 0 = 立即发（节奏另有 test-mobile-pacing）。
      replyWindowMs: 0,
      consoleChat: fakeConsoleChat,
      supervisor: { consoleState: () => ({ running: true, starting: false }) },
      store: fakeStore,
      service: {
        onlineDevices: () => ['dev-a'],
        broadcast: async (payload) => { broadcasts.push(payload); return { ok: true, delivered: ['dev-a'] }; },
      },
      readCurrentCharacter: () => ({ id: 'char-x', name: '小测', dir }),
      characterPaths: (id) => ({ id, dir }),
      readConsoleLog: () => ({ messages: records, total: records.length, hasMore: false, count: records.length }),
      log: () => {},
      now: () => Date.parse('2026-12-02T13:10:00.000Z'),
    });
    const session = { deviceId: 'dev-a' };

    const sent = await bridge.onAction({ action: 'send', payload: { text: '看这张', clientId: 'cid-img', imageId: goodId }, session });
    ok(sent.ok === true && sent.payload.action === 'result', '桥 send 带图：回 result', JSON.stringify(sent));
    ok(sent.payload.message?.image?.id === goodId && sent.payload.message?.image?.bytes === PNG.length,
      '桥 send 带图：回执记录带元数据');
    ok(!JSON.stringify(sent.payload).includes(uploadPath), '桥 send 带图：回执不含路径');
    ok(findCalls.length === 1 && findCalls[0].opts?.scope === 'uploads', '桥 send 带图：只在 uploads 里找', JSON.stringify(findCalls[0]));
    ok(sendCalls[0].options.image?.path === uploadPath && sendCalls[0].options.image?.id === goodId,
      '桥 send 带图：把 {id,mime,bytes,path} 交给 sendOwner', JSON.stringify(sendCalls[0].options));
    ok(sendCalls[0].options.source === 'mobile' && sendCalls[0].options.idemKey === 'cid-img', '桥 send 带图：source/idemKey 不变');
    const imageBroadcasts = broadcasts.filter((item) => item.action === 'record');
    ok(imageBroadcasts.length === 0,
      '桥 send 带图：不再自己广播（P59-R8 单一出口在 sendOwner，回执已只带元数据）');

    const sync = await bridge.onAction({ action: 'sync', payload: {}, session });
    ok(sync.payload.records[0]?.image?.id === goodId && !('path' in (sync.payload.records[0]?.image ?? {})),
      '桥 sync：记录带图片元数据（无路径）');

    // 校验：坏 imageId / 找不到 / 类型不支持 / 超大。
    const beforeCalls = sendCalls.length;
    const badId = await bridge.onAction({ action: 'send', payload: { text: 'x', clientId: 'cid-1', imageId: 'short' }, session });
    ok(badId.ok === false && badId.code === 'MOBILE_ENVELOPE_MALFORMED', '桥 send 带图：imageId 不合法拒绝');
    const missing = await bridge.onAction({ action: 'send', payload: { text: 'x', clientId: 'cid-2', imageId: b64uEncode(randomBytes(16)) }, session });
    ok(missing.ok === false && missing.code === 'MOBILE_DOWNLOAD_NOT_FOUND', '桥 send 带图：找不到 → MOBILE_DOWNLOAD_NOT_FOUND');
    configurable.mime = 'image/bmp';
    const badMime = await bridge.onAction({ action: 'send', payload: { text: 'x', clientId: 'cid-3', imageId: goodId }, session });
    ok(badMime.ok === false && badMime.code === 'MOBILE_UPLOAD_TYPE', '桥 send 带图：类型不支持 → MOBILE_UPLOAD_TYPE');
    configurable.mime = 'image/png';
    configurable.bytes = CONSOLE_IMAGE_MAX_BYTES + 1;
    const tooBig = await bridge.onAction({ action: 'send', payload: { text: 'x', clientId: 'cid-4', imageId: goodId }, session });
    ok(tooBig.ok === false && tooBig.code === 'MOBILE_UPLOAD_TOO_LARGE', '桥 send 带图：超大 → MOBILE_UPLOAD_TOO_LARGE');
    configurable.bytes = PNG.length;
    ok(sendCalls.length === beforeCalls, '桥 send 带图：校验失败不调用 sendOwner');
    ok(MOBILE_IMAGE_ID_RE.test(b64uEncode(randomBytes(16))), 'imageId：16B base64url 合法');
    ok(!MOBILE_IMAGE_ID_RE.test('short') && !MOBILE_IMAGE_ID_RE.test(b64uEncode(randomBytes(8))), 'imageId：长度不对拒绝');

    // 没有 imageId：参数形状与 R5 完全一致（不多传 image）。
    await bridge.onAction({ action: 'send', payload: { text: '纯文字', clientId: 'cid-plain' }, session });
    const plainOptions = sendCalls[sendCalls.length - 1].options;
    ok(plainOptions.source === 'mobile' && plainOptions.deviceId === 'dev-a'
      && plainOptions.idemKey === 'cid-plain' && !('image' in plainOptions),
      '桥 send 纯文字：不传 image 参数（R5 形状 + R13 pacingHint 除外）');
  }

  // ── H. 她→手机：outbox 四道锁 + 手机交付接口（list/send/recent）──
  {
    const root = tempRoot('her');
    const charDir = path.join(root, 'char');
    fs.mkdirSync(charDir, { recursive: true });
    const paintOut = path.join(root, 'paint-out');
    const atIso = '2026-12-02T13:30:00.000Z';
    const imageFile = writeFileAt(paintOut, 'fig-01.png', PNG);
    fs.mkdirSync(path.join(charDir, 'subsystems'), { recursive: true });
    fs.writeFileSync(commandsPath(charDir), JSON.stringify({
      version: 1,
      seq: 1,
      updatedAt: atIso,
      items: [{
        id: 'cmd-20261202-0001',
        target: 'paint',
        goal: '画一张图',
        state: 'done',
        createdAt: atIso,
        updatedAt: atIso,
        result: { ok: true, artifacts: [imageFile] },
      }],
    }));
    const cfg = { subsystems: { paint: { outputDir: paintOut } }, socialV2: { delivery: { maxImageBytes: 10 * 1024 * 1024 } } };
    const herStore = createMobileStore({ root });
    const herService = createMobileService({ store: herStore, config: { enabled: true }, log: () => {} });

    // 1) 合法：复制进 outbox，元数据可用。
    const sent = herService.sendImageToDevices({
      file: imageFile, mime: 'image/png', bytes: PNG.length, caption: '给你看', itemId: 'cmd-20261202-0001#1',
    });
    ok(sent.ok === true && sent.image?.mime === 'image/png' && sent.image?.bytes === PNG.length,
      'outbox：合法 png 通过', JSON.stringify(sent));
    ok(String(sent.file).includes(`${path.sep}mobile${path.sep}outbox${path.sep}`), 'outbox：复制到 mobile/outbox', sent.file);
    const foundOutbox = herStore.findImage(sent.image.id, { scope: 'outbox' });
    ok(foundOutbox.ok === true && foundOutbox.file === fs.realpathSync(sent.file), 'outbox：store.findImage 找得到');
    ok(fs.readFileSync(foundOutbox.file).equals(PNG), 'outbox：复制后字节一致');
    ok(/^[A-Za-z0-9_-]{22}$/.test(sent.image.id), 'outbox：imageId 是 16B base64url');

    // 2) 四道锁：类型 / 大小 / 敏感路径 / 敏感文件名 / 图片魔数。
    const txt = writeFileAt(root, 'note.txt', Buffer.from('hi'));
    ok(herService.sendImageToDevices({ file: txt }).code === 'MOBILE_UPLOAD_TYPE', '四道锁：非图片类型拒绝');
    const bigFile = writeFileAt(root, 'big.png', Buffer.concat([PNG, Buffer.alloc(21 * 1024 * 1024)]));
    ok(herService.sendImageToDevices({ file: bigFile }).code === 'MOBILE_UPLOAD_TOO_LARGE', '四道锁：超过 20MB 默认上限拒绝');
    const fakeImage = writeFileAt(root, 'fake.png', Buffer.from('this is not a png at all, just text'));
    ok(herService.sendImageToDevices({ file: fakeImage }).code === 'MOBILE_UPLOAD_MAGIC', '四道锁：魔数不对拒绝');
    const sensitivePath = writeFileAt(path.join(root, 'data'), 'config.json', PNG);
    ok(herService.sendImageToDevices({ file: sensitivePath }).code === 'MOBILE_PATH_DENIED', '四道锁：配置/凭据路径拒绝');
    const sensitiveName = writeFileAt(root, `sk-${'a'.repeat(24)}.png`, PNG);
    ok(herService.sendImageToDevices({ file: sensitiveName }).code === 'MOBILE_PATH_DENIED', '四道锁：敏感文件名拒绝');
    ok(herService.sendImageToDevices({ file: path.join(root, 'nope.png') }).code === 'MOBILE_DOWNLOAD_NOT_FOUND',
      '四道锁：文件不在报 MOBILE_DOWNLOAD_NOT_FOUND');
    ok(herService.sendImageToDevices({ file: imageFile, mime: 'image/jpeg' }).code === 'MOBILE_UPLOAD_TYPE',
      '四道锁：声明类型与文件不符拒绝');

    // 3) 手机交付接口：list → send → recent。deliver 注入（真实现见 lib/index.js）。
    const stateDir = path.join(root, 'state');
    const deliveredInputs = [];
    const api = createMobileApiService({
      deliver: async (input) => {
        deliveredInputs.push(input);
        return {
          ok: true,
          image: { id: 'img-her-1', mime: input.mime, bytes: input.bytes },
          record: { id: 'cc-her-1', at: atIso },
          delivered: 1,
        };
      },
      stateDir,
      currentDshUrl: () => 'http://127.0.0.1:7301',
      readCurrentCharacter: () => ({ id: 'char-x', name: '小测', dir: charDir }),
      characterPaths: (id) => ({ id, dir: charDir }),
      readQqConfig: () => ({ config: cfg }),
      gatewayStatus: () => ({ enabled: true, running: true }),
      workspaceRoot: root,
      pluginLog: () => {},
      version: '1.15.0-test',
      now: () => Date.parse(atIso),
    });
    function makeRes() {
      return {
        status: 0,
        body: null,
        writeHead(code) { this.status = code; },
        end(text) { try { this.body = JSON.parse(String(text)); } catch { this.body = String(text); } },
      };
    }
    function makeReq({ method = 'POST', headers = {}, body = '' } = {}) {
      const req = Readable.from(body ? [Buffer.from(body, 'utf8')] : []);
      req.method = method;
      req.headers = { host: '127.0.0.1:7301', ...headers };
      return req;
    }
    const auth = () => ({ 'content-type': 'application/json', 'x-mobile-token': api.token() });
    async function call(pathname, { headers = auth(), body = '{}', method = 'POST' } = {}) {
      const res = makeRes();
      await api.handle(makeReq({ method, headers, body }), res, new URL(`http://127.0.0.1:7301${api.prefix}${pathname}`));
      return res;
    }

    // host.json：位置/内容/权限。
    api.writeHostFile(true);
    ok(fs.existsSync(mobileDeliveryHostPath(stateDir)), 'host.json：写到 <state>/mobile-api/', mobileDeliveryHostPath(stateDir));
    const host = readMobileDeliveryHost(stateDir);
    ok(host?.api === '/dsh-genzai-sim-agi/mobile-api' && host?.baseUrl === 'http://127.0.0.1:7301', 'host.json：api/baseUrl');
    ok(host?.token === api.token() && host.token.length === 48, 'host.json：令牌 48 hex');
    ok(host?.version === 1 && host?.pluginVersion === '1.15.0-test', 'host.json：版本字段');

    // 鉴权 / 回环 / 方法。
    ok((await call('/list', { headers: { 'content-type': 'application/json' }, body: '{}' })).status === 401, '接口：缺令牌 401');
    ok((await call('/list', { headers: { ...auth(), host: '10.0.0.9:7301' }, body: '{}' })).status === 403, '接口：非回环 403');
    ok((await call('/nope', { body: '{}' })).status === 404, '接口：未知路径 404');
    ok((await call('/send', { headers: { 'x-mobile-token': api.token() }, body: '{}' })).status === 415, '接口：写操作必须 JSON');

    const listRes = await call('/list', { body: '{}' });
    ok(listRes.status === 200 && listRes.body.ok === true, 'list：200 ok', JSON.stringify(listRes.body));
    ok(Array.isArray(listRes.body.items) && listRes.body.items.length === 1, 'list：1 件待发');
    ok(JSON.stringify(Object.keys(listRes.body.items[0])) === JSON.stringify(['id', 'kind', 'size', 'label']),
      'list：只回 id/kind/size/label', JSON.stringify(listRes.body.items[0]));
    ok(listRes.body.items[0].id === 'cmd-20261202-0001#1' && listRes.body.items[0].kind === 'image'
      && listRes.body.items[0].size === PNG.length && listRes.body.items[0].label === 'fig-01.png', 'list：字段值正确');
    ok(!JSON.stringify(listRes.body).includes(root) && !JSON.stringify(listRes.body).includes('artifacts'),
      'list：不含路径/命令 payload');

    const emptySend = await call('/send', { body: JSON.stringify({}) });
    ok(emptySend.body.ok === false && emptySend.body.code === 'MOBILE_DELIVERY_ITEM', 'send：缺 item 拒绝', JSON.stringify(emptySend.body));
    const missing = await call('/send', { body: JSON.stringify({ item: '9' }) });
    ok(missing.body.ok === false && missing.body.code === 'DELIVERY_ITEM_NOT_FOUND', 'send：编号不存在透传 DELIVERY_ITEM_NOT_FOUND', JSON.stringify(missing.body));

    const sendRes = await call('/send', { body: JSON.stringify({ item: '1', note: '  给你看  ' }) });
    ok(sendRes.status === 200 && sendRes.body.ok === true, 'send：200 ok', JSON.stringify(sendRes.body));
    ok(sendRes.body.receipt?.id === 'cmd-20261202-0001#1' && sendRes.body.receipt?.image?.id === 'img-her-1'
      && sendRes.body.receipt?.record?.id === 'cc-her-1', 'send：回 receipt', JSON.stringify(sendRes.body.receipt));
    ok(deliveredInputs.length === 1, 'send：deliver 注入调用一次');
    ok(deliveredInputs[0].file === imageFile && deliveredInputs[0].mime === 'image/png'
      && deliveredInputs[0].bytes === PNG.length && deliveredInputs[0].caption === '给你看', 'send：deliver 收到真实文件+配文（trim）');
    ok(deliveredInputs[0].itemId === 'cmd-20261202-0001#1', 'send：deliver 收到 itemId');
    ok(!JSON.stringify(sendRes.body).includes(root), 'send：响应不含路径');

    const listAfter = await call('/list', { body: '{}' });
    ok(listAfter.body.items.length === 0, 'list：发过的条目不再出现（交付历史去重）');

    // P57-R12：手机待发清单按 20MB 放行（即使 QQ 交付配置写的是 10MB）。
    const bigPaint = writeFileAt(paintOut, 'big-her.png', Buffer.concat([PNG, Buffer.alloc(15 * 1024 * 1024 - PNG.length)]));
    fs.writeFileSync(commandsPath(charDir), JSON.stringify({
      version: 1, seq: 3, updatedAt: atIso,
      items: [{
        id: 'cmd-20261202-0003', target: 'paint', goal: '画张大图', state: 'done',
        createdAt: atIso, updatedAt: atIso, result: { ok: true, artifacts: [bigPaint] },
      }],
    }));
    const bigList = await call('/list', { body: '{}' });
    ok(bigList.body.items.some((item) => item.size === 15 * 1024 * 1024),
      'R12：15MB 成片出现在手机待发清单（不被 QQ 10MB 上限挡住）', JSON.stringify(bigList.body.items));
    const recentRes = await call('/recent', { body: '{}' });
    ok(recentRes.body.ok === true && recentRes.body.items.length === 1, 'recent：1 条发送记录');
    ok(recentRes.body.items[0].id === 'cmd-20261202-0001#1' && recentRes.body.items[0].by === 'mobile',
      'recent：id/by 正确');
    ok(!JSON.stringify(recentRes.body).includes(root), 'recent：不含路径');

    // 网关关着：deliver 返回 MOBILE_GATEWAY_OFF 原样透传（这里是接口的透传契约）。
    const offApi = createMobileApiService({
      deliver: async () => ({ ok: false, code: 'MOBILE_GATEWAY_OFF', error: '手机网关没开', hint: '先开网关' }),
      stateDir,
      currentDshUrl: () => 'http://127.0.0.1:7301',
      readCurrentCharacter: () => ({ id: 'char-x', name: '小测', dir: charDir }),
      characterPaths: (id) => ({ id, dir: charDir }),
      readQqConfig: () => ({ config: cfg }),
      gatewayStatus: () => ({ enabled: false, running: false }),
      workspaceRoot: root,
      pluginLog: () => {},
      now: () => Date.parse(atIso),
    });
    // 重新放一条命令，避免“已发”去重。
    fs.writeFileSync(commandsPath(charDir), JSON.stringify({
      version: 1, seq: 2, updatedAt: atIso,
      items: [{
        id: 'cmd-20261202-0002', target: 'paint', goal: '再画一张', state: 'done',
        createdAt: atIso, updatedAt: atIso, result: { ok: true, artifacts: [imageFile] },
      }],
    }));
    const offRes = makeRes();
    await offApi.handle(makeReq({
      headers: { 'content-type': 'application/json', 'x-mobile-token': offApi.token() },
      body: JSON.stringify({ item: '1' }),
    }), offRes, new URL(`http://127.0.0.1:7301${offApi.prefix}/send`));
    ok(offRes.body.ok === false && offRes.body.code === 'MOBILE_GATEWAY_OFF', 'send：网关关 → MOBILE_GATEWAY_OFF 透传', JSON.stringify(offRes.body));
    const offStatus = makeRes();
    await offApi.handle(makeReq({ method: 'GET', headers: { 'x-mobile-token': offApi.token() } }), offStatus,
      new URL(`http://127.0.0.1:7301${offApi.prefix}/status`));
    ok(offStatus.body.ok === true && offStatus.body.enabled === false && offStatus.body.running === false,
      'status：网关关时 enabled/running=false');

    // 4) MCP 侧小客户端：host 缺失/动作映射/错误透传。
    ok(readMobileDeliveryHost(path.join(root, 'none')) === null, '读 host.json：缺失返回 null');
    let notReady = null;
    try { await requestMobileDelivery({ host: null, action: 'list' }); } catch (error) { notReady = error; }
    ok(notReady?.code === 'MOBILE_DELIVERY_NOT_READY' && /重启 DSH/.test(notReady.hint), '客户端：缺 host.json → MOBILE_DELIVERY_NOT_READY');
    const requests = [];
    const fakeFetch = async (url, init) => {
      requests.push({ url, init });
      if (String(url).endsWith('/send')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, receipt: { id: 'x' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
    };
    const fakeHost = { baseUrl: 'http://127.0.0.1:7301', token: 'tok', api: '/dsh-genzai-sim-agi/mobile-api' };
    const listed = await requestMobileDelivery({ host: fakeHost, action: 'list', fetchImpl: fakeFetch });
    ok(listed.ok === true && requests[0].url === 'http://127.0.0.1:7301/dsh-genzai-sim-agi/mobile-api/list',
      '客户端：list 打 POST /list', requests[0].url);
    ok(requests[0].init.method === 'POST' && requests[0].init.headers['x-mobile-token'] === 'tok',
      '客户端：带 x-mobile-token');
    const sentViaTool = await requestMobileDelivery({ host: fakeHost, action: 'send', item: '1', note: 'hi', fetchImpl: fakeFetch });
    ok(sentViaTool.ok === true && JSON.parse(requests[1].init.body).item === '1', '客户端：send 带 item');
    const statusViaTool = await requestMobileDelivery({ host: fakeHost, action: 'status', fetchImpl: fakeFetch });
    ok(statusViaTool.ok === true && requests[2].init.method === 'GET', '客户端：status 用 GET');
    ok(requests[0].init.headers['x-mobile-token'] && !JSON.stringify(requests).includes('seed'), '客户端：请求只带令牌，不带密钥');
  }

  // ── I. PWA 下载解密：client-core.openDownloadBody（s2c 窗口/长度/类型断言）──
  {
    const { openDownloadBody } = await import('../plugins/dsh-genzai-sim-agi/mobile/client-core.js');
    const sid = b64uEncode(randomBytes(16));
    const headers = { sid, ctr: 7, ts: 1700000000000, mime: 'image/png', bytes: PNG.length };
    const opened = openDownloadBody({
      headers, body: PNG, sid,
      decrypt: (aad, ctr, body) => {
        if (ctr !== 7) throw new Error('ctr');
        if (!aad.includes('genzai-mobile/v1 download\n1\n') || !aad.endsWith('\nimage/png\n12')) throw new Error('aad');
        return body;
      },
    });
    ok(opened.ok === true && Buffer.from(opened.bytes).equals(PNG) && opened.mime === 'image/png' && opened.ctr === 7,
      'PWA 下载：openDownloadBody 解密回原文并校验 AAD');
    ok(openDownloadBody({ headers, body: PNG, sid, decrypt: () => PNG }).ok === true, 'PWA 下载：合法回包通过');
    const badSid = openDownloadBody({ headers: { ...headers, sid: b64uEncode(randomBytes(16)) }, body: PNG, sid, decrypt: () => PNG });
    ok(badSid.ok === false && badSid.code === 'MOBILE_ENVELOPE_MALFORMED', 'PWA 下载：sid 不符拒绝');
    const badMime = openDownloadBody({ headers: { ...headers, mime: 'image/bmp' }, body: PNG, sid, decrypt: () => PNG });
    ok(badMime.ok === false && badMime.code === 'MOBILE_ENVELOPE_MALFORMED', 'PWA 下载：类型不在白名单拒绝');
    const badLen = openDownloadBody({ headers, body: PNG, sid, decrypt: () => PNG.subarray(0, 4) });
    ok(badLen.ok === false && badLen.code === 'MOBILE_ENVELOPE_MALFORMED', 'PWA 下载：明文长度不符拒绝');
    const badDecrypt = openDownloadBody({ headers, body: PNG, sid, decrypt: () => { throw new Error('bad'); } });
    ok(badDecrypt.ok === false && badDecrypt.code === 'MOBILE_DECRYPT_FAILED' && /重连/.test(badDecrypt.hint),
      'PWA 下载：解密失败给 MOBILE_DECRYPT_FAILED + hint');
    const tooBig = openDownloadBody({ headers: { ...headers, bytes: 24 * 1024 * 1024 + 1 }, body: PNG, sid, decrypt: () => PNG });
    ok(tooBig.ok === false && tooBig.code === 'MOBILE_ENVELOPE_MALFORMED', 'PWA 下载：声明超过 24MB 硬顶拒绝');
  }
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failures) {
  console.error(`\n✗ test-mobile-media 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-mobile-media 通过（记录元数据/收件箱路径/内容块/尾注/wait 事件/MCP 读图/上传守门/imageId）');
