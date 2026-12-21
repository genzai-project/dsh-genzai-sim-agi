#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-pet-bubble-follow.mjs —— P68-B2：气泡去壳 + 点她推进 + 跟随她移动 纯逻辑门禁。
 *
 * 主人原话（2026-12-13）：
 *   1.「把气泡框的『她说』『X』『继续说』默认去除，改为点击一次直接按反应说下一句话，但不频繁刷新。」
 *   2.「气泡框没有跟随角色移动。」
 *
 * 覆盖（不起 Electron）：
 *   1. 纯逻辑（从 pet-app/src/main.js 的 P68-B2 PURE 区块切出来跑）：
 *      回复按字数 8–20s 自动收、悬停暂停剩余时间、点她推进的 1.2s 冷却 / 每分钟 12 次上限 /
 *      chatInFlight 忽略 / 同一句 10 分钟不重复轮转 / 33ms 跟随节流 / <2px 抖动保护；
 *   2. 尾巴跟随她的头：复用 B1 的 placeBubbleCard（不新写几何），6 次移动里 tailOffset 跟着头中心重算；
 *   3. 渲染层契约：reply/status 去壳（标题/×/继续说都不显示，输入窗保留 ×）、
 *      推进/尾巴/悬停三条窄 IPC、推进不重放弹出动画；
 *   4. 主进程接线：move → scheduleBubbleFollow → runBubbleFollow（不新写几何）、
 *      点她 → handleCharacterClick（部位反应语义不变：right/startle/revoke 不走推进）。
 *
 * 运行：node scripts/test-pet-bubble-follow.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PET_APP = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app');
const require = createRequire(import.meta.url);
const bubble = require(path.join(PET_APP, 'src', 'bubble-hit.js'));

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const same = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(a === b, label, `实际 ${a}，期望 ${b}`);
};
const near = (actual, expected, tolerance, label) => {
  ok(Math.abs(Number(actual) - Number(expected)) <= tolerance, label,
    `实际 ${actual}，期望 ${expected} ±${tolerance}`);
};
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ── 0. 从 main.js 切出纯逻辑区块 ─────────────────────────────────────────
console.log('## 0. 纯逻辑区块（main.js · P68-B2 PURE / FOLLOW PURE）');
const mainSource = read('plugins/dsh-genzai-sim-agi/pet-app/src/main.js');
const sliceBlock = (beginMarker, endMarker) => {
  const beginAt = mainSource.indexOf(beginMarker);
  const endAt = mainSource.indexOf(endMarker);
  if (beginAt < 0 || endAt <= beginAt) return '';
  return mainSource.slice(mainSource.indexOf('\n', beginAt) + 1, endAt);
};
const clickBlock = sliceBlock('// ── P68-B2 PURE BEGIN', '// ── P68-B2 PURE END');
const followBlock = sliceBlock('// ── P68-B2 FOLLOW PURE BEGIN', '// ── P68-B2 FOLLOW PURE END');
ok(clickBlock.length > 0, 'main.js 有 P68-B2 PURE BEGIN/END 标记（去壳/推进纯逻辑）');
ok(followBlock.length > 0, 'main.js 有 P68-B2 FOLLOW PURE BEGIN/END 标记（跟随纯逻辑）');
let pure = {};
try {
  pure = new Function(`${clickBlock}\n${followBlock}\nreturn {
    BUBBLE_FOLLOW_MIN_MS, BUBBLE_FOLLOW_MOVE_EPS, BUBBLE_CLICK_COOLDOWN_MS, BUBBLE_CLICK_PER_MINUTE,
    BUBBLE_LINE_REPEAT_MS, BUBBLE_LINE_CLIP,
    bubbleReplyTtlMs, bubbleHideRemaining, bubbleFollowThrottle, bubbleFollowMoved,
    bubbleClickGate, bubblePickAdvance, bubbleClickLinePool,
  };`)();
  ok(true, '纯逻辑区块可解析、可执行（无 Electron 依赖）');
} catch (error) {
  ok(false, '纯逻辑区块可解析、可执行（无 Electron 依赖）', String(error?.message ?? error));
}
const {
  BUBBLE_FOLLOW_MIN_MS, BUBBLE_FOLLOW_MOVE_EPS, BUBBLE_CLICK_COOLDOWN_MS, BUBBLE_CLICK_PER_MINUTE,
  BUBBLE_LINE_REPEAT_MS, BUBBLE_LINE_CLIP,
  bubbleReplyTtlMs, bubbleHideRemaining, bubbleFollowThrottle, bubbleFollowMoved,
  bubbleClickGate, bubblePickAdvance, bubbleClickLinePool,
} = pure;

