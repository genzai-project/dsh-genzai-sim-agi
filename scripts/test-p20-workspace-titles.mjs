// P20：DSH 工作区复用/改名——按会话 ID、按路径找旧工作区，避免 junction 路径变化后新建。
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  workspaceStorePath, readWorkspaceStore, findWorkspaceBySession, findWorkspaceByPath,
  ensureSubsystemWorkspace, renameWorkspace,
  migrateWorkspaceSet,
} from '../plugins/dsh-genzai-sim-agi/lib/subsystems/workspace.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// P64-fix：supervisor 拆到 supervisor/ctx.js 后多了一层目录，PROJECT_ROOT 必须仍指项目根；
// 少退一级会退到 plugins，启动时把 plugins/state/* 当工作区创建（重复旧名 + 改名失败）。
import { PROJECT_ROOT } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/ctx.js';
ok(path.resolve(PROJECT_ROOT) === path.resolve(import.meta.dirname, '..'), 'PROJECT_ROOT 指项目根');
ok(fs.existsSync(path.join(PROJECT_ROOT, 'package.json')), 'PROJECT_ROOT 下能找到 package.json');
ok(!/[\\/]plugins$/.test(PROJECT_ROOT), 'PROJECT_ROOT 不能停在 plugins');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-workspace-'));
const storeFile = workspaceStorePath(home);
fs.mkdirSync(path.dirname(storeFile), { recursive: true });
const oldPath = path.join(home, 'state', 'main-agents');
const newPath = path.join(home, 'data', 'state', 'main-agents');
fs.mkdirSync(oldPath, { recursive: true });
fs.mkdirSync(newPath, { recursive: true });
fs.writeFileSync(storeFile, JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  tables: {
    workspaces: {
      'ws-old': { path: oldPath, title: 'main-agents', sessionIds: ['s-old'], updatedAt: '2026-11-21T00:00:00Z' },
      'ws-new': { path: newPath, title: 'main-agents', sessionIds: ['s-current'], updatedAt: '2026-11-22T00:00:00Z' },
    },
  },
}, null, 2), 'utf8');

const calls = [];
const controller = {
  async create({ path: target }) { calls.push({ create: target }); return { workspaceId: 'ws-created' }; },
  async rename(arg, title) {
    if (typeof arg === 'string') {
      // 真实 Host workspaceController.rename(request) 在收到位置参数时会在
      // request.title.trim() 处抛错；这里模拟它，确保代码会继续试对象形状。
      calls.push({ rename: { workspaceId: arg, title } });
      throw new TypeError("Cannot read properties of undefined (reading 'trim')");
    }
    calls.push({ rename: arg });
    return { ok: true };
  },
};

