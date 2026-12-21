/**
 * @file src/config-secrets.js
 * @role config.json 三个 token 的编解码（不含 IO）；旧明文读兼容，写入时加密。
 * @exports CONFIG_SECRET_PATHS, decodeConfigSecrets, encodeConfigSecrets, plaintextSecretLabels
 * @note 返回新对象，不改入参；只碰 dsh.authToken / snowluma.accessToken / consoleToken。
 */
import { decodeSecret, encodeSecret, isSecretEnvelope } from './secret-codec.js';

export const CONFIG_SECRET_PATHS = Object.freeze([
  Object.freeze(['dsh', 'authToken']),
  Object.freeze(['snowluma', 'accessToken']),
  Object.freeze(['', 'consoleToken']),
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneSections(config) {
  const out = { ...config };
  if (isPlainObject(config.dsh)) out.dsh = { ...config.dsh };
  if (isPlainObject(config.snowluma)) out.snowluma = { ...config.snowluma };
  return out;
}

function mapSecrets(config, fn) {
  if (!isPlainObject(config)) return config;
  const out = cloneSections(config);
  for (const [section, key] of CONFIG_SECRET_PATHS) {
    const target = section ? out[section] : out;
    if (!isPlainObject(target)) continue;
    if (!Object.prototype.hasOwnProperty.call(target, key)) continue;
    try {
      target[key] = fn(target[key]);
    } catch (error) {
      const wrapped = new Error(`${section ? `${section}.` : ''}${key} 处理失败：${error?.message ?? error}`);
      wrapped.code = error?.code ?? 'SECRET_CODEC_FAILED';
      throw wrapped;
    }
  }
  return out;
}

/**
 * @param {object} config
 * @param {{decode?: (value:string)=>string}} [opts]
 */
export function decodeConfigSecrets(config, opts = {}) {
  return mapSecrets(config, (value) => decodeSecret(value, opts));
}

/**
 * @param {object} config
 * @param {{encode?: (value:string)=>string}} [opts]
 */
export function encodeConfigSecrets(config, opts = {}) {
  return mapSecrets(config, (value) => encodeSecret(value, opts));
}

/**
 * 找出 config 里**仍是明文**的秘密字段（体检用，纯逻辑、不读 IO、不返回值）。
 *
 * 为什么不复用 decodeConfigSecrets：读给 UI/运行时的链路会先解密，解密后就分不清
 * “明文”和“密文解出来的明文”了。这里必须看**原始** JSON。
 *
 * @param {object} config 原始 config（`dpapi:v1:` 仍是密文）
 * @returns {string[]} 形如 `snowluma.accessToken`；空数组 = 已加密或为空
 */
export function plaintextSecretLabels(config) {
  if (!isPlainObject(config)) return [];
  const labels = [];
  for (const [section, key] of CONFIG_SECRET_PATHS) {
    const target = section ? config[section] : config;
    if (!isPlainObject(target)) continue;
    if (!Object.prototype.hasOwnProperty.call(target, key)) continue;
    const value = target[key];
    if (typeof value !== 'string' || !value) continue;
    if (!isSecretEnvelope(value)) labels.push(section ? `${section}.${key}` : key);
  }
  return labels;
}
