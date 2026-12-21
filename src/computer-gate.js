/**
 * @file src/computer-gate.js
 * @role P71-S8 电脑权限工具门禁（纯判断 + 租约/确认文件读写）：给 genzai-tool-restrict 的 tools.guard 用。
 * @exports evaluateCuaToolCall, computerLeaseAllowsMain
 * @depends ./computer-policy.js, ./computer-lease.js
 * @note 调用顺序（fail-closed）：不是主循环 → 无有效租约 → 任务被主人暂停 → 步数用完 → 任务超 10 分钟 →
 *       主人在用键鼠 → 硬禁止 → 先问（一次性确认）→ 放行 + 写活动心跳 + 审计。
 *       P76-S7（R21）：先问里新增 paid_action（通过 CUA 切付费模型/点收费生成/开通付费套餐/订阅…）。
 *       沿用同一份一次性 approval（绑定 actionKind + 租约 + 60 秒 + 单次）；批准提示里明确写清：
 *       这一次性确认只放行当前这一步，不等于金额封顶、不查三档额度/账本；能走 home_capability
 *       受控通道（估价/额度/账本）就不要让角色点 DSH 付费界面。程序硬拦的是关键词/动作标签，
 *       换说法/点坐标/拆步/新界面都可能绕过——不是金额级或沙箱级防绕过。
 *       这个门禁只覆盖 GENZAI 的 genzai-main preset（以及其它 genzai profile 的拒绝）；
 *       DSH 自带会话不受它管（见 docs/PET.md 电脑权限节）。
 * @ai 任何新拒绝分支都要带 `PET_COMPUTER_*` code 与 hint；不要回显入参原文/匹配词；
 *     审计只写白名单字段；不要在这里续租约本体（只写活动心跳）。
 */
import {
  COMPUTER_RISK, isCuaToolName, classifyCuaCall, computerActionLabel,
} from './computer-policy.js';
import {
  readComputerLeaseState, readUserActive, touchComputerActivity, appendComputerAudit,
  consumeComputerApproval, requestComputerAsk, readComputerTaskState,
} from './computer-lease.js';

const LEASE_HINTS = '点桌宠菜单第 9 个「电脑权限」授权（默认 15 分钟内有效；连续 2 分钟无电脑动作自动收回；授权期间右键连点两下立即收回；菜单可续期）';

const LEASE_MESSAGES = Object.freeze({
  PET_COMPUTER_NO_LEASE: '没有电脑权限（还没授权）',
  PET_COMPUTER_LEASE_EXPIRED: '电脑权限已到期（默认 15 分钟）',
  PET_COMPUTER_LEASE_IDLE: '连续 2 分钟没有电脑动作，电脑权限已自动收回',
  PET_COMPUTER_LEASE_INVALID: '电脑权限租约无效（DSH 重启/换角色/文件被改后旧授权作废）',
});

const TASK_PAUSED = Object.freeze({
  code: 'PET_COMPUTER_TASK_PAUSED',
  error: '主人暂停了当前电脑任务',
  hint: '停下来等主人在桌宠菜单/页面点「继续任务」；暂停期间不要执行、不要重试或换说法绕过。若主人改为取消/收回，就按新错误码停',
});

function deny(code, error, hint, { root = '', now = Date.now(), actionKind = '' } = {}) {
  appendComputerAudit({ at: now, event: 'cua_deny', actionKind, result: code }, { root });
  return { ok: false, allow: false, code, error: `${code}：${error}`, hint };
}

/** 供 schema 隐藏侧（genzai-tool-restrict）判断：主循环现在是否有有效租约。只读。 */
export function computerLeaseAllowsMain({ root = '', now = Date.now(), pid = process.pid } = {}) {
  const state = readComputerLeaseState({ root, now, pid });
  return { allowed: state.valid, code: state.code || '', remainingMs: state.remainingMs };
}

/**
 * 评估一次 CUA 工具调用（tools.guard 用）。
 * @param {{toolName:string, args?:any, profile?:string, root?:string, now?:number, pid?:number, audit?:boolean}} input
 * @returns {{ok:boolean, allow:boolean, code?:string, error?:string, hint?:string, actionKind?:string}}
 */
