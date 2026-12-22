#!/usr/bin/env node
// @domain main,docs
// @fast
/**
 * test-role-architecture.mjs —— P74-R2 角色运行层单一真源初始门禁（只读、纯静态/纯函数）。
 *
 * 钉住 R2 骨架与当前真实目录的一致性：
 *   1. `src/role-runtime/catalog.js`：六子系统 id/顺序来自 subsystems/catalog.js；能力页来自 capabilities/catalog.js；
 *      手机端是内围特例不是子系统；页面/预设/状态与控制源码路径真实存在。
 *   2. `event-catalog.js`：字段合法、目标齐全、producer 文件存在、merge/retire 不再唤醒；
 *      睡眠仅允许 owner.wake-now / alarm.due；当前真实 WAKE_REASONS / wait 返回事件全部有映射。
 *   3. `memory-policy.js`：定稿 13 行/三层语义、批准矩阵、classify/canRead fail-closed 与关键正反例。
 *   4. `tool-catalog.js`：能力 id/工具归属唯一；85 个 genzai MCP 静态工具一个不漏；各 profile 可见数量与 tool-scope 一致；
 *      当前已知偏差（QQ 误放行 home_language_mode、微信关闭能力仍静态注册等）被如实钉住而不是假装已修。
 *   5. `prompt-catalog.js`：四层注入/七面/边界段与现有 prompt 注册表和默认布局对得上。
 *   6. 角色运行层模块不直接 import fs（纯注册表）。
 *
 * 只读：不写任何文件、不读 data/、不联网、不启进程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as rr from '../src/role-runtime/index.js';
import { SUBSYSTEM_CATALOG, SUBSYSTEM_IDS } from '../src/subsystems/catalog.js';
import { CAPABILITY_CATALOG, CAPABILITY_IDS } from '../src/capabilities/catalog.js';
import { PLATFORMS, DEFAULT_LAYOUTS, PROMPT_SEGMENTS } from '../src/prompt-modules.js';
import { SCENARIOS } from '../src/prompt-scenarios.js';
import { WAKE_REASONS } from '../src/subsystems/main-wake.js';
import { PROACTIVE_WAKE_REASONS } from '../src/subsystems/energy.js';
import * as TS from '../src/tool-scope.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
let passed = 0;
const ok = (cond, label) => {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label}`); }
};
const eq = (actual, expected, label) => ok(actual === expected, `${label}（${JSON.stringify(actual)} == ${JSON.stringify(expected)}）`);
const relExists = (rel) => {
  try { return fs.existsSync(path.join(ROOT, rel)); } catch { return false; }
};
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ── 1. 总目录：六子系统 + 能力页 + 手机端特例 ────────────────────────────────
eq(rr.ROLE_SUBSYSTEMS.map((item) => item.id).join(','), SUBSYSTEM_IDS.join(','), '角色运行层六子系统 id/顺序来自 subsystems/catalog.js');
eq(rr.ROLE_SUBSYSTEMS.length, SUBSYSTEM_CATALOG.length, '六子系统数量与唯一 catalog 一致');
eq(rr.ROLE_CAPABILITY_PAGES.map((item) => item.id).join(','), CAPABILITY_IDS.join(','), '能力页 id/顺序来自 capabilities/catalog.js');
eq(rr.ROLE_CAPABILITY_PAGES.length, CAPABILITY_CATALOG.length, '能力页数量与唯一 catalog 一致');
eq(rr.ROLE_SURFACES.length, SUBSYSTEM_IDS.length + CAPABILITY_IDS.length + 1, 'ROLE_SURFACES = 六子系统 + 能力页 + 手机端');
eq(new Set(rr.ROLE_SURFACE_IDS).size, rr.ROLE_SURFACE_IDS.length, 'ROLE_SURFACE_IDS 无重复');
ok(rr.ROLE_KINDS.length === 3 && rr.ROLE_KINDS.includes('subsystem') && rr.ROLE_KINDS.includes('capability') && rr.ROLE_KINDS.includes('special-inner'), 'ROLE_KINDS 三种面类型齐全');

const allProfiles = new Set(rr.TOOL_PROFILES);
for (const p of TS.PROFILES) ok(allProfiles.has(p), `tool-scope PROFILES 的 ${p} 登记在 TOOL_PROFILES`);
ok(allProfiles.has('qq'), 'TOOL_PROFILES 显式包含 qq（独立 qq-tool-restrict 面）');
eq(rr.TOOL_PROFILES.length, TS.PROFILES.length + 1, 'TOOL_PROFILES = tool-scope PROFILES + qq，无其它多余项');

for (const item of rr.ROLE_SUBSYSTEMS) {
  ok(item.kind === 'subsystem' && item.isSubsystem === true, `${item.id}: 是 subsystem`);
  ok(item.lifeGated === true, `${item.id}: 受角色生命总闸约束`);
  ok(item.mainOwned === (item.id === 'main'), `${item.id}: 仅主循环 mainOwned`);
  ok(item.profiles.length > 0 && item.profiles.every((p) => allProfiles.has(p)), `${item.id}: profiles 都在 TOOL_PROFILES`);
  ok(item.presets.length > 0 && item.presets.every((p) => relExists(`dsh/agent-presets/${p}/preset.yml`)), `${item.id}: presets 真实存在`);
  ok(item.presets.includes(item.preset), `${item.id}: preset（主）包含在 presets`);
  ok(PLATFORMS.includes(item.promptPlatform), `${item.id}: promptPlatform 在现有 PLATFORMS`);
  ok(relExists(item.page), `${item.id}: 页面文件存在 ${item.page}`);
  ok(relExists(item.statusSource), `${item.id}: statusSource 存在`);
  ok(relExists(item.controlSource), `${item.id}: controlSource 存在`);
  ok(rr.roleSubsystem(item.id) === item && rr.isRoleSubsystemId(item.id), `${item.id}: roleSubsystem 查询命中`);
  ok(rr.roleSurface(item.id) === item, `${item.id}: roleSurface 查询命中`);
}

for (const item of rr.ROLE_CAPABILITY_PAGES) {
  ok(item.kind === 'capability' && item.isSubsystem === false && item.isCapability === true, `${item.id}: 能力页不是子系统`);
  ok(item.lifeGated === false && item.ownerControlOnly === true, `${item.id}: 主人控制面不受生命总闸拦、无自己生命态`);
  ok(item.promptPlatform === null && item.profiles.length === 0, `${item.id}: 没有自己的提示词面/profile`);
  ok(item.capabilityPageId === item.id, `${item.id}: capabilityPageId 对齐`);
  ok(relExists(item.page), `${item.id}: 能力页渲染器存在`);
  ok(relExists(item.statusSource) && relExists(item.controlSource), `${item.id}: 状态/控制落点存在`);
  ok(rr.roleSubsystem(item.id) === null && rr.roleSurface(item.id) === item, `${item.id}: 只在 ROLE_SURFACES、不在六子系统`);
}

const phone = rr.ROLE_PHONE_SURFACE;
eq(phone.id, 'mobile-room', '手机端特例 id');
ok(phone.kind === 'special-inner' && phone.isSubsystem === false, '手机端是 special-inner，不是第八个子系统');
ok(phone.lifeGated === true && phone.mainOwned === false, '手机端受总闸、不持有总闸');
ok(!SUBSYSTEM_IDS.includes(phone.id) && !CAPABILITY_IDS.includes(phone.id), '手机端 id 不混入六子系统/能力页');
ok(phone.page.includes('/mobile/') && relExists(phone.page), '手机端 PWA 页面存在');
ok(relExists(phone.desktopPage) && relExists(phone.statusSource) && relExists(phone.controlSource), '手机端电脑页/状态/控制落点存在');
ok(rr.roleSurface('mobile-room') === phone && rr.isRoleSurfaceId('mobile-room'), '手机端 roleSurface 命中');
ok(rr.ROLE_SURFACES.every((s) => rr.ROLE_KINDS.includes(s.kind) && ((s.kind === 'special-inner') === (s.id === 'mobile-room'))), '只有手机端是 special-inner');

ok(rr.roleSurface('no-such-surface') === null && rr.roleSubsystem('no-such-surface') === null, '未知 surface 查询返回 null');
ok(!rr.isRoleSurfaceId('no-such') && !rr.isRoleSubsystemId('no-such'), '未知 id 判定为 false');

// ── 2. 事件目录 ────────────────────────────────────────────────────────────
eq(new Set(rr.EVENT_IDS).size, rr.EVENT_IDS.length, '事件 id 无重复');
ok(rr.EVENTS.length > 0, '事件目录非空');
ok(rr.EVENT_GROUPS.includes('conversation') && !rr.EVENT_GROUPS.includes('chat'), '事件分组用 conversation（不写会被旧运行模式扫描误判的裸 chat 字面量）');
for (const item of rr.EVENTS) {
  ok(typeof item.id === 'string' && item.id.length > 0 && typeof item.label === 'string' && item.label.length > 0, `事件 ${item.id}: id/label 非空`);
  ok(rr.EVENT_TARGETS.includes(item.target), `事件 ${item.id}: target 合法（${item.target}）`);
  ok(rr.EVENT_GROUPS.includes(item.group), `事件 ${item.id}: group 合法`);
  ok(rr.EVENT_STATUSES.includes(item.status), `事件 ${item.id}: status 合法`);
  ok(rr.EVENT_AWAKE_POLICIES.includes(item.awake) && rr.EVENT_SLEEP_POLICIES.includes(item.sleeping), `事件 ${item.id}: awake/sleeping 策略合法`);
  ok(Array.isArray(item.producers) && item.producers.every((p) => relExists(p)), `事件 ${item.id}: 所有 producer 文件存在`);
  if (item.status === 'active') ok(item.producers.length > 0 || Boolean(item.plannedProducer), `事件 ${item.id}: active 必须有现有 producer 或 plannedProducer`);
  if (item.status === 'merge' || item.status === 'retire') {
    ok(item.awake === 'none' && (item.sleeping === 'drop' || item.sleeping === 'observe'), `事件 ${item.id}: ${item.status} 不唤醒（awake=none，sleeping=${item.sleeping}）`);
    if (item.status === 'merge') {
      ok(item.mergedInto.length > 0 && item.mergedInto.every((id) => rr.isKnownEventId(id) && id !== item.id), `事件 ${item.id}: mergedInto 指向已知目标且不自指`);
    } else {
      eq(item.mergedInto.length, 0, `事件 ${item.id}: retire 不填 mergedInto`);
    }
  } else {
    eq(item.mergedInto.length, 0, `事件 ${item.id}: active 不填 mergedInto`);
  }
  if (item.sleeping === 'wake') ok(item.status === 'active' && rr.EVENT_SLEEP_WAKE_IDS.includes(item.id) && item.target === 'main', `事件 ${item.id}: 睡眠可唤醒项只属于主循环允许两类`);
}
const sleepWakers = rr.EVENTS.filter((item) => item.sleeping === 'wake').map((item) => item.id).sort();
eq(sleepWakers.join(','), [...rr.EVENT_SLEEP_WAKE_IDS].sort().join(','), '睡眠可唤醒事件恰为 owner.wake-now / alarm.due');
eq(rr.EVENT_SLEEP_WAKE_IDS.slice().sort().join(','), 'alarm.due,owner.wake-now', '睡眠白名单内容固定');
for (const target of rr.EVENT_TARGETS) ok(rr.eventsForTarget(target).length > 0, `事件目录覆盖 target=${target}`);
for (const surfaceId of SUBSYSTEM_IDS) {
  ok(rr.eventsForTarget(surfaceId === 'qq' ? 'chat.qq' : surfaceId === 'wechat' ? 'chat.wechat' : surfaceId).some((e) => e.status === 'active' && e.awake === 'wake'), `${surfaceId}: 至少一个清醒会唤醒目标的 active 事件`);
  ok(rr.eventsForSurface(surfaceId).length > 0, `${surfaceId}: eventsForSurface 反查到事件`);
}
ok(rr.eventsForSurface('mobile-room').length > 0 && rr.eventsForSurface('text').length === 0, '手机端归主循环事件；能力页无模型事件');
ok(rr.eventsForStatus('active').length > 0 && rr.eventsForStatus('retire').length > 0 && rr.eventsForStatus('merge').length > 0, 'active/merge/retire 三类事件都存在');
ok(rr.eventDef('owner.wake-now')?.sleeping === 'wake' && rr.eventDef('no-such-event') === null, 'eventDef 查询：已知命中、未知 null');
ok(!rr.isKnownEventId('no-such-event') && rr.isKnownEventId('alarm.due'), 'isKnownEventId 正确');

for (const reason of WAKE_REASONS) {
  const ids = rr.WAKE_REASON_EVENT_IDS[reason];
  ok(Array.isArray(ids) && ids.length > 0, `wakeMain 理由 ${reason} 有对应事件映射`);
  ok((ids ?? []).every((id) => rr.isKnownEventId(id)), `wakeMain 理由 ${reason} 映射 id 均存在`);
}
for (const reason of PROACTIVE_WAKE_REASONS) ok(Array.isArray(rr.WAKE_REASON_EVENT_IDS[reason]), `主动理由 ${reason} 也在事件映射里`);
const declaredReasons = new Set([...WAKE_REASONS, 'recall']);
ok(Object.keys(rr.WAKE_REASON_EVENT_IDS).every((r) => declaredReasons.has(r)), 'WAKE_REASON_EVENT_IDS 不夹带未知理由');
ok(rr.WAKE_REASON_EVENT_IDS.recall?.includes('recall'), 'recall 的目录漂移已显式登记（映射到 retire 的 recall）');

const waitSrc = readRel('src/bridge/routes/subsystems.js');
const waitRegion = waitSrc.slice(waitSrc.indexOf('async function waitForMainEvent'), waitSrc.indexOf('async function waitRequestResolution'));
const waitEvents = new Set([...waitRegion.matchAll(/event:\s*'([^']+)'/g)].map((m) => m[1]));
for (const m of waitRegion.matchAll(/event:\s*[^\n,]*\?\s*'([^']+)'\s*:\s*'([^']+)'/g)) { waitEvents.add(m[1]); waitEvents.add(m[2]); }
eq([...waitEvents].sort().join(','), 'alarm,command,console,lease,mailbox,memory-forget,owner-code,owner-wake,request,rhythm', 'P74-R6/R11：从 waitForMainEvent 源码抽出的返回事件集合（真实事件 + 租约回执 + 主循环专属节律心跳）');
for (const name of waitEvents) {
  const ids = rr.WAIT_EVENT_EVENT_IDS[name];
  ok(Array.isArray(ids) && ids.length > 0 && ids.every((id) => rr.isKnownEventId(id)), `wait 事件 ${name} 映射到已知目标事件`);
}
eq(Object.keys(rr.WAIT_EVENT_EVENT_IDS).sort().join(','), [...waitEvents].sort().join(','), 'WAIT_EVENT_EVENT_IDS 与当前 wait 返回事件一一对齐（无漏无多）');
ok(!('heartbeat' in rr.WAIT_EVENT_EVENT_IDS) && !('timeout' in rr.WAIT_EVENT_EVENT_IDS) && !('memory' in rr.WAIT_EVENT_EVENT_IDS) && !('manual' in rr.WAIT_EVENT_EVENT_IDS), 'P74-R6：wait 不再返回已退场的 heartbeat/timeout/memory/manual');
ok(rr.eventDef('wait.timeout')?.status === 'retire' && rr.eventDef('heartbeat.state')?.status === 'retire' && rr.eventDef('memory.revision')?.status === 'retire', '旧 wait 返回源在目录里仍是退场项');
ok(rr.WAIT_EVENT_EVENT_IDS['owner-wake'].every((id) => rr.eventDef(id)?.status === 'active'), 'wait owner-wake 指向 active 的 owner.wake-now');
ok(rr.WAIT_EVENT_EVENT_IDS.alarm.every((id) => rr.eventDef(id)?.status === 'active' && rr.eventDef(id)?.id === 'alarm.due'), 'wait alarm 指向 active 的 alarm.due');
ok(rr.WAIT_EVENT_EVENT_IDS.lease.every((id) => rr.eventDef(id)?.awake === 'none'), 'wait lease 回执不是唤醒源（awake=none）');
ok(rr.WAIT_EVENT_EVENT_IDS.console.some((id) => rr.eventDef(id)?.status === 'active'), 'wait console 目标含 active 主人输入事件');

// ── 2b. 生命状态纯底座（R6）────────────────────────────────────────────────
eq(rr.LIFE_STATES.join(','), 'awake,sleeping', '生命状态两态 awake/sleeping');
ok(typeof rr.birthLife === 'function' && typeof rr.normalizeLife === 'function' && typeof rr.enterSleep === 'function' && typeof rr.wakeLife === 'function'
  && typeof rr.fireDueAlarms === 'function' && typeof rr.addAlarm === 'function' && typeof rr.updateAlarm === 'function' && typeof rr.cancelAlarm === 'function'
  && typeof rr.lifeSnapshot === 'function' && typeof rr.remainingText === 'function', 'life 纯底座导出：归一/睡醒/闹铃/快照');
eq(rr.birthLife({ now: 1 }).state, 'awake', '生命默认 awake（不隐式迁移旧 mainEnergyMode）');

// ── 3. 记忆策略 ────────────────────────────────────────────────────────────
eq(rr.MEMORY_LAYERS.join(','), 'inner,outer,vacuum', '三层枚举恰为 inner/outer/vacuum');
eq(rr.MEMORY_SCENES, rr.MEMORY_READER_IDS, '读者枚举与场景枚举同轴（同一个冻结数组）');
eq(new Set(rr.MEMORY_READER_IDS).size, rr.MEMORY_READER_IDS.length, '读者 id 无重复');
for (const category of rr.READER_CATEGORIES) {
  ok(Array.isArray(rr.READER_GROUPS[category]) && rr.READER_GROUPS[category].length > 0, `读者类别 ${category} 非空`);
}
eq(new Set(Object.values(rr.READER_GROUPS).flat()).size, rr.MEMORY_READER_IDS.length, '每个读者恰好归入一个类别');
ok(rr.MEMORY_READERS.every((r) => rr.READER_CATEGORIES.includes(r.category)), '每个读者的 category 合法');
ok(rr.isKnownMemoryReader('main') && rr.isKnownMemoryReader('qq-group') && !rr.isKnownMemoryReader('no-such'), '读者判定正确/未知 false');
ok(rr.MEMORY_LAYERS.every((l) => rr.isKnownMemoryLayer(l)) && rr.MEMORY_LAYER_LABELS.inner === '内围' && !rr.isKnownMemoryLayer('rules'), '层标签/未知层');

eq(rr.MEMORY_CLASSES.length, 13, '定稿记忆表 13 行');
eq(new Set(rr.MEMORY_CLASS_IDS).size, 13, '13 行分类 id 无重复');
eq(rr.MEMORY_CLASSES.map((c) => c.planRow).join(','), '1,2,3,4,5,6,7,8,9,10,11,12,13', 'planRow 与定稿表顺序一致');
eq(rr.MEMORY_CLASSES.map((c) => c.layer === null ? 'rule' : c.layer).join(','), 'rule,inner,inner,inner,inner,inner,inner,outer,outer,outer,vacuum,vacuum,vacuum', '13 行定级与计划 §3.4 一致');
ok(rr.MEMORY_CLASSES[0].kind === 'rule' && rr.MEMORY_CLASSES[0].rule === true && rr.MEMORY_CLASSES[0].layer === null, '第 1 行是常驻规则、不算记忆（layer=null）');
ok(rr.MEMORY_CLASSES.slice(1).every((c) => rr.MEMORY_LAYERS.includes(c.layer)), '其余 12 行的 layer 都是三层枚举之一');
ok(rr.memoryClassDef('vacuum.secrets')?.layer === 'vacuum' && rr.memoryClassDef('no-such') === null, 'memoryClassDef 已知/未知');

eq(rr.classify('inner.inner-life').classId, 'inner.inner-life', 'classify 接受 canonical id');
eq(rr.classify('inner.inner-life').layer, 'inner', '内围分类 layer=inner');
eq(rr.classify('secrets').classId, 'vacuum.secrets', 'classify 接受 kind 别名');
eq(rr.classify({ kind: 'mobile-room' }).classId, 'inner.mobile-room', 'classify 接受对象 kind');
eq(rr.classify({ classId: 'vacuum.system-internals' }).layer, 'vacuum', 'classify 接受对象 classId');
eq(rr.classify('outer.other-external-chats', { reader: 'main' }).layer, 'outer', '规则 8 对主循环为外围');
eq(rr.classify('outer.other-external-chats', { reader: 'owner-wechat-private' }).layer, 'outer', '规则 8 对主人管理员私聊为外围');
eq(rr.classify('outer.other-external-chats', { reader: 'qq-private' }).layer, 'vacuum', '规则 8 对普通会话为真空');
eq(rr.classify('outer.other-external-chats', { reader: 'work' }).layer, 'vacuum', '规则 8 对子系统（保守）为真空');
eq(rr.classify('outer.other-external-chats', { reader: 'unknown' }).layer, 'vacuum', '规则 8 对未知读者 fail-closed 为真空');
eq(rr.classify('outer.other-external-chats').layer, 'vacuum', '规则 8 缺读者时为真空');
eq(rr.classify('outer.public').layer, 'outer', '公开外围 layer=outer');
ok(rr.classify('no-such-class') === null && rr.classify({ kind: 'no-such-kind' }) === null && rr.classify(null) === null && rr.classify('') === null, '未知/空分类返回 null（不默认 inner）');
eq(rr.classifyMemory, rr.classify, 'classifyMemory 与 classify 同函数');

ok(rr.ACCESS_ROUTES.join(',') === 'always,default,on-demand,approved-once,never', '访问路径枚举完整');
let matrixOK = true;
for (const category of rr.READER_CATEGORIES) {
  const row = rr.APPROVAL_MATRIX[category];
  if (!row) { matrixOK = false; continue; }
  for (const cls of rr.MEMORY_CLASS_IDS) if (!rr.ACCESS_ROUTES.includes(row[cls])) matrixOK = false;
}
ok(matrixOK, 'APPROVAL_MATRIX：每读者类别 × 13 行都有合法路径');
let vacuumMatrixOK = true;
for (const cls of ['vacuum.other-characters', 'vacuum.secrets', 'vacuum.system-internals']) {
  for (const category of rr.READER_CATEGORIES) if (rr.APPROVAL_MATRIX[category][cls] !== 'never') vacuumMatrixOK = false;
}
ok(vacuumMatrixOK, '真空三类对所有类别矩阵都是 never');
eq(rr.APPROVAL_MATRIX.main['rule.identity'], 'always', '矩阵：规则对所有读者 always（main 抽样）');
eq(rr.APPROVAL_MATRIX.main['inner.inner-life'], 'default', '矩阵：主循环默认读内心活动');
eq(rr.APPROVAL_MATRIX.main['session.external-private'], 'on-demand', '矩阵：主循环对普通私聊只按需读');
eq(rr.APPROVAL_MATRIX.ownerAdmin['inner.inner-life'], 'on-demand', '矩阵：管理员面默认不自动灌内围活动，按需可读');
eq(rr.APPROVAL_MATRIX.ordinaryPrivate['inner.inner-life'], 'approved-once', '矩阵：普通私聊读内围须批准一次性');
eq(rr.APPROVAL_MATRIX.ordinaryPrivate['outer.other-external-chats'], 'approved-once', '矩阵：普通私聊获准可一次性读别处（显式例外）');
eq(rr.APPROVAL_MATRIX.ordinaryGroup['inner.inner-life'], 'never', '矩阵：群永远拿不到内心活动');
eq(rr.APPROVAL_MATRIX.ordinaryGroup['session.external-private'], 'never', '矩阵：群永远拿不到私聊');
eq(rr.APPROVAL_MATRIX.ordinaryGroup['outer.other-external-chats'], 'never', '矩阵：群拿不到别的群/其他外部聊天');
eq(rr.APPROVAL_MATRIX.ordinaryPrivate['session.external-private'], 'approved-once', '矩阵：普通私聊读别的私聊须批准一次性');
eq(rr.APPROVAL_MATRIX.subsystem['outer.public'], 'on-demand', '矩阵：子系统可按需读公开内容');
eq(rr.APPROVAL_MATRIX.subsystem['inner.inner-life'], 'never', '矩阵：子系统默认不读内围');
eq(rr.APPROVAL_MATRIX.subsystem['outer.work-progress'], 'never', '矩阵：工作进度不自动/不越权给子系统记忆读');
eq(rr.MEMORY_APPROVAL_MATRIX, rr.APPROVAL_MATRIX, 'MEMORY_APPROVAL_MATRIX 同 APPROVAL_MATRIX');

ok(rr.canRead('main', 'inner.inner-life'), 'canRead：主循环默认读内围活动');
ok(!rr.canRead('main', 'session.external-private'), 'canRead：主循环默认不自动读普通私聊');
ok(rr.canRead('main', 'session.external-private', { mode: 'on-demand' }), 'canRead：主循环可按需读普通私聊');
ok(rr.canRead('main', 'outer.other-external-chats', { mode: 'on-demand' }), 'canRead：主循环可按需读其他外部聊天（外围）');
ok(!rr.canRead('main', 'vacuum.secrets', { mode: 'approved-once', approved: true }), 'canRead：真空连主循环+批准也拒绝');
ok(rr.canRead('owner-qq-private', 'inner.owner-words', { mode: 'on-demand' }), 'canRead：主人 QQ 管理员私聊按需读内围');
ok(!rr.canRead('owner-qq-private', 'inner.owner-words'), 'canRead：主人 QQ 管理员私聊默认不自动灌内围');
ok(rr.canRead('owner-wechat-private', 'inner.mobile-room', { mode: 'on-demand' }), 'canRead：主人微信管理员私聊按需可查手机内围');
ok(rr.canRead('owner-console', 'inner.mobile-room', { mode: 'on-demand' }), 'canRead：主人电脑控制台按需可查手机内围');
ok(rr.canRead('owner-mobile-room', 'inner.owner-words'), 'canRead：手机端房间默认共享主人直接说的话');
ok(rr.canRead('owner-mobile-room', 'inner.mobile-room'), 'canRead：手机端默认读自己的内围记录');
ok(!rr.canRead('owner-mobile-room', 'inner.main-console-control'), 'canRead：手机端不默认灌主循环控制台/命令');
ok(rr.canRead('owner-mobile-room', 'inner.main-console-control', { mode: 'on-demand' }), 'canRead：手机主人面按需可读主循环内围');
ok(rr.canRead('qq-private', 'session.external-private', { sessionKey: 'private:2', recordSessionKey: 'private:2' }), 'canRead：QQ 私聊默认读本私聊');
ok(!rr.canRead('qq-private', 'session.external-private', { sessionKey: 'private:3', recordSessionKey: 'private:2' }), 'canRead：QQ 私聊默认不读别的私聊');
ok(!rr.canRead('qq-private', 'session.external-private', { sessionKey: 'private:3', recordSessionKey: 'private:2', mode: 'on-demand' }), 'canRead：普通私聊不能按需直读别处');
ok(!rr.canRead('qq-private', 'session.external-private', { sessionKey: 'private:3', recordSessionKey: 'private:2', mode: 'approved-once' }), 'canRead：未批准的一次性仍拒绝');
ok(rr.canRead('qq-private', 'session.external-private', { sessionKey: 'private:3', recordSessionKey: 'private:2', mode: 'approved-once', approved: true }), 'canRead：主人批准后普通私聊可一次性读别处');
ok(!rr.canRead('qq-private', 'session.external-private', { sessionKey: '', recordSessionKey: 'private:2' }), 'canRead：缺会话键 fail-closed');
ok(!rr.canRead('qq-private', 'session.external-private', { sessionKey: 'wechat:a:private:2', recordSessionKey: 'wechat:a:private:2' }), 'canRead：QQ 读者不能靠 key 字符串读微信会话');
ok(!rr.canRead('qq-private', 'inner.mobile-room'), 'canRead：普通私聊默认不读内围');
ok(rr.canRead('qq-private', 'inner.mobile-room', { mode: 'approved-once', approved: true }), 'canRead：普通私聊获准后可一次性读内围');
ok(!rr.canRead('qq-group', 'inner.mobile-room', { mode: 'approved-once', approved: true }), 'canRead：群即使批准也读不到手机内围');
ok(rr.canRead('qq-group', 'session.external-group', { sessionKey: 'group:9', recordSessionKey: 'group:9' }), 'canRead：QQ 群默认读本群');
ok(!rr.canRead('qq-group', 'session.external-group', { sessionKey: 'group:10', recordSessionKey: 'group:9', mode: 'approved-once', approved: true }), 'canRead：群即使批准也读不到别的群');
ok(!rr.canRead('qq-group', 'session.external-private', { sessionKey: 'group:9', recordSessionKey: 'group:9', mode: 'approved-once', approved: true }), 'canRead：群永远拿不到私聊');
ok(!rr.canRead('qq-group', 'inner.inner-life', { mode: 'approved-once', approved: true }), 'canRead：群拿不到内心活动');
ok(!rr.canRead('qq-group', 'inner.main-console-control', { mode: 'approved-once', approved: true }), 'canRead：群拿不到控制台');
ok(!rr.canRead('qq-group', 'outer.other-external-chats', { mode: 'approved-once', approved: true }), 'canRead：群拿不到其他外部聊天');
ok(rr.canRead('wechat-group', 'session.external-group', { sessionKey: 'wechat:a:group:1', recordSessionKey: 'wechat:a:group:1' }), 'canRead：微信群默认读本群');
ok(!rr.canRead('wechat-group', 'session.external-group', { sessionKey: 'wechat:a:group:2', recordSessionKey: 'wechat:a:group:1' }), 'canRead：微信群不读别的群');
ok(rr.canRead('wechat-group', 'secrets', { mode: 'approved-once', approved: true }) === false, 'canRead：微信群读不到真空密钥');
ok(rr.canRead('work', 'outer.public', { mode: 'on-demand' }), 'canRead：公开外围任何已知读者可按需读');
ok(!rr.canRead('work', 'inner.inner-life'), 'canRead：子系统默认不读内围');
ok(!rr.canRead('work', 'inner.inner-life', { mode: 'on-demand' }), 'canRead：子系统不越权按需读内围');
ok(!rr.canRead('work', 'vacuum.other-characters', { mode: 'approved-once', approved: true }), 'canRead：其他角色内容真空');
ok(!rr.canRead('no-such-reader', 'outer.public', { mode: 'on-demand' }), 'canRead：未知读者拒绝');
ok(!rr.canRead('main', 'no-such-class', { mode: 'on-demand' }), 'canRead：未知分类拒绝');
ok(!rr.canRead('qq-private', 'outer.other-external-chats'), 'canRead：普通私聊默认不读其他外部聊天');
ok(rr.canRead('qq-private', 'outer.other-external-chats', { mode: 'approved-once', approved: true }), 'canRead：普通私聊获准可一次性读其他外部私聊');
ok(!rr.canRead('owner-qq-private', 'inner.inner-life', { sessionKey: 'private:1', recordSessionKey: 'private:1' }), 'canRead：管理员私聊自己会话身份不使它默认读内心活动');

ok(rr.isDefaultInjectable('main', 'rule.identity'), '默认注入：规则始终带');
ok(rr.isDefaultInjectable('main', 'inner.inner-life'), '默认注入：主循环带内围活动');
ok(!rr.isDefaultInjectable('main', 'session.external-private'), '默认注入：主循环不自动灌普通私聊');
ok(!rr.isDefaultInjectable('main', 'outer.public'), '默认注入：公开外围按需读、不自动灌');
ok(rr.isDefaultInjectable('owner-mobile-room', 'inner.mobile-room'), '默认注入：手机房间带本房间');
ok(rr.isDefaultInjectable('owner-console', 'inner.inner-life'), '默认注入：电脑控制台带内心活动');
ok(!rr.isDefaultInjectable('owner-console', 'inner.owner-words'), '默认注入：电脑控制台不自动灌主人words（可统一按需读）');
ok(!rr.isDefaultInjectable('owner-qq-private', 'inner.owner-words'), '默认注入：管理员 QQ 私聊不自动灌');
ok(rr.isDefaultInjectable('qq-private', 'session.external-private', { sessionKey: 'private:2', recordSessionKey: 'private:2' }), '默认注入：同私聊带本会话');
ok(!rr.isDefaultInjectable('qq-private', 'session.external-private', { sessionKey: 'private:3', recordSessionKey: 'private:2', mode: 'approved-once', approved: true }), '默认注入：批准一次性也不自动注入');
ok(rr.isDefaultInjectable('wechat-group', 'session.external-group', { sessionKey: 'wechat:a:group:1', recordSessionKey: 'wechat:a:group:1' }), '默认注入：同微信群带本群');
ok(!rr.isDefaultInjectable('work', 'outer.public'), '默认注入：子系统不自动灌公开外围');

// ── 4. 工具能力目录 ────────────────────────────────────────────────────────
eq(new Set(rr.TOOL_CAPABILITY_IDS).size, rr.TOOL_CAPABILITY_IDS.length, '工具能力 id 无重复');
eq(Object.keys(rr.PROFILE_SURFACES).sort().join(','), [...rr.TOOL_PROFILES].sort().join(','), 'PROFILE_SURFACES 覆盖全部工具 profile（含 qq）');
for (const [profile, surfaceId] of Object.entries(rr.PROFILE_SURFACES)) {
  ok(surfaceId === null ? profile === 'dev' : rr.isRoleSubsystemId(surfaceId), `PROFILE_SURFACES[${profile}]=${surfaceId} → ${surfaceId === null ? '仅 dev 为 null' : '真实子系统'}`);
}

const toolsSeen = new Map();
let capFieldsOK = true;
for (const cap of rr.TOOL_CAPABILITIES) {
  if (!rr.TOOL_CAPABILITY_STATUSES.includes(cap.status)) capFieldsOK = false;
  if (!rr.isToolCapabilityId(cap.id) || rr.toolCapabilityDef(cap.id) !== cap) capFieldsOK = false;
  if (!(cap.surface === null || rr.isRoleSubsystemId(cap.surface))) capFieldsOK = false;
  if (!cap.presentProfiles.every((p) => allProfiles.has(p)) || !cap.targetProfiles.every((p) => allProfiles.has(p))) capFieldsOK = false;
  if (cap.planned && cap.presentProfiles.length !== 0) capFieldsOK = false;
  for (const tool of cap.tools) {
    if (toolsSeen.has(tool)) capFieldsOK = false;
    toolsSeen.set(tool, cap.id);
  }
}
ok(capFieldsOK, '能力目录：字段/枚举/profile/surface/planned 约束全部满足，工具名全局唯一');
ok(rr.TOOL_CAPABILITY_STATUSES.join(',') === 'active,legacy,retire', '能力状态枚举');
eq(rr.toolCapabilityDef('no-such-cap') === null && !rr.isToolCapabilityId('no-such-cap'), true, '未知 capability 返回 null/false');
eq(rr.toolCapabilityFor('no-such-tool'), null, '未知工具 → 无能力');

const universe = [...new Set([
  ...TS.QQ_TOOL_NAMES, ...TS.WX_TOOL_NAMES, ...TS.BILI_TOOL_NAMES, ...TS.VIDEO_TOOL_NAMES,
  ...TS.HOME_TOOL_NAMES, ...TS.GATEWAY_TOOL_NAMES, ...TS.WEB_TOOL_NAMES,
])];
// P80-S6：新增主循环的游戏面入口 home_game → 87 → 88。
eq(universe.length, 88, 'tool-scope 静态 genzai MCP 工具全集 = 88（含 wx 19；P80-S6 新增 home_game）');
const uncovered = universe.filter((name) => !rr.toolCapabilityFor(name));
eq(uncovered.length, 0, '每个静态 genzai MCP 工具都有且只有一个能力归属');
const dupTools = [...toolsSeen.keys()].filter((name) => rr.TOOL_CAPABILITIES.filter((c) => c.tools.includes(name)).length !== 1);
eq(dupTools.length, 0, '没有工具被重复归到多个能力');
ok(rr.TOOL_CAPABILITIES.filter((c) => c.tools.length && c.tools.every((t) => !toolsSeen.has(t))).length === 0, '能力声明的工具名都进入唯一映射');

const EXPECTED_VISIBLE = Object.freeze({
  // P74-R4：home_memory_access 开放给普通 QQ/微信会话（submit 自己的申请 / list 自己的授权）：qq 55→56，wechat 31→32。
  // P74-S5 R14：wechat 新增 wx_wait_for_messages → 32→33。
  // P76-S2：主循环新增 home_capability（只给 main）→ main 22→23。
  // P80-S6：main 新增 home_game（23→24）；game 面只有受限 home_*（11 个，game_* 属另一个 MCP 服务，不计入 genzai 全集）。
  main: 24, qq: 55, wechat: 33, bili: 17, paint: 12, work: 11, 'work-safe': 11, 'work-danger': 11, game: 11, dev: 2,
});
for (const profile of rr.TOOL_PROFILES) {
  const names = rr.visibleToolNamesForProfile(profile);
  eq(names.length, EXPECTED_VISIBLE[profile], `profile ${profile} 静态可见 genzai MCP 工具数`);
  const loose = names.filter((name) => {
    const cap = rr.toolCapabilityDef(rr.toolCapabilityFor(name) ?? '');
    return !cap || !cap.presentProfiles.includes(profile);
  });
  eq(loose.length, 0, `profile ${profile}: 每个可见工具的能力都登记该 profile 为 present`);
  const caps = rr.capabilitiesForProfile(profile);
  ok(caps.every((c) => c.presentProfiles.includes(profile)), `profile ${profile}: capabilitiesForProfile 只返回 present 能力`);
  for (const cap of caps) if (cap.tools.some((t) => names.includes(t))) ok(true, `profile ${profile}: 能力 ${cap.id} 的可见工具命中`);
}
ok(rr.capabilitiesForProfile('no-such-profile').length === 0 && rr.visibleToolNamesForProfile('no-such-profile').length === 0, '未知 profile 返回空（不默认）');

const langCap = rr.toolCapabilityDef('home.language');
ok(!langCap.presentProfiles.includes('qq') && langCap.presentProfiles.includes('bili'), 'P74-R22：home_language_mode 只出现在 bili，QQ 已修正');
eq(langCap.targetProfiles.join(','), 'bili', 'home.language 目标只给 B站');
const wxVoice = rr.toolCapabilityDef('chat.wechat.voice');
const wxMoments = rr.toolCapabilityDef('chat.wechat.moments');
ok(wxVoice.presentProfiles.includes('wechat') && String(wxVoice.switch || '').includes('wechat.voice'), 'P74-R22：微信语音按 wechat.voice 开关动态下发');
ok(wxMoments.presentProfiles.includes('wechat') && String(wxMoments.switch || '').includes('wechat.moments'), 'P74-R22：微信朋友圈按 wechat.moments 开关动态下发');
// P74-S5 R14：微信等待工具已实现（wx_wait_for_messages → 工具代际 14），能力槽位不再 planned，且在 wechat profile 可见。
{
  const waitCap = rr.toolCapabilityDef('chat.wechat.wait');
  ok(waitCap && waitCap.planned !== true, '微信等待工具已实现（不再只是 planned 槽位）');
  ok(waitCap.tools.includes(`${rr.MCP_PREFIX || 'mcp__genzai__'}wx_wait_for_messages`) && waitCap.presentProfiles.includes('wechat'), '微信等待能力唯一拥有 wx_wait_for_messages 且在 wechat 可见');
  ok(rr.toolCapabilityFor('wx_wait_for_messages') === 'chat.wechat.wait' || rr.toolCapabilityFor(`${rr.MCP_PREFIX || 'mcp__genzai__'}wx_wait_for_messages`) === 'chat.wechat.wait', 'wx_wait_for_messages 归属 chat.wechat.wait');
}
ok(rr.toolCapabilityDef('context.third-party').status === 'retire' && rr.toolCapabilityDef('context.third-party').presentProfiles.length === 0, '第三方压缩工具标为待退场且不声称由 genzai 预设注册');
ok(!rr.toolCapabilityDef('model.ask-user').presentProfiles.includes('qq') && !rr.toolCapabilityDef('model.ask-user').presentProfiles.includes('wechat'), 'P74-R22：QQ/微信不再带 ask_user_question');
ok(!rr.toolCapabilityDef('model.todo').presentProfiles.includes('qq') && !rr.toolCapabilityDef('model.todo').presentProfiles.includes('wechat'), 'P74-R22：QQ/微信不再带 todo_write');
ok(rr.toolCapabilityDef('chat.qq.legacy-closure').status === 'legacy' && rr.toolCapabilityDef('chat.qq.legacy-closure').presentProfiles.includes('qq'), 'P74-R22/R24：QQ 旧收尾工具仅兼容保留（默认手册不再要求）');
ok(rr.toolCapabilityDef('cua.main').presentProfiles.join(',') === 'main', 'CUA 只登记 main（由租约守卫动态放行，不静态下发）');
eq(rr.toolCapabilityFor('mcp__genzai__home_language_mode'), 'home.language', '工具→能力映射示例');

// ── 5. 提示词目录 ──────────────────────────────────────────────────────────
eq(rr.PROMPT_LAYER_IDS.join(','), 'daily-manual,session-opening,turn,on-demand', '提示词四层注入枚举');
eq(rr.PROMPT_LAYER_IDS.length, new Set(rr.PROMPT_LAYER_IDS).size, '提示词层 id 无重复');
ok(rr.PROMPT_LAYERS.every((l) => l.label && l.when && l.note), '每层都有 label/when/note');
ok(rr.isKnownPromptLayer('daily-manual') && rr.isKnownPromptLayer('on-demand') && !rr.isKnownPromptLayer('monthly'), '提示词层判定已知/未知');
ok(rr.PROMPT_NEVER_OMIT.length >= 3 && ['hard-boundary', 'surface-boundary', 'approval-safety'].every((id) => rr.PROMPT_NEVER_OMIT.some((n) => n.id === id)), '永不省的硬段类别齐全');
eq(rr.PROMPT_TURN_KINDS.join(','), 'first,continue,both', 'turn 维度保留 first/continue/both');

eq(rr.PROMPT_SURFACE_IDS.join(','), SUBSYSTEM_IDS.join(','), '提示词面与六子系统 id/顺序一致');
eq([...PLATFORMS].sort().join(','), [...SUBSYSTEM_IDS].sort().join(','), '现有 prompt-modules PLATFORMS 与六子系统一致');
const segmentIds = new Set(PROMPT_SEGMENTS.map((s) => s.id));
const layoutIds = (platform) => new Set((DEFAULT_LAYOUTS[platform] ?? []));
const EXPECTED_CONTEXT = Object.freeze({
  main: 'persistent-single-session', qq: 'persistent-single-session', wechat: 'persistent-single-session',
  bili: 'persistent-single-session', paint: 'persistent-single-session', work: 'one-session-per-task',
  // P80-S6：游戏面每个游戏一个常驻会话（同一时间只活跃一个）。
  game: 'persistent-single-session',
});
for (const policy of rr.PROMPT_SURFACES) {
  ok(rr.promptSurfaceDef(policy.id) === policy && rr.isKnownPromptSurface(policy.id), `提示词面 ${policy.id}: 查询命中`);
  eq(policy.promptPlatform, policy.id, `提示词面 ${policy.id}: platform 与面 id 一致`);
  eq(policy.layers.join(','), rr.PROMPT_LAYER_IDS.join(','), `提示词面 ${policy.id}: 四层都登记`);
  ok(policy.perDayManual === true && policy.sameDaySessionOpening === true, `提示词面 ${policy.id}: 支持按日手册 + 同日新会话精简`);
  eq(policy.contextPolicy, EXPECTED_CONTEXT[policy.id], `提示词面 ${policy.id}: 会话持续策略`);
  ok(policy.boundarySegments.length >= 2 && policy.boundarySegments.every((id) => segmentIds.has(id)), `提示词面 ${policy.id}: 边界/硬闸段 id 存在于现有注册表`);
  ok(policy.boundarySegments.every((id) => layoutIds(policy.id).has(id)), `提示词面 ${policy.id}: 边界/硬闸段都在现有默认布局里`);
  ok(layoutIds(policy.id).has('spine-continue') === (policy.id !== 'work'), `提示词面 ${policy.id}: spine-continue 仅非工作面`);
  eq(policy.turnKinds.join(','), 'first,continue,both', `提示词面 ${policy.id}: turnKinds 登记齐全`);
}
ok(rr.promptSurfaceDef('no-such') === null && !rr.isKnownPromptSurface('no-such') && rr.promptSurfacePolicy('no-such') === null, '未知提示词面返回 null/false');
const scenarioIds = new Set(SCENARIOS.map((s) => s.id));
eq(scenarioIds.size, SCENARIOS.length, '场景 id 无重复');
ok(SCENARIOS.every((s) => PLATFORMS.includes(s.platform)), '所有场景都落在六个现有平台内');
for (const platform of PLATFORMS) ok(SCENARIOS.some((s) => s.platform === platform), `平台 ${platform} 至少有一个场景`);

// ── 6. 纯注册表：不直接 import fs ──────────────────────────────────────────
const rrDir = path.join(ROOT, 'src/role-runtime');
const rrFiles = fs.readdirSync(rrDir).filter((name) => name.endsWith('.js'));
ok(rrFiles.length >= 6, '角色运行层包含 catalog/event/memory/tool/prompt/index');
for (const file of rrFiles) {
  const source = readRel(`src/role-runtime/${file}`);
  ok(!/from\s+['"](?:node:)?fs['"]/.test(source), `role-runtime/${file} 不 import fs`);
  ok(!/process\.env|writeFile|readFileSync/.test(source), `role-runtime/${file} 不读环境/不碰文件 IO`);
}

if (failures) {
  console.error(`\n❌ test-role-architecture 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-role-architecture 通过：${passed} 项断言`);
