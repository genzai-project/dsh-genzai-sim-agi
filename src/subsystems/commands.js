/**
 * @file src/subsystems/commands.js
 * @role 命令表：主循环发号施令、工作/QQ/B站回写结果的唯一真相
 * @exports commandsPath, COMMAND_STATES, COMMAND_TRANSITIONS, COMMAND_LEVELS, COMMAND_KINDS,
 *          levelFromRisk, readCommands, listCommands, createCommand, updateCommand, cancelCommand,
 *          reapStaleCommands, reclaimThresholds, reclaimDecision, reclaimStaleRunning,
 *          dispatchCommand, reviewCommand, approveDanger, requestGate, approveGate, answerCommand,
 *          issueApprovalCode, approveCommand, issueOutsideCode, verifyOutsideCode, archiveCommand, archivePath
 * @depends ../config-lock.js, ./state.js
 * @note 命令不是“规划”；规划在内心活动，命令是带目标/风险/回滚/验证的执行单。
 *       状态机只能按 TRANSITIONS 走；非法流转返回 409。
 * @ai 改这个文件前：① 新增状态/transition 必须同时补测试；② 草案改动要 draftVersion+1
 *     并清掉审批；③ 不要把验证码/密钥/正文写进命令或审计。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withConfigLock } from '../config-lock.js';
import { ensureSubsystemDirs, subsystemsDir, appendSubsystemAudit } from './state.js';
import { listOwnerCodes, consumeOwnerCode } from './owner-codes.js';
import { isRelayAskCommand } from '../relay-policy.js';
import { DISPATCHER_IDS, SUBSYSTEM_IDS, WRITEBACK_IDS } from './catalog.js';
import { normalizeSubsystemsConfig } from './config.js';

export const COMMAND_STATES = Object.freeze([
  'draft', 'reviewed', 'owner_approved', 'planned', 'main_approved',
  'waiting_approval', 'running', 'done', 'failed', 'cancelled',
]);

export const TERMINAL_STATES = Object.freeze(['done', 'failed', 'cancelled']);
export const COMMAND_TARGETS = SUBSYSTEM_IDS;
export const COMMAND_RISKS = Object.freeze(['R0', 'R1', 'R2', 'R3']);
export const COMMAND_LEVELS = Object.freeze([1, 2, 3]);
export const COMMAND_KINDS = Object.freeze(['task', 'ask']);

/** 风险档 → 三级任务：R0/R1=3 级（工作区内），R2=2 级（工作区外安全），R3=1 级（工作区外危险）。 */
export function levelFromRisk(risk, outside = false) {
  const r = COMMAND_RISKS.includes(risk) ? risk : 'R1';
  if (r === 'R3') return 1;
  if (r === 'R2' || outside === true) return 2;
  return 3;
}

/** from -> 允许的 to；by 是允许的发起者（owner 目前由 UI/宿主代表）。 */
export const COMMAND_TRANSITIONS = Object.freeze({
  draft: Object.freeze({ reviewed: ['main', 'work'], cancelled: ['owner', 'main'] }),
  reviewed: Object.freeze({ planned: ['work'], owner_approved: ['owner'], cancelled: ['owner', 'main'] }),
  owner_approved: Object.freeze({ planned: ['work'], cancelled: ['owner', 'main'] }),
  planned: Object.freeze({ main_approved: ['main'], running: ['system'], cancelled: ['owner', 'main', 'system'] }),
  // P14-R3：已批准/执行中的单只有主人能取消；主循环只能停手/等，不能自己撤。
  main_approved: Object.freeze({ running: ['system'], cancelled: ['owner'] }),
  waiting_approval: Object.freeze({
    running: ['main'], failed: ['owner', 'main', 'work'], cancelled: ['owner'],
  }),
  running: Object.freeze({
    done: WRITEBACK_IDS, failed: WRITEBACK_IDS,
    waiting_approval: ['work'], cancelled: ['owner'],
  }),
  done: Object.freeze({}),
  failed: Object.freeze({}),
  cancelled: Object.freeze({}),
});

/** 只有主人能取消的状态（P14-R3）。 */
const OWNER_CANCEL_STATES = Object.freeze(['main_approved', 'waiting_approval', 'running']);

const MAX_ACTIVE = 50;
const MAX_TOTAL = 500;
/** P14-R3：同一 taskCode 在 15 分钟内不许主循环自己重复建单（主人可绕过）。 */
const DUPLICATE_TASK_WINDOW_MS = 15 * 60 * 1000;

export function commandsPath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'commands.json');
}

/** 已归档命令单独存一份，不跟活跃命令表混在一起（页面只显示条数，详情在文件里）。 */
export function archivePath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'commands-archive.json');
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

function taskCodeText(value) {
  return String(value ?? '').trim().replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

function stringList(value, max = 50) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => text(item, 400)).filter(Boolean).slice(0, max);
}

function commandList(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).map((item) => ({
    shell: text(item?.shell, 2000),
    risk: COMMAND_RISKS.includes(item?.risk) ? item.risk : 'R1',
    network: item?.network === true,
    delete: item?.delete === true,
    install: item?.install === true,
    gitPush: item?.gitPush === true,
    timeoutMs: Math.max(1000, Math.min(600000, Number(item?.timeoutMs) || 120000)),
  })).filter((item) => item.shell);
}

function resultCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100000, Math.round(n))) : 0;
}

/**
 * 归一化执行结果。QQ 回写历史上用过 result 内/外的 sent/failed/messageId，
 * 也可能把 ok 写反；sent>0 且 failed=0 且没有 error 时按成功记，避免“发出了却显示失败”。
 */
/** result 是否还是空的（没 summary/error/artifacts/发送计数/消息 id，也没明确 ok:true）。 */
export function isEmptyResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return true;
  return !String(result.summary ?? '').trim()
    && !String(result.error ?? '').trim()
    && !(Array.isArray(result.artifacts) && result.artifacts.length)
    && !(Number(result.sent) > 0)
    && !(Number(result.failed) > 0)
    && !String(result.messageId ?? '').trim()
    && result.ok !== true;
}

function normalizeResult(raw = {}, previous = null) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prev = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {};
  const sent = resultCount(src.sent ?? prev.sent);
  const failed = resultCount(src.failed ?? prev.failed);
  const error = text(src.error ?? prev.error, 2000);
  const summary = text(src.summary ?? prev.summary, 4000);
  const okFlag = src.ok;
  // 画画/工作这类执行型子系统没有 sent，但 done 带 summary/artifacts 就是成功的硬证据；
  // 不能因为没写 ok:true 就把已完成的单显示成失败。
  const inferredOk = (sent > 0 && failed === 0 && !error)
    || (!error && (Boolean(summary) || stringList(src.artifacts ?? prev.artifacts, 50).length > 0));
  const ok = inferredOk || okFlag === true;
  return {
    ok,
    summary: summary || (ok && sent > 0 ? `已发出 ${sent} 条（未写摘要）` : ''),
    artifacts: stringList(src.artifacts ?? prev.artifacts, 50),
    memoryRefs: stringList(src.memoryRefs ?? prev.memoryRefs, 50),
    error,
    sent,
    failed,
    messageId: text(src.messageId ?? prev.messageId, 200),
  };
}

