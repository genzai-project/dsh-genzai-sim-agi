/**
 * @file lib/services/qq-channels.js
 * @role P59-R9：多 QQ 通道的宿主侧服务（读角色 profile + SnowLuma onebot_*.json → 运行态快照）
 * @exports createQqChannelsService, QQ_CHANNELS_FILE
 * @depends node:fs/node:path, ../../../../src/qq-channels.js, ../../../../src/snowluma-conn.js
 * @note 只写 `data/state/qq-channels.json`（运行态：打码 uin/在线/端口/最近错误），**不写 token、不写明文 uin**。
 *       角色 profile 只读；没有 profile / 没有 qq.account = 不挂通道，不报错。
 * @ai 改这里前：① 任何返回值/落盘都不许带 wsToken/httpToken/明文 uin；
 *     ② 写盘必须原子；③ 探测失败只记 lastError，不抛 500；④ 刷新要单飞 + 节流，别把页面拖慢。
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildChannelPlan, buildChannelSnapshot, maskUin } from '../../../../src/qq-channels.js';
import { readOneBotTokens, snowLumaHomeCandidates } from '../../../../src/snowluma-conn.js';

export const QQ_CHANNELS_FILE = 'qq-channels.json';

function writeJsonAtomic(target, value) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  let lastError;
  try {
    for (let i = 0; i < 5; i += 1) {
      try { fs.renameSync(tmp, target); return; } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
      }
    }
    throw lastError ?? new Error('rename 失败');
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function emptySnapshot() {
  return { version: 1, updatedAt: '', channels: [], issues: [] };
}

/**
 * @param {object} deps
 * @param {string} deps.dataHome 数据根（`<data>/state/qq-channels.json`）
 * @param {string} [deps.stateDir] 桥接运行态目录（默认 dataHome/state）
 * @param {Function} [deps.listCharacters] 宿主名册 `[{id,name,dir}]`
 * @param {Function} [deps.characterPaths] `(id) => {dir}`
 * @param {Function} [deps.readCurrentCharacter] 当前角色（老用户唯一号映射用）
 * @param {Function} [deps.readConfig] 返回完整 config（含 snowluma）
 * @param {Function} [deps.readTokens] `(homeDir) => readOneBotTokens(homeDir)`（测试注入）
 * @param {Array<string>} [deps.homeDirs] SnowLuma 候选目录（测试注入）
 * @param {Function} [deps.fetchImpl]
 * @param {Function} [deps.now]
 * @param {Function} [deps.pluginLog]
 */
