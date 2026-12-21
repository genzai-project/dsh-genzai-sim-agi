/**
 * @file src/skills.js
 * @role 技巧库 v4：索引 / 书号 / 读者名单 / 标签 / 归档 / 索引渲染（角色包内 `skills/`）
 * @exports SKILLS_VERSION, SKILL_KINDS, SKILL_PERMISSION_LEVELS, DEFAULT_SKILL_IDS,
 *          SKILL_SCOPES, SKILL_SCOPE_LABELS, SKILL_READERS, SKILL_READER_LABELS,
 *          skillsPaths, emptySkillsIndex, normalizeSkillsIndex, readSkillsIndex, rebuildSkillsIndex,
 *          writeSkillsIndex, listSkills, findSkillEntry, readSkill, saveSkill, archiveSkill,
 *          setSkillReaders, bumpSkillUse, renderSkillsIndex, visibleSkillEntries, skillStats, sanitizeSkillId
 * @depends node:fs, node:path, ./skill-permissions.js, ./skill-tags.js, ./skill-numbers.js,
 *          ./skill-shelves.js, ./skill-search.js, ./skill-sanitize.js
 * @note 技巧是「从经历总结出的行动指南」，不是一次性事实。索引只注入标题+一句话，正文按需读取。
 *       v4 起每条有稳定书号 `no`、读者名单 `readers`、标签 `tags`；书号在 numbers.json，正文原样。
 *       路径必须落在角色包的 skills/ 下；id 只允许 [a-z0-9_-]，禁止 `..`。
 * @ai 改这个文件前：① 正文与索引分开存；② 删除只移到 _archive，不真删；③ 书号绝不复用；
 *     ④ 所有写入先 sanitize，再原子写；⑤ 不要把用户技巧写进项目仓库目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  SKILL_READERS, SKILL_READER_LABELS, LEGACY_SCOPE_LABELS, ALL_SKILL_READERS,
  normalizeReaders, scopeSummary, canReadSkill,
} from './skill-permissions.js';
import { normalizeTags, applyLockedTags } from './skill-tags.js';
import {
  readSkillNumbers, writeSkillNumbers, assignSkillNumbers, formatSkillNo, parseSkillNo, emptySkillNumbers,
} from './skill-numbers.js';
import { readSkillShelves, writeSkillShelves, pruneShelves } from './skill-shelves.js';
import { matchesSkillText } from './skill-search.js';
import { normalizeSkillAppManifest } from './skill-app.js';
// P76-S7（R22）：保存前敏感串校验（失败即抛 SkillSensitivityError，不写盘）+ 索引/正文读侧脱敏。
import { assertSkillPayloadSafe, redactSkillText, findSkillSensitivity } from './skill-sanitize.js';

export const SKILLS_VERSION = 4;
export const SKILL_KINDS = Object.freeze(['text', 'program', 'both']);
export const SKILL_PERMISSION_LEVELS = Object.freeze([
  { level: 0, id: 'off', label: '禁用' },
  { level: 1, id: 'pure', label: '纯计算（只处理传入 JSON）' },
  { level: 2, id: 'files', label: '读工作区（预留，暂未放开）' },
  { level: 3, id: 'network', label: '联网/执行（预留，暂未放开）' },
]);
export const DEFAULT_SKILL_IDS = Object.freeze({ text: 'proactive-owner', program: 'proactive-owner-check' });
/** 旧 scope（迁移/兼容展示用）；新权限只看 readers。 */
export const SKILL_SCOPES = Object.freeze(['global', 'qq-group', 'qq-private', 'bili', 'pet']);
export const SKILL_SCOPE_LABELS = Object.freeze({
  global: '通用',
  'qq-group': 'QQ 群聊',
  'qq-private': 'QQ 私聊',
  bili: 'B站',
  pet: '桌宠',
  custom: '自定义',
});
export { SKILL_READERS, SKILL_READER_LABELS };