function normalizeCommand(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const target = COMMAND_TARGETS.includes(raw.target) ? raw.target : '';
  const goal = text(raw.goal, 2000);
  if (!target || !goal) return null;
  const risk = COMMAND_RISKS.includes(raw.risk) ? raw.risk : 'R1';
  const level = COMMAND_LEVELS.includes(Number(raw.level))
    ? Number(raw.level)
    : levelFromRisk(risk, raw.outside === true);
  const outside = raw.outside === true || level === 1 || level === 2;
  const kind = COMMAND_KINDS.includes(raw.kind) ? raw.kind : 'task';
  const payload = raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
    ? raw.payload
    : {};
  return {
    id: String(raw.id ?? '').trim(),
    characterId: String(raw.characterId ?? '').slice(0, 80),
    target,
    kind,
    goal,
    taskCode: text(raw.taskCode, 40),
    outside,
    level,
    effort: ['low', 'high', 'max'].includes(raw.effort) ? raw.effort : 'low',
    constraints: text(raw.constraints, 2000),
    risk,
    draftVersion: Math.max(1, Math.round(Number(raw.draftVersion) || 1)),
    state: COMMAND_STATES.includes(raw.state) ? raw.state : 'draft',
    createdBy: String(raw.createdBy ?? 'main').slice(0, 40),
    createdAt: String(raw.createdAt ?? '').slice(0, 40) || new Date().toISOString(),
    updatedAt: String(raw.updatedAt ?? '').slice(0, 40) || new Date().toISOString(),
    files: stringList(raw.files, 100),
    commands: commandList(raw.commands),
    rollback: text(raw.rollback, 4000),
    verify: stringList(raw.verify, 50),
    plan: text(raw.plan, 8000),
    payload,
    review: raw.review && typeof raw.review === 'object' && !Array.isArray(raw.review) ? {
      ok: raw.review.ok === true,
      at: String(raw.review.at ?? '').slice(0, 40),
      by: String(raw.review.by ?? '').slice(0, 40),
      reasons: stringList(raw.review.reasons, 20),
    } : null,
    dangerApproved: raw.dangerApproved && typeof raw.dangerApproved === 'object' && !Array.isArray(raw.dangerApproved) ? {
      at: String(raw.dangerApproved.at ?? '').slice(0, 40),
      by: String(raw.dangerApproved.by ?? '').slice(0, 40),
      codeHash: String(raw.dangerApproved.codeHash ?? '').slice(0, 80),
      expiresAt: String(raw.dangerApproved.expiresAt ?? '').slice(0, 40),
      ownerPresent: raw.dangerApproved.ownerPresent === true,
    } : null,
    gates: (Array.isArray(raw.gates) ? raw.gates : []).slice(0, 20).map((item) => ({
      id: String(item?.id ?? '').trim().slice(0, 40),
      label: text(item?.label, 200),
      status: ['pending', 'approved', 'rejected'].includes(item?.status) ? item.status : 'pending',
      at: String(item?.at ?? '').slice(0, 40),
      by: String(item?.by ?? '').slice(0, 40),
      note: text(item?.note, 300),
    })).filter((item) => item.id),
    currentStep: text(raw.currentStep, 300),
    lastHeartbeatAt: String(raw.lastHeartbeatAt ?? '').slice(0, 40),
    // P54-R2：自动/手动回收的留痕。这四个字段以前会被 normalizeCommand 丢掉，
    // 回收过的单下一次读回来就「忘了自己收过」，所以必须显式登记。
    reclaimedAt: String(raw.reclaimedAt ?? '').slice(0, 40),
    reclaimedBy: ['auto', 'owner'].includes(raw.reclaimedBy) ? raw.reclaimedBy : '',
    reclaimReason: text(raw.reclaimReason, 80),
    reclaimThresholdMs: Math.max(0, Math.round(Number(raw.reclaimThresholdMs) || 0)),
    pausedReason: text(raw.pausedReason, 300),
    question: text(raw.question, 2000),
    answer: text(raw.answer, 2000),
    answerAt: String(raw.answerAt ?? '').slice(0, 40),
    answerBy: String(raw.answerBy ?? '').slice(0, 40),
    takeover: typeof raw.takeover === 'boolean' ? raw.takeover : null,
    refCommand: String(raw.refCommand ?? '').slice(0, 80),
    result: raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result)
      ? normalizeResult(raw.result)
      : null,
    approval: raw.approval && typeof raw.approval === 'object' && !Array.isArray(raw.approval) ? {
      issuedAt: String(raw.approval.issuedAt ?? '').slice(0, 40),
      expiresAt: String(raw.approval.expiresAt ?? '').slice(0, 40),
      attempts: Math.max(0, Math.round(Number(raw.approval.attempts) || 0)),
      approvedAt: String(raw.approval.approvedAt ?? '').slice(0, 40),
      by: String(raw.approval.by ?? '').slice(0, 40),
      codeHash: String(raw.approval.codeHash ?? '').slice(0, 80),
      codeIssuedAt: String(raw.approval.codeIssuedAt ?? '').slice(0, 40),
      codeExpiresAt: String(raw.approval.codeExpiresAt ?? '').slice(0, 40),
    } : null,
    outsideApproval: raw.outsideApproval && typeof raw.outsideApproval === 'object' && !Array.isArray(raw.outsideApproval) ? {
      issuedAt: String(raw.outsideApproval.issuedAt ?? '').slice(0, 40),
      expiresAt: String(raw.outsideApproval.expiresAt ?? '').slice(0, 40),
      codeHash: String(raw.outsideApproval.codeHash ?? '').slice(0, 80),
    } : null,
    transitions: (Array.isArray(raw.transitions) ? raw.transitions : []).slice(-100).map((item) => ({
      from: String(item?.from ?? '').slice(0, 40),
      to: String(item?.to ?? '').slice(0, 40),
      at: String(item?.at ?? '').slice(0, 40),
      by: String(item?.by ?? '').slice(0, 40),
      note: text(item?.note, 400),
    })),
  };
}

function normalizeStore(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const items = (Array.isArray(src.items) ? src.items : []).map(normalizeCommand).filter(Boolean);
  return {
    version: 1,
    seq: Math.max(0, Math.round(Number(src.seq) || 0)),
    items,
    updatedAt: String(src.updatedAt ?? '').slice(0, 40),
  };
}

function readStore(characterDir) {
  return normalizeStore(readJson(commandsPath(characterDir), null));
}

export function readCommands(characterDir) {
  return readStore(characterDir);
}

