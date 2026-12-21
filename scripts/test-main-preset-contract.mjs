// P7：主循环预设/注入契约——P18-R4 起预设只留身份，硬边界走注入层 + 共用块。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadPresetYaml } from './preset-yaml.mjs';
import { buildMainBootstrapPrompt, buildMainTickPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';
import { DEFAULT_LAYOUTS, PROMPT_SEGMENTS, findSegmentDef } from '../src/prompt-modules.js';
import { TYPE_SPECS } from '../src/prompt-types.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const presetFile = new URL('../dsh/agent-presets/genzai-main/agent.cordis.yml', import.meta.url);
const rows = loadPresetYaml(fs.readFileSync(presetFile, 'utf8'));
const persona = rows.find((row) => row.id === 'persona');
const prefix = String(persona?.config?.prefix ?? '');
ok(prefix.includes('【身份】') && !prefix.includes('【硬边界】'), '预设只留身份（硬边界走共用块）');
ok(!prefix.includes('coding agent') && !prefix.includes('{{model}}'), '预设不再有英文 coding-agent/模型变量');
ok(!prefix.includes('【主循环 · 安全规则') && !prefix.includes('【主循环 · 工具协议')
  && !prefix.includes('【主循环 · 表达契约') && !prefix.includes('【主循环 · 边界'),
  '预设不再重复四组主循环段');
ok(prefix.length >= 50, '预设只留身份但足够', String(prefix.length));

const bootstrap = buildMainBootstrapPrompt({
  characterName: '小鲸鱼', owner: '主人', token: 'T', config: { kernel: { spinePrompt: false } },
});
const tick = buildMainTickPrompt({
  reason: 'tick', detail: '定时想一次', characterName: '小鲸鱼', owner: '主人',
  token: 'T', config: { kernel: { spinePrompt: false } }, commands: [{ state: 'planned' }, { state: 'running' }],
  revision: 5, previousRevision: 2, innerSummary: '心里有点期待',
  heartbeatText: '【心跳】时间 2026-12-02；命令：活跃 2（planned 1 / running 1）；记忆：有更新（+3）；内心：心里有点期待；这次：定时想一次',
});

ok(bootstrap.includes('【主循环】') && bootstrap.includes('home://prompt/project-map')
  && bootstrap.includes('home://prompt/main-framework') && bootstrap.includes('home://prompt/main-tools'),
  '引导有身份 + 项目地图/框架/工具地址');
ok(!bootstrap.includes('【项目地图】') && !bootstrap.includes('【主循环框架】') && !bootstrap.includes('【主循环工具速查】'),
  '引导不内联地图/框架/工具全文');
ok(bootstrap.includes('【我的循环】') && bootstrap.includes('【主循环边界】') && !bootstrap.includes('【第一次启动】'),
  '引导有循环/边界；旧第一次启动段已退役');
ok(!bootstrap.includes('【主循环 · 引导】') && !bootstrap.includes('【常驻模式】')
  && !bootstrap.includes('【表达契约】') && !bootstrap.includes('【当前开关】'),
  '引导不再有旧重复标题');
ok(tick.includes('【醒来】') && tick.includes('【心跳】') && tick.includes('【精简开场】') && !tick.includes('【任务台账】'),
  'tick 是续接：有醒来/紧凑心跳/续接纪律、不重发任务台账');
ok(tick.includes('命令：活跃 2') && tick.includes('记忆：有更新（+3）'), 'tick 心跳带命令/记忆');
ok(tick.includes('【内心与规划】') && tick.includes('有变化再写'), 'P74-R21：tick 有内心/规划提醒');
ok(!tick.includes('【项目地图】') && !tick.includes('【主循环框架】') && !tick.includes('【主循环工具速查】'), 'tick 不内联完整地图/框架/工具表');
ok(!tick.includes('home://prompt/main-framework') && !tick.includes('home://prompt/main-tools'),
  'tick 不重发地址簿（框架/工具仅首次）');
ok(!DEFAULT_LAYOUTS.main.includes('main-status') && DEFAULT_LAYOUTS.main.includes('spine-heartbeat'),
  'main-status 退役、心跳进默认布局');
ok(!tick.includes('home_prompt(action="read", id="main-status")'), 'tick 不再回读 main-status');

const tools = String(findSegmentDef('main-tools')?.factoryBody ?? '');
for (const name of [
  'home_character_card', 'home_inner_state', 'home_memory_deep', 'home_skill',
  'home_command', 'home_subsystem', 'home_mailbox', 'home_console_say', 'home_prompt', 'home_token',
  'web_search', 'web_fetch', 'todo_write', 'ask_user_question',
]) {
  ok(tools.includes(name), `工具速查包含 ${name}`);
}
ok(!tools.includes('home_language_mode') && !tools.includes('home_work_fs'), '工具速查不含非主循环工具');
ok(/向主人弹窗提问：ask_user_question/.test(tools), 'ask_user_question 标注少用（P74-R21 文案重写）');
for (const name of ['home_character_card', 'home_inner_state', 'home_memory_deep', 'home_skill', 'home_command', 'home_subsystem', 'home_mailbox', 'home_console_say', 'home_prompt', 'home_token', 'web_search', 'web_fetch', 'todo_write', 'ask_user_question']) {
  ok(tools.includes(name), `工具格式含 ${name}`);
}
ok(tools.includes('home_skill（技巧库'), '技巧介绍在');
// P67-S4：主循环工具速查讲清桌宠新动作/限额/隐私/自主边界（不新增工具名）。
for (const phrase of ['home_pet', 'home_eye', '标题不当众念', '原图不出本机']) {
  ok(tools.includes(phrase), `工具速查含「${phrase}」`);
}
const checklist = String(findSegmentDef('main-checklist')?.factoryBody ?? '');
ok(tools.includes('home_pet') && tools.includes('移动 30 秒冷却'), 'P74-R21：桌宠新动作/冷却在工具速查');
ok(tools.includes('ta 主动开口') || tools.includes('自主：ta 自己会按时间'), '自主边界写在工具速查（不额外撑长必读清单）');
// P22-R4：主循环默认正文里不再有 50 万。
for (const id of ['main-checklist', 'main-framework']) {
  const body = String(findSegmentDef(id)?.factoryBody ?? '');
  ok(!body.includes('30 万') && !body.includes('35 万') && !body.includes('50 万'), `P74-S7 R23：${id} 不再写旧固定交接阈值`);
}

ok(DEFAULT_LAYOUTS.main.length === 19, '主循环默认布局 18 段', String(DEFAULT_LAYOUTS.main.length));
ok(DEFAULT_LAYOUTS.main.includes('main-framework') && DEFAULT_LAYOUTS.main.includes('main-tools')
  && !DEFAULT_LAYOUTS.main.includes('token-usage'), '框架/工具在布局、token-usage 不在');
ok(TYPE_SPECS['main-framework']?.type === 1 && TYPE_SPECS['main-tools']?.type === 1
  && TYPE_SPECS['main-status'] === undefined, '框架/工具=全文、main-status 定义已删');
ok(tools.includes('set-rhythm') && tools.includes('selfMinutes 5–720') && tools.includes('activeMinutes 5–10') && !tools.includes('set-heartbeat'), 'P74-R11/R21：旧 set-heartbeat 退场，工具速查写 set-rhythm 节奏范围');
ok(bootstrap.length <= 3600, '首轮不超过 3600 字（P55-R7 backend +456）', String(bootstrap.length));
ok(tick.length <= 3700, '每次醒来不超过 3700 字（registry 30 九节 + 心跳 + P55-R7 backend）', String(tick.length));
for (const removed of ['main-switches', 'main-one-shot-steps', 'main-start', 'main-loop', 'main-memo', 'main-thoughts']) {
  ok(!PROMPT_SEGMENTS.some((item) => item.id === removed), `旧段 ${removed} 已删除`);
}

if (failures) {
  console.error(`\n❌ test-main-preset-contract 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-main-preset-contract 通过');
