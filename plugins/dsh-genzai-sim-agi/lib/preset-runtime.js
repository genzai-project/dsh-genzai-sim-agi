/**
 * @file lib/preset-runtime.js
 * @role 把角色级预设覆盖追加到 DSH 系统提示词上下文（agent/created → systemPrompt.context）
 * @exports platformForPreset, presetIdOf, buildRuntimeOverrideText, attachPresetOverride,
 *          registerPresetOverrideRuntime
 * @depends node:fs, node:path, ../../../src/preset-prompt.js, ../../../src/preset-overrides.js,
 *          ../../../src/character-persona.js
 * @note 不重写 DSH 预设文件；只追加“被改小节”的覆盖块，原预设仍在，冲突以覆盖块为准。
 *       无覆盖时返回空串（空 context 会被 DSH 过滤）；失败只记日志，绝不阻塞 agent 创建。
 * @ai 改这个文件前：① 不要在 text 函数里抛错；② 不要跨角色读覆盖；③ 不要每次组装都重读大文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPresetPrefix } from '../../../src/preset-prompt.js';
import { buildPresetView, readPresetOverrides } from '../../../src/preset-overrides.js';
import { readCurrentCharacter } from '../../../src/character-persona.js';
import { HARD_BOUNDARY_FILE } from './paths.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const CONTEXT_NAME = 'genzai:preset-override';
const CONTEXT_ORDER = 200;
const HARD_CONTEXT_NAME = 'genzai:hard-boundary';
const HARD_CONTEXT_ORDER = 190;
const HARD_BOUNDARY_DEFAULT_FILE = path.join(REPO_ROOT, 'dsh', 'agent-presets', '_shared', 'hard-boundary.md');
const MAX_HARD_BOUNDARY = 4000;
// P57-R5：genzai-paint 只补 platformForPreset（共享 hard-boundary 生效）；
// **不**把 paint 加进 PRESET_FILES——那会同时启用它的预设覆盖块，本阶段没有覆盖文件/测试依据，
// 不在安全收口里顺手开新行为。等有真实覆盖需求再单独加并补测。
const PRESET_FILES = Object.freeze({
  'qq-chat-v2': 'dsh/agent-presets/qq-chat-v2/agent.cordis.yml',
  'genzai-wechat': 'dsh/agent-presets/genzai-wechat/agent.cordis.yml',
  'genzai-main': 'dsh/agent-presets/genzai-main/agent.cordis.yml',
  'genzai-bili': 'dsh/agent-presets/genzai-bili/agent.cordis.yml',
  'genzai-work': 'dsh/agent-presets/genzai-work/agent.cordis.yml',
  'genzai-work-safe': 'dsh/agent-presets/genzai-work-safe/agent.cordis.yml',
  'genzai-work-danger': 'dsh/agent-presets/genzai-work-danger/agent.cordis.yml',
});

const factoryCache = new Map();
const viewCache = new Map();

function quiet(fn, fallback = '') {
  try { return fn(); } catch { return fallback; }
}

/** 预设 id → 板块；未知预设返回空串（不接管）。 */
export function platformForPreset(presetId) {
  const id = String(presetId ?? '').trim();
  if (!id) return '';
  if (id.startsWith('qq-chat')) return 'qq';
  if (id === 'genzai-wechat') return 'wechat';
  if (id === 'genzai-main') return 'main';
  if (id === 'genzai-bili') return 'bili';
  if (id === 'genzai-paint') return 'paint';
  if (id === 'genzai-work' || id === 'genzai-work-safe' || id === 'genzai-work-danger') return 'work';
  return '';
}

/** 从 agent 上取 preset id（兼容 session.header 与直接字段）。 */
export function presetIdOf(agent) {
  return String(
    agent?.session?.header?.agentPreset
    ?? agent?.header?.agentPreset
    ?? agent?.presetId
    ?? '',
  ).trim();
}

function readFactory(presetId) {
  const rel = PRESET_FILES[String(presetId ?? '').trim()];
  if (!rel) return '';
  const file = path.join(REPO_ROOT, rel);
  let stat;
  try { stat = fs.statSync(file); } catch { return ''; }
  const cached = factoryCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.text;
  const text = quiet(() => extractPresetPrefix(fs.readFileSync(file, 'utf8')) || '', '');
  factoryCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, text });
  return text;
}

/**
 * 所有系统共用硬边界：data/hard-boundary.md 优先；文件不存在回落仓库默认；
 * 文件存在但为空 = 主人主动清空，返回空串（不注入）。
 */
export function readHardBoundaryText({ dataFile = HARD_BOUNDARY_FILE, defaultFile = HARD_BOUNDARY_DEFAULT_FILE } = {}) {
  try {
    if (fs.existsSync(dataFile)) {
      return fs.readFileSync(dataFile, 'utf8').replace(/\r\n/g, '\n').trim().slice(0, MAX_HARD_BOUNDARY);
    }
  } catch {}
  try {
    return fs.readFileSync(defaultFile, 'utf8').replace(/\r\n/g, '\n').trim().slice(0, MAX_HARD_BOUNDARY);
  } catch {
    return '';
  }
}

