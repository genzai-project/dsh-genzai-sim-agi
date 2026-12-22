#!/usr/bin/env node
/**
 * gen-role-architecture.mjs —— P74-S10 R31：注册表驱动的角色运行层架构交付生成器。
 *
 * 同一份模型（collectFacts → buildMermaid / buildRelations / buildLayout）导出：
 *   docs/architecture/P74-role-runtime.mmd   Mermaid 源（分组 + 逐组连线标签）
 *   docs/architecture/P74-role-runtime.svg   纯 JS 矢量海报（与 Mermaid 同源，不是 Mermaid 渲染器）
 *   docs/architecture/P74-role-runtime.png   PIL 光栅（2x 超采样；宽 ≥1600；由同一 layout 的 primitives 画出）
 *   docs/ROLE-RUNTIME-RELATIONS.md           关系表（事件/记忆/工具/提示词/页面/状态 + 横切铁律）
 *
 * 输入只读：src/role-runtime/*（纯注册表）+ src/subsystems/catalog.js + src/capabilities/catalog.js。
 * 幂等：不写时间戳/随机数；同一注册表重复生成逐字节一致（--check 只校验不写盘）。
 *
 * 用法：
 *   node scripts/gen-role-architecture.mjs                 # 写 docs/ 四处交付（PNG 需本机 python + Pillow + 中文字体）
 *   node scripts/gen-role-architecture.mjs --check         # 只校验：与磁盘一致 + 关系表/图覆盖注册表 + SVG/PNG 可解析且尺寸对
 *   node scripts/gen-role-architecture.mjs --out-dir <dir> # 写到别的目录（测试幂等用；不碰 docs/）
 * 自动检查：node scripts/test-role-architecture-delivery.mjs（负例证明漏登记/图缺条目会失败）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as rr from '../src/role-runtime/index.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ARTIFACTS = Object.freeze({
  mermaid: 'docs/architecture/P74-role-runtime.mmd',
  svg: 'docs/architecture/P74-role-runtime.svg',
  png: 'docs/architecture/P74-role-runtime.png',
  relations: 'docs/ROLE-RUNTIME-RELATIONS.md',
});
export const CANVAS_WIDTH = 3200;
export const CANVAS_MIN_WIDTH = 1600;

/** 聊天引擎状态（src/conversation/engine.js 的公开状态机约定；不是 role-runtime 的枚举导出，显式登记在此）。 */
export const CHAT_ENGINE_STATES = Object.freeze(['idle', 'active', 'waiting', 'followup_due', 'closed']);

/** 状态类关系表的条目 id（布局与 Mermaid 必须逐一出现；每条的枚举值取自注册表）。 */
export const STATE_IDS = Object.freeze([
  'life.json', 'rhythm.json', 'conversation-engine.json', 'chat-policy-state-*.json',
  'chat-policies.json', 'prompt-injection.json', 'work-ledger.json', 'DSH-sessions',
  'mainWakeQueue', 'wechat.send.typingDraft',
]);

const EVENT_GROUP_LABELS = Object.freeze({
  owner: '主人直接输入 / 内围', command: '命令 / 派单', approval: '主人审批', mailbox: '留言 / 回执',
  self: 'ta 给自己排的任务', rhythm: '主循环自驱节律', alarm: '闹铃 / 立刻唤醒', system: '异常 / 启动恢复',
  conversation: '聊天会话事件', subsystem: '子系统派单 / 事件', memory: '记忆整理', notice: '看护 / 安全（只观察）',
  legacy: '旧源（退场 / 并入）',
});

/** 每类事件的证据（生成时核对文件存在；关系表逐行引用）。 */
const EVENT_EVIDENCE = Object.freeze({
  owner: ['scripts/test-main-wait-events.mjs', 'scripts/test-life-freeze.mjs', 'scripts/test-mobile-chat.mjs'],
  command: ['scripts/test-main-wait-events.mjs', 'scripts/test-role-architecture.mjs'],
  approval: ['scripts/test-main-wait-events.mjs', 'scripts/test-memory-access-r4.mjs'],
  mailbox: ['scripts/test-main-wait-events.mjs', 'scripts/test-chat-completion.mjs'],
  self: ['scripts/test-main-rhythm.mjs', 'scripts/test-self-work.mjs'],
  rhythm: ['scripts/test-role-rhythm.mjs', 'scripts/test-main-rhythm.mjs'],
  alarm: ['scripts/test-role-life.mjs', 'scripts/test-life-service.mjs', 'scripts/test-life-freeze.mjs'],
  system: ['scripts/test-main-watchdog-r30.mjs', 'scripts/test-turn-watchdog.mjs', 'scripts/test-role-architecture.mjs'],
  conversation: ['scripts/test-conversation-engine.mjs', 'scripts/test-chat-qq-engine.mjs', 'scripts/test-chat-wechat-engine.mjs'],
  subsystem: ['scripts/test-life-freeze.mjs', 'scripts/test-role-architecture.mjs'],
  memory: ['scripts/test-memory-final-matrix.mjs', 'scripts/test-role-architecture.mjs'],
  notice: ['scripts/test-life-freeze.mjs', 'scripts/test-role-architecture.mjs'],
  legacy: ['scripts/test-main-wait-events.mjs', 'scripts/test-role-architecture.mjs'],
});

const MEMORY_CLASS_EVIDENCE = Object.freeze(['scripts/test-memory-boundary.mjs', 'scripts/test-memory-final-matrix.mjs']);
const MEMORY_READER_EVIDENCE = Object.freeze(['scripts/test-memory-access-r4.mjs', 'scripts/test-memory-boundary.mjs']);
const TOOL_EVIDENCE = Object.freeze(['scripts/test-tool-visibility-p74.mjs', 'scripts/test-role-architecture.mjs']);
const PROMPT_LAYER_EVIDENCE = Object.freeze(['scripts/test-prompt-daily.mjs', 'scripts/test-prompt-p74.mjs', 'scripts/test-role-architecture.mjs']);
const PROMPT_SURFACE_EVIDENCE = Object.freeze(['scripts/test-prompt-p74.mjs', 'scripts/test-role-architecture.mjs']);
const PAGE_EVIDENCE = Object.freeze(['scripts/test-p74-s8-ui.mjs', 'scripts/test-p74-s8-mobile.mjs', 'scripts/test-p74-s8-ui.mjs', 'plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs']);

/** 横切铁律（关系表 §invariants；守门代码与测试都核对存在）。 */
export const INVARIANTS = Object.freeze([
  {
    id: 'inv-life-gate',
    title: '生命总闸：sleeping 时七面冻结；仅闹铃到点 / 主人立刻唤醒能叫醒；同会话续接',
    guard: 'src/role-runtime/life.js · plugins/dsh-genzai-sim-agi/lib/role-runtime/life-service.js · life-store.js · src/life-gate.js · plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/main-control.js · reconcile.js · src/bridge/wechat/runtime.js · src/bridge/routes/subsystems.js',
    tests: ['scripts/test-role-life.mjs', 'scripts/test-life-service.mjs', 'scripts/test-life-freeze.mjs', 'scripts/test-life-r9.mjs'],
  },
  {
    id: 'inv-rhythm',
    title: '节律：主循环独有自驱心跳；状态心跳零模型；睡眠/安静/预算/冷却不唤醒',
    guard: 'src/role-runtime/rhythm.js · plugins/dsh-genzai-sim-agi/lib/role-runtime/rhythm-service.js · rhythm-store.js',
    tests: ['scripts/test-role-rhythm.mjs', 'scripts/test-main-rhythm.mjs'],
  },
  {
    id: 'inv-chat-wait',
    title: '统一聊天等待：连续 5 分钟静默零模型收尾、不补拜拜；补发提醒 ≤2 次且可撤销；睡眠只排队',
    guard: 'src/conversation/engine.js · store.js · runtime.js · src/bridge/routes/social-v2-wait.js · src/bridge/wake.js · src/bridge/wechat/runtime.js',
    tests: ['scripts/test-conversation-engine.mjs', 'scripts/test-chat-qq-engine.mjs', 'scripts/test-chat-wechat-engine.mjs', 'scripts/test-chat-completion.mjs'],
  },
  {
    id: 'inv-pacing-typing',
    title: '节奏按字数；手机自家 PWA 显示“对方正在输入…”；QQ 不做；微信草稿占位默认关（R30 未显示输入中，主人决定保留设计）',
    guard: 'src/pacing.js · plugins/dsh-genzai-sim-agi/lib/mobile-chat.js · src/bridge/wechat/tool-service.js · wechat-helper/helper/real_adapter.py · src/role-runtime/chat-policy.js',
    tests: ['scripts/test-pacing-typing.mjs', 'scripts/test-wechat-typing-draft.mjs', 'docs/cases/2026-12-19-p74-s9-wechat-typing-draft.md'],
  },
  {
    id: 'inv-group-policy',
    title: '逐群 called|online、主人称呼/暗号、online 批处理、主动开话题默认关；仅主人可改；睡眠/安静/额度/冷却仍拦',
    guard: 'src/role-runtime/chat-policy.js · src/conversation/chat-policy-runtime.js · src/bridge/routes/chat-policies.js · plugins/dsh-genzai-sim-agi/lib/mobile-groups.js',
    tests: ['scripts/test-chat-policies.mjs'],
  },
  {
    id: 'inv-memory-fence',
    title: '记忆围栏：inner/outer/vacuum + 13 行；主循环/主人本人管理员私聊按需；普通私聊 approved-once；群 never 私聊/内心/控制台；真空无例外；手机端=内围特例',
    guard: 'src/role-runtime/memory-policy.js · src/memory-policy.js · src/memory-access-service.js · plugins/dsh-genzai-sim-agi/lib/mobile-memory-access.js',
    tests: ['scripts/test-memory-boundary.mjs', 'scripts/test-memory-access-r4.mjs', 'scripts/test-memory-final-matrix.mjs'],
  },
  {
    id: 'inv-tools',
    title: '工具按角色+场景+已开能力动态给；QQ/微信移除 ask_user_question/todo_write/第三方压缩；CUA 仅 main + 主人租约；注册期/预设/守卫/指纹同源',
    guard: 'src/role-runtime/tool-catalog.js · src/role-runtime/tool-visibility.js · src/tool-scope.js · plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs · qq-tool-restrict.mjs · wechat-tool-restrict.mjs · src/mcp-snowluma-safe.js · src/mcp-wechat-tools.js',
    tests: ['scripts/test-tool-visibility-p74.mjs', 'scripts/test-role-architecture.mjs', 'scripts/test-wechat-tool-scope.mjs'],
  },
  {
    id: 'inv-prompt-context',
    title: '提示词按面按日一次再精简；安全硬边界/审批永不省；常驻面单会话 + DSH 原生提前压缩 + 工具输出裁剪 + 轻量台账；工作仍一任务一会话',
    guard: 'src/role-runtime/prompt-catalog.js · src/prompt-daily.js · src/prompt-compaction.js · src/work-ledger.js',
    tests: ['scripts/test-prompt-daily.mjs', 'scripts/test-prompt-p74.mjs', 'scripts/test-context-p74.mjs'],
  },
  {
    id: 'inv-pages',
    title: '电脑四页首屏状态与常用操作对称展开；手机端只补必要入口（倒计时/立刻唤醒/闹铃/逐群策略/记忆审批/正在输入）；主人权限边界不变',
    guard: 'plugins/dsh-genzai-sim-agi/src-ui/16p-pet.js · 16-security.js · 09-qq.js · 09b-wechat.js · 07-overview.js · 16l-mobile.js · plugins/dsh-genzai-sim-agi/mobile/pages/chat.js',
    tests: ['scripts/test-p74-s8-ui.mjs', 'scripts/test-p74-s8-mobile.mjs', 'plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs'],
  },
  {
    id: 'inv-r30-fixes',
    title: 'R30 后修复：主循环自动 safe steer 与 2 小时软提醒退场 + 等待/真实活动刷新进展时钟；微信看门狗改引擎保护 + 空闲兜底且不 retire；QQ 判忙租约按真实活动续期',
    guard: 'plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/reconcile.js · src/subsystems/config.js · src/bridge/routes/subsystems.js · src/bridge/wechat/runtime.js · src/bridge/turn.js · src/bridge/wake-timers.js',
    tests: ['scripts/test-main-watchdog-r30.mjs', 'scripts/test-turn-watchdog.mjs', 'scripts/test-chat-wechat-engine.mjs', 'scripts/test-wechat-runtime.mjs', 'scripts/test-qq-turn-activity-lease.mjs'],
  },
  {
    id: 'inv-release-guard',
    title: '版本/tag 只在主人明确验收通过后变更（P74 R35 已按主人「通过，收口」升 1.30.0 并打本地 annotated tag v1.30.0）；不 push / 不发布 / 不加远端；安装清单只随最终 HEAD 刷新',
    guard: 'package.json · release/install-manifest.json · scripts/release-manifest.mjs · _work/P74/s10/RESTART.md（验收步骤）',
    tests: ['scripts/test-release-manifest.mjs', 'scripts/test-gate-manifest.mjs', 'scripts/test-role-architecture-delivery.mjs'],
  },
]);

