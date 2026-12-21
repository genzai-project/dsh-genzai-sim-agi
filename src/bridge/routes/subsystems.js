/**
 * @file src/bridge/routes/subsystems.js
 * @role 子系统工具后端：home_subsystem / home_command 的 HTTP 入口
 * @exports createSubsystemRoutes
 * @depends ./social-v2-home-tools.js（同级的鉴权思路：key + token → principal）
 * @note 权限在路由层检查；命令表/请求队列由共享模块加锁读写。
 *       这里不启动任何进程、不发 QQ；启停请求只写 desired.json，由宿主 supervisor 执行。
 * @ai 改这个文件前：① 每个 action 必须先 requireCapability；② start/stop 必须检查总开关；
 *     ③ 不要把验证码/密钥写进响应；④ 命令状态流转交给 commands.js，不要在这里硬改。
 */
import { capabilitiesFor, requireCapability } from '../../subsystems/capabilities.js';
import { parseSessionKey } from '../../qq-key.js';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeInnerState, innerFreshness } from '../../inner-state.js';
import { listCommands, commandSummary, createCommand, updateCommand, cancelCommand, approveCommand, dispatchCommand, reviewCommand, approveDanger, requestGate, approveGate, answerCommand, isEmptyResult, reclaimStaleRunning, reclaimDecision } from '../../subsystems/commands.js';
import { readInnerRequests, addInnerRequest, resolveInnerRequest } from '../../subsystems/requests.js';
import { readSubsystemState, patchSubsystemState, readDesired, patchDesired, patchDesiredHandoff, readDesiredHandoff, appendSubsystemAudit } from '../../subsystems/state.js';
import { readConsoleInbox } from '../../subsystems/console-inbox.js';
import { listMailbox, mailboxUnreadCount, sendMailbox } from '../../subsystems/mailbox.js';
import { readMemoryRevision } from '../../memory-write-service.js';
import { renderRecentMemorySections } from '../../memory-digest.js';
// P74-S7 R23：轻量工作台账（checkpoint）。
import { mutateWorkLedger } from '../../work-ledger.js';
import { listForgetRequests } from '../../subsystems/memory-forget.js';
import { errorText } from '../../error-text.js';
import { normalizeHeartbeatMs } from '../../subsystems/memory-gate.js';
import { normalizeLife } from '../../role-runtime/life.js';
import { RHYTHM_NOTICE } from '../../role-runtime/rhythm.js';
import {
  MAIN_WAIT_POLL_MS, clampMainWaitTimeoutMs, normalizeMainWaitMode, resolveMainWaitMode,
  selectWakeMailbox, mainWakePokeEvent,
} from '../../subsystems/main-wait.js';
import { peekOwnerCode, listOwnerCodes, consumeOwnerCode } from '../../subsystems/owner-codes.js';
// P73-S5：微信交接 key 校验（wechat:<账号>:<private|group>:<对象>）
import { parseSessionKey as parseWechatKey } from '../../wechat/key.js';
import { takeConsoleMessages } from '../../subsystems/console-inbox.js';
// P76-S2 G2：wait 返回事件会进入同一个主循环回合——按事件可信来源降级「当前回合来源」标记（只降不升）。
import { noteMainTurnInjected, originForWaitEvent } from '../../subsystems/main-turn-origin.js';
import { subsystemsConfig, subsystemStartDecision, SUBSYSTEM_IDS, normalizeKernelConfig } from '../../subsystems/config.js';
// P62-R12：自选任务（默认关）——排期校验/收尾是纯逻辑，存储走子系统目录（与宿主共用锁）。
import { normalizeSelfWorkTask, parseSelfWorkCompletion, settleSelfWorkTask, releaseSelfWorkTask, pruneSelfWorkDoc, SELF_WORK_LIMITS } from '../../subsystems/self-work.js';
import { readSelfWork, patchSelfWork, appendSelfWorkLog } from '../../subsystems/self-work-store.js';
import { clearSelfWorkActive, readSelfWorkActive } from '../../subsystems/self-work-active.js';
// P63-R5：自主意图（每天最多 1 件想做的小事；默认关）——状态迁移/提示词/摘要是纯逻辑，
// 文档走 intent-store（与宿主共用锁）；工具名仍是 home_subsystem(action="intent")。
import { normalizeIntentConfig, proposeIntent, acceptIntent, declineIntent, doneIntent, intentStatusSummary } from '../../subsystems/intent.js';
import { readIntent, patchIntent } from '../../subsystems/intent-store.js';
import { clearIntentActive, readIntentActive } from '../../subsystems/intent-active.js';
import { normalizeKernelState } from '../../subsystems/kernel.js';
import { applyWaitStat } from '../../subsystems/wait-stats.js';
import { decideTurnStuck, planTurnRecovery, turnRecoverRequestValid, WAIT_TIMEOUT_FALLBACK_MS } from '../../subsystems/turn-watchdog.js';
import { formatLocal, localTimeBlock, resolveTimezone } from '../../local-time.js';
import { setRelayTakeover } from '../../relay-takeover.js';
import { isRelayAskCommand, relayAskDeadline, relayRemainingMs, RELAY_UNREACHABLE_TEXT } from '../../relay-policy.js';

/**
 * request-change 的等待上限：5 秒。没传 waitMs 时保持 0（立即返回 pending），
 * 兼容直接调用 handler 的测试/旧客户端。
 */
export function clampRequestWaitMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(5000, Math.max(0, Math.round(n)));
}

