/**
 * @file lib/routes/overview.js
 * @role 开关页聚合：桥接/B站/记忆/角色/更新/启动状态/文件信息
 * @exports createOverviewHandler
 * @note P36-R4：桥接/语音/SnowLuma/设置/四子系统都走短 TTL 缓存；独立项并行；`?timings=1` 给分段耗时。
 */
import { createStatusCache } from '../status-cache.js';
// P54-R3：交接看板（主循环/QQ/B站/画画四行）由这个纯读模块组装，页面不自己读文件。
import { buildHandoffBoard } from '../../../../src/subsystems/handoff-board.js';

export function createOverviewHandler(deps) {
  const {
    readAll, readQqConfig, bridgeStatus, biliToQqStatus, memoryStatus,
    diagnoseSnowLuma, findSnowLumaInstall,
    resolvePersonaFile, readTextFile, parseModeState, ctx,
    launchStatus, VERSION, PRIVACY_POLICY_VERSION,
    memoryV2Stats, characterPaths, readCurrentCharacter,
    adminSummary, alignStats, platforms,
    platformStartState, updates, getSchedulerStatus, orchestrator, subsystems,
    tokenBudget,
    BACKUP_DIR, pathSummary, activeMemoryPaths,
    PLUGIN_LOG, QQ_CONFIG, BILI_CONFIG, ALIGN_FILE, mtimeIso, fileInfo,
    unwrapSchemaValue, securityRuntime,
    STATE_DIR = '',
    statusCache = null,
    // P59-R13：B站 账号归属摘要（host 注入；旧装配没有也不影响开关页）。
    biliOwnerSummary = null,
  } = deps;
  for (const [name, value] of Object.entries({
    readAll, readQqConfig, bridgeStatus, biliToQqStatus, memoryStatus,
    diagnoseSnowLuma, findSnowLumaInstall,
    resolvePersonaFile, readTextFile, parseModeState, ctx, launchStatus, VERSION, PRIVACY_POLICY_VERSION,
    memoryV2Stats, characterPaths, readCurrentCharacter, adminSummary,
    alignStats, platforms, platformStartState, updates,
    getSchedulerStatus, orchestrator, subsystems, tokenBudget, BACKUP_DIR, pathSummary,
    activeMemoryPaths, PLUGIN_LOG, QQ_CONFIG, BILI_CONFIG, ALIGN_FILE,
    mtimeIso, fileInfo, unwrapSchemaValue, securityRuntime,
  })) {
    if (!value) throw new Error(`createOverviewHandler: 缺少依赖 ${name}`);
  }

  const cache = statusCache && typeof statusCache.get === 'function' ? statusCache : createStatusCache();
  const cached = (key, ttlMs, producer, force) => cache.get(key, ttlMs, producer, { force });

  function readDshMode() {
    try {
      const settings = ctx.get('settings');
      if (!settings?.describe) return null;
      const rows = settings.describe({ redactSecrets: true });
      const row = rows.find((item) => item.ns === 'qq-mode');
      return unwrapSchemaValue(row?.value?.mode) ?? null;
    } catch {
      return null;
    }
  }

  async function overview({ force = false, timings = false } = {}) {
    const startedAt = Date.now();
    const marks = {};
    const time = async (name, fn) => {
      const t = Date.now();
      try { return await fn(); } finally { if (timings) marks[name] = Date.now() - t; }
    };

    const [bridge, bili, memory] = await Promise.all([
      time('bridge', () => cached('bridge', 2000, () => bridgeStatus(), force).catch((error) => ({ ok: false, running: false, error: String(error?.message ?? error) }))),
      time('bili', () => Promise.resolve().then(() => biliToQqStatus())),
      time('memory', () => Promise.resolve().then(() => memoryStatus())),
    ]);

    const schedulerStatus = (() => { try { return getSchedulerStatus() ?? { running: false }; } catch { return { running: false }; } })();
    const currentCharacter = (() => { try { return readCurrentCharacter(); } catch { return null; } })();
    const charDirKey = currentCharacter?.id ? characterPaths(currentCharacter.id).dir : 'none';

    const [launch, snowDiag, dshMode, memoryV2Value, subsystemState, snowFound] = await Promise.all([
      time('launch', () => cached('launch', 10_000, () => launchStatus({ bridge }), force).catch((error) => ({ ok: false, error: String(error?.message ?? error) }))),
      time('snow', () => cached('snowlumaDiag', 10_000, () => diagnoseSnowLuma(bridge?.snowluma ?? {}, { bridge }), force).catch(() => ({ state: 'unknown', hint: '' }))),
      time('settings', () => cached('dshMode', 60_000, async () => readDshMode(), force)),
      time('memoryV2', () => cached(`memoryV2:${charDirKey}`, 5_000, async () => {
        try { return currentCharacter ? memoryV2Stats(characterPaths(currentCharacter.id).dir) : { short: 0, long: 0, critical: 0, categories: 0 }; }
        catch { return { short: 0, long: 0, critical: 0, categories: 0 }; }
      }, force)),
      time('subsystems', () => cached('subsystems', 2000, async () => {
        try { return subsystems.status(); } catch (error) { return { ok: false, error: String(error?.message ?? error) }; }
      }, force)),
      time('snowInstall', () => cached('snowInstall', 60_000, async () => {
        try { return findSnowLumaInstall(); } catch { return { ok: false }; }
      }, force)),
    ]);

    const mode = parseModeState();
    const snow = readQqConfig().config?.snowluma ?? {};
    const orchestratorStatus = orchestrator.status({
      bridgeRunning: bridge?.running === true,
      schedulerRunning: schedulerStatus?.running === true,
      petRunning: launch?.pet?.running === true,
    });
    const personaFile = resolvePersonaFile();
    const personaText = readTextFile(personaFile);
    const all = readAll();
    // token 账本的近 7 天上下文：上下文卡与交接看板的「已换」判定共用一份。
    const contextSummary = (() => {
      try { return tokenBudget.contextSummary({ days: 7 }); }
      catch (error) { return { days: 7, categories: {}, error: String(error?.message ?? error) }; }
    })();

    const result = {
      ok: true,
      version: VERSION,
      privacyPolicyVersion: PRIVACY_POLICY_VERSION,
      bridge,
      bili,
      // P59-R13：B站 页「账号归谁」一行（owner/fallback/冲突/停的原因）。
      biliOwner: (() => {
        try {
          return typeof biliOwnerSummary === 'function' ? biliOwnerSummary() : null;
        } catch (error) {
          return { ok: false, code: 'BILI_OWNER', error: String(error?.message ?? error), hint: '到角色卡重新保存一次 B站 归属' };
        }
      })(),
      memory,
      // V2：开关页只看四层记忆统计，不再报旧衰减卡的容量/告警。
      memoryV2: memoryV2Value,
      admin: adminSummary(all.unified?.admin),
      alignment: alignStats(),
      platforms: platforms.list(),
      // 平台启动开关：设置页顶部状态点、开关页三按钮的可用性都读它。
      platformStart: platformStartState(),
      // 组件更新：开关页「更新」卡与启动弹窗都读它（检查结果是缓存的，不在这里触发网络）。
      updates: updates.status(),
      // P15-R1：安全摘要只给外壳横幅用（开发者模式/外网可达/是否被拦），不触发探测。
      security: (() => {
        try { return securityRuntime.securitySummary(); }
        catch (error) { return { developerMode: false, exposureStatus: 'unknown', blocked: false, ackRemainingMs: 0, code: '', reason: String(error?.message ?? error) }; }
      })(),
      scheduler: schedulerStatus,
      launch,
      // 角色之家主编排：总开关 + 四步 + 三个专属对话框的状态；开关页顶部卡片读它。
      orchestrator: orchestratorStatus,
      // 四子系统总控：开关/主循环会话/工作 arming/B站/R6 状态；开关页四张卡读它。
      subsystems: subsystemState,
      // P39-R5：上下文·会话寿命（token 账本 + 交接日志）。
      context: contextSummary,
      // P54-R3：交接看板。主循环/画画读 audit（字数来自 summaryChars），QQ/B站读 context-handoffs。
      // 只读；读不到就给空行，不让开关页崩。
      handoffBoard: (() => {
        try {
          let characterDir = '';
          if (currentCharacter?.id) {
            try { characterDir = characterPaths(currentCharacter.id).dir; } catch {}
          }
          return buildHandoffBoard({
            characterDir,
            stateDir: STATE_DIR,
            contextSummary,
            now: Date.now(),
          });
        } catch (error) {
          return { generatedAt: Date.now(), rows: [], error: String(error?.message ?? error) };
        }
      })(),
      snowluma: {
        launcherPath: String(snow.launcherPath ?? ''),
        allowLaunch: snow.allowLaunch === true,
        downloadUrl: String(snow.downloadUrl ?? 'https://github.com/SnowLuma/SnowLuma/releases/latest'),
        detected: snowFound?.ok === true,
        everConnected: bridge?.snowluma?.everConnected === true,
        diagnosis: snowDiag,
      },
      mode: {
        local: mode.localMode,
        dsh: dshMode ?? null,
        effective: dshMode || mode.localMode,
        role: mode.localRole,
        ownerQQ: all.qq?.ownerQQ ?? null,
        allowGroups: all.qq?.allow?.groups?.length ?? 0,
        allowPrivate: all.qq?.allow?.private?.length ?? 0,
      },
      persona: {
        path: personaFile,
        exists: Boolean(personaText),
        chars: personaText.length,
        mtime: mtimeIso(personaFile),
      },
      character: currentCharacter
        ? { id: currentCharacter.id, name: currentCharacter.name, epoch: currentCharacter.epoch, switchedAt: currentCharacter.switchedAt }
        : null,
      paths: { ...pathSummary(), ...memory.paths, backupDir: BACKUP_DIR },
      files: {
        pluginLog: fileInfo(PLUGIN_LOG),
        qqConfig: fileInfo(QQ_CONFIG),
        biliConfig: fileInfo(BILI_CONFIG),
        alignment: fileInfo(ALIGN_FILE),
        qqForBili: fileInfo(activeMemoryPaths().qqForBili),
      },
    };
    if (timings) result.timings = { totalMs: Date.now() - startedAt, steps: marks };
    return result;
  }

  return { overview };
}
