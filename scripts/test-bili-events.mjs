// P5R-R3：B站 事件段化——事件正文来自 prompt-modules，不再是 scheduler 里的长字符串。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBiliEventPrompt } from '../plugins/dsh-genzai-sim-agi/lib/scheduler.js';
import { listPromptSegments } from '../src/prompt-modules.js';
import { planFor } from '../src/prompt-plan.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-events-'));
const opts = { providers: {}, log: () => {} };

try {
  const dm = buildBiliEventPrompt('dm', {
    dmCount: 2,
    dmHead: '主人和群友',
    dmItems: '· 主人：在吗\n· 群友：晚上好',
  }, { ...opts, characterDir: tmp });
  ok(dm.includes('【私信】') && dm.includes('2 条新私信'), '私信事件正文');
  ok(dm.includes('主人和群友') && dm.includes('在吗'), '私信事件变量');
  ok(dm.includes('bili_cli') && dm.includes('偏好校准'), '私信事件规则');

  const skipSlot = buildBiliEventPrompt('skip-slot', { reason: '累', window: '20:00–24:00' }, { ...opts, characterDir: tmp });
  ok(skipSlot.includes('【这次轻醒') && skipSlot.includes('累'), '轻醒（短）事件');
  ok(!skipSlot.includes('AGENTS.md'), '轻醒不引用 AGENTS.md');

  const skipNight = buildBiliEventPrompt('skip-night', { reason: '不想看', window: '20:00–24:00' }, { ...opts, characterDir: tmp });
  ok(skipNight.includes('不看的那晚') && skipNight.includes('两本日记'), '轻醒（整晚）事件');
  ok(!skipNight.includes('AGENTS.md'), '整晚不看引用已去掉 AGENTS.md');

  const listen = buildBiliEventPrompt('listen', {
    freshCount: 3, who: '甲、乙', ownerMid: '1425', replyDaily: 5, mineDaily: 3, minePerPerson: 1,
  }, { ...opts, characterDir: tmp });
  ok(listen.includes('【有人找我】') && listen.includes('3 条新消息'), '评论区事件');
  ok(listen.includes('1425') && listen.includes('5'), '评论区变量');
  ok(!listen.includes('AGENTS.md'), '评论区不引用 AGENTS.md');

  const live = buildBiliEventPrompt('live', { line: '@小肥鱼 在吗' }, { ...opts, characterDir: tmp });
  ok(live.includes('【直播间有人叫我】') && live.includes('@小肥鱼'), '直播间事件');
  ok(!live.includes('AGENTS.md'), '直播间不引用 AGENTS.md');

  const slot = buildBiliEventPrompt('dynamic-slot', {
    slot: '08:00', kind: 'best', kindLabel: '1 类 · 今日最佳', minLen: 60, maxLen: 140,
    pinLine: '', noteLine: '', pickLine: '`score --best` 看今天最高分', prefixLine: '⚠️ 前缀',
  }, { ...opts, characterDir: tmp });
  ok(slot.includes('【该发动态了】') && slot.includes('08:00'), '动态到点事件');
  ok(slot.includes('--kind') && slot.includes('该发动态了'), '到点事件带 --kind');
  ok(!slot.includes('AGENTS.md'), '动态不引用 AGENTS.md');

  const catchup = buildBiliEventPrompt('dynamic-catchup', {
    slot: '08:00', kind: 'game', kindLabel: '2 类 · 游戏', minLen: 60, maxLen: 140,
    pinLine: '', noteLine: '', pickLine: '`gamefeed` 看候选', prefixLine: '⚠️ 前缀',
  }, { ...opts, characterDir: tmp });
  ok(catchup.includes('【补发】') && catchup.includes('--catchup'), '动态补发事件');

  const attack = buildBiliEventPrompt('attack', { pending: 4 }, { ...opts, characterDir: tmp });
  ok(attack.includes('【该审了】') && attack.includes('4 条'), '攻击待审事件');
  ok(attack.includes('一条都不回'), '攻击待审不回复规则');

  const ta = buildBiliEventPrompt('ta', { used: 1, daily: 3, left: 2 }, { ...opts, characterDir: tmp });
  ok(ta.includes('【搭话进度】') && ta.includes('1/3'), '搭话催进度事件');
  ok(!ta.includes('至少搭 2~3 条'), '搭话事件不再写死“至少 2~3 条”');

  // 事件段只在本事件出现；其他事件段被标 event。
  const plan = planFor({ characterDir: tmp, platform: 'bili', stage: 'event', event: 'bili:dm' });
  ok(plan.ok === true && plan.ids.includes('bili-event-dm'), '事件计划收当前事件段');
  const listed = listPromptSegments(tmp, 'bili');
  const skipSeg = listed.segments.find((item) => item.id === 'bili-event-skip-slot');
  ok(skipSeg && skipSeg.events.includes('bili:skip-slot'), '事件段带 events 标记');
  ok(!plan.ids.includes('bili-event-skip-slot'), '非当前事件段不注入');

  // 现存问题：旧文案不再回流。
  const src = fs.readFileSync(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'scheduler.js'), 'utf8');
  ok(!src.includes('按 AGENTS.md 的「'), 'scheduler 不再引用 AGENTS.md 执行说明');
  ok(!src.includes('工作区 → 未分组'), '启动测试不再写“工作区 → 未分组”');
  ok(!src.includes('至少搭 2~3 条'), '搭话进度不再写死“至少 2~3 条”');
  ok(!src.includes('8) 用 bili_cli(command=\\"notify\\"'), '日记推送不再以裸 8) 开头');

  // 工具协议不再出现平台错位。
  const biliBoundary = listed.segments.find((item) => item.id === 'bili-boundary');
  ok(biliBoundary && biliBoundary.body.includes('只回写自己 running'), 'B站 边界仍含回写约束');
  ok(!listed.segments.some((item) => item.id === 'tool-protocol'), 'tool-protocol 定义已删');

  // v7 旧工具协议覆盖：P18-R2 的 19→20 迁移会按白名单清掉，不再复活。
  {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-protocol-'));
    const legacyBody = '【工具协议】\n1. 所有工具调用把提示词里的【会话令牌】作为 token 传入。\n2. 纯文本不会自动发到 QQ；发言必须调用发送工具。\n3. 收尾/等待按当前平台规则；不要绕过发送闸门。\n4. 工具不能把正文/令牌/路径写进记忆或公开回复。';
    fs.writeFileSync(path.join(legacyDir, 'prompt-modules.json'), JSON.stringify({
      version: 4,
      registryVersion: 7,
      layout: { bili: ['tool-protocol'] },
      segments: { 'tool-protocol': { body: legacyBody } },
      defaults: {},
    }), 'utf8');
    const legacyListed = listPromptSegments(legacyDir, 'bili');
    ok(!legacyListed.segments.some((item) => item.id === 'tool-protocol'), 'v7 旧工具协议覆盖被 19→20 清掉');
    ok(!legacyListed.layout.includes('tool-protocol'), '旧布局不再含 tool-protocol');
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// P42-R4：`dm-tick-err.log` 只记真错——scheduler 里不再有每次 tick 都写的 [skip-check] 噪音；
// 真错误（私信轮询 catch）仍然落盘，别把日志一起删哑。
const scheduler = fs.readFileSync(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/scheduler.js'), 'utf8');
ok(!scheduler.includes('[skip-check]'), 'scheduler 不再写 [skip-check] 噪音');
ok(scheduler.includes('dm-tick-err.log'), 'dm 轮询真错仍落盘');

if (failures) {
  console.error(`\n❌ test-bili-events 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bili-events 通过');
