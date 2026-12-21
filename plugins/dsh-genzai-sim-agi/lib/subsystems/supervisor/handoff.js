/**
 * @file lib/subsystems/supervisor/handoff.js
 * @role 上下文交接：到线提醒、写 handoff + 建新会话 + 首条交接提示、主人手动交接。
 * @exports mountHandoff
 * @note P64-R14 结构拆分：本域沿用拆分前的同一实现，跨域调用统一走 ctx.fns.*，行为不变。
 */
import { issuePrincipalToken } from '../../../../../src/subsystems/principal.js';
import { readSubsystemState, patchSubsystemState, appendSubsystemAudit, clearDesiredHandoff } from '../../../../../src/subsystems/state.js';
import { subsystemWorkspacePath, formatSessionTitle } from '../../../../../src/subsystems/registry.js';
// P41-fix1：工具面代际（改名后旧主循环会话要自动退役，见 src/tool-scope.js 的 TOOL_GENERATION）。
import { TOOL_GENERATION } from '../../../../../src/tool-scope.js';
// P58-R5：技巧按场景书单注入（书号+标题+什么时候用；会话内去重 + 6 小时冷却）。
import { SKILL_HINT } from '../../../../../src/skill-hint.js';
import { buildMainBootstrapPrompt } from '../main-runtime.js';
import { resolveSubsystemModel } from '../../../../../src/subsystems/model-config.js';
import { writeHandoff, buildAutoHandoff, handoffDecision } from '../../../../../src/subsystems/handoff.js';
import { PROJECT_ROOT, RETRY_AFTER_ERROR_MS } from './ctx.js';

