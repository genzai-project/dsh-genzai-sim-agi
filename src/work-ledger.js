/**
 * @file src/role-runtime/work-ledger.js
 * @role P74-S7 R23：轻量工作台账/checkpoint（关键任务/约定/承诺/未决问题）；不是第二套记忆/情绪。
 * @exports WORK_LEDGER_VERSION, LEDGER_KINDS, ledgerPath, readWorkLedger, mutateWorkLedger,
 *          renderWorkLedgerBlock, parseCheckpointChanges, ledgerItemCount
 * @depends node:fs, node:path, node:crypto
 * @note 存 <角色>/subsystems/work-ledger.json；原子写 + 写前备份到 <角色>/backups/work-ledger/；
 *       上限 20 条 / 单条 200 字 / 总展示 ≤600 字（每轮/压缩后注入精简块）。
 *       隔离：主循环看全部（本角色）；QQ/微信只能写读自己会话 key 的条目 + shared；群永远看不到别的 key/私聊。
 *       只存工作事实，不存聊天正文、令牌、路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const WORK_LEDGER_VERSION = 1;
export const LEDGER_KINDS = Object.freeze(['todo', 'agreement', 'promise', 'note']);
export const LEDGER_STATES = Object.freeze(['open', 'done']);
export const LEDGER_MAX_ITEMS = 20;
export const LEDGER_MAX_TEXT = 200;
export const LEDGER_MAX_CHARS = 1600;
export const LEDGER_BLOCK_MAX_CHARS = 600;
const KEY_MAX = 100;

export function ledgerPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'subsystems', 'work-ledger.json');
}

function cleanKey(value, fallback = 'main') {
  const s = String(value ?? '').trim().slice(0, KEY_MAX);
  return s || fallback;
}
function cleanText(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LEDGER_MAX_TEXT);
}
function cleanKind(value) {
  const s = String(value ?? '').trim().toLowerCase();
  return LEDGER_KINDS.includes(s) ? s : 'todo';
}
function idFor(key, text) {
  return `wl-${createHash('sha1').update(`${key}|${text}`).digest('hex').slice(0, 10)}`;
}

function sanitize(raw) {
  const out = { version: WORK_LEDGER_VERSION, updatedAt: '', items: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  out.updatedAt = String(raw.updatedAt ?? '').slice(0, 40);
  const list = Array.isArray(raw.items) ? raw.items : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const text = cleanText(item.text);
    if (!text) continue;
    const key = cleanKey(item.key, 'main');
    const state = LEDGER_STATES.includes(item.state) ? item.state : 'open';
    out.items.push({
      id: String(item.id || idFor(key, text)).slice(0, 40), text, kind: cleanKind(item.kind), state,
      key, createdAt: String(item.createdAt || '').slice(0, 40), updatedAt: String(item.updatedAt || '').slice(0, 40),
      doneAt: String(item.doneAt || '').slice(0, 40), by: String(item.by || '').slice(0, 20),
    });
    if (out.items.length >= LEDGER_MAX_ITEMS) break;
  }
  return out;
}

function totalChars(items) {
  return items.reduce((sum, item) => sum + item.text.length + item.key.length + item.kind.length + 8, 0);
}

export function readWorkLedger(characterDir) {
  if (!characterDir) return sanitize(null);
  try {
    return sanitize(JSON.parse(fs.readFileSync(ledgerPath(characterDir), 'utf8')));
  } catch { return sanitize(null); }
}

function backup(file) {
  if (!fs.existsSync(file)) return '';
  try {
    const dir = path.join(path.dirname(path.dirname(file)), 'backups', 'work-ledger');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `work-ledger-${Date.now()}-${process.pid}.json`);
    fs.copyFileSync(file, dest);
    return dest;
  } catch { return ''; }
}

function writeLedger(characterDir, ledger) {
  const file = ledgerPath(characterDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  backup(file);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(ledger)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
}

/** 解析 home_subsystem(changes) 的 checkpoint 操作；op=add|done|remove|list。 */
export function parseCheckpointChanges(changes = {}) {
  const c = changes && typeof changes === 'object' && !Array.isArray(changes) ? changes : {};
  const op = String(c.op || 'list').trim().toLowerCase();
  const rawKind = String(c.kind ?? '').trim().toLowerCase();
  const kindExplicit = LEDGER_KINDS.includes(rawKind);
  return { op: ['add', 'done', 'remove', 'list'].includes(op) ? op : 'invalid', text: cleanText(c.text), kind: kindExplicit ? rawKind : 'todo', kindExplicit, id: String(c.id || '').trim().slice(0, 40), key: c.key ? cleanKey(c.key) : '' };
}

