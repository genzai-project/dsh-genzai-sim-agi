#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P72-S4 gate：电脑端桌宠页重构（默认折叠 / 旧控件有去处 / 轻量「姿态与动作链」卡 / 错误回退）。
 *
 * 三层（都不启动 Electron、不连真实宿主、不写 data/）：
 *   1. 纯函数：petMotionModel / petMotionConfirm / petStripDataPath 等（从 src-ui 16p-pet.js 抽取执行）；
 *   2. 静态契约：源码无内联 style / 原生 confirm / 旧路径与占位文案；旧文案钉点仍在；
 *   3. 离线渲染 + 真事件：极小 React 运行时（带 hooks/effect/重渲染）渲染 lib/client.js 的 PetTab，
 *      假 fetch 记录请求；点折叠头 / 自动活动 / 试播路线 / 暂停计时，核对 POST 体与回读确认；
 *      失败与「已发出未确认」不显示成功；dormant / 旧宿主 / reported:false / stale 不崩。
 *
 * 运行：node scripts/test-pet-page.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const PAGE = path.join(PLUGIN, 'src-ui', '16p-pet.js');
const CLIENT = path.join(PLUGIN, 'lib', 'client.js');
const CSS = path.join(PLUGIN, 'src-ui', 'console.css');
const source = fs.readFileSync(PAGE, 'utf8');
const clientSource = fs.readFileSync(CLIENT, 'utf8');
const css = fs.readFileSync(CSS, 'utf8');

