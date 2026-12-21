/**
 * @file lib/telemetry-report.js
 * @role 读取桥接写入的 context-telemetry JSONL，给诊断页「最近唤醒」卡做只读汇总
 * @exports readTelemetryTail, summarizeTelemetry
 * @depends node:fs
 * @note 只读最近 512KB；坏行跳过；不返回 prompt 正文/密钥。
 */
import fs from 'node:fs';

export function readTelemetryTail(file, maxBytes = 512 * 1024) {
  try {
    const stat = fs.statSync(file);
    const start = stat.size > maxBytes ? stat.size - maxBytes : 0;
    const fd = fs.openSync(file, 'r');
    try {
      const length = stat.size - start;
      const buffer = Buffer.alloc(Math.max(0, length));
      fs.readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.toString('utf8');
      const firstBreak = start > 0 ? text.indexOf('\n') : -1;
      return (firstBreak >= 0 ? text.slice(firstBreak + 1) : text).split(/\r?\n/).filter(Boolean);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

function parseLines(lines) {
  const out = [];
  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      if (item && typeof item === 'object' && item.kind) out.push(item);
    } catch {}
  }
  return out;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * @param {string[]|object[]} input JSONL 行或已解析事件
 * @param {{limit?:number}} opts
 */
export function summarizeTelemetry(input, { limit = 20 } = {}) {
  const events = Array.isArray(input) && typeof input[0] === 'object' ? input : parseLines(input ?? []);
  const wakes = [];
  const calls = new Map();
  const ends = new Map();
  for (const event of events) {
    const wakeId = String(event.wakeId || '').trim();
    if (!wakeId) continue;
    if (event.kind === 'wake') {
      wakes.push({
        ts: num(event.ts),
        wakeId,
        key: String(event.key || ''),
        characterId: String(event.characterId || ''),
        reason: String(event.reason || ''),
        promptChars: num(event.promptChars),
        layers: event.layers && typeof event.layers === 'object' ? event.layers : {},
        toolCalls: 0,
        turns: 0,
        durationMs: 0,
      });
    } else if (event.kind === 'tool_call') {
      calls.set(wakeId, (calls.get(wakeId) || 0) + 1);
    } else if (event.kind === 'turn_end') {
      const prev = ends.get(wakeId) || { turns: 0, durationMs: 0 };
      ends.set(wakeId, {
        turns: prev.turns + 1,
        durationMs: prev.durationMs + num(event.durationMs),
      });
    }
  }
  const cap = Math.max(1, Math.min(100, Number(limit) || 20));
  return wakes.slice(-cap).reverse().map((wake) => {
    const end = ends.get(wake.wakeId) || { turns: 0, durationMs: 0 };
    return {
      ...wake,
      toolCalls: calls.get(wake.wakeId) || 0,
      turns: end.turns,
      durationMs: end.durationMs,
      noAction: (calls.get(wake.wakeId) || 0) === 0,
    };
  });
}
