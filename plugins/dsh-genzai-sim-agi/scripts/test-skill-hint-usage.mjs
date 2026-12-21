#!/usr/bin/env node
/**
 * test-skill-hint-usage.mjs —— P58-R6：使用统计 + 私有边界（home_skill 路由，离线夹具）。
 *
 * 钉住：
 *   · `home_skill(read)` 成功 → useCount +1、lastUsedAt 更新；`home_skill(list)` 不计数；
 *   · `home_skill(list)` 返回 `shared: false`（技巧是角色私有），条目带 `whenToUse`；
 *   · 两条角色（临时夹具）之间书单/正文互不可见：B 的 list 不出现 A 的技巧，B 读 A 的书号 → 404；
 *   · whenToUse 写入/读回≤40 字，注入块优先用这句。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSocialV2HomeToolRoutes } from '../../../src/bridge/routes/social-v2-home-tools.js';
import { readSkillsIndex, readSkill, saveSkill } from '../../../src/skills.js';
import { requireCapability } from '../../../src/subsystems/capabilities.js';
import { readCurrentCharacter } from '../../../src/character-persona.js';
import { scanSkillText } from '../../../src/character-home-guard.js';
import { runSkillCode } from '../../../src/skill-runner.js';
import { buildSkillHintBlock } from '../../../src/skill-hint.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skill-usage-'));
const chA = path.join(tmp, 'char-a');
const chB = path.join(tmp, 'char-b');
fs.mkdirSync(path.join(chA, 'skills'), { recursive: true });
fs.mkdirSync(path.join(chA, 'subsystems'), { recursive: true });
fs.mkdirSync(path.join(chB, 'skills'), { recursive: true });
fs.mkdirSync(path.join(chB, 'subsystems'), { recursive: true });
let currentDir = chA;
let currentId = 'char-a';

function make() {
  const responses = [];
  const routes = createSocialV2HomeToolRoutes({
    readBody: async (req) => req.body,
    atomicWriteJson: () => {},
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    principalFor: (key) => {
      const value = String(key || '');
      if (value.startsWith('subsystem:main')) return { id: 'main', kind: 'main' };
      if (value.startsWith('subsystem:work')) return { id: 'work', kind: 'work' };
      if (value === 'bili') return { id: 'bili', kind: 'bili' };
      return { id: 'qq', kind: 'qq', key: value };
    },
    requireCapability,
    currentCharacterDir: () => currentDir,
    readCurrentCharacter: () => ({ id: currentId, name: currentId === 'char-a' ? '甲角色' : '乙角色' }),
    characterPaths: () => ({ innerState: path.join(currentDir, 'inner-state.json') }),
    readCharacterCard: () => ({ values: {}, fieldMeta: {}, legacy: {} }),
    writeCharacterCard: () => {},
    applyCardPatch: () => ({}),
    cardStats: () => ({}),
    renderCharacterCard: () => '',
    projectCardValues: () => ({}),
    filterFieldMeta: () => ({}),
    scanCard: () => null,
    backupBeforeWrite: () => 'backup',
    normalizeInnerState: (raw) => raw || {},
    renderInnerState: () => '',
    innerStats: () => ({}),
    setEmotion: (s) => s, setFeeling: (s) => s, addPlan: (s) => s, updatePlan: (s) => s, removePlan: (s) => s,
    addThought: (s) => s, updateThought: (s) => s, removeThought: (s) => s,
    applyThoughtLimits: (s) => s, thoughtsStats: () => ({}), normalizeThoughtConfig: (v) => v,
    findThought: () => null, getThoughtCaps: () => ({}),
    normalizePlanCaps: (v) => v, findPlan: () => null, countActivePlans: () => 0,
    completedBuckets: () => ({}), clearCompletedPlans: (s) => s, getPlanCaps: () => ({}),
    addCustomEmotion: (s) => s, addCustomFeeling: (s) => s,
    innerSizeProblem: () => null, scanPlans: () => null, scanThoughts: () => null,
    readSkillsIndex,
    renderSkillsIndex: () => '',
    readSkill,
    saveSkill,
    visibleSkillEntries: () => [],
    runSkillCode,
    getCfg: () => ({ ownerQQ: '10001', characterHome: { skills: { programsEnabled: true } } }),
    sendPrivate: async () => ({ ok: true }),
    sanitizeSkillId: (value) => String(value ?? '').trim(),
    scanSkillText,
    readShortTerm: () => [], readLongTermIndex: () => ({ entries: [] }), filterMemoryIndexByKey: (e) => e,
    readCriticalIndex: () => ({ entries: [] }), searchLongTerm: async () => [], readLongTerm: () => [],
    readCritical: () => null, canSeeScope: () => true, searchCritical: () => [], criticalCategories: () => [],
    appendLongMemory: () => ({ ok: true }), appendKeyMemory: () => ({ ok: true }),
    scanMemoryText: () => null, readCriticalComments: () => [], appendCommentMemory: () => ({ ok: true }),
    stateDir: path.join(currentDir, 'subsystems'),
  });
  const sendJson = (body, status = 200) => { responses.push({ body, status }); };
  return { routes, sendJson, last: () => responses[responses.length - 1] };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
const req = (method = 'GET', body = {}, headers = {}) => ({ method, body, headers });
const agent = { 'x-agent-token': 't' };
const post = (app, key, body) => app.routes.skills(req('POST', { key, ...body }, agent), {}, url(), app.sendJson);
const get = (app, key, query = '') => app.routes.skills(
  req('GET', {}, agent), {}, url(`key=${encodeURIComponent(key)}${query}`), app.sendJson,
);

try {
  const app = make();

  // 1) 保存时写 whenToUse；超 40 字被截断。
  await post(app, 'subsystem:main', {
    action: 'write', title: '发送失败可能就是发出去了', summary: '发送报失败不代表真没发出去',
    whenToUse: '发完没回执时先看这条', body: '先确认再补发', readers: ['qq-group'],
  });
  ok(app.last().status === 200, '保存带 whenToUse 的技巧', JSON.stringify(app.last().body));
  const firstId = app.last().body.entry.id;
  ok(app.last().body.entry.whenToUse === '发完没回执时先看这条', '保存回显 whenToUse');

  await post(app, 'subsystem:main', {
    action: 'write', title: '长什么时候用', summary: '摘要', whenToUse: '这'.repeat(60), body: '正文', readers: ['qq-group'],
  });
  ok(app.last().status === 200, '超长 whenToUse 也能保存');
  ok(String(app.last().body.entry.whenToUse).length <= 40, 'whenToUse 截到 40 字以内', String(app.last().body.entry.whenToUse?.length));

  // 2) list 不计数、带 shared:false 与 whenToUse。
  await get(app, 'subsystem:main');
  const list1 = app.last().body;
  ok(list1.ok === true && list1.shared === false, 'home_skill(list) 返回 shared:false');
  const listed = (list1.entries ?? []).find((entry) => entry.id === firstId);
  ok(Boolean(listed) && listed.whenToUse === '发完没回执时先看这条', 'list 条目带 whenToUse', JSON.stringify(listed));
  ok((Number(listed?.useCount) || 0) === 0, 'list 之后 useCount 仍是 0');
  await get(app, 'subsystem:main');
  ok((Number((app.last().body.entries ?? []).find((entry) => entry.id === firstId)?.useCount) || 0) === 0, '连续 list 不涨使用次数');

  // 3) read 成功 → useCount +1、lastUsedAt 更新；再 list 能看到次数。
  const before = readSkillsIndex(chA).entries.find((entry) => entry.id === firstId);
  await get(app, 'subsystem:main', `&id=${encodeURIComponent(firstId)}`);
  ok(app.last().status === 200 && app.last().body.entry.id === firstId, 'home_skill(read) 成功', JSON.stringify(app.last().body));
  ok(app.last().body.entry.whenToUse === '发完没回执时先看这条', 'read 返回 entry.whenToUse');
  const after = readSkillsIndex(chA).entries.find((entry) => entry.id === firstId);
  ok(Number(after.useCount) === Number(before.useCount) + 1, 'read 一次 useCount +1', `${before.useCount}→${after.useCount}`);
  ok(Boolean(after.lastUsedAt) && after.lastUsedAt === readSkill(chA, firstId).lastUsedAt, 'read 更新 lastUsedAt');
  await get(app, 'subsystem:main');
  ok(Number((app.last().body.entries ?? []).find((entry) => entry.id === firstId)?.useCount) === Number(after.useCount), 'list 显示 +1 后的次数');

  // 4) 第二个角色：书单/正文互不可见。
  saveSkill(chB, { id: 'b-only', title: '乙角色自己的技巧', summary: '乙的摘要', whenToUse: '乙什么时候用', body: '乙的正文', readers: ['qq-group'] });
  const bNo = readSkillsIndex(chB).entries[0].no;
  currentDir = chB;
  currentId = 'char-b';
  await get(app, 'subsystem:main');
  ok((app.last().body.entries ?? []).every((entry) => entry.id !== firstId), 'B 的 list 看不到 A 的技巧');
  ok((app.last().body.entries ?? []).some((entry) => entry.id === 'b-only'), 'B 的 list 只有自己的技巧');
  await get(app, 'subsystem:main', `&id=${encodeURIComponent(firstId)}`);
  ok(app.last().status === 404, 'B 读 A 的技巧 id → 404（不可见=不存在）');
  await get(app, 'subsystem:main', `&no=${bNo}`);
  ok(app.last().status === 200 && app.last().body.entry.id === 'b-only', 'B 按书号读自己的');
  ok(readSkill(chB, 'b-only')?.body.includes('乙的正文') && !String(readSkill(chB, 'b-only')?.body).includes('先确认再补发'), 'B 的正文不串 A 的');

  // 5) 注入块优先用 whenToUse（按角色 B 的书单）。
  const { writeSkillShelves } = await import('../../../src/skill-shelves.js');
  writeSkillShelves(path.join(chB, 'skills'), { version: 1, shelves: { main: [bNo], qq: [bNo], bili: [], work: [], paint: [], pet: [] } });
  const hint = buildSkillHintBlock({ characterDir: chB, scene: 'main', sessionKey: 'main-B', limit: 7 });
  ok(hint.text.includes('乙什么时候用'), '注入块优先用 whenToUse');
  ok(!hint.text.includes('乙的正文'), '注入块不带正文');

  // 6) 校验 list 之后 useCount 未变（B 也适用）。
  const bBefore = readSkillsIndex(chB).entries[0].useCount;
  await get(app, 'subsystem:main');
  await get(app, 'subsystem:main');
  ok(Number(readSkillsIndex(chB).entries[0].useCount) === Number(bBefore), 'B 连续 list 不涨使用次数');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-skill-hint-usage 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-skill-hint-usage 通过');
