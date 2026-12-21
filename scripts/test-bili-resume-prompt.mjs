#!/usr/bin/env node
/**
 * P52-R3：B站 续接提示（≤2000）——只带时间/令牌/本次事件或命令/提醒，不重发 27 段框架。
 * 运行：node scripts/test-bili-resume-prompt.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBiliResumePrompt, buildBiliEventPrompt, buildBiliCommandPrompt } from '../plugins/dsh-genzai-sim-agi/lib/scheduler.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-resume-'));
const token = `T${'x'.repeat(35)}`;
const command = {
  id: 'cmd-bili-resume', state: 'planned', risk: 'R1', taskCode: 'BILI-9',
  goal: '看 BV1xx411c7mD 这条视频，记下 BV/UP/时长/分类/看点',
  plan: '先 watch，再写短时，最后回写',
  constraints: '不公开评论',
  payload: { bvid: 'BV1xx411c7mD', content: 'https://www.bilibili.com/video/BV1xx411c7mD' },
};

try {
  const wake = buildBiliResumePrompt({ eventType: 'wake', data: { atText: '23:40', window: '22:00-24:00' }, token, characterDir: tmp });
  ok(wake.length > 0 && wake.length <= 2000, `生物钟续接 ≤2000（实际 ${wake.length}）`);
  ok(wake.includes('【B站 · 续接') && wake.includes('【会话令牌】'), '有续接头与令牌');
  ok(wake.includes('【提醒】') && wake.includes('bili_cli'), '有 bili_cli 提醒');
  ok(wake.includes('【身份】') && wake.includes('我的主人是'), '续接带一行身份');
  ok(!wake.includes('（未提供）'), '续接身份不是（未提供）');
  ok(!wake.includes('【我是谁】') && !wake.includes('【同一个我】'), '不重发身份框架');
  ok(!wake.includes('【B站 工具速查】') && !wake.includes('【B站 框架】'), '不重发 B站 工具/框架');
  ok(!wake.includes('{{'), '没有未替换变量');
  const named = buildBiliResumePrompt({
    eventType: 'wake', characterDir: tmp, characterName: '小鲸鱼', owner: '主人',
  });
  ok(named.includes('你是小鲸鱼') && named.includes('我的主人是主人'), '续接身份用角色名/主人');
  ok(!named.includes('（未提供）'), '续接身份没有（未提供）');

  const dm = buildBiliResumePrompt({
    eventType: 'dm', token, characterDir: tmp,
    data: { dmCount: 2, dmHead: '主人刚发私信', dmItems: '· 主人：在干嘛\n· 朋友：看这个' },
  });
  ok(dm.length <= 2000, `私信续接 ≤2000（实际 ${dm.length}）`);
  ok(dm.includes('私信 2 条') && dm.includes('主人：在干嘛'), '私信正文保留');
  ok(dm.includes('【现在】') && dm.includes('【语言模式】'), '有时间与语言模式');

  const cmd = buildBiliResumePrompt({ command, token, characterDir: tmp });
  ok(cmd.length <= 2000, `命令续接 ≤2000（实际 ${cmd.length}）`);
  ok(cmd.startsWith('【本次命令 · 最高优先】'), '命令续接领行在最前');
  for (const text of [
    '【主循环命令 · 最高优先】', 'cmd-bili-resume', 'BILI-9', '看 BV1xx411c7mD',
    '【指定内容】', 'BV1xx411c7mD', '【回写】', 'home_command(action="update"',
    '【安全】', 'bili_cli', '没有本地 fs/pwsh', '【会话令牌】',
  ]) ok(cmd.includes(text), `命令续接含：${text}`);
  ok(!cmd.includes('【资料】') && !cmd.includes('【B站 工具速查】'), '命令续接不重发资料/工具段');

  // 显式 primed 参数（纯函数）与完整布局对比
  const eventPrimed = buildBiliEventPrompt('dm', { dmCount: 1, dmHead: 'h', dmItems: 'text' }, {
    principalToken: token, characterDir: tmp, primed: true,
  });
  ok(eventPrimed.length <= 2000 && eventPrimed.includes('【B站 · 续接'), 'buildBiliEventPrompt(primed=true) 走短续接');
  const eventFull = buildBiliEventPrompt('dm', { dmCount: 1, dmHead: 'h', dmItems: 'text' }, {
    principalToken: token, characterDir: tmp, primed: false,
  });
  ok(eventFull.length > eventPrimed.length, `完整事件比续接长（${eventFull.length} > ${eventPrimed.length}）`);
  ok(eventFull.length > 1000, '完整事件仍是完整布局');

  const cmdPrimed = buildBiliCommandPrompt(command, {
    sessionId: 'bili-whale-test', token, characterDir: tmp, primed: true,
  });
  ok(cmdPrimed.length <= 2000 && cmdPrimed.includes('【回写】') && cmdPrimed.includes('【安全】'), 'buildBiliCommandPrompt(primed=true) ≤2000 且保留回写/安全');
  const cmdFull = buildBiliCommandPrompt(command, { sessionId: 'bili-whale-test', token, characterDir: tmp, primed: false });
  ok(cmdFull.length > cmdPrimed.length && cmdFull.includes('【资料】'), `完整命令比续接长（${cmdFull.length} > ${cmdPrimed.length}）`);

  const longGoal = buildBiliResumePrompt({
    command: { ...command, goal: `长目标${'看'.repeat(5000)}结尾` }, token, characterDir: tmp,
  });
  ok(longGoal.length <= 2000, `超长目标仍 ≤2000（实际 ${longGoal.length}）`);
  ok(longGoal.includes('长目标'), '超长目标保留开头');
  ok(!longGoal.includes(`${'看'.repeat(5000)}结尾`), '超长目标被截断');

  // 不写路径/令牌正文：令牌是显式参数，不出现本机路径
  ok(!/D:\\|shots\\|\/data\//.test(cmd), '命令续接不含本机路径');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-bili-resume-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bili-resume-prompt 通过');