/** 布局里出现的状态/证据路径（生成时核对存在；docs/ROLE-RUNTIME.md 是文档不是测试，不算在“证据”路径核对里）。 */
function evidencePaths() {
  const out = new Set(['src/role-runtime/index.js', 'src/subsystems/catalog.js', 'src/capabilities/catalog.js']);
  for (const list of Object.values(EVENT_EVIDENCE)) list.forEach((p) => out.add(p));
  [MEMORY_CLASS_EVIDENCE, MEMORY_READER_EVIDENCE, TOOL_EVIDENCE, PROMPT_LAYER_EVIDENCE, PROMPT_SURFACE_EVIDENCE, PAGE_EVIDENCE]
    .flat().forEach((p) => out.add(p));
  for (const inv of INVARIANTS) {
    for (const part of inv.guard.split(' · ')) {
      const p = part.replace(/（.*$/, '').trim();
      if (/^(src|plugins|scripts|wechat-helper)\//.test(p)) out.add(p);
    }
    for (const t of inv.tests) if (/^scripts\//.test(t) && !t.includes('test-role-architecture-delivery')) out.add(t);
  }
  return [...out];
}

/** 返回缺失的代码/证据路径（测试与 --check 都会用；任何一条缺失即失败）。 */
export function missingEvidencePaths(root = ROOT) {
  const missing = [];
  for (const rel of evidencePaths()) {
    if (/^scripts\/test-role-architecture-delivery\.mjs$/.test(rel)) continue;
    if (/^docs\//.test(rel)) continue;
    if (!fs.existsSync(path.join(root, rel))) missing.push(rel);
  }
  return missing;
}

/* ────────────────────────────── 注册表 → 纯数据事实 ────────────────────────────── */

export function collectFacts(registry = rr) {
  const surfaces = registry.ROLE_SURFACES.map((s) => ({ ...s }));
  return {
    subsystems: registry.ROLE_SUBSYSTEMS.map((s) => ({ ...s })),
    surfaces,
    events: registry.EVENTS.map((e) => ({
      id: e.id, label: e.label, group: e.group, target: e.target, awake: e.awake, sleeping: e.sleeping,
      status: e.status, promptTag: e.promptTag ?? '', mergedInto: [...(e.mergedInto ?? [])],
      producers: [...(e.producers ?? [])], plannedProducer: e.plannedProducer ?? '', note: e.note ?? '',
    })),
    eventGroups: [...registry.EVENT_GROUPS],
    eventTargetSurfaces: JSON.parse(JSON.stringify(registry.EVENT_TARGET_SURFACES)),
    memoryLayers: [...registry.MEMORY_LAYERS],
    memoryLayerLabels: { ...registry.MEMORY_LAYER_LABELS },
    memoryReaders: registry.MEMORY_READERS.map((r) => ({ ...r })),
    memoryClasses: registry.MEMORY_CLASSES.map((c) => ({
      id: c.id, label: c.label, kind: c.kind, layer: c.layer, rule: c.rule === true, public: c.public === true,
      special: c.special ?? '', defaultVisible: [...(c.defaultVisible ?? [])], planRow: c.planRow ?? 0,
    })),
    readerCategories: [...registry.READER_CATEGORIES],
    accessRoutes: [...registry.ACCESS_ROUTES],
    approvalMatrix: JSON.parse(JSON.stringify(registry.APPROVAL_MATRIX)),
    toolCapabilities: registry.TOOL_CAPABILITIES.map((t) => ({
      ...t, tools: [...t.tools], presentProfiles: [...t.presentProfiles], targetProfiles: [...t.targetProfiles],
      switch: t.switch ?? null,
    })),
    toolProfiles: [...registry.TOOL_PROFILES],
    profileSurfaces: { ...registry.PROFILE_SURFACES },
    toolGeneration: registry.TOOL_SCOPE_GENERATION,
    promptLayers: registry.PROMPT_LAYERS.map((l) => ({ ...l })),
    promptNeverOmit: registry.PROMPT_NEVER_OMIT.map((n) => ({ ...n })),
    promptSurfaces: registry.PROMPT_SURFACES.map((p) => ({ ...p, layers: [...p.layers], boundarySegments: [...p.boundarySegments], turnKinds: [...p.turnKinds] })),
    lifeStates: [...registry.LIFE_STATES],
    lifeWakeSources: [...registry.LIFE_WAKE_SOURCES],
    alarmKinds: [...registry.ALARM_KINDS],
    alarmStatuses: [...registry.ALARM_STATUSES],
    alarmLimits: { ...registry.ALARM_LIMITS },
    rhythmBeats: [...registry.RHYTHM_BEATS],
    rhythmModelBeats: [...registry.RHYTHM_MODEL_BEATS],
    rhythmActions: [...registry.RHYTHM_ACTIONS],
    chatPolicyModes: [...registry.CHAT_POLICY_MODES],
    chatEngineStates: [...CHAT_ENGINE_STATES],
  };
}

export const REGISTRY_FACTS = collectFacts(rr);

/* ────────────────────────────── 关系表 ────────────────────────────── */

const cell = (value) => String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
const code = (id) => '`' + id + '`';
const row = (cells) => '| ' + cells.map(cell).join(' | ') + ' |';
const bullets = (list) => list.map((x) => `- ${x}`).join('\n');

function stateRows(facts) {
  const L = facts.alarmLimits || {};
  return [
    {
      id: 'life.json',
      owner: 'life-store.js / life-service.js（唯一写；读经 normalizeLife，缺失/损坏 → awake）',
      fields: `state ∈ {${facts.lifeStates.join(' | ')}}；alarms[] kind ∈ {${facts.alarmKinds.join(' | ')}}；alarm status ∈ {${facts.alarmStatuses.join(' | ')}}；wake sources ∈ {${facts.lifeWakeSources.join(' | ')}}；上限 maxAlarms=${L.maxAlarms}、labelChars=${L.labelChars}；since/sleepStartedAt/awakeReason/lastWake/alarms[]/lastAlarmFiredAt`,
      relation: '主人/角色设闹铃 → 到点 fireDueAlarms → life awake → wakeMain（wait 活跃 poke alarm；否则同会话 sessions.prompt）；sleep 意图 → 当前回合收束、会话保留',
      gate: `睡眠仅 ${facts.lifeWakeSources.includes('alarm') ? 'alarm.due / owner.wake-now' : '两类合法来源'} 可唤醒；错过多天只按最近一次补醒一次；已醒只消耗不叫醒；无闹铃可无限睡；写前备份 <角色>/backups/life/ + 同目录临时文件 + rename + 审计；真实数据迁移只在启动时幂等执行`,
      evidence: 'scripts/test-role-life.mjs · scripts/test-life-service.mjs · scripts/test-life-freeze.mjs · scripts/test-life-r9.mjs',
    },
    {
      id: 'rhythm.json',
      owner: 'rhythm-store.js / rhythm-service.js（<角色>/subsystems/rhythm.json；由 life 同一个 2s tick 驱动）',
      fields: `beats ∈ {${facts.rhythmBeats.join(' | ')}}；model beats ∈ {${facts.rhythmModelBeats.join(' | ')}}；actions ∈ {${facts.rhythmActions.join(' | ')}}；lastStateAt/lastBeatAt/stateBeatCount/lastRealEventAt/各层 adjusted*At`,
      relation: 'planRhythm → only self|active 先持久化 changedState 再 wakeMain(rhythm-self|rhythm-active) → wait 返回 rhythm 帧 / 同会话 tick prompt',
      gate: '仅 surface=main；life sleeping / enabled=false / 预算未知或不>阈值 / 安静时段 / 真实事件冷却 / 时钟回拨·异常未来锚点 / 未到点 → action none 不唤醒；状态心跳零模型；同一时刻最多一个模型节拍',
      evidence: 'scripts/test-role-rhythm.mjs · scripts/test-main-rhythm.mjs',
    },
    {
      id: 'conversation-engine.json',
      owner: 'src/conversation/store.js（<角色>/subsystems/conversation-engine.json；原子写；损坏改名留证回退空状态）',
      fields: `state ∈ {${facts.chatEngineStates.join(' | ')}}；anchorAt/activeLeaseUntil/pendingFollowUp/queue/seenEventIds；静默默认 5 分钟、补发 ≤2（DEFAULT_SILENCE_MS / MAX_FOLLOW_UPS）`,
      relation: '入站 → anchor 重置静默、对方新消息清零补发；等待工具 beginWait / 补发 setFollowUp → 定时到点返回 followUpDue 或唤醒同会话；静默到期 → onSilenceExpired → cancelTurn（零模型、不补拜拜）',
      gate: 'evaluate 静默优先；睡眠只排队；关闭/睡眠/取消撤销补发；对方拒绝/结束不再追发；eventId 幂等；重启不重复不漏；QQ/微信/手机适配器只做接入不改状态机',
      evidence: 'scripts/test-conversation-engine.mjs · scripts/test-chat-qq-engine.mjs · scripts/test-chat-wechat-engine.mjs · scripts/test-chat-completion.mjs',
    },
    {
      id: 'chat-policy-state-*.json',
      owner: 'src/conversation/chat-policy-runtime.js（按平台 subsystems/chat-policy-state-<qq|wechat|mobile>.json）',
      fields: '在线待批计数/onlineBatch 窗口、冷却、每日计数（按角色时区本地日）、proactive pendingEventId/firedIds、最近判定',
      relation: 'policy 入站/定时拍 → applyPolicyMessage / evaluatePolicyTick / evaluateProactive → onWake 受理则提交状态；失败回滚不扣额度',
      gate: '睡眠/安静时段/冷却/每日额度/忙/已有等待 lease → 不重复唤醒，pending 持久保留待 tick 补一次；同 eventId 重启续投不重复计次；重启前未确认的候选沿用同 eventId',
      evidence: 'scripts/test-chat-policies.mjs',
    },
    {
      id: 'chat-policies.json',
      owner: 'src/conversation/chat-policy-runtime.js（<角色>/subsystems/chat-policies.json；写前备份 backups/chat-policies/ 保留 10 份；损坏读安全默认）',
      fields: `每群 mode ∈ {${facts.chatPolicyModes.join(' | ')}}（默认 called）；aliases/codewords（主人设）；online{windowMs,afterMessages,cooldownMs,dailyMax}；proactive{enabled:false,windows[],dailyMax,cooldownMs}；enabled/updatedAt/updatedBy`,
      relation: '主人控制面 GET/POST /api/chat-policies 或手机加密信封 group.policy-* → 唯一写；角色/运行时只读注入提示与本轮判定',
      gate: '仅主人可改（console-token；x-agent-token 403 CONSOLE_ONLY）；角色 token 不可写；严格校验（空/过短/重复/重叠时段/越界/未知字段拒绝）；启用主动必须有时段；旧配置仅只读迁移提案',
      evidence: 'scripts/test-chat-policies.mjs',
    },
    {
      id: 'prompt-injection.json',
      owner: 'src/prompt-daily.js（<角色>/subsystems/prompt-injection.json；原子写/跨进程锁/写前备份）',
      fields: `四层 ∈ {${facts.promptLayers.map((l) => l.id).join(' | ')}}；按 角色 × 常驻面（main/qq/wechat/bili/paint）× 本地自然日；记录 day/hash/sessionId/deliveredAt`,
      relation: '面当天首次启动 → 完整手册并记账；同日续接/新建 DSH 会话 → 精简开场；跨午夜同一会话次日第一次重启算新一天；睡眠不进入账本',
      gate: 'promptDaily.enabled=false 可回退；safety:true 段固定 both 不受 stage/event 过滤；安全硬边界/审批/边界段永不省；账本只存元数据不存正文',
      evidence: 'scripts/test-prompt-daily.mjs · scripts/test-prompt-p74.mjs · scripts/test-context-p74.mjs',
    },
    {
      id: 'work-ledger.json',
      owner: 'src/work-ledger.js（<角色>/subsystems/work-ledger.json；备份 + 原子写）',
      fields: 'checkpoint 条目：op/kind/text/id/key；20 条上限 / 单条 200 字 / 注入 ≤600 字；done 保留不注入',
      relation: 'home_subsystem(action="checkpoint") → 主循环 bootstrap/tick/resume、QQ/微信唤醒、手机回复注入精简【工作台账】；QQ/微信按会话 key + shared 隔离',
      gate: '不是第二套记忆/情绪；群不见私聊/main；去重；跨日/重启/压缩保留；摘要只是背景，压缩前关键约定先写台账',
      evidence: 'scripts/test-context-p74.mjs',
    },
    {
      id: 'DSH-sessions',
      owner: 'DSH 会话族（sessions）、compaction-basic 预设配置（src/prompt-compaction.js 计算/校验）',
      fields: '常驻面单会话（main/qq/wechat/bili/paint）；工作一任务一会话；compaction thresholdRatio 0.62 / headroomTokens 32768 / retainRatio 0.12 / maxTokens 8192 / auto true；工具输出裁剪 50000/45000/2000',
      relation: '会话事件/回合结束 → DSH 在阈值提前压缩 → 近期原文保留 + 旧历史摘要；压缩前关键待办写 work-ledger；只有手动/模型或工具代际/角色切换/压缩失败/会话损坏才换新会话并带精简交接',
      gate: '不再固定 30/35 万强制交接（singleSession 默认 true；旧值 300000/350000 保留但不触发）；工作固定 first 无 spine-continue；硬上限仍为最后边界；压缩算法不重造（DSH 原生）',
      evidence: 'scripts/test-context-p74.mjs · scripts/test-prompt-p74.mjs · scripts/test-role-architecture.mjs',
    },
    {
      id: 'mainWakeQueue',
      owner: 'src/subsystems/main-wake-queue.js（state.mainWakeQueue；wakeMain/deliverPendingWake 入队）',
      fields: '上限 50；同 reason+detail 60 秒合并计数；醒来 replayMainWakeQueue 逐条（每次 1 条、≤8）按入队顺序重放',
      relation: '睡眠时 wakeMain/deliverPendingWake → 入 durable queue；life 醒来 onWake → supervisor.replayMainWakeQueue；忙/又睡则放回队首',
      gate: '睡眠期间不投 prompt/不入槽；rhythm 与旧退役理由不堆积；console-inbox/mailbox/inbox/commands/微信 unread/outbox 等原有队列不动、不双发',
      evidence: 'scripts/test-life-freeze.mjs · scripts/test-life-service.mjs · scripts/test-main-wait-events.mjs',
    },
    {
      id: 'wechat.send.typingDraft',
      owner: 'src/bridge/wechat/tool-service.js → wechat-helper/helper/{contract.py,real_adapter.py}（配置 wechat.send.typingDraft，默认 enabled=false）',
      fields: 'enabled:false（默认；只认真布尔 true）；minHoldMs 800 / maxHoldMs 15000；仅本批 batchIndex=0 首条纯文字无引用；holdMs 复用首条延迟、不叠加',
      relation: '首条纯文字 → helper 把真实待发正文放入输入框（草稿占位）→ 逐字回读守护 holdMs → 到点终检 → 只回车一次 → 库回读确认；失败路径：改字/切前台/切会话/已有草稿/读回不一致 → interrupted 零回车、不回落普通发送；输入前能力不足/确认未放入→回退普通发送一次',
      gate: '默认关；QQ 不做“正在输入”；R30 真机 4 次 placed→submitted ok，但主号窗口未显示“对方正在输入…”，主人判定微信侧限制并保留设计（不声称显示）；R30 接管变体只离线验证；回车后 UNKNOWN 不重投/不二次回车',
      evidence: 'scripts/test-wechat-typing-draft.mjs · docs/cases/2026-12-19-p74-s9-wechat-typing-draft.md',
    },
  ];
}

function memoryClassGate(c) {
  if (c.rule) return '始终带（所有读者 always）；不算记忆、不占记忆层';
  if (c.layer === 'vacuum') return '任何读者 never；不可经按需/批准取得；读侧再过滤';
  if (c.id === 'outer.other-external-chats') return '普通会话=真空；主循环/主人本人管理员私聊按需；普通私聊 approved-once；群 never';
  if (c.id === 'outer.public') return '所有已知读者 on-demand；不自动灌；默认注入不含公开外围';
  if (c.id === 'outer.work-progress') return '只本人 surface 默认可读；主循环/管理员按需摘要；聊天面不自动灌/不直读';
  if (c.id === 'inner.mobile-room') return '内围特例：手机私聊/手机群与主循环共享；外部 QQ/微信普通会话不可见；不是第八子系统';
  if (c.id === 'session.external-private') return '只当前普通私聊 key；别的私聊/群不可见；主循环/管理员按需；普通私聊跨会话 approved-once；群永远拿不到任何私聊';
  if (c.id === 'session.external-group') return '只当前普通群 key 的公开消息/称呼/小抄；私聊/别的群/内心/控制台不可见；外部群套外部隔离；手机群是内围特例';
  if (c.id === 'inner.main-console-control') return '主循环默认；主人本人管理员私聊按需；普通会话 approved-once；群 never；子系统不读聊天内围';
  return '主循环/电脑控制台/手机房间默认；主人本人管理员私聊按需；普通私聊 approved-once；群 never';
}

function readerRelation(category) {
  return {
    main: '主循环：默认内围 + always 规则；全部非真空可按需直查；默认注入只本会话内围',
    ownerAdmin: '主人本人（管理员私聊/控制台/手机房间）：按需直查全部非真空；默认注入仍只本会话；其他 admin 账号按普通人',
    ordinaryPrivate: '普通 QQ/微信私聊：默认只本会话内围 + 规则；outer.public 按需；其它跨会话须 submit → 主人批准 → 一次性只读（24h、单次、绑定 requesterKey）',
    ordinaryGroup: '普通 QQ/微信群：只本群公开 + outer.public 按需；群 never 任何私聊/内心/控制台；group 记录默认只本群',
    subsystem: '工作/B站/画画/桌宠：只读自己 surface 的 outer.work-progress + outer.public；不读聊天内围/内心；不自动灌',
  }[category] || '（未知类别）';
}

function toolEvidence(t) {
  const list = [...TOOL_EVIDENCE];
  if (t.surface === 'wechat') list.push('scripts/test-wechat-tool-scope.mjs');
  if (t.id === 'context.third-party' || t.id === 'model.ask-user' || t.id === 'model.todo' || t.status !== 'active') list.push('scripts/test-role-architecture.mjs');
  return [...new Set(list)].join(' · ');
}

function fmtList(list) { return list && list.length ? list.map((x) => code(x)).join('、') : '—'; }

/** 解析关系表：返回 { sectionKey: [第一列 id...] }；小节标题形如 `### events · 事件类（48 项）`。 */
export function parseRelationTables(markdown) {
  const out = {};
  const sections = String(markdown).split(/\n### /).slice(1);
  for (const section of sections) {
    const header = section.split('\n', 1)[0];
    const key = header.split(' · ')[0].trim();
    const rows = [];
    for (const line of section.split('\n')) {
      const m = /^\|\s*`([^`]+)`\s*\|/.exec(line);
      if (m) rows.push(m[1]);
    }
    out[key] = rows;
  }
  return out;
}

export function expectedTableIds(facts) {
  return {
    events: facts.events.map((e) => e.id),
    'memory-classes': facts.memoryClasses.map((c) => c.id),
    'memory-readers': facts.memoryReaders.map((r) => r.id),
    tools: facts.toolCapabilities.map((t) => t.id),
    'prompt-layers': facts.promptLayers.map((l) => l.id),
    'prompt-surfaces': facts.promptSurfaces.map((p) => p.id),
    pages: facts.surfaces.map((s) => s.id),
    state: [...STATE_IDS],
    invariants: INVARIANTS.map((i) => i.id),
  };
}

/** 图（Mermaid / 布局文本）必须包含的注册表 id（按类别）。 */
export function expectedCoverageIds(facts) {
  return {
    events: facts.events.map((e) => e.id),
    memory: [...facts.memoryClasses.map((c) => c.id), ...facts.memoryReaders.map((r) => r.id), ...facts.memoryLayers],
    tools: facts.toolCapabilities.map((t) => t.id),
    prompts: [...facts.promptLayers.map((l) => l.id), ...facts.promptSurfaces.map((p) => p.id), ...facts.promptNeverOmit.map((n) => n.id)],
    pages: facts.surfaces.map((s) => s.id),
    state: [...STATE_IDS],
  };
}

export function buildRelations(facts) {
  const lines = [];
  lines.push('# P74 角色运行层关系表（ROLE-RUNTIME-RELATIONS）');
  lines.push('');
  lines.push('> **生成物，请勿手改。** 生成：`node scripts/gen-role-architecture.mjs`；只校验：`node scripts/gen-role-architecture.mjs --check`；自动检查：`node scripts/test-role-architecture-delivery.mjs`。');
  lines.push('> 输入：`src/role-runtime/*` 注册表（事件 / 记忆 / 工具 / 提示词 / 面与页面）+ `src/subsystems/catalog.js` + `src/capabilities/catalog.js`；证据路径登记在生成器内，生成时核对存在。');
  lines.push('> 图：[Mermaid 源](architecture/P74-role-runtime.mmd) · [SVG](architecture/P74-role-runtime.svg) · [PNG](architecture/P74-role-runtime.png)；契约与说明：[ROLE-RUNTIME.md](ROLE-RUNTIME.md) §11/§14；会变的版本/门禁数见 [PROJECT-STATE.md](PROJECT-STATE.md)。');
  lines.push('> 列口径：`源 → 目标`、`关系`、`生产者/消费者`、`门控/不变量`、`对应测试/证据`。注册表条目一字不改地作为每行第一列 id；新增/删除注册表条目后未重新生成，`test-role-architecture-delivery` 会因“表缺行/多行/图缺 id”而失败。');
  lines.push('');
  lines.push('## 0. 六类关系总览');
  lines.push('');
  lines.push('| 类别 | 注册表真源（单一来源） | 条目数 | 主要消费者 / 执行落点 | 自动检查（证据） |');
  lines.push('| --- | --- | --- | --- | --- |');
  lines.push(row(['事件 `events`', '`src/role-runtime/event-catalog.js`（EVENTS / WAKE_REASON_EVENT_IDS / WAIT_EVENT_EVENT_IDS）', String(facts.events.length), '宿主 supervisor（wakeMain / deliverPendingWake / mainWakeQueue）、`waitForMainEvent`、三端聊天适配器、life-service 闹铃', '`scripts/test-role-architecture.mjs` · `scripts/test-main-wait-events.mjs` · `scripts/test-life-freeze.mjs`']));
  lines.push(row(['记忆 `memory-classes` / `memory-readers`', '`src/role-runtime/memory-policy.js`（MEMORY_CLASSES / MEMORY_READERS / APPROVAL_MATRIX）', `${facts.memoryClasses.length} 行 + ${facts.memoryReaders.length} 读者`, '`src/memory-policy.js` 运行时门面 → 提示词注入、`home_memory_deep`、`home_memory_access`、小抄/技巧/归档/审批快照', '`scripts/test-memory-boundary.mjs` · `scripts/test-memory-access-r4.mjs` · `scripts/test-memory-final-matrix.mjs`']));
  lines.push(row(['工具 `tools`', '`src/role-runtime/tool-catalog.js`（TOOL_CAPABILITIES / PROFILE_SURFACES / TOOL_SCOPE_GENERATION）', String(facts.toolCapabilities.length), '`src/tool-scope.js` → MCP 注册期 / 预设 / 执行期守卫 / 预设指纹；`src/role-runtime/tool-visibility.js`', '`scripts/test-tool-visibility-p74.mjs` · `scripts/test-role-architecture.mjs` · `scripts/test-wechat-tool-scope.mjs`']));
  lines.push(row(['提示词 `prompt-layers` / `prompt-surfaces`', '`src/role-runtime/prompt-catalog.js`（PROMPT_LAYERS / PROMPT_SURFACES / PROMPT_NEVER_OMIT）', `${facts.promptLayers.length} 层 + ${facts.promptSurfaces.length} 面`, '`src/prompt-daily.js` 账本、`src/prompt-compaction.js` 提前压缩、`src/work-ledger.js` 台账、各面 runtime prompt builder', '`scripts/test-prompt-daily.mjs` · `scripts/test-prompt-p74.mjs` · `scripts/test-context-p74.mjs`']));
  lines.push(row(['页面 `pages`', '`src/role-runtime/catalog.js`（ROLE_SURFACES 的 page/statusSource/controlSource；能力页来自 `src/capabilities/catalog.js`）', String(facts.surfaces.length), '电脑控制台（`plugins/dsh-genzai-sim-agi/src-ui/*`）与手机 PWA（`mobile/`）；主人权限走 console-token / 配对设备', '`scripts/test-p74-s8-ui.mjs` · `scripts/test-p74-s8-mobile.mjs` · `plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs`']));
  lines.push(row(['状态 `state`', '本表 §state（生成器内 STATE_IDS + 各注册表枚举：LIFE_STATES / ALARM_KINDS / RHYTHM_BEATS / CHAT_POLICY_MODES / 引擎状态）', String(STATE_IDS.length), '宿主/桥接唯一写服务（life-store、rhythm-store、conversation store、chat-policy-runtime、prompt-daily、work-ledger）', '`scripts/test-role-life.mjs` · `scripts/test-main-rhythm.mjs` · `scripts/test-conversation-engine.mjs` · `scripts/test-chat-policies.mjs` · `scripts/test-prompt-daily.mjs` · `scripts/test-context-p74.mjs`']));
  lines.push('');
  lines.push('## 1. 事件类（events · 48 项的注册表真源：event-catalog.js）');
  lines.push('');
  lines.push('> 关系读法：`awake=wake` 唤起目标回合、`observe` 只记账、`none` 不唤醒；`sleeping=wake` 仅两类（`owner.wake-now` / `alarm.due`），`queue` 只入队，`observe` 只记，`drop` 不投；`merge`/`retire` 的目标策略一律不唤醒。每行“对应测试/证据”是该事件分组在仓库内的回归测试（生成时核对存在）。');
  lines.push('');
  lines.push('### events · 事件类');
  lines.push('');
  lines.push('| id | 源（生产者，注册表 producers） | 目标（消费者 / 消费者面） | 关系（label · 清醒/睡眠 · 状态） | 门控 / 不变量 | 对应测试 / 证据 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const e of facts.events) {
    const surfaces = facts.eventTargetSurfaces[e.target] || [];
    const gates = [];
    if (e.status === 'merge') gates.push(`已并入 ${e.mergedInto.map((m) => '`' + m + '`').join('、') || '—'}；不再作为唤醒源`);
    else if (e.status === 'retire') gates.push('已退役：不得再作为唤醒源（目标策略必须不唤醒）');
    else {
      gates.push(`清醒=${e.awake}；睡眠=${e.sleeping}`);
  if (e.sleeping === 'wake') gates.push('睡眠唯一两类唤醒之一（仅主人立刻唤醒 / ta 的闹铃）');
      else if (e.sleeping === 'queue') gates.push('睡眠只入队，醒后投递，不丢不重');
      else if (e.sleeping === 'drop') gates.push('睡眠不投不唤醒');
      else gates.push('睡眠只记状态');
    }
    if (e.promptTag) gates.push(`promptTag=${e.promptTag}`);
    if (e.note) gates.push(e.note);
    lines.push(row([
      code(e.id),
      e.producers.map((p) => '`' + p + '`').join('<br>') || (e.plannedProducer ? '`' + e.plannedProducer + '`（planned）' : '—'),
      '`' + e.target + '`' + (surfaces.length ? `（消费者面：${surfaces.map((s) => '`' + s + '`').join('、')}）` : '（不归属模型面）'),
      `${e.label} · awake=${e.awake} / sleeping=${e.sleeping} / status=${e.status}`,
      gates.join('；'),
      (EVENT_EVIDENCE[e.group] || []).map((p) => '`' + p + '`').join(' · ') || '—',
    ]));
  }
  lines.push('');
  lines.push('> 睡眠唤醒白名单（注册表 `EVENT_SLEEP_WAKE_IDS`）：`owner.wake-now`、`alarm.due`；`wait.lease` 是等待租约回执（active 但 awake=none，不是事件源）；`legacy` 组 12 项全部 merge/retire。');
  lines.push('');
  lines.push('## 2. 记忆类（memory · 三层 + 13 行 + 读者 + 审批矩阵）');
  lines.push('');
  lines.push(`层枚举：${facts.memoryLayers.map((l) => '`' + l + '`（' + facts.memoryLayerLabels[l] + '）').join('、')}；读者类别：${facts.readerCategories.map((c) => '`' + c + '`').join('、')}；访问路径枚举：${facts.accessRoutes.map((r) => '`' + r + '`').join('、')}。`);
  lines.push('');
  lines.push('### memory-classes · 记忆分类（13 行）');
  lines.push('');
  lines.push('| id | 层 / 定级 | 内容（label） | 默认注入读者 | 访问关系：读者类别 × 访问路径（取自 APPROVAL_MATRIX） | 门控 / 不变量 | 对应测试 / 证据 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const c of facts.memoryClasses) {
    const routes = facts.readerCategories.map((cat) => `${cat}=${facts.approvalMatrix[cat]?.[c.id] ?? '?'}`).join(' · ');
    lines.push(row([
      code(c.id),
      c.rule ? '常驻规则（layer=null, rule=true）' : `${facts.memoryLayerLabels[c.layer] || c.layer}（layer=${c.layer}）${c.special ? `；特例=${c.special}` : ''}`,
      c.label,
      c.defaultVisible.length ? c.defaultVisible.map((r) => '`' + r + '`').join('、') : '（不默认注入）',
      routes,
      memoryClassGate(c),
      MEMORY_CLASS_EVIDENCE.map((p) => '`' + p + '`').join(' · '),
    ]));
  }
  lines.push('');
  lines.push('### memory-readers · 记忆读者（13 个）');
  lines.push('');
  lines.push('| id | 读者（label · category） | kind / channel | 身份 | 关系（源 → 该读者；能读什么） | 门控 / 不变量 | 对应测试 / 证据 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const r of facts.memoryReaders) {
    const identity = `${r.owner ? '主人本人' : r.admin ? '管理员' : '普通读者'} · ${r.internal ? '内部' : '外部通道'}`;
    lines.push(row([
      code(r.id),
      `${r.label} · ${r.category}`,
      `${r.kind}${r.channel ? ' · ' + r.channel : ''}`,
      identity,
      readerRelation(r.category),
      r.category === 'main' ? '全部非真空 on-demand；真空三类永远 never；默认注入只 always/default' :
        r.category === 'ownerAdmin' ? (r.owner ? '仅主人本人：非真空 on-demand；真空 never；默认仍本会话' : '非主人管理员按普通人处理') :
          r.category === 'ordinaryPrivate' ? '只本会话内围 + 规则 + outer.public 按需；跨会话 approved-once；真空 never' :
            r.category === 'ordinaryGroup' ? '只本群公开 + outer.public 按需；任何私聊 never；群 never 内心/控制台/别的群' :
              '只本人 surface 的 outer.work-progress + outer.public；聊天内围 never',
      MEMORY_READER_EVIDENCE.map((p) => '`' + p + '`').join(' · '),
    ]));
  }
  lines.push('');
  lines.push('> 真空读侧兜底：`src/memory-policy.js` 的 `hasVacuumSecret` / `stripVacuumSecrets` 对响应 JSON 与提示词注入同样过滤；旧磁盘里历史写入的秘密正文只做读侧过滤、不改写不删除（归主人决定）。');
  lines.push('');
  lines.push('## 3. 工具类（tools · 能力目录 + 工具面）');
  lines.push('');
  lines.push(`工具代际（注册表）：TOOL_SCOPE_GENERATION=${facts.toolGeneration}；profiles=${facts.toolProfiles.map((p) => '`' + p + '`').join('、')}。\`tools\` 列只写能力目录登记的工具名（省略 \`mcp__genzai__\` 前缀）；现/目标 profile 取自注册表 presentProfiles/targetProfiles。`);
  lines.push('');
  lines.push('### tools · 工具能力与可见面');
  lines.push('');
  lines.push('| id | 能力（label · 所属面） | 关系：能力 → 工具（消费者：注册期 / schema / 执行期守卫） | 可见 profile（现 → 目标） | 门控 / 不变量 | 对应测试 / 证据 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const t of facts.toolCapabilities) {
    const gate = [];
    if (t.planned) gate.push('planned（尚未接线）');
    gate.push(`status=${t.status}`);
    gate.push(t.switch ? `开关=${t.switch}` : '无独立开关（按 profile/status）');
    if (t.note) gate.push(t.note);
    if (t.status === 'legacy') gate.push('兼容保留 schema/guard，默认提示词不再要求');
    if (t.status === 'retire') gate.push('退役：注册期/守卫都不再下发');
    const names = t.tools.length ? t.tools.map((x) => x.replace('mcp__genzai__', '')).join('、') : '（独立 MCP `mcp__paint__*` 由 src/mcp-paint-server.js 注册）';
    lines.push(row([
      code(t.id),
      `${t.label} · ${t.surface || '共享（跨面）'}`,
      `${t.tools.length} 个：${names}`,
      `现：${t.presentProfiles.map((p) => '`' + p + '`').join('、') || '（无）'}<br>目标：${t.targetProfiles.map((p) => '`' + p + '`').join('、') || '（无）'}`,
      gate.join('；'),
      toolEvidence(t),
    ]));
  }
  lines.push('');
  lines.push('> 开关/守卫同源：`tool-visibility.js#capabilityAllows/effectiveToolAllowed/visibleToolNames` 由 `src/tool-scope.js`、MCP 注册期（`mcp-snowluma-safe.js` toolInScope、`mcp-wechat-tools.js`）、执行期守卫（`genzai/qq/wechat-tool-restrict.mjs`）与预设指纹共用；服务端拒绝保留，不只靠隐藏 schema。');
  lines.push('');
  lines.push('## 4. 提示词类（prompt · 四层 + 七面 + 永不省）');
  lines.push('');
  lines.push('### prompt-layers · 注入层级（4 层）');
  lines.push('');
  lines.push('| id | 层级（label） | 何时（when） | 作用域（scope） | 关系 / 投什么（note） | 门控 / 不变量 | 对应测试 / 证据 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const l of facts.promptLayers) {
    lines.push(row([
      code(l.id), l.label, l.when, l.scope, l.note,
      l.id === 'daily-manual' ? '每面每日只投一次；账本记录日期/哈希/会话；睡眠不投；跨午夜重算' :
        l.id === 'session-opening' ? '同日新建 DSH 会话/新面接续只给精简；安全硬边界/审批/边界段仍带' :
          l.id === 'turn' ? '本轮动态内容；会话内 first/continue 仍用于布局（turnKinds）' :
            '指针/地址/技巧/小抄/home_prompt(read)；不自动占上下文',
      PROMPT_LAYER_EVIDENCE.map((p) => '`' + p + '`').join(' · '),
    ]));
  }
  lines.push('');
  lines.push(`永不省的硬段（PROMPT_NEVER_OMIT，${facts.promptNeverOmit.length} 项）：${facts.promptNeverOmit.map((n) => '`' + n.id + '`（' + n.label + '）').join('；')}。`);
  lines.push('');
  lines.push(`### prompt-surfaces · 提示词面（${facts.promptSurfaces.length} 面）`);
  lines.push('');
  lines.push('| id | 面（label） | 关系：面 → 四层 | 上下文策略（contextPolicy） | 边界段（boundarySegments，在默认布局里） | 门控 / 不变量 | 对应测试 / 证据 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const p of facts.promptSurfaces) {
    lines.push(row([
      code(p.id), p.label,
      `层：${p.layers.map((x) => '`' + x + '`').join('、')}；perDayManual=${p.perDayManual}；sameDaySessionOpening=${p.sameDaySessionOpening}；turnKinds=${p.turnKinds.join(',')}`,
      p.contextPolicy,
      p.boundarySegments.map((x) => '`' + x + '`').join('、'),
      p.id === 'work' ? '一任务一会话、固定 first、无 spine-continue；审批/安全硬段不省' : '常驻面单会话持续；提前压缩 + 工具输出裁剪 + 轻量台账；不固定 30/35 万强制交接',
      PROMPT_SURFACE_EVIDENCE.map((x) => '`' + x + '`').join(' · '),
    ]));
  }
  lines.push('');
  lines.push('> 上下文/压缩/台账（S7）：`src/prompt-compaction.js` 给 5 个常驻预设的 DSH 原生 `compaction-basic` 计算/校验阈值（见 §state `DSH-sessions`）；`src/work-ledger.js` 轻量台账；这些是执行层，不新增提示词层。');
  lines.push('');
  lines.push('## 5. 页面类（pages · 面/能力页/手机房间 → 页面与状态/控制源）');
  lines.push('');
  lines.push('### pages · 页面归属与主人权限');
  lines.push('');
  lines.push('| id | 种类（kind） | 源 → 目标：页面入口（电脑端 / 手机端） | 状态源（statusSource） | 控制源（controlSource） | 关系 / 门控 / 不变量 | 对应测试 / 证据 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const s of facts.surfaces) {
    const pageText = s.kind === 'special-inner'
      ? `PWA：\`${s.page}\`<br>电脑端：\`${s.desktopPage}\``
      : '`' + s.page + '`' + (s.capabilityPageId ? `（能力页通用渲染器，capabilityPageId=\`${s.capabilityPageId}\`）` : '');
    const relation = s.kind === 'subsystem'
      ? `子系统面 \`${s.id}\` 的电脑页；lifeGated=${s.lifeGated}（页面是主人控制面不受总闸拦，模型行动受 life 总闸）；mainOwned=${s.mainOwned}；sessionFamily=${s.sessionFamily}；memoryRole=${s.memoryRole}`
      : s.kind === 'capability'
        ? `能力页：不是子系统、无独立会话/生命/提示词面；ownerControlOnly=${s.ownerControlOnly}；角色经工具调用仍走工具守卫与生命层`
        : `第二窗口/内围特例：sessionFamily=${s.sessionFamily}；memoryRole=${s.memoryRole}；lifeGated=${s.lifeGated}；不是第八个子系统；只允许主人设备 + 角色接入（公网 403）`;
    lines.push(row([
      code(s.id), s.kind, pageText, '`' + s.statusSource + '`', '`' + s.controlSource + '`', relation,
      PAGE_EVIDENCE.map((p) => '`' + p + '`').join(' · '),
    ]));
  }
  lines.push('');
  lines.push('> S8 重做的四个电脑页（桌宠 `16p-pet.js`、安全与隐私 `16-security.js`、QQ `09-qq.js`、微信 `09b-wechat.js`）与开关页 `07-overview.js` / 记忆页 / 手机电脑页 `16l-mobile.js` / 手机 PWA 的必要入口由 `test-p74-s8-ui`、`test-p74-s8-mobile` 与夹具截图（`_work/P74/s8/shots/`，项目外）覆盖；本表的页面 id 仍只认 `ROLE_SURFACES` 注册表。');
  lines.push('');
  lines.push('## 6. 状态类（state · 文件/进程内状态、唯一写者与门控）');
  lines.push('');
  lines.push('### state · 状态与持久化');
  lines.push('');
  lines.push('| id | 持有者 / 唯一写者 | 值守字段 / 枚举（取自注册表） | 源 → 目标：事件/动作如何推进 | 门控 / 不变量 | 对应测试 / 证据 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const s of stateRows(facts)) {
    lines.push(row([code(s.id), s.owner, s.fields, s.relation, s.gate, s.evidence.split(' · ').map((p) => '`' + p + '`').join(' · ')]));
  }
  lines.push('');
  lines.push('## 7. 横切铁律 → 守门代码 → 自动检查（谁负责什么、哪条铁律由哪段代码守）');
  lines.push('');
  lines.push('### invariants · 横切铁律与守门');
  lines.push('');
  lines.push('| id | 铁律 / 不变量 | 守门代码（源 → 目标 / 唯一写者） | 对应测试 / 证据 |');
  lines.push('| --- | --- | --- | --- |');
  for (const inv of INVARIANTS) {
    lines.push(row([code(inv.id), inv.title, inv.guard.split(' · ').map((p) => '`' + p + '`').join('<br>'), inv.tests.map((p) => '`' + p + '`').join(' · ')]));
  }
  lines.push('');
  lines.push('## 8. 维护规则');
  lines.push('');
  lines.push('1. 新增/删除事件、记忆分类或读者、工具能力、提示词层或面、页面（`ROLE_SURFACES`）、状态：先改唯一注册表（`src/role-runtime/*` 或 `src/subsystems/catalog.js`/`src/capabilities/catalog.js`），再跑 `node scripts/gen-role-architecture.mjs` 重新生成本表与四处交付；');
  lines.push('2. 新增状态类：改本生成器的 `STATE_IDS` 与 `stateRows()`，并补对应证据；新增铁律：改 `INVARIANTS`（守门代码与测试路径在生成时核对存在）；');
  lines.push('3. `node scripts/test-role-architecture-delivery.mjs` 会证明：任一注册表条目在 Mermaid/关系表/图布局中漏登记 → 失败；表多出注册表外条目/重复 → 失败；SVG/PNG 缺失/损坏/宽度 <1600/尺寸不一致 → 失败；重复生成不是逐字节一致 → 失败；');
  lines.push('4. 本表与图不写版本号/门禁条数/会变的行数；这些只在 `docs/PROJECT-STATE.md`。');
  lines.push('');
  return lines.join('\n');
}

/* ────────────────────────────── 架构图：节点与布局 ────────────────────────────── */

function eventsByGroup(facts) {
  const map = new Map();
  for (const g of facts.eventGroups) map.set(g, []);
  for (const e of facts.events) {
    if (!map.has(e.group)) map.set(e.group, []);
    map.get(e.group).push(e);
  }
  return map;
}

/** 节点内容（标题 + 行）；全部从 facts 派生或登记注册表 id，供 Mermaid / SVG / PNG 共用。 */
export function nodeSpecs(facts) {
  const specs = {};
  const evGroups = eventsByGroup(facts);
  const readerIds = facts.memoryReaders.map((r) => r.id).join(' / ');
  const layerIds = facts.memoryLayers.join(' / ');
  const classIds = facts.memoryClasses.map((c) => c.id).join(' / ');

  specs.ctl_desktop = { tone: 'owner', title: '电脑控制台 · DSH 左侧栏（四页重做 + 开关/记忆/能力页）', lines: [
    'S8：桌宠 16p-pet.js · 安全与隐私 16-security.js · QQ 09-qq.js · 微信 09b-wechat.js',
    '开关页 07-overview.js：ta 的状态 / 剩余倒计时 / 闹铃 / 立刻唤醒 / 排队数',
    '记忆页：跨会话记忆审批（只元数据；点名条目或限定文本）；安全页：结论条 + 待处理 + 记录',
    '页面注册表 ROLE_SURFACES：子系统 7 + 能力页（text / video / music → 16z-capabilities 通用渲染）+ 手机电脑页 16l-mobile + 手机 PWA mobile/index.html',
  ] };
  specs.ctl_phone = { tone: 'owner', title: '手机端「ta 的房间」PWA · 内围特例（不是第八个子系统）', lines: [
    'mobile/index.html + 电脑页 16l-mobile.js；仅配对主人设备（加密信封）',
    '聊天首屏：生命条 / 倒计时 / 立刻唤醒 / 闹铃管理 / 对方正在输入…',
    '群设置：逐群 called|online、称呼/暗号、主动时段与次数；工具抽屉：记忆审批',
    '手机私聊 / 手机群 → 主循环 console（内围记忆 inner.mobile-room）',
  ] };
  specs.ctl_auth = { tone: 'gate', title: '主人权限边界 · 仅控制面（console-token）', lines: [
    '带 x-agent-token 的调用一律 403 CONSOLE_ONLY',
    '/api/life（state / wake-now / alarm-*）· /api/chat-policies · /api/memory-access',
    '立刻唤醒与闹铃管理 = 主人（电脑/手机）；角色只能睡/设闹铃、不能自己醒；没有强制入睡入口',
    '群策略仅主人可改（角色只读）；记忆批准仅主人本人；手机走配对设备加密信封',
  ] };

  specs.rt_life = { tone: 'life', title: '生命总闸 Life Gate · 唯一睡眠真源', lines: [
    'life.js 纯底座 + life-store.js 唯一写（备份 + 原子写）+ life-service.js 多角色 2s tick',
    'awake|sleeping · 多闹铃 once|daily · 睡眠仅两类唤醒：alarm.due / owner.wake-now',
    '错过补醒一次（catchUp）· 可无闹铃无限睡 · 主人没有强制入睡入口',
    'sleeping：七面新回合 / 对外发送 / 新动作 / 派单冻结；在途到安全点收住；只结束当前回合、同会话续接',
    '醒来：mainWakeQueue 重放 → 原会话；wait 返回 alarm|owner-wake',
  ] };
  specs.rt_rhythm = { tone: 'rhythm', title: '节律器 Rhythm · 仅主循环自驱', lines: [
    'rhythm.js 纯逻辑 + rhythm-service/store.js；由 life 同一个 2s tick 驱动',
    'state 状态心跳零模型 · self 默认 30min（5–720）· active 5–10min（有活时）',
    '睡眠 / 禁用 / 安静 / 预算 / 真实事件冷却 / 时钟回拨 → action none、不唤醒',
    '节律包 ≤600 字，固定“这是你留给自己的心跳…”；只 wakeMain(rhythm-self|rhythm-active)',
  ] };
  specs.rt_router = { tone: 'default', title: '事件路由 / 唤醒 / 宿主调度（event-catalog.js 语义真源）', lines: [
    `event-catalog.js：${facts.events.length} 项事件 · 目标/清醒/睡眠策略 · WAKE_REASON 与 WAIT_EVENT 映射`,
    '宿主 supervisor：wakeMain / deliverPendingWake / mainWakeQueue / reconcile / scheduler',
    'R30 修复：主循环自动 safe steer 与 2h 软提醒退场；手动“收一下”/显式 autoRestart 保留',
    '主循环 wait 进入/返回、真实活动都刷新 kernel.lastProgressAt（3s 节流）',
  ] };
  specs.rt_chat = { tone: 'chat', title: '统一聊天引擎 + 群聊策略（QQ / 微信 / 手机群共用）', lines: [
    'engine.js 状态机 + store.js 原子持久化 + runtime.js：连续 5 分钟静默、零模型收尾',
    `状态 ${facts.chatEngineStates.join('|')} · 补发提醒 ≤2 次 · activeLease 5 分钟 · 新消息重置静默`,
    '对方拒绝/结束/睡眠/取消撤销补发；到期 cancelTurn、不补“拜拜”；等待零 token',
    `chat-policy.js + runtime：逐群 ${facts.chatPolicyModes.join('|')}、主人称呼/暗号、online 批（45s/10 条）、主动候选默认关`,
    'R30 修复：微信看门狗改为引擎保护 + 真实活动空闲兜底、不 retire；QQ 判忙租约按真实活动续期',
    'pacing.js：首条 800ms，之后按上一条字数 80–150ms/字 + 抖动，夹 1.2–15s；手机自家 PWA 显示正在输入',
  ] };
  specs.rt_mem = { tone: 'memory', title: '记忆围栏 Memory Policy（三层 + 13 行 + 批准矩阵）', lines: [
    `memory-policy.js 纯策略 + src/memory-policy.js 运行时门面；层：${layerIds}；读者类别 ${facts.readerCategories.length} 个`,
    `分类 13 行：${classIds}`,
    `读者 ${facts.memoryReaders.length} 个：${readerIds}`,
    '主循环 / 主人本人管理员私聊：按需查全部非真空；普通私聊/群：只能 submit 申请 → 主人批准 → 一次性只读（24h/单次/绑定会话）',
    '群永远拿不到私聊 / 内心 / 控制台；真空三类对任何读者 never；手机端房间 = 内围特例（inner.mobile-room）',
    '记录级唯一判定 recordVisibleTo；写入 scope 由服务端决定；读侧真空过滤、不改旧正文',
  ] };
  specs.rt_tools = { tone: 'tool', title: '工具可见性与执行守卫（角色 × 场景 × 已开能力）', lines: [
    `tool-catalog.js 能力目录（${facts.toolCapabilities.length} 项 / TOOL_GENERATION ${facts.toolGeneration}）→ tool-scope.js → tool-visibility.js 纯函数`,
    `能力 id（注册表全量）：${facts.toolCapabilities.map((t) => t.id).join('、')}`,
    '注册期（MCP toolInScope / schema）· 预设 · 执行期守卫 · 预设指纹 同源读取',
    '默认关的能力不下发：QQ 语音/表情/交付；微信语音/朋友圈；CUA 仅 main + 主人租约 + ui-cua 开',
    'QQ/微信聊天面移除 ask_user_question、todo_write、第三方压缩（compress 等）；QQ 不再见语言模式',
    '服务端拒绝保留：能力关闭/角色不符/睡眠总闸 → 结构化 code（不只隐藏 schema）',
  ] };
  specs.rt_prompt = { tone: 'prompt', title: '提示词按日 + 上下文 / 压缩 / 台账（prompt-catalog.js）', lines: [
    '四层：daily-manual（角色×面×本地日首次）→ session-opening（同日新会话精简）→ turn → on-demand',
    '永不省：hard-boundary、surface-boundary（各面 *-boundary）+ backend-capabilities、工作审批/安全流程（approval-safety）',
    'prompt-daily.js 账本 prompt-injection.json（原子写/锁/备份）；跨午夜重算；睡眠不投',
    '常驻面 singleSession 默认 true：停用固定 30/35 万强制交接；手动/代际/损坏兜底保留',
    'DSH compaction-basic 提前压缩（thresholdRatio 0.62 / headroom 32768）+ 工具输出裁剪；不重造压缩算法',
    'work-ledger.js checkpoint ≤600 字注入；工作仍一任务一会话（固定 first，无 spine-continue）',
  ] };

  const sessionLine = {
    main: ['持有总闸与节律；wait 事件化长轮询 / lease 回退；同会话续接', '工具：home_* / CUA（仅主人租约）；记忆：主循环内围 + 按需'],
    qq: ['消息驱动；群策略 called|online；工具：qq_* + 受限 home_*', '无本地执行 / CUA；旧收尾/潜水工具仅兼容保留', 'QQ 不做“正在输入”；补发提醒 ≤2；静默 5 分钟'],
    wechat: ['消息驱动；wx_* 含 wx_wait_for_messages + 受限 home_*', '无本地执行 / CUA；typingDraft 默认关', 'R30 真机：未显示“对方正在输入…”，主人判定微信侧限制、保留设计'],
    bili: ['生物钟 + 主循环命令；工具：bili_cli + 受限 home_*', '事件优先于生物钟；无本地执行'],
    work: ['工具按三级：genzai-work / -safe / -danger；一任务一会话', '工作审批 6 阶段 + 6/12 位码；只做被批准的事；记忆只读自己任务进度'],
    paint: ['只按主循环派单；工具：mcp__paint__* + home_*', '常驻但空闲不烧 token；单队列'],
    game: ['每个游戏一个常驻会话（subsystem:game:<gameId>），同一时间只活跃一个', '工具：mcp__game__game_* + 受限 home_*（无 home_game：那是主循环控制面）', '队友/参谋/观赏三档；不代打、不操控玩家本体、不模拟键鼠'],
  };
  for (const s of facts.subsystems) {
    specs['s_' + s.id] = { tone: 'session', title: `${s.label} · ${s.id}`, lines: [
      `preset：${s.presets.join(' / ')}`,
      `${s.sessionFamily} · ${s.memoryRole}`,
      ...(sessionLine[s.id] || []),
    ] };
  }

  for (const g of facts.eventGroups) {
    const list = evGroups.get(g) || [];
    if (!list.length) continue;
    specs['ev_' + g] = {
      tone: g === 'legacy' ? 'retired' : g === 'rhythm' ? 'rhythm' : g === 'conversation' ? 'chat' : g === 'memory' ? 'memory' : g === 'notice' ? 'muted' : g === 'subsystem' ? 'tool' : 'event',
      title: `${g} · ${EVENT_GROUP_LABELS[g] || ''}（${list.length} 项）`,
      lines: list.map((e) => `${e.id} → ${e.target} [${e.awake}/${e.sleeping}]${e.status === 'merge' ? ' merge→' + (e.mergedInto.join(',') || '—') : e.status === 'retire' ? ' retire' : ''}`),
    };
  }

  specs.st_life = { tone: 'life', title: 'life.json · 生命总闸状态', lines: [
    `state ∈ {${facts.lifeStates.join(' | ')}} · alarms[] kind ∈ {${facts.alarmKinds.join(' | ')}} · 上限 maxAlarms=${facts.alarmLimits.maxAlarms || 64}`,
    '唯一写：life-store / life-service；写前备份 backups/life/ + 同目录临时文件 + rename + 审计',
    `wake sources ∈ {${facts.lifeWakeSources.join(' | ')}；normalizeLife 容错（缺失/损坏 → awake）；旧 mainEnergyMode 已不作门控`,
  ] };
  specs.st_rhythm = { tone: 'rhythm', title: 'rhythm.json · 节律节拍锚点', lines: [
    `beats ∈ {${facts.rhythmBeats.join(' | ')}} · model beats {${facts.rhythmModelBeats.join(' | ')}} · actions {${facts.rhythmActions.join(' | ')}}`,
    'lastStateAt / lastBeatAt / stateBeatCount / lastRealEventAt / 各层 adjusted*At',
    '状态心跳零模型；self/active 先持久化再 wakeMain；睡眠完全停止；损坏 → 安全默认 + 备份',
  ] };
  specs.st_chat = { tone: 'chat', title: 'conversation-engine.json · chat-policy-state-*.json', lines: [
    `引擎：${facts.chatEngineStates.join(' | ')}；anchorAt / activeLeaseUntil / pendingFollowUp / queue / seenEventIds`,
    '群运行态（按 QQ|微信|手机 分文件）：在线待批 / 冷却 / 每日计数 / 主动 pending / firedIds',
    '原子写；损坏改名留证回退空状态；评估静默优先；同 eventId 幂等、重启不重复不漏',
  ] };
  specs.st_policy = { tone: 'chat', title: 'chat-policies.json · 逐群策略（按角色隔离）', lines: [
    `每群 mode ∈ {${facts.chatPolicyModes.join(' | ')}}（默认 called）· aliases/codewords（主人设，角色不能改）`,
    'online{windowMs 45s, afterMessages 10, cooldownMs, dailyMax} · proactive{enabled:false, windows[], dailyMax, cooldownMs} 默认关',
    '唯一写：chat-policy-runtime；越界/重叠/空规则/未知字段拒绝；写前备份 backups/chat-policies/',
  ] };
  specs.st_prompt = { tone: 'prompt', title: 'prompt-injection.json · work-ledger.json', lines: [
    `按日账本 ${facts.promptLayers.map((l) => l.id).join(' / ')}（day / hash / sessionId / deliveredAt）`,
    '轻量台账 checkpoint：20 条 · 单条 200 字 · 注入 ≤600 字；done 不注入；按角色/会话隔离',
    '跨日 / 重启 / 压缩保留；不是第二套记忆；备份 + 原子写；注入只给对应面/会话',
  ] };
  specs.st_dsh = { tone: 'default', title: 'DSH-sessions · 会话 + compaction-basic + 工具输出裁剪', lines: [
    '常驻面单会话持续（main / qq / wechat / bili / paint）；工作一任务一会话',
    '提前压缩：thresholdRatio 0.62 · headroomTokens 32768 · retainRatio 0.12 · maxTokens 8192 · auto true',
    '不再固定 30/35 万强制交接；只有手动 / 代际 / 角色切换 / 会话损坏 / 压缩失败才换新会话并带精简交接',
  ] };
  specs.st_queue = { tone: 'default', title: 'mainWakeQueue · 耐久队列 / 收件箱', lines: [
    'state.mainWakeQueue：上限 50，同 reason+detail 60s 合并；醒来 replayMainWakeQueue ≤8 条逐条重放',
    'console-inbox · mailbox · inbox/commands · 微信 unread/outbox · 手机房间公开消息',
    '睡眠只入队不丢；醒后恢复；rhythm 与旧退役理由不堆积；忙/又睡放回队首',
  ] };
  specs.st_mem = { tone: 'memory', title: 'memory-v2 / inner-state / 角色卡 / 技巧（角色目录）', lines: [
    '短时 / 长时 / 关键 / 归档 + 数字生命卡；写入口 memory-write-service（统一旁路读/写）',
    'inner / outer / vacuum 判定只在 memory-policy；聊天、记忆、内心正文不整删；真空读侧过滤不改旧正文',
    '内心 inner-state 数值只由角色自己用 home_inner_state 更新（桌宠/页面只读派生）',
  ] };
  specs.st_typing = { tone: 'retired', title: 'wechat.send.typingDraft · 微信草稿占位（默认关）', lines: [
    'enabled:false（默认，只认真布尔 true）· 仅首条纯文字无引用 · holdMs 复用首条延迟、不叠加',
    'placed → 逐字回读守护 holdMs → submitted 一次回车；改字/切窗/切会话/已有草稿 → interrupted 零回车、不回落普通发送',
    'R30 真机：4 次 placed→submitted ok；主号窗口未显示“对方正在输入…”，主人判定微信侧限制、保留设计；默认关',
  ] };

  specs.w_qq = { tone: 'tool', title: 'QQ ← SnowLuma OneBot（WS 3001 / HTTP 3000）', lines: [
    'qq_* 工具 / 群批 / 私聊 / 补发提醒；发送间隔走统一 pacing',
    'QQ 不做“正在输入”；群普通消息按逐群策略（called 只入历史）',
  ] };
  specs.w_wx = { tone: 'chat', title: '微信 4.2.0.53 ta 的小号 ← Python 小助手（UIA）', lines: [
    'src/bridge/wechat/* → wechat-helper（127.0.0.1 随机端口 + 每次随机令牌）',
    'wx_* 工具；草稿占位默认关；R30 接管变体只离线验证；真实入站/发送受限项见 WECHAT.md §13',
  ] };
  specs.w_mobile = { tone: 'owner', title: '手机网关 :3199（默认关）· 仅配对主人设备', lines: [
    '公网对端 403 · 只放行局域网 / Tailscale 段（remote 默认关）',
    '手机 → 主循环 console 内围；life.* / group.policy-* / memoryAccess.* 主人动作',
  ] };
  specs.w_adapters = { tone: 'tool', title: 'B站 / 工作 / 画画适配 + MCP genzai / paint', lines: [
    'bili.mjs · supervisor/work.js · paint.js · scheduler.js',
    '仅苏醒后按各面策略派单；睡眠时 reconcile / scheduler 不派发',
    '能力页 文字 / 视频 / 音乐：仅主人控制面；角色经工具守卫仍受生命总闸约束',
  ] };
  return specs;
}

/** 泳道顺序：每条泳道 rows（等宽行）或 cols（事件卡片列瀑布流）。 */
export function laneSpecs(facts) {
  const groups = eventsByGroup(facts);
  const eventNodeIds = facts.eventGroups.filter((g) => (groups.get(g) || []).length).map((g) => 'ev_' + g);
  return [
    { id: 'control', title: '① 控制面 · 仅主人（电脑四页 + 手机端 ta 的房间；受权 API；不受总闸拦）', rows: [['ctl_desktop', 'ctl_phone', 'ctl_auth']] },
    { id: 'runtime', title: '② 角色运行层 · 纯注册表 src/role-runtime/* + 宿主服务 lib/role-runtime/* + 桥接运行时', rows: [['rt_life', 'rt_rhythm', 'rt_router', 'rt_chat'], ['rt_mem', 'rt_tools', 'rt_prompt']] },
    {
      id: 'sessions',
      title: '③ DSH 会话族 · 同一个 ta，七个面（src/subsystems/catalog.js 唯一名单；能力页不是子系统）',
      rows: [['s_main', 's_qq', 's_wechat', 's_bili'], ['s_work', 's_paint', 's_game']],
    },
    { id: 'world', title: '④ 通道 / 外部世界 · 入站 → 桥接（去重 / 白名单 / 群策略）；出站只走工具（受总闸 / 节奏 / 草稿守卫）', rows: [['w_qq', 'w_wx', 'w_mobile', 'w_adapters']] },
    { id: 'events', title: '⑤ 事件源 · event-catalog.js 注册表（清醒/睡眠策略 · merge/retire 不再唤醒；逐组投递目标与标签见 Mermaid 源）', cols: 4, nodes: eventNodeIds },
    { id: 'state', title: '⑥ 状态 / 持久化 · 唯一写者 + 写前备份 + 原子写（事件 → 状态机；状态恢复后重放；睡眠只排队、醒后重放不丢不重）', rows: [['st_life', 'st_rhythm', 'st_chat'], ['st_policy', 'st_prompt', 'st_dsh'], ['st_queue', 'st_mem', 'st_typing']] },
  ];
}

/* ────────────────────────────── 文本换行与宽度估算 ────────────────────────────── */

function charEm(ch) {
  const c = ch.codePointAt(0);
  if (c >= 0x2e80 && c <= 0x9fff) return 1.0;
  if (c >= 0xff00 && c <= 0xffef) return 1.0;
  if (c >= 0x3000 && c <= 0x303f) return 1.0;
  if (ch === ' ') return 0.32;
  if ("ilI.,:;'|!".includes(ch)) return 0.32;
  if ('mwMW@'.includes(ch)) return 0.88;
  if (c >= 0x41 && c <= 0x5a) return 0.68;
  if (c >= 0x61 && c <= 0x7a) return 0.56;
  if (c >= 0x30 && c <= 0x39) return 0.6;
  if ('·—…与与≤≥'.includes(ch)) return 0.92;
  return 0.64;
}

export function textWidth(text, size) {
  let w = 0;
  for (const ch of String(text)) w += charEm(ch);
  return w * size;
}

function tokenize(text) {
  const tokens = [];
  let buf = '';
  for (const ch of String(text)) {
    if (/[A-Za-z0-9_./*+\-:#@<>=\[\]|]/.test(ch)) { buf += ch; }
    else { if (buf) { tokens.push(buf); buf = ''; } tokens.push(ch); }
  }
  if (buf) tokens.push(buf);
  return tokens;
}

/** 纯函数、确定性：按估算宽度折行（CJK 任意处可断；ASCII 词尽量不拆，超长词按字符拆）。 */
export function wrapText(text, maxWidthPx, size) {
  const tokens = tokenize(text);
  const lines = [];
  let cur = '';
  const widthOf = (s) => textWidth(s, size);
  for (const tk of tokens) {
    if (tk === ' ') {
      if (cur && widthOf(cur + ' ') <= maxWidthPx) cur += ' ';
      else if (cur) { lines.push(cur); cur = ''; }
      continue;
    }
    if (widthOf(cur + tk) <= maxWidthPx) { cur += tk; continue; }
    if (cur) { lines.push(cur); cur = ''; }
    if (widthOf(tk) <= maxWidthPx) { cur = tk; continue; }
    let piece = '';
    for (const ch of tk) {
      if (piece && widthOf(piece + ch) > maxWidthPx) { lines.push(piece); piece = ''; }
      piece += ch;
    }
    cur = piece;
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

/* ────────────────────────────── 调色板与海报布局 ────────────────────────────── */

const TONES = Object.freeze({
  default: { accent: '#475569', border: '#b8c4d2', head: '#eef2f6' },
  owner: { accent: '#4338ca', border: '#a5b4fc', head: '#eef2ff' },
  gate: { accent: '#b91c1c', border: '#fca5a5', head: '#fef2f2' },
  life: { accent: '#b91c1c', border: '#fca5a5', head: '#fef2f2' },
  rhythm: { accent: '#b45309', border: '#fcd34d', head: '#fffbeb' },
  chat: { accent: '#0e7490', border: '#67e8f9', head: '#ecfeff' },
  memory: { accent: '#6d28d9', border: '#c4b5fd', head: '#f5f3ff' },
  tool: { accent: '#1d4ed8', border: '#93c5fd', head: '#eff6ff' },
  prompt: { accent: '#0f766e', border: '#5eead4', head: '#f0fdfa' },
  event: { accent: '#0369a1', border: '#7dd3fc', head: '#f0f9ff' },
  session: { accent: '#334155', border: '#94a3b8', head: '#f8fafc' },
  retired: { accent: '#64748b', border: '#cbd5e1', head: '#f1f5f9' },
  muted: { accent: '#64748b', border: '#cbd5e1', head: '#f8fafc' },
});

const FONT_BODY = 16;
const LINE_BODY = 23;
const FONT_TITLE = 19;
const LINE_TITLE = 27;
const NODE_PAD_X = 18;
const NODE_PAD_TOP = 13;
const NODE_PAD_BOTTOM = 13;

function rect(x, y, w, h, radius, fill, stroke, strokeWidth = 1) {
  return { type: 'rect', x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), radius, fill, stroke, strokeWidth };
}
function text(x, y, value, size, bold, fill, anchor = 'start') {
  return { type: 'text', x: Math.round(x), y: Math.round(y), text: String(value), size, bold: !!bold, fill, anchor };
}
function polyline(points, stroke, strokeWidth = 2.5) {
  return { type: 'polyline', points: points.map(([x, y]) => [Math.round(x), Math.round(y)]), stroke, strokeWidth };
}
function polygon(points, fill) {
  return { type: 'polygon', points: points.map(([x, y]) => [Math.round(x), Math.round(y)]), fill };
}

function arrowHead(from, to, color, size = 15, spread = 0.42) {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const base = [to[0] - ux * size, to[1] - uy * size];
  const left = [base[0] - uy * size * spread, base[1] + ux * size * spread];
  const right = [base[0] + uy * size * spread, base[1] - ux * size * spread];
  return polygon([to, left, right], color);
}

/** 海报布局：先算几何，再拼 primitives（SVG 与 PNG 共用）。 */
export function buildLayout(facts) {
  const specs = nodeSpecs(facts);
  const lspecs = laneSpecs(facts);
  const W = CANVAS_WIDTH, margin = 40, lanePad = 28, laneGap = 96, colGap = 22, rowGap = 24;
  const innerX = margin + lanePad, innerW = W - 2 * margin - 2 * lanePad;

  // 标题块
  const titleTop = 38;
  const titleBlockH = 142;
  let cursorY = margin + titleBlockH;

  const lanes = [];
  const nodes = [];
  const nodeById = {};
  for (const ls of lspecs) {
    const laneY = cursorY;
    const laneX = margin, laneW = W - 2 * margin;
    const contentTop = laneY + 56;
    if (ls.rows) {
      let cy = contentTop;
      for (const rowIds of ls.rows) {
        const n = rowIds.length;
        const w = Math.floor((innerW - (n - 1) * colGap) / n);
        const prepared = rowIds.map((id) => {
          const sp = specs[id];
          if (!sp) throw new Error('nodeSpecs 缺节点：' + id);
          const titleLines = wrapText(sp.title, Math.floor((w - 2 * NODE_PAD_X) * 0.94), FONT_TITLE);
          const bodyLines = sp.lines.flatMap((l) => wrapText(l, Math.floor((w - 2 * NODE_PAD_X) * 0.94), FONT_BODY));
          const h = NODE_PAD_TOP + titleLines.length * LINE_TITLE + (bodyLines.length ? 4 + bodyLines.length * LINE_BODY : 0) + NODE_PAD_BOTTOM;
          return { id, sp, w, titleLines, bodyLines, h };
        });
        const rowH = Math.max(...prepared.map((p) => p.h));
        prepared.forEach((p, idx) => {
          const node = { id: p.id, lane: ls.id, x: innerX + idx * (w + colGap), y: cy, w, h: rowH, tone: p.sp.tone, title: p.sp.title, titleLines: p.titleLines, bodyLines: p.bodyLines, rawLines: p.sp.lines };
          nodes.push(node); nodeById[node.id] = node;
        });
        cy += rowH + rowGap;
      }
      const bottom = cy - rowGap + lanePad;
      lanes.push({ id: ls.id, title: ls.title, x: laneX, y: laneY, w: laneW, h: bottom - laneY });
      cursorY = bottom + laneGap;
    } else {
      const cols = ls.cols || 4;
      const colW = Math.floor((innerW - (cols - 1) * colGap) / cols);
      const prepared = ls.nodes.map((id) => {
        const sp = specs[id];
        if (!sp) throw new Error('nodeSpecs 缺节点：' + id);
        const titleLines = wrapText(sp.title, Math.floor((colW - 2 * NODE_PAD_X) * 0.94), FONT_TITLE);
        const bodyLines = sp.lines.flatMap((l) => wrapText(l, Math.floor((colW - 2 * NODE_PAD_X) * 0.94), FONT_BODY));
        const h = NODE_PAD_TOP + titleLines.length * LINE_TITLE + (bodyLines.length ? 4 + bodyLines.length * LINE_BODY : 0) + NODE_PAD_BOTTOM;
        return { id, sp, w: colW, titleLines, bodyLines, h };
      });
      const colY = new Array(cols).fill(contentTop);
      for (const p of prepared) {
        let best = 0;
        for (let c = 1; c < cols; c += 1) if (colY[c] < colY[best]) best = c;
        const node = { id: p.id, lane: ls.id, x: innerX + best * (colW + colGap), y: colY[best], w: colW, h: p.h, tone: p.sp.tone, title: p.sp.title, titleLines: p.titleLines, bodyLines: p.bodyLines, rawLines: p.sp.lines };
        nodes.push(node); nodeById[node.id] = node;
        colY[best] += p.h + 20;
      }
      const bottom = Math.max(...colY) - 20 + lanePad;
      lanes.push({ id: ls.id, title: ls.title, x: laneX, y: laneY, w: laneW, h: bottom - laneY });
      cursorY = bottom + laneGap;
    }
  }

  // 泳道之间的五条带标签连线（纵向主干；细节关系由 Mermaid 源逐组给出）
  const laneOf = Object.fromEntries(lanes.map((l) => [l.id, l]));
  const connectors = [
    { from: 'control', to: 'runtime', x1: 1420, x2: 1420, label: '主人受权控制面：console-token · /api/life · /api/chat-policies · /api/memory-access（手机仅配对设备加密信封；主人控制面不受总闸拦）' },
    { from: 'runtime', to: 'sessions', x1: 780, x2: 780, label: '总闸：sleeping 冻结七面 · 唤醒/派单同会话续接 · 节律仅主循环 · 按面按日提示词 + 提前压缩/台账 · 工具按角色/场景/能力' },
    { from: 'world', to: 'sessions', x1: 2620, x2: 2620, label: '入站：通道轮询/WS → 桥接（去重/白名单/群策略）→ 事件源　｜　出站：只走工具（受总闸/节奏/草稿守卫）', both: true },
    { from: 'world', to: 'events', x1: 1120, x2: 1120, label: '入站事件 → 事件源（真实消息 / 群触发 / 补发 / 闹铃 / 主人立刻唤醒 / 自驱节律 / 工作 / mailbox / 控制台 …）' },
    { from: 'events', to: 'state', x1: 2300, x2: 2300, label: '事件推进状态机 与 状态恢复后重放/评估（不丢不重；每个状态的唯一写者见卡片）', both: true },
  ];

  // 底部图例（说明 + 统计 + 颜色说明）
  const statLine = `统计（来自注册表，实时计算）：事件 ${facts.events.length} · 记忆分类 ${facts.memoryClasses.length} + 读者 ${facts.memoryReaders.length} · 工具能力 ${facts.toolCapabilities.length} · 提示词层 ${facts.promptLayers.length} + 面 ${facts.promptSurfaces.length} · 页面 ${facts.surfaces.length} · 状态 ${STATE_IDS.length} · 横切铁律 ${INVARIANTS.length}`;
  const legendTop = cursorY - laneGap + 30 + 14;
  const legendLines = [
    '读图：控制面（仅主人）→ 运行层（总闸/节律/聊天/记忆/工具/提示词）→ 七个 DSH 会话族 与 外部通道；事件源按 awake/sleeping 策略投到目标面或只观察；merge/retire 的旧源不再唤醒。',
    '本图为注册表驱动的海报（SVG/PNG 同一布局）；逐组事件的源→目标连线标签、完整关系表与证据见 docs/architecture/P74-role-runtime.mmd 与 docs/ROLE-RUNTIME-RELATIONS.md；校验 node scripts/test-role-architecture-delivery.mjs。',
    '颜色：红=生命总闸/睡眠 · 橙=节律 · 青=聊天/群策略 · 紫=记忆围栏 · 蓝=工具/外部适配 · 绿=提示词/上下文/台账 · 靛=主人控制面 · 灰=（默认关/退役/旧源）。',
    statLine,
  ];
  const legendH = 26 + legendLines.length * 25 + 18;
  const totalH = legendTop + legendH + margin;

  const prims = [];
  prims.push(rect(0, 0, W, totalH, 0, '#eef2f7', null));
  // 标题
  prims.push(text(margin + 4, titleTop + 40, 'P74 角色运行层架构 · 注册表驱动（S10 / R31 交付）', 40, true, '#0f172a'));
  prims.push(text(margin + 4, titleTop + 76, '生成物，勿手改：node scripts/gen-role-architecture.mjs（--check 只校验）· 输入：src/role-runtime/* 注册表 + src/subsystems/catalog.js + src/capabilities/catalog.js', 17, false, '#475569'));
  prims.push(text(margin + 4, titleTop + 102, '自动检查：node scripts/test-role-architecture-delivery.mjs（漏登记/图缺条目/尺寸/幂等；含负例）· 契约说明：docs/ROLE-RUNTIME.md §11/§14 · 关系表：docs/ROLE-RUNTIME-RELATIONS.md', 17, false, '#475569'));
  prims.push(text(margin + 4, titleTop + 128, statLine, 17, true, '#334155'));

  // 泳道
  for (const lane of lanes) {
    prims.push(rect(lane.x, lane.y, lane.w, lane.h, 18, '#ffffff', '#cbd5e1', 1.5));
    prims.push(rect(lane.x, lane.y, lane.w, 46, 18, '#e8eef6', null));
    prims.push(rect(lane.x, lane.y + 34, lane.w, 12, 0, '#e8eef6', null));
    prims.push(text(lane.x + 22, lane.y + 32, lane.title, 22, true, '#0f172a'));
  }

  // 节点
  for (const node of nodes) {
    const tone = TONES[node.tone] || TONES.default;
    prims.push(rect(node.x, node.y, node.w, node.h, 13, '#ffffff', tone.border, 1.8));
    prims.push(rect(node.x, node.y + 9, 6, node.h - 18, 3, tone.accent, null));
    let ty = node.y + NODE_PAD_TOP;
    for (const tl of node.titleLines) {
      ty += LINE_TITLE;
      prims.push(text(node.x + NODE_PAD_X, ty - 6, tl, FONT_TITLE, true, tone.accent === '#f1f5f9' ? '#0f172a' : tone.accent));
    }
    ty += 4;
    for (const bl of node.bodyLines) {
      ty += LINE_BODY;
      prims.push(text(node.x + NODE_PAD_X, ty - 6, bl, FONT_BODY, false, '#334155'));
    }
  }

  // 泳道连线 + 标签牌
  for (const c of connectors) {
    const a = laneOf[c.from], b = laneOf[c.to];
    if (!a || !b) throw new Error('connector 泳道不存在：' + c.from + ' → ' + c.to);
    const downward = b.y > a.y;
    const yStart = downward ? a.y + a.h : a.y;
    const yEnd = downward ? b.y : b.y + b.h;
    const midY = (yStart + yEnd) / 2;
    const color = '#1e293b';
    prims.push(polyline([[c.x1, yStart], [c.x1, midY], [c.x2, midY], [c.x2, yEnd]], color, 3));
    prims.push(arrowHead([c.x2, midY], [c.x2, yEnd], color, 16));
    if (c.both) prims.push(arrowHead([c.x1, midY], [c.x1, yStart], color, 16));

    const labelText = c.label;
    const tw = textWidth(labelText, 17);
    const px = c.x1 - tw / 2 - 14;
    const boxW = Math.min(tw + 28, W - 2 * margin);
    const bx = Math.max(margin + 4, Math.min(px, W - margin - boxW - 4));
    prims.push(rect(bx, midY - 17, boxW, 34, 17, '#ffffff', '#94a3b8', 1.2));
    prims.push(text(bx + boxW / 2, midY + 6, labelText, 17, true, '#0f172a', 'middle'));
  }

  // 底部图例
  prims.push(rect(margin, legendTop, W - 2 * margin, legendH, 16, '#ffffff', '#cbd5e1', 1.5));
  prims.push(text(margin + 24, legendTop + 32, '读图与不变量（自动检查：scripts/test-role-architecture-delivery.mjs）', 21, true, '#0f172a'));
  legendLines.forEach((line, i) => {
    prims.push(text(margin + 24, legendTop + 34 + (i + 1) * 25 - 4, line, 17, i === legendLines.length - 1, '#334155'));
  });

  return {
    width: W, height: totalH, bg: '#eef2f7', title: 'P74 角色运行层架构（注册表驱动）',
    lanes: lanes.map((l) => ({ ...l, titleLines: undefined })),
    nodes: nodes.map((n) => ({ id: n.id, lane: n.lane, x: n.x, y: n.y, w: n.w, h: n.h, tone: n.tone, title: n.title, lines: n.rawLines, titleLines: n.titleLines, bodyLines: n.bodyLines })),
    connectors,
    legendTop, legendH,
    primitives: prims,
  };
}

/* ────────────────────────────── SVG 与 PNG 校验 ────────────────────────────── */

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 纯 JS 矢量：把 primitives 逐个写为 SVG 元素（不依赖任何外部渲染库）。 */
export function renderSvg(layout) {
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" font-family="'Microsoft YaHei','PingFang SC','Noto Sans CJK SC','SimHei',sans-serif">`);
  out.push(`<title>${xmlEscape(layout.title)}</title>`);
  out.push(`<desc>P74-S10 R31 注册表驱动架构图（生成物，勿手改）；Mermaid 源：docs/architecture/P74-role-runtime.mmd；关系表：docs/ROLE-RUNTIME-RELATIONS.md</desc>`);
  for (const p of layout.primitives) {
    if (p.type === 'rect') {
      const rx = p.radius ? ` rx="${p.radius}"` : '';
      const fill = p.fill ? ` fill="${p.fill}"` : ' fill="none"';
      const stroke = p.stroke ? ` stroke="${p.stroke}" stroke-width="${p.strokeWidth || 1}"` : '';
      out.push(`<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}"${rx}${fill}${stroke}/>`);
    } else if (p.type === 'text') {
      const anchor = p.anchor && p.anchor !== 'start' ? ` text-anchor="${p.anchor}"` : '';
      out.push(`<text x="${p.x}" y="${p.y}" font-size="${p.size}"${p.bold ? ' font-weight="700"' : ''} fill="${p.fill}"${anchor}>${xmlEscape(p.text)}</text>`);
    } else if (p.type === 'polyline') {
      out.push(`<polyline points="${p.points.map((xy) => xy.join(',')).join(' ')}" fill="none" stroke="${p.stroke}" stroke-width="${p.strokeWidth || 1}" stroke-linejoin="round" stroke-linecap="round"/>`);
    } else if (p.type === 'polygon') {
      out.push(`<polygon points="${p.points.map((xy) => xy.join(',')).join(' ')}" fill="${p.fill}"/>`);
    } else if (p.type === 'circle') {
      out.push(`<circle cx="${p.cx}" cy="${p.cy}" r="${p.r}" fill="${p.fill || 'none'}"${p.stroke ? ` stroke="${p.stroke}" stroke-width="${p.strokeWidth || 1}"` : ''}/>`);
    }
  }
  out.push('</svg>');
  return out.join('\n') + '\n';
}

export function checkSvg(svg, layout) {
  const problems = [];
  if (typeof svg !== 'string' || !svg.startsWith('<?xml')) problems.push('SVG 缺少 XML 声明');
  if (typeof svg !== 'string' || !svg.includes('</svg>')) problems.push('SVG 缺少 </svg> 结束标签');
  if (typeof svg !== 'string' || !svg.includes('<svg ')) problems.push('SVG 缺少 <svg> 根');
  const m = typeof svg === 'string' ? /<svg\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"\s+width="(\d+)"\s+height="(\d+)"\s+viewBox="0 0 (\d+) (\d+)"/.exec(svg) : null;
  if (!m) { problems.push('SVG 根属性不可解析（xmlns/width/height/viewBox）'); return problems; }
  const [w, h, vw, vh] = m.slice(1).map(Number);
  if (w < CANVAS_MIN_WIDTH) problems.push(`SVG 宽度 ${w} < ${CANVAS_MIN_WIDTH}`);
  if (w !== layout.width || h !== layout.height) problems.push(`SVG 尺寸 ${w}x${h} 与布局 ${layout.width}x${layout.height} 不一致`);
  if (vw !== w || vh !== h) problems.push('SVG viewBox 与 width/height 不一致');
  const open = (svg.match(/<text\b/g) || []).length;
  if (open < layout.nodes.length) problems.push(`SVG <text> 元素 ${open} 少于节点数 ${layout.nodes.length}`);
  if (!/<rect\b/.test(svg) || open === 0) problems.push('SVG 不是真图（无图元）');
  return problems;
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 解析 PNG 头/尾并校验尺寸；不依赖任何图像库。 */
export function inspectPng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) return { ok: false, problems: ['PNG 文件为空或过小'] };
  const problems = [];
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) problems.push('PNG 签名不对');
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') problems.push('PNG 缺少 IHDR');
  const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20);
  if (buffer.toString('ascii', buffer.length - 8, buffer.length - 4) !== 'IEND') problems.push('PNG 缺少 IEND 结束块');
  if (!buffer.includes(Buffer.from('IDAT'))) problems.push('PNG 缺少 IDAT 像素数据');
  if (width < CANVAS_MIN_WIDTH) problems.push(`PNG 宽度 ${width} < ${CANVAS_MIN_WIDTH}`);
  if (height < 600) problems.push(`PNG 高度 ${height} 过小`);
  return { ok: problems.length === 0, width, height, bytes: buffer.length, problems };
}

/* ────────────────────────────── Mermaid 源 ────────────────────────────── */

const mermaidText = (value) => String(value).replace(/"/g, "'").replace(/&/g, '＆').replace(/</g, '‹').replace(/>/g, '›').replace(/\|/g, '／').replace(/\r?\n/g, ' ');

export function buildMermaid(facts) {
  const specs = nodeSpecs(facts);
  const lspecs = laneSpecs(facts);
  const out = [];
  out.push('%% P74 角色运行层架构（Mermaid 源；生成物，请勿手改）');
  out.push('%% 生成：node scripts/gen-role-architecture.mjs；校验：node scripts/test-role-architecture-delivery.mjs');
  out.push('%% 输入：src/role-runtime/* 注册表 + src/subsystems/catalog.js + src/capabilities/catalog.js');
  out.push('%% 同一模型同时导出 docs/architecture/P74-role-runtime.{svg,png} 与 docs/ROLE-RUNTIME-RELATIONS.md');
  out.push('%% 读法：-->|标签| 为强关系；控制面仅主人；事件组标签列出该组事件 id → 目标 [awake/sleeping]；merge/retire 不再唤醒。');
  out.push('flowchart TB');
  for (const ls of lspecs) {
    out.push(`  subgraph L_${ls.id}["${mermaidText(ls.title)}"]`);
    out.push('    direction TB');
    const ids = ls.rows ? ls.rows.flat() : ls.nodes;
    for (const id of ids) {
      const sp = specs[id];
      const label = [sp.title, ...sp.lines].map(mermaidText).join('<br/>');
      out.push(`    ${id}["${label}"]`);
    }
    out.push('  end');
  }

  // 控制面 → 运行层
  out.push('  %% ── 控制面 → 运行层（主人受权；角色不能越权）');
  const edges = [];
  const add = (from, to, label) => edges.push({ from, to, label });
  add('ctl_auth', 'rt_life', '主人受权：立刻唤醒 / 闹铃管理（/api/life；角色不能自己醒、不能强制入睡）');
  add('ctl_auth', 'rt_chat', '主人受权：逐群策略 / 发送节奏 / 草稿开关（/api/chat-policies 等）');
  add('ctl_auth', 'rt_mem', '主人受权：记忆审批（电脑 + 手机；只元数据，点名条目或限定文本）');
  add('ctl_desktop', 'rt_router', '控制台输入 / 主人请求 / 审批 / 桌宠电脑任务 → console-inbox 或 wait 事件');
  add('ctl_phone', 'rt_router', '手机私聊 / 手机群 / 手机房间生命与群设置 → console（内围，睡眠只排队）');
  add('ctl_auth', 'rt_tools', '主人控制面显式动作（CUA 租约、子系统开关）受授权');
  // 运行层内部
  out.push('  %% ── 运行层内部：总闸 / 节律 / 聊天 / 记忆 / 工具 / 提示词');
  add('rt_life', 'rt_router', 'life 是唯一睡眠真源：isSleeping / wakeNow → wakeMain（同会话）');
  add('rt_life', 'rt_rhythm', 'lifeState 输入；sleeping → 节律停止、不唤醒');
  add('rt_rhythm', 'rt_router', '仅 self/active 到点 → wakeMain(rhythm-self | rhythm-active) + 节律包');
  add('rt_life', 'rt_chat', '睡眠总闸：聊天等待挂起/只排队；醒来按原状态继续');
  add('rt_router', 'rt_chat', '聊天入站 / 定向事件 / 补发定时 / 静默到期 → chatRuntime');
  add('rt_chat', 'rt_router', '补发提醒 / 定向事件 / 静默到期 → 唤醒或 cancelTurn（同一会话、零模型收尾）');
  add('rt_router', 'rt_mem', '读/写前查策略：canRead / recordVisibleTo / 审核授权拒绝');
  add('rt_router', 'rt_tools', '工具调用前：life 守卫（睡眠冻结）+ 可见性 / 能力守卫');
  add('rt_mem', 'ctl_auth', '待审批/一次性授权快照（只元数据；审批动作仅主人；24h 单次绑定 requesterKey）');
  add('rt_life', 'rt_mem', '睡眠/醒来相关内围记录归属（不绕过记忆策略）');
  add('rt_prompt', 'rt_router', '按面按日注入 / 精简开场 / 失败安全兜底');
  add('rt_chat', 'rt_tools', '统一节奏（pacing）与草稿占位开关 → 发送链');

  // 总闸 → 七面；路由 → 七面；提示词/工具/记忆 → 七面
  out.push('  %% ── 总闸 → 七个面：sleeping 冻结新回合/发送/新动作；醒来同会话续接');
  for (const s of facts.subsystems) add('rt_life', 's_' + s.id, '总闸：sleeping → 冻结（新回合/对外发送/新动作/派单）；醒来同会话续接');
  out.push('  %% ── 节律仅主循环');
  add('rt_rhythm', 's_main', '仅主循环：自驱心跳（self 30min / active 5–10min）经 wait 返回 rhythm 帧或同会话 tick prompt');
  out.push('  %% ── 路由 → 七个面：唤醒 / 派单 / 同会话续接');
  for (const s of facts.subsystems) add('rt_router', 's_' + s.id, `事件路由与调度：wakeMain / wait 事件帧 / 派单 → ${s.label}`);
  add('rt_router', 's_main', 'R30 修复：旧自动 safe steer / 2h 软提醒退场；wait 与真实活动刷新进展时钟');
  out.push('  %% ── 工具可见面 → 七个面（profile 同源；服务端守卫保留）');
  for (const s of facts.subsystems) add('rt_tools', 's_' + s.id, `可见工具面（按 profile=${s.profiles.join('/')} × 能力开关；注册期/守卫同源）`);
  out.push('  %% ── 提示词按面按日 → 七个面');
  for (const s of facts.subsystems) add('rt_prompt', 's_' + s.id, `按日四层注入 + 永不省边界（${s.promptPlatform}）；上下文策略 ${facts.promptSurfaces.find((p) => p.id === s.id)?.contextPolicy || ''}`);
  out.push('  %% ── 记忆读者关系');
  add('rt_mem', 's_main', '读者 main：默认内围 + 规则；全部非真空可按需直查');
  add('rt_mem', 's_qq', '读者 qq-private / qq-group：只本会话公开 + outer.public 按需；跨会话 approved-once；群 never');
  add('rt_mem', 's_wechat', '读者 wechat-private / wechat-group：同 QQ 边界；绑定 wxs 会话令牌防冒充');
  add('rt_mem', 's_work', '读者 work：只读自己 surface 的 outer.work-progress + outer.public');
  add('rt_mem', 's_bili', '读者 bili：只读自己 surface 的 outer.work-progress + outer.public');
  add('rt_mem', 's_paint', '读者 paint：只读自己 surface 的 outer.work-progress + outer.public');

  // 聊天引擎 与 三端
  out.push('  %% ── 统一聊天引擎 与 QQ / 微信 / 手机（等待 / 补发 / 静默 / 节奏共用）');
  add('rt_chat', 's_qq', 'QQ：qq_wait_for_messages 扩展现有入口；补发提醒 ≤2；5 分钟静默取消同会话回合');
  add('rt_chat', 's_wechat', '微信：wx_wait_for_messages；补发/定向经防抖后复用同一 sessionId；看门狗不 retire 健康会话');
  add('rt_chat', 'ctl_phone', '手机房间：角色回复逐条 pacing + “对方正在输入…”（仅自家 PWA；QQ 不做）');

  // 事件组 → 目标面 / 总闸 / 节律
  out.push('  %% ── 事件源（event-catalog.js）→ 目标消费者（注册表 target / 状态 / 策略派生）');
  const targetNode = { main: 's_main', 'chat.qq': 's_qq', 'chat.wechat': 's_wechat', bili: 's_bili', work: 's_work', paint: 's_paint' };
  const groups = eventsByGroup(facts);
  for (const g of facts.eventGroups) {
    const list = groups.get(g) || [];
    if (!list.length) continue;
    const from = 'ev_' + g;
    const active = list.filter((e) => e.status === 'active');
    const wake = list.filter((e) => e.status === 'active' && e.awake === 'wake');
    const targets = [];
    for (const e of list) {
      if (e.target !== 'none' && !targets.includes(e.target)) targets.push(e.target);
    }
    for (const t of targets) {
      const node = targetNode[t];
      if (!node) continue;
      const statusText = active.length === 0
        ? '全部 merge/retire：不唤醒，仅登记（目标策略 none/drop）'
        : `清醒 wake=${wake.length}/${list.length}；睡眠 wake=${list.filter((e) => e.status === 'active' && e.sleeping === 'wake').length}、queue=${list.filter((e) => e.status === 'active' && e.sleeping === 'queue').length}、observe=${list.filter((e) => e.status === 'active' && e.sleeping === 'observe').length}、drop=${list.filter((e) => e.status === 'active' && e.sleeping === 'drop').length}`;
      add(from, node, `${g} 组（${list.length} 项）→ ${t}：${statusText}`);
    }
  if (g === 'alarm') add(from, 'rt_life', '睡眠仅两类 wake：owner.wake-now（主人立刻唤醒）/ alarm.due（ta 的闹铃；多闹铃、错过补醒一次）');
    if (g === 'rhythm') add(from, 'rt_rhythm', 'self/active 到点；state 只观察零模型；睡眠时一律不唤醒');
    if (g === 'conversation') add(from, 'rt_chat', '入站 / 补发到点 / 静默到期 → 统一引擎评估（silence-expired 零模型，不投模型）');
    if (g === 'owner') add(from, 'rt_mem', '内围写入归属：手机私聊/手机群 = inner.mobile-room；控制台/主人话语归属照策略');
  }

  // 运行层/会话 → 状态
  out.push('  %% ── 运行层 / 会话 → 状态（唯一写者 + 写前备份 + 原子写）');
  add('rt_life', 'st_life', '唯一写：写前备份 backups/life/ → 临时文件 → rename；审计 life-*');
  add('rt_rhythm', 'st_rhythm', '先持久化 changedState 再 wakeMain；损坏读回安全默认并备份原文');
  add('rt_chat', 'st_chat', '引擎 evaluate 落盘（closed/lease/补发/队列/幂等）；静默到期回调适配器');
  add('rt_chat', 'st_policy', '群策略只读（角色不能改）；chat-policy-runtime 唯一写、写前备份');
  add('rt_router', 'st_queue', '睡眠时 wakeMain/deliverPendingWake → mainWakeQueue；醒来 replay ≤8 条逐条');
  add('rt_prompt', 'st_prompt', '按日账本原子写（锁 + 备份）；checkpoint 台账备份 + 原子写');
  add('rt_prompt', 'st_dsh', 'DSH compaction-basic 提前压缩 + 工具输出裁剪 + 会话代际/指纹/handoff 策略');
  add('rt_mem', 'st_mem', '策略只判定可见性/读写权限；写入仍走 memory-write-service（不直接改盘）');
  add('rt_chat', 'st_typing', 'wechat 发送链仅在 enabled=true 且首条纯文字时携带 typingDraft；helper 状态机不改产品 data');

  // 外部世界
  out.push('  %% ── 外部通道 → 桥接（入站）与出站守卫');
  add('w_qq', 'rt_chat', 'QQ 入站 → 桥接 qq runtime / 引擎锚点；出站只走 qq_* 工具（节奏、限频、幂等）');
  add('w_wx', 'rt_chat', '微信入站 → 轮询小助手 / 引擎锚点；出站只走 wx_* 工具（白名单、节奏、草稿开关）');
  add('w_mobile', 'rt_router', '手机网关（仅配对主人设备）→ 主循环 console / 手机群策略候选');
  add('w_adapters', 'rt_router', 'B站 / 工作 / 画画适配事件 → 调度器 / reconcile（唤醒后按各面策略派单）');

  // 去重输出
  const seen = new Set();
  for (const e of edges) {
    const key = `${e.from}|${e.to}|${e.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!specs[e.from] || !specs[e.to]) throw new Error(`Mermaid 边节点缺失：${key}`);
    out.push(`  ${e.from} -->|${mermaidText(e.label)}| ${e.to}`);
  }

  // 样式
  out.push('  %% ── 样式（只影响阅读，不影响语义）');
  out.push('  classDef life fill:#fef2f2,stroke:#dc2626,stroke-width:2px,color:#7f1d1d;');
  out.push('  classDef rhythm fill:#fffbeb,stroke:#d97706,color:#78350f;');
  out.push('  classDef chat fill:#ecfeff,stroke:#0891b2,color:#164e63;');
  out.push('  classDef memory fill:#f5f3ff,stroke:#7c3aed,color:#4c1d95;');
  out.push('  classDef tool fill:#eff6ff,stroke:#2563eb,color:#1e3a8a;');
  out.push('  classDef prompt fill:#f0fdfa,stroke:#0d9488,color:#134e4a;');
  out.push('  classDef owner fill:#eef2ff,stroke:#4f46e5,color:#312e81;');
  out.push('  classDef retired fill:#f1f5f9,stroke:#94a3b8,color:#475569,stroke-dasharray:5 4;');
  for (const [cls, tone] of [['life', 'life'], ['rhythm', 'rhythm'], ['chat', 'chat'], ['memory', 'memory'], ['tool', 'tool'], ['prompt', 'prompt'], ['owner', 'owner'], ['retired', 'retired']]) {
    const ids = Object.entries(specs).filter(([, sp]) => sp.tone === tone).map(([id]) => id);
    if (ids.length) out.push(`  class ${ids.join(',')} ${cls};`);
  }
  return out.join('\n') + '\n';
}

/* ────────────────────────────── 覆盖与交付校验 ────────────────────────────── */

/** 校验关系表/Mermaid/布局是否与 facts 一致；返回问题数组（空数组=通过）。 */
export function validateDelivery(facts, artifacts) {
  const problems = [];
  const { mermaid, relations, layout, svg, png } = artifacts;
  if (typeof mermaid !== 'string' || mermaid.length < 1000) problems.push('Mermaid 源缺失或过短');
  if (typeof relations !== 'string' || relations.length < 1000) problems.push('关系表缺失或过短');
  if (!layout || !Array.isArray(layout.primitives) || !Array.isArray(layout.nodes)) { problems.push('布局缺失'); return problems; }

  // 1) 关系表：逐小节与注册表集合相等（缺行/多行/重复都报）
  const tables = parseRelationTables(relations);
  const expected = expectedTableIds(facts);
  for (const [key, ids] of Object.entries(expected)) {
    const rows = tables[key];
    if (!rows) { problems.push(`关系表缺少小节：${key}`); continue; }
    const seen = new Set();
    for (const rid of rows) {
      if (seen.has(rid)) problems.push(`关系表重复条目：${key} / ${rid}`);
      seen.add(rid);
    }
    const idset = new Set(ids);
    for (const id of ids) if (!seen.has(id)) problems.push(`关系表漏登记：${key} / ${id}`);
    for (const rid of seen) if (!idset.has(rid)) problems.push(`关系表多出注册表外条目：${key} / ${rid}`);
  }

  // 2) Mermaid 与布局文本：注册表 id 全覆盖（漏登记即红）
  const coverage = expectedCoverageIds(facts);
  for (const [key, ids] of Object.entries(coverage)) {
    for (const id of ids) {
      if (!String(mermaid).includes(id)) problems.push(`Mermaid 漏掉注册表条目：${key} / ${id}`);
      const inLayout = layout.nodes.some((n) => [n.title, ...(n.lines || []), ...(n.titleLines || []), ...(n.bodyLines || [])].join('\n').includes(id));
      if (!inLayout) problems.push(`图布局漏掉注册表条目：${key} / ${id}`);
    }
  }

  // 3) 结构断言：节点唯一、节点都在泳道里、图元非空且文本齐全
  const nodeIds = layout.nodes.map((n) => n.id);
  if (new Set(nodeIds).size !== nodeIds.length) problems.push('布局节点 id 重复');
  const laneIds = new Set((layout.lanes || []).map((l) => l.id));
  for (const n of layout.nodes) if (!laneIds.has(n.lane)) problems.push(`节点 ${n.id} 的泳道 ${n.lane} 不存在`);
  const titleNodes = (layout.nodes || []).length;
  const rects = layout.primitives.filter((p) => p.type === 'rect').length;
  const texts = layout.primitives.filter((p) => p.type === 'text').length;
  if (rects < titleNodes + 6) problems.push('布局图元过少（疑似占位/空图）');
  if (texts < titleNodes * 2) problems.push('布局文本过少（卡片内容不完整）');
  if (layout.width < CANVAS_MIN_WIDTH) problems.push(`布局宽度 ${layout.width} < ${CANVAS_MIN_WIDTH}`);
  if (layout.height < 1200) problems.push(`布局高度 ${layout.height} 过小`);

  // 4) SVG / PNG
  if (svg !== undefined) problems.push(...checkSvg(svg, layout));
  if (png !== undefined) {
    const info = inspectPng(png);
    if (!info.ok) problems.push(...info.problems.map((p) => `PNG：${p}`));
    else if (info.width !== layout.width || info.height !== layout.height) problems.push(`PNG 尺寸 ${info.width}x${info.height} 与布局 ${layout.width}x${layout.height} 不一致`);
  }
  return problems;
}

/** 只生成文本/布局（不落盘、不调 python）；可重复调用，结果确定。 */
export function generateTextArtifacts(facts = REGISTRY_FACTS) {
  const layout = buildLayout(facts);
  const svg = renderSvg(layout);
  return { mermaid: buildMermaid(facts), relations: buildRelations(facts), layout, svg };
}

/* ────────────────────────────── 落盘与主流程 ────────────────────────────── */

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function writePng(layout, outPath, root = ROOT) {
  const tmp = path.join(os.tmpdir(), `genzai-role-arch-${process.pid}-${Date.now()}.json`);
  if (!tmp.toLowerCase().includes('genzai-role-arch-')) throw new Error('临时文件前缀不符合 genzai-* 约定');
  fs.writeFileSync(tmp, JSON.stringify(layout), 'utf8');
  try {
    const py = process.env.GENZAI_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const res = spawnSync(py, [path.join(root, 'scripts', 'render-role-architecture.py'), tmp, outPath], { stdio: 'inherit', cwd: root });
    if (res.error) throw new Error(`调用 python 渲染 PNG 失败：${res.error.message}（需要本机 python + Pillow：${py}）`);
    if (res.status !== 0) throw new Error(`render-role-architecture.py 退出码 ${res.status}`);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

export function outputPaths(outDir = null) {
  if (!outDir) return { ...ARTIFACTS };
  const abs = path.resolve(outDir);
  return Object.fromEntries(Object.entries(ARTIFACTS).map(([key, rel]) => [key, path.join(abs, path.basename(rel))]));
}

/** 生成并写入目标位置（默认仓库 docs）；返回产物摘要。 */
export function writeArtifacts(facts = REGISTRY_FACTS, { outDir = null, root = ROOT, skipPng = false } = {}) {
  const target = outputPaths(outDir);
  const absOf = (rel) => (path.isAbsolute(rel) ? rel : path.resolve(root, rel));
  for (const rel of Object.values(target)) ensureDir(path.dirname(absOf(rel)));
  const text = generateTextArtifacts(facts);
  fs.writeFileSync(absOf(target.mermaid), text.mermaid, 'utf8');
  fs.writeFileSync(absOf(target.svg), text.svg, 'utf8');
  fs.writeFileSync(absOf(target.relations), text.relations, 'utf8');
  if (!skipPng) writePng(text.layout, absOf(target.png), root);
  return { ...text, target };
}

export function readDiskArtifacts(root = ROOT, outDir = null) {
  const target = outputPaths(outDir);
  const absOf = (rel) => (path.isAbsolute(rel) ? rel : path.resolve(root, rel));
  const read = (rel, enc) => (fs.existsSync(absOf(rel)) ? fs.readFileSync(absOf(rel), enc) : null);
  return {
    mermaid: read(target.mermaid, 'utf8'),
    svg: read(target.svg, 'utf8'),
    relations: read(target.relations, 'utf8'),
    png: read(target.png, undefined),
  };
}

function main(argv) {
  const check = argv.includes('--check');
  const outIdx = argv.indexOf('--out-dir');
  const outDir = outIdx >= 0 ? argv[outIdx + 1] : null;
  if (outIdx >= 0 && !outDir) { console.error('--out-dir 需要目录'); process.exit(2); }
  const missing = missingEvidencePaths(ROOT);
  if (missing.length) {
    console.error('❌ 生成器引用的代码/测试证据路径不存在：');
    for (const p of missing) console.error('   - ' + p);
    process.exit(1);
  }
  const facts = REGISTRY_FACTS;
  const fresh = generateTextArtifacts(facts);

  if (check) {
    const disk = readDiskArtifacts(ROOT, outDir);
    const problems = [];
    for (const [key, label] of [['mermaid', 'Mermaid'], ['svg', 'SVG'], ['relations', '关系表']]) {
      if (disk[key] === null) problems.push(`缺少交付文件：${key}`);
      else if (disk[key] !== fresh[key]) problems.push(`${label} 与重新生成结果不一致（请运行 node scripts/gen-role-architecture.mjs 重新生成）`);
    }
    if (!disk.png) problems.push('缺少交付文件：PNG');
    problems.push(...validateDelivery(facts, { ...fresh, png: disk.png || undefined }));
    if (problems.length) {
      console.error(`❌ 架构交付校验失败 ${problems.length} 项：`);
      for (const p of problems.slice(0, 60)) console.error('   - ' + p);
      process.exit(1);
    }
    const info = inspectPng(disk.png);
    console.log(`✅ 架构交付校验通过：Mermaid ${fresh.mermaid.length} B · 关系表 ${fresh.relations.length} B · SVG ${fresh.svg.length} B · PNG ${info.width}x${info.height} ${info.bytes} B`);
    console.log(`   覆盖：事件 ${facts.events.length} · 记忆 ${facts.memoryClasses.length}+${facts.memoryReaders.length} · 工具 ${facts.toolCapabilities.length} · 提示词 ${facts.promptLayers.length}+${facts.promptSurfaces.length} · 页面 ${facts.surfaces.length} · 状态 ${STATE_IDS.length} · 铁律 ${INVARIANTS.length}`);
    return;
  }

  const written = writeArtifacts(facts, { outDir, root: ROOT });
  console.log('生成完成：');
  for (const [k, rel] of Object.entries(written.target)) {
    const p = path.isAbsolute(rel) ? rel : path.resolve(ROOT, rel);
    console.log(`  ${k}: ${path.relative(ROOT, p)} (${fs.statSync(p).size} B)`);
  }
  console.log(`  画布：${written.layout.width}x${written.layout.height}；节点 ${written.layout.nodes.length} 个`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main(process.argv.slice(2));
