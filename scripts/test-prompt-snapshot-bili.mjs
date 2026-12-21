#!/usr/bin/env node
/**
 * P45-R5：B站 提示词快照（旧布局仍可预览 + 脊梁布局九节/地址/命令/事件只给当前一支）。
 * 纯 composePrompt，不连桥接、不读 data/、不发 B站。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { composePrompt } from '../src/prompt-compose.js';
import { planFor } from '../src/prompt-plan.js';
import { SPINE_LAYOUTS, SPINE_SEGMENTS } from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p45-bili-snapshot-'));
try {
  // 1) 旧布局预览不退化：仍然是 bili_cli 一条路 + 两本日记 + 分享方式
  const oldWake = composePrompt({ characterDir: tmp, scope: 'bili', variant: 'wake', preview: true });
  ok(oldWake.ok === true && oldWake.chars > 1000, `旧唤醒预览有内容（${oldWake.chars}）`);
  ok(oldWake.text.includes('bili_cli(command="deps")') && oldWake.text.includes('comment --oid'), '旧布局步骤在');
  ok(!oldWake.text.includes('【分享方式】') && oldWake.text.includes('【B站 框架】'), 'registry 30 后分享方式已并入框架');
  ok(!oldWake.text.includes('{{'), '旧布局预览变量已替换');

  // 2) 脊梁预览：九节骨架 + 地址簿 + 新补的规则都在，正文仍按地址读
  const spineWake = composePrompt({
    characterDir: tmp, scope: 'bili', variant: 'wake', preview: true,
    layout: SPINE_LAYOUTS.bili, extraDefs: SPINE_SEGMENTS,
  });
  ok(spineWake.ok === true && spineWake.chars > 1000, `脊梁唤醒预览有内容（${spineWake.chars}）`);
  for (const text of ['【我的循环】', '【恢复与交接】', '【地址簿】', '【B站 框架】', '【这次醒来怎么做】',
    '【状态】', '【B站 边界】', '【B站 工具速查】', '【资料】', 'home://skills/index']) {
    ok(spineWake.text.includes(text), `脊梁预览含 ${text}`);
  }
  ok(spineWake.text.includes('醒来先做什么') && spineWake.text.includes('失败怎么处理'), '脊梁预览带醒来/失败逻辑');
  ok(!spineWake.text.includes('【启动测试提示】') && !spineWake.text.includes('【评论扫描】'), '退役段不出现在脊梁预览');
  ok(!spineWake.text.includes('{{'), '脊梁预览变量已替换');
  ok(!spineWake.text.includes('node bili.mjs') && !spineWake.text.includes('whale-diary.md'), '不退回本地 shell/日记文件');

  // 3) 命令变体：只给命令段 + 资料；不跑整晚流程
  const commandPlan = planFor({
    characterDir: tmp, platform: 'bili', stage: 'command',
    layout: SPINE_LAYOUTS.bili, extraDefs: SPINE_SEGMENTS,
  });
  const commandIds = commandPlan.ids.filter((id) => id !== 'bili-command-content');
  const spineCommand = composePrompt({
    characterDir: tmp, scope: 'bili', variant: 'command', preview: true,
    layout: SPINE_LAYOUTS.bili, extraDefs: SPINE_SEGMENTS, ids: commandIds,
  });
  ok(spineCommand.text.includes('【主循环命令 · 最高优先】') && spineCommand.text.includes('【资料】'), '命令变体有命令/资料');
  ok(!spineCommand.text.includes('【这次醒来怎么做】') && !spineCommand.text.includes('【分享方式】'), '命令变体不混整晚流程');
  ok(!/【指定内容】(视频|链接|内容)：/.test(spineCommand.text), '无指定内容时不注入那一段');

  // 4) 事件变体：只注入当前事件
  const dmPlan = planFor({
    characterDir: tmp, platform: 'bili', stage: 'event', event: 'bili:dm',
    layout: SPINE_LAYOUTS.bili, extraDefs: SPINE_SEGMENTS,
  });
  const spineDm = composePrompt({
    characterDir: tmp, scope: 'bili', variant: 'event', event: 'bili:dm', preview: true,
    layout: SPINE_LAYOUTS.bili, extraDefs: SPINE_SEGMENTS, ids: dmPlan.ids,
  });
  ok(spineDm.text.includes('【私信】'), '事件变体含当前 dm 段');
  ok(!spineDm.text.includes('【这次轻醒 / 不看】') && !spineDm.text.includes('【不看的那晚】'), '事件变体不混别的事件');
  ok(spineDm.text.includes('【我的循环】') && spineDm.text.includes('【地址簿】'), '事件变体同样有共享脊梁段');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-snapshot-bili 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-snapshot-bili 通过');