const MAX_BODY = 16 * 1024;
const MAX_CODE = 16 * 1024;
const DEFAULT_SEED_MARKER = '.defaults-v1';
const DEFAULT_TEXT_BODY = `## 什么时候考虑主动
- 只在和主人的私聊里主动；群聊不主动找主人。
- 有进行中的规划、最近没有聊天、或者你刚醒来时，先看规划，不要为了“执行”硬发。
- 主人正在忙、刚说过不想聊、安静时段、额度不够时，不主动。

## 怎么开口
- 先接最近的话题或规划里的事，不要凭空编经历。
- 一次只说一件事；有具体由头（刚看到/刚想到/规划到点）再开口。
- 对方冷淡或没回，就停；不追问、不刷屏、不情绪绑架。

## 被拒绝时
- 接受“现在不想聊”，把这次记为已尝试，换个时间再说；不要连续试探。

## 和程序技巧的关系
- 需要量化判断时，用 home_skill(run, proactive-owner-check)，把当前规划和上下文传进去。
- 程序只返回建议，不发送；发不发仍由你决定。`;
const DEFAULT_PROGRAM_CODE = `module.exports = async function run(input) {
  const plans = Array.isArray(input && input.plans) ? input.plans : [];
  const now = Number(input && input.now) || Date.now();
  const active = plans.filter((p) => p && (p.status === 'open' || p.status === 'doing'));
  if (!active.length) return { action: 'wait', reason: '没有进行中的规划' };
  const sorted = active.slice().sort((a, b) => (Number(b.importance) || 0) - (Number(a.importance) || 0));
  const top = sorted[0];
  const context = (input && input.context) || {};
  if (context.quiet) return { action: 'wait', reason: '安静时段' };
  if (context.busy) return { action: 'wait', reason: '主人正在忙' };
  const due = top.alarmAt ? Date.parse(top.alarmAt) : NaN;
  if (Number.isFinite(due) && due > now) return { action: 'wait', reason: '闹钟还没到', planId: top.id };
  return {
    action: 'consider',
    planId: top.id,
    planText: String(top.text || '').slice(0, 120),
    reason: '有进行中的规划，且没有明显打扰信号',
    openingHint: '先接最近的话题或规划本身，不要复述规划原文',
  };
};`;
const MAX_INPUT_EXAMPLE = 4 * 1024;
const MAX_TITLE = 60;
const MAX_SUMMARY = 160;
/** P58-R6：一句「什么时候用」，注入时优先带它；可空。 */
const MAX_WHEN = 40;
const MAX_TAGS = 8;

const CREATORS = new Set(['owner', 'main', 'qq', 'bili', 'work', 'paint', 'pet', 'system', 'model']);

export function skillsPaths(characterDir) {
  const dir = path.join(String(characterDir || ''), 'skills');
  return {
    dir,
    index: path.join(dir, 'index.json'),
    indexMd: path.join(dir, 'INDEX.md'),
    archive: path.join(dir, '_archive'),
    numbers: path.join(dir, 'numbers.json'),
    shelves: path.join(dir, 'shelves.json'),
    meta: path.join(dir, 'meta.json'),
    requestSeen: path.join(dir, 'request-seen.json'),
    reports: path.join(dir, 'reports.json'),
  };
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

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
}

function safeText(value, max) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

function clampInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function normalizeSkillPermissionLevel(value) {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(3, Math.round(raw)));
}

export function sanitizeSkillId(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  const ascii = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return ascii || `skill-${Date.now().toString(36)}`;
}

function legacyKindOf(item) {
  const kind = String(item?.kind ?? '');
  const hasText = item?.text === true || kind === 'text' || kind === 'both' || String(item?.path ?? '').endsWith('.md');
  const hasProgram = item?.program === true || kind === 'program' || kind === 'both' || String(item?.runtime ?? '') === 'js';
  if (hasText && hasProgram) return 'both';
  if (hasProgram) return 'program';
  return 'text';
}

function kindOf(text, program) {
  if (text && program) return 'both';
  return program ? 'program' : 'text';
}

function creatorOf(item, source) {
  const id = String(item?.createdBy ?? '').trim();
  if (CREATORS.has(id)) return id;
  return source === 'model' ? 'model' : 'owner';
}

function normalizeApp(raw) {
  return normalizeSkillAppManifest(raw);
}

export function emptySkillsIndex(now = Date.now()) {
  return {
    version: SKILLS_VERSION,
    updatedAt: new Date(Number(now) || Date.now()).toISOString(),
    nextNo: 1,
    entries: [],
  };
}

