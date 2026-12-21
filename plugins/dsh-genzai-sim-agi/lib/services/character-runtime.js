/**
 * @file lib/services/character-runtime.js
 * @role 管理员投影 / 角色迁移 / 切换编排 / 桥接会话归档
 * @exports createCharacterRuntime
 * @note legacyMemoryEngine 是晚初始化的 let，必须 getter 注入。
 */
export function createCharacterRuntime(deps) {
  const {
    readQqConfig, readUnified, readBiliConfig, saveQqConfig,
    adminFromSources, normalizeAdmin, projectAdminSave,
    bridgeStatus, restartBridge, stopBridge, startBridge, callBridge,
    currentDshUrl,
    runtimeControl,
    readCurrentCharacter, characterDetail, beforeSwitchSnapshot,
    identitySwitch,
    migrateIfNeeded, resolvePersonaFile, memoryCardIdle, runMemoryCardMaintenance,
    getLegacyMemoryEngine, maskPath, readJson, writeJsonAtomic,
    QQ_STATE_DIR, MEMORY_DIR, BILI_DIR, BACKUP_DIR, pluginLog, fs, path,
  } = deps;
  for (const [name, value] of Object.entries({
    readQqConfig, readUnified, readBiliConfig, saveQqConfig,
    adminFromSources, normalizeAdmin, projectAdminSave,
    bridgeStatus, restartBridge, stopBridge, startBridge, callBridge,
    currentDshUrl, readCurrentCharacter, characterDetail, beforeSwitchSnapshot,
    identitySwitch,
    migrateIfNeeded, resolvePersonaFile, memoryCardIdle, runMemoryCardMaintenance,
    getLegacyMemoryEngine, maskPath, readJson, writeJsonAtomic,
    QQ_STATE_DIR, MEMORY_DIR, BILI_DIR, BACKUP_DIR, pluginLog, fs, path,
  })) {
    if (!value) throw new Error(`createCharacterRuntime: 缺少依赖 ${name}`);
  }
  if (typeof identitySwitch?.apply !== 'function') throw new Error('createCharacterRuntime: 缺少依赖 identitySwitch.apply');
  for (const name of ['getScheduler', 'setScheduler', 'getSchedulerStatus', 'setSchedulerStatus', 'startSchedulerNow']) {
    if (typeof runtimeControl?.[name] !== 'function') throw new Error(`createCharacterRuntime: 缺少依赖 runtimeControl.${name}`);
  }

  // 管理员称呼的存量修复：v0.7.2 及以前只把 ownerQQ 投影到 QQ config.json，
  // displayName/biliName/gentle 留在 unified，桥接独立进程读不到 → 叫“管理员”。
  // 启动时补一次投影（有变化才写），桥接在跑就重启让它重新读配置。
  function ensureAdminProjection() {
    try {
      const qqState = readQqConfig();
      const unifiedState = readUnified();
      const biliState = readBiliConfig();
      const unifiedAdmin = unifiedState.hasAdmin ? unifiedState.config?.admin : undefined;
      const sourceAdmin = unifiedAdmin ?? qqState.config?.admin;
      const current = adminFromSources({
        unified: { admin: sourceAdmin },
        qq: qqState.config,
        bili: biliState.config,
      });
      if (!current.qq && !current.biliMid) return;
      const next = normalizeAdmin(current);
      const prev = normalizeAdmin(qqState.config?.admin);
      if (JSON.stringify(prev) === JSON.stringify(next)) return;
      const planned = projectAdminSave({ current: next, qq: qqState.config });
      if (!planned.qq) return;
      saveQqConfig(planned.qq);
      pluginLog('管理员称呼已补齐到 QQ config.json（桥接重启后生效）');
      setTimeout(() => {
        void bridgeStatus().then((st) => {
          if (!st.running) return;
          return restartBridge({ dshWebUrl: currentDshUrl() });
        }).catch(() => {});
      }, 1500).unref?.();
    } catch (error) {
      pluginLog('管理员称呼投影失败（继续使用现有配置）：', error?.message ?? error);
    }
  }

  // ── 角色人格：启动迁移 + 切换编排 ───────────────────────────────────────
  // 迁移只做一次：有旧记忆/旧 B站 账本才建第一个角色；旧目录原样保留作冷备份。
  function ensureCharacterSystem() {
    if (process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION === '1') return { ok: true, skipped: true, reason: 'disabled' };
    try {
      const result = migrateIfNeeded({
        personaFile: resolvePersonaFile(),
        memoryDir: MEMORY_DIR,
        biliDir: BILI_DIR,
        stateDir: QQ_STATE_DIR(),
      });
      if (result.migrated) {
        pluginLog(`角色系统：已从旧数据迁移出「${result.character?.name ?? result.current?.name}」（备份 ${maskPath(result.backupDir)}）`);
        writeCharacterRolePointer();
        // 桥接可能已经在跑旧路径：给它一次重启，让它读新角色目录。
        setTimeout(() => { void bridgeStatus().then((st) => { if (st.running) return restartBridge({ dshWebUrl: currentDshUrl() }); }).catch(() => {}); }, 1500).unref?.();
      }
      return result;
    } catch (error) {
      pluginLog('角色系统迁移失败（继续用旧布局）：', error?.message ?? error);
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  function writeCharacterRolePointer() {
    const cur = readCurrentCharacter();
    if (!cur) return;
    const file = path.join(QQ_STATE_DIR(), 'current-role.json');
    const old = readJson(file, {}) ?? {};
    try {
      writeJsonAtomic(file, { role: cur.name, mode: old.mode === 'silent' ? 'silent' : 'active' });
    } catch (error) {
      pluginLog('写 current-role.json 失败：', error?.message ?? error);
    }
  }

  /** 先让桥接停掉全部旧会话（v1 + v2），再停进程；否则旧 DSH 回合可能带着旧人格继续发消息。 */
  async function stopAllBridgeSessions() {
    try {
      const listed = await callBridge('/api/sessions', { timeoutMs: 8000 });
      const sessions = Array.isArray(listed?.data?.sessions) ? listed.data.sessions : [];
      for (const item of sessions) {
        if (!item?.key) continue;
        await callBridge('/api/session/reset', { method: 'POST', body: { key: item.key }, timeoutMs: 15000 }).catch(() => {});
      }
      await callBridge('/api/socialV2/reset', { method: 'POST', timeoutMs: 20000 }).catch(() => {});
    } catch (error) {
      pluginLog('切换角色：停止旧桥接会话失败（继续停进程）：', error?.message ?? error);
    }
  }

  /** 切换角色前把桥接的会话映射挪走：新角色必须从空会话开始，不能带旧人格上下文。 */
  function archiveBridgeRuntimeState() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(BACKUP_DIR, `character-switch-${stamp}`);
    fs.mkdirSync(dir, { recursive: true });
    const files = ['sessions.json', 'social-v2.json'];
    const moved = [];
    for (const name of files) {
      const src = path.join(QQ_STATE_DIR(), name);
      try {
        if (!fs.existsSync(src)) continue;
        fs.renameSync(src, path.join(dir, name));
        moved.push(name);
      } catch (error) {
        pluginLog(`切换角色：归档 ${name} 失败：`, error?.message ?? error);
      }
    }
    return { dir, moved };
  }

  async function switchCharacterEverywhere(id) {
    const current = readCurrentCharacter();
    if (current && current.id === id) return { ok: true, already: true, current };
    const target = characterDetail(id).character;
    const skipPlatform = process.env.SURFCORE_DISABLE_PLATFORM_RESTART === '1';
    await memoryCardIdle();
    const wasRunning = skipPlatform ? false : (await bridgeStatus()).running;
    let schedulerWasRunning = !skipPlatform && Boolean(runtimeControl.getScheduler() && runtimeControl.getSchedulerStatus().running);
    try {
      if (schedulerWasRunning) {
        const scheduler = runtimeControl.getScheduler();
        try { await scheduler?.retire?.(); } catch (error) { pluginLog('切换角色：停 B站 会话失败：', error?.message ?? error); }
        runtimeControl.setScheduler(null);
        runtimeControl.setSchedulerStatus({ running: false, startedAt: null, lastError: null, lastTickAt: null });
      }
      if (wasRunning) {
        await stopAllBridgeSessions();
        const stopped = await stopBridge();
        if (!stopped.ok) {
          schedulerWasRunning = true;
          runtimeControl.startSchedulerNow({ manual: true });
          throw new Error(`切换失败：QQ 桥接没停下来（${stopped.error || stopped.message || '未知原因'}）`);
        }
      }
      // 到这里两个平台都停了：给旧角色拍切换前存档，然后**一次写两个指针**
      // （P60-R8：fleet 真源 + current 镜像由 identity-switch 同一入口写；不会再一边新一边旧）。
      if (current) beforeSwitchSnapshot(current.id);
      const switched = await identitySwitch.apply(id);
      if (switched?.ok === false) {
        throw new Error(switched.error || '切换失败：运行身份没写成');
      }
      writeCharacterRolePointer();
      const archived = archiveBridgeRuntimeState();
      // 先把新角色的记忆卡 prompt 生成好，再启动桥接/调度器，避免开头几条提示词读不到记忆。
      if (getLegacyMemoryEngine()) await runMemoryCardMaintenance({}).catch((error) => pluginLog('切换角色后整理记忆卡失败：', error?.message ?? error));
      if (wasRunning) {
        const started = await startBridge({ dshWebUrl: currentDshUrl() });
        if (!started.ok) pluginLog('切换角色：桥接重启失败（角色已切换，平台保持停止）：', started.error || started.message);
      }
      if (!skipPlatform) runtimeControl.startSchedulerNow({ manual: true });
      pluginLog(`角色已切换：${current?.name ?? '（无）'} → ${target.name}（epoch ${switched.current?.epoch}）`);
      return {
        ok: true,
        current: switched.current,
        previous: current,
        bridgeRestarted: wasRunning,
        archived,
        scheduler: runtimeControl.getSchedulerStatus(),
      };
    } catch (error) {
      pluginLog('角色切换失败：', error?.message ?? error);
      if (schedulerWasRunning && (!runtimeControl.getScheduler() || !runtimeControl.getSchedulerStatus().running)) runtimeControl.startSchedulerNow({ manual: true });
      throw error;
    }
  }

  return {
    ensureAdminProjection,
    ensureCharacterSystem,
    writeCharacterRolePointer,
    stopAllBridgeSessions,
    archiveBridgeRuntimeState,
    switchCharacterEverywhere,
  };
}
