// P14-R4：B站 37 段结构 / 三场景 / 预设 / 工具面 / 字数上限（registry 19）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPresetYaml } from './preset-yaml.mjs';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION, SPINE_LAYOUTS, listPromptSegments,
} from '../src/prompt-modules.js';
import { TYPE_SPECS } from '../src/prompt-types.js';
import { planFor } from '../src/prompt-plan.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p10-prompt-'));

const EXPECTED_LAYOUT = [...SPINE_LAYOUTS.bili];
const GLOBALS = [
  'identity', 'safety', 'tool-protocol', 'pointer-address', 'source', 'admin',
  'memory-rules', 'token-usage', 'global-style',
];
const RETIRED_BILI = [
  'bili-workflow', 'bili-rules', 'bili-command', 'bili-persona', 'bili-activity', 'bili-tail',
  'bili-quota', 'bili-bestslot', 'bili-ta-progress',
];
const TOOL_COMMANDS = [
  'deps', 'selftest', 'feed', 'debrief', 'watch-video', 'video', 'subtitles', 'search',
  'recon', 'thread', 'comment', 'comment-digest', 'daily', 'share-dynamic', 'gamefeed',
  'dynamic', 'dm', 'score', 'fav', 'diary', 'quota', 'fish-guard', 'attack', 'notify', 'danmaku',
];

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const charsOf = (ids, listed) => ids
  .map((id) => listed.segments.find((item) => item.id === id))
  .filter(Boolean)
  .reduce((sum, item) => sum + Number(item.chars || 0), 0);

try {
  ok(REGISTRY_VERSION >= 30, 'registry 30', String(REGISTRY_VERSION));
  ok(PROMPT_SEGMENTS.length === 118, '注册表 118 段（P73-S2 加微信 18 段）', String(PROMPT_SEGMENTS.length));
  ok(PROMPT_SEGMENTS.filter((item) => item.retired).length === 0, '退役段已删除');
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const spec of Object.values(TYPE_SPECS)) {
    if (counts[spec.type] !== undefined) counts[spec.type] += 1;
  }
  ok(counts[1] === 42 && counts[2] === 2 && counts[3] === 50 && counts[4] === 19 && counts[5] === 5,
    '类型计数 42/2/50/19/5（P73-S2 微信 +6 全文/+9 模板/+3 值）', JSON.stringify(counts));

  ok(DEFAULT_LAYOUTS.bili.length === 42, 'bili 默认布局 41 段', String(DEFAULT_LAYOUTS.bili.length));
  ok(DEFAULT_LAYOUTS.bili.every((id, index) => id === EXPECTED_LAYOUT[index]), 'bili 布局顺序逐位一致');
  ok(GLOBALS.every((id) => !DEFAULT_LAYOUTS.bili.includes(id)), 'bili 不再内联 9 个全局段');
  ok(RETIRED_BILI.every((id) => !DEFAULT_LAYOUTS.bili.includes(id)), '退役段不在 bili 布局');
  for (const id of ['bili-framework', 'bili-steps', 'bili-status', 'bili-boundary', 'bili-materials']) {
    ok(DEFAULT_LAYOUTS.bili.includes(id), `bili 布局含 ${id}`);
  }

  const listed = listPromptSegments(tmp, 'bili');
  ok(listed.ok === true && listed.layout.length === 42, '工厂 bili 布局 42（registry 迁移后 + R9 续接）');
  ok(RETIRED_BILI.every((id) => !listed.segments.some((item) => item.id === id)), '退役段不出现在段清单');

  // 地址段运行时只注入地址（在必读清单里），正文不占常规预算；bili-takeover 同样条件注入。
  const addressIds = new Set(listed.segments.filter((item) => item.inject === 'address').map((item) => item.id));
  const budgetIds = (ids) => ids.filter((id) => !addressIds.has(id) && id !== 'bili-takeover');

  const wake = planFor({ characterDir: tmp, platform: 'bili', stage: 'wake' });
  ok(wake.ok === true && wake.ids.length === 30, '唤醒 30 段（R9 + spine-continue）', String(wake.ids?.length));
  ok(wake.ids.includes('bili-framework') && wake.ids.includes('bili-steps') && wake.ids.includes('bili-status')
    && wake.ids.includes('bili-boundary') && wake.ids.includes('bili-materials'), '唤醒含 5 个新段');
  ok(!wake.ids.includes('bili-workflow') && !wake.ids.includes('bili-rules') && !wake.ids.includes('bili-command'),
    '唤醒不含退役段');
  ok(!wake.ids.includes('bili-command-prompt') && !wake.ids.includes('bili-command-guide'), '唤醒不含命令段');
  const wakeChars = charsOf(budgetIds(wake.ids), listed);
  // P49-R5：bili-steps 补 --at/--cell/--hd；唤醒正文 +63。
  // P52-F2：bili-checklist 去掉“别处记忆读不到/要申请”旧口径，唤醒正文 -25。
  // P53-R6：bili-checklist 加 video_cli / bili_cli 分工（+48）。
  // P53-R10：bili-checklist 加“音乐材料 + 听懂 ≤500 字”与 bili-tools 加音乐材料行（+98）。
  // P54-R4：bili-checklist 加“追问用 video_cli ask 取证据+关键帧”（+59）。
