/**
 * @file lib/routes/work.js
 * @role 工作子系统只读快照：状态、命令表、关键节点、备份目录（不含任何明文码）
 * @exports createWorkHandler
 * @depends ../../../../src/subsystems/commands.js（读命令表 + 归档已完成命令）+ supervisor.status()
 * @note GET 只读；POST 只有「归档一条已完成命令」这一种非破坏性写（先写归档文件再从命令表移除）。
 *       审批/执行仍走命令表与 home_command。绝不返回 codeHash 或明文验证码。
 * @ai 改这个文件前：① 明确这里是只读快照，不要加写操作；② 命令字段用白名单裁剪；
 *     ③ 失败带 code/hint；④ 不把绝对路径原样交给浏览器：界面展示用 displayProgramPath
 *     （「程序目录\_work」），日志/复制仍用 maskPath（$GENZAI_PROGRAM）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readCommands, archiveCommand, archivePath, reclaimDecision, reclaimThresholds } from '../../../../src/subsystems/commands.js';
import { displayProgramPath } from '../paths.js';

const ACTIVE_LIMIT = 60;
const RECENT_LIMIT = 20;
const BACKUP_STAMP_LIMIT = 5;
const BACKUP_FILE_CAP = 200;

function isTerminal(state) {
  return ['done', 'failed', 'cancelled'].includes(String(state ?? ''));
}

function safeTaskFolder(command) {
  const raw = String(command?.taskCode || command?.id || 'task').trim();
  return raw.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+$/, 'task').slice(0, 60) || 'task';
}

/** 只暴露页面需要、且不含验证码哈希的字段。 */
function publicCommand(item, reclaimCtx = null) {
  const gates = (Array.isArray(item?.gates) ? item.gates : []).slice(0, 20).map((gate) => ({
    id: String(gate?.id ?? ''),
    label: String(gate?.label ?? ''),
    status: String(gate?.status ?? 'pending'),
    at: String(gate?.at ?? ''),
    by: String(gate?.by ?? ''),
    note: String(gate?.note ?? ''),
  }));
  const approval = item?.approval && typeof item.approval === 'object'
    ? {
      issuedAt: String(item.approval.issuedAt ?? ''),
      expiresAt: String(item.approval.expiresAt ?? ''),
      attempts: Math.max(0, Number(item.approval.attempts) || 0),
      approvedAt: String(item.approval.approvedAt ?? ''),
      by: String(item.approval.by ?? ''),
      codeIssuedAt: String(item.approval.codeIssuedAt ?? ''),
      codeExpiresAt: String(item.approval.codeExpiresAt ?? ''),
    }
    : null;
  const outsideApproval = item?.outsideApproval && typeof item.outsideApproval === 'object'
    ? {
      issuedAt: String(item.outsideApproval.issuedAt ?? ''),
      expiresAt: String(item.outsideApproval.expiresAt ?? ''),
    }
    : null;
  const dangerApproved = item?.dangerApproved && typeof item.dangerApproved === 'object'
    ? {
      at: String(item.dangerApproved.at ?? ''),
      by: String(item.dangerApproved.by ?? ''),
      ownerPresent: item.dangerApproved.ownerPresent === true,
    }
    : null;
  // P54-R3：只读「这行现在真的可收吗」。判定用与自动回收同一个 reclaimDecision，
  // 不写盘；running 但有结果且空闲够阈值的行才显示「收」按钮。
  let reclaimable = false;
  if (reclaimCtx && String(item?.state ?? '') === 'running') {
    try { reclaimable = reclaimDecision(item, reclaimCtx).reclaimable === true; } catch {}
  }
  return {
    id: String(item?.id ?? ''),
    target: String(item?.target ?? ''),
    kind: String(item?.kind ?? ''),
    goal: String(item?.goal ?? ''),
    taskCode: String(item?.taskCode ?? ''),
    outside: item?.outside === true,
    level: Number(item?.level) || 3,
    effort: String(item?.effort ?? ''),
    risk: String(item?.risk ?? ''),
    state: String(item?.state ?? ''),
    createdAt: String(item?.createdAt ?? ''),
    updatedAt: String(item?.updatedAt ?? ''),
    files: Array.isArray(item?.files) ? item.files.slice(0, 100) : [],
    commands: Array.isArray(item?.commands) ? item.commands.slice(0, 50) : [],
    rollback: String(item?.rollback ?? ''),
    verify: Array.isArray(item?.verify) ? item.verify.slice(0, 50) : [],
    plan: String(item?.plan ?? ''),
    review: item?.review && typeof item.review === 'object'
      ? {
        ok: item.review.ok === true,
        at: String(item.review.at ?? ''),
        by: String(item.review.by ?? ''),
        reasons: Array.isArray(item.review.reasons) ? item.review.reasons.slice(0, 20) : [],
      }
      : null,
    approval,
    outsideApproval,
    dangerApproved,
    gates,
    question: String(item?.question ?? ''),
    answer: String(item?.answer ?? ''),
    result: item?.result && typeof item.result === 'object'
      ? {
        ok: item.result.ok === true,
        summary: String(item.result.summary ?? ''),
        error: String(item.result.error ?? ''),
        sent: Math.max(0, Number(item.result.sent) || 0),
        failed: Math.max(0, Number(item.result.failed) || 0),
        messageId: String(item.result.messageId ?? ''),
        artifacts: Array.isArray(item.result.artifacts) ? item.result.artifacts.slice(0, 50) : [],
      }
      : null,
    transitions: (Array.isArray(item?.transitions) ? item.transitions : []).slice(-8).map((entry) => ({
      from: String(entry?.from ?? ''),
      to: String(entry?.to ?? ''),
      at: String(entry?.at ?? ''),
      by: String(entry?.by ?? ''),
    })),
    // P54-R2：回收留痕（只给状态和阈值，不含 result 正文）。
    reclaimed: Boolean(item?.reclaimedAt),
    reclaimedAt: String(item?.reclaimedAt ?? ''),
    reclaimedBy: String(item?.reclaimedBy ?? ''),
    reclaimThresholdMs: Math.max(0, Number(item?.reclaimThresholdMs) || 0),
    // P54-R3：心跳/可收（按钮只在这个为 true 时出现）。
    lastHeartbeatAt: String(item?.lastHeartbeatAt ?? ''),
    reclaimable,
  };
}

