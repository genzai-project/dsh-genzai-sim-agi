/**
 * @file lib/routes/processes.js
 * @role 进程卡：QQ 桥接（含 SnowLuma）/ B站 调度器 / 本地语音 / 桌宠 的状态与“随 DSH 启动”
 * @exports createProcessesHandler
 * @depends 由 index/register 注入（bridge/launch/pet/runtime-control）
 * @note 这里只读状态 + 写 `platforms.start.<id>`；启停动作仍走 `/bridge` 的 start-selected/stop-selected。
 * @ai 改这个文件前：① 云端语音、分系统模型不属于进程层；② 单项失败降级为 statusKnown:false，不 500；
 *     ③ 不返回 token/密钥；④ 桥接只探测一次，别在循环里反复调。
 */
export function createProcessesHandler(deps) {
  const {
    json, readBody,
    bridgeStatus, bridgeStaleReason, diagnoseSnowLuma, getSchedulerStatus,
    localVoiceSnapshot, petService, platformStartState, saveUnified,
    fs, BILI_CRED, pluginLog = () => {},
    statusCache = null,
  } = deps;
  for (const [name, value] of Object.entries({
    json, readBody, bridgeStatus, bridgeStaleReason, diagnoseSnowLuma,
    getSchedulerStatus, localVoiceSnapshot, petService, platformStartState, saveUnified,
  })) {
    if (!value) throw new Error(`createProcessesHandler: 缺少依赖 ${name}`);
  }
  const cache = statusCache && typeof statusCache.get === 'function' ? statusCache : null;

  function countSessions(sessions) {
    if (Array.isArray(sessions)) return sessions.length;
    if (sessions && typeof sessions === 'object') return Object.keys(sessions).length;
    return 0;
  }

  async function buildStatus({ force = false } = {}) {
    const starts = platformStartState();
    let bridge = { running: false };
    try {
      bridge = cache
        ? await cache.get('bridge', 2000, () => bridgeStatus(), { force })
        : await bridgeStatus();
    } catch (error) { bridge = { running: false, error: String(error?.message ?? error) }; }
    const [voice, snowDiagnosis] = await Promise.all([
      (cache
        ? cache.get('voiceLocal', 5000, () => localVoiceSnapshot(), { force })
        : localVoiceSnapshot()
      ).catch((error) => ({
        installed: false, running: false, id: '', label: '本地语音包', degraded: true,
        ports: { voxd: false, gsv: false }, error: String(error?.message ?? error),
      })),
      diagnoseSnowLuma(bridge?.snowluma ?? {}, { bridge }).catch(() => ({ state: 'unknown', hint: '' })),
    ]);
    const queues = bridge?.queues ?? null;
    const queueDepth = (Array.isArray(queues?.prompt) ? queues.prompt.length : 0)
      + (Array.isArray(queues?.retry) ? queues.retry.length : 0);
    const pendingWake = Number(queues?.pendingWakeKeys) || 0;
    const outbox = Number(queues?.outbox?.count) || 0;
    const sessions = countSessions(bridge?.sessions);
    const busy = bridge?.running === true
      && (sessions > 0 || queueDepth > 0 || pendingWake > 0 || outbox > 0);
    const staleReason = bridge?.running === true ? String(bridgeStaleReason(bridge) || '') : '';

    let pet = { installed: false, running: false, pid: null, electronOk: false, electronPath: '', appDir: '', statusKnown: false };
    try {
      const summary = typeof petService.summary === 'function' ? petService.summary() : petService.status();
      pet = {
        installed: summary?.installed === true,
        running: summary?.running === true,
        pid: summary?.pid ?? null,
        electronOk: summary?.electronOk === true,
        electronPath: String(summary?.electronPath || ''),
        appDir: String(summary?.appDir || ''),
        statusKnown: true,
      };
    } catch (error) {
      pet.error = String(error?.message ?? error).slice(0, 160);
    }

    let biliLoggedIn = false;
    try { biliLoggedIn = Boolean(BILI_CRED) && fs.existsSync(BILI_CRED); } catch {}
    let scheduler = { running: false };
    try { scheduler = getSchedulerStatus() ?? scheduler; } catch {}

    const rows = {
      qq: {
        id: 'qq', label: 'QQ 桥接', running: bridge?.running === true, ok: bridge?.ok !== false,
        port: bridge?.port ?? null, pid: bridge?.pid ?? bridge?.lockPid ?? null,
        stale: Boolean(staleReason), staleReason,
        snowluma: {
          connected: bridge?.snowluma?.connected === true,
          everConnected: bridge?.snowluma?.everConnected === true,
          accountOnline: bridge?.snowluma?.accountOnline === true,
          state: snowDiagnosis?.state || 'unknown',
          hint: snowDiagnosis?.hint || '',
        },
        sessions, queues: { depth: queueDepth, pendingWake, outbox }, busy,
        autoStart: starts.qq === true,
        error: bridge?.error || '',
      },
      bili: {
        id: 'bili', label: 'B站 调度器', running: scheduler?.running === true,
        lastTickAt: scheduler?.lastTickAt || null, reason: scheduler?.reason || '',
        error: scheduler?.lastError || '', loggedIn: biliLoggedIn,
        autoStart: starts.bili === true,
      },
      voice: {
        id: 'voice', label: '本地语音', installed: voice.installed === true,
        running: voice.running === true, packId: voice.id || '', name: voice.label || '本地语音包',
        degraded: voice.degraded === true, ports: voice.ports ?? { voxd: false, gsv: false },
        error: voice.error || '', autoStart: starts.voice === true,
      },
      pet: {
        id: 'pet', label: '桌宠', ...pet,
      },
    };
    const runningCount = ['qq', 'bili', 'voice', 'pet'].filter((id) => rows[id]?.running === true).length;
    return {
      ok: true,
      checkedAt: new Date().toISOString(),
      rows,
      autoStart: { qq: starts.qq === true, bili: starts.bili === true, voice: starts.voice === true },
      counts: { running: runningCount, total: 4 },
    };
  }

  async function handleProcesses(req, res) {
    if (req.method === 'GET') {
      const force = /(?:^|[?&])refresh=1(?:&|$)/.test(String(req.url || ''));
      json(res, 200, await buildStatus({ force }));
      return;
    }
    const raw = await readBody(req);
    let body = {};
    try { body = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw ?? {}); } catch {
      json(res, 400, { ok: false, code: 'PROCESS_JSON', error: '请求体不是合法 JSON' });
      return;
    }
    const action = String(body?.action ?? '');
    if (action === 'auto-start') {
      const id = String(body?.id ?? '').trim();
      if (!['qq', 'bili', 'voice'].includes(id)) {
        json(res, 400, {
          ok: false, code: 'PROCESS_AUTO_ID', error: `这个进程没有「随 DSH 启动」：${id || '(空)'}`,
          hint: '只有 QQ 桥接 / B站 调度器 / 本地语音有自动启动；桌宠是第三方模块，保持手动',
        });
        return;
      }
      if (typeof body?.enabled !== 'boolean') {
        json(res, 400, { ok: false, code: 'PROCESS_AUTO_VALUE', error: 'enabled 必须是 true / false' });
        return;
      }
      try {
        saveUnified({ platforms: { start: { [id]: body.enabled } } });
      } catch (error) {
        json(res, 500, {
          ok: false, code: 'PROCESS_AUTO_SAVE', error: `保存失败：${String(error?.message ?? error).slice(0, 160)}`,
          hint: '检查 data/config.json 是否可写',
        });
        return;
      }
      pluginLog(`[processes] 随 DSH 启动 ${id}=${body.enabled ? '开' : '关'}`);
      statusCache?.invalidate?.('');
      json(res, 200, { ok: true, id, enabled: body.enabled, autoStart: platformStartState() });
      return;
    }
    json(res, 400, { ok: false, code: 'PROCESS_ACTION', error: `未知 action：${action || '(空)'}`, hint: '支持 auto-start' });
  }

  handleProcesses.status = buildStatus;
  return handleProcesses;
}
