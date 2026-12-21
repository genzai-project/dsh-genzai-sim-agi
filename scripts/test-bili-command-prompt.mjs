// R31：B站 命令优先提示；命令完成后问主循环是否结束本轮。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBiliCommandPrompt, biliIdentityVars, COMMAND_PROMPT_MAX } from '../plugins/dsh-genzai-sim-agi/lib/scheduler.js';
import { createCommand, dispatchCommand, readCommands } from '../src/subsystems/commands.js';
import { findSegmentDef } from '../src/prompt-modules.js';

const prompt = buildBiliCommandPrompt({
  id: 'cmd-bili-1',
  taskCode: 'BILI-1',
  goal: '看一个视频并总结',
  plan: '1. 看视频 2. 写总结',
  risk: 'R1',
  state: 'planned',
}, { sessionId: 'bili-whale', token: 'bili-token-fixture', characterDir: '__no_such_dir__' });

for (const text of [
  '【主循环命令 · 最高优先】', 'cmd-bili-1', '看一个视频并总结',
  '优先于生物钟', 'home_command(action="update"', 'home_command(action="ask"',
  '这轮 B站 任务结束了吗', 'refCommand=cmd-bili-1', '不自己归档',
  'bili_cli', '没有本地 fs/pwsh', '【会话令牌】bili-token-fixture',
]) {
  assert.ok(prompt.includes(text), `命令提示缺：${text}`);
}
assert.match(prompt, /状态=planned/);
assert.match(prompt, /风险=R1/);
assert.ok(prompt.startsWith('【本次命令 · 最高优先】'), '命令领行在提示最前');
assert.ok(!prompt.includes('（未提供）'), '命令提示不再出现身份「（未提供）」');
assert.ok(prompt.length > 2000, `完整命令提示 >2000（实际 ${prompt.length}）`);
assert.ok(prompt.length <= COMMAND_PROMPT_MAX, `完整命令提示 ≤${COMMAND_PROMPT_MAX}（实际 ${prompt.length}）`);
assert.equal((prompt.match(/【现在】/g) ?? []).length, 1, 'B站 命令时间只出现一次');
assert.ok(prompt.includes('【资料】') && prompt.includes('home://character-card'), 'B站 命令带资料地址簿');
// P52-R8：命令布局不含工具段，但出厂 bili-tools 必须带“看完写一句”（完整唤醒/事件里会看到）。
assert.ok(String(findSegmentDef('bili-tools')?.factoryBody ?? '').includes('看完写一句')
  && String(findSegmentDef('bili-tools')?.factoryBody ?? '').includes('home_memory_deep(add-long)'),
'bili-tools 出厂正文缺“看完写一句”');
assert.equal((prompt.match(/【资料】/g) ?? []).length, 1, 'B站 命令资料只出现一次');
assert.ok(prompt.includes('home_command(action="status", id="cmd-bili-1"'), '命令全文用 home_command(status) 读');
assert.equal(buildBiliCommandPrompt({}), '', '没有 id 返回空串');

const withLang = buildBiliCommandPrompt({ id: 'cmd-lang', goal: '带语言模式' }, { characterDir: '__no_such_dir__' });
assert.ok(withLang.includes('【语言模式】') && withLang.includes('home_language_mode'), '命令提示带语言模式指针');
assert.ok(!withLang.includes('像真人在 QQ 上聊天'), '命令提示不内联语言模式正文');

const withContent = buildBiliCommandPrompt({
  id: 'cmd-content',
  goal: '看 BV1xx411c7mD 这个视频，告诉我讲了什么',
  state: 'planned',
}, { sessionId: 'bili-whale', token: 'bili-token-fixture', characterDir: '__no_such_dir__' });
for (const text of ['【指定内容】', 'BV1xx411c7mD', 'debrief', 'watch-video', '不只看 feed 一眼', '分镜', '--uniform', '--at', '--cell', '--hd']) {
  assert.ok(withContent.includes(text), `指定内容提示缺：${text}`);
}
assert.ok(withContent.includes('【主循环命令 · 最高优先】'), '指定内容仍带命令头');

const noContent = buildBiliCommandPrompt({ id: 'cmd-plain', goal: '随便逛逛' }, { sessionId: 'bili-whale', characterDir: '__no_such_dir__' });
assert.ok(!/【指定内容】(视频|链接|内容)：/.test(noContent), '没有 BV/链接时不注入指定内容段');

const payloadContent = buildBiliCommandPrompt({
  id: 'cmd-payload',
  goal: '按 payload 处理',
  payload: { bvid: 'BV1ab411T7i8' },
}, { sessionId: 'bili-whale', characterDir: '__no_such_dir__' });
assert.ok(payloadContent.includes('【指定内容】') && payloadContent.includes('BV1ab411T7i8'), 'payload.bvid 也能进指定内容');

