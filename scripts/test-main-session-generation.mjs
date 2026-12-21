// P41-fix1：主循环旧会话“工具面代际”退役。
//
// 现象：P40 把 MCP 工具名从旧服务前缀（snowluma）改成 genzai 后，主循环会话按 P14-R2
// 继续继承旧会话；旧会话里的工具名已过期，执行期白名单全拒（每次醒来都“不在白名单内”）。
// 修法：启动时比对 mainSessionToolGen 与 TOOL_GENERATION，不一致就归档旧会话、建新会话。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { TOOL_GENERATION } from '../src/tool-scope.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function harness(dir, { savedSession = '', savedToolGen = 0 } = {}) {
  const character = { id: 'char-test', name: '测试', dir };
  const cancelled = [];
  const archived = [];
  const known = new Set();
  if (savedSession) {
    known.add(savedSession);
    patchSubsystemState(dir, character.id, (state) => {
      state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
      state.sessions.main = savedSession;
      state.sessions.mainCharacter = character.id;
      state.mainSessionToolGen = savedToolGen;
      return state;
    });
  }
  const ctx = {
    get(name) {
      if (name === 'workspaceController') {
        return {
          create: async () => ({ workspaceId: 'ws-1' }),
          rename: async () => ({}),
          archiveSession: async ({ sessionId }) => { archived.push(sessionId); },
        };
      }
      if (name === 'sessionController') {
        return {
          inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
          create: async ({ sessionId }) => { known.add(sessionId); return {}; },
          rename: async () => ({}),
          selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
          prompt: async () => ({ ok: true }),
          cancel: async ({ sessionId }) => { cancelled.push(sessionId); return {}; },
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
  return { sup, character, cancelled, archived, known };
}

// 1) 旧代际：旧会话被归档，换新会话，状态里记上新代际
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-gen-stale-'));
  const oldId = 'genzai-main-char-test-oldgen';
  const h = harness(dir, { savedSession: oldId, savedToolGen: Math.max(0, TOOL_GENERATION - 1) });
  try {
    await h.sup.reconcile();
    const newId = h.sup.status().main.sessionId;
    ok(Boolean(newId) && newId !== oldId, `旧代际会话被换新（${oldId} → ${newId}）`);
    ok(h.cancelled.includes(oldId), '旧会话先 cancel（不继续跑回合）');
    ok(h.archived.includes(oldId), '旧会话已归档');
    const state = readSubsystemState(dir, h.character.id);
    ok(state.sessions.main === newId, '状态里的 sessions.main 指向新会话');
    ok(Number(state.mainSessionToolGen) === TOOL_GENERATION, `状态记录新代际 ${TOOL_GENERATION}`);
  } finally {
    try { h.sup.stop('test-end'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 2) 同代际：会话照旧继承（关→开/插件重启不换新，P14-R2 语义不变）
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-gen-same-'));
  const sameId = 'genzai-main-char-test-current';
  const h = harness(dir, { savedSession: sameId, savedToolGen: TOOL_GENERATION });
  try {
    await h.sup.reconcile();
    ok(h.sup.status().main.sessionId === sameId, '同代际会话被继承（不无谓换新）');
    ok(!h.cancelled.includes(sameId) && !h.archived.includes(sameId), '同代际不 cancel / 不归档');
    ok(Number(readSubsystemState(dir, h.character.id).mainSessionToolGen) === TOOL_GENERATION, '代际标记保持');
  } finally {
    try { h.sup.stop('test-end'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 3) 新角色没有会话：仍用 base id（不被“代际”惯性加时间后缀）
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-gen-new-'));
  const h = harness(dir);
  try {
    await h.sup.reconcile();
    const id = h.sup.status().main.sessionId;
    ok(Boolean(id), '新角色能起主循环');
    ok(Number(readSubsystemState(dir, h.character.id).mainSessionToolGen) === TOOL_GENERATION, '新会话写入代际');
  } finally {
    try { h.sup.stop('test-end'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (failures) {
  console.error(`\n✗ test-main-session-generation 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-main-session-generation 通过');