export function listCommands(characterDir, { state = '', target = '' } = {}) {
  const wantedState = String(state ?? '').trim();
  const wantedTarget = String(target ?? '').trim();
  return readStore(characterDir).items
    .filter((item) => (!wantedState || item.state === wantedState) && (!wantedTarget || item.target === wantedTarget))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function summaryText(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

/**
 * P22-R2：命令表的“摘要行”。列表/状态/等待事件只回这个，完整命令用
 * home_command(action="status", id) 单条取。
 *
 * 为什么不在路由里临时拼：摘要字段就是模型的契约，测试和 UI 必须共用同一份；
 * 把 question/answer/result/plan/transitions 等大字段挡在外面，避免一次 30 条命令
 * 把 49k 字符塞进上下文。
 *
 * @param {object} item commands.json 里的一条命令
 * @returns {object} 只含定位与决策需要的字段
 */
export function commandSummary(item = {}) {
  const src = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
  const result = src.result && typeof src.result === 'object' && !Array.isArray(src.result) ? src.result : null;
  const question = summaryText(src.question, 80);
  return {
    id: summaryText(src.id, 60),
    target: summaryText(src.target, 10),
    kind: summaryText(src.kind, 10),
    goal: summaryText(src.goal, 120),
    taskCode: summaryText(src.taskCode, 40),
    state: summaryText(src.state, 20),
    level: Number(src.level) || 0,
    risk: summaryText(src.risk, 4),
    updatedAt: summaryText(src.updatedAt, 40),
    outside: src.outside === true,
    createdBy: summaryText(src.createdBy, 20),
    hasQuestion: question.length > 0,
    questionPreview: question,
    resultOk: result?.ok === true,
    resultSummary: summaryText(result?.summary || result?.error || '', 80),
    fileCount: Array.isArray(src.files) ? src.files.length : 0,
    commandCount: Array.isArray(src.commands) ? src.commands.length : 0,
    // P54-R2：页面用 reclaimed 徽标；阈值给「可收」提示用（不是密钥，可暴露）。
    reclaimed: Boolean(src.reclaimedAt),
    reclaimThresholdMs: Math.max(0, Math.round(Number(src.reclaimThresholdMs) || 0)),
  };
}

/** 列表摘要 + 状态计数；路由/测试共用。 */
export function commandSummaries(characterDir, { state = '', target = '' } = {}) {
  const items = listCommands(characterDir, { state, target });
  return { commands: items.map(commandSummary), total: items.length };
}

function nextId(store, now = Date.now()) {
  const d = new Date(now);
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  store.seq += 1;
  return `cmd-${day}-${String(store.seq).padStart(4, '0')}`;
}

function transitionError(from, to, by) {
  const allowed = COMMAND_TRANSITIONS[from] ?? {};
  const allowedBy = allowed[to] ?? [];
  if (!allowedBy.length) {
    return { ok: false, status: 409, code: 'COMMAND_TRANSITION', error: `命令不能从 ${from} 变成 ${to}` };
  }
  if (!allowedBy.includes(by)) {
    if (to === 'cancelled' && by !== 'owner' && OWNER_CANCEL_STATES.includes(from)) {
      return {
        ok: false, status: 409, code: 'COMMAND_OWNER_ONLY',
        error: `命令已经 ${from}，只能由主人取消`,
        hint: '让主人在命令表里取消；主循环可以停手/等关键节点，但不能自己撤已批准的单',
      };
    }
    return { ok: false, status: 409, code: 'COMMAND_TRANSITION', error: `${by} 不能把命令从 ${from} 变成 ${to}` };
  }
  return { ok: true };
}

function pushTransition(command, to, by, note = '') {
  const from = command.state;
  command.state = to;
  command.updatedAt = new Date().toISOString();
  command.transitions.push({ from, to, at: command.updatedAt, by, note: text(note, 400) });
}

/**
 * 新建命令（默认 draft）。
 * @param {string} characterDir
 * @param {object} payload {target,goal,constraints?,risk?,files?,commands?,rollback?,verify?,plan?}
 * @param {{by?:string, characterId?:string}} options
 */
export function createCommand(characterDir, payload = {}, { by = 'main', characterId = '' } = {}) {
  if (!characterDir) return { ok: false, status: 400, code: 'COMMAND_NO_CHARACTER', error: '还没有当前角色' };
  const target = String(payload.target ?? '').trim();
  if (!COMMAND_TARGETS.includes(target)) {
    return { ok: false, status: 400, code: 'COMMAND_TARGET', error: `target 必须是 ${COMMAND_TARGETS.join(' / ')}` };
  }
  const goal = text(payload.goal, 2000);
  if (!goal) return { ok: false, status: 400, code: 'COMMAND_GOAL', error: '命令必须有目标（goal）' };
  const taskCode = taskCodeText(payload.taskCode);
  const risk = COMMAND_RISKS.includes(payload.risk) ? payload.risk : 'R1';
  const level = COMMAND_LEVELS.includes(Number(payload.level))
    ? Number(payload.level)
    : levelFromRisk(risk, payload.outside === true);
  const outside = payload.outside === true || level === 1 || level === 2;
  const kind = COMMAND_KINDS.includes(payload.kind) ? payload.kind : 'task';
  const commandPayload = payload.payload && typeof payload.payload === 'object' && !Array.isArray(payload.payload)
    ? payload.payload
    : {};
  const file = commandsPath(characterDir);
  ensureSubsystemDirs(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const active = store.items.filter((item) => !TERMINAL_STATES.includes(item.state));
      if (active.length >= MAX_ACTIVE) {
        return { ok: false, status: 409, code: 'COMMAND_LIMIT', error: `活跃命令已有 ${active.length} 条，先完成/取消一些` };
      }
      // P14-R3：防“工作反复建单”。同代号还有活跃单，或 15 分钟内建过，就拒绝（主人可绕过）。
      if (taskCode && by !== 'owner') {
        const nowMs = Date.now();
        const sameCode = store.items.filter((item) => item.taskCode === taskCode);
        const activeDup = sameCode.find((item) => !TERMINAL_STATES.includes(item.state));
        const recentDup = sameCode.find((item) => {
          const at = Date.parse(String(item.createdAt ?? ''));
          return Number.isFinite(at) && nowMs - at < DUPLICATE_TASK_WINDOW_MS;
        });
        const dup = activeDup || recentDup;
        if (dup) {
          return {
            ok: false, status: 409, code: 'COMMAND_DUPLICATE',
            error: `任务代号「${taskCode}」15 分钟内已经建过或还有活跃单（${dup.id}，${dup.state}）`,
            hint: '先推进/等那张单；确实要重开，请主人在命令表里新建，不要自己反复重开',
          };
        }
      }
      const now = new Date().toISOString();
      const command = normalizeCommand({
        id: nextId(store),
        characterId,
        target,
        goal,
        taskCode,
        outside,
        level,
        kind,
        effort: ['low', 'high', 'max'].includes(payload.effort) ? payload.effort : 'low',
        constraints: payload.constraints,
        risk,
        draftVersion: 1,
        state: 'draft',
        createdBy: by,
        createdAt: now,
        updatedAt: now,
        files: payload.files,
        commands: payload.commands,
        rollback: payload.rollback,
        verify: payload.verify,
        plan: payload.plan,
        payload: commandPayload,
        question: payload.question,
        refCommand: payload.refCommand,
        takeover: typeof payload.takeover === 'boolean' ? payload.takeover : null,
        transitions: [{ from: '', to: 'draft', at: now, by, note: 'created' }],
      });
      store.items.push(command);
      store.items = store.items.slice(-MAX_TOTAL);
      store.updatedAt = now;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `命令写入失败：${String(error?.message ?? error)}` };
  }
}

const CORE_FIELDS = ['target', 'goal', 'constraints', 'risk', 'level', 'files', 'commands', 'rollback', 'verify', 'payload'];
const PATCH_FIELDS = [...CORE_FIELDS, 'plan', 'result', 'state', 'note', 'answer', 'takeover'];

/**
 * 更新命令。草案核心字段变化会 draftVersion+1 并清掉审批（验证码失效）。
 *
 * P33-R2（诊断 R-6）：**批准之后核心字段冻结**。以前只有 draft 才清审批，
 * main_approved/running 的单还能被换掉 goal/files/commands/payload —— 6 位码批的是
 * "计划"，审批不绑定内容，换单后台账（approval/dangerApproved/codeHash）原样保留，
 * 等于批过的计划可被偷换。现在非 draft 改核心字段直接 409；plan/result/note/answer
 * /state 这些"过程字段"仍可写。
 * @param {string} characterDir
 * @param {string} id
 * @param {object} patch
 * @param {{by?:string, note?:string}} options
 */
export function updateCommand(characterDir, id, patch = {}, { by = 'main', note = '' } = {}) {
  const commandId = String(id ?? '').trim();
  if (!commandId) return { ok: false, status: 400, code: 'COMMAND_ID', error: '缺少命令 id' };
  const incoming = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      // P47-fix1：已完成但结果空，允许补一次 result（只补结果，不改状态）。
      const repairEmptyResult = (command.state === 'done' || command.state === 'failed')
        && Object.prototype.hasOwnProperty.call(incoming, 'result')
        && Object.keys(incoming).every((key) => key === 'result' || key === 'note')
        && isEmptyResult(command.result);
      if (TERMINAL_STATES.includes(command.state) && !repairEmptyResult) {
        return { ok: false, status: 409, code: 'COMMAND_TERMINAL', error: `命令已经 ${command.state}，不能再改` };
      }
      const before = { ...command };
      const changedCore = CORE_FIELDS.some((key) => Object.prototype.hasOwnProperty.call(incoming, key));
      if (changedCore && command.state !== 'draft') {
        const locked = CORE_FIELDS.filter((key) => Object.prototype.hasOwnProperty.call(incoming, key)).join('、');
        return {
          ok: false, status: 409, code: 'COMMAND_CORE_LOCKED',
          error: `命令已经 ${command.state}，核心字段（${locked}）不能再改`,
          hint: '批准/审阅后计划冻结：要改目标/文件/命令/风险等级，请新建一张草案单重新审阅+验证码，并取消这张；plan/result/note 仍可更新',
        };
      }
      if (command.state === 'draft' && changedCore) {
        command.draftVersion += 1;
        command.approval = null;
      }
      for (const key of PATCH_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(incoming, key)) continue;
        if (key === 'state') continue;
        if (key === 'target') {
          const target = String(incoming.target ?? '').trim();
          if (!COMMAND_TARGETS.includes(target)) return { ok: false, status: 400, code: 'COMMAND_TARGET', error: 'target 不合法' };
          command.target = target;
        } else if (key === 'goal') {
          const goal = text(incoming.goal, 2000);
          if (!goal) return { ok: false, status: 400, code: 'COMMAND_GOAL', error: 'goal 不能为空' };
          command.goal = goal;
        } else if (key === 'constraints') command.constraints = text(incoming.constraints, 2000);
        else if (key === 'risk') command.risk = COMMAND_RISKS.includes(incoming.risk) ? incoming.risk : command.risk;
        else if (key === 'level') {
          const level = Number(incoming.level);
          if (!COMMAND_LEVELS.includes(level)) return { ok: false, status: 400, code: 'COMMAND_LEVEL', error: 'level 必须是 1 / 2 / 3' };
          command.level = level;
          command.outside = level === 1 || level === 2;
        } else if (key === 'files') command.files = stringList(incoming.files, 100);
        else if (key === 'commands') command.commands = commandList(incoming.commands);
        else if (key === 'rollback') command.rollback = text(incoming.rollback, 4000);
        else if (key === 'verify') command.verify = stringList(incoming.verify, 50);
        else if (key === 'plan') command.plan = text(incoming.plan, 8000);
        else if (key === 'payload') {
          if (!incoming.payload || typeof incoming.payload !== 'object' || Array.isArray(incoming.payload)) {
            return { ok: false, status: 400, code: 'COMMAND_PAYLOAD', error: 'payload 必须是对象' };
          }
          if (JSON.stringify(incoming.payload).length > 8000) {
            return { ok: false, status: 400, code: 'COMMAND_PAYLOAD_SIZE', error: 'payload 太大（最多 8KB）' };
          }
          command.payload = incoming.payload;
        } else if (key === 'answer') {
          command.answer = text(incoming.answer, 2000);
          command.answerAt = new Date().toISOString();
          command.answerBy = String(by).slice(0, 40);
        } else if (key === 'takeover') {
          command.takeover = typeof incoming.takeover === 'boolean' ? incoming.takeover : null;
        } else if (key === 'result') {
          command.result = normalizeResult(incoming.result, command.result);
        }
      }
      // 兼容 QQ 把 ok/summary/sent/failed/messageId 写在 command 顶层的历史回写。
      if (!Object.prototype.hasOwnProperty.call(incoming, 'result')) {
        const topLevelResult = ['ok', 'summary', 'error', 'sent', 'failed', 'messageId']
          .some((key) => Object.prototype.hasOwnProperty.call(incoming, key));
        if (topLevelResult) command.result = normalizeResult(incoming, command.result);
      }
      if (Object.prototype.hasOwnProperty.call(incoming, 'state')) {
        const to = String(incoming.state ?? '').trim();
        if (!COMMAND_STATES.includes(to)) return { ok: false, status: 400, code: 'COMMAND_STATE', error: `未知状态：${to}` };
        if (to === 'main_approved' && by !== 'system') {
          return { ok: false, status: 409, code: 'COMMAND_CODE_REQUIRED', error: 'main_approved 必须走验证码批准', hint: '用 home_command(approve-plan, id, code=工作会话里的 6 位码)' };
        }
        // P14-R3：工作单结束必须写回结果，不能“做完了但回写是空的”。
        // P38：画画同样是执行型子系统，done 必须有 summary；画画还必须有 artifacts（成片路径）。
        if (['work', 'paint'].includes(command.target) && command.kind !== 'ask') {
          if (to === 'done' && !String(command.result?.summary ?? '').trim()) {
            return {
              ok: false, status: 400, code: 'COMMAND_RESULT_REQUIRED',
              error: `${command.target === 'paint' ? '画画' : '工作'} done 必须写 result.summary`,
              hint: 'home_command(update, id, command={state:"done", result:{ok:true, summary:"做了什么/在哪/怎么验证", artifacts:["..."]}})',
            };
          }
          if (to === 'done' && command.target === 'paint'
            && !(Array.isArray(command.result?.artifacts) && command.result.artifacts.length)) {
            return {
              ok: false, status: 400, code: 'COMMAND_RESULT_REQUIRED',
              error: '画画 done 必须写 result.artifacts（成片路径）',
              hint: '把 paint_* 工具返回的 files[].path 放进 result.artifacts，至少一个',
            };
          }
          if (to === 'failed' && !String(command.result?.error ?? '').trim()) {
            return {
              ok: false, status: 400, code: 'COMMAND_RESULT_REQUIRED',
              error: `${command.target === 'paint' ? '画画' : '工作'} failed 必须写 result.error`,
              hint: 'home_command(update, id, command={state:"failed", result:{ok:false, error:"卡在哪/原始报错"}})',
            };
          }
        }
        // 问答复命令：主循环回答后直接 done；普通任务不允许 planned→done。
        const askAnswered = command.kind === 'ask' && to === 'done' && by === 'main' && command.state === 'planned';
        if (!askAnswered) {
          const check = transitionError(command.state, to, by);
          if (!check.ok) return check;
        }
        pushTransition(command, to, by, incoming.note || note);
      } else {
        command.updatedAt = new Date().toISOString();
      }
      store.updatedAt = new Date().toISOString();
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command, before };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `命令更新失败：${String(error?.message ?? error)}` };
  }
}

