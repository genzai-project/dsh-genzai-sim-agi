#!/usr/bin/env node
// @domain main
/**
 * 标签：gate（纯逻辑 + 临时角色目录 + 假 sessionController；不启 DSH、不发 QQ、不写真实数据）
 *
 * P63-R9：心跳闲置退避（默认开，最长 2 小时，主人事件重置）。
 *
 * 钉住：
 *   · `heartbeatBackoff` 五档边界（59m/60m、2h59m/3h、11h59m/12h、23h59m/24h）；
 *   · 关闭 → 基准；maxMs 夹取；基准 > 上限时不低于基准；基准非法回 5 分钟；
 *   · `normalizeHeartbeatBackoff`：默认开/2 小时；范围 30 分钟–2 小时；坏值回默认；
 *   · 接线：`characterHeartbeatMs` → 退避后；`consoleState`/`mainStatus` 只读字段齐全；
 *   · 主人事件（manual/command/console/…）推进 lastOwnerAt → 立刻回基准；
 *     tick/heartbeat 等主动理由不推进（不会自己把自己重置）；
 *   · 多角色各自 lastOwnerAt/心跳互不影响；
 *   · 睡眠时心跳仍被拦（退避不改变睡眠语义）；
 *   · 心跳到点仍按名册 `lastTickAt + 心跳间隔` 算（退避只是把间隔调大）；
 *   · 配置：默认值/归一/模板/example 一致；静态契约（退避在 characterHeartbeatMs 里、
 *     lastOwnerAt 只在 owner 事件更新）。
 */
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import {
  HEARTBEAT_BACKOFF_LEVELS, HEARTBEAT_BACKOFF_MIN_MS, HEARTBEAT_BACKOFF_MAX_MS,
  DEFAULT_HEARTBEAT_BACKOFF, normalizeHeartbeatBackoff, heartbeatBackoff,
} from '../src/subsystems/heartbeat-backoff.js';
import {
  DEFAULT_HEARTBEAT_MS, normalizeHeartbeatMs,
} from '../src/subsystems/memory-gate.js';
import { DEFAULT_SUBSYSTEMS_CONFIG, normalizeSubsystemsConfig } from '../src/subsystems/config.js';
import { patchSubsystemState } from '../src/subsystems/state.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const BASE = 300000;

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}
function eq(actual, expected, label) {
  ok(actual === expected, label, `（实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}）`);
}

// ── 1) 纯粹退避：五档 + 边界 ────────────────────────────────────────────────
eq(HEARTBEAT_BACKOFF_MIN_MS, 30 * MINUTE, '最长间隔下限 30 分钟');
eq(HEARTBEAT_BACKOFF_MAX_MS, 120 * MINUTE, '最长间隔上限 2 小时');
eq(DEFAULT_HEARTBEAT_BACKOFF.enabled, true, '默认开');
eq(DEFAULT_HEARTBEAT_BACKOFF.maxMs, 120 * MINUTE, '默认最长 2 小时');
eq(HEARTBEAT_BACKOFF_LEVELS.map((item) => item.ms / MINUTE).join(','), '120,60,30,15', '五档（从长到短）');

const at = (idleMs, extra = {}) => heartbeatBackoff({ baseMs: BASE, idleMs, maxMs: 120 * MINUTE, enabled: true, ...extra });
eq(at(0), BASE, '闲置 0 → 基准 5 分钟');
eq(at(59 * MINUTE), BASE, '59 分钟 → 基准（第一档门槛内）');
eq(at(60 * MINUTE), 15 * MINUTE, '60 分钟 → 15 分钟');
eq(at(2 * HOUR + 59 * MINUTE), 15 * MINUTE, '2h59m → 仍是 15 分钟');
eq(at(3 * HOUR), 30 * MINUTE, '3 小时 → 30 分钟');
eq(at(11 * HOUR + 59 * MINUTE), 30 * MINUTE, '11h59m → 仍是 30 分钟');
eq(at(12 * HOUR), 60 * MINUTE, '12 小时 → 60 分钟');
eq(at(23 * HOUR + 59 * MINUTE), 60 * MINUTE, '23h59m → 仍是 60 分钟');
eq(at(24 * HOUR), 120 * MINUTE, '24 小时 → 120 分钟');
eq(at(72 * HOUR), 120 * MINUTE, '更久也封顶 120 分钟');

