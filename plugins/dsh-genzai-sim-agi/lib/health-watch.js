/**
 * @file lib/health-watch.js
 * @role P60-R3 看护探针的**宿主薄壳**：每 `health.probeMs`（默认 60s）探一次 3000/3001/3100/3199，
 *       把判定交给 `src/health-watch.js` 的纯逻辑，事件写进已有的 `gateEvents`（`gate:'health'`），
 *       手机在 `mobile.enabled && 在线设备 > 0` 时推一条横幅。
 * @exports createHealthWatch
 * @depends ../src/health-watch.js（纯逻辑）、./bridge.js（portOpen/status 探活）、
 *          ../../../src/gate-events.js（由装配层注入 store，本文件不落新存储）
 * @note **只报告、不自愈**：本文件不 import、不调用任何拉起/执行类接口，也没有子进程模块。
 *       所有探针都包 try/catch，单点失败只记 `actual:false`，绝不把异常抛进宿主事件循环。
 *       事件写失败（磁盘满/权限）只可能少一条记录，探针状态照常推进——
 *       不能因为写不进事件就永远不告警、也不恢复。
 * @ai 改这个文件前：① 探针只许碰端口和 `/api/status`，不许 await 业务；
 *     ② 上一轮没结束就跳过本轮（单飞布尔），避免 60s 定时器堆积；
 *     ③ 定时器必须 `.unref?.()`；④ 手机推送失败只写日志；
 *     ⑤ `scripts/test-health-watch.mjs` 的三层断言（静态禁令 / 导出无动词 / 注入探子 0 调用）会挡住自愈。
 *     ⑥ P60-R16：`probe-never-up` 跨进程去重——同一 `dedupeKey` 已有未确认事件就跳过（DSH 重启不再多记一条）。
 */
import fs from 'node:fs';
import { portOpen, status as bridgeStatus, lockPid } from './bridge.js';
import {
  DEFAULT_HEALTH, buildProbePlan, describeEvent, evaluateProbes, normalizeHealthConfig,
} from '../../../src/health-watch.js';
import { QQ_LOCK_FILE } from './paths.js';

const FIRST_DELAY_MS = 15_000;

