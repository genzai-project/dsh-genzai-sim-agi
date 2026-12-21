/**
 * @file scripts/lib/service-wiring.mjs
 * @role 静态装配校验：模块 destructure 的 deps 必须都在 bridge.js 的工厂注入对象里。
 * @exports FACTORY_MODULES, destructuredDeps, injectedDeps, missingDeps, checkWiring
 * @note 这是“S2 漏注入 ReferenceError”那类问题的门禁：纯文本解析，不执行模块。
 *       别名（`getState: () => state`）按 key 匹配；展开（`...x`）忽略；带默认值的
 *       destructure（`log = () => {}`）视为可选，不强制注入。
 *       NF-12：覆盖**全部** `(deps)` + `const {…}=deps` 工厂；`injectedDeps` 先剥注释，
 *       只认赋值上下文（`= createXxx({`），修正「注释里提到工厂名就误配」。
 */
import fs from 'node:fs';
import { readBridgeSource } from './bridge-src.mjs';

/**
 * 所有「接收 deps 并整体 destructure」的工厂。新增这类工厂时必须登记，否则门禁看不到。
 * 排除项：签名直接解构参数的（`createBiliRoutes({ getCfg, … })`、`createConsoleAuth({…})`）
 * 与 `createBridgeRouteTable(entries)` —— `destructuredDeps` 的 `= deps` 约定不适用。
 */
export const FACTORY_MODULES = Object.freeze({
  // 服务层（桥接初始化/生命周期）
  createInboundHandler: 'src/bridge/inbound.js',
  createPromptService: 'src/bridge/prompt.js',
  createTurnService: 'src/bridge/turn.js',
  createWakeService: 'src/bridge/wake.js',
  createSocialV2StateService: 'src/bridge/social-v2-state.js',
  createMediaService: 'src/bridge/media.js',
  createHistoryService: 'src/bridge/history.js',
  createLifecycleService: 'src/bridge/lifecycle.js',
  createTokenHealService: 'src/bridge/token-heal.js',
  createWakeTimerService: 'src/bridge/wake-timers.js',
  createConsoleRequestHandler: 'src/bridge/console-server.js',
  createBridgeRouteMap: 'src/bridge/route-assembly.js',
  // 路由层
  createAdminRoutes: 'src/bridge/routes/admin.js',
  createConsoleHandlers: 'src/bridge/routes/console.js',
  createDshModelRoutes: 'src/bridge/routes/dsh-model.js',
  createImageRoutes: 'src/bridge/routes/images.js',
  createLifecycleRoutes: 'src/bridge/routes/lifecycle.js',
  createMemoryCardRoutes: 'src/bridge/routes/memory-card.js',
  createNotificationRoutes: 'src/bridge/routes/notifications.js',
  createPresetRoutes: 'src/bridge/routes/presets.js',
  createRoleRoutes: 'src/bridge/routes/roles.js',
  createSendRoutes: 'src/bridge/routes/send.js',
  createSocialV2AdminRoutes: 'src/bridge/routes/social-v2-admin.js',
  createSocialV2HomeToolRoutes: 'src/bridge/routes/social-v2-home-tools.js',
  createSocialV2InfoRoutes: 'src/bridge/routes/social-v2-info.js',
  createSocialV2MemoryRoutes: 'src/bridge/routes/social-v2-memory.js',
  createSocialV2ObserveRoutes: 'src/bridge/routes/social-v2-observe.js',
  createSocialV2QqNoteRoutes: 'src/bridge/routes/social-v2-qq-note.js',
  createSocialV2ReadRoutes: 'src/bridge/routes/social-v2-read.js',
  createSocialV2SendRoutes: 'src/bridge/routes/social-v2-send.js',
  createSocialV2SessionRoutes: 'src/bridge/routes/social-v2-session.js',
  createSocialV2StickerSendRoutes: 'src/bridge/routes/social-v2-sticker-send.js',
  createSocialV2StickerTools: 'src/bridge/routes/social-v2-sticker-tools.js',
  createSocialV2WaitRoutes: 'src/bridge/routes/social-v2-wait.js',
  createStickerAdminRoutes: 'src/bridge/routes/stickers.js',
  createTokenHandler: 'src/bridge/routes/tokens.js',
  createVoiceRoutes: 'src/bridge/routes/voice.js',
  createVoiceSendRoutes: 'src/bridge/routes/voice-send.js',
});

