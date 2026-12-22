/**
 * @file src/subsystems/mailbox.js
 * @role 子系统之间的留言信箱：除工作外可互发；主循环可读全部。
 * @exports mailboxPath, readMailbox, listMailbox, sendMailbox, markMailboxRead,
 *          archiveMailboxEntry, mailboxUnreadCount
 * @depends ../config-lock.js, ./state.js
 * @note 工作不参与留言（工作只走命令表）；supervisor 是宿主内部发信人（整理草稿通知等），
 *       只发不读；信箱只存短留言，不存正文/密钥。
 * @ai 改这个文件前：① 工作必须继续被排除；② 每收件人最多 5 条 unread；
 *     ③ 重复内容合并而不是覆盖；④ 不写日志正文。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withConfigLock } from '../config-lock.js';
import { ensureSubsystemDirs, subsystemsDir } from './state.js';

// P80-S6：游戏面（第七子系统）也是信箱参与者；工作仍被排除（工作只走命令表）。
const PARTICIPANTS = Object.freeze(['main', 'qq', 'wechat', 'bili', 'paint', 'game', 'supervisor']);
const KINDS = Object.freeze(['note', 'question', 'answer']);
const STATUSES = Object.freeze(['unread', 'read', 'archived']);
const MAX_UNREAD_PER_TARGET = 5;
const MAX_ITEMS = 500;

export function mailboxPath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'mailbox.json');
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function text(value, max = 2000) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

function idList(value, max = 20) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, max);
}

function normalize(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    version: 1,
    items: (Array.isArray(src.items) ? src.items : []).slice(-MAX_ITEMS).map((item) => {
      const from = String(item?.from ?? '').trim();
      const to = String(item?.to ?? '').trim();
      if (!PARTICIPANTS.includes(from) || !PARTICIPANTS.includes(to)) return null;
      return {
        id: String(item?.id ?? '').trim(),
        from,
        to,
        kind: KINDS.includes(item?.kind) ? item.kind : 'note',
        text: text(item?.text, 2000),
        refs: idList(item?.refs, 20),
        status: STATUSES.includes(item?.status) ? item.status : 'unread',
        at: String(item?.at ?? '').slice(0, 40),
        readAt: String(item?.readAt ?? '').slice(0, 40),
        mergedCount: Math.max(0, Math.round(Number(item?.mergedCount) || 0)),
      };
    }).filter((item) => item?.id && item?.text),
    updatedAt: String(src.updatedAt ?? '').slice(0, 40),
  };
}

export function readMailbox(characterDir) {
  return normalize(readJson(mailboxPath(characterDir), null));
}

/** 主循环传 scope='all'；收件人只能看自己的。 */
export function listMailbox(characterDir, { to = '', from = '', status = '', scope = '' } = {}) {
  const store = readMailbox(characterDir);
  const wantedTo = String(to ?? '').trim();
  const wantedFrom = String(from ?? '').trim();
  const wantedStatus = String(status ?? '').trim();
  return {
    version: 1,
    updatedAt: store.updatedAt,
    items: store.items.filter((item) => {
      if (scope !== 'all' && wantedTo && item.to !== wantedTo) return false;
      if (wantedFrom && item.from !== wantedFrom) return false;
      if (wantedStatus && item.status !== wantedStatus) return false;
      return true;
    }),
  };
}

function textHash(value) {
  return crypto.createHash('sha1').update(text(value, 2000)).digest('hex');
}

function assertParticipant(id) {
  const value = String(id ?? '').trim();
  if (value === 'work') {
    return { ok: false, status: 403, code: 'MAILBOX_WORK_EXCLUDED', error: '工作子系统不参与留言；请走命令表', hint: '工作只执行命令并回写结果' };
  }
  if (!PARTICIPANTS.includes(value)) {
    return { ok: false, status: 400, code: 'MAILBOX_PARTICIPANT', error: `参与者必须是 ${PARTICIPANTS.join(' / ')}（工作不参与）` };
  }
  return { ok: true, value };
}

