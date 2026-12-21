// P27-R3：技巧工具闭环——申请/待审/批准/拒绝/结果/读者/书单/汇报（真实临时目录）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import {
  readSkillsIndex, readSkill, saveSkill, sanitizeSkillId, skillStats,
} from '../src/skills.js';
import { scanSkillText } from '../src/character-home-guard.js';
import { runSkillCode } from '../src/skill-runner.js';
import { requireCapability } from '../src/subsystems/capabilities.js';
import { readSkillReports } from '../src/skill-reports.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p27-skill-tools-'));
const chDir = path.join(tmp, 'char-test');
fs.mkdirSync(path.join(chDir, 'skills'), { recursive: true });
fs.mkdirSync(path.join(chDir, 'subsystems'), { recursive: true });

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

function make() {
  const calls = [];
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
    currentCharacterDir: () => chDir,
    readCurrentCharacter: () => ({ id: 'char-test', name: '小测' }),
    characterPaths: () => ({ innerState: path.join(chDir, 'inner-state.json') }),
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
    readSkillsIndex, renderSkillsIndex: () => '', readSkill, saveSkill, visibleSkillEntries: () => [],
    runSkillCode,
    getCfg: () => ({ ownerQQ: '10001', characterHome: { skills: { programsEnabled: true } } }),
    sendPrivate: async (key, text) => { calls.push(['sendPrivate', key, text]); return { ok: true }; },
    sanitizeSkillId, scanSkillText,
    readShortTerm: () => [], readLongTermIndex: () => ({ entries: [] }), filterMemoryIndexByKey: (e) => e,
    readCriticalIndex: () => ({ entries: [] }), searchLongTerm: async () => [], readLongTerm: () => [],
    readCritical: () => null, canSeeScope: () => true, searchCritical: () => [], criticalCategories: () => [],
    appendLongMemory: () => ({ ok: true }), appendKeyMemory: () => ({ ok: true }),
    scanMemoryText: () => null, readCriticalComments: () => [], appendCommentMemory: () => ({ ok: true }),
    stateDir: path.join(chDir, 'subsystems'),
  });
  const sendJson = (body, status = 200) => { responses.push({ body, status }); };
  return { routes, calls, sendJson, last: () => responses[responses.length - 1] };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
const req = (method = 'GET', body = {}, headers = {}) => ({ method, body, headers });
const agent = { 'x-agent-token': 't' };
const post = (app, pathKey, body) => app.routes.skills(req('POST', { key: pathKey, ...body }, agent), {}, url(), app.sendJson);
const get = (app, pathKey, query = '') => app.routes.skills(req('GET', {}, agent), {}, url(`key=${encodeURIComponent(pathKey)}${query}`), app.sendJson);

