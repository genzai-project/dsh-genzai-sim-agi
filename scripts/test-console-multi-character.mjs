#!/usr/bin/env node
/**
 * P59-R16：控制台「非当前角色」回话与会话 → 角色映射。
 *
 * 钉住：`sessionId → characterId` 反解后，非当前角色的 `home_console_say` 也落**她自己**的
 * console-log/短时/心念；找不到映射回落当前角色（单角色逐字不变）；映射到了但会话对不上不写；
 * `home_console_say(room=…)` 只走群服务（不写私聊 console-log/短时/onRecord 私聊广播）。
 * 临时目录夹具，不启动 DSH/桥接，不读真实 data/。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConsoleChatService, CONSOLE_TOOL_FULL_NAME } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-service.js';
import { readConsoleRecords, appendConsoleRecord } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-store.js';
import { appendShortTerm, readShortTerm } from '../src/memory-v2.js';

const OWNER_QQ = '100200300';
const roots = [];
const SESSION_A = 'genzai-main-char-a';
const SESSION_B = 'genzai-main-char-b';

function tempCharacter(id, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-mc-${id}-`));
  roots.push(dir);
  return { id, name, dir };
}

function makeCharacter(id, name) {
  return tempCharacter(id, name);
}

function assistantMessage({ callId = 'call_1', text = '你好', room, asThought } = {}) {
  const args = { key: 'subsystem:main', token: 'tok-agent', text };
  if (room !== undefined) args.room = room;
  if (asThought !== undefined) args.asThought = asThought;
  return {
    type: 'assistant/message',
    time: 1796186348886,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [{
          type: 'tool-call', id: callId, name: CONSOLE_TOOL_FULL_NAME,
          arguments: JSON.stringify(args),
        }],
      },
    },
  };
}

function toolResult(callId, { isError = false } = {}) {
  return {
    type: 'tool/result',
    time: Date.now(),
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: callId,
        isError,
        content: [{ type: 'text', text: isError ? 'Error: 失败' : '{"ok":true}' }],
      },
    },
  };
}

const shortOf = (dir) => readShortTerm(dir, { key: 'console', hours: 48, maxEvents: 100 });

function pair() {
  const A = makeCharacter('char-a', '小A');
  const B = makeCharacter('char-b', '小B');
  return { A, B, chars: [A, B], sessions: { 'char-a': SESSION_A, 'char-b': SESSION_B } };
}

function makeService({
  chars, currentId, sessions, sessionMap = null, resolve = true, withGroups = null,
  onRecord = null, thoughtCalls = [], logs = [],
} = {}) {
  const byId = new Map(chars.map((ch) => [ch.id, ch]));
  const sessionOwner = new Map(Object.entries(sessionMap || sessions || {}).map(([id, sid]) => [sid, id]));
  const service = createConsoleChatService({
    readCurrentCharacter: () => byId.get(currentId) || null,
    characterPaths: (id) => ({ dir: byId.get(id)?.dir || '' }),
    readSubsystemState: (dir, id) => ({ sessions: { main: sessions?.[id] || '' } }),
    readQqConfig: () => ({ config: { ownerQQ: OWNER_QQ } }),
    pluginLog: (message) => logs.push(String(message)),
    innerStateService: {
      appendModelThought: (dir, text, opts) => {
        thoughtCalls.push({ dir, text, opts });
        return { ok: true };
      },
    },
    appendShortTerm,
    appendConsoleRecord,
    ...(resolve ? { resolveCharacterBySession: (sid) => {
      const id = sessionOwner.get(String(sid));
      return id ? { id, name: byId.get(id)?.name || '' } : null;
    } } : {}),
    ...(withGroups ? { mobileGroups: withGroups } : {}),
    ...(onRecord ? { onRecord } : {}),
  });
  return service;
}

try {
  // 1) 非当前角色（B）回话：落 B 的目录，不落 A。
  {
    const { A, B, chars, sessions } = pair();
    const records = [];
    const service = makeService({ chars, currentId: 'char-a', sessions, onRecord: (record) => records.push(record) });
    service.observeSessionEvent({ id: SESSION_B }, assistantMessage({ callId: 'call_b_1', text: '我是另一个角色' }));
    assert.equal(service.pendingCount(), 1, 'B 会话的发言被暂存');
    service.observeSessionEvent({ id: SESSION_B }, toolResult('call_b_1'));
    assert.equal(service.pendingCount(), 0);
    const bRecords = readConsoleRecords(B.dir, { limit: 10 });
    const aRecords = readConsoleRecords(A.dir, { limit: 10 });
    assert.equal(bRecords.length, 1, '落到 B 自己的 console-log');
    assert.equal(aRecords.length, 0, '不串到当前角色 A');
    assert.equal(bRecords[0].characterId, 'char-b', '记录带角色 id');
    assert.equal(bRecords[0].text, '我是另一个角色');
    assert.equal(records.length, 1, 'onRecord 收到一次');
    assert.equal(records[0].characterId, 'char-b');
    const bShort = shortOf(B.dir);
    assert.equal(bShort.length, 1, 'B 的短时 console 一条');
    assert.equal(bShort[0].speaker, '小B', '短时 speaker 用 B 的名字');
    assert.equal(bShort[0].isSelf, true);
    assert.equal(shortOf(A.dir).length, 0, 'A 的短时没有 B 的话');
  }

  // 2) 非当前角色的心念：写 B 的目录。
  {
    const { B, chars, sessions } = pair();
    const thoughtCalls = [];
    const service = makeService({ chars, currentId: 'char-a', sessions, thoughtCalls });
    service.observeSessionEvent({ id: SESSION_B }, assistantMessage({
      callId: 'call_b_thought', text: '有点累', asThought: true,
    }));
    // 心念内容来自 tool-call 同一条 assistant 消息的 reasoning 块（下面手工补一条带 reasoning 的事件）。
    service.observeSessionEvent({ id: SESSION_B }, toolResult('call_b_thought'));
    assert.equal(thoughtCalls.filter((item) => item.dir === B.dir).length, 0, '没有思考内容不写心念');
    const withReasoning = assistantMessage({ callId: 'call_b_thought2', text: '想记一下', asThought: true });
    withReasoning.data.message.content.unshift({ type: 'reasoning', text: '这个念头要记住' });
    service.observeSessionEvent({ id: SESSION_B }, withReasoning);
    service.observeSessionEvent({ id: SESSION_B }, toolResult('call_b_thought2'));
    const hit = thoughtCalls.find((item) => item.dir === B.dir);
    assert.ok(hit, '心念写进 B 的目录');
    assert.equal(hit.text, '这个念头要记住');
  }

  // 3) 当前角色（A）自己回话：与 P46 单角色行为一致。
  {
    const { A, chars, sessions } = pair();
    const service = makeService({ chars, currentId: 'char-a', sessions });
    service.observeSessionEvent({ id: SESSION_A }, assistantMessage({ callId: 'call_a_1', text: 'A 回话' }));
    service.observeSessionEvent({ id: SESSION_A }, toolResult('call_a_1'));
    const aRecords = readConsoleRecords(A.dir, { limit: 10 });
    assert.equal(aRecords.length, 1);
    assert.equal(aRecords[0].characterId, 'char-a');
    assert.equal(shortOf(A.dir)[0].speaker, '小A');
  }

  // 4) 没有映射（单角色旧装配）：只认当前角色主会话；别的会话忽略。
  {
    const { A, B, chars, sessions } = pair();
    const service = makeService({ chars, currentId: 'char-a', sessions, resolve: false });
    service.observeSessionEvent({ id: SESSION_A }, assistantMessage({ callId: 'call_single' }));
    service.observeSessionEvent({ id: SESSION_A }, toolResult('call_single'));
    assert.equal(readConsoleRecords(A.dir, { limit: 10 }).length, 1, '当前角色照旧写');
    service.observeSessionEvent({ id: SESSION_B }, assistantMessage({ callId: 'call_other' }));
    assert.equal(service.pendingCount(), 0, '无映射时别的会话不暂存');
    service.observeSessionEvent({ id: SESSION_B }, toolResult('call_other'));
    assert.equal(readConsoleRecords(B.dir, { limit: 10 }).length, 0);
  }

  // 5) 未知会话 / 映射到了但会话对不上 / 工具失败：都不写。
  {
    const { B, chars, sessions } = pair();
    const service = makeService({ chars, currentId: 'char-a', sessions });
    service.observeSessionEvent({ id: 'session-unknown' }, assistantMessage({ callId: 'call_unknown' }));
    assert.equal(service.pendingCount(), 0);
    service.observeSessionEvent({ id: 'session-unknown' }, toolResult('call_unknown'));

    const wrong = makeService({
      chars, currentId: 'char-a',
      sessions: { 'char-a': SESSION_A, 'char-b': 'another-session' },
      sessionMap: { 'char-a': SESSION_A, 'char-b': SESSION_B },
    });
    wrong.observeSessionEvent({ id: SESSION_B }, assistantMessage({ callId: 'call_wrong' }));
    assert.equal(wrong.pendingCount(), 0, 'sessions.main 对不上不暂存');
    wrong.observeSessionEvent({ id: SESSION_B }, toolResult('call_wrong'));
    assert.equal(readConsoleRecords(B.dir, { limit: 10 }).length, 0);

    const failed = makeService({ chars, currentId: 'char-a', sessions });
    failed.observeSessionEvent({ id: SESSION_B }, assistantMessage({ callId: 'call_fail' }));
    failed.observeSessionEvent({ id: SESSION_B }, toolResult('call_fail', { isError: true }));
    assert.equal(readConsoleRecords(B.dir, { limit: 10 }).length, 0, '工具失败不写');
  }

  // 6) 群聊发言：只调群服务；不写私聊 console-log / 私聊短时 / 私聊 onRecord。
  {
    const { B, chars, sessions } = pair();
    const groupCalls = [];
    const records = [];
    const groups = {
      appendCharacterMessage: (input) => { groupCalls.push(input); return { ok: true }; },
    };
    const service = makeService({ chars, currentId: 'char-a', sessions, withGroups: groups, onRecord: (record) => records.push(record) });
    service.observeSessionEvent({ id: SESSION_B }, assistantMessage({
      callId: 'call_group_1', text: '群里说一句', room: 'room-home',
    }));
    service.observeSessionEvent({ id: SESSION_B }, toolResult('call_group_1'));
    assert.equal(groupCalls.length, 1, '群服务收到一次');
    assert.equal(groupCalls[0].roomId, 'room-home');
    assert.equal(groupCalls[0].characterId, 'char-b');
    assert.equal(groupCalls[0].name, '小B');
    assert.equal(groupCalls[0].text, '群里说一句');
    assert.equal(groupCalls[0].callId, 'call_group_1');
    assert.equal(readConsoleRecords(B.dir, { limit: 10 }).length, 0, '群消息不写私聊 console-log');
    assert.equal(shortOf(B.dir).length, 0, '群消息不写私聊 console 短时');
    assert.equal(records.length, 0, '群消息不走私聊 onRecord');
  }

  // 7) 非法 room / 群服务没接好：什么都不写（不回落私聊）。
  {
    const { A, chars, sessions } = pair();
    const service = makeService({ chars, currentId: 'char-a', sessions });
    service.observeSessionEvent({ id: SESSION_A }, assistantMessage({ callId: 'call_bad_room', text: '坏房间', room: '../etc' }));
    service.observeSessionEvent({ id: SESSION_A }, toolResult('call_bad_room'));
    assert.equal(readConsoleRecords(A.dir, { limit: 10 }).length, 0, '非法 room 不回落私聊');

    const groupCalls = [];
    const groups = { appendCharacterMessage: (input) => { groupCalls.push(input); return { ok: false, code: 'GROUP_NOT_MEMBER' }; } };
    const rejected = makeService({ chars, currentId: 'char-a', sessions, withGroups: groups });
    rejected.observeSessionEvent({ id: SESSION_A }, assistantMessage({ callId: 'call_group_reject', text: '被拒', room: 'room-home' }));
    rejected.observeSessionEvent({ id: SESSION_A }, toolResult('call_group_reject'));
    assert.equal(groupCalls.length, 1);
    assert.equal(readConsoleRecords(A.dir, { limit: 10 }).length, 0, '群服务拒绝也不写私聊');
  }

  // 8) 同 callId 重复提交（私聊）只写一条；群服务的去重由 test-group-dispatch 钉。
  {
    const { A, chars, sessions } = pair();
    const service = makeService({ chars, currentId: 'char-a', sessions });
    const message = assistantMessage({ callId: 'call_dup', text: '只写一次' });
    service.observeSessionEvent({ id: SESSION_A }, message);
    service.observeSessionEvent({ id: SESSION_A }, toolResult('call_dup'));
    service.observeSessionEvent({ id: SESSION_A }, message);
    service.observeSessionEvent({ id: SESSION_A }, toolResult('call_dup'));
    assert.equal(readConsoleRecords(A.dir, { limit: 10 }).length, 1);
  }

  console.log('✓ test-console-multi-character：session→character 反解/非当前角色落自己目录/单角色不变/群发言不混私聊');
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
// 显式退出（P64-R15）：临时目录已清完，不让测试库/宿主留下的 socket/计时器拖住进程。
process.exit(process.exitCode ?? 0);
