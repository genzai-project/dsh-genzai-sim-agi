#!/usr/bin/env node
/**
 * P40-R5 / P77-S6：「工具」页的只读后端 —— 同源求值视图。
 *  - src/tool-surface-view.js：buildToolSurfaceView（systems/scenes/profiles/switches）来自唯一求值函数
 *  - lib/routes/tools.js：GET 只读、POST 405、失败带 code/error/hint、config 由调用方/已保存配置注入
 *  - api.js：/tools 路由已登记
 */
import assert from 'node:assert/strict';
import { buildToolsView, buildToolSurfaceView, buildToolSwitches, TOOL_SYSTEM_DEFS } from '../../../src/tool-surface-view.js';
import { createToolsHandler } from '../lib/routes/tools.js';
import { createApiRoutes } from '../lib/routes/api.js';

// 显式用“出厂默认形状”的配置，不读真实 data/。
const DEFAULT_SHAPE = {
  socialV2: {
    tools: {
      sendVoice: false, setStickerRemark: false,
    },
    voice: { enabled: false },
    sticker: { enabled: true },
    localText: { roles: { main: true, work: true, qq: true, bili: true } },
  },
  wechat: {
    voice: { asr: { enabled: false }, tts: { enabled: false } },
    moments: { read: true, manualLike: true, manualComment: true, manualPublish: false, publish: { enabled: false } },
  },
};
const view = buildToolSurfaceView({ config: DEFAULT_SHAPE, leaseValid: false });
const legacy = buildToolsView();

assert.equal(view.prefix, 'mcp__genzai__');
assert.equal(view.paintPrefix, 'mcp__paint__');
// P80-S6：主服务加 home_game → genzai 88 / 合计 92。
assert.equal(view.total, 92, `已注册 MCP 工具应为 92（genzai 88 + paint 4），实际 ${view.total}`);
assert.deepEqual(view.servers.map((server) => server.id), ['genzai', 'paint', 'host']);
assert.deepEqual(view.servers.slice(0, 2).map((server) => server.count), [88, 4]);
assert.equal(view.counts.mcpRegistered, 92);
assert.ok(view.servers[2].count >= 50, '宿主内置目录应列出已知宿主工具');
assert.equal(legacy.total, 92, '旧名 buildToolsView() 同一份输出（P80-S6：92）');

// 页面系统：六个，顺序固定；正是六个子系统叫法（无 dev、无 bili 英文名）。
assert.deepEqual(view.systems.map((s) => s.id), ['main', 'qq', 'wechat', 'bili', 'work', 'paint']);
assert.deepEqual(view.systems.map((s) => s.label), ['主循环', 'QQ', '微信', 'B站', '工作', '画画']);
assert.deepEqual(TOOL_SYSTEM_DEFS.map((s) => s.id), ['main', 'qq', 'wechat', 'bili', 'work', 'paint']);
const bySystem = Object.fromEntries(view.systems.map((s) => [s.id, s]));
assert.deepEqual(bySystem.main.scenes.map((s) => s.id), ['main', 'main-self-work', 'main-intent', 'main-sleeping']);
assert.deepEqual(bySystem.work.scenes.map((s) => s.profile), ['work', 'work-safe', 'work-danger']);
assert.ok(bySystem.work.scenes[0].label.includes('3 级') && bySystem.work.scenes[1].label.includes('2 级') && bySystem.work.scenes[2].label.includes('1 级'),
  '工作场景：3 级 = work、2 级 = work-safe、1 级 = work-danger（旧标签写反已修）');
// P80-S6：加 game profile（第七个子系统的工具面）。
assert.deepEqual(view.profiles.map((p) => p.id), ['main', 'qq', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'game', 'dev']);
assert.equal(view.profiles.find((p) => p.id === 'dev').selectable, false, 'dev 是规则 profile，不是可选页面系统');
assert.ok(!view.systems.some((s) => s.id === 'dev'), 'dev 不出现在页面系统选择器');

