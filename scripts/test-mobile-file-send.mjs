#!/usr/bin/env node
/**
 * P65-R8：手机发文件（真发）门禁。
 *
 * 钉住：
 * 1. `mobile-service.upload(..., {kind:'file'})`：白名单扩展名、能判的魔数必须判、≤20MB、
 *    落 `uploads/<date>/files/`、响应只有 `{id,mime,bytes}`、审计只记动作/结果/大小/类型；
 * 2. `store.writeUpload/findImage`：文件与图片共用 id 查找、realpath/符号链接守门、按路径当 id 找不到；
 * 3. `normalizeConsoleRecord`：记录里的 file 只留 `{id,mime,bytes,name}`，路径被丢掉；
 * 4. `console-chat-service.sendOwner(...,{file})`：投递正文有「主人发来一个文件：<名>（<大小>），路径：<绝对路径>」，
 *    console-log 只有元数据、没有路径；
 * 5. `mobile-chat` 的 `send {file}`：只从 uploads 取文件、把路径交给 sendOwner，
 *    回执/记录只有元数据；同一 clientId 幂等、失败后同一 clientId 重试成功；
 * 6. 路径泄漏负样本：响应 JSON / 记录 JSON 不含 uploads、data 根、绝对路径。
 *
 * 不启动 DSH/桥接、不联网、不写项目 data/；临时根只用 %TEMP%/genzai-*。
 * 运行：node scripts/test-mobile-file-send.mjs
 * @domain mobile
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONSOLE_FILE_MAX_BYTES, normalizeConsoleFile, normalizeConsoleRecord,
} from '../src/console-chat.js';
import { createConsoleChatService } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-service.js';
import { appendConsoleRecord, readConsoleRecords } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-store.js';
import { createMobileStore, FILE_EXTS, MAX_FILE_BYTES } from '../src/mobile/store.js';
import { createMobileService, detectFileMagic } from '../plugins/dsh-genzai-sim-agi/lib/mobile-service.js';
import { createMobileChatBridge } from '../plugins/dsh-genzai-sim-agi/lib/mobile-chat.js';
import { LONG_PRESS_MS, fileBadgeOf } from '../plugins/dsh-genzai-sim-agi/mobile/pages/chat.js';
import { aeadEncrypt, b64uEncode, randomBytes, utf8 } from '../src/mobile/crypto.js';
import { VERSION, createReplayWindow, envelopeNonce } from '../src/mobile/protocol.js';
import { appendShortTerm } from '../src/memory-v2.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const roots = [];
function tempRoot(tag = 'file') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-mobile-${tag}-`));
  if (!dir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'memory-v2'), { recursive: true });
  return dir;
}

const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'utf8');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00]);
const TXT = Buffer.from('这是一份普通的文本文件。\n', 'utf8');
const NUL = Buffer.from([0x61, 0x62, 0x00, 0x63, 0x64, 0x65, 0x66, 0x67]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const MP3 = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.alloc(12)]);
const WAV = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WAVEfmt ', 'latin1')]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(4)]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);

function uploadCipher({ key, sid, ctr, ts, mime, bytes, plain }) {
  const aad = utf8(`genzai-mobile/v1 upload\n${VERSION}\n${sid}\n${ctr}\n${ts}\n${mime}\n${bytes}`);
  return aeadEncrypt(key, envelopeNonce('c2s', ctr), aad, plain);
}
function fakeSession(sid, key) {
  return {
    sid, deviceId: 'dev-a', keys: { c2sKey: key, s2cKey: key }, c2sWindow: createReplayWindow(),
    sendCtr: 0, sendQueue: Promise.resolve(), c2sCount: 0, s2cCount: 0, closed: false, sse: null,
  };
}
function makeConsoleService(dir, { calls = [], logs = [] } = {}) {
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
      consoleState: () => ({ running: true, starting: false, waiting: false, turnActive: false }),
      deliverConsole: async (text, opts) => { calls.push({ text, parts: opts?.parts, inboxId: opts?.inboxId }); return { ok: true, mode: 'wait' }; },
    },
  });
}

// ── 1. 白名单与魔数表 ───────────────────────────────────────────────────
eq(FILE_EXTS.length, 16, '文件白名单 16 种扩展名');
ok(FILE_EXTS.includes('pdf') && FILE_EXTS.includes('docx') && FILE_EXTS.includes('m4a'), '白名单含 pdf/docx/m4a');
eq(MAX_FILE_BYTES, CONSOLE_FILE_MAX_BYTES, 'store 与服务层 20MB 同口径');
eq(CONSOLE_FILE_MAX_BYTES, 20 * 1024 * 1024, '文件上限 20MB');
eq(detectFileMagic(PDF), 'pdf', '魔数：pdf');
eq(detectFileMagic(ZIP), 'zip', '魔数：zip（docx/xlsx/pptx 同 PK）');
eq(detectFileMagic(TXT), 'text', '魔数：txt/md 按无 NUL 文本');
eq(detectFileMagic(NUL), '', '魔数：含 NUL 不算文本');
eq(detectFileMagic(MP3), 'mp3', '魔数：mp3');
eq(detectFileMagic(WAV), 'wav', '魔数：wav');
eq(detectFileMagic(MP4), 'mp4', '魔数：mp4');
eq(detectFileMagic(WEBM), 'webm', '魔数：webm');
eq(detectFileMagic(PNG), 'png', '魔数：png');
// 文件气泡的类型标签（纯展示，不参与协议）。
eq(fileBadgeOf({ name: '项目说明.pdf' }), 'PDF', '文件气泡：pdf 标签');
eq(fileBadgeOf({ name: '无扩展名', mime: 'application/pdf' }), 'PDF', '文件气泡：没扩展名按 mime 兜底');
eq(LONG_PRESS_MS, 500, '长按 500ms 进菜单');

// ── 2. 真 store + 真 service 上传文件 ───────────────────────────────────
const dataRoot = tempRoot('data');
const store = createMobileStore({ root: dataRoot });
const service = createMobileService({ store, config: {}, log: () => {} });
const key = randomBytes(32);
const session = fakeSession('sid-file', key);
let ctr = 0;
function uploadFileOnce({ ext, mime, plain, declared, fileExt = ext, uploadId = b64uEncode(randomBytes(16)) }) {
  const bytes = declared === undefined ? plain.length : declared;
  const ts = Date.now();
  ctr += 1;
  const body = Buffer.from(uploadCipher({ key, sid: session.sid, ctr, ts, mime, bytes, plain }));
  return service.upload(session, {
    'x-genzai-sid': session.sid,
    'x-genzai-ctr': String(ctr),
    'x-genzai-ts': String(ts),
    'x-genzai-mime': mime,
    'x-genzai-bytes': String(bytes),
    'x-genzai-image-id': uploadId,
    ...(fileExt ? { 'x-genzai-file-ext': fileExt } : {}),
  }, body, { kind: 'file' });
}
const pdfId = b64uEncode(randomBytes(16));
const uploaded = uploadFileOnce({ ext: 'pdf', mime: 'application/pdf', plain: PDF, uploadId: pdfId });
ok(uploaded.ok === true && uploaded.kind === 'file' && uploaded.image?.id === pdfId, '上传 pdf 通过', JSON.stringify(uploaded));
eq(uploaded.image.mime, 'application/pdf', '上传：mime 来自服务端白名单');
const found = store.findImage(pdfId, { scope: 'uploads' });
ok(found.ok === true && found.file.split(path.sep).includes('files'), '上传：落 uploads/<date>/files/', JSON.stringify(found));
ok(found.kind === 'file', '上传：findImage 标记 kind=file');
const uploadsRoot = fs.realpathSync(path.join(dataRoot, 'mobile', 'uploads'));
ok(found.file.startsWith(uploadsRoot), '上传：realpath 在 uploads 内');
ok(fs.readFileSync(found.file).equals(PDF), '上传：落盘字节一致');
const responseText = JSON.stringify(uploaded);
ok(!responseText.includes('uploads') && !responseText.includes('files/') && !responseText.includes(dataRoot),
  '上传响应不含路径', responseText);

// docx 用 PK 魔数；zip 家族都能过。
const docx = uploadFileOnce({ ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', plain: ZIP });
ok(docx.ok === true && docx.image.mime.endsWith('wordprocessingml.document'), '上传 docx（PK 魔数）通过');
const txt = uploadFileOnce({ ext: 'txt', mime: 'text/plain', plain: TXT });
ok(txt.ok === true, '上传 txt 通过');
const md = uploadFileOnce({ ext: 'md', mime: 'text/markdown', plain: TXT });
ok(md.ok === true, '上传 md 通过');

// 负样本：扩展名/魔数/大小。
eq(uploadFileOnce({ ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', plain: PNG }).code,
  'MOBILE_UPLOAD_MAGIC', '负样本：docx 声明但内容是图片 → MAGIC');
eq(uploadFileOnce({ ext: 'txt', mime: 'text/plain', plain: NUL }).code, 'MOBILE_UPLOAD_MAGIC', '负样本：txt 里含 NUL → MAGIC');
eq(uploadFileOnce({ ext: 'exe', mime: 'application/x-msdownload', plain: PDF }).code, 'MOBILE_UPLOAD_TYPE', '负样本：白名单外扩展名 → TYPE');
eq(uploadFileOnce({ ext: 'pdf', mime: 'application/pdf', plain: PDF, declared: MAX_FILE_BYTES + 1 }).code,
  'MOBILE_UPLOAD_TOO_LARGE', '负样本：>20MB → TOO_LARGE');
eq(store.findImage(path.relative(process.cwd(), found.file), { scope: 'uploads' }).ok, false, '负样本：按路径当 id 找不到');

// 审计：只有动作/结果/大小/类型，不记文件名/路径。
const auditFile = path.join(dataRoot, 'mobile', 'audit.jsonl');
const auditText = fs.readFileSync(auditFile, 'utf8');
ok(auditText.includes('upload-file'), '审计有 upload-file');
ok(!auditText.includes('报告') && !auditText.includes('uploads') && !auditText.includes(dataRoot), '审计不含文件名/路径');
// P65-R16：失败也审计（结果/错误码/大小/扩展名），但不记文件名/路径。
const auditRows = auditText.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const rejected = auditRows.filter((event) => event.action === 'upload-file' && event.ok === false);
ok(rejected.length >= 3, '审计有上传失败（类型/魔数/超限）', `实际 ${rejected.length}`);
ok(rejected.some((event) => event.code === 'MOBILE_UPLOAD_MAGIC'), '失败审计带错误码（MAGIC）');
ok(rejected.some((event) => event.code === 'MOBILE_UPLOAD_TOO_LARGE'), '失败审计带错误码（TOO_LARGE）');
ok(rejected.every((event) => !event.meta || (!event.meta.name && !event.meta.path && !event.meta.file)),
  '失败审计不含文件名/路径');
ok(rejected.every((event) => typeof event.deviceId === 'string' && event.deviceId.length <= 64), '失败审计带设备 id');
ok(!auditText.includes('8.8.8.8'), '审计不含公网 IP');

// ── 3. 记录归一：file 只有元数据 ────────────────────────────────────────
const withPath = normalizeConsoleRecord({
  role: 'owner', text: '看这个文件',
  file: { id: pdfId, mime: 'application/pdf', bytes: PDF.length, name: '../../secret/报告.pdf', path: found.file },
});
ok(withPath?.file, '记录：合法 file 保留');
eq(Object.keys(withPath.file).sort().join(','), 'bytes,id,mime,name', '记录：file 只有 4 个白名单字段');
ok(!JSON.stringify(withPath).includes(dataRoot) && !JSON.stringify(withPath).includes('uploads'), '记录：file 被丢掉路径');
eq(withPath.file.name, '报告.pdf', '记录：文件名只留最后一段');
eq(normalizeConsoleRecord({ role: 'owner', text: 'x', file: { id: pdfId, mime: 'application/x-msdownload', bytes: 3 } }).file, undefined,
  '记录：白名单外 mime 不写 file');
eq(normalizeConsoleFile({ id: pdfId, mime: 'application/pdf', bytes: 1, name: '../..' })?.name, '文件',
  '记录：坏文件名回退成「文件」而不是丢整个 file');

// ── 4. sendOwner：投递正文带路径，记录不带 ──────────────────────────────
const charDir = tempRoot('char');
const calls = [];
const logs = [];
const consoleService = makeConsoleService(charDir, { calls, logs });
const sent = await consoleService.sendOwner('文件给你', {
  source: 'mobile', deviceId: 'dev-a', idemKey: 'cid-file-1',
  file: { id: pdfId, mime: 'application/pdf', bytes: PDF.length, name: '报告.pdf', path: found.file },
});
ok(sent.ok === true, 'sendOwner：带文件发送成功');
ok(calls.length === 1, 'sendOwner：投递一次');
ok(calls[0].text.includes('主人发来一个文件：报告.pdf'), '投递正文有「主人发来一个文件：<名>」');
ok(calls[0].text.includes(`路径：${found.file}`), '投递正文带宿主内绝对路径');
ok(calls[0].text.includes(`${PDF.length} B`), '投递正文带大小');
const logRows = readConsoleRecords(charDir, { limit: 10 });
const row = logRows[0];
ok(row?.file && row.file.id === pdfId, 'console-log：记录带 file 元数据');
eq(Object.keys(row.file).sort().join(','), 'bytes,id,mime,name', 'console-log：file 只有元数据');
ok(!JSON.stringify(row).includes(dataRoot) && !JSON.stringify(row).includes('uploads'), 'console-log：不含路径');
ok(!String(row.text).includes('路径：'), 'console-log：正文只有主人的话');
const inbox = JSON.parse(fs.readFileSync(path.join(charDir, 'subsystems', 'console-inbox.json'), 'utf8'));
const inboxItem = (inbox.items || [])[0];
ok(String(inboxItem?.text || '').includes(`路径：${found.file}`), '收件箱：宿主侧投递文本带文件路径');
eq(inboxItem?.file, undefined, '收件箱：不额外存 file 结构（路径只在投递文本）');
ok(!JSON.stringify(inboxItem).includes('base64'), '收件箱：不存 base64');

// ── 5. mobile-chat：send 带 file / 幂等 / 失败重试 ───────────────────────
let sendCalls = 0;
let failNext = false;
const chatCalls = [];
const chatConsole = {
  async sendOwner(text, opts) {
    sendCalls += 1;
    chatCalls.push({ text, opts });
    if (failNext) { failNext = false; return { ok: false, status: 409, code: 'CONSOLE_MAIN_OFF', error: '主循环关着', hint: '打开主循环' }; }
    return {
      ok: true,
      message: {
        id: 'cc-file-1', at: new Date().toISOString(), role: 'owner', text, source: 'mobile',
        deviceId: opts.deviceId, clientId: opts.idemKey,
        ...(opts.file ? { file: { id: opts.file.id, mime: opts.file.mime, bytes: opts.file.bytes, name: opts.file.name } } : {}),
      },
      delivery: { mode: 'wait' },
    };
  },
};
const bridge = createMobileChatBridge({
  consoleChat: chatConsole,
  store,
  replyWindowMs: 0,
  log: () => {},
  readCurrentCharacter: () => ({ id: 'char-a', name: '小测', dir: charDir }),
  characterPaths: () => ({ dir: charDir }),
  isMainEnabled: () => true,
  supervisor: { consoleState: () => ({ running: true, starting: false, turnActive: false }) },
});
const payload = {
  text: '文件给你', clientId: 'cid-file-1', characterId: 'char-a',
  file: { uploadId: pdfId, name: '报告.pdf', mime: 'application/pdf', bytes: PDF.length },
};
const bridged = await bridge.onAction({ action: 'send', payload, session });
ok(bridged.ok === true && bridged.payload?.message?.file?.id === pdfId, '桥 send：回执记录带文件元数据', JSON.stringify(bridged).slice(0, 200));
eq(sendCalls, 1, '桥 send：调 sendOwner 一次');
eq(chatCalls[0].opts.file.path, found.file, '桥 send：把宿主路径交给 sendOwner');
ok(!JSON.stringify(bridged).includes(dataRoot) && !JSON.stringify(bridged).includes('uploads'), '桥 send：回执不含路径');
const dup = await bridge.onAction({ action: 'send', payload, session });
ok(dup.ok === true && dup.payload?.duplicate === true && sendCalls === 1, '桥 send：同 clientId 幂等（不重复落盘/投递）');

// 失败后用同一 clientId 重试成功。
failNext = true;
const retryPayload = { ...payload, clientId: 'cid-file-2' };
const failed = await bridge.onAction({ action: 'send', payload: retryPayload, session });
ok(failed.ok === false && failed.code === 'MOBILE_MAIN_OFF', '桥 send：主循环关 → MOBILE_MAIN_OFF', JSON.stringify(failed));
eq(sendCalls, 2, '桥 send：失败也真的试过一次');
const retried = await bridge.onAction({ action: 'send', payload: retryPayload, session });
ok(retried.ok === true && retried.payload?.message?.file?.name === '报告.pdf', '桥 send：同一 clientId 重试成功');
eq(sendCalls, 3, '桥 send：重试再投递一次');

// 负样本：坏 uploadId / 找不到 / 类型不对。
const badId = await bridge.onAction({ action: 'send', payload: { ...payload, clientId: 'cid-bad', file: { uploadId: '../etc/passwd', name: 'x.pdf' } }, session });
ok(badId.ok === false && badId.code === 'MOBILE_ENVELOPE_MALFORMED', '桥 send：坏 uploadId → ENVELOPE_MALFORMED');
const missing = await bridge.onAction({ action: 'send', payload: { ...payload, clientId: 'cid-missing', file: { uploadId: b64uEncode(randomBytes(16)), name: 'x.pdf' } }, session });
ok(missing.ok === false && missing.code === 'MOBILE_DOWNLOAD_NOT_FOUND', '桥 send：找不到文件 → DOWNLOAD_NOT_FOUND');
const badName = await bridge.onAction({ action: 'send', payload: { ...payload, clientId: 'cid-name', file: { uploadId: pdfId, name: '../..', mime: 'application/pdf', bytes: PDF.length } }, session });
ok(badName.ok === false && badName.code === 'MOBILE_UPLOAD_TYPE', '桥 send：坏文件名 → UPLOAD_TYPE');

// 清理：只删本测试派生在 %TEMP%/genzai-* 的临时目录。
for (const dir of roots) {
  if (!dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`拒绝删除越界目录：${dir}`);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`✓ test-mobile-file-send（${passed} 断言：白名单/魔数/大小/路径/幂等/重试/审计）`);
