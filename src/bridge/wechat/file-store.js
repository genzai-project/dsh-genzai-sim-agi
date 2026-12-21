/**
 * @file src/bridge/wechat/file-store.js
 * @role P73-S4：微信桥接运行态的原子 JSON 文件读写（0600 权限、失败不覆盖旧文件）
 * @exports readJsonFile, atomicWriteJsonFile, ensurePrivateDir
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 目录不存在时创建，并在支持 POSIX 权限的平台上收紧到 0700。 */
export function ensurePrivateDir(dir, mode = 0o700) {
  const target = path.resolve(String(dir));
  fs.mkdirSync(target, { recursive: true, mode });
  try { fs.chmodSync(target, mode); } catch { /* Windows 上无 POSIX 位，忽略 */ }
  return target;
}

/**
 * 读 JSON 文件。
 * - 不存在：返回 {exists:false, value:fallback}
 * - 读取/解析失败：返回 {exists:true, value:fallback, error:true}（调用方按场景决定 fail-closed 或保守降级）
 */
export function readJsonFile(file, fallback = null) {
  const target = String(file ?? '');
  if (!target) return { exists: false, value: fallback, error: false };
  let text;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, value: fallback, error: false };
    return { exists: true, value: fallback, error: true };
  }
  try {
    return { exists: true, value: JSON.parse(text), error: false };
  } catch {
    return { exists: true, value: fallback, error: true };
  }
}

/** 同目录临时文件 + 0600 + 原子替换；写失败不碰旧文件。 */
export function atomicWriteJsonFile(file, value, { mode = 0o600, spaces = 2 } = {}) {
  const target = path.resolve(String(file));
  ensurePrivateDir(path.dirname(target));
  const tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const text = `${JSON.stringify(value, null, spaces)}\n`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 fsync，忽略 */ }
    fs.closeSync(fd);
    fd = null;
    try { fs.chmodSync(tmp, mode); } catch { /* Windows 上无 POSIX 位，忽略 */ }
    fs.renameSync(tmp, target);
    try { fs.chmodSync(target, mode); } catch { /* 忽略 */ }
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
  return target;
}
