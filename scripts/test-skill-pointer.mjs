// P27-R3：技巧入口只交代工具，不注入书单/正文。
// P58-R5：入口按场景附 ≤3 本（书号+标题+什么时候用），整块仍 ≤400，正文仍要 read。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderSkillPointer, SKILL_POINTER_HEADER } from '../src/skill-pointer.js';
import { saveSkill } from '../src/skills.js';
import { writeSkillShelves } from '../src/skill-shelves.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

const base = renderSkillPointer({});
ok(base.includes(SKILL_POINTER_HEADER), '有入口标题');
ok(base.includes('home_skill(list)') && base.includes('home_skill(search') && base.includes('home_skill(read'), '只交代三个读动作');
ok(!/#\d{3}/.test(base), '不出现书号清单');
ok(!base.includes('正文：'), '不注入正文');
ok(base.length < 400, '入口足够短');

const requester = renderSkillPointer({ canRequest: true });
ok(requester.includes('home_skill(request'), '子系统有申请指引');

const admin = renderSkillPointer({ isAdmin: true, pendingRequests: 2, pendingResults: 1 });
ok(admin.includes('待审 2 条') && admin.includes('home_skill_admin(requests)'), '主循环有待审行');
ok(admin.includes('1 条技巧申请结果'), '有结果行');
ok(!renderSkillPointer({ isAdmin: true }).includes('待审 0 条'), '0 条待审不写');

// 外部拼好的书单行：整块仍 ≤400。
const fixed = renderSkillPointer({ shelfLine: '【技巧 · 用得上】\n- 01 甲：什么时候用甲\n- 02 乙：什么时候用乙' });
ok(fixed.includes('【技巧 · 用得上】') && fixed.length <= 400, 'shelfLine 直接可用且 ≤400');

// P58-R5：按场景算书单（3 本）→ 有标题、无正文、整块 ≤400；同会话第二次不再重复。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skill-pointer-'));
try {
  saveSkill(tmp, { id: 'p1', title: '发送失败可能就是发出去了', summary: '发送报失败不代表真没发出去', whenToUse: '发完没回执时先看这条', body: '先确认再补发', readers: ['qq-owner', 'qq-private', 'qq-group'] });
  saveSkill(tmp, { id: 'p2', title: '反鱼八股：说人话', summary: '别摊三条', whenToUse: '觉得话太长太空时读', body: '正文', readers: ['qq-owner', 'qq-private'] });
  saveSkill(tmp, { id: 'p3', title: '主动找主人', summary: '只在私聊、有由头时主动开口', body: '正文', readers: ['qq-owner', 'qq-private'] });
  saveSkill(tmp, { id: 'p4', title: '主循环 wait 的超时要按参数传递', summary: 'wait 300000 现在可用；15 秒 abort 是旧客户端超时', body: '正文', readers: ['qq-owner', 'qq-private'] });
  saveSkill(tmp, { id: 'p5', title: '我现在怎么看', summary: '我的判断、依据与改动记录', body: '正文', readers: ['qq-owner', 'qq-private'] });
  writeSkillShelves(path.join(tmp, 'skills'), { version: 1, shelves: { main: [1, 2, 3, 4, 5], qq: [1, 2, 3, 4, 5], bili: [], work: [], paint: [], pet: [] } });
  const withShelf = renderSkillPointer({
    canRequest: true, isAdmin: false, pendingResults: 1,
    shelf: { characterDir: tmp, scene: 'qq-owner', sessionKey: 'private:10001', limit: 3 },
  });
  ok(withShelf.length <= 400, 'QQ 技巧块（入口+书单）≤400', String(withShelf.length));
  ok(withShelf.includes('【技巧 · 用得上】'), 'QQ 块带书单题头');
  ok(withShelf.includes('发送失败可能就是发出去了') && withShelf.includes('发完没回执时先看这条'), 'QQ 块带书号+标题+什么时候用');
  ok(withShelf.includes('反鱼八股：说人话') && withShelf.includes('主动找主人'), 'QQ 块带 3 个标题');
  ok(!withShelf.includes('主循环 wait 的超时要按参数传递'), 'QQ 首轮只给 3 本（后面 2 本留给冷却后补）');
  ok(!withShelf.includes('先确认再补发'), 'QQ 块不注入正文');
  ok(withShelf.includes(SKILL_POINTER_HEADER), '书单没有挤掉工具入口');
  const again = renderSkillPointer({
    canRequest: true, isAdmin: false, pendingResults: 1,
    shelf: { characterDir: tmp, scene: 'qq-owner', sessionKey: 'private:10001', limit: 3 },
  });
  ok(!again.includes('【技巧 · 用得上】'), '同一 QQ 会话第二次不再重复书单');
  const otherKey = renderSkillPointer({
    canRequest: true, shelf: { characterDir: tmp, scene: 'qq-owner', sessionKey: 'private:20002', limit: 3 },
  });
  ok(!otherKey.includes('发送失败可能就是发出去了'), '另一会话但 6 小时内冷却 → 也不重复');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (process.exitCode) console.error('\n❌ test-skill-pointer 失败');
else console.log(`\n✅ test-skill-pointer 通过（${passed} 项）`);
