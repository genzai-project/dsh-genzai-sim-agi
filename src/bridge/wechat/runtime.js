/**
 * @file src/bridge/wechat/runtime.js
 * @role P73-S5：独立微信运行时（入站轮询/去重/去抖/策略→历史→唤醒→DSH 会话/续接/交接/预算→回合跟踪→回复回流）
 * @exports createWechatRuntime, emptyWechatRuntimeState, normalizeWechatRuntimeState
 * @note 不 import ../bridge.js，不碰 QQ 状态机/模式；只复用 S1 纯策略、S2 提示词面、S4 svc（令牌/outbox/helper/audit）与 DSH API。
 *       不写真实 data/：dataRoot/stateDir 全部由调用方注入（console-boot 传 SURFCORE_DIR）。
 *       令牌/提示词/正文绝不写日志与审计；overview() 只回脱敏摘要。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeWechatConfig } from '../../wechat/config.js';
import { evaluateWechatInbound } from '../../wechat/policy.js';
import {
  assessWechatSameKind, appendWechatFishGuardTrigger, cooldownActive, triggerCooldown,
  normalizeWechatSameProtectionState, viewWechatSameProtection, maskWechatGroupId,
} from '../../wechat/same-protection.js';
import { localMinuteOfDay, resolveQuietWindows, isQuietMinute } from '../../role-runtime/chat-policy.js';
import { parseSessionKey, makeSessionKey } from '../../wechat/key.js';
import { normalizeSubsystemsConfig } from '../../subsystems/config.js';
import { subsystemModel, parseModelSpec } from '../../subsystems/model-config.js';
import { renderMemoryDigest } from '../../memory-digest.js';
import { isLifeSleeping } from '../../life-gate.js';
import { readCurrentCharacter as readStoredCurrentCharacter } from '../../character-persona.js';
import { sessionNoteReadable } from '../../memory-policy.js';
import { pendingAccessLines } from '../../memory-access.js';
import { appendShortMemory } from '../../memory-write-service.js';
import { appendContextHandoff } from '../../context-handoffs.js';
import { readDesiredHandoff, clearDesiredHandoff } from '../../subsystems/state.js';
import { issuePrincipalToken as defaultIssuePrincipalToken } from '../../subsystems/principal.js';
import { renderHandoffBlock } from '../../subsystems/handoff.js';
// P74-S7 R20：微信面按角色 × 本地自然日一次完整手册。
import { dailyManualDue, markDailyManual, buildDailyManualHash, dailyPromptEnabled } from '../../prompt-daily.js';
import { renderWorkLedgerBlock } from '../../work-ledger.js';
import { formatSessionTitle } from '../../subsystems/registry.js';
import { ensureWorkspace as defaultEnsureWorkspace } from '../../subsystems/workspace.js';
import { unwrap } from '../../dsh-client.js';
import { usageOfEvent } from '../../token-ledger.js';
import { normalizeUsage, totalTokensOf } from '../../model-prices.js';
import { localTimeBlock, resolveTimezone } from '../../local-time.js';
import { readPresetFingerprints } from '../../preset-fingerprint.js';
import { readJsonFile, atomicWriteJsonFile } from './file-store.js';
import { hashWechatSessionKey } from './audit.js';
import { wechatNotesLineFor } from '../../wechat-notes.js';
import {
  buildWechatWakePrompt, buildWechatContinuationPrompt, buildWechatSnapshotText,
  renderWechatStatusText, buildWechatHandoffSummary, wechatSceneForWake, reasonLabel,
} from './prompt.js';

export const WECHAT_RUNTIME_VERSION = 1;
export const WECHAT_DEBOUNCE_MS = 1500;
// P74 R30 修复：不再是从 turnStartedAt 硬性起算的「回合超时」。它现在是异常回合的「空闲兜底阈值」——
// 只有统一聊天引擎不处于 waiting/followup/active lease/已排补发、且该回合超过此毫秒数没有任何真实活动
// （会话事件/入站/受保护等待窗口）时，看门狗才清理 turn 状态（不 retire 会话）。名字保留向后兼容。
export const WECHAT_TURN_TIMEOUT_MS = 180000;
export const WECHAT_POLL_INTERVAL_MS = 2000;
export const WECHAT_MAX_HISTORY_PER_CHAT = 80;
export const WECHAT_MAX_UNREAD_PER_CHAT = 50;
export const WECHAT_MAX_BATCH = 20;
export const WECHAT_DEDUPE_MAX = 5000;
export const WECHAT_DEDUPE_TTL_MS = 14 * 86400000;
export const WECHAT_HANDOFF_NUDGE_GAP_MS = 5 * 60000;
const MAX_RETIRED = 50;

function isPlain(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function clean(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function emptyWechatRuntimeState() {
  return {
    version: WECHAT_RUNTIME_VERSION,
    updatedAt: 0,
    account: { id: '', name: '' },
    chats: {},
    dedupe: {},
    counters: {
      polls: 0, inbound: 0, deduped: 0, denied: 0, notWhitelisted: 0, notAddressed: 0,
      wakeScheduled: 0, woke: 0, turnsCompleted: 0, turnsFailed: 0, turnsTimeout: 0,
      turnsInterrupted: 0, skippedChats: 0, ignoredSelf: 0, droppedHistory: 0, memoryRecorded: 0,
    },
    lastPollAt: 0,
    lastError: '',
    lastErrorCode: '',
    lastOutbox: null,
    everWoke: false,
    updatedAtMs: 0,
  };
}

export function normalizeWechatRuntimeState(raw) {
  const base = emptyWechatRuntimeState();
  if (!isPlain(raw)) return base;
  const out = { ...base, ...raw };
  out.version = WECHAT_RUNTIME_VERSION;
  out.account = isPlain(raw.account) ? { id: clean(raw.account.id, 128), name: clean(raw.account.name, 80) } : base.account;
  out.chats = {};
  for (const [key, value] of Object.entries(isPlain(raw.chats) ? raw.chats : {})) {
    if (!parseSessionKey(key) || !isPlain(value)) continue;
    const parsed = parseSessionKey(key);
    out.chats[key] = {
      key,
      account: parsed.account,
      chatId: parsed.id,
      chatType: parsed.kind,
      name: clean(value.name, 80),
      cursor: typeof value.cursor === 'string' ? value.cursor : '',
      lastPullAt: num(value.lastPullAt),
      lastMessageAt: num(value.lastMessageAt),
      history: Array.isArray(value.history) ? value.history.filter(isPlain).map((m) => ({ ...m })) : [],
      unread: Array.isArray(value.unread) ? value.unread.filter(isPlain).map((m) => ({ ...m })) : [],
      freeChat: isPlain(value.freeChat) ? {
        lastFreeChatAt: Number.isFinite(Number(value.freeChat.lastFreeChatAt)) ? Number(value.freeChat.lastFreeChatAt) : null,
        freeChatTimes: Array.isArray(value.freeChat.freeChatTimes) ? value.freeChat.freeChatTimes.filter((t) => Number.isFinite(Number(t))).map(Number).slice(-200) : [],
      } : { lastFreeChatAt: null, freeChatTimes: [] },
      wake: isPlain(value.wake) ? {
        reason: clean(value.wake.reason, 40), firstAt: num(value.wake.firstAt), lastAt: num(value.wake.lastAt),
        dueAt: num(value.wake.dueAt), commandId: clean(value.wake.commandId, 80),
        // P74-S5：统一引擎的定向事件/补发提醒（随本次唤醒交给同一会话；不自动生成内容）
        engineEvents: Array.isArray(value.wake.engineEvents) ? value.wake.engineEvents.filter(isPlain).slice(0, 10).map((e) => ({
          kind: clean(e.kind, 24), at: num(e.at), source: clean(e.source, 40), summary: clean(e.summary, 240),
        })) : [],
      } : null,
      turn: isPlain(value.turn) ? {
        sessionId: clean(value.turn.sessionId, 120), startedAt: num(value.turn.startedAt),
        timeoutAt: num(value.turn.timeoutAt), wakeId: clean(value.turn.wakeId, 80), reason: clean(value.turn.reason, 40),
        // P74 R30 修复：看门狗改为「无真实活动」空闲判定（旧数据没有该字段时由 startedAt/lastInboundAt 兜底）。
        lastActivityAt: num(value.turn.lastActivityAt),
        turnId: '', usage: num(value.turn.usage), text: clean(value.turn.text, 4000),
        batch: Array.isArray(value.turn.batch) ? value.turn.batch.filter(isPlain).map((m) => ({ ...m })) : [],
      } : null,
      lastWakeAt: num(value.lastWakeAt),
      lastWakeReason: clean(value.lastWakeReason, 40),
      lastNudgeAt: num(value.lastNudgeAt),
      lastError: clean(value.lastError, 200),
      lastErrorCode: clean(value.lastErrorCode, 64),
      turnUsage: num(value.turnUsage),
      turns: num(value.turns),
      lastAssistantText: clean(value.lastAssistantText, 1200),
      handoff: isPlain(value.handoff) && value.handoff.summary ? {
        summary: clean(value.handoff.summary, 1200), at: clean(value.handoff.at, 40), fromSession: clean(value.handoff.fromSession, 120),
      } : null,
      seenFirstWake: value.seenFirstWake === true,
      lastInboundAt: num(value.lastInboundAt),
    };
  }
  out.dedupe = {};
  for (const [k, v] of Object.entries(isPlain(raw.dedupe) ? raw.dedupe : {})) {
    if (Number.isFinite(Number(v))) out.dedupe[k] = Number(v);
  }
  out.counters = { ...base.counters, ...(isPlain(raw.counters) ? raw.counters : {}) };
  out.lastOutbox = isPlain(raw.lastOutbox) ? raw.lastOutbox : null;
  // P77-S5：关闭/未触发时运行态保持旧形状（不新增键，落盘逐字节等价）；只有存在才清洗后保留。
  if (raw.sameProtection !== undefined) {
    const sp = normalizeWechatSameProtectionState(raw.sameProtection);
    if (sp) out.sameProtection = sp; else delete out.sameProtection;
  }
  return out;
}

function pickRecord(message) {
  return {
    msgId: String(message?.msgId ?? '').slice(0, 120),
    senderId: String(message?.senderId ?? '').slice(0, 128),
    senderName: String(message?.senderName ?? '').slice(0, 80),
    text: String(message?.text ?? '').slice(0, 4000),
    timestamp: Number(message?.timestamp) || 0,
    mentionedMe: message?.mentionedMe === true,
    quotedMe: message?.quotedMe === true || message?.quote?.quotedMe === true,
    quote: isPlain(message?.quote) ? {
      msgId: String(message.quote.msgId ?? '').slice(0, 120),
      senderId: String(message.quote.senderId ?? '').slice(0, 128),
      senderName: String(message.quote.senderName ?? '').slice(0, 80),
      text: String(message.quote.text ?? '').slice(0, 500),
      quotedMe: message.quote.quotedMe === true,
    } : null,
    media: Array.isArray(message?.media) ? message.media.filter(isPlain).slice(0, 12).map((item) => ({
      mediaId: String(item.mediaId ?? '').slice(0, 120), type: String(item.type ?? '').slice(0, 24),
      mime: String(item.mime ?? '').slice(0, 80), sizeBytes: num(item.sizeBytes), durationMs: num(item.durationMs),
      width: num(item.width), height: num(item.height),
    })) : [],
  };
}

function pruneHistory(chat, maxHistory, maxUnread, counters) {
  if (chat.history.length > maxHistory) {
    const drop = chat.history.length - maxHistory;
    chat.history.splice(0, drop);
    counters.droppedHistory += drop;
  }
  if (chat.unread.length > maxUnread) {
    const drop = chat.unread.length - maxUnread;
    chat.unread.splice(0, drop);
    counters.droppedHistory += drop;
  }
}

/**
 * 创建微信运行时。
 * @param {object} deps 见 console-boot 注入；测试可最小注入。
 */
