// P4-R4：语言模式 6 条技巧 + 示例 JSONL + 默认模式 + 指针。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LANGUAGE_MODES, LANGUAGE_AUDIENCES, LANGUAGE_MODE_MAX,
  languageModeSkillId, languageModePointer, ensureLanguageModes, readLanguageModes,
  readLanguageModeBody, saveLanguageModeBody, resetLanguageModeBody,
  parseLanguageModeExamples, readLanguageModeExamples, readLanguageModeExamplesRaw,
  saveLanguageModeExamples, copyLanguageModes, stripSkillHeader,
} from './language-modes-v38.mjs';
import { readLanguageModeDefaults, saveLanguageModeDefault, readPromptModules } from './prompt-modules-v38.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-language-modes-'));
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-language-modes2-'));
try {
  ok(LANGUAGE_MODES.length === 3 && LANGUAGE_AUDIENCES.length === 2, '三模式 × 两对象');
  ok(languageModeSkillId('sim', 'owner') === 'lang-sim-owner', 'skill id 稳定');
  ok(languageModeSkillId('nope', 'owner') === '', '非法模式不生成 id');

  const ensured = ensureLanguageModes(dir);
  ok(ensured.ok === true && ensured.created.length === 6, '首次初始化 6 条技巧');
  ok(ensured.examplesCreated.length === 6, '首次初始化 6 份示例');
  const again = ensureLanguageModes(dir);
  ok(again.ok === true && again.created.length === 0, '重复初始化不覆盖');

  const body = readLanguageModeBody(dir, 'sim', 'owner');
  ok(body.ok === true && body.body.includes('仿真') && !body.body.startsWith('# '), '正文读取去掉技巧头');
  ok(body.chars <= LANGUAGE_MODE_MAX, '正文不超上限');

  const list = readLanguageModes(dir);
  ok(list.modes.length === 3, '列表三个模式');
  ok(list.modes[1].variants.owner.body.includes('仿真') && list.modes[1].variants.outsider.body.includes('外人'), '列表带主人/外人正文');
  ok(list.modes[1].variants.owner.examples.total === 2, '列表带示例条数');
  ok(list.defaults.qq === 'sim' && list.defaults.bili === 'sim', '默认模式 sim');

  const pointer = languageModePointer(dir, 'qq');
  ok(pointer.includes('home_language_mode') && pointer.includes('audience="owner"') && pointer.includes('audience="outsider"'), '指针带工具名和两个对象');
  ok(!pointer.includes('像真人在 QQ 上聊天'), '指针不内联正文');
  ok(languageModePointer('', 'qq') === '' && languageModePointer(dir, 'main') === '', '非 QQ/B站 不生成指针');

  const empty = saveLanguageModeBody(dir, 'sim', 'owner', '   ');
  ok(empty.ok === false && empty.code === 'LANGUAGE_EMPTY', '空正文拒绝');
  const tooLarge = saveLanguageModeBody(dir, 'sim', 'owner', 'x'.repeat(LANGUAGE_MODE_MAX + 10));
  ok(tooLarge.ok === false && tooLarge.code === 'LANGUAGE_TOO_LARGE', '超 4000 字拒绝');
  const privacy = saveLanguageModeBody(dir, 'sim', 'owner', '我的密钥 sk-1234567890abcdef');
  ok(privacy.ok === false && privacy.code === 'SKILL_PRIVACY', '密钥正文拒绝');
  const saved = saveLanguageModeBody(dir, 'sim', 'owner', '新的仿真正文：短句，口语。');
  ok(saved.ok === true, '保存正文');
  const afterSave = readLanguageModeBody(dir, 'sim', 'owner');
  ok(afterSave.ok === true && afterSave.body === '新的仿真正文：短句，口语。', '保存后读回');
  ensureLanguageModes(dir);
  ok(readLanguageModeBody(dir, 'sim', 'owner').body === '新的仿真正文：短句，口语。', 'ensure 不覆盖已有正文');
  const reset = resetLanguageModeBody(dir, 'sim', 'owner');
  ok(reset.ok === true && readLanguageModeBody(dir, 'sim', 'owner').body.includes('像真人'), '恢复默认正文');

  const parsed = parseLanguageModeExamples('# 注释\n\n{"user":"a","assistant":"b"}\n{"user":"c","assistant":"d"}');
  ok(parsed.items.length === 2 && parsed.errors.length === 0, 'JSONL 注释/空行跳过');
  const bad = parseLanguageModeExamples('{"user":"a"}\nnot-json');
  ok(bad.items.length === 1 && bad.errors.length === 1 && bad.errors[0].line === 2, '坏行带行号');

  const examples = readLanguageModeExamples(dir, 'sim', 'owner');
  ok(examples.ok === true && examples.total === 2 && examples.items.length === 2, '读取示例');
  const page = readLanguageModeExamples(dir, 'sim', 'owner', { limit: 1 });
  ok(page.items.length === 1 && page.nextOffset === 1, '示例分页');
  const savedExamples = saveLanguageModeExamples(dir, 'sim', 'owner', '# 注释\n{"user":"甲","assistant":"乙"}\n{"user":"丙","assistant":"丁"}\n{"user":"戊","assistant":"己"}\n');
  ok(savedExamples.ok === true && savedExamples.total === 3, '保存示例');
  ok(readLanguageModeExamples(dir, 'sim', 'owner').total === 3, '示例保存后读回');
  const badSave = saveLanguageModeExamples(dir, 'sim', 'owner', '{"user":"甲"}\n坏行');
  ok(badSave.ok === false && badSave.code === 'LANGUAGE_EXAMPLES_FORMAT' && badSave.errors[0].line === 2, '坏示例拒绝并带行号');

  const raw = readLanguageModeExamplesRaw(dir, 'sim', 'owner');
  ok(raw.ok === true && raw.raw.includes('# 注释'), '原始示例带注释');

  const defaults = saveLanguageModeDefault(dir, 'qq', 'min');
  ok(defaults.ok === true && readLanguageModeDefaults(dir).qq === 'min', '保存 QQ 默认模式');
  ok(languageModePointer(dir, 'qq').includes('极简模式'), '指针跟随 QQ 默认模式');
  ok(saveLanguageModeDefault(dir, 'bili', 'scene').ok === true && readLanguageModeDefaults(dir).bili === 'scene', '保存 B站 默认模式');
  ok(saveLanguageModeDefault(dir, 'qq', 'nope').ok === true && readLanguageModeDefaults(dir).qq === 'sim', '非法默认值回到 sim');
  ok(languageModePointer(dir, 'qq').includes('仿真模式'), '非法默认值后指针回到仿真');

  const copied = copyLanguageModes(dir, dir2);
  ok(copied.ok === true && copied.bodies === 6 && copied.examples === 6, '复制 6 正文 + 6 示例');
  ok(readLanguageModeBody(dir2, 'sim', 'owner').ok === true, '目标角色拿到正文');
  ok(copyLanguageModes(dir, dir).ok === false, '不能复制给自己');

  ok(stripSkillHeader('# 标题\n> 摘要\n\n正文\n') === '正文', 'stripSkillHeader');
  ok(readPromptModules(dir).languageMode.qq === 'sim', 'prompt-modules 落语言模式默认值');

  // registry v1 → 当前版本：旧 v3 布局要自动补上两个语言模式指针段。
  fs.writeFileSync(path.join(dir, 'prompt-modules.json'), `${JSON.stringify({
    version: 3,
    registryVersion: 1,
    layout: { qq: ['qq-time'], bili: ['bili-tools'], main: [], work: [] },
    segments: {},
  }, null, 2)}\n`, 'utf8');
  const migrated = readPromptModules(dir);
  ok(migrated.registryVersion >= 29, '旧 registry 升到 29+');
  ok(migrated.layout.qq.includes('qq-expression') && migrated.layout.qq.includes('qq-language-mode'), 'QQ 语言模式单独成段且在布局');
  ok(migrated.layout.bili.includes('bili-language-mode'), 'B站 布局补语言模式段');
  ok(migrated.layout.main.length === 0 && migrated.layout.work.length === 0, '主循环/工作布局不被塞段');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-language-modes 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-language-modes 通过');
