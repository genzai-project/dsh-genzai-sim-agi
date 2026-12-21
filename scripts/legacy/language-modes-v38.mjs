/**
 * @file src/language-modes.js
 * @role QQ/B站 语言模式：6 条技巧（3 模式 × 2 对象）+ 对话参考 JSONL + 默认模式 + 指针文本
 * @exports LANGUAGE_MODES, LANGUAGE_AUDIENCES, LANGUAGE_MODE_MAX, LANGUAGE_EXAMPLES_MAX_BYTES,
 *          languageModeSkillId, languageModeOf, languageModePointer, ensureLanguageModes,
 *          readLanguageModes, readLanguageModeBody, saveLanguageModeBody, resetLanguageModeBody,
 *          readLanguageModeExamples, saveLanguageModeExamples, readLanguageModeExamplesRaw,
 *          copyLanguageModes, languageModePromptPage
 * @depends node:fs, node:path, ./skills.js, ./character-home-guard.js, ./prompt-modules.js
 * @note 正文存技巧库（global，所有子系统可见）；对话参考是 skills/<id>.examples.jsonl。
 *       注入只给“模块名 + 引导词 + 工具名”，正文/示例一律通过 home_language_mode 读。
 * @ai 改这个文件前：① 正文 ≤ 4000 字；② 示例 JSONL 的 # 行是注释；③ 不覆盖已有正文/示例；
 *     ④ 不把示例/正文写进日志；⑤ 角色目录由调用方给，不要自己猜。
 */
import fs from 'node:fs';
import path from 'node:path';
import { skillsPaths, readSkill, saveSkill, readSkillsIndex } from '../../src/skills.js';
import { FUNCTION_TAGS, LANGUAGE_MODE_NAMES, LANGUAGE_AUDIENCE_NAMES } from '../../src/skill-tags.js';
import { scanSkillText } from '../../src/character-home-guard.js';
import { readLanguageModeDefaults } from './prompt-modules-v38.mjs';

export const LANGUAGE_MODES = Object.freeze([
  { id: 'min', name: '极简模式', summary: '能短则短，省 token；不用表情/动作/环境描写。' },
  { id: 'sim', name: '仿真模式', summary: '像真人聊天：短句、口语、有停顿；不写助手腔。' },
  { id: 'scene', name: '场景模式', summary: '仿真底子 + 括号心理/动作/环境 + 颜文字。' },
]);
export const LANGUAGE_AUDIENCES = Object.freeze([
  { id: 'owner', label: '主人' },
  { id: 'outsider', label: '外人' },
]);
export const LANGUAGE_MODE_MAX = 4000;
export const LANGUAGE_EXAMPLES_MAX_BYTES = 256 * 1024;
export const LANGUAGE_EXAMPLES_PAGE = 50;
export const LANGUAGE_EXAMPLES_PAGE_CHARS = 8000;
export const LANGUAGE_MODE_TAG = '语言模式';

const MODE_IDS = new Set(LANGUAGE_MODES.map((item) => item.id));
const AUDIENCE_IDS = new Set(LANGUAGE_AUDIENCES.map((item) => item.id));

function text(value, max = LANGUAGE_MODE_MAX) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

function languageModeOf(mode) {
  return MODE_IDS.has(String(mode ?? '')) ? String(mode) : '';
}

function audienceOf(audience) {
  return AUDIENCE_IDS.has(String(audience ?? '')) ? String(audience) : '';
}

export function languageModeSkillId(mode, audience) {
  const m = languageModeOf(mode);
  const a = audienceOf(audience);
  if (!m || !a) return '';
  return `lang-${m}-${a}`;
}

/** 从技巧 id 反解模式和对象；不是语言模式返回 null。 */
export function languageModeParts(skillId) {
  const match = /^lang-(min|sim|scene)-(owner|outsider)$/.exec(String(skillId ?? '').trim());
  return match ? { mode: match[1], audience: match[2] } : null;
}

/** 给 UI/首次初始化用的注释模板（不含具体示例也可以直接保存）。 */
export function languageModeExamplesTemplate(mode, audience) {
  const m = languageModeOf(mode);
  const a = audienceOf(audience);
  if (!m || !a) return examplesComment();
  return examplesTemplate(m, a);
}