export function mountHandoff(ctx) {
  const {
    runtime,
    sessions,
    wakeGate,
    state,
    readCurrentCharacter,
    characterPaths,
    pluginLog,
    innerStateService,
    characterDirOf,
    ownerNameOf,
    noteMainAwake,
    runAsMain,
    config,
    mainCfg,
    mainEnergyLineFor,
    activeCommands,
    mainSessionId,
  } = ctx;

  function maybeRequestHandoff(characterId = '') {
    return runAsMain(characterId, () => maybeRequestHandoffUnscoped());
  }

  async function maybeRequestHandoffUnscoped() {
    if (!runtime.main.running || !runtime.main.sessionId || runtime.main.handoffing) return false;
    if (!runtime.main.chDir || !runtime.main.characterId) return false;
    if (Date.now() < Number(runtime.main.nextHandoffAt || 0)) return false;
    const main = mainCfg();
    // P74-S7 R23：默认单会话持续 + DSH 原生提前压缩；旧的 300k/350k 固定线不再触发自动强制交接。
    // 手动 handoffMain/resetMain、工具/模型代际、角色切换、会话损坏/压缩失败兜底不受影响。
    if (main.singleSession !== false) return false;
    const budget = Math.max(20000, Number(main.contextBudgetTokens) || 300000);
    const forceAtTokens = Math.max(budget, Number(main.forceAtTokens) || 350000);
    const tokens = Number(runtime.main.contextTokens) || 0;
    if (tokens <= 0) return false;
    let state = null;
    try { state = readSubsystemState(runtime.main.chDir, runtime.main.characterId); } catch {}
    const due = state?.mainHandoffDue;
    const now = Date.now();
    if (!due && tokens >= budget) {
      try {
        patchSubsystemState(runtime.main.chDir, runtime.main.characterId, (next) => {
          next.mainHandoffDue = { at: new Date(now).toISOString(), tokens, budget };
          next.mainHandoffNudges = 0;
          next.mainContextTokens = tokens;
          return next;
        });
        appendSubsystemAudit(runtime.main.chDir, { action: 'main-handoff-due', by: 'supervisor', tokens, budget });
      } catch {}
      if (Number(state?.mainWaitingSince) > 0) {
        try {
          patchSubsystemState(runtime.main.chDir, runtime.main.characterId, (next) => {
            next.mainWakeAt = Date.now();
            return next;
          });
        } catch {}
      } else if (!wakeGate.peek()) {
        wakeGate.enqueue({ reason: 'handoff', detail: `上下文约 ${Math.round(tokens / 10000)} 万，先写交接再换会话`, at: now });
      }
      return false;
    }
    if (!due) return false;
    // P34-R5：到 30 万提醒；到 35 万（或超 5 分钟）才强制。
    const decision = handoffDecision({
      tokens, budget, forceAtTokens, nudges: state?.mainHandoffNudges, dueAt: due.at, now,
    });
    if (decision.force) {
      return await performHandoff({ summary: '', by: 'auto', reason: 'auto-context' });
    }
    return false;
  }

  function performHandoff(opts = {}) {
    return runAsMain(String(opts?.characterId ?? ''), () => performHandoffUnscoped(opts));
  }

  async function performHandoffUnscoped({ summary = '', by = 'main', reason = 'handoff', force = false } = {}) {
    if (runtime.main.handoffing) return { ok: false, code: 'MAIN_HANDOFF_BUSY', error: '正在交接，稍后重试' };
    if (runtime.main.delivering) return { ok: false, code: 'MAIN_HANDOFF_BUSY', error: '正在投递提示词，稍后重试' };
    if (!runtime.main.running || !runtime.main.sessionId) return { ok: false, code: 'MAIN_NOT_RUNNING', error: '主循环没有在运行' };
    if (!force && Date.now() < Number(runtime.main.nextHandoffAt || 0)) {
      return { ok: false, code: 'MAIN_HANDOFF_COOLDOWN', error: '交接冷却中，稍后再试' };
    }
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    if (!current?.character?.id) return { ok: false, code: 'MAIN_NO_CHARACTER', error: '还没有当前角色' };
    const chDir = current.dir;
    const character = current.character;
    const oldSession = runtime.main.sessionId;
    runtime.main.handoffing = true;
    try {
      // P14-R7：旧会话无论“回合是否在跑”都要 abort。旧会话可能正卡在 wait 里，
      // turn.active 为 false 并不代表它不会再醒——只取消当前回合会留下第二个主循环。
      try { await sessions.cancel(oldSession); } catch {}
      runtime.main.turn = { active: false, startedAt: 0, endedAt: Date.now(), turn: 0 };
      const cfg = config();
      const commands = activeCommands(chDir);
      const inner = (() => { try { return innerStateService?.snapshot?.(character.id)?.state ?? null; } catch { return null; } })();
      const lastThought = inner?.thoughts?.pinned?.[0]?.text || inner?.thoughts?.stream?.[0]?.text || '';
      const text = String(summary ?? '').trim()
        || buildAutoHandoff({ commands, inner, lastThought, now: Date.now() });
      const saved = writeHandoff(chDir, {
        summary: text, by, fromSession: oldSession, tokens: runtime.main.contextTokens,
      });
      if (saved.ok === false) return saved;
      try { innerStateService?.appendHandoffThought?.(character.id, text); } catch {}
      let newId = `${mainSessionId(character.id)}-${Date.now().toString(36)}`;
      const session = await sessions.ensureSession({
        sessionId: newId,
        workspacePath: subsystemWorkspacePath(PROJECT_ROOT, 'main'),
        title: 'GENZAI-主循环',
        sessionTitle: formatSessionTitle(character.name, Date.now()),
        preset: 'genzai-main',
      });
      if (!session.ok) {
        runtime.main.nextHandoffAt = Date.now() + RETRY_AFTER_ERROR_MS;
        runtime.main.error = session.error || '交接时新会话创建失败';
        return { ok: false, code: 'MAIN_HANDOFF_SESSION', error: runtime.main.error };
      }
      // P75-S4-R9：新 id 被宿主另铸时采用返回的实际 id，之后全部以它为准。
      newId = String(session.sessionId || newId);
      const mainModel = resolveSubsystemModel(cfg, 'main');
      if (sessions.selectModel && (mainModel.configured || mainModel.effort)) {
        try {
          const selected = await sessions.selectModel({
            sessionId: newId, effort: mainModel.effort, provider: mainModel.provider, model: mainModel.model,
          });
          if (selected?.ok === false) pluginLog(`[subsystems] 交接后模型未应用：${selected.error || selected.code}`);
          runtime.main.effort = selected?.effort || mainModel.effort || '';
          runtime.main.model = selected?.model || mainModel.model || '';
        } catch (error) {
          pluginLog(`[subsystems] 交接后模型异常：${String(error?.message ?? error)}`);
        }
      }
      const token = issuePrincipalToken(chDir, 'main');
      // 新会话在投递期间先标成 pending，避免 session/event 兜底把它误判成旧会话。
      runtime.main.pendingSessionId = newId;
      // P58-R3：换段后的新会话同样先给一次内心（焦点 3 + 置顶心念 2 + 情绪一行）。
      const handoffInner = ctx.fns.innerSummary(chDir, character.id, 'bootstrap');
      // P58-R5：换段后的新会话也按首轮给一次本场景书单。
      const handoffSkills = ctx.fns.skillHintFor(chDir, 'main', newId, SKILL_HINT.firstLimit);
      // P62-R11：换段首启也带一行额度/峰谷/睡醒。
      const handoffEnergy = await mainEnergyLineFor(chDir, character.id);
      // P76-S9：换段后的新会话同样给当前能力概况（和 bootstrap 同源）。
      const handoffCapabilityCard = await ctx.capabilityCardFor?.({ fresh: true }) || '';
      const prompt = buildMainBootstrapPrompt({
        characterName: character.name ?? '',
        owner: ownerNameOf(cfg, chDir),
        characterId: character.id,
        token,
        config: cfg,
        characterDir: chDir,
        handoff: saved.handoff,
        innerBlock: handoffInner.text,
        skillHintBlock: handoffSkills.text,
        energyLine: handoffEnergy,
        capabilityCard: handoffCapabilityCard,
        daily: true,
        sessionId: newId,
      });
      let delivered = await sessions.prompt(newId, prompt);
      if (!delivered.ok) {
        // P61-R10：交接引导投递失败重试一次（只重投到同一个新会话，不换会话/不重启）；
        // 两次都失败才回退报错，并留审计说明。
        try {
          appendSubsystemAudit(chDir, {
            action: 'main-handoff-prompt-retry', by, reason, sessionId: newId,
            code: String(delivered.code || ''), error: String(delivered.error || '').slice(0, 200),
          });
        } catch {}
        pluginLog(`[subsystems] 交接引导投递失败，重试一次：${delivered.error || delivered.code || ''}`);
        delivered = await sessions.prompt(newId, prompt);
      }
      if (!delivered.ok) {
        try {
          appendSubsystemAudit(chDir, {
            action: 'main-handoff-prompt-failed', by, reason, sessionId: newId,
            code: String(delivered.code || ''), error: String(delivered.error || '').slice(0, 200),
          });
        } catch {}
        runtime.main.nextHandoffAt = Date.now() + RETRY_AFTER_ERROR_MS;
        runtime.main.error = delivered.error || '交接引导投递失败';
        return { ok: false, code: 'MAIN_HANDOFF_PROMPT', error: runtime.main.error };
      }
      const tokensBefore = Number(runtime.main.contextTokens) || 0;
      runtime.main.sessionId = newId;
      runtime.main.chDir = chDir;
      runtime.main.characterId = character.id;
      ctx.fns.commitSkillHintsFor(chDir, character.id, handoffSkills);
      runtime.main.contextTokens = 0;
      runtime.main.contextUpdatedAt = 0;
      runtime.main.turn = { active: false, startedAt: 0, endedAt: Date.now(), turn: 0 };
      runtime.main.lastPromptAt = Date.now();
      runtime.main.lastThinkAt = Date.now();
      runtime.main.lastTrigger = 'handoff';
      noteMainAwake(chDir, runtime.main.lastPromptAt);
      runtime.main.error = '';
      runtime.main.nextHandoffAt = 0;
      runtime.main.needsStartupPrompt = false;
      // P61-R10：换段后新会话还没进 wait；清掉旧会话的 wait 标记与离线计时，
      // 让看门狗从这一刻重新计 60 秒（交接后没回 wait 也能被同一条看门狗拉回）。
      runtime.main.offlineSince = 0;
      runtime.main.offlineLastFireAt = 0;
      runtime.main.offlineFires = [];
      wakeGate.reset();
      wakeGate.markDelivered({ at: runtime.main.lastPromptAt, reason: 'startup' });
      try {
        patchSubsystemState(chDir, character.id, (state) => {
          state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
          state.sessions.main = newId;
          state.sessions.mainCharacter = character.id;
          state.mainSessionToolGen = TOOL_GENERATION;
          state.mainBootstrapped = newId;
          state.lastMainPromptAt = runtime.main.lastPromptAt;
          // P63-R10：记「已消费的版本」= 这份 handoff 自己的 at（原来写此刻时间，和 at 差几秒，
          // 害得同会话二次交接永远判不出「已给过」）。bootstrap 分支本来就是这么写的（见上）。
          state.lastHandoffAt = saved.handoff.at;
          state.mainContextTokens = 0;
          state.mainHandoffDue = null;
          state.mainHandoffNudges = 0;
          // 旧会话可能正卡在 wait 里；新会话的 wait 由它自己重新进。
          state.mainWaitingSince = 0;
          return state;
        });
      } catch {}
      ctx.fns.commitInnerInject(chDir, character.id, handoffInner, 'bootstrap');
      try { clearDesiredHandoff(chDir); } catch {}
      try {
        if (oldSession && oldSession !== newId) await sessions.archive(oldSession);
      } catch {}
      appendSubsystemAudit(chDir, {
        action: 'main-handoff', by, reason, fromSession: oldSession, toSession: newId,
        tokens: tokensBefore, summaryChars: saved.handoff.summary.length,
      });
      pluginLog(`[subsystems] 主循环已交接：${oldSession} → ${newId}`);
      return { ok: true, fromSession: oldSession, sessionId: newId, handoff: saved.handoff };
    } finally {
      runtime.main.handoffing = false;
      runtime.main.pendingSessionId = '';
    }
  }

  async function handoffMain(summary = '') {
    return performHandoff({ summary, by: 'owner', reason: 'owner-request', force: true });
  }

  ctx.fns.maybeRequestHandoff = maybeRequestHandoff;
  ctx.fns.performHandoff = performHandoff;
  ctx.fns.handoffMain = handoffMain;
}
