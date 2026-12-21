/**
 * @file lib/mobile-works.js
 * @role P65-R12 作品库元数据（分组 / 回收站）：`data/mobile/works.json`（原子写 + 写前备份 ≤10、
 *       坏 JSON fail-closed）、上限（分组 ≤50 / 名称 ≤20 字 / 每件 ≤20 组）、审计（动作/结果/对象 id）。
 *       同时是手机网关 `works.*` 动作与桌面 `/mobile-works` 接口的唯一实现。
 * @exports createMobileWorksService, WORKS_FILE, WORKS_BACKUP_PREFIX, WORKS_BACKUP_KEEP,
 *          WORKS_GROUPS_MAX, WORKS_GROUP_NAME_MAX, WORKS_ITEM_GROUPS_MAX, WORKS_TRASH_MAX
 * @depends node:fs/node:path/node:crypto
 * @note ① **只改 works.json**，绝不移动/删除电脑上的作品文件；隐藏只是元数据，原文件还在；
 *       ② `works.list` 的合并只加 `groups:[id]` / `hidden:bool`，主列表排除 hidden；
 *       ③ 回收站与桌面卡只回元数据（id/type/title/at），不含路径；
 *       ④ 首次写入才创建 `data/mobile/`；构造不碰盘；坏 JSON 一律拒绝写（不覆盖）。
 * @ai 改这里前：① workId 只认 `p_/v_/vc_/mu_ + 20 hex`（不接受路径/任意键）；
 *     ② 分组名不写审计（用户内容）；③ 备份目录与本文件同数据根的 `backups/`；
 *     ④ 任何列表回包都不加路径字段。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WORKS_FILE = 'works.json';
export const WORKS_BACKUP_PREFIX = 'mobile-works';
export const WORKS_BACKUP_KEEP = 10;
export const WORKS_GROUPS_MAX = 50;
export const WORKS_GROUP_NAME_MAX = 20;
export const WORKS_ITEM_GROUPS_MAX = 20;
export const WORKS_TRASH_MAX = 200;
const DOC_MAX_BYTES = 512 * 1024;
const WORK_ID_RE = /^(?:p|v|vc|mu)_[0-9a-f]{20}$/;
const GROUP_ID_RE = /^g_[0-9a-f]{16}$/;

const STATUS_OF = Object.freeze({
  WORKS_DATA: 500,
  WORKS_WRITE: 500,
  WORKS_WORK_INVALID: 400,
  WORKS_GROUP_INVALID: 400,
  WORKS_GROUP_NOT_FOUND: 404,
  WORKS_GROUP_LIMIT: 409,
  WORKS_GROUP_DUPLICATE: 409,
  WORKS_CONFIRM_REQUIRED: 400,
  WORKS_ACTION: 400,
});

function statusOf(code) {
  return STATUS_OF[code] || 400;
}

function fail(code, error, hint = '', extra = {}) {
  return { ok: false, code, status: statusOf(code), error: String(error ?? ''), hint: String(hint ?? ''), ...extra };
}

function isoOf(value, fallback = Date.now()) {
  const n = Number.isFinite(Number(value)) ? Number(value) : Date.parse(String(value ?? ''));
  return new Date(Number.isFinite(n) && n > 0 ? n : fallback).toISOString();
}

function oneLine(value, max) {
  return Array.from(String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, Math.max(0, Number(max) || 0)).join('');
}

function writeFileAtomic(target, data) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
    let lastError;
    for (let i = 0; i < 5; i += 1) {
      try { fs.renameSync(tmp, target); return; } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (i + 1)); } catch {}
      }
    }
    throw lastError ?? new Error('rename 失败');
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

/**
 * @param {{dataRoot:string, listWorks?:Function, audit?:Function, now?:Function, pluginLog?:Function}} deps
 *   `listWorks()` 返回 `works.list()`（只用来给回收站/桌面卡找标题/类型；取不到就只给 id）。
 */
