/**
 * @file lib/token-keys.js
 * @role 分系统 DeepSeek key（P12-R4）：存/查/测/清、路由开关、写入 DSH 路由
 * @exports createTokenKeysService, normalizeKeyInput, modelIdOf, routeModelFor,
 *          TOKEN_KEY_META_FILE, TOKEN_KEY_ACCOUNT_NOTE
 * @depends store.js（配置读写）、src/token-official.js（凭据/余额）、
 *          src/dsh-provider-routes.js（路由块）、compat.js（找 profile）
 * @note 红线：密钥只进 DSH 凭据 seam；**不进**日志、不进 HTTP 响应、不进 metadata 文件。
 *       所有对外返回只有「已配置/来源/可写/上次测试的摘要」。
 *       P76-FIX-S1：DeepSeek 统一走 deepseek-official，分系统不再切独立密钥路由（setMode/applyRoutes 已退役，只保留旧凭据只读查询/测试/清理）；
 *       各子系统仍可独立选 Flash/Pro 与 effort，花费按 GENZAI 子系统额度账本分开记。
 */
import fs from 'node:fs';
import path from 'node:path';
import { dataHomeForDshHome } from '../../../src/data-home.js';
import { load as loadYaml } from 'js-yaml';
import { readQqConfig as readQqConfigFile, saveQqConfig as saveQqConfigFile } from './store.js';
import { listProfiles } from './compat.js';
import {
  resolveSystemKey,
  systemKeyRef,
  fetchDeepSeekBalance,
} from '../../../src/token-official.js';
import {
  SUBSYSTEM_ROUTE_IDS,
  SUBSYSTEM_KEY_REFS,
  SUBSYSTEM_LABELS,
  hasRouteBlock,
  providerIdFor,
  routeModelIds,
  ROUTE_ENTRY_ID,
} from '../../../src/dsh-provider-routes.js';

export const TOKEN_KEY_META_FILE = 'token-keys.json';
export const TOKEN_KEY_ACCOUNT_NOTE = '同一个 DeepSeek 账号下的多把 key 共用同一个余额；要真正各花各的钱包，得用不同账号的 key。';

/**
 * 旧分系统路由块里「当年真的会写进去」的 provider id。
 * 只认 `SUBSYSTEM_KEY_REFS` 里有对应 `GENZAI_*_KEY` 的子系统：写块的那套路由（P76-FIX-S1 已退役）
 * 只给这些子系统建过 `genzai-<id>`；P80 起新增的游戏（以及以后任何没有旧密钥引用的新子系统）
 * 从来没被写进过旧块，拿它当必需项会让真正残留的旧块永远识别不出来。
 */
const LEGACY_ROUTE_PROVIDER_IDS = Object.freeze(
  Object.keys(SUBSYSTEM_KEY_REFS).filter((id) => SUBSYSTEM_ROUTE_IDS.includes(id)),
);

const MAX_KEY_CHARS = 300;
const MIN_KEY_CHARS = 8;
const SAFE_KEY = /^[A-Za-z0-9._:-]+$/;

/** 密钥里不该出现空白；只接受常见的 key 字符集（防止把整段命令/说明贴进来）。 */
export function normalizeKeyInput(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { ok: false, code: 'TOKEN_KEY_EMPTY', error: '请先粘贴 key' };
  if (/\s/.test(raw)) return { ok: false, code: 'TOKEN_KEY_FORMAT', error: 'key 里不能有空格或换行' };
  if (raw.length < MIN_KEY_CHARS) return { ok: false, code: 'TOKEN_KEY_FORMAT', error: 'key 太短，看起来不完整' };
  if (raw.length > MAX_KEY_CHARS) return { ok: false, code: 'TOKEN_KEY_FORMAT', error: `key 太长（最多 ${MAX_KEY_CHARS} 字符）` };
  if (!SAFE_KEY.test(raw)) return { ok: false, code: 'TOKEN_KEY_FORMAT', error: 'key 里有不认识的字符（只允许字母、数字和 . _ : -）' };
  return { ok: true, key: raw };
}

/** 把 `provider/model` 或纯 model 拆成 model id；空 = deepseek-flash。 */
export function modelIdOf(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return 'deepseek-flash';
  const slash = raw.indexOf('/');
  return slash > 0 ? raw.slice(slash + 1).trim() : raw;
}

