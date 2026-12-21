import { compactModelMessage } from '../qq-model-view.js';
// P74-R9：生命睡眠期间的 QQ 唤醒重试定时器（每会话至多一个，unref；醒来后自动恢复投递）。
const lifeWakeRetryTimers = new Map();

import {
  PROMPT_SEGMENTS, SPINE_SEGMENTS, readLanguageModeDefaults, readPromptModules, spineQqLayout,
} from '../prompt-modules.js';
import { LANGUAGE_MODES, LANGUAGE_AUDIENCES } from '../language-modes.js';
import { composePrompt } from '../prompt-compose.js';
import { pendingOwnerRequests } from '../memory-access.js';
import { planFor } from '../prompt-plan.js';
import { qqSceneForReason } from '../prompt-scenarios.js';
import { subsystemsConfig, isOwnerPrivateKey, normalizeKernelConfig, ownerHotWindowMs, spineEnabledFor } from '../subsystems/config.js';
import { sessionKind, parseSessionKey } from '../qq-key.js';
import { localTimeBlock, resolveTimezone } from '../local-time.js';
import { rememberRuntimeSegments } from '../prompt-runtime.js';
import { resolveOwner } from '../prompt-vars.js';
import { readRelayTakeover } from '../relay-takeover.js';
import { relayPromptVars } from '../relay-policy.js';
import { readNote, renderPromptLine } from '../qq-notes.js';
import { sessionNoteReadable } from '../memory-policy.js';
import { selfIdentityPathForUin } from '../self-identity.js';
/**
 * @file src/bridge/wake.js
 * @role wake 提示词构建与发送：触发判定 / 快照 / 人格块 / prompt / 投递
 * @exports createWakeService
 * @note cfg/currentMode/self 变量/stickerEntries 晚初始化，每次调用取当前值。
 */