function normalizeEntry(item, now, baseStamp) {
  if (!item || typeof item !== 'object') return null;
  const id = sanitizeSkillId(item.id);
  // P76-S7（R22）：旧数据/索引里已有的明显敏感串在读出与写入索引前都脱敏（不删除旧正文文件，只不泄露）。
  const title = redactSkillText(safeText(item.title, MAX_TITLE)) || id;
  const kind = legacyKindOf(item);
  const text = kind !== 'program';
  const program = kind !== 'text';
  const permissions = program ? normalizeSkillPermissionLevel(item.permissions ?? (item.enabled === true ? 1 : 0)) : 0;
  const source = item.source === 'model' ? 'model' : 'owner';
  const readers = normalizeReaders(item.readers, item.scope);
  const app = normalizeApp(item.app);
  const entry = {
    no: Math.max(0, Math.round(Number(item.no) || 0)),
    id,
    title,
    summary: redactSkillText(safeText(item.summary, MAX_SUMMARY)),
    whenToUse: redactSkillText(safeText(item.whenToUse, MAX_WHEN)),
    tags: normalizeTags(item.tags).map((tag) => redactSkillText(tag)),
    readers,
    scope: scopeSummary(readers),
    kind,
    text,
    program,
    runtime: program ? 'js' : '',
    path: text ? `skills/${id}.md` : `skills/${id}/main.js`,
    enabled: program ? item.enabled === true && permissions >= 1 : false,
    permissions,
    inputExample: program ? safeText(item.inputExample, MAX_INPUT_EXAMPLE) : '',
    source,
    createdBy: creatorOf(item, source),
    approvedBy: safeText(item.approvedBy, 20),
    approvedAt: safeText(item.approvedAt, 40),
    createdAt: safeText(item.createdAt, 40) || baseStamp,
    updatedAt: safeText(item.updatedAt, 40) || baseStamp,
    useCount: Math.max(0, Math.round(Number(item.useCount) || 0)),
    lastUsedAt: safeText(item.lastUsedAt, 40),
    app,
  };
  entry.tags = applyLockedTags(entry.tags, entry.tags, entry);
  return entry;
}

