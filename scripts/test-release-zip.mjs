// @domain release
// P77-S2：安全 ZIP 读写回归（路径穿越/符号链接/炸弹/重复/加密/CRC/截断/大小）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createZip, inspectZip, extractZipTo, ReleaseZipError, validateArchivePath, crc32 } from '../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs';

let passed = 0;
const ok = (cond, label, extra = '') => {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
};
const expectCode = (fn, code, label) => {
  let got = '';
  try { fn(); } catch (error) { got = error?.code || String(error); }
  ok(got === code, `${label}（期望 ${code}）`, `实际 ${got}`);
};
const mtime = new Date('2026-12-20T00:00:00Z');
const buf1 = createZip([
  { name: 'a.txt', data: 'hello\n', mtime },
  { name: 'dir/中文.txt', data: '你好，GENZAI\n', mtime },
  { name: 'empty.bin', data: Buffer.alloc(0), mtime },
  { name: 'stored.bin', data: Buffer.from('stored-data'), mtime, deflate: false },
], { mtime });
const zip1 = inspectZip(buf1);
ok(zip1.files.length === 4, '标准 zip 往返 4 个文件');
ok(zip1.files.find((f) => f.name === 'a.txt').data.toString() === 'hello\n', 'deflate 条目内容往返一致');
ok(zip1.files.find((f) => f.name === 'dir/中文.txt').data.toString('utf8') === '你好，GENZAI\n', 'UTF-8 文件名与内容往返一致');
ok(zip1.files.find((f) => f.name === 'stored.bin').size === 11, 'store 条目大小正确');
const buf2 = createZip([
  { name: 'a.txt', data: 'hello\n', mtime },
  { name: 'dir/中文.txt', data: '你好，GENZAI\n', mtime },
  { name: 'empty.bin', data: Buffer.alloc(0), mtime },
  { name: 'stored.bin', data: Buffer.from('stored-data'), mtime, deflate: false },
], { mtime });
ok(Buffer.compare(buf1, buf2) === 0, '同一输入/时间生成确定性 zip');
ok(crc32(Buffer.from('123456789')) === 0xCBF43926, 'CRC32 标准向量');
for (const bad of ['../x', 'a/../../x', '/abs', 'C:/x', 'a\\b', 'a//b', 'a/./b', 'a:b', 'CON', 'dir/nul.txt', 'x. ', 'a\u0000b', '']) {
  let badName = false;
  try { validateArchivePath(bad); } catch (e) { badName = e.code === 'ZIP_TRAVERSAL' || e.code === 'ZIP_UNSAFE_PATH'; }
  ok(badName, `拒绝不安全归档路径 ${JSON.stringify(bad)}`);
}
expectCode(() => createZip([]), 'ZIP_EMPTY', '空 zip 被拒绝');
expectCode(() => createZip([{ name: 'A.txt', data: 'a' }, { name: 'a.txt', data: 'b' }]), 'ZIP_DUPLICATE', '大小写不敏感重复条目被拒绝');

// 篡改已有 zip 的具体字段用于攻击回归。
const firstZip = createZip([{ name: 'a/payload.txt', data: 'safe payload\n', mtime }], { mtime });
function findCentral(buf) {
  for (let i = buf.length - 22; i >= 0; i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) return { eocd: i, cd: buf.readUInt32LE(i + 16) };
  throw new Error('no central');
}
const centralPos = findCentral(firstZip).cd;
const localNamePos = 30;
function tampered(mutate) {
  const copy = Buffer.from(firstZip);
  mutate(copy, findCentral(copy).cd);
  return copy;
}
expectCode(() => inspectZip(tampered((b) => { Buffer.from('../evil.txt').copy(b, localNamePos); Buffer.from('../evil.txt').copy(b, centralPos + 46); })), 'ZIP_TRAVERSAL', '原始 zip 改名为 ../ 穿越被拒绝');
expectCode(() => inspectZip(tampered((b, cd) => { b.writeUInt16LE(0x0801, 6); b.writeUInt16LE(0x0801, 8); b.writeUInt16LE(0x0001, cd + 8); })), 'ZIP_ENCRYPTED', '加密标记被拒绝');
expectCode(() => inspectZip(tampered((b, cd) => { b.writeUInt16LE((3 << 8) | 20, cd + 4); b.writeUInt32LE(((0o120777) << 16) >>> 0, cd + 38); })), 'ZIP_SYMLINK', 'unix 符号链接条目被拒绝');
expectCode(() => inspectZip(tampered((b, cd) => { b.writeUInt16LE(12, cd + 10); b.writeUInt16LE(12, 8); })), 'ZIP_UNSUPPORTED', '未知压缩方法被拒绝');
expectCode(() => inspectZip(tampered((b, cd) => { b.writeUInt32LE(0xdeadbeef, cd + 16); })), 'ZIP_CRC_MISMATCH', 'CRC 不符被拒绝');
expectCode(() => inspectZip(tampered((b, cd) => { b.writeUInt32LE(1, cd + 24); })), 'ZIP_SIZE_MISMATCH', '中央目录声明大小与实际不符被拒绝');
expectCode(() => inspectZip(tampered((b) => { Buffer.from('a/other0.txt!').copy(b, localNamePos); })), 'ZIP_UNSAFE_PATH', '本地头与中央目录文件名不一致被拒绝');
expectCode(() => inspectZip(firstZip.subarray(0, firstZip.length - 5)), 'ZIP_TRUNCATED', '截断 zip 被拒绝');
expectCode(() => inspectZip(Buffer.alloc(0)), 'ZIP_TRUNCATED', '空字节被拒绝');
expectCode(() => inspectZip(firstZip, { maxZipBytes: 10 }), 'ZIP_TOO_LARGE', 'zip 总大小超限被拒绝');
expectCode(() => inspectZip(firstZip, { maxEntries: 0 }), 'ZIP_BOMB', '条目数超限被拒绝');