export function evaluateCuaToolCall({
  toolName = '', args = null, profile = 'main', root = '', now = Date.now(), pid = process.pid, audit = true,
} = {}) {
  if (!isCuaToolName(toolName)) return { ok: true, allow: true, actionKind: 'operate' };
  const at = Math.round(Number(now) || Date.now());
  const profileName = String(profile ?? '').trim().toLowerCase() || 'main';
  const quietDeny = (code, error, hint, actionKind = '') => {
    appendComputerAudit({ at, event: 'cua_deny', actionKind, result: code }, { root });
    return { ok: false, allow: false, code, error: `${code}：${error}`, hint, ...(actionKind ? { actionKind } : {}) };
  };
  if (profileName !== 'main') {
    return quietDeny('PET_COMPUTER_PROFILE_DENIED', `工具 "${toolName}" 只给主循环（电脑权限），${profileName} 不能用`, '不要尝试 CUA；用你自己子系统的工具');
  }
  const state = readComputerLeaseState({ root, now: at, pid });
  if (!state.valid || !state.lease) {
    const code = state.code || 'PET_COMPUTER_NO_LEASE';
    const message = LEASE_MESSAGES[code] || '电脑权限不可用';
    return quietDeny(code, message, LEASE_HINTS);
  }
  const lease = state.lease;
  // P71-S9：主人点了「暂停」→ 之后的 CUA 调用一律拒绝（暂停是任务级约束，不改租约本体）。
  const task = readComputerTaskState({ root });
  if (task && task.state === 'paused' && task.leaseId === String(lease.leaseId ?? '')) {
    return quietDeny(TASK_PAUSED.code, TASK_PAUSED.error, TASK_PAUSED.hint);
  }
  if (state.stepsLeft <= 0) {
    return quietDeny('PET_COMPUTER_STEP_LIMIT', `这次授权可用的电脑操作步数用完了（默认 ${Number(lease.maxSteps) || 20} 步）`, '停下来告诉主人已完成到哪；让主人点菜单「电脑权限」续期/重新授权后再继续；不要重复重试');
  }
  if (Number(lease.taskStartedAt) > 0 && state.taskRemainingMs <= 0) {
    const minutes = Math.round((Number(lease.taskMs) || 600_000) / 60000);
    return quietDeny('PET_COMPUTER_TASK_TIMEOUT', `这一轮电脑任务已到 ${minutes} 分钟上限`, '停下来汇报进度；主人点菜单「电脑权限」续期后才继续；不要重复重试');
  }
  if (lease.pauseWhileUserActive === true && readUserActive(root, at)) {
    return quietDeny('PET_COMPUTER_USER_ACTIVE', '主人正在用键盘/鼠标，先别抢', '等几秒再继续（主人在用时 DSH CUA 自带的 USER_ACTIVE 也会让系统输入等待）；不要连点重试');
  }
  const verdict = classifyCuaCall({ name: toolName, args });
  if (verdict.risk === COMPUTER_RISK.DENY) {
    return quietDeny(
      'PET_COMPUTER_BLOCKED',
      `这一步属于硬禁止（${computerActionLabel(verdict.actionKind)}），不能执行`,
      '立刻停下并告诉主人；不要换说法、拆步骤或改用别的工具绕过；付款/银行/密码/验证码/系统安全一律禁止',
      verdict.actionKind,
    );
  }
  if (verdict.risk === COMPUTER_RISK.ASK) {
    const label = computerActionLabel(verdict.actionKind);
    // P76-S7 R21：付费动作（paid_action）沿用同一条一次性确认链，但把"这只是主人当场同意这一步、
    // 不是金额封顶、优先走受控通道"写在错误/提示里（不含任何入参原文或命中的词）。
    const isPaid = verdict.actionKind === 'paid_action';
    const consumed = consumeComputerApproval({ root, leaseId: lease.leaseId, actionKind: verdict.actionKind, now: at });
    if (consumed.decision === 'deny') {
      return quietDeny(
        'PET_COMPUTER_APPROVAL_DENIED',
        `主人拒绝了这一步（${label}）`,
        isPaid
          ? '停下并告诉主人；这一步没有执行。要用付费能力，请走 home_capability 受控通道（先估价、受三档额度限制、有账本）；不要换说法、拆小步骤或点坐标再试 DSH 界面'
          : '停下并问主人接下来怎么做；不要重复尝试或绕过',
        verdict.actionKind,
      );
    }
    if (consumed.decision === 'allow') {
      touchComputerActivity({ root, leaseId: lease.leaseId, now: at });
      appendComputerAudit({ at, event: 'cua_call', actionKind: verdict.actionKind, result: 'approved' }, { root });
      return { ok: true, allow: true, actionKind: verdict.actionKind, approved: true };
    }
    const ask = requestComputerAsk({ root, leaseId: lease.leaseId, actionKind: verdict.actionKind, approvalMs: Number(lease.approvalMs) || 60_000, now: at });
    if (!ask) {
      appendComputerAudit({ at, event: 'ask', actionKind: verdict.actionKind, result: 'write_failed' }, { root });
      return { ok: false, allow: false, code: 'PET_COMPUTER_ASK_WRITE_FAILED', error: 'PET_COMPUTER_ASK_WRITE_FAILED：无法登记待确认步骤', hint: '检查数据目录可写；暂时别做这一步', actionKind: verdict.actionKind };
    }
    appendComputerAudit({ at, event: 'ask', actionKind: verdict.actionKind, result: ask.existing ? 'pending' : 'new' }, { root });
    return {
      ok: false,
      allow: false,
      code: 'PET_COMPUTER_APPROVAL_REQUIRED',
      error: isPaid
        ? `PET_COMPUTER_APPROVAL_REQUIRED：这一步像是付费动作（${label}），角色不能自己点`
        : `PET_COMPUTER_APPROVAL_REQUIRED：这一步需要主人先点「允许这一步」（${label}）`,
      hint: isPaid
        ? '先停下来告诉主人。优先改用 home_capability 受控通道（先估价、受三档额度限制、有账本；账本只约束本项目可观测的调用）；只有主人明确同意在 DSH 界面操作时，才请主人在桌宠菜单「电脑权限」或页面点「允许这一步」。注意：这一次性确认只放行当前这一步，不等于金额封顶，不代表额度足够。被拒/拿不准就停，不换说法、不拆小步骤、不点坐标绕过'
        : '停下来告诉主人你要做什么、请主人在桌宠菜单「电脑权限」或页面点「允许这一步」；允许后重试同一个动作（只放行当前这一步）；不要绕过、不要重复调用',
      actionKind: verdict.actionKind,
      ask: true,
    };
  }
  // 放行：写活动心跳（守卫唯一会写的租约相关文件），审计只记事件。
  touchComputerActivity({ root, leaseId: lease.leaseId, now: at });
  if (audit) appendComputerAudit({ at, event: 'cua_call', actionKind: 'operate', result: 'ok' }, { root });
  return { ok: true, allow: true, actionKind: 'operate' };
}
