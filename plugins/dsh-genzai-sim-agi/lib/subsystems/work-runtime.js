/**
 * @file lib/subsystems/work-runtime.js
 * @role 工作子系统提示词：任务单 / 验证码 / 允许目录 / 回写要求（按提示词段 v3 合成）
 * @exports buildWorkBootstrapPrompt, buildWorkStatusBlock
 * @depends ../../../../src/local-time.js, ../../../../src/prompt-compose.js, ../../../../src/prompt-modules.js
 * @note 6 位计划码明文只出现在工作会话 prompt（主人看过再告诉角色）；12 位工作区外码
 *       **不生成、不进任何提示词** —— 只认主人在 QQ 私聊发来的那串码（桥接绑定命令后
 *       由 home_work_fs 自动校验）。验证码不进状态/日志/QQ。
 *       段清单来自角色目录的 prompt-modules.json；providers 只提供动态值。
 * @ai 改这个文件前：① 不把验证码写进 status/audit；② 默认只允许 _work；
 *     ③ 写前备份、写后 diff/verify 必须写在 prompt 里；④ 预览只打码 6 位码，
 *     12 位码只显示"等主人私聊发码"（P33 起不再生成/不显示明文）。
 */
import { localTimeBlock, resolveTimezone } from '../../../../src/local-time.js';
import { composePrompt } from '../../../../src/prompt-compose.js';
import { planFor } from '../../../../src/prompt-plan.js';
import { SPINE_SEGMENTS, spineWorkLayout } from '../../../../src/prompt-modules.js';
import { spineEnabledFor } from '../../../../src/subsystems/config.js';

/** P45-R7：工作提示词是否走脊梁；空布局按“不使用 overlay”处理，避免阶段提示变成空串。 */
function workSpineOverlay(characterDir, config) {
  try {
    if (!spineEnabledFor(config, 'work')) return { layout: null, extraDefs: [] };
    const layout = spineWorkLayout(characterDir);
    if (!Array.isArray(layout) || layout.length === 0) return { layout: null, extraDefs: [] };
    return { layout, extraDefs: SPINE_SEGMENTS };
  } catch {
    return { layout: null, extraDefs: [] };
  }
}

export function buildWorkStatusBlock({ command, code = '', state = '' } = {}) {
  if (!command) return '';
  return [
    '【工作 · 当前任务】',
    `id=${command.id} 状态=${state || command.state} 风险=${command.risk}`,
    `目标：${String(command.goal ?? '').slice(0, 500)}`,
    code ? `【验证码】${code}（只给主人看；我不写进记忆/QQ/文件）` : '',
  ].filter(Boolean).join('\n') + '\n';
}

function idsFor(characterDir, stage, overlay = {}) {
  try {
    const plan = planFor({
      characterDir, platform: 'work', stage, turn: 'first',
      layout: overlay.layout ?? null, extraDefs: overlay.extraDefs ?? [],
    });
    return plan.ok ? plan.ids : null;
  } catch {
    return null;
  }
}

