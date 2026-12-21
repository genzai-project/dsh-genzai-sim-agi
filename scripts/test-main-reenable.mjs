#!/usr/bin/env node
/**
 * P52-R2：同会话 re-enable 不新建、不发 main-bootstrap，只发 ≤1700 的短续接。
 * 运行：node scripts/test-main-reenable.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { TOOL_GENERATION } from '../src/tool-scope.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { createCommand, dispatchCommand, updateCommand, readCommands, commandsPath } from '../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function localDay(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function harness(dir, { savedSession }) {
  const character = { id: 'char-test', name: '测试', dir };
  const calls = { create: 0, inspect: 0, prompts: [], cancelled: [], archived: [] };
  patchSubsystemState(dir, character.id, (state) => {
    state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
    state.sessions.main = savedSession;
    state.sessions.mainCharacter = character.id;
    state.mainBootstrapped = savedSession;
    state.mainSessionToolGen = TOOL_GENERATION;
    return state;
  });
  const ctx = {
    get(name) {
      if (name === 'workspaceController') {
        return {
          create: async () => ({ workspaceId: 'ws-1' }),
          rename: async () => ({}),
          archiveSession: async ({ sessionId }) => { calls.archived.push(sessionId); },
        };
      }
      if (name === 'sessionController') {
        return {
          inspect: async (id) => {
            calls.inspect += 1;
            if (id !== savedSession) throw new Error('unknown');
            return { events: [{ kind: 'turn', at: Date.now() }], meta: { createdAt: '2026-12-01T00:00:00.000Z' } };
          },
          create: async ({ sessionId }) => { calls.create += 1; return {}; },
          rename: async () => ({}),
          selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
          prompt: async ({ content }) => {
            calls.prompts.push(String(content?.[0]?.text ?? ''));
            return { ok: true };
          },
          cancel: async ({ sessionId }) => { calls.cancelled.push(sessionId); return {}; },
          state: async () => ({ queue: [] }),
          updateQueue: async () => ({ accepted: true }),
        };
      }
      return null;
    },
  };
  const sup = createSubsystemSupervisor({
    ctx,
    dshHome: dir,
    workRoot: dir,
    readQqConfig: () => ({
      config: {
        subsystems: { main: { enabled: true } },
        dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
      },
    }),
    readCurrentCharacter: () => character,
    characterPaths: () => ({ dir, innerState: path.join(dir, 'inner-state.json') }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: null,
    getSchedulerStatus: () => ({ running: false }),
    tokenBudget: null,
    innerStateService: {
      snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
      appendHandoffThought: () => ({ ok: true }),
    },
  });
  return { sup, character, calls };
}

function readAudit(dir) {
  try {
    return fs.readFileSync(path.join(dir, 'subsystems', 'audit.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-reenable-'));
const savedSession = 'genzai-main-char-test-reenable';
try {
  const h = harness(dir, { savedSession });
  await h.sup.reconcile();
  ok(h.sup.status().main.sessionId === savedSession, 're-enable 会话 id 不变');
  ok(h.calls.create === 0, 're-enable 不 create 新会话');
  ok(h.calls.prompts.length === 1, `只投递一次提示（实际 ${h.calls.prompts.length}）`);
  const text = h.calls.prompts[0] ?? '';
  ok(text.length > 0 && text.length <= 3800, `P74-R20：当天首次完整手册 ≤3800（实际 ${text.length}）`);
  ok(text.includes('【必读清单】') && text.includes('【本次醒来】') && text.includes('【主循环边界】'), 'P74-R20：当天首次完整手册含清单/本次醒来/安全边界');
  ok(text.includes('【同一个我】') && text.includes('【必读清单】'), 'P74-R20：当天首次完整手册包含一体性与清单');
  const audit = readAudit(dir);
  ok(audit.some((row) => row.action === 'main-resume' && row.sessionId === savedSession), '有 main-resume 审计');
  ok(!audit.some((row) => row.action === 'main-bootstrap'), '没有 main-bootstrap 审计');
  const resumeRow = audit.find((row) => row.action === 'main-resume' && row.sessionId === savedSession);
  ok(resumeRow?.variant === 'resume' && Number(resumeRow?.chars) > 0, '审计带 variant/chars');
  ok(readSubsystemState(dir, 'char-test').mainBootstrapped === savedSession, 'mainBootstrapped 保持');

  // P52-R15：resume 投递后状态归位（真机曾停在 mainPromptDay=12-01 / kernel=resuming）。
  const firstState = readSubsystemState(dir, 'char-test');
  ok(Number(firstState.lastMainPromptAt) > 0, 'resume 回写 lastMainPromptAt');
  ok(firstState.mainPromptDay === localDay(), `resume 回写 mainPromptDay（${firstState.mainPromptDay}）`);
  ok(Number(firstState.mainPromptCount) === 1, `首次 resume mainPromptCount=1（实际 ${firstState.mainPromptCount}）`);
  ok(firstState.lastMainTrigger === 'resume', `resume 回写 lastMainTrigger（${firstState.lastMainTrigger}）`);
  ok(Number(firstState.mainWaitingSince) === 0, 'resume 清 mainWaitingSince');
  ok(firstState.kernel.phase === 'waiting', `resume 后 kernel.phase=waiting（实际 ${firstState.kernel.phase}）`);
  ok(Number(firstState.kernel.heartbeatAt) > Date.now(), 'resume 后 kernel.heartbeatAt 指向未来');
  ok(h.sup.status().main.lastTrigger === 'resume', 'runtime lastTrigger=resume');

  // 再 re-enable 一次：仍不 create、仍是 resume
  await h.sup.stop('test-end');
  const h2 = harness(dir, { savedSession });
  await h2.sup.reconcile();
  ok(h2.sup.status().main.sessionId === savedSession, '第二次 re-enable id 不变');
  ok(h2.calls.create === 0, '第二次 re-enable 不 create');
  const secondState = readSubsystemState(dir, 'char-test');
  ok(Number(secondState.mainPromptCount) === 2, `第二次 resume mainPromptCount=2（实际 ${secondState.mainPromptCount}）`);
  ok(secondState.mainPromptDay === localDay(), '第二次 resume 仍写当天 mainPromptDay');
  const audit2 = readAudit(dir);
  ok(audit2.filter((row) => row.action === 'main-bootstrap').length === 0, '两次都无 main-bootstrap');

  // P52-R15：宿主启动扫描僵尸命令默认 dry-run —— 只记审计，不改主人的命令表。
  const created = createCommand(dir, {
    target: 'qq', kind: 'task', goal: 'P52-F4 僵尸命令（启动不应误杀）',
  }, { by: 'main', characterId: 'char-test' });
  ok(created.ok === true, '测试命令已建');
  const staleId = created.command.id;
  ok(dispatchCommand(dir, staleId, { by: 'main' }).ok === true, '测试命令已派');
  ok(updateCommand(dir, staleId, { state: 'running' }, { by: 'system' }).ok === true, '测试命令置 running');
  {
    const file = commandsPath(dir);
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    const item = store.items.find((entry) => entry.id === staleId);
    item.updatedAt = new Date(Date.now() - 48 * 3600_000).toISOString();
    fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  }
  const beforeReap = fs.readFileSync(commandsPath(dir), 'utf8');
  const dry = await h2.sup.maybeReapStaleCommands({ force: true });
  ok(dry.ok === true && Number(dry.cancelled) === 1, `启动扫描识别 1 条僵尸（实际 ${dry.cancelled}）`);
  ok(Number(dry.scanned) >= 1, '扫描计数 running');
  ok(fs.readFileSync(commandsPath(dir), 'utf8') === beforeReap, '默认 dry-run 不改命令表');
  ok(readCommands(dir).items.find((item) => item.id === staleId)?.state === 'running', '僵尸命令仍 running（启动不误杀）');
  const staleAudit = readAudit(dir).find((row) => row.action === 'main-stale-commands');
  ok(Boolean(staleAudit) && staleAudit.dryRun === true && Number(staleAudit.cancelled) === 1,
    '审计 main-stale-commands（dryRun=true，cancelled=1）', JSON.stringify(staleAudit));
  ok(Array.isArray(staleAudit?.ids) && staleAudit.ids.includes(staleId), '审计带僵尸命令 id');
  try { h2.sup.stop('test-end'); } catch {}
} finally {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-main-reenable 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-main-reenable 通过');
