/**
 * @file lib/routes/characters.js
 * @role 角色 CRUD / 切换 / 删除 / 回档 handler
 * @exports createCharactersHandler
 * @depends 由 index.js 注入角色服务与生命周期 getter/setter
 */
export function createCharactersHandler(deps) {
  const {
    json, readBody, pluginLog,
    characterDetail, characterOverview, createCharacterFromPayload,
    switchCharacterEverywhere, updateCharacterFromPayload, renameCharacter,
    writeCharacterRolePointer, manualSnapshot, autoSnapshot, deleteSnapshot,
    restoreCharacterSnapshot, deleteCharacter, readCurrentCharacter,
    ensureCharacterSystem, characterMigration,
    bridgeStatus, memoryCardIdle, stopAllBridgeSessions, stopBridge,
    archiveBridgeRuntimeState, startBridge, currentDshUrl, startSchedulerNow,
    runMemoryCardMaintenance,
    getScheduler, setScheduler, getSchedulerStatus, setSchedulerStatus,
    getLegacyMemoryEngine,
  } = deps;
  for (const [name, value] of Object.entries({
    json, readBody, characterDetail, characterOverview, createCharacterFromPayload,
    switchCharacterEverywhere, updateCharacterFromPayload, renameCharacter,
    writeCharacterRolePointer, manualSnapshot, autoSnapshot, deleteSnapshot, restoreCharacterSnapshot,
    deleteCharacter, readCurrentCharacter, ensureCharacterSystem,
  })) {
    if (!value) throw new Error(`createCharactersHandler: 缺少依赖 ${name}`);
  }

  return async function handleCharacters(req, res, url) {
    if (req.method === 'GET') {
      const id = String(url.searchParams.get('id') ?? '').trim();
      try {
        json(res, 200, id ? characterDetail(id) : { ...characterOverview(), migration: characterMigration });
      } catch (error) {
        json(res, 404, { ok: false, code: 'CHARACTER_READ', error: String(error?.message ?? error), hint: '刷新页面后重试；若持续失败检查角色目录权限' });
      }
      return;
    }
    let body = {};
    try { body = JSON.parse(await readBody(req, 16 * 1024 * 1024) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'CHARACTER_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    const action = String(body.action ?? '');
    const id = String(body.id ?? readCurrentCharacter()?.id ?? '').trim();
    // 每个动作一个稳定 code，前端/日志才能区分「当前角色不可删」「快照不存在」「桥接没停」。
    const actionCode = {
      create: 'CHARACTER_CREATE', load: 'CHARACTER_LOAD', update: 'CHARACTER_UPDATE',
      rename: 'CHARACTER_RENAME', snapshot: 'CHARACTER_SNAPSHOT', 'auto-snapshot': 'CHARACTER_SNAPSHOT',
      'remove-snapshot': 'CHARACTER_SNAPSHOT_DELETE',
      restore: 'CHARACTER_RESTORE', migrate: 'CHARACTER_MIGRATE', delete: 'CHARACTER_DELETE',
    }[action] || 'CHARACTER_ACTION';
    try {
      if (action === 'create') {
        const created = createCharacterFromPayload(body);
        if (body.load === true) {
          const switched = await switchCharacterEverywhere(created.character.id);
          json(res, 200, { ok: true, created, switched });
        } else {
          json(res, 200, created);
        }
        return;
      }
      if (action === 'load') {
        if (!id) throw new Error('缺少角色 id');
        json(res, 200, await switchCharacterEverywhere(id));
        return;
      }
      if (action === 'update') {
        if (!id) throw new Error('缺少角色 id');
        json(res, 200, updateCharacterFromPayload(id, body));
        return;
      }
      if (action === 'rename') {
        if (!id) throw new Error('缺少角色 id');
        const renamed = renameCharacter(id, String(body.name ?? ''));
        writeCharacterRolePointer();
        json(res, 200, renamed);
        return;
      }
      if (action === 'snapshot') {
        if (!id) throw new Error('缺少角色 id');
        json(res, 200, manualSnapshot(id, { label: String(body.label ?? '') }));
        return;
      }
      if (action === 'auto-snapshot') {
        if (!id) throw new Error('缺少角色 id');
        json(res, 200, autoSnapshot(id, { force: body.force === true }));
        return;
      }
      if (action === 'remove-snapshot') {
        if (!id) throw new Error('缺少角色 id');
        const result = deleteSnapshot(id, String(body.slot ?? ''));
        json(res, result.ok === false ? 404 : 200, result);
        return;
      }
      if (action === 'restore') {
        if (!id) throw new Error('缺少角色 id');
        const current = readCurrentCharacter();
        if (!current || current.id !== id) throw new Error('只能回档当前角色；先加载这个角色再回档');
        const skipPlatform = process.env.SURFCORE_DISABLE_PLATFORM_RESTART === '1';
        const wasRunning = skipPlatform ? false : (await bridgeStatus()).running;
        await memoryCardIdle();
        if (!skipPlatform && getScheduler()?.retire) await getScheduler().retire();
        setScheduler(null);
        setSchedulerStatus({ running: false, startedAt: null, lastError: null, lastTickAt: null });
        if (wasRunning) {
          await stopAllBridgeSessions();
          const stopped = await stopBridge();
          if (!stopped.ok) {
            if (!skipPlatform) startSchedulerNow({ manual: true });
            throw new Error(`回档失败：QQ 桥接没停下来（${stopped.error || stopped.message || '未知原因'}）`);
          }
        }
        const restored = restoreCharacterSnapshot(id, String(body.slot ?? ''));
        writeCharacterRolePointer();
        archiveBridgeRuntimeState();
        if (getLegacyMemoryEngine()) await runMemoryCardMaintenance({}).catch((error) => pluginLog('回档后整理记忆卡失败：', error?.message ?? error));
        if (wasRunning) await startBridge({ dshWebUrl: currentDshUrl() });
        if (!skipPlatform) startSchedulerNow({ manual: true });
        json(res, 200, { ...restored, bridgeRestarted: wasRunning, scheduler: getSchedulerStatus() });
        return;
      }
      if (action === 'migrate') {
        json(res, 200, ensureCharacterSystem());
        return;
      }
      if (action === 'delete') {
        if (!id) throw new Error('缺少角色 id');
        json(res, 200, deleteCharacter(id));
        return;
      }
      json(res, 400, { ok: false, code: 'CHARACTER_ACTION', error: `未知 action：${action}`, hint: '刷新页面后重试；接口只支持 create/load/update/rename/snapshot/remove-snapshot/restore/delete/migrate' });
    } catch (error) {
      const message = String(error?.message ?? error);
      const currentDelete = action === 'delete' && /不能删除当前角色/.test(message);
      json(res, 400, {
        ok: false,
        code: currentDelete ? 'CHARACTER_DELETE_CURRENT' : actionCode,
        error: message,
        hint: currentDelete ? '先切换到别的角色再删除' : '刷新页面后重试；若持续失败检查角色目录权限',
      });
    }
  };
}
