#!/usr/bin/env node
/** 诊断 handler（P77-S7 重做）：GET 形状 / 六子系统分组 / level 汇总（仅 fail 拖红）/ 基础环境修复 job / 备份恢复错误码。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDiagnosticsHandler } from '../lib/routes/diagnostics.js';
import { DIAG_GROUP_ORDER, makeDiagCheck } from '../lib/diag-subsystems.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const index = fs.readFileSync(path.join(plugin, 'lib', 'index.js'), 'utf8');
const register = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'register.js'), 'utf8');
assert.ok(!index.includes('function handleDiagnostics'), 'index.js 仍定义 handleDiagnostics');
assert.ok(register.includes('createDiagnosticsHandler'), 'register 未装配 createDiagnosticsHandler');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-diag-'));
// 程序根与 QQ_CONFIG 故意放在不同目录：诊断必须用 QQBOT_ROOT 找预设，不能用 bridge.json 的父目录。
const PRESET_IDS = [
  'genzai-main', 'qq-chat-v2', 'genzai-wechat', 'genzai-bili', 'genzai-work', 'genzai-work-safe', 'genzai-work-danger', 'genzai-paint',
];
for (const id of PRESET_IDS) {
  const dir = path.join(tmp, 'dsh', 'agent-presets', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.cordis.yml'), 'name: x\n', 'utf8');
}
// B站工具链程序文件（默认齐全 → 基础环境可全部通过 / 只有 warn+optional）。
const biliTool = path.join(tmp, 'bili.mjs');
fs.writeFileSync(biliTool, '// tool\n', 'utf8');
const qqConfigPath = path.join(tmp, 'config', 'config.json');
fs.mkdirSync(path.dirname(qqConfigPath), { recursive: true });
fs.writeFileSync(qqConfigPath, '{}\n', 'utf8');
let job = { running: false, startedAt: null, finishedAt: null, steps: [] };
const calls = [];
const json = (res, status, body) => { calls.push({ status, body }); res.statusCode = status; res.body = body; };
const readBody = async (req) => req.body ?? '';
const noop = () => {};
let configNow = {};
let bridgeNow = { running: false, ok: true };
let supervisorNow = {
  ok: true,
  main: { running: false, starting: false, error: '' }, qq: {}, wechat: { dispatchError: '' }, bili: { running: false, error: '' },
  work: { running: false, armed: false, error: '' }, paint: { running: false, armed: false, error: '' },
};

const handler = createDiagnosticsHandler({
  json, readBody, pluginLog: noop, maskPath: (p) => p,
  PLUGIN_ROOT: tmp, QQBOT_ROOT: tmp, QQ_CONFIG: qqConfigPath, BILI_MJS: biliTool,
  BILI_CONFIG: path.join(tmp, 'bili.json'), BILI_CRED: path.join(tmp, 'cred.json'), ALIGN_FILE: path.join(tmp, 'align.json'),
  QQ_ALIGNMENT_BRIEF: path.join(tmp, 'qq.md'), BILI_ALIGNMENT_FILE: path.join(tmp, 'bili.md'),
  STATE_DIR: tmp, BACKUP_DIR: path.join(tmp, 'backups'), PRIVACY_POLICY_VERSION: 3, QQ_STATE_DIR: () => tmp,
  listAgentPresets: async () => PRESET_IDS,
  resolvePersonaFile: () => path.join(tmp, 'persona.md'),
  readAll: () => ({ unified: { memory: { qqToBili: { enabled: false } } } }),
  readQqConfig: () => ({ config: configNow }), saveQqConfig: noop, saveUnified: noop,
  readUnified: () => ({ config: {} }), pathSummary: () => ({ root: tmp }),
  backupFile: (file) => path.join(tmp, 'backups', `b-${path.basename(file)}`),
  safeBackupName: (name) => (/^[A-Za-z0-9._-]+$/.test(String(name ?? '')) ? String(name) : ''),
  normalizeAllowlist: () => ({ allow: {}, warnings: [] }),
  activeMemoryPaths: () => ({ qqForBili: path.join(tmp, 'qq-memory.md') }),
  activePlatformStateDir: () => tmp,
  readCurrentCharacter: () => null,
  characterPaths: () => ({ dir: '' }),
  supervisor: { status: () => supervisorNow },
  bridgeStatus: async () => bridgeNow,
  diagnoseSnowLuma: async () => ({ state: 'not-running', hint: '' }),
  listAgentPresets: async () => PRESET_IDS,
  // 基础环境体检用真实 doctor 产出（这里只给两条代表项；其它 raw 检查来自路由本身）。
  installChecks: async () => [
    makeDiagCheck('Node 版本', '基础环境', 'ok', 'v24.0.0（需要 ≥ 22.13）'),
    makeDiagCheck('控制台令牌', '基础环境', 'warn', '还没生成，控制台打不开', '点「只补基础项」自动生成'),
  ],
  installOk: (checks) => checks.every((c) => c.level !== 'fail'),
  doctorFix: () => ['生成统一配置'],
  discoverSnowLumaConnection: async () => ({ ok: false, error: '离线' }),
  readTelemetryTail: () => [], summarizeTelemetry: () => [],
  getInstallJob: () => job,
  setInstallJob: (value) => { job = value; },
  runInstall: async () => { calls.push({ status: 'runInstall' }); },
  voiceCenter: {
    status: async () => ({
      local: { speak: { state: 'unconfigured', reason: '本机缺少 audio.cpp 运行时' } },
      cloud: { providers: [{ id: 'cloud.minimax.tts', state: 'unconfigured' }, { id: 'cloud.volcengine.tts', state: 'unconfigured' }] },
    }),
  },
  paint: { status: async () => ({ gateway: { ok: false, error: '未启动' }, comfy: { ok: false, error: '未启动' } }) },
});

function res() { return { statusCode: 200, body: null, headers: {} }; }
async function getDiag() { const r = res(); await handler({ method: 'GET', url: '/diagnostics?refresh=1' }, r); calls.pop(); return r.body; }

// GET：形状 + 分组 + 汇总语义（全部默认关闭：只有 warn / optional，不得拖红）
{
  const r = res();
  await handler({ method: 'GET' }, r);
  calls.pop();
  const body = r.body;
  assert.ok(Array.isArray(body.checks) && body.checks.length > 0, 'checks 必须是非空数组');
  assert.deepEqual(body.groups, [...DIAG_GROUP_ORDER], 'P77-S7：分组=基础环境/六子系统/平台 / 需自备/安全与可选');
  for (const legacy of ['四子系统', '平台接入']) assert.ok(!body.groups.includes(legacy), `不应再有旧分组 ${legacy}`);
  assert.ok(body.checks.every((c) => typeof c.group === 'string' && c.group.length > 0), '每项必须带 group');
  assert.ok(body.checks.every((c) => ['ok', 'optional', 'warn', 'fail'].includes(c.level)), 'level 只能是四档');
  for (const [name, group] of [['主循环 子系统', '主循环'], ['QQ 子系统', 'QQ'], ['微信 子系统', '微信'], ['B站 子系统', 'B站'], ['工作 子系统', '工作'], ['画画 子系统', '画画']]) {
    const row = body.checks.find((c) => c.name === name);
    assert.ok(row, `缺少子系统项 ${name}`);
    assert.equal(row.group, group, `${name} 分组错`);
    assert.equal(row.level, 'ok', `${name} 关闭时应为 ok`);
    assert.equal(row.tone, '', `${name} 关闭时应为中性灰`);
  }
  assert.ok(body.checks.some((c) => c.name === 'DSH 预设文件' && c.group === '基础环境' && c.level === 'ok'), '预设都在且已注册，应报 ok');
  assert.ok(body.checks.some((c) => c.name === 'B站工具链' && c.group === 'B站' && c.level === 'ok'));
  // B站未登录 / 未配置的 cookie：需自备（可选），level=optional 且不拖红
  for (const name of ['B站登录（cookie）', 'B站配置', '本地语音（VoxCPM2）', '云端语音（MiniMax / 火山引擎）', '本机画画引擎（ComfyUI / 工作台）', 'QQ 主人与白名单', '微信小助手']) {
    const row = body.checks.find((c) => c.name === name);
    assert.ok(row, `缺少需自备项 ${name}`);
    assert.equal(row.level, 'optional', `${name} 未配置/未启用应为 optional（不能判 fail 或 warn）`);
    assert.equal(row.ok, true, `${name} optional 不能把整体判成失败`);
    assert.equal(row.tone, '', `${name} optional 应为中性灰`);
  }
  // ffmpeg 取决于本机是否安装：装了=ok，没装=optional；两种都不能 warn/fail，optional 时必须是中性灰。
  const ffmpegRow = body.checks.find((c) => c.name === 'ffmpeg（抽帧看画面）');
  assert.ok(ffmpegRow && ['ok', 'optional'].includes(ffmpegRow.level), 'ffmpeg 只能是 ok（已装）或 optional（需自备），不能拖红/告警');
  if (ffmpegRow.level === 'optional') { assert.equal(ffmpegRow.ok, true); assert.equal(ffmpegRow.tone, ''); }
  assert.ok(!body.checks.some((c) => c.name.includes('voxd') || c.name.includes('GPT-SoVITS')), '旧语音包端口体检项（voxd/旧本地引擎路径）应已删除');
  // 只有 warn/optional，没有 fail → ok 必须为 true；计数与 level 一致
  assert.equal(body.counts.fail, 0);
  assert.equal(body.ok, true, '没有 fail 时 diag.ok 必须为 true（warn/optional 不拖红）');
  assert.equal(body.overall, 'ok');
  assert.equal(body.noFailures, true);
  assert.equal(body.state.overall, 'ok');
  assert.equal(body.state.noFailures, true);
  assert.ok(body.counts.warn >= 1 && body.counts.optional >= 7, `warn/optional 计数应真实：${JSON.stringify(body.counts)}`);
  assert.equal(body.counts.ok + body.counts.warn + body.counts.optional + body.counts.fail, body.checks.length);
  assert.equal(body.installOk, true, '基础环境体检项里只有 warn，installOk 也不算失败');
  assert.equal(body.install, job, 'install 必须读 getInstallJob()');
  assert.deepEqual(body.paths, { root: tmp });
  assert.deepEqual(body.telemetry, { recent: [], count: 0 });
}

// 必要失败仍红：程序文件缺失（B站工具链）× 名字里有「可选」的 fail 也不能被放过
{
  const before = biliTool;
  fs.rmSync(biliTool, { force: true });
  const body = await getDiag();
  const missing = body.checks.find((c) => c.name === 'B站工具链');
  assert.equal(missing.level, 'fail');
  assert.equal(missing.tone, 'bad');
  assert.equal(missing.ok, false);
  assert.equal(body.ok, false, '有 fail 时 diag.ok 必须 false');
  assert.equal(body.overall, 'fail');
  assert.equal(body.noFailures, false);
  assert.equal(body.state.overall, 'fail');
  assert.ok(body.counts.fail >= 1);
  assert.equal(body.installOk, true, 'installOk 只看 installChecks，不把子系统/可选检查混进来');
  fs.writeFileSync(before, '// tool\n', 'utf8');
  assert.equal((await getDiag()).ok, true, '恢复程序文件后回到通过');
}

// 启用但真实失败 → 红；启用未跑 → 仅 warn；关闭残留 error 不红
{
  configNow = { subsystems: { qq: { enabled: true }, main: { enabled: true } } };
  supervisorNow = { ...supervisorNow, main: { running: false, starting: false, error: '会话创建失败' } };
  let body = await getDiag();
  const main = body.checks.find((c) => c.name === '主循环 子系统');
  assert.equal(main.level, 'fail');
  assert.equal(main.tone, 'bad');
  assert.equal(body.ok, false);
  assert.equal(body.state.fail >= 1, true);

  supervisorNow = { ...supervisorNow, main: { running: false, starting: false, error: '' } };
  body = await getDiag();
  assert.equal(body.checks.find((c) => c.name === '主循环 子系统').level, 'warn', '启用未跑只是 warn');
  assert.equal(body.checks.find((c) => c.name === '主循环 子系统').tone, 'warn');
  assert.equal(body.checks.find((c) => c.name === 'QQ 子系统').level, 'warn', 'QQ 启用但桥接没跑=warn');
  assert.equal(body.ok, true, '只有 warn 时整体仍通过');

  // 关闭 + 残留 error/running：必须回到中性 ok
  configNow = {};
  supervisorNow = { ...supervisorNow, main: { running: true, starting: false, error: '残留错误' } };
  body = await getDiag();
  assert.equal(body.checks.find((c) => c.name === '主循环 子系统').level, 'ok');
  assert.equal(body.checks.find((c) => c.name === '主循环 子系统').tone, '');
  assert.equal(body.ok, true);
}

// 微信启用 + 桥接在跑 + 小助手读不到：无法确认是中性 warn（不拖红）；小助手真实错误才 fail
{
  configNow = { subsystems: { wechat: { enabled: true } } };
  bridgeNow = { running: true, ok: true, snowluma: { connected: false, everConnected: false } };
  supervisorNow = { ...supervisorNow, main: { running: false, starting: false, error: '' }, wechat: { dispatchError: '' } };
  let body = await getDiag(); // 没注入 callBridge → 读不到微信运行态
  const helper = body.checks.find((c) => c.name === '微信小助手');
  assert.equal(helper.level, 'warn');
  assert.equal(helper.tone, '', '读不到微信运行态=无法确认，中性');
  assert.equal(body.ok, true);
  assert.equal(body.checks.find((c) => c.name === '微信 子系统').level, 'ok');
  bridgeNow = { running: false, ok: true };
  configNow = {};
  supervisorNow = { ...supervisorNow, wechat: { dispatchError: '' } };
}

// install-run：setInstallJob 写入新 job，并触发 runInstall
{
  const r = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'install-run', ownerQQ: '10001' }) }, r);
  const last = calls.pop();
  assert.equal(last.status, 200);
  assert.equal(last.body.install.running, true);
  assert.equal(job.running, true, 'installJob 必须被 setInstallJob 替换');
  assert.ok(calls.some((c) => c.status === 'runInstall'), '必须异步启动 runInstall');
  job = { running: false, startedAt: null, finishedAt: null, steps: [] };
}

// install-scan：离线时 ok=false + error，不抛
{
  const r = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'install-scan' }) }, r);
  const last = calls.pop();
  assert.equal(last.status, 200);
  assert.equal(last.body.ok, false);
  assert.match(last.body.error, /离线/);
}

// doctor-fix / backup 透传
{
  const r = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'doctor-fix' }) }, r);
  assert.deepEqual(calls.pop().body.changed, ['生成统一配置']);
  const r2 = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'backup' }) }, r2);
  assert.equal(calls.pop().body.created.length, 8, '备份清单应有 8 项');
}

// restore：非法名 400；不存在 404 PERSONA_BACKUP_MISSING
{
  const r = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'restore', name: '../evil' }) }, r);
  assert.equal(calls.pop().status, 400);
  const r2 = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'restore', name: 'persona-1' }) }, r2);
  const last = calls.pop();
  assert.equal(last.status, 404);
  assert.equal(last.body.code, 'PERSONA_BACKUP_MISSING');
}

// 未知 action → 400
{
  const r = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'nope' }) }, r);
  assert.equal(calls.pop().status, 400);
}

// 缺关键依赖必须早失败
assert.throws(() => createDiagnosticsHandler({ json, readBody }), /缺少依赖/);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-diagnostics-routes');