// P74-S7 R21：共享安全硬边界/记忆边界/等待口径重写后的实测长度（未改 B站业务规则）。
ok(wakeChars === 5181, 'P74-R21 唤醒正文和 5181（地址段不计；六面共用文案重写后实测）', String(wakeChars));
  ok(wakeChars <= 6600, '唤醒不超过 6600');

  const events = ['skip-slot', 'skip-night', 'dm', 'listen', 'live', 'dynamic-slot', 'dynamic-catchup', 'attack', 'ta'];
  const eventChars = {};
  for (const event of events) {
    const plan = planFor({ characterDir: tmp, platform: 'bili', stage: 'event', event: `bili:${event}` });
    const own = `bili-event-${event}`;
    const ids = budgetIds(plan.ids ?? []);
    ok(plan.ok === true && ids.length === 20, `事件 ${event} 20 段（地址段不计；R9 九节）`, String(ids.length));
    ok(plan.ids.includes(own), `事件 ${event} 含自己的事件段`);
    ok(!plan.ids.some((id) => id.startsWith('bili-event-') && id !== own), `事件 ${event} 不含别的事件段`);
    eventChars[event] = charsOf(ids, listed);
  }
  ok(eventChars.dm >= 3100 && eventChars.listen >= 3300 && eventChars.ta >= 3200,
    '事件字数不低于九节后基线（地址段不计）', JSON.stringify(eventChars));
  ok(Math.max(...Object.values(eventChars)) <= 4213, '事件不超过 4213（含 backend 456 + 续接；P73-S2 +13）', String(Math.max(...Object.values(eventChars))));

  const command = planFor({ characterDir: tmp, platform: 'bili', stage: 'command' });
  const commandIds = budgetIds(command.ids ?? []);
  ok(command.ok === true && commandIds.length === 19, '命令 19 段（地址段不计；R9 九节）', String(commandIds.length));
  ok(command.ids.includes('bili-command-prompt') && command.ids.includes('bili-command-content')
    && command.ids.includes('bili-command-guide'), '命令含 3 个命令段');
  ok(!command.ids.includes('bili-steps') && !command.ids.includes('bili-framework')
    && !command.ids.includes('bili-share-via'), '命令不含流程/框架/分享');
  // P42-R3：命令段补了「debrief 结果直接带九宫格」+ watch-video 的时间段用法（1694 → 1718）。
  // P49-R5：bili-command-content 补 --at/--cell/--hd（3559 → 3597）。
  // P52-F2：bili-checklist 去隔离旧口径（-25）。
  // P53-R6：bili-checklist 加 video_cli / bili_cli 分工（+48）。
  // P53-R10：bili-checklist + bili-tools 音乐材料行（+98）。
  // P54-R4：bili-checklist 加追问提示（+59）。
  const commandChars = charsOf(commandIds, listed);
ok(commandChars === 4218, 'P74-R21 命令正文和 4218（含指定内容；六面共用文案重写后实测）', String(commandChars));
  const commandNoContent = charsOf(commandIds.filter((id) => id !== 'bili-command-content'), listed);