function fileSig(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * 生成运行时覆盖块；无覆盖/无预设/无角色时返回空串。
 * @param {{characterDir:string,presetId:string,platform?:string}} input
 */
export function buildRuntimeOverrideText({ characterDir, presetId, platform = '' } = {}) {
  const dir = String(characterDir ?? '').trim();
  const id = String(presetId ?? '').trim();
  const p = String(platform || platformForPreset(id)).trim();
  if (!dir || !id || !p) return '';
  const factory = readFactory(id);
  if (!factory) return '';
  const overrideFile = path.join(dir, 'preset-overrides.json');
  const overrideSig = fileSig(overrideFile);
  if (overrideSig === 'missing') return '';
  const factoryRel = PRESET_FILES[id] || '';
  const factorySig = fileSig(path.join(REPO_ROOT, factoryRel));
  const key = `${dir}|${id}|${p}`;
  const cached = viewCache.get(key);
  if (cached && cached.overrideSig === overrideSig && cached.factorySig === factorySig) return cached.text;
  const store = quiet(() => readPresetOverrides(dir), null);
  const override = store?.presets?.[id] ?? null;
  if (!override) {
    viewCache.set(key, { overrideSig, factorySig, text: '' });
    return '';
  }
  const view = quiet(() => buildPresetView(factory, override, { platform: p }), null);
  const text = String(view?.overrideBlock ?? '');
  viewCache.set(key, { overrideSig, factorySig, text });
  return text;
}

/**
 * 给一个已创建的 agent 注册系统提示词覆盖 context。
 * 只注册一次；text 是函数，每次组装时按当前角色重算（角色变了返回空）。
 * @param {object} agent
 * @param {{readCharacter?:Function, buildText?:Function, log?:Function}} [deps]
 */
export function attachPresetOverride(agent, deps = {}) {
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const readCharacter = typeof deps.readCharacter === 'function' ? deps.readCharacter : readCurrentCharacter;
  const buildText = typeof deps.buildText === 'function' ? deps.buildText : buildRuntimeOverrideText;
  const presetId = presetIdOf(agent);
  const platform = platformForPreset(presetId);
  if (!platform) return { ok: false, reason: 'preset-not-genzai', presetId };
  const current = quiet(() => readCharacter(), null);
  if (!current?.id || !current?.dir) return { ok: false, reason: 'no-character', presetId, platform };
  const systemPrompt = quiet(() => agent?.ctx?.systemPrompt, null)
    ?? quiet(() => (typeof agent?.ctx?.get === 'function' ? agent.ctx.get('systemPrompt') : null), null);
  if (!systemPrompt || typeof systemPrompt.context !== 'function') {
    return { ok: false, reason: 'no-system-prompt', presetId, platform };
  }
  const characterId = current.id;
  const characterDir = current.dir;
  let logged = false;
  try {
    systemPrompt.context({
      name: CONTEXT_NAME,
      order: CONTEXT_ORDER,
      text: () => {
        try {
          const now = readCharacter();
          if (!now?.id || now.id !== characterId) return '';
          const block = String(buildText({ characterDir, presetId, platform }) ?? '');
          if (block && !logged) {
            logged = true;
            log(`[preset-runtime] 已注入预设覆盖块（${presetId}，${block.length} 字）`);
          }
          return block;
        } catch (error) {
          log(`[preset-runtime] 覆盖块计算失败：${String(error?.message ?? error)}`);
          return '';
        }
      },
    });
    // 所有 GENZAI 预设共用一份硬边界；改 data/hard-boundary.md 后下一轮组装即生效。
    try {
      systemPrompt.context({
        name: HARD_CONTEXT_NAME,
        order: HARD_CONTEXT_ORDER,
        text: () => readHardBoundaryText(),
      });
    } catch (error) {
      log(`[preset-runtime] 注册共享硬边界失败（${presetId}）：${String(error?.message ?? error)}`);
    }
    return { ok: true, presetId, platform, characterId };
  } catch (error) {
    log(`[preset-runtime] 注册覆盖块失败（${presetId}）：${String(error?.message ?? error)}`);
    return { ok: false, reason: 'register-failed', presetId, platform, error: String(error?.message ?? error) };
  }
}

/**
 * 在插件 apply 里调用：监听 agent/created，给 GENZAI 的 agent 挂覆盖块。
 * 事件服务不可用时只记日志，不抛。
 * @param {object} ctx
 * @param {{log?:Function, readCharacter?:Function, buildText?:Function}} [deps]
 */
export function registerPresetOverrideRuntime(ctx, deps = {}) {
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  if (!ctx || typeof ctx.on !== 'function') {
    log('[preset-runtime] ctx.on 不可用，预设覆盖只在预览生效（运行时不追加）');
    return { ok: false, reason: 'no-events' };
  }
  const dispose = ctx.on('agent/created', ({ agent } = {}) => {
    const result = attachPresetOverride(agent, deps);
    if (result?.ok === false && result.reason && !['preset-not-genzai', 'no-character'].includes(result.reason)) {
      log(`[preset-runtime] ${result.reason}（${result.presetId || '未知 preset'}）`);
    }
  });
  log('[preset-runtime] 已监听 agent/created：GENZAI 预设覆盖块会在新 agent 上注册');
  return { ok: true, dispose };
}

export { CONTEXT_NAME, CONTEXT_ORDER, HARD_CONTEXT_NAME, HARD_CONTEXT_ORDER };