export function createWakeService(deps) {
  const { getCfg, getCurrentMode, getSocialV2, getSelfNickname, getSelfDisplayName, getSelfUserId, getSelfUserIdFor = null, getSelfNicknameFor = null, getSelfDisplayNameFor = null, getStickerEntries, getState, setLastWakePromptMeta, socialV2, pendingWakeKeys, sessionWakeIds, sessionCharacterIds, saveSocialV2State, getSocialV2State, armPendingWakeLease, disarmPendingWakeLease, cancelReplyCheckV2, setupSleepTimerV2, deliverPrompt, tokenGuardCfg, tokenGuardWakeBlock, resetTokenTurn, isFreeWakeReason, isTimerWakeReason, isConversationBusyV2, busyReasonV2, qqSendChannelStatus, isSessionAllowedInCurrentMode, evaluateConversationFishGuard, fishGuardReasonText, isHardDirectWakeReason, hasStrictDirectUnread, isSmallGroupDirectWake, fishGuardDirectUnread, fishGuardOwnerUnread, groupProfile, atInfo, isDirectedAtAi, looksLikeUnfinished, suggestQuietMsV2, readRoleState, readRoleStateFor = null, roleHintForMode, currentRoleHintV2, composePersonaLayers, readCurrentCharacter, characterDirForSession = null, characterIdForSession = null, selfIdentityPath, selfIdentityPathForUin = null, buildSelfIdentityBlock, buildProvenanceBlock, adminPromptLine, memoryCardPromptBlock, buildStickerContext, buildStickerStrategyHint, stickerMatchFor, characterHomeMemoryBlock, characterHomeMemoryDigest, formatMemoryV2, formatParticipationV2, formatInitialPromptV2, closurePromptLineV2, voiceStatusLine, v2ToolEnabled, atomicWriteJson, STATE_DIR, biliMemory, log, logThrottled, getSlangEntries = null, buildSlangContext = null, alignmentBriefBlock = null } = deps;
  // NF-12：关键工厂运行时 fail-fast。
  for (const [name, value] of Object.entries({ getCfg, getState, getSocialV2State, deliverPrompt, saveSocialV2State, log, logThrottled })) {
    if (!value) throw new Error(`createWakeService: 缺少关键依赖 ${name}`);
  }
  const cfg = getCfg();
  /** P59-R10：同一个会话 key 属于哪个 QQ 号，就用哪个号的身份；单号/无通道回落全局。 */
  const selfUserIdFor = (key) => (typeof getSelfUserIdFor === 'function' ? getSelfUserIdFor(key) : getSelfUserId());
  /** P59-R11：昵称/角色名/目录也按会话所属通道取（单号/无映射逐字不变）。 */
  const selfNicknameFor = (key) => (typeof getSelfNicknameFor === 'function' ? getSelfNicknameFor(key) : getSelfNickname());
  const selfDisplayNameFor = (key) => (typeof getSelfDisplayNameFor === 'function' ? getSelfDisplayNameFor(key) : getSelfDisplayName());
  const roleStateFor = (key) => (typeof readRoleStateFor === 'function' ? readRoleStateFor(key) : readRoleState());
  const characterDirFor = (key) => {
    if (typeof characterDirForSession === 'function') {
      try { const dir = String(characterDirForSession(key) || '').trim(); if (dir) return dir; } catch {}
    }
    try { return String(readCurrentCharacter?.()?.dir || ''); } catch { return ''; }
  };
  const characterIdFor = (key) => {
    if (typeof characterIdForSession === 'function') {
      try { const id = String(characterIdForSession(key) || '').trim(); if (id) return id; } catch {}
    }
    try { return String(readCurrentCharacter?.()?.id || ''); } catch { return ''; }
  };

  function evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = selfUserIdFor(key);
    const stickerEntries = getStickerEntries();
    const state = getState();
    if (kind === 'private') return 'private';
    const tr = st.wakeConfig?.triggers ?? {};
    const groupProfileNow = groupProfile(key, st);
    const large = groupProfileNow.large;
    if (tr.anyMessage && !large) return 'anyMessage';
    if (tr.atMention) {
      // self_id 缺失时回退登录后拿到的 selfUserId；原始 at 段比渲染后的昵称/群名片可靠。
      const atSelf = atInfo(event?.message, [event?.self_id, selfUserId]).atSelf;
      if (atSelf || quoteTargetIsSelf) return 'atMention';
    }
    if (tr.nameMention && selfNickname) {
      // 用 plainContent（当前消息自己的文字）：textContent 含 `[引用 某人：原文]`，
      // 引用一条恰好提到机器人昵称的旧消息不该算「叫了名字」（那是被动触发的付费回合）。
      const lower = String(plainContent ?? '').toLowerCase();
      if (lower.includes('@' + selfNickname.toLowerCase()) || lower.includes(selfNickname.toLowerCase())) return 'nameMention';
    }
    if (!large && Array.isArray(tr.keywords) && tr.keywords.length) {
      const lower = String(plainContent ?? '').toLowerCase();
      for (const kw of tr.keywords) {
        const kwStr = String(kw ?? '').toLowerCase();
        if (!kwStr) continue;
        // 短英文/数字关键词（如 DS/R1）用词边界匹配，避免 ADS/BDSM/DSL 误触发。
        if (/^[a-z0-9]+$/.test(kwStr) && kwStr.length <= 4) {
          if (new RegExp(`\\b${kwStr}\\b`, 'i').test(lower)) return `keyword:${kw}`;
        } else if (lower.includes(kwStr)) {
          return `keyword:${kw}`;
        }
      }
    }
    if (!large && tr.question && isDirectedAtAi(plainContent)) return 'question';
    if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) {
      const speakerId = String(event?.user_id ?? event?.sender?.user_id ?? '');
      if (speakerId && tr.speakerIds.some((id) => String(id) === speakerId)) {
        const senderLabel = event?.sender?.card || event?.sender?.nickname || speakerId;
        return `speaker:${senderLabel}`;
      }
    }
    if (!large && Number(tr.probability) > 0 && Math.random() < Number(tr.probability)) return 'probability';
    return null;
  }

  // Only messages actually offered to the model authorize cursor-based acknowledgement.
  // Keep this receipt in memory: after a restart the model must fetch unread again.
  /**
   * 本轮「还没看过」的未读：seq 高于模型已看水位。
   * 为什么需要它：回合进行中到的消息无法推进当前回合上下文（DSH 没有插话接口），
   * 只能在每个工具返回里提醒模型「还有 N 条没看，想看就现在调 wait/unread」，
   * 否则模型以为没消息，直接收尾，只能等 turn/end 再被唤醒一次（2026-10-31 用户反馈）。
   */
  function unseenUnreadV2(st) {
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = getSelfUserId();
    const stickerEntries = getStickerEntries();
    const state = getState();
    const through = readThroughSeqV2(st);
    return (Array.isArray(st?.unread) ? st.unread : [])
      .filter((m) => m && m.isSelf !== true && Number.isSafeInteger(m.seq) && m.seq > through);
  }

  function unreadNoticeV2(st) {
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = getSelfUserId();
    const stickerEntries = getStickerEntries();
    const state = getState();
    const unseen = unseenUnreadV2(st);
    if (!unseen.length) return null;
    return {
      unseenCount: unseen.length,
      unreadNotice: `还有 ${unseen.length} 条本轮还没看过的消息（seq ${unseen[0].seq}~${unseen[unseen.length - 1].seq}）。想看就现在调用 qq_wait_for_messages(purpose="messages") 或 qq_get_unread_messages，不要等下一轮。`,
    };
  }

  function readThroughSeqV2(st, additional = []) {
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = getSelfUserId();
    const stickerEntries = getStickerEntries();
    const state = getState();
    const seen = new Set(st.modelSeenSeqs || []);
    for (const msg of additional) if (Number.isSafeInteger(msg?.seq) && msg.seq > 0) seen.add(msg.seq);
    const seqs = st.unread.map((m) => m.seq).filter((seq) => Number.isSafeInteger(seq) && seq > 0);
    const lowestBuffered = seqs.length ? Math.min(...seqs) : Infinity;
    const lastUnread = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
    // S1：折叠不再从 buffer 删除消息，但被折叠的更早消息对模型来说等同于“已越过”，
    // 用 foldedThroughSeq 记录这个水位，mark_read 才不会被卡在最老那条上。
    const foldedThrough = Number.isSafeInteger(st.foldedThroughSeq) ? st.foldedThroughSeq : 0;
    let through = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
    // A seq may be reached only when it was offered to the model, when the buffer
    // no longer holds it at all (evicted by unreadLimit), or when it was folded out of
    // the displayed wake window (foldedThroughSeq). Scoping the skip to the real buffer
    // range is what keeps this from ever stepping over a still-pending message.
    const reachable = (seq) => seen.has(seq)
      || ((seq < lowestBuffered || seq <= foldedThrough) && seq <= lastUnread);
    while (through < lastUnread && reachable(through + 1)) through += 1;
    return through;
  }

  function noteModelMessagesV2(st, messages) {
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = getSelfUserId();
    const stickerEntries = getStickerEntries();
    const state = getState();
    // Bound receipts by the actual unread buffer; historical/self messages need no receipt.
    const unread = new Set(st.unread.map((m) => m.seq));
    st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
    for (const msg of messages) {
      if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
    }
    return readThroughSeqV2(st);
  }

  function requestedReadThroughSeqV2(st, body, isAgent) {
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = getSelfUserId();
    const stickerEntries = getStickerEntries();
    const state = getState();
    if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) return null;
    const seq = body.throughSeq;
    const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
      const error = new Error('throughSeq 必须是不超过已展示连续消息水位的非负安全整数；请先读取未读消息并使用返回的 readThroughSeq');
      error.statusCode = 400;
      throw error;
    }
    return seq;
  }

  function acknowledgeMessagesV2(st, throughSeq) {
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = getSelfUserId();
    const stickerEntries = getStickerEntries();
    const state = getState();
    const before = st.unread.length;
    if (throughSeq === null) {
      // Compatibility for console actions and old presets; new agents pass a cursor.
      st.unread = [];
      st.lastReadThroughSeq = st.lastUnreadSeq;
    } else {
      st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
      st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
    }
    noteModelMessagesV2(st, []);
    return before - st.unread.length;
  }

  // 2026-10-26：唤醒快照只装"最近的一窗"，更早的未读被折叠。这段提示词必须讲清楚
  // "别回去逐条回"，否则模型看到 partial 就以为要先补读老消息。
  function wakeFoldedNoticeV2(folded) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = getSelfUserId();
    const stickerEntries = getStickerEntries();
    const state = getState();
    if (!(Number(folded?.count) > 0)) return '';
    return `\n【更早的未读已折叠】${folded.count} 条更早的未读没有展开（本地 seq ${folded.fromSeq ?? '?'}–${folded.toSeq ?? '?'}）。它们只是背景，默认**不要**回头逐条回复；本次先跟上面快照里的最近消息走。确实需要背景时才用 qq_get_recent_messages 往前翻。`;
  }

  function buildWakeSnapshotV2(key) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = selfUserIdFor(key);
    const stickerEntries = getStickerEntries();
    const state = getState();
    const context = cfg.socialV2?.context ?? {};
    if (context.inlineWakeMessages === false || (!v2ToolEnabled('getUnread') && !v2ToolEnabled('getRecent'))) return null;
    const st = getSocialV2State(key);
    const bounded = (name, fallback, min, max) => {
      const value = Number(context[name] ?? fallback);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
    };
    const maxChars = bounded('wakeMaxChars', 6000, 500, 20000);
    const maxUnread = bounded('wakeMessageLimit', 12, 1, 100);
    const maxRecent = bounded('wakeRecentLimit', 4, 0, 20);
    // 2026-10-26：**从最近往回看**（PITFALLS #76）。
    // 旧版是 `st.unread.slice(0, maxUnread)`（最早的在前）：群里积压一多，被 @ 叫醒时
    // 她先看到的是十几条老消息、最新那条（也就是叫她的那条）反而进不了快照 ——
    // 表现就是"一进来先回老远的消息"。
    // 现在：窗口之外的**更早未读在唤醒时折叠**（从 buffer 摘掉并记进 packet.folded），
    // 只保留最近 maxUnread 条。这样既满足"从最近往回看"，又保住 readThroughSeq 的连续回执语义
    // （被折叠的消息低于 lowestBuffered，按既有规则可被越过，不会卡住 mark_read）。
    // 想恢复旧行为：`socialV2.context.wakeFoldOld = false`。
    let folded = null;
    // 折叠只影响“这次给模型看的窗口”，**不改 st.unread**（S1：投递失败不能丢消息）。
    // mark_read 仍按 seq 越过被折叠的更早消息；模型通过 folded 提示知道它们存在。
    let unreadWindow = st.unread;
    if (context.wakeFoldOld !== false && v2ToolEnabled('getUnread') && st.unread.length > maxUnread) {
      const dropCount = st.unread.length - maxUnread;
      const dropped = st.unread.slice(0, dropCount);
      unreadWindow = st.unread.slice(dropCount);
      const first = dropped[0];
      const last = dropped[dropped.length - 1];
      folded = {
        count: dropCount,
        fromSeq: Number.isSafeInteger(first?.seq) ? first.seq : null,
        toSeq: Number.isSafeInteger(last?.seq) ? last.seq : null,
        fromAt: first?.at ?? first?.time ?? null,
        toAt: last?.at ?? last?.time ?? null,
      };
      // 记录“这些更早的消息已被折叠出窗口”，供 readThroughSeq/mark_read 连续推进；
      // 只记水位，不删消息（S1）。
      if (Number.isSafeInteger(folded.toSeq)) {
        st.foldedThroughSeq = Math.max(Number(st.foldedThroughSeq) || 0, folded.toSeq);
      }
    }
    const groupMatch = sessionKind(key) === 'group' ? parseSessionKey(key) : null;
    const groupName = groupMatch ? String(groupProfile(key, st).name || '') : '';
    const packet = { conversationKey: key, groupName, messages: [], recent: [], unreadCount: unreadWindow.length, includedUnreadCount: 0, readThroughSeq: readThroughSeqV2(st), partial: unreadWindow.length > 0, folded };
    const tryAdd = (field, msg) => {
      const previousThrough = packet.readThroughSeq;
      packet[field].push(compactModelMessage(msg));
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = readThroughSeqV2(st, [...packet.messages, ...packet.recent]);
      packet.partial = packet.messages.length < unreadWindow.length;
      if (JSON.stringify(packet).length <= maxChars) return true;
      packet[field].pop();
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = previousThrough;
      packet.partial = packet.messages.length < unreadWindow.length;
      return false;
    };
    if (v2ToolEnabled('getUnread')) {
      // Oldest unread first: a budget cutoff must not silently acknowledge unseen messages.
      for (const msg of unreadWindow.slice(0, maxUnread)) if (!tryAdd('messages', msg)) break;
    }
    if (v2ToolEnabled('getRecent') && maxRecent > 0) {
      const unread = new Set(st.unread.map((m) => m.seq));
      // 折叠掉的更早未读不能从这里"绕回来"（它们还留在 recentMessages 里）。
      // 只补比折叠范围更新的、且不在未读里的消息（= 已经读过的上下文）。
      const floorSeq = Number.isSafeInteger(folded?.toSeq) ? folded.toSeq : 0;
      const recent = st.recentMessages
        .filter((m) => !Number.isSafeInteger(m.seq) || (!unread.has(m.seq) && m.seq > floorSeq))
        .slice(-maxRecent);
      for (const msg of recent.reverse()) if (!tryAdd('recent', msg)) break;
      packet.recent.reverse();
    }
    return packet;
  }

  function replyTimingV2(st) {
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = getSelfUserId();
    const stickerEntries = getStickerEntries();
    const state = getState();
    const minimum = Number(cfg.socialV2?.wait?.minQuietAfterNewMs);
    const minQuietMs = Number.isFinite(minimum) ? Math.max(0, minimum) : 10000;
    const maxQuietMs = Math.max(minQuietMs, Math.min(120000, Number(cfg.socialV2?.wait?.maxMs) || 600000));
    const quietMs = Math.min(maxQuietMs, Math.max(minQuietMs, Math.round(suggestQuietMsV2(st)) || 0));
    const value = Number(st.lastIncomingAt);
    const elapsedMs = Number.isFinite(value) && value > 0 ? Math.max(0, Date.now() - value) : 0;
    return { purpose: 'reply', quietMs, remainingQuietMs: Math.max(0, quietMs - elapsedMs) };
  }

  // 机器人自己的身份（昵称 + QQ 号）。**必须显式写进 prompt**：
  // agent 能看到的消息里只有 "@樰" 这串文本，没人告诉它"樰"就是它自己，于是它会把
  // @自己 当成 @别人、已读不回（issue #29）。群名片可能与昵称不同，但 at/引用段里
  // 带的是 QQ 号，所以两条都给。
  function selfIdentityTextV2(key = '') {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const selfNickname = selfNicknameFor(key);
    const selfDisplayName = selfDisplayNameFor(key);
    const selfUserId = selfUserIdFor(key);
    const stickerEntries = getStickerEntries();
    const state = getState();
    const name = String(selfDisplayName || '').trim();
    const id = String(selfUserId || '').trim();
    if (!name && !id) return '';
    const label = name ? `「${name}」` : '（昵称未取到）';
    const idText = id ? `（QQ ${id}）` : '';
    const callBits = name
      ? `消息里出现「@${name}」、有人叫「${name}」、或引用我的消息，指的都是我 —— 不要当成别人`
      : '被 @、被叫到我的昵称、或引用我的消息，指的都是我 —— 不要当成别人';
    return `【我的身份】我在 QQ 上的昵称是${label}${idText}。${callBits}；群名片可能与昵称不同，at/引用段里带${id ? ` ${id} ` : '我的 QQ 号'}就是在叫我。\n\n`;
  }

  // 每次唤醒都明确告诉模型“这是哪个群/私聊”，避免多群上下文混成一团。
  function conversationIdentityLineV2(key) {
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = selfUserIdFor(key);
    const stickerEntries = getStickerEntries();
    const state = getState();
    const target = String(key ?? '').trim();
    if (!target) return '';
    const parsedTarget = parseSessionKey(target);
    if (!parsedTarget) return '';
    if (parsedTarget.kind === 'private') {
      return `【当前会话】QQ 私聊｜private:${parsedTarget.id}\n\n`;
    }
    const gid = parsedTarget.id;
    const profile = groupProfile(target, getSocialV2State(target));
    const name = String(profile.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const members = Number(profile.memberCount) || 0;
    return `【当前群】QQ 群${name ? `「${name}」` : '（群名未取到）'}｜group:${gid}${members ? `｜成员 ${members}` : ''}\n\n`;
  }

  // 把 QQ 昵称/号落给 B站 侧：B站 会话跑在插件进程里，拿不到网关登录信息，
  // 认「自己的 QQ 资料卡截图」就缺这两个锚点（2026-10-23 用户要求跨平台互认）。
  // 只在内容变化时写盘，失败不影响主流程（B站 侧读不到时会退化成只有 B站 锚点）。
  // P59-R11：按账号各存一份（同号两角色不会互相覆盖），主通道同时写旧文件做兼容副本。
  let lastSelfIdentityStamp = '';
  function saveQqSelfIdentity(channel = null) {
    const currentMode = getCurrentMode();
    const uin = String(channel?.uin ?? '').trim();
    const nickname = String(
      (channel?.selfDisplayName ?? channel?.selfNickname ?? getSelfDisplayName()) || '',
    ).trim();
    const scopedId = String(channel?.selfUserId ?? '').trim();
    const userId = scopedId || (/^\d{5,12}$/.test(uin) ? uin : String(getSelfUserId() ?? '').trim());
    const payload = {
      nickname: String(nickname || '').trim(),
      userId: String(userId || '').trim(),
      updatedAt: new Date().toISOString(),
    };
    if (!payload.nickname && !payload.userId) return;
    const stamp = `${uin}|${payload.nickname}|${payload.userId}`;
    if (stamp === lastSelfIdentityStamp) return;
    const targets = [];
    if (/^\d{5,12}$/.test(uin) && typeof selfIdentityPathForUin === 'function') {
      targets.push(selfIdentityPathForUin(STATE_DIR, uin));
    }
    // 旧文件 = 主通道副本：单号/B站 侧旧读者仍读它；没有通道信息时也维持旧行为。
    if (!uin || channel?.isPrimary === true) targets.push(selfIdentityPath(STATE_DIR));
    try {
      for (const file of targets) atomicWriteJson(file, payload);
      lastSelfIdentityStamp = stamp;
    } catch (error) {
      log(`写 state/self-identity*.json 失败（不影响主流程）：${error?.message ?? error}`);
    }
  }

  // 唤醒提示词里的「随身身份证」。
  // 背景（2026-11-01）：以前这里只有一句「完整角色卡请调用 qq_get_prompt 查看」，
  // 实测模型几乎不调这个工具（state/tool-calls.jsonl：1830 次工具调用里只有 10 次，
  // 2026-11-01 当天 0 次），于是「她不知道自己是谁」成了常态。
  // 现在改走 A1：唤醒侧直接印一份人格卡正文，和 qq_get_prompt 同源
  // （都经 composePersonaLayers 组装），不是手抄两遍 —— 改卡不会漂。
  // 预算沿用 role.maxInjectChars（默认 6000 字）；全量 / 场景语气 / 推荐值仍由工具提供。
  function personaWakeBlockV2(key) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const selfNickname = selfNicknameFor(key);
    const selfDisplayName = selfDisplayNameFor(key);
    const selfUserId = selfUserIdFor(key);
    const stickerEntries = getStickerEntries();
    const state = getState();
    const roleState = roleStateFor(key);
    // V2 指针模式：唤醒第一屏只给身份锚点 + 地址 + 循环，不再印整张卡。
    if (cfg.characterHome?.pointerMode !== false) {
      const pointer = currentRoleHintV2(key);
      if (pointer) {
        const name = roleState.role || roleStateFor(key)?.role || '（未命名角色）';
        return `【当前角色】${name}\n${pointer}\n`;
      }
    }
    let card = '';
    try {
      card = roleHintForMode('v2', key, 'full', { personaOnly: true });
    } catch (error) {
      log(`唤醒人格卡组装失败（降级为指针）：${error?.message ?? error}`);
    }
    if (!card) {
      // 没有卡（角色名为空 / 文件读不到）时保持旧行为，至少给个指针。
      return roleState.role ? `【当前角色】${roleState.role}（完整角色卡请调用 qq_get_prompt 查看）\n\n` : '';
    }
    const name = roleState.role || '（未命名角色）';
    return `【当前角色】${name}\n${card}\n（完整角色卡 / 场景语气 / 推荐值 / 可用工具：可调用 qq_get_prompt 查看）\n\n`;
  }

  /** P8：QQ 身份块（角色/主人/昵称/群聊或私聊）。不写对方 QQ 号。 */
  function buildHeadTextV2(key, st, { roleState = {}, characterDir = '', lastMsg = null } = {}) {
    const cfg = getCfg();
    const selfNickname = selfNicknameFor(key);
    const selfDisplayName = selfDisplayNameFor(key);
    const selfUserId = selfUserIdFor(key);
    const ownerText = String(resolveOwner({ characterDir, config: cfg }) || '主人').trim();
    const roleName = String(roleState.role || roleStateFor(key)?.role || '（未命名角色）').trim();
    const selfNameRaw = String(selfDisplayName || selfNickname || '').trim();
    const selfIdText = selfUserId ? `（QQ ${selfUserId}）` : '';
    const selfLine = (selfNameRaw || selfIdText)
      ? `昵称「${selfNameRaw || '（未命名）'}」${selfIdText}；@/叫名字/引用我的消息，都是叫我。\n`
      : '';
    let sceneLine;
    if (sessionKind(key) === 'private') {
      const peer = String(lastMsg?.sender || '').trim() || '对方';
      sceneLine = `【当前会话】QQ 私聊｜对端：${peer}`;
    } else {
      let gp = {};
      try { gp = groupProfile(key, st) || {}; } catch {}
      const gname = String(gp.name || '').trim();
      const members = Number(gp.memberCount) || 0;
      sceneLine = `【当前会话】群聊${gname ? `「${gname}」` : ''}${members ? `｜成员 ${members}` : ''}`;
    }
    const adminLine = typeof adminPromptLine === 'function' ? String(adminPromptLine(true) || '').trim() : '';
    return `我是「${roleName}」的 QQ 面，不是我的主循环、不是 AI/客服；主人：${ownerText}。\n${selfLine}${sceneLine}`
      + (adminLine ? `\n${adminLine}` : '');
  }

  function buildWakePromptV2(key, reason, extra = {}) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = selfUserIdFor(key);
    const stickerEntries = getStickerEntries();
    const state = getState();
    const roleState = roleStateFor(key);
    // 模型只从工具时间看到 UTC；唤醒必须先把“现在几点”说清楚，否则它会差 8 小时。
    const timeLine = `${localTimeBlock(Date.now(), resolveTimezone(cfg))}\n\n`;
    const st = getSocialV2State(key);
    const tokenLine = `【会话令牌】${st.agentToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    // 注意：黑话表不在这里注入，deliverPromptNow 的 withSlangContext 会统一注入，
    // 避免唤醒 prompt 出现两份黑话表。
    const participationText = formatParticipationV2(st);
    const participationLine = participationText ? `${participationText}\n\n` : '';
    // P55-R7：同类账号保护是纯代码硬闸，不再往提示词里塞「同类账号/鱼群保护」行。
    // 入站/唤醒/发送三处仍由 evaluateConversationFishGuard / fishGuardSendBlock 硬拦。
    const tg = tokenGuardCfg();
    const maxOutbound = Math.max(1, Number(tg.maxOutboundPerTurn) || 8);
    const stickerCfg = cfg.socialV2?.sticker ?? {};
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
    const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
    const lastAiMin = st.lastAiReplyAt ? Math.max(0, Math.round((Date.now() - Number(st.lastAiReplyAt)) / 60000)) : null;
    const unreadCount = (st.unread || []).length;
    const lastFromLine = lastMsg
      ? `；最近一条来自 ${String(lastMsg.sender || '未知')}：${String(lastMsg.text || lastMsg.plain || '').slice(0, 30)}`
      : '';
    const unfinishedLine = lastMsg && looksLikeUnfinished(String(lastMsg.tail || lastMsg.plain || lastMsg.text || ''))
      ? '；对方可能没说完'
      : '';
    const lastAiLine = lastAiMin != null ? `；我上次发言 ${lastAiMin} 分钟前` : '';
    // 表情匹配：把最近几条群友消息喂给本地语义索引，算出最贴合的 1~2 张（含编号）。
    // 只做推荐，不自动发 —— 与「表情是软策略、发不发由 AI 判断」的定位保持一致。
    // 没算出 0.34 以上相似度的就不注入，省 token 也避免「硬凑一张」。
    // 与 wait/unread 共用 stickerMatchFor，避免「唤醒时看得到、等消息时看不到」的分叉。
    const wakeStickerMatch = stickerMatchFor([
      ...(Array.isArray(st.recentMessages) ? st.recentMessages : []).filter((m) => m && !m.isSelf).slice(-4),
      ...(Array.isArray(st.unread) ? st.unread : []).filter((m) => m && !m.isSelf).slice(-4)
    ]);
    const stickerMatchLine = wakeStickerMatch ? `${wakeStickerMatch.hint}\n\n` : '';
    const wc = st.wakeConfig || {};
    const wcTr = wc.triggers || {};
    const wcMode = wc.mode === 'active' ? '活跃' : '潜水';
    const wcTime = wc.infinite ? '无限' : (wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) ? `有限至 ${new Date(wc.sleepUntil).toLocaleString()}` : '未设时间');
    const wcTriggers = [];
    if (wcTr.atMention) wcTriggers.push('@');
    if (wcTr.nameMention) wcTriggers.push('名字');
    if (Array.isArray(wcTr.keywords) && wcTr.keywords.length) wcTriggers.push('关键词');
    if (wcTr.question) wcTriggers.push('提问');
    if (wcTr.poke) wcTriggers.push('拍一拍');
    if (Array.isArray(wcTr.speakerIds) && wcTr.speakerIds.length) wcTriggers.push(`指定成员(${wcTr.speakerIds.length}:${wcTr.speakerIds.join(',')})`);
    if (wcTr.anyMessage) wcTriggers.push('任意消息');
    if (Number(wcTr.probability) > 0) wcTriggers.push(`概率${wcTr.probability}`);
    const wakeTriggerText = wcTriggers.length ? `；触发：${wcTriggers.join('/')}` : '';
    // 操作者预写的「初始提示词」（圈子主题/群内氛围等）：**只在首次唤醒**注入。
    // 放在最前面几段（角色/令牌之后）而不是末尾，是为了让它在长 prompt 里足够显眼；
    // 后续唤醒不再带它 —— 那时它已经在这条 DSH 会话的上下文里了。
    const initialPromptText = reason === 'bootstrap' ? formatInitialPromptV2(key) : '';
    const initialPromptLine = initialPromptText ? `${initialPromptText}\n\n` : '';
    // P26：不再把 B站经历/brief/recall 塞进 QQ；只留一行身份锚点，让群友问起“B站那个号”时
    // 她知道那是自己，而不是另一个人。经历要读必须走跨会话申请。
    const biliSelf = (() => {
      try { return biliMemory?.selfInfo?.() || {}; } catch { return {}; }
    })();
    const maskMid = (mid) => {
      const value = String(mid ?? '');
      return value.length > 6 ? `${value.slice(0, 3)}****${value.slice(-3)}` : value;
    };
    const biliSelfLine = biliSelf.name
      ? `B站那边我的号：${biliSelf.name}${biliSelf.mid ? `（mid ${maskMid(biliSelf.mid)}）` : ''}。`
      : '';
    const memoryDigestText = (() => {
      if (typeof characterHomeMemoryDigest !== 'function') return '';
      try {
        return characterHomeMemoryDigest(key, { focusText: String(lastMsg?.text || lastMsg?.plain || '') });
      } catch {
        return '';
      }
    })();
    // ── 提示词段：运行时与预览共用 planFor 的 ids（顺序只来自 layout）──
    const currentDirForPlan = characterDirFor(key);
    // P55-R6：本会话技巧一行；空状态也注入，私聊用「对象口癖」措辞。
    // 读不到文件（还没记过）= 空状态；读坏了也不阻塞唤醒（这段只是提醒，不是硬依赖）。
    const notesLine = (() => {
      if (!currentDirForPlan) return '';
      const isPrivate = sessionKind(key) === 'private';
      const emptyLine = isPrivate ? '这个对象还没有口癖记录。' : '这个会话还没有技巧记录。';
      // P74-R3：小抄摘要进提示词前过 policy（QQ 会话只读自己 key；策略拒绝则不注入正文）。
      if (!sessionNoteReadable({ principal: { id: 'qq' }, key, targetKey: key, mode: 'default' })) return emptyLine;
      try {
        const note = readNote(currentDirForPlan, key);
        if (!note.entries.length) return emptyLine;
        const line = renderPromptLine(note);
        const withLabel = isPrivate ? `对象口癖：${line}` : line;
        return withLabel.length > 320 ? `${withLabel.slice(0, 319)}…` : withLabel;
      } catch {
        return emptyLine;
      }
    })();
    // P55-R8：reason → 场景（bootstrap/定时/补历史/被叫 4 类）；不再手写事件键表。
    // 空 reason 返回 ''（保持旧行为，只走 qq-wake-tail 兜底）；未知 reason 归「被叫」。
    const qqScenario = qqSceneForReason(reason);
    const preSleepMin = Math.round(preSleepMs / 60000);
    // P45-R4：只有主人私聊用 QQ 脊梁；群聊/别人私聊继续 DEFAULT_LAYOUTS.qq。
    const spineQq = isOwnerPrivateKey(key, cfg) && spineEnabledFor(cfg, 'qq');
    const qqSpineLayout = spineQq ? spineQqLayout(currentDirForPlan) : null;
    let ids = null;
    try {
      const plan = planFor({
        characterDir: currentDirForPlan,
        platform: 'qq',
        scenario: qqScenario,
        turn: 'first',
        layout: qqSpineLayout,
        extraDefs: spineQq ? SPINE_SEGMENTS : [],
      });
      if (plan.ok) ids = plan.ids;
    } catch { ids = null; }
    const clean = (value) => String(value ?? '').trim();
    const alignmentBlock = (() => {
      try {
        if (sessionKind(key) !== 'group') return '';
        return typeof alignmentBriefBlock === 'function' ? alignmentBriefBlock() : '';
      } catch { return ''; }
    })();
    const headText = buildHeadTextV2(key, st, { roleState, characterDir: currentDirForPlan, lastMsg });
    // P14-R4：把“当前模式 + 对谁”直接注入，不再靠模型自己记得去读。
    const language = qqLanguageContext(key, currentDirForPlan);
    const statusLines = [
      `未读 ${unreadCount} 条${lastFromLine}${unfinishedLine}${lastAiLine}。`,
      `唤醒：${wcMode}，${wcTime}${wakeTriggerText}。`,
    ];
    if (biliSelfLine) statusLines.push(biliSelfLine);
    const statusOwnerQQ = String(cfg.ownerQQ ?? '').trim();
    const statusOwnerPrivate = isOwnerPrivateKey(key, cfg);
    if (statusOwnerPrivate && currentDirForPlan) {
      try {
        const pendingOwner = pendingOwnerRequests(currentDirForPlan, { now: Date.now() });
        if (pendingOwner.length) {
          statusLines.push(`记忆申请：有 ${pendingOwner.length} 条等主人回复；主人这条消息可能是答复 → 必须 home_command(ask) 转给主循环判断，不要自己处理。`);
        }
      } catch {}
    }
    const closureText = clean(closurePromptLineV2(key, st));
    if (closureText) statusLines.push(closureText);
    if (sessionKind(key) === 'group') {
      if (participationLine) statusLines.push(participationLine);
      // P74-S6 R18：群策略事件块（明确告诉模型为何被叫醒；代码不自动生成/发送；她可决定不说）。
      if (reason === 'online_batch') statusLines.push('【长期在线 · 批量窗口】本群普通消息已累计到批次窗口/条数，叫醒你一次：先看本群近期公开上下文，再自行决定是否插话；想说就用正常发送工具，不想说可直接结束本轮。');
      else if (reason === 'proactive') statusLines.push('【主动开话题候选 · 主人允许的时段】现在是可以由你决定要不要在群里主动开口的候选时刻。可以决定不说：不发、不调用发送工具或直接结束本回合都算一次尝试（不会自动重试补足，也不绕过每日上限）；要说就必须用正常发送工具发给本群，内容由你定。');
    }
    if (stickerMatchLine) statusLines.push(stickerMatchLine);
    if (extra.foldedBlock) statusLines.push(String(extra.foldedBlock));
    if (extra.historyBlock) statusLines.push(String(extra.historyBlock));
    const statusText = statusLines.map((line) => clean(line)).filter(Boolean).join('\n');

    const relayCharacterId = characterIdFor(key);
    const ownerQQ = String(cfg.ownerQQ ?? '').trim();
    const isOwnerPrivate = isOwnerPrivateKey(key, cfg);
    const relay = isOwnerPrivate
      ? readRelayTakeover(STATE_DIR, { platform: 'qq', key, characterId: relayCharacterId })
      : null;
    const relayActive = isOwnerPrivate ? (relay ? relay.active !== false : true) : false;
    const providers = {
      'qq-time': clean(timeLine),
      'qq-head': clean(headText),
      'qq-token': clean(tokenLine),
      'qq-language-mode': language,
      'qq-status': clean(statusText),
      'qq-notes': notesLine ? { notesLine } : null,
      'qq-takeover': isOwnerPrivate ? { takeoverKey: key, ...relayPromptVars(relayActive) } : null,
      'memory-digest': memoryDigestText ? { memoryDigest: memoryDigestText } : null,
      'qq-initial-prompt': clean(initialPromptLine),
      'qq-alignment': alignmentBlock ? {} : null,
    };
    // P6：类型 5 回读段只存桥接内存，不内联；home_prompt(read) 取这一份。
    try {
      const characterId = characterIdFor(key);
      const readback = [];
      if (alignmentBlock) readback.push({ id: 'qq-alignment', text: alignmentBlock.trim() });
      if (readback.length) rememberRuntimeSegments(characterId, key, readback);
    } catch (error) {
      log(`[wake] 运行时回读写内存失败（不影响提示词）：${String(error?.message ?? error)}`);
    }
    const qqCfg = subsystemsConfig(cfg).qq;
    const maxWakeChars = Math.max(4000, Number(qqCfg?.maxWakeChars) || 60000);
    // P6：reason 尾巴已经是段清单的一部分，不再额外预留 2000；预算就是 maxWakeChars。
    // P74-R20/R21：安全边界/硬闸索引每轮不可裁，给合成预算一个能容下它们的最低值。
    const baseBudget = Math.max(4600, maxWakeChars);
    let composed;
    try {
      composed = composePrompt({
        characterDir: currentDirForPlan,
        scope: 'qq',
        variant: 'wake',
        turn: 'first',
        ids,
        layout: qqSpineLayout,
        extraDefs: spineQq ? SPINE_SEGMENTS : [],
        ctx: {
          preSleepMs,
          preSleepMin,
          maxOutbound,
          unreadCount,
          lastFromLine,
          unfinishedLine,
          lastAiLine,
          wakeMode: wcMode,
          wakeTime: wcTime,
          wakeTriggerText,
          wakeKey: key,
          reason,
        },
        providers,
        budget: { maxChars: baseBudget },
      });
    } catch (error) {
      log(`[wake] 提示词合成失败，回退到最简提示：${error?.message ?? error}`);
      composed = { ok: false, text: '', parts: [], chars: 0, trimmed: [], missing: [] };
    }
    const byId = Object.fromEntries((composed.parts ?? []).map((part) => [part.id, part.chars]));
    setLastWakePromptMeta({
      head: byId['qq-head'] ?? 0,
      framework: byId['qq-framework'] ?? 0,
      tools: byId['qq-tools'] ?? 0,
      materials: byId['qq-materials'] ?? 0,
      status: byId['qq-status'] ?? 0,
      notes: byId['qq-notes'] ?? 0,
      steps: byId['qq-wake-steps'] ?? 0,
      expression: byId['qq-expression'] ?? 0,
      boundary: byId['qq-boundary'] ?? 0,
      sceneModule: byId['qq-scene'] ?? 0,
      alignment: byId['qq-alignment'] ?? 0,
      token: byId['qq-token'] ?? 0,
      initialPrompt: byId['qq-initial-prompt'] ?? 0,
      base: composed.chars,
      budget: { maxWakeChars, baseBudget, baseChars: composed.chars, trimmed: composed.trimmed ?? [] },
      pointerMode: false,
      parts: (composed.parts ?? []).map((part) => ({ id: part.id, chars: part.chars })),
      missing: composed.missing ?? [],
    });
    if (composed.ok !== false) return composed.text;
    // 兜底：模块文件/角色目录异常时，至少给时间、身份和令牌。
    return `${timeLine}${headText}\n\n${tokenLine}`.trim();
  }



  function buildWakeReminderPromptV2(key) {
    const cfg = getCfg();
    const st = getSocialV2State(key);
    const tokenLine = `【会话令牌】${st.agentToken}（调用二代状态工具时请在参数中带上此令牌）`;
    const timeLine = localTimeBlock(Date.now(), resolveTimezone(cfg));
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
    const characterDir = characterDirFor(key);
    const roleState = roleStateFor(key);
    const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
    const headText = buildHeadTextV2(key, st, { roleState, characterDir, lastMsg });
    const providers = {
      'qq-time': timeLine,
      'qq-head': headText,
      'qq-token': tokenLine,
    };
    // 提醒也走段清单：layout 顺序 + 只保留 reminder 阶段；正文在 qq-reminder 段里可改。
    try {
      const plan = planFor({ characterDir, platform: 'qq', stage: 'reminder' });
      const composed = composePrompt({
        characterDir,
        scope: 'qq',
        variant: 'reminder',
        providers,
        ctx: { preSleepMs },
        ids: plan.ok ? plan.ids : null,
      });
      if (composed.ok !== false) return composed.text;
    } catch {}
    // 兜底：段文件读不到时，至少给时间/身份/令牌 + 默认提醒正文。
    const fallbackBody = String(
      PROMPT_SEGMENTS.find((item) => item.id === 'qq-reminder')?.factoryBody || '',
    ).replace(/\{\{preSleepMs\}\}/g, String(preSleepMs));
    return `${[timeLine, headText, tokenLine, fallbackBody].filter(Boolean).join('\n\n')}`;
  }

  /** 当前 QQ 语言模式；完整唤醒和续聊短提示共用同一份口径。 */
  function qqLanguageContext(key, characterDir) {
    try {
      const defaults = readLanguageModeDefaults(characterDir);
      const modeId = String(defaults?.qq || 'scene');
      const mode = LANGUAGE_MODES.find((item) => item.id === modeId) || LANGUAGE_MODES[2];
      const audienceId = sessionKind(key) === 'private' ? 'owner' : 'outsider';
      const audience = LANGUAGE_AUDIENCES.find((item) => item.id === audienceId) || LANGUAGE_AUDIENCES[1];
      return {
        mode: mode.id,
        modeLabel: mode.name.replace(/模式$/, ''),
        audience: audience.id,
        audienceLabel: audience.label,
      };
    } catch {
      return { mode: 'scene', modeLabel: '场景', audience: 'outsider', audienceLabel: '外人' };
    }
  }

  /** 续聊也要守的段：读当前角色覆盖，读不到用出厂正文；只取这一两条，不重发全套框架。 */
  function qqContinuationModuleBody(characterDir, id) {
    const fallback = String(PROMPT_SEGMENTS.find((item) => item.id === id)?.factoryBody || '');
    try {
      const store = readPromptModules(characterDir);
      const layout = Array.isArray(store.layout?.qq) ? store.layout.qq : [];
      // 主人关掉的段不硬塞回来；空布局/老数据按出厂处理。
      if (layout.length && !layout.includes(id)) return '';
      return String(store.segments?.[id]?.body || fallback);
    } catch {
      return fallback;
    }
  }

  /**
   * 同一 QQ 会话的后续唤醒：不重发框架/工具/角色卡/记忆清单，只给新消息快照 + 继续规则。
   * DSH 会话已经保留 system prompt 和上一轮上下文；只有会话被重建时才回退完整唤醒。
   */
  function buildContinuationPromptV2(key, reason, extra = {}) {
    const cfg = getCfg();
    const st = getSocialV2State(key);
    const timeLine = localTimeBlock(Date.now(), resolveTimezone(cfg));
    const snapshotBlock = String(extra.snapshotBlock ?? '').trim();
    const foldedBlock = String(extra.foldedBlock ?? '').trim();
    const historyBlock = String(extra.historyBlock ?? '').trim();
    const recentBlock = String(extra.recentBlock ?? '').trim();
    const characterDir = characterDirFor(key);
    const ownerPrivate = isOwnerPrivateKey(key, cfg);
    const hotWindowMs = ownerHotWindowMs(cfg);
    const hotWindowSec = Math.round(hotWindowMs / 1000);
    const language = qqLanguageContext(key, characterDir);
    const headText = buildHeadTextV2(key, st, { roleState: roleStateFor(key), characterDir });
    const notesLine = (() => {
      if (!characterDir) return '';
      if (!sessionNoteReadable({ principal: { id: 'qq' }, key, targetKey: key, mode: 'default' })) return '';
      try { const note = readNote(characterDir, key); return note.entries.length ? renderPromptLine(note) : ''; } catch { return ''; }
    })();
    // P55-R9：续接走段清单（turn=continue），骨架段不重发；不再手写 framework/tools/checklist。
    const plan = planFor({ characterDir, platform: 'qq', stage: 'wake', turn: 'continue' });
    const ids = plan.ok ? plan.ids : null;
    let composedText = '';
    try {
      const composed = composePrompt({
        characterDir, scope: 'qq', variant: 'wake', turn: 'continue', ids,
        providers: {
          'qq-time': timeLine,
          'qq-head': headText,
          'qq-token': `【会话令牌】${st.agentToken}（调用二代状态/发送工具时请在参数中带上此令牌）`,
          'qq-status': { statusText: `未读 ${(st.unread || []).length} 条；本次唤醒原因：${reason || 'new-message'}。` },
          ...(notesLine ? { 'qq-notes': { notesLine } } : {}),
          'qq-language-mode': language,
        },
        ctx: { preSleepMs: Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000), wakeKey: key, reason },
        budget: { maxChars: 1200 },
      });
      if (composed.ok !== false) composedText = composed.text;
    } catch {}
    const discipline = ownerPrivate
      ? `【续聊纪律】框架/工具/清单/边界不重读；像聊天，不像汇报。想等对方接话就 qq_wait_for_messages(purpose="messages")：等待不花 token，连续 5 分钟没有新消息会自动静默结束本轮（不会再多叫醒你），不需要告别或强行收尾；也可以只等更短一段。想稍后主动补一句，可传 followUpAfterMs 让代码到点叫你决定（不自动发送；对方上次发言后最多 2 次，新消息清零）。`
      : '【续聊纪律】框架/工具/清单/边界不重读；像聊天，不像汇报。想等对方接话就 qq_wait_for_messages(purpose="messages")：等待不花 token，连续 5 分钟没有新消息会自动静默结束本轮；群/普通私聊不需要为了结束而特别调用 close 或设置唤醒。';
    const tail = [
      discipline,
      'wait 返回 terminal（silence-expired）→ 不要发消息、不要补告别、直接结束本回合；返回新消息/提醒就继续处理。正常情况下想继续聊就继续 wait：不需要 set_wake_config 或 close。',
      foldedBlock,
      historyBlock,
      snapshotBlock,
      recentBlock,
    ].filter(Boolean);
    const base = composedText ? `【继续 · 同一段对话】\n\n${composedText}` : '【继续 · 同一段对话】';
    let tailFit = tail;
    // P74-R20/R21：安全边界与硬闸索引每轮都在，续接预算相应抬高，仍保留快照/补发提醒/最近记忆。
    const continuationCap = 2800;
    const room = continuationCap - base.length - 3;
    if (tail.join('\n\n').length > room) {
      const kept = [tail[0], tail[1], tail[2]];
      let rest = room - kept.join('\n\n').length - 6;
      if (rest > 80) kept.push(recentBlock.slice(0, Math.max(0, rest)));
      tailFit = kept.filter(Boolean);
    }
    return `${[base, ...tailFit].filter(Boolean).join('\n\n').slice(0, continuationCap - 1)}\n`;
  }

  async function sendWakePromptV2(key, reason) {
    const cfg = getCfg();
    const socialV2 = getSocialV2();
    const currentMode = getCurrentMode();
    const selfNickname = getSelfNickname();
    const selfDisplayName = getSelfDisplayName();
    const selfUserId = selfUserIdFor(key);
    const stickerEntries = getStickerEntries();
    const state = getState();
    if (cfg.socialV2?.enabled === false) return;
    if (currentMode !== 'reserved2' || socialV2.paused) return;
    const stForGuard = getSocialV2State(key);
    const autoWake = ['timeout', 'replyCheck', 'history', 'bootstrap'].includes(String(reason));
    const channel = qqSendChannelStatus(key);
    if (!channel.ok) {
      if (!stForGuard.channelGateLoggedAt || Date.now() - stForGuard.channelGateLoggedAt > 10 * 60 * 1000) {
        stForGuard.channelGateLoggedAt = Date.now();
        log(`[channel-gate] 跳过唤醒 ${key}（${reason}）：${channel.reason}；不创建 DSH 会话，避免空烧 token`);
      }
      return;
    }
    if (autoWake) {
      if (Number(stForGuard.wakeSuspendedUntil) > Date.now()) {
        if (!stForGuard.channelGateLoggedAt || Date.now() - stForGuard.channelGateLoggedAt > 10 * 60 * 1000) {
          stForGuard.channelGateLoggedAt = Date.now();
          log(`[channel-gate] 跳过唤醒 ${key}（${reason}）：发送失败后暂停中，约 ${Math.ceil((stForGuard.wakeSuspendedUntil - Date.now()) / 60000)} 分钟后重试`);
        }
        return;
      }
    }
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳过唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return;
    }
    const st = stForGuard;
    // 鱼群保护：定时器/主动机会在保护期内不唤醒；只有人类 @/名字/提问/拍一拍且已记录 bypass 才放行。
    const bypass = st.fishGuardBypass && Number(st.fishGuardBypass.until) > Date.now()
      && Date.now() - Number(st.fishGuardBypass.at || 0) < 10 * 60 * 1000
      && (st.fishGuardBypass.direct || st.fishGuardBypass.owner);
    const fishWake = evaluateConversationFishGuard(key, st, {
      directAddress: Boolean(bypass),
      isOwner: Boolean(st.fishGuardBypass?.owner && bypass),
    });
    if (fishWake.blocked) {
      log(`[鱼群保护] 跳过唤醒 ${key}（${reason}）：${fishGuardReasonText(fishWake) || '保护冷却中'}`);
      return;
    }
    // Token 防爆破：鱼群守则之后、真正投递之前。被拦时消息保留在未读，不烧模型回合。
    const groupProfileNow = groupProfile(key, st);
    const directWake = groupProfileNow.large
      ? (isHardDirectWakeReason(reason) || hasStrictDirectUnread(st.unread, { selfNickname }))
      : (isSmallGroupDirectWake(reason) || fishGuardDirectUnread(st) || fishGuardOwnerUnread(st) || Boolean(bypass));
    const tokenWake = tokenGuardWakeBlock(key, st, { direct: directWake, reason });
    if (tokenWake) {
      // 记下最近一次硬拦（额度用完这类）：以前只写日志，界面上什么都看不到。
      st.lastWakeBlock = {
        at: Date.now(),
        reason,
        guardReason: tokenWake.reason ?? 'guard',
        error: tokenWake.error,
        dayCount: tokenWake.dayCount ?? null,
        maxDay: tokenWake.maxDay ?? null,
      };
      logThrottled(`token-guard:${key}`, 10 * 60_000, `[token-guard] 跳过唤醒 ${key}（${reason}）：${tokenWake.error}`);
      if (tokenWake.retryAfterMs > 0 && !st.tokenRetryTimer) {
        const cap = tokenWake.reason === 'day' ? 10 * 60_000 : 60_000;
        const waitMs = Math.min(cap, Math.max(1000, Math.round(tokenWake.retryAfterMs)));
        st.tokenRetryTimer = setTimeout(() => {
          st.tokenRetryTimer = null;
          if (!isTimerWakeReason(reason) && !(Array.isArray(st.unread) && st.unread.length > 0)) return;
          void sendWakePromptV2(key, reason).catch((error) => log(`[token-guard] 重试唤醒异常 ${key}:`, error?.message ?? error));
        }, waitMs);
        st.tokenRetryTimer.unref?.();
      }
      return;
    }
    // 防重入：如果该会话已经有一个 DSH turn 在进行中（AI 正在思考/调用工具），
    // 或已有排队/在途 prompt，则不再投递新的候选唤醒，避免“思维链进行中又塞入一个 question 唤醒”。
    // P45-R4：主人私聊不走 busy 暂存，直接 steer 插到下一步；运行中 0 pendingWakeReasons。
    const ownerSteer = isOwnerPrivateKey(key, cfg) && normalizeKernelConfig(cfg.kernel).steerQq === true;
    if (isConversationBusyV2(key, st)) {
      if (!ownerSteer) {
        if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
        const seq = st.lastUnreadSeq || 0;
        if (!st.pendingWakeReasons.some((r) => r && r.reason === reason && r.seq === seq)) {
          st.pendingWakeReasons.push({ reason, seq });
          // 有界队列：最多保留 20 条，防止消息洪峰下无限增长。
          if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
        }
        log(`[reserved2] 会话繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}，原因=${busyReasonV2(key, st)}）`);
        return;
      }
      log(`[qq-steer] ${key} 回合忙（${busyReasonV2(key, st)}），直接 steer 插话（不写 pending）`);
    }
    // 唤醒频率硬限制：超限则**延后重试**，不能直接丢弃。直接 return 的后果：
    //   · timeout 唤醒时 setupSleepTimerV2 已经清空 sleepTimer，丢弃后这个会话会停在
    //     「infinite=false、sleepUntil 已过期、没有任何定时器」的静默态，除非重启或
    //     主动机会兜底（默认 30~90 分钟）才可能恢复；
    //   · @/提问被丢弃则要等下一条消息才可能再唤醒。
    // 重试仍然遵守限频（等到窗口腾出位置），只是把「这一枪」补回来。
    const now = Date.now();
    const maxPerMinute = Number(cfg.socialV2?.wake?.maxWakePerMinute) || 0;
    const maxPerHour = Number(cfg.socialV2?.wake?.maxWakePerHour) || 0;
    const recentMinute = (st.wakeTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.wakeTimes || []).filter((t) => now - t < 3600000).length;
    // 被直接 @ / 叫到 / 引用 / 拍一拍时，强制实时唤醒：越过 2 分钟间隔和旧的 1 分钟/12 小时限频。
    // 仍然受 Token 的每日次数与近 24h 花费上限约束，不能靠 @ 无限烧。
    const directBypass = directWake && tokenGuardCfg().enabled !== false && tokenGuardCfg().directBypassGap !== false;
    if (!directBypass && ((maxPerMinute > 0 && recentMinute >= maxPerMinute) || (maxPerHour > 0 && recentHour >= maxPerHour))) {
      let retryAfterMs = 0;
      if (maxPerMinute > 0 && recentMinute >= maxPerMinute) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 60000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 60000 - (now - times[0]) + 500);
      }
      if (maxPerHour > 0 && recentHour >= maxPerHour) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 3600000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 3600000 - (now - times[0]) + 500);
      }
      // 每次只等一小段（最长 60s）：小时级限频不会一次性睡满一小时而错过中途可用的窗口。
      const waitMs = Math.min(60000, Math.max(1000, Math.round(retryAfterMs) || 5000));
      if (!st.rateLimitRetryTimer) {
        st.rateLimitRetryTimer = setTimeout(() => {
          st.rateLimitRetryTimer = null;
          // 消息类原因在重试前再确认一次：等待窗口里消息可能已被别的回合处理掉，
          // 没必要为一条已经处理过的消息再唤醒一次（定时器类原因与未读无关，不检查）。
          if (!isTimerWakeReason(reason) && !(Array.isArray(st.unread) && st.unread.length > 0)) {
            log(`[reserved2] 限频重试前发现未读已清空，跳过 ${key}（${reason}）`);
            return;
          }
          void sendWakePromptV2(key, reason).catch((error) => log(`[reserved2] 限频重试唤醒异常 ${key}:`, error?.message ?? error));
        }, waitMs);
        st.rateLimitRetryTimer.unref?.();
      }
      log(`[reserved2] 唤醒频率超限，${Math.round(waitMs / 1000)}s 后重试 ${key}（${reason}）`);
      return;
    }
    // Only a real new wake resets observation; skipped/busy candidates must
    // preserve the current turn's progress through its required wait window.
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    cancelReplyCheckV2(key); // 本次唤醒已接管，清理仍在排队的回复检查
    const wakeTime = now;
    // 全量时间线（间隔/限频）与计费时间线（每天最多醒）分开记：
    // 回复后回访要更新间隔，但不能再吃每日额度。
    const freeWake = isFreeWakeReason(reason, tokenGuardCfg());
    st.wakeTimes.push(wakeTime);
    if (st.wakeTimes.length > 200) st.wakeTimes = st.wakeTimes.slice(-200);
    if (!freeWake) {
      if (!Array.isArray(st.wakeBudgetTimes)) st.wakeBudgetTimes = [];
      st.wakeBudgetTimes.push(wakeTime);
      if (st.wakeBudgetTimes.length > 200) st.wakeBudgetTimes = st.wakeBudgetTimes.slice(-200);
    }
    st.lastWakeBlock = null;
    resetTokenTurn(st);   // 新的一轮醒来，重新给最多 N 条额度
    // 无论提前唤醒还是超时唤醒，都清理有限潜水定时器与 sleepUntil，避免状态残留/重复唤醒
    const prevSleepUntil = st.wakeConfig.sleepUntil;
    const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.wakeConfig.sleepUntil = null;
    st.wakeConfig.lastWakeAt = now;
    st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
    st.lastWakeReason = reason;
    saveSocialV2State();
    const promptText = buildWakePromptV2(key, reason);
    log(`[reserved2] 唤醒 ${key}（${reason}）`);
    const rollbackWakeTime = () => {
      const idx = st.wakeTimes.lastIndexOf(wakeTime);
      if (idx >= 0) st.wakeTimes.splice(idx, 1);
      if (Array.isArray(st.wakeBudgetTimes)) {
        const bidx = st.wakeBudgetTimes.lastIndexOf(wakeTime);
        if (bidx >= 0) st.wakeBudgetTimes.splice(bidx, 1);
      }
      saveSocialV2State();
    };
    try {
      pendingWakeKeys.add(key);
      armPendingWakeLease(key);
      const result = await deliverPrompt(key, promptText, { wakeReason: reason });
      const restoreFiniteSleep = () => {
        if (hadFiniteSleep) {
          st.wakeConfig.sleepUntil = prevSleepUntil;
          st.wakeConfig.infinite = false;
          saveSocialV2State();
          setupSleepTimerV2(key);
        }
      };
      if (result && result.skipped === 'sleep') {
        // P74-R9：生命睡眠期间不投模型；保留 pending 语义并在桥接内定时重试（醒来后无需新消息也会恢复投递）。
        pendingWakeKeys.delete(key);
        disarmPendingWakeLease(key);
        if (!lifeWakeRetryTimers.has(key)) {
          const retry = setTimeout(() => { lifeWakeRetryTimers.delete(key); void sendWakePromptV2(key, reason).catch(() => {}); }, 15000);
          try { retry.unref?.(); } catch {}
          lifeWakeRetryTimers.set(key, retry);
        }
      } else if (result && result.ok === false) {
        pendingWakeKeys.delete(key);
        disarmPendingWakeLease(key);
        rollbackWakeTime();
        restoreFiniteSleep();
        log(`[reserved2] 唤醒投递被拒 ${key}: ${result.error || '未知错误'}`);
      } else if (result && result.queued === true) {
        // 入队而非真正在途：保留 pendingWakeKeys，等 DSH 恢复后真正投递的 turn/end 再触发收尾保护；
        // 不能在这里删除，否则补投的唤醒回合会丢失“未设置唤醒配置”的安全兜底。
        log(`[reserved2] 唤醒已入队 ${key}（${reason}），等待 DSH 恢复后补投`);
      }
    } catch (error) {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      rollbackWakeTime();
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
        saveSocialV2State();
        setupSleepTimerV2(key);
      }
      log(`[reserved2] 唤醒投递失败 ${key}: ${error?.message ?? error}`);
    }
  }


  return { evaluateWakeTriggerV2, unseenUnreadV2, unreadNoticeV2, readThroughSeqV2, noteModelMessagesV2, requestedReadThroughSeqV2, acknowledgeMessagesV2, buildWakeSnapshotV2, wakeFoldedNoticeV2, replyTimingV2, selfIdentityTextV2, conversationIdentityLineV2, saveQqSelfIdentity, personaWakeBlockV2, buildWakePromptV2, buildContinuationPromptV2, buildWakeReminderPromptV2, sendWakePromptV2 };
}
