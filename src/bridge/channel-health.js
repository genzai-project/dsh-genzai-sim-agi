/**
 * @file src/bridge/channel-health.js
 * @role 通道健康/重连：DSH 可用性看护、SnowLuma 上游健康、发送通道断/恢复、QQ 账号上下线、通道计划与 token 自愈壳。
 *       main() 里的闭包改为工厂参数（P60-R7，只搬不改）。
 * @exports createChannelHealth
 * @depends ./channels.js、../qq-channels.js、../qq-key.js、../dsh-health.js、../dsh-client.js、../health-watch.js
 * @note 依赖方向：bridge.js → bridge/channel-health.js → 更小的模块；本文件**不得** import ../bridge.js，
 *       不得 import plugins/**，也不得 import ./send-chain.js（发送成功/失败由 bridge.js 装配层注入
 *       onSendSuccess/onSendFailure 回调，见 _work/P60/R2.md §2.3）。
 * @note 只搬不改：定时器周期（DSH 5s / SnowLuma 60s / 边沿 30s）、重连退避、日志文案、gateEvents 事件内容与
 *       写入时机全部保持原样；通道断开只在 everConnected=true 之后告警，恢复时用 ackByDedupe 自动消掉 down。
 * @note 可变状态一律晚绑定：dshReady/dshPresetIds/primaryUin/currentMode/state/socialV2/outbox/primaryChannel
 *       通过注入的访问器读取，不许启动时快照。
 * @ai 改这里之前先读 _work/P60/R7.md 与 test-snowluma-upstream-health：`else if (silent)` 的措辞、
 *       `if (!h.everConnected)` 的语义、`snowluma:send-channel-down` 的 dedupeKey 都是门禁锚点。
 */

import os from 'node:os';

import { unwrap } from '../dsh-client.js';
import { checkProfileMcp, presetMismatch } from '../dsh-health.js';
import { normalizeAllowlist, pickBacklogSessions } from '../allowlist.js';
import { describeEvent as describeHealthEvent } from '../health-watch.js';
import { maskUin } from '../qq-channels.js';
import { parseSessionKey } from '../qq-key.js';
import { channelForSessionKey, channelsForStatus } from './channels.js';

/**
 * 严格依赖注入：只接受显式白名单里的键。
 * 缺依赖立即 throw（报出缺的是哪个），避免 undefined 被当成「没有」继续跑。
 */
function strictDeps(deps) {
  const source = deps && typeof deps === 'object' ? deps : {};
  return new Proxy(source, {
    get(target, key) {
      if (typeof key === 'string' && !(key in target)) {
        throw new Error(`createChannelHealth: 缺少依赖 ${key}`);
      }
      return target[key];
    },
  });
}

