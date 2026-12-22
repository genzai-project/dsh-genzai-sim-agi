#!/usr/bin/env node
// @domain config-security
/**
 * test-config-defaults-sync.mjs —— 参数默认值同步门禁（P61-R8，收 R1 审计 A10/A21）。
 *
 * 背景：`config.example.json` 曾是手写的「第二份默认值」，P45 打开的
 * `kernel.steerQq/spinePlatforms/ondemand` 在示例里还是旧值，三个键漂了十几轮才被发现（A10）；
 * `check-config-keys` 只查「有没有读点」，不查值（A21）。R8 起：
 *   唯一写处 = `src/config-defaults.js`（能 import 的一律 import 模块 DEFAULT_*）；
 *   派生     = `scripts/gen-config-example.mjs`（`--check` 校验）；
 *   说明     = `scripts/config-example.template.json` 的 `_comment*`（不写进产物）。
 *
 * 断言（口径见 P61-R8 交接条；P75-R3 起加第 ④ 组）：
 *   ① 产物与默认值树一致：`gen-config-example --check` 绿 + 格式稳定 + 键集一致；
 *   ② 抽样 3 处「示例值 == 代码默认值」：health / subsystems / kernel（另加 mobile/music 兜底）；
 *   ③ `_comment*` 不参与比较：模板里有说明、产物里没有、`flattenLeaves` 跳过、未知键会报错。
 *   ④ 运行时 loadConfig({}) 的兜底 == 默认树（D5-BE-M2）：config-io 直接引用 DEFAULT_CONFIG，
 *      tools 5 项 / wait 批量上限 / agentPreset / ackMessage / sticker.match 与显式覆盖行为。
 *
 * 只读仓库文件；运行时样例只写 os.tmpdir() 下的临时夹具并在结束时清掉。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkExample, renderExample, buildExample, TEMPLATE_FILE, EXAMPLE_FILE } from './gen-config-example.mjs';
import { DEFAULT_CONFIG, DEFAULT_PATHS, readDefaultConfig } from '../src/config-defaults.js';
import { DEFAULT_HEALTH } from '../src/health-watch.js';
import { DEFAULT_KERNEL_CONFIG, DEFAULT_SUBSYSTEMS_CONFIG } from '../src/subsystems/config.js';
import { DEFAULT_MOBILE } from '../plugins/dsh-genzai-sim-agi/lib/mobile-config.js';
import { DEFAULT_MUSIC } from '../plugins/dsh-genzai-sim-agi/lib/music-config.js';
import { flattenLeaves } from './check-config-keys.mjs';
import { createConfigIo } from '../src/bridge/config-io.js';
import { readConfigFile, invalidateConfigCache } from '../src/config-cache.js';
import { CONFIG_SECRET_PATHS } from '../src/config-secrets.js';
import { normalizeQqFishGuard } from '../src/fish-guard.js';
import { normalizeClosureConfig } from '../src/conversation-closure.js';
import { normalizeDeliveryConfig } from '../src/owner-delivery.js';
import { normalizeHistoryConfig } from '../src/history-catchup.js';
import { normalizeThoughtConfig, DEFAULT_PLAN_CAPS } from '../src/inner-state.js';
import { normalizeCardMode } from '../src/share-mode.js';
import { clearStickerVectorCache, ensureStickerIndex, rankStickers } from '../src/sticker-semantics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// 深比较忽略对象键序（默认值常量与模板的键序可以不同，值必须同）。
function deepSame(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepSame(item, b[index]));
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    return ak.length === bk.length && ak.every((key, index) => key === bk[index] && deepSame(a[key], b[key]));
  }
  return a === b;
}

let checks = 0;
const ok = (cond, message) => {
  checks += 1;
  assert.ok(cond, message);
};

const example = JSON.parse(fs.readFileSync(EXAMPLE_FILE, 'utf8'));
const template = JSON.parse(fs.readFileSync(TEMPLATE_FILE, 'utf8'));
const defaults = readDefaultConfig();

// ── ① 产物 = 默认值树按模板键序生成 ─────────────────────────────────────────
const result = checkExample();
ok(result.ok, `config.example.json 与默认值树不一致（跑 node scripts/gen-config-example.mjs）：`
  + `${result.firstDiff ? `第 ${result.firstDiff.line} 行 ${result.firstDiff.current} ≠ ${result.firstDiff.expected}` : '未知差异'}`);
ok(result.expected.endsWith('\n'), '产物必须以换行结尾（避免每次生成都多/少一行）');
ok(renderExample() === renderExample(), '生成器必须可复现（同一输入两次输出逐字节一致）');
ok(result.expected.includes('\n  "dsh": {'), '产物必须是 2 空格缩进（顶层缩进固定）');
ok(result.realKeys === flattenLeaves(example).length, '生成时统计的真实键数必须等于产物叶子键数');

// 键集一致：模板真实键 = 产物键；模板不许多出默认值树没有的键。
const templateKeys = new Set(flattenLeaves(template));
const exampleKeys = new Set(flattenLeaves(example));
const defaultKeys = new Set(flattenLeaves(defaults));
ok(templateKeys.size > 400, `模板真实键数应该 >= 400（实际 ${templateKeys.size}）`);
ok([...exampleKeys].every((key) => templateKeys.has(key)), '产物里出现了模板没有的键');
ok([...templateKeys].every((key) => exampleKeys.has(key)), '模板有键但产物里没有（生成器漏了）');
ok([...templateKeys].every((key) => defaultKeys.has(key)), '模板有键但默认值树没有（生成器应报错）');
ok([...defaultKeys].every((key) => exampleKeys.has(key)), '默认值树有键但示例没有（模板漏键，示例会少出厂默认）');
ok(![...exampleKeys].some((key) => key.includes('_comment')), '产物里不应出现 _comment 说明键');

// DEFAULT_PATHS：每段都有来源说明，不是空数组。
ok(Array.isArray(DEFAULT_PATHS) && DEFAULT_PATHS.length >= 10, `DEFAULT_PATHS 段数异常（${DEFAULT_PATHS.length}）`);
ok(DEFAULT_PATHS.every((item) => typeof item.path === 'string' && item.path && typeof item.source === 'string' && item.source),
  'DEFAULT_PATHS 每项必须有 path/source');
ok(DEFAULT_PATHS.some((item) => item.path === 'subsystems' && item.source.includes('DEFAULT_SUBSYSTEMS_CONFIG')),
  'DEFAULT_PATHS 必须登记 subsystems → DEFAULT_SUBSYSTEMS_CONFIG');

// ── ② 抽样 3 处：示例值 == 代码默认值 ───────────────────────────────────────
ok(deepSame(example.health, DEFAULT_HEALTH), '示例 health 段必须等于 src/health-watch.js 的 DEFAULT_HEALTH');
ok(deepSame(example.subsystems, DEFAULT_SUBSYSTEMS_CONFIG),
  '示例 subsystems 段必须等于 src/subsystems/config.js 的 DEFAULT_SUBSYSTEMS_CONFIG（含 qq.maxWakeChars 60000）');
ok(deepSame(example.kernel, DEFAULT_KERNEL_CONFIG),
  '示例 kernel 段必须等于 DEFAULT_KERNEL_CONFIG（steerQq/spinePlatforms/ondemand 由此生成）');
// 两个兜底抽样：模块在插件侧，防止「只对齐了 src/ 的段」。
ok(deepSame(example.mobile, DEFAULT_MOBILE), '示例 mobile 段必须等于 lib/mobile-config.js 的 DEFAULT_MOBILE');
ok(deepSame(example.music, DEFAULT_MUSIC), '示例 music 段必须等于 lib/music-config.js 的 DEFAULT_MUSIC');
// R3 手工对齐的 3 键：现在由 DEFAULT_KERNEL_CONFIG 生成，值必须仍是 true/五项/true。
ok(example.kernel.steerQq === true, 'kernel.steerQq 生成后仍为 true');
// P80：默认脊梁面加第七面 game（main/qq/wechat/bili/paint/work/game，共七项）。
ok(deepSame(example.kernel.spinePlatforms, ['main', 'qq', 'wechat', 'bili', 'paint', 'work', 'game']), 'kernel.spinePlatforms 生成后为七项（含 game）');
ok(example.kernel.ondemand === true, 'kernel.ondemand 生成后仍为 true');

// 默认值树不可被调用方改坏（readDefaultConfig 返回新对象）。
const snapshot = JSON.stringify(DEFAULT_CONFIG);
const copy = readDefaultConfig();
copy.kernel.steerQq = false;
ok(DEFAULT_CONFIG.kernel.steerQq === true && JSON.stringify(DEFAULT_CONFIG) === snapshot,
  'readDefaultConfig() 必须返回独立副本，改它不能污染 DEFAULT_CONFIG');

// ── ③ `_comment*` 不参与比较（模板有、产物无、展平跳过、未知键报错）──────────
const commentPaths = [...flattenTemplateComments(template)];
ok(commentPaths.length >= 10, `模板应有分段说明（实际 ${commentPaths.length} 条）`);
ok(commentPaths.every((key) => key.split('.').pop().startsWith('_comment')), '说明键必须以 _comment 前缀命名');
ok(commentPaths.every((key) => key.split('.').slice(0, -1).reduce((node, part) => node?.[part], template) != null),
  '每条说明键都必须挂在真实段上');
ok(flattenLeaves({ _comment: '说明', alpha: { beta: 1 } }).join(',') === 'alpha.beta',
  'flattenLeaves 必须跳过 _comment*（check-config-keys 不把说明当死键）');
const withComment = { _comment: 'x', a: { _comment2: 'y', b: true } };
ok(JSON.stringify(flattenLeaves(withComment)) === '["a.b"]', '_comment 在任意层级都不参与展平');
ok(!Object.keys(example).some((key) => key.startsWith('_comment')), '产物顶层不应有说明键');
ok([...exampleKeys].some((key) => /(^|\.)_comment/.test(key)) === false,
  '产物深层也不应有说明键（saveQqConfig 会把它们写回用户配置）');

// 未知键必须报错（模板手滑加键时不能静默丢配置）。
{
  const broken = { _comment: 'x', dsh: { _comment: 'dc', baseUrl: '', notARealKey: 0 } };
  let message = '';
  try {
    buildExample({ defaults, template: broken });
  } catch (error) {
    message = String(error.message);
  }
  ok(message.includes('notARealKey'), '模板出现默认值树没有的键时必须报出错键路径');
  ok(message.includes('模板有键但 src/config-defaults.js 没有默认值'), '报错文案要指出「模板有键、默认值没有」');
}

// 说明模板还有存在意义：注释不是空字符串。
ok(Object.values(template).some((value) => typeof value === 'string' && value.trim().length > 0)
  || Object.values(template).some((value) => isPlainObject(value) && typeof value._comment === 'string'),
  '模板必须带说明文字（不是只剩键序）');

// ── ④ 运行时兜底纳入比对（D5-BE-M2）────────────────────────────────────────
// 用白盒最少桩直接调用生产 createConfigIo().loadConfig()：配置文件只写在 os.tmpdir() 夹具里；
// 断言 loadConfig({}) 的结果与 DEFAULT_CONFIG 同源，并钉死旧值兼容/显式覆盖行为。
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-config-defaults-'));
  let seq = 0;
  let roleMax = 6000;
  const ROLE_DEFAULT = 6000;
  const identity = (value) => value;
  const loadRuntime = (fileObj = {}) => {
    const configFile = path.join(tmpRoot, `config-${++seq}.json`);
    fs.writeFileSync(configFile, JSON.stringify(fileObj), 'utf8');
    const io = createConfigIo({
      fs, path, crypto, process: { pid: process.pid, env: {} },
      CONFIG_FILE: configFile, STATE_DIR: path.join(tmpRoot, 'state'),
      readConfigFile: (file) => readConfigFile(file, { decode: identity }),
      withConfigLock: (_file, fn) => fn(),
      CONFIG_SECRET_PATHS, encodeConfigSecrets: identity, invalidateConfigCache,
      normalizeOwnerQQ: (value) => {
        if (value === undefined || value === null) return null;
        const s = String(value).trim();
        if (!s) return null;
        if (!/^\d+$/.test(s)) throw new Error('ownerQQ invalid');
        return Number(s);
      },
      normalizeIdList: (value) => (Array.isArray(value) ? value.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v)) : []),
      normalizeQqFishGuard, normalizeClosureConfig, normalizeDeliveryConfig, normalizeHistoryConfig,
      normalizeThoughtConfig, normalizeCardMode, DEFAULT_PLAN_CAPS,
      normalizeReasoningEffort: (value) => {
        const v = String(value ?? '').trim().toLowerCase();
        if (!['low', 'high', 'max'].includes(v)) throw new Error('bad reasoningEffort');
        return v;
      },
      REASONING_EFFORT_DEFAULT: 'max',
      discoverDshLaunchToken: () => '',
      ROLE_INJECT_MAX_CHARS_DEFAULT: ROLE_DEFAULT,
      applyRoleInjectLimit: (value) => {
        const n = Number(value);
        return Number.isFinite(n) ? Math.min(20000, Math.max(1000, Math.round(n))) : ROLE_DEFAULT;
      },
      getRoleInjectMaxChars: () => roleMax,
      setRoleInjectMaxChars: (value) => { roleMax = value; },
      log: () => {},
    });
    const cfg = io.loadConfig();
    invalidateConfigCache(configFile);
    return cfg;
  };
  try {
    const runtime = loadRuntime({});
    ok(deepSame(runtime.socialV2, defaults.socialV2),
      '运行时 loadConfig({}) 的 socialV2 兜底必须与 DEFAULT_CONFIG.socialV2 深一致（单一真源）');
    ok(deepSame(runtime.snowluma, defaults.snowluma), '运行时 snowluma 兜底 == DEFAULT_CONFIG.snowluma');
    ok(deepSame(runtime.dsh, { ...defaults.dsh, authTokenExplicit: false }),
      '运行时 dsh 兜底 == 默认树（+派生 authTokenExplicit=false）');
    ok(deepSame(runtime.security, defaults.security) && deepSame(runtime.context, defaults.context)
      && deepSame(runtime.promptGate, defaults.promptGate), '运行时 security/context/promptGate 兜底 == 默认树');
    ok(runtime.agentPreset === defaults.agentPreset && runtime.agentPreset === 'qq-chat-v2',
      '运行时默认 preset == 默认树 == qq-chat-v2');
    ok(runtime.ackMessage === defaults.ackMessage && runtime.ackMessage === '',
      '运行时缺省 ackMessage == 默认树 == 空串（关闭）');
    ok(runtime.sessionCwd === defaults.sessionCwd && runtime.workspaceTitle === defaults.workspaceTitle
      && runtime.sendDelayMs === defaults.sendDelayMs && runtime.questionTimeoutMs === defaults.questionTimeoutMs
      && runtime.consolePort === defaults.consolePort && runtime.consoleToken === defaults.consoleToken
      && runtime.allowAllWhenEmpty === defaults.allowAllWhenEmpty, '顶层标量兜底 == 默认树');

    // 重点差异项定值
    for (const key of ['getSnapshot', 'characterCard', 'innerState', 'skills', 'deepMemory']) {
      ok(runtime.socialV2.tools[key] === true && defaults.socialV2.tools[key] === true,
        `tools.${key} 默认开（运行时与默认树一致）`);
    }
    ok(runtime.socialV2.wait.maxBatchMessages === 20 && runtime.socialV2.wait.maxBatchChars === 4000,
      'wait 默认单批上限 20 条 / 4000 字');
    ok(deepSame(runtime.socialV2.sticker.match, { topK: 2, minScore: 0.34 }),
      'sticker.match 缺省显式为 topK=2 / minScore=0.34');

    // 行为：旧值兼容 / 显式值优先
    ok(loadRuntime({ agentPreset: 'qq-chat' }).agentPreset === 'qq-chat-v2',
      '旧配置 agentPreset=qq-chat 仍映射到 qq-chat-v2');
    ok(loadRuntime({ agentPreset: 'standard' }).agentPreset === 'standard', '显式其他 preset 原样保留');
    ok(loadRuntime({ ackMessage: '' }).ackMessage === '', '显式空 ackMessage 保留为空串（关闭）');
    ok(loadRuntime({ ackMessage: '收到' }).ackMessage === '收到', '显式自定义 ackMessage 原样保留');

    const toolsCfg = loadRuntime({ socialV2: { tools: { getSnapshot: false, deepMemory: false, setStickerRemark: true, sendVoice: true, customFlag: false } } });
    ok(toolsCfg.socialV2.tools.getSnapshot === false && toolsCfg.socialV2.tools.deepMemory === false,
      '显式关闭的工具开关不被默认 true 覆盖');
    ok(toolsCfg.socialV2.tools.characterCard === true && toolsCfg.socialV2.tools.innerState === true
      && toolsCfg.socialV2.tools.skills === true && toolsCfg.socialV2.tools.getPrompt === true,
      '未写的工具开关仍取默认 true');
    ok(toolsCfg.socialV2.tools.setStickerRemark === true && toolsCfg.socialV2.tools.sendVoice === true,
      '显式打开默认关闭的工具生效');
    ok(toolsCfg.socialV2.tools.customFlag === false, '未知/自定义工具开关不被过滤');

    const waitCfg = loadRuntime({ socialV2: { wait: { maxBatchMessages: 5, maxBatchChars: 2000 } } });
    ok(waitCfg.socialV2.wait.maxBatchMessages === 5 && waitCfg.socialV2.wait.maxBatchChars === 2000,
      '显式 wait 批量上限原样保留');
    ok(waitCfg.socialV2.wait.defaultMs === 300000 && waitCfg.socialV2.wait.maxMs === 300000,
      '显式 wait 只改上限，其余仍取默认树');
    const waitPartial = loadRuntime({ socialV2: { wait: { maxBatchMessages: 7 } } });
    ok(waitPartial.socialV2.wait.maxBatchMessages === 7 && waitPartial.socialV2.wait.maxBatchChars === 4000,
      '只写一个 wait 上限时，另一个仍取默认 4000');

    const stickerCfg = loadRuntime({ socialV2: { sticker: { enabled: false, match: { topK: 1, minScore: 0.2 }, collect: { maxPerMinute: 7 } } } });
    ok(stickerCfg.socialV2.sticker.enabled === false, '显式 sticker.enabled=false 保留');
    ok(deepSame(stickerCfg.socialV2.sticker.match, { topK: 1, minScore: 0.2 }),
      '显式 sticker.match 覆盖默认 2 / 0.34');
    ok(stickerCfg.socialV2.sticker.collect.maxPerMinute === 7 && stickerCfg.socialV2.sticker.collect.maxPerHour === 10
      && stickerCfg.socialV2.sticker.collect.enabled === true, '显式 collect 字段保留，其余 collect 子项取默认');
    const stickerZero = loadRuntime({ socialV2: { sticker: { match: { minScore: 0 } } } });
    ok(stickerZero.socialV2.sticker.match.minScore === 0 && stickerZero.socialV2.sticker.match.topK === 2,
      '显式 minScore=0 不被默认 0.34 覆盖，未写 topK 补 2');
    const stickerPartial = loadRuntime({ socialV2: { sticker: { includeInPrompt: false } } });
    ok(deepSame(stickerPartial.socialV2.sticker.match, { topK: 2, minScore: 0.34 })
      && stickerPartial.socialV2.sticker.includeInPrompt === false,
      '只改 sticker 其他字段时 match 仍取默认 2 / 0.34');

    // S1 语义核实：rankStickers 在 minScore 非有限数时用内置 DEFAULT_MIN_SCORE=0.34（不是“不过滤”）。
    clearStickerVectorCache();
    const entries = ensureStickerIndex([
      { id: 's1', createdAt: '2026-01-01T00:00:00.000Z', emotion: 'happy', content: '被摸头很舒服', keywords: ['摸头'] },
      { id: 's2', createdAt: '2026-01-02T00:00:00.000Z', emotion: 'wronged', content: '委屈想哭', keywords: ['委屈'] },
      { id: 's3', createdAt: '2026-01-03T00:00:00.000Z', emotion: 'tired', content: '累了想睡觉', keywords: ['睡觉'] },
    ]).entries;
    const ctx = '今天基金又跌了三个点';
    const allScores = rankStickers(entries, ctx, { topK: 3, minScore: 0 });
    ok(allScores.some((item) => item.score < 0.34), 'rankStickers 夹具里存在低于 0.34 的候选（用于验证阈值确实在过滤）');
    const viaUndefined = rankStickers(entries, ctx, { topK: 2, minScore: undefined });
    const viaExplicit = rankStickers(entries, ctx, { topK: 2, minScore: 0.34 });
    ok(deepSame(viaUndefined, viaExplicit), 'rankStickers 缺省 minScore 与显式 0.34 结果一致');
    ok(viaUndefined.every((item) => item.score >= 0.34)
      && viaUndefined.length === allScores.filter((item) => item.score >= 0.34).slice(0, 2).length,
      '缺省 minScore 确实按 0.34 过滤，不是不过滤');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

console.log(`✓ test-config-defaults-sync（${checks} 项断言；默认值 ${defaultKeys.size} 键 / 产物 ${exampleKeys.size} 键 / 说明 ${commentPaths.length} 条；含运行时兜底比对）`);

/** 展平模板里的 `_comment*` 键路径（只用于断言，不参与产物比较）。 */
function flattenTemplateComments(value, prefix = '', out = []) {
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const here = prefix ? `${prefix}.${key}` : key;
      if (key.startsWith('_comment')) out.push(here);
      else flattenTemplateComments(item, here, out);
    }
  }
  return out;
}