/** 子系统统一使用的 `provider/model`：固定 deepseek-official；模型不在 Flash/Pro 目录里就退回 flash。 */
export function routeModelFor(system, modelValue) {
  const provider = providerIdFor(system);
  if (!provider) return '';
  const model = modelIdOf(modelValue);
  return `${provider}/${routeModelIds().includes(model) ? model : 'deepseek-flash'}`;
}

const ROUTE_RETIRED_HINT = 'DeepSeek 已统一走 deepseek-official：不再按子系统切独立密钥路由，也不再写入 genzai-* 分系统路由。各子系统仍可在文字页独立选择 Flash/Pro 与思考强度，花费按 GENZAI 子系统账本分开记；旧 GENZAI_*_KEY 只保留只读查询/测试/清理。';

/** 错误文案兜底：万一上游把 key 带进 message，这里再抹掉一次。 */
function sanitizeError(text, extra = '') {
  let out = String(text ?? '');
  const secrets = [extra].filter(Boolean);
  for (const secret of secrets) if (secret) out = out.split(secret).join('***');
  out = out.replace(/sk-[A-Za-z0-9._:-]{6,}/g, 'sk-***');
  return out.slice(0, 300);
}

function readJsonSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return raw.trim() ? JSON.parse(raw) : null;
  } catch { return null; }
}

function emptyMeta() {
  return { version: 1, updatedAt: 0, routeAppliedAt: 0, routeFile: '', systems: {} };
}

