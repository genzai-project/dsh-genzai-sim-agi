#!/usr/bin/env node
/**
 * P45-R6：画画提示词快照（旧布局可预览 + 脊梁九节/地址/任务单只给当前单）。
 * 纯 composePrompt，不连网关、不读 data/、不出图。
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p45-paint-snapshot-'));
try {
  const oldCommand = composePrompt({ characterDir: tmp, scope: 'paint', variant: 'command', preview: true });
  ok(oldCommand.ok === true && oldCommand.chars > 500, `旧画画预览有内容（${oldCommand.chars}）`);
  ok(oldCommand.text.includes('【画画框架】') && !oldCommand.text.includes('【怎么回写】'), 'registry 30 后回写已并入框架');
  ok(oldCommand.text.includes('【我的循环】') && oldCommand.text.includes('【地址簿】'), 'registry 30 后默认走脊梁');

  const paintProviders = {
    'paint-time': '【现在】2026-12-01 23:00',
    'paint-head': { characterName: '小测', owner: '主人' },
    'paint-token': '【会话令牌】tok',
    'paint-task': {
      commandId: 'c1', kind: '图片（image）', statusText: '待开始', goal: '画一只猫',
      promptText: '猫', lyricsText: '（无）', paramsText: 'count=1', imagesText: '（无）',
    },
    'paint-inbox': { inboxText: '（无）', outputDir: 'D:/out', recentOutputs: '（暂无）' },
    'paint-now': { nowText: '接单→执行→验收→回写' },
  };
  const spineCommand = composePrompt({
    characterDir: tmp, scope: 'paint', variant: 'command', preview: true,
    layout: SPINE_LAYOUTS.paint, extraDefs: SPINE_SEGMENTS, providers: paintProviders,
  });
  for (const text of ['【我的循环】', '【恢复与交接】', '【地址簿】', '【画画框架】', '【画画工具速查】',
    '【必读清单】', '【画画边界】', '【任务】', '【参考图收件箱】']) {
    ok(spineCommand.text.includes(text), `脊梁预览含 ${text}`);
  }
  ok(spineCommand.text.includes('接单') && spineCommand.text.includes('失败不伪装 done'), '脊梁预览带接单/失败规则');
  ok(!spineCommand.text.includes('【怎么回写】'), 'paint-writeback 退役不出现');

  const plan = planFor({
    characterDir: tmp, platform: 'paint', stage: 'command',
    layout: SPINE_LAYOUTS.paint, extraDefs: SPINE_SEGMENTS,
  });
  ok(plan.ok === true && plan.ids.includes('spine-loop') && plan.ids.includes('spine-address-book'), 'planFor 使用画画脊梁');
  ok(plan.ids.includes('paint-task') && !plan.ids.includes('paint-writeback'), '任务单在/退役段不在');
  const spineTask = composePrompt({
    characterDir: tmp, scope: 'paint', variant: 'command', preview: true,
    layout: SPINE_LAYOUTS.paint, extraDefs: SPINE_SEGMENTS, ids: plan.ids, providers: paintProviders,
  });
  ok(spineTask.ok === true && spineTask.text.includes('【任务】'), '按 ids 合成为任务单');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-snapshot-paint 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-snapshot-paint 通过');
