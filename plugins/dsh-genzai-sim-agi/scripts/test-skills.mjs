#!/usr/bin/env node
/** test-skills.mjs —— 技巧库后端契约（离线）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skills-'));
const tempDsh = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skills-dsh-'));
fs.mkdirSync(path.join(tempRoot, 'src'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'roles'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'src', 'bridge.js'), '// fixture\n');
fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify({ ownerQQ: '10001', allow: { private: ['10001'], groups: [] }, characterHome: { skills: { programsEnabled: true } } }, null, 2));
process.env.SURFCORE_ROOT = tempRoot;
process.env.DSH_HOME = tempDsh;
process.env.USERPROFILE = tempDsh;
process.env.SURFCORE_SKIP_AUTOSTART = '1';
process.env.SURFCORE_DISABLE_MEMORY_TIMER = '1';
process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION = '1';
process.env.SURFCORE_DISABLE_PLATFORM_RESTART = '1';
const { apply } = await import('../lib/index.js');
const routes = [];
const ctx = {
  webServer: { register(route) { routes.push(route); return () => {}; } },
  get(name) { return name === 'connection' ? { requestRejection: () => false } : null; },
  effect(fn) { fn(); return () => {}; },
  sessionController: { inspect: async () => ({ events: [] }), create: async () => ({}), prompt: async () => ({ accepted: true }), cancel: async () => ({ accepted: true }) },
  settings: null,
};
apply(ctx);
function fakeRes() { return { statusCode: 200, headers: {}, body: '', writeHead(code, headers) { this.statusCode = code; this.headers = headers ?? {}; }, end(body = '') { this.body += body; } }; }
function fakeReq(method, url, body) { const req = new EventEmitter(); req.method = method; req.url = url; req.headers = { host: '127.0.0.1:58750', ...(body ? { 'content-type': 'application/json' } : {}) }; if (body) process.nextTick(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); }); return req; }
async function invoke(method, p, body) { const route = routes.find((r) => r.path === '/dsh-genzai-sim-agi/api'); const res = fakeRes(); await route.handler(fakeReq(method, `/dsh-genzai-sim-agi/api${p}`, body), res); return { status: res.statusCode, data: JSON.parse(res.body || '{}') }; }

try {
  const created = await invoke('POST', '/characters', { action: 'create', name: '技巧测试', load: true });
  const id = created.data.created?.character?.id;
  const { characterPaths } = await import('../../../src/character-persona.js');
  const { createCommand, dispatchCommand } = await import('../../../src/subsystems/commands.js');
  const chDir = characterPaths(id).dir;
  const saved = await invoke('POST', `/skills?id=${id}`, { action: 'save', title: '群聊接话', summary: '先看气氛再开口', whenToUse: '群里冷场时看这条', tags: ['群聊'], scope: 'qq-group', body: '1. 先看最近几条\n2. 没话就安静' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const entryId = saved.data.entry.id;
  assert.equal(saved.data.entry.whenToUse, '群里冷场时看这条', '保存回显 whenToUse；P58-R6');
  assert.ok(saved.data.entries.some((item) => item.id === entryId));
  assert.ok(saved.data.indexPreview.includes('home_skill(list)'), '技巧入口只给工具，不注入书单');

  const list = await invoke('GET', `/skills?id=${id}`);
  assert.equal(list.status, 200);
  assert.equal(list.data.entries.length, 1);
  assert.equal(list.data.entries[0].whenToUse, '群里冷场时看这条', '列表带 whenToUse；P58-R6');
  assert.equal(list.data.entries.some((item) => item.system === true), false, '不再注入系统示例');
assert.ok(Array.isArray(list.data.readers) && list.data.readers.length === 8, '快照带读者名单（P73-S2 加微信 群聊/私聊 → 8）');
assert.ok(Array.isArray(list.data.channels) && list.data.channels.length === 7, '快照带书单通道（P73-S2 加 wechat → 7）');
  assert.ok(Array.isArray(list.data.tagPool) && list.data.tagPool.length > 0, '快照带标签池');

  // P27：主人改读者/书单/搜索
  const readers = await invoke('POST', `/skills?id=${id}`, { action: 'set-readers', id: entryId, readers: ['qq-group', 'bili'] });
  assert.equal(readers.status, 200, JSON.stringify(readers.data));
  assert.deepEqual(readers.data.entry.readers, ['qq-group', 'bili']);
  const shelf = await invoke('POST', `/skills?id=${id}`, { action: 'set-shelf', channel: 'qq', op: 'add', no: readers.data.entry.no });
  assert.equal(shelf.status, 200, JSON.stringify(shelf.data));
  assert.ok(shelf.data.shelves.qq.includes(readers.data.entry.no), '书单只存序号');
  const found = await invoke('POST', `/skills?id=${id}`, { action: 'search', q: '群聊' });
  assert.ok(found.data.entries.some((item) => item.id === entryId), '搜索命中');

  // P27：主人批准申请 + answer 命令
  const ask = createCommand(chDir, {
    target: 'main', kind: 'ask', goal: '【技巧申请】测试申请',
    payload: { kind: 'skill-request', requester: 'qq', requesterKey: 'group:1', title: '测试申请', summary: 's', body: 'b', readers: ['qq-group'] },
  }, { by: 'qq', characterId: id });
  assert.ok(ask.ok);
  dispatchCommand(chDir, ask.command.id, { by: 'qq' });
  const approved = await invoke('POST', `/skills?id=${id}`, { action: 'approve-request', commandId: ask.command.id });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.ok(approved.data.entries.some((item) => item.title === '测试申请'), '批准后落库');
  const askFile = JSON.parse(fs.readFileSync(path.join(chDir, 'subsystems', 'commands.json'), 'utf8'));
  assert.equal(askFile.items.find((item) => item.id === ask.command.id).state, 'done', '命令已 answer');

  const ask2 = createCommand(chDir, {
    target: 'main', kind: 'ask', goal: '【技巧申请】待拒',
    payload: { kind: 'skill-request', requester: 'qq', requesterKey: 'group:1', title: '待拒', body: 'b' },
  }, { by: 'qq', characterId: id });
  dispatchCommand(chDir, ask2.command.id, { by: 'qq' });
  const rejected = await invoke('POST', `/skills?id=${id}`, { action: 'reject-request', commandId: ask2.command.id, reason: '重复' });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.data));
  assert.ok(rejected.data.resolved.some((row) => String(row.line).includes('未通过')), '拒绝结果进快照');

  const one = await invoke('GET', `/skills?id=${id}&entry=${entryId}`);
  assert.equal(one.status, 200);
  assert.match(one.data.entry.body, /没话就安静/);
  assert.equal(one.data.entry.whenToUse, '群里冷场时看这条', '读详情带 whenToUse；P58-R6');

  // 程序技巧：先存草稿，主人启用前 run 必须被拒；启用后纯函数可运行。
  const program = await invoke('POST', `/skills?id=${id}`, {
    action: 'save', title: '算加法', summary: '输入两个数求和', scope: 'global', kind: 'program',
    code: 'module.exports = async function run(input) { return { sum: Number(input.a) + Number(input.b) }; }',
    inputExample: '{"a":2,"b":3}',
  });
  assert.equal(program.status, 200, JSON.stringify(program.data));
  const programId = program.data.entry.id;
  assert.equal(program.data.entry.kind, 'program');
  assert.equal(program.data.entry.enabled, false, '新程序默认是草稿');
  const draftRead = await invoke('GET', `/skills?id=${id}&entry=${programId}`);
  assert.equal(draftRead.status, 200);
  assert.match(draftRead.data.entry.code, /module\.exports/);

  const disabledRun = await invoke('POST', `/skills?id=${id}`, { action: 'run', id: programId, input: { a: 2, b: 3 } });
  assert.equal(disabledRun.status, 400);
  assert.equal(disabledRun.data.code, 'SKILL_PROGRAM_DISABLED');
  const enabled = await invoke('POST', `/skills?id=${id}`, { action: 'set-enabled', id: programId, enabled: true });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data));
  const run = await invoke('POST', `/skills?id=${id}`, { action: 'run', id: programId, input: { a: 2, b: 3 } });
  assert.equal(run.status, 200, JSON.stringify(run.data));
  assert.deepEqual(JSON.parse(run.data.output), { sum: 5 });
  const programDeleted = await invoke('POST', `/skills?id=${id}`, { action: 'delete', id: programId });
  assert.equal(programDeleted.status, 200, JSON.stringify(programDeleted.data));

  const bad = await invoke('POST', `/skills?id=${id}`, { action: 'save', title: '坏技巧', body: '令牌 sk-abcdefghijklmnopqrstuvwx' });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, 'SKILL_PRIVACY');

  const deleted = await invoke('POST', `/skills?id=${id}`, { action: 'delete', id: entryId });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.ok(!deleted.data.entries.some((item) => item.id === entryId), '已归档不再列出');

  // P4-R5：语言模式技巧——正文只读，技巧页只编辑对话参考。
  const langInit = await invoke('POST', '/prompt-modules?platform=qq', { platform: 'qq', action: 'language-init' });
  assert.equal(langInit.status, 200, JSON.stringify(langInit.data));
  const langList = await invoke('GET', `/skills?id=${id}`);
  assert.ok(langList.data.entries.some((item) => item.id === 'lang-sim-owner' && item.languageMode === true), '技巧列表带语言模式标记');
  assert.ok(langList.data.stats.languageModes >= 6, 'stats 带语言模式数量');
  const langRead = await invoke('GET', `/skills?id=${id}&entry=lang-sim-owner`);
  assert.equal(langRead.status, 200, JSON.stringify(langRead.data));
  assert.equal(langRead.data.entry.languageMode, true);
  assert.equal(langRead.data.entry.bodyLocked, true);
  assert.match(langRead.data.entry.examples.raw, /^#/);
  assert.ok(langRead.data.entry.examples.total >= 2);
  const savedExamples = await invoke('POST', `/skills?id=${id}`, {
    action: 'save-examples', id: 'lang-sim-owner',
    text: '# 注释\n{"user":"甲","assistant":"乙"}\n',
  });
  assert.equal(savedExamples.status, 200, JSON.stringify(savedExamples.data));
  assert.equal(savedExamples.data.entry.examples.total, 1);
  const lockedBody = await invoke('POST', `/skills?id=${id}`, { action: 'save', id: 'lang-sim-owner', title: '改正文', body: '不该保存' });
  assert.equal(lockedBody.status, 409);
  assert.equal(lockedBody.data.code, 'SKILL_LANGUAGE_LOCKED');
  const lockedDelete = await invoke('POST', `/skills?id=${id}`, { action: 'delete', id: 'lang-sim-owner' });
  assert.equal(lockedDelete.status, 409);
  assert.equal(lockedDelete.data.code, 'SKILL_LANGUAGE_LOCKED');
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tempDsh, { recursive: true, force: true }); } catch {}
}
console.log('✓ test-skills');
process.exit(0);