same(BUBBLE_FOLLOW_MIN_MS, 33, '跟随节流 = 33ms（≈30fps）');
same(BUBBLE_FOLLOW_MOVE_EPS, 2, '<2px 抖动保护阈值 = 2px');
same(BUBBLE_CLICK_COOLDOWN_MS, 1200, '推进冷却 = 1.2s');
same(BUBBLE_CLICK_PER_MINUTE, 12, '每分钟最多 12 次推进');
same(BUBBLE_LINE_REPEAT_MS, 10 * 60 * 1000, '同一句 10 分钟不重复');
for (const name of ['bubbleReplyTtlMs', 'bubbleHideRemaining', 'bubbleFollowThrottle', 'bubbleFollowMoved', 'bubbleClickGate', 'bubblePickAdvance', 'bubbleClickLinePool']) {
  ok(typeof pure[name] === 'function', `导出 ${name}`);
}

// ── 1. 回复按字数 8–20s 自动收 ────────────────────────────────────────────
console.log('\n## 1. 回复自动收（8s + 字数×0.12s，封顶 20s）');
same(bubbleReplyTtlMs('好呀。'), 8360, '3 个字 → 8.36s');
same(bubbleReplyTtlMs(''), 8000, '空文本 → 下限 8s');
same(bubbleReplyTtlMs('一个字'), 8360, '3 个码点同上');
same(bubbleReplyTtlMs('😊'), 8120, 'emoji 按 1 个码点算 → 8.12s');
same(bubbleReplyTtlMs('啊'.repeat(50)), 14000, '50 个字 → 14s');
same(bubbleReplyTtlMs('啊'.repeat(99)), 19880, '99 个字 → 19.88s（未封顶）');
same(bubbleReplyTtlMs('啊'.repeat(100)), 20000, '100 个字 → 封顶 20s');
same(bubbleReplyTtlMs('啊'.repeat(1000)), 20000, '超长文本仍封顶 20s（不无限挂）');
same(bubbleReplyTtlMs(null), 8000, 'null → 8s（不产生 NaN）');

// ── 2. 悬停暂停计时 ──────────────────────────────────────────────────────
console.log('\n## 2. 悬停暂停/恢复（读字用）');
same(bubbleHideRemaining(10000, 6000), 4000, '悬停时离截止还有 4s');
same(bubbleHideRemaining(10000, 12000), 0, '已过截止 → 0（不会负）');
same(bubbleHideRemaining(0, 5), 0, '没有截止时间 → 0');
same(bubbleHideRemaining(Number.NaN, 5), 0, '非法截止 → 0');
{
  // 暂停：存下剩余；恢复：now + 剩余 = 新截止；剩余仍等于原值。
  const pausedAt = 6000;
  const remaining = bubbleHideRemaining(10000, pausedAt);
  const resumedDeadline = pausedAt + remaining;
  same(remaining, 4000, '暂停拿到剩余 4s');
  same(bubbleHideRemaining(resumedDeadline, pausedAt), 4000, '恢复后从 4s 继续（不重新从头算）');
  same(bubbleHideRemaining(resumedDeadline, pausedAt + 3999), 1, '恢复计时线性递减');
}

