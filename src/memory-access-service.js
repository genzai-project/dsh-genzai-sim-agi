/**
 * @file src/memory-access-service.js
 * @role P74-R4 跨会话记忆申请/批准的共享服务：按 requester 策略+真空扫描构建一次性快照；主人控制面（桌面/手机）批准/拒绝；
 *       申请方查看自己的申请/授权元数据；不直接发 QQ/微信，不写真实数据以外的固定 store。
 * @exports buildMemoryAccessGrant, publicGrantMeta, listRequesterMemoryAccess,
 *          ownerMemoryAccessList, ownerMemoryAccessApprove, ownerMemoryAccessReject
 * @depends ./memory-v2.js, ./memory-access.js, ./role-runtime/memory-policy.js, ./memory-policy.js
 * @note 安全口径（R4）：
 *   - 批准时必须由主人/服务显式给 items（layer/id[/messageId]）或 text；绝不自动给全部。
 *   - 每个 item 读盘后立即按 requesterKey 的读者身份 + mode='approved-once' + approved=true 过 policy；
 *     群永远拿不到私聊/内心/控制台/别的群/其他外部聊天（policy 返回 never）。
 *   - 真空：含密钥的短时消息/长时/关键/直接 text 一律被剔除/整份拒绝；最终 content 再扫一次。
 *   - 请求/授权/历史只存元数据 + grant 正文（只给申请方消费一次）；审批/拒绝/消费历史不写正文。
 */
import {
  readShortTermRound, readShortTermTitles, readLongTermById, readCritical,
  roundVisibleForKey, canSeeScope,
} from './memory-v2.js';
import {
  requesterKindOfKey, createMemoryAccessRequest, resolveMemoryAccessRequest, effectiveRequestStatus,
  readMemoryAccess, pendingAccessLines, listMemoryAccess, effectiveGrantState, markOwnerAsked,
  MEMORY_ACCESS_LIMITS, sameRequesterKey,
} from './memory-access.js';
import { resolveMemoryReader } from './role-runtime/memory-policy.js';
import { hasVacuumSecret } from './memory-policy.js';

function fail(code, error, hint = '') {
  return { ok: false, code, error, ...(hint ? { hint } : {}) };
}

function clean(value, max = 400) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, Math.max(0, Number(max) || 0));
}

/** 给主人控制面/申请方看的 grant 元数据（不含正文）。 */
export function publicGrantMeta(grant) {
  if (!grant) return null;
  return {
    id: String(grant.id ?? ''),
    requestId: String(grant.requestId ?? ''),
    requesterKey: String(grant.requesterKey ?? ''),
    title: String(grant.title ?? ''),
    target: String(grant.target ?? ''),
    truncated: grant.truncated === true,
    createdAt: String(grant.createdAt ?? ''),
    expiresAt: String(grant.expiresAt ?? ''),
    consumedAt: String(grant.consumedAt ?? ''),
    state: effectiveGrantState(grant),
  };
}

/**
 * 把主循环/主人选中的条目按申请方策略 + 真空过滤读成一次性 grant 原文；读不到/越权/含真空 → null。
 * @returns {{title:string,target:string,content:string,truncated:boolean}|null}
 */
