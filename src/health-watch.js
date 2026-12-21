/**
 * @file src/health-watch.js
 * @role P60-R3 看护与告警的**纯逻辑**：探针判定表 + 状态机（连续失败/去重/升级/恢复）+ 中文文案。
 * @exports DEFAULT_HEALTH, HEALTH_FAIL_THRESHOLD, PROBE_PORTS, normalizeHealthConfig,
 *          buildProbePlan, evaluateProbes, describeEvent, healthTargetLabel,
 *          healthApplicabilityContext, healthEventApplicable
 * @depends 无（不 import 任何东西：不碰磁盘、不开定时器、不拉起进程）
 * @note 这是「只报告、不自愈」的一半：I/O 与定时器在
 *       `plugins/dsh-genzai-sim-agi/lib/health-watch.js`（宿主薄壳）。
 *       事件落盘复用 `src/gate-events.js` 的 `gate:'health'` 命名空间，**不新建事件存储**。
 *       判定表照抄桥接既有的 `everConnected` 语义（`src/bridge.js:4132`）：
 *       「从没连上」不是「断线」，只给一次黄色提示，不重复、不升级。
 * @ai 改这个文件前：① 只准写纯函数，禁止 fs/net/timer/子进程；
 *     ② 文案（人话）只在这里，页面和手机只渲染事件里存的 reason/impact/recommendation；
 *     ③ 新增事件类型必须同时在 describeEvent 里给中文标题与下一步；
 *     ④ 改状态机必须同步 `scripts/test-health-watch.mjs`（连续 3 次才报 / 10 分钟不重复 /
 *        60 分钟升级一次 / 恢复用 ackByDedupe 消警 / never-up 只一次 / 父级断不报子级）。
 */

/** 看护参数默认值（`src-ui/05-schema.js` 的 `health.*` 与 `lib/store.js` 的 readDefaults 同源）。 */
export const DEFAULT_HEALTH = Object.freeze({
  enabled: true,
  probeMs: 60_000,
  // 同一个 down 在 10 分钟内不重发（去重窗口）。
  repeatMs: 600_000,
  // 断满 60 分钟只升级一次。
  escalateMs: 3_600_000,
  // 手机横幅节流。
  quietMs: 600_000,
});

/** 连续失败几次才报 down（≈3 分钟，避免一次抖动就炸）。 */
export const HEALTH_FAIL_THRESHOLD = 3;

/** 探针端口：SnowLuma HTTP / WS，桥接控制台，手机网关。控制台与手机会被配置覆盖。 */
export const PROBE_PORTS = Object.freeze({ snowlumaHttp: 3000, snowlumaWs: 3001, console: 3100, mobile: 3199 });

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 把 `cfg.health`（用户配置，可能缺键/类型错）归一成一份可用的参数。 */
export function normalizeHealthConfig(raw = {}) {
  const cfg = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: cfg.enabled !== false,
    probeMs: num(cfg.probeMs, DEFAULT_HEALTH.probeMs, 10_000, 3_600_000),
    repeatMs: num(cfg.repeatMs, DEFAULT_HEALTH.repeatMs, 60_000, 86_400_000),
    escalateMs: num(cfg.escalateMs, DEFAULT_HEALTH.escalateMs, 600_000, 86_400_000),
    quietMs: num(cfg.quietMs, DEFAULT_HEALTH.quietMs, 60_000, 86_400_000),
    failThreshold: HEALTH_FAIL_THRESHOLD,
  };
}

const TARGET_LABELS = Object.freeze({
  bridge: '主循环和 QQ 桥接',
  snowluma: 'SnowLuma',
  'snowluma-http': 'SnowLuma 的 3000 端口',
  'snowluma-ws': 'SnowLuma 的 3001 端口',
  'mobile-gateway': '手机网关（3199）',
});

/** `snowluma-http:3000` → `SnowLuma 的 3000 端口`；不认识的 target 原样返回。 */
export function healthTargetLabel(target) {
  const text = String(target ?? '').trim();
  if (!text) return '链路';
  const id = text.split(':')[0];
  return TARGET_LABELS[id] || text;
}