// ── 3. 跟随节流：33ms 取最后一次 ─────────────────────────────────────────
console.log('\n## 3. 跟随节流（33ms，合并期间取最后一次）');
same(bubbleFollowThrottle({ lastAt: 0 }, 1000), { run: true, waitMs: 0 }, '首次 → 立刻跑');
same(bubbleFollowThrottle({ lastAt: 1000 }, 1020), { run: false, waitMs: 13 }, '20ms 内 → 再等 13ms');
same(bubbleFollowThrottle({ lastAt: 1000 }, 1032), { run: false, waitMs: 1 }, '差 1ms 到点 → 等 1ms');
same(bubbleFollowThrottle({ lastAt: 1000 }, 1033), { run: true, waitMs: 0 }, '满 33ms → 跑');
same(bubbleFollowThrottle({ lastAt: 1000 }, 2000), { run: true, waitMs: 0 }, '远超 33ms → 跑');
same(bubbleFollowThrottle({ lastAt: 1000 }, 900), { run: true, waitMs: 0 }, '时钟回拨 → 不卡死（直接跑）');
same(bubbleFollowThrottle(null, 5), { run: true, waitMs: 0 }, '缺状态 → 跑');

// ── 4. <2px 抖动保护 ────────────────────────────────────────────────────
console.log('\n## 4. <2px 不重设窗口');
ok(bubbleFollowMoved({ x: 100, y: 100 }, { x: 101, y: 101 }) === false, '1px/1px → 不动窗');
ok(bubbleFollowMoved({ x: 100, y: 100 }, { x: 101.9, y: 100 }) === false, '1.9px → 不动窗');
ok(bubbleFollowMoved({ x: 100, y: 100 }, { x: 102, y: 100 }) === true, '2px → 动窗');
ok(bubbleFollowMoved({ x: 100, y: 100 }, { x: 100, y: 98 }) === true, '竖直 2px → 动窗（走路/爬窗口都算）');
ok(bubbleFollowMoved({ x: 100, y: 100 }, { x: 99, y: 99 }) === false, '反向 1px → 不动窗');
ok(bubbleFollowMoved(null, { x: 1, y: 1 }) === true, '没有上次位置 → 必须动窗');
ok(bubbleFollowMoved({ x: 0, y: 0 }, { x: Number.NaN, y: 0 }) === true, '非法坐标 → 走「要动」分支（宁可重设）');
{
  // 连续 +1px 的抖动保护要「累积」：拿上次真正落窗的位置比，2 次 1px 之后才动。
  const applied = { x: 300, y: 500 };
  const afterOne = { x: 301, y: 500 };
  const afterTwo = { x: 302, y: 500 };
  ok(bubbleFollowMoved(applied, afterOne) === false && bubbleFollowMoved(applied, afterTwo) === true,
    '连续两次 +1px：第一次不动、累计 2px 才动（用上次落窗位置比）');
}

// ── 5. 点她推进的门：冷却 / 每分钟上限 / chatInFlight ──────────────────────
console.log('\n## 5. 点她推进的防抖门');
{
  let gate = { lastAt: 0, windowStart: 0, count: 0 };
  const first = bubbleClickGate(gate, { now: 100000 });
  ok(first.allow === true && first.state.count === 1, '第一次点击放行（count=1）');
  gate = first.state;
  const cooldown = bubbleClickGate(gate, { now: 100000 + 1199 });
  ok(cooldown.allow === false && cooldown.reason === 'cooldown' && cooldown.waitMs === 1,
    '1.199s 内 → 冷却（再等 1ms）');
  same(cooldown.state, gate, '冷却不消耗状态（下一次还按原冷却算）');
  const second = bubbleClickGate(gate, { now: 100000 + 1200 });
  ok(second.allow === true && second.state.count === 2, '满 1.2s → 放行');
  const chat = bubbleClickGate(second.state, { now: 100000 + 5000, chatInFlight: true });
  ok(chat.allow === false && chat.reason === 'chat', '她正在回话 → 忽略（不打断）');
  same(chat.state, second.state, 'chatInFlight 不改状态（回完还能按原节奏点）');
}
{
  // 一分钟窗口：12 次放行，第 13 次静默（只有 reason，没有 error 字段）。
  let gate = { lastAt: 0, windowStart: 0, count: 0 };
  let allowed = 0;
  let blocked = null;
  for (let index = 0; index < 14; index += 1) {
    const result = bubbleClickGate(gate, { now: 200000 + index * 1200 });
    if (result.allow) { allowed += 1; gate = result.state; }
    else if (!blocked) blocked = { index: index + 1, result };
  }
  same(allowed, 12, '一分钟内放行 12 次');
  ok(Boolean(blocked) && blocked.index === 13 && blocked.result.reason === 'cap', '第 13 次 → 上限拦截');
  ok(blocked && !('error' in blocked.result) && !('message' in blocked.result), '超限静默（不报错、不带提示文案）');
}
{
  // 跨过 60 秒窗口 → 计数清零，重新放行。
  let gate = { lastAt: 0, windowStart: 0, count: 0 };
  for (let index = 0; index < 12; index += 1) gate = bubbleClickGate(gate, { now: 300000 + index * 1200 }).state;
  const capped = bubbleClickGate(gate, { now: 300000 + 12 * 1200 });
  ok(capped.allow === false && capped.reason === 'cap', '12 次后停住');
  const rolled = bubbleClickGate(gate, { now: 300000 + 61000 });
  ok(rolled.allow === true && rolled.state.count === 1, '过了 60s 窗口 → 计数重置、重新放行');
}
{
  // 时钟回拨不算冷却（elapsed < 0 走放行）。
  const back = bubbleClickGate({ lastAt: 500000, windowStart: 500000, count: 3 }, { now: 400000 });
  ok(back.allow === true, '时钟回拨 → 不卡在冷却里');
}