export function buildWorkBootstrapPrompt({
  command,
  phase = 'execute',
  characterName = '（未命名角色）',
  owner = '主人',
  characterDir = '',
  token = '',
  code = '',
  workDir = '',
  workspaceRoot = '',
  allowedRoots = ['_work'],
  maxFiles = 20,
  maxCommands = 10,
  commandTimeoutMs = 120000,
  backupDir = '',
  backedUpFiles = [],
  now = Date.now(),
  timeZone = '',
  phaseBrief = '',
  config = {},
  skillHintBlock = '',
} = {}) {
  if (!command) return '';
  const timeLine = localTimeBlock(now, resolveTimezone({ timezone: timeZone }));
  const reviewing = phase === 'review';
  const planning = phase === 'plan';
  const coding = phase === 'code';
  const danger = phase === 'danger';
  const waiting = phase === 'waiting_approval';
  const level = [1, 2, 3].includes(Number(command.level)) ? Number(command.level) : 3;
  const levelText = level === 1 ? '1 级（工作区外危险）' : level === 2 ? '2 级（工作区外安全）' : '3 级（工作区内）';
  const dangerOk = Boolean(command.dangerApproved?.codeHash);
  const approved = command.state === 'main_approved' || command.state === 'running';
  const statusText = reviewing
    ? '审阅阶段：只评估，不改文件'
    : planning
      ? '计划阶段：只写计划，不执行'
      : coding
        ? '待主人验证码批准；主循环 approve-plan 后继续'
        : danger
          ? (dangerOk ? '危险码已放行，可以执行' : '等工作区外码：主人私聊发 12 位码后由桥接自动校验；我不执行')
          : waiting
            ? '等我的主循环批关键节点；我不自己继续'
            : approved
              ? '已批准，可开始执行'
              : '待批准，我先不执行';
  const files = (command.files ?? []).map((item) => `- ${item}`).join('\n') || '（未列文件；以目标/计划为准）';
  const commands = (command.commands ?? []).map((item) => `- [${item.risk}] ${item.shell}`).join('\n') || '（未列命令；能不动就不动）';
  const verify = (command.verify ?? []).map((item) => `- ${item}`).join('\n') || '（未列验证；至少给出我能做的检查）';
  // P11：nowText 只服务 work-now（execute/danger）；审阅/计划/码/等待由
  // work-now-review / work-now-plan / work-now-code / work-now-waiting 静态段承担。
  const nowText = danger
    ? (level === 1
      ? '【现在】1 级危险操作：我先请主人在 QQ 私聊发 12 位码（桥接会自动绑定到本命令），再由我的主循环确认“主人在场”后用 approve-danger(ownerPresent=true) 放行；我不执行，也不自己生成/复用/猜码。'
      : '【现在】2 级工作区外操作：我请主人在 QQ 私聊发 12 位码（桥接会自动绑定到本命令），码到位后 home_work_fs 会自动校验；码没到我停手等，不自己生成/复用/猜码。')
    : approved
      ? (level === 1
        ? '【现在】我开始执行；1 级必须先确认写前备份和回滚方案，没有就停手回报。遇到下载/安装/启用/改系统文件/改记忆文件，我先用 home_command(action="gate", gateId=..., label=...) 停下等我的主循环批准。'
        : '【现在】我开始执行；每完成一步更新 running，最后 done/failed。')
      : '【现在】我先不执行；等我的主循环批准。';
  const taskCodeText = command.taskCode ? `｜代号 ${command.taskCode}` : '';
  const dirsText = [`【本任务目录】${workDir || '（未设置）'}`, workspaceRoot ? `【共享工作区】${workspaceRoot}（同一会话；不同任务用 tasks/<代号>/）` : ''].filter(Boolean).join('\n');
  const backupText = backupDir
    ? `【写前备份】已备份到 ${backupDir}（${backedUpFiles.length} 个文件）；我改之前先确认备份存在。`
    : '【写前备份】任务没有列出已存在文件；如果我要改已有文件，先自己复制到工作目录/backups/。';
  const constraintsLine = command.constraints ? `【约束】${String(command.constraints).slice(0, 1000)}` : '';
  const planBrief = String(command.plan ?? '').slice(0, 200) || '（未写；先审阅/写计划）';
  const rollbackText = String(command.rollback ?? '').slice(0, 1200) || '（未写；先备份再动手）';
  const commandTimeoutSec = Math.round(commandTimeoutMs / 1000);
  const providers = {
    'work-time': timeLine,
    'work-head': { characterName, owner },
    'work-token': `【会话令牌】${token || '（缺失）'}`,
    'work-task': {
      commandId: command.id, taskCodeText, effort: command.effort || 'low', levelText,
      statusText, risk: command.risk, goal: String(command.goal ?? '').slice(0, 1200), constraintsLine,
    },
    'work-plan': {
      planBrief, commandId: command.id, filesText: files, commandsText: commands,
      verifyText: verify, rollbackText,
    },
    'work-dirs': {
      dirsText, allowedRootsText: allowedRoots.join(' / '), backupText, maxFiles, commandTimeoutSec,
    },
    'work-code': phase === 'code' && code ? `【验证码】${code}（6 位计划码，只给主人看；我不写进记忆/QQ/文件）` : '',
    // P33-R2（R-5）：12 位码不再出现在任何提示词里 —— 这里只给"怎么等码"的指令。
    'work-outside-code': phase === 'danger'
      ? '【工作区外码】由主人在 QQ 私聊发 12 位码，桥接自动绑定到本命令并校验；本会话不需要也不应该知道码（我不自己生成/复用/猜）'
      : '',
    'work-now': nowText,
  };
  const ctx = {
    characterName,
    owner,
    commandId: command.id,
    taskCodeText,
    effort: command.effort || 'low',
    levelText,
    statusText,
    goal: String(command.goal ?? '').slice(0, 1200),
    constraints: String(command.constraints ?? '').slice(0, 1000),
    constraintsLine,
    plan: String(command.plan ?? '').slice(0, 2500),
    planBrief,
    risk: command.risk,
    filesText: files,
    maxCommands,
    commandsText: commands,
    verifyText: verify,
    rollbackText,
    dirsText,
    allowedRootsText: allowedRoots.join(' / '),
    backupText,
    maxFiles,
    commandTimeoutSec,
  };
  const fallback = [
    timeLine,
    `【GENZAI · 工作子系统】\n我是「${characterName}」的工作面；主人：${owner}。我只做主人和我的主循环批准过的工作。`,
    `【会话令牌】${token || '（缺失）'}`,
    `【任务】${command.id}${taskCodeText}｜effort=${command.effort || 'low'}｜${levelText}`,
    `【状态】${statusText}`,
    `【目标】${String(command.goal ?? '').slice(0, 1200)}`,
    nowText,
  ].filter(Boolean).join('\n\n');
  try {
    const overlay = workSpineOverlay(characterDir, config);
    const composed = composePrompt({
      characterDir,
      scope: 'work',
      variant: phase,
      turn: 'first',
      providers,
      ctx,
      ids: idsFor(characterDir, phase, overlay),
      layout: overlay.layout,
      extraDefs: overlay.extraDefs,
    });
    const text = composed.ok === false ? fallback : composed.text;
    // P14-R3：阶段之间带上一段结论，避免“像换个人重来”。
    const brief = String(phaseBrief ?? '').trim();
    const body = brief ? `【上一段｜${phaseLabel(phase)}】（这也是我上一段写的）\n${brief.slice(0, 600)}\n\n${text}` : text;
    // P58-R5：首轮补 ≤3 本书单（由 supervisor 按 work 书单算；空书单就是空串）。
    const hint = String(skillHintBlock ?? '').trim().slice(0, 400);
    return hint ? `${body}\n\n${hint}` : body;
  } catch {
    const hint = String(skillHintBlock ?? '').trim().slice(0, 400);
    return hint ? `${fallback}\n\n${hint}` : fallback;
  }
}

