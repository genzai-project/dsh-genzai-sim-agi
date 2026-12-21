#!/usr/bin/env node
/**
 * P65-R5：扫一扫解析 + 建群前端纯逻辑门禁。
 *
 * 钉住：`parsePairLink` 只认配对链接（#pair= / pair=），带 query 的 URL 也能解析；
 * 坏 base64 / 超长 / 非配对 URL / 纯文本 / 空内容都拒绝；不内置第三方二维码库（无 vendor/qr）。
 * 建群：勾选去重/禁用过滤、群名上限、旧后端 code → 「重启后可用」。
 * 只读源码，不连网关、不写 data/。
 *
 * 运行：node scripts/test-mobile-scan.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { b64uEncode } from '../src/mobile/crypto.js';
import { decodePairPayload, encodePairPayload } from '../src/mobile/pairing.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const scan = await import(pathToFileURL(path.join(MOBILE, 'scan.js')).href);
const groupCreate = await import(pathToFileURL(path.join(MOBILE, 'group-create.js')).href);

const pairId = b64uEncode(Uint8Array.from({ length: 16 }, (_, i) => i + 1));
const secret = b64uEncode(Uint8Array.from({ length: 32 }, (_, i) => i + 11));
const fingerprint = '0123456789abcdef0123456789abcdef';
const payload = encodePairPayload({
  url: 'http://192.168.1.5:3199/m/', pairId, secret, fingerprint, name: '手机',
});
const baseUrl = 'http://192.168.1.5:3199/m/';

// ── 正样本 ───────────────────────────────────────────────────────────────
const fromUrl = scan.parsePairLink(`${baseUrl}#pair=${payload}`, decodePairPayload);
assert.equal(fromUrl.ok, true, '标准配对链接可解析');
assert.equal(fromUrl.payload.pairId, pairId);
assert.equal(fromUrl.payload.secret, secret);
assert.equal(fromUrl.payload.url, baseUrl);
assert.equal(fromUrl.payload.name, '手机');

const withQuery = scan.parsePairLink(`${baseUrl}?from=qr&x=1#pair=${payload}`, decodePairPayload);
assert.equal(withQuery.ok, true, '带 query 的 URL 也能解析');
assert.equal(withQuery.payload.pairId, pairId);

const bare = scan.parsePairLink(`pair=${payload}`, decodePairPayload);
assert.equal(bare.ok, true, 'pair= 前缀也能解析');

const encoded = scan.parsePairLink(`${baseUrl}#pair=${encodeURIComponent(payload)}`, decodePairPayload);
assert.equal(encoded.ok, true, 'percent-encoding 的 payload 也能解析');
assert.equal(encoded.payload.pairId, pairId);

const spaced = scan.parsePairLink(`  ${baseUrl}#pair=${payload}  `, decodePairPayload);
assert.equal(spaced.ok, true, '首尾空白容忍');

// ── 负样本 ───────────────────────────────────────────────────────────────
const cases = [
  ['', 'MOBILE_SCAN_EMPTY'],
  ['   ', 'MOBILE_SCAN_EMPTY'],
  ['hello world', 'MOBILE_SCAN_NOT_PAIR'],
  ['https://example.com/pair', 'MOBILE_SCAN_NOT_PAIR'],
  ['http://192.168.1.5:3199/m/', 'MOBILE_SCAN_NOT_PAIR'],
  [payload, 'MOBILE_SCAN_NOT_PAIR'],
  ['#pair=', 'MOBILE_SCAN_EMPTY'],
  ['#pair=%%%%', 'MOBILE_SCAN_BAD_PAYLOAD'],
  [`#pair=${payload.slice(0, Math.floor(payload.length / 2))}`, 'MOBILE_SCAN_BAD_PAYLOAD'],
  ['pair=not-base64-at-all', 'MOBILE_SCAN_BAD_PAYLOAD'],
  [`#pair=${'A'.repeat(5000)}`, 'MOBILE_SCAN_TOO_LONG'],
  ['x'.repeat(5000), 'MOBILE_SCAN_TOO_LONG'],
  [null, 'MOBILE_SCAN_EMPTY'],
  [undefined, 'MOBILE_SCAN_EMPTY'],
];
for (const [input, code] of cases) {
  const result = scan.parsePairLink(input, decodePairPayload);
  assert.equal(result.ok, false, `应拒绝：${String(input).slice(0, 24)}`);
  assert.equal(result.code, code, `错误码：${String(input).slice(0, 24)}`);
  assert.equal(typeof result.error, 'string');
  assert.ok(result.error.length > 0);
  assert.ok(!String(result.hint || '').includes('pair='), '错误提示不泄露原始 payload');
}
const noDecoder = scan.parsePairLink(`${baseUrl}#pair=${payload}`);
assert.equal(noDecoder.ok, false);
assert.equal(noDecoder.code, 'MOBILE_SCAN_UNSUPPORTED', '没注入解码器时明确报没接好');

// ── 状态文案 / 不内置第三方库 ─────────────────────────────────────────────
assert.ok(scan.scanStatusText('unsupported').includes('不支持扫码'));
assert.ok(scan.scanStatusText('unsupported').includes('粘贴'));
assert.ok(scan.scanStatusText('no-code').includes('没找到二维码'));
assert.equal(scan.scanStatusText(''), '');
assert.equal(fs.existsSync(path.join(MOBILE, 'vendor', 'qr')), false, '没有内置第三方二维码库（用 BarcodeDetector + 粘贴兜底）');
const scanSource = fs.readFileSync(path.join(MOBILE, 'scan.js'), 'utf8');
assert.ok(scanSource.includes("typeof BarcodeDetector !== 'function'"), '不支持时走兜底文案');
assert.ok(scanSource.includes('confirmDialog') && scanSource.includes('重新配对'), '已配对时二次确认');
assert.ok(!/https?:\/\//i.test(scanSource), 'scan.js 无外部 URL');
assert.ok(!/eval\s*\(|new Function\s*\(/.test(scanSource), 'scan.js 无 eval');

// ── 建群前端纯逻辑 ───────────────────────────────────────────────────────
assert.equal(groupCreate.GROUP_NAME_MAX, 30);
assert.deepEqual(groupCreate.selectedMembersOf([
  { id: 'a', available: true }, { id: 'b', available: false }, { id: 'a', available: true },
  { id: '', available: true }, { id: 'c', available: true },
]), ['a', 'c'], '只留勾选/可用、去重保序');
assert.deepEqual(groupCreate.selectedMembersOf(null), []);
assert.deepEqual(groupCreate.selectedMembersOf([{ id: 'x' }]), [], '没 available 不算选中');

assert.ok(groupCreate.groupCreateErrorText({ code: 'MOBILE_ACTION_UNKNOWN' }).includes('电脑端还没更新'));
assert.ok(groupCreate.groupCreateErrorText({ code: 'GROUP_ACTION' }).includes('重启后可用'));
assert.ok(groupCreate.groupCreateErrorText({ code: 'GROUP_LIMIT', error: '群满了', hint: '删一个' }).includes('群满了'));
assert.ok(groupCreate.groupCreateErrorText({ code: 'MOBILE_GATEWAY_OFF' }).includes('连不上电脑'));
assert.ok(groupCreate.groupCreateErrorText({ code: 'MOBILE_INTERNAL', error: '没做成', hint: '再试' }).includes('再试'));

const createSource = fs.readFileSync(path.join(MOBILE, 'group-create.js'), 'utf8');
assert.ok(createSource.includes("action: 'group.create'") === false, '建群请求由 app.js 发（页面模块不直接 fetch）');
assert.ok(!/\bfetch\s*\(/.test(createSource), 'group-create.js 不直接 fetch');
assert.ok(createSource.includes('还没开机'), '禁用角色有说明');
assert.ok(createSource.includes('还没有可用的角色'), '0 个可用角色有空态');
assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(createSource), '不用 HTML 字符串注入');

// ── app.js 接线（字符串级） ───────────────────────────────────────────────
const app = fs.readFileSync(path.join(MOBILE, 'app.js'), 'utf8');
assert.ok(app.includes("action: 'group.create'"), 'app.js 发 group.create');
assert.ok(app.includes('decodePairPayload'), 'app.js 把 decodePairPayload 注入扫一扫');
assert.ok(app.includes('beginPairing(parsed)'), '扫到配对链接复用 beginPairing');
assert.ok(app.includes('closeGroupCreate()'), '建群成功/返回会关浮层');

console.log('✓ test-mobile-scan：配对链接正负样本/兜底文案/建群勾选与错误码');
