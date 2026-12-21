/**
 * @file mobile/pet-sync.js
 * @role P71-S10 给 S11「她的房间」用的**手机端桌宠同步 helper**（纯逻辑 + 薄封装；不含 UI/动画/DOM）。
 *       - `createPetSyncClient({request, download})`：pet.status（带 since=rev，增量）/ pet.assets /
 *         pet.action / pet.expression / pet.task，以及按素材 id 走既有加密下载（`{action:'download', petAsset}`）；
 *       - `resolvePetAssets(snapshot, manifest)`：按当前形态/在做什么/表情，从素材包选要播的条目 + fx；
 *       - `listPetCommands(snapshot, manifest)`：把 `commands.actions/expressions` 映射到当前形态可用素材；
 *       - `verifyPetAsset(entry, bytes)`：下载后用 SHA-256 校验（crypto.subtle）；
 *       - `shouldPollPet({visible, connected, now, lastAt})`：只有房间可见 + 在线才约 5 秒轮询一次。
 *       网络请求/下载由 app.js 的 `request`/`downloadEncrypted` 注入（不新增网络层/端点/CSP）；
 *       不直接碰 DOM、不写 HTML 字符串/内联样式/本地存储，不写任何数值/记忆。
 * @exports PET_POLL_MS, PET_ASSET_MIMES, PET_ASSET_MAX_BYTES, PET_QUICK_ACTIONS,
 *          petClientId, shouldPollPet, petFormOf, resolvePetAssets, listPetCommands,
 *          sha256Hex, verifyPetAsset, createPetSyncClient
 * @note 官方口径见 docs/MOBILE-PROTOCOL.md §8.1（pet.* 动作）与 docs/MOBILE-PET-OFFLINE.md。
 *       这里**不实现房间 UI/动画**（S11 做）；S10 只保证协议/素材/helper 可用且旧客户端不受影响。
 */

/** 建议轮询间隔（毫秒）；房间不可见/离线时不轮询。 */
export const PET_POLL_MS = 5000;
/** 素材下载允许的 mime（与网关 `/m/api/download` 的 petAsset 分支一致）。 */
export const PET_ASSET_MIMES = Object.freeze(['video/webm', 'image/png', 'application/json']);
/** 单个素材硬上限（与 src/mobile/pet-assets.js 的 PET_ASSET_MAX_FILE_BYTES 一致）。 */
export const PET_ASSET_MAX_BYTES = 2 * 1024 * 1024;
/** S11 房间快速动作条建议动作（不强制；全部经 pet.action 走宿主校验）。 */
export const PET_QUICK_ACTIONS = Object.freeze(['wave', 'pat', 'sleep', 'fly', 'eat-rice', 'basin-lift', 'walk', 'run', 'idle']);
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORMS = Object.freeze(['pro', 'flash', 'whale']);

/** 生成 16B base64url 请求编号（clientId）；与 send 同格式，用于 pet.action/expression/task 幂等。 */
export function petClientId(bytes = 16) {
  const size = Math.max(8, Math.min(32, Math.round(Number(bytes) || 16)));
  const buf = new Uint8Array(size);
  if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') {
    throw new Error('crypto.getRandomValues 不可用');
  }
  globalThis.crypto.getRandomValues(buf);
  let binary = '';
  for (const value of buf) binary += String.fromCharCode(value);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** 当前快照里的形态（未知/空回落 pro，供房间默认展示；不改变桌面真实形态）。 */
export function petFormOf(snapshot) {
  const form = String(snapshot?.form || '').trim();
  return FORMS.includes(form) ? form : 'pro';
}

/** 是否该轮询：房间可见 + 已连上 + 距上次 ≥ minMs。 */
export function shouldPollPet({ visible = true, connected = true, now = Date.now(), lastAt = 0, minMs = PET_POLL_MS } = {}) {
  if (visible !== true || connected !== true) return false;
  const gap = Math.max(1000, Number(minMs) || PET_POLL_MS);
  return Number(now) - Number(lastAt || 0) >= gap;
}