export function mutateWorkLedger(characterDir, input = {}, { now = Date.now() } = {}) {
  if (!characterDir) return { ok: false, code: 'LEDGER_NO_CHARACTER', error: '缺少角色目录' };
  const parsed = parseCheckpointChanges(input);
  if (parsed.op === 'invalid') return { ok: false, code: 'LEDGER_OP', error: 'checkpoint op 只支持 add/done/remove/list', hint: 'changes={op:"add|done|remove|list", text, kind, id?}' };
  const key = cleanKey(input.key || parsed.key || 'main');
  const ledger = readWorkLedger(characterDir);
  if (parsed.op === 'list') return { ok: true, op: 'list', items: ledger.items.map(({ key: k, ...rest }) => ({ ...rest, scope: k === key ? 'own' : (k === 'shared' ? 'shared' : 'other') })).filter((it) => key === 'main' || it.scope !== 'other') };
  const iso = new Date(now).toISOString();
  if (parsed.op === 'add') {
    if (!parsed.text) return { ok: false, code: 'LEDGER_TEXT', error: 'checkpoint add 需要 text', hint: '写一条关键任务/约定/承诺/未决问题（≤200 字）' };
    const existing = ledger.items.find((it) => it.key === key && it.text === parsed.text);
    let reopened = false;
    if (existing) {
      // P75-R6 / D5-BP74-07：复用已有条目时只有显式传入合法 kind 才覆盖；缺省/非法 kind 保留原分类（不把 agreement/promise 改成 todo）。
      if (parsed.kindExplicit) existing.kind = parsed.kind;
      existing.updatedAt = iso; existing.by = String(input.by || existing.by || '').slice(0, 20);
      if (existing.state === 'done') { existing.state = 'open'; existing.doneAt = ''; reopened = true; }
    } else {
      ledger.items.push({ id: idFor(key, parsed.text), text: parsed.text, kind: parsed.kind, state: 'open', key, createdAt: iso, updatedAt: iso, doneAt: '', by: String(input.by || '').slice(0, 20) });
      while (ledger.items.length > LEDGER_MAX_ITEMS) {
        // 超上限：先淘汰最旧的 done；全是 open 则拒绝新增（不悄悄丢掉未完成事项）。
        const doneIdx = ledger.items.findIndex((it) => it.state === 'done');
        if (doneIdx >= 0) { ledger.items.splice(doneIdx, 1); continue; }
        return { ok: false, code: 'LEDGER_FULL', error: `台账已满（最多 ${LEDGER_MAX_ITEMS} 条未完成）`, hint: '先用 checkpoint done/remove 收口旧事项；不悄悄丢掉未完成事项' };
      }
      while (totalChars(ledger.items) > LEDGER_MAX_CHARS) {
        const doneIdx = ledger.items.findIndex((it) => it.state === 'done');
        if (doneIdx >= 0) { ledger.items.splice(doneIdx, 1); continue; }
        return { ok: false, code: 'LEDGER_FULL', error: `台账总字数已到上限（${LEDGER_MAX_CHARS}）`, hint: '先完成/移除旧事项，或写得更短' };
      }
    }
    ledger.updatedAt = iso; ledger.version = WORK_LEDGER_VERSION;
    try { writeLedger(characterDir, ledger); return { ok: true, op: 'add', items: visibleItems(ledger, key), count: ledger.items.length, reopened }; }
    catch (error) { return { ok: false, code: 'LEDGER_WRITE', error: String(error?.message ?? error) }; }
  }
  // done / remove：按 id 或 text 精确匹配；其他会话的 key 不能动（主循环 key='main' 可管理全部本角色）。
  const matches = (it) => (parsed.id && it.id === parsed.id) || (!parsed.id && parsed.text && it.text === parsed.text);
  const target = ledger.items.find((it) => matches(it) && (key === 'main' || it.key === key));
  if (!target) return { ok: false, code: 'LEDGER_NOT_FOUND', error: '台账里没有匹配的事项', hint: '先 checkpoint op="list" 看 id/text' };
  if (parsed.op === 'done') { target.state = 'done'; target.doneAt = iso; target.updatedAt = iso; target.by = String(input.by || target.by || '').slice(0, 20); }
  else ledger.items = ledger.items.filter((it) => it !== target);
  ledger.updatedAt = iso; ledger.version = WORK_LEDGER_VERSION;
  try { writeLedger(characterDir, ledger); return { ok: true, op: parsed.op, items: visibleItems(ledger, key), count: ledger.items.length }; }
  catch (error) { return { ok: false, code: 'LEDGER_WRITE', error: String(error?.message ?? error) }; }
}

function visibleItems(ledger, key) {
  return ledger.items
    .filter((it) => key === 'main' || it.key === key || it.key === 'shared')
    .map(({ key: k, ...rest }) => ({ ...rest, scope: k === key ? 'own' : (k === 'shared' ? 'shared' : 'other') }));
}

/** 注入精简台账块（只列 open；主循环看全部本角色；聊天只读自己 key + shared；≤600 字）。 */
export function renderWorkLedgerBlock(characterDir, key = 'main', { maxChars = LEDGER_BLOCK_MAX_CHARS } = {}) {
  const k = cleanKey(key, 'main');
  const ledger = readWorkLedger(characterDir);
  const items = ledger.items.filter((it) => it.state === 'open' && (k === 'main' || it.key === k || it.key === 'shared'));
  if (!items.length) return '';
  const label = { todo: '待办', agreement: '约定', promise: '承诺', note: '未决' };
  const lines = ['【工作台账】只列未完成的关键事项；节点/约定变化用 home_subsystem(action="checkpoint") 更新；不是长记忆。'];
  let used = lines[0].length;
  for (const it of items) {
    const line = `- [${label[it.kind] || '事项'}·${it.id.slice(-4)}] ${it.text}`;
    if (used + line.length + 1 > Math.max(120, Number(maxChars) || LEDGER_BLOCK_MAX_CHARS)) break;
    lines.push(line); used += line.length + 1;
  }
  if (lines.length === 1) return '';
  return lines.join('\n');
}

export function ledgerItemCount(characterDir) {
  return readWorkLedger(characterDir).items.length;
}
