// P41-R3：QQ 交付路由 + 存储层（真 store + 临时角色目录；发送用假 SnowLuma）。
// 不连真实 QQ、不读真实 data/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnerDeliveryRoutes } from '../src/bridge/routes/owner-delivery.js';
import {
  deliveryFilePath, inspectItem, listPending, recordDelivery, recordFailure, findDelivered,
  rateCheck, commitSendTime, recentRecords, readDeliveryState, deliveryRoots,
  flushFailedDeliveries,
} from '../src/owner-delivery-store.js';
import { normalizeDeliveryConfig } from '../src/owner-delivery.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-delivery-route-'));
const charDir = path.join(tmp, 'characters', 'char-test');
const paintRoot = path.join(tmp, 'paint');
const workRoot = path.join(tmp, '_work');
const outsideRoot = path.join(tmp, 'outside');
for (const dir of [charDir, paintRoot, workRoot, outsideRoot, path.join(tmp, 'data')]) fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(path.join(charDir, 'subsystems'), { recursive: true });

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 2)]);
const TEXT = Buffer.from('this is not an image, just text');

const ownerPng = path.join(paintRoot, '小鲸鱼_001.png');
const workDocx = path.join(workRoot, '周报 11月.docx');
const outsidePng = path.join(outsideRoot, '外部图片.png');
const sensitivePng = path.join(paintRoot, 'sk-testtoken1234567890abcdef.png');
const fakePng = path.join(paintRoot, '伪装图片.png');
const externalPng = path.join(outsideRoot, '手选图片.png');
fs.writeFileSync(ownerPng, PNG);
fs.writeFileSync(workDocx, DOCX);
fs.writeFileSync(outsidePng, PNG);
fs.writeFileSync(sensitivePng, PNG);
fs.writeFileSync(fakePng, TEXT);
fs.writeFileSync(externalPng, PNG);

const nowIso = new Date().toISOString();
const commands = {
  version: 1,
  seq: 7,
  items: [
    { id: 'cmd-20261130-0001', target: 'paint', state: 'done', goal: '画一只猫', updatedAt: nowIso, result: { ok: true, summary: '出图', artifacts: [ownerPng] } },
    { id: 'cmd-20261130-0002', target: 'work', state: 'done', goal: '写周报', updatedAt: nowIso, result: { ok: true, summary: '完稿', artifacts: [workDocx] } },
    { id: 'cmd-20261130-0003', target: 'paint', state: 'done', goal: '根外文件', updatedAt: nowIso, result: { ok: true, artifacts: [outsidePng] } },
    { id: 'cmd-20261130-0004', target: 'paint', state: 'done', goal: '敏感名', updatedAt: nowIso, result: { ok: true, artifacts: [sensitivePng] } },
    { id: 'cmd-20261130-0005', target: 'paint', state: 'done', goal: '伪装图', updatedAt: nowIso, result: { ok: true, artifacts: [fakePng] } },
    { id: 'cmd-20261130-0006', target: 'paint', state: 'failed', goal: '失败单', updatedAt: nowIso, result: { error: 'boom', artifacts: [ownerPng] } },
    { id: 'cmd-20261130-0007', target: 'work', state: 'done', goal: '脏数据', updatedAt: nowIso, result: { ok: true, artifacts: ['[object Object]'] } },
  ],
};
fs.writeFileSync(path.join(charDir, 'subsystems', 'commands.json'), JSON.stringify(commands, null, 2));

const cfg = {
  ownerQQ: '10001',
  socialV2: {
    delivery: { enabled: true, maxPer10Min: 10, maxPerHour: 20 },
    tools: { sendFile: true },
  },
  subsystems: { paint: { outputDir: paintRoot } },
};

const calls = [];
let sendImpl = async ({ kind, filePath, name }) => {
  calls.push({ kind, filePath, name });
  return { messageId: `mid-${calls.length}`, via: kind === 'image' ? 'image' : 'file' };
};
const deps = {
  getCfg: () => cfg,
  readBody: async () => deps.__body,
  log: () => {},
  appendActivity: () => {},
  principalFor: (key, token) => (token === 'tok-qq' && key === 'private:10001' ? { id: 'qq', kind: 'qq', key } : null),
  requireCapability: () => ({ ok: true }),
  toolEnabled: () => cfg.socialV2.tools.sendFile !== false,
  currentCharacterDir: () => charDir,
  workspaceRoot: () => tmp,
  listPending, inspectItem, recordDelivery, recordFailure, findDelivered,
  rateCheck, commitSendTime, recentRecords, fetchWebImage: async () => {
    const error = new Error('net');
    error.code = 'DELIVERY_URL_DENIED';
    return { ok: false, code: 'DELIVERY_URL_DENIED', error: '只接受 https' };
  },
  deleteTempFile: () => {},
  sendAttachment: (args) => sendImpl(args),
  isConnectionError: (error) => /ECONNREFUSED|ECONNRESET|fetch failed/i.test(String(error?.message ?? error)),
};
let routes = createOwnerDeliveryRoutes(deps);
deps.__body = {};