// 每个场景：计数自洽、每个工具都有用途/来源/隐藏原因码表标签。
for (const scene of view.scenes) {
  const visible = scene.tools.filter((t) => t.visible);
  assert.equal(scene.summary.visibleCount, visible.length, `${scene.id}: visibleCount 与工具列表一致`);
  assert.equal(scene.summary.hiddenCount, scene.tools.length - visible.length, `${scene.id}: hiddenCount 一致`);
  assert.equal(scene.summary.totalCount, scene.tools.length, `${scene.id}: totalCount 一致`);
  for (const tool of scene.tools) {
    assert.ok(tool.key && tool.fullName && tool.shortName, `${scene.id}/${tool.fullName}: 标识齐全`);
    assert.ok(tool.purpose && tool.purpose.trim().length >= 4, `${scene.id}/${tool.fullName}: 一句话用途不缺失`);
    assert.ok(['genzai-mcp', 'paint-mcp', 'host'].includes(tool.source), `${scene.id}/${tool.fullName}: source 合法`);
    assert.ok(Array.isArray(tool.hiddenReasons), 'hiddenReasons 是数组');
    if (tool.visible) assert.equal(tool.hiddenReasons.length, 0, `${tool.fullName}: 可见工具不应带隐藏原因`);
    else {
      assert.ok(tool.hiddenReasons.length > 0, `${tool.fullName}: 隐藏工具必须有原因`);
      for (const r of tool.hiddenReasons) assert.ok(r.code && r.label, `${tool.fullName}: 原因要有 code + 中文 label`);
    }
  }
}

// 默认配置的关键事实：旧页面漏的 paint_video/paint_music 必须出现；主循环可见宿主提问/待办；CUA 依租约。
const paint = bySystem.paint.scenes[0];
for (const name of ['paint_status', 'paint_image', 'paint_video', 'paint_music']) {
  assert.ok(paint.tools.some((t) => t.visible && t.shortName === name && t.source === 'paint-mcp'), `画画场景应可见 ${name}`);
}
const mainScene = bySystem.main.scenes[0];
assert.ok(mainScene.tools.some((t) => t.visible && t.fullName === 'ask_user_question' && t.source === 'host'), '主循环可见宿主 ask_user_question');
assert.ok(mainScene.tools.some((t) => t.visible && t.fullName === 'todo_write' && t.source === 'host'), '主循环可见宿主 todo_write');
const cuaNoLease = mainScene.tools.find((t) => t.fullName === 'cua_run_code');
assert.ok(cuaNoLease && !cuaNoLease.visible && cuaNoLease.hiddenReasons.some((r) => r.code === 'cua-no-lease'), '主循环 CUA 无租约 → cua-no-lease');
const leased = buildToolSurfaceView({ config: DEFAULT_SHAPE, leaseValid: true });
const cuaLeased = leased.systems[0].scenes[0].tools.find((t) => t.fullName === 'cua_run_code');
assert.ok(cuaLeased && cuaLeased.visible && cuaLeased.needsRestart === false, '主循环有租约 → CUA 可见且为即时条件（不需重启）');
assert.ok(mainScene.tools.some((t) => t.fullName === 'read' && !t.visible && t.hiddenReasons.some((r) => r.code === 'host-not-provided')), '主循环不挂本地 read → host-not-provided');
assert.ok(!mainScene.tools.some((t) => t.fullName.endsWith('qq_read') && t.visible), '主循环看不到 QQ 工具');

// 主循环回合/睡眠条件收窄（只影响执行期，schema 不变 → 隐藏原因为回合码）。
const selfWork = bySystem.main.scenes[1];
assert.equal(selfWork.summary.visibleCount, 5, '自选任务回合只放行 5 个工具');
assert.ok(selfWork.tools.filter((t) => t.visible).every((t) => ['home_memory_deep', 'home_inner_state', 'home_console_say', 'home_command', 'home_subsystem'].map((n) => `mcp__genzai__${n}`).includes(t.fullName)));
assert.ok(selfWork.tools.some((t) => !t.visible && t.hiddenReasons.some((r) => r.code === 'turn-self-work')), '被收窄工具给出 turn-self-work');
const intent = bySystem.main.scenes[2];
assert.deepEqual(intent.tools.filter((t) => t.visible).map((t) => t.fullName).sort(), ['mcp__genzai__home_inner_state', 'mcp__genzai__home_subsystem']);
const sleeping = bySystem.main.scenes[3];
assert.ok(sleeping.tools.filter((t) => t.visible).every((t) => t.fullName === 'mcp__genzai__home_subsystem' || /^mcp__genzai__home_(inner_state|character_card|prompt|mailbox|memory_deep|memory_access)$/.test(t.fullName)));
assert.ok(sleeping.tools.some((t) => !t.visible && t.hiddenReasons.some((r) => r.code === 'life-sleeping')), '睡眠中给出 life-sleeping');

