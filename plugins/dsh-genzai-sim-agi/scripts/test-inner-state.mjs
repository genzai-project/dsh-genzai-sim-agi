#!/usr/bin/env node
/** test-inner-state.mjs —— 内心活动后端契约（离线）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-inner-'));
const tempDsh = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-inner-dsh-'));
fs.mkdirSync(path.join(tempRoot, 'src'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'roles'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'src', 'bridge.js'), '// fixture\n');
fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify({
  ownerQQ: '10001',
  allow: { private: ['10001'], groups: [] },
  characterHome: { thoughts: { pinSlots: 2, maxTokens: 500 } },
}, null, 2));
process.env.SURFCORE_ROOT = tempRoot;
process.env.DSH_HOME = tempDsh;
process.env.USERPROFILE = tempDsh;
process.env.SURFCORE_SKIP_AUTOSTART = '1';
process.env.SURFCORE_DISABLE_MEMORY_TIMER = '1';
process.env.SURFCORE_DISABLE_CHARACTER_MIGRATION = '1';
process.env.SURFCORE_DISABLE_PLATFORM_RESTART = '1';
const { apply } = await import('../lib/index.js');
const store = await import('../../../src/character-persona.js');
const {
  normalizeInnerState, addPlan, updatePlan, removePlan,
  completedBuckets, clearCompletedPlans, DEFAULT_PLAN_CAPS,
  setEmotion, setFeeling, renderInnerState, innerStats,
  MOOD_SCALE_LABELS, moodScaleBands, emotionBand, feelingBand,
  addThought, thoughtsStats,
} = await import('../../../src/inner-state.js');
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
  const created = await invoke('POST', '/characters', { action: 'create', name: '内心测试', load: true });
  const id = created.data.created?.character?.id;
  const dir = store.characterPaths(id).dir;
  let got = await invoke('GET', `/inner-state?id=${id}`);
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assert.equal(got.data.state.emotions.base.happiness.value, 300);
  assert.equal(got.data.state.feelings.base.justice, 0);
  assert.ok(got.data.state.thoughts && Array.isArray(got.data.state.thoughts.pinned), '内心活动带心念结构');
  assert.equal(got.data.schema.thoughts.pinSlots, 2, '心念置顶槽位来自配置');
  assert.equal(got.data.schema.thoughts.maxTokens, 500, '心念预算来自配置');
  assert.equal(got.data.schema.thoughts.itemChars, 300, '单条上限写进 schema');
  assert.equal(got.data.thoughtsStats.total, 0, '新角色心念为空');
  assert.equal(got.data.thoughtsStats.budget, 500, '统计带回预算');
  assert.deepEqual(got.data.schema.moodScale.labels, [...MOOD_SCALE_LABELS], 'schema 应返回七档刻度');
  assert.equal(got.data.schema.moodScale.emotion.bands.length, 7);
  assert.equal(got.data.schema.moodScale.feeling.bands.length, 7);
  assert.equal(got.data.schema.moodScale.emotion.bands[0].label, '极低');
  assert.equal(got.data.schema.moodScale.emotion.bands[3].label, '一般');
  assert.equal(got.data.schema.moodScale.feeling.bands[3].min, -1);
  assert.equal(got.data.schema.moodScale.feeling.bands[3].max, 1);

  // 数值只由角色更新：主人侧 set-emotion 必须被拒绝；纯逻辑仍 clamp，模型路径不回归。
  const blockedBase = await invoke('POST', `/inner-state?id=${id}`, { action: 'set-emotion', id: 'happiness', value: 1200, short: 12, long: -99 });
  assert.equal(blockedBase.status, 400, JSON.stringify(blockedBase.data));
  assert.equal(blockedBase.data.code, 'MOOD_MODEL_ONLY');
  const clampedEmotion = setEmotion(normalizeInnerState(null), 'happiness', { value: 1200, short: 12, long: -99 });
  assert.equal(clampedEmotion.emotions.base.happiness.value, 1000);
  assert.equal(clampedEmotion.emotions.base.happiness.short, 10);
  assert.equal(clampedEmotion.emotions.base.happiness.long, -10);

  // 心念只由角色写：主人侧三个动作都必须被拒绝。
  for (const action of ['add-thought', 'update-thought', 'remove-thought']) {
    const blockedThought = await invoke('POST', `/inner-state?id=${id}`, { action, text: '主人想写一条', id: 'th-1' });
    assert.equal(blockedThought.status, 400, JSON.stringify(blockedThought.data));
    assert.equal(blockedThought.data.code, 'THOUGHT_MODEL_ONLY', `${action} 应被拒绝`);
  }
  // 模拟模型写入后，主人侧 GET 能读到（只读展示），并按配置收敛置顶槽位。
  {
    const file = store.characterPaths(id).innerState;
    let rawState = null;
    try { rawState = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    let seeded = normalizeInnerState(rawState);
    seeded = addThought(seeded, { text: '还没想好的第一条', pin: true }, Date.now(), { pinSlots: 2, maxTokens: 500 });
    seeded = addThought(seeded, { text: '还没想好的第二条', pin: true }, Date.now() + 1, { pinSlots: 2, maxTokens: 500 });
    seeded = addThought(seeded, { text: '想好一半的第三条', pin: true }, Date.now() + 2, { pinSlots: 2, maxTokens: 500 });
    seeded = addThought(seeded, { text: '随手流水', pin: false }, Date.now() + 3, { pinSlots: 2, maxTokens: 500 });
    fs.writeFileSync(file, JSON.stringify(seeded, null, 2), 'utf8');
    const readBack = await invoke('GET', `/inner-state?id=${id}`);
    assert.equal(readBack.data.state.thoughts.pinned.length, 2, '置顶按配置收敛到 2 槽');
    assert.equal(readBack.data.state.thoughts.stream.length, 2, '被降级/流水的都在流水');
    assert.equal(readBack.data.thoughtsStats.total, 4, '心念总数正确');
    assert.ok(readBack.data.thoughtsStats.tokens > 0, 'token 估算大于 0');
    assert.equal(thoughtsStats(seeded, { maxTokens: 500 }).total, 4, '纯逻辑统计一致');
  }

  // 七档刻度的边界：情绪 500 才是「一般」，情感 0 是「一般」。
  assert.equal(emotionBand(0), '极低');
  assert.equal(emotionBand(500), '一般');
  assert.equal(emotionBand(1000), '超级高');
  assert.equal(feelingBand(-10), '极低');
  assert.equal(feelingBand(0), '一般');
  assert.equal(feelingBand(10), '超级高');
  assert.equal(feelingBand(-7), '低');
  assert.equal(feelingBand(7), '高');
  assert.deepEqual(
    moodScaleBands('feeling').bands.map((band) => `${band.min}~${band.max}`),
    ['-10~-8', '-7~-5', '-4~-2', '-1~1', '2~4', '5~7', '8~10'],
  );
  assert.equal(innerStats(normalizeInnerState(null)).dominant.band, '较低');
  assert.match(renderInnerState(normalizeInnerState(null)), /快乐 300（较低；/);

  const saveTry = await invoke('POST', `/inner-state?id=${id}`, { action: 'save', state: { emotions: { base: { happiness: { value: 1000 } } } } });
  assert.equal(saveTry.status, 400, JSON.stringify(saveTry.data));
  assert.equal(saveTry.data.code, 'INNER_UNKNOWN_ACTION', '主人侧不再暴露全量写入口');

  const plan = await invoke('POST', `/inner-state?id=${id}`, { action: 'add-plan', layer: 'short', text: '今天找主人聊天' });
  assert.equal(plan.status, 200, JSON.stringify(plan.data));
  const createdPlan = plan.data.state.plans.short.find((p) => p.text.includes('找主人'));
  assert.ok(createdPlan, '规划应写入');
  assert.equal(createdPlan.importance, 5, '默认重要度应为 5（0–10）');

  // 主人把「找主人」锁到 10；模型后续 update 不得覆盖。
  const locked = await invoke('POST', `/inner-state?id=${id}`, { action: 'update-plan', id: createdPlan.id, importance: 10, importanceLocked: true, force: true });
  assert.equal(locked.status, 200, JSON.stringify(locked.data));
  const lockedPlan = locked.data.state.plans.short.find((p) => p.id === createdPlan.id);
  assert.equal(lockedPlan.importance, 10);
  assert.equal(lockedPlan.importanceLocked, true);
  const modelTry = await invoke('POST', `/inner-state?id=${id}`, { action: 'update-plan', id: createdPlan.id, importance: 1 });
  assert.equal(modelTry.data.state.plans.short.find((p) => p.id === createdPlan.id).importance, 10, '锁定的重要度不能被模型改');
  // 主人再把锁定值改成 4，为下面的排序测试腾出位置。
  await invoke('POST', `/inner-state?id=${id}`, { action: 'update-plan', id: createdPlan.id, importance: 4, importanceLocked: true, force: true });

  // 新增一条更高重要度的规划，列表按降序排在前面。
  const higher = await invoke('POST', `/inner-state?id=${id}`, { action: 'add-plan', layer: 'short', text: '先回主人消息', importance: 9 });
  assert.equal(higher.status, 200, JSON.stringify(higher.data));
  const shortList = higher.data.state.plans.short;
  assert.equal(shortList[0].text, '先回主人消息');
  assert.equal(shortList[0].importance, 9);

  // 闹钟：三档通用 alarmAt；到点由宿主叫醒，完成后自动清空。
  const alarmPlanRes = await invoke('POST', `/inner-state?id=${id}`, { action: 'add-plan', layer: 'medium', text: '记得浇花', alarmAt: '2026-11-14T09:00:00+08:00' });
  assert.equal(alarmPlanRes.status, 200, JSON.stringify(alarmPlanRes.data));
  const alarmPlan = alarmPlanRes.data.state.plans.medium.find((p) => p.text === '记得浇花');
  assert.ok(alarmPlan, '带闹钟的规划应写入');
  assert.equal(alarmPlan.alarmAt, '2026-11-14T01:00:00.000Z', 'alarmAt 应统一成 UTC ISO');
  const invalidAlarm = await invoke('POST', `/inner-state?id=${id}`, { action: 'update-plan', id: alarmPlan.id, alarmAt: 'not-a-time' });
  assert.equal(invalidAlarm.status, 200);
  assert.equal(invalidAlarm.data.state.plans.medium.find((p) => p.id === alarmPlan.id).alarmAt, '', '无效闹钟按未设处理');
  await invoke('POST', `/inner-state?id=${id}`, { action: 'update-plan', id: alarmPlan.id, alarmAt: '2026-11-14T10:00:00+08:00' });
  const alarmFired = await invoke('POST', `/inner-state?id=${id}`, { action: 'alarm-fired', id: alarmPlan.id, at: '2026-11-14T02:00:00.000Z' });
  assert.equal(alarmFired.status, 200, JSON.stringify(alarmFired.data));
  const firedPlan = alarmFired.data.state.plans.medium.find((p) => p.id === alarmPlan.id);
  assert.equal(firedPlan.alarmAt, '', '响过后清空 alarmAt');
  assert.ok(firedPlan.alarmLastFiredAt, '响过后记 lastFiredAt');
  await invoke('POST', `/inner-state?id=${id}`, { action: 'update-plan', id: alarmPlan.id, status: 'done' });

  // 主人只命名/增删；新增自定义情绪从「一般」（500）开始，请求里的 value 不生效。
  const feelAdd = await invoke('POST', `/inner-state?id=${id}`, { action: 'add-emotion', label: '期待', value: 999 });
  assert.equal(feelAdd.status, 200, JSON.stringify(feelAdd.data));
  assert.ok(feelAdd.data.state.emotions.custom.some((item) => item.label === '期待'), '自定义情绪应可新增');
  const customEmotion = feelAdd.data.state.emotions.custom.find((item) => item.label === '期待');
  const customId = customEmotion.id;
  assert.equal(customEmotion.value, 500, '新增自定义情绪应从一般开始，忽略主人传的值');
  const customSet = await invoke('POST', `/inner-state?id=${id}`, { action: 'set-emotion', id: customId, value: 900 });
  assert.equal(customSet.status, 400, JSON.stringify(customSet.data));
  assert.equal(customSet.data.code, 'MOOD_MODEL_ONLY');
  assert.equal(customSet.data.state, undefined);
  const feelRemove = await invoke('POST', `/inner-state?id=${id}`, { action: 'remove-emotion', id: customId });
  assert.equal(feelRemove.status, 200, JSON.stringify(feelRemove.data));
  assert.equal(feelRemove.data.state.emotions.custom.length, 0);

  const feelingAdd = await invoke('POST', `/inner-state?id=${id}`, { action: 'add-feeling', label: '归属感', value: 9 });
  assert.equal(feelingAdd.status, 200, JSON.stringify(feelingAdd.data));
  const customFeeling = feelingAdd.data.state.feelings.custom.find((item) => item.label === '归属感');
  assert.ok(customFeeling, '自定义情感应可新增');
  assert.equal(customFeeling.value, 0, '新增自定义情感应从一般（0）开始，忽略主人传的值');
  await invoke('POST', `/inner-state?id=${id}`, { action: 'remove-feeling', id: customFeeling.id });

  // 主人侧 set-feeling 也拒绝；纯逻辑仍 clamp。
  const blockedFeeling = await invoke('POST', `/inner-state?id=${id}`, { action: 'set-feeling', id: 'justice', value: -99 });
  assert.equal(blockedFeeling.status, 400, JSON.stringify(blockedFeeling.data));
  assert.equal(blockedFeeling.data.code, 'MOOD_MODEL_ONLY');
  const clampedFeeling = setFeeling(normalizeInnerState(null), 'justice', -99);
  assert.equal(clampedFeeling.feelings.base.justice, -10);

  // 不存在的规划要明确报错，不能静默成功。
  const missing = await invoke('POST', `/inner-state?id=${id}`, { action: 'update-plan', id: 'missing-id', status: 'done' });
  assert.equal(missing.status, 400);
  assert.equal(missing.data.code, 'PLAN_NOT_FOUND');

  // 纯逻辑：v1 的 0–100 迁到 0–10；完成窗口按 21/90/730 天。
  const legacy = normalizeInnerState({
    version: 1,
    plans: { short: [{ id: 'old', text: '旧规划', status: 'done', importance: 100, updatedAt: '2026-11-13T00:00:00.000Z' }], medium: [], long: [] },
  }, Date.parse('2026-11-13T12:00:00.000Z'));
  assert.equal(legacy.version, 4, 'inner-state 应迁到 v4');
  const migrated = normalizeInnerState({
    version: 2,
    purposeIgnoredGoals: ['g1'],
    plans: { short: [{ id: 'p', text: '前代目的规划', status: 'open', source: 'purpose', goalId: 'g1', importance: 5 }], medium: [], long: [] },
  });
  assert.equal(migrated.plans.short[0].source, 'model', '旧 purpose 规划应变成普通模型规划');
  assert.equal('goalId' in migrated.plans.short[0], false, 'v3 不再保留 goalId');
  assert.equal('purposeIgnoredGoals' in migrated, false, 'v3 不再保留 purposeIgnoredGoals');
  assert.equal(legacy.plans.short[0].importance, 10, '旧 100 应迁移为 10');
  assert.equal(legacy.plans.short[0].completedAt, '2026-11-13T00:00:00.000Z', '旧 done 用 updatedAt 补 completedAt');
  const buckets = completedBuckets(legacy, { now: Date.parse('2026-11-13T12:00:00.000Z') });
  assert.equal(buckets.short.count, 1, '21 天窗口应包含昨天完成');
  const oldDone = normalizeInnerState({
    version: 2,
    plans: { short: [{ id: 's', text: '40天前', status: 'done', importance: 5, completedAt: '2026-10-04T00:00:00.000Z' }], medium: [{ id: 'm', text: '40天前中', status: 'done', importance: 5, completedAt: '2026-10-04T00:00:00.000Z' }], long: [] },
  }, Date.parse('2026-11-13T12:00:00.000Z'));
  const oldBuckets = completedBuckets(oldDone, { now: Date.parse('2026-11-13T12:00:00.000Z') });
  assert.equal(oldBuckets.short.count, 0, '短期完成区只显示 21 天内');
  assert.equal(oldBuckets.medium.count, 1, '中期完成区显示 3 个月内');

  // 纯逻辑：每档进行中上限，满了 addPlan 不再增长。
  const cap = { short: 1, medium: 1, long: 1 };
  let capped = addPlan(normalizeInnerState(null), { layer: 'short', text: '第一条' }, 1, { caps: cap });
  capped = addPlan(capped, { layer: 'short', text: '第二条' }, 2, { caps: cap });
  assert.equal(capped.plans.short.length, 1, '达到上限后不能再加');
  const cleared = clearCompletedPlans(legacy, '', Date.parse('2026-11-13T12:00:00.000Z'));
  assert.equal(cleared.removed.length, 1, 'clear-completed 只清 done');
  assert.equal(cleared.state.plans.short.length, 0, '清完后列表为空');

  // 宿主上限：把配置里的短期上限压到 1，已有 2 条进行中，新增应会被拒绝而不是静默。
  fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify({
    ownerQQ: '10001', allow: { private: ['10001'], groups: [] },
    characterHome: { planCaps: { short: 1, medium: 1, long: 1 } },
  }, null, 2));
  const overLimit = await invoke('POST', `/inner-state?id=${id}`, { action: 'add-plan', layer: 'short', text: '超限计划' });
  assert.equal(overLimit.status, 400);
  assert.equal(overLimit.data.code, 'PLAN_LIMIT');
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tempDsh, { recursive: true, force: true }); } catch {}
}
console.log('✓ test-inner-state');
process.exit(0);
