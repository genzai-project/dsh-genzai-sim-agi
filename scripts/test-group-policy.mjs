// @domain qq
// 群分层：小群/大群判定、手动覆盖、阈值、触发跳过。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_GROUP_POLICY, groupTier, normalizeGroupPolicy, shouldSkipTriggerForTier } from '../src/group-policy.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const p = normalizeGroupPolicy({});
assert.equal(p.largeThreshold, 200);
assert.equal(p.activeMessageThreshold, 60);
assert.equal(groupTier({ key: 'group:1', memberCount: 32, activityCount: 8, policy: p }).tier, 'small');
assert.equal(groupTier({ key: 'group:1', memberCount: 861, activityCount: 0, policy: p }).tier, 'large');
assert.equal(groupTier({ key: 'group:1', memberCount: 10, activityCount: 120, policy: p }).tier, 'large');
assert.equal(groupTier({ key: 'group:1', memberCount: 0, activityCount: 0, policy: p }).source, 'default');
assert.equal(groupTier({ key: 'group:1', memberCount: 999, activityCount: 999, policy: { ...p, overrides: { 'group:1': 'small' } } }).tier, 'small');
assert.equal(groupTier({ key: 'group:2', memberCount: 2, activityCount: 0, policy: { ...p, overrides: { 'group:2': 'large' } } }).tier, 'large');
assert.equal(groupTier({ key: 'group:2', memberCount: 2, activityCount: 0, policy: { ...p, enabled: false } }).tier, 'small');

assert.equal(shouldSkipTriggerForTier('question', 'large'), true);
assert.equal(shouldSkipTriggerForTier('keyword:大肥鱼', 'large'), true);
assert.equal(shouldSkipTriggerForTier('probability', 'large'), true);
assert.equal(shouldSkipTriggerForTier('atMention', 'large'), false);
assert.equal(shouldSkipTriggerForTier('nameMention', 'large'), false);
assert.equal(shouldSkipTriggerForTier('question', 'small'), false);

const bridge = readBridgeSource() + '\n' + fs.readFileSync(path.resolve('src/bridge/route-assembly.js'), 'utf8');
const wake = fs.readFileSync(path.resolve('src/bridge/wake.js'), 'utf8');
const socialV2Admin = fs.readFileSync(path.resolve('src/bridge/routes/social-v2-admin.js'), 'utf8');
const bridgeAll = bridge + '\n' + socialV2Admin;
assert.ok(bridge.includes('groupProfile(key, st)'), 'bridge 必须接群画像');
assert.ok(wake.includes('if (!large && tr.question'), '大群必须跳过普通 question');
assert.ok(bridge.includes('const parsedGroup = parseSessionKey(key)') && bridge.includes("parsedGroup?.kind !== 'group'"), '群 key 必须能按 parseSessionKey 识别 group');
assert.ok(fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/client.js'), 'utf8').includes('选择即保存'), '群覆盖必须选择即保存');
assert.ok(bridgeAll.includes('/api/socialV2/group-policy'), 'bridge 必须有群分层 API');
const client = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/client.js'), 'utf8');
assert.ok(client.includes('GroupPolicyPanel'), '设置页必须有群分层面板');
assert.ok(client.includes('强制小群') && client.includes('强制大群'), '必须允许手动覆盖');
assert.ok(client.includes('人数过多或过于活跃的群会明显加快额度消耗，请谨慎设置大群/高活跃阈值'), '群分层必须有额度消耗警示（P75-S6 人话口径）');

console.log('✅ 群分层通过');
