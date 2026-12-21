/**
 * @file src/skill-sanitize.js
 * @role P76-S7（R22）技巧沉淀的确定性敏感串筛查/脱敏（纯函数，不读盘、不调模型）
 * @exports SKILL_SENSITIVE_KINDS, findSkillSensitivity, redactSkillText, inspectSkillPayload,
 *          describeSkillProblems, assertSkillPayloadSafe, SkillSensitivityError
 * @depends ./privacy.js（唯一权威的密钥/隐私正则；这里只补技巧场景的 Authorization/token 赋值/验证码/聊天转写形态）
 * @note 保存前：saveSkill() 先用 assertSkillPayloadSafe(payload) → 命中即抛 SkillSensitivityError（code=SKILL_SENSITIVE），
 *       不写任何文件、错误文案不回显敏感原文；宿主路由把它的 problems 映射为 400。
 *       读侧：索引/列表/检索/渲染经 redactSkillText 脱敏元数据，readSkill 对 body/code 脱敏，旧数据里已有的明显敏感串不读出。
 *       局限：只认确定性正则/行形状（标签+内容、成段「某人：…」），不懂语义；转述/改写/无标记的隐私仍可能漏过，
 *       靠提示词（不存密码/验证码/密钥/聊天原文/隐私）与主人把关。不是完整 DLP。
 */
import { scanText } from './privacy.js';

/** 命中类别 → 给人看的短标签（只写类别，不含原文）。 */
export const SKILL_SENSITIVE_KINDS = Object.freeze({
  secret: '密钥/令牌',
  password: '密码/口令',
  verification_code: '验证码',
  authorization: 'Authorization 认证头',
  token: '令牌/密钥赋值',
  chat_transcript: '聊天原文/隐私对话',
});

const PRIVACY_SECRET_KIND = Object.freeze({
  password: 'password',
  otp: 'verification_code',
  bearer: 'token',
  cookie: 'token',
  'qq-token': 'token',
});

/** 技术说明里常用的「标签：内容」行，不当作聊天转写的说话人。 */
const STRUCTURAL_LABELS = new Set([
  '步骤', '注意事项', '注意点', '注意', '验证', '验证点', '检查点', '验证方式', '自验', '测试',
  '现象', '原因', '根因', '原因分析', '修法', '修复', '修复方法', '修复方式', '方法', '做法', '办法', '解决办法', '解决方案',
  '经验', '技巧', '技巧名', '小技巧', '心得', '教训', '要点', '重点', '关键', '原则', '规则', '结论', '总结',
  '适用', '适用软件', '适用范围', '适用窗口', '窗口特征', '窗口', '界面', '软件', '软件名', '程序', '程序名', '工具', '系统', '适用系统', '适用版本', '版本',
  '何时用', 'whentouse', 'when', '标签', '读者', '前提', '条件', '限制', '风险', '残留风险', '风险提示', '回滚', '回滚方案', '回退', '回退方案',
  '备注', '附注', '补充', '说明', '提示', '小提示', '安全提示', '结果', '结果验证', '预期', '预期结果', '目标', '目的',
  '路径', '位置', '入口', '菜单', '菜单路径', '按钮', '按钮名', '操作', '操作步骤', '流程', '示例', '例子', '例如', '比如', '举例',
  '参数', '输入', '输出', '返回值', '命令', '快捷键', '文件名', '报错', '错误', '错误信息', '错误码', '错误提示',
  '背景', '场景', '问题', '症状', '思路', '原理', '对比', '区别', '联系', '参考', '链接', '地址', '来源', '时间', '日期',
  '下一步', '后续', '边界', '安全', '安全边界', '额度', '费用', '审计', '授权', '租约', '审批', '兜底', '备用', '替代', '替代方案',
  '标题', '摘要', '正文', '名称', '保存', '读取', '检索', '索引', '书号', 'id', 'tags', 'readers', 'kind', 'note', 'tip', 'warning', 'step', 'steps',
  'example', 'examples', 'input', 'output', 'params', 'returns', 'see', 'why', 'how', 'what', 'where',
  // 技巧/认识/记忆类正文里常见的结构标签（不是聊天说话人；新增标签放这里，避免把「标签：内容」误判为聊天转写）。
  '判断', '依据', '改动记录', '改动', '上次自测', '上次自测（待答）', '自测', '认识', '认知', '自我认知', '自我', '偏好', '喜好', '习惯', '事实', '观点',
  '态度', '底线', '雷点', '喜欢', '讨厌', '说话方式', '口头禅', '相处', '相处方式', '关系', '记忆', '经历', '印象', '评价', '证据', '观察',
  '情绪', '反应', '性格', '特点', '特长', '需求', '期待', '愿望', '目标', '计划', '决定', '选择', '承诺', '约定', '规则', '原则', '守则',
  '复盘', '回顾', '更新', '版本记录', '变更', '变更记录', 'todo', '待办', '待答', '问题清单', '答案', '回答', '回应',
]);

