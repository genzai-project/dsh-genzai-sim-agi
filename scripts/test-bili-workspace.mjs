// B站生物钟会话归组：新会话走 workspaceId；旧会话不强行迁移。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readPromptSource } from './lib/prompt-source.mjs';
import { BILI_WORKSPACE_TITLE, biliSessionCreateParams, biliWorkspacePath } from '../plugins/dsh-genzai-sim-agi/lib/bili-workspace.js';

const base = '<本机路径>';
assert.equal(biliWorkspacePath(base), path.join(base, 'state', 'bili-agents'));
assert.equal(BILI_WORKSPACE_TITLE, 'GENZAI-B站');
assert.deepEqual(biliSessionCreateParams({ workspaceId: 'ws-1', cwd: 'C:\\tmp' }), { workspaceId: 'ws-1' },
  '有 workspaceId 时不能再传 cwd（两者互斥）');
assert.deepEqual(biliSessionCreateParams({ workspaceId: 'ws-1', agentPreset: 'standard' }), { workspaceId: 'ws-1', agentPreset: 'standard' },
  'workspace 与 preset 可以同时存在');
assert.deepEqual(biliSessionCreateParams({ cwd: 'C:\\tmp' }), { cwd: 'C:\\tmp' },
  '旧版没有工作区服务时才退回 cwd');

const scheduler = fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/scheduler.js', 'utf8');
assert.ok(scheduler.includes('ensureBiliWorkspace'), 'scheduler 必须创建工作区');
assert.ok(scheduler.includes('resolveBiliAgentPreset'), 'scheduler 必须解析 DSH preset');
assert.ok(scheduler.includes('agentPreset: await resolveBiliAgentPreset()'), '建会话必须带 agentPreset');
assert.ok(scheduler.includes('biliSessionCreateParams'), 'scheduler 必须走 workspaceId/cwd 选择器');
assert.ok(scheduler.includes('workspaceController'), '必须使用 DSH workspaceController');
assert.ok(!scheduler.includes('sessionController.create({ sessionId, cwd })'), '不能只传 cwd 创建新会话');
assert.ok(scheduler.includes('sessionReady = false'), '创建失败不能标 ready');
const promptSegments = readPromptSource();
assert.ok(promptSegments.includes('读两本日记：diary show') && promptSegments.includes('diary show --private'),
  'B站 唤醒必须读两本日记（bili_cli 的 diary 命令）');
assert.ok(!scheduler.includes("path.join(biliDir, 'whale-diary.md')"), '日记提示词不再拼本地路径');
assert.ok(!scheduler.includes('node bili.mjs'), 'B站 提示词不再教 node bili.mjs');
assert.ok(!scheduler.includes('~/.dsh/surfcore/bili/whale-diary.md'), '日记提示词不能再写账号级硬路径');

const index = [
  fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/index.js', 'utf8'),
  fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/services/runtime-control.js', 'utf8'),
].join('\n');
assert.ok(index.includes('workspacePath: biliWorkspace'), 'index 必须传专用 workspacePath');
assert.ok(index.includes('cwd: biliWorkspace'), '旧版 fallback cwd 也不能再是用户主目录');
assert.ok(index.includes("agentPreset") && index.includes("'genzai-bili'"), 'B站 调度必须用 genzai-bili preset');
assert.ok(index.includes('startBiliScheduler') && index.includes('stopBiliScheduler'), '总控必须能启停 B站 调度');
assert.ok(!index.includes('cwd: os.homedir()'), '不能再用 os.homedir() 当 B站会话 cwd');

const bridge = fs.readFileSync('src/bridge.js', 'utf8');
const memory = fs.readFileSync('src/bili-memory.js', 'utf8');
assert.ok(bridge.includes('biliDir: CHARACTER_ID ? characterPaths(CHARACTER_ID).biliDir : null'),
  'bridge 必须把当前角色的 biliDir 传给记忆');
assert.ok(memory.includes('if (biliDir) paths.bili = biliDir'),
  '记忆模块必须支持角色级 biliDir');
assert.ok(memory.includes("ledgerFile('whale-diary.md')") && memory.includes("ledgerFile('scores.json')"),
  '角色级缺文件时必须回退账号级账本');
console.log('✅ B站会话工作区归组测试通过');
