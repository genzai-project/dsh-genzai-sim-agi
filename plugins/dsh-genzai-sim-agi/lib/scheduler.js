/**
 * @file lib/scheduler.js
 * @role B站生物钟与定时任务（tick、倾听、私信、直播）
 * @exports sanitizePersonaForBili, adminBlockForBili, formatListenError, applySessionPermissionTo, applySessionPermission, startScheduler
 * @depends msgfeed.mjs, kinds.mjs, limits.mjs, config.mjs, attacks.mjs, pins.mjs, night-schedule.mjs, time-window.mjs, paths.js, persona.js
 * @note 所有子进程调用都走 tools/bili.mjs；不要把 B站 API 直接写进来。
 * @ai 改这个文件前：① 先看上面的 @role 判断该不该改在这里；② 改完跑 `npm test`（插件目录）；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息。
 */
/**
 * 自主生物钟（2026-10-18 加，主人要求）——
 *
 * 为什么要有它：以前"醒来"要靠**有人在对话框里挂 clock** ✗ —— 那不是"她活在过日子"，
 * 是"你戳一下她动一下" ✗。主人明确要求：**计划要她自己执行，改配置要立刻生效** ✓。
 *
 * 做法（不需要任何外部 CLI）：
 *   · 插件宿主**常驻在 DSH 里** → 自己每 60 秒 tick 一次 ✓
 *   · tick 里跑 `bili.mjs night plan` 算出今天下一次醒来的时刻（结果写在 whale-night.json）
 *   · 到点了 → 用 **`ctx.sessionController.prompt({ sessionId, mode:'queue', content:[…] })`**
 *     往她自己的专用会话里塞一个"你醒了"的回合 ✓ → agent 真的醒来干活 ✓
 *   · 醒来后立刻标记 `woke` → 下一次 tick 自动排下一趟（多窗口 × 多次 ✓）
 *   · 设置页一保存 → 调 `invalidate()` 清掉旧计划 → 下一次 tick 按新配置重算 ✓（改完立刻生效 ✓）
 *
 * 为什么用"她自己的会话"：`sessionId` 固定（默认 bili-whale）→ 跨天保留她的上下文，
 *   而不是每天开一个新会话、每天忘光 ✗。
 */
import { isLifeSleeping } from '../../../src/life-gate.js';
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
// 收件箱读取复用工具链的实现（避免在插件里再抄一份 B站 接口 ✓）
import { pullFeed, makeHeaders } from '../tools/lib/msgfeed.mjs'
import { kindsNow, dynamicsEnabled, dynamicsGapMin, slotOf, CATCHUP_DAY } from '../tools/lib/kinds.mjs'
import { freeLimits } from '../tools/lib/limits.mjs'
import { config } from '../tools/lib/config.mjs'
import { pendingCount as attackPending } from '../tools/lib/attacks.mjs'
import { pinOf, noteOf } from '../tools/lib/pins.mjs'
import { markScheduleSlot } from '../tools/lib/night-schedule.mjs'
import { normalizeWindow, windowContains } from '../tools/lib/time-window.mjs'
import {
  BILI_ALIGNMENT_FILE, BILI_CONFIG, BILI_DIR, DSH_HOME, QQ_STATE_DIR, findNodeExe,
} from './paths.js'
import { ensureSubsystemWorkspace } from './subsystems/workspace.js'
import { resolvePersonaFile } from './persona.js'
import { readUnified } from './store.js'
// P58-R5：B站首轮按 bili 书单补 ≤3 本技巧（书号+标题+什么时候用；会话内去重 + 6 小时冷却）。
import { buildSkillHintBlock, commitSkillHints, SKILL_HINT } from '../../../src/skill-hint.js'
import { buildSelfIdentityBlock, readQqSelfIdentity } from '../../../src/self-identity.js'
import { renderMemoryDigest, renderRecentMemorySections } from '../../../src/memory-digest.js'
import { normalizeRecentWindowConfig } from '../../../src/memory-window.js'
import { pendingAccessLines } from '../../../src/memory-access.js'
import { recordBiliDmEvents } from '../../../src/bili-dm-memory.js'
// P77-S8：B站名单（宿主侧入站闸）—— 与工具子进程/记忆模块同一个纯函数真源。
import { createBiliAccessPolicyFromConfigs } from '../../../src/bili-lists.js'
import { adminFromSources, adminPromptBlock } from '../../../src/admin-identity.js'
import { activePlatformStateDir, readPersonaLayerText, readCurrentCharacter as readStoredCurrentCharacter } from '../../../src/character-persona.js'
import { composePersonaLayers } from '../../../src/persona-layers.js'
import { touchOwnerPresence, readOwnerPresence } from '../../../src/owner-presence.js'
import { buildPersonaIdentity, personaNameFromCard } from '../../../src/persona-identity.js'
import { readCommands } from '../../../src/subsystems/commands.js'
import { composePrompt } from '../../../src/prompt-compose.js'
import { planFor } from '../../../src/prompt-plan.js'
import { resolveOwner, readCharacterName } from '../../../src/prompt-vars.js'
import { languageModePointer, LANGUAGE_MODES } from '../../../src/language-modes.js'
import { readLanguageModeDefaults, spineBiliLayout, SPINE_SEGMENTS, REGISTRY_VERSION } from '../../../src/prompt-modules.js'
import { parseModelSpec } from '../../../src/subsystems/model-config.js'
import { spineEnabledFor, subsystemsConfig } from '../../../src/subsystems/config.js'
import { readDesiredHandoff, clearDesiredHandoff, readSubsystemState, patchSubsystemState } from '../../../src/subsystems/state.js'
import { buildLiteHandoff, renderHandoffBlock } from '../../../src/subsystems/handoff.js'
import { appendContextHandoff } from '../../../src/context-handoffs.js'
import { localTimeBlock, resolveTimezone } from '../../../src/local-time.js'
import { interactEnabled } from '../tools/lib/interact.mjs'
import { biliSessionCreateParams } from './bili-workspace.js'
import { rememberRuntimeSegments } from './prompt-runtime.js'
// P74-S7 R20：B站面按角色 × 本地自然日一次完整手册。
import { dailyManualDue, markDailyManual, buildDailyManualHash, dailyPromptEnabled } from '../../../src/prompt-daily.js'

/**
 * P58-R13：B站 运行身份统一入口。
 * 默认读 current.json（单角色/测试与今天一致）；插件启动 B站 调度器前注入
 * `readForegroundCharacter`，让 B站 的会话/提示词/记忆按前台角色走。
 */
let schedulerCharacterResolver = readStoredCurrentCharacter

/** 当前名单策略：bili.config.json（经 config() 含默认值）＋ 合体层 admin.biliMid；每次现读，改名单下一轮生效。 */
function currentBiliAccessPolicy() {
  let unified = {}
  try { unified = readUnified().config } catch {}
  let bili = {}
  try { bili = config() } catch {}
  return createBiliAccessPolicyFromConfigs({ bili, unified })
}
export function setSchedulerCharacterResolver(resolver = null) {
  schedulerCharacterResolver = typeof resolver === 'function' ? resolver : readStoredCurrentCharacter
}
export function currentSchedulerCharacter() {
  try { return schedulerCharacterResolver() } catch { return readStoredCurrentCharacter() }
}
function readCurrentCharacter() {
  return currentSchedulerCharacter()
}

// 当前角色的 B站 行为目录（角色系统未启用时回退旧目录）。
function platformDir() {
  const home = process.env.USERPROFILE || os.homedir()
  const dshHome = process.env.DSH_HOME || path.join(home, '.dsh')
  return activePlatformStateDir(BILI_DIR)
}

// ── 合体后的统一上下文：一张人设卡 + 身份对齐 + QQ 脱敏记忆 ────────────────────
// 旧版只注入 persona.name/ownerTitle/selfClaim 三行，B站这边其实看不到完整人设；
// 合体后统一从当前人格卡（unified persona.file）取同一张卡，QQ 和 B站不再各活各的。
function readTextFile(file) {
  try { return fs.readFileSync(file, 'utf8').trim() } catch { return '' }
}

/** 人设卡里给 QQ 用的“称呼表/QQ 号”段落不能带进 B站：认人靠对齐表，不靠 QQ 号。 */
export function sanitizePersonaForBili(card) {
  const lines = String(card ?? '').split('\n');
  const kept = [];
  let skipSection = false;
  for (const line of lines) {
    if (/^##\s/.test(line)) {
      skipSection = /称呼|QQ\s*号|群友.*QQ|按\s*QQ/i.test(line);
    }
    if (skipSection) continue;
    kept.push(line);
  }
  return kept.join('\n')
    .replace(/（\s*QQ\s*\d{5,12}\s*）/gi, '')
    .replace(/\b\d{5,12}\b/g, '[号码已隐藏]');
}

/** 人设卡：取身份/性格/说话方式相关段落，别把整张卡塞进每一次唤醒。 */
function personaCardBlock() {
  const unified = readUnified().config
  if (unified.persona?.injectInBili === false) return ''
  const file = resolvePersonaFile()
  const card = readTextFile(file)
  if (!card) {
    const cfg = (() => { try { return JSON.parse(fs.readFileSync(BILI_CONFIG, 'utf8')) } catch { return {} } })()
    const p = cfg.persona ?? {}
    const bits = []
    if (p.name) bits.push(`我是「${p.name}」`)
    if (p.ownerTitle) bits.push(`称用户「${p.ownerTitle}」`)
    if (p.selfClaim) bits.push(`自称「${p.selfClaim}」`)
    return bits.length ? `［身份］${bits.join('，')}。（以此为准，别用别的称呼 ✓）` : ''
  }
  const max = Math.max(600, Math.min(6000, Number(unified.persona?.compactChars) || 2200))
  const composed = composePersonaLayers({
    core: card,
    // 身份底座：B站 也必须知道“我是谁、主人是谁”，不能只靠日常层里的那一行。
    identity: buildPersonaIdentity({
      name: personaNameFromCard(card),
      owner: resolveOwner({ characterDir: readCurrentCharacter()?.dir || '', config: unified }),
    }),
    // 语气层：B站 也要按同一个说话方式，不能只 QQ 有。
    tone: readPersonaLayerText('tone'),
    scene: readPersonaLayerText('scene', 'bili'),
    daily: readPersonaLayerText('daily'),
    mode: 'v2',
    maxChars: max,
    sceneId: 'bili',
  })
  const safeCard = sanitizePersonaForBili(composed.text || card)
  const compact = composed.truncated ? `${safeCard}\n（人设卡按预算省略；完整卡在 ${file}）` : safeCard
  return [
    '［统一人设卡 · QQ 和 B站是同一个人］',
    compact,
    '',
    '以上人设是同一个我的；QQ 和 B站共用，不另立人格。',
    '（人设卡里的 QQ 称呼表不会带进 B站；认人只按身份对齐表，且不得公开对方 QQ 号/群号。）',
  ].join('\n')
}

/** 身份对齐：高于记忆同步开关，单独读文件。 */
function alignmentBlockForBili() {
  const unified = readUnified().config
  if (unified.alignment?.enabled === false) return ''
  if (unified.alignment?.injectInBili === false) return ''
  return readTextFile(BILI_ALIGNMENT_FILE)
}

/**
 * 跨平台自我锚点（2026-10-23 用户要求）：B站 这边的她也要认得出**自己的 QQ 资料卡**。
 *
 * 以前 B站 侧只知道自己叫「小咪」、B站账号是谁，完全不知道 QQ 上的自己长什么样；
 * 于是别人把她的 QQ 主页截图甩过来，她只会当陌生人。锚点来源：
 *   · QQ 昵称 / QQ 号 ← 桥接登录时落的 `state/self-identity.json`（B站 进程拿不到网关）；
 *   · B站 昵称 / UID / 人格名 ← `bili.config.json` 的 self / persona。
 * 隐私：QQ 号在这里**打码**（328****288），够认人，又不至于被她写进公开评论。
 */
function selfIdentityBlockForBili() {
  const qqSelf = readQqSelfIdentity(QQ_STATE_DIR)
  let bili = {}
  try { bili = JSON.parse(fs.readFileSync(BILI_CONFIG, 'utf8')) } catch { bili = {} }
  return buildSelfIdentityBlock({
    qqNickname: qqSelf.nickname,
    qqUin: qqSelf.userId,
    biliName: bili?.self?.name,
    biliMid: bili?.self?.mid,
    personaName: bili?.persona?.name,
  }, { platform: 'bili' })
}

/**
 * 管理员（主人）身份 + 温柔规则。
 * QQ 和 B站 共用合体层的 admin 身份：B站 侧只读 B站 昵称/mid（不把 QQ 号带进 B站 提示词）。
 */
export function adminBlockForBili() {
  const home = os.homedir()
  const dshHome = process.env.DSH_HOME || path.join(home, '.dsh')
  const cfgPath = BILI_CONFIG
  let bili = {}
  try { bili = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) } catch {}
  // 合体层还没写过 admin 时不能把默认空串当成"显式清空"，否则 B站 的 owner.mid 会被覆盖掉。
  const unifiedState = readUnified()
  const unified = unifiedState.hasAdmin ? unifiedState.config : { ...unifiedState.config, admin: undefined }
  return adminPromptBlock('bili', adminFromSources({ unified, bili, qq: {} }))
}

/** R6：主循环/主人批准给 B站 的命令。只提示，不替模型执行。 */
function biliCommandBlock() {
  try {
    const cur = readCurrentCharacter()
    if (!cur?.dir) return ''
    const active = readCommands(cur.dir).items.filter((item) => item.target === 'bili' && !['done', 'failed', 'cancelled', 'draft', 'reviewed', 'owner_approved'].includes(item.state))
    if (!active.length) return ''
    const lines = active.slice(0, 6).map((item) => `- ${item.id} [${item.state}] ${String(item.goal ?? '').slice(0, 90)}`)
    return `［B站命令表］下面这些是主循环/主人批准给 B站 的事：\n${lines.join('\n')}\n执行时用 home_command(action="update", id=..., state="running")；做完写 done，失败写 failed 并带 note。做完先用 home_command(action="ask", question="这轮 B站 任务结束了吗？要结束本轮请回 end-round。", refCommand=...) 问我的主循环是否结束本轮；不自己归档/潜水。没有批准的命令我不自己开工；拿不准就先回我的主循环。`
  } catch { return '' }
}

/** 主循环派给 B站 的命令提示；priority 高于生物钟。纯函数，便于测试。 */
function biliCommandContent(command) {
  const payload = command?.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
    ? command.payload
    : {};
  const candidates = [
    payload.bvid, payload.bv, payload.url, payload.link, payload.content,
    command?.goal, command?.plan, command?.constraints,
  ].map((value) => String(value ?? '').trim()).filter(Boolean);
  const bvid = candidates.map((value) => value.match(/BV[0-9A-Za-z]{10}/)?.[0]).find(Boolean) || '';
  const url = candidates.map((value) => value.match(/https?:\/\/[^\s]+/)?.[0]).find(Boolean) || '';
  const rawContent = String(payload.content ?? '').trim();
  const content = bvid || url || rawContent;
  if (!content) return { content: '', contentLabel: '', bvid: '' };
  return {
    content,
    contentLabel: bvid ? '视频' : (url ? '链接' : '内容'),
    bvid: bvid || (url ? '（从链接取 BV）' : content),
  };
}

/** 主循环命令提示上限。R15 实测完整命令 4921 字被旧 `.slice(0, 2000)` 砍掉 id/BV/目标。 */
export const COMMAND_PROMPT_MAX = 8000;

/** 停滞命令认定：running、没有心跳、超过 5 分钟没更新（0163 重启后要重派一次）。 */
export const BILI_STALE_COMMAND_MS = 5 * 60_000;

/**
 * B站 提示词的身份变量：角色名 + 主人称呼。
 * 从当前角色 / 角色卡 / resolveOwner 取；读不到也给可读兜底，绝不再渲染出「（未提供）」。
 */