export function cancelCommand(characterDir, id, { by = 'owner', note = '' } = {}) {
  return updateCommand(characterDir, id, { state: 'cancelled', note }, { by, note });
}

/**
 * P52-R15：清理僵尸命令（长时间 running 且一次心跳都没有）。
 *
 * 只处理同时满足下面三条的命令，宁可漏杀不误杀：
 *   1. `state === 'running'`；
 *   2. `lastHeartbeatAt` 为空（执行方从未报到，不是“正在干活只是慢”）；
 *   3. `updatedAt` 早于 `now - olderThanHours`（时间解析不出来的一律跳过）。
 *
 * 取消是**维护动作**，只在本函数内部直接写 transition（by:'system'），
 * 不把 `COMMAND_TRANSITIONS.running.cancelled` 放宽给任意 system：主人/主循环的
 * 普通 cancel 路径仍然只认 owner（见 transitionError / COMMAND_OWNER_ONLY）。
 * 只改 state/updatedAt/transitions，goal/result/审批等字段原样保留。
 *
 * @param {string} characterDir
 * @param {{olderThanHours?:number, now?:number, dryRun?:boolean}} [options]
 * @returns {{ok:boolean, cancelled:number, ids:string[], skipped:number, scanned:number,
 *            code?:string, error?:string, status?:number}}
 */