function callAgent(body, { token = 'tok-qq', method = 'POST' } = {}) {
  deps.__body = body;
  return new Promise((resolve) => {
    const req = { method, headers: { 'x-agent-token': token } };
    routes.agentDeliver(req, {}, new URL('http://127.0.0.1/api/socialV2/deliver'), (data, status) => resolve({ data, status: status || 200 }));
  });
}
function callConsole(method, body = {}) {
  deps.__body = body;
  return new Promise((resolve) => {
    const req = { method, headers: {} };
    routes.consoleDeliveries(req, {}, new URL('http://127.0.0.1/api/socialV2/deliveries'), (data, status) => resolve({ data, status: status || 200 }));
  });
}

// 1) 列表：只出合法 2 件，其它脏/越界/敏感/伪装被跳过
const list1 = await callAgent({ key: 'private:10001', action: 'list' });
ok(list1.status === 200 && list1.data.ok === true, 'list 成功');
ok(list1.data.count === 2, `list 只列 2 件（实际 ${list1.data.count}）`, JSON.stringify(list1.data.skipped));
ok(list1.data.items.every((item) => !JSON.stringify(item).includes(paintRoot)), '列表不把本机路径给模型');
ok(list1.data.text.includes('小鲸鱼_001.png') && list1.data.text.includes('qq_send_file'), '列表文本含名字与用法');
const skipped = list1.data.skipped || {};
ok(Number(skipped.invalid) >= 3, '越界/敏感/伪装都进 skipped.invalid');
ok(Number(skipped.reasons?.DELIVERY_SENSITIVE) >= 1, '敏感名被计数');
ok(Number(skipped.reasons?.DELIVERY_TYPE_DENIED) >= 1, '伪装图片被计数');
ok(Number(skipped.reasons?.DELIVERY_PATH_DENIED) >= 1, '根外文件被计数');

// 2) 四道锁
const groupTry = await callAgent({ key: 'group:123456', action: 'list' });
ok(groupTry.status === 403 && groupTry.data.code === 'DELIVERY_OWNER_ONLY', '群聊拒绝');
const tokTry = await callAgent({ key: 'private:10001', action: 'list' }, { token: 'bad' });
ok(tokTry.status === 403 && tokTry.data.code === 'DELIVERY_PRINCIPAL', '令牌无效拒绝');
const noOwnerCfg = { ...cfg, ownerQQ: '' };
const savedOwner = cfg.ownerQQ;
cfg.ownerQQ = '';
const noOwner = await callAgent({ key: 'private:10001', action: 'list' });
ok(noOwner.status === 400 && noOwner.data.code === 'DELIVERY_NO_OWNER', '没配 ownerQQ 时拒绝');
cfg.ownerQQ = savedOwner;
cfg.socialV2.delivery.enabled = false;
const disabled = await callAgent({ key: 'private:10001', action: 'list' });
ok(disabled.status === 403 && disabled.data.code === 'DELIVERY_DISABLED', '总闸关闭拒绝');
cfg.socialV2.delivery.enabled = true;
cfg.socialV2.tools.sendFile = false;
const toolOff = await callAgent({ key: 'private:10001', action: 'list' });
ok(toolOff.status === 403 && toolOff.data.code === 'DELIVERY_DISABLED', '工具开关关闭拒绝');
cfg.socialV2.tools.sendFile = true;

