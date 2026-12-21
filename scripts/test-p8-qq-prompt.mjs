// P8-R3：QQ 提示词结构/工具覆盖/群私聊/字数契约。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPresetYaml } from './preset-yaml.mjs';
import { DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION } from '../src/prompt-modules.js';
import { planFor } from '../src/prompt-plan.js';
import { composePrompt } from '../src/prompt-compose.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p8-prompt-'));
const preset = loadPresetYaml(fs.readFileSync(
  new URL('../dsh/agent-presets/qq-chat-v2/agent.cordis.yml', import.meta.url), 'utf8',
));
const prefix = String(preset.find((row) => row.id === 'persona')?.config?.prefix ?? '');
const byId = new Map(PROMPT_SEGMENTS.map((item) => [item.id, item]));
const bodyOf = (id) => String(byId.get(id)?.factoryBody ?? '');

const providers = {
  'qq-time': '【现在】2026-11-20 20:00:00 +08:00',
  'qq-head': '你是「小鲸鱼」在 QQ 里的参与者，不是主循环、不是 AI/客服；主人：主人。\n昵称「小鲸鱼」（QQ 10001）；@/叫名字/引用你的消息，都是你。\n【当前会话】群聊「测试群」｜成员 42',
  'qq-token': '【会话令牌】TOKEN',
  'qq-status': '未读 3 条；最近来自 群友A：在吗；对方可能没说完。\n唤醒：潜水，无限；触发：@/名字。',
  'qq-initial-prompt': '【初始提示词】测试群',
};

