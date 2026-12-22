// P5R-R1：/api/prompt-modules 路由——变量、板块覆盖、owner 写回、预览真实文本。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPromptModulesHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-route-'));
let response = null;
let postBody = null;
let lastPatch = null;

const handler = createPromptModulesHandler({
  json: (res, status, data) => { response = { status, data }; },
  readBody: async () => postBody,
  readCurrentCharacter: () => ({ id: 'c1', name: '小鲸鱼', dir }),
  characterPaths: () => ({ dir }),
  readUnified: () => ({ config: { admin: { displayName: '设置名' }, timezone: 'Asia/Shanghai' } }),
  characterCardService: {
    patch: (id, body) => {
      lastPatch = { id, body };
      return { ok: true, card: { values: { ji: { family: { owner: body.patch.ji.family.owner } } } } };
    },
  },
});

async function get(query) {
  await handler({ method: 'GET', headers: {} }, { ok: true }, new URL(`http://x/?${query}`));
  return response;
}
async function post(body) {
  postBody = body;
  await handler({ method: 'POST', headers: {} }, { ok: true }, new URL('http://x/'));
  return response;
}

try {
  fs.writeFileSync(path.join(dir, 'character-card.json'), JSON.stringify({
    version: 1,
    characterId: 'c1',
    name: '小鲸鱼',
    values: { ji: { family: { owner: '理安' } } },
    customFields: {},
    removedFields: [],
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'prompt-modules.json'), JSON.stringify({
    version: 3,
    registryVersion: 30,
    layout: {
      main: ['main-head'],
      qq: ['qq-time', 'qq-head', 'qq-token', 'qq-status', 'qq-framework'],
      bili: ['bili-time', 'bili-wake-head', 'bili-token', 'bili-status', 'bili-framework', 'bili-event-skip-slot', 'bili-event-dm', 'bili-event-listen', 'bili-event-live'],
      work: ['work-framework'],
    },
    segments: { 'qq-framework': { body: '【QQ 框架】共享' } },
    defaults: {},
    languageMode: { qq: 'sim', bili: 'sim' },
  }), 'utf8');

  const mainGet = await get('platform=main');
  ok(mainGet.status === 200, 'GET 主循环 200');
  const ownerVar = mainGet.data.variables.find((item) => item.name === 'owner');
  ok(ownerVar && ownerVar.value === '理安' && ownerVar.editable === true, 'GET 变量面板 owner 来自角色卡');

  const biliEvent = await get('platform=bili&stage=event&event=bili:skip-slot');
  const biliVars = new Set((biliEvent.data.variables ?? []).map((item) => item.name));
  ok(biliVars.has('reason') && biliVars.has('window'), 'B站 事件变量面板只显示当前事件变量');
  ok(!biliVars.has('dmCount'), '不显示其他事件的变量');
  const biliWake = await get('platform=bili&stage=wake');
  const wakeVars = new Set((biliWake.data.variables ?? []).map((item) => item.name));
  ok(!wakeVars.has('reason') && !wakeVars.has('dmItems'), 'B站 唤醒变量不含事件变量');

  const preview = await post({ platform: 'main', action: 'preview' });
  ok(preview.status === 200 && preview.data.ok === true, 'POST 预览 200');
  ok(preview.data.preview.parts.every((part) => typeof part.text === 'string'), '预览每段带真实文本');
  const head = preview.data.preview.parts.find((part) => part.id === 'main-head');
  ok(head && head.text.includes('主人：理安'), '主循环引导头用角色卡 owner');

  const qqGroup = await post({ platform: 'qq', action: 'preview', stage: 'wake', event: 'qq:reason:bootstrap', scene: 'group' });
  const qqPrivate = await post({ platform: 'qq', action: 'preview', stage: 'wake', event: 'qq:reason:bootstrap', scene: 'private' });
  const groupText = (qqGroup.data.preview?.parts ?? []).map((part) => part.text).join('\n');
  const privateText = (qqPrivate.data.preview?.parts ?? []).map((part) => part.text).join('\n');
  ok(qqGroup.data.scene === 'group' && qqPrivate.data.scene === 'private', '预览返回群聊/私聊场景');
  ok(groupText.includes('群聊「测试群」') && groupText.includes('参与：'), '群聊预览带群专属样例');
  ok(privateText.includes('QQ 私聊') && !privateText.includes('群聊「测试群」'), '私聊预览不带群专属样例');

  // P55-R8：预览按场景走，返回 scenario/event/stage/中文名；场景表由后端给页面。
  const scenarioPreview = await post({ platform: 'qq', action: 'preview', scenario: 'qq:timer', scene: 'group' });
  ok(scenarioPreview.status === 200 && scenarioPreview.data.ok === true, '按场景预览 200');
  ok(scenarioPreview.data.scenario === 'qq:timer' && scenarioPreview.data.scenarioLabel === '定时醒来', '预览回传场景 id + 中文名');
  ok(scenarioPreview.data.stage === 'wake' && scenarioPreview.data.event === 'qq:reason:timer', '预览回传派生的 stage/event');
  ok(Array.isArray(scenarioPreview.data.scenarioGroups) && scenarioPreview.data.scenarioGroups.length === 7, '预览接口带七面场景分组（含游戏）');
  const defaultPreview = await post({ platform: 'qq', action: 'preview', scene: 'group' });
  ok(defaultPreview.data.scenario === 'qq:called' && defaultPreview.data.scenarioLabel === '被叫醒', '不传场景时用该面默认场景');
  const badScenario = await post({ platform: 'qq', action: 'preview', scenario: 'bili:dm' });
  ok(badScenario.status === 400 && badScenario.data.code === 'PROMPT_SCENARIO', '跨面场景预览 400');

  const scenarioGet = await get('platform=qq&scenario=qq:catchup');
  ok(scenarioGet.status === 200 && scenarioGet.data.scenario === 'qq:catchup' && scenarioGet.data.scenarioLabel === '补历史', 'GET 也接受场景');
  ok(Array.isArray(scenarioGet.data.scenarios) && scenarioGet.data.scenarios.length === 34, 'GET 返回 34 个场景（P80-S6 加游戏 4 个）');
  ok(Array.isArray(scenarioGet.data.scenarioGroups) && scenarioGet.data.scenarioGroups.map((item) => item.platform).join(',') === 'main,qq,wechat,bili,work,paint,game',
    'GET 场景按 主循环/QQ/微信/B站/工作/画画/游戏 分组');
  const badGet = await get('platform=qq&scenario=qq:nope');
  ok(badGet.status === 400 && badGet.data.code === 'PROMPT_SCENARIO', 'GET 非法场景 400');

  // P55-R9：预览接口接受 turn 并透传。
  const turnFirst = await post({ platform: 'qq', action: 'preview', scenario: 'qq:called', turn: 'first' });
  ok(turnFirst.status === 200 && turnFirst.data.turn === 'first', '预览透传 turn=first');
  ok(turnFirst.data.scenario === 'qq:called' && turnFirst.data.scenarioLabel === '被叫醒', 'turn 不破坏场景信息');
  const turnContinue = await post({ platform: 'qq', action: 'preview', scenario: 'qq:called', turn: 'continue' });
  ok(turnContinue.status === 200 && turnContinue.data.turn === 'continue', '预览透传 turn=continue');
  const turnGet = await get('platform=qq&scenario=qq:called&turn=continue');
  ok(turnGet.status === 200 && turnGet.data.turn === 'continue', 'GET 也接受 turn');
  const badTurn = await post({ platform: 'qq', action: 'preview', scenario: 'qq:called', turn: 'bogus' });
  ok(badTurn.status === 200 && badTurn.data.turn === '', '非法 turn 按不传处理（兼容）');

  // P18-R2：内建全局段已删，板块段拒绝按板块覆盖（R3 的 project-map 再补全局覆盖测试）。
  const saved = await post({ platform: 'qq', action: 'platform-save', id: 'qq-framework', body: 'x' });
  ok(saved.data.code === 'PROMPT_GLOBAL_ONLY', '板块段拒绝按板块覆盖');

  const varSaved = await post({ platform: 'qq', action: 'variable-save', name: 'owner', value: '新主人' });
  ok(varSaved.status === 200 && varSaved.data.value === '新主人', 'owner 写回成功');
  ok(lastPatch?.id === 'c1' && lastPatch?.body?.patch?.ji?.family?.owner === '新主人', '走角色卡服务写回 ji.family.owner');

  const badVar = await post({ platform: 'qq', action: 'variable-save', name: 'characterName', value: 'x' });
  ok(badVar.status === 400 && badVar.data.code === 'PROMPT_VAR_NAME', '非 owner 变量拒绝');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-modules-route 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-modules-route 通过');
