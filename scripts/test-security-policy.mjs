// 安全策略纯逻辑：开发者模式、临时放行、唯一硬闸。
//
// 这些断言钉的是「用户 2026-11-21 定的口径」：
//   只有「外网可达」允许拦；其它状态（含 unknown）一律不拦，但必须能被页面显示出来。
import assert from 'node:assert/strict';
import {
  defaultMode, normalizeMode, isDeveloperMode, ackRemainingMs, evaluateGate,
  nextDevMode, nextExposureAck, EXPOSURE_ACK_MAX_HOURS, DEV_MODE_NOTE_MIN_CHARS,
} from '../src/security-policy.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const NOW = Date.parse('2026-11-21T20:00:00+08:00');

// ── 默认值 / 容错 ─────────────────────────────────────────────────────────
const base = defaultMode();
ok(base.developerMode.enabled === false, '默认不开开发者模式');
ok(base.exposureAck.until === 0, '默认没有临时放行');
ok(normalizeMode(null).developerMode.enabled === false, 'null 收敛成默认值');
ok(normalizeMode('x').exposureAck.until === 0, '字符串收敛成默认值');
ok(normalizeMode({ developerMode: { enabled: 'true' } }).developerMode.enabled === false, '字符串 true 不算开（只认布尔）');
ok(normalizeMode({ exposureAck: { until: -5 } }).exposureAck.until === 0, '负 until 归零');
ok(normalizeMode({ developerMode: { enabled: true, note: '  a\n b  ' } }).developerMode.note === 'a b', '理由压成单行并 trim');
ok(normalizeMode({ exposureAck: { until: NOW + 1000, hours: 999 } }).exposureAck.hours === EXPOSURE_ACK_MAX_HOURS, 'hours 夹到上限');
ok(normalizeMode({ developerMode: { enabled: true, enabledAt: 'not-a-date' } }).developerMode.enabledAt === null, '坏时间归 null');
ok(isDeveloperMode(base) === false && isDeveloperMode({ developerMode: { enabled: true } }) === true, 'isDeveloperMode 读得对');

// ── 临时放行倒计时 ─────────────────────────────────────────────────────────
const acked = { exposureAck: { until: NOW + 30 * 60_000, hours: 24, note: '调试' } };
ok(ackRemainingMs(acked, NOW) === 30 * 60_000, '剩余时间按毫秒算');
ok(ackRemainingMs(acked, NOW + 31 * 60_000) === 0, '过期后剩 0');

// ── 硬闸：只有 exposed 才拦 ───────────────────────────────────────────────
const loopback = evaluateGate({ exposure: { status: 'loopback' }, mode: base, now: NOW });
ok(loopback.blocked === false && loopback.code === '', '本机可达不拦');
ok(loopback.exposureStatus === 'loopback', '状态透传 loopback');

const unknown = evaluateGate({ exposure: { status: 'unknown' }, mode: base, now: NOW });
ok(unknown.blocked === false, 'unknown 不拦（可用性优先）');
ok(unknown.exposureStatus === 'unknown', 'unknown 状态保留');

const missing = evaluateGate({ exposure: undefined, mode: base, now: NOW });
ok(missing.blocked === false && missing.exposureStatus === 'unknown', '没探测过按 unknown 处理');

const exposed = {
  status: 'exposed',
  port: 6052,
  addresses: [{ address: '192.168.1.103', reachable: true }, { address: '10.0.0.8', reachable: false }],
};
const blocked = evaluateGate({ exposure: exposed, mode: base, now: NOW });
ok(blocked.blocked === true, '外网可达且没开例外 → 拦');
ok(blocked.code === 'SECURITY_EXPOSED', `码值固定：${blocked.code}`);
ok(blocked.reason.includes('192.168.1.103'), '理由里带可达地址（便于排查）');
ok(!blocked.reason.includes('10.0.0.8'), '理由里不列连不上的地址');
ok(typeof blocked.hint === 'string' && blocked.hint.includes('127.0.0.1'), 'hint 给出可执行出口');

const noAddress = evaluateGate({ exposure: { status: 'exposed', addresses: [] }, mode: base, now: NOW });
ok(noAddress.blocked === true && noAddress.reason.includes('网卡地址'), '没有地址明细时也能给出理由');

// 开发者模式优先放行
const devOn = evaluateGate({ exposure: exposed, mode: { developerMode: { enabled: true, note: '开发' } }, now: NOW });
ok(devOn.blocked === false && devOn.code === 'DEV_MODE_BYPASS', '开发者模式放行硬闸');
ok(devOn.devMode === true, '结果里标明开发者模式');

// 临时放行：有效期内放行、过期重新拦
const ackOn = evaluateGate({ exposure: exposed, mode: acked, now: NOW });
ok(ackOn.blocked === false && ackOn.code === 'EXPOSURE_ACKED', '临时放行有效期内不拦');
ok(ackOn.ackRemainingMs > 0, '结果里带剩余时间');
const ackOff = evaluateGate({ exposure: exposed, mode: acked, now: NOW + 31 * 60_000 });
ok(ackOff.blocked === true, '临时放行过期后重新拦');

// 开发者模式与临时放行同时存在：开发者模式优先
const both = evaluateGate({
  exposure: exposed,
  mode: { developerMode: { enabled: true, note: '开发' }, exposureAck: { until: NOW + 60_000, hours: 1, note: 'x' } },
  now: NOW,
});
ok(both.code === 'DEV_MODE_BYPASS', '开发者模式优先于临时放行');

// ── 入参校验 ─────────────────────────────────────────────────────────────
function throwsCode(fn, code) {
  try { fn(); } catch (error) {
    assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}`);
    return true;
  }
  return false;
}
ok(throwsCode(() => nextDevMode({ enabled: true, note: '' }), 'DEV_MODE_NOTE_REQUIRED'), '开开发者模式必须写理由');
ok(throwsCode(() => nextDevMode({ enabled: true, note: '短' }), 'DEV_MODE_NOTE_REQUIRED'), `理由至少 ${DEV_MODE_NOTE_MIN_CHARS} 字`);
ok(nextDevMode({ enabled: false }).enabled === false, '关开发者模式不需要理由');
ok(nextDevMode({ enabled: true, note: '调手机端' }).note === '调手机端', '合法理由原样保留');

ok(nextExposureAck({ hours: 24, note: '调手机端' }).hours === 24, '默认/合法小时数');
ok(nextExposureAck({ hours: 0, note: '调手机端' }).hours === 24, '小时数缺失退回默认 24');
ok(throwsCode(() => nextExposureAck({ hours: 100, note: '调手机端' }), 'EXPOSURE_ACK_RANGE'), '超过 72 小时被拒');
ok(throwsCode(() => nextExposureAck({ hours: 1, note: '' }), 'EXPOSURE_ACK_NOTE_REQUIRED'), '临时放行必须写理由');

console.log(`✅ test-security-policy：${passed} 项断言通过`);