try {
  // ── 1. 预设 ────────────────────────────────────────────────────────────
  ok(prefix.length <= 700, `预设 ≤700 字（${prefix.length}）`);
  ok(prefix.startsWith('【身份】') && !prefix.includes('【硬边界】'), '预设只留身份（硬边界走共用块）');
  ok(!prefix.includes('You are a coding agent'), '不再有英文 coding-agent');
  ok(prefix.includes('{{model}}'), '保留 {{model}}');
  ok(preset.find((row) => row.id === 'persona')?.config?.suffix === '我这一面在 QQ，不在本地 shell。', 'suffix 中文');

  // ── 2. 注册表/布局 ─────────────────────────────────────────────────────
  ok(REGISTRY_VERSION >= 16, 'registry 16+');
  ok(DEFAULT_LAYOUTS.qq.length === 28, `QQ 27 段（${DEFAULT_LAYOUTS.qq.length}）`);
  for (const id of ['qq-head', 'qq-framework', 'qq-tools', 'qq-status', 'qq-wake-steps', 'qq-expression', 'qq-boundary', 'spine-loop', 'spine-address-book']) {
    ok(DEFAULT_LAYOUTS.qq.includes(id), `布局包含 ${id}`);
  }
  ok(!byId.has('qq-reminder') && !DEFAULT_LAYOUTS.qq.includes('qq-reminder'), 'qq-reminder 定义已删、不在布局');
  for (const id of ['qq-materials', 'qq-scene', 'qq-rules-pointer', 'anti-ai', 'qq-snapshot', 'qq-memory-card', 'identity', 'safety']) {
    ok(!DEFAULT_LAYOUTS.qq.includes(id), `布局不含 ${id}`);
  }
  for (const id of ['qq-snapshot', 'anti-ai', 'qq-materials', 'qq-scene', 'qq-rules-pointer']) {
    ok(!byId.has(id), `${id} 定义已删除`);
  }

  // ── 3. 工具表 42 个（P28 移除黑话工具；P13-R2 补群只读三个） ──────────
  const tools = bodyOf('qq-tools');
  const toolNames = [
    'qq_send_message', 'qq_reply', 'qq_send_burst', 'qq_send_poke', 'qq_send_private_message', 'qq_send_group_message',
    'qq_get_context_snapshot', 'qq_get_message_detail', 'qq_get_message_images', 'qq_get_forward_msg',
    'qq_get_group_members', 'qq_get_group_history', 'qq_list_groups', 'qq_get_my_recent_messages', 'qq_get_recent_messages',
    'qq_get_unread_messages', 'qq_read', 'qq_get_active_members', 'qq_status', 'qq_social_state',
    'qq_wait_for_messages', 'qq_mark_read',
    'qq_memory_append', 'qq_memory_query', 'qq_memory_remove', 'qq_memory_clear', 'home_qq_note',
    'home_prompt', 'home_token', 'home_character_card', 'home_inner_state', 'home_memory_deep',
    'home_skill', 'home_command', 'home_mailbox', 'home_subsystem', 'home_memory_access', 'home_local_text',
    'web_search', 'web_fetch',
  ];
  ok(toolNames.length === 40, 'P74-R21：当前需用工具名单 40 个（可选表情/语音/交付只在 schema 下发时用）');
  const covered = (name) => tools.includes(name)
    || (name.startsWith('qq_memory_') && tools.includes('qq_memory_append/query/remove/clear'));
  for (const name of toolNames) ok(covered(name), `工具表含 ${name}`);
  ok(!tools.includes('qq_slang_query') && !tools.includes('qq_slang_submit'), '黑话工具已移除');
  ok(!tools.includes('qq_close_conversation') && !tools.includes('qq_set_wake_config'), 'P74-R21：工具速查不再要求旧收尾/设唤醒工具');
  ok(!/ask_user_question|todo_write/.test(tools), 'P74-R21：QQ 工具速查不再要求弹窗提问/待办');

  // ── 4. 群聊/私聊分支 ───────────────────────────────────────────────────
  for (const id of ['qq-framework']) {
    ok(bodyOf(id).includes('群聊') && bodyOf(id).includes('私聊'), `${id} 有群聊/私聊分支`);
  }
  ok(bodyOf('qq-head').includes('{{headText}}') && bodyOf('qq-status').includes('{{statusText}}'), '身份/状态是 provider 模板');

  // ── 5. 首轮/后续/提醒字数 ─────────────────────────────────────────────
  const firstIds = planFor({ characterDir: tmp, platform: 'qq', stage: 'wake', event: 'qq:reason:bootstrap' }).ids;
  const laterIds = planFor({ characterDir: tmp, platform: 'qq', scenario: 'qq:timer' }).ids;
  const reminderIds = planFor({ characterDir: tmp, platform: 'qq', stage: 'reminder' }).ids;
  const compose = (ids, variant) => composePrompt({
    characterDir: tmp, scope: 'qq', variant, ids, providers, includeText: true,
    ctx: { preSleepMs: 300000, maxOutbound: 8, wakeKey: 'group:123456', reason: 'timeout' },
  });
  const first = compose(firstIds, 'wake');
  const later = compose(laterIds, 'wake');
  const reminder = compose(reminderIds, 'reminder');
  const firstChars = first.chars + prefix.length;
  const laterChars = later.chars + prefix.length;
  const reminderChars = reminder.chars + prefix.length;
  // P44：身份/一体性两段常驻，首轮/后续/提醒各 +约 546 字；预算按 1.2× 内放宽。
  ok(firstChars <= 6000, `首轮 ≤6000（详实版，${firstChars}）`);
  ok(laterChars <= 4400, `P74-R21 后续 ≤4400（每轮安全边界+新等待口径，${laterChars}）`);
  ok(reminderChars <= 2900, `P74-R21 提醒 ≤2900（每轮安全边界+新提醒，${reminderChars}）`);
  ok(first.text.includes('home_prompt(action="list"|"read")') && first.text.includes('<面>-framework / <面>-tools'),
    'P74-R21 首轮有按需读框架/工具的地址指针');
  ok(!first.text.includes('【QQ 框架】') && !first.text.includes('【QQ 工具速查】'), '首轮不内联框架/工具全文');
  ok(!later.text.includes('【QQ 框架】') && !later.text.includes('【QQ 工具速查】'), '后续无框架/工具表');
  ok(reminder.text.includes('【我的循环】') && !reminder.text.includes('【安全规则】'), '提醒只用循环 + 事实，不重发规则');
  ok((first.text.match(/【QQ 边界】/g) ?? []).length === 1, '边界只出现一次');
  ok(first.text.includes('【我的循环】') && first.text.includes('【恢复与交接】'), '循环/恢复在');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p8-qq-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p8-qq-prompt 通过');
