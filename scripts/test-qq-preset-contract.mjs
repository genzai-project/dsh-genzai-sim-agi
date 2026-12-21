// P8-R3：qq-chat-v2 preset 契约——2 节中文硬边界，能力说明在注入层 qq-tools。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { loadPresetYaml } from './preset-yaml.mjs';
import { PROMPT_SEGMENTS } from '../src/prompt-modules.js';

const preset = loadPresetYaml(fs.readFileSync(
  new URL('../dsh/agent-presets/qq-chat-v2/agent.cordis.yml', import.meta.url), 'utf8',
));
const persona = preset.find((row) => row.id === 'persona');
const prefix = persona?.config?.prefix ?? '';
const toolsBody = String(PROMPT_SEGMENTS.find((item) => item.id === 'qq-tools')?.factoryBody ?? '');

test('reserved2 YAML resolves to the expected persona and template variables', () => {
  assert.equal(persona?.name, '@deepseek-ai/dsh-persona');
  assert.match(prefix, /\{\{model\}\}/);
  assert.equal(persona.config.suffix, '我这一面在 QQ，不在本地 shell。');
  assert.equal(Object.hasOwn(persona.config, 'text'), false);
});

test('tool rows and compaction stay intact', () => {
  assert.deepEqual(preset.map((row) => row.id), [
    'persona', 'tool-web', 'mcp-genzai',
    'qq-tool-restrict', 'compaction',
  ]);
  for (const id of ['mcp-genzai']) {
    const row = preset.find((item) => item.id === id);
    assert.equal(row.name, '@deepseek-ai/dsh-mcp-client');
    assert.equal(row.config.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(row.config.command.expr, 'process.execPath');
    assert.match(row.config.args[0].expr, /mcp-/);
  }
  assert.deepEqual(preset.find((row) => row.id === 'tool-web').config, { search: false, fetch: false });
  assert.equal(preset.find((row) => row.id === 'qq-tool-restrict').name, './qq-tool-restrict.mjs');
  const compaction = preset.find((row) => row.id === 'compaction');
  assert.deepEqual(compaction.isolate, { compaction: true, toolResultPruner: true });
  assert.deepEqual(compaction.config.find((row) => row.id === 'tool-result-pruner').config, {
    thresholdChars: 50000, headChars: 45000, tailChars: 2000,
  });
});

test('prefix is identity only; hard boundary lives in shared block + qq-boundary', () => {
  assert.ok(prefix.length < 200, `prefix 应 ≤200，实际 ${prefix.length}`);
  assert.ok(prefix.startsWith('【身份】'), '第一行是【身份】');
  assert.equal(prefix.includes('【硬边界】'), false, '预设不再内联硬边界');
  assert.equal(prefix.includes('You are a coding agent'), false, '不再有英文 coding-agent 开场');
  assert.equal(prefix.includes('【工具协议】'), false, '长工具协议不应内联');
  for (const full of ['【来源判断】', '【对话收尾判断】', '【反AI味】', '【沉睡前强制等待】']) {
    assert.equal(prefix.includes(full), false, `长规则不应内联：${full}`);
  }
  const shared = fs.readFileSync(new URL('../dsh/agent-presets/_shared/hard-boundary.md', import.meta.url), 'utf8');
  for (const text of ['违法', '诈骗', '未成年人', '自伤', '不泄露令牌', '拒绝']) {
    assert.ok(shared.includes(text), `shared hard boundary missing: ${text}`);
  }
  const qqBoundary = String(PROMPT_SEGMENTS.find((item) => item.id === 'qq-boundary')?.factoryBody ?? '');
  for (const text of ['没有本地工具', '不能建命令', '角色卡/内心只读', '群聊是公开场合', 'QQ 聊天/转发/截图归 QQ']) {
    assert.ok(qqBoundary.includes(text), `qq-boundary missing: ${text}`);
  }
});

test('injection tool table covers QQ capabilities', () => {
  for (const text of [
    '正文不会自动发送', 'qq_send_message', 'qq_reply', 'qq_send_burst', 'qq_wait_for_messages',
    'qq_get_context_snapshot', 'afterSeq', 'qq_mark_read', 'qq_memory_append', 'qq_memory_query', 'qq_memory_remove', 'qq_memory_clear',
    'qq_get_message_images', 'qq_get_forward_msg', 'qq_send_poke', 'qq_list_voices', 'qq_send_voice',
    'home_prompt', 'home_token', 'home_mailbox', 'home_subsystem', 'home_memory_access', 'home_qq_note',
    'web_search', 'web_fetch',
  ]) assert.ok(toolsBody.includes(text), `missing capability: ${text}`);
  assert.ok(!/ask_user_question|todo_write/.test(toolsBody), 'P74-R22：QQ 工具表不再要求弹窗提问/待办');
  assert.ok(toolsBody.includes('bili_cli'), '明确 bili_cli 不可用');
});

console.log(`reserved2 persona prefix: ${prefix.length} characters (identity only)`);