// 关闭 / 上限 / 基准比上限大 / 基准非法
eq(at(24 * HOUR, { enabled: false }), BASE, '关闭退避 → 基准');
eq(at(48 * HOUR, { enabled: undefined }), BASE, 'enabled 非 true（缺省）→ 基准');
eq(at(24 * HOUR, { maxMs: 30 * MINUTE }), 30 * MINUTE, 'maxMs=30m 时封顶 30 分钟');
eq(at(24 * HOUR, { maxMs: 999 * HOUR }), 120 * MINUTE, 'maxMs 越界（太大）仍封顶 120 分钟');
eq(at(24 * HOUR, { maxMs: 1 }), 30 * MINUTE, 'maxMs 越界（太小）夹到 30 分钟');
eq(at(1 * HOUR, { baseMs: 90 * MINUTE, maxMs: 120 * MINUTE }), 90 * MINUTE,
  '基准 90 分钟时退避不低于基准');
eq(at(24 * HOUR, { baseMs: 90 * MINUTE, maxMs: 120 * MINUTE }), 120 * MINUTE,
  '基准 90 分钟、闲置 24h → 退到 120 分钟');
eq(at(24 * HOUR, { baseMs: 180 * MINUTE, maxMs: 30 * MINUTE }), 180 * MINUTE,
  '基准比上限大 → 不低于基准（不把显式调大的心跳调小）');
eq(heartbeatBackoff(), DEFAULT_HEARTBEAT_MS, '什么都不传 → 5 分钟');
eq(heartbeatBackoff({ baseMs: NaN, idleMs: 5 * MINUTE, maxMs: 120 * MINUTE, enabled: true }), DEFAULT_HEARTBEAT_MS,
  '基准非法（NaN）→ 回 5 分钟，不返回 NaN');
eq(heartbeatBackoff({ baseMs: -1, idleMs: 5 * MINUTE, maxMs: 120 * MINUTE, enabled: true }), DEFAULT_HEARTBEAT_MS,
  '基准非法（负数）→ 回 5 分钟');
eq(heartbeatBackoff({ baseMs: NaN, idleMs: 24 * HOUR, maxMs: 120 * MINUTE, enabled: true }), 120 * MINUTE,
  '基准非法但闲置 24h → 按默认基准照常退避到 120 分钟（不因坏值卡回 5 分钟）');
eq(heartbeatBackoff({ baseMs: 60000, idleMs: -5, maxMs: 120 * MINUTE, enabled: true }), 60000,
  'idleMs 负数当 0 → 基准 1 分钟');
ok(Number.isFinite(heartbeatBackoff({ baseMs: 'abc', idleMs: 'x', maxMs: 'y', enabled: true })), '坏入参也返回有限数');
ok(at(4 * HOUR) >= BASE, '退避后永远 ≥ 基准');
ok(at(4 * HOUR) <= 120 * MINUTE, '退避后永远 ≤ 最长间隔');

// ── 2) 配置归一 ────────────────────────────────────────────────────────────
const defaults = normalizeHeartbeatBackoff(undefined);
eq(defaults.enabled, true, 'normalizeHeartbeatBackoff 缺省开');
eq(defaults.maxMs, 120 * MINUTE, 'normalizeHeartbeatBackoff 缺省 2 小时');
eq(normalizeHeartbeatBackoff({ enabled: 'yes' }).enabled, true, 'enabled 非布尔回默认 true');
eq(normalizeHeartbeatBackoff({ enabled: false }).enabled, false, 'enabled=false 保留');
eq(normalizeHeartbeatBackoff({ maxMs: 45 * MINUTE }).maxMs, 45 * MINUTE, 'maxMs 45 分钟保留');
eq(normalizeHeartbeatBackoff({ maxMs: 60 * 1000 }).maxMs, 30 * MINUTE, 'maxMs 太小夹到 30 分钟');
eq(normalizeHeartbeatBackoff({ maxMs: 24 * HOUR }).maxMs, 120 * MINUTE, 'maxMs 太大夹到 2 小时');
eq(normalizeHeartbeatBackoff({ maxMs: 'abc' }).maxMs, 120 * MINUTE, 'maxMs 坏值回默认 2 小时');
eq(normalizeHeartbeatBackoff({}).maxMs, 120 * MINUTE, '空对象回默认');

