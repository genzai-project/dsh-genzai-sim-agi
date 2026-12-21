/**
 * @file mobile/pet-native-bridge.js
 * @role P72-S7→S8 原生悬浮桥的**窄契约/归一化**（纯逻辑，无 DOM/无网络）：
 *       角色页「桌宠」子页签通过 `window.GenzaiPetBridge` 读取/切换安卓系统级悬浮状态；
 *       浏览器/旧壳没有这个对象 → 一律 `present:false / supported:false`，界面显示占位与说明，不假装已开启。
 *       契约文档：`_work/P72/s7/NATIVE-BRIDGE-CONTRACT.md`（S8 实现同一对象）。
 * @exports PET_NATIVE_BRIDGE_GLOBAL, getNativeBridge, invokeNativeBridge, normalizeNativeStatus, nativeStatusText
 */

export const PET_NATIVE_BRIDGE_GLOBAL = 'GenzaiPetBridge';

/** 找到注入的桥（Android `addJavascriptInterface` 对象或测试替身）；没有就 null。 */
export function getNativeBridge(scope = globalThis) {
  try {
    const bridge = scope && scope[PET_NATIVE_BRIDGE_GLOBAL];
    return bridge && (typeof bridge === 'object' || typeof bridge === 'function') ? bridge : null;
  } catch { return null; }
}

function parseReply(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch { return null; }
  }
  return null;
}

/** 调桥方法（允许同步 JSON 字符串 / 对象或 Promise）；失败返回 `{ok:false, code}`，不抛。 */
export async function invokeNativeBridge(bridge, method, ...args) {
  if (!bridge || typeof bridge[method] !== 'function') return { ok: false, code: 'PET_NATIVE_UNSUPPORTED' };
  try {
    let reply = bridge[method](...args);
    if (reply && typeof reply.then === 'function') reply = await reply;
    const parsed = parseReply(reply);
    if (!parsed) return { ok: false, code: 'PET_NATIVE_BAD_REPLY' };
    return parsed;
  } catch {
    return { ok: false, code: 'PET_NATIVE_ERROR' };
  }
}

function permissionOf(value) {
  return ['granted', 'denied', 'unknown'].includes(String(value)) ? String(value) : 'unknown';
}

/** 归一化 `bridge.getStatus()` 的返回（缺字段按最保守的 false/unknown）。 */
export function normalizeNativeStatus(raw, { present = true } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  if (!present) {
    return {
      present: false, supported: false, overlayEnabled: false, serviceRunning: false,
      overlayPermission: 'unknown', notificationPermission: 'unknown', notificationsEnabled: false,
      code: 'PET_NATIVE_UNSUPPORTED', canToggle: false, cache: null,
    };
  }
  return {
    present: true,
    supported: src.supported === true,
    overlayEnabled: src.overlayEnabled === true,
    serviceRunning: src.serviceRunning === true,
    overlayPermission: permissionOf(src.overlayPermission),
    notificationPermission: permissionOf(src.notificationPermission),
    notificationsEnabled: src.notificationsEnabled === true,
    code: String(src.code || '').slice(0, 40),
    canToggle: src.supported === true,
    cache: src.cache && typeof src.cache === 'object'
      ? { entries: Math.max(0, Math.round(Number(src.cache.entries) || 0)), bytes: Math.max(0, Math.round(Number(src.cache.bytes) || 0)) }
      : null,
  };
}

/** 中文状态文案（不露包名/类名/路径/版本 token）。 */
export function nativeStatusText(status) {
  const s = status || normalizeNativeStatus(null, { present: false });
  if (!s.present) {
    return { overlay: '未接通', permission: '系统悬浮能力要新版安卓壳（后续接入）', detail: '现在只能用这个页面里的桌宠；开关不会假装打开。' };
  }
  if (!s.supported) {
    return { overlay: '这台设备不支持', permission: '系统悬浮不可用', detail: '继续用这个页面里的桌宠。' };
  }
  const perm = s.overlayPermission === 'granted' ? '已允许' : s.overlayPermission === 'denied' ? '未允许' : '还没确认';
  const notify = s.notificationPermission === 'granted' ? '已允许' : s.notificationPermission === 'denied' ? '未允许' : '还没确认';
  let overlay = '已关闭';
  let detail = '';
  if (s.overlayEnabled && s.serviceRunning) { overlay = '运行中'; detail = 'ta 可以显示在其他应用上层；在通知里可以收起或关闭。'; }
  else if (s.overlayEnabled && !s.serviceRunning) { overlay = '已开但服务没在跑'; detail = '可以再点一次开关重试，或到系统设置里允许显示在其他应用上层。'; }
  else if (s.overlayEnabled) { overlay = '已开'; }
  else if (s.overlayPermission === 'denied') { detail = '先点开关，到系统设置里允许「显示在其他应用上层」。'; }
  else { detail = '打开后会在系统授权页请你允许；不申请无障碍、不读屏、不读取其他应用内容。'; }
  return {
    overlay,
    permission: `显示在其他应用上层：${perm} · 通知：${notify}`,
    detail,
  };
}

export default {
  PET_NATIVE_BRIDGE_GLOBAL, getNativeBridge, invokeNativeBridge, normalizeNativeStatus, nativeStatusText,
};