export function reapStaleCommands(characterDir, { olderThanHours = 24, now = Date.now(), dryRun = false } = {}) {
  if (!characterDir) {
    return {
      ok: false, status: 400, code: 'COMMAND_NO_CHARACTER', error: '还没有当前角色',
      cancelled: 0, ids: [], skipped: 0, scanned: 0,
    };
  }
  const hours = Number.isFinite(Number(olderThanHours)) && Number(olderThanHours) > 0
    ? Number(olderThanHours)
    : 24;
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cutoff = nowMs - hours * 3600_000;
  const note = `stale cleanup (>${hours}h, no heartbeat)`;
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const running = store.items.filter((item) => item.state === 'running');
      const ids = [];
      let skipped = 0;
      for (const command of running) {
        const heartbeat = String(command.lastHeartbeatAt ?? '').trim();
        const updatedAt = Date.parse(String(command.updatedAt ?? ''));
        const stale = !heartbeat && Number.isFinite(updatedAt) && updatedAt < cutoff;
        if (!stale) {
          skipped += 1;
          continue;
        }
        ids.push(command.id);
        if (dryRun) continue;
        const at = new Date(nowMs).toISOString();
        // 专用维护流转：只在本函数内用 by:'system'，不经过 transitionError 的通用放宽。
        const from = command.state;
        command.state = 'cancelled';
        command.updatedAt = at;
        command.transitions.push({ from, to: 'cancelled', at, by: 'system', note });
        command.transitions = command.transitions.slice(-100);
      }
      if (!dryRun && ids.length) {
        store.updatedAt = new Date(nowMs).toISOString();
        atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      }
      return {
        ok: true, cancelled: ids.length, ids, skipped, scanned: running.length,
      };
    });
  } catch (error) {
    return {
      ok: false, status: 500, code: 'COMMAND_WRITE',
      error: `僵尸命令清理失败：${String(error?.message ?? error)}`,
      cancelled: 0, ids: [], skipped: 0, scanned: 0,
    };
  }
}

/**
 * P54-R2：命令回收阈值（纯函数）。读 `config.subsystems.commands.reclaim`，
 * 未配置时用 DEFAULT_SUBSYSTEMS_CONFIG 的默认值。
 *
 * 为什么按 target 分阈值：QQ/B站 回写快（有结果没回写说明卡在最后一步，30 分钟够了）；
 * 主循环一步能跑很久（60 分钟）；画画单次生成可以很慢（90 分钟）；
 * work 一任务一会话，默认 0 = 永不自动收（避免把真在干的活收掉）。
 *
 * @param {object} [config] 整份 QQ 配置（读 config.subsystems.commands.reclaim）
 * @returns {{enabled:boolean,qqMs:number,wechatMs:number,biliMs:number,mainMs:number,paintMs:number,workMs:number,
 *            intervalMs:number,by:string,targets:object,thresholdFor:function}}
 */
export function reclaimThresholds(config = null) {
  const src = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const subsystems = src.subsystems && typeof src.subsystems === 'object' && !Array.isArray(src.subsystems)
    ? src.subsystems
    : src;
  // 既接受整份 QQ 配置（读 config.subsystems.commands.reclaim），也接受
  // subsystems 块或直接传 reclaim 块（测试/页面预览用）。
  const looksLikeReclaim = !src.commands
    && ['qqMs', 'wechatMs', 'biliMs', 'mainMs', 'paintMs', 'workMs', 'intervalMs', 'enabled', 'by']
      .some((key) => Object.prototype.hasOwnProperty.call(src, key));
  const reclaim = normalizeSubsystemsConfig(looksLikeReclaim ? { commands: { reclaim: src } } : subsystems)
    .commands.reclaim;
  const targets = {
    qq: Number(reclaim.qqMs) || 0,
    wechat: Number(reclaim.wechatMs) || 0,
    bili: Number(reclaim.biliMs) || 0,
    main: Number(reclaim.mainMs) || 0,
    paint: Number(reclaim.paintMs) || 0,
    work: Number(reclaim.workMs) || 0,
  };
  return {
    ...reclaim,
    targets,
    /** 某个 target 的阈值（ms）；未知 target / 0 表示永不自收。 */
    thresholdFor(target) {
      const key = String(target ?? '').trim();
      return Object.prototype.hasOwnProperty.call(targets, key) ? targets[key] : 0;
    },
  };
}

/** ISO/毫秒 → 毫秒；解析不出来返回 0（坏时间一律当「不知道」，不参与 idle 计算）。 */
function reclaimTimeMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  const raw = typeof value === 'number' ? value : Number(value);
  if (Number.isFinite(raw) && raw > 0) return Math.max(0, Math.round(raw));
  const ts = Date.parse(String(value));
  return Number.isFinite(ts) ? Math.max(0, ts) : 0;
}

/**
 * 单条命令的回收判定（纯函数，不改数据）。判定口径见 P54 计划 §5.1：
 *   running + result 非空 + 无 reclaimedAt（幂等）
 *   + idle = now - max(lastHeartbeatAt, updatedAt, createdAt) ≥ 阈值
 *   + now - createdAt ≥ 阈值（防未来时间/刚建的单）
 *
 * @param {object} command 归一后的命令
 * @param {{now?:number, thresholds?:object, config?:object}} [options]
 * @returns {{reclaimable:boolean, reason:string, idleMs:number, thresholdMs:number, lastActiveAt:number}}
 */
export function reclaimDecision(command, { now = Date.now(), thresholds = null, config = null } = {}) {
  const t = thresholds ?? reclaimThresholds(config);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const base = { reclaimable: false, reason: '', idleMs: 0, thresholdMs: 0, lastActiveAt: 0 };
  if (!command || typeof command !== 'object' || Array.isArray(command)) return { ...base, reason: 'no-command' };
  const target = String(command.target ?? '').trim();
  const thresholdMs = Math.max(0, Math.round(Number(t?.thresholdFor?.(target)) || 0));
  const createdMs = reclaimTimeMs(command.createdAt);
  const heartbeatMs = reclaimTimeMs(command.lastHeartbeatAt);
  const updatedMs = reclaimTimeMs(command.updatedAt);
  const lastActiveAt = Math.max(heartbeatMs, updatedMs, createdMs);
  const idleMs = lastActiveAt > 0 ? Math.max(0, nowMs - lastActiveAt) : 0;
  const info = { ...base, idleMs, thresholdMs, lastActiveAt };
  if (String(command.state ?? '') !== 'running') return { ...info, reason: 'not-running' };
  if (command.reclaimedAt) return { ...info, reason: 'already-reclaimed' };
  // 只收「有结果」的单：没有 result 的 running 不动（可能真在跑）。
  if (isEmptyResult(command.result)) return { ...info, reason: 'empty-result' };
  if (!t || t.enabled !== true) return { ...info, reason: 'disabled' };
  if (thresholdMs <= 0) return { ...info, reason: 'threshold-off' };
  if (!lastActiveAt || !createdMs) return { ...info, reason: 'bad-time' };
  if (!(idleMs >= thresholdMs)) return { ...info, reason: 'not-idle' };
  if (!(nowMs - createdMs >= thresholdMs)) return { ...info, reason: 'too-new' };
  return { ...info, reclaimable: true, reason: 'reclaimable' };
}

