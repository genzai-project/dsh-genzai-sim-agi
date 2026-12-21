#!/usr/bin/env node
/** test-memory-v2.mjs —— 四层记忆后端契约（离线）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memv2-'));
const tempDsh = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memv2-dsh-'));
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
const { apply } = await import('../lib/index.js');
const store = await import('../../../src/character-persona.js');
const memory = await import('../../../src/memory-v2.js');
const { appendLongMemory, appendKeyMemory } = await import('../../../src/memory-write-service.js');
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
  const created = await invoke('POST', '/characters', { action: 'create', name: '记忆测试', load: true });
  const id = created.data.created?.character?.id;
  const paths = store.characterPaths(id);
  // 旧记忆卡 → 长时迁移（首次 GET 自动跑）
  fs.writeFileSync(paths.memoryJson, JSON.stringify({
    version: 1, records: [{ id: 'old1', text: '旧记忆：一起看海', title: '看海', createdAt: '2026-10-01T12:00:00.000Z', tags: ['owner'], platform: 'qq', scope: 'qq', isOwner: true, conversationKey: 'group:123', groupId: '123' }],
  }));

  const initial = await invoke('GET', `/memory-v2?id=${id}&layer=long`);
  assert.equal(initial.status, 200, JSON.stringify(initial.data));
  assert.ok(initial.data.records.some((item) => /旧记忆/.test(item.review)), '旧记忆没有迁移到长时');
  assert.ok(initial.data.stats.long >= 1, '长时统计不对');

  // P26：控制台不再手动新增，直接写底层服务造数据。
  const long = appendLongMemory(paths.dir, {
    title: '一起吃饭的晚上', place: ['家里'], people: ['主人'], tags: ['开心'],
    review: '今天一起吃了饭', thought: '很安心', scope: 'group:123',
  }, { source: 'owner' });
  assert.equal(long.ok, true, JSON.stringify(long));
  const longId = long.entry.id;
  assert.equal(long.entry.title, '一起吃饭的晚上');
  assert.deepEqual(long.entry.place, ['家里']);
  assert.deepEqual(long.entry.people, ['主人']);
  const autoLong = appendLongMemory(paths.dir, { review: '昨天整理书架，翻到一张旧车票。' }, { source: 'owner' });
  assert.equal(autoLong.ok, true, JSON.stringify(autoLong));
  assert.ok(autoLong.entry.title, '没给 title 的长时日记应自动补标题');
  assert.ok(autoLong.entry.title.length <= 18);

  const key = appendKeyMemory(paths.dir, {
    category: 'moved', title: '一次关于记忆的讨论', style: '信件',
    time: ['2026-10-02 20:00'], place: ['家里'], people: ['主人'],
    summary: '第一次一起做饭', story: '亲爱的记忆：那天我们一起切菜，最后饭很好吃。', scope: 'group:123',
  }, { source: 'owner' });
  assert.equal(key.ok, true, JSON.stringify(key));
  const keyId = key.entry.id;
  assert.equal(key.entry.title, '一次关于记忆的讨论');
  assert.equal(key.entry.style, '信件');
  assert.match(key.entry.story, /切菜/);
  const disabledLong = await invoke('POST', `/memory-v2?id=${id}`, { action: 'add-long', review: '控制台不应再写' });
  assert.equal(disabledLong.status, 400, JSON.stringify(disabledLong.data));
  assert.equal(disabledLong.data.code, 'MEMORY_ADD_DISABLED');

  const longGet = await invoke('GET', `/memory-v2?id=${id}&layer=long&limit=10`);
  assert.ok(longGet.data.records.some((item) => item.id === longId));

  const crit = await invoke('GET', `/memory-v2?id=${id}&layer=critical`);
  assert.ok(crit.data.records.some((item) => item.id === keyId));
  const critOne = await invoke('GET', `/memory-v2?id=${id}&layer=critical&entry=${keyId}`);
  assert.equal(critOne.status, 200, JSON.stringify(critOne.data));
  assert.match(critOne.data.entry.story, /切菜/);
  assert.equal(critOne.data.entry.title, '一次关于记忆的讨论');

  const comment = await invoke('POST', `/memory-v2?id=${id}`, { action: 'add-comment', id: keyId, text: '这句要记住。' });
  assert.equal(comment.status, 200, JSON.stringify(comment.data));
  assert.equal(comment.data.comment.author, '主人');
  assert.equal(comment.data.comment.authorType, 'owner');
  const critWithComments = await invoke('GET', `/memory-v2?id=${id}&layer=critical&entry=${keyId}`);
  assert.equal(critWithComments.data.comments.length, 1);
  const critList = await invoke('GET', `/memory-v2?id=${id}&layer=critical`);
  assert.equal(critList.data.records.find((item) => item.id === keyId).commentCount, 1);

  // 短时：一轮对话一张卡；标题缓存只动 sidecar。
  // 时间不用写死：短时注入默认只看最近 48 小时，写死日期过两天就会掉出窗口（2026-11-15 修）。
  const shortAt = (minusMinutes) => new Date(Date.now() - minusMinutes * 60000).toISOString();
  memory.appendShortTerm(paths.dir, { id: 'st-a', at: shortAt(150), key: 'private:123', kind: 'private', source: 'inbound', speaker: '主人', isOwner: true, text: '在吗' });
  memory.appendShortTerm(paths.dir, { id: 'st-b', at: shortAt(149), key: 'private:123', kind: 'private', source: 'self', speaker: '她', isSelf: true, text: '在。' });
  memory.appendShortTerm(paths.dir, { id: 'st-c', at: shortAt(40), key: 'private:123', kind: 'private', source: 'inbound', speaker: '主人', isOwner: true, text: '新话题' });
  const shortList = await invoke('GET', `/memory-v2?id=${id}&layer=short&gap=30&limit=10`);
  assert.equal(shortList.status, 200, JSON.stringify(shortList.data));
  assert.equal(shortList.data.rounds.length, 2, '30 分钟间隔应分成两轮');
  assert.equal(shortList.data.rounds[0].id, 'st-a');
  assert.equal(shortList.data.rounds[0].messageCount, 2);
  assert.equal(shortList.data.gapMinutes, 30);
  assert.ok(Array.isArray(shortList.data.conversations), '短时应返回会话分组');
  const conv = shortList.data.conversations.find((item) => item.key === 'private:123');
  assert.ok(conv && conv.count === 2, 'private:123 应有 2 轮');
  const stats = shortList.data.stats;
  assert.equal(stats.shortRounds, 2, '四层 stats 应统一携带 shortRounds');
  assert.ok(stats.bytes.total > 0, '统计应返回内存占用');
  assert.ok(stats.bytes.short > 0 && stats.bytes.long > 0 && stats.bytes.critical > 0, '分层字节占用缺失');
  assert.equal(stats.inject.short.chars, 0, '短时清单不应再注入');
  assert.ok(stats.inject.total.chars > 0, '应只剩记忆入口');
  assert.equal(stats.inject.short.tokens, 0, '短时清单不应计 token');
  assert.ok(stats.inject.short.budget > 0, '注入预算缺失');
  assert.equal(stats.inject.total.tokens, Math.ceil(stats.inject.total.chars / 2));
  const longStats = await invoke('GET', `/memory-v2?id=${id}&layer=long&limit=10&gap=30`);
  assert.equal(longStats.data.stats.shortRounds, 2, '长时层也应返回同一个 shortRounds');
  const cached = memory.writeShortTermTitle(paths.dir, 'st-a', '在吗的晚上');
  assert.equal(cached.title, '在吗的晚上');
  assert.equal(memory.readShortTermTitles(paths.dir).entries['st-a'].title, '在吗的晚上');
  const cachedTitle = await invoke('POST', `/memory-v2?id=${id}`, { action: 'title-short', roundId: 'st-a', gapMinutes: 30 });
  assert.equal(cachedTitle.status, 200, JSON.stringify(cachedTitle.data));
  assert.equal(cachedTitle.data.cached, true);
  assert.equal(cachedTitle.data.title, '在吗的晚上');

  // P46：控制台短时 key=console / kind=console，场景「主循环」；只给主循环和 QQ 主人私聊。
  memory.appendShortTerm(paths.dir, {
    id: 'st-console-1', at: shortAt(10), key: 'console', kind: 'console',
    source: 'self', speaker: '她', isSelf: true, text: '控制台第一句',
  });
  memory.appendShortTerm(paths.dir, {
    id: 'st-console-2', at: shortAt(9), key: 'console', kind: 'console',
    source: 'inbound', speaker: '主人', isOwner: true, text: '主人在控制台说话',
  });
  const consoleRecords = memory.readShortTerm(paths.dir, { key: 'console', hours: 24 * 365 });
  assert.equal(consoleRecords.length, 2, 'console key 应能读到两条');
  assert.equal(consoleRecords[0].kind, 'console', 'kind=console 不被回落成 group');
  const consoleRound = memory.groupShortTermRounds(consoleRecords, { gapMinutes: 30 })[0];
  assert.equal(consoleRound.scene, '主循环');
  assert.equal(consoleRound.kind, 'console');
  assert.equal(memory.memoryV2Stats(paths.dir).console, 2, 'stats.console 条数');
  assert.deepEqual(memory.shortKeysFor({ id: 'main' }, ''), [], '主循环仍为全部可见');
  // P74-R3：主人 QQ 私聊（管理员面）默认也只读本会话，不再自动带 console（按需查询在 R4）。
  assert.deepEqual(memory.shortKeysFor({ id: 'qq' }, 'private:10001', { ownerQQ: '10001' }), ['private:10001']);
  assert.deepEqual(memory.shortKeysFor({ id: 'qq' }, 'private:20002', { ownerQQ: '10001' }), ['private:20002']);
  assert.deepEqual(memory.shortKeysFor({ id: 'qq' }, 'group:123', { ownerQQ: '10001' }), ['group:123']);
  assert.deepEqual(memory.shortKeysFor({ id: 'bili' }, 'bili', { ownerQQ: '10001' }), ['bili', 'bili-dm']);
  assert.equal(memory.roundVisibleForKey({ key: 'console' }, { id: 'qq' }, 'private:10001', { ownerQQ: '10001' }), false, 'P74-R3：主人 QQ 私聊不再自动读 console');
  assert.equal(memory.roundVisibleForKey({ key: 'console' }, { id: 'qq' }, 'group:123', { ownerQQ: '10001' }), false);
  assert.equal(memory.roundVisibleForKey({ key: 'console' }, { id: 'bili' }, 'bili', { ownerQQ: '10001' }), false);
  assert.equal(memory.roundVisibleForKey({ key: 'console' }, { id: 'work' }, '', { excludeKeys: ['console'] }), false, '工作面可用 excludeKeys 排除 console');
  assert.equal(memory.roundVisibleForKey({ key: 'console' }, { id: 'main' }, '', { excludeKeys: [] }), true, '主循环默认仍可见 console');
  const consolePage = await invoke('GET', `/memory-v2?id=${id}&layer=short&gap=30&limit=20`);
  assert.equal(consolePage.data.stats.console, 2, '页面 stats 应带 console');
  assert.ok(consolePage.data.rounds.some((round) => round.key === 'console' && round.scene === '主循环'), '短时页应能看到主循环轮次');
  assert.ok(consolePage.data.conversations.some((item) => item.key === 'console' && item.label === '主循环'), '会话分组应包含主循环');

  // P59-R20：「瞬时」三个数来自真实 console-log（只读统计；没有文件时 null）。
  const { appendConsoleRecord } = await import('../lib/console-chat-store.js');
  appendConsoleRecord(paths.dir, { role: 'owner', text: '你好呀' });
  appendConsoleRecord(paths.dir, { role: 'assistant', text: '在呢' });
  const consoleView = await invoke('GET', `/memory-v2/inject-view?id=${id}&face=main`);
  assert.equal(consoleView.status, 200, JSON.stringify(consoleView.data));
  assert.ok(consoleView.data.console && typeof consoleView.data.console === 'object', 'inject-view 应带 console 统计');
  assert.equal(consoleView.data.console.events, 2, 'console.events = 两个有效记录');
  assert.ok(consoleView.data.console.bytes > 0, 'console.bytes 应大于 0');
  assert.equal(consoleView.data.console.bodyTokens, 3, 'console.bodyTokens = ceil((3+2)/2)');
  const emptyView = await invoke('GET', `/memory-v2/inject-view?id=${id}&face=main`);
  assert.deepEqual(emptyView.data.console, consoleView.data.console, '统计是只读的，多次读一致');

  const pureRounds = memory.groupShortTermRounds([
    { id: 'p1', at: '2026-11-13T10:00:00.000Z', key: 'private:1', kind: 'private', speaker: '主人', isOwner: true, text: 'a' },
    { id: 'p2', at: '2026-11-13T10:01:00.000Z', key: 'private:1', kind: 'private', speaker: '她', isSelf: true, text: 'b' },
    { id: 'p3', at: '2026-11-13T10:40:00.000Z', key: 'private:1', kind: 'private', speaker: '主人', isOwner: true, text: 'c' },
  ], { gapMinutes: 30 });
  assert.equal(pureRounds.length, 2);
  assert.equal(pureRounds[0].id, 'p1');
  assert.equal(memory.shortRoundById([
    { id: 'p1', at: '2026-11-13T10:00:00.000Z', key: 'private:1', kind: 'private', speaker: '主人', text: 'a' },
  ], 'p1').messages.length, 1);
  assert.equal(memory.searchShortTermRounds(pureRounds, 'c').length, 1);

  const search = await invoke('GET', `/memory-v2?id=${id}&layer=all&q=${encodeURIComponent('做饭')}`);
  assert.ok(search.data.critical.length >= 1, '关键搜索没有命中');

  // 控制台新增已移除；隐私扫描由 test-model-tool-privacy 覆盖。

  const archived = await invoke('POST', `/memory-v2?id=${id}`, { action: 'archive', layer: 'critical', id: keyId });
  assert.equal(archived.status, 200, JSON.stringify(archived.data));
  const critAfter = await invoke('GET', `/memory-v2?id=${id}&layer=critical`);
  assert.equal(critAfter.data.records.some((item) => item.id === keyId), false, '归档后关键索引不应还有它');

  const archiveLong = await invoke('POST', `/memory-v2?id=${id}`, { action: 'archive', layer: 'long', id: longId });
  assert.equal(archiveLong.status, 200);
  const longAfter = await invoke('GET', `/memory-v2?id=${id}&layer=long&limit=20`);
  assert.equal(longAfter.data.records.some((item) => item.id === longId), false, '归档后长时列表不应还有它');
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tempDsh, { recursive: true, force: true }); } catch {}
}
console.log('✓ test-memory-v2');
process.exit(0);