function findEntry(manifest, id) {
  if (!id || !manifest || !Array.isArray(manifest.entries)) return null;
  return manifest.entries.find((entry) => entry && entry.id === id) || null;
}

/**
 * 按「当前形态 + 正在做/表情」从素材包选要播的条目（S11 用它驱动房间里的她）。
 * 顺序：显式表情 > 当前动作 > 形态默认（idle）。找不到素材 → 回落默认；默认也没有 → entry:null（S11 显示静态/离线态）。
 * @param {object} snapshot `pet.status` 响应
 * @param {object} manifest `pet.assets` 响应
 */
export function resolvePetAssets(snapshot, manifest) {
  const reported = String(snapshot?.form || '').trim();
  const reportedKnown = FORMS.includes(reported) && Boolean(manifest?.forms?.[reported]);
  const form = reportedKnown ? reported : 'pro';
  const formDoc = manifest?.forms?.[form] || null;
  const formMissing = !reportedKnown;
  // 快照里的动作/表情在 `activity`（不能叫 action：会和响应的 action:'pet.status' 撞名）。
  const expression = String(snapshot?.activity?.expression || '').trim().toLowerCase();
  const motion = String(snapshot?.activity?.motion || '').trim();
  const expressionAsset = String(formDoc?.expressions?.[expression] || '');
  const actionAsset = String(formDoc?.actions?.[motion] || '');
  const defaultAsset = String(formDoc?.default || '');
  const assetId = expressionAsset || actionAsset || defaultAsset;
  const entry = findEntry(manifest, assetId);
  const kind = expressionAsset ? 'expression' : actionAsset ? 'action' : 'default';
  return {
    online: snapshot?.online === true,
    responsive: snapshot?.responsive === true,
    form,
    formReported: reported,
    formMissing,
    expression,
    motion,
    expressionAsset,
    actionAsset,
    defaultAsset,
    assetId,
    kind,
    entry,
    fx: expression ? String(formDoc?.expressionFx?.[expression] || '') : '',
    loop: entry?.loop === true,
    oneShot: entry?.oneShot === true,
    state: snapshot?.state || null,
    inner: snapshot?.inner || null,
    computer: snapshot?.computer || null,
    assetsAvailable: snapshot?.assets?.available === true,
  };
}

/**
 * 把宿主下发的可用动作/表情白名单映射到当前形态的素材条目（缺素材的标 available:false，不假装支持）。
 * @returns {{actions:Array<{id:string,label:string,assetId:string,available:boolean}>,
 *   expressions:Array<{id:string,label:string,assetId:string,fx:string,available:boolean}>}}
 */
export function listPetCommands(snapshot, manifest) {
  const form = petFormOf(snapshot);
  const formDoc = manifest?.forms?.[form] || manifest?.forms?.pro || null;
  const actions = (Array.isArray(snapshot?.commands?.actions) ? snapshot.commands.actions : []).map((raw) => {
    const id = String(raw || '');
    const assetId = String(formDoc?.actions?.[id] || '');
    const entry = findEntry(manifest, assetId);
    return { id, label: entry?.label ? String(entry.label) : id, assetId, available: Boolean(entry) };
  });
  const expressions = (Array.isArray(snapshot?.commands?.expressions) ? snapshot.commands.expressions : []).map((raw) => {
    const id = String(raw || '');
    const assetId = String(formDoc?.expressions?.[id] || '');
    const entry = findEntry(manifest, assetId);
    return {
      id,
      label: entry?.label ? String(entry.label) : id,
      assetId,
      fx: String(formDoc?.expressionFx?.[id] || ''),
      available: Boolean(entry),
    };
  });
  return { actions, expressions };
}

function hexOf(view) {
  let out = '';
  for (const value of view) out += value.toString(16).padStart(2, '0');
  return out;
}

