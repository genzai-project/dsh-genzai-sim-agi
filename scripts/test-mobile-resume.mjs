#!/usr/bin/env node
/**
 * P68-R1：手机端切后台回来能自己接上（不退出、不重进）。
 *
 * 钉住：
 * 1. `resumePlan` 纯逻辑的五条分支（reuse / probe / reconnect-now / re-auth / relogin）与阈值：
 *    心跳 4 秒内复用、4–20 秒先探测、>20 秒或 socket 已关立即重连（退避归零）；
 *    401 会话过期 → 重握手（不重配对）；设备钥匙没了/被移除 → 回配对页；
 * 2. 重连后按游标续传、同一 id 去重（不重复上屏）；
 * 3. 静态门禁：app.js 真的在 visibilitychange/pageshow/online/focus 上接了 resumePlan，
 *    并且有握手看门狗（后台挂住的 fetch 不会把 `state.connecting` 永久卡住）、
 *    chat.js 顶栏有「接一下…」临时状态、不再用 toast 弹发送成功的「她在等/她在听」。
 *
 * 不连网关、不写 data/；纯函数 + 源码断言。
 * 运行：node scripts/test-mobile-resume.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RESUME_PROBE_MS, RESUME_RECONNECT_MS, resumePlan,
} from '../plugins/dsh-genzai-sim-agi/mobile/client-core.js';
import { mergeRecords, planSync } from '../plugins/dsh-genzai-sim-agi/mobile/sync-plan.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOBILE = path.join(HERE, '..', 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const read = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');
const app = read('app.js');
const chatSrc = read('pages/chat.js');

const NOW = Date.UTC(2026, 11, 13, 13, 0, 0);
const at = (msAgo) => NOW - msAgo;
const plan = (over = {}) => resumePlan({
  now: NOW,
  lastPongAt: at(1000),
  socketState: 'open',
  resumedFromBackground: true,
  backoffAttempt: 0,
  authed: true,
  ...over,
});
const actionOf = (over) => plan(over).action;

// ── 1. 阈值常量 ─────────────────────────────────────────────────────────
eq(RESUME_PROBE_MS, 4000, '探测阈值 4 秒（太短会在弱网里反复探测）');
eq(RESUME_RECONNECT_MS, 20000, '后台重连阈值 20 秒');
ok(RESUME_PROBE_MS < RESUME_RECONNECT_MS, '先探测、后重连的顺序不变');

// ── 2. authed=false：设备钥匙没了/被移除 → relogin ───────────────────────
for (const socketState of ['open', 'connecting', 'closed', 'expired']) {
  const out = plan({ authed: false, socketState });
  eq(out.action, 'relogin', `authed=false + ${socketState}：回配对页`);
  eq(out.reason, 'key-missing', `authed=false + ${socketState}：原因是钥匙不可用`);
}
eq(plan({ authed: false, socketState: 'expired' }).delayMs, 0, 'relogin 不等待');

// ── 3. 会话过期：401/EXPIRED → re-auth（重握手，不重配对）───────────────
for (const socketState of ['expired', 'unauthorized', 'rejected']) {
  const out = plan({ socketState, lastPongAt: 0 });
  eq(out.action, 're-auth', `${socketState}：会话过期走重握手`);
  eq(out.reason, 'session-expired', `${socketState}：原因是会话过期`);
}
eq(plan({ socketState: 'expired', lastPongAt: at(60_000) }).action, 're-auth',
  '后台超过 20 秒但会话明确过期：仍是 re-auth（设备钥匙在，不重配对）');

// ── 4. open + 心跳年龄：reuse / probe / reconnect-now ────────────────────
eq(actionOf({ lastPongAt: at(500) }), 'reuse', '心跳 0.5 秒：复用，不打扰');
eq(actionOf({ lastPongAt: at(3999) }), 'reuse', '心跳 3.999 秒：复用');
eq(actionOf({ lastPongAt: at(4000) }), 'probe', '心跳 4 秒：先探测');
eq(actionOf({ lastPongAt: at(10_000) }), 'probe', '心跳 10 秒：先探测');
eq(actionOf({ lastPongAt: at(20_000) }), 'reconnect-now', '心跳 20 秒：立即重连');
eq(actionOf({ lastPongAt: at(15 * 60_000) }), 'reconnect-now', '切后台 15 分钟：立即重连');
eq(actionOf({ lastPongAt: 0 }), 'probe', '没有心跳记录但 socket 还开着：先探测');
eq(actionOf({ lastPongAt: 0, resumedFromBackground: false }), 'probe',
  '普通 focus 且没有心跳：也先探测（不无脑重连）');
eq(actionOf({ lastPongAt: at(500), resumedFromBackground: false }), 'reuse',
  '前台 focus + 心跳新鲜：不打扰');
const long = plan({ lastPongAt: at(25_000), backoffAttempt: 4 });
eq(long.action, 'reconnect-now', '后台 25 秒 + 已经退避 4 次：仍然立即重连');
eq(long.reason, 'background-long', '后台超时重连的原因');
eq(long.delayMs, 0, '后台超时重连不排延迟（退避归零由调用方做）');

// ── 5. EventSource CONNECTING：先让它自己重试，3 次后退避卡住才强制 ──────
eq(actionOf({ socketState: 'connecting', backoffAttempt: 0, lastPongAt: at(1000) }), 'reuse',
  'EventSource 自己在重连：先复用，不加压');
eq(actionOf({ socketState: 'connecting', backoffAttempt: 2, lastPongAt: at(1000) }), 'reuse',
  '自愈 2 次内仍交给 EventSource');
eq(actionOf({ socketState: 'connecting', backoffAttempt: 3, lastPongAt: at(1000) }), 'reconnect-now',
  '退避 3 次还卡在 CONNECTING：强制重握手');
eq(plan({ socketState: 'connecting', backoffAttempt: 3 }).reason, 'retry-stuck',
  '退避卡住的原因');
eq(actionOf({ socketState: 'connecting', lastPongAt: at(21_000) }), 'reconnect-now',
  '后台回来且心跳 21 秒：不再等 EventSource');
eq(plan({ socketState: 'connecting', lastPongAt: at(21_000) }).reason, 'resume-stale-stream',
  '后台回来旧流已死的 reason');

// ── 6. socket 已关 / 未知 → reconnect-now；未知状态按死连接处理 ─────────
for (const socketState of ['closed', 'closing', '', null, 'weird']) {
  const out = plan({ socketState, lastPongAt: at(1000) });
  eq(out.action, 'reconnect-now', `socketState=${JSON.stringify(socketState)}：立即重连`);
  eq(out.reason, 'socket-dead', `socketState=${JSON.stringify(socketState)}：原因是连接已断`);
  eq(out.delayMs, 0, `socketState=${JSON.stringify(socketState)}：不排延迟`);
}
eq(actionOf({ socketState: 'closed', backoffAttempt: 9 }), 'reconnect-now',
  '已关 + 退避 9 次：回前台仍立即重连（退避由调用方归零）');

// ── 7. 输入边界 ─────────────────────────────────────────────────────────
eq(plan({ now: 0, lastPongAt: 0 }).action, 'probe', 'now=0 用当前时间兜底，不抛错');
eq(plan({ now: -1, lastPongAt: 0 }).action, 'probe', 'now<0 也不炸');
eq(plan({ lastPongAt: NOW + 60_000 }).action, 'reuse', '心跳时间在未来（手机时钟乱）：按新鲜处理，不重连');
eq(plan({ now: NOW, lastPongAt: NOW }).action, 'reuse', '同一时刻的心跳：复用');
eq(plan({ socketState: 'connecting', backoffAttempt: -3 }).action, 'reuse', '负的退避次数按 0 处理');
for (const value of [0, 1, 2, 3, 4, 5, 30]) {
  const out = plan({ backoffAttempt: value });
  ok(['reuse', 'probe', 'reconnect-now', 're-auth', 'relogin'].includes(out.action),
    `退避次数 ${value}：action 仍在白名单里`);
}

// ── 8. 重连后按游标续传、同一 id 去重（不重复消息）──────────────────────
const deduped = planSync({
  characterId: 'char-a',
  since: 'r2',
  records: [
    { id: 'r3', at: '2026-12-13T13:00:00.000Z', role: 'owner', text: '三' },
    { id: 'r3', at: '2026-12-13T13:00:00.000Z', role: 'owner', text: '三（补发）' },
    { id: 'r4', at: '2026-12-13T13:00:01.000Z', role: 'assistant', text: '四' },
  ],
  lastMessageId: 'r4',
  cursors: { 'char-a': 'r2' },
});
eq(deduped.records.length, 2, '重连续传：同一 id 只交付一条');
eq(deduped.records[0].text, '三（补发）', '重连续传：同 id 以后到的为准（字段更新）');
eq(deduped.nextCursor, 'r4', '重连续传：游标推进到最后交付的一条');
const empty = planSync({
  characterId: 'char-a', since: 'r2', records: [], lastMessageId: 'r9', cursors: { 'char-a': 'r2' },
});
eq(empty.nextCursor, 'r2', '什么都没交付：游标原地不动');
eq(empty.refetchFull, true, '窗口被跳：标记整窗补拉（不静默漏消息）');
const merged = mergeRecords(
  [{ id: 'r3', text: '三' }],
  [{ id: 'r3', text: '三（补发）' }, { id: 'r4', text: '四' }],
);
eq(merged.length, 2, '上屏合并：同 id 只留一条');
eq(merged.find((row) => row.id === 'r3').text, '三（补发）', '上屏合并：字段用最新');
eq(planSync({ characterId: 'char-b', since: '', records: [], cursors: {} }).nextCursor, '',
  '新角色没有游标：保持空，让服务端给最近窗口');

// ── 9. 静态门禁：恢复触发/看门狗/顶栏文案真的接上了 ─────────────────────
ok(app.includes('resumePlan({'), 'app.js 在恢复路径里调用 resumePlan');
for (const marker of ["addEventListener('online'", "addEventListener('pageshow'", "addEventListener('focus'", "addEventListener('visibilitychange'"]) {
  ok(app.includes(marker), `app.js 仍监听 ${marker}`);
}
ok(app.includes('document.visibilityState !== \'visible\''), 'app.js 切后台时记录 hiddenAt');
ok(app.includes('state.hiddenAt = Date.now()'), 'app.js 记录切后台时刻');
ok(app.includes('lastPongAt'), 'app.js 维护 lastPongAt（只有它才能区分半死连接）');
ok(app.includes('state.lastPongAt = Date.now()'), 'app.js 在心跳/事件/请求成功时刷新心跳时间');
ok(app.includes('function socketStateOf'), 'app.js 把 EventSource 状态归一给 resumePlan');
ok(app.includes('function forceReconnect'), 'app.js 有立即重握手（重置退避）');
ok(app.includes('state.reconnectAttempt = 0'), 'forceReconnect 把退避归零');
ok(app.includes('function probeSession'), 'app.js 有轻量探测（status）');
ok(app.includes('function requireRelogin'), 'app.js 有「回配对页」分支');
// BE-50：回前台探测遇鉴权错误不再静默放行，而是走统一 handleAuthError（配对页/重握手）。
const probeSrc = app.slice(app.indexOf('function probeSession'), app.indexOf('function resumeForegroundSync'));
ok(probeSrc.includes('handleAuthError(error)'), '探测失败走统一 handleAuthError（不再静默 finish(true)）');
ok(probeSrc.includes("code === 'MOBILE_FINGERPRINT'") && probeSrc.includes('unverified'),
  '指纹不符 → 「未验证」横幅（与 connect 路径同口径）');
const probeAuthAt = probeSrc.indexOf('handleAuthError(error)');
ok(probeAuthAt > 0 && probeSrc.indexOf('finish(true)', probeAuthAt) > probeAuthAt, '先走鉴权处理，再把探针判结束');
ok(app.includes('CONNECT_TIMEOUT_MS'), 'app.js 有握手看门狗常量');
ok(app.includes('MOBILE_HANDSHAKE_TIMEOUT'), '握手看门狗超时会复位 connecting 并重连');
ok(app.includes('state.connecting = false'), '看门狗能复位卡住的 connecting');
ok(app.includes('接一下…'), '恢复时顶栏有「接一下…」');
ok(app.includes("'连不上'"), '退避 3 次后顶栏写「连不上」');
ok(app.includes('这台手机被移除了'), '设备被移除的提示是主人能看懂的话');
ok(chatSrc.includes('function setResumeHint'), 'chat.js 提供顶栏临时状态入口');
ok(chatSrc.includes('resumeHint'), 'chat.js 状态小字优先读「接一下…」');
ok(chatSrc.includes('connection.short'), 'chat.js 顶栏短字可由 app.js 指定（连不上）');
ok(chatSrc.includes('bannerAction.onclick'), 'chat.js 横幅里的「立即重试」真的可点');
ok(!/toast\(\s*hint\s*\)/.test(chatSrc), '发送成功不再 toast 降级文案');
ok(!/const delivery = DELIVERY_TEXT/.test(chatSrc), '发送回执不再走 DELIVERY_TEXT 浮层');
ok(chatSrc.includes('她在听'), '降级文案常量仍保留（不删文案）');
ok(chatSrc.includes('setPacing({ buffering: true'), '缓冲状态仍更新（顶栏「她在等待…」的数据源）');

console.log(`✓ test-mobile-resume 通过（${passed} 项断言：resumePlan 分支/阈值/去重/静态接线）`);