eq(DEFAULT_SUBSYSTEMS_CONFIG.main.heartbeatBackoff.enabled, true, '默认配置：心跳退避开');
eq(DEFAULT_SUBSYSTEMS_CONFIG.main.heartbeatBackoff.maxMs, 120 * MINUTE, '默认配置：最长 2 小时');
const normalizedMain = normalizeSubsystemsConfig({ main: { heartbeatBackoff: { enabled: false, maxMs: 60 * MINUTE } } }).main;
eq(normalizedMain.heartbeatBackoff.enabled, false, 'normalizeSubsystemsConfig 保留关闭');
eq(normalizedMain.heartbeatBackoff.maxMs, 60 * MINUTE, 'normalizeSubsystemsConfig 保留 60 分钟上限');
eq(normalizeSubsystemsConfig({}).main.heartbeatBackoff.enabled, true, 'normalizeSubsystemsConfig 缺省填默认（开）');

// 模板 / 示例一致（模板键序 + 生成器产物）
const template = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'config-example.template.json'), 'utf8'));
const example = JSON.parse(fs.readFileSync(path.join(root, 'config.example.json'), 'utf8'));
ok(template.subsystems.main.heartbeatBackoff && typeof template.subsystems.main.heartbeatBackoff === 'object',
  '模板有 subsystems.main.heartbeatBackoff');
ok(typeof template.subsystems.main.heartbeatBackoff._comment === 'string'
  && template.subsystems.main.heartbeatBackoff._comment.includes('R11') && template.subsystems.main.heartbeatBackoff._comment.includes('不再驱动'), 'P74-R11：模板说明标注退避只留展示/兼容、不再驱动唤醒');
eq(JSON.stringify(example.subsystems.main.heartbeatBackoff), JSON.stringify({ enabled: true, maxMs: 120 * MINUTE }),
  'config.example.json 与代码默认一致（开 + 2 小时）');