// ── 6. 台词轮转 + 10 分钟不重复 ──────────────────────────────────────────
console.log('\n## 6. 台词轮转（同一句 10 分钟不重复）');
{
  const pool = Array.from({ length: 12 }, (_, n) => `第 ${n + 1} 句`);
  let state = { cursor: 0, recent: [] };
  const seen = [];
  for (let index = 0; index < 12; index += 1) {
    const picked = bubblePickAdvance(pool, state, { now: 1000 + index * 1300 });
    state = picked.state;
    seen.push(picked.text);
  }
  same(new Set(seen).size, 12, '12 次推进 = 12 句不重复（池子 12 条）');
  same(seen[0], '第 1 句', '从池子第一条开始按顺序推进');
  same(seen[11], '第 12 句', '第 12 次到池尾');
  const next = bubblePickAdvance(pool, state, { now: 1000 + 12 * 1300 });
  ok(next.text === '第 1 句' && next.index === 0, '池子轮完 → 回到第 1 句继续轮转（不卡死）');
}
{
  // 10 分钟窗口：刚说过的跳过；过期后可再用。
  const pool = ['a', 'b', 'c'];
  let state = { cursor: 0, recent: [] };
  let picked = bubblePickAdvance(pool, state, { now: 0 });
  state = picked.state;
  same(picked.text, 'a', '第一句 a');
  picked = bubblePickAdvance(pool, state, { now: 1000 });
  state = picked.state;
  same(picked.text, 'b', '第二句跳过刚说过的 a → b');
  picked = bubblePickAdvance(pool, state, { now: 2000 });
  state = picked.state;
  same(picked.text, 'c', '第三句 → c');
  const capped = bubblePickAdvance(pool, state, { now: 3000 });
  same(capped.text, 'a', '3 条都在 10 分钟冷却里 → 允许重说，按 cursor 轮转（不空、不报错）');
  // 10 分钟后：recent 清掉，最早那句重新可选。
  const old = { cursor: 1, recent: [{ text: 'a', at: 0 }, { text: 'b', at: 0 }, { text: 'c', at: 0 }] };
  const fresh = bubblePickAdvance(pool, old, { now: 10 * 60 * 1000 + 1 });
  ok(fresh.text === 'b', `超过 10 分钟 → 冷却清空、从 cursor 继续（${fresh.text}）`);
  same(fresh.state.recent.length, 1, '只保留新的这一句在去重表里');
}
{
  const empty = bubblePickAdvance([], { cursor: 0, recent: [] }, { now: 1 });
  ok(empty.text === '' && empty.index === -1, '空池子 → 空文本（不抛错）');
  const dirty = bubblePickAdvance([null, '', '  ', '好'], null, { now: 1 });
  ok(dirty.text === '好' && dirty.index === 0, '脏池子过滤空项');
  const capped = bubblePickAdvance(Array.from({ length: 30 }, (_, n) => '啊'.repeat(200) + n), { cursor: 0, recent: [] }, { now: 1 });
  ok(capped.text.length <= BUBBLE_LINE_CLIP, '单句超长按 120 字截断（气泡不撑爆）');
}

