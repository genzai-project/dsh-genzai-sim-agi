/**
 * @file src/bridge/routes/social-v2-home-tools.js
 * @role 角色之家四个模型工具的后端：角色卡 / 内心活动 / 技巧 / 深度记忆
 * @exports createSocialV2HomeToolRoutes
 * @note 旧内联 POST 分支对 readJsonBody() 已解析的对象再次 JSON.parse，导致写接口恒 400；
 *       这里统一接受「对象或字符串」，对象直接使用，字符串才按 JSON 解析。
 * @note 角色目录/角色卡函数由 bridge 注入；模块本身不持有请求级状态。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseSessionKey, sessionKind } from '../../qq-key.js';
// P73-S5：微信面的 home_* 调用只认自己的微信会话 key（防止拿角色级 wechat 令牌读别的桶）。
import { parseSessionKey as parseWechatSessionKey } from '../../wechat/key.js';
import { findSkillEntry, setSkillReaders, setSkillEnabled, formatSkillNo } from '../../skills.js';
import { canReadSkill, channelFromKey } from '../../skill-permissions.js';
import { searchSkills } from '../../skill-search.js';
import {
  readSkillShelves, writeSkillShelves, addToShelf, removeFromShelf, moveInShelf, shelfChannelFor,
} from '../../skill-shelves.js';
import {
  buildSkillRequestPayload, pendingSkillRequests, resolvedSkillRequests, skillRequestOfCommand, skillRequestResultLine,
} from '../../skill-requests.js';
import { readSkillRequestSeen, isSkillRequestSeen, markSkillRequestSeen } from '../../skill-request-seen.js';
import { renderSkillPointer } from '../../skill-pointer.js';
import { appendSkillReport } from '../../skill-reports.js';
// P76-S7（R22）：技巧保存前敏感串校验（纯函数；与 saveSkill 内闸门同一份）。
import { inspectSkillPayload, describeSkillProblems } from '../../skill-sanitize.js';
import { findOwnerCode, listOwnerCodes, consumeOwnerCode } from '../../subsystems/owner-codes.js';
import { readCommands, createCommand, dispatchCommand, answerCommand, cancelCommand, listCommands } from '../../subsystems/commands.js';
import { listPromptSegments, SPINE_SEGMENTS, spineMainLayout, spineQqLayout, spineBiliLayout, spinePaintLayout, spineWorkLayout } from '../../prompt-modules.js';
import { isOwnerPrivateKey, normalizeKernelConfig } from '../../subsystems/config.js';
import { readSubsystemState } from '../../subsystems/state.js';
import { renderPromptReadVars } from '../../prompt-vars.js';
import { buildPointerIndex, promptAddress, normalizePromptRef } from '../../prompt-types.js';
import { rememberRuntimeSegments, readRuntimeSegment } from '../../prompt-runtime.js';
import { parseSubsystemKey } from '../../subsystems/registry.js';
import { SUBSYSTEM_IDS } from '../../subsystems/catalog.js';
import {
  ensureLanguageModes, readLanguageModes, readLanguageModeBody, readLanguageModeExamples,
} from '../../language-modes.js';
import { sendMailbox, listMailbox, markMailboxRead, archiveMailboxEntry } from '../../subsystems/mailbox.js';
import { createWriteGuard } from '../../write-guard.js';
import { appendSecurityEvent } from '../../security-events.js';
import { formatLocal, resolveTimezone } from '../../local-time.js';
import { compactInnerState, shouldReuseInnerRead } from '../../inner-state.js';
import { renderMemoryChecklist } from '../../memory-digest.js';
import { resolveMemoryReader, recordVisibleTo, ownerReaderForKey } from '../../role-runtime/memory-policy.js';
import { hasVacuumSecret, stripVacuumSecrets, sessionNoteReadable } from '../../memory-policy.js';
import { readDigitalLifeEntry } from '../../memory-digital-life.js';
import { wechatOwnerId } from '../../wechat/owner.js';
import {
  buildMemoryAccessGrant, publicGrantMeta, listRequesterMemoryAccess,
  ownerMemoryAccessList, ownerMemoryAccessApprove, ownerMemoryAccessReject,
} from '../../memory-access-service.js';
import {
  createMemoryAccessRequest, markOwnerAsked, resolveMemoryAccessRequest,
  listMemoryAccess, readMemoryAccess, consumeMemoryGrant, effectiveRequestStatus, requesterKindOfKey,
} from '../../memory-access.js';
import {
  readShortTermRound, readLongTermById, groupShortTermRounds, readShortTermTitles, writeShortTermTitle,
  shortKeysFor, roundVisibleForKey, searchShortTermRounds,
} from '../../memory-v2.js';
import {
  getMemoryClarity, markMemoryRead, setMemoryClarity, forgetMemory,
  requestCriticalForget, reviewForget, forceForgetCritical, recallArchive,
  listMemoryArchive, memoryArchiveStats,
} from '../../memory-write-service.js';
import {
  listConsolidationDrafts, readConsolidationDraft, shrinkDraftForRead,
  applyConsolidationDraft, rejectConsolidationDraft,
} from '../../memory-consolidation.js';
import { withConfigLock } from '../../config-lock.js';
import { CONSOLE_MAX_TEXT } from '../../console-chat.js';
// P74-S5 R16 补丁：home_mailbox 的 `to` 指向聊天会话时 → 统一聊天引擎的定向事件（持久队列/等待即时返回/lease 唤回/睡眠排队）。
import { deliverDirectedFromMailbox as deliverDirectedFromMailboxDefault } from '../../conversation/directed-entry.js';

export function createSocialV2HomeToolRoutes(deps) {
  const {
    readBody, atomicWriteJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled,
    principalFor = null, requireCapability = null, addInnerRequest = null, readInnerRequests = null,
    verifyWechatSessionToken = null,
    // P74-S5 R16 补丁：定向事件入口（console-boot 注入共享 chatRuntime；测试可注入替身）。
    deliverDirectedFromMailbox = null, chatRuntime = null, hasConversation = null,
    currentCharacterDir, readCurrentCharacter, characterPaths,
    readCharacterCard, writeCharacterCard, applyCardPatch, cardStats, renderCharacterCard,
    projectCardValues, filterFieldMeta, scanCard, backupBeforeWrite,
    normalizeInnerState, renderInnerState, innerStats,
    innerFreshness = null, innerFreshnessHint = null,
    setEmotion, setFeeling, addPlan, updatePlan, removePlan,
    addThought, updateThought, removeThought, applyThoughtLimits, thoughtsStats, normalizeThoughtConfig, findThought,
    normalizePlanCaps, findPlan, countActivePlans, completedBuckets, clearCompletedPlans, getPlanCaps,
    addCustomEmotion, addCustomFeeling, innerSizeProblem, scanPlans, scanThoughts,
    readSkillsIndex, renderSkillsIndex, readSkill, saveSkill, visibleSkillEntries,
    runSkillCode, getCfg,
    sanitizeSkillId, scanSkillText,
    readShortTerm, readLongTermIndex, filterMemoryIndexByKey, readCriticalIndex,
    searchLongTerm, readLongTerm, readCritical, canSeeScope, searchCritical,
    criticalCategories, appendLongMemory, appendKeyMemory, scanMemoryText,
    readCriticalComments, appendCommentMemory,
    sendPrivate = null,
    notePromptRead = null,
    // P58-R11：按请求令牌反解角色（桥接注入；单测可注入假实现）。不给 = 回落当前角色。
    resolveRequestCharacter = null,
    characterNameOf = null,
    // P59-R16：群发言同步闸门（桥接注入；不给 = 群发言一律 fail-closed，不假装成功）。
    groupSpeechGate = null,
  } = deps;
  for (const [name, value] of Object.entries({
    readBody, atomicWriteJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled,
    currentCharacterDir, readCurrentCharacter, characterPaths,
    readCharacterCard, writeCharacterCard, applyCardPatch, cardStats, renderCharacterCard,
    projectCardValues, filterFieldMeta, scanCard, backupBeforeWrite,
    normalizeInnerState, renderInnerState, innerStats,
    setEmotion, setFeeling, addPlan, updatePlan, removePlan,
    addThought, updateThought, removeThought, applyThoughtLimits, thoughtsStats, normalizeThoughtConfig, findThought,
    normalizePlanCaps, findPlan, countActivePlans, completedBuckets, clearCompletedPlans, getPlanCaps,
    addCustomEmotion, addCustomFeeling, innerSizeProblem, scanPlans, scanThoughts,
    readSkillsIndex, renderSkillsIndex, readSkill, saveSkill, visibleSkillEntries,
    runSkillCode, getCfg,
    sanitizeSkillId, scanSkillText,
    readShortTerm, readLongTermIndex, filterMemoryIndexByKey, readCriticalIndex,
    searchLongTerm, readLongTerm, readCritical, canSeeScope, searchCritical,
    criticalCategories, appendLongMemory, appendKeyMemory, scanMemoryText,
    readCriticalComments, appendCommentMemory,
  })) {
    if (!value) throw new Error(`createSocialV2HomeToolRoutes: 缺少依赖 ${name}`);
  }
  // P14-R4：新鲜度是可选依赖（旧宿主/测试没有也不影响主链路）。
  const freshnessOf = (state) => (typeof innerFreshness === 'function' ? innerFreshness(state) : {});
  const freshnessHintOf = (input) => (typeof innerFreshnessHint === 'function' ? innerFreshnessHint(input) : '');
  // P22-R3：compact read 的 10 分钟同版本短路；只在内存里，桥接重启即清空。
  const lastInnerRead = new Map();
  const INNER_READ_REUSE_MS = 10 * 60 * 1000;

  // P15-R2：模型写路径的频率闸门。角色卡有自己的更严规则（见 cardWriteBudget），
  // 这里补「内心/技巧/记忆/信箱」四类——它们原先可以无限次写，群友用提示注入就能刷。
  const writeGuard = createWriteGuard();
  const securityStateDir = String(deps.stateDir ?? '');
  function guardWrite(sendJson, kind, key) {
    const result = writeGuard.check(kind, key);
    if (result.ok) { result.commit(); return true; }
    try {
      appendSecurityEvent(securityStateDir, {
        action: 'write-rate-limited',
        note: result.error,
        meta: { kind, limit: result.limit, used: result.used },
      });
    } catch {}
    sendJson({
      ok: false,
      code: result.code,
      error: result.error,
      hint: result.hint,
      retryAfterMs: result.retryAfterMs,
      limit: result.limit,
      used: result.used,
      windowMs: result.windowMs,
    }, 429);
    return false;
  }

  // 模型可以随时改角色卡，但不能在短时间内连续大量写：10 分钟最多 6 次 / 12 个字段。
  // 只拦「模型主循环」，主人页面保存/生成不受影响。
  const CARD_WRITE_LIMIT = Object.freeze({ windowMs: 10 * 60_000, maxWrites: 6, maxFields: 12 });
  const cardWriteLog = new Map(); // characterId -> [{ at, fields }]
  function cardWriteBudget(charId, fields) {
    const now = Date.now();
    const key = String(charId || 'current');
    const list = (cardWriteLog.get(key) ?? []).filter((item) => now - item.at < CARD_WRITE_LIMIT.windowMs);
    cardWriteLog.set(key, list);
    const usedFields = list.reduce((n, item) => n + item.fields, 0);
    if (list.length + 1 > CARD_WRITE_LIMIT.maxWrites || usedFields + fields > CARD_WRITE_LIMIT.maxFields) {
      const oldest = list[0]?.at ?? now;
      return {
        ok: false,
        retryAfterMs: Math.max(1000, oldest + CARD_WRITE_LIMIT.windowMs - now),
        writes: list.length,
        fields: usedFields,
        requestedFields: fields,
        remainingWrites: Math.max(0, CARD_WRITE_LIMIT.maxWrites - list.length),
        remainingFields: Math.max(0, CARD_WRITE_LIMIT.maxFields - usedFields),
      };
    }
    return {
      ok: true,
      commit: () => {
        const current = (cardWriteLog.get(key) ?? []).filter((item) => Date.now() - item.at < CARD_WRITE_LIMIT.windowMs);
        current.push({ at: Date.now(), fields: Math.max(0, Number(fields) || 0) });
        cardWriteLog.set(key, current);
      },
    };
  }

  function scopeOfConversationKey(key) {
    const value = String(key ?? '').trim();
    if (/^(?:qq:\d{5,12}:)?(?:group|private):\d+$/.test(value) || value === 'bili' || value === 'pet') return value;
    // P73-S5：微信会话的记忆 scope 就是它自己的完整 key（只给同 key 的微信会话可见）。
    if (parseWechatSessionKey(value)) return value;
    return '';
  }

  function isSubsystemKey(key) {
    const parsed = parseSubsystemKey(key);
    return Boolean(parsed && parsed.kind === 'subsystem');
  }

  /** 生产环境由 bridge 注入 principalFor；单测/旧调用退回 agentTokenOk（QQ）。 */
  function resolvePrincipal(key, token, characterDir = '') {
    const bearer = String(token ?? '').trim();
    // P74-R5：微信会话令牌（wxs_...）绑定唯一 wechat 会话 key；home_memory_deep/home_memory_access 必须用它，
    // 防止角色级令牌 + 模型自填 key 冒充别的微信私聊/群读写。key 不匹配直接无 principal（fail-closed）。
    if (bearer && typeof verifyWechatSessionToken === 'function') {
      try {
        const verified = verifyWechatSessionToken(bearer, { touch: false });
        if (verified?.ok === true && verified.record?.key) {
          if (String(verified.record.key) !== String(key ?? '').trim()) return null;
          return {
            id: 'wechat', kind: 'wechat-session', key: String(verified.record.key),
            characterId: String(verified.record.characterId || ''), taskId: '',
          };
        }
      } catch {}
    }
    if (typeof principalFor === 'function') return principalFor(key, bearer, characterDir || undefined);
    if (bearer && agentTokenOk(key, bearer)) return { id: 'qq', kind: 'qq', key: String(key), taskId: '' };
    return null;
  }

  /**
   * P58-R11：请求级「谁的数据」。
   * 先按令牌逐角色验证；命中就用那个角色的目录，否则回落当前角色（控制台令牌/单角色不变）。
   */
  function resolveRequest(key, token) {
    const bearer = String(token ?? '').trim();
    let routed = null;
    if (bearer && typeof resolveRequestCharacter === 'function') {
      try { routed = resolveRequestCharacter(bearer); } catch { routed = null; }
    }
    const chDir = String(routed?.dir || currentCharacterDir() || '');
    const current = (() => { try { return readCurrentCharacter(); } catch { return null; } })();
    const characterId = String(routed?.id || current?.id || '');
    const characterName = String(
      routed?.id && routed.id !== current?.id
        ? (typeof characterNameOf === 'function' ? characterNameOf(routed.id) : '')
        : (current?.name || ''),
    );
    const principal = resolvePrincipal(key, bearer, chDir);
    return { token: bearer, routed, chDir, characterId, characterName, principal };
  }

  function capabilityCheck(principal, capability) {
    if (typeof requireCapability !== 'function') return { ok: true };
    return requireCapability(principal, capability);
  }

  function denyCapability(sendJson, principal, capability) {
    const check = capabilityCheck(principal, capability);
    if (check.ok) return false;
    sendJson({ ok: false, code: check.code, error: check.error, hint: check.hint }, check.status || 403);
    return true;
  }

  /** 主循环/工作看全部记忆；QQ 按会话（以令牌绑定的 key 为准）；B站 按 bili。 */
  function effectiveMemoryKey(targetKey, principal) {
    if (principal?.id === 'main' || principal?.id === 'work') return '';
    if (principal?.id === 'bili') return 'bili';
    // P46：QQ 不能靠 targetKey 读别的桶（例如 group:1 传 key=console 读主循环控制台）。
    if (principal?.id === 'qq' && String(principal?.key ?? '').trim()) return String(principal.key).trim();
    return targetKey;
  }

  /**
   * 写入的 scope（P74-R3）：与三层表对齐，不再把主循环/子系统记忆伪装成主人的某个 QQ 私聊。
   * - 主循环 → inner:inner-life（内围，主循环/手机房间默认可见）；工作 → work（自己的任务数据，outer.work-progress）；
   * - 画画 → paint；B站/QQ/微信 → 各自会话 key（本会话内围）。旧 scope 数据读兼容。
   */
  function memoryScopeFor(targetKey, principal) {
    if (principal?.id === 'main') return 'inner:inner-life';
    if (principal?.id === 'work') return 'work';
    if (principal?.id === 'paint') return 'paint';
    return scopeOfConversationKey(targetKey);
  }

  /**
   * 共享前置：解析 GET query / POST body，做 token、模式白名单与角色存在性检查。
   * 返回 null 表示已经 sendJson 并结束本次请求。
   */
  async function prepare(req, url, sendJson) {
    const key = String((req.method === 'GET' ? url.searchParams.get('key') : '') || '').trim();
    let body = {};
    if (req.method === 'POST') {
      const raw = await readBody(req);
      if (typeof raw === 'string') {
        try { body = JSON.parse(raw || '{}'); } catch { sendJson({ ok: false, error: '请求体不是合法 JSON' }, 400); return null; }
      } else {
        body = raw && typeof raw === 'object' ? raw : {};
      }
    }
    const targetKey = String(key || body.key || '').trim();
    if (!targetKey) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return null; }
    const token = String(req.headers['x-agent-token'] ?? '').trim();
    const subsystemKey = isSubsystemKey(targetKey);
    if (subsystemKey && !token) {
      sendJson({ ok: false, code: 'SUBSYSTEM_TOKEN', error: '子系统工具调用缺少会话令牌', hint: '从提示词里的【会话令牌】取值，放在 x-agent-token' }, 403);
      return null;
    }
    // P58-R11：先按令牌反解「这是谁的数据」；拿不到才回落当前角色（控制台/单角色不变）。
    const request = resolveRequest(targetKey, token);
    let chDir = request.chDir;
    if (request.principal?.kind === 'wechat-session' && request.principal.characterId && typeof characterPaths === 'function') {
      try {
        const scoped = characterPaths(request.principal.characterId);
        if (scoped?.dir) chDir = String(scoped.dir);
      } catch {}
    }
    if (!chDir) { sendJson({ ok: false, code: 'CARD_NO_CHARACTER', error: '还没有当前角色', hint: '先在「角色卡」页新建一个角色' }, 409); return null; }
    let principal = null;
    if (subsystemKey || token) {
      principal = request.principal;
      if (!principal) {
        sendJson({ ok: false, code: 'AGENT_TOKEN_INVALID', error: 'agent token 无效', hint: '令牌只属于当前会话；不要跨会话/跨子系统使用' }, 403);
        return null;
      }
      if (principal.kind === 'qq' && !v2SessionAllowed(targetKey)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return null;
      }
      // P73-S5：微信面的角色令牌是角色级的；home_* 必须带自己的微信会话 key，并把记忆范围钉在这个 key 上
      // （canSeeScope/scopeOfConversationKey 只认完全相同的 wechat: key，QQ/B站/别的会话看不到）。
      if (principal.id === 'wechat' && !parseWechatSessionKey(targetKey)) {
        sendJson({ ok: false, code: 'WECHAT_KEY', error: '微信面的 home_* 调用必须带自己的微信会话 key', hint: 'key=wechat:<账号>:<private|group>:<对象>' }, 403);
        return null;
      }
    }
    const audience = sessionKind(targetKey) === 'group'
      ? 'qq-group'
      : targetKey === 'bili' ? 'bili' : 'qq-private';
    return {
      targetKey, body, chDir, audience, principal, token,
      characterId: request.characterId, characterName: request.characterName, routed: request.routed,
    };
  }

  async function waitRequestResolution(chDir, requestId, waitMs) {
    if (typeof readInnerRequests !== 'function') return null;
    const budget = Math.max(0, Math.min(30000, Number(waitMs) || 0));
    const startedAt = Date.now();
    while (Date.now() - startedAt < budget) {
      const item = readInnerRequests(chDir).items.find((entry) => entry.id === requestId);
      if (item && item.status !== 'pending') return item;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return readInnerRequests(chDir).items.find((entry) => entry.id === requestId) ?? null;
  }

  async function characterCard(req, res, url, sendJson) {
    const ctx = await prepare(req, url, sendJson);
    if (!ctx) return;
    const { targetKey, body, chDir, audience, principal, characterId, characterName } = ctx;
    if (!v2ToolEnabled('characterCard')) { sendJson({ ok: false, code: 'CARD_DISABLED', error: '工具未启用：home_character_card', hint: '到设置页打开角色卡工具' }, 403); return; }
    if (principal && denyCapability(sendJson, principal, 'card.read')) return;
    if (req.method !== 'GET') {
      const changes = body.patch ?? body.values ?? {};
      if (body.request === true) {
        if (denyCapability(sendJson, principal, 'card.request')) return;
        if (typeof addInnerRequest !== 'function') { sendJson({ ok: false, code: 'REQUEST_DISABLED', error: '更新请求服务未接好', hint: '重启桥接后重试' }, 503); return; }
        const result = addInnerRequest(chDir, { from: principal?.id || 'qq', kind: 'card', changes, reason: body.reason });
        if (!result.ok) { sendJson(result, 400); return; }
        const finalRequest = await waitRequestResolution(chDir, result.request.id, body.waitMs);
        sendJson({
          ok: true,
          key: targetKey,
          requested: true,
          request: finalRequest ?? result.request,
          resolved: Boolean(finalRequest && finalRequest.status !== 'pending'),
          hint: finalRequest && finalRequest.status !== 'pending'
            ? `主循环已 ${finalRequest.status === 'applied' ? '应用' : '拒绝'}：${finalRequest.note || '无备注'}`
            : '已提交给主循环；等待超时，主循环稍后会处理',
        });
        return;
      }
      if (denyCapability(sendJson, principal, 'card.write')) return;
    }
    try {
      // P58-R11：角色的 id/名字来自令牌反解，不再一律取当前角色。
      const cur = { id: characterId, name: characterName };
      const card = readCharacterCard(chDir, { name: cur?.name, characterId: cur?.id });
      if (req.method === 'GET') {
        // 只把当前 audience 可见、且未被隐藏的字段给模型。
        // render 之前已经按 audience 过滤；values/fieldMeta 也必须同一口径，
        // 否则群聊里能通过 values 读到 private/secret 字段（2026-11-09 修复）。
        const values = projectCardValues(card, audience);
        const fieldMeta = filterFieldMeta(card, audience);
        sendJson({ ok: true, key: targetKey, character: { id: cur?.id, name: cur?.name }, stats: cardStats(card), values, fieldMeta, legacyChars: String(card.legacy?.personaText || '').length, render: renderCharacterCard(card, { audience }) });
        return;
      }
      if (body.force === true) {
        sendJson({ ok: false, code: 'CARD_FORCE_FORBIDDEN', error: '模型不能强制覆盖主人字段', hint: '只提交有真实依据的空字段；需要强制修改请主人在角色卡页操作' }, 403);
        return;
      }
      const result = applyCardPatch(card, body.patch ?? body.values ?? {}, {
        source: 'model', onlyEmpty: body.onlyEmpty !== false, force: false, audience,
      });
      if (result.forbidden.length) {
        const labels = result.forbidden.slice(0, 8).map((item) => item.label).join('、');
        sendJson({ ok: false, code: 'CARD_FIELD_VISIBILITY', error: `当前场景不能写这些字段：${labels}`, hint: '私密字段只在私聊/桌宠可写；其余请主人在角色卡页修改' }, 403);
        return;
      }
      if (result.unknown.length) { sendJson({ ok: false, code: 'CARD_UNKNOWN_FIELD', error: `未知字段：${result.unknown.slice(0, 8).join('、')}`, hint: '先 read 拿字段表，再 patch' }, 400); return; }
      if (!result.changed.length) {
        sendJson({ ok: true, key: targetKey, changed: [], skipped: result.skipped, stats: cardStats(result.card) });
        return;
      }
      const problem = scanCard(result.card);
      if (problem) { sendJson({ ...problem }, 400); return; }
      const budget = cardWriteBudget(cur?.id, result.changed.length);
      if (!budget.ok) {
        sendJson({
          ok: false,
          code: 'CARD_WRITE_RATE_LIMIT',
          error: '角色卡改动太频繁，先停一下',
          hint: `10 分钟内最多改 ${CARD_WRITE_LIMIT.maxWrites} 次 / ${CARD_WRITE_LIMIT.maxFields} 个字段；本次要改 ${budget.requestedFields} 个字段，当前还能改 ${budget.remainingFields} 个字段 / ${budget.remainingWrites} 次；${Math.ceil(budget.retryAfterMs / 1000)} 秒后再试，或让主人在角色卡页直接改。`,
          retryAfterMs: budget.retryAfterMs,
          remainingWrites: budget.remainingWrites,
          remainingFields: budget.remainingFields,
          requestedFields: budget.requestedFields,
        }, 429);
        return;
      }
      try {
        backupBeforeWrite(path.join(chDir, 'character-card.json'), { label: 'character-card' });
      } catch (error) {
        sendJson({ ok: false, code: 'CARD_BACKUP', error: `写前备份角色卡失败：${String(error?.message ?? error)}`, hint: '检查角色目录/磁盘空间后重试；本次未写入' }, 500);
        return;
      }
      try {
        writeCharacterCard(chDir, result.card, { name: cur?.name });
      } catch (error) {
        sendJson({ ok: false, code: 'CARD_WRITE', error: `角色卡写入失败：${String(error?.message ?? error)}`, hint: '检查角色目录是否可写' }, 500);
        return;
      }
      budget.commit();
      sendJson({ ok: true, key: targetKey, changed: result.changed, skipped: result.skipped, stats: cardStats(result.card) });
    } catch (error) {
      sendJson({ ok: false, code: req.method === 'GET' ? 'CARD_READ' : 'CARD_PATCH', error: String(error?.message ?? error), hint: '刷新页面后重试；若持续失败检查角色目录权限' }, 500);
    }
  }

  /** P14-R4：这次 update 动了哪几块（用来提醒“至少两项”）。 */
  function touchedInnerBlocks(action, body = {}) {
    const out = new Set();
    const hasObject = (value) => value && typeof value === 'object' && Object.keys(value).length > 0;
    const hasArray = (value) => Array.isArray(value) && value.length > 0;
    if (action === 'update') {
      if (hasObject(body.emotions) || body.addEmotion) out.add('emotions');
      if (hasObject(body.feelings) || body.addFeeling) out.add('feelings');
      if (hasArray(body.plans) || body.addPlan || body.removePlan || hasArray(body.removePlans)) out.add('plans');
      if (hasArray(body.thoughts)) out.add('thoughts');
    } else if (action === 'add-emotion' || action === 'remove-emotion') out.add('emotions');
    else if (action === 'add-feeling' || action === 'remove-feeling') out.add('feelings');
    else if (action === 'add-plan' || action === 'remove-plan' || action === 'clear-completed') out.add('plans');
    else if (action === 'add-thought' || action === 'update-thought' || action === 'remove-thought') out.add('thoughts');
    return [...out];
  }

  /** P26：QQ 群/普通私聊、B站 只给情绪/情感；QQ 主人私聊、主循环、工作保留全量。 */
  function ownerPrivateKeyForRead() {
    try {
      const owner = String(getCfg()?.ownerQQ ?? '').trim();
      return owner ? `private:${owner}` : '';
    } catch {
      return '';
    }
  }

  function innerReadRestricted(principal, targetKey) {
    if (!principal) return true;
    if (principal.id === 'bili') return true;
    if (principal.id === 'qq') return targetKey !== ownerPrivateKeyForRead();
    return false;
  }

  function maskInnerForRead(state) {
    return {
      ...state,
      plans: {},
      thoughts: { pinned: [], stream: [] },
    };
  }

  async function innerState(req, res, url, sendJson) {
    const ctx = await prepare(req, url, sendJson);
    if (!ctx) return;
    const { targetKey, body, chDir, principal, characterId } = ctx;
    if (!v2ToolEnabled('innerState')) { sendJson({ ok: false, code: 'INNER_DISABLED', error: '工具未启用：home_inner_state', hint: '到设置页打开内心活动工具' }, 403); return; }
    if (principal && denyCapability(sendJson, principal, 'inner.read')) return;
    const caps = normalizePlanCaps(typeof getPlanCaps === 'function' ? getPlanCaps() : null);
    const thoughtCaps = normalizeThoughtConfig(typeof deps.getThoughtCaps === 'function' ? deps.getThoughtCaps() : null);
    const file = characterPaths(characterId).innerState;
    const read = () => {
      try { return normalizeInnerState(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return normalizeInnerState(null); }
    };
    // 读时也按当前配置收敛（槽位/预算调小后立刻生效），但不写盘；写路径最后统一落盘。
    const unrestrictedState = applyThoughtLimits(read(), thoughtCaps);
    let state = unrestrictedState;
    const restricted = innerReadRestricted(principal, targetKey);
    const visibleState = restricted ? maskInnerForRead(state) : state;
    const configFull = (() => {
      try { return getCfg()?.context?.toolResultDetail === 'full'; } catch { return false; }
    })();
    const responseView = String(
      body?.view
      || url.searchParams.get('view')
      || (configFull ? 'full' : (req.method === 'GET' ? 'compact' : '')),
    ).trim().toLowerCase();
    const fullPayload = () => ({
      ok: true, key: targetKey, principal: principal?.id || 'qq', state: visibleState,
      stats: innerStats(visibleState, { caps }), thoughtsStats: thoughtsStats(visibleState, { maxTokens: thoughtCaps.maxTokens }), thoughtCaps: restricted ? null : thoughtCaps,
      freshness: freshnessOf(visibleState),
      completed: completedBuckets(visibleState), planCaps: restricted ? null : caps, render: renderInnerState(visibleState, { includePlans: !restricted }),
    });
    // P22-R3：compact 保留改东西必须的 id/正文/重要度/状态，长备注截断、已完成/已放下只给计数。
    // P39-R2：默认不再附整段 render、不再列已完成/已放下；旧账用 view=full 或内心页历史归档看。
    const compactPayload = () => ({
      ok: true, key: targetKey, principal: principal?.id || 'qq',
      state: compactInnerState(visibleState, { noteChars: 32, streamLimit: 3, includePlans: !restricted }),
      thoughtsStats: thoughtsStats(visibleState, { maxTokens: thoughtCaps.maxTokens }), thoughtCaps: restricted ? null : thoughtCaps,
      freshness: freshnessOf(visibleState),
      planCaps: restricted ? null : caps,
      view: 'compact',
    });
    // P39-R2：写操作只回执，不再把整份内心回一遍；要确认全量显式 view=full。
    const receiptPayload = ({ changed = true, removed = 0, touched = [], hint = '' } = {}) => ({
      ok: true, key: targetKey, principal: principal?.id || 'qq',
      changed: changed === true, removed: Number(removed) || 0,
      touched: Array.isArray(touched) ? touched : [], updatedAt: state.updatedAt,
      stats: innerStats(visibleState, { caps }),
      view: 'receipt',
      ...(hint ? { hint } : {}),
    });
    // P46-R3：写成功后的回执只写一份（add-thought 在锁内写完也走这里，避免两条路径漂移）。
    const respondWrite = ({ removed = 0, touched = [] } = {}) => {
      const freshness = freshnessOf(state);
      const staleHours = Number(typeof getCfg === 'function' ? getCfg()?.subsystems?.main?.innerStaleHours : 0) || 6;
      const hint = freshnessHintOf({ touched, freshness, staleHours });
      // 默认回执；显式 view=compact/full 才回状态（给排障/旧调用方一条退路）。
      if (responseView === 'full') {
        sendJson({ ...fullPayload(), changed: true, removed, touched, ...(hint ? { hint } : {}) });
        return;
      }
      if (responseView === 'compact') {
        sendJson({ ...compactPayload(), changed: true, removed, touched, ...(hint ? { hint } : {}) });
        return;
      }
      sendJson(receiptPayload({ changed: true, removed, touched, hint }));
    };
    if (req.method === 'GET') {
      if (responseView === 'compact') {
        const sig = `${characterId}|${targetKey}`;
        const last = lastInnerRead.get(sig);
        if (shouldReuseInnerRead(last, state.updatedAt, { now: Date.now(), ttlMs: INNER_READ_REUSE_MS })) {
          sendJson({
            ok: true, key: targetKey, principal: principal?.id || 'qq',
            unchanged: true, updatedAt: state.updatedAt, view: 'compact',
            hint: '内心没有变化；用上次拿到的 id，不要再整段 read',
          });
          return;
        }
        lastInnerRead.set(sig, { updatedAt: state.updatedAt, at: Date.now() });
        sendJson(compactPayload());
        return;
      }
      sendJson(fullPayload());
      return;
    }
    const action = String(body.action || 'update');
    if (!guardWrite(sendJson, 'inner', targetKey)) return;
    // 除了主循环/主人，其他子系统只能提交“内心更新请求”，不能直接改。
    const writeCheck = typeof requireCapability === 'function'
      ? requireCapability(principal, 'inner.write')
      : { ok: true };
    if (!writeCheck.ok) {
      if (action === 'request') {
        if (denyCapability(sendJson, principal, 'inner.request')) return;
        if (typeof addInnerRequest !== 'function') { sendJson({ ok: false, code: 'REQUEST_DISABLED', error: '更新请求服务未接好', hint: '重启桥接后重试' }, 503); return; }
        const changes = {
          emotions: body.emotions || {},
          feelings: body.feelings || {},
          plans: body.plans || [],
          addPlan: body.addPlan || null,
          removePlan: body.removePlan || null,
          removePlans: body.removePlans || [],
          // 心念只收「新增一条」的建议；改/删历史由主循环自己判断。
          thoughts: (Array.isArray(body.thoughts) ? body.thoughts : [])
            .map((item) => ({ text: String(item?.text ?? '').trim().slice(0, 300), pin: item?.pin === true }))
            .filter((item) => item.text)
            .slice(0, 20),
        };
        const result = addInnerRequest(chDir, { from: principal?.id || 'qq', kind: 'inner', changes, reason: body.reason });
        if (!result.ok) { sendJson(result, 400); return; }
        const finalRequest = await waitRequestResolution(chDir, result.request.id, body.waitMs);
        sendJson({
          ok: true,
          key: targetKey,
          requested: true,
          request: finalRequest ?? result.request,
          resolved: Boolean(finalRequest && finalRequest.status !== 'pending'),
          hint: finalRequest && finalRequest.status !== 'pending'
            ? `主循环已 ${finalRequest.status === 'applied' ? '应用' : '拒绝'}：${finalRequest.note || '无备注'}`
            : '已提交给主循环；等待超时，主循环稍后会处理',
        });
        return;
      }
      sendJson({
        ok: false, code: 'INNER_READONLY', error: '当前身份只能读内心活动，不能直接写',
        hint: '用 home_inner_state(action="request") 提交更新请求，由主循环决定是否应用',
      }, 403);
      return;
    }
    // P46-R3：心念单独走「锁内读改写」——宿主 console-chat-service.appendModelThought
    // 会在 tool/result 后写同一份 inner-state.json；桥接若在锁外读、锁外写，两边并发就会丢心念。
    // 只用同一个 withConfigLock(file)，不改变其它 action 的读写/备份/报错行为。
    if (action === 'add-thought') {
      const thoughtText = String(body.text ?? body.thoughts?.[0]?.text ?? '').trim();
      if (!thoughtText) {
        sendJson({ ok: false, code: 'THOUGHT_TEXT_REQUIRED', error: 'add-thought 缺少心念正文', hint: '用 text 传一句现在的想法（最多 300 字）' }, 400);
        return;
      }
      let locked;
      try {
        locked = withConfigLock(file, () => {
          let next = applyThoughtLimits(read(), thoughtCaps);
          next = addThought(next, { text: thoughtText, pin: body.pin === true }, Date.now(), thoughtCaps);
          const problem = innerSizeProblem(next) || scanPlans(next) || scanThoughts(next);
          if (problem) return { problem };
          try {
            backupBeforeWrite(file, { label: 'inner-state' });
          } catch (error) {
            return { failure: { ok: false, code: 'INNER_BACKUP', error: `写前备份内心活动失败：${String(error?.message ?? error)}`, hint: '检查角色目录/磁盘空间后重试；本次未写入' }, status: 500 };
          }
          try {
            atomicWriteJson(file, next);
          } catch (error) {
            return { failure: { ok: false, code: 'INNER_WRITE', error: `内心活动写入失败：${String(error?.message ?? error)}`, hint: '检查角色目录是否可写' }, status: 500 };
          }
          return { state: next };
        });
      } catch (error) {
        sendJson({ ok: false, code: 'INNER_WRITE', error: `内心活动写入失败：${String(error?.message ?? error)}`, hint: '稍后重试；本次未写入' }, 500);
        return;
      }
      if (locked.problem) { sendJson({ ...locked.problem }, 400); return; }
      if (locked.failure) { sendJson(locked.failure, locked.status); return; }
      state = locked.state;
      respondWrite({ touched: touchedInnerBlocks(action, body) });
      return;
    }
    let removed = 0;
    if (action === 'update') {
      for (const [id, patch] of Object.entries(body.emotions || {})) state = setEmotion(state, id, patch || {});
      for (const [id, value] of Object.entries(body.feelings || {})) state = setFeeling(state, id, value);
      const missing = [];
      for (const item of Array.isArray(body.plans) ? body.plans : []) {
        // 模型不能自己解锁/强制覆盖主人锁定的值，也不能伪造完成时间。
        const { id: _ignoredId, importanceLocked: _ignoredLock, force: _ignoredForce, completedAt: _ignoredDone, ...planPatch } = item ?? {};
        if (item?.id) {
          if (!findPlan(state, String(item.id))) { missing.push(String(item.id)); continue; }
          state = updatePlan(state, String(item.id), planPatch, Date.now(), { caps });
        } else {
          const layer = planPatch.layer || 'short';
          if (!String(planPatch.text ?? '').trim()) {
            sendJson({ ok: false, code: 'PLAN_TEXT_REQUIRED', error: '新增规划缺少正文', hint: 'plans 里每条新规划都要有 text' }, 400);
            return;
          }
          if (planPatch.status !== 'done' && countActivePlans(state, layer) >= caps[layer]) {
            sendJson({ ok: false, code: 'PLAN_LIMIT', error: `这个时间档进行中最多 ${caps[layer]} 条`, hint: '先完成或删除一些规划，再添加新的' }, 400);
            return;
          }
          state = addPlan(state, {
            layer, text: planPatch.text, source: 'model', note: planPatch.note,
            dueAt: planPatch.dueAt, durationDays: planPatch.durationDays, alarmAt: planPatch.alarmAt,
            importance: planPatch.importance,
          }, Date.now(), { caps });
        }
      }
      if (missing.length) {
        sendJson({ ok: false, code: 'PLAN_NOT_FOUND', error: `这些规划不存在或已被删除：${missing.slice(0, 8).join('、')}`, hint: '先 read 拿最新的规划 id，再 update' }, 400);
        return;
      }
      if (body.addEmotion) state = addCustomEmotion(state, { label: body.addEmotion.label, value: body.addEmotion.value });
      if (body.addFeeling) state = addCustomFeeling(state, { label: body.addFeeling.label, value: body.addFeeling.value });
      const removedIds = body.removePlan ? [body.removePlan] : (Array.isArray(body.removePlans) ? body.removePlans : []);
      const missingRemove = removedIds.map(String).filter((id) => !findPlan(state, id));
      if (missingRemove.length) {
        sendJson({ ok: false, code: 'PLAN_NOT_FOUND', error: `这些规划不存在或已被删除：${missingRemove.slice(0, 8).join('、')}`, hint: '先 read 拿最新的规划 id，再删除' }, 400);
        return;
      }
      for (const id of removedIds) state = removePlan(state, String(id));
    } else if (action === 'add-plan') {
      const layer = body.layer || 'short';
      const planText = String(body.text ?? '').trim();
      if (!planText) {
        sendJson({ ok: false, code: 'PLAN_TEXT_REQUIRED', error: 'add-plan 缺少规划正文', hint: '用 text 或 plans[0].text 传一句要做什么' }, 400);
        return;
      }
      if (body.status !== 'done' && countActivePlans(state, layer) >= caps[layer]) {
        sendJson({ ok: false, code: 'PLAN_LIMIT', error: `这个时间档进行中最多 ${caps[layer]} 条`, hint: '先完成或删除一些规划，再添加新的' }, 400);
        return;
      }
      state = addPlan(state, {
        layer, text: planText, source: 'model', note: body.note,
        dueAt: body.dueAt, durationDays: body.durationDays, alarmAt: body.alarmAt,
        importance: body.importance,
      }, Date.now(), { caps });
    } else if (action === 'remove-plan') {
      const ids = (Array.isArray(body.planIds) ? body.planIds : [body.planId || body.id]).map(String).filter(Boolean);
      if (!ids.length) { sendJson({ ok: false, code: 'PLAN_ID', error: '缺少要删除的规划 id', hint: '先用 read 拿 id，再 remove-plan' }, 400); return; }
      const missing = ids.filter((id) => !findPlan(state, id));
      if (missing.length) {
        sendJson({ ok: false, code: 'PLAN_NOT_FOUND', error: `这些规划不存在或已被删除：${missing.slice(0, 8).join('、')}`, hint: '先 read 拿最新的规划 id，再删除' }, 400);
        return;
      }
      for (const id of ids) state = removePlan(state, id);
      removed = ids.length;
    } else if (action === 'clear-completed') {
      const result = clearCompletedPlans(state, String(body.layer ?? ''), Date.now());
      state = result.state;
      removed = result.removed.length;
      if (!removed) { sendJson(receiptPayload({ changed: false, removed: 0 })); return; }
    } else if (action === 'add-thought') {
      // 已在上面锁内处理；走到这里说明分支被改坏了，不静默写盘。
      sendJson({ ok: false, code: 'INNER_ACTION', error: 'add-thought 应走锁内写路径', hint: '重启桥接后重试' }, 500);
      return;
    } else if (action === 'update-thought') {
      const thoughtId = String(body.id ?? '').trim();
      if (!thoughtId) {
        sendJson({ ok: false, code: 'THOUGHT_ID', error: 'update-thought 缺少心念 id', hint: '先用 read 拿最新 id' }, 400);
        return;
      }
      if (!findThought(state, thoughtId)) {
        sendJson({ ok: false, code: 'THOUGHT_NOT_FOUND', error: '这条心念不存在或已被删除', hint: '刷新后再 read 一次拿最新 id' }, 404);
        return;
      }
      state = updateThought(state, thoughtId, {
        text: body.text,
        pin: typeof body.pin === 'boolean' ? body.pin : undefined,
      }, Date.now(), thoughtCaps);
    } else if (action === 'remove-thought') {
      const rawThoughtIds = Array.isArray(body.thoughtIds) ? body.thoughtIds : [body.thoughtId ?? body.id];
      const ids = rawThoughtIds.map((id) => String(id ?? '').trim()).filter(Boolean);
      if (!ids.length) {
        sendJson({ ok: false, code: 'THOUGHT_ID', error: 'remove-thought 缺少要删除的心念 id', hint: '先用 read 拿 id，再 remove-thought' }, 400);
        return;
      }
      const missingThought = ids.filter((id) => !findThought(state, id));
      if (missingThought.length) {
        sendJson({ ok: false, code: 'THOUGHT_NOT_FOUND', error: `这些心念不存在或已被删除：${missingThought.slice(0, 8).join('、')}`, hint: '先 read 拿最新 id' }, 400);
        return;
      }
      const beforeCount = state.thoughts.pinned.length + state.thoughts.stream.length;
      state = removeThought(state, ids, Date.now());
      removed = beforeCount - state.thoughts.pinned.length - state.thoughts.stream.length;
    } else {
      sendJson({ ok: false, code: 'INNER_ACTION', error: `未知 action：${action}`, hint: '支持 update / add-plan / remove-plan / clear-completed / add-thought / update-thought / remove-thought' }, 400);
      return;
    }
    const problem = innerSizeProblem(state) || scanPlans(state) || scanThoughts(state);
    if (problem) { sendJson({ ...problem }, 400); return; }
    try {
      backupBeforeWrite(file, { label: 'inner-state' });
    } catch (error) {
      sendJson({ ok: false, code: 'INNER_BACKUP', error: `写前备份内心活动失败：${String(error?.message ?? error)}`, hint: '检查角色目录/磁盘空间后重试；本次未写入' }, 500);
      return;
    }
    try {
      atomicWriteJson(file, state);
    } catch (error) {
      sendJson({ ok: false, code: 'INNER_WRITE', error: `内心活动写入失败：${String(error?.message ?? error)}`, hint: '检查角色目录是否可写' }, 500);
      return;
    }
    const touched = touchedInnerBlocks(action, body);
    respondWrite({ removed, touched });
  }

  const SKILL_ADMIN_ACTIONS = new Set(['requests', 'approve', 'reject', 'set-enabled', 'readers', 'shelf', 'report-owner']);

  function skillChannelOf(targetKey) {
    // P75-R6 / D5-BP74-06：未识别/畸形 key 得到 'unknown'，canReadSkill 判不可见（list/search 空，read/run 404）。
    return channelFromKey(targetKey, String(getCfg()?.ownerQQ ?? '').trim());
  }

  function skillIndexEntry(entry) {
    return {
      no: entry.no,
      id: entry.id,
      title: entry.title,
      summary: entry.summary,
      whenToUse: entry.whenToUse || '',
      tags: entry.tags,
      readers: entry.readers,
      kind: entry.kind,
      text: entry.text === true,
      program: entry.program === true,
      permissions: Number(entry.permissions) || 0,
      enabled: entry.enabled === true,
      useCount: Number(entry.useCount) || 0,
    };
  }

  function skillTagList(raw) {
    if (Array.isArray(raw)) return raw.flatMap((item) => String(item ?? '').split(/[，,]/)).map((item) => item.trim()).filter(Boolean);
    return String(raw ?? '').split(/[，,]/).map((item) => item.trim()).filter(Boolean);
  }

  function skillResultsFor(chDir, principal, targetKey) {
    const isMain = principal?.id === 'main';
    const seen = readSkillRequestSeen(chDir);
    return resolvedSkillRequests(listCommands(chDir), { key: targetKey, all: isMain, limit: 8 })
      .map((command) => ({
        commandId: command.id,
        line: skillRequestResultLine(command),
        seen: isMain ? true : isSkillRequestSeen(seen, targetKey, command.id),
      }))
      .filter((item) => item.line);
  }

  function skillPendingFor(chDir, principal) {
    if (principal?.id !== 'main') return [];
    return pendingSkillRequests(listCommands(chDir, { state: 'planned' }));
  }

  /** 本会话书单：只返回书单里、且当前入口有权限的索引条目；书单空时回退到最近常用的 10 条。 */
  function skillShelfFor(chDir, channel) {
    const index = readSkillsIndex(chDir);
    const shelves = readSkillShelves(path.join(chDir, 'skills'));
    const shelfChannel = shelfChannelFor(channel);
    const permitted = index.entries.filter((entry) => canReadSkill(entry, channel));
    const fromShelf = (shelves.shelves[shelfChannel] || [])
      .map((no) => permitted.find((entry) => entry.no === no))
      .filter(Boolean);
    if (fromShelf.length) return { index, entries: fromShelf, seeded: true, totalVisible: permitted.length, shelfChannel };
    return {
      index,
      entries: permitted
        .slice()
        .sort((a, b) => (Number(b.useCount) || 0) - (Number(a.useCount) || 0) || (Number(a.no) || 0) - (Number(b.no) || 0))
        .slice(0, 10),
      seeded: false,
      totalVisible: permitted.length,
      shelfChannel,
    };
  }

  function skillRefOf(body, url) {
    return String(
      (url && url.searchParams.get('ref'))
      || (url && url.searchParams.get('id'))
      || (url && url.searchParams.get('no'))
      || body.ref || body.id || body.no || body.skillId || '',
    ).trim();
  }

  async function skills(req, res, url, sendJson) {
    const ctx = await prepare(req, url, sendJson);
    if (!ctx) return;
    const { targetKey, body, chDir, principal, characterId } = ctx;
    if (!v2ToolEnabled('skills')) { sendJson({ ok: false, code: 'SKILL_DISABLED', error: '工具未启用：home_skill', hint: '到设置页打开技巧工具' }, 403); return; }
    const principalId = principal?.id || 'qq';
    const isMain = principalId === 'main';
    const channel = skillChannelOf(targetKey);
    const action = String((req.method === 'GET' ? url.searchParams.get('action') : body.action) || '').trim();
    const effectiveAction = action || (req.method === 'GET'
      ? (skillRefOf(body, url) ? 'read' : (url.searchParams.get('q') || url.searchParams.get('tags') ? 'search' : 'list'))
      : 'write');

    if (SKILL_ADMIN_ACTIONS.has(effectiveAction)) {
      if (denyCapability(sendJson, principal, 'skill.manage')) return;
    } else if (principal && denyCapability(sendJson, principal, isMain || principalId === 'work' ? 'skill.read.all' : 'skill.read.scoped')) {
      return;
    }

    if (effectiveAction === 'list') {
      const shelf = skillShelfFor(chDir, channel);
      const results = skillResultsFor(chDir, principal, targetKey);
      const pending = skillPendingFor(chDir, principal);
      const unseenResults = results.filter((item) => !item.seen).length;
      const pointer = renderSkillPointer({
        canRequest: ['qq', 'bili', 'work', 'paint'].includes(principalId),
        isAdmin: isMain,
        pendingRequests: pending.length,
        pendingResults: unseenResults,
      });
      sendJson({
        ok: true, key: targetKey, principal: principalId, channel, shelfChannel: shelf.shelfChannel,
        seeded: shelf.seeded, totalVisible: shelf.totalVisible,
        // P58-R6：技巧是角色私有；跨角色共享/复制只留接口，当前版本 list 明确说 shared:false。
        shared: false,
        entries: shelf.entries.map(skillIndexEntry),
        results, pending: pending.length, pointer,
        hint: shelf.entries.length ? '' : '这条书单还是空的；用 search 找，或让主循环/主人往书单里加。',
      });
      return;
    }

    if (effectiveAction === 'search') {
      const q = String((req.method === 'GET' ? url.searchParams.get('q') : body.q) || '');
      const rawTags = req.method === 'GET' ? url.searchParams.getAll('tags') : body.tags;
      const tags = skillTagList(rawTags);
      const limit = Math.max(1, Math.min(50, Math.round(Number((req.method === 'GET' ? url.searchParams.get('limit') : body.limit) || 20))));
      const index = readSkillsIndex(chDir);
      const entries = searchSkills(index.entries, { q, tags, channel, limit });
      sendJson({
        ok: true, key: targetKey, principal: principalId, channel, q, tags,
        entries: entries.map((entry) => ({ ...skillIndexEntry(entry), score: entry.score })),
      });
      return;
    }

    if (effectiveAction === 'read') {
      const ref = skillRefOf(body, url);
      if (!ref) { sendJson({ ok: false, code: 'SKILL_REF', error: '缺少 id 或书号', hint: '先 list 看书号' }, 400); return; }
      const index = readSkillsIndex(chDir);
      const meta = findSkillEntry(index, ref);
      // 不可见 = 不存在：不泄露“这条存在但你没权限”。
      if (!meta || !canReadSkill(meta, channel)) {
        sendJson({ ok: false, code: 'SKILL_NOT_FOUND', error: '技巧不存在', hint: '先 list 或 search 看当前可用的技巧' }, 404);
        return;
      }
      const entry = readSkill(chDir, meta.id, { count: true });
      if (!entry) { sendJson({ ok: false, code: 'SKILL_NOT_FOUND', error: '技巧不存在', hint: '刷新列表后重试' }, 404); return; }
      // P74-R3：技巧属外围公开（已授权/适用才可见，由 skill-permissions 判适用）；再经 policy 确认读者并过真空扫描。
      const skillReader = resolveMemoryReader(principal, targetKey);
      if (!skillReader || !recordVisibleTo(skillReader, 'outer:public', { currentKey: targetKey, mode: 'on-demand' })) {
        sendJson({ ok: false, code: 'SKILL_NOT_FOUND', error: '技巧不存在', hint: '先 list 或 search 看当前可用的技巧' }, 404);
        return;
      }
      if (hasVacuumSecret(JSON.stringify(entry))) {
        sendJson({ ok: false, code: 'SKILL_VACUUM', error: '技巧内容含不可进模型的真空项，已拦截', hint: '请主人检查技巧文件' }, 403);
        return;
      }
      sendJson({ ok: true, key: targetKey, principal: principalId, channel, entry });
      return;
    }

    if (effectiveAction === 'results') {
      const results = skillResultsFor(chDir, principal, targetKey);
      let marked = 0;
      if (principalId !== 'main' && principal) {
        const ids = results.filter((item) => !item.seen).map((item) => item.commandId);
        if (ids.length) {
          try { markSkillRequestSeen(chDir, targetKey, ids); marked = ids.length; } catch {}
        }
      }
      sendJson({ ok: true, key: targetKey, principal: principalId, results, marked });
      return;
    }

    if (effectiveAction === 'run') {
      if (!guardWrite(sendJson, 'skill', targetKey)) return;
      const ref = skillRefOf(body, url);
      const index = readSkillsIndex(chDir);
      const meta = findSkillEntry(index, ref);
      if (!meta || !canReadSkill(meta, channel)) { sendJson({ ok: false, code: 'SKILL_NOT_FOUND', error: '技巧不存在', hint: '先 list 看可用技巧' }, 404); return; }
      const skill = readSkill(chDir, meta.id, { count: false });
      if (!skill) { sendJson({ ok: false, code: 'SKILL_NOT_FOUND', error: '技巧不存在', hint: '先 list 看可用技巧' }, 404); return; }
      if (!skill.program) { sendJson({ ok: false, code: 'SKILL_NOT_PROGRAM', error: '这条技巧没有程序层', hint: '直接 read 文本层使用' }, 400); return; }
      if (getCfg()?.characterHome?.skills?.programsEnabled !== true) {
        sendJson({ ok: false, code: 'SKILL_PROGRAM_GLOBAL_OFF', error: '主人还没打开程序技巧总开关', hint: '让主人在「技巧」页详细设置里打开' }, 403);
        return;
      }
      if (!skill.enabled || skill.permissions < 1) {
        sendJson({ ok: false, code: 'SKILL_PROGRAM_DISABLED', error: '这条程序技巧还是草稿，未启用', hint: '让主循环批准或主人在「技巧」页启用' }, 403);
        return;
      }
      if (skill.permissions > 1) {
        sendJson({ ok: false, code: 'SKILL_PERMISSION_PENDING', error: `程序权限级别 ${skill.permissions} 还没接入执行器`, hint: '目前只执行纯计算（1 级）；读工作区/联网留给以后' }, 403);
        return;
      }
      const result = await runSkillCode({ code: skill.code, input: body.input && typeof body.input === 'object' ? body.input : {} });
      if (result.ok) {
        try { readSkill(chDir, meta.id, { count: true }); } catch {}
        sendJson({ ok: true, key: targetKey, id: meta.id, output: result.output, logs: result.logs || '' });
      } else {
        sendJson({ ok: false, code: result.code || 'SKILL_RUN_ERROR', error: result.error, hint: '检查输入/代码；程序不能发消息、联网或读写文件' }, 400);
      }
      return;
    }

    if (effectiveAction === 'write') {
      if (!isMain) {
        sendJson({ ok: false, code: 'SKILL_REQUEST_REQUIRED', error: '子系统不能直接写技巧', hint: '用 home_skill(request) 提交申请，等主循环审' }, 403);
        return;
      }
      if (denyCapability(sendJson, principal, 'skill.write')) return;
      if (!guardWrite(sendJson, 'skill', targetKey)) return;
      const problem = scanSkillText({ ...body, body: [body.body, body.code].filter(Boolean).join('\n\n') });
      if (problem) { sendJson({ ...problem }, 400); return; }
      const sensitive = inspectSkillPayload({ ...body, body: [body.body, body.code].filter(Boolean).join('\n\n') });
      if (!sensitive.ok) { sendJson({ ...describeSkillProblems(sensitive.problems) }, 400); return; }
      const skillId = sanitizeSkillId(body.id || body.title);
      try {
        backupBeforeWrite(path.join(chDir, 'skills', 'index.json'), { label: 'skills-index' });
        backupBeforeWrite(path.join(chDir, 'skills', body.kind === 'program' ? path.join(skillId, 'main.js') : `${skillId}.md`), { label: `skill-${skillId}` });
      } catch (error) {
        sendJson({ ok: false, code: 'SKILL_BACKUP', error: `写前备份技巧失败：${String(error?.message ?? error)}`, hint: '检查角色目录/磁盘空间后重试；本次未写入' }, 500);
        return;
      }
      try {
        const result = saveSkill(chDir, {
          ...body,
          source: 'model',
          createdBy: 'main',
          approvedBy: 'main',
          enabled: body.enabled === true,
        });
        sendJson({ ok: true, key: targetKey, entry: result.entry, highRisk: Boolean(result.entry.program) });
      } catch (error) {
        if (error?.code === 'SKILL_SENSITIVE') { sendJson({ ...describeSkillProblems(error.problems) }, 400); return; }
        sendJson({ ok: false, code: 'SKILL_WRITE', error: `技巧保存失败：${String(error?.message ?? error)}`, hint: '检查角色目录是否可写' }, 500);
      }
      return;
    }

    if (effectiveAction === 'request') {
      if (isMain) {
        sendJson({ ok: false, code: 'SKILL_REQUEST_MAIN', error: '主循环请直接 write', hint: '用 home_skill(write) 建/改，再设读者' }, 400);
        return;
      }
      if (denyCapability(sendJson, principal, 'skill.request')) return;
      if (!guardWrite(sendJson, 'skill', targetKey)) return;
      const built = buildSkillRequestPayload(body, { requester: principalId, requesterKey: targetKey });
      if (!built.ok) { sendJson(built, 400); return; }
      const goal = `【技巧申请】${built.payload.title}`;
      const created = createCommand(chDir, {
        target: 'main', kind: 'ask', goal, question: goal, payload: built.payload,
      }, { by: principalId, characterId });
      if (!created.ok) { sendJson(created, created.status || 400); return; }
      const dispatched = dispatchCommand(chDir, created.command.id, { by: principalId, note: 'skill request' });
      if (!dispatched.ok) {
        cancelCommand(chDir, created.command.id, { by: principalId, note: 'skill request dispatch failed' });
        sendJson(dispatched, dispatched.status || 400);
        return;
      }
      sendJson({
        ok: true, key: targetKey, commandId: dispatched.command.id, request: built.payload,
        hint: '已交给主循环审；结果会出现在你下次唤醒的技巧入口里（home_skill(results) 也能看）。',
      });
      return;
    }

    if (effectiveAction === 'requests') {
      const pending = skillPendingFor(chDir, principal);
      sendJson({
        ok: true, count: pending.length,
        requests: pending.map(({ command, request }) => ({ commandId: command.id, request })),
      });
      return;
    }

    if (effectiveAction === 'approve') {
      const commandId = String(body.commandId || body.id || '').trim();
      const command = readCommands(chDir).items.find((item) => item.id === commandId);
      if (!command) { sendJson({ ok: false, code: 'SKILL_REQUEST_NOT_FOUND', error: '申请不存在' }, 404); return; }
      const request = skillRequestOfCommand(command);
      if (!request) { sendJson({ ok: false, code: 'SKILL_REQUEST_KIND', error: '这条命令不是技巧申请' }, 400); return; }
      if (command.state !== 'planned') { sendJson({ ok: false, code: 'SKILL_REQUEST_DONE', error: `申请已经是 ${command.state}` }, 409); return; }
      const readers = body.readers !== undefined ? body.readers : request.readers;
      const nextCode = body.code !== undefined ? body.code : (request.code ?? '');
      const merged = {
        id: body.id || body.skillId || undefined,
        title: body.title !== undefined ? body.title : request.title,
        summary: body.summary !== undefined ? body.summary : request.summary,
        whenToUse: body.whenToUse !== undefined ? body.whenToUse : request.whenToUse,
        tags: body.tags !== undefined ? body.tags : request.tags,
        body: body.body !== undefined ? body.body : (request.body ?? ''),
        code: nextCode,
        inputExample: body.inputExample !== undefined ? body.inputExample : request.inputExample,
        readers,
        permissions: body.permissions !== undefined ? body.permissions : request.permissions,
        source: 'model',
        createdBy: request.requester,
        approvedBy: 'main',
        // P27：批准带程序层的申请默认启用 1 级纯计算；body.enabled=false 可只存草稿。
        enabled: Boolean(nextCode) && body.enabled !== false,
      };
      const problem = scanSkillText({ ...merged, body: [merged.body, merged.code].filter(Boolean).join('\n\n') });
      if (problem) { sendJson({ ...problem }, 400); return; }
      const sensitive = inspectSkillPayload(merged);
      if (!sensitive.ok) { sendJson({ ...describeSkillProblems(sensitive.problems) }, 400); return; }
      let result;
      try {
        result = saveSkill(chDir, merged);
      } catch (error) {
        if (error?.code === 'SKILL_SENSITIVE') { sendJson({ ...describeSkillProblems(error.problems) }, 400); return; }
        sendJson({ ok: false, code: 'SKILL_WRITE', error: `批准失败：${String(error?.message ?? error)}`, hint: '检查角色目录是否可写' }, 500);
        return;
      }
      const no = formatSkillNo(result.entry.no);
      const answered = answerCommand(chDir, commandId, { answer: `已收进 ${no}`, by: 'main' });
      sendJson({
        ok: true, commandId, entry: result.entry, answered: answered.ok,
        highRisk: Boolean(result.entry.program),
        hint: result.entry.program
          ? '这是高风险（带程序层）技巧：请调用 home_skill_admin(report-owner, no=…) 私聊向主人汇报。'
          : (answered.ok ? '已通过，申请方下次醒来会看到结果。' : '技巧已保存，但回写申请失败；请用 home_command(answer) 补一次。'),
      });
      return;
    }

    if (effectiveAction === 'reject') {
      const commandId = String(body.commandId || body.id || '').trim();
      const reason = String(body.reason || body.note || '').trim() || '主循环没通过';
      const answered = answerCommand(chDir, commandId, { answer: `未通过：${reason}`, by: 'main' });
      if (!answered.ok) { sendJson(answered, answered.status || 400); return; }
      sendJson({ ok: true, commandId, answered: true, hint: '已拒绝；申请方下次醒来会看到理由。' });
      return;
    }

    if (effectiveAction === 'set-enabled') {
      const ref = skillRefOf(body, url);
      const result = setSkillEnabled(chDir, ref, body.enabled === true);
      if (!result.ok) { sendJson(result, 400); return; }
      sendJson({ ok: true, entry: result.entry });
      return;
    }

    if (effectiveAction === 'readers') {
      const ref = skillRefOf(body, url);
      const result = setSkillReaders(chDir, ref, body.readers);
      if (!result.ok) { sendJson(result, 404); return; }
      sendJson({ ok: true, entry: result.entry });
      return;
    }

    if (effectiveAction === 'shelf') {
      const shelfChannel = String(body.channel || '').trim();
      const no = Math.round(Number(body.no) || 0);
      const op = String(body.op || 'add').trim();
      const shelfDir = path.join(chDir, 'skills');
      const current = readSkillShelves(shelfDir);
      let next;
      if (op === 'add') next = addToShelf(current, shelfChannel, no);
      else if (op === 'remove') next = removeFromShelf(current, shelfChannel, no);
      else if (op === 'move') next = moveInShelf(current, shelfChannel, no, Number(body.direction) || 0);
      else { sendJson({ ok: false, code: 'SKILL_SHELF_OP', error: 'op 只支持 add/remove/move' }, 400); return; }
      if (!next.ok) { sendJson(next, 400); return; }
      const written = writeSkillShelves(shelfDir, next.data);
      sendJson({ ok: true, channel: shelfChannel, shelves: written.shelves });
      return;
    }

    if (effectiveAction === 'report-owner') {
      const ref = skillRefOf(body, url);
      const index = readSkillsIndex(chDir);
      const entry = findSkillEntry(index, ref);
      if (!entry) { sendJson({ ok: false, code: 'SKILL_NOT_FOUND', error: '技巧不存在' }, 404); return; }
      const ownerQQ = String(getCfg()?.ownerQQ ?? '').trim();
      if (!ownerQQ) { sendJson({ ok: false, code: 'OWNER_QQ_MISSING', error: '未配置管理员 QQ（ownerQQ）', hint: '先到设置页填写管理员 QQ' }, 400); return; }
      if (typeof sendPrivate !== 'function') { sendJson({ ok: false, code: 'SKILL_REPORT_SEND_DISABLED', error: '桥接没有接私聊发送通道', hint: '重启桥接后重试' }, 503); return; }
      const no = formatSkillNo(entry.no);
      const note = String(body.note || '').trim();
      const text = `【技巧汇报】${no} ${entry.title}`
        + (entry.program ? '（带程序层）' : '')
        + (note ? `\n${note.slice(0, 300)}` : '\n主循环已通过这条技巧，向你汇报一声。');
      let sent;
      try {
        sent = await sendPrivate(`private:${ownerQQ}`, text);
      } catch (error) {
        sent = { ok: false, error: String(error?.message ?? error) };
      }
      if (sent && sent.ok === false) { sendJson({ ok: false, code: 'SKILL_REPORT_SEND', error: `私聊主人失败：${sent.error || '未知原因'}`, hint: '确认 QQ 桥接/机器人在线后重试' }, 502); return; }
      const report = appendSkillReport(chDir, { by: 'main', skillNo: no, title: entry.title, commandId: String(body.commandId || ''), note });
      try {
        appendSecurityEvent(securityStateDir, {
          action: 'skill-high-risk-report',
          note: `${no} ${entry.title}`.slice(0, 120),
          meta: { skillNo: no, skillId: entry.id, commandId: String(body.commandId || '') },
        });
      } catch {}
      sendJson({ ok: true, sent: true, report: report.entry });
      return;
    }

    sendJson({ ok: false, code: 'SKILL_ACTION', error: `未知操作：${effectiveAction}`, hint: '支持 list / search / read / results / write / request / run / requests / approve / reject / set-enabled / readers / shelf / report-owner' }, 400);
  }

  /**
   * P74-R3：数字生命卡/归档索引也按策略读者过滤（先读归档 payload 的原始 scope/round key，再走 policy；
   * 含真空项（密钥等）的条目整条不进响应；stats 只给计数）。
   */
  function archiveVisibleFor(chDir, memoryKey, items, policy = {}) {
    const out = [];
    for (const item of Array.isArray(items) ? items : []) {
      let payload = null;
      try { payload = readDigitalLifeEntry(chDir, item?.id); } catch { payload = null; }
      const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
      const record = data.round && typeof data.round === 'object' ? data.round : (data.entry && typeof data.entry === 'object' ? data.entry : data);
      let allowed = false;
      if (item?.layer === 'short' && record && typeof record === 'object' && record.key) {
        allowed = roundVisibleForKey(record, null, memoryKey, { mode: policy.mode, reader: policy.reader });
      } else if (record && typeof record === 'object') {
        allowed = canSeeScope(record.scope ?? '', memoryKey, { mode: policy.mode, reader: policy.reader, writer: record.subsystem });
      }
      if (!allowed) continue;
      if (hasVacuumSecret(JSON.stringify(item)) || (payload && hasVacuumSecret(JSON.stringify(payload)))) continue;
      out.push(stripVacuumSecrets(item));
    }
    return out;
  }

  async function memoryDeep(req, res, url, sendJson) {
    const ctx = await prepare(req, url, sendJson);
    if (!ctx) return;
    const { targetKey, body, chDir, principal, characterId, characterName } = ctx;
    if (principal?.id === 'wechat' && principal.kind !== 'wechat-session') {
      sendJson({ ok: false, code: 'WECHAT_SESSION_TOKEN_REQUIRED', error: '微信面的记忆工具要用【会话令牌】', hint: 'home_memory_deep 的 token 参数请传当前微信会话令牌（不是角色令牌）；key 传本会话 key' }, 403);
      return;
    }
    if (!v2ToolEnabled('deepMemory')) { sendJson({ ok: false, code: 'MEMORY_DISABLED', error: '工具未启用：home_memory_deep', hint: '到设置页打开深度记忆工具' }, 403); return; }
    const readCap = principal?.id === 'main' || principal?.id === 'work' ? 'memory.read.all' : 'memory.read.scoped';
    if (principal && denyCapability(sendJson, principal, req.method === 'GET' ? readCap : 'memory.write')) return;
    // 主循环/工作看全部 scope；QQ 按会话；B站 按 bili。
    const memoryKey = effectiveMemoryKey(targetKey, principal);
    const memoryOwnerQQ = String(getCfg()?.ownerQQ ?? '').trim();
    // P46：工作面不读控制台桶（工作仍是 memory.read.all；只是不能看 console）。
    const excludeKeys = principal?.id === 'work' ? ['console'] : [];
    // P74-R3：唯一策略读者 + 访问模式。主循环现有入口走 on-demand；其他人（含主人 QQ/微信私聊）default 本会话；
    // 管理员按需查询/申请审批在 R4。未知读者 fail-closed。
    // P74-R4：主人本人管理员私聊（QQ ownerQQ / 微信 wechat.ownerId 或唯一管理员迁移）按需直查全部非真空；
    // 其他管理员账号/普通会话仍走普通读者 default（只本会话）。主人身份判定在 ownerReaderForKey + src/wechat/owner.js。
    const cfgNow = getCfg() || {};
    const ownerQQNow = String(cfgNow.ownerQQ ?? '').trim();
    const ownerWechatNow = wechatOwnerId(cfgNow);
    const adminReader = (principal && (principal.id === 'qq' || principal.id === 'wechat'))
      ? ownerReaderForKey(memoryKey, { ownerQQ: ownerQQNow, wechatOwnerId: ownerWechatNow })
      : '';
    const memoryReader = adminReader || resolveMemoryReader(principal, memoryKey);
    // R4：home_memory_deep 的读取一律按 on-demand 调 policy。对普通 QQ/微信/子系统读者，accessRoute 只有
    // outer.public（公开知识/公开角色卡/已授权技巧）是 on-demand；私聊/群/内围/别的会话仍是 approved-once/never，不会放开。
    const privilegedReader = memoryReader === 'main' || memoryReader === 'owner-qq-private' || memoryReader === 'owner-wechat-private';
    const accessMode = 'on-demand';
    const policyOpts = { mode: accessMode, reader: memoryReader };
    if (req.method === 'GET') {
      if (!memoryReader) {
        sendJson({ ok: false, code: 'MEMORY_READER', error: '未知的记忆读者', hint: '只认当前角色已登记的会话/子系统读者' }, 403);
        return;
      }
      const layer = String(url.searchParams.get('layer') || 'short');
      const q = String(url.searchParams.get('q') || '').trim();
      const id = String(url.searchParams.get('id') || '').trim();
      // P74-R4：master on-demand read audit summary — only reader/layer/flag metadata; never query/body/token.
      if (privilegedReader) {
        try {
          appendSecurityEvent(securityStateDir, {
            action: 'memory-on-demand-read',
            note: `${memoryReader} layer=${layer}`,
            meta: { reader: memoryReader, principal: String(principal?.id || ''), layer, hasId: Boolean(id), hasQuery: Boolean(q) },
          });
        } catch {}
      }
      if (layer === 'grant') {
        const grantId = String(url.searchParams.get('grantId') || id || '').trim();
        if (!grantId) { sendJson({ ok: false, code: 'GRANT_ID', error: '缺少 grantId', hint: '用清单里的 g-... id' }, 400); return; }
        const result = consumeMemoryGrant(chDir, grantId, memoryKey);
        if (!result.ok) {
          const status = result.code === 'GRANT_SCOPE' ? 403 : result.code === 'GRANT_NOT_FOUND' ? 404 : 410;
          sendJson(result, status);
          return;
        }
        // 真空拦截：旧授权里若夹带密钥/令牌等真空项，不进模型输出（R4 会重做整套一次性授权）。
        if (hasVacuumSecret(JSON.stringify(result))) {
          sendJson({ ok: false, code: 'GRANT_VACUUM', error: '授权内容含不可进模型的真空项，已拦截', hint: '让主人重新批准一次干净的结果' }, 403);
          return;
        }
        sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, ...result });
        return;
      }
      if (layer === 'checklist') {
        // 清单也由角色主动读：只返回标题/时间/场景/清晰度/id，不返回任何正文。
        const adminPrivate = memoryReader === 'owner-qq-private' || memoryReader === 'owner-wechat-private';
        const mode = adminPrivate
          ? (memoryReader === 'owner-wechat-private' ? 'wechat' : 'qq')
          : memoryReader === 'main' || memoryReader === 'work' || memoryReader === 'paint'
          ? 'all'
          : memoryReader === 'bili' ? 'bili' : memoryReader.startsWith('wechat') ? 'wechat' : 'qq';
        const platform = adminPrivate
          ? (memoryReader === 'owner-wechat-private' ? 'wechat' : 'qq')
          : memoryReader === 'main' ? 'main'
          : memoryReader === 'work' ? 'work'
            : memoryReader === 'bili' ? 'bili'
              : memoryReader === 'paint' ? 'paint'
                : memoryReader.startsWith('wechat') ? 'wechat' : 'qq';
        const text = renderMemoryChecklist(chDir, {
          key: memoryKey, platform, mode, ownerQQ: memoryOwnerQQ, excludeKeys, now: Date.now(),
          readMode: privilegedReader ? 'on-demand' : 'default', reader: memoryReader,
        });
        sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, checklist: text, chars: text.length });
        return;
      }
      if (layer === 'short' || layer === 'transient') {
        const roundId = String(url.searchParams.get('roundId') || url.searchParams.get('round') || '').trim();
        const messageId = String(url.searchParams.get('messageId') || url.searchParams.get('message') || '').trim();
        const wantFull = ['1', 'true', 'yes'].includes(String(url.searchParams.get('full') || '').toLowerCase());
        const now = Date.now();
        if (roundId) {
          const found = readShortTermRound(chDir, roundId, { now });
          if (!found || !roundVisibleForKey(found, principal, memoryKey, { ownerQQ: memoryOwnerQQ, excludeKeys, mode: accessMode, reader: memoryReader })) {
            sendJson({ ok: false, code: 'MEMORY_ROUND', error: '短时轮次不存在', hint: '先读 short 看当前会话的轮次' }, 404);
            return;
          }
          // 真空过滤（读盘后立即过滤）：含密钥/令牌的消息不进响应 JSON。
          const round = { ...found, messages: (found.messages ?? []).filter((item) => !hasVacuumSecret(item?.text)) };
          if (!(round.messages ?? []).length) {
            sendJson({ ok: false, code: 'MEMORY_ROUND', error: '短时轮次不存在', hint: '先读 short 看当前会话的轮次' }, 404);
            return;
          }
          const message = messageId ? (round.messages ?? []).find((item) => String(item.id) === messageId) : null;
          if (messageId && !message) { sendJson({ ok: false, code: 'MEMORY_MESSAGE', error: '这条消息不在该轮次里', hint: '检查 messageId' }, 404); return; }
          const clarity = getMemoryClarity(chDir, { layer: 'short', id: round.id, since: round.startedAt, now });
          if (wantFull) {
            const read = markMemoryRead(chDir, { layer: 'short', id: round.id, since: round.startedAt, now });
            sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, round, message, full: true, clarity: read.value ?? clarity });
            return;
          }
          const previewRound = {
            ...round,
            messages: (round.messages ?? []).map((item) => {
              const text = String(item.text ?? '');
              return { ...item, text: text.slice(0, 300), fullTextAvailable: text.length > 300 };
            }),
          };
          const previewMessage = message ? {
            ...message,
            text: String(message.text ?? '').slice(0, 300),
            fullTextAvailable: String(message.text ?? '').length > 300,
          } : null;
          sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, round: previewRound, message: previewMessage, full: false, clarity });
          return;
        }
        const recordLimit = Math.max(1, Math.min(100, Math.round(Number(url.searchParams.get('limit')) || 40)));
        const keys = shortKeysFor(principal, memoryKey, { ownerQQ: memoryOwnerQQ });
        // 主循环/主人管理员私聊的 on-demand 读全部短时后由 policy 过滤（只剔真空）；其他读者只读自己的桶。
        let records = privilegedReader
          ? readShortTerm(chDir, { limit: recordLimit })
          : keys.length
            ? keys.flatMap((k) => readShortTerm(chDir, { key: k, limit: recordLimit }))
              .sort((a, b) => String(a.at).localeCompare(String(b.at)))
            : [];
        if (excludeKeys.length) records = records.filter((item) => !excludeKeys.includes(String(item?.key ?? '')));
        records = records.filter((item) => !hasVacuumSecret(item?.text));
        const titles = readShortTermTitles(chDir).entries ?? {};
        // P39-R2：轮次目录只给元数据，不再把每条正文重复一遍；正文看 records 或 roundId+full。
        const configFull = (() => {
          try { return getCfg()?.context?.toolResultDetail === 'full'; } catch { return false; }
        })();
        const fullList = wantFull || configFull;
        // P52-R9：短时也支持 q（复用现有 searchShortTermRounds；标题/场景/参与人/正文都参与）。
        const matchedRounds = q
          ? searchShortTermRounds(
            groupShortTermRounds(records, { gapMinutes: 30, limit: 0 })
              .filter((round) => roundVisibleForKey(round, principal, memoryKey, { ownerQQ: memoryOwnerQQ, excludeKeys, mode: accessMode, reader: memoryReader })),
            q,
          )
          : groupShortTermRounds(records, { gapMinutes: 30, limit: 0 })
            .filter((round) => roundVisibleForKey(round, principal, memoryKey, { ownerQQ: memoryOwnerQQ, excludeKeys, mode: accessMode, reader: memoryReader }));
        const rounds = matchedRounds
          .map((round) => {
            const value = getMemoryClarity(chDir, { layer: 'short', id: round.id, since: round.startedAt, now });
            const first = Array.isArray(round.messages) ? round.messages[0] : null;
            return {
              id: round.id,
              key: round.key,
              kind: round.kind,
              scene: round.scene,
              startedAt: round.startedAt,
              endedAt: round.endedAt,
              title: titles[round.id]?.title || '',
              titleSource: titles[round.id]?.source || '',
              messageCount: Number(round.messageCount) || 0,
              charCount: Number(round.charCount) || 0,
              participants: Array.isArray(round.participants) ? round.participants : [],
              preview: String(first?.text ?? '').slice(0, 80),
              clarity: value,
              unnamed: !titles[round.id]?.title,
              ...(fullList ? { messages: Array.isArray(round.messages) ? round.messages : [] } : {}),
            };
          });
        sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, records, rounds, titles, ...(q ? { q } : {}) });
        return;
      }
      if (layer === 'long-index') {
        const index = readLongTermIndex(chDir);
        sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, index: { ...index, entries: filterMemoryIndexByKey(index.entries, memoryKey, policyOpts).filter((entry) => !hasVacuumSecret(`${entry?.title ?? ''}\n${entry?.summary ?? ''}`)) } });
        return;
      }
      if (layer === 'key-index') {
        const index = readCriticalIndex(chDir);
        sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, index: { ...index, entries: filterMemoryIndexByKey(index.entries, memoryKey, policyOpts).filter((entry) => entry.category !== 'secrets' && !hasVacuumSecret(`${entry?.title ?? ''}\n${entry?.summary ?? ''}`)) } });
        return;
      }
      if (layer === 'long') {
        if (id) {
          const entry = readLongTermById(chDir, id);
          if (!entry || !canSeeScope(entry.scope, memoryKey, { ...policyOpts, writer: entry.subsystem }) || hasVacuumSecret(JSON.stringify(entry))) {
            sendJson({ ok: false, code: 'MEMORY_NOT_FOUND', error: '长时记忆不存在', hint: '先读 long-index 看可见条目' }, 404);
            return;
          }
          const now = Date.now();
          const read = markMemoryRead(chDir, { layer: 'long', id: entry.id, since: entry.at, now });
          sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, entry, clarity: read.value, full: true });
          return;
        }
        let records = q ? await searchLongTerm(chDir, { q, key: memoryKey, limit: 30, mode: accessMode }) : readLongTerm(chDir, { key: memoryKey, limit: 20, mode: accessMode });
        records = records.filter((entry) => !hasVacuumSecret(JSON.stringify(entry)));
        const now = Date.now();
        sendJson({
          ok: true, key: targetKey, principal: principal?.id || 'qq', layer,
          records: records.map((entry) => ({ ...entry, clarity: getMemoryClarity(chDir, { layer: 'long', id: entry.id, since: entry.at, now }) })),
        });
        return;
      }
      if (layer === 'digital') {
        if (principal && denyCapability(sendJson, principal, 'memory.read.archive')) return;
        sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, items: archiveVisibleFor(chDir, memoryKey, listMemoryArchive(chDir, { q, limit: 100 }), policyOpts), stats: memoryArchiveStats(chDir) });
        return;
      }
      if (layer === 'key') {
        if (id) {
          const entry = readCritical(chDir, id);
          if (!entry || entry.category === 'secrets' || !canSeeScope(entry.scope, memoryKey, { ...policyOpts, writer: entry.subsystem }) || hasVacuumSecret(JSON.stringify(entry))) {
            sendJson({ ok: false, code: 'MEMORY_NOT_FOUND', error: '关键记忆不存在', hint: '先读 key-index 看当前场景可见的条目' }, 404);
            return;
          }
          sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, entry, comments: readCriticalComments(chDir, entry.id) });
          return;
        }
        const records = q
          ? searchCritical(chDir, { q, key: memoryKey, limit: 30, mode: accessMode }).filter((entry) => entry.category !== 'secrets' && !hasVacuumSecret(JSON.stringify(entry)))
          : filterMemoryIndexByKey(readCriticalIndex(chDir).entries.slice(-20), memoryKey, policyOpts).filter((entry) => entry.category !== 'secrets' && !hasVacuumSecret(`${entry?.title ?? ''}\n${entry?.summary ?? ''}`));
        sendJson({ ok: true, key: targetKey, principal: principal?.id || 'qq', layer, categories: criticalCategories(chDir), records });
        return;
      }
      sendJson({ ok: false, code: 'MEMORY_LAYER', error: 'layer 必须是 checklist/short/transient/long/long-index/key/key-index/digital', hint: '按索引层名传 layer' }, 400);
      return;
    }
    const action = String(body.action || '');
    // P52-R10：整理草稿只给主循环/工作（不是新工具，是 home_memory_deep 的新动作）。
    if (action === 'consolidate') {
      if (!['main', 'work'].includes(String(principal?.id || ''))) {
        sendJson({ ok: false, code: 'CONSOLIDATION_PRINCIPAL', error: '整理草稿只给主循环/工作审', hint: 'QQ/B站 不能读写整理草稿' }, 403);
        return;
      }
      const op = String(body.op || 'list');
      if (op === 'list') {
        sendJson({ ok: true, key: targetKey, principal: principal?.id || 'main', action, op, drafts: listConsolidationDrafts(chDir, { limit: 20 }) });
        return;
      }
      if (op === 'read') {
        const draftId = String(body.draftId || body.id || '').trim();
        const draft = readConsolidationDraft(chDir, draftId);
        if (!draft) {
          sendJson({ ok: false, code: 'CONSOLIDATION_NOT_FOUND', error: '整理草稿不存在', hint: '先 action=consolidate&op=list 看草稿 id' }, 404);
          return;
        }
        const readable = shrinkDraftForRead(draft, { maxChars: 6000 });
        sendJson({ ok: true, key: targetKey, principal: principal?.id || 'main', action, op, draft: readable, chars: JSON.stringify(readable).length, status: draft.status });
        return;
      }
      if (op === 'apply') {
        const draftId = String(body.draftId || body.id || '').trim();
        if (!draftId) {
          sendJson({ ok: false, code: 'CONSOLIDATION_ID', error: '缺少草稿 id', hint: '先 op=read 拿草稿 id' }, 400);
          return;
        }
        if (!guardWrite(sendJson, 'memory', targetKey)) return;
        // P58-R9：过目人从这里（鉴权后的会话 key）取，不信模型自己填的 reviewedBy。
        const result = applyConsolidationDraft(chDir, draftId, {
          reviewedBy: targetKey,
          accepted: Array.isArray(body.accepted) ? body.accepted : null,
          experiences: body.experiences,
          corrections: body.corrections,
          editedSelfView: body.editedSelfView,
          questions: body.questions,
          scope: memoryScopeFor(targetKey, principal),
          by: principal?.id || 'main',
          now: Date.now(),
        });
        sendJson({ ...result }, result.ok ? 200 : (result.code === 'CONSOLIDATION_NOT_FOUND' ? 404 : 400));
        return;
      }
      if (op === 'reject') {
        const draftId = String(body.draftId || body.id || '').trim();
        if (!draftId) {
          sendJson({ ok: false, code: 'CONSOLIDATION_ID', error: '缺少草稿 id', hint: '先 op=list 看草稿 id' }, 400);
          return;
        }
        const result = rejectConsolidationDraft(chDir, draftId, {
          reason: body.reason, by: principal?.id || 'main', now: Date.now(),
        });
        sendJson({ ...result }, result.ok ? 200 : (result.code === 'CONSOLIDATION_NOT_FOUND' ? 404 : 400));
        return;
      }
      sendJson({ ok: false, code: 'CONSOLIDATION_OP', error: `未知 op：${op}`, hint: 'op 支持 list / read / apply / reject' }, 400);
      return;
    }
    // 只有 add-* 会写入；search/read/index 不计数。
    if (action.startsWith('add') && !guardWrite(sendJson, 'memory', targetKey)) return;
    if (action === 'add-long') {
      const review = String(body.review ?? '').trim();
      const thought = String(body.thought ?? '').trim();
      if (!review && !thought) {
        sendJson({ ok: false, code: 'MEMORY_EMPTY', error: '长时记忆至少要有 review 或 thought', hint: '写客观经过或当时的想法' }, 400);
        return;
      }
      const scanText = [body.title, ...(Array.isArray(body.place) ? body.place : []), ...(Array.isArray(body.people) ? body.people : []), review, thought].filter(Boolean).join('\n');
      const problem = scanMemoryText(scanText);
      if (problem) { sendJson({ ...problem }, 400); return; }
      try {
        const result = appendLongMemory(chDir, {
          title: body.title, place: body.place, people: body.people,
          tags: body.tags, review, thought, scope: memoryScopeFor(targetKey, principal), source: 'model',
          subsystem: principal?.id || 'qq',
        }, { source: principal?.id || 'qq', idempotencyKey: body.idempotencyKey });
        if (!result.ok) {
          sendJson({ ...result, hint: result.code === 'MEMORY_EMPTY' ? '写客观回顾或当时的想法' : '检查角色目录是否可写' }, result.code === 'MEMORY_EMPTY' ? 400 : 500);
          return;
        }
        sendJson({ ok: true, key: targetKey, id: result.entry?.id || '', revision: result.revision, duplicate: result.duplicate === true });
      } catch (error) {
        sendJson({ ok: false, code: 'MEMORY_WRITE', error: `长时记忆写入失败：${String(error?.message ?? error)}`, hint: '检查角色目录是否可写' }, 500);
      }
      return;
    }
    if (action === 'add-key') {
      // P74-R5：密钥类关键记忆属真空项，模型写入路径直接拒绝（主人/迁移脚本不经此模型工具）。
      if (String(body.category ?? '').trim() === 'secrets') {
        sendJson({ ok: false, code: 'MEMORY_VACUUM_WRITE', error: 'secrets 类关键记忆是真空项，不能由模型工具写入', hint: '不要写密钥/令牌/证件；这不会进任何模型上下文' }, 403);
        return;
      }
      const text = [body.title, ...(Array.isArray(body.time) ? body.time : []), ...(Array.isArray(body.place) ? body.place : []), ...(Array.isArray(body.people) ? body.people : []), body.summary, body.story, body.cause, body.process, body.result, body.conclusion].filter(Boolean).join('\n');
      if (!String(text).trim()) {
        sendJson({ ok: false, code: 'MEMORY_EMPTY', error: '关键记忆不能为空', hint: '至少写标题、摘要、正文、起因、经过、结果或总结' }, 400);
        return;
      }
      const problem = scanMemoryText(text);
      if (problem) { sendJson({ ...problem }, 400); return; }
      try {
        const result = appendKeyMemory(chDir, {
          category: body.category, title: body.title, style: body.style,
          time: body.time, place: body.place, people: body.people,
          summary: body.summary, tags: body.tags, scope: memoryScopeFor(targetKey, principal),
          story: body.story, cause: body.cause, process: body.process, result: body.result, conclusion: body.conclusion,
          source: 'model', subsystem: principal?.id || 'qq',
        }, { source: principal?.id || 'qq', idempotencyKey: body.idempotencyKey });
        if (!result.ok) {
          sendJson({ ...result, hint: result.code === 'MEMORY_EMPTY' ? '至少写标题、摘要、正文、起因、经过、结果或总结' : '检查角色目录是否可写' }, result.code === 'MEMORY_EMPTY' ? 400 : 500);
          return;
        }
        sendJson({ ok: true, key: targetKey, id: result.entry?.id || '', revision: result.revision, duplicate: result.duplicate === true });
      } catch (error) {
        sendJson({ ok: false, code: 'MEMORY_WRITE', error: `关键记忆写入失败：${String(error?.message ?? error)}`, hint: '检查角色目录是否可写' }, 500);
      }
      return;
    }
    if (action === 'add-comment') {
      const id = String(body.id ?? '').trim();
      const text = String(body.text ?? '').trim();
      if (!id || !text) {
        sendJson({ ok: false, code: 'MEMORY_COMMENT_EMPTY', error: '评论需要 id 和正文', hint: '先读 key-index 拿记忆 id，再写一句评论' }, 400);
        return;
      }
      const entry = readCritical(chDir, id);
      if (!entry || entry.category === 'secrets' || !canSeeScope(entry.scope, memoryKey, { ...policyOpts, writer: entry.subsystem }) || hasVacuumSecret(JSON.stringify(entry))) {
        sendJson({ ok: false, code: 'MEMORY_NOT_FOUND', error: '关键记忆不存在或当前场景不可见', hint: '先读 key-index 看当前场景可见的条目' }, 404);
        return;
      }
      const problem = scanMemoryText(text);
      if (problem) { sendJson({ ...problem }, 400); return; }
      const author = characterName || '角色';
      const result = appendCommentMemory(chDir, { id: entry.id, text, author, authorType: 'model' }, { source: principal?.id || 'qq', idempotencyKey: body.idempotencyKey });
      if (!result.ok) {
        sendJson({ ...result, hint: '单条记忆最多 200 条评论' }, result.code === 'MEMORY_COMMENT_LIMIT' ? 400 : 500);
        return;
      }
      sendJson({ ok: true, key: targetKey, id: result.comment?.id || entry.id, duplicate: result.duplicate === true, commentCount: readCriticalComments(chDir, entry.id).length });
      return;
    }
    if (action === 'name-short') {
      const roundId = String(body.roundId || body.id || '').trim();
      const title = String(body.title || '').trim();
      if (!roundId || !title) { sendJson({ ok: false, code: 'MEMORY_ROUND', error: '取名需要 roundId 和 title', hint: '从短时摘要里拿 id' }, 400); return; }
      if (!guardWrite(sendJson, 'memory', targetKey)) return;
      const round = readShortTermRound(chDir, roundId, { now: Date.now() });
      if (!round || !roundVisibleForKey(round, principal, memoryKey, { ownerQQ: memoryOwnerQQ, excludeKeys, mode: accessMode, reader: memoryReader })) { sendJson({ ok: false, code: 'MEMORY_ROUND', error: '短时轮次不存在', hint: '先读 short 看当前会话的轮次' }, 404); return; }
      const saved = writeShortTermTitle(chDir, round.id, title, { by: 'model' });
      sendJson({ ok: true, key: targetKey, roundId: round.id, title: saved?.title || title });
      return;
    }
    if (action === 'review-forget') {
      if (!['main', 'work'].includes(String(principal?.id || ''))) {
        sendJson({ ok: false, code: 'FORGET_FORBIDDEN', error: '只有主循环/工作能审阅关键记忆遗忘', hint: '主人点遗忘后，等主循环用开关处理' }, 403);
        return;
      }
      const requestId = String(body.requestId || body.id || '').trim();
      if (!requestId) { sendJson({ ok: false, code: 'FORGET_ID', error: '缺少申请 id', hint: '从 wait 的 memory-forget 事件里拿' }, 400); return; }
      const result = reviewForget(chDir, { requestId, approve: body.approve === true || body.approve === 1 || body.approve === 'true', by: principal?.id || 'main' });
      sendJson({ ...result }, result.ok ? 200 : 400);
      return;
    }
    // P58-R8：归档搜索（主循环/工作面复用同一份数字生命卡能力，不复制逻辑）。
    if (action === 'search-archive') {
      if (principal && denyCapability(sendJson, principal, 'memory.read.archive')) return;
      const layer = ['short', 'long', 'critical'].includes(String(body.layer ?? '').trim()) ? String(body.layer).trim() : '';
      const q = String(body.q ?? body.query ?? '').trim();
      const limit = Math.max(1, Math.min(200, Math.round(Number(body.limit) || 20)));
      sendJson({
        ok: true, key: targetKey, principal: principal?.id || 'qq', layer, q, limit,
        items: archiveVisibleFor(chDir, memoryKey, listMemoryArchive(chDir, { layer, q, limit }), policyOpts),
        stats: memoryArchiveStats(chDir),
        hint: '这是只读的归档索引；要恢复回原层用 action="recall-archive" archiveId=…（恢复前会自动备份归档件）',
      });
      return;
    }
    if (action === 'recall-archive') {
      if (principal && denyCapability(sendJson, principal, 'memory.read.archive')) return;
      const archiveId = String(body.archiveId || body.id || '').trim();
      if (!archiveId) { sendJson({ ok: false, code: 'ARCHIVE_ID', error: '缺少归档 id', hint: '先读 digital 看归档列表' }, 400); return; }
      if (!guardWrite(sendJson, 'memory', targetKey)) return;
      const result = recallArchive(chDir, archiveId, { source: principal?.id || 'work' });
      sendJson({ ...result }, result.ok ? 200 : 404);
      return;
    }
    sendJson({ ok: false, code: 'MEMORY_ACTION', error: `未知 action：${action}`, hint: '只支持 add-long / add-key / add-comment / name-short / review-forget / search-archive / recall-archive' }, 400);
  }

  /** P74-R4：快照构建移到共享服务 src/memory-access-service.js（按 requester 策略+真空扫描；主循环/主人控制面共用同一实现）。 */
  function memoryAccessSnapshot(chDir, items = [], text = '', { requesterKey = '' } = {}) {
    return buildMemoryAccessGrant(chDir, { requesterKey, items, text, now: Date.now() });
  }

  /** P26：跨会话记忆申请（主循环专用；主人审批走 QQ 私聊，不在页面点）。 */
  async function memoryAccess(req, res, url, sendJson) {
    const ctx = await prepare(req, url, sendJson);
    if (!ctx) return;
    const { targetKey, body, chDir, principal } = ctx;
    if (principal?.id === 'wechat' && principal.kind !== 'wechat-session') {
      sendJson({ ok: false, code: 'WECHAT_SESSION_TOKEN_REQUIRED', error: '微信面的记忆申请要用【会话令牌】', hint: 'home_memory_access 的 token 参数请传当前微信会话令牌（不是角色令牌）；key 传本会话 key' }, 403);
      return;
    }
    const action = String(body.action || '').trim();
    if (!principal || principal.id !== 'main') {
      // P74-R4：普通会话只可提交自己的申请或查看自己的申请/授权元数据；不能调用主循环/主人审批动作。
      const selfKey = String(principal?.key || targetKey || '').trim();
      // 真实微信/ B站 principal 的 kind 是 subsystem，id 才是 wechat/bili；QQ 是 id=qq/kind=qq。
      const selfId = String(principal?.id || '').trim();
      const ordinary = principal && ['qq', 'wechat', 'bili'].includes(selfId)
        && (selfId === 'bili' ? selfKey === 'bili' : Boolean(requesterKindOfKey(selfKey)));
      if (!ordinary) {
        sendJson({ ok: false, code: 'MEMORY_ACCESS_MAIN_ONLY', error: '只有主循环或普通会话本人可以提交/查看自己的记忆申请', hint: '普通 QQ/微信会话用 home_memory_access(action="submit", query, reason) 申请；home_memory_access(action="list") 看自己的申请/授权' }, 403);
        return;
      }
      if (action === 'list') {
        const view = listRequesterMemoryAccess(chDir, { requesterKey: selfKey, now: Date.now() });
        sendJson(view, view.ok ? 200 : 403);
        return;
      }
      if (action !== 'submit') {
        sendJson({ ok: false, code: 'MEMORY_ACCESS_MAIN_ONLY', error: '普通会话只能提交申请或查看自己的申请/授权', hint: 'action=submit 提交（写清想查什么+为什么）；action=list 查看结果；批准/拒绝由主人控制面完成' }, 403);
        return;
      }
      const query = String(body.query || '').trim();
      const reason = String(body.reason || '').trim();
      if (!query) { sendJson({ ok: false, code: 'MEMORY_ACCESS_QUERY', error: '要写清想读什么', hint: '一句话说明目标：哪个会话/哪段时间/什么话题' }, 400); return; }
      if (hasVacuumSecret(`${query}\n${reason}`)) {
        sendJson({ ok: false, code: 'MEMORY_ACCESS_VACUUM', error: '申请内容不能包含密钥/令牌等真空项', hint: '只描述想查什么、为什么；不要贴凭证/原文' }, 400);
        return;
      }
      const problem = scanMemoryText(`${query}\n${reason}`);
      if (problem) { sendJson({ ...problem, code: 'MEMORY_ACCESS_REQUEST_PRIVACY' }, 400); return; }
      // requesterKey 只来自令牌绑定的会话身份，不信 body.requesterKey（防冒充别的会话/群）。
      const result = createMemoryAccessRequest(chDir, {
        requesterKey: selfKey, query, reason, askId: String(body.askId || '').trim(), now: Date.now(),
      });
      if (result.ok && !result.merged) {
        try {
          sendMailbox(chDir, {
            from: selfId === 'wechat' ? 'wechat' : (selfId === 'bili' ? 'bili' : 'qq'),
            to: 'main', kind: 'note',
            text: `【记忆申请待转交】${selfKey} 想查：${query}。理由：${reason || '没说'}（申请 ${result.request.id}；用 home_memory_access(ask-owner) 转给主人，或在电脑/手机控制面由主人批准/拒绝）`,
          });
        } catch {}
      }
      sendJson(result, result.ok ? 200 : 400);
      return;
    }
    if (denyCapability(sendJson, principal, 'memory.access.review')) return;
    if (action === 'create') {
      const requesterKey = String(body.requesterKey || '').trim();
      const query = String(body.query || '').trim();
      const reason = String(body.reason || '').trim();
      if (!requesterKey) { sendJson({ ok: false, code: 'MEMORY_ACCESS_REQUESTER', error: '缺少 requesterKey', hint: '用 private:<QQ> / group:<群号> / qq:<号>:<private|group>:<id> / wechat:<账号>:<private|group>:<对象> / bili' }, 400); return; }
      if (!query) { sendJson({ ok: false, code: 'MEMORY_ACCESS_QUERY', error: '要写清想读什么', hint: '一句话说清目标' }, 400); return; }
      const problem = scanMemoryText(`${query}\n${reason}`);
      if (problem) { sendJson({ ...problem }, 400); return; }
      const result = createMemoryAccessRequest(chDir, {
        requesterKey, query, reason, askId: String(body.askId || '').trim(), now: Date.now(),
      });
      sendJson(result, result.ok ? 200 : 400);
      return;
    }
    if (action === 'ask-owner') {
      const requestId = String(body.requestId || '').trim();
      if (!requestId) { sendJson({ ok: false, code: 'MEMORY_ACCESS_ID', error: '缺少 requestId', hint: '先用 create 建档' }, 400); return; }
      const store = readMemoryAccess(chDir);
      const request = (store.requests || []).find((item) => item.id === requestId);
      if (!request) { sendJson({ ok: false, code: 'MEMORY_ACCESS_NOT_FOUND', error: '这条申请不存在或已被清理', hint: '刷新后重试' }, 404); return; }
      const currentStatus = effectiveRequestStatus(request, Date.now());
      if (currentStatus === 'pending-owner') { sendJson({ ok: true, already: true, request }); return; }
      if (currentStatus !== 'pending-main') { sendJson({ ok: false, code: 'MEMORY_ACCESS_DONE', error: `这条申请已经是 ${currentStatus}`, hint: '不要重复问主人' }, 409); return; }
      const ownerQQ = String(getCfg()?.ownerQQ ?? '').trim();
      if (!ownerQQ) { sendJson({ ok: false, code: 'OWNER_QQ_MISSING', error: '未配置管理员 QQ（ownerQQ）', hint: '先到设置页填写管理员 QQ' }, 400); return; }
      if (typeof sendPrivate !== 'function') { sendJson({ ok: false, code: 'MEMORY_ACCESS_SEND_DISABLED', error: '桥接没有接私聊发送通道', hint: '重启桥接后重试' }, 503); return; }
      const requesterLabel = request.requester === 'bili' ? 'B站' : (request.requester === 'wechat' ? '微信' : 'QQ');
      const text = `【记忆申请】${requesterLabel}（${request.requesterKey}）想读：${request.query}`
        + `\n理由：${request.reason || '没说'}`
        + `\n（申请号：${request.id}；也可在电脑/手机控制面批准或拒绝）`
        + '\n同意还是不同意？直接回我就行。';
      let sent;
      try {
        sent = await sendPrivate(`private:${ownerQQ}`, text);
      } catch (error) {
        sent = { ok: false, error: String(error?.message ?? error) };
      }
      if (sent && sent.ok === false) {
        sendJson({ ok: false, code: 'MEMORY_ACCESS_SEND', error: `私聊主人失败：${sent.error || '未知原因'}`, hint: '确认 QQ 桥接/机器人在线后重试' }, 502);
        return;
      }
      const marked = markOwnerAsked(chDir, requestId, { now: Date.now() });
      sendJson(marked.ok ? { ...marked, sent: true } : marked, marked.ok ? 200 : 400);
      return;
    }
    if (action === 'resolve') {
      const requestId = String(body.requestId || '').trim();
      if (!requestId) { sendJson({ ok: false, code: 'MEMORY_ACCESS_ID', error: '缺少 requestId', hint: '先从 ask-owner 的返回或安全页拿' }, 400); return; }
      const approve = body.approve === true || body.approve === 1 || body.approve === 'true';
      let grant = null;
      if (approve) {
        const accessStore = readMemoryAccess(chDir);
        const request = (accessStore.requests || []).find((item) => item.id === requestId) || null;
        grant = memoryAccessSnapshot(chDir, body.items, body.text, { requesterKey: request?.requesterKey || '' });
        if (!grant) { sendJson({ ok: false, code: 'MEMORY_ACCESS_GRANT_REQUIRED', error: '同意时必须给记忆原文', hint: 'items 读不到原文时用 text 传；不要空授权' }, 400); return; }
      }
      const result = resolveMemoryAccessRequest(chDir, requestId, {
        approve,
        reason: String(body.reason || '').trim(),
        ownerAnswer: String(body.ownerAnswer || '').trim(),
        grant,
        by: 'main',
        now: Date.now(),
      });
      sendJson(result, result.ok ? 200 : 400);
      return;
    }
    if (action === 'list') {
      const result = listMemoryAccess(chDir, { status: String(body.status || '').trim(), limit: body.limit });
      sendJson(result, 200);
      return;
    }
    sendJson({ ok: false, code: 'MEMORY_ACCESS_ACTION', error: `未知 action：${action}`, hint: '支持 create / ask-owner / resolve / list' }, 400);
  }

  // 工作子系统文件权限层：工作区内完整权限；普通文件只读；工作区外写/删/移必须 12 位主人码。
  const MAX_WORK_FS_BYTES = 2 * 1024 * 1024;
  function workRootPath() {
    const base = process.env.GENZAI_WORKSPACE_ROOT || process.cwd();
    return path.resolve(base, '_work');
  }
  function sensitivePath(file) {
    const abs = path.resolve(file);
    const norm = abs.replace(/\\/g, '/').toLowerCase();
    if (/\/config\.json$/.test(norm)) return true;
    if (/\/state(\/|$)/.test(norm)) return true;
    if (/\/\.dsh\/(surfcore|profiles)(\/|$)/.test(norm)) return true;
    if (/\.(key|pem|p12|pfx)$/.test(norm)) return true;
    if (/\/\.env(\.|$)/.test(norm)) return true;
    return false;
  }
  function insideWork(file) {
    const abs = path.resolve(file);
    const root = workRootPath();
    return abs === root || abs.startsWith(root + path.sep);
  }
  function workCommand(chDir, commandId) {
    if (!commandId) return null;
    return readCommands(chDir).items.find((item) => item.id === commandId && item.target === 'work') ?? null;
  }
  async function workFs(req, res, url, sendJson) {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const request = resolveRequest(key, req.headers?.['x-agent-token']);
    const principal = request.principal;
    if (!principal || principal.id !== 'work') {
      sendJson({ ok: false, code: 'WORK_FS_PRINCIPAL', error: '只有工作子系统可以用 home_work_fs' }, 403);
      return;
    }
    const chDir = request.chDir;
    if (!chDir) { sendJson({ ok: false, code: 'WORK_FS_NO_CHARACTER', error: '还没有当前角色' }, 409); return; }
    let body;
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    } catch {
      sendJson({ ok: false, code: 'WORK_FS_JSON', error: '请求体不是合法 JSON' }, 400);
      return;
    }
    const action = String(body?.action ?? '').trim();
    const target = path.resolve(String(body?.path ?? ''));
    if (!body?.path) { sendJson({ ok: false, code: 'WORK_FS_PATH', error: '缺少 path' }, 400); return; }
    if (sensitivePath(target)) {
      sendJson({ ok: false, code: 'WORK_FS_SENSITIVE', error: '这个路径属于配置/凭据/密钥，工作子系统不可读写' }, 403);
      return;
    }
    if (action === 'read') {
      try {
        const stat = fs.statSync(target);
        if (!stat.isFile()) { sendJson({ ok: false, code: 'WORK_FS_NOT_FILE', error: '不是普通文件' }, 400); return; }
        if (stat.size > MAX_WORK_FS_BYTES) { sendJson({ ok: false, code: 'WORK_FS_TOO_LARGE', error: '文件超过 2MB，请分段/用 grep' }, 413); return; }
        sendJson({ ok: true, path: target, size: stat.size, text: fs.readFileSync(target, 'utf8') });
      } catch (error) {
        sendJson({ ok: false, code: 'WORK_FS_READ', error: `读取失败：${String(error?.message ?? error)}` }, 404);
      }
      return;
    }
    if (action === 'list') {
      try {
        const stat = fs.statSync(target);
        if (!stat.isDirectory()) { sendJson({ ok: false, code: 'WORK_FS_NOT_DIR', error: '不是目录' }, 400); return; }
        const items = fs.readdirSync(target, { withFileTypes: true }).slice(0, 500).map((entry) => ({
          name: entry.name, type: entry.isDirectory() ? 'dir' : 'file',
        }));
        sendJson({ ok: true, path: target, items });
      } catch (error) {
        sendJson({ ok: false, code: 'WORK_FS_LIST', error: `列目录失败：${String(error?.message ?? error)}` }, 404);
      }
      return;
    }
    if (!['write', 'delete', 'rename'].includes(action)) {
      sendJson({ ok: false, code: 'WORK_FS_ACTION', error: 'action 只支持 read/list/write/delete/rename' }, 400);
      return;
    }
    const commandId = String(body?.commandId ?? '').trim();
    const command = workCommand(chDir, commandId);
    if (!command) { sendJson({ ok: false, code: 'WORK_FS_COMMAND', error: '工作区外写必须绑定当前 work 命令 id' }, 400); return; }
    const level = [1, 2, 3].includes(Number(command.level))
      ? Number(command.level)
      : (command.risk === 'R3' ? 1 : command.outside ? 2 : 3);
    const dangerApproved = Boolean(command.dangerApproved?.codeHash);
    const ownerPresent = command.dangerApproved?.ownerPresent === true;
    // P33-R2（诊断 R-5）：工作区外写只认两种凭据：
    //   ① 主循环用 approve-danger 放行过的 dangerApproved（1 级还要求 ownerPresent）；
    //   ② 主人 QQ 私聊入站、绑定到本命令的 12 位 owner-code（消费即废）。
    // 以前还接受"命令单自己生成、又被写进工作会话提示词"的本地码 —— 那等于工作自批
    // （提示词注入就能绕），已删。工作会话不需要也不应该知道 12 位码。
    if (!insideWork(target)) {
      // 3 级只允许工作区内；工作区外是 2/1 级的事。
      if (level === 3) {
        sendJson({ ok: false, code: 'WORK_LEVEL_DENIED', error: '3 级任务只能在共享工作区内操作；工作区外请走 2/1 级' }, 403);
        return;
      }
      if (dangerApproved) {
        if (level === 1 && !ownerPresent) {
          sendJson({
            ok: false, code: 'COMMAND_OWNER_PRESENT_REQUIRED',
            error: '1 级任务必须由主循环确认主人在场后再放行',
            hint: '让主循环用 home_command(approve-danger, code=主人私聊发的 12 位码, ownerPresent=true) 放行',
          }, 409);
          return;
        }
      } else {
        const suppliedCode = String(body?.code ?? url.searchParams.get('code') ?? '').replace(/\D/g, '');
        let code = null;
        if (suppliedCode) {
          if (suppliedCode.length !== 12) {
            sendJson({ ok: false, code: 'WORK_OUTSIDE_CODE_INVALID', error: '工作区外码必须是 12 位数字' }, 403);
            return;
          }
          code = listOwnerCodes(chDir).find((item) => item.kind === 'outside' && item.code === suppliedCode
            && (!item.commandId || item.commandId === commandId)) ?? null;
          if (!code) {
            sendJson({
              ok: false, code: 'WORK_OUTSIDE_CODE_INVALID',
              error: '12 位码无效、已经用过，或者不是这个任务的',
              hint: '只认主人在 QQ 私聊发来的 12 位码；工作会话不要自己生成/复用/猜码',
            }, 403);
            return;
          }
        } else {
          code = findOwnerCode(chDir, { kind: 'outside', commandId });
          if (!code) {
            sendJson({
              ok: false, code: 'WORK_OUTSIDE_CODE_REQUIRED',
              error: '工作区外写/删/移需要主人私聊发的 12 位码',
              hint: '请主人在 QQ 私聊发 12 位码（桥接会自动绑定到本命令）；码没到就停下等，不要自己生成',
            }, 403);
            return;
          }
        }
        // 1 级：光有主人码不够，还要 approve-danger 记录"主人在场"（复用同一字段，不新造信号）。
        if (level === 1) {
          sendJson({
            ok: false, code: 'COMMAND_OWNER_PRESENT_REQUIRED',
            error: '1 级任务光有 12 位码不够，还要主循环确认主人在场',
            hint: '让主循环用 home_command(approve-danger, code=主人私聊发的 12 位码, ownerPresent=true) 放行',
          }, 409);
          return;
        }
        body.__ownerCodeId = code.id;
      }
    }
    try {
      if (action === 'write') {
        const content = String(body?.content ?? '');
        if (Buffer.byteLength(content) > MAX_WORK_FS_BYTES) { sendJson({ ok: false, code: 'WORK_FS_TOO_LARGE', error: '写入超过 2MB' }, 413); return; }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, 'utf8');
      } else if (action === 'delete') {
        fs.rmSync(target, { recursive: true, force: false });
      } else {
        const to = path.resolve(String(body?.to ?? ''));
        if (!body?.to || sensitivePath(to)) { sendJson({ ok: false, code: 'WORK_FS_PATH', error: 'rename 需要合法 to' }, 400); return; }
        if (!insideWork(to)) {
          if (level === 3) {
            sendJson({ ok: false, code: 'WORK_LEVEL_DENIED', error: '3 级任务不能把文件移到工作区外' }, 403);
            return;
          }
          if (!dangerApproved && !body.__ownerCodeId) {
            sendJson({ ok: false, code: 'WORK_OUTSIDE_CODE_REQUIRED', error: 'rename 目标在工作区外，需要主人私聊的 12 位码或 dangerApproved' }, 403);
            return;
          }
          if (level === 1 && !ownerPresent) {
            sendJson({
              ok: false, code: 'COMMAND_OWNER_PRESENT_REQUIRED',
              error: '1 级任务必须由主循环确认主人在场后再放行',
              hint: '让主循环用 home_command(approve-danger, code=主人私聊发的 12 位码, ownerPresent=true) 放行',
            }, 409);
            return;
          }
        }
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(target, to);
      }
      if (body.__ownerCodeId) consumeOwnerCode(chDir, body.__ownerCodeId);
      let now = '';
      try { now = formatLocal(Date.now(), resolveTimezone(typeof getCfg === 'function' ? getCfg() : {})); } catch {}
      sendJson({ ok: true, action, path: target, insideWork: insideWork(target), level, now });
    } catch (error) {
      sendJson({ ok: false, code: 'WORK_FS_OP', error: `文件操作失败：${String(error?.message ?? error)}` }, 500);
    }
  }

  /** 子系统留言信箱：主循环可读全部；QQ/B站只读自己的；工作排除。 */
  async function mailbox(req, res, url, sendJson) {
    // key 优先取 URL query（旧调用），再取 body（MCP home_mailbox 走这条路）；
    // 缺一个就报 principal 错会掩盖真正原因，所以两处都认。
    let body;
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    } catch { sendJson({ ok: false, code: 'MAILBOX_JSON', error: '请求体不是合法 JSON' }, 400); return; }
    const key = String(url.searchParams.get('key') ?? '').trim() || String(body?.key ?? '').trim();
    const request = resolveRequest(key, req.headers?.['x-agent-token']);
    const principal = request.principal;
    if (!principal) {
      sendJson({ ok: false, code: 'MAILBOX_PRINCIPAL', error: '缺少有效会话令牌' }, 403);
      return;
    }
    const chDir = request.chDir;
    if (!chDir) { sendJson({ ok: false, code: 'MAILBOX_NO_CHARACTER', error: '还没有当前角色' }, 409); return; }
    const action = String(body?.action ?? '').trim();
    const capability = action === 'send' ? 'mailbox.send' : 'mailbox.read';
    if (typeof requireCapability === 'function') {
      const check = requireCapability(principal, capability);
      if (!check.ok) { sendJson(check, check.status || 403); return; }
    }
    if (action === 'send' && !guardWrite(sendJson, 'mailbox', key)) return;
    // P74-S5 R16 补丁：`to` 明确指向某个聊天会话（conversation:<key> 或直接写合法 QQ/微信 key）→ 定向事件。
    // 只允许主循环/子系统角色令牌（普通 QQ/微信会话令牌 403）；不是聊天目标则照旧走普通信箱。
    if (action === 'send') {
      try {
        const deliver = deliverDirectedFromMailbox || deliverDirectedFromMailboxDefault;
        const directed = deliver({ principal, chDir, to: body.to, text: body.text, kind: body.kind, refs: body.refs, chatRuntime, hasConversation });
        if (directed && directed.matched) {
          if (!directed.ok) { sendJson(directed, directed.status || 400); return; }
          sendJson({ ok: true, ...directed });
          return;
        }
      } catch (error) {
        sendJson({ ok: false, code: 'MAILBOX_DIRECTED_ERROR', error: '定向事件投递异常', hint: String(error?.message ?? error).slice(0, 120) }, 500);
        return;
      }
    }
    let result;
    if (action === 'send') {
      result = sendMailbox(chDir, {
        from: principal.id, to: body.to, kind: body.kind, text: body.text, refs: body.refs,
      });
    } else if (action === 'list') {
      const scope = principal.id === 'main' && String(body.scope ?? '') === 'all' ? 'all' : 'to';
      const to = scope === 'all' ? String(body.to ?? '').trim() : String(body.to ?? principal.id).trim();
      result = { ok: true, ...listMailbox(chDir, { to, from: body.from, status: body.status, scope }) };
    } else if (action === 'read' || action === 'archive') {
      result = action === 'read'
        ? markMailboxRead(chDir, body.id, { reader: principal.id })
        : archiveMailboxEntry(chDir, body.id, { reader: principal.id });
    } else {
      sendJson({ ok: false, code: 'MAILBOX_ACTION', error: 'action 只支持 send/list/read/archive' }, 400);
      return;
    }
    if (!result.ok) { sendJson(result, result.status || 400); return; }
    let now = '';
    try { now = formatLocal(Date.now(), resolveTimezone(typeof getCfg === 'function' ? getCfg() : {})); } catch {}
    sendJson({ ok: true, now, ...result });
  }

  /**
   * P46-R3 / P59-R16：控制台/群聊发言（只回执，正文由宿主在 tool/result 成功后提交）。
   *
   * 为什么正文不在这里写：正文要等宿主拿到**成功的 tool/result** 才提交，否则工具被拒/网络失败
   * 也会在控制台冒出一句主人根本没收到的话。桥接只校验身份/长度/asThought/群闸门并回执。
   * 带 `room` 时：格式校验 + 读 groups.json 快照 + 内存速率状态做**同步闸门**；
   * 被拒（非成员/限频/冷却/太长）必须回非 2xx，让 `home_console_say` 工具直接失败。
   */
  async function consoleSay(req, res, url, sendJson) {
    if (String(req.method).toUpperCase() !== 'POST') {
      sendJson({ ok: false, code: 'CONSOLE_METHOD', error: '只接受 POST' }, 405);
      return;
    }
    let body;
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    } catch {
      sendJson({ ok: false, code: 'CONSOLE_JSON', error: '请求体不是合法 JSON' }, 400);
      return;
    }
    const key = String(url.searchParams.get('key') ?? '').trim() || String(body?.key ?? '').trim();
    const request = resolveRequest(key, req.headers?.['x-agent-token']);
    const principal = request.principal;
    if (!principal || principal.id !== 'main') {
      sendJson({ ok: false, code: 'CONSOLE_PRINCIPAL', error: '只有主循环能在这里发言' }, 403);
      return;
    }
    const text = String(body?.text ?? '').trim();
    const chars = Array.from(text).length;
    if (!chars) {
      sendJson({ ok: false, code: 'CONSOLE_TEXT', error: '要说的正文不能为空', hint: '一次 1–4000 字' }, 400);
      return;
    }
    if (chars > CONSOLE_MAX_TEXT) {
      sendJson({ ok: false, code: 'CONSOLE_TEXT', error: `一条最多 ${CONSOLE_MAX_TEXT} 字`, hint: '拆成几条再说' }, 400);
      return;
    }
    if (body?.asThought !== undefined && typeof body.asThought !== 'boolean') {
      sendJson({ ok: false, code: 'CONSOLE_TEXT', error: 'asThought 只能是 true/false' }, 400);
      return;
    }
    const room = String(body?.room ?? '').trim();
    if (room && !/^[A-Za-z0-9_-]{1,64}$/.test(room)) {
      sendJson({ ok: false, code: 'GROUP_ROOM_NOT_FOUND', error: '群房间 id 不合法', hint: '刷新群列表再试' }, 400);
      return;
    }
    if (room) {
      if (typeof groupSpeechGate !== 'function') {
        sendJson({
          ok: false, code: 'GROUP_DATA', error: '群聊闸门没有接好，这条没有发出去',
          hint: '重启 DSH 后再试；不要当它已经发到群里',
        }, 500);
        return;
      }
      let checked;
      try {
        checked = groupSpeechGate({
          characterId: String(request.characterId || ''),
          roomId: room,
          text,
        });
      } catch {
        checked = {
          ok: false, code: 'GROUP_DATA', status: 500,
          error: '群聊数据读不出来，这条没有发出去', hint: '到电脑端打开一次群聊后再试',
        };
      }
      if (!checked || checked.ok !== true) {
        sendJson({
          ok: false,
          code: String(checked?.code || 'GROUP_DATA'),
          error: String(checked?.error || '这条群发言被拦下了'),
          hint: String(checked?.hint || ''),
          ...(Number(checked?.until) > 0 ? { until: Number(checked.until) } : {}),
        }, Number(checked?.status) || 403);
        return;
      }
    }
    sendJson({
      ok: true,
      accepted: true,
      ...(room ? { room } : {}),
      note: room ? '宿主会把这条显示在群里' : '宿主会显示在控制台',
      hint: room
        ? '想继续说就再调用；说完立刻 home_subsystem(wait)，不要再用正文补充'
        : '已显示；回完立刻 home_subsystem(wait)，不要再用正文回答或补充',
    });
  }

  async function prompt(req, res, url, sendJson) {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const request = resolveRequest(key, req.headers?.['x-agent-token']);
    const principal = request.principal;
    if (!principal || !SUBSYSTEM_IDS.includes(principal.id)) {
      sendJson({ ok: false, code: 'PROMPT_PRINCIPAL', error: '只有子系统身份可以读取规则模块' }, 403);
      return;
    }
    const chDir = request.chDir;
    const characterId = request.characterId;
    if (!chDir) { sendJson({ ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' }, 409); return; }
    let body;
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    } catch { sendJson({ ok: false, code: 'PROMPT_JSON', error: '请求体不是合法 JSON' }, 400); return; }
    const action = String(body?.action ?? url.searchParams.get('action') ?? 'list').trim();
    // P45-R3/R4/R5/R6/R7：main、owner private QQ、B站、画画、工作 用脊梁；QQ 群聊/别人私聊保持旧布局。
    const kernel = (() => { try { return normalizeKernelConfig(getCfg()?.kernel); } catch { return normalizeKernelConfig(null); } })();
    const ownerPrivate = principal.id === 'qq' && isOwnerPrivateKey(principal.key, getCfg());
    const spineMain = principal.id === 'main' && kernel.spinePrompt === true && kernel.spinePlatforms.includes('main');
    const spineQq = ownerPrivate && kernel.spinePrompt === true && kernel.spinePlatforms.includes('qq');
    const spineBili = principal.id === 'bili' && kernel.spinePrompt === true && kernel.spinePlatforms.includes('bili');
    const spinePaint = principal.id === 'paint' && kernel.spinePrompt === true && kernel.spinePlatforms.includes('paint');
    const spineWork = principal.id === 'work' && kernel.spinePrompt === true && kernel.spinePlatforms.includes('work');
    const spineLayout = spineMain ? spineMainLayout(chDir)
      : spineQq ? spineQqLayout(chDir)
        : spineBili ? spineBiliLayout(chDir)
          : spinePaint ? spinePaintLayout(chDir)
            : spineWork ? spineWorkLayout(chDir) : [];
    const useSpine = (spineMain || spineQq || spineBili || spinePaint || spineWork) && spineLayout.length > 0;
    const modules = listPromptSegments(chDir, principal.id,
      useSpine ? { layout: spineLayout, extraDefs: SPINE_SEGMENTS } : undefined);
    if (!modules.ok) { sendJson(modules, 400); return; }
    if (action === 'list') {
      // 模型侧索引：规则段 + 类型 2/5 指针（含工具名），不把 100 多段全塞进上下文。
      sendJson({
        ok: true,
        index: modules.segments
          .filter((item) => item.enabled && (item.moduleIndex || item.type === 2 || item.type === 5))
          .map((item) => ({
            id: item.id, title: item.title, scope: item.scope, chars: item.chars,
            address: promptAddress(item.id), inject: item.inject,
            locked: item.locked, enabled: item.enabled, guide: item.guide,
            type: item.type, typeLabel: item.typeLabel,
            tool: item.pointer?.mode === 'tool' ? item.pointer.tool : '',
            readback: item.pointer?.mode === 'readback',
          })),
        gate: modules.gate,
        hint: '需要正文用 home_prompt(read, id=...) 或 id="home://prompt/<id>"；类型 5 tool 请直接调用对应工具',
      });
      return;
    }
    const id = normalizePromptRef(body?.id ?? '');
    const item = modules.segments.find((entry) => entry.id === id);
    if (!item) { sendJson({ ok: false, code: 'PROMPT_MODULE', error: `没有规则模块 ${id}` }, 404); return; }
    // P6：关掉的段不再可读（主人关掉就是关掉；门禁默认下线，不会把自己锁死）。
    if (!item.enabled) {
      sendJson({ ok: false, code: 'PROMPT_MODULE_DISABLED', error: `这段已关闭：${id}`, hint: '先在提示词注入里启用它' }, 409);
      return;
    }
    if (typeof notePromptRead === 'function') {
      try { notePromptRead(key, item.id); } catch {}
    }
    // P6 类型 5：工具指针只能调工具；回读段只返回本轮快照。
    if (item.type === 5 && item.pointer?.mode === 'tool') {
      sendJson({
        ok: false,
        code: 'PROMPT_USE_TOOL',
        error: `这段要用 ${item.pointer.tool} 读，不是 home_prompt`,
        tool: item.pointer.tool,
        args: item.pointer.args || '',
        hint: `调用 ${item.pointer.tool}${item.pointer.args ? `（${item.pointer.args}）` : ''}`,
      }, 409);
      return;
    }
    if (item.type === 5 && item.pointer?.mode === 'readback') {
      const runtime = readRuntimeSegment(characterId, key, item.id);
      if (!runtime.ok) { sendJson(runtime, 409); return; }
      sendJson({
        ok: true, id: item.id, title: item.title, body: runtime.text, chars: runtime.chars,
        source: 'runtime', capturedAt: runtime.capturedAt, type: item.type, typeLabel: item.typeLabel,
      });
      return;
    }
    // 类型 1/2/3/4：正文（模板里的 {{pointerIndex}} 现场渲染成启用清单；
    // P44 起把身份变量 characterName/owner 也现场渲染，避免 home_prompt(read) 露出 {{…}}）。
    let bodyText = String(item.body ?? '');
    if (bodyText.includes('{{pointerIndex}}')) {
      bodyText = bodyText.replace(/\{\{\s*pointerIndex\s*\}\}/g, buildPointerIndex(modules.segments));
    }
    if (/\{\{\s*(?:characterName|owner)\s*\}\}/.test(bodyText)) {
      bodyText = renderPromptReadVars(bodyText, { characterDir: chDir, platform: principal.id });
    }
    if (item.id === 'spine-heartbeat' && bodyText.includes('{{heartbeatText}}')) {
      try {
        const state = readSubsystemState(chDir, characterId);
        const heartbeatText = String(state?.kernel?.heartbeatText ?? '').trim();
        bodyText = bodyText.replace(/\{\{\s*heartbeatText\s*\}\}/g, heartbeatText || '（暂无心跳；先 wait 一次）');
      } catch {
        bodyText = bodyText.replace(/\{\{\s*heartbeatText\s*\}\}/g, '（暂无心跳）');
      }
    }
    sendJson({
      ok: true, id: item.id, title: item.title, body: bodyText, chars: bodyText.length,
      source: 'body', type: item.type, typeLabel: item.typeLabel,
      tool: item.pointer?.mode === 'tool' ? item.pointer.tool : '',
    });
  }

  /**
   * P6：插件（主循环/B站/工作）把本轮运行时快照写进桥接内存。
   * 只接受本机 console token；body `{key, segments:[{id,text}]}`；不落盘、不写日志。
   */
  async function promptRuntime(req, res, url, sendJson) {
    if (String(req.method).toUpperCase() !== 'POST') {
      sendJson({ ok: false, code: 'PROMPT_RUNTIME_METHOD', error: '只接受 POST' }, 405);
      return;
    }
    let body;
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    } catch { sendJson({ ok: false, code: 'PROMPT_RUNTIME_JSON', error: '请求体不是合法 JSON' }, 400); return; }
    const key = String(body?.key ?? '').trim();
    if (!key || !parseSubsystemKey(key)) {
      sendJson({ ok: false, code: 'PROMPT_RUNTIME_KEY', error: 'key 不是合法会话 key' }, 400);
      return;
    }
    const segments = Array.isArray(body?.segments) ? body.segments : null;
    if (!segments) {
      sendJson({ ok: false, code: 'PROMPT_RUNTIME_SEGMENTS', error: 'segments 必须是数组' }, 400);
      return;
    }
    if (segments.length > 50) {
      sendJson({ ok: false, code: 'PROMPT_RUNTIME_TOO_MANY', error: '一次最多 50 段' }, 400);
      return;
    }
    const characterId = (() => { try { return readCurrentCharacter()?.id || ''; } catch { return ''; } })();
    if (!characterId) {
      sendJson({ ok: false, code: 'PROMPT_RUNTIME_NO_CHARACTER', error: '还没有当前角色' }, 409);
      return;
    }
    const result = rememberRuntimeSegments(characterId, key, segments);
    sendJson({ ok: true, ...result, key });
  }

  /** 语言模式：QQ/B站 读模式正文或对话参考；正文/示例一律不内联。 */
  async function languageMode(req, res, url, sendJson) {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const request = resolveRequest(key, req.headers?.['x-agent-token']);
    const principal = request.principal;
    if (!principal) {
      sendJson({ ok: false, code: 'LANGUAGE_PRINCIPAL', error: '缺少有效会话令牌' }, 403);
      return;
    }
    if (typeof requireCapability === 'function') {
      const check = requireCapability(principal, 'language.read');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
    }
    const chDir = request.chDir;
    if (!chDir) { sendJson({ ok: false, code: 'LANGUAGE_NO_CHARACTER', error: '还没有当前角色' }, 409); return; }
    let body;
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    } catch { sendJson({ ok: false, code: 'LANGUAGE_JSON', error: '请求体不是合法 JSON' }, 400); return; }
    const action = String(body?.action ?? url.searchParams.get('action') ?? 'list').trim();
    const ensured = ensureLanguageModes(chDir);
    const initNote = ensured.ok ? '' : '部分语言模式初始化失败，可去「技巧」页检查';
    if (action === 'list') {
      const modes = readLanguageModes(chDir);
      sendJson({
        ok: true,
        ...modes,
        created: ensured.created,
        examplesCreated: ensured.examplesCreated,
        ...(initNote ? { hint: initNote } : {}),
      });
      return;
    }
    const mode = String(body?.mode ?? url.searchParams.get('mode') ?? '').trim();
    const audience = String(body?.audience ?? url.searchParams.get('audience') ?? 'owner').trim();
    if (action === 'read') {
      const result = readLanguageModeBody(chDir, mode, audience);
      if (!result.ok) { sendJson(result, result.code === 'LANGUAGE_NOT_FOUND' ? 404 : 400); return; }
      sendJson({
        ok: true,
        ...result,
        hint: '正文已取到；要换风格就再调一次 home_language_mode，不用记住上一份。',
      });
      return;
    }
    if (action === 'examples') {
      const result = readLanguageModeExamples(chDir, mode, audience, {
        offset: body?.offset, limit: body?.limit,
      });
      if (!result.ok) { sendJson(result, 400); return; }
      sendJson({
        ok: true,
        ...result,
        hint: result.nextOffset != null ? `还有更多，用 offset=${result.nextOffset} 继续读。` : '对话参考按需读，不要每轮都读全文。',
      });
      return;
    }
    sendJson({ ok: false, code: 'LANGUAGE_ACTION', error: 'action 只支持 list / read / examples' }, 400);
  }

  /**
   * P74-R4：主人控制面（桌面控制台 x-console-token；手机走加密信封配对设备 action）的跨会话记忆审批接口。
   * 仅主人控制面：会话令牌一律拒绝；只读列表不含授权正文；批准必须显式 items/text（绝不自动给全部），
   * 由共享服务按 requester 策略+真空读快照；响应不回显授权正文。
   */
  async function memoryAccessOwner(req, res, url, sendJson) {
    if (req?.headers && req.headers['x-agent-token']) {
      sendJson({ ok: false, code: 'CONSOLE_ONLY', error: '主人审批接口只认控制台/配对手机，不接受会话令牌', hint: '模型请用 home_memory_access(action="submit"/"list") 提交/查看自己的申请，或 home_memory_deep(layer="grant") 消费自己的授权' }, 403);
      return;
    }
    const chDir = (() => { try { return String(currentCharacterDir() || ''); } catch { return ''; } })();
    if (!chDir) { sendJson({ ok: false, code: 'MEMORY_ACCESS_NO_CHARACTER', error: '还没有当前角色', hint: '先在角色卡页建一个角色' }, 409); return; }
    const method = String(req?.method || 'GET').toUpperCase();
    let body = {};
    if (method === 'POST') {
      let raw;
      try { raw = await readBody(req); } catch { sendJson({ ok: false, code: 'MEMORY_ACCESS_JSON', error: '请求体不是合法 JSON' }, 400); return; }
      if (typeof raw === 'string') {
        try { body = JSON.parse(raw || '{}'); } catch { sendJson({ ok: false, code: 'MEMORY_ACCESS_JSON', error: '请求体不是合法 JSON' }, 400); return; }
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) body = raw;
      if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
    }
    const qp = url?.searchParams;
    const action = String(body.action || qp?.get('action') || 'list').trim();
    const now = Date.now();
    if (action === 'list' || action === 'pending') {
      const result = ownerMemoryAccessList(chDir, {
        status: String(body.status || qp?.get('status') || '').trim(),
        limit: body.limit ?? qp?.get('limit'), now,
      });
      if (result.ok === false) { sendJson(result, 409); return; }
      sendJson({ ...result, action: 'list' });
      return;
    }
    if (action === 'approve') {
      const result = ownerMemoryAccessApprove(chDir, {
        requestId: String(body.requestId || '').trim(), items: body.items, text: body.text,
        ownerAnswer: String(body.ownerAnswer || '').trim(), reason: String(body.reason || '').trim(),
        by: 'owner-console', now,
      });
      if (result.ok) {
        const { grant, ...rest } = result;
        sendJson({ ...rest, grant: publicGrantMeta(grant) });
        return;
      }
      const status = result.code === 'MEMORY_ACCESS_NOT_FOUND' ? 404
        : result.code === 'MEMORY_ACCESS_EXPIRED' ? 410
          : ['MEMORY_ACCESS_DONE', 'MEMORY_ACCESS_NOT_ASKED'].includes(result.code) ? 409 : 400;
      sendJson(result, status);
      return;
    }
    if (action === 'reject') {
      const result = ownerMemoryAccessReject(chDir, {
        requestId: String(body.requestId || '').trim(),
        ownerAnswer: String(body.ownerAnswer || '').trim(), reason: String(body.reason || '').trim(),
        by: 'owner-console', now,
      });
      const status = result.ok ? 200
        : result.code === 'MEMORY_ACCESS_NOT_FOUND' ? 404
          : result.code === 'MEMORY_ACCESS_EXPIRED' ? 410
            : ['MEMORY_ACCESS_DONE', 'MEMORY_ACCESS_NOT_ASKED'].includes(result.code) ? 409 : 400;
      sendJson(result, status);
      return;
    }
    sendJson({ ok: false, code: 'MEMORY_ACCESS_OWNER_ACTION', error: '未知 action', hint: '支持 list / approve / reject' }, 400);
  }

  return { characterCard, innerState, skills, memoryDeep, memoryAccess, memoryAccessOwner, workFs, mailbox, consoleSay, prompt, promptRuntime, languageMode };
}