// 3) 发送第一件（图片）
const firstItem = list1.data.items[0].item;
const send1 = await callAgent({ key: 'private:10001', action: 'send', item: '1' });
ok(send1.status === 200 && send1.data.ok === true, 'send 第 1 件成功');
ok(calls.length === 1 && calls[0].kind === 'image' && calls[0].filePath === path.resolve(ownerPng), '图片走 image 段', JSON.stringify(calls[0]));
ok(readDeliveryState(charDir).delivered.some((item) => item.itemId === send1.data.item.item), '已发记录落盘');
ok(String(send1.data.messageId || '').length > 0, '返回 messageId');
const dup = await callAgent({ key: 'private:10001', action: 'send', item: firstItem });
ok(dup.status === 409 && dup.data.code === 'DELIVERY_ALREADY_SENT', '重复发送拒绝（提示 resend）');
const badIndex = await callAgent({ key: 'private:10001', action: 'send', item: '99' });
ok(badIndex.status === 400 && badIndex.data.code === 'DELIVERY_ITEM_NOT_FOUND', '编号越界拒绝');
const resend = await callAgent({ key: 'private:10001', action: 'resend', item: firstItem });
ok(resend.status === 200 && calls.length === 2, 'resend 重发成功');
ok(readDeliveryState(charDir).delivered.filter((item) => item.itemId === firstItem).length === 1, '重发不产生重复记录');

// 4) 第二件（文档）走文件上传
const list2 = await callAgent({ key: 'private:10001', action: 'list' });
ok(list2.data.count === 1, '发完后只剩 1 件');
const send2 = await callAgent({ key: 'private:10001', action: 'send', item: '1' });
ok(send2.status === 200 && send2.data.ok === true, 'send 文档成功');
ok(calls.at(-1).kind === 'doc', '文档走文件通道', JSON.stringify(calls.at(-1)));
const docItemId = send2.data.item.item;
// 文件被删后重发 → 可读的 FILE_MISSING（不是崩溃）
fs.unlinkSync(workDocx);
const gone = await callAgent({ key: 'private:10001', action: 'resend', item: docItemId });
ok(gone.status === 400 && gone.data.code === 'DELIVERY_FILE_MISSING', '文件已删时重发拒绝', JSON.stringify(gone.data));

// 5) 限频
cfg.socialV2.delivery.maxPer10Min = 1;
const limited = await callAgent({ key: 'private:10001', action: 'resend', item: firstItem });
ok(limited.status === 429 && limited.data.code === 'DELIVERY_RATE_LIMITED' && limited.data.retryAfterMs > 0, '限频拒绝并给等待时间');
cfg.socialV2.delivery.maxPer10Min = 10;

// 6) 连接失败 → failures；启动补发
fs.writeFileSync(path.join(paintRoot, '新图.png'), PNG);
const commands2 = JSON.parse(fs.readFileSync(path.join(charDir, 'subsystems', 'commands.json'), 'utf8'));
commands2.items.push({ id: 'cmd-20261130-0008', target: 'paint', state: 'done', goal: '连接失败测试', updatedAt: nowIso, result: { artifacts: [path.join(paintRoot, '新图.png')] } });
fs.writeFileSync(path.join(charDir, 'subsystems', 'commands.json'), JSON.stringify(commands2, null, 2));
const beforeFlush = calls.length;
sendImpl = async () => { throw new Error('fetch failed ECONNREFUSED'); };
const failSend = await callAgent({ key: 'private:10001', action: 'send', item: 'cmd-20261130-0008#1' });
ok(failSend.status === 502 && failSend.data.code === 'DELIVERY_QQ_OFFLINE', '连接失败返回 QQ_OFFLINE', JSON.stringify(failSend.data));
ok(Object.keys(readDeliveryState(charDir).failures).some((id) => id === 'cmd-20261130-0008#1'), '失败记录落盘');
sendImpl = async ({ kind, filePath, name }) => { calls.push({ kind, filePath, name }); return { messageId: `mid-${calls.length}`, via: kind === 'image' ? 'image' : 'file' }; };
const flushed = await flushFailedDeliveries({ characterDir: charDir, cfg, workspaceRoot: tmp, send: (record) => sendImpl({ kind: record.kind, filePath: record.path, name: record.name }) });
ok(flushed.ok === true && flushed.sent === 1, '启动补发成功 1 件', JSON.stringify(flushed));
ok(calls.length === beforeFlush + 1, '补发确实调用了发送');