export function sendMailbox(characterDir, { from = '', to = '', kind = 'note', text: body = '', refs = [] } = {}) {
  if (!characterDir) return { ok: false, status: 400, code: 'MAILBOX_NO_CHARACTER', error: '还没有当前角色' };
  const f = assertParticipant(from);
  if (!f.ok) return f;
  const t = assertParticipant(to);
  if (!t.ok) return t;
  const k = KINDS.includes(kind) ? kind : 'note';
  const content = text(body, 2000);
  if (!content) return { ok: false, status: 400, code: 'MAILBOX_TEXT', error: '留言正文不能为空' };
  ensureSubsystemDirs(characterDir);
  const file = mailboxPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readMailbox(characterDir);
      const unread = store.items.filter((item) => item.to === t.value && item.status === 'unread');
      const hash = textHash(content);
      const dup = unread.find((item) => item.from === f.value && item.kind === k && textHash(item.text) === hash);
      if (dup) {
        dup.at = new Date().toISOString();
        dup.mergedCount = Math.max(0, Number(dup.mergedCount) || 0) + 1;
        dup.refs = [...new Set([...(dup.refs || []), ...idList(refs, 20)])].slice(0, 20);
        store.updatedAt = dup.at;
        atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
        return { ok: true, merged: true, message: dup, unread: unread.length };
      }
      if (unread.length >= MAX_UNREAD_PER_TARGET) {
        return {
          ok: false, status: 409, code: 'MAILBOX_FULL',
          error: `${t.value} 的未读留言已有 ${unread.length} 条，先读再发`,
          hint: '重复留言会合并；重要的事请用命令表',
        };
      }
      const now = new Date().toISOString();
      const message = {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        from: f.value,
        to: t.value,
        kind: k,
        text: content,
        refs: idList(refs, 20),
        status: 'unread',
        at: now,
        readAt: '',
        mergedCount: 0,
      };
      store.items.push(message);
      store.items = store.items.slice(-MAX_ITEMS);
      store.updatedAt = now;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, merged: false, message, unread: unread.length + 1 };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'MAILBOX_WRITE', error: `留言写入失败：${String(error?.message ?? error)}` };
  }
}

function updateStatus(characterDir, id, reader, status, { archive = false } = {}) {
  const messageId = String(id ?? '').trim();
  if (!messageId) return { ok: false, status: 400, code: 'MAILBOX_ID', error: '缺少留言 id' };
  const who = String(reader ?? '').trim();
  if (!PARTICIPANTS.includes(who)) return { ok: false, status: 403, code: 'MAILBOX_READER', error: `读者必须是 ${PARTICIPANTS.join(' / ')}` };
  const file = mailboxPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readMailbox(characterDir);
      const item = store.items.find((entry) => entry.id === messageId);
      if (!item) return { ok: false, status: 404, code: 'MAILBOX_NOT_FOUND', error: '留言不存在' };
      if (who !== 'main' && item.to !== who) return { ok: false, status: 403, code: 'MAILBOX_NOT_YOURS', error: '只能处理发给自己的留言' };
      item.status = archive ? 'archived' : 'read';
      item.readAt = new Date().toISOString();
      store.updatedAt = item.readAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, message: item, status };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'MAILBOX_WRITE', error: `留言状态写入失败：${String(error?.message ?? error)}` };
  }
}

export function markMailboxRead(characterDir, id, { reader = '' } = {}) {
  return updateStatus(characterDir, id, reader, 'read');
}

export function archiveMailboxEntry(characterDir, id, { reader = '' } = {}) {
  return updateStatus(characterDir, id, reader, 'archived', { archive: true });
}

export function mailboxUnreadCount(characterDir, to = '') {
  const wanted = String(to ?? '').trim();
  return readMailbox(characterDir).items.filter((item) => item.status === 'unread' && (!wanted || item.to === wanted)).length;
}