// 高压缩比 zip 炸弹：5MB 零 + 限比 20（grace 1MB 以上检查）→ ZIP_BOMB
const bomb = createZip([{ name: 'zero.bin', data: Buffer.alloc(5 * 1024 * 1024), mtime }], { mtime });
expectCode(() => inspectZip(bomb, { maxCompressionRatio: 20, ratioGraceBytes: 1024 * 1024 }), 'ZIP_BOMB', '高压缩比炸弹被拒绝');
ok(inspectZip(bomb, { maxCompressionRatio: 2000 }).files[0].size === 5 * 1024 * 1024, '正常大文件在合理限制内可通过');

// 重复条目：复制同一个中央目录项并改第二条大小写（不能靠 createZip，它自己会拒绝）。
const one = createZip([{ name: 'x.txt', data: 'x', mtime }], { mtime });
const cd = findCentral(one).cd;
const centralSize = one.readUInt32LE(findCentral(one).eocd + 12);
const twoEntries = Buffer.alloc(cd + centralSize * 2 + 22);
one.copy(twoEntries, 0, 0, cd + centralSize);
const secondCentral = Buffer.from(one.subarray(cd, cd + centralSize));
secondCentral[46] = 'X'.charCodeAt(0);
secondCentral.copy(twoEntries, cd + centralSize);
const eocd2 = cd + centralSize * 2;
one.copy(twoEntries, eocd2, findCentral(one).eocd);
twoEntries.writeUInt16LE(2, eocd2 + 8);
twoEntries.writeUInt16LE(2, eocd2 + 10);
twoEntries.writeUInt32LE(centralSize * 2, eocd2 + 12);
expectCode(() => inspectZip(twoEntries), 'ZIP_DUPLICATE', '重复条目（仅大小写不同）被拒绝');

// 解压落盘只在新建目录写普通文件。
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-zip-extract-'));
try {
  const dest = path.join(base, 'out');
  const result = extractZipTo(firstZip, dest);
  ok(result.files.length === 1, '解压返回文件清单');
  ok(fs.readFileSync(path.join(dest, 'a', 'payload.txt'), 'utf8') === 'safe payload\n', '解压内容正确');
  expectCode(() => extractZipTo(firstZip, dest), 'EEXIST', '解压到已有同名文件不会静默覆盖（wx）');
  const escapeDest = path.join(base, 'dest2');
  const evil = tampered((b) => { Buffer.from('../evil.txt').copy(b, localNamePos); Buffer.from('../evil.txt').copy(b, centralPos + 46); });
  expectCode(() => extractZipTo(evil, escapeDest), 'ZIP_TRAVERSAL', '解压路径穿越在写盘前被拒绝');
  ok(!fs.existsSync(path.join(base, 'evil.txt')), '穿越文件没有落到目标外');
} finally {
  const probe = path.resolve(base);
  if (!probe.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${probe}`);
  console.log(`将删除临时目录：${probe}`);
  fs.rmSync(probe, { recursive: true, force: true });
}
console.log(`✅ test-release-zip：${passed} 项通过`);