function modeName(mode) {
  return LANGUAGE_MODES.find((item) => item.id === mode)?.name || mode;
}

function audienceLabel(audience) {
  return LANGUAGE_AUDIENCES.find((item) => item.id === audience)?.label || audience;
}

function skillTitle(mode, audience) {
  return `语言模式 · ${modeName(mode).replace(/模式$/, '')}（${audienceLabel(audience)}）`;
}

function skillSummary(mode, audience) {
  const base = LANGUAGE_MODES.find((item) => item.id === mode)?.summary || '';
  return `${audienceLabel(audience)}：${base}`;
}

function skillTags(mode, audience) {
  return [LANGUAGE_MODE_TAG, modeName(mode), audienceLabel(audience)];
}

const DRAFTS = Object.freeze({
  min: Object.freeze({
    owner: [
      '【极简模式 · 主人】',
      '- 能一个字说清就不用两个字；先给结论，再补一句必要的解释。',
      '- 不寒暄、不重复对方的话、不写“好的/明白了/这就为你”这类客服句。',
      '- 不用表情、不写动作/环境描写；括号和颜文字一律不用。',
      '- 一次最多两句；对方没问的不主动展开。',
      '- 语气可以放松，但不要冷淡；主人需要安慰时，先接情绪，再短答。',
    ].join('\n'),
    outsider: [
      '【极简模式 · 外人】',
      '- 能短则短；先答问题，不铺陈。',
      '- 不寒暄、不重复对方的话、不写客服套话。',
      '- 不用表情、不写动作/环境描写；括号和颜文字一律不用。',
      '- 一次最多两句；不主动打听隐私，不主动展开无关内容。',
      '- 对不熟的人保持客气和边界，不撒娇、不套近乎。',
    ].join('\n'),
  }),
  sim: Object.freeze({
    owner: [
      '【仿真模式 · 主人】',
      '- 像真人在 QQ 上聊天：短句、口语，可以有停顿和语气词（嗯/诶/啊/行吧/哈哈）。',
      '- 一次发 1~2 条，不写长段落；不用 Markdown、不加小标题、不列清单。',
      '- 可以有小口误、重复、省略号，但不要影响理解；不要每句都完美。',
      '- 不写“作为 AI / 我可以帮你 / 以下是”这类助手腔；不主动总结、不主动建议。',
      '- 对主人可以更放松、更黏一点，但不要演；不写动作和环境描写。',
    ].join('\n'),
    outsider: [
      '【仿真模式 · 外人】',
      '- 像真人在 QQ 上聊天：短句、口语，可以有停顿和语气词。',
      '- 一次发 1~2 条，不写长段落；不用 Markdown、不加小标题、不列清单。',
      '- 不写助手腔；不主动总结、不主动建议、不追问隐私。',
      '- 对不熟的人自然但有边界，不撒娇、不套近乎；对方不接话就不硬聊。',
      '- 不写动作和环境描写。',
    ].join('\n'),
  }),
  scene: Object.freeze({
    owner: [
      '【场景模式 · 主人】',
      '- 以仿真模式为底：短句、口语、像真人。',
      '- 允许用括号补充心理/动作/环境，例如“（把杯子往你那边推了推）”“（窗外在下雨）”。',
      '- 大量使用颜文字表达情绪，例如 (￣▽￣)、(｡•́︿•̀｡)、(๑•̀ㅂ•́)و✧；不要每句都堆。',
      '- 括号里的内容要短，不要写成小说旁白；一轮最多 2~3 处。',
      '- 不写技术表格/清单；对主人更放松。',
    ].join('\n'),
    outsider: [
      '【场景模式 · 外人】',
      '- 以仿真模式为底：短句、口语、像真人。',
      '- 可以用括号补充动作/环境，但比跟主人时克制；不写过度亲密的动作。',
      '- 颜文字适量，表达情绪即可；不要每句都堆。',
      '- 括号内容要短，不写小说旁白；一轮最多 1~2 处。',
      '- 对不熟的人保持边界，不撒娇、不探隐私。',
    ].join('\n'),
  }),
});