ok(commandNoContent === 3876, 'P74-R21 命令正文和 3876（无指定内容；实测）', String(commandNoContent));
ok(commandChars <= 4218, 'P74-R21 命令不超过 4218（含安全硬段 + 续接）');

  const yml = fs.readFileSync(path.join(root, 'dsh/agent-presets/genzai-bili/agent.cordis.yml'), 'utf8');
  const persona = loadPresetYaml(yml).find((item) => item.id === 'persona').config;
  ok(persona.prefix.length === 92, '预设 prefix 92 字', String(persona.prefix.length));
  ok(persona.suffix.length === 27, '预设 suffix 27 字', String(persona.suffix.length));
  ok(!persona.prefix.includes('You are a coding agent'), '预设不再有英文 coding-agent 开头');
  ok(persona.prefix.includes('【身份】') && !persona.prefix.includes('【硬边界】'), '预设只留身份（硬边界走共用块）');
  ok(persona.suffix.includes('B站') && !persona.suffix.includes('not QQ'), 'suffix 已中文化');

  const byId = new Map(listed.segments.map((item) => [item.id, item]));
  const tools = byId.get('bili-tools').body;
  ok(TOOL_COMMANDS.every((name) => tools.includes(name)), 'bili-tools 覆盖 25 个命令');
  ok(tools.includes('bili_cli(command="help")'), 'bili-tools 指到 help');
  // P47-R6：默认分镜/旧九宫格/本地视频要教到。
  ok(tools.includes('分镜图') && tools.includes('--uniform') && tools.includes('--no-strip'), 'bili-tools 教默认分镜与 --uniform/--no-strip');
  ok(tools.includes('--list-local') && tools.includes('--local') && tools.includes('<数据根>/videos/'), 'bili-tools 教本地视频入口');
  ok(tools.includes('.srt') && tools.includes('.ass') && tools.includes('.vtt'), 'bili-tools 教同名 sidecar');
  ok(byId.get('bili-steps').body.includes('--local') && byId.get('bili-steps').body.includes('<数据根>/videos/'), 'steps 提本地视频');
  ok(byId.get('bili-command-content').body.includes('分镜') && byId.get('bili-command-content').body.includes('--uniform'), '命令阶段提分镜/--uniform');
  ok(!byId.get('bili-tools').body.includes('结果里会直接带九宫格'), '旧九宫格文案已换掉');
  ok(byId.get('bili-steps').body.includes('bili_cli(command="deps")'), 'steps 含 deps 体检');
  ok(byId.get('bili-steps').body.includes('comment --oid'), 'steps 含评论入口');
  // P49-R5：单帧放大/--hd/扫描缓存/LINES/慢片收口/默认 720p 保速度。
  ok(tools.includes('--at') && tools.includes('--cell') && tools.includes('--hd'), 'bili-tools 教单帧放大/--hd');
  ok(tools.includes('扫描缓存') && tools.includes('LINES:') && tools.includes('285s'), 'bili-tools 教缓存/LINES/收口');
  ok(tools.includes('720p') && tools.includes('保速度'), 'bili-tools 解释默认 720p 是保速度');
  ok(tools.includes('cache'), 'bili-tools 命令表含 cache');
  ok(byId.get('bili-steps').body.includes('--at') && byId.get('bili-steps').body.includes('--hd'), 'steps 提单帧放大/--hd');
  ok(byId.get('bili-command-content').body.includes('--at') && byId.get('bili-command-content').body.includes('--hd'), '命令阶段提单帧放大/--hd');
  ok(byId.get('bili-status').body.includes('{{dailyCap}}') && byId.get('bili-status').body.includes('{{bestSlot}}'),
    'status 带额度/档位变量');
  ok(byId.get('bili-boundary').body.includes('只回写自己 running'), 'boundary 有回写边界');
  ok(byId.get('bili-framework').body.includes('最高优先'), 'framework 有命令最高优先');
  ok(byId.get('bili-materials').type === 2, 'materials 是类型 2 地址簿');
  ok(byId.get('bili-boundary').safety === true, 'boundary 标安全段');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p10-bili-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p10-bili-prompt 通过');