export function createSubsystemRoutes(deps) {
  const {
    readBody, readCurrentCharacter, currentCharacterDir, principalFor,
    getCfg, deliverPrompt = null, notifyOwner = null, log = () => {}, stateDir = '',
    // P73-S5：target=wechat 派单交给桥接微信运行时（排 command 唤醒；状态推进仍在下面 dispatch 里）。
    dispatchWechat = null,
    // P58-R11：按请求令牌反解角色（桥接注入）；不给 = 回落当前角色（单角色行为不变）。
    resolveRequestCharacter = null,
    // P58-R13：前台锁（QQ/B站 只归前台角色）。不给时读 stateDir/fleet.json；
    // characterNameOf 用于人话提示（拿不到就用 id，不编名字）。
    readFleet = null,
    characterNameOf = null,
    // P59-R13：B站 面归「账号主人」而不是 QQ 前台。不给 = 回退当前角色（P58 行为）。
    resolveBiliOwner = null,
    // P74-R6：可注入时钟/睡眠/轮询间隔/wait 模式，供单测用假时钟验证“15 分钟无事件零返回”。
    now: nowFn = () => Date.now(),
    sleep: sleepFn = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); try { timer.unref?.(); } catch {} }),
    waitPollMs: waitPollMsOverride = null,
    waitMode: waitModeOverride = null,
  } = deps;
  for (const [name, value] of Object.entries({ readBody, readCurrentCharacter, currentCharacterDir, principalFor, getCfg })) {
    if (!value) throw new Error(`createSubsystemRoutes: 缺少依赖 ${name}`);
  }

  function parseBody(raw) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    const text = String(raw ?? '').trim();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return null;
    }
  }

  /**
   * P58-R11：请求级「谁的数据」。
   * 令牌命中某个角色就用该角色目录；否则回落当前角色（控制台/单角色不变）。
   */
  function resolveRequest(key, token) {
    const bearer = String(token ?? '').trim();
    let routed = null;
    if (bearer && typeof resolveRequestCharacter === 'function') {
      try { routed = resolveRequestCharacter(bearer); } catch { routed = null; }
    }
    const chDir = String(routed?.dir || currentCharacterDir() || '');
    const characterId = String(routed?.id || (() => {
      try { return readCurrentCharacter()?.id || ''; } catch { return ''; }
    })());
    const principal = typeof principalFor === 'function'
      ? principalFor(key, bearer, routed?.dir || chDir || undefined)
      : null;
    return { chDir, characterId, principal, routed };
  }

  /**
   * P58-R13：QQ 归前台角色；P59-R13：B站 归「B站 账号主人」（没人勾才回退当前角色）。
   * 只拦 `home_command(create, target=qq|bili)` 与 `home_subsystem(start/stop, target=qq|bili)`；
   * 控制台/主人不受限（它们不走这两个子系统 token 入口），单角色/无名册时永远通过。
   */
  function readFleetDoc() {
    if (typeof readFleet === 'function') {
      try { return readFleet(); } catch { return null; }
    }
    if (!stateDir) return null;
    try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'fleet.json'), 'utf8')); } catch { return null; }
  }

  function nameOf(id) {
    let name = String(id ?? '');
    if (typeof characterNameOf === 'function') {
      try { name = String(characterNameOf(id) || id); } catch { name = String(id ?? ''); }
    }
    return name;
  }

  function biliOwnerGateInfo() {
    if (typeof resolveBiliOwner !== 'function') return null;
    try { return resolveBiliOwner() || null; } catch { return null; }
  }

  function foregroundGate(principal, characterId, target) {
    const t = String(target ?? '').trim();
    if (t !== 'qq' && t !== 'bili') return null;
    if (!principal || principal.kind !== 'subsystem') return null;
    const caller = String(characterId ?? '').trim();
    if (t === 'bili') {
      const info = biliOwnerGateInfo();
      if (info?.conflict === true) {
        const names = (Array.isArray(info.owners) ? info.owners : [])
          .map((item) => String(item?.name || item?.id || '')).filter(Boolean).join('、');
        return {
          ok: false,
          status: 409,
          code: 'BILI_OWNER_CONFLICT',
          error: `B站 账号归属冲突：${names || '多个角色'} 都勾了「B站 账号归它管」`,
          hint: '让主人去角色卡只留一个勾选；B站 现在不派单',
        };
      }
      const ownerId = String(info?.ownerId ?? '').trim();
      let currentId = '';
      try { currentId = String(readCurrentCharacter()?.id ?? '').trim(); } catch { currentId = ''; }
      const targetId = ownerId || currentId;
      if (!targetId) return null;
      if (!caller || caller === targetId) return null;
      const name = ownerId ? String(info?.ownerName || nameOf(ownerId)) : nameOf(targetId);
      return {
        ok: false,
        status: 403,
        code: 'BILI_ACCOUNT_READONLY',
        error: `B站 账号归「${name}」管，不是你这个角色`,
        hint: `让「${name}」派单；主人也可以到角色卡把归属改给你。控制台不受限`,
      };
    }
    const doc = readFleetDoc();
    const foregroundId = String(doc?.foregroundId ?? '').trim();
    if (!foregroundId) return null;
    if (!caller || caller === foregroundId) return null;
    const name = nameOf(foregroundId);
    return {
      ok: false,
      status: 403,
      code: 'FOREGROUND_ONLY',
      error: `QQ 按通道派单：每个角色只用自己的号；这个请求的运行身份是「${name}」`,
      hint: `让「${name}」派单，或用你自己号对应的通道；控制台不受限`,
    };
  }

  // P52-R4：最近记忆块。wait 是 500ms 轮询，但 recent 只在真正返回事件时才需要；  // 再加一层 5 秒 + 记忆 revision 的缓存，避免同一轮连续事件/测试反复读 short-term.jsonl。
  let recentWaitCache = { key: '', at: 0, text: '' };
  function recentForWait(chDir) {
    if (!chDir) return '';
    const now = Date.now();
    let revision = 0;
    try { revision = Number(readMemoryRevision(chDir).rev) || 0; } catch {}
    const cacheKey = `${chDir}|${revision}`;
    if (recentWaitCache.key === cacheKey && now - recentWaitCache.at < 5000) return recentWaitCache.text;
    let text = '';
    try { text = renderRecentMemorySections(chDir, { mode: 'all', limitChars: 800, now }).text; } catch {}
    recentWaitCache = { key: cacheKey, at: now, text };
    return text;
  }

  async function prepare(req, url, sendJson) {
    // 控制台/内部调用常把 key 放 query；MCP 工具放 body。两处都认，避免“有令牌却缺 key”。
    const queryKey = String(url.searchParams.get('key') ?? '').trim();
    let body = {};
    if (req.method === 'POST') {
      body = parseBody(await readBody(req));
      if (!body) { sendJson({ ok: false, code: 'INVALID_JSON', error: '请求体不是合法 JSON' }, 400); return null; }
    }
    const key = String(queryKey || body.key || '').trim();
    const token = String(req.headers['x-agent-token'] ?? '').trim();
    if (!key || !token) {
      sendJson({ ok: false, code: 'SUBSYSTEM_TOKEN', error: '缺少 key 或会话令牌', hint: '从提示词里的【会话令牌】取值' }, 403);
      return null;
    }
    // P58-R11：先按令牌反解角色，再按该角色目录验 principal（单角色结果不变）。
    const request = resolveRequest(key, token);
    const principal = request.principal;
    if (!principal) {
      sendJson({ ok: false, code: 'AGENT_TOKEN_INVALID', error: '会话令牌无效', hint: '令牌只属于当前会话；不要跨子系统使用' }, 403);
      return null;
    }
    const chDir = request.chDir;
    if (!chDir) {
      sendJson({ ok: false, code: 'SUBSYSTEM_NO_CHARACTER', error: '还没有当前角色', hint: '先在「角色卡」页新建一个角色' }, 409);
      return null;
    }
    return { key, token, body, principal, chDir, characterId: request.characterId };
  }

  /**
   * P63-R5：自主意图摘要（小卡/status 用）。
   * 默认关时只回 enabled:false，**不读文件、不建目录**；开着才读一份小 JSON。
   */
  function intentSummaryOf(chDir, characterId = '') {
    let cfg;
    try { cfg = normalizeIntentConfig(subsystemsConfig(getCfg()).main.intent); } catch { cfg = normalizeIntentConfig({}); }
    if (cfg.enabled !== true || !chDir) return intentStatusSummary(null, cfg, Date.now());
    try {
      return intentStatusSummary(readIntent(chDir, { characterId }), cfg, Date.now());
    } catch {
      return intentStatusSummary(null, cfg, Date.now());
    }
  }

  function statusPayload(principal, chDir, { detail = false, characterId = '' } = {}) {
    const cfg = getCfg();
    const subs = subsystemsConfig(cfg);
    const state = readSubsystemState(chDir, characterId || (readCurrentCharacter()?.id ?? ''));
    const desired = readDesired(chDir);
    return {
      ok: true,
      now: formatLocal(Date.now(), resolveTimezone(cfg)),
      nowBlock: localTimeBlock(Date.now(), resolveTimezone(cfg)),
      principal: { id: principal.id, kind: principal.kind, key: principal.key, taskId: principal.taskId || '' },
      // P39-R2：静态能力表只在 detail 里回；默认不占上下文。
      ...(detail ? { capabilities: [...capabilitiesFor(principal)] } : {}),
      switches: Object.fromEntries(SUBSYSTEM_IDS.map((id) => [id, subs[id]?.enabled === true])),
      desired: desired.targets,
      state,
      heartbeat: {
        intervalMs: normalizeHeartbeatMs(state.mainHeartbeatMs, 300000),
        lastAt: Number(state.mainLastHeartbeatAt) || 0,
      },
      mailbox: {
        unread: mailboxUnreadCount(chDir, 'main'),
      },
      // P63-R5：每天 1 件想做的小事（默认关；只回摘要，不含路径/令牌）。
      intent: intentSummaryOf(chDir, characterId || (readCurrentCharacter()?.id ?? '')),
      // P22-R2：status 只回摘要行；P39-R2 默认只给进行中 + 最近 5 条完成。
      commands: statusCommandRows(chDir, { detail }),
      commandCounts: commandCounts(chDir),
      requests: principal.id === 'main' ? readInnerRequests(chDir, { status: 'pending' }).items : undefined,
    };
  }

  /** P39-R2：status 的默认命令行（进行中 + 最近 5 条完成）；detail=true 回旧的 30 条。 */
  function statusCommandRows(chDir, { detail = false } = {}) {
    const all = listCommands(chDir);
    if (detail) return all.slice(0, 30).map(commandSummary);
    const active = all
      .filter((item) => !['done', 'failed', 'cancelled'].includes(String(item?.state ?? '')))
      .slice(0, 10);
    const finished = all
      .filter((item) => ['done', 'failed', 'cancelled'].includes(String(item?.state ?? '')))
      .sort((a, b) => String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? '')))
      .slice(0, 5);
    return [...active, ...finished].map(commandSummary);
  }

  function commandCounts(chDir) {
    const items = listCommands(chDir);
    const counts = { active: 0, done: 0, failed: 0, cancelled: 0, total: items.length };
    for (const item of items) {
      const state = String(item?.state ?? '');
      if (state === 'done' || state === 'failed' || state === 'cancelled') counts[state] += 1;
      else counts.active += 1;
    }
    return counts;
  }

  function commandRows(chDir, opts = {}) {
    return listCommands(chDir, opts).map(commandSummary);
  }

  /** P39-R2：写操作回执；不再把整条 command 的 plan/result/transitions 回一遍。 */
  function commandReceipt(command, extra = {}) {
    return { ok: true, command: commandSummary(command), changed: true, ...extra };
  }

  /** P39-R2：命令列表默认 20 条；detail/显式 limit 可放开到 50。 */
  function commandListLimit(value, fallback = 20) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.min(50, Math.max(1, n));
  }

  function activeCommandList(chDir) {
    return listCommands(chDir).filter((item) => !['done', 'failed', 'cancelled'].includes(item.state));
  }

  function commandSignature(chDir) {
    return activeCommandList(chDir)
      .map((item) => `${item.id}:${item.state}:${item.updatedAt}`)
      .sort()
      .join('|')
      .slice(0, 2000);
  }

  /**
   * P14-R4：内心四项哪一项超过阈值没动；只在真的过期时提醒，避免每次 wait 都念。
   */
  function innerFreshnessNudge(chDir) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(chDir, 'inner-state.json'), 'utf8'));
      const freshness = innerFreshness(normalizeInnerState(raw));
      const labels = { plans: '规划', emotions: '情绪', feelings: '情感', thoughts: '心念' };
      const hours = (key) => Math.round((Number(freshness?.[key]?.ageMs) || 0) / 3600000);
      const staleHours = Number(getCfg()?.subsystems?.main?.innerStaleHours) || 6;
      const stale = Object.keys(labels).filter((key) => hours(key) >= staleHours);
      if (!stale.length) return '';
      const ages = Object.keys(labels).map((key) => `${labels[key]}${hours(key)}h`).join('/');
      return `内心：${ages}；最久没动的是${stale.map((key) => labels[key]).join('、')}，先动它`;
    } catch {
      return '';
    }
  }

  /**
   * P14：wait 每次返回时给主循环的小提醒（不新增 prompt，不打断回合）。
   * 上下文到上限 → 先交接；内心四项过期 → 先动最久的。
   */
  function buildWaitNudge(chDir, characterId) {
    const list = [];
    let state = null;
    try { state = readSubsystemState(chDir, characterId); } catch {}
    if (state?.mainHandoffDue) {
      const tokens = Number(state.mainHandoffDue.tokens) || Number(state.mainContextTokens) || 0;
      const wan = tokens > 0 ? Math.round(tokens / 10000) : 0;
      list.push(`上下文${wan ? `约 ${wan} 万` : '到上限'}：先 home_subsystem(action="handoff", summary="上一段在做什么 / 卡在哪 / 下一步")，再继续`);
      try {
        patchSubsystemState(chDir, characterId, (next) => {
          next.mainHandoffNudges = (Number(next.mainHandoffNudges) || 0) + 1;
          return next;
        });
      } catch {}
    }
    const fresh = innerFreshnessNudge(chDir);
    if (fresh) list.push(fresh);
    return list;
  }

  /** 只读识别生命状态（R6：仅 wait 用它判断 sleeping 时暂不交付排队事件；写入口在 R7–R9）。 */
  function readLifeStateForWait(chDir) {
    try {
      const raw = fs.readFileSync(path.join(chDir, 'subsystems', 'life.json'), 'utf8');
      return normalizeLife(JSON.parse(raw), { now: Date.now() });
    } catch {
      return normalizeLife(null, { now: Date.now() });
    }
  }

  const activeMainWaits = new Map();
  const leaseMonitors = new Map();
  function leaseKeyOf(chDir, characterId) {
    return `${path.resolve(String(chDir || ''))}|${String(characterId || '')}`;
  }
  function stopLeaseMonitor(key) {
    const monitor = leaseMonitors.get(key);
    if (!monitor) return;
    try { clearTimeout(monitor.timer); } catch {}
    leaseMonitors.delete(key);
  }
  /** 等待租约回退：桥接侧轻量探针（console 由宿主 deliverConsole 直接唤醒；这里只看其余 5 类真实事件）。 */
  function probeLeaseWake(chDir, seen) {
    const ownerCode = peekOwnerCode(chDir);
    if (ownerCode) return { reason: 'owner-code', detail: '有主人审批码待消费（等待租约唤醒）' };
    const requests = readInnerRequests(chDir, { status: 'pending' }).items;
    if (requests.length) return { reason: 'request', detail: `有 ${requests.length} 条待处理请求（等待租约唤醒）` };
    const signature = commandSignature(chDir);
    if (signature && signature !== String(seen.command ?? '')) return { reason: 'command', detail: '命令表有变化（等待租约唤醒）' };
    const forgets = listForgetRequests(chDir, { status: 'pending' }).items;
    const newestForgetAt = forgets.reduce((max, item) => Math.max(max, Date.parse(item.requestedAt) || 0), 0);
    if (newestForgetAt > (Number(seen.forgetAt) || 0)) return { reason: 'memory-forget', detail: '有遗忘申请待处理（等待租约唤醒）' };
    const mail = listMailbox(chDir, { to: 'main', status: 'unread' }).items;
    const picked = selectWakeMailbox(mail, { after: Number(seen.mailboxAt) || 0 });
    if (picked.items.length) return { reason: 'mailbox', detail: `有 ${picked.items.length} 封新留言（等待租约唤醒）` };
    return null;
  }
  function startLeaseMonitor({ key, chDir, characterId, leaseId, seen }) {
    stopLeaseMonitor(key);
    const pollMs = Math.max(10, Number(waitPollMsOverride) || Math.max(MAIN_WAIT_POLL_MS, 250));
    const schedule = (delay) => {
      const timer = setTimeout(poll, delay);
      try { timer.unref?.(); } catch {}
      leaseMonitors.set(key, { timer, leaseId });
    };
    const poll = () => {
      let state = null;
      try { state = readSubsystemState(chDir, characterId); } catch {}
      const lease = state?.mainWaitLease;
      if (!lease || lease.id !== leaseId || lease.state !== 'active') { stopLeaseMonitor(key); return; }
      if (Number(state?.mainWaitingSince) > 0) { stopLeaseMonitor(key); return; }
      let hit = null;
      try { hit = probeLeaseWake(chDir, seen); } catch {}
      if (hit) {
        const at = nowFn();
        try {
          patchSubsystemState(chDir, characterId, (next) => {
            if (!next.mainWaitLease || next.mainWaitLease.id !== leaseId || next.mainWaitLease.state !== 'active') return next;
            next.mainWaitLease = { ...next.mainWaitLease, state: 'waking', wakeAt: at };
            next.mainWakeAt = at;
            next.mainWakeReason = 'lease';
            next.mainLeaseWake = { id: `${leaseId}:${at}`, leaseId, reason: hit.reason, detail: hit.detail, at, consumedAt: 0 };
            return next;
          });
        } catch (error) {
          log(`[wait] 写等待租约唤醒失败：${errorText(error, '未知')}`);
          schedule(pollMs);
          return;
        }
        stopLeaseMonitor(key);
        return;
      }
      schedule(pollMs);
    };
    schedule(pollMs);
  }

  /**
   * 主循环常驻等待（P74-R6 事件化）：只在真实事件返回，心跳/记忆 revision/tick/超时都不返回。
   *  - 默认 events 模式：HTTP 长轮询保持到真实事件（DSH 预设 toolCallTimeoutMs 已放大）；
   *    同一时间只允许一个 wait（409 MAIN_WAIT_BUSY）；req/res 断开立即清理等待状态。
   *  - 回退 lease 模式（subsystems.main.waitMode='lease' 或 GENZAI_MAIN_WAIT_MODE=lease）：
   *    登记 mainWaitLease 后返回 lease 回执（本轮收尾），桥接探针在真实事件时写 mainLeaseWake，
   *    宿主 kernelPump 用 wakeMain 唤回同一 DSH 会话；等待期间零模型调用。
   *  - 生命状态 life.json=sleeping 时（R6 只读识别；R7/R8 接闹铃/冻结）不交付任何排队事件，
   *    也不登记租约，等待保持到客户端断开。
   *  - timeoutMs 仅兼容保留并记入 state.mainWaitTimeoutMs，不再作为返回期限。
   */
  async function waitForMainEvent({ req, res = null, chDir, body, sendJson: sendJsonRaw, characterId = '' }) {
    characterId = characterId || (readCurrentCharacter()?.id ?? '');
    const now = nowFn;
    const key = leaseKeyOf(chDir, characterId);
    if (activeMainWaits.has(key)) {
      sendJsonRaw({
        ok: false, code: 'MAIN_WAIT_BUSY',
        error: '已有一个主循环等待正在进行（同一角色同一时间只允许一个 wait）',
        hint: '不要并发/重复调用 home_subsystem(wait)；等当前这次等待返回后再调用。',
      }, 409);
      return;
    }
    const waitToken = Symbol('main-wait');
    activeMainWaits.set(key, waitToken);
    stopLeaseMonitor(key);
    const pollMs = Math.max(1, Number(waitPollMsOverride) || MAIN_WAIT_POLL_MS);
    const timeoutMs = clampMainWaitTimeoutMs(body.timeoutMs);
    const startedAt = now();
    const mode = normalizeMainWaitMode(waitModeOverride ?? resolveMainWaitMode({
      configValue: (() => { try { return getCfg()?.subsystems?.main?.waitMode ?? ''; } catch { return ''; } })(),
      envValue: process.env.GENZAI_MAIN_WAIT_MODE ?? '',
    }));
    const before = readSubsystemState(chDir, characterId);
    let seenCommand = String(body.afterCommandSignature ?? before.mainSeenCommandSignature ?? '');
    let seenMailboxAt = Number(body.afterMailboxAt ?? before.mainSeenMailboxAt) || 0;
    let seenForgetAt = Number(body.afterForgetAt ?? before.mainSeenForgetAt) || 0;
    let closed = false;
    const markClosed = () => { closed = true; };
    try { req?.on?.('close', markClosed); } catch {}
    try {
      res?.on?.('close', () => { try { if (!res.writableEnded) markClosed(); } catch { markClosed(); } });
    } catch {}
    // P54-R2：wait 指标（calls / 各事件来源）。写失败一律吞掉。
    const recordWaitStat = (entry) => {
      try {
        patchSubsystemState(chDir, characterId, (state) => {
          state.mainWaitStats = applyWaitStat(state.mainWaitStats, entry);
          // P74-R30 修复：等待以真实事件返回 = 主循环真实进展 → 同步刷新 kernel.lastProgressAt（与指标同一写，不增加写次数）。
          // 否则返回瞬间清掉 mainWaitingSince/mainWaitEventDriven 后，旧看门狗会用 stale 的 lastProgressAt/turnStartedAt 误判“无进展”。
          if (entry?.kind === 'event' && entry.ok !== false) {
            state.kernel = { ...(state.kernel && typeof state.kernel === 'object' ? state.kernel : {}), lastProgressAt: Number(entry.now) || now() };
          }
          return state;
        });
      } catch (error) {
        log(`[wait] 写 wait 指标失败：${errorText(error, '未知')}`);
      }
    };
    const sendJson = (payload, status) => {
      try {
        const event = String(payload?.event ?? (payload?.ok === false ? 'error' : ''));
        recordWaitStat({ kind: 'event', event, ok: payload?.ok !== false, now: now(), waitingMs: now() - startedAt });
        if (payload?.ok !== false && event && event !== 'error') {
          try {
            noteMainTurnInjected({ characterDir: chDir, origin: originForWaitEvent(event, payload), reason: `wait:${event}`, now: now() });
          } catch {}
        }
      } catch {}
      if (status) sendJsonRaw(payload, status);
      else sendJsonRaw(payload);
    };
    try {
      try {
        await Promise.resolve(patchSubsystemState(chDir, characterId, (state) => {
          state.mainWaitingSince = startedAt;
          state.mainWaitingAt = new Date(startedAt).toISOString();
          // P76-fix/G3：真实活跃 HTTP wait 的跨进程心跳（宿主据此区分“还在轮询的 wait”与桥接崩溃/重启残留的死标记）。
          state.mainWaitHeartbeatAt = startedAt;
          state.mainWaitPollMs = pollMs;
          state.mainWaitPid = process.pid;
          // 兼容字段：旧 timeoutMs 仍记录供观测；不再是返回期限。
          state.mainWaitTimeoutMs = timeoutMs;
          state.mainWaitEventDriven = true;
          state.mainWaitMode = mode;
          state.mainWaitLease = null;
          state.mainLeaseWake = null;
          state.mainWaitStats = applyWaitStat(state.mainWaitStats, { kind: 'call', now: startedAt });
          // P74-R30：进入等待也是一次真实进展（常驻回合跨多个 wait call 不累计成假 idle）。
          state.kernel = { ...(state.kernel && typeof state.kernel === 'object' ? state.kernel : {}), lastProgressAt: startedAt };
          return state;
        }));
      } catch (error) {
        log(`[wait] 写等待状态失败：${errorText(error, '未知')}`);
      }
      try {
        while (!closed) {
          const state = readSubsystemState(chDir, characterId);
          const nowMs = now();
          // 进入 wait 已写过一次心跳；循环里按不超过 250ms/poll 的节奏刷新即可，避免同一时刻重复写状态。
          const lastHeartbeatAt = Number(state?.mainWaitHeartbeatAt) || 0;
          if (nowMs - lastHeartbeatAt >= Math.min(pollMs, 250) || Number(state?.mainWaitPid) !== process.pid) {
            try {
              patchSubsystemState(chDir, characterId, (next) => {
                if (Number(next.mainWaitingSince) === startedAt) {
                  next.mainWaitHeartbeatAt = nowMs;
                  next.mainWaitPollMs = pollMs;
                  next.mainWaitPid = process.pid;
                }
                return next;
              });
            } catch {}
          }
          let sleeping = false;
          try { sleeping = readLifeStateForWait(chDir).state === 'sleeping'; } catch {}
          if (!sleeping) {
            // 1) 主人审批码（owner.approval.owner-code）
            const ownerCode = peekOwnerCode(chDir);
            if (ownerCode) {
              patchSubsystemState(chDir, characterId, (next) => {
                next.mainWaitingSince = 0;
                next.mainWaitEventDriven = false;
                next.mainLastEventAt = nowMs;
                return next;
              });
              sendJson({
                ok: true,
                event: 'owner-code',
                codeId: ownerCode.id,
                codeKind: ownerCode.kind,
                code: ownerCode.code,
                commandId: ownerCode.commandId || '',
                expiresAt: ownerCode.expiresAt,
                hint: '6 位码用 home_command(approve-plan, code=...)；12 位码用 home_command(approve-danger, code=..., ownerPresent=1 级必填)，或由 home_work_fs 在工作命令内自动消费；不要把码写进记忆/日志/QQ',
              });
              return;
            }
            // 2) 控制台收件箱（owner.console / 手机私聊 / 手机群 / 桌宠电脑任务等 console 输入）
            const consoleTaken = takeConsoleMessages(chDir, { limit: 10 });
            if (consoleTaken.ok === false) {
              log(`[console-inbox] 取控制台消息失败：${consoleTaken.error || consoleTaken.code || '未知'}`);
            } else if (consoleTaken.messages.length) {
              patchSubsystemState(chDir, characterId, (next) => {
                next.mainWaitingSince = 0;
                next.mainWaitEventDriven = false;
                next.mainWakeAt = 0;
                next.mainWakeReason = '';
                next.mainWakeDetail = '';
                next.mainLastEventAt = nowMs;
                return next;
              });
              sendJson({
                ok: true,
                event: 'console',
                // P56-R6a：图片只给元数据 + 路径（MCP 负责 realpath/大小/魔数并读成内容块）。
                messages: consoleTaken.messages.map((item) => ({
                  id: item.id,
                  at: item.at,
                  text: item.text,
                  ...(item.origin ? { origin: item.origin } : {}),
                  ...(item.image
                    ? { image: { path: item.image.path, mime: item.image.mime, bytes: item.image.bytes } }
                    : {}),
                })),
                waitingMs: nowMs - startedAt,
                hint: '主人在控制台说话；用 home_console_say 回，可连发；回完立刻 home_subsystem(wait)，不要再用正文回答/补充；想记心念加 asThought=true',
              });
              return;
            }
            // 3) 待处理请求（owner.request）
            const requests = readInnerRequests(chDir, { status: 'pending' }).items;
            if (requests.length) {
              patchSubsystemState(chDir, characterId, (next) => {
                next.mainWaitingSince = 0;
                next.mainWaitEventDriven = false;
                next.mainLastEventAt = nowMs;
                next.mainSeenCommandSignature = seenCommand;
                next.mainSeenRevision = readMemoryRevision(chDir).rev;
                return next;
              });
              sendJson({ ok: true, event: 'request', requests: requests.slice(0, 10), waitingMs: nowMs - startedAt });
              return;
            }
            // 4) 命令表签名变化（command.state）
            const signature = commandSignature(chDir);
            if (signature && signature !== seenCommand) {
              seenCommand = signature;
              patchSubsystemState(chDir, characterId, (next) => {
                next.mainWaitingSince = 0;
                next.mainWaitEventDriven = false;
                next.mainLastEventAt = nowMs;
                next.mainSeenCommandSignature = seenCommand;
                next.mainSeenRevision = readMemoryRevision(chDir).rev;
                return next;
              });
              sendJson({ ok: true, event: 'command', commands: activeCommandList(chDir).slice(0, 10).map(commandSummary), waitingMs: nowMs - startedAt });
              return;
            }
            // 5) 关键记忆遗忘申请（owner.approval.memory-forget）
            const forgets = listForgetRequests(chDir, { status: 'pending' }).items;
            const newestForgetAt = forgets.reduce((max, item) => Math.max(max, Date.parse(item.requestedAt) || 0), 0);
            if (newestForgetAt > seenForgetAt) {
              seenForgetAt = newestForgetAt;
              patchSubsystemState(chDir, characterId, (next) => {
                next.mainWaitingSince = 0;
                next.mainWaitEventDriven = false;
                next.mainLastEventAt = nowMs;
                next.mainSeenForgetAt = newestForgetAt;
                return next;
              });
              sendJson({
                ok: true, event: 'memory-forget', requests: forgets.slice(0, 10), waitingMs: nowMs - startedAt,
                hint: '主人请求遗忘关键记忆；用 home_memory_deep(action="review-forget", requestId=..., approve=true/false) 处理',
              });
              return;
            }
            // 6) 信箱（mailbox.for-main / mailbox.work-result）：supervisor 内部催促/整理草稿不叫醒。
            const mail = listMailbox(chDir, { to: 'main', status: 'unread' }).items;
            const picked = selectWakeMailbox(mail, { after: seenMailboxAt });
            if (picked.items.length) {
              seenMailboxAt = picked.newestAt;
              patchSubsystemState(chDir, characterId, (next) => {
                next.mainWaitingSince = 0;
                next.mainWaitEventDriven = false;
                next.mainLastEventAt = nowMs;
                next.mainSeenMailboxAt = picked.newestAt;
                return next;
              });
              sendJson({
                ok: true, event: 'mailbox', messages: picked.items.slice(0, 5), unread: picked.items.length,
                waitingMs: nowMs - startedAt,
                hint: '读完后用 home_mailbox(read, id=...) 或 home_mailbox(archive, id=...) 处理；工作不参与留言',
              });
              return;
            }
            // 7) 宿主 poke：主人「立刻唤醒」(owner.wake-now)、到点闹铃/计划 (alarm.due)、
            //    以及 P74-R11 主循环专属节律心跳 (rhythm-self/rhythm-active → rhythm) 才返回；
            //    旧 heartbeat/tick/think/self/intent/offline-resume 等 poke 只清水位，绝不叫醒模型。
            const wakeAt = Number(state?.mainWakeAt) || 0;
            if (wakeAt > 0) {
              const fresh = wakeAt >= startedAt - 5000;
              const wakeReasonRaw = String(state?.mainWakeReason || '');
              const wakeDetail = String(state?.mainWakeDetail || '').slice(0, 700);
              const pokeEvent = fresh ? mainWakePokeEvent(wakeReasonRaw) : '';
              if (pokeEvent) {
                patchSubsystemState(chDir, characterId, (next) => {
                  next.mainWaitingSince = 0;
                  next.mainWaitEventDriven = false;
                  next.mainWakeAt = 0;
                  next.mainWakeReason = '';
                  next.mainWakeDetail = '';
                  next.mainLastEventAt = nowMs;
                  next.mainSeenCommandSignature = signature;
                  next.mainSeenRevision = readMemoryRevision(chDir).rev;
                  return next;
                });
                if (pokeEvent === 'owner-wake') {
                  sendJson({
                    ok: true, event: 'owner-wake', at: wakeAt, waitingMs: nowMs - startedAt,
                    hint: '主人从桌面/手机控制面点了「立刻唤醒」；先看控制台有没有要处理的留言或状态。',
                  });
                } else if (pokeEvent === 'rhythm') {
                  sendJson({
                    ok: true, event: 'rhythm', kind: wakeReasonRaw === 'rhythm-active' ? 'active' : 'self',
                    at: wakeAt, waitingMs: nowMs - startedAt,
                    detail: wakeDetail || `${RHYTHM_NOTICE}可以继续等、学一点、推进一小步、设提醒、调整节奏，或什么都不做。`,
                    ...(wakeDetail ? { packet: wakeDetail } : {}),
                    hint: '这是你留给自己的心跳，不是主人/别人来找你；可以继续等、学一点、推进一小步、设提醒、调整节奏，或什么都不做。',
                  });
                } else {
                  sendJson({
                    ok: true, event: 'alarm', at: wakeAt, waitingMs: nowMs - startedAt,
                    hint: '你设的闹铃/到点任务到点了；先看相关计划、待办或控制台。',
                  });
                }
                return;
              }
              patchSubsystemState(chDir, characterId, (next) => {
                next.mainWakeAt = 0;
                next.mainWakeReason = '';
                next.mainWakeDetail = '';
                return next;
              });
            }
            // 8) 等待租约回退：登记后本轮收尾；宿主在真实事件到来时唤回同一会话。
            if (mode === 'lease') {
              const leaseId = `lease-${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
              const lease = { id: leaseId, state: 'active', mode: 'lease', registeredAt: nowMs, timeoutMs };
              patchSubsystemState(chDir, characterId, (next) => {
                next.mainWaitingSince = 0;
                next.mainWaitEventDriven = false;
                next.mainWaitLease = lease;
                next.mainWaitStats = applyWaitStat(next.mainWaitStats, { kind: 'call-done', now: nowMs });
                return next;
              });
              startLeaseMonitor({
                key, chDir, characterId, leaseId,
                seen: { command: signature || '', forgetAt: seenForgetAt, mailboxAt: seenMailboxAt },
              });
              sendJson({
                ok: true, event: 'lease', leaseId, mode: 'lease', at: nowMs, waitingMs: nowMs - startedAt,
                hint: '等待已登记给宿主（等待租约）：本轮正常收尾结束即可，不要立刻再次调用 wait；真实事件到来时宿主会唤醒同一会话，期间不产生模型调用。',
              });
              return;
            }
          }
          if (closed) break;
          await sleepFn(pollMs);
        }
      } catch (error) {
        try {
          patchSubsystemState(chDir, characterId, (next) => {
            next.mainWaitingSince = 0;
            next.mainWaitEventDriven = false;
            next.mainWaitHeartbeatAt = 0;
            return next;
          });
        } catch {}
        if (!closed) {
          const detail = errorText(error, '未知错误');
          const network = /fetch failed|ECONN|socket|timeout|aborted/i.test(detail);
          sendJson({
            ok: false, code: 'MAIN_WAIT',
            error: `主循环等待失败：${detail}`,
            hint: network
              ? '连接断了：重新调用 wait 即可，这不是命令失败；反复出现时看 data/state/bridge.log'
              : '看 data/state/bridge.log；必要时重启桥接',
          }, 500);
        }
      }
    } finally {
      if (activeMainWaits.get(key) === waitToken) activeMainWaits.delete(key);
      if (closed) {
        try {
        patchSubsystemState(chDir, characterId, (next) => {
          if (Number(next.mainWaitingSince) === startedAt) {
            next.mainWaitingSince = 0;
            next.mainWaitEventDriven = false;
            next.mainWaitHeartbeatAt = 0;
            next.mainWaitPollMs = 0;
            next.mainWaitPid = 0;
          }
          // P74-R30：等待结束（客户端断开/取消）同样刷新进展时钟，避免下一次 tick 用旧时刻误判卡住。
          next.kernel = { ...(next.kernel && typeof next.kernel === 'object' ? next.kernel : {}), lastProgressAt: now() };
          return next;
        });
        } catch {}
      }
    }
  }

  async function waitRequestResolution(chDir, requestId, waitMs) {
    const budget = Math.max(0, Math.min(30000, Number(waitMs) || 0));
    const startedAt = Date.now();
    while (Date.now() - startedAt < budget) {
      const item = readInnerRequests(chDir).items.find((entry) => entry.id === requestId);
      if (item && item.status !== 'pending') return item;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return readInnerRequests(chDir).items.find((entry) => entry.id === requestId) ?? null;
  }

  /**
   * P23：QQ 主人私聊 relay ask 到 90 秒仍没 answer。
   * 取消 ask（system）、退出接管、给主循环留信箱；返回给 QQ 的提示。
   */
  function expireRelayAsk(chDir, command, characterId = '') {
    const id = String(command?.id ?? '');
    const key = String(command?.payload?.key ?? '');
    const resolvedCharacterId = characterId || (readCurrentCharacter()?.id ?? '');
    const now = Date.now();
    let cancelled = null;
    try {
      const updated = updateCommand(chDir, id, {
        state: 'cancelled',
        note: '主循环 90 秒未回应',
      }, { by: 'system', note: 'relay timeout' });
      if (updated.ok) cancelled = updated.command;
    } catch (error) {
      log(`[relay] 取消 ask 失败 ${id}：${String(error?.message ?? error)}`);
    }
    if (stateDir && key) {
      try {
        setRelayTakeover(stateDir, {
          platform: 'qq', key, active: false, reason: 'unreachable', by: 'bridge', characterId: resolvedCharacterId, now,
        });
      } catch (error) {
        log(`[relay] 退出接管失败 ${key}：${String(error?.message ?? error)}`);
      }
    }
    if (key) {
      try {
        sendMailbox(chDir, {
          from: 'qq', to: 'main', kind: 'note',
          text: `【接不上】主人私聊时 90 秒没等到你回应，我先自己回了；这段先退出接管。想继续用 home_subsystem(action="takeover", key="${key}", active=true)。`,
        });
      } catch (error) {
        log(`[relay] 给主循环留信失败 ${key}：${String(error?.message ?? error)}`);
      }
    }
    try {
      appendSubsystemAudit(chDir, { action: 'relay-unreachable', by: 'system', commandId: id, key });
    } catch {}
    log(`[relay] ${key || id} 90 秒未回应，退出接管`);
    return {
      ok: true,
      command: cancelled ?? command,
      timeout: true,
      relayUnreachable: true,
      waitedMs: Math.max(0, now - (Date.parse(String(command?.createdAt ?? '')) || now)),
      hint: `先告诉主人“${RELAY_UNREACHABLE_TEXT}”，再自己回；这段先退出接管。`,
    };
  }

  async function subsystem(req, res, url, sendJson) {
    const ctx = await prepare(req, url, sendJson);
    if (!ctx) return;
    const { principal, body, chDir, characterId } = ctx;
    const action = req.method === 'GET' ? 'status' : String(body.action || 'status');
    if (action === 'status') {
      const rawDetail = req.method === 'GET' ? url.searchParams.get('detail') : body.detail;
      const configFull = (() => { try { return getCfg()?.context?.toolResultDetail === 'full'; } catch { return false; } })();
      const detail = configFull || body.detail === true || ['1', 'true', 'yes'].includes(String(rawDetail || '').toLowerCase());
      sendJson(statusPayload(principal, chDir, { detail, characterId }));
      return;
    }
    if (action === 'wait') {
      if (principal.id !== 'main') {
        sendJson({ ok: false, code: 'COMMAND_RESULT_ONLY', error: '只有主循环可以常驻等待子系统事件' }, 403);
        return;
      }
      // P65-R18-fix43：新会话/重启后第一次 wait 先拒绝一次：把交接/未读/活跃命令/技巧读完再等。
      try {
        const bootState = readSubsystemState(chDir, characterId);
        if (bootState?.mainBootstrapPending === true) {
          patchSubsystemState(chDir, characterId, (state) => {
            state.mainBootstrapPending = false;
            return state;
          });
          sendJson({
            ok: false,
            code: 'MAIN_BOOTSTRAP_REQUIRED',
            error: '先把交接 / 未读 / 活跃命令 / 技巧读完，再回来 wait',
            hint: '先看交接摘要和控制台未读，再看 home_command 的活跃命令与技巧/记忆索引；这一次 wait 是提醒，不是故障。',
          }, 409);
          return;
        }
      } catch {}
      // P62-R12：回 wait = 这一小节自选时间结束（她可以去等别的事）；把「自选回合进行中」标记清掉，
      // 否则主循环会一直带着白名单（硬闸只该覆盖自选那一小段）。
      // P62-R13-fix2：同时把还在 woke 的任务放回 pending（不然标记清了、任务永远挂在 woke）。
      try {
        const active = readSelfWorkActive();
        if (active && (!active.characterId || !characterId || String(active.characterId) === String(characterId))) {
          clearSelfWorkActive({ characterId });
          const activeTaskId = String(active.taskId || '');
          if (activeTaskId) {
            const released = patchSelfWork(chDir, characterId, (doc) => {
              const out = releaseSelfWorkTask(doc, activeTaskId, Date.now());
              out.doc.window = { ...(out.doc.window ?? {}), activeTaskId: '' };
              return out.doc;
            });
            const task = released?.tasks?.find((item) => item.id === activeTaskId) ?? null;
            appendSelfWorkLog(chDir, {
              atMs: Date.now(), action: 'released', id: activeTaskId,
              kind: task?.kind ?? '', result: '回 wait 了，下次再说',
            });
            appendSubsystemAudit(chDir, {
              action: 'self-work-release-wait', by: 'main', taskId: activeTaskId, kind: task?.kind ?? '',
            });
          }
        }
      } catch {}
      // P63-R5：回 wait = 意图小节结束（提过就等主人点头，没提就明天再说）；清掉跨进程标记，
      // 否则主循环会一直带着意图白名单（硬闸只该覆盖意图那一小段）。
      try {
        const intentAct = readIntentActive();
        if (intentAct && (!intentAct.characterId || !characterId || String(intentAct.characterId) === String(characterId))) {
          clearIntentActive({ characterId });
        }
      } catch {}
      const check = requireCapability(principal, 'subsystem.status');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      await waitForMainEvent({
        req,
        res,
        chDir,
        characterId,
        body,
        sendJson: (payload, status) => {
          let nudge = [];
          try { nudge = buildWaitNudge(chDir, characterId); } catch {}
          // P52-R4：所有 ok:true 的 wait 分支都带 recent（可能为空串）；原字段不改。
          const withRecent = payload && payload.ok === true ? { recent: recentForWait(chDir) } : {};
          const next = { ...payload, ...withRecent, ...(nudge.length ? { nudge } : {}) };
          if (status) sendJson(next, status);
          else sendJson(next);
        },
      });
      return;
    }
    if (action === 'set-heartbeat') {
      // P74-R11：旧固定心跳退役（不再驱动任何唤醒；状态心跳零模型自动更新，无需设置）。
      sendJson({
        ok: false, code: 'HEARTBEAT_RETIRED',
        error: 'set-heartbeat 已退役：旧的固定心跳不再驱动唤醒；状态心跳零模型自动更新，无需设置',
        hint: '要调节自驱节奏请用 home_subsystem(action="set-rhythm", changes={selfMinutes?, activeMinutes?})（selfMinutes 5–720、activeMinutes 5–10）；总开关 enabled 由主人配置管理',
      }, 410);
      return;
    }
    if (action === 'set-rhythm') {
      // P74-R11：角色只能调自己的 cadence（selfMinutes/activeMinutes）；经 state.rhythmIntent 交宿主
      // rhythm-service 用 adjustRhythmCadence 校验/落盘，桥接不直接写 rhythm.json/config。
      if (principal.id !== 'main') {
        sendJson({ ok: false, code: 'RHYTHM_MAIN_ONLY', error: '只有主循环可以调整自己的自驱节奏', hint: '其它来源/角色不能改主循环节律' }, 403);
        return;
      }
      const check = requireCapability(principal, 'subsystem.status');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const changes = body.changes && typeof body.changes === 'object' && !Array.isArray(body.changes) ? body.changes : null;
      if (!changes) {
        sendJson({ ok: false, code: 'RHYTHM_CADENCE_INVALID', error: 'set-rhythm 需要 changes 对象：{selfMinutes?, activeMinutes?}', hint: '范围：selfMinutes 5–720 分钟、activeMinutes 5–10 分钟' }, 400);
        return;
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'enabled')) {
        sendJson({ ok: false, code: 'RHYTHM_ENABLED_OWNER_ONLY', error: '节律总开关由主人配置管理，角色只能调整 selfMinutes/activeMinutes', hint: '让主人到参数里改 subsystems.main.rhythm.enabled' }, 403);
        return;
      }
      const allowed = ['selfMinutes', 'activeMinutes'];
      const badKeys = Object.keys(changes).filter((key) => !allowed.includes(key));
      if (badKeys.length) {
        sendJson({ ok: false, code: 'RHYTHM_CADENCE_INVALID', error: `不支持的节律字段：${badKeys.join('、')}`, hint: '只接受 selfMinutes/activeMinutes；节奏没有改动' }, 400);
        return;
      }
      if (!allowed.some((key) => changes[key] !== undefined)) {
        sendJson({ ok: false, code: 'RHYTHM_CADENCE_EMPTY', error: 'set-rhythm 至少要给 selfMinutes 或 activeMinutes', hint: '节奏没有改动' }, 400);
        return;
      }
      const RHYTHM_INTENT_WAIT_MS = 4500;
      const intentStarted = nowFn();
      const intentId = `rhythm-${intentStarted.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      let intentBusy = false;
      try {
        patchSubsystemState(chDir, characterId, (next) => {
          const prev = next.rhythmIntent;
          if (prev && prev.id && Number(prev.expiresAt || 0) > intentStarted) { intentBusy = true; return next; }
          next.rhythmIntent = { id: intentId, action: 'set-rhythm', by: 'main', payload: { changes }, at: intentStarted, expiresAt: intentStarted + RHYTHM_INTENT_WAIT_MS };
          next.rhythmIntentResult = null;
          return next;
        });
      } catch (error) {
        sendJson({ ok: false, code: 'RHYTHM_INTENT_WRITE', error: `节律调整请求没写进去：${errorText(error, '未知')}`, hint: '节奏没有改变；稍后重试一次' }, 500);
        return;
      }
      if (intentBusy) {
        sendJson({ ok: false, code: 'RHYTHM_INTENT_BUSY', error: '上一个节律调整请求还在处理中', hint: '稍等一两秒再试一次；不要并发调整节奏' }, 409);
        return;
      }
      let intentResult = null;
      try {
        while (nowFn() <= intentStarted + RHYTHM_INTENT_WAIT_MS) {
          const st = readSubsystemState(chDir, characterId);
          const got = st?.rhythmIntentResult;
          if (got && got.id === intentId) { intentResult = got; break; }
          await sleepFn(60);
        }
      } catch {}
      try {
        patchSubsystemState(chDir, characterId, (next) => {
          if (next.rhythmIntent?.id === intentId) next.rhythmIntent = null;
          if (next.rhythmIntentResult?.id === intentId) next.rhythmIntentResult = null;
          return next;
        });
      } catch {}
      if (!intentResult) {
        sendJson({ ok: false, code: 'RHYTHM_SERVICE_UNAVAILABLE', error: '宿主节律服务没有及时响应（节奏未改变）', hint: '确认 DSH 宿主已重启并加载新版插件（随生命服务每 2 秒 tick）；稍后重试' }, 503);
        return;
      }
      const { id: _rhythmResultId, at: _rhythmResultAt, ...publicResult } = intentResult;
      const { status: _rhythmResultStatus, ...publicBody } = publicResult;
      const resultStatus = publicBody.ok === false ? (Number(_rhythmResultStatus) || 400) : 200;
      if (resultStatus === 200) sendJson(publicBody);
      else sendJson(publicBody, resultStatus);
      return;
    }
    if (action === 'checkpoint') {
      // P74-S7 R23：任务节点/约定/承诺变化 → 轻量台账；主循环管理本角色全部（可 changes.key 指定 shared/会话），
      // QQ/微信只能写自己 token 绑定的会话 key（群/私聊隔离，不把别的会话台账灌进来）。
      const changes = body.changes && typeof body.changes === 'object' && !Array.isArray(body.changes) ? body.changes : {};
      const scopeKey = principal.id === 'main' ? String(changes.key || body.scopeKey || 'main') : key;
      const result = mutateWorkLedger(chDir, {
        op: changes.op, text: changes.text, kind: changes.kind, id: changes.id, key: scopeKey, by: principal.id,
      });
      if (result.ok) sendJson(result);
      else sendJson(result, Number(result.code === 'LEDGER_NOT_FOUND' ? 404 : 400));
      return;
    }
    if (action === 'sleep' || action === 'wake' || action === 'alarm-add' || action === 'alarm-update' || action === 'alarm-cancel' || action === 'alarm-list') {
      // P74-R7：睡眠/闹铃由宿主生命服务唯一写 life.json；桥接只写 state.lifeIntent 请求并等结果（不直接写 life.json）。
      //   sleep：changes.alarms 可带一个/多个闹铃（{kind:'once',at}|{kind:'daily',hour,minute,label}）；
      //   alarm-add/update/cancel/list：changes/alarmId（update 的 changes 为要改的字段）；wake 已禁用（角色不能自己醒）。
      if (principal.id !== 'main') {
        sendJson({ ok: false, code: 'LIFE_MAIN_ONLY', error: '只有主循环可以设置睡眠与闹铃', hint: '主人要立刻唤醒角色请走控制面（R8 接入 wakeNow）；角色只能由自己的闹铃或主人唤醒' }, 403);
        return;
      }
      const check = requireCapability(principal, 'subsystem.status');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      if (action === 'wake') {
        sendJson({
          ok: false, code: 'LIFE_WAKE_FORBIDDEN',
          error: '角色不能自己醒来：睡眠只能由自己的闹铃到点或主人「立刻唤醒」结束',
          hint: '继续睡；要按时醒就用 home_subsystem(action="alarm-add") 或 sleep 带 changes.alarms 设闹铃；不要再用 wake',
        }, 403);
        return;
      }
      const bodyChanges = body.changes && typeof body.changes === 'object' && !Array.isArray(body.changes) ? body.changes : {};
      let payload = {};
      if (action === 'sleep') {
        const rawAlarms = Array.isArray(bodyChanges.alarms) ? bodyChanges.alarms : (bodyChanges.alarm ? [bodyChanges.alarm] : []);
        payload = { alarms: rawAlarms, reason: String(body.reason ?? body.note ?? bodyChanges.reason ?? '').slice(0, 160) };
      } else if (action === 'alarm-add') {
        payload = { alarm: bodyChanges };
      } else if (action === 'alarm-update') {
        payload = { alarmId: String(body.alarmId ?? body.requestId ?? '').trim(), patch: bodyChanges };
      } else if (action === 'alarm-cancel') {
        payload = { alarmId: String(body.alarmId ?? body.requestId ?? '').trim() };
      } else if (action === 'alarm-list') {
        payload = { includeInactive: body.detail === true || bodyChanges.includeInactive === true };
      }
      const LIFE_INTENT_WAIT_MS = 4500;
      const intentStarted = nowFn();
      const intentId = `life-${intentStarted.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      let intentBusy = false;
      try {
        patchSubsystemState(chDir, characterId, (next) => {
          const prev = next.lifeIntent;
          if (prev && prev.id && Number(prev.expiresAt || 0) > intentStarted) { intentBusy = true; return next; }
          next.lifeIntent = { id: intentId, action, by: 'main', payload, at: intentStarted, expiresAt: intentStarted + LIFE_INTENT_WAIT_MS };
          next.lifeIntentResult = null;
          return next;
        });
      } catch (error) {
        sendJson({ ok: false, code: 'LIFE_INTENT_WRITE', error: `生命状态请求没写进去：${errorText(error, '未知')}`, hint: '状态没有改变；稍后重试一次' }, 500);
        return;
      }
      if (intentBusy) {
        sendJson({ ok: false, code: 'LIFE_INTENT_BUSY', error: '上一个生命状态请求还在处理中', hint: '稍等一两秒再重试一次；不要并发设置睡眠/闹铃' }, 409);
        return;
      }
      let intentResult = null;
      try {
        while (nowFn() <= intentStarted + LIFE_INTENT_WAIT_MS) {
          const st = readSubsystemState(chDir, characterId);
          const got = st?.lifeIntentResult;
          if (got && got.id === intentId) { intentResult = got; break; }
          await sleepFn(60);
        }
      } catch {}
      try {
        patchSubsystemState(chDir, characterId, (next) => {
          if (next.lifeIntent?.id === intentId) next.lifeIntent = null;
          if (next.lifeIntentResult?.id === intentId) next.lifeIntentResult = null;
          return next;
        });
      } catch {}
      if (!intentResult) {
        sendJson({ ok: false, code: 'LIFE_SERVICE_UNAVAILABLE', error: '宿主生命服务没有及时响应（睡眠/闹铃未改变）', hint: '确认 DSH 宿主已重启并加载新版插件（每 2 秒处理一次）；稍后重试' }, 503);
        return;
      }
      const { id: _resultId, at: _resultAt, ...publicResult } = intentResult;
      const { status: _resultStatus, ...publicBody } = publicResult;
      const resultStatus = publicBody.ok === false ? (Number(_resultStatus) || 400) : 200;
      if (publicBody.ok === true && action === 'sleep') {
        publicBody.hint = '已睡下：这一轮到此收尾即可（不要继续调用工具，也不要用正文回复）；会话和上下文保留，醒来只靠你设的闹铃到点或主人「立刻唤醒」。';
      }
      if (resultStatus === 200) sendJson(publicBody);
      else sendJson(publicBody, resultStatus);
      return;
    }
    if (action === 'self-task') {

      // P62-R12：她给自己排活 / 收尾。默认关；只有主循环能调；不新增工具名（复用 home_subsystem）。
      // 排期只写队列（`<角色>/subsystems/self-work.json`）+ 审计；真正的唤醒在宿主 supervisor 的
      // 2 秒节拍上按 due 判定（`self` 理由，睡着时被 R11 的主动集合拦住）。
      if (principal.id !== 'main') {
        sendJson({
          ok: false, code: 'SELF_WORK_MAIN', error: '只有主循环可以给自己排自选任务',
          hint: '主人要安排工作走「工作」子系统；这里是 ta 的自选时间',
        }, 403);
        return;
      }
      const check = requireCapability(principal, 'subsystem.status');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const selfWorkCfg = (() => {
        try { return subsystemsConfig(getCfg()).main.selfWork; } catch { return { enabled: false }; }
      })();
      if (selfWorkCfg?.enabled !== true) {
        sendJson({
          ok: false, code: 'SELF_WORK_DISABLED',
          error: '自选任务默认关着',
          hint: '先到「开关」页打开主循环的自选任务（subsystems.main.selfWork.enabled），再排',
        }, 403);
        return;
      }
      const nowMs = Date.now();
      const sched = body.changes && typeof body.changes === 'object' && !Array.isArray(body.changes) ? body.changes : {};
      // 收尾：changes={status:'done'|'failed', result, artifact, id?}
      const hasCompletion = body.changes && typeof body.changes === 'object' && !Array.isArray(body.changes)
        && (body.changes.status !== undefined || body.changes.state !== undefined);
      if (hasCompletion) {
        const parsed = parseSelfWorkCompletion(body.changes);
        if (!parsed.ok) { sendJson(parsed, 400); return; }
        let settled = null;
        let entry = null;
        patchSelfWork(chDir, characterId, (doc) => {
          const activeId = parsed.taskId
            || String(doc.window?.activeTaskId ?? '')
            || [...doc.tasks].reverse().find((task) => task.status === 'woke')?.id
            || '';
          const result = settleSelfWorkTask(doc, {
            taskId: activeId,
            ok: parsed.status === 'done',
            result: parsed.result,
            artifact: parsed.artifact,
            now: nowMs,
          });
          if (!result.changed || !result.task) return doc;
          settled = result.task;
          entry = {
            action: result.task.status === 'done' ? 'done' : (result.task.status === 'failed' ? 'failed' : 'retry'),
            id: result.task.id, kind: result.task.kind,
            result: result.task.result, artifact: result.task.artifact,
            ...(result.retryAt ? { reason: 'retry-later' } : {}),
          };
          const pruned = pruneSelfWorkDoc(result.doc, nowMs);
          pruned.window = { ...(pruned.window ?? {}), activeTaskId: '' };
          return pruned;
        });
        if (!settled) {
          sendJson({
            ok: false, code: 'SELF_WORK_NO_TASK',
            error: '没有正在进行的自选任务可收尾',
            hint: '先 home_subsystem(action="self-task", task="diary", at="23:30") 排一个',
          }, 409);
          return;
        }
        if (entry) appendSelfWorkLog(chDir, { atMs: nowMs, ...entry });
        // 收尾即自选时间结束（无论 done/failed/retry）：清标记，主循环恢复正常工具面。
        try { clearSelfWorkActive({ characterId }); } catch {}
        sendJson({
          ok: true,
          id: settled.id, kind: settled.kind, status: settled.status,
          attempts: settled.attempts,
          retryAt: settled.status === 'pending' ? settled.dueAt : 0,
          hint: settled.status === 'done'
            ? '记下了：做过什么、产物相对路径都写进日志，早上一起汇报'
            : settled.status === 'failed'
              ? '这次没做成，已经记失败（不重试了）；下次排新的'
              : '这次没做成，10 分钟后还可以再试一次',
        });
        return;
      }
      const result = normalizeSelfWorkTask({
        // 不新增 schema 参数：排期字段复用 changes（也兼容直接传 body.task/at 的旧调用）。
        kind: sched.task ?? sched.kind ?? body.task ?? body.kind,
        at: sched.at,
        note: sched.note ?? body.note,
        budgetMinutes: sched.budgetMinutes,
      }, selfWorkCfg, nowMs);
      if (!result.ok) { sendJson(result, 400); return; }
      const pendingCount = (() => {
        try {
          return readSelfWork(chDir, { characterId }).tasks.filter((task) => task.status === 'pending' || task.status === 'woke').length;
        } catch { return 0; }
      })();
      if (pendingCount >= SELF_WORK_LIMITS.maxQueue) {
        sendJson({
          ok: false, code: 'SELF_WORK_QUEUE_FULL',
          error: '排的活太多了',
          hint: `队列里已有 ${pendingCount} 件没做；先做完或等它们过期`,
        }, 409);
        return;
      }
      const task = result.task;
      patchSelfWork(chDir, characterId, (doc) => {
        const pruned = pruneSelfWorkDoc(doc, nowMs);
        pruned.tasks = [...pruned.tasks, task].slice(-SELF_WORK_LIMITS.maxQueue);
        return pruned;
      });
      appendSelfWorkLog(chDir, {
        atMs: nowMs, action: 'queued', id: task.id, kind: task.kind,
        dueAt: task.dueAt, budgetMinutes: task.budgetMinutes,
        ...(task.note ? { result: task.note } : {}),
      });
      sendJson({
        ok: true,
        id: task.id, kind: task.kind, dueAt: task.dueAt,
        dueAtIso: new Date(task.dueAt).toISOString(),
        budgetMinutes: task.budgetMinutes,
        hint: '到点后我会用「自选任务」醒来；睡着时不会硬叫醒。只能做白名单里的活，不对外发。',
      });
      return;
    }
    if (action === 'intent') {
      // P63-R5：自主意图——每天最多 1 件「今天想做的小事」，只写计划和提议、不直接做。
      // 不新增工具名：这是 home_subsystem 的一个动作；只有主循环能调（主人从开关页/状态读）。
      if (principal.id !== 'main') {
        sendJson({
          ok: false, code: 'INTENT_MAIN', error: '只有主循环可以记自己的自主意图',
          hint: '主人从「开关」页的自主意图小卡看/开关；QQ/手机不新增入口',
        }, 403);
        return;
      }
      const check = requireCapability(principal, 'subsystem.status');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      let cfg;
      try { cfg = normalizeIntentConfig(subsystemsConfig(getCfg()).main.intent); } catch { cfg = normalizeIntentConfig({}); }
      const intentAction = String(body.intentAction ?? body.mode ?? 'today').trim().toLowerCase();
      const nowMs = Date.now();
      if (intentAction === 'today') {
        sendJson({
          ok: true,
          enabled: cfg.enabled === true,
          intent: intentStatusSummary(readIntent(chDir, { characterId }), cfg, nowMs),
          hint: cfg.enabled === true
            ? '今天还没提就 propose 一件；已经提过就别重复，home_subsystem(action="wait")'
            : '自主意图默认关；主人打开后才会每天提一件',
        });
        return;
      }
      if (cfg.enabled !== true) {
        sendJson({
          ok: false, code: 'INTENT_DISABLED',
          error: '自主意图默认关着',
          hint: '先到「开关」页打开主循环的自主意图（subsystems.main.intent.enabled）',
        }, 403);
        return;
      }
      if (!['propose', 'accept', 'decline', 'done'].includes(intentAction)) {
        sendJson({
          ok: false, code: 'INTENT_ACTION',
          error: `不认识的意图动作：${intentAction || '（空）'}`,
          hint: '只能是 today / propose / accept / decline / done',
        }, 400);
        return;
      }
      const currentDoc = readIntent(chDir, { characterId });
      const outcome = intentAction === 'propose'
        ? proposeIntent(currentDoc, { text: body.text, config: cfg, now: nowMs })
        : intentAction === 'accept'
          ? acceptIntent(currentDoc, { now: nowMs })
          : intentAction === 'decline'
            ? declineIntent(currentDoc, { now: nowMs })
            : doneIntent(currentDoc, { now: nowMs });
      if (outcome.ok !== true) {
        const status = outcome.code === 'INTENT_ALREADY' ? 409 : 400;
        sendJson(outcome, status);
        return;
      }
      const saved = patchIntent(chDir, characterId, () => outcome.doc);
      appendSubsystemAudit(chDir, {
        action: `intent-${intentAction}`, by: 'main',
        status: String(saved.status || ''), chars: String(saved.text || '').length,
      });
      const summary = intentStatusSummary(saved, cfg, nowMs);
      sendJson({
        ok: true,
        intent: summary,
        hint: intentAction === 'propose'
          ? '只写计划和提议，不直接做；等主人点头。现在 home_subsystem(action="wait")'
          : intentAction === 'done'
            ? '记下了：今天这件做完了'
            : '记下了；今天不再提新的',
      });
      return;
    }
    if (action === 'takeover') {
      if (principal.id !== 'main') {
        sendJson({ ok: false, code: 'SUBSYSTEM_TAKEOVER_MAIN', error: '只有主循环可以改主人私聊接管状态' }, 403);
        return;
      }
      const check = requireCapability(principal, 'subsystem.takeover');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const key = String(body.key ?? '').trim();
      if (!/^private:.+/.test(key)) {
        sendJson({ ok: false, code: 'SUBSYSTEM_TAKEOVER_KEY', error: 'takeover 需要 key=private:<QQ号>' }, 400);
        return;
      }
      if (typeof body.active !== 'boolean') {
        sendJson({ ok: false, code: 'SUBSYSTEM_TAKEOVER_ACTIVE', error: 'takeover 需要 active=true/false' }, 400);
        return;
      }
      if (!stateDir) {
        sendJson({ ok: false, code: 'SUBSYSTEM_TAKEOVER_STATE', error: '桥接状态目录不可用，接管状态没法保存' }, 503);
        return;
      }
      const result = setRelayTakeover(stateDir, {
        platform: 'qq', key, active: body.active,
        reason: String(body.reason ?? '').slice(0, 80),
        by: 'main', characterId,
      });
      if (!result.ok) { sendJson(result, 500); return; }
      appendSubsystemAudit(chDir, { action: 'takeover', by: 'main', key, active: body.active });
      sendJson({
        ok: true, key, active: body.active, relay: result.entry,
        hint: body.active
          ? '下一条主人私聊会重新把要拍板的问题交给你；简单话仍由 QQ 自己回。'
          : '这段 QQ 不再主动问你；主人说“问主循环”时仍可以临时问一次。',
      });
      return;
    }
    if (action === 'request-change') {
      const kind = String(body.kind ?? '').trim();
      const capability = kind === 'card'
        ? 'card.request'
        : kind === 'subsystem'
          ? 'subsystem.request'
          : kind === 'work'
            ? 'work.request'
            : 'inner.request';
      const check = requireCapability(principal, capability);
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      let changes = body.changes ?? {};
      if (kind === 'subsystem') {
        const target = String(changes?.target ?? '').trim();
        const nextAction = String(changes?.action ?? '').trim();
        if (!SUBSYSTEM_IDS.includes(target) || !['start', 'stop'].includes(nextAction)) {
          sendJson({
            ok: false, code: 'SUBSYSTEM_REQUEST_SHAPE',
            error: `subsystem 请求需要 changes={target:${SUBSYSTEM_IDS.join('|')}, action:start|stop}`,
          }, 400);
          return;
        }
        changes = { target, action: nextAction };
      } else if (kind === 'work') {
        const goal = String(changes?.goal ?? '').trim();
        if (!goal) {
          sendJson({ ok: false, code: 'WORK_REQUEST_GOAL', error: 'work 请求需要 changes.goal' }, 400);
          return;
        }
        const taskCode = String(changes?.taskCode ?? '').trim();
        if (!taskCode) {
          sendJson({ ok: false, code: 'WORK_REQUEST_TASKCODE', error: 'work 请求需要主人给的任务代号 changes.taskCode（只做任务文件夹名，不是验证码）' }, 400);
          return;
        }
        changes = {
          taskCode: taskCode.slice(0, 40),
          goal: goal.slice(0, 2000),
          constraints: String(changes?.constraints ?? '').slice(0, 2000),
          files: Array.isArray(changes?.files) ? changes.files.slice(0, 100) : [],
          risk: ['R0', 'R1', 'R2', 'R3'].includes(changes?.risk) ? changes.risk : 'R1',
          effort: ['low', 'high', 'max'].includes(changes?.effort) ? changes.effort : 'low',
          outside: changes?.outside === true,
          rollback: String(changes?.rollback ?? '').slice(0, 4000),
          verify: Array.isArray(changes?.verify) ? changes.verify.slice(0, 50) : [],
        };
      }
      const result = addInnerRequest(chDir, {
        from: principal.id,
        kind,
        changes,
        reason: body.reason,
      });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      appendSubsystemAudit(chDir, { action: 'request-change', by: principal.id, kind, requestId: result.request.id });
      const requestedWaitMs = clampRequestWaitMs(body.waitMs);
      const finalRequest = await waitRequestResolution(chDir, result.request.id, requestedWaitMs);
      const resolved = Boolean(finalRequest && finalRequest.status !== 'pending');
      const busy = !resolved && requestedWaitMs > 0;
      if (busy && principal.id === 'qq' && typeof notifyOwner === 'function') {
        try {
          const notice = `【主循环暂时连不上】QQ 提交的 ${kind} 请求等了 ${Math.round(requestedWaitMs / 1000)} 秒没回应；我稍后再试。`;
          Promise.resolve(notifyOwner(notice)).catch(() => {});
        } catch {}
      }
      sendJson({
        ok: true,
        request: finalRequest ?? result.request,
        requested: true,
        resolved,
        ...(busy ? { code: 'MAIN_BUSY', retryAfterMs: 5000 } : {}),
        hint: resolved
          ? `主循环已 ${finalRequest.status === 'applied' ? '应用' : '拒绝'}：${finalRequest.note || '无备注'}`
          : busy
            ? '主循环 5 秒内没回应；请求已保留，稍后再试，不要重复刷'
            : '已提交给主循环；等待超时，主循环稍后会处理',
      });
      return;
    }
    if (action === 'list-requests') {
      const check = requireCapability(principal, 'inner.request.read');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      sendJson({ ok: true, ...readInnerRequests(chDir, { status: body.status || 'pending' }) });
      return;
    }
    if (action === 'resolve-request') {
      const check = requireCapability(principal, 'inner.request.resolve');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const result = resolveInnerRequest(chDir, body.requestId, { status: body.status, by: principal.id, note: body.note });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      appendSubsystemAudit(chDir, { action: 'resolve-request', by: principal.id, requestId: body.requestId, status: result.request.status });
      sendJson({ ok: true, request: result.request });
      return;
    }
    if (action === 'handoff') {
      // P39：主循环/QQ/微信/B站/画画都能请求“自己这一段”的交接；工作不参与。
      if (!['main', 'qq', 'wechat', 'bili', 'paint'].includes(principal.id)) {
        sendJson({ ok: false, code: 'SUBSYSTEM_HANDOFF_SCOPE', error: '只有常驻子系统可以请求交接' }, 403);
        return;
      }
      const check = requireCapability(principal, 'subsystem.handoff');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const target = principal.id;
      const key = (target === 'qq' || target === 'wechat') ? String(principal.key ?? '').trim() : '';
      if (target === 'qq' && !parseSessionKey(key)) {
        sendJson({ ok: false, code: 'SUBSYSTEM_HANDOFF_KEY', error: 'QQ 交接缺少会话 key', hint: '只能在当前群/私聊里请求交接' }, 400);
        return;
      }
      // P73-S5：微信交接按会话分槽（wechat|<完整会话 key>）；wechat 角色令牌是角色级的，key 由调用方传的当前会话 key 校验。
      if (target === 'wechat') {
        const rawWechatKey = String(body.key ?? body.wakeKey ?? '').trim();
        if (!parseWechatKey(rawWechatKey)) {
          sendJson({ ok: false, code: 'SUBSYSTEM_HANDOFF_KEY', error: '微信交接缺少合法会话 key', hint: '传当前会话 key：wechat:<账号>:<private|group>:<对象>' }, 400);
          return;
        }
        const summaryRaw = String(body.summary ?? '').trim().slice(0, 1200);
        if (!summaryRaw) { sendJson({ ok: false, code: 'SUBSYSTEM_HANDOFF_SUMMARY', error: '交接至少写一句：上一段在做什么 / 卡在哪 / 下一步' }, 400); return; }
        const doc = patchDesiredHandoff(chDir, { target: 'wechat', key: rawWechatKey, summary: summaryRaw, by: principal.id, note: body.note });
        appendSubsystemAudit(chDir, { action: 'desired-handoff', by: principal.id, target: 'wechat', key: rawWechatKey.slice(0, 80), summaryChars: summaryRaw.length });
        sendJson({ ok: true, queued: true, handoff: readDesiredHandoff(chDir, { target: 'wechat', key: rawWechatKey }), hint: '桥接微信运行时会在下一次安全点换新会话；新会话开头会带这段交接' });
        return;
      }
      const summary = String(body.summary ?? '').trim().slice(0, 1200);
      if (!summary) {
        sendJson({
          ok: false, code: 'SUBSYSTEM_HANDOFF_SUMMARY',
          error: '交接至少写一句：上一段在做什么 / 卡在哪 / 下一步',
        }, 400);
        return;
      }
      const doc = patchDesiredHandoff(chDir, { target, key, summary, by: principal.id, note: body.note });
      appendSubsystemAudit(chDir, {
        action: 'desired-handoff', by: principal.id, target, key: key ? key.slice(0, 80) : '', summaryChars: summary.length,
      });
      sendJson({
        ok: true, queued: true, handoff: readDesiredHandoff(chDir, { target, key }),
        hint: '宿主/桥接会在下一次安全点换新会话；新会话开头会带这段交接',
      });
      return;
    }
    if (action === 'reclaim') {
      // P54-R2：回收「有结果但没人回写」的僵尸单。和宿主 tick 调的是同一个纯函数；
      // body {commandId?, dryRun?}；dryRun 只回 reclaimable，不写命令表。
      const check = requireCapability(principal, 'command.update');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const commandId = String(body.commandId ?? body.id ?? '').trim();
      const cfg = getCfg();
      let command = null;
      if (commandId) {
        command = listCommands(chDir).find((item) => item.id === commandId) ?? null;
        if (!command) { sendJson({ ok: false, code: 'COMMAND_NOT_FOUND', error: '命令不存在' }, 404); return; }
        if (command.reclaimedAt) {
          sendJson({
            ok: false, code: 'COMMAND_ALREADY_RECLAIMED',
            error: `命令已经回收过（${String(command.reclaimedAt).slice(0, 19)}）`,
            hint: '回收是幂等的：同一张单只收一次，不用再点',
          }, 409);
          return;
        }
      }
      // 权限口径：主循环/主人可以整批；其它身份只能点名回收自己 target 的单。
      if (principal.id !== 'main' && principal.id !== 'owner') {
        if (!command) {
          sendJson({ ok: false, code: 'COMMAND_RECLAIM_SCOPE', error: '只有主循环/主人能整批回收；其它身份要指定 commandId' }, 403);
          return;
        }
        if (command.target !== principal.id) {
          sendJson({ ok: false, code: 'COMMAND_RECLAIM_SCOPE', error: `${principal.id} 只能回收 target=${principal.id} 的命令` }, 403);
          return;
        }
      }
      const dryRun = body.dryRun === true;
      const result = reclaimStaleRunning(chDir, {
        now: Date.now(),
        ids: commandId ? [commandId] : null,
        apply: dryRun !== true,
        config: cfg,
        // 手动入口也算「主人侧动作」：reclaimedBy 只分 auto / owner 两种。
        by: 'owner',
      });
      if (result.ok !== true) { sendJson(result, result.status || 500); return; }
      let updated = null;
      if (commandId) updated = listCommands(chDir).find((item) => item.id === commandId) ?? null;
      const reason = commandId && result.reclaimed === 0
        ? reclaimDecision(command, { now: Date.now(), config: cfg }).reason
        : '';
      sendJson({
        ok: true,
        reclaimed: result.reclaimed,
        ids: result.ids,
        reclaimable: result.reclaimable,
        skipped: result.skipped,
        scanned: result.scanned,
        dryRun: result.dryRun,
        ...(updated ? { command: commandSummary(updated) } : {}),
        ...(reason ? { reason } : {}),
        hint: result.reclaimed > 0
          ? '已回收：状态推进到 done，result/summary 原样保留'
          : reason === 'empty-result'
            ? '这张单还没有结果，不动（可能真在跑）'
            : '还没到回收阈值；等空闲够了再收',
      });
      return;
    }
    if (action === 'recover-turn') {
      // P54-R2：手动「收一下」卡住的回合。判定用与宿主同一份纯函数；真正的 steer/cancel
      // 由宿主在 2 秒节拍里执行（桥接没有主循环会话的投递权）。
      const check = requireCapability(principal, 'subsystem.stop');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const mode = String(body.mode ?? '').trim();
      if (mode !== 'safe' && mode !== 'restart') {
        sendJson({ ok: false, code: 'TURN_RECOVER_MODE', error: 'mode 必须是 safe 或 restart', hint: 'safe=发一次提醒；restart=停当前回合重开（会话与消息保留）' }, 400);
        return;
      }
      const state = readSubsystemState(chDir, characterId);
      const now = Date.now();
      if (turnRecoverRequestValid(state.mainRecoverRequest, { now })) {
        sendJson({
          ok: false, code: 'TURN_RECOVER_BUSY',
          error: '上一次恢复请求还在排队（宿主没执行完）',
          hint: '等 10 秒再看；别连点',
        }, 409);
        return;
      }
      const kernel = normalizeKernelState(state.kernel);
      const kc = normalizeKernelConfig(getCfg()?.kernel);
      const waitingSince = Number(state.mainWaitingSince) || 0;
      // 桥接看不到 runtime.main.turn.active，用内核状态反推：在 wait / phase=running /
      // turnStartedAt>0 都说明回合还在跑。
      const turnActive = waitingSince > 0 || String(kernel.phase) === 'running' || Number(kernel.turnStartedAt) > 0;
      const decision = decideTurnStuck({
        turnActive,
        waiting: waitingSince > 0,
        waitingSince,
        waitTimeoutMs: Number(state.mainWaitTimeoutMs) || WAIT_TIMEOUT_FALLBACK_MS,
        lastProgressAt: kernel.lastProgressAt,
        turnStartedAt: 0,
        kernelTurnStartedAt: kernel.turnStartedAt,
        stuckTurnMs: kc.stuckTurnMs,
        now,
      });
      if (decision.stuck !== true) {
        sendJson({
          ok: false, code: 'TURN_NOT_STUCK',
          error: '当前回合没卡住，不需要恢复',
          idleMs: decision.idleMs,
          thresholdMs: decision.thresholdMs,
          hint: decision.waiting ? '正在 wait，等它自己超时返回' : '回合还在推进；真卡住会在阈值后提示',
        }, 409);
        return;
      }
      const plan = planTurnRecovery({
        stuck: true,
        now,
        stuckEpisodeAt: kernel.stuckEpisodeAt,
        autoSteerStuck: kc.autoSteerStuck === true,
        autoRestartStuck: kc.autoRestartStuck === true,
        stuckRecoverMs: kc.stuckRecoverMs,
        manualMode: mode,
      });
      if (plan.action === 'busy') {
        sendJson({
          ok: false, code: 'TURN_RECOVER_BUSY',
          error: '这一回合已经安全恢复过一次',
          hint: '再等一会儿；还不动就用 mode=restart 停当前回合重开',
        }, 409);
        return;
      }
      patchSubsystemState(chDir, characterId, (next) => {
        next.mainRecoverRequest = { mode, at: now, by: principal.id };
        return next;
      });
      appendSubsystemAudit(chDir, {
        action: 'turn-recover-request', by: principal.id, mode,
        idleMs: decision.idleMs, thresholdMs: decision.thresholdMs, waiting: decision.waiting,
      });
      sendJson({
        ok: true, queued: true, mode,
        idleMs: decision.idleMs, thresholdMs: decision.thresholdMs, waiting: decision.waiting,
        hint: mode === 'restart'
          ? '宿主会在 2 秒内停当前回合、起新回合；会话与消息都保留'
          : '宿主会在 2 秒内发一次「先收一下」提醒；不会 kill 进程',
      });
      return;
    }
    if (action === 'start' || action === 'stop') {
      const target = String(body.target ?? '').trim();
      if (!SUBSYSTEM_IDS.includes(target)) {
        sendJson({ ok: false, code: 'SUBSYSTEM_TARGET', error: `target 必须是 ${SUBSYSTEM_IDS.join(' / ')}` }, 400);
        return;
      }
      const check = requireCapability(principal, action === 'start' ? 'subsystem.start' : 'subsystem.stop');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      // P58-R13：QQ/B站 只有前台角色能启停（控制台走宿主路由，不受这里限制）。
      const fgGate = foregroundGate(principal, characterId, target);
      if (fgGate) { sendJson(fgGate, fgGate.status); return; }
      // P45：三态是唯一闸门。off 绝对（即使旧 enabled=true 也不启动）；
      // ondemand 允许返回 queued，真正的调度由 supervisor 在“有已派单命令”时拉起。
      const startDecision = action === 'start'
        ? subsystemStartDecision(getCfg(), target)
        : { ok: true, mode: subsystemsConfig(getCfg())[target]?.mode ?? 'off' };
      if (!startDecision.ok) {
        sendJson({ ok: false, ...startDecision, hint: '先让主人在「开关」页把这个子系统切到按需/常开' }, 409);
        return;
      }
      // P65-R18-fix50：B站调度器已在跑时，start 直接返回现有会话，不再写 desired。
      // 否则宿主会按同一个固定 sessionId 再建一个会话（DSH 加随机后缀，变成 ...-hmxgahhwp 空壳）。
      if (action === 'start' && target === 'bili') {
        const live = readSubsystemState(chDir, characterId);
        if (live?.bili?.running === true && live?.sessions?.bili
          && Date.now() - Number(live.bili.updatedAt || 0) < 15_000) {
          sendJson({
            ok: true, target, action, running: true,
            sessionId: String(live.sessions.bili),
            note: 'B站已在运行，复用现有会话（不新建）',
          });
          return;
        }
      }
      const desired = patchDesired(chDir, target, { desired: action === 'start', by: principal.id, note: body.note });
      appendSubsystemAudit(chDir, { action: 'desired', by: principal.id, target, desired: action === 'start' });
      sendJson({
        ok: true, target, desired: desired.targets[target], mode: startDecision.mode,
        autostart: action === 'start' && startDecision.autostart === true,
        note: '宿主会在下一次对状态时应用',
      });
      return;
    }
    sendJson({ ok: false, code: 'SUBSYSTEM_ACTION', error: `未知 action：${action}`, hint: '支持 status / request-change / list-requests / resolve-request / start / stop / wait / set-rhythm / handoff / takeover / sleep / alarm-* / self-task / intent / reclaim / recover-turn（set-heartbeat 已退役）' }, 400);
  }

  function targetAllowed(principal, target) {
    const t = String(target ?? '').trim();
    if (!t) return true;
    if (principal?.id === 'main' || principal?.id === 'owner') return true;
    if (principal?.id === 'qq') return t !== 'work';
    if (principal?.id === 'bili') return t !== 'work';
    if (principal?.id === 'work') return t === 'work' || t === 'main';
    return false;
  }

  // QQ/B站 不是命令发起者：只能回写「目标是自己、已经 running」的命令结果。
  // 这条规则不能只靠 MCP 工具文案；路由层必须拒绝，否则模型可以绕过提示词。
  const RESULT_ONLY_IDS = new Set(['qq', 'bili']);
  const RESULT_ONLY_FIELDS = new Set(['state', 'result', 'note']);
  const RESULT_ONLY_STATES = new Set(['done', 'failed']);

  /**
   * QQ/B站 的回写契约（2026-12-03 P47-fix1）：
   * - running：可以只写 result（先保存，状态不变），也可以一次写 state+result；
   * - done/failed：只允许补一次空 result；已有结果不能再覆盖，也不能改回 running；
   * - draft/planned 等：不能写结果。
   *
   * 为什么要放宽：旧契约要求 running + state(done/failed) 同时到，模型很自然拆成
   * 「先 done、再补 result」或「先 result、再 done」，两步都被拒，最后出现 done 但 result 空。
   */
  function resultOnlyUpdateError(principal, chDir, id, patch) {
    if (!RESULT_ONLY_IDS.has(principal?.id)) return null;
    const commandId = String(id ?? '').trim();
    const command = listCommands(chDir).find((item) => item.id === commandId);
    if (!command) return { status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
    if (command.target !== principal.id) {
      return {
        status: 403,
        code: 'COMMAND_RESULT_TARGET',
        error: `${principal.id} 只能回写 target=${principal.id} 的命令结果`,
        hint: 'QQ 写 QQ 命令，B站 写 B站 命令；主循环/工作负责创建和推进',
      };
    }
    const finished = command.state === 'done' || command.state === 'failed';
    if (command.state !== 'running' && !finished) {
      return {
        status: 409,
        code: 'COMMAND_RESULT_STATE',
        error: `命令当前是 ${command.state}，QQ/B站只能回写 running 或已完成（done/failed）命令的结果`,
        hint: '等命令进入 running 后再写 result + done/failed',
      };
    }
    const safePatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const keys = Object.keys(safePatch);
    const illegal = keys.filter((key) => !RESULT_ONLY_FIELDS.has(key));
    if (illegal.length) {
      return {
        status: 403,
        code: 'COMMAND_RESULT_FIELDS',
        error: `QQ/B站 不能修改这些命令字段：${illegal.join(', ')}`,
        hint: '只能提交 state=done/failed、result、note',
      };
    }
    const hasState = Object.prototype.hasOwnProperty.call(safePatch, 'state');
    const hasResult = Object.prototype.hasOwnProperty.call(safePatch, 'result');
    const state = String(safePatch.state ?? '').trim();
    if (command.state === 'running') {
      if (hasState && !RESULT_ONLY_STATES.has(state)) {
        return {
          status: 409,
          code: 'COMMAND_RESULT_STATE',
          error: `running 命令只能写 done 或 failed，不能写 ${state || '(空)'}`,
          hint: '先只写 result（命令保持 running），再写 state=done；或一次写 state+result',
        };
      }
      return null;
    }
    // 已经 done/failed：允许补一次空结果，不允许改状态/覆盖已有结果。
    if (hasState) {
      return {
        status: 409,
        code: 'COMMAND_RESULT_STATE',
        error: `命令已经是 ${command.state}，不能再改状态（包括改回 running）`,
        hint: '结果空的话只提交 result（不要带 state）；已有结果不能再改',
      };
    }
    if (hasResult && !isEmptyResult(command.result)) {
      return {
        status: 409,
        code: 'COMMAND_RESULT_FROZEN',
        error: '命令已有结果，不能覆盖',
        hint: '已完成命令的结果是回执，不允许事后改写；需要更正请让主循环/主人处理',
      };
    }
    return null;
  }

  async function command(req, res, url, sendJson) {
    const ctx = await prepare(req, url, sendJson);
    if (!ctx) return;
    const { principal, body, chDir, characterId } = ctx;
    if (req.method === 'GET') {
      const check = requireCapability(principal, 'subsystem.status');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const stateFilter = String(url.searchParams.get('state') ?? '').trim();
      const targetFilter = String(url.searchParams.get('target') ?? '').trim();
      const rawDetail = url.searchParams.get('detail');
      const configFull = (() => { try { return getCfg()?.context?.toolResultDetail === 'full'; } catch { return false; } })();
      const detail = configFull || ['1', 'true', 'yes'].includes(String(rawDetail ?? '').toLowerCase());
      const limit = commandListLimit(url.searchParams.get('limit'), detail ? 50 : 20);
      sendJson({
        ok: true,
        now: formatLocal(Date.now(), resolveTimezone(getCfg())),
        principal: { id: principal.id, kind: principal.kind },
        commands: commandRows(chDir, { state: stateFilter, target: targetFilter }).slice(0, limit),
        commandCounts: commandCounts(chDir),
        ...(detail ? { detail: true } : {}),
      });
      return;
    }
    const action = String(body.action || 'list').trim();
    if (action === 'list') {
      const configFull = (() => { try { return getCfg()?.context?.toolResultDetail === 'full'; } catch { return false; } })();
      const detail = configFull || body.detail === true || ['1', 'true', 'yes'].includes(String(body.detail ?? '').toLowerCase());
      const limit = commandListLimit(body.limit, detail ? 50 : 20);
      sendJson({
        ok: true,
        now: formatLocal(Date.now(), resolveTimezone(getCfg())),
        commands: commandRows(chDir, { state: body.state, target: body.target }).slice(0, limit),
        commandCounts: commandCounts(chDir),
        ...(detail ? { detail: true } : {}),
      });
      return;
    }
    if (action === 'create') {
      if (RESULT_ONLY_IDS.has(principal.id)) {
        sendJson({
          ok: false,
          code: 'COMMAND_RESULT_ONLY',
          error: `${principal.id} 只能回写 running 命令的结果，不能创建命令草稿`,
          hint: '需要推进工作请让主循环 home_command(create)；QQ/B站 只回写自己命令的 result + done/failed',
        }, 403);
        return;
      }
      const check = requireCapability(principal, 'command.create');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const payload = { ...(body.command ?? body) };
      if (!targetAllowed(principal, payload.target)) {
        sendJson({ ok: false, code: 'COMMAND_TARGET_FORBIDDEN', error: `${principal.id} 不能创建 target=${payload.target} 的命令`, hint: 'QQ/B站 不能直接建工作命令；工作不能直接建 QQ/B站 命令' }, 403);
        return;
      }
      // P58-R13：非前台角色不能派 QQ/B站 单（只拦这两类）。
      const fgGate = foregroundGate(principal, characterId, payload.target);
      if (fgGate) { sendJson(fgGate, fgGate.status); return; }
      if (String(payload.target ?? '').trim() === 'qq') {
        const qqPayload = payload.payload && typeof payload.payload === 'object' && !Array.isArray(payload.payload)
          ? { ...payload.payload }
          : {};
        let key = String(qqPayload.key ?? qqPayload.conversation ?? '').trim();
        if (!key && payload.refCommand) {
          const ref = listCommands(chDir).find((item) => item.id === String(payload.refCommand).trim());
          key = String(ref?.payload?.key ?? ref?.payload?.conversation ?? '').trim();
        }
        if (!parseSessionKey(key)) {
          sendJson({
            ok: false, code: 'COMMAND_QQ_KEY',
            error: 'target=qq 的命令必须带 payload.key（group:<群号> 或 private:<QQ>）',
            hint: '从来源 QQ ask 的 payload.key/context.key 抄；没有 key 时不要建 QQ 命令，先取消或等来源会话',
          }, 400);
          return;
        }
        qqPayload.key = key;
        payload.payload = qqPayload;
      }
      const result = createCommand(chDir, payload, { by: principal.id, characterId });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      appendSubsystemAudit(chDir, { action: 'command-create', by: principal.id, commandId: result.command.id, target: result.command.target });
      sendJson(commandReceipt(result.command));
      return;
    }
    if (action === 'update') {
      const check = requireCapability(principal, 'command.update');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const patch = body.command ?? body.patch ?? {};
      if (patch.target !== undefined && !targetAllowed(principal, patch.target)) {
        sendJson({ ok: false, code: 'COMMAND_TARGET_FORBIDDEN', error: `${principal.id} 不能把命令改成 target=${patch.target}`, hint: 'QQ/B站 不能直接把命令改成工作；工作不能直接改成 QQ/B站' }, 403);
        return;
      }
      const resultOnly = resultOnlyUpdateError(principal, chDir, body.id, patch);
      if (resultOnly) { sendJson(resultOnly, resultOnly.status || 403); return; }
      const result = updateCommand(chDir, body.id, patch, { by: principal.id, note: body.note });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      appendSubsystemAudit(chDir, { action: 'command-update', by: principal.id, commandId: result.command.id, state: result.command.state });
      sendJson(commandReceipt(result.command));
      return;
    }
    if (action === 'cancel') {
      const check = requireCapability(principal, 'command.cancel');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const result = cancelCommand(chDir, body.id, { by: principal.id, note: body.note });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      appendSubsystemAudit(chDir, { action: 'command-cancel', by: principal.id, commandId: result.command.id });
      sendJson(commandReceipt(result.command));
      return;
    }
    if (action === 'approve-plan') {
      const check = requireCapability(principal, 'command.approve');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const result = approveCommand(chDir, body.id, body.code, { by: principal.id, note: body.note });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      try {
        const used = listOwnerCodes(chDir).find((item) => item.kind === 'plan' && item.code === String(body.code ?? '').replace(/\D/g, ''));
        if (used) consumeOwnerCode(chDir, used.id);
      } catch {}
      appendSubsystemAudit(chDir, { action: 'command-approve', by: principal.id, commandId: result.command.id });
      sendJson(commandReceipt(result.command));
      return;
    }
    if (action === 'review') {
      const check = requireCapability(principal, 'command.update');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const result = reviewCommand(chDir, body.id, {
        ok: body.ok !== false,
        reasons: body.reasons,
        by: principal.id,
        note: body.note,
      });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      appendSubsystemAudit(chDir, { action: 'command-review', by: principal.id, commandId: result.command.id, ok: result.command.review?.ok === true });
      sendJson(commandReceipt(result.command));
      return;
    }
    if (action === 'dispatch') {
      const check = requireCapability(principal, 'command.create');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const result = dispatchCommand(chDir, body.id, { by: principal.id, note: body.note });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      appendSubsystemAudit(chDir, { action: 'command-dispatch', by: principal.id, commandId: result.command.id, target: result.command.target });
      sendJson(commandReceipt(result.command));
      return;
    }
    if (action === 'approve-danger') {
      const check = requireCapability(principal, 'command.approve');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const result = approveDanger(chDir, body.id, body.code, {
        by: principal.id, ownerPresent: body.ownerPresent === true, note: body.note,
      });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      appendSubsystemAudit(chDir, { action: 'command-approve-danger', by: principal.id, commandId: result.command.id });
      sendJson(commandReceipt(result.command));
      return;
    }
    if (action === 'approve-gate' || action === 'gate') {
      const capability = action === 'gate' ? 'command.update' : 'command.approve';
      const check = requireCapability(principal, capability);
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const result = action === 'gate'
        ? requestGate(chDir, body.id, { gateId: body.gateId, label: body.label, by: principal.id })
        : approveGate(chDir, body.id, body.gateId, {
          by: principal.id, approve: body.approve !== false, note: body.note,
        });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      appendSubsystemAudit(chDir, {
        action: action === 'gate' ? 'command-gate-request' : 'command-gate-approve',
        by: principal.id, commandId: result.command.id, gateId: body.gateId,
      });
      sendJson({ ok: true, command: commandSummary(result.command), gate: result.gate || null, changed: true });
      return;
    }
    if (action === 'ask') {
      const check = requireCapability(principal, 'command.ask');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const question = String(body.question ?? body.goal ?? '').trim();
      if (!question) { sendJson({ ok: false, code: 'COMMAND_ASK_QUESTION', error: 'ask 需要 question' }, 400); return; }
      const context = body.context && typeof body.context === 'object' && !Array.isArray(body.context)
        ? body.context
        : null;
      const payload = context
        ? { ...context, takeover: context.takeover === true || context.kind === 'takeover' }
        : null;
      const created = createCommand(chDir, {
        target: 'main', kind: 'ask', goal: question, question,
        refCommand: String(body.refCommand ?? '').slice(0, 80),
        ...(payload ? { payload } : {}),
      }, { by: principal.id, characterId });
      if (!created.ok) { sendJson(created, created.status || 400); return; }
      const dispatched = dispatchCommand(chDir, created.command.id, { by: principal.id, note: 'ask dispatched' });
      if (!dispatched.ok) {
        cancelCommand(chDir, created.command.id, { by: principal.id, note: 'ask dispatch failed' });
        sendJson(dispatched, dispatched.status || 400);
        return;
      }
      appendSubsystemAudit(chDir, { action: 'command-ask', by: principal.id, commandId: created.command.id });
      // P52-R5：记“本轮问过主循环”，QQ 承诺收尾检查用它判断是否已上报。
      try {
        const askKey = String(payload?.key ?? body.key ?? context?.key ?? '').trim().slice(0, 80);
        patchSubsystemState(chDir, characterId, (state) => {
          state.lastAskAt = Date.now();
          state.lastAskKey = askKey;
          return state;
        });
      } catch {}
      sendJson({ ok: true, command: dispatched.command });
      return;
    }
    if (action === 'answer') {
      const check = requireCapability(principal, 'command.approve');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const takeover = typeof body.takeover === 'boolean' ? body.takeover : undefined;
      const result = answerCommand(chDir, body.id, {
        answer: body.answer, by: principal.id, note: body.note, takeover,
      });
      if (!result.ok) { sendJson(result, result.status || 400); return; }
      const key = String(result.command?.payload?.key ?? '').trim();
      const isRelay = isRelayAskCommand(result.command);
      if (isRelay && key && stateDir && takeover !== undefined) {
        const state = setRelayTakeover(stateDir, {
          platform: 'qq', key, active: takeover,
          reason: takeover ? 'main-continue' : 'main-exit',
          by: 'main', characterId,
        });
        if (!state.ok) log(`[relay] 回答后写接管状态失败 ${key}：${state.error || state.code}`);
      }
      appendSubsystemAudit(chDir, {
        action: 'command-answer', by: principal.id, commandId: result.command.id,
        ...(isRelay ? { relayKey: key, takeover: takeover === undefined ? 'keep' : takeover } : {}),
      });
      sendJson(commandReceipt(result.command, { answer: String(result.command?.answer ?? body.answer ?? '') }));
      return;
    }
    if (action === 'status') {
      const check = requireCapability(principal, 'subsystem.status');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      const command = listCommands(chDir).find((item) => item.id === String(body.id ?? '').trim()) ?? null;
      if (!command) { sendJson({ ok: false, code: 'COMMAND_NOT_FOUND', error: '命令不存在' }, 404); return; }
      sendJson({ ok: true, command, now: formatLocal(Date.now(), resolveTimezone(getCfg())) });
      return;
    }
    if (action === 'wait') {
      const check = requireCapability(principal, 'subsystem.status');
      if (!check.ok) { sendJson(check, check.status || 403); return; }
      if (principal.id === 'work') { sendJson({ ok: false, code: 'COMMAND_WAIT_WORK', error: '工作子系统不等待；按事件执行完就回写' }, 403); return; }
      const commandId = String(body.id ?? '').trim();
      const command = listCommands(chDir).find((item) => item.id === commandId) ?? null;
      if (!command) { sendJson({ ok: false, code: 'COMMAND_NOT_FOUND', error: '命令不存在' }, 404); return; }
      const timeoutMs = Math.max(1000, Math.min(300_000, Number(body.timeoutMs) || 30_000));
      const startedAt = Date.now();
      const beforeState = command.state;
      const seenAskIds = new Set();
      const seenConsoleIds = new Set();
      try { for (const item of (readConsoleInbox(chDir).items || [])) if (item?.id) seenConsoleIds.add(item.id); } catch {}
      while (true) {
        const latest = listCommands(chDir).find((item) => item.id === commandId) ?? null;
        if (!latest) { sendJson({ ok: false, code: 'COMMAND_NOT_FOUND', error: '命令不存在' }, 404); return; }
        // P65-R18-fix56：主循环在等命令时，主人刚说话也必须立刻返回，不能把话挡到命令超时。
        // 消息本身已经由控制台服务注入主循环的下一步；这里只负责把长等打断。
        if (principal.id === 'main') {
          try {
            const fresh = (readConsoleInbox(chDir).items || []).filter((item) => item?.id && !seenConsoleIds.has(item.id));
            if (fresh.length) {
              for (const item of fresh) seenConsoleIds.add(item.id);
              sendJson({
                ok: true,
                event: 'owner-speaking',
                waitedMs: Date.now() - startedAt,
                hint: '主人刚说话：先回主人，再继续；等命令请用 home_subsystem(wait)，不要用 home_command(wait) 长等。',
              });
              return;
            }
          } catch {}
        }
        // P65-R18-fix54：等某个 id 时，也把新发给“等待方自己”的 ask 返回，避免
        // 主循环等 0218、B站等 0219 的循环等待（死锁）。
        const pendingAsk = listCommands(chDir).find((item) => item.id !== commandId
          && item.target === principal.id
          && item.kind === 'ask'
          && item.state === 'planned'
          && !seenAskIds.has(item.id)) ?? null;
        if (pendingAsk) {
          seenAskIds.add(pendingAsk.id);
          sendJson({
            ok: true,
            command: pendingAsk,
            ask: true,
            waitedMs: Date.now() - startedAt,
            hint: `有新的 ask（${pendingAsk.id}）等你回答：${String(pendingAsk.question || '').slice(0, 200)}；先 answer，再继续等 ${commandId}`,
          });
          return;
        }
        if (latest.state !== beforeState || latest.answer) {
          sendJson({ ok: true, command: latest, waitedMs: Date.now() - startedAt });
          return;
        }
        if (isRelayAskCommand(latest)) {
          const deadline = relayAskDeadline(latest.createdAt);
          const remaining = relayRemainingMs(latest.createdAt);
          if (deadline > 0 && (remaining <= 0 || Date.now() >= deadline)) {
            sendJson(expireRelayAsk(chDir, latest));
            return;
          }
          const budget = remaining > 0 ? Math.min(timeoutMs, remaining) : timeoutMs;
          if (Date.now() - startedAt >= budget) {
            sendJson({
              ok: true, command: latest, timeout: true, waitedMs: Date.now() - startedAt,
              ...(remaining > 0 ? { relayRemainingMs: remaining } : {}),
              hint: remaining > 0
                ? `还没回；这条最多再等约 ${Math.ceil(remaining / 1000)} 秒，没回就告诉主人“${RELAY_UNREACHABLE_TEXT}”并自己回`
                : `还没回；先告诉主人“${RELAY_UNREACHABLE_TEXT}”，再自己回`,
            });
            return;
          }
        } else if (Date.now() - startedAt >= timeoutMs) {
          sendJson({ ok: true, command: latest, timeout: true, waitedMs: Date.now() - startedAt, hint: '命令状态还没变；继续等或先做别的' });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    sendJson({ ok: false, code: 'COMMAND_ACTION', error: `未知 action：${action}`, hint: '支持 list / create / update / cancel / review / approve-plan / dispatch / approve-danger / gate / approve-gate / ask / answer / status / wait' }, 400);
  }

  /**
   * 内部派单：宿主 supervisor 把 target=qq 的 planned 命令交给桥接，
   * 桥接把它投进对应 QQ 会话并标记 running。控制台令牌由外层 console-server 校验。
   */
  async function dispatch(req, res, url, sendJson) {
    const chDir = currentCharacterDir();
    if (!chDir) { sendJson({ ok: false, code: 'DISPATCH_NO_CHARACTER', error: '还没有当前角色' }, 409); return; }
    let body;
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    } catch {
      sendJson({ ok: false, code: 'DISPATCH_JSON', error: '请求体不是合法 JSON' }, 400);
      return;
    }
    const id = String(body?.commandId ?? body?.id ?? '').trim();
    if (!id) { sendJson({ ok: false, code: 'DISPATCH_ID', error: '缺少 commandId' }, 400); return; }
    const command = listCommands(chDir).find((item) => item.id === id) ?? null;
    if (!command) { sendJson({ ok: false, code: 'DISPATCH_NOT_FOUND', error: '命令不存在' }, 404); return; }
    if (command.target === 'wechat') {
      // P73-S5：target=wechat 派单——校验 planned → 交微信运行时排 command 唤醒 → 推进 running（同 QQ 口径）。
      if (command.state !== 'planned') { sendJson({ ok: false, code: 'DISPATCH_STATE', error: `命令当前是 ${command.state}，只有 planned 能派` }, 409); return; }
      if (typeof dispatchWechat !== 'function') { sendJson({ ok: false, code: 'DISPATCH_NO_WECHAT', error: '当前桥接没有微信运行时派单能力' }, 503); return; }
      let queued;
      try { queued = await dispatchWechat(command, chDir); } catch (error) { queued = { ok: false, code: 'DISPATCH_WECHAT_ERROR', error: `微信派单异常：${String(error?.message ?? error)}` }; }
      if (!queued?.ok) { sendJson({ ok: false, code: queued?.code || 'DISPATCH_WECHAT_FAILED', error: queued?.error || '微信派单失败', hint: queued?.hint || '检查微信子系统开关、小号绑定与白名单' }, 409); return; }
      const updated = updateCommand(chDir, command.id, { state: 'running' }, { by: 'system', note: 'wechat dispatched' });
      if (!updated.ok) { sendJson(updated, updated.status || 500); return; }
      appendSubsystemAudit(chDir, { action: 'command-dispatch', by: 'system', commandId: command.id, target: 'wechat' });
      sendJson({ ok: true, command: updated.command, delivered: true, queued: true });
      return;
    }
    if (command.target !== 'qq') { sendJson({ ok: false, code: 'DISPATCH_TARGET', error: '这个入口只派 target=qq 或 target=wechat 的命令' }, 400); return; }
    if (command.state !== 'planned') { sendJson({ ok: false, code: 'DISPATCH_STATE', error: `命令当前是 ${command.state}，只有 planned 能派` }, 409); return; }
    const key = String(command.payload?.key ?? command.payload?.conversation ?? '').trim();
    if (!parseSessionKey(key)) {
      sendJson({ ok: false, code: 'DISPATCH_KEY', error: 'QQ 命令缺少 payload.key（group:<群号> 或 private:<QQ>）' }, 400);
      return;
    }
    if (typeof deliverPrompt !== 'function') {
      sendJson({ ok: false, code: 'DISPATCH_NO_PROMPT', error: '当前桥接没有投递能力' }, 503);
      return;
    }
    const cfg = getCfg();
    const time = formatLocal(Date.now(), resolveTimezone(cfg));
    const textValue = String(command.payload?.text ?? command.payload?.message ?? command.goal ?? '').slice(0, 2000);
    const prompt = [
      `【现在】${time}`,
      `【主循环派给 QQ 的任务】${command.id}`,
      `【目标会话】${key}`,
      `【任务】${String(command.goal ?? '').slice(0, 1200)}`,
      command.constraints ? `【约束】${String(command.constraints).slice(0, 800)}` : '',
      `【要发的内容】${textValue}`,
      '',
      '【怎么做】用 qq_send_message / qq_reply / qq_send_sticker / qq_send_voice 按目标会话发；不要改内心/角色卡。',
      `【回写】完成后 home_command(action="update", id="${command.id}", command={state:"done"|"failed", result:{...}})。`,
      '【边界】不要发到别的会话；不要把令牌/路径/密钥写进消息。',
    ].filter(Boolean).join('\n');
    try {
      const delivered = await deliverPrompt(key, prompt, { includeAgentToken: true });
      if (delivered && delivered.ok === false) {
        sendJson({ ok: false, code: 'DISPATCH_PROMPT', error: delivered.error || '投递 QQ 任务失败' }, 502);
        return;
      }
    } catch (error) {
      sendJson({ ok: false, code: 'DISPATCH_PROMPT', error: `投递 QQ 任务异常：${String(error?.message ?? error)}` }, 502);
      return;
    }
    const updated = updateCommand(chDir, command.id, { state: 'running' }, { by: 'system', note: 'qq dispatched' });
    if (!updated.ok) { sendJson(updated, updated.status || 500); return; }
    appendSubsystemAudit(chDir, { action: 'command-dispatch', by: 'system', commandId: command.id, target: 'qq' });
    sendJson({ ok: true, command: updated.command, delivered: true });
  }

  return { subsystem, command, dispatch };
}
