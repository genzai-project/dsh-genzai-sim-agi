/**
 * @file src/skill-requests.js
 * @role 技巧申请：走 home_command(ask) 通道的结构化 payload（纯逻辑）
 * @exports SKILL_REQUEST_KIND, SKILL_REQUEST_MAX_BYTES, buildSkillRequestPayload,
 *          validateSkillRequestPayload, skillRequestOfCommand, pendingSkillRequests, skillRequestResultLine
 * @depends ./skill-tags.js, ./skill-permissions.js
 * @note 申请本身不落盘：它就是一条 target=main、kind=ask 的命令；
 *       payload.kind='skill-request' 是唯一识别方式。命令表是唯一状态。
 * @ai 改这个文件前：① 不要把正文/代码写进日志；② 总量按 JSON 字节算，不是字符串长度；
 *     ③ 超过 8KB 直接拒绝，别偷偷截断。
 */
import { normalizeTags } from './skill-tags.js';
import { normalizeReaders } from './skill-permissions.js';

export const SKILL_REQUEST_KIND = 'skill-request';
export const SKILL_REQUEST_MAX_BYTES = 8192;
const MAX_TITLE = 60;
const MAX_SUMMARY = 160;
const MAX_WHEN = 40;
const MAX_BODY = 16 * 1024;
const MAX_CODE = 16 * 1024;
const MAX_INPUT_EXAMPLE = 4096;
const MAX_REASON = 400;

function text(value, max) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

function byteLength(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value ?? null), 'utf8');
}

export function validateSkillRequestPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, code: 'SKILL_REQUEST_SHAPE', error: '申请内容必须是对象', hint: '按 home_skill(request) 的字段提交' };
  }
  if (payload.kind !== SKILL_REQUEST_KIND) {
    return { ok: false, code: 'SKILL_REQUEST_KIND', error: '这不是技巧申请', hint: `payload.kind 必须是 ${SKILL_REQUEST_KIND}` };
  }
  if (!String(payload.title ?? '').trim()) {
    return { ok: false, code: 'SKILL_REQUEST_TITLE', error: '申请缺少标题', hint: '标题要能一眼判断“这招该不该用”' };
  }
  const hasText = Boolean(String(payload.body ?? '').trim());
  const hasCode = Boolean(String(payload.code ?? '').trim());
  if (!hasText && !hasCode) {
    return { ok: false, code: 'SKILL_REQUEST_EMPTY', error: '申请至少要带正文或程序', hint: '文本写步骤，程序写纯函数' };
  }
  if (byteLength(payload) > SKILL_REQUEST_MAX_BYTES) {
    return {
      ok: false,
      code: 'SKILL_REQUEST_TOO_LARGE',
      error: `申请超过 ${SKILL_REQUEST_MAX_BYTES} 字节`,
      hint: '精简正文/代码；或让主循环直接写一条技巧',
    };
  }
  return { ok: true };
}

/**
 * 归一申请 payload；返回 `{ok:true,payload}` 或结构化失败。
 * @param {object} input home_skill(request) 的字段
 * @param {{requester?:string, requesterKey?:string, now?:number}} meta
 */
export function buildSkillRequestPayload(input = {}, { requester = 'work', requesterKey = '', now = Date.now() } = {}) {
  const payload = {
    kind: SKILL_REQUEST_KIND,
    requester: ['qq', 'wechat', 'bili', 'work', 'main'].includes(String(requester ?? '')) ? String(requester) : 'work',
    requesterKey: text(requesterKey, 120),
    title: text(input.title, MAX_TITLE),
    summary: text(input.summary, MAX_SUMMARY),
    whenToUse: text(input.whenToUse, MAX_WHEN),
    tags: normalizeTags(input.tags),
    body: text(input.body, MAX_BODY),
    code: text(input.code, MAX_CODE),
    inputExample: text(input.inputExample, MAX_INPUT_EXAMPLE),
    readers: normalizeReaders(input.readers, input.scope),
    permissions: Math.max(0, Math.min(3, Math.round(Number(input.permissions ?? (String(input.code ?? '').trim() ? 1 : 0))) || 0)),
    reason: text(input.reason, MAX_REASON),
    requestedAt: new Date(Number(now) || Date.now()).toISOString(),
  };
  const problem = validateSkillRequestPayload(payload);
  if (!problem.ok) return problem;
  return { ok: true, payload };
}

/** 一条命令 → 技巧申请 payload；不是技巧申请返回 null。 */
export function skillRequestOfCommand(command) {
  const payload = command?.payload;
  if (!payload || typeof payload !== 'object') return null;
  if (payload.kind !== SKILL_REQUEST_KIND) return null;
  return payload;
}

/** 还等主循环审的申请。 */
export function pendingSkillRequests(commands) {
  return (Array.isArray(commands) ? commands : [])
    .filter((command) => command && command.kind === 'ask' && String(command.state) === 'planned')
    .filter((command) => skillRequestOfCommand(command))
    .map((command) => ({ command, request: skillRequestOfCommand(command) }));
}

/** 已处理（done/failed/cancelled）的技巧申请；按回答时间倒序。 */
export function resolvedSkillRequests(commands, { key = '', all = false, limit = 20 } = {}) {
  const wanted = String(key ?? '').trim();
  return (Array.isArray(commands) ? commands : [])
    .filter((command) => command && command.kind === 'ask' && skillRequestOfCommand(command))
    .filter((command) => ['done', 'failed', 'cancelled'].includes(String(command.state)))
    .filter((command) => all || String(command.payload?.requesterKey ?? '') === wanted)
    .sort((a, b) => String(b.answerAt || b.updatedAt || '').localeCompare(String(a.answerAt || a.updatedAt || '')))
    .slice(0, Math.max(1, Math.round(Number(limit) || 20)));
}

/** 申请方醒来看到的一行结果。 */
export function skillRequestResultLine(command) {
  const request = skillRequestOfCommand(command);
  if (!request) return '';
  const title = String(request.title || '').trim();
  const answer = String(command?.answer ?? command?.note ?? '').trim();
  const done = String(command?.state) === 'done';
  const failed = String(command?.state) === 'failed' || String(command?.state) === 'cancelled';
  if (!done && !failed) return '';
  const no = String(command?.skillNo ?? '').trim();
  const rejected = /^未通过/.test(answer) || command?.payload?.decision === 'rejected';
  const head = failed
    ? (String(command?.state) === 'cancelled' ? '已取消' : '未通过')
    : (rejected ? '未通过' : `通过${no ? ` ${no}` : ''}`);
  return `【技巧申请】${head}：${title}${answer ? `（${answer.replace(/^未通过[：:]\s*/, '').slice(0, 160)}）` : ''}`;
}