// 7) 控制台
const consoleGet = await callConsole('GET');
ok(consoleGet.data.ok === true && consoleGet.data.enabled === true && consoleGet.data.owner === '10001', '控制台读数');
ok(Array.isArray(consoleGet.data.recent) && consoleGet.data.recent.length >= 2, '控制台有最近发送');
ok(consoleGet.data.limits && consoleGet.data.limits.maxImageBytes > 0, '控制台带限额');
const opSend = await callConsole('POST', { action: 'operator-send', path: externalPng });
ok(opSend.status === 200 && opSend.data.ok === true, '控制台手选文件发送（任意目录）');
const opConfig = path.join(tmp, 'data', 'config.json');
fs.writeFileSync(opConfig, '{}');
const opDenied = await callConsole('POST', { action: 'operator-send', path: opConfig });
ok(opDenied.status === 403 && opDenied.data.code === 'DELIVERY_PATH_DENIED', '控制台也不发配置/凭据');
const opMissing = await callConsole('POST', { action: 'operator-send', path: path.join(tmp, 'nope.png') });
ok(opMissing.status === 400 && opMissing.data.code === 'DELIVERY_FILE_MISSING', '不存在的文件拒绝');

// 8) 网图 / 其它拒绝路径
const web = await callAgent({ key: 'private:10001', action: 'image', url: 'http://example.com/a.png' });
ok(web.status === 400 && web.data.code === 'DELIVERY_URL_DENIED', '网图非 https 拒绝');
cfg.socialV2.delivery.webImageEnabled = false;
const webOff = await callAgent({ key: 'private:10001', action: 'image', url: 'https://example.com/a.png' });
ok(webOff.status === 403 && webOff.data.code === 'DELIVERY_DISABLED', '网图开关关闭拒绝');
cfg.socialV2.delivery.webImageEnabled = true;

// 9) 未知 action / 缺 key / 无角色 / 能力不足
const unknown = await callAgent({ key: 'private:10001', action: 'drop' });
ok(unknown.status === 400 && unknown.data.code === 'DELIVERY_ACTION', '未知 action 拒绝');
const noKey = await callAgent({ action: 'list' });
ok(noKey.status === 400 && noKey.data.code === 'DELIVERY_KEY_REQUIRED', '缺 key 拒绝');
const savedDir = deps.currentCharacterDir;
deps.currentCharacterDir = () => '';
routes = createOwnerDeliveryRoutes(deps);
const noChar = await callAgent({ key: 'private:10001', action: 'list' });
ok(noChar.status === 409 && noChar.data.code === 'DELIVERY_NO_CHARACTER', '没有角色时拒绝');
deps.currentCharacterDir = savedDir;
deps.requireCapability = () => ({ ok: false, status: 403, code: 'SUBSYSTEM_CAPABILITY', error: 'no cap' });
routes = createOwnerDeliveryRoutes(deps);
const noCap = await callAgent({ key: 'private:10001', action: 'list' });
ok(noCap.status === 403 && noCap.data.code === 'SUBSYSTEM_CAPABILITY', '缺少 qq.send 拒绝');
deps.requireCapability = () => ({ ok: true });

// 10) inspectItem 直接测：根外 / 目录 / 敏感
const outsideCheck = inspectItem({ characterDir: charDir, cfg, item: { itemId: 'x#1', path: outsidePng }, workspaceRoot: tmp });
ok(outsideCheck.ok === false && outsideCheck.code === 'DELIVERY_PATH_DENIED', 'inspect 根外拒绝');
const dirCheck = inspectItem({ characterDir: charDir, cfg, item: { itemId: 'x#1', path: paintRoot }, workspaceRoot: tmp });
ok(dirCheck.ok === false && dirCheck.code === 'DELIVERY_FILE_MISSING', '目录当文件拒绝');
const sensitiveCheck = inspectItem({ characterDir: charDir, cfg, item: { itemId: 'x#1', path: sensitivePng }, workspaceRoot: tmp });
ok(sensitiveCheck.ok === false && sensitiveCheck.code === 'DELIVERY_SENSITIVE', '敏感文件名拒绝');

// 11) deliveryRoots 与文件路径
const roots = deliveryRoots({ cfg, workspaceRoot: tmp });
ok(roots.roots.some((root) => path.resolve(root).toLowerCase() === path.resolve(paintRoot).toLowerCase()), 'roots 含画画目录');
ok(roots.roots.some((root) => path.resolve(root).toLowerCase() === path.resolve(workRoot).toLowerCase()), 'roots 含 _work');
ok(deliveryFilePath(charDir).endsWith(path.join('subsystems', 'delivery.json')), '状态文件在 subsystems/');

ok(fs.existsSync(deliveryFilePath(charDir)), 'delivery.json 已生成');
ok(normalizeDeliveryConfig(cfg.socialV2.delivery).enabled === true, '配置归一化可用');

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`\n❌ test-bridge-owner-delivery：${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ test-bridge-owner-delivery 通过');
