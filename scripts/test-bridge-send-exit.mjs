#!/usr/bin/env node
/**
 * P60-R6：发送链路「唯一出口」门禁。
 *
 * 钉住四件事（R2 规格二 §2.2 + 本任务书第 2 条）：
 *  1. `onebotSend(` 只允许出现在 `src/bridge/send-chain.js`（它自己的定义、outbox 回调、sendMessagesV2 调用）；
 *     其余 `src/**.js`（含 bridge.js）一个都不许有 —— 想抄近路直接发消息必须改门禁。
 *  2. 原始 OneBot 发送动作（send_private_msg / send_group_msg / upload_private_file）同样只在 send-chain 里出现。
 *  3. `send-chain.js` 的模块导出恰恰是 5 个：createSendChain + 4 个纯助手；工厂返回值恰恰是白名单那 31 个，
 *     且 `onebotSend` 不在返回值里（不是「新导出能发消息」，而是根本没有这个导出）。
 *  4. bridge.js 只装配一次 createSendChain，且不再定义任何发送函数 / 不再自己 createOutbox。
 *
 * 为什么是 grep 级：发送是唯一出口，任何“顺手新开一个发送函数”都是一次静默的口子；静态白名单能立刻红。
 * 行为面由 test-bridge-send-chain / test-outbox / test-audit-bridge 继续兜底。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SEND_CHAIN = path.join(ROOT, 'src', 'bridge', 'send-chain.js');

function walkJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/** 去掉整行注释再找锚点：注释里提 onebotSend()/send_group_msg 不算实现。 */
function codeLines(source) {
  return source.split('\n').filter((line) => {
    const t = line.trim();
    return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
  });
}

const files = walkJs(path.join(ROOT, 'src'));
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const sendChainSource = fs.readFileSync(SEND_CHAIN, 'utf8');

