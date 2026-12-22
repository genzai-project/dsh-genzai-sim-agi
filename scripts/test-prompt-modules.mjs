// 提示词模块（v4）：列表、全文段可改可恢复、append 只返回覆盖。
// P18-R2：不再用已删除的 safety/tool-protocol/qq-scene；改用 qq-framework / qq-wake-tail。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listPromptModules, savePromptModule, resetPromptModule, promptModuleBody,
  promptModuleExtra, readPromptModules, promptModulesVersion, findSegmentDef, PROMPT_SEGMENTS,
} from '../src/prompt-modules.js';
import { TYPE_SPECS } from '../src/prompt-types.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prompt-modules-'));
try {
  // P80-S6：加游戏面 12 段 → 130 段（registry 42）。
  ok(PROMPT_SEGMENTS.length === 130, 'P80-S6 注册表 130 段（100 + 微信 18 + 游戏 12）', String(PROMPT_SEGMENTS.length));
  ok(PROMPT_SEGMENTS.every((item) => item.retired !== true), 'R10b 无 retired 元数据');
  for (const id of ['main-pointer', 'main-status', 'qq-reminder', 'work-writeback', 'paint-writeback']) {
    ok(findSegmentDef(id) === null && TYPE_SPECS[id] === undefined, `退役段 ${id} 定义/类型已删`);
  }
  ok(!PROMPT_SEGMENTS.some((item) => item.id.startsWith('qq-reason-') && !['qq-reason-bootstrap', 'qq-reason-called', 'qq-reason-timer', 'qq-reason-catchup'].includes(item.id)),
    'QQ 只保留 4 个 reason 段');
  const listed = listPromptModules(tmp, 'qq');
  ok(listed.ok === true && listed.modules.length >= 20, 'QQ 模块列表');
  const boundary = listed.modules.find((m) => m.id === 'qq-boundary');
  ok(boundary && boundary.safety === true, 'QQ 边界是安全段');
  ok(boundary.locked === false, '边界段正文可改（不再只读）');
  const framework = listed.modules.find((m) => m.id === 'qq-framework');
  ok(framework && String(framework.body).includes('【QQ 框架】'), 'QQ 框架默认正文');
  ok(framework.isDefault === true, '默认状态');

  // 全文段：正文就是全文，可改可恢复，但不走 append/replace 注入。
  const frameworkFull = framework.body;
  const savedFramework = savePromptModule(tmp, { platform: 'qq', id: 'qq-framework', body: `${frameworkFull}\n测试补充：先接住情绪。` });
  ok(savedFramework.ok === true, '全文段可以改全文');
  ok(listPromptModules(tmp, 'qq').modules.find((m) => m.id === 'qq-framework').body.includes('先接住情绪'), '全文保存');
  ok(promptModuleExtra(tmp, 'qq', 'qq-framework') === '', '全文段不注入 append');
  resetPromptModule(tmp, { platform: 'qq', id: 'qq-framework' });
  ok(listPromptModules(tmp, 'qq').modules.find((m) => m.id === 'qq-framework').body === frameworkFull, '全文可恢复');
  ok(readPromptModules(tmp).layout.qq.length > 10, 'v4 存储按板块保存布局');

  const beforeVersion = promptModulesVersion(tmp, 'qq');
  const appendSeg = 'qq-wake-tail';
  const saved = savePromptModule(tmp, { platform: 'qq', id: appendSeg, body: '【醒来】测试覆盖' });
  ok(saved.ok === true, '保存 append 段');
  ok(listPromptModules(tmp, 'qq').modules.find((m) => m.id === appendSeg).body === '【醒来】测试覆盖', '覆盖值生效');
  ok(listPromptModules(tmp, 'qq').modules.find((m) => m.id === appendSeg).isDefault === false, '保存后 isDefault=false');
  ok(promptModulesVersion(tmp, 'qq') !== beforeVersion, '模块版本随内容变化');
  ok(promptModuleExtra(tmp, 'qq', appendSeg).includes('测试覆盖'), 'append 段覆盖生效');
  ok(promptModuleBody(tmp, 'qq', appendSeg, 'fallback') === 'fallback', 'append 段不走 replace body');

  const reset = resetPromptModule(tmp, { platform: 'qq', id: appendSeg });
  ok(reset.ok === true, '恢复默认');
  ok(promptModuleExtra(tmp, 'qq', appendSeg) === '', '恢复后 append 为空');
  ok(promptModuleBody(tmp, 'qq', appendSeg, 'fallback') === 'fallback', '恢复后回 fallback');

  const badPlatform = listPromptModules(tmp, 'nope');
  ok(badPlatform.ok === false && badPlatform.code === 'PROMPT_PLATFORM', '未知平台拒绝');
  const badModule = savePromptModule(tmp, { platform: 'qq', id: 'nope', body: 'x' });
  ok(badModule.ok === false && badModule.code === 'PROMPT_MODULE', '未知模块拒绝');

  ok(fs.existsSync(path.join(tmp, 'prompt-modules.json')), '模块文件落盘');

  // P52-R5（registry 31）：三个活跃段都写明“正文主人看不到/正常不回正文/出错才留一行”。
  const unity = String(findSegmentDef('self-unity')?.factoryBody ?? '');
  ok(unity.includes('我的正文主人看不到'), 'self-unity 写正文主人看不到');
  ok(unity.includes('正常不回正文') && unity.includes('处理完继续 wait'), 'self-unity 写正常不回正文/继续 wait');
  ok(unity.includes('只有运行错误才留一行错误'), 'self-unity 允许运行错误一行');
  // P52-F2（registry 34）：去“看不到/要申请”，改成“最近动静自动带、要看全文用工具”。
  ok(unity.includes('短时记忆按场合隔离') && unity.includes('最近记忆按权限注入'), 'P74-R21：self-unity 写短时按场合隔离、最近记忆按权限注入');
  ok(unity.includes('home_memory_access') && unity.includes('群里永远拿不到私聊'), 'P74-R21：self-unity 写跨会话申请与群隐私边界');
  ok(!unity.includes('不假装自己亲眼看过'), 'self-unity 不再写“不假装看过”旧口径');
  const mainChecklist = listPromptModules(tmp, 'main').modules.find((m) => m.id === 'main-checklist');
  ok(String(mainChecklist?.body).includes('最近记忆') && String(mainChecklist?.body).includes('醒来先看'), 'main-checklist 要求先看最近记忆与本轮事件');
  ok(String(mainChecklist?.body).includes('不要只看 +N'), 'main-checklist 禁止只看 +N');
  ok(String(mainChecklist?.body).includes('我的正文主人看不到'), 'main-checklist 写输出纪律');
  const qqChecklist = listPromptModules(tmp, 'qq').modules.find((m) => m.id === 'qq-checklist');
  ok(String(qqChecklist?.body).includes('正文主人看不到'), 'qq-checklist 写输出纪律');
  ok(String(qqChecklist?.body).includes('qq_* 工具') && String(qqChecklist?.body).includes('qq_wait_for_messages'), 'P74-R21：qq-checklist 指向当前发送/等待工具');
  ok(String(qqChecklist?.body).includes('home_memory_access') && String(qqChecklist?.body).includes('5 分钟'), 'P74-R21：qq-checklist 写记忆申请与 5 分钟静默等待');
  ok(!String(qqChecklist?.body).includes('别处记忆读不到是隔离'), 'qq-checklist 不再写“读不到是隔离”');
  const biliChecklist = listPromptModules(tmp, 'bili').modules.find((m) => m.id === 'bili-checklist');
  ok(String(biliChecklist?.body).includes('别处最近动静会自动带'), 'bili-checklist 写别处动静自动带');
  ok(!String(biliChecklist?.body).includes('别处记忆读不到是隔离'), 'bili-checklist 不再写“读不到是隔离”');
  const takeover = listPromptModules(tmp, 'qq').modules.find((m) => m.id === 'qq-takeover');
  ok(String(takeover?.body).includes('home_memory_access(action="submit"'), 'P74-R21：qq-takeover 写普通会话只能提交跨会话记忆申请');
  ok(!String(takeover?.body).includes('我必须 home_command(ask)'), 'qq-takeover 不再写“必须先 ask”旧口径');
  // 退役段不复活（只改活跃段）
  ok(!listPromptModules(tmp, 'main').layout.includes('main-tick-steps'), 'main-tick-steps 仍退役');
  ok(!listPromptModules(tmp, 'qq').layout.includes('qq-reminder'), 'qq-reminder 仍退役');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-modules 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-modules 通过');
