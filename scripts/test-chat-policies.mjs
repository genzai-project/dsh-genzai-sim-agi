#!/usr/bin/env node
// @domain config-security,bridge,mobile
/**
 * P74-S6 R17–R19：群聊模式/主人称呼暗号/长期在线批处理/主动开话题调度/手机内围群策略/主人权限与持久化。
 * 纯逻辑 + 临时目录 + 假时钟；不连 QQ/微信/真实 data，不写用户数据，不发任何消息。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as P from '../src/role-runtime/chat-policy.js';
import {
  createChatPolicyRuntime, readChatPolicies, writeChatPolicies, chatPoliciesPath, readChatPolicyState,
} from '../src/conversation/chat-policy-runtime.js';
import { createChatPolicyRoutes } from '../src/bridge/routes/chat-policies.js';
import { createMobileGroupsService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-groups.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createMockHelper } from './fixtures/wechat/mock-helper.mjs';
import { createWechatToolService } from '../src/bridge/wechat/tool-service.js';
import { createWechatRuntime } from '../src/bridge/wechat/runtime.js';
import { createChatRuntime } from '../src/conversation/runtime.js';

let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `（${extra}）` : ''}`); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };

const tmpDirs = [];
const helpers = [];
function tmpDir(tag = 'chat-policies') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-${tag}-`));
  tmpDirs.push(d);
  return d;
}
function cleanup() {
  for (const h of helpers) { try { void h.stop(); } catch {} }
  for (const d of tmpDirs) {
    try { if (path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}
process.on('exit', cleanup);

// ── 1. key 解析（含 account/角色由文件隔离；私聊不是群策略）────────────────────────────────
eq(P.qqGroupPolicyKey('123456'), 'group:123456', 'QQ 群 key 沿用稳定会话 key');
eq(P.wechatGroupPolicyKey('wxid_bot', '9988@chatroom'), 'wechat:wxid_bot:group:9988@chatroom', '微信群 key 含 account');
eq(P.mobileGroupPolicyKey('room-home'), 'mobile:group:room-home', '手机群 key');
eq(P.parsePolicyKey('group:123456').platform, 'qq', 'parse qq');
eq(P.parsePolicyKey('wechat:wxid_bot:group:9988@chatroom').account, 'wxid_bot', 'parse wechat account');
eq(P.parsePolicyKey('mobile:group:room-home').roomId, 'room-home', 'parse mobile');
eq(P.parsePolicyKey('private:123456'), null, '私聊不是群策略');
eq(P.parsePolicyKey('wechat:wxid:private:owner'), null, '微信私聊/管理员私聊不属于群策略');
eq(P.parsePolicyKey('consoles:abc'), null, '控制台不是群策略');
eq(P.qqGroupPolicyKey(''), '', '空群号拒绝');
eq(P.mobileGroupPolicyKey('bad room'), '', '非法房间 id 拒绝');

// ── 2. 默认/校验/重复/上限 ────────────────────────────────────────────────────────────────
const def = P.birthChatPolicy(0);
eq(def.mode, 'called', '默认 called');
eq(def.aliases, [], '默认不设称呼（不凭名字/猜测）');
eq(def.codewords, [], '默认暗号空');
eq(def.online.windowMs, 45000, '默认在线窗口 45s（30–60s 内）');
eq(def.proactive.enabled, false, '主动开话题默认关');
eq(def.proactive.windows, [], '主动默认无时段');
ok(def.online.afterMessages >= 1, '默认批量条数阈值存在');
eq(P.normalizeChatPolicy({ mode: 'bogus', aliases: ['', '  ', 'a', '小鲸鱼', '小鲸鱼'], online: { windowMs: 99999999 } }).mode, 'called', '损坏/非法 mode 安全默认 called');
eq(P.normalizeChatPolicy({ aliases: ['a', '', '@小 鲸 鱼', 'x'.repeat(99)], codewords: [null, '芝麻开门'] }).aliases, ['小 鲸 鱼'], '宽松归一丢弃短/空/重复/超长称呼');
eq(P.normalizeChatPolicy(null).mode, 'called', 'null → 默认');
eq(P.normalizeChatPolicy({ mode: 'online' }).mode, 'online', '合法 online 保留');

const good = P.validateChatPolicyPatch({
  mode: 'online', aliases: ['小鲸鱼', 'DS'], codewords: ['芝麻开门'],
  online: { windowMs: 30000, afterMessages: 5, cooldownMs: 10000, dailyMax: 20 },
  proactive: { enabled: true, windows: [{ start: '09:00', end: '11:30' }, { start: '20:00', end: '22:00' }], dailyMax: 2, cooldownMs: 600000 },
}, null, { now: 1000, updatedBy: 'owner' });
ok(good.ok, '合法策略严格校验通过', JSON.stringify(good.errors));
eq(good.policy.updatedBy, 'owner', '记录 updatedBy');
eq(good.policy.updatedAt, 1000, '记录 updatedAt');
const badCases = [
  [{ mode: 'auto' }, 'POLICY_MODE_INVALID'],
  [{ aliases: '小鲸鱼' }, 'POLICY_FIELD_TYPE'],
  [{ aliases: [''] }, 'POLICY_TOKEN_TOO_SHORT'],
  [{ aliases: ['小鲸鱼', '小 鲸 鱼'] }, 'POLICY_DUPLICATE_TOKEN'],
  [{ aliases: ['小鲸鱼'], codewords: ['小鲸鱼'] }, 'POLICY_DUPLICATE_TOKEN'],
  [{ aliases: ['x'.repeat(33)] }, 'POLICY_TOKEN_TOO_LONG'],
  [{ online: { windowMs: 1000 } }, 'POLICY_RANGE'],
  [{ online: { windowMs: 900000 } }, 'POLICY_RANGE'],
  [{ online: { afterMessages: 0 } }, 'POLICY_RANGE'],
  [{ online: { afterMessages: 100000 } }, 'POLICY_RANGE'],
  [{ online: { dailyMax: 0 } }, 'POLICY_RANGE'],
  [{ online: { nope: 1 } }, 'POLICY_UNKNOWN_FIELD'],
  [{ proactive: { enabled: true, windows: [] } }, 'POLICY_WINDOWS_REQUIRED'],
  [{ proactive: { enabled: true, windows: [{ start: '25:00', end: '26:00' }] } }, 'POLICY_WINDOW_INVALID'],
  [{ proactive: { windows: [{ start: '11:00', end: '09:00' }], enabled: false } }, 'POLICY_WINDOW_INVALID'],
  [{ proactive: { windows: [{ start: '09:00', end: '11:00' }, { start: '10:30', end: '12:00' }] } }, 'POLICY_OVERLAP_WINDOW'],
  [{ proactive: { windows: [{ start: '09:00', end: '11:00' }, { start: '09:00', end: '11:00' }] } }, 'POLICY_DUPLICATE_WINDOW'],
  [{ proactive: { dailyMax: 0 } }, 'POLICY_RANGE'],
  [{ proactive: { dailyMax: 999 } }, 'POLICY_RANGE'],
  [{ proactive: { windows: Array.from({ length: 9 }, (_, i) => ({ start: `${String(i * 2).padStart(2, '0')}:00`, end: `${String(i * 2 + 1).padStart(2, '0')}:00` })) } }, 'POLICY_TOO_MANY'],
  [{ bogus: 1 }, 'POLICY_UNKNOWN_FIELD'],
];
for (const [patch, code] of badCases) {
  const r = P.validateChatPolicyPatch(patch, null, { now: 5 });
  ok(!r.ok && r.code === code, `严格校验拒绝：${code}`, `${r.code} ${JSON.stringify(r.errors)}`);
}
const partial = P.validateChatPolicyPatch({ mode: 'online' }, good.policy, { now: 2000 });
ok(partial.ok && partial.policy.aliases.length === 2 && partial.policy.online.windowMs === 30000 && partial.policy.mode === 'online', '局部更新保留其它字段');
ok(!P.validateChatPolicyPatch(null).ok, '非对象补丁拒绝');

// ── 3. 归一与边界匹配 ────────────────────────────────────────────────────────────────────
eq(P.normalizeMatchText(' ＤＳ  小鲸鱼\u200b '), 'ds小鲸鱼', '归一：NFKC/空白/零宽/大小写');
const pol = { ...def, mode: 'online', aliases: ['小鲸鱼', 'DS'], codewords: ['芝麻开门', 'OpenSesame'] };
ok(P.matchPolicyMessage(pol, { text: '小 鲸 鱼 在吗' }).immediate, '称呼可跨空白匹配');
ok(P.matchPolicyMessage(pol, { text: '小鲸鱼在吗' }).reason === 'mention_alias', '中文称呼可接续正文');
ok(P.matchPolicyMessage(pol, { text: 'ds 出来' }).reason === 'mention_alias', 'ASCII 称呼大小写不敏感+词边界');
ok(!P.matchPolicyMessage(pol, { text: 'words and ads' }).immediate, 'ASCII 不误命中子串 words/ads');
ok(!P.matchPolicyMessage(pol, { text: 'BDSM' }).immediate, 'ASCII 不误命中 BDSM');
ok(P.matchPolicyMessage(pol, { text: '打开 芝麻 开门 吧' }).reason === 'mention_codeword', '暗号可跨空白');
ok(P.matchPolicyMessage(pol, { text: 'opensesame!' }).reason === 'mention_codeword', '暗号全半角/大小写归一');
ok(P.matchPolicyMessage(pol, { text: '芝麻开门啦' }).reason === 'mention_codeword', '中文暗号接续正文');
ok(P.matchPolicyMessage(pol, { text: 'opensesamex' }).immediate === false, 'ASCII 暗号不误命中后缀');
eq(P.matchPolicyMessage(def, { text: '小鲸鱼在吗' }).immediate, false, '没设称呼/暗号不凭名字醒（默认 called 空规则）');
eq(P.matchPolicyMessage(pol, { text: '', atMe: true }).reason, 'mention_at', '@ 立即');
eq(P.matchPolicyMessage(pol, { text: '', quotedMe: true }).reason, 'mention_quote', '引用立即');
eq(P.findPolicyTokenMatch('', ['小鲸鱼']).matched, false, '空文本不命中');
ok(!P.findPolicyTokenMatch('芝麻开门', ['']).matched, '空规则永不命中');
ok(!P.findPolicyTokenMatch('xx', ['x']).matched, '单字规则不参与匹配（避免子串误命中）');

// ── 4. 存储：原子写/写前备份/损坏默认/删除 ────────────────────────────────────────────────
const charDir = tmpDir();
const rt = createChatPolicyRuntime({ now: () => 5000, log: () => {} });
eq(rt.getPolicy(charDir, 'group:100').configured, false, '未配置 → configured:false（适配器回退旧触发/默认 called）');
const keyQ = P.qqGroupPolicyKey('100');
const s1 = rt.setPolicy(charDir, keyQ, { mode: 'called', aliases: ['小鲸鱼'] });
ok(s1.ok && s1.policy.aliases[0] === '小鲸鱼', '主人设置 called 称呼');
ok(fs.existsSync(chatPoliciesPath(charDir)), '策略落到 <角色>/subsystems/chat-policies.json');
const s2 = rt.setPolicy(charDir, keyQ, { mode: 'online', codewords: ['芝麻开门'] });
ok(s2.ok && s2.backup && fs.existsSync(s2.backup), '再次写入写前备份旧文件');
const saved = readChatPolicies(charDir);
eq(saved.doc.policies[keyQ].mode, 'online', '持久化读到更新后的策略');
eq(saved.doc.policies[keyQ].aliases, ['小鲸鱼'], '局部更新保留原称呼');
eq(rt.listPolicies(charDir).count, 1, 'list 返回一条');
// 损坏：读到安全默认，不抛；再写入前备份损坏原文
fs.writeFileSync(chatPoliciesPath(charDir), '{broken json', 'utf8');
const corruptRead = rt.getPolicy(charDir, keyQ);
ok(corruptRead.ok && corruptRead.configured === false && corruptRead.corrupt === true, '损坏文件 → 安全默认 called/空规则');
const s3 = rt.setPolicy(charDir, P.mobileGroupPolicyKey('room-home'), { mode: 'called' });
ok(s3.ok && s3.backup && fs.existsSync(s3.backup), '覆盖损坏文件前备份原文');
ok(fs.readFileSync(s3.backup, 'utf8').includes('broken'), '损坏原文进备份');
eq(rt.getPolicy(charDir, P.mobileGroupPolicyKey('room-home')).policy.mode, 'called', '覆盖后恢复可读');
ok(!rt.setPolicy(charDir, 'private:1', { mode: 'called' }).ok, '非群 key 不能写');
ok(!rt.setPolicy(charDir, keyQ, { mode: 'nope' }).ok, '非法策略不能写');
eq(rt.getPolicy(charDir, keyQ).configured, false, '非法写入不改旧文件');
const del = rt.deletePolicy(charDir, P.mobileGroupPolicyKey('room-home'));
ok(del.ok && del.removed, 'delete 删除策略');
eq(rt.getPolicy(charDir, P.mobileGroupPolicyKey('room-home')).configured, false, '删除后回到未配置回退');
ok(!fs.readdirSync(path.join(charDir, 'subsystems')).some((n) => n.endsWith('.tmp')), '无临时文件残留');

// ── 5. 主人 HTTP 权限：x-agent-token 403；仅 console 可读写 ─────────────────────────────────
const routeCharDir = tmpDir();
const routes = createChatPolicyRoutes({
  readBody: async (req) => req.body || {},
  readCurrentCharacter: () => ({ id: 'alice', dir: routeCharDir }),
  currentCharacterDir: () => routeCharDir,
  now: () => 7000,
});
function callRoute(handler, { method = 'GET', body = null, headers = {}, query = '' } = {}) {
  return new Promise((resolve) => {
    const sent = [];
    const sendJson = (obj, status = 200) => { sent.push({ obj, status }); resolve(sent[0]); };
    const req = { method, headers, body };
    const url = new URL(`http://x/api/chat-policies${query}`);
    Promise.resolve(handler(req, {}, url, sendJson)).catch((e) => resolve({ obj: { thrown: String(e) }, status: 500 }));
  });
}
let r = await callRoute(routes.action, { method: 'POST', headers: { 'x-agent-token': 'agent-token' }, body: { action: 'set', key: 'group:777', policy: { mode: 'online' } } });
eq(r.status, 403, '角色/普通会话 token 写策略 403');
eq(r.obj.code, 'CONSOLE_ONLY', '角色写拒绝码');
r = await callRoute(routes.status, { headers: { 'x-agent-token': 'agent-token' } });
eq(r.status, 403, '角色 token 读 owner 列表 403（owner API 不裸露给 agent）');
eq(routes.runtime.getPolicy(routeCharDir, 'group:777').configured, false, 'agent 请求未改盘');
r = await callRoute(routes.action, { method: 'POST', body: { action: 'set', key: 'group:777', policy: { mode: 'online', aliases: ['DS'], codewords: ['芝麻开门'], online: { windowMs: 30000, afterMessages: 5 } } } });
ok(r.obj.ok === true && r.obj.policy.mode === 'online', '主人 console 设置成功');
r = await callRoute(routes.status, { query: '?key=group:777' });
ok(r.obj.ok && r.obj.configured && r.obj.policy.aliases[0] === 'DS', '主人 GET 单条');
r = await callRoute(routes.status, {});
ok(r.obj.ok && r.obj.count === 1 && r.obj.policies[0].key === 'group:777', '主人 GET 列表（S8 稳定契约）');
r = await callRoute(routes.action, { method: 'POST', body: { action: 'set', key: 'group:777', policy: { online: { windowMs: 1 } } } });
eq(r.status, 400, '非法写入 400');
eq(r.obj.code, 'POLICY_RANGE', '非法写入带错误码');
r = await callRoute(routes.action, { method: 'POST', body: { action: 'delete', key: 'group:777' } });
ok(r.obj.ok && r.obj.removed === true, '主人删除策略');
r = await callRoute(routes.action, { method: 'POST', body: { action: 'set', key: 'private:1', policy: {} } });
eq(r.status, 400, '私聊 key 被拒');

// ── 6. 手机加密 actionHandler：逐角色群策略（主人控制面）─────────────────────────────────────
const mobileData = tmpDir('mobile-data');
const aliceDir = path.join(mobileData, 'characters', 'alice');
const bobDir = path.join(mobileData, 'characters', 'bob');
fs.mkdirSync(aliceDir, { recursive: true }); fs.mkdirSync(bobDir, { recursive: true });
const mobileGroups = createMobileGroupsService({
  dataRoot: mobileData,
  listCharacters: () => [{ id: 'alice', name: '爱丽丝', dir: aliceDir }, { id: 'bob', name: '鲍勃', dir: bobDir }],
  now: () => 12345,
});
const created = await mobileGroups.mobileAction({ action: 'group.create', payload: { name: '小屋', members: ['alice', 'bob'] } });
ok(created.ok, '手机建群');
const roomId = created.payload.room.id;
let m = await mobileGroups.mobileAction({ action: 'group.policy-set', payload: { roomId, characterId: 'alice', policy: { mode: 'online', aliases: ['小鲸'], codewords: ['回家'], online: { windowMs: 30000, afterMessages: 4 } } } });
ok(m.ok && m.payload.key === `mobile:group:${roomId}`, '手机 owner 设置 alice 的群策略');
ok(fs.existsSync(chatPoliciesPath(aliceDir)) && !fs.existsSync(chatPoliciesPath(bobDir)), '策略写到 alice 角色目录，不串 bob');
m = await mobileGroups.mobileAction({ action: 'group.policy-get', payload: { roomId, characterId: 'alice' } });
ok(m.ok && m.payload.configured && m.payload.policy.mode === 'online', '手机读回策略');
m = await mobileGroups.mobileAction({ action: 'group.policy-list', payload: { roomId } });
ok(m.ok && m.payload.members.length === 2 && m.payload.members.find((x) => x.characterId === 'alice').configured === true && m.payload.members.find((x) => x.characterId === 'bob').configured === false, '手机列出逐角色策略');
m = await mobileGroups.mobileAction({ action: 'group.policy-set', payload: { roomId, characterId: 'alice', policy: { online: { windowMs: 1 } } } });
ok(!m.ok && m.code === 'POLICY_RANGE', '手机非法策略被拒');
m = await mobileGroups.mobileAction({ action: 'group.policy-set', payload: { roomId, characterId: 'outsider', policy: { mode: 'called' } } });
ok(!m.ok, '非群成员不能设置策略');

// ── 7. 旧配置迁移提案（只读派生，不直接改旧 config）────────────────────────────────────────
const wm = P.migrateLegacyChatPolicy('wechat', { group: { names: ['小鲸鱼'], aliases: ['鲸'], requireAt: true, freeChat: { enabled: false } } }, { now: 10 });
ok(wm.ok && wm.policy.mode === 'called' && wm.policy.aliases.includes('小鲸鱼'), '微信旧 names/aliases 迁移为称呼、默认 called');
const wm2 = P.migrateLegacyChatPolicy('wechat', { group: { names: ['小鲸鱼', '小鲸鱼'], requireAt: false, freeChat: { enabled: true } } }, { now: 10 });
ok(wm2.ok && wm2.policy.mode === 'online' && wm2.warnings.length >= 1, '微信旧 freeChat/requireAt=false → online 提案（旧概率不再另开）');
const qm = P.migrateLegacyChatPolicy('qq', { selfNickname: '小鲸鱼', triggers: { keywords: ['DS', '芝麻开门'], probability: 0.05, question: true } }, { now: 10 });
ok(qm.ok && qm.policy.mode === 'called' && qm.policy.codewords.includes('DS') && qm.warnings.some((w) => w.includes('probability')), 'QQ 旧关键词→暗号提案，概率/提问不迁移并警告');
const qm2 = P.migrateLegacyChatPolicy('qq', { triggers: { anyMessage: true } }, { now: 10 });
ok(qm2.ok && qm2.policy.mode === 'online', 'QQ 旧 anyMessage → online 提案');
ok(!P.migrateLegacyChatPolicy('bogus', {}).ok, '未知平台迁移提案拒绝');

// ── 8. called/online 判定（纯状态推进）────────────────────────────────────────────────────
const calledPol = P.validateChatPolicyPatch({ mode: 'called', aliases: ['小鲸鱼'], codewords: ['芝麻开门'] }, null, { now: 0 }).policy;
const T0 = Date.UTC(2026, 11, 19, 2, 0, 0); // 上海 10:00
let st = P.birthGroupPolicyState();
let d = P.applyPolicyMessage({ policy: calledPol, state: st, input: { text: '今天天气不错' }, at: T0, timeZone: 'Asia/Shanghai' });
ok(!d.wake && d.immediate === false, 'called 普通消息不唤醒');
eq(d.state.online.pendingCount, 0, 'called 普通消息不累计在线批次');
d = P.applyPolicyMessage({ policy: calledPol, state: d.state, input: { text: '小鲸鱼在吗' }, at: T0 + 1000 });
ok(d.wake && d.immediate && d.reason === 'mention_alias', 'called 称呼立即醒');
d = P.applyPolicyMessage({ policy: calledPol, state: d.state, input: { text: '芝麻 开门' }, at: T0 + 2000 });
ok(d.wake && d.immediate && d.reason === 'mention_codeword', 'called 暗号立即醒');
d = P.applyPolicyMessage({ policy: calledPol, state: d.state, input: { text: '', atMe: true }, at: T0 + 3000 });
eq(d.reason, 'mention_at', 'called @ 立即醒');
d = P.applyPolicyMessage({ policy: calledPol, state: d.state, input: { text: '', quotedMe: true }, at: T0 + 4000 });
eq(d.reason, 'mention_quote', 'called 引用立即醒');

const onlinePol = P.validateChatPolicyPatch({ mode: 'online', aliases: ['小鲸鱼'], codewords: ['芝麻开门'], online: { windowMs: 30000, afterMessages: 5, cooldownMs: 10000, dailyMax: 3 } }, null, { now: 0 }).policy;
st = P.birthGroupPolicyState();
let woke = 0; let last = null;
for (let i = 0; i < 4; i += 1) {
  d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: `普通消息${i}` }, at: T0 + i * 1000, timeZone: 'Asia/Shanghai' });
  if (d.wake) { woke += 1; last = d; }
  st = d.state;
}
eq(woke, 0, 'online 4 条（阈值 5）不逐条唤醒');
eq(st.online.pendingCount, 4, 'online 普通消息累计入待批');
d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: '普通消息4' }, at: T0 + 4000 });
ok(d.wake && !d.immediate && d.reason === 'online_batch', 'online 第 5 条触发一次批量唤醒');
eq(d.state.online.pendingCount, 0, '批量唤醒后清待批');
eq(d.state.online.dailyCount, 1, '批量唤醒计一次每日额度');
st = d.state;
// 窗口到期：2 条后等 30s
d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: 'a' }, at: T0 + 100000 });
st = d.state;
d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: 'b' }, at: T0 + 101000 });
st = d.state;
ok(!d.wake, '窗口未到不唤醒');
// 冷却中（距上次 4000+10000=14000 < 100000? 上次 T0+4000，现在 100000，冷却已过）→ 先测冷却
let tCool = T0 + 4000 + 30000; // 冷却已过会到期？已有 pending 在第 100000 才来，先重建
st = P.birthGroupPolicyState();
d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: 'x' }, at: T0 });
st = d.state;
d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: 'y' }, at: T0 + 30000 });
ok(d.wake && d.reason === 'online_batch', 'online 窗口到期（30s）触发批次');
st = d.state;
// 冷却内：批量窗口到点也要等冷却
d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: 'z' }, at: T0 + 31000 });
ok(!d.wake && d.limited === 'cooldown', '冷却中不唤醒');
st = d.state;
let tick = P.evaluatePolicyTick({ policy: onlinePol, state: st, at: T0 + 32000 });
ok(!tick.wake && tick.limited === 'wait', 'tick 窗口未到不唤醒');
const coolState = { ...st, online: { ...st.online, pendingCount: 5, firstPendingAt: T0 + 31000, lastPendingAt: T0 + 32000, lastWakeAt: T0 + 30000 } };
tick = P.evaluatePolicyTick({ policy: onlinePol, state: coolState, at: T0 + 32000 });
ok(!tick.wake && tick.limited === 'cooldown', 'tick 冷却中不唤醒（条数已到也等冷却）');
tick = P.evaluatePolicyTick({ policy: onlinePol, state: st, at: T0 + 70000 });
ok(tick.wake && tick.reason === 'online_batch', '冷却结束 tick 到期批量唤醒一次');
st = tick.state;
// 每日额度：dailyMax=3，当前 2 次
d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: '1' }, at: T0 + 200000 });
st = d.state;
tick = P.evaluatePolicyTick({ policy: onlinePol, state: st, at: T0 + 260000 });
ok(tick.wake, '第 3 次额度内唤醒');
st = tick.state;
d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: '2' }, at: T0 + 300000 });
st = d.state;
tick = P.evaluatePolicyTick({ policy: onlinePol, state: st, at: T0 + 400000 });
ok(!tick.wake && tick.limited === 'daily', '每日额度用尽后在线批次不唤醒');
ok(P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: '小鲸鱼' }, at: T0 + 410000 }).wake, '额度用尽时 @/称呼/暗号仍立即醒');
// 跨本地日重置额度
tick = P.evaluatePolicyTick({ policy: onlinePol, state: st, at: T0 + 24 * 3600 * 1000 });
ok(tick.wake && tick.reason === 'online_batch', '跨本地日在线额度重置并可唤醒');
// 睡眠/忙不唤醒，pending 保留
st = P.birthGroupPolicyState();
d = P.applyPolicyMessage({ policy: onlinePol, state: st, input: { text: '晚安' }, at: T0, sleeping: true });
ok(!d.wake && d.limited === 'sleeping' && d.state.online.pendingCount === 1, '睡眠只累计不唤醒');
tick = P.evaluatePolicyTick({ policy: onlinePol, state: d.state, at: T0 + 31000, sleeping: true });
ok(!tick.wake && tick.state.online.pendingCount === 1, '睡眠中 tick 不唤醒且不丢 pending');
tick = P.evaluatePolicyTick({ policy: onlinePol, state: tick.state, at: T0 + 32000, sleeping: false, busy: true });
ok(!tick.wake && tick.limited === 'busy', '忙（in-flight）不重复唤醒');
tick = P.evaluatePolicyTick({ policy: onlinePol, state: tick.state, at: T0 + 33000, sleeping: false, busy: false });
ok(tick.wake && tick.reason === 'online_batch', '醒后/空闲恢复按策略批量一次');

// ── 9. 主动开话题调度（纯）──────────────────────────────────────────────────────────────────
const proPol = P.validateChatPolicyPatch({
  mode: 'called', proactive: { enabled: true, windows: [{ start: '09:00', end: '11:00' }, { start: '20:00', end: '21:00' }], dailyMax: 2, cooldownMs: 1800000 },
}, null, { now: 0 }).policy;
const at = (h, m = 0) => Date.UTC(2026, 11, 19, h - 8, m, 0); // 上海本地 h:m
st = P.birthGroupPolicyState();
let pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(8, 59) });
ok(!pr.due && pr.limited === 'outside', '时段外不触发');
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 0), sleeping: true });
ok(!pr.due && pr.limited === 'sleeping', '睡眠不触发主动');
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 0), quiet: true });
ok(!pr.due && pr.limited === 'quiet', '安静不触发主动');
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 0), frozen: true });
ok(!pr.due && pr.limited === 'frozen', '总闸冻结不触发主动');
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 0), budgetOk: false });
ok(!pr.due && pr.limited === 'budget', '预算不足不触发主动');
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 0), busy: true });
ok(!pr.due && pr.limited === 'busy', '会话忙/等待不触发主动');
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 0) });
ok(pr.due && pr.reason === 'proactive' && pr.eventId === 'proactive:group:1:2026-12-19:1' && pr.count === 1, '窗口内产生候选事件（含幂等 eventId）');
st = pr.state;
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 1) });
ok(!pr.due && pr.resume && pr.eventId === 'proactive:group:1:2026-12-19:1', '未确认前重启/下一拍不重复计次，同一 eventId 续投');
st = P.ackProactive(st, 'proactive:group:1:2026-12-19:1');
ok(!st.proactive.pendingEventId && st.proactive.count === 1, '确认后清 pending，尝试次数保留（她不说也算一次）');
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 10) });
ok(!pr.due && pr.limited === 'cooldown', '冷却内不触发第二次');
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 31) });
ok(pr.due && pr.count === 2 && pr.eventId.endsWith(':2'), '冷却后同一窗口可再触发一次');
st = P.ackProactive(pr.state, pr.eventId);
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(10, 59) });
ok(!pr.due && pr.limited === 'daily', '达到每日上限后不再触发');
pr = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(20, 5) });
ok(!pr.due && pr.limited === 'daily', '另一窗口也受每日总次数上限');
const nextDay = P.evaluateProactive({ policy: proPol, key: 'group:1', state: st, at: at(9, 0) + 24 * 3600 * 1000 });
ok(nextDay.due && nextDay.count === 1, '本地日切换后每日次数重置');
// 关闭/未设时段/跨午夜拒绝
const offPro = P.validateChatPolicyPatch({ proactive: { enabled: false, windows: [{ start: '09:00', end: '10:00' }] } }, null, { now: 0 }).policy;
ok(!P.evaluateProactive({ policy: offPro, key: 'group:1', state: st, at: at(9, 30) }).due, '主动开关默认关/关闭时不触发');
ok(!P.evaluateProactive({ policy: P.birthChatPolicy(0), key: 'group:1', state: st, at: at(9, 30) }).due, '默认策略不触发主动');
eq(P.localMinuteOfDay(at(9, 30), 'Asia/Shanghai'), 570, '角色时区本地分钟');
eq(P.localDayKey(Date.UTC(2026, 11, 19, 16, 30), 'UTC'), '2026-12-19', 'UTC 本地日');
eq(P.localDayKey(Date.UTC(2026, 11, 19, 16, 30), 'Asia/Shanghai'), '2026-12-20', '按角色时区跨本地日');

// ── 10. 运行时落盘：入站/定时/主动重启持久；未配置回退 ─────────────────────────────────────
let nowMs = T0;
const rtDir = tmpDir();
const crt = createChatPolicyRuntime({ now: () => nowMs, log: () => {} });
// 未配置：processInbound → configured:false（适配器保留旧触发）
let ri = crt.processInbound({ platform: 'qq', charDir: rtDir, key: 'group:555', text: '小鲸鱼', at: nowMs });
eq(ri.configured, false, '未配置策略返回 configured:false（旧触发兼容回退）');
ok(crt.setPolicy(rtDir, 'group:555', { mode: 'online', aliases: ['小鲸鱼'], online: { windowMs: 30000, afterMessages: 10, cooldownMs: 0 } }).ok, '设置群 555 online');
ri = crt.processInbound({ platform: 'qq', charDir: rtDir, key: 'group:555', text: '随便聊聊', at: nowMs });
ok(ri.configured && !ri.wake && ri.state.online.pendingCount === 1, 'online 入站累计');
nowMs += 30000;
const wakes = [];
const tr = await crt.tick({ platform: 'qq', charDir: rtDir, keys: ['group:555'], at: nowMs, onWake: (w) => { wakes.push(w); return true; } });
ok(tr.woke.length === 1 && tr.woke[0].reason === 'online_batch', '定时拍把到期批次交一次唤醒');
eq(wakes.length, 1, 'onWake 调用一次');
eq((await crt.tick({ platform: 'qq', charDir: rtDir, keys: ['group:555'], at: nowMs + 1000, onWake: (w) => { wakes.push(w); return true; } })).woke.length, 0, '无新消息不重复唤醒');
// 入站触发即时 @（skip busy）
ri = crt.processInbound({ platform: 'qq', charDir: rtDir, key: 'group:555', text: '@她', atMe: true, at: nowMs + 2000 });
ok(ri.wake && ri.immediate && ri.reason === 'mention_at', 'runtime 入站即时 @');
// 状态落盘可读
const stFile = readChatPolicyState(rtDir, 'qq');
ok(stFile.data.groups['group:555'] && stFile.data.groups['group:555'].online.dailyCount >= 1, '运行态按平台落盘（日计数/待批）');
// 重启（新 runtime 实例读同一目录）无重复
const crt2 = createChatPolicyRuntime({ now: () => nowMs + 5000, log: () => {} });
eq((await crt2.tick({ platform: 'qq', charDir: rtDir, keys: ['group:555'], at: nowMs + 5000, onWake: () => { throw new Error('不应重复唤醒'); } })).woke.length, 0, '重启后不重复批次');

// 主动：runtime tick → onWake 入队；重启用同一 eventId 续投；确认后不重复
const rtDir2 = tmpDir();
crt2.setPolicy(rtDir2, 'group:666', { mode: 'called', proactive: { enabled: true, windows: [{ start: '09:00', end: '11:00' }], dailyMax: 1, cooldownMs: 60000 } });
const proWakes = [];
const tPro = at(9, 5);
let pTick = await crt2.tick({ platform: 'qq', charDir: rtDir2, keys: ['group:666'], at: tPro, onWake: (w) => { proWakes.push(w); return true; } });
ok(pTick.woke.length === 1 && pTick.woke[0].reason === 'proactive' && pTick.woke[0].eventId, '主动候选事件交给 onWake');
ok(proWakes[0].reason === 'proactive' && proWakes[0].eventId.startsWith('proactive:group:666:'), '候选事件明确 reason/eventId（不生成内容）');
await crt2.tick({ platform: 'qq', charDir: rtDir2, keys: ['group:666'], at: tPro + 1000, onWake: (w) => { throw new Error('不应重复'); } });
pTick = await crt2.tick({ platform: 'qq', charDir: rtDir2, keys: ['group:666'], at: tPro + 2000, sleeping: true, onWake: (w) => { throw new Error('睡眠不应唤醒'); } });
eq(pTick.woke.length, 0, '睡眠 tick 不产生主动唤醒');
pTick = await crt2.tick({ platform: 'qq', charDir: rtDir2, keys: ['group:666'], at: tPro + 3600000, onWake: (w) => { throw new Error('额度已满不应重复'); } });
eq(pTick.woke.length, 0, '每日上限后不重复主动唤醒');
// onWake 失败不扣次数/不丢待批（rollback）
const rtDir3 = tmpDir();
crt2.setPolicy(rtDir3, 'group:667', { mode: 'online', online: { windowMs: 5000, afterMessages: 1, cooldownMs: 0 } });
crt2.processInbound({ platform: 'qq', charDir: rtDir3, key: 'group:667', text: 'hi', at: at(12, 0), sleeping: true });
pTick = await crt2.tick({ platform: 'qq', charDir: rtDir3, keys: ['group:667'], at: at(12, 1), onWake: () => false });
eq(pTick.woke.length, 0, 'onWake 未受理不算唤醒');
const stAfterFail = crt2.getState(rtDir3, 'qq').data.groups['group:667'];
ok(stAfterFail.online.pendingCount === 1 && stAfterFail.online.dailyCount === 0, 'onWake 失败回滚 pending/额度');
pTick = await crt2.tick({ platform: 'qq', charDir: rtDir3, keys: ['group:667'], at: at(12, 2), onWake: () => true });
eq(pTick.woke.length, 1, '重试时成功交付一次');

// ── 10a. P75-R4 / D5-BP74-03：异步 onWake（reject / resolve(false) / 同步 throw / 成功异步）不误扣次 ──
{
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // online 批次：异步失败/同步 throw 都不确认；只有异步 resolve(true) 才确认一次
  const rtAsync = tmpDir('policy-async-online');
  const crtA = createChatPolicyRuntime({ now: () => at(12, 0), log: () => {} });
  ok(crtA.setPolicy(rtAsync, 'group:701', { mode: 'online', online: { windowMs: 5000, afterMessages: 1, cooldownMs: 0 } }).ok, '异步用例：设置 group:701 online');
  crtA.processInbound({ platform: 'qq', charDir: rtAsync, key: 'group:701', text: 'hi', at: at(12, 0), sleeping: true });
  const callsA = [];
  let rA = await crtA.tick({ platform: 'qq', charDir: rtAsync, keys: ['group:701'], at: at(12, 1), onWake: async (w) => { callsA.push(w); await delay(10); return false; } });
  eq(rA.woke.length, 0, 'async onWake resolve(false)：不算受理');
  eq(callsA.length, 1, 'async onWake resolve(false)：调用过一次');
  let stA = crtA.getState(rtAsync, 'qq').data.groups['group:701'];
  ok(stA.online.pendingCount === 1 && stA.online.dailyCount === 0, 'async onWake resolve(false)：不扣次数、待批保留（旧 thenable 会被当成功）');
  rA = await crtA.tick({ platform: 'qq', charDir: rtAsync, keys: ['group:701'], at: at(12, 2), onWake: async () => { await delay(10); throw new Error('async reject'); } });
  eq(rA.woke.length, 0, 'async onWake reject：tick 不 reject、不算受理');
  stA = crtA.getState(rtAsync, 'qq').data.groups['group:701'];
  ok(stA.online.pendingCount === 1 && stA.online.dailyCount === 0, 'async onWake reject：不扣次数、待批保留');
  rA = await crtA.tick({ platform: 'qq', charDir: rtAsync, keys: ['group:701'], at: at(12, 3), onWake: () => { throw new Error('sync throw'); } });
  eq(rA.woke.length, 0, '同步 onWake throw：仍不算受理');
  stA = crtA.getState(rtAsync, 'qq').data.groups['group:701'];
  ok(stA.online.pendingCount === 1 && stA.online.dailyCount === 0, '同步 onWake throw：不扣次数、待批保留');
  let resolves = 0;
  rA = await crtA.tick({ platform: 'qq', charDir: rtAsync, keys: ['group:701'], at: at(12, 4), onWake: async () => { resolves += 1; await delay(10); return true; } });
  eq(rA.woke.length, 1, 'async onWake resolve(true)：成功受理一次');
  eq(resolves, 1, '成功异步受理只调用一次 onWake');
  stA = crtA.getState(rtAsync, 'qq').data.groups['group:701'];
  ok(stA.online.pendingCount === 0 && stA.online.dailyCount === 1, '成功异步受理后才扣 pending/日额度（只扣一次）');
  rA = await crtA.tick({ platform: 'qq', charDir: rtAsync, keys: ['group:701'], at: at(12, 5), onWake: async () => { resolves += 1; return true; } });
  eq(rA.woke.length, 0, '已受理成功后下一拍不重复唤醒');
  eq(resolves, 1, '成功受理后不再调用 onWake');

  // 主动开场：async reject / false 不扣次数、不丢 eventId；重试同一 eventId，成功后才 ack
  const rtProA = tmpDir('policy-async-proactive');
  const crtP = createChatPolicyRuntime({ now: () => at(9, 5), log: () => {} });
  ok(crtP.setPolicy(rtProA, 'group:702', { mode: 'called', proactive: { enabled: true, windows: [{ start: '09:00', end: '11:00' }], dailyMax: 1, cooldownMs: 60000 } }).ok, '异步用例：设置 group:702 proactive');
  const pCalls = [];
  let rP = await crtP.tick({ platform: 'qq', charDir: rtProA, keys: ['group:702'], at: at(9, 5), onWake: async (w) => { pCalls.push(w); await delay(10); throw new Error('reject'); } });
  eq(rP.woke.length, 0, 'proactive async reject：不算受理');
  let stP = crtP.getState(rtProA, 'qq').data.groups['group:702'] || P.birthGroupPolicyState();
  ok(stP.proactive.count === 0 && !stP.proactive.pendingEventId, 'proactive async reject：不扣每日次数、不留 pending');
  eq(pCalls.length, 1, 'proactive 第一次尝试调用一次');
  const firstEventId = pCalls[0].eventId;
  ok(String(firstEventId).startsWith('proactive:group:702:'), 'proactive 候选带幂等 eventId');
  rP = await crtP.tick({ platform: 'qq', charDir: rtProA, keys: ['group:702'], at: at(9, 6), onWake: async (w) => { pCalls.push(w); await delay(10); return false; } });
  eq(rP.woke.length, 0, 'proactive async resolve(false)：不算受理');
  eq(pCalls[1].eventId, firstEventId, 'resolve(false) 重试同一 eventId');
  stP = crtP.getState(rtProA, 'qq').data.groups['group:702'] || P.birthGroupPolicyState();
  ok(stP.proactive.count === 0 && !stP.proactive.pendingEventId, 'proactive resolve(false)：仍不扣次数、不丢 eventId');
  rP = await crtP.tick({ platform: 'qq', charDir: rtProA, keys: ['group:702'], at: at(9, 7), onWake: async (w) => { pCalls.push(w); await delay(10); return true; } });
  eq(rP.woke.length, 1, 'proactive async resolve(true)：成功受理一次');
  eq(pCalls[2].eventId, firstEventId, '成功重试仍是同一 eventId（不重复计次）');
  stP = crtP.getState(rtProA, 'qq').data.groups['group:702'];
  ok(stP.proactive.count === 1 && !stP.proactive.pendingEventId && stP.proactive.firedIds.includes(firstEventId), 'proactive 成功受理后才 ack：次数 1、pending 清、firedIds 记录');
  const before4 = pCalls.length;
  rP = await crtP.tick({ platform: 'qq', charDir: rtProA, keys: ['group:702'], at: at(9, 8), onWake: async (w) => { pCalls.push(w); return true; } });
  eq(rP.woke.length, 0, 'proactive 成功后同窗口不重复唤醒');
  eq(pCalls.length, before4, 'proactive 成功后不再调用 onWake');

  // 并发 tick：同一 runtime 的 tick 串行（异步受理未结束前，下一拍不会拿旧 state 再发一次）
  const rtConc = tmpDir('policy-concurrent');
  const crtC = createChatPolicyRuntime({ now: () => at(9, 5), log: () => {} });
  ok(crtC.setPolicy(rtConc, 'group:703', { mode: 'called', proactive: { enabled: true, windows: [{ start: '09:00', end: '11:00' }], dailyMax: 1, cooldownMs: 60000 } }).ok, '并发用例：设置 group:703 proactive');
  let callsC = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const eventIdsC = [];
  const onWakeC = async (w) => {
    callsC += 1;
    eventIdsC.push(w.eventId);
    if (callsC === 1) { await firstGate; return false; } // 第一拍异步失败
    return true; // 队列里的第二拍重试成功
  };
  const c1 = crtC.tick({ platform: 'qq', charDir: rtConc, keys: ['group:703'], at: at(9, 5), onWake: onWakeC });
  const c2 = crtC.tick({ platform: 'qq', charDir: rtConc, keys: ['group:703'], at: at(9, 6), onWake: onWakeC });
  await delay(20);
  eq(callsC, 1, '并发 tick：第一拍异步受理未结束前，第二拍排队不调用 onWake（不双发）');
  releaseFirst();
  const [rc1, rc2] = await Promise.all([c1, c2]);
  eq(rc1.woke.length, 0, '并发第一拍失败不算受理');
  eq(rc2.woke.length, 1, '排队的第二拍重试成功一次');
  eq(callsC, 2, '并发两拍只尝试两次（一败一成）');
  ok(eventIdsC.length === 2 && eventIdsC[0] === eventIdsC[1], '并发重试同一 eventId');
  const stC = crtC.getState(rtConc, 'qq').data.groups['group:703'];
  ok(stC.proactive.count === 1 && !stC.proactive.pendingEventId, '并发 tick 不双扣：每日次数 1、pending 清空');
  // 并发成功受理：第二拍在第一拍成功后读到已确认状态，不重复唤醒
  const rtConc2 = tmpDir('policy-concurrent-online');
  const crtC2 = createChatPolicyRuntime({ now: () => at(12, 0), log: () => {} });
  ok(crtC2.setPolicy(rtConc2, 'group:704', { mode: 'online', online: { windowMs: 5000, afterMessages: 1, cooldownMs: 0 } }).ok, '并发用例：设置 group:704 online');
  crtC2.processInbound({ platform: 'qq', charDir: rtConc2, key: 'group:704', text: 'hi', at: at(12, 0), sleeping: true });
  let onlineCalls = 0;
  let releaseOnline;
  const onlineGate = new Promise((resolve) => { releaseOnline = resolve; });
  const onWakeOnline = async () => { onlineCalls += 1; await onlineGate; return true; };
  const o1 = crtC2.tick({ platform: 'qq', charDir: rtConc2, keys: ['group:704'], at: at(12, 1), onWake: onWakeOnline });
  const o2 = crtC2.tick({ platform: 'qq', charDir: rtConc2, keys: ['group:704'], at: at(12, 2), onWake: onWakeOnline });
  await delay(20);
  eq(onlineCalls, 1, '并发在线批次：第一拍未完成时第二拍排队（不双发）');
  releaseOnline();
  const [ro1, ro2] = await Promise.all([o1, o2]);
  ok(ro1.woke.length === 1 && ro2.woke.length === 0, '并发在线批次：只第一拍唤醒一次');
  eq(onlineCalls, 1, '并发在线批次：onWake 只调用一次');
  const stO = crtC2.getState(rtConc2, 'qq').data.groups['group:704'];
  ok(stO.online.pendingCount === 0 && stO.online.dailyCount === 1, '并发在线批次：额度只扣一次');
}

// ── 10b. 安静时段/睡眠即时排队门控 ─────────────────────────────────────────────────────────
{
  eq(P.resolveQuietWindows(null).length, 0, '无主循环配置 → 不套默认安静时段');
  const qw = P.resolveQuietWindows({ quietStart: '23:30', quietEnd: '08:30' });
  ok(P.isQuietMinute(23 * 60 + 45, qw) && P.isQuietMinute(7 * 60, qw), '安静时段跨午夜生效（23:30–08:30）');
  ok(!P.isQuietMinute(12 * 60, qw) && !P.isQuietMinute(8 * 60 + 30, qw), '安静时段外/结束边界不拦');
  eq(P.resolveQuietWindows({ quietStart: '23:30', quietEnd: '08:30', rhythm: { quietHours: [{ start: '12:00', end: '13:00' }] } })[0].start, '12:00', 'rhythm.quietHours 优先于 quietStart/quietEnd');
  // called 睡眠中 @/称呼：只排队不唤醒；醒后 tick 立即补一次
  let ds = P.applyPolicyMessage({ policy: calledPol, state: P.birthGroupPolicyState(), input: { text: '小鲸鱼' }, at: T0, sleeping: true });
  ok(!ds.wake && ds.immediate === true && ds.limited === 'sleeping' && ds.state.online.pendingImmediateReason === 'mention_alias', 'called 睡眠中称呼：入持久即时队列不唤醒');
  let dt = P.evaluatePolicyTick({ policy: calledPol, state: ds.state, at: T0 + 1000, sleeping: true });
  ok(!dt.wake && dt.limited === 'sleeping', '睡眠中 tick 不唤醒排队即时事件');
  dt = P.evaluatePolicyTick({ policy: calledPol, state: dt.state, at: T0 + 2000, sleeping: false });
  ok(dt.wake && dt.reason === 'mention_alias' && dt.state.online.pendingCount === 0, '醒后 tick 按原原因补醒一次');
  // 安静时段：runtime tick 不唤醒在线批次/主动；安静结束后补一次
  const rtDirQ = tmpDir();
  const crtQ = createChatPolicyRuntime({ now: () => at(12, 0), log: () => {} });
  crtQ.setPolicy(rtDirQ, 'group:668', { mode: 'online', online: { windowMs: 5000, afterMessages: 1, cooldownMs: 0 } });
  crtQ.processInbound({ platform: 'qq', charDir: rtDirQ, key: 'group:668', text: 'hi', at: at(12, 0), sleeping: true });
  let qr = await crtQ.tick({ platform: 'qq', charDir: rtDirQ, keys: ['group:668'], at: at(12, 1), quiet: true, onWake: () => { throw new Error('安静时段不应唤醒'); } });
  eq(qr.woke.length, 0, '安静时段 tick 不唤醒在线批次');
  eq(crtQ.getState(rtDirQ, 'qq').data.groups['group:668'].online.pendingCount, 1, '安静时段 pending 保留');
  qr = await crtQ.tick({ platform: 'qq', charDir: rtDirQ, keys: ['group:668'], at: at(12, 2), quiet: false, onWake: () => true });
  eq(qr.woke.length, 1, '安静结束 tick 补叫一次');
}

// ── 11. QQ 真 inbound 接线（bridgeHarness 夹具，不连 QQ）──────────────────────────────────
{
  const qqCharDir = tmpDir('qq-policy-char');
  const h = await bridgeHarness({
    config: {},
    currentCharacter: { id: 'char-q', name: '小Q', dir: qqCharDir },
  });
  try {
    const key = 'group:456';
    const dir = h.currentCharacterDir(key);
    ok(Boolean(dir), 'QQ 夹具：群会话解析到角色目录', String(dir));
    h.chatPolicyRuntime.setPolicy(dir, key, { mode: 'called', aliases: ['小鲸鱼'], codewords: ['芝麻开门'] });
    const st = h.getSocialV2State(key);
    st.bootstrapSent = true;
    const send = async (text, id, extra = {}) => {
      await h.handleIncoming('group', '456', {
        user_id: 20001, group_id: 456, self_id: 10001, message_id: id, sender: { nickname: '群友' },
        message: [{ type: 'text', data: { text } }], ...extra,
      }, h.cfg);
      await new Promise((r) => setTimeout(r, 15));
      return h.getSocialV2State(key);
    };
    const clearWake = (s) => {
      if (s.pendingWakeTimer) { try { clearTimeout(s.pendingWakeTimer); } catch {} s.pendingWakeTimer = null; }
      s.pendingWakeReason = null; if (Array.isArray(s.pendingWakeReasons)) s.pendingWakeReasons = [];
    };
    let s = await send('今天天气不错', 'q1');
    ok(!s.pendingWakeTimer && !s.pendingWakeReason, 'QQ called：普通消息不排唤醒（不投模型/不耗 token）');
    ok(s.unread.some((m) => String(m.plain || m.text || '').includes('今天天气不错')), 'QQ called：普通消息仍入本群公开上下文/unread');
    s = await send('芝麻 开门', 'q2');
    eq(s.pendingWakeReason, 'mention_codeword', 'QQ called：主人暗号（归一空白）即时唤醒');
    ok(Boolean(s.pendingWakeTimer), 'QQ 暗号命中排了唤醒定时器');
    clearWake(s);
    s = await send('随便 @小鲸鱼 一下', 'q2b');
    ok(s.pendingWakeReason && (s.pendingWakeReason === 'mention_alias' || String(s.pendingWakeReason).length > 0), 'QQ called：主人在线改了称呼配置后可唤醒');
    // 改成 online：普通消息累计到条数阈值合并一次唤醒
    h.chatPolicyRuntime.setPolicy(dir, key, { mode: 'online', aliases: ['小鲸鱼'], online: { windowMs: 30000, afterMessages: 2, cooldownMs: 0 } });
    clearWake(s);
    s = await send('普通一', 'q3');
    ok(!s.pendingWakeTimer && !s.pendingWakeReason, 'QQ online：第 1 条不到阈值不逐条唤醒');
    s = await send('普通二', 'q4');
    eq(s.pendingWakeReason, 'online_batch', 'QQ online：第 2 条到条数阈值合并排一次批量唤醒');
    ok(Boolean(s.pendingWakeTimer), 'QQ online 批量唤醒定时器排上');
    clearWake(s);
    s = await send('', 'q5', { mentionedMe: true, message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: ' 在吗' } }] });
    ok(s.pendingWakeReason && String(s.pendingWakeReason).includes('mention_at') || s.pendingWakeReason === 'atMention', 'QQ @ 即时唤醒');
    clearWake(s);
    // 旧关键词/概率不再另算：改 online 后正文命中旧关键词不会直接排 called 旧原因
    s = await send('deepseek 在吗', 'q6');
    ok(!s.pendingWakeTimer || s.pendingWakeReason === 'online_batch', 'QQ 新策略存在时旧关键词/概率不另开唤醒');
    clearWake(s);
    // 唤醒提示带群策略事件块（不自动发送）
    const pOnline = h.buildWakePromptV2(key, 'online_batch');
    ok(pOnline.includes('长期在线') && pOnline.includes('自行决定'), 'QQ 批量唤醒提示明确可自行决定是否插话');
    const pPro = h.buildWakePromptV2(key, 'proactive');
    ok(pPro.includes('主动开话题候选') && pPro.includes('可以决定不说') && pPro.includes('不会自动'), 'QQ 主动开场提示明确可决定不说/不自动发送');
  } finally { await h.close(); }
}

// ── 12. 微信真 runtime 接线（mock helper + 假 DSH + 假时钟；不连微信）────────────────────────
{
  const ACCOUNT = 'wxid_policy_bot';
  const OWNER = 'wxid_policy_owner';
  const FRIEND = 'wxid_policy_friend';
  const GROUP = '10001@chatroom';
  const KEY = `wechat:${ACCOUNT}:group:${GROUP}`;
  const root = tmpDir('wx-policy');
  const clock = { t: 1_800_000_000_000 };
  const flags = { sleeping: false };
  const charDirW = path.join(root, 'characters', 'char-w');
  fs.mkdirSync(charDirW, { recursive: true });
  fs.writeFileSync(path.join(charDirW, 'profile.json'), JSON.stringify({ version: 1, displayName: '小W', qq: { account: '' }, wechat: { account: ACCOUNT } }), 'utf8');
  const chars = [{ id: 'char-w', name: '小W', dir: charDirW }];
  const readProfile = (arg) => { const dir = typeof arg === 'string' ? arg : arg?.dir; try { return JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')); } catch { return null; } };
  const cfg = {
    ownerQQ: '10001', dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
    characterHome: { enabled: true, memoryEnabled: true },
    subsystems: { wechat: { enabled: true, mode: 'ondemand', model: '', effort: '', preset: 'genzai-wechat', contextBudgetTokens: 300000, forceAtTokens: 350000, handoffEnabled: true, maxWakeChars: 60000 } },
    wechat: {
      admin: [OWNER], allow: { private: [FRIEND], groups: [GROUP] }, deny: { users: [] },
      group: { requireAt: true, names: ['旧名字'], aliases: [], freeChat: { enabled: true, chance: 1, cooldownSec: 0, maxRepliesPerMinute: 100 } },
      helper: { autoStart: false, pythonPath: 'python', startTimeoutMs: 15000, healthIntervalMs: 10000, healthTimeoutMs: 1500, restartBackoffMs: 3000, maxRestarts: 3 },
    },
  };
  const helper = await createMockHelper({ expectedAccount: ACCOUNT, account: { id: ACCOUNT, name: '策略测试小号' }, includeFixtureMessages: false });
  helpers.push(helper);
  const wxDir = path.join(root, 'wechat'); fs.mkdirSync(wxDir, { recursive: true });
  fs.writeFileSync(path.join(wxDir, 'helper.json'), JSON.stringify({ host: '127.0.0.1', port: helper.port, token: helper.token, pid: process.pid, version: '0.1.0-mock', protocolVersion: 1, startedAt: new Date().toISOString(), adapter: 'mock', simulated: true }), { mode: 0o600 });
  const calls = { prompt: [] };
  let seq = 0; const live = new Set();
  const api = {
    cancelTurn: async () => ({ ok: true }),
    workspace: { archiveSession: async () => ({ result: { ok: true, value: {} } }) },
    sessions: {
      create: async () => { seq += 1; const sessionId = `sess-wx-p-${seq}`; live.add(sessionId); return { result: { ok: true, value: { sessionId } } }; },
      rename: async () => ({ result: { ok: true, value: {} } }),
      selectModel: async (arg) => ({ result: { ok: true, value: { selected: { provider: arg.provider, model: arg.model, reasoningEffort: arg.reasoningEffort || 'default' } } } }),
      prompt: async (arg) => { calls.prompt.push(arg); return { result: { ok: true, value: {} } }; },
      list: async () => ({ result: { ok: true, value: { items: [...live].map((sessionId) => ({ sessionId, agentPreset: 'genzai-wechat' })) } } }),
    },
    events: { follow: () => {}, forget: () => {}, mux: null },
  };
  const storeDir = path.join(root, 'state', 'chat-engine');
  const chatRuntime = createChatRuntime({ storeDir, now: () => clock.t, setTimer: () => 0, clearTimer: () => {}, isSleeping: () => false });
  const ref = { runtime: null };
  const svc = createWechatToolService({
    dataRoot: root, getWechatConfig: () => cfg.wechat, chatRuntime,
    chatOps: { readUnread: (k) => ref.runtime.peekUnread(k), ackDelivered: (k, ids) => ref.runtime.ackWaitDelivered(k, ids) },
  });
  const wxPolicy = createChatPolicyRuntime({ now: () => clock.t, log: () => {} });
  const runtime = createWechatRuntime({
    dataRoot: root, stateDir: path.join(root, 'state'), getConfig: () => cfg, svc, api,
    listCharacters: () => chars, readProfile, now: () => clock.t, debounceMs: 1000, turnTimeoutMs: 60000,
    ensureWorkspaceFn: async () => 'ws-wx-policy', helperSupervisor: null, log: () => {}, chatRuntime,
    chatPolicyRuntime: wxPolicy, isSleepingAt: () => flags.sleeping,
  });
  ref.runtime = runtime;
  chatRuntime.start();
  let msgN = 0;
  const push = (over = {}) => {
    msgN += 1;
    helper.pushMessage(GROUP, {
      msgId: over.msgId || `wpm-${msgN}`, chatId: GROUP, chatType: 'group', senderId: over.senderId || FRIEND, senderName: '群友',
      text: over.text || '随便聊聊', timestamp: clock.t, mentionedMe: over.mentionedMe === true, quotedMe: over.quotedMe === true, quote: null, media: [], ...over,
    });
  };
  const endTurn = (sid) => {
    runtime.handleSessionEvent(sid, { type: 'turn/start', data: { turn: 't' } });
    runtime.handleSessionEvent(sid, { type: 'turn/end', data: { turn: 't', reason: 'complete' } });
  };
  ok(wxPolicy.setPolicy(charDirW, KEY, { mode: 'called', aliases: ['小鲸鱼'], codewords: ['芝麻开门'] }).ok, '微信：设置 called 策略');
  push({ text: '普通消息一' });
  const tickRes1 = await runtime.tick();
  ok(calls.prompt.length === 0, '微信 called：普通消息不叫醒模型（旧 freeChat 开启也不另开，零模型调用）');
  const unread1 = runtime.peekUnread(KEY).messages;
  ok(unread1.length >= 1 && unread1.some((m) => m.text === '普通消息一'), '微信 called：普通消息仍入本群历史/unread', JSON.stringify(tickRes1));
  push({ text: '芝麻 开门' });
  await runtime.tick();
  clock.t += 1001;
  const tCodeword = await runtime.tick();
  ok(calls.prompt.length === 1, '微信 called：主人暗号（归一空白）立即唤醒一次');
  const prompt1 = calls.prompt[0]?.content?.[0]?.text || '';
  ok(prompt1.includes('群策略（主人设定）') && prompt1.includes('叫我才看/回'), '微信唤醒提示注入当前群策略（called）');
  endTurn('sess-wx-p-1');
  // online 批量：3 条普通消息只在到阈值时叫醒一次
  wxPolicy.setPolicy(charDirW, KEY, { mode: 'online', online: { windowMs: 30000, afterMessages: 3, cooldownMs: 0, dailyMax: 20 } });
  push({ text: '在线一' }); push({ text: '在线二' });
  await runtime.tick();
  clock.t += 1001; await runtime.tick();
  ok(calls.prompt.length === 1, '微信 online：2 条（阈值 3）不逐条叫醒');
  push({ text: '在线三' });
  await runtime.tick();
  clock.t += 1001; await runtime.tick();
  ok(calls.prompt.length === 2, '微信 online：3 条普通消息只叫醒一次（条数阈值合并）');
  const prompt2 = calls.prompt[1]?.content?.[0]?.text || '';
  ok(prompt2.includes('长期在线') && prompt2.includes('批量窗口'), '微信批量唤醒提示明确可自行决定是否插话');
  endTurn('sess-wx-p-1');
  // online 窗口到期（条数未到）由 tick 产生批量唤醒
  wxPolicy.setPolicy(charDirW, KEY, { online: { afterMessages: 10 } });
  clock.t += 60000;
  push({ text: '窗口单条' });
  await runtime.tick();
  clock.t += 30001;
  const tickWindow = await runtime.tick();
  ok(Array.isArray(tickWindow.policyWakes) && tickWindow.policyWakes.some((w) => w.reason === 'online_batch'), '微信 online：窗口到期由 tick 产生批量叫醒', JSON.stringify(tickWindow));
  clock.t += 1001; await runtime.tick();
  ok(calls.prompt.length === 3, '微信 online：窗口到期只补叫一次');
  endTurn('sess-wx-p-1');
  wxPolicy.setPolicy(charDirW, KEY, { online: { afterMessages: 3 } });
  // @ 即时（即使阈值未到）
  push({ text: '@她 看这里', mentionedMe: true });
  await runtime.tick();
  clock.t += 1001; await runtime.tick();
  ok(calls.prompt.length === 4, '微信 online：@ 即时唤醒一次');
  endTurn('sess-wx-p-1');
  // 睡眠：只入 unread/待办，不叫醒；醒后按策略补一次
  const beforeSleep = calls.prompt.length;
  flags.sleeping = true;
  push({ text: '芝麻开门', msgId: 'wpm-sleep' });
  await runtime.tick();
  clock.t += 5000; await runtime.tick();
  ok(calls.prompt.length === beforeSleep, '微信睡眠：暗号/普通消息只收不叫醒模型');
  ok(runtime.peekUnread(KEY).messages.some((m) => m.msgId === 'wpm-sleep'), '微信睡眠：入持久 unread 队列');
  flags.sleeping = false;
  await runtime.tick();
  clock.t += 1001; await runtime.tick();
  ok(calls.prompt.length === beforeSleep + 1, '微信醒后：睡眠期间排队的即时叫醒补投一次');
  endTurn('sess-wx-p-1');
  // 主动开话题候选：only via policy tick -> normal scheduled wake，不自动发送
  const baseD = new Date(clock.t); // 以当前本地时间为基准设一个包含它的窗口
  const mk = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const startM = (Math.floor(baseD.getMinutes() / 10) * 10);
  const start = `${String(baseD.getHours()).padStart(2, '0')}:${String(startM).padStart(2, '0')}`;
  const endH = (baseD.getHours() + 1) % 24;
  const end = `${String(endH).padStart(2, '0')}:00`;
  let winOk = false;
  if (endH > baseD.getHours()) winOk = wxPolicy.setPolicy(charDirW, KEY, { proactive: { enabled: true, windows: [{ start, end }], dailyMax: 1, cooldownMs: 60000 } }).ok;
  if (winOk) {
    const before = calls.prompt.length;
    const tp = await runtime.tick();
    ok(Array.isArray(tp.policyWakes) && tp.policyWakes.some((w) => w.reason === 'proactive'), '微信主动开话题：窗口内由 tick 产生候选唤醒');
    clock.t += 1001; await runtime.tick();
    ok(calls.prompt.length === before + 1, '微信主动开话题：投给模型一次候选事件');
    const pp = calls.prompt.at(-1)?.content?.[0]?.text || '';
    ok(pp.includes('主动开话题候选') && pp.includes('可以决定不说') && pp.includes('不会自动'), '微信主动开场提示明确可决定不说/不自动发送');
    const unreadAfter = runtime.peekUnread(KEY).messages.length;
    ok(unreadAfter === 0 || !runtime.peekUnread(KEY).messages.some((m) => m.isSelf), '微信主动开场候选不自动生成/发送群消息');
    endTurn('sess-wx-p-1');
  } else {
    ok(true, '微信主动窗口（跨午夜跳过：改由纯/运行时测试覆盖）');
  }
  ok(tCodeword && typeof tCodeword === 'object', '微信 runtime.tick 返回结果对象');
  runtime.stop();
}

// ── 13. 手机群真接线：called/online/内围记忆/主动候选（注入策略运行时=生产装配）────────────────
{
  const data = tmpDir('mobile-policy');
  const aliceDir = path.join(data, 'characters', 'alice'); const bobDir = path.join(data, 'characters', 'bob');
  fs.mkdirSync(aliceDir, { recursive: true }); fs.mkdirSync(bobDir, { recursive: true });
  const mobNow = { t: Date.UTC(2026, 11, 19, 2, 0, 0) }; // 上海 10:00
  const delivered = []; const memories = []; const consoleMsgs = [];
  const sleepFlags = { alice: false, bob: false };
  const mobPolicy = createChatPolicyRuntime({ now: () => mobNow.t, log: () => {} });
  const svc = createMobileGroupsService({
    dataRoot: data,
    listCharacters: () => [{ id: 'alice', name: '爱丽丝', dir: aliceDir }, { id: 'bob', name: '鲍勃', dir: bobDir }],
    appendShortTerm: (dir, event) => { memories.push({ dir, event }); return true; },
    appendConsoleMessage: (dir, msg) => { consoleMsgs.push({ dir, msg }); return { ok: true }; },
    markConsoleConsumed: () => {},
    deliverConsole: (text, opts) => { delivered.push({ text, opts }); return { ok: true, mode: 'queue' }; },
    chatPolicyRuntime: mobPolicy,
    isSleeping: (id) => sleepFlags[id] === true,
    now: () => mobNow.t,
  });
  const created = await svc.mobileAction({ action: 'group.create', payload: { name: '策略屋', members: ['alice', 'bob'] } });
  ok(created.ok, '手机群创建');
  const roomId = created.payload.room.id; const mkey = `mobile:group:${roomId}`;
  ok(mobPolicy.setPolicy(aliceDir, mkey, { mode: 'online', aliases: ['爱丽丝', '小爱'], codewords: ['开门'], online: { windowMs: 30000, afterMessages: 3, cooldownMs: 0, dailyMax: 50 } }).ok, '手机 alice online 策略');
  ok(mobPolicy.setPolicy(bobDir, mkey, { mode: 'called', aliases: ['鲍勃'], codewords: ['回来'] }).ok, '手机 bob called 策略');
  // 1) called 普通消息：不投给 bob，但内围记忆仍写（不是外部群隔离）
  delivered.length = 0; memories.length = 0;
  let r = await svc.mobileAction({ action: 'group.send', payload: { roomId, text: '今天天气不错', clientId: 'c1' } });
  ok(r.ok, '主人手机群发普通消息');
  eq(delivered.length, 0, 'called 普通消息不投给 bob（不调模型）；online alice 第 1 条也不到阈值');
  ok(memories.length >= 2 && memories.every((m) => m.event.key === mkey && m.event.innerScope === 'inner.mobile-room'), '普通消息仍进房间公开与内围记忆（inner.mobile-room，不被外部隔离规则吞掉）');
  // 2) 暗号只叫 bob
  delivered.length = 0;
  r = await svc.mobileAction({ action: 'group.send', payload: { roomId, text: '芝麻 回来', clientId: 'c2' } });
  ok(r.ok, '主人发暗号消息');
  ok(delivered.length === 1 && delivered[0].opts.characterId === 'bob' && delivered[0].text.includes('芝麻'), 'called 暗号即时投给 bob 且不投 alice');
  // 3) @ 只叫 alice（立即，不受 online 阈值）
  delivered.length = 0;
  r = await svc.mobileAction({ action: 'group.send', payload: { roomId, text: '@爱丽丝 来一下', clientId: 'c3' } });
  ok(delivered.length === 1 && delivered[0].opts.characterId === 'alice', '@ 名字即时投给 alice');
  // 4) 引用她：再发一条引用 alice 之前回复（用公开消息里的角色消息；appendCharacterMessage 模拟她在群里说话）
  const said = svc.appendCharacterMessage({ roomId, characterId: 'alice', name: '爱丽丝', text: '我在呢', now: mobNow.t });
  ok(said.ok, '角色在手机群说话仍走原 appendCharacterMessage/home_console_say 通道');
  delivered.length = 0;
  r = await svc.mobileAction({ action: 'group.send', payload: { roomId, text: '你刚才说什么', replyTo: said.message.id, clientId: 'c4' } });
  ok(delivered.length === 1 && delivered[0].opts.characterId === 'alice' && delivered[0].text.includes('你刚才说什么'), '引用她即时投给 alice（called/online 同一规则）');
  // 5) online 批量：普通消息 2 条后不叫，第 3 条叫一次
  mobNow.t += 5 * 60 * 1000; // 过投递限频窗口
  delivered.length = 0;
  r = await svc.mobileAction({ action: 'group.send', payload: { roomId, text: '在线一', clientId: 'c5' } });
  r = await svc.mobileAction({ action: 'group.send', payload: { roomId, text: '在线二', clientId: 'c6' } });
  eq(delivered.length, 0, '手机 online：2 条不到阈值不逐条叫醒');
  r = await svc.mobileAction({ action: 'group.send', payload: { roomId, text: '在线三', clientId: 'c7' } });
  eq(delivered.length, 1, '手机 online：第 3 条到条数阈值合并投一次');
  ok(delivered[0].opts.characterId === 'alice' && delivered[0].text.includes('在线三'), 'online 批量投给 alice 且带本群公开上下文');
  // 6) 睡眠：只记内围/待批不投；醒后 tick 补投一次
  delivered.length = 0;
  sleepFlags.bob = true;
  mobNow.t += 60 * 1000;
  r = await svc.mobileAction({ action: 'group.send', payload: { roomId, text: '回来', clientId: 'c8' } });
  eq(delivered.length, 0, '手机睡眠：暗号只入队不投模型');
  sleepFlags.bob = false;
  mobNow.t += 1000;
  const tWake = await svc.tickGroupPolicies({ at: mobNow.t, sleeping: false });
  ok(tWake.woke.some((w) => w.key === mkey && w.characterId === 'bob' && String(w.reason).startsWith('mention_')), '手机醒后：睡眠期间排队的即时叫醒补投一次');
  ok(delivered.some((d) => d.opts.characterId === 'bob' && d.text.includes('叫到你了')), '手机醒后补投内容为叫醒事件（不自动发言）');
  // 7) 主动开话题候选：窗口内、非睡、非总闸冻结/安静/额度；投给角色一次明确提示，不自动发送
  mobNow.t += 5 * 60 * 1000;
  const okSet = mobPolicy.setPolicy(aliceDir, mkey, { proactive: { enabled: true, windows: [{ start: '09:00', end: '12:00' }], dailyMax: 1, cooldownMs: 60000 } }).ok;
  ok(okSet, '手机 alice 打开主动开话题');
  delivered.length = 0;
  let tPro = await svc.tickGroupPolicies({ at: mobNow.t, sleeping: true });
  ok(!tPro.woke.some((w) => w.characterId === 'alice' && w.reason === 'proactive'), '手机主动：睡眠不触发');
  tPro = await svc.tickGroupPolicies({ at: mobNow.t, quiet: true });
  ok(!tPro.woke.some((w) => w.characterId === 'alice' && w.reason === 'proactive'), '手机主动：安静不触发');
  tPro = await svc.tickGroupPolicies({ at: mobNow.t, frozen: true });
  ok(!tPro.woke.some((w) => w.characterId === 'alice' && w.reason === 'proactive'), '手机主动：总闸冻结不触发');
  const roomBefore = svc.sync({ roomId, limit: 100 }).messages ? svc.sync({ roomId, limit: 100 }).messages.length : 0;
  const tProA = await svc.tickGroupPolicies({ at: mobNow.t, sleeping: false });
  const tProB = await svc.tickGroupPolicies({ at: mobNow.t, sleeping: false });
  tPro = { woke: [...(tProA.woke || []), ...(tProB.woke || [])] };
  ok(tPro.woke.some((w) => w.characterId === 'alice' && w.reason === 'proactive'), '手机主动：时段内/清醒产生候选唤醒', JSON.stringify(tPro));
  ok(delivered.some((d) => d.opts.characterId === 'alice' && d.text.includes('主动开话题候选') && d.text.includes('可以决定不说') && d.text.includes('不会自动生成或发送')), '手机主动候选提示明确可决定不说/不自动发送');
  const roomAfter = svc.sync({ roomId, limit: 100 }).messages ? svc.sync({ roomId, limit: 100 }).messages.length : 0;
  eq(roomAfter, roomBefore, '手机主动候选不自动向房间写入/发送任何消息');
  const tPro2 = await svc.tickGroupPolicies({ at: mobNow.t + 1000, sleeping: false });
  ok(!tPro2.woke.some((w) => w.characterId === 'alice' && w.reason === 'proactive'), '手机主动：每日上限 1 次用尽后不重复');
  // 8) 不越权：角色 token 不能改策略（HTTP 已测）；手机 tick 未注入时旧单测兼容（policyRoutingOn 默认）已在旧测试验证
  void r;
}

cleanup();
console.log(`✅ test-chat-policies 通过（${checks} 项断言）`);
