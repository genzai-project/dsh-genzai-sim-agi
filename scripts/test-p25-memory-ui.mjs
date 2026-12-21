#!/usr/bin/env node
/** test-p25-memory-ui.mjs —— 控制台记忆接口：清晰度/遗忘/关键灰卡/数字生命卡/恢复。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p25-ui-'));
const tempDsh = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p25-ui-dsh-'));
fs.mkdirSync(path.join(tempRoot, 'src'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'roles'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'src', 'bridge.js'), '// fixture\n');
fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify({ ownerQQ: '10001', allow: { private: ['10001'], groups: [] } }, null, 2));
process.env.SURFCORE_ROOT = tempRoot;
process.env.DSH_HOME = tempDsh;
process.env.USERPROFILE = tempDsh;
process.env.SURFCORE_SKIP_AUTOSTART = '1';
process.env.SURFCORE_DISABLE_MEMORY_TIMER = '1';
process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION = '1';
process.env.SURFCORE_DISABLE_PLATFORM_RESTART = '1';

const { apply } = await import('../plugins/dsh-genzai-sim-agi/lib/index.js');
const store = await import('../src/character-persona.js');
const memory = await import('../src/memory-v2.js');
const write = await import('../src/memory-write-service.js');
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
  const created = await invoke('POST', '/characters', { action: 'create', name: '记忆UI测试', load: true });
  const id = created.data.created?.character?.id;
  assert.ok(id, JSON.stringify(created.data));
  const charDir = store.characterPaths(id).dir;
  const now = new Date().toISOString();

  // 短时：默认 10、未命名、可调、可遗忘。
  const s = write.appendShortMemory(charDir, { key: 'private:1', kind: 'private', text: '短时 UI 测试', at: now }, { now: Date.now() });
  assert.equal(s.ok, true, JSON.stringify(s));
  let short = await invoke('GET', `/memory-v2?id=${id}&layer=short&limit=10`);
  assert.equal(short.status, 200, JSON.stringify(short.data));
  assert.equal(short.data.rounds[0].clarity, 10);
  assert.equal(short.data.rounds[0].unnamed, true);
  assert.ok(short.data.stats.clarity?.short, 'stats 应带清晰度分布');

  const roundId = short.data.rounds[0].id;
  const set4 = await invoke('POST', `/memory-v2?id=${id}`, { action: 'set-clarity', layer: 'short', id: roundId, value: 4 });
  assert.equal(set4.status, 200, JSON.stringify(set4.data));
  short = await invoke('GET', `/memory-v2?id=${id}&layer=short&limit=10`);
  assert.equal(short.data.rounds[0].clarity, 4);

  const forget = await invoke('POST', `/memory-v2?id=${id}`, { action: 'forget', layer: 'short', id: roundId });
  assert.equal(forget.status, 200, JSON.stringify(forget.data));
  short = await invoke('GET', `/memory-v2?id=${id}&layer=short&limit=10`);
  assert.equal(short.data.rounds[0].clarity, 3);

  // 拖到 0：立即归档；数字生命卡能看到；恢复回原层 8。
  const zero = await invoke('POST', `/memory-v2?id=${id}`, { action: 'set-clarity', layer: 'short', id: roundId, value: 0 });
  assert.equal(zero.status, 200, JSON.stringify(zero.data));
  assert.ok((zero.data.swept?.archivedShort ?? 0) >= 1, '0 分应立即归档');
  short = await invoke('GET', `/memory-v2?id=${id}&layer=short&limit=10`);
  assert.ok(!short.data.rounds.some((item) => item.id === roundId), '归档后短时不应再有这轮');
  const digitalShort = await invoke('GET', `/memory-v2?id=${id}&layer=digital&limit=20`);
  assert.ok(digitalShort.data.items.some((item) => item.id === roundId), '0 分应进数字生命卡');
  const restoreShort = await invoke('POST', `/memory-v2?id=${id}`, { action: 'restore', archiveId: roundId });
  assert.equal(restoreShort.status, 200, JSON.stringify(restoreShort.data));
  short = await invoke('GET', `/memory-v2?id=${id}&layer=short&limit=10`);
  const restoredRound = short.data.rounds.find((item) => item.id === roundId);
  assert.ok(restoredRound, '恢复后短时应回来');
  assert.equal(restoredRound.clarity, 8);

  // 长时：遗忘到 3。
  const long = write.appendLongMemory(charDir, { title: '长时 UI', review: '一段经过', thought: '一个想法' }, { now: Date.now() });
  assert.equal(long.ok, true, JSON.stringify(long));
  let longList = await invoke('GET', `/memory-v2?id=${id}&layer=long&limit=10`);
  assert.equal(longList.data.records[0].clarity, 10);
  const forgetLong = await invoke('POST', `/memory-v2?id=${id}`, { action: 'forget', layer: 'long', id: long.entry.id });
  assert.equal(forgetLong.status, 200, JSON.stringify(forgetLong.data));
  longList = await invoke('GET', `/memory-v2?id=${id}&layer=long&limit=10`);
  assert.equal(longList.data.records[0].clarity, 3);

  // 关键：遗忘申请 → 灰卡 → 强制归档 → 数字生命卡 → 恢复。
  const key = write.appendKeyMemory(charDir, { category: 'moved', title: '关键 UI', summary: '一次关键', story: '正文' }, { source: 'owner' });
  assert.equal(key.ok, true, JSON.stringify(key));
  const keyId = key.entry.id;
  const consoleAdd = await invoke('POST', `/memory-v2?id=${id}`, { action: 'add-key', category: 'moved', title: '控制台不该再写', summary: 'x', story: 'y' });
  assert.equal(consoleAdd.status, 400, 'P26：控制台不再手动新增关键记忆');
  assert.equal(consoleAdd.data.code, 'MEMORY_ADD_DISABLED');
  const req = await invoke('POST', `/memory-v2?id=${id}`, { action: 'forget', layer: 'critical', id: keyId });
  assert.equal(req.status, 200, JSON.stringify(req.data));
  let crit = await invoke('GET', `/memory-v2?id=${id}&layer=critical&limit=10`);
  const row = crit.data.records.find((item) => item.id === keyId);
  assert.equal(row.forgetPending, true, '关键卡应变灰/pending');
  assert.ok(crit.data.forgetRequests.some((item) => item.memoryId === keyId && item.status === 'pending'));

  const force = await invoke('POST', `/memory-v2?id=${id}`, { action: 'force-forget', layer: 'critical', id: keyId });
  assert.equal(force.status, 200, JSON.stringify(force.data));
  assert.equal(memory.readCritical(charDir, keyId), null);
  const digital = await invoke('GET', `/memory-v2?id=${id}&layer=digital&limit=20`);
  assert.equal(digital.status, 200, JSON.stringify(digital.data));
  assert.ok(digital.data.items.some((item) => item.id === keyId), '归档应出现在数字生命卡');
  assert.ok(digital.data.stats.digital.total >= 1);

  const restore = await invoke('POST', `/memory-v2?id=${id}`, { action: 'restore', archiveId: keyId });
  assert.equal(restore.status, 200, JSON.stringify(restore.data));
  assert.ok(memory.readCritical(charDir, keyId), '恢复后关键记忆应回到分类目录');
  const digital2 = await invoke('GET', `/memory-v2?id=${id}&layer=digital&limit=20`);
  assert.ok(!digital2.data.items.some((item) => item.id === keyId), '恢复后应从数字生命卡移除');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
  fs.rmSync(tempDsh, { recursive: true, force: true });
}

console.log('✅ test-p25-memory-ui: 全部通过');