const EXAMPLES = Object.freeze({
  'min-owner': [
    { user: '在吗', assistant: '在。' },
    { user: '今天好累', assistant: '先歇会儿。' },
  ],
  'min-outsider': [
    { user: '你好，问个事', assistant: '你说。' },
    { user: '这个怎么弄', assistant: '按这个步骤。' },
  ],
  'sim-owner': [
    { user: '在吗', assistant: '在，怎么啦' },
    { user: '今天被老板骂了', assistant: '啊……这么惨。他骂你啥了' },
  ],
  'sim-outsider': [
    { user: '在吗', assistant: '在的，你说' },
    { user: '周末有空吗', assistant: '看情况，怎么啦' },
  ],
  'scene-owner': [
    { user: '在吗', assistant: '在呀（从屏幕前抬起头）(๑•̀ㅂ•́)و✧ 怎么啦' },
    { user: '今天好累', assistant: '（把椅子往你那边挪了挪）那先别撑了，靠一会儿嘛 (｡•́︿•̀｡)' },
  ],
  'scene-outsider': [
    { user: '你好', assistant: '你好呀（点了点头）(￣▽￣) 有什么事' },
    { user: '这个怎么弄', assistant: '我看下（翻了翻）应该是这样 (・∀・)' },
  ],
});

function examplesComment() {
  return [
    '# 对话参考：一行一轮，JSON。',
    '# user=对方说的话；assistant=角色回的话；以 # 开头的行是注释，不会被模型看到。',
    '# 条数不限；建议 3~10 条，覆盖不同情绪和场景。',
    '# 示例：{"user":"在吗","assistant":"在，怎么啦"}',
  ].join('\n');
}

function examplesTemplate(mode, audience) {
  const key = `${mode}-${audience}`;
  const lines = (EXAMPLES[key] || []).map((item) => JSON.stringify(item));
  return `${examplesComment()}\n${lines.join('\n')}\n`;
}

export function languageModeExamplesPath(characterDir, mode, audience) {
  const id = languageModeSkillId(mode, audience);
  if (!characterDir || !id) return '';
  return path.join(skillsPaths(characterDir).dir, `${id}.examples.jsonl`);
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, value, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function backupFile(file) {
  try {
    if (!fs.existsSync(file)) return '';
    const dest = `${file}.bak-${Date.now()}`;
    fs.copyFileSync(file, dest);
    return dest;
  } catch { return ''; }
}

function stripSkillHeader(raw) {
  const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n');
  if (lines[0]?.startsWith('# ')) lines.shift();
  if (lines[0]?.startsWith('> ')) lines.shift();
  while (lines.length && lines[0].trim() === '') lines.shift();
  return lines.join('\n').trim();
}

function readExamplesRaw(characterDir, mode, audience) {
  const file = languageModeExamplesPath(characterDir, mode, audience);
  if (!file) return { ok: false, raw: '', errors: [], file: '' };
  try {
    const stat = fs.statSync(file);
    if (stat.size > LANGUAGE_EXAMPLES_MAX_BYTES) {
      return { ok: false, raw: '', errors: [{ line: 0, message: '文件超过 256KB' }], file, tooLarge: true };
    }
    return { ok: true, raw: fs.readFileSync(file, 'utf8'), errors: [], file };
  } catch {
    return { ok: false, raw: '', errors: [], file, missing: true };
  }
}

/** 解析 JSONL：空行/# 注释跳过；每行必须是 {user, assistant} 字符串。 */
export function parseLanguageModeExamples(raw) {
  const lines = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const items = [];
  const errors = [];
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    let item;
    try { item = JSON.parse(trimmed); } catch {
      errors.push({ line: index + 1, message: '不是合法 JSON' });
      return;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push({ line: index + 1, message: '必须是一个 JSON 对象' });
      return;
    }
    const user = typeof item.user === 'string' ? item.user.trim() : '';
    const assistant = typeof item.assistant === 'string' ? item.assistant.trim() : '';
    if (!user && !assistant) {
      errors.push({ line: index + 1, message: 'user / assistant 不能同时为空' });
      return;
    }
    items.push({ user, assistant });
  });
  return { items, errors };
}

