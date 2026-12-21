/**
 * @file lib/skills.js
 * @role 技巧库宿主服务 v4：索引/正文/书号/读者/标签/书单/申请审核
 * @exports createSkillsService
 * @depends src/skills.js, src/skill-search.js, src/skill-shelves.js, src/skill-requests.js,
 *          src/skill-request-seen.js, src/skill-pointer.js, src/subsystems/commands.js, src/language-modes.js
 * @note 技巧正文/摘要写入前过共享 guard.scanSkillText；删除只归档；提示词只给工具入口。
 * @ai 改这个文件前：① 技巧文件在角色包 skills/，不要写到项目目录；② 只能归档不能不可逆删除；
 *     ③ 失败带 code/error/hint；④ 主人审批申请后要 answer 命令，申请方才能看到结果。
 */
import { characterPaths, readCurrentCharacter, readManifest } from '../../../src/character-persona.js';
import {
  listSkills, readSkill, saveSkill, archiveSkill, readSkillsIndex, renderSkillsIndex, skillStats,
  formatSkillNo, setSkillReaders, setSkillEnabled,
  SKILL_SCOPES, SKILL_SCOPE_LABELS, SKILL_PERMISSION_LEVELS, SKILL_READERS, SKILL_READER_LABELS,
  sanitizeSkillId, normalizeSkillPermissionLevel,
} from '../../../src/skills.js';
import { searchSkills } from '../../../src/skill-search.js';
import { tagPool } from '../../../src/skill-tags.js';
import {
  readSkillShelves, writeSkillShelves, addToShelf, removeFromShelf, moveInShelf,
  SKILL_SHELF_CHANNELS, SKILL_SHELF_LABELS,
} from '../../../src/skill-shelves.js';
import {
  pendingSkillRequests, resolvedSkillRequests, skillRequestOfCommand, skillRequestResultLine,
} from '../../../src/skill-requests.js';
import { listCommands, answerCommand } from '../../../src/subsystems/commands.js';
import { renderSkillPointer } from '../../../src/skill-pointer.js';
import { listPendingSkillProposals, resolveSkillProposal } from '../../../src/skill-proposals.js';
import { runSkillCode } from '../../../src/skill-runner.js';
import { scanSkillText } from '../../../src/character-home-guard.js';
import {
  languageModeParts, readLanguageModeExamplesRaw, saveLanguageModeExamples, languageModeExamplesTemplate,
} from '../../../src/language-modes.js';
import { readQqConfig } from './store.js';

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

function isLanguageModeSkill(id) {
  return Boolean(languageModeParts(id));
}

function withLanguageModeFlag(entry) {
  if (!entry || !isLanguageModeSkill(entry.id)) return entry;
  return { ...entry, languageMode: true };
}

function languageExamplesOf(dir, id) {
  const parts = languageModeParts(id);
  if (!parts) return null;
  const raw = readLanguageModeExamplesRaw(dir, parts.mode, parts.audience);
  return {
    parts,
    raw: raw.raw || languageModeExamplesTemplate(parts.mode, parts.audience),
    total: raw.total || 0,
    errors: Array.isArray(raw.errors) ? raw.errors : [],
    missing: Boolean(raw.missing),
    tooLarge: Boolean(raw.tooLarge),
    template: languageModeExamplesTemplate(parts.mode, parts.audience),
  };
}

function resolveTarget(id) {
  const current = readCurrentCharacter();
  const targetId = String(id ?? '').trim() || current?.id;
  if (!targetId) return { error: fail('NO_CHARACTER', '还没有角色', '先在「角色卡」页新建一个角色') };
  const manifest = readManifest(targetId);
  if (!manifest) return { error: fail('NO_CHARACTER', `角色不存在：${targetId}`, '刷新页面后重新选择角色') };
  return { id: targetId, manifest, paths: characterPaths(targetId), isCurrent: current?.id === targetId };
}

