// 唤醒人格卡注入（2026-11-01，方案 A1）静态 + 引擎回归。
//
// 背景：二代唤醒提示词以前只有一句「完整角色卡请调用 qq_get_prompt 查看」。
// 实测模型几乎不调这个工具（state/tool-calls.jsonl：1830 次工具调用里 10 次，
// 2026-11-01 当天 0 次），于是「她不知道自己是谁」成了常态。
// 现在唤醒侧直接注入人格卡正文，并与 qq_get_prompt 同源（都经 composePersonaLayers）。
//
// 这里钉三件事：
//   ① 两个唤醒入口（正常唤醒 / 「还没收尾」提醒）都走 personaWakeBlockV2；
//   ② roleHintForMode 的 personaOnly 不重复拼管理员规则 / B站简报 / 记忆卡；
//   ③ 分层引擎在 tone 模式仍然保留「我是谁 / 主人是谁」的身份底座（B 的设计承诺），
//      只有「真的写了语气层」时才省掉核心。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { composePersonaLayers } from '../src/persona-layers.js';
import { buildPersonaIdentity } from '../src/persona-identity.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const bridge = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
const wake = fs.readFileSync(path.join(root, 'src/bridge/wake.js'), 'utf8');
const socialV2Read = fs.readFileSync(path.join(root, 'src/bridge/routes/social-v2-read.js'), 'utf8');
const promptSrc = bridge + '\n' + wake + '\n' + socialV2Read;

// 现在默认走指针模式：唤醒侧只印身份锚点 + 文件地址 + 思考循环；
// 完整卡/记忆由 home_character_card / home_memory_deep 等工具读取。
assert.match(bridge, /function characterHomePointerBlock\(/, '缺少指针式角色之家块');
assert.match(promptSrc, /if \(cfg\.characterHome\?\.pointerMode !== false\) \{[\s\S]{0,160}currentRoleHintV2\(key\)/, '唤醒侧没有优先走指针模式');
assert.match(promptSrc, /function currentRoleHintV2[\s\S]{0,220}characterHomePointerBlock\(key\)/, 'qq_get_prompt 没有走指针模式');
assert.match(promptSrc, /home: cfg\.characterHome\?\.pointerMode !== false/, 'qq_get_prompt 没有返回地址清单');
assert.match(bridge, /renderHomePointer/, '指针块没有复用统一渲染器');

// ① 唤醒侧接线（P8）：两个入口都注入 headText（角色/主人/昵称/场景），
// 不再把整张人格卡内联；完整卡/记忆仍由 home_* 工具读取。
assert.match(wake, /function buildHeadTextV2\(key, st, \{ roleState = \{\}, characterDir = '', lastMsg = null \} = \{\}\) \{/, '缺少 buildHeadTextV2（唤醒身份块）');
assert.match(
  wake,
  /buildHeadTextV2\(key, st, \{ roleState, characterDir: currentDirForPlan, lastMsg \}\)/,
  '正常唤醒没有注入 headText',
);
assert.match(
  wake,
  /function buildWakeReminderPromptV2\(key\) \{[\s\S]{0,900}const headText = buildHeadTextV2\(key, st, \{ roleState, characterDir, lastMsg \}\);/,
  '「你还没完成回合收尾」提醒没有注入 headText',
);
const injectionPoints = (wake.match(/buildHeadTextV2\(key, st, \{/g) || []).length;
assert.ok(injectionPoints >= 2, `身份块注入点数量异常：${injectionPoints}`);

// ② personaOnly 短路：只出人格卡正文，避免管理员规则/B站简报/记忆卡在一张纸上出现两次。
assert.match(bridge, /if \(opts\.personaOnly\) return base;/, 'roleHintForMode 缺少 personaOnly 短路');

// ③ 引擎契约。fixture 不用 # 标题，避免被 role-card 的小节解析改变形状。
const identity = buildPersonaIdentity({ name: '小测', owner: '主人' });
assert.match(identity, /我是小测/, '身份底座没有角色名');
assert.match(identity, /我的主人是主人/, '身份底座没有主人（B 依赖的锚点）');

const core = '测试用核心：喜欢下雨天，说话软。';
const toneLayer = '测试用语气：句子短、爱用波浪号。';
const daily = '测试用日常：今天在整理房间。';

const full = composePersonaLayers({ core, daily, identity, personaMode: 'full', mode: 'v2', maxChars: 6000 });
assert.match(full.text, /喜欢下雨天/, 'full 模式没有注入核心');
assert.match(full.text, /我是小测/, 'full 模式没有注入身份底座');

// 没写语气层（旧角色只拆了日常/场景）：tone 模式必须回退核心，否则人设正文全丢。
const toneFallback = composePersonaLayers({ core, daily, identity, personaMode: 'tone', mode: 'v2', maxChars: 6000 });
assert.match(toneFallback.text, /喜欢下雨天/, '没写语气层时 tone 模式丢了核心（兜底失效）');

// 真写了语气层：tone 模式省核心（省 token），但身份底座必须在。
const toneOnly = composePersonaLayers({ core, daily, tone: toneLayer, identity, personaMode: 'tone', mode: 'v2', maxChars: 6000 });
assert.equal(toneOnly.text.includes('喜欢下雨天'), false, '写了语气层后 tone 模式不该再带核心');
assert.match(toneOnly.text, /我是小测/, 'tone 模式省核心后必须保留身份底座');
assert.match(toneOnly.text, /句子短、爱用波浪号/, 'tone 模式没有带语气层');

console.log('✅ 唤醒人格卡注入（A1）通过');
