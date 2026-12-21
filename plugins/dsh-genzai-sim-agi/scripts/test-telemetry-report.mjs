#!/usr/bin/env node
/** 遥测只读汇总：最近唤醒、prompt 字数、工具数、no-action；坏行/缺文件不抛。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTelemetryTail, summarizeTelemetry } from '../lib/telemetry-report.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-telemetry-'));
try {
  const file = path.join(dir, 'context-telemetry-plugin.jsonl');
  const lines = [
    { v: 1, ts: 1000, kind: 'wake', wakeId: 'w1', key: 'group:1', reason: 'message', promptChars: 900, layers: { persona: 300 } },
    { v: 1, ts: 1001, kind: 'tool_call', wakeId: 'w1', key: 'group:1', tool: 'qq_send_message' },
    { v: 1, ts: 1002, kind: 'turn_end', wakeId: 'w1', key: 'group:1', durationMs: 50, turns: 1 },
    { v: 1, ts: 2000, kind: 'wake', wakeId: 'w2', key: 'private:2', reason: 'private', promptChars: 500, layers: {} },
    { v: 1, ts: 2001, kind: 'turn_end', wakeId: 'w2', key: 'private:2', durationMs: 30 },
    'not-json',
  ].map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n') + '\n';
  fs.writeFileSync(file, lines);

  const tail = readTelemetryTail(file);
  const recent = summarizeTelemetry(tail, { limit: 20 });
  assert.equal(recent.length, 2);
  assert.equal(recent[0].wakeId, 'w2');
  assert.equal(recent[0].noAction, true, '没有 tool_call 的唤醒应标记 no-action');
  assert.equal(recent[1].wakeId, 'w1');
  assert.equal(recent[1].toolCalls, 1);
  assert.equal(recent[1].promptChars, 900);
  assert.equal(recent[1].noAction, false);
  assert.equal(summarizeTelemetry(tail, { limit: 1 }).length, 1);
  assert.deepEqual(readTelemetryTail(path.join(dir, 'missing.jsonl')), []);
  console.log('✓ test-telemetry-report');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
