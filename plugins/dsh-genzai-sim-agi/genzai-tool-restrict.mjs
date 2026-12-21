// GENZAI 子系统工具守卫：按 preset 的 profile 限制工具面。
//
// profile（见 tool-surface.mjs 的 PROFILES）：
//   main  —— 主循环：没有本地工具；只允许 home_* / web / ask / todo；拒绝全部 qq_*。
//   bili  —— B站：允许 bili_cli + home_* + host 状态 + web；拒绝全部 qq_* 和本地工具。
//   work  —— 工作 3 级（工作区内）：允许本地 shell/文件 + office + home_*；拒绝 qq_* 和 web。
//   work-safe —— 工作 2 级（工作区外安全）：不允许本地 shell/文件，只能 home_*（含 home_work_fs）。
//   work-danger —— 工作 1 级（工作区外危险）：允许本地 shell/文件 + office + home_*。
//   dev   —— 开发会话（P34-R6 的可选 genzai-dev）：fs/pwsh/检索/web/Office/技能/任务/子智能体，
//            藏掉子系统能力面与少用的编排工具。
//
// 注册期两件事：
//   1) 把该 profile 用不到的工具从 schema 隐藏（tools.restrict）；
//   2) 执行期白名单兜底（tools.guard）。
// 为什么两件都要：restrict 只影响“看得见”，guard 只影响“调得动”。只做 guard 会让模型
// 反复尝试被拒工具（P22 前主循环一次会话 36 个 qq_* + 8 个 office_* 都是这种），
// 只做 restrict 则挡不住跨层/晚注册的意外入口。
//
// P34-R2（2026-11-27）：隐藏失效的真实原因是“restrict 的 deny 标记会被重新注册冲掉”。
// MCP 重连 / 工具表重建后，DSH 重新登记工具，之前的 deny 不再有效；旧实现用 installed Set
// 记过“已装”就直接跳过 tools/change 重试，于是隐藏永久失效（实测主循环 13→54 个工具）。
// 现在改成：每次 tools/change 都全量重装（restrict 幂等），并给“restrict 自己触发的
// tools/change”加一个跟进上限，避免自触发死循环。
//
// 晚注册：MCP 工具往往在 preset apply 之后才注册，restrict 对未知名字会抛错。
// 因此逐个 try/catch，失败的等下一次 tools/change 再试；不能因为一个名字没注册就让整批失败
// （QQ 侧 2026-10-28 踩过这个坑）。
//
// 环境开关：GENZAI_TOOL_SURFACE=off 时只跳过 schema 隐藏，guard 仍然生效；
// 用于“怀疑隐藏了某个工具”时的一键排查/回滚，不需要改代码。
//
// 这不是正式沙箱；真正的边界是 preset 不挂载危险工具 + 执行期白名单 + 宿主审批。
import { RESTRICTED_TOOL_NAMES } from './qq-tool-restrict.mjs';
import { PROFILES, CUA_TOOL_NAMES, allowedToolFor, hiddenToolsFor, selfWorkToolDecision, intentToolDecision } from './tool-surface.mjs';
// P77-S6：能力开关/退役工具的最终“可见即可调”判断与 deny 合并走同一求值模块（与 MCP 注册期/页面同源）。
// 配置读 bridge.json（readQqConfig：模板默认 + 用户配置）——socialV2.tools / voice / sticker / wechat / localText 都在这里；
// 旧实现读 readUnified()（config.json）根本没有 socialV2/wechat，能力层永远看到默认值，会把已注册工具在守卫层拒掉。
import { runtimeAllowed, finalizeDenyList } from '../../src/tool-surface-runtime.js';
import { readQqConfig } from './lib/store.js';
function toolCapsNow() { try { return readQqConfig()?.config ?? {}; } catch { return {}; } }
// P62-R12：自选任务回合的硬白名单判据来自跨进程标记（宿主 supervisor 写，这里只读）。
import { selfWorkActiveFor } from '../../src/subsystems/self-work-active.js';
// P63-R5：自主意图回合的同类标记（默认关；只有意图唤醒时会置）。
import { intentActiveFor } from '../../src/subsystems/intent-active.js';
// P71-S8：电脑权限（DSH 自带 CUA）。无租约时 schema 隐藏 + 执行期拒绝；租约有效时只给主循环放行。
import { computerLeaseAllowsMain, evaluateCuaToolCall } from '../../src/computer-gate.js';
import { isLifeSleeping, pickCharacterDirForSession } from '../../src/life-gate.js';
import { readCurrentCharacter as readStoredCurrentCharacter, listCharacters as listStoredCharacters, characterPaths as storedCharacterPaths } from '../../src/character-persona.js';
import { readSubsystemState } from '../../src/subsystems/state.js';

