#!/usr/bin/env node
/**
 * P46-R4：主人投递 `sendOwner()` 夹具。
 *
 * 钉住：无角色 / 主循环关 / 启动中 / 空 / 超长 的错误码；wait / steer / queue / queued(deferred)
 * 四种投递结果；console-log（owner，已打码）+ 短时 `console`（inbound/主人）；收件箱写入、
 * steer/queue 后标记已消费、wait/deferred 留待 wait、硬失败保留收件箱且如实报错；
 * 日志不含正文。不启动 DSH/桥接，不读真实角色数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConsoleChatService } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-service.js';
import { appendConsoleRecord, readConsoleRecords } from '../plugins/dsh-genzai-sim-agi/lib/console-chat-store.js';
import { appendShortTerm, readShortTerm } from '../src/memory-v2.js';
import { peekConsoleMessages, readConsoleInbox } from '../src/subsystems/console-inbox.js';

const OWNER_QQ = '100200300';
const MAIN_SESSION = 'main-session-1';
const roots = [];

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-console-send-'));
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'memory-v2'), { recursive: true });
  return dir;
}

function makeService(dir, {
  character = { id: 'char-x', name: '小测', dir },
  state = { running: true, starting: false, waiting: false, turnActive: false, sessionId: MAIN_SESSION },
  deliver = async () => ({ ok: true, mode: 'wait' }),
  logs = [],
  calls = [],
  withSupervisor = true,
} = {}) {
  const deps = {
    readCurrentCharacter: () => character,
    characterPaths: (id) => ({ id, dir: character?.dir ?? dir }),
    readSubsystemState: () => ({ sessions: { main: MAIN_SESSION } }),
    readQqConfig: () => ({ config: { ownerQQ: OWNER_QQ, timezone: 'Asia/Shanghai' } }),
    pluginLog: (message) => logs.push(String(message)),
    appendShortTerm,
    appendConsoleRecord,
  };
  if (withSupervisor) {
    deps.supervisor = {
      consoleState: () => state,
      deliverConsole: async (text, opts = {}) => {
        calls.push({ text, opts });
        return deliver(text, opts);
      },
    };
  }
  return createConsoleChatService(deps);
}

const shortOf = (dir, now = Date.now()) => readShortTerm(dir, { key: 'console', hours: 48, maxEvents: 100, now });
const recordsOf = (dir) => readConsoleRecords(dir, { limit: 10 });
const inboxOf = (dir) => readConsoleInbox(dir);
const pendingOf = (dir) => peekConsoleMessages(dir, { limit: 20 }).messages;

try {
  // 1) 无角色。
  {
    const dir = tempRoot();
    const service = makeService(dir, { character: null });
    const res = await service.sendOwner('你好');
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.equal(res.code, 'CONSOLE_NO_CHARACTER');
    assert.ok(res.hint);
    assert.equal(recordsOf(dir).length, 0, '无角色不写记录');
    assert.equal(pendingOf(dir).length, 0);
  }

  // 2) 总控没接好。
  {
    const service = makeService(tempRoot(), { withSupervisor: false });
    const res = await service.sendOwner('你好');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CONSOLE_SEND');
    assert.equal(res.status, 502);
  }

  // 3) 主循环关 / 启动中：不写记录、不写收件箱。
  {
    const offRoot = tempRoot();
    const off = await makeService(offRoot, { state: { running: false, starting: false } }).sendOwner('你好');
    assert.equal(off.ok, false);
    assert.equal(off.code, 'CONSOLE_MAIN_OFF');
    assert.equal(off.status, 409);
    assert.match(off.hint, /开关/);
    assert.equal(recordsOf(offRoot).length, 0, '关着不写控制台记录');
    assert.equal(pendingOf(offRoot).length, 0, '关着不写收件箱');

    const startingRoot = tempRoot();
    const starting = await makeService(startingRoot, { state: { running: false, starting: true } }).sendOwner('你好');
    assert.equal(starting.ok, false);
    assert.equal(starting.code, 'CONSOLE_STARTING');
    assert.equal(starting.status, 503);
    assert.equal(recordsOf(startingRoot).length, 0);
    assert.equal(pendingOf(startingRoot).length, 0);
  }

  // 4) 空 / 超长（按码点）。
  {
    const dir = tempRoot();
    const service = makeService(dir);
    const blank = await service.sendOwner('   ');
    assert.equal(blank.ok, false);
    assert.equal(blank.code, 'CONSOLE_EMPTY');
    assert.equal(blank.status, 400);
    const long = await service.sendOwner('字'.repeat(4001));
    assert.equal(long.ok, false);
    assert.equal(long.code, 'CONSOLE_TOO_LONG');
    assert.equal(long.status, 400);
    assert.match(long.error, /4001/);
    assert.equal(recordsOf(dir).length, 0);
    assert.equal(pendingOf(dir).length, 0);
  }

  // 5) wait：写记录 + 短时 + 收件箱；不标记已消费；block 含抬头/尾注/本地时间。
  {
    const dir = tempRoot();
    const calls = [];
    const logs = [];
    const service = makeService(dir, { calls, logs, deliver: async () => ({ ok: true, mode: 'wait' }) });
    const now = Date.parse('2026-12-02T12:10:00.000Z');
    const res = await service.sendOwner('  你好，<本机路径> 和 sk-abcdefghijklmnopqrstuvwxyz012345  ', { now });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery.mode, 'wait');
    assert.equal(res.message.role, 'owner');
    assert.ok(res.message.id.startsWith('cc-'));
    assert.ok(res.message.inboxId.startsWith('cm-'));

    const records = recordsOf(dir);
    assert.equal(records.length, 1, '写一条控制台记录');
    assert.equal(records[0].role, 'owner');
    assert.equal(records[0].text.includes('你好'), true);
    assert.doesNotMatch(records[0].text, /<本机路径>|sk-abcdefghijklmnop/, '主人正文写盘前打码');
    assert.match(records[0].text, /\[已打码\]/);
    assert.equal(res.message.text, records[0].text, '响应里是打码后的记录');

    const short = shortOf(dir, now);
    assert.equal(short.length, 1, '写一条短时 console');
    assert.equal(short[0].key, 'console');
    assert.equal(short[0].kind, 'console');
    assert.equal(short[0].source, 'inbound');
    assert.equal(short[0].isOwner, true);
    assert.equal(short[0].speaker, '主人');
    assert.equal(short[0].text, records[0].text);

    const pending = pendingOf(dir);
    assert.equal(pending.length, 1, '收件箱留 1 条给 wait');
    assert.equal(pending[0].consumedAt, 0);
    assert.equal(pending[0].id, res.message.inboxId);
    assert.match(pending[0].at, /^2026-12-02T12:10:00/);

    assert.equal(calls.length, 1, 'deliverConsole 调一次');
    const block = calls[0].text;
    assert.match(block, /^【主人在控制台说话】2026-12-02 20:10/, '抬头用本地时间（Asia/Shanghai）');
    assert.match(block, /你好/);
    assert.match(block, /home_console_say/);
    assert.match(block, /home_subsystem\(wait\)/, '回完要要求继续 wait');
    assert.match(block, /不要再用正文/, '要明确禁止正文收尾');
    assert.match(block, /asThought=true/);
    assert.equal(calls[0].opts.inboxId, res.message.inboxId);
    assert.equal(logs.join('\n').includes('sk-abcdefghijklmnop'), false, '日志不含正文');
    assert.equal(logs.join('\n').includes('<本机路径>'), false, '日志不含路径');
  }

  // 6) steer：投递成功 → 收件箱标记已消费；不重复给 wait。
  {
    const dir = tempRoot();
    const calls = [];
    const service = makeService(dir, { calls, deliver: async () => ({ ok: true, mode: 'steer', fallback: true }) });
    const res = await service.sendOwner('插一句', { now: Date.now() });
    assert.equal(res.ok, true);
    assert.equal(res.delivery.mode, 'steer');
    assert.equal(pendingOf(dir).length, 0, 'steer 成功后不再待取');
    const inbox = inboxOf(dir);
    assert.equal(inbox.items.length, 1);
    assert.ok(inbox.items[0].consumedAt > 0, '收件箱标记已消费');
    assert.equal(recordsOf(dir).length, 1);
  }

  // 7) queue：同上。
  {
    const dir = tempRoot();
    const service = makeService(dir, { deliver: async () => ({ ok: true, mode: 'queue' }) });
    const res = await service.sendOwner('空闲时说', { now: Date.now() });
    assert.equal(res.ok, true);
    assert.equal(res.delivery.mode, 'queue');
    assert.equal(pendingOf(dir).length, 0);
  }

  // 8) queued(deferred)：状态算成功，但条目留在收件箱等 wait。
  {
    const dir = tempRoot();
    const service = makeService(dir, { deliver: async () => ({ ok: true, mode: 'queued', deferred: true }) });
    const res = await service.sendOwner('先排队', { now: Date.now() });
    assert.equal(res.ok, true);
    assert.equal(res.delivery.mode, 'queued');
    assert.equal(res.delivery.deferred, true);
    assert.equal(pendingOf(dir).length, 1, 'deferred 留收件箱');
  }

  // 9) 硬失败：如实报错，收件箱条目保留（不静默丢）。
  {
    const dir = tempRoot();
    const service = makeService(dir, {
      deliver: async () => ({ ok: false, status: 502, code: 'CONSOLE_SEND', error: '主循环没接', hint: '稍后重发' }),
    });
    const res = await service.sendOwner('没送到', { now: Date.now() });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CONSOLE_SEND');
    assert.equal(res.status, 502);
    assert.ok(res.hint);
    assert.equal(recordsOf(dir).length, 1, '失败也保留控制台记录（主人能看到自己发了）');
    assert.equal(pendingOf(dir).length, 1, '失败保留收件箱，下一次 wait 还能取');
  }

  // 10) 收件箱写不进去：500 CONSOLE_INBOX，明确说“没送出去”。
  {
    const dir = tempRoot();
    fs.writeFileSync(path.join(dir, 'subsystems'), 'not a directory'); // 命中 mkdir/写入失败
    const service = makeService(dir);
    const res = await service.sendOwner('写不进收件箱', { now: Date.now() });
    assert.equal(res.ok, false);
    assert.equal(res.status, 500);
    assert.equal(res.code, 'CONSOLE_INBOX');
    assert.match(res.error, /收件箱/);
  }

  // 11) 4000 字边界：正好 4000 可以发；4001 已在上面的超长用例。
  {
    const dir = tempRoot();
    const service = makeService(dir, { deliver: async () => ({ ok: true, mode: 'wait' }) });
    const res = await service.sendOwner('字'.repeat(4000), { now: Date.now() });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(Array.from(recordsOf(dir)[0].text).length, 4000);
  }

  console.log('✓ test-console-send：错误码/wait/steer/queue/deferred/记录/短时/审计无正文');
} finally {
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