export function createMobileWorksService(deps = {}) {
  const dataRoot = String(deps.dataRoot ?? '').trim();
  if (!dataRoot) throw new TypeError('createMobileWorksService 需要 dataRoot');
  const root = path.resolve(dataRoot);
  const mobileDir = path.join(root, 'mobile');
  const worksFile = path.join(mobileDir, WORKS_FILE);
  const backupDir = path.join(root, 'backups');
  const listWorks = typeof deps.listWorks === 'function' ? deps.listWorks : () => null;
  const audit = typeof deps.audit === 'function' ? deps.audit : () => {};
  const pluginLog = typeof deps.pluginLog === 'function' ? deps.pluginLog : () => {};
  const now = typeof deps.now === 'function' ? deps.now : Date.now;

  function nowMs() {
    const n = Number(now());
    return Number.isFinite(n) && n > 0 ? n : Date.now();
  }

  function log(message) {
    try { pluginLog(`[mobile-works] ${message}`); } catch {}
  }

  function emitAudit(action, ok, meta = {}, code = '', deviceId = '') {
    try {
      audit({
        action,
        ok: ok === true,
        code: String(code || '').slice(0, 40),
        deviceId: String(deviceId || '').slice(0, 64),
        meta,
      });
    } catch {}
  }

  // ── works.json 读写 ─────────────────────────────────────────────────────
  function normalizeDoc(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const groups = [];
    for (const item of Array.isArray(src.groups) ? src.groups : []) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id ?? '').trim();
      if (!GROUP_ID_RE.test(id) || groups.some((group) => group.id === id)) continue;
      const name = oneLine(item.name, WORKS_GROUP_NAME_MAX);
      if (!name) continue;
      if (groups.some((group) => group.name === name)) continue;
      groups.push({ id, name, at: isoOf(item.at, nowMs()) });
      if (groups.length >= WORKS_GROUPS_MAX) break;
    }
    const ids = new Set(groups.map((group) => group.id));
    const items = {};
    const rawItems = src.items && typeof src.items === 'object' && !Array.isArray(src.items) ? src.items : {};
    for (const [key, value] of Object.entries(rawItems)) {
      if (!WORK_ID_RE.test(key) || !value || typeof value !== 'object') continue;
      const assigned = [];
      for (const rawId of Array.isArray(value.groups) ? value.groups : []) {
        const id = String(rawId ?? '').trim();
        if (!ids.has(id) || assigned.includes(id)) continue;
        assigned.push(id);
        if (assigned.length >= WORKS_ITEM_GROUPS_MAX) break;
      }
      const hiddenAt = value.hidden && typeof value.hidden === 'object' ? isoOf(value.hidden.at, nowMs()) : '';
      if (!assigned.length && !hiddenAt) continue;
      items[key] = {
        groups: assigned,
        ...(hiddenAt ? { hidden: { at: hiddenAt } } : {}),
      };
    }
    return { version: 1, groups, items };
  }

  function readDoc() {
    let stat;
    try { stat = fs.lstatSync(worksFile); } catch {
      return { ok: true, exists: false, doc: { version: 1, groups: [], items: {} } };
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > DOC_MAX_BYTES) {
      return fail('WORKS_DATA', '作品分组数据读不出来', '到电脑端检查 data/mobile/works.json；文件不会被自动删除');
    }
    let raw;
    try { raw = JSON.parse(fs.readFileSync(worksFile, 'utf8')); } catch {
      return fail('WORKS_DATA', '作品分组数据不是合法 JSON', '到电脑端检查 data/mobile/works.json；文件不会被自动删除');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail('WORKS_DATA', '作品分组数据格式不对', '到电脑端检查 data/mobile/works.json；文件不会被自动删除');
    }
    return { ok: true, exists: true, doc: normalizeDoc(raw) };
  }

  function pruneBackups() {
    try {
      const names = fs.readdirSync(backupDir)
        .filter((name) => name.startsWith(`${WORKS_BACKUP_PREFIX}-`) && name.endsWith('.json'))
        .map((name) => {
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(path.join(backupDir, name)).mtimeMs; } catch {}
          return { name, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of names.slice(WORKS_BACKUP_KEEP)) {
        try { fs.rmSync(path.join(backupDir, item.name), { force: true }); } catch {}
      }
    } catch {}
  }

  function backupWorksFile() {
    try {
      const stat = fs.lstatSync(worksFile);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return '';
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date(nowMs()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      const name = `${WORKS_BACKUP_PREFIX}-${stamp}-${crypto.randomBytes(3).toString('hex')}.json`;
      fs.copyFileSync(worksFile, path.join(backupDir, name));
      pruneBackups();
      return name;
    } catch {
      return '';
    }
  }

  function writeDoc(doc) {
    const next = normalizeDoc(doc);
    try {
      backupWorksFile();
      writeFileAtomic(worksFile, `${JSON.stringify(next, null, 2)}\n`);
      return { ok: true, doc: next };
    } catch (error) {
      log(`写 works.json 失败：${String(error?.message ?? error).slice(0, 160)}`);
      return fail('WORKS_WRITE', '分组没保存下来', '检查数据目录是否可写、磁盘空间是否足够');
    }
  }

  function validWorkId(value) {
    const id = String(value ?? '').trim();
    return WORK_ID_RE.test(id) ? id : '';
  }

  // ── 读：分组 / 回收站 / 合并 / 状态 ────────────────────────────────────
  function listGroups() {
    const read = readDoc();
    if (!read.ok) return read;
    return { ok: true, groups: read.doc.groups, count: read.doc.groups.length, now: new Date(nowMs()).toISOString() };
  }

  function worksMeta() {
    const map = new Map();
    try {
      const listed = listWorks();
      for (const item of Array.isArray(listed?.items) ? listed.items : []) {
        const id = String(item?.id ?? '');
        if (!id) continue;
        map.set(id, {
          type: ['image', 'video', 'music'].includes(item.type) ? item.type : '',
          title: oneLine(item.title, 80),
          at: String(item.at ?? '').slice(0, 40),
        });
      }
    } catch {}
    return map;
  }

  function trash() {
    const read = readDoc();
    if (!read.ok) return read;
    const meta = worksMeta();
    const rows = [];
    for (const [id, rec] of Object.entries(read.doc.items)) {
      if (!rec.hidden) continue;
      const info = meta.get(id) || { type: '', title: '', at: '' };
      rows.push({ id, type: info.type, title: info.title, at: info.at, hiddenAt: rec.hidden.at });
    }
    rows.sort((a, b) => String(b.hiddenAt).localeCompare(String(a.hiddenAt)) || a.id.localeCompare(b.id));
    return { ok: true, items: rows.slice(0, WORKS_TRASH_MAX), count: rows.length };
  }

  /** 合并进 works.list：主列表排除 hidden；每项加 groups:[id]/hidden:bool；计数重算。 */
  function decorate(listed) {
    const base = listed && typeof listed === 'object' ? listed : { items: [], counts: {} };
    const items = Array.isArray(base.items) ? base.items : [];
    const read = readDoc();
    const map = read.ok ? read.doc.items : {};
    let hiddenCount = 0;
    const decorated = [];
    for (const item of items) {
      const rec = map[String(item?.id ?? '')] || null;
      const hidden = Boolean(rec?.hidden);
      if (hidden) { hiddenCount += 1; continue; }
      decorated.push({
        ...item,
        groups: Array.isArray(rec?.groups) ? rec.groups.slice(0, WORKS_ITEM_GROUPS_MAX) : [],
        hidden: false,
      });
    }
    const counts = { image: 0, video: 0, music: 0, total: decorated.length };
    for (const item of decorated) {
      const type = ['image', 'video', 'music'].includes(item.type) ? item.type : 'image';
      counts[type] += 1;
    }
    return { ...base, items: decorated, counts, hiddenCount };
  }

  function status() {
    const read = readDoc();
    const trashList = read.ok ? trash() : read;
    const groups = read.ok ? read.doc.groups : [];
    return {
      ok: read.ok === true,
      version: 1,
      groupCount: groups.length,
      hiddenCount: trashList.ok ? trashList.count : 0,
      recent: trashList.ok ? trashList.items.slice(0, 5).map(({ id, title, type, at }) => ({ id, title, type, at })) : [],
      ...(read.ok ? {} : { code: read.code, error: read.error, hint: read.hint }),
    };
  }

  // ── 写：分组增删改 / 分配 / 收起 / 还原 / 清空 ─────────────────────────
  function groupName(value) {
    return oneLine(value, WORKS_GROUP_NAME_MAX);
  }

  function createGroup({ name, deviceId = '' } = {}) {
    const wanted = groupName(name);
    if (!wanted) return fail('WORKS_GROUP_INVALID', '分组名不能为空', `1–${WORKS_GROUP_NAME_MAX} 个字`);
    const read = readDoc();
    if (!read.ok) return read;
    if (read.doc.groups.length >= WORKS_GROUPS_MAX) return fail('WORKS_GROUP_LIMIT', `最多 ${WORKS_GROUPS_MAX} 个分组`, '先删掉不用的分组');
    if (read.doc.groups.some((group) => group.name === wanted)) return fail('WORKS_GROUP_DUPLICATE', '已经有同名分组了', '换一个名字');
    const id = `g_${crypto.randomBytes(8).toString('hex')}`;
    const group = { id, name: wanted, at: new Date(nowMs()).toISOString() };
    const written = writeDoc({ ...read.doc, groups: [...read.doc.groups, group] });
    if (!written.ok) return written;
    emitAudit('works-group-create', true, { groupId: id, count: written.doc.groups.length }, '', deviceId);
    return { ok: true, group, groups: written.doc.groups, count: written.doc.groups.length };
  }

  function renameGroup({ id, name, deviceId = '' } = {}) {
    const groupId = String(id ?? '').trim();
    const wanted = groupName(name);
    if (!GROUP_ID_RE.test(groupId)) return fail('WORKS_GROUP_INVALID', '分组 id 不对', '刷新分组列表再试');
    if (!wanted) return fail('WORKS_GROUP_INVALID', '分组名不能为空', `1–${WORKS_GROUP_NAME_MAX} 个字`);
    const read = readDoc();
    if (!read.ok) return read;
    const target = read.doc.groups.find((group) => group.id === groupId);
    if (!target) return fail('WORKS_GROUP_NOT_FOUND', '这个分组不在了', '刷新分组列表再试');
    if (read.doc.groups.some((group) => group.id !== groupId && group.name === wanted)) {
      return fail('WORKS_GROUP_DUPLICATE', '已经有同名分组了', '换一个名字');
    }
    const groups = read.doc.groups.map((group) => (group.id === groupId ? { ...group, name: wanted } : group));
    const written = writeDoc({ ...read.doc, groups });
    if (!written.ok) return written;
    emitAudit('works-group-rename', true, { groupId }, '', deviceId);
    return { ok: true, group: { ...target, name: wanted }, groups, count: groups.length };
  }

  function removeGroup({ id, deviceId = '' } = {}) {
    const groupId = String(id ?? '').trim();
    if (!GROUP_ID_RE.test(groupId)) return fail('WORKS_GROUP_INVALID', '分组 id 不对', '刷新分组列表再试');
    const read = readDoc();
    if (!read.ok) return read;
    if (!read.doc.groups.some((group) => group.id === groupId)) return fail('WORKS_GROUP_NOT_FOUND', '这个分组不在了', '刷新分组列表再试');
    const groups = read.doc.groups.filter((group) => group.id !== groupId);
    const items = {};
    for (const [workId, rec] of Object.entries(read.doc.items)) {
      const kept = rec.groups.filter((entry) => entry !== groupId);
      if (!kept.length && !rec.hidden) continue;
      items[workId] = { ...rec, groups: kept };
    }
    const written = writeDoc({ ...read.doc, groups, items });
    if (!written.ok) return written;
    emitAudit('works-group-remove', true, { groupId }, '', deviceId);
    return { ok: true, groups, count: groups.length };
  }

  function assign({ workId, groups, deviceId = '' } = {}) {
    const id = validWorkId(workId);
    if (!id) return fail('WORKS_WORK_INVALID', '作品 id 不对', '刷新作品页再试');
    if (!Array.isArray(groups)) return fail('WORKS_GROUP_INVALID', '分组列表格式不对', '重新勾选后再保存');
    const read = readDoc();
    if (!read.ok) return read;
    const known = new Set(read.doc.groups.map((group) => group.id));
    const wanted = [];
    for (const raw of groups) {
      const groupId = String(raw ?? '').trim();
      if (!known.has(groupId)) return fail('WORKS_GROUP_NOT_FOUND', '有一个分组不在了', '刷新分组列表再试');
      if (!wanted.includes(groupId)) wanted.push(groupId);
      if (wanted.length > WORKS_ITEM_GROUPS_MAX) return fail('WORKS_GROUP_LIMIT', `一件作品最多 ${WORKS_ITEM_GROUPS_MAX} 个分组`, '少选几个');
    }
    const previous = read.doc.items[id] || { groups: [] };
    const rec = { groups: wanted, ...(previous.hidden ? { hidden: previous.hidden } : {}) };
    const items = { ...read.doc.items };
    if (!wanted.length && !rec.hidden) delete items[id];
    else items[id] = rec;
    const written = writeDoc({ ...read.doc, items });
    if (!written.ok) return written;
    emitAudit('works-assign', true, { workId: id, count: wanted.length }, '', deviceId);
    return { ok: true, workId: id, groups: wanted };
  }

  function hide({ workId, deviceId = '' } = {}) {
    const id = validWorkId(workId);
    if (!id) return fail('WORKS_WORK_INVALID', '作品 id 不对', '刷新作品页再试');
    const read = readDoc();
    if (!read.ok) return read;
    const previous = read.doc.items[id] || { groups: [] };
    const items = {
      ...read.doc.items,
      [id]: { groups: previous.groups.slice(0, WORKS_ITEM_GROUPS_MAX), hidden: { at: new Date(nowMs()).toISOString() } },
    };
    const written = writeDoc({ ...read.doc, items });
    if (!written.ok) return written;
    emitAudit('works-hide', true, { workId: id }, '', deviceId);
    return { ok: true, workId: id, hidden: true };
  }

  function restore({ workId, deviceId = '' } = {}) {
    const id = validWorkId(workId);
    if (!id) return fail('WORKS_WORK_INVALID', '作品 id 不对', '刷新回收站再试');
    const read = readDoc();
    if (!read.ok) return read;
    const rec = read.doc.items[id];
    if (!rec || !rec.hidden) return fail('WORKS_GROUP_NOT_FOUND', '这件作品不在回收站里', '刷新回收站再试');
    const items = { ...read.doc.items };
    if (!rec.groups.length) delete items[id];
    else items[id] = { groups: rec.groups };
    const written = writeDoc({ ...read.doc, items });
    if (!written.ok) return written;
    emitAudit('works-restore', true, { workId: id }, '', deviceId);
    return { ok: true, workId: id };
  }

  function restoreAll({ deviceId = '' } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    let restored = 0;
    const items = {};
    for (const [workId, rec] of Object.entries(read.doc.items)) {
      if (rec.hidden) {
        restored += 1;
        if (rec.groups.length) items[workId] = { groups: rec.groups };
      } else {
        items[workId] = rec;
      }
    }
    if (!restored) return { ok: true, restored: 0 };
    const written = writeDoc({ ...read.doc, items });
    if (!written.ok) return written;
    emitAudit('works-restore-all', true, { count: restored }, '', deviceId);
    return { ok: true, restored };
  }

  function clearTrash({ confirm = false, deviceId = '' } = {}) {
    if (confirm !== true) return fail('WORKS_CONFIRM_REQUIRED', '这是危险动作，需要再确认一次', '再点一次清空');
    const read = readDoc();
    if (!read.ok) return read;
    let removed = 0;
    const items = {};
    for (const [workId, rec] of Object.entries(read.doc.items)) {
      if (rec.hidden) { removed += 1; continue; }
      items[workId] = rec;
    }
    if (!removed) return { ok: true, removed: 0 };
    const written = writeDoc({ ...read.doc, items });
    if (!written.ok) return written;
    emitAudit('works-clear', true, { count: removed }, '', deviceId);
    return { ok: true, removed };
  }

  // ── 手机加密信封动作 ───────────────────────────────────────────────────
  function mobileAction({ action = '', payload = {}, session = null } = {}) {
    const name = String(action ?? '');
    const deviceId = String(session?.deviceId ?? '');
    const ALLOWED = ['works.groups', 'works.assign', 'works.hide', 'works.restore', 'works.restore-all', 'works.clear', 'works.trash'];
    if (!ALLOWED.includes(name)) return fail('WORKS_ACTION', `不认识的作品动作：${name || '（空）'}`, '');
    if (name === 'works.groups') {
      const op = String(payload?.op ?? 'list');
      if (op === 'list') {
        const result = listGroups();
        if (!result.ok) return result;
        return { ok: true, payload: { action: 'works.groups', groups: result.groups, count: result.count } };
      }
      let result;
      if (op === 'create') result = createGroup({ name: payload?.name, deviceId });
      else if (op === 'rename') result = renameGroup({ id: payload?.groupId, name: payload?.name, deviceId });
      else if (op === 'remove') result = removeGroup({ id: payload?.groupId, deviceId });
      else return fail('WORKS_ACTION', `不认识的 groups 操作：${op}`, '');
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'works.groups', groups: result.groups, count: result.count, group: result.group ?? null } };
    }
    if (name === 'works.assign') {
      const result = assign({ workId: payload?.workId, groups: payload?.groups, deviceId });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'works.result', workId: result.workId, groups: result.groups } };
    }
    if (name === 'works.hide') {
      const result = hide({ workId: payload?.workId, deviceId });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'works.result', workId: result.workId, hidden: true } };
    }
    if (name === 'works.restore') {
      const result = restore({ workId: payload?.workId, deviceId });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'works.result', workId: result.workId, hidden: false } };
    }
    if (name === 'works.restore-all') {
      const result = restoreAll({ deviceId });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'works.result', restored: result.restored } };
    }
    if (name === 'works.clear') {
      if (payload?.confirm !== true) return fail('WORKS_CONFIRM_REQUIRED', '这是危险动作，需要再确认一次', '再点一次清空');
      const result = clearTrash({ confirm: true, deviceId });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'works.result', removed: result.removed } };
    }
    const result = trash();
    if (!result.ok) return result;
    return { ok: true, payload: { action: 'works.trash', items: result.items, count: result.count } };
  }

  return {
    listGroups, createGroup, renameGroup, removeGroup, assign, hide, restore, restoreAll,
    clearTrash, trash, decorate, status, mobileAction,
  };
}