function publicEntry(entry) {
  return {
    no: entry.no,
    id: entry.id,
    title: entry.title,
    summary: entry.summary,
    whenToUse: entry.whenToUse || '',
    tags: entry.tags,
    readers: entry.readers,
    scope: entry.scope,
    kind: entry.kind,
    text: entry.text === true,
    program: entry.program === true,
    permissions: Number(entry.permissions) || 0,
    enabled: entry.enabled === true,
    inputExample: entry.inputExample || '',
    source: entry.source,
    createdBy: entry.createdBy,
    approvedBy: entry.approvedBy,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    useCount: Number(entry.useCount) || 0,
    lastUsedAt: entry.lastUsedAt || '',
    app: entry.app || null,
    languageMode: entry.languageMode === true,
  };
}

function snapshot(id, { q = '', scope = '', tags = [] } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const index = readSkillsIndex(target.paths.dir);
  const tagFilters = (Array.isArray(tags) ? tags : String(tags ?? '').split(/[，,]/)).map((x) => String(x).trim()).filter(Boolean);
  let entries = (q || tagFilters.length)
    ? searchSkills(index.entries, { q, tags: tagFilters, channel: '*', limit: 200 })
    : listSkills(target.paths.dir, { q });
  entries = entries.map(withLanguageModeFlag);
  if (scope) entries = entries.filter((entry) => (entry.scope || 'global') === scope || (entry.readers || []).includes(scope));
  entries.sort((a, b) => (Number(a.no) || 0) - (Number(b.no) || 0));
  const allStats = skillStats(target.paths.dir);
  const shelves = readSkillShelves(target.paths.skillsDir);
  let commands = [];
  try { commands = listCommands(target.paths.dir); } catch {}
  const pending = pendingSkillRequests(commands).map(({ command, request }) => ({ commandId: command.id, request }));
  const resolved = resolvedSkillRequests(commands, { all: true, limit: 10 })
    .map((command) => ({ commandId: command.id, line: skillRequestResultLine(command), state: command.state, at: command.answerAt || command.updatedAt }));
  return {
    ok: true,
    character: { id: target.id, name: target.manifest.name, isCurrent: target.isCurrent },
    entries: entries.map(publicEntry),
    stats: {
      ...allStats,
      total: allStats.total,
      languageModes: entries.filter((item) => item.languageMode).length,
    },
    scopes: SKILL_SCOPES.map((sid) => ({ id: sid, label: SKILL_SCOPE_LABELS[sid] || sid })),
    readers: SKILL_READERS.map((rid) => ({ id: rid, label: SKILL_READER_LABELS[rid] || rid })),
    channels: SKILL_SHELF_CHANNELS.map((cid) => ({ id: cid, label: SKILL_SHELF_LABELS[cid] || cid })),
    permissionLevels: SKILL_PERMISSION_LEVELS.slice(),
    shelves: shelves.shelves,
    tagPool: tagPool(index.entries),
    requests: pending,
    resolved,
    proposals: listPendingSkillProposals(target.paths.dir),
    indexPreview: renderSkillPointer({ canRequest: false, isAdmin: true, pendingRequests: pending.length }),
    paths: { dir: target.paths.skillsDir },
  };
}

function read(id, entryId) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const entry = String(entryId ?? '').trim();
  const skill = readSkill(target.paths.dir, entry, { count: true });
  if (!skill) return fail('SKILL_NOT_FOUND', '技巧不存在', '刷新列表后重试');
  const marked = withLanguageModeFlag(skill);
  const examples = languageExamplesOf(target.paths.dir, marked.id);
  return { ok: true, entry: examples ? { ...marked, bodyLocked: true, examples } : marked };
}

function search(id, { q = '', tags = [] } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const index = readSkillsIndex(target.paths.dir);
  const entries = searchSkills(index.entries, { q, tags, channel: '*', limit: 50 }).map(publicEntry);
  return { ok: true, entries };
}

