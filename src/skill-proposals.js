/**
 * @file src/skill-proposals.js
 * @role 工作/子系统提议新技巧或运行权限；只有主人能确认
 * @exports skillProposalsPath, readSkillProposals, proposeSkill, listPendingSkillProposals,
 *          resolveSkillProposal
 * @depends ./skills.js, ./config-lock.js
 * @note 提议只是队列；批准后才写 skills/index.json / 程序权限。正文/代码仍要过调用方的 guard。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  readSkillsIndex, writeSkillsIndex, saveSkill, sanitizeSkillId,
  normalizeSkillPermissionLevel, readSkill,
} from './skills.js';

const MAX_BODY = 16 * 1024;
const MAX_PENDING = 50;

export function skillProposalsPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'skills', 'proposals.json');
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

function safeText(value, max) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

function normalize(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const entries = (Array.isArray(src.entries) ? src.entries : []).map((item) => ({
    id: String(item?.id ?? '').slice(0, 40),
    action: item?.action === 'grant' ? 'grant' : 'create',
    skillId: sanitizeSkillId(item?.skillId),
    title: safeText(item?.title, 60),
    summary: safeText(item?.summary, 160),
    body: safeText(item?.body, MAX_BODY),
    code: safeText(item?.code, MAX_BODY),
    scope: safeText(item?.scope, 20),
    permissions: normalizeSkillPermissionLevel(item?.permissions),
    inputExample: safeText(item?.inputExample, 4096),
    proposedBy: safeText(item?.proposedBy, 20) || 'work',
    note: safeText(item?.note, 300),
    status: ['pending', 'approved', 'rejected'].includes(item?.status) ? item.status : 'pending',
    createdAt: safeText(item?.createdAt, 40),
    resolvedAt: safeText(item?.resolvedAt, 40),
    resolvedBy: safeText(item?.resolvedBy, 20),
  })).filter((item) => item.id && item.skillId);
  return { version: 1, updatedAt: safeText(src.updatedAt, 40), entries };
}

export function readSkillProposals(characterDir) {
  return normalize(readJson(skillProposalsPath(characterDir), null));
}

function writeProposals(characterDir, data) {
  atomicWrite(skillProposalsPath(characterDir), `${JSON.stringify(data, null, 2)}\n`);
}

export function listPendingSkillProposals(characterDir) {
  return readSkillProposals(characterDir).entries.filter((item) => item.status === 'pending');
}

export function proposeSkill(characterDir, payload = {}, { proposedBy = 'work', note = '' } = {}) {
  if (!characterDir) return { ok: false, code: 'SKILL_NO_CHARACTER', error: '还没有当前角色' };
  const action = payload.action === 'grant' ? 'grant' : 'create';
  const skillId = sanitizeSkillId(payload.skillId || payload.id || payload.title);
  if (action === 'grant') {
    const skill = readSkill(characterDir, skillId, { count: false });
    if (!skill) return { ok: false, code: 'SKILL_NOT_FOUND', error: '要授权的技巧不存在' };
    if (!skill.program) return { ok: false, code: 'SKILL_NOT_PROGRAM', error: '这条技巧没有程序层' };
  }
  const data = readSkillProposals(characterDir);
  const pending = data.entries.filter((item) => item.status === 'pending');
  if (pending.length >= MAX_PENDING) return { ok: false, code: 'SKILL_PROPOSAL_LIMIT', error: '待确认提议太多，先处理旧的' };
  const id = `sp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const item = {
    id,
    action,
    skillId,
    title: safeText(payload.title, 60),
    summary: safeText(payload.summary, 160),
    body: safeText(payload.body, MAX_BODY),
    code: safeText(payload.code, MAX_BODY),
    scope: safeText(payload.scope, 20),
    permissions: normalizeSkillPermissionLevel(payload.permissions ?? 1),
    inputExample: safeText(payload.inputExample, 4096),
    proposedBy: safeText(proposedBy, 20) || 'work',
    note: safeText(note, 300),
    status: 'pending',
    createdAt: new Date().toISOString(),
    resolvedAt: '',
    resolvedBy: '',
  };
  data.entries.push(item);
  data.updatedAt = item.createdAt;
  writeProposals(characterDir, data);
  return { ok: true, proposal: item };
}

/** 只有宿主 UI/主人调用；批准后写技巧或改权限。 */
export function resolveSkillProposal(characterDir, id, decision, { by = 'owner', note = '' } = {}) {
  const data = readSkillProposals(characterDir);
  const item = data.entries.find((entry) => entry.id === String(id ?? '').trim());
  if (!item) return { ok: false, code: 'SKILL_PROPOSAL_NOT_FOUND', error: '提议不存在' };
  if (item.status !== 'pending') return { ok: false, code: 'SKILL_PROPOSAL_DONE', error: '这条提议已经处理过' };
  const approved = decision === 'approve';
  if (approved) {
    if (item.action === 'grant') {
      const index = readSkillsIndex(characterDir);
      const entry = index.entries.find((row) => row.id === item.skillId);
      if (!entry || !entry.program) return { ok: false, code: 'SKILL_NOT_FOUND', error: '要授权的技巧不存在' };
      entry.permissions = item.permissions;
      entry.enabled = item.permissions >= 1;
      entry.updatedAt = new Date().toISOString();
      writeSkillsIndex(characterDir, index);
      const metaFile = path.join(characterDir, 'skills', item.skillId, 'skill.json');
      try {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        meta.permissions = entry.permissions;
        meta.enabled = entry.enabled;
        meta.updatedAt = entry.updatedAt;
        atomicWrite(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
      } catch {}
    } else {
      const result = saveSkill(characterDir, {
        id: item.skillId,
        title: item.title || item.skillId,
        summary: item.summary,
        body: item.body,
        code: item.code,
        scope: item.scope || 'global',
        permissions: item.permissions,
        inputExample: item.inputExample,
        source: 'owner',
        enabled: false,
      }, Date.now());
      if (result?.ok === false) return result;
    }
  }
  item.status = approved ? 'approved' : 'rejected';
  item.resolvedAt = new Date().toISOString();
  item.resolvedBy = safeText(by, 20) || 'owner';
  if (note) item.note = safeText(`${item.note}\n${note}`, 300);
  data.updatedAt = item.resolvedAt;
  writeProposals(characterDir, data);
  return { ok: true, proposal: item };
}