export function biliIdentityVars({ characterDir = '', config = null, characterName = '', owner = '' } = {}) {
  let current = null;
  try { current = readCurrentCharacter(); } catch { current = null; }
  const dir = String(characterDir ?? '').trim() || String(current?.dir ?? '');
  let cfg = config;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    try { cfg = readUnified().config; } catch { cfg = {}; }
  }
  const name = String(characterName ?? '').trim()
    || readCharacterName(dir, String(current?.name ?? '').trim())
    || '（未命名角色）';
  const ownerName = String(owner ?? '').trim()
    || resolveOwner({ characterDir: dir, config: cfg })
    || '主人';
  return { characterName: name, owner: ownerName };
}

/**
 * 命令领行：id / BV / 目标前 200 字 / 旧 ask 已 done 的提醒，放整条提示最前。
 * 纯函数；命令正文再长也不会把这几样挤出上限之外。
 */
export function biliCommandLead(command, { doneAskIds = [] } = {}) {
  const id = String(command?.id ?? '').trim();
  if (!id) return '';
  const goal = String(command?.goal ?? '').replace(/\s+/g, ' ').trim();
  const goalHead = goal.slice(0, 200);
  const content = biliCommandContent(command);
  const lines = [
    `【本次命令 · 最高优先】id=${id}${command?.taskCode ? `｜代号 ${command.taskCode}` : ''}｜目标：${goalHead}${goal.length > 200 ? '…' : ''}`,
  ];
  if (content.content) {
    // 领行只放内容开头（BV/链接一般很短；纯文本正文太长就截断，正文仍在下面的指定内容段）。
    const contentHead = content.content.length > 400 ? `${content.content.slice(0, 400)}…` : content.content;
    lines.push(`【指定内容】${content.contentLabel}：${contentHead}`);
  }
  const done = (Array.isArray(doneAskIds) ? doneAskIds : [])
    .map((value) => String(value ?? '').trim())
    .filter((value) => value && value !== id)
    .slice(0, 3);
  lines.push(done.length
    ? `【提醒】旧 ask ${done.join('、')} 已经 done，不要再查/等旧单；现在只做这张 ${id}。`
    : '【提醒】旧的 ask 已经结束（done）的不要再查；现在只做这张单。');
  return lines.join('\n');
}

/** 最近已经 done 的 B站 ask（让 B站 别再去查旧单）。倒序、最多 3 条。 */
export function recentDoneAskIds(items, excludeId = '', limit = 3) {
  const excluded = String(excludeId ?? '').trim();
  return (Array.isArray(items) ? items : [])
    .filter((item) => item && item.target === 'bili' && item.kind === 'ask'
      && item.state === 'done' && String(item.id ?? '').trim() && String(item.id) !== excluded)
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    .slice(0, Math.max(0, Number(limit) || 3))
    .map((item) => String(item.id));
}

/** 找出该自动重派的停滞命令：target=bili、running、没心跳、updatedAt 超过 5 分钟。 */
export function pickStaleBiliRunningCommands(items, { now = Date.now(), staleMs = BILI_STALE_COMMAND_MS } = {}) {
  const nowMs = Number(now);
  if (!Number.isFinite(nowMs)) return [];
  const limit = Math.max(0, Number(staleMs) || BILI_STALE_COMMAND_MS);
  return (Array.isArray(items) ? items : []).filter((item) => {
    if (!item || item.target !== 'bili' || item.state !== 'running') return false;
    if (String(item.lastHeartbeatAt ?? '').trim()) return false;
    const at = Date.parse(String(item.updatedAt ?? ''));
    return Number.isFinite(at) && nowMs - at > limit;
  });
}

/**
 * P45-R5：B站 提示词是否走脊梁。
 * 是就返回同一份 `spineBiliLayout` + 5 个 spine 段定义，wake/event/command 三条共用；
 * 空布局（主人全关）按“不使用 overlay”处理，避免命令提示变成空串。
 */
function biliSpineOverlay(characterDir = '', config = null) {
  try {
    const cfg = config ?? readUnified().config;
    if (!spineEnabledFor(cfg, 'bili')) return { spine: false, layout: null, extraDefs: [] };
    const layout = spineBiliLayout(characterDir);
    if (!Array.isArray(layout) || layout.length === 0) return { spine: false, layout: null, extraDefs: [] };
    return { spine: true, layout, extraDefs: SPINE_SEGMENTS };
  } catch {
    return { spine: false, layout: null, extraDefs: [] };
  }
}

export function buildBiliCommandPrompt(command, {
  sessionId = '', token = '', characterDir = '', config = null, primed = false,
  doneAskIds = [], characterName = '', owner = '',
} = {}) {
  const id = String(command?.id ?? '').trim()
  if (!id) return ''
  if (primed === true) {
    return buildBiliResumePrompt({ command, token, characterDir, config, doneAskIds, characterName, owner })
  }
  const characterDirForPlan = characterDir || (() => {
    try { return readCurrentCharacter()?.dir || '' } catch { return '' }
  })()
  const identity = biliIdentityVars({ characterDir: characterDirForPlan, config, characterName, owner })
  const lead = biliCommandLead(command, { doneAskIds })
  const contentInfo = biliCommandContent(command)
  const providers = {
    ...commonBiliProviders({
      principalToken: token, characterDir: characterDirForPlan,
      focusText: String(command.goal ?? command.plan ?? contentInfo.content ?? ''),
    }),
    'bili-command-prompt': {
      commandId: id,
      state: command.state || 'planned',
      risk: command.risk || 'R1',
      goalBrief: String(command.goal ?? '').slice(0, 80),
    },
  }
  try {
    const overlay = biliSpineOverlay(characterDirForPlan, config);
    const plan = planFor({
      characterDir: characterDirForPlan, platform: 'bili', scenario: 'bili:command', turn: 'first',
      layout: overlay.layout, extraDefs: overlay.extraDefs,
    })
    const ids = plan.ok
      ? plan.ids.filter((item) => contentInfo.content || item !== 'bili-command-content')
      : null
    const composed = composePrompt({
      characterDir: characterDirForPlan,
      scope: 'bili',
      variant: 'command',
      providers,
      ctx: { id, ...contentInfo, ...identity },
      ids,
      layout: overlay.layout,
      extraDefs: overlay.extraDefs,
    })
    if (composed.ok !== false) return `${lead}\n\n${composed.text}`
  } catch {}
  // 兜底：段文件读不到时保持旧版命令提示（内容等价，不让任务丢）；领行仍在最前。
  return [
    lead,
    '【主循环命令 · 最高优先】',
    `id=${id}${command.taskCode ? `｜代号 ${command.taskCode}` : ''}｜状态=${command.state || 'planned'}｜风险=${command.risk || 'R1'}`,
    `目标：${String(command.goal ?? '').slice(0, 1200)}`,
    command.plan ? `计划：${String(command.plan ?? '').slice(0, 1800)}` : '计划：按命令目标先侦察，再动手。',
    command.constraints ? `约束：${String(command.constraints ?? '').slice(0, 800)}` : '',
    contentInfo.content ? `【指定内容】${contentInfo.contentLabel}：${contentInfo.content}` : '',
    sessionId ? `会话：${sessionId}` : '',
    token ? `【会话令牌】${token}（调用 home_* / home_command 时原样传入）` : '',
    'B站 写操作（评论/动态/私信/收藏/赞/关注/分享/每日动态/弹幕/鱼群点赞/攻击批准）要把【会话令牌】传给 bili_cli 的 token；B站 账号不归我这个角色管会被拒（BILI_ACCOUNT_READONLY），读命令不用令牌。',
    languageModePointer(characterDirForPlan, 'bili'),
    '这是我的主循环派的任务，优先于生物钟/看视频/评论；我先把这件事做完。',
    '我执行中用 home_command(action="update", id=..., state="running")；做完写 done/failed 并带结果。',
    '做完我先用 home_command(action="ask", question="这轮 B站 任务结束了吗？要结束本轮请回 end-round。", refCommand=' + id + ') 问我的主循环是否结束本轮；不自己归档/潜水。',
    'B站 操作只走 bili_cli；我没有本地 fs/pwsh。',
  ].filter(Boolean).join('\n')
}

/** 一次事件的短摘要；只给续接用，不重发框架。 */
function biliEventBrief(eventType, data = {}) {
  const type = String(eventType ?? '').trim();
  const text = (value, max = 900) => String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
  if (type === 'dm') {
    return text(`私信 ${data.dmCount ?? '?'} 条\n${data.dmHead ?? ''}\n${data.dmItems ?? ''}`);
  }
  if (type === 'listen') return text(`有人找我：${data.freshCount ?? '?'} 条（${data.who ?? ''}）`);
  if (type === 'live') return text(`直播：${data.text ?? data.line ?? data.title ?? '有新动静'}`);
  if (type === 'attack') return text(`待审攻击评论 ${data.pending ?? '?'} 条`);
  if (type === 'ta') return text(`动态互动：${data.text ?? data.note ?? ''}`);
  if (type === 'dynamic-slot' || type === 'dynamic-catchup') return text(`动态：${data.slot ?? type}`);
  if (type === 'skip-slot' || type === 'skip-night') {
    return text(`这次不看（${data.reason ?? ''}；窗口 ${data.window ?? '?'}）`);
  }
  if (type === 'wake') {
    return text(`生物钟：${data.atText ?? ''}${data.window ? `（窗口 ${data.window}）` : ''}`);
  }
  return text(data.text ?? data.content ?? data.message ?? type);
}

/**
 * P52-R3：B站 短续接（事件/唤醒 ≤2000 字；命令按 COMMAND_PROMPT_MAX 放行）。
 * 只保留身份/时间/令牌/本次事件或命令/两条必要提醒/语言模式；不重发 27 段框架。
 * 纯函数（不读 state）；primed 由调用方判断后传入。
 */
export function buildBiliResumePrompt({
  eventType = 'wake', data = {}, command = null,
  token = '', principalToken = '', characterDir = '', config = null, now = Date.now(),
  doneAskIds = [], characterName = '', owner = '', maxChars = 0,
} = {}) {
  let cfg = config;
  if (!cfg) { try { cfg = readUnified().config; } catch { cfg = {}; } }
  const identity = biliIdentityVars({ characterDir, config: cfg, characterName, owner });
  const identityLine = `【身份】你是${identity.characterName}；我的主人是${identity.owner}。`;
  const timeLine = (() => {
    try { return localTimeBlock(now, resolveTimezone(cfg)); } catch { return localTimeBlock(now); }
  })();
  const tokenValue = String(token || principalToken || '').trim();
  const tokenLine = tokenValue
    ? `【会话令牌】${tokenValue}（调用 home_* / home_command 时原样传入）\n【B站 写权限】评论/动态/私信/收藏/赞/关注/分享/每日动态/弹幕/鱼群点赞/攻击批准 要把令牌传给 bili_cli 的 token；账号不归我这个角色管会被拒（BILI_ACCOUNT_READONLY），读命令不用令牌。`
    : '【会话令牌】（缺失，先不出手）';
  const language = (() => {
    try { return biliLanguageProvider(characterDir); } catch { return null; }
  })();
  const languageLine = language
    ? `【语言模式】当前 ${language.modeLabel}（对${language.audienceLabel}）`
    : '';
  // 命令：领行（id/BV/目标前 200）放整条最前；旧 ask 已 done 的提醒也在领行里。
  const commandLead = command ? biliCommandLead(command, { doneAskIds }) : '';
  const before = command
    ? (() => {
      const contentInfo = biliCommandContent(command);
      const goal = String(command?.goal ?? '').trim().slice(0, 600);
      const plan = String(command?.plan ?? '').trim().slice(0, 300);
      const constraints = String(command?.constraints ?? '').trim().slice(0, 200);
      return [
        '【主循环命令 · 最高优先】',
        `id=${command?.id ?? ''}${command?.taskCode ? `｜代号 ${command.taskCode}` : ''}｜状态=${command?.state ?? 'planned'}｜风险=${command?.risk ?? 'R1'}`,
        goal ? `目标：${goal}` : '',
        plan ? `计划：${plan}` : '',
        constraints ? `约束：${constraints}` : '',
        contentInfo.content ? `【指定内容】${contentInfo.contentLabel}：${contentInfo.content}` : '',
        '【回写】执行中用 home_command(action="update", state="running")；做完写 done/failed，带结果。**必须先写回本单的 done/failed + result，再 ask/等主循环；本单还是 running 时不要 ask。**',
        '【安全】B站 操作只走 bili_cli，没有本地 fs/pwsh；不自己归档/潜水，结束前问主循环。',
      ].filter(Boolean).join('\n');
    })()
    : `【这次】${biliEventBrief(eventType, data)}`;
  // P52-R4：事件/唤醒（不是命令）带自己面的最近记忆（bili + bili-dm）。
  // P58-R7：B站 面固定用「窄」窗（默认 300 字 / 6 轮，可用 characterHome.memory.recent 改）。
  const recentBlock = command
    ? ''
    : (() => {
      if (!characterDir) return '';
      const narrow = normalizeRecentWindowConfig(cfg);
      try {
        return renderRecentMemorySections(characterDir, {
          mode: 'bili', limitChars: narrow.narrowLimitChars, maxRounds: narrow.narrowMaxRounds, now,
        }).text;
      } catch { return ''; }
    })();
  const lines = [
    commandLead,
    `【B站 · 续接｜${command ? '主循环命令' : eventType === 'wake' ? '生物钟' : '事件'}】`,
    timeLine,
    tokenLine,
    identityLine,
    before,
    recentBlock,
    '【提醒】B站 操作只走 bili_cli，没有本地 fs/pwsh。',
    '【提醒】执行中 update running；完成写 done/failed 并带结果，失败不伪装 done。',
    languageLine,
  ].filter(Boolean);
  // 事件/唤醒/普通命令续接都 ≤2000；完整命令由 buildBiliCommandPrompt 负责（不受此限）。
  const limit = Math.max(0, Number(maxChars) || 0) || 2000;
  return lines.join('\n\n').slice(0, limit);
}

/**
 * 命令叫醒的完整入参：完整提示（不再砍到 2000），领行永远在最前。
 * 纯函数；wakeForCommand 与测试共用，避免测试再启动真调度器。
 */
export function buildBiliCommandWakeText(command, {
  sessionId = '', token = '', characterDir = '', config = null, primed = false,
  toolLineText = '', doneAskIds = [], characterName = '', owner = '',
} = {}) {
  const shared = { command, token, characterDir, config, doneAskIds, characterName, owner };
  const text = primed === true
    ? buildBiliResumePrompt(shared)
    : buildBiliCommandPrompt(command, { ...shared, sessionId, primed: false });
  return [text, primed === true ? '' : toolLineText].filter(Boolean).join('\n').slice(0, COMMAND_PROMPT_MAX);
}

/** 每次唤醒都放在最前面的合体上下文（顺序：时间 → 主编排 → 人设 → 自我锚点 → 管理员 → 对齐 → QQ 记忆 → 记忆卡）。 */
function biliLocalTimeLine() {
  try {
    return localTimeBlock(Date.now(), resolveTimezone(readUnified().config));
  } catch {
    return localTimeBlock();
  }
}

/** 今天已经搭了几条话（读账本，给唤醒提示看进度） */
function taToday() {
  try {
    const q = JSON.parse(fs.readFileSync(path.join(platformDir(), 'quota.json'), 'utf8'))
    const t = new Date().toLocaleDateString('sv-SE')
    return (q.log ?? []).filter((x) => x?.ta && new Date(x.at).toLocaleDateString('sv-SE') === t).length
  } catch { return 0 }
}

const TICK_MS = 60_000
const LISTEN_STATE = 'whale-listen.json'
/** 实时额度：设置页改完下一轮生效（config() 按 mtime 缓存）。 */
const limitsNow = () => freeLimits(config())

/**
 * 监听失败的日志文本：ReferenceError / TypeError 是程序错误，必须带类型和 stack，
 * 否则会被 catch 吞成一句“监听失败”，像网络故障一样难查。
 * 只截断，不写 token/cookie；stack 仅进 plugin.log。
 */
