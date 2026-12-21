// @domain release
/**
 * 自动启动开关（platforms.start.{qq,bili,pet,voice,voicePack}）的配置归一/迁移。
 *
 * 2026-11-07 语义变更：这些开关只控制「插件随 DSH 加载时是否自动拉起」，默认全部关闭；
 * 不影响手动启停。旧 `bridge.autoStart` 只迁移到 qq。
 *
 * 全程在临时 DSH_HOME 里跑，不碰真实 ~/.dsh。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-platform-start-'));
const stateDir = path.join(tmp, 'surfcore');
const unifiedFile = path.join(stateDir, 'config.json');
process.env.DSH_HOME = tmp;
process.env.USERPROFILE = tmp;

const store = await import('../plugins/dsh-genzai-sim-agi/lib/store.js');
const writeUnified = (value) => {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(unifiedFile, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
};
const allOff = { qq: false, bili: false, voice: false, voicePack: 'voice-local' };

try {
  // 1) 老配置：bridge.autoStart=true → 只迁移 QQ 开，其余默认关。
  writeUnified({ version: 1, bridge: { autoStart: true }, platforms: { enabled: ['qq', 'bili'] } });
  assert.deepEqual(store.readUnified().config.platforms.start,
    { ...allOff, qq: true },
    '老配置 autoStart=true 只应迁移 QQ 自动启动');

  // 2) 老配置：autoStart=false → 全部关闭。
  writeUnified({ version: 1, bridge: { autoStart: false }, platforms: { enabled: ['qq', 'bili'] } });
  assert.deepEqual(store.readUnified().config.platforms.start, allOff,
    '老配置 autoStart=false 应全部关闭');

  // 3) 显式 platforms.start 优先于旧字段；只剩 qq/bili/voice（桌宠是第三方模块，不再自动启动）。
  writeUnified({
    version: 1,
    bridge: { autoStart: true },
    platforms: { enabled: ['qq', 'bili'], start: { qq: false, bili: true, pet: true, voice: true, voicePack: 'voice-cloud' } },
  });
  assert.deepEqual(store.readUnified().config.platforms.start,
    { qq: false, bili: true, voice: true, voicePack: 'voice-cloud' },
    '显式 platforms.start 必须优先于 bridge.autoStart；旧的 pet 开关被忽略');

  // 4) platforms.enabled 不再决定自动启动（只是平台元数据）。
  writeUnified({ version: 1, platforms: { enabled: ['bili'] } });
  assert.deepEqual(store.readUnified().config.platforms.start, allOff,
    'platforms.enabled 不应再被当成自动启动来源');

  // 5) 全新用户：三项默认全部关闭。
  writeUnified({ version: 1 });
  assert.deepEqual(store.readUnified().config.platforms.start, allOff,
    '没有旧字段时默认三项都关闭');

  // 6) 保存：只收布尔、缺省 false，并把 bridge.autoStart 镜像成 QQ 的选择；pet 被丢弃。
  writeUnified({ version: 1, platforms: { start: { qq: true, bili: true } } });
  const saved = store.saveUnified({ platforms: { start: { qq: false, bili: true, pet: true, voice: true, voicePack: 'voice-cloud' } } });
  assert.deepEqual(saved.config.platforms.start,
    { qq: false, bili: true, voice: true, voicePack: 'voice-cloud' });
  const onDisk = JSON.parse(fs.readFileSync(unifiedFile, 'utf8'));
  assert.deepEqual(onDisk.platforms.start,
    { qq: false, bili: true, voice: true, voicePack: 'voice-cloud' });
  assert.equal(onDisk.bridge.autoStart, false, '旧字段 bridge.autoStart 应镜像 QQ 自动启动');

  // 7) 非布尔值按「关闭」收敛，不能意外打开。
  writeUnified({ version: 1 });
  const coerced = store.saveUnified({ platforms: { start: { qq: 'off', bili: 0, pet: 1, voice: 'yes', voicePack: 'nope' } } });
  assert.deepEqual(coerced.config.platforms.start, allOff,
    '非布尔值应按缺省 false 处理（明确 true 才开）');

  // 8) 纯函数也能独立用（不读文件）：显式值优先；旧的 pet 不再出现。
  assert.deepEqual(
    store.platformStartsFrom({ platforms: { start: { qq: false, pet: true } }, bridge: { autoStart: true } }),
    { ...allOff },
  );

  console.log('platform-start tests OK');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