// 默认 QQ：55 个静态放行 − 3 个能力/默认关 − 5 个 balanced 档位 = 47；微信：静态 33 − 3 = 30。
const qq = bySystem.qq.scenes[0];
assert.equal(qq.summary.visibleCount, 47, `QQ 默认 preflight 应 47，实际 ${qq.summary.visibleCount}`);
assert.ok(qq.tools.every((t) => t.source !== 'host' || !t.visible), 'QQ 默认不挂宿主 ask/todo（chat-profile-no-ask-todo 或未挂载）');
const qqAsk = qq.tools.find((t) => t.fullName === 'ask_user_question');
assert.ok(qqAsk && qqAsk.hiddenReasons.some((r) => r.code === 'chat-profile-no-ask-todo'), 'QQ ask_user_question 原因是 chat-profile-no-ask-todo');
assert.ok(qq.tools.some((t) => t.fullName === 'mcp__genzai__qq_get_unread_messages' && t.hiddenReasons.some((r) => r.code === 'tool-profile-hidden:balanced')), 'QQ balanced 隐藏读未读');
assert.ok(qq.tools.some((t) => t.fullName === 'mcp__genzai__qq_send_voice' && t.hiddenReasons.some((r) => r.code === 'capability-off:socialV2.voice.enabled')), 'QQ 语音默认关给出能力原因');
const wx = bySystem.wechat.scenes[0];
assert.equal(wx.summary.visibleCount, 30, `微信默认 preflight 应 30，实际 ${wx.summary.visibleCount}`);
assert.ok(wx.tools.some((t) => t.fullName === 'mcp__genzai__wx_publish_moment' && t.hiddenReasons.some((r) => r.code === 'capability-off:wechat.moments.manualPublish')), '朋友圈发布默认关给出 manualPublish 原因');
assert.ok(wx.tools.some((t) => t.fullName === 'mcp__genzai__wx_list_moments' && t.visible), '朋友圈读取默认开（read=true）→ wx_list_moments 可见');

// 旧收尾/设唤醒工具按运行时事实：仍可见可调（只带兼容说明，不是 hidden/retired）。
for (const short of ['qq_close_conversation', 'qq_reply_and_finish', 'qq_set_wake_config']) {
  const t = qq.tools.find((x) => x.shortName === short);
  assert.ok(t && t.visible && t.legacyCompat === true && t.note.includes('兼容保留'), `${short} 按运行时实况：可见 + 兼容说明`);
  assert.ok(!t.hiddenReasons.some((r) => ['retired', 'qq-legacy-closure'].includes(r.code)), `${short} 不应被标成 retired/qq-legacy-closure`);
}
// 第三方上下文工具（宿主）→ retired。
assert.ok(qq.tools.some((t) => t.fullName === 'compress' && t.hiddenReasons.some((r) => r.code === 'retired')), 'retired 原因码表可用');

// 开关区：只列真正生效的（39 个 flag + toolProfile + 4 角色 + 9 能力）；三个调用期开关如实标注。
const sw = view.switches;
assert.equal(sw.dropped.length, 0, `没有失效/无影响的开关被展示或误删：${JSON.stringify(sw.dropped)}`);
const items = sw.groups.flatMap((g) => g.items);
const paths = items.map((i) => i.path);
assert.equal(new Set(paths).size, paths.length, '开关路径不重复');
for (const flag of ['sendGroup', 'sendPrivate', 'reply']) {
  const item = items.find((i) => i.path === `socialV2.tools.${flag}`);
  assert.ok(item && item.timing === 'call' && item.affectsCount === 0 && /调用期/.test(item.timingLabel), `${flag} 仅调用期 403，如实标注、不冒充隐藏 schema`);
}
for (const flag of ['sendMessage', 'getSnapshot', 'sendFile', 'commands', 'subsystems', 'capability', 'localText']) {
  const item = items.find((i) => i.path === `socialV2.tools.${flag}`);
  assert.ok(item && item.timing === 'restart' && item.affectsCount > 0, `${flag} 是真实注册期开关（affects>0）`);
}
const tpItem = items.find((i) => i.path === 'socialV2.toolProfile');
assert.ok(tpItem && tpItem.kind === 'select' && tpItem.affectsCount === 9, 'toolProfile：compact 影响 9 个 QQ 工具（balanced 5 个）');
for (const role of ['main', 'work', 'qq', 'bili']) assert.ok(items.some((i) => i.path === `socialV2.localText.roles.${role}`), `localText.roles.${role} 在开关区`);
for (const path of ['socialV2.voice.enabled', 'socialV2.sticker.enabled', 'wechat.voice.asr.enabled', 'wechat.voice.tts.enabled', 'wechat.moments.read', 'wechat.moments.manualLike', 'wechat.moments.manualComment', 'wechat.moments.manualPublish', 'wechat.moments.publish.enabled']) {
  const item = items.find((i) => i.path === path);
  assert.ok(item && item.timing === 'guard-restart' && item.affectsCount > 0, `${path} 能力开关在列且标守卫即时/schema 需重启`);
}
assert.ok(!items.some((i) => /listVoices|languageMode|skillAdmin/.test(i.path)), '旧假开关（listVoices/languageMode/skillAdmin）不再出现');
assert.ok(sw.readOnly.some((r) => r.label.includes('宿主内置') && r.readOnly === true), '宿主工具目录只读说明在列');
assert.ok(/按当前已保存配置预演/.test(view.caveat) && /完全重启 DSH/.test(view.caveat), 'caveat 写明按已保存配置预演 + 完全重启 DSH 后 schema 才更新');

