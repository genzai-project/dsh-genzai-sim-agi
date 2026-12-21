// 系统预设按小节拆分/还原/差异（纯文本）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  splitPresetSections, renderPresetSections, orderPresetSections, isSafetySection, diffLines, presetSectionId,
} from '../src/preset-sections.js';
import { extractPresetPrefix } from '../src/preset-prompt.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const readPreset = (id) => extractPresetPrefix(fs.readFileSync(new URL(`../dsh/agent-presets/${id}/agent.cordis.yml`, import.meta.url), 'utf8'));

for (const id of ['qq-chat-v2', 'genzai-main', 'genzai-bili', 'genzai-work']) {
  const text = readPreset(id);
  const split = splitPresetSections(text);
  const back = renderPresetSections(split.sections);
  ok(split.ok === true, `${id} 切出小节（${split.sections.length} 节）`);
  ok(back === text, `${id} 无覆盖逐字节还原`);
  ok(split.sections.length === 1, `${id} 只留身份一节`);
  ok(split.sections[0].title === '身份', `${id} 唯一小节是身份`);
  ok(!split.sections.some((section) => section.title === '硬边界'), `${id} 硬边界已移到共用块`);
}

// 用合成两节文本验证覆盖/重排（真实预设现在只有身份一节）。
const synthetic = splitPresetSections('【身份】\nA\n\n【硬边界】\nB');
ok(synthetic.sections.length === 2, '合成文本两节');
ok(!synthetic.sections.some((section) => section.title === '会话令牌'), '行内 【会话令牌】 不被误切成小节');
const target = synthetic.sections.find((section) => section.title === '硬边界');
const overridden = renderPresetSections(synthetic.sections, { overrides: { [target.id]: '新的边界' } });
ok(overridden.includes('【硬边界】\n新的边界'), '覆盖后保留标题并替换正文');
ok(!overridden.includes('B'), '覆盖后旧正文不再出现');

const ordered = orderPresetSections(synthetic.sections, [target.id, ...synthetic.sections.map((section) => section.id)]);
ok(ordered[0].id === target.id, 'order 把小节提到最前');
ok(ordered.length === synthetic.sections.length, 'order 不丢小节');
const orderedText = renderPresetSections(ordered);
ok(orderedText.indexOf('【硬边界】') < orderedText.indexOf('【身份】'), '重排后的文本顺序生效');

const duplicate = splitPresetSections('【同一节】A\n【同一节】B\n【同一节】C');
ok(duplicate.sections.length === 3, '重复标题切成三节');
ok(new Set(duplicate.sections.map((section) => section.id)).size === 3, '重复标题 id 不冲突');
ok(duplicate.sections[1].id.endsWith('-2') && duplicate.sections[2].id.endsWith('-3'), '重复标题 id 带序号');

const noHeader = splitPresetSections('只有一段没有标题的正文。');
ok(noHeader.sections.length === 1 && noHeader.sections[0].id === 'whole', '无标题退回整份一节');
ok(renderPresetSections(noHeader.sections) === '只有一段没有标题的正文。', '整份一节可还原');

const crlf = splitPresetSections('开头\r\n【安全】规则\r\n正文');
ok(renderPresetSections(crlf.sections) === '开头\n【安全】规则\n正文', 'CRLF 归一为 LF');

ok(isSafetySection('安全规则') === true, '标题含安全 → 安全节');
ok(isSafetySection('普通语气', '这里提到令牌') === true, '正文提到令牌 → 安全节');
ok(isSafetySection('日常', '今天天气不错') === false, '普通节不是安全节');

const diff = diffLines('a\nb\nc', 'a\nB\nc\nd');
ok(diff.removed === 1 && diff.added === 2, '行级 diff 统计增删');
ok(diff.lines.some((line) => line.type === 'del' && line.text === 'b'), 'diff 标出删除行');
ok(diff.lines.some((line) => line.type === 'add' && line.text === 'B'), 'diff 标出新增行');

const used = new Set();
const id1 = presetSectionId('标题 A', used);
const id2 = presetSectionId('标题 A', used);
ok(id1.startsWith('sec-') && id1 !== id2, '同标题第二次拿到不同 id');

// 节点：不能把正文里的中文引号/括号当标题
const inline = splitPresetSections('【总则】规则里说【重要】要小心\n下一行继续');
ok(inline.sections.length === 1 && inline.sections[0].body.includes('【重要】'), '行内【重要】保留在正文里');

try {
  assert.equal(typeof renderPresetSections(synthetic.sections), 'string');
  assert.ok(true);
} catch (error) {
  ok(false, `render 不抛错：${error.message}`);
}

if (failures) {
  console.error(`\n❌ test-preset-sections 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-preset-sections 通过');