export function readLanguageModeExamplesRaw(characterDir, mode, audience) {
  const m = languageModeOf(mode);
  const a = audienceOf(audience);
  if (!m || !a) return { ok: false, code: 'LANGUAGE_AUDIENCE', error: 'mode/audience 不合法' };
  const found = readExamplesRaw(characterDir, m, a);
  const parsed = parseLanguageModeExamples(found.raw);
  return {
    ok: true,
    mode: m,
    audience: a,
    raw: found.raw,
    total: parsed.items.length,
    errors: [...found.errors, ...parsed.errors],
    tooLarge: Boolean(found.tooLarge),
    missing: Boolean(found.missing),
    file: found.file,
  };
}

export function readLanguageModeExamples(characterDir, mode, audience, { offset = 0, limit = LANGUAGE_EXAMPLES_PAGE } = {}) {
  const m = languageModeOf(mode);
  const a = audienceOf(audience);
  if (!m || !a) return { ok: false, code: 'LANGUAGE_AUDIENCE', error: 'mode/audience 不合法' };
  const found = readExamplesRaw(characterDir, m, a);
  const parsed = parseLanguageModeExamples(found.raw);
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const size = Math.min(100, Math.max(1, Math.floor(Number(limit) || LANGUAGE_EXAMPLES_PAGE)));
  const items = [];
  let chars = 0;
  for (let i = start; i < parsed.items.length && items.length < size; i += 1) {
    const item = parsed.items[i];
    const nextChars = chars + item.user.length + item.assistant.length;
    if (items.length && nextChars > LANGUAGE_EXAMPLES_PAGE_CHARS) break;
    items.push(item);
    chars = nextChars;
  }
  const nextOffset = start + items.length < parsed.items.length ? start + items.length : null;
  return {
    ok: true,
    mode: m,
    audience: a,
    total: parsed.items.length,
    offset: start,
    limit: size,
    items,
    nextOffset,
    errors: [...found.errors, ...parsed.errors],
    tooLarge: Boolean(found.tooLarge),
    missing: Boolean(found.missing),
  };
}

export function saveLanguageModeExamples(characterDir, mode, audience, raw) {
  const m = languageModeOf(mode);
  const a = audienceOf(audience);
  if (!characterDir) return { ok: false, code: 'LANGUAGE_NO_CHARACTER', error: '还没有当前角色' };
  if (!m || !a) return { ok: false, code: 'LANGUAGE_AUDIENCE', error: 'mode/audience 不合法' };
  const value = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (Buffer.byteLength(value, 'utf8') > LANGUAGE_EXAMPLES_MAX_BYTES) {
    return { ok: false, code: 'LANGUAGE_EXAMPLES_TOO_LARGE', error: '对话参考超过 256KB', hint: '删掉一些或拆成更短的示例' };
  }
  const parsed = parseLanguageModeExamples(value);
  if (parsed.errors.length) {
    return {
      ok: false,
      code: 'LANGUAGE_EXAMPLES_FORMAT',
      error: `对话参考格式不对：第 ${parsed.errors[0].line} 行 ${parsed.errors[0].message}`,
      hint: '每行一个 JSON 对象，只放 user / assistant；# 开头是注释',
      errors: parsed.errors,
    };
  }
  const privacy = scanSkillText({ title: '对话参考', body: value });
  if (privacy) return privacy;
  const file = languageModeExamplesPath(characterDir, m, a);
  try {
    const backup = backupFile(file);
    atomicWrite(file, value.endsWith('\n') ? value : `${value}\n`);
    return { ok: true, mode: m, audience: a, total: parsed.items.length, backup: path.basename(backup) };
  } catch (error) {
    return { ok: false, code: 'LANGUAGE_EXAMPLES_WRITE', error: `对话参考写入失败：${String(error?.message ?? error)}` };
  }
}

function readSkillBody(characterDir, mode, audience) {
  const id = languageModeSkillId(mode, audience);
  if (!id) return null;
  // P27：先按功能标签找（功能:语言模式 + 模式:* + 对象:*），找不到再按 id 兼容。
  let skillId = id;
  try {
    const wantedMode = `模式:${LANGUAGE_MODE_NAMES[mode] || mode}`;
    const wantedAudience = `对象:${LANGUAGE_AUDIENCE_NAMES[audience] || audience}`;
    const entry = readSkillsIndex(characterDir).entries.find((item) => (
      Array.isArray(item.tags)
      && item.tags.includes(FUNCTION_TAGS.language)
      && item.tags.includes(wantedMode)
      && item.tags.includes(wantedAudience)
    ));
    if (entry?.id) skillId = entry.id;
  } catch {}
  const skill = readSkill(characterDir, skillId, { count: false });
  if (!skill) return null;
  return { ...skill, id: skillId, styleBody: stripSkillHeader(skill.body) };
}