export function createWechatRuntime(deps = {}) {
  const {
    dataRoot, stateDir = path.join(String(dataRoot ?? ''), 'state'), getConfig = () => ({}),
    svc, api = null, helper = null, now = () => Date.now(), random = Math.random,
    listCharacters = () => [], readProfile = () => null, log = () => {},
    renderMemory = renderMemoryDigest, readNotesLine = wechatNotesLineFor, appendMemory = appendShortMemory,
    issuePrincipal = defaultIssuePrincipalToken, ensureWorkspaceFn = defaultEnsureWorkspace,
    workspaceController = null, dshHome = '', readFingerprints = null,
    repoRoot = '', helperSupervisor = null, supervisorFactory = null,
    readHelperState = null,
    debounceMs = WECHAT_DEBOUNCE_MS, turnTimeoutMs = WECHAT_TURN_TIMEOUT_MS, pollIntervalMs = WECHAT_POLL_INTERVAL_MS,
    maxHistoryPerChat = WECHAT_MAX_HISTORY_PER_CHAT, maxUnreadPerChat = WECHAT_MAX_UNREAD_PER_CHAT,
    maxBatch = WECHAT_MAX_BATCH, dedupeMax = WECHAT_DEDUPE_MAX, dedupeTtlMs = WECHAT_DEDUPE_TTL_MS,
    framesPerPoll = 5, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    readDesired = readDesiredHandoff, clearDesired = clearDesiredHandoff, findCommand = null,
    // P74-S5 R14：统一聊天引擎（等待/补发/lease/睡眠队列）；由 console-boot 注入共享 runtime，测试可注入假时钟/内存实例。
    chatRuntime = null,
    // P74-S6 R18：群聊策略运行时（逐角色/逐群 called|online、称呼/暗号、批处理、主动开话题）；未注入则保持旧触发兼容。
    chatPolicyRuntime = null,
    // 可注入的睡眠判定（按角色目录/角色）；缺省沿用 lifeSleepingNow()（读当前角色 life.json）。
    isSleepingAt = null,
  } = deps;
  if (!dataRoot) throw new Error('createWechatRuntime: 缺少 dataRoot');
  if (!svc) throw new Error('createWechatRuntime: 缺少 svc（S4 共享工具服务）');
  const dataRootAbs = path.resolve(String(dataRoot));
  const stateDirAbs = path.resolve(String(stateDir));
  const runtimeFile = path.join(stateDirAbs, 'wechat-runtime.json');
  const sessionsFile = path.join(stateDirAbs, 'wechat-sessions.json');
  const workspaceDir = path.join(stateDirAbs, 'wechat-agents');

let state = null;
let sessions = null;
let ticking = false;
// P74-R8：life.state=sleeping 时只收消息/去重/入 unread：不 deliverWake、不处理 outbox（保留待发，醒来再处理）。
function lifeSleepingNow() {
  try {
    const cur = readStoredCurrentCharacter();
    return Boolean(cur?.dir) && isLifeSleeping(cur.dir);
  } catch { return false; }
}
function sleepingForChar(dir = '') {
  try { if (typeof isSleepingAt === 'function') return isSleepingAt(dir) === true; } catch {}
  return lifeSleepingNow();
}
let started = false;
  let stopped = false;
  let timer = null;
  let pumpAbort = null;
  let pumpPromise = null;
  let pollCount = 0;
  let lastAccountId = '';
  let lastOutboxRunAt = 0;
  let lastSendSummary = null;
  let lastMomentsAuto = null;
  // S8 阶段2B：本 runtime 实例已经 follow 过的 DSH 会话（桥接重启后新 DSH 客户端的 _desiredFollows 为空，
  // 复用旧会话前必须重新 follow，否则收不到 turn/start、assistant/message、turn/end 事件）。
  const followedSessions = new Set();
  let dshSessionReconciled = false;
  const modelApplied = new Map();
  const helperClient = helper || svc.helper || null;
  const seq = { wake: 0 };

  const supervisor = helperSupervisor || (typeof supervisorFactory === 'function' ? supervisorFactory({
    dataRoot: dataRootAbs, repoRoot, getConfig, resolveExpectedAccount: () => currentBinding()?.account || '',
    log,
  }) : null);

  function audit(entry) {
    try { svc.audit?.record?.({ source: 'runtime', ...entry }); } catch {}
  }

  /** 某个回合开始后，是否已经有该会话的成功出站气泡（outbox 里 status=sent 且 completedAt>=回合开始）。 */
  function turnAlreadyReplied(key, startedAt) {
    try {
      const since = Number(startedAt) || 0;
      if (!(since > 0)) return false;
      const entries = typeof svc?.outboxSnapshot === 'function' ? svc.outboxSnapshot() : [];
      if (!Array.isArray(entries)) return false;
      return entries.some((entry) => {
        if (!entry || entry.chatKey !== key || entry.status !== 'sent') return false;
        const doneAt = Number(entry.completedAt);
        return Number.isFinite(doneAt) && doneAt >= since;
      });
    } catch { return false; }
  }

  function loadState() {
    if (state) return state;
    const read = readJsonFile(runtimeFile, null);
    state = normalizeWechatRuntimeState(read.exists && !read.error ? read.value : null);
    // 重启恢复：投递后回合还没结束的批次退回未读并重新排唤醒（不重复回已完成的回合）。
    for (const chat of Object.values(state.chats)) {
      if (chat.turn) {
        const batch = chat.turn.batch || [];
        // S8 阶段2B：如果这一回合里已有成功发出的回复（outbox sent），不能再把整批入站退回未读重投——
        // 否则模型可能对已经回过的消息再回一遍（重复气泡）；只保留期间新到、尚未投递的未读。
        if (batch.length && !turnAlreadyReplied(chat.key, chat.turn.startedAt)) {
          const ids = new Set(chat.unread.map((m) => m.msgId));
          for (const m of batch) if (m?.msgId && !ids.has(m.msgId)) chat.unread.push(m);
          chat.unread = chat.unread.slice(-maxUnreadPerChat);
          scheduleWake(chat, 'continue', now());
        }
        state.counters.turnsInterrupted += 1;
        chat.turn = null;
      }
    }
    return state;
  }

  function loadSessions() {
    if (sessions) return sessions;
    const read = readJsonFile(sessionsFile, null);
    const raw = read.exists && !read.error && isPlain(read.value) ? read.value : {};
    sessions = {
      version: 1,
      updatedAt: num(raw.updatedAt),
      sessions: isPlain(raw.sessions) ? { ...raw.sessions } : {},
      retired: Array.isArray(raw.retired) ? raw.retired.slice(-MAX_RETIRED) : [],
    };
    return sessions;
  }

  function persist(force = false) {
    try {
      if (state) {
        const t = now();
        pruneDedupe();
        state.updatedAt = new Date(t).toISOString();
        state.updatedAtMs = t;
        atomicWriteJsonFile(runtimeFile, state);
      }
      if (sessions && (force || sessionsDirty)) {
        sessions.updatedAt = now();
        atomicWriteJsonFile(sessionsFile, sessions);
        sessionsDirty = false;
      }
    } catch (error) {
      log(`[wechat] 运行态写盘失败：${clean(error?.message ?? error, 120)}`);
    }
  }
  let sessionsDirty = false;

  function pruneDedupe() {
    const t = now();
    const entries = Object.entries(state.dedupe);
    if (entries.length <= dedupeMax) return;
    entries.sort((a, b) => Number(a[1]) - Number(b[1]));
    const drop = entries.length - dedupeMax;
    for (let i = 0; i < drop; i += 1) delete state.dedupe[entries[i][0]];
  }

  function currentWechatConfig() {
    const cfg = (() => { try { return getConfig() || {}; } catch { return {}; } })();
    return normalizeWechatConfig(cfg.wechat || {});
  }

  function currentSubsystemsConfig() {
    const cfg = (() => { try { return getConfig() || {}; } catch { return {}; } })();
    return normalizeSubsystemsConfig(cfg.subsystems);
  }

  function isEnabled() {
    const cfg = (() => { try { return getConfig() || {}; } catch { return {}; } })();
    return cfg?.subsystems?.wechat?.enabled === true;
  }

  /** 扫角色名册：profile.wechat.account === accountId 的角色就是绑定角色。 */
  function resolveBinding(accountId) {
    const id = String(accountId ?? '').trim();
    if (!id) return { bound: false, reason: 'no_account', account: '' };
    let chars = [];
    try { chars = listCharacters() || []; } catch { chars = []; }
    const hits = [];
    for (const ch of chars) {
      const dir = String(ch?.dir ?? '').trim();
      const cid = String(ch?.id ?? '').trim();
      if (!dir || !cid) continue;
      let profile = null;
      try { profile = readProfile(ch) || readProfile(dir) || null; } catch { profile = null; }
      const bound = String(profile?.wechat?.account ?? '').trim();
      if (bound && bound === id) hits.push({ bound: true, account: id, characterId: cid, characterName: String(ch?.name ?? cid), characterDir: dir });
    }
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return { bound: false, reason: 'account_conflict', account: id };
    // 区分「没有角色绑定账号」与「账号不匹配（绑的是别的小号）」
    let anyWechat = false;
    for (const ch of chars) {
      try {
        const profile = readProfile(ch) || readProfile(String(ch?.dir ?? '')) || null;
        if (String(profile?.wechat?.account ?? '').trim()) { anyWechat = true; break; }
      } catch {}
    }
    return { bound: false, reason: anyWechat ? 'account_mismatch' : 'no_binding', account: id };
  }

  function currentBinding() {
    if (!lastAccountId) return { bound: false, reason: 'no_account', account: '' };
    return resolveBinding(lastAccountId);
  }

  function requireChat(key) {
    const parsed = parseSessionKey(key);
    if (!parsed) return null;
    if (!state.chats[key]) {
      state.chats[key] = {
        key, account: parsed.account, chatId: parsed.id, chatType: parsed.kind, name: '',
        cursor: '', lastPullAt: 0, lastMessageAt: 0, history: [], unread: [],
        freeChat: { lastFreeChatAt: null, freeChatTimes: [] },
        wake: null, turn: null, lastWakeAt: 0, lastWakeReason: '', lastNudgeAt: 0,
        lastError: '', lastErrorCode: '', turnUsage: 0, turns: 0, lastAssistantText: '',
        handoff: null, seenFirstWake: false, lastInboundAt: 0,
      };
    }
    return state.chats[key];
  }

  function scheduleWake(chat, reason, t, commandId = '', extra = null) {
    const existing = chat.wake;
    const keepReason = existing && existing.reason === 'command' && reason !== 'command' ? 'command' : reason;
    const keepCommand = existing && existing.reason === 'command' && reason !== 'command' ? existing.commandId : (commandId || existing?.commandId || '');
    // P74-S5：统一引擎的定向事件/补发提醒要随这次唤醒带给同一会话；新的真实入站触发不清掉已排队的事件。
    const engineEvents = Array.isArray(extra?.engineEvents) && extra.engineEvents.length
      ? extra.engineEvents.filter(isPlain).slice(0, 10).map((e) => ({ kind: clean(e.kind, 24), at: num(e.at), source: clean(e.source, 40), summary: clean(e.summary, 240) }))
      : (Array.isArray(existing?.engineEvents) ? existing.engineEvents : []);
    chat.wake = {
      reason: keepReason,
      firstAt: existing?.firstAt || t,
      lastAt: t,
      dueAt: t + Math.max(0, Number(debounceMs) || 0),
      commandId: keepCommand,
      engineEvents,
    };
    state.counters.wakeScheduled += 1;
  }

  // ── P77-S5：微信群同类保护闸（只拦自动参与；直接找 ta 的路径在调用方就不进这里） ─────────────
  // 只在 guard.enabled===true 且群聊时调用；关闭时调用方根本不调用 → 旧路径 rng/状态/持久化逐字节不变。
  // 新触发才写冷却 + 记录（对齐 QQ：冷却期内不重复刷日志、不延长冷却）；冷却/触发时是否真的不唤醒由 blockWakes 决定。
  function sameProtectionGate(chat, wcfg, t, extraMessage = null) {
    const guard = wcfg && wcfg.fishGuard;
    if (!guard || guard.enabled !== true || !chat || chat.chatType !== 'group') return { blocked: false, active: false, triggered: false };
    // 运行态里的键也用短标签（不把完整群 id/wxid 存进同类保护状态）。
    const key = maskWechatGroupId(chat.key);
    const current = state.sameProtection && isPlain(state.sameProtection.groups) ? state.sameProtection.groups[key] : null;
    const prevUntil = Number(current && current.until) || 0;
    if (cooldownActive(prevUntil, t)) {
      return { blocked: guard.blockWakes === true, active: true, triggered: false, reason: 'cooldown', until: prevUntil };
    }
    const history = Array.isArray(chat.history) ? chat.history : [];
    const messages = extraMessage ? [...history, extraMessage] : history;
    const assessment = assessWechatSameKind(messages, {
      now: t, cfg: guard, groupName: chat.name || '', groupId: chat.chatId || '',
    });
    if (!assessment.blocked) return { blocked: false, active: false, triggered: false, assessment };
    const until = triggerCooldown(prevUntil, t, guard.cooldownMs);
    if (!isPlain(state.sameProtection)) state.sameProtection = { groups: {} };
    if (!isPlain(state.sameProtection.groups)) state.sameProtection.groups = {};
    const box = isPlain(state.sameProtection.groups[key]) ? state.sameProtection.groups[key] : { until: 0, log: [] };
    state.sameProtection.groups[key] = box;
    appendWechatFishGuardTrigger(box, { groupId: chat.chatId || '', groupName: chat.name || '', until, now: t, assessment });
    box.until = until;
    return {
      blocked: guard.blockWakes === true, active: true, triggered: true,
      reason: assessment.reason, until, assessment,
    };
  }

  // ── P74-S5 R14：统一聊天引擎的适配器钩子 ──────────────────────────────────────
  function engineNoteInbound(key, msgId, t, summary = '') {
    try {
      chatRuntime?.inbound?.(key, { at: t, eventId: `wechat:${msgId}`, deliver: true, channel: 'wechat', summary: String(summary || '').slice(0, 200) });
    } catch {}
  }
  /**
   * P74 R30 修复：统一聊天引擎是否正在为该会话提供合法长回合保护。
   * - waiting：模型正挂在 wx_wait_for_messages 长轮询里（事件化等待，等待零 token）；
   * - followup_due / pendingFollowUpDueAt：刚到期/已排的补发提醒（≤2 次）；
   * - activeLeaseUntil > t：等待返回后仍在连续静默窗内的活跃回合（含刚入站、刚返回、正在生成/调工具）。
   * 这些状态下属 S5 合法长回合，旧看门狗不得按 turnStartedAt+180s 判超时、不得 retire 会话或重新 wake。
   */
  function engineTurnProtection(key, t) {
    try {
      const st = chatRuntime?.status?.(key);
      if (!st) return '';
      if (st.status === 'waiting') return 'engine-waiting';
      if (st.status === 'followup_due') return 'engine-followup';
      if (num(st.activeLeaseUntil) > t) return 'engine-lease';
      if (num(st.pendingFollowUpDueAt) > t) return 'engine-follow-up-scheduled';
      return '';
    } catch { return ''; }
  }

  function engineArmLease(key) {
    try {
      if (!chatRuntime || typeof chatRuntime.armLease !== 'function') return;
      // P74-S5 R16 补丁：静默到期已 closed 的会话不再 arm lease（即使取消导致的 turn/end 晚到也不会重唤醒）。
      if (chatRuntime.status?.(key)?.status === 'closed') return;
      const left = chatRuntime.remainingSilenceMs?.(key, now()) || 0;
      if (left > 0) chatRuntime.armLease(key, { at: now(), leaseMs: left });
    } catch {}
  }
  /** 等待工具读取等待期间新入站的完整消息（只读，不改状态）。 */
  function peekUnread(key) {
    loadState();
    const chat = state.chats[String(key || '')];
    if (!chat) return { ok: false, messages: [] };
    return { ok: true, chatKey: chat.key, chatName: chat.name || '', chatType: chat.chatType || '', messages: (chat.unread || []).map((m) => ({ ...m })) };
  }
  /** 等待工具把新消息随结果交给模型后，从 unread 移除（避免下次唤醒重复倒给模型）；若因此没有待处理的普通唤醒，撤掉它。 */
  function ackWaitDelivered(key, msgIds) {
    loadState();
    const chat = state.chats[String(key || '')];
    if (!chat) return { ok: false, removed: 0 };
    const drop = new Set((Array.isArray(msgIds) ? msgIds : []).map(String));
    if (!drop.size) return { ok: true, removed: 0 };
    const before = chat.unread.length;
    chat.unread = chat.unread.filter((m) => !drop.has(String(m.msgId)));
    const removed = before - chat.unread.length;
    if (removed > 0) {
      if (chat.wake && !(Array.isArray(chat.wake.engineEvents) && chat.wake.engineEvents.length) && chat.wake.reason !== 'command' && chat.unread.length === 0) chat.wake = null;
      persist(true);
    }
    return { ok: true, removed };
  }
  /** 统一引擎 wake 回调（只在有 active lease 的定向事件/补发到期时调用）：唤醒同一个微信会话。 */
  function notifyDirected(key, reason, events = []) {
    if (lifeSleepingNow()) return { ok: false, deferred: true, retryAfterMs: 15000 };
    loadState();
    const t = now();
    const chat = state.chats[String(key || '')];
    if (!chat) return { ok: false, deferred: false };
    const list = (Array.isArray(events) ? events : []).filter((e) => e && e.kind !== 'inbound').map((e) => ({
      kind: clean(e.kind, 24), at: num(e.at), source: clean(e.source, 40), summary: clean(e.summary, 240),
    })).slice(0, 10);
    if (!list.length) return { ok: false, deferred: false };
    scheduleWake(chat, 'continue', t, '', { engineEvents: list });
    persist(true);
    void reason;
    return { ok: true, delivered: true };
  }
  /**
   * P74-S5 R16 补丁：静默到期 → 取消该微信会话当前仍在等待工具/生成的 DSH 回合（尽量零额外模型调用、不发告别）。
   * 取消后 DSH 的 turn/end 事件会走 handleSessionEvent 正常收尾（engine 已 closed，不再 arm lease）；新消息仍可重新唤醒同一会话。
   */
  async function cancelChatTurn(key, reason = 'silence') {
    loadState(); loadSessions();
    const chat = state.chats[String(key || '')];
    if (!chat) return { ok: false, code: 'WECHAT_NO_CHAT' };
    const sid = String(chat.turn?.sessionId || sessions.sessions?.[key]?.sessionId || '');
    chat.wake = null; // 静默到期后不再排/投任何唤醒
    if (chat.turn) {
      chat.lastError = '静默到期：本轮已由宿主结束';
      chat.lastErrorCode = 'WECHAT_SILENCE_CANCELLED';
    }
    persist(true);
    void reason;
    if (!sid || typeof api?.cancelTurn !== 'function') return { ok: false, code: 'WECHAT_NO_CANCEL_API', sessionId: sid };
    try {
      await api.cancelTurn(sid, { timeoutMs: 8000 });
      audit({ action: 'silence-cancel', sessionKey: key, ok: true, code: 'WECHAT_SILENCE_CANCELLED' });
      return { ok: true, sessionId: sid };
    } catch (error) {
      audit({ action: 'silence-cancel', sessionKey: key, ok: false, code: 'WECHAT_CANCEL_FAILED' });
      log(`[wechat] 静默到期取消回合失败：${clean(error?.message ?? error, 120)}`);
      return { ok: false, code: 'WECHAT_CANCEL_FAILED', error: clean(error?.message ?? error, 120), sessionId: sid };
    }
  }

  function assistantTextOf(event) {
    const blocks = event?.data?.message?.content ?? event?.data?.content ?? [];
    if (!Array.isArray(blocks)) return '';
    return blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
  }

  function usageTokensOf(event) {
    try {
      const raw = usageOfEvent(event);
      if (!raw) return 0;
      return totalTokensOf(normalizeUsage(raw));
    } catch { return 0; }
  }

  function keyForSession(sessionId) {
    if (!sessionId) return '';
    for (const [key, item] of Object.entries(sessions?.sessions ?? {})) {
      if (item?.sessionId === sessionId) return key;
    }
    for (const [key, chat] of Object.entries(state?.chats ?? {})) {
      if (chat?.turn?.sessionId === sessionId) return key;
    }
    return '';
  }

  /** 处理一条 DSH 会话事件（供事件泵调用；测试可直接调）。 */
  function handleSessionEvent(sessionId, event) {
    if (stopped) return { ok: false, stopped: true };
    loadState(); loadSessions();
    const sid = String(sessionId ?? '').trim();
    const type = String(event?.type ?? '').trim();
    if (!sid || !type) return { ok: false, code: 'WECHAT_EVENT_INVALID' };
    const key = keyForSession(sid);
    if (!key) return { ok: false, code: 'WECHAT_EVENT_UNKNOWN_SESSION' };
    const chat = state.chats[key];
    if (!chat) return { ok: false, code: 'WECHAT_NO_CHAT' };
    const turn = chat.turn;
    // P74 R30 修复：任何来自该会话当前回合的真实事件（turn/start、assistant/message、assistant/attempt、tool/web 等）
    // 都是进展 → 刷新活动时钟，旧看门狗只按「无真实活动」的空闲时长兜底。
    if (turn && turn.sessionId === sid) turn.lastActivityAt = now();
    if (type === 'turn/start') {
      if (turn && turn.sessionId === sid && !turn.turnId) turn.turnId = String(event?.data?.turn ?? '');
      return { ok: true, key, type };
    }
    if (type === 'assistant/message' || type === 'assistant/attempt') {
      const tokens = usageTokensOf(event);
      if (turn && turn.sessionId === sid) {
        if (tokens > 0) turn.usage += tokens;
        if (type === 'assistant/message') {
          const text = assistantTextOf(event);
          if (text) turn.text = clean(`${turn.text || ''}\n${text}`, 4000);
        }
      }
      return { ok: true, key, type, tokens };
    }
    if (type === 'turn/end') {
      if (!turn || turn.sessionId !== sid) return { ok: false, code: 'WECHAT_NO_ACTIVE_TURN' };
      const tid = String(event?.data?.turn ?? '');
      if (turn.turnId && tid && tid !== turn.turnId) return { ok: false, code: 'WECHAT_TURN_MISMATCH' };
      const reason = clean(event?.data?.reason ?? '', 40);
      chat.turnUsage = num(chat.turnUsage) + num(turn.usage);
      chat.turns = num(chat.turns) + 1;
      if (turn.text) chat.lastAssistantText = clean(turn.text, 1200);
      chat.turn = null;
      // P74-S5：回合结束但仍在连续静默窗内 → 记 active lease（定向事件/补发提醒可唤回同一会话；5 分钟到点不再唤醒）。
      engineArmLease(key);
      state.counters.turnsCompleted += 1;
      if (/error|fail|cancel|abort/i.test(reason)) {
        state.counters.turnsFailed += 1;
        chat.lastError = `回合结束原因：${reason}`;
        chat.lastErrorCode = 'WECHAT_TURN_FAILED';
      }
      persist();
      return { ok: true, key, type, reason, usage: chat.turnUsage };
    }
    return { ok: true, key, type, ignored: true };
  }

  function handleSessionSnapshot(sessionId, snapshot) {
    try {
      const sid = String(sessionId ?? '');
      const key = keyForSession(sid);
      if (!key) return;
      const chat = state.chats[key];
      if (!chat) return;
      const proj = snapshot?.projections?.values?.tokenUsage ?? snapshot?.tokenUsage;
      if (proj) {
        const total = totalTokensOf(normalizeUsage(proj));
        if (Number.isFinite(total) && total > chat.turnUsage) chat.turnUsage = total;
      }
    } catch {}
  }

  async function pumpEvents(signal) {
    if (!api?.events?.mux) return;
    while (!stopped && !signal?.aborted) {
      try {
        const stream = api.events.mux({}, signal);
        for await (const frame of stream) {
          if (stopped || signal?.aborted) break;
          const payload = frame?.envelope?.payload ?? frame?.payload ?? frame;
          if (!payload || typeof payload !== 'object') continue;
          if (payload.type === 'session/event' && payload.sessionId) handleSessionEvent(payload.sessionId, payload.event || {});
          else if (payload.type === 'session/snapshot' && payload.sessionId) handleSessionSnapshot(payload.sessionId, payload.snapshot || {});
        }
      } catch (error) {
        if (!stopped && !signal?.aborted) log(`[wechat] 事件泵中断：${clean(error?.message ?? error, 100)}`);
      }
      if (stopped || signal?.aborted) break;
      await sleep(1000);
    }
  }

  // ── S8 阶段2B：DSH 会话的 follow 恢复 / DSH 重启后的旧会话核对 ──────────────
  /**
   * 保证本 runtime 实例对某个 DSH 会话调用过 events.follow。
   * NodeApiClient 的 follow 会把 sessionId 记进 _desiredFollows 并在每次 remote.mux 重连时重放；
   * 但桥接重启后新客户端实例的 _desiredFollows 是空的——复用的旧会话如果不重新 follow，
   * DSH 的 turn/end 事件永远不会到，回合只能等 180s 看门狗超时（真机 18:06:31 的现象）。
   */
  function ensureSessionFollowed(sessionId) {
    const sid = String(sessionId ?? '').trim();
    if (!sid) return false;
    if (followedSessions.has(sid)) return true;
    try {
      if (typeof api?.events?.follow === 'function') {
        api.events.follow(sid);
        followedSessions.add(sid);
        return true;
      }
    } catch (error) {
      log(`[wechat] 重新 follow DSH 会话失败（下次 tick 再试）：${clean(error?.message ?? error, 100)}`);
    }
    return false;
  }

  /** 对持久化的微信 DSH 会话全部补一次 follow（幂等，已在集合里的跳过）。 */
  function refollowPersistedSessions() {
    loadSessions();
    for (const entry of Object.values(sessions.sessions || {})) {
      if (entry?.sessionId) ensureSessionFollowed(entry.sessionId);
    }
  }

  async function withSoftTimeout(promise, ms) {
    let timerId = null;
    try {
      return await Promise.race([
        Promise.resolve(promise),
        new Promise((resolve) => {
          timerId = setTimeout(() => resolve({ __softTimeout: true }), Math.max(100, Number(ms) || 3000));
          try { timerId.unref?.(); } catch {}
        }),
      ]);
    } finally {
      if (timerId) { try { clearTimeout(timerId); } catch {} }
    }
  }

  /**
   * 向 DSH 要一份当前会话 id 清单（api.sessions.list）。返回 Set；接口不存在/超时/失败/形状不认识一律返回 null
   * （null = 未知，不据此退役任何本地映射，避免误删；仍会重新 follow）。
   */
  async function fetchDshSessionIds() {
    if (typeof api?.sessions?.list !== 'function') return null;
    try {
      const res = await withSoftTimeout(api.sessions.list({}), 3000);
      if (!res || res.__softTimeout === true) return null;
      const value = unwrap(res, 'sessions.list');
      const items = Array.isArray(value?.items) ? value.items : (Array.isArray(value) ? value : null);
      if (!items) return null;
      return new Set(items.map((item) => String(item?.sessionId || '')).filter(Boolean));
    } catch (error) {
      log(`[wechat] 读取 DSH 会话清单失败（不据此退役，继续按本地映射）：${clean(error?.message ?? error, 100)}`);
      return null;
    }
  }

  /**
   * DSH 重启后，本地 wechat-sessions.json 里保留的旧 sessionId 可能已不在新 DSH 的会话清单里。
   * 首次 tick / 启动时核对一次：清单里没有的 → 退役本地映射（下次唤醒完整重建）；还在的 → 补 follow。
   * 清单取不到（null）时只补 follow、不退役。
   */
  async function reconcileSessionsWithDsh(reason = 'runtime-start') {
    loadSessions();
    const entries = Object.entries(sessions.sessions || {});
    if (!entries.length) return { ok: true, checked: 0, retired: 0, followed: 0 };
    const liveIds = await fetchDshSessionIds();
    let retired = 0;
    let followed = 0;
    for (const [key, entry] of entries) {
      const sid = String(entry?.sessionId || '');
      if (!sid) continue;
      if (liveIds && !liveIds.has(sid)) {
        retireSession(key, 'dsh-session-missing');
        retired += 1;
        log(`[wechat] DSH 会话已不在当前会话清单（DSH 重启/归档？）→ 退役本地映射，下次唤醒重建（keyHash=${hashWechatSessionKey(key)}）`);
        audit({ action: 'session-stale-retired', sessionKey: key, ok: true, code: 'DSH_SESSION_MISSING', reason: clean(reason, 40) });
      } else if (ensureSessionFollowed(sid)) {
        followed += 1;
      }
    }
    if (retired || followed) persist();
    return { ok: true, checked: entries.length, retired, followed };
  }

  // ── DSH 会话 ──────────────────────────────────────────────────────────────
  async function archiveSession(sessionId) {
    if (!sessionId) return;
    try { api?.events?.forget?.(sessionId); } catch {}
    try {
      if (typeof api?.workspace?.archiveSession === 'function') {
        await api.workspace.archiveSession({ sessionId, stopActivity: true });
      }
    } catch {}
  }

  function retireSession(key, reason = 'retired') {
    loadSessions();
    const entry = sessions.sessions[key];
    if (entry?.sessionId) {
      sessions.retired.push({ sessionId: entry.sessionId, key, at: now(), reason: clean(reason, 40) });
      sessions.retired = sessions.retired.slice(-MAX_RETIRED);
      delete sessions.sessions[key];
      sessionsDirty = true;
      followedSessions.delete(entry.sessionId);
      void archiveSession(entry.sessionId);
      try { svc.revokeWechatSessionToken?.({ key }); } catch {}
    }
    modelApplied.delete(key);
    return entry || null;
  }

  function fingerprintNow() {
    try {
      if (typeof readFingerprints === 'function') return String(readFingerprints()?.wechat ?? '');
      if (repoRoot) return String(readPresetFingerprints(repoRoot)?.wechat ?? '');
    } catch {}
    return '';
  }

  function modelChoice(cfgNow) {
    const wsys = normalizeSubsystemsConfig(cfgNow.subsystems).wechat;
    const sm = subsystemModel(cfgNow, 'wechat');
    const provider = sm.provider || String(cfgNow?.dsh?.provider || 'deepseek-official').trim() || 'deepseek-official';
    let model = sm.model;
    if (!sm.configured) {
      const spec = parseModelSpec(cfgNow?.dsh?.model, provider);
      model = spec.model || 'deepseek-flash';
    }
    const effort = sm.effort || String(wsys.effort || '').trim() || '';
    return { provider, model, effort, preset: wsys.preset || 'genzai-wechat' };
  }

  /** 对 DSH 会话应用微信面模型/强度（同 QQ ensureChatModel 形状；假 API 测试覆盖）。返回 'applied'|'not-found'|'failed'。 */
  async function applyModel(key, sessionId, cfgNow) {
    if (typeof api?.sessions?.selectModel !== 'function') return 'applied';
    const choice = modelChoice(cfgNow);
    const selectionKey = `${choice.provider}|${choice.model}|${choice.effort}`;
    if (modelApplied.get(key) === `${sessionId}|${selectionKey}`) return 'applied';
    const base = { sessionId, provider: choice.provider, model: choice.model };
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const request = { ...base, ...(choice.effort && attempt === 1 ? { reasoningEffort: choice.effort } : {}) };
        unwrap(await api.sessions.selectModel(request), 'session.selectModel');
        modelApplied.set(key, `${sessionId}|${selectionKey}`);
        return 'applied';
      } catch (error) {
        const message = String(error?.message ?? error);
        if (attempt === 1 && choice.effort && /does not support reasoning effort/i.test(message)) continue;
        if (/not[- ]?found/i.test(message)) { modelApplied.delete(key); return 'not-found'; }
        log(`[wechat] 设置会话模型失败（${key}）：${clean(message, 120)}`);
        return 'failed';
      }
    }
    return 'failed';
  }

  /** 保证会话存在/可用；必要时退役重建（预设指纹/角色换绑/DSH 侧不存在）。 */
  async function ensureSession(key, binding, cfgNow) {
    loadSessions();
    const choice = modelChoice(cfgNow);
    let entry = sessions.sessions[key] || null;
    if (entry) {
      const sameChar = entry.characterId === binding.characterId;
      const samePreset = (entry.preset || choice.preset) === choice.preset;
      const fp = fingerprintNow();
      const fpChanged = Boolean(fp && entry.fingerprint && entry.fingerprint !== fp);
      if (!sameChar || !samePreset || fpChanged) {
        retireSession(key, !sameChar ? 'character-changed' : (!samePreset ? 'preset-changed' : 'preset-fingerprint'));
        entry = null;
      }
    }
    if (entry) {
      // 复用前先补 follow（桥接重启后新 DSH 客户端实例的 _desiredFollows 为空；不补就收不到 turn 事件）。
      ensureSessionFollowed(entry.sessionId);
      const applied = await applyModel(key, entry.sessionId, cfgNow);
      if (applied === 'not-found') {
        retireSession(key, 'session-not-found');
        entry = null;
      } else {
        // DSH 重启后旧会话可能已不在当前 DSH 的会话清单里（selectModel 未必报 not-found）：
        // 清单取得到且缺了这个 id → 本地映射失效，退役并在本次调用里重建；取不到清单(null)则按未知继续复用。
        const liveIds = await fetchDshSessionIds();
        if (liveIds && !liveIds.has(entry.sessionId)) {
          log(`[wechat] 复用前发现 DSH 会话已不在会话清单 → 退役并重建（keyHash=${hashWechatSessionKey(key)}）`);
          audit({ action: 'session-stale-retired', sessionKey: key, ok: true, code: 'DSH_SESSION_MISSING', reason: 'ensure-session' });
          retireSession(key, 'dsh-session-missing');
          entry = null;
        } else {
          entry.lastUsedAt = now();
          sessionsDirty = true;
          return { ok: true, sessionId: entry.sessionId, created: false };
        }
      }
    }
    // 新建：workspace + create + rename + follow
    let workspaceId = '';
    try {
      const controller = workspaceController || {
        create: async ({ path: target }) => unwrap(await api.workspace.create({ path: target }), 'workspace.create'),
        rename: async (id, title) => unwrap(await api.workspace.rename({ workspaceId: id, title }), 'workspace.rename'),
        delete: async (id) => unwrap(await api.workspace.delete({ workspaceId: id }), 'workspace.delete'),
        list: async () => unwrap(await api.workspace.list(), 'workspace.list'),
      };
      workspaceId = await ensureWorkspaceFn({
        controller, dshHome, workspacePath: workspaceDir, title: 'GENZAI-微信', log, sessionId: '',
      });
    } catch (error) {
      log(`[wechat] 工作区登记失败（继续建会话）：${clean(error?.message ?? error, 120)}`);
    }
    let sessionId = '';
    try {
      const created = await api.sessions.create({ workspaceId, agentPreset: choice.preset });
      const value = unwrap(created, 'session.create');
      sessionId = String(value?.sessionId ?? '');
    } catch (error) {
      const message = String(error?.message ?? error);
      return { ok: false, code: 'WECHAT_SESSION_CREATE_FAILED', error: `无法创建微信 DSH 会话（preset ${choice.preset}）：${clean(message, 160)}` };
    }
    if (!sessionId) return { ok: false, code: 'WECHAT_SESSION_CREATE_FAILED', error: 'session.create 没有返回 sessionId' };
    try {
      if (typeof api.sessions.rename === 'function') {
        await api.sessions.rename({ sessionId, title: formatSessionTitle(binding.characterName || 'GENZAI-微信', now()) });
      }
    } catch {}
    ensureSessionFollowed(sessionId);
    sessions.sessions[key] = {
      sessionId, key, characterId: binding.characterId, characterName: binding.characterName || '',
      account: binding.account, preset: choice.preset, fingerprint: fingerprintNow(), workspaceId: String(workspaceId || ''),
      createdAt: now(), lastUsedAt: now(),
    };
    sessionsDirty = true;
    try { await applyModel(key, sessionId, cfgNow); } catch {}
    audit({ action: 'session-create', sessionKey: key, ok: true });
    return { ok: true, sessionId, created: true };
  }

  // ── 提示词 ────────────────────────────────────────────────────────────────
  function memoryDigestFor(binding, key, cfgNow, focusText) {
    try {
      const ch = cfgNow?.characterHome || {};
      if (ch.enabled === false || ch.memoryEnabled === false || ch.legacyMemoryCard === true) return '';
      const m = ch.memory && typeof ch.memory === 'object' ? ch.memory : {};
      const budgets = {
        short: m.shortInjectChars ?? 30000, long: m.longInjectChars ?? 10000, longCatalog: m.longCatalogChars ?? 7000,
        longRecall: m.longRecallChars ?? 3000, critical: m.criticalInjectChars ?? 10000, preview: m.previewChars ?? 300,
        recallEntry: m.longRecallEntryChars ?? 800, maxRecall: m.maxRecallEntries ?? 3, total: m.digestMaxChars ?? 50000,
        autoRecall: m.autoRecall !== false,
      };
      return renderMemory(binding.characterDir, {
        mode: 'wechat', platform: 'wechat', key, ownerQQ: '', focusText: String(focusText || '').slice(0, 300),
        budgets, autoRecall: budgets.autoRecall,
        accessLines: pendingAccessLines(binding.characterDir, key, { now: Date.now() }),
      }) || '';
    } catch { return ''; }
  }

  function buildHeadText(binding, chat, accountName) {
    const kind = chat.chatType === 'group' ? '群聊' : '私聊';
    const who = chat.chatType === 'group' ? `群「${chat.name || chat.chatId}」` : `好友${chat.name ? `「${chat.name}」` : ''}`;
    return `我的微信小号：${accountName || binding.account}；当前是${kind}：${who}（${chat.key}）。`;
  }

  function defaultInitialPrompt(cfgNow) {
    const s = cfgNow?.subsystems?.wechat?.initialPrompt ?? cfgNow?.socialV2?.initialPrompt;
    return typeof s === 'string' ? s.trim().slice(0, 2000) : '';
  }

  function buildTokenLines(key, characterId, characterDir) {
    const issued = svc.issueWechatSessionToken?.({ key, characterId });
    if (!issued?.ok) return { ok: false, code: issued?.code || 'WECHAT_TOKEN_ISSUE_FAILED', error: issued?.error || '签发微信会话令牌失败' };
    let principalToken = '';
    try { principalToken = String(issuePrincipal(characterDir, 'wechat') || ''); } catch {}
    const lines = [`【会话令牌】${issued.token}（wx_* 工具、home_memory_deep、home_memory_access 与 home_wechat_note 在参数 token 里带它；只属于本会话 ${key}，不外借、不写进消息/日志）`];
    if (principalToken) lines.push(`【角色令牌】${principalToken}（home_prompt / home_character_card / home_inner_state / home_skill / home_command / home_subsystem / home_token / home_mailbox / home_local_text 的 token 参数带它；属于这个角色的微信面；记忆读写 home_memory_deep / home_memory_access 请用上面的会话令牌，别用角色令牌）`);
    return { ok: true, tokenLine: lines.join('\n') };
  }

  /** 回合边界：到线提醒 / 交接（请求或强制）——返回 {handoffBlock, nudge, retired}。 */
  async function prepareHandoff(chat, binding, key, cfgNow) {
    const wsys = normalizeSubsystemsConfig(cfgNow.subsystems).wechat;
    if (wsys.handoffEnabled === false) return { handoffBlock: '', nudge: '' };
    const budget = Math.max(20000, Number(wsys.contextBudgetTokens) || 300000);
    const forceAt = Math.max(budget, Number(wsys.forceAtTokens) || 350000);
    const tokens = num(chat.turnUsage);
    let desired = null;
    try { desired = readDesired(binding.characterDir, { target: 'wechat', key }); } catch { desired = null; }
    const pending = chat.handoff?.summary ? chat.handoff : null;
    if (pending) return { handoffBlock: renderHandoffBlock({ summary: pending.summary, at: pending.at || new Date().toISOString(), fromSession: pending.fromSession || '', by: 'wechat' }), nudge: '', fromPending: true };
    // P74-S7 R23：默认单会话持续 + DSH 原生提前压缩；固定 token 线不再自动换会话/提醒，手动 desired 保留。
    if (!desired?.summary && wsys.singleSession !== false) return { handoffBlock: '', nudge: '' };
    if (desired?.summary || tokens >= forceAt) {
      const existing = loadSessions().sessions[key];
      if (existing) {
        const lastUser = chat.unread.length ? chat.unread[chat.unread.length - 1].text : '';
        const summary = clean(desired?.summary || buildWechatHandoffSummary({ lastUser, lastAssistant: chat.lastAssistantText, next: '' }), 1200);
        const fromSession = existing.sessionId;
        retireSession(key, desired?.summary ? 'requested' : 'auto-context');
        chat.handoff = { summary, at: new Date().toISOString(), fromSession };
        if (desired?.summary) { try { clearDesired(binding.characterDir, { target: 'wechat', key }); } catch {} }
        try {
          appendContextHandoff(stateDirAbs, { category: 'wechat', sessionId: fromSession, reason: desired?.summary ? 'requested' : 'auto-context', at: now() }, { source: 'bridge' });
        } catch {}
        chat.turnUsage = 0;
        audit({ action: 'handoff', sessionKey: key, ok: true, code: desired?.summary ? 'requested' : 'auto-context' });
        return { handoffBlock: renderHandoffBlock(chat.handoff), nudge: '', fromSession, retired: true };
      }
    }
    if (tokens >= budget && now() - num(chat.lastNudgeAt) > WECHAT_HANDOFF_NUDGE_GAP_MS) {
      chat.lastNudgeAt = now();
      return {
        handoffBlock: '',
        nudge: `【上下文提醒】约 ${Math.round(tokens / 1000)}k tokens（提醒线 ${Math.round(budget / 1000)}k）：这段告一段落时先用 home_subsystem(action="handoff", summary="上一段在做什么 / 卡在哪 / 下一步") 写一句交接，别把整段历史带走。`,
      };
    }
    return { handoffBlock: '', nudge: '' };
  }

  async function deliverWake(chat, key, binding, cfgNow, wcfg) {
    const t = now();
    const wsys = normalizeSubsystemsConfig(cfgNow.subsystems).wechat;
    const reason = chat.wake?.reason || 'called';
    const isCommand = reason === 'command';
    let existingSession = loadSessions().sessions[key] || null;
    // 先看旧会话是否还作数（角色换绑/预设改名/预设指纹变化 → 先退役，本次必须走完整唤醒 + 新建会话）。
    if (existingSession) {
      const choice = modelChoice(cfgNow);
      const fpNow = fingerprintNow();
      const changed = existingSession.characterId !== binding.characterId ? 'character-changed'
        : ((existingSession.preset || choice.preset) !== choice.preset ? 'preset-changed'
          : (fpNow && existingSession.fingerprint && existingSession.fingerprint !== fpNow ? 'preset-fingerprint' : ''));
      if (changed) { retireSession(key, changed); existingSession = null; }
    }
    let handoff = { handoffBlock: '', nudge: '' };
    if (existingSession) handoff = await prepareHandoff(chat, binding, key, cfgNow);
    const dailyEnabled = dailyPromptEnabled(cfgNow) && Boolean(binding.characterDir);
    const dailyGate = dailyEnabled
      ? dailyManualDue({ characterDir: binding.characterDir, surface: 'wechat', now: t, config: cfgNow })
      : { enabled: false, due: false };
    const dailyManual = Boolean(dailyGate.enabled && dailyGate.due);
    let continuing = dailyEnabled
      ? (!dailyManual && !isCommand)
      : (Boolean(loadSessions().sessions[key]) && !isCommand && !handoff.retired && !handoff.handoffBlock);
    const ensured = await ensureSession(key, binding, cfgNow);
    if (!ensured.ok) {
      chat.lastError = ensured.error || '创建会话失败';
      chat.lastErrorCode = ensured.code || 'WECHAT_SESSION_CREATE_FAILED';
      chat.wake = chat.wake ? { ...chat.wake, dueAt: t + 15000 } : null;
      state.lastError = chat.lastError; state.lastErrorCode = chat.lastErrorCode;
      audit({ action: 'wake-failed', sessionKey: key, ok: false, code: chat.lastErrorCode });
      return { ok: false, code: chat.lastErrorCode, error: chat.lastError, retry: true };
    }
    const sessionId = ensured.sessionId;
    // DSH 侧会话已不存在（selectModel not-found）→ ensureSession 刚重建：不能再用短续接，改走完整唤醒。
    if (ensured.created === true && !isCommand) continuing = false;
    const tokenRes = buildTokenLines(key, binding.characterId, binding.characterDir);
    if (!tokenRes.ok) {
      chat.lastError = tokenRes.error; chat.lastErrorCode = tokenRes.code;
      chat.wake = chat.wake ? { ...chat.wake, dueAt: t + 15000 } : null;
      return { ok: false, code: tokenRes.code, error: tokenRes.error, retry: true };
    }
    const accountName = state.account?.name || binding.account;
    const batch = chat.unread.slice(0, maxBatch);
    const recent = chat.history.slice(-(maxBatch + 12));
    const snapshotText = buildWechatSnapshotText({
      key, chatName: chat.name, chatType: chat.chatType, reason, batch, recent,
    });
    const timeLine = localTimeBlock(t, resolveTimezone(cfgNow));
    // P74-R3：微信小抄摘要进提示词前过 policy（只本会话自己的 key）。
    const notesLine = sessionNoteReadable({ principal: { id: 'wechat' }, key, targetKey: key, mode: 'default' })
      ? readNotesLine(binding.characterDir, key) : '';
    const focus = batch.length ? batch[batch.length - 1].text : '';
    const memoryDigest = memoryDigestFor(binding, key, cfgNow, focus);
    // 「首次」只给这个微信面的第一次唤醒（首次场景的 bootstrap 文案）；之后每个会话的首次唤醒按原因走被叫/补历史。
    const scene = dailyManual
      ? 'first'
      : (continuing ? 'continue' : (isCommand ? 'command' : (chat.seenFirstWake || chat.lastWakeAt || state.everWoke ? wechatSceneForWake(reason) : 'called')));
    let policyGroupLine = chat.chatType === 'group' ? `群策略：只回 @我/叫我名字/引用我；自由插话${wcfg.group.freeChat.enabled ? `已开（概率 ${wcfg.group.freeChat.chance}/${wcfg.group.freeChat.cooldownSec}s/每分钟 ${wcfg.group.freeChat.maxRepliesPerMinute}）` : '默认关'}。` : '';
    if (chat.chatType === 'group' && chatPolicyRuntime) {
      try {
        const gotPolicy = chatPolicyRuntime.getPolicy(binding.characterDir, key);
        if (gotPolicy.configured) {
          const pp = gotPolicy.policy;
          policyGroupLine = `群策略（主人设定）：${pp.mode === 'online' ? '长期在线——普通消息按批（窗口内或累计到条数）叫醒一次由你决定是否插话，@/引用/称呼/暗号即时醒' : '叫我才看/回——只有 @/引用/主人设的称呼或暗号才叫醒你；普通消息只看本群公开上下文，不逐条烧模型'}；称呼：${pp.aliases.length ? pp.aliases.join('、') : '未设'}；暗号：${pp.codewords.length ? '已设（命中即醒）' : '未设'}；主动开话题：${pp.proactive.enabled ? '主人已开（仅时段内候选叫醒，可决定不说）' : '关'}。`;
        }
      } catch {}
    }
    const statusText = renderWechatStatusText({
      key, chatType: chat.chatType, chatName: chat.name, accountId: binding.account,
      unreadCount: chat.unread.length, batchCount: batch.length, reason,
      groupLine: policyGroupLine,
      budgetLine: handoff.nudge || '', handoffNudge: '',
    });
    // 主循环派单：把命令内容（目标会话/任务/要发的内容/回写方式）拼进状态块，走 wechat:command 场景。
    let commandText = '';
    if (isCommand && chat.wake?.commandId) {
      let command = null;
      try { command = typeof findCommand === 'function' ? findCommand(binding.characterDir, chat.wake.commandId) : null; } catch { command = null; }
      const payload = command?.payload && typeof command.payload === 'object' ? command.payload : {};
      const textValue = String(payload.text ?? payload.message ?? command?.goal ?? '').slice(0, 2000);
      const lines = [
        `【主循环派给微信的任务】${chat.wake.commandId}`,
        `【目标会话】${key}`,
        command ? `【任务】${String(command.goal ?? '').slice(0, 1200)}` : '【任务】（命令表里没找到这条命令：只按下面的目标会话与要发的内容做，拿不准就 home_command(action="ask")）',
        command?.constraints ? `【约束】${String(command.constraints).slice(0, 800)}` : '',
        `【要发的内容】${textValue}`,
        '【怎么做】用 wx_send_message(chatKey=目标会话, token=【会话令牌】, text=…) 发给上面这个白名单目标会话（当前会话就是目标时可 wx_reply）；不要群发，不要发到名单外。',
        `【回写】完成后 home_command(action="update", id="${chat.wake.commandId}", command={state:"done"|"failed", result:{...}})。`,
      ].filter(Boolean);
      commandText = lines.join('\n');
    }
    // P74-S5：统一引擎的定向事件/补发提醒随这次唤醒交给同一会话；并说明等待工具的口径（模型可见文案与实际行为一致）。
    const engineEvents = Array.isArray(chat.wake?.engineEvents) ? chat.wake.engineEvents : [];
    const engineBlock = engineEvents.map((e) => (e.kind === 'follow_up_due'
      ? `【补发提醒】${e.summary || '你之前设的补发定时到了：对方还没有新消息。要不要补一句由你决定（用正常发送工具，内容由你定）；不发也可以继续等或结束本轮。'}（内容由你定；代码不会自动生成或发送；不想发也可以继续等或结束本轮。）`
      : `【定向事件 · 来自 ${e.source || 'main'}】${e.summary || '主循环/子系统发来一条事件，请查看后决定是否处理或回复。'}`)).join('\n');
    const waitLine = '【等待】想等对方接话就调用 wx_wait_for_messages（等待不花 token）：连续 5 分钟没有新消息会自动静默结束本轮（返回 terminal，不要发告别、不会再叫醒你）；可以传 timeoutMs 只等更短一段，或传 followUpAfterMs 到点叫醒你决定要不要补一句（不自动发送；对方上次发言后最多 2 次，新消息/关闭/睡眠会撤销）。';
    // P74-S6 R18：群策略事件块（显式告诉模型为什么被叫醒/可以决定不说；代码绝不自动生成或发送）。
    const policyEventBlock = reason === 'proactive'
      ? '【主动开话题候选 · 主人允许的时段】现在是可以由你决定要不要在群里主动开口的候选时刻。可以决定不说：不发、不调用发送工具或直接结束本回合都算一次尝试（不会自动重试补足，也不会绕过每日上限）；要说就必须用正常发送工具（wx_send_message/wx_reply）发给本群当前会话，内容由你定。'
      : (reason === 'online_batch'
        ? '【长期在线 · 批量窗口】群里的普通消息已累计到批次窗口/条数，叫醒你一次：先看本群近期公开上下文，再自行决定是否插话；想说就用正常发送工具，不想说可直接结束本轮。'
        : '');
    // 定向事件/补发提醒块放最前（statusText 会被续接提示词截到 2000 字，不能让事件块被截掉）。
    const statusTextWithCommand = [engineBlock, policyEventBlock, statusText, commandText, waitLine].filter(Boolean).join('\n');
    const maxOutbound = Math.max(1, Number(wcfg.send.maxBubbles) || 4);
    let built;
    if (continuing) {
      built = buildWechatContinuationPrompt({
        characterDir: binding.characterDir, wakeKey: key, reason, characterName: binding.characterName,
        // P74-S5：续接也要带上定向事件/补发提醒块与等待说明（以前只传 statusText，续接时这些会丢）。
        statusText: statusTextWithCommand, notesLine, tokenLine: tokenRes.tokenLine, timeLine, snapshotText, handoffBlock: handoff.handoffBlock,
        maxChars: Math.min(4000, Math.max(800, Number(wsys.maxWakeChars) || 4000)),
      });
    } else {
      built = buildWechatWakePrompt({
        characterDir: binding.characterDir, scene: scene === 'continue' ? 'called' : scene, reason, wakeKey: key,
        characterName: binding.characterName, headText: buildHeadText(binding, chat, accountName),
        statusText: statusTextWithCommand, notesLine, tokenLine: tokenRes.tokenLine, timeLine, memoryDigest,
        initialPrompt: scene === 'first' ? defaultInitialPrompt(cfgNow) : '', maxOutbound, snapshotText,
        handoffBlock: handoff.handoffBlock, maxChars: Math.max(4000, Number(wsys.maxWakeChars) || 60000),
      });
    }
    const ledgerBlock = renderWorkLedgerBlock(binding.characterDir, key, { maxChars: 420 });
    let promptText = ledgerBlock ? `${built.text}\n\n${ledgerBlock}` : built.text;
    if (isCommand && dailyManual) promptText = `【醒来 · 派单】主循环给我派了命令；读命令、看目标会话并回写。\n\n${promptText}`;
    // 投递 DSH
    let accepted;
    try {
      accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
    } catch (error) {
      chat.lastError = `投递失败：${clean(error?.message ?? error, 140)}`; chat.lastErrorCode = 'WECHAT_PROMPT_FAILED';
      chat.wake = chat.wake ? { ...chat.wake, dueAt: t + 15000 } : null;
      state.lastError = chat.lastError; state.lastErrorCode = chat.lastErrorCode;
      audit({ action: 'wake-failed', sessionKey: key, ok: false, code: chat.lastErrorCode });
      return { ok: false, code: chat.lastErrorCode, error: chat.lastError, retry: true };
    }
    if (!accepted?.result?.ok) {
      const err = accepted?.result?.error || {};
      chat.lastError = `消息未被 DSH 接受：${clean(`${err.code || ''} ${err.message || err.error || ''}`, 140)}`;
      chat.lastErrorCode = 'WECHAT_PROMPT_REJECTED';
      chat.wake = chat.wake ? { ...chat.wake, dueAt: t + 15000 } : null;
      state.lastError = chat.lastError; state.lastErrorCode = chat.lastErrorCode;
      audit({ action: 'wake-failed', sessionKey: key, ok: false, code: chat.lastErrorCode });
      return { ok: false, code: chat.lastErrorCode, error: chat.lastError, retry: true };
    }
    if (dailyManual && binding.characterDir) {
      try {
        markDailyManual({
          characterDir: binding.characterDir, surface: 'wechat', sessionId,
          hash: buildDailyManualHash(promptText), now: now(), config: cfgNow,
        });
      } catch {}
    }
    // 已接受：清掉这批未读、记回合、清交接
    const deliveredIds = new Set(batch.map((m) => m.msgId));
    chat.unread = chat.unread.filter((m) => !deliveredIds.has(m.msgId));
    seq.wake += 1;
    chat.turn = {
      sessionId, startedAt: t, timeoutAt: t + Math.max(5000, Number(turnTimeoutMs) || WECHAT_TURN_TIMEOUT_MS),
      wakeId: `w_${t}_${seq.wake}`, reason: continuationReason(reason, continuing), turnId: '', usage: 0, text: '', batch,
      // P74 R30 修复：真实活动时钟起点（之后由会话事件/入站/引擎保护窗口刷新；旧看门狗只按「空闲」兜底）。
      lastActivityAt: t,
    };
    chat.lastWakeAt = t;
    chat.lastWakeReason = reason;
    chat.seenFirstWake = true;
    state.everWoke = true;
    chat.lastError = ''; chat.lastErrorCode = '';
    // 交接块已经带进这次提示词：清掉 pending handoff（新会话下一轮不再重复带）。
    if (handoff.handoffBlock) chat.handoff = null;
    chat.wake = null;
    state.counters.woke += 1;
    // P74-S5：开始回合即记 active lease（回合内/回合结束后仍在静默窗时，定向事件/补发提醒可唤回同一会话）。
    engineArmLease(key);
    state.lastError = ''; state.lastErrorCode = '';
    audit({ action: 'wake', sessionKey: key, ok: true, code: `${scene}:${reason}` });
    return { ok: true, sessionId, scene: isCommand ? 'command' : scene, continuing, promptChars: promptText.length, wakeId: chat.turn.wakeId };
  }

  function continuationReason(reason, continuing) {
    return continuing ? 'continue' : reason;
  }

  // ── 入站轮询 ──────────────────────────────────────────────────────────────
  function sanitizeInboundError(res) {
    return { code: clean(res?.code || 'WECHAT_HELPER_ERROR', 64), error: clean(res?.error || res?.hint || '拉取消息失败', 160) };
  }

  async function pullChat(chat, wcfg, binding, cfgNow, t) {
    const key = chat.key;
    // 拉取（带 since 游标；游标失效时回退首次拉取，靠 msgId 去重）
    let page = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const query = { limit: 50 };
      if (chat.cursor) query.since = chat.cursor;
      let res;
      try { res = await helperClient.getMessages(chat.chatId, query); } catch (error) { res = { ok: false, code: 'WECHAT_HELPER_ERROR', error: clean(error?.message ?? error, 120) }; }
      if (res?.ok) { page = res; break; }
      if (chat.cursor && (res?.code === 'WECHAT_NOT_FOUND' || res?.code === 'WECHAT_INVALID_REQUEST')) {
        // 游标失效（helper 重启/状态重建）：清游标，重来一次无 since 的拉取。
        chat.cursor = '';
        continue;
      }
      chat.lastError = sanitizeInboundError(res).error; chat.lastErrorCode = sanitizeInboundError(res).code;
      return { ok: false, ...sanitizeInboundError(res) };
    }
    if (!page) return { ok: false, code: 'WECHAT_POLL_FAILED', error: '拉取消息失败' };
    chat.lastPullAt = t;
    const processMessages = (messages) => {
      for (const message of messages) {
        if (stopped) break;
        ingestMessage(chat, message, wcfg, binding, cfgNow, t);
      }
    };
    processMessages(page.messages || []);
    chat.cursor = page.nextCursor ?? chat.cursor;
    let guard = 1;
    while (page.hasMore && chat.cursor && guard < framesPerPoll) {
      guard += 1;
      let res;
      try { res = await helperClient.getMessages(chat.chatId, { limit: 50, since: chat.cursor }); } catch { res = { ok: false }; }
      if (!res?.ok) break;
      processMessages(res.messages || []);
      chat.cursor = res.nextCursor ?? chat.cursor;
      page = res;
    }
    pruneHistory(chat, maxHistoryPerChat, maxUnreadPerChat, state.counters);
    return { ok: true };
  }

  function ingestMessage(chat, rawMessage, wcfg, binding, cfgNow, t) {
    const account = binding.account;
    const message = rawMessage;
    const msgId = String(message?.msgId ?? '').trim();
    if (!msgId) return;
    state.counters.inbound += 1;
    const dedupeKey = chat.key + '|' + msgId;
    if (state.dedupe[dedupeKey] !== undefined) { state.counters.deduped += 1; return; }
    if (String(message.senderId ?? '') === account) { state.counters.ignoredSelf += 1; state.dedupe[dedupeKey] = t; return; }
    // P74-S6 R18：已为某角色×群配置新策略时以新策略为准（旧 freeChat/requireAt/names 不再另开）；未配置回退旧触发。
    let policyOn = false;
    try { policyOn = chat.chatType === 'group' && Boolean(chatPolicyRuntime) && chatPolicyRuntime.getPolicy(binding.characterDir, chat.key).configured === true; } catch { policyOn = false; }
    // P77-S5：同类保护默认关闭 → guardActive=false，下面与旧代码完全同路径（同一 rng 消耗、同一状态写入）。
    // 打开且旧路径（未配置群策略）时，先让 evaluateWechatInbound 在 freeChat 的副本上掷骰：
    // 若同类保护接住这次自动插话，副本丢弃 = 不消耗 lastFreeChatAt/freeChatTimes（不冒充插话发生）。
    const guardActive = chat.chatType === 'group' && wcfg.fishGuard?.enabled === true;
    // 主人/管理员在群里的发言（含指令/点名）与 QQ isOwner 放行同口径：不走同类保护闸、不延长冷却。
    const senderIsAdmin = Array.isArray(wcfg.admin) && wcfg.admin.includes(String(message?.senderId ?? '').trim());
    let scratchFree = null;
    let freeState = chat.freeChat;
    if (guardActive && !policyOn && chat.freeChat && typeof chat.freeChat === 'object') {
      scratchFree = {
        lastFreeChatAt: chat.freeChat.lastFreeChatAt ?? null,
        freeChatTimes: Array.isArray(chat.freeChat.freeChatTimes) ? [...chat.freeChat.freeChatTimes] : [],
      };
      freeState = scratchFree;
    }
    const trigger = evaluateWechatInbound(wcfg, message, {
      now: t, rng: random, state: freeState,
      ...(policyOn ? { freeChat: { enabled: false, chance: 0 }, requireAt: true } : {}),
    });
    state.dedupe[dedupeKey] = t;
    if (!trigger?.access?.allowed) {
      if (trigger?.reason === 'denied') state.counters.denied += 1; else state.counters.notWhitelisted += 1;
      audit({ action: 'inbound-blocked', sessionKey: chat.key, ok: false, code: trigger?.code || 'WECHAT_NOT_WHITELISTED' });
      return;
    }
    const record = pickRecord(message);
    chat.history.push(record);
    chat.unread.push(record);
    chat.lastInboundAt = t;
    // P74 R30 修复：回合进行中收到新入站也是真实进展（同时重置 S5 静默钟）；刷新活动时钟，旧看门狗不得把长对话当超时。
    if (chat.turn) chat.turn.lastActivityAt = t;
    // P74-S5：任意新入站（白名单通过）都重置统一引擎的静默锚点与补发计数；群非 @ 消息不因此额外唤醒（仍由 trigger 决定）。
    engineNoteInbound(chat.key, msgId, t, `${record.senderName || record.senderId || '微信'}：${record.text || '[非文字消息]'}`);
    chat.lastMessageAt = Math.max(num(chat.lastMessageAt), num(record.timestamp));
    // 同一个「她」的记忆：写短时记忆，key 就是本微信会话（先精确 key 隔离，不串别的会话）。
    try {
      if (cfgNow?.characterHome?.enabled !== false && cfgNow?.characterHome?.memoryEnabled !== false) {
        const event = {
          key: chat.key, kind: 'wechat', source: 'inbound', speaker: record.senderName || record.senderId || '微信',
          speakerId: record.senderId, isOwner: wcfg.admin.includes(record.senderId), isSelf: false,
          text: record.text || '[非文字消息]', at: new Date(record.timestamp || t).toISOString(),
        };
        const r = appendMemory(binding.characterDir, event, { source: 'wechat', idempotencyKey: `wechat:${account}:${msgId}`, now: t });
        if (r?.ok && !r.duplicate) state.counters.memoryRecorded += 1;
      }
    } catch {}
    if (policyOn && chatPolicyRuntime) {
      // @/引用/称呼/暗号立即醒；called 普通消息只入历史/短时记忆不叫醒；online 普通消息累计，窗口/条数到点由 tick 一次批量叫醒。
      let decided = null;
      // 同类保护打开时，先记下本群策略状态：若这次 online 批次被保护接住，回滚状态 → 不扣每日额度、pending 保留。
      let prevPolicyGroup = null;
      if (guardActive) {
        try {
          const prev = chatPolicyRuntime.getState?.(binding.characterDir, 'wechat')?.data?.groups?.[chat.key];
          if (prev) prevPolicyGroup = JSON.parse(JSON.stringify(prev));
        } catch {}
      }
      try {
        decided = chatPolicyRuntime.processInbound({
          platform: 'wechat', charDir: binding.characterDir, key: chat.key,
          text: String(record.text ?? ''), atMe: message.mentionedMe === true,
          quotedMe: message.quotedMe === true || (message.quote && message.quote.quotedMe === true),
          at: t, sleeping: sleepingForChar(binding.characterDir), busy: Boolean(chat.wake || chat.turn),
          timeZone: resolveTimezone(cfgNow || {}),
        });
      } catch (error) { log(`[wechat] 群策略判定异常：${clean(error?.message ?? error, 100)}`); }
      if (decided && decided.wake === true) {
        const reason = decided.reason || 'called';
        // 自动参与类：online 批次 / 主动话题 / 旧自由插话 / requireAt=false 的群全开；@/引用/称呼/暗号即时醒一律透传。
        const auto = reason === 'online_batch' || reason === 'proactive' || reason === 'free_chat' || reason === 'group_open';
        let gate = null;
        if (guardActive && auto && !senderIsAdmin) {
          try { gate = sameProtectionGate(chat, wcfg, t, null); } catch (error) { log(`[wechat] 同类保护判定异常：${clean(error?.message ?? error, 100)}`); gate = null; }
          if (gate?.triggered) persist();
        }
        if (gate?.blocked) {
          state.counters.notAddressed += 1;
          if (prevPolicyGroup && typeof chatPolicyRuntime.setState === 'function') {
            try { chatPolicyRuntime.setState(binding.characterDir, 'wechat', { groups: { [chat.key]: prevPolicyGroup } }, t); } catch {}
          }
          audit({ action: 'same-protection-wake-blocked', sessionKey: chat.key, ok: true, reason: gate.reason || 'same-kind', until: gate.until || 0 });
        } else {
          scheduleWake(chat, reason, t);
        }
      } else state.counters.notAddressed += 1;
    } else if (trigger.wake === true) {
      const reason = trigger.reason || 'called';
      const auto = reason === 'free_chat' || reason === 'group_open';
      let gate = null;
      if (guardActive && auto && !senderIsAdmin) {
        // 此时 record 已入 chat.history（真实上下文照常保留），闸只看当前历史，避免把本条重复计两次。
        try { gate = sameProtectionGate(chat, wcfg, t, null); } catch (error) { log(`[wechat] 同类保护判定异常：${clean(error?.message ?? error, 100)}`); gate = null; }
        if (gate?.triggered) persist();
      }
      if (gate?.blocked) {
        state.counters.notAddressed += 1;
        audit({ action: 'same-protection-wake-blocked', sessionKey: chat.key, ok: true, reason: gate.reason || 'same-kind', until: gate.until || 0 });
        // 丢弃 freeChat 副本：不写 lastFreeChatAt/freeChatTimes。
      } else {
        // 没被保护接住：把副本里的 freeChat 结果（可能刚掷中）提交回会话状态。
        if (scratchFree) {
          chat.freeChat.lastFreeChatAt = scratchFree.lastFreeChatAt;
          chat.freeChat.freeChatTimes = Array.isArray(scratchFree.freeChatTimes) ? scratchFree.freeChatTimes : [];
        }
        scheduleWake(chat, reason, t);
      }
    } else {
      state.counters.notAddressed += 1;
    }
  }

  async function pollOnce(t, wcfg, binding, cfgNow) {
    let listed;
    try { listed = await helperClient.listChats(); } catch (error) { listed = { ok: false, code: 'WECHAT_HELPER_ERROR', error: clean(error?.message ?? error, 120) }; }
    if (!listed?.ok) {
      state.lastError = sanitizeInboundError(listed).error; state.lastErrorCode = sanitizeInboundError(listed).code;
      return { ok: false, code: state.lastErrorCode, error: state.lastError };
    }
    state.counters.polls += 1;
    let pulled = 0;
    for (const item of listed.chats || []) {
      if (stopped) break;
      const key = makeSessionKey(binding.account, item.chatType, item.chatId);
      if (!key) { state.counters.skippedChats += 1; continue; }
      // 准入（群级/私聊级）：不允许的会话整段不拉、不入历史（会话对象/黑名单与逐条消息的 evaluateWechatAccess 同源）。
      // 注意：不拉非白名单会话 = 最保守，连原文都不碰；逐条消息的 senderId 黑名单在 ingestMessage 里判。
      const chatAllowed = item.chatType === 'group'
        ? wcfg.allow.groups.includes(item.chatId) && !wcfg.deny.users.includes(item.chatId)
        : (wcfg.admin.includes(item.chatId) || wcfg.allow.private.includes(item.chatId)) && !wcfg.deny.users.includes(item.chatId);
      if (!chatAllowed) { state.counters.skippedChats += 1; continue; }
      const chat = requireChat(key);
      if (item.name && item.name !== chat.name) chat.name = clean(item.name, 80);
      const r = await pullChat(chat, wcfg, binding, cfgNow, t);
      if (r.ok) pulled += 1;
    }
    state.lastPollAt = t;
    state.lastError = ''; state.lastErrorCode = '';
    return { ok: true, pulled };
  }

  async function probeHelper(wcfg) {
    if (!helperClient?.health) return { ok: false, code: 'WECHAT_HELPER_NOT_RUNNING', error: '小助手客户端不可用' };
    let res;
    try { res = await helperClient.health(); } catch (error) { res = { ok: false, code: 'WECHAT_HELPER_ERROR', error: clean(error?.message ?? error, 120) }; }
    return res;
  }

  async function tick() {
    if (started === false && stopped === false) { /* 也允许测试直接 tick（未 start） */ }
    if (ticking) return { ok: true, skipped: 'busy' };
    ticking = true;
    try {
      loadState(); loadSessions();
      // P74-S5：每拍推进统一聊天引擎（静默到期静默结束、补发提醒到点、睡眠时只挂起；不调模型）。
      try { chatRuntime?.tick?.(); } catch {}
      const t = now();
      const cfgNow = (() => { try { return getConfig() || {}; } catch { return {}; } })();
      const wcfg = normalizeWechatConfig(cfgNow.wechat || {});
      const enabled = cfgNow?.subsystems?.wechat?.enabled === true;
      if (supervisor) { try { await supervisor.tick(); } catch {} }

      if (!enabled) {
        if (stateEnabled) {
          stateEnabled = false;
          // 关子系统：停唤醒/停轮询/吊销会话令牌；会话与历史保留（重开恢复）。
          try { svc.revokeWechatSessionToken?.({ account: state.account?.id || lastAccountId || '' }); } catch {}
          for (const chat of Object.values(state.chats)) { chat.wake = null; }
          if (state.lastOutbox) state.lastOutbox = { ...state.lastOutbox };
          persist();
        }
        return { ok: true, enabled: false, skipped: 'disabled' };
      }
      stateEnabled = true;

      const result = { ok: true, enabled: true, polled: 0, woke: [], outbox: null, action: '' };
      // S8 阶段2B：首次 tick 核对持久化的 DSH 会话是否还在当前 DSH 的会话清单里（DSH 重启后旧 id 可能失效），
      // 并对仍在清单里的/清单不可得的会话补 follow（桥接重启后新 DSH 客户端的 _desiredFollows 为空）。
      if (!dshSessionReconciled) {
        dshSessionReconciled = true;
        try { await reconcileSessionsWithDsh('runtime-first-tick'); } catch (error) { log(`[wechat] 会话存活核对异常（继续）：${clean(error?.message ?? error, 100)}`); }
      }
      refollowPersistedSessions();
      // 1) outbox 重试（S4 串行锁内；helper 不在线时按退避）
      const lifeSleep = lifeSleepingNow();
      if (!lifeSleep) try {
        const ob = await svc.processWechatOutbox();
        result.outbox = ob && typeof ob === 'object' ? { ok: ob.ok !== false, processed: num(ob.processed), sent: num(ob.sent), failed: num(ob.failed), unknown: num(ob.unknown), pending: num(ob.pending), retryScheduled: num(ob.retryScheduled), nextWakeupAt: num(ob.nextWakeupAt) } : null;
        state.lastOutbox = { ...(result.outbox || {}), at: t };
      } catch (error) {
        state.lastOutbox = { ok: false, error: clean(error?.message ?? error, 120), at: t };
      } else {
        result.outbox = { skipped: 'life-sleeping', processed: 0, sent: 0, failed: 0, unknown: 0 };
      }
      // 2) 看门狗（P74 R30 修复后语义）：只兜底「真正孤立、无引擎租约/等待/补发、且长期无任何真实活动」的异常回合。
      //    - S5 统一聊天引擎处于 waiting / followup_due / active lease / 已排补发 → 合法长回合，跳过（受保护的时间不计入空闲）；
      //    - 真实活动时钟 lastActivityAt 由：turn 开始、任意会话事件（assistant/tool…）、新入站、受保护窗口刷新；
      //    - 兜底动作只清理/恢复 turn（不 retire 健康会话映射、不归档）：批次未回过则退回未读并排续接（同一会话）。
      for (const [key, chat] of Object.entries(state.chats)) {
        if (!chat.turn) continue;
        const startedAt = num(chat.turn.startedAt) || t;
        const legacyDeadline = num(chat.turn.timeoutAt) || (startedAt + Math.max(5000, Number(turnTimeoutMs) || WECHAT_TURN_TIMEOUT_MS));
        if (!(t > legacyDeadline)) continue;
        const protection = engineTurnProtection(key, t);
        if (protection) {
          // 合法长回合：把受保护期间视为有活动（不累计空闲；取消/结束时若失败仍有完整空闲兜底窗口）。
          if (num(chat.turn.lastActivityAt) < t) chat.turn.lastActivityAt = t;
          continue;
        }
        const idleMs = Math.max(0, Number(turnTimeoutMs) || WECHAT_TURN_TIMEOUT_MS);
        const lastActivity = Math.max(num(chat.turn.lastActivityAt), startedAt, num(chat.lastInboundAt));
        if (t - lastActivity < idleMs) continue; // 仍有真实进展/未到空闲阈值
        const idleTurnSession = chat.turn.sessionId;
        state.counters.turnsTimeout += 1;
        chat.lastError = '回合空闲超时（看门狗：无引擎保护且长期无真实活动）'; chat.lastErrorCode = 'WECHAT_TURN_IDLE_TIMEOUT';
        const batch = chat.turn.batch || [];
        // S8 阶段2B：本回合里已经成功发出过回复（outbox sent 且 completedAt >= 回合开始）时，
        // 不再把已回过的批次退回未读重投（避免模型对同一条消息重复回复/重复气泡）；只保留期间新到的未读。
        const repliedInTurn = turnAlreadyReplied(key, chat.turn.startedAt);
        if (!repliedInTurn) {
          const ids = new Set(chat.unread.map((m) => m.msgId));
          for (const m of batch) if (m?.msgId && !ids.has(m.msgId)) chat.unread.push(m);
          chat.unread = chat.unread.slice(-maxUnreadPerChat).map((m) => ({ ...m }));
        }
        chat.turn = null;
        // R30：普通超时不再退休/归档健康会话映射（保留 sessionId，不新建 DSH 会话）；真正 session missing/preset/角色切换仍走各自 retire 路径。
        if (chat.unread.length > 0) scheduleWake(chat, 'continue', t);
        audit({ action: 'turn-idle-timeout', sessionKey: key, ok: false, code: 'WECHAT_TURN_IDLE_TIMEOUT', repliedInTurn, requeued: !repliedInTurn, idleMs, idleForMs: t - lastActivity, sessionRetired: false, sessionIdKept: Boolean(idleTurnSession) });
      }
      // 3) helper 健康 + 账号绑定
      const health = await probeHelper(wcfg);
      if (!health?.ok) {
        state.lastError = sanitizeInboundError(health).error; state.lastErrorCode = sanitizeInboundError(health).code;
        persist();
        result.action = 'helper-unavailable';
        return result;
      }
      const accountId = String(health.health?.account?.id || '').trim();
      if (!accountId) {
        state.lastError = '小助手没有报告登录账号'; state.lastErrorCode = 'WECHAT_NOT_LOGGED_IN';
        persist(); result.action = 'no-account'; return result;
      }
      if (accountId !== lastAccountId) {
        lastAccountId = accountId;
        state.account = { id: accountId, name: clean(health.health?.account?.name || '', 80) };
      } else if (health.health?.account?.name) {
        state.account.name = clean(health.health.account.name, 80);
      }
      const binding = resolveBinding(accountId);
      state.binding = { bound: binding.bound === true, characterId: binding.characterId || '', reason: binding.reason || '' };
      if (!binding.bound) {
        state.lastError = binding.reason === 'account_conflict' ? '多个角色绑定了同一个小号'
          : (binding.reason === 'account_mismatch' ? '当前登录的小号不是任何角色绑定的小号' : '没有角色绑定微信小号（profile.wechat.account）');
        state.lastErrorCode = 'WECHAT_NO_BINDING';
        persist(); result.action = 'no-binding'; return result;
      }
      // 3.5) P73-S6 自动朋友圈（默认三项全关 → 服务层直接返回，不调 helper/决策器；开启后受每日上限/去重/审计约束）
      try {
        if (svc && typeof svc.processWechatMomentsAuto === 'function') {
          const ma = await svc.processWechatMomentsAuto({ now: t, accountId });
          const acted = Array.isArray(ma?.actions) ? ma.actions.filter((a) => a && (a.act === true || (Number(a.acted) || 0) > 0)).length : 0;
          lastMomentsAuto = { ok: ma?.ok !== false, at: t, evaluated: num(ma?.evaluated), acted, skipped: typeof ma?.skipped === 'string' ? ma.skipped : '', code: typeof ma?.code === 'string' ? ma.code : '' };
          result.momentsAuto = lastMomentsAuto;
        }
      } catch {
        lastMomentsAuto = { ok: false, at: t, evaluated: 0, acted: 0, skipped: 'error', code: 'WECHAT_MOMENTS_AUTO_ERROR' };
      }
      if (cfgNow?.characterHome?.enabled === false || cfgNow?.characterHome?.memoryEnabled === false) { /* 记忆写开关在 ingest 里读 */ }
      // 4) 拉入站
      const poll = await pollOnce(t, wcfg, binding, cfgNow);
      result.polled = poll.ok ? 1 : 0;
      if (!poll.ok) { state.lastError = poll.error || '轮询失败'; state.lastErrorCode = poll.code || 'WECHAT_POLL_FAILED'; persist(); result.action = 'poll-failed'; return result; }
      // P74-R9：醒后主动恢复——睡眠期间 ingest/scheduleWake 写入的 chat.wake（含已过去 dueAt 的）保留在持久 state 里；
      // 醒来后的第一拍由下方原有到点唤醒循环（防抖/限频/无在途 turn 才投）直接恢复，无需新消息、不额外重排、不破坏群策略。
      // 4.5) P74-S6 R18：群聊策略调度拍——online 批次窗口/条数到点一次批量唤醒；主动开话题在主人时段/额度/冷却内产生候选事件。
      //      睡眠/总闸冻结/安静/忙/已有 wake|turn 时一律不叫醒（pending 持久保留，醒后/空闲后按策略补一次）。
      const policySleeping = sleepingForChar(binding.characterDir);
      if (!lifeSleep && !policySleeping && chatPolicyRuntime && binding.characterDir) {
        try {
          const tzNow = resolveTimezone(cfgNow || {});
          // 安静时段（主循环 rhythm.quietHours 优先，空则 quietStart/quietEnd）：不产生在线批次/主动唤醒，pending 保留。
          let quietNow = false;
          try {
            const mainCfg = cfgNow?.subsystems?.main;
            if (mainCfg) quietNow = isQuietMinute(localMinuteOfDay(t, tzNow), resolveQuietWindows(mainCfg));
          } catch { quietNow = false; }
          const policyKeys = Object.keys(state.chats).filter((k) => {
            const c = state.chats[k];
            return c && c.chatType === 'group' && c.account === binding.account;
          });
          const pt = await chatPolicyRuntime.tick({
            platform: 'wechat', charDir: binding.characterDir, keys: policyKeys, at: t, sleeping: false, quiet: quietNow,
            timeZone: tzNow,
            busyOf: (k) => { const c = state.chats[k]; return Boolean(c && (c.wake || c.turn)); },
            onWake: ({ key: wk, reason: wr }) => {
              const c = state.chats[wk];
              if (!c) return false;
              if (c.wake || c.turn) return false;
              // P77-S5：tick 自己产生的 online 批次/主动开话题也要过同类保护闸（防 processInbound→tick 之间状态变化）；
              // 返回 false → tickOnce 不确认批次/主动候选（pending/eventId 保留，冷却结束后再补）。
              const gateReason = String(wr || 'online_batch');
              if (c.chatType === 'group' && wcfg.fishGuard?.enabled === true
                && (gateReason === 'online_batch' || gateReason === 'proactive' || gateReason === 'free_chat' || gateReason === 'group_open')) {
                let gate = null;
                try { gate = sameProtectionGate(c, wcfg, t, null); } catch (error) { log(`[wechat] 同类保护判定异常：${clean(error?.message ?? error, 100)}`); gate = null; }
                if (gate?.triggered) persist();
                if (gate?.blocked) {
                  audit({ action: 'same-protection-wake-blocked', sessionKey: wk, ok: true, reason: gate.reason || 'same-kind', until: gate.until || 0, via: 'policy-tick' });
                  return false;
                }
              }
              scheduleWake(c, wr, t);
              return true;
            },
          });
          if (pt && Array.isArray(pt.woke) && pt.woke.length) result.policyWakes = pt.woke.map((w) => ({ key: w.key, reason: w.reason }));
        } catch (error) { log(`[wechat] 群策略调度异常：${clean(error?.message ?? error, 100)}`); }
      }
      // 5) 到点的唤醒（去抖窗口已过 + 同会话无在途回合）
      if (lifeSleep) {
        result.lifeDeferred = true;
      } else for (const [key, chat] of Object.entries(state.chats)) {
        if (stopped) break;
        if (!chat.wake) continue;
        if (chat.turn) continue;
        if (t < num(chat.wake.dueAt)) continue;
        if (chat.account !== binding.account) continue;
        // 策略闸再确认一次（防止账号换绑/名单在窗口内变化）：会话级必须仍允许
        const stillAllowed = chat.chatType === 'group'
          ? wcfg.allow.groups.includes(chat.chatId) && !wcfg.deny.users.includes(chat.chatId)
          : (wcfg.admin.includes(chat.chatId) || wcfg.allow.private.includes(chat.chatId)) && !wcfg.deny.users.includes(chat.chatId);
        if (!stillAllowed) { chat.wake = null; continue; }
        if (chat.wake.reason === 'command' && chat.wake.commandId) {
          // 派单唤醒前确认命令仍是 running（或 planned 由 dispatch 推进）；状态不对就丢弃
          // （命令表由派单入口校验，这里只防重复/已取消的命令再唤醒。）
        }
        const delivered = await deliverWake(chat, key, binding, cfgNow, wcfg);
        if (delivered.ok) result.woke.push({ key, sessionId: delivered.sessionId, scene: delivered.scene, continuing: delivered.continuing, wakeId: delivered.wakeId });
        result.action = delivered.ok ? 'woke' : 'wake-failed';
      }
      state.lastError = '';
      state.lastErrorCode = '';
      persist();
      return result;
    } catch (error) {
      try {
        loadState();
        state.lastError = `运行时异常：${clean(error?.message ?? error, 140)}`;
        state.lastErrorCode = 'WECHAT_RUNTIME_ERROR';
        persist();
      } catch {}
      log(`[wechat] runtime tick 异常：${clean(error?.message ?? error, 140)}`);
      return { ok: false, code: 'WECHAT_RUNTIME_ERROR', error: clean(error?.message ?? error, 140) };
    } finally {
      ticking = false;
    }
  }
  let stateEnabled = false;

  // ── 主循环派单（target=wechat）────────────────────────────────────────────
  /**
   * 派单：校验 wechat 会话 key 与白名单，排一个 command 唤醒（去抖后由 tick 投递）。
   * 命令状态推进（running）由调用方（/api/subsystems/dispatch）负责，与 QQ 一致。
   */
  async function dispatchCommand(command, characterDir = '') {
    loadState();
    const payload = command?.payload && typeof command.payload === 'object' ? command.payload : {};
    const rawKey = String(payload.key ?? payload.chatKey ?? payload.conversation ?? '').trim();
    const parsed = parseSessionKey(rawKey);
    if (!parsed) return { ok: false, code: 'WECHAT_COMMAND_KEY', error: '微信命令缺少合法 payload.key（wechat:<账号>:<private|group>:<对象>）' };
    const wcfg = currentWechatConfig();
    const allowed = parsed.kind === 'group'
      ? wcfg.allow.groups.includes(parsed.id) && !wcfg.deny.users.includes(parsed.id)
      : (wcfg.admin.includes(parsed.id) || wcfg.allow.private.includes(parsed.id)) && !wcfg.deny.users.includes(parsed.id);
    if (!allowed) return { ok: false, code: 'WECHAT_COMMAND_TARGET', error: '派单目标不在白名单或已在黑名单，拒绝唤醒' };
    if (state.account?.id && parsed.account !== state.account.id) {
      return { ok: false, code: 'WECHAT_COMMAND_ACCOUNT', error: '派单目标账号与当前登录的小号不一致' };
    }
    const binding = resolveBinding(parsed.account);
    if (!binding.bound) return { ok: false, code: 'WECHAT_NO_BINDING', error: '没有角色绑定这个小号（profile.wechat.account）' };
    if (characterDir && path.resolve(String(characterDir)) !== path.resolve(binding.characterDir)) {
      return { ok: false, code: 'WECHAT_COMMAND_CHARACTER', error: '派单角色与微信小号绑定角色不一致' };
    }
    const chat = requireChat(rawKey);
    chat.account = parsed.account; chat.chatId = parsed.id; chat.chatType = parsed.kind;
    if (!chat.name) chat.name = parsed.id;
    chat.wake = {
      reason: 'command', firstAt: now(), lastAt: now(), dueAt: now() + Math.max(0, Number(debounceMs) || 0),
      commandId: String(command?.id ?? ''),
    };
    state.counters.wakeScheduled += 1;
    persist();
    return { ok: true, key: rawKey, queued: true, commandId: String(command?.id ?? '') };
  }

  // ── 概览（脱敏）───────────────────────────────────────────────────────────
  function lastAuditSend() {
    try {
      const file = svc?.paths?.audit || svc?.audit?.file;
      if (!file) return null;
      let stat;
      try { stat = fs.statSync(file); } catch { return null; }
      const size = Math.min(stat.size, 256 * 1024);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(size);
      try { fs.readSync(fd, buf, 0, size, Math.max(0, stat.size - size)); } finally { fs.closeSync(fd); }
      const lines = buf.toString('utf8').split('\n').filter(Boolean).slice(-400);
      let last = null;
      let foregroundTouched = 0;
      let sends = 0;
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          if (!row || !row.channel) continue;
          sends += 1;
          if (row.foregroundTouched === true) foregroundTouched += 1;
          last = { at: row.at, ts: row.ts, action: row.action, ok: row.ok === true, code: row.code || '', channel: row.channel, foregroundTouched: row.foregroundTouched === true, sent: row.sent || 0, failed: row.failed || 0 };
        } catch {}
      }
      return { last, sends, foregroundTouched };
    } catch { return null; }
  }

  /** 托管小助手的脱敏视图（overview 与控制台控制响应共用；无 token）。 */
  function helperView(sup) {
    if (!sup) return { running: false, lastError: '', loggedIn: false, manualStopped: false };
    return {
      running: sup.running === true || (sup.health && sup.health.loggedIn === true),
      childAlive: sup.childAlive === true, restarts: sup.restarts || 0,
      lastError: clean(sup.lastError || '', 160), lastErrorCode: sup.lastErrorCode || '',
      loggedIn: sup.health?.loggedIn === true, windowFound: sup.health?.windowFound === true,
      wechatVersion: sup.health?.wechatVersion || '', supportedVersion: sup.health?.supportedVersion || '',
      adapter: sup.meta?.adapter || '', simulated: sup.meta?.simulated === true,
      lastProbeAt: sup.lastProbeAt || 0, expectedAccountMasked: sup.expectedAccountMasked || '',
      manualStopped: sup.manualStopped === true, lastAction: sup.lastAction || '',
    };
  }

  /**
   * P73-S7：控制台「启动 / 停止 / 重启」小助手（真控制 supervisor，经桥接控制台令牌路由调用；不是假按钮）。
   * 返回 { ok, action, helper: 脱敏视图, code?, error?, hint?, started? }；永不 throw。
   */
  async function controlHelper(action) {
    const act = String(action ?? '').trim().toLowerCase();
    if (!['start', 'stop', 'restart'].includes(act)) {
      return { ok: false, action: act, code: 'WECHAT_HELPER_ACTION', error: '不支持的小助手动作', hint: 'action 只支持 start / stop / restart' };
    }
    if (!supervisor || typeof supervisor.control !== 'function') {
      return { ok: false, action: act, code: 'WECHAT_HELPER_CONTROL_UNAVAILABLE', error: '小助手托管没有接好', hint: '重启桥接后再试；真实 spawn 以 S8 真机为准' };
    }
    let res;
    try { res = await supervisor.control(act); } catch { res = { ok: false, code: 'WECHAT_HELPER_ERROR', error: '小助手控制异常', hint: '查看桥接日志后重试' }; }
    const helper = helperView((() => { try { return supervisor.status(); } catch { return null; } })());
    if (res && res.ok === true) {
      return {
        ok: true, action: act, started: res.started === true, helper,
        ...(res.note ? { note: String(res.note) } : {}),
      };
    }
    return {
      ok: false, action: act,
      code: String(res?.code || 'WECHAT_HELPER_ERROR'),
      error: clean(res?.error || '小助手操作没成功', 180),
      hint: clean(res?.hint || '查看小助手日志（wechat/logs/helper.log）', 180),
      helper,
    };
  }

  function overview() {
    loadState(); loadSessions();
    const cfgNow = (() => { try { return getConfig() || {}; } catch { return {}; } })();
    const wsys = normalizeSubsystemsConfig(cfgNow.subsystems).wechat;
    const wcfg = normalizeWechatConfig(cfgNow.wechat || {});
    const binding = currentBinding();
    const chats = Object.values(state.chats);
    const unread = chats.reduce((sum, c) => sum + (c.unread?.length || 0), 0);
    const activeTurns = chats.filter((c) => c.turn).length;
    const pendingWakes = chats.filter((c) => c.wake).length;
    const sup = supervisor?.status?.() || null;
    const auditSend = lastAuditSend();
    const accountId = state.account?.id || lastAccountId || '';
    return {
      ok: true,
      enabled: wsys.enabled === true,
      mode: wsys.mode || (wsys.enabled ? 'ondemand' : 'off'),
      model: { configured: subsystemModel(cfgNow, 'wechat').configured, effort: subsystemModel(cfgNow, 'wechat').effort, spec: wsys.model ? String(wsys.model) : '' },
      account: { masked: maskAccount(accountId), name: clean(state.account?.name || '', 40), bound: binding.bound === true },
      binding: binding.bound
        ? { bound: true, characterId: binding.characterId, characterName: clean(binding.characterName || '', 40), accountMasked: maskAccount(binding.account) }
        : { bound: false, reason: binding.reason || 'no_binding' },
      helper: helperView(sup),
      runtime: {
        lastPollAt: state.lastPollAt || 0, lastError: clean(state.lastError || '', 160), lastErrorCode: state.lastErrorCode || '',
        sessions: Object.keys(sessions.sessions || {}).length, chats: chats.length, unread, pendingWakes, activeTurns,
        counters: { ...state.counters },
        outbox: state.lastOutbox ? { ...state.lastOutbox } : null,
      },
      lastChannel: auditSend?.last || null,
      foregroundTouched: { count: auditSend?.foregroundTouched || 0, sends: auditSend?.sends || 0, last: auditSend?.last?.foregroundTouched === true },
      config: {
        freeChatEnabled: wcfg.group.freeChat.enabled === true,
        requireAt: wcfg.group.requireAt !== false,
        autoStartHelper: wcfg.helper.autoStart === true,
        handoffEnabled: wsys.handoffEnabled !== false,
        contextBudgetTokens: wsys.contextBudgetTokens, forceAtTokens: wsys.forceAtTokens,
      },
      // P73-S6：脱敏的富媒体/语音/朋友圈状态（无正文、无 momentId、无密钥、无完整 wxid）
      moments: (() => { try { return svc.moments && typeof svc.moments.status === 'function' ? svc.moments.status() : null; } catch { return null; } })(),
      momentsAuto: lastMomentsAuto ? { ...lastMomentsAuto } : null,
      voice: {
        asr: { enabled: wcfg.voice.asr.enabled === true, provider: wcfg.voice.asr.provider, model: wcfg.voice.asr.model, configured: Boolean(wcfg.voice.asr.provider && (wcfg.voice.asr.keyRef || wcfg.voice.asr.provider === 'voxd')) },
        tts: { enabled: wcfg.voice.tts.enabled === true, provider: wcfg.voice.tts.provider || 'voxd', model: wcfg.voice.tts.model, voice: wcfg.voice.tts.voice, configured: !wcfg.voice.tts.provider || ['voxd', 'local'].includes(wcfg.voice.tts.provider) || Boolean(wcfg.voice.tts.keyRef) },
      },
      stickers: { semantic: wcfg.stickers.semantic === true, autoCollect: wcfg.stickers.autoCollect === true },
      // P77-S5：只读同类保护状态（冷却/今日计数/最近脱敏触发记录/配置摘要；无正文、无完整 wxid/群 id）。
      sameProtection: viewWechatSameProtection(state.sameProtection, {
        cfg: wcfg.fishGuard, now: now(), timeZone: resolveTimezone(cfgNow || {}),
      }),
      updatedAt: state.updatedAt || '',
    };
  }

  function maskAccount(id) {
    const text = String(id ?? '').trim();
    if (!text) return '';
    if (text.length <= 6) return `${text.slice(0, 1)}***${text.slice(-1)}`;
    return `${text.slice(0, 4)}***${text.slice(-2)}`;
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────────
  function start() {
    if (started && timer) return { ok: true, already: true };
    stopped = false;
    started = true;
    try { supervisor?.resetStopped?.(); } catch {}
    if (!timer) {
      timer = setInterval(() => { void tick(); }, Math.max(500, Number(pollIntervalMs) || WECHAT_POLL_INTERVAL_MS));
      try { timer.unref?.(); } catch {}
    }
    // 桥接重启后先用持久化的会话映射补 follow（新 DSH 客户端的 _desiredFollows 是空的）；新会话在 ensureSession 里 follow。
    try { if (getConfig()?.subsystems?.wechat?.enabled === true) refollowPersistedSessions(); } catch {}
    if (!pumpPromise && api?.events?.mux) {
      pumpAbort = new AbortController();
      pumpPromise = pumpEvents(pumpAbort.signal).catch(() => {}).finally(() => { pumpPromise = null; });
    }
    return { ok: true };
  }

  function stop() {
    stopped = true;
    started = false;
    if (timer) { clearInterval(timer); timer = null; }
    try { pumpAbort?.abort(); } catch {}
    pumpAbort = null;
    try { supervisor?.stop?.(); } catch {}
    try { if (state) { state.updatedAt = new Date(now()).toISOString(); state.updatedAtMs = now(); const p = persist(true); void p; } } catch {}
    return { ok: true };
  }

  return {
    dataRoot: dataRootAbs, stateDir: stateDirAbs, runtimeFile, sessionsFile, workspaceDir,
    supervisor,
    tick, start, stop, controlHelper,
    dispatchCommand, overview,
    handleSessionEvent, handleSessionSnapshot,
    // P74-S5 R14：统一聊天等待工具/引擎用的钩子（只读未读 + 交付确认 + 定向唤回）。
    peekUnread, ackWaitDelivered, notifyDirected, cancelChatTurn,
    /** 诊断/测试：只读快照（含内部状态引用；不要拿去写页面）。 */
    _debug: () => ({ state: loadState(), sessions: loadSessions() }),
    /** 测试辅助：让下一次 tick 重新读盘（模拟重启）。 */
    _reload: () => {
      state = null; sessions = null; modelApplied.clear(); lastAccountId = ''; lastOutboxRunAt = 0;
      followedSessions.clear(); dshSessionReconciled = false;
    },
    getConfig: () => getConfig(),
  };
}
