// 语音提示词回归：不能写死“语音默认关闭”；必须按工具状态/错误码判断。
// P8：语音规则在 qq-expression / qq-tools，不再单独注入【语音状态】。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { PROMPT_SEGMENTS } from '../src/prompt-modules.js';

const source = fs.readFileSync(path.resolve('dsh/agent-presets/qq-chat-v2/agent.cordis.yml'), 'utf8');
const patch = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/presets/qq-chat-v2.patch.yml'), 'utf8');
for (const [name, text] of [['source', source], ['patch', patch]]) {
  assert.ok(!/默认没开|默认是关闭/.test(text), `${name} 不能写死“语音默认关闭”`);
}
const expr = String(PROMPT_SEGMENTS.find((item) => item.id === 'qq-expression')?.factoryBody ?? '');
const tools = String(PROMPT_SEGMENTS.find((item) => item.id === 'qq-tools')?.factoryBody ?? '');
assert.ok(expr.includes('VOICE_DISABLED') && expr.includes('VOICE_TOOL_DISABLED'), '表达段必须按错误码判断');
assert.ok(expr.includes('语音只有主人开了且在工具列表里才用'), 'P74-R21：表达段说明语音仅在主人开启且工具下发时可用');
assert.ok(expr.includes('不重试'), '表达段必须说明不要重试');
assert.ok(tools.includes('只有本轮 schema 实际下发的 qq_*') && tools.includes('语音'), 'P74-R21：工具速查只在语音工具实际下发时使用，不硬写进必备工具表');

async function wakeWithVoice(enabled) {
  const h = await bridgeHarness({ config: { socialV2: { enabled: true, voice: { enabled }, tools: { sendVoice: true } } } });
  try {
    return h.buildWakePromptV2('group:456', 'question');
  } finally {
    await h.close();
  }
}

for (const enabled of [true, false]) {
  const prompt = await wakeWithVoice(enabled);
  assert.ok(prompt.includes('【QQ 表达】'), '唤醒提示必须带表达段');
  assert.ok(prompt.includes('语音只有主人开了且在工具列表里才用'), '表达段说明按主人开关与工具下发状态判断');
  assert.ok(!prompt.includes('【语音状态】'), '不再单独内联旧语音状态段');
}

console.log('✅ 语音提示词/状态测试通过');
