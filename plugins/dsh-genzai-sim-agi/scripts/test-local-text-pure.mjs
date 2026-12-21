#!/usr/bin/env node
/**
 * test-local-text-pure.mjs —— P37-R3：本地文字纯逻辑契约。
 *
 * 钉住：配置夹取、角色别名、任务目标、Ollama 模型归一、优先级/限频/队列/超时、
 * baseUrl 只允许回环。
 */
import assert from 'node:assert/strict';
import {
  DEFAULT_LOCAL_TEXT,
  LOCAL_ROLES,
  LOCAL_TASKS,
  formatBytes,
  isLoopbackUrl,
  normalizeLocalTextConfig,
  normalizeOllamaTags,
  normalizeRoles,
  normalizeSource,
  pickNextJob,
  priorityFor,
  rateLimitDecision,
  resolveTaskModel,
  timeoutFor,
} from '../lib/local-text.js';

// 1) 默认配置
const defaults = normalizeLocalTextConfig({});
assert.equal(defaults.enabled, true);
assert.equal(defaults.defaultModel, 'qwen2.5:7b-instruct');
assert.equal(defaults.timeoutMs, 120000);
assert.equal(defaults.lowTimeoutMs, 45000);
assert.equal(defaults.queueWaitMs, 60000);
assert.equal(defaults.launchMode, 'serve', 'P53-R12：Ollama 默认 serve（0 控制台）');
assert.equal(defaults.tasks.memoryTitle, 'local');
assert.equal(defaults.tasks.petChat, '');
assert.equal(defaults.limits.work, 6);
assert.equal(defaults.roles.main, true);

// 2) 夹取与未知键丢弃
const clamped = normalizeLocalTextConfig({
  enabled: false,
  timeoutMs: 1,
  lowTimeoutMs: 999999,
  queueWaitMs: -5,
  limits: { main: 999, work: -3, qq: 4, bili: 'x' },
  tasks: { memoryTitle: 'local', characterCard: '', cardExtract: 'qwen2.5:7b-instruct' },
  roles: { main: false, work: 'yes', qq: true },
  evil: 'ignored',
}, { roles: { work: false } });
assert.equal(clamped.enabled, false);
assert.equal(clamped.timeoutMs, 30000);
assert.equal(clamped.lowTimeoutMs, 120000);
assert.equal(clamped.queueWaitMs, 5000);
assert.equal(clamped.limits.main, 120);
assert.equal(clamped.limits.work, 0);
assert.equal(clamped.limits.qq, 4);
assert.equal(clamped.limits.bili, 3);
assert.equal(clamped.tasks.characterCard, '');
assert.equal(clamped.tasks.cardExtract, 'qwen2.5:7b-instruct');
assert.equal(clamped.roles.main, false);
assert.equal(clamped.roles.work, false, '外部 roles 覆盖 raw.roles');
assert.equal(clamped.roles.qq, true);
assert.equal('evil' in clamped, false);

// 3) 角色别名
assert.equal(normalizeSource('main'), 'main');
assert.equal(normalizeSource('work-safe'), 'work');
assert.equal(normalizeSource('work-danger'), 'work');
assert.equal(normalizeSource('QQ'), 'qq');
assert.equal(normalizeSource('task'), 'task');
assert.equal(normalizeSource('nope'), '');
assert.deepEqual(normalizeRoles({ main: false, qq: false }), { main: false, work: true, qq: false, bili: true });

// 4) 任务目标
const config = normalizeLocalTextConfig({
  defaultModel: 'qwen2.5:7b-instruct',
  tasks: { memoryTitle: 'local', characterCard: 'deepseek-r1:8b', cardExtract: '', personaSplit: 'local' },
});
assert.deepEqual(resolveTaskModel(config, 'memoryTitle', ['qwen2.5:7b-instruct']), { model: 'qwen2.5:7b-instruct', reason: 'local' });
assert.deepEqual(resolveTaskModel(config, 'characterCard', ['deepseek-r1:8b']), { model: 'deepseek-r1:8b', reason: 'local' });
assert.deepEqual(resolveTaskModel(config, 'cardExtract', []), { model: '', reason: 'cloud' });
assert.deepEqual(resolveTaskModel(config, 'memoryTitle', ['other:1']), { model: '', reason: 'missing' });
assert.deepEqual(resolveTaskModel({ ...config, enabled: false }, 'memoryTitle', []), { model: '', reason: 'disabled' });
assert.deepEqual(resolveTaskModel(config, 'nope', []), { model: '', reason: 'unknown' });

