#!/usr/bin/env node
/**
 * P31-R3 源码契约：工作页「全部命令」+ 取消入口 + QQ 回执展示；
 * 后端 /work 返回 allCommands；命令结果归一化包含 sent/failed/messageId。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const workUi = read('plugins/dsh-genzai-sim-agi/src-ui/16d-work.js');
const workRoute = read('plugins/dsh-genzai-sim-agi/lib/routes/work.js');
const commands = read('src/subsystems/commands.js');

assert.ok(workUi.includes('命令表（全部系统）'), '工作页缺少「命令表（全部系统）」');
assert.ok(!workUi.includes('setAllOpen'), '命令表应默认展开，不再折叠');
assert.ok(workUi.includes('cancelOne') && workUi.includes('/commands'), '工作页缺少取消入口');
assert.ok(workUi.includes('workResultText') && workUi.includes('回写'), '工作页缺少回执展示');
assert.ok(workUi.includes('workTargetLabel'), '全部命令缺少目标徽章');
assert.ok(workRoute.includes('allCommands') && workRoute.includes('allActive'), '/work 未返回全部命令');
assert.ok(workRoute.includes('sent:') && workRoute.includes('messageId'), '/work 结果未带 sent/messageId');
assert.ok(commands.includes('normalizeResult') && commands.includes('topLevelResult'), '命令结果未做别名归一化');
assert.ok(commands.includes('sent') && commands.includes('failed') && commands.includes('messageId'), '命令结果缺 sent/failed/messageId');
assert.ok(commands.includes('已发出'), '命令结果缺“已发出”摘要');

console.log('✓ test-p31-ui');