/**
 * P54-R2：回收「有结果但没人回写」的僵尸单（running + result + 长时间没心跳 → done）。
 *
 * 与 `reapStaleCommands`（24h 无心跳、无结果、只 dry-run 计数）是两条独立路径：
 * 这条只收**已经有结果**的单，保留 result/summary/artifacts 原样，只把状态推进到 done
 * 并写 reclaimedAt/reclaimedBy/reclaimReason/reclaimThresholdMs。
 *
 * @param {string} characterDir
 * @param {{now?:number, targets?:string[]|null, ids?:string[]|null, apply?:boolean,
 *          config?:object|null, thresholds?:object|null, by?:'auto'|'owner'}} [options]
 * @returns {{ok:boolean, reclaimed:number, ids:string[], reclaimable:Array, skipped:number,
 *            scanned:number, errors:string[], dryRun:boolean, code?:string, error?:string, status?:number}}
 */
export function reclaimStaleRunning(characterDir, {
  now = Date.now(), targets = null, ids = null, apply = true,
  config = null, thresholds = null, by = 'auto',
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const dryRun = apply !== true;
  const empty = {
    ok: false, reclaimed: 0, ids: [], reclaimable: [], skipped: 0, scanned: 0, errors: [], dryRun,
  };
  if (!characterDir) {
    return { ...empty, status: 400, code: 'COMMAND_NO_CHARACTER', error: '还没有当前角色' };
  }
  const t = thresholds ?? reclaimThresholds(config);
  const wantedTargets = Array.isArray(targets) ? new Set(targets.map((item) => String(item ?? '').trim()).filter(Boolean)) : null;
  const wantedIds = Array.isArray(ids) ? new Set(ids.map((item) => String(item ?? '').trim()).filter(Boolean)) : null;
  const reclaimedBy = by === 'auto' ? 'auto' : 'owner';
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const running = store.items.filter((item) => item.state === 'running');
      const candidates = [];
      let skipped = 0;
      for (const command of running) {
        if (wantedIds && !wantedIds.has(command.id)) { skipped += 1; continue; }
        if (wantedTargets && !wantedTargets.has(command.target)) { skipped += 1; continue; }
        const decision = reclaimDecision(command, { now: nowMs, thresholds: t });
        if (!decision.reclaimable) { skipped += 1; continue; }
        candidates.push({ command, decision });
      }
      const reclaimable = candidates.map(({ command, decision }) => ({
        id: command.id,
        target: command.target,
        idleMs: decision.idleMs,
        thresholdMs: decision.thresholdMs,
      }));
      const appliedIds = [];
      if (!dryRun && candidates.length) {
        const at = new Date(nowMs).toISOString();
        for (const { command, decision } of candidates) {
          const minutes = Math.round(decision.idleMs / 60000);
          const limit = Math.round(decision.thresholdMs / 60000);
          command.state = 'done';
          command.updatedAt = at;
          command.reclaimedAt = at;
          command.reclaimedBy = reclaimedBy;
          command.reclaimReason = 'stale-running-with-result';
          command.reclaimThresholdMs = decision.thresholdMs;
          // result/summary/artifacts 原样保留：回收只是补状态，不改回执。
          command.transitions.push({
            from: 'running', to: 'done', at, by: 'system',
            note: `reclaimed: idle ${minutes}min ≥ ${limit}min, result preserved`,
          });
          command.transitions = command.transitions.slice(-100);
          appliedIds.push(command.id);
        }
        store.updatedAt = at;
        atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
        for (const { command, decision } of candidates) {
          // 审计写不了不影响回收结果；只记 id/目标/耗时，不写正文。
          appendSubsystemAudit(characterDir, {
            action: 'command-reclaimed',
            by: reclaimedBy,
            commandId: command.id,
            target: command.target,
            idleMs: decision.idleMs,
            thresholdMs: decision.thresholdMs,
          });
        }
      }
      return {
        ok: true,
        reclaimed: appliedIds.length,
        ids: appliedIds,
        reclaimable,
        skipped,
        scanned: running.length,
        errors: [],
        dryRun,
      };
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    return {
      ...empty, status: 500, code: 'COMMAND_RECLAIM_WRITE',
      error: `回收僵尸单失败：${message}`, errors: [message],
    };
  }
}

/**
 * 主循环把 QQ/B站 命令直接派出去：draft → planned（没有审阅/6 位码）。
 * 工作命令不允许走这里；工作必须走审阅/验证码。
 */
export function dispatchCommand(characterDir, id, { by = 'main', note = '' } = {}) {
  const commandId = String(id ?? '').trim();
  if (!commandId) return { ok: false, status: 400, code: 'COMMAND_ID', error: '缺少命令 id' };
  if (!DISPATCHER_IDS.includes(by)) {
    return {
      ok: false, status: 403, code: 'COMMAND_DISPATCH_BY',
      error: `只有 ${DISPATCHER_IDS.join(' / ')} 能派命令`,
    };
  }
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (command.target === 'work') {
        return { ok: false, status: 403, code: 'COMMAND_DISPATCH_WORK', error: '工作命令必须走审阅和验证码，不能直接派' };
      }
      if (by !== 'main' && command.kind !== 'ask') {
        return { ok: false, status: 403, code: 'COMMAND_DISPATCH_KIND', error: 'QQ/B站只能派 kind=ask（问主循环）的命令' };
      }
      if (command.state !== 'draft') {
        return { ok: false, status: 409, code: 'COMMAND_DISPATCH_STATE', error: `命令当前是 ${command.state}，只有 draft 能直接派` };
      }
      pushTransition(command, 'planned', by, note || 'dispatched');
      store.updatedAt = command.updatedAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `命令派发失败：${String(error?.message ?? error)}` };
  }
}

/**
 * 工作审阅：draft → reviewed。ok=false 时仍进 reviewed，由主循环决定改单/取消。
 * 只允许 work/main；审阅理由最多 20 条，不写正文。
 */
export function reviewCommand(characterDir, id, { ok = true, reasons = [], by = 'work', note = '' } = {}) {
  const commandId = String(id ?? '').trim();
  if (!commandId) return { ok: false, status: 400, code: 'COMMAND_ID', error: '缺少命令 id' };
  if (!['work', 'main'].includes(by)) return { ok: false, status: 403, code: 'COMMAND_REVIEW_BY', error: '只有工作/主循环可以做审阅' };
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (command.state !== 'draft') {
        return { ok: false, status: 409, code: 'COMMAND_REVIEW_STATE', error: `命令当前是 ${command.state}，只有 draft 能审阅` };
      }
      command.review = {
        ok: ok === true,
        at: new Date().toISOString(),
        by: String(by).slice(0, 40),
        reasons: stringList(reasons, 20),
      };
      pushTransition(command, 'reviewed', by, note || (ok === true ? 'review passed' : 'review rejected'));
      store.updatedAt = command.updatedAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `命令审阅失败：${String(error?.message ?? error)}` };
  }
}

/**
 * 12 位危险操作码验过之后，在命令上写 dangerApproved 布尔放行。
 * 1 级必须 ownerPresent=true（主循环已再次向主人确认）。
 *
 * P33-R2（诊断 R-5）：12 位码**只认主人私聊入站的 owner-code**（kind=outside，
 * 且绑定本命令；没有绑命令的旧条目也接受），不再认"命令单自己生成、又被写进工作
 * 会话提示词"的系统码 —— 那条路让工作会话可以自持自用。码在放行时消费，不能复用。
 */
