#!/usr/bin/env node
// @domain mobile
/**
 * P65-R15：Tailscale 只读探测的纯逻辑门禁（**不真跑系统命令**，用 fake run）。
 *
 * 钉住：未安装 / 装了没运行 / 运行没登录 / 已登录 / 超时 / 缓存 30 秒 / 地址段白名单 /
 * 公网 IP 不出现 / 失败不抛错 / 返回形状只有白名单字段。
 * 运行：node scripts/test-tailscale-status.mjs
 */
import {
  TAILSCALE_CACHE_MS, TAILSCALE_EXE, TAILSCALE_TIMEOUT_MS,
  createTailscaleStatusProbe, detectTailnetAddresses, evaluateTailscaleStatus, parseTailscaleIpOutput,
} from '../plugins/dsh-genzai-sim-agi/lib/tailscale-status.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  throw new Error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

// ── 1. 常量与地址解析 ────────────────────────────────────────────────────
eq(TAILSCALE_CACHE_MS, 30_000, '缓存 30 秒');
eq(TAILSCALE_TIMEOUT_MS, 3_000, '单条命令超时 ≤3 秒');
ok(TAILSCALE_EXE.includes('Tailscale') && TAILSCALE_EXE.endsWith('tailscale.exe'), 'Windows exe 路径');

eq(parseTailscaleIpOutput('100.101.102.103\n').join(','), '100.101.102.103', '解析 IPv4');
eq(parseTailscaleIpOutput('100.64.0.1 100.64.0.1').join(','), '100.64.0.1', '解析去重');
eq(parseTailscaleIpOutput('[fd7a:115c:a1e0::1]:3199\n').join(','), 'fd7a:115c:a1e0::1', '解析 IPv6 方括号/端口');
eq(parseTailscaleIpOutput('fd7a:115c:a1e0::2%12').join(','), 'fd7a:115c:a1e0::2', '解析 IPv6 zone');
eq(parseTailscaleIpOutput('100.64.0.1:3199').join(','), '100.64.0.1', '解析 IPv4 端口');
eq(parseTailscaleIpOutput('100.63.255.255').length, 0, '100.63 不算 Tailscale 段');
eq(parseTailscaleIpOutput('100.128.0.0').length, 0, '100.128 不算 Tailscale 段');
eq(parseTailscaleIpOutput('8.8.8.8 1.1.1.1 240e:658:a22::13').length, 0, '公网 IP 全部丢掉');
eq(parseTailscaleIpOutput('not-an-ip').length, 0, '垃圾输入丢掉');
eq(parseTailscaleIpOutput('').length, 0, '空输出');

const interfaces = {
  '以太网': [{ address: '192.168.1.5', family: 'IPv4', internal: false }, { address: 'fe80::1', internal: false }],
  'Tailscale': [
    { address: '100.101.102.103', family: 'IPv4', internal: false },
    { address: 'fd7a:115c:a1e0::1', family: 'IPv6', internal: false },
  ],
  'Loopback': [{ address: '100.64.0.9', family: 'IPv4', internal: true }],
};
eq(detectTailnetAddresses(interfaces).join(','), '100.101.102.103,fd7a:115c:a1e0::1', '网卡只收 Tailscale 段/非 internal');
eq(detectTailnetAddresses(null).length, 0, '无网卡数据不抛错');

// ── 2. 纯判定：四种状态 ──────────────────────────────────────────────────
const notInstalled = evaluateTailscaleStatus({ platform: 'win32', exeExists: false, service: {} });
eq(notInstalled.installed, false, '未安装：installed=false');
eq(notInstalled.running, false, '未安装：running=false');
eq(notInstalled.loggedIn, false, '未安装：loggedIn=false');
ok(notInstalled.hint.includes('还没装') && notInstalled.hint.includes('tailscale.com/download'), '未安装：给安装说明');

const installedNotRunning = evaluateTailscaleStatus({ platform: 'win32', exeExists: true, service: {} });
eq(installedNotRunning.installed, true, '装了没运行：installed=true');
eq(installedNotRunning.running, false, '装了没运行：running=false');
ok(installedNotRunning.hint.includes('没在运行'), '装了没运行：人话提示');

const runningNotLogged = evaluateTailscaleStatus({
  platform: 'win32', exeExists: true, service: { exists: true, running: true },
});
eq(runningNotLogged.running, true, '运行没登录：running=true');
eq(runningNotLogged.loggedIn, false, '运行没登录：loggedIn=false');
ok(runningNotLogged.hint.includes('还没登录'), '运行没登录：人话提示');

