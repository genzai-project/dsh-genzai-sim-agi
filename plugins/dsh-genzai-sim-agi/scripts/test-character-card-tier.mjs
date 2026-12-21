#!/usr/bin/env node
/**
 * test-character-card-tier.mjs —— P58 角色卡核心/冷门分层契约（离线）。
 *
 * 钉住：
 *   1) 173 = 核心 107 + 冷门 66；字段 id/label/visibility/default 不改，只加 tier；
 *   2) 代码里的表与工作区 `_work/P58/trim-spec.json` 逐字一致（防漂移；文件不在时跳过）；
 *   3) secret/private 的可见性语义不受分层影响；
 *   4) 已填写字段不被默认隐藏；默认隐藏（冷门且空）与用户隐藏分开；
 *   5) 新角色默认只给核心字段；`显示全部` 能看到 173 项；`补全原版` 可逆；
 *   6) 迁移脚本：只读试运行不写、--apply 先备份、values 不变、幂等。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DIMENSIONS, FIELD_INDEX, FIELD_LIST, CORE_FIELD_PATHS, EXTRA_FIELD_PATHS, isCoreField, publicSchema,
} from '../../../src/character-card-schema.js';
import {
  emptyCharacterCard, normalizeCharacterCard, activeFieldList, schemaForCard, cardStats,
  classifyRemovedFields, trimCardToCore, cardAsTemplate, applyCardTemplate, restoreCardFields, displayCardFor,
} from '../../../src/character-card.js';
import { projectCardValues } from '../../../src/model-visibility.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const SPEC_FILE = path.resolve(HERE, '../../../../_work/P58/trim-spec.json');

// ── 1. 字段数与分层 ─────────────────────────────────────────────────────────
assert.equal(FIELD_LIST.length, 173, `字段总数应为 173，实际 ${FIELD_LIST.length}`);
assert.equal(CORE_FIELD_PATHS.length, 107, `核心字段应为 107，实际 ${CORE_FIELD_PATHS.length}`);
assert.equal(EXTRA_FIELD_PATHS.length, 66, `冷门字段应为 66，实际 ${EXTRA_FIELD_PATHS.length}`);
assert.equal(new Set([...CORE_FIELD_PATHS, ...EXTRA_FIELD_PATHS]).size, 173, '核心/冷门不得重复或遗漏');
const allPaths = FIELD_LIST.map((field) => field.path);
for (const p of CORE_FIELD_PATHS) assert.ok(allPaths.includes(p), `核心路径不在字段表：${p}`);
for (const p of EXTRA_FIELD_PATHS) assert.ok(allPaths.includes(p), `冷门路径不在字段表：${p}`);
for (const p of EXTRA_FIELD_PATHS) assert.equal(isCoreField(p), false, `${p} 应为冷门`);
for (const p of CORE_FIELD_PATHS) assert.equal(isCoreField(p), true, `${p} 应为核心`);
for (const field of FIELD_LIST) {
  assert.ok(field.tier === 'core' || field.tier === 'extra', `${field.path} 缺少合法 tier：${field.tier}`);
  assert.equal(field.tier, isCoreField(field.path) ? 'core' : 'extra', `${field.path} 的 tier 与路径表不一致`);
  assert.ok(String(field.id || '').length > 0 && String(field.label || '').length > 0, `${field.path} 的 id/label 不能为空`);
}
// 六维/子维一个都没动。
assert.deepEqual(DIMENSIONS.map((dimension) => dimension.id), ['ji', 'xing', 'xi', 'shi', 'ye', 'shen'], '六维 id 不得改');
assert.equal(DIMENSIONS.reduce((sum, dimension) => sum + dimension.groups.length, 0), 22, '子维数应为 22');
assert.deepEqual(Object.fromEntries(DIMENSIONS.map((d) => [d.id, d.groups.length])), { ji: 4, xing: 4, xi: 5, shi: 3, ye: 3, shen: 3 }, '每维子维数不得改');

// publicSchema 带 tier（界面/接口用同一张表）。
const pub = publicSchema();
const pubFields = pub.dimensions.flatMap((dimension) => dimension.groups.flatMap((group) => group.fields));
assert.equal(pubFields.length, 173, 'publicSchema 应含全部 173 字段');
assert.equal(pubFields.filter((field) => field.tier === 'core').length, 107, 'publicSchema 核心数不对');
assert.equal(pubFields.filter((field) => field.tier === 'extra').length, 66, 'publicSchema 冷门数不对');

// ── 2. 与工作区 trim-spec.json 逐字一致（文件不在时跳过，不阻止仓库单独跑）─────
if (fs.existsSync(SPEC_FILE)) {
  const spec = JSON.parse(fs.readFileSync(SPEC_FILE, 'utf8'));
  assert.deepEqual(spec.core, [...CORE_FIELD_PATHS], 'trim-spec.core 与代码表不一致（防漂移）');
  assert.deepEqual(spec.extra, [...EXTRA_FIELD_PATHS], 'trim-spec.extra 与代码表不一致（防漂移）');
  assert.equal(spec.counts.core, 107, 'trim-spec.counts.core 应为 107');
  assert.equal(spec.counts.extra, 66, 'trim-spec.counts.extra 应为 66');
  assert.equal(spec.counts.total, 173, 'trim-spec.counts.total 应为 173');
} else {
  console.log(`（跳过 trim-spec 漂移校验：${SPEC_FILE} 不存在）`);
}

// ── 3. 隐私语义不受分层影响 ─────────────────────────────────────────────────
assert.equal(FIELD_INDEX.get('ji.identity.idNumber').visibility, 'secret', '身份证号必须仍是 secret');
assert.equal(isCoreField('ji.identity.idNumber'), true, '身份证号应保留在核心（可编辑、永不注入）');
assert.equal(FIELD_INDEX.get('ji.romance.firstLove').visibility, 'private', '情感仍是 private');
assert.equal(FIELD_INDEX.get('xing.health.chronicIllness').visibility, 'private', '健康仍是 private');
assert.equal(FIELD_INDEX.get('ye.economy.assets').visibility, 'private', '经济仍是 private');
// secret 永不进模型投影；private 只进私聊/桌宠（与分层无关）。
{
  const card = emptyCharacterCard({ name: '隐私', characterId: 'c-privacy' });
  card.values.ji.identity.idNumber = '110101199001011234';
  card.values.ji.romance.currentPartner = '某人';
  card.values.xing.health.chronicIllness = '某病';
  const group = projectCardValues(card, 'qq-group');
  assert.equal(group.ji.identity.idNumber, undefined, 'secret 不应进群聊投影');
  assert.equal(group.ji.romance?.currentPartner, undefined, 'private 不应进群聊投影');
  assert.equal(group.xing.health?.chronicIllness, undefined, '健康 private 不应进群聊投影');
  const priv = projectCardValues(card, 'qq-private');
  assert.equal(priv.ji.identity.idNumber, undefined, 'secret 永不进投影（含私聊）');
  assert.equal(priv.ji.romance.currentPartner, '某人', 'private 应进私聊投影');
  assert.equal(priv.xing.health.chronicIllness, '某病', '健康 private 应进私聊投影');
}

// ── 4. 默认可见 = 核心 ∪ 已填；默认隐藏与用户隐藏分开 ────────────────────────
{
  // 空卡（无 removedFields）仍全部可见，避免误伤纯逻辑调用/旧卡。
  const bare = emptyCharacterCard({ name: '空', characterId: 'c0' });
  assert.equal(activeFieldList(bare).length, 173, '空卡未迁移时应全部可见');
  assert.equal(cardStats(bare).total, 173, '空卡统计总数应为 173');
  assert.deepEqual(classifyRemovedFields(bare), { defaultHidden: [], userHidden: [] }, '空卡没有隐藏项');

  // 新角色默认只给核心：trimCardToCore 把 66 个冷门项写进隐藏清单（值不动）。
  const fresh = trimCardToCore(emptyCharacterCard({ name: '新角色', characterId: 'c1' }));
  assert.equal(fresh.removedFields.length, 66, '新角色应隐藏 66 个冷门项');
  assert.equal(activeFieldList(fresh).length, 107, '新角色默认只显示 107 个核心字段');
  assert.equal(activeFieldList(fresh, { includeExtra: true }).length, 173, '显示全部应能看到 173 项');
  assert.equal(schemaForCard(fresh).counts.visible, 107, 'schema.counts.visible 应为 107');
  assert.equal(schemaForCard(fresh, { includeExtra: true }).counts.visible, 173, 'includeExtra 时应为 173');
  assert.equal(schemaForCard(fresh, { includeExtra: true }).dimensions
    .flatMap((dimension) => dimension.groups.flatMap((group) => group.fields))
    .filter((field) => field.hidden === true).length, 66, '显示全部时 66 个冷门项应标 hidden');

  // P58-R14-fix1：还没有 character-card.json 的角色，接口/页面也先按核心显示（不写盘）。
  const noFileCard = emptyCharacterCard({ name: '刚建的角色', characterId: 'c9' });
  const shown = displayCardFor(noFileCard, { hasCardFile: false });
  assert.equal(activeFieldList(shown).length, 107, '没保存过的新角色打开就是 107 项，不是 173 项');
  assert.equal(shown.removedFields.length, 66, '展示视图把 66 个冷门项标成默认隐藏');
  assert.equal(activeFieldList(noFileCard).length, 173, 'displayCardFor 不能改动入参（不写盘、不可逆）');
  // 已有卡的角色原样返回，保证「清空 removedFields 就恢复全部」这条可逆语义。
  const kept = displayCardFor(fresh, { hasCardFile: true });
  assert.equal(kept, fresh, '已有卡时原样返回（同一引用）');

  // 她填过的冷门项永远可见（迁移只在「冷门且空」时隐藏）。
  const filledExtra = 'shen.personality.social';
  const card = normalizeCharacterCard({
    name: '已填', removedFields: EXTRA_FIELD_PATHS.filter((p) => p !== filledExtra),
    values: { ji: { identity: { realName: '鲸鲸' } }, shen: { personality: { social: '爱说话' } } },
  }, { name: '已填', characterId: 'c2' });
  const visiblePaths = activeFieldList(card).map((field) => field.path);
  assert.ok(visiblePaths.includes(filledExtra), '已填写的冷门项必须保持可见');
  assert.ok(visiblePaths.includes('ji.identity.realName'), '已填写的核心项必须可见');
  assert.equal(visiblePaths.length, 108, '107 核心 + 1 已填冷门 = 108 项可见');
  assert.equal(cardStats(card).filled, 2, '已填计数应为 2');
  const summary = classifyRemovedFields(card);
  assert.equal(summary.defaultHidden.length, 65, '默认隐藏应为 65 个冷门空项');
  assert.equal(summary.userHidden.length, 0, '没有用户手动隐藏的项');

  // 用户隐藏（原版核心项，即使有值）仍然隐藏；补全后恢复。
  const hiddenCore = normalizeCharacterCard({
    name: '隐藏', values: { ji: { identity: { alias: '小鲸鱼' } } }, removedFields: ['ji.identity.alias'],
  }, { name: '隐藏', characterId: 'c3' });
  assert.ok(!activeFieldList(hiddenCore).some((field) => field.path === 'ji.identity.alias'), '用户隐藏的核心项应保持隐藏');
  assert.deepEqual(classifyRemovedFields(hiddenCore).userHidden, ['ji.identity.alias'], '核心隐藏项应归为用户隐藏');
  const restored = restoreCardFields(hiddenCore);
  assert.equal(restored.card.removedFields.length, 0, '补全后不应再有隐藏项');
  assert.equal(restored.card.values.ji.identity.alias, '小鲸鱼', '补全后值原样回来');
  assert.ok(activeFieldList(restored.card).some((field) => field.path === 'ji.identity.alias'), '补全后应可见');

  // 用户手动隐藏「有值的冷门项」不会被自动放出来（默认隐藏 ≠ 用户隐藏）。
  const userHiddenExtra = normalizeCharacterCard({
    name: '隐藏冷门', values: { shen: { personality: { social: '爱说话' } } },
    removedFields: [], userHiddenFields: ['shen.personality.social'],
  }, { name: '隐藏冷门', characterId: 'c4' });
  assert.ok(!activeFieldList(userHiddenExtra).some((field) => field.path === 'shen.personality.social'), '用户隐藏的冷门项应保持隐藏');

  // 冷门项后来被写入了值（例如「显示全部」里补的）→ 默认视图自动可见。
  const filledLater = normalizeCharacterCard({
    name: '后补', removedFields: ['shen.personality.social'],
    values: { shen: { personality: { social: '后补的' } } },
  }, { name: '后补', characterId: 'c5' });
  assert.ok(activeFieldList(filledLater).some((field) => field.path === 'shen.personality.social'), '后补值的冷门项应自动可见');
}

// ── 5. 模板只写核心 ─────────────────────────────────────────────────────────
{
  const fresh = trimCardToCore(emptyCharacterCard({ name: '模板源', characterId: 'c6' }));
  const builtin = applyCardTemplate(fresh);
  const filledPaths = builtin.changed.map((item) => item.path);
  assert.ok(filledPaths.length >= 10, `内置模板应补上核心默认值（实际 ${filledPaths.length}）`);
  assert.ok(filledPaths.includes('ji.identity.realName'), '内置模板应写核心字段');
  for (const p of filledPaths) assert.equal(isCoreField(p), true, `内置模板不应写冷门字段：${p}`);

  const withExtra = normalizeCharacterCard({
    name: '模板源2', values: { ji: { identity: { realName: '鲸' } }, shen: { personality: { social: '多话' } } },
  }, { name: '模板源2', characterId: 'c7' });
  const tpl = cardAsTemplate(withExtra, { name: 'tpl', characterId: 'c7' });
  assert.equal(tpl.values['ji.identity.realName'], '鲸', '模板应包含核心值');
  assert.equal(tpl.values['shen.personality.social'], undefined, '设为模板只写核心，不写冷门值');
  assert.deepEqual(tpl.removedFields, [], '模板不携带「默认隐藏」清单');
}

// ── 6. 迁移脚本：试运行 / --apply / 备份 / 幂等 / values 不变 ────────────────
{
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p58-card-'));
  if (!tmpData.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${tmpData}`);
  try {
    const charDir = path.join(tmpData, 'characters', 'c1');
    fs.mkdirSync(charDir, { recursive: true });
    const cardFile = path.join(charDir, 'character-card.json');
    const original = {
      version: 1,
      characterId: 'c1',
      name: '迁移测试',
      updatedAt: '2026-12-08T00:00:00.000Z',
      generatedAt: '',
      source: 'manual',
      values: { ji: { identity: { realName: '鲸鲸', idNumber: '（当前agi还没有身份证）' } }, shen: { personality: { social: '爱说话', character: '温和' } } },
      fieldMeta: { 'ji.identity.realName': { source: 'owner', at: '2026-12-08T00:00:00.000Z' } },
      customFields: {},
      removedFields: ['ji.identity.alias'],
      legacy: { personaText: '', importedAt: '' },
    };
    fs.writeFileSync(cardFile, `${JSON.stringify(original, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(charDir, 'character.json'), JSON.stringify({ version: 1, id: 'c1', name: '迁移测试' }), 'utf8');
    fs.writeFileSync(path.join(tmpData, 'characters', 'current.json'), JSON.stringify({ version: 1, id: 'c1', name: '迁移测试', epoch: 1 }), 'utf8');

    const beforeBytes = fs.readFileSync(cardFile);
    const env = { ...process.env, GENZAI_DATA_HOME: tmpData };
    const script = path.join(ROOT, 'scripts', 'legacy', 'migrate-p58-card-trim.mjs');
    const run = (extra = []) => spawnSync(process.execPath, [script, '--id', 'c1', ...extra], {
      cwd: ROOT, encoding: 'utf8', env, timeout: 60000,
    });

    // 6.1 默认只读
    const dry = run();
    assert.equal(dry.status, 0, `试运行失败：${dry.stderr}`);
    assert.match(dry.stdout, /只读试运行/, '试运行应明说只读');
    assert.match(dry.stdout, /将隐藏 65 项/, `试运行应算出 66-1 项（1 个冷门已填）；实际输出：${dry.stdout}`);
    assert.deepEqual(fs.readFileSync(cardFile), beforeBytes, '试运行不得改动角色卡');
    assert.ok(!fs.existsSync(path.join(charDir, 'backups')), '试运行不应产生备份');

    // 6.2 --apply
    const applied = run(['--apply']);
    assert.equal(applied.status, 0, `--apply 失败：${applied.stderr}`);
    assert.match(applied.stdout, /备份/, '--apply 应打印备份路径');
    const backupsDir = path.join(charDir, 'backups');
    const backups = fs.readdirSync(backupsDir).filter((name) => name.startsWith('character-card-') && name.endsWith('.json'));
    assert.equal(backups.length, 1, `--apply 应只产生 1 份备份，实际 ${backups.length}`);
    assert.deepEqual(fs.readFileSync(path.join(backupsDir, backups[0])), beforeBytes, '备份应是迁移前的原文件');
    const after = JSON.parse(fs.readFileSync(cardFile, 'utf8'));
    assert.deepEqual(after.values, original.values, '迁移不得改动 values 任何一个值');
    assert.equal(after.fieldMeta['ji.identity.realName'].source, 'owner', '迁移不得改 fieldMeta');
    assert.equal(after.legacy.personaText, '', '迁移不得改 legacy');
    assert.ok(after.removedFields.includes('ji.identity.alias'), '原有用户隐藏项不能删（并集）');
    assert.ok(after.removedFields.includes('xing.senses.colorVision'), '冷门且空项应写进 removedFields');
    assert.ok(!after.removedFields.includes('shen.personality.social'), '已填冷门项不得写进 removedFields');
    assert.ok(!after.removedFields.includes('shen.personality.character'), '已填核心项不得写进 removedFields');
    assert.deepEqual(classifyRemovedFields(after), {
      defaultHidden: after.removedFields.filter((p) => p !== 'ji.identity.alias'),
      userHidden: ['ji.identity.alias'],
    }, '迁移后隐藏项应能区分默认隐藏与用户隐藏');

    // 6.3 幂等：第二次不写、不再备份
    const afterBytes = fs.readFileSync(cardFile);
    const again = run(['--apply']);
    assert.equal(again.status, 0, `第二次 --apply 失败：${again.stderr}`);
    assert.match(again.stdout, /无需改动/, '第二次 --apply 应报告无需改动');
    assert.deepEqual(fs.readFileSync(cardFile), afterBytes, '第二次 --apply 不应改文件');
    assert.equal(fs.readdirSync(backupsDir).filter((name) => name.startsWith('character-card-')).length, 1, '幂等时不应再产生备份');
  } finally {
    if (tmpData.startsWith(path.join(os.tmpdir(), 'genzai-'))) fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

console.log('✓ test-character-card-tier');
