#!/usr/bin/env node
/** 第二十刀：socialV2 config/activity/state/states 已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2InfoRoutes } from '../src/bridge/routes/social-v2-info.js';
import { readBridgeSource } from './lib/bridge-src.mjs';
import { DEFAULT_CONFIG } from '../src/config-defaults.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const s of ["url.pathname === '/api/socialV2/config'", "url.pathname === '/api/socialV2/activity'", "url.pathname === '/api/socialV2/state'", "url.pathname === '/api/socialV2/states'"]) {
  assert.ok(!bridge.includes(s), `bridge.js 仍内联 ${s}`);
}
assert.ok(bridge.includes('createSocialV2InfoRoutes'), 'bridge.js 未装配 createSocialV2InfoRoutes');

function make() {
  let socialV2 = {
    paused: false,
    conversations: new Map([
      ['group:1', { wakeConfig: { noActionCount: 1 }, unread: [1], recentMessages: [1, 2] }],
      ['private:2', { wakeConfig: {}, unread: [], recentMessages: [] }],
    ]),
  };
  const state = {
    responses: [],
    calls: [],
    cfg: {
      socialV2: {
        tools: { sendVoice: false, getPrompt: false },
        wake: { sleepMinMs: 5 },
        enabled: true,
      },
    },
    configFile: {
      socialV2: {
        tools: { sendVoice: false, getPrompt: false },
        wake: { sleepMinMs: 5 },
        enabled: true,
      },
    },
    configWrites: [],
    refreshCount: 0,
    clearCount: 0,
    saveCount: 0,
    tokenOk: true,
    sessionAllowed: true,
    toolEnabled: true,
    agentToken: 'ok',
    guard: { day: '2026-11-09', conversations: [{ key: 'group:1', wakeCount: 2 }] },
  };
  const st = {
    wakeConfig: { noActionCount: 1 },
    unread: [1], recentMessages: [1, 2],
    lastWakeReason: 'reason', lastAiReplyAt: 123,
    closure: { at: 1 },
  };
  const routes = createSocialV2InfoRoutes({
    getCfg: () => state.cfg,
    getSocialV2: () => socialV2,
    readBody: async (req) => req.body ?? {},
    log: (line) => state.calls.push(['log', line]),
    ROOT: 'C:/repo',
    readConfigObject: () => JSON.parse(JSON.stringify(state.configFile)),
    atomicWriteJson: (file, value) => state.configWrites.push({ file, value }),
    normalizeHistoryConfig: (input) => { state.calls.push(['normalizeHistory', input]); return { normalized: input }; },
    refreshAllDefaultWakeConfigsV2: () => { state.refreshCount += 1; },
    clearAllSocialV2Timers: () => { state.clearCount += 1; },
    setupSleepTimerV2: (key) => state.calls.push(['setupSleep', key]),
    scheduleProactiveCheckV2: (key) => state.calls.push(['scheduleProactive', key]),
    saveSocialV2State: () => { state.saveCount += 1; },
    agentTokenOk: () => state.tokenOk,
    v2SessionAllowed: () => state.sessionAllowed,
    v2ToolEnabled: () => state.toolEnabled,
    getSocialV2State: () => st,
    computeWakeSafetyV2: () => ({ safe: true }),
    unreadNoticeV2: () => ({ unreadNotice: 'n' }),
    closureStatus: () => ({ closed: false }),
    assessClosureV2: () => ({ verdict: 'continue', score: 1, reasons: ['r'] }),
    wakeGuardSnapshot: () => state.guard,
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return {
    state, routes, sendJson, last,
    replaceSocialV2: (value) => { socialV2 = value; },
  };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
const req = (method = 'GET', body = {}, headers = {}) => ({ method, body, headers });

// config GET
{
  const { state, routes, sendJson, last } = make();
  await routes.config(req('GET'), {}, url(), sendJson);
  assert.deepEqual(last().body.config, state.cfg.socialV2);
}

// config POST：关键归一化 / 写盘 / refresh 条件
{
  const { state, routes, sendJson, last } = make();
  await routes.config(req('POST', {
    tools: { sendVoice: 'yes', getPrompt: true },
    wake: null,
    enabled: 'yes',
    provideRecommendations: true,
    agentPreset: 123,
    history: { enabled: true },
  }), {}, url(), sendJson);
  const out = last().body.config;
  assert.equal(out.tools.sendVoice, false, 'tools 非布尔必须回落 current（默认关闭不能被打开）');
  assert.equal(out.tools.getPrompt, true);
  assert.deepEqual(out.wake, { sleepMinMs: 5 }, 'wake 传 null 必须保留 current');
  assert.equal(out.enabled, false);
  assert.equal(out.provideRecommendations, true);
  assert.equal(out.agentPreset, '123');
  assert.deepEqual(out.history, { normalized: { enabled: true } });
  assert.equal(state.configWrites.length, 1);
  assert.deepEqual(state.cfg.socialV2, out);
  assert.equal(state.refreshCount, 0, '没有 wake 默认键变化时不得刷新默认唤醒配置');
  assert.equal(state.calls.some((c) => c[0] === 'log' && /配置已更新/.test(c[1])), true);
}

// P75-R7（S2 相邻观察）：tools 归一化名单由 DEFAULT_CONFIG.socialV2.tools 派生，不漏新工具/角色之家/交付/本地文字。
{
  const { state, routes, sendJson, last } = make();
  const defaults = DEFAULT_CONFIG.socialV2.tools;
  const previouslyMissing = ['getSnapshot', 'closeConversation', 'characterCard', 'innerState', 'skills', 'deepMemory', 'sendFile', 'localText'];
  for (const key of previouslyMissing) assert.ok(Object.prototype.hasOwnProperty.call(defaults, key), `默认表登记工具开关 ${key}`);
  const currentTools = { ...state.cfg.socialV2.tools, sendFile: false, localText: false, deepMemory: false };
  state.cfg.socialV2.tools = { ...currentTools };
  state.configFile.socialV2.tools = { ...currentTools };
  const nonBoolean = Object.fromEntries(Object.keys(defaults).map((key) => [key, 'not-a-boolean']));
  nonBoolean.subsystems = 'not-a-boolean';
  nonBoolean.commands = 'not-a-boolean';
  await routes.config(req('POST', { tools: nonBoolean }), {}, url(), sendJson);
  const out = last().body.config.tools;
  for (const key of Object.keys(defaults)) {
    assert.equal(typeof out[key], 'boolean', `tools.${key} 非布尔提交归一化为布尔`);
    assert.equal(out[key], currentTools[key] !== false, `tools.${key} 回落当前生效值（不因非布尔误改）`);
  }
  assert.equal(out.getSnapshot, true, '此前漏归一的 getSnapshot 非布尔回落为开');
  assert.equal(out.closeConversation, true, '此前漏归一的 closeConversation 非布尔回落为开');
  assert.equal(out.characterCard && out.innerState && out.skills, true, '此前漏归一的角色之家三件套回落为开');
  assert.equal(out.sendFile, false, '当前已关闭的 sendFile 非布尔提交保持关闭');
  assert.equal(out.localText, false, '当前已关闭的 localText 非布尔提交保持关闭');
  assert.equal(out.deepMemory, false, '当前已关闭的 deepMemory 非布尔提交保持关闭');
  assert.equal(out.subsystems, true, 'MCP 注册期读取的 subsystems 开关同样归一为布尔');
  assert.equal(out.commands, true, 'MCP 注册期读取的 commands 开关同样归一为布尔');
  const missingAfter = previouslyMissing.filter((key) => typeof out[key] !== 'boolean');
  assert.deepEqual(missingAfter, [], '此前缺失的 8 个工具开关全部被归一化');

  await routes.config(req('POST', {
    tools: {
      getSnapshot: false, closeConversation: false, characterCard: false, innerState: false,
      skills: false, deepMemory: true, sendFile: true, localText: true, subsystems: false, commands: true,
    },
  }), {}, url(), sendJson);
  const out2 = last().body.config.tools;
  assert.equal(out2.getSnapshot === false && out2.closeConversation === false && out2.characterCard === false
    && out2.innerState === false && out2.skills === false, true, '显式布尔 false 被保留');
  assert.equal(out2.deepMemory === true && out2.sendFile === true && out2.localText === true && out2.commands === true, true, '显式布尔 true 被保留');
  assert.equal(out2.subsystems, false, '显式 subsystems=false 保留（MCP 注册期可关）');
  assert.equal(out2.sendVoice, false, '未提交的既有 false（sendVoice）不被误开');
  assert.equal(out2.getPrompt, false, '未提交的既有 false（getPrompt）不被误开');
}

// config POST：wake/send/tokenGuard/wait/sticker/vision/feedback/context
// （P55-R4：socialV2.proactive 段已从模板/归一化删除，不再提交/断言。）
{
  const { state, routes, sendJson, last } = make();
  await routes.config(req('POST', {
    wake: { sleepMinMs: '10.6', recommendedProbability: '2', recommendedKeywords: 'a, b', defaultMode: 'x' },
    send: { maxSendPerMinute: '3.7', longGapProbability: '-1', burstEnabled: 'true' },
    tokenGuard: { maxWakesPerDay: '2.9', enabled: 'yes' },
    wait: { defaultMs: '-5' },
    sticker: { maxListCount: 999, promptMaxStickers: 0, collect: { maxPerMinute: '3.2' } },
    vision: { imageInput: 'TRUE' },
    feedback: { maxLength: '0', notifyOwnerOnError: 1 },
    context: { wakeMessageLimit: 999, wakeFoldOld: false },
  }), {}, url(), sendJson);
  const out = last().body.config;
  assert.equal(out.wake.sleepMinMs, 11);
  assert.equal(out.wake.recommendedProbability, 1);
  assert.deepEqual(out.wake.recommendedKeywords, ['a', 'b']);
  assert.equal(out.wake.defaultMode, 'diving');
  assert.equal(state.refreshCount, 1, 'wake 默认键变化必须刷新');

  assert.equal(out.send.maxSendPerMinute, 4);
  assert.equal(out.send.longGapProbability, 0);
  assert.equal(out.send.burstEnabled, false);
  assert.equal(out.tokenGuard.maxWakesPerDay, 3);
  assert.equal(out.tokenGuard.enabled, false);
  assert.equal(out.wait.defaultMs, 0);
  assert.equal(out.sticker.maxListCount, 500);
  assert.equal(out.sticker.promptMaxStickers, 1);
  assert.equal(out.sticker.collect.maxPerMinute, 3);
  assert.equal(out.vision.imageInput, 'true');
  assert.equal(out.feedback.maxLength, 1);
  assert.equal(out.feedback.notifyOwnerOnError, false);
  assert.equal(out.context.wakeMessageLimit, 100);
  assert.equal(out.context.wakeFoldOld, false);
}

// activity：GET / pause / resume
{
  const { state, routes, sendJson, last, replaceSocialV2 } = make();
  await routes.activity(req('GET'), {}, url(), sendJson);
  assert.equal(last().body.paused, false);

  await routes.activity(req('POST', { paused: true }), {}, url(), sendJson);
  assert.equal(last().body.paused, true);
  assert.equal(state.clearCount, 1);
  assert.equal(state.saveCount, 1);

  const replacement = { paused: true, conversations: new Map([['group:9', {}]]) };
  replaceSocialV2(replacement);
  await routes.activity(req('POST', { paused: false }), {}, url(), sendJson);
  assert.equal(last().body.paused, false);
  assert.deepEqual(state.calls.filter((c) => c[0] === 'setupSleep').pop(), ['setupSleep', 'group:9']);
  assert.equal(state.saveCount, 2);

  await routes.activity(req('GET'), {}, url(), sendJson);
  assert.equal(last().body.paused, false);
}

// state：门禁 + 形状
{
  const { state, routes, sendJson, last } = make();
  await routes.state(req('GET', {}, {}), {}, url(), sendJson);
  assert.equal(last().status, 400);

  await routes.state(req('GET', {}, { 'x-agent-token': 't' }), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 200);
  state.tokenOk = false;
  await routes.state(req('GET', {}, { 'x-agent-token': 't' }), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 403);
  state.tokenOk = true;
  state.sessionAllowed = false;
  await routes.state(req('GET', {}, { 'x-agent-token': 't' }), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 403);
  state.sessionAllowed = true;
  state.toolEnabled = false;
  await routes.state(req('GET', {}, { 'x-agent-token': 't' }), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 403);
  state.toolEnabled = true;
  await routes.state(req('GET', {}, { 'x-agent-token': 't' }), {}, url('key=group:1'), sendJson);
  assert.deepEqual(last().body.wakeSafety, { safe: true });
  assert.equal(last().body.unreadCount, 1);
  assert.equal(last().body.recentCount, 2);
  assert.equal(last().body.unreadNotice, 'n');
  assert.deepEqual(last().body.closureAssessment, { verdict: 'continue', score: 1, reasons: ['r'] });
}

// states：day + wakeGuard 匹配
{
  const { routes, sendJson, last } = make();
  await routes.states(req('GET'), {}, url(), sendJson);
  assert.equal(last().body.day, '2026-11-09');
  const rows = last().body.conversations;
  assert.deepEqual(rows.find((r) => r.key === 'group:1').wakeGuard, { key: 'group:1', wakeCount: 2 });
  assert.equal(rows.find((r) => r.key === 'private:2').wakeGuard, null);
  assert.equal(rows.find((r) => r.key === 'group:1').noActionCount, 1);
}

assert.throws(() => createSocialV2InfoRoutes({}), /缺少依赖/);

console.log('✓ test-bridge-social-v2-info-routes');