const loggedIn = evaluateTailscaleStatus({
  platform: 'win32',
  exeExists: true,
  service: { exists: true, running: true },
  ipResults: { v4: ['100.101.102.103'], v6: ['fd7a:115c:a1e0::1'] },
  interfaceAddresses: ['192.168.1.5', '8.8.8.8'],
});
eq(loggedIn.loggedIn, true, '已登录：loggedIn=true');
eq(loggedIn.addresses.join(','), '100.101.102.103,fd7a:115c:a1e0::1', '已登录：只给 tailnet 地址');
ok(!JSON.stringify(loggedIn).includes('8.8.8.8') && !JSON.stringify(loggedIn).includes('192.168.1.5'), '已登录：不含公网/局域网地址');
ok(loggedIn.hint.includes('同一账号'), '已登录：提示手机同账号');

// ── 3. fake run：探测流程（不真跑命令） ─────────────────────────────────
function makeRunner(results = {}) {
  const calls = [];
  const run = (file, args) => {
    const key = `${file} ${args.join(' ')}`;
    calls.push(key);
    if (args[0] === 'query') return Promise.resolve(results.sc ?? { ok: false, stdout: '' });
    if (args[0] === 'ip' && args[1] === '-4') return Promise.resolve(results.v4 ?? { ok: false, stdout: '' });
    if (args[0] === 'ip' && args[1] === '-6') return Promise.resolve(results.v6 ?? { ok: false, stdout: '' });
    return Promise.resolve({ ok: false, stdout: '' });
  };
  return { run, calls };
}

const RUNNING = { ok: true, stdout: 'SERVICE_NAME: Tailscale\n        STATE              : 4  RUNNING\n' };
const STOPPED = { ok: true, stdout: 'SERVICE_NAME: Tailscale\n        STATE              : 1  STOPPED\n' };

async function probeCase(label, { exists = false, results = {}, now = () => 1_700_000_000_000, interfacesFn } = {}) {
  const { run, calls } = makeRunner(results);
  const probe = createTailscaleStatusProbe({
    platform: 'win32', run, exists: () => exists, now,
    interfaces: interfacesFn || (() => ({})),
  });
  const snapshot = await probe.snapshot();
  return { snapshot, calls, probe, label };
}