try {
  const app = make();

  // 1) QQ 申请
  await post(app, 'group:1', { action: 'request', title: '群聊接话', summary: '先看气氛', body: '先看最近几条', readers: ['qq-group'], reason: '群里老冷场' });
  ok(app.last().status === 200, 'QQ 申请成功', JSON.stringify(app.last().body));
  const commandId = app.last().body.commandId;
  ok(commandId, '申请返回 commandId');

  // 2) 主循环看待审
  await post(app, 'subsystem:main', { action: 'requests' });
  ok(app.last().status === 200 && app.last().body.count === 1, '主循环看到 1 条待审');
  ok(app.last().body.requests[0].request.title === '群聊接话', '待审带申请内容');

  // 3) 主循环批准（改标题/读者）
  await post(app, 'subsystem:main', { action: 'approve', commandId, title: '群聊接话（改）', readers: ['qq-group', 'bili'] });
  ok(app.last().status === 200, '批准成功', JSON.stringify(app.last().body));
  const no = app.last().body.entry.no;
  ok(no > 0 && app.last().body.highRisk === false, '批准得到书号、普通技巧不算高风险');
  ok(readSkill(chDir, no)?.title === '群聊接话（改）', '改标题落库');
  ok(readSkill(chDir, no)?.readers.join(',') === 'qq-group,bili', '读者落库');

  // 4) 申请方看到结果
  await get(app, 'group:1');
  ok(app.last().status === 200, 'QQ list 成功');
  ok((app.last().body.results ?? []).some((row) => String(row.line).includes('通过')), '结果行里有通过');

  // 5) 改读者后权限生效
  await post(app, 'subsystem:main', { action: 'readers', id: `#${String(no).padStart(3, '0')}`, readers: ['bili'] });
  ok(app.last().status === 200, '主循环改读者');
  await get(app, 'group:1', `&id=${readSkill(chDir, no).id}`);
  ok(app.last().status === 404, 'QQ 读不到了');
  await get(app, 'bili', `&id=${readSkill(chDir, no).id}`);
  ok(app.last().status === 200 && app.last().body.entry.id, 'B站能读', JSON.stringify(app.last().body));

  // 6) 书单
  await post(app, 'subsystem:main', { action: 'shelf', channel: 'qq', op: 'add', no });
  ok(app.last().status === 200, '书单加入');
  await get(app, 'group:1');
  ok((app.last().body.entries ?? []).some((entry) => entry.no === no) === false, 'QQ 书单不含 B站-only 条目');
  await post(app, 'subsystem:main', { action: 'readers', id: no, readers: ['qq-group'] });
  await get(app, 'group:1');
  ok((app.last().body.entries ?? []).some((entry) => entry.no === no), '读者恢复后书单能列出');

  // 7) 拒绝
  await post(app, 'group:1', { action: 'request', title: '待拒技巧', body: '正文', readers: ['qq-group'] });
  const rejectId = app.last().body.commandId;
  await post(app, 'subsystem:main', { action: 'reject', commandId: rejectId, reason: '和现有重复' });
  ok(app.last().status === 200, '拒绝成功');
  await get(app, 'group:1');
  ok((app.last().body.results ?? []).some((row) => String(row.line).includes('未通过') && String(row.line).includes('和现有重复')), '拒绝结果带理由');

  // 8) 高风险：程序技巧 + 私聊汇报
  await post(app, 'group:1', { action: 'request', title: '算加法', body: '', code: 'module.exports = (input) => ({ sum: Number(input.a) + Number(input.b) })', permissions: 1, readers: ['qq-group'] });
  const progCmd = app.last().body.commandId;
  await post(app, 'subsystem:main', { action: 'approve', commandId: progCmd });
  ok(app.last().status === 200 && app.last().body.highRisk === true, '程序技巧批准标高风险');
  ok(String(app.last().body.hint).includes('report-owner'), '返回里提醒 report-owner');
  const progNo = app.last().body.entry.no;
  ok(readSkill(chDir, progNo)?.enabled === true, '程序批准后默认启用 1 级');
  await post(app, 'subsystem:main', { action: 'report-owner', no: progNo, note: '主循环批了一条算加法' });
  ok(app.last().status === 200 && app.last().body.sent === true, '私聊汇报已发');
  ok(app.calls.some((call) => call[0] === 'sendPrivate' && call[1] === 'private:10001'), '私聊走主人 QQ');
  ok(readSkillReports(chDir).entries.length === 1, '安全页有汇报记录');

  // 9) QQ 运行程序（总开关开 + 已启用 + 有权限）
  await post(app, 'group:1', { action: 'run', no: progNo, input: { a: 2, b: 3 } });
  ok(app.last().status === 200, 'QQ 能跑已批准程序', JSON.stringify(app.last().body));
  ok(JSON.parse(app.last().body.output).sum === 5, '程序输出正确');

  // 10) 工作也能申请（ask 通道 + command.ask 能力）
  const workApp = make();
  await post(workApp, 'subsystem:work', { action: 'request', title: '工作申请', body: '正文' });
  ok(workApp.last().status === 200, '工作能提交技巧申请', JSON.stringify(workApp.last().body));

  // 11) 主人/主循环停用程序
  await post(app, 'subsystem:main', { action: 'set-enabled', no: progNo, enabled: false });
  ok(app.last().status === 200 && readSkill(chDir, progNo).enabled === false, '主循环能停用程序');

  // 12) 统计
  const stats = skillStats(chDir);
  ok(stats.total >= 2 && stats.programs >= 1, '统计包含申请落库的技巧');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (process.exitCode) console.error('\n❌ test-skill-tools-admin 失败');
else console.log(`\n✅ test-skill-tools-admin 通过（${passed} 项）`);
