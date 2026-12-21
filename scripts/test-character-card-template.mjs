// 角色卡模板与「从记忆生成不覆盖已填」纯逻辑（2026-11-13）。
//
// 覆盖：
//   1) cardAsTemplate 只抽六维值/自定义项/隐藏项，不含记忆；
//   2) applyCardTemplateSnapshot 只补空字段，自定义项按 label 去重后克隆；
//   3) generate 用的 protectAnyFilled：主人字段、上次模型写的字段都不覆盖；
//   4) 模板文件读写（临时目录，不碰真实 ~/.dsh）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeCharacterCard, applyCardPatch, addCustomField,
  cardAsTemplate, applyCardTemplateSnapshot,
} from '../src/character-card.js';
import { readUserTemplate, writeUserTemplate, templateSummary } from '../src/character-template-store.js';

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

console.log('## 1. 从当前卡抽模板');
const base = normalizeCharacterCard({ name: '模板源', values: { ji: { identity: { realName: '小鲸' } } } }, { name: '模板源', characterId: 'c1' });
const added = addCustomField(base, { dimension: 'ji', group: 'identity', label: '口头禅' });
const withCustom = applyCardPatch(added.card, { ji: { identity: { [added.field.id]: '嘿嘿' } } }, { source: 'owner' }).card;
const tpl = cardAsTemplate(withCustom, { name: '我的模板', characterId: 'c1', now: 1 });
ok(tpl.name === '我的模板', '模板名保存');
ok(tpl.values['ji.identity.realName'] === '小鲸', '六维值被抽成扁平 path→value');
ok(tpl.values[added.field.path] === '嘿嘿', '自定义项的值被抽出');
ok(!('legacy' in tpl) && !('memory' in tpl), '模板不包含旧人格/记忆');

console.log('## 2. 套模板只补空字段');
const targetBase = normalizeCharacterCard({ name: '目标', values: { ji: { identity: { realName: '目标自填' } } } }, { name: '目标', characterId: 'c2' });
const applied = applyCardTemplateSnapshot(targetBase, tpl, { source: 'template', now: 2 });
ok(applied.card.values.ji.identity.realName === '目标自填', '已填字段保留');
const copied = Object.values(applied.card.customFields).flat().find((item) => item.label === '口头禅');
ok(Boolean(copied), '自定义项定义被复制');
ok(copied && applied.card.values.ji.identity[copied.id] === '嘿嘿', '自定义项的值被复制');
ok(applied.changed.some((item) => item.path === 'ji.identity.realName') === false, '不把已填字段算作改动');

console.log('## 3. protectAnyFilled：生成/提取不覆盖任何已填字段');
{
  const card = normalizeCharacterCard({ name: '保护', values: { ji: { identity: { realName: '主人写的' } } } }, { name: '保护', characterId: 'c3' });
  const modelFirst = applyCardPatch(card, { shen: { personality: { character: '模型写的' } } }, { source: 'model', onlyEmpty: true });
  ok(modelFirst.changed.length === 1, '模型先写空字段成功');
  const protectedResult = applyCardPatch(modelFirst.card, {
    ji: { identity: { realName: '生成覆盖' } },
    shen: { personality: { character: '模型覆盖' } },
  }, { source: 'model', onlyEmpty: true, protectAnyFilled: true });
  ok(protectedResult.changed.length === 0, 'protectAnyFilled=true 时两类已填字段都不动');
  ok(protectedResult.skipped.every((item) => /已有内容，保留/.test(item.reason)), '跳过原因写明「已有内容，保留」');
  // 主循环的普通 patch 仍允许模型续写自己写过的字段（只保留主人字段）。
  const liveResult = applyCardPatch(modelFirst.card, { shen: { personality: { character: '模型续写' } } }, { source: 'model', onlyEmpty: true });
  ok(liveResult.changed.length === 1, '普通模型 patch 仍可续写模型自己的字段');
}

console.log('## 4. 模板文件读写/摘要');
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-template-'));
  try {
    const file = path.join(temp, 'character-template.json');
    ok(readUserTemplate(file) === null, '文件不存在时返回 null');
    const written = writeUserTemplate(file, tpl);
    ok(written.name === '我的模板', '写入返回归一化模板');
    const read = readUserTemplate(file);
    ok(read.name === '我的模板' && read.values['ji.identity.realName'] === '小鲸', '读回模板值');
    const summary = templateSummary(read);
    ok(summary.exists === true && summary.filled === 2, `摘要字段数正确（${summary.filled}）`);
    ok(!JSON.stringify(summary).includes('小鲸'), '摘要不返回模板正文');
    fs.writeFileSync(file, '{ broken', 'utf8');
    ok(readUserTemplate(file) === null, '坏文件按无模板处理，不抛');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? '\n✅ 角色卡模板/生成保护回归通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
