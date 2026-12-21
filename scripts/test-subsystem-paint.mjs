// P38-R3：画画子系统契约（目录/权限/命令/信箱/提示词/工具面/配置）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SUBSYSTEM_IDS, SUBSYSTEM_LABELS, DEPENDENT_IDS } from '../src/subsystems/catalog.js';
import { normalizeSubsystemsConfig, subsystemsConfig } from '../src/subsystems/config.js';
import { parseSubsystemKey, sessionKeyFor, subsystemWorkspacePath } from '../src/subsystems/registry.js';
import { capabilitiesFor } from '../src/subsystems/capabilities.js';
import { sendMailbox, listMailbox } from '../src/subsystems/mailbox.js';
import { createCommand, dispatchCommand, updateCommand } from '../src/subsystems/commands.js';
import { allowedToolFor, hiddenToolsFor } from '../src/tool-scope.js';
import { planFor } from '../src/prompt-plan.js';
import { listPromptSegments } from '../src/prompt-modules.js';
import { CATEGORY_SCOPES } from '../src/token-budget.js';

let pass = 0;
function ok(cond, label, extra = '') { assert.ok(cond, `${label} ${extra}`); pass += 1; }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-sub-'));
try {
  // 目录/配置
  ok(SUBSYSTEM_IDS.includes('paint'), 'catalog 有 paint');
  ok(SUBSYSTEM_LABELS.paint === '画画', '标签是画画');
  ok(DEPENDENT_IDS.includes('paint'), '画画依赖主循环');
  ok(sessionKeyFor('paint') === 'subsystem:paint', '会话 key');
  ok(parseSubsystemKey('subsystem:paint')?.id === 'paint', '解析 paint key');
  ok(subsystemWorkspacePath('C:/proj', 'paint').includes('paint-agents'), '工作区路径');

  const cfg = normalizeSubsystemsConfig({ paint: { enabled: true, gatewayUrl: 'http://192.168.1.2:8190' } });
  ok(cfg.paint.enabled === true && cfg.main.enabled === true, '画画开 → 主循环自动开');
  ok(cfg.paint.gatewayUrl === 'http://127.0.0.1:8190', '非回环网关回默认');
  ok(subsystemsConfig({ subsystems: { paint: { enabled: true } } }).paint.enabled === true, 'subsystemsConfig 读 paint');

  // 权限
  const caps = capabilitiesFor({ id: 'paint' });
  for (const cap of ['inner.read', 'card.request', 'memory.read.scoped', 'skill.request', 'command.update', 'command.ask', 'mailbox.send', 'mailbox.read', 'subsystem.status', 'subsystem.request']) {
    ok(caps.has(cap), `画画有 ${cap}`);
  }
  ok(!caps.has('qq.send'), '画画不能发 QQ');
  ok(!caps.has('command.create'), '画画不能建派单');
  ok(!caps.has('work.execute'), '画画不能执行工作');

  // 工具面
  ok(allowedToolFor('paint', 'mcp__paint__paint_image') === true, '工具面放行 paint_image');
  for (const name of ['paint_status', 'paint_video', 'paint_music']) {
    ok(allowedToolFor('paint', `mcp__paint__${name}`) === true, `工具面放行 ${name}`);
  }
  ok(allowedToolFor('paint', 'mcp__genzai__home_command') === true, '工具面放行 home_command');
  ok(allowedToolFor('paint', 'mcp__genzai__web_search') === true, '工具面放行 web');
  for (const name of ['mcp__genzai__qq_read', 'mcp__genzai__bili_cli', 'office_open', 'pwsh', 'mcp__genzai__home_work_fs', 'mcp__genzai__home_memory_access', 'mcp__genzai__home_skill_admin']) {
    ok(allowedToolFor('paint', name) === false, `工具面拒绝 ${name}`);
    ok(hiddenToolsFor('paint').includes(name), `工具面隐藏 ${name}`);
  }

  // 信箱：主循环 ↔ 画画；工作仍排除
  const sent = sendMailbox(tmp, { from: 'main', to: 'paint', kind: 'note', text: '画一只猫' });
  ok(sent.ok === true, '主循环给画画留言');
  const paintBox = listMailbox(tmp, { to: 'paint' });
  ok(paintBox.items.length === 1 && paintBox.items[0].text === '画一只猫', '画画能读自己的信箱');
  ok(sendMailbox(tmp, { from: 'work', to: 'paint', text: 'x' }).ok === false, '工作仍不能发信箱');

  // 命令：主循环派单 → 画画回写；done 必须带 artifacts
  const created = createCommand(tmp, { target: 'paint', goal: '画一只猫', payload: { kind: 'image', prompt: '猫' } }, { by: 'main', characterId: 'c1' });
  ok(created.ok === true && created.command.target === 'paint', '主循环建画画命令');
  const dispatched = dispatchCommand(tmp, created.command.id, { by: 'main' });
  ok(dispatched.ok === true && dispatched.command.state === 'planned', '主循环派画画命令');
  const running = updateCommand(tmp, created.command.id, { state: 'running' }, { by: 'system' });
  ok(running.ok === true, '系统置 running');
  const noArtifacts = updateCommand(tmp, created.command.id, { state: 'done', result: { ok: true, summary: '画好了' } }, { by: 'paint' });
  ok(noArtifacts.ok === false && noArtifacts.code === 'COMMAND_RESULT_REQUIRED', '画画 done 必须有 artifacts');
  const done = updateCommand(tmp, created.command.id, {
    state: 'done', result: { ok: true, summary: '画好了', artifacts: ['C:\\tmp\\cat.png'] },
  }, { by: 'paint' });
  ok(done.ok === true && done.command.state === 'done', '画画 done 带 artifacts');
  ok(updateCommand(tmp, created.command.id, { state: 'failed' }, { by: 'paint' }).ok === false, '终态不能再改');
  const failed = createCommand(tmp, { target: 'paint', goal: '失败测试' }, { by: 'main' });
  dispatchCommand(tmp, failed.command.id, { by: 'main' });
  updateCommand(tmp, failed.command.id, { state: 'running' }, { by: 'system' });
  const badFail = updateCommand(tmp, failed.command.id, { state: 'failed', result: {} }, { by: 'paint' });
  ok(badFail.ok === false, '画画 failed 必须写 error');
  ok(updateCommand(tmp, failed.command.id, { state: 'failed', result: { error: 'OOM' } }, { by: 'paint' }).ok === true, '画画 failed 带 error');

  // P43-R5：命令 payload v2（视频/音乐字段原样落账；3D 由 supervisor 拒收）
  const videoCmd = createCommand(tmp, {
    target: 'paint', goal: '做视频',
    payload: { media: 'video', kind: 'video', prompt: '鲸鱼', seconds: 3, size: '832x480' },
  }, { by: 'main', characterId: 'c1' });
  ok(videoCmd.ok === true && videoCmd.command.payload.seconds === 3 && videoCmd.command.payload.size === '832x480',
    '视频 payload v2 落账');
  const musicCmd = createCommand(tmp, {
    target: 'paint', goal: '做音乐',
    payload: { kind: 'music', prompt: 'piano', duration: 60, instrumental: true },
  }, { by: 'main', characterId: 'c1' });
  ok(musicCmd.ok === true && musicCmd.command.payload.duration === 60 && musicCmd.command.payload.instrumental === true,
    '音乐 payload v2 落账');

  // 提示词平台
  const plan = planFor({ characterDir: tmp, platform: 'paint', stage: 'command' });
  ok(plan.ok === true, 'paint 提示词计划 ok');
  for (const id of ['paint-time', 'paint-task', 'paint-tools', 'paint-framework', 'spine-address-book']) {
    ok(plan.ids.includes(id), `paint 计划含 ${id}`);
  }
  // R9：project-map 从画画布局撤出，地址内容必须在 spine-address-book 里还在。
  const paintListed = listPromptSegments(tmp, 'paint', { layout: plan.ids });
  const addressBook = paintListed.segments.find((item) => item.id === 'spine-address-book')?.body ?? '';
  ok(addressBook.includes('home://character-card') && addressBook.includes('home://prompt/project-map'),
    'paint 地址内容在 spine-address-book');
  ok(CATEGORY_SCOPES.includes('paint'), '用量分类含 paint');

  // preset 源文件与生成物
  const root = path.resolve('.');
  ok(fs.existsSync(path.join(root, 'dsh/agent-presets/genzai-paint/agent.cordis.yml')), 'paint preset 源文件');
  ok(fs.existsSync(path.join(root, 'plugins/dsh-genzai-sim-agi/presets/genzai-paint.patch.yml')), 'paint preset 生成物');
  const presetText = fs.readFileSync(path.join(root, 'dsh/agent-presets/genzai-paint/agent.cordis.yml'), 'utf8');
  ok(presetText.includes('GENZAI_TOOL_SCOPE: paint') && presetText.includes('profile: paint'), 'paint preset 工具范围');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-subsystem-paint：${pass} 项通过`);
