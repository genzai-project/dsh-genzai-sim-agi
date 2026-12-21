/**
 * @file src/preset-fingerprint.js
 * @role 检测 DSH preset 变更：preset 是会话创建时固化的，改了必须换新会话
 * @exports presetFingerprint, readPresetFingerprints, PRESET_FINGERPRINT_FILE
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TOOL_GENERATION } from './tool-scope.js';
import { toolSurfaceFingerprint } from './role-runtime/tool-visibility.js';
import { readConfigFile } from './config-cache.js';
import { bridgeConfigFile } from './data-home.js';

export const PRESET_FINGERPRINT_FILE = 'preset-fingerprint.json';

export function presetFingerprint(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 24);
  } catch {
    return '';
  }
}

function currentConfig() {
  try { return readConfigFile(bridgeConfigFile()).config || {}; } catch { return {}; }
}

function mix(seed, extra) {
  return crypto.createHash('sha256').update(`${seed}|${extra}`).digest('hex').slice(0, 24);
}

/** @param {string} projectRoot @param {object} [config] 宿主/桥接传入当前配置；省略时读当前配置文件。 */
export function readPresetFingerprints(projectRoot, config) {
  const root = path.resolve(String(projectRoot ?? ''));
  const cfgNow = config && typeof config === 'object' ? config : currentConfig();
  // P74-S7 R22：预设指纹混入工具代际 + 当前能力开关/最终工具面；能力变化/工具增删改名/预设变化 → 旧会话退役。
  const withTools = (hash, profile) => mix(hash, `${TOOL_GENERATION}|${toolSurfaceFingerprint(profile, cfgNow)}`);
  return {
    qq: withTools(presetFingerprint(path.join(root, 'dsh', 'agent-presets', 'qq-chat-v2', 'agent.cordis.yml')), 'qq'),
    // P73：微信预设指纹（S5 用：指纹变了就退役旧微信会话，下次重建）。
    wechat: withTools(presetFingerprint(path.join(root, 'dsh', 'agent-presets', 'genzai-wechat', 'agent.cordis.yml')), 'wechat'),
    bili: withTools(presetFingerprint(path.join(root, 'dsh', 'agent-presets', 'genzai-bili', 'agent.cordis.yml')), 'bili'),
  };
}
