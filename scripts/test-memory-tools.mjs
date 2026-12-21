#!/usr/bin/env node
/** test-memory-tools.mjs —— home_memory_deep 新接口/能力接线（源码契约 + 能力矩阵）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPromptSource } from './lib/prompt-source.mjs';
import { CAPABILITIES, CAPABILITY_MATRIX } from '../src/subsystems/capabilities.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, '..', p), 'utf8');
const mcp = read('src/mcp-snowluma-safe.js');
const route = read('src/bridge/routes/social-v2-home-tools.js');
const prompt = readPromptSource();
const search = read('src/memory-search.js');
const memoryV2 = read('src/memory-v2.js');
const consolidation = read('src/memory-consolidation.js');

for (const token of ['name-short', 'review-forget', 'recall-archive', 'roundId', 'messageId', 'archiveId']) {
  assert.ok(mcp.includes(token), `MCP 缺少 ${token}`);
}
assert.ok(mcp.includes('full: z.boolean()'), 'MCP 缺少 full 参数');
assert.ok(mcp.includes('digital'), 'MCP layer 缺少 digital');
assert.ok(mcp.includes('checklist'), 'MCP layer 缺少 checklist');
// P52-R9：短时也能 q 搜；检索做减法（时间词/别名/合并）在纯模块里。
assert.ok(mcp.includes('short 也支持 q 搜'), 'MCP 工具描述应写明 short 也支持 q');
assert.ok(mcp.includes('short 也支持'), 'MCP q 参数应写明 short 支持');
assert.ok(route.includes('searchShortTermRounds'), '路由 short 层应接 searchShortTermRounds');
assert.ok(route.includes('matchedRounds'), '路由 short 层应有 q 过滤后的轮次');
assert.ok(search.includes('parseTimeQuery') && search.includes('mergeSameEvent') && search.includes('tokenizeQuery'), '检索纯模块缺函数');
assert.ok(search.includes('FIELD_WEIGHTS') && search.includes('ALIAS_GROUPS'), '检索纯模块缺权重/别名');
assert.ok(memoryV2.includes("from './memory-search.js'"), 'memory-v2 应接入 memory-search');
assert.ok(memoryV2.includes('searchEntries(out, q'), 'searchLongTerm 应走 searchEntries');
assert.ok(memoryV2.includes('searchEntries(list, q'), 'searchCritical 应走 searchEntries');
// P52-R10：整理草稿是 home_memory_deep 的新动作，不是新工具。
for (const token of ['consolidate', 'op', 'editedSelfView', 'questions']) {
  assert.ok(mcp.includes(token), `MCP 缺整理草稿参数 ${token}`);
}
assert.ok(mcp.includes('MEMORY_CONSOLIDATION_SCOPE'), 'MCP 应按 scope 只给主循环/工作注册整理参数');
assert.ok(route.includes("action === 'consolidate'"), '路由缺 consolidate 动作');
assert.ok(route.includes('CONSOLIDATION_PRINCIPAL'), '路由应限制主循环/工作');
assert.ok(route.includes('applyConsolidationDraft') && route.includes('rejectConsolidationDraft'), '路由缺 apply/reject');
assert.ok(route.includes('shrinkDraftForRead') && route.includes('maxChars: 6000'), '读草稿应压到 6k');
assert.ok(consolidation.includes('collectConsolidationMaterial') && consolidation.includes('consolidateNow'), '整理模块缺取材/编排');
assert.ok(consolidation.includes('appendLongMemory') && consolidation.includes('appendKeyMemory'), '写回应复用现有长时/关键服务');
assert.ok(consolidation.includes('backupBeforeWrite') && consolidation.includes('saveSkill'), 'self-view 应备份后写技能');
assert.ok(consolidation.includes('SELF_VIEW_READERS') && !consolidation.includes("'qq-group'"), 'self-view readers 不含群聊');

for (const token of ['markMemoryRead', 'reviewForget', 'recallArchive', 'listMemoryArchive', "layer === 'digital'", "layer === 'checklist'", 'renderMemoryChecklist']) {
  assert.ok(route.includes(token), `路由缺少 ${token}`);
}
assert.ok(route.includes("roundId") && route.includes("messageId") && route.includes("full"), '路由缺少完整版读取');

assert.ok(CAPABILITY_MATRIX.main.includes(CAPABILITIES.MEMORY_READ_ARCHIVE), '主循环缺归档读能力');
assert.ok(CAPABILITY_MATRIX.work.includes(CAPABILITIES.MEMORY_READ_ARCHIVE), '工作缺归档读能力');
assert.ok(!CAPABILITY_MATRIX.qq.includes(CAPABILITIES.MEMORY_READ_ARCHIVE), 'QQ 不应有归档读能力');
assert.ok(!CAPABILITY_MATRIX.bili.includes(CAPABILITIES.MEMORY_READ_ARCHIVE), 'B站 不应有归档读能力');

assert.ok(prompt.includes('memory-digest'), '提示词注册表缺 memory-digest');
assert.ok(prompt.includes('memory-forget'), '主循环事件缺 memory-forget');
assert.ok(!prompt.includes("seg('bili-memory-card'"), 'B站 旧记忆卡定义应已删除');

console.log('✅ test-memory-tools: 全部通过');
