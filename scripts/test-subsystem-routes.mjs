// 子系统工具路由：principal 校验、能力矩阵、请求队列、命令表、desired 启停。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { createCommand, commandsPath } from '../src/subsystems/commands.js';
import { readDesired, readSubsystemState } from '../src/subsystems/state.js';
import { addOwnerCode } from '../src/subsystems/owner-codes.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-subsystem-routes-'));
try {
  const mainToken = issuePrincipalToken(tmp, 'main');
  const workToken = issuePrincipalToken(tmp, 'work');
  const biliToken = issuePrincipalToken(tmp, 'bili');
  const paintToken = issuePrincipalToken(tmp, 'paint');
  const qqToken = 'qq-fake-token';
  const cfg = {
    ownerQQ: '10001',
    subsystems: {
      main: { enabled: true }, qq: { enabled: false },
      bili: { enabled: false }, work: { enabled: true },
    },
  };
  const routes = createSubsystemRoutes({
    readBody: async (req) => (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})),
    readCurrentCharacter: () => ({ id: 'c1', name: '测试' }),
    currentCharacterDir: () => tmp,
    principalFor: (key, token) => principalForKey(key, token, {
      characterDir: tmp,
      qqTokenOk: (k, t) => k === 'group:1' && t === qqToken,
    }),
    getCfg: () => cfg,
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const last = () => responses[responses.length - 1];
  const url = (key) => ({ searchParams: new URLSearchParams(key ? { key } : {}) });

  await routes.subsystem({ method: 'GET', headers: { 'x-agent-token': mainToken }, body: null }, {}, url('subsystem:main'), sendJson);
  ok(last().status === 200, '主循环 status 200');
  ok(last().body.principal.id === 'main', 'status 返回 principal');
  ok(last().body.capabilities === undefined, 'P39：默认 status 不带静态能力表');
  ok(last().body.switches.main === true && last().body.switches.bili === false, 'status 返回开关');
  await routes.subsystem({ method: 'GET', headers: { 'x-agent-token': mainToken }, body: null }, {}, { searchParams: new URLSearchParams({ key: 'subsystem:main', detail: '1' }) }, sendJson);
  ok(last().body.capabilities.includes('inner.write'), 'detail=1 时能力表含 inner.write');

  // 无令牌/错令牌
  await routes.subsystem({ method: 'GET', headers: {}, body: null }, {}, url('subsystem:main'), sendJson);
  ok(last().status === 403 && last().body.code === 'SUBSYSTEM_TOKEN', '无令牌拒绝');
  await routes.subsystem({ method: 'GET', headers: { 'x-agent-token': 'bad' }, body: null }, {}, url('subsystem:main'), sendJson);
  ok(last().status === 403 && last().body.code === 'AGENT_TOKEN_INVALID', '错令牌拒绝');

  // 工作提交内心请求，主循环处理
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': workToken },
    body: { key: 'subsystem:work:t1', action: 'request-change', kind: 'inner', changes: { feelings: { happy: 1 } }, reason: 'test' },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.request.status === 'pending', '工作提交内心请求');
  const requestId = last().body.request.id;
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'list-requests' },
  }, {}, url(), sendJson);
  ok(last().body.items.length === 1, '主循环能列请求');
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'wait', timeoutMs: 5000 },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.event === 'request', '主循环 wait 能收到请求事件', JSON.stringify(last()));
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'wait', timeoutMs: 1000 },
  }, {}, url(), sendJson);
  ok(last().status === 403, 'QQ 不能使用主循环 wait');
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'resolve-request', requestId, status: 'applied' },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.request.status === 'applied', '主循环处理请求');

  // 启停：总开关关着 -> 409；开着 -> 写 desired
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'start', target: 'bili' },
  }, {}, url(), sendJson);
  ok(last().status === 409 && last().body.code === 'SUBSYSTEM_SWITCH_OFF', 'B站 总开关关着时拒绝启动');
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'start', target: 'work' },
  }, {}, url(), sendJson);
  ok(last().status === 200 && readDesired(tmp).targets.work.desired === true, '主循环可请求启动工作');
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': workToken },
    body: { key: 'subsystem:work:t1', action: 'start', target: 'main' },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'SUBSYSTEM_CAPABILITY', '工作不能启停子系统');

  // 命令表：主循环创建、工作审、主循环不能代替主人批准
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'create', command: { target: 'work', goal: '改一个文件', risk: 'R1' } },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.command.state === 'draft', '主循环创建命令');
  const commandId = last().body.command.id;
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': workToken },
    body: { key: 'subsystem:work:t1', action: 'update', id: commandId, command: { state: 'reviewed' } },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.command.state === 'reviewed', '工作审核命令');
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'update', id: commandId, command: { state: 'owner_approved' } },
  }, {}, url(), sendJson);
  ok(last().status === 409 && last().body.code === 'COMMAND_TRANSITION', '主循环不能代替主人批准');
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': workToken },
    body: { key: 'subsystem:work:t1', action: 'update', id: commandId, command: { state: 'owner_approved' } },
  }, {}, url(), sendJson);
  ok(last().status === 409, '工作也不能自己批准');
  await routes.command({ method: 'GET', headers: { 'x-agent-token': mainToken } }, {}, url('subsystem:main'), sendJson);
  ok(last().status === 200 && last().body.commands.length === 1, '命令列表可读');

  // P22-R2：列表/状态/等待只回摘要，完整命令用 status 单条取。
  {
    const file = commandsPath(tmp);
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    const item = store.items.find((entry) => entry.id === commandId);
    item.question = `问${'题'.repeat(500)}`;
    item.plan = `计${'划'.repeat(1000)}`;
    item.result = { ok: true, summary: `结${'果'.repeat(300)}`, error: '', artifacts: [] };
    item.transitions = Array.from({ length: 12 }, (_, i) => ({ from: 'draft', to: `s${i}`, at: 'x', by: 'main', note: 'n' }));
    fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`);

    await routes.subsystem({ method: 'GET', headers: { 'x-agent-token': mainToken } }, {}, url('subsystem:main'), sendJson);
    const statusRow = last().body.commands.find((entry) => entry.id === commandId);
    ok(Boolean(statusRow), 'status 返回命令摘要');
    ok(statusRow.questionPreview.length === 80 && statusRow.hasQuestion === true, 'status 摘要带问题预览');
    for (const key of ['question', 'plan', 'result', 'transitions', 'payload']) {
      ok(!(key in statusRow), `status 摘要不含 ${key}`);
    }
    ok(last().body.commandCounts?.total >= 1, 'status 带命令计数');

    await routes.command({ method: 'GET', headers: { 'x-agent-token': mainToken } }, {}, url('subsystem:main'), sendJson);
    const listRow = last().body.commands.find((entry) => entry.id === commandId);
    ok(Boolean(listRow) && !('question' in listRow) && !('plan' in listRow), 'list 只回摘要');
    ok(last().body.commandCounts?.total >= 1, 'list 带命令计数');

    await routes.command({
      method: 'POST', headers: { 'x-agent-token': mainToken },
      body: { key: 'subsystem:main', action: 'status', id: commandId },
    }, {}, url(), sendJson);
    ok(last().status === 200 && last().body.command.question === item.question, 'status 单条仍返回完整问题');
    ok(last().body.command.plan === item.plan && Array.isArray(last().body.command.transitions), 'status 单条仍返回计划/流转');
  }

  // QQ/B站：不能建草稿，只能回写自己 running 命令的 result
  function seedRunning(target, goal) {
    const created = createCommand(tmp, { target, goal }, { by: 'main', characterId: 'c1' });
    const file = commandsPath(tmp);
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    const item = store.items.find((entry) => entry.id === created.command.id);
    item.state = 'running';
    fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`);
    return created.command.id;
  }

  function setCommandState(id, state, result = null) {
    const file = commandsPath(tmp);
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    const item = store.items.find((entry) => entry.id === id);
    item.state = state;
    item.result = result;
    fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`);
  }

  await routes.command({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'create', command: { target: 'qq', goal: 'QQ 自己开单' } },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'COMMAND_RESULT_ONLY', 'QQ 不能创建命令草稿');
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': biliToken },
    body: { key: 'bili', action: 'create', command: { target: 'bili', goal: 'B站 自己开单' } },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'COMMAND_RESULT_ONLY', 'B站 不能创建命令草稿');

  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'request-change', kind: 'card', changes: { ji: { identity: { realName: '鲸' } } } },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.request.kind === 'card', 'QQ 可提交角色卡请求');
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'update', id: commandId, command: { state: 'running' } },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'COMMAND_RESULT_TARGET', 'QQ 不能碰 target=work 的命令', JSON.stringify(last()));

  await routes.command({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'create', command: { target: 'qq', goal: 'QQ 结果回写测试', payload: { key: 'private:123' } } },
  }, {}, url(), sendJson);
  const qqDraftId = last().body.command.id;
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'update', id: qqDraftId, command: { plan: '偷偷改计划' } },
  }, {}, url(), sendJson);
  ok(last().status === 409 && last().body.code === 'COMMAND_RESULT_STATE', 'QQ 不能改非 running 命令', JSON.stringify(last()));

  const qqRunning = seedRunning('qq', 'QQ 回写自己的结果');
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'update', id: qqRunning, command: { plan: '偷偷改计划' } },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'COMMAND_RESULT_FIELDS', 'QQ 不能改 running 命令的计划');
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'update', id: qqRunning, command: { state: 'done', result: { ok: true, summary: 'QQ 已回写' } } },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.command.state === 'done' && last().body.command.resultOk === true, 'QQ 可回写 running 命令结果');

  const biliRunning = seedRunning('bili', 'B站 回写自己的结果');
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'update', id: biliRunning, command: { state: 'done', result: { ok: true } } },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'COMMAND_RESULT_TARGET', 'QQ 不能回写 B站 命令');
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': biliToken },
    body: { key: 'bili', action: 'update', id: biliRunning, command: { state: 'done', result: { ok: true, summary: 'B站 已回写' } } },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.command.state === 'done', 'B站 可回写自己的 running 命令结果');

  // P47-fix1：两步回写不再丢结果。
  const biliTwoStep = seedRunning('bili', 'B站 两步回写');
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': biliToken },
    body: { key: 'bili', action: 'update', id: biliTwoStep, command: { result: { ok: true, summary: '先写结果' } } },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.command.state === 'running' && last().body.command.resultOk === true, 'B站 running 时只写 result 可保存', JSON.stringify(last()));
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': biliToken },
    body: { key: 'bili', action: 'update', id: biliTwoStep, command: { state: 'done' } },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.command.state === 'done' && last().body.command.resultOk === true, 'B站 先 result 再 done 保留结果', JSON.stringify(last()));

  // 已经 done 但结果空：允许补一次；补过后不能再覆盖；也不能改回 running。
  const biliDoneEmpty = seedRunning('bili', 'B站 done 空结果');
  setCommandState(biliDoneEmpty, 'done', null);
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': biliToken },
    body: { key: 'bili', action: 'update', id: biliDoneEmpty, command: { result: { ok: true, summary: '补回写' } } },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.command.state === 'done' && last().body.command.resultOk === true, 'B站 done 空结果可补一次', JSON.stringify(last()));
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': biliToken },
    body: { key: 'bili', action: 'update', id: biliDoneEmpty, command: { result: { ok: true, summary: '再改' } } },
  }, {}, url(), sendJson);
  ok(last().status === 409 && last().body.code === 'COMMAND_RESULT_FROZEN', 'B站 已有结果不能再覆盖', JSON.stringify(last()));
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': biliToken },
    body: { key: 'bili', action: 'update', id: biliDoneEmpty, command: { state: 'running' } },
  }, {}, url(), sendJson);
  ok(last().status === 409 && last().body.code === 'COMMAND_RESULT_STATE', 'B站 done 不能改回 running', JSON.stringify(last()));

  const biliPlanned = seedRunning('bili', 'B站 planned 结果');
  setCommandState(biliPlanned, 'planned', null);
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': biliToken },
    body: { key: 'bili', action: 'update', id: biliPlanned, command: { result: { ok: true, summary: 'plan 阶段写结果' } } },
  }, {}, url(), sendJson);
  ok(last().status === 409 && last().body.code === 'COMMAND_RESULT_STATE', 'B站 planned 不能写结果', JSON.stringify(last()));

  await routes.command({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'create', command: { target: 'work', goal: '偷偷改文件' } },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'COMMAND_RESULT_ONLY', 'QQ 不能建任何 target 的命令');

  // subsystem 启停申请 + 心跳设定
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'request-change', kind: 'subsystem', changes: { target: 'work', action: 'start' }, reason: '测试申请' },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.request.kind === 'subsystem' && last().body.request.changes.target === 'work', 'QQ 能提交子系统启停申请');
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'request-change', kind: 'work', changes: { taskCode: '归档-1114', goal: '归档前代会话', files: [], risk: 'R2' }, reason: '测试工作申请' },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.request.kind === 'work' && last().body.request.changes.goal === '归档前代会话', 'QQ 能提交工作任务申请');
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'request-change', kind: 'work', changes: {} },
  }, {}, url(), sendJson);
  ok(last().status === 400 && last().body.code === 'WORK_REQUEST_GOAL', '工作申请必须有 goal');
  // P74-R11：旧 set-heartbeat 退役（410 HEARTBEAT_RETIRED，提示改用 set-rhythm）；set-rhythm 只给主循环调 cadence。
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'set-heartbeat', intervalMs: 60000 },
  }, {}, url(), sendJson);
  ok(last().status === 410 && last().body.ok === false && last().body.code === 'HEARTBEAT_RETIRED' && String(last().body.hint).includes('set-rhythm'), '旧 set-heartbeat → 410 HEARTBEAT_RETIRED + 迁移提示 set-rhythm');
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'set-rhythm', changes: { selfMinutes: 45 } },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'RHYTHM_MAIN_ONLY', '非主循环/其它角色不能调主循环节奏（403 RHYTHM_MAIN_ONLY）');
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'set-rhythm', changes: { enabled: false } },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'RHYTHM_ENABLED_OWNER_ONLY', '角色不能改节律总开关 enabled（403 RHYTHM_ENABLED_OWNER_ONLY）');
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'set-rhythm', changes: { quietHours: [] } },
  }, {}, url(), sendJson);
  ok(last().status === 400 && last().body.code === 'RHYTHM_CADENCE_INVALID', 'set-rhythm 只收 selfMinutes/activeMinutes（其它字段 400）');
  // 注：合法 set-rhythm 的宿主往返（rhythmIntent → rhythm-service → rhythmIntentResult）在 test-main-rhythm 覆盖；
  // 这里不发起会等待 4.5 秒的请求（本测试的默认 sleep 定时器 unref，进程会提前退出）。
  await routes.subsystem({ method: 'GET', headers: { 'x-agent-token': mainToken } }, {}, url('subsystem:main'), sendJson);
  ok(last().body.heartbeat?.intervalMs !== 1800000, 'status 不再接受旧 30 分钟心跳写入（旧字段不驱动调度）');

  // 主人码入站后，主循环 wait 直接收到 owner-code，不再弹窗
  addOwnerCode(tmp, { code: '123456', kind: 'plan', commandId: 'cmd-owner' });
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'wait', timeoutMs: 5000 },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.event === 'owner-code' && last().body.code === '123456', '主循环 wait 收到主人码');

  // P39-R6：四个常驻系统都能请求自己的交接；工作不能。
  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'handoff', summary: '主循环上一段' },
  }, {}, url(), sendJson);
  ok(last().status === 200 && readDesired(tmp).handoff?.summary === '主循环上一段', '主循环可请求交接');

  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': qqToken },
    body: { key: 'group:1', action: 'handoff', summary: '群上一段' },
  }, {}, url(), sendJson);
  ok(last().status === 200 && readDesired(tmp).handoffs?.['qq|group:1']?.summary === '群上一段', 'QQ 按 key 请求交接');

  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': biliToken },
    body: { key: 'bili', action: 'handoff', summary: 'B站上一段' },
  }, {}, url(), sendJson);
  ok(last().status === 200 && readDesired(tmp).handoffs?.bili?.summary === 'B站上一段', 'B站可请求交接');

  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': paintToken },
    body: { key: 'paint', action: 'handoff', summary: '画画上一段' },
  }, {}, url(), sendJson);
  ok(last().status === 200 && readDesired(tmp).handoffs?.paint?.summary === '画画上一段', '画画可请求交接');

  await routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': workToken },
    body: { key: 'subsystem:work:t1', action: 'handoff', summary: '工作不该交接' },
  }, {}, url(), sendJson);
  ok(last().status === 403 && last().body.code === 'SUBSYSTEM_HANDOFF_SCOPE', '工作不能请求交接');

  // 命令记录确实落盘
  const state = readSubsystemState(tmp, 'c1');
  ok(state.version === 1, '运行态可读');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-subsystem-routes 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-routes 通过');