/** 去掉整行 `//` 注释与**从行首开始**的块注释：注释里提到 `createXxx({…})` 不能参与解析。 */
function stripComments(text) {
  return String(text)
    // 只剥「行首开始的块注释」：全局匹配 `/* … */` 会把字符串里的 `/*` 当成注释起点，
    // 一路吃到很远的 `*/`，整段真实代码被删（实际踩过：console handler 的注入对象消失）。
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ')
    .replace(/^[ \t]*\/\/[^\n]*/gm, '');
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of String(text)) {
    if (ch === '(' || ch === '{' || ch === '[') depth += 1;
    if (ch === ')' || ch === '}' || ch === ']') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function keysOf(segment) {
  const text = String(segment).trim();
  if (!text || text.startsWith('...')) return [];
  // 行尾注释不参与 key。
  const key = text.replace(/\/\/.*$/, '').split(':')[0].trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(key)) return [];
  return [key];
}

/** `const { a, b: c, ...rest } = deps;` → ['a','b']（带默认值的视为可选，跳过）。 */
export function destructuredDeps(source) {
  const match = String(source).match(/const\s*\{([\s\S]*?)\}\s*=\s*deps\s*;/);
  if (!match) return [];
  return splitTopLevel(match[1]).flatMap((segment) => {
    const text = segment.trim();
    if (!text || text.startsWith('...')) return [];
    if (text.includes('=') && !text.includes(':')) return []; // 带默认值：可选依赖
    const [injected, local] = text.split(':').map((s) => s.trim());
    const key = injected || local;
    return /^[A-Za-z_$][\w$]*$/.test(key) ? [key] : [];
  });
}

/** 解析 `factoryName({ ... })` 的注入 key 集合（从 `open` 位置的 `{` 开始配平）。 */
function parseInjectedObject(text, open) {
  let depth = 0;
  let end = -1;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return [];
  return splitTopLevel(text.slice(open + 1, end)).flatMap(keysOf);
}

/**
 * bridge.js 里 `createXxx({ ... })` 的注入 key 集合。
 * NF-12：优先只认赋值上下文（`const x = createXxx({`），并去掉注释；
 * 多个候选（测试/注释/别处引用）取 key 最多的那个 —— 真实注入对象远大于举例对象。
 */
export function injectedDeps(bridgeSource, factoryName) {
  const text = stripComments(bridgeSource);
  const name = escapeRegExp(factoryName);
  const candidates = [];
  const collect = (pattern) => {
    let match;
    while ((match = pattern.exec(text))) {
      const open = text.indexOf('{', match.index + match[0].length - 1);
      if (open < 0) continue;
      candidates.push(parseInjectedObject(text, open));
    }
  };
  collect(new RegExp(`=\\s*${name}\\s*\\(\\s*\\{`, 'g'));
  if (!candidates.length) collect(new RegExp(`\\b${name}\\s*\\(\\s*\\{`, 'g'));
  if (!candidates.length) return [];
  candidates.sort((a, b) => b.length - a.length);
  return candidates[0];
}

export function missingDeps(moduleDeps, injected) {
  const have = new Set(injected);
  return [...new Set(moduleDeps)].filter((key) => !have.has(key)).sort();
}

/**
 * 取源码：`src/bridge.js` 一律走 `readBridgeSource()`（= bridge.js + 已拆出的块拼接全文）。
 * P60-R5 起控制台装配/发送链路/通道健康已搬出 bridge.js，若这里只读单文件，
 * `createConsoleRequestHandler` 这类注入对象就会“找不到”（R18 全量门禁暴露）。
 */
export function checkWiring({
  readFile = (file) => (String(file).replace(/\\/g, '/').endsWith('src/bridge.js')
    ? readBridgeSource()
    : fs.readFileSync(file, 'utf8')),
} = {}) {
  const bridge = readFile('src/bridge.js');
  const results = [];
  for (const [factory, file] of Object.entries(FACTORY_MODULES)) {
    const source = readFile(file);
    const moduleDeps = destructuredDeps(source);
    const injected = injectedDeps(bridge, factory);
    results.push({ factory, file, injectedCount: injected.length, moduleDeps: moduleDeps.length, missing: missingDeps(moduleDeps, injected) });
  }
  return results;
}
