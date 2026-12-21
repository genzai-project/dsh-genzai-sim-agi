#!/usr/bin/env node
/** 第三十刀：install / doctor-fix / 安装 job 服务。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInstallService } from '../lib/services/install.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-install-'));
const qqRoot = path.join(tmp, 'qq');
fs.mkdirSync(path.join(qqRoot, 'node_modules'), { recursive: true });
fs.writeFileSync(path.join(qqRoot, 'node_modules', '.package-lock.json'), '{}', 'utf8');
fs.mkdirSync(path.join(tmp, 'profiles', 'desktop'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'profiles', 'desktop', 'package.json'), JSON.stringify({
  dsh: { profile: { bundles: ['dsh-genzai-sim-agi'] } },
}), 'utf8');

function make(overrides = {}) {
  const calls = [];
  const state = {
    saveUnified: [],
    saveQq: [],
    starts: [],
  };
  const service = createInstallService({
    readAll: () => ({ unified: { admin: {} } }),
    readQqConfig: () => ({ config: {} }),
    readUnified: () => ({ hasUserFile: false, config: {} }),
    saveQqConfig: (patch) => { state.saveQq.push(patch); calls.push(['saveQq', patch]); },
    saveUnified: (patch) => { state.saveUnified.push(patch); calls.push(['saveUnified', patch]); },
    bridgeStatus: async () => ({ running: false }),
    startBridge: async (opts) => { state.starts.push(opts); calls.push(['startBridge', opts]); return { ok: true }; },
    currentDshUrl: () => 'http://127.0.0.1:6520',
    diagnoseSnowLuma: async (snow, opts) => { calls.push(['diagnose', snow, opts]); return { state: 'ok', hint: '' }; },
    buildInstallChecks: (payload) => { calls.push(['checks', payload]); return [{ name: 'x', ok: true }]; },
    planDoctorFix: (payload) => { calls.push(['plan', payload]); return state.plan ?? ['生成统一配置']; },
    discoverSnowLumaConnection: async (opts) => { calls.push(['discover', opts]); return state.discovery ?? { ok: false, error: '离线' }; },
    normalizeAllowlist: (payload) => { calls.push(['allow', payload]); return { allow: payload.allow, warnings: [] }; },
    maskPath: (p) => p,
    pluginLog: (line) => calls.push(['log', line]),
    DSH_HOME: tmp,
    QQBOT_ROOT: qqRoot,
    UNIFIED_FILE: path.join(tmp, 'config.json'),
    STATE_DIR: tmp,
    spawn: () => {
      const child = {
        stdout: { on() {} }, stderr: { on() {} },
        on(event, cb) { if (event === 'close') setTimeout(() => cb(0), 0); },
        kill() {},
      };
      return child;
    },
    ...overrides,
  });
  return { service, calls, state };
}

assert.throws(() => createInstallService({}), /缺少依赖/);

// doctorFix：只执行计划里的动作，返回原 action 列表
{
  const { service, state } = make();
  const actions = service.doctorFix({ ownerQQ: '12345' });
  assert.deepEqual(actions, ['生成统一配置']);
  assert.deepEqual(state.saveUnified, [{}]);
  assert.deepEqual(state.saveQq, []);
}

// installChecks：必须把 bridge 运行态传给 diagnoseSnowLuma，并复用同一 bridge
{
  const { service, calls } = make();
  const bridge = { running: true, snowluma: { connected: true } };
  const checks = await service.installChecks(bridge);
  assert.equal(Array.isArray(checks), true);
  const diagnose = calls.find((c) => c[0] === 'diagnose');
  assert.deepEqual(diagnose[1], { connected: true }, '必须用 bridge.snowluma 运行态');
  assert.deepEqual(diagnose[2], { bridge });
  const payload = calls.find((c) => c[0] === 'checks')[1];
  assert.equal(payload.profile, 'desktop');
  assert.equal(payload.bridgeSrc, false);
}

// get/setInstallJob + runInstall 全流程（没有 package-lock 时用 fake spawn 跳过真实命令）
{
  const { service, state, calls } = make();
  const initial = service.getInstallJob();
  assert.equal(initial.running, false);
  const job = { running: true, startedAt: new Date().toISOString(), finishedAt: null, steps: [] };
  service.setInstallJob(job);
  assert.equal(service.getInstallJob(), job);

  await service.runInstall({ ownerQQ: '12345', groups: ['123456'] });
  assert.equal(job.running, false);
  assert.equal(Boolean(job.finishedAt), true);
  assert.deepEqual(job.steps.map((s) => s.key), ['deps', 'dsh', 'config', 'snowluma', 'identity', 'optional', 'bridge']);
  assert.equal(job.steps.find((s) => s.key === 'config').status, 'ok');
  assert.equal(job.steps.find((s) => s.key === 'snowluma').status, 'skipped', '离线只跳过 SnowLuma 发现（不安装它，也不是整体失败）');
  assert.match(job.steps.find((s) => s.key === 'snowluma').detail, /不.*下载|不会下载|不会.*安装/, 'SnowLuma 步骤要说明不下载/不安装');
  assert.equal(job.steps.find((s) => s.key === 'bridge').status, 'ok');
  assert.equal(state.starts.length, 1);
  assert.equal(calls.some((c) => c[0] === 'allow'), true);
  // P77-S7：步骤名称/说明必须诚实（修复入口不是从零安装器；不承诺下载项目/模型/SnowLuma）
  const names = job.steps.map((s) => s.name).join('｜');
  assert.ok(names.includes('本机依赖') && names.includes('可能需要联网'), '依赖步骤要写清是本机 npm 依赖、可能联网');
  assert.ok(names.includes('不下载、不安装 SnowLuma'), 'SnowLuma 步骤要写明只发现连接，不下载不安装');
  assert.ok(names.includes('不下载、不安装'), '可选组件步骤要写明只检查、不下载');
  assert.ok(!/下载.*(模型|权重|项目本体)|安装 SnowLuma 的/.test(names), '步骤名不得承诺做不到的下载/安装');
  assert.match(job.steps.find((s) => s.key === 'identity').detail, /保留已有名单|没选群/, '白名单只追加，不覆盖已有名单');
}

// P77-S7：白名单追加时保留已有群与私聊（不覆盖已有 config）
{
  const existing = { allow: { groups: ['111111'], private: ['222222'] } };
  const { service, state } = make({ readQqConfig: () => ({ config: existing }) });
  state.discovery = { ok: true, baseUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001', token: '', self: { nickname: 'n', user_id: '1' } };
  await service.runInstall({ ownerQQ: '12345', groups: ['333333'] });
  const allowCall = state.saveQq.find((patch) => patch && patch.allow);
  assert.ok(allowCall, '应写入白名单');
  assert.deepEqual(allowCall.allow.groups, ['111111', '333333'], '已有群必须保留，只追加勾选的群');
  assert.ok(allowCall.allow.private.includes('222222'), '已有私聊白名单必须保留');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-service-install');