function portOf(url, fallback) {
  const matched = String(url ?? '').match(/:(\d{2,5})(?:\/|$)/);
  const port = matched ? Number(matched[1]) : 0;
  return port >= 1 && port <= 65535 ? port : fallback;
}

/**
 * 判定表（R2 规格 1.4）：先算「该不该通」（expected），再看「实际通没通」（actual）。
 *
 * 输入 `facts`（宿主薄壳探来的事实，全部布尔/端口号）：
 *   `bridgeOk / bridgeExpected / bridgePort`、
 *   `snowluma: { http, ws, everConnected, configured }`、
 *   `mobileEnabled / mobileOk / mobilePort`。
 *
 * 输出数组，每项 `{ id, target, expected, actual, kind }`，`kind` ∈
 * `ok | down | idle | never-up`（`idle` = 设计上就该关着，不告警）。
 *
 * 两条硬规则：①父级（桥接）断就不单独报子级；②从没过线的不算断线（只给一次黄色提示）。
 */
export function buildProbePlan(facts = {}, cfg = {}) {
  const src = facts && typeof facts === 'object' ? facts : {};
  const config = cfg && typeof cfg === 'object' ? cfg : {};
  const bridgePort = num(src.bridgePort ?? config.consolePort, PROBE_PORTS.console, 1, 65535);
  const snow = src.snowluma && typeof src.snowluma === 'object' ? src.snowluma : {};
  const httpPort = portOf(snow.httpUrl ?? config.snowluma?.httpUrl, PROBE_PORTS.snowlumaHttp);
  const wsPort = portOf(snow.wsUrl ?? config.snowluma?.wsUrl, PROBE_PORTS.snowlumaWs);
  const mobileCfg = config.mobile && typeof config.mobile === 'object' ? config.mobile : {};
  const mobilePort = num(src.mobilePort ?? mobileCfg.port, PROBE_PORTS.mobile, 1, 65535);

  const bridgeOk = src.bridgeOk === true;
  const bridgeExpected = src.bridgeExpected === true;
  const plan = [{
    id: 'bridge',
    target: `bridge:${bridgePort}`,
    expected: bridgeExpected,
    actual: bridgeOk,
    kind: bridgeOk ? 'ok' : (bridgeExpected ? 'down' : 'idle'),
  }];

  // SnowLuma：桥接没通就不判子级；没配置就不告警；从没连上 → 一次性黄色提示。
  if (bridgeOk && snow.configured === true) {
    const httpOk = snow.http === true;
    const wsOk = snow.ws === true;
    const anyDown = !httpOk || !wsOk;
    if (snow.everConnected === true) {
      plan.push({
        id: 'snowluma-http',
        target: `snowluma-http:${httpPort}`,
        expected: true,
        actual: httpOk,
        kind: httpOk ? 'ok' : 'down',
      });
      plan.push({
        id: 'snowluma-ws',
        target: `snowluma-ws:${wsPort}`,
        expected: true,
        actual: wsOk,
        kind: wsOk ? 'ok' : 'down',
      });
    } else if (anyDown) {
      // 从没连上：两个端口合成一条黄色提示，避免「4 条一起炸」。
      plan.push({
        id: 'snowluma',
        target: `snowluma:${httpPort}+${wsPort}`,
        expected: true,
        actual: false,
        kind: 'never-up',
      });
    } else {
      plan.push({ id: 'snowluma-http', target: `snowluma-http:${httpPort}`, expected: true, actual: true, kind: 'ok' });
      plan.push({ id: 'snowluma-ws', target: `snowluma-ws:${wsPort}`, expected: true, actual: true, kind: 'ok' });
    }
  }

  // 手机网关：只在 `mobile.enabled` 时探/报；关着时端口不通是正常的。
  if (src.mobileEnabled === true) {
    const ok = src.mobileOk === true;
    plan.push({
      id: 'mobile-gateway',
      target: `mobile-gateway:${mobilePort}`,
      expected: true,
      actual: ok,
      kind: ok ? 'ok' : 'down',
    });
  }

  return plan;
}

function blankState() {
  return {
    state: 'idle', failStreak: 0, since: 0, notified: false, lastEventAt: 0, escalated: false, restoredAt: 0,
  };
}

