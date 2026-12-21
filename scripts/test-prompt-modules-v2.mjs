// R27：提示词模块 v2——板块隔离、指南、门禁、v1 迁移。
// P18-R2：全局内建段已删；全局能力改用自定义 global 段验证。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addCustomSegment, listPromptModules, listPromptSegments, savePromptModule, promptModuleExtra,
  pointerGuide, readPromptModules, savePromptGates, readPromptGates,
} from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prompt-v2-'));

try {
  const qq = listPromptModules(tmp, 'qq');
  ok(qq.ok === true && qq.modules.some((m) => m.id === 'qq-boundary'), 'QQ 列表含 QQ 边界');
  ok(!qq.modules.some((m) => m.id === 'safety'), '全局 safety 已删不在列表');
  ok(!qq.modules.some((m) => m.id === 'main-expression'), 'QQ 列表不含主循环模块');
  const main = listPromptModules(tmp, 'main');
  ok(main.modules.some((m) => m.id === 'main-expression' && m.scope === 'main'), '主循环列表含 main 模块');
  ok(!main.modules.some((m) => m.id === 'qq-boundary'), '主循环列表不含 QQ 模块');
  const work = listPromptModules(tmp, 'work');
  ok(work.segments.some((m) => m.id === 'work-task' && m.scope === 'work'), '工作段列表含 work-task');
  ok(work.segments.some((m) => m.id === 'work-boundary' && m.scope === 'work'), '工作段列表含 work-boundary');

  // 全局自定义段：在 qq 里建，main/work/bili 都能看到
  const global = addCustomSegment(tmp, {
    platform: 'qq', scope: 'global', title: '测试全局', body: '全局：慢一点，别急着下结论。', inject: 'inline',
  });
  ok(global.ok === true, '全局自定义段创建', global.error || global.code || '');
  const globalId = global.id;
  for (const platform of ['qq', 'main', 'bili', 'work']) {
    const item = listPromptSegments(tmp, platform).segments.find((m) => m.id === globalId);
    ok(Boolean(item), `全局段在 ${platform} 可见`);
  }

  // 板块模块只在各自板块
  savePromptModule(tmp, { platform: 'main', id: 'main-framework', body: '【项目框架】测试正文。' });
  ok(promptModuleExtra(tmp, 'main', 'main-framework') === '', 'main 的 inline 段不走 append');
  ok(listPromptSegments(tmp, 'main').segments.find((m) => m.id === 'main-framework').body.includes('测试正文'), 'main 模块正文生效');
  ok(!listPromptSegments(tmp, 'qq').segments.some((m) => m.id === 'main-framework'), 'main 模块不污染 QQ');

  // 指南/门禁
  savePromptModule(tmp, { platform: 'qq', id: 'qq-framework', body: '', guide: '先看群名再开口。' });
  ok(pointerGuide(tmp, 'qq', 'qq-framework') === '先看群名再开口。', '模块指南可覆盖');
  ok(pointerGuide(tmp, 'qq', 'qq-tools').length > 0, '内建段有默认指南');
  const gateSaved = savePromptGates(tmp, 'qq', { requiredReads: ['qq-framework'], requiredTools: ['home_character_card'], enforceAt: 'turn-end' });
  ok(gateSaved.ok === true, '门禁保存');
  const gate = readPromptGates(tmp, 'qq');
  ok(gate.requiredReads[0] === 'qq-framework' && gate.requiredTools[0] === 'home_character_card', '门禁读回');
  ok(listPromptModules(tmp, 'qq').gate.requiredReads[0] === 'qq-framework', '列表带门禁');

  // v1 迁移：旧 platforms.qq.modules['qq-wake-tail'] 能读，保存后仍保留
  const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prompt-legacy-'));
  fs.writeFileSync(path.join(legacy, 'prompt-modules.json'), JSON.stringify({
    version: 1,
    platforms: { qq: { modules: { 'qq-wake-tail': { body: '【醒来】旧版覆盖', updatedAt: '2026-01-01' } } } },
  }), 'utf8');
  const migrated = readPromptModules(legacy);
  ok(migrated.version === 4, 'v1 迁移到 version 4');
  ok(promptModuleExtra(legacy, 'qq', 'qq-wake-tail') === '【醒来】旧版覆盖', 'v1 覆盖保留');
  savePromptModule(legacy, { platform: 'qq', id: 'qq-checklist', body: '新版清单' });
  ok(promptModuleExtra(legacy, 'qq', 'qq-wake-tail') === '【醒来】旧版覆盖', '迁移后旧覆盖不丢');
  fs.rmSync(legacy, { recursive: true, force: true });

  const bad = listPromptModules(tmp, 'nope');
  ok(bad.ok === false && bad.code === 'PROMPT_PLATFORM', '未知平台拒绝');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-modules-v2 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-modules-v2 通过');
