/**
 * @file lib/services/launch.js
 * @role 一键启动/停止：QQ / B站 / 本地语音 / 桌宠 的状态与动作
 * @exports createLaunchService
 * @note 停止顺序固定 voice → pet → qq → bili：语音由桥接托管，桥接先死会留下孤儿进程。
 *       桌宠是第三方模块，P36 起进程卡可以一起启停；详细设置仍在「技巧库 → 第三方模块 · 桌宠」。
 */
import path from 'node:path';
import { detectLocalPack } from '../../../../src/voice-pack-status.js';
import { readVoiceCloudPublic, voiceCloudFile } from '../../../../src/voice-cloud-config.js';

const CLOUD_PACK_ID = 'voice-cloud';

export function createLaunchService(deps) {
  const {
    bridgeStatus, startBridge, stopBridge, restartBridge,
    currentDshUrl, bridgeStaleReason, startSchedulerNow, stopSchedulerNow,
    getSchedulerStatus, callBridge, launchSnowLuma, pluginLog,
    readQqConfig, portOpen, QQBOT_ROOT, petService = null,
  } = deps;
  for (const [name, value] of Object.entries({
    bridgeStatus, startBridge, stopBridge, restartBridge,
    currentDshUrl, bridgeStaleReason, startSchedulerNow, stopSchedulerNow,
    getSchedulerStatus, callBridge, launchSnowLuma, pluginLog,
    readQqConfig, portOpen, QQBOT_ROOT,
  })) {
    if (!value) throw new Error(`createLaunchService: 缺少依赖 ${name}`);
  }

  const LAUNCH_IDS = ['qq', 'bili', 'voice', 'pet'];
  const LAUNCH_LABELS = { qq: 'QQ（含 SnowLuma）', bili: 'B站', voice: '本地语音', pet: '桌宠' };
  // 启动先起工具通道再起依赖它的语音；停止反过来，避免孤儿进程。
  const START_ORDER = ['qq', 'bili', 'voice', 'pet'];
  const STOP_ORDER = ['voice', 'pet', 'qq', 'bili'];

  function normalizeLaunchComponents(input) {
    const list = Array.isArray(input) ? input : [];
    const picked = list.map((x) => String(x)).filter((x) => LAUNCH_IDS.includes(x));
    return [...new Set(picked)];
  }

  function readQqVoiceConfig() {
    try { return readQqConfig().config ?? {}; } catch { return {}; }
  }

  // 云端不是进程，而是一条已配置的 API 路由：状态来自独立凭据文件 + tts.route。
  function cloudSnapshot(cfg) {
    let pub = { appId: '', hasAccessKey: false, speaker: '', resource: 'seed-icl-2.0', configured: false };
    try { pub = readVoiceCloudPublic(voiceCloudFile(path.join(QQBOT_ROOT, 'state'))); } catch {}
    const route = ['local', 'cloud'].includes(String(cfg?.socialV2?.voice?.tts?.route))
      ? String(cfg.socialV2.voice.tts.route)
      : 'local';
    return {
      active: Boolean(pub.configured && route === 'cloud'),
      pack: {
        id: CLOUD_PACK_ID,
        name: '云端（火山引擎）',
        kind: 'api',
        installed: Boolean(pub.configured),
        configured: Boolean(pub.configured),
        running: Boolean(pub.configured && route === 'cloud'),
        statusKnown: true,
        speaker: pub.speaker || '',
        resource: pub.resource || 'seed-icl-2.0',
      },
    };
  }

  async function voicePacksSnapshot() {
    try {
      const cfg = readQqVoiceConfig();
      const cloud = cloudSnapshot(cfg);
      const r = await callBridge('/api/voice/packs', { timeoutMs: 8000 });
      const localPacks = Array.isArray(r?.data?.packs) ? r.data.packs : [];
      const packs = [...localPacks.map((p) => ({ ...p, kind: p.kind || 'pack', statusKnown: true })), cloud.pack];
      const running = packs.find((p) => p.running) || null;
      return { ok: true, source: 'bridge', running: Boolean(running), id: running?.id || '', packs };
    } catch (error) {
      return { ok: false, source: 'bridge', running: false, packs: [], error: `读取语音包状态失败：${String(error?.message ?? error).slice(0, 160)}`, code: 'VOICE_STATUS_FAILED' };
    }
  }

  // 桥接没启动时不能把「读不到」说成「没安装」：直接看本机配置目录 + 安装标记。
  // 启动/停止仍然需要桥接，所以这里只负责「状态」，并在返回里标 degraded。
  async function hostVoiceSnapshot() {
    const cfg = readQqVoiceConfig();
    const cloud = cloudSnapshot(cfg);
    const fallbackDir = path.join(QQBOT_ROOT, 'state', 'voice-packs');
    const local = detectLocalPack({
      baseDir: String(cfg?.voicePacks?.dir || ''),
      fallbackDir,
      id: 'voice-local',
      extra: [fallbackDir],
    });
    const [running, engineUp] = await Promise.all([
      portOpen(8765, 800).catch(() => false),
      portOpen(9880, 800).catch(() => false),
    ]);
    const packs = [{
      id: 'voice-local', name: '本地语音包', kind: 'pack',
      installed: local.installed, running: Boolean(running),
      dir: local.dir || null, external: local.external,
      port: 8765, enginePort: 9880, engineUp,
      statusKnown: true,
    }, cloud.pack];
    const active = packs.find((p) => p.running) || null;
    return {
      ok: true, source: 'host', degraded: true,
      running: Boolean(active), id: active?.id || '',
      packs,
    };
  }

  /** 进程卡专用：只报本地语音（云端不占进程，不在进程层显示）。 */
  async function localVoiceSnapshot() {
    let bridge = { running: false };
    try { bridge = await bridgeStatus(); } catch {}
    const snap = bridge.running
      ? await voicePacksSnapshot().catch((error) => ({ ok: false, packs: [], error: String(error?.message ?? error) }))
      : await hostVoiceSnapshot();
    const packs = (Array.isArray(snap.packs) ? snap.packs : []).filter((pack) => pack.kind !== 'api');
    const runningPack = packs.find((pack) => pack.running === true) || null;
    const installed = packs.some((pack) => pack.installed === true);
    const [voxd, gsv] = await Promise.all([
      portOpen(8765, 800).catch(() => false),
      portOpen(9880, 800).catch(() => false),
    ]);
    return {
      installed,
      running: Boolean(runningPack),
      id: runningPack?.id || '',
      label: runningPack?.name || '本地语音包',
      degraded: bridge.running !== true || snap.ok === false,
      ports: { voxd: Boolean(voxd), gsv: Boolean(gsv) },
      error: String(snap.error || ''),
    };
  }

  async function launchStatus({ bridge: givenBridge = null } = {}) {
    const bridge = givenBridge ?? await bridgeStatus().catch((error) => ({ running: false, error: String(error?.message ?? error) }));
    // 桥接在跑就以桥接为准；不在（或读取失败）就退回本机文件/配置，避免误报「未安装」。
    let voice = bridge.running
      ? await voicePacksSnapshot()
      : await hostVoiceSnapshot();
    if (bridge.running && voice.ok === false) {
      const host = await hostVoiceSnapshot();
      voice = { ...host, error: voice.error || host.error || '', degraded: true };
    }
    const schedulerStatus = getSchedulerStatus();
    return {
      qq: {
        running: Boolean(bridge.running),
        ok: Boolean(bridge.running && bridge.ok !== false),
        port: bridge.port ?? null,
        pid: bridge.pid ?? bridge.lockPid ?? null,
        snowluma: bridge.snowluma ?? null,
        lastError: bridge.error ?? null,
      },
      bili: {
        running: Boolean(schedulerStatus.running),
        lastError: schedulerStatus.lastError ?? null,
        reason: schedulerStatus.reason ?? '',
      },
      voice: {
        ok: voice.ok !== false,
        running: Boolean(voice.running),
        id: voice.id || '',
        source: voice.source || 'host',
        degraded: voice.degraded === true,
        installed: (voice.packs ?? []).filter((p) => p.installed).map((p) => p.id),
        packs: (voice.packs ?? []).map((p) => ({
          id: p.id,
          name: p.name || p.id,
          kind: p.kind || 'pack',
          installed: Boolean(p.installed),
          running: Boolean(p.running),
          statusKnown: p.statusKnown !== false,
          dir: p.dir || null,
          external: p.external === true,
          port: p.port ?? null,
          enginePort: p.enginePort ?? null,
          engineUp: p.engineUp ?? null,
          version: p.version ?? null,
          sizeBytes: p.sizeBytes ?? null,
          envOk: p.envOk ?? null,
          envHint: p.envHint || '',
        })),
        lastError: voice.error || null,
      },
    };
  }

  function launchItem(id, ok, extra = {}) {
    return { id, label: LAUNCH_LABELS[id] || id, ok: ok !== false, ...extra };
  }

  async function startComponent(id, opts = {}) {
    try {
      // 测试环境：与自动启动共用同一个逃生阀，避免单元测试真的拉起桥接/桌宠/语音。
      if (process.env.SURFCORE_SKIP_AUTOSTART === '1') {
        return launchItem(id, true, { message: '测试环境：跳过实际启动', skipped: true });
      }
      if (id === 'qq') {
        const status = await bridgeStatus();
        const stale = bridgeStaleReason(status);
        const bridge = stale ? await restartBridge({ dshWebUrl: currentDshUrl() }) : await startBridge({ dshWebUrl: currentDshUrl() });
        const snowluma = await launchSnowLuma().catch((error) => ({ ok: false, error: String(error?.message ?? error), hint: '检查 SnowLuma 安装目录/允许插件打开设置' }));
        const bridgeOk = bridge?.ok !== false;
        const snowOk = snowluma?.ok !== false || snowluma?.skipped === true || snowluma?.already === true;
        return launchItem(id, bridgeOk && snowOk, {
          message: [bridge?.message, snowluma?.message || snowluma?.error].filter(Boolean).join('；'),
          code: bridgeOk && snowOk ? '' : 'QQ_START_PARTIAL',
          error: bridgeOk ? (snowOk ? '' : `QQ 桥接已启动，但 SnowLuma 未打开：${snowluma?.error || '未知原因'}`) : (bridge?.error || bridge?.message || 'QQ 桥接启动失败'),
          hint: bridgeOk ? (snowOk ? '' : (snowluma?.hint || '启动 SnowLuma（launcher.bat）并确认端口 3000/3001')) : '检查桥接日志/端口；必要时重启 DSH',
          detail: { bridge, snowluma },
        });
      }
      if (id === 'bili') {
        const state = startSchedulerNow({ manual: true });
        return launchItem(id, state.running === true, {
          code: state.running ? '' : 'BILI_START_FAILED',
          error: state.running ? '' : `B站生物钟未启动：${state.reason || state.lastError || '未登录或配置缺失'}`,
          hint: state.running ? '' : '先在「B站」页完成扫码登录；仍失败看插件日志',
          detail: state,
        });
      }
      if (id === 'voice') {
        const bridge = await bridgeStatus().catch(() => ({ running: false }));
        if (!bridge.running) {
          return launchItem(id, false, { code: 'VOICE_BRIDGE_DOWN', error: '语音包由 QQ 桥接托管，桥接未运行', hint: '同时勾选「QQ（含 SnowLuma）」或先启动 QQ' });
        }
        const packs = await voicePacksSnapshot();
        const wanted = String(opts.voicePack === CLOUD_PACK_ID ? CLOUD_PACK_ID : 'voice-local');
        const pack = (packs.packs ?? []).find((p) => p.id === wanted);
        if (!pack) return launchItem(id, false, { code: 'VOICE_PACK_UNKNOWN', error: `未知语音包：${wanted}`, hint: '在「语音」页确认分支' });
        if (!pack.installed) {
          return launchItem(id, false, wanted === CLOUD_PACK_ID
            ? { code: 'VOICE_CLOUD_UNCONFIGURED', error: '云端还没配置', hint: '先在「语音」页填火山 AppID / AccessKey / 音色 ID 并保存' }
            : { code: 'VOICE_PACK_NOT_INSTALLED', error: `${pack.name || wanted} 还没安装`, hint: '先在「语音」页导入离线包' });
        }
        const r = wanted === CLOUD_PACK_ID
          ? await callBridge('/api/voice/cloud/activate', { method: 'POST', body: {}, timeoutMs: 15_000 })
          : await callBridge('/api/voice/packs/activate', { method: 'POST', body: { id: wanted }, timeoutMs: 90_000 });
        const data = r?.data ?? {};
        return launchItem(id, r?.ok !== false && data.ok !== false, {
          code: data.ok === false ? 'VOICE_START_FAILED' : '',
          error: data.ok === false ? (data.error || (wanted === CLOUD_PACK_ID ? '云端启用失败' : '语音包启动失败')) : '',
          hint: data.ok === false ? (data.hint || (wanted === CLOUD_PACK_ID ? '检查火山 AppID / AccessKey / 音色 ID' : '检查语音包是否装好、端口 8765 是否被占用')) : '',
          detail: { packId: wanted, ...data },
        });
      }
      if (id === 'pet') {
        if (!petService) {
          return launchItem(id, false, { code: 'PET_RUNTIME', error: '桌宠服务没接好', hint: '重启 DSH 后重试' });
        }
        const st = typeof petService.summary === 'function' ? petService.summary() : petService.status();
        if (!st?.installed) {
          return launchItem(id, false, {
            code: 'PET_NOT_INSTALLED', error: '桌宠程序还没就绪',
            hint: '去「技能 → 桌宠」看状态（pet-app 缺失时重装插件）',
          });
        }
        if (st.running) return launchItem(id, true, { message: '桌宠已经在跑', already: true, detail: st });
        if (!st.electronOk) {
          return launchItem(id, false, {
            code: 'PET_ELECTRON_MISSING', error: '没找到 Electron',
            hint: '去「技能 → 桌宠」点「下载 Electron」，或填本机 electron.exe 路径',
          });
        }
        const r = await petService.start();
        return launchItem(id, r?.ok !== false, {
          message: r?.ok === false ? '' : '桌宠已启动',
          code: r?.ok === false ? 'PET_START_FAILED' : '',
          error: r?.ok === false ? String(r.error || '桌宠启动失败') : '',
          hint: r?.ok === false ? '检查 Electron 路径 / pet-app；或看 data/pet/logs/pet.log' : '',
          detail: r,
        });
      }
      return launchItem(id, false, { code: 'UNKNOWN_COMPONENT', error: `未知启动项：${id}` });
    } catch (error) {
      return launchItem(id, false, {
        code: `${String(id).toUpperCase()}_START_FAILED`,
        error: `${LAUNCH_LABELS[id] || id} 启动失败：${String(error?.message ?? error).slice(0, 300)}`,
        hint: '看设置页状态/日志；修复后重试',
      });
    }
  }

  async function stopComponent(id, opts = {}) {
    try {
      if (id === 'qq') {
        const r = await stopBridge();
        return launchItem(id, r?.ok !== false, {
          message: 'QQ 桥接已停止（SnowLuma 本体不会被本程序关闭）',
          code: r?.ok === false ? 'QQ_STOP_FAILED' : '',
          error: r?.ok === false ? (r.error || 'QQ 桥接停止失败') : '',
          hint: r?.ok === false ? '看桥接日志/手动结束残留进程' : '',
          detail: r,
        });
      }
      if (id === 'bili') {
        const r = stopSchedulerNow();
        return launchItem(id, true, { message: r.wasRunning ? 'B站生物钟已停止' : 'B站生物钟本来就没在跑', detail: r });
      }
      if (id === 'voice') {
        const bridge = await bridgeStatus().catch(() => ({ running: false }));
        if (!bridge.running) return launchItem(id, true, { message: 'QQ 桥接未运行，语音包无需单独停止' });
        const packs = await voicePacksSnapshot();
        // 云端是 API 路由、没有进程；这里只停本地语音进程。
        const running = (packs.packs ?? []).filter((p) => p.running && p.kind !== 'api');
        if (!running.length) return launchItem(id, true, { message: '本地语音进程本来就没在跑（云端 API 不需要停止）' });
        const results = [];
        for (const p of running) {
          const r = await callBridge('/api/voice/packs/stop', { method: 'POST', body: { id: p.id }, timeoutMs: 30_000 });
          results.push({ id: p.id, ok: r?.ok !== false && r?.data?.ok !== false, error: r?.data?.error || r?.error || '' });
        }
        const failed = results.find((x) => !x.ok);
        return launchItem(id, !failed, {
          code: failed ? 'VOICE_STOP_FAILED' : '',
          error: failed ? (failed.error || `语音包 ${failed.id} 停止失败`) : '',
          hint: failed ? '检查端口占用；必要时在「语音」页手动停止' : '',
          detail: results,
        });
      }
      if (id === 'pet') {
        if (!petService) return launchItem(id, true, { message: '桌宠服务没接好，跳过' });
        const r = await petService.stop();
        return launchItem(id, r?.ok !== false, {
          message: r?.running ? '桌宠仍在运行' : '桌宠已停止',
          code: r?.ok === false ? 'PET_STOP_FAILED' : '',
          error: r?.ok === false ? String(r.error || '桌宠停止失败') : '',
          hint: r?.ok === false ? '看 data/pet/logs/pet.log，必要时手动结束 electron 进程' : '',
          detail: r,
        });
      }
      return launchItem(id, false, { code: 'UNKNOWN_COMPONENT', error: `未知停止项：${id}` });
    } catch (error) {
      return launchItem(id, false, {
        code: `${String(id).toUpperCase()}_STOP_FAILED`,
        error: `${LAUNCH_LABELS[id] || id} 停止失败：${String(error?.message ?? error).slice(0, 300)}`,
        hint: '看设置页状态/日志；必要时手动结束进程',
      });
    }
  }

  async function runLaunchAction(action, body) {
    const ids = normalizeLaunchComponents(body.components);
    if (!ids.length) {
      return { ok: false, code: 'NO_COMPONENTS', error: '没有选择要启动/停止的项目', hint: '至少勾选一项', items: [], status: await launchStatus() };
    }
    const items = [];
    // 停止时先停语音/桌宠（语音由 QQ 桥接托管），再停桥接；否则桥接先死会留下孤儿进程。
    const ordered = (action === 'stop' ? STOP_ORDER : START_ORDER).filter((id) => ids.includes(id));
    for (const id of ordered) {
      items.push(action === 'stop' ? await stopComponent(id, body) : await startComponent(id, body));
    }
    const status = await launchStatus();
    return { ok: items.every((x) => x.ok), items, status };
  }

  return {
    LAUNCH_IDS,
    LAUNCH_LABELS,
    normalizeLaunchComponents,
    launchStatus,
    localVoiceSnapshot,
    launchItem,
    startComponent,
    stopComponent,
    runLaunchAction,
  };
}