function minutesOf(from, at) {
  if (!(from > 0)) return 0;
  return Math.max(1, Math.round((at - from) / 60_000));
}

/**
 * 状态机（R2 规格 1.6）：吃上一轮状态 + 本轮判定表，吐下一轮状态 + 待落盘事件。
 *
 * @param {object} prev  上一轮 `{ [target]: state }`（首轮传 `{}`；进程重启即重置）
 * @param {Array} probes `buildProbePlan()` 的结果
 * @param {object} cfg   `{ health: {...} }` 或已归一参数
 * @param {number} now   毫秒时间戳（测试注入，保证可复现）
 * @returns {{ next: object, events: Array }}
 *   `events[]` 里 `type:'record'` 的交给 `gateEvents.record`；
 *   `type:'clear'` 的交给 `gateEvents.ackByDedupe(dedupeKey)`（恢复时自动消警）。
 */
export function evaluateProbes(prev, probes, cfg, now) {
  const rawCfg = cfg && typeof cfg === 'object' && cfg.health ? cfg.health : cfg;
  const health = normalizeHealthConfig(rawCfg);
  const at = Number(now) > 0 ? Number(now) : Date.now();
  const prevMap = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {};
  const list = Array.isArray(probes) ? probes : [];
  const next = {};
  const events = [];

  for (const probe of list) {
    if (!probe || typeof probe !== 'object') continue;
    const target = String(probe.target ?? '').trim();
    if (!target) continue;
    const before = prevMap[target] && typeof prevMap[target] === 'object' ? prevMap[target] : {};
    const cur = { ...blankState(), ...before };
    const kind = String(probe.kind ?? 'idle');
    const downKey = `health:${target}:down`;
    const restoredKey = `health:${target}:restored`;
    const neverUpKey = `health:${target}:never-up`;

    if (kind === 'ok' || kind === 'idle') {
      if (cur.state === 'down') {
        if (kind === 'ok' && cur.notified === true) {
          const downMinutes = minutesOf(cur.since, at);
          events.push({
            type: 'record',
            event: 'probe-restored',
            level: 'L1',
            target,
            dedupeKey: restoredKey,
            code: 'HEALTH_PROBE_RESTORED',
            subject: { target, expected: true, actual: true },
            evidence: { downMinutes, lastOkAt: new Date(at).toISOString() },
            minutes: downMinutes,
          });
        }
        // 不管当初有没有真的报过，恢复都要把「未处理」的 down 确认掉：
        // 主人明明连上了，不该再被一条红事件追着点「知道了」。
        events.push({ type: 'clear', target, dedupeKey: downKey });
        next[target] = { ...blankState(), state: 'ok', lastEventAt: at, restoredAt: at };
        continue;
      }
      next[target] = { ...blankState(), state: 'ok', lastEventAt: Number(cur.lastEventAt) || 0, restoredAt: Number(cur.restoredAt) || 0 };
      continue;
    }

    if (kind === 'never-up') {
      // 每个进程每个 target 只发一次；之后不重复、不升级。
      if (cur.state !== 'never-up') {
        const tooSoon = Number(cur.lastEventAt) > 0 && (at - Number(cur.lastEventAt)) < health.repeatMs;
        if (tooSoon) {
          next[target] = { ...cur, state: 'never-up', notified: false, failStreak: 0 };
          continue;
        }
        next[target] = {
          ...blankState(), state: 'never-up', since: at, notified: true, lastEventAt: at,
        };
        events.push({
          type: 'record',
          event: 'probe-never-up',
          level: 'L1',
          target,
          dedupeKey: neverUpKey,
          code: 'HEALTH_PROBE_NEVER_UP',
          subject: { target, expected: true, actual: false },
          evidence: { probeMs: health.probeMs, lastOkAt: '' },
          minutes: 0,
        });
        continue;
      }
      next[target] = { ...cur, failStreak: 0 };
      continue;
    }

    if (kind !== 'down') {
      next[target] = { ...cur };
      continue;
    }

    const streak = Number(cur.failStreak || 0) + 1;
    cur.failStreak = streak;

    if (cur.state !== 'down') {
      if (streak < health.failThreshold) {
        next[target] = { ...cur };
        continue;
      }
      const tooSoon = Number(cur.lastEventAt) > 0 && (at - Number(cur.lastEventAt)) < health.repeatMs;
      if (tooSoon) {
        // 10 分钟内的抖动：只挂起（state='watch'），不进 down——
        // 进了 down 就不会再走到边沿，整段故障都会静默；挂起则窗口过后会补报一条。
        next[target] = {
          ...cur, state: 'watch', notified: false, failStreak: streak, lastEventAt: Number(cur.lastEventAt) || 0,
        };
        continue;
      }
      next[target] = {
        ...blankState(),
        state: 'down',
        failStreak: streak,
        since: at,
        notified: true,
        lastEventAt: at,
        escalated: false,
      };
      events.push({
        type: 'record',
        event: 'probe-down',
        level: 'L2',
        target,
        dedupeKey: downKey,
        code: 'HEALTH_PROBE_DOWN',
        subject: { target, expected: true, actual: false },
        evidence: {
          consecutiveFailures: streak,
          firstFailureAt: new Date(at).toISOString(),
          lastOkAt: Number(cur.lastEventAt) > 0 ? new Date(Number(cur.lastEventAt)).toISOString() : '',
          probeMs: health.probeMs,
        },
        minutes: 0,
      });
      continue;
    }

    // 已经 down：断满升级窗口只升级一次。
    if (
      cur.notified === true
      && health.escalateMs > 0
      && cur.escalated !== true
      && (at - Number(cur.since || at)) >= health.escalateMs
    ) {
      const downMinutes = minutesOf(cur.since, at);
      cur.escalated = true;
      cur.lastEventAt = at;
      events.push({
        type: 'record',
        event: 'probe-degraded',
        level: 'L2',
        target,
        dedupeKey: `health:${target}:down`,
        code: 'HEALTH_PROBE_DEGRADED',
        subject: { target, expected: true, actual: false },
        evidence: { downMinutes, consecutiveFailures: streak, probeMs: health.probeMs },
        minutes: downMinutes,
      });
    }
    next[target] = { ...cur };
  }

  return { next, events };
}

