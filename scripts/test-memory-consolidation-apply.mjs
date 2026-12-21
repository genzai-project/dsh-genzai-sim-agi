#!/usr/bin/env node
/** test-memory-consolidation-apply.mjs —— P52-R10 草稿写回：长时/关键/self-view/备份/幂等/拒绝/群聊读不到。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeConsolidationDraft, writeConsolidationDraft, readConsolidationDraft,
  listConsolidationDrafts, applyConsolidationDraft, rejectConsolidationDraft, selfViewEntry,
  consolidationPath, SELF_VIEW_READERS,
} from '../src/memory-consolidation.js';
import { readLongTerm, readCriticalIndex } from '../src/memory-v2.js';
import { readSkill, saveSkill, readSkillsIndex, findSkillEntry } from '../src/skills.js';
import { canReadSkill } from '../src/skill-permissions.js';

let count = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  count += 1;
  if (cond) return;
  failures += 1;
  console.error(`✗ ${label}${extra ? `：${extra}` : ''}`);
}
function eq(actual, expected, label) {
  count += 1;
  if (Object.is(actual, expected)) return;
  failures += 1;
  console.error(`✗ ${label}：期望 ${String(expected)}，实际 ${String(actual)}`);
}

const day1 = new Date(2026, 11, 5, 4, 0, 0).getTime();
const day2 = new Date(2026, 11, 6, 4, 0, 0).getTime();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-consolidation-apply-'));
const chDir = path.join(root, 'char-1');
const OLD_BODY = '# 我现在怎么看\n\n## 主人\n判断：主人很凶。\n依据：2026-11-01｜旧事\n';
const REVIEWER = 'subsystem:main';

/** P58-R9：apply 必须带主循环会话 key（这里是测试里的固定 key）。 */
function applyWithReview(dir, draftId, options = {}) {
  return applyConsolidationDraft(dir, draftId, { reviewedBy: REVIEWER, ...options });
}

function draftFor(now, overrides = {}) {
  return normalizeConsolidationDraft({
    experiences: [
      { title: '看鲸鱼', review: '在B站看了《鲸鱼》', thought: '有点开心', tags: ['B站'], people: ['主人'], place: ['家'], at: new Date(now - 86400000).toISOString() },
      { title: '修好了台灯', review: '把书桌台灯修好了', thought: '手很稳' },
      { title: '另一件事', review: '另一件客观经过', thought: '' },
    ],
    corrections: [
      { title: '她其实怕冷', summary: '以前觉得她不怕冷', conclusion: '现在看是怕冷', category: 'moved', tags: ['认识'] },
      { title: '主人不凶', summary: '以前觉得凶', conclusion: '只是嘴硬', category: 'moved', tags: ['主人'] },
    ],
    merges: [{ keep: '看鲸鱼', merge: ['旧看鲸鱼'], reason: '换标题' }],
    selfView: [{ subject: '主人', judgment: '嘴硬心软', evidence: '2026-12-03｜看鲸鱼', change: '原来觉得凶' }],
    questions: ['这周最在意什么？', '哪条旧判断该改？', '下周想做什么？'],
    ...overrides,
  }, { now, config: {}, characterId: 'char-1', model: 'qwen-test', materialChars: 1200 });
}

