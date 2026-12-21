/**
 * @file src/bridge/routes/lifecycle.js
 * @role 桥接生命周期：mode（只读） / session reset / workspace reset / restart
 * @exports createLifecycleRoutes
 * @note sessionEpoch 等是晚初始化可变状态，必须 getter/bump 注入；模式已固定，不再有 setter。
 */
export function createLifecycleRoutes(deps) {
  const {
    readBody, STATE_DIR, path, api, unwrap, log,
    clearAllSocialV2Timers, clearSocialV2Timers,
    drainAllPromptQueues, drainPromptQueue, getSocialV2,
    getState, bumpSessionEpoch, getModelAppliedSessions, getModelAppliedKeys,
    getSeenForwardIds, sessionPromises, reverse, collectors,
    sendToolSucceededSessions, pendingSendToolCalls, v2TurnStartAt, turnLeaseNoted,
    toolCallNames, pending, cancelPendingEntry, queued, queuedHintAt,
    messageMediaStore,
    pendingWakeKeys, wakeConfigUpdatedKeys,
    markReadCalledKeys, wakeConfigMissCount, forgetAgentToken,
    saveSocialV2State, saveState, withTimeout, DSH_CONTROL_TIMEOUT_MS,
    CONVERSATION_TOKENS, KNOWN_AGENT_TOKENS, fs, ACTIVITY_LOG, releaseLock,
    scheduleRestart, exit,
  } = deps;
  for (const [name, value] of Object.entries({
    readBody, STATE_DIR, path, api, unwrap, log,
    clearAllSocialV2Timers, clearSocialV2Timers,
    drainAllPromptQueues, drainPromptQueue, getSocialV2,
    getState, bumpSessionEpoch, getModelAppliedSessions, getModelAppliedKeys,
    getSeenForwardIds, sessionPromises, reverse, collectors,
    sendToolSucceededSessions, pendingSendToolCalls, v2TurnStartAt, turnLeaseNoted,
    toolCallNames, pending, cancelPendingEntry, queued, queuedHintAt,
    messageMediaStore,
    pendingWakeKeys, wakeConfigUpdatedKeys,
    markReadCalledKeys, wakeConfigMissCount, forgetAgentToken,
    saveSocialV2State, saveState, withTimeout, DSH_CONTROL_TIMEOUT_MS,
    CONVERSATION_TOKENS, KNOWN_AGENT_TOKENS, fs, ACTIVITY_LOG, releaseLock,
    scheduleRestart, exit,
  })) {
    if (!value) throw new Error(`createLifecycleRoutes: 缺少依赖 ${name}`);
  }

  /**
   * 运行模式：**只读**。桥接只有一个模式（工具仿真，内部拼写 `reserved2`）。
   *
   * P55-R3 起没有可切换的模式：旧值 `chat` / 一代 `reserved` / `closed-agent` 已退役，
   * 只在桥接启动时由 `migrateLegacyMode()` 迁移一次。保留这个 POST 端点是为了给旧页面 /
   * 旧脚本一个明确答复（而不是 404），并且**绝不写盘、不改运行态**：
   * - `reserved2` / `simulation` → 200 `{ readonly: true }`
   * - 旧模式 → 409 `MODE_RETIRED`
   * - 其它 → 400 `MODE_INVALID`
   */
  async function mode(req, res, url, sendJson) {
    const body = await readBody(req);
    const raw = String(body?.mode ?? '').trim();
    if (raw === 'chat' || raw === 'reserved' || raw === 'closed-agent') {
      sendJson({
        ok: false,
        code: 'MODE_RETIRED',
        error: `${raw} 已退役；运行模式固定为工具仿真（reserved2），不再支持切换`,
        hint: '到「开关」页使用工具仿真；需要全工具执行请用「工作」子系统',
      }, 409);
      return;
    }
    if (raw !== 'reserved2' && raw !== 'simulation') {
      sendJson({
        ok: false,
        code: 'MODE_INVALID',
        error: `运行模式固定为 reserved2（simulation 是它的历史拼写）；没有可切换的模式（收到 ${raw || '(空)'}）`,
        hint: '刷新页面后重试',
      }, 400);
      return;
    }
    sendJson({ ok: true, mode: 'reserved2', requested: raw, readonly: true, note: '运行模式固定为工具仿真（reserved2），不再支持切换。' });
  }

  async function sessionReset(req, res, url, sendJson) {
    const state = getState();
    const socialV2 = getSocialV2();
    const modelAppliedSessions = getModelAppliedSessions();
    const modelAppliedKeys = getModelAppliedKeys();
    const seenForwardIds = getSeenForwardIds();
    const body = await readBody(req);
    const key = String(body.key ?? '');
    if (!key || !state.sessions[key]) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
    bumpSessionEpoch();
    const oldSessionId = state.sessions[key];
    delete state.sessions[key];
    modelAppliedSessions.delete(oldSessionId);
    modelAppliedKeys.delete(oldSessionId);
    // 权限元数据必须与映射一起删除，否则会永久残留在 sessions.json 里。
    delete state.sessionPolicies[key];
    reverse.delete(oldSessionId);
    collectors.delete(oldSessionId);
    sendToolSucceededSessions.delete(oldSessionId);
    pendingSendToolCalls.delete(oldSessionId);
    v2TurnStartAt.delete(oldSessionId);
    turnLeaseNoted.delete(oldSessionId);
    toolCallNames.delete(oldSessionId);
    const pe = pending.get(key);
    if (pe) {
      clearTimeout(pe.timer);
      cancelPendingEntry(pe).catch(() => {});
    }
    pending.delete(key);
    queued.delete(key);
    queuedHintAt.delete(key);
    sessionPromises.delete(key);
    drainPromptQueue(key, '会话已重置');
    messageMediaStore.delete(key);
    clearSocialV2Timers(key);
    pendingWakeKeys.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
    wakeConfigMissCount.delete(key);
    forgetAgentToken(key);
    socialV2.conversations.delete(key);
    seenForwardIds.delete(key);
    saveSocialV2State();
    saveState();
    // 归档只隐藏会话，不终止 DSH 侧排队的工作；先清队列并取消当前回合。
    try { await withTimeout(api.stopSessionWork(oldSessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
    catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
    try { await withTimeout(api.workspace.archiveSession({ sessionId: oldSessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
    log(`控制台：已清除会话上下文 ${key}（旧会话 ${oldSessionId} 已停止并归档）`);
    sendJson({ ok: true, key, archived: oldSessionId });
  }

  async function workspaceReset(req, res, url, sendJson) {
    const state = getState();
    const socialV2 = getSocialV2();
    const seenForwardIds = getSeenForwardIds();
    bumpSessionEpoch();
    let archivedCount = 0;
    let stoppedCount = 0;
    try {
      // 新版 DSH 不再提供 workspace.list；改为扫描本桥接创建的会话目录并归档。
      // 只处理 cwd 位于 qq-bridge state/ 下的根会话；子代理会话由父会话管理，不能误归档。
      const list = unwrap(await withTimeout(api.sessions.list({}), DSH_CONTROL_TIMEOUT_MS, 'sessions.list'), 'session.list');
      const stateDir = path.resolve(STATE_DIR);
      const statePrefix = path.normalize(stateDir + path.sep);
      const normPath = (p) => path.normalize(String(p ?? '').replace(/\//g, path.sep));
      const isUnderState = (cwd) => process.platform === 'win32'
        ? cwd.toLowerCase().startsWith(statePrefix.toLowerCase())
        : cwd.startsWith(statePrefix);
      for (const item of list.items ?? []) {
        if (item.origin === 'subagent' || item.parentSessionId) continue;
        const cwd = normPath(item.cwd);
        if (isUnderState(cwd)) {
          // 归档只隐藏会话；必须先把 DSH 侧排队的工作清掉并取消当前回合。
          try { await withTimeout(api.stopSessionWork(item.sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); stoppedCount += 1; }
          catch (error) { log(`⚠️ 停止旧会话失败 ${item.sessionId}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
          try { await withTimeout(api.workspace.archiveSession({ sessionId: item.sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); archivedCount += 1; } catch {}
        }
      }
    } catch {}
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      cancelPendingEntry(entry).catch(() => {});
    }
    pending.clear();
    queued.clear();
    queuedHintAt.clear();
    sessionPromises.clear();
    drainAllPromptQueues('工作区已清空');
    messageMediaStore.clear();
    seenForwardIds.clear();
    clearAllSocialV2Timers();
    // 清空工作区 = 所有会话连同 token 一起作废，两张表整体清掉（比逐会话摘除更不容易漏）。
    socialV2.conversations.clear();
    CONVERSATION_TOKENS.clear();
    KNOWN_AGENT_TOKENS.clear();
    saveSocialV2State();
    state.sessions = {};
    state.sessionPolicies = {};
    reverse.clear();
    collectors.clear();
    sendToolSucceededSessions.clear();
    pendingSendToolCalls.clear();
    v2TurnStartAt.clear();
    toolCallNames.clear();
    saveState();
    try { fs.writeFileSync(ACTIVITY_LOG, ''); } catch {}
    log(`控制台：已清空 QQ 聊天工作区（停止 ${stoppedCount} 个、归档 ${archivedCount} 个会话，映射与活动日志已清空）`);
    sendJson({ ok: true, archivedCount, stoppedCount });
  }

  async function restart(req, res, url, sendJson) {
    sendJson({ ok: true, message: '正在重启桥接（若由守护窗口启动，5 秒后自动恢复）…' });
    scheduleRestart(() => {
      log('控制台：重启桥接');
      // 退出前落盘：SIGINT/SIGTERM 的收尾路径会 saveState()/saveSocialV2State()，
      // 而重启这条路径以前直接 process.exit，500ms 窗口内改动的唤醒配置/计数器会丢。
      try { saveState(); } catch (error) { log('重启前保存会话映射失败:', error?.message ?? error); }
      try { saveSocialV2State(); } catch (error) { log('重启前保存二代会话状态失败:', error?.message ?? error); }
      releaseLock();
      exit(0);
    });
  }

  return { mode, sessionReset, workspaceReset, restart };
}