/**
 * P77-S7（契约 §1.2 健康横幅）：从当前配置算「哪些看护事件还适用」的上下文。
 *
 * 适用性 ≠ 探针期望规则（探针仍按 buildProbePlan / `lib/health-watch.js` 的 bridgeExpected 现状走，没改）。
 * 这里只决定**历史未确认事件现在还要不要顶在横幅上 / 算不算 counts.unacked**：
 *   · 主人把对应子系统关了（主循环关 → 桥接不再要求；QQ 关 → SnowLuma / wake-suspended 不再要求；
 *     手机网关关 → mobile-gateway 不再要求）→ 历史事件不再适用（不删除、不改写 ack）；
 *   · 重新启用后，仍未确认/未恢复的同类事件自动重新适用；
 *   · 配置读不到（qqConfig 不是对象）→ 一律 applicable=true，不能因为读不到配置就把真实告警藏掉。
 *
 * 只读、纯函数：不写事件文件、不改 ack、不发网络请求。
 */
export function healthApplicabilityContext(qqConfig) {
  const cfg = qqConfig && typeof qqConfig === 'object' && !Array.isArray(qqConfig) ? qqConfig : null;
  if (!cfg) return { known: false, mainEnabled: false, qqEnabled: false, mobileEnabled: false };
  const subs = cfg.subsystems && typeof cfg.subsystems === 'object' && !Array.isArray(cfg.subsystems) ? cfg.subsystems : {};
  const on = (id) => Boolean(subs[id] && subs[id].enabled === true);
  // 与 normalizeSubsystemsConfig 同一依赖规则：任一依赖子系统启用 ⇒ 主循环必须启用。
  const anyDependent = ['qq', 'wechat', 'bili', 'work', 'paint'].some(on);
  const mobile = cfg.mobile && typeof cfg.mobile === 'object' ? cfg.mobile : {};
  return {
    known: true,
    mainEnabled: on('main') || anyDependent,
    qqEnabled: on('qq'),
    mobileEnabled: mobile.enabled === true,
  };
}