const SPEAKER_LINE_RE = /^(?:\[?\d{1,2}:\d{2}(?::\d{2})?\]?\s*)?(?:\[[^\]]{1,12}\]\s*)?([\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9_\-·]{0,11})\s*[：:]\s*(\S.{1,})$/;

/** 技巧场景补充的正则（privacy.js 已覆盖的部分由 scanText().secrets 提供；这里只补它没覆盖/过宽的形态）。 */
const OWN_PATTERNS = Object.freeze([
  // Authorization / Proxy-Authorization 认证头（值 ≥4 个 token 字符；Bearer/Basic 可选）。
  { kind: 'authorization', re: /\b(?:proxy-)?authorization\b["']?\s*[:：=]\s*["']?(?:(?:bearer|basic|token|digest)\s+)?[A-Za-z0-9._~+\/=-]{4,}/gi },
  // Bearer token（privacy 要 16 字符，这里 8 字符也拦）。
  { kind: 'token', re: /\bbearer\s+[A-Za-z0-9._~+\/-]{8,}=*/gi },
  // 常见令牌/密钥赋值（≥6 字符）。
  { kind: 'token', re: /(?<![A-Za-z0-9])(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|api[_-]?key|apikey|client[_-]?secret|app[_-]?secret|secret[_-]?key|private[_-]?key|session[_-]?token|csrf[_-]?token|xsrf[_-]?token|sessdata|bili_jct|buvid3|sessionid|set-cookie|cookie)\b["']?\s*[=:：]\s*["']?[A-Za-z0-9._~+\/-]{6,}=*/gi },
  // 泛化 token= / secret=（要求 ≥8 字符且含数字或长度 ≥16，避免把普通英文说明当密钥）。
  { kind: 'token', re: /(?<![A-Za-z0-9])(?:token|secret)\b["']?\s*[=:：]\s*["']?(?=[A-Za-z0-9._~+\/-]{8,})(?:[A-Za-z0-9._~+\/-]*\d[A-Za-z0-9._~+\/-]*|[A-Za-z0-9._~+\/-]{16,})=?/gi },
  // 中文「令牌是 … / 密钥：…」。
  { kind: 'token', re: /(?:令牌|密钥|秘钥)\s*(?:是|为|[:：=])\s*["']?[A-Za-z0-9._~+\/-]{6,}/g },
  // 密码/口令（冒号/等号形式 + 「是/为/is」形式）。
  { kind: 'password', re: /(?:密码|口令|password|passwd|pwd|passcode)["']?\s*[:：=]\s*["']?[^\s，。；;、]{4,}/gi },
  { kind: 'password', re: /(?:密码|口令|password|passwd|pwd|passcode)["']?\s*(?:是|为|is)\s*["']?[A-Za-z0-9!@#$%^&*._+\-]{4,}/gi },
  // 验证码/动态码/OTP：纯数字 4–8 位，或带分隔符的字母数字码。
  { kind: 'verification_code', re: /(?:验证码|动态码|短信码|短信验证码|校验码|OTP|one[- ]time\s+(?:code|password)|verification\s+code|2fa\s+code)\s*(?:(?:是|为|is)\s*)?[:：=]?\s*["']?\d{4,8}\b/gi },
  { kind: 'verification_code', re: /(?:验证码|动态码|短信码|校验码|OTP|verification\s+code)\s*(?:是|为|is|[:：=])\s*["']?[A-Za-z0-9]{4,8}\b/gi },
  // 显式带了「聊天原文/聊天记录/私聊记录/对话原文…：」标签的内容（整行）。
  { kind: 'chat_transcript', re: /(?:聊天原文|聊天记录|私聊原文|私聊记录|群聊原文|群聊记录|对话原文|对话记录|消息原文|聊天摘录|聊天内容|私聊内容)\s*[:：]\s*[^\n]+/g },
  { kind: 'chat_transcript', re: /\b(?:chat\s+(?:transcript|history|log)|message\s+transcript)\s*:\s*[^\n]+/gi },
  // 引述别人说的话（≥6 字）。
  { kind: 'chat_transcript', re: /(?:她说|他说|对方说|主人说|发来|私聊里说|群里说|消息里说|留言说)\s*[:：，,]?\s*["“「][^"”」\n]{6,}["”」]/g },
]);

function collectRanges(text) {
  const src = String(text ?? '');
  const ranges = [];
  let scan = null;
  try {
    scan = scanText(src);
  } catch {
    scan = null;
  }
  for (const hit of scan?.secrets ?? []) {
    if (hit && Number.isInteger(hit.index) && typeof hit.raw === 'string' && hit.raw.length > 0) {
      ranges.push({ start: hit.index, end: hit.index + hit.raw.length, kind: PRIVACY_SECRET_KIND[hit.kind] || 'secret' });
    }
  }
  for (const pattern of OWN_PATTERNS) {
    pattern.re.lastIndex = 0;
    let match;
    let guard = 0;
    while ((match = pattern.re.exec(src)) !== null) {
      guard += 1;
      if (guard > 5000) break;
      if (!match[0]) { pattern.re.lastIndex += 1; continue; }
      ranges.push({ start: match.index, end: match.index + match[0].length, kind: pattern.kind });
      if (!pattern.re.global) break;
    }
  }
  return ranges;
}

/** 成段的「说话人：内容」行（至少两个不同说话人）才当聊天转写，避免误伤「注意：… / 验证：…」。 */
function transcriptLineIndexes(text) {
  const lines = String(text ?? '').split('\n');
  const candidates = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#') || line.startsWith('```')) continue;
    const match = SPEAKER_LINE_RE.exec(line);
    if (!match) continue;
    const speaker = match[1];
    const body = String(match[2] || '').trim();
    if (body.length < 2) continue;
    const key = speaker.toLowerCase();
    if (STRUCTURAL_LABELS.has(key)) continue;
    if (/^(?:第\s*\d+\s*步|step\s*\d+|\d+[.、)）]|[（(]\d+[)）])\S*$/i.test(speaker)) continue;
    if (/^(?:步骤|step|phase|stage)\s*\d*$/i.test(speaker)) continue;
    if (/(?:步骤|注意|验证|提示|备注|示例|结果|说明|方法|条件|限制|风险)/.test(speaker)) continue;
    candidates.push({ index: i, speaker });
  }
  if (!candidates.length) return [];
  const speakers = new Set(candidates.map((item) => item.speaker));
  return speakers.size >= 2 ? candidates.map((item) => item.index) : [];
}

/**
 * 文本里是否含明显敏感串；返回类别 token 列表（不返回原文）。
 * @param {string} text
 * @returns {string[]}
 */
export function findSkillSensitivity(text) {
  const src = String(text ?? '');
  if (!src.trim()) return [];
  const kinds = [];
  for (const range of collectRanges(src)) {
    if (!kinds.includes(range.kind)) kinds.push(range.kind);
  }
  if (transcriptLineIndexes(src).length >= 2 && !kinds.includes('chat_transcript')) kinds.push('chat_transcript');
  return kinds;
}

/**
 * 把明显敏感串/聊天转写替换成 `[已隐去]`（读侧/索引侧脱敏用；纯函数）。
 * @param {string} text
 * @returns {string}
 */
export function redactSkillText(text) {
  let src = String(text ?? '');
  if (!src) return src;
  const transcript = transcriptLineIndexes(src);
  if (transcript.length >= 2) {
    const lines = src.split('\n');
    for (const index of transcript) {
      if (index >= 0 && index < lines.length) lines[index] = '[已隐去]';
    }
    src = lines.join('\n');
  }
  const ranges = collectRanges(src)
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  if (!ranges.length) return src;
  let out = '';
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) {
      cursor = Math.max(cursor, range.end);
      continue;
    }
    out += `${src.slice(cursor, range.start)}[已隐去]`;
    cursor = range.end;
  }
  out += src.slice(cursor);
  return out;
}

const SKILL_TEXT_FIELDS = Object.freeze(['title', 'summary', 'whenToUse', 'body', 'code', 'inputExample', 'reason']);
const FIELD_LABELS = Object.freeze({
  title: '标题', summary: '摘要', whenToUse: '何时用', body: '正文', code: '程序代码', inputExample: '输入示例', reason: '理由', tags: '标签',
});

/**
 * 保存前检查一件技巧 payload：只看传入的文本字段 + tags，不读盘；返回的问题只含字段名和类别，不含原文。
 * @param {object} payload
 * @returns {{ok:boolean, problems:Array<{field:string,kinds:string[]}>}}
 */
export function inspectSkillPayload(payload = {}) {
  const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const problems = [];
  for (const field of SKILL_TEXT_FIELDS) {
    const value = typeof src[field] === 'string' ? src[field] : '';
    if (!value) continue;
    const kinds = findSkillSensitivity(value);
    if (kinds.length) problems.push({ field, kinds });
  }
  if (Array.isArray(src.tags)) {
    const kinds = [];
    for (const tag of src.tags) {
      for (const kind of findSkillSensitivity(tag)) if (!kinds.includes(kind)) kinds.push(kind);
    }
    if (kinds.length) problems.push({ field: 'tags', kinds });
  }
  return { ok: problems.length === 0, problems };
}

/** 把 problems 变成给人/模型看的结构化错误（不回显敏感原文）。 */
export function describeSkillProblems(problems = []) {
  const list = Array.isArray(problems) ? problems.slice(0, 4) : [];
  const parts = list.map((item) => `${FIELD_LABELS[item?.field] || item?.field || '内容'}（${(item?.kinds || []).map((kind) => SKILL_SENSITIVE_KINDS[kind] || kind).join('、')}）`);
  return {
    ok: false,
    code: 'SKILL_SENSITIVE',
    error: `技巧里有明显敏感内容，未保存${parts.length ? `：${parts.join('；')}` : ''}`,
    hint: '技巧只写通用的适用软件/窗口特征、步骤、验证点、注意事项；不要保存密码/口令、验证码、密钥/令牌、Authorization、聊天原文或隐私内容。删掉这些内容后再保存（已存在的旧技巧读取时也会脱敏）。',
  };
}

/** 保存前校验失败时抛出的错误（带 code=SKILL_SENSITIVE 与安全 problems；message 不含原文）。 */
export class SkillSensitivityError extends Error {
  constructor(problems = []) {
    const info = describeSkillProblems(problems);
    super(info.error);
    this.name = 'SkillSensitivityError';
    this.code = 'SKILL_SENSITIVE';
    this.problems = Array.isArray(problems) ? problems : [];
    this.hint = info.hint;
  }
}

/** 保存前闸门：命中明显敏感串即抛 SkillSensitivityError（fail-closed，调用方不写盘）。 */
export function assertSkillPayloadSafe(payload = {}) {
  const result = inspectSkillPayload(payload);
  if (!result.ok) throw new SkillSensitivityError(result.problems);
  return result;
}
