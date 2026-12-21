import { readJsonObject } from '../plugin-utils.js';

/**
 * @file lib/routes/config.js
 * @role 配置读写 handler：/config GET/POST，含 stamps 乐观并发、管理员投影、平台/语音副作用
 * @exports createConfigHandler
 * @depends 由 index.js 注入 store/文件/生命周期依赖（不反向 import index）
 */
import path from 'node:path';
import { readVoiceCloudPublic, voiceCloudFile } from '../../../../src/voice-cloud-config.js';
import { restartBridgeIfRunning } from '../bridge-restart.js';
// P77-S8：B站名单保存校验（管理员/主人不能进黑名单；拒绝时不写任何一份配置）。
import { validateBiliAccessForSave } from '../../../../src/bili-lists.js';

export function createConfigHandler(deps) {
  const {
    json, readBody,
    readAll, pathSummary, listBackups, fileStamp, isStale,
    QQ_CONFIG, BILI_CONFIG, STATE_DIR, QQBOT_ROOT,
    readQqConfig, readBiliConfig, readUnified,
    adminFromSources, projectAdminSave, normalizeAllowlist,
    saveQqConfig, saveBiliConfig, saveUnified,
    readPackCharacters, validateCharacter, portOpen,
    writeAlignmentBriefs, runMemoryCardMaintenance, syncQqToBili,
    startSyncTimer, platformStartState,
    bridgeStatus, stopAllBridgeSessions, resetBiliSchedulerSession,
    restartBridge, currentDshUrl,
    getScheduler, getLegacyMemoryEngine,
    supervisor = null,
    statusCache = null,
  } = deps;
  for (const [name, value] of Object.entries({ json, readBody, readAll, pathSummary, listBackups, fileStamp, isStale, saveQqConfig, saveBiliConfig, saveUnified })) {
    if (!value) throw new Error(`createConfigHandler: 缺少依赖 ${name}`);
  }

  async function buildConfigSnapshot() {
    return {
      ok: true, ...readAll(), paths: pathSummary(), backups: listBackups(20),
      // 保存时回传这些戳：服务端据此判断"加载之后配置有没有被别处改过"
      stamps: {
        qq: fileStamp(QQ_CONFIG),
        bili: fileStamp(BILI_CONFIG),
        unified: fileStamp(path.join(STATE_DIR, 'config.json')),
      },
    };
  }

  const handleConfig = async function handleConfig(req, res) {
    if (req.method === 'GET') {
      json(res, 200, await buildConfigSnapshot());
      return;
    }
    const body = await readJsonObject(readBody, req);
    // 乐观并发：设置页加载后，如果配置被控制台/别的窗口改过，这里拒绝整份回写，
    // 否则会把别人的修改覆盖掉（2026-10-29：语音开关"自己回弹"）。
    const baseStamp = body?.baseStamp && typeof body.baseStamp === 'object' ? body.baseStamp : null;
    const currentStamps = {
      qq: fileStamp(QQ_CONFIG),
      bili: fileStamp(BILI_CONFIG),
      unified: fileStamp(path.join(STATE_DIR, 'config.json')),
    };
    if (baseStamp) {
      const stale = ['qq', 'bili', 'unified'].filter((k) => isStale(baseStamp[k], currentStamps[k]));
      if (stale.length) {
        json(res, 409, {
          ok: false, code: 'CONFIG_STALE',
          error: `配置已被别处修改（${stale.join(' / ')}），本次保存未执行`,
          hint: '点「重新读取」拿到最新配置后再改；直接覆盖会丢掉别人的修改',
          stamps: currentStamps,
        });
        return;
      }
    }
    const result = { ok: true, saved: {}, warnings: [], notes: [] };
    const rawAdminMid = String(body?.unified?.admin?.biliMid ?? '').trim();
    if (rawAdminMid && !/^\d{4,20}$/.test(rawAdminMid)) {
      json(res, 400, {
        ok: false, code: 'admin.mid-invalid',
        error: `管理员 B站 UID「${rawAdminMid}」不合法`,
        hint: 'B站 UID 是 4~20 位数字（个人空间地址 space.bilibili.com/<数字>）；不要带字母或空格',
      });
      return;
    }

    const currentQq = readQqConfig().config;
    const currentBili = readBiliConfig().config;
    const currentUnifiedState = readUnified();
    const currentUnified = currentUnifiedState.hasAdmin
      ? currentUnifiedState.config
      : { ...currentUnifiedState.config, admin: undefined };
    const currentAdmin = adminFromSources({ unified: currentUnified, qq: currentQq, bili: currentBili });
    const planned = projectAdminSave({ current: currentAdmin, qq: body.qq, bili: body.bili, unified: body.unified });
    if (planned.conflict) {
      result.warnings.push('管理员卡片与高级参数同时改了 ownerQQ / owner.mid：已按管理员卡片对齐，两边会同时写成同一个人。');
    }
    body.qq = planned.qq;
    body.bili = planned.bili;
    body.unified = planned.unified;
    // P77-S8：B站名单保存校验放在任何写盘之前。
    //   有效主人 = 这次保存后的 bili.owner.mid（管理员卡片改动会投影到这里）；
    //   有效管理员 = planned.admin.biliMid（= owner ∪ unified.admin.biliMid 的合体口径）。
    {
      const plannedBili = body.bili && typeof body.bili === 'object' ? body.bili : null;
      const effectiveOwnerMid = String(plannedBili?.owner?.mid ?? currentBili.owner?.mid ?? planned.admin?.biliMid ?? currentAdmin.biliMid ?? '').trim();
      const effectiveAdminMid = String(planned.admin?.biliMid ?? currentAdmin.biliMid ?? '').trim();
      const accessForCheck = plannedBili && plannedBili.access !== undefined ? plannedBili.access : currentBili.access;
      const verdict = validateBiliAccessForSave(accessForCheck, {
        ownerMid: effectiveOwnerMid,
        adminMids: [effectiveAdminMid],
      });
      if (!verdict.ok) {
        json(res, 400, {
          ok: false,
          code: verdict.code,
          error: verdict.error,
          hint: verdict.hint,
          conflicts: verdict.conflicts,
        });
        return;
      }
    }
    if (body.qq && typeof body.qq === 'object') {
      if (body.qq.allow && typeof body.qq.allow === 'object') {
        const ownerForAllow = planned.unified?.admin?.qq || readQqConfig().config?.ownerQQ || '';
        const { allow, warnings } = normalizeAllowlist({ allow: body.qq.allow, ownerQQ: ownerForAllow });
        body.qq.allow = allow;
        for (const w of warnings) result.warnings.push(`白名单：${w.message}`);
      }
      const saved = saveQqConfig(body.qq, { baseStamp: baseStamp?.qq });
      if (saved.conflict) {
        json(res, 409, {
          ok: false, code: 'CONFIG_STALE',
          error: 'QQ 配置已被别处修改，本次保存未执行',
          hint: '点「重新读取」拿到最新配置后再改；直接覆盖会丢掉别人的修改',
          stamps: { ...currentStamps, qq: saved.stamp },
        });
        return;
      }
      result.saved.qq = true;
      result.qq = saved.config;
      result.qqBackup = saved.backup;
      result.notes.push('QQ 配置已保存；桥接只在启动时读 config.json，需要「重启桥接」才会生效。');
    }
    if (body.bili && typeof body.bili === 'object') {
      const saved = saveBiliConfig(body.bili, { baseStamp: baseStamp?.bili });
      if (saved.ok === false) {
        json(res, 400, {
          ok: false,
          code: saved.code ?? 'BILI_LIST_SAVE_REJECTED',
          error: saved.error ?? 'B站名单保存校验未通过，本次保存未执行',
          hint: saved.hint ?? '请检查 B站 名单后重试',
          ...(Array.isArray(saved.conflicts) ? { conflicts: saved.conflicts } : {}),
        });
        return;
      }
      if (saved.conflict) {
        json(res, 409, {
          ok: false, code: 'CONFIG_STALE',
          error: 'B站配置已被别处修改，本次保存未执行',
          hint: '点「重新读取」拿到最新配置后再改；直接覆盖会丢掉别人的修改',
          stamps: { ...currentStamps, bili: saved.stamp },
        });
        return;
      }
      result.saved.bili = true;
      result.bili = saved.config;
      result.biliBackup = saved.backup;
      if (Array.isArray(saved.warnings) && saved.warnings.length) result.warnings.push(...saved.warnings);
      result.notes.push('B站配置已保存；生物钟每轮重读配置，下一轮即生效。');
    }
    // 角色名校验：tts.character 必须是 [voice.characters] 里的名字，不能填音色 id。
    const incomingCharacter = body?.unified?.socialV2?.voice?.tts?.character;
    if (typeof incomingCharacter === 'string' && incomingCharacter.trim()) {
      const packsDir = path.resolve(String(currentQq?.voicePacks?.dir || path.join(QQBOT_ROOT, 'state', 'voice-packs')));
      const { characters } = readPackCharacters(packsDir);
      const verdict = validateCharacter(incomingCharacter, characters);
      if (!verdict.ok) {
        json(res, 400, { ok: false, error: verdict.reason, characters: verdict.characters });
        return;
      }
    }
    if (body.unified && typeof body.unified === 'object') {
      const saved = saveUnified(body.unified, { baseStamp: baseStamp?.unified });
      if (saved.conflict) {
        json(res, 409, {
          ok: false, code: 'CONFIG_STALE',
          error: '统一配置已被别处修改，本次保存未执行',
          hint: '点「重新读取」拿到最新配置后再改；直接覆盖会丢掉别人的修改',
          stamps: { ...currentStamps, unified: saved.stamp },
        });
        return;
      }
      result.saved.unified = true;
      result.unified = saved.config;
    }
    if (result.saved.unified) {
      try {
        const tts = readQqConfig().config?.socialV2?.voice?.tts ?? {};
        if (tts.enabled) {
          if (tts.route === 'cloud') {
            let cloud = { configured: false };
            try { cloud = readVoiceCloudPublic(voiceCloudFile(path.join(QQBOT_ROOT, 'state'))); } catch {}
            if (!cloud.configured) result.warnings.push('语音路由已切到「云端（火山引擎）」，但还没填 AppID / AccessKey / 音色 ID：发语音会失败。');
          } else if (!(await portOpen(9880, 800))) {
            result.warnings.push('语音路由是「本地」，但 GPT-SoVITS（9880）没在监听：发语音会失败。');
          }
        }
      } catch {}
      try { writeAlignmentBriefs(); } catch (error) { result.warnings.push(`对齐简报重建失败：${error?.message ?? error}`); }
      try { getScheduler()?.invalidate?.(); } catch {}
      startSyncTimer();
      try {
        if (getLegacyMemoryEngine()) {
          const memoryCard = await runMemoryCardMaintenance({ config: readUnified().config.memoryCard });
          result.memoryCard = { status: memoryCard.status, changed: memoryCard.changed };
        }
      } catch (error) {
        result.warnings.push(`记忆卡重渲染失败：${error?.message ?? error}`);
      }
      if (readUnified().config.memory?.qqToBili?.enabled === true) {
        try { result.qqMemory = syncQqToBili(); } catch (error) { result.warnings.push(`QQ→B站 同步失败：${error?.message ?? error}`); }
      }
    }
    const afterPlatformStart = platformStartState();
    result.platformStart = afterPlatformStart;
    if (body.resetSessions === true) {
      const bridgeNow = await bridgeStatus().catch(() => ({ running: false }));
      if (bridgeNow?.running) {
        try {
          await stopAllBridgeSessions();
          result.sessionsReset = true;
        } catch (error) {
          result.warnings.push(`重置 QQ 会话上下文失败：${error?.message ?? error}`);
        }
      } else {
        result.warnings.push('QQ 桥接未运行：没有可重置的 QQ 会话上下文。');
      }
      try {
        const biliReset = await resetBiliSchedulerSession();
        if (biliReset.reset) result.biliSessionsReset = true;
      } catch (error) {
        result.warnings.push(`重置 B站 会话上下文失败：${error?.message ?? error}`);
      }
    }
    if (body.restartBridge === true || body.resetSessions === true) {
      // 只在桥接本来就在跑时重启；stop()→start() 的 restart 会把没跑的桥接拉起来，
      // 用户看到的就是“点保存设置意外激活”。未运行只写盘，下次启动生效。
      const restart = await restartBridgeIfRunning({
        bridgeStatus,
        restartBridge,
        currentDshUrl,
        notes: result.notes,
      });
      result.bridge = restart;
      if (restart.ok === false) result.warnings.push(`桥接重启失败：${restart.error ?? restart.message ?? '未知'}`);
    }
    // 保存后立刻对一次四子系统开关；失败不回滚配置（最多下一轮 5 秒后重试）。
    if (supervisor && typeof supervisor.reconcile === 'function') {
      // 保存 config 后立即返回；建会话/起桥接由后台对账完成，避免开关卡 5 秒。
      try {
        void supervisor.reconcile().catch((error) => result.warnings.push(`四子系统对账失败：${String(error?.message ?? error)}`));
        result.subsystems = supervisor.status();
        result.applying = true;
      } catch (error) { result.warnings.push(`四子系统对账失败：${String(error?.message ?? error)}`); }
    }
    // 保存成功后把新的版本戳一并返回：否则前端仍拿加载时的旧戳，
    // 下一次保存会被自己的第一次写盘判成 CONFIG_STALE（issue #40）。
    result.stamps = {
      qq: fileStamp(QQ_CONFIG),
      bili: fileStamp(BILI_CONFIG),
      unified: fileStamp(path.join(STATE_DIR, 'config.json')),
    };
    statusCache?.invalidate?.('');
    json(res, 200, result);
  };
  handleConfig.snapshot = buildConfigSnapshot;
  return handleConfig;
}
