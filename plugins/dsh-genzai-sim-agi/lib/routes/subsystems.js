/**
 * @file lib/routes/subsystems.js
 * @role 总控状态 API：开关页读子系统运行态；批量应用开关；保存后触发一次 reconcile
 * @exports createSubsystemsHandler
 * @depends ../subsystems/supervisor.js（由 index 注入）、src/subsystems/apply.js
 * @note 开关写入口有两条：旧的 /config（兼容）与这里新增的 action=apply（开关页用，轻量）。
 * @ai 改这个文件前：① 不要在 GET 里启动进程；② 失败带 code/hint；③ 不返回令牌。
 */
import { readJsonObject } from '../plugin-utils.js';
import { subsystemsConfig } from '../../../../src/subsystems/config.js';
import { planSubsystemApply, SUBSYSTEM_IDS } from '../../../../src/subsystems/apply.js';
// P54-R3：页面上的「收」「收一下」「去交接」直接复用 R2 的同一批函数（不另写一套判定）。
import { readCommands, commandSummary, reclaimStaleRunning, reclaimDecision } from '../../../../src/subsystems/commands.js';
import { readSubsystemState, patchSubsystemState, appendSubsystemAudit, patchDesiredHandoff } from '../../../../src/subsystems/state.js';
import { turnRecoverRequestValid } from '../../../../src/subsystems/turn-watchdog.js';