export function createTokenKeysService({
  dshHome,
  getCredentials = () => null,
  runApplyRoutes = null,
  // 配置读写可注入：测试用内存替身，绝不碰真实 config.json。
  readConfig = () => readQqConfigFile().config ?? {},
  writeConfig = (patch) => saveQqConfigFile(patch),
  // 余额查询可注入：测试不联网。
  fetchBalance = (key) => fetchDeepSeekBalance({ key }),
  log = () => {},
  now = () => Date.now(),
} = {}) {
  const dir = dataHomeForDshHome(dshHome).home;
  const metaFile = path.join(dir, TOKEN_KEY_META_FILE);
  const bootAt = now();
  let meta = loadMeta();

  function credentials() {
    try { return getCredentials() ?? null; } catch { return null; }
  }

  function loadMeta() {
    const parsed = readJsonSafe(metaFile);
    const out = emptyMeta();
    if (!parsed || typeof parsed !== 'object') return out;
    out.updatedAt = Number(parsed.updatedAt) || 0;
    out.routeAppliedAt = Number(parsed.routeAppliedAt) || 0;
    out.routeFile = typeof parsed.routeFile === 'string' ? parsed.routeFile : '';
    const systems = parsed.systems && typeof parsed.systems === 'object' ? parsed.systems : {};
    for (const id of SUBSYSTEM_ROUTE_IDS) {
      const item = systems[id];
      if (!item || typeof item !== 'object') continue;
      out.systems[id] = {
        mode: item.mode === 'route' ? 'route' : 'default',
        previousModel: typeof item.previousModel === 'string' ? item.previousModel : '',
        lastTest: item.lastTest && typeof item.lastTest === 'object'
          ? {
            at: Number(item.lastTest.at) || 0,
            ok: item.lastTest.ok === true,
            available: item.lastTest.available === true,
            total: typeof item.lastTest.total === 'string' ? item.lastTest.total : '',
            code: typeof item.lastTest.code === 'string' ? item.lastTest.code : '',
          }
          : null,
      };
    }
    return out;
  }

  function saveMeta() {
    fs.mkdirSync(dir, { recursive: true });
    meta.updatedAt = now();
    const tmp = `${metaFile}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, metaFile);
  }

  function systemMeta(system) {
    meta.systems[system] = meta.systems[system] ?? { mode: 'default', previousModel: '', lastTest: null };
    return meta.systems[system];
  }

  function currentModel(system) {
    try {
      const cfg = readConfig() ?? {};
      return String(cfg?.subsystems?.[system]?.model ?? '');
    } catch { return ''; }
  }

  function assertSystem(system) {
    const id = String(system ?? '').trim().toLowerCase();
    if (!SUBSYSTEM_ROUTE_IDS.includes(id)) {
      const error = new Error(`未知的子系统（只支持 ${SUBSYSTEM_ROUTE_IDS.join(' / ')}）`);
      error.code = 'TOKEN_KEY_SYSTEM';
      throw error;
    }
    return id;
  }

  /** 只回「有没有 / 从哪来 / 能不能写」，不回值。 */
  async function describeSystem(system) {
    const id = assertSystem(system);
    const ref = systemKeyRef(id);
    const creds = credentials();
    let configured = false;
    let writable = false;
    let source = '';
    let code = '';
    if (creds?.describe) {
      try {
        const info = await creds.describe(ref);
        configured = info?.configured === true;
        writable = info?.writable !== false;
        source = typeof info?.source === 'string' ? info.source : '';
      } catch {
        code = 'TOKEN_KEY_DESCRIBE_FAILED';
      }
    }
    if (!configured) {
      // 兼容旧的手写 model-keys.json（只读、不可从界面写）。
      const fallback = await resolveSystemKey({ dshHome, credentials: creds, system: id });
      if (fallback.configured) {
        configured = true;
        source = fallback.source ?? '';
      } else if (!code && !creds?.describe) {
        code = fallback.code ?? '';
      }
    }
    return { configured, writable, source, code };
  }

  function routeBlockPresent() {
    try {
      return listProfiles(dshHome).some((profile) => {
        let text = '';
        try { text = fs.readFileSync(profile.patchFile, 'utf8'); } catch { return false; }
        if (!hasRouteBlock(text)) return false;
        // 只看标记不够：必须确认补丁里真的覆盖了 `llm-pi-ai` 的 providers，并且当年会写的 genzai-* 都在。
        // 锚点是 LEGACY_ROUTE_PROVIDER_IDS（有旧 GENZAI_*_KEY 引用的六个子系统），不是 SUBSYSTEM_ROUTE_IDS：
        // 后者随子系统目录增长（P80 加 game），而旧写块器早已退役、从没写过 genzai-game。
        try {
          const parsed = loadYaml(text);
          if (!Array.isArray(parsed)) return false;
          return parsed.some((entry) => entry?.id === ROUTE_ENTRY_ID
            && entry?.config?.providers
            && LEGACY_ROUTE_PROVIDER_IDS.every((id) => entry.config.providers[`genzai-${id}`]?.apiKeyEnv));
        } catch { return false; }
      });
    } catch { return false; }
  }

  function routesStatus() {
    const applied = routeBlockPresent();
    const appliedAt = Number(meta.routeAppliedAt) || 0;
    return {
      applied,
      needsRestart: applied && appliedAt > bootAt,
      file: meta.routeFile || '',
      appliedAt,
    };
  }

  async function status() {
    const creds = credentials();
    const supported = Boolean(creds?.set && creds?.unset);
    const systems = {};
    for (const id of SUBSYSTEM_ROUTE_IDS) {
      const desc = await describeSystem(id);
      const state = meta.systems[id] ?? { mode: 'default', previousModel: '', lastTest: null };
      const model = currentModel(id);
      const legacyRoute = String(model).startsWith(`genzai-${id}/`);
      systems[id] = {
        system: id,
        label: SUBSYSTEM_LABELS[id] ?? id,
        ref: systemKeyRef(id),
        supported,
        configured: desc.configured,
        writable: desc.writable,
        source: desc.source,
        // 只读识别历史配置里还残留的旧路由写法；新调用一律按 deepseek-official 归一。
        mode: legacyRoute ? 'legacy-route' : 'default',
        legacyRoute,
        model,
        routeModel: routeModelFor(id, model),
        lastTest: state.lastTest ?? null,
      };
    }
    return {
      ok: true,
      supported,
      accountNote: TOKEN_KEY_ACCOUNT_NOTE,
      systems,
      routes: routesStatus(),
      generatedAt: now(),
    };
  }

  async function setKey(system, value) {
    const id = assertSystem(system);
    const creds = credentials();
    if (!creds?.set) {
      const error = new Error('这个 DSH 版本不支持从界面写密钥（缺少 credentials 服务）');
      error.code = 'TOKEN_KEYS_UNSUPPORTED';
      throw error;
    }
    const checked = normalizeKeyInput(value);
    if (!checked.ok) {
      const error = new Error(checked.error);
      error.code = checked.code;
      throw error;
    }
    try {
      await creds.set(systemKeyRef(id), checked.key);
    } catch (err) {
      const error = new Error(sanitizeError(err?.message ?? '写入密钥失败', checked.key));
      error.code = 'TOKEN_KEY_WRITE_FAILED';
      throw error;
    }
    const state = systemMeta(id);
    state.lastTest = null;
    saveMeta();
    log(`[token-keys] 已保存 ${systemKeyRef(id)}（值不记录）`);
    return { ok: true, system: id, configured: true, source: 'credentials' };
  }

  async function clearKey(system) {
    const id = assertSystem(system);
    const state = systemMeta(id);
    const creds = credentials();
    if (creds?.unset) {
      try { await creds.unset(systemKeyRef(id)); }
      catch (err) {
        const error = new Error(sanitizeError(err?.message ?? '清除密钥失败'));
        error.code = 'TOKEN_KEY_CLEAR_FAILED';
        throw error;
      }
    } else {
      // 没有凭据服务时，界面不能删 model-keys.json 里的旧 key：明说，不假装清掉了。
      const fallback = await resolveSystemKey({ dshHome, credentials: null, system: id });
      if (fallback.configured) {
        const error = new Error(`这个 key 来自 model-keys.json，界面删不掉：请手动删除 bySystem.${id} 后再清除`);
        error.code = 'TOKEN_KEY_FILE_FALLBACK';
        throw error;
      }
    }
    state.lastTest = null;
    saveMeta();
    log(`[token-keys] 已清除 ${systemKeyRef(id)}`);
    return { ok: true, system: id, configured: false };
  }

  async function testKey(system) {
    const id = assertSystem(system);
    const resolved = await resolveSystemKey({ dshHome, credentials: credentials(), system: id });
    if (!resolved.configured) {
      const state = systemMeta(id);
      state.lastTest = { at: now(), ok: false, available: false, total: '', code: resolved.code ?? 'TOKEN_KEY_MISSING' };
      saveMeta();
      return { ok: false, configured: false, code: resolved.code ?? 'TOKEN_KEY_MISSING', hint: resolved.hint ?? '还没填 key' };
    }
    try {
      const payload = await fetchBalance(resolved.key);
      const first = Array.isArray(payload?.balances) ? payload.balances[0] : null;
      const state = systemMeta(id);
      state.lastTest = {
        at: now(),
        ok: true,
        available: payload?.available === true,
        total: first ? String(first.total ?? '') : '',
        code: '',
      };
      saveMeta();
      return {
        ok: true,
        configured: true,
        available: payload?.available === true,
        total: first?.total ?? '',
        granted: first?.granted ?? '',
        toppedUp: first?.toppedUp ?? '',
        currency: first?.currency ?? 'CNY',
        at: state.lastTest.at,
      };
    } catch (err) {
      const code = err?.code ?? 'TOKEN_BALANCE_FAILED';
      const state = systemMeta(id);
      state.lastTest = { at: now(), ok: false, available: false, total: '', code };
      saveMeta();
      return {
        ok: false,
        configured: true,
        code,
        hint: '官方余额暂时取不到；本地账本仍然可用',
      };
    }
  }

  async function setMode(system, on) {
    const id = assertSystem(system);
    // P76-FIX-S1：分系统密钥路由已退役。只读/清理旧凭据仍可用；调用目标不再改写（统一 deepseek-official）。
    const error = new Error(`不再支持按子系统切换独立密钥路由（${id} ${on === true ? '开启' : '关闭'}已退役）`);
    error.code = 'TOKEN_ROUTE_RETIRED';
    error.hint = ROUTE_RETIRED_HINT;
    error.model = routeModelFor(id, currentModel(id));
    throw error;
  }

  async function applyRoutes() {
    // P76-FIX-S1：不再向 DSH profile 写入 genzai-* 分系统路由；旧路由由主人自行清理。
    const error = new Error('项目不再写入 genzai-* 分系统路由');
    error.code = 'TOKEN_ROUTES_RETIRED';
    error.hint = ROUTE_RETIRED_HINT;
    throw error;
  }

  return {
    status,
    setKey,
    clearKey,
    testKey,
    setMode,
    applyRoutes,
    metaFile,
    routesStatus,
    // 给测试用（不改状态）
    _peek: () => ({ meta: JSON.parse(JSON.stringify(meta)), bootAt }),
  };
}