// ── 7. 本地台词池（≥12 条可轮转）────────────────────────────────────────
console.log('\n## 7. 点她推进的本地台词池');
{
  const doc = {
    events: { click: ['干嘛呀。', '戳我？', '在呢在呢。'] },
    reactions: {
      pat: ['唔…舒服。', '再摸一下。', '头要秃啦。'],
      poke: ['戳我干嘛。', '呀。', '再戳就生气了。'],
      tail: ['尾巴不能拽！', '别抓那里。'],
      tickle: ['哈哈…别挠。'], happy: ['嘿嘿。'], shy: ['脸好热。'], angry: ['哼。'],
      startle: ['吓我一跳！'], hold: ['放我下来。'], right: ['嗯？'], dizzy: ['转晕了。'],
    },
  };
  const pool = bubbleClickLinePool(doc);
  ok(pool.length >= 12, `池子 ≥12 条（${pool.length}）`);
  same(pool[0], '干嘛呀。', '先按事件 click 组，再按固定反应组顺序摊平');
  same(new Set(pool).size, pool.length, '池子内去重');
  const dup = bubbleClickLinePool({ reactions: { pat: ['同一句', '同一句'], poke: ['另一句'] } });
  same(dup, ['另一句', '同一句'], '跨组重复的同一句只留一次（组顺序 poke→pat）');
  same(bubbleClickLinePool(null), [], '缺文档 → 空池子（不抛错）');
  // 真实默认台词（lib/pet-lines.js）也要够 12 条。
  const petLines = await import(new URL('../plugins/dsh-genzai-sim-agi/lib/pet-lines.js', import.meta.url).href);
  const realPool = bubbleClickLinePool(petLines.DEFAULT_PET_LINES);
  ok(realPool.length >= 12, `内置默认台词池 ≥12 条（${realPool.length}）`);
  ok(realPool.every((line) => typeof line === 'string' && line.length > 0 && line.length <= BUBBLE_LINE_CLIP),
    '默认台词都是非空短句');
}

// ── 8. 尾巴跟随她的头（复用 B1 几何，不新写）────────────────────────────
console.log('\n## 8. tailOffset 跟随（B1 的 placeBubbleCard）');
{
  const { placeBubbleCard } = bubble;
  const area = { x: 0, y: 0, width: 1463, height: 867 };
  const card = { width: 221, height: 96 };
  const base = { y: 500, width: 300, height: 340 };
  const tails = [600, 660, 720, -200, -100, -40, 300].map((x) => {
    const placed = placeBubbleCard({ character: { ...base, x }, card, area });
    return { x, cardX: placed.cardX, tail: placed.tailOffset, anchor: placed.anchor, windowX: placed.windowX };
  });
  near(tails[0].windowX, tails[1].windowX - 60, 2, '她右移 60px → 气泡窗 x 跟 60px');
  near(tails[1].windowX, tails[2].windowX - 60, 2, '再右移 60px → 再跟 60px');
  same(tails[3].tail, 28, '她跑出左沿（头中心 -50）→ 尾巴夹到下限 28');
  same(tails[4].tail, 50, '头中心回到 50 → 尾巴 50（跟着头走，不是卡片正中）');
  same(tails[5].tail, 110, '头中心 110 → 尾巴 110');
  same(tails[6].tail, 110, '回工作区后卡片以头中心对齐 → 尾巴回到卡片正中');
  ok(tails.every((item) => item.anchor === 'bottom'), '整段移动都保持「头顶上方」（B1 几何没被改）');
  ok(tails.every((item) => item.cardX >= area.x), '卡片始终夹在工作区内（负坐标不飞出）');
  ok(tails.every((item) => item.tail >= 28 && item.tail <= card.width - 28), 'tailOffset 始终在 [28, 宽-28]');
  // 上方放不下 → 翻侧边；卡片贴脸时尾巴居中；她被夹到工作区上沿后尾巴按头中心重算。
  const sideA = placeBubbleCard({ character: { x: 100, y: 40, width: 300, height: 340 }, card, area });
  const sideB = placeBubbleCard({ character: { x: 100, y: -100, width: 300, height: 340 }, card, area });
  ok(sideA.anchor === 'left' && sideB.anchor === 'left', '她在屏幕上沿 → 卡片翻到她右侧');
  same(sideA.tailOffset, 48, '卡片贴着她的脸 → 尾巴垂直居中（48）');
  same(sideB.tailOffset, 28, '她更高/卡片被夹到工作区上沿 → 尾巴按头中心重算并夹到下限 28');
  same(sideA.side, 'right', '尾部朝向仍是 side=right（B1 契约）');
}

