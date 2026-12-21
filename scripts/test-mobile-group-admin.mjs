#!/usr/bin/env node
/**
 * P65-R10：群设置页后端门禁（动作 / 权限 / 上限 / 审计 / 强确认 / 不越权 / 无路径）。
 *
 * 钉住 `lib/mobile-groups.js` 的手机动作：
 * 1. 白名单：rename/settings/members/alias/remark/topic/search/clear/remove 都能调；未知动作拒绝；
 * 2. 上限：alias ≤20、remark ≤30、群名 1–30、topic ≤80，超长被拒且原文不进审计；
 * 3. 落盘：alias/remark 进 groups.json 且 publicRoom 带出；旧 groups.json 读时补空串；写回不丢其它字段；
 * 4. topic：设置/清空 + 审计；search：关键字 ≤50 字、最多 50 条、脱敏（无路径）；
 * 5. clear 先备份再清；remove 先备份再删 + 强确认标记；审计有动作/结果/对象 id；
 * 6. 越权/不存在房间给明确 code/hint；响应与审计不含绝对路径/正文。
 *
 * 不启动 DSH/桥接、不联网、不写项目 data/；临时根只用 %TEMP%/genzai-*。
 * 运行：node scripts/test-mobile-group-admin.mjs
 * @domain mobile
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createMobileGroupsService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-groups.js';

const roots = [];
const BASE = 1_800_000_000_000;
let clock = BASE;
const nowFn = () => clock;
const WRONG = [];

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-group-admin-'));
  if (!dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  return dir;
}

function setup({ dir = tempRoot() } = {}) {
  clock = BASE;
  const characters = [
    { id: 'char-a', name: '小A', enabled: true },
    { id: 'char-b', name: '小B', enabled: true },
  ];
  const service = createMobileGroupsService({
    dataRoot: dir,
    listCharacters: () => characters,
    characterPaths: (id) => ({ dir: path.join(dir, 'characters', id) }),
    now: nowFn,
    profiles: { summary: (id) => ({ avatarVersion: id }) },
  });
  return { dir, service, characters };
}

const groupsFile = (dir) => path.join(dir, 'mobile', 'groups.json');
const auditFile = (dir) => path.join(dir, 'mobile', 'groups', 'audit.jsonl');
const backupsOf = (dir) => {
  const base = path.join(dir, 'backups');
  try { return fs.readdirSync(base); } catch { return []; }
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
function auditTail(dir) {
  try {
    return fs.readFileSync(auditFile(dir), 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}
function call(service, action, payload = {}, session = { deviceId: 'dev-admin' }) {
  return service.mobileAction({ action, payload, session });
}
const noPath = (value, label) => {
  const text = JSON.stringify(value ?? {});
  assert.equal(/[A-Za-z]:\\\\|\/uploads\/|genzai-group-admin/i.test(text), false, `${label} 不含绝对路径`);
};

try {
  const { dir, service } = setup();
  assert.equal(service.list().rooms.length, 1, '初始只有默认群');
  const home = service.list().rooms[0].id;
  const made = service.create({ name: '测试群', members: ['char-a', 'char-b'] });
  assert.equal(made.ok, true, '建测试群');
  const roomId = made.room.id;

  // ── 1. 白名单：九个动作都能调；未知动作拒绝 ─────────────────────────────
  const rename = call(service, 'group.rename', { roomId, name: '改名了' });
  assert.equal(rename.ok, true, 'group.rename 可调');
  assert.equal(rename.payload.room.name, '改名了', 'group.rename 生效');
  const settings = call(service, 'group.settings', { roomId, settings: { maxRepliesPerMinute: 4 } });
  assert.equal(settings.ok, true, 'group.settings 可调');
  assert.equal(settings.payload.room.settings.maxRepliesPerMinute, 4, 'group.settings 生效');
  const members = call(service, 'group.members', { roomId, remove: ['char-b'] });
  assert.equal(members.ok, true, 'group.members 可调');
  assert.deepEqual(members.payload.room.members.map((row) => row.id), ['char-a'], 'group.members 生效');
  const alias = call(service, 'group.alias', { roomId, value: '阿主' });
  assert.equal(alias.ok, true, 'group.alias 可调');
  const remark = call(service, 'group.remark', { roomId, value: '周末看番' });
  assert.equal(remark.ok, true, 'group.remark 可调');
  const topic = call(service, 'group.topic', { roomId, text: '今晚看什么' });
  assert.equal(topic.ok, true, 'group.topic 可调');
  const searched = call(service, 'group.search', { roomId, keyword: '群' });
  assert.equal(searched.ok, true, 'group.search 可调');
  assert.equal(searched.payload.action, 'group.search', 'group.search 响应形状');
  const unknown = call(service, 'group.hack', {});
  assert.equal(unknown.ok, false, '未知群动作拒绝');
  assert.equal(unknown.code, 'GROUP_ACTION', '未知群动作 code=GROUP_ACTION');

  // ── 2. 上限：超长被拒；原文不进审计 ──────────────────────────────────
  const alias20 = call(service, 'group.alias', { roomId, value: '称'.repeat(20) });
  assert.equal(alias20.ok, true, 'alias 20 字允许');
  const alias21 = call(service, 'group.alias', { roomId, value: '称'.repeat(21) });
  assert.equal(alias21.ok, false, 'alias 21 字拒绝');
  assert.equal(alias21.code, 'GROUP_SETTINGS', 'alias 超长 code');
  const remark30 = call(service, 'group.remark', { roomId, value: '备'.repeat(30) });
  assert.equal(remark30.ok, true, 'remark 30 字允许');
  const remark31 = call(service, 'group.remark', { roomId, value: '备'.repeat(31) });
  assert.equal(remark31.ok, false, 'remark 31 字拒绝');
  const name30 = call(service, 'group.rename', { roomId, name: '群'.repeat(30) });
  assert.equal(name30.ok, true, '群名 30 字允许');
  const name31 = call(service, 'group.rename', { roomId, name: '群'.repeat(31) });
  assert.equal(name31.ok, false, '群名 31 字拒绝');
  assert.equal(name31.code, 'GROUP_ROOM_INVALID', '群名超长 code');
  const emptyName = call(service, 'group.rename', { roomId, name: '   ' });
  assert.equal(emptyName.ok, false, '空群名拒绝');
  const topic80 = call(service, 'group.topic', { roomId, text: '话'.repeat(80) });
  assert.equal(topic80.ok, true, 'topic 80 字允许');
  const topic81 = call(service, 'group.topic', { roomId, text: '话'.repeat(81) });
  assert.equal(topic81.ok, false, 'topic 81 字拒绝');
  const longSecret = `SECRET_${'x'.repeat(60)}`;
  call(service, 'group.alias', { roomId, value: longSecret });
  const auditText = fs.readFileSync(auditFile(dir), 'utf8');
  assert.equal(auditText.includes('SECRET_'), false, '审计不含被拒/保存的超长原文');
  assert.equal(auditText.includes('称称称'), false, '审计不含 alias 原文');

  // ── 3. 落盘与兼容：publicRoom 带出；旧 groups.json 补空串；写回不丢字段 ──
  clock = BASE + 1000;
  call(service, 'group.alias', { roomId, value: '主人昵称' });
  call(service, 'group.remark', { roomId, value: '群备注' });
  const listed = service.list().rooms.find((room) => room.id === roomId);
  assert.equal(listed.myAlias, '主人昵称', 'publicRoom 带出 myAlias');
  assert.equal(listed.remark, '群备注', 'publicRoom 带出 remark');
  const onDisk = readJson(groupsFile(dir)).rooms.find((room) => room.id === roomId);
  assert.equal(onDisk.alias, '主人昵称', 'alias 落 groups.json');
  assert.equal(onDisk.remark, '群备注', 'remark 落 groups.json');
  // 旧 groups.json：删掉 alias/remark，重新读 → 空串；其它字段（成员/设置）不丢。
  const beforeMembers = onDisk.members.slice();
  const beforeSettings = { ...onDisk.settings };
  delete onDisk.alias;
  delete onDisk.remark;
  const doc = readJson(groupsFile(dir));
  doc.rooms[doc.rooms.findIndex((room) => room.id === roomId)] = onDisk;
  fs.writeFileSync(groupsFile(dir), `${JSON.stringify(doc, null, 2)}\n`);
  const oldListed = service.list().rooms.find((room) => room.id === roomId);
  assert.equal(oldListed.myAlias, '', '旧 groups.json 读时补 myAlias 空串');
  assert.equal(oldListed.remark, '', '旧 groups.json 读时补 remark 空串');
  assert.deepEqual(oldListed.members.map((row) => row.id), beforeMembers, '旧数据成员不丢');
  assert.equal(oldListed.settings.maxRepliesPerMinute, beforeSettings.maxRepliesPerMinute, '旧数据设置不丢');
  clock = BASE + 1500;
  call(service, 'group.rename', { roomId, name: '写回测试' });
  const afterWrite = readJson(groupsFile(dir)).rooms.find((room) => room.id === roomId);
  assert.deepEqual(afterWrite.members, beforeMembers, '写回不丢成员');
  assert.equal(afterWrite.settings.maxRepliesPerMinute, beforeSettings.maxRepliesPerMinute, '写回不丢设置');

  // ── 4. topic 设置/清空 + 审计；search 脱敏 ───────────────────────────
  clock = BASE + 2000;
  const setTopic = call(service, 'group.topic', { roomId, text: '新公告内容' });
  assert.equal(setTopic.ok, true, 'topic 设置成功');
  assert.equal(setTopic.payload.room.topic.text, '新公告内容', 'topic 设置生效');
  clock = BASE + 2500;
  const clearTopic = call(service, 'group.topic', { roomId, text: '' });
  assert.equal(clearTopic.ok, true, 'topic 清空成功');
  assert.equal(clearTopic.payload.room.topic, null, 'topic 清空后为 null');
  const topicAudits = auditTail(dir).filter((item) => item.action === 'room-topic');
  assert.ok(topicAudits.length >= 2, 'topic 有审计（设/清各一条）');
  assert.ok(topicAudits.every((item) => item.roomId === roomId), 'topic 审计带房间 id');
  assert.equal(JSON.stringify(topicAudits).includes('新公告内容'), false, 'topic 审计不含公告原文');

  clock = BASE + 3000;
  call(service, 'group.send', { roomId, text: '找得到这句话吗', clientId: 'cid-search-1' });
  clock = BASE + 3100;
  call(service, 'group.send', { roomId, text: '这句话也找得到', clientId: 'cid-search-2' });
  const hit = call(service, 'group.search', { roomId, keyword: '找得到' });
  assert.equal(hit.ok, true, 'search 命中');
  assert.ok(hit.payload.count >= 2, 'search 至少两条');
  assert.ok(hit.payload.messages.length <= 50, 'search 最多 50 条');
  noPath(hit.payload, 'search 响应');
  for (const row of hit.payload.messages) {
    assert.deepEqual(Object.keys(row).sort().join(','), 'at,id,name,role,text', 'search 结果字段脱敏');
  }
  const longKeyword = call(service, 'group.search', { roomId, keyword: '关'.repeat(51) });
  assert.equal(longKeyword.ok, false, 'search 关键字 51 字拒绝');
  const emptyKeyword = call(service, 'group.search', { roomId, keyword: '  ' });
  assert.equal(emptyKeyword.ok, false, 'search 空关键字拒绝');
  const searchAudits = auditTail(dir).filter((item) => item.action === 'group-search');
  assert.ok(searchAudits.length >= 1, 'search 有审计');
  assert.equal(JSON.stringify(searchAudits).includes('找得到'), false, 'search 审计不含关键字原文');

  // ── 5. clear：强确认 + 先备份 ────────────────────────────────────────
  const clearNoConfirm = call(service, 'group.clear', { roomId });
  assert.equal(clearNoConfirm.ok, false, 'clear 不带强确认拒绝');
  assert.equal(clearNoConfirm.code, 'GROUP_CONFIRM_REQUIRED', 'clear 强确认 code');
  clock = BASE + 4000;
  call(service, 'group.send', { roomId, text: '清空前的消息', clientId: 'cid-clear-1' });
  const cleared = call(service, 'group.clear', { roomId, confirm: true });
  assert.equal(cleared.ok, true, 'clear 带强确认成功');
  assert.ok(cleared.payload.cleared >= 1, 'clear 报清掉条数');
  assert.ok(backupsOf(dir).some((name) => name.includes(`msgs-${roomId}`)), 'clear 先备份群消息');
  assert.equal(service.sync({ roomId }).messages.length, 0, 'clear 后消息为空');
  assert.ok(auditTail(dir).some((item) => item.action === 'room-clear' && item.roomId === roomId), 'clear 有审计');

  // ── 6. remove：强确认 + 先备份 + 默认群不能删 ─────────────────────────
  const homeRemove = call(service, 'group.remove', { roomId: home, confirm: true });
  assert.equal(homeRemove.ok, false, '默认群不能解散');
  assert.equal(homeRemove.code, 'GROUP_ROOM_INVALID', '默认群拒绝 code');
  const removeNoConfirm = call(service, 'group.remove', { roomId, confirm: false });
  assert.equal(removeNoConfirm.ok, false, 'remove 不带强确认拒绝');
  assert.equal(removeNoConfirm.code, 'GROUP_CONFIRM_REQUIRED', 'remove 强确认 code');
  clock = BASE + 5000;
  call(service, 'group.send', { roomId, text: '解散前的消息', clientId: 'cid-remove-1' });
  const removed = call(service, 'group.remove', { roomId, confirm: true });
  assert.equal(removed.ok, true, 'remove 带强确认成功');
  assert.equal(removed.payload.removed, true, 'remove 返回值');
  assert.equal(service.list().rooms.some((room) => room.id === roomId), false, 'remove 后群不在列表');
  assert.ok(backupsOf(dir).some((name) => name.includes(`msgs-${roomId}`)), 'remove 先备份群消息');
  assert.ok(auditTail(dir).some((item) => item.action === 'room-remove' && item.roomId === roomId), 'remove 有审计');
  assert.ok(auditTail(dir).some((item) => item.action === 'room-remove-confirm' && item.roomId === roomId), 'remove 强确认审计');
  noPath(removed.payload, 'remove 响应');

  // ── 7. 越权/不存在：明确 code/hint；响应无绝对路径 ────────────────────
  const missingRename = call(service, 'group.rename', { roomId: 'room-nope', name: 'x' });
  assert.equal(missingRename.code, 'GROUP_ROOM_NOT_FOUND', '不存在房间 rename code');
  assert.ok(String(missingRename.hint || '').length > 0, '不存在房间给 hint');
  const missingAlias = call(service, 'group.alias', { roomId: 'room-nope', value: 'x' });
  assert.equal(missingAlias.code, 'GROUP_ROOM_NOT_FOUND', '不存在房间 alias code');
  const missingMembers = call(service, 'group.members', { roomId: 'room-nope', add: ['char-a'] });
  assert.equal(missingMembers.code, 'GROUP_ROOM_NOT_FOUND', '不存在房间 members code');
  const missingSearch = call(service, 'group.search', { roomId: 'room-nope', keyword: 'x' });
  assert.equal(missingSearch.code, 'GROUP_ROOM_NOT_FOUND', '不存在房间 search code');
  noPath(missingRename, '错误响应');
  const auditAll = auditTail(dir);
  assert.ok(auditAll.every((item) => item.roomId === undefined || typeof item.roomId === 'string'), '审计房间 id 是字符串');
  assert.equal(fs.readFileSync(auditFile(dir), 'utf8').includes(dir), false, '审计不含数据根绝对路径');
  assert.equal(fs.readFileSync(auditFile(dir), 'utf8').includes('清空前的消息'), false, '审计不含群消息正文');

  // 清理：只删本测试派生在 %TEMP%/genzai-* 的临时目录。
  for (const item of roots) {
    if (!item.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`拒绝删除越界目录：${item}`);
    fs.rmSync(item, { recursive: true, force: true });
  }
  console.log(`✓ test-mobile-group-admin 通过（动作/上限/落盘/话题/搜索/备份/强确认/越权）${WRONG.length ? WRONG.join(',') : ''}`);
} catch (error) {
  for (const item of roots) {
    try { fs.rmSync(item, { recursive: true, force: true }); } catch {}
  }
  console.error(error?.stack ?? error);
  process.exit(1);
}