export function createQqChannelsService({
  dataHome = '',
  stateDir = '',
  listCharacters = () => [],
  characterPaths = null,
  readCurrentCharacter = null,
  readConfig = () => ({}),
  readTokens = null,
  homeDirs = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  pluginLog = () => {},
  probeTimeoutMs = 2500,
  minRefreshMs = 5000,
} = {}) {
  const base = String(stateDir || (dataHome ? path.join(dataHome, 'state') : '')).trim();
  if (!base) throw new Error('createQqChannelsService: 缺少 dataHome/stateDir');
  const file = path.join(base, QQ_CHANNELS_FILE);
  let lastSnapshot = null;
  let lastPlan = null;
  let lastRefreshAt = 0;
  let refreshing = null;
  let debounceTimer = null;

  function characterDirOf(row) {
    const id = String(row?.id ?? '').trim();
    if (!id) return '';
    const direct = String(row?.dir ?? '').trim();
    if (direct) return direct;
    if (typeof characterPaths === 'function') {
      try { return String(characterPaths(id)?.dir ?? '').trim(); } catch { return ''; }
    }
    return '';
  }

  function readProfiles() {
    const profiles = {};
    let rows = [];
    try { rows = listCharacters() || []; } catch { rows = []; }
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = String(row?.id ?? '').trim();
      if (!id) continue;
      const dir = characterDirOf(row);
      if (!dir) { profiles[id] = { qq: { account: '' } }; continue; }
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
        profiles[id] = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { qq: { account: '' } };
      } catch {
        profiles[id] = { qq: { account: '' } };
      }
    }
    return profiles;
  }

  function readAllTokens(cfg) {
    const homes = Array.isArray(homeDirs) ? homeDirs : snowLumaHomeCandidates({ cfg });
    for (const home of homes) {
      let rows = [];
      try {
        rows = typeof readTokens === 'function' ? readTokens(home) : readOneBotTokens(home);
      } catch { rows = []; }
      if (Array.isArray(rows) && rows.length) return rows;
    }
    return [];
  }

  function buildPlanNow() {
    let cfg = {};
    try { cfg = readConfig() || {}; } catch {}
    const characters = (() => { try { return listCharacters() || []; } catch { return []; } })();
    const currentCharacterId = (() => {
      try { return String(readCurrentCharacter?.()?.id ?? ''); } catch { return ''; }
    })();
    const snow = cfg?.snowluma ?? {};
    return buildChannelPlan({
      characters,
      profiles: readProfiles(),
      tokens: readAllTokens(cfg),
      currentCharacterId,
      legacy: {
        uin: snow.uin ?? '',
        wsUrl: snow.wsUrl ?? '',
        wsToken: snow.wsToken ?? snow.accessToken ?? '',
        httpUrl: snow.httpUrl ?? '',
        httpToken: snow.accessToken ?? '',
      },
      now,
    });
  }

  async function probeChannel(channel) {
    if (!channel?.httpUrl || !channel?.httpToken) {
      return { online: false, error: '缺少 OneBot HTTP 地址或 token' };
    }
    if (typeof fetchImpl !== 'function') return { online: false, error: '当前环境没有 fetch' };
    try {
      const res = await fetchImpl(`${channel.httpUrl}/get_login_info`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${channel.httpToken}` },
        body: '{}',
        signal: AbortSignal.timeout(Math.max(500, Number(probeTimeoutMs) || 2500)),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.status !== 'ok' || body?.retcode !== 0) {
        return { online: false, error: `HTTP ${res.status}${body?.wording ? ` ${body.wording}` : ''}${body?.retcode ? ` retcode=${body.retcode}` : ''}` };
      }
      return { online: true, error: '' };
    } catch (error) {
      return { online: false, error: String(error?.message ?? error).slice(0, 300) };
    }
  }

  function readStoredSnapshot() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      return {
        version: Number(raw.version) || 1,
        updatedAt: String(raw.updatedAt ?? ''),
        channels: Array.isArray(raw.channels) ? raw.channels : [],
        issues: Array.isArray(raw.issues) ? raw.issues : [],
      };
    } catch {
      return null;
    }
  }

  function snapshot() {
    if (lastSnapshot) return lastSnapshot;
    lastSnapshot = readStoredSnapshot() || emptySnapshot();
    return lastSnapshot;
  }

  async function doRefresh({ probe = true } = {}) {
    const plan = buildPlanNow();
    lastPlan = plan;
    const onlineByUin = new Map();
    const errorsByUin = new Map();
    if (probe) {
      const results = await Promise.all((plan.channels || []).map(async (channel) => {
        const result = await probeChannel(channel);
        return { uin: channel.uin, ...result };
      }));
      for (const row of results) {
        onlineByUin.set(row.uin, row.online === true);
        if (row.error) errorsByUin.set(row.uin, row.error);
      }
    }
    const next = buildChannelSnapshot(plan, { now, onlineByUin, errorsByUin });
    lastSnapshot = next;
    lastRefreshAt = Number(now()) || Date.now();
    try {
      writeJsonAtomic(file, next);
    } catch (error) {
      pluginLog(`[qq-channels] 运行态快照写入失败（页面仍可用内存态）：${String(error?.message ?? error).slice(0, 160)}`);
    }
    return next;
  }

  /**
   * 刷新通道计划/在线状态并落盘。默认 5s 节流；force=true 用于「保存资料后立即刷新」。
   * 单飞：并发调用共享同一个 promise，避免同时探测/写盘。
   */
  async function refresh({ force = false, probe = true } = {}) {
    if (refreshing) return refreshing;
    const t = Number(now()) || Date.now();
    if (!force && lastSnapshot && t - lastRefreshAt < Math.max(0, Number(minRefreshMs) || 0)) {
      return { ...snapshot(), throttled: true };
    }
    refreshing = (async () => {
      try {
        return { ok: true, ...(await doRefresh({ probe })) };
      } catch (error) {
        pluginLog(`[qq-channels] 刷新失败：${String(error?.message ?? error).slice(0, 200)}`);
        return {
          ok: false,
          code: 'QQ_CHANNELS_REFRESH',
          error: 'QQ 通道状态没刷新出来',
          hint: '检查角色资料与 SnowLuma 的 onebot_*.json；页面可以先看上一次快照',
          ...snapshot(),
        };
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  /** 资料保存后调用：300ms 合并，避免连续保存触发多次探测。 */
  function onProfilesChanged() {
    if (debounceTimer) { try { clearTimeout(debounceTimer); } catch {} }
    return new Promise((resolve) => {
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        Promise.resolve(refresh({ force: true, probe: true })).then(resolve, resolve);
      }, 300);
    });
  }

  /** 测试/诊断：不探测、不写盘的纯计划摘要（含 token 的对象只留在内存，不返回给路由）。 */
  function debugPlan() {
    return lastPlan || buildPlanNow();
  }

  return {
    file,
    refresh,
    snapshot,
    onProfilesChanged,
    debugPlan,
    maskUin,
    emptySnapshot,
  };
}