// ── 1. 原始发送入口只在 send-chain.js ────────────────────────────────────
const RAW_ENTRIES = ['onebotSend(', 'send_private_msg', 'send_group_msg', 'upload_private_file'];
for (const token of RAW_ENTRIES) {
  for (const file of files) {
    if (path.resolve(file) === path.resolve(SEND_CHAIN)) continue;
    const hits = [];
    codeLines(fs.readFileSync(file, 'utf8')).forEach((line, i) => {
      if (line.includes(token)) hits.push(i + 1);
    });
    assert.equal(
      hits.length,
      0,
      `${rel(file)} 出现了原始发送入口 ${token}（第 ${hits.slice(0, 5).join(',')} 行）：` +
      '发送只能走 src/bridge/send-chain.js 里的 auditAndSend/sendToQQ/sendMessagesV2',
    );
  }
}
for (const token of RAW_ENTRIES) {
  assert.ok(sendChainSource.includes(token), `send-chain.js 应保留原始发送入口 ${token}`);
}
// onebotSend 是内部函数：既不许 export，也不许出现在工厂返回对象里（第 3 条再细查）。
assert.ok(!/export\s+(?:async\s+)?function\s+onebotSend\s*\(/.test(sendChainSource), 'onebotSend 不许被导出');
assert.ok(/async function onebotSend\(/.test(sendChainSource), 'onebotSend 必须是 send-chain.js 的内部函数');

// ── 2. 依赖方向：send-chain 不认识 bridge.js / 宿主 ───────────────────────
const importSpecs = [...sendChainSource.matchAll(/import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)].map((m) => m[1]);
for (const spec of importSpecs) {
  assert.ok(!/(^|\/)\.\.\/bridge\.js$/.test(spec), `send-chain.js 反向 import 了 ../bridge.js（${spec}）`);
  assert.ok(!spec.includes('plugins/'), `send-chain.js import 了宿主 plugins/**（${spec}）`);
}
assert.ok(!importSpecs.some((spec) => spec.includes('channel-health')), 'send-chain.js 不得 import channel-health（只能走注入回调）');

// ── 3. 导出白名单：模块导出 + 工厂返回 ──────────────────────────────────
const moduleExports = [
  ...[...sendChainSource.matchAll(/^export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]),
  ...[...sendChainSource.matchAll(/^export\s+const\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]),
  ...[...sendChainSource.matchAll(/^export\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"]/gm)]
    .flatMap((m) => m[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop().trim()).filter(Boolean)),
];
// P75-R7 / D5-BE-L3：splitLongSegment 的实现留在纯模块 ./split-long-segment.js；
// P79-S5：send-chain 现在**引用**它（长消息分段接线），但仍不定义/不导出/不重导出；
// 扫描器仍把 `export { … } from` 计入 moduleExports，防止它被重新导出绕过白名单。
const EXPECTED_MODULE_EXPORTS = ['createSendChain', 'escapeCqText', 'isSendToolName', 'isSilentMarker', 'unquoteJsonString'];
assert.deepEqual(
  moduleExports.slice().sort(),
  EXPECTED_MODULE_EXPORTS.slice().sort(),
  'send-chain.js 的模块导出必须恰好是 createSendChain + 4 个纯助手（新增导出请先改这里的白名单并说明理由）',
);
assert.match(
  sendChainSource,
  /import\s*\{\s*splitLongSegment\s*\}\s*from\s*'\.\/split-long-segment\.js'/,
  'send-chain.js 应从 ./split-long-segment.js import splitLongSegment（P79-S5 长消息分段接线）',
);
assert.ok(
  !/export\s+(?:async\s+)?function\s+splitLongSegment\s*\(/.test(sendChainSource),
  'send-chain.js 不得重新定义 splitLongSegment（实现留在纯模块）',
);
assert.ok(!moduleExports.includes('splitLongSegment'), 'send-chain.js 不导出、也不重导出 splitLongSegment');

// 工厂返回对象：从 `  return {` 到同名缩进的 `  };`
const returnStart = sendChainSource.lastIndexOf('\n  return {\n');
assert.ok(returnStart > 0, 'send-chain.js 找不到工厂的 return 对象');
const returnEnd = sendChainSource.indexOf('\n  };\n}', returnStart);
assert.ok(returnEnd > returnStart, 'send-chain.js 的工厂 return 对象没有正确闭合');
const returnBlock = sendChainSource.slice(returnStart, returnEnd);
const namesPart = returnBlock.slice(returnBlock.indexOf('{') + 1);
const factoryReturns = [...namesPart.matchAll(/([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
const EXPECTED_FACTORY_RETURNS = [
  'assertOutboundAuditOk', 'auditAndSend', 'captureSendGuard', 'computeGapsV2',
  'isConnectionSendError', 'lastSendFailed', 'lastSendSucceeded', 'onebotSendSegments',
  'outbox', 'redactKnownTokensOnly', 'resolveHttpTarget', 'resolveVoicePathForOperator',
  'resolveVoicePathForV2', 'sendMessagesV2', 'sendOwnerAttachment', 'sendStickerV2',
  'sendToQQ', 'sendVoiceForV2', 'sendVoiceV2', 'shouldAuditKey', 'shouldBlockSilentReply',
  'synthesizeVoiceText', 'verifyVoiceMessageSent', 'voiceBudgetCheck', 'voiceBudgetCommit',
  'voiceCfg', 'voiceCloudSettings', 'voiceLastSentAt', 'voiceLibrary', 'voiceSendTimes',
  'voiceTriggerBlock',
];
assert.deepEqual(
  factoryReturns.slice().sort(),
  EXPECTED_FACTORY_RETURNS.slice().sort(),
  'createSendChain 的返回值必须恰好是这 31 个既有出口（onebotSend/enqueueSend/awaitGlobalSendSlot 不在其中）',
);
for (const forbidden of ['onebotSend', 'enqueueSend', 'awaitGlobalSendSlot', 'splitLongSegment', 'splitByPlaceholder', 'clampGapV2']) {
  assert.ok(!factoryReturns.includes(forbidden), `工厂返回了内部函数 ${forbidden}：这会让调用方绕过唯一出口`);
}

// ── 4. bridge.js 只剩一行装配 ───────────────────────────────────────────
const bridgeSource = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
assert.equal(
  (bridgeSource.match(/createSendChain\s*\(/g) ?? []).length,
  1,
  'src/bridge.js 必须恰好调用一次 createSendChain（装配只留一行）',
);
assert.match(
  bridgeSource,
  /\} = createSendChain\(\{[\s\S]*?\}\);/,
  'src/bridge.js 的装配必须保持 `} = createSendChain({...});` 的解构形式',
);
for (const name of ['sendToQQ', 'auditAndSend', 'sendMessagesV2', 'sendOwnerAttachment', 'sendVoiceV2', 'sendStickerV2', 'onebotSend']) {
  assert.ok(
    !new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).test(bridgeSource),
    `src/bridge.js 仍在定义 ${name}（发送链路应只在 send-chain.js）`,
  );
}
assert.ok(!bridgeSource.includes('createOutbox('), 'src/bridge.js 不应再自己 createOutbox（outbox 已随发送链搬走）');
assert.match(
  bridgeSource,
  /from '\.\/bridge\/send-chain\.js'/,
  'src/bridge.js 必须 import { createSendChain, … } from ./bridge/send-chain.js',
);

console.log('✓ test-bridge-send-exit：唯一出口（onebotSend 只在 send-chain）+ 导出/返回白名单 + bridge.js 只装配一次');