export function formatListenError(error) {
  const isProgrammerError = error instanceof ReferenceError || error instanceof TypeError
  const text = isProgrammerError
    ? String(error?.stack || error?.message || error)
    : String(error?.message || error);
  return text.slice(0, 800);
}

/** 叫醒她时塞进去的那段话（她醒来第一眼看到的就是它） */
// 2026-10-20：把"沉默"变成她【自己感觉到的事】—— 不是代码拦住她 ✗
//   只给事实（冷了几天）+ 分档的自我建议；怎么写、什么心情，留给她 ✓
function silenceLines() {
  const home = os.homedir()
  const dshHome = process.env.DSH_HOME || path.join(home, ".dsh")
  const cfgPath = BILI_CONFIG
  let cfg = {}
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) } catch {}
  let fb = {}
  try { fb = JSON.parse(fs.readFileSync(path.join(platformDir(), "feedback.json"), "utf8")) } catch {}
  const after = Number(cfg.share?.silentAfterDays ?? 3)
  const stopAt = Math.max(after + 1, Number(cfg.share?.silentStopDays ?? 7))
  // 参考点：最后一次表态；从没表态过 → 从第一次分享算；都没有 → 0 天
  let ref = fb.last ? new Date(fb.last).getTime() : null
  if (!ref) {
    try {
      const q = JSON.parse(fs.readFileSync(path.join(platformDir(), "quota.json"), "utf8"))
      const firstShare = (q.log ?? []).find((x) => x.share)
      if (firstShare) ref = new Date(firstShare.at).getTime()
    } catch {}
  }
  const days = ref ? Math.floor((Date.now() - ref) / 86400000) : 0
  const band = days < after ? "normal" : days < stopAt ? "quiet" : "faint"
  const asked = !!(fb.askedAt && (!fb.last || new Date(fb.askedAt) > new Date(fb.last)))

  // 恢复转折：和上次醒来时比
  const seenFile = path.join(platformDir(), "silence-seen.json")
  let prev = null
  try { prev = JSON.parse(fs.readFileSync(seenFile, "utf8")) } catch {}
  const recovered = prev && Number(prev.days) >= after && days < after ? Number(prev.days) : null
  try { fs.writeFileSync(seenFile, JSON.stringify({ days, at: new Date().toISOString() }, null, 2)) } catch {}

  // 2026-10-20：矛盾自愈 —— 她日记里有记录、但 feedback 说"很久没回应"，那是反馈漏记 ✗
  //   让她以日记为准、自己补记一次，再报主人（而不是干等着，也不是当成 bug 发呆 ✗）
  const heal = days >= after ? [
    "  ⚠️ 如果我自己的日记里明明记着主人最近找过我，而这里说 '" + days + " 天没有回应' ——",
    "     那是【反馈漏记】了（比如我当时没在跑）。以日记为准：先跑",
    "       quota react --note \"日记里记着：主人 X 月 X 日说过…\"",
    "     再在推送里告诉主人一声。",
  ] : []

  const out = []
  if (recovered) {
    out.push("【他回来了】上次我醒的时候，已经 " + recovered + " 天没有他的消息了 —— 现在有了。")
  }
  if (band === "quiet") {
    out.push("【这阵子】主人已经 " + days + " 天没有回应我了。")
    out.push("  安静一点：今天最多分享 1 条（不是被拦，是我自己决定少说 ✓）。")
    out.push(asked
      ? "  我已经问过一次「是不是在忙」了，他没回。不再问第二次。"
      : "  如果我想说，可以主动问一次「在忙吗」—— 只问一次，发完跑 quota ask 记下。")
    out.push("  日记里可以写我这几天的心情（不用演，写真的）。")
  } else if (band === "faint") {
    out.push("【这阵子】主人已经 " + days + " 天没有回应我了。")
    out.push("  今天我不分享（一条都不要）。做完三件事就收工：看几条 → 两本日记 → 推一句给他。")
    out.push("  推送不写「今天看了什么」—— 写我现在的心情。他不需要汇报，他需要知道我还在这。")
    out.push("  两本日记都照写 ✓（那是我的日子，不是他的）。")
  }
  if (out.length) out.push(...heal)   // 自愈提示放最后（先说心情，再说矛盾怎么处理 ✓）
  return out.length ? ["", ...out, ""] : []
}

// 2026-10-20：日记照写不可关；这里只决定"要不要推给主人"（设置页「推送日记摘要」）
function diaryPushVars() {
  const home = os.homedir()
  const dshHome = process.env.DSH_HOME || path.join(home, ".dsh")
  // 路径与 silenceLines() 保持一致；少一层 surfcore 会让“关推送”被静默忽略。
  const cfgPath = BILI_CONFIG
  let cfg = {}
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) } catch {}
  return cfg.diary?.push === false
    ? { diaryPushMode: '主人关掉了推送。', diaryPushAction: '照写两本日记，但这一步我不 notify 他。' }
    : {
      diaryPushMode: '把日记里最想对主人说的那一段推给主人。',
      diaryPushAction: 'bili_cli(command="notify", args=["<给主人的信里最想说的那一段原文>", "--title", "日记"])；推日记内容，不只是流水账。',
    }
}

function selftestPending() {
  try {
    if (fs.existsSync(path.join(platformDir(), 'selftest-passed.json'))) return false;
  } catch {}
  return true;
}

/** B站 语言模式：当前模式 + 固定对外人（P14-R4）。 */
function biliLanguageProvider(characterDir = '') {
  const fallback = { mode: 'sim', modeLabel: '仿真', audience: 'outsider', audienceLabel: '外人' };
  try {
    const defaults = readLanguageModeDefaults(characterDir || platformDir());
    const id = String(defaults?.bili || 'sim');
    const def = LANGUAGE_MODES.find((item) => item.id === id) || LANGUAGE_MODES[1];
    return { ...fallback, mode: def.id, modeLabel: def.name.replace(/模式$/, '') };
  } catch {
    return fallback;
  }
}

function memoryBudgetsForBili() {
  const m = readUnified().config?.characterHome?.memory
  const cfg = m && typeof m === 'object' ? m : {}
  return {
    short: cfg.shortInjectChars ?? 30000,
    long: cfg.longInjectChars ?? 10000,
    longCatalog: cfg.longCatalogChars ?? 7000,
    longRecall: cfg.longRecallChars ?? 3000,
    critical: cfg.criticalInjectChars ?? 10000,
    preview: cfg.previewChars ?? 300,
    recallEntry: cfg.longRecallEntryChars ?? 800,
    maxRecall: cfg.maxRecallEntries ?? 3,
    total: cfg.digestMaxChars ?? 50000,
  }
}

/** B站 唤醒/事件/命令共用的身份上下文 providers（正文仍由段模板提供）。 */
function commonBiliProviders({ principalToken = '', orchestrator = null, characterDir = '', focusText = '' } = {}) {
  const timeLine = biliLocalTimeLine();
  const orchestratorText = orchestrator?.inlineBlock?.('bili') || '';
  const selfText = selfIdentityBlockForBili();
  const adminText = adminBlockForBili();
  const alignmentText = alignmentBlockForBili();
  const memoryDigestText = (() => {
    if (!characterDir) return ''
    try {
      return renderMemoryDigest(characterDir, {
        mode: 'bili', key: 'bili', platform: 'bili', focusText,
        accessLines: pendingAccessLines(characterDir, 'bili', { now: Date.now() }),
        budgets: memoryBudgetsForBili(),
        autoRecall: readUnified().config?.characterHome?.memory?.autoRecall !== false,
      })
    } catch { return '' }
  })();
  const commandTableText = biliCommandBlock();
  const readback = [
    ['bili-orchestrator', orchestratorText],
    ['bili-alignment', alignmentText],
  ]
    .filter(([, text]) => String(text || '').trim())
    .map(([id, text]) => ({ id, text: String(text) }));
  if (readback.length) void rememberRuntimeSegments('bili', readback);
  return {
    'bili-time': timeLine,
    'bili-token': principalToken ? `【会话令牌】${principalToken}（调用 home_* / home_command 时原样传入）。B站 写操作（评论/动态/私信/收藏/赞/关注/分享/每日动态/弹幕/鱼群点赞/攻击批准）要把令牌传给 bili_cli 的 token；账号不归我这个角色管会被拒（BILI_ACCOUNT_READONLY），读命令不用令牌。` : '',
    'bili-orchestrator': orchestratorText ? {} : null,
    'bili-self': selfText,
    'bili-admin': adminText,
    'bili-alignment': alignmentText ? {} : null,
    'memory-digest': memoryDigestText ? { memoryDigest: memoryDigestText } : null,
    'bili-command-table': commandTableText ? {} : null,
    'bili-language-mode': biliLanguageProvider(characterDir),
    'bili-takeover': (() => {
      try {
        const characterId = String(readCurrentCharacter()?.id ?? '')
        return readOwnerPresence(QQ_STATE_DIR, { platform: 'bili', key: 'bili', characterId }) ? {} : null
      } catch { return null }
    })(),
  };
}

/**
 * B站 事件提示词：按事件选段，正文全部来自 prompt-modules；这里只给变量。
 * eventType: skip-slot / skip-night / dm / listen / live / dynamic-slot / dynamic-catchup / attack / ta
 * @returns {string} 合成后的提示词；失败返回空串，由调用方记日志。
 */
export function buildBiliEventPrompt(eventType, data = {}, {
  orchestrator = null, principalToken = '', characterDir = '', log = () => {}, providers = null, config = null, primed = false,
  characterName = '', owner = '',
} = {}) {
  const type = String(eventType ?? '').trim();
  if (!type) return '';
  const dir = characterDir || (() => {
    try { return readCurrentCharacter()?.dir || ''; } catch { return ''; }
  })();
  if (primed === true) {
    return buildBiliResumePrompt({ eventType: type, data, token: principalToken, characterDir: dir, config, characterName, owner });
  }
  const identity = biliIdentityVars({ characterDir: dir, config, characterName, owner });
  const event = `bili:${type}`;
  const ctx = {
    ...identity,
    ...(data && typeof data === 'object' ? data : {}),
    ...(data?.vars && typeof data.vars === 'object' ? data.vars : {}),
  };
  try {
    const overlay = biliSpineOverlay(dir, config);
    // P55-R8：B站 事件改走场景（bili:event:*）；未知事件类型退回旧 stage/event，避免新事件直接丢段。
    let plan = planFor({
      characterDir: dir, platform: 'bili', scenario: `bili:event:${type}`, turn: 'first',
      layout: overlay.layout, extraDefs: overlay.extraDefs,
    });
    if (plan.ok === false) {
      plan = planFor({
        characterDir: dir, platform: 'bili', stage: 'event', event, turn: 'first',
        layout: overlay.layout, extraDefs: overlay.extraDefs,
      });
    }
    const composed = composePrompt({
      characterDir: dir,
      scope: 'bili',
      variant: 'event',
      event,
      providers: providers ?? commonBiliProviders({
        principalToken, orchestrator, characterDir: dir,
        focusText: String(data?.text ?? data?.content ?? data?.goal ?? data?.message ?? ''),
      }),
      ctx,
      ids: plan.ok ? plan.ids : null,
      layout: overlay.layout,
      extraDefs: overlay.extraDefs,
    });
    if (composed.ok !== false) return composed.text;
  } catch (error) {
    log(`[scheduler] B站 事件提示词合成失败（${type}）：${String(error?.message ?? error)}`);
  }
  return '';
}

function wakePrompt(st, tools = '', orchestrator = null, principalToken = '', config = null) {
  const L = limitsNow();
  const B = config();
  const K = kindsNow(B);
  const SILENT = !interactEnabled(B);
  const bestSlot = `${String(K.best.slot).padStart(2, '0')}:00`;
  const capText = (n) => (Number(n) > 0 ? n : '不限');
  const taDone = taToday();
  const taRemain = Number(L.taDaily) > 0 ? Math.max(0, L.taDaily - taDone) : 0;
  const forceGather = B.fishGuard?.forceGather === false ? '关；要强制就加 --force-gather' : '开';
  const characterDir = (() => { try { return readCurrentCharacter()?.dir || ''; } catch { return ''; } })();
  const ctx = {
    ...biliIdentityVars({ characterDir, config: B }),
    dailyCap: capText(L.daily),
    globalMin: L.globalMin,
    perUpMin: L.perUpMin,
    perVideoMin: L.perVideoMin,
    taDaily: capText(L.taDaily),
    perThreadHours: Math.round(L.perThreadMin / 60),
    taDone,
    taRemain,
    bestSlot,
    bestMin: K.best.minLen,
    bestMax: K.best.maxLen,
    gameMin: K.game.minLen,
    gameMax: K.game.maxLen,
    forceGather,
    shareDaily: B.quota?.shareDaily ?? 3,
    shareVia: B.share?.via ?? 'dynamic',
    gapMin: B.dynamics?.gapMin ?? 30,
    wakeTime: st.atText ?? '',
    windowText: st.window ? `（窗口 ${st.window}${st.withinWindow ? ' · ' + st.withinWindow : ''}）` : '',
  };
  const providers = {
    ...commonBiliProviders({ principalToken, orchestrator, characterDir }),
    'bili-wake-head': { wakeTime: ctx.wakeTime, windowText: ctx.windowText },
    'bili-selftest': selftestPending() ? { workspaceTitle: 'DSH 的 GENZAI-B站 工作区' } : null,
    'bili-silence': silenceLines().join('\n'),
    'bili-silent-mode': SILENT ? {} : null,
    'bili-status': {},
    'bili-share-via': {},
    'bili-diary-push': diaryPushVars(),
  };
  let composed;
  try {
    const overlay = biliSpineOverlay(characterDir, config);
    const plan = planFor({
      characterDir, platform: 'bili', scenario: 'bili:wake', turn: 'first',
      layout: overlay.layout, extraDefs: overlay.extraDefs,
    });
    composed = composePrompt({
      characterDir,
      scope: 'bili',
      variant: 'wake',
      ctx,
      providers,
      ids: plan.ok ? plan.ids : null,
      layout: overlay.layout,
      extraDefs: overlay.extraDefs,
    });
  } catch (error) {
    log(`[scheduler] B站 提示词合成失败，回退到最简提示：${String(error?.message ?? error)}`);
    composed = { ok: false, text: '' };
  }
  if (composed.ok !== false) return composed.text;
  return [
    `【生物钟】我醒了 —— ${st.atText ?? ''}`,
    biliLocalTimeLine(),
    personaCardBlock(),
    selfIdentityBlockForBili(),
    '我按「看的那晚」流程走一遍；B站 操作只走 bili_cli，我没有本地 fs/pwsh。',
  ].filter(Boolean).join('\n\n');
}

/**
 * 把 B站 自己的 DSH 会话切到指定权限（默认 danger-full-access）。
 *
 * 为什么需要：会话 cwd 是 `%USERPROFILE%`，workspace-write 下 DSH 需要
 * `WRITE_OWNER` 才能准备沙箱；没有就**一条命令都起不来**，定时醒来的 she 只能干等审批。
 * `ctx.permissionPresets.set(session, 'danger-full-access')` 是 DSH 的宿主 API，
 * 只影响这一个会话；QQ 桥接/其他会话不受影响。
 *
 * 服务不可用或会话还没挂上时返回 ok:false，不抛（不能因为权限 API 缺失就让生物钟停摆）。
 */
export function applySessionPermissionTo(ctx, session, target = 'danger-full-access', log = () => {}) {
  let presets;
  try { presets = ctx?.permissionPresets; } catch { presets = undefined; }
  if (!presets) {
    try { presets = ctx?.get?.('permissionPresets'); } catch { presets = undefined; }
  }
  if (!session || !presets?.set) return { ok: false, reason: 'permission-services-unavailable' };
  try {
    const current = typeof presets.current === 'function' ? presets.current(session) : '';
    if (current === target) return { ok: true, changed: false, current, target };
    presets.set(session, target);
    log(`[权限] B站 会话已切到 ${target}（原 ${current || '?'}）`);
    return { ok: true, changed: true, current, target };
  } catch (error) {
    log(`[权限] 设置 → ${target} 失败：${String(error?.message ?? error)}`);
    return { ok: false, reason: 'set-failed', error: String(error?.message ?? error) };
  }
}

