// 外网可达检测：网卡筛选 + TCP 试连 + 缓存。
//
// 全部用注入的 ifaces / connect，不碰真实网卡、不真的连端口。
// 目标：证明「没连上 = 只对本机」「连上了 = 有风险」这两条不会反过来。
import assert from 'node:assert/strict';
import {
  lanAddresses, assessExposure, createExposureCache,
} from '../src/exposure-check.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const ifaces = {
  'Loopback Pseudo-Interface 1': [
    { address: '127.0.0.1', family: 'IPv4', internal: true },
    { address: '::1', family: 'IPv6', internal: true },
  ],
  '以太网': [
    { address: '192.168.1.103', family: 'IPv4', internal: false },
    { address: 'fe80::1234', family: 'IPv6', internal: false },
  ],
  'VMware': [
    { address: '10.0.0.8', family: 'IPv4', internal: false },
  ],
  '链路本地': [
    { address: '169.254.10.10', family: 'IPv4', internal: false },
  ],
};

// ── 网卡筛选 ─────────────────────────────────────────────────────────────
const list = lanAddresses(ifaces);
ok(list.some((x) => x.address === '192.168.1.103'), '保留局域网 IPv4');
ok(list.some((x) => x.address === '10.0.0.8'), '保留私网 IPv4');
ok(!list.some((x) => x.address === '127.0.0.1'), '排除回环');
ok(!list.some((x) => x.address === '::1'), '排除 IPv6 回环');
ok(!list.some((x) => x.address === '169.254.10.10'), '排除链路本地 IPv4');
ok(!list.some((x) => x.address.toLowerCase().startsWith('fe80')), '排除链路本地 IPv6');
ok(list[0].address === '192.168.1.103' || list[0].address === '10.0.0.8', '私网地址排前面');
ok(list.every((x) => x.family === 'IPv4' || x.family === 'IPv6'), 'family 归一');
ok(lanAddresses({}).length === 0, '空网卡返回空数组');
ok(lanAddresses(undefined).every((x) => typeof x.address === 'string'), '不传参也能跑（真实网卡）');

// 多条 IPv6 也能回来（未来 DSH 绑 :: 时不能漏）
const v6 = lanAddresses({ eth: [{ address: '2001:db8::1', family: 'IPv6', internal: false }] });
ok(v6.length === 1 && v6[0].family === 'IPv6', '保留全局 IPv6');

// 上限：最多 6 个地址，避免慢慢测十几张虚拟网卡
const many = {};
for (let i = 0; i < 12; i += 1) many[`nic${i}`] = [{ address: `192.168.${i}.1`, family: 'IPv4', internal: false }];
ok(lanAddresses(many).length === 6, '地址数有上限 6');

// ── 探测结论 ─────────────────────────────────────────────────────────────
const noPort = await assessExposure({ port: 0, ifaces });
ok(noPort.status === 'unknown', '没有端口 → 未确认（不猜安全）');
ok(noPort.addresses.length === 0, '未确认时不列地址');

const onlyLoopback = await assessExposure({ port: 6052, ifaces: ifaces['Loopback Pseudo-Interface 1'] ? { lo: ifaces['Loopback Pseudo-Interface 1'] } : {} });
ok(onlyLoopback.status === 'loopback', '只有回环地址 → 只对本机');

const unreachable = await assessExposure({
  port: 6052, ifaces, connect: async () => false,
});
ok(unreachable.status === 'loopback', '全部连不上 → 只对本机');
ok(unreachable.addresses.length > 0 && unreachable.addresses.every((x) => x.reachable === false), '每个地址都留了连不上的记录');

const reachable = await assessExposure({
  port: 6052, ifaces,
  connect: async (host) => host === '192.168.1.103',
});
ok(reachable.status === 'exposed', '只要有一个地址连得上 → 有风险');
ok(reachable.addresses.find((x) => x.address === '192.168.1.103')?.reachable === true, '可达地址被标出来');
ok(reachable.port === 6052, '端口透传');
ok(typeof reachable.checkedAt === 'string' && reachable.checkedAt.includes('T'), '带检测时间');

// connect 抛错不能冒出来
const throwing = await assessExposure({ port: 6052, ifaces, connect: async () => { throw new Error('boom'); } });
ok(throwing.status === 'loopback', 'connect 抛错按连不上处理');

// timeout 透传
let seenTimeout = 0;
await assessExposure({ port: 6052, ifaces, timeoutMs: 123, connect: async (host, port, timeout) => { seenTimeout = timeout; return false; } });
ok(seenTimeout === 123, '超时参数透传给探测函数');

// 最多测 6 个地址
let calls = 0;
await assessExposure({ port: 6052, ifaces: many, connect: async () => { calls += 1; return false; } });
ok(calls === 6, `最多测 6 个地址（实际 ${calls}）`);

// ── 缓存 ────────────────────────────────────────────────────────────────
let probes = 0;
const cache = createExposureCache({
  ttlMs: 1000,
  now: () => 1000,
  probe: async () => { probes += 1; return { status: probes === 1 ? 'loopback' : 'exposed', port: 6052, addresses: [], checkedAt: 'x' }; },
});
ok(cache.peek() === null, '还没探测时 peek 为 null');
const first = await cache.get({ port: 6052 });
ok(first.status === 'loopback' && probes === 1, '第一次真的探测');
const second = await cache.get({ port: 6052 });
ok(second.status === 'loopback' && second.cached === true && probes === 1, 'TTL 内走缓存');
const forced = await cache.get({ port: 6052 }, { force: true });
ok(forced.status === 'exposed' && forced.cached === false && probes === 2, 'force 会重测');
cache.clear();
ok(cache.peek() === null, 'clear 后没有结论');

console.log(`✅ test-exposure-check：${passed} 项断言通过`);
