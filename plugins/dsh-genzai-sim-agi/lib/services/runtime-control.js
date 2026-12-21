/**
 * @file lib/services/runtime-control.js
 * @role 平台自动启动开关 + B站生物钟启停/重置 + scheduler 状态持有
 * @exports createRuntimeControl
 * @note scheduler / schedulerStatus / biliSessionEpoch 是同一份运行时状态，通过 getter/setter
 *       继续供 characters/config 等已有 handler 使用，避免它们反向依赖本模块。
 */
import { subsystemModel } from '../../../../src/subsystems/model-config.js';
import { readSubsystemState } from '../../../../src/subsystems/state.js';
import { issuePrincipalToken } from '../../../../src/subsystems/principal.js';
import { SUBSYSTEM_IDS } from '../../../../src/subsystems/catalog.js';
// P58-R13：B站 提示词/会话身份按前台角色；单角色时解析结果与 current 相同。
import { setSchedulerCharacterResolver } from '../scheduler.js';

export function createRuntimeControl(deps) {
  const {
    ctx, readUnified, readCurrentCharacter,
    readForegroundCharacter = readCurrentCharacter,
    // P59-R13：B站 面钉在「账号主人」；不给 resolver 时退回前台角色（P58 行为）。
    resolveBiliRun = null,
    DSH_HOME, PROJECT_ROOT, BILI_CRED, BILI_MJS, BILI_WORKSPACE_TITLE, biliWorkspacePath,
    startScheduler, tokenBudget, orchestrator, pluginLog, fs, path,
    stateDir = '',
    readQqConfig = null,
  } = deps;  for (const [name, value] of Object.entries({
    ctx, readUnified, readCurrentCharacter, DSH_HOME, PROJECT_ROOT, BILI_CRED, BILI_MJS,
    BILI_WORKSPACE_TITLE, biliWorkspacePath, startScheduler, pluginLog, fs, path,
  })) {
    if (!value) throw new Error(`createRuntimeControl: 缺少依赖 ${name}`);
  }

  let scheduler = null;
  let schedulerStatus = { running: false, startedAt: null, lastError: null, lastTickAt: null };
  // 关闭温柔模式并丢弃上下文时递增：给 B站 一个全新 DSH sessionId，旧历史不再带入。
  let biliSessionEpoch = 0;

  function platformStartState() {
    const start = readUnified().config.platforms?.start ?? {};
    // 桌宠是第三方模块，不在第一方自动启动开关里。
    return {
      qq: start.qq === true,
      bili: start.bili === true,
      voice: start.voice === true,
      voicePack: start.voicePack === 'voice-cloud' ? 'voice-cloud' : 'voice-local',
    };
  }

  function platformStartEnabled(id) {
    return platformStartState()[id] === true;
  }

  /** 任何一个子系统开着（残留桥接策略用）；目录来自 catalog。 */
  function anySubsystemEnabled() {
    try {
      const subs = readQqConfig?.()?.config?.subsystems ?? {};
      return SUBSYSTEM_IDS.some((id) => subs?.[id]?.enabled === true);
    } catch {
      return false;
    }
  }

  function idleSchedulerStatus(reason = 'disabled') {
    return {
      running: false,
      disabled: !platformStartEnabled('bili'),
      reason,
      startedAt: null,
      lastError: null,
      lastTickAt: null,
      sessionId: schedulerStatus.sessionId ?? null,
    };
  }

  // B站生物钟：合体后由本插件接管（旧 dsh-bili-whale 会被停用）。
  // 抽成函数给「一键启动」复用：DSH 重启后插件加载时按平台开关决定是否自动启动，
  // 失败后也能手动拉起。
  function startSchedulerNow({ manual = false } = {}) {
    if (scheduler && schedulerStatus.running) return schedulerStatus;
    if (!manual && !platformStartEnabled('bili')) {
      schedulerStatus = idleSchedulerStatus('disabled');
      pluginLog('生物钟未自动启动：B站 自动启动关闭（开关页 B站 行）');
      return schedulerStatus;
    }
    // 没登录过 B站 就不要自动起会话：新用户第一次装完，60s 一次的 tick 只会空烧 token。
    // （凭据由扫码登录写入 BILI_CRED；用户登录后会自然启动。）
    if (!fs.existsSync(BILI_CRED)) {
      schedulerStatus = idleSchedulerStatus('not-logged-in');
      pluginLog('生物钟未启动：B站 还没登录（到「平台 · bilibili」扫码登录），避免空转消耗 token');
      return schedulerStatus;
    }
    try {
      // P59-R13：先按「B站 账号主人」解析；归属冲突/主人未启用/不存在 → 停 + 可读原因，不静默换人。
      let character = null;
      let biliOwner = null;
      let biliOwnerSource = '';
      let fallbackHint = '';
      if (typeof resolveBiliRun === 'function') {
        let run = null;
        try { run = resolveBiliRun(); } catch (error) {
          run = { ok: false, code: 'BILI_OWNER', error: String(error?.message ?? error) };
        }
        if (!run || run.ok !== true) {
          schedulerStatus = {
            running: false,
            disabled: false,
            reason: 'bili-owner',
            code: String(run?.code || 'BILI_OWNER'),
            lastError: String(run?.error || 'B站 账号归属不可用'),
            hint: String(run?.hint || ''),
            owner: run?.owner || null,
            startedAt: null,
            lastTickAt: null,
            sessionId: schedulerStatus.sessionId ?? null,
          };
          pluginLog(`生物钟未启动：${schedulerStatus.lastError}`);
          return schedulerStatus;
        }
        character = run.character || null;
        biliOwner = run.owner || null;
        biliOwnerSource = String(run.source || '');
        fallbackHint = String(run.hint || '');
      } else {
        character = readForegroundCharacter();
      }
      const baseSessionId = character ? `bili-whale-${character.id}` : 'bili-whale';
      // P65-R18-fix58：换段后的新会话 id 必须跨重启保留。以前重启会回到 base 的
      // `...-project`（可能正是上下文爆掉/被 block 的旧会话），导致主循环“叫不了 B站”。
      const defaultSessionId = `${biliSessionEpoch ? `${baseSessionId}-r${biliSessionEpoch}` : baseSessionId}-project`;
      let persistedBiliSession = '';
      try {
        const st = readSubsystemState(character?.dir, character?.id);
        persistedBiliSession = String(st?.biliPreferredSession || st?.sessions?.bili || '');
      } catch {}
      const sessionId = persistedBiliSession
        && persistedBiliSession !== defaultSessionId
        && persistedBiliSession.startsWith(`${baseSessionId}-`)
        ? persistedBiliSession
        : defaultSessionId;
      const biliWorkspace = biliWorkspacePath(PROJECT_ROOT);
      // P49-R5：B站 模型/强度/预设以 bridge.json 的 subsystems.bili 为准（与 supervisor 同源）。
      // 旧 data/config.json 的 bili.agentPreset 只做迁移兜底；不把 readUnified 当模型来源。
      let bridgeConfig = {};
      if (typeof readQqConfig === 'function') {
        try { bridgeConfig = readQqConfig()?.config ?? {}; } catch { bridgeConfig = {}; }
      } else {
        // 兼容旧宿主/单测没注入 readQqConfig：才退回 readUnified（生产路径 always 注入）。
        try { bridgeConfig = readUnified().config ?? {}; } catch { bridgeConfig = {}; }
      }
      const biliCfg = bridgeConfig?.subsystems?.bili ?? {};
      const legacyPreset = String(readUnified().config?.bili?.agentPreset ?? '').trim();
      const agentPreset = String(biliCfg.preset ?? '').trim() || legacyPreset || 'genzai-bili';
      const biliModel = subsystemModel({ subsystems: { bili: biliCfg } }, 'bili');
      // bridge 没配 model 时不把 DSH 默认 provider 塞进调度器（交给宿主按默认选）。
      const biliProvider = biliModel.model ? biliModel.provider : '';
      const principalToken = character?.dir ? issuePrincipalToken(character.dir, 'bili') : '';
      // P58-R13/P59-R13：调度器内部所有“当前角色”读取都走启动时解析出的主人
      // （单角色=current；主人换人由宿主 reconcile 停→按新主人重启）。
      const pinned = character || null;
      setSchedulerCharacterResolver(pinned ? () => pinned : readForegroundCharacter);
      scheduler = startScheduler(ctx, {
        dshHome: DSH_HOME,
        projectRoot: PROJECT_ROOT,
        biliMjs: BILI_MJS,
        // 新会话走 workspaceId；cwd 只作为旧版 DSH 没有 workspaceController 时的兜底。
        cwd: biliWorkspace,
        workspacePath: biliWorkspace,
        workspaceTitle: BILI_WORKSPACE_TITLE,
        sessionTitle: `${String(character?.name ?? 'B站').trim() || 'B站'} · ${new Date().toLocaleString('sv-SE').replace('T', ' ')}`,
        sessionId,
        agentPreset,
        model: biliModel.model,
        provider: biliProvider,
        effort: biliModel.effort,
        principalToken,
        tokenBudget,
        orchestrator,
        getContextTokens: (sid) => {
          try { return tokenBudget?.contextForSession?.(sid)?.tokens || 0; } catch { return 0; }
        },
        onSessionChanged: (id) => {
          schedulerStatus = { ...schedulerStatus, sessionId: String(id || '') };
        },
        stateDir,
        log: (message) => pluginLog(message),
      });
      schedulerStatus = {
        running: true, disabled: false, reason: '', startedAt: new Date().toISOString(),
        lastError: null, lastTickAt: null, sessionId, agentPreset,
        characterId: String(character?.id || ''),
        owner: biliOwner ? { id: String(biliOwner.id || ''), name: String(biliOwner.name || '') } : null,
        ownerSource: biliOwnerSource,
        ...(fallbackHint ? { hint: fallbackHint } : {}),
      };
      // 开关一开就确保项目工作区会话存在；不立刻 prompt，避免没到窗口时烧 token。
      Promise.resolve()
        .then(() => scheduler?.ensureSession?.())
        .then((result) => {
          if (result?.ok === false) throw new Error(result.error || 'B站会话创建失败');
          try {
            const s = scheduler?.status?.();
            if (s?.sessionId) schedulerStatus.sessionId = s.sessionId;
            if (s?.cwd) schedulerStatus.cwd = s.cwd;
          } catch {}
        })
        .catch((error) => {
          schedulerStatus.lastError = String(error?.message ?? error);
          pluginLog(`B站会话预创建失败：${schedulerStatus.lastError}`);
        });
      pluginLog(`生物钟已启动（会话 ${sessionId}）`);
    } catch (error) {
      schedulerStatus.lastError = String(error?.message ?? error);
      pluginLog('生物钟启动失败：', schedulerStatus.lastError);
    }
    return schedulerStatus;
  }

  function stopSchedulerNow() {
    const wasRunning = Boolean(scheduler && schedulerStatus.running);
    try { scheduler?.stop?.(); } catch (error) {
      pluginLog('生物钟停止失败：', String(error?.message ?? error));
    }
    scheduler = null;
    schedulerStatus = { running: false, startedAt: null, lastError: null, lastTickAt: null };
    if (wasRunning) pluginLog('生物钟已停止');
    return { ok: true, wasRunning, scheduler: schedulerStatus };
  }

  // 显式“丢弃上下文”：给 B站 换一个新的 DSH sessionId，旧历史不会被新会话读取。
  // 只停/起重启调度器，不删除 B站 的观看历史/行为账本；丢的是模型对话上下文。
  async function resetBiliSchedulerSession() {
    if (!scheduler || !schedulerStatus.running) return { reset: false, reason: 'not-running' };
    try { await scheduler?.retire?.(); } catch (error) {
      pluginLog('B站 旧会话退役失败（继续换新会话）：', String(error?.message ?? error));
    }
    scheduler = null;
    schedulerStatus = idleSchedulerStatus('reset');
    biliSessionEpoch = Date.now();
    const next = startSchedulerNow({ manual: true });
    return { reset: true, sessionId: next?.sessionId ?? null, started: next?.running === true };
  }

  return {
    platformStartState,
    platformStartEnabled,
    anySubsystemEnabled,
    startSchedulerNow,
    stopSchedulerNow,
    resetBiliSchedulerSession,
    getScheduler: () => scheduler,
    setScheduler: (value) => { scheduler = value; },
    getSchedulerStatus: () => schedulerStatus,
    setSchedulerStatus: (value) => { schedulerStatus = value; },
  };
}
