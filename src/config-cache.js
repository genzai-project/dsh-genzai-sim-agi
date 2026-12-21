/**
 * @file src/config-cache.js
 * @role config.json 的进程内读缓存：按 mtime + size + ctime 命中，命中时返回深拷贝。
 * @exports readConfigFile, invalidateConfigCache, clearConfigCache, configCacheStats
 * @note 缓存的是「解密后的配置」；DPAPI 解密本身由 secret-codec 按密文缓存。
 * @note 只驻留内存：不写盘、不打日志、不把值放进错误信息。
 */
/**
 * 为什么需要这一层
 * ----------------
 * `config.json` 的三个 token 是 Windows DPAPI 密文。解密必须起 PowerShell，
 * 单次约 1.3 s；而一个 MCP 工具调用会读 config 2–4 次（getAccess / getOneBotConfig /
 * agentApiBase / readConsoleToken 各一次），于是每次工具调用多等 2–5 s。
 *
 * 修法分两层：
 *   1. `secret-codec` 按**密文串**缓存明文（密文不变就不用再解密）；
 *   2. 本模块按文件 `mtime + size + ctime` 缓存整份**解密后**配置，文件没变就不重读、
 *      不重新解码。写配置的进程负责 `invalidateConfigCache(file)`。
 *
 * 为什么命中时要深拷贝
 * --------------------
 * 桥接的很多端点会「读整份 config → 改一个字段 → 原子写回」，调用方拿到的对象会被原地
 * 修改。如果缓存直接把同一个对象交出去，没写盘前的修改就会污染后续读取。因此缓存保存
 * 自己的一份，每次返回 `structuredClone` 的副本。
 *
 * 边界
 * ----
 * - 只缓存成功读到并成功解析的配置；文件缺失/损坏/解密失败不缓存（下次还会重试）。
 * - 缓存条目有上限，避免反复迁移/测试产生无限增长；超出时淘汰最旧的一条。
 * - 跨进程不共享：桥接、插件宿主、两个 MCP 各有一份，靠文件时间戳互相失效。
 */
import fs from 'node:fs';
import path from 'node:path';
import { decodeConfigSecrets } from './config-secrets.js';

const CACHE_LIMIT = 8;
/** @type {Map<string, {mtimeMs:number,size:number,ctimeMs:number,decode:Function,raw:any,config:any}>} */
const cache = new Map();

function clone(value) {
  if (value == null) return value;
  return structuredClone(value);
}

function fileError(target, action, cause) {
  const error = new Error(`配置文件${action}失败：${target}（${cause?.message ?? cause}）`);
  error.code = 'CONFIG_FILE_ERROR';
  error.cause = cause;
  return error;
}

/**
 * 读一份 JSON 配置并解密其中的秘密字段；文件未变化时走缓存。
 *
 * @param {string} file 配置文件路径（相对路径会按进程 cwd 解析）。
 * @param {{decode?: (raw:any)=>any}} [opts] 仅供测试注入；不同 decode 函数视为不同缓存条目。
 * @returns {{raw:any, config:any}} raw 是原样 JSON（密文仍是密文）；config 是解密后的副本。
 * @throws {Error & {code:'CONFIG_FILE_ERROR'}} 文件缺失/读取失败/JSON 解析失败。
 * @throws {Error & {code:string}} 解密失败（由 secret-codec 给出稳定 code）。
 */
export function readConfigFile(file, { decode = decodeConfigSecrets } = {}) {
  const target = path.resolve(file);
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (cause) {
    throw fileError(target, '读取', cause);
  }

  const hit = cache.get(target);
  if (hit
    && hit.mtimeMs === stat.mtimeMs
    && hit.size === stat.size
    && hit.ctimeMs === stat.ctimeMs
    && hit.decode === decode) {
    return { raw: clone(hit.raw), config: clone(hit.config) };
  }

  let text;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (cause) {
    throw fileError(target, '读取', cause);
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw fileError(target, '解析', cause);
  }

  const config = decode(raw);
  if (!cache.has(target) && cache.size >= CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(target, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ctimeMs: stat.ctimeMs,
    decode,
    raw,
    config,
  });
  return { raw: clone(raw), config: clone(config) };
}

/** 写配置后调用：下一次读会重新 stat/解析/解密。 */
export function invalidateConfigCache(file) {
  cache.delete(path.resolve(file));
}

/** 测试/进程收尾用。 */
export function clearConfigCache() {
  cache.clear();
}

/** 只读统计（便于测试与诊断，不暴露配置内容）。 */
export function configCacheStats() {
  return { size: cache.size, limit: CACHE_LIMIT };
}