try {
  // 3a) 未安装：只查一次服务，绝不跑 ip。
  {
    const { snapshot, calls } = await probeCase('not-installed');
    eq(snapshot.installed, false, '未装：installed=false');
    eq(snapshot.loggedIn, false, '未装：loggedIn=false');
    eq(snapshot.addresses.length, 0, '未装：无地址');
    ok(snapshot.hint.includes('还没装'), '未装：提示安装');
    ok(calls.some((line) => line.startsWith('sc query Tailscale')), '未装：查了服务');
    ok(!calls.some((line) => line.includes('ip -4')), '未装：不跑 tailscale ip');
    ok(Object.keys(snapshot).sort().join(',') === 'addresses,checkedAt,hint,installed,loggedIn,running',
      '返回形状：只有白名单字段');
  }

  // 3b) 装了但服务没起：仍试一次 ip 判断登录（失败就当没登录）。
  {
    const { snapshot, calls } = await probeCase('exe-only', { exists: true, results: { sc: STOPPED } });
    eq(snapshot.installed, true, '装了没起：installed=true');
    eq(snapshot.running, false, '装了没起：running=false');
    ok(snapshot.hint.includes('没在运行'), '装了没起：提示');
    ok(calls.some((line) => line.includes('ip -4')), '装了没起：仍试 ip 判断登录');
    eq(snapshot.loggedIn, false, '装了没起：ip 失败=没登录');
  }

  // 3c) 在跑但 ip 失败：未登录，不抛错。
  {
    const { snapshot } = await probeCase('running-fail', {
      exists: true,
      results: { sc: RUNNING, v4: { ok: false, code: 1 }, v6: { ok: false, code: 1 } },
    });
    eq(snapshot.running, true, '在跑：running=true');
    eq(snapshot.loggedIn, false, 'ip 失败：loggedIn=false');
    ok(snapshot.hint.includes('还没登录'), 'ip 失败：提示登录');
  }

  // 3d) 已登录：两条 ip 都成功。
  {
    const { snapshot } = await probeCase('logged-in', {
      exists: true,
      results: { sc: RUNNING, v4: { ok: true, stdout: '100.101.102.103\n' }, v6: { ok: true, stdout: 'fd7a:115c:a1e0::1\n' } },
    });
    eq(snapshot.installed, true, '已登录：installed=true');
    eq(snapshot.running, true, '已登录：running=true');
    eq(snapshot.loggedIn, true, '已登录：loggedIn=true');
    eq(snapshot.addresses.join(','), '100.101.102.103,fd7a:115c:a1e0::1', '已登录：地址');
    ok(!JSON.stringify(snapshot).includes('8.8.8.8'), '已登录：不含公网 IP');
  }

  // 3e) 公网 IP 混进 ip 输出：丢掉；网卡只认 tailnet。
  {
    const { snapshot } = await probeCase('mixed', {
      exists: true,
      results: {
        sc: RUNNING,
        v4: { ok: true, stdout: '8.8.8.8\n100.101.102.103\n' },
        v6: { ok: true, stdout: '2001:4860::1\n' },
      },
      interfacesFn: () => ({ 'WLAN': [{ address: '192.168.1.9', internal: false }] }),
    });
    eq(snapshot.addresses.join(','), '100.101.102.103', '混合输出：只留 tailnet');
    ok(!JSON.stringify(snapshot).includes('8.8.8.8') && !JSON.stringify(snapshot).includes('192.168.1.9'), '混合输出：公网/局域网不出现');
  }

  // 3f) 超时：当没登录，不抛错。
  {
    const { snapshot } = await probeCase('timeout', {
      exists: true,
      results: {
        sc: { ok: false, timedOut: true },
        v4: { ok: false, timedOut: true },
        v6: { ok: false, timedOut: true },
      },
    });
    ok(snapshot && snapshot.installed === true, '超时：仍按 exe 判断已安装');
    eq(snapshot.loggedIn, false, '超时：loggedIn=false');
    ok(snapshot.hint.length > 0, '超时：仍给人话 hint');
  }

  // 3g) run 抛错：不抛到调用方。
  {
    const probe = createTailscaleStatusProbe({
      platform: 'win32',
      run: () => { throw new Error('boom'); },
      exists: () => true,
      now: () => 1_700_000_000_000,
      interfaces: () => ({}),
    });
    const snapshot = await probe.snapshot();
    ok(snapshot && typeof snapshot.hint === 'string', 'run 抛错：snapshot 仍返回');
    eq(snapshot.loggedIn, false, 'run 抛错：loggedIn=false');
  }

  // 3h) 缓存 30 秒：窗口内只探测一次；过期再探测。
  {
    let clock = 1_700_000_000_000;
    const { run, calls } = makeRunner({ sc: RUNNING, v4: { ok: true, stdout: '100.101.102.103' }, v6: { ok: true, stdout: '' } });
    const probe = createTailscaleStatusProbe({
      platform: 'win32', run, exists: () => true, now: () => clock, interfaces: () => ({}),
    });
    const first = await probe.snapshot();
    const second = await probe.snapshot();
    eq(first, second, '缓存：窗口内返回同一份快照');
    eq(calls.filter((line) => line.startsWith('sc query')).length, 1, '缓存：30 秒内只查一次服务');
    clock += TAILSCALE_CACHE_MS - 1;
    await probe.snapshot();
    eq(calls.filter((line) => line.startsWith('sc query')).length, 1, '缓存：29,999ms 仍命中');
    clock += 2;
    const third = await probe.snapshot();
    eq(calls.filter((line) => line.startsWith('sc query')).length, 2, '缓存：30 秒后重新探测');
    ok(third.checkedAt !== first.checkedAt, '缓存：过期后 checkedAt 更新');
  }

  // 3i) 并发 snapshot 只起一轮探测。
  {
    const { run, calls } = makeRunner({ sc: RUNNING, v4: { ok: true, stdout: '100.101.102.103' }, v6: { ok: true, stdout: '' } });
    const probe = createTailscaleStatusProbe({
      platform: 'win32', run, exists: () => true, now: () => 1_700_000_000_000, interfaces: () => ({}),
    });
    const [a, b] = await Promise.all([probe.snapshot(), probe.snapshot()]);
    eq(a, b, '并发：同一份快照');
    eq(calls.length, 3, '并发：sc + ip4 + ip6 各一次');
  }

  // 3j) 非 Windows：命令成功即算装了/在跑。
  {
    const { run } = makeRunner({ v4: { ok: true, stdout: '100.101.102.103' }, v6: { ok: true, stdout: '' } });
    const probe = createTailscaleStatusProbe({
      platform: 'linux', run, exists: () => false, now: () => 1_700_000_000_000, interfaces: () => ({}),
    });
    const snapshot = await probe.snapshot();
    eq(snapshot.installed, true, '非 Windows：命令成功=已装');
    eq(snapshot.loggedIn, true, '非 Windows：有地址=已登录');
  }
} finally {
  // 没有临时目录、没有系统命令，无需清理。
}

console.log(`\n✅ test-tailscale-status 通过：${passed} 断言（fake run，不真跑系统命令）`);
