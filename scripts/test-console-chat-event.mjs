#!/usr/bin/env node
/**
 * P46-R3：控制台事件捕获夹具。
 *
 * 钉住：只认当前角色主会话；assistant/message 暂存 + tool/result 成功才提交；
 * 提交写 console-log + 短时 `console`；asThought=true 且思考非空才写心念（≤300 字）；
 * 打码发生在写盘前；同 callId 重复提交只写一次；失败/非主会话/非当前角色都不写。
 * 不启动 DSH/桥接，不读真实角色数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConsoleChatService, CONSOLE_TOOL_FULL_NAME } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-service.js';
import { createInnerStateService } from '../plugins/dsh-genzai-sim-agi/lib/inner-state.js';
import { appendConsoleRecord, readConsoleRecords } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-store.js';
import { appendShortTerm, readShortTerm } from '../src/memory-v2.js';

const OWNER_QQ = '100200300';
const MAIN_SESSION = 'main-session-1';
const CHAR = { id: 'char-test', name: '小测' };
const roots = [];
const innerService = createInnerStateService();
const innerForTest = {
  appendModelThought: (dir, text, opts = {}) => innerService.appendModelThought(dir, text, {
    ...opts, thoughtCaps: { pinSlots: 3, maxTokens: 2000 },
  }),
};

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-console-event-'));
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'memory-v2'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'inner-state.json'), JSON.stringify({
    emotions: {}, feelings: {}, plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] },
  }));
  return dir;
}

function makeService(dir, { mainSession = MAIN_SESSION, character = { ...CHAR, dir }, logs = [] } = {}) {
  return createConsoleChatService({
    readCurrentCharacter: () => character,
    characterPaths: (id) => ({ dir: character.dir, innerState: path.join(character.dir, 'inner-state.json'), id }),
    readSubsystemState: () => ({ sessions: { main: mainSession } }),
    readQqConfig: () => ({ config: { ownerQQ: OWNER_QQ } }),
    pluginLog: (message) => logs.push(String(message)),
    innerStateService: innerForTest,
    appendShortTerm,
    appendConsoleRecord,
  });
}

const THINKING_STREAM = [
  { type: 'chunk', time: 1000, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
  { type: 'reasoning-chunks', time0: 1100, index: 0, dt: [10, 20], texts: ['想'] },
  { type: 'chunk', time: 1746, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: '想' } } },
];

function assistantMessage({
  callId = 'call_1', name = CONSOLE_TOOL_FULL_NAME, text = '你好', asThought, reasoning = '',
  stream = THINKING_STREAM, rawArguments = '',
} = {}) {
  const args = { key: 'subsystem:main', token: 'tok-agent', text };
  if (asThought !== undefined) args.asThought = asThought;
  const content = [];
  if (reasoning) content.push({ type: 'reasoning', text: reasoning });
  content.push({
    type: 'tool-call', id: callId, name,
    arguments: rawArguments || JSON.stringify(args),
  });
  return {
    type: 'assistant/message', time: 1796186348886,
    data: { turn: 1, step: 1, message: { role: 'assistant', content }, stream },
  };
}

function toolResult(callId, { isError = false, viaSource = false } = {}) {
  const message = {
    role: 'tool', isError,
    content: [{ type: 'text', text: isError ? 'Error: 失败' : '{"ok":true}' }],
  };
  if (viaSource) message.source = { kind: 'tool', callId };
  else message.toolCallId = callId;
  return { type: 'tool/result', time: Date.now(), data: { turn: 1, step: 1, message } };
}

const shortOf = (dir) => readShortTerm(dir, { key: 'console', hours: 48, maxEvents: 100 });
const thoughtsOf = (dir) => {
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'inner-state.json'), 'utf8'));
  return [...(state.thoughts?.pinned ?? []), ...(state.thoughts?.stream ?? [])];
};

try {
  // 1) 成功：记录 1 条 + 短时 1 条 + 心念 1 条；reasoning/thinkingMs/打码都对。
  {
    const dir = tempRoot();
    const logs = [];
    const service = makeService(dir, { logs });
    service.observeSessionEvent({ id: MAIN_SESSION }, assistantMessage({
      callId: 'call_ok',
      text: '主人好，文件在 <本机路径>',
      reasoning: `想一下，令牌 sk-abcdefghijklmnopqrstuvwxyz012345，主人 ${OWNER_QQ}，会话 private:123456`,
      asThought: true,
    }));
    assert.equal(service.pendingCount(), 1, 'assistant/message 应暂存一条');
    service.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_ok'));
    assert.equal(service.pendingCount(), 0, 'tool/result 后应清暂存');

    const records = readConsoleRecords(dir, { limit: 10 });
    assert.equal(records.length, 1, '成功才写一条控制台记录');
    const record = records[0];
    assert.equal(record.role, 'assistant');
    assert.equal(record.callId, 'call_ok');
    assert.equal(record.thinkingMs, 646, 'thinkingMs 取 stream 的 reasoning 用时');
    assert.equal(record.asThought, true);
    assert.doesNotMatch(record.text, /<本机路径>/, '正文写盘前打码');
    assert.doesNotMatch(record.thinking, /sk-abcdefghijklmnop|100200300|private:123456/, '思考写盘前打码');
    assert.match(record.text, /\[已打码\]/);

    const short = shortOf(dir);
    assert.equal(short.length, 1, '短时写一条 console');
    assert.equal(short[0].key, 'console');
    assert.equal(short[0].kind, 'console');
    assert.equal(short[0].source, 'self');
    assert.equal(short[0].isSelf, true);
    assert.equal(short[0].speaker, '小测');
    assert.equal(short[0].text, record.text, '短时用打码后的正文');

    const thoughts = thoughtsOf(dir);
    assert.equal(thoughts.length, 1, 'asThought=true 写一条心念');
    assert.match(thoughts[0].text, /\[已打码\]/);
    assert.doesNotMatch(thoughts[0].text, /sk-abcdefghijklmnop|100200300|private:123456/, '心念也打码');
    assert.equal(logs.filter((line) => line.includes('失败')).length, 0);
  }

  // 2) 失败：isError=true 不写；暂存清掉。
  {
    const dir = tempRoot();
    const service = makeService(dir);
    service.observeSessionEvent({ id: MAIN_SESSION }, assistantMessage({ callId: 'call_fail', text: '这条不该出现', asThought: true }));
    service.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_fail', { isError: true }));
    assert.equal(service.pendingCount(), 0);
    assert.equal(readConsoleRecords(dir, { limit: 10 }).length, 0, '失败不写记录');
    assert.equal(shortOf(dir).length, 0, '失败不写短时');
    assert.equal(thoughtsOf(dir).length, 0, '失败不写心念');
  }

  // 3) 非主会话 / 非当前角色：都不写。
  {
    const dir = tempRoot();
    const service = makeService(dir);
    service.observeSessionEvent({ id: 'other-session' }, assistantMessage({ callId: 'call_other' }));
    service.observeSessionEvent({ id: 'other-session' }, toolResult('call_other'));
    assert.equal(service.pendingCount(), 0);
    assert.equal(readConsoleRecords(dir, { limit: 10 }).length, 0);

    const otherDir = tempRoot();
    const otherCharService = makeService(otherDir, {
      mainSession: 'main-session-b',
      character: { id: 'char-b', name: '另一个', dir: otherDir },
    });
    otherCharService.observeSessionEvent({ id: MAIN_SESSION }, assistantMessage({ callId: 'call_wrong_char' }));
    otherCharService.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_wrong_char'));
    assert.equal(otherCharService.pendingCount(), 0, '别的角色事件不暂存');
    assert.equal(readConsoleRecords(otherDir, { limit: 10 }).length, 0);
  }

  // 4) 重复 toolCallId：记录/短时/心念都只写一次。
  {
    const dir = tempRoot();
    const service = makeService(dir);
    const message = assistantMessage({ callId: 'call_dup', text: '只出现一次', asThought: true, reasoning: '只想一次' });
    service.observeSessionEvent({ id: MAIN_SESSION }, message);
    service.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_dup'));
    service.observeSessionEvent({ id: MAIN_SESSION }, message);
    service.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_dup'));
    assert.equal(readConsoleRecords(dir, { limit: 10 }).length, 1, '同 callId 只写一条记录');
    assert.equal(shortOf(dir).length, 1, '同 callId 只写一条短时');
    assert.equal(thoughtsOf(dir).length, 1, '同 callId 只写一条心念');
  }

  // 5) asThought=false：有思考也不写心念；记录照写。
  {
    const dir = tempRoot();
    const service = makeService(dir);
    service.observeSessionEvent({ id: MAIN_SESSION }, assistantMessage({ callId: 'call_no_thought', asThought: false, reasoning: '想过但不记' }));
    service.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_no_thought'));
    assert.equal(readConsoleRecords(dir, { limit: 10 }).length, 1);
    assert.equal(thoughtsOf(dir).length, 0, 'asThought=false 不写心念');
    assert.equal(readConsoleRecords(dir, { limit: 10 })[0].thinking, '想过但不记', '思考仍进记录');
  }

  // 6) asThought=true 但思考为空：不写心念。
  {
    const dir = tempRoot();
    const service = makeService(dir);
    service.observeSessionEvent({ id: MAIN_SESSION }, assistantMessage({ callId: 'call_empty_thought', asThought: true, reasoning: '' }));
    service.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_empty_thought'));
    assert.equal(readConsoleRecords(dir, { limit: 10 }).length, 1);
    assert.equal(thoughtsOf(dir).length, 0, '思考为空不写心念');
  }

  // 7) 心念 ≤300 字；tool/result 走 source.callId 也能命中。
  {
    const dir = tempRoot();
    const service = makeService(dir);
    service.observeSessionEvent({ id: MAIN_SESSION }, assistantMessage({
      callId: 'call_long', name: 'home_console_say', asThought: true, reasoning: '想'.repeat(400),
    }));
    service.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_long', { viaSource: true }));
    const thoughts = thoughtsOf(dir);
    assert.equal(thoughts.length, 1);
    assert.ok(Array.from(thoughts[0].text).length <= 300, `心念截到 300 字（${Array.from(thoughts[0].text).length}）`);
  }

  // 8) 参数不是合法 JSON / 正文为空：丢弃但不抛。
  {
    const dir = tempRoot();
    const service = makeService(dir);
    service.observeSessionEvent({ id: MAIN_SESSION }, assistantMessage({ callId: 'call_bad', rawArguments: '{not json' }));
    service.observeSessionEvent({ id: MAIN_SESSION }, assistantMessage({ callId: 'call_blank', text: '   ' }));
    assert.equal(service.pendingCount(), 0, '坏参数/空正文不暂存');
    service.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_bad'));
    service.observeSessionEvent({ id: MAIN_SESSION }, toolResult('call_blank'));
    assert.equal(readConsoleRecords(dir, { limit: 10 }).length, 0);
  }

  // 9) 非发言工具、无 callId、其它事件类型：完全忽略。
  {
    const dir = tempRoot();
    const service = makeService(dir);
    service.observeSessionEvent({ id: MAIN_SESSION }, assistantMessage({ callId: 'call_x', name: 'mcp__genzai__home_inner_state' }));
    service.observeSessionEvent({ id: MAIN_SESSION }, { type: 'tool/result', data: { message: { isError: false } } });
    service.observeSessionEvent({ id: MAIN_SESSION }, { type: 'turn/start', data: { turn: 1 } });
    assert.equal(service.pendingCount(), 0);
    assert.equal(readConsoleRecords(dir, { limit: 10 }).length, 0);
  }

  console.log('✓ test-console-chat-event：成功/失败/非主会话/重复/心念/打码/边界');
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