try {
  const store = readWorkspaceStore(home);
  ok(findWorkspaceBySession(store, 's-current')?.workspaceId === 'ws-new', '按会话 ID 找到新工作区');
  ok(findWorkspaceByPath(store, newPath)?.workspaceId === 'ws-new', '按路径找到新工作区');
  ok(findWorkspaceBySession(store, 'nope') === null, '找不到会话返回 null');

  const reused = await ensureSubsystemWorkspace({
    controller, dshHome: home, workspacePath: newPath, title: 'GENZAI-主循环', sessionId: 's-current',
  });
  ok(reused === 'ws-new', '已有会话工作区复用，不新建', reused);
  ok(calls.some((item) => item.rename?.workspaceId === 'ws-new' && item.rename?.title === 'GENZAI-主循环'),
    '复用后改名');
  ok(!calls.some((item) => item.create), '复用时没有 create');

  calls.length = 0;
  const byPath = await ensureSubsystemWorkspace({
    controller, dshHome: home, workspacePath: oldPath, title: 'GENZAI-主循环',
  });
  ok(byPath === 'ws-old' && calls.some((item) => item.rename?.workspaceId === 'ws-old'), '按路径复用旧工作区');

  calls.length = 0;
  const created = await ensureSubsystemWorkspace({
    controller, dshHome: home, workspacePath: path.join(home, 'brand-new'), title: 'GENZAI-工作',
  });
  ok(created === 'ws-created', '没有旧工作区时新建');
  ok(calls.some((item) => item.create), '确实调用了 create');
  ok(calls.some((item) => item.rename?.workspaceId === 'ws-created' && item.rename?.title === 'GENZAI-工作'),
    '新建后改名');

  // P64-R15：标题已经是目标值时不再调 rename（避免每次启动都重命名一次，跟旧进程抢 store）。
  fs.writeFileSync(storeFile, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    tables: {
      workspaces: {
        'ws-titled': { path: newPath, title: 'GENZAI-主循环', sessionIds: ['s-current'], updatedAt: '2026-12-11T00:00:00Z' },
      },
    },
  }, null, 2), 'utf8');
  calls.length = 0;
  const noopId = await ensureSubsystemWorkspace({
    controller, dshHome: home, workspacePath: newPath, title: 'GENZAI-主循环', sessionId: 's-current',
  });
  ok(noopId === 'ws-titled', '标题已正确时复用同一条登记', noopId);
  ok(!calls.some((item) => item.rename), '标题已正确时不重复改名（no-op 守卫）');

  calls.length = 0;
  const renamed = await renameWorkspace(controller, 'ws-old', 'GENZAI-主循环');
  ok(renamed === true && calls.some((item) => item.rename?.workspaceId === 'ws-old')
    && calls.some((item) => item.rename?.workspaceId === 'ws-old' && item.rename?.title === 'GENZAI-主循环'),
  'Host 对象形状改名（位置参数先失败后回退）');

  const clientCalls = [];
  const clientController = {
    async create() { return { workspaceId: 'ws-client' }; },
    async rename(workspaceId, title) { clientCalls.push({ workspaceId, title }); return { workspaceId, title }; },
  };
  const clientRenamed = await renameWorkspace(clientController, 'ws-client', 'GENZAI-B站');
  ok(clientRenamed === true
    && clientCalls.length === 1
    && clientCalls[0].workspaceId === 'ws-client'
    && clientCalls[0].title === 'GENZAI-B站',
  'Client 位置参数形状改名（P20 实际踩中的形状）');

  // 真实现场：同一物理目录同时有旧 title=GENZAI-主循环 和 新 title=main-agents 两条。
  // DSH 标题必须唯一，直接改新条目会撞旧条目；应先把旧条目改成「（旧）」再改新条目。
  fs.writeFileSync(storeFile, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    tables: {
      workspaces: {
        'ws-current': { path: newPath, title: 'main-agents', sessionIds: ['s-current'], updatedAt: '2026-11-22T00:00:00Z' },
        'ws-same-path': { path: newPath, title: 'GENZAI-主循环', sessionIds: ['s-old'], updatedAt: '2026-11-21T00:00:00Z' },
      },
    },
  }, null, 2), 'utf8');
  const conflictCalls = [];
  const conflictController = {
    async create() { return { workspaceId: 'ws-created' }; },
    async rename(arg, title) {
      const payload = typeof arg === 'string' ? { workspaceId: arg, title } : arg;
      conflictCalls.push(payload);
      return { ok: true };
    },
  };
  const conflictId = await ensureSubsystemWorkspace({
    controller: conflictController, dshHome: home, workspacePath: newPath, title: 'GENZAI-主循环', sessionId: 's-current',
  });
  ok(conflictId === 'ws-current', '同名冲突时仍复用当前会话工作区', conflictId);
  ok(conflictCalls.some((item) => item.workspaceId === 'ws-same-path' && item.title === 'GENZAI-主循环（旧）'),
    '先把同路径旧工作区改成（旧），不撞名');
  ok(conflictCalls.some((item) => item.workspaceId === 'ws-current' && item.title === 'GENZAI-主循环'),
    '再把当前工作区改成正式标题');

  // 真实现场（B站）：旧登记路径是 junction 拼写 `...\state\bili-agents`，
  // DSH attachSession 会拿 realpath 后的 cwd 跟它比，永远对不上。
  // 应建 canonical 新登记、让旧标题变（旧）、再删掉旧登记（只删登记，不删会话）。
  const legacyRoot = path.join(home, 'legacy-junction');
  const canonicalRoot = path.join(home, 'canonical-root');
  const canonicalState = path.join(canonicalRoot, 'state');
  fs.mkdirSync(path.join(canonicalState, 'bili-agents'), { recursive: true });
  fs.mkdirSync(legacyRoot, { recursive: true });
  fs.symlinkSync(canonicalState, path.join(legacyRoot, 'state'), 'junction');
  const legacyPath = path.join(legacyRoot, 'state', 'bili-agents');
  const canonicalPath = path.join(canonicalState, 'bili-agents');
  fs.writeFileSync(storeFile, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    tables: {
      workspaces: {
        'ws-legacy': { path: legacyPath, title: 'GENZAI-B站', sessionIds: ['old-bili'], updatedAt: '2026-11-21T00:00:00Z' },
      },
    },
  }, null, 2), 'utf8');
  const migrateCalls = [];
  const migrateController = {
    async create({ path: target }) { migrateCalls.push({ create: target }); return { workspaceId: 'ws-canonical' }; },
    async rename(arg, title) {
      const payload = typeof arg === 'string' ? { workspaceId: arg, title } : arg;
      migrateCalls.push({ rename: payload });
      return { ok: true };
    },
    async delete(arg) { migrateCalls.push({ delete: typeof arg === 'string' ? arg : arg.workspaceId }); return { ok: true }; },
  };
  const migratedId = await ensureSubsystemWorkspace({
    controller: migrateController, dshHome: home, workspacePath: legacyPath, title: 'GENZAI-B站', sessionId: 'new-bili',
  });
  ok(migratedId === 'ws-canonical', 'junction 旧登记迁移到 canonical 新登记', migratedId);
  ok(migrateCalls.some((item) => item.delete === 'ws-legacy')
    || migrateCalls.some((item) => item.rename?.workspaceId === 'ws-legacy' && item.rename?.title === 'GENZAI-B站（旧）'),
  '旧 B站 登记被移除或让出标题');
  ok(migrateCalls.some((item) => item.rename?.workspaceId === 'ws-canonical' && item.rename?.title === 'GENZAI-B站'),
    'canonical 新登记改回 GENZAI-B站');
  ok(migrateCalls.some((item) => item.delete === 'ws-legacy'), '删掉 junction 旧登记（会话文件不删）');
  ok(!migrateCalls.some((item) => item.create && item.create !== legacyPath), '只 create 一次 canonical 登记');
  void canonicalPath;

  // 系统化入口：一次迁移一组系统，QQ 的 canonical 新登记 + 旧 GENZAI-QQ 旧登记也走同一条路。
  fs.writeFileSync(storeFile, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    tables: {
      workspaces: {
        'ws-qq-old': { path: legacyPath, title: 'GENZAI-QQ', sessionIds: ['old-qq'], updatedAt: '2026-11-21T00:00:00Z' },
        'ws-qq-new': { path: canonicalPath, title: 'qq-agents', sessionIds: ['new-qq'], updatedAt: '2026-11-22T00:00:00Z' },
      },
    },
  }, null, 2), 'utf8');
  const setCalls = [];
  const setController = {
    async create({ path: target }) { setCalls.push({ create: target }); return { workspaceId: 'ws-other' }; },
    async rename(arg, title) {
      const payload = typeof arg === 'string' ? { workspaceId: arg, title } : arg;
      setCalls.push({ rename: payload });
      return { ok: true };
    },
    async delete(arg) { setCalls.push({ delete: typeof arg === 'string' ? arg : arg.workspaceId }); return { ok: true }; },
  };
  const setResult = await migrateWorkspaceSet({
    controller: setController, dshHome: home, items: [{ path: legacyPath, title: 'GENZAI-QQ' }],
  });
  ok(setResult.ok === true && setCalls.some((item) => item.delete === 'ws-qq-old'),
    'migrateWorkspaceSet 一次迁移一组系统');
  ok(setCalls.some((item) => item.rename?.workspaceId === 'ws-qq-new' && item.rename?.title === 'GENZAI-QQ'),
    'QQ 的 canonical 登记拿到正式标题');

  const supervisorSource = readSupervisorSource(new URL('../plugins/dsh-genzai-sim-agi/lib/subsystems/', import.meta.url));
  const bridgeSource = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
  ok(supervisorSource.includes('migrateKnownWorkspaces') && supervisorSource.includes('migrateWorkspaceSet'),
    '宿主启动时统一迁移所有已知系统');
  // P64-R15：QQ 黑话学习已弃用（P28 删引擎，data/state/slang-agent 是空目录），
  // 不能再进启动迁移清单，否则下次启动又把它建回来。
  ok(!supervisorSource.includes("'slang-agent'") && !supervisorSource.includes('slang?.workspaceTitle'),
    '已弃用的黑话工作区不再进迁移清单（不会重建）');
  ok(bridgeSource.includes('migrateAllWorkspaceRegistrations') && bridgeSource.includes('ensureDshWorkspace'),
    '桥接侧 QQ/黑话也走同一个 workspace helper');

  fs.writeFileSync(storeFile, '{bad json', 'utf8');
  ok(readWorkspaceStore(home) === null, '坏 workspace.json 返回 null');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p20-workspace-titles 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p20-workspace-titles 通过');
