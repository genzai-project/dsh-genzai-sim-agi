/**
 * @file lib/mobile-memory-access.js
 * @role P74-R4 手机端（配对主人设备，加密信封）跨会话记忆申请审批动作：memoryAccess.list / memoryAccess.approve / memoryAccess.reject。
 * @exports createMobileMemoryAccess
 * @depends ../../../src/memory-access-service.js
 * @note 只有已配对设备经手机网关加密信封才会到达这里（网关/会话鉴权在 mobile-service；这里不接触网络/令牌）。
 *       列表与响应不含授权正文；批准必须带 items/text（由服务按 requester 策略+真空读快照）；审计只记动作/结果码。
 */
import {
  ownerMemoryAccessList, ownerMemoryAccessApprove, ownerMemoryAccessReject, publicGrantMeta,
} from '../../../src/memory-access-service.js';

function actionError(result) {
  return {
    ok: false,
    code: String(result?.code || 'MOBILE_MEMORY_ACCESS'),
    error: String(result?.error || '记忆申请操作失败'),
    hint: String(result?.hint || ''),
  };
}

export function createMobileMemoryAccess({ currentCharacterDir = () => '', audit = null } = {}) {
  function dir() {
    try { return String(currentCharacterDir() || '').trim(); } catch { return ''; }
  }
  function log(action, ok, code = '') {
    try { if (typeof audit === 'function') audit({ action: `memory-access-${action}`, ok, ...(code ? { code } : {}) }); } catch {}
  }
  function onAction(args = {}) {
    const name = String(args?.action || '');
    const payload = args?.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? args.payload : {};
    if (!['memoryAccess.list', 'memoryAccess.approve', 'memoryAccess.reject'].includes(name)) {
      return { ok: false, code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的记忆申请动作', hint: '支持 memoryAccess.list / memoryAccess.approve / memoryAccess.reject' };
    }
    const chDir = dir();
    if (!chDir) return { ok: false, code: 'MOBILE_NO_CHARACTER', error: '还没有当前角色', hint: '先在电脑端建一个角色' };
    if (name === 'memoryAccess.list') {
      const result = ownerMemoryAccessList(chDir, { status: payload.status, limit: payload.limit, now: Date.now() });
      if (result.ok === false) { log('list', false, result.code); return actionError(result); }
      log('list', true);
      return { ok: true, payload: { action: 'memoryAccess', op: 'list', ...result } };
    }
    if (name === 'memoryAccess.approve') {
      const result = ownerMemoryAccessApprove(chDir, {
        requestId: String(payload.requestId || '').trim(), items: payload.items, text: payload.text,
        ownerAnswer: String(payload.ownerAnswer || '').trim(), reason: String(payload.reason || '').trim(),
        by: 'owner-mobile', now: Date.now(),
      });
      if (!result.ok) { log('approve', false, result.code); return actionError(result); }
      log('approve', true);
      const { grant, ...rest } = result;
      return {
        ok: true,
        payload: {
          action: 'memoryAccess', op: 'approve',
          ...rest, grant: publicGrantMeta(grant),
        },
      };
    }
    const result = ownerMemoryAccessReject(chDir, {
      requestId: String(payload.requestId || '').trim(),
      ownerAnswer: String(payload.ownerAnswer || '').trim(), reason: String(payload.reason || '').trim(),
      by: 'owner-mobile', now: Date.now(),
    });
    if (!result.ok) { log('reject', false, result.code); return actionError(result); }
    log('reject', true);
    return { ok: true, payload: { action: 'memoryAccess', op: 'reject', ...result } };
  }
  return { onAction };
}