/**
 * 一条看护事件在当前配置下是否适用（横幅是否显示、是否计入 counts.unacked）。
 * @param {object} event gate-events 行（gate==='health'）
 * @param {object} context healthApplicabilityContext() 的结果
 */
export function healthEventApplicable(event, context = {}) {
  const ctx = context && typeof context === 'object' ? context : {};
  if (ctx.known !== true) return true;
  const name = String(event?.event ?? '');
  const target = String(event?.subject?.target ?? event?.target ?? '');
  const id = target.split(':')[0];
  if (name === 'wake-suspended') return ctx.qqEnabled === true;
  if (id === 'bridge') return ctx.mainEnabled === true;
  if (id.startsWith('snowluma')) return ctx.qqEnabled === true;
  if (id === 'mobile-gateway') return ctx.mobileEnabled === true;
  // 不认识的目标：保持适用（宁可多显示，不藏真实告警）。
  return true;
}

function withDuration(title, minutes) {
  const n = Number(minutes) || 0;
  return n > 0 ? `${title}（已断 ${n} 分钟）` : title;
}

/**
 * 人话文案（R2 规格 1.7）：标题 ≤1 行，正文一句「下一步」。
 * 同一个事件类型绝不出现两套说法——控制台横幅、手机横幅、事件卡都读这里。
 */
export function describeEvent(event = {}) {
  const ev = String(event?.event ?? '');
  const target = String(event?.subject?.target ?? event?.target ?? '');
  const label = healthTargetLabel(target);
  const minutes = Number(event?.minutes ?? event?.evidence?.downMinutes) || 0;
  const id = target.split(':')[0];

  if (ev === 'probe-restored') {
    return {
      title: `${label} 已恢复`,
      text: '问题自己好了，横幅会自动消失；事件里留一条轻提示。',
      impact: '链路已恢复。',
    };
  }
  if (ev === 'probe-never-up') {
    return {
      title: 'QQ 还没开机：SnowLuma 没启动',
      text: '想收发 QQ 就双击电脑上的 launcher.bat 启动 SnowLuma；不用 QQ 可忽略。',
      impact: 'QQ 消息收发不可用；主循环和其他子系统不受影响。',
    };
  }
  if (ev === 'probe-degraded') {
    return {
      title: withDuration(`${label} 还是不通`, minutes || 60),
      text: id.startsWith('snowluma')
        ? '双击电脑上的 launcher.bat 启动 SnowLuma；恢复后横幅会自动消失。'
        : id === 'mobile-gateway'
          ? '到「手机」页看房间开关；主机功能不受影响。'
          : '到控制台看桥接进程并手动启动；看护只报告，不会自己拉起。',
      impact: '故障持续中；不会自动重启任何进程。',
    };
  }
  if (ev === 'wake-suspended') {
    return {
      title: '自动唤醒已暂停：SnowLuma 发不出去',
      text: '修好 SnowLuma 后会自动恢复；这期间不会空烧 token。',
      impact: '自动唤醒暂停；已有消息不丢。',
    };
  }
  // probe-down
  if (id === 'bridge') {
    return {
      title: withDuration('主循环和 QQ 桥接都没在跑', minutes),
      text: '点「查看桥接」或到控制台手动启动；看护只报告，不会自己拉起。',
      impact: 'QQ 收发和依赖桥接的功能都不可用。',
    };
  }
  if (id.startsWith('snowluma')) {
    return {
      title: withDuration('QQ 收不到了：SnowLuma 掉线', minutes),
      text: '双击电脑上的 launcher.bat 启动 SnowLuma；恢复后这条会自己消失。',
      impact: 'QQ 消息收发不可用；自动唤醒会跳过，避免空烧 token。',
    };
  }
  if (id === 'mobile-gateway') {
    return {
      title: withDuration('手机连不上了（3199 没在听）', minutes),
      text: '到「手机」页看房间开关；主机功能不受影响。',
      impact: '手机端打不开；QQ/主循环不受影响。',
    };
  }
  return {
    title: withDuration(`${label} 不通`, minutes),
    text: '按事件里的目标检查对应进程；看护只报告，不会自己拉起。',
    impact: '相关功能可能不可用。',
  };
}
