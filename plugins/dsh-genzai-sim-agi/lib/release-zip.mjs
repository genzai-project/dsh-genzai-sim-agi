/**
 * @file lib/release-zip.mjs
 * @role 自更新发行包的安全 ZIP 读写（纯 Node，不依赖 PowerShell / 第三方库）
 * @exports createZip, inspectZip, extractZipTo, validateArchivePath, ReleaseZipError
 * @depends node:fs, node:path, node:zlib, node:crypto
 * @note 读取外部 zip 时一律拒绝路径穿越、绝对路径、NTFS ADS、Windows 设备名、重复条目、
 *       符号链接/非普通文件、加密条目、未知压缩方法、声明/实际大小不一致、CRC 不符与解压炸弹；
 *       解压只在调用方新建的空目录内写普通文件，不落盘任何链接。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export class ReleaseZipError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReleaseZipError';
    this.code = code;
  }
}

const DEFAULT_LIMITS = Object.freeze({
  maxEntries: 20000,
  maxZipBytes: 512 * 1024 * 1024,
  maxEntryBytes: 256 * 1024 * 1024,
  maxTotalBytes: 768 * 1024 * 1024,
  maxCompressionRatio: 200,
  ratioGraceBytes: 1024 * 1024,
});

const RESERVED_WINDOWS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/**
 * 校验收到的归档条目标识；拒绝所有在 Windows 上可能产生歧义/越界的名字。
 * @returns {string} 规范化的 POSIX 相对路径（文件）
 */
export function validateArchivePath(input, { directory = false } = {}) {
  let raw = String(input ?? '');
  if (!raw) throw new ReleaseZipError('ZIP_UNSAFE_PATH', '归档里有空路径');
  if (raw.endsWith('/') && directory) raw = raw.slice(0, -1);
  if (raw.includes('\0') || raw.includes('\\')) throw new ReleaseZipError('ZIP_UNSAFE_PATH', '归档路径包含非法分隔符');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw new ReleaseZipError('ZIP_TRAVERSAL', '归档路径是绝对路径');
  const parts = raw.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw new ReleaseZipError('ZIP_TRAVERSAL', '归档路径包含空段或上级引用');
    if (part.includes(':') || /[<>"|?*\x00-\x1f]/.test(part)) throw new ReleaseZipError('ZIP_UNSAFE_PATH', '归档路径包含非法字符');
    if (/[ .]$/.test(part)) throw new ReleaseZipError('ZIP_UNSAFE_PATH', '归档路径的段以空格或点结尾');
    if (RESERVED_WINDOWS.test(part)) throw new ReleaseZipError('ZIP_UNSAFE_PATH', '归档路径使用了 Windows 保留设备名');
    if (Buffer.byteLength(part, 'utf8') > 240) throw new ReleaseZipError('ZIP_UNSAFE_PATH', '归档路径的段过长');
  }
  if (raw.length > 1024) throw new ReleaseZipError('ZIP_UNSAFE_PATH', '归档路径过长');
  return raw;
}

function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date('1980-01-01T00:00:00Z');
  const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
  const dosDate = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  const dosTime = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
  return { dosDate, dosTime };
}

/**
 * 生成确定性的标准 zip（UTF-8 文件名、deflate/store，不产生 zip64）。
 * @param {Array<{name:string,data:Buffer|Uint8Array|string,mtime?:Date,deflate?:boolean}>} entries
 */
export function createZip(entries, { mtime = new Date('1980-01-01T00:00:00Z'), compressionLevel = 9 } = {}) {
  if (!Array.isArray(entries) || !entries.length) throw new ReleaseZipError('ZIP_EMPTY', 'zip 至少需要一个文件');
  const seen = new Set();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = validateArchivePath(entry?.name);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new ReleaseZipError('ZIP_DUPLICATE', `zip 条目重复：${name}`);
    seen.add(key);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '');
    if (data.length > 0xFFFFFFFE) throw new ReleaseZipError('ZIP_TOO_LARGE', '单文件超过 zip32 上限');
    const crc = crc32(data);
    const useDeflate = entry.deflate !== false && data.length > 0;
    const compressed = useDeflate ? zlib.deflateRawSync(data, { level: compressionLevel }) : data;
    const method = useDeflate ? 8 : 0;
    // 压缩反而更大时用 store，避免坏比率并省 CPU。
    const payload = useDeflate && compressed.length >= data.length ? data : compressed;
    const finalMethod = payload === data && useDeflate ? 0 : method;
    if (offset > 0xFFFFFFFE - payload.length - 30) throw new ReleaseZipError('ZIP_TOO_LARGE', 'zip 超过 4GB 上限');
    const nameBytes = Buffer.from(name, 'utf8');
    const { dosDate, dosTime } = dosDateTime(entry.mtime ?? mtime);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(finalMethod, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, version 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(finalMethod, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, payload);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + payload.length;
  }
  if (entries.length > 0xFFFE) throw new ReleaseZipError('ZIP_TOO_LARGE', '条目过多（不支持 zip64）');
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, end]);
}