export function approveDanger(characterDir, id, code, { by = 'main', note = '', ownerPresent = false } = {}) {
  const commandId = String(id ?? '').trim();
  if (!commandId) return { ok: false, status: 400, code: 'COMMAND_ID', error: '缺少命令 id' };
  const digits = String(code ?? '').replace(/\D/g, '');
  if (digits.length !== 12) {
    return { ok: false, status: 400, code: 'COMMAND_OUTSIDE_CODE_LENGTH', error: '工作区外码必须是 12 位数字' };
  }
  const ownerCode = listOwnerCodes(characterDir).find((item) => item.kind === 'outside'
    && item.code === digits
    && (!item.commandId || item.commandId === commandId)) ?? null;
  if (!ownerCode) {
    return {
      ok: false, status: 403, code: 'COMMAND_OUTSIDE_CODE_INVALID',
      error: '工作区外码无效、已经用过，或者不是这个任务的',
      hint: '请主人在 QQ 私聊发 12 位码；工作会话不再自带码（不要自己生成/复用）',
    };
  }
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (command.level === 3) return { ok: false, status: 409, code: 'COMMAND_DANGER_LEVEL', error: '3 级任务不需要危险操作码' };
      if (command.level === 1 && ownerPresent !== true) {
        return { ok: false, status: 409, code: 'COMMAND_OWNER_PRESENT_REQUIRED', error: '1 级任务必须确认主人在场', hint: '主循环向主人确认后再调 approve-danger(ownerPresent=true)' };
      }
      const consumed = consumeOwnerCode(characterDir, ownerCode.id);
      if (!consumed.ok) {
        return {
          ok: false, status: 409, code: consumed.code || 'OWNER_CODE_USED',
          error: consumed.error || '这个 12 位码已经用过了',
          hint: '请主人重新私聊发一条新的 12 位码',
        };
      }
      command.dangerApproved = {
        at: new Date().toISOString(),
        by: String(by).slice(0, 40),
        codeHash: hashApprovalCode(digits),
        expiresAt: String(ownerCode.expiresAt ?? ''),
        ownerPresent: ownerPresent === true,
      };
      command.updatedAt = new Date().toISOString();
      store.updatedAt = command.updatedAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command, note: text(note, 300) };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `危险操作码放行失败：${String(error?.message ?? error)}` };
  }
}

function normalizeGateId(value) {
  return String(value ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
}

/** 工作执行到关键节点：running → waiting_approval。 */
export function requestGate(characterDir, id, { gateId, label = '', by = 'work' } = {}) {
  const commandId = String(id ?? '').trim();
  const gid = normalizeGateId(gateId);
  if (!commandId || !gid) return { ok: false, status: 400, code: 'COMMAND_GATE', error: '需要命令 id 和 gateId' };
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (command.state !== 'running') {
        return { ok: false, status: 409, code: 'COMMAND_GATE_STATE', error: `命令当前是 ${command.state}，只有 running 能请求关键节点` };
      }
      let gate = command.gates.find((item) => item.id === gid);
      if (gate?.status === 'approved') return { ok: false, status: 409, code: 'COMMAND_GATE_DONE', error: '这个关键节点已经批准过' };
      if (!gate) {
        gate = { id: gid, label: text(label, 200), status: 'pending', at: '', by: '', note: '' };
        command.gates.push(gate);
      }
      gate.status = 'pending';
      gate.at = new Date().toISOString();
      gate.by = String(by).slice(0, 40);
      command.currentStep = text(label || gid, 300);
      command.lastHeartbeatAt = new Date().toISOString();
      pushTransition(command, 'waiting_approval', by, `gate:${gid}`);
      store.updatedAt = command.updatedAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command, gate };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `关键节点请求失败：${String(error?.message ?? error)}` };
  }
}

/** 主循环批准/拒绝关键节点：approved → running；rejected → failed。 */
export function approveGate(characterDir, id, gateId, { by = 'main', approve = true, note = '' } = {}) {
  const commandId = String(id ?? '').trim();
  const gid = normalizeGateId(gateId);
  if (!commandId || !gid) return { ok: false, status: 400, code: 'COMMAND_GATE', error: '需要命令 id 和 gateId' };
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (command.state !== 'waiting_approval') {
        return { ok: false, status: 409, code: 'COMMAND_GATE_STATE', error: `命令当前是 ${command.state}，没有待批关键节点` };
      }
      const gate = command.gates.find((item) => item.id === gid);
      if (!gate) return { ok: false, status: 404, code: 'COMMAND_GATE_NOT_FOUND', error: '关键节点不存在' };
      if (gate.status !== 'pending') return { ok: false, status: 409, code: 'COMMAND_GATE_DONE', error: `关键节点已经是 ${gate.status}` };
      gate.status = approve === true ? 'approved' : 'rejected';
      gate.at = new Date().toISOString();
      gate.by = String(by).slice(0, 40);
      gate.note = text(note, 300);
      command.lastHeartbeatAt = new Date().toISOString();
      if (approve === true) {
        pushTransition(command, 'running', by, `gate approved:${gid}`);
      } else {
        command.result = {
          ok: false,
          summary: `关键节点 ${gate.label || gid} 被主循环拒绝`,
          artifacts: [],
          memoryRefs: [],
          error: text(note, 2000) || '主循环拒绝继续',
        };
        pushTransition(command, 'failed', by, `gate rejected:${gid}`);
      }
      store.updatedAt = command.updatedAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command, gate };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `关键节点处理失败：${String(error?.message ?? error)}` };
  }
}

/** 主循环回答 B站“能否结束本轮”/QQ 主人私聊“要传达什么”；ask 命令直接 done。 */
export function answerCommand(characterDir, id, { answer = '', by = 'main', note = '', takeover } = {}) {
  const commandId = String(id ?? '').trim();
  const textValue = text(answer, 2000);
  if (!commandId || !textValue) return { ok: false, status: 400, code: 'COMMAND_ANSWER', error: '需要命令 id 和 answer' };
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (command.kind !== 'ask') return { ok: false, status: 409, code: 'COMMAND_NOT_ASK', error: '只有 kind=ask 的命令能回答' };
      if (command.state !== 'planned') return { ok: false, status: 409, code: 'COMMAND_ANSWER_STATE', error: `命令当前是 ${command.state}，不需要回答` };
      command.answer = textValue;
      command.answerAt = new Date().toISOString();
      command.answerBy = String(by).slice(0, 40);
      command.takeover = typeof takeover === 'boolean' ? takeover : command.takeover;
      if (command.result) command.result.summary = textValue;
      pushTransition(command, 'done', by, note || 'ask answered');
      store.updatedAt = command.updatedAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `回答问题失败：${String(error?.message ?? error)}` };
  }
}

/** 这个会话是否还有一张 relay ask 在 planned（用于 close 闸）。 */
export function hasPendingRelayAsk(characterDir, key) {
  const wanted = String(key ?? '').trim();
  if (!characterDir || !wanted) return false;
  try {
    return readStore(characterDir).items.some((item) => item.state === 'planned'
      && isRelayAskCommand(item)
      && String(item.payload?.key ?? '') === wanted);
  } catch {
    return false;
  }
}

function hashApprovalCode(code) {
  return crypto.createHash('sha256').update(String(code ?? '').trim()).digest('hex');
}

/**
 * 生成/重发主人验证码。只存 hash；明文只返回给宿主 supervisor，由它写进工作会话 prompt。
 * 命令必须已经在 planned；重发会作废旧码并清空尝试次数。
 *
 * P33-R2（R-5）起：正常流程不再调用（12 位码只认主人私聊入站的 owner-code，见 approveDanger）。
 * 保留它只是为了旧数据、兼容测试和以后主人侧展示；**不要再把返回的明文写进任何提示词**。
 */
