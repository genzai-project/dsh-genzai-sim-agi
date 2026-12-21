/**
 * @file scripts/lib/supervisor-source.mjs
 * @role 读 supervisor 拆分后的“源码全集”（入口 supervisor.js + supervisor/ 下所有模块）。
 * @note P64-R14 起 supervisor 由多文件组成；静态契约测试用这个 helper 一次读全，
 *       断言仍保持原意图（检查某段代码/接线是否存在），不按单文件路径硬编码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @param {string|URL} subsystemsDir lib/subsystems 目录（可传 URL）
 * @returns {string} 入口 + 所有域模块的源码，按文件名排序拼接
 */
export function readSupervisorSource(subsystemsDir) {
  const dir = subsystemsDir instanceof URL ? fileURLToPath(subsystemsDir) : String(subsystemsDir);
  const parts = [];
  const entry = path.join(dir, 'supervisor.js');
  if (fs.existsSync(entry)) parts.push(fs.readFileSync(entry, 'utf8'));
  let names = [];
  try {
    names = fs.readdirSync(path.join(dir, 'supervisor'))
      .filter((name) => name.endsWith('.js'))
      .sort();
  } catch {
    names = [];
  }
  for (const name of names) parts.push(fs.readFileSync(path.join(dir, 'supervisor', name), 'utf8'));
  return parts.join('\n');
}