let checks = 0; let failures = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label}${extra ? ` —— ${extra}` : ''}`); }
}

// ────────────────────────────────────────────────────────────────────────────
// 1. 纯函数（从页面源码抽取；与 test-pet-runtime-fallback 同一抽取思路）
// ────────────────────────────────────────────────────────────────────────────
const motionStart = source.indexOf('    /* ── 姿态与动作链（只读视图 + 操作确认）');
const motionEnd = source.indexOf('    /* ── 页面组件');
let P = null;
try {
  if (motionStart > 0 && motionEnd > motionStart) {
    P = new Function(`${source.slice(motionStart, motionEnd)}; return { petStripDataPath, petMotionReasonText, petMotionLabel, petMotionChoices, petMotionModel, petMotionConfirm, PET_MOTION_EMPTY };`)();
  }
} catch (error) {
  failures += 1;
  console.error(`✗ 动作链纯函数抽取失败：${String(error?.message || error)}`);
}
ok(Boolean(P && typeof P.petMotionModel === 'function' && typeof P.petMotionConfirm === 'function'), '动作链纯函数可抽取执行');

function liveMotion(extra = {}) {
  return {
    ok: true, reported: true, stale: false, hint: '', enabled: true, reason: '', packId: 'fixture', graphId: 'fixture-graph', graphRev: 'rev-7',
    form: 'flash', available: true, mode: 'pose', safetyPose: 'idle', poseId: 'idle', loopId: 'idle-loop', loopKind: 'cycle',
    edgeId: '', edgeFrom: '', edgeTo: '', routeId: '', routeStepIndex: -1, routeStepKind: '', goalPoseId: '', overlay: true,
    paused: false, auto: false, autoRequested: false, autoAllowed: true, blocked: '', capability: 'flash-full', capabilityReady: true,
    degraded: false, packDegraded: false, generation: 1, revision: 3, dead: false, runtimeReason: '', autoOverride: '',
    legacySceneYield: '', lastProAction: '', lastError: '', removed: {}, lastInterrupt: null, resumable: null,
    catalog: {
      graphId: 'fixture-graph', graphRev: 'rev-7', safetyPose: 'idle',
      poses: [
        { id: 'idle', label: '站好', role: 'core', direction: 'front', tags: [], defaultLoop: 'idle-loop', loops: [] },
        { id: 'wave', label: '挥手招呼', role: 'extension', direction: 'front', tags: [], defaultLoop: 'wave-loop', loops: [] },
        { id: 'sit', label: '坐下', role: 'core', direction: 'three-quarter', tags: [], defaultLoop: 'sit-loop', loops: [] },
      ],
      edges: [
        { id: 'idle-to-wave', label: '站好 → 挥手', from: 'idle', to: 'wave', weight: 1, priority: 1, cooldownMs: 0, durationMs: 800, tags: [] },
        { id: 'idle-to-sit', label: '站好 → 坐下', from: 'idle', to: 'sit', weight: 1, priority: 1, cooldownMs: 0, durationMs: 900, tags: [] },
      ],
      routes: [
        { id: 'wake-greet', label: '醒来 → 挥手', entryPose: 'idle', endPose: 'idle', repeat: 1, tags: [], steps: [{ kind: 'pose', pose: 'idle' }, { kind: 'edge', edge: 'idle-to-wave' }, { kind: 'pose', pose: 'wave' }] },
        { id: 'sit-down', label: '坐下歇会儿', entryPose: 'idle', endPose: 'idle', repeat: 1, tags: [], steps: [{ kind: 'pose', pose: 'idle' }, { kind: 'edge', edge: 'idle-to-sit' }] },
      ],
      capabilities: { flash: { poses: ['idle', 'wave', 'sit'], edges: ['idle-to-wave', 'idle-to-sit'], routes: ['wake-greet', 'sit-down'] } },
      legacy: { chainAliases: {}, unsupportedChains: {} },
    },
    capabilities: {
      flash: { available: true, poses: ['idle', 'wave', 'sit'], loops: ['idle-loop', 'wave-loop', 'sit-loop'], edges: ['idle-to-wave', 'idle-to-sit'], routes: ['wake-greet', 'sit-down'] },
      pro: { available: true, poses: ['idle', 'sit'], loops: ['idle-loop'], edges: ['idle-to-sit'], routes: [] },
      whale: { available: false, poses: [], loops: [], edges: [], routes: [] },
    },
    ...extra,
  };
}

if (P) {
  // ── 状态归一：空/旧宿主/未上报/dormant/stale/live/坏数据 ──────────────────
  const loading = P.petMotionModel(undefined);
  ok(loading.state === 'loading' && loading.canControl === false && /正在读取/.test(loading.headline), 'motion=undefined → 读取中，不给操作');
  const oldHost = P.petMotionModel(null);
  ok(oldHost.state === 'unavailable' && oldHost.badge === '旧宿主未提供' && /还没提供动作图状态/.test(oldHost.headline) && oldHost.canControl === false, 'motion=null（旧宿主）→ 明确空态、不假装能操作');
  const waiting = P.petMotionModel({ ok: true, reported: false, stale: false, hint: '动作图未启用或桌宠还没上报' });
  ok(waiting.state === 'waiting' && /还没上报/.test(waiting.headline) && /桌宠还没上报/.test(waiting.detail), 'reported:false → 等桌宠上报');
  const dormant = P.petMotionModel({ ok: true, reported: true, enabled: false, reason: 'no-pack' });
  ok(dormant.state === 'dormant' && dormant.badge === '未装动作图' && /还没安装动作图运行包/.test(dormant.detail) && dormant.canControl === false, 'dormant(no-pack) → 未装动作图，不显示试播');
  const disabled = P.petMotionModel({ ok: true, reported: true, enabled: false, reason: 'disabled' });
  ok(disabled.badge === '动作图已关闭' && /已关闭/.test(disabled.detail), 'dormant(disabled) → 已关闭');
  const badPack = P.petMotionModel({ ok: true, reported: true, enabled: false, reason: 'bad-graph-secret-detail' });
  ok(badPack.state === 'dormant' && /暂不可用/.test(badPack.detail) && !JSON.stringify(badPack).includes('bad-graph-secret-detail'), 'dormant(坏包原因) → 固定人话，不显示原始原因码');

  const live = P.petMotionModel(liveMotion());
  ok(live.state === 'live' && live.live === true && live.canControl === true, 'live → 可操作');
  ok(live.formText === 'flash（Q 版）' && live.poseText === '站好' && live.loopText === 'idle-loop · 循环', 'live：当前形态/姿势/循环文案');
  ok(live.graphRevText === 'rev-7' && live.badge === '动作图可用' && live.modeText === '在姿势上', 'live：图修订/可用状态');
  ok(live.routes.length === 2 && live.routes[0].label === '醒来 → 挥手' && live.poses.length === 3, 'live：路线/姿势清单来自 catalog ∩ capabilities');
  ok(live.autoOn === false && live.autoRequested === false && live.autoNote === '', 'live：自动活动关时无多余提示');

  const onEdge = P.petMotionModel(liveMotion({ edgeId: 'idle-to-wave', edgeFrom: 'idle', edgeTo: 'wave', mode: 'edge', poseId: 'wave' }));
  ok(onEdge.edgeText === '站好 → 挥手招呼' && onEdge.modeText === '走过渡边', '正在走的边：from → to 中文标签', onEdge.edgeText);
  const onRoute = P.petMotionModel(liveMotion({ routeId: 'wake-greet', routeStepIndex: 1, routeStepKind: 'edge' }));
  ok(onRoute.routeText === '醒来 → 挥手 · 第 2 步 / 共 3 步（走边）', '正在走的路线：路线名 + 第几步/共几步', onRoute.routeText);
  const autoBlocked = P.petMotionModel(liveMotion({ auto: false, autoRequested: true, blocked: 'quiet', autoAllowed: true }));
  ok(autoBlocked.autoNote.includes('安静时段') && autoBlocked.extraText.includes('安静时段'), '自动已请求但被闸门挡住 → 如实写被挡，不写「开」');
  const autoOn = P.petMotionModel(liveMotion({ auto: true, autoRequested: true, goalPoseId: 'sit' }));
  ok(autoOn.autoOn === true && autoOn.tone === 'ok' && /目标姿势：坐下/.test(autoOn.extraText), '自动活动开 + 目标姿势');
  const paused = P.petMotionModel(liveMotion({ paused: true }));
  ok(paused.paused === true && paused.badge === '已暂停' && paused.canControl === true && /冻结/.test(paused.headline), '暂停态：徽标/说明');
  const stale = P.petMotionModel(liveMotion({ stale: true }));
  ok(stale.canControl === false && /超过 2 分钟/.test(stale.staleNote) && stale.badge === '上次状态', 'stale → 显示上次状态并禁用操作');
  const dead = P.petMotionModel(liveMotion({ dead: true, available: false }));
  ok(dead.canControl === false && dead.badge === '动作图已停用' && !dead.canControl, 'dead → 不可操作');
  const resumable = P.petMotionModel(liveMotion({ resumable: { routeId: 'wake-greet', stepIndex: 1 } }));
  ok(resumable.resumableId === 'wake-greet' && resumable.resumableLabel === '醒来 → 挥手' && /可续播/.test(resumable.extraText), 'resumable → 续播入口与标签');
  const lastErr = P.petMotionModel(liveMotion({ lastError: 'PET_MOTION_BAD_INTERNAL_CODE' }));
  ok(!JSON.stringify(lastErr).includes('PET_MOTION_BAD_INTERNAL_CODE') && /报过错/.test(lastErr.extraText), 'lastError 原始码不外露');
  const proForm = P.petMotionModel(liveMotion({ form: 'pro', poseId: 'sit', capability: 'pro-subset', capabilityReady: true }));
  ok(proForm.formText === 'pro（少女版）' && proForm.poses.length === 2 && proForm.routes.length === 0 && proForm.headline === 'pro 可用子集', 'pro 形态：只列可用子集，没有路线时不硬塞');
  const whaleForm = P.petMotionModel(liveMotion({ form: 'whale', available: false, capability: 'none', capabilityReady: false }));
  ok(whaleForm.formText === '小鲸鱼' && whaleForm.badge === '当前形态暂不支持' && whaleForm.routes.length === 0 && whaleForm.poses.length === 0, 'whale 形态：无能力时空态');

  // 坏数据 / mock 数据不崩
  let malformedOk = true;
  try {
    const a = P.petMotionModel({ enabled: true });
    const b = P.petMotionModel({ enabled: true, catalog: { poses: 'oops', routes: null }, capabilities: [] });
    const c = P.petMotionModel({ enabled: true, form: 'flash', catalog: { routes: [{ id: 'r1', label: '只写一半', steps: 'x' }] }, capabilities: { flash: { routes: ['r1'] } }, routeId: 'r1', routeStepIndex: 0 });
    ok(a.state === 'live' && a.graphRevText === '—' && a.routes.length === 0 && a.poses.length === 0, 'enabled:true 但缺 catalog/capabilities → 空清单不崩');
    ok(b.state === 'live' && b.routes.length === 0 && b.poses.length === 0, 'catalog/capabilities 类型不对 → 当空处理');
    ok(c.routeText === '只写一半 · 第 1 步' && c.routes.length === 1, '路线缺 steps 也能显示第 1 步');
  } catch (error) { malformedOk = false; console.error(error); }
  ok(malformedOk, '坏/mock motion 数据不抛异常');

  // 可试播清单：严格按当前形态能力过滤 + 上限 12 + 去重
  const many = { poses: Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, label: `姿${i}` })), routes: [{ id: 'r1', label: '路线一' }, { id: 'r2', label: '路线二' }, { id: 'r3', label: '路线三' }] };
  const manyMotion = { form: 'flash', catalog: many, capabilities: { flash: { poses: many.poses.map((p) => p.id), routes: ['r2', 'r2', 'nope'] } } };
  const capped = P.petMotionChoices(manyMotion, 'poses');
  const routesFiltered = P.petMotionChoices(manyMotion, 'routes');
  ok(capped.length === 12 && capped[0].id === 'p0' && capped[11].id === 'p11', '试播姿势最多 12 个');
  ok(routesFiltered.length === 1 && routesFiltered[0].id === 'r2', '试播路线只保留能力内且去重');
  ok(P.petMotionChoices({ form: 'pro', catalog: many, capabilities: { pro: { routes: [] } } }, 'routes').length === 0 && P.petMotionChoices(null, 'poses').length === 0, '没有能力或没有目录 → 空清单');

  // 回读确认
  const before = liveMotion({ autoRequested: true, auto: true, resumable: { routeId: 'wake-greet', stepIndex: 1 } });
  ok(P.petMotionConfirm({ op: 'auto', value: false }, liveMotion({ autoRequested: false, auto: false }), before) === true, 'confirm：auto 关已生效');
  ok(P.petMotionConfirm({ op: 'auto', value: false }, liveMotion({ autoRequested: true, auto: false }), before) === false, 'confirm：auto 未生效 → false');
  ok(P.petMotionConfirm({ op: 'route', id: 'wake-greet' }, liveMotion({ routeId: 'wake-greet' }), liveMotion()) === true, 'confirm：route 已生效');
  ok(P.petMotionConfirm({ op: 'route', id: 'wake-greet' }, liveMotion({ routeId: '' }), liveMotion()) === false, 'confirm：route 未生效 → false');
  ok(P.petMotionConfirm({ op: 'pose', id: 'sit' }, liveMotion({ goalPoseId: 'sit' }), liveMotion()) === true && P.petMotionConfirm({ op: 'pose', id: 'sit' }, liveMotion({ poseId: 'sit' }), liveMotion()) === true, 'confirm：pose（当前或目标姿势）已生效');
  ok(P.petMotionConfirm({ op: 'pose', id: 'sit' }, liveMotion(), liveMotion()) === false, 'confirm：pose 未生效 → false');
  ok(P.petMotionConfirm({ op: 'pause' }, liveMotion({ paused: true }), liveMotion()) === true && P.petMotionConfirm({ op: 'resume-pause' }, liveMotion({ paused: true }), liveMotion()) === false, 'confirm：pause / resume-pause');
  ok(P.petMotionConfirm({ op: 'resume' }, liveMotion({ routeId: 'wake-greet' }), before) === true && P.petMotionConfirm({ op: 'resume' }, liveMotion({ routeId: '' }), before) === false, 'confirm：resume 路线续播');
  ok(P.petMotionConfirm({ op: 'auto', value: false }, liveMotion({ enabled: false }), before) === false && P.petMotionConfirm({ op: 'auto', value: false }, null, before) === false, 'confirm：桌宠未启用/无数据 → 不算确认');

  // 脱路径 + 原因人话
  const stripped = P.petStripDataPath('已装到 data/pet/models/demo/（见 docs/PET-ASSETS.md）\n下一行');
  ok(!/data[\\/]pet|docs[\\/]|PET-ASSETS\.md/.test(stripped) && stripped.includes('桌宠运行目录') && !stripped.includes('\n'), 'petStripDataPath：去 data/pet 路径/文档路径/换行', stripped);
  ok(P.petStripDataPath('桌宠包 demo 已存在；换一个 id') === '桌宠包 demo 已存在；换一个 id', 'petStripDataPath：正常错误文案不动');
  ok(P.petStripDataPath('') === '' && P.petStripDataPath(null) === '', 'petStripDataPath：空值安全');
  ok(P.petMotionReasonText('no-pack').includes('还没安装') && P.petMotionReasonText('custom-xyz') === '动作图运行包暂不可用，已回退原有动作。', 'petMotionReasonText：未知原因不原样外露');
  ok(P.petMotionLabel({ poses: [{ id: 'a', label: '甲' }] }, 'poses', 'a') === '甲' && P.petMotionLabel(null, 'poses', 'a') === 'a' && P.petMotionLabel({}, 'poses', '') === '', 'petMotionLabel：有目录用标签，缺目录回退 id');
}

// ────────────────────────────────────────────────────────────────────────────
// 2. 静态契约（页面源码 / 构建产物 / CSS）
// ────────────────────────────────────────────────────────────────────────────
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}
const codeOnly = stripComments(source);
ok(!/\bstyle\s*[:=]/.test(codeOnly), '无内联 style（不含 style: / style=）');
ok(!/\bconfirm\s*\(/.test(codeOnly) && !/\balert\s*\(/.test(codeOnly) && !/\bprompt\s*\(/.test(codeOnly), '无原生 confirm/alert/prompt');
ok(source.includes('askConfirm({') && source.includes('confirmText: "清理截图"') && source.includes('danger: true'), '清理保留截图仍走站内危险确认');
ok(!/data[\\/]pet/.test(codeOnly), '代码（去注释）不出现 data/pet 路径');
ok(!/docs[\\/](?:PET|PET-ASSETS|THIRD-PARTY)\.md/.test(codeOnly), '代码（去注释）不出现本地 docs 文档路径');
ok(!/\bP\d{2}(?:-S\d+)?\b/.test(codeOnly) && !/\bR\d{2}\b/.test(codeOnly), '代码（去注释）不出现 P72/R13 类内部轮次号');
for (const stale of ['只做架子', '留后续版本', '完整时间轴', '曲线工作台', 'packs/aboutme', 'aboutme 站姿', '状态 2 秒看一次', '占位鱼，不白屏', '请把动作 WebM', '去看眼睛卡', '── 电脑权限', 'docs/PET.md §11']) {
  ok(!codeOnly.includes(stale), `旧占位/过期文案已删：${stale}`);
}
ok(!source.includes('height:"100%"') && !source.includes("height: '100%'"), '页面没有 height:100%');
ok((source.match(/h\(HoverHint/g) || []).length >= 5, 'HoverHint 原语 ≥5 处');
const shortHints = [
  '我住在桌面上：透明、置顶、不挡点击，拖走会记住位置。',
  '鼠标在屏幕上会有反应：眼睛/头跟着转，靠近会前倾，快速划过会吓一跳。',
  '主循环可以请 ta：过来、回去、站好、躲开、跟随、做动作、换表情、自拍、报状态。',
  '隐私：截图只在你点「试拍」时抓当前屏；先在本机打码，再把打码后的图给 ta 看。',
  '右键连点两下展开 8 个纯图标菜单；左键双击=反应，不再开菜单。',
  '电脑权限：在桌宠菜单里授权或收回（右键不会自动收回）',
];
for (const text of shortHints) ok(source.includes(text), `常显钉点仍在：${text.slice(0, 22)}…`);
  for (const key of ['drinkReminder', 'eyeReminder', 'lateNightReminder', 'rememberMoments', 'innerMood', 'autonomySettings.curious !== false', 'saveAutonomy({ curious:', 'autonomySettings.life !== false', 'saveAutonomy({ life:', 'curiosityInfo', 'lifeInfo', 'curiositySettings', 'companionSettings', 'settings.json 的 companion 段', '内心：', '只由 ta 自己用 home_inner_state 更新', '暂停任务', '继续任务', '取消任务', '电脑任务：', '电脑任务：…」或「/电脑 …」', '允许这一步', 'computerAction("grant"', 'computerAction', 'saveComputer', '当前形态：${formNameLabel || String(skinRun.form)}']) {
  ok(source.includes(key), `旧契约/功能键仍在：${key.slice(0, 28)}`);
}
// P74-S8 R26：四个常用分组默认展开成 2 列网格；原始 JSON / 旧版调试收进 v2 新键高级折叠
for (const id of ['pet-visual', 'pet-companion', 'pet-eyes', 'pet-maintenance']) ok(source.includes(`fold("${id}")`), `折叠组存在：${id}`);
ok((source.match(/h\(CollapsibleCard, \{ \.\.\.fold\("/g) || []).length === 4, '四个折叠组都用 CollapsibleCard 原语');
ok(source.includes('"pet-visual": true, "pet-companion": true, "pet-eyes": true, "pet-maintenance": true') && /open: openGroups\[id\] === true/.test(source) && /defaultCollapsed: false/.test(source) && /storageVersion: 2/.test(source), '四个常用分组默认展开、受控且用 v2 新键');
ok(source.includes('h(CardGrid, { cols: 2, id: "pet-cards" }') && source.includes('h(AdvancedFold, { id: "pet-advanced"'), '桌宠页：2 列 CardGrid 包四个常用组 + AdvancedFold 收原始 JSON/旧版调试');
for (const title of ['形象与动作', '陪伴与说话', '眼睛与电脑权限', '维护与诊断']) ok(source.includes(`title: "${title}"`), `新分组标题：${title}`);
ok(!/className: "qbw-card/.test(codeOnly) && !/className: "qbw-group/.test(codeOnly), '桌宠页不再用旧 qbw-card/qbw-group 布局块（不套卡片）');
ok(source.includes('"姿态与动作链"') && source.includes('data-motion-state') && source.includes('试播路线') && source.includes('试播姿势') && source.includes('自动活动：'), '轻量「姿态与动作链」卡存在（状态/试播/自动活动/暂停）');
ok(source.includes('/pet/motion') && source.includes('st.motion') === false && source.includes('hasOwnProperty.call(status, "motion")'), '读 status.motion，缺失时回退 GET /pet/motion');
ok(!/node editor|拖拽节点|画布编辑/.test(source), '不做节点编辑器');
// 构建产物同步包含新卡（防 hand-edit client.js 漏构建）
ok(clientSource.includes('姿态与动作链') && clientSource.includes('petMotionModel') && clientSource.includes('qbw-pet-now'), 'lib/client.js 已由 build-client 重建并含新页');
ok(css.includes('.qbw-pet-page .qbw-pet-now') && css.includes('.qbw-pet-page .qbw-pet-fold') && css.includes('.qbw-pet-page .qbw-pet-motion-choices'), 'console.css 追加了新页样式');
const newCss = css.slice(css.indexOf('/* P72-S4：桌宠页信息架构重构'));
ok(!/height\s*:\s*100%/.test(newCss.split('\n').filter((l) => l.includes('.qbw-pet-')).join('\n')), '新增桌宠 CSS 无 height:100%');
ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(newCss), '新增桌宠 CSS 不写死颜色（只用 token）');

// ────────────────────────────────────────────────────────────────────────────
// 3. 离线渲染 + 真事件（极小 React 运行时，带 hooks/effect/重渲染）
// ────────────────────────────────────────────────────────────────────────────
const hookStore = new Map();
let currentCtx = null;
let dirty = false;
let pendingEffects = [];
const runtimeErrors = [];
function depsSame(prev, list) {
  if (!prev || !prev.list || !list) return false;
  return prev.list.length === list.length && list.every((v, i) => Object.is(v, prev.list[i]));
}
const React = {
  Fragment: Symbol('Fragment'),
  Component: class Component {
    constructor(props) { this.props = props ?? {}; this.state = {}; }
    setState(next) { const value = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(value ?? {}) }; }
  },
  createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity) }; },
  useState(init) {
    const ctx = currentCtx; const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init;
    return [ctx.hooks[i], (next) => { const value = typeof next === 'function' ? next(ctx.hooks[i]) : next; if (!Object.is(value, ctx.hooks[i])) { ctx.hooks[i] = value; dirty = true; } }];
  },
  useRef(init) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i]; },
  useMemo(fn, deps) {
    const ctx = currentCtx; const i = ctx.i++;
    const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    if (!prev || !depsSame(prev, list)) ctx.hooks[i] = { value: fn(), list: list ? [...list] : null };
    return ctx.hooks[i].value;
  },
  useCallback(fn, deps) {
    const ctx = currentCtx; const i = ctx.i++;
    const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    if (!prev || !depsSame(prev, list)) ctx.hooks[i] = { value: fn, list: list ? [...list] : null };
    return ctx.hooks[i].value;
  },
  useEffect(fn, deps) {
    const ctx = currentCtx; const i = ctx.i++;
    const list = Array.isArray(deps) ? deps : null;
    const prev = ctx.hooks[i];
    if (!prev || !depsSame(prev, list)) ctx.pendingEffects.push({ hooks: ctx.hooks, i, fn, list: list ? [...list] : null });
  },
  useLayoutEffect(fn, deps) { React.useEffect(fn, deps); },
};
React.Component.prototype.isReactComponent = true;

function expand(node, key) {
  if (node == null || typeof node === 'boolean') return null;
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map((n, i) => expand(n, `${key}.${i}`)).filter((x) => x != null);
  if (!node || typeof node !== 'object') return null;
  const { type, props, children } = node;
  if (typeof type === 'function' && type.prototype?.isReactComponent) {
    const instance = new type({ ...props, children });
    return expand(instance.render(), `${key}/class`);
  }
  if (typeof type === 'function') {
    const hooks = hookStore.get(key) ?? [];
    hookStore.set(key, hooks);
    const prev = currentCtx;
    currentCtx = { key, hooks, i: 0, pendingEffects: [] };
    let out;
    try {
      out = type({ ...props, children: children.length ? children : props?.children });
    } finally {
      const pending = currentCtx.pendingEffects;
      currentCtx = prev;
      pendingEffects.push(...pending);
    }
    return expand(out, `${key}/c`);
  }
  const kids = children.length ? children : (props?.children != null ? (Array.isArray(props.children) ? props.children : [props.children]) : []);
  return { tag: String(type), props: props ?? {}, children: kids.flat(Infinity).map((c, i) => expand(c, `${key}/${i}`)).filter((x) => x != null) };
}

function textOf(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  return (node.children || []).map(textOf).join('');
}
function walk(node, fn, out = []) {
  if (!node || typeof node === 'string') return out;
  fn(node, out);
  for (const child of node.children || []) walk(child, fn, out);
  return out;
}
function allNodes(tree) { return walk(tree, (n, out) => out.push(n)); }
function buttons(tree, label) { return allNodes(tree).filter((n) => n.tag === 'button' && textOf(n).trim() === label); }
function buttonContaining(tree, part) { return allNodes(tree).find((n) => n.tag === 'button' && textOf(n).includes(part)); }
function byAria(tree, label) { return allNodes(tree).find((n) => n.props && n.props['aria-label'] === label); }
function byClass(tree, cls) { return allNodes(tree).filter((n) => String(n.props?.className || '').split(/\s+/).includes(cls)); }
function labels(tree) { return allNodes(tree).filter((n) => n.tag === 'label').map((n) => textOf(n).trim()); }

// 浏览器替身
const styleTags = new Map();
const storageMap = new Map();
const documentStub = {
  getElementById: (id) => styleTags.get(id) ?? null,
  createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; } }),
  head: { appendChild: () => {} },
  body: { append: () => {} },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  location: { href: 'http://127.0.0.1:1/' },
  localStorage: { getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null), setItem: (k, v) => storageMap.set(k, String(v)), removeItem: (k) => storageMap.delete(k) },
  __surfcoreToast: undefined,
};
const intervalStub = (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; };
new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', clientSource)(
  windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage,
  async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }), { timeout: () => ({}) },
  { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, intervalStub, clearInterval,
);
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
const PetTab = moduleExports.__pages?.PetTab;
ok(typeof PetTab === 'function', '从 lib/client.js 取到 PetTab');

function makeState(extra = {}) {
  const now = Date.now();
  const eyes = { intervalMs: 300000, summaryIntervalMs: 900000, fullscreen: 'hide', showTitle: false, peek: true, keepShots: false, mask: { phone: true, id: true, bank: true, email: true, ip: true, key: true, address: true } };
  return {
    motion: liveMotion(),
    motionPost: null, // (body, state) => response data | { __status: 409, ... }
    status: {
      ok: true, installed: true, running: true, pid: 4321, electronOk: true, electronPath: 'D:/runtime/electron-v45/electron.exe', electronVersion: '45.0.0',
      model: { id: 'placeholder', backend: 'frame' }, modelInfo: { name: 'GENZAI 中国风夏装', backend: 'frame', width: 240, height: 335 },
      position: { x: 100, y: 200 }, autoStart: true, enabled: true, lastError: '', installing: null,
      phase: { phase: 'idle', revision: 2, source: 'boot', updatedAt: now },
      petState: { phase: 'idle', mood: 'calm', quiet: false, allowed: true, hints: [], inner: { available: true, mood: 'calm', labels: { happiness: '平静', anger: '—', sadness: '—', fear: '—', love: '—', curiosity: '好奇' } } },
      brain: {
        rate: { used: 1, perHour: 12 }, proactive: { enabled: true, skipped: '无' },
        autonomy: { dayPart: 'day', activeMinutes: 30, curious: true, life: true, late: false },
        curiosity: { phase: 'watching', app: 'code.exe' }, life: { phase: 'idle', lastAction: '伸个懒腰', awayActionCount: 1 },
        statusBubble: { enabled: true, text: '' }, inner: { available: true, mood: 'calm', labels: {} }, fileWatch: { enabled: false, watching: false, emitted: 0 },
        desktopBrief: { ok: true, titleAvailable: true, lines: ['编辑器'] }, interactions: { pendingCount: 2, delivered: 1 },
        cooldowns: { come: { remainingMs: 0 }, back: { remainingMs: 5000 } }, lastAck: { kind: 'pose', ok: true },
      },
      skin: {
        installed: true, preview: true, settings: { id: 'genzai-v4', backend: 'auto' },
        skin: { id: 'genzai-v4', name: 'GENZAI 中国风夏装' },
        installedSkins: [{ id: 'genzai-v4', name: 'GENZAI 中国风夏装', suggestedBackend: 'auto' }, { id: 'flash', name: 'Q 版 flash', suggestedBackend: 'frame' }],
        running: { form: 'flash', formSizes: { pro: 0.9, flash: 1, whale: 1 }, formFlashAvailable: true, activeLayer: 'frame', backend: 'frame', activeSkinName: 'GENZAI 中国风夏装', feetOffset: 0 },
      },
      computer: { active: false, pendingAsk: null, task: { state: 'idle' } },
      motion: extra.motion !== undefined ? extra.motion : null,
    },
    settings: {
      enabled: true, autoStart: true, scale: 0.9, opacity: 1, eyes,
      menu: { activation: 'right-double', tooltips: true }, talk: { statusBubble: true, proactive: true }, quiet: { enabled: true },
      autonomy: { enabled: true, morningGreeting: true, sitReminder: true, desktopSensing: true, drinkReminder: true, eyeReminder: true, lateNightReminder: true, rememberMoments: true, innerMood: true, curious: true, life: true },
      interaction: { gaze: true, startle: true, reactions: {} },
      computer: { leaseMinutes: 15, idleMinutes: 2, taskMinutes: 10, maxSteps: 20, approvalSeconds: 60, pauseWhileUserActive: true },
      companion: { drinkAfterMinutes: 90, eyeAfterMinutes: 60, lateNightBeforeMinutes: 60, rememberIdleMinutes: 120, rememberMinGapMinutes: 180, rememberMaxPerDay: 2 },
      curiosity: { observeMinutes: 8, cooldownMinutes: 40, pretendSleepSeconds: 12 }, life: { idleTriggerSeconds: 60, minGapMinutes: 20, awayMinGapMinutes: 45 },
    },
    desktop: { ok: true, settings: eyes, focus: false, locked: false, running: true, last: { at: now, changedAt: now, app: 'code.exe', fullscreen: false }, lastCheckedAt: now, shot: null, vision: null, desktopBrief: { ok: true, lines: ['编辑器'] } },
    menu: { ok: true, activation: 'right-double', tooltips: true },
    workbench: {
      ok: true, framePack: { ok: true, id: 'classic-pack', actions: [{ id: 'idle', label: '待机', oneShot: false }, { id: 'click', label: '点击回应', oneShot: true }] },
      packs: [{ id: 'classic-pack', name: '经典包', backend: 'frame' }], motions: null, lines: null,
      files: { motions: { exists: false }, lines: { exists: false } }, diagnostics: { backend: 'frame', fps: 30, memMB: 120, phase: 'idle', action: 'idle', at: now, stale: false },
    },
    ...extra,
  };
}

/** 重新把 client.js 跑进一个带指定 fetch 的隔离作用域，并返回 { tree, calls, toasts, flush, click, ... }。 */
async function mount(state) {
  const calls = [];
  const toasts = [];
  const response = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
  const fetchImpl = async (url, init = {}) => {
    const u = String(url); const method = String(init.method || 'GET').toUpperCase();
    let body = null; try { body = init.body ? JSON.parse(init.body) : null; } catch {}
    calls.push({ url: u, method, body });
    if (u.includes('/pet/status')) return response(200, state.status);
    if (u.includes('/pet/settings')) return response(200, { ok: true, settings: state.settings });
    if (u.includes('/pet/desktop')) return response(200, state.desktop);
    if (u.includes('/pet/menu')) return response(200, state.menu);
    if (u.includes('/pet/workbench')) return response(200, state.workbench);
    if (u.includes('/pet/motion')) {
      if (method === 'GET') {
        if (state.motionMissing) return response(404, { ok: false, code: 'NOT_FOUND', error: '未知桌宠接口：/motion' });
        return response(200, state.motion);
      }
      if (typeof state.motionPost === 'function') {
        const data = state.motionPost(body, state);
        if (data && data.__status) { const { __status, ...rest } = data; return response(__status, rest); }
        return response(200, data ?? { ok: true });
      }
      return response(200, { ok: true });
    }
    return response(200, { ok: true });
  };
  const win = {
    __ModuleLoader__: { load({ factory }) { win.__factory = factory; } },
    open: () => {}, addEventListener: () => {}, removeEventListener: () => {},
    location: { href: 'http://127.0.0.1:1/' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    __surfcoreToast: undefined,
  };
  hookStore.clear(); pendingEffects = []; dirty = false;
  new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', clientSource)(
    win, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, win.localStorage, fetchImpl, { timeout: () => ({}) },
    { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, intervalStub, clearInterval,
  );
  const exp = win.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
  const Comp = exp.__pages.PetTab;
  let tree = null;
  async function flush() {
    for (let pass = 0; pass < 30; pass += 1) {
      dirty = false; pendingEffects = [];
      tree = expand(React.createElement(Comp, { toast: (t) => toasts.push(String(t)), goTab: () => {} }), 'root');
      const effects = pendingEffects.slice(); pendingEffects = [];
      for (const item of effects) {
        try {
          const prev = item.hooks[item.i];
          if (prev && typeof prev.cleanup === 'function') prev.cleanup();
          const cleanup = item.fn();
          item.hooks[item.i] = { cleanup, list: item.list };
        } catch (error) { runtimeErrors.push(error); }
      }
      await new Promise((r) => setTimeout(r, 12));
      if (!dirty) break;
    }
    return tree;
  }
  async function click(node, event) {
    if (!node) throw new Error('click: 找不到目标节点');
    if (node.props.disabled) throw new Error(`click: 目标被禁用「${textOf(node).trim()}」`);
    const ret = node.props.onClick?.(event ?? { preventDefault() {}, stopPropagation() {}, target: {} });
    if (ret && typeof ret.then === 'function') await ret;
    return flush();
  }
  async function change(node, value) {
    if (!node) throw new Error('change: 找不到目标节点');
    if (node.props.disabled) throw new Error(`change: 目标被禁用「${textOf(node).trim()}」`);
    const ret = node.props.onChange?.({ target: { checked: value === true, value: String(value), files: [] } });
    if (ret && typeof ret.then === 'function') await ret;
    return flush();
  }
  tree = await flush();
  return { flush, click, change, calls, toasts, get tree() { return tree; }, Comp };
}

// ── 场景 A：四个常用分组默认展开 + 首屏状态 + 旧控件都有去处 ───────────────────────
{
  const state = makeState();
  state.status.motion = liveMotion();
  state.status.computer = { active: true, expiresAt: Date.now() + 300000, remainingMs: 300000, pendingAsk: null, task: { state: 'idle' } };
  const h = await mount(state);
  const tree = h.tree;
  const folds = byClass(tree, 'qbw-collapsible');
  const topFolds = folds.filter((n) => ['pet-visual', 'pet-companion', 'pet-eyes', 'pet-maintenance'].includes(n.props['data-collapse-id']));
  const advFold = folds.find((n) => n.props['data-collapse-id'] === 'pet-advanced');
  ok(folds.length === 5 && topFolds.length === 4 && Boolean(advFold), '渲染出 4 个常用分组 + 1 个高级折叠', String(folds.length));
  ok(topFolds.every((n) => n.props['data-collapsed'] === 'false'), '4 个常用分组默认展开（data-collapsed=false，不再全 defaultOpen=false）');
  ok(topFolds.map((n) => n.props['data-collapse-id']).join(',') === 'pet-visual,pet-companion,pet-eyes,pet-maintenance', '分组顺序：形象与动作/陪伴与说话/眼睛与电脑权限/维护与诊断');
  ok(advFold.props['data-collapsed'] === 'true' && advFold.props['data-collapse-version'] === '2' && advFold.props['data-collapse-key'] === 'genzai.collapse.v2.pet-advanced', '原始 JSON/高级诊断默认收起且换 v2 新键');
  const toggles = allNodes(tree).filter((n) => n.tag === 'button' && String(n.props.className || '').includes('qbw-collapse-toggle'));
  ok(toggles.length === 5 && ['形象与动作', '陪伴与说话', '眼睛与电脑权限', '维护与诊断'].every((t) => toggles.some((n) => textOf(n).includes(t) && n.props['aria-expanded'] === 'true')), '4 个常用分组的折叠头 aria-expanded=true');
  ok(advFold.children.some((c) => c && typeof c === 'object' && c.props?.style?.display === 'none'), '高级折叠正文不卸载（display:none，静态内容仍在、输入状态不丢）');
  const grids = byClass(tree, 'qbw-rw-grid');
  ok(grids.length === 1 && grids[0].props['data-cols'] === '2' && grids[0].props['data-grid-id'] === 'pet-cards', '四个常用分组放在 2 列自适应网格里');
  ok(byClass(tree, 'qbw-pet-now').length === 1 && byClass(tree, 'qbw-pet-now')[0].props['data-run-state'] === 'running', '顶部「她现在怎样」常显，运行态 running');
  const heroText = textOf(byClass(tree, 'qbw-pet-now')[0]);
  ok(heroText.includes('运行状态') && heroText.includes('运行中') && heroText.includes('正在做：站好') && heroText.includes('当前形象：GENZAI 中国风夏装 · flash（Q 版）'), '顶部精简状态：运行态 + 当前姿势 + 当前形象', heroText.slice(0, 160));
  ok(heroText.includes('我住在桌面上：透明、置顶、不挡点击，拖走会记住位置。'), '顶部保留「我住在桌面上」一句');
  ok(heroText.includes('电脑权限：已授权') && /剩余 \d{2}:\d{2}/.test(heroText) && heroText.includes('皮肤：') && heroText.includes('形态：flash（Q 版）'), '首屏常显皮肤/形态/电脑权限租约与剩余时间', heroText.slice(0, 260));
  ok(byClass(tree, 'qbw-pet-now')[0].props.className.includes('qbw-hero'), '顶部用 StatusHero 首屏状态条原语');
  for (const label of ['已在运行', '停止', '重启', '刷新状态']) ok(buttons(tree, label).length === 1, `顶部快捷操作：${label}`);
  ok(buttons(tree, '立刻收回电脑权限').length === 1, '顶部快捷操作：立刻收回电脑权限');
  ok(buttons(tree, '已在运行')[0]?.props.disabled === true && buttons(tree, '停止')[0]?.props.disabled === false, '运行中：启动禁用、停止可用');
  // 所有真实有用的旧入口都还在树里（折叠不卸载）
  const allText = textOf(tree);
  const mustButtons = ['回退默认帧包', '重置大小', '测前台', '试拍（本机打码）', '偷看测试', '清理保留截图', '让 ta 说一句', '主循环推一句（测试）', '续期', '立即收回', '检测 Electron', '下载 Electron', '重置位置', '切换相位', '被抓包（害羞→装睡）', '保存动作映射', '保存台词', '导出当前清单', '自动活动：关', '暂停计时', '醒来 → 挥手', '坐下歇会儿', '挥手招呼', '站好', '坐下'];
  for (const label of mustButtons) ok(buttons(tree, label).length >= 1, `旧/新按钮有去处：${label}`);
  for (const aria of ['选择皮肤', '选择皮肤后端', '菜单激活方式', '读取间隔', '桌面摘要间隔', '全屏时的行为', '授权总时长', '空闲收回', '单任务时长', '步数上限', '先问有效时长', '选择要预览的相位', '动作映射 JSON', '台词 JSON']) ok(Boolean(byAria(tree, aria)), `控件有去处：${aria}`);
  ok(byAria(tree, '选择要预览的相位').children.filter((c) => c.tag === 'option').length === 9, '相位预览 select 含 9 个相位选项');
  ok(byAria(tree, '选择皮肤').children.filter((c) => c.tag === 'option').length === 3, '皮肤 select：占位 + 2 套已装皮肤');
  const checks = allNodes(tree).filter((n) => n.tag === 'input' && n.props.type === 'checkbox');
  ok(checks.length >= 28, `复选框控件齐全（${checks.length} 个）`);
  const labs = labels(tree);
  for (const part of ['随 DSH 启动', '桌宠总开关', '状态气泡', '安静时段', '主动开口', '早上', '久坐', '桌面感', '喝水', '护眼', '催睡', '记得你们的事', '按心情表现', '看窗口好奇/装睡', '自己找事做', '允许偷看', '页面显示标题', '桌面新文件观察', '保留打码图', '手机号', '身份证', '银行卡', '邮箱', 'IP', '密钥', '地址', '光标跟随', '被吓一跳', '部位反应', '主人在用键鼠时先等']) {
    ok(labs.some((t) => t.includes(part)), `开关有去处：${part}`);
  }
  ok(allNodes(tree).some((n) => n.tag === 'input' && n.props.type === 'file' && String(n.props.accept).includes('json')), '桌宠包导入 file input 仍在');
  ok(allNodes(tree).some((n) => n.tag === 'img' && String(n.props.src).includes('/pet/skin/preview') && n.props.alt === '桌宠当前形象预览'), '当前形象预览图仍在（走 /pet/skin/preview）');
  ok(allNodes(tree).map((n) => String(n.props?.title || '')).join('\n').includes('第 9 个「电脑权限」'), '电脑权限说明（菜单第 9 个）仍在问号内');
  const titles = allNodes(tree).map((n) => String(n.props?.title || '')).join('\n');
  ok(titles.includes('hunmer/aboutme-pets') && titles.includes('A8Chann/dsh-pet-live2d') && titles.includes('CC BY-NC-SA 4.0'), '参考与许可署名仍在（收进维护组问号）');
  ok(!allText.includes('data/pet/') && !/docs\/(?:PET|PET-ASSETS|THIRD-PARTY)\.md/.test(allText), '渲染文本不含 data/pet 与本地 docs 路径');
  ok(byClass(tree, 'qbw-pet-wb').length === 1 && byClass(tree, 'qbw-pet-wb-card').length === 2, '动作映射/台词两个编辑卡存在（不是占位）');
  // 折叠正文在默认态确实不可见（display:none），所以首屏短
  const nowBlock = byClass(tree, 'qbw-pet-now')[0];
  ok(nowBlock && nowBlock.props['data-run-state'] === 'running', '顶部状态块是 .qbw-pet-now（不是旧 status-grid 四卡）');
  ok(byClass(tree, 'qbw-status-grid').length === 0, '旧的 4 张状态卡网格已移除');
  ok(!allNodes(tree).some((n) => String(n.props?.className || '').split(/\s+/).includes('qbw-card')), '页面不再用 .qbw-card（无卡片套娃风险）');
  const pageRoot = byClass(tree, 'qbw-pet-page')[0];
  const pageEls = (pageRoot?.children || []).filter((c) => c && typeof c === 'object');
  ok(pageEls.length === 3 && String(pageEls[0].props?.className || '').includes('qbw-pet-now') && String(pageEls[1].props?.className || '').includes('qbw-rw-grid') && String(pageEls[2].props?.className || '').includes('qbw-adv-fold'), '页根 = 顶部状态条 + 2 列卡片网格 + 高级折叠（无游离内容）', `children=${pageEls.length}`);
}

// ── 场景 B：收起/展开与顶部提醒直达对应组 ───────────────────────────────────
{
  const state = makeState();
  state.status.motion = liveMotion();
  const h = await mount(state);
  let tree = h.tree;
  const visualToggle = allNodes(tree).find((n) => n.tag === 'button' && n.props['aria-expanded'] && textOf(n).includes('形象与动作'));
  ok(Boolean(visualToggle), '形象与动作的折叠头是 button 且带 aria-expanded');
  ok(visualToggle.props['aria-expanded'] === 'true', '形象与动作默认展开');
  tree = await h.click(visualToggle);
  const folds = byClass(tree, 'qbw-collapsible');
  ok(folds[0].props['data-collapsed'] === 'true' && folds[1].props['data-collapsed'] === 'false' && folds[2].props['data-collapsed'] === 'false' && folds[3].props['data-collapsed'] === 'false', '点一次收起形象与动作：只收起该组，其余仍展开');
  ok(folds[0].children.some((c) => c?.props?.style?.display === 'none'), '收起后正文 display:none 但仍留在 DOM');
  tree = await h.click(allNodes(tree).find((n) => n.tag === 'button' && textOf(n).includes('形象与动作') && n.props['aria-expanded'] === 'false'));
  ok(byClass(tree, 'qbw-collapsible')[0].props['data-collapsed'] === 'false', '再点一次恢复展开');
  // 顶部提醒：Electron 未就绪 → 提示 → 点「去维护与诊断」直接打开维护组
  const s2 = makeState(); s2.status.electronOk = false; s2.status.motion = liveMotion();
  const h2 = await mount(s2);
  ok(byClass(h2.tree, 'qbw-pet-attention').length === 1 && textOf(byClass(h2.tree, 'qbw-pet-attention')[0]).includes('还没找到 Electron') === false && textOf(byClass(h2.tree, 'qbw-pet-attention')[0]).includes('还缺 Electron 运行时'), '缺 Electron 时顶部出现一行提醒');
  const go = buttons(h2.tree, '去维护与诊断')[0];
  ok(Boolean(go), '提醒里有「去维护与诊断」按钮');
  const t2 = await h2.click(go);
  ok(byClass(t2, 'qbw-collapsible')[3].props['data-collapsed'] === 'false' && byClass(t2, 'qbw-collapsible')[0].props['data-collapsed'] === 'false', '「去维护与诊断」保证维护组是展开的（其余常用组保持默认展开）');
  // 缺动作包提醒
  const s3 = makeState(); s3.workbench = { ...s3.workbench, framePack: { ok: false, actions: [] } };
  const h3 = await mount(s3);
  ok(textOf(byClass(h3.tree, 'qbw-pet-attention')[0] || '').includes('没读到经典动作包'), '缺经典动作包时顶部出现提醒');
}

// ── 场景 C：动作链操作（真实 POST 体 + 回读确认 + 失败/未确认不假装成功）─────
{
  const state = makeState();
  state.status.motion = liveMotion();
  state.motion = liveMotion();
  state.motionPost = (body, s) => {
    if (body.op === 'auto') { s.motion = { ...s.motion, autoRequested: body.value === true, auto: body.value === true && true }; s.status = { ...s.status, motion: s.motion }; return { ok: true, action: 'motion', auto: body.value }; }
    if (body.op === 'route') { s.motion = { ...s.motion, routeId: body.id, routeStepIndex: 0, routeStepKind: 'pose', mode: 'pose', poseId: 'idle' }; s.status = { ...s.status, motion: s.motion }; return { ok: true, action: 'pose', motion: `route:${body.id}` }; }
    if (body.op === 'pose') { s.motion = { ...s.motion, poseId: body.id, goalPoseId: '', edgeId: '', routeId: '' }; s.status = { ...s.status, motion: s.motion }; return { ok: true, action: 'pose', motion: `pose:${body.id}` }; }
    if (body.op === 'pause') { s.motion = { ...s.motion, paused: true }; s.status = { ...s.status, motion: s.motion }; return { ok: true, action: 'motion', op: 'pause' }; }
    if (body.op === 'resume-pause') { s.motion = { ...s.motion, paused: false }; s.status = { ...s.status, motion: s.motion }; return { ok: true, action: 'motion', op: 'resume-pause' }; }
    return { ok: true };
  };
  const h = await mount(state);
  // 打开形象与动作组（可选，按钮在隐藏正文里也能点；保持默认折叠即可操作）
  let tree = h.tree;
  ok(buttons(tree, '自动活动：关').length === 1, '自动活动按钮存在（初始关）');
  tree = await h.click(buttons(tree, '自动活动：关')[0]);
  let post = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/pet/motion')).pop();
  ok(post && post.body && post.body.op === 'auto' && post.body.value === true && post.body.source === 'page', '点自动活动：POST /pet/motion {op:"auto", value:true, source:"page"}', JSON.stringify(post?.body));
  ok(buttons(tree, '自动活动：开').length === 1, '回读确认后按钮显示「自动活动：开」');
  ok(byClass(tree, 'qbw-pet-msg')[0] && textOf(byClass(tree, 'qbw-pet-msg')[0]).includes('✓ 自动活动已开'), '回读确认后状态行显示成功');
  ok(h.toasts.some((t) => t.startsWith('✓')), '成功 toast 走 ✓');
  // 再关
  tree = await h.click(buttons(tree, '自动活动：开')[0]);
  post = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/pet/motion')).pop();
  ok(post.body.op === 'auto' && post.body.value === false && buttons(tree, '自动活动：关').length === 1, '再点：value:false，按钮回到关');

  // 试播路线
  tree = await h.click(buttons(tree, '醒来 → 挥手')[0]);
  post = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/pet/motion')).pop();
  ok(post.body.op === 'route' && post.body.id === 'wake-greet' && post.body.source === 'page', '点路线：POST {op:"route", id:"wake-greet"}');
  ok(textOf(tree).includes('醒来 → 挥手 · 第 1 步 / 共 3 步'), '回读确认后显示正在走的路线与步数');
ok(textOf(byClass(tree, 'qbw-pet-msg')[0]).includes('✓ 已请 ta 走「醒来 → 挥手」'), '路线成功反馈');
ok(h.toasts.some((t) => t.includes('已请 ta 走「醒来 → 挥手」')), '路线成功 toast');

  // 试播姿势
  tree = await h.click(buttons(tree, '挥手招呼')[0]);
  post = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/pet/motion')).pop();
  ok(post.body.op === 'pose' && post.body.id === 'wave', '点姿势：POST {op:"pose", id:"wave"}');
  ok(textOf(byClass(tree, 'qbw-pet-motion-grid')[0]).includes('挥手招呼'), '回读确认后姿势格显示「挥手招呼」');

  // 暂停计时 / 继续计时
  tree = await h.click(buttons(tree, '暂停计时')[0]);
  post = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/pet/motion')).pop();
  ok(post.body.op === 'pause' && buttons(tree, '继续计时').length === 1 && textOf(tree).includes('已暂停'), '点暂停计时：POST {op:"pause"}，回读 paused → 按钮变「继续计时」');
  tree = await h.click(buttons(tree, '继续计时')[0]);
  post = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/pet/motion')).pop();
  ok(post.body.op === 'resume-pause' && buttons(tree, '暂停计时').length === 1, '点继续计时：POST {op:"resume-pause"}');
  ok(h.calls.filter((c) => c.url.includes('/pet/motion') && c.method === 'POST').length === 6, '动作链共 6 次真实 POST（auto/auto/route/pose/pause/resume-pause）');

  // 失败：2xx 但 ok:false → 显示 error+hint，不显示成功、不改状态
  const okBefore = state.motion;
  state.motionPost = () => ({ ok: false, code: 'PET_MOTION_BLOCKED', error: '现在不播', hint: '安静时段或专注中先不打扰' });
  tree = await h.click(buttons(tree, '坐下歇会儿')[0]);
  const msgBad = byClass(tree, 'qbw-pet-msg')[0];
  ok(msgBad && msgBad.props.className.includes('is-bad') && textOf(msgBad) === '现在不播；安静时段或专注中先不打扰', '2xx ok:false → 明确显示 error；hint', textOf(msgBad));
ok(!textOf(tree).includes('✓ 已请 ta 走「坐下歇会儿」') && state.motion.routeId !== 'sit-down' && state.motion === okBefore, '失败不显示成功、不改本地假状态');
  ok(h.toasts[h.toasts.length - 1].startsWith('✗ 现在不播'), '失败 toast 走 ✗');

  // 失败：非 2xx → api() 抛错，带 hint；data/pet 路径脱敏
  state.motionPost = () => ({ __status: 409, ok: false, code: 'PET_MOTION_OFFLINE', error: '桌宠没在运行', hint: '先到 data/pet/settings.json 里看看' });
  tree = await h.click(buttons(tree, '坐下歇会儿')[0]);
  const msgHttp = byClass(tree, 'qbw-pet-msg')[0];
  ok(msgHttp && msgHttp.props.className.includes('is-bad') && textOf(msgHttp).startsWith('桌宠没在运行；') && !/data\/pet/.test(textOf(msgHttp)), 'HTTP 409 → 显示 error+hint，且 hint 里的 data/pet 路径被脱敏', textOf(msgHttp));
  ok(buttons(tree, '自动活动：关').length === 1 && buttons(tree, '暂停计时').length === 1, '失败后原有状态与按钮仍可用（不清空）');

  // 已发出但未确认：POST 返回 ok，但回读状态没变 → warn，不出现 ✓
  state.motionPost = () => ({ ok: true });
  state.motion = { ...state.motion, autoRequested: false, auto: false };
  state.status = { ...state.status, motion: state.motion };
  tree = await h.flush();
  tree = await h.click(buttons(tree, '自动活动：关')[0]);
  const msgWarn = byClass(tree, 'qbw-pet-msg')[0];
  ok(msgWarn && msgWarn.props.className.includes('is-warn') && /还没确认生效/.test(textOf(msgWarn)) && !textOf(msgWarn).includes('✓'), 'POST ok 但回读没生效 → warn「还没确认生效」，不算成功', textOf(msgWarn));
  ok(buttons(tree, '自动活动：关').length === 1, '未确认时按钮仍显示真实的关');
  ok(h.toasts[h.toasts.length - 1].startsWith('!'), '未确认 toast 走 ! 而不是 ✓');
}

// ── 场景 D：dormant / 旧宿主 / reported:false / stale 空态与禁用 ─────────────
{
  // dormant：没装动作图运行包
  const s = makeState(); s.motion = { ok: true, reported: true, stale: false, hint: '', enabled: false, reason: 'no-pack', packId: '', graphId: '', graphRev: '', form: '', available: false, mode: 'unavailable', safetyPose: '', poseId: '', loopId: '', loopKind: '', edgeId: '', edgeFrom: '', edgeTo: '', routeId: '', routeStepIndex: -1, routeStepKind: '', goalPoseId: '', overlay: false, paused: false, auto: false, autoRequested: false, autoAllowed: false, blocked: '', capability: '', capabilityReady: false, degraded: false, packDegraded: false, generation: 0, revision: 0, dead: false, runtimeReason: '', autoOverride: '', legacySceneYield: '', lastProAction: '', lastError: '', removed: {}, lastInterrupt: null, resumable: null, catalog: null, capabilities: {} };
  s.status.motion = s.motion;
  const h = await mount(s);
  const panel = byClass(h.tree, 'qbw-pet-motion')[0];
  ok(panel && panel.props['data-motion-state'] === 'dormant', 'dormant：卡状态 data-motion-state=dormant');
  ok(textOf(panel).includes('未装动作图') && textOf(panel).includes('还没安装动作图运行包，继续用原有动作和经典动作包。'), 'dormant：明确说没装动作图、旧动作照常');
  ok(!textOf(panel).includes('试播路线') && buttons(h.tree, '自动活动：关').length === 0 && buttons(h.tree, '暂停计时').length === 0, 'dormant：不显示试播/自动/暂停的操作按钮');
  ok(buttons(h.tree, '刷新动作图状态').length === 1, 'dormant：提供刷新动作图状态');
  ok(byClass(h.tree, 'qbw-pet-now').length === 1 && textOf(h.tree).includes('当前形象：'), 'dormant：页面其余部分照常渲染');

  // 旧宿主：status 没 motion 键、GET /pet/motion 404
  const s2 = makeState({ motionMissing: true });
  delete s2.status.motion;
  const h2 = await mount(s2);
  const panel2 = byClass(h2.tree, 'qbw-pet-motion')[0];
  ok(panel2 && panel2.props['data-motion-state'] === 'unavailable', '旧宿主：卡状态 unavailable');
  ok(textOf(panel2).includes('这台宿主还没提供动作图状态') && textOf(panel2).includes('原有皮肤、经典动作包与旧动作照常'), '旧宿主：明确空态、不崩');
  const motionGet = h2.calls.filter((c) => c.url.includes('/pet/motion') && c.method === 'GET');
  ok(motionGet.length >= 1, '旧宿主：status 没 motion 时会回退探一次 GET /pet/motion');
  ok(buttons(h2.tree, '启动').length === 0 && buttons(h2.tree, '已在运行').length === 1, '旧宿主：顶部状态与快捷操作照常');

  // reported:false
  const s3 = makeState(); s3.motion = { ok: true, reported: false, stale: false, hint: '动作图未启用或桌宠还没上报' }; s3.status.motion = s3.motion;
  const h3 = await mount(s3);
  const panel3 = byClass(h3.tree, 'qbw-pet-motion')[0];
  ok(panel3.props['data-motion-state'] === 'waiting' && textOf(panel3).includes('桌宠还没上报动作图状态'), 'reported:false：等桌宠上报');

  // stale：超过 2 分钟没上报 → 显示上次状态 + 禁用操作
  const s4 = makeState(); s4.motion = liveMotion({ stale: true }); s4.status.motion = s4.motion;
  const h4 = await mount(s4);
  const panel4 = byClass(h4.tree, 'qbw-pet-motion')[0];
  ok(panel4.props['data-motion-state'] === 'live' && textOf(panel4).includes('桌宠超过 2 分钟没上报'), 'stale：显示上次状态并提示');
  ok(buttons(h4.tree, '自动活动：关')[0].props.disabled === true && buttons(h4.tree, '暂停计时')[0].props.disabled === true && buttons(h4.tree, '醒来 → 挥手')[0].props.disabled === true, 'stale：自动/暂停/试播按钮全部禁用');
  ok(h4.calls.filter((c) => c.method === 'POST').length === 0, 'stale：不会发出动作图 POST');

  // 没有路线/姿势（pro 子集无路线）
  const s5 = makeState(); s5.motion = liveMotion({ form: 'pro', poseId: 'sit', capability: 'pro-subset', routeId: '', routeStepKind: '' }); s5.status.motion = s5.motion;
  const h5 = await mount(s5);
  const panel5 = byClass(h5.tree, 'qbw-pet-motion')[0];
  ok(textOf(panel5).includes('当前形态没有可试播的命名路线') && !textOf(panel5).includes('当前形态没有可试播的姿势'), 'pro 子集无路线：只提示路线为空，姿势仍列出');
  ok(buttons(h5.tree, '站好').length === 1 && buttons(h5.tree, '坐下').length === 1 && buttons(h5.tree, '醒来 → 挥手').length === 0, 'pro 子集：只列能力内的姿势（站好/坐下），不列无能力的路线');
}

// ── 场景 E：默认设置读取失败/缺字段不崩 ───────────────────────────────────────
{
  const s = makeState(); s.status.motion = liveMotion();
  s.settings = { enabled: true, autoStart: true };
  s.workbench = { ok: true, packs: [], diagnostics: null };
  const h = await mount(s);
  ok(byClass(h.tree, 'qbw-pet-motion').length === 1 && textOf(h.tree).includes('当前形象：GENZAI 中国风夏装'), 'settings 缺字段 + workbench 缺 framePack：页面仍渲染', textOf(byClass(h.tree, 'qbw-pet-now')[0] || {}).slice(0, 200));
  ok(textOf(h.tree).includes('还没读到经典动作包'), 'workbench 缺 framePack：写「没读到经典动作包」而不是旧 aboutme 默认');
}

if (runtimeErrors.length) { failures += 1; console.error(`渲染期异常 ${runtimeErrors.length} 个：`); for (const e of runtimeErrors.slice(0, 5)) console.error('  -', e?.stack || e); }
else ok(true, '离线渲染全程无异常');

console.log(`\n${failures ? '❌' : '✅'} test-pet-page：${checks - failures}/${checks} 项通过`);
process.exit(failures ? 1 : 0);