export function createSubsystemsHandler({
  json, readBody, supervisor, readQqConfig, saveQqConfig, pluginLog = () => {},
  statusCache = null, readCurrentCharacter = null, characterPaths = null,
}) {
  if (!supervisor) throw new Error('createSubsystemsHandler: 缺少 supervisor');
  if (typeof readQqConfig !== 'function' || typeof saveQqConfig !== 'function') {
    throw new Error('createSubsystemsHandler: 缺少 readQqConfig/saveQqConfig');
  }

  /** 当前角色目录（页面动作要用）；拿不到给 ok:false，由调用方转成可读错误。 */
  function currentDir() {
    try {
      const current = typeof readCurrentCharacter === 'function' ? readCurrentCharacter() : null;
      if (!current?.id) return { ok: false, dir: '', character: null };
      const dir = current.dir
        || (typeof characterPaths === 'function' ? characterPaths(current.id)?.dir : '');
      return { ok: Boolean(dir), dir: String(dir ?? ''), character: current };
    } catch {
      return { ok: false, dir: '', character: null };
    }
  }

  return async function handleSubsystems(req, res) {
    if (req.method === 'GET') {
      json(res, 200, supervisor.status());
      return;
    }
    const body = await readJsonObject(readBody, req);
    const action = String(body?.action ?? 'reconcile');
    if (action === 'status') {
      json(res, 200, supervisor.status());
      return;
    }
    if (action === 'apply') {
      const raw = body?.switches;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        json(res, 400, {
          ok: false, code: 'SUBSYSTEM_SWITCH_EMPTY', error: '没有选择要改的子系统',
          hint: '至少勾选一个再点启动/停止',
        });
        return;
      }
      const unknown = Object.keys(raw).filter((id) => !SUBSYSTEM_IDS.includes(id));
      if (unknown.length) {
        json(res, 400, {
          ok: false, code: 'SUBSYSTEM_SWITCH_UNKNOWN', error: `未知开关：${unknown.join(' / ')}`,
          hint: `只支持 ${SUBSYSTEM_IDS.join(' / ')}`,
        });
        return;
      }
      const cfg = readQqConfig().config ?? {};
      const subs = subsystemsConfig(cfg);
      const current = Object.fromEntries(SUBSYSTEM_IDS.map((id) => [id, subs[id]?.enabled === true]));
      const currentModes = Object.fromEntries(SUBSYSTEM_IDS.map((id) => [id, subs[id]?.mode ?? 'off']));
      const plan = planSubsystemApply({ current, target: raw, currentModes });
      if (!plan.ok) {
        json(res, plan.code === 'MAIN_REQUIRED' ? 409 : 400, plan);
        return;
      }
      const result = {
        ok: true, action: 'apply', changed: plan.changed, switches: plan.switches,
        autoEnabled: plan.autoEnabled, applying: false, saved: false,
      };
      if (plan.changed.length) {
        const saved = saveQqConfig({ subsystems: plan.patch });
        if (saved?.conflict) {
          json(res, 409, {
            ok: false, code: 'CONFIG_STALE', error: '配置已被别处修改，本次开关没有写入',
            hint: '点「重新读取」拿到最新配置后再点一次',
          });
          return;
        }
        result.saved = true;
        result.applying = true;
        statusCache?.invalidate?.('');
        try {
          supervisor.recordSwitchApply?.({
            switches: plan.switches, changed: plan.changed, autoEnabled: plan.autoEnabled,
          });
        } catch (error) {
          pluginLog(`[subsystems] 开关审计写入失败：${String(error?.message ?? error).slice(0, 160)}`);
        }
        // 建会话/起桥接在后台跑，接口立即返回，避免页面再等 reconcile。
        try { void supervisor.reconcile().catch(() => {}); } catch {}
      }
      json(res, 200, result);
      return;
    }
    if (action === 'self-work') {
      // P62-R13：开关页的小状态卡用（只读 + 一个开关）。默认关；打开后 supervisor 才会排/唤醒。
      if (typeof body?.enabled !== 'boolean') {
        json(res, 400, {
          ok: false, code: 'SELF_WORK_ENABLED', error: 'self-work 需要 enabled=true/false',
          hint: '这是「自选任务」总开关；只写 subsystems.main.selfWork.enabled，不动别的键',
        });
        return;
      }
      const cfg = readQqConfig().config ?? {};
      const cfgMain = cfg?.subsystems?.main && typeof cfg.subsystems.main === 'object' ? cfg.subsystems.main : {};
      const selfWork = {
        ...(cfgMain.selfWork && typeof cfgMain.selfWork === 'object' ? cfgMain.selfWork : {}),
        enabled: body.enabled === true,
      };
      const saved = saveQqConfig({ subsystems: { main: { ...cfgMain, selfWork } } });
      if (saved?.conflict) {
        json(res, 409, {
          ok: false, code: 'CONFIG_STALE', error: '配置已被别处修改，本次自选任务开关没有写入',
          hint: '点「重新读取」拿到最新配置后再点一次',
        });
        return;
      }
      statusCache?.invalidate?.('');
      const dir = currentDir();
      if (dir.ok) {
        try {
          appendSubsystemAudit(dir.dir, {
            action: 'self-work-toggle', by: 'owner', enabled: body.enabled === true,
          });
        } catch {}
      }
      let selfWorkStatus = null;
      try { selfWorkStatus = supervisor.status()?.main?.selfWork ?? null; } catch {}
      json(res, 200, { ok: true, enabled: body.enabled === true, selfWork: selfWorkStatus });
      return;
    }
    if (action === 'intent-config') {
      // P63-R5/R6：开关页小卡用（只读 + 一个开关）。默认关；只写 subsystems.main.intent.enabled，
      // 不动别的键；保存路径/锁与 self-work 开关完全一致。
      if (typeof body?.enabled !== 'boolean') {
        json(res, 400, {
          ok: false, code: 'INTENT_ENABLED', error: 'intent-config 需要 enabled=true/false',
          hint: '这是「自主意图」总开关；只写 subsystems.main.intent.enabled，不动别的键',
        });
        return;
      }
      const cfg = readQqConfig().config ?? {};
      const cfgMain = cfg?.subsystems?.main && typeof cfg.subsystems.main === 'object' ? cfg.subsystems.main : {};
      const intent = {
        ...(cfgMain.intent && typeof cfgMain.intent === 'object' ? cfgMain.intent : {}),
        enabled: body.enabled === true,
      };
      const saved = saveQqConfig({ subsystems: { main: { ...cfgMain, intent } } });
      if (saved?.conflict) {
        json(res, 409, {
          ok: false, code: 'CONFIG_STALE', error: '配置已被别处修改，本次自主意图开关没有写入',
          hint: '点「重新读取」拿到最新配置后再点一次',
        });
        return;
      }
      statusCache?.invalidate?.('');
      const dir = currentDir();
      if (dir.ok) {
        try {
          appendSubsystemAudit(dir.dir, {
            action: 'intent-toggle', by: 'owner', enabled: body.enabled === true,
          });
        } catch {}
      }
      let intentStatus = null;
      try { intentStatus = supervisor.status()?.main?.intent ?? null; } catch {}
      json(res, 200, { ok: true, enabled: body.enabled === true, intent: intentStatus });
      return;
    }
    if (action === 'reset-main') {
      const result = await supervisor.resetMain();
      json(res, result.ok ? 200 : 500, result);
      return;
    }
    if (action === 'handoff-main') {
      if (typeof supervisor.handoffMain !== 'function') {
        json(res, 503, { ok: false, code: 'SUBSYSTEM_RUNTIME', error: '总控没有接主循环交接' });
        return;
      }
      const result = await supervisor.handoffMain(String(body?.summary ?? ''));
      json(res, result.ok ? 200 : 409, result);
      return;
    }
    if (action === 'wake-main') {
      // P74-R8：life=sleeping 时走主人立刻唤醒（lifeService.wakeNow by:'owner'，真正醒来并同会话继续）；
      // 醒着时保留既有“叫一下”语义（wakeMain manual）。本路由沿用 DSH 控制台鉴权（仅主人控制面）。
      let characterId = '';
      try {
        const cur = typeof readCurrentCharacter === 'function' ? readCurrentCharacter() : null;
        characterId = String(cur?.id || '');
        const states = typeof supervisor.lifeStatus === 'function' ? supervisor.lifeStatus() : [];
        const mine = Array.isArray(states) ? states.find((s) => String(s?.characterId || '') === characterId) : null;
        if (mine?.sleeping === true && typeof supervisor.lifeWakeNow === 'function') {
          const woke = await supervisor.lifeWakeNow(characterId);
          json(res, woke?.ok === false ? 403 : 200, woke);
          return;
        }
      } catch {}
      if (typeof supervisor.wakeMain !== 'function') {
        json(res, 503, { ok: false, code: 'SUBSYSTEM_RUNTIME', error: '总控没有接主循环叫醒' });
        return;
      }
      const result = await supervisor.wakeMain({ reason: 'manual' });
      json(res, result.ok ? 200 : 409, result);
      return;
    }
    if (action === 'reclaim') {
      // P54-R3：工作页「收」。和宿主 tick / 桥接手动入口共用 reclaimStaleRunning；
      // 这里不另外判阈值，判定函数只读时用 reclaimDecision（dryRun 也只读）。
      const where = currentDir();
      if (!where.ok) {
        json(res, 409, { ok: false, code: 'SUBSYSTEM_NO_CHARACTER', error: '还没有当前角色', hint: '先在「角色卡」页新建/选择一个角色' });
        return;
      }
      const commandId = String(body?.commandId ?? body?.id ?? '').trim();
      const dryRun = body?.dryRun === true;
      let command = null;
      if (commandId) {
        command = readCommands(where.dir).items.find((item) => item.id === commandId) ?? null;
        if (!command) { json(res, 404, { ok: false, code: 'COMMAND_NOT_FOUND', error: '命令不存在' }); return; }
        if (command.reclaimedAt) {
          json(res, 409, {
            ok: false, code: 'COMMAND_ALREADY_RECLAIMED',
            error: `命令已经回收过（${String(command.reclaimedAt).slice(0, 19)}）`,
            hint: '回收是幂等的：同一张单只收一次，不用再点',
          });
          return;
        }
      }
      const cfg = readQqConfig().config ?? {};
      const result = reclaimStaleRunning(where.dir, {
        ids: commandId ? [commandId] : null,
        apply: dryRun !== true,
        config: cfg,
        by: 'owner',
      });
      if (result.ok !== true) { json(res, result.status || 500, result); return; }
      const updated = commandId
        ? readCommands(where.dir).items.find((item) => item.id === commandId) ?? null
        : null;
      const reason = commandId && result.reclaimed === 0
        ? reclaimDecision(command, { config: cfg }).reason
        : '';
      json(res, 200, {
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
      // P54-R3：可靠性卡「收一下」。判定用宿主 status.reliability.turn（与自动同一份口径），
      // 执行走 supervisor.maybeRecoverStuckTurn；桥接写 state 的路子仍在（手动请求文件）。
      const mode = String(body?.mode ?? '').trim();
      if (mode !== 'safe' && mode !== 'restart') {
        json(res, 400, {
          ok: false, code: 'TURN_RECOVER_MODE', error: 'mode 必须是 safe 或 restart',
          hint: 'safe=发一次提醒；restart=停当前回合重开（会话与消息保留）',
        });
        return;
      }
      const where = currentDir();
      if (!where.ok) {
        json(res, 409, { ok: false, code: 'SUBSYSTEM_NO_CHARACTER', error: '还没有当前角色', hint: '先在「角色卡」页新建/选择一个角色' });
        return;
      }
      let status = null;
      try { status = supervisor.status(); } catch {}
      const turn = status?.reliability?.turn ?? {};
      if (status?.main?.running !== true) {
        json(res, 409, {
          ok: false, code: 'TURN_NOT_STUCK', error: '主循环没在跑，没有卡住的回合',
          hint: '先到开关页把主循环打开',
        });
        return;
      }
      const characterId = String(where.character.id);
      const state = readSubsystemState(where.dir, characterId);
      if (turnRecoverRequestValid(state.mainRecoverRequest)) {
        json(res, 409, {
          ok: false, code: 'TURN_RECOVER_BUSY', error: '上一次恢复请求还在排队（宿主没执行完）',
          hint: '等 10 秒再看；别连点',
        });
        return;
      }
      if (turn.stuck !== true) {
        json(res, 409, {
          ok: false, code: 'TURN_NOT_STUCK', error: '当前回合没卡住，不需要恢复',
          idleMs: Number(turn.lastProgressMs) || 0,
          thresholdMs: Number(turn.thresholdMs) || 0,
          hint: turn.waiting ? '正在 wait，等它自己超时返回' : '回合还在推进；真卡住会在阈值后提示',
        });
        return;
      }
      if (mode === 'safe' && Number(turn.episodeAt) > 0) {
        json(res, 409, {
          ok: false, code: 'TURN_RECOVER_BUSY', error: '这一回合已经安全恢复过一次',
          hint: '再等一会儿；还不动就用「停一下重开」',
        });
        return;
      }
      const now = Date.now();
      patchSubsystemState(where.dir, characterId, (next) => {
        next.mainRecoverRequest = { mode, at: now, by: 'owner' };
        return next;
      });
      appendSubsystemAudit(where.dir, {
        action: 'turn-recover-request', by: 'owner', mode,
        idleMs: Number(turn.lastProgressMs) || 0, thresholdMs: Number(turn.thresholdMs) || 0,
        waiting: turn.waiting === true,
      });
      let executed = null;
      try {
        if (typeof supervisor.maybeRecoverStuckTurn === 'function') {
          executed = await supervisor.maybeRecoverStuckTurn({ now });
        }
      } catch (error) {
        pluginLog(`[subsystems] 手动卡住恢复失败：${String(error?.message ?? error).slice(0, 160)}`);
      }
      json(res, 200, {
        ok: true, queued: true, mode,
        idleMs: Number(turn.lastProgressMs) || 0,
        thresholdMs: Number(turn.thresholdMs) || 0,
        waiting: turn.waiting === true,
        executed: executed?.action || 'queued',
        hint: mode === 'restart'
          ? '已停当前回合、起新回合；会话与消息都保留'
          : '已发一次「先收一下」提醒；不会 kill 进程',
      });
      return;
    }
    if (action === 'handoff') {
      // P54-R3：交接看板「去交接」。主循环立即换段；画画/B站写 desired 槽由宿主/调度消费。
      // QQ 必须有具体群/私聊 key，页面不代替主人选会话。
      const target = String(body?.target ?? 'main').trim();
      if (!['main', 'paint', 'bili'].includes(target)) {
        json(res, 400, {
          ok: false, code: 'SUBSYSTEM_HANDOFF_TARGET',
          error: `页面不能直接给 ${target || '空'} 交接`,
          hint: 'QQ 交接要在对应群/私聊里发起；主循环/画画/B站 可以从这里交接',
        });
        return;
      }
      const summary = String(body?.summary ?? '').trim().slice(0, 1200)
        || (target === 'main'
          ? ''
          : '（主人在开关页点了交接）上一段按计划收在这里；下一步接着最近的命令/规划做。');
      if (target === 'main') {
        if (typeof supervisor.handoffMain !== 'function') {
          json(res, 503, { ok: false, code: 'SUBSYSTEM_RUNTIME', error: '总控没有接主循环交接' });
          return;
        }
        const result = await supervisor.handoffMain(summary);
        json(res, result.ok ? 200 : 409, { ...(result || {}), ok: result?.ok === true, target });
        return;
      }
      const where = currentDir();
      if (!where.ok) {
        json(res, 409, { ok: false, code: 'SUBSYSTEM_NO_CHARACTER', error: '还没有当前角色', hint: '先在「角色卡」页新建/选择一个角色' });
        return;
      }
      patchDesiredHandoff(where.dir, { target, summary, by: 'owner', note: 'page' });
      appendSubsystemAudit(where.dir, {
        action: 'desired-handoff', by: 'owner', target, summaryChars: summary.length,
      });
      json(res, 200, {
        ok: true, queued: true, target,
        handoff: { summary, at: new Date().toISOString() },
        hint: '宿主/桥接会在下一次安全点换新会话；旧会话保留归档',
      });
      return;
    }
    if (action === 'reconcile') {
      // 开关只写 config；对账（建 DSH 会话/起桥接）在后台跑，接口立即返回，避免页面等 5 秒。
      void supervisor.reconcile().catch(() => {});
      json(res, 202, { ...supervisor.status(), reconciled: false, applying: true });
      return;
    }
    json(res, 400, { ok: false, code: 'SUBSYSTEM_ACTION', error: `未知 action：${action}`, hint: '支持 status / apply / reconcile / reset-main / handoff-main / wake-main / reclaim / recover-turn / handoff' });
  };
}
