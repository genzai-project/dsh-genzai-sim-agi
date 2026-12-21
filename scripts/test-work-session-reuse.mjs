// P14-R3：工作阶段复用同一会话（不再每阶段建空壳），且下一阶段带“上一段”。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { createCommand, reviewCommand } from '../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r3-work-'));
const character = { id: 'char-test', name: '测试', dir: tmp };
const prompts = [];
const created = [];
const known = new Set();

const ctx = {
  get(name) {
    if (name === 'workspaceController') {
      return {
        create: async () => ({ workspaceId: 'ws-1' }),
        rename: async () => ({}),
        archiveSession: async () => ({}),
      };
    }
    if (name === 'sessionController') {
      return {
        inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
        create: async ({ sessionId }) => { created.push(sessionId); known.add(sessionId); return {}; },
        rename: async () => ({}),
        selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
        prompt: async ({ sessionId, content }) => {
          prompts.push({ sessionId, text: content.map((c) => c.text).join('') });
          return { ok: true };
        },
        cancel: async () => ({}),
      };
    }
    return null;
  },
};

const sup = createSubsystemSupervisor({
  ctx,
  dshHome: tmp,
  workRoot: tmp,
  readQqConfig: () => ({
    config: {
      subsystems: { work: { enabled: true }, main: { enabled: true } },
      dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  }),
  readCurrentCharacter: () => character,
  characterPaths: () => ({ dir: tmp, innerState: path.join(tmp, 'inner-state.json') }),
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

try {
  const createdCmd = createCommand(tmp, {
    target: 'work', goal: '把 A 写进 _work/tasks/T1', taskCode: 'T1',
    risk: 'R1', level: 3,
  }, { by: 'owner', characterId: character.id });
  ok(createdCmd.ok === true, '建工作单');
  const id = createdCmd.command.id;

  await sup.reconcile();
  const workPrompts1 = prompts.filter((p) => p.sessionId.includes('genzai-work'));
  ok(workPrompts1.length === 1, '第一次 reconcile 投了审阅提示', String(workPrompts1.length));
  const workSession = workPrompts1[0]?.sessionId || '';
  ok(Boolean(workSession), '拿到工作会话 id');
  const createdWork1 = created.filter((sid) => sid === workSession).length;
  ok(createdWork1 === 1, '工作会话只 create 一次');
  ok(workPrompts1[0].text.includes('把 A 写进'), '审阅提示带任务目标');

  // 工作审阅通过 → 计划阶段
  const reviewed = reviewCommand(tmp, id, {
    ok: true, reasons: ['范围闭合', '等级合适'], by: 'work', note: 'reviewed',
  });
  ok(reviewed.ok === true, '工作写成 reviewed');

  await sup.reconcile();
  const workPrompts2 = prompts.filter((p) => p.sessionId === workSession);
  ok(workPrompts2.length === 2, '计划阶段又投了一条到同一会话', String(workPrompts2.length));
  ok(created.filter((sid) => sid === workSession).length === 1, '计划阶段没有新建会话（无空壳）');
  ok(workPrompts2[1].text.includes('【上一段｜计划】'), '计划提示带上一段块');
  ok(workPrompts2[1].text.includes('范围闭合'), '上一段块带审阅结论');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-work-session-reuse 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-work-session-reuse 通过');
