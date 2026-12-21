#!/usr/bin/env node
/**
 * test-mobile-device-remove.mjs —— P60-R3（P3-1）手机设备「彻底移除」。
 *
 * 现象（R1 §5.3）：撤销只写墓碑 `revokedAt`，列表里永远留着；没有删除接口，
 * UI 的已撤销行两个按钮都是 disabled → 失效设备无法彻底清除。
 *
 * 修法：`src/mobile/store.js removeDevice`（只允许 revokedAt>0，写前备份
 * `<数据根>/backups/devices-<ts>.json`）+ service + 路由白名单 `remove` + UI 「彻底移除」。
 * **名额算法不改**：撤销行本来就不占 active/pending 名额。
 *
 * 本测试用临时数据根（只从 os.tmpdir() 派生并断言 `genzai-` 前缀），不写项目 data/。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { b64uEncode } from '../src/mobile/crypto.js';
import { createMobileStore } from '../src/mobile/store.js';
import { createMobileHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/mobile.js';

let failures = 0;
const results = [];
async function test(label, fn) {
  try {
    await fn();
    results.push([true, label]);
    console.log(`✅ ${label}`);
  } catch (error) {
    failures += 1;
    results.push([false, label]);
    console.error(`❌ ${label}\n   ${String(error?.message ?? error).split('\n').join('\n   ')}`);
  }
}

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-device-remove-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const DATA_ROOT = path.join(BASE, 'data');
fs.mkdirSync(DATA_ROOT, { recursive: true });

let clock = 1_790_000_000_000;
const now = () => clock;
const id = (fill) => b64uEncode(new Uint8Array(16).fill(fill));
const pub = (fill) => b64uEncode(new Uint8Array(32).fill(fill));
const DEV_A = id(0x11); // active
const DEV_P = id(0x22); // pending
const DEV_B = id(0x33); // 将被撤销 → 彻底移除

const store = createMobileStore({
  root: DATA_ROOT,
  now,
  lock: (_key, fn) => fn(),
  dpapi: {
    protect: (plain) => `mock:${Buffer.from(String(plain), 'utf8').toString('base64')}`,
    unprotect: (blob) => Buffer.from(String(blob).slice(5), 'base64').toString('utf8'),
  },
  hardenFile: () => ({ ok: true }),
  hardenDir: () => ({ ok: true }),
  isHardened: () => true,
});
const devicesFile = store.paths.devices;
const readDevicesFile = () => JSON.parse(fs.readFileSync(devicesFile, 'utf8'));
const backupDir = path.join(DATA_ROOT, 'backups');

// 造数据：1 台 active + 1 台 pending + 1 台 active 后撤销（墓碑）。
await test('准备：3 台设备（active / pending / 已撤销）', () => {
  assert.equal(store.addDevice({ id: DEV_A, name: '主人的手机', state: 'active', ed25519Pub: pub(0x11) }).ok, true);
  assert.equal(store.addDevice({ id: DEV_P, name: '待确认手机', ed25519Pub: pub(0x22) }).ok, true);
  assert.equal(store.addDevice({ id: DEV_B, name: '旧手机', state: 'active', ed25519Pub: pub(0x33) }).ok, true);
  const revoked = store.revokeDevice(DEV_B, { now: clock += 60_000 });
  assert.equal(revoked.ok, true);
  const read = store.readDevices();
  assert.equal(read.devices.length, 3);
  assert.ok(read.devices.find((row) => row.id === DEV_B).revokedAt > 0, '旧手机要落墓碑');
});

await test('active 设备拒删（必须先撤销，再彻底移除）', () => {
  const result = store.removeDevice(DEV_A, { now: clock += 1_000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MOBILE_STATE_CONFLICT');
  assert.ok(String(result.hint).includes('撤销'), result.hint);
  assert.equal(fs.existsSync(backupDir), false, '拒绝时不许产生备份/写盘');
  assert.equal(readDevicesFile().devices.length, 3, '拒绝时设备列表不许变');
});

await test('pending 设备也拒删', () => {
  const result = store.removeDevice(DEV_P, { now: clock += 1_000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MOBILE_STATE_CONFLICT');
  assert.equal(fs.existsSync(backupDir), false);
});

await test('已撤销设备可彻底移除：写前备份 + 墓碑行消失', () => {
  const result = store.removeDevice(DEV_B, { now: clock += 1_000 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.removed, DEV_B);
  assert.ok(/^devices-.+\.json$/.test(result.backup), `备份文件名：${result.backup}`);

  // 备份存在、在 <数据根>/backups 下、内容是删除前的 3 台（可人工恢复）
  const backupFile = path.join(backupDir, result.backup);
  assert.equal(fs.existsSync(backupFile), true, '备份文件必须存在');
  assert.ok(path.resolve(backupFile).startsWith(path.resolve(backupDir) + path.sep), '备份必须在 data/backups 内');
  const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  assert.equal(backup.reason, 'remove-device');
  assert.equal(backup.deviceId, DEV_B);
  assert.equal(Array.isArray(backup.devices), true);
  assert.equal(backup.devices.length, 3, '备份是删除前的整份列表');
  assert.ok(backup.devices.find((row) => row.id === DEV_B).revokedAt > 0, '备份里保留墓碑时间戳');

  // 真实设备文件：墓碑行消失，其它设备与状态不变
  const after = readDevicesFile();
  assert.equal(after.devices.length, 2);
  assert.equal(after.devices.some((row) => row.id === DEV_B), false, '被移除的行不许留在列表里');
  assert.ok(after.devices.find((row) => row.id === DEV_A).ed25519Pub, '别的设备公钥不受影响');
  assert.equal(after.devices.find((row) => row.id === DEV_P).state, 'pending');
});

await test('名额算法不变：active/pending 计数不受撤销行删除影响', () => {
  const counts = store.readDevices().counts;
  assert.equal(counts.active, 1);
  assert.equal(counts.pending, 1);
});

await test('再删同一台：MOBILE_PAIR_NOT_FOUND（幂等安全）', () => {
  const result = store.removeDevice(DEV_B, { now: clock += 1_000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MOBILE_PAIR_NOT_FOUND');
});

await test('空 id：MOBILE_PAIR_NOT_FOUND，不写盘', () => {
  const result = store.removeDevice('   ', { now: clock += 1_000 });
  assert.equal(result.code, 'MOBILE_PAIR_NOT_FOUND');
});

// ── 路由：白名单加 remove、只转发、错误原样回 code/hint ────────────────────
function makeRoute({ enabled = true, service, removeCalls = 0 } = {}) {
  const responses = [];
  const calls = { remove: 0 };
  const gateway = {
    service: service ?? {
      removeDevice: (deviceId) => { calls.remove += 1; return { ok: true, removed: deviceId }; },
    },
    status: () => ({ running: true, lanUrls: [], tailnetUrls: [], onlineDevices: [], identity: null }),
  };
  const handler = createMobileHandler({
    json: (res, status, body) => { responses.push({ status, body }); },
    readBody: async (req) => req.__raw ?? '',
    readQqConfig: () => ({ config: { mobile: { enabled, port: 3199 } } }),
    saveQqConfig: () => ({ ok: true }),
    mobileStore: store,
    mobileGateway: gateway,
    rebuildMobile: async () => ({ ok: true, started: { ok: true, port: 3199 }, warnings: [] }),
    connectTcpFn: async () => true,
    lanAddressesFn: () => [{ address: '192.168.1.5', family: 'IPv4' }],
    pluginLog: () => {},
  });
  const call = async (body) => {
    const req = { method: 'POST', __raw: JSON.stringify(body) };
    await handler(req, {}, new URL('http://127.0.0.1/dsh-genzai-sim-agi/api/mobile'));
    return responses.at(-1);
  };
  return { call, calls, removeCalls };
}

await test('路由：remove 在动作白名单里，转发给 service.removeDevice', async () => {
  const fakeService = {
    removeDevice: (deviceId) => ({ ok: true, removed: deviceId }),
  };
  const h = makeRoute({ service: fakeService });
  const res = await h.call({ action: 'remove', deviceId: DEV_A });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.removed, true);
  assert.equal(res.body.deviceId, DEV_A);
});

await test('路由：service 拒绝时原样回 code/error/hint（active 拒删路径）', async () => {
  const h = makeRoute({
    service: {
      removeDevice: () => ({
        ok: false, code: 'MOBILE_STATE_CONFLICT', status: 409, error: '这台设备还没撤销', hint: '先点「撤销」',
      }),
    },
  });
  const res = await h.call({ action: 'remove', deviceId: DEV_A });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'MOBILE_STATE_CONFLICT');
  assert.equal(res.body.hint, '先点「撤销」');
});

await test('路由：缺 deviceId → 状态冲突；网关关闭 → MOBILE_GATEWAY_OFF 且不调 service', async () => {
  const h = makeRoute();
  const missing = await h.call({ action: 'remove' });
  assert.equal(missing.status, 409);
  assert.equal(missing.body.code, 'MOBILE_STATE_CONFLICT');
  const off = makeRoute({ enabled: false });
  const closed = await off.call({ action: 'remove', deviceId: DEV_A });
  assert.equal(closed.status, 409);
  assert.equal(closed.body.code, 'MOBILE_GATEWAY_OFF');
  assert.equal(off.calls.remove, 0, '网关关闭时不写盘');
});

await test('UI：已撤销行改成「彻底移除」（二次确认），不再写死「已撤销」禁用按钮', () => {
  const ui = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/src-ui/16l-mobile.js'), 'utf8');
  assert.ok(ui.includes('彻底移除'), '缺少「彻底移除」按钮文案');
  assert.ok(ui.includes('post("remove"'), '按钮要调 remove 动作');
  assert.ok(ui.includes('备份'), '文案要讲清「删前自动备份」');
  assert.equal(ui.includes('device.state === "revoked" ? "已撤销" : "撤销"'), false, '旧的禁用「已撤销」按钮应已被替换');
});

// 清理临时目录（只删自己派生的 genzai-* 目录）
try {
  if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`拒绝删除越界目录：${BASE}`);
  fs.rmSync(BASE, { recursive: true, force: true });
} catch (error) {
  console.error(`⚠️ 清理临时目录失败（可手动删）：${BASE}：${error?.message ?? error}`);
}

console.log(`\n${failures === 0 ? '✅' : '❌'} test-mobile-device-remove：${results.length - failures}/${results.length} 通过`);
if (failures) process.exit(1);
