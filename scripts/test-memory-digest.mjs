#!/usr/bin/env node
/** test-memory-digest.mjs —— 记忆必读清单：只给线索/标记/id，不注入正文；scope/read tool 提示。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderMemoryDigest, renderMemoryChecklist, focusTokens, scoreLongRecall } from '../src/memory-digest.js';
import {
  appendShortMemory, appendLongMemory, appendKeyMemory, setMemoryClarity,
} from '../src/memory-write-service.js';
import { readShortTerm, writeShortTermTitle } from '../src/memory-v2.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-digest-'));
const t0 = new Date(2026, 10, 20, 12, 0, 0).getTime();
const min = 60_000;

try {
  // 同一会话，30 分钟间隔切成三轮。
  const a1 = appendShortMemory(root, { key: 'private:1', kind: 'private', text: `${'甲'.repeat(400)}`, at: new Date(t0).toISOString() }, { now: t0 });
  const a2 = appendShortMemory(root, { key: 'private:1', kind: 'private', text: '甲的第二句', at: new Date(t0 + 1 * min).toISOString() }, { now: t0 + min });
  const aId = a1.entry.id;
  writeShortTermTitle(root, aId, '第一次看海', { by: 'model' });
  const b1 = appendShortMemory(root, { key: 'private:1', kind: 'private', text: 'B_ONLY_TEXT', at: new Date(t0 + 40 * min).toISOString() }, { now: t0 + 40 * min });
  writeShortTermTitle(root, b1.entry.id, '模糊的下午', { by: 'model' });
  setMemoryClarity(root, { layer: 'short', id: b1.entry.id, value: 4, now: t0 + 40 * min });
  const c1 = appendShortMemory(root, { key: 'private:1', kind: 'private', text: 'C_UNNAMED_TEXT', at: new Date(t0 + 90 * min).toISOString() }, { now: t0 + 90 * min });

  const digest = renderMemoryChecklist(root, {
    key: 'private:1', platform: 'qq', focusText: '看海',
    now: t0 + 2 * 60 * min,
    budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.match(digest, /【记忆 · 本会话】/);
  assert.match(digest, /home_memory_deep/);
  assert.match(digest, /【短时 · 本会话】/);
  // P52-R6：同场景同日 ≤2 条轮次合并成一行“当日流水”，每轮标题/清晰度/id 仍可读。
  assert.match(digest, /\[必读·清晰10\]/);
  assert.match(digest, /当日流水 3 轮：/, '同场景同日 ≤2 条轮次应合并成一行');
  assert.match(digest, /第一次看海/);
  assert.match(digest, new RegExp(`id=${aId}`));
  assert.match(digest, /模糊的下午（清晰4，id=/, '1–5 轮次应显示标题，清晰度/id 逐轮可读');
  assert.match(digest, new RegExp(`id=${b1.entry.id}`), '合并后每轮 id 仍可读');
  assert.equal((digest.match(/^- \[/gm) ?? []).length, 1, '三轮小轮次合并成一行');
  const rawShort = readShortTerm(root, { key: 'private:1', hours: 24 * 365, maxEvents: 100, now: t0 + 2 * 60 * min });
  assert.equal(rawShort.length, 4, '合并只改显示，不改原始短时记录');
  assert.doesNotMatch(digest, /B_ONLY_TEXT/, '1–5 不应显示正文');
  assert.doesNotMatch(digest, /甲{20}/, '6–10 也不应注入正文');
  assert.doesNotMatch(digest, /C_UNNAMED_TEXT/, '未命名也不应注入正文');
  assert.match(digest, /未命名：.*id=/, '未命名应提醒取名');
  assert.ok(digest.includes(`id=${c1.entry.id}`));
  assert.doesNotMatch(digest, /完整版可读/, '清单不应再出现正文截断标记');

  // >2 条的轮次保持现状：一轮一行（带条数），不并进当日流水。
  const bigA = appendShortMemory(root, {
    key: 'private:9', kind: 'private', text: '大轮一',
    at: new Date(t0 + 180 * min).toISOString(),
  }, { now: t0 + 180 * min });
  appendShortMemory(root, { key: 'private:9', kind: 'private', text: '大轮二', at: new Date(t0 + 185 * min).toISOString() }, { now: t0 + 185 * min });
  appendShortMemory(root, { key: 'private:9', kind: 'private', text: '大轮三', at: new Date(t0 + 190 * min).toISOString() }, { now: t0 + 190 * min });
  const bigDigest = renderMemoryChecklist(root, {
    mode: 'qq', key: 'private:9', platform: 'qq', focusText: '', now: t0 + 4 * 60 * min,
    budgets: { short: 6000, total: 12000 },
  });
  assert.match(bigDigest, new RegExp(`id=${bigA.entry.id}`));
  assert.match(bigDigest, /｜3条/, '>2 条的轮次仍一轮一行并带条数');
  assert.doesNotMatch(bigDigest, /当日流水/, '>2 条的轮次不并进当日流水');

  // 长时：只给目录线索；相关只标 ★，不读正文。
  appendLongMemory(root, {
    title: '看海的那天', review: '那天海很蓝，风也很大。', thought: '心里安静。',
    scope: 'private:1', at: new Date(t0).toISOString(),
  }, { now: t0 });
  appendLongMemory(root, {
    title: '别的私聊', review: '不应该出现在群聊里。', scope: 'private:999',
    at: new Date(t0).toISOString(),
  }, { now: t0 });
  appendKeyMemory(root, {
    category: 'moved', title: '一次搬家', summary: '从旧房子搬到新房子', story: '那天下了雨。',
    scope: 'private:1', time: ['2026-11-20'],
  }, { now: t0 });

  // P26：B站私信单独成桶；B站自己看全部，主循环只看主人那部分。
  const biliOwner = appendShortMemory(root, {
    key: 'bili-dm', kind: 'bili', source: 'inbound', speaker: '主人', speakerId: 'owner-mid',
    text: 'B站主人私信：看看这个', isOwner: true, at: new Date(t0 + 10 * min).toISOString(),
  }, { now: t0 + 10 * min });
  const biliPeer = appendShortMemory(root, {
    key: 'bili-dm', kind: 'bili', source: 'inbound', speaker: '路人', speakerId: 'peer-mid',
    text: 'B站陌生人私信：你好', isOwner: false, at: new Date(t0 + 20 * min).toISOString(),
  }, { now: t0 + 20 * min });
  // P52-F2：B站公开活动（bili）也要进 QQ 主人私聊/主循环的短时清单。
  const biliPublic = appendShortMemory(root, {
    key: 'bili', kind: 'bili', source: 'self',
    text: 'B站公开活动：看了《公开片》', at: new Date(t0 + 30 * min).toISOString(),
  }, { now: t0 + 30 * min });
  // P46：控制台 key=console 只进主人清单，不进群聊清单。
  const consoleMsg = appendShortMemory(root, {
    key: 'console', kind: 'console', source: 'inbound', speaker: '主人', isOwner: true,
    text: '控制台里只给主人看的话', at: new Date(t0 + 25 * min).toISOString(),
  }, { now: t0 + 25 * min });

  const digest2 = renderMemoryChecklist(root, {
    key: 'private:1', platform: 'qq', focusText: '看海',
    now: t0 + 2 * 60 * min,
    budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.match(digest2, /【长时 · 目录】/);
  assert.match(digest2, /看海的那天/);
  assert.match(digest2, /★相关/);
  assert.doesNotMatch(digest2, /那天海很蓝/, '长时不应注入正文');
  assert.doesNotMatch(digest2, /【长时 · 自动想起】/, '不应再有自动正文段');
  assert.match(digest2, /【关键 · 索引】/);
  assert.match(digest2, /一次搬家/);
  assert.doesNotMatch(digest2, /从旧房子搬到新房子|那天下了雨/, '关键不应注入摘要/正文');

  const groupDigest = renderMemoryChecklist(root, {
    key: 'group:1', platform: 'qq', focusText: '看海', now: t0 + 2 * 60 * min,
    budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.doesNotMatch(groupDigest, /别的私聊/, '群聊不应看到别的私聊长时');
  assert.doesNotMatch(groupDigest, new RegExp(`id=${consoleMsg.entry.id}`), '群聊不应看到控制台短时');
  assert.doesNotMatch(groupDigest, new RegExp(`id=${biliPublic.entry.id}`), '群聊不应看到 B站公开活动');

  // P74-R3：主循环清单默认只列内围；home_memory_deep 的主循环入口用 readMode='on-demand' 可列全部非真空记忆。
  const mainDigest = renderMemoryChecklist(root, {
    mode: 'owner', ownerQQ: '1', key: '', platform: 'main', focusText: '', now: t0 + 2 * 60 * min,
    readMode: 'on-demand',
    budgets: { short: 4000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.match(mainDigest, /【记忆 · 本会话】/);
  assert.match(mainDigest, /【短时 · 本会话】/);
  assert.match(mainDigest, /第一次看海/, '主循环 on-demand 清单可列私聊短时');
  assert.match(mainDigest, /别的私聊/, '主循环 on-demand 清单可列别的私聊长时（非真空）');
  assert.match(mainDigest, new RegExp(`id=${biliOwner.entry.id}`), '主人 B站私信应出现在主循环 on-demand 清单');
  assert.match(mainDigest, new RegExp(`id=${biliPublic.entry.id}`), 'B站公开活动应出现在主循环 on-demand 清单');
  assert.match(mainDigest, new RegExp(`id=${consoleMsg.entry.id}`), '主循环清单应包含控制台短时');
  assert.match(mainDigest, /主循环｜id=/, '控制台轮次场景应显示「主循环」');
  // 默认（注入口径）主循环只列内围：console 在，普通私聊/群/B站平台记录不在。
  const mainDefaultDigest = renderMemoryChecklist(root, {
    mode: 'owner', ownerQQ: '1', key: '', platform: 'main', focusText: '', now: t0 + 2 * 60 * min,
    budgets: { short: 6000, total: 12000 },
  });
  assert.match(mainDefaultDigest, new RegExp(`id=${consoleMsg.entry.id}`), '主循环默认清单含控制台（内围）');
  assert.doesNotMatch(mainDefaultDigest, /第一次看海/, '主循环默认清单不含普通私聊');
  assert.doesNotMatch(mainDefaultDigest, new RegExp(`id=${biliPublic.entry.id}`), '主循环默认清单不含 B站平台记录');

  // P74-R3：QQ 主人私聊（管理员面）默认也只本会话；不再含 console / B站 / 别的私聊。
  const qqOwnerDigest = renderMemoryChecklist(root, {
    mode: 'qq', key: 'private:1', ownerQQ: '1', platform: 'qq', focusText: '', now: t0 + 2 * 60 * min,
    budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.match(qqOwnerDigest, /看海的那天/, 'QQ 主人私聊可读本会话自己的长时');
  assert.match(qqOwnerDigest, /一次搬家/, 'QQ 主人私聊可读本会话自己的关键索引');
  assert.doesNotMatch(qqOwnerDigest, new RegExp(`id=${consoleMsg.entry.id}`), 'P74-R3：QQ 主人私聊默认不含控制台短时');
  assert.doesNotMatch(qqOwnerDigest, new RegExp(`id=${biliPublic.entry.id}`), 'P74-R3：QQ 主人私聊默认不含 B站公开活动');
  assert.doesNotMatch(qqOwnerDigest, new RegExp(`id=${biliOwner.entry.id}`), 'P74-R3：QQ 主人私聊默认不含 bili-dm');
  const qqPeerDigest = renderMemoryChecklist(root, {
    mode: 'qq', key: 'private:2', ownerQQ: '1', platform: 'qq', focusText: '', now: t0 + 2 * 60 * min,
    budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.doesNotMatch(qqPeerDigest, new RegExp(`id=${consoleMsg.entry.id}`), 'QQ 普通私聊清单不应包含控制台短时');
  assert.doesNotMatch(qqPeerDigest, new RegExp(`id=${biliPublic.entry.id}`), 'QQ 普通私聊清单不应包含 B站公开活动');
  // 旧的 all 兼容调用（platform=qq、空 key）等同主循环默认口径；工作只读自己的桶，不读任何聊天内围。
  const allDigest = renderMemoryChecklist(root, {
    mode: 'all', key: '', platform: 'qq', focusText: '', now: t0 + 2 * 60 * min,
    budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.match(allDigest, new RegExp(`id=${consoleMsg.entry.id}`), '默认 all 模式仍能看到控制台');
  const workAllDigest = renderMemoryChecklist(root, {
    mode: 'all', key: '', platform: 'work', excludeKeys: ['console'], focusText: '', now: t0 + 2 * 60 * min,
    budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.doesNotMatch(workAllDigest, new RegExp(`id=${consoleMsg.entry.id}`), '工作看不到控制台');
  assert.doesNotMatch(workAllDigest, new RegExp(`id=${aId}`), 'P74-R3：工作看不到普通 QQ 私聊短时');
  assert.doesNotMatch(workAllDigest, /看海的那天/, '工作看不到角色私聊长时');
  const biliDigest = renderMemoryChecklist(root, {
    mode: 'bili', key: 'bili', platform: 'bili', focusText: '', now: t0 + 2 * 60 * min,
    budgets: { short: 6000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.match(biliDigest, /【记忆 · B站自己的】/);
  assert.match(biliDigest, new RegExp(`id=${biliOwner.entry.id}`), 'B站应看到自己的主人私信');
  assert.match(biliDigest, /2条/, 'B站主人+陌生人私信在 30 分钟内聚成同一轮');
  assert.doesNotMatch(biliDigest, /第一次看海/, 'B站不应看到 QQ 私聊短时');
  const accessDigest = renderMemoryChecklist(root, {
    mode: 'all', key: '', platform: 'qq', now: t0 + 2 * 60 * min,
    accessLines: [
      { kind: 'grant', grantId: 'g-test-1', title: '群 2 的猫' },
      { kind: 'denied', requestId: 'ma-test-1', reason: '这是主人私聊' },
    ],
  });
  assert.match(accessDigest, /【跨会话记忆 · 主人同意】/);
  assert.match(accessDigest, /grantId="g-test-1"/);
  assert.match(accessDigest, /【跨会话申请 · 结果】/);
  assert.match(accessDigest, /ma-test-1.*主人私聊/);
  const workDigest = renderMemoryChecklist(root, {
    mode: 'work', key: '', platform: 'work', focusText: '', now: t0 + 2 * 60 * min,
    budgets: { short: 3000, long: 3000, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 },
  });
  assert.equal(workDigest, '', '工作不应注入记忆清单');

  // 打分/分词基础。
  assert.ok(focusTokens('我想看海').has('看海'));
  assert.ok(scoreLongRecall({ title: '看海', people: [], place: [], tags: [], review: '' }, focusTokens('看海')) >= 6);
  assert.equal(scoreLongRecall({ title: '无关', review: '' }, focusTokens('看海')), 0);

  // 提示词只放入口，不放清单/正文。
  const pointer = renderMemoryDigest(root, { key: 'private:1', platform: 'qq', now: t0 + 2 * 60 * min });
  assert.match(pointer, /【记忆 · 入口】/);
  assert.match(pointer, /layer="checklist"/);
  assert.doesNotMatch(pointer, /\[必读|\[可读|id=/, '入口不应包含清单条目');

  // 空角色不崩。
  assert.equal(renderMemoryDigest('', {}), '');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('✅ test-memory-digest: 全部通过');