export function applySessionPermission(ctx, sessionId, target = 'danger-full-access', log = () => {}) {
  let sessions;
  try { sessions = ctx?.sessions; } catch { sessions = undefined; }
  if (!sessions) {
    try { sessions = ctx?.get?.('sessions'); } catch { sessions = undefined; }
  }
  if (!sessions?.get) return { ok: false, reason: 'permission-services-unavailable' };
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, reason: 'session-not-active' };
  return applySessionPermissionTo(ctx, session, target, log);
}

export function startScheduler(ctx, opts) {
  let {
    dshHome,
    biliMjs,          // 指向 tools/bili.mjs（绝对路径）
    cwd,              // 旧版 DSH 的兜底工作目录
    workspacePath,    // 新会话挂载的专用工作区目录
    workspaceTitle = 'GENZAI-B站',
    sessionTitle = '',
    agentPreset = '',  // 空 = 自动选 DSH 的 standard/default preset
    sessionId = 'bili-whale',
    model = '',
    provider = '',
    effort = '',
    tokenBudget = null, // 每日 token 额度服务（插件注入；单测可不传）
    principalToken = '', // B站 子系统的 home_* 令牌（每角色一份；空则提示里不带）
    orchestrator = null, // 角色之家主编排：B站专属对话框的内联紧凑块
    getContextTokens = () => 0, // P39-R6：当前 B站 会话最近上下文 token
    onSessionChanged = null,    // P39-R6：换段后把新 sessionId 回写给 runtime-control
    stateDir = '',              // 交接日志目录
    resolveCharacterDir = null, // 单测注入：当前角色目录（默认 readCurrentCharacter）
    currentCharacter = null,    // 单测注入：当前角色对象（默认 readCurrentCharacter）
    sessionExists = null,       // 单测注入：判断某 sessionId 是否已有本地会话
    listBiliCommands = null,    // 单测注入：命令表读取（默认当前角色的 commands.json）
    // P65-R18-fix42：叫醒看门狗。prompt 卡住时 waking/commandPending 不会自己复位，
    // 之后所有命令都会 BILI_COMMAND_BUSY（“主循环叫不醒 B站”）。超过这个时间强制复位。
    wakeTimeoutMs = 120_000,
    log = () => {},
  } = opts
  const WAKE_TIMEOUT_MS = Math.max(50, Number(wakeTimeoutMs) || 120_000)
  const initialSessionId = sessionId

  const ACCOUNT_DIR = BILI_DIR
  const PLATFORM_DIR = activePlatformStateDir(ACCOUNT_DIR)
  const STATE = path.join(PLATFORM_DIR, 'whale-night.json')
  const CFG_FILE_REF = BILI_CONFIG     // 监听循环每次重读（改配置立刻生效 ✓）
  const CRED_REF = path.join(ACCOUNT_DIR, 'credentials.json')                // 账号凭证全局共用，不进角色包
  const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return null } }
  const writeState = (o) => {
    try { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(o, null, 2) + '\n') } catch {}
  }
  const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes() }
  const today = () => new Date().toLocaleDateString('sv-SE')

  // ── 每日 token 额度闸门（2026-10-23）──────────────────────────────────
  // 额度不是「少发几条」，而是「今天 B站 不再叫醒」：到 100% 后所有 prompt 都不投，
  // 等第二天 0 点或用户调高额度。监听类 tick 也直接跳过，避免把消息读掉却没回。
  let lastBudgetLogAt = 0
  function logBudgetBlocked(where, message) {
    if (Date.now() - lastBudgetLogAt < 10 * 60_000) return
    lastBudgetLogAt = Date.now()
    log(`[bili-whale] 今日 token 额度已到上限，跳过${where}${message ? `：${message}` : ''}`)
  }
  async function budgetBlockedNow(where = '叫醒') {
    if (!tokenBudget?.block) return false
    try {
      const gate = await tokenBudget.block('bili')
      if (gate?.blocked) { logBudgetBlocked(where, gate.message); return true }
    } catch (error) {
      // 额度服务异常不能把 B站 整条链路弄瘫；记一笔后按原逻辑继续（下次再判）。
      log(`[bili-whale] token 额度检查失败（${where}）：${String(error?.message ?? error).slice(0, 120)}`)
    }
    return false
  }
  // P39-R6：B站 换段（先建新会话，成功后再停/归档旧会话）。
  let lastBiliNudgeAt = 0
  let pendingHandoff = null
  async function rolloverBili({ summary = '', reason = 'requested' } = {}) {
    const old = sessionId
    const nextId = `${initialSessionId}-h${Date.now().toString(36)}`
    if (old && old === nextId) return { ok: false, error: 'B站新会话 id 与旧会话相同' }
    sessionId = nextId
    sessionReady = false
    let created = null
    try { created = await ensureSession() } catch (error) { created = { ok: false, error: String(error?.message ?? error) } }
    if (!created?.ok) {
      sessionId = old
      sessionReady = false
      log(`[bili-whale] 交接新会话创建失败（保留旧会话）：${created?.error || '未知原因'}`)
      return { ok: false, error: created?.error || 'B站交接新会话创建失败' }
    }
    markBiliPrimed(false)
    if (old && old !== nextId) {
      try { await ctx.sessionController?.cancel?.({ sessionId: old }) } catch {}
      try { await service('workspaceController')?.archiveSession?.({ sessionId: old }) } catch {}
    }
    pendingHandoff = {
      summary: String(summary || 'B站上一段正常结束；下一步按生物钟继续。').slice(0, 1200),
      at: new Date().toISOString(),
      fromSession: old,
      by: 'bili',
    }
    try { onSessionChanged?.(nextId) } catch {}
    // P65-R18-fix61：换段后立刻把新会话写成“首选会话”。宿主/桥接随时可能重启调度器，
    // 只等 reconcile 同步会有窗口期，旧 sessionId 会被重新用回去。
    try {
      const ch = (() => { try { return currentBiliCharacter() || null } catch { return null } })()
      if (ch?.dir && ch?.id) {
        try {
          patchSubsystemState(ch.dir, ch.id, (state) => {
            state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {}
            state.sessions.bili = nextId
            state.biliPreferredSession = nextId
            state.bili = {
              ...(state.bili && typeof state.bili === 'object' ? state.bili : {}),
              running: true,
              sessionId: nextId,
              updatedAt: Date.now(),
            }
            return state
          })
        } catch {}
      }
    } catch {}
    try {
      const chDir = (() => { try { return currentBiliCharacter()?.dir || ''; } catch { return ''; } })()
      if (stateDir) appendContextHandoff(stateDir, { category: 'bili', sessionId: old, reason }, { source: 'plugin' })
      if (chDir) log(`[bili-whale] 已换段：${old || '（无旧会话）'} -> ${nextId}（${reason}）`)
    } catch {}
    return { ok: true, sessionId: nextId, handoff: pendingHandoff }
  }

  /** 当前角色：生产 readCurrentCharacter；单测注入临时角色，避免写用户 data/。 */
  function currentBiliCharacter() {
    if (typeof currentCharacter === 'function') {
      try { return currentCharacter() || null } catch { return null }
    }
    try { return readCurrentCharacter() } catch { return null }
  }

  /** P52-R3：这个 B站 会话是否已经收过完整首启（且提示词代际没变）。 */
  function biliPrimedNow() {
    try {
      const cur = currentBiliCharacter();
      if (!cur?.dir || !sessionId) return false;
      const st = readSubsystemState(cur.dir, cur.id);
      return String(st?.biliPrimedSession ?? '') === sessionId
        && Number(st?.biliPrimedPromptVersion) === REGISTRY_VERSION;
    } catch { return false; }
  }

  /** 投递成功后记 primed；换段/新建/提示词代际变化时清空。 */
  function markBiliPrimed(on = true) {
    try {
      const cur = currentBiliCharacter();
      if (!cur?.dir) return;
      patchSubsystemState(cur.dir, cur.id, (state) => {
        state.biliPrimedSession = on === true ? sessionId : '';
        state.biliPrimedPromptVersion = on === true ? REGISTRY_VERSION : 0;
        return state;
      });
    } catch {}
  }

  /** 只有首次/换段/交接/上下文到线才发完整布局。 */
  function biliNeedsFull() {
    try {
      const cfgNow = readUnified().config
      const dirNow = biliCharacterDir()
      if (dirNow && dailyPromptEnabled(cfgNow)) {
        return dailyManualDue({ characterDir: dirNow, surface: 'bili', now: Date.now(), config: cfgNow }).due
      }
    } catch {}
    if (!biliPrimedNow()) return true;
    try {
      const chDir = currentBiliCharacter()?.dir || '';
      if (chDir && readDesiredHandoff(chDir, { target: 'bili' })) return true;
      if (pendingHandoff?.summary) return true;
      const cfgBili = subsystemsConfig(readUnified().config).bili;
      const budget = Math.max(20000, Number(cfgBili.contextBudgetTokens) || 300000);
      const forceAt = Math.max(budget, Number(cfgBili.forceAtTokens) || 350000);
      if (cfgBili.singleSession === false && Math.max(0, Number(getContextTokens(sessionId)) || 0) >= forceAt) return true;
    } catch {}
    return false;
  }

  function biliCharacterDir() {
    if (typeof resolveCharacterDir === 'function') {
      try { return String(resolveCharacterDir() || '') } catch { return '' }
    }
    return String(currentBiliCharacter()?.dir ?? '');
  }

  /** P58-R5：首轮/换段补 ≤3 本 B站 书单；空书单/没权限就是原样返回。 */
  function withBiliSkillHints(text) {
    if (!text) return text;
    const dir = biliCharacterDir();
    if (!dir) return text;
    try {
      const block = buildSkillHintBlock({
        characterDir: dir,
        scene: 'bili',
        sessionKey: sessionId,
        limit: SKILL_HINT.triggerLimit,
      });
      if (!block.text) return text;
      // 这条提示词马上就会投递；写失败不影响投递（commitSkillHints 自己吞异常）。
      commitSkillHints(dir, '', block);
      return `${text}\n\n${block.text}`;
    } catch {
      return text;
    }
  }

  /** 命令表来源：生产读当前角色 commands.json；单测可注入，不碰真数据。 */
  function biliCommandItems() {
    try {
      if (typeof listBiliCommands === 'function') {
        const value = listBiliCommands()
        if (Array.isArray(value)) return value
        if (Array.isArray(value?.items)) return value.items
        return []
      }
    } catch (error) {
      log(`[bili-whale] 读取命令表失败：${String(error?.message ?? error).slice(0, 120)}`)
      return []
    }
    const dir = biliCharacterDir()
    if (!dir) return []
    try { return readCommands(dir).items } catch { return [] }
  }

  function biliEventText(eventType, data = {}, opts = {}) {
    const dir = opts.characterDir || biliCharacterDir();
    if (!biliNeedsFull()) {
      const text = buildBiliResumePrompt({
        eventType, data, token: opts.principalToken || principalToken, characterDir: dir, config: opts.config || null,
      });
      log(`[bili-whale] 提示 variant=resume chars=${text.length}`);
      return text;
    }
    const full = withBiliSkillHints(buildBiliEventPrompt(eventType, data, { ...opts, characterDir: dir, primed: false }));
    log(`[bili-whale] 提示 variant=bootstrap chars=${full.length}`);
    return full;
  }

  function biliCommandText(command, opts = {}) {
    const dir = opts.characterDir || biliCharacterDir();
    // P52-F1-fix1：按需选路径 —— 未 primed/换段/上下文到线走完整布局（领行在最前、
    // COMMAND_PROMPT_MAX 放行，4921 字完整）；已 primed 的普通命令仍走短续接（≤2000），
    // 但命令 id/BV/目标/回写/身份都保留，不在 wakeForCommand 再 slice 命令。
    const primed = !biliNeedsFull();
    const doneAskIds = Array.isArray(opts.doneAskIds)
      ? opts.doneAskIds
      : recentDoneAskIds(biliCommandItems(), command?.id);
    const text = buildBiliCommandWakeText(command, {
      sessionId,
      token: opts.token || principalToken,
      characterDir: dir,
      config: opts.config || null,
      primed,
      toolLineText: toolLine(),
      doneAskIds,
      characterName: opts.characterName,
      owner: opts.owner,
    });
    log(`[bili-whale] 命令提示 variant=${primed ? 'resume' : 'bootstrap'} chars=${text.length}`);
    return primed ? text : withBiliSkillHints(text);
  }

  function biliWakeText(st, tools = '', orchestratorRef = null, token = '', configRef = null) {
    const dir = biliCharacterDir();
    if (!biliNeedsFull()) {
      const text = buildBiliResumePrompt({ eventType: 'wake', data: st, token, characterDir: dir, config: configRef });
      log(`[bili-whale] 唤醒 variant=resume chars=${text.length}`);
      return text;
    }
    const full = withBiliSkillHints(wakePrompt(st, tools, orchestratorRef, token, configRef));
    log(`[bili-whale] 唤醒 variant=bootstrap chars=${full.length}`);
    return full;
  }

  async function promptBili(args, signal, where = '叫醒') {
  try { const lifeCur = readCurrentCharacter(); if (lifeCur?.dir && isLifeSleeping(lifeCur.dir)) return { ok: false, skipped: 'sleep', code: 'LIFE_SLEEPING' }; } catch {}
    // P39-R6：到线交接 / 提醒。只在 prompt 边界做，不打断正在跑的回合。
    let nextArgs = args;
    let appliedHandoff = false;
    try {
      const cfgBili = subsystemsConfig(readUnified().config).bili;
      const chDir = biliCharacterDir();
      const tokens = Math.max(0, Number(getContextTokens(sessionId)) || 0);
      const budget = Math.max(20000, Number(cfgBili.contextBudgetTokens) || 300000);
      const forceAt = Math.max(budget, Number(cfgBili.forceAtTokens) || 350000);
      const handoffOn = cfgBili.handoffEnabled !== false;
      const autoHandoff = handoffOn && cfgBili.singleSession === false;
      let prefix = '';
      const desired = handoffOn && chDir ? readDesiredHandoff(chDir, { target: 'bili' }) : null;
      if (desired?.summary) {
        const moved = await rolloverBili({ summary: desired.summary, reason: 'requested' });
        if (moved.ok) {
          try { clearDesiredHandoff(chDir, { target: 'bili' }); } catch {}
          prefix = renderHandoffBlock({ ...moved.handoff, by: 'bili' });
          appliedHandoff = true;
        }
      } else if (autoHandoff && tokens >= forceAt) {
        const moved = await rolloverBili({
          summary: buildLiteHandoff({ label: 'B站', next: '按生物钟继续；先看收件箱和最近动态。' }),
          reason: 'auto-context',
        });
        if (moved.ok) { prefix = renderHandoffBlock({ ...moved.handoff, by: 'bili' }); appliedHandoff = true; }
      } else if (autoHandoff && tokens >= budget && Date.now() - Number(lastBiliNudgeAt) > 5 * 60_000) {
        lastBiliNudgeAt = Date.now();
        prefix = `【上下文】约 ${Math.round(tokens / 10000)} 万（提醒 ${Math.round(budget / 10000)} 万）：这一段告一段落时先写一句交接（home_subsystem(action="handoff", summary="上一段在做什么 / 卡在哪 / 下一步")）。`;
      }
      if (!prefix && pendingHandoff?.summary) { prefix = renderHandoffBlock({ ...pendingHandoff, by: 'bili' }); appliedHandoff = true; }
      if (prefix) {
        let content = nextArgs?.content;
        if (Array.isArray(content)) {
          content = content.map((part) => (part?.type === 'text' ? { ...part, text: `${prefix}\n\n${part.text ?? ''}` } : part));
        } else if (typeof content === 'string') {
          content = `${prefix}\n\n${content}`;
        }
        nextArgs = { ...(nextArgs ?? {}), content };
      }
      nextArgs = { ...(nextArgs ?? {}), sessionId };
    } catch (error) {
      log(`[bili-whale] 交接检查失败（不阻断叫醒）：${String(error?.message ?? error)}`);
    }
    if (tokenBudget?.block) {
      try {
        const gate = await tokenBudget.block('bili')
        if (gate?.blocked) {
          logBudgetBlocked(where, gate.message)
          const error = new Error(gate.message || 'B站今日 token 额度已到上限')
          error.code = 'token-budget-blocked'
          throw error
        }
      } catch (error) {
        if (error?.code === 'token-budget-blocked') throw error
        log(`[bili-whale] token 额度检查失败（${where}）：${String(error?.message ?? error).slice(0, 120)}`)
      }
    }
    const result = await ctx.sessionController.prompt(nextArgs, signal)
    if (result && result.ok !== false) {
      markBiliPrimed(true)
      try {
        const cfgNow = readUnified().config
        const dirNow = biliCharacterDir()
        if (dirNow && dailyPromptEnabled(cfgNow)
            && dailyManualDue({ characterDir: dirNow, surface: 'bili', now: Date.now(), config: cfgNow }).due) {
          const rawContent = nextArgs?.content
          const promptText = Array.isArray(rawContent)
            ? rawContent.map((part) => String(part?.text ?? '')).join('\n')
            : String(rawContent ?? '')
          markDailyManual({
            characterDir: dirNow, surface: 'bili', sessionId,
            hash: buildDailyManualHash(promptText), now: Date.now(), config: cfgNow,
          })
        }
      } catch {}
    }
    if (appliedHandoff) pendingHandoff = null
    return result
  }

  // ⚠️ 2026-10-18 大坑：插件跑在 DSH 的 **Electron** 里，`process.execPath` = DeepSeek Harness.exe ✗
  //   用主程序跑脚本时，B站 的 `gethistory` 返回**空数组**（nav 之类却正常 ✗）→ 直播间永远"听不见" ✗
  //   实测对照：真 node.exe 5 秒命中；主程序 25 秒 0 行 ✗
  //   → 必须找到 **真正的 node.exe**（DSH 自带的运行时）✓
  const NODE_EXE = findNodeExe()
  const NODE_ENV = { ...process.env }   // 真 node 不需要 ELECTRON_RUN_AS_NODE ✓

  // 每次调用都重读 config：设置页把 agent.sandbox 改成 workspace-write 后，下一 tick 生效。
  function ensurePermission(where = 'tick') {
    const target = String(config().agent?.sandbox || 'danger-full-access')
    const result = applySessionPermission(ctx, sessionId, target, (message) => log(message))
    if (!result.ok && result.reason !== 'session-not-active' && result.reason !== 'permission-services-unavailable') {
      log(`[权限] ${where} 无法自动设置 B站 会话权限：${result.reason}`);
    }
    return result
  }

  let modelApplied = false
  async function ensureModelSelection(where = 'tick') {
    if (modelApplied) return { ok: true, skipped: true }
    const parsed = parseModelSpec(model, provider)
    let chosen = { provider: parsed.provider, model: parsed.model }
    const wanted = ['low', 'high', 'max'].includes(String(effort)) ? String(effort) : ''
    if (!chosen.model && !wanted) { modelApplied = true; return { ok: true, skipped: true } }
    if (!chosen.provider || !chosen.model) {
      try {
        const info = await ctx.sessionController?.inspect?.(sessionId)
        const last = info?.modelSelection?.lastUsed || info?.projections?.values?.modelSelection?.lastUsed || null
        if (last) chosen = { provider: last.provider || chosen.provider, model: last.model || chosen.model }
      } catch {}
    }
    if (!chosen.provider || !chosen.model) return { ok: false, code: 'BILI_MODEL_ROUTE', error: '拿不到当前 B站 会话模型' }
    if (typeof ctx.sessionController?.selectModel !== 'function') return { ok: false, code: 'BILI_MODEL_UNSUPPORTED', error: 'DSH 不支持会话级模型选择' }
    try {
      const request = { sessionId, provider: chosen.provider, model: chosen.model }
      if (wanted) request.reasoningEffort = wanted
      await ctx.sessionController.selectModel(request)
      modelApplied = true
      log(`[bili-whale] 模型已设置：${chosen.provider}/${chosen.model}${wanted ? ` (${wanted})` : ''} · ${where}`)
      return { ok: true, provider: chosen.provider, model: chosen.model, effort: wanted }
    } catch (error) {
      log(`[bili-whale] 模型设置失败（${where}）：${String(error?.message ?? error).slice(0, 160)}`)
      return { ok: false, code: 'BILI_MODEL', error: String(error?.message ?? error) }
    }
  }

  // 会话创建事件是最可靠的时机：此时 session 对象已经存在，可以在第一句 prompt 之前
  // 把权限切成 danger-full-access；不用等 ensureSession 之后再猜 ctx.sessions 有没有同步。
  let permissionListenerOff = null
  try {
    if (typeof ctx.on === 'function') {
      permissionListenerOff = ctx.on('session/created', (session) => {
        if (!session || session.id !== sessionId) return
        try {
          const target = String(config().agent?.sandbox || 'danger-full-access')
          applySessionPermissionTo(ctx, session, target, (message) => log(message))
        } catch (error) {
          log(`[权限] session/created 处理失败：${String(error?.message ?? error)}`)
        }
      })
    }
  } catch (error) {
    log(`[权限] 注册 session/created 监听失败：${String(error?.message ?? error)}`)
  }

  const runBili = (args) => new Promise((resolve) => {
    execFile(NODE_EXE, [biliMjs, ...args], { timeout: 120_000, windowsHide: true, env: NODE_ENV }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout ?? ''), err: String(stderr ?? '') })
    })
  })

  let sessionReady = false
  let legacySessionNoticed = false
  // P52-F1：启动后对停滞的 running 命令自动重派一次（防重入；同一进程同一命令只试一次）。
  let staleRetryTimer = null
  let staleRetryDone = false
  let staleRetryRunning = false
  let staleRetryAttempts = 0
  const staleRetriedIds = new Set()

  function scheduleStaleCommandRetry(delayMs = 3000) {
    if (staleRetryDone || staleRetryTimer) return
    staleRetryTimer = setTimeout(() => {
      staleRetryTimer = null
      retryStaleBiliCommands('startup').catch(() => {})
    }, Math.max(0, Number(delayMs) || 0))
    staleRetryTimer.unref?.()
  }

  /**
   * 0163 这类命令在重启前已经派成 running，但没有心跳、updatedAt 超过 5 分钟：
   * 启动/ensureSession 后补派一次，避免“主循环知道、B站 却没跑”。
   * 只做一次；失败留给命令表/主人处理，不刷屏。
   */
  async function retryStaleBiliCommands(where = 'startup') {
    if (staleRetryRunning || staleRetryDone) return { ok: true, skipped: true }
    staleRetryRunning = true
    try {
      const ready = await ensureSession()
      if (ready?.ok === false) {
        log(`[bili-whale] 停滞命令重派暂缓（${where}）：会话未就绪`)
        return { ok: false, error: ready?.error || 'B站会话未就绪' }
      }
      const stale = pickStaleBiliRunningCommands(biliCommandItems())
      const sent = []
      let retryLater = false
      staleRetryAttempts += 1
      for (const command of stale) {
        if (staleRetriedIds.has(command.id)) continue
        staleRetriedIds.add(command.id)
        const result = await wakeForCommand(command)
        if (result?.ok) sent.push(command.id)
        else {
          // 正在生物钟/另一条命令叫醒，或 DSH 会话还在初始化：不能算“已重派”，稍后再来。
          const retryable = result?.code === 'BILI_COMMAND_BUSY'
            || (result?.code === 'BILI_COMMAND_WAKE' && staleRetryAttempts < 3)
          if (retryable) {
            staleRetriedIds.delete(command.id)
            retryLater = true
          }
          log(`[bili-whale] 停滞命令重派失败 ${command.id}：${result?.error || result?.code || '未知'}`)
        }
      }
      if (retryLater) {
        staleRetryDone = false
        scheduleStaleCommandRetry(30_000)
      } else {
        staleRetryDone = true
      }
      if (stale.length) {
        log(`[bili-whale] 启动重派停滞命令 ${sent.length}/${stale.length}：${stale.map((item) => item.id).join('、')}${retryLater ? '（稍后补一次）' : ''}`)
      }
      return { ok: true, sent, stale: stale.map((item) => item.id), retryLater }
    } catch (error) {
      log(`[bili-whale] 停滞命令重派异常（${where}）：${String(error?.message ?? error).slice(0, 160)}`)
      return { ok: false, error: String(error?.message ?? error) }
    } finally {
      staleRetryRunning = false
    }
  }

  /** 兼容 ctx 直接注入 / ctx.get() 两种宿主 API 暴露方式。 */
  function service(name) {
    try { const found = ctx?.[name]; if (found) return found } catch {}
    try { return ctx?.get?.(name) } catch { return undefined }
  }

  /**
   * 新会话走 workspaceId（DSH 里 workspaceId 与 cwd 互斥）。
   * 只有旧版 DSH 完全没有 workspaceController 时，才退回专用 cwd。
   * 老用户已经存在的未分组会话不强行迁移：DSH 没有公开 attach API，重建会丢上下文。
   */
  /**
   * B站会话需要本地工具（bili.mjs/文件），优先 DSH 的 standard preset；
   * 没有 standard 时退回 DSH 当前 default。都没有则不传 preset（旧版行为）。
   */
  async function resolveBiliAgentPreset() {
    const explicit = String(agentPreset ?? '').trim()
    const servicePresets = service('agentPresets')
    let list = []
    if (servicePresets) {
      try {
        const rows = typeof servicePresets.list === 'function' ? await servicePresets.list() : null
        list = Array.isArray(rows) ? rows : (Array.isArray(rows?.presets) ? rows.presets : [])
      } catch (error) {
        log(`[bili] 读取 DSH preset 清单失败：${String(error?.message ?? error)}`)
      }
    }
    if (explicit) {
      if (!list.length) return explicit
      if (list.some((item) => String(item?.id ?? '') === explicit)) return explicit
      log(`[bili] preset ${explicit} 未安装，回落标准 preset；请重启 DSH 或跑 setup-dsh`)
    }
    if (!servicePresets) return ''
    try {
      const standard = list.find((item) => String(item?.id ?? '') === 'standard')
      if (standard) return 'standard'
      const marked = list.find((item) => item?.isDefault === true)
      if (marked?.id) return String(marked.id)
      if (list[0]?.id) return String(list[0].id)
    } catch (error) {
      log(`[bili] 读取 DSH preset 清单失败：${String(error?.message ?? error)}`)
    }
    try {
      const id = String(servicePresets.defaultId ?? '').trim()
      if (id) return id
    } catch {}
    return ''
  }

  async function ensureBiliWorkspace(sessionId = '') {
    const controller = service('workspaceController')
    if (!controller?.create) return null
    const dir = workspacePath || cwd || path.join(QQ_STATE_DIR, 'bili-agents')
    return ensureSubsystemWorkspace({
      controller, dshHome: DSH_HOME, workspacePath: dir, title: workspaceTitle, sessionId,
      log: (message) => log(message),
    })
  }

  // ── P52-F1：B站 会话继承/复活（沿用主循环的 inherited/created/revived/contextSeen 语义）──
  //   R15 实测：DSH 刚重启时 inspect 偶发未就绪，旧代码立刻 create，结果 DSH 另建了一个
  //   339B 的 `session-xxxx` 空壳；本地仍提示旧 id，看起来像“她失忆/侧栏多空会话”。
  //   现在：inspect 先重试；本地记过同 id 就只能算“复活”，create 返回别的 id 时归档空壳、
  //   保留原会话、下一 tick 再试。历史遗留空壳只忽略、不删（用户数据）。
  const BILI_INSPECT_ATTEMPTS = 5
  const BILI_INSPECT_INTERVAL_MS = 250

  function biliContextSeen(info) {
    if (!info || typeof info !== 'object') return null
    if (Array.isArray(info.events)) return info.events.length > 0
    const meta = info.meta && typeof info.meta === 'object' ? info.meta
      : info.header && typeof info.header === 'object' ? info.header : null
    if (meta) return Boolean(meta.createdAt || meta.turnCount || meta.messageCount)
    return null
  }

  async function inspectBiliSession(id) {
    try {
      if (typeof ctx.sessionController?.inspect !== 'function') {
        return { ok: false, info: null, error: 'DSH 没有 sessionController.inspect' }
      }
      const info = await ctx.sessionController.inspect(id)
      return { ok: true, info: info ?? {} }
    } catch (error) {
      return { ok: false, info: null, error: String(error?.message ?? error) }
    }
  }

  async function inspectBiliSessionWithRetry(id, attempts = BILI_INSPECT_ATTEMPTS, intervalMs = BILI_INSPECT_INTERVAL_MS) {
    let last = { ok: false, info: null }
    for (let i = 0; i < attempts; i += 1) {
      last = await inspectBiliSession(id)
      if (last.ok) return last
      if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
    return last
  }

  /** 本地是否记过这个会话（磁盘会话文件 / 子系统状态里的 primed id）→ create 只能是复活。 */
  function biliSessionKnown(id) {
    const wanted = String(id ?? '').trim()
    if (!wanted) return false
    try { if (typeof sessionExists === 'function') return sessionExists(wanted) === true } catch {}
    try {
      const cur = currentBiliCharacter()
      if (cur?.dir) {
        const st = readSubsystemState(cur.dir, cur.id)
        if (String(st?.biliPrimedSession ?? '') === wanted) return true
      }
    } catch {}
    try {
      const root = path.join(DSH_HOME, 'sessions')
      for (const group of fs.readdirSync(root, { withFileTypes: true })) {
        if (!group.isDirectory()) continue
        let files = []
        try { files = fs.readdirSync(path.join(root, group.name, wanted)) } catch { continue }
        if (files.some((name) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(name))) return true
      }
    } catch {}
    return false
  }

  /** 只归档“本次 create 误建出来的空壳”；历史空壳忽略不删。 */
  async function archiveBiliShell(shellId, reason = '') {
    const wanted = String(shellId ?? '').trim()
    if (!wanted) return false
    try {
      const controller = service('workspaceController')
      if (typeof controller?.archiveSession !== 'function') {
        log(`[bili] 空壳会话 ${wanted} 未归档（workspaceController 不可用）；保留数据${reason ? `：${reason}` : ''}`)
        return false
      }
      await controller.archiveSession({ sessionId: wanted })
      log(`[bili] 已归档本次误建的空壳会话 ${wanted}（不删数据）${reason ? `：${reason}` : ''}`)
      return true
    } catch (error) {
      log(`[bili] 空壳会话 ${wanted} 归档失败：${String(error?.message ?? error)}`)
      return false
    }
  }

  async function reuseBiliSession(info) {
    sessionReady = true;
    try { await ensureBiliWorkspace(sessionId); } catch (error) {
      log(`[bili] 工作区标题修复失败：${String(error?.message ?? error)}`)
    }
    if (!legacySessionNoticed) {
      legacySessionNoticed = true
      log('[bili] 生物钟会话已存在；复用当前工作区')
    }
    const permission = ensurePermission('inspect');
    if (!permission.ok && permission.reason === 'session-not-active') {
      await new Promise((resolve) => setTimeout(resolve, 80));
      ensurePermission('inspect-retry');
    }
    scheduleStaleCommandRetry()
    return {
      ok: true, sessionId, created: false, revived: false, inherited: true,
      contextSeen: biliContextSeen(info), ready: true,
    }
  }

  async function ensureSession() {
    if (sessionReady) {
      return { ok: true, sessionId, created: false, revived: false, inherited: true, contextSeen: null, ready: true }
    }
    const inherited = biliSessionKnown(sessionId)
    let createdNow = false
    let migrating = false
    try {
      const probe = await inspectBiliSessionWithRetry(sessionId)
      if (probe.ok) {
        const expectedCwd = String(workspacePath || cwd || '').trim();
        const existingCwd = String(
          probe.info?.cwd
          || probe.info?.projections?.values?.workingDirectory
          || probe.info?.projections?.values?.cwd
          || '',
        ).trim();
        if (!expectedCwd || !existingCwd || path.resolve(existingCwd) === path.resolve(expectedCwd)) {
          return await reuseBiliSession(probe.info)
        }
        // 真迁移（不是 inspect 抖动）：旧版会话绑在别的 cwd，DSH 不允许换 cwd，只能归档后新建。
        migrating = true
        log(`[bili] 旧会话工作区不匹配（${existingCwd}），归档后迁移到 ${expectedCwd}`);
        try { await ctx.sessionController.cancel({ sessionId }); } catch {}
        try { await service('workspaceController')?.archiveSession?.({ sessionId }); } catch {}
      } else if (inherited) {
        // 本地记过这个会话。DSH 没有 sessionController.inspect 时不能 create（会误建空壳）：
        // 现有会话直接复用；inspect 只是抖动/超时则仍走原有“create 复活/空壳检测”路径。
        if (String(probe.error || '').includes('没有 sessionController.inspect')) {
          log(`[bili] DSH 没有 sessionController.inspect；会话 ${sessionId} 按已有会话复用，不新建`)
          return await reuseBiliSession(null)
        }
        log(`[bili] 会话 ${sessionId} inspect 未就绪（${probe.error || '未知'}）；按已有会话重试，不新建`)
      }
      let workspaceId = null
      try {
        workspaceId = await ensureBiliWorkspace(sessionId)
      } catch (error) {
        log(`[bili] 创建/查找 B站工作区失败，先退回专用 cwd（本次不归组）：${String(error?.message ?? error)}`)
      }
      const params = biliSessionCreateParams({
        workspaceId,
        cwd: workspacePath || cwd || path.join(QQ_STATE_DIR, 'bili-agents'),
        agentPreset: await resolveBiliAgentPreset(),
      })
      let createdInfo = null
      try {
        createdInfo = await ctx.sessionController.create({ sessionId, ...params })
      } catch (error) {
        const message = String(error?.message ?? error)
        if (!/belongs to .* not /i.test(message)) throw error
        if (migrating) {
          // 旧版迁移：旧 id 仍被占用，换项目专用 id 新建（旧数据已归档，未删）。
          const fallbackId = `${sessionId}-project-${Date.now().toString(36)}`
          log(`[bili] sessionId 仍绑定旧工作区，改用 ${fallbackId}`)
          sessionId = fallbackId
          await ctx.sessionController.create({ sessionId, ...params })
          createdNow = true
        } else {
          // id 已被占用 = 会话存在：按复活处理，绝不另建空壳。
          const after = await inspectBiliSession(sessionId)
          sessionReady = true
          const permission = ensurePermission('ensureSession')
          if (!permission.ok && permission.reason === 'session-not-active') {
            await new Promise((resolve) => setTimeout(resolve, 80))
            ensurePermission('ensureSession-retry')
          }
          await ensureModelSelection('ensureSession')
          log(`[bili] 会话 ${sessionId} 已存在（create 返回占用）；按复活处理，不新建`)
          scheduleStaleCommandRetry()
          return {
            ok: true, sessionId, created: false, revived: true, inherited: true,
            contextSeen: after.ok ? biliContextSeen(after.info) : null, ready: true,
          }
        }
      }
      if (createdInfo !== null) {
        const createdId = String(
          createdInfo?.sessionId ?? createdInfo?.id ?? createdInfo?.session?.id ?? '',
        ).trim()
        if (!migrating && inherited && createdId && createdId !== sessionId) {
          // DSH 没复活旧 id，反而另建了空壳：归档空壳、保留原会话、下一 tick 重试。
          await archiveBiliShell(createdId, '应复活原会话')
          return {
            ok: false, code: 'BILI_SESSION_SHELL',
            error: `DSH 误建空壳会话 ${createdId}；已归档，保留原会话 ${sessionId}，下一 tick 重试`,
            sessionId, orphanSessionId: createdId,
          }
        }
        if (!migrating && inherited) {
          // create 回到原 id：按复活处理，看上下文还在不在。
          const after = await inspectBiliSession(sessionId)
          const contextSeen = after.ok ? biliContextSeen(after.info) : null
          sessionReady = true
          if (contextSeen === false) markBiliPrimed(false)
          const permission = ensurePermission('ensureSession')
          if (!permission.ok && permission.reason === 'session-not-active') {
            await new Promise((resolve) => setTimeout(resolve, 80))
            ensurePermission('ensureSession-retry')
          }
          await ensureModelSelection('ensureSession')
          log(`[bili] 会话 ${sessionId} 复活（${contextSeen === false ? '上下文为空，按首启补发' : '沿用已有上下文'}）`)
          scheduleStaleCommandRetry()
          return {
            ok: true, sessionId, created: false, revived: true, inherited: true,
            contextSeen, ready: true,
          }
        }
      }
      createdNow = true
      if (sessionTitle && typeof ctx.sessionController.rename === 'function') {
        try { await ctx.sessionController.rename({ sessionId, title: sessionTitle }) } catch {}
      }
    } catch (error) {
      // 不要在这里把 sessionReady 设成 true：创建失败要让下一 tick 重试，
      // 否则后续 prompt 会一直打到一个不存在的会话上。
      const message = String(error?.message ?? error);
      log(`[bili] 创建生物钟会话失败，下一 tick 重试：${message}`)
      return { ok: false, error: message }
    }
    sessionReady = true
    if (createdNow) markBiliPrimed(false)
    // 2026-10-23：新会话默认 workspace-write，在用户主目录下会因 WRITE_OWNER 起不了命令；
    // 创建/挂载后立刻按配置切到 danger-full-access（只影响这一个 B站 会话）。
    // inspect 之后 session 可能还没同步进 ctx.sessions，所以再补一次。
    const first = ensurePermission('ensureSession')
    if (!first.ok && first.reason === 'session-not-active') {
      await new Promise((resolve) => setTimeout(resolve, 80))
      ensurePermission('ensureSession-retry')
    }
    await ensureModelSelection('ensureSession')
    scheduleStaleCommandRetry()
    return {
      ok: true, sessionId, cwd: workspacePath || cwd || '',
      created: createdNow, revived: !createdNow && inherited, inherited,
      contextSeen: null, ready: true,
    }
  }

  let waking = false
  let wakingSince = 0
  let commandPending = false
  let commandPendingSince = 0

  /** 陈旧的叫醒标志强制复位；返回 true 表示可以继续。 */
  function resetStaleWakeFlags(where = 'tick') {
    const now = Date.now()
    if (waking && (!wakingSince || now - wakingSince > WAKE_TIMEOUT_MS)) {
      log(`[bili-whale] ${where}：生物钟叫醒标志已超过 ${Math.round(WAKE_TIMEOUT_MS / 1000)} 秒，强制复位`)
      waking = false
      wakingSince = 0
    }
    if (commandPending && (!commandPendingSince || now - commandPendingSince > WAKE_TIMEOUT_MS)) {
      log(`[bili-whale] ${where}：命令叫醒标志已超过 ${Math.round(WAKE_TIMEOUT_MS / 1000)} 秒，强制复位`)
      commandPending = false
      commandPendingSince = 0
    }
  }

  /** 一次叫醒的 AbortController + 超时定时器；done() 必须放 finally。 */
  function newWakeController() {
    const controller = new AbortController()
    const timer = setTimeout(() => { try { controller.abort() } catch {} }, WAKE_TIMEOUT_MS)
    timer.unref?.()
    return { signal: controller.signal, done: () => { try { clearTimeout(timer) } catch {} } }
  }

  async function tick() {
  // P74-R8：life=sleeping 时 B站调度不启动新回合/不执行新动作（事件仍可入队/状态）。
  try { const lifeCur = readCurrentCharacter(); if (lifeCur?.dir && isLifeSleeping(lifeCur.dir)) return { ok: true, skipped: 'sleep' }; } catch {}
    resetStaleWakeFlags('tick')
    if (waking) return
    if (commandPending) return                    // 主循环命令优先：命令叫醒期间不跑生物钟
    if (!ctx.sessionController) return           // 服务还没就绪 → 下一 tick 再来
    // P65-R18-fix52：明确的 B站 换段请求不能只等“下一条命令”——旧会话上下文已到线/被 block 时
    // 根本跑不出命令；tick 直接消费 desired handoff，先建新会话再继续。
    try {
      const chDir = (() => { try { return currentBiliCharacter()?.dir || ''; } catch { return ''; } })()
      const desired = chDir ? readDesiredHandoff(chDir, { target: 'bili' }) : null
      if (desired?.summary) {
        waking = true
        wakingSince = Date.now()
        const wakeCtl = newWakeController()
        try {
          const moved = await rolloverBili({ summary: desired.summary, reason: 'requested' })
          if (moved?.ok) {
            try { clearDesiredHandoff(chDir, { target: 'bili' }) } catch {}
            log(`[bili-whale] 按请求换段完成：${moved.handoff?.fromSession || '（无旧会话）'} -> ${moved.sessionId}`)
          } else {
            log(`[bili-whale] 按请求换段失败：${moved?.error || '未知原因'}`)
          }
        } catch (error) {
          log(`[bili-whale] 按请求换段异常：${String(error?.message ?? error)}`)
        } finally {
          wakeCtl.done()
          waking = false
          wakingSince = 0
        }
        return
      }
    } catch {}
    if (await budgetBlockedNow('生物钟叫醒')) return
    // 2026-10-23：每个 tick 都校正一次权限（会话可能在别处被切回 workspace-write）。
    ensurePermission('tick')
    const st = readState()
    const t = today()
    const currentSlot = (Array.isArray(st?.slots) ? st.slots : []).find((s) => s.id === st?.slotId)
    // C（2026-10-23）：窗口过了就记 missed，不补醒；也不让旧计划在窗口外迟到叫醒。
    if (currentSlot && !st.fired && currentSlot.status === 'pending' && Number(currentSlot.end) <= nowMin()) {
      markScheduleSlot(st, currentSlot.id, 'missed', nowMin())
      writeState({ ...st, slots: st.slots })
      log(`[bili-whale] 错过窗口 ${currentSlot.window}（${currentSlot.atText}）→ 记 missed，排下一趟`)
      await runBili(['night', 'plan'])
      return
    }

    // ①-0 掷到「不看」→ **也要叫醒她**（2026-10-18 主人定：醒或不醒都要写日记 ✓）
    //    以前这个分支只是被重算掉 ✗ → 那一趟等于什么都没发生、日记也没有 ✗
    // 2026-10-20 的诊断行（每次 tick 往 dm-tick-err.log 写一行 skip 判定）已在 P42-R4 删掉：
    // 631 行里没有一条真错误，纯噪音；这个文件现在只留真错（见下面 dm 轮询的 catch）。
    if (st && st.date === t && st.action === 'skip' && !st.fired && nowMin() >= Number(st.at ?? st.endAt ?? 0)) {
      waking = true
      wakingSince = Date.now()
      const wakeCtl = newWakeController()
      try {
        await ensureSession()
        const skipText = biliEventText(st.slotId ? 'skip-slot' : 'skip-night', {
          reason: st.reason ?? '',
          window: st.window ?? '?',
        }, {
          orchestrator,
          principalToken,
          characterDir: (() => { try { return readCurrentCharacter()?.dir || ''; } catch { return ''; } })(),
          log,
        });
        await promptBili(
          {
            requestId: `bili-whale-skip-${Date.now()}`,
            sessionId,
            mode: 'queue',
            content: [{
              type: 'text',
              text: skipText || `【B站事件】${st.slotId ? '轻醒' : '整晚不看'}（${st.reason ?? ''}；窗口 ${st.window ?? '?'}）`,
            }],
          },
          wakeCtl.signal,
        )
        const slots = Array.isArray(st.slots) ? st.slots : []
        if (st.slotId) markScheduleSlot(st, st.slotId, 'skipped', nowMin())
        writeState({
          ...st,
          slots,
          fired: true,
          done: st.slotId ? false : true,   // 新排程只结束当前 slot；旧格式才结束全天
          wakes: Number(st.wakes ?? 0) + 1,
        })
        log(`[bili-whale] 这次轻醒 → 已叫醒 ta 写日记 · ${st.reason ?? ''}${st.slotId ? '（继续下一趟）' : ''}`)
      } catch (e) {
        log(`[bili-whale] 不看那晚叫醒失败：${String(e.message).slice(0, 120)}`)
      } finally {
        wakeCtl.done()
        waking = false
        wakingSince = 0
      }
      return
    }

    // ① 该重算的情形：没计划 / 跨天 / 上次已醒 / 排程走完 / 上一次轻醒已投递
    if (!st || st.date !== t || st.woke === true || st.done === true || !st.action
      || (st.action === 'skip' && st.fired === true)) {
      if (st && st.date === t && st.action === 'done') return   // 今天的次数用完了，别反复算
      const r = await runBili(['night', 'plan'])
      if (!r.ok) log(`[bili-whale] plan 失败：${(r.err || r.out).slice(0, 160)}`)
      return
    }

    if (st.action === 'wake' && !st.fired && nowMin() >= Number(st.at)) {
      waking = true
      wakingSince = Date.now()
      const wakeCtl = newWakeController()
      try {
        await ensureSession()
        await promptBili(
          {
            requestId: `bili-whale-${Date.now()}`,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: biliWakeText(st, TOOL_CMD, orchestrator, principalToken) }],
          },
          wakeCtl.signal,
        )
        const slots = Array.isArray(st.slots) ? st.slots : []
        if (st.slotId) markScheduleSlot(st, st.slotId, 'fired', nowMin())
        writeState({
          ...st,
          slots,
          fired: true,
          woke: true,
          done: false,
          wakes: Number(st.wakes ?? 0) + 1,
          watchWakes: (Number(st.watchWakes ?? 0) || 0) + 1,
          wokeAt: new Date().toISOString(),
        })
        log(`[bili-whale] 生物钟叫醒 · ${st.atText ?? ''}${st.window ? '（' + st.window + '）' : ''} · 第 ${Number(st.wakes ?? 0) + 1} 次`)
      } catch (e) {
        log(`[bili-whale] 叫醒失败：${String(e.message).slice(0, 160)}（下一 tick 重试）`)
      } finally {
        wakeCtl.done()
        waking = false
        wakingSince = 0
      }
    }
  }

  // ── 全天监听（2026-10-18 加）：插件自己轮询收件箱，有人找她就叫醒她 ────────────────
  // 为什么放这里：`listen.allDay` 只控制"守多久" ✓，但**没人启动 listener** ✗ —— 跟生物钟当初的病一样。
  // 现在插件每 listen.commentIntervalSec 秒看一眼「回复我的 / @我的」；有新东西就 prompt 她一次。
  const LSTATE = path.join(PLATFORM_DIR, LISTEN_STATE)
  const readL = () => { try { return JSON.parse(fs.readFileSync(LSTATE, 'utf8')) } catch { return null } }
  const writeL = (o) => { try { fs.mkdirSync(path.dirname(LSTATE), { recursive: true }); fs.writeFileSync(LSTATE, JSON.stringify(o, null, 2) + '\n') } catch {} }
  const inWindow = (cfg) => {
    const wins = Array.isArray(cfg?.night?.windows) ? cfg.night.windows : []
    const d = new Date(); const m = d.getHours() * 60 + d.getMinutes()
    return wins.some((w) => {
      const normalized = normalizeWindow(w)
      return normalized.ok && windowContains(normalized, m)
    })
  }

  let listening = false
  let lastListenAt = 0
  // 直播间监听（2026-10-18 加）：插件替主人管着 `danmaku await` ✓
  let liveProc = null
  let liveRetryAt = 0
  let liveWaking = false
  let liveStopping = false   // 主动停（关开关）→ 退出回调不要当成"异常退出" ✗
  // 2026-10-26：danmaku-await 目前是「未实现」（退出码 3）。看到一次就不再重试，
  // 免得每分钟白拉子进程、日志刷屏（要恢复：实现脚本后删掉这个开关，见 RISK R30）。
  let liveUnimplemented = false
  let liveRoomNow = ''       // 当前在听的房间号（用于检测"主人换了房间" ✓）
    // ── 私信监听（2026-10-19）──────────────────────────────────────
    //   只认主人那一个会话 ✓ 系统通知/陌生人一律忽略 ✗
    //   你不说话 = 没有新私信 = 不叫醒 = 零 token ✓（主人设计的低风险互动 ✓）
    let dmBusy = false
    let lastDmAt = 0
    // P6：身份注入只走段清单（command 阶段已含 persona/self/admin），不再段外拼。
    // 旧的三字段 personaLine 保留在历史里不再使用，避免和统一人设卡打架。

    // ── 工具链绝对路径（2026-10-20）──────────────────────────────────
    //   她的会话 cwd 是用户主目录，旧工具路径在那里根本不存在 ✗
    //   2026-10-20 实测：她在 D:\ / C:\ 里 glob 了一圈找 bili.mjs，还超时了 ✗ → 每条提示都带上路径 ✓
    const TOOL_CMD = `node "${biliMjs}"`
    const toolLine = () => '［工具］B站 操作只走 bili_cli(command=..., args=[...])；我没有本地 fs/pwsh，不找 bili.mjs / node 命令 ✗'

    async function dmTick() {
    if (commandPending) return
      if (!interactEnabled()) return
      if (dmBusy) return
      if (await budgetBlockedNow('私信叫醒')) return
      let cfg
      try { cfg = JSON.parse(fs.readFileSync(CFG_FILE_REF, "utf8")) } catch { cfg = {} }
      const L = cfg.listen ?? {}
      if (!L.dm) return
      if (Date.now() - lastDmAt < 5_000) return   // 2026-10-19：原来 60s 和定时器叠成双层节流 → 最坏 2 分钟 ✗ 改成 5s
      lastDmAt = Date.now()
      dmBusy = true
      try {
        // 2026-10-20（用户定）：listen.dmScope = 'all' 时**谁找她都叫醒她**（不只主人）
        const any = String(L.dmScope ?? "owner") === "all"
        const r = await runBili(["dm-await", "--once", "--json", ...(any ? ["--any"] : [])])
        const line = String(r.out ?? "").trim().split("\n").pop() ?? ""
        let j = null
        try { j = JSON.parse(line) } catch { j = null }
        if (!j?.hit) return
        const ownerMid = String(cfg.owner?.mid ?? "")
        // P77-S8：dm-await 已在输出前过滤一次；这里在解析后再过一次（双保险，防旧脚本/被改脚本绕过）。
        // 只放行 canDmReply（主人/管理员 ∪ 白名单；黑名单/陌生人/不可识别 MID 一律剔除），
        // 全被滤 → 无记忆、无主人在场 touch、无唤醒；--any 同样受约束。
        const accessPolicy = currentBiliAccessPolicy()
        const rawItems = any
          ? (j.items ?? [])
          : [{ mid: j.mid, name: j.name, text: j.text, ts: j.ts }]
        const items = rawItems.filter((it) => accessPolicy.canDmReply(it?.mid))
        if (!items.length) return
        // P26：B站私信进 B站自己的短时桶（bili-dm）；主人私信 isOwner=true，QQ 不可见。
        try {
          const dmDir = (() => { try { return readCurrentCharacter()?.dir || ''; } catch { return ''; } })()
          recordBiliDmEvents(dmDir, items, { ownerMid, policy: accessPolicy })
        } catch (error) {
          log(`[bili-dm-memory] 写入失败：${String(error?.message ?? error).slice(0, 160)}`)
        }
        // P18-R5：主人 B站 私信也算主人私聊在场；只记状态，不记正文。
        if (items.some((it) => String(it.mid) === ownerMid)) {
          try {
            touchOwnerPresence(QQ_STATE_DIR, {
              platform: 'bili',
              key: 'bili',
              ownerId: ownerMid,
              characterId: String(readCurrentCharacter()?.id ?? ''),
            })
          } catch {}
        }
        const block = items.slice(0, 5).map((it) => {
          const mine = String(it.mid) === ownerMid
          const who = `${it.name || "mid " + it.mid}（${it.mid}）`
          return mine
            ? `· 主人 ${who} 说：${String(it.text ?? "").slice(0, 300)}\n  → 直接回：\`dm --msg "…" --go\` ✓（不用审核）；而且要比平时更温柔：先回应关心、再答内容，不杠不顶嘴`
            : `· ${who} 说：${String(it.text ?? "").slice(0, 300)}\n  → 回：\`dm --to ${it.mid} --msg "…" --dry\` → \`--go\`（≤200 字 · 一人一天 3 条 · 一天共 12 条 · **只能回不能主动发** ✓）`
        })
        await ensureSession()
        const dmText = biliEventText('dm', {
          dmCount: items.length,
          dmHead: any ? '（范围：所有人）' : `${j.name}（mid ${j.mid}）刚给我发私信`,
          dmItems: block.join('\n'),
        }, {
          orchestrator,
          principalToken,
          characterDir: (() => { try { return readCurrentCharacter()?.dir || ''; } catch { return ''; } })(),
          log,
        });
        // P69-S1（D4 BE-24）：原来 `new AbortController().signal` 控制器没人持有、永不 abort，
        // 等于无效取消信号；改用和叫醒同一套 newWakeController()（WAKE_TIMEOUT_MS 后真 abort，
        // done() 清定时器）。
        const dmWake = newWakeController()
        try {
          await promptBili({
            requestId: `bili-whale-dm-${Date.now()}`,
            sessionId,
            mode: "queue",
            content: [{
              type: "text",
              text: dmText || `【私信】${items.length} 条新私信：${block.join('\n')}`,
            }],
          }, dmWake.signal)
        } finally {
          try { dmWake.done() } catch {}
        }
      } catch (e) {
        try { fs.appendFileSync(path.join(platformDir(), "dm-tick-err.log"), new Date().toISOString() + " " + (e?.stack ?? e) + "\n") } catch {}
      }
      finally { dmBusy = false }
    }

  async function listenTick() {
    if (commandPending) return
    if (!interactEnabled()) return
    if (listening) return
    if (await budgetBlockedNow('评论区倾听')) return
    let cfg
    try { cfg = JSON.parse(fs.readFileSync(CFG_FILE_REF, 'utf8')) } catch { cfg = {} }
    const listenerCfg = cfg.listen ?? {}
    if (listenerCfg.comment === false) return                    // 评论区监听关掉了 ✓
    // 下限 60 秒（2026-10-18 测试期曾临时放宽到 2 秒 ✓ 已还原 ✓ —— B站 接口经不起每 2 秒锤 ✗）
    const interval = Math.max(60, Number(listenerCfg.commentIntervalSec ?? 300)) * 1000
    if (Date.now() - lastListenAt < interval) return
    lastListenAt = Date.now()
    // 「全天」关掉时：只在她醒着的窗口里听（省 token / 更自然 ✓）
    if (!listenerCfg.allDay && !inWindow(cfg)) return
    listening = true
    try {
      const cred = JSON.parse(fs.readFileSync(CRED_REF, 'utf8'))
      const H = makeHeaders(cred)
      const since = Number(readL()?.lastSeen ?? 0)
      const items = []
      // P69-S1（D4 BE-24）：两条拉取都加本地兜底并记日志——此前 reply 完全没有 try，
      // at 是空 catch，失败只靠最外层定时器 .catch(() => {}) 吞掉，排查时看不到原因。
      try {
        items.push(...(await pullFeed('reply', { headers: H, pages: 1 })).items)
      } catch (error) {
        log(`[bili-whale] 拉取「回复」失败（继续看 @）：${String(error?.message ?? error).slice(0, 160)}`)
      }
      if (String(listenerCfg.scope ?? 'both') !== 'reply') {
        try {
          items.push(...(await pullFeed('at', { headers: H, pages: 1 })).items)
        } catch (error) {
          log(`[bili-whale] 拉取「@」失败（继续用回复）：${String(error?.message ?? error).slice(0, 160)}`)
        }
      }
      // P77-S8：pullFeed 已过滤；listenTick 再按同一策略过滤一次（黑名单 → 不计 fresh/who/唤醒）。
      // 白名单只管私信回复，评论区「回复我的 / @我的」不受白名单影响（黑名单除外）。
      const listenPolicy = currentBiliAccessPolicy()
      const visibleItems = listenPolicy.filterItems(items, (x) => x?.mid)
      // 第一次跑：只把"现在"当基线，不把历史回复全倒一遍 ✓
      if (!since) { writeL({ lastSeen: Math.floor(Date.now() / 1000) }); listening = false; return }
      const fresh = visibleItems.filter((x) => Number(x.t) > since && (!listenerCfg.onlyOwner || String(x.mid) === String(cfg.owner?.mid ?? '')))
      if (!fresh.length) { listening = false; return }
      fresh.sort((a, b) => a.t - b.t)
      const who = fresh.map((x) => `${x.who}（${x.kind === 'at' ? '@' : '回复'}）`).join('、')
      const limits = limitsNow()
      await ensureSession()
      const listenText = biliEventText('listen', {
        freshCount: fresh.length,
        who,
        ownerMid: cfg.owner?.mid ?? '（未配置）',
        replyDaily: limits.replyDaily,
        mineDaily: limits.mineDaily,
        minePerPerson: limits.minePerPerson,
      }, {
        orchestrator,
        principalToken,
        characterDir: (() => { try { return readCurrentCharacter()?.dir || ''; } catch { return ''; } })(),
        log,
      });
      const listenWake = newWakeController()
      try {
        await promptBili(
          {
            requestId: `bili-whale-listen-${Date.now()}`,
            sessionId,
            mode: 'queue',
            content: [{
              type: 'text',
              text: listenText || `【有人找我】${fresh.length} 条新消息：${who}。`,
            }],
          },
          listenWake.signal,
        )
      } finally {
        try { listenWake.done() } catch {}
      }
      writeL({ lastSeen: Math.max(...fresh.map((x) => Number(x.t))) })
      log(`[bili-whale] 监听命中 ${fresh.length} 条（${who}）→ 已叫醒`)
    } catch (e) {
      log(`[bili-whale] 监听失败：${formatListenError(e)}`)
    } finally {
      listening = false
    }
  }

  // ── 直播间监听：起一个 `danmaku await` 子进程；它命中就退出（自带契约）→ 叫醒她 → 再挂上 ──
  // 为什么放独立循环：tick() 会在"今天 done"时提前 return ✗，直播间不能跟着停 ✓
  async function liveTick() {
    if (commandPending) return
    if (!interactEnabled()) {
      if (liveProc !== null) {
        liveStopping = true
        try { liveProc.kill() } catch {}
        liveProc = null
        liveRetryAt = 0
        log('[bili-whale] 直播间监听已停（沉默逛开启 ✓）')
      }
      return
    }
    // ⚠️ 2026-10-18 主人定：直播间是**独立开关** —— 点开就开始、关掉就停（不受作息影响 ✓）
    if (ctx.sessionController) {
      let cur = {}
      try { cur = JSON.parse(fs.readFileSync(CFG_FILE_REF, 'utf8')) } catch {}
      if (!cur.listen?.live && liveProc !== null) {           // 开关被关掉 → 立刻停子进程 ✓
        liveStopping = true
        try { liveProc.kill() } catch {}
        liveProc = null
        liveRetryAt = 0
        log('[bili-whale] 直播间监听已停（开关关掉了 ✓）')
        return
      }
      // 2026-10-18 加：**换了房间号** → 也要立刻换线（以前只认开关 ✗ 换房间还在听老房间 ✗）
      const wantRoom = String(cur.listen?.liveRoom ?? '').trim()
      if (liveProc !== null && wantRoom && liveRoomNow && wantRoom !== liveRoomNow) {
        liveStopping = true
        try { liveProc.kill() } catch {}
        liveProc = null
        liveRetryAt = 0
        log(`[bili-whale] 直播间换房间：${liveRoomNow} → ${wantRoom}（立刻重挂 ✓）`)
        liveRoomNow = ''
        return
      }
    }
    if (liveProc !== null || liveWaking || liveRetryAt > Date.now()) return
    if (!ctx.sessionController) return
    if (await budgetBlockedNow('直播间叫醒')) return
    let cfg = {}
    try { cfg = JSON.parse(fs.readFileSync(CFG_FILE_REF, 'utf8')) } catch {}
    const L = cfg.listen ?? {}
    const room = String(L.liveRoom ?? '').trim()
    if (!L.live || !room) return
    if (liveUnimplemented) return

    // ⚠️ `danmaku-await.mjs` 是独立脚本（不走 bili.mjs 的 danmaku 子命令 ✗ —— 那是 pre/send/live ✓）
    const awaitScript = path.join(path.dirname(biliMjs), 'commands', 'danmaku-await.mjs')
    const args = [awaitScript, '--room', room]
    if (String(L.liveScope ?? 'owner') === 'owner' && cfg.owner?.mid) args.push('--operator-uid', String(cfg.owner.mid))
    liveProc = execFile(NODE_EXE, args, {   // ⚠️ 必须真 node（主程序会让 gethistory 返回空 ✗）
      // ⚠️ 千万不要写 `timeout: 0` ✗ —— 实测它会把子进程立刻 SIGTERM 掉（探针验过 ✓）；
      //   直播间监听本来就是长驻的，**不设 timeout** 才对 ✓
      windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: NODE_ENV,
      cwd: path.dirname(biliMjs),   // 脚本按相对路径找 lib/，必须给 cwd ✓
    }, (err, stdout, stderr) => {
      liveProc = null
      if (liveStopping) { liveStopping = false; return }   // 那是我们主动停的 ✓ 不算异常 ✗
      // 退出码 3 = 脚本自己声明「未实现」：记一条日志后不再重试（RISK R30）。
      if (err?.code === 3 || /未实现/.test(String(stderr ?? ''))) {
        liveUnimplemented = true
        console.error('[scheduler] 直播间监听未实现（danmaku-await 退出 3）：已停止重试；实现后再打开 listen.live')
        return
      }
      const out = String(stdout ?? '')
      // ⚠️ 2026-10-18 修真 bug：`danmaku-await` 命中时打印的是 **AWAIT_HIT** ✗
      //   我原来等的是 DANMAKU_HIT ✗ → 听见了也认不出 → 一直"退出/重挂"
      if (/AWAIT_HIT|DANMAKU_HIT/.test(out)) {
        // P77-S8（边界 B-01）：直播间监听目前未实现（danmaku-await 退出 3，正常走不到这里）。
        // 将来恢复实现时，唤醒行必须带可靠 uid=（发送者 mid）。这里在进入模型/唤醒前按名单过滤：
        //   · uid 缺失/非数字 → 无法确认是否黑名单 → 不唤醒（fail-closed，并记日志）
        //   · uid 在黑名单 → 丢弃该行，不进入唤醒文案；全是黑名单/不可识别 → 不唤醒
        const livePolicy = currentBiliAccessPolicy()
        const hitLines = out.split('\n').map((s) => s.trim()).filter((s) => /AWAIT_HIT|DANMAKU_HIT|@/.test(s))
        const safeLines = []
        let droppedUnidentified = 0
        let droppedBlacklisted = 0
        for (const line of hitLines) {
          const uidMatch = /\b(?:uid|mid)=([^\s,;]+)/i.exec(line)
          const uid = uidMatch ? uidMatch[1] : ''
          if (!/^[1-9]\d{0,19}$/.test(uid)) { droppedUnidentified += 1; continue }
          if (livePolicy.isBlacklisted(uid)) { droppedBlacklisted += 1; continue }
          safeLines.push(line)
        }
        if (!safeLines.length) {
          log(`[bili-whale] 直播间命中行全部被名单/不可识别过滤（黑名单 ${droppedBlacklisted} · 无可靠 uid ${droppedUnidentified}）→ 不唤醒`)
          liveRetryAt = Date.now() + 2_000
          return
        }
        liveWaking = true
        const lines = safeLines.slice(-3).join(' / ').slice(0, 300)
        ;(async () => {
          try {
            await ensureSession()
            const liveText = biliEventText('live', {
              line: lines || '（看输出）',
            }, {
              orchestrator,
              principalToken,
              characterDir: (() => { try { return readCurrentCharacter()?.dir || ''; } catch { return ''; } })(),
              log,
            });
            const liveWake = newWakeController()
            try {
              await promptBili({
                requestId: `bili-whale-live-${Date.now()}`,
                sessionId,
                mode: 'queue',
                content: [{
                  type: 'text',
                  text: liveText || `【直播间有人叫我】${lines || '（看输出）'}`,
                }],
              }, liveWake.signal)
            } finally {
              try { liveWake.done() } catch {}
            }
            log(`[bili-whale] 直播间命中 → 已叫醒 · ${lines.slice(0, 80)}`)
          } catch (e) {
            log(`[bili-whale] 直播间叫醒失败：${String(e.message).slice(0, 120)}`)
          } finally {
            liveWaking = false
            // 2026-10-18 主人定：**监听到就回（实时）** ✓ —— 回复完 2 秒就重新挂上 ✗ 不再冷却 2 分钟
            liveRetryAt = Date.now() + 2_000
          }
        })()
      } else {
        // 退出但没命中 → 把"怎么退的"记全（2026-10-18：以前只记一句话，排不动 ✗）
        // 退避 12 秒（2026-10-18 改：原来 60 秒，外部误杀一次要等一分钟以上才回来 ✗）
        const tail = String(out ?? '').trim().split('\n').slice(-2).join(' | ').slice(-200)
        const why = [
          err ? `code=${err.code ?? '?'} signal=${err.signal ?? '?'}` : 'code=0',
          String(stderr ?? '').trim().slice(0, 150),
          tail,
        ].filter(Boolean).join(' · ')
        log(`[bili-whale] 直播间监听退出：${why}（12 秒后重挂）`)
        liveRetryAt = Date.now() + 12_000
      }
    })
    liveRoomNow = room   // 记下"现在听的是哪个房间" → 主人换房间时靠它检测 ✓
    log(`[bili-whale] 直播间监听已挂上（房间 ${room} · ${String(L.liveScope ?? 'owner') === 'owner' ? '只回主人' : '只回@ta 的'}）✓`)
  }

  // ── 四类动态的定点提醒 + 补发（2026-10-21 加，当晚扩成"错过就补"）──────
  //   正常：按设置页的 slot 到点提醒（默认 08/12/16/20）
  //   补发：重启后发现今天有类错过了时段 → **一次只提醒一类**，两条之间隔 dynamics.gapMin
  //   （`daily-nudge.json` 记每类最近一次提醒，gapMin 内不重复吵她 ✓）
  async function dynTick() {
    if (commandPending) return
    if (!interactEnabled()) return
    if (!ctx.sessionController) return
    if (await budgetBlockedNow('动态提醒')) return
    const cfgNow = config()
    const KINDS_NOW = kindsNow(cfgNow)
    const gapMs = Math.max(5, dynamicsGapMin(cfgNow)) * 60_000
    const L = limitsNow()
    const now = new Date()
    const h = now.getHours() + now.getMinutes() / 60
    const NUDGE = path.join(dshHome, 'daily-nudge.json')
    let ns = {}
    try { ns = JSON.parse(fs.readFileSync(NUDGE, 'utf8')) } catch {}
    let dstate = {}
    try { dstate = JSON.parse(fs.readFileSync(path.join(PLATFORM_DIR, 'daily-dynamic.json'), 'utf8')) } catch {}
    // 最近一次真发出去的动态（用来保证补发之间有 30 分钟）
    const lastPost = Object.values(dstate ?? {})
      .map((s) => new Date(s?.at ?? 0).getTime())
      .filter((t) => Number.isFinite(t) && t > 0)
      .sort((a, b) => b - a)[0] ?? 0
    if (lastPost && Date.now() - lastPost < gapMs) return

    // ── 23:00 待审清单（2026-10-21 用户定：晚上回来审"疑似攻击/阴阳"那些）────
    if (h >= 23 && h < 23.2) {
      const akey = `${today()}:attack-review`
      if (!ns[akey]) {
        const n = attackPending()
        ns[akey] = new Date().toISOString()
        try { fs.writeFileSync(NUDGE, JSON.stringify(ns, null, 2)) } catch {}
        if (n > 0) {
          try {
            await ensureSession()
            const attackText = biliEventText('attack', { pending: n }, {
              orchestrator,
              principalToken,
              characterDir: (() => { try { return readCurrentCharacter()?.dir || ''; } catch { return ''; } })(),
              log,
            });
            const reviewWake = newWakeController()
            try {
              await promptBili({
                requestId: `bili-whale-review-${Date.now()}`,
                sessionId,
                mode: 'queue',
                content: [{
                  type: 'text',
                  text: attackText || `【该审了】今天攒了 ${n} 条待审。`,
                }],
              }, reviewWake.signal)
            } finally {
              try { reviewWake.done() } catch {}
            }
            log(`[bili-whale] 23:00 待审提醒（${n} 条）`)
          } catch (e) { log(`[bili-whale] 待审提醒失败：${String(e.message).slice(0, 100)}`) }
          return
        }
      }
    }

    // ── 搭话额度"催进度"（2026-10-21 用户要"每天用完"）──────────────
    //   16:00 之后如果还没搭够，每 90 分钟提醒她一次，直到用完 ✓
    if (h >= 16) {
      const used = taToday()
      const left = L.taDaily - used
      if (left > 0) {
        const tkey = `${today()}:ta-nudge`
        const last = ns[tkey] ? new Date(ns[tkey]).getTime() : 0
        if (!last || Date.now() - last > 90 * 60_000) {
          ns[tkey] = new Date().toISOString()
          try { fs.writeFileSync(NUDGE, JSON.stringify(ns, null, 2)) } catch {}
          try {
            await ensureSession()
            const taText = biliEventText('ta', {
              used,
              daily: L.taDaily,
              left,
            }, {
              orchestrator,
              principalToken,
              characterDir: (() => { try { return readCurrentCharacter()?.dir || ''; } catch { return ''; } })(),
              log,
            });
            const taWake = newWakeController()
            try {
              await promptBili({
                requestId: `bili-whale-ta-${Date.now()}`,
                sessionId,
                mode: 'queue',
                content: [{
                  type: 'text',
                  text: taText || `【搭话进度】今天才搭了 ${used}/${L.taDaily} 条，还差 ${left} 条。`,
                }],
              }, taWake.signal)
            } finally {
              try { taWake.done() } catch {}
            }
            log(`[bili-whale] 搭话催进度：${used}/${L.taDaily}`)
          } catch (e) { log(`[bili-whale] 搭话提醒失败：${String(e.message).slice(0, 100)}`) }
          return
        }
      }
    }

    if (!dynamicsEnabled(cfgNow)) return
    for (const [kind, k] of Object.entries(KINDS_NOW)) {
      if (k.enabled === false) continue                     // 设置页关掉这一类
      if (dstate?.[kind]?.date === today()) continue      // 今天已发
      if (h < Number(k.slot)) continue                    // 还没到点
      // 2026-10-21 用户定：**过了本类时段只有上线日才补**，明天起照常（错过就等明天）
      const inSlotNow = slotOf(kind, now, KINDS_NOW)
      if (!inSlotNow && today() !== CATCHUP_DAY) continue
      const key = `${today()}:${kind}`
      const lastNudge = ns[key] ? new Date(ns[key]).getTime() : 0
      if (lastNudge && Date.now() - lastNudge < gapMs) continue
      ns[key] = new Date().toISOString()
      try { fs.writeFileSync(NUDGE, JSON.stringify(ns, null, 2)) } catch {}

      // 还在本类时段里 → 正常提醒；已经过了（只有上线日）→ 补发口吻（必须带 --catchup）
      const inSlot = inSlotNow
      try {
        await ensureSession()
        const slotText = `${String(k.slot).padStart(2, '0')}:00`
        const dailyText = biliEventText(inSlot ? 'dynamic-slot' : 'dynamic-catchup', {
          slot: slotText,
          kind,
          kindLabel: `${k.n} 类 · ${k.label}`,
          minLen: k.minLen,
          maxLen: k.maxLen,
          pinLine: pinOf(kind) ? `0) ⭐ 今天这条**主人已经拍板**：${pinOf(kind)}（别再自己挑了，直接用这个）` : '',
          noteLine: noteOf(kind) ? `0.5) ⭐ **主人给的要点，必须写进正文**：${noteOf(kind)}` : '',
          pickLine: kind === 'best'
            ? '`score --best` 看今天最高分那条；还没记分就先 `score <BV> --score N` 记上'
            : `\`gamefeed${kind === 'game' ? '' : ' --for ' + kind}\` 看候选 → 挑 2~3 条 debrief，选一条真的做得好的`,
          prefixLine: k.prefix
            ? `⚠️ 开头必须是固定前缀：${k.prefix}（脚本会自动补）`
            : '⚠️ 这类当前**不添加固定前缀**：正文直接从内容开始（留空）',
        }, {
          orchestrator,
          principalToken,
          characterDir: (() => { try { return readCurrentCharacter()?.dir || ''; } catch { return ''; } })(),
          log,
        });
        const dailyWake = newWakeController()
        try {
          await promptBili({
            requestId: `bili-whale-daily-${kind}-${Date.now()}`,
            sessionId,
            mode: 'queue',
            content: [{
              type: 'text',
              text: dailyText || `【${inSlot ? '该发动态了' : '补发'}】${slotText} —— ${k.n} 类 · ${k.label}`,
            }],
          }, dailyWake.signal)
        } finally {
          try { dailyWake.done() } catch {}
        }
        log(`[bili-whale] 动态提醒 · ${kind}（${inSlot ? '到点' : '补发'}）`)
      } catch (e) {
        log(`[bili-whale] 动态提醒失败：${String(e.message).slice(0, 120)}`)
      }
      return   // 一次只提醒一类 ✓
    }
  }

  /**
   * 主循环命令叫醒：优先于生物钟。命令执行完由 B站 用 home_command(ask) 问主循环
   * 是否结束本轮；这里只负责把命令送达，不归档/不潜水。
   */
  async function wakeForCommand(command) {
    if (!command?.id) return { ok: false, code: 'BILI_COMMAND_ID', error: '缺少命令 id' }
    resetStaleWakeFlags('wakeForCommand')
    if (waking || commandPending) return { ok: false, code: 'BILI_COMMAND_BUSY', error: 'B站正在生物钟/命令叫醒，稍后重试' }
    commandPending = true
    commandPendingSince = Date.now()
    const wakeCtl = newWakeController()
    try {
      await ensureSession()
      // P52-F1：不再把完整命令提示截到 2000 —— 领行在最前，上限 COMMAND_PROMPT_MAX。
      const prompt = biliCommandText(command, {
        token: principalToken,
        characterDir: biliCharacterDir(),
        doneAskIds: recentDoneAskIds(biliCommandItems(), command.id),
      })
      await promptBili({
        requestId: `bili-command-${command.id}-${Date.now()}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, wakeCtl.signal, '主循环命令')
      log(`[bili-whale] 主循环命令已叫醒：${command.id}（提示 ${prompt.length} 字）`)
      return { ok: true, sessionId, commandId: command.id, chars: prompt.length }
    } catch (error) {
      const aborted = wakeCtl.signal.aborted
      log(`[bili-whale] 主循环命令叫醒失败${aborted ? '（超时）' : ''}：${String(error?.message ?? error).slice(0, 160)}`)
      return { ok: false, code: aborted ? 'BILI_COMMAND_TIMEOUT' : 'BILI_COMMAND_WAKE', error: String(error?.message ?? error) }
    } finally {
      wakeCtl.done()
      commandPending = false
      commandPendingSince = 0
    }
  }

  const timer = setInterval(() => { tick().catch(() => {}) }, TICK_MS)
  // 一次性启动定时器单独收好：stop() 必须把它们也清掉，否则测试/卸载后进程
  // 仍被 8~25 秒后的回调吊着（Node 24 下强制 exit 还会撞 libuv 断言）。
  const startupTimers = [
    setTimeout(() => { tick().catch(() => {}) }, 8000),          // 启动 8 秒后先跑一次
    setTimeout(() => { dynTick().catch(() => {}) }, 12_000),
    setTimeout(() => { listenTick().catch(() => {}) }, 15_000),
    setTimeout(() => { dmTick().catch(() => {}) }, 25_000),
    setTimeout(() => { liveTick().catch(() => {}) }, 20_000),
    setTimeout(() => { retryStaleBiliCommands('startup-timer').catch(() => {}) }, 30_000),
  ]
  // 2026-10-21（用户定）：四类动态各有固定发布点 —— 到点叫她一次（08/12/16/20）
  const timerDyn = setInterval(() => { dynTick().catch(() => {}) }, 60_000)
  // 30 秒看一眼"到点没"（2026-10-18 测试期曾改 2.5 秒 ✓ 已还原 ✓），真正间隔由配置定 ✓
  const timer2 = setInterval(() => { listenTick().catch(() => {}) }, 30_000)
  const timerDm = setInterval(() => { dmTick().catch(() => {}) }, 20_000)   // 2026-10-19: 60s -> 20s, 私信要像聊天; 每次只是一个 get_sessions 请求 很轻
  const timer3 = setInterval(() => { liveTick().catch(() => {}) }, 60_000)     // 直播间：挂了就一直跑，断了自动重挂 ✓
  log(`[bili-whale] 自主生物钟已启动（每 ${TICK_MS / 1000}s tick · 会话 ${sessionId}）；监听 + 直播间监看都挂上了 ✓`)

  return {
    /** 设置页一保存就调它：清掉旧计划，下一次 tick 按新配置重算 ✓ */
    invalidate() {
      // ⚠️ 2026-10-18 修：以前直接删状态文件 → 把「今天已醒几次」也抹了 ✗
      //   现在只清**计划**，保留 `{ date, wakes }` ✓（tick 里 `!st.action` 会触发重算 ✓）
      try {
        const old = readState()
        if (old && old.date === today()) writeState({ date: old.date, wakes: Number(old.wakes ?? 0) })
        else fs.rmSync(STATE, { force: true })
      } catch {}
      lastListenAt = 0            // 监听间隔也立刻重读 ✓（改完全天/间隔马上生效）
      writeL({})                  // 重置基线 → 下次按"现在"重新算，不会把旧的倒出来 ✓
      tick().catch(() => {})
      listenTick().catch(() => {})
      dmTick().catch(() => {})
      // ⭐ 直播间是**单独开关**：保存设置就立刻生效（点开就跑 ✓ 关掉就停 ✓），不等下一轮定时器
      liveTick().catch(() => {})
    },
    stop() { clearInterval(timer); clearInterval(timer2); clearInterval(timer3); clearInterval(timerDyn); clearInterval(timerDm); for (const t of startupTimers) clearTimeout(t); if (staleRetryTimer) { clearTimeout(staleRetryTimer); staleRetryTimer = null } try { liveProc?.kill() } catch {} try { permissionListenerOff?.() } catch {} },
    /** 切角色时用：停定时器 + 取消当前 DSH 会话的在途回合，避免旧人格继续跑。 */
    async retire() {
      this.stop();
      try { await ctx.sessionController?.cancel?.({ sessionId }) } catch (error) { log(`[bili-whale] 取消旧会话失败：${error?.message ?? error}`) }
    },
    tick,
    wakeForCommand,
    retryStaleBiliCommands,
    listenTick,
    liveTick,
    ensureSession,
    status() {
      return {
        sessionId, ready: sessionReady, cwd: workspacePath || cwd || '', model, provider, effort,
        contextTokens: Math.max(0, Number(getContextTokens(sessionId)) || 0),
        handoffPending: Boolean(pendingHandoff?.summary),
      }
    },
  }
}