function save(id, body = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  if (isLanguageModeSkill(body.id)) {
    return fail('SKILL_LANGUAGE_LOCKED', '语言模式正文在「提示词注入 → 语言模式」里改', '技巧页只编辑这条模式的对话参考');
  }
  const scanText = [body.body, body.code].filter(Boolean).join('\n\n');
  const problem = scanSkillText({ ...body, body: scanText });
  if (problem) return problem;
  try {
    const result = saveSkill(target.paths.dir, {
      ...body,
      id: body.id || sanitizeSkillId(body.title),
      source: 'owner',
      approvedBy: 'owner',
      enabled: body.enabled === true,
    }, Date.now());
    return { ok: true, ...result, ...snapshot(target.id) };
  } catch (error) {
    return fail('SKILL_WRITE', `技巧保存失败：${String(error?.message ?? error)}`, '检查角色目录是否可写');
  }
}

/** 只给语言模式技巧：保存对话参考 JSONL（正文仍去提示词注入改）。 */
function saveExamples(id, entryId, raw) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const safeId = sanitizeSkillId(entryId);
  const parts = languageModeParts(safeId);
  if (!parts) return fail('SKILL_NOT_LANGUAGE', '这条技巧不是语言模式', '刷新列表后重试');
  const result = saveLanguageModeExamples(target.paths.dir, parts.mode, parts.audience, raw);
  if (result.ok === false) return result;
  const entry = readSkill(target.paths.dir, safeId, { count: false });
  const examples = languageExamplesOf(target.paths.dir, safeId);
  return {
    ok: true,
    ...result,
    entry: { ...withLanguageModeFlag(entry), bodyLocked: true, examples },
    ...snapshot(target.id),
  };
}

function remove(id, entryId) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  if (isLanguageModeSkill(sanitizeSkillId(entryId))) {
    return fail('SKILL_LANGUAGE_LOCKED', '语言模式不能归档', '要恢复默认去「提示词注入 → 语言模式」');
  }
  try {
    const result = archiveSkill(target.paths.dir, entryId);
    if (result.ok === false) return fail('SKILL_NOT_FOUND', result.error || '技巧不存在', '刷新列表后重试');
    return { ok: true, ...result, ...snapshot(target.id) };
  } catch (error) {
    return fail('SKILL_ARCHIVE', `技巧归档失败：${String(error?.message ?? error)}`, '检查角色目录是否可写');
  }
}

function programsEnabled() {
  try {
    return readQqConfig().config?.characterHome?.skills?.programsEnabled === true;
  } catch { return false; }
}

async function run(id, entryId, input = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const skill = readSkill(target.paths.dir, String(entryId ?? ''), { count: false });
  if (!skill) return fail('SKILL_NOT_FOUND', '技巧不存在', '刷新列表后重试');
  if (!skill.program) return fail('SKILL_NOT_PROGRAM', '这条技巧没有程序层，不能运行', '读文本层使用即可');
  if (!programsEnabled()) return fail('SKILL_PROGRAM_GLOBAL_OFF', '程序技巧总开关未开', '到「技巧」页最下面「详细设置」打开「允许程序技巧运行」并保存');
  if (!skill.enabled || skill.permissions < 1) return fail('SKILL_PROGRAM_DISABLED', '这条程序技巧还没启用', '让主循环批准或在本页启用');
  if (skill.permissions > 1) return fail('SKILL_PERMISSION_PENDING', `程序权限级别 ${skill.permissions} 还没接入执行器`, '目前只执行纯计算（1 级）');
  if (!skill.code) return fail('SKILL_CODE_MISSING', '程序代码缺失', '回到「技巧」页重新保存');
  const result = await runSkillCode({ code: skill.code, input });
  if (result.ok) {
    try { readSkill(target.paths.dir, skill.id, { count: true }); } catch {}
    return { ...result, entry: { id: skill.id, title: skill.title } };
  }
  return fail(result.code || 'SKILL_RUN_ERROR', result.error || '程序运行失败', '检查输入/代码后重试；程序不能发消息、联网或读写文件');
}

function setEnabled(id, entryId, enabled) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const result = setSkillEnabled(target.paths.dir, entryId, enabled);
  if (!result.ok) return fail(result.code || 'SKILL_ENABLED', result.error || '切换失败', '刷新后重试');
  return { ok: true, ...result, ...snapshot(target.id) };
}

function setReaders(id, entryId, readers) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const result = setSkillReaders(target.paths.dir, entryId, readers);
  if (!result.ok) return fail(result.code || 'SKILL_READERS', result.error || '读者保存失败', '刷新后重试');
  return { ok: true, ...result, ...snapshot(target.id) };
}

