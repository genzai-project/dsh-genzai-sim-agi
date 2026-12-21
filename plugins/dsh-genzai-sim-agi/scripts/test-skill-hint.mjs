#!/usr/bin/env node
/**
 * test-skill-hint.mjs —— P58-R5：技巧书单/场景注入（纯逻辑 + 接线）。
 *
 * 钉住：
 *   · 候选只取「本场景书单 ∩ 当前场景读得到」；空书单不出文本、不跨场景乱塞；
 *   · 排序确定：whenToUse 有值优先 → useCount 多 → 最近用过 → 书号小；
 *   · limit 用完；整块 ≤400 字（长标题也守得住）；
 *   · 同一会话同一本只提示一次；6 小时冷却后才有资格再提示；
 *   · 会话变了只清 hinted，cooldowns 保留；
 *   · 两条角色互不串（书单/正文都按角色目录隔离）；
 *   · 接线：buildMainBootstrapPrompt 末尾带书单块；tick 带块也 ≤2400。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKILL_HINT, selectSkillHints, normalizeSkillHintState, skillHintStateForSession,
  recordSkillHints, skillHintDue, buildSkillHintBlock, commitSkillHints, sceneChannelOf,
  skillHintShelfChannel,
} from '../../../src/skill-hint.js';
import { saveSkill, readSkillsIndex } from '../../../src/skills.js';
import { writeSkillShelves } from '../../../src/skill-shelves.js';
import { patchSubsystemState, readSubsystemState } from '../../../src/subsystems/state.js';
import { buildMainBootstrapPrompt, buildMainTickPrompt } from '../lib/subsystems/main-runtime.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const T0 = Date.parse('2026-12-08T03:00:00Z');
const HOUR = 60 * 60 * 1000;
const clone = (value) => JSON.parse(JSON.stringify(value));

function entry(no, title, { summary = '', whenToUse = '', readers = ['qq-group', 'qq-private', 'qq-owner', 'bili', 'paint', 'pet'], useCount = 0, lastUsedAt = '' } = {}) {
  return { no, id: `skill-${no}`, title, summary, whenToUse, readers, useCount, lastUsedAt };
}

// ── 1. 确定性 + whenToUse 优先 + useCount + 最近用过 + 书号兜底 ───────────────
{
  const entries = [
    entry(1, '甲', { summary: '甲摘要', useCount: 9, lastUsedAt: '2026-12-07T10:00:00.000Z' }),
    entry(2, '乙', { whenToUse: '乙什么时候用', useCount: 1 }),
    entry(3, '丙', { summary: '丙摘要', useCount: 9, lastUsedAt: '2026-12-07T11:00:00.000Z' }),
    entry(4, '丁', { summary: '丁摘要', useCount: 9 }),
    entry(5, '戊', { summary: '戊摘要', useCount: 2, lastUsedAt: '2026-12-06T10:00:00.000Z' }),
  ];
  const base = { entries, shelf: [1, 2, 3, 4, 5], scene: 'main', now: T0, limit: 5 };
  const first = selectSkillHints(base);
  const second = selectSkillHints(base);
  ok(JSON.stringify(first) === JSON.stringify(second), '同样输入两次结果完全一致');
  const shuffled = clone(entries).reverse();
  ok(JSON.stringify(selectSkillHints({ ...base, entries: shuffled }).items) === JSON.stringify(first.items), '入参条目顺序不影响结果');
  ok(first.items.map((item) => item.no).join(',') === '2,3,1,4,5', '排序：whenToUse → 用得多 → 最近用过 → 书号小', first.items.map((item) => item.no).join(','));
  ok(first.items[0].whenToUse === '乙什么时候用' && first.text.includes('乙什么时候用'), '用 whenToUse 原句进提示词');
  ok(first.items[4].no === 5 && first.items[4].whenToUse === '', '没填 whenToUse 的条目 whenToUse 为空');
  ok(first.text.includes('戊：戊摘要') || first.text.includes('戊摘要'), '没填时退到摘要');
  ok(first.text.length <= SKILL_HINT.maxChars && first.chars === first.text.length, '整块 ≤400 字且 chars = 文本长度');
  ok(!first.text.includes('正文'), '只给标题+一句，不拼正文');
}

// ── 2. limit / 空书单 / 场景可读过滤 ───────────────────────────────────────
{
  const entries = [1, 2, 3, 4, 5, 6, 7].map((no) => entry(no, `书${no}`, { useCount: 7 - no }));
  const all = selectSkillHints({ entries, shelf: [1, 2, 3, 4, 5, 6, 7], scene: 'main', now: T0, limit: 3 });
  ok(all.items.length === 3, 'limit=3 时只给 3 本', String(all.items.length));
  ok(all.items.map((item) => item.no).join(',') === '1,2,3', 'limit 取排序前 3');

  const empty = selectSkillHints({ entries, shelf: [], scene: 'main', now: T0, limit: 7 });
  ok(empty.items.length === 0 && empty.text === '' && empty.chars === 0, '空书单不出文本');

  const noRead = selectSkillHints({
    entries: [entry(1, 'QQ 私聊专用', { readers: ['qq-private'] })],
    shelf: [1], scene: 'qq-group', now: T0,
  });
  ok(noRead.text === '', '群聊读不到私聊专用条目（不跨场景乱塞）');
  const yesRead = selectSkillHints({
    entries: [entry(1, 'QQ 私聊专用', { readers: ['qq-private'] })],
    shelf: [1], scene: 'qq-owner', now: T0,
  });
  ok(yesRead.text.includes('QQ 私聊专用'), '主人私聊能读到私聊条目');

  const notInShelf = selectSkillHints({ entries, shelf: [3], scene: 'main', now: T0, limit: 7 });
  ok(notInShelf.items.length === 1 && notInShelf.items[0].no === 3, '书单外的条目不硬塞');
}

// ── 3. 会话内去重 + 6 小时冷却 ─────────────────────────────────────────────
{
  const entries = [1, 2].map((no) => entry(no, `书${no}`));
  const hinted = selectSkillHints({ entries, shelf: [1, 2], scene: 'main', now: T0, hinted: { 1: T0 } });
  ok(hinted.items.length === 1 && hinted.items[0].no === 2, '本会话已提示过的书跳过');

  const cooled = selectSkillHints({ entries, shelf: [1, 2], scene: 'main', now: T0, cooldowns: { 1: T0 - 1 * HOUR } });
  ok(cooled.items.length === 1 && cooled.items[0].no === 2, '6 小时内提示过的书跳过（1 小时）');

  const expired = selectSkillHints({ entries, shelf: [1, 2], scene: 'main', now: T0, cooldowns: { 1: T0 - 7 * HOUR } });
  ok(expired.items.length === 2, '超过 6 小时冷却后可以再提示（7 小时）');
  const edge = selectSkillHints({ entries, shelf: [1], scene: 'main', now: T0, cooldowns: { 1: T0 - 6 * HOUR } });
  ok(edge.items.length === 1, '正好 6 小时算过期');
}

// ── 4. 长标题/长 whenToUse 仍 ≤400，且 limit 用完 ─────────────────────────
{
  const entries = [];
  for (let no = 1; no <= 7; no += 1) {
    entries.push(entry(no, `很长的标题${'甲'.repeat(50)}`, { whenToUse: `什么时候用${'乙'.repeat(50)}`, useCount: 9 - no }));
  }
  const long = selectSkillHints({ entries, shelf: [1, 2, 3, 4, 5, 6, 7], scene: 'main', now: T0, limit: 7 });
  ok(long.items.length === 7, '长文本仍用完 limit=7', String(long.items.length));
  ok(long.text.length <= 400, '长文本整块仍 ≤400 字', String(long.text.length));
  ok(long.text.split('\n').length === 8, '每本一行（表头 + 7 行）');
}

// ── 5. 状态：会话变了清 hinted、保留 cooldowns；记录只动 skillHints ────────
{
  const saved = { session: 's1', hinted: { 1: T0, 2: T0 }, cooldowns: { 3: T0 }, sceneAt: { main: T0 } };
  const same = skillHintStateForSession(saved, 's1');
  ok(Object.keys(same.hinted).length === 2, '同会话保留 hinted');
  const moved = skillHintStateForSession(saved, 's2');
  ok(Object.keys(moved.hinted).length === 0, '换会话清空 hinted');
  ok(moved.cooldowns['3'] === T0 && moved.sceneAt.main === T0, '换会话保留 cooldowns/sceneAt');
  const recorded = recordSkillHints(moved, { items: [{ no: 1 }, { no: 2 }], sessionKey: 's2', scene: 'main', now: T0 + 1000 });
  ok(recorded.session === 's2' && recorded.hinted['1'] === T0 + 1000 && recorded.cooldowns['1'] === T0 + 1000, '记录提示过的书写入 hinted/cooldowns');
  ok(recorded.sceneAt.main === T0 + 1000, '记录本场景注入时间');
  ok(normalizeSkillHintState(null).session === '' && Object.keys(normalizeSkillHintState(null).hinted).length === 0, '坏/缺状态回空形状');
  ok(normalizeSkillHintState({ hinted: { x: 5, 0: 9, 4: 'abc' } }).hinted['4'] === 0 || normalizeSkillHintState({ hinted: { x: 5, 0: 9, 4: 'abc' } }).hinted['4'] === undefined, '非法书号/时间戳忽略');
}

// ── 6. 场景 → 读入口/书单通道 ─────────────────────────────────────────────
ok(sceneChannelOf('subsystem:main') === 'main' && sceneChannelOf('subsystem:work') === 'work', 'subsystem 场景映射');
ok(sceneChannelOf('private:10001') === 'qq-group', '未知场景兜底群聊（不越权）');
ok(skillHintShelfChannel('qq-group') === 'qq' && skillHintShelfChannel('qq-private') === 'qq', 'QQ 三种入口共用 qq 书单');
ok(skillHintShelfChannel('paint') === 'paint' && skillHintShelfChannel('subsystem:main') === 'main', '画画/主循环各用各的书单');

// ── 7. 两条角色互不串 + buildSkillHintBlock + commit/due ───────────────────
const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skill-hint-a-'));
const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skill-hint-b-'));
try {
  saveSkill(tmpA, { id: 'a-one', title: '甲的技巧一', summary: '甲的摘要一', whenToUse: '甲什么时候用', body: '甲的正文一', readers: ['qq-group'] });
  saveSkill(tmpA, { id: 'a-two', title: '甲的技巧二', summary: '甲的摘要二', body: '甲的正文二', readers: ['qq-group'] });
  saveSkill(tmpB, { id: 'b-one', title: '乙的技巧一', summary: '乙的摘要一', body: '乙的正文一', readers: ['qq-group'] });
  const aNos = readSkillsIndex(tmpA).entries.map((item) => item.no);
  const bNos = readSkillsIndex(tmpB).entries.map((item) => item.no);
  writeSkillShelves(path.join(tmpA, 'skills'), { version: 1, shelves: { main: aNos, qq: aNos, bili: [], work: [], paint: [], pet: [] } });
  writeSkillShelves(path.join(tmpB, 'skills'), { version: 1, shelves: { main: bNos, qq: bNos, bili: [], work: [], paint: [], pet: [] } });

  const blockA = buildSkillHintBlock({ characterDir: tmpA, scene: 'main', sessionKey: 'main-A', limit: 7, now: T0 });
  const blockB = buildSkillHintBlock({ characterDir: tmpB, scene: 'main', sessionKey: 'main-B', limit: 7, now: T0 });
  ok(blockA.items.length === 2 && blockA.text.includes('甲的技巧一'), '角色 A 的书单块只有 A 的技巧');
  ok(!blockA.text.includes('乙的技巧'), '角色 A 看不到 B 的技巧');
  ok(blockB.text.includes('乙的技巧一') && !blockB.text.includes('甲的技巧'), '角色 B 只看到 B 的');
  ok(blockB.text.includes('乙的摘要一') && !blockB.text.includes('甲的正文'), '跨角色正文/摘要不串');

  ok(commitSkillHints(tmpA, 'char-a', blockA) === true, 'commit 写入角色 A 的 subsystems/state.json');
  ok(commitSkillHints(tmpB, 'char-b', blockB) === true, 'commit 写入角色 B');
  const stateA = readSubsystemState(tmpA, 'char-a');
  ok(stateA.skillHints?.session === 'main-A' && stateA.skillHints?.hinted?.[String(aNos[0])] === T0, '状态里记 session/hinted');
  ok(skillHintDue(tmpA, 'main', { now: T0 + 1 }) === false, '刚提示过 → 未到 6 小时，补齐判定为 false');
  ok(skillHintDue(tmpA, 'main', { now: T0 + 7 * HOUR }) === true, '超过 6 小时 → 该补一次');
  ok(skillHintDue(tmpB, 'main', { now: T0 }) === false, 'B 的状态独立（不共用 A 的 sceneAt）');

  const sameSession = buildSkillHintBlock({ characterDir: tmpA, scene: 'main', sessionKey: 'main-A', limit: 7, now: T0 + HOUR });
  ok(sameSession.text === '', '同会话 1 小时后再取 → 不重复（hinted + cooldown）');
  const newSession = buildSkillHintBlock({ characterDir: tmpA, scene: 'main', sessionKey: 'main-A2', limit: 7, now: T0 + HOUR });
  ok(newSession.text === '', '换会话但 6 小时内 → 冷却挡住，不重复');

  // firstOnly：会话首轮才给；同一会话第二次不再换一批标题；过了 6 小时只补新书。
  const firstOnly1 = buildSkillHintBlock({ characterDir: tmpA, scene: 'main', sessionKey: 'qq-first', limit: 3, now: T0 + 7 * HOUR, firstOnly: true });
  ok(firstOnly1.items.length === 2, 'firstOnly 首轮给书单', String(firstOnly1.items.length));
  commitSkillHints(tmpA, 'char-a', firstOnly1);
  const firstOnly2 = buildSkillHintBlock({ characterDir: tmpA, scene: 'main', sessionKey: 'qq-first', limit: 3, now: T0 + 7 * HOUR + 1, firstOnly: true });
  ok(firstOnly2.text === '', 'firstOnly 同会话第二次不给（不会每轮换标题）');
  saveSkill(tmpA, { id: 'a-new', title: '后来才有的技巧', summary: '新书', body: '正文', readers: [] });
  writeSkillShelves(path.join(tmpA, 'skills'), { version: 1, shelves: { main: [1, 2, 3], qq: [1, 2, 3], bili: [], work: [], paint: [], pet: [] } });
  const firstOnly3 = buildSkillHintBlock({ characterDir: tmpA, scene: 'main', sessionKey: 'qq-first', limit: 3, now: T0 + 13 * HOUR, firstOnly: true });
  ok(firstOnly3.items.length === 1 && firstOnly3.items[0].no === 3, 'firstOnly 过 6 小时只补新书（旧书本会话已提示过）', JSON.stringify(firstOnly3.items));

  const paint = buildSkillHintBlock({ characterDir: tmpA, scene: 'paint', sessionKey: 'paint-A', limit: 3, now: T0 });
  ok(paint.text === '' && paint.shelfChannel === 'paint', 'paint 书单为空 → 什么都不加');

  // 不存在的角色目录 / 坏数据：返回空，不抛。
  const missing = buildSkillHintBlock({ characterDir: path.join(tmpA, '__nope__'), scene: 'main', sessionKey: 'x', limit: 7, now: T0 });
  ok(missing.text === '', '角色目录不存在 → 空块（不炸）');

  // 手写坏 state：hinted 时间戳坏 → 不挡候选。
  patchSubsystemState(tmpA, 'char-a', (state) => { state.skillHints = { session: 'main-A', hinted: { x: 1 }, cooldowns: {}, sceneAt: {} }; return state; });
  const bad = buildSkillHintBlock({ characterDir: tmpA, scene: 'main', sessionKey: 'main-A', limit: 7, now: T0 + 2 * HOUR });
  ok(bad.items.length === 3, '坏 state 里的非法键不挡候选', String(bad.items.length));
} finally {
  fs.rmSync(tmpA, { recursive: true, force: true });
  fs.rmSync(tmpB, { recursive: true, force: true });
}

// ── 8. 接线：bootstrap 末尾带块；tick 带块仍 ≤2400 ──────────────────────────
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skill-hint-wire-'));
  try {
    const dir = tmp;
    saveSkill(dir, { id: 'w1', title: '接线技巧一', summary: '摘要一', whenToUse: '需要的时候用', body: '正文', readers: [] });
    saveSkill(dir, { id: 'w2', title: '接线技巧二', summary: '摘要二', body: '正文', readers: [] });
    const nos = readSkillsIndex(dir).entries.map((item) => item.no);
    writeSkillShelves(path.join(dir, 'skills'), { version: 1, shelves: { main: nos, qq: nos, bili: [], work: [], paint: [], pet: [] } });
    const block = buildSkillHintBlock({ characterDir: dir, scene: 'main', sessionKey: 'main-wire', limit: 7, now: T0 });
    ok(block.items.length === 2 && block.chars <= 400, '接线夹具：2 本书单块');
    const boot = buildMainBootstrapPrompt({
      characterName: '小测', owner: '主人', characterId: 'c-wire', characterDir: dir,
      token: 'tok-wire', config: {}, now: T0, skillHintBlock: block.text,
    });
    ok(boot.includes('【技巧 · 用得上】') && boot.includes('接线技巧一') && boot.includes('需要的时候用'), 'bootstrap 末尾带书单块');
    ok(boot.lastIndexOf('【技巧 · 用得上】') > boot.lastIndexOf('【会话令牌】'), '书单块在令牌/指针之后');
    const tick = buildMainTickPrompt({
      reason: 'tick', detail: '定时想一次', characterName: '小测', owner: '主人',
      characterDir: dir, token: 'tok-wire', config: {}, commands: [], revision: 0, previousRevision: 0,
      innerSummary: '', skillHintBlock: block.text, now: T0,
    });
    ok(tick.includes('接线技巧一') && tick.length <= 2400, 'tick 带书单块后仍 ≤2400', String(tick.length));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── resume（进程重启后第一次醒）也要带一次首轮书单（P58-R16-fix1）────────────
{
  const { buildMainResumePrompt } = await import('../lib/subsystems/main-runtime.js');
  const fake = { text: '【技巧 · 用得上】\n- 01 发送失败可能就是发出去了：发完没回执时先看这条', items: [{ no: 1, title: '发送失败可能就是发出去了' }], chars: 40, sessionKey: 'sess-resume', scene: 'main' };
  const withSkills = buildMainResumePrompt({
    characterName: '测试', owner: '主人', token: 't', config: {}, skillHintBlock: fake.text, maxChars: 2500,
  });
  ok(withSkills.includes('【技巧 · 用得上】') && withSkills.includes('发送失败'), 'resume 提示词带书单块', withSkills.slice(-160));
  ok(withSkills.length <= 2500, `resume 带书单仍 ≤2500（实际 ${withSkills.length}）`);
  const without = buildMainResumePrompt({ characterName: '测试', owner: '主人', token: 't', config: {}, maxChars: 2500 });
  ok(!without.includes('【技巧'), '没有书单时不出现空块');
}

if (failures) {
  console.error(`\n❌ test-skill-hint 失败 ${failures} 项`);
  process.exit(1);
}console.log('\n✅ test-skill-hint 通过');