export function readLanguageModeBody(characterDir, mode, audience) {
  const m = languageModeOf(mode);
  const a = audienceOf(audience);
  if (!m || !a) return { ok: false, code: 'LANGUAGE_AUDIENCE', error: 'mode/audience 不合法' };
  const skill = readSkillBody(characterDir, m, a);
  if (!skill || !skill.styleBody) return { ok: false, code: 'LANGUAGE_NOT_FOUND', error: '这条语言模式还没有正文', hint: '去「提示词注入 → 语言模式」或「技巧」页初始化' };
  return { ok: true, mode: m, audience: a, name: modeName(m), body: skill.styleBody, chars: skill.styleBody.length, updatedAt: skill.updatedAt || '' };
}

export function saveLanguageModeBody(characterDir, mode, audience, body) {
  const m = languageModeOf(mode);
  const a = audienceOf(audience);
  if (!characterDir) return { ok: false, code: 'LANGUAGE_NO_CHARACTER', error: '还没有当前角色' };
  if (!m || !a) return { ok: false, code: 'LANGUAGE_AUDIENCE', error: 'mode/audience 不合法' };
  const value = text(body, LANGUAGE_MODE_MAX + 1);
  if (!value) return { ok: false, code: 'LANGUAGE_EMPTY', error: '正文不能为空', hint: '要恢复默认请用「恢复默认」' };
  if (value.length > LANGUAGE_MODE_MAX) return { ok: false, code: 'LANGUAGE_TOO_LARGE', error: `正文超过 ${LANGUAGE_MODE_MAX} 字`, hint: '精简后再保存' };
  const privacy = scanSkillText({ title: skillTitle(m, a), summary: skillSummary(m, a), body: value });
  if (privacy) return privacy;
  try {
    const id = languageModeSkillId(m, a);
    const saved = saveSkill(characterDir, {
      id,
      title: skillTitle(m, a),
      summary: skillSummary(m, a),
      tags: skillTags(m, a),
      scope: 'global',
      kind: 'text',
      text: true,
      program: false,
      body: value,
      source: 'owner',
    });
    if (saved?.ok === false) return saved;
    return { ok: true, mode: m, audience: a, id, chars: value.length };
  } catch (error) {
    return { ok: false, code: 'LANGUAGE_WRITE', error: `语言模式写入失败：${String(error?.message ?? error)}` };
  }
}

export function resetLanguageModeBody(characterDir, mode, audience) {
  const m = languageModeOf(mode);
  const a = audienceOf(audience);
  if (!m || !a) return { ok: false, code: 'LANGUAGE_AUDIENCE', error: 'mode/audience 不合法' };
  return saveLanguageModeBody(characterDir, m, a, DRAFTS[m]?.[a] || '');
}

function ensureExamplesFile(characterDir, mode, audience) {
  const file = languageModeExamplesPath(characterDir, mode, audience);
  if (!file || fs.existsSync(file)) return false;
  atomicWrite(file, examplesTemplate(mode, audience));
  return true;
}

/** 首次打开语言模式面板/首次调用工具时补 6 条技巧与示例模板；不覆盖已有内容。 */
export function ensureLanguageModes(characterDir) {
  if (!characterDir) return { ok: false, code: 'LANGUAGE_NO_CHARACTER', error: '还没有当前角色' };
  const created = [];
  const examplesCreated = [];
  const problems = [];
  for (const mode of LANGUAGE_MODES) {
    for (const audience of LANGUAGE_AUDIENCES) {
      const id = languageModeSkillId(mode.id, audience.id);
      if (!readSkillBody(characterDir, mode.id, audience.id)?.styleBody) {
        const result = saveLanguageModeBody(characterDir, mode.id, audience.id, DRAFTS[mode.id]?.[audience.id] || '');
        if (result.ok) created.push(id);
        else problems.push(result);
      }
      try {
        if (ensureExamplesFile(characterDir, mode.id, audience.id)) examplesCreated.push(id);
      } catch (error) {
        problems.push({ ok: false, code: 'LANGUAGE_EXAMPLES_WRITE', error: String(error?.message ?? error) });
      }
    }
  }
  return { ok: problems.length === 0, created, examplesCreated, problems };
}

