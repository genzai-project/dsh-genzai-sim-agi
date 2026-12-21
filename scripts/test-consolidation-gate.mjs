#!/usr/bin/env node
// @domain character
/**
 * P58-R9：整理草稿闸门（src/memory-consolidation.js#applyConsolidationDraft）。
 *
 * 钉住：① 没有 reviewedBy（主循环会话 key）→ 一个字都不写；
 *       ② 有 reviewedBy 但没有逐条 accepted → 不写；
 *       ③ 只收一部分 → 只写收下的，草稿 status='partial'，记 acceptedCount/rejectedCount；
 *       ④ 整份拒 → 记审计（rejectedAt/rejectedReason/updatedBy），不写记忆；
 *       ⑤ 旧草稿缺字段按「整份未过目」处理，不崩；
 *       ⑥ 同一批 accepted 重放幂等。
 * 运行：node scripts/test-consolidation-gate.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeConsolidationDraft, writeConsolidationDraft, readConsolidationDraft,
  applyConsolidationDraft, rejectConsolidationDraft,
} from '../src/memory-consolidation.js';
import { readLongTerm, readCriticalIndex } from '../src/memory-v2.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const REVIEWER = 'subsystem:main';
const now = new Date(2026, 11, 8, 4, 0, 0).getTime();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-consolidation-gate-'));
const chDir = path.join(root, 'char-1');
fs.mkdirSync(chDir, { recursive: true });

function draftFor(id, overrides = {}) {
  const draft = normalizeConsolidationDraft({
    experiences: [
      { title: '看鲸鱼', review: '在B站看了《鲸鱼》，很大', thought: '开心', tags: ['B站'] },
      { title: '修台灯', review: '把书桌台灯修好了，手很稳', thought: '' },
      { title: '下雨', review: '下雨了，在窗边坐了很久', thought: '安静' },
    ],
    corrections: [
      { title: '她其实怕冷', summary: '以前觉得她不怕冷', conclusion: '现在看是怕冷', category: 'moved' },
    ],
    questions: ['这周最在意什么？', '哪条旧判断该改？', '下周想做什么？'],
    ...overrides,
  }, { now, config: {}, characterId: 'char-1', model: 'qwen-test', materialChars: 900 });
  draft.id = id;
  const written = writeConsolidationDraft(chDir, draft, { now });
  assert.equal(written.ok, true, `夹具草稿 ${id} 写入失败：${written.error ?? ''}`);
  return draft;
}

function counts() {
  return {
    long: readLongTerm(chDir, { limit: 100 }).length,
    critical: readCriticalIndex(chDir).entries.length,
  };
}

try {
  // ── 1. 没有 reviewedBy：一个字都不写 ────────────────────────────────────
  const d1 = draftFor('2099-01-01');
  const before1 = counts();
  const noReviewer = applyConsolidationDraft(chDir, d1.id, { experiences: [0, 1] });
  ok(noReviewer.ok === false && noReviewer.code === 'CONSOLIDATION_REVIEW_REQUIRED', '没有 reviewedBy 一律拒绝', JSON.stringify(noReviewer));
  ok(noReviewer.reason === 'no-reviewer', '拒绝原因写清是缺过目人');
  ok(noReviewer.hint && noReviewer.hint.includes('逐条'), '拒绝时给怎么做的提示');
  assert.deepEqual(counts(), before1, '拒绝后一条记忆都没写');
  ok(readConsolidationDraft(chDir, d1.id).status === 'pending', '拒绝后草稿还是 pending（可以再看过）');

  // 占位词不算过目人（本地模型自说自话也过不去）
  for (const fake of ['model', 'local', 'auto', 'system', 'main', '   ']) {
    const result = applyConsolidationDraft(chDir, d1.id, { reviewedBy: fake, experiences: [0] });
    ok(result.ok === false && result.code === 'CONSOLIDATION_REVIEW_REQUIRED', `占位过目人「${fake}」不算`, JSON.stringify(result));
  }
  assert.deepEqual(counts(), before1, '占位过目人也没写任何东西');

  // ── 2. 有 reviewedBy、但没有逐条 accepted：不写 ────────────────────────
  const noAccepted = applyConsolidationDraft(chDir, d1.id, { reviewedBy: REVIEWER });
  ok(noAccepted.ok === false && noAccepted.code === 'CONSOLIDATION_REVIEW_REQUIRED', '没有 accepted 一律拒绝', JSON.stringify(noAccepted));
  ok(noAccepted.reason === 'no-accepted', '拒绝原因是没逐条过目');
  const emptyAccepted = applyConsolidationDraft(chDir, d1.id, { reviewedBy: REVIEWER, accepted: [] });
  ok(emptyAccepted.ok === false && emptyAccepted.code === 'CONSOLIDATION_REVIEW_REQUIRED', 'accepted=[] 也拒绝');
  const emptyLists = applyConsolidationDraft(chDir, d1.id, { reviewedBy: REVIEWER, experiences: [], corrections: [] });
  ok(emptyLists.ok === false && emptyLists.code === 'CONSOLIDATION_REVIEW_REQUIRED', '空的收单同样拒绝');
  assert.deepEqual(counts(), before1, '没 accepted 时一条记忆都没写');
  ok(readConsolidationDraft(chDir, d1.id).status === 'pending', '没 accepted 时草稿仍 pending');

  // ── 3. 部分收：只写收下的，status=partial ─────────────────────────────
  const partial = applyConsolidationDraft(chDir, d1.id, {
    reviewedBy: REVIEWER,
    accepted: [{ kind: 'experience', index: 0 }, { kind: 'correction', index: 0 }],
    now: now + 1000,
  });
  ok(partial.ok === true, '部分收能落盘', JSON.stringify(partial));
  ok(partial.status === 'partial', '收了一部分 → status=partial（不是 applied）', String(partial.status));
  ok(partial.acceptedCount === 2, '收 2 条', String(partial.acceptedCount));
  ok(partial.rejectedCount === 2, '拒 2 条（共 4 条候选）', String(partial.rejectedCount));
  ok(partial.reviewedBy === REVIEWER, '回显谁批的');
  ok(partial.applied.experiences.length === 1 && partial.applied.corrections.length === 1, '只写收下的 1 长时 + 1 关键');
  const after3 = counts();
  ok(after3.long === before1.long + 1, `长时 +1（${after3.long}）`);
  ok(after3.critical === before1.critical + 1, `关键 +1（${after3.critical}）`);
  const draft3 = readConsolidationDraft(chDir, d1.id);
  ok(draft3.status === 'partial', '草稿文件也是 partial');
  ok(draft3.appliedBy === REVIEWER && draft3.reviewedBy === REVIEWER, '草稿记 appliedBy/reviewedBy');
  ok(typeof draft3.reviewedAt === 'string' && draft3.reviewedAt.length > 0, '草稿记 reviewedAt');
  ok(draft3.rejectedCount === 2, '草稿记 rejectedCount');
  ok(draft3.applied?.experiences?.length === 1, '草稿 applied 只列写进去的');

  // ── 4. 同一批重放：幂等 ───────────────────────────────────────────────
  const replay = applyConsolidationDraft(chDir, d1.id, {
    reviewedBy: REVIEWER,
    accepted: [{ kind: 'experience', index: 0 }, { kind: 'correction', index: 0 }],
    now: now + 2000,
  });
  ok(replay.ok === true && replay.alreadyApplied === true, '同一批再收一次只回 alreadyApplied', JSON.stringify(replay));
  assert.deepEqual(counts(), after3, '重放没有重复写');

  // ── 5. 再收剩下的几条：partial 可以继续收，全收完变 applied ───────────
  const rest = applyConsolidationDraft(chDir, d1.id, {
    reviewedBy: REVIEWER,
    experiences: [1, 2],
    now: now + 3000,
  });
  ok(rest.ok === true, 'partial 草稿可以继续收剩下的', JSON.stringify(rest));
  ok(rest.status === 'applied', '全收完 → applied', String(rest.status));
  ok(rest.rejectedCount === 0, '全部收下后 rejectedCount=0');
  const after5 = counts();
  ok(after5.long === after3.long + 2, `又写 2 条长时（${after5.long}）`);
  ok(readConsolidationDraft(chDir, d1.id).status === 'applied', '草稿文件 applied');
  ok(applyConsolidationDraft(chDir, d1.id, { reviewedBy: REVIEWER, experiences: [0] }).alreadyApplied === true,
    'applied 之后再点只回 alreadyApplied');
  assert.deepEqual(counts(), after5, 'applied 之后不再写');

  // ── 6. 整份拒：记审计、不写记忆 ───────────────────────────────────────
  const d2 = draftFor('2099-01-02');
  const before6 = counts();
  const rejected = rejectConsolidationDraft(chDir, d2.id, { reason: '这周没什么值得记的', by: REVIEWER, now: now + 4000 });
  ok(rejected.ok === true, '整份拒成功', JSON.stringify(rejected));
  const draft6 = readConsolidationDraft(chDir, d2.id);
  ok(draft6.status === 'rejected', '草稿状态 rejected');
  ok(typeof draft6.rejectedAt === 'string' && draft6.rejectedAt.length > 0, '记 rejectedAt');
  ok(draft6.rejectedReason.includes('没什么值得记的'), '记 rejectedReason');
  ok(draft6.updatedBy === REVIEWER, '记谁拒的');
  assert.deepEqual(counts(), before6, '整拒一条记忆都没写');
  const rejectAgain = rejectConsolidationDraft(chDir, d2.id, { reason: '再拒一次', now: now + 5000 });
  ok(rejectAgain.ok === true && rejectAgain.alreadyRejected === true, '重复整拒是幂等的');
  const applyAfterReject = applyConsolidationDraft(chDir, d2.id, { reviewedBy: REVIEWER, experiences: [0] });
  ok(applyAfterReject.ok === false && applyAfterReject.code === 'CONSOLIDATION_STATUS', '拒掉的草稿不能再 apply');

  // ── 7. 旧草稿兼容：缺 accepted/experiences/status 字段也不崩 ───────────
  const legacyPath = path.join(chDir, '_work', 'consolidation', '2099-01-03.json');
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  fs.writeFileSync(legacyPath, JSON.stringify({ id: '2099-01-03', status: 'pending', createdAt: '2099-01-03T04:00:00.000Z' }), 'utf8');
  const before7 = counts();
  const legacy = applyConsolidationDraft(chDir, '2099-01-03', { reviewedBy: REVIEWER, experiences: [0] });
  ok(legacy.ok === false && legacy.code === 'CONSOLIDATION_REVIEW_REQUIRED', '旧草稿缺条目 → 按整份未过目处理，不崩', JSON.stringify(legacy));
  const legacyReject = rejectConsolidationDraft(chDir, '2099-01-03', { reason: '旧草稿', by: REVIEWER, now: now + 6000 });
  ok(legacyReject.ok === true, '旧草稿也能整份拒');
  assert.deepEqual(counts(), before7, '旧草稿也没写任何记忆中');
  // 完全没有 experiences 字段的草稿：有 accepted 也不该崩（只写成接收单里的）
  const legacyWithAccepted = applyConsolidationDraft(chDir, '2099-01-03', { reviewedBy: REVIEWER, accepted: [{ kind: 'experience', index: 0 }] });
  ok(legacyWithAccepted.ok === false && legacyWithAccepted.code === 'CONSOLIDATION_STATUS', '拒过的旧草稿不能再 apply（状态先拦）');

  // ── 8. 手写认识页也要过目人 ───────────────────────────────────────────
  const d3 = draftFor('2099-01-04');
  const selfOnlyNoReviewer = applyConsolidationDraft(chDir, d3.id, { editedSelfView: '## 主人\n判断：先这样。' });
  ok(selfOnlyNoReviewer.code === 'CONSOLIDATION_REVIEW_REQUIRED', '只写认识页也要过目人');
  const selfOnly = applyConsolidationDraft(chDir, d3.id, {
    reviewedBy: REVIEWER, editedSelfView: '## 主人\n判断：先这样。\n依据：2099-01-04｜看鲸鱼\n改动记录：无\n', now: now + 7000,
  });
  ok(selfOnly.ok === true && selfOnly.applied.selfView === true, '有 reviewing 就能只手写认识页', JSON.stringify(selfOnly));
  ok(selfOnly.status === 'partial' && selfOnly.rejectedCount === 4, '一条记忆都没收 → partial + rejectedCount=4');
} catch (error) {
  failures += 1;
  console.error('❌ 测试抛错：', error);
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-consolidation-gate 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-consolidation-gate 通过');