// ── 3) 接线：consoleState / mainStatus 只读字段 ──────────────────────────────
const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-hb-a-'));
const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-hb-b-'));
// 一次性清理（中途抛错也不留垃圾；路径都在 $env:TEMP\genzai-* 下）。
process.on('exit', () => {
  for (const dir of [tmpA, tmpB]) {
    if (dir.startsWith(os.tmpdir()) && /genzai-hb-[ab]-/.test(dir)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
});
const charA = { id: 'char-hb-a', name: '甲', dir: tmpA };
const charB = { id: 'char-hb-b', name: '乙', dir: tmpB };

const makeSupervisor = (extra = {}) => {
  const prompts = [];
  const known = new Set();
  const ctx = {
    get(name) {
      if (name === 'workspaceController') {
        return {
          create: async () => ({ workspaceId: 'ws-hb' }),
          rename: async () => ({}),
          archiveSession: async () => ({}),
        };
      }
      if (name === 'sessionController') {
        return {
          inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
          create: async ({ sessionId }) => { known.add(sessionId); return {}; },
          rename: async () => ({}),
          selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
          prompt: async (request) => { prompts.push(request); return { ok: true }; },
          cancel: async () => ({}),
        };
      }
      return null;
    },
  };
  const sup = createSubsystemSupervisor({
    ctx,
    dshHome: tmpA,
    workRoot: tmpA,
    readQqConfig: () => ({
      config: {
        subsystems: { main: { enabled: true, mode: 'always' } },
        kernel: { residentMain: true },
        dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
      },
    }),
    readCurrentCharacter: () => charA,
    listCharacters: () => [charA, charB],
    characterPaths: (id) => ({
      dir: String(id) === charB.id ? tmpB : tmpA,
      innerState: path.join(String(id) === charB.id ? tmpB : tmpA, 'inner-state.json'),
    }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: null,
    getSchedulerStatus: () => ({ running: false }),
    tokenBudget: {
      snapshot: () => ({
        usage: { main: { cost: 0, tokens: 0 }, total: { cost: 0, tokens: 0 } },
        limits: { main: { cny: null, tokens: null }, total: { cny: null, tokens: null } },
        peak: { known: false, peak: false, label: '' },
      }),
    },
    innerStateService: {
      snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
      appendHandoffThought: () => ({ ok: true }),
    },
    ...extra,
  });
  return { sup, prompts };
};

try {
  const { sup } = makeSupervisor();
  try {
    await sup.reconcile();
    ok(Boolean(sup.status().main.sessionId), '宿主主循环已启动（假会话）');

    const fresh = sup.consoleState();
    eq(fresh.heartbeatBaseMs, BASE, '刚启动：基准 5 分钟');
    eq(fresh.heartbeatEffectiveMs, BASE, '刚启动：没有闲置 → 不退避');
    eq(fresh.heartbeatMs, fresh.heartbeatEffectiveMs, '旧字段 heartbeatMs = 退避后的值（向下兼容）');
    eq(fresh.heartbeatBackoffEnabled, true, 'consoleState 报告退避开着');
    ok(Number(fresh.heartbeatIdleMs) < MINUTE, '刚启动闲置 ≈ 0', String(fresh.heartbeatIdleMs));

    const mainStatusFresh = sup.status().main;
    eq(mainStatusFresh.heartbeatBaseMs, BASE, 'status().main 也有 heartbeatBaseMs');
    eq(mainStatusFresh.heartbeatEffectiveMs, BASE, 'status().main 也有 heartbeatEffectiveMs');
    ok(Object.prototype.hasOwnProperty.call(mainStatusFresh, 'heartbeatIdleMs'), 'status().main 有 heartbeatIdleMs');
    eq(mainStatusFresh.heartbeatBackoffEnabled, true, 'status().main 有 heartbeatBackoffEnabled');

    // 闲置 4 小时（没有 owner 记录 → 从 startedAt 起算）
    sup.mainAlias().lastOwnerAt = 0;
    sup.mainAlias().startedAt = Date.now() - 4 * HOUR;
    const idle4h = sup.consoleState();
    eq(idle4h.heartbeatEffectiveMs, 30 * MINUTE, '闲置 4 小时 → 退避到 30 分钟');
    ok(idle4h.heartbeatIdleMs >= 4 * HOUR, 'consoleState 报告闲置 ≥4 小时', String(idle4h.heartbeatIdleMs));
    eq(sup.status().main.heartbeatEffectiveMs, 30 * MINUTE, 'status().main 同步显示 30 分钟');

    // 主人事件重置：manual/command 都算 owner，tick/heartbeat 不算
    const beforeTick = Number(sup.mainAlias().lastOwnerAt) || 0;
    await sup.wakeMain({ reason: 'tick', bypassLimits: true });
    await sup.deliverPendingWake({ force: true });
    eq(Number(sup.mainAlias().lastOwnerAt) || 0, beforeTick, 'tick 唤醒不推进 lastOwnerAt（不会自己重置）');
    const afterTickIdle = sup.consoleState().heartbeatEffectiveMs;
    eq(afterTickIdle, 30 * MINUTE, 'tick 之后仍是退避值');

    await sup.wakeMain({ reason: 'manual', bypassLimits: true });
    ok(Number(sup.mainAlias().lastOwnerAt) > 0, 'manual 唤醒推进 lastOwnerAt');
    eq(sup.consoleState().heartbeatEffectiveMs, BASE, '主人一说话 → 立刻回 5 分钟');

    // 关掉退避 → 固定基准
    const off = makeSupervisor({
      readQqConfig: () => ({
        config: {
          subsystems: { main: { enabled: true, mode: 'always', heartbeatBackoff: { enabled: false } } },
          kernel: { residentMain: true },
          dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
        },
      }),
    });
    try {
      await off.sup.reconcile();
      off.sup.mainAlias().lastOwnerAt = 0;
      off.sup.mainAlias().startedAt = Date.now() - 30 * HOUR;
      eq(off.sup.consoleState().heartbeatEffectiveMs, BASE, '关掉退避：闲置 30 小时仍是 5 分钟');
      eq(off.sup.consoleState().heartbeatBackoffEnabled, false, 'consoleState 报告退避关着');
    } finally {
      try { off.sup.stop('test-cleanup'); } catch {}
    }
  } finally {
    try { sup.stop('test-cleanup'); } catch {}
  }
} finally {
  // 临时目录留到文件末尾统一清（后面还要复用同一份角色目录）。
}

// ── 4) 多角色隔离 + 睡眠语义 ────────────────────────────────────────────────
try {
  const { sup } = makeSupervisor();
  try {
    await sup.reconcile();
    // 两个角色都闲置 4 小时；只给甲记 owner 事件。
    sup.mainAlias().lastOwnerAt = 0;
    sup.mainAlias().startedAt = Date.now() - 4 * HOUR;
    sup.consoleState('char-hb-b');
    const b = sup.mains().get('char-hb-b');
    ok(Boolean(b), '乙有自己的 MainState');
    b.lastOwnerAt = 0;
    b.startedAt = Date.now() - 4 * HOUR;
    eq(sup.consoleState('char-hb-b').heartbeatEffectiveMs, 30 * MINUTE, '乙闲置 4 小时 → 30 分钟');
    await sup.wakeMain({ reason: 'manual', characterId: 'char-hb-a', bypassLimits: true });
    eq(sup.consoleState('char-hb-a').heartbeatEffectiveMs, BASE, '甲被主人叫醒 → 5 分钟');
    eq(sup.consoleState('char-hb-b').heartbeatEffectiveMs, 30 * MINUTE, '乙不受影响，仍 30 分钟（按角色隔离）');

    // 睡眠：心跳仍是主动集合 → 叫不醒（退避不改变睡眠语义）
    patchSubsystemState(tmpA, charA.id, (state) => {
      state.mainEnergyMode = 'sleep';
      state.mainEnergySince = Date.now();
      state.mainWaitingSince = 0;
      return state;
    });
    // P74-R7：睡眠门控只看 life.json（旧 mainEnergyMode 不再作门控）；写 life.state=sleeping。
    fs.writeFileSync(path.join(tmpA, 'subsystems', 'life.json'), JSON.stringify({
      version: 1, state: 'sleeping', since: Date.now(), sleepStartedAt: Date.now(), alarms: [],
    }));
    // P74-R11：旧定时 heartbeat 退场（直接 retired-reason、不入队）；新的主循环节律心跳在睡眠时按 sleep 跳过、不入队。
    const sleepHeartbeat = await sup.wakeMain({ reason: 'heartbeat', bypassLimits: true });
    ok(sleepHeartbeat.ok === false && sleepHeartbeat.skipped === 'retired-reason', 'P74-R11：旧 heartbeat 理由直接 retired-reason（不再是唤醒源）',
      JSON.stringify(sleepHeartbeat));
    const sleepRhythm = await sup.wakeMain({ reason: 'rhythm-self', detail: '节律睡眠门', bypassLimits: true });
    ok(sleepRhythm.ok === false && sleepRhythm.skipped === 'sleep' && sleepRhythm.queued === false, 'P74-R11：睡着时节律心跳被拦（skipped=sleep, 不入 wakeGate/队列）',
      JSON.stringify(sleepRhythm));
  } finally {
    try { sup.stop('test-cleanup'); } catch {}
  }
} finally {
  // 临时目录留到文件末尾统一清（后面还要复用同一份角色目录）。
}

// ── 5) 静态契约 + 到点口径 ──────────────────────────────────────────────────
const supervisorSource = readSupervisorSource(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems'));
ok(/function heartbeatView\([\s\S]{0,1600}heartbeatBackoff\(\{/.test(supervisorSource),
  'characterHeartbeatMs 的唯一口径 heartbeatView 调用了 heartbeatBackoff');
ok(/function characterHeartbeatMs\([\s\S]{0,200}heartbeatView\(characterId\)\.effectiveMs/.test(supervisorSource),
  'characterHeartbeatMs 返回退避后的值');
ok(/const OWNER_WAKE_REASONS = Object\.freeze\(\[[\s\S]{0,160}\]\);/.test(supervisorSource),
  'OWNER_WAKE_REASONS 仍是显式清单');
ok(/if \(OWNER_WAKE_REASONS\.includes\(reason\)\) runtime\.main\.lastOwnerAt = now;/.test(supervisorSource),
  'lastOwnerAt 只在 owner 唤醒理由上更新');
const ownerList = /const OWNER_WAKE_REASONS = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(supervisorSource)?.[1] ?? '';
for (const owner of ['console', 'request', 'command', 'mailbox', 'memory-forget', 'manual', 'owner-code']) {
  ok(ownerList.includes(`'${owner}'`), `OWNER_WAKE_REASONS 含 ${owner}`);
}
for (const proactive of ['tick', 'think', 'heartbeat', 'self', 'intent']) {
  ok(!ownerList.includes(`'${proactive}'`), `OWNER_WAKE_REASONS 不含主动理由 ${proactive}`);
}
ok(/runtime\.main\.lastOwnerAt = Date\.now\(\);/.test(supervisorSource), 'deliverConsole（主人说话）也记 lastOwnerAt');
// P74-R11：kernelPump 的旧心跳调度已退场（不再 buildHeartbeatText/noteHeartbeat/依据 lastTickAt+hbMs poke）；
// heartbeatView/heartbeatBackoff 只保留 consoleState/mainStatus 展示口径。
ok(!/mainWakeReason = 'heartbeat'/.test(supervisorSource) && !/sleep-heartbeat/.test(supervisorSource)
  && !/const dueAt = lastTickAt > 0 \? lastTickAt \+ hbMs/.test(supervisorSource)
  && !/buildHeartbeatText\(/.test(supervisorSource),
  'P74-R11：kernelPump 旧心跳到点/睡眠跳过/文本生成已从 supervisor 移除（退避仅展示）');
ok(supervisorSource.includes("skipped: 'waiting-events'"), 'P74-R11：wait 中 kernelPump 只返回 skipped:waiting-events（零心跳/零模型）');
// 到点口径：闲置 4h 时 30 分钟间隔 → 名册 lastTickAt 10 分钟前还不到点；5 分钟基准则会到点。
const hb = heartbeatBackoff({ baseMs: BASE, idleMs: 4 * HOUR, maxMs: 120 * MINUTE, enabled: true });
ok(Date.now() - 10 * MINUTE + hb > Date.now(), '退避后 10 分钟前的 lastTickAt 还不到点');
ok(Date.now() - 10 * MINUTE + BASE <= Date.now(), '对照：5 分钟基准时 10 分钟前已经到点');
// 退避不把心跳调得比显式设置更小（避免「显式 15 分钟」被退到 15 分钟以下）
eq(heartbeatBackoff({ baseMs: 15 * MINUTE, idleMs: 2 * HOUR, maxMs: 120 * MINUTE, enabled: true }), 15 * MINUTE,
  '显式 15 分钟在 1–3 小时档仍不低于基准');
eq(normalizeHeartbeatMs(DEFAULT_HEARTBEAT_MS, 300000), 300000, 'memory-gate 的默认 5 分钟口径没变');

// config.js 接线：默认值只写一份
const configSource = fs.readFileSync(path.join(root, 'src', 'subsystems', 'config.js'), 'utf8');
ok(/heartbeatBackoff: DEFAULT_HEARTBEAT_BACKOFF/.test(configSource), 'config.js 默认值引用 DEFAULT_HEARTBEAT_BACKOFF');
ok(/heartbeatBackoff: normalizeHeartbeatBackoff\(main\.heartbeatBackoff\)/.test(configSource),
  'config.js 归一化接 normalizeHeartbeatBackoff');
// UI 元数据两条（开关 + 最长间隔），不新增页面
const schemaSource = fs.readFileSync(
  path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '05-schema.js'), 'utf8');
ok(schemaSource.includes('subsystems.main.heartbeatBackoff.enabled'), '参数中心有「闲置心跳退避」开关');
ok(schemaSource.includes('subsystems.main.heartbeatBackoff.maxMs'), '参数中心有「最长间隔」');
const overviewSource = fs.readFileSync(
  path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '07-overview.js'), 'utf8');
ok(overviewSource.includes('heartbeatBackoffEnabled') && overviewSource.includes('heartbeatBaseMs'),
  '开关页心跳行读退避字段');
ok(overviewSource.includes('已退避'), '开关页心跳行显示「已退避 N 分钟」');

if (process.exitCode) {
  console.error(`\n❌ test-heartbeat-backoff 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-heartbeat-backoff 通过（${checks} 项检查）`);