// ── 9. 渲染层去壳契约（bubble.html/css/js）──────────────────────────────
console.log('\n## 9. 渲染层去壳（reply/status 无壳，输入窗保留 ×）');
{
  const html = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'bubble.html'), 'utf8');
  const css = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'bubble.css'), 'utf8');
  const js = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'bubble.js'), 'utf8');
  ok(/<div id="bubble-head" hidden>/.test(html), 'bubble.html：#bubble-head 默认 hidden（DOM 留着便于回退）');
  ok(/<button id="chat-continue" type="button" hidden>/.test(html), 'bubble.html：#chat-continue 默认 hidden');
  ok(/<button id="bubble-close"/.test(html), 'bubble.html：× 按钮还在（输入窗要能中途取消）');
  ok(/#bubble-head\[hidden\]\s*\{\s*display:\s*none;\s*\}/.test(css),
    'bubble.css：hidden 能压掉 display:flex（否则作者样式盖过 [hidden]）');
  ok(/#bubble\[data-view="reply"\] #bubble-head[\s\S]*?#bubble\[data-view="reply"\] #bubble-foot/.test(css),
    'bubble.css：reply 视图隐藏标题栏与底栏');
  ok(/#bubble\[data-view="status"\] #bubble-head[\s\S]*?#bubble\[data-view="status"\] #bubble-foot/.test(css),
    'bubble.css：status 视图隐藏标题栏与底栏');
  ok(!/#bubble\[data-view="input"\][^{]*#bubble-head[^{]*\{[^}]*display:\s*none/.test(css),
    'bubble.css：input 视图不隐藏标题栏（× 可点）');
  ok(/const head = document\.getElementById\('bubble-head'\)/.test(js), 'bubble.js：拿到 #bubble-head');
  ok(/head\.hidden = false/.test(js), 'bubble.js：输入窗显示标题栏');
  ok((js.match(/head\.hidden = true/g) || []).length >= 2, 'bubble.js：回复/状态都隐藏标题栏');
  ok(!/continueBtn\.hidden = false/.test(js), 'bubble.js：不再把『继续说』显示出来');
  ok(/api\.onBubbleAdvance\?\./.test(js), 'bubble.js：订阅推进窄通道 pet:bubble-advance');
  ok(/api\.onBubbleTail\?\./.test(js), 'bubble.js：订阅跟随尾巴窄通道 pet:bubble-tail');
  ok(/addEventListener\('mouseenter',\s*\(\)\s*=>\s*api\.bubbleHover\?\.\(true\)\)/.test(js),
    'bubble.js：悬停 → bubbleHover(true)');
  ok(/addEventListener\('mouseleave',\s*\(\)\s*=>\s*api\.bubbleHover\?\.\(false\)\)/.test(js),
    'bubble.js：离开 → bubbleHover(false)');
  const advanceBody = js.slice(js.indexOf('api.onBubbleAdvance'), js.indexOf('api.onBubbleTail'));
  ok(advanceBody.includes('scheduleMeasure()') && !advanceBody.includes('replayPop()'),
    'bubble.js：推进只换正文 + 重算尺寸，不重放弹出动画（不闪）');
  ok(advanceBody.includes('if (view !== \'reply\') return;'), 'bubble.js：推进只作用于 reply 视图');
}