export function createChannelHealth(deps) {
  const {
    cfg, log, gateEvents, channels, api, getState, getSocialV2, getSocialV2State, saveSocialV2State,
    getPrimaryUin, getCurrentMode, getDshReady, setDshReady, getDshPresetIds, getOutbox, getPrimaryChannel,
    getSelfUserId, updateConfigObject, backupConfigBeforeWrite, CONFIG_FILE, isSessionAllowedInCurrentMode, sendWakePromptV2,
    historyCatchUpConfig, runHistoryCatchUp, modePreset, retireSession, migrateLegacyMode, refreshPresetList,
    reconcileSessionPolicies, setupSleepTimerV2, migrateAllWorkspaceRegistrations, flushQueue, withTimeout,
    DSH_CONTROL_TIMEOUT_MS, fetch,
    setTimeout, clearTimeout, setInterval, clearInterval,
  } = strictDeps(deps);

  let dshCheckStarted = false;
  let snowlumaWatchStarted = false;
  let dshTimer = null;
  let snowlumaFirstTimer = null;
  let snowlumaPollTimer = null;
  let snowlumaEdgeTimer = null;

  const checkDsh = async () => {
    let ok = false;
    try {
      await api.settings.describe({});
      ok = true;
    } catch {}
    if (ok) {
      // R3：模式只在就绪后迁一次（旧值备份 + 审计）；之后不再轮询模式。
      try { await migrateLegacyMode(); }
      catch (error) { log(`[R3] 模式迁移异常（按 ${getCurrentMode()} 继续）：${String(error?.message ?? error)}`); }
      // DSH 起来后拉一次 preset 清单；DSH 重启（dshReady 由 false 变 true）时再拉一次。
      if (!getDshReady() || getDshPresetIds().length === 0) {
        try { await refreshPresetList(); } catch {}
      }
      reconcileSessionPolicies();
      if (!getDshReady()) {
        setDshReady(true);
        log(`DSH 已就绪（模式: ${getCurrentMode()}）`);
        // 启动/重连：恢复持久化的有限睡眠定时器；再补唤醒重启前积压的 unread。
        for (const key of getSocialV2().conversations.keys()) {
          setupSleepTimerV2(key);
        }
        log('桥接已就绪，恢复有限睡眠定时器');
        // 2026-10-31：重启前积压的 unread 不会触发事件，必须显式补唤醒；白名单也要先纠正。
        // 四个子系统 + 黑话的工作区登记统一 canonical 化，再补唤醒；
        // 否则旧 junction 记录会在下一次 attachSession 时继续报错。
        try { await migrateAllWorkspaceRegistrations(); } catch (error) {
          log(`[workspace] 统一迁移异常：${String(error?.message ?? error)}`);
        }
        reconcileAllowlist('dsh-ready');
        void auditDshHealth('dsh-ready');
        wakeBacklogConversations('boot');
        try { await flushQueue(); } catch (error) { log('补投队列异常:', error?.message ?? error); }
      }
    } else if (getDshReady()) {
      setDshReady(false);
      log('⚠️ DSH 不可用（重启中？），QQ 消息将入队等待');
    }
  };
  function startDshWatch() {
    if (dshCheckStarted) return;
    dshCheckStarted = true;
    checkDsh();
    dshTimer = setInterval(checkDsh, 5000);
  }

  // ── SnowLuma 上游健康：**连上了 ≠ 收得到** ──────────────────────────────────
  //
  // 为什么必须有这一段（这是一个真实存在的、被误诊过的失败形态）：
  // SnowLuma 用原生组件（`native/snowluma-win32-x64.{dll,node}`）挂进 QQ 客户端进程
  // 才能拿到消息，它自己的日志里管这层叫 `[Hook]`。这层会退化：
  //     WARN [Hook] receive path stale: ... silentFor=136193ms; reporting good=false
  // 而 **SnowLuma 进程与它的 OneBot WebSocket 都还活着**。于是桥接这边一切正常：
  // WebSocket 是通的、`bot.on('open')` 打过「SnowLuma 已连接」，控制台没有任何异常，
  // 但群里一条消息都不来 —— 运维看到的现象是「接了但没反应」，而**没有任何证据指向
  // SnowLuma 的 hook**，于是被报成「qq-bridge 注入失败」。
  //
  // 桥接本身**不可能**造成这种失败：它没有任何原生/注入面（依赖全纯 JS，源码里
  // 没有 .dll/.node/FFI/进程注入），也不启动、不控制 SnowLuma 与 QQ。它能做、也应该做的
  // 是**把这个失败变得可诊断**。
  //
  // 信号从哪来（**两处都实测核对过 SnowLuma 1.14.9 的运行时源码，别凭直觉改**）：
  //
  //   ① **心跳载荷里的 `status.good`** —— 权威信号，且是免费的。
  //      SnowLuma 每 30s 由**自己的定时器无条件**发一个 heartbeat
  //      （`index.mjs` 的 `HEARTBEAT_INTERVAL = 3e4` / `startHeartbeat()`），
  //      载荷里带 `status: { online, good: online && bridge.receiveHealthy }`。
  //      `receiveHealthy` 是它**对「QQ → hook → 我」这条接收链路**的自评，
  //      静默约 105s 就翻 false。所以：读心跳里的 good 就等于拿到了 hook 的健康度。
  //      ⚠️ 注意它**不经过** QQ 事件流水线 —— 心跳是本地生成的，所以"没有事件包"
  //      **不能**用来判断 hook 死活（见下方 ② 的措辞）。
  //
  //   ② `get_status` 的 `good`/`online` —— 与 ① 同源，用于①长期收不到时的兜底轮询。
  //      ⚠️ **不要用 `get_login_info` 取 good**：它只返回 `{ user_id, nickname }`。
  //      取错字段不会报错（SDK 只校验 status/retcode 信封，不校验 data 载荷），
  //      good 会永远停在 null —— 本文件第一版就是这么写的，等于权威信号整条是死代码。
  //      `src/mcp-snowluma-safe.js` 的 qq_gateway_status 工具是对的取法（get_login_info
  //      拿昵称 + get_status 拿 online/good），可对照。
  //
  //   ③ `bot_status`（账号会话上下线）—— SnowLuma 1.14.17 起才有，老运行时永不触发，
  //      所以只是加分项，不能作为唯一依据。
  //
  //   ④ 「距最近一个事件包的时长」—— 只能证明**SnowLuma 进程与 WS 链路还活着**，
  //      **不能**证明 hook 收得到 QQ 数据（心跳会一直来）。所以它只作为兜底提示，
  //      阈值取很宽，措辞必须留余地。
  const SNOWLUMA_STATUS_POLL_MS = 60_000;
  const SNOWLUMA_SILENCE_WARN_MS = Math.max(60_000, Number(cfg.snowluma?.silenceWarnMs) || 10 * 60_000);
  function createSnowlumaHealth() {
    return {
      lastPacketAt: 0,      // 最近一个来自 SnowLuma 的事件包（含 meta/心跳）
      lastPacketKind: '',
      accountOnline: null,  // bot_status 的 online/offline（需要较新的 SnowLuma 运行时）
      good: null,           // 接收链路健康度：来自心跳 status.good / get_status.good
      goodSource: '',       // 'heartbeat' | 'get_status' —— 便于诊断"这条判断从哪来"
      goodError: '',
      goodCheckedAt: 0,
      degraded: false,      // 当前是否处于"已告警"状态（边沿触发，避免刷屏）
      reason: '',
      lastSendOkAt: 0,      // 最近一次真实 QQ 发送成功
      lastSendFailAt: 0,    // 最近一次真实 QQ 发送失败
      lastSendError: '',
      everConnected: false, // 本次进程是否成功连过 SnowLuma；没连过就不该弹“断线”告警
      downNotified: false,  // 通道断开告警是否已发出（边沿触发）
      downTimer: null,      // close 后的观察窗口（重连很快时不该报 L2）
      downReason: '',
    };
  }
  const snowlumaHealth = createSnowlumaHealth();
  const healthOf = (channel) => (channel?.health && typeof channel.health === 'object' ? channel.health : snowlumaHealth);
  const isSoloPrimary = (channel) => channels.size <= 1 && (!channel || channel.isPrimary !== false);

  /** 记录一次"上游还活着"的证据。任何来自 SnowLuma 的事件包都算（含心跳）。 */
  function noteUpstreamPacket(kind, channel = null) {
    const h = healthOf(channel);
    h.lastPacketAt = Date.now();
    h.lastPacketKind = String(kind ?? '');
  }

  // ── QQ 发送通道健康 / 跨回合失败抑制 ─────────────────────────────────────
  // 主动唤醒是「先生成、后发送」：通道断着时，模型已经烧完 token 才发现发不出去。
  // 所以门槛必须在 sendWakePromptV2 之前（不创建 DSH 会话），不在工具层。
  const SEND_CHANNEL_SUSPEND_MS = 30 * 60 * 1000;

  function qqSendChannelStatus(key = '') {
    const channel = key ? channelForSessionKey(channels, key, getPrimaryUin()) : null;
    const h = healthOf(channel);
    if (key && !channel && channels.size > 0) {
      return { ok: false, code: 'QQ_CHANNEL_NOT_SET', reason: `会话 ${key} 找不到对应的 QQ 通道` };
    }
    if (h.connected !== true) {
      const suffix = channel && !isSoloPrimary(channel) ? `（${maskUin(channel.uin)}）` : '';
      return { ok: false, code: 'SNOWLUMA_OFFLINE', reason: `SnowLuma WS 未连接${suffix}` };
    }
    if (h.lastSendFailAt > h.lastSendOkAt
      && Date.now() - h.lastSendFailAt < 2 * 60 * 1000) {
      return { ok: false, code: 'SEND_RECENTLY_FAILED', reason: `最近发送失败：${h.lastSendError || '未知'}` };
    }
    return { ok: true };
  }

  const logThrottle = new Map();
  /** 同一 tag 在 ms 内只打一次日志（未授权会话/守卫重试会刷屏）。 */
  function logThrottled(tag, ms, message) {
    const now = Date.now();
    const last = logThrottle.get(tag) ?? 0;
    if (now - last < ms) return false;
    logThrottle.set(tag, now);
    log(message);
    return true;
  }

  /**
   * 白名单自愈：去掉机器人自己、补上主人、去重。
   * 2026-10-31 实测：allow.private 里只有机器人自己的 UIN → 主人私信被当未授权忽略。
   * 这里在启动/登录/DSH 就绪时纠正一次，并落盘 + 记事件，避免用户被静默丢消息。
   */
  /**
   * DSH 升级后的健康审计（2026-11-01 用户反馈：升级后 QQ 会话没有 qq_* 工具）。
   *   ① profile 的 3 条 MCP 被摘 → 新会话也没有 qq_*（提示重跑 setup-dsh.mjs + 重启 DSH）；
   *   ② 旧会话的 preset 与当前配置不一致 → 工具表在创建时定死，必须重建。
   * 只审计“有记录 preset 且与期望不同”的会话，避免误删老会话。
   */
  async function auditDshHealth(reason = 'dsh-ready') {
    try {
      const home = process.env.USERPROFILE || os.homedir();
      const check = checkProfileMcp(home);
      if (check.checked > 0 && !check.ok) {
        const broken = check.broken[0];
        gateEvents.record({
          gate: 'dsh', kind: 'fault', event: 'dsh-profile-mcp-missing', action: 'blocked',
          level: 'L2',
          reason: { code: 'DSH_PROFILE_MCP_MISSING', message: `profile ${broken?.profile ?? '?'} 缺少 MCP：${(broken?.missing ?? []).join(', ')}` },
          impact: 'DSH 升级可能摘掉了 surfcore 的 MCP 注册：新会话拿不到 qq_* 工具，机器人收到消息也发不出来。',
          recommendation: '请在**宿主机终端**运行 node scripts/setup-dsh.mjs <profile>（QQ 会话里的模型没有本地工具权限，跑不了这条）；脚本本身不会重启 DSH，跑完需完全退出并重开 DSH；旧会话可能仍需在控制台重置一次。',
          confidence: 'confirmed',
          dedupeKey: 'dsh-profile-mcp-missing',
          evidence: { manualOnly: true, checked: check.checked, broken: check.broken.map((b) => b.profile) },
        });
        log(`⚠️ DSH profile 缺 MCP（${broken?.profile ?? '?'}）：${(broken?.missing ?? []).join(', ')}；qq_* 工具可能不可用，请重跑 setup-dsh.mjs 并重启 DSH`);
      }
    } catch (error) {
      log(`[dsh-health] profile 检查失败（继续）：${error?.message ?? error}`);
    }
    try {
      const list = unwrap(await withTimeout(api.sessions.list({}), DSH_CONTROL_TIMEOUT_MS, 'sessions.list'), 'session.list');
      const byId = new Map((list.items ?? []).map((item) => [item.sessionId, item]));
      let rebuilt = 0;
      const details = [];
      for (const [key, sid] of Object.entries(getState().sessions ?? {})) {
        const item = byId.get(sid);
        if (!item) continue;
        const expected = modePreset();
        if (!presetMismatch(expected, item.agentPreset)) continue;
        details.push({ key, expected: expected ?? '', actual: item.agentPreset });
        retireSession(key);
        rebuilt += 1;
      }
      if (rebuilt > 0) {
        gateEvents.record({
          gate: 'dsh', kind: 'fault', event: 'session-preset-rebuilt', action: 'blocked',
          level: 'L1',
          reason: { code: 'SESSION_PRESET_MISMATCH', message: `${rebuilt} 个会话的 preset 与当前配置不一致，已重建` },
          impact: '旧会话的工具表在创建时定死；重建后会按当前 preset 重新拉 qq_* 工具（上下文会重新开始）。',
          recommendation: '无需操作；若仍没有 qq_* 工具，请在宿主机终端运行 setup-dsh.mjs（QQ 内模型无法执行本地命令），再完全重启 DSH。',
          confidence: 'confirmed',
          dedupeKey: 'session-preset-rebuilt',
          evidence: { rebuilt, details: details.slice(0, 10) },
        });
        log(`[dsh-health] 已重建 ${rebuilt} 个 preset 不一致的会话：${details.map((d) => d.key).join(', ')}`);
      }
    } catch (error) {
      log(`[dsh-health] 会话 preset 审计失败（继续）：${error?.message ?? error}`);
    }
  }

  function reconcileAllowlist(reason = 'boot') {
    try {
      const { allow, changed, warnings } = normalizeAllowlist({
        allow: cfg.allow,
        ownerQQ: cfg.ownerQQ,
        selfUserId: getSelfUserId(),
      });
      if (!changed) return false;
      cfg.allow = { ...(cfg.allow ?? {}), private: allow.private, groups: allow.groups };
      const configFile = CONFIG_FILE;
      // M-2：锁内重读，避免把别处刚写的白名单/令牌覆盖回去。
      updateConfigObject(configFile, (file) => {
        file.allow = { ...(file.allow ?? {}), private: allow.private, groups: allow.groups };
        // 改配置前先留一份原始文件（AGENTS 铁律 6）；只保留最近 5 份。
        backupConfigBeforeWrite(configFile, 'allowlist');
      });
      for (const w of warnings) log(`[allow] (${reason}) ${w.code}: ${w.message}`);
      gateEvents.record({
        gate: 'allowlist',
        kind: 'config',
        event: 'allowlist-reconciled',
        action: 'fixed',
        reason: { code: 'ALLOWLIST_RECONCILED', message: warnings.map((w) => w.code).join(', ') },
        impact: '白名单已自动纠正（移除机器人自己 / 补上主人）。不纠正时主人私信会被当作未授权会话忽略。',
        recommendation: '如需增删，请在设置页保存；系统会保留已有条目并确保主人在私聊白名单里。',
        confidence: 'confirmed',
        dedupeKey: `allowlist:${reason}:${allow.private.join(',')}:${allow.groups.join(',')}`,
      });
      return true;
    } catch (error) {
      log(`[allow] 自愈失败（${reason}）：${error?.message ?? error}`);
      return false;
    }
  }

  /**
   * 启动补唤醒：桥接重启前积压的 unread 不会触发任何事件，必须在这里补一次。
   * 只在 reserved2 + DSH 就绪后调用（open 时 currentMode 还是 chat，会被模式守卫吞掉）。
   */
  function wakeBacklogConversations(trigger = 'boot') {
    if (getCurrentMode() !== 'reserved2' || cfg.socialV2?.enabled === false) return;
    const timer = setTimeout(() => {
      try {
        const all = pickBacklogSessions(getSocialV2().conversations.entries(), {
          isAllowed: (key) => isSessionAllowedInCurrentMode(key),
        });
        // 限量：默认最多 3 个会话（按未读条数降序），避免重启后一次性叫醒几十个群、白烧 token。
        // 从 5 降到 3 的依据：Phase 1A 样本里 backlog 是最贵的唤醒类型（冷启动）。
        const cap = Math.max(1, Math.min(20, Number(cfg.socialV2?.wake?.backlogMaxSessions) || 3));
        const backlog = all.sort((a, b) => b.unread - a.unread).slice(0, cap);
        if (all.length > backlog.length) log(`[reserved2] 启动补唤醒：共 ${all.length} 个会话有积压，本次只补前 ${backlog.length} 个`);
        for (const item of backlog) {
          log(`[reserved2] 启动补唤醒 ${item.key}（${trigger}）：积压 ${item.unread} 条未读`);
          void sendWakePromptV2(item.key, 'backlog').catch((error) => log(`[reserved2] 补唤醒异常 ${item.key}：${error?.message ?? error}`));
        }
        if (backlog.length) log(`[reserved2] 启动补唤醒完成（${trigger}）：${backlog.length} 个会话`);
      } catch (error) {
        log(`[reserved2] 启动补唤醒失败：${error?.message ?? error}`);
      }
    }, 12_000);
    timer.unref?.();
  }

  function notifySendChannelDown(reason = '', channel = null) {
    const h = healthOf(channel);
    // 启动时 SnowLuma 还没开：这是“未启动”，不是“断线”。只记日志，不弹 L2。
    if (!h.everConnected) {
      log(`[snowluma] 尚未连接（${String(reason || '未启动').slice(0, 120)}）；等待用户启动 SnowLuma，不弹断线告警`);
      return;
    }
    if (h.downNotified) return;
    h.downNotified = true;
    const message = String(reason || 'SnowLuma 连接断开').slice(0, 300);
    const suffix = channel && !isSoloPrimary(channel) ? `:${maskUin(channel.uin)}` : '';
    gateEvents.record({
      gate: 'snowluma',
      kind: 'fault',
      event: 'send-channel-down',
      action: 'blocked',
      reason: { code: 'SNOWLUMA_OFFLINE', message: `${message}${suffix ? `（${maskUin(channel.uin)}）` : ''}` },
      impact: '当前无法把消息发到 QQ；通道恢复前会自动跳过主动唤醒，避免先生成后丢弃、白烧 token。',
      recommendation: '启动或重启 SnowLuma（launcher.bat），确认 OneBot HTTP :3000 与 WS :3001 可用；恢复后会自动继续。',
      confidence: 'confirmed',
      dedupeKey: `snowluma:send-channel-down${suffix}`,
    });
    log('❌ SnowLuma 发送通道不可用；自动唤醒已暂停，避免空烧 token。');
    log('   处理：启动/重启 SnowLuma（launcher.bat），确认 HTTP :3000 与 WS :3001 可用；恢复后自动继续。');
    // P60-R4：状态变更也要可见——以前「自动唤醒已暂停」只写日志；现在记一条 health 事件，
    // 恢复时由 notifySendChannelUp 用 ackByDedupe 自动消掉（文案只在 src/health-watch.js）。
    const wakeCopy = describeHealthEvent({ event: 'wake-suspended' });
    gateEvents.record({
      gate: 'health', kind: 'fault', event: 'wake-suspended', action: 'blocked',
      reason: { code: 'WAKE_SUSPENDED', message: `${wakeCopy.title}${suffix ? `（${maskUin(channel.uin)}）` : ''}：${message.slice(0, 120)}` },
      impact: wakeCopy.impact, recommendation: wakeCopy.text, confidence: 'confirmed',
      dedupeKey: `health:wake-suspended${suffix}`,
    });
  }

  function notifySendChannelUp(channel = null) {
    const h = healthOf(channel);
    const suffix = channel && !isSoloPrimary(channel) ? `:${maskUin(channel.uin)}` : '';
    if (h.downTimer) {
      clearTimeout(h.downTimer);
      h.downTimer = null;
    }
    // 不管告警是否真的发过，都把“未处理”的断线事件确认掉：
    // 重连成功后用户明明连着，不该再被 L2 弹窗追着确认（2026-10-31 用户反馈）。
    try { gateEvents.ackByDedupe(`snowluma:send-channel-down${suffix}`); } catch {}
    // P60-R4：唤醒恢复 = 那条 health「已暂停」事件也该自动消掉。
    try { gateEvents.ackByDedupe(`health:wake-suspended${suffix}`); } catch {}
    if (!h.downNotified) return;
    h.downNotified = false;
    gateEvents.record({
      gate: 'snowluma',
      kind: 'fault',
      event: 'send-channel-restored',
      action: 'allowed',
      reason: { code: 'SNOWLUMA_RESTORED', message: `SnowLuma 已重新连接${suffix ? `（${maskUin(channel.uin)}）` : ''}` },
      impact: '发送通道恢复，自动唤醒可以继续。',
      recommendation: '无需操作。',
      confidence: 'confirmed',
      dedupeKey: `snowluma:send-channel-restored${suffix}`,
    });
    log(`✅ SnowLuma 发送通道已恢复${suffix ? `（${maskUin(channel.uin)}）` : ''}，自动唤醒恢复。`);
    try {
      for (const key of getSocialV2().conversations.keys()) {
        // 多通道时只恢复本通道的会话；单号/单通道恢复全部（与旧行为一致）。
        if (!isSoloPrimary(channel) && channel?.uin) {
          const parsed = parseSessionKey(key);
          if (parsed?.uin && parsed.uin !== channel.uin) continue;
        }
        const st = getSocialV2State(key);
        st.sendFailureStreak = 0;
        st.wakeSuspendedUntil = 0;
      }
      saveSocialV2State();
    } catch (error) {
      log('[snowluma] 恢复唤醒调度失败：', String(error?.message ?? error).slice(0, 160));
    }
  }

  function noteSendSuccess(key, channel = null) {
    const h = healthOf(channel);
    h.lastSendOkAt = Date.now();
    h.lastSendError = '';
    try {
      const st = getSocialV2State(key);
      if (st.sendFailureStreak || st.wakeSuspendedUntil) {
        st.sendFailureStreak = 0;
        st.wakeSuspendedUntil = 0;
        saveSocialV2State();
      }
    } catch {}
  }

  function noteSendFailure(key, error, channel = null) {
    // 发送守卫/审计拒绝不是通道故障，不能拿它们去暂停唤醒。
    if (/白名单|不在允许|审计|会话令牌|replyToMessageId|atUserId/.test(String(error?.message ?? error))) return;
    const h = healthOf(channel);
    h.lastSendFailAt = Date.now();
    h.lastSendError = String(error?.message ?? error ?? '发送失败').slice(0, 200);
    try {
      const st = getSocialV2State(key);
      st.sendFailureStreak = Number(st.sendFailureStreak || 0) + 1;
      st.lastSendFailureAt = Date.now();
      if (st.sendFailureStreak === 1) {
        gateEvents.record({
          gate: 'snowluma',
          kind: 'fault',
          event: 'send-failed',
          action: 'blocked',
          subject: { key },
          reason: { code: 'SEND_FAILED', message: h.lastSendError },
          impact: '这次生成的内容没有发到 QQ；如果继续自动唤醒，会重复消耗 token。',
          recommendation: '检查 SnowLuma/QQ 通道；连续 3 次失败会自动暂停自动唤醒。',
          confidence: 'confirmed',
          dedupeKey: `snowluma:send-failed:${key}`,
        });
      }
      if (st.sendFailureStreak >= 3 && !(Number(st.wakeSuspendedUntil) > Date.now())) {
        st.wakeSuspendedUntil = Date.now() + SEND_CHANNEL_SUSPEND_MS;
        gateEvents.record({
          gate: 'snowluma',
          kind: 'fault',
          event: 'wake-suspended-after-send-failures',
          action: 'blocked',
          subject: { key },
          reason: { code: 'SEND_FAILURE_STREAK', message: `连续 ${st.sendFailureStreak} 次发送失败` },
          impact: '该会话的自动唤醒已暂停 30 分钟，避免继续先生成后丢弃、白烧 token。',
          recommendation: '检查 SnowLuma/QQ 通道；恢复或收到新消息后会自动解除。',
          confidence: 'confirmed',
          dedupeKey: `snowluma:send-fail:${key}`,
        });
        log(`⏸️ ${key} 连续 ${st.sendFailureStreak} 次发送失败；自动唤醒暂停 30 分钟，避免空烧。`);
      }
      saveSocialV2State();
    } catch {}
  }

  /** 记下一次接收链路健康度。@param good - boolean；非布尔值忽略。 */
  function noteReceiveHealth(good, source, channel = null) {
    if (typeof good !== 'boolean') return;
    const h = healthOf(channel);
    h.good = good;
    h.goodSource = source;
    h.goodError = '';
    h.goodCheckedAt = Date.now();
  }

  /**
   * 记录 QQ 账号上下线（heartbeat / bot_status / get_status 三个来源共用）。
   *
   * 为什么在这里做「上线补历史」：桥接/QQ 掉线期间的消息不会由 SnowLuma 补发，
   * 只有账号重新上线这一刻才知道「离线窗口结束了」。边沿触发（false/null → true），
   * 心跳每 30 秒重复报 online 时不会重复补。
   */
  function setAccountOnline(online, source, channel = null) {
    if (typeof online !== 'boolean') return;
    const h = healthOf(channel);
    const wasOnline = h.accountOnline === true;
    h.accountOnline = online;
    if (online && !wasOnline) {
      if (historyCatchUpConfig().enabled && getCurrentMode() === 'reserved2') {
        const who = channel && !isSoloPrimary(channel) ? `（${maskUin(channel.uin)}）` : '';
        log(`[history] QQ 账号会话已上线${who}（${source}），检查离线期间的历史消息`);
        void runHistoryCatchUp(`online:${source}`, { uin: channel?.uin || '' }).catch((error) => log(`[history] 上线补历史异常：${error?.message ?? error}`));
      }
      void getOutbox().flush(`account-online:${source}`).catch((error) => log(`[outbox] 上线补发异常：${error?.message ?? error}`));
    }
  }

  /** 供 /api/status 与控制台使用的只读快照。 */
  function snowlumaHealthSnapshot() {
    const now = Date.now();
    const agoMs = snowlumaHealth.lastPacketAt ? now - snowlumaHealth.lastPacketAt : null;
    const silent = snowlumaHealth.lastPacketAt > 0 && agoMs > SNOWLUMA_SILENCE_WARN_MS;
    // 只有 SnowLuma **明确自报** good=false 才算"确认坏了"（接收链路）。
    // 「静默」只能说明连它的进程/WS 都没动静了 —— 那是**另一个**故障面，措辞必须分开。
    const confirmed = snowlumaHealth.good === false;
    let hint = null;
    if (confirmed) {
      hint = 'SnowLuma 自报接收链路异常（good=false）：它的 [Hook] 收不到 QQ 客户端的数据，'
        + '消息进不来。这不是桥接的问题。请查看 SnowLuma 的 logs/snowluma-*.log 里的 [Hook] 行'
        + '（receive path stale / process enumeration timed out），并考虑升级 SnowLuma。';
    } else if (silent) {
      hint = `已连接但 ${Math.round(agoMs / 60000)} 分钟没有收到任何事件包（连 30 秒一次的心跳都没有）。`
        + '这说明 SnowLuma 的 OneBot 服务/进程本身可能已经卡住或不在了，而不只是收不到 QQ 数据；'
        + '请直接查看 SnowLuma 的 logs/snowluma-*.log。';
    }
    return {
      // 只读 snowlumaHealth.connected（由 bot 的 open/close 维护），**不要**在这里引用
      // `bot`：它在本闭包里声明得晚得多（`const`，TDZ），一旦有人把本函数提前调用就会
      // 抛 "Cannot access 'bot' before initialization"。
      connected: snowlumaHealth.connected,
      everConnected: snowlumaHealth.everConnected,
      accountOnline: snowlumaHealth.accountOnline,
      good: snowlumaHealth.good,
      goodSource: snowlumaHealth.goodSource || null,
      goodError: snowlumaHealth.goodError || null,
      lastPacketAgoMs: agoMs,
      lastPacketKind: snowlumaHealth.lastPacketKind || null,
      silent,
      degraded: confirmed || silent,
      hint,
      // P59-R10：每通道一行（阶段五页面 / qq_gateway_status 用）；打码、无 token。
      channels: channelsForStatus(channels),
    };
  }

  /** 边沿触发地告警/恢复，避免每轮探测都刷一行日志。 */
  function reportSnowlumaHealth(channel = null) {
    const h = healthOf(channel);
    const snap = channel ? (() => {
      const nowMs = Date.now();
      const agoMs = h.lastPacketAt ? nowMs - h.lastPacketAt : null;
      const silent = h.lastPacketAt > 0 && agoMs > SNOWLUMA_SILENCE_WARN_MS;
      const confirmed = h.good === false;
      let hint = null;
      if (confirmed) hint = 'SnowLuma 自报接收链路异常（good=false）：它的 [Hook] 收不到 QQ 客户端的数据，消息进不来。这不是桥接的问题。请查看 SnowLuma 的 logs/snowluma-*.log 里的 [Hook] 行。';
      else if (silent) hint = `已连接但 ${Math.round(agoMs / 60000)} 分钟没有收到任何事件包；请查看 SnowLuma 的 logs/snowluma-*.log。`;
      return { degraded: confirmed || silent, hint };
    })() : snowlumaHealthSnapshot();
    const who = channel && !isSoloPrimary(channel) ? `（${maskUin(channel.uin)}）` : '';
    if (snap.degraded && !h.degraded) {
      h.degraded = true;
      h.reason = snap.hint ?? '';
      log(`⚠️ SnowLuma 上游不健康${who}：${snap.hint}`);
      log('   这不是桥接的问题：桥接没有任何原生/注入面，也不控制 SnowLuma 或 QQ。');
      log('   排查：SnowLuma 的 logs/snowluma-*.log 里搜 [Hook]（看是否有 "receive path stale" 或 "process enumeration timed out"）。');
    } else if (!snap.degraded && h.degraded) {
      h.degraded = false;
      h.reason = '';
      log(`✅ SnowLuma 上游已恢复正常${who}（good≠false 且事件包在流动）`);
    }
  }

  /**
   * 问一次 SnowLuma 的 `get_status`：账号在不在线、它自评的接收链路是否健康。
   *
   * ⚠️ 必须用 `get_status` —— `get_login_info` 只返回 `{ user_id, nickname }`，
   *    从它身上取 good 会永远拿到 undefined（而且不会报错，见上方长注释）。
   *    这里只是**兜底轮询**：主路径是每 30 秒一次的心跳（免费，见 onEvent）。
   */
  async function pollChannelStatus(channel) {
    const httpUrl = String(channel?.httpUrl || cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const httpToken = channel?.httpToken || cfg.snowluma?.accessToken || '';
    const h = healthOf(channel);
    try {
      const res = await fetch(`${httpUrl}/get_status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(httpToken ? { authorization: `Bearer ${httpToken}` } : {}),
        },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok') {
        h.goodError = `HTTP ${res.status}${body?.wording ? ` ${body.wording}` : ''}`;
      } else {
        noteReceiveHealth(body.data?.good, 'get_status', channel);
        if (typeof body.data?.online === 'boolean') setAccountOnline(body.data.online, 'get_status', channel);
      }
    } catch (error) {
      h.goodError = error?.message ?? String(error);
    }
    h.goodCheckedAt = Date.now();
    reportSnowlumaHealth(channel);
  }

  async function pollSnowlumaStatus() {
    const list = [...channels.values()];
    if (!list.length) {
      await pollChannelStatus(null);
      return;
    }
    await Promise.all(list.map((channel) => pollChannelStatus(channel)));
  }

  function startSnowlumaWatch() {
    if (snowlumaWatchStarted) return;
    snowlumaWatchStarted = true;
    // 首次延后一点，避免与启动时的连接/自愈抢时序
    snowlumaFirstTimer = setTimeout(() => { void pollSnowlumaStatus(); }, 5000);
    snowlumaPollTimer = setInterval(() => { void pollSnowlumaStatus(); }, SNOWLUMA_STATUS_POLL_MS);
    // 边沿告警的兜底心跳：主信号（心跳 status.good）到达时会立刻评估，这里只防"心跳也没了"
    snowlumaEdgeTimer = setInterval(() => {
      if (channels.size) for (const channel of channels.values()) reportSnowlumaHealth(channel);
      else reportSnowlumaHealth(null);
    }, 30_000);
  }

  // 通道计划（P59-R10）：从 config 的 snowluma 段生成单通道回退方案（旧配置没有角色化通道时）。
  function channelSpecFromCfg() {
    const parsePort = (value, fallback) => {
      const m = /:(\d{1,5})\b/.exec(String(value ?? ''));
      return m ? Number(m[1]) : fallback;
    };
    const primaryUin = getPrimaryUin();
    return {
      uin: primaryUin || String(cfg.snowluma?.uin ?? '').trim(),
      uinMasked: primaryUin ? maskUin(primaryUin) : '',
      characterId: '', characterName: '',
      wsUrl: cfg.snowluma?.wsUrl,
      wsToken: cfg.snowluma?.wsToken || cfg.snowluma?.accessToken || '',
      httpUrl: cfg.snowluma?.httpUrl || '',
      httpToken: cfg.snowluma?.accessToken || '',
      ports: { http: parsePort(cfg.snowluma?.httpUrl, 3000), ws: parsePort(cfg.snowluma?.wsUrl, 3001) },
      source: 'legacy',
    };
  }

  // 每通道独立 token 自愈的薄壳：真正的发现/写回在 src/bridge/token-heal.js。
  async function applyHealedTokens(r, channel = null) {
    const target = channel || getPrimaryChannel();
    if (!target?.tokenHeal) return false;
    return target.tokenHeal.applyHealedTokens(r, target);
  }
  async function syncTokenToFile(channel = null) {
    const target = channel || getPrimaryChannel();
    if (!target?.tokenHeal) return;
    return target.tokenHeal.syncTokenToFile(target);
  }
  async function healTokenIfStale(reason, channel = null) {
    const target = channel || getPrimaryChannel();
    if (!target?.tokenHeal) return;
    return target.tokenHeal.healTokenIfStale(reason, target);
  }

  /** 启动 DSH 看护 + SnowLuma 看护（原 bridge.js 在同一处分别调用两个 start*Watch）。 */
  function start() {
    startDshWatch();
    startSnowlumaWatch();
  }

  /** 停看护（当前桥接进程退出即结束；保留给宿主/测试显式停用）。 */
  function stop() {
    if (dshTimer) { clearInterval(dshTimer); dshTimer = null; }
    dshCheckStarted = false;
    if (snowlumaFirstTimer) { clearTimeout(snowlumaFirstTimer); snowlumaFirstTimer = null; }
    if (snowlumaPollTimer) { clearInterval(snowlumaPollTimer); snowlumaPollTimer = null; }
    if (snowlumaEdgeTimer) { clearInterval(snowlumaEdgeTimer); snowlumaEdgeTimer = null; }
    snowlumaWatchStarted = false;
  }

  return {
    snapshot: snowlumaHealthSnapshot,
    start,
    stop,
    noteSendSuccess,
    noteSendFailure,
    setAccountOnline,
    noteUpstreamPacket,
    notifyDown: notifySendChannelDown,
    notifyUp: notifySendChannelUp,
    healTokens: healTokenIfStale,
    // bridge.js / bot-runtime.js / console-boot.js 直接使用的既有名字
    snowlumaHealth,
    createSnowlumaHealth,
    healthOf,
    noteReceiveHealth,
    reportSnowlumaHealth,
    pollChannelStatus,
    pollSnowlumaStatus,
    notifySendChannelDown,
    notifySendChannelUp,
    qqSendChannelStatus,
    logThrottled,
    auditDshHealth,
    reconcileAllowlist,
    wakeBacklogConversations,
    channelSpecFromCfg,
    applyHealedTokens,
    syncTokenToFile,
    healTokenIfStale,
  };
}