export function normalizeSkillsIndex(raw, { now = Date.now() } = {}) {
  const base = emptySkillsIndex(now);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const stamp = base.updatedAt;
  const seen = new Set();
  const entries = [];
  for (const item of Array.isArray(raw.entries) ? raw.entries : []) {
    const entry = normalizeEntry(item, now, stamp);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  const maxNo = entries.reduce((max, entry) => Math.max(max, entry.no), 0);
  return {
    version: SKILLS_VERSION,
    updatedAt: safeText(raw.updatedAt, 40) || stamp,
    nextNo: Math.max(1, clampInt(raw.nextNo, 1, 1, 999999), maxNo + 1),
    entries,
  };
}

/** 持久元数据：索引丢了也能恢复书号/读者/标签/来源。 */
export function readSkillMeta(characterDir) {
  const paths = skillsPaths(characterDir);
  const raw = readJson(paths.meta, null);
  const entries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw.entries : {};
  return { version: 1, entries };
}

function writeSkillMeta(characterDir, index) {
  const paths = skillsPaths(characterDir);
  const entries = {};
  for (const entry of index.entries) {
    entries[entry.id] = {
      no: entry.no,
      whenToUse: entry.whenToUse,
      readers: entry.readers,
      tags: entry.tags,
      createdBy: entry.createdBy,
      approvedBy: entry.approvedBy,
      approvedAt: entry.approvedAt,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      source: entry.source,
      app: entry.app,
    };
  }
  writeJson(paths.meta, { version: 1, updatedAt: new Date().toISOString(), entries });
}

function renderIndexMd(index) {
  const lines = ['# 技巧索引', '', `> 更新：${index.updatedAt} · ${index.entries.length} 条`, ''];
  const sorted = index.entries.slice().sort((a, b) => (a.no || 0) - (b.no || 0));
  for (const item of sorted) {
    const tags = item.tags.length ? ` #${item.tags.join(' #')}` : '';
    const kind = item.text && item.program ? ' [文本+程序]' : item.program ? ' [程序]' : ' [文本]';
    const layer = item.program ? (item.enabled ? ' [可运行]' : ' [草稿]') : '';
    lines.push(`- ${formatSkillNo(item.no)} [${SKILL_SCOPE_LABELS[item.scope] || item.scope}]${kind}${layer} **${item.title}** — ${item.summary}${tags}`);
  }
  lines.push('');
  return lines.join('\n');
}


export function readSkillsIndex(characterDir) {
  const paths = skillsPaths(characterDir);
  const now = Date.now();
  const numbers = readSkillNumbers(paths.dir);
  const raw = readJson(paths.index, null);
  let index = raw ? normalizeSkillsIndex(raw, { now }) : rebuildSkillsIndex(characterDir);
  let changed = !raw || Number(raw.version) < SKILLS_VERSION;
  // P76-S7（R22）：旧索引元数据里若已有明显敏感串，读出时已脱敏；这里把"需要清理"也算作变更，
  // 让重建的 index.json / INDEX.md / meta.json 不再保留旧的敏感标题/摘要（旧正文 .md 不删，读侧继续脱敏）。
  if (raw && Array.isArray(raw.entries)) {
    const rawDirty = raw.entries.some((item) => [item?.title, item?.summary, item?.whenToUse, ...(Array.isArray(item?.tags) ? item.tags : [])]
      .some((value) => typeof value === 'string' && findSkillSensitivity(value).length > 0));
    if (rawDirty) changed = true;
  }
  const assigned = assignSkillNumbers(index.entries, numbers);
  index.entries = assigned.entries;
  index.nextNo = assigned.store.nextNo;
  if (assigned.changed) changed = true;
  if (changed) {
    try { index = writeSkillsIndex(characterDir, index); } catch {}
  }
  return index;
}

export function writeSkillsIndex(characterDir, index) {
  const paths = skillsPaths(characterDir);
  const normalized = normalizeSkillsIndex(index);
  const assigned = assignSkillNumbers(normalized.entries, readSkillNumbers(paths.dir));
  normalized.entries = assigned.entries;
  normalized.nextNo = assigned.store.nextNo;
  writeJson(paths.index, normalized);
  atomicWrite(paths.indexMd, renderIndexMd(normalized));
  writeSkillNumbers(paths.dir, assigned.store);
  writeSkillMeta(characterDir, normalized);
  try {
    const pruned = pruneShelves(readSkillShelves(paths.dir), normalized.entries.map((entry) => entry.no));
    if (pruned.changed) writeSkillShelves(paths.dir, pruned.data);
  } catch {}
  return normalized;
}

/** 索引丢了但正文还在：按 `# 标题` / `> 摘要` + meta.json 重建。 */
export function rebuildSkillsIndex(characterDir) {
  const paths = skillsPaths(characterDir);
  const meta = readSkillMeta(characterDir).entries;
  const byId = new Map();
  const upsert = (entry) => {
    const prev = byId.get(entry.id);
    byId.set(entry.id, prev ? {
      ...prev,
      ...entry,
      text: prev.text === true || entry.text === true,
      program: prev.program === true || entry.program === true,
      permissions: Math.max(Number(prev.permissions) || 0, Number(entry.permissions) || 0),
      createdAt: prev.createdAt || entry.createdAt,
      useCount: Math.max(prev.useCount || 0, entry.useCount || 0),
    } : entry);
  };
  let names = [];
  try {
    names = fs.readdirSync(paths.dir).filter((name) => name.endsWith('.md') && name !== 'INDEX.md' && !name.startsWith('.'));
  } catch {}
  for (const name of names) {
    const id = sanitizeSkillId(name.replace(/\.md$/, ''));
    let body = '';
    try { body = fs.readFileSync(path.join(paths.dir, name), 'utf8'); } catch { continue; }
    const title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() || id;
    const summary = /^>\s*(.+)$/m.exec(body)?.[1]?.trim() || '';
    const old = meta[id] || {};
    const readers = normalizeReaders(old.readers, old.readers === undefined ? 'global' : undefined);
    upsert({
      no: Number(old.no) || 0, id, title: safeText(title, MAX_TITLE), summary: safeText(summary, MAX_SUMMARY),
      whenToUse: safeText(old.whenToUse, MAX_WHEN),
      tags: normalizeTags(old.tags), readers, scope: scopeSummary(readers),
      kind: 'text', text: true, program: false, runtime: '', path: `skills/${id}.md`,
      enabled: false, permissions: 0, inputExample: '', source: old.source === 'model' ? 'model' : 'owner',
      createdBy: creatorOf(old, old.source), approvedBy: old.approvedBy, approvedAt: old.approvedAt,
      createdAt: old.createdAt || '', updatedAt: old.updatedAt || '', useCount: 0, lastUsedAt: '', app: old.app || null,
    });
  }
  let dirs = [];
  try {
    dirs = fs.readdirSync(paths.dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== '_archive');
  } catch {}
  for (const item of dirs) {
    const id = sanitizeSkillId(item.name);
    const rawMeta = readJson(path.join(paths.dir, item.name, 'skill.json'), null);
    if (!rawMeta || !fs.existsSync(path.join(paths.dir, item.name, 'main.js'))) continue;
    const old = meta[id] || {};
    const readers = normalizeReaders(old.readers, old.readers === undefined ? rawMeta.scope : undefined);
    const permissions = normalizeSkillPermissionLevel(rawMeta.permissions ?? (rawMeta.enabled === true ? 1 : 0));
    upsert({
      no: Number(old.no) || Number(rawMeta.no) || 0,
      id,
      title: safeText(rawMeta.title, MAX_TITLE) || id,
      summary: safeText(rawMeta.summary, MAX_SUMMARY),
      whenToUse: safeText(old.whenToUse ?? rawMeta.whenToUse, MAX_WHEN),
      tags: normalizeTags(old.tags ?? rawMeta.tags),
      readers,
      scope: scopeSummary(readers),
      kind: 'program', text: false, program: true, runtime: 'js', path: `skills/${id}/main.js`,
      enabled: rawMeta.enabled === true && permissions >= 1, permissions,
      inputExample: safeText(rawMeta.inputExample, MAX_INPUT_EXAMPLE),
      source: rawMeta.source === 'model' ? 'model' : 'owner',
      createdBy: creatorOf({ ...rawMeta, createdBy: old.createdBy || rawMeta.createdBy }, rawMeta.source),
      approvedBy: old.approvedBy || rawMeta.approvedBy,
      approvedAt: old.approvedAt || rawMeta.approvedAt,
      createdAt: safeText(rawMeta.createdAt, 40) || old.createdAt || '',
      updatedAt: safeText(rawMeta.updatedAt, 40) || old.updatedAt || '',
      useCount: Math.max(0, Math.round(Number(rawMeta.useCount) || 0)),
      lastUsedAt: old.lastUsedAt || '',
      app: old.app || normalizeApp(rawMeta.app),
    });
  }
  const entries = [...byId.values()].map((item) => ({
    ...item,
    kind: kindOf(item.text, item.program),
    enabled: item.program ? item.enabled === true && item.permissions >= 1 : false,
  }));
  const index = normalizeSkillsIndex({ version: SKILLS_VERSION, updatedAt: new Date().toISOString(), entries });
  if (entries.length) return writeSkillsIndex(characterDir, index);
  return index;
}

export function findSkillEntry(index, ref) {
  const value = String(ref ?? '').trim();
  if (!value) return null;
  const no = parseSkillNo(value);
  if (no > 0) {
    const byNo = index.entries.find((entry) => entry.no === no);
    if (byNo) return byNo;
  }
  const id = sanitizeSkillId(value);
  return index.entries.find((entry) => entry.id === id) || null;
}

export function listSkills(characterDir, { scope = '', q = '' } = {}) {
  const index = readSkillsIndex(characterDir);
  return index.entries
    .filter((item) => !scope || canReadSkill(item, scope))
    .filter((item) => matchesSkillText(item, q))
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

export function readSkill(characterDir, ref, { count = false } = {}) {
  const index = readSkillsIndex(characterDir);
  const entry = findSkillEntry(index, ref);
  if (!entry) return null;
  let body = '';
  let code = '';
  if (entry.text) {
    try { body = redactSkillText(fs.readFileSync(path.join(characterDir, 'skills', `${entry.id}.md`), 'utf8')); } catch {}
  }
  if (entry.program) {
    try { code = redactSkillText(fs.readFileSync(path.join(characterDir, 'skills', entry.id, 'main.js'), 'utf8')); } catch {}
  }
  if (!body && !code) return null;
  if (count) {
    const bumped = bumpSkillUse(characterDir, entry.id);
    if (bumped) entry.useCount = bumped.useCount;
  }
  return { ...entry, text: entry.text === true || Boolean(body), program: entry.program === true || Boolean(code), body, code };
}

/** 只 +1 使用次数，不改 updatedAt（排序不再随读跳动）。 */
export function bumpSkillUse(characterDir, ref) {
  const index = readSkillsIndex(characterDir);
  const entry = findSkillEntry(index, ref);
  if (!entry) return null;
  entry.useCount = Math.max(0, Number(entry.useCount) || 0) + 1;
  entry.lastUsedAt = new Date().toISOString();
  const written = writeSkillsIndex(characterDir, index);
  return written.entries.find((item) => item.id === entry.id) || entry;
}

export function saveSkill(characterDir, payload = {}, now = Date.now()) {
  // P76-S7（R22）：先做保存前敏感串校验（纯函数，fail-closed）；命中即抛 SKILL_SENSITIVE，下面任何文件都不写。
  assertSkillPayloadSafe(payload);
  const paths = skillsPaths(characterDir);
  const index = readSkillsIndex(characterDir);
  const id = sanitizeSkillId(payload.id || payload.title);
  const existing = index.entries.find((item) => item.id === id);
  const existingSkill = existing ? readSkill(characterDir, id, { count: false }) : null;
  const stamp = new Date(Number(now) || Date.now()).toISOString();
  const has = (key) => Object.prototype.hasOwnProperty.call(payload, key);
  const kind = String(payload.kind ?? '');
  const hasTextField = has('body') || payload.text === true || kind === 'text' || kind === 'both';
  const hasProgramField = has('code') || payload.program === true || kind === 'program' || kind === 'both';

  let text = existing?.text === true;
  let program = existing?.program === true;
  if (hasTextField) text = payload.text !== false && payload.body !== '' && kind !== 'program';
  if (hasProgramField) program = payload.program !== false && payload.code !== '' && kind !== 'text';
  if (!existing && !hasTextField && !hasProgramField) throw new Error('技巧至少要有一层：正文或程序');
  if (!text && !program) throw new Error('技巧至少要有一层：正文或程序');

  const title = safeText(payload.title, MAX_TITLE) || existing?.title || id;
  const summary = has('summary') ? safeText(payload.summary, MAX_SUMMARY) : (existing?.summary ?? '');
  const whenToUse = has('whenToUse') ? safeText(payload.whenToUse, MAX_WHEN) : (existing?.whenToUse ?? '');
  const textBody = has('body') ? safeText(payload.body, MAX_BODY) : String(existingSkill?.body ?? '').trim();
  const code = has('code') ? safeText(payload.code, MAX_CODE) : String(existingSkill?.code ?? '').trim();
  if (text && !textBody) throw new Error('文本层的正文不能为空');
  if (program && !code) throw new Error('程序层的代码不能为空');

  const readers = has('readers')
    ? normalizeReaders(payload.readers)
    : has('scope')
      ? normalizeReaders(undefined, payload.scope)
      : (existing?.readers ?? []);
  const permissions = program
    ? normalizeSkillPermissionLevel(payload.permissions ?? existing?.permissions ?? (payload.enabled === true ? 1 : 0))
    : 0;
  const source = payload.source === 'model'
    ? 'model'
    : payload.source === 'owner'
      ? 'owner'
      : (existing?.source === 'model' ? 'model' : 'owner');
  const approvedBy = safeText(payload.approvedBy ?? existing?.approvedBy, 20);
  // 主人可直接启用；主循环批准也能启用（P27）；其他来源只能落草稿。
  const enabled = program && payload.enabled === true && permissions >= 1 && (source === 'owner' || approvedBy === 'main');
  const inputExample = program ? safeText(payload.inputExample ?? existing?.inputExample, MAX_INPUT_EXAMPLE) : '';
  const tags = applyLockedTags(
    has('tags') ? payload.tags : (existing?.tags ?? []),
    existing?.tags ?? [],
    { id, readers, scope: scopeSummary(readers) },
  );
  const no = existing?.no || index.nextNo;
  const createdBy = creatorOf(payload.createdBy ? { createdBy: payload.createdBy } : existing, source);
  const approvedAt = safeText(payload.approvedAt ?? existing?.approvedAt, 40);
  const createdAt = existing?.createdAt || stamp;
  const updatedAt = stamp;
  const app = payload.app !== undefined ? normalizeApp(payload.app) : (existing?.app ?? null);

  const stampSuffix = stamp.replace(/[:.]/g, '-');
  const archiveOld = (file, suffix = '') => {
    try {
      if (!fs.existsSync(file)) return;
      fs.mkdirSync(paths.archive, { recursive: true });
      fs.renameSync(file, path.join(paths.archive, `${id}${suffix}-${stampSuffix}`));
    } catch {}
  };

  if (text) {
    const md = `# ${title}\n${summary ? `> ${summary}\n` : ''}\n${textBody}\n`;
    atomicWrite(path.join(paths.dir, `${id}.md`), md);
  } else if (existing?.text) {
    archiveOld(path.join(paths.dir, `${id}.md`), '-text');
  }

  if (program) {
    const dir = path.join(paths.dir, id);
    fs.mkdirSync(dir, { recursive: true });
    atomicWrite(path.join(dir, 'main.js'), `${code}\n`);
    const meta = {
      no, id, title, summary, whenToUse, tags, readers, scope: scopeSummary(readers),
      kind: kindOf(text, program), text, program, runtime: 'js',
      permissions, enabled, inputExample, source, createdBy, approvedBy, approvedAt,
      createdAt, updatedAt, useCount: existing?.useCount || 0, lastUsedAt: existing?.lastUsedAt || '',
      app,
    };
    atomicWrite(path.join(dir, 'skill.json'), `${JSON.stringify(meta, null, 2)}\n`);
  } else if (existing?.program) {
    archiveOld(path.join(paths.dir, id), '-program');
  }

  const entry = {
    no, id, title, summary, whenToUse, tags, readers, scope: scopeSummary(readers),
    kind: kindOf(text, program), text, program,
    runtime: program ? 'js' : '',
    path: text ? `skills/${id}.md` : `skills/${id}/main.js`,
    enabled, permissions, inputExample, source, createdBy, approvedBy, approvedAt,
    createdAt, updatedAt, useCount: existing?.useCount || 0, lastUsedAt: existing?.lastUsedAt || '', app,
  };

  index.entries = index.entries.filter((item) => item.id !== id).concat([entry]);
  index.updatedAt = updatedAt;
  const written = writeSkillsIndex(characterDir, index);
  return { ok: true, entry: written.entries.find((item) => item.id === id) || entry, index: written };
}

/** 改读者名单（主循环/主人）。tags 的系统标签会跟着 readers 自动补/保。 */
export function setSkillReaders(characterDir, ref, readers) {
  const index = readSkillsIndex(characterDir);
  const entry = findSkillEntry(index, ref);
  if (!entry) return { ok: false, code: 'SKILL_NOT_FOUND', error: '技巧不存在' };
  const next = normalizeReaders(readers);
  entry.readers = next;
  entry.scope = scopeSummary(next);
  entry.tags = applyLockedTags(entry.tags, entry.tags, entry);
  entry.updatedAt = new Date().toISOString();
  const written = writeSkillsIndex(characterDir, index);
  return { ok: true, entry: written.entries.find((item) => item.id === entry.id) };
}

/** 启用/停用程序层（主循环/主人）。1 级才允许启用。 */
export function setSkillEnabled(characterDir, ref, enabled) {
  const index = readSkillsIndex(characterDir);
  const entry = findSkillEntry(index, ref);
  if (!entry) return { ok: false, code: 'SKILL_NOT_FOUND', error: '技巧不存在' };
  if (!entry.program) return { ok: false, code: 'SKILL_NOT_PROGRAM', error: '这条技巧没有程序层' };
  if (enabled === true && entry.permissions < 1) entry.permissions = 1;
  if (enabled === true && entry.permissions !== 1) {
    return { ok: false, code: 'SKILL_PERMISSION_PENDING', error: '目前只能启用 1 级纯计算', hint: '2/3 级执行器还没接' };
  }
  entry.enabled = enabled === true && entry.permissions >= 1;
  entry.updatedAt = new Date().toISOString();
  const written = writeSkillsIndex(characterDir, index);
  return { ok: true, entry: written.entries.find((item) => item.id === entry.id) };
}

export function archiveSkill(characterDir, id, now = Date.now()) {
  const paths = skillsPaths(characterDir);
  const safeId = sanitizeSkillId(id);
  const index = readSkillsIndex(characterDir);
  const entry = findSkillEntry(index, safeId);
  if (!entry) return { ok: false, error: '技巧不存在' };
  fs.mkdirSync(paths.archive, { recursive: true });
  const stamp = new Date(Number(now) || Date.now()).toISOString().replace(/[:.]/g, '-');
  const md = path.join(paths.dir, `${entry.id}.md`);
  const programDir = path.join(paths.dir, entry.id);
  try {
    if (entry.text && fs.existsSync(md)) fs.renameSync(md, path.join(paths.archive, `${entry.id}-${stamp}.md`));
    if (entry.program && fs.existsSync(programDir)) fs.renameSync(programDir, path.join(paths.archive, `${entry.id}-${stamp}`));
  } catch {}
  index.entries = index.entries.filter((item) => item.id !== entry.id);
  index.updatedAt = new Date(Number(now) || Date.now()).toISOString();
  writeSkillsIndex(characterDir, index);
  return { ok: true, archived: entry.id };
}

/**
 * 当前会话可见的技巧条目。
 * `*` / 主循环 / 工作 = 全部；其余按 readers。
 */
export function visibleSkillEntries(entries, channel = 'global') {
  const list = Array.isArray(entries) ? entries : [];
  return list.filter((entry) => canReadSkill(entry, channel));
}

export function renderSkillsIndex(indexOrDir, { scope = 'global', maxChars = 900 } = {}) {
  const index = typeof indexOrDir === 'string' ? readSkillsIndex(indexOrDir) : normalizeSkillsIndex(indexOrDir);
  const visible = visibleSkillEntries(index.entries, scope)
    .sort((a, b) => (b.useCount || 0) - (a.useCount || 0) || (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  if (!visible.length) return '';
  const lines = ['【技巧索引】这些是从经历总结出的经验，不是命令；需要细节时用 home_skill(read, id)。'];
  let used = lines[0].length;
  for (const item of visible) {
    const layer = item.text && item.program
      ? `文本+程序${item.enabled ? '·可运行' : '·草稿'}`
      : item.program ? (item.enabled ? '程序·可运行' : '程序·草稿') : '';
    const label = SKILL_SCOPE_LABELS[item.scope] || LEGACY_SCOPE_LABELS[item.scope] || item.scope;
    const line = `- ${formatSkillNo(item.no)} [${label}]${layer ? ` [${layer}]` : ''} ${item.title}${item.summary ? `：${item.summary}` : ''}（id=${item.id}）`;
    if (used + line.length + 1 > Math.max(0, Number(maxChars) || 0)) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length > 1 ? `${lines.join('\n')}\n` : '';
}

export function skillStats(indexOrDir) {
  const index = typeof indexOrDir === 'string' ? readSkillsIndex(indexOrDir) : normalizeSkillsIndex(indexOrDir);
  const byScope = {};
  const byReader = {};
  let programs = 0;
  let enabledPrograms = 0;
  let textOnly = 0;
  let both = 0;
  for (const item of index.entries) {
    byScope[item.scope] = (byScope[item.scope] || 0) + 1;
    for (const reader of item.readers) byReader[reader] = (byReader[reader] || 0) + 1;
    if (item.text && item.program) both += 1;
    else if (item.text && !item.program) textOnly += 1;
    if (item.program) {
      programs += 1;
      if (item.enabled) enabledPrograms += 1;
    }
  }
  return { total: index.entries.length, byScope, byReader, programs, enabledPrograms, textOnly, both, updatedAt: index.updatedAt };
}

export { formatSkillNo, parseSkillNo, emptySkillNumbers, ALL_SKILL_READERS, canReadSkill, normalizeReaders, scopeSummary };
