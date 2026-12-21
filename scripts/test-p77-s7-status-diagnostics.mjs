#!/usr/bin/env node
// @domain main,ui
// @gate
/**
 * @file scripts/test-p77-s7-status-diagnostics.mjs
 * @role P77-S7 新门禁（纯逻辑 + 服务端；不连 DSH、不写真实 data/config/~/.dsh、不启动桥接）：
 *   1) 状态真值表 CONTRACT §1.2 逐行矩阵（关闭但 running/error 残留、启动中、待任务、运行中、启用未跑、
 *      真实失败、无法确认、选装未配置、从未连上）——服务端 src/subsystems/status.js 与前端镜像（真实 lib/client.js）逐项对拍；
 *   2) normalizeStatusTone 词表；QQ/微信复合状态同源；
 *   3) 看护事件适用性：healthEventApplicable / healthApplicabilityContext 矩阵；真实 gate-events 存储 +
 *      GET /api/health-events：停用后历史未确认 probe-down/wake-suspended 不计 counts.unacked、applicable=false；
 *      原始事件只追加不删、ack 不被改写；重新启用后恢复红（counts.unacked 回来）；mobile/从未连上/未配置中性；
 *   4) 诊断汇总 diag.ok 只按 level（fail 才拖红；warn/optional 不拖红；名字含「可选」也救不了 fail）；
 *   5) 基础环境修复入口叙事诚实（不下载本体/SnowLuma/模型/权重；不覆盖已有配置/白名单；首次安装指发布包安装器）；
 *      旧过时诊断项（四子系统/平台接入/旧语音包路径）扫描清零。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as serverStatus from '../src/subsystems/status.js';
import * as healthPure from '../src/health-watch.js';
import { createGateEventStore } from '../src/gate-events.js';
import { createMiscHandlers } from '../plugins/dsh-genzai-sim-agi/lib/routes/misc.js';
import { summarizeDiagnostics, makeDiagCheck, DIAG_GROUP_ORDER } from '../plugins/dsh-genzai-sim-agi/lib/diag-subsystems.js';
import { buildInstallChecks, installOk } from '../plugins/dsh-genzai-sim-agi/lib/doctor.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const CLIENT = path.join(PLUGIN, 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => {
  if (cond) passed += 1;
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 320)}` : ''}`); }
};

// ── 加载真实 lib/client.js（极小 React 替身；只取 __test 纯函数，不渲染页面）────────────────
const React = {
  Fragment: 'Fragment', Component: class {}, createElement: () => null,
  useState: (v) => [v, () => {}], useRef: (v) => ({ current: v }), useCallback: (f) => f,
  useMemo: (f) => f(), useEffect: () => {}, useLayoutEffect: () => {},
};
const documentStub = {
  getElementById: () => null, createElement: () => ({ style: {} }), head: { appendChild: () => {} }, body: { style: {} },
  documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
  querySelector: () => null, querySelectorAll: () => [], hidden: false, activeElement: null,
  addEventListener: () => {}, removeEventListener: () => {},
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {}, location: { href: 'http://127.0.0.1:3158/' }, innerHeight: 900, innerWidth: 1440,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, __surfcoreToast: undefined,
  addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
};
const noopFetch = async () => ({ ok: false, status: 0, json: async () => ({}), text: async () => '' });
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, noopFetch, { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, () => 0, () => {});
assert.ok(windowStub.__factory, 'lib/client.js 应通过 ModuleLoader 注册 factory');
const clientExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
const T = clientExports.__test ?? {};
for (const name of ['deriveSubsystemStatus', 'deriveQqStatus', 'deriveWechatStatus', 'normalizeStatusTone', 'healthBannerTone', 'healthEventApplicable']) {
  ok(typeof T[name] === 'function', `lib/client.js __test 暴露 ${name}（先 build-client）`);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 一、CONTRACT §1.2 真值表逐行矩阵（服务端 + 前端镜像对拍）
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 1. 状态真值表 §1.2');
{
  // 颜色词表：good|ok→good，warn→warn，bad→bad，其余一律中性灰 ""（不得新造红色档）。
  const toneCases = [['good', 'good'], ['ok', 'good'], ['warn', 'warn'], ['bad', 'bad'], ['', ''], ['off', ''], ['idle', ''], ['unknown', ''], ['missing', ''], ['none', ''], ['BOGUS', ''], [null, ''], [undefined, '']];
  for (const [input, want] of toneCases) {
    ok(serverStatus.normalizeStatusTone(input) === want, `normalizeStatusTone(${JSON.stringify(input)}) === "${want}"`);
    ok(T.normalizeStatusTone(input) === want, `前端 normalizeStatusTone(${JSON.stringify(input)}) === "${want}"（与服务端一致）`);
  }
  ok(Object.isFrozen(serverStatus.STATUS_TONES) && JSON.stringify(serverStatus.STATUS_TONES) === JSON.stringify(['good', 'warn', 'bad', '']), '唯一颜色词表 = good|warn|bad|""');

  // 逐行矩阵：每行给出契约要求（tone / key / 是否计入失败）。
  const matrix = [
    ['关闭（无残留）', { enabled: false }, '', 'off', false, /已关闭/],
    ['关闭但 running=true 残留', { enabled: false, running: true }, '', 'off', false, /已关闭/],
    ['关闭但 error 残留', { enabled: false, running: false, error: '上次启动失败' }, '', 'off', false, /已关闭/],
    ['关闭但 running+error+armed 残留', { enabled: false, running: true, error: '残留', armed: true, starting: true }, '', 'off', false, /已关闭/],
    ['启用 + 启动中', { enabled: true, running: false, starting: true }, '', 'starting', false, /启动中/],
    ['启用 + 启动中（即使 armed）', { enabled: true, armed: true, starting: true }, '', 'starting', false, /启动中/],
    ['启用 + 待任务（armed 且无 error）', { enabled: true, running: false, armed: true }, '', 'pending', false, /待任务/],
    ['启用 + 运行中 + 无 error', { enabled: true, running: true }, 'good', 'running', false, /运行中/],
    ['启用 + 运行中（armed 也在）', { enabled: true, running: true, armed: true }, 'good', 'running', false, /运行中/],
    ['启用 + 已开但没跑起来', { enabled: true, running: false }, 'warn', 'warn', false, /还没跑起来/],
    ['启用 + 真实失败（error 非空）', { enabled: true, running: false, error: '会话创建失败' }, 'bad', 'error', true, /出错：会话创建失败/],
    ['启用 + running 且 error 非空（真实失败优先）', { enabled: true, running: true, error: '桥接状态异常' }, 'bad', 'error', true, /出错/],
    ['启用 + error 且 starting（真实失败优先）', { enabled: true, starting: true, error: '启动失败' }, 'bad', 'error', true, /出错/],
    ['启用 + 无法确认（unknown）', { enabled: true, unknown: true }, '', 'unknown', false, /无法确认/],
    ['启用 + 无法确认（即使带残留 error 也不可信）', { enabled: true, unknown: true, error: 'stale' }, '', 'unknown', false, /无法确认/],
    ['选装/需自备未配置', { enabled: true, optional: true, configured: false, running: false }, '', 'optional', false, /未配置（可选）/],
    ['选装未配置（即使有 error 残留）', { enabled: true, optional: true, configured: false, error: '找不到' }, '', 'optional', false, /未配置（可选）/],
    ['选装已配置 + 未启用', { enabled: false, optional: true, configured: true }, '', 'off', false, /已关闭/],
    ['选装已配置 + 启用运行', { enabled: true, optional: true, configured: true, running: true }, 'good', 'running', false, /运行中/],
    ['选装已配置 + 启用真实失败', { enabled: true, optional: true, configured: true, error: '进程崩溃' }, 'bad', 'error', true, /出错/],
  ];
  for (const [label, input, tone, key, issue, labelRe] of matrix) {
    const a = serverStatus.deriveSubsystemStatus(input);
    const b = T.deriveSubsystemStatus(input);
    ok(a.tone === tone, `服务端 ${label} → tone "${tone}"`, `got ${a.tone}/${a.key}/${a.label}`);
    ok(a.key === key, `服务端 ${label} → key ${key}`, `got ${a.key}`);
    ok(a.countsAsIssue === issue && a.countsAsFailure === issue, `服务端 ${label} → countsAsIssue=${issue}（只有 bad 计入失败统计）`);
    ok(labelRe.test(a.label), `服务端 ${label} 文案匹配 ${labelRe}`, a.label);
    ok(b.tone === tone && b.key === key && b.countsAsIssue === issue && b.label === a.label, `前端镜像 ${label} 与服务端同结论`, `${b.tone}/${b.key}/${b.label}`);
    // 红色只属于 bad；warn 一定不是红。
    if (tone !== 'bad') ok(a.countsAsIssue === false, `${label}：非真实失败不得计入失败/要处理`);
  }
  // 「warn」只是提示色：不是失败。
  const warnRow = serverStatus.deriveSubsystemStatus({ enabled: true, running: false });
  ok(warnRow.tone === 'warn' && warnRow.countsAsIssue === false, '启用未跑=黄提示，不是失败');

  // QQ 复合：关闭不看残留；桥接/ SnowLuma 各状态
  const qqMatrix = [
    ['QQ 关闭 + 桥接残留运行', { enabled: false, bridgeRunning: true, bridgeError: '残留' }, '', 'off', false],
    ['QQ 启用 + 桥接没跑', { enabled: true, bridgeRunning: false, snowConfigured: true }, 'warn', 'warn', false],
    ['QQ 启用 + 桥接运行异常', { enabled: true, bridgeRunning: true, bridgeOk: false, bridgeError: '控制台令牌不匹配' }, 'bad', 'error', true],
    ['QQ 启用 + 桥接在跑 + SnowLuma 未配置', { enabled: true, bridgeRunning: true, snowConnected: false, snowEverConnected: false, snowConfigured: false }, 'warn', 'warn', false],
    ['QQ 启用 + 桥接在跑 + 已配置但从未连上', { enabled: true, bridgeRunning: true, snowConnected: false, snowEverConnected: false, snowConfigured: true }, 'warn', 'warn', false],
    ['QQ 启用 + 桥接在跑 + SnowLuma 曾连上后掉线', { enabled: true, bridgeRunning: true, snowConnected: false, snowEverConnected: true, snowConfigured: true }, 'bad', 'error', true],
    ['QQ 启用 + 桥接在跑 + SnowLuma 已连', { enabled: true, bridgeRunning: true, snowConnected: true, snowEverConnected: true, snowConfigured: true }, 'good', 'running', false],
    ['QQ 启用 + 无法确认', { enabled: true, unknown: true }, '', 'unknown', false],
  ];
  for (const [label, input, tone, key, issue] of qqMatrix) {
    const a = serverStatus.deriveQqStatus(input);
    const b = T.deriveQqStatus(input);
    ok(a.tone === tone && a.key === key && a.countsAsIssue === issue, `服务端 ${label} → ${tone}/${key}/issue=${issue}`, JSON.stringify(a));
    ok(b.tone === a.tone && b.key === a.key && b.countsAsIssue === a.countsAsIssue && b.label === a.label, `前端镜像 ${label} 与服务端同结论`, JSON.stringify(b));
  }
  // 微信复合
  const wxMatrix = [
    ['微信关闭 + 残留', { enabled: false, bridgeRunning: true, dispatchError: '残留' }, '', 'off', false],
    ['微信启用 + 桥接没跑', { enabled: true, bridgeRunning: false }, 'warn', 'warn', false],
    ['微信启用 + 派发错误', { enabled: true, bridgeRunning: true, dispatchError: '命令派发失败：503' }, 'bad', 'error', true],
    ['微信启用 + 桥接异常', { enabled: true, bridgeRunning: true, bridgeOk: false, bridgeError: '桥接异常' }, 'bad', 'error', true],
    ['微信启用 + 桥接在跑', { enabled: true, bridgeRunning: true, bridgeOk: true }, 'good', 'running', false],
    ['微信启用 + 无法确认', { enabled: true, unknown: true }, '', 'unknown', false],
  ];
  for (const [label, input, tone, key, issue] of wxMatrix) {
    const a = serverStatus.deriveWechatStatus(input);
    const b = T.deriveWechatStatus(input);
    ok(a.tone === tone && a.key === key && a.countsAsIssue === issue, `服务端 ${label} → ${tone}/${key}/issue=${issue}`, JSON.stringify(a));
    ok(b.tone === a.tone && b.key === a.key && b.countsAsIssue === a.countsAsIssue && b.label === a.label, `前端镜像 ${label} 与服务端同结论`, JSON.stringify(b));
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 二、看护横幅适用性：healthBannerTone(events, applicability) 纯函数 + 服务端事件过滤
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 2. 看护横幅 healthBannerTone / 适用性');
{
  ok(typeof T.healthBannerTone === 'function', '前端 healthBannerTone 纯函数存在');
  const down = { id: 'e1', event: 'probe-down', level: 'L2', subject: { target: 'bridge:3100' } };
  const suspended = { id: 'e2', event: 'wake-suspended', level: 'L2' };
  const degraded = { id: 'e3', event: 'probe-degraded', level: 'L2', subject: { target: 'bridge:3100' } };
  const neverUp = { id: 'e4', event: 'probe-never-up', level: 'L1', subject: { target: 'snowluma:3000+3001' } };
  const restored = { id: 'e5', event: 'probe-restored', level: 'L1', subject: { target: 'bridge:3100' } };
  const withApplicable = (ev, v) => ({ ...ev, applicable: v });

  ok(T.healthBannerTone([down]) === 'bad', 'probe-down（适用）→ 红');
  ok(T.healthBannerTone([suspended]) === 'bad', 'wake-suspended（适用）→ 红');
  ok(T.healthBannerTone([degraded]) === 'warn', 'probe-degraded（适用）→ 黄');
  ok(T.healthBannerTone([neverUp]) === '', 'probe-never-up 从未连上 → 中性、不进横幅');
  ok(T.healthBannerTone([restored]) === '', 'probe-restored → 中性、不进横幅');
  ok(T.healthBannerTone([]) === '' && T.healthBannerTone(null) === '', '空/非法输入 → 不渲染');
  ok(T.healthBannerTone([down, degraded]) === 'bad', '红优先于黄');
  ok(T.healthBannerTone([withApplicable(down, false), withApplicable(degraded, true)]) === 'warn', '不适用的 probe-down 被过滤，只剩适用降级 → 黄');
  ok(T.healthBannerTone([withApplicable(down, false), withApplicable(suspended, false)]) === '', '停用 QQ/主循环后历史未确认 probe-down/wake-suspended 不再顶红条');
  ok(T.healthBannerTone([down, suspended], { e1: false, e2: false }) === '', 'healthBannerTone(events, applicability 映射) 生效');
  ok(T.healthBannerTone([down, suspended], { e1: false, e2: true }) === 'bad', '映射里仍有适用红事件 → 红');
  ok(T.healthBannerTone([down], () => false) === '' && T.healthBannerTone([down], (e) => e.id === 'e1') === 'bad', 'applicability 传函数也可用');
  ok(T.healthBannerTone([{ ...down, applicable: false }], { e1: true }) === '', '事件显式 applicable=false 永不计（不被映射覆盖）');

  // 服务端适用性上下文 / 判定
  const cOff = healthPure.healthApplicabilityContext({ subsystems: { main: { enabled: false } } });
  ok(cOff.known === true && cOff.mainEnabled === false && cOff.qqEnabled === false && cOff.mobileEnabled === false, '默认全关上下文：主循环/QQ/手机都不要求');
  const cQq = healthPure.healthApplicabilityContext({ subsystems: { qq: { enabled: true } } });
  ok(cQq.mainEnabled === true && cQq.qqEnabled === true, '只启用 QQ：依赖规则强制主循环启用（与 normalizeSubsystemsConfig 一致）');
  const cMain = healthPure.healthApplicabilityContext({ subsystems: { main: { enabled: true } } });
  ok(cMain.mainEnabled === true && cMain.qqEnabled === false, '只启用主循环：不要求 QQ/SnowLuma');
  const cMobileOff = healthPure.healthApplicabilityContext({ mobile: { enabled: false } });
  const cMobileOn = healthPure.healthApplicabilityContext({ mobile: { enabled: true } });
  ok(cMobileOff.mobileEnabled === false && cMobileOn.mobileEnabled === true, 'mobile 只按 mobile.enabled 判定');
  const cUnknown = healthPure.healthApplicabilityContext(null);
  ok(cUnknown.known === false, '配置读不到 → known=false（一律保持适用，不藏真实告警）');

  const rows = [
    [{ event: 'probe-down', subject: { target: 'bridge:3100' } }, cOff, false, '主循环关：bridge probe-down 不适用'],
    [{ event: 'probe-down', subject: { target: 'bridge:3100' } }, cMain, true, '主循环开：bridge probe-down 适用'],
    [{ event: 'probe-down', subject: { target: 'snowluma-http:3000' } }, cOff, false, 'QQ 关：snowluma-http 不适用'],
    [{ event: 'probe-down', subject: { target: 'snowluma-ws:3001' } }, cMain, false, '只开主循环：snowluma-ws 不适用'],
    [{ event: 'probe-down', subject: { target: 'snowluma-http:3000' } }, cQq, true, 'QQ 开：snowluma-http 适用'],
    [{ event: 'probe-down', subject: { target: 'snowluma:3000+3001' } }, cQq, true, 'QQ 开：snowluma 适用'],
    [{ event: 'probe-degraded', subject: { target: 'snowluma-ws:3001' } }, cQq, true, 'QQ 开：probe-degraded 适用'],
    [{ event: 'wake-suspended' }, cOff, false, 'QQ 关：wake-suspended 不适用'],
    [{ event: 'wake-suspended' }, cMain, false, '只开主循环：wake-suspended 不适用'],
    [{ event: 'wake-suspended' }, cQq, true, 'QQ 开：wake-suspended 适用'],
    [{ event: 'probe-down', subject: { target: 'mobile-gateway:3199' } }, cMobileOff, false, 'mobile 关：mobile-gateway 不适用'],
    [{ event: 'probe-down', subject: { target: 'mobile-gateway:3199' } }, cMobileOn, true, 'mobile 开：mobile-gateway 适用'],
    [{ event: 'probe-down', subject: { target: 'bridge:3100' } }, cUnknown, true, '配置读不到：一律保持适用'],
    [{ event: 'probe-degraded', subject: { target: 'some-unknown:1234' } }, cOff, true, '不认识的目标保持适用（不藏真实告警）'],
    [{ event: 'probe-never-up', subject: { target: 'snowluma:3000+3001' } }, cQq, true, '从未连上：适用但中性（不进横幅）'],
  ];
  for (const [ev, ctx, want, label] of rows) {
    ok(healthPure.healthEventApplicable(ev, ctx) === want, `healthEventApplicable：${label}`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 三、真实 gate-events 存储 + GET /api/health-events：counts/applicable/不删不改写/重新启用
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 3. /api/health-events 适用性、counts、原始事件不删、重新启用');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p77-s7-health-'));
  if (!tmp.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error('临时目录越界');
  try {
    const gateEvents = createGateEventStore({ dir: tmp });
    const downBridge = gateEvents.record({ gate: 'health', kind: 'fault', event: 'probe-down', level: 'L2', action: 'blocked', subject: { target: 'bridge:3100' }, reason: { code: 'HEALTH_PROBE_DOWN', message: '主循环和 QQ 桥接都没在跑' }, dedupeKey: 'health:bridge:3100:down' });
    const suspended = gateEvents.record({ gate: 'health', kind: 'fault', event: 'wake-suspended', level: 'L2', action: 'blocked', reason: { code: 'WAKE_SUSPENDED', message: '自动唤醒已暂停' }, dedupeKey: 'health:wake-suspended' });
    const downSnow = gateEvents.record({ gate: 'health', kind: 'fault', event: 'probe-down', level: 'L2', action: 'blocked', subject: { target: 'snowluma-ws:3001' }, reason: { code: 'HEALTH_PROBE_DOWN', message: 'SnowLuma 掉线' }, dedupeKey: 'health:snowluma-ws:3001:down' });
    const downMobile = gateEvents.record({ gate: 'health', kind: 'fault', event: 'probe-down', level: 'L2', action: 'blocked', subject: { target: 'mobile-gateway:3199' }, reason: { code: 'HEALTH_PROBE_DOWN', message: '手机连不上了' }, dedupeKey: 'health:mobile-gateway:3199:down' });
    const neverUp = gateEvents.record({ gate: 'health', kind: 'fault', event: 'probe-never-up', level: 'L1', action: 'blocked', subject: { target: 'snowluma:3000+3001' }, reason: { code: 'HEALTH_PROBE_NEVER_UP', message: 'QQ 还没开机：SnowLuma 没启动' }, dedupeKey: 'health:snowluma:3000+3001:never-up' });
    const otherGate = gateEvents.record({ gate: 'limit', kind: 'cost', event: 'budget-warning', level: 'L1', action: 'allowed', reason: { code: 'T', message: '其它闸门' } });
    const rawBefore = fs.readFileSync(gateEvents.file, 'utf8');
    const lineCountBefore = rawBefore.split('\n').filter(Boolean).length;
    const ackFileBefore = fs.existsSync(gateEvents.ackFile) ? fs.readFileSync(gateEvents.ackFile, 'utf8') : '';

    let currentConfig = { subsystems: { main: { enabled: false }, qq: { enabled: false } }, mobile: { enabled: false } };
    const responses = [];
    const misc = createMiscHandlers({
      json: (res, status, body) => { res.statusCode = status; res.body = body; responses.push({ status, body }); },
      readBody: async () => '',
      readDefaults: () => ({}),
      preferenceScan: async () => {},
      scanPluginCompatibility: () => ({ issues: [] }),
      gateEvents, QQBOT_ROOT: tmp, fs, path, explainText: () => '',
      readQqConfig: () => ({ config: currentConfig }),
    });
    const callHealth = async () => { responses.length = 0; await misc.healthEvents({ method: 'GET' }, { statusCode: 0, body: null }, new URL('http://127.0.0.1/api/health-events?limit=50&includeAcked=0')); return responses[0].body; };
    const callGates = async () => { responses.length = 0; await misc.gateEvents({ method: 'GET' }, { statusCode: 0, body: null }, new URL('http://127.0.0.1/api/gate-events?limit=50&includeAcked=0')); return responses[0].body; };

    // 3a) 全部关闭：所有子系统相关历史事件 applicable=false；counts.unacked=0，级别计数不把它们算进去
    let body = await callHealth();
    ok(Array.isArray(body.events) && body.events.length === 5, 'GET /health-events 只返回 gate=health 的事件（5 条）');
    const byId = (id) => body.events.find((e) => e.id === id);
    for (const [ev, label] of [[downBridge, 'bridge probe-down'], [suspended, 'wake-suspended'], [downSnow, 'snowluma probe-down'], [downMobile, 'mobile probe-down'], [neverUp, 'probe-never-up']]) {
      ok(byId(ev.id)?.applicable === false, `全部关闭：历史 ${label} 标 applicable=false（给出字段供前端过滤）`);
    }
    ok(body.counts.unacked === 0, '全部关闭：历史未确认事件不计 counts.unacked', JSON.stringify(body.counts));
    ok(body.counts.L2 === 0 && body.counts.L1 === 0, '全部关闭：级别计数只计适用事件', JSON.stringify(body.counts));
    ok(body.applicableCount === 0 && body.inactiveCount === 5, '返回 applicableCount/inactiveCount 供核对');
    ok(fs.readFileSync(gateEvents.file, 'utf8') === rawBefore, 'GET 不删/不改写原始事件文件');
    ok((fs.existsSync(gateEvents.ackFile) ? fs.readFileSync(gateEvents.ackFile, 'utf8') : '') === ackFileBefore, 'GET 不改写 ack 状态');
    ok(body.events.filter((e) => e.gate === 'health').length === 5 && !body.events.some((e) => e.id === otherGate.id), '非 health 事件不出现在 health-events');

    // 3b) 重新启用：主循环 on（bridge probe-down 重新适用）+ QQ on（snowluma / wake-suspended 重新适用）；mobile 仍关
    currentConfig = { subsystems: { main: { enabled: true }, qq: { enabled: true } }, mobile: { enabled: false } };
    body = await callHealth();
    ok(byId(downBridge.id).applicable === true, '重新启用主循环：未确认的 bridge probe-down 恢复适用');
    ok(byId(suspended.id).applicable === true, '重新启用 QQ：未确认的 wake-suspended 恢复适用');
    ok(byId(downSnow.id).applicable === true, '重新启用 QQ：未确认的 snowluma probe-down 恢复适用');
    ok(byId(downMobile.id).applicable === false, 'mobile 仍关：mobile-gateway probe-down 仍不适用');
    ok(byId(neverUp.id).applicable === true, 'never-up 适用但事件名 probe-never-up 中性（横幅函数不染色）');
    ok(body.counts.unacked === 4, '重新启用后 counts.unacked 恢复为 4 条真实未确认断线（bridge/snow/wake/mobile 中的适用 3 条 + never-up 1 条 = 4）', JSON.stringify(body.counts));
    ok(body.counts.L2 === 3, 'counts.L2 只计适用 L2（bridge/snow/wake）', JSON.stringify(body.counts));
    ok(body.counts.L1 === 1, 'counts.L1 计适用 L1（never-up）');
    ok(T.healthBannerTone(body.events) === 'bad', '重新启用后横幅按真实未确认 probe-down 恢复红');
    ok(fs.readFileSync(gateEvents.file, 'utf8') === rawBefore, '重新启用只读计算，不改原始事件文件');

    // 3c) 只留 QQ 启用（关主循环会被依赖规则强制打开，所以用「全部关」验证 bridge 不适用，再单开 QQ 验证依赖）
    currentConfig = { subsystems: { qq: { enabled: true } }, mobile: { enabled: true } };
    body = await callHealth();
    ok(byId(downBridge.id).applicable === true, '只启用 QQ：依赖规则使主循环启用，bridge probe-down 适用');
    ok(byId(downMobile.id).applicable === true, '启用 mobile：mobile-gateway probe-down 适用');
    ok(body.counts.unacked === 5 && body.counts.L2 === 4, '全开相关子系统后 5 条未确认事件全部计入（含 never-up）', JSON.stringify(body.counts));

    // 3d) 用户显式 ack：ack 文件改变、原始事件行不变；ack 后不再计 unacked
    gateEvents.ack([downBridge.id, suspended.id]);
    const rawAfterAck = fs.readFileSync(gateEvents.file, 'utf8');
    ok(rawAfterAck === rawBefore, 'ack 不改写原始事件行（只写 ack 文件）');
    ok(rawAfterAck.split('\n').filter(Boolean).length === lineCountBefore, '原始事件行数不变');
    body = await callHealth();
    ok(body.events.find((e) => e.id === downBridge.id) === undefined || body.events.find((e) => e.id === downBridge.id).ack === true, 'includeAcked=0 时已确认事件不返回（或 ack=true）');
    ok(body.counts.unacked === 3, '显式 ack 2 条后 counts.unacked 只剩 3 条（含 never-up）', JSON.stringify(body.counts));
    // 被 ack 的事件被主人确认过；即使关闭再启用也不会回来顶红
    currentConfig = { subsystems: { main: { enabled: false } }, mobile: { enabled: false } };
    body = await callHealth();
    ok(body.counts.unacked === 0, '关闭后再次回到 0（ack 状态保留）');
    currentConfig = { subsystems: { main: { enabled: true }, qq: { enabled: true } }, mobile: { enabled: true } };
    body = await callHealth();
    ok(!body.events.some((e) => e.id === downBridge.id) && body.counts.unacked === 3, '已 ack 的事件重新启用后不会被当成未确认再弹');

    // 3e) /api/gate-events 也带 applicable，供诊断「需要你处理」过滤；其它闸门事件原样
    currentConfig = { subsystems: { main: { enabled: false } }, mobile: { enabled: false } };
    const gates = await callGates();
    const gHealth = gates.events.filter((e) => e.gate === 'health');
    ok(gHealth.some((e) => e.id === downSnow.id && e.applicable === false), 'GET /gate-events：health 事件带 applicable=false');
    ok(gates.events.some((e) => e.id === otherGate.id && e.applicable === undefined), 'GET /gate-events：非 health 事件原样（不带 applicable）');

    // 3f) 看护探针期望规则/阈值/去重/升级常量保持现状（S7 不改探针）
    ok(healthPure.HEALTH_FAIL_THRESHOLD === 3, '连续探测失败阈值仍为 3 次');
    ok(healthPure.DEFAULT_HEALTH.repeatMs === 600_000 && healthPure.DEFAULT_HEALTH.escalateMs === 3_600_000, '去重 10 分钟 / 满 60 分钟升级常量不动');
    const watchSrc = read('plugins/dsh-genzai-sim-agi/lib/health-watch.js');
    ok(watchSrc.includes('config?.subsystems?.main?.enabled !== false') && watchSrc.includes('lockExists()'), 'bridgeExpected 探针期望规则保持现状（未为好看改探针）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 四、diag.ok 仅按 level；旧过时项清零；基础环境修复入口叙事/行为不夸大
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 4. diag.ok / 旧项扫描 / 基础环境修复入口');
{
  // 名字含「可选」的 fail 仍然是失败；warn/optional 永不拖红。
  const checks = [
    makeDiagCheck('必须项（可选）', '基础环境', 'fail', '名字里有可选也必须算失败'),
    makeDiagCheck('建议项', '基础环境', 'warn', ''),
    makeDiagCheck('需自备项', '平台 / 需自备', 'optional', ''),
    makeDiagCheck('通过项（可选）', '基础环境', 'ok', ''),
  ];
  const s = summarizeDiagnostics(checks);
  ok(s.ok === false && s.overall === 'fail' && s.counts.fail === 1, 'diag.ok 只按 level：fail 才拖红；名称含「可选」不豁免（禁止 name.includes 文案匹配）');
  ok(s.counts.ok === 1 && s.counts.warn === 1 && s.counts.optional === 1, '四档计数真实');
  const soft = summarizeDiagnostics(checks.filter((c) => c.level !== 'fail'));
  ok(soft.ok === true && soft.overall === 'ok' && soft.state.noFailures === true, 'warn + optional 存在时 diag.ok 仍为 true（noFailures）');
  ok(DIAG_GROUP_ORDER.join('|') === '基础环境|主循环|QQ|微信|B站|工作|画画|平台 / 需自备|安全与可选', '诊断分组=基础环境+六子系统+平台 / 需自备+安全与可选');
  const diagStatus = await import('../plugins/dsh-genzai-sim-agi/lib/diag-subsystems.js');
  ok(typeof diagStatus.summarizeDiagnostics === 'function' && typeof diagStatus.makeDiagCheck === 'function', 'diag-subsystems 导出可测纯函数');

  // 旧过时项扫描清零（诊断相关源文件；注释可留历史，但代码/文案不许再用旧分组与不存在的旧语音服务路径）
  const diagFiles = [
    'plugins/dsh-genzai-sim-agi/lib/diag-subsystems.js',
    'plugins/dsh-genzai-sim-agi/lib/doctor.js',
    'plugins/dsh-genzai-sim-agi/lib/routes/diagnostics.js',
    'plugins/dsh-genzai-sim-agi/src-ui/12-tabs-memory.js',
  ];
  const outdated = [
    ['四子系统', /四子系统/],
    ['平台接入', /平台接入/],
    ['平台 · QQ', /平台 · QQ/],
    ['平台 · B站', /平台 · B站/],
    ['参数中心', /参数中心/],
    ['旧语音路径 voice-local/run.bat', /voice-local\/run\.bat/],
    ['旧语音路径 voice-local/gsv.bat', /voice-local\/gsv\.bat/],
    ['旧语音端口 VOICE_PORTS 体检', /VOICE_PORTS/],
    ['旧 GPT-SoVITS 诊断项', /GPT-SoVITS/],
    ['旧「四组」文案', /按四组看/],
    ['旧 ok 文案匹配', /name\.includes\(['"]可选['"]\)/],
  ];
  for (const file of diagFiles) {
    const src = read(file);
    for (const [label, re] of outdated) ok(!re.test(src), `${path.basename(file)} 旧过时项清零：${label}`, re.exec(src)?.[0]);
  }
  // 已删除的旧语音健康探测不再被诊断路由 import/使用（VOICE_PORTS 常量文件本身可保留给旧发送链路，不删）
  ok(!read('plugins/dsh-genzai-sim-agi/lib/routes/diagnostics.js').includes('readVoiceCloudPublic'), '诊断路由不再直接读旧云端语音包文件（改由 voiceCenter 当前能力状态报告）');

  // 基础环境修复入口：后端步骤说明 / 错误文案诚实
  const installSrc = read('plugins/dsh-genzai-sim-agi/lib/services/install.js');
  ok(installSrc.includes('不下载、不安装 SnowLuma'), 'runInstall SnowLuma 步骤名说明不下载/不安装');
  ok(installSrc.includes('可能需要联网') && installSrc.includes('npm install'), '依赖步骤如实说明是本机 npm 依赖、可能需要联网');
  ok(installSrc.includes('不下载、不安装') && installSrc.includes('不下载任何模型、权重、运行时'), '可选组件步骤如实说明不下载模型/权重/运行时');
  ok(installSrc.includes('不覆盖已有内容') && installSrc.includes('保留已有名单'), '配置/白名单步骤如实说明不覆盖已有配置、只追加名单');
  ok(!/下载(?:并)?安装(?:项目|本体|模型|SnowLuma)|自动下载.*(?:模型|权重|SnowLuma)/.test(installSrc), 'runInstall 不承诺做不到的下载/安装');
  ok(installSrc.includes('snowStep.status = \'skipped\'') || installSrc.includes("snowStep.status = 'skipped'"), 'SnowLuma 不在跑时只跳过发现，不记成整体失败');
  ok(installSrc.includes('existingGroups') && installSrc.includes('...existingGroups, ...opts.groups'), '白名单写入前合并已有群（不覆盖）');

  const doctorSrc = read('plugins/dsh-genzai-sim-agi/lib/doctor.js');
  ok(!doctorSrc.includes("name, ok") && doctorSrc.includes('level === \'fail\''), '基础环境体检 ok 只由 level 派生');
  ok(doctorSrc.includes('dist/installer/install.bat'), '从零安装/程序不完整时指向发布包安装器');
  ok(!/add\('(?:SnowLuma 配置|SnowLuma 在线|管理员 QQ|白名单|唤醒额度)'/.test(doctorSrc), 'doctor 不再把 QQ/SnowLuma/白名单/唤醒额度当无条件基础环境必检项');
  const healthy = buildInstallChecks({ nodeVersion: '24.0.0', dshVersion: '0.2.2-rc.1', dshBaseUrl: 'http://127.0.0.1:9203', allowRemote: false, secretsHardened: true, plaintextSecrets: [], hasUnified: true, unifiedMasked: 'x', bridgeSrc: true, bridgeMasked: 'x', profile: 'desktop', token: 'x' });
  ok(installOk(healthy) === true && healthy.every((c) => c.level === 'ok'), '基础环境全配好时全绿（不再有 QQ/SnowLuma 红项）');
  ok(!read('plugins/dsh-genzai-sim-agi/lib/routes/diagnostics.js').includes("name.includes('可选')"), '诊断路由 diag.ok 汇总不再用 name.includes(\'可选\')');

  // 前端诊断页 / 修复弹窗文案：诚实说明修复入口 + 首次安装用发布包安装器 + 不下载/不安装
  const diagUi = read('plugins/dsh-genzai-sim-agi/src-ui/12-tabs-memory.js');
  for (const phrase of ['插件已经运行起来之后的「修复入口」', '不下载 GENZAI 本体', '不下载/安装 SnowLuma、模型、权重或平台', 'dist/installer/install.bat', '不会清空或覆盖已有 data/config/密钥', '新手安装（基础环境）', '只补基础项', '重新体检', '备份全部配置']) {
    ok(diagUi.includes(phrase), `诊断页可见文案包含：${phrase}`);
  }
  ok(!diagUi.includes('按四组看') && !diagUi.includes('"基础环境", "子系统", "平台", "安全与可选"'), '诊断页不再使用旧四分组文案/兜底');
  ok(diagUi.includes('"主循环", "QQ", "微信", "B站", "工作", "画画", "平台 / 需自备", "安全与可选"'), '诊断页兜底分组=六子系统真实分组');
  ok(diagUi.includes('需自备 / 可选') && diagUi.includes('data-diag-level') && diagUi.includes('data-diag-tone'), '诊断行有 level/tone 标记供视觉/门禁核对');
  ok(diagUi.includes('ev.gate === "health" && ev.applicable === false'), '诊断「需要你处理」过滤不适用的历史看护事件');
  // 开关页/诊断页不得以 !running 直接判红
  ok(!read('plugins/dsh-genzai-sim-agi/src-ui/07-overview.js').includes('mainError ? "bad"'), '开关页不再用 mainError 直接染红（关闭/无法确认走真值表）');
  ok(!read('plugins/dsh-genzai-sim-agi/src-ui/17-app.js').includes('error ? "bad" : (enabled && running'), '顶栏药丸不再用旧公式 error?bad:(enabled&&running)');
}

console.log(`\n${failures.length ? '✗' : '✓'} test-p77-s7-status-diagnostics：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
process.exit(0);