function shelf(id, { channel = 'qq', no = 0, op = 'add', direction = 0 } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const current = readSkillShelves(target.paths.skillsDir);
  let next;
  if (op === 'add') next = addToShelf(current, channel, no);
  else if (op === 'remove') next = removeFromShelf(current, channel, no);
  else if (op === 'move') next = moveInShelf(current, channel, no, direction);
  else return fail('SKILL_SHELF_OP', 'op 只支持 add/remove/move', '刷新后重试');
  if (!next.ok) return fail(next.code || 'SKILL_SHELF', next.error || '书单保存失败', '刷新后重试');
  writeSkillShelves(target.paths.skillsDir, next.data);
  return { ok: true, ...snapshot(target.id) };
}

/** 主人批准申请：写技巧 + answer 命令，申请方下次醒来能看到结果。 */
function approveRequest(id, commandId, body = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const command = listCommands(target.paths.dir).find((item) => item.id === String(commandId ?? '').trim());
  if (!command) return fail('SKILL_REQUEST_NOT_FOUND', '申请不存在', '刷新后重试');
  const request = skillRequestOfCommand(command);
  if (!request) return fail('SKILL_REQUEST_KIND', '这条命令不是技巧申请', '刷新后重试');
  if (command.state !== 'planned') return fail('SKILL_REQUEST_DONE', `申请已经是 ${command.state}`, '不要重复处理');
  const nextCode = body.code !== undefined ? body.code : (request.code ?? '');
  const merged = {
    id: body.id || body.skillId || undefined,
    title: body.title !== undefined ? body.title : request.title,
    summary: body.summary !== undefined ? body.summary : request.summary,
    tags: body.tags !== undefined ? body.tags : request.tags,
    body: body.body !== undefined ? body.body : (request.body ?? ''),
    code: nextCode,
    inputExample: body.inputExample !== undefined ? body.inputExample : request.inputExample,
    readers: body.readers !== undefined ? body.readers : request.readers,
    permissions: body.permissions !== undefined ? body.permissions : request.permissions,
    source: 'owner',
    createdBy: request.requester,
    approvedBy: 'owner',
    // P27：批准带程序层的申请默认启用 1 级纯计算；body.enabled=false 可只存草稿。
    enabled: Boolean(nextCode) && body.enabled !== false,
  };
  const problem = scanSkillText({ ...merged, body: [merged.body, merged.code].filter(Boolean).join('\n\n') });
  if (problem) return problem;
  let result;
  try {
    result = saveSkill(target.paths.dir, merged);
  } catch (error) {
    return fail('SKILL_WRITE', `批准失败：${String(error?.message ?? error)}`, '检查角色目录是否可写');
  }
  const no = formatSkillNo(result.entry.no);
  const answered = answerCommand(target.paths.dir, command.id, { answer: `已收进 ${no}`, by: 'owner' });
  return { ok: true, entry: result.entry, answered: answered.ok, ...snapshot(target.id) };
}

function rejectRequest(id, commandId, reason = '') {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const text = String(reason || '').trim() || '主人没通过';
  const answered = answerCommand(target.paths.dir, commandId, { answer: `未通过：${text}`, by: 'owner' });
  if (!answered.ok) return fail(answered.code || 'SKILL_REJECT', answered.error || '拒绝失败', '刷新后重试');
  return { ok: true, answered: true, ...snapshot(target.id) };
}

function resolveProposal(id, proposalId, decision) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const result = resolveSkillProposal(target.paths.dir, proposalId, decision, { by: 'owner' });
  if (result.ok === false) return fail(result.code || 'SKILL_PROPOSAL', result.error || '提议处理失败', '刷新后重试');
  return { ok: true, proposal: result.proposal, ...snapshot(target.id) };
}

export function createSkillsService() {
  return {
    snapshot, search, read, save, saveExamples, remove, run, setEnabled, setReaders, shelf,
    approveRequest, rejectRequest, resolveProposal,
    index: readSkillsIndex,
  };
}