function countFiles(dir, depth = 0) {
  if (depth > 4) return 0;
  try {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (total >= BACKUP_FILE_CAP) break;
      if (entry.isDirectory()) total += countFiles(path.join(dir, entry.name), depth + 1);
      else total += 1;
    }
    return total;
  } catch {
    return 0;
  }
}

export function createWorkHandler(deps) {
  const {
    json, readBody, supervisor, readQqConfig, readCurrentCharacter, characterPaths,
    QQBOT_ROOT, maskPath = (value) => String(value ?? ''), displayPath,
  } = deps;
  if (!json || !supervisor) throw new Error('createWorkHandler: 缺少依赖 json/supervisor');
  // 界面显示：程序根 → 「程序目录」，数据根仍脱敏（Q4B）。测试可整体注入 displayPath。
  const toDisplayPath = typeof displayPath === 'function'
    ? displayPath
    : (value) => displayProgramPath(value, { program: QQBOT_ROOT });

  function workRootOf() {
    let cfg = {};
    try { cfg = readQqConfig()?.config ?? {}; } catch {}
    const raw = cfg?.subsystems?.work?.allowedRoots;
    const roots = (Array.isArray(raw) && raw.length ? raw : ['_work'])
      .map((item) => (path.isAbsolute(String(item)) ? path.resolve(String(item)) : path.resolve(QQBOT_ROOT, String(item))));
    return roots[0] || path.join(QQBOT_ROOT, '_work');
  }

  function backupsFor(workRoot, command) {
    const dir = path.join(workRoot, 'tasks', safeTaskFolder(command), 'backups');
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .reverse()
        .slice(0, BACKUP_STAMP_LIMIT);
    } catch {
      return { dir: '', stamps: [] };
    }
    return {
      dir: maskPath(dir),
      stamps: names.map((name) => ({ name, files: countFiles(path.join(dir, name)) })),
    };
  }

  function archivedCount(characterDir) {
    try {
      const raw = JSON.parse(fs.readFileSync(archivePath(characterDir), 'utf8'));
      return Array.isArray(raw?.items) ? raw.items.length : 0;
    } catch {
      return 0;
    }
  }

  return async function handleWork(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      json(res, 405, {
        ok: false, code: 'WORK_METHOD', error: '只支持 GET / POST',
        hint: 'POST 只用于归档一条已完成命令；审批与执行仍走命令表 / home_command',
      });
      return;
    }
    let snapshot = null;
    try { snapshot = supervisor.status(); } catch (error) {
      json(res, 500, { ok: false, code: 'WORK_STATUS', error: `读工作状态失败：${String(error?.message ?? error)}`, hint: '看插件日志；必要时重启 DSH' });
      return;
    }
    let current = null;
    try { current = readCurrentCharacter(); } catch {}
    if (!current?.id) {
      json(res, 409, {
        ok: false, code: 'WORK_NO_CHARACTER', error: '还没有当前角色',
        hint: '先在「角色卡」页新建或选择一个角色',
      });
      return;
    }
    const characterDir = current.dir || characterPaths(current.id).dir;
    if (method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody?.(req)) || '{}'); } catch {
        json(res, 400, { ok: false, code: 'WORK_BODY', error: '请求体不是合法 JSON' });
        return;
      }
      const action = String(body?.action ?? '').trim();
      if (action !== 'archive') {
        json(res, 400, {
          ok: false, code: 'WORK_ACTION', error: `未知 action：${action || '(空)'}`,
          hint: '只支持 action=archive（归档一条已完成命令）',
        });
        return;
      }
      const result = archiveCommand(characterDir, body?.id);
      if (result.ok !== true) {
        json(res, result.status || 400, result);
        return;
      }
      json(res, 200, { ...result, archivedCount: archivedCount(characterDir) });
      return;
    }
    let items = [];
    let readError = '';
    try { items = readCommands(characterDir).items ?? []; } catch (error) {
      readError = String(error?.message ?? error);
    }
    // P54-R3：只读的回收判定上下文（阈值来自配置；判定不写盘）。
    const reclaimCtx = (() => {
      try { return { thresholds: reclaimThresholds(readQqConfig()?.config ?? {}) }; } catch { return null; }
    })();
    const toPublic = (item) => publicCommand(item, reclaimCtx);
    const workItems = items.filter((item) => item.target === 'work');
    const active = workItems.filter((item) => !isTerminal(item.state))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, ACTIVE_LIMIT)
      .map(toPublic);
    // 全部活跃命令（含 QQ/B站/主循环）：只给主人看/取消，不混进工作单的统计。
    const allActive = items.filter((item) => !isTerminal(item.state))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, ACTIVE_LIMIT)
      .map(toPublic);
    const recent = workItems.filter((item) => isTerminal(item.state))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, RECENT_LIMIT)
      .map(toPublic);
    const workRoot = workRootOf();
    const backups = active
      .map((command) => ({ taskId: command.id, taskCode: command.taskCode, ...backupsFor(workRoot, command) }))
      .filter((row) => row.stamps.length > 0);
    const pendingGates = active.reduce((sum, command) => sum + command.gates.filter((gate) => gate.status === 'pending').length, 0);
    const work = snapshot?.work ?? {};
    json(res, 200, {
      ok: true,
      character: { id: current.id, name: current.name ?? '' },
      status: {
        enabled: snapshot?.switches?.work === true,
        armed: work.armed === true,
        running: work.running === true,
        phase: String(work.phase ?? ''),
        taskId: String(work.taskId ?? ''),
        sessionId: String(work.sessionId ?? ''),
        error: String(work.error ?? ''),
        pendingCommands: Number(work.pendingCommands) || 0,
        model: String(work.model ?? ''),
        effort: String(work.effort ?? ''),
        startedAt: Number(work.startedAt) || 0,
      },
      paths: {
        // 页面只读展示用（Q4B）：程序根显示成「程序目录」，不把 $GENZAI_PROGRAM 甩给主人。
        workRoot: toDisplayPath(workRoot),
        taskRoot: toDisplayPath(path.join(workRoot, 'tasks')),
        commands: toDisplayPath(path.join(characterDir, 'subsystems', 'commands.json')),
        // 日志/复制仍要旧占位符，保留一份脱敏结果给兼容调用方。
        masked: {
          workRoot: maskPath(workRoot),
          taskRoot: maskPath(path.join(workRoot, 'tasks')),
          commands: maskPath(path.join(characterDir, 'subsystems', 'commands.json')),
        },
      },
      counts: { active: active.length, recent: recent.length, pendingGates, archived: archivedCount(characterDir), allActive: allActive.length },
      commands: active,
      allCommands: allActive,
      recent,
      backups,
      readError,
      // P54-R2：只读可靠性块（命令/回合/wait/最近事件）。数据来自 supervisor.status()，不新开文件。
      reliability: snapshot?.reliability ?? null,
    });
  };
}
