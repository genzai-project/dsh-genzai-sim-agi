/**
 * @file src/token-official.js
 * @role 官方 token 余额（DeepSeek /user/balance）+ 当前默认密钥解析 + 分系统密钥解析
 * @exports MODEL_KEYS_FILE, modelKeysPath, readModelKeys, resolveDeepSeekKey,
 *          systemKeyRef, resolveSystemKey,
 *          parseDeepSeekBalance, fetchDeepSeekBalance, officialBalance
 * @note 只读；绝不返回密钥、Authorization 头、账号信息；失败返回可读 code/hint，让调用方回退本地账本。
 * @note `resolveSystemKey()` 返回的 `key` 只在进程内用来查余额，**不得**进入 HTTP 响应或日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import { decodeSecret, isSecretEnvelope } from './secret-codec.js';
import { SUBSYSTEM_KEY_REFS } from './dsh-provider-routes.js';
import { dataHomeForDshHome } from './data-home.js';

export const MODEL_KEYS_FILE = 'model-keys.json';
export const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';

export function modelKeysPath(dshHome) {
  const home = String(dshHome ?? '').trim();
  if (!home) return '';
  return path.join(dataHomeForDshHome(home).home, MODEL_KEYS_FILE);
}

function readJson(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function readModelKeys(dshHome) {
  const file = modelKeysPath(dshHome);
  if (!file) return {};
  const parsed = readJson(file);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function candidateKeys(keys) {
  if (!keys || typeof keys !== 'object') return [];
  const out = [];
  const push = (value, source) => {
    if (typeof value === 'string' && value.trim()) out.push({ value: value.trim(), source });
  };
  push(keys.default, 'model-keys.default');
  push(keys.deepseek, 'model-keys.deepseek');
  push(keys.default?.key, 'model-keys.default.key');
  push(keys.deepseek?.key, 'model-keys.deepseek.key');
  push(keys.bySystem?.default?.key, 'model-keys.bySystem.default');
  return out;
}

/** 从 DSH 凭据 refs 里取 DEEPSEEK_API_KEY（只读这一行，不解析其他 secret）。 */
function keyFromDshCredentials(dshHome) {
  const home = String(dshHome ?? '').trim();
  if (!home) return null;
  const file = path.join(home, '.credentials.yaml');
  try {
    const text = fs.readFileSync(file, 'utf8');
    const match = text.match(/^\s*DEEPSEEK_API_KEY:\s*([^\s#]+)\s*$/m);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * 解析“当前默认”key。每系统 bySystem 先预留，但现在只用 default/deepseek。
 * @returns {{configured:boolean, key?:string, source?:string, code?:string, hint?:string}}
 */
export function resolveDeepSeekKey({ dshHome = '', env = process.env } = {}) {
  const candidates = [];
  if (env.SURFCORE_DEEPSEEK_KEY) candidates.push({ value: String(env.SURFCORE_DEEPSEEK_KEY).trim(), source: 'env.SURFCORE_DEEPSEEK_KEY' });
  if (env.DEEPSEEK_API_KEY) candidates.push({ value: String(env.DEEPSEEK_API_KEY).trim(), source: 'env.DEEPSEEK_API_KEY' });
  candidates.push(...candidateKeys(readModelKeys(dshHome)));
  const fromDsh = keyFromDshCredentials(dshHome);
  if (fromDsh) candidates.push({ value: fromDsh, source: 'dsh.credentials' });

  for (const candidate of candidates) {
    let key = candidate.value;
    if (!key) continue;
    try {
      if (isSecretEnvelope(key)) key = decodeSecret(key);
      if (typeof key === 'string' && key.trim()) {
        return { configured: true, key: key.trim(), source: candidate.source };
      }
    } catch (error) {
      return {
        configured: false,
        code: 'TOKEN_KEY_UNREADABLE',
        hint: `当前 key 无法解密（${error?.code ?? 'DPAPI_FAILED'}）；请用同一 Windows 用户，或在 model-keys.json 里重新填明文 key`,
      };
    }
  }
  return {
    configured: false,
    code: 'TOKEN_KEY_MISSING',
    hint: `未配置 DeepSeek key：可设 DEEPSEEK_API_KEY，或写 ${modelKeysPath(dshHome) || '~/.dsh/surfcore/model-keys.json'}`,
  };
}

/**
 * 子系统 → DSH 凭据引用名。引用名必须是 POSIX 标识符（凭据 seam 的规则）。
 * @param {'main'|'qq'|'bili'|'work'|string} system
 * @returns {string} 空串 = 不认识这个系统
 */
export function systemKeyRef(system) {
  const id = String(system ?? '').trim().toLowerCase();
  return SUBSYSTEM_KEY_REFS[id] ?? '';
}

/**
 * 解析某个子系统自己的 key：DSH 凭据（GENZAI_<SYS>_KEY）优先，
 * 其次 `model-keys.json` 的 `bySystem.<system>.key`（兼容旧手动配置）。
 *
 * @note 返回值里的 `key` 只用于进程内查余额/写路由；**绝不能**进 HTTP 响应、日志或错误文案。
 * @returns {Promise<{configured:boolean, key?:string, source?:string, code?:string, hint?:string}>}
 */
export async function resolveSystemKey({ dshHome = '', credentials = null, system = '' } = {}) {
  const id = String(system ?? '').trim().toLowerCase();
  const ref = systemKeyRef(id);
  if (!ref) {
    return { configured: false, code: 'TOKEN_KEY_SYSTEM', hint: `未知的子系统（只支持 ${Object.keys(SUBSYSTEM_KEY_REFS).join(' / ')}）` };
  }
  if (credentials?.resolve) {
    try {
      const hit = await credentials.resolve(ref);
      const value = typeof hit === 'string' ? hit : hit?.value;
      if (typeof value === 'string' && value.trim()) {
        return { configured: true, key: value.trim(), source: `credentials.${ref}` };
      }
    } catch (error) {
      return {
        configured: false,
        code: 'TOKEN_KEY_UNREADABLE',
        hint: `${ref} 读取失败（${error?.code ?? 'CREDENTIALS_FAILED'}）；请重新填一次或清除`,
      };
    }
  }
  const keys = readModelKeys(dshHome);
  const raw = keys?.bySystem?.[id]?.key ?? keys?.bySystem?.[id];
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const key = isSecretEnvelope(raw) ? decodeSecret(raw) : raw;
      if (typeof key === 'string' && key.trim()) {
        return { configured: true, key: key.trim(), source: `model-keys.bySystem.${id}` };
      }
    } catch (error) {
      return {
        configured: false,
        code: 'TOKEN_KEY_UNREADABLE',
        hint: `model-keys.bySystem.${id} 无法解密（${error?.code ?? 'DPAPI_FAILED'}）；请用同一 Windows 用户，或重新填`,
      };
    }
  }
  return {
    configured: false,
    code: 'TOKEN_KEY_MISSING',
    hint: `未配置 ${ref}：可在「用量与额度」对应卡片里填，或写 model-keys.json 的 bySystem.${id}.key`,
  };
}

export function parseDeepSeekBalance(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('官方余额响应不是对象');
  const infos = Array.isArray(payload.balance_infos) ? payload.balance_infos : [];
  const balances = infos.map((item) => ({
    currency: String(item?.currency ?? 'CNY'),
    total: String(item?.total_balance ?? ''),
    granted: String(item?.granted_balance ?? ''),
    toppedUp: String(item?.topped_up_balance ?? ''),
  }));
  return {
    available: payload.is_available === true,
    balances,
  };
}

export async function fetchDeepSeekBalance({ key, fetchImpl = fetch, timeoutMs = 6000, url = DEEPSEEK_BALANCE_URL } = {}) {
  if (!key) throw new Error('缺少 DeepSeek key');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 6000));
  timer.unref?.();
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  if (!response.ok) {
    const error = new Error(`官方余额接口 HTTP ${response.status}`);
    error.code = response.status === 401 ? 'TOKEN_BALANCE_UNAUTHORIZED' : 'TOKEN_BALANCE_HTTP';
    throw error;
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('官方余额响应不是合法 JSON');
  }
  return parseDeepSeekBalance(json);
}

/** 只读官方余额；失败只回 code/hint，绝不回 key。 */
export async function officialBalance({ dshHome = '', env = process.env, fetchImpl = fetch, timeoutMs = 6000 } = {}) {
  const resolved = resolveDeepSeekKey({ dshHome, env });
  if (!resolved.configured) {
    return { ok: false, configured: false, code: resolved.code, hint: resolved.hint };
  }
  try {
    const parsed = await fetchDeepSeekBalance({ key: resolved.key, fetchImpl, timeoutMs });
    return {
      ok: true,
      configured: true,
      provider: 'deepseek',
      keySource: resolved.source,
      fetchedAt: new Date().toISOString(),
      ...parsed,
    };
  } catch (error) {
    return {
      ok: false,
      configured: true,
      provider: 'deepseek',
      code: error?.code ?? 'TOKEN_BALANCE_FAILED',
      hint: '官方余额暂时取不到；本地账本仍然可用',
    };
  }
}