function normalizeLimits(limits) {
  return { ...DEFAULT_LIMITS, ...(limits && typeof limits === 'object' ? limits : {}) };
}

/**
 * 完整校验 zip 并返回所有普通文件的内存内容。
 * @param {Buffer|Uint8Array} input
 * @returns {{files:Array<{name:string,data:Buffer,size:number,sha256:string,crc32:number}>, totalBytes:number, entryCount:number}}
 */
export function inspectZip(input, limits = {}) {
  const lim = normalizeLimits(limits);
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
  if (!buf.length) throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 为空');
  if (buf.length > lim.maxZipBytes) throw new ReleaseZipError('ZIP_TOO_LARGE', 'zip 超过允许的大小');
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 0xFFFF);
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) { eocd = i; break; }
    }
  }
  if (eocd < 0) throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 缺少中央目录结尾（文件可能被截断）');
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const diskEntries = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || diskEntries !== count) throw new ReleaseZipError('ZIP_UNSUPPORTED', '不支持分卷 zip');
  if (count === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) throw new ReleaseZipError('ZIP_UNSUPPORTED', '不支持 zip64');
  if (count === 0) throw new ReleaseZipError('ZIP_EMPTY', 'zip 没有文件');
  if (count > lim.maxEntries) throw new ReleaseZipError('ZIP_BOMB', `zip 条目过多（${count}）`);
  if (cdOffset + cdSize > eocd) throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 中央目录越界');
  const seen = new Set();
  const metas = [];
  let pos = cdOffset;
  let declaredTotal = 0;
  for (let index = 0; index < count; index += 1) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 中央目录条目损坏');
    }
    const madeBy = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const diskStart = buf.readUInt16LE(pos + 34);
    const externalAttr = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 中央目录条目越界');
    const nameBytes = buf.subarray(pos + 46, pos + 46 + nameLen);
    const nameRaw = nameBytes.toString('utf8');
    if (Buffer.from(nameRaw, 'utf8').compare(nameBytes) !== 0) throw new ReleaseZipError('ZIP_UNSAFE_PATH', '归档文件名不是合法 UTF-8');
    const unixMode = madeBy >> 8 === 3 ? ((externalAttr >>> 16) & 0xFFFF) : 0;
    const fileType = unixMode & 0xF000;
    if (fileType === 0o120000) throw new ReleaseZipError('ZIP_SYMLINK', '归档包含符号链接');
    if (flags & 0x0001) throw new ReleaseZipError('ZIP_ENCRYPTED', '不支持加密 zip');
    if (![0, 8].includes(method)) throw new ReleaseZipError('ZIP_UNSUPPORTED', `不支持的压缩方法 ${method}`);
    if (diskStart !== 0) throw new ReleaseZipError('ZIP_UNSUPPORTED', '不支持分卷 zip');
    if (compSize === 0xFFFFFFFF || size === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) throw new ReleaseZipError('ZIP_UNSUPPORTED', '不支持 zip64');
    const isDir = nameRaw.endsWith('/') || fileType === 0o040000 || ((externalAttr & 0x10) !== 0 && !fileType && size === 0);
    if (fileType && fileType !== 0o100000 && fileType !== 0o040000) throw new ReleaseZipError('ZIP_UNSUPPORTED', '归档包含非普通文件');
    if (isDir && size !== 0) throw new ReleaseZipError('ZIP_UNSAFE_PATH', '目录条目的内容非空');
    const name = validateArchivePath(nameRaw, { directory: isDir });
    const key = name.toLowerCase();
    if (seen.has(key)) throw new ReleaseZipError('ZIP_DUPLICATE', `zip 条目重复（大小写不敏感）：${name}`);
    seen.add(key);
    if (size > lim.maxEntryBytes) throw new ReleaseZipError('ZIP_BOMB', `单文件解压后过大：${name}`);
    declaredTotal += size;
    if (size > lim.ratioGraceBytes && (compSize === 0 || size / compSize > lim.maxCompressionRatio)) {
      throw new ReleaseZipError('ZIP_BOMB', `疑似压缩炸弹（压缩比过高）：${name}`);
    }
    if (declaredTotal > lim.maxTotalBytes) throw new ReleaseZipError('ZIP_BOMB', '解压总大小超过限制');
    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 本地文件头损坏');
    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localMethod = buf.readUInt16LE(localOffset + 8);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    if (localMethod !== method) throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 本地头与中央目录方法不一致');
    if ((localFlags & 0x0001) !== 0) throw new ReleaseZipError('ZIP_ENCRYPTED', '不支持加密 zip');
    const localNameBytes = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen);
    if (!localNameBytes.equals(nameBytes)) throw new ReleaseZipError('ZIP_UNSAFE_PATH', 'zip 本地头文件名与中央目录不一致');
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 条目数据越界');
    metas.push({ name, isDir, method, crc, compSize, size, dataStart });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (pos !== cdOffset + cdSize) throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 中央目录长度不一致');
  // 条目数据区间不得重叠（防止一个本地头被多处引用/拼接炸弹）。
  const ranges = metas.filter((m) => m.compSize > 0).map((m) => [m.dataStart, m.dataStart + m.compSize]).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i][0] < ranges[i - 1][1]) throw new ReleaseZipError('ZIP_TRUNCATED', 'zip 条目数据区间重叠');
  }
  const files = [];
  let actualTotal = 0;
  for (const meta of metas) {
    if (meta.isDir) continue;
    const raw = buf.subarray(meta.dataStart, meta.dataStart + meta.compSize);
    let data;
    try {
      if (meta.method === 0) {
        if (raw.length !== meta.size) throw new ReleaseZipError('ZIP_SIZE_MISMATCH', `条目大小不符：${meta.name}`);
        data = Buffer.from(raw);
      } else {
        data = zlib.inflateRawSync(raw, { maxOutputLength: meta.size + 1 });
      }
    } catch (error) {
      if (error instanceof ReleaseZipError) throw error;
      if (error?.code === 'ERR_BUFFER_TOO_LARGE' || error?.code === 'Z_BUF_ERROR') {
        throw new ReleaseZipError('ZIP_SIZE_MISMATCH', `条目实际大小与声明不符：${meta.name}`);
      }
      throw new ReleaseZipError('ZIP_CORRUPT', `条目解压失败：${meta.name}`);
    }
    if (data.length !== meta.size) throw new ReleaseZipError('ZIP_SIZE_MISMATCH', `条目实际大小与声明不符：${meta.name}`);
    if (crc32(data) !== meta.crc) throw new ReleaseZipError('ZIP_CRC_MISMATCH', `条目 CRC 校验失败：${meta.name}`);
    actualTotal += data.length;
    if (actualTotal > lim.maxTotalBytes) throw new ReleaseZipError('ZIP_BOMB', '实际解压总大小超过限制');
    files.push({ name: meta.name, data, size: data.length, crc32: meta.crc, sha256: crypto.createHash('sha256').update(data).digest('hex') });
  }
  if (!files.length) throw new ReleaseZipError('ZIP_EMPTY', 'zip 没有普通文件');
  return { files, totalBytes: actualTotal, entryCount: count };
}

/**
 * 安全解压到调用方准备的新目录（只写普通文件）。不会清理目标已有内容。
 */
export function extractZipTo(input, destination, limits = {}) {
  const destRoot = path.resolve(String(destination ?? ''));
  const zip = inspectZip(input, limits);
  fs.mkdirSync(destRoot, { recursive: true });
  let bytes = 0;
  for (const file of zip.files) {
    const target = path.resolve(destRoot, ...file.name.split('/'));
    const rel = path.relative(destRoot, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new ReleaseZipError('ZIP_TRAVERSAL', '解压目标越界');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.data, { flag: 'wx' });
    bytes += file.size;
  }
  return { files: zip.files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })), bytes, entryCount: zip.entryCount };
}
