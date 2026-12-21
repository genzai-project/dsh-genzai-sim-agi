// 基础环境体检的判定规则（纯函数，P77-S7）：只负责 基础环境 / 安全与可选；
// QQ/SnowLuma/白名单/唤醒额度已迁到 lib/diag-subsystems.js（没开 QQ 时是 optional，不再把单用户默认配置判红）。
import assert from 'node:assert/strict';
import { buildInstallChecks, installOk, planDoctorFix } from '../lib/doctor.js';

const base = {
  nodeVersion: '24.19.0',
  dshVersion: '0.2.2-rc.1',
  dshBaseUrl: 'http://127.0.0.1:9203',
  allowRemote: false,
  secretsHardened: true,
  plaintextSecrets: [],
  hasUnified: true,
  unifiedMasked: '~/.dsh/surfcore/config.json',
  bridgeSrc: true,
  bridgeMasked: 'D:/surfcore/src/bridge.js',
  profile: 'web',
  token: 'abc123',
};

// 1) 全配好 → 全绿
{
  const checks = buildInstallChecks(base);
  assert.equal(checks.filter((c) => c.level !== 'ok').length, 0, '全配好时不应有非 ok 项');
  assert.ok(checks.every((c) => c.ok === true && c.tone === 'good'));
  assert.ok(installOk(checks));
  assert.ok(checks.every((c) => c.group === '基础环境' || c.group === '安全与可选'));
}

// 2) 单用户默认配置 / 没开 QQ：基础环境体检不再产出 QR 相关红项
{
  const names = buildInstallChecks(base).map((c) => c.name);
  for (const moved of ['管理员 QQ', '白名单', 'SnowLuma 配置', 'SnowLuma 在线', '唤醒额度']) {
    assert.equal(names.includes(moved), false, `${moved} 已迁到 buildSubsystemChecks（按开关判定），基础环境体检不应再要求`);
  }
  // 旧调用方传了什么 ownerQQ/groups/snow 都不会影响基础环境判定
  const legacy = buildInstallChecks({ ...base, ownerQQ: '', groups: [], privates: [], snow: {}, snowState: { state: 'not-running' } });
  assert.equal(installOk(legacy), true, '单用户无 QQ 配置时基础环境仍然通过');
  // 只看 level：名字里写「可选」也救不了 fail
  const fake = [{ name: '必须项（可选）', level: 'fail', ok: false }];
  assert.equal(installOk(fake), false, 'installOk 只看 level，不做文案匹配');
}

// 3) 没装进 DSH → fail，并给出 setup 命令 / 从零安装到发布包安装器
{
  const checks = buildInstallChecks({ ...base, profile: '' });
  const item = checks.find((c) => c.name === '装进 DSH');
  assert.equal(item.level, 'fail');
  assert.equal(item.tone, 'bad');
  assert.ok(item.fix.includes('setup-dsh.mjs'));
  assert.ok(item.fix.includes('dist/installer/install.bat'), '首次从零安装要指向发布包安装器');
  assert.equal(installOk(checks), false);
}

// 4) Node 太老 → fail
{
  const checks = buildInstallChecks({ ...base, nodeVersion: '20.11.0' });
  assert.equal(checks.find((c) => c.name === 'Node 版本').level, 'fail');
  assert.equal(installOk(checks), false);
}

// 5) QQ 桥接源码缺失 → fail（程序目录不完整是真坏）
{
  const checks = buildInstallChecks({ ...base, bridgeSrc: false });
  const item = checks.find((c) => c.name === 'QQ 桥接源码');
  assert.equal(item.level, 'fail');
  assert.ok(item.fix.includes('install.bat'));
  assert.equal(installOk(checks), false);
}

// 6) 一键配置：只补缺失项，合法 QQ 才写
{
  assert.deepEqual(planDoctorFix({ hasUnified: true, hasToken: true, ownerQQ: '', currentOwnerQQ: '' }), []);
  assert.deepEqual(planDoctorFix({ hasUnified: false, hasToken: false, ownerQQ: '', currentOwnerQQ: '' }),
    ['生成统一配置 config.json', '生成控制台令牌']);
  assert.deepEqual(planDoctorFix({ hasUnified: true, hasToken: true, ownerQQ: '1000000001', currentOwnerQQ: '' }),
    ['写入管理员 QQ']);
  assert.deepEqual(planDoctorFix({ hasUnified: true, hasToken: true, ownerQQ: 'abc', currentOwnerQQ: '' }), []);
  assert.deepEqual(planDoctorFix({ hasUnified: true, hasToken: true, ownerQQ: '1000000001', currentOwnerQQ: '1000000001' }), []);
}

