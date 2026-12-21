#!/usr/bin/env node
/** test-memory-access.mjs —— P26 跨会话申请/授权：范围、状态机、一次性、过期、合并、限额、摘要。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  memoryAccessPath, createMemoryAccessRequest, markOwnerAsked, resolveMemoryAccessRequest,
  consumeMemoryGrant, pendingAccessLines, pendingOwnerRequests, listMemoryAccess, memoryAccessSummary,
  requesterKindOfKey, effectiveRequestStatus, effectiveGrantState, MEMORY_ACCESS_LIMITS,
} from '../src/memory-access.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-access-'));
const t0 = new Date(2026, 10, 24, 18, 0, 0).getTime();
const hour = 60 * 60 * 1000;
let failures = 0;

function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failures += 1; console.error(`  ✗ ${name}\n    ${error.message}`); }
}

console.log('test-memory-access');

try {
  check('申请方 key 判定', () => {
    assert.equal(requesterKindOfKey('private:1'), 'qq');
    assert.equal(requesterKindOfKey('group:1'), 'qq');
    assert.equal(requesterKindOfKey('bili'), 'bili');
    assert.equal(requesterKindOfKey('pet'), '');
    assert.equal(requesterKindOfKey('subsystem:main'), '');
  });

  check('建档：状态 pending-main，带历史', () => {
    const r = createMemoryAccessRequest(root, {
      requesterKey: 'group:1', query: '想读群 2 里关于猫的那段', reason: '群友在问', askId: 'cmd-1', now: t0,
    });
    assert.equal(r.ok, true);
    assert.equal(r.request.status, 'pending-main');
    assert.equal(r.request.requester, 'qq');
    assert.equal(r.request.requesterKey, 'group:1');
    assert.equal(r.request.history.at(-1).event, 'created');
    assert.ok(fs.existsSync(memoryAccessPath(root)));
    assert.ok(pendingOwnerRequests(root, { now: t0 }).length === 0);
  });

  check('重复申请合并，不新增', () => {
    const before = listMemoryAccess(root, { now: t0 }).requests.length;
    const r = createMemoryAccessRequest(root, {
      requesterKey: 'group:1', query: '想读群 2 里关于猫的那段', reason: '换成群友追问', now: t0 + 1000,
    });
    assert.equal(r.ok, true);
    assert.equal(r.merged, true);
    assert.equal(listMemoryAccess(root, { now: t0 + 1000 }).requests.length, before);
    assert.equal(r.request.reason, '换成群友追问');
    assert.ok(r.request.history.some((item) => item.event === 'merged'));
  });

  check('每申请方最多 3 条 pending', () => {
    const a = createMemoryAccessRequest(root, { requesterKey: 'private:2', query: '第一件事', now: t0 + 2000 });
    const b = createMemoryAccessRequest(root, { requesterKey: 'private:2', query: '第二件事', now: t0 + 3000 });
    const c = createMemoryAccessRequest(root, { requesterKey: 'private:2', query: '第三件事', now: t0 + 4000 });
    assert.equal(a.ok && b.ok && c.ok, true);
    const d = createMemoryAccessRequest(root, { requesterKey: 'private:2', query: '第四件事', now: t0 + 5000 });
    assert.equal(d.ok, false);
    assert.equal(d.code, 'MEMORY_ACCESS_QUEUE_FULL');
  });

  check('参数与申请方校验', () => {
    const badKey = createMemoryAccessRequest(root, { requesterKey: 'pet', query: 'x', now: t0 });
    assert.equal(badKey.code, 'MEMORY_ACCESS_REQUESTER');
    const empty = createMemoryAccessRequest(root, { requesterKey: 'group:1', query: '   ', now: t0 });
    assert.equal(empty.code, 'MEMORY_ACCESS_QUERY');
  });

  check('问主人：pending-owner 与状态行', () => {
    const list = listMemoryAccess(root, { now: t0 + 6000 }).requests;
    const target = list.find((item) => item.requesterKey === 'group:1');
    const r = markOwnerAsked(root, target.id, { now: t0 + 6000 });
    assert.equal(r.ok, true);
    assert.equal(r.request.status, 'pending-owner');
    assert.equal(pendingOwnerRequests(root, { now: t0 + 6000 }).length, 1);
    const again = markOwnerAsked(root, target.id, { now: t0 + 7000 });
    assert.equal(again.already, true);
  });

  check('同意：生成 grant，申请方能看到一行', () => {
    const req = listMemoryAccess(root, { now: t0 + 8000 }).requests.find((item) => item.requesterKey === 'group:1');
    const r = resolveMemoryAccessRequest(root, req.id, {
      approve: true, ownerAnswer: '主人说可以', grant: { title: '群 2 的猫', target: '群 2', content: '群 2 里那只猫叫奶蛙。' }, now: t0 + 8000,
    });
    assert.equal(r.ok, true);
    assert.equal(r.request.status, 'granted');
    assert.ok(r.grant.id.startsWith('g-'));
    const lines = pendingAccessLines(root, 'group:1', { now: t0 + 9000 });
    assert.equal(lines.length, 1);
    assert.equal(lines[0].kind, 'grant');
    assert.equal(lines[0].title, '群 2 的猫');
    assert.equal(pendingAccessLines(root, 'group:2', { now: t0 + 9000 }).length, 0);
  });

  check('一次性：读一次成功，第二次失败，错 key 拒绝', () => {
    const grantId = pendingAccessLines(root, 'group:1', { now: t0 + 9000 })[0].grantId;
    const wrong = consumeMemoryGrant(root, grantId, 'group:2', { now: t0 + 9000 });
    assert.equal(wrong.code, 'GRANT_SCOPE');
    const first = consumeMemoryGrant(root, grantId, 'group:1', { now: t0 + 9000 });
    assert.equal(first.ok, true);
    assert.match(first.content, /奶蛙/);
    const second = consumeMemoryGrant(root, grantId, 'group:1', { now: t0 + 10000 });
    assert.equal(second.code, 'GRANT_CONSUMED');
    assert.equal(pendingAccessLines(root, 'group:1', { now: t0 + 10000 }).length, 0);
  });

  check('拒绝：带理由，24 小时内可见，之后消失', () => {
    const created = createMemoryAccessRequest(root, { requesterKey: 'group:3', query: '想读主人的私聊', reason: '好奇', now: t0 + 20000 });
    assert.equal(created.ok, true);
    markOwnerAsked(root, created.request.id, { now: t0 + 21000 });
    const resolved = resolveMemoryAccessRequest(root, created.request.id, {
      approve: false, reason: '这条是主人私聊，不能给群里看', ownerAnswer: '不行', now: t0 + 22000,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.request.status, 'denied');
    const lines = pendingAccessLines(root, 'group:3', { now: t0 + 23000 });
    assert.equal(lines[0].kind, 'denied');
    assert.match(lines[0].reason, /主人私聊/);
    assert.equal(pendingAccessLines(root, 'group:3', { now: t0 + 23000 + 25 * hour }).length, 0);
  });

  check('授权 24 小时未读过期', () => {
    const created = createMemoryAccessRequest(root, { requesterKey: 'bili', query: '想读群 1 的梗', now: t0 + 30000 });
    assert.equal(created.ok, true);
    const resolved = resolveMemoryAccessRequest(root, created.request.id, {
      approve: true, grant: { title: '群 1 的梗', content: '梗内容', target: '群 1' }, now: t0 + 31000,
    });
    assert.equal(resolved.ok, true);
    assert.equal(pendingAccessLines(root, 'bili', { now: t0 + 31000 }).length, 1);
    assert.equal(pendingAccessLines(root, 'bili', { now: t0 + 31000 + 25 * hour }).length, 0);
    const expired = consumeMemoryGrant(root, resolved.grant.id, 'bili', { now: t0 + 31000 + 25 * hour });
    assert.equal(expired.code, 'GRANT_EXPIRED');
  });

  check('待主人超过 72 小时算过期', () => {
    const created = createMemoryAccessRequest(root, { requesterKey: 'group:4', query: '很久以前的申请', now: t0 + 40000 });
    assert.equal(created.ok, true);
    markOwnerAsked(root, created.request.id, { now: t0 + 41000 });
    const late = t0 + 41000 + 73 * hour;
    assert.equal(pendingOwnerRequests(root, { now: late }).some((item) => item.id === created.request.id), false);
    const r = resolveMemoryAccessRequest(root, created.request.id, { approve: false, reason: '太晚了', now: late });
    assert.equal(r.code, 'MEMORY_ACCESS_EXPIRED');
  });

  check('状态摘要与安全页不含授权正文', () => {
    const summary = memoryAccessSummary(root, { now: t0 + 100000 });
    assert.ok(summary.stats.totalRequests >= 5);
    assert.ok(summary.stats.activeGrants >= 0);
    assert.ok(summary.requests.length > 0);
    assert.ok(summary.grants.every((item) => item.content === undefined));
    const json = JSON.stringify(summary);
    assert.doesNotMatch(json, /奶蛙/);
  });

  check('P75-R6 / D5-BP74-09：消费/过期后正文的磁盘保留窗口（读侧只回元数据）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-access-retention-'));
    try {
      const base = t0;
      const mk = (query, content, at) => {
        const created = createMemoryAccessRequest(dir, { requesterKey: 'private:7', query, now: at });
        assert.equal(created.ok, true);
        const resolved = resolveMemoryAccessRequest(dir, created.request.id, { approve: true, grant: { title: 't', content }, now: at + 1 });
        assert.equal(resolved.ok, true);
        return resolved.grant.id;
      };
      const consumedId = mk('consumed-body', 'CONSUMED_BODY_ON_DISK，保留窗口测试', base);
      const first = consumeMemoryGrant(dir, consumedId, 'private:7', { now: base + 2 });
      assert.equal(first.ok, true);
      let disk = JSON.parse(fs.readFileSync(memoryAccessPath(dir), 'utf8'));
      assert.ok(disk.grants.find((g) => g.id === consumedId).content.includes('CONSUMED_BODY_ON_DISK'), '已消费正文在未 trim 前仍留磁盘（设计保留窗口）');
      const expiredId = mk('expired-body', 'EXPIRED_BODY_ON_DISK，过期保留窗口测试', base + 10);
      const expired = consumeMemoryGrant(dir, expiredId, 'private:7', { now: base + 10 + 25 * hour });
      assert.equal(expired.code, 'GRANT_EXPIRED');
      disk = JSON.parse(fs.readFileSync(memoryAccessPath(dir), 'utf8'));
      assert.ok(disk.grants.find((g) => g.id === expiredId).content.includes('EXPIRED_BODY_ON_DISK'), '已过期正文在未 trim 前仍留磁盘（设计保留窗口）');
      const readNow = base + 10 + 25 * hour;
      const listed = listMemoryAccess(dir, { now: readNow });
      assert.equal(listed.grants.some((g) => 'content' in g), false, 'listMemoryAccess 只回元数据（无 content）');
      assert.equal(JSON.stringify(memoryAccessSummary(dir, { now: readNow })).includes('_BODY_ON_DISK'), false, '摘要/状态行不含 grant 正文');
      assert.equal(listed.stats.activeGrants, 0);
      assert.equal(listed.stats.consumedGrants, 1);
      assert.equal(listed.stats.expiredGrants, 1);
      assert.equal(JSON.stringify(disk).includes('EXPIRED_BODY_ON_DISK'), true, '策略事实：窗口内磁盘文件仍含已过期正文（非读侧泄漏）');
    } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  });

  check('P75-R6 / D5-BP74-09：超过 20 条授权先淘汰最旧的已消费/过期正文，active 优先保留', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-access-trim-'));
    try {
      assert.equal(MEMORY_ACCESS_LIMITS.maxGrants, 20);
      const base = t0 + 500_000;
      const makeGrant = (i, consume) => {
        const at = base + i * 1000;
        const created = createMemoryAccessRequest(dir, { requesterKey: 'private:8', query: `trim-q-${i}`, now: at });
        assert.equal(created.ok, true);
        const resolved = resolveMemoryAccessRequest(dir, created.request.id, { approve: true, grant: { title: `T${i}`, content: `TRIM_BODY_${i}` }, now: at + 1 });
        assert.equal(resolved.ok, true);
        if (consume) {
          const used = consumeMemoryGrant(dir, resolved.grant.id, 'private:8', { now: at + 2 });
          assert.equal(used.ok, true);
        }
        return resolved.grant.id;
      };
      const ids = [];
      for (let i = 0; i < 18; i += 1) ids.push(makeGrant(i, true));
      ids.push(makeGrant(18, false));
      ids.push(makeGrant(19, false));
      let disk = JSON.parse(fs.readFileSync(memoryAccessPath(dir), 'utf8'));
      assert.equal(disk.grants.length, 20, '上限内 20 条都保留（含已消费正文）');
      assert.ok(disk.grants.some((g) => g.content === 'TRIM_BODY_0'), '未超上限时最旧已消费正文仍在磁盘');
      ids.push(makeGrant(20, false));
      disk = JSON.parse(fs.readFileSync(memoryAccessPath(dir), 'utf8'));
      assert.equal(disk.grants.length, 20, '第 21 条触发 trim 后保持 20 条');
      assert.equal(disk.grants.some((g) => g.content === 'TRIM_BODY_0'), false, '最旧的已消费 grant 与其正文被淘汰');
      assert.equal(disk.grants.some((g) => g.content === 'TRIM_BODY_1'), true, '次旧的已消费正文仍在窗口内');
      for (const id of ids.slice(18)) assert.ok(disk.grants.some((g) => g.id === id), 'active grant 优先保留（不因超限被淘汰）');
      let listed = listMemoryAccess(dir, { now: base + 30_000 });
      assert.equal(listed.stats.activeGrants, 3, '3 条 active 保留');
      assert.equal(listed.stats.consumedGrants, 17, '17 条已消费（18-1）保留');
      ids.push(makeGrant(21, false));
      disk = JSON.parse(fs.readFileSync(memoryAccessPath(dir), 'utf8'));
      assert.equal(disk.grants.some((g) => g.content === 'TRIM_BODY_1'), false, '再超限继续按 createdAt 淘汰最旧 inactive');
      assert.equal(disk.grants.some((g) => g.content === 'TRIM_BODY_2'), true, '较新的已消费正文保留');
      listed = listMemoryAccess(dir, { now: base + 40_000 });
      assert.equal(listed.stats.activeGrants, 4);
      assert.equal(listed.stats.consumedGrants, 16);
      assert.equal(listed.grants.every((g) => !('content' in g)), true, 'trim 后读侧仍只回元数据（无正文）');
    } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  });

  check('损坏文件当空处理', () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-access-bad-'));
    fs.mkdirSync(path.join(dir2, 'subsystems'), { recursive: true });
    fs.writeFileSync(memoryAccessPath(dir2), '{not-json', 'utf8');
    const read = listMemoryAccess(dir2, { now: t0 });
    assert.equal(read.corrupt, true);
    assert.equal(read.requests.length, 0);
    assert.equal(memoryAccessSummary('', { now: t0 }).stats.totalRequests, 0);
  });
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-memory-access 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-memory-access 通过');