// ── 10. 主进程接线（推进/跟随/悬停）─────────────────────────────────────
console.log('\n## 10. 主进程接线');
{
  ok(/ipcMain\.on\('pet:bubble-hover'/.test(mainSource), 'main.js：悬停 IPC 已接（只认气泡窗自己的 sender）');
  ok(/pauseBubbleHide\(\)/.test(mainSource) && /resumeBubbleHide\(\)/.test(mainSource),
    'main.js：悬停暂停/恢复自动收');
  ok(/function armBubbleHide\(/.test(mainSource) && /armBubbleHide\(bubbleReplyTtlMs\(lastBubbleReplyText\)/.test(mainSource),
    'main.js：回复自动收按字数走 bubbleReplyTtlMs（8–20s）');
  ok(/data\.ok === false \? 12000 : bubbleReplyTtlMs/.test(mainSource), 'main.js：失败回复仍 12s');
  ok(/Math\.max\(2000, Math\.min\(12000, Number\(data\.ttlMs\) \|\| 6000\)\)/.test(mainSource),
    'main.js：状态胶囊仍默认 6s（不跟回复一起变长）');
  // 跟随：move 事件 → schedule → run（复用 placeBubble，不新写几何）。
  const moveHook = mainSource.slice(mainSource.indexOf("characterWindow.on('move'"), mainSource.indexOf("characterWindow.on('move'") + 700);
  ok(moveHook.includes('scheduleBubbleFollow()'), "main.js：她移动（走/拖/跨屏）→ scheduleBubbleFollow");
  ok(/function scheduleBubbleFollow\(\)[\s\S]*?if \(bubbleFollowTimer\) return;/.test(mainSource),
    'main.js：跟随排程合并（pending 时只保留最后一次位置）');
  ok(/function scheduleBubbleFollow\(\)[\s\S]*?bubbleFollowThrottle\(bubbleFollowState/.test(mainSource),
    'main.js：跟随排程走 33ms 节流');
  const followBody = mainSource.slice(
    mainSource.indexOf('function runBubbleFollow()'),
    mainSource.indexOf('/**\n * P68-B2：气泡跟随她移动离屏自检'),
  );
  ok(followBody.includes('bubbleFollowMoved(bubbleFollowLastRect, rect)'), 'main.js：<2px 不重设窗口');
  ok(followBody.includes('placeBubble()') && !followBody.includes('placeBubbleCard('),
    'main.js：跟随复用 B1 的 placeBubble()（不新写一套几何）');
  ok(followBody.includes("sendTo(bubbleWindow, 'pet:bubble-tail'"), 'main.js：位置变了把尾巴朝向/偏移经 IPC 下发');
  ok(/if \(!bubbleVisibleForFollow\(\)\) return;/.test(followBody), 'main.js：气泡不可见/全屏/锁屏时不走跟随');
  ok(/function bubbleVisibleForFollow\(\)[\s\S]*?bubbleMode !== 'input' && bubbleMode !== 'reply' && bubbleMode !== 'status'/.test(mainSource),
    'main.js：只在 input|reply|status 三态跟');
  ok(/function bubbleVisibleForFollow\(\)[\s\S]*?desktopFullscreen \|\| desktopLocked \|\| hiddenByFullscreen \|\| userHidden/.test(mainSource),
    'main.js：全屏/锁屏/隐藏时停');
  // setBounds 只在值变了才调。
  ok(/const current = win\.getBounds\(\);[\s\S]*?current\.x === x && current\.y === y && current\.width === width && current\.height === height/.test(mainSource),
    'main.js：setBounds 前比值（没变就不调）');
  ok(/bubbleFollowLastRect = \{ x: rect\.x, y: rect\.y, width: rect\.width, height: rect\.height \}/.test(followBody),
    'main.js：跟随落窗后记下角色矩形（抖动保护按它累积）');
  // 点她推进。
  const actionHook = mainSource.slice(mainSource.indexOf("ipcMain.on('pet:action'"), mainSource.indexOf("ipcMain.on('pet:action'") + 1400);
  ok(actionHook.includes('CLICK_ADVANCE_ACTIONS.has(action)') && actionHook.includes('handleCharacterClick(action)'),
    'main.js：单击部位 → handleCharacterClick（推进/说一句）');
  ok(actionHook.includes("REACTION_ACTIONS.has(action) || action === 'revoke'") && actionHook.includes('showReactionLine(action)'),
    'main.js：右键/被吓/撤销仍走原反应台词（双击语义不变）');
  const clickSet = mainSource.slice(mainSource.indexOf('const CLICK_ADVANCE_ACTIONS'), mainSource.indexOf('const CLICK_ADVANCE_ACTIONS') + 260);
  ok(!/['"]right['"]/.test(clickSet) && !/['"]startle['"]/.test(clickSet) && !/['"]revoke['"]/.test(clickSet),
    'CLICK_ADVANCE_ACTIONS 不含 right/startle/revoke（右键菜单、双击被吓、撤销不受影响）');
  ok(/bubbleClickGate\(bubbleClickGateState, \{ now, chatInFlight \}\)/.test(mainSource),
    'main.js：推进门禁把 chatInFlight 传进去（正在回话 → 忽略）');
  ok((mainSource.match(/bubbleClickGateState = gate\.state/g) || []).length >= 1, 'main.js：门禁状态回写（冷却/计数生效）');
  ok(/bubblePickAdvance\(pool, bubbleClickSeqState, \{ now \}\)/.test(mainSource), 'main.js：推进按序列取下一句');
  ok(/sendTo\(win, 'pet:bubble-advance'/.test(mainSource), 'main.js：推进走 pet:bubble-advance（不重建视图）');
  ok(/bubbleMode === 'reply'[\s\S]{0,120}Boolean\(bubbleWindow/.test(mainSource),
    'main.js：只有 reply 气泡真的开着才「推进」，否则走反应台词');
  ok(/rememberSaidLine\(text, now\)/.test(mainSource), 'main.js：反应台词也记进 10 分钟去重表');
  // IPC 窄面（preload）。
  const preload = read('plugins/dsh-genzai-sim-agi/pet-app/src/preload.cjs');
  ok(/onBubbleAdvance:\s*\(callback\)\s*=>\s*subscribe\('pet:bubble-advance'/.test(preload), 'preload：onBubbleAdvance 窄通道');
  ok(/onBubbleTail:\s*\(callback\)\s*=>\s*subscribe\('pet:bubble-tail'/.test(preload), 'preload：onBubbleTail 窄通道');
  ok(/bubbleHover:\s*\(active\)\s*=>\s*ipcRenderer\.send\('pet:bubble-hover', active === true\)/.test(preload),
    'preload：bubbleHover 只发布尔');
  ok(!/nodeIntegration|contextIsolation:\s*false/.test(preload), 'preload 仍是 contextIsolation 窄面（不暴露 Node）');
}

// ── 11. smoke 接线（--bubble-follow → 3 张 b2-follow-*.png + 数字断言）────
console.log('\n## 11. smoke --bubble-follow 接线');
{
  const smoke = fs.readFileSync(path.join(PET_APP, 'test', 'smoke.mjs'), 'utf8');
  ok(/const BUBBLE_FOLLOW = process\.argv\.includes\('--bubble-follow'\)/.test(smoke), 'smoke：--bubble-follow 选项');
  ok(/--bubble-follow-dir=\$\{path\.join\(tmpDir, 'bubble-follow'\)\}/.test(smoke), 'smoke：把离屏证据目录传给桌宠');
  ok(/b2-follow-\$\{suffix\}\.png/.test(smoke), 'smoke：跟随截图落成 b2-follow-*.png');
  ok(/smokeReport\?\.bubbleFollow/.test(smoke), 'smoke：读 PET_SMOKE_JSON.bubbleFollow');
  ok(/脚本移动 6 次都有记录/.test(smoke) && /她走 60px 气泡跟 60px/.test(smoke), 'smoke：6 次移动 + 位移断言');
  ok(/<2px 不重设窗口/.test(smoke) && /33ms 内连发 3 次只落 1 次窗/.test(smoke), 'smoke：抖动/节流断言');
}

if (failures === 0) console.log('\n✅ test-pet-bubble-follow 通过');
else console.error(`\n❌ test-pet-bubble-follow 失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