function safeText(value, max = 200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function createHealthWatch(options = {}) {
  const gateEvents = options.gateEvents;
  if (!gateEvents || typeof gateEvents.record !== 'function') {
    throw new TypeError('createHealthWatch 需要 gateEvents（复用 data 下的闸门事件中心）');
  }
  const log = typeof options.log === 'function' ? options.log : () => {};
  const readConfig = typeof options.readConfig === 'function' ? options.readConfig : () => ({});
  const probeBridge = typeof options.bridgeStatus === 'function' ? options.bridgeStatus : bridgeStatus;
  const probePort = typeof options.portOpen === 'function' ? options.portOpen : portOpen;
  const readLock = typeof options.lockPid === 'function' ? options.lockPid : lockPid;
  // 手机横幅：装配层注入 getter（网关实例会被 rebuild 替换成新的）。
  const getMobileService = typeof options.mobileService === 'function' ? options.mobileService : () => null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setIntervalFn = typeof options.setInterval === 'function' ? options.setInterval : setInterval;
  const clearIntervalFn = typeof options.clearInterval === 'function' ? options.clearInterval : clearInterval;
  const setTimeoutFn = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimeoutFn = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const firstDelayMs = Number(options.firstDelayMs) >= 0 ? Number(options.firstDelayMs) : FIRST_DELAY_MS;
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_HEALTH.probeMs;
  // 门禁探子：本模块永远不调用它。`test-health-watch` 注入后断言 0 调用，
  // 抓的是「将来有人在这里偷偷加自愈」。
  void options.spawn;

  let prev = {};
  let timer = null;
  let firstTimer = null;
  let inFlight = false;
  let started = false;
  let broadcasts = 0;
  let skippedNeverUp = 0;
  const lastBroadcastAt = new Map();

  function currentConfig() {
    try {
      const config = readConfig();
      return config && typeof config === 'object' ? config : {};
    } catch (error) {
      log('[health] 读配置失败：', safeText(error?.message ?? error, 160));
      return {};
    }
  }

  function probeSettingsOf(config) {
    return normalizeHealthConfig(config?.health ?? {});
  }

  function lockExists() {
    try {
      if (typeof readLock === 'function' && readLock() !== null) return true;
    } catch {}
    try { return fs.existsSync(QQ_LOCK_FILE); } catch { return false; }
  }

  /** 桥接「该不该通」：主循环开关没关、或 lock 还在（崩了没来得及清）、或此刻就在跑。 */
  function bridgeExpected(config, running) {
    if (running) return true;
    try {
      if (config?.subsystems?.main?.enabled !== false) return true;
    } catch {}
    return lockExists();
  }

  async function probeBridgeOnce() {
    try {
      const result = await probeBridge();
      const ok = result?.ok === true && result?.running === true;
      const snowluma = result?.snowluma && typeof result.snowluma === 'object' ? result.snowluma : {};
      return { ok, snowluma };
    } catch (error) {
      log('[health] 桥接探针失败：', safeText(error?.message ?? error, 160));
      return { ok: false, snowluma: {} };
    }
  }

  async function probePortOnce(port) {
    try {
      return (await probePort(port, '127.0.0.1', 1500)) === true;
    } catch (error) {
      log(`[health] 端口 ${port} 探针失败：`, safeText(error?.message ?? error, 160));
      return false;
    }
  }

  /** 收齐四个探针的事实（并行，失败各自降级为 false）。 */
  async function collectFacts(config) {
    const bridge = await probeBridgeOnce();
    let http = false;
    let ws = false;
    try {
      [http, ws] = await Promise.all([probePortOnce(3000), probePortOnce(3001)]);
    } catch {}
    const mobileEnabled = config?.mobile?.enabled === true;
    const mobileOk = mobileEnabled ? await probePortOnce(Number(config?.mobile?.port) || 3199) : false;
    return {
      bridgeOk: bridge.ok,
      bridgeExpected: bridgeExpected(config, bridge.ok),
      bridgePort: Number(config?.consolePort) || 3100,
      snowluma: {
        http,
        ws,
        everConnected: bridge.snowluma?.everConnected === true,
        configured: Boolean(String(config?.snowluma?.wsUrl ?? '').trim() || String(config?.snowluma?.httpUrl ?? '').trim()),
        httpUrl: config?.snowluma?.httpUrl,
        wsUrl: config?.snowluma?.wsUrl,
      },
      mobileEnabled,
      mobileOk,
      mobilePort: Number(config?.mobile?.port) || 3199,
    };
  }

  /** 手机横幅：只在开启且真的有在线设备时推；失败只写日志（不影响探针）。 */
  async function broadcastHealth(event, copy, settings) {
    if (event.type !== 'record') return;
    if (event.event === 'probe-restored') return;
    const service = (() => { try { return getMobileService(); } catch { return null; } })();
    if (!service || typeof service.broadcast !== 'function') return;
    let online = 0;
    try { online = Array.isArray(service.onlineDevices?.()) ? service.onlineDevices().length : 0; } catch { online = 0; }
    if (online <= 0) return;
    const key = String(event.target || '');
    const last = Number(lastBroadcastAt.get(key) || 0);
    const at = now();
    if (last > 0 && (at - last) < settings.quietMs) return;
    lastBroadcastAt.set(key, at);
    const level = event.event === 'probe-never-up' || event.event === 'probe-degraded' ? 'warn' : 'down';
    try {
      await service.broadcast({
        action: 'health',
        at,
        level,
        target: String(event.target || ''),
        title: copy.title,
        text: copy.text,
        code: String(event.code || ''),
        since: Number(event?.evidence?.downMinutes) > 0 ? at - Number(event.evidence.downMinutes) * 60_000 : at,
      });
      broadcasts += 1;
    } catch (error) {
      log('[health] 手机横幅推送失败：', safeText(error?.message ?? error, 160));
    }
  }

  async function writeEvents(events, settings) {
    for (const event of events) {
      if (!event || typeof event !== 'object') continue;
      try {
        if (event.type === 'clear') {
          if (typeof gateEvents.ackByDedupe === 'function') gateEvents.ackByDedupe(event.dedupeKey);
          continue;
        }
        if (event.type !== 'record') continue;
        // P60-R16：跨进程去重。`prev` 是进程内状态，DSH 每次重启都从 {} 开始，
        // 于是 `probe-never-up` 会带着同一个 dedupeKey 再记一条（实测每次重启多一条）。
        // 事件中心已有同一 dedupeKey 的**未确认**事件就跳过；主人确认过（ack）之后允许再记。
        if (event.event === 'probe-never-up' && hasUnackedEvent(event.dedupeKey)) {
          skippedNeverUp += 1;
          continue;
        }
        const copy = describeEvent(event);
        gateEvents.record({
          gate: 'health',
          kind: 'fault',
          event: event.event,
          level: event.level,
          action: event.event === 'probe-restored' ? 'allowed' : 'blocked',
          subject: event.subject,
          reason: { code: event.code, message: copy.title },
          impact: copy.impact,
          recommendation: copy.text,
          confidence: 'confirmed',
          dedupeKey: event.dedupeKey,
          evidence: { ...(event.evidence ?? {}), downMinutes: Number(event.minutes) || 0 },
        });
        await broadcastHealth(event, copy, settings);
      } catch (error) {
        log('[health] 写事件失败：', safeText(error?.message ?? error, 160));
      }
    }
  }

  /** 跨进程去重查询：事件中心里是否已有同一 dedupeKey 的未确认事件。 */
  function hasUnackedEvent(dedupeKey) {
    const key = String(dedupeKey ?? '');
    if (!key || typeof gateEvents.list !== 'function') return false;
    try {
      const listed = gateEvents.list({ limit: 500, includeAcked: false });
      const rows = Array.isArray(listed?.events) ? listed.events : [];
      return rows.some((row) => row && String(row.dedupeKey ?? '') === key && row.ack !== true);
    } catch (error) {
      // 读不到就按「没有」处理：宁可多一条，不能因此不告警、也不能把探针拖垮。
      log('[health] 读未确认事件失败：', safeText(error?.message ?? error, 160));
      return false;
    }
  }

  /** 跑一轮：单飞（上一轮没结束就跳过），异常只进日志。 */
  async function tick() {
    if (inFlight) return { skipped: true };
    inFlight = true;
    try {
      const config = currentConfig();
      const settings = probeSettingsOf(config);
      if (!settings.enabled) return { skipped: true, disabled: true };
      const facts = await collectFacts(config);
      const plan = buildProbePlan(facts, config);
      const at = now();
      const result = evaluateProbes(prev, plan, settings, at);
      prev = result.next;
      await writeEvents(result.events, settings);
      return { ok: true, events: result.events.length, plan: plan.length };
    } catch (error) {
      log('[health] 本轮看护失败：', safeText(error?.message ?? error, 160));
      return { ok: false };
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (started) return { ok: true, already: true };
    const config = currentConfig();
    const settings = probeSettingsOf(config);
    if (!settings.enabled) {
      log('[health] 看护已关闭（health.enabled=false）');
      return { ok: true, disabled: true };
    }
    started = true;
    const every = Number(options.intervalMs) > 0 ? intervalMs : settings.probeMs;
    firstTimer = setTimeoutFn(() => { void tick(); }, firstDelayMs);
    firstTimer?.unref?.();
    timer = setIntervalFn(() => { void tick(); }, every);
    timer?.unref?.();
    log(`[health] 看护已启动：每 ${Math.round(every / 1000)} 秒探 3000/3001/3100/3199（只报告，不拉起）`);
    return { ok: true, intervalMs: every };
  }

  function stop() {
    if (firstTimer) { try { clearTimeoutFn(firstTimer); } catch {} firstTimer = null; }
    if (timer) { try { clearIntervalFn(timer); } catch {} timer = null; }
    started = false;
    return { ok: true };
  }

  return {
    start,
    stop,
    tick,
    // 只读快照：重启后核实 / 诊断用，不参与判定。
    snapshot: () => ({
      started,
      inFlight,
      state: Object.fromEntries(Object.entries(prev).map(([key, value]) => [key, { ...value }])),
      broadcasts,
      skippedNeverUp,
    }),
  };
}
