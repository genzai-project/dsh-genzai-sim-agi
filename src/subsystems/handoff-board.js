/**
 * @file src/subsystems/handoff-board.js
 * @role P54-R3 交接看板：主循环/QQ/B站/画画四行的「上次交接时间 / 字数 / 新会话前缀 / 状态」
 * @exports HANDOFF_BOARD_ROWS, buildHandoffBoard
 * @depends ./state.js（审计尾巴）、../context-handoffs.js（交接日志）
 * @note 只读：不写任何文件、不发 prompt、不换会话。字数只取审计里真实写下的
 *       `summaryChars`；QQ/B站 的交接日志本来就没有字数，页面显示「—」，不臆造。
 * @ai 改这个文件前：① 不要把整份 audit 读进内存（只读尾巴）；② 字段缺失返回空/0，
 *     不要让看板把开关页带崩；③ 不在这里换会话——按钮走 POST /subsystems。
 */
import fs from 'node:fs';
import path from 'node:path';
import { subsystemsDir } from './state.js';
import { readContextHandoffs } from '../context-handoffs.js';

/** 看板固定四行（工作是一任务一会话，不参与交接）。 */
export const HANDOFF_BOARD_ROWS = Object.freeze(['main', 'qq', 'bili', 'paint']);

const ROW_META = Object.freeze({
  main: { label: '主循环', icon: '◉' },
  qq: { label: 'QQ', icon: '◍' },
  bili: { label: 'B站', icon: '▶' },
  paint: { label: '画画', icon: '✎' },
});

/** 读 audit.jsonl 的最后一段（默认 64KB，最多 400 行），只解析 action 关心的。 */
function readAuditTail(characterDir, { maxBytes = 65536, maxLines = 400 } = {}) {
  if (!characterDir) return [];
  try {
    const file = path.join(subsystemsDir(characterDir), 'audit.jsonl');
    const stat = fs.statSync(file);
    if (!stat.size) return [];
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift();
      const out = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch {}
      }
      return out.slice(-maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

function timeMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  const ts = Date.parse(String(value ?? ''));
  return Number.isFinite(ts) ? Math.max(0, ts) : 0;
}

function isoOf(ms) {
  return ms > 0 ? new Date(ms).toISOString() : '';
}

/** 新会话 id 只给前缀：12 字符 + …，不把完整会话 id 铺到页面。 */
export function sessionPrefix(sessionId) {
  const text = String(sessionId ?? '').trim();
  if (!text) return '—';
  return text.length > 12 ? `${text.slice(0, 12)}…` : text;
}

/** 最近一条指定 action 的审计行；没有返回 null。 */
function latestAudit(entries, action) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (String(entries[i]?.action ?? '') === action) return entries[i];
  }
  return null;
}

/**
 * 组装看板（纯读）。
 *
 * @param {{characterDir?:string, stateDir?:string, contextSummary?:object|null,
 *          now?:number, days?:number}} input
 *   contextSummary：tokenBudget.contextSummary({days:7}) 的结果（取 currentTokens 判「已换」）
 * @returns {{generatedAt:number, rows:Array<{id:string,label:string,icon:string,at:string,
 *   atMs:number,chars:number|null,sessionPrefix:string,status:string,tone:string}>}}
 */
export function buildHandoffBoard({
  characterDir = '', stateDir = '', contextSummary = null, now = Date.now(), days = 366,
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const audit = readAuditTail(characterDir);
  const mainHandoff = latestAudit(audit, 'main-handoff');
  const mainDue = latestAudit(audit, 'main-handoff-due');
  const paintHandoff = latestAudit(audit, 'paint-handoff');

  const categories = contextSummary && typeof contextSummary === 'object' ? contextSummary.categories ?? {} : {};
  let contextRows = [];
  try {
    contextRows = readContextHandoffs(stateDir, { days, now: nowMs, sources: ['plugin', 'bridge'] });
  } catch {
    contextRows = [];
  }
  const latestOf = (category) => {
    for (let i = contextRows.length - 1; i >= 0; i -= 1) {
      if (String(contextRows[i]?.category ?? '') === category) return contextRows[i];
    }
    return null;
  };

  function row(id, { atMs = 0, chars = null, session = '', status = '', tone = '' } = {}) {
    const meta = ROW_META[id];
    return {
      id,
      label: meta.label,
      icon: meta.icon,
      at: isoOf(atMs),
      atMs,
      chars: Number.isFinite(Number(chars)) && chars !== null ? Math.max(0, Math.round(Number(chars))) : null,
      sessionPrefix: sessionPrefix(session),
      status,
      tone,
    };
  }

  function auditRow(id, handoff, due = null) {
    const handoffAt = timeMs(handoff?.at);
    const dueAt = timeMs(due?.at);
    if (!handoffAt && !dueAt) return row(id);
    if (handoffAt && (!dueAt || handoffAt >= dueAt)) {
      return row(id, {
        atMs: handoffAt,
        chars: Number(handoff?.summaryChars) || 0,
        session: String(handoff?.toSession || handoff?.sessionId || ''),
        status: '成功',
        tone: 'ok',
      });
    }
    return row(id, { atMs: dueAt, status: '待交接', tone: 'warn' });
  }

  function contextRow(id, latest) {
    if (!latest) return row(id);
    const tokens = Number(categories?.[id]?.currentTokens) || 0;
    return row(id, {
      atMs: timeMs(latest.at),
      chars: null,
      session: String(latest.sessionId ?? ''),
      status: tokens > 0 ? '已换' : '已记录',
      tone: tokens > 0 ? 'ok' : '',
    });
  }

  const rows = [
    auditRow('main', mainHandoff, mainDue),
    contextRow('qq', latestOf('qq')),
    contextRow('bili', latestOf('bili')),
    auditRow('paint', paintHandoff),
  ];
  return { generatedAt: nowMs, rows };
}