// 7) 控制台令牌 / 凭据 ACL / 明文 Token：都只是 warn（不拖红体检）
{
  const noToken = buildInstallChecks({ ...base, token: '' });
  const token = noToken.find((c) => c.name === '控制台令牌');
  assert.equal(token.level, 'warn');
  assert.ok(token.fix.includes('只补基础项'), '缺令牌的下一步应指向页面上的「只补基础项」');
  assert.equal(installOk(noToken), true, '缺令牌只是 warn，不该把体检判成不通过');

  const harden = buildInstallChecks({ ...base, secretsHardened: false }).find((c) => c.name === '凭据 ACL');
  assert.equal(harden.level, 'warn');
  assert.equal(harden.group, '安全与可选');
  assert.ok(harden.fix.includes('harden-state-acl.mjs'));
  assert.equal(installOk(buildInstallChecks({ ...base, secretsHardened: false })), true);

  const plain = buildInstallChecks({ ...base, plaintextSecrets: ['snowluma.accessToken', 'consoleToken'] }).find((c) => c.name === '明文 Token');
  assert.equal(plain.level, 'warn');
  assert.ok(plain.detail.includes('snowluma.accessToken'));
  assert.ok(plain.fix.includes('migrate-config-secrets-dpapi.mjs'));
  assert.equal(installOk(buildInstallChecks({ ...base, plaintextSecrets: ['consoleToken'] })), true);
  const legacy = buildInstallChecks(base);
  assert.equal(legacy.find((c) => c.name === '明文 Token').level, 'ok');
}

// 8) 统一配置缺失只是提示（用默认值），不算失败
{
  const unified = buildInstallChecks({ ...base, hasUnified: false }).find((c) => c.name === '统一配置');
  assert.equal(unified.level, 'ok');
  assert.ok(unified.detail.includes('只补基础项'));
  assert.equal(installOk(buildInstallChecks({ ...base, hasUnified: false })), true);
}

// 8b) DSH 版本：已验证/不同/未知都出项；warn 不拖红体检。
{
  const known = buildInstallChecks(base).find((c) => c.name === 'DSH 版本');
  assert.equal(known.level, 'ok');
  assert.ok(known.detail.includes('0.2.2-rc.1'));
  const unknown = buildInstallChecks({ ...base, dshVersion: '' }).find((c) => c.name === 'DSH 版本');
  assert.equal(unknown.level, 'warn');
  assert.ok(unknown.detail.includes('DSH_CLIENT_VERSION'));
  assert.equal(installOk(buildInstallChecks({ ...base, dshVersion: '' })), true);
  const newer = buildInstallChecks({ ...base, dshVersion: '0.2.3' }).find((c) => c.name === 'DSH 版本');
  assert.equal(newer.level, 'warn');
  assert.ok(newer.detail.includes('0.2.2-rc.1'));
}

// 8c) 远程 DSH 只警告，不拖红体检
{
  const remote = buildInstallChecks({ ...base, dshBaseUrl: 'https://dsh.example.com', allowRemote: false }).find((c) => c.name === 'DSH 远程鉴权');
  assert.equal(remote.level, 'warn');
  assert.ok(remote.fix.includes('allowRemote'));
  assert.equal(installOk(buildInstallChecks({ ...base, dshBaseUrl: 'https://dsh.example.com', allowRemote: false })), true);
  const optIn = buildInstallChecks({ ...base, dshBaseUrl: 'https://dsh.example.com', allowRemote: true }).find((c) => c.name === 'DSH 远程鉴权');
  assert.equal(optIn.level, 'warn');
  assert.ok(optIn.detail.includes('HTTPS'));
}

// 9) 接线：installChecks 仍用桥接运行态判断 SnowLuma、复用已读 bridge，并把子系统开关传给医生
{
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/services/install.js', import.meta.url), 'utf8'));
  assert.ok(src.includes('diagnoseSnowLuma(runtimeBridge?.snowluma'), '体检又拿配置对象当桥接状态了');
  assert.ok(src.includes('wakeGuard: runtimeBridge?.wakeGuard'), '体检没有把唤醒额度带进检查项');
  assert.ok(src.includes('qqEnabled:'), '体检没有把 QQ 开关传给 buildInstallChecks');
}

console.log('✅ 基础环境体检判定通过');