export function issueOutsideCode(characterDir, id, { ttlMs = 300000 } = {}) {
  const commandId = String(id ?? '').trim();
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (command.outside !== true && command.risk !== 'R3') {
        return { ok: false, status: 409, code: 'COMMAND_OUTSIDE_STATE', error: '只有 R3/工作区外任务需要 12 位码' };
      }
      const code = String(crypto.randomInt(0, 1_000_000_000_000)).padStart(12, '0');
      const now = Date.now();
      const expiresAt = new Date(now + Math.max(60_000, Math.min(3_600_000, Number(ttlMs) || 300000))).toISOString();
      command.outsideApproval = {
        issuedAt: new Date(now).toISOString(),
        expiresAt,
        codeHash: crypto.createHash('sha256').update(code).digest('hex'),
      };
      command.updatedAt = new Date().toISOString();
      store.updatedAt = command.updatedAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command, code, expiresAt };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_OUTSIDE_CODE', error: `工作区外码生成失败：${String(error?.message ?? error)}` };
  }
}

/**
 * 校验 12 位工作区外码；与 6 位计划码完全分开。
 */
export function verifyOutsideCode(characterDir, id, code) {
  const commandId = String(id ?? '').trim();
  const input = String(code ?? '').replace(/[^\d]/g, '').slice(0, 12);
  if (input.length !== 12) return { ok: false, status: 400, code: 'COMMAND_OUTSIDE_CODE_LENGTH', error: '工作区外码必须是 12 位数字' };
  const command = readStore(characterDir).items.find((item) => item.id === commandId);
  if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
  const approval = command.outsideApproval || {};
  if (!approval.codeHash) return { ok: false, status: 409, code: 'COMMAND_OUTSIDE_CODE_MISSING', error: '还没有生成工作区外码；等工作子系统会话出现' };
  const expires = Date.parse(approval.expiresAt || '');
  if (Number.isFinite(expires) && expires <= Date.now()) return { ok: false, status: 409, code: 'COMMAND_OUTSIDE_CODE_EXPIRED', error: '工作区外码已过期；让工作子系统重发' };
  const expected = Buffer.from(String(approval.codeHash), 'hex');
  const actual = Buffer.from(crypto.createHash('sha256').update(input).digest('hex'), 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return { ok: false, status: 403, code: 'COMMAND_OUTSIDE_CODE_INVALID', error: '工作区外码不对' };
  }
  return { ok: true };
}

export function issueApprovalCode(characterDir, id, { ttlMs = 300000 } = {}) {
  const commandId = String(id ?? '').trim();
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (command.state !== 'planned') return { ok: false, status: 409, code: 'COMMAND_CODE_STATE', error: '只有 planned 命令需要验证码' };
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      const now = Date.now();
      const expiresAt = new Date(now + Math.max(30_000, Math.min(3_600_000, Number(ttlMs) || 300000))).toISOString();
      command.approval = {
        ...(command.approval || {}),
        issuedAt: new Date(now).toISOString(),
        expiresAt,
        attempts: 0,
        codeHash: hashApprovalCode(code),
        codeIssuedAt: new Date(now).toISOString(),
        codeExpiresAt: expiresAt,
      };
      command.updatedAt = new Date().toISOString();
      store.updatedAt = command.updatedAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command, code, expiresAt };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `验证码生成失败：${String(error?.message ?? error)}` };
  }
}

/** 主人把工作会话里看到的 6 位码告诉主循环；主循环用它批准 planned → main_approved。 */
export function approveCommand(characterDir, id, code, { by = 'main', note = '' } = {}) {
  const commandId = String(id ?? '').trim();
  const input = String(code ?? '').replace(/[^\d]/g, '').slice(0, 6);
  if (!input) return { ok: false, status: 400, code: 'COMMAND_CODE_REQUIRED', error: '需要主人工作会话里的 6 位验证码' };
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (command.state !== 'planned') return { ok: false, status: 409, code: 'COMMAND_CODE_STATE', error: `命令当前是 ${command.state}，不需要验证码` };
      const approval = command.approval || {};
      if (!approval.codeHash) return { ok: false, status: 409, code: 'COMMAND_CODE_MISSING', error: '还没生成验证码；等工作子系统会话出现' };
      const expires = Date.parse(approval.codeExpiresAt || approval.expiresAt || '');
      if (Number.isFinite(expires) && expires <= Date.now()) {
        return { ok: false, status: 409, code: 'COMMAND_CODE_EXPIRED', error: '验证码已过期；让工作子系统重发' };
      }
      if (Number(approval.attempts) >= 5) return { ok: false, status: 409, code: 'COMMAND_CODE_LOCKED', error: '验证码错误次数过多；重发后再试' };
      const expected = Buffer.from(String(approval.codeHash), 'hex');
      const actual = Buffer.from(hashApprovalCode(input), 'hex');
      if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        command.approval = { ...approval, attempts: (Number(approval.attempts) || 0) + 1 };
        command.updatedAt = new Date().toISOString();
        store.updatedAt = command.updatedAt;
        atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
        return { ok: false, status: 403, code: 'COMMAND_CODE_INVALID', error: '验证码不对', hint: '只输入工作会话里显示的 6 位数字' };
      }
      command.approval = { ...approval, approvedAt: new Date().toISOString(), by: String(by).slice(0, 40), attempts: Number(approval.attempts) || 0 };
      pushTransition(command, 'main_approved', 'main', note || 'owner code verified');
      store.updatedAt = command.updatedAt;
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, command };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_WRITE', error: `验证码批准失败：${String(error?.message ?? error)}` };
  }
}

/**
 * 归档一条**已结束**的命令（R37）：先写归档文件，成功后再从命令表移除。
 * 只支持 done / failed / cancelled；活跃命令一律拒绝（避免把待办归档掉）。
 * 归档不删数据：`<charDir>/subsystems/commands-archive.json` 保留完整命令。
 */
export function archiveCommand(characterDir, id) {
  const commandId = String(id ?? '').trim();
  if (!commandId) return { ok: false, status: 400, code: 'COMMAND_ID', error: '缺少命令 id' };
  if (!characterDir) return { ok: false, status: 400, code: 'COMMAND_NO_CHARACTER', error: '还没有当前角色' };
  const file = commandsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(characterDir);
      const command = store.items.find((item) => item.id === commandId);
      if (!command) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND', error: '命令不存在' };
      if (!TERMINAL_STATES.includes(command.state)) {
        return {
          ok: false, status: 409, code: 'COMMAND_NOT_TERMINAL',
          error: `命令当前是 ${command.state}，只有完成 / 失败 / 取消的命令能归档`,
          hint: '活跃命令请先完成或取消，不要直接归档',
        };
      }
      const archiveFile = archivePath(characterDir);
      const archiveRaw = readJson(archiveFile, null);
      const archivedItems = Array.isArray(archiveRaw?.items) ? archiveRaw.items : [];
      const already = archivedItems.some((item) => item?.id === commandId);
      if (!already) {
        archivedItems.push({ ...command, archivedAt: new Date().toISOString() });
        atomicWrite(archiveFile, `${JSON.stringify({ version: 1, items: archivedItems.slice(-2000) }, null, 2)}\n`);
      }
      // 归档写成功后才从命令表移除：任何一步失败都不会丢记录。
      const next = normalizeStore(store);
      next.items = next.items.filter((item) => item.id !== commandId);
      next.updatedAt = new Date().toISOString();
      atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
      return { ok: true, archived: commandId, state: command.state, already };
    });
  } catch (error) {
    return { ok: false, status: 500, code: 'COMMAND_ARCHIVE', error: `归档失败：${String(error?.message ?? error)}` };
  }
}