/**
 * P74-R8：life.state=sleeping 时的执行期工具守卫（纯决策；返回 '' 放行或拒绝文案）。
 * 只放行：home_subsystem(status/wait/alarm-list/sleep/alarm-*) 与只读类 home_* 的读动作；
 * 其它一切（QQ/微信发送、B站/工作/画画/开发工具、CUA、命令表写入、inner-state 写入…）一律冻结。
 */
// P74-R9：多角色——按本次工具调用所属会话解析角色目录（各角色 state.sessions + main 会话名 char-<id>）；解析不到回退当前角色。
export function resolveLifeDirForToolCall(sessionId, { entries = [], currentDir = '' } = {}) {
  const hit = pickCharacterDirForSession(sessionId, entries);
  return hit || String(currentDir || '');
}
function collectLifeEntries() {
  const out = [];
  try {
    for (const c of (typeof listStoredCharacters === 'function' ? listStoredCharacters() : []) || []) {
      if (!c?.id) continue;
      let dir = '';
      try { dir = String(c.dir || storedCharacterPaths(c.id)?.dir || ''); } catch { dir = String(c.dir || ''); }
      if (!dir) continue;
      let sessions = [];
      try { const st = readSubsystemState(dir, c.id); sessions = Object.values(st?.sessions || {}).map(String).filter(Boolean); } catch {}
      out.push({ id: String(c.id), dir, sessions });
    }
  } catch {}
  return out;
}
export function sleepingToolDecision(toolName, args) {
  const name = String(toolName || '');
  if (name === 'home_subsystem') {
    const action = String(args?.action || 'status');
    if (['status', 'wait', 'alarm-list', 'sleep', 'alarm-add', 'alarm-update', 'alarm-cancel'].includes(action)) return '';
    return `LIFE_SLEEPING：角色正在睡眠，home_subsystem(action=${action}) 已冻结；可 alarm-list 看闹钟或 sleep 继续睡；醒来只有靠自己的闹铃到点或主人「立刻唤醒」`;
  }
  const readOnly = new Set(['home_inner_state', 'home_character_card', 'home_prompt', 'home_mailbox', 'home_memory_deep', 'home_memory_access']);
  if (readOnly.has(name)) {
    const action = String(args?.action || '').toLowerCase();
    if (!action || /^(read|list|today|status|view|show|search|get|recent|config|pending|inbox)/.test(action)) return '';
    return `LIFE_SLEEPING：角色正在睡眠，${name}(action=${action}) 会写入/改变状态，已冻结；醒来后再做`;
  }
  return `LIFE_SLEEPING：角色正在睡眠，工具 "${name}" 已冻结（没有执行、没有发送）；睡眠期间消息/事件只入队，醒来后再处理`;
}

export const name = 'genzai-tool-restrict';
export const inject = ['tools'];

function profileOf(config) {
  const value = String(config?.profile ?? '').trim().toLowerCase();
  return PROFILES.includes(value) ? value : 'main';
}

function surfaceDisabled() {
  return String(process.env.GENZAI_TOOL_SURFACE ?? '').trim().toLowerCase() === 'off';
}