/**
 * SHA-256 → 小写 hex。优先 crypto.subtle；不可用时（手机用局域网明文地址打开不是安全上下文，
 * crypto.subtle 可能没有）用 import map 里已有的 @noble/hashes 纯 JS 兜底（同一算法，不新增依赖/网络）。
 * P71-S11 小修：S10 只走 crypto.subtle，真机 http 页面会校验不了素材。
 */
export async function sha256Hex(bytes, subtle = globalThis.crypto?.subtle) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const digest = await subtle.digest('SHA-256', view);
      return hexOf(new Uint8Array(digest));
    } catch { /* 非安全上下文/被禁用 → 走纯 JS 兜底 */ }
  }
  let mod = null;
  try { mod = await import('@noble/hashes/sha2.js'); } catch { mod = null; }
  if (!mod || typeof mod.sha256 !== 'function') throw new Error('SHA-256 校验能力不可用');
  return hexOf(mod.sha256(view));
}

/** 下载后用 manifest 条目的 bytes+sha256 校验（不通过就不要播放/缓存）。 */
export async function verifyPetAsset(entry, bytes, subtle = globalThis.crypto?.subtle) {
  if (!entry || !bytes) return false;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (Number(entry.bytes) !== view.length) return false;
  const actual = await sha256Hex(view, subtle);
  return actual === String(entry.sha256 || '');
}

/**
 * 手机端桌宠同步薄封装。`request(payload)` 由 app.js 的加密信封 `request` 提供；
 * `download(payload,{mimes,maxBytes})` 由 app.js `downloadEncrypted` 包装提供（返回 `{url,bytes,mime}`）。
 * 所有方法只发协议里已有的 `action`，不新开端点/通道。
 */