// 开关随配置变化：关闭 capability → main 少 home_capability；full 档位 → QQ 多 5 个；微信发布全开 → 多 1 个。
{
  const cfgNoCap = JSON.parse(JSON.stringify(DEFAULT_SHAPE));
  cfgNoCap.socialV2.tools.capability = false;
  const noCap = buildToolSurfaceView({ config: cfgNoCap });
  assert.equal(noCap.systems[0].scenes[0].summary.visibleCount, mainScene.summary.visibleCount - 1);
  assert.ok(noCap.systems[0].scenes[0].tools.find((t) => t.shortName === 'home_capability').hiddenReasons.some((r) => r.code === 'flag-off:capability'));
  const cfgFull = JSON.parse(JSON.stringify(DEFAULT_SHAPE));
  cfgFull.socialV2.toolProfile = 'full';
  const fullView = buildToolSurfaceView({ config: cfgFull });
  assert.equal(fullView.systems[1].scenes[0].summary.visibleCount, 52, 'QQ full 档位：55 静态 − 3 = 52');
  const cfgCompact = JSON.parse(JSON.stringify(DEFAULT_SHAPE));
  cfgCompact.socialV2.toolProfile = 'compact';
  assert.equal(buildToolSurfaceView({ config: cfgCompact }).systems[1].scenes[0].summary.visibleCount, 44, 'QQ compact 档位：full 52 − compact 新增隐藏 3（另 6 个已计入 balanced/默认关）= 44');
  const cfgWx = JSON.parse(JSON.stringify(DEFAULT_SHAPE));
  cfgWx.wechat.moments.manualPublish = true;
  cfgWx.wechat.moments.publish.enabled = true;
  assert.equal(buildToolSurfaceView({ config: cfgWx }).systems[2].scenes[0].summary.visibleCount, 31, '微信朋友圈发布全开 +1');
  const sw2 = buildToolSwitches(cfgWx);
  const pub = sw2.groups.flatMap((g) => g.items).find((i) => i.path === 'socialV2.moments.manualPublish' || i.path === 'wechat.moments.manualPublish');
  assert.ok(pub && pub.value === true, '开关区 value 反映已保存配置');
}

// GET 200 / POST 405；失败带 code/error/hint；路由已登记。
{
  const handler = createToolsHandler({ json: (res, status, payload) => { res.status = status; res.payload = payload; }, readConfig: () => DEFAULT_SHAPE, leaseValid: false });
  const res = {};
  await handler({ method: 'GET' }, res);
  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.systems.length, 6);
  assert.equal(res.payload.systems[0].scenes[0].tools.find((t) => t.fullName === 'cua_run_code').visible, false);

  const resLease = {};
  await createToolsHandler({ json: (res2, status, payload) => { res2.status = status; res2.payload = payload; }, readConfig: () => DEFAULT_SHAPE, leaseValid: true })({ method: 'GET' }, resLease);
  assert.equal(resLease.payload.systems[0].scenes[0].tools.find((t) => t.fullName === 'cua_run_code').visible, true);

  const res2 = {};
  await handler({ method: 'POST' }, res2);
  assert.equal(res2.status, 405);
  assert.equal(res2.payload.code, 'TOOLS_METHOD');
  assert.ok(res2.payload.hint);

  const res3 = {};
  await createToolsHandler({ json: (r, status, payload) => { r.status = status; r.payload = payload; }, readConfig: () => { throw new Error('config boom'); } })({ method: 'GET' }, res3);
  assert.equal(res3.status, 500);
  assert.equal(res3.payload.code, 'TOOLS_VIEW_FAILED');
  assert.ok(res3.payload.error.includes('config boom') && res3.payload.hint);
}

{
  const tools = createToolsHandler({ json: () => {} });
  const h = new Proxy({ tools }, { get: (target, key) => (key in target ? target[key] : () => {}) });
  const routes = createApiRoutes({ API_PREFIX: '/api/genzai', json: () => {}, h });
  const match = routes.match('/api/genzai/tools');
  assert.ok(match, '/api/genzai/tools 未登记');
  assert.equal(match.exact, true);
  assert.equal(match.handler, tools);
}

console.log(`✓ test-tools-api：6 个页面系统 / ${view.scenes.length} 个场景 / MCP ${view.total} 个（genzai 87 + paint 4） / 开关 ${view.switches.groups.flatMap((g) => g.items).length} 个`);