function phaseLabel(phase) {
  return {
    review: '审阅', plan: '计划', code: '验证码', danger: '危险放行',
    execute: '执行', waiting_approval: '等关键节点',
  }[String(phase ?? '')] || String(phase ?? '');
}

/** 从命令里取“上一段”的摘要，给下一阶段的提示词用。 */
export function workPhaseBrief(command, phase) {
  if (!command) return '';
  if (phase === 'plan') {
    const reasons = Array.isArray(command.review?.reasons) ? command.review.reasons.filter(Boolean) : [];
    return reasons.length ? `审阅结论：${reasons.join('；')}` : '';
  }
  if (phase === 'code' || phase === 'danger' || phase === 'execute') {
    const plan = String(command.plan ?? '').trim().slice(0, 400);
    if (phase === 'code') return plan ? `计划摘要：${plan}` : '';
    return plan ? `计划已批准；计划摘要：${plan}` : '计划已批准，按原计划执行。';
  }
  return '';
}

/** 阶段推进用的提示（在 bootstrap 上只加“上一段”），首次进入也走这里。 */
export function buildWorkPhasePrompt(options = {}) {
  const command = options.command ?? null;
  const phase = options.phase ?? 'execute';
  return buildWorkBootstrapPrompt({
    ...options,
    phaseBrief: workPhaseBrief(command, phase),
  });
}