export function buildMemoryAccessGrant(characterDir, { requesterKey = '', items = [], text = '', now = Date.now() } = {}) {
  const requester = String(requesterKey ?? '').trim();
  if (!requesterKindOfKey(requester)) return null;
  const reader = resolveMemoryReader(null, requester);
  if (!reader) return null;
  const approvedOpts = { mode: 'approved-once', approved: true, reader, currentKey: requester };
  const wants = Array.isArray(items) ? items.slice(0, 5) : [];
  const parts = [];
  const targets = [];
  let title = '';
  for (const item of wants) {
    const layer = String(item?.layer ?? '').trim();
    const id = String(item?.id ?? item?.roundId ?? '').trim();
    if (!layer || !id) continue;
    if (layer === 'short') {
      const rawRound = readShortTermRound(characterDir, id, { now });
      if (!rawRound) continue;
      if (!roundVisibleForKey(rawRound, null, requester, approvedOpts)) continue;
      targets.push(`${layer}:${id}`);
      const roundTitle = readShortTermTitles(characterDir).entries?.[rawRound.id]?.title || '';
      if (!title) title = roundTitle || `短时 ${rawRound.id}`;
      const messageId = String(item?.messageId ?? '').trim();
      const messages = (messageId
        ? (rawRound.messages ?? []).filter((msg) => String(msg.id) === messageId)
        : (rawRound.messages ?? []))
        .filter((msg) => !hasVacuumSecret(msg?.text));
      const lines = messages.map((msg) => {
        const who = msg.isSelf ? 'ta' : msg.isOwner ? '主人' : (msg.speaker || '对方');
        return `[${String(msg.at ?? '').slice(11, 16)}] ${who}：${String(msg.text ?? '').slice(0, 500)}`;
      });
      if (lines.length) parts.push(lines.join('\n'));
    } else if (layer === 'long') {
      const entry = readLongTermById(characterDir, id);
      if (!entry) continue;
      if (!canSeeScope(entry.scope, requester, { ...approvedOpts, writer: entry.subsystem })) continue;
      if (hasVacuumSecret(JSON.stringify(entry))) continue;
      targets.push(`${layer}:${id}`);
      if (!title) title = entry.title || `长时 ${entry.id}`;
      parts.push([
        entry.title ? `标题：${entry.title}` : '',
        entry.review ? `经过：${entry.review}` : '',
        entry.thought ? `想法：${entry.thought}` : '',
      ].filter(Boolean).join('\n'));
    } else if (layer === 'key') {
      const entry = readCritical(characterDir, id);
      if (!entry) continue;
      if (entry.category === 'secrets') continue;
      if (!canSeeScope(entry.scope, requester, { ...approvedOpts, writer: entry.subsystem })) continue;
      if (hasVacuumSecret(JSON.stringify(entry))) continue;
      targets.push(`${layer}:${id}`);
      if (!title) title = entry.title || `关键 ${entry.id}`;
      parts.push([
        entry.title ? `标题：${entry.title}` : '',
        entry.summary ? `摘要：${entry.summary}` : '',
        entry.story ? `正文：${entry.story}` : '',
      ].filter(Boolean).join('\n'));
    }
  }
  const direct = String(text ?? '').trim();
  if (direct && hasVacuumSecret(direct)) return null;
  if (direct) parts.push(direct);
  let content = parts.filter(Boolean).join('\n\n').trim();
  if (!content) return null;
  if (hasVacuumSecret(content)) return null;
  const truncated = content.length > MEMORY_ACCESS_LIMITS.maxContent;
  content = content.slice(0, MEMORY_ACCESS_LIMITS.maxContent);
  if (!title) title = content.replace(/\s+/g, ' ').slice(0, 40);
  return { title, target: targets.join('、'), content, truncated };
}

