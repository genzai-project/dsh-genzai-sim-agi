#!/usr/bin/env node
/**
 * 工作只读快照接口：状态/命令裁剪/关键节点/备份；不泄露 codeHash 或明文码。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkHandler } from '../lib/routes/work.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-work-route-'));
const charDir = path.join(root, 'character');
fs.mkdirSync(path.join(charDir, 'subsystems'), { recursive: true });
const now = new Date().toISOString();
const store = {
  version: 1,
  seq: 3,
  items: [
    {
      id: 'cmd-1',
      characterId: 'c1',
      target: 'work',
      kind: 'task',
      goal: '整理下载目录',
      taskCode: 'tidy',
      level: 3,
      risk: 'R1',
      state: 'reviewed',
      files: ['a.txt'],
      commands: [{ shell: 'dir' }],
      plan: '先列清单再改',
      review: { ok: true, at: now, by: 'work', reasons: [] },
      approval: {
        issuedAt: now, expiresAt: '', attempts: 1, approvedAt: '',
        codeHash: 'SECRET_HASH_1', codeIssuedAt: now, codeExpiresAt: now,
      },
      gates: [{ id: 'g1', label: '安装依赖', status: 'pending', at: now, by: 'work', note: '' }],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'cmd-2',
      characterId: 'c1',
      target: 'work',
      kind: 'task',
      goal: '改一个系统配置',
      taskCode: 'sys',
      level: 2,
      risk: 'R2',
      state: 'planned',
      plan: '先备份',
      outsideApproval: { issuedAt: now, expiresAt: now, codeHash: 'SECRET_HASH_2' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'cmd-3',
      characterId: 'c1',
      target: 'work',
      kind: 'task',
      goal: '已经做完的事',
      level: 3,
      risk: 'R1',
      state: 'done',
      result: { ok: true, summary: '完成，无残留' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'cmd-4',
      characterId: 'c1',
      target: 'qq',
      kind: 'ask',
      goal: '不是工作命令',
      level: 3,
      risk: 'R0',
      state: 'running',
      createdAt: now,
      updatedAt: now,
    },
  ],
  updatedAt: now,
};
fs.writeFileSync(path.join(charDir, 'subsystems', 'commands.json'), JSON.stringify(store, null, 2), 'utf8');

// 备份目录：taskCode=tidy → tasks/tidy/backups/<stamp>/a.txt
const backupDir = path.join(root, '_work', 'tasks', 'tidy', 'backups', '2026-11-15T21-00-00-000Z');
fs.mkdirSync(backupDir, { recursive: true });
fs.writeFileSync(path.join(backupDir, 'a.txt'), 'x', 'utf8');

const calls = [];
const json = (res, status, body) => { calls.push({ status, body }); res.statusCode = status; res.body = body; };
const supervisor = {
  status: () => ({
    ok: true,
    switches: { main: true, qq: false, bili: false, work: true },
    work: {
      armed: true, running: false, phase: '', taskId: '', sessionId: 'genzai-work-c1-cmd-1',
      error: '', pendingCommands: 2, model: 'deepseek-official/deepseek-flash', effort: 'low', startedAt: 0,
    },
    commands: [],
  }),
};

const handler = createWorkHandler({
  json,
  readBody: async (req) => req.body ?? '',
  supervisor,
  readQqConfig: () => ({ config: { subsystems: { work: { allowedRoots: ['_work'] } } } }),
  readCurrentCharacter: () => ({ id: 'c1', name: '测试角色', dir: charDir }),
  characterPaths: () => ({ dir: charDir }),
  QQBOT_ROOT: root,
  maskPath: (value) => String(value ?? '').replace(root, '<ROOT>'),
});
function res() { return { statusCode: 200, body: null }; }

// 1) GET 正常：只读快照
{
  calls.length = 0;
  const r = res();
  await handler({ method: 'GET' }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.status.enabled, true);
  assert.equal(r.body.status.sessionId, 'genzai-work-c1-cmd-1');
  assert.equal(r.body.counts.active, 2, '只把 target=work 且未结束的命令算进 active');
  assert.equal(r.body.counts.recent, 1);
  assert.equal(r.body.counts.pendingGates, 1);
  const ids = r.body.commands.map((item) => item.id).sort();
  assert.deepEqual(ids, ['cmd-1', 'cmd-2']);
  assert.ok(!r.body.commands.some((item) => item.id === 'cmd-4'), '非工作命令不能混进来');
  assert.equal(r.body.counts.allActive, 3, '全部命令应包含 QQ 的 cmd-4');
  const allIds = r.body.allCommands.map((item) => item.id).sort();
  assert.deepEqual(allIds, ['cmd-1', 'cmd-2', 'cmd-4'], '全部命令要能看见 QQ/B站/主循环的单');
  assert.equal(r.body.allCommands.find((item) => item.id === 'cmd-4').target, 'qq');
  assert.equal(r.body.allCommands.find((item) => item.id === 'cmd-4').state, 'running');
  assert.equal(r.body.commands.find((item) => item.id === 'cmd-2').outsideApproval.expiresAt, now);
  assert.equal(r.body.recent[0].result.summary, '完成，无残留');
  assert.equal(typeof r.body.recent[0].result.sent, 'number');
  assert.equal(typeof r.body.recent[0].result.failed, 'number');
  assert.equal(typeof r.body.recent[0].result.messageId, 'string');
  assert.equal(r.body.backups[0].taskCode, 'tidy');
  assert.equal(r.body.backups[0].stamps[0].files, 1);
  // P79-S2 Q4B：界面路径显示「程序目录\_work」，不再出现 $GENZAI_PROGRAM；
  // 日志/复制用的旧脱敏结果保留在 paths.masked。
  const sep = path.sep;
  assert.equal(r.body.paths.workRoot, `程序目录${sep}_work`, '工作区显示路径=程序目录\\_work');
  assert.equal(r.body.paths.taskRoot, `程序目录${sep}_work${sep}tasks`, '任务根显示路径=程序目录\\_work\\tasks');
  assert.equal(r.body.paths.commands, `程序目录${sep}character${sep}subsystems${sep}commands.json`, '命令表显示路径也走显示格式化器');
  assert.ok(!JSON.stringify(r.body.paths).includes('$GENZAI_PROGRAM'), '显示路径不再出现 $GENZAI_PROGRAM');
  assert.ok(r.body.paths.masked.workRoot.includes('<ROOT>'), 'masked 字段保留旧脱敏结果给日志/复制');
  const text = JSON.stringify(r.body);
  assert.ok(!text.includes('SECRET_HASH'), '响应里绝不允许出现 codeHash');
  const hasPlainCode = (value) => {
    if (typeof value === 'string') return /^\d{6}$/.test(value) || /^\d{12}$/.test(value);
    if (Array.isArray(value)) return value.some(hasPlainCode);
    if (value && typeof value === 'object') return Object.values(value).some(hasPlainCode);
    return false;
  };
  assert.ok(!hasPlainCode(r.body), '响应里不应出现裸的 6/12 位码');
}

// 2) 归档：只有终态命令能归档；先写归档文件，再从命令表移除
{
  // 活跃命令拒绝
  const active = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'archive', id: 'cmd-1' }) }, active);
  assert.equal(active.statusCode, 409);
  assert.equal(active.body.code, 'COMMAND_NOT_TERMINAL');

  // 未知 id
  const missing = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'archive', id: 'cmd-nope' }) }, missing);
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.body.code, 'COMMAND_NOT_FOUND');

  // 终态命令归档成功
  const archived = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'archive', id: 'cmd-3' }) }, archived);
  assert.equal(archived.statusCode, 200);
  assert.equal(archived.body.ok, true);
  assert.equal(archived.body.archived, 'cmd-3');
  assert.equal(archived.body.archivedCount, 1);
  const archiveFile = path.join(charDir, 'subsystems', 'commands-archive.json');
  assert.ok(fs.existsSync(archiveFile), '必须写归档文件');
  const archive = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
  assert.equal(archive.items[0].id, 'cmd-3');
  assert.ok(archive.items[0].archivedAt, '归档项要带归档时间');
  const storeAfter = JSON.parse(fs.readFileSync(path.join(charDir, 'subsystems', 'commands.json'), 'utf8'));
  assert.ok(!storeAfter.items.some((item) => item.id === 'cmd-3'), '归档后命令表里不应再有它');

  // GET 里 recent 清空、archived=1
  const after = res();
  await handler({ method: 'GET' }, after);
  assert.equal(after.body.counts.recent, 0);
  assert.equal(after.body.counts.archived, 1);
}

// 3) PUT 不支持；POST 未知 action → 400
{
  calls.length = 0;
  const put = res();
  await handler({ method: 'PUT' }, put);
  assert.equal(put.statusCode, 405);
  assert.equal(put.body.code, 'WORK_METHOD');
  assert.ok(calls.length === 1);

  const unknown = res();
  await handler({ method: 'POST', body: JSON.stringify({ action: 'nope' }) }, unknown);
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.body.code, 'WORK_ACTION');
}

// 3) 没有角色 → 409
{
  const noChar = createWorkHandler({
    json, supervisor,
    readQqConfig: () => ({ config: {} }),
    readCurrentCharacter: () => null,
    characterPaths: () => ({ dir: '' }),
    QQBOT_ROOT: root,
  });
  const r = res();
  await noChar({ method: 'GET' }, r);
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'WORK_NO_CHARACTER');
  assert.ok(r.body.hint);
}

// 4) supervisor 抛错 → 500 带 code
{
  const broken = createWorkHandler({
    json,
    supervisor: { status: () => { throw new Error('boom'); } },
    readQqConfig: () => ({ config: {} }),
    readCurrentCharacter: () => ({ id: 'c1', name: 'x', dir: charDir }),
    characterPaths: () => ({ dir: charDir }),
    QQBOT_ROOT: root,
  });
  const r = res();
  await broken({ method: 'GET' }, r);
  assert.equal(r.statusCode, 500);
  assert.equal(r.body.code, 'WORK_STATUS');
}

fs.rmSync(root, { recursive: true, force: true });
console.log('✓ test-work-route');
