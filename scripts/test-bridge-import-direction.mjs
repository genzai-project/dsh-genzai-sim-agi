#!/usr/bin/env node
/**
 * P60-R5：桥接拆分的「依赖方向」门禁（外加本轮的块边界断言）。
 *
 * 钉住三件事（R2 规格二 §2.3）：
 *  1. `src/bridge/**` 不得反向 import `../bridge.js`，也不得 import `plugins/**`（宿主方向）；
 *  2. 拆出去的块之间只允许白名单里的单向依赖（本轮只有 console-boot；R6/R7 加边时改 ALLOWED_BLOCK_EDGES）；
 *  3. console-boot 的装配边界没变：34 个路由工厂 + route map + requestHandler 各恰好一次，
 *     `src/bridge.js` 只有一个 `createConsoleBoot({...}).listen()`，请求处理器的每个入参都还传着，
 *     路由条目仍是 133 条。
 *
 * 为什么要有第 3 条：搬块最容易犯的错是「少传一个 dep」——运行时不报错，某个接口静默变空。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBridgeRouteMap } from '../src/bridge/route-assembly.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BRIDGE_DIR = path.join(ROOT, 'src', 'bridge');

// ── 1. 目录扫描 ────────────────────────────────────────────────────────────
function walkJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}
const bridgeFiles = walkJs(BRIDGE_DIR);
assert.ok(bridgeFiles.length >= 30, `src/bridge/** 应至少 30 个 .js，实际 ${bridgeFiles.length}`);

function importSpecs(source) {
  // 覆盖多行命名 import：从 import 到 from 之间不允许出现引号，所以能跨行。
  return [...source.matchAll(/import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

// ── 2. 反向依赖禁令 ────────────────────────────────────────────────────────
for (const file of bridgeFiles) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  const source = fs.readFileSync(file, 'utf8');
  const specs = importSpecs(source);
  for (const spec of specs) {
    assert.ok(
      !/(^|\/)\.\.\/bridge\.js$/.test(spec),
      `${rel} 反向 import 了 ../bridge.js（依赖方向只允许 bridge.js → bridge/<块>.js）`,
    );
    assert.ok(!spec.includes('plugins/'), `${rel} import 了宿主 plugins/**（${spec}）：桥接内核不得依赖宿主`);
  }
  assert.ok(
    !/(?:import|require)\s*\(\s*['"][^'"]*(?:\/\.\.\/bridge\.js|plugins\/)/.test(source),
    `${rel} 用动态 import/require 绕过了依赖方向禁令`,
  );
}

// ── 3. 块间依赖白名单矩阵 ──────────────────────────────────────────────────
const BLOCK_BASENAMES = new Set(['console-boot.js', 'send-chain.js', 'channel-health.js', 'config-io.js', 'roles.js', 'send-guards.js', 'sticker-store.js', 'main-glue.js', 'chat-support.js']);
// 允许的块间边（方向按设计 §2.3 声明）：console-boot 是「叶子消费者的最后一层」，
// 只允许它 import 更小的块；send-chain ⇄ channel-health 永远禁止（天然双向，靠 bridge.js 注入回调）。
// R5 建 console-boot、R6 建 send-chain、R7 建 channel-health 之后，**真实块间边仍为 0**：
// 三个块都只 import 更小的纯模块，没有任何一个块 import 另一个块。
const ALLOWED_BLOCK_EDGES = new Set([
  'console-boot.js -> send-chain.js',
  'console-boot.js -> channel-health.js',
]);
// bridge.js 是装配层，允许它单向 import 这三个块（R7 加真实边：bridge.js -> channel-health.js）。
const ALLOWED_ENTRY_EDGES = new Set([
  'bridge.js -> console-boot.js',
  'bridge.js -> send-chain.js',
  'bridge.js -> channel-health.js',
  'bridge.js -> config-io.js',
  'bridge.js -> roles.js',
  'bridge.js -> send-guards.js',
  'bridge.js -> sticker-store.js',
  'bridge.js -> main-glue.js',
  'bridge.js -> chat-support.js',
]);
const FORBIDDEN_PAIRS = [
  ['send-chain.js', 'channel-health.js'],
  ['channel-health.js', 'send-chain.js'],
];
const seenEdges = [];
// 只把「src/bridge/ 下的直接子文件」当成块：console-boot → ./routes/roles.js 不是块间边
// （routes/roles.js 的 basename 恰好也叫 roles.js，不能按 basename 认）。
function blockTarget(fileDir, spec) {
  const resolved = path.resolve(fileDir, spec);
  if (path.dirname(resolved) !== BRIDGE_DIR) return null;
  return path.basename(resolved);
}
for (const file of bridgeFiles) {
  const from = path.basename(file);
  const source = fs.readFileSync(file, 'utf8');
  const dir = path.dirname(file);
  for (const spec of importSpecs(source)) {
    if (!spec.startsWith('.')) continue;
    const target = blockTarget(dir, spec);
    if (!target || !BLOCK_BASENAMES.has(target) || target === from) continue;
    seenEdges.push(`${from} -> ${target}`);
  }
}
for (const edge of seenEdges) {
  const [from, to] = edge.split(' -> ');
  assert.ok(
    !FORBIDDEN_PAIRS.some(([a, b]) => a === from && b === to),
    `禁止的块间依赖：${edge}（这一对天然双向，必须由 bridge.js 注入回调）`,
  );
  assert.ok(ALLOWED_BLOCK_EDGES.has(edge), `白名单外的块间依赖：${edge}（先在设计里声明方向，再加边）`);
}

// ── 3b. bridge.js 的入口边（装配层只允许单向 import 这三个块） ─────────────
const bridgeSource = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
const entryEdges = [];
for (const spec of importSpecs(bridgeSource)) {
  if (!spec.startsWith('.')) continue;
  const target = blockTarget(path.join(ROOT, 'src'), spec);
  if (!target || !BLOCK_BASENAMES.has(target)) continue;
  entryEdges.push(`bridge.js -> ${target}`);
}
assert.deepEqual(
  [...new Set(entryEdges)].sort(),
  [...ALLOWED_ENTRY_EDGES].sort(),
  'bridge.js 只允许 import console-boot / send-chain / channel-health 这三个块',
);

// ── 3c. channel-health 的工厂边界（P60-R7） ───────────────────────────────
const healthSource = fs.readFileSync(path.join(BRIDGE_DIR, 'channel-health.js'), 'utf8');
assert.match(healthSource, /export function createChannelHealth\(deps\)/, 'channel-health 必须导出 createChannelHealth(deps)');
assert.match(healthSource, /function start\(\)[\s\S]*?function stop\(\)/, 'channel-health 必须提供 start()/stop()');
for (const name of ['snapshot', 'noteSendSuccess', 'noteSendFailure', 'setAccountOnline', 'noteUpstreamPacket', 'notifyDown', 'notifyUp', 'healTokens']) {
  assert.match(healthSource, new RegExp(`\\n    ${name}[,:]`), `createChannelHealth 的返回对象必须带 ${name}`);
}
assert.ok(
  !importSpecs(healthSource).some((spec) => spec.includes('send-chain')),
  'channel-health.js 不得 import send-chain（发送回调由 bridge.js 装配层注入）',
);
assert.equal((bridgeSource.match(/createChannelHealth\s*\(/g) ?? []).length, 1, 'src/bridge.js 必须恰好调用一次 createChannelHealth');
assert.match(bridgeSource, /from '\.\/bridge\/channel-health\.js'/, 'src/bridge.js 必须 import { createChannelHealth } from ./bridge/channel-health.js');
for (const gone of ['function checkDsh', 'function startDshWatch', 'function startSnowlumaWatch', 'function createSnowlumaHealth', 'function notifySendChannelDown', 'function notifySendChannelUp', 'function snowlumaHealthSnapshot', 'function noteSendFailure', 'function channelSpecFromCfg', 'function reconcileAllowlist', 'function wakeBacklogConversations']) {
  assert.ok(!bridgeSource.includes(gone), `src/bridge.js 不应再定义 ${gone}（已搬进 channel-health）`);
}
assert.match(bridgeSource, /onSendSuccess: channelHealth\.noteSendSuccess/, 'bridge.js 必须把 channelHealth.noteSendSuccess 注入 send-chain 的 onSendSuccess');
assert.match(bridgeSource, /onSendFailure: channelHealth\.noteSendFailure/, 'bridge.js 必须把 channelHealth.noteSendFailure 注入 send-chain 的 onSendFailure');

// ── 3d. config-io 的工厂边界（P61-R11） ───────────────────────────────────
const configIoSource = fs.readFileSync(path.join(BRIDGE_DIR, 'config-io.js'), 'utf8');
assert.match(configIoSource, /export function createConfigIo\(deps\)/, 'config-io 必须导出 createConfigIo(deps)');
const configIoReturnStart = configIoSource.lastIndexOf('\n  return {\n');
assert.ok(configIoReturnStart > 0, 'config-io 找不到工厂的 return 对象');
const configIoReturnEnd = configIoSource.indexOf('\n  };\n}', configIoReturnStart);
assert.ok(configIoReturnEnd > configIoReturnStart, 'config-io 的工厂 return 对象没有正确闭合');
const configIoReturns = configIoSource.slice(configIoReturnStart, configIoReturnEnd);
for (const name of ['readJsonSafe', 'readConfigObject', 'writeConfigObjectUnlocked', 'writeConfigObject', 'updateConfigObject', 'writeConfigFilePreservingSecrets', 'backupConfigBeforeWrite', 'renameWithRetry', 'atomicWriteJson', 'atomicWriteText', 'loadOrCreateConsoleToken', 'loadConfig']) {
  assert.ok(new RegExp(`\\b${name}\\b`).test(configIoReturns), `createConfigIo 的返回对象必须带 ${name}`);
}
assert.ok(
  !importSpecs(configIoSource).some((spec) => BLOCK_BASENAMES.has(path.basename(spec)) || spec.includes('bridge.js')),
  'config-io.js 不得 import bridge.js 或其它块（纯 deps 注入）',
);
assert.equal((bridgeSource.match(/createConfigIo\s*\(/g) ?? []).length, 1, 'src/bridge.js 必须恰好调用一次 createConfigIo');
assert.match(bridgeSource, /from '\.\/bridge\/config-io\.js'/, 'src/bridge.js 必须 import { createConfigIo } from ./bridge/config-io.js');
for (const gone of ['function loadConfig', 'function readJsonSafe', 'function readConfigObject', 'function atomicWriteJson', 'function atomicWriteText', 'function backupConfigBeforeWrite', 'function renameWithRetry', 'function loadOrCreateConsoleToken']) {
  assert.ok(!bridgeSource.includes(gone), `src/bridge.js 不应再定义 ${gone}（已搬进 config-io）`);
}

// ── 3e. roles / send-guards 的工厂边界（P61-R12） ──────────────────────────
function returnedNames(source, file) {
  const start = source.lastIndexOf('\n  return {\n');
  assert.ok(start > 0, `${file} 找不到工厂的 return 对象`);
  const end = source.indexOf('\n  };\n}', start);
  assert.ok(end > start, `${file} 的工厂 return 对象没有正确闭合`);
  return source.slice(start, end);
}
const rolesSource = fs.readFileSync(path.join(BRIDGE_DIR, 'roles.js'), 'utf8');
assert.match(rolesSource, /export function createRoles\(deps\)/, 'roles 必须导出 createRoles(deps)');
for (const name of ['listRoles', 'roleFilePath', 'roleWarnings', 'roleSummaries', 'validateRoleName', 'validateRoleContent', 'readRoleContent', 'writeRoleContent', 'knownPresetName', 'presetSourceYaml', 'installedPresetYaml', 'readPresetPromptText', 'backupPresetFile', 'listPresetBackups', 'presetStatus', 'ROLE_NAME_MAX', 'PRESET_NAMES']) {
  assert.ok(new RegExp(`\\b${name}\\b`).test(returnedNames(rolesSource, 'roles.js')), `createRoles 的返回对象必须带 ${name}`);
}
assert.ok(!/roleInjectMaxChars\s*=/.test(rolesSource), 'roles.js 不得自己写注入上限（由装配层的 getRoleInjectMaxChars 提供）');
const guardsSource = fs.readFileSync(path.join(BRIDGE_DIR, 'send-guards.js'), 'utf8');
assert.match(guardsSource, /export function createSendGuards\(deps\)/, 'send-guards 必须导出 createSendGuards(deps)');
for (const name of ['recordFishWindow', 'evaluateConversationFishGuard', 'fishGuardSendBlock', 'tokenGuardWakeBlock', 'tokenGuardSendBlock', 'bridgeDailyUsage', 'bridgeBudgetLimits', 'sendRateLimitInfo', 'reportLimitEvent', 'wakeGuardSnapshot', 'formatParticipationV2', 'formatMemoryV2']) {
  assert.ok(new RegExp(`\\b${name}\\b`).test(returnedNames(guardsSource, 'send-guards.js')), `createSendGuards 的返回对象必须带 ${name}`);
}
for (const [file, source] of [['roles.js', rolesSource], ['send-guards.js', guardsSource]]) {
  for (const spec of importSpecs(source)) {
    assert.ok(!/bridge\.js$/.test(spec) && !spec.includes('plugins/'), `${file} 不得 import bridge.js / plugins/**（${spec}）`);
    assert.ok(!BLOCK_BASENAMES.has(path.basename(spec)) || path.basename(spec) === file, `${file} 不得 import 其它拆出的块（${spec}）`);
  }
}
assert.equal((bridgeSource.match(/createRoles\s*\(/g) ?? []).length, 1, 'src/bridge.js 必须恰好调用一次 createRoles');
assert.equal((bridgeSource.match(/createSendGuards\s*\(/g) ?? []).length, 1, 'src/bridge.js 必须恰好调用一次 createSendGuards');
assert.match(bridgeSource, /from '\.\/bridge\/roles\.js'/, 'src/bridge.js 必须 import { createRoles } from ./bridge/roles.js');
assert.match(bridgeSource, /from '\.\/bridge\/send-guards\.js'/, 'src/bridge.js 必须 import { createSendGuards } from ./bridge/send-guards.js');
for (const gone of ['function listRoles', 'function roleSummaries', 'function presetStatus', 'function recordFishWindow', 'function evaluateConversationFishGuard', 'function fishGuardSendBlock', 'function tokenGuardCfg', 'function tokenGuardSendBlock', 'function bridgeDailyUsage', 'function formatParticipationV2']) {
  assert.ok(!bridgeSource.includes(gone), `src/bridge.js 不应再定义 ${gone}（已搬进 roles / send-guards）`);
}

// ── 3f. sticker-store / main-glue / chat-support 的工厂边界（P61-R13） ─────
const R13_BOUNDARIES = [
  ['sticker-store.js', 'createStickerStore', ['stickerEnabled', 'syncStickerLibrary', 'stickerMatchFor', 'collectStickerV2', 'getStickerEntries', 'setStickerEntries', 'stickerStoreWritable'],
    ['function stickerEnabled', 'function syncStickerLibrary', 'function collectStickerV2']],
  ['main-glue.js', 'createMainGlue', ['normalizeSpeakerIdsV2', 'defaultWakeConfigV2', 'ensureWakeableV2', 'loadInitialPrompts', 'setInitialPrompt', 'formatInitialPromptV2', 'recordShortTermEvent', 'recordMemoryInboxEvent', 'recordSelfMemoryEvent', 'initialPrompts'],
    ['function normalizeSpeakerIdsV2', 'function ensureWakeableV2', 'function loadInitialPrompts', 'function recordShortTermEvent', 'function recordSelfMemoryEvent']],
  ['chat-support.js', 'createChatSupport', ['assertGroupMember', 'resolveGroupMemberName', 'resolveReplyInfo', 'resolveReplyTargetV2', 'readFeedbackEntries', 'appendToolLog', 'readGroupPolicy', 'ensureGroupMeta', 'groupProfile', 'groupNameForMemory'],
    ['function resolveReplyInfo', 'function readFeedbackEntries', 'function groupProfile', 'function ensureGroupMeta']],
];
for (const [file, factory, returns, gone] of R13_BOUNDARIES) {
  const source = fs.readFileSync(path.join(BRIDGE_DIR, file), 'utf8');
  assert.match(source, new RegExp(`export function ${factory}\\(deps\\)`), `${file} 必须导出 ${factory}(deps)`);
  const names = returnedNames(source, file);
  for (const name of returns) assert.ok(new RegExp(`\\b${name}\\b`).test(names), `${factory} 的返回对象必须带 ${name}`);
  for (const spec of importSpecs(source)) {
    assert.ok(!/bridge\.js$/.test(spec) && !spec.includes('plugins/'), `${file} 不得 import bridge.js / plugins/**（${spec}）`);
    const target = blockTarget(BRIDGE_DIR, spec);
    assert.ok(!target || target === file, `${file} 不得 import 其它拆出的块（${spec}）`);
  }
  assert.equal((bridgeSource.match(new RegExp(`${factory}\\s*\\(`, 'g')) ?? []).length, 1, `src/bridge.js 必须恰好调用一次 ${factory}`);
  for (const name of gone) assert.ok(!bridgeSource.includes(name), `src/bridge.js 不应再定义 ${name}（已搬进 ${file}）`);
}

// ── 4. bridge.js 只剩一行装配 ─────────────────────────────────────────────
assert.equal(
  (bridgeSource.match(/createConsoleBoot\s*\(/g) ?? []).length,
  1,
  'src/bridge.js 必须恰好调用一次 createConsoleBoot（装配只留一行）',
);
assert.match(
  bridgeSource,
  /const consoleServer = createConsoleBoot\(\{[\s\S]*?\}\)\.listen\(\);/,
  'src/bridge.js 的装配行必须保持 `const consoleServer = createConsoleBoot({...}).listen();`',
);
assert.ok(!bridgeSource.includes('function startConsoleServer'), 'src/bridge.js 不应再定义 startConsoleServer（已搬进 console-boot）');
assert.ok(
  /from '\.\/bridge\/console-boot\.js'/.test(bridgeSource),
  'src/bridge.js 必须 import { createConsoleBoot } from ./bridge/console-boot.js',
);

// ── 5. console-boot 的装配边界 ────────────────────────────────────────────
const bootSource = fs.readFileSync(path.join(BRIDGE_DIR, 'console-boot.js'), 'utf8');
assert.match(bootSource, /export function createConsoleBoot\(deps\)/, 'console-boot 必须导出 createConsoleBoot(deps)');
const factoryNames = [...bootSource.matchAll(/^\s*const \w+ = (create[A-Z]\w*)\(/gm)].map((m) => m[1]);
// P73-S5：新增 4 个工厂（微信运行时 createWechatRuntime / 小助手托管 createWechatHelperSupervisor /
// 小抄端点 createWechatNoteRoutes / 概览路由 createWechatOverviewRoutes）→ 38 → 42。
// P73-S7：新增 1 个工厂（微信受控端点 createWechatControlRoutes：小助手启停/重启 + 朋友圈）→ 42 → 43。
// P74-R8：新增 1 个工厂（主人生命控制路由 createLifeRoutes：/api/life）→ 43 → 44。
// P74-R12/R13：新增 1 个工厂（统一聊天引擎运行时 createChatRuntime：QQ/微信共享的等待/补发/lease）→ 44 → 45。
// P74-S6 R17：新增 2 个工厂（群策略运行时 createChatPolicyRuntime + 主人策略路由 createChatPolicyRoutes：/api/chat-policies）→ 45 → 47。
assert.equal(factoryNames.length, 47, `console-boot 应装配 47 个工厂（35 路由/装配 + S5 微信 4 + S7 微信受控端点 1 + R8 生命路由 1 + S5 聊天引擎运行时 1 + R17 群策略运行时/主人路由 2 + auth + routeMap + requestHandler），实际 ${factoryNames.length}`);
assert.equal(new Set(factoryNames).size, 47, 'console-boot 的工厂装配不应重复');
for (const required of ['createBridgeRouteMap', 'createConsoleRequestHandler', 'createConsoleAuth', 'createBiliRoutes', 'createSubsystemRoutes', 'createLifecycleRoutes', 'createTokenHandler']) {
  assert.ok(factoryNames.includes(required), `console-boot 缺少装配：${required}`);
}
assert.match(bootSource, /listen\(\)\s*\{[\s\S]*?listenConsole\(\{ http, port, handleRequest, log \}\)[\s\S]*?return server;/, 'listen() 必须按原时序调 listenConsole 并返回 server');
assert.match(bootSource, /close\(\)\s*\{[\s\S]*?server\?\.close\(\)/, 'close() 必须能关闭 server');

// 请求处理器的每个入参都必须还传着（少传一个 = 某个接口静默变空）。
function callObjectText(source, callee) {
  const start = source.indexOf(`${callee}({`);
  assert.ok(start >= 0, `找不到 ${callee}({`);
  let i = source.indexOf('{', start);
  let depth = 0;
  let out = '';
  let quote = null;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') { out += ch + source[i + 1]; i += 1; continue; }
      if (ch === quote) quote = null;
      out += ch;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; out += ch; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}') { depth -= 1; if (depth === 0) return out.slice(1); }
    out += ch;
  }
  throw new Error(`${callee} 的对象没有闭合`);
}
const serverSource = fs.readFileSync(path.join(BRIDGE_DIR, 'console-server.js'), 'utf8');
const serverDeps = serverSource.match(/const\s*\{([\s\S]*?)\}\s*=\s*deps;/)[1];
const serverKeys = serverDeps.split(',').map((part) => part.trim().split('=')[0].trim()).filter(Boolean);
const handlerCall = callObjectText(bootSource, 'createConsoleRequestHandler');
for (const key of serverKeys) {
  assert.ok(
    new RegExp(`(^|[\\s,{])${key}\\s*(,|:|\\n|$)`).test(handlerCall),
    `createConsoleRequestHandler 少了入参 ${key}（/api/status 等接口会静默变空）`,
  );
}

// ── 6. 路由条目数（P73-S4 新增 /api/wechat/tool，133 → 134；P73-S7 新增 6 个微信受控端点，134 → 140；P74-R4 新增主人控制面 /api/memory-access，140 → 141） ──
const group = new Proxy({}, { get: () => () => {} });
const routeGroups = [
  'biliRoutes', 'biliAuthorizeRoutes', 'adminRoutes', 'roleRoutes', 'presetRoutes', 'planAlarmRoutes', 'dshModelRoutes',
  'voiceRoutes', 'voiceSendRoutes', 'ownerDeliveryRoutes', 'consoleHandlers', 'socialV2InfoRoutes', 'socialV2AdminRoutes',
  'socialV2SessionRoutes', 'socialV2ReadRoutes', 'socialV2GroupRoutes', 'socialV2SendRoutes', 'socialV2StickerTools',
  'socialV2StickerSend', 'socialV2ObserveRoutes', 'socialV2WaitRoutes', 'socialV2HomeToolRoutes', 'socialV2QqNoteRoutes',
  'socialV2TokenRoutes', 'subsystemRoutes', 'socialV2MemoryRoutes', 'lifecycleRoutes', 'notificationRoutes', 'imageRoutes',
  'sendRoutes', 'memoryCardRoutes', 'stickerAdminRoutes',
  'wechatToolRoutes', 'wechatControlRoutes',
];
const routeDeps = Object.fromEntries(routeGroups.map((key) => [key, group]));
routeDeps.socialV1Routes = undefined;
routeDeps.tokenHandler = () => {};
const routes = createBridgeRouteMap(routeDeps);
assert.equal(routes.entries.length, 141, '路由条目数必须是 141（R1 §3.4 的 133 + P73-S4 的 /api/wechat/tool + P73-S7 的 6 个微信受控端点 + P74-R4 的 /api/memory-access）');
assert.ok(routes.match('POST', '/api/wechat/tool'), 'P73-S4 的 /api/wechat/tool 已装配');
for (const [method, pathname] of [['POST', '/api/wechat/helper'], ['GET', '/api/wechat/moments'], ['POST', '/api/wechat/moments/refresh'], ['POST', '/api/wechat/moments/like'], ['POST', '/api/wechat/moments/comment'], ['POST', '/api/wechat/moments/publish']]) {
  assert.ok(routes.match(method, pathname), `P73-S7 的 ${method} ${pathname} 已装配`);
}

console.log('✓ test-bridge-import-direction：依赖方向 + console-boot 装配边界 + 141 条路由');