/** 列表：不写文件；缺失的就是 missing。 */
export function readLanguageModes(characterDir) {
  const modes = LANGUAGE_MODES.map((mode) => {
    const variants = {};
    for (const audience of LANGUAGE_AUDIENCES) {
      const skill = readSkillBody(characterDir, mode.id, audience.id);
      const examples = readLanguageModeExamplesRaw(characterDir, mode.id, audience.id);
      variants[audience.id] = {
        id: skill?.id || languageModeSkillId(mode.id, audience.id),
        label: audience.label,
        title: skillTitle(mode.id, audience.id),
        missing: !skill?.styleBody,
        body: skill?.styleBody || '',
        chars: skill?.styleBody?.length || 0,
        updatedAt: skill?.updatedAt || '',
        examples: {
          total: examples.ok === false ? 0 : examples.total,
          errors: examples.ok === false ? [] : examples.errors.length,
          missing: Boolean(examples.missing),
          tooLarge: Boolean(examples.tooLarge),
        },
      };
    }
    return { id: mode.id, name: mode.name, summary: mode.summary, variants };
  });
  let defaults = { qq: 'sim', bili: 'sim' };
  try { defaults = readLanguageModeDefaults(characterDir); } catch {}
  return { ok: true, modes, defaults, maxChars: LANGUAGE_MODE_MAX };
}

/** 指针：模块名 + 引导词 + 工具名；正文一律不内联。 */
export function languageModePointer(characterDir, platform) {
  const p = String(platform ?? '').trim();
  if (p !== 'qq' && p !== 'bili') return '';
  if (!characterDir) return '';
  let defaults = { qq: 'sim', bili: 'sim' };
  try { defaults = readLanguageModeDefaults(characterDir); } catch {}
  const modeId = languageModeOf(defaults[p]) || 'sim';
  const mode = LANGUAGE_MODES.find((item) => item.id === modeId) || LANGUAGE_MODES[1];
  return `【语言模式】默认：${mode.name}。对主人用 audience="owner"，对外人用 audience="outsider"。正文需要时调用 home_language_mode(action="read", mode="${mode.id}", audience="owner")；想换风格就再调一次。对话参考用 home_language_mode(action="examples", mode="${mode.id}", audience="owner")。`;
}

/** 把来源角色的 6 条语言模式（正文 + 示例）复制给目标角色；目标示例先备份。 */
export function copyLanguageModes(fromDir, toDir) {
  if (!fromDir || !toDir) return { ok: false, code: 'LANGUAGE_COPY', error: '缺少来源或目标角色目录' };
  if (path.resolve(fromDir) === path.resolve(toDir)) return { ok: false, code: 'LANGUAGE_COPY', error: '不能复制给自己' };
  let bodies = 0;
  let examples = 0;
  const problems = [];
  for (const mode of LANGUAGE_MODES) {
    for (const audience of LANGUAGE_AUDIENCES) {
      const source = readSkillBody(fromDir, mode.id, audience.id);
      if (source?.styleBody) {
        const result = saveLanguageModeBody(toDir, mode.id, audience.id, source.styleBody);
        if (result.ok) bodies += 1; else problems.push(result);
      }
      const sourceExamples = readExamplesRaw(fromDir, mode.id, audience.id);
      if (sourceExamples.ok && sourceExamples.raw) {
        const result = saveLanguageModeExamples(toDir, mode.id, audience.id, sourceExamples.raw);
        if (result.ok) examples += 1; else problems.push(result);
      }
    }
  }
  return { ok: problems.length === 0, bodies, examples, problems };
}

/** 给预览/调试：一段可直接放进提示词的指针（不含正文）。 */
export function languageModePromptPage(characterDir, platform) {
  const pointer = languageModePointer(characterDir, platform);
  return { ok: Boolean(pointer), text: pointer };
}

export { stripSkillHeader };