export function apply(ctx, config = {}) {
  const profile = profileOf(config);
  // 只隐藏“这个 profile 用不到”的工具：RESTRICTED 是防全局层泄漏的兜底名单，
  // 但工作 1/3 级与开发会话本来就允许 read/pwsh/subagent —— 不能再给它们下 deny
  // （P34-R2 实测：旧写法会对工作也下发 read/pwsh 的 restrict，schema 与 guard 自相矛盾）。
  // P71-S8：主循环的 CUA 工具是否出现在 schema，取决于电脑权限租约当前是否有效（默认隐藏=fail-closed）。
  // 其它 profile 的 CUA 永远在 hidden 名单里（tool-scope 的 HIDE_BY_PROFILE 已登记）。
  function hiddenForCurrentLease() {
    const cfgNow = toolCapsNow();
    const base = surfaceDisabled()
      ? []
      : finalizeDenyList({ profile, config: cfgNow, baseHidden: RESTRICTED_TOOL_NAMES });
    if (profile !== 'main') return base;
    if (!computerLeaseAllowsMain({}).allowed) return base;
    return base.filter((toolName) => !CUA_TOOL_NAMES.includes(toolName));
  }
  let installing = false;
  let dirty = false;
  let timer = null;
  let lastFailure = '';
  // P36：每次 restrict() 都会 append 一层限制（返回 disposer），以前“全量重装”只加不卸，
  // 层数随 tools/change 无限增长，DSH 每次 view() 都要遍历全部层 → 宿主单核 100%。
  // 现在：新的一层装好后，立刻卸掉上一轮的层；层数恒定。
  let activeDisposers = [];

  function knownRestrictableNames() {
    try {
      const view = ctx.tools?.view?.();
      const names = view?.restrictableNames;
      return names instanceof Set ? names : null;
    } catch {
      return null;
    }
  }

  /**
   * 全量重装一次 deny。失败的名字只记一行（失败集合变化时才打），等下一次 tools/change 再试。
   * @param {boolean} followUp 是否是“被自己的 restrict 触发的跟进”，跟进 pass 不再继续排队。
   */
  function runPass(followUp = false) {
    if (installing) { dirty = true; return; }
    installing = true;
    dirty = false;
    const hidden = hiddenForCurrentLease();
    const failed = [];
    // 批量一次装完：每调一次 restrict 都会多一层，逐工具调用会把层数放大 100 倍。
    // 未知名字先按 view() 过滤，避免“一个晚注册的名字让整批失败”。
    const known = knownRestrictableNames();
    // P71-S8：CUA 工具由 CUA 提供方注册在 Agent 自己的 scope 里，不一定出现在本插件的
    // view().restrictableNames 里；DSH 0.3.0 的 restrict 对 deny 名单接受“尚未注册”的名字，
    // 所以 CUA 名字始终下发 deny（否则无租约时 schema 藏不住，只能靠 guard 兜底）。
    const names = known
      ? hidden.filter((tool) => known.has(tool) || CUA_TOOL_NAMES.includes(tool))
      : hidden.slice();
    if (known) {
      for (const tool of hidden) if (!known.has(tool) && !CUA_TOOL_NAMES.includes(tool)) failed.push(tool);
    }
    const next = [];
    if (names.length) {
      try {
        const dispose = ctx.tools.restrict({ deny: names });
        if (typeof dispose === 'function') next.push(dispose);
      } catch {
        // 没有 view()（旧宿主）或某个名字仍不可知：退回逐个，能装几个装几个。
        for (const tool of names) {
          try {
            const dispose = ctx.tools.restrict({ deny: [tool] });
            if (typeof dispose === 'function') next.push(dispose);
          } catch {
            failed.push(tool);
          }
        }
      }
    }
    // 先装新的，再卸旧的：限制不断档，层数也不涨。卸旧层可能触发 tools/change，
    // 用 installing 标记让监听器只置 dirty，不再排队。
    for (const dispose of activeDisposers) {
      try { dispose(); } catch {}
    }
    activeDisposers = next;
    installing = false;
    const key = failed.length ? `${failed.length}:${failed.slice(0, 3).join(',')}` : '';
    if (failed.length && key !== lastFailure) {
      lastFailure = key;
      console.error(
        `[genzai-tool-restrict] ${profile}: ${failed.length}/${hidden.length} 个工具当前未注册，`
        + `等 tools/change 补装（示例：${failed.slice(0, 6).join(', ')}）；执行期 guard 仍生效`,
      );
    }
    if (!failed.length) lastFailure = '';
    if (followUp) return;
    // restrict/卸层可能异步触发 tools/change：只跟一轮，且闸门放在 300ms 后。
    if (dirty && hidden.length) schedulePass(true, 300);
  }

  function schedulePass(followUp = false, delay = 200) {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      try { runPass(followUp); }
      catch (error) { console.error(`[genzai-tool-restrict] ${profile}: 补装限制失败：${String(error?.message ?? error)}`); }
    }, Math.max(0, Number(delay) || 0));
    timer.unref?.();
  }

  if (surfaceDisabled()) {
    console.error(`[genzai-tool-restrict] GENZAI_TOOL_SURFACE=off：${profile} 跳过 schema 隐藏（guard 仍生效）`);
  } else {
    runPass(false);
    // P71-S8：租约状态变化（授权/撤销/到期/空闲）→ 重新装隐藏层（schema 立刻跟上；执行期 guard 始终生效）。
    let leaseWasValid = profile === 'main' ? computerLeaseAllowsMain({}).allowed : false;
    let leaseTimer = null;
    if (profile === 'main') {
      leaseTimer = setInterval(() => {
        let nowValid = false;
        try { nowValid = computerLeaseAllowsMain({}).allowed; } catch { nowValid = false; }
        if (nowValid === leaseWasValid) return;
        leaseWasValid = nowValid;
        try { schedulePass(false, 30); } catch {}
      }, 1000);
      leaseTimer.unref?.();
    }
    if (typeof ctx.on === 'function') {
      try {
        ctx.on('tools/change', () => {
          // 每次工具表变化都要补 deny（重注册会冲掉标记），但先合并 200ms 内的连发。
          if (installing) { dirty = true; return; }
          try { schedulePass(false, 200); }
          catch (error) { console.error(`[genzai-tool-restrict] ${profile}: tools/change 排队失败：${String(error?.message ?? error)}`); }
        });
      } catch {}
    }
  }

  // 2) 执行期白名单：不在 profile 允许范围内的工具一律拒绝。
  ctx.tools.guard((exec) => {
    const toolName = exec?.name;
    if (typeof toolName !== 'string' || !toolName) return '工具名无效，已拒绝';
    // P74-R8：生命睡眠是唯一门控真源（读 life.json；缺失/损坏按 awake，不冻结）。
    let lifeSleeping = false;
    try {
      let curDir = '';
      try { curDir = String(readStoredCurrentCharacter()?.dir || ''); } catch {}
      const dirForCall = resolveLifeDirForToolCall(exec?.agent?.session?.id, { entries: collectLifeEntries(), currentDir: curDir });
      lifeSleeping = Boolean(dirForCall) && isLifeSleeping(dirForCall);
    } catch { lifeSleeping = false; }
    if (lifeSleeping) {
      const sleepingDenial = sleepingToolDecision(toolName, exec?.arguments);
      if (sleepingDenial) return sleepingDenial;
    }
    // P63-R5：自主意图回合优先（只放行 home_subsystem(intent|wait) + home_inner_state(read)）。
    // P62-R12：自选任务回合（默认关；只有主循环自选唤醒时会置标记）在 profile 白名单之上再收一层。
    // 判据是「标记里记的会话 id == 这次调用所属 agent 的会话」，别的会话不受影响。
    if (profile === 'main') {
      let intentAgent = false;
      try { intentAgent = intentActiveFor(exec?.agent?.session?.id); } catch { intentAgent = false; }
      if (intentAgent) {
        const denial = intentToolDecision({ name: toolName, args: exec?.arguments });
        if (denial && denial.ok === false) return denial.error;
      } else {
        let selfWorkAgent = false;
        try { selfWorkAgent = selfWorkActiveFor(exec?.agent?.session?.id); } catch { selfWorkAgent = false; }
        if (selfWorkAgent) {
          const denial = selfWorkToolDecision({ name: toolName, args: exec?.arguments });
          if (typeof denial === 'string' && denial) return denial;
        }
      }
    }
    if (runtimeAllowed(profile, toolName, toolCapsNow())) return;
    // P71-S8：主循环的 CUA 工具走电脑权限门禁（租约/预算/主人在用/硬禁止/先问）；其它 profile 直接拒。
    if (CUA_TOOL_NAMES.includes(toolName)) {
      let decision;
      try {
        decision = evaluateCuaToolCall({
          toolName,
          args: exec?.arguments,
          profile,
          now: Date.now(),
        });
      } catch (error) {
        return `PET_COMPUTER_GATE_ERROR：电脑权限门禁出错（${String(error?.message ?? error).slice(0, 80)}），已拒绝`;
      }
      if (decision.ok) return;
      // 让模型一眼看到「停下来/去请主人」的提示（不暴露任何入参原文）。
      return `${decision.error}；${decision.hint}`;
    }
    return `工具 "${toolName}" 不在 ${profile} 子系统的白名单内，已拒绝`;
  });
}