// 身份：从角色/配置取名字与主人，模板不许再渲染「（未提供）」。
{
  const identified = buildBiliCommandPrompt({ id: 'cmd-identity', goal: '认人' }, {
    characterDir: '__no_such_dir__', characterName: '小鲸鱼', owner: '主人',
  });
  assert.ok(identified.includes('你是小鲸鱼') && identified.includes('我的主人是主人'), '命令提示带角色名/主人');
  assert.ok(!identified.includes('（未提供）'), '命令提示没有（未提供）');
  const fallback = biliIdentityVars({ characterDir: '__no_such_dir__', config: {} });
  assert.ok(fallback.characterName && fallback.owner, '身份变量有可读兜底');
  assert.ok(!fallback.characterName.includes('未提供') && !fallback.owner.includes('未提供'), '身份兜底不是（未提供）');
}

// P52-F1：领行带旧 ask 已 done 提醒；完整命令不再被 2000 截断。
{
  const longGoal = `看 BV1ab411T7i8 并写看点。${'细节'.repeat(2000)}尾标记`;
  const full = buildBiliCommandPrompt({
    id: 'cmd-20261205-0163', taskCode: 'BILI-0163', state: 'running', risk: 'R1',
    goal: longGoal, payload: { bvid: 'BV1ab411T7i8' },
  }, { sessionId: 'bili-whale', token: 'bili-token-fixture', characterDir: '__no_such_dir__', doneAskIds: ['cmd-20261205-0162'] });
  assert.ok(full.length > 2000, `完整命令 >2000（实际 ${full.length}）`);
  assert.ok(full.length <= COMMAND_PROMPT_MAX, `完整命令 ≤${COMMAND_PROMPT_MAX}`);
  assert.ok(full.includes('0163') && full.includes('BV1ab411T7i8'), '完整命令含 id/BV');
  assert.ok(full.includes('cmd-20261205-0162') && full.includes('不要再查'), '领行提醒旧 ask 已 done 不要再查');
  assert.ok(full.indexOf('【本次命令 · 最高优先】') === 0, '领行在最前');
}

// P52-R3：已引导会话只发短命令（≤2000；领行/目标/内容/回写/安全不丢）。
const short = buildBiliCommandPrompt({
  id: 'cmd-short',
  taskCode: 'BILI-2',
  goal: '看 BV1xx411c7mD 并写一句看点',
  plan: '先 watch 再写',
  state: 'planned',
  risk: 'R1',
  payload: { bvid: 'BV1xx411c7mD' },
}, { sessionId: 'bili-whale', token: 'bili-token-fixture', characterDir: '__no_such_dir__', primed: true });
assert.ok(short.length > 0 && short.length <= 2000, `已引导命令 ≤2000（实际 ${short.length}）`);
assert.ok(short.startsWith('【本次命令 · 最高优先】'), '已引导命令也把领行放最前');
for (const text of [
  '【主循环命令 · 最高优先】', 'cmd-short', 'BILI-2', '看 BV1xx411c7mD',
  '【指定内容】', 'BV1xx411c7mD', '【回写】', 'home_command(action="update"',
  '【安全】', 'bili_cli', '没有本地 fs/pwsh', '【会话令牌】bili-token-fixture',
]) {
  assert.ok(short.includes(text), `短命令缺：${text}`);
}
assert.ok(!short.includes('（未提供）'), '短命令没有（未提供）');
assert.ok(!short.includes('【资料】') && !short.includes('【B站 工具速查】'), '短命令不重发资料/工具段');
assert.ok(!short.includes('优先于生物钟'), '短命令保留安全但不重发完整命令框架');

// 主循环命令链路：create 是 draft，必须 dispatch 到 planned，B站 才会被 supervisor 叫醒。
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-cmd-'));
  try {
    const created = createCommand(tmp, { target: 'bili', goal: '看 BV1xx411c7mD 并总结' }, { by: 'main', characterId: 'c1' });
    assert.ok(created.ok === true, 'create bili command');
    assert.equal(created.command.state, 'draft', 'create 后是 draft');
    const dispatched = dispatchCommand(tmp, created.command.id, { by: 'main' });
    assert.ok(dispatched.ok === true, 'dispatch bili command');
    assert.equal(dispatched.command.state, 'planned', 'dispatch 后是 planned');
    const listed = readCommands(tmp).items.find((item) => item.id === created.command.id);
    assert.equal(listed?.state, 'planned', '命令表里是 planned');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log('✅ test-bili-command-prompt 通过');