/** 申请方查看自己的申请/授权元数据（不含任何正文/原文；跨 key 一律看不到）。 */
export function listRequesterMemoryAccess(characterDir, { requesterKey = '', now = Date.now() } = {}) {
  const key = String(requesterKey ?? '').trim();
  if (!requesterKindOfKey(key)) return fail('MEMORY_ACCESS_REQUESTER', '申请方会话无效', '只认 QQ/微信私聊或群、B站会话');
  const store = readMemoryAccess(characterDir);
  const corrupt = store.corrupt === true;
  const requests = store.requests
    .filter((item) => sameRequesterKey(item.requesterKey, key))
    .map((item) => ({
      id: item.id, query: item.query, reason: item.reason, status: effectiveRequestStatus(item, now),
      createdAt: item.createdAt, ownerAskedAt: item.ownerAskedAt, decidedAt: item.decidedAt,
      grantId: item.grantId, note: item.note,
    }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 20);
  const grants = store.grants
    .filter((item) => sameRequesterKey(item.requesterKey, key))
    .map((item) => ({
      id: item.id, requestId: item.requestId, title: item.title, target: item.target, truncated: item.truncated === true,
      createdAt: item.createdAt, expiresAt: item.expiresAt, consumedAt: item.consumedAt, state: effectiveGrantState(item, now),
    }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 10);
  return {
    ok: true,
    requesterKey: key,
    requests,
    grants,
    pending: pendingAccessLines(characterDir, key, { now }),
    corrupt,
  };
}

/** 桌面控制面/手机控制台：只读申请列表 + 统计 + 授权元数据（均不含 grant 正文）。 */
export function ownerMemoryAccessList(characterDir, { status = '', limit = 50, now = Date.now() } = {}) {
  if (!characterDir) return fail('MEMORY_ACCESS_NO_CHARACTER', '还没有当前角色', '先在角色卡页建一个角色');
  return listMemoryAccess(characterDir, { status, limit, now });
}

/** 按 id 取申请并检查主人此刻能否处理（只能处理 pending-owner；过期/已完成给清晰码）。 */
function ownerActionableRequest(characterDir, requestId, now) {
  const store = readMemoryAccess(characterDir);
  const request = (store.requests || []).find((item) => item.id === String(requestId ?? '').trim()) || null;
  if (!request) return { ok: false, error: fail('MEMORY_ACCESS_NOT_FOUND', '这条申请不存在或已被清理', '刷新申请列表后重试') };
  const status = effectiveRequestStatus(request, now);
  if (status === 'granted' || status === 'denied') return { ok: false, error: fail('MEMORY_ACCESS_DONE', `这条申请已经是 ${status}`, '不要重复处理') };
  if (status === 'expired') return { ok: false, error: fail('MEMORY_ACCESS_EXPIRED', '这条申请已过期', '让申请方重新提交') };
  if (status !== 'pending-owner') return { ok: false, error: fail('MEMORY_ACCESS_NOT_ASKED', '主循环还没把这条申请转给主人', '等主循环用 home_memory_access(action="ask-owner") 转交后再批准/拒绝') };
  return { ok: true, request };
}

/** 主人控制面批准：选/限定条目或文本，由服务按 requester 策略+真空读取并快照；绝不自动给全部。 */
export function ownerMemoryAccessApprove(characterDir, {
  requestId = '', items = [], text = '', ownerAnswer = '', reason = '', by = 'owner-console', now = Date.now(),
} = {}) {
  if (!characterDir) return fail('MEMORY_ACCESS_NO_CHARACTER', '还没有当前角色', '先在角色卡页建一个角色');
  const actionable = ownerActionableRequest(characterDir, requestId, now);
  if (!actionable.ok) return actionable.error;
  const request = actionable.request;
  const grant = buildMemoryAccessGrant(characterDir, {
    requesterKey: request.requesterKey, items, text, now,
  });
  if (!grant) {
    return fail('MEMORY_ACCESS_GRANT_REQUIRED', '同意时必须给申请方可读的原文片段', 'items 里没有该申请方按策略可读的非真空条目；或用 text 显式传一段允许给的内容');
  }
  return resolveMemoryAccessRequest(characterDir, request.id, {
    approve: true, reason: clean(reason, MEMORY_ACCESS_LIMITS.maxReason), ownerAnswer, grant,
    by: clean(by, 40) || 'owner-console', now,
  });
}

/** 主人控制面拒绝：只记元数据/理由，不产生 grant。 */
export function ownerMemoryAccessReject(characterDir, {
  requestId = '', ownerAnswer = '', reason = '', by = 'owner-console', now = Date.now(),
} = {}) {
  if (!characterDir) return fail('MEMORY_ACCESS_NO_CHARACTER', '还没有当前角色', '先在角色卡页建一个角色');
  const actionable = ownerActionableRequest(characterDir, requestId, now);
  if (!actionable.ok) return actionable.error;
  return resolveMemoryAccessRequest(characterDir, actionable.request.id, {
    approve: false, reason: clean(reason, MEMORY_ACCESS_LIMITS.maxReason), ownerAnswer,
    by: clean(by, 40) || 'owner-console', now,
  });
}

/** 主循环转交主人（已有状态机；供调用方/测试用同一入口）。 */
export function markMemoryAccessAsked(characterDir, requestId, { now = Date.now() } = {}) {
  return markOwnerAsked(characterDir, requestId, { now });
}

export { createMemoryAccessRequest };
