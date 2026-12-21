/**
 * @file src/preset-sections.js
 * @role 系统预设按小节拆分/还原/差异（纯文本，不碰文件系统）
 * @exports splitPresetSections, renderPresetSections, orderPresetSections,
 *          presetSectionId, isSafetySection, diffLines, MAX_SECTION_TITLE
 * @note 预设正文来自 dsh/agent-presets/<preset>/agent.cordis.yml 的 persona.prefix。
 *       这里只做文本处理：无覆盖时必须能逐字节还原；有覆盖时只替换被改小节的正文。
 * @ai 改这个文件前：① 不要把行内 【令牌】 之类误判成小节标题（只认行首）；
 *     ② 无覆盖渲染必须和原文完全一致；③ 小节 id 由标题 hash 生成，标题不改就稳定。
 */
import crypto from 'node:crypto';

export const MAX_SECTION_TITLE = 80;
export const PREAMBLE_ID = 'preamble';
export const WHOLE_ID = 'whole';

function normalizeText(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 稳定 id：标题 hash 前 8 位；同标题重复时加 -2/-3。 */
export function presetSectionId(title, used = new Set()) {
  const clean = String(title ?? '').replace(/\s+/g, ' ').trim();
  const base = `sec-${crypto.createHash('sha1').update(clean || 'section').digest('hex').slice(0, 8)}`;
  if (!used.has(base)) { used.add(base); return base; }
  let n = 2;
  while (used.has(`${base}-${n}`)) n += 1;
  const id = `${base}-${n}`;
  used.add(id);
  return id;
}

/** 安全相关小节：改前要二次确认（不是禁止改）。 */
export function isSafetySection(title, body = '') {
  const t = String(title ?? '');
  const b = String(body ?? '');
  if (/安全|工具|边界|记忆|来源|管理员|权限|隐私|令牌|凭据/.test(t)) return true;
  return /令牌|密钥|不能发|不能改|不能操作|不泄露|最高优先级/.test(b);
}

/**
 * 把预设正文拆成小节。
 * 只认**行首**的 【标题】：行内 【令牌】 这类引用不会被切成小节。
 * 第一行是头部（例如 “You are a coding agent…”）时单独成 preamble 小节。
 * @param {string} text
 * @returns {{ok:true, source:string, sections:Array<{id,title,body,raw,safety,startLine,endLine,header}>}}
 */
export function splitPresetSections(text) {
  const source = normalizeText(text);
  const lines = source.split('\n');
  const ranges = [];
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*)【([^】]{1,80})】/.exec(lines[i]);
    if (match) {
      if (current) {
        current.endLine = i - 1;
        ranges.push(current);
      }
      current = { startLine: i, endLine: i, title: match[2].trim(), headerEnd: match[0].length };
    } else if (current) {
      current.endLine = i;
    }
  }
  if (current) ranges.push(current);

  if (!ranges.length) {
    const body = source.trim();
    return {
      ok: true,
      source,
      sections: [{
        id: WHOLE_ID,
        title: '整份预设',
        body,
        raw: source,
        safety: true,
        startLine: 0,
        endLine: Math.max(0, lines.length - 1),
        header: '',
      }],
    };
  }

  const used = new Set();
  const sections = [];
  if (ranges[0].startLine > 0) {
    const raw = lines.slice(0, ranges[0].startLine).join('\n');
    sections.push({
      id: PREAMBLE_ID,
      title: '预设开头',
      body: raw.trim(),
      raw,
      safety: true,
      startLine: 0,
      endLine: ranges[0].startLine - 1,
      header: '',
    });
  }
  for (const range of ranges) {
    const headerLine = lines[range.startLine] ?? '';
    const afterHeader = headerLine.slice(range.headerEnd);
    const rest = lines.slice(range.startLine + 1, range.endLine + 1);
    const body = [afterHeader, ...rest].join('\n').trim();
    sections.push({
      id: presetSectionId(range.title, used),
      title: range.title,
      body,
      raw: lines.slice(range.startLine, range.endLine + 1).join('\n'),
      safety: isSafetySection(range.title, body),
      startLine: range.startLine,
      endLine: range.endLine,
      header: headerLine.slice(0, range.headerEnd).trim(),
    });
  }
  return { ok: true, source, sections };
}

/**
 * 按覆盖还原预设。无覆盖时逐字节还原原文；有覆盖时只替换该小节正文。
 * @param {Array} sections splitPresetSections().sections
 * @param {{overrides?:Record<string,string>}} [options]
 */
export function renderPresetSections(sections, { overrides = {} } = {}) {
  const map = overrides && typeof overrides === 'object' ? overrides : {};
  return (Array.isArray(sections) ? sections : []).map((section) => {
    if (!Object.prototype.hasOwnProperty.call(map, section.id)) return section.raw;
    const body = String(map[section.id] ?? '').trim();
    if (section.id === PREAMBLE_ID || section.id === WHOLE_ID) return body;
    return body ? `【${section.title}】\n${body}` : `【${section.title}】`;
  }).join('\n');
}

/** 按 order 重排小节；order 里没有的按原顺序补在后面；未知 id 忽略。 */
export function orderPresetSections(sections, order) {
  const list = Array.isArray(sections) ? sections : [];
  if (!Array.isArray(order) || order.length === 0) return list.slice();
  const byId = new Map(list.map((section) => [section.id, section]));
  const seen = new Set();
  const result = [];
  for (const id of order) {
    const section = byId.get(String(id));
    if (!section || seen.has(section.id)) continue;
    seen.add(section.id);
    result.push(section);
  }
  for (const section of list) if (!seen.has(section.id)) result.push(section);
  return result;
}

/** 行级差异（LCS）；行数过多时退化为逐行标记，避免卡死。 */
export function diffLines(before, after) {
  const a = normalizeText(before).split('\n');
  const b = normalizeText(after).split('\n');
  const limit = 600;
  if (a.length > limit || b.length > limit) {
    const lines = [];
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i += 1) {
      if (a[i] === b[i]) { if (a[i] !== undefined) lines.push({ type: 'same', text: a[i] }); }
      else {
        if (a[i] !== undefined) lines.push({ type: 'del', text: a[i] });
        if (b[i] !== undefined) lines.push({ type: 'add', text: b[i] });
      }
    }
    return { lines, added: lines.filter((l) => l.type === 'add').length, removed: lines.filter((l) => l.type === 'del').length };
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { lines.push({ type: 'same', text: a[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { lines.push({ type: 'del', text: a[i] }); i += 1; }
    else { lines.push({ type: 'add', text: b[j] }); j += 1; }
  }
  while (i < a.length) { lines.push({ type: 'del', text: a[i] }); i += 1; }
  while (j < b.length) { lines.push({ type: 'add', text: b[j] }); j += 1; }
  return { lines, added: lines.filter((l) => l.type === 'add').length, removed: lines.filter((l) => l.type === 'del').length };
}
