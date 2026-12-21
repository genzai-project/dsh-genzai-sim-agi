#!/usr/bin/env node
/** test-memory-consolidation.mjs —— P52-R10 整理层草稿管道：配置/取材/本地模型/JSON/脱敏/草稿/信箱/失败。 */
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONSOLIDATION_DEFAULTS, CONSOLIDATION_MAIL_HINT, normalizeConsolidationConfig, consolidationDue,
  redactConsolidationText, collectConsolidationMaterial, buildConsolidationPrompt,
  parseConsolidationReply, normalizeConsolidationDraft, writeConsolidationDraft,
  listConsolidationDrafts, readConsolidationDraft, shrinkDraftForRead,
  consolidateNow, consolidationDir, consolidationPath,
} from '../src/memory-consolidation.js';
import { appendShortMemory, appendLongMemory } from '../src/memory-write-service.js';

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

const now = new Date(2026, 11, 5, 4, 0, 0).getTime(); // 本地 04:00，已过 3 点
const dayMs = 86400000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-consolidation-'));
const chDir = path.join(root, 'char-1');
fs.mkdirSync(chDir, { recursive: true });

try {
  // ── 1. 配置 ───────────────────────────────────────────────────────────────
  {
    eq(CONSOLIDATION_DEFAULTS.everyDays, 7, '默认每周');
    eq(CONSOLIDATION_DEFAULTS.hour, 3, '默认 3 点');
    eq(CONSOLIDATION_DEFAULTS.maxExperiences, 8, '默认 8 条经历');
    eq(CONSOLIDATION_DEFAULTS.maxChars, 4800, '默认取材 4800 字（受 8192 上下文限制）');
    eq(CONSOLIDATION_DEFAULTS.timeoutMs, 120000, '默认超时 120s');
    const cfg = normalizeConsolidationConfig({});
    eq(cfg.enabled, true, '缺省开启');
    eq(cfg.everyDays, 7, '缺省 7 天');
    const clamped = normalizeConsolidationConfig({ everyDays: 0, hour: 99, maxExperiences: 99, maxChars: 99999, timeoutMs: 1, keepDays: 999 });
    eq(clamped.everyDays, 1, 'everyDays 下限 1');
    eq(clamped.hour, 23, 'hour 上限 23');
    eq(clamped.maxExperiences, 20, 'maxExperiences 上限 20');
    eq(clamped.maxChars, 8000, 'maxChars 上限 8000');
    eq(clamped.timeoutMs, 30000, 'timeoutMs 下限 30000');
    eq(clamped.keepDays, 180, 'keepDays 上限 180');
    eq(normalizeConsolidationConfig({ enabled: false }).enabled, false, '可关闭');
  }

  // ── 2. 到点判断 ───────────────────────────────────────────────────────────
  {
    eq(consolidationDue({ lastAt: 0, now, everyDays: 7, hour: 3 }), true, '从未跑过=到点');
    const twoAm = new Date(2026, 11, 5, 2, 0, 0).getTime();
    eq(consolidationDue({ lastAt: 0, now: twoAm, everyDays: 7, hour: 3 }), false, '3 点前不跑');
    eq(consolidationDue({ lastAt: now - 6 * dayMs, now, everyDays: 7, hour: 3 }), false, '未满 7 天不跑');
    eq(consolidationDue({ lastAt: now - 7 * dayMs, now, everyDays: 7, hour: 3 }), true, '满 7 天到点');
    eq(consolidationDue({ lastAt: new Date(now - 8 * dayMs).toISOString(), now, everyDays: 7, hour: 3 }), true, 'ISO lastAt 也认');
    eq(consolidationDue({ lastAt: now - 2 * dayMs, now, everyDays: 0, hour: 3 }), false, 'everyDays=0 不跑');
  }

  // ── 3. 脱敏 ───────────────────────────────────────────────────────────────
  {
    const text = redactConsolidationText('看 C:\\Users\\me\\secret.txt 和 token=abc123，private:12345，还有 ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
    ok(!text.includes('C:\\Users'), 'Windows 路径被脱敏');
    ok(!/token=abc123/i.test(text), 'token 被脱敏');
    ok(!text.includes('private:12345'), '私信 key 被脱敏');
    ok(!text.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'), '超长串被脱敏');
    eq(redactConsolidationText('  ', 10), '', '空文本');
    eq(redactConsolidationText('一二三四五', 3), '一二三', '按长度截断');
  }

  // ── 4. 取材（有界/脱敏/私信不写） ─────────────────────────────────────────
  {
    const at = (minutes) => new Date(now - minutes * 60000).toISOString();
    appendShortMemory(chDir, { key: 'bili', kind: 'bili', text: '在B站看了《鲸鱼》，一起看片', isSelf: true, at: at(60) }, { now, source: 'bili' });
    appendShortMemory(chDir, { key: 'bili', kind: 'bili', text: '第一行\n第二行', isSelf: true, at: at(70) }, { now, source: 'bili' });
    appendShortMemory(chDir, { key: 'private:1', kind: 'private', text: 'PRIVATE_SECRET_TEXT 主人私聊原文', at: at(30) }, { now, source: 'qq' });
    appendLongMemory(chDir, { title: '看鲸鱼', review: '在B站看了《鲸鱼》', scope: 'bili', at: at(50) }, { now });
    appendLongMemory(chDir, { title: '私聊那晚', review: 'PRIVATE_LONG_TEXT', scope: 'private:1', at: at(40) }, { now });
    fs.writeFileSync(path.join(chDir, 'inner-state.json'), JSON.stringify({
      version: 4,
      plans: { short: [], medium: [], long: [] },
      emotions: { base: {}, custom: [] }, feelings: { base: {}, custom: [] },
      thoughts: { pinned: [{ id: 't1', text: '这周想多陪主人', createdAt: new Date(now).toISOString() }], stream: [] },
    }));

    const material = collectConsolidationMaterial({
      characterDir: chDir, now, config: { maxChars: 1200 },
      deps: { readCommands: () => ({ items: [{ id: 'c1', state: 'done', target: 'main', goal: '整理这一周的记忆' }] }) },
    });
    ok(material.chars > 20, '取到素材');
    ok(material.chars <= 1200, '素材不超过 maxChars', String(material.chars));
    ok(material.text.includes('在B站看了'), '短时预览进入素材');
    ok(material.text.includes('看鲸鱼'), '长时标题进入素材');
    ok(material.text.includes('整理这一周的记忆'), '命令 done 进入素材');
    ok(material.text.includes('这周想多陪主人'), '心念进入素材');
    ok(!material.text.includes('PRIVATE_SECRET_TEXT'), '私信短时原文不进素材');
    ok(!material.text.includes('PRIVATE_LONG_TEXT'), '私信长时摘要不进素材');
    ok(!material.text.includes('C:\\'), '素材无本机路径');
    ok(material.counts.shortRounds >= 2, '短时轮次计数');
    ok(material.counts.longEntries >= 2, '长时条目计数');
    ok(material.counts.commands >= 1, '命令计数');
    ok(material.counts.thoughts >= 1, '心念计数');
    ok(Array.isArray(material.sourceIds) && material.sourceIds.length >= 4, '返回 sourceIds 给校验');
    ok(material.sourceIds.some((key) => key.startsWith('short:')), '短时 source 带 kind');
    ok(material.sourceIds.some((key) => key.startsWith('long:')), '长时 source 带 kind');
    ok(material.sourceIds.includes('command:c1'), '命令行 id 进 sourceIds');
    ok(material.sourceIds.includes('thought:t1'), '心念用实际 id 进 sourceIds');
    ok(material.text.includes('｜id='), '短时/长时/心念行尾带 id=');
    ok(material.text.includes('第一行 / 第二行'), '素材行把换行折成一行（id 不会被折断）');
    ok(Object.values(material.sources).some((item) => String(item.text).includes('在B站看了')), 'sources 带对应原文行');
    ok(material.sourceIds.every((key) => material.sources[key] && material.sources[key].kind), '每个 sourceId 都有 kind/原文');

    const tiny = collectConsolidationMaterial({
      characterDir: chDir, now, config: {}, maxChars: 80,
      deps: { readCommands: () => ({ items: [] }) },
    });
    ok(tiny.chars <= 80, '小上限也守住');
    ok(tiny.truncated === true, '超上限标记 truncated');
    const missing = collectConsolidationMaterial({ characterDir: path.join(root, 'nope'), now, config: {} });
    eq(missing.chars, 0, '空目录不崩');

    const prompt = buildConsolidationPrompt({ material: material.text, config: { maxExperiences: 5 }, characterName: '小测' });
    ok(prompt.system.includes('只输出一个 JSON 对象'), '提示词要求 JSON');
    ok(prompt.system.includes('"experiences"') || prompt.system.includes('experiences：'), '提示词含 experiences 字段');
    ok(prompt.system.includes('questions：恰好 3 条'), '提示词要 3 道题');
    ok(!prompt.system.includes('selfView'), '提示词不再要本地模型写 selfView');
    ok(!prompt.system.includes('review, thought'), '提示词不再要 thought/当时想法');
    ok(prompt.system.includes('source') && prompt.system.includes('没有 source 的条目不要写'), '提示词要求 source、无 source 不写');
    ok(prompt.system.includes('review 必须能对上素材那一行的原文'), '提示词要求 review 引用原文');
    ok(prompt.text.includes(material.text), '提示词带素材');
    ok(prompt.text.includes('id= 后面就是 source'), '提示词告诉模型 id= 就是 source');
    eq(prompt.maxTokens, 1800, '输出上限 1800 token');
  }

  // ── 5. 模型 JSON 解析 ─────────────────────────────────────────────────────
  {
    const fenced = parseConsolidationReply('```json\n{"experiences":[]}\n```');
    ok(fenced.ok, '围栏 JSON 可解析');
    const chatty = parseConsolidationReply('好的，结果如下：\n{"questions":["a","b","c"]}\n谢谢');
    ok(chatty.ok && chatty.value.questions.length === 3, '前后废话可解析');
    const bad = parseConsolidationReply('没有 JSON');
    ok(!bad.ok && bad.code === 'CONSOLIDATION_JSON', '无 JSON 返回错误 code');
    ok(!parseConsolidationReply('[]').ok, '顶层数组不接受');
  }

  // ── 6. 草稿校验/截断/脱敏 ─────────────────────────────────────────────────
  {
    const draft = normalizeConsolidationDraft({
      experiences: [
        { title: '看海', review: '海很蓝', thought: '', tags: ['高光'], at: new Date(now).toISOString() },
        { review: '', thought: '' },
        ...Array.from({ length: 20 }, (_, i) => ({ title: `多余 ${i}`, review: 'x' })),
      ],
      corrections: [
        { title: '旧判断', summary: '她怕冷', conclusion: '其实怕冷', category: 'nope' },
        { title: '' },
      ],
      merges: [{ keep: '看海', merge: ['旧看海'], reason: '同一天' }],
      selfView: [{ subject: '主人', judgment: '嘴硬心软', evidence: '12-03 的事', change: '原来觉得凶' }],
      questions: ['我这一周最在意什么？'],
    }, { now, config: { maxExperiences: 8 }, characterId: 'char-1', model: 'qwen-test', materialChars: 1000 });
    eq(draft.status, 'pending', '草稿默认 pending');
    eq(draft.experiences.length, 8, '经历截到 maxExperiences');
    eq(draft.corrections.length, 1, '空纠正被过滤');
    eq(draft.corrections[0].category, 'moved', '非法分类回落 moved');
    eq(draft.questions.length, 3, '问题补足 3 道');
    eq(draft.id, '2026-12-05', '草稿 id 是本地日期');
    eq(draft.materialChars, 1000, '记录取材字数');
    const longText = normalizeConsolidationDraft({ experiences: [{ title: '长', review: '字'.repeat(5000) }] }, { now, config: {} });
    ok(longText.experiences[0].review.length <= 1200, '长正文截断');
    const redacted = normalizeConsolidationDraft({
      experiences: [{ title: 'C:\\Users\\me\\x.txt', review: 'token=abc，private:123' }],
    }, { now, config: {} });
    const serialized = JSON.stringify(redacted);
    ok(!serialized.includes('C:\\Users'), '草稿里没有本机路径');
    ok(!serialized.includes('token=abc'), '草稿里没有令牌');
    ok(!serialized.includes('private:123'), '草稿里没有私信 key');
  }

  // ── 6b. 抽取式校验：source 命中 / review 对原文 / selfView 忽略 / 低质 ─────
  {
    const sources = {
      'short:s1': { kind: 'short', id: 's1', text: '12-04 21:57｜B站｜在B站看了《鲸鱼》｜在B站看了《鲸鱼》｜2条｜id=s1', at: now - 3600000 },
      'long:l1': { kind: 'long', id: 'l1', text: '2026-12-04｜看鲸鱼｜鲸鱼很好看｜id=l1', at: now - 7200000 },
      'command:c1': { kind: 'command', id: 'c1', text: 'c1｜main｜整理这一周的记忆', at: now - 3 * 3600000 },
    };
    const sourceIds = Object.keys(sources);
    const strict = normalizeConsolidationDraft({
      experiences: [
        { title: '看鲸鱼', review: '在B站看了《鲸鱼》', source: { kind: 'short', id: 's1' }, thought: '本地不该写这个', people: ['主人'] },
        { title: '无来源', review: '没有来源的事' },
        { title: '假来源', review: '也没有依据的内容', source: { kind: 'short', id: 'nope' } },
        { title: '有 id 无原文', review: '这句话和素材对不上啊', source: { kind: 'short', id: 's1' } },
      ],
      corrections: [
        { title: '旧判断', summary: '她怕冷', conclusion: '其实怕冷', source: { kind: 'command', id: 'c1' } },
        { title: '没来源的纠正' },
      ],
      selfView: [{ subject: '主人', judgment: '嘴硬心软', evidence: '看鲸鱼', change: '原来觉得凶' }],
      questions: ['q1', 'q2', 'q3'],
    }, { now, config: {}, sourceIds, sources, characterId: 'char-1', model: 'qwen-test' });
    eq(strict.experiences.length, 1, '有 source 且对得上原文才保留');
    eq(strict.experiences[0].sourceKind, 'short', '草稿存 sourceKind');
    eq(strict.experiences[0].sourceId, 's1', '草稿存 sourceId');
    eq(strict.experiences[0].source.kind, 'short', '草稿保留 source 对象');
    eq(strict.experiences[0].thought, '', '本地模型的 thought 不落草稿');
    eq(strict.droppedNoSource, 3, '无 source/假 source（2 经历 + 1 纠正）记 droppedNoSource');
    eq(strict.droppedNoEvidence, 1, 'id 命中但 review 对不上原文记 droppedNoEvidence');
    eq(strict.corrections.length, 1, '纠正有 source 才保留');
    eq(strict.corrections[0].sourceId, 'c1', '纠正也存 sourceId');
    eq(strict.selfView.length, 0, '本地模型 selfView 一律忽略');
    eq(strict.questions.length, 3, 'questions 保留 3 条');
    eq(strict.sourceIds.length, 3, '草稿保留 sourceIds 给主循环');
    eq(strict.lowQuality, false, '有有效经历不算低质');

    const stringSource = normalizeConsolidationDraft({
      experiences: [{ title: '看鲸鱼', review: '在B站看了《鲸鱼》', source: 'short:s1' }],
    }, { now, config: {}, sourceIds, sources });
    eq(stringSource.experiences.length, 1, 'source 写成 "kind:id" 字符串也认');

    const low = normalizeConsolidationDraft({
      experiences: [{ title: '无来源', review: '在B站看了《鲸鱼》' }],
      corrections: [],
      questions: ['q1', 'q2', 'q3'],
    }, { now, config: {}, sourceIds, sources });
    eq(low.experiences.length, 0, '全部无来源时经历为 0');
    eq(low.lowQuality, true, '没有有效经历标 lowQuality');
    ok(String(low.lowQualityNote || '').includes('source'), 'lowQuality 带原因');

    const oldDraft = normalizeConsolidationDraft({
      experiences: [{ title: '旧草稿', review: '旧经过' }],
      selfView: [{ subject: '旧', judgment: '旧判断' }],
    }, { now: new Date(2026, 11, 4, 4).getTime(), config: {} });
    eq(oldDraft.lowQuality, false, '不传 sources 的旧草稿保持兼容（有经历）');
    eq(oldDraft.selfView.length, 0, '即使不传 sources，本地 selfView 也不进草稿');
  }

  // ── 7. 草稿读写/列表/30 天清理/读时 6k ────────────────────────────────────
  {
    const draft = normalizeConsolidationDraft({
      experiences: [{ title: '草稿一', review: '经过' }],
      corrections: [],
      questions: ['q1', 'q2', 'q3'],
    }, { now, config: {} });
    const written = writeConsolidationDraft(chDir, draft, { now, keepDays: 30 });
    ok(written.ok, '草稿写入');
    eq(written.path, consolidationPath(chDir, draft.id), '草稿路径是 _work/consolidation/<日期>.json');
    ok(fs.existsSync(written.path), '草稿文件存在');
    const listed = listConsolidationDrafts(chDir);
    ok(listed.some((item) => item.id === draft.id && item.status === 'pending'), 'list 能看到 pending');
    eq(readConsolidationDraft(chDir, draft.id).id, draft.id, '按 id 读草稿');
    eq(readConsolidationDraft(chDir).id, draft.id, '不传 id 读最新 pending');

    // 旧草稿（mtime 40 天前）会被清掉。
    const oldFile = consolidationPath(chDir, '2026-10-01');
    fs.writeFileSync(oldFile, JSON.stringify({ id: '2026-10-01', status: 'applied', createdAt: '2026-10-01T00:00:00.000Z' }));
    const oldTime = new Date(now - 40 * dayMs);
    fs.utimesSync(oldFile, oldTime, oldTime);
    writeConsolidationDraft(chDir, normalizeConsolidationDraft({ experiences: [{ review: '新草稿' }] }, { now: now + 1000, config: {} }), { now, keepDays: 30 });
    ok(!fs.existsSync(oldFile), '超过 keepDays 的草稿被清理');

    // 读草稿 ≤6k。
    const big = normalizeConsolidationDraft({
      experiences: Array.from({ length: 8 }, (_, i) => ({ title: `第 ${i} 条`, review: '字'.repeat(1000) })),
      questions: ['q1', 'q2', 'q3'],
    }, { now, config: {} });
    const shrunk = shrinkDraftForRead(big, { maxChars: 6000 });
    ok(JSON.stringify(shrunk).length <= 6000, '读草稿压到 6k 内', String(JSON.stringify(shrunk).length));
    ok(shrunk.truncated === true, '压过标 truncated');
    ok(shrunk.questions.length === 3, '压过仍保留 3 道题');
  }

  // ── 8. consolidateNow：本地模型/草稿/信箱/失败/超时 ───────────────────────
  {
    const work = path.join(root, 'char-now');
    fs.mkdirSync(work, { recursive: true });
    appendShortMemory(work, { key: 'bili', kind: 'bili', text: '在B站看了《鲸鱼》', isSelf: true, at: new Date(now - 3600000).toISOString() }, { now, source: 'bili' });
    appendLongMemory(work, { title: '看鲸鱼', review: '很好看', scope: 'bili', at: new Date(now - 7200000).toISOString() }, { now });
    const seedMaterial = collectConsolidationMaterial({ characterDir: work, now, config: {} });
    const seedSourceKey = seedMaterial.sourceIds.find((key) => key.startsWith('short:')) || '';
    const seedSourceId = seedSourceKey.slice(seedSourceKey.indexOf(':') + 1);
    ok(seedSourceId, '夹具能取到短时 source id');

    const calls = [];
    const patches = [];
    let mailboxArg = null;
    const localText = {
      complete: async (args) => {
        calls.push(args);
        return {
          model: 'qwen-test',
          text: '```json\n' + JSON.stringify({
            experiences: [{ title: '看鲸鱼', review: '在B站看了《鲸鱼》', thought: '本地不该写这个', source: { kind: 'short', id: seedSourceId } }],
            corrections: [{ title: '旧判断', summary: '她怕冷', conclusion: '其实怕冷', source: { kind: 'short', id: seedSourceId } }],
            merges: [{ keep: '看鲸鱼', merge: ['旧看鲸鱼'], reason: '同一件事' }],
            selfView: [{ subject: '主人', judgment: '嘴硬心软', evidence: '看鲸鱼', change: '原来觉得凶' }],
            questions: ['这周最在意什么？', '哪条旧判断该改？', '下周想做什么？'],
          }) + '\n```',
        };
      },
    };
    const result = await consolidateNow({
      characterDir: work, characterId: 'char-1', characterName: '小测', config: {}, now, localText,
      sendMailboxImpl: (dir, payload) => { mailboxArg = payload; return { ok: true }; },
      patchState: (mutator) => { const state = { lastConsolidationAt: 0 }; const next = mutator(state); patches.push(next); return next; },
    });
    ok(result.ok, 'consolidateNow 成功', JSON.stringify(result));
    eq(calls.length, 1, '只调一次本地模型');
    eq(calls[0].source, 'main', '本地来源 main（120s 超时档）');
    eq(calls[0].maxTokens, 1800, '本地输出上限');
    ok(calls[0].text.includes('在B站看了'), '本地模型收到素材');
    ok(calls[0].text.includes('id='), '提示词素材带 source id');
    ok(!('cloud' in calls[0]), '没有云端参数');
    eq(result.experiences, 1, '草稿 1 条经历');
    eq(result.corrections, 1, '草稿 1 条纠正');
    eq(result.selfView, 0, '本地 selfView 不进草稿');
    eq(result.questions, 3, '草稿 3 道题');
    eq(result.lowQuality, false, '有有效经历不标低质');
    eq(result.droppedNoSource, 0, '没有无 source 丢弃');
    eq(result.droppedNoEvidence, 0, '没有原文对不上丢弃');
    ok(result.sourceCount > 0, '回执带 source 数量');
    const readDraft = readConsolidationDraft(work, result.draftId);
    eq(readDraft.experiences[0].sourceKind, 'short', '草稿经历带 sourceKind');
    eq(readDraft.experiences[0].sourceId, seedSourceId, '草稿经历带 sourceId');
    eq(readDraft.experiences[0].thought, '', '本地 thought 被丢弃');
    eq(readDraft.selfView.length, 0, '草稿文件里 selfView 为空');
    ok(Array.isArray(readDraft.sourceIds) && readDraft.sourceIds.length > 0, '草稿保留 sourceIds');
    eq(result.mailbox, 'sent', '信箱已通知');
    ok(mailboxArg.from === 'supervisor' && mailboxArg.to === 'main', '信箱 from=supervisor to=main');
    eq(mailboxArg.text, `整理草稿 ${result.draftId} 待审；${CONSOLIDATION_MAIL_HINT}`, '信箱正文带草稿 id');
    ok(mailboxArg.text.includes('由主循环手写') && mailboxArg.text.includes('不照抄草稿'),
      '信箱明确 selfView 由主循环手写');
    ok(mailboxArg.text.includes(`action="consolidate"`) && mailboxArg.text.includes('op="read"'),
      '信箱直接写清 consolidate/read 动作');
    ok(mailboxArg.text.includes('source'), '信箱提示 op=read 看 source');
    ok(mailboxArg.text.includes('op="apply"') && mailboxArg.text.includes('editedSelfView')
      && mailboxArg.text.includes('questions'), '信箱直接写清 apply 参数');
    ok(fs.existsSync(consolidationPath(work, result.draftId)), '草稿落在 _work/consolidation');
    eq(readConsolidationDraft(work, result.draftId).status, 'pending', '草稿状态 pending');
    ok(result.materialChars > 0, '记录取材字数');
    eq(patches[0].consolidationDue, null, '通知成功清 consolidationDue');
    console.log(`  · mock 草稿：取材 ${result.materialChars} 字 / source ${result.sourceCount} 个 / ${result.ms}ms / 信箱 ${result.mailbox}`);

    // 低质：本地模型写的东西都没有 source / 对不上原文 → 只出草稿，标 lowQuality。
    const lowDir = path.join(root, 'char-lowq');
    fs.mkdirSync(lowDir, { recursive: true });
    appendShortMemory(lowDir, { key: 'bili', kind: 'bili', text: '在B站看了《鲸鱼》', at: new Date(now - 3600000).toISOString() }, { now, source: 'bili' });
    const lowResult = await consolidateNow({
      characterDir: lowDir, characterId: 'char-1', config: {}, now,
      localText: {
        complete: async () => ({
          model: 'qwen-test',
          text: JSON.stringify({
            experiences: [
              { title: '无来源', review: '在B站看了《鲸鱼》' },
              { title: '假来源', review: '在B站看了《鲸鱼》', source: { kind: 'short', id: 'nope' } },
            ],
            questions: ['q1', 'q2', 'q3'],
          }),
        }),
      },
    });
    ok(lowResult.ok, '低质也出草稿', JSON.stringify(lowResult));
    eq(lowResult.experiences, 0, '低质草稿没有有效经历');
    eq(lowResult.lowQuality, true, '低质草稿标 lowQuality');
    eq(lowResult.droppedNoSource, 2, '无 source/假 source 都记 droppedNoSource');
    const lowDraft = readConsolidationDraft(lowDir, lowResult.draftId);
    eq(lowDraft.lowQuality, true, '草稿文件标 lowQuality');
    ok(listConsolidationDrafts(lowDir).some((item) => item.lowQuality === true && item.droppedNoSource === 2),
      'op=list 摘要带 lowQuality/droppedNoSource');

    // 信箱满 → state.consolidationDue
    const fullDir = path.join(root, 'char-full');
    fs.mkdirSync(fullDir, { recursive: true });
    appendShortMemory(fullDir, { key: 'bili', kind: 'bili', text: '在B站看了《鲸鱼》', at: new Date(now - 3600000).toISOString() }, { now, source: 'bili' });
    const fullPatches = [];
    await consolidateNow({
      characterDir: fullDir, characterId: 'char-1', config: {}, now, localText,
      sendMailboxImpl: () => ({ ok: false, code: 'MAILBOX_FULL' }),
      patchState: (mutator) => { const state = { lastConsolidationAt: 0 }; fullPatches.push(mutator(state)); return state; },
    });
    ok(fullPatches.some((state) => state.consolidationDue && state.consolidationDue.draftId), '信箱满写 consolidationDue');

    // 失败：不写草稿、只有本地调用
    const failDir = path.join(root, 'char-fail');
    fs.mkdirSync(failDir, { recursive: true });
    appendShortMemory(failDir, { key: 'bili', kind: 'bili', text: '在B站看了《鲸鱼》', at: new Date(now - 3600000).toISOString() }, { now, source: 'bili' });
    const fail = await consolidateNow({
      characterDir: failDir, characterId: 'char-1', config: {}, now,
      localText: { complete: async () => { throw new Error('Ollama 没在跑'); } },
      sendMailboxImpl: () => { throw new Error('不该发信'); },
    });
    ok(!fail.ok, '本地模型失败返回 ok:false');
    ok(!fs.existsSync(consolidationDir(failDir)) || fs.readdirSync(consolidationDir(failDir)).length === 0, '失败不写草稿');
    ok(String(fail.error).includes('Ollama') || fail.code, '失败带 code/error');

    // 超时：≤1s 返回，不写草稿
    const timeoutDir = path.join(root, 'char-timeout');
    fs.mkdirSync(timeoutDir, { recursive: true });
    appendShortMemory(timeoutDir, { key: 'bili', kind: 'bili', text: '在B站看了《鲸鱼》', at: new Date(now - 3600000).toISOString() }, { now, source: 'bili' });
    const started = Date.now();
    const timeout = await consolidateNow({
      characterDir: timeoutDir, characterId: 'char-1', config: {}, timeoutMs: 60, now,
      localText: { complete: () => new Promise(() => {}) },
    });
    ok(!timeout.ok && timeout.code === 'CONSOLIDATION_TIMEOUT', '超时返回 CONSOLIDATION_TIMEOUT', JSON.stringify(timeout));
    ok(Date.now() - started < 1000, '超时按配置很快返回');
    ok(!fs.existsSync(consolidationDir(timeoutDir)) || fs.readdirSync(consolidationDir(timeoutDir)).length === 0, '超时不写草稿');
  }

  // ── 9. 宿主节拍接线（静态） ────────────────────────────────────────────────
  {
    const supervisor = readSupervisorSource(path.join(process.cwd(), 'plugins/dsh-genzai-sim-agi/lib/subsystems'));
    ok(supervisor.includes('async function maybeConsolidate'), 'supervisor 有 maybeConsolidate');
    ok(supervisor.includes('runtime.consolidating'), 'supervisor 有防重入');
    ok(supervisor.includes('void maybeConsolidate()'), 'mainPump 每拍尝试整理');
    ok(supervisor.includes('consolidationDue('), '按 lastConsolidationAt + everyDays + hour 判断');
    ok(supervisor.includes('sendMailbox') && supervisor.includes('lastConsolidationAt'), '信箱通知 + 状态落盘');
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n✗ test-memory-consolidation 失败 ${failures}/${count} 项`);
  process.exit(1);
}
console.log(`\n✅ test-memory-consolidation 通过（${count} 项断言）`);
