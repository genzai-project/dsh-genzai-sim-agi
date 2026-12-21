// 体检 SnowLuma（P77-S7）：必须用 bridge.snowluma（运行态），不能用 config.snowluma；
// 结论统一走 buildSubsystemChecks / deriveQqStatus：关闭=中性；启用+从未连/未配置=黄提示；曾连上后掉线=红失败。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSubsystemChecks, summarizeDiagnostics } from '../plugins/dsh-genzai-sim-agi/lib/diag-subsystems.js';
import { deriveQqStatus } from '../src/subsystems/status.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-snow-state-'));
const PRESETS = ['genzai-main', 'qq-chat-v2', 'genzai-wechat', 'genzai-bili', 'genzai-work', 'genzai-work-safe', 'genzai-work-danger', 'genzai-paint'];
for (const id of PRESETS) {
  const dir = path.join(tmp, 'dsh', 'agent-presets', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.cordis.yml'), 'name: x\n');
}
const status = {
  ok: true,
  main: { running: false, starting: false, error: '' }, qq: {}, wechat: {}, bili: { running: false, error: '' },
  work: { running: false, armed: false, error: '' }, paint: { running: false, armed: false, error: '' },
};
const qqOnConfig = {
  subsystems: { qq: { enabled: true } },
  snowluma: { httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001' },
  allow: { groups: ['123456'], private: ['10001'] },
};
const check = (qqConfig, bridge, snowState = null, extra = {}) => {
  const checks = buildSubsystemChecks({
    repoRoot: tmp, presetIds: PRESETS, qqConfig, bridge, subsystemStatus: status, ownerQQ: '10001', snowState, ...extra,
  });
  return { checks, qq: checks.find((c) => c.name === 'QQ 子系统') };
};

// 1) 关闭 QQ：无论 SnowLuma 什么状态都中性（不看残留 connected/error）
{
  const off = check({}, { running: true, snowluma: { connected: false, everConnected: true } }, { state: 'bridge-error', hint: '残留' });
  assert.equal(off.qq.level, 'ok');
  assert.equal(off.qq.tone, '');
  assert.equal(summarizeDiagnostics(off.checks).ok, true);
  for (const legacy of ['SnowLuma 配置', 'SnowLuma 在线']) {
    assert.equal(off.checks.some((c) => c.name === legacy), false, 'SnowLuma 已并入 QQ 子系统行，不再单列旧项');
  }
}

// 2) 启用 + 桥接在跑 + connected → 绿通过
{
  const on = check(qqOnConfig, { running: true, ok: true, snowluma: { connected: true, everConnected: true } });
  assert.equal(on.qq.level, 'ok');
  assert.equal(on.qq.tone, 'good');
  assert.match(on.qq.detail, /SnowLuma 已连/);
  assert.equal(summarizeDiagnostics(on.checks).ok, true);
}

// 3) 曾连上后掉线 → 红（真实失败）；never connected / 未配置 → 仅 warn（不拖红整体）
{
  const dropped = check(qqOnConfig, { running: true, ok: true, snowluma: { connected: false, everConnected: true } });
  assert.equal(dropped.qq.level, 'fail');
  assert.equal(dropped.qq.tone, 'bad');
  assert.match(dropped.qq.detail, /掉线/);
  assert.equal(summarizeDiagnostics(dropped.checks).ok, false, '确认的断线必须红');

  const neverUp = check(qqOnConfig, { running: true, ok: true, snowluma: { connected: false, everConnected: false } }, { state: 'needs-login', hint: '等待扫码登录' });
  assert.equal(neverUp.qq.level, 'warn');
  assert.equal(neverUp.qq.tone, 'warn');
  assert.match(neverUp.qq.detail, /还没连上|还没配置/);
  assert.match(neverUp.qq.detail, /hint|等待扫码登录/);
  assert.equal(summarizeDiagnostics(neverUp.checks).ok, true, '从未连上不算断线，不判失败');

  const unconfigured = check({ subsystems: { qq: { enabled: true } }, allow: { groups: ['123456'], private: ['10001'] } }, { running: true, ok: true, snowluma: { connected: false, everConnected: false } });
  assert.equal(unconfigured.qq.level, 'warn');
  assert.match(unconfigured.qq.detail, /还没配置 SnowLuma/);
  assert.equal(summarizeDiagnostics(unconfigured.checks).ok, true);

  for (const state of ['onebot-rejected', 'needs-login', 'bridge-down', 'bridge-not-running', 'unknown']) {
    const st = check(qqOnConfig, { running: true, ok: true, snowluma: { connected: false, everConnected: false } }, { state, hint: 'hint' });
    assert.equal(st.qq.level, 'warn', `${state} 且从未连上：只给可处理提示，不判失败`);
    assert.equal(st.qq.tone, 'warn');
  }
}

// 4) 纯函数直测：未知/关闭/真实失败
{
  const off = deriveQqStatus({ enabled: false, bridgeRunning: true, bridgeError: '残留' });
  assert.equal(off.tone, '');
  assert.equal(off.key, 'off');
  assert.equal(off.lingering, true);
  const unknown = deriveQqStatus({ enabled: true, unknown: true });
  assert.equal(unknown.tone, '');
  assert.equal(unknown.key, 'unknown');
  const err = deriveQqStatus({ enabled: true, bridgeRunning: true, bridgeOk: false, bridgeError: '控制台令牌不匹配' });
  assert.equal(err.tone, 'bad');
  assert.equal(err.key, 'error');
}

// 5) 静态接线：体检仍读 bridge.snowluma 运行态，并复用已读 bridge（不能用配置对象冒充运行态）
const joined = [
  'plugins/dsh-genzai-sim-agi/lib/index.js',
  'plugins/dsh-genzai-sim-agi/lib/services/install.js',
  'plugins/dsh-genzai-sim-agi/lib/services/snowluma.js',
  'plugins/dsh-genzai-sim-agi/lib/routes/diagnostics.js',
].map((file) => fs.readFileSync(file, 'utf8')).join('\n');
assert.ok(joined.includes('diagnoseSnowLuma(runtimeBridge?.snowluma'), '体检必须读 bridge.snowluma');
assert.ok(joined.includes("state: 'bridge-not-running'"), '配置对象不能冒充运行态');
assert.ok(joined.includes('installChecks(bridge)'), '体检复用已读取的 bridge 状态');
const diagSrc = fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/routes/diagnostics.js', 'utf8');
assert.ok(diagSrc.includes('diagnoseSnowLuma(bridge?.snowluma'), '诊断页把 bridge.snowluma 运行态传给 diagnoseSnowLuma');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✅ 体检 SnowLuma 状态源测试通过');