try {
  fs.mkdirSync(chDir, { recursive: true });

  // 旧正文：先建 self-view，供 apply 备份。
  const seeded = saveSkill(chDir, {
    id: 'self-view',
    title: '我现在怎么看',
    summary: '旧判断',
    body: OLD_BODY.replace(/^# 我现在怎么看\n\n/, ''),
    text: true,
    readers: ['qq-private'],
    source: 'owner',
  }, day1);
  ok(seeded.ok, '旧 self-view 建立');
  const oldSkill = readSkill(chDir, 'self-view');
  ok(oldSkill.body.includes('主人很凶'), '旧正文已存在');

  const draft = draftFor(day1);
  const written = writeConsolidationDraft(chDir, draft, { now: day1 });
  ok(written.ok, '样例草稿写入');

  // 应用：只选 2 条经历（1 个下标 + 1 个对象）、1 条纠正、self-view。
  const beforeLong = readLongTerm(chDir, { limit: 50 }).length;
  const result = applyWithReview(chDir, draft.id, {
    experiences: [0, { title: '手写经历', review: '直接传对象也收', thought: '行' }],
    corrections: [1],
    editedSelfView: '# 我现在怎么看\n\n## 主人\n判断：主人嘴硬心软。\n依据：2026-12-03｜看鲸鱼\n改动记录：原来觉得凶 → 只是嘴硬\n',
    questions: ['这周最在意什么？', '哪条旧判断该改？', '下周想做什么？'],
    scope: 'private:1',
    now: day1 + 1000,
    by: 'main',
  });
  ok(result.ok, 'apply 成功', JSON.stringify(result));
  eq(result.status, 'partial', '只收了 3 条 → 草稿标记 partial（P58-R9）');
  eq(result.rejectedCount, 2, '记下没收的 2 条');
  eq(result.reviewedBy, REVIEWER, '记下谁批的');
  eq(readConsolidationDraft(chDir, draft.id).appliedBy, REVIEWER, '草稿里记 appliedBy');
  eq(result.applied.experiences.length, 2, '写回 2 条长时');
  eq(result.applied.corrections.length, 1, '写回 1 条关键');
  eq(result.applied.selfView, true, '写回 self-view');

  const longAfter = readLongTerm(chDir, { limit: 50 });
  eq(longAfter.length - beforeLong, 2, '长时只追加选中的 2 条');
  ok(longAfter.some((item) => item.title === '看鲸鱼'), '长时含第 1 条');
  ok(longAfter.some((item) => item.title === '手写经历'), '长时含主循环手写对象');
  ok(!longAfter.some((item) => item.title === '修好了台灯'), '未选中的经历不写');
  ok(longAfter.every((item) => item.scope === 'private:1'), '长时 scope 按路由传入');
  eq(longAfter.find((item) => item.title === '看鲸鱼')?.people?.[0], '主人', '长时人物保留');
  eq(longAfter.find((item) => item.title === '看鲸鱼')?.tags?.[0], 'B站', '长时标签保留');

  const keyIndex = readCriticalIndex(chDir);
  eq(keyIndex.entries.length, 1, '关键只追加选中的 1 条');
  eq(keyIndex.entries[0].title, '主人不凶', '关键标题正确');
  eq(keyIndex.entries[0].category, 'moved', '关键分类保留');

  const skill = readSkill(chDir, 'self-view');
  ok(skill, 'self-view 技能存在');
  ok(skill.body.includes('嘴硬心软'), '新正文写入');
  ok(skill.body.includes('上次自测（待答）'), '3 道题写进上次自测');
  eq((skill.body.match(/^# 我现在怎么看/gm) ?? []).length, 1, '正文只有一个一级标题（标题由技能框架给）');
  const entry = selfViewEntry(chDir);
  ok(entry, '索引里有 self-view');
  ok(entry.readers.includes('qq-private') && entry.readers.includes('bili'), 'readers 含主人私聊/B站');
  ok(!entry.readers.includes('qq-group'), 'readers 不含群聊');
  ok(canReadSkill(entry, 'main') === true, '主循环可读');
  ok(canReadSkill(entry, 'qq-owner') === true, 'QQ 主人私聊可读');
  ok(canReadSkill(entry, 'qq-private') === true, 'QQ 普通私聊可读');
  ok(canReadSkill(entry, 'bili') === true, 'B站可读');
  ok(canReadSkill(entry, 'paint') === true, '画画可读');
  ok(canReadSkill(entry, 'pet') === true, '桌宠可读');
  eq(canReadSkill(entry, 'qq-group'), false, '群聊读不到 self-view');

  // 旧正文备份到 skills/backups/。
  const backupDir = path.join(chDir, 'skills', 'backups');
  const backups = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((name) => name.startsWith('self-view-') && name.endsWith('.md')) : [];
  eq(backups.length, 1, '旧正文备份 1 份');
  const backupText = fs.readFileSync(path.join(backupDir, backups[0]), 'utf8');
  ok(backupText.includes('主人很凶'), '备份里是旧正文');
  ok(result.selfViewBackup && result.selfViewBackup.startsWith('skills/backups/'), '回执带备份相对路径', result.selfViewBackup);

  const appliedDraft = readConsolidationDraft(chDir, draft.id);
  eq(appliedDraft.status, 'partial', '草稿文件状态 partial（还有 2 条没收）');
  eq(appliedDraft.applied.experiences.length, 2, '草稿记录写回 id');
  ok(appliedDraft.appliedAt, '记录 appliedAt');

  // 幂等：再 apply 不重复写。
  const again = applyWithReview(chDir, draft.id, {
    experiences: [0], corrections: [1], editedSelfView: '再写一次', now: day1 + 2000,
  });
  ok(again.ok && again.alreadyApplied, '重复 apply 只回 alreadyApplied');
  eq(readLongTerm(chDir, { limit: 50 }).length, longAfter.length, '重复 apply 不重复写长时');
  eq(readCriticalIndex(chDir).entries.length, 1, '重复 apply 不重复写关键');

  // 主循环审：list → read → 选 5 条经历 + 1 条关键 + 手写认识页 + 3 道自测题 → apply。
  const day3 = day1 + 2 * 86400000;
  const fullDraft = draftFor(day3, {
    experiences: [
      { title: '看鲸鱼', review: '在B站看了《鲸鱼》', thought: '有点开心', tags: ['B站'], people: ['主人'] },
      { title: '修好了台灯', review: '把书桌台灯修好了', thought: '手很稳' },
      { title: '写了周记', review: '这一周写完了周记', thought: '心里松了一点' },
      { title: '主人加班', review: '主人今天加班到很晚', thought: '有点心疼' },
      { title: '早起', review: '今天起得比平时早', thought: '脑子清楚' },
    ],
    corrections: [
      { title: '主人不凶', summary: '以前觉得凶', conclusion: '只是嘴硬', category: 'moved', tags: ['主人'] },
      { title: '她其实怕冷', summary: '以前觉得她不怕冷', conclusion: '现在看是怕冷', category: 'moved' },
    ],
    selfView: [{ subject: '主人', judgment: '草稿里的旧判断XYZ', evidence: '旧依据', change: '旧改动' }],
    questions: ['这周最在意什么？', '哪条旧判断该改？', '下周想做什么？'],
  });
  writeConsolidationDraft(chDir, fullDraft, { now: day3 });
  const listed = listConsolidationDrafts(chDir, { status: 'pending' });
  ok(listed.some((item) => item.id === fullDraft.id), 'op=list 能看到待审草稿');
  const readBack = readConsolidationDraft(chDir, fullDraft.id);
  eq(readBack.experiences.length, 5, 'op=read 能拿到 5 条经历');
  eq(readBack.questions.length, 3, 'op=read 能拿到 3 道自测题');
  const longBeforeFull = readLongTerm(chDir, { limit: 50 }).length;
  const keyBeforeFull = readCriticalIndex(chDir).entries.length;
  const backupsBeforeFull = fs.readdirSync(path.join(chDir, 'skills', 'backups')).length;
  const editedBody = '# 我现在怎么看\n\n'
    + '## 主人\n'
    + '判断：主人只是嘴硬，心很软。\n'
    + '依据：2026-12-03｜看鲸鱼那晚\n'
    + '改动记录：原来觉得凶 → 看见他替我留着片子\n'
    + '## 我自己\n'
    + '判断：我容易先猜后查，得改。\n'
    + '依据：2026-12-04｜跨面传话\n\n'
    + '## 上次自测\n'
    + '1. 这周最在意什么？\n答：主人累的时候别追着问。\n'
    + '2. 哪条旧判断该改？\n答：主人不凶，只是嘴硬。\n'
    + '3. 下周想做什么？\n答：先把记录看完再开口。\n';
  const full = applyWithReview(chDir, fullDraft.id, {
    experiences: [0, 1, 2, 3, 4],
    corrections: [0],
    editedSelfView: editedBody,
    questions: fullDraft.questions,
    scope: 'shared',
    now: day3 + 1000,
    by: 'main',
  });
  ok(full.ok, 'op=apply 写回 5 长时 + 1 关键 + 认识页', JSON.stringify(full));
  eq(full.applied.experiences.length, 5, '写回 5 条长时');
  eq(full.applied.corrections.length, 1, '写回 1 条关键');
  eq(full.applied.selfView, true, '写回认识页');
  eq(readLongTerm(chDir, { limit: 50 }).length - longBeforeFull, 5, '长时只追加选中的 5 条');
  eq(readCriticalIndex(chDir).entries.length - keyBeforeFull, 1, '关键只追加选中的 1 条');
  const fullSkill = readSkill(chDir, 'self-view');
  ok(fullSkill.body.includes('主人只是嘴硬，心很软'), '认识页用的是主循环手写正文');
  ok(fullSkill.body.includes('判断：') && fullSkill.body.includes('依据：')
    && fullSkill.body.includes('改动记录：') && fullSkill.body.includes('上次自测'),
  '认识页含判断/依据/改动记录/上次自测');
  ok(fullSkill.body.includes('答：主人累的时候别追着问'), '自测答案进认识页');
  ok(!fullSkill.body.includes('（待答）'), '主循环已答时不再补待答');
  ok(!fullSkill.body.includes('草稿里的旧判断XYZ'), '草稿的 selfView 原文不落盘');
  eq((fullSkill.body.match(/^# 我现在怎么看/gm) ?? []).length, 1, '认识页只有一个一级标题');
  eq(fs.readdirSync(path.join(chDir, 'skills', 'backups')).length - backupsBeforeFull, 1, '旧认识页备份 +1');
  eq(selfViewEntry(chDir).readers.slice().sort().join(','), SELF_VIEW_READERS.slice().sort().join(','),
    'readers 正好是 qq-private/bili/paint/pet（主循环/工作天然全读）');
  ok(canReadSkill(selfViewEntry(chDir), 'main') && canReadSkill(selfViewEntry(chDir), 'work'),
    '主循环/工作可读');
  ok(canReadSkill(selfViewEntry(chDir), 'qq-owner') && canReadSkill(selfViewEntry(chDir), 'bili')
    && canReadSkill(selfViewEntry(chDir), 'paint') && canReadSkill(selfViewEntry(chDir), 'pet'),
  'QQ 主人私聊/B站/画画/桌宠可读');
  eq(canReadSkill(selfViewEntry(chDir), 'qq-group'), false, 'QQ 群聊读不到');
  const fullAgain = applyWithReview(chDir, fullDraft.id, {
    experiences: [0, 1, 2, 3, 4], corrections: [0], editedSelfView: '再写一次', now: day3 + 2000,
  });
  ok(fullAgain.ok && fullAgain.alreadyApplied, '重复 apply 5 条只回 alreadyApplied');
  eq(readLongTerm(chDir, { limit: 50 }).length - longBeforeFull, 5, '重复 apply 不重复写 5 条长时');
  eq(readCriticalIndex(chDir).entries.length - keyBeforeFull, 1, '重复 apply 不重复写关键');
  ok(consolidationPath(chDir, fullDraft.id).includes(path.join('_work', 'consolidation')),
    '草稿留在 _work/consolidation，不进 memory-v2');

  // 没有 editedSelfView：apply 只写长时/关键，不碰 self-view；本地草稿 selfView 永远不落盘。
  {
    const noSelfAt = day1 + 6 * 86400000;
    const noSelfDraft = draftFor(noSelfAt, {
      experiences: [{ title: '只看长时', review: '这条只写长时' }],
      corrections: [{ title: '只看关键', summary: '这条只写关键', conclusion: '结论' }],
      selfView: [{ subject: '不写', judgment: '本地写的认识页不该落盘' }],
    });
    eq(noSelfDraft.selfView.length, 0, '本地模型的 selfView 不进草稿');
    writeConsolidationDraft(chDir, noSelfDraft, { now: noSelfAt });
    const skillBeforeNoSelf = readSkill(chDir, 'self-view').body;
    const backupsBeforeNoSelf = fs.readdirSync(path.join(chDir, 'skills', 'backups')).length;
    const longBeforeNoSelf = readLongTerm(chDir, { limit: 50 }).length;
    const keyBeforeNoSelf = readCriticalIndex(chDir).entries.length;
    const noSelf = applyWithReview(chDir, noSelfDraft.id, {
      experiences: [0], corrections: [0], now: noSelfAt + 1000,
    });
    ok(noSelf.ok, '没有 editedSelfView 也能 apply 长时/关键', JSON.stringify(noSelf));
    eq(noSelf.applied.selfView, false, '没有 editedSelfView 不写 self-view');
    eq(readSkill(chDir, 'self-view').body, skillBeforeNoSelf, 'self-view 正文不变');
    eq(fs.readdirSync(path.join(chDir, 'skills', 'backups')).length, backupsBeforeNoSelf, '不产生 self-view 备份');
    eq(readLongTerm(chDir, { limit: 50 }).length - longBeforeNoSelf, 1, '只写 1 条长时');
    eq(readCriticalIndex(chDir).entries.length - keyBeforeNoSelf, 1, '只写 1 条关键');
  }

  // 低质草稿：可 reject，且不会被自动写成记忆。
  {
    const lowAt = day1 + 7 * 86400000;
    const lowSources = { 'short:s1': { kind: 'short', id: 's1', text: '在B站看了《鲸鱼》', at: day1 } };
    const lowDraft = normalizeConsolidationDraft({
      experiences: [{ title: '无来源', review: '在B站看了《鲸鱼》' }],
      questions: ['q1', 'q2', 'q3'],
    }, { now: lowAt, config: {}, sourceIds: ['short:s1'], sources: lowSources });
    eq(lowDraft.lowQuality, true, '无有效经历标 lowQuality');
    eq(lowDraft.experiences.length, 0, '低质草稿没有可写经历');
    writeConsolidationDraft(chDir, lowDraft, { now: lowAt });
    const longBeforeLow = readLongTerm(chDir, { limit: 50 }).length;
    const keyBeforeLow = readCriticalIndex(chDir).entries.length;
    const lowEmpty = applyWithReview(chDir, lowDraft.id, { experiences: [], corrections: [], now: lowAt + 1000 });
    ok(!lowEmpty.ok && lowEmpty.code === 'CONSOLIDATION_REVIEW_REQUIRED', '低质草稿没有条目可 apply（闸门先拦）');
    const lowRejected = rejectConsolidationDraft(chDir, lowDraft.id, { reason: '低质，下周再看', now: lowAt + 2000, by: 'main' });
    ok(lowRejected.ok, '低质草稿可 reject');
    eq(readConsolidationDraft(chDir, lowDraft.id).status, 'rejected', '低质草稿状态 rejected');
    eq(readLongTerm(chDir, { limit: 50 }).length, longBeforeLow, 'reject 低质草稿不写长时');
    eq(readCriticalIndex(chDir).entries.length, keyBeforeLow, 'reject 低质草稿不写关键');
    ok(listConsolidationDrafts(chDir, { status: 'rejected' }).some((item) => item.id === lowDraft.id && item.lowQuality === true),
      'op=list 摘要带 lowQuality 供主循环判断');
  }

  // 部分失败：长时写成功、认识页写失败 → 草稿留 pending；重试不重复写长时。
  const chPartial = path.join(root, 'char-partial');
  fs.mkdirSync(chPartial, { recursive: true });
  saveSkill(chPartial, {
    id: 'self-view', title: '我现在怎么看', summary: '旧判断',
    body: '## 主人\n判断：旧判断。\n', text: true, readers: ['qq-private'], source: 'owner',
  }, day1);
  const partialDraft = draftFor(day1 + 4 * 86400000, {
    experiences: [{ title: '经历甲', review: '甲经过', thought: '甲想法' }, { title: '经历乙', review: '乙经过', thought: '' }],
    corrections: [{ title: '关键甲', summary: '摘要', conclusion: '结论', category: 'moved' }],
    selfView: [{ subject: '主人', judgment: '草稿判断', evidence: '', change: '' }],
  });
  writeConsolidationDraft(chPartial, partialDraft, { now: day1 + 4 * 86400000 });
  const partial = applyWithReview(chPartial, partialDraft.id, {
    experiences: [0, 1], corrections: [0],
    editedSelfView: '## 主人\n判断：这次写不进去。\n', questions: [],
    now: day1 + 4 * 86400000 + 1000,
    deps: { saveSkill: () => { throw new Error('模拟技能盘写失败'); } },
  });
  ok(!partial.ok && partial.code === 'CONSOLIDATION_SKILL', '认识页写失败返回 CONSOLIDATION_SKILL', JSON.stringify(partial));
  eq(readLongTerm(chPartial, { limit: 50 }).length, 2, '部分失败时长时已写入 2 条');
  eq(readCriticalIndex(chPartial).entries.length, 1, '部分失败时关键已写入 1 条');
  eq(readConsolidationDraft(chPartial, partialDraft.id).status, 'pending', '部分失败后草稿仍 pending');
  const partialRetry = applyWithReview(chPartial, partialDraft.id, {
    experiences: [0, 1], corrections: [0],
    editedSelfView: '## 主人\n判断：重试写好的认识页。\n依据：2026-12-05｜重试\n改动记录：无\n',
    questions: ['这周最在意什么？', '哪条旧判断该改？', '下周想做什么？'],
    now: day1 + 4 * 86400000 + 2000,
  });
  ok(partialRetry.ok, '部分失败后重试成功', JSON.stringify(partialRetry));
  eq(partialRetry.duplicate, 3, '重试把 2 长时 + 1 关键都按幂等 key 认成重复');
  eq(readLongTerm(chPartial, { limit: 50 }).length, 2, '重试不重复写长时');
  eq(readCriticalIndex(chPartial).entries.length, 1, '重试不重复写关键');
  ok(readSkill(chPartial, 'self-view').body.includes('重试写好的认识页'), '重试写入认识页');
  eq(readConsolidationDraft(chPartial, partialDraft.id).status, 'applied', '重试后草稿 applied');
  eq(listConsolidationDrafts(chPartial, { status: 'pending' }).length, 0, '没有残留 pending 草稿');

  // reject：另一天草稿，拒绝后不写任何记忆。
  const rejectDraft = draftFor(day2);
  writeConsolidationDraft(chDir, rejectDraft, { now: day2 });
  const longBeforeReject = readLongTerm(chDir, { limit: 50 }).length;
  const rejected = rejectConsolidationDraft(chDir, rejectDraft.id, { reason: '这周不整理', now: day2 + 1000, by: 'main' });
  ok(rejected.ok, 'reject 成功');
  eq(readConsolidationDraft(chDir, rejectDraft.id).status, 'rejected', '草稿状态 rejected');
  eq(readLongTerm(chDir, { limit: 50 }).length, longBeforeReject, 'reject 不写长时');
  const rejectAgain = rejectConsolidationDraft(chDir, rejectDraft.id, { now: day2 + 2000 });
  ok(rejectAgain.ok && rejectAgain.alreadyRejected, '重复 reject 幂等');

  // 空选择 / 不存在 / 状态不对。
  const emptyDraft = draftFor(day1 + 2 * 86400000);
  writeConsolidationDraft(chDir, emptyDraft, { now: day1 + 2 * 86400000 });
  const empty = applyWithReview(chDir, emptyDraft.id, { experiences: [], corrections: [], now: day1 + 2 * 86400001 });
  ok(!empty.ok && empty.code === 'CONSOLIDATION_REVIEW_REQUIRED', '空选择报 CONSOLIDATION_REVIEW_REQUIRED');
  const missing = applyWithReview(chDir, '2099-01-01', { experiences: [0], now: day1 });
  ok(!missing.ok && missing.code === 'CONSOLIDATION_NOT_FOUND', '草稿不存在报 NOT_FOUND');
  const badStatus = applyWithReview(chDir, rejectDraft.id, { experiences: [0], now: day2 });
  ok(!badStatus.ok && badStatus.code === 'CONSOLIDATION_STATUS', 'rejected 草稿不能再应用');

  // 脱敏：路径/令牌进不了 self-view（写入前替换成占位，不落原文）。
  const dirtyDraft = draftFor(day1 + 3 * 86400000);
  writeConsolidationDraft(chDir, dirtyDraft, { now: day1 + 3 * 86400000 });
  const dirty = applyWithReview(chDir, dirtyDraft.id, {
    experiences: [], corrections: [],
    editedSelfView: '判断：C:\\Users\\me\\secret.txt 和 token=abc123',
    now: day1 + 3 * 86400000 + 1000,
  });
  ok(dirty.ok, 'self-view 写入时先脱敏', JSON.stringify(dirty));
  const dirtyBody = readSkill(chDir, 'self-view').body;
  ok(!dirtyBody.includes('C:\\Users'), 'self-view 无本机路径');
  ok(!dirtyBody.includes('token=abc123'), 'self-view 无令牌原文');
  ok(dirtyBody.includes('[路径已脱敏]') || dirtyBody.includes('[已脱敏]'), 'self-view 留脱敏占位');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n✗ test-memory-consolidation-apply 失败 ${failures}/${count} 项`);
  process.exit(1);
}
console.log(`\n✅ test-memory-consolidation-apply 通过（${count} 项断言）`);