// 5) 模型归一
const models = normalizeOllamaTags({
  models: [
    { name: 'qwen2.5:7b-instruct', size: 4.7 * 1024 ** 3, modified_at: 't', details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M', family: 'qwen2' } },
    { name: 'qwen2.5:7b-instruct', size: 1, details: {} },
    { model: 'deepseek-r1:8b', size: 5.2 * 1024 ** 3, details: { parameter_size: '8.0B' } },
  ],
}, { models: [{ name: 'qwen2.5:7b-instruct', size_vram: 4.7 * 1024 ** 3, expires_at: 'later' }] });
assert.equal(models.length, 2, '同名只留一条');
assert.equal(models[0].id, 'qwen2.5:7b-instruct');
assert.equal(models[0].loaded, true);
assert.equal(models[0].params, '7.6B');
assert.equal(models[0].quantization, 'Q4_K_M');
assert.equal(models[0].family, 'qwen2');
assert.equal(models[0].sizeVram, 4.7 * 1024 ** 3);
assert.equal(models[1].id, 'deepseek-r1:8b');
assert.equal(models[1].loaded, false);
assert.equal(formatBytes(0), '—');
assert.match(formatBytes(4.7 * 1024 ** 3), /^4\.70 GB$/);

// 6) 优先级 / 限频 / 队列
assert.equal(priorityFor('main'), 3);
assert.equal(priorityFor('work-safe'), 2);
assert.equal(priorityFor('qq'), 1);
assert.equal(priorityFor('task'), 1);
assert.equal(priorityFor('bili'), 0);
assert.equal(priorityFor('nope'), -1);
assert.equal(LOCAL_ROLES.length, 4);
assert.equal(LOCAL_TASKS.length, 5);

const now = 1_000_000;
assert.deepEqual(rateLimitDecision([], now, 0), { allowed: true, retryAfterMs: 0, timestamps: [] });
let r = rateLimitDecision([now - 1000, now - 2000], now, 4);
assert.equal(r.allowed, true);
assert.equal(r.timestamps.length, 3, '放行时要把本次记进窗口');
r = rateLimitDecision([now - 1000, now - 2000, now - 3000, now - 4000], now, 4);
assert.equal(r.allowed, false);
assert.ok(r.retryAfterMs > 0);
r = rateLimitDecision([now - 61000, now - 1000], now, 1);
assert.equal(r.allowed, false);
assert.equal(r.timestamps.length, 1, '窗口外的旧记录应被清掉');

const next = pickNextJob([
  { id: 'bili', priority: 0, enqueuedAt: 1 },
  { id: 'main', priority: 3, enqueuedAt: 3 },
  { id: 'qq', priority: 1, enqueuedAt: 2 },
  { id: 'work', priority: 2, enqueuedAt: 4 },
]);
assert.equal(next.id, 'main');
const tie = pickNextJob([
  { id: 'q1', priority: 1, enqueuedAt: 2 },
  { id: 'q2', priority: 1, enqueuedAt: 1 },
]);
assert.equal(tie.id, 'q2');
assert.equal(timeoutFor('main', defaults), 120000);
assert.equal(timeoutFor('qq', defaults), 45000);
assert.equal(timeoutFor('task', defaults), 45000);

// 7) baseUrl 只允许本机
for (const ok of ['http://127.0.0.1:11434', 'http://localhost:11434', 'http://[::1]:11434']) assert.equal(isLoopbackUrl(ok), true, ok);
for (const bad of ['https://example.com', 'ftp://127.0.0.1', 'http://192.168.1.2:11434', '', 'not-a-url']) assert.equal(isLoopbackUrl(bad), false, bad);

console.log('✅ test-local-text-pure 通过');
