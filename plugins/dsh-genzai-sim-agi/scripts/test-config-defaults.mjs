#!/usr/bin/env node
/** 配置默认值一致性：example 是 QQ 默认值的单一真相；UI schema 的字段必须有默认值。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDefaults } from '../lib/store.js';
import { readBridgeSource } from '../../../scripts/lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const example = JSON.parse(fs.readFileSync(path.join(plugin, '..', '..', 'config.example.json'), 'utf8'));
const defaults = readDefaults();

const qqClean = { ...defaults.qq };
// P28：一代仿真/黑话/早安已退役；默认值里可能仍保留读兼容字段，但模板与设置页不再暴露。
for (const retired of ['social', 'chat', 'slang', 'greetings']) delete qqClean[retired];
assert.deepEqual(qqClean, example, 'readDefaults().qq 必须直接来自 config.example.json（忽略已退役组）');
assert.ok(defaults.unified?.platforms?.start, 'unified 默认值缺少 platforms.start');
for (const key of ['qq', 'bili', 'voice']) {
  assert.equal(typeof defaults.unified.platforms.start[key], 'boolean', `platforms.start.${key} 必须是 bool`);
}
assert.equal(defaults.unified.platforms.start.pet, undefined, '桌宠是第三方模块，不再有自动启动键');
// P54-R8：模板里的 music.* 必须与 DEFAULT_UNIFIED.music 同一份默认值。
assert.deepEqual(example.music, defaults.unified.music, 'config.example.json 的 music.* 必须与 DEFAULT_UNIFIED.music 同步');
assert.equal(example.music.enabled, true, '音乐总开关默认开');
assert.equal(example.music.dataRoot, '', '音乐数据目录默认空（= <数据根>/music）');
assert.equal(example.music.preferLegacy, false, '音乐默认不用旧根');
assert.deepEqual(example.music.tags, { enabled: true, emotion: true, instruments: true, genre: true, scene: true }, '音乐标签默认全开');
assert.equal(example.music.clap.enabled, false, 'CLAP 默认关（权重可选）');
assert.equal(example.music.identify.enabled, false, '识曲默认关');
assert.equal(example.music.identify.acoustidKeyRef, 'GENZAI_ACOUSTID_KEY', '识曲 key 只存引用名');
assert.equal(example.music.demucs, 'on-demand', 'Demucs 默认按需');
assert.deepEqual(example.music.speakers, { enabled: false, maxSpeakers: 0 }, '说话人默认关 / 0=自动');
assert.equal(example.music.stream.enabled, false, '流式默认关');
assert.equal(example.music.language, 'auto', '语言默认自动');
assert.deepEqual(example.music.deepListen, { enabled: true, port: 8767, idleMs: 600000, maxMemoryGiB: 7 }, '深度听懂默认开（按需加载；4bit 实测需 7GiB）');
assert.deepEqual(example.music.tts, { enabled: true, maxChars: 500 }, '念笔记默认开（只在 speak 时请求 8765）/ 500 字');
assert.ok(defaults.bili?.limits && defaults.bili?.dynamics, 'bili 默认值缺少 limits/dynamics');

const schema = fs.readFileSync(path.join(plugin, 'src-ui', '05-schema.js'), 'utf8');
const paths = [...schema.matchAll(/F\("characterHome\.([^"]+)"/g)].map((m) => m[1]);
assert.ok(paths.length > 10, '没有扫描到 characterHome UI 字段');
for (const suffix of paths) {
  const parts = suffix.split('.');
  let cur = example.characterHome;
  for (const part of parts) cur = cur?.[part];
  assert.notEqual(cur, undefined, `UI 字段 characterHome.${suffix} 在 config.example.json 中没有默认值`);
}
assert.equal(example.characterHome.legacyMemoryCard, false, 'example 应显式写 legacyMemoryCard=false');
assert.deepEqual(example.characterHome.planCaps, { short: 100, medium: 80, long: 60 }, '规划上限默认值应为 100/80/60');
assert.deepEqual(example.characterHome.planAlarms, { enabled: true, quietStart: '23:30', quietEnd: '08:30', dailyMax: 8 }, '规划闹钟默认值不完整');
assert.equal(example.characterHome.skills?.programsEnabled, false, '程序技巧总开关默认必须关');
assert.equal(example.promptGate?.enabled, false, '提示词门禁默认必须关（P5 先靠提示词工程验证）');

// 四子系统：模板默认必须全关，且关键默认值可被 normalizer 复现。
{
  const { normalizeSubsystemsConfig, normalizeKernelConfig } = await import('../../../src/subsystems/config.js');
  const normalized = normalizeSubsystemsConfig(example.subsystems);
  for (const id of ['main', 'qq', 'bili', 'work']) {
    assert.equal(example.subsystems?.[id]?.enabled, false, `subsystems.${id}.enabled 默认必须关`);
    assert.equal(normalized[id].enabled, false, `normalizer 把 subsystems.${id}.enabled 改成了开`);
  }
  assert.equal(example.subsystems.main.tickMs, 60000, '主循环 tick 默认 60s');
  assert.equal(example.subsystems.main.dailyMax, 24, '主循环每日默认 24 次');
  assert.equal(example.subsystems.qq.preset, 'qq-chat-v2', 'QQ 默认 preset 应为 qq-chat-v2');
  assert.equal(example.subsystems.bili.preset, 'genzai-bili', 'B站 默认 preset 应为 genzai-bili');
  assert.equal(example.subsystems.work.preset, 'genzai-work', '工作默认 preset 应为 genzai-work');
  assert.deepEqual(example.subsystems.work.allowedRoots, ['_work'], '工作默认只允许 _work/');
  assert.equal(normalized.work.codeTtlMs, 300000, '验证码默认 5 分钟');
  assert.equal(normalized.work.includeSecretCard, false, '工作默认不读 secret 字段');
  // P54-R2：有结果僵尸单回收阈值（qq/bili 30 分钟、main 60、paint 90、work 关）。
  const dr = example.subsystems.commands.reclaim;
  assert.equal(dr.enabled, true, '命令回收默认开');
  assert.equal(dr.qqMs, 1800000, 'qq 回收阈值默认 30 分钟');
  assert.equal(dr.biliMs, 1800000, 'bili 回收阈值默认 30 分钟');
  assert.equal(dr.mainMs, 3600000, 'main 回收阈值默认 60 分钟');
  assert.equal(dr.paintMs, 5400000, 'paint 回收阈值默认 90 分钟');
  assert.equal(dr.workMs, 0, 'work 默认不自动收（0=关）');
  assert.equal(dr.intervalMs, 60000, '回收巡检默认 60 秒');
  assert.equal(normalized.commands.reclaim.workMs, 0, 'normalizer 保留 work 关闭');
  assert.equal(normalized.commands.reclaim.qqMs, 1800000, 'normalizer 保留 qq 阈值');
  // P54-R2：卡住回合默认值（12 分钟判卡、5 分钟恢复窗、restart 关）；
  // P74-S3 R30 修复（de433458）：主循环旧「卡住自动 safe steer」退场 → autoSteerStuck 默认关（手动 safe 仍保留）。
  assert.equal(example.kernel.stuckTurnMs, 720000, '卡住阈值默认 12 分钟');
  assert.equal(example.kernel.stuckRecoverMs, 300000, '恢复窗默认 5 分钟');
  assert.equal(example.kernel.autoSteerStuck, false, '旧自动 safe steer 默认关（P74-S3 R30）');
  assert.equal(example.kernel.autoRestartStuck, false, '自动重启默认关');
  const kc = normalizeKernelConfig(example.kernel);
  assert.equal(kc.stuckTurnMs, 720000, 'normalizer 保留卡住阈值');
  assert.equal(kc.autoSteerStuck, false, 'normalizer 不把旧自动 safe steer 打开');
  assert.equal(kc.autoRestartStuck, false, 'normalizer 不会把自动重启打开');
}

const bridge = readBridgeSource(path.join(plugin, '..', '..'));
assert.ok(bridge.includes("ch.legacyMemoryCard === true || ch.memoryEnabled === false"), '旧 memoryEnabled=false 未迁移到 legacyMemoryCard');
assert.ok(bridge.includes('memoryEnabled: !legacyMemoryCard && ch.memoryEnabled !== false'), 'legacyMemoryCard 与 memoryEnabled 未互斥');

console.log('✓ test-config-defaults');