export function createPetSyncClient({ request, download, now = () => Date.now() } = {}) {
  if (typeof request !== 'function') throw new TypeError('createPetSyncClient 需要 request(payload)');
  let manifest = null;
  let rev = '';
  let lastStatus = null;
  let lastStatusAt = 0;

  async function status({ force = false } = {}) {
    const payload = await request({ action: 'pet.status', ...(!force && rev ? { since: rev } : {}) });
    if (!payload || payload.action !== 'pet.status') throw new Error('桌宠状态回包不对');
    if (payload.rev) rev = String(payload.rev);
    if (payload.unchanged === true) return { ...payload, snapshot: lastStatus };
    lastStatus = payload;
    lastStatusAt = Number(now()) || 0;
    return { ...payload, snapshot: payload };
  }

  async function assets({ refresh = false } = {}) {
    if (manifest && !refresh) return manifest;
    const payload = await request({ action: 'pet.assets' });
    if (!payload || payload.action !== 'pet.assets') throw new Error('素材包回包不对');
    manifest = payload;
    return manifest;
  }

  function validClientId(clientId) {
    const id = String(clientId || '');
    if (!id) return petClientId();
    if (!CLIENT_ID_RE.test(id)) throw new Error('请求编号不对');
    return id;
  }

  async function action(motion, { clientId = '', seconds = 0 } = {}) {
    const text = String(motion || '').trim().toLowerCase();
    // P72-S7：动作图高层写法（pose:<id> / route:<id> / 旧 chain:<别名>）走同一条 pet.action；格式先在本地拦一层。
    if (text.includes(':') && !/^(?:pose|route|chain):[a-z][a-z0-9-]{0,31}$/.test(text)) {
      throw new Error('动作写法不对');
    }
    const payload = await request({
      action: 'pet.action', motion: text,
      clientId: validClientId(clientId), ...(Number(seconds) > 0 ? { seconds: Number(seconds) } : {}),
    });
    if (!payload || payload.action !== 'pet.result' || payload.kind !== 'action') throw new Error('动作回包不对');
    return payload;
  }

  async function expression(name, { clientId = '', seconds = 0 } = {}) {
    const payload = await request({
      action: 'pet.expression', expression: String(name || ''),
      clientId: validClientId(clientId), ...(Number(seconds) > 0 ? { seconds: Number(seconds) } : {}),
    });
    if (!payload || payload.action !== 'pet.result' || payload.kind !== 'expression') throw new Error('表情回包不对');
    return payload;
  }

  async function task(text, { clientId = '' } = {}) {
    const payload = await request({ action: 'pet.task', text: String(text || ''), clientId: validClientId(clientId) });
    if (!payload || payload.action !== 'pet.task') throw new Error('电脑任务回包不对');
    return payload;
  }

  /** 按素材 id 下载并校验（走现有加密下载通道；S11 自己决定缓存到 IndexedDB/Cache）。 */
  async function fetchAsset(assetId) {
    if (!manifest) await assets();
    const entry = findEntry(manifest, String(assetId || ''));
    if (!entry) throw new Error('素材不存在');
    if (typeof download !== 'function') throw new Error('缺少下载能力');
    const got = await download(
      { action: 'download', petAsset: entry.id },
      { mimes: [entry.mime], maxBytes: Math.min(PET_ASSET_MAX_BYTES, Math.max(1024, Number(entry.bytes) > 0 ? Number(entry.bytes) + 1024 : 0)) },
    );
    const verified = await verifyPetAsset(entry, got?.bytes);
    if (!verified) {
      try { if (got?.url) URL.revokeObjectURL(got.url); } catch {}
      throw new Error('素材校验没通过');
    }
    return { entry, url: got.url, bytes: got.bytes, mime: got.mime };
  }

  /**
   * P72-S7：按**条目本身**下载并校验（用于动作图条目/旧帧包条目；不依赖 helper 只认识旧 manifest）。
   * 走同一 `download({action:'download', petAsset: entry.id})`；校验通过才返回字节；不吃回 url（由播放器自建/回收）。
   */
  async function fetchAssetEntry(entry) {
    const id = String(entry?.id || '');
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(id)) throw new Error('素材不存在');
    if (typeof download !== 'function') throw new Error('缺少下载能力');
    const got = await download(
      { action: 'download', petAsset: id },
      { mimes: [String(entry.mime || '')], maxBytes: Math.min(PET_ASSET_MAX_BYTES, Math.max(1024, Number(entry.bytes) > 0 ? Number(entry.bytes) + 1024 : 0)) },
    );
    const verified = await verifyPetAsset(entry, got?.bytes);
    if (!verified) {
      try { if (got?.url) URL.revokeObjectURL(got.url); } catch {}
      throw new Error('素材校验没通过');
    }
    try { if (got?.url) URL.revokeObjectURL(got.url); } catch {}
    return { entry, bytes: got.bytes, mime: String(got.mime || entry.mime || '') };
  }

  /** 动作图高层请求便捷写法（仍是同一条 pet.action；是否到站看 pet.status.motion 回显）。 */
  async function pose(id, opts = {}) {
    const text = String(id || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(text)) throw new Error('姿势不对');
    return action(`pose:${text}`, opts);
  }

  async function route(id, opts = {}) {
    const text = String(id || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(text)) throw new Error('路线不对');
    return action(`route:${text}`, opts);
  }

  return {
    status,
    assets,
    action,
    expression,
    task,
    fetchAsset,
    fetchAssetEntry,
    pose,
    route,
    manifest: () => manifest,
    lastStatus: () => lastStatus,
    lastStatusAt: () => lastStatusAt,
    rev: () => rev,
    reset() { manifest = null; rev = ''; lastStatus = null; lastStatusAt = 0; },
  };
}

export default {
  PET_POLL_MS,
  PET_ASSET_MIMES,
  PET_ASSET_MAX_BYTES,
  PET_QUICK_ACTIONS,
  petClientId,
  shouldPollPet,
  petFormOf,
  resolvePetAssets,
  listPetCommands,
  sha256Hex,
  verifyPetAsset,
  createPetSyncClient,
};
